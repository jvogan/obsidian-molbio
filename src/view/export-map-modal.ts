/**
 * export-map-modal.ts — Confirmation modal for "Export map as PNG".
 *
 * Layout (top → bottom):
 *   - Title: "Export map as PNG"
 *   - Hint line (plasmid name + length)
 *   - Filename input (editable, defaults to "{name}-map.png")
 *   - Inline SVG preview (small, non-interactive)
 *   - Cancel / Export buttons (Cmd+Enter submits)
 *
 * On confirm, delegates to `exportMapAsPng()` which handles the actual
 * rendering and vault save. The modal shows a loading state while the
 * async work completes.
 */

import { App, Setting, TFile } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { renderPlasmid } from "../plasmid/render";
import { DEFAULT_VIEWPORT } from "../plasmid/types";
import type { Plasmid } from "../plasmid/types";
import { captureStandaloneExportPrivacy, StandaloneExportPrivacy, StandaloneExportCancelled } from "../standalone-export-privacy";
import { buildCircularMapExportLayout, buildLinearMapExportSvg, exportMapAsPng, planMapPngRaster, screenedMapPath, screenMapExport, type LinearMapExportSource, type MapPrimerExportSource } from "./export-map";
import { planUnnamedNamesNote, unnamedMapNames, unnamedMapNoteLines, shortenedMapFeatureNames } from "./export-unnamed-names";
import { logActivity } from "./activity-log";
import { createExportContinuityReport, notifyExportFailure, notifyExportReport, renderExportReportReceipt } from "./export-continuity";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { applyMapExportTheme, resolveSvgExportBackgroundColor } from "./svg-export-style";
import {
  collectExportWarnings,
  defaultMapExportOptions,
  normalizeMapExportOptions,
  resolveVaultRelativeExportPath,
  type MapExportOptionModel,
  type VaultRelativeExportPathResolution,
} from "./export-options";
import { rafDebounce } from "./ui-utils";

export interface ExportMapOptions extends MapPrimerExportSource {
  app: App;
  /** The source plasmid note file (for activity logging). */
  file: TFile;
  /** The parsed Plasmid to export. */
  plasmid: Plasmid;
  /**
   * Export the linear restriction map with these cuts. The Workbench passes
   * it when its Map tab shows the linear projection, so the PNG matches
   * what the user sees.
   */
  linear?: LinearMapExportSource;
}

export class ExportMapModal extends MolBioModal {
  private readonly file: TFile;
  private readonly plasmid: Plasmid;
  private readonly linear: LinearMapExportSource | null;
  private readonly circular: MapPrimerExportSource["circular"];
  private readonly primerSites: MapPrimerExportSource["primerSites"];
  /** What the file will hold: the map after privacy screening, once the vault has been read. */
  private view: { plasmid: Plasmid; privacy?: StandaloneExportPrivacy; options: MapPrimerExportSource & { linear?: LinearMapExportSource } };

  private targetFilename: string;
  private exportOptions: MapExportOptionModel;
  private openAfterExport = false;
  private filenameInput: HTMLInputElement | null = null;
  private exportBtn: HTMLButtonElement | null = null;
  private footerEl: HTMLElement | null = null;
  private pathEl: HTMLElement | null = null;
  private warningsEl: HTMLElement | null = null;
  private previewHost: HTMLElement | null = null;
  private previewNamesEl: HTMLElement | null = null;
  private previewSize: { width: number; height: number } | null = null;
  private isExporting = false;
  private reviewedRevision?: string;

  /** Stat revisions avoid another vault-wide screen; the writer still checks exact bytes. */
  private revision(): string | undefined {
    const files = this.app.vault.getFiles?.();
    return files?.every(file => file.stat) ? JSON.stringify(files.map(file => [file.path, file.stat.mtime, file.stat.size])) : undefined;
  }
  // Coalesce per-frame preview re-renders so
  // toggling each export option doesn't trigger a full renderPlasmid clone
  // + style-inline pass on every keystroke / toggle flip. The actual
  // renderPlasmid call still runs once per frame at most.
  private readonly schedulePreviewRender = rafDebounce((host: HTMLElement, session: number) => {
    if (host === this.previewHost && this.isModalSessionCurrent(session)) this.renderPreview(host);
  });

