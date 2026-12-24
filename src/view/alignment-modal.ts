import {
  MSA_VAULT_SAVE_PRIVATE_PROMPT,
  StandaloneExportCancelled,
  StandaloneExportPrivacy,
  captureStandaloneExportPrivacy,
  copyStandaloneExport,
  prepareStandaloneExport,
  writeWithPrivateOwnership,
} from "../standalone-export-privacy";
import { reverseComplement } from "../plasmid/bio";
import { formatAmbiguousPositions } from "../plasmid/msa-conservation";
/**
 * alignment-modal.ts — Interactive pairwise sequence alignment modal.
 *
 * Opens when the user runs `MolBio: Align two plasmid sequences...`.
 *
 * Layout (top to bottom):
 *   1. Sequence A dropdown + optional region input
 *   2. Sequence B dropdown + optional region input
 *   3. Mode toggle: Global / Local
 *   4. "Align" button
 *   5. Results section: stats + rendered alignment
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { parsePlasmidBlock } from "../plasmid/parse";
import { needlemanWunschYielding, smithWatermanYielding, pairwiseComparedPositions, MAX_PAIRWISE_PLASMID_LENGTH } from "../plasmid/align";
import {
  prepareCircularPairwiseAlignment, chooseCircularPairwiseResult, circularPairwiseRotationNote,
  applyCircularPairwiseEvidence, consolidatePairwiseResult, PAIRWISE_LOCAL_SCORING,
  type PairwiseSequenceSource,
} from "../plasmid/circular-pairwise-alignment";
import {
  offsetAlignmentResultCoordinates,
  alignmentSourcePosition,
  alignmentRowLabels,
  renderAlignment,
} from "../plasmid/alignment-render";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { SequenceRecoveryModal } from "./sequence-recovery-modal";
import { loadVaultPlasmids } from "../vault-utils";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { createActionButton, setButtonDisabledReason } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import { anchorModalTop } from "./modal-layout-stability";
import { attachFuzzySourcePicker } from "./fuzzy-source-picker";
import type { AlignmentWorkerClient } from "../alignment-worker-client";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { formatAlignmentIdentity, summarizeAlignmentDifferences } from "./comparison-modal";
import { configuredReportFolder, ensureGeneratedOutputFolder, generatedOutputName } from "../vault-names";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import {
  buildPairwiseAlignmentNote,
  buildAlignmentSourceOptions,
  chooseAlignmentSourceDefaultIndices,
  findAlignmentRecoveryPath,
  type AlignmentSourceOption,
  type AlignmentSourceRevision,
} from "./alignment-source-options";
import { getMolBioPlugin } from "../plugin-id";
import { parseMsaRegionInput } from "./msa-result-overview";
import { takeAlignmentPrefill, type AlignmentSequenceAPrefill } from "./alignment-prefill";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AlignmentModalOptions {
  app: App;
  /**
   * Optional worker client that runs NW/SW off the main thread. When absent,
   * short pairs use a yielding fallback; whole plasmids require the worker. Wired by the
   * plugin to `this.alignmentClient`.
   */
  alignmentClient?: AlignmentWorkerClient;
  /**
   * Start from one record, as the sequence view's "Align to…" does: Sequence A
   * is that record, Region A is its selection (empty for the whole record) and
   * focus starts on Sequence B. When omitted, the dialog takes a request that
   * "Align to…" queued for the command that opens it.
   */
  sequenceA?: AlignmentSequenceAPrefill;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

// Stable id counter for aria-describedby targets. We need stable ids on the
// error spans so aria-describedby points at a node that survives DOM rebuilds
// during the modal lifecycle.
let alignmentControlId = 0;

function nextAlignmentControlId(prefix: string): string {
  alignmentControlId += 1;
  return `molbio-align-${prefix}-${alignmentControlId}`;
}

/** Most alignment cells (length of A times length of B) for which a short Local match has its other strand checked. */
const MAX_SHORT_LOCAL_STRAND_CHECK_CELLS = 25_000_000;

export class AlignmentModal extends MolBioModal {
  /** A small fixed form: no resize grip. */
  static FIXED_SIZE = true;
  private mode: "global" | "local" = "global";
  private readonly alignmentClient?: AlignmentWorkerClient;
  private loadGeneration = 0;
  private alignmentGeneration = 0;
  private alignmentAborter?: AbortController;
  private closed = true;
  private sourceOptionsByPath = new Map<string, AlignmentSourceOption>();
  private readonly sequenceAPrefill: AlignmentSequenceAPrefill | null;

  // DOM refs rebuilt on open
  private selectA!: HTMLSelectElement;
  private selectB!: HTMLSelectElement;
  private regionAInput!: HTMLInputElement;
  private regionBInput!: HTMLInputElement;
  private rcBInput!: HTMLInputElement;
  private pickerA?: { refresh: () => void };
  private pickerB?: { refresh: () => void };
  private globalBtn!: HTMLButtonElement;
  private localBtn!: HTMLButtonElement;
  private resultsEl!: HTMLElement;
  /** The footer reports when an alignment is running or ready. */
  private footerStatusEl?: HTMLElement;
  private alignBtn?: HTMLButtonElement;
  private cancelBtn?: HTMLButtonElement;

  // Hidden error spans, one per validatable
  // input. aria-describedby on the input points here; setError()/clearError()
  // toggle the visible text + aria-invalid on the input so screen-reader users hear the
  // error spoken with the field rather than as an orphan Notice.
  private regionAErrorEl!: HTMLElement;
  private regionBErrorEl!: HTMLElement;
  private selectAErrorEl!: HTMLElement;
  private selectBErrorEl!: HTMLElement;
  private readonly openingActiveFile: TFile | null;

  constructor(opts: AlignmentModalOptions) {
    super(opts.app, { title: "Pairwise alignment" });
    this.alignmentClient = opts.alignmentClient;
    this.sequenceAPrefill = opts.sequenceA ?? takeAlignmentPrefill();
    this.openingActiveFile = resolveActivePlasmidFile(opts.app);
  }

