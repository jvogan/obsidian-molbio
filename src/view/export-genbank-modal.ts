import { writeWithPrivateOwnership, prepareStandaloneExport, StandaloneExportCancelled, StandaloneExportPrivacy } from "../standalone-export-privacy";
import { activeMultipartFeatures } from "../plasmid/multipart";
import { readGenBankArchive, genBankExportDisclosure, type GenBankArchive } from "../plasmid/genbank-archive";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import { encodeSnapGeneDna, validateSnapGeneExport, SNAPGENE_EXPORT_DISCLOSURE } from "../plasmid/snapgene-write";
/**
 * export-genbank-modal.ts — Modal that serializes a plasmid note into a
 * GenBank flat-file or SnapGene (.dna) binary and saves it in the active vault.
 *
 * Layout:
 *   - Title naming both formats (GenBank, SnapGene (.dna))
 *   - Hint text describing what will be created
 *   - Filename input (defaults to "{plasmid.name}.gb", sanitized)
 *   - Preview pane — first ~30 lines of the generated GenBank text
 *   - Save / Cancel buttons (Cmd+Enter submits)
 */

import { App, Setting, TFile } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { plasmidToGenBank } from "../plasmid/genbank";
import { displayFeatureCount, plasmidFeatureCount } from "../plasmid/display-features";
import type { Plasmid } from "../plasmid/types";
import { logActivity } from "./activity-log";
import { createExportContinuityReport, notifyExportFailure, notifyExportReport, renderExportReportReceipt } from "./export-continuity";
import { renderModalFooter } from "./modal-footer-actions";
import { withBusyButton } from "./modal-utils";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import {
  collectExportWarnings,
  defaultGenBankExportOptions,
  resolveVaultRelativeExportPath,
  sourceFolderExportFilename,
  type VaultRelativeExportPathResolution,
  type GenBankExportOptionModel,
  type GenBankExportExtension,
} from "./export-options";

export interface ExportGenBankOptions {
  app: App;
  /** The source plasmid note file (used for activity logging). */
  file: TFile;
  /** The already-parsed Plasmid to export. */
  plasmid: Plasmid;
  initialFormat?: SequenceExportExtension;
}

type SequenceExportExtension = GenBankExportExtension | "dna";

function buildGenBankPreviewText(text: string, maxLines = 30): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;

  const originIndex = lines.findIndex((line) => /^ORIGIN\b/.test(line));
  if (originIndex < 0 || originIndex < maxLines - 2) {
    return lines.slice(0, maxLines).join("\n");
  }

  const tailCount = Math.min(10, lines.length - originIndex);
  const headCount = Math.max(8, maxLines - tailCount - 1);
  const omittedCount = Math.max(0, originIndex - headCount);
  const head = lines.slice(0, headCount);
  const tail = lines.slice(originIndex, Math.min(lines.length, originIndex + tailCount));

  return [
    ...head,
    `… ${omittedCount.toLocaleString()} lines omitted; ORIGIN preview follows …`,
    ...tail,
  ].join("\n");
}

export class ExportGenBankModal extends MolBioModal {
  private readonly file: TFile;
  private plasmid: Plasmid;
  private archive?: GenBankArchive;
  private representation: "current" | "original" = "current";
  private reviewedSource?: string;
  private reviewedPlan?: ReturnType<ExportGenBankModal["buildExportPlan"]>;
  private currentSettingsEl?: HTMLElement;
  private sourceSettingsEl?: HTMLElement;

  private targetFilename: string;
  private extension: SequenceExportExtension = "gb";
  private accession = "";
  private definition = "";
  private comment = "";
  private locusName = "";
  private includeFeatures = true;
  private includeSequence = true;
  private lineWidth = 60;
  private openAfterExport = false;
  private filenameInput: HTMLInputElement | null = null;
  private formatSelect: HTMLSelectElement | null = null;
  private openAfterExportToggle: HTMLInputElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;
  private pathEl: HTMLElement | null = null;
  private reportHint: HTMLElement | null = null;
  private warningsEl: HTMLElement | null = null;
  private previewEl: HTMLElement | null = null;
  private isExporting = false;

