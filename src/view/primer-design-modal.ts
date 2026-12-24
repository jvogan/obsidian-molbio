import { copyStandaloneExport } from "../standalone-export-privacy";
/**
 * primer-design-modal.ts — Primer Design modal for the MolBio plugin.
 *
 * Opened by the "Design primers" command. Allows the user to:
 *   1. Select a target region (from a feature dropdown or a custom range).
 *   2. Tune Tm, product size, and primer length parameters.
 *   3. Run `designPrimerPairs` and browse ranked results.
 *   4. Copy individual primers or the pair as FASTA.
 *   5. Save primers to the primer library (Primers.md).
 *   6. Design a single sequencing primer per direction (no pair constraint).
 *
 * Pattern follows digest-modal.ts and orf-finder-modal.ts.
 * The region-ends preference is shared for this plugin session.
 */

import { App, TFile } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { isWholeRecordSourceFeature } from "../plasmid/display-features";
import type { WorkbenchAgentSelectionContext } from "./molecular-workbench-view";
import {
  POLYMERASE_PRESETS, PRIMER_DG_WARNING, polymerasePreset, pcrCyclingEstimate, meetsPrimerConstraints,
  type PolymerasePreset, type PrimerDesignConstraints,
  PRIMER_DESIGN_DEFAULTS,
  PRIMER_TM_METHOD,
  analyzePrimerPairFeasibility,
  designPrimerPairs,
  designSinglePrimers,
  primerPairRowWarnings,
  tmNearestNeighbor,
  type PrimerCandidate,
  type PrimerPair,
  type PrimerPairOptions,
} from "../plasmid/primer";
import { getMolBioPlugin } from "../plugin-id";
import { ALL_ENZYMES } from "../plasmid/restrict";
import { GATEWAY_SITES } from "../plasmid/gateway";
import { reverseComplement } from "../plasmid/bio";
import { mergeRestrictionEnzymes, sanitizeCustomRestrictionEnzymes } from "../plasmid/custom-restriction-enzymes";
import { restrictionSiteTail, designPcrEndpointPrimers, suggestedPcrPrimerName, primerTargetForRange } from "../plasmid/primer-tails";
import { insertFeatureLine } from "../plasmid/feature-yaml";
import { candidatePrimerSite, type MapPrimerSite } from "../plasmid/primer-binding-scan";
import { SaveToLibraryDialog, type PrimerSaveSource } from "./primer-library-modal";
import { PcrModal } from "./pcr-modal";
import { createActionButton } from "./ui-utils";
import { withBusyButton } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import { logActivity } from "./activity-log";
import { captureResultSourceRevision, computeTemplateBasesRevision, type ResultSourceRevision } from "../result-source-revision";
import { notify } from "../util/notify";
import { formatBpRange } from "../plasmid/format-range";
import { SequenceRecoveryModal } from "./sequence-recovery-modal";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";
import { getBioComputeWorkerClient } from "../bio-compute-worker-client";

/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Primer design draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the Primer Design form persisted to localStorage on every
 * input change. Restored from the "Restore previous primer design
 * setup?" banner when the user re-opens the modal for the same plasmid.
 * Cleared on a successful Save-to-map action (the commit step).
 */
interface PrimerDesignFormDraftState {
  // Schema version 2 includes `tmTolerance`; older v1 drafts without it are discarded by `form-draft.ts` so the input falls back to 2 °C.
  version: 2;
  targetMode: "feature" | "range";
  designMode: "pair" | "single";
  selectedFeatureIndex: number;
  customStart: number;
  customEnd: number;
  primersAtRegionEnds?: boolean;
  targetTm: number;
  /**
   * Tm tolerance ±°C. A real form input with a non-zero default, wired
   * through to the two designPrimer* call sites (the empty-state error
   * message tells users to "relax Tm tolerance").
   */
  tmTolerance: number;
  minProduct: number;
  maxProduct: number;
  minPrimerLen: number;
  maxPrimerLen: number;
  /** The forward and reverse 5′ tails as typed. Absent from drafts saved before they were kept. */
  tails?: [string, string];
  constraints?: PrimerDesignConstraints;
  polymerase?: PolymerasePreset;
}

/** A draft's two 5′ tails; both empty for a draft that has none. */
function tailsOfDraft(draft: PrimerDesignFormDraftState): [string, string] {
  const [forward, reverse] = Array.isArray(draft.tails) ? draft.tails : [];
  return [typeof forward === "string" ? forward : "", typeof reverse === "string" ? reverse : ""];
}

/** Per-plasmid draft slot: feature index + coordinates are tied to one
 *  plasmid, so a per-source-file key keeps slots scoped. Falls back to
 *  plasmid name when no file is bound (e.g. in-memory plasmid). */
function primerDesignDraftKey(filePath: string | null, plasmidName: string): string {
  return `molbio.draft.primer-design.${filePath || `__name__${plasmidName}` || "__no_template__"}`;
}

export interface PrimerDesignModalOptions {
  app: App;
  plasmid: Plasmid;
  file?: TFile;
  modulePairs?: PrimerPair[];
  selection?: WorkbenchAgentSelectionContext;
}

let sessionPrimersAtRegionEnds = false;
const NO_CANDIDATE_SITES: readonly MapPrimerSite[] = Object.freeze([]);
const NO_TAILS: [string, string] = ["", ""];
/** A Workbench view, which draws a Primer Design candidate when given one. */
type CandidatePreviewView = { previewPrimerCandidate?: (sites: readonly MapPrimerSite[]) => void };

/** A tailed oligo's full Tm and GC (%), when its bases are all A, C, G and T. */
function fullOligoStats(oligo: string): { tm?: number; gc?: number } {
  if (!/^[ACGT]+$/.test(oligo)) return {};
  return {
    tm: parseFloat(tmNearestNeighbor(oligo).toFixed(1)),
    gc: parseFloat(((oligo.replace(/[AT]/g, "").length / oligo.length) * 100).toFixed(1)),
  };
}

export class PrimerDesignModal extends MolBioModal {
  private readonly plasmid: Plasmid;
  private readonly sourceFile: TFile | null;
  private readonly modulePairs: PrimerPair[] | null;
  private readonly templateRevision: ReturnType<typeof computeTemplateBasesRevision>;

  // Form state
  private targetMode: "feature" | "range" = "feature";
  private designMode: "pair" | "single" = "pair";
  private selectedFeatureIndex = 0;
  private customStart = 1;
  private customEnd = 100;
  private primersAtRegionEnds = sessionPrimersAtRegionEnds;
  private constraints: PrimerDesignConstraints = {};
  private validateLimits?: () => string;
  private polymerase: PolymerasePreset;
  private targetTm = PRIMER_DESIGN_DEFAULTS.targetTm;
  /** Allowed ±°C deviation from target Tm (0.5–10 °C), editable in the form. */
  private tmTolerance = PRIMER_DESIGN_DEFAULTS.tmTolerance;
  private minProduct = 100;
  private maxProduct = 3000;
  private minPrimerLen = PRIMER_DESIGN_DEFAULTS.minLength;
  private maxPrimerLen = PRIMER_DESIGN_DEFAULTS.maxLength;

  // Dynamic UI containers
  private featureRow!: HTMLElement;
  private rangeRow!: HTMLElement;
  private rangeErrorEl!: HTMLElement;
  private resultsEl!: HTMLElement;
  private designBtn!: HTMLButtonElement;
  private footerEl?: HTMLElement;
  private designHintEl: HTMLElement | null = null;
  private productSizeSection!: HTMLElement;
  /** The parameters, folded to a one-line summary once results exist. */
  private paramsEl: HTMLDetailsElement | null = null;
  private paramsSummaryEl: HTMLElement | null = null;
  /** Each listed pair's row and binding sites, for the Workbench preview. */
  private candidateRows: HTMLElement[] = [];
  private candidateSites: Array<readonly MapPrimerSite[]> = [];
  private selectedCandidate = -1;
  /** The sites last drawn on the Workbench; empty once cleared. */
  private shownCandidateSites: readonly MapPrimerSite[] = NO_CANDIDATE_SITES;
  /** The Workbench views in view on this note when the dialog opened: where candidates draw. */
  private previewViews: CandidatePreviewView[] = [];
  /** Optional 5′ tail controls, forward then reverse, and the tails the last run used. */
  private tailsEl: HTMLElement | null = null;
  private tailInputs: HTMLInputElement[] = [];
  private runTails: [string, string] = ["", ""];
  private runTargetName: string | null = null;
  /** The tails a restored draft put back; the tail inputs start with them. */
  private draftTails: [string, string] = ["", ""];
  /** True from close until the dialog opens again: a run still in flight then draws nothing. */
  private closed = false;
  private designGeneration = 0;
  private activeDesignController: AbortController | null = null;
  private adviceObserver: ResizeObserver | null = null;

  // ── TransientFormDraft state ────────────────────────────────────────────
  private readonly draftStorage: FormDraftStorage<PrimerDesignFormDraftState>;
  private readonly draftWriter: DebouncedDraftWriter<PrimerDesignFormDraftState>;
  private restoreBannerEl: HTMLElement | null = null;

