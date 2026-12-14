/**
 * import-ab1-modal.ts — Modal that imports a Sanger trace (.ab1) file into the vault.
 *
 * Binary file picker with accept=".ab1,.abi". No paste textarea (binary can't be pasted).
 * Preview shows: sample name, base call count, mean Q-score, first 20 bases.
 * On create: saves raw bytes as a binary file under "Sanger/" subfolder and opens the FileView.
 *
 * Follows the pattern of import-fasta-modal.ts.
 */

import { assertNonInventoryOutputTarget } from "../inventory-stock-constraints";
import { noteReferencePath } from "../note-references";
import { App, FuzzySuggestModal, Modal, Setting, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { MAX_AB1_BYTES, parseAb1Async } from "../plasmid/ab1";
import type { Ab1ParseResult } from "../plasmid/ab1";
import { buildTraceNotebookNote, updateTraceNotebookNote } from "../plasmid/trace-note";
import { logActivity } from "./activity-log";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { confirmCollision, withBusyButton } from "./modal-utils";
import { notify } from "../util/notify";
import { processEditorSafeText } from "../util/editor-safe-write";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";
import { sanitizeVaultSegment, findUnusedVaultPath } from "../vault-names";
import { sha256HexFromBytes } from "../notebook-checksum";
import { renderFilePickerTrigger } from "./ui-utils";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { openSangerTraceReview } from "./sanger-trace-open";
import { registerSequenceFileDrop } from "./sequence-file-drop-target";
import type { AnchorConfig } from "../plasmid/msa-builder-parse";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface ImportAb1ModalOptions {
  app: App;
  fromEntry?: boolean;
  initialFile?: File;
  onDismissed?: () => void;
  /** Called after a successful import with the newly created TFile. */
  onImported?: (file: TFile) => void;
  /**
   * Optional explicit reference: the construct a cloning modal's verify
   * footer ("Import Sanger trace", Wave E4) asked to verify. It starts
   * selected and stays visible and clearable. Without it the import has no
   * reference until the user picks one; the active note is only offered.
   * A chosen reference is stamped as `sanger_compared_to` and written as the
   * trace note's parent.
   */
  sourcePlasmid?: TFile;
}

class VaultTracePicker extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly files: TFile[], private readonly choose: (file: TFile) => void) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder("Search Sanger traces in vault…");
  }

  getItems(): TFile[] { return this.files; }
  getItemText(file: TFile): string { return file.path; }
  onChooseItem(file: TFile): void { this.choose(file); }
}

class VaultReferencePicker extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly files: TFile[], private readonly choose: (file: TFile) => void) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder("Choose reference plasmid…");
  }

  getItems(): TFile[] { return this.files; }
  getItemText(file: TFile): string { return file.path; }
  onChooseItem(file: TFile): void { this.choose(file); }
}

class TraceCompanionMovedError extends Error {}