  onOpen(): void {
    super.onOpen();
    this.closed = false;
    // The rebuilt segmented control always paints Global as selected.
    // Reset the backing state too when a controller instance is reopened.
    this.mode = "global";
    const generation = ++this.loadGeneration;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-align-modal");

    const loadingWrap = contentEl.createDiv({ cls: "molbio-modal-loading-panel" });
    loadingWrap.createDiv({
      cls: "molbio-batch-loading",
      text: "Scanning vault for plasmid notes\u2026",
    });
    const loadingActions = loadingWrap.createDiv({ cls: "molbio-modal-loading-actions" });
    // The footer (Close, then Align at the right) is there from the first paint; the form's footer replaces it in place.
    const loadingFooter = renderModalFooter(contentEl, this, {});
    const loadingAlignBtn = loadingFooter.closeBtn.parentElement!.createEl("button", {
      text: "Align",
      cls: "mod-cta molbio-align-modal-align-btn",
      attr: { type: "button" },
    });
    const loadingReason = loadingActions.createDiv({
      cls: "molbio-inline-status",
      text: "Loading sequence-backed plasmids before alignment can run.",
    });
    setButtonDisabledReason(loadingAlignBtn, true, "Loading sequence-backed plasmids before alignment can run.", loadingReason);

    void loadVaultPlasmids(this.app).then((plasmids) => {
      if (this.closed || generation !== this.loadGeneration) return;
      loadingWrap.remove();
      loadingFooter.actionsEl.remove();
      const sourceOptions = buildAlignmentSourceOptions(plasmids);
      this.sourceOptionsByPath = new Map(sourceOptions.map((source) => [source.path, source]));
      const activeFile = this.openingActiveFile ?? resolveActivePlasmidFile(this.app);
      const recoveryPath = findAlignmentRecoveryPath(
        plasmids,
        activeFile?.path ?? null,
      );
      this.buildUI(
        contentEl,
        sourceOptions,
        recoveryPath === activeFile?.path ? activeFile : null,
      );
    }, (err) => {
      if (this.closed || generation !== this.loadGeneration) return;
      // Surface vault-scan failure instead of hanging on the
      // "Scanning…" indicator forever. The plasmid loader can fail on
      // transient I/O (renamed files, locked metadata cache, etc).
      loadingWrap.remove();
      loadingFooter.actionsEl.remove();
      const errEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      errEl.createEl("h4", {
        text: "Could not load plasmids",
        cls: "molbio-modal-empty-state-title",
      });
      errEl.createEl("p", {
        text: `Vault scan failed: ${err instanceof Error ? err.message : String(err)}`,
        cls: "molbio-modal-empty-state-desc",
      });
      renderModalFooter(contentEl, this, {});
    });
  }