  constructor(opts: PrimerDesignModalOptions) {
    super(opts.app, { title: `Design primers — ${opts.plasmid.name}`, size: "lg" });
    this.plasmid = { ...opts.plasmid, features: opts.plasmid.features.map((feature) => ({ ...feature })) };
    const settings = getMolBioPlugin<{ settings?: Record<string, unknown> }>((opts.app as any).plugins?.plugins)?.settings;
    this.polymerase = polymerasePreset(settings?.defaultPolymerasePreset);
    this.templateRevision = computeTemplateBasesRevision(this.plasmid);
    this.sourceFile = opts.file ?? null;
    this.modulePairs = opts.modulePairs ?? null;
    // Leave room for the engine's adaptive flanking search on both sides.
    // An explicit workbench selection below always takes precedence.
    const flank = this.primersAtRegionEnds ? 0 : 120;
    const seqLen = this.plasmid.sequence?.length ?? this.plasmid.length;
    this.customStart = Math.min(flank + 1, Math.max(1, Math.floor((seqLen - 100) / 2) + 1));
    this.customEnd = Math.min(seqLen, this.customStart + 99);
    this.selectedFeatureIndex = this.plasmid.features.findIndex((feature, index) =>
      this.isTargetFeature(index)
      && feature.start > flank && feature.end <= seqLen - flank
      && feature.end - feature.start + 1 >= (this.primersAtRegionEnds ? this.minProduct : 5)
      && feature.end - feature.start + 1 <= this.maxProduct - 2 * flank,
    );
    if (this.selectedFeatureIndex < 0) {
      this.targetMode = "range";
      this.selectedFeatureIndex = this.plasmid.features.findIndex((_, index) => this.isTargetFeature(index));
    }
    const selection = opts.selection;
    if (selection && (!this.sourceFile || selection.filePath === this.sourceFile.path)) {
      const selected = selection.feature;
      const index = selected ? this.plasmid.features.findIndex((feature, index) =>
        this.isTargetFeature(index)
        && feature.name === selected.name && feature.type === selected.type
        && feature.start === selected.startBp && feature.end === selected.endBp
        && feature.strand === selected.strand
        && (selected.id ? feature.id === selected.id : selected.yamlIndex === null || index === selected.yamlIndex),
      ) : -1;
      if (index >= 0) {
        this.targetMode = "feature";
        this.selectedFeatureIndex = index;
      } else if (Number.isInteger(selection.range.startBp) && Number.isInteger(selection.range.endBp)
        && selection.range.startBp >= 1 && selection.range.startBp <= this.plasmid.length
        && selection.range.endBp >= 1 && selection.range.endBp <= this.plasmid.length) {
        this.targetMode = "range";
        this.customStart = selection.range.startBp;
        this.customEnd = selection.range.endBp;
      }
    }
    this.draftStorage = createFormDraft<PrimerDesignFormDraftState>(this.app, {
      key: primerDesignDraftKey(this.sourceFile?.path ?? null, this.plasmid.name),
      // Require schema version 2 so v1 drafts without `tmTolerance` are discarded cleanly.
      expectedVersion: 2,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Re-read the recovered note and resume the workflow with its new bases. */
  private async reopenAfterSequenceRecovery(file: TFile): Promise<void> {
    try {
      const source = await this.app.vault.cachedRead(file);
      const block = extractFirstPlasmidBlock(source);
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (!parsed?.ok || !parsed.plasmid.sequence) {
        notify.warn("Sequence was added, but Primer Design could not reopen. Open the plasmid note and run Design primers again.");
        return;
      }
      new PrimerDesignModal({
        app: this.app,
        plasmid: parsed.plasmid,
        file,
      }).open();
    } catch {
      notify.warn("Sequence was added, but Primer Design could not reopen. Open the plasmid note and run Design primers again.");
    }
  }

  private openSequenceRecovery(): void {
    const file = this.sourceFile ?? this.app.workspace.getActiveFile();
    if (!file) {
      notify.warn("Open the plasmid note, then choose Add sequence again.");
      return;
    }
    const recoveryModal = new SequenceRecoveryModal({
      app: this.app,
      file,
      onApplied: () => {
        void this.reopenAfterSequenceRecovery(file);
      },
    });
    this.closeNow();
    recoveryModal.open();
  }

  /** Snapshot the current form values into a draft payload. */
  private getCurrentDraftState(): PrimerDesignFormDraftState {
    return {
      version: 2,
      targetMode: this.targetMode,
      designMode: this.designMode,
      selectedFeatureIndex: this.selectedFeatureIndex,
      customStart: this.customStart,
      customEnd: this.customEnd,
      primersAtRegionEnds: this.primersAtRegionEnds,
      constraints: { ...this.constraints }, polymerase: this.polymerase,
      targetTm: this.targetTm,
      tmTolerance: this.tmTolerance,
      minProduct: this.minProduct,
      maxProduct: this.maxProduct,
      minPrimerLen: this.minPrimerLen,
      maxPrimerLen: this.maxPrimerLen,
      tails: this.tailInputs.length === 2 ? [this.tailInputs[0].value, this.tailInputs[1].value] : this.draftTails,
    };
  }

  /** Push the current form snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.draftWriter(this.getCurrentDraftState());
  }

  private clearDraftState(): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter);
  }

  /** Paint the sequence-ready workflow without re-entering the modal lifecycle. */
  private renderPrimerForm(meta: FormDraftLoadResult<PrimerDesignFormDraftState> | null): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-primer-modal");
    this.maybeRenderRestoreBanner(contentEl, meta);
    this.buildForm(contentEl);
    this.focusInitialControl(
      contentEl.querySelector<HTMLElement>(
        ".molbio-strategy-restore-banner-btn-primary, input[name='design-mode']:checked",
      ),
    );
    // No placeholder before a run: the results area stays empty (and
    // hidden) until a run or an error gives it content.
    this.resultsEl = contentEl.createDiv({ cls: "molbio-primer-results" });
  }

  private renderDesignFooter(parent: HTMLElement): HTMLElement {
    this.footerEl?.remove();
    const { actionsEl, closeBtn } = renderModalFooter(parent, this, {});
    this.footerEl = actionsEl;
    return closeBtn.parentElement!;
  }

  onOpen(): void {
    super.onOpen();
    this.closed = false;
    // Primer design is form-first; keep it narrower than canvas-heavy modals
    // while preserving enough height for the full configure/result flow.
    this.setVizCanvasSize({ maxW: 860, maxH: 820 });
    const dock = this.workbenchDock();
    if (this.containerEl?.style) {
      this.containerEl.style.justifyContent = dock ? dock.alignment : "";
      this.containerEl.style.padding = dock ? `0 ${dock.gap}px` : "";
    }
    if (this.modalEl?.style) this.modalEl.style.minWidth = dock ? "0" : "";
    if (dock) this.setVizCanvasSize({ maxW: dock.width, maxH: 820 });
    // In a short window the form gets nearly the whole height; the stylesheet still keeps the dialog on screen.
    if (window.innerHeight < 700) this.setVizCanvasSize({ maxW: dock?.width ?? 860, maxH: 820, vhFrac: 1 });
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-primer-modal");

    // ── No-sequence guard ───────────────────────────────────────────────
    // Actionable empty state, mirroring the find-replace
    // pattern. Instead of a dead-end "no sequence" message, give the user
    // a direct recovery path for this plasmid plus a clearly separate global
    // import action that creates a new plasmid note.
    if (!this.plasmid.sequence) {
      const noSeqHint = contentEl.createEl("p", { cls: "molbio-modal-hint" });
      noSeqHint.createSpan({ text: "Primer design requires bases. Add sequence to this plasmid to continue here, or import a separate plasmid note." });
      const actions = this.renderDesignFooter(contentEl);
      const addSequenceBtn = actions.createEl("button", {
        cls: "mod-cta",
        text: "Add sequence",
        attr: { type: "button" },
      });
      addSequenceBtn.addEventListener("click", () => this.openSequenceRecovery());
      const importBtn = actions.createEl("button", {
        text: "Import as new plasmid",
        attr: { type: "button" },
      });
      importBtn.addEventListener("click", () => {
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
      });
      importBtn.dataset.footerSlot = "secondary";
      actions.prepend(importBtn);
      this.focusInitialControl(addSequenceBtn);
      return;
    }

    // TransientFormDraft — render banner BEFORE painting the form so
    // the form opens with DEFAULTS and the user explicitly chooses
    // whether to recover. Restore (inside the banner) applies the draft
    // + clears the slot + re-paints; Discard just clears the slot and
    // removes the banner. This avoids the "apply-then-ask" anti-pattern
    // where the form silently appears with restored values and the
    // banner asks a question the user has effectively already answered.
    this.renderPrimerForm(this.modulePairs ? null : this.draftStorage.loadWithMeta());
    if (this.modulePairs) this.renderResults(this.modulePairs);

    this.scope.register(["Mod"], "Enter", () => {
      this.contentEl.querySelector('input[type="number"]:focus')?.dispatchEvent(new Event("change"));
      this.designBtn.click();
    });
  }

  onClose(): void {
    this.resetCandidates();
    this.closed = true;
    this.designGeneration++;
    this.activeDesignController?.abort();
    this.activeDesignController = null;
    this.adviceObserver?.disconnect();
    this.adviceObserver = null;
    this.draftWriter.flush();
    this.footerEl?.remove();
    this.footerEl = undefined;
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft restore-banner
  // ──────────────────────────────────────────────────────────────────────────

  /** Copy persisted draft values into the modal's form fields. */
  private applyDraftToFields(draft: PrimerDesignFormDraftState): void {
    this.targetMode = draft.targetMode;
    this.designMode = draft.designMode;
    this.selectedFeatureIndex = draft.selectedFeatureIndex;
    this.customStart = draft.customStart;
    this.customEnd = draft.customEnd;
    this.primersAtRegionEnds = draft.primersAtRegionEnds ?? sessionPrimersAtRegionEnds;
    sessionPrimersAtRegionEnds = this.primersAtRegionEnds;
    this.constraints = { ...draft.constraints };
    this.polymerase = draft.polymerase ?? this.polymerase;
    this.targetTm = draft.targetTm;
    // Preserve every saved value, including the previous defaults.
    this.tmTolerance = draft.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance;
    this.minProduct = draft.minProduct;
    this.maxProduct = draft.maxProduct;
    this.minPrimerLen = draft.minPrimerLen;
    this.maxPrimerLen = draft.maxPrimerLen;
    this.draftTails = tailsOfDraft(draft);
    this.normalizeFeatureTarget();
  }

  /** Render the restore banner if the draft carries non-default content. */
  private maybeRenderRestoreBanner(parent: HTMLElement, meta: FormDraftLoadResult<PrimerDesignFormDraftState> | null): void {
    if (!meta) return;
    const { state: draft, ageMs } = meta;
    // Suppress when nothing differs from the constructor defaults.
    const hasContent =
      draft.targetMode !== this.targetMode
      || Object.keys(draft.constraints ?? {}).length > 0
      || (draft.polymerase ?? this.polymerase) !== this.polymerase
      || draft.designMode !== "pair"
      || draft.selectedFeatureIndex !== this.selectedFeatureIndex
      || draft.customStart !== this.customStart
      || draft.customEnd !== this.customEnd
      || (draft.primersAtRegionEnds ?? false) !== this.primersAtRegionEnds
      || draft.targetTm !== PRIMER_DESIGN_DEFAULTS.targetTm
      || draft.tmTolerance !== PRIMER_DESIGN_DEFAULTS.tmTolerance
      || draft.minProduct !== 100
      || draft.maxProduct !== 3000
      || draft.minPrimerLen !== PRIMER_DESIGN_DEFAULTS.minLength
      || draft.maxPrimerLen !== PRIMER_DESIGN_DEFAULTS.maxLength
      || tailsOfDraft(draft).some((tail) => tail.trim() !== "");
    if (!hasContent) {
      this.clearDraftState();
      return;
    }

    this.dismissRestoreBanner();
    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous primer design setup",
      },
    });
    this.restoreBannerEl = banner;
    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Surface draft age so a 30-second-old draft
      // reads differently from a 6-day-old one. formatDraftAge ms→string.
      text: `Restore previous primer design setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const summary: string[] = [
      `${draft.designMode === "pair" ? "primer pair" : "single primer"}`,
      `Tm ${draft.targetTm}\u00a0°C`,
    ];
    if (draft.targetMode === "range") {
      summary.push(`range ${draft.customStart}..${draft.customEnd}`);
    }
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary.join(", ")}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous primer design setup actions",
      },
    });
    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply persisted values, clear the slot, and re-paint so the
      // form widgets pick up the restored values. The slot is cleared
      // first so the repainted form doesn't re-offer the banner. Repainting
      // only the workflow content avoids re-entering MolBioModal.onOpen(),
      // which would duplicate inert depth, observers, and shortcut handlers.
      this.applyDraftToFields(draft);
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.renderPrimerForm(null);
      // Repaint without re-offering the banner, then retain the recovered
      // values in case the user closes before making another edit.
      this.draftStorage.save(this.getCurrentDraftState());
      this.focusAfterDraftChoice();
    });
    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      // The form is already painted with defaults — just clear the slot
      // and remove the banner. No re-paint needed.
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.focusAfterDraftChoice();
    });
  }

  /** Restore and Discard remove the button that held focus: the first field takes it, as it does on open. */
  private focusAfterDraftChoice(): void {
    this.focusWorkflowTransition(this.contentEl, ["input[name='design-mode']:checked"]);
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Form builder
  // ──────────────────────────────────────────────────────────────────────────

  private buildForm(parent: HTMLElement): void {
    // Results fold the parameters into one summary line; it opens them again
    // by click, Enter or Space, and a re-run keeps every value.
    const params = parent.createEl("details", { cls: "molbio-primer-params" });
    params.open = true;
    this.paramsEl = params;
    this.paramsSummaryEl = params.createEl("summary", { text: "Parameters", cls: "molbio-primer-params-summary molbio-primer-stats" });
    const form = params.createDiv({ cls: "molbio-primer-form" });

    // ── Design mode: Primer pair vs Single primer ──────────────────────
    const designModeFieldset = form.createEl("fieldset", { cls: "molbio-primer-fieldset" });
    designModeFieldset.createEl("legend", { text: "Design mode", cls: "molbio-primer-section-header" });
    const designModeRow = designModeFieldset.createDiv({ cls: "molbio-primer-mode-row" });

    const pairLabel = designModeRow.createEl("label", { cls: "molbio-primer-mode-label" });
    const pairRadio = pairLabel.createEl("input", {
      attr: { type: "radio", name: "design-mode", value: "pair" },
    });
    pairRadio.checked = this.designMode === "pair";
    pairLabel.appendText(" Primer pair (PCR)");

    const singleLabel = designModeRow.createEl("label", { cls: "molbio-primer-mode-label" });
    const singleRadio = singleLabel.createEl("input", {
      attr: { type: "radio", name: "design-mode", value: "single" },
    });
    singleRadio.checked = this.designMode === "single";
    singleLabel.appendText(" Single primer (sequencing)");

    // ── Target section ─────────────────────────────────────────────────
    const targetModeFieldset = form.createEl("fieldset", { cls: "molbio-primer-fieldset" });
    targetModeFieldset.createEl("legend", { text: "Target region", cls: "molbio-primer-section-header" });

    // Mode toggle
    const modeRow = targetModeFieldset.createDiv({ cls: "molbio-primer-mode-row" });
    const modeLabel = modeRow.createEl("label", { cls: "molbio-primer-mode-label" });

    const featureRadio = modeLabel.createEl("input", {
      attr: { type: "radio", name: "primer-mode", value: "feature" },
    });
    featureRadio.checked = this.targetMode === "feature";
    modeLabel.appendText(" Feature");

    const rangeLabel = modeRow.createEl("label", {
      cls: "molbio-primer-mode-label",
    });
    const rangeRadio = rangeLabel.createEl("input", {
      attr: { type: "radio", name: "primer-mode", value: "range" },
    });
    rangeRadio.checked = this.targetMode === "range";
    rangeLabel.appendText(" Custom range");

    // Feature row
    this.featureRow = form.createDiv({ cls: "molbio-primer-target-row" });
    if (this.targetMode === "range") this.featureRow.hide();
    this.buildFeatureSelect(this.featureRow);

    // Range row (initially hidden in feature mode)
    this.rangeRow = form.createDiv({ cls: "molbio-primer-target-row" });
    if (this.targetMode === "feature") this.rangeRow.hide();
    this.buildRangeInputs(this.rangeRow);

    const endpointLabel = targetModeFieldset.createEl("label", { cls: "molbio-primer-mode-label" });
    const endpointToggle = endpointLabel.createEl("input", {
      attr: {
        type: "checkbox",
        "aria-label": "Primers at the region ends",
      },
    });
    endpointToggle.checked = this.primersAtRegionEnds;
    endpointLabel.appendText(" Primers at the region ends");
    endpointToggle.addEventListener("change", () => {
      this.primersAtRegionEnds = endpointToggle.checked;
      sessionPrimersAtRegionEnds = endpointToggle.checked;
      this.scheduleDraftSave();
    });

    // Mode switch logic
    featureRadio.addEventListener("change", () => {
      if (featureRadio.checked) {
        this.targetMode = "feature";
        this.featureRow.style.removeProperty("display");
        this.rangeRow.hide();
        this.clearRangeMessage();
        this.refreshDesignBtnEnabled();
        this.scheduleDraftSave();
      }
    });
    rangeRadio.addEventListener("change", () => {
      if (rangeRadio.checked) {
        this.targetMode = "range";
        this.featureRow.hide();
        this.rangeRow.style.removeProperty("display");
        this.clearRangeMessage();
        this.refreshDesignBtnEnabled();
        this.scheduleDraftSave();
      }
    });

    // ── Tm slider ─────────────────────────────────────────────────────
    form.createEl("h4", { text: "Melting temperature", cls: "molbio-primer-section-header" });
    const tmRow = form.createDiv({ cls: "molbio-primer-slider-row" });
    tmRow.createSpan({ text: "Target Tm" });

    const tmSlider = tmRow.createEl("input", {
      cls: "molbio-primer-tm-slider",
      attr: {
        type: "range",
        name: "primer-target-tm",
        min: "50",
        max: "70",
        step: "1",
        "aria-label": "Target melting temperature",
        // SR users hear "60 °C" instead of "60".
        "aria-valuetext": `${this.targetTm} °C`,
        "aria-description": "Target primer melting temperature in degrees Celsius",
      },
    });
    tmSlider.value = String(this.targetTm);

    const syncTmSliderProgress = (): void => {
      const min = Number(tmSlider.min);
      const max = Number(tmSlider.max);
      const value = Number(tmSlider.value);
      const progress = max > min
        ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
        : 0;
      tmSlider.style.setProperty("--molbio-primer-slider-progress", `${progress}%`);
    };
    syncTmSliderProgress();

    const tmValueEl = tmRow.createSpan({
      cls: "molbio-primer-slider-value",
      text: `${this.targetTm}\u00a0°C`,
    });
    tmSlider.addEventListener("input", () => {
      this.targetTm = parseInt(tmSlider.value, 10);
      tmValueEl.setText(`${this.targetTm}\u00a0°C`);
      // Keep aria-valuetext in sync with the visible readout.
      tmSlider.setAttribute("aria-valuetext", `${this.targetTm} °C`);
      syncTmSliderProgress();
      this.scheduleDraftSave();
    });

    // ── Tm tolerance numeric input ─────────────────────────────────────
    // Surface a real Tm tolerance control. Sits in the SAME
    // row as the Tm slider so the user reads them together as a
    // "target Tm ± tolerance" pair. Min 0.5, max 10, step 0.5 (sub-integer
    // granularity is meaningful for SantaLucia Tm calcs).
    const tolLabelId = `molbio-primer-tm-tol-label-${Math.random().toString(36).slice(2, 8)}`;
    tmRow.createSpan({
      text: "Tolerance ±",
      cls: "molbio-primer-tm-tol-label",
      attr: { id: tolLabelId },
    });
    const tmTolInput = tmRow.createEl("input", {
      cls: "molbio-primer-input-xs molbio-primer-tm-tol-input molbio-primer-num",
      attr: {
        type: "number",
        min: "0.5",
        max: "10",
        step: "0.5",
        "aria-labelledby": tolLabelId,
        "aria-description": "Allowed difference between each primer's Tm and the target Tm",
        "data-full-text":
          "Allowed difference between each primer's Tm and the target Tm — " +
          "widen this if the design returns no candidates.",
      },
    });
    tmTolInput.value = String(this.tmTolerance);
    tmRow.createSpan({ text: "°C", cls: "molbio-primer-tm-tol-unit" });
    tmTolInput.addEventListener("change", () => {
      const parsed = parseFloat(tmTolInput.value);
      if (!isFinite(parsed) || parsed <= 0) {
        // Reject silently — reset to the previous good value rather than
        // crashing the design run with NaN downstream.
        tmTolInput.value = String(this.tmTolerance);
        return;
      }
      // Clamp into [0.5, 10] so a typed-in 20 doesn't propagate.
      this.tmTolerance = Math.max(0.5, Math.min(10, parsed));
      if (this.tmTolerance !== parsed) {
        tmTolInput.value = String(this.tmTolerance);
      }
      this.scheduleDraftSave();
    });

    // Mode switch logic for design mode
    pairRadio.addEventListener("change", () => {
      if (pairRadio.checked) {
        this.designMode = "pair";
        this.productSizeSection.style.removeProperty("display");
        if (this.tailsEl) this.tailsEl.style.removeProperty("display");
        this.clearRangeMessage();
        this.refreshDesignBtnEnabled();
        this.scheduleDraftSave();
      }
    });
    singleRadio.addEventListener("change", () => {
      if (singleRadio.checked) {
        this.designMode = "single";
        this.productSizeSection.hide();
        if (this.tailsEl) this.tailsEl.hide();
        this.clearRangeMessage();
        this.refreshDesignBtnEnabled();
        this.scheduleDraftSave();
      }
    });

    // ── Product size range ─────────────────────────────────────────────
    this.productSizeSection = form.createDiv({ cls: "molbio-primer-product-section" });
    if (this.designMode === "single") this.productSizeSection.hide();
    this.productSizeSection.createEl("h4", { text: "Product size", cls: "molbio-primer-section-header" });
    const psRow = this.productSizeSection.createDiv({ cls: "molbio-primer-numeric-row" });

    psRow.createSpan({ text: "Min bp" });
    const psMin = psRow.createEl("input", {
      cls: "molbio-primer-input-sm molbio-primer-num",
      attr: { type: "number", min: "50", max: "50000", step: "50", "aria-label": "Minimum PCR product size" },
    });
    psMin.value = String(this.minProduct);
    psMin.addEventListener("change", () => {
      this.minProduct = parseInt(psMin.value, 10) || 100;
      this.scheduleDraftSave();
    });

    psRow.createSpan({ cls: "molbio-primer-sep", text: "\u2013" });

    psRow.createSpan({ text: "Max bp" });
    const psMax = psRow.createEl("input", {
      cls: "molbio-primer-input-sm molbio-primer-num",
      attr: { type: "number", min: "50", max: "50000", step: "50", "aria-label": "Maximum PCR product size" },
    });
    psMax.value = String(this.maxProduct);
    psMax.addEventListener("change", () => {
      this.maxProduct = parseInt(psMax.value, 10) || 3000;
      this.scheduleDraftSave();
    });

    // ── Primer length range ────────────────────────────────────────────
    form.createEl("h4", { text: "Primer length", cls: "molbio-primer-section-header" });
    const plRow = form.createDiv({ cls: "molbio-primer-numeric-row" });

    plRow.createSpan({ text: "Min nt" });
    const plMin = plRow.createEl("input", {
      cls: "molbio-primer-input-xs molbio-primer-num",
      attr: { type: "number", min: "15", max: "35", step: "1", "aria-label": "Minimum primer length" },
    });
    plMin.value = String(this.minPrimerLen);
    plMin.addEventListener("change", () => {
      this.minPrimerLen = parseInt(plMin.value, 10) || 18;
      this.scheduleDraftSave();
    });

    plRow.createSpan({ cls: "molbio-primer-sep", text: "\u2013" });

    plRow.createSpan({ text: "Max nt" });
    const plMax = plRow.createEl("input", {
      cls: "molbio-primer-input-xs molbio-primer-num",
      attr: { type: "number", min: "15", max: "35", step: "1", "aria-label": "Maximum primer length" },
    });
    plMax.value = String(this.maxPrimerLen);
    plMax.addEventListener("change", () => {
      this.maxPrimerLen = parseInt(plMax.value, 10) || 25;
      this.scheduleDraftSave();
    });

    const presetLabel = form.createEl("label", { text: "Polymerase " });
    const preset = presetLabel.createEl("select");
    for (const [value, text] of Object.entries(POLYMERASE_PRESETS)) preset.createEl("option", { value, text });
    preset.value = this.polymerase;
    preset.addEventListener("change", () => { this.polymerase = polymerasePreset(preset.value); this.scheduleDraftSave(); });

    const advanced = form.createEl("details", { cls: "molbio-primer-advanced" });
    advanced.createEl("summary", { text: "Advanced constraints", cls: "molbio-primer-section-header" });
    const limit = (label: string, key: keyof PrimerDesignConstraints, max: number, scale = 1) => {
      const row = advanced.createEl("label", { text: label + " " });
      const field = row.createEl("input", { type: "number", cls: "molbio-primer-input-sm", attr: { min: "0", max: String(max), step: key === "maxTmDifference" ? "0.1" : "1" } });
      field.value = this.constraints[key] == null ? "" : String(this.constraints[key] * scale);
      field.addEventListener("input", () => {
        if (field.value === "") delete this.constraints[key];
        else this.constraints[key] = field.valueAsNumber / scale;
        this.refreshDesignBtnEnabled();
        this.scheduleDraftSave();
      });
      return field;
    };
    const minGc = limit("Min GC %", "minGc", 100, 100), maxGc = limit("Max GC %", "maxGc", 100, 100);
    const clamp = limit("Min G/C in last 5 nt", "minGcClamp", 5);
    const delta = limit("Max ΔTm (°C)", "maxTmDifference", 50);
    this.validateLimits = () => {
      let message = "";
      const check = (field: HTMLInputElement, invalid: boolean, issue: string) => {
        field.setAttribute("aria-invalid", String(invalid));
        if (invalid && !message) message = issue;
      };
      for (const [low, high, active] of [[plMin, plMax, true], [psMin, psMax, this.designMode === "pair"], [minGc, maxGc, true]] as const) {
        for (const field of [low, high]) {
          const optional = low === minGc;
          const invalid = (!field.value && !optional) || field.validity.badInput || field.validity.rangeOverflow || field.validity.rangeUnderflow ||
            (low.value && high.value && low.valueAsNumber > high.valueAsNumber);
          check(field, active && !!invalid, `Check ${field.getAttribute("aria-label") ?? "GC limits"}: enter a valid minimum and maximum.`);
        }
      }
      for (const field of [clamp, delta]) check(field, !field.validity.valid, "Check the advanced constraint values.");
      return message;
    };
    for (const field of [plMin, plMax, psMin, psMax]) field.addEventListener("input", () => this.refreshDesignBtnEnabled());

    // ── 5′ tails (optional, primer pairs) ──────────────────────────────
    // Bases written ahead of each designed primer (a restriction site, a
    // clamp, an overlap). They never enter annealing Tm.
    const tails = form.createEl("details", { cls: "molbio-primer-tails" });
    this.tailsEl = tails;
    if (this.designMode === "single") tails.hide();
    tails.createEl("summary", { text: "5′ tails", cls: "molbio-primer-section-header" });
    this.tailInputs = ["Forward", "Reverse"].map((direction, index) => {
      const row = tails.createDiv({ cls: "molbio-primer-numeric-row" });
      row.createSpan({ text: direction });
      const input = row.createEl("input", { attr: { type: "text", "aria-label": `${direction} 5′ tail`, placeholder: "Bases, 5′→3′" } });
      input.value = this.draftTails[index];
      input.addEventListener("input", () => this.scheduleDraftSave());
      return input;
    });
    const builder = tails.createEl("fieldset");
    builder.createEl("legend", { text: "5′ tail builder" });
    const side = builder.createEl("select", { attr: { "aria-label": "Primer to receive tail" } });
    ["Forward", "Reverse"].forEach((text, i) => side.createEl("option", { value: String(i), text }));
    const kind = builder.createEl("select", { attr: { "aria-label": "Tail type" } });
    for (const text of ["Restriction site", "Gateway attB1", "Gateway attB2", "Golden Gate overhang"]) kind.createEl("option", { text, value: text });
    const settings = getMolBioPlugin<{ settings?: { customRestrictionEnzymes?: unknown[] } }>((this.app as any).plugins?.plugins)?.settings;
    const catalog = mergeRestrictionEnzymes(ALL_ENZYMES, sanitizeCustomRestrictionEnzymes(settings?.customRestrictionEnzymes));
    const enzyme = builder.createEl("select", { attr: { "aria-label": "Restriction site for tail" } });
    for (const e of catalog.filter(e => !/[^ACGT]/i.test(e.recognition))) enzyme.createEl("option", { value: e.name, text: `${e.name} · ${e.recognition}` });
    const cutter = builder.createEl("select", { attr: { "aria-label": "Golden Gate enzyme" } });
    const cutters = catalog.filter(e => ["BsaI", "BsmBI", "BbsI", "SapI"].includes(e.name));
    for (const e of cutters) cutter.createEl("option", { value: e.name, text: e.name });
    cutter.value = "BsaI";
    const selectedCutter = () => cutters.find(e => e.name === cutter.value)!;
    const overhang = builder.createEl("input", { type: "text", attr: { "aria-label": "Golden Gate fusion overhang (top strand)" } });
    const error = builder.createDiv({ cls: "molbio-primer-error", attr: { role: "status" } });
    const clearError = () => { overhang.removeAttribute("aria-invalid"); error.empty(); };
    const sync = () => {
      enzyme.hidden = kind.value !== "Restriction site";
      cutter.hidden = overhang.hidden = kind.value !== "Golden Gate overhang";
      overhang.placeholder = `${selectedCutter().typeIIs!.overhangLength} bases`;
      clearError();
    };
    cutter.addEventListener("change", sync);
    overhang.addEventListener("input", clearError);
    sync();
    kind.addEventListener("change", sync);
    builder.createEl("button", { text: "Set tail", attr: { type: "button" } }).addEventListener("click", () => {
      const reverse = side.value === "1";
      const site = catalog.find(e => e.name === enzyme.value);
      let tail: string;
      if (kind.value === "Restriction site" && site) {
        tail = "ATAT" + site.recognition;
      } else if (kind.value === "Golden Gate overhang") {
        const fusion = overhang.value.trim().toUpperCase();
        const site = selectedCutter();
        const { overhangLength, cutOffset } = site.typeIIs!;
        if (fusion.length !== overhangLength || /[^ACGT]/.test(fusion)) {
          overhang.setAttribute("aria-invalid", "true");
          error.setText(`Enter ${overhangLength} bases (A, C, G, or T) for ${site.name}.`);
          overhang.focus();
          return;
        }
        clearError();
        tail = restrictionSiteTail(site.recognition, "ATAT", "A".repeat(cutOffset) + (reverse ? reverseComplement(fusion) : fusion));
      } else {
        const site = GATEWAY_SITES[kind.value === "Gateway attB1" ? "attB1" : "attB2"];
        tail = "GGGG" + (reverse ? reverseComplement(site) : site);
      }
      this.tailInputs[reverse ? 1 : 0].value = tail;
      this.scheduleDraftSave();
    });
    // Restored tails show, so a re-run never adds bases the form hides.
    if (this.draftTails.some((tail) => tail !== "")) tails.open = true;

    // ── Design button ──────────────────────────────────────────────────
    const designRow = this.renderDesignFooter(parent);
    this.designBtn = createActionButton(designRow, {
      text: "Design primers",
      cta: true,
      cls: "molbio-primer-design-btn",
      onClick: () => {
        void this.runDesign();
      },
    });
    const designHintId = `molbio-primer-design-hint-${Math.random().toString(36).slice(2, 8)}`;
    this.designHintEl = designRow.createDiv({
      cls: "molbio-primer-design-hint molbio-footer-reason",
      attr: { id: designHintId },
    });
    designRow.insertBefore(this.designHintEl, this.designBtn);
    this.designHintEl.hide();
    this.designBtn.setAttribute("aria-describedby", designHintId);

    this.refreshDesignBtnEnabled();
    // Feedback follows all controls, so a notice appearing or clearing on a
    // rerun cannot move the Design primers button (including endpoint mode).
    // It sits outside the folding parameters, so an adjustment notice stays
    // visible beside the results.
    this.rangeErrorEl = parent.createDiv({
      cls: "molbio-primer-error",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });
  }

  /** One line naming the parameters a run used. */
  private parameterSummary(): string {
    const feature = this.targetMode === "feature" ? this.plasmid.features[this.selectedFeatureIndex] : undefined;
    return `Parameters: ${this.designMode === "pair" ? "Primer pair" : "Single primer"} · ${feature
      ? `${feature.name} (${formatBpRange(feature.start, feature.end)})` : formatBpRange(this.customStart, this.customEnd)}`
      + ` · Tm ${this.targetTm} ± ${this.tmTolerance}\u00a0°C · primers ${this.minPrimerLen}–${this.maxPrimerLen} nt`;
  }

  /** Each primer's 5′ tail; null, with the reason shown, when one holds a letter that is not an IUPAC base. */
  private readTails(): [string, string] | null {
    const [forward = "", reverse = ""] = (this.tailInputs ?? []).map((input) => input.value.toUpperCase().replace(/\s+/g, ""));
    const bad = /[^ACGTRYSWKMBDHVN]/.test(forward) ? "Forward" : /[^ACGTRYSWKMBDHVN]/.test(reverse) ? "Reverse" : "";
    if (bad) this.showRangeError(`${bad} 5′ tail: use IUPAC DNA bases.`);
    return bad ? null : [forward, reverse];
  }

  /** Fold the parameters to their summary so the first result is in view. */
  private collapseParameters(): void {
    const params = this.paramsEl;
    const summary = this.paramsSummaryEl;
    if (!params || !summary) return;
    // Design primers is disabled while it runs, which drops its focus to the
    // page; either way focus belongs on the summary, not on hidden controls.
    const doc = params.ownerDocument;
    const active = doc.activeElement;
    const hadFocus = !active || active === doc.body || params.contains(active) || active === this.designBtn;
    // The line may wrap, but only between its parts, never inside "18–27 nt" or a feature's name.
    summary.replaceChildren();
    this.parameterSummary().split(" · ").forEach((part, index) => {
      if (index > 0) summary.append(" · ");
      summary.createSpan({ cls: "molbio-primer-params-part", text: part });
    });
    params.open = false;
    if (this.contentEl) this.contentEl.scrollTop = 0;
    if (hadFocus) summary.focus({ preventScroll: true });
  }

  private refreshDesignBtnEnabled(): void {
    if (!this.designBtn) return;
    const issue = this.validateLimits?.();
    if (issue && this.designHintEl) {
      this.designHintEl.setText(issue);
      this.designHintEl.style.removeProperty("display");
      this.designBtn.disabled = true;
      return;
    }
    if (this.targetMode === "feature" && !this.isTargetFeature(this.selectedFeatureIndex)) {
      this.designBtn.setAttribute("disabled", "true");
      if (this.designHintEl) {
        this.designHintEl.setText(
          "Select a feature or switch to Custom range to design primers.",
        );
        this.designHintEl.style.removeProperty("display");
      }
    } else {
      this.designBtn.removeAttribute("disabled");
      if (this.designHintEl) {
        this.designHintEl.setText("");
        this.designHintEl.hide();
      }
    }
  }

  private isTargetFeature(index: number): boolean {
    const feature = this.plasmid.features[index];
    return !!feature && !isWholeRecordSourceFeature(feature, this.plasmid.length, this.plasmid.topology);
  }

  /** Keep original YAML indices so existing drafts still refer to the same feature. */
  private normalizeFeatureTarget(): void {
    if (!this.isTargetFeature(this.selectedFeatureIndex)) {
      this.selectedFeatureIndex = this.plasmid.features.findIndex((_, index) => this.isTargetFeature(index));
    }
    if (this.selectedFeatureIndex < 0) this.targetMode = "range";
  }

  private buildFeatureSelect(parent: HTMLElement): void {
    const featureLabelId = `molbio-primer-feature-label-${Math.random().toString(36).slice(2, 8)}`;
    parent.createSpan({ text: "Feature", attr: { id: featureLabelId } });
    const sel = parent.createEl("select", {
      cls: "molbio-primer-feature-select",
      attr: { "aria-labelledby": featureLabelId, "aria-label": "Feature" },
    });

    if (!this.plasmid.features.some((_, index) => this.isTargetFeature(index))) {
      sel.createEl("option", { text: "(no features)", value: "-1" });
    } else {
      for (let i = 0; i < this.plasmid.features.length; i++) {
        if (!this.isTargetFeature(i)) continue;
        const f = this.plasmid.features[i];
        const rangeText = `${f.start}..${f.end}`;
        sel.createEl("option", {
          text: `${f.name} · ${f.type} (${rangeText})`,
          value: String(i),
        });
      }
    }

    sel.value = String(this.selectedFeatureIndex);
    sel.addEventListener("change", () => {
      this.selectedFeatureIndex = parseInt(sel.value, 10);
      this.refreshDesignBtnEnabled();
      this.scheduleDraftSave();
    });
  }

  private buildRangeInputs(parent: HTMLElement): void {
    const startId = `molbio-primer-range-start-${Math.random().toString(36).slice(2, 8)}`;
    const endId = `molbio-primer-range-end-${Math.random().toString(36).slice(2, 8)}`;
    parent.createEl("label", {
      text: "Start (1-based)",
      attr: { for: startId },
    });
    const startInput = parent.createEl("input", {
      cls: "molbio-primer-range-start",
      attr: { id: startId, type: "number", min: "1", step: "1" },
    });
    startInput.value = String(this.customStart);
    startInput.addEventListener("change", () => {
      this.customStart = parseInt(startInput.value, 10) || 0;
      this.scheduleDraftSave();
    });

    parent.createEl("label", {
      text: "End",
      attr: { for: endId },
    });
    const endInput = parent.createEl("input", {
      cls: "molbio-primer-input-sm",
      attr: { id: endId, type: "number", min: "1", step: "1" },
    });
    endInput.value = String(this.customEnd);
    endInput.addEventListener("change", () => {
      this.customEnd = parseInt(endInput.value, 10) || 0;
      this.scheduleDraftSave();
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Design runner
  // ──────────────────────────────────────────────────────────────────────────

  private async runDesign(): Promise<void> {
    if (this.designBtn?.getAttribute("aria-busy") === "true") return;
    this.clearRangeMessage();
    this.resultsEl.empty();
    this.resetCandidates();

    let targetStart: number;
    let targetEnd: number;

    if (this.targetMode === "feature") {
      const feat = this.plasmid.features[this.selectedFeatureIndex];
      if (!feat) {
        this.showRangeError("No feature selected.");
        return;
      }
      targetStart = feat.start;
      targetEnd = feat.end;
    } else {
      targetStart = this.customStart;
      targetEnd = this.customEnd;
    }

    const seqLen = this.plasmid.sequence?.length ?? 0;
    if (targetStart < 1 || targetEnd < 1 || targetStart > seqLen || targetEnd > seqLen || (this.plasmid.topology !== "circular" && targetStart >= targetEnd)) {
      this.showRangeError(
        `Choose a range within 1..${seqLen}${this.plasmid.topology === "circular" ? "" : " with start < end"}.`,
      );
      return;
    }

    const targetLen = (targetEnd - targetStart + seqLen) % seqLen + 1;
    if (targetLen < 5) {
      this.showRangeError("Target region is too small (< 5 bp). Please choose a larger region.");
      return;
    }

    // Pair-mode feasibility check + auto-clamp BEFORE the
    // algorithm runs. The pair designer requires `minPrimerLen` bp of
    // upstream sequence before the forward primer's 3' end AND
    // `minPrimerLen` bp of downstream sequence after the reverse primer's
    // 5' end. When the user picks a target hugging either edge of
    // the template (e.g. target=1 on a linear plasmid view), the
    // algorithm silently returns `[]`, and the generic
    // "increase Tm tolerance" empty-state would be useless advice
    // for a pure geometric problem.
    //
    // So:
    //   1. Auto-clamp the target to give each primer side `minPrimerLen`
    //      bp of room, and show one persistent inline adjustment notice so
    //      the user understands WHAT changed and WHY without duplicate toast
    //      chrome covering the result surface.
    //   2. Surface a specific Notice + showRangeError when the template
    //      is too short to fit two primers + a 1 bp target, OR when the
    //      target itself is too close to both edges to be clamped.
    //
    // Skipped in single-primer (sequencing) mode: single-primer search
    // returns the best-available primer per direction even if the other
    // side has no room, so the geometric trap is pair-mode-specific.
    const endpointMode = this.designMode === "pair" && (
      this.primersAtRegionEnds
      || (this.plasmid.topology === "linear" && (targetStart === 1 || targetEnd === seqLen))
    );
    if (endpointMode && targetLen < this.minPrimerLen) {
      this.showRangeError(`Choose a region of at least ${this.minPrimerLen} bp for primers at its ends.`);
      return;
    }
    if (endpointMode && !this.primersAtRegionEnds) this.showRangeNotice("The target reaches a linear template end. Primers bind at the target endpoints.");
    let effectiveStart = targetStart;
    let effectiveEnd = targetEnd;
    if (this.designMode === "pair" && !endpointMode && this.plasmid.topology !== "circular") {
      const feasibility = analyzePrimerPairFeasibility(
        targetStart,
        targetEnd,
        seqLen,
        this.minPrimerLen,
      );
      if (!feasibility.feasible && feasibility.errorMessage) {
        this.showRangeError(feasibility.errorMessage);
        notify.warn(feasibility.errorMessage);
        return;
      }
      effectiveStart = feasibility.clampedStart;
      effectiveEnd = feasibility.clampedEnd;
      if (feasibility.notice) {
        // The adjustment is recoverable and already visible beside the
        // affected controls. Keep it inline (warning tone), reserving global
        // toasts for blocking errors that otherwise stop the workflow.
        this.showRangeNotice(feasibility.notice);
      }
    }

    const tails = this.designMode === "pair" ? this.readTails() : NO_TAILS;
    if (!tails) return;
    this.runTails = tails;
    this.runTargetName = null;
    this.runTargetName = this.primerTargetName();

    const generation = ++this.designGeneration;
    this.activeDesignController?.abort();
    const controller = new AbortController();
    this.activeDesignController = controller;

    // Disable the design button and show a status spinner, yielding one frame
    // so the browser paints the spinner before the primer search begins.
    const originalDesignLabel = this.designBtn.textContent ?? "Design primers";
    this.designBtn.disabled = true;
    this.designBtn.setAttribute("aria-busy", "true");
    this.designBtn.setText("Designing…");
    const spinnerEl = this.resultsEl.createDiv({
      cls: "molbio-primer-hint molbio-spinner",
      text: "Searching primer space…",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    try {
      // The dialog closed or a newer design run started during that frame:
      // discard this run so it never paints over stale or torn-down state.
      if (this.closed || generation !== this.designGeneration || controller.signal.aborted) return;
      const sourceRevision = this.sourceFile
        ? captureResultSourceRevision(this.sourceFile.path, this.plasmid)
        : undefined;
      if (this.designMode === "single") {
        const singleOpts = {
          ...this.constraints,
          targetTm: this.targetTm,
          topology: this.plasmid.topology,
          tmTolerance: this.tmTolerance,
          lengthRange: [this.minPrimerLen, this.maxPrimerLen] as [number, number],
          flankingWindow: 80,
        };
        const result = await getBioComputeWorkerClient().designSinglePrimers(
          this.plasmid.sequence!,
          targetStart,
          targetEnd,
          singleOpts,
          controller.signal,
          () => designSinglePrimers(this.plasmid.sequence!, targetStart, targetEnd, singleOpts),
        );
        if (this.closed || generation !== this.designGeneration || controller.signal.aborted) return;
        spinnerEl.remove();
        this.renderSingleResults(result.forward, result.reverse);
        this.logPrimerDesignReview("single", targetStart, targetEnd, [
          result.forward,
          result.reverse,
        ].filter((primer): primer is PrimerCandidate => primer !== null).length, sourceRevision);
        return;
      }

      if (endpointMode) {
        const pair = designPcrEndpointPrimers(this.plasmid.sequence!, targetStart, targetEnd, {
          targetTm: this.targetTm,
          topology: this.plasmid.topology,
          tmTolerance: this.tmTolerance,
          lengthRange: [this.minPrimerLen, this.maxPrimerLen],
          forwardTail: tails[0],
          reverseTail: tails[1],
        });
        const acceptable = meetsPrimerConstraints(pair.forward.quality, this.constraints) && meetsPrimerConstraints(pair.reverse.quality, this.constraints)
          && pair.tmDifference <= (this.constraints?.maxTmDifference ?? Infinity);
        const pairs = acceptable ? [pair] : [];
        spinnerEl.remove();
        this.renderResults(pairs, true);
        this.logPrimerDesignReview("pair", targetStart, targetEnd, pairs.length);
        return;
      }

      const opts: PrimerPairOptions = {
        ...this.constraints,
        topology: this.plasmid.topology,
        minProductSize: this.minProduct,
        maxProductSize: this.maxProduct,
        targetTm: this.targetTm,
        tmTolerance: this.tmTolerance,
        lengthRange: [this.minPrimerLen, this.maxPrimerLen],
        flankingWindow: 40,
        maxCandidates: 10,
        forwardTail: tails[0],
        reverseTail: tails[1],
      };

      const pairs = await getBioComputeWorkerClient().designPrimerPairs(
        this.plasmid.sequence!,
        effectiveStart,
        effectiveEnd,
        opts,
        controller.signal,
        () => designPrimerPairs(this.plasmid.sequence!, effectiveStart, effectiveEnd, opts),
      );
      if (this.closed || generation !== this.designGeneration || controller.signal.aborted) return;

      spinnerEl.remove();
      this.renderResults(pairs);
      this.logPrimerDesignReview("pair", effectiveStart, effectiveEnd, pairs.length, sourceRevision);
    } catch (err) {
      if (
        this.closed
        || generation !== this.designGeneration
        || controller.signal.aborted
        || (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      notify.error("Design primers", err);
      this.resultsEl.empty();
      const message = err instanceof Error ? err.message : String(err);
      this.resultsEl.createDiv({
        cls: "molbio-primer-error",
        text: `Primer design failed: ${message}`,
        attr: { role: "alert" },
      });
    } finally {
      spinnerEl.remove();
      if (this.activeDesignController === controller) {
        this.activeDesignController = null;
      }
      if (generation === this.designGeneration) {
        this.designBtn.removeAttribute("aria-busy");
        this.designBtn.setText(originalDesignLabel);
        this.refreshDesignBtnEnabled();
      }
    }
  }

  private logPrimerDesignReview(
    mode: "pair" | "single",
    start: number,
    end: number,
    resultCount: number,
    sourceRevision?: ResultSourceRevision,
  ): void {
    const file = this.sourceFile ?? this.app.workspace.getActiveFile();
    if (!file) return;
    const resultLabel = mode === "pair"
      ? `${resultCount} primer pair${resultCount === 1 ? "" : "s"}`
      : `${resultCount} sequencing primer${resultCount === 1 ? "" : "s"}`;
    void logActivity(
      this.app,
      file,
      "primer-design",
      `${this.plasmid.name} ${start}..${end} \u2192 ${resultLabel}`,
      "user",
      {
        operationId: "primer-design",
        sourceRevision,
        outputNotePath: file.path,
        resultStatus: resultCount > 0 ? "succeeded" : "warning",
      },
    );
  }

  private showRangeError(msg: string): void {
    this.rangeErrorEl.removeClass("is-notice");
    this.rangeErrorEl.setText(msg);
  }

  private showRangeNotice(msg: string): void {
    this.rangeErrorEl.addClass("is-notice");
    this.rangeErrorEl.setText(msg);
  }

  private clearRangeMessage(): void {
    this.rangeErrorEl.removeClass("is-notice");
    this.rangeErrorEl.setText("");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Candidate preview on the Workbench
  // ──────────────────────────────────────────────────────────────────────────

  private workbenchDock(): { alignment: "flex-start" | "flex-end"; gap: number; width: number } | null {
    const path = this.sourceFile?.path;
    const leaves = (this.app.workspace.getLeavesOfType?.("molbio-molecular-workbench") ?? [])
      .filter((leaf) => path && leaf.view.getState?.().file === path && leaf.view.containerEl.getClientRects().length);
    this.previewViews = leaves.map((leaf) => leaf.view as unknown as CandidatePreviewView);
    if (!leaves.length) return null;
    const doc = this.modalEl?.ownerDocument ?? document;
    const viewportWidth = doc.defaultView?.innerWidth ?? window.innerWidth;
    const gap = 12;
    let left = viewportWidth;
    let right = 0;
    for (const leaf of leaves) {
      const container = leaf.view.containerEl;
      if (container.ownerDocument !== doc) continue;
      const bounds = container.querySelector('[data-workbench-concurrent-view="map"]')?.getBoundingClientRect();
      if (!bounds?.width) continue;
      left = Math.min(left, bounds.left);
      right = Math.max(right, bounds.right);
    }
    if (right <= left) return null;
    const rightSpace = viewportWidth - right;
    const useLeft = left >= rightSpace;
    const width = Math.min(520, Math.floor(Math.max(left, rightSpace) - 2 * gap));
    return width >= 320 ? { alignment: useLeft ? "flex-start" : "flex-end", gap, width } : null;
  }

  /** Draw `sites` on those Workbench views, beside their saved primers; empty clears them. */
  private showCandidate(sites: readonly MapPrimerSite[]): void {
    const shown = this.shownCandidateSites ?? NO_CANDIDATE_SITES;
    if (this.closed || sites === shown || (sites.length === 0 && shown.length === 0)) return;
    this.shownCandidateSites = sites;
    for (const view of this.previewViews ?? []) view.previewPrimerCandidate?.(sites);
  }

  private resetCandidates(): void {
    this.candidateRows = [];
    this.candidateSites = [];
    this.selectedCandidate = -1;
    this.showCandidate(NO_CANDIDATE_SITES);
  }

  /** The selected pair stays drawn whenever no other pair is hovered. */
  private selectCandidate(index: number): void {
    if (this.closed) return;
    this.selectedCandidate = index;
    this.candidateRows.forEach((row, i) => {
      row.classList.toggle("is-selected", i === index);
      if (i === index) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    });
    this.showCandidate(this.candidateSites[index] ?? NO_CANDIDATE_SITES);
  }

  /** Saved primers draw as saved ones, so stop previewing what a save wrote. */
  private commitCandidate(index: number): void {
    this.candidateSites[index] = NO_CANDIDATE_SITES;
    if (index === this.selectedCandidate) this.showCandidate(NO_CANDIDATE_SITES);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Results renderer
  // ──────────────────────────────────────────────────────────────────────────

  private renderResults(pairs: PrimerPair[], endpointMode = false): void {
    const container = this.resultsEl;
    container.empty();
    this.resetCandidates();

    if (pairs.length === 0) {
      this.clearRangeMessage();
      const target = this.targetMode === "feature"
        ? this.plasmid.features[this.selectedFeatureIndex]
        : { start: this.customStart, end: this.customEnd };
      const length = this.plasmid.sequence?.length ?? this.plasmid.length;
      const minimumSpan = target ? (target.end - target.start + length) % length + 1 + 2 * this.minPrimerLen : 0;
      container.createDiv({
        cls: "molbio-primer-empty molbio-primer-result-summary",
        attr: { role: "status", "aria-live": "polite" },
        text: endpointMode ? "No endpoint pair meets the active constraints. Review GC, clamp, and ΔTm limits or adjust primer length and target Tm."
          : minimumSpan > this.maxProduct
          ? "The target plus flanking primers exceeds Product size; increase Max bp."
          : "No primer pair meets the product size and Tm constraints; widen Product size or Tm tolerance.",
      });
      if (!this.closed) this.resultsEl?.scrollIntoView?.({ block: "nearest" });
      return;
    }

    const hasTargetTmPair = pairs.some((pair) =>
      Math.abs(pair.forward.quality.tm - this.targetTm) <= this.tmTolerance
      && Math.abs(pair.reverse.quality.tm - this.targetTm) <= this.tmTolerance,
    );
    const closestOnly = !this.modulePairs && !hasTargetTmPair;
    const noneWithinLimits = !this.modulePairs && !pairs.some((pair) =>
      pair.forward.quality.withinLimits === true && pair.reverse.quality.withinLimits === true,
    );
    const pairLabel = `primer pair${pairs.length === 1 ? "" : "s"}`;
    container.createEl("h4", {
      text: noneWithinLimits
        ? `No pair meets every limit. Closest ${pairs.length}:`
        : closestOnly
        ? `${pairs.length} closest ${pairLabel}, none within ${this.targetTm} ± ${this.tmTolerance}\u00a0°C`
        : `${pairs.length} ${pairLabel} found`,
      cls: "molbio-primer-section-header molbio-primer-result-summary",
      attr: { role: "status", "aria-live": "polite" },
    });

    if (this.modulePairs || closestOnly) container.createDiv({
      cls: "molbio-modal-hint molbio-primer-ranking-rule",
      text: this.modulePairs
        ? "Ranked by Primer3 penalty, lowest first."
        : "Ranked by limits missed, then overall score.",
    });

    this.renderTmMethod(container);
    // The list may be a new element on each run (a draft restored later, a run
    // before the banner is answered): never keep watching the one it replaced.
    this.adviceObserver?.disconnect();
    this.adviceObserver = null;
    const hasAdvice = pairs.some((pair) => [pair.forward, pair.reverse].some((primer) => primer.quality.advisories?.length));
    container.classList.toggle("has-advisory-slot", hasAdvice);
    for (let i = 0; i < pairs.length; i++) {
      this.renderPairRow(container, pairs[i], i + 1);
    }
    if (hasAdvice) this.evenAdviceSlots(container);
    this.selectCandidate(0);
    // A module designed its own pairs with its own settings, so the form's
    // values would be a false summary: that form stays as it was.
    if (pairs !== this.modulePairs) this.collapseParameters();
    else if (!this.closed) this.resultsEl?.scrollIntoView?.({ block: "nearest" });
  }

  /**
   * Give every pair's advice slot the height of the tallest one as it is laid
   * out now, so the rows keep one height; the advice wraps at a narrow width,
   * so the height is measured, not counted, and measured again when the list's
   * width changes.
   */
  private evenAdviceSlots(container: HTMLElement): void {
    const fit = (): void => {
      container.style.removeProperty("--molbio-advisory-height");
      const tallest = Math.max(0, ...Array.from(container.querySelectorAll<HTMLElement>(".molbio-primer-advisory-slot")).map((slot) => slot.offsetHeight));
      container.style.setProperty("--molbio-advisory-height", `${tallest}px`);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = container.clientWidth;
    this.adviceObserver = new ResizeObserver(() => {
      if (container.clientWidth === width) return;
      width = container.clientWidth;
      fit();
    });
    this.adviceObserver.observe(container);
  }

  private renderPairRow(parent: HTMLElement, pair: PrimerPair, rank: number): void {
    const row = parent.createDiv({ cls: "molbio-primer-row" });
    // Hover or focus draws this pair on the Workbench; leaving returns to the
    // selected pair, and a click or focus selects it.
    // A 5′ tail joins the ordered oligo and the product, never annealing.
    const [forwardTail, reverseTail] = this.runTails ?? NO_TAILS;
    const index = rank - 1;
    (this.candidateRows ??= [])[index] = row;
    (this.candidateSites ??= [])[index] = [
      candidatePrimerSite(`Candidate ${rank} F`, { ...pair.forward, tm: pair.forward.quality.tm, tail: forwardTail }),
      candidatePrimerSite(`Candidate ${rank} R`, { ...pair.reverse, tm: pair.reverse.quality.tm, tail: reverseTail }),
    ];
    const forwardOligo = forwardTail + pair.forward.seq;
    const reverseOligo = reverseTail + pair.reverse.seq;
    row.addEventListener("mouseenter", () => this.showCandidate(this.candidateSites[index]));
    row.addEventListener("mouseleave", () => this.showCandidate(this.candidateSites[this.selectedCandidate] ?? NO_CANDIDATE_SITES));
    row.addEventListener("focusin", () => this.selectCandidate(index));
    row.addEventListener("click", () => this.selectCandidate(index));

    // Rank + score header
    const header = row.createDiv({ cls: "molbio-primer-row-header" });
    header.createSpan({
      cls: "molbio-primer-rank",
      text: `#${rank}`,
    });

    const scorePct = Math.round(pair.overallScore);
    if (pair.externalScoresMissing) {
      header.createSpan({ text: `Primer3 penalty: ${pair.penalty ?? "N/A"}`, cls: "molbio-primer-score-label" });
    } else if (pair.forward.quality.withinLimits === false || pair.reverse.quality.withinLimits === false) {
      header.createSpan({ text: "Outside limits", cls: "molbio-primer-score-label" });
    } else {
      const scoreBar = header.createDiv({ cls: "molbio-primer-score-bar-wrap" });
      scoreBar.createSpan({ text: "Score:", cls: "molbio-primer-score-label" });

      const scoreQuality = scorePct >= 70 ? "good" : scorePct >= 40 ? "fair" : "poor";
      const barBg = scoreBar.createDiv({
        cls: "molbio-primer-score-bar-track",
        attr: {
          role: "progressbar",
          "aria-valuenow": String(scorePct),
          "aria-valuemin": "0",
          "aria-valuemax": "100",
          "aria-valuetext": `${scorePct}% (${scoreQuality})`,
        },
      });
      const barFill = barBg.createDiv({ cls: "molbio-primer-score-bar-fill" });
      barFill.style.width = `${scorePct}%`;
      barFill.style.backgroundColor =
        scorePct >= 70
          ? "var(--molbio-primer-score-good)"
          : scorePct >= 40
            ? "var(--molbio-primer-score-warn)"
            : "var(--molbio-primer-score-poor)";

      scoreBar.createSpan({
        text: `${scorePct}%`,
        cls: "molbio-primer-score-value",
      });
    }

    header.createSpan({
      cls: "molbio-primer-product-size",
      text:
        `Product: ${(pair.productSize + forwardTail.length + reverseTail.length).toLocaleString()} bp` +
        `  ·  Template specificity: ${pair.externalScoresMissing ? "not checked" : `${Math.round(pair.specificityScore)}%`}`,
    });

    const warnings = primerPairRowWarnings(pair);
    if (warnings.length > 0) {
      header.createDiv({ cls: "molbio-primer-warnings", text: warnings.join(" · ") });
    }

    // Pair-risk badges
    if (!pair.externalScoresMissing && pair.specificityScore < 100) {
      const badge = header.createSpan({
        cls: "molbio-primer-warning-badge",
        attr: { role: "status" },
      });
      badge.createSpan({ text: "\u26a0", attr: { "aria-hidden": "true" } });
      badge.appendText(" Template off-targets");
    }

    // Cross-dimer badge on the pair row
    if (!pair.externalScoresMissing && pair.crossDimerDG < -6) {
      const badge = header.createSpan({
        cls: "molbio-primer-warning-badge",
        attr: { role: "status" },
      });
      badge.createSpan({ text: "\u26a0", attr: { "aria-hidden": "true" } });
      badge.appendText(" Cross-dimer");
    }

    // Cross-dimer ΔG detail row
    const cdDG = pair.externalScoresMissing ? null : pair.crossDimerDG;
    const cdCls =
      cdDG === null ? "molbio-primer-crossdimer" : cdDG < -9
        ? "molbio-primer-crossdimer molbio-primer-crossdimer-bad"
        : cdDG < -6
          ? "molbio-primer-crossdimer molbio-primer-crossdimer-warn"
          : "molbio-primer-crossdimer";
    if (!warnings.some((warning) => /cross-dimer/i.test(warning))) row.createDiv({
      cls: cdCls,
      text: cdDG === null ? "Cross-dimer: not checked" : `Cross-dimer \u0394G: ${cdDG.toFixed(1)} kcal/mol`,
    });

    // Forward primer
    this.renderPrimerLine(row, "Forward", pair.forward, false, false, forwardTail);

    // Reverse primer
    this.renderPrimerLine(row, "Reverse", pair.reverse, false, false, reverseTail);

    // One place for the pair's soft advice (GC, Tm, clamp), so no line moves
    // between the primers and the buttons; the list reserves it when any pair has some.
    const advice = row.createDiv({ cls: "molbio-primer-advisory-slot" });
    for (const [label, primer] of [["Forward", pair.forward], ["Reverse", pair.reverse]] as const) {
      if (primer.quality.advisories?.length) {
        advice.createDiv({ cls: "molbio-primer-advisory", text: `${label}: ${primer.quality.advisories.join(" · ")}` });
      }
    }

    // Tm difference note, unless a pair warning above already states it.
    if (pair.tmDifference > 0.5 && !pair.warnings.some((warning) => warning.startsWith("Annealing Tms differ"))) {
      row.createDiv({
        cls: "molbio-primer-tm-diff",
        text: `\u0394Tm = ${pair.tmDifference.toFixed(1)}\u00a0\u00b0C`,
      });
    }

    const actions = row.createDiv({ cls: "molbio-primer-row-actions" });

    // Save to map button
    const saveBtn = actions.createEl("button", {
      text: "Add to map",
      cls: "molbio-primer-copy-btn molbio-primer-save-btn",
      attr: { type: "button", "aria-label": `Add primer pair ${rank} to the plasmid map` },
    });
    saveBtn.addEventListener("click", () => {
      void withBusyButton(saveBtn, "Saving…", async () => {
        if (await this.savePairToMap(pair)) this.commitCandidate(index);
      });
    });

    const libraryDetails = actions.createEl("details", {
      cls: "molbio-primer-library-actions",
    });
    libraryDetails.createEl("summary", { text: "More" });
    const libraryPanel = libraryDetails.createDiv({
      cls: "molbio-primer-library-action-panel",
      attr: { role: "group", "aria-label": `More actions for primer pair ${rank}` },
    });

    // Keep the options inside the scrolling dialog, including the last pair.
    libraryDetails.addEventListener("toggle", () => {
      if (!libraryDetails.open) return;
      libraryPanel.style.removeProperty("max-height");
      const bounds = this.contentEl.getBoundingClientRect();
      const anchor = libraryDetails.getBoundingClientRect();
      const viewportHeight = this.contentEl.ownerDocument.defaultView?.innerHeight ?? bounds.bottom;
      const below = Math.max(0, Math.min(bounds.bottom, viewportHeight) - anchor.bottom - 6);
      const above = Math.max(0, anchor.top - Math.max(0, bounds.top) - 6);
      const opensAbove = libraryPanel.getBoundingClientRect().height > below && above > below;
      libraryDetails.classList.toggle("is-above", opensAbove);
      libraryPanel.style.maxHeight = `${opensAbove ? above : below}px`;
    });

    const sourceFor = (primer: PrimerCandidate): PrimerSaveSource => ({
      templateName: this.plasmid.name,
      ...(this.sourceFile ? { templatePath: this.sourceFile.path } : {}),
      bindingStart: primer.start,
      bindingEnd: primer.end,
      strand: primer.strand,
    });
    const clearSavedDraft = (): void => {
      this.clearDraftState();
      this.dismissRestoreBanner();
    };
    const savePairLibBtn = actions.createEl("button", {
      text: "Save to library",
      cls: "molbio-primer-copy-btn molbio-primer-save-lib-btn",
      attr: { type: "button", "aria-label": `Save primer pair ${rank} to library` },
    });
    savePairLibBtn.addEventListener("click", () => {
      const forward = this.libraryPrimer(pair.forward, forwardTail);
      const session = this.captureModalSession();
      new SaveToLibraryDialog(this.app, forward.sequence, forward.tm, forward.gc, "forward", () => {
        clearSavedDraft();
        this.commitCandidate(index);
      }, {
        suggestedName: this.primerName("fwd", pair.forward),
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
        templateRevision: this.templateRevision,
        source: sourceFor(pair.forward),
        ...forward.options,
        companion: {
          ...this.libraryPrimer(pair.reverse, reverseTail).companion,
          suggestedName: this.primerName("rev", pair.reverse),
          source: sourceFor(pair.reverse),
        },
      }).open();
    });

    actions.insertBefore(savePairLibBtn, libraryDetails);

    const saveFwdLibBtn = libraryPanel.createEl("button", {
      text: "Save forward only",
      cls: "molbio-primer-copy-btn molbio-primer-save-lib-btn",
      attr: { type: "button", "aria-label": `Save forward primer from pair ${rank} to library` },
    });
    saveFwdLibBtn.addEventListener("click", () => {
      const forward = this.libraryPrimer(pair.forward, forwardTail);
      const session = this.captureModalSession();
      new SaveToLibraryDialog(this.app, forward.sequence, forward.tm, forward.gc, "forward", clearSavedDraft, {
        suggestedName: this.primerName("fwd", pair.forward),
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
        templateRevision: this.templateRevision,
        source: sourceFor(pair.forward),
        ...forward.options,
      }).open();
    });

    const saveRevLibBtn = libraryPanel.createEl("button", {
      text: "Save reverse only",
      cls: "molbio-primer-copy-btn molbio-primer-save-lib-btn",
      attr: { type: "button", "aria-label": `Save reverse primer from pair ${rank} to library` },
    });
    saveRevLibBtn.addEventListener("click", () => {
      const reverse = this.libraryPrimer(pair.reverse, reverseTail);
      const session = this.captureModalSession();
      new SaveToLibraryDialog(this.app, reverse.sequence, reverse.tm, reverse.gc, "reverse", clearSavedDraft, {
        suggestedName: this.primerName("rev", pair.reverse),
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
        templateRevision: this.templateRevision,
        source: sourceFor(pair.reverse),
        ...reverse.options,
      }).open();
    });

    // In the menu: copy the pair as FASTA
    const copyFastaBtn = libraryPanel.createEl("button", {
      text: "Copy FASTA",
      cls: "molbio-primer-copy-btn molbio-primer-copy-fasta-btn",
      attr: { type: "button", "aria-label": `Copy primer pair ${rank} as FASTA` },
    });
    copyFastaBtn.addEventListener("click", () => {
      const fasta = [
        `>fwd_${pair.forward.start}_${pair.forward.end}`,
        forwardOligo,
        `>rev_${pair.reverse.start}_${pair.reverse.end}`,
        reverseOligo,
      ].join("\n");
      this.copyToClipboard(fasta, "Primer pair copied as FASTA");
    });

    // "PCR with this pair" handoff. Mirrors
    // the SDM modal's openPcrModal pattern — preloads
    // the fwd/rev sequences and suggests this modal's source plasmid as the
    // template, then closes this modal so the user lands in PcrModal without
    // a stacked-modal jumble.
    const pcrBtn = actions.createEl("button", {
      text: "Simulate PCR",
      cls: "molbio-primer-copy-btn molbio-primer-pcr-btn",
      attr: {
        type: "button",
        "aria-label": "Simulate PCR with this primer pair",
        "aria-description": "Open PCR with this primer pair",
      },
    });
    actions.insertBefore(pcrBtn, libraryDetails);
    const cycling = row.createDiv({ cls: "molbio-modal-hint", text: pcrCyclingEstimate(this.polymerase, pair.forward.quality.tm, pair.reverse.quality.tm,
      pair.forward.seq.length, pair.reverse.seq.length, pair.productSize + forwardTail.length + reverseTail.length) });
    // The cycling estimate is a fact about the pair: it reads with the other facts, before the actions.
    row.insertBefore(cycling, actions);
    pcrBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      this.openPcrWithPair(pair);
    });
  }

  // Open PCR modal pre-filled with the selected primer pair and the active
  // plasmid as the suggested template. Clears the draft so the user doesn't
  // see a recovery banner for a workflow they're moving past.
  private openPcrWithPair(pair: PrimerPair): void {
    this.clearDraftState();
    const pcrModal = new PcrModal(this.app, {
      polymerase: this.polymerase,
      preloadedPrimerPair: {
        fwd: (this.runTails ?? NO_TAILS)[0] + pair.forward.seq,
        rev: (this.runTails ?? NO_TAILS)[1] + pair.reverse.seq,
        targetName: this.primerTargetName(),
      },
      suggestedTemplate: this.sourceFile ?? undefined,
    });
    this.closeNow();
    pcrModal.open();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Single-primer results renderer (sequencing mode)
  // ──────────────────────────────────────────────────────────────────────────

  private renderSingleResults(
    fwd: PrimerCandidate | null,
    rev: PrimerCandidate | null,
  ): void {
    const container = this.resultsEl;
    container.empty();
    this.resetCandidates();

    if (!fwd && !rev) {
      container.createDiv({
        cls: "molbio-primer-empty molbio-modal-empty-state",
        // Point at controls the user can actually touch.
        // (The flanking window is fixed internally at 80 bp for sequencing
        // mode, so advising users to "extend" it would be confusing.) Tm
        // tolerance is a real numeric input next to the Tm slider.
        text:
          "No sequencing primers found \u2014 try increasing Tm tolerance, " +
          "shortening the primer length, or widening the target Tm.",
      });
      if (!this.closed) this.resultsEl?.scrollIntoView?.({ block: "nearest" });
      return;
    }

    container.createEl("h4", {
      text: "Sequencing primers",
      cls: "molbio-primer-section-header",
    });

    this.renderTmMethod(container);
    if (fwd) {
      this.renderSeqPrimerBlock(container, "Sequencing primer +", fwd, "forward");
    }
    if (rev) {
      this.renderSeqPrimerBlock(container, "Sequencing primer -", rev, "reverse");
    }
    this.collapseParameters();
  }

  private renderSeqPrimerBlock(
    parent: HTMLElement,
    label: string,
    p: PrimerCandidate,
    purpose: "forward" | "reverse",
  ): void {
    const block = parent.createDiv({ cls: "molbio-primer-row" });

    block.createEl("h5", { text: label, cls: "molbio-primer-seq-label" });
    this.renderPrimerLine(block, label, p);
    const add = block.createEl("button", { text: "Add to map", attr: { type: "button" } });
    add.addEventListener("click", () => void withBusyButton(add, "Saving…", async () => { await this.saveAnnotations([p]); }));

    const tm = parseFloat(p.quality.tm.toFixed(1));
    const gc = parseFloat((p.quality.gc * 100).toFixed(1));

    // Copy button is already in renderPrimerLine; add save-to-library here
    const saveLibBtn = block.createEl("button", {
      text: "Save to library",
      cls: "molbio-primer-copy-btn molbio-primer-save-lib-btn",
      attr: { type: "button" },
    });
    saveLibBtn.addEventListener("click", () => {
      const session = this.captureModalSession();
      // Single-primer save-to-library must clear the
      // draft slot. Without this, the recovery banner reappears on next
      // open even though the user has already committed the primer.
      new SaveToLibraryDialog(this.app, p.seq, tm, gc, purpose, () => {
        this.clearDraftState();
        this.dismissRestoreBanner();
      }, {
        suggestedName: this.primerName(purpose === "forward" ? "fwd" : "rev", p),
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
        templateRevision: this.templateRevision,
        source: {
          templateName: this.plasmid.name,
          ...(this.sourceFile ? { templatePath: this.sourceFile.path } : {}),
          bindingStart: p.start,
          bindingEnd: p.end,
          strand: p.strand,
        },
      }).open();
    });
  }

  private renderTmMethod(parent: HTMLElement): void {
    const tmNote = parent.createEl("details", { cls: "molbio-primer-tm-method" });
    tmNote.createEl("summary", { text: "Tm method" });
    tmNote.createEl("p", { text: PRIMER_TM_METHOD });
  }

  private renderPrimerLine(
    parent: HTMLElement,
    label: string,
    p: PrimerCandidate,
    showWarnings = true,
    showSpecificity = true,
    tail = "",
  ): void {
    const line = parent.createDiv({ cls: "molbio-primer-primer-line" });

    // Label badge
    line.createSpan({
      cls: `molbio-primer-strand-label molbio-primer-strand-label--${label.toLowerCase()}`,
      text: label,
    });

    // Sequence (monospace)
    // A 5′ tail reads in lower case ahead of the annealing bases.
    const code = line.createEl("code", { cls: "molbio-primer-seq" });
    if (tail) code.createSpan({ cls: "molbio-primer-tail", text: tail.toLowerCase() });
    code.appendText(p.seq);
    // Stats, led by where it binds: 1-based top-strand start..end and strand.
    const stats = line.createSpan({ cls: "molbio-primer-stats" });
    stats.createSpan({
      cls: "molbio-primer-coords",
      text: `${formatBpRange(p.start, p.end)} (${p.strand > 0 ? "+" : "\u2212"} strand)`,
    });
    const gcPct = (p.quality.gc * 100).toFixed(1);
    const tmStr = isNaN(p.quality.tm) ? "N/A" : `${p.quality.tm.toFixed(1)}\u00a0°C`;
    const fullTm = tail ? fullOligoStats(tail + p.seq).tm : undefined;
    stats.appendText((tail
      ? ` · ${tail.length + p.seq.length} nt, ${p.seq.length} annealing · Tm ${tmStr} annealing`
        + (fullTm === undefined ? "" : `, ${fullTm.toFixed(1)}\u00a0°C full`) + ` · GC ${gcPct}%`
      : ` · ${p.seq.length} nt · Tm ${tmStr} · GC ${gcPct}%`));
    // The GC clamp counts G and C among the last 5 bases at the 3′ end (primer.ts gcClamp): the hover label says so. The words stay
    // short: "G/C in last 5 nt" would wrap the Copy button onto its own line in the narrow dialog.
    if (!p.externalScoresMissing) {
      stats.createSpan({
        text: ` · GC clamp\u00a0${p.quality.gcClamp}`,
        attr: { "aria-label": "GC clamp: how many of the last 5 bases at the primer's 3\u2032 end are G or C" },
      });
    }
    stats.appendText((showSpecificity
        ? p.externalScoresMissing ? " · template specificity not checked"
          : ` · template specificity ${Math.round(p.specificity.score)}%`
        : ""));

    // Self-dimer badge
    if (p.quality.selfDimerDG <= PRIMER_DG_WARNING.selfDimer) {
      line.createSpan({
        cls: "molbio-primer-warning-badge",
        text: "\u26a0 Self-dimer",
      });
    }

    // Hairpin badge
    if (p.quality.hairpinDG <= PRIMER_DG_WARNING.hairpin) {
      line.createSpan({
        cls: "molbio-primer-warning-badge",
        text: "\u26a0 Hairpin",
      });
    }

    // Copy button
    const copyBtn = line.createEl("button", {
      text: "Copy",
      cls: "molbio-primer-copy-btn molbio-primer-copy-inline-btn",
      attr: { type: "button", "aria-label": `Copy ${label.toLowerCase()} primer` },
    });
    copyBtn.addEventListener("click", () => {
      this.copyToClipboard(tail + p.seq, `${label} primer copied`);
    });
    if (showWarnings && p.quality.advisories?.length) {
      parent.createDiv({ cls: "molbio-primer-advisory", text: `${label}: ${p.quality.advisories.join(" · ")}` });
    }
    // Keep full-width warning paragraphs outside the primer's flex row.
    if (showWarnings && p.quality.warnings.length > 0) {
      parent.createDiv({ cls: "molbio-primer-warnings", text: p.quality.warnings.join(" · ") });
    }
  }

  private primerTargetName(): string {
    const feature = this.targetMode === "feature" ? this.plasmid.features[this.selectedFeatureIndex] : undefined;
    return this.runTargetName ?? feature?.name ?? primerTargetForRange(this.plasmid, this.customStart, this.customEnd);
  }

  /** Named from the ordered oligo, so a restriction tail names its enzyme. */
  private primerName(direction: "fwd" | "rev", primer: PrimerCandidate): string {
    const oligo = (this.runTails ?? NO_TAILS)[direction === "fwd" ? 0 : 1] + primer.seq;
    return suggestedPcrPrimerName(this.primerTargetName(), oligo, direction === "fwd" ? "F" : "R");
  }

  /** What the library saves for a designed primer: the ordered oligo, with any tail and its annealing Tm. */
  private libraryPrimer(primer: PrimerCandidate, tail: string) {
    const annealingTm = parseFloat(primer.quality.tm.toFixed(1));
    const annealingGc = parseFloat((primer.quality.gc * 100).toFixed(1));
    const sequence = tail + primer.seq;
    const full = tail ? fullOligoStats(sequence) : { tm: annealingTm, gc: annealingGc };
    const options = tail ? { tail, annealingTm } : {};
    return { sequence, tm: full.tm, gc: full.gc, options, companion: { sequence, tm: full.tm, gc: full.gc, ...options } };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Save to map helper
  // ──────────────────────────────────────────────────────────────────────────

  /** True once both primer_bind features are written. */
  private async savePairToMap(pair: PrimerPair): Promise<boolean> {
    return this.saveAnnotations([pair.forward, pair.reverse]);
  }

  private async saveAnnotations(primers: readonly PrimerCandidate[]): Promise<boolean> {
    const file = this.sourceFile ?? this.app.workspace.getActiveFile();
    if (!file) {
      notify.warn("No active file — open the plasmid note first.");
      return false;
    }

    // Build YAML feature lines using the same format as http-bridge's
    // buildFeatureYamlLine (inline here to avoid coupling to that module).
    const buildLine = (
      name: string,
      start: number,
      end: number,
      strand: "+" | "-",
    ): string => {
      const strandStr = strand === "+" ? '"+"' : '"-"';
      const needsQuotes =
        /[:{},[\]#&*!|>'"%@`\n]/.test(name) ||
        name !== name.trim() ||
        name.length === 0;
      const safeName = needsQuotes ? JSON.stringify(name) : name;
      return `  - { name: ${safeName}, start: ${start}, end: ${end}, strand: ${strandStr}, type: primer_bind }`;
    };

    const lines = primers.map(p => buildLine(this.primerName(p.strand === 1 ? "fwd" : "rev", p), p.start, p.end, p.strand === 1 ? "+" : "-"));

    try {
      // Commit the pair in one vault transaction. A failure on the second
      // insert cannot leave a half-saved primer pair, and the button-level busy
      // lock prevents rapid double activation from duplicating both rows.
      await this.app.vault.process(file, (source) => {
        const block = extractFirstPlasmidBlock(source);
        const current = block ? parsePlasmidBlock(block) : null;
        if (!current?.ok || computeTemplateBasesRevision(current.plasmid) !== this.templateRevision) {
          throw new Error("The template changed; reopen primer design and redesign before saving.");
        }
        return lines.reduce((note, line) => insertFeatureLine(note, line), source);
      });
      notify.ok(primers.length === 2 ? "Added 2 primer annotations." : "Added 1 primer annotation.");
      // Successful save — the typed setup committed primers to the
      // plasmid map, so the recovery draft is no longer worth keeping.
      this.clearDraftState();
      this.dismissRestoreBanner();
      return true;
    } catch (err) {
      notify.error("Save", err);
      return false;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Clipboard helper
  // ──────────────────────────────────────────────────────────────────────────

  private copyToClipboard(text: string, successMsg: string): void {
    if (!navigator.clipboard?.writeText) {
      notify.copyFailed("no-api");
      return;
    }
    void copyStandaloneExport(this.app, text, this.sourceFile ? [this.sourceFile.path] : [])
      .then(() => notify.ok(successMsg))
      .catch(error => notify.error("Copy", error));
  }
}