function chooseExistingNoteAction(app: App, path: string, newNotePath: string): Promise<"update" | "both" | "cancel"> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    modal.containerEl?.classList?.add("molbio-dialog-layer");
    let settled = false;
    const finish = (action: "update" | "both" | "cancel") => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(action);
    };
    modal.titleEl.setText("Trace note already exists");
    modal.onOpen = () => {
      modal.contentEl.createEl("p", { text: `Update ${path} or save a new note at ${newNotePath}?` });
      const actions = modal.contentEl.createDiv({ cls: "molbio-confirm-buttons" });
      actions.createEl("button", { text: "Update note", attr: { type: "button" } })
        .addEventListener("click", () => finish("update"));
      actions.createEl("button", { text: "Keep both", attr: { type: "button" } })
        .addEventListener("click", () => finish("both"));
      actions.createEl("button", { text: "Cancel", attr: { type: "button" } })
        .addEventListener("click", () => finish("cancel"));
    };
    modal.onClose = () => { if (!settled) finish("cancel"); };
    modal.open();
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class ImportAb1Modal extends MolBioModal {
  private readonly onImported?: (file: TFile) => void;
  private readonly fromEntry: boolean;
  private readonly initialFile?: File;
  private readonly onDismissed?: () => void;
  private readonly sourcePlasmid?: TFile;

  private rawBuffer: ArrayBuffer | null = null;
  private parsed: Ab1ParseResult | null = null;
  private sourceFilename = "";
  private existingVaultTrace: TFile | null = null;
  private targetFilename = "";
  private userEditedFilename = false;
  private fileReadToken = 0;
  private parseAbort: AbortController | null = null;
  private stopFileDrop?: () => void;
  private importing = false;
  private closing = false;
  private closed = false;
  /** Two or more traces chosen together: offered to the MSA Builder instead of imported one by one. */
  private multiTraces: File[] | null = null;
  private handingOff = false;

  // UI refs
  private previewEl!: HTMLElement;
  private progressEl!: HTMLElement;
  private filenameInput: HTMLInputElement | null = null;
  /** The "Save as" row: for one trace only. */
  private saveAsRowEl: HTMLElement | null = null;
  private destinationEl: HTMLElement | null = null;
  /** Exact companion-note path shown in the current review. */
  private reviewedNotePath: string | null = null;
  private movedCompanion: TFile | null = null;
  private createBtn: HTMLButtonElement | null = null;
  private cancelBtn: HTMLButtonElement | null = null;
  private referenceBanner: HTMLElement | null = null;
  private referenceSuggestionsEl: HTMLElement | null = null;
  private referenceClearButton: HTMLButtonElement | null = null;
  /** The active note, offered as a one-click suggestion and never assumed. */
  private readonly activeSuggestion: TFile | null;
  /** Undefined = untouched; null = explicitly cleared; file = explicitly chosen. */
  private referenceChoice: TFile | null | undefined;
  private referenceRenderToken = 0;
  private referencePickVersion = 0;
  private referencePickerButton: HTMLButtonElement | null = null;

  constructor(opts: ImportAb1ModalOptions) {
    super(opts.app, { title: "Import Sanger trace" });
    this.onImported = opts.onImported;
    this.fromEntry = opts.fromEntry === true;
    this.initialFile = opts.initialFile;
    this.onDismissed = opts.onDismissed;
    this.sourcePlasmid = opts.sourcePlasmid;
    this.referenceChoice = opts.sourcePlasmid;
    this.activeSuggestion = opts.sourcePlasmid ? null : resolveActivePlasmidFile(opts.app);
  }

  onOpen(): void {
    super.onOpen();
    this.closing = false;
    this.closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-import-ab1-modal");
    if (this.fromEntry) contentEl.createEl("p", { cls: "molbio-modal-hint", text: "The trace will be linked to this entry." });

    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Choose or drop an .ab1 or .abi trace — or several to align them.",
    });

    // ── Reference (explicit choice) ──────────────────────────────────────
    // A trace enters lineage only through a reference the user chose. The
    // active note and any reference this read is already linked to are
    // offered as one-click suggestions with their paths visible.
    const referenceGroup = contentEl.createDiv({
      cls: "molbio-import-ab1-reference",
      attr: { role: "group", "aria-label": "Reference construct" },
    });
    referenceGroup.createDiv({ cls: "molbio-import-ab1-reference-label", text: "Reference (optional)" });
    const banner = referenceGroup.createDiv({ cls: "molbio-import-source-banner" });
    this.referenceBanner = banner;
    banner.setAttr("role", "note");
    banner.setAttr("aria-live", "polite");
    banner.setText("Checking reference…");
    const referenceActions = referenceGroup.createDiv({ cls: "molbio-import-ab1-reference-actions" });
    this.referenceSuggestionsEl = referenceActions.createDiv({ cls: "molbio-import-ab1-reference-suggestions" });
    this.referencePickerButton = referenceActions.createEl("button", {
      text: "Choose reference…",
      cls: "molbio-import-ab1-reference-picker",
      attr: { type: "button" },
    });
    this.referencePickerButton.addEventListener("click", () => { void this.openReferencePicker(); });
    this.referenceClearButton = referenceActions.createEl("button", {
      text: "No reference",
      cls: "molbio-import-ab1-reference-clear",
      attr: { type: "button" },
    });
    this.referenceClearButton.addEventListener("click", () => {
      this.referencePickVersion += 1;
      this.referenceChoice = null;
      void this.refreshReferenceBanner(this.fileReadToken);
    });
    const bannerToken = this.fileReadToken;
    void this.refreshReferenceBanner(bannerToken);

    // ── File picker ──────────────────────────────────────────────────────
    const fileRow = contentEl.createDiv({ cls: "molbio-import-file-row" });
    const fileInput = fileRow.createEl("input", {
      attr: { type: "file", name: "ab1-file", accept: ".ab1,.abi", multiple: "", "aria-label": "Choose AB1 trace files" },
    }) as HTMLInputElement;
    // Visually hide the native file input behind a plugin-family
    // trigger button + filename readout (shared with the GenBank/FASTA
    // import modals — see ui-utils.ts renderFilePickerTrigger).
    const filenameReadout = renderFilePickerTrigger(fileRow, fileInput);
    const chooseDiskTrace = (file: File) => {
      if (this.importing || this.closing || this.closed) return;
      filenameReadout.setText(file.name);
      this.loadDiskTrace(file);
    };
    // One trace imports here; two or more are offered to the MSA Builder.
    const chooseDiskFiles = (list: ArrayLike<File>) => {
      if (this.importing || this.closing || this.closed) return;
      const dropped = Array.from(list);
      const traces = dropped.filter((file) => /\.(ab1|abi)$/i.test(file.name));
      // A lone unsupported file keeps its own "Choose an .ab1 or .abi trace." review.
      if (traces.length === 0 && dropped.length > 1) { notify.warn("Choose .ab1 or .abi traces."); return; }
      if (traces.length > 0 && traces.length < dropped.length) {
        const skipped = dropped.length - traces.length;
        notify.warn(`Skipped ${skipped} non-trace ${skipped === 1 ? "file" : "files"}; only .ab1 and .abi are supported.`);
      }
      if (traces.length < 2) { chooseDiskTrace(traces[0] ?? dropped[0]); return; }
      filenameReadout.setText(`${traces.length} traces`);
      this.showMultiTraces(traces);
    };
    this.stopFileDrop?.();
    this.stopFileDrop = registerSequenceFileDrop(null, contentEl, chooseDiskFiles);
    const fromVault = fileRow.createEl("button", {
      text: "Open from vault",
      cls: "molbio-import-ab1-vault-btn",
      attr: { type: "button" },
    });
    fromVault.addEventListener("click", () => {
      if (this.importing || this.closing || this.closed) return;
      const files = this.app.vault.getFiles().filter((file) => /^(ab1|abi)$/i.test(file.extension));
      if (files.length === 0) { notify.warn("No Sanger traces found in the vault."); return; }
      new VaultTracePicker(this.app, files, (file) => {
        if (this.importing || this.closing || this.closed) return;
        filenameReadout.setText(file.name);
        void this.loadVaultTrace(file);
      }).open();
    });

    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files ?? []);
      // The readout retains the name, and the same path can be chosen again.
      fileInput.value = "";
      if (files.length) chooseDiskFiles(files);
    });

    // ── Preview pane ──────────────────────────────────────────────────────
    this.previewEl = contentEl.createDiv({
      cls: "molbio-import-preview",
      attr: {
        role: "region",
        "aria-label": "Sanger trace import preview",
        "aria-live": "polite",
      },
    });
    this.previewEl.setText("No trace selected.");
    this.progressEl = contentEl.createDiv({
      cls: "molbio-import-ab1-progress",
      attr: { role: "status", "aria-live": "polite" },
    });

    // ── Filename input ────────────────────────────────────────────────────
    const saveAs = new Setting(contentEl)
      .setName("Save as")
      .setDesc("Trace name, without extension.")
      .addText((text) => {
	        text.setPlaceholder("sample-name");
	        text.inputEl.setAttribute("aria-label", "Imported trace filename");
	        text.inputEl.setAttribute("name", "ab1-note-filename");
	        text.inputEl.setAttribute("autocomplete", "off");
        text.onChange((v) => {
          this.targetFilename = v;
          this.userEditedFilename = v.trim().length > 0;
          this.updateDestination();
        });
        this.filenameInput = text.inputEl;
      });
    this.saveAsRowEl = saveAs.settingEl;
    this.destinationEl = contentEl.createDiv({ cls: "molbio-import-ab1-destination" });
    this.updateDestination();

    // ── Save / cancel ─────────────────────────────────────────────────────
    const actionSetting = new Setting(contentEl)
      .addButton((btn) => {
        this.cancelBtn = btn.setButtonText("Cancel").onClick(() => this.close()).buttonEl;
      })
      .addButton((btn) => {
        this.createBtn = btn
          .setButtonText("Import trace")
          .setCta()
          .onClick(() => {
            // With several traces chosen this one button is the way forward: it builds the MSA.
            if (this.multiTraces) { void this.buildMsa(); return; }
            if (this.createBtn) void withBusyButton(this.createBtn, "Importing…", () => this.handleCreate());
          }).buttonEl;
        this.createBtn.setAttribute("disabled", "true");
      });
    actionSetting.settingEl.addClass("molbio-import-primary-actions");
    this.dockFooterToFrame(actionSetting.settingEl);

    // Cmd/Ctrl+Enter to submit
    this.scope.register(["Mod"], "Enter", () => {
      if (this.multiTraces) { void this.buildMsa(); return false; }
      // Short-circuit while an import is in flight so Mod+Enter can't
      // double-fire and race the first vault.create.
      if (this.createBtn) void withBusyButton(this.createBtn, "Importing…", () => this.handleCreate());
      return false;
    });
    if (this.initialFile) {
      chooseDiskTrace(this.initialFile);
    }
    this.focusInitialControl(fileInput);
  }

  close(): void {
    if (this.importing) return;
    this.closing = true;
    super.close();
  }

  onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopFileDrop?.();
    this.stopFileDrop = undefined;
    this.fileReadToken += 1;
    this.parseAbort?.abort();
    this.rawBuffer = null;
    this.parsed = null;
    this.multiTraces = null;
    this.sourceFilename = "";
    this.existingVaultTrace = null;
    this.targetFilename = "";
    this.userEditedFilename = false;
    this.reviewedNotePath = null;
    this.movedCompanion = null;
    this.filenameInput = null;
    this.saveAsRowEl = null;
    this.destinationEl = null;
    this.createBtn = null;
    this.cancelBtn = null;
    this.referenceBanner = null;
    this.referenceSuggestionsEl = null;
    this.referenceClearButton = null;
    this.referencePickerButton = null;
    this.contentEl.empty();
    super.onClose();
    if (!this.importing) this.onDismissed?.();
  }

  // ── Several traces: hand off to the MSA Builder ───────────────────────────

  private clearMultiTraces(): void {
    if (!this.multiTraces) return;
    this.multiTraces = null;
    if (this.filenameInput) this.filenameInput.disabled = false;
    // Back to one trace: the Save as row and the Import trace action return.
    if (this.saveAsRowEl) this.saveAsRowEl.style.display = "";
    this.createBtn?.setText("Import trace");
    this.updateDestination();
  }

  private showMultiTraces(files: File[]): void {
    this.fileReadToken += 1;
    this.parseAbort?.abort();
    this.rawBuffer = null;
    this.parsed = null;
    this.existingVaultTrace = null;
    this.sourceFilename = "";
    this.multiTraces = files;
    // Nothing is saved under one name, so the Save as row goes; the footer's one filled button builds the MSA.
    if (this.saveAsRowEl) this.saveAsRowEl.hide();
    this.createBtn?.setText("Build multi-read Sanger MSA…");
    this.createBtn?.removeAttribute("disabled");
    if (this.filenameInput) this.filenameInput.disabled = true;
    this.destinationEl?.setText("");
    this.previewEl.empty();
    const card = this.previewEl.createDiv({ cls: "molbio-import-card molbio-import-ab1-multi" });
    card.createDiv({ cls: "molbio-import-card-title", text: `${files.length} traces selected` });
    const list = card.createEl("ul", { cls: "molbio-import-ab1-multi-list" });
    for (const file of files.slice(0, 5)) list.createEl("li", { text: file.name });
    if (files.length > 5) list.createEl("li", { text: `…and ${files.length - 5} more` });
    const build = card.createEl("button", {
      cls: "molbio-import-ab1-multi-btn",
      text: `Build multi-read Sanger MSA with these ${files.length} traces →`,
      attr: { type: "button" },
    });
    build.addEventListener("click", () => { void this.buildMsa(); });
  }

  /** Close this dialog and open the MSA Builder with the chosen traces and, only if chosen here, the reference. */
  private async buildMsa(): Promise<void> {
    const files = this.multiTraces;
    if (!files || this.handingOff || this.importing || this.closing || this.closed) return;
    this.handingOff = true;
    try {
      const reference = this.referenceChoice;
      const index = await import("../plasmid/vault-sequence-index");
      let anchor: AnchorConfig | undefined;
      if (reference) {
        try {
          const entry = index.parseNoteForSequences(await this.app.vault.cachedRead(reference), reference.path)
            .find((item) => item.source === "plasmid-codeblock" && item.sequence.trim());
          if (entry) {
            anchor = {
              type: "external",
              externalSeq: entry.sequence,
              externalName: entry.name,
              externalNotePath: reference.path,
              templateReference: index.templateReferenceFromIndexedSequence(entry),
            };
          }
        } catch { /* The builder opens without the reference; Step 2 can choose one. */ }
      } else if (reference === null) {
        // "No reference" was chosen here: say so, so the builder does not offer the open note as its template.
        anchor = { type: "none" };
      }
      if (this.importing || this.closing || this.closed || this.multiTraces !== files) return;
      const plugins = (this.app as { plugins?: { getPlugin?: (id: string) => unknown } }).plugins;
      const plugin = (plugins?.getPlugin?.("molbio") ?? plugins?.getPlugin?.("obsidian-molbio")) as {
        launchMsaBuilder?: (
          launch: { initialFiles?: File[] },
          reference?: TFile | null,
          items?: unknown[],
          anchor?: AnchorConfig,
        ) => Promise<boolean>;
      } | undefined;
      const opener = (globalThis as {
        __molbioOpenMsaBuilder?: (
          app: App,
          items: unknown[],
          anchor: AnchorConfig | undefined,
          options: Record<string, never> | undefined,
          launch: { initialFiles?: File[] },
        ) => void;
      }).__molbioOpenMsaBuilder;
      if (!plugin?.launchMsaBuilder && !opener) {
        notify.warn("Could not open the Sanger MSA builder.");
        return;
      }
      // Modal to modal: leave without the exit animation so the two dialogs never overlap.
      this.closing = true;
      this.closeNow();
      if (plugin?.launchMsaBuilder) {
        await plugin.launchMsaBuilder({ initialFiles: files }, null, [], anchor);
      } else {
        opener!(this.app, [], anchor, undefined, { initialFiles: files });
      }
    } catch (error) {
      notify.error("Open Sanger MSA builder", error);
    } finally {
      this.handingOff = false;
    }
  }

  // ── File load + parse ──────────────────────────────────────────────────────

  private loadDiskTrace(file: File): void {
    const fileReadToken = ++this.fileReadToken;
    this.parseAbort?.abort();
    this.clearMultiTraces();
    this.sourceFilename = file.name;
    this.existingVaultTrace = null;
    this.rawBuffer = null;
    this.parsed = null;
    this.createBtn?.setAttribute("disabled", "true");
    if (!/\.(ab1|abi)$/i.test(file.name)) {
      this.showPreviewError("Choose an .ab1 or .abi trace.");
      return;
    }
    if (file.size > MAX_AB1_BYTES) {
      this.showPreviewError("Trace is too large to import (32 MB limit).");
      return;
    }
    this.showPreviewPlaceholder(`Reading ${file.name}…`);
    const reader = new FileReader();
    reader.onload = () => {
      if (fileReadToken !== this.fileReadToken || this.sourceFilename !== file.name) return;
      if (reader.result instanceof ArrayBuffer) {
        this.rawBuffer = reader.result;
        void this.handleFileLoad(file.name, fileReadToken);
      } else {
        this.showPreviewError("Failed to read file as binary data.");
      }
    };
    reader.onerror = () => {
      if (fileReadToken !== this.fileReadToken || this.sourceFilename !== file.name) return;
      this.showPreviewError(`Failed to read file: ${reader.error?.message ?? "unknown error"}`);
    };
    reader.readAsArrayBuffer(file);
  }

  private async loadVaultTrace(file: TFile): Promise<void> {
    const token = ++this.fileReadToken;
    this.parseAbort?.abort();
    this.clearMultiTraces();
    this.rawBuffer = null;
    this.parsed = null;
    this.existingVaultTrace = null;
    this.sourceFilename = file.name;
    this.createBtn?.setAttribute("disabled", "true");
    if (file.stat.size > MAX_AB1_BYTES) {
      this.showPreviewError("Trace is too large to import (32 MB limit).");
      return;
    }
    this.showPreviewPlaceholder(`Reading ${file.name}…`);
    try {
      const path = file.path;
      const mtime = file.stat.mtime;
      const bytes = await this.app.vault.readBinary(file);
      if (token !== this.fileReadToken) return;
      if (file.path !== path || file.stat.mtime !== mtime) throw new Error("Trace changed while loading. Choose it again.");
      this.rawBuffer = bytes;
      this.existingVaultTrace = file;
      await this.handleFileLoad(file.name, token);
    } catch (error) {
      if (token === this.fileReadToken) this.showPreviewError(error instanceof Error ? error.message : String(error));
    }
  }

  private async handleFileLoad(filename: string, fileReadToken: number): Promise<void> {
    if (fileReadToken !== this.fileReadToken || this.sourceFilename !== filename) return;
    if (!this.rawBuffer) return;

    this.showPreviewPlaceholder("Parsing Sanger trace…");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (fileReadToken !== this.fileReadToken || this.sourceFilename !== filename || !this.rawBuffer) return;
    const parseAbort = new AbortController();
    this.parseAbort = parseAbort;
    let parsed: Ab1ParseResult;
    try {
      parsed = await parseAb1Async(this.rawBuffer, parseAbort.signal);
    } catch (error) {
      if (parseAbort.signal.aborted) return;
      this.showPreviewError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (fileReadToken !== this.fileReadToken || this.sourceFilename !== filename) return;
    this.parsed = parsed;

    if (!parsed.ok) {
      // Preserve per-error newlines so each specific failure
      // (BOM detection, byte-swap detection, magic mismatch, truncation) is
      // its own block instead of being smashed onto one line by `; ` join.
      this.showPreviewError(`Parse error: ${parsed.errors.join("\n\n")}`);
      this.createBtn?.setAttribute("disabled", "true");
      return;
    }

    // Auto-fill filename from source file basename (before any extension)
    if (!this.userEditedFilename) {
      const fileBase = filename.replace(/\.(ab1|abi)$/i, "");
      const base = this.existingVaultTrace
        ? /^(read|trace|sample)(?:[_-]?\d+)?$/i.test(fileBase) && parsed.sampleName?.trim()
          ? parsed.sampleName.trim()
          : fileBase.replace(/_[A-H]\d{2}$/i, "")
        : fileBase;
      const safe = base.replace(/[\s/\\:*?"<>|]+/g, "_");
      this.targetFilename = safe;
      if (this.filenameInput) this.filenameInput.value = safe;
    }
    this.updateDestination();

    this.renderPreview(parsed, filename);
    void this.refreshReferenceBanner(fileReadToken);
    this.createBtn?.removeAttribute("disabled");
    // The preview region is a polite live region: its card line ("815 base
    // calls · Mean Q: 22.6 · 4 channels") is the one announcement.
  }

  private renderPreview(parsed: Ab1ParseResult, filename: string): void {
    this.previewEl.empty();
    const card = this.previewEl.createDiv({ cls: "molbio-import-card" });

    card.createEl("div", {
      cls: "molbio-import-card-title",
      text: parsed.sampleName || filename,
    });

    const meanQ = this.computeMeanQ(parsed);
    const meta = card.createEl("div", { cls: "molbio-import-card-meta" });
    meta.setText(
      `${parsed.baseCalls.length.toLocaleString()} base calls · Mean Q: ${meanQ.toFixed(1)} · ${parsed.channels.size} channels`,
    );

    // First 20 bases
    if (parsed.baseCalls.length > 0) {
      const first20 = parsed.baseCalls.slice(0, 20).map((bc) => bc.base).join("");
      const hasMore = parsed.baseCalls.length > 20;
      card.createEl("div", {
        cls: "molbio-import-card-seq",
        text: `5' ${first20}${hasMore ? "…" : ""} 3'`,
      });
    }

    if (parsed.warnings.length > 0) {
      const warn = card.createEl("div", { cls: "molbio-import-warnings" });
      warn.setText(`${parsed.warnings.length} warning${parsed.warnings.length === 1 ? "" : "s"}:`);
      const ul = warn.createEl("ul");
      for (const w of parsed.warnings.slice(0, 4)) {
        ul.createEl("li", { text: w });
      }
      if (parsed.warnings.length > 4) {
        ul.createEl("li", { text: `…and ${parsed.warnings.length - 4} more` });
      }
    }
  }

  private updateDestination(): void {
    this.movedCompanion = null;
    const name = sanitizeVaultSegment((this.targetFilename || this.sourceFilename.replace(/\.(ab1|abi)$/i, "")).trim(), "imported-ab1");
    this.reviewedNotePath = name ? this.resolveUnusedNotePath(`Sanger/${name}.md`) : null;
    this.destinationEl?.setText(this.reviewedNotePath
      ? `Destination: ${this.reviewedNotePath}`
      : "Destination: Sanger/");
  }

  private showPreviewError(msg: string): void {
    this.previewEl.empty();
    // `white-space: pre-wrap` preserves the gcc-style
    // line/column caret formatting from parse-error.ts. Without it the
    // multi-line errors collapse onto one line and the caret loses its
    // alignment to the offending source character.
    this.previewEl.createEl("div", {
      cls: "molbio-import-error molbio-pre-wrap",
      text: msg,
    });
  }

  private showPreviewPlaceholder(message: string): void {
    this.previewEl.empty();
    this.previewEl.createDiv({
      cls: "molbio-import-placeholder",
      text: message,
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  private computeMeanQ(parsed: Ab1ParseResult): number {
    if (parsed.baseCalls.length === 0) return 0;
    const sum = parsed.baseCalls.reduce((acc, bc) => acc + bc.quality, 0);
    return sum / parsed.baseCalls.length;
  }

  // ── Create handler ─────────────────────────────────────────────────────────

  private async handleCreate(): Promise<void> {
    if (this.importing || this.closing || this.closed) return;
    this.importing = true;
    if (this.cancelBtn) this.cancelBtn.disabled = true;
    let saved = false;
    try {
      saved = await this.saveTrace() === true;
    } finally {
      this.importing = false;
      if (this.cancelBtn) this.cancelBtn.disabled = false;
      if (this.closed) this.onDismissed?.();
      else if (saved) this.close();
    }
  }

  private async saveTrace(): Promise<true | undefined> {
    if (!this.rawBuffer || !this.parsed) {
      notify.warn("Choose a trace first.");
      return;
    }
    if (!this.parsed.ok) {
      notify.error("Parse ABIF trace", "The file could not be parsed as a valid ABIF trace.");
      return;
    }

    // Snapshot all user-selected input before the first await. Folder creation
    // can yield long enough for a second file pick; mixing the old target path
    // with the new buffer/parse result would create a mislabeled trace.
    const traceBytes = this.rawBuffer.slice(0);
    const parsed = this.parsed;
    const sourceFilename = this.sourceFilename;
    const targetFilename = this.targetFilename;
    const userEditedFilename = this.userEditedFilename;
    const vaultTrace = this.existingVaultTrace;
    const selectedReference = this.referenceChoice;
    const fileReadToken = this.fileReadToken;

    const raw = (targetFilename || sourceFilename.replace(/\.(ab1|abi)$/i, "")).trim();
    const safe = sanitizeVaultSegment(raw, "imported-ab1");
    if (!safe) {
      notify.warn("Filename required.");
      return;
    }
    const desiredNotePath = `Sanger/${safe}.md`;
    const vault = this.app.vault;
    const moved = this.movedCompanion;
    const existingNote = moved && vault.getAbstractFileByPath(moved.path) === moved
      ? moved
      : vault.getAbstractFileByPath(desiredNotePath);
    const existingPath = existingNote?.path ?? desiredNotePath;
    const reviewedNotePath = this.reviewedNotePath ?? this.resolveUnusedNotePath(desiredNotePath);
    const companionIsCurrent = () => existingNote?.path === existingPath && vault.getAbstractFileByPath(existingPath) === existingNote;
    const checkCompanion = () => {
      if (!companionIsCurrent()) {
        throw new TraceCompanionMovedError(`${existingPath} was moved or replaced.`);
      }
    };
    const refreshCompanion = () => {
      this.updateDestination();
      if (existingNote instanceof TFile && existingNote.path !== existingPath
        && vault.getAbstractFileByPath(existingNote.path) === existingNote) {
        this.movedCompanion = existingNote;
        this.destinationEl?.setText(`Update destination: ${existingNote.path}`);
        notify.warn(`The companion moved to ${existingNote.path}. Review the updated destination and import again.`);
      } else {
        notify.warn(`The companion at ${existingPath} was replaced or removed. Review the destination and import again.`);
      }
    };
    let noteAction: "update" | "both" = "both";
    let existingSource: string | null = null;
    if (existingNote instanceof TFile) {
      try {
        existingSource = await this.app.vault.cachedRead(existingNote);
      } catch (error) {
        if (!companionIsCurrent()) refreshCompanion();
        else notify.error(`Read ${existingPath}`, error);
        return;
      }
      if (this.closed) return;
      const action = await chooseExistingNoteAction(this.app, existingPath, reviewedNotePath);
      if (action === "cancel" || this.closed) return;
      noteAction = action;
    }
    const notePath = noteAction === "update" ? existingPath : reviewedNotePath;

    this.progressEl.setText("Saving trace…");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Extension: preserve original (.ab1 or .abi)
    const ext = sourceFilename.match(/\.(ab1|abi)$/i)?.[0] ?? ".ab1";
    let targetPath = vaultTrace?.path ?? `Sanger/${safe}${ext}`;
    if (this.closed) return;
    if (noteAction === "update" && !companionIsCurrent()) {
      refreshCompanion();
      this.progressEl.setText("");
      return;
    }
    if (noteAction === "both" && this.app.vault.getAbstractFileByPath(notePath)) {
      this.reviewedNotePath = this.resolveUnusedNotePath(desiredNotePath);
      this.destinationEl?.setText(`Destination: ${this.reviewedNotePath}`);
      this.progressEl.setText("");
      notify.warn("The companion note destination is now occupied. Review the updated destination and import again.");
      return;
    }

    // Ensure the Sanger folder exists
    try {
      const folder = this.app.vault.getAbstractFileByPath("Sanger");
      if (!folder) {
        await this.app.vault.createFolder("Sanger");
      }
    } catch {
      // Folder may already exist — ignore the error
    }
    if (this.closed) return;

    // Binary collisions retain their separate safe overwrite review.
    const existingTrace = vaultTrace ? null : this.app.vault.getAbstractFileByPath(targetPath);
    let previousTraceBytes: Uint8Array | null = null;
    if (existingTrace instanceof TFile) {
      try {
        previousTraceBytes = new Uint8Array(await this.app.vault.readBinary(existingTrace));
      } catch (error) {
        notify.error(`Read ${existingTrace.path}`, error);
        this.progressEl.setText("");
        return;
      }
    }
    let collisionAction: "overwrite" | "rename" | "cancel" | null = null;
    if (this.closed) return;
    if (existingTrace) {
      const result = await confirmCollision(this.app, targetPath);
      collisionAction = result.action;
      if (result.action === "cancel") { this.progressEl.setText(""); return; }
      if (result.action === "rename" && result.newPath) targetPath = result.newPath;
    }

    let created: TFile | null = null;
    let traceWasCreated = false;
    let companion: TFile | null = null;
    let importedReferencePath: string | undefined;
    try {
      if (this.closed) return;
      if (this.fileReadToken !== fileReadToken || this.targetFilename !== targetFilename || this.referenceChoice !== selectedReference
        || (noteAction === "both" && this.reviewedNotePath !== null && this.reviewedNotePath !== reviewedNotePath)) {
        throw new Error("Import details changed while preparing. Review the destination and import again.");
      }
      if (noteAction === "update") checkCompanion();
      if (vaultTrace) {
        if (this.app.vault.getAbstractFileByPath(targetPath) !== vaultTrace
          || sha256HexFromBytes(new Uint8Array(await this.app.vault.readBinary(vaultTrace)))
            !== sha256HexFromBytes(new Uint8Array(traceBytes))) {
          throw new Error("Vault trace changed while importing. Choose it again.");
        }
        created = vaultTrace;
      } else if (existingTrace instanceof TFile && collisionAction === "overwrite") {
        const vault = this.app.vault as typeof this.app.vault & {
          modifyBinaryIfRevision?: (
            file: TFile,
            bytes: ArrayBuffer | Uint8Array,
            expectedRevision: string,
          ) => Promise<boolean>;
        };
        if (!previousTraceBytes || typeof vault.modifyBinaryIfRevision !== "function") {
          throw new Error("Safe binary overwrite is unavailable for this vault. Choose Rename instead.");
        }
        if (existingTrace.path !== targetPath || vault.getAbstractFileByPath(targetPath) !== existingTrace) {
          throw new Error(`${targetPath} changed while overwrite confirmation was open. Review it and retry.`);
        }
        const expectedRevision = `sha256:${sha256HexFromBytes(previousTraceBytes)}`;
        assertNonInventoryOutputTarget(vault, targetPath, new TextDecoder().decode(previousTraceBytes));
        const applied = await vault.modifyBinaryIfRevision(existingTrace, traceBytes, expectedRevision);
        if (!applied) {
          throw new Error(`${existingTrace.path} changed while overwrite confirmation was open. Review it and retry.`);
        }
        created = existingTrace;
      } else {
        created = await this.app.vault.createBinary(targetPath, traceBytes);
        traceWasCreated = true;
      }
      // Lineage is written only for an explicitly chosen reference. Updating
      // an existing trace note without a new choice keeps the link that note
      // already records instead of erasing or guessing one.
      const reference = selectedReference
        ? await this.resolveReferenceContext(selectedReference)
        : selectedReference === undefined && noteAction === "update" && existingSource !== null
          ? await this.resolveReferenceContext(this.recordedReferenceFile(existingSource, notePath))
          : {};
      if (selectedReference && !reference.referencePath) {
        throw new Error(`${selectedReference.path} no longer has a valid plasmid block. Choose another reference or import without one.`);
      }
      importedReferencePath = selectedReference ? reference.referencePath : undefined;
      const noteInput = {
        title: userEditedFilename ? raw : vaultTrace ? safe : parsed.sampleName?.trim() || safe,
        tracePath: targetPath,
        sourceFilename,
        sampleName: parsed.sampleName,
        baseCallCount: parsed.baseCalls.length,
        meanQuality: this.computeMeanQ(parsed),
        channelCount: parsed.channels.size,
        warnings: parsed.warnings,
        referenceName: reference.referenceName,
        referenceId: reference.referenceId,
        referencePath: reference.referencePath,
      };
      if (noteAction === "update" && existingNote instanceof TFile && existingSource !== null) {
        await processEditorSafeText(this.app, existingNote, notePath, (source) => {
          if (source !== existingSource) throw new Error(`${notePath} changed during confirmation. Review and retry.`);
          assertNonInventoryOutputTarget(this.app.vault, notePath, source);
          return updateTraceNotebookNote(source, noteInput, { clearReference: selectedReference === null });
        }, checkCompanion);
        companion = existingNote;
      } else {
        companion = await this.app.vault.create(notePath, buildTraceNotebookNote(noteInput));
      }
    } catch (err) {
      // Creating the trace and companion note is one logical import. If the
      // note write loses a race or fails, compensate the trace mutation. A
      // binary overwrite rolls back only when the imported bytes are still
      // current; a newly-created trace is deleted only when it is still the
      // exact file object created above.
      if (created) {
        try {
          if (traceWasCreated) {
            const live = this.app.vault.getAbstractFileByPath(created.path);
            const currentBytes = live === created
              ? new Uint8Array(await this.app.vault.readBinary(created))
              : null;
            if (
              currentBytes
              && sha256HexFromBytes(currentBytes) === sha256HexFromBytes(traceBytes)
            ) {
              await this.app.vault.delete(created);
            } else {
              notify.warn(`${created.path} changed after import; automatic cleanup was skipped.`);
            }
          } else if (previousTraceBytes) {
            const vault = this.app.vault as typeof this.app.vault & {
              modifyBinaryIfRevision?: (
                file: TFile,
                bytes: ArrayBuffer | Uint8Array,
                expectedRevision: string,
              ) => Promise<boolean>;
            };
            const importedRevision = `sha256:${sha256HexFromBytes(traceBytes)}`;
            const restored = await vault.modifyBinaryIfRevision?.(
              created,
              previousTraceBytes,
              importedRevision,
            );
            if (restored === false) {
              notify.warn(`${created.path} changed after import; automatic rollback was skipped.`);
            }
          }
        } catch (rollbackError) {
          console.warn("MolBio: failed to roll back incomplete AB1 import", rollbackError);
          notify.warn(`Trace write may need manual recovery: ${created.path}`);
        }
      }
      if (err instanceof TraceCompanionMovedError || (noteAction === "update" && !companionIsCurrent())) {
        refreshCompanion();
      } else if (noteAction === "both" && !companion && this.app.vault.getAbstractFileByPath(notePath)) {
        this.reviewedNotePath = this.resolveUnusedNotePath(desiredNotePath);
        this.destinationEl?.setText(`Destination: ${this.reviewedNotePath}`);
        notify.warn("The companion note destination changed during import. Review the updated destination and import again.");
      } else {
        notify.error("Import trace", err);
      }
      this.progressEl.setText("");
      return;
    }
    if (!created || !companion) return;

    // The trace + companion are durable beyond this point. Provenance,
    // callbacks, and navigation are best-effort and must never tell the user
    // that retrying the import is safe after both files already exist.
    // Stamp the resolved read reference so later alignment uses the same
    // plasmid that the companion note records.
    // Snapshot the companion's mtime immediately after
    // creation so safeProcessFrontMatter detects external rewrites (e.g.
    // Obsidian Sync, iCloud) that landed in the window between create()
    // and the stamping write. Conflict is non-fatal here — we already
    // imported the trace, and a later auto-MSA pass can re-stamp.
    if (importedReferencePath && noteAction !== "update") {
      const expectedMtime = companion.stat.mtime;
      try {
        await safeProcessFrontMatter(
          this.app,
          companion,
          (fm) => {
            fm.sanger_compared_to = importedReferencePath;
          },
          { expectedMtime },
        );
      } catch (err) {
        if (err instanceof SafeProcessConflictError) {
          notify.warn(
            `${companion.basename} changed during import, so the reference link could not be saved. Link the reference note manually if needed.`,
          );
        }
        // Non-fatal: frontmatter write failures should not block the import.
      }
    }

    try {
      await logActivity(
        this.app,
        companion,
        "import-ab1",
        `${sourceFilename} → ${targetPath}`,
        "user",
        {
          operationId: "import-ab1",
          outputNotePath: notePath,
          resultStatus: "succeeded",
        },
      );
    } catch (error) {
      console.warn("MolBio: AB1 import committed but activity logging failed", error);
      notify.warn(`Imported trace, but could not update the activity log for ${companion.basename}.`);
    }
    const successMessage = `${noteAction === "update" ? "Updated" : "Imported"} note ${notePath} from ${sourceFilename}`;
    const confirmation = document.createDocumentFragment();
    confirmation.append(`${successMessage}. `);
    const openNote = document.createElement("button");
    openNote.type = "button";
    openNote.className = "molbio-notice-action-btn";
    openNote.textContent = "Open note";
    openNote.addEventListener("click", () => { void revealWorkbenchFile(this.app, companion); });
    confirmation.append(openNote);
    notify.actionable(confirmation);
    this.progressEl.setText("Import complete.");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      this.onImported?.(companion);
    } catch (error) {
      console.warn("MolBio: AB1 import callback failed after commit", error);
    }

    // Land on the imported trace in a new tab, aligned to the reference
    // chosen here. Without a new choice the view finds the reference the
    // trace note records, or says that none is linked.
    void openSangerTraceReview(this.app, created, importedReferencePath).catch((error) => {
      console.warn("MolBio: AB1 import committed but the trace view did not open", error);
    });
    return true;
  }

  private findReadLinkedReference(traceFile: TFile | null): TFile | null {
    if (!traceFile) return null;
    const notes = this.app.vault.getMarkdownFiles();
    const linkedNote = notes.find((file) => {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      const trace = fm?.["molbio-verification-trace"];
      return typeof trace === "string" && noteReferencePath(trace, this.app, file.path) === traceFile.path;
    });
    const fm = (linkedNote
      ? this.app.metadataCache.getFileCache(linkedNote)
      : this.app.metadataCache.getFileCache(traceFile))?.frontmatter as Record<string, unknown> | undefined;
    return this.referenceFileFromMetadata(fm, linkedNote?.path ?? traceFile.path);
  }

  /** Match the recorded identity, never the position of a manually editable parent. */
  private referenceFileFromMetadata(fm: Record<string, unknown> | undefined, sourcePath = ""): TFile | null {
    if (typeof fm?.sanger_compared_to === "string") {
      const file = this.app.vault.getAbstractFileByPath(noteReferencePath(fm.sanger_compared_to, this.app, sourcePath));
      return file instanceof TFile ? file : null;
    }
    const id = fm?.["molbio-verification-reference-id"];
    const name = fm?.["molbio-verification-reference"];
    if (typeof name === "string") {
      const file = this.app.vault.getAbstractFileByPath(noteReferencePath(name, this.app, sourcePath));
      if (file instanceof TFile && file.extension === "md") return file;
    }
    const notes = this.app.vault.getMarkdownFiles();
    const matches = notes.filter((file) => typeof id === "string"
      ? this.app.metadataCache.getFileCache(file)?.frontmatter?.molbio_id === id
      : typeof name === "string" && file.basename === name);
    return matches.length === 1 ? matches[0] : null;
  }

  /** A reference this read is already linked to (vault trace or same filename). */
  private linkedReferenceSuggestion(): TFile | null {
    const linked = this.findReadLinkedReference(this.existingVaultTrace);
    if (linked || this.existingVaultTrace || !this.sourceFilename) return linked;
    const matchingNotes = this.app.vault.getMarkdownFiles().filter((file) => {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      const linkedTrace = fm?.["molbio-verification-trace"];
      return typeof linkedTrace === "string" && noteReferencePath(linkedTrace, this.app, file.path).split("/").pop() === this.sourceFilename;
    });
    if (matchingNotes.length !== 1) return null;
    return this.referenceFileFromMetadata(this.app.metadataCache.getFileCache(matchingNotes[0])?.frontmatter, matchingNotes[0].path);
  }

  /** The reference an existing companion note already records, for updates. */
  private recordedReferenceFile(noteSource: string, sourcePath = ""): TFile | null {
    const head = noteSource.startsWith("---\n") ? noteSource.slice(4, noteSource.indexOf("\n---", 4)) : "";
    const raw = head.match(/^sanger_compared_to:\s*(.+)$/m)?.[1]?.trim();
    if (!raw) return null;
    let path = raw;
    try { path = JSON.parse(raw) as string; } catch { /* plain YAML scalar */ }
    const file = this.app.vault.getAbstractFileByPath(noteReferencePath(path, this.app, sourcePath));
    return file instanceof TFile ? file : null;
  }

  /** Only sequence-backed notes can be compared to a trace. Keep known references first. */
  private async openReferencePicker(): Promise<void> {
    const button = this.referencePickerButton;
    if (!button || button.disabled) return;
    const token = this.fileReadToken;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const first = [this.referenceChoice, this.linkedReferenceSuggestion(), this.activeSuggestion]
        .filter((file): file is TFile => file instanceof TFile);
      const candidates = [...first, ...this.app.vault.getMarkdownFiles().sort((a, b) => a.path.localeCompare(b.path))];
      const seen = new Set<string>();
      const files: TFile[] = [];
      for (const file of candidates) {
        if (token !== this.fileReadToken || this.referencePickerButton !== button) return;
        if (seen.has(file.path)) continue;
        seen.add(file.path);
        if ((await this.resolveReferenceContext(file)).referencePath) files.push(file);
      }
      if (token !== this.fileReadToken || this.referencePickerButton !== button) return;
      if (files.length === 0) {
        notify.warn("No reference notes have a sequence. Add a sequence to a plasmid note, then try again.");
        return;
      }
      new VaultReferencePicker(this.app, files, (file) => this.chooseReference(file)).open();
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }

  private chooseReference(file: TFile): void {
    const token = this.fileReadToken;
    const pickVersion = ++this.referencePickVersion;
    this.createBtn?.setAttribute("disabled", "true");
    void this.resolveReferenceContext(file).then((reference) => {
      if (token !== this.fileReadToken || pickVersion !== this.referencePickVersion) return;
      if (!reference.referencePath) {
        notify.warn(`${file.path} has no valid sequence. Add a sequence or choose another reference.`);
        return;
      }
      this.referenceChoice = file;
      void this.refreshReferenceBanner(token);
    }).finally(() => {
      if (token === this.fileReadToken && pickVersion === this.referencePickVersion && this.parsed?.ok) {
        this.createBtn?.removeAttribute("disabled");
      }
    });
  }

  private async refreshReferenceBanner(token: number): Promise<void> {
    const renderToken = ++this.referenceRenderToken;
    const selected = this.referenceChoice ? await this.resolveReferenceContext(this.referenceChoice) : {};
    const candidates: Array<{ file: TFile; kind: "linked" | "active" }> = [];
    const linkedFile = this.linkedReferenceSuggestion();
    if (linkedFile) candidates.push({ file: linkedFile, kind: "linked" });
    if (this.activeSuggestion) candidates.push({ file: this.activeSuggestion, kind: "active" });
    const suggestions: Array<{ file: TFile; kind: "linked" | "active"; name: string }> = [];
    for (const candidate of candidates) {
      if (candidate.file.path === this.referenceChoice?.path) continue;
      if (suggestions.some((entry) => entry.file.path === candidate.file.path)) continue;
      const context = await this.resolveReferenceContext(candidate.file);
      if (context.referencePath) suggestions.push({ ...candidate, name: context.referenceName ?? candidate.file.basename });
    }
    if (token !== this.fileReadToken || renderToken !== this.referenceRenderToken || !this.referenceBanner?.isConnected) return;
    this.referenceBanner.setText(selected.referencePath
      ? `Reference: ${selected.referenceName} (${selected.referencePath}). The trace note will link to it as its parent.`
      : "No reference. The trace imports without a parent link.");
    this.referenceBanner.classList.toggle("is-linked", Boolean(selected.referencePath));
    if (this.referenceClearButton) this.referenceClearButton.hidden = !this.referenceChoice;
    const list = this.referenceSuggestionsEl;
    if (!list) return;
    list.empty();
    for (const suggestion of suggestions) {
      const button = list.createEl("button", {
        cls: "molbio-import-ab1-reference-suggestion",
        attr: {
          type: "button",
          "data-reference-path": suggestion.file.path,
          "aria-label": `Use ${suggestion.kind === "active" ? "active note" : "linked reference"} ${suggestion.name}, ${suggestion.file.path}`,
        },
      });
      button.createEl("span", {
        cls: "molbio-import-ab1-reference-suggestion-kind",
        text: suggestion.kind === "active" ? "Use active note" : "Use linked reference",
      });
      button.createEl("span", { cls: "molbio-import-ab1-reference-suggestion-name", text: suggestion.name });
      button.createEl("span", { cls: "molbio-import-ab1-reference-suggestion-path", text: suggestion.file.path });
      button.addEventListener("click", () => this.chooseReference(suggestion.file));
    }
  }

  /** Resolve exactly the given note as a reference; no fallbacks. */
  private async resolveReferenceContext(candidate: TFile | null): Promise<{
    referenceName?: string;
    referenceId?: string;
    referencePath?: string;
  }> {
    if (!candidate || candidate.extension !== "md") return {};
    try {
      const source = await this.app.vault.cachedRead(candidate);
      const block = extractFirstPlasmidBlock(source);
      if (!block) return {};
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok || !parsed.plasmid.sequence?.trim()) return {};
      const fm = this.app.metadataCache.getFileCache(candidate)?.frontmatter as Record<string, unknown> | undefined;
      return {
        referenceName: parsed.plasmid.name,
        referencePath: candidate.path,
        referenceId: typeof fm?.molbio_id === "string" && fm.molbio_id.trim().length > 0
          ? fm.molbio_id.trim()
          : undefined,
      };
    } catch {
      return {};
    }
  }

  // findUnusedPath consolidated into ../vault-names#findUnusedVaultPath (Z-5).
  // The canonical helper throws on pathological 10k collisions; we keep the
  // original non-throwing semantics with a timestamp fallback.
  private resolveUnusedNotePath(path: string): string {
    try {
      return findUnusedVaultPath(this.app, path);
    } catch {
      const dot = path.lastIndexOf(".");
      const stem = dot >= 0 ? path.slice(0, dot) : path;
      const ext = dot >= 0 ? path.slice(dot) : "";
      return `${stem}-${Date.now()}${ext}`;
    }
  }
}