  private buildUI(
    contentEl: HTMLElement,
    sourceOptions: AlignmentSourceOption[],
    recoveryFile: TFile | null,
  ): void {
    // Compute smart defaults from sequence-backed sources only. Full vault
    // paths are the stable identity, so duplicate basenames cannot silently
    // resolve to the first matching note in another folder.
    const activeFile = this.openingActiveFile ?? resolveActivePlasmidFile(this.app);
    const defaults = chooseAlignmentSourceDefaultIndices(
      sourceOptions,
      activeFile?.path ?? null,
    );

    // Keep an unavailable workflow visually quiet. Showing empty selectors,
    // optional region fields, algorithm choices, and a disabled Align button
    // before the user has two sources makes the recovery path look like a
    // validation failure. Instead, present the one decision that can move the
    // workflow forward and preserve the current-note context when possible.
    if (sourceOptions.length < 2) {
      this.renderSequenceShortage(contentEl, sourceOptions.length, recoveryFile);
      renderModalFooter(contentEl, this, {});
      return;
    }
    const prefillIndex = prefilledSequenceAIndex(sourceOptions, defaults.a, this.sequenceAPrefill);
    if (prefillIndex !== -1) {
      if (defaults.b === prefillIndex) defaults.b = defaults.a;
      defaults.a = prefillIndex;
    }

    // ── Sequence A ────────────────────────────────────────────────────────
    // Each input carries a stable id,
    // a visually hidden error span addressed by aria-describedby, and
    // aria-invalid that toggles when validation fails. Screen-reader users hear the
    // error in context with the field they need to fix.
    const selectAId = nextAlignmentControlId("seqA");
    const selectAErrId = nextAlignmentControlId("seqA-err");
    const rowA = contentEl.createDiv({ cls: "molbio-align-modal-row" });
    const labelA = rowA.createEl("label", { text: "Sequence A", cls: "molbio-align-modal-label" });
    labelA.setAttribute("for", selectAId);
    const selectWrapA = rowA.createDiv({ cls: "molbio-align-modal-select-wrap" });
    this.selectA = selectWrapA.createEl("select", { cls: "molbio-align-modal-select" });
    this.selectA.id = selectAId;
    this.selectA.name = "alignment-sequence-a";
    this.selectA.setAttribute("aria-label", "Sequence A plasmid");
    this.selectA.setAttribute("aria-describedby", selectAErrId);
    this.selectA.setAttribute("aria-invalid", "false");
    this.populateSelect(this.selectA, sourceOptions);
    this.selectA.selectedIndex = defaults.a;
    const pickerA = this.pickerA = attachFuzzySourcePicker(this.app, this.selectA, {label: "Sequence A plasmid"});
    this.selectAErrorEl = contentEl.createSpan({
      // Visible, in the error colour: an empty inline span takes no room.
      cls: "molbio-align-modal-input-error",
      attr: { style: "color: var(--text-error);", id: selectAErrId, role: "alert", "aria-live": "polite" },
    });

    const regionAId = nextAlignmentControlId("regionA");
    const regionAErrId = nextAlignmentControlId("regionA-err");
    const regionRowA = contentEl.createDiv({ cls: "molbio-align-modal-row molbio-align-modal-region-row" });
    const regionLabelA = regionRowA.createEl("label", { text: "Region A (bp, optional)", cls: "molbio-align-modal-label molbio-align-modal-label--small" });
    regionLabelA.setAttribute("for", regionAId);
    this.regionAInput = regionRowA.createEl("input", {
      type: "text",
      placeholder: "e.g. 1..500",
      cls: "molbio-align-modal-region-input",
      attr: {
        name: "alignment-region-a",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    this.regionAInput.id = regionAId;
    if (prefillIndex !== -1) this.regionAInput.value = this.sequenceAPrefill?.region ?? "";
    this.regionAInput.setAttribute("aria-label", "Sequence A region");
    this.regionAInput.setAttribute("aria-describedby", regionAErrId);
    this.regionAInput.setAttribute("aria-invalid", "false");
    this.regionAErrorEl = contentEl.createSpan({
      // Visible, in the error colour: an empty inline span takes no room.
      cls: "molbio-align-modal-input-error",
      attr: { style: "color: var(--text-error);", id: regionAErrId, role: "alert", "aria-live": "polite" },
    });

    // ── Swap A and B ──────────────────────────────────────────────────────
    const swapRow = contentEl.createDiv({ cls: "molbio-align-modal-row molbio-align-modal-swap-row" });
    const swapBtn = swapRow.createEl("button", {
      text: "Swap A ↔ B",
      cls: "molbio-align-modal-swap-btn",
      attr: { type: "button", "aria-label": "Swap A ↔ B — swap sequence A and sequence B, with their regions" },
    });
    swapBtn.addEventListener("click", () => this.swapSequences());

    // ── Sequence B ────────────────────────────────────────────────────────
    const selectBId = nextAlignmentControlId("seqB");
    const selectBErrId = nextAlignmentControlId("seqB-err");
    const rowB = contentEl.createDiv({ cls: "molbio-align-modal-row" });
    const labelB = rowB.createEl("label", { text: "Sequence B", cls: "molbio-align-modal-label" });
    labelB.setAttribute("for", selectBId);
    const selectWrapB = rowB.createDiv({ cls: "molbio-align-modal-select-wrap" });
    this.selectB = selectWrapB.createEl("select", { cls: "molbio-align-modal-select" });
    this.selectB.id = selectBId;
    this.selectB.name = "alignment-sequence-b";
    this.selectB.setAttribute("aria-label", "Sequence B plasmid");
    this.selectB.setAttribute("aria-describedby", selectBErrId);
    this.selectB.setAttribute("aria-invalid", "false");
    this.populateSelect(this.selectB, sourceOptions);
    this.selectB.selectedIndex = defaults.b;
    const pickerB = this.pickerB = attachFuzzySourcePicker(this.app, this.selectB, {label: "Sequence B plasmid"});
    this.selectBErrorEl = contentEl.createSpan({
      // Visible, in the error colour: an empty inline span takes no room.
      cls: "molbio-align-modal-input-error",
      attr: { style: "color: var(--text-error);", id: selectBErrId, role: "alert", "aria-live": "polite" },
    });

    const regionBId = nextAlignmentControlId("regionB");
    const regionBErrId = nextAlignmentControlId("regionB-err");
    const regionRowB = contentEl.createDiv({ cls: "molbio-align-modal-row molbio-align-modal-region-row" });
    const regionLabelB = regionRowB.createEl("label", { text: "Region B (bp, optional)", cls: "molbio-align-modal-label molbio-align-modal-label--small" });
    regionLabelB.setAttribute("for", regionBId);
    this.regionBInput = regionRowB.createEl("input", {
      type: "text",
      placeholder: "e.g. 1..500",
      cls: "molbio-align-modal-region-input",
      attr: {
        name: "alignment-region-b",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    this.regionBInput.id = regionBId;
    this.regionBInput.setAttribute("aria-label", "Sequence B region");
    this.regionBInput.setAttribute("aria-describedby", regionBErrId);
    this.regionBInput.setAttribute("aria-invalid", "false");
    this.regionBErrorEl = contentEl.createSpan({
      // Visible, in the error colour: an empty inline span takes no room.
      cls: "molbio-align-modal-input-error",
      attr: { style: "color: var(--text-error);", id: regionBErrId, role: "alert", "aria-live": "polite" },
    });

    // ── Strand of B ───────────────────────────────────────────────────────
    const rcRow = contentEl.createDiv({ cls: "molbio-align-modal-row molbio-align-modal-rc-row" });
    const rcLabel = rcRow.createEl("label", { cls: "molbio-align-modal-rc-label" });
    this.rcBInput = rcLabel.createEl("input", {
      attr: { type: "checkbox", name: "alignment-reverse-complement-b", "aria-label": "Reverse-complement B" },
    });
    rcLabel.createSpan({ text: "Reverse-complement B" });

    // ── Mode toggle ───────────────────────────────────────────────────────
    const modeLabelId = nextAlignmentControlId("mode-label");
    const modeRow = contentEl.createDiv({ cls: "molbio-align-modal-row molbio-align-modal-mode-row" });
    modeRow.createSpan({
      text: "Alignment mode",
      cls: "molbio-align-modal-label molbio-align-modal-mode-label",
      attr: { id: modeLabelId },
    });
    const modeButtons = modeRow.createDiv({ cls: "molbio-align-modal-mode-buttons" });
    modeButtons.setAttribute("role", "radiogroup");
    modeButtons.setAttribute("aria-labelledby", modeLabelId);

    this.globalBtn = modeButtons.createEl("button", {
      cls: "molbio-align-modal-mode-btn is-active",
      attr: {
        type: "button",
        "aria-label": "Global Align full sequences",
        "aria-description": "Needleman–Wunsch alignment",
      },
    });
    this.globalBtn.createSpan({ cls: "molbio-align-modal-mode-name", text: "Global" });
    this.globalBtn.createSpan({ cls: "molbio-align-modal-mode-help", text: "Align full sequences" });
    this.globalBtn.setAttribute("role", "radio");
    this.globalBtn.setAttribute("aria-checked", "true");
    this.globalBtn.tabIndex = 0;

    this.localBtn = modeButtons.createEl("button", {
      cls: "molbio-align-modal-mode-btn",
      attr: {
        type: "button",
        "aria-label": "Local Find best matching region",
        "aria-description": "Smith–Waterman alignment",
      },
    });
    this.localBtn.createSpan({ cls: "molbio-align-modal-mode-name", text: "Local" });
    this.localBtn.createSpan({ cls: "molbio-align-modal-mode-help", text: "Find best matching region" });
    this.localBtn.setAttribute("role", "radio");
    this.localBtn.setAttribute("aria-checked", "false");
    this.localBtn.tabIndex = -1;

    const activateMode = (mode: "global" | "local", focus = false): void => {
      if (this.mode !== mode) this.invalidateAlignment();
      this.mode = mode;
      const globalActive = mode === "global";
      this.globalBtn.toggleClass("is-active", globalActive);
      this.globalBtn.setAttribute("aria-checked", globalActive ? "true" : "false");
      this.globalBtn.tabIndex = globalActive ? 0 : -1;
      this.localBtn.toggleClass("is-active", !globalActive);
      this.localBtn.setAttribute("aria-checked", globalActive ? "false" : "true");
      this.localBtn.tabIndex = globalActive ? -1 : 0;
      if (focus) (globalActive ? this.globalBtn : this.localBtn).focus();
    };

    this.globalBtn.addEventListener("click", () => activateMode("global"));
    this.localBtn.addEventListener("click", () => activateMode("local"));
    modeButtons.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let nextMode: "global" | "local";
      if (event.key === "Home") nextMode = "global";
      else if (event.key === "End") nextMode = "local";
      else nextMode = this.mode === "global" ? "local" : "global";
      activateMode(nextMode, true);
    });

    // ── Subtle handoff to MSA for pasted or 3+ sequences ─────────────────
    const msaLinkRow = contentEl.createDiv({ cls: "molbio-align-modal-msa-hint" });
    msaLinkRow.createSpan({ text: "Need to paste sequences or align 3+ sequences? " });
    const openMsaBtn = msaLinkRow.createEl("button", {
      cls: "molbio-align-modal-msa-link",
      text: "Open Multiple Sequence Alignment…",
      attr: { type: "button" },
    });
    openMsaBtn.addEventListener("click", () => this.openMsaModal([this.selectA?.value, this.selectB?.value].filter(Boolean)));

    // ── Results area ──────────────────────────────────────────────────────
    this.resultsEl = contentEl.createDiv({ cls: "molbio-align-modal-results" });
    // The place's empty state: one quiet line, which the first run replaces.
    this.resultsEl.createEl("p", { cls: "molbio-modal-empty-line", text: "The alignment appears here after you select Align." });

    // ── Footer: Close, then Cancel (while running) and primary Align ──────
    const footer = renderModalFooter(contentEl, this, {});
    const footerStatus = this.footerStatusEl = footer.closeBtn.parentElement!.createDiv({
      cls: "molbio-footer-reason molbio-align-modal-footer-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    footer.closeBtn.before(footerStatus);
    const cancelBtn = this.cancelBtn = footer.closeBtn.parentElement!.createEl("button", {
      text: "Cancel",
      cls: "molbio-align-modal-cancel-btn",
      attr: { type: "button" },
    });
    this.setCancelVisible(false);
    cancelBtn.addEventListener("click", () => this.alignmentAborter?.abort());
    const alignBtn = this.alignBtn = footer.closeBtn.parentElement!.createEl("button", {
      text: "Align",
      cls: "mod-cta molbio-align-modal-align-btn",
      attr: { type: "button" },
    });
    alignBtn.addEventListener("click", () => {
      void this.runAlignment();
    });

    for (const control of [this.selectA, this.selectB, this.rcBInput]) {
      control.addEventListener("change", () => this.invalidateAlignment());
    }
    for (const control of [this.regionAInput, this.regionBInput]) {
      control.addEventListener("input", () => this.invalidateAlignment());
    }

    this.scope.register(["Mod"], "Enter", () => {
      alignBtn.click();
    });
    this.focusInitialControl(prefillIndex !== -1 ? pickerB.button : pickerA.button);
    requestAnimationFrame(() => {
      if (this.contentEl === contentEl && !this.closed) anchorModalTop(this, { reset: true });
    });
  }

  /** Render a truthful recovery path before the alignment form is available. */
  private renderSequenceShortage(
    contentEl: HTMLElement,
    eligibleCount: number,
    recoveryFile: TFile | null,
  ): void {
    const emptyEl = contentEl.createDiv({
      cls: "molbio-modal-empty-state molbio-align-modal-empty-state",
    });
    emptyEl.createEl("h3", {
      text: "2 sequences required",
      cls: "molbio-modal-empty-state-title",
    });
    const availableLabel = eligibleCount === 1
      ? "1 plasmid with stored bases is available."
      : "No plasmids with stored bases are available.";
    emptyEl.createEl("p", {
      text: recoveryFile
        ? `${availableLabel} Add bases to ${recoveryFile.basename} to keep working here, or import another sequence.`
        : `${availableLabel} Import another sequence, or create a plasmid with bases.`,
      cls: "molbio-modal-empty-state-desc",
    });

    const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions molbio-align-modal-empty-actions" });
    let firstAction: HTMLButtonElement;
    if (recoveryFile) {
      firstAction = createActionButton(actionsEl, {
        text: "Add sequence",
        cta: true,
        cls: "molbio-align-modal-recovery-btn",
        onClick: () => this.openSequenceRecovery(recoveryFile),
      });
      createActionButton(actionsEl, {
        text: "Import sequence…",
        cls: "molbio-align-modal-import-btn",
        onClick: () => this.openImportSequence(),
      });
    } else {
      firstAction = createActionButton(actionsEl, {
        text: "Import sequence…",
        cta: true,
        cls: "molbio-align-modal-import-btn",
        onClick: () => this.openImportSequence(),
      });
    }

    const manualGroup = emptyEl.createDiv({ cls: "molbio-align-modal-manual-path" });
    manualGroup.createSpan({ text: "Or start a new record manually:" });
    createActionButton(manualGroup, {
      text: "Create new plasmid…",
      cls: "molbio-align-modal-create-btn",
      onClick: () => {
        this.closeNow();
        new CreatePlasmidModal(this.app).open();
      },
    });
    const msaHint = emptyEl.createDiv({ cls: "molbio-align-modal-msa-hint" });
    msaHint.createSpan({ text: "Or align pasted or multiple sequences directly: " });
    const msaLink = msaHint.createEl("button", {
      cls: "molbio-align-modal-msa-link",
      text: "Open Multiple Sequence Alignment…",
      attr: { type: "button" },
    });
    msaLink.addEventListener("click", () => this.openMsaModal(recoveryFile ? [recoveryFile.path] : []));
    this.focusInitialControl(firstAction);
  }

  private openMsaModal(sourcePaths: string[]): void {
    const uniquePaths = [...new Set(sourcePaths.filter(Boolean))];
    const plugin = getMolBioPlugin<{ openMsaModal?: (paths?: string[]) => void | Promise<void> }>(
      (this.app as unknown as { plugins?: { plugins?: Record<string, { openMsaModal?: (paths?: string[]) => void | Promise<void> }> } }).plugins?.plugins,
    );
    if (typeof plugin?.openMsaModal === "function") {
      this.closeNow();
      void plugin.openMsaModal(uniquePaths.length > 0 ? uniquePaths : undefined);
      return;
    }
    const commands = (this.app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
    const opened = ["molbio:multi-sequence-alignment", "obsidian-molbio:multi-sequence-alignment", "multi-sequence-alignment"]
      .some((id) => commands?.executeCommandById?.(id) === true);
    if (!opened) {
      notify.openFailed("Multiple Sequence Alignment");
      return;
    }
    this.closeNow();
  }

  private openSequenceRecovery(file: TFile): void {
    const recoveryModal = new SequenceRecoveryModal({
      app: this.app,
      file,
      onApplied: () => {
        new AlignmentModal({
          app: this.app,
          alignmentClient: this.alignmentClient,
        }).open();
      },
    });
    this.closeNow();
    recoveryModal.open();
  }

  private openImportSequence(): void {
    const commands = (this.app as unknown as {
      commands?: { executeCommandById?: (id: string) => boolean };
    }).commands;
    const opened = commands?.executeCommandById?.("molbio:new-plasmid-imports") === true
      || commands?.executeCommandById?.("new-plasmid-imports") === true;
    if (!opened) {
      notify.openFailed("sequence import");
      return;
    }
    this.closeNow();
  }

  onClose(): void {
    this.alignmentAborter?.abort();
    this.alignmentAborter = undefined;
    this.closed = true;
    this.loadGeneration++;
    this.alignmentGeneration++;
    this.sourceOptionsByPath.clear();
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Populate helpers
  // ──────────────────────────────────────────────────────────────────────────

  /** Exchange A and B, each with its region. Results shown for the old order are cleared. */
  private swapSequences(): void {
    const a = this.selectA.selectedIndex;
    this.selectA.selectedIndex = this.selectB.selectedIndex;
    this.selectB.selectedIndex = a;
    const region = this.regionAInput.value;
    this.regionAInput.value = this.regionBInput.value;
    this.regionBInput.value = region;
    this.pickerA?.refresh();
    this.pickerB?.refresh();
    this.invalidateAlignment();
  }

  private setCancelVisible(visible: boolean): void {
    if (!this.cancelBtn) return;
    this.cancelBtn.hidden = !visible;
    this.cancelBtn.style.display = visible ? "" : "none";
  }

  private invalidateAlignment(): void {
    this.alignmentGeneration++;
    this.alignmentAborter?.abort();
    this.alignmentAborter = undefined;
    if (this.alignBtn) this.alignBtn.disabled = false;
    this.setCancelVisible(false);
    this.revealAlignmentResult();
    this.clearAllInputErrors();
    this.resultsEl.empty();
    this.resultsEl.createEl("p", { cls: "molbio-modal-empty-line", text: "The alignment appears here after you select Align." });
  }

  private populateSelect(sel: HTMLSelectElement, sources: AlignmentSourceOption[]): void {
    for (const source of sources) {
      const opt = document.createElement("option");
      opt.value = source.path;
      opt.textContent = source.pickerLabel ?? source.label;
      sel.appendChild(opt);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Alignment execution
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Set/clear validation error association
   * on an input. When `message` is non-empty, the input is marked
   * aria-invalid="true" and the error span (already linked via
   * aria-describedby) receives the message text. When `message` is empty,
   * the input is reset to aria-invalid="false" and the span is cleared.
   * The notify.warn Notice continues to fire as a global cue; this method
   * adds the per-field association so screen-reader users hear the error spoken when
   * they reach (or already on) the offending field.
   */
  private setInputError(
    input: HTMLElement,
    errorEl: HTMLElement,
    message: string,
  ): void {
    const visibleInput = input.matches("select[hidden]")
      ? input.nextElementSibling as HTMLElement | null : null;
    visibleInput?.setAttribute("aria-invalid", message ? "true" : "false");
    if (message) {
      input.setAttribute("aria-invalid", "true");
      errorEl.setText(message);
    } else {
      input.setAttribute("aria-invalid", "false");
      errorEl.setText("");
    }
  }

  /** Clear all per-input error state. Called at the top of each runAlignment
   *  so a previous validation failure doesn't leave a stale aria-invalid. */
  private clearAllInputErrors(): void {
    this.setInputError(this.selectA, this.selectAErrorEl, "");
    this.setInputError(this.selectB, this.selectBErrorEl, "");
    this.setInputError(this.regionAInput, this.regionAErrorEl, "");
    this.setInputError(this.regionBInput, this.regionBErrorEl, "");
  }

  private async runAlignment(): Promise<void> {
    this.alignmentAborter?.abort();
    const aborter = new AbortController();
    this.alignmentAborter = aborter;
    const session = this.captureModalSession();
    const generation = ++this.alignmentGeneration;
    const isCurrent = (): boolean => (
      !this.closed
      && generation === this.alignmentGeneration
      && this.isModalSessionCurrent(session)
    );
    this.resultsEl.empty();
    // Reset all per-input error association at the top of every
    // alignment run so a previous failure doesn't leave stale aria-invalid
    // on fields the user has since corrected.
    this.clearAllInputErrors();

    const pathA = this.selectA.value;
    const pathB = this.selectB.value;
    const sourceA = this.sourceOptionsByPath.get(pathA);
    const sourceB = this.sourceOptionsByPath.get(pathB);
    const labelA = sourceA?.label ?? pathA;
    const labelB = sourceB?.label ?? pathB;
    const sourceNotePaths = [...new Set([pathA, pathB].filter(Boolean))];
    const isPrivate = sourceA?.isPrivate === true || sourceB?.isPrivate === true;
    const regionAStr = this.regionAInput.value.trim();
    const regionBStr = this.regionBInput.value.trim();
    const reverseB = this.rcBInput?.checked === true;
    const mode = this.mode;
    const sourceRevisions: AlignmentSourceRevision[] = [];
    const sourcesAreCurrent = async (): Promise<boolean> => {
      for (const source of sourceRevisions) {
        let revision: VaultRevision | null = null;
        try {
          const file = this.app.vault.getAbstractFileByPath(source.path);
          if (file instanceof TFile) revision = computeVaultRevision(await this.app.vault.read(file));
        } catch {
          // A missing or unreadable source cannot authorize a result or save.
        }
        if (!isCurrent()) return false;
        if (revision !== source.revision) {
          const message = revision === null
            ? `Source ${source.role} could not be checked. Align again.`
            : `Source ${source.role} changed while aligning. Align again.`;
          this.resultsEl.empty();
          this.resultsEl.createEl("p", { text: message, cls: "molbio-seq-error" });
          notify.warn(message);
          return false;
        }
      }
      return isCurrent();
    };

    if (!pathA || !pathB) {
      notify.warn("Please select both sequences.");
      if (!pathA) {
        this.setInputError(this.selectA, this.selectAErrorEl, "Please select a sequence for A.");
      }
      if (!pathB) {
        this.setInputError(this.selectB, this.selectBErrorEl, "Please select a sequence for B.");
      }
      return;
    }

    // Disable the align button and reveal the docked Cancel button during computation.
    const alignBtn = this.alignBtn
      ?? this.contentEl.querySelector<HTMLButtonElement>(".molbio-align-modal-align-btn")
      ?? this.modalEl?.querySelector<HTMLButtonElement>(".molbio-align-modal-align-btn") ?? null;
    if (alignBtn) alignBtn.disabled = true;
    this.setCancelVisible(true);
    if (this.footerStatusEl) this.footerStatusEl.textContent = "Aligning…";

    // Show loading indicator with spinner
    const loadingEl = this.resultsEl.createEl("p", {
      text: "Aligning\u2026",
      cls: "molbio-align-modal-loading molbio-spinner",
    });

    // Fallback cancel button only when runAlignment is invoked without buildUI (e.g. unit harness).
    const fallbackCancelBtn = this.cancelBtn ? null : this.resultsEl.createEl("button", {
      text: "Cancel",
      cls: "molbio-align-modal-cancel-btn",
      attr: { type: "button" },
    });
    fallbackCancelBtn?.addEventListener("click", () => aborter.abort());

    let renderedResult: HTMLElement | undefined;
    try {
      // Resolve sequences
      const resolvedA = await this.resolveSequenceForPath(pathA, (revision) => {
        sourceRevisions.push({ role: "A", path: pathA, revision });
      });
      const seqAFull = resolvedA?.sequence;
      if (!isCurrent()) return;
      if (!seqAFull) {
        loadingEl.remove();
        this.resultsEl.createEl("p", {
          text: `Could not resolve sequence for "${labelA}". The note may have moved or lost its stored sequence.`,
          cls: "molbio-seq-error",
        });
        return;
      }

      const resolvedB = await this.resolveSequenceForPath(pathB, (revision) => {
        sourceRevisions.push({ role: "B", path: pathB, revision });
      });
      const seqBFull = resolvedB?.sequence;
      if (!isCurrent()) return;
      if (!seqBFull) {
        loadingEl.remove();
        this.resultsEl.createEl("p", {
          text: `Could not resolve sequence for "${labelB}". The note may have moved or lost its stored sequence.`,
          cls: "molbio-seq-error",
        });
        return;
      }

      // Extract optional regions
      // Clear any prior visual validation flag. aria-invalid is reset by
      // clearAllInputErrors() at the top of runAlignment().
      this.regionAInput.removeClass("molbio-input-error");
      this.regionBInput.removeClass("molbio-input-error");

      let seqA = seqAFull;
      let regionAStart = 1;
      let circularALength: number | undefined;
      if (regionAStr) {
        const region = parseRegion(regionAStr);
        if (!region) {
          loadingEl.remove();
          this.regionAInput.addClass("molbio-input-error");
          const msg = `Invalid region A format "${regionAStr}". Use "start..end" or "start-end" (for example, "1..500").`;
          this.setInputError(this.regionAInput, this.regionAErrorEl, msg);
          notify.warn(msg);
          return;
        }
        const extracted = extractRegion(seqAFull, region.start, region.end, resolvedA?.topology === "circular");
        if (!extracted) {
          loadingEl.remove();
          this.regionAInput.addClass("molbio-input-error");
          const msg = region.start > region.end && resolvedA?.topology !== "circular"
            ? `Region A "${regionAStr}" wraps past the end, but "${labelA}" is linear.`
            : `Region A "${regionAStr}" is out of range for sequence of length ${seqAFull.length}.`;
          this.setInputError(this.regionAInput, this.regionAErrorEl, msg);
          notify.warn(msg);
          return;
        }
        seqA = extracted;
        regionAStart = region.start;
        if (region.start > region.end) circularALength = seqAFull.length;
      }

      let seqB = seqBFull;
      let regionBStart = 1;
      let circularBLength: number | undefined;
      let reversedBStart: number | undefined;
      if (regionBStr) {
        const region = parseRegion(regionBStr);
        if (!region) {
          loadingEl.remove();
          this.regionBInput.addClass("molbio-input-error");
          const msg = `Invalid region B format "${regionBStr}". Use "start..end" or "start-end" (for example, "1..500").`;
          this.setInputError(this.regionBInput, this.regionBErrorEl, msg);
          notify.warn(msg);
          return;
        }
        const extracted = extractRegion(seqBFull, region.start, region.end, resolvedB?.topology === "circular");
        if (!extracted) {
          loadingEl.remove();
          this.regionBInput.addClass("molbio-input-error");
          const msg = region.start > region.end && resolvedB?.topology !== "circular"
            ? `Region B "${regionBStr}" wraps past the end, but "${labelB}" is linear.`
            : `Region B "${regionBStr}" is out of range for sequence of length ${seqBFull.length}.`;
          this.setInputError(this.regionBInput, this.regionBErrorEl, msg);
          notify.warn(msg);
          return;
        }
        seqB = extracted;
        regionBStart = region.start;
        if (region.start > region.end) {
          circularBLength = seqBFull.length;
          if (reverseB) reversedBStart = region.end;
        }
      }

      // Guard against very large inputs
      const MAX_LEN = MAX_PAIRWISE_PLASMID_LENGTH;
      if (seqA.length > MAX_LEN || seqB.length > MAX_LEN) {
        loadingEl.remove();
        const msg = "Select a region of at most 20,000 bp in each sequence to align larger plasmids.";
        this.resultsEl.createEl("p", { text: msg, cls: "molbio-seq-error" });
        notify.warn(msg);
        // Surface the error against the actionable controls
        // (region inputs are the corrective surface — the user needs to
        // narrow the sub-range to proceed).
        if (seqA.length > MAX_LEN) {
          this.setInputError(this.regionAInput, this.regionAErrorEl, msg);
        }
        if (seqB.length > MAX_LEN) {
          this.setInputError(this.regionBInput, this.regionBErrorEl, msg);
        }
        const input = seqA.length > MAX_LEN ? this.regionAInput : this.regionBInput;
        input.focus();
        input.scrollIntoView?.({ block: "nearest" });
        return;
      }

      if (seqA.length === 0 || seqB.length === 0) {
        loadingEl.remove();
        this.resultsEl.createEl("p", {
          text: "One or both sequences resolved to empty. Check sequence availability.",
          cls: "molbio-seq-error",
        });
        return;
      }

      // Paint the spinner before dispatching cancellable work.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!isCurrent()) return;
      if (aborter.signal.aborted) throw new DOMException("Aborted", "AbortError");

      // Both worker modes yield and stop on Cancel or modal closure.
      const alignPair = async (sequenceB: string): Promise<ReturnType<typeof consolidatePairwiseResult>> => {
        const prepared = prepareCircularPairwiseAlignment(
          { sequence: seqA, topology: resolvedA?.topology },
          { sequence: sequenceB, topology: resolvedB?.topology },
          Boolean(regionAStr || regionBStr),
        );
        const align = (input: string) =>
          mode === "local"
            ? (this.alignmentClient
                ? this.alignmentClient.sw(seqA, input, PAIRWISE_LOCAL_SCORING, aborter.signal)
                : smithWatermanYielding(seqA, input, PAIRWISE_LOCAL_SCORING, aborter.signal))
            : (this.alignmentClient
                ? this.alignmentClient.nw(seqA, input, undefined, aborter.signal)
                : needlemanWunschYielding(seqA, input, undefined, aborter.signal));
        const unrotated = await align(sequenceB);
        if (aborter.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!isCurrent()) return consolidatePairwiseResult(unrotated, mode);
        const chosen = prepared.rotationB
          ? chooseCircularPairwiseResult(unrotated, await align(prepared.sequenceB), prepared.rotationB, seqBFull.length)
          : unrotated;
        return consolidatePairwiseResult(applyCircularPairwiseEvidence(chosen, prepared), mode);
      };
      const result = await alignPair(reverseB ? reverseComplement(seqB) : seqB);
      if (!isCurrent()) return;
      if (!await sourcesAreCurrent()) return;
      if (aborter.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const displayResult = offsetAlignmentResultCoordinates(
        result,
        regionAStart - 1,
        reverseB ? (reversedBStart ? reversedBStart + 1 : 0) : regionBStart - 1,
        { circularALength, circularBLength, reverseWrappedB: reversedBStart !== undefined },
      );

      const rotationNote = circularPairwiseRotationNote(displayResult);
      loadingEl.remove();

      // Render header
      const headerEl = this.resultsEl.createDiv({ cls: "molbio-align-modal-result-header" });
      const modeLabel = mode === "global" ? "Global (Needleman-Wunsch)" : "Local (Smith-Waterman)";
      const lenLabelA = regionAStr ? `${labelA} [${regionAStr}]` : labelA;
      const lenLabelB = (regionBStr ? `${labelB} [${regionBStr}]` : labelB) + (reverseB ? " (reverse complement)" : "");
      headerEl.createEl("strong", { text: `${lenLabelA} vs ${lenLabelB}` });
      headerEl.createSpan({
        text: ` \u2014 ${modeLabel}`,
        cls: "molbio-align-modal-result-mode",
      });

      const rowLabels = alignmentRowLabels(
        { name: sourceA?.name ?? labelA, path: pathA },
        { name: sourceB?.name ?? labelB, path: pathB },
      );
      const sourceDifferences = function* (): Generator<string> {
        let coordinate = (displayResult.startA || 1) - 1;
        for (let i = 0; i < displayResult.alignmentLength; i++) {
          const a = displayResult.alignedA[i], b = displayResult.alignedB[i];
          if (a !== "-") coordinate++;
          if (a !== b) {
            const position = alignmentSourcePosition(Math.max(coordinate, 1), displayResult.circularALength);
            yield `${a}→${b} at ${position.toLocaleString("en-US")}`;
          }
        }
      };
      const summary = displayResult.circularALength || displayResult.reverseWrappedB
        ? (() => {
          const examples: string[] = [];
          let count = 0;
          for (const difference of sourceDifferences()) {
            if (++count <= 3) examples.push(difference);
          }
          return {
            text: count === 0 ? "No differences"
              : `${count.toLocaleString("en-US")} difference${count === 1 ? "" : "s"}: ${examples.join(", ")}${count > 3 ? ", …" : ""}`,
            singleIndel: false,
          };
        })()
        : summarizeAlignmentDifferences(displayResult, rowLabels);
      const { text: differenceSummary, singleIndel } = summary;
      const hasIdentity = pairwiseComparedPositions(result) > 0;
      const lowIdentity = mode === "global" && hasIdentity && displayResult.identity < 0.5 && !singleIndel;
      this.resultsEl.createEl("p", {
        cls: "molbio-align-modal-difference-summary",
        text: lowIdentity
          ? "Low identity."
          : differenceSummary,
      });
      if (lowIdentity) {
        const details = this.resultsEl.createEl("details");
        const summary = details.createEl("summary", { text: "Show differences" });
        // Build the complete list only when requested; unrelated vectors can
        // have thousands of differing columns, which obscure the headline.
        summary.addEventListener("click", () => {
          const differences = [...sourceDifferences()];
          details.createEl("pre", { text: differences.join("\n") });
        }, { once: true });
      }
      if (reverseB) {
        this.resultsEl.createEl("p", {
          cls: "molbio-modal-hint molbio-align-modal-rc-note",
          text: displayResult.reverseWrappedB
            ? "B was reverse-complemented before aligning. Its source positions count backwards around the circle."
            : "B was reverse-complemented before aligning. Its positions count along that strand from the start of the region.",
        });
      } else {
        // A forward result this poor may be a strand mismatch; check the other strand once, quietly.
        // A local match can read as fairly high over a few bases on the wrong strand, so a short, inexact one is
        // checked too, unless the inputs are large: this check shows no progress and has no Cancel.
        const forward = { identity: result.identity, compared: pairwiseComparedPositions(result) };
        const shortLocal = mode === "local" && forward.identity < 0.9
          && forward.compared < Math.min(seqA.length, seqB.length) / 2
          && seqA.length * seqB.length <= MAX_SHORT_LOCAL_STRAND_CHECK_CELLS;
        if (forward.identity < 0.6 || shortLocal) {
          void alignPair(reverseComplement(seqB)).then((flipped) => {
            if (!isCurrent() || aborter.signal.aborted || !this.resultsEl.isConnected) return;
            const compared = pairwiseComparedPositions(flipped);
            if (!reverseComplementLooksBetter(forward, { identity: flipped.identity, compared })) return;
            // Two percentages over very different lengths need the lengths to be read.
            const over = (count: number): string => shortLocal ? ` over ${count.toLocaleString("en-US")} bp` : "";
            const hint = this.resultsEl.createEl("p", {
              cls: "molbio-modal-hint molbio-align-modal-rc-hint",
              text: `B matches A much better as its reverse complement (${formatAlignmentIdentity(flipped.identity)}% identity${over(compared)}, against ${formatAlignmentIdentity(forward.identity)}%${over(forward.compared)} as supplied). Select Reverse-complement B and align again.`,
              attr: { role: "status" },
            });
            this.resultsEl.querySelector(".molbio-align-modal-difference-summary")?.after(hint);
          }).catch(() => { /* The hint is optional; the aligned result above stands. */ });
        }
      }
      const actions = this.resultsEl.createDiv({ cls: "molbio-align-modal-result-actions" });
      const copyBtn = actions.createEl("button", { text: "Copy alignment", attr: { type: "button" } });
      copyBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        const context = rotationNote
          ? `; ${rotationNote} B source span: ${displayResult.startB}–${displayResult.endB}; length: ${seqBFull.length} bp.\n`
          : "";
        void copyStandaloneExport(this.app, `${context}>${lenLabelA}\n${result.alignedA}\n>${lenLabelB}\n${result.alignedB}\n`, sourceNotePaths, false, ";", [], async () => {
          if (!await sourcesAreCurrent()) throw new DOMException("Alignment changed", "AbortError");
        })
          .then(() => { if (isCurrent()) notify.copied("alignment"); })
          .catch((error) => { if (isCurrent() && error?.name !== "AbortError") notify.error("Copy alignment", error); });
      });
      const saveBtn = actions.createEl("button", { text: "Save as note", attr: { type: "button" } });
      saveBtn.addEventListener("click", () => {
        void (async () => {
          if (!isCurrent() || saveBtn.disabled) return;
          saveBtn.disabled = true;
          try {
            if (!await sourcesAreCurrent()) return;
            const title = `Alignment ${labelA} vs ${labelB}`;
            const compared = pairwiseComparedPositions(result);
            // Comma groups without the locale: a saved note reads the same on every machine.
            const counts = [Math.round(result.identity * compared), compared]
              .map((count) => String(count).replace(/\B(?=(\d{3})+$)/g, ",")).join("/");
            // The alignment note is a saved report: it goes to the report folder and keeps private sources private.
            const captured = await captureStandaloneExportPrivacy(this.app, sourceNotePaths, isPrivate);
            if (!isCurrent()) return;
            const sharesPrivateBases = !captured.isPrivate
              && [result.alignedA, result.alignedB].some((row) => captured.matches(row.replace(/-/g, "")));
            const privacy = await prepareStandaloneExport(this.app, sourceNotePaths, isPrivate,
              sharesPrivateBases ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured,
              MSA_VAULT_SAVE_PRIVATE_PROMPT);
            if (!await sourcesAreCurrent()) return;
            const folder = configuredReportFolder(this.app);
            try {
              await ensureGeneratedOutputFolder(this.app, folder);
            } catch {
              // The folder may have been created in the meantime.
            }
            if (!isCurrent()) return;
            const naming = generatedOutputName(this.app, title, { folder, fallback: "alignment" });
            const note = buildPairwiseAlignmentNote({
              title,
              modeLabel,
              // The note lists the differences itself, with both coordinates, unless the headline names one replaced region or one indel.
              summary: (hasIdentity ? `${formatAlignmentIdentity(result.identity)}% identity (${counts} bp)` : "Identity unavailable")
                + formatAmbiguousPositions(result.ambiguousPositions),
              rotationNote,
              replacement: singleIndel ? differenceSummary : undefined,
              sourceALength: displayResult.circularALength,
              sourceBLength: displayResult.circularBLength,
              reverseWrappedB: displayResult.reverseWrappedB,
              endA: displayResult.endA,
              endB: displayResult.endB,
              labelA: lenLabelA,
              labelB: lenLabelB,
              alignedA: result.alignedA,
              alignedB: result.alignedB,
              startA: displayResult.startA,
              startB: displayResult.startB,
              sourceNotePaths,
              sourceRevisions,
              isPrivate: privacy.isPrivate,
            });
            const file = await writeWithPrivateOwnership(this.app, { privacy, file: { path: naming.filePath, content: note } }, { path: naming.filePath, content: note }, {
              onContentWrite: () => {
                if (!isCurrent()) throw new DOMException("Alignment changed", "AbortError");
              },
            });
            if (!isCurrent()) return;
            await this.app.workspace.getLeaf().openFile(file);
            if (!isCurrent()) return;
            notify.ok(`Saved alignment: ${naming.displayName}`);
            // The note is open and the dialog's work is done.
            this.closeNow();
          } catch (error) {
            if (isCurrent() && !(error instanceof StandaloneExportCancelled)) notify.error("Save alignment", error);
          } finally {
            if (isCurrent() && saveBtn.isConnected) saveBtn.disabled = false;
          }
        })();
      });

      // Render alignment result respecting the Obsidian `alignmentChunkSize` setting.
      const plugin = getMolBioPlugin<{ settings?: { alignmentChunkSize?: number } }>(
        (this.app as unknown as { plugins?: { plugins?: Record<string, { settings?: { alignmentChunkSize?: number } }> } }).plugins?.plugins,
      );
      const rawChunk = plugin?.settings?.alignmentChunkSize;
      const basesPerLine = typeof rawChunk === "number" && Number.isFinite(rawChunk)
        ? Math.max(40, Math.min(120, Math.round(rawChunk)))
        : 60;
      const alignEl = this.resultsEl.createDiv({ cls: "molbio-align-modal-align-output" });
      renderAlignment(alignEl, displayResult, {
        basesPerLine,
        labels: rowLabels,
      });
      renderedResult = this.resultsEl;

    } catch (err) {
      if (!isCurrent()) return;
      loadingEl.remove();
      this.resultsEl.createEl("p", {
        text: err instanceof Error && err.name === "AbortError"
          ? "Alignment cancelled."
          : `Error: ${err instanceof Error ? err.message : String(err)}`,
        cls: "molbio-seq-error",
      });
    } finally {
      fallbackCancelBtn?.remove();
      if (this.alignmentAborter === aborter) {
        if (!renderedResult) this.alignmentAborter = undefined;
        this.setCancelVisible(false);
      }
      if (isCurrent() && alignBtn?.isConnected) alignBtn.disabled = false;
      if (isCurrent()) this.revealAlignmentResult(renderedResult);
    }
  }

  private revealAlignmentResult(result?: HTMLElement): void {
    if (this.footerStatusEl) this.footerStatusEl.textContent = result ? "Alignment ready." : "";
    const body = this.contentEl;
    if (!result || !body) return;
    const offset = result.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTop = Math.max(0, body.scrollTop + offset);
  }

  private async resolveSequenceForPath(
    path: string,
    captureRevision?: (revision: VaultRevision) => void,
  ): Promise<PairwiseSequenceSource | null> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return null;

    const content = await this.app.vault.read(file);
    const blockSource = extractPlasmidBlock(content);
    if (!blockSource) return null;

    const parseResult = parsePlasmidBlock(blockSource);
    if (!parseResult.ok) return null;

    captureRevision?.(computeVaultRevision(content));
    const { sequence, topology } = parseResult.plasmid;
    return sequence ? { sequence, topology } : null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Shared helpers (duplicated from alignment-view.ts to keep layers separate)
// ────────────────────────────────────────────────────────────────────────────

function extractPlasmidBlock(content: string): string | null {
  try {
    return extractPlasmidBlockBody(content);
  } catch {
    return null;
  }
}

/**
 * The source an "Align to…" request names: its exact path and name, else the
 * active record when the names agree. -1 when neither matches, so a region is never applied
 * to a record other than the one it was selected on.
 */
function prefilledSequenceAIndex(
  sources: readonly AlignmentSourceOption[],
  defaultIndex: number,
  prefill: AlignmentSequenceAPrefill | null,
): number {
  if (!prefill) return -1;
  if (prefill.path) return sources.findIndex((source) => source.path === prefill.path && source.name === prefill.name);
  return sources[defaultIndex]?.name === prefill.name ? defaultIndex : -1;
}

/**
 * True when B reads as the reverse complement of A: its other strand matches in at least twice as
 * many compared positions and clearly well, while the strand as supplied matches poorly.
 */
export function reverseComplementLooksBetter(
  forward: { identity: number; compared: number },
  flipped: { identity: number; compared: number },
): boolean {
  const matched = (side: { identity: number; compared: number }): number => side.identity * side.compared;
  return flipped.identity >= 0.7 && matched(flipped) >= 10 && matched(flipped) >= 2 * matched(forward);
}

export function parsePairwiseRegion(regionStr: string): { start: number; end: number } | null {
  return parseMsaRegionInput(regionStr);
}

export function extractPairwiseRegion(
  seq: string,
  start: number,
  end: number,
  circular = false,
): string | null {
  if (start < 1 || end < 1 || start > seq.length || end > seq.length) return null;
  if (start <= end) return seq.slice(start - 1, end);
  if (!circular) return null;
  return seq.slice(start - 1) + seq.slice(0, end);
}

function parseRegion(regionStr: string): { start: number; end: number } | null {
  return parsePairwiseRegion(regionStr);
}

function extractRegion(seq: string, start: number, end: number, circular = false): string | null {
  return extractPairwiseRegion(seq, start, end, circular);
}