  constructor(opts: ExportMapOptions) {
    super(opts.app, { title: "Export map as PNG" });
    this.file = opts.file;
    this.plasmid = opts.plasmid;
    this.linear = opts.linear ?? null;
    this.primerSites = opts.primerSites;
    this.circular = opts.circular;
    this.view = { plasmid: opts.plasmid, options: { primerSites: opts.primerSites, circular: opts.circular, linear: opts.linear } };

    this.exportOptions = defaultMapExportOptions(opts.linear ? `${opts.plasmid.name}-linear` : opts.plasmid.name, "png", {
      includePrimers: opts.includePrimers,
    });
    this.targetFilename = this.exportOptions.fileName ?? "plasmid-map.png";
  }

  onOpen(): void {
    super.onOpen();
    const session = this.captureModalSession();
    this.isExporting = false;
    this.contentEl.removeAttribute("aria-busy");
    delete this.view.privacy;
    this.reviewedRevision = undefined;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-export-map-modal");

    // ── Hint ──────────────────────────────────────────────────────────────
    const bp = this.plasmid.length.toLocaleString();
    const topo = this.plasmid.topology;
    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: `Save a ${this.linear ? "linear" : "circular"} PNG map (${bp} bp, ${topo}) to your vault.`,
    });

    // ── Filename input ─────────────────────────────────────────────────────
    new Setting(contentEl)
      .setName("Filename")
      .addText((text) => {
        // The default name waits for the privacy check, so a private name is never shown.
        if (this.targetFilename !== this.exportOptions.fileName) text.setValue(this.targetFilename);
        text.setPlaceholder("plasmid-map.png");
        text.inputEl.setAttribute("aria-label", "PNG map export filename");
        text.onChange((v) => {
          this.targetFilename = v;
          this.updateExportHints();
        });
        this.filenameInput = text.inputEl;
      });

    new Setting(contentEl)
      .setName("Scale")
      .addDropdown((dropdown) => {
        for (const value of ["1", "2", "3", "4"]) dropdown.addOption(value, `${value}x`);
        dropdown.setValue(String(this.exportOptions.scale));
        dropdown.selectEl.setAttribute("aria-label", "PNG map export scale");
        dropdown.onChange((value) => {
          this.exportOptions = normalizeMapExportOptions({
            ...this.exportOptions,
            scale: Number(value),
          });
          this.updateExportHints();
        });
      });

    new Setting(contentEl)
      .setName("Background")
      .addDropdown((dropdown) => {
        if (!this.linear) dropdown.addOption("theme", "Theme");
        dropdown.addOption("white", "White");
        if (!this.linear) dropdown.addOption("dark", "Dark");
        dropdown.addOption("transparent", "Transparent");
        if (this.linear && this.exportOptions.background !== "transparent") {
          this.exportOptions = normalizeMapExportOptions({ ...this.exportOptions, background: "white" });
        }
        dropdown.setValue(this.exportOptions.background);
        dropdown.selectEl.setAttribute("aria-label", "PNG map export background");
        dropdown.onChange((value) => {
          this.exportOptions = normalizeMapExportOptions({
            ...this.exportOptions,
            background: value === "white" || value === "dark" || value === "transparent" ? value : "theme",
          });
          this.updateExportHints();
        });
      });

    new Setting(contentEl)
      .setName("Feature labels")
      .addToggle((toggle) => {
        toggle.setValue(this.exportOptions.includeFeatureLabels);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Include feature labels in PNG map export");
        toggle.onChange((value) => {
          this.exportOptions = normalizeMapExportOptions({
            ...this.exportOptions,
            includeFeatureLabels: value,
          });
          this.updateExportHints();
        });
      });

    new Setting(contentEl)
      .setName("Restriction labels")
      .addToggle((toggle) => {
        toggle.setValue(this.exportOptions.includeRestrictionLabels);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Include restriction enzyme labels in PNG map export");
        toggle.onChange((value) => {
          this.exportOptions = normalizeMapExportOptions({
            ...this.exportOptions,
            includeRestrictionLabels: value,
          });
          this.updateExportHints();
        });
      });

    new Setting(contentEl)
      .setName("Primers")
      .addToggle((toggle) => {
        toggle.setValue(this.exportOptions.includePrimers);
        toggle.toggleEl.setAttribute("aria-label", "Include primers in PNG map export");
        toggle.onChange((value) => {
          this.exportOptions = normalizeMapExportOptions({ ...this.exportOptions, includePrimers: value });
          this.updateExportHints();
        });
      });

    new Setting(contentEl)
      .setName("Open after export")
      .addToggle((toggle) => {
        toggle.setValue(this.openAfterExport);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Open PNG map after export");
        toggle.onChange((value) => {
          this.openAfterExport = value;
        });
      });

    this.pathEl = contentEl.createEl("p", { cls: "molbio-modal-hint" });
    this.pathEl.setAttribute("role", "status");
    this.pathEl.setAttribute("aria-live", "polite");
    contentEl.createEl("p", { cls: "molbio-modal-hint", text: "Also saves a report note." });
    this.warningsEl = contentEl.createDiv({ cls: "molbio-export-warnings" });
    this.warningsEl.id = "molbio-export-map-warnings";
    this.warningsEl.setAttribute("role", "status");
    this.warningsEl.setAttribute("aria-live", "polite");

    // ── SVG preview ────────────────────────────────────────────────────────
    contentEl.createEl("div", {
      cls: "molbio-export-map-preview-label",
      text: "Preview:",
    });

    const previewHost = contentEl.createEl("div", {
      cls: "molbio-export-map-preview",
    });
    this.previewHost = previewHost;

    this.renderPreview(previewHost);

    // ── Buttons ────────────────────────────────────────────────────────────
    const footer = this.footerEl = contentEl.createDiv({ cls: "molbio-export-map-footer" });
    new Setting(footer)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        this.exportBtn = btn
          .setButtonText("Export PNG")
          .setCta()
          .onClick(() => {
            void this.handleExport();
          }).buttonEl;
      });
    this.dockFooterToFrame(footer);
    this.updateExportHints();

    // Cmd/Ctrl+Enter to submit.
    // Explicitly guard against double-fire while
    // an export is already in flight — handleExport's own isExporting check
    // returns silently, but skipping the call here also avoids a stray
    // preventDefault on the second tap which the user would feel as
    // unresponsive keys.
    this.scope.register(["Mod"], "Enter", () => {
      if (this.isExporting) return false;
      void this.handleExport();
      return false;
    });

    if (this.filenameInput) {
      this.filenameInput.focus();
      this.filenameInput.select();
    }
    setTimeout(() => { void this.review(session).catch(err => notify.error("Check export privacy", err)); }, 0);
  }

  /** Screen the map against the vault, then show exactly what the file will hold. */
  private async review(session = this.captureModalSession()): Promise<void> {
    const host = this.previewHost;
    if (!host || !this.isModalSessionCurrent(session)) return;
    const revision = this.revision();
    if (revision !== undefined && revision === this.reviewedRevision) return;
    const captured = await captureStandaloneExportPrivacy(this.app, [this.file.path]);
    if (host !== this.previewHost || !this.isModalSessionCurrent(session)) return;
    const privacy = captured.isPrivate ? new StandaloneExportPrivacy([], true, captured.assertCurrent, captured.recordWritten) : captured;
    this.view = screenMapExport(this.app, this.plasmid, { primerSites: this.primerSites, circular: this.circular, linear: this.linear ?? undefined }, privacy);
    this.reviewedRevision = revision;
    // Show the name the file will have: the record's neutral name when its own names a private note.
    if (this.filenameInput && this.targetFilename === this.exportOptions.fileName) {
      this.targetFilename = this.shownPath(this.targetFilename).split("/").pop() ?? this.targetFilename;
      this.filenameInput.value = this.targetFilename;
    }
    this.updateExportHints(false);
    this.renderPreview(host);
  }

  private reviewedMap(): string {
    return JSON.stringify([this.currentExportOptions(), this.view.plasmid, this.view.options, [...(this.view.privacy?.notices ?? [])], this.shownPath(this.buildExportPlan().path.path)]);
  }

  private shownPath(path: string): string {
    return this.view.privacy ? screenedMapPath(this.app, path, this.view.privacy, this.plasmid.name) : path;
  }

  /** One line for each thing the file leaves out, and why. */
  private withheldLines(path: string): string[] {
    const { plasmid } = this.view;
    const lines = this.plasmid.features.filter((feature) => !plasmid.features.includes(feature))
      .map((feature) => `${feature.name} withheld: it comes from a private note.`);
    if (plasmid.name !== this.plasmid.name) lines.push(`Map title: ${plasmid.name} (private name withheld).`);
    const shown = this.shownPath(path);
    if (shown !== path) lines.push(`File name: ${shown.split("/").pop()} (private name withheld).`);
    return lines;
  }

  onClose(): void {
    this.footerEl?.remove();
    this.footerEl = null;
    this.previewHost = null;
    this.previewNamesEl?.remove();
    this.previewNamesEl = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ── Preview renderer ─────────────────────────────────────────────────────

  private renderPreview(host: HTMLElement): void {
    try {
      this.previewNamesEl?.remove();
      this.previewNamesEl = null;
      host.empty();
      if (!this.view.privacy) { host.setText("Checking privacy…"); return; }
      const { plasmid, privacy, options: { linear, circular, primerSites } } = this.view;
      if (linear) {
        // Primer rows and the complete cut key can exceed the preview's
        // height. Keep the top visible and let the reader scroll the rest.
        host.addClass("molbio-export-map-preview--scroll");
        const svg = buildLinearMapExportSvg(plasmid, linear, { ...this.exportOptions, primerSites });
        privacy?.svg(svg);
        this.previewSize = { width: Number(svg.getAttribute("width")), height: Number(svg.getAttribute("height")) };
        // Preserve the export's 11px names; scroll instead of fitting a wide
        // drawing into a narrow pane and shrinking every row of its cut key.
        svg.style.width = `${this.previewSize.width}px`;
        svg.style.height = `${this.previewSize.height}px`;
        svg.classList.add("molbio-export-map-preview-svg");
        host.appendChild(svg);
        host.style.backgroundColor = this.exportOptions.background === "transparent" ? "transparent" : "#ffffff";
        if (this.warningsEl) this.updateExportHints(false);
        return;
      }
      const layout = buildCircularMapExportLayout(plasmid, { ...this.exportOptions, circular, primerSites });
      renderPlasmid(host, layout, { viewport: DEFAULT_VIEWPORT });
      applyMapExportTheme(host, this.exportOptions.background);
      // A transparent Monotone dark map is drawn for a white page: preview it on one.
      const forWhitePage = this.exportOptions.background === "transparent"
        && document.body.classList.contains("theme-dark") && document.body.classList.contains("molbio-theme-mono");
      host.style.backgroundColor = resolveSvgExportBackgroundColor(this.exportOptions.background, host) ?? (forWhitePage ? "#ffffff" : "transparent");

      // Make the preview non-interactive and compact.
      const svg = host.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
      if (svg) {
        privacy?.svg(svg);
        const note = planUnnamedNamesNote(layout, {
          features: this.exportOptions.includeFeatureLabels,
          cutters: this.exportOptions.includeRestrictionLabels,
          primers: this.exportOptions.includePrimers,
          compact: Math.min(this.exportOptions.width, this.exportOptions.height) <= 520,
          drawingSize: Math.min(this.exportOptions.width, this.exportOptions.height),
        });
        if (note) {
          // Keep the map's viewBox: the saved image has room for an SVG note,
          // but the height-capped preview needs independently sized HTML text.
          const names = unnamedMapNames(layout, note.description !== undefined);
          const feature: [string, string, number, string[]] = ["feature", "not labelled", names.featureCount, this.exportOptions.includeFeatureLabels ? names.features : []];
          const cutter: [string, string, number, string[]] = [layout.restrictionSites.some((site) => site.digestUnavailableReason) ? "site" : "cut", "unlabelled", names.cutterCount, this.exportOptions.includeRestrictionLabels ? unnamedMapNames(layout, true).cutters : []];
          const shortened = this.exportOptions.includeFeatureLabels ? shortenedMapFeatureNames(layout) : [];
          const groups: [string, string, number, string[]][] = [
            ...(note.description !== undefined ? [cutter, feature] : [feature, cutter]),
            ["feature name", "shortened", shortened.length, shortened],
            ["primer", "not named", names.primerCount, this.exportOptions.includePrimers ? names.primers : []],
            ["primer arrow", "not shown", names.primerOverflowCount, this.exportOptions.includePrimers ? names.primerOverflow : []],
          ];
          const label = "Names not shown on map";
          const region = host.createDiv({ cls: "molbio-export-map-preview-names", attr: { role: "region", "aria-label": label, tabindex: "0" } });
          host.after(region);
          this.previewNamesEl = region;
          region.createEl("h3", { text: label });
          for (const [noun, verb, count, entries] of groups) {
            if (!entries.length) continue;
            const paragraph = unnamedMapNoteLines(noun, verb, count, entries, Infinity, Infinity)[0];
            const heading = paragraph.slice(0, paragraph.indexOf(":") + 1);
            region.createEl("p", { text: heading });
            const list = region.createEl("ul", { attr: { "aria-label": heading } });
            for (const text of entries) list.createEl("li", { text });
          }
        }
        svg.classList.add("molbio-export-map-preview-svg");
        if (!this.exportOptions.includeFeatureLabels) {
          svg.querySelectorAll(".molbio-label, .molbio-label-path, .molbio-label-leader").forEach((el) => el.remove());
        }
        if (!this.exportOptions.includeRestrictionLabels) {
          svg.querySelectorAll(".molbio-enzyme-label").forEach((el) => el.remove());
        }
      }
    } catch {
      host.createEl("p", {
        cls: "molbio-export-map-preview-error",
        text: "Preview unavailable.",
      });
    }
  }

  // ── Export handler ───────────────────────────────────────────────────────

  private async handleExport(): Promise<void> {
    if (this.isExporting || !this.previewHost || !this.view.privacy) return;
    const session = this.captureModalSession();
    // Flush option changes before checking the expanded image dimensions.
    if (this.linear && this.previewHost) this.renderPreview(this.previewHost);

    const plan = this.buildExportPlan();
    if (!plan.options.fileName) {
      notify.warn("Enter a filename before exporting.");
      return;
    }
    const warnings = this.exportWarnings(plan);
    const blocking = warnings.find((warning) => warning.severity === "error");
    if (blocking) {
      notify.warn(`Fix export issue before saving: ${blocking.message}`);
      this.updateExportHints();
      return;
    }

    this.isExporting = true;
    // Mark the modal body busy so assistive tech
    // announces the in-progress state, not just the button label. The
    // matching cleanup is in the catch path and on this.close() via onClose.
    this.contentEl.setAttribute("aria-busy", "true");
    if (this.exportBtn) {
      this.exportBtn.disabled = true;
      this.exportBtn.setAttribute("aria-disabled", "true");
      this.exportBtn.textContent = "Exporting…";
    }

    let privateReportPath: string | undefined;
    try {
      const reviewed = this.reviewedMap();
      await this.review(session);
      if (!this.isModalSessionCurrent(session)) return;
      if (reviewed !== this.reviewedMap()) {
        notify.warn("Privacy changed. Review the updated preview and export again.");
        return;
      }
      const exportOptions = {
        ...plan.options,
        primerSites: this.primerSites,
        circular: this.circular,
        destinationPath: this.shownPath(plan.path.path),
        sourcePath: this.file.path,
        ...(this.linear ? { linear: this.linear } : {}),
      };
      const path = await exportMapAsPng(this.app, this.plasmid, plan.path.fileName, exportOptions, this.view.privacy,
        undefined, file => { privateReportPath = file.path; });
      let reportPath: string | null = null;
      let detail: string | undefined;
      try {
        reportPath = await createExportContinuityReport({
          app: this.app,
          sourceFile: this.file,
          plasmid: this.plasmid,
          operationName: "export-map-png",
          exportLabel: "PNG map",
          artifactPath: path,
          artifactKind: "png",
          warnings: warnings.map((warning) => warning.message),
        });
      } catch (reportErr) {
        if (reportErr instanceof StandaloneExportCancelled) detail = "Report skipped.";
        else notify.error(`PNG exported to ${path}, but the Notebook report could not be created`, reportErr);
      }
      await logActivity(
        this.app,
        this.file,
        "export-map-png",
        `${this.plasmid.name} → ${path}`,
        "user",
        reportPath
          ? {
              operationId: "export-map-png",
              outputNotePath: reportPath,
              resultStatus: "succeeded",
            }
          : {
              operationId: "export-map-png",
              resultStatus: "succeeded",
            },
      );

      const dialogOpen = this.isModalSessionCurrent(session) && this.contentEl.isConnected;
      if (!this.openAfterExport && dialogOpen) {
        this.footerEl?.remove();
        this.footerEl = null;
        this.previewHost = null;
        renderExportReportReceipt(this, path, reportPath, () => this.closeNow(), detail, privateReportPath);
        return;
      }
      if (dialogOpen) this.closeNow();
      if (reportPath || detail || privateReportPath) notifyExportReport(this.app, path, reportPath, true, detail, privateReportPath);
      if (dialogOpen && this.openAfterExport) {
        const created = this.app.vault.getAbstractFileByPath(path);
        if (created instanceof TFile) await openReceiptFile(this.app, created);
      }
    } catch (err) {
      notifyExportFailure(this, "Export", err, privateReportPath, () => { if (this.isModalSessionCurrent(session)) this.closeNow(); });
    } finally {
      if (this.isModalSessionCurrent(session)) {
        this.isExporting = false;
        this.contentEl.removeAttribute("aria-busy");
        if (this.exportBtn) this.exportBtn.textContent = "Export PNG";
        if (this.previewHost) this.updateExportHints();
      }
    }
  }

  private currentExportOptions(fileName = this.targetFilename): MapExportOptionModel {
    return normalizeMapExportOptions({
      ...this.exportOptions,
      fileName,
      folder: this.file.parent?.path ?? "",
    });
  }

  private resolveExportPath(fileName = this.targetFilename) {
    const options = this.currentExportOptions(fileName);
    return resolveVaultRelativeExportPath({
      fileName: options.fileName,
      folder: options.folder,
      fallbackStem: `${this.plasmid.name}-map`,
      extension: "png",
      existingPaths: this.app.vault.getFiles().map((file) => file.path),
      caseSensitive: false,
    });
  }

  private buildExportPlan(): {
    options: MapExportOptionModel;
    path: VaultRelativeExportPathResolution;
  } {
    const options = this.currentExportOptions();
    const path = this.resolveExportPath();
    return { options, path };
  }

  private exportWarnings(plan: ReturnType<ExportMapModal["buildExportPlan"]>) {
    const warnings = collectExportWarnings({
      kind: "map-png",
      plasmid: this.plasmid,
      path: plan.path,
      map: plan.options,
    });
    if (this.linear && this.previewSize) {
      const warning = planMapPngRaster(this.previewSize.width, this.previewSize.height, plan.options.scale).warning;
      if (warning) warnings.push(warning);
    }
    return warnings;
  }

  private updateExportHints(refreshPreview = true): void {
    const plan = this.buildExportPlan();
    this.view.privacy?.label(plan.options.fileName ?? "");
    const warnings = this.exportWarnings(plan);
    const blocking = warnings.find((warning) => warning.severity === "error");
    if (this.pathEl) this.pathEl.setText(this.view.privacy ? `Final path: ${this.shownPath(plan.path.path)}` : "Final path: checking privacy…");
    if (this.warningsEl) {
      this.warningsEl.empty();
      for (const warning of warnings) {
        this.warningsEl.createDiv({
          cls: `molbio-export-warning molbio-export-warning--${warning.severity}`,
          text: warning.message,
        });
      }
      for (const text of this.withheldLines(plan.path.path)) this.warningsEl.createDiv({ cls: "molbio-export-warning", text });
    }
    if (this.exportBtn && !this.isExporting) {
      const disabled = !this.view.privacy || !plan.options.fileName || !!blocking;
      const disabledReason = !this.view.privacy ? "Checking privacy…" : blocking
        ? `Fix export issue before saving: ${blocking.message}`
        : !plan.options.fileName
          ? "Enter a filename before exporting."
          : "";
      this.exportBtn.disabled = disabled;
      this.exportBtn.setAttribute("aria-disabled", String(disabled));
      if (disabledReason) {
        this.exportBtn.dataset.disabledReason = disabledReason;
        this.exportBtn.setAttribute("aria-description", disabledReason);
      } else {
        delete this.exportBtn.dataset.disabledReason;
        this.exportBtn.removeAttribute("aria-description");
      }
      if (blocking && this.warningsEl) {
        this.exportBtn.setAttribute("aria-describedby", this.warningsEl.id);
      } else {
        this.exportBtn.removeAttribute("aria-describedby");
      }
    }
    // Coalesce rapid option toggles to one render per animation frame
    // (a synchronous renderPlasmid + style-inline pass per change would jank
    // under fast pointers / keyboard repeats).
    if (refreshPreview && this.previewHost) this.schedulePreviewRender(this.previewHost, this.captureModalSession());
  }
}
