import { copyStandaloneExport } from "../standalone-export-privacy";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * codon-optimize-modal.ts — Codon optimization modal for the MolBio plugin.
 *
 * Opened by the "Codon-optimize a coding sequence" command. Allows the user to:
 *   1. Provide a CDS — either by selecting a plasmid + CDS/gene feature from
 *      the vault, or by pasting raw DNA directly.
 *   2. Choose the target expression organism.
 *   3. Configure avoidRare.
 *   4. Run the codon optimizer registry and view results:
 *        - Original vs. optimized CAI scores (visual bar)
 *        - Codons changed out of total
 *        - Per-codon comparison table (changed codons highlighted)
 *        - Protein sequence confirmation
 *   5. Copy the optimized sequence as plain DNA, as FASTA, or create a new
 *      plasmid note in the vault.
 *
 * Patterns follow ligation-modal.ts (vault scan) and orf-finder-modal.ts
 * (layout structure). Pure Obsidian DOM API — no framework, no innerHTML.
 */

import { App, TFile } from "obsidian";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { sha256HexFromString } from "../util/sha256";
import { translateAnnotatedCds } from "../plasmid/bio";
import { cleanPastedDna } from "../plasmid/pasted-dna";
import {
  codonResultForCandidate,
  codonOptimizationInput,
  checkedOptimizedFeatureBases,
  computePerCodonCai,
  listCodonOptimizationPresets,
  optimizeCodonCandidates,
  replaceCdsInSequence,
  type Organism,
  type CodonOptimizeResult,
  type CodonOptimizationBatchResult,
  type CodonOptimizationPresetId,
} from "../plasmid/codon-optimize";
import { listCodonUsageTables } from "../plasmid/codon-usage-tables";
import { buildWorkbenchPlasmidNote } from "../plasmid/workbench-note";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { logActivity } from "./activity-log";
import type { Plasmid, Feature } from "../plasmid/types";
import { MULTIPART_TRANSFORM_REFUSAL } from "../plasmid/multipart-guard";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { syncPlasmidMetadata } from "./dataview-sync";
import { generatedOutputFolder, generatedOutputName, outputIdentityName } from "../vault-names";
import { assertVaultPlasmidSourceCurrent, createGeneratedOutputFile } from "./cloning-workflow-safety";
import { withBusyButton } from "./modal-utils";
import { assertBridgeCodonOptimizeBudget } from "../bridge-analysis-limits";
import { attachFuzzySourcePicker, type FuzzySourcePicker } from "./fuzzy-source-picker";
import { getMolBioPlugin } from "../plugin-id";
import { createMolBioId } from "../plasmid/identity";
import { MolBioModal } from "./molbio-modal";
import { formatError, notify } from "../util/notify";
import { renderModalFooter } from "./modal-footer-actions";
import { showLoadingOverlay } from "./ui-utils";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";

/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Codon-optimize draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the Codon Optimize form persisted to localStorage on
 * every input change. Restored from the "Restore previous codon
 * optimize setup?" banner when the user re-opens the modal. Cleared on
 * a successful Create plasmid note action.
 */
interface CodonOptimizeFormDraftState {
  version: 1;
  inputMode: "vault" | "raw";
  selectedPlasmidPath: string;
  selectedFeatureIndex: number;
  rawDnaInput: string;
  organism: Organism;
  avoidRare: boolean;
  preset: CodonOptimizationPresetId;
  candidateCount: number;
  seed: string;
  /** Added after version 1 shipped; older drafts simply lack it. */
  avoidSites?: string[];
}

/**
 * Per-source draft key. The codon-optimize wizard can target many
 * distinct CDSs — three different vault features, three different raw
 * pastes — and a single shared slot would clobber the first draft as
 * soon as the user selected a second source.
 *
 * Vault mode: keyed by `<plasmidPath>:<featureIndex>` so each CDS gets
 * its own slot.
 *
 * Raw mode: a single shared `:raw` slot, because the raw text *is* the
 * input — there's no separate "which CDS" identity to scope by.
 */