  constructor(opts: ExportGenBankOptions) {
    super(opts.app, { title: "Export GenBank / SnapGene" });
    this.file = opts.file;
    this.plasmid = opts.plasmid;

    const defaults = defaultGenBankExportOptions(opts.plasmid.name);
    this.targetFilename = sourceFolderExportFilename(opts.file.path, defaults.fileName ?? "plasmid.gb");
    this.extension = opts.initialFormat ?? defaults.extension;
    if (opts.initialFormat) this.targetFilename = replaceGenBankExtension(this.targetFilename, this.extension);
    this.includeFeatures = defaults.includeFeatures;
    this.includeSequence = defaults.includeSequence;
    this.lineWidth = defaults.lineWidth;
    this.locusName = opts.plasmid.genbank?.locus ?? opts.plasmid.name;
    this.definition = opts.plasmid.genbank?.definition ?? opts.plasmid.name;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    this.isExporting = false;
    this.reviewedPlan = undefined;
    try {
      const source = await this.app.vault.read(this.file);
      if (!this.isModalSessionCurrent(session)) return;
      const parsed = parsePlasmidBlock(extractPlasmidBlockBody(source));
      if (!parsed.ok) throw new Error("The plasmid could not be read.");
      this.plasmid = parsed.plasmid;
      this.locusName = parsed.plasmid.genbank?.locus ?? parsed.plasmid.name;
      this.definition = parsed.plasmid.genbank?.definition ?? parsed.plasmid.name;
      this.reviewedSource = source;
      this.archive = readGenBankArchive(source);
    } catch (error) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Read export source", error);
      this.close();
      return;
    }
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-export-genbank-modal");

    if (this.archive) {
      const sourceSetting = new Setting(contentEl).setName("Export source").addDropdown((dropdown) => {
        dropdown.addOption("current", "Current record");
        dropdown.addOption("original", "Original import");
        dropdown.setValue(this.representation);
        dropdown.onChange((value) => {
          this.representation = value === "original" ? "original" : "current";
          if (this.currentSettingsEl) this.currentSettingsEl.hidden = this.representation === "original";
          this.updatePreview();
        });
      });
      this.sourceSettingsEl = sourceSetting.settingEl;
    }

    // ── Filename input ────────────────────────────────────────────────────
    new Setting(contentEl)
      .setName("Vault path")
      .addText((text) => {
        text.setValue(this.targetFilename);
        text.setPlaceholder("plasmid.gb");
        text.inputEl.setAttribute("aria-label", "GenBank export filename");
        text.onChange((v) => {
          this.targetFilename = v;
          this.extension = inferGenBankExtension(v, this.extension);
          this.updatePreview();
        });
        this.filenameInput = text.inputEl;
      });

    new Setting(contentEl)
      .setName("Format")
      .addDropdown((dropdown) => {
        dropdown.addOption("gb", "GenBank (.gb)");
        dropdown.addOption("gbk", "GenBank (.gbk)");
        dropdown.addOption("dna", "SnapGene (.dna)");
        dropdown.setValue(this.extension);
        dropdown.selectEl.setAttribute("aria-label", "Sequence export format");
        this.formatSelect = dropdown.selectEl;
        dropdown.onChange((value) => {
          this.extension = value === "dna" ? "dna" : value === "gbk" ? "gbk" : "gb";
          this.targetFilename = replaceGenBankExtension(this.targetFilename, this.extension);
          if (this.filenameInput) this.filenameInput.value = this.targetFilename;
          this.updatePreview();
        });
      });

    const currentSettings = contentEl.createDiv();
    this.currentSettingsEl = currentSettings;
    currentSettings.hidden = this.representation === "original";
    new Setting(currentSettings)
      .setName("Accession")
      .addText((text) => {
        text.setPlaceholder("Optional, e.g. SYN000001");
        text.inputEl.setAttribute("aria-label", "GenBank accession");
        text.onChange((v) => {
          this.accession = v;
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("Definition")
      .addText((text) => {
        text.setValue(this.definition);
        text.inputEl.setAttribute("aria-label", "GenBank definition");
        text.onChange((v) => {
          this.definition = v;
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("LOCUS name")
      .setDesc("Names over 16 characters use the accession, or are cut to 16.")
      .addText((text) => {
        text.setValue(this.locusName);
        text.inputEl.setAttribute("aria-label", "GenBank LOCUS name");
        text.onChange((v) => {
          this.locusName = v;
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("Features")
      .addToggle((toggle) => {
        toggle.setValue(this.includeFeatures);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Include GenBank FEATURES table");
        toggle.onChange((v) => {
          this.includeFeatures = v;
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("Sequence")
      .addToggle((toggle) => {
        toggle.setValue(this.includeSequence);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Include GenBank ORIGIN sequence");
        toggle.onChange((v) => {
          this.includeSequence = v;
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("Bases per line")
      .addDropdown((dropdown) => {
        for (const value of ["40", "50", "60", "70", "80"]) dropdown.addOption(value, value);
        dropdown.setValue(String(this.lineWidth));
        dropdown.selectEl.setAttribute("aria-label", "Bases per line");
        dropdown.onChange((value) => {
          this.lineWidth = Number(value);
          this.updatePreview();
        });
      });

    new Setting(currentSettings)
      .setName("Comment")
      .addTextArea((text) => {
        text.inputEl.rows = 3;
        text.setPlaceholder("Optional");
        text.inputEl.setAttribute("aria-label", "GenBank comment");
        text.onChange((v) => {
          this.comment = v;
          this.updatePreview();
        });
      });

    new Setting(contentEl)
      .setName("Open after export")
      .addToggle((toggle) => {
        toggle.setValue(this.openAfterExport);
        this.openAfterExportToggle = toggle.toggleEl.querySelector<HTMLInputElement>("input");
        this.openAfterExportToggle?.setAttribute("aria-label", "Open GenBank file after export");
        toggle.onChange((v) => {
          this.openAfterExport = v;
        });
      });

    this.pathEl = contentEl.createEl("p", {
      cls: "molbio-modal-hint",
    });
    this.pathEl.setAttribute("role", "status");
    this.pathEl.setAttribute("aria-live", "polite");
    this.reportHint = contentEl.createEl("p", { cls: "molbio-modal-hint", text: "Also saves a report note." });
    this.warningsEl = contentEl.createDiv({ cls: "molbio-export-warnings" });
    this.warningsEl.id = "molbio-export-genbank-warnings";
    this.warningsEl.setAttribute("role", "status");
    this.warningsEl.setAttribute("aria-live", "polite");

    // ── Preview pane ──────────────────────────────────────────────────────
    contentEl.createEl("div", {
      cls: "molbio-export-preview-label",
      text: "Preview",
    });

    this.previewEl = contentEl.createEl("pre", {
      cls: "molbio-export-preview",
    });
    this.updatePreview();

    // ── Save / cancel ─────────────────────────────────────────────────────
    // Shared footer component: one primary export action + a Cancel close
    // button. The component auto-wires Cmd/Ctrl+Enter on the single primary
    // (no need for an explicit scope.register here), and we recover the
    // saveBtn reference via the primary `.mod-cta` selector so updatePreview()
    // can keep mutating disabled/title/aria-describedby as the user types.
    const footerRender = renderModalFooter(contentEl, this, {
      actions: [
        {
          label: "Export",
          primary: true,
          canRestore: () => this.isModalSessionCurrent(session),
          onClick: () => this.handleExport(),
        },
      ],
      closeLabel: "Cancel",
    });
    this.saveBtn = footerRender.actionsEl.querySelector<HTMLButtonElement>(
      "button.molbio-modal-footer-action.mod-cta",
    );
    this.updatePreview();

    // Disable Save when filename is empty; re-enable as the user types.
    if (this.filenameInput && this.saveBtn) {
      const filenameInput = this.filenameInput;
      filenameInput.addEventListener("input", () => {
        this.updatePreview();
      });
    }

    // Focus the filename input so the user can immediately rename.
    if (this.filenameInput) {
      this.focusInitialControl(this.filenameInput, { selectText: true });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  private async handleExport(): Promise<void> {
    if (this.isExporting) return;
    const session = this.captureModalSession();
    const plan = this.reviewedPlan;
    if (!plan) return;
    if (!plan.options.fileName) {
      notify.warn("Filename required.");
      return;
    }
    const warnings = plan.format === "snapgene" || plan.representation === "original" ? plan.path.warnings : collectExportWarnings({
      kind: "genbank",
      plasmid: this.plasmid,
      path: plan.path,
      genBank: plan.options,
    });
    const blocking = warnings.find((warning) => warning.severity === "error");
    if (blocking) {
      notify.warn(`Fix export issue before saving: ${blocking.message}`);
      this.updatePreview();
      return;
    }

    let filename = plan.path.path;
    const desiredFilename = plan.path.desiredPath;
    const saveBtn = this.saveBtn;
    const reviewedSource = this.reviewedSource;
    // When resolveCollisionSuffix renames the export (e.g.
    // "plasmid.gb" → "plasmid-2.gb"), detect the rename and surface it
    // explicitly so the user can find the file later AND understand
    // WHY the name shifted.
    const suffixed = filename !== desiredFilename;

    // Route through withBusyButton when we have a button reference
    // so aria-busy + label swap + finally cleanup is consistent with every
    // other create/export button in the plugin. The `isExporting` flag stays
    // so updatePreview() can keep gating the button across re-renders.
    const run = async (): Promise<void> => {
      let ownerPath: string | undefined;
      const onOwnerWritten = (file: TFile) => { ownerPath = file.path; };
      this.isExporting = true;
      try {
        const currentSource = await this.app.vault.read(this.file);
        if (!this.isModalSessionCurrent(session)) return;
        if (reviewedSource !== currentSource) {
          notify.warn("Source changed; reopen the export to review it again.");
          return;
        }
        if (plan.format === "snapgene") {
          await this.saveSnapGene(plan, suffixed, session, onOwnerWritten);
          return;
        }
        await ensureParentFolder(this.app, filename);
        const privacy = await prepareStandaloneExport(this.app, [this.file.path]);
        await privacy.assertCurrent();
        filename = privacy.label(filename);
        const text = privacy.text(plan.text, "COMMENT", { retainFragmentEvidence: /^ORIGIN\b/m.test(plan.text) });
        // Privacy screening can withhold the whole record; never save that as an export.
        if (!/^LOCUS\s/m.test(text)) {
          notify.warn("Nothing was exported: this record matches private material elsewhere in your vault.");
          return;
        }
        const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [this.file.path] }, { path: filename, content: text }, {
          onOwnerWritten,
        });
        let reportPath: string | null = null;
        let reportSkipped = false;
        // The continuity report describes modeled feature carryover. An exact
        // historical export must not claim the current DNA or feature count.
        if (plan.representation === "current") {
          try {
            reportPath = await createExportContinuityReport({
              app: this.app,
              sourceFile: this.file,
              plasmid: this.plasmid,
              operationName: "export-genbank",
              exportLabel: "GenBank",
              artifactPath: filename,
              artifactKind: "genbank",
              outputs: [
                { label: "Sequence length", value: this.plasmid.length, unit: "bp" },
                { label: "Feature count", value: displayFeatureCount(this.plasmid.features, this.plasmid.length, this.plasmid.topology) },
              ],
            });
          } catch (reportErr) {
            if (reportErr instanceof StandaloneExportCancelled) reportSkipped = true;
            else notify.error(`GenBank exported to ${filename}, but the Notebook report could not be created`, reportErr);
          }
        }

        await logActivity(
          this.app,
          this.file,
          "export-genbank",
          plan.representation === "original"
            ? `Original import → ${filename}; excludes later edits.`
            : `${this.plasmid.name} → ${filename}`,
          "user",
          reportPath
            ? {
                operationId: "export-genbank",
                outputNotePath: reportPath,
                reportPath,
                resultStatus: "succeeded",
              }
            : {
                operationId: "export-genbank",
                resultStatus: "succeeded",
              },
        );

        await this.finishExport(session, created, reportPath ?? ownerPath ?? null,
          suffixed ? desiredFilename : undefined, reportPath && reportPath !== ownerPath ? ownerPath : undefined, reportSkipped);
      } catch (err) {
        if (!(err instanceof StandaloneExportCancelled)) notifyExportFailure(this, "Create file", err, ownerPath, () => { if (this.isModalSessionCurrent(session)) this.closeNow(); });
      } finally {
        if (this.isModalSessionCurrent(session)) {
          this.isExporting = false;
          if (this.reviewedPlan) this.updatePreview();
        }
      }
    };

    if (saveBtn) {
      await withBusyButton(saveBtn, "Exporting…", run);
    } else {
      await run();
    }
  }

  private async saveSnapGene(
    plan: ReturnType<ExportGenBankModal["buildExportPlan"]>, suffixed: boolean, session: number, onOwnerWritten: (file: TFile) => void,
  ): Promise<void> {
    let privacy = await prepareStandaloneExport(this.app, [this.file.path]);
    // After consent the working object below carries no references; the source note's public activity log still
    // needs private text projected out of the file name, so keep the object that has them.
    const publicNames = privacy;
    await privacy.assertCurrent();
    if (!this.isModalSessionCurrent(session)) return;
    const source = await this.app.vault.read(this.file);
    if (!this.isModalSessionCurrent(session)) return;
    if (this.reviewedSource !== source) {
      notify.warn("Source changed; reopen the export to review it again.");
      return;
    }
    // Binary fields are literal, not Markdown. Neutralize comment openers in
    // the probe only; the entity prefix always enables the matcher's literal
    // scan, including frontmatter, fences and link destinations. Exported
    // values stay exact, and the shared Markdown matcher stays unchanged.
    const matchesPlainText = (value: string) => privacy.matches(value)
      || privacy.matches("&#32;" + value.replace(/[<%]/g, char => char === "<" ? "&lt;" : "&#37;"));
    const evidence = [plan.path.path, this.plasmid.name, this.plasmid.sequence ?? "",
      ...this.plasmid.features.flatMap(f => [f.name, f.type, f.notes ?? ""])];
    if (evidence.some(matchesPlainText) || matchesPlainText(evidence.join("\n"))) {
      privacy = await prepareStandaloneExport(this.app, [this.file.path], true,
        new StandaloneExportPrivacy(privacy.references, true, privacy.assertCurrent, privacy.recordWritten));
      await privacy.assertCurrent();
      if (!this.isModalSessionCurrent(session)) return;
    }
    const content = encodeSnapGeneDna(this.plasmid);
    const filename = plan.path.path;
    await ensureParentFolder(this.app, filename);
    let reportPath: string | null = null;
    const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [this.file.path] }, { path: filename, content }, {
      onOwnerWritten: file => { reportPath = file.path; onOwnerWritten(file); },
    });
    // The source note's activity log is public text: name the file as the GenBank export does, with any private
    // text in its name projected out (the file itself keeps the name the user chose and is owned as private).
    await logActivity(this.app, this.file, "export-snapgene", `${this.plasmid.name} → ${publicNames.label(filename)}`, "user",
      { operationId: "export-snapgene", resultStatus: "succeeded" });
    await this.finishExport(session, created, reportPath, suffixed ? plan.path.desiredPath : undefined);
  }

  private async finishExport(
    session: number, created: TFile, reportPath: string | null, collisionPath?: string, privateReportPath?: string, reportSkipped = false,
  ): Promise<void> {
    const detail = [collisionPath ? `${collisionPath} already existed.` : "", reportSkipped ? "Report skipped." : ""].filter(Boolean).join(" ") || undefined;
    const dialogOpen = this.isModalSessionCurrent(session) && this.contentEl.isConnected;
    if (dialogOpen && !this.openAfterExport) {
      this.previewEl = null;
      this.reviewedPlan = undefined;
      renderExportReportReceipt(this, created.path, reportPath, () => this.closeNow(), detail, privateReportPath);
      return;
    }
    if (dialogOpen && this.openAfterExport) {
      try {
        await revealWorkbenchFile(this.app, created);
      } catch (error) {
        if (!this.isModalSessionCurrent(session) || !this.contentEl.isConnected) {
          notifyExportReport(this.app, created.path, reportPath, true, detail, privateReportPath);
          notify.error("Open exported file", error);
          return;
        }
        this.previewEl = null;
        this.reviewedPlan = undefined;
        renderExportReportReceipt(this, created.path, reportPath, () => this.closeNow(),
          [detail, "Saved, but could not open the file."].filter(Boolean).join(" "), privateReportPath);
        const footer = this.contentEl.querySelector<HTMLElement>(".molbio-modal-footer-buttons") ?? this.contentEl;
        const retry = footer.createEl("button", { text: "Open again", cls: "mod-cta", attr: { type: "button" } });
        retry.addEventListener("click", () => {
          retry.disabled = true;
          void revealWorkbenchFile(this.app, created).then(() => {
            if (this.isModalSessionCurrent(session)) this.closeNow();
          }).catch((retryError: unknown) => {
            retry.disabled = false;
            notify.error("Open exported file", retryError);
          });
        });
        retry.focus();
        notify.error("Open exported file", error);
        return;
      }
      if (this.isModalSessionCurrent(session)) this.closeNow();
    }
    notifyExportReport(this.app, created.path, reportPath, true, detail, privateReportPath);
  }

  private currentOptions(): GenBankExportOptionModel {
    return defaultGenBankExportOptions(this.plasmid.name, {
      extension: this.extension === "dna" ? "gb" : this.extension,
      fileName: this.targetFilename,
      accession: this.accession,
      comment: this.comment,
      definition: this.definition,
      locusName: this.locusName,
      includeFeatures: this.includeFeatures,
      includeSequence: this.includeSequence,
      lineWidth: this.lineWidth,
    });
  }

  private resolveExportPath(options: GenBankExportOptionModel) {
    return resolveVaultRelativeExportPath({
      fileName: options.fileName,
      fallbackStem: this.plasmid.name,
      extension: this.extension === "dna" ? ["dna"] : options.extension === "gbk" ? ["gbk", "gb"] : ["gb", "gbk"],
      existingPaths: this.app.vault.getFiles().map((file) => file.path),
      caseSensitive: false,
    });
  }

  private buildExportPlan(): {
    options: GenBankExportOptionModel;
    path: VaultRelativeExportPathResolution;
    text: string;
    representation: "current" | "original";
    format: "genbank" | "snapgene";
  } {
    const options = this.currentOptions();
    const path = this.resolveExportPath(options);
    if (this.extension === "dna") {
      validateSnapGeneExport(this.plasmid);
      const count = plasmidFeatureCount(this.plasmid);
      return { options, path, text: `Current record → SnapGene (.dna)\n${this.plasmid.length.toLocaleString()} bp · ${this.plasmid.topology}\n${count.toLocaleString()} feature${count === 1 ? "" : "s"}`, representation: "current", format: "snapgene" };
    }
    const text = this.representation === "original" && this.archive ? this.archive.originalText : plasmidToGenBank(this.plasmid, {
      accession: options.accession,
      comment: options.comment,
      definition: options.definition,
      locusName: options.locusName,
      includeFeatures: options.includeFeatures,
      includeSequence: options.includeSequence,
      lineWidth: options.lineWidth,
    });
    return { options, path, text, representation: this.representation, format: "genbank" };
  }

  private updatePreview(): void {
    const snapgene = this.extension === "dna";
    this.reportHint?.setText(snapgene || this.representation === "original"
      ? "Private exports also save a report note." : "Also saves a report note.");
    if (this.formatSelect) this.formatSelect.value = this.extension;
    this.filenameInput?.setAttribute("aria-label", snapgene ? "SnapGene export filename" : "GenBank export filename");
    this.openAfterExportToggle?.setAttribute("aria-label", snapgene ? "Open SnapGene file after export" : "Open GenBank file after export");
    if (this.currentSettingsEl) this.currentSettingsEl.hidden = snapgene || this.representation === "original";
    if (this.sourceSettingsEl) this.sourceSettingsEl.hidden = snapgene;
    let plan: ReturnType<ExportGenBankModal["buildExportPlan"]>;
    try { plan = this.buildExportPlan(); }
    catch (error) {
      this.reviewedPlan = undefined;
      const message = error instanceof Error ? error.message : String(error);
      this.previewEl?.setText(message);
      this.warningsEl?.empty();
      this.warningsEl?.createDiv({ cls: "molbio-export-warning molbio-export-warning--error", text: message });
      if (this.saveBtn) { this.saveBtn.disabled = true; this.saveBtn.setAttribute("aria-description", message); }
      return;
    }
    this.reviewedPlan = plan;
    const warnings = plan.format === "snapgene" || plan.representation === "original" ? plan.path.warnings : collectExportWarnings({
      kind: "genbank",
      plasmid: this.plasmid,
      path: plan.path,
      genBank: plan.options,
    });
    const blocking = warnings.find((warning) => warning.severity === "error");
    if (this.pathEl) {
      this.pathEl.setText(`${plan.path.collisionSuffix ? "Name taken. " : ""}Path: ${plan.path.path}`);
    }
    if (this.warningsEl) {
      this.warningsEl.empty();
      for (const warning of warnings) {
        if (warning.code === "path-collision") continue;
        this.warningsEl.createDiv({
          cls: `molbio-export-warning molbio-export-warning--${warning.severity}`,
          text: warning.message,
        });
      }
    }
    if (this.saveBtn) {
      const disabled = this.isExporting || !plan.options.fileName || !!blocking;
      const disabledReason = this.isExporting
        ? "Export is already in progress."
        : blocking
        ? `Fix export issue before saving: ${blocking.message}`
        : !plan.options.fileName
          ? "Enter a filename before saving."
          : "";
      this.saveBtn.disabled = disabled;
      this.saveBtn.setAttribute("aria-disabled", String(disabled));
      if (disabledReason) {
        this.saveBtn.dataset.disabledReason = disabledReason;
        this.saveBtn.setAttribute("aria-description", disabledReason);
      } else {
        delete this.saveBtn.dataset.disabledReason;
        this.saveBtn.removeAttribute("aria-description");
      }
      if (blocking && this.warningsEl) {
        this.saveBtn.setAttribute("aria-describedby", this.warningsEl.id);
      } else {
        this.saveBtn.removeAttribute("aria-describedby");
      }
    }
    if (this.previewEl) {
      const disclosure = plan.format === "snapgene" ? SNAPGENE_EXPORT_DISCLOSURE : this.archive ? genBankExportDisclosure(this.archive, this.representation === "original", this.includeFeatures ? activeMultipartFeatures(this.plasmid).length : 0) : "";
      // The SnapGene export has no GenBank text to align: its preview is the disclosure alone, so it wraps (a 268-character
      // line in a non-wrapping box hid "Left out" and the Share sentence behind a sideways scroll).
      this.previewEl.classList.toggle("is-prose", plan.format === "snapgene");
      const text = plan.format === "genbank" && plan.representation === "current"
        ? plan.text.replace(/^ACCESSION[ \t]+\.?[ \t]*\r?\n/m, "") : plan.text;
      this.previewEl.setText((disclosure ? `${disclosure}\n\n` : "") + buildGenBankPreviewText(text));
    }
  }
}

function inferGenBankExtension(fileName: string, fallback: SequenceExportExtension): SequenceExportExtension {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".gbk")) return "gbk";
  if (lower.endsWith(".gb")) return "gb";
  if (lower.endsWith(".dna")) return "dna";
  return fallback;
}

function replaceGenBankExtension(fileName: string, extension: SequenceExportExtension): string {
  const trimmed = fileName.trim();
  const withoutExtension = trimmed.replace(/\.(gb|gbk|dna)$/i, "");
  return `${withoutExtension || "plasmid"}.${extension}`;
}

async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parts = filePath.slice(0, slash).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (app.vault.getAbstractFileByPath(current)) continue;
    await app.vault.createFolder(current);
  }
}