function codonOptimizeDraftKey(
  inputMode: "vault" | "raw",
  selectedPlasmidPath: string,
  selectedFeatureIndex: number,
): string {
  if (inputMode === "raw") {
    return "molbio.draft.codon-optimize.:raw";
  }
  return `molbio.draft.codon-optimize.${selectedPlasmidPath || "__no_plasmid__"}:${selectedFeatureIndex}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Organism display names
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_CODON_USAGE_TABLE_ID: Organism = "ecoli-k12";

function normalizeModalOrganismId(organism: Organism): Organism {
  const value = String(organism ?? "").trim();
  if (value === "ecoli") return "ecoli-k12";
  if (value === "yeast") return "s288c-yeast";
  if (value === "fly") return "drosophila";
  return value || DEFAULT_CODON_USAGE_TABLE_ID;
}

/** Cloning enzymes worth keeping out of a CDS, in the order the chips show them. */
const AVOID_SITE_ENZYMES = [
  "EcoRI", "BamHI", "HindIII", "XhoI", "NdeI", "NcoI", "NotI", "XbaI", "SpeI", "PstI", "KpnI", "SacI",
  "BsaI", "BsmBI", "BbsI", "SapI",
];
const GOLDEN_GATE_ENZYMES = ["BsaI", "BsmBI", "BbsI", "SapI"];

/** The host chosen in Shared defaults, when it names a codon usage table that exists. */
function configuredCodonOrganism(app: App): Organism {
  const registry = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins;
  const settings = (getMolBioPlugin(registry) as { settings?: Record<string, unknown> } | undefined)?.settings;
  const id = normalizeModalOrganismId(String(settings?.defaultCodonOrganism ?? ""));
  return listCodonUsageTables().some((table) => table.id === id) ? id : DEFAULT_CODON_USAGE_TABLE_ID;
}

function organismDisplayName(organism: Organism): string {
  const id = normalizeModalOrganismId(organism);
  const table = listCodonUsageTables().find((candidate) => candidate.id === id);
  return table?.label ?? id;
}

function organismOptionDescription(table: ReturnType<typeof listCodonUsageTables>[number]): string {
  const parts = [
    table.organismName,
    table.taxId ? `taxon ${table.taxId}` : "",
    table.source,
    table.sourceVersion ?? "",
    `genetic code ${table.geneticCodeId}`,
    table.builtIn ? "built in" : "custom",
  ].filter(Boolean);
  return parts.join(" · ");
}

// ────────────────────────────────────────────────────────────────────────────
// CodonOptimizeModal
// ────────────────────────────────────────────────────────────────────────────

export class CodonOptimizeModal extends MolBioModal {
  private availablePlasmids: VaultPlasmid[] = [];

  // Form state
  private inputMode: "vault" | "raw" = "raw";
  private selectedPlasmidPath = "";
  private selectedFeatureIndex = -1;
  private rawDnaInput = "";
  private organism: Organism = DEFAULT_CODON_USAGE_TABLE_ID;
  private readonly defaultOrganism: Organism;
  private avoidSites = new Set<string>();
  private avoidChips: HTMLButtonElement[] = [];
  private plasmidPicker: FuzzySourcePicker | null = null;
  private launchPending: boolean;
  /** Name of the launching plasmid when it has a length but no bases, so the dialog can say so. */
  private lengthOnlyLaunchName: string | null = null;
  private avoidRare = true;
  private preset: CodonOptimizationPresetId = "synthesis-balanced";
  private candidateCount = 128;
  private seed = "";

  // Dynamic UI elements (set during buildForm)
  private vaultSection!: HTMLElement;
  private rawSection!: HTMLElement;
  private featureSelectEl!: HTMLSelectElement;
  private rawTextArea!: HTMLTextAreaElement;
  private plasmidSelectEl!: HTMLSelectElement;
  private resultsEl!: HTMLElement;
  private organismSelectEl!: HTMLSelectElement;
  private organismHelpEl: HTMLElement | null = null;
  private presetSelectEl!: HTMLSelectElement;
  private candidateInputEl!: HTMLInputElement;
  private seedInputEl!: HTMLInputElement;
  private avoidRareInputEl!: HTMLInputElement;
  private optimizerHelpEl: HTMLElement | null = null;

  // ── TransientFormDraft state ────────────────────────────────────────────
  // Mutable (not readonly) because we rebind the slot when mode /
  // plasmid / feature changes — each source target gets its own draft.
  private draftStorage!: FormDraftStorage<CodonOptimizeFormDraftState>;
  private draftWriter!: DebouncedDraftWriter<CodonOptimizeFormDraftState>;
  private restoreBannerEl: HTMLElement | null = null;
  private loadToken = 0;

  /**
   * `launch` opens the dialog on a plasmid's coding sequence: pass the note and,
   * optionally, the feature to select. Without it the dialog starts in paste mode.
   */
  constructor(app: App, private readonly launch: { file?: TFile | null; featureName?: string | null } = {}) {
    super(app, { title: "Codon optimization", size: "lg" });
    this.defaultOrganism = configuredCodonOrganism(app);
    this.organism = this.defaultOrganism;
    this.launchPending = !!launch.file;
    // Seed an initial slot using the constructor defaults (raw mode, no
    // selection) so onOpen() can call .load() before the user has
    // interacted with the form.
    this.bindDraftStorage();
  }

  /**
   * Rebind the draft storage to the key derived from the current
   * (mode, plasmidPath, featureIndex) tuple. Each source gets its own
   * slot so optimizing three different CDSs doesn't clobber the first
   * draft as soon as the user picks the second source. Safe to call
   * repeatedly — the new storage simply replaces the old one.
   */
  private bindDraftStorage(): void {
    // Preserve the last edit for the previous target before replacing the
    // writer reference. Otherwise its timer remains alive but can no longer
    // be flushed or cancelled by this modal.
    this.draftWriter?.flush();
    this.draftStorage = createFormDraft<CodonOptimizeFormDraftState>(this.app, {
      key: codonOptimizeDraftKey(
        this.inputMode,
        this.selectedPlasmidPath,
        this.selectedFeatureIndex,
      ),
      expectedVersion: 1,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Snapshot the current form values into a draft payload. */
  private getCurrentDraftState(): CodonOptimizeFormDraftState {
    return {
      version: 1,
      inputMode: this.inputMode,
      selectedPlasmidPath: this.selectedPlasmidPath,
      selectedFeatureIndex: this.selectedFeatureIndex,
      rawDnaInput: this.rawDnaInput,
      organism: this.organism,
      avoidRare: this.avoidRare,
      preset: this.preset,
      candidateCount: this.candidateCount,
      seed: this.seed,
      avoidSites: [...this.avoidSites],
    };
  }

  /** Push the current form snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.draftWriter(this.getCurrentDraftState());
  }

  private clearDraftState(): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter);
  }

  private markUserChangedForm(): void {
    // Keep the restore banner stable while the user edits. Removing it on the
    // first field change recenters the modal and makes selector changes feel
    // jumpy; explicit Restore/Discard still clears it.
    this.clearRenderedResultsAfterInputChange();
    this.scheduleDraftSave();
  }

  onOpen(): void {
    super.onOpen();
    const token = ++this.loadToken;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-codon-modal");
    // Reserve final UI height so the modal doesn't grow visibly
    // when the loading text (~92 px) is replaced by the full form (~549 px).
    contentEl.addClass("molbio-codon-modal-reserve");

    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue molbio-sr-only",
      text: "Rewrite a CDS using codons preferred by your expression host (E. coli, yeast, etc.) — same protein, faster expression.",
    });

    // Canonical 150ms-debounced loading overlay, consistent across every
    // vault-scan modal.
    const loader = showLoadingOverlay(contentEl, {
      text: "Scanning vault for plasmid notes\u2026",
    });

    void loadVaultPlasmids(this.app).then((plasmids) => {
      if (token !== this.loadToken || !contentEl.isConnected) return;
      this.availablePlasmids = plasmids;
      loader.hide();
      this.repaintLoadedContentWithoutReopening();
    }, (err) => {
      if (token !== this.loadToken || !contentEl.isConnected) return;
      // Surface vault-scan failure instead of leaving the
      // "Scanning…" message indefinitely on transient I/O errors.
      loader.hide();
      const errEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      errEl.createEl("h4", { text: "Could not load plasmids" });
      errEl.createEl("p", {
        text: `Vault scan failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    });
  }

  onClose(): void {
    this.draftWriter.flush();
    this.loadToken += 1;
    // Clear the reserved min-height so the contentEl is reset for next open.
    this.contentEl.removeClass("molbio-codon-modal-reserve");
    this.contentEl.empty();
    super.onClose();
  }

  private repaintLoadedContentWithoutReopening(): void {
    this.renderLoadedContent(this.contentEl);
  }

  private renderLoadedContent(contentEl: HTMLElement): void {
    contentEl.empty();
    contentEl.addClass("molbio-codon-modal");
    contentEl.addClass("molbio-codon-modal-reserve");
    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue molbio-sr-only",
      text: "Rewrite a CDS using codons preferred by your expression host (E. coli, yeast, etc.) — same protein, faster expression.",
    });
    this.applyLaunchSelection();
    this.renderLengthOnlyNotice(contentEl);
    this.bindDraftStorage();
    const meta = this.draftStorage.loadWithMeta();
    this.maybeRenderRestoreBanner(contentEl, meta);
    this.buildForm(contentEl);
    // Pre-run placeholder well; runOptimization()
    // removes molbio-results-well before rendering real output/errors.
    this.resultsEl = contentEl.createDiv({
      cls: "molbio-codon-results molbio-results-well",
      attr: {
        "aria-live": "polite",
        "aria-atomic": "false",
        tabindex: "-1",
      },
    });
    this.resultsEl.createEl("p", {
      cls: "molbio-results-well-cue",
      text: "Optimized candidates appear here after you run Optimize.",
    });
    const footer = contentEl.createDiv({ cls: "molbio-codon-footer" });
    renderModalFooter(footer, this, {
      actions: [{
        label: "Optimize",
        busyLabel: "Optimizing…",
        primary: true,
        onClick: async () => {
          // Yield so the busy label paints before the synchronous codon
          // optimization (200-800ms wall clock for typical CDS) blocks the
          // main thread.
          await new Promise((r) => setTimeout(r, 0));
          await this.runOptimization();
        },
      }],
      closeLabel: "Close",
    });
  }

  /** A plasmid with a length but no bases cannot be optimized: say so and offer the one step that fixes it. */
  private renderLengthOnlyNotice(parent: HTMLElement): void {
    const file = this.launch.file;
    if (!this.lengthOnlyLaunchName || !file) return;
    const notice = parent.createDiv({ cls: "molbio-modal-hint molbio-codon-no-sequence", attr: { role: "status" } });
    notice.createSpan({ text: `${this.lengthOnlyLaunchName} has no sequence yet. Paste a coding sequence, or add a sequence to the plasmid first. ` });
    const add = notice.createEl("button", { cls: "molbio-add-sequence-link", text: "Add sequence…", attr: { type: "button" } });
    add.addEventListener("click", () => this.openAddSequence(file, () => new CodonOptimizeModal(this.app, this.launch).open()));
  }

  /** First paint only: open on the launching plasmid's CDS (the named one, else the first). */
  private applyLaunchSelection(): void {
    if (!this.launchPending) return;
    this.launchPending = false;
    const vp = this.availablePlasmids.find((p) => p.path === this.launch.file?.path);
    if (vp && !vp.plasmid.sequence) this.lengthOnlyLaunchName = vp.name;
    if (!vp?.plasmid.sequence) return;
    const coding = vp.plasmid.features
      .map((feature, index) => ({ feature, index }))
      .filter(({ feature }) => feature.type === "CDS" || feature.type === "gene");
    const pick = coding.find(({ feature }) => feature.name === this.launch.featureName)
      ?? coding.find(({ feature }) => feature.type === "CDS")
      ?? coding[0];
    this.inputMode = "vault";
    this.selectedPlasmidPath = vp.path;
    this.selectedFeatureIndex = pick?.index ?? -1;
  }

  private clearRenderedResultsAfterInputChange(): void {
    // resultsEl always carries a placeholder
    // child (the pre-run well cue), so childElementCount cannot tell
    // "nothing to invalidate" apart from "already showing a placeholder".
    // Skip whenever the well is already showing (pristine pre-run cue OR a
    // previous "inputs changed" notice) and only overwrite real, rendered
    // optimization output.
    if (!this.resultsEl?.isConnected || this.resultsEl.hasClass("molbio-results-well")) return;
    this.resultsEl.empty();
    this.resultsEl.addClass("molbio-results-well");
    this.resultsEl.createEl("p", {
      cls: "molbio-batch-hint molbio-results-well-cue",
      text: "Inputs changed. Run Optimize again to refresh the result and export actions.",
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft restore-banner
  // ──────────────────────────────────────────────────────────────────────────

  /** Copy persisted draft values into the modal's form fields. */
  private applyDraftToFields(draft: CodonOptimizeFormDraftState): void {
    this.inputMode = draft.inputMode;
    this.selectedPlasmidPath = draft.selectedPlasmidPath;
    this.selectedFeatureIndex = draft.selectedFeatureIndex;
    this.rawDnaInput = draft.rawDnaInput;
    this.organism = normalizeModalOrganismId(draft.organism);
    this.avoidRare = draft.avoidRare;
    // A draft that names a preset this version does not list opens on the default.
    const known = listCodonOptimizationPresets().some((candidate) => candidate.id === draft.preset);
    this.preset = known ? draft.preset : "synthesis-balanced";
    this.candidateCount = known ? draft.candidateCount : this.candidateCount;
    this.seed = draft.seed;
    this.avoidSites = new Set(draft.avoidSites ?? []);
  }

  /** Render the restore banner if the draft carries non-default content. */
  private maybeRenderRestoreBanner(parent: HTMLElement, meta: FormDraftLoadResult<CodonOptimizeFormDraftState> | null): boolean {
    if (!meta) return false;
    const { state: draft, ageMs } = meta;
    // Only what differs from the form as it opened counts: a draft whose plasmid
    // and CDS are the ones this dialog opened on holds nothing worth restoring.
    const hasContent =
      draft.rawDnaInput.trim().length > 0
      || (draft.selectedPlasmidPath.length > 0
        && (draft.selectedPlasmidPath !== this.selectedPlasmidPath || draft.selectedFeatureIndex !== this.selectedFeatureIndex))
      || draft.seed.length > 0
      || normalizeModalOrganismId(draft.organism) !== this.defaultOrganism
      || (draft.avoidSites?.length ?? 0) > 0
      || draft.preset !== "synthesis-balanced"
      || draft.avoidRare !== this.avoidRare
      || draft.candidateCount !== this.candidateCount;
    if (!hasContent) {
      this.clearDraftState();
      return false;
    }

    this.dismissRestoreBanner();
    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous codon optimize setup",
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
      text: `Restore previous codon optimize setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const summary: string[] = [
      organismDisplayName(draft.organism),
      draft.inputMode === "vault" ? "vault feature" : `${draft.rawDnaInput.trim().length} bp pasted`,
    ];
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary.join(", ")}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous codon optimize setup actions",
      },
    });
    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply persisted values into the existing controls. A full modal
      // rebuild here makes the dialog visibly recenter after Restore.
      this.applyDraftToFields(draft);
      this.clearDraftState();
      this.syncFormControlsFromState();
      this.dismissRestoreBanner(true);
      this.clearRenderedResultsAfterInputChange();
      this.focusAfterDraftChoice();
    });
    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      // The form is already painted with defaults — just clear the slot
      // and remove the banner after the dismissal paint settles.
      this.clearDraftState();
      this.dismissRestoreBanner(true);
      this.focusAfterDraftChoice();
    });
    return true;
  }

  /** Restore and Discard remove the button that held focus: the first field takes it. */
  private focusAfterDraftChoice(): void {
    this.focusWorkflowTransition(this.contentEl, ["input[name='codon-mode']:checked"]);
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(deferCollapse = false): void {
    const banner = this.restoreBannerEl;
    if (!banner) return;
    this.restoreBannerEl = null;
    if (!deferCollapse || !banner.isConnected) {
      banner.remove();
      return;
    }
    banner.addClass("is-dismissing");
    banner.setAttribute("aria-hidden", "true");
    for (const button of Array.from(banner.querySelectorAll("button"))) {
      button.setAttribute("disabled", "true");
      button.setAttribute("tabindex", "-1");
    }
    window.setTimeout(() => banner.remove(), 180);
  }

  private syncFormControlsFromState(): void {
    if (this.rawTextArea) this.rawTextArea.value = this.rawDnaInput;
    if (this.plasmidSelectEl) {
      const hasPlasmid = this.availablePlasmids.some((vp) => vp.path === this.selectedPlasmidPath);
      this.plasmidSelectEl.value = hasPlasmid ? this.selectedPlasmidPath : "";
      this.plasmidPicker?.refresh();
      this.refreshFeatureDropdown();
      if (this.featureSelectEl && this.selectedFeatureIndex >= 0) {
        this.featureSelectEl.value = String(this.selectedFeatureIndex);
      }
    }
    if (this.organismSelectEl) {
      const normalized = normalizeModalOrganismId(this.organism);
      if (Array.from(this.organismSelectEl.options).some((option) => option.value === normalized)) {
        this.organismSelectEl.value = normalized;
      }
      this.organism = normalizeModalOrganismId(this.organismSelectEl.value);
      this.updateOrganismHelp();
    }
    if (this.presetSelectEl) this.presetSelectEl.value = this.preset;
    if (this.candidateInputEl) this.candidateInputEl.value = String(this.candidateCount);
    if (this.seedInputEl) this.seedInputEl.value = this.seed;
    if (this.avoidRareInputEl) this.avoidRareInputEl.checked = this.avoidRare;
    this.syncAvoidChips();
    if (this.optimizerHelpEl) this.optimizerHelpEl.setText(this.optimizerDescription(this.preset));
    this.rawSection.toggleClass("is-hidden", this.inputMode !== "raw");
    this.vaultSection.toggleClass("is-hidden", this.inputMode !== "vault");
    this.scheduleDraftSave();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Form
  // ──────────────────────────────────────────────────────────────────────────

  private buildForm(parent: HTMLElement): void {
    // ── Input mode toggle ──────────────────────────────────────────────────
    parent.createEl("h3", { text: "Input sequence", cls: "molbio-codon-section-title" });

    const modeRow = parent.createDiv({ cls: "molbio-codon-mode-row" });
    const modeRaw = modeRow.createEl("label", { cls: "molbio-codon-mode-label" });
    const radioRaw = modeRaw.createEl("input", { attr: { type: "radio", name: "codon-mode", value: "raw" } });
    radioRaw.checked = this.inputMode === "raw";
    modeRaw.appendText(" Paste DNA sequence");

    const modeVault = modeRow.createEl("label", { cls: "molbio-codon-mode-label" });
    const radioVault = modeVault.createEl("input", { attr: { type: "radio", name: "codon-mode", value: "vault" } });
    radioVault.checked = this.inputMode === "vault";
    modeVault.appendText(" Pick from vault plasmid");

    // ── Raw sequence input ─────────────────────────────────────────────────
    this.rawSection = parent.createDiv({ cls: "molbio-codon-raw-section" });
    this.rawSection.createEl("label", {
      cls: "molbio-codon-label",
      text: "DNA sequence (CDS, 5\u2032 to 3\u2032, must be divisible by 3)",
      attr: { for: "molbio-codon-raw-sequence" },
    });
    this.rawTextArea = this.rawSection.createEl("textarea", {
      cls: "molbio-codon-textarea",
      attr: {
        id: "molbio-codon-raw-sequence",
        rows: "4",
        placeholder: "ATGAAA…TAA",
        "aria-label": "DNA sequence to optimize",
      },
    });
    // Seed from persisted draft so the textarea paints with the recovery text.
    this.rawTextArea.value = this.rawDnaInput;
    this.rawTextArea.addEventListener("input", () => {
      this.rawDnaInput = this.rawTextArea.value;
      this.markUserChangedForm();
    });

    // ── Vault plasmid input ────────────────────────────────────────────────
    const vaultStartHidden = this.inputMode !== "vault";
    this.vaultSection = parent.createDiv({
      cls: vaultStartHidden ? "molbio-codon-vault-section is-hidden" : "molbio-codon-vault-section",
    });
    if (this.inputMode === "vault") {
      // Switch the raw section away as well when starting in vault mode.
      this.rawSection.addClass("is-hidden");
    }

    if (this.availablePlasmids.length === 0) {
      this.vaultSection.createEl("p", {
        cls: "molbio-batch-hint",
        text: "No plasmid notes found in vault.",
      });
    } else {
      // Plasmid dropdown
      const plasmidRow = this.vaultSection.createDiv({ cls: "molbio-codon-row" });
      plasmidRow.createEl("label", { cls: "molbio-codon-label", text: "Plasmid", attr: { for: "molbio-codon-plasmid-select" } });
      this.plasmidSelectEl = plasmidRow.createEl("select", {
        cls: "molbio-ligation-select",
        attr: { id: "molbio-codon-plasmid-select", "aria-label": "Plasmid" },
      });
      this.plasmidSelectEl.createEl("option", { text: "\u2014 Select plasmid \u2014", value: "" });
      for (const vp of this.availablePlasmids) {
        this.plasmidSelectEl.createEl("option", { text: vp.name, value: vp.path });
      }
      // Restore persisted selection when it still resolves to a known plasmid.
      if (
        this.selectedPlasmidPath
        && this.availablePlasmids.some((vp) => vp.path === this.selectedPlasmidPath)
      ) {
        this.plasmidSelectEl.value = this.selectedPlasmidPath;
      }
      // Search the vault's plasmid notes instead of scrolling a native list;
      // the select stays the value store for the code below.
      this.plasmidPicker = attachFuzzySourcePicker(this.app, this.plasmidSelectEl, {
        label: "Plasmid",
        emptyText: "Choose a plasmid note…",
      });

      // Feature dropdown (populated on plasmid selection)
      const featureRow = this.vaultSection.createDiv({ cls: "molbio-codon-row" });
      featureRow.createEl("label", { cls: "molbio-codon-label", text: "CDS feature", attr: { for: "molbio-codon-feature-select" } });
      this.featureSelectEl = featureRow.createEl("select", {
        cls: "molbio-ligation-select",
        attr: { id: "molbio-codon-feature-select", "aria-label": "CDS feature" },
      });
      this.featureSelectEl.createEl("option", { text: "\u2014 Select plasmid first \u2014", value: "" });
      // If a plasmid was already restored, populate the feature dropdown now
      // so the restored feature index can be selected.
      if (this.plasmidSelectEl.value) {
        this.refreshFeatureDropdown();
        if (this.selectedFeatureIndex >= 0) {
          this.featureSelectEl.value = String(this.selectedFeatureIndex);
        }
      }

      this.plasmidSelectEl.addEventListener("change", () => {
        this.selectedPlasmidPath = this.plasmidSelectEl.value;
        this.selectedFeatureIndex = -1;
        this.refreshFeatureDropdown();
        this.clearRenderedResultsAfterInputChange();
        // Rebind to the new (plasmid, feature) slot before saving so the
        // current state lands in the right slot, then offer a restore
        // banner for whatever draft exists under the new key.
        this.bindDraftStorage();
        this.dismissRestoreBanner();
        const restorePending = this.maybeRenderRestoreBanner(parent, this.draftStorage.loadWithMeta());
        if (!restorePending) this.scheduleDraftSave();
      });

      this.featureSelectEl.addEventListener("change", () => {
        this.selectedFeatureIndex = parseInt(this.featureSelectEl.value, 10);
        this.clearRenderedResultsAfterInputChange();
        this.bindDraftStorage();
        this.dismissRestoreBanner();
        const restorePending = this.maybeRenderRestoreBanner(parent, this.draftStorage.loadWithMeta());
        if (!restorePending) this.scheduleDraftSave();
      });
    }

    // ── Mode switch listeners ──────────────────────────────────────────────
    radioRaw.addEventListener("change", () => {
      if (!radioRaw.checked) return;
      this.inputMode = "raw";
      this.rawSection.removeClass("is-hidden");
      this.vaultSection.addClass("is-hidden");
      this.clearRenderedResultsAfterInputChange();
      this.bindDraftStorage();
      this.dismissRestoreBanner();
      const restorePending = this.maybeRenderRestoreBanner(parent, this.draftStorage.loadWithMeta());
      if (!restorePending) this.scheduleDraftSave();
    });
    radioVault.addEventListener("change", () => {
      if (!radioVault.checked) return;
      this.inputMode = "vault";
      this.rawSection.addClass("is-hidden");
      this.vaultSection.removeClass("is-hidden");
      this.clearRenderedResultsAfterInputChange();
      this.bindDraftStorage();
      this.dismissRestoreBanner();
      const restorePending = this.maybeRenderRestoreBanner(parent, this.draftStorage.loadWithMeta());
      if (!restorePending) this.scheduleDraftSave();
    });

    // ── Target organism ────────────────────────────────────────────────────
    parent.createEl("h3", { text: "Target organism", cls: "molbio-codon-section-title" });
    const orgRow = parent.createDiv({ cls: "molbio-codon-row" });
    orgRow.createEl("label", { cls: "molbio-codon-label", text: "Organism", attr: { for: "molbio-codon-organism-select" } });
    const orgSelect = orgRow.createEl("select", {
      cls: "molbio-ligation-select",
      attr: { id: "molbio-codon-organism-select", "aria-label": "Target organism" },
    });
    this.organismSelectEl = orgSelect;
    const codonUsageTables = listCodonUsageTables();
    const selectedOrganism = normalizeModalOrganismId(this.organism);
    let selectedOptionFound = false;
    for (const table of codonUsageTables) {
      const opt = orgSelect.createEl("option", { text: table.label, value: table.id });
      const detail = organismOptionDescription(table);
      opt.setAttribute("aria-description", detail);
      opt.setAttribute("data-full-text", detail);
      if (table.id === selectedOrganism) {
        opt.selected = true;
        selectedOptionFound = true;
      }
    }
    if (!selectedOptionFound && selectedOrganism) {
      orgSelect.createEl("option", {
        text: `${selectedOrganism} (custom)`,
        value: selectedOrganism,
        attr: {
          selected: "true",
          "aria-description": "Custom codon usage table registered by trusted plugin or agent code.",
          "data-full-text": "Custom codon usage table registered by trusted plugin or agent code.",
        },
      });
    }
    this.organism = selectedOrganism;
    this.organismHelpEl = parent.createEl("p", {
      cls: "molbio-codon-hint molbio-codon-organism-help",
      attr: { id: "molbio-codon-organism-help" },
    });
    orgSelect.setAttribute("aria-describedby", "molbio-codon-organism-help");
    this.updateOrganismHelp();
    orgSelect.addEventListener("change", () => {
      this.organism = normalizeModalOrganismId(orgSelect.value);
      this.updateOrganismHelp();
      this.markUserChangedForm();
    });

    // ── Options ────────────────────────────────────────────────────────────
    parent.createEl("h3", { text: "Options", cls: "molbio-codon-section-title" });
    const presetRow = parent.createDiv({ cls: "molbio-codon-row" });
    presetRow.createEl("label", { cls: "molbio-codon-label", text: "Optimizer", attr: { for: "molbio-codon-optimizer-select" } });
    const presetSelect = presetRow.createEl("select", {
      cls: "molbio-ligation-select",
      attr: { id: "molbio-codon-optimizer-select", "aria-label": "Codon optimizer" },
    });
    this.presetSelectEl = presetSelect;
    for (const preset of listCodonOptimizationPresets()) {
      const opt = presetSelect.createEl("option", { text: preset.label, value: preset.id });
      if (preset.description) {
        opt.setAttribute("aria-description", preset.description);
        opt.setAttribute("data-full-text", preset.description);
      }
      if (preset.id === this.preset) opt.selected = true;
    }
    this.optimizerHelpEl = parent.createEl("p", {
      cls: "molbio-codon-hint molbio-codon-optimizer-help",
      text: this.optimizerDescription(this.preset),
    });
    presetSelect.addEventListener("change", () => {
      this.preset = presetSelect.value;
      const selectedPreset = listCodonOptimizationPresets().find((candidate) => candidate.id === this.preset);
      if (selectedPreset) {
        this.candidateCount = selectedPreset.candidateCount;
        this.candidateInputEl.value = String(this.candidateCount);
      }
      if (this.optimizerHelpEl) this.optimizerHelpEl.setText(this.optimizerDescription(this.preset));
      this.markUserChangedForm();
    });

    // Candidates and Seed rarely need changing: tucked into a closed Advanced section.
    const advanced = parent.createEl("details", { cls: "molbio-codon-advanced" });
    advanced.createEl("summary", { text: "Advanced" });
    const candidateRow = advanced.createDiv({ cls: "molbio-codon-row" });
    candidateRow.createEl("label", { cls: "molbio-codon-label", text: "Candidates", attr: { for: "molbio-codon-candidate-count" } });
    const candidateInput = candidateRow.createEl("input", {
      cls: "molbio-codon-number-input",
      attr: { id: "molbio-codon-candidate-count", type: "number", min: "1", max: "512", step: "1", value: String(this.candidateCount), "aria-label": "Optimization candidate count" },
    });
    this.candidateInputEl = candidateInput;
    candidateInput.addEventListener("input", () => {
      const parsed = parseInt(candidateInput.value, 10);
      this.candidateCount = Number.isFinite(parsed) ? Math.max(1, Math.min(512, parsed)) : 64;
      this.markUserChangedForm();
    });

    candidateRow.createEl("label", { cls: "molbio-codon-label", text: "Seed", attr: { for: "molbio-codon-seed" } });
    const seedInput = candidateRow.createEl("input", {
      cls: "molbio-codon-seed-input",
      attr: { id: "molbio-codon-seed", type: "text", placeholder: "auto", "aria-label": "Codon optimization random seed" },
    });
    this.seedInputEl = seedInput;
    seedInput.value = this.seed;
    seedInput.addEventListener("input", () => {
      this.seed = seedInput.value.trim();
      this.markUserChangedForm();
    });

    const optRow = parent.createDiv({ cls: "molbio-codon-row" });
    const rareLabel = optRow.createEl("label", { cls: "molbio-codon-label" });
    const rareCheck = rareLabel.createEl("input", {
      attr: { type: "checkbox" },
    });
    this.avoidRareInputEl = rareCheck;
    rareCheck.checked = this.avoidRare;
    rareLabel.appendText(" Avoid rare codons (< 10% usage frequency)");
    rareCheck.addEventListener("change", () => {
      this.avoidRare = rareCheck.checked;
      this.markUserChangedForm();
    });

    // ── Restriction sites to keep out of the CDS ───────────────────────────
    const sitesRow = parent.createDiv({ cls: "molbio-codon-row" });
    sitesRow.createSpan({ cls: "molbio-codon-label", text: "Avoid restriction sites", attr: { id: "molbio-codon-avoid-label" } });
    const chips = sitesRow.createDiv({
      cls: "molbio-cloning-enzyme-chips",
      attr: { role: "group", "aria-labelledby": "molbio-codon-avoid-label" },
    });
    const addChip = (text: string, onToggle: () => void, name = ""): void => {
      const chip = chips.createEl("button", {
        text,
        cls: "molbio-cloning-enzyme-chip",
        attr: { type: "button", "aria-pressed": "false", ...(name ? { "data-enzyme": name } : {}) },
      });
      chip.addEventListener("click", () => {
        onToggle();
        this.syncAvoidChips();
        this.markUserChangedForm();
      });
      this.avoidChips.push(chip);
    };
    this.avoidChips = [];
    addChip("Golden Gate (BsaI, BsmBI, BbsI, SapI)", () => {
      const all = GOLDEN_GATE_ENZYMES.every((name) => this.avoidSites.has(name));
      for (const name of GOLDEN_GATE_ENZYMES) all ? this.avoidSites.delete(name) : this.avoidSites.add(name);
    });
    for (const name of AVOID_SITE_ENZYMES) {
      addChip(name, () => {
        if (!this.avoidSites.delete(name)) this.avoidSites.add(name);
      }, name);
    }
    this.syncAvoidChips();
  }

  /** Paint each enzyme chip, and the Golden Gate preset, from the chosen set. */
  private syncAvoidChips(): void {
    for (const chip of this.avoidChips) {
      const name = chip.getAttribute("data-enzyme");
      const on = name ? this.avoidSites.has(name) : GOLDEN_GATE_ENZYMES.every((enzyme) => this.avoidSites.has(enzyme));
      chip.setAttribute("aria-pressed", String(on));
      chip.toggleClass("is-selected", on);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Feature dropdown refresh
  // ──────────────────────────────────────────────────────────────────────────

  private refreshFeatureDropdown(): void {
    if (!this.featureSelectEl) return;
    this.featureSelectEl.empty();

    const vp = this.availablePlasmids.find((p) => p.path === this.selectedPlasmidPath);
    if (!vp) {
      this.featureSelectEl.createEl("option", { text: "\u2014 Select plasmid first \u2014", value: "" });
      return;
    }

    // Filter to CDS and gene features (the ones most likely to be coding sequences).
    const codingFeatures = vp.plasmid.features
      .map((f, i) => ({ feature: f, index: i }))
      .filter(({ feature }) => feature.type === "CDS" || feature.type === "gene");

    if (codingFeatures.length === 0) {
      this.featureSelectEl.createEl("option", {
        text: "No CDS/gene features found",
        value: "",
      });
      return;
    }

    this.featureSelectEl.createEl("option", { text: "\u2014 Select feature \u2014", value: "" });
    for (const { feature, index } of codingFeatures) {
      // A CDS that crosses the origin of a circular plasmid has start > end.
      const len = feature.end >= feature.start
        ? feature.end - feature.start + 1
        : (vp.plasmid.sequence?.length ?? vp.plasmid.length) - feature.start + 1 + feature.end;
      const strandStr = feature.strand === -1 ? " [rev]" : "";
      this.featureSelectEl.createEl("option", {
        text: `${feature.name} (${len} bp${strandStr})`,
        value: String(index),
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Run optimization
  // ──────────────────────────────────────────────────────────────────────────

  private async runOptimization(): Promise<void> {
    this.resultsEl.empty();
    // Every branch below renders real output or
    // an error (via renderResults/renderInlineError), so drop the pre-run
    // well look once and for all here.
    this.resultsEl.removeClass("molbio-results-well");

    let dnaSequence: string;
    let sourceLabel: string;
    let sourcePlasmid: Plasmid | null = null;
    let sourceFile: TFile | undefined;
    let sourceFeature: Feature | null = null;
    let input: ReturnType<typeof codonOptimizationInput> | undefined;

    if (this.inputMode === "vault") {
      const vp = this.availablePlasmids.find((p) => p.path === this.selectedPlasmidPath);
      if (!vp) {
        this.renderInlineError("Select a plasmid first.", this.plasmidPicker?.button ?? this.plasmidSelectEl ?? undefined);
        return;
      }
      const file = this.app.vault.getAbstractFileByPath(vp.path);
      if (!(file instanceof TFile) || file.path !== vp.path) {
        this.renderInlineError(`Source plasmid note is no longer at ${vp.path}. Reopen or choose a current plasmid.`);
        return;
      }
      if (this.selectedFeatureIndex < 0) {
        this.renderInlineError("Select a CDS feature.", this.featureSelectEl ?? undefined);
        return;
      }
      if (!vp.plasmid.sequence) {
        this.renderInlineError("Selected plasmid has no sequence attached.", this.plasmidPicker?.button ?? this.plasmidSelectEl ?? undefined);
        return;
      }
      const feature = vp.plasmid.features[this.selectedFeatureIndex];
      if (!feature) {
        this.renderInlineError("Invalid feature selection.", this.featureSelectEl ?? undefined);
        return;
      }
      try {
        input = codonOptimizationInput(vp.plasmid, feature);
      } catch (error) {
        this.renderInlineError(formatError(error), this.featureSelectEl ?? undefined);
        return;
      }
      dnaSequence = input.coding;
      sourceLabel = `${feature.name} from ${vp.name}`;
      sourcePlasmid = vp.plasmid;
      sourceFile = file;
      sourceFeature = feature;
    } else {
      const cleaned = cleanPastedDna(this.rawDnaInput);
      if (cleaned.extraRecord) {
        this.renderInlineError("Paste one sequence at a time: this text has more than one record.", this.rawTextArea ?? undefined);
        return;
      }
      dnaSequence = cleaned.sequence;
      if (!dnaSequence) {
        this.renderInlineError("Paste a DNA sequence to optimize.", this.rawTextArea ?? undefined);
        return;
      }
      if (cleaned.strayDigits > 0) {
        notify.ok(`Removed ${cleaned.strayDigits} ${cleaned.strayDigits === 1 ? "digit" : "digits"} from the pasted sequence.`);
      }
      sourceLabel = "pasted sequence";
    }

    try {
      dnaSequence = assertBridgeCodonOptimizeBudget(dnaSequence);
    } catch (err) {
      this.renderInlineError(err instanceof Error ? err.message : String(err));
      return;
    }

    // Run optimization.
    let result: CodonOptimizationBatchResult;
    try {
      result = optimizeCodonCandidates(dnaSequence, {
        organism: this.organism,
        avoidRare: this.avoidRare,
        optimizer: this.preset,
        candidateCount: this.candidateCount,
        seed: this.seed || undefined,
        avoidEnzymes: this.avoidSites.size > 0 ? [...this.avoidSites] : undefined,
      });
      if (input) {
        for (const candidate of result.candidates) checkedOptimizedFeatureBases(input, candidate.sequence);
        result.protein = input.translation.protein;
      }
    } catch (err) {
      this.renderInlineError(`Optimization failed: ${formatError(err)}`);
      return;
    }

    this.renderResults(result, sourceLabel, sourcePlasmid, sourceFile, sourceFeature, this.organism);
    this.resultsEl.scrollIntoView({ block: "start" });
    this.resultsEl.focus({ preventScroll: true });
  }

  private renderInlineError(message: string, focusEl?: HTMLElement): void {
    this.resultsEl.empty();
    this.resultsEl.createEl("p", {
      cls: "molbio-batch-error",
      text: message,
      attr: { role: "alert" },
    });
    focusEl?.focus();
  }

  private optimizerDescription(id: CodonOptimizationPresetId): string {
    const preset = listCodonOptimizationPresets().find((candidate) => candidate.id === id);
    return preset?.description ?? "Custom optimizer registered by plugin code or a trusted local adapter.";
  }

  private updateOrganismHelp(): void {
    if (!this.organismHelpEl) return;
    const table = listCodonUsageTables().find((candidate) => candidate.id === normalizeModalOrganismId(this.organism));
    if (!table) {
      this.organismHelpEl.setText("Custom codon usage table registered by trusted plugin or agent code.");
      return;
    }
    const detail = organismOptionDescription(table);
    this.organismHelpEl.setText(detail);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Render results
  // ──────────────────────────────────────────────────────────────────────────

  private renderResults(
    result: CodonOptimizeResult,
    sourceLabel: string,
    sourcePlasmid: Plasmid | null,
    sourceFile: TFile | undefined,
    sourceFeature: Feature | null,
    organism: Organism,
  ): void {
    // Freeze the picker path before wiring buttons. A TFile's path changes on rename.
    const sourcePath = this.inputMode === "vault" ? this.selectedPlasmidPath : sourceFile?.path;
    const pickedSource = sourcePath ? { path: sourcePath,
      isPrivate: this.availablePlasmids?.find(source => source.path === sourcePath)?.isPrivate } : undefined;
    const el = this.resultsEl;
    el.empty();

    el.createEl("h3", { text: "Results", cls: "molbio-codon-section-title" });
    // The host the codons were chosen for, without the table's internal version tag.
    const hostTable = listCodonUsageTables().find((candidate) => candidate.id === normalizeModalOrganismId(organism));
    const hostLabel = hostTable?.label.replace(/\s*\(.*\)\s*$/, "").trim();
    el.createEl("p", {
      cls: "molbio-codon-source-label",
      text: hostLabel ? `Source: ${sourceLabel} \u00b7 Target host: ${hostLabel}` : `Source: ${sourceLabel}`,
    });

    // The summary and everything below the candidate table follow the chosen
    // candidate, so picking a row repaints both while the table stays put.
    const summaryEl = el.createDiv({ cls: "molbio-codon-summary" });
    if (result.candidates && result.candidates.length > 1) {
      this.renderCandidateTable(el, result, (candidateId) => {
        paint(codonResultForCandidate(result as CodonOptimizationBatchResult, candidateId, organism));
      });
    }
    const detailEl = el.createDiv({ cls: "molbio-codon-detail" });
    const paint = (current: CodonOptimizeResult): void => {
      summaryEl.empty();
      detailEl.empty();
      if (sourceFeature) {
        current = { ...current, protein: result.protein,
          codonDetails: current.codonDetails.map((detail, i) => ({ ...detail, aminoAcid: result.protein[i] })) };
      }
      this.renderSummary(summaryEl, current);
      this.renderDetail(detailEl, current, sourcePlasmid, sourceFile, sourceFeature, organism, pickedSource);
    };
    paint(result);
  }

  private renderSummary(summaryEl: HTMLElement, result: CodonOptimizeResult): void {
    // CAI scores.
    const caiEl = summaryEl.createDiv({ cls: "molbio-codon-cai-block" });
    caiEl.createEl("p", { cls: "molbio-codon-cai-title", text: "Codon Adaptation Index (CAI)" });

    this.renderCAIRow(caiEl, "Original", result.originalCAI);
    this.renderCAIRow(caiEl, "Optimized", result.optimizedCAI);

    const caiDelta = result.optimizedCAI - result.originalCAI;
    const deltaSign = caiDelta >= 0 ? "+" : "";
    caiEl.createEl("p", {
      cls: `molbio-codon-cai-delta ${caiDelta >= 0 ? "is-positive" : "is-negative"}`,
      text: `Change: ${deltaSign}${caiDelta.toFixed(3)}`,
    });

    // Codons changed.
    const pct = result.totalCodons > 0
      ? ((result.codonsChanged / result.totalCodons) * 100).toFixed(1)
      : "0.0";
    summaryEl.createEl("p", {
      cls: "molbio-codon-changed",
      text: `Codons changed: ${result.codonsChanged} / ${result.totalCodons} (${pct}%)`,
    });

    if (result.metrics && result.score != null) {
      const metricsEl = summaryEl.createDiv({ cls: "molbio-codon-metrics" });
      metricsEl.createSpan({ text: `Score ${Math.round(result.score * 100)}` });
      metricsEl.createSpan({ text: `GC ${result.metrics.gcPercent.toFixed(1)}%` });
      metricsEl.createSpan({ text: `Window ${result.metrics.gcWindowMinPercent.toFixed(0)}-${result.metrics.gcWindowMaxPercent.toFixed(0)}%` });
      metricsEl.createSpan({ text: `Usage ${result.metrics.codonUsageDistance.toFixed(2)}` });
      metricsEl.createSpan({ text: `Rare ${result.metrics.rareCodonCount}` });
      metricsEl.createSpan({ text: `Repeats ${result.metrics.maxHomopolymer}/${result.metrics.maxDinucleotideRepeat}/${result.metrics.maxCodonRepeat}` });
      metricsEl.createSpan({ text: `Sites ${result.metrics.restrictionSiteCount}` });
      summaryEl.createEl("p", {
        cls: "molbio-codon-hint",
        text: "Window: lowest to highest GC in any 60-base stretch (the whole sequence if it is shorter). Usage: distance from the host's codon use, lower is closer. "
          + "Rare: codons used for under 10% of their amino acid's codons in the host; stop codons are not counted. "
          + "Repeats: longest run of one base, of a two-base unit and of one codon. Sites: common restriction motifs.",
      });
    }

    if (result.rejectedCandidateWarnings && result.rejectedCandidateWarnings.length > 0) {
      summaryEl.createEl("p", {
        cls: "molbio-codon-hint",
        text: `${result.rejectedCandidateWarnings.length} invalid candidate${result.rejectedCandidateWarnings.length === 1 ? "" : "s"} skipped before ranking.`,
      });
    }

    // Protein.
    const proteinStr = result.protein.replace(/\*$/, ""); // trim trailing stop for display
    const protEl = summaryEl.createDiv({ cls: "molbio-codon-protein" });
    protEl.createSpan({ cls: "molbio-codon-label", text: "Protein: " });
    const protSpan = protEl.createSpan({ cls: "molbio-codon-protein-seq", text: proteinStr.slice(0, 60) });
    if (proteinStr.length > 60) {
      protSpan.appendText(`\u2026 (${proteinStr.length} aa total)`);
    }
  }

  private renderDetail(
    el: HTMLElement,
    result: CodonOptimizeResult,
    sourcePlasmid: Plasmid | null,
    sourceFile: TFile | undefined,
    sourceFeature: Feature | null,
    organism: Organism,
    pickedSource?: Pick<VaultPlasmid, "path" | "isPrivate">,
  ): void {
    // ── Codon table ────────────────────────────────────────────────────────
    el.createEl("h4", { text: "Codon-by-codon comparison", cls: "molbio-codon-section-title" });
    el.createEl("p", {
      cls: "molbio-codon-hint",
      text: "Tinted rows were changed. Showing up to 200 codons.",
    });

    const tableWrap = el.createDiv({ cls: "molbio-codon-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-codon-table molbio-codon-comparison-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    for (const h of ["#", "Status", "AA", "Original", "Freq", "Optimized", "Freq"]) {
      hrow.createEl("th", { text: h });
    }
    const tbody = table.createEl("tbody");

    const displayCount = Math.min(result.codonDetails.length, 200);
    for (let i = 0; i < displayCount; i++) {
      const d = result.codonDetails[i];
      const tr = tbody.createEl("tr", {
        cls: d.changed ? "molbio-codon-row--changed" : "",
      });
      tr.createEl("td", { text: String(d.position + 1) });
      tr.createEl("td", {
        text: d.changed ? "Changed" : "Same",
        cls: d.changed ? "molbio-codon-status-cell is-changed" : "molbio-codon-status-cell",
      });
      tr.createEl("td", { text: d.aminoAcid });
      tr.createEl("td", { text: d.originalCodon, cls: "molbio-codon-seq" });
      this.renderFreqCell(tr, d.originalFrequency);
      tr.createEl("td", { text: d.optimizedCodon, cls: "molbio-codon-seq" });
      this.renderFreqCell(tr, d.optimizedFrequency);
    }
    if (result.codonDetails.length > 200) {
      const tr = tbody.createEl("tr");
      tr.createEl("td", {
        text: `\u2026 ${result.codonDetails.length - 200} more codons`,
        attr: { colspan: "7" },
        cls: "molbio-codon-table-overflow",
      });
    }

    // ── CAI heatmap ────────────────────────────────────────────────────────
    el.createEl("h4", { text: "CAI heatmap (optimized sequence)", cls: "molbio-codon-section-title" });
    el.createEl("p", {
      cls: "molbio-codon-hint",
      text: "Each cell is one codon. High, medium, and low CAI bins use color plus focusable codon labels.",
    });
    this.renderCaiHeatmap(el, result.optimizedSequence, organism);

    // ── Action buttons ─────────────────────────────────────────────────────
    el.createEl("h4", { text: "Export", cls: "molbio-codon-section-title" });
    const exportRow = el.createDiv({ cls: "molbio-codon-export-row" });

    // Copy plain DNA.
    const copyDnaBtn = exportRow.createEl("button", { text: "Copy optimized DNA", attr: { type: "button" } });
    copyDnaBtn.addEventListener("click", () => {
      // Clipboard write can fail (permissions, secure-context).
      // Surface the failure as a Notice instead of silently swallowing it.
      copyStandaloneExport(this.app, result.optimizedSequence, sourceFile ? [sourceFile.path] : []).then(
        () => notify.copied("optimized DNA"),
        (err) => notify.error("Copy optimized DNA", err),
      );
    });

    // Copy as FASTA.
    const copyFastaBtn = exportRow.createEl("button", { text: "Copy as FASTA", attr: { type: "button" } });
    copyFastaBtn.addEventListener("click", () => {
      const orgLabel = organismDisplayName(organism);
      const header = `>optimized_for_${organism} | ${orgLabel} | CAI=${result.optimizedCAI.toFixed(3)}`;
      const fasta = `${header}\n${result.optimizedSequence}`;
      copyStandaloneExport(this.app, fasta, sourceFile ? [sourceFile.path] : []).then(
        () => notify.copied("FASTA"),
        (err) => notify.error("Copy FASTA", err),
      );
    });

    // A standalone note holds just the CDS (linear, with its annotation).
    const createNoteBtn = exportRow.createEl("button", {
      text: "Create plasmid note",
      cls: "molbio-ligation-create-btn",
      attr: { type: "button" },
    });
    // One save at a time across both buttons: a second click while the first is writing is dropped.
    let saving = false;
    const save = (button: HTMLButtonElement, replaceCds: boolean): void => {
      if (saving) return;
      saving = true;
      void withBusyButton(button, "Creating note…", () =>
        this.createOptimizedNote(result, sourcePlasmid, sourceFile, organism, sourceFeature, replaceCds, pickedSource),
      ).finally(() => { saving = false; });
    };
    createNoteBtn.addEventListener("click", () => save(createNoteBtn, false));
    // A derivative keeps the backbone and every annotation, with this CDS swapped in.
    const canReplace = !!(sourcePlasmid?.sequence && !sourcePlasmid.multipart && sourceFeature && sourceFile);
    if (canReplace) {
      const replaceBtn = exportRow.createEl("button", {
        text: "Create derivative plasmid (replace CDS)",
        cls: "molbio-ligation-create-btn",
        attr: { type: "button" },
      });
      replaceBtn.addEventListener("click", () => save(replaceBtn, true));
    }
    const noteTo = this.savesToPath(sourcePlasmid, organism, null, sourceFile);
    const derivativeTo = canReplace ? this.savesToPath(sourcePlasmid, organism, sourceFeature, sourceFile) : null;
    if (noteTo) {
      el.createEl("p", {
        cls: "molbio-codon-hint molbio-codon-saves-to",
        text: derivativeTo ? `Saves to: ${noteTo} \u00b7 Derivative: ${derivativeTo}` : `Saves to: ${noteTo}`,
      });
    }
  }

  /** Where a new note would land, so the export buttons say where their file goes. */
  private savesToPath(sourcePlasmid: Plasmid | null, organism: Organism, replaced: Feature | null, sourceFile?: TFile): string | null {
    try {
      const baseName = !sourcePlasmid ? `codon-optimized-${organism}`
        : replaced ? `${sourcePlasmid.name}-${replaced.name}-codon-opt-${organism}`
        : `${sourcePlasmid.name}-codon-opt-${organism}`;
      // Same name limits and folder as the save in createOptimizedNote, so this line stays true.
      return generatedOutputName(this.app, baseName, {
        fallback: "codon-optimized", displayMax: 34, fileStemMax: 48, folder: generatedOutputFolder(this.app, sourceFile?.path),
      }).filePath;
    } catch {
      return null;
    }
  }

  private renderCandidateTable(parent: HTMLElement, result: CodonOptimizeResult, onSelect: (candidateId: string) => void): void {
    const candidates = result.candidates ?? [];
    if (candidates.length === 0) return;
    parent.createEl("h4", { text: "Ranked candidates", cls: "molbio-codon-section-title molbio-codon-candidate-heading" });
    const tableWrap = parent.createDiv({ cls: "molbio-codon-table-wrap molbio-codon-candidate-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-codon-table molbio-codon-candidate-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    for (const h of ["Rank", "Status", "Warnings", "Score", "CAI", "GC", "Rare", "Repeats", "Sites", "Changed"]) {
      hrow.createEl("th", { text: h });
    }
    const tbody = table.createEl("tbody");
    const rows: { tr: HTMLTableRowElement; radio: HTMLInputElement; status: HTMLElement; id: string }[] = [];
    const choose = (id: string): void => {
      for (const row of rows) {
        const on = row.id === id;
        row.tr.toggleClass("is-selected", on);
        row.radio.checked = on;
        row.status.setText(on ? "Selected" : "Alternative");
        row.status.toggleClass("is-selected", on);
      }
      onSelect(id);
    };
    for (const candidate of candidates.slice(0, 12)) {
      const warnings = candidate.metrics.warnings;
      const selected = candidate.id === result.selectedCandidateId;
      const tr = tbody.createEl("tr", {
        cls: selected ? "is-selected" : "",
        attr: {
          "aria-description": warnings.join(" ") || "No scoring warnings",
          "data-full-text": warnings.join(" ") || "No scoring warnings",
        },
      });
      // The radio is the row's control; clicking anywhere else on the row presses it.
      const rankCell = tr.createEl("td");
      const radio = rankCell.createEl("input", {
        attr: { type: "radio", name: "molbio-codon-candidate", value: candidate.id, "aria-label": `Use candidate ${candidate.rank}` },
      });
      radio.checked = selected;
      rankCell.appendText(` ${candidate.rank}`);
      const status = tr.createEl("td", {
        text: selected ? "Selected" : "Alternative",
        cls: selected ? "molbio-codon-status-cell is-selected" : "molbio-codon-status-cell",
      });
      rows.push({ tr, radio, status, id: candidate.id });
      radio.addEventListener("change", () => choose(candidate.id));
      tr.addEventListener("click", (event) => {
        if (event.target === radio || (event.target as HTMLElement).closest("details, summary")) return;
        if (!radio.checked) choose(candidate.id);
      });
      const warningCell = tr.createEl("td", { cls: "molbio-codon-warning-cell" });
      if (warnings.length > 0) {
        warningCell.createSpan({
          cls: "molbio-codon-warning-primary",
          text: warnings[0],
        });
        if (warnings.length > 1) {
          const details = warningCell.createEl("details", { cls: "molbio-codon-warning-details" });
          details.createEl("summary", {
            text: `${warnings.length - 1} more`,
            attr: { "aria-label": `${warnings.length - 1} more candidate warning${warnings.length === 2 ? "" : "s"}` },
          });
          const list = details.createEl("ul");
          for (const warning of warnings.slice(1)) {
            list.createEl("li", { text: warning });
          }
        }
      } else {
        warningCell.createSpan({
          cls: "molbio-codon-warning-none",
          text: "None",
        });
      }
      tr.createEl("td", { text: Math.round(candidate.score * 100).toString() });
      tr.createEl("td", { text: candidate.cai.toFixed(3) });
      tr.createEl("td", { text: `${candidate.metrics.gcPercent.toFixed(1)}%` });
      tr.createEl("td", { text: String(candidate.metrics.rareCodonCount) });
      tr.createEl("td", { text: `${candidate.metrics.maxHomopolymer}/${candidate.metrics.maxDinucleotideRepeat}/${candidate.metrics.maxCodonRepeat}` });
      tr.createEl("td", { text: String(candidate.metrics.restrictionSiteCount) });
      tr.createEl("td", { text: String(candidate.codonsChanged) });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Per-CDS codon-frequency bar (inline cell, used in the codon-by-codon table)
  // ──────────────────────────────────────────────────────────────────────────

  private renderFreqCell(tr: HTMLTableRowElement, freq: number): void {
    const pct = Math.max(0, Math.min(100, Math.round(freq * 100)));
    const cell = tr.createEl("td", { cls: "molbio-codon-freq-cell" });
    const barWrap = cell.createSpan({ cls: "molbio-codon-freq-bar-wrap" });
    const bar = barWrap.createSpan({ cls: "molbio-codon-freq-bar" });
    bar.style.width = `${pct}%`;
    cell.createSpan({
      cls: "molbio-codon-freq-pct",
      text: `${pct}%`,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CAI bar
  // ──────────────────────────────────────────────────────────────────────────

  private renderCAIRow(parent: HTMLElement, label: string, cai: number): void {
    const row = parent.createDiv({ cls: "molbio-codon-cai-row" });
    row.createSpan({ cls: "molbio-codon-cai-label", text: label });
    const barWrap = row.createDiv({ cls: "molbio-codon-cai-bar-wrap" });
    const bar = barWrap.createDiv({ cls: "molbio-codon-cai-bar" });
    bar.style.width = `${Math.round(cai * 100)}%`;
    row.createSpan({
      cls: "molbio-codon-cai-value",
      text: cai.toFixed(3),
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // CAI heatmap
  // ──────────────────────────────────────────────────────────────────────────

  private renderCaiHeatmap(parent: HTMLElement, cds: string, organism: Organism): void {
    let entries;
    try {
      entries = computePerCodonCai(cds, organism);
    } catch {
      parent.createEl("p", {
        cls: "molbio-batch-error",
        text: "Could not compute per-codon CAI.",
      });
      return;
    }

    // The key to the three colours, with the cuts the cells below are binned by.
    const legend = parent.createDiv({ cls: "molbio-codon-cai-legend" });
    for (const [binClass, label] of [
      ["is-high", "High: CAI 0.75 and above"],
      ["is-mid", "Medium: 0.40 to 0.75"],
      ["is-low", "Low: below 0.40"],
    ]) {
      const item = legend.createSpan({ cls: "molbio-codon-cai-legend-item" });
      item.createSpan({ cls: `molbio-codon-cai-swatch ${binClass}`, attr: { "aria-hidden": "true" } });
      item.createSpan({ text: label });
    }

    const maxCells = 600;
    const grid = parent.createDiv({
      cls: "molbio-codon-cai-heatmap",
      attr: {
        role: "grid",
        "aria-label": "Optimized sequence CAI heatmap. Use arrow keys to move between codons.",
      },
    });
    const cells: HTMLElement[] = [];

    for (const [index, entry] of entries.slice(0, maxCells).entries()) {
      const binClass = entry.cai >= 0.75
        ? "is-high"
        : entry.cai >= 0.4
          ? "is-mid"
          : "is-low";
      const cell = grid.createDiv({
        cls: `molbio-codon-cai-heatmap-cell ${binClass}`,
        attr: {
          role: "gridcell",
          tabindex: index === 0 ? "0" : "-1",
          "aria-colindex": String(index + 1),
        },
      });
      cells.push(cell);
      cell.setText(entry.codon);
      const detail = `${entry.codon} \u2192 ${entry.amino} \u00b7 CAI: ${entry.cai.toFixed(2)}`;
      cell.setAttribute("aria-label", detail);
      cell.setAttribute("aria-description", detail);
      cell.setAttribute("data-full-text", detail);
    }
    this.bindHeatmapRovingFocus(grid, cells);
    if (entries.length > maxCells) {
      parent.createEl("p", {
        cls: "molbio-codon-hint",
        text: `Heatmap shows first ${maxCells.toLocaleString()} of ${entries.length.toLocaleString()} codons.`,
      });
    }
  }

  private bindHeatmapRovingFocus(grid: HTMLElement, cells: HTMLElement[]): void {
    if (cells.length === 0) return;
    const activate = (nextIndex: number): void => {
      const bounded = Math.max(0, Math.min(cells.length - 1, nextIndex));
      for (const [idx, cell] of cells.entries()) cell.tabIndex = idx === bounded ? 0 : -1;
      cells[bounded]?.focus();
    };
    const columnCount = (): number => {
      const firstTop = cells[0]?.offsetTop ?? 0;
      const firstNextRow = cells.findIndex((cell, idx) => idx > 0 && cell.offsetTop > firstTop);
      return firstNextRow > 0 ? firstNextRow : cells.length;
    };
    grid.addEventListener("keydown", (event) => {
      const activeIndex = Math.max(0, cells.indexOf(document.activeElement as HTMLElement));
      const columns = Math.max(1, columnCount());
      let nextIndex = activeIndex;
      if (event.key === "ArrowRight") nextIndex = activeIndex + 1;
      else if (event.key === "ArrowLeft") nextIndex = activeIndex - 1;
      else if (event.key === "ArrowDown") nextIndex = activeIndex + columns;
      else if (event.key === "ArrowUp") nextIndex = activeIndex - columns;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = cells.length - 1;
      else return;
      event.preventDefault();
      activate(nextIndex);
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Create a new plasmid note with the optimized sequence
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Save the optimized CDS. Standalone (the default) is a linear note holding just
   * the CDS with its annotation; `replaceCds` instead writes a copy of the source
   * plasmid with this CDS swapped in, keeping the backbone and every annotation.
   */
  private async createOptimizedNote(
    result: CodonOptimizeResult,
    sourcePlasmid: Plasmid | null,
    sourceFile: TFile | undefined,
    organism: Organism,
    sourceFeature: Feature | null = null,
    replaceCds = false,
    pickedSource?: Pick<VaultPlasmid, "path" | "isPrivate">,
  ): Promise<void> {
    if (sourcePlasmid?.multipart) {
      notify.warn(MULTIPART_TRANSFORM_REFUSAL);
      return;
    }
    const orgLabel = organismDisplayName(organism);
    const replace = replaceCds && !!sourcePlasmid?.sequence && !!sourceFeature;
    const baseName = !sourcePlasmid ? `codon-optimized-${organism}`
      : replace ? `${sourcePlasmid.name}-${sourceFeature.name}-codon-opt-${organism}`
      : `${sourcePlasmid.name}-codon-opt-${organism}`;
    let builtPlasmid: Plasmid | null = null;

    try {
      // The note this CDS came from must still hold the bases the optimizer was given;
      // the live read also carries the note's current privacy to the new note.
      const sourcePath = pickedSource?.path ?? sourceFile?.path
        ?? (sourcePlasmid && this.inputMode === "vault" ? this.selectedPlasmidPath : undefined);
      const assertSourcePath = () => {
        if (sourcePath !== undefined && (!sourcePlasmid || !(sourceFile instanceof TFile)
          || sourceFile.path !== sourcePath || this.app.vault.getAbstractFileByPath(sourcePath) !== sourceFile)) {
          throw new Error(`Source plasmid note is no longer at ${sourcePath}. Reopen or choose a current plasmid.`);
        }
      };
      assertSourcePath();
      const parent = sourcePath && sourcePlasmid
        ? await assertVaultPlasmidSourceCurrent(this.app, { path: sourcePath, plasmid: sourcePlasmid, file: sourceFile, isPrivate: pickedSource?.isPrivate })
        : null;
      const input = sourceFeature && sourcePlasmid ? codonOptimizationInput(sourcePlasmid, sourceFeature) : null;
      const bases = input ? checkedOptimizedFeatureBases(input, result.optimizedSequence) : result.optimizedSequence;
      const { file: createdFile, naming } = await createGeneratedOutputFile(
        this.app,
        baseName,
        { fallback: "codon-optimized", displayMax: 34, fileStemMax: 48, folder: generatedOutputFolder(this.app, sourceFile?.path) },
        (naming) => {
          let newPlasmid: Plasmid;
          if (replace) {
            // Same length, so every coordinate and annotation stays where it was.
            const sequence = replaceCdsInSequence(sourcePlasmid.sequence!, sourcePlasmid.topology, sourceFeature, bases);
            const { genbank: _genbank, ...backbone } = sourcePlasmid;
            newPlasmid = {
              ...backbone,
              id: createMolBioId("mbp"),
              name: outputIdentityName(naming),
              sequence,
              features: sourcePlasmid.features.map(({ id: _id, ...feature }) => feature),
            };
          } else {
            const feature: Feature = { name: sourceFeature?.name ?? "CDS", start: 1, end: bases.length, strand: 1, type: "CDS" };
            if (input?.translation.mode === "cds") {
              const { codonStart, translTable, partial5, partial3 } = input.translation.appliedRules;
              const notes: string[] = [];
              if (codonStart !== 1) notes.push(`[GenBank qualifier: ${JSON.stringify(["codon_start", String(codonStart)])}]`);
              if (translTable !== 1) notes.push(`[GenBank qualifier: ${JSON.stringify(["transl_table", String(translTable)])}]`);
              if (partial5 || partial3) {
                notes.push(`[MolBio clipped CDS: ${JSON.stringify({ version: 1, partial5, partial3,
                  start: 1, end: bases.length, strand: 1, sequenceHash: sha256HexFromString(bases.toUpperCase()) })}]`);
              }
              if (notes.length) feature.notes = notes.join("\n");
            }
            newPlasmid = {
              name: outputIdentityName(naming),
              length: bases.length,
              // A CDS on its own is a linear fragment, whatever its source plasmid was.
              topology: "linear",
              features: [feature],
              sequence: bases,
            };
          }
          if (sourcePlasmid && sourceFeature && input?.translation.mode === "cds") {
            const index = replace ? sourcePlasmid.features.indexOf(sourceFeature) : 0;
            const feature = newPlasmid.features[index];
            const rules = { includeTerminalStop: true };
            if (!feature || translateAnnotatedCds(newPlasmid, feature, rules) !== translateAnnotatedCds(sourcePlasmid, sourceFeature, rules)) {
              throw new Error("The optimized feature would change the annotated protein.");
            }
          }
          builtPlasmid = newPlasmid;
          return buildWorkbenchPlasmidNote(newPlasmid, {
            mode: "created",
            source: `codon-optimization (${orgLabel})`,
            timestamp: localDate(),
            ...(sourceFile ? { sourceNoteName: sourceFile.path } : {}),
            extraFrontmatter: {
              ...plasmidAliasFrontmatter(this.app, naming.filePath, newPlasmid.name),
              // A product of a private note is private from its first byte.
              ...(parent?.isPrivate ? { private: true } : {}),
            },
            aboutNotes: [
              `${replace ? `Codon-optimized ${sourceFeature.name} for ${orgLabel}; the rest of the plasmid is unchanged` : `Codon-optimized for ${orgLabel}`} using ${result.presetId ?? "classic-best"}${result.score != null ? ` (score ${Math.round(result.score * 100)})` : ""}. Full requested output name: ${naming.provenanceName}. Protein identity matched the input before saving this note.`,
            ],
          });
        },
        parent
          ? {
            assertInputsCurrent: assertSourcePath,
            sourceSnapshots: [parent],
            sourcePrivate: () => parent.isPrivate,
            validateBeforeAttempt: async () => { await assertVaultPlasmidSourceCurrent(this.app, parent); },
          }
          : {},
      );
      notify.ok(`Created "${naming.displayName}" (CAI ${result.optimizedCAI.toFixed(3)}) → ${naming.filePath}`);
      if (createdFile instanceof TFile) {
        await logActivity(this.app, createdFile, "codon-optimize",
          `${naming.displayName} — ${organism}, CAI ${result.optimizedCAI.toFixed(3)}`,
          "user",
          {
            operationId: "codon-optimize",
            parentNoteIds: [sourceFile?.path ?? sourcePlasmid?.id].filter((id): id is string => !!id),
            outputNotePath: naming.filePath,
            displayName: naming.displayName,
            fullOutputName: naming.provenanceName,
            outputFileStem: naming.fileStem,
            resultStatus: "succeeded",
          });
        try {
          if (builtPlasmid) await syncPlasmidMetadata(this.app, createdFile, builtPlasmid);
        } catch (err) {
          console.warn("MolBio: failed to sync codon optimization metadata", err);
        }
        await openCreatedPlasmidNote(this.app, createdFile);
      }
      // Successful create — the typed setup achieved its goal so the
      // recovery draft is no longer worth keeping.
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.close();
    } catch (err) {
      notify.error("Create note", err);
    }
  }
}
