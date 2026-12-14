/**
 * crispr-guide-modal.ts - CRISPR guide/PAM finder for the active plasmid.
 *
 * This is intentionally a local-sequence picker. It reports guide orientation,
 * PAM/PFS placement, and local seed repeats; final organism-wide specificity
 * should still be checked with a genome/transcriptome-aware tool.
 */

import { App, setIcon, TFile } from "obsidian";
import { moduleSetupUnsupportedReason, type ModuleSetupOptions } from "../modules/module-setup";
import { moduleRecipeCatalog } from "../modules/module-recipes";
import { installModulePresetHelper } from "../modules/module-preset-helpers";
import { prepareModuleSourceInput } from "../modules/module-run-results";
import { GUIDESCAN_MAX_GUIDES, assertGuideScanIndexApproved, assertGuideScanIndexSnapshotCurrent, captureGuideScanIndexSnapshot, guideScanProvenanceForResult, guideScanReferenceForConfig, parseGuideScanResult, prepareGuideScanInput, type GuideScanResult } from "../modules/guidescan2";
import { formatGuideScanReview, serializeGuideScanReview } from "../modules/guidescan2-review";
import {
  DEFAULT_CRISPR_PROFILES,
  findCrisprGuidesAsync,
  makeCustomCas9Profile,
  summarizeReferenceHits,
  type CrisprGuideCandidate,
  type FindCrisprGuidesResult,
} from "../plasmid/crispr";
import type { Feature, Plasmid } from "../plasmid/types";
import { gcContent, reverseComplement } from "../plasmid/bio";
import { tmNearestNeighbor } from "../plasmid/primer";
import { parsePlasmidBlock } from "../plasmid/parse";
import { insertFeatureLine, serializeFeatureLine } from "../plasmid/feature-yaml";
import { createMolBioId } from "../plasmid/identity";
import {
  getLocalModuleVaultRoot,
  normalizeLocalModuleConfig,
  isLocalModuleLocallyApproved,
  runLocalModuleCommand,
  validateLocalModuleConfig,
  type LocalModuleConfig,
  type LocalModuleRunResult,
} from "../modules/local-modules";
import { getMolBioPlugin } from "../plugin-id";
import { captureResultSourceRevision, computeTemplateBasesRevision, type ResultSourceRevision } from "../result-source-revision";
import { copyStandaloneExport, StandaloneExportCancelled } from "../standalone-export-privacy";
import { processEditorSafeText } from "../util/editor-safe-write";
import { notify } from "../util/notify";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { BioResultModal } from "./bio-result-modal";
import { assertVaultPlasmidSourceCurrent, captureVaultPlasmidSource, type VaultPlasmidSourceSnapshot } from "./cloning-workflow-safety";
import { saveCrisprModuleReport } from "./crispr-module-report";
import { executeWorkbenchCommand } from "./workbench-actions";
import { MolBioModal } from "./molbio-modal";
import { buildLibraryPrimerFromSelection } from "../plasmid/primer-library";
import { userPrimerLibraryPath } from "../primer-library-file";
import { SaveToLibraryDialog } from "./save-to-library-dialog";
import { renderModalFooter } from "./modal-footer-actions";
import { withBusyButton } from "./modal-utils";
import { scrollIntoViewRespectingMotion } from "./ui-utils";
import {
  BUNDLED_GENOMES,
  loadOffTargetEngine,
  OffTargetIndexNotFoundError,
  type OffTargetEngine,
  type OffTargetHit,
  type OffTargetSearchResult,
} from "../plasmid/offtarget-wasm";

// Form labels carry no trailing colon.

export interface CrisprGuideModalOptions {
  app: App;
  plasmid: Plasmid;
  file: TFile;
  setup?: ModuleSetupOptions;
  /** Optional starting target: a feature name or a 1-based inclusive range. */
  target?: { start?: number; end?: number; featureName?: string };
}

type CrisprRecipeId = "crisprdesign-spcas9" | "crisprdesign-casrx" | "chopchop-cli" | "crisprscore-crisprater";

const MODULE_PREVIEW_CHARS = 6_000;

/** A scan result, optionally limited to a target region. `partial` is the record's candidate count when only the top 1,000 were searched. */
type ScanView = FindCrisprGuidesResult & { region?: { start: number; end: number; label: string }; partial?: number };

/** How many top-ranked guides the packaged reference scan checks. Lower rows are never scanned. */
const REFERENCE_SCAN_GUIDE_LIMIT = 10;

const CRISPR_RECIPE_BUTTONS: Array<{ id: CrisprRecipeId; label: string }> = [
  { id: "crisprscore-crisprater", label: "crisprScore CRISPRater" },
  { id: "crisprdesign-spcas9", label: "crisprDesign SpCas9" },
  { id: "crisprdesign-casrx", label: "crisprDesign CasRx" },
  { id: "chopchop-cli", label: "CHOPCHOP CLI" },
];

/** Cloning-vector 5′ overhang presets. A 5′ G is added only when the spacer does not start with one, unless `forceG` is passed. */
export const SGRNA_VECTOR_PRESETS = [
  { id: "px330", label: "pX330 / pX459 (BbsI)", top: "CACC", bottom: "AAAC" },
  { id: "lenticrisprv2", label: "lentiCRISPRv2 (BsmBI)", top: "CACC", bottom: "AAAC" },
  { id: "custom", label: "Custom 5′ overhangs", top: "CACC", bottom: "AAAC" },
] as const;

/** Annealed-oligo pair for cloning one Cas9 spacer behind a U6 promoter. */
export function designSgrnaOligos(
  spacer: string,
  overhangs: { top: string; bottom: string; forceG?: boolean },
): { top: string; bottom: string; addedG: boolean } {
  const guide = spacer.trim().toUpperCase();
  const top5 = overhangs.top.trim().toUpperCase();
  const bottom5 = overhangs.bottom.trim().toUpperCase();
  if (!/^[ACGT]{10,40}$/.test(guide)) throw new Error("The guide must be 10–40 bases of A, C, G, or T.");
  if (!/^[ACGT]{1,8}$/.test(top5) || !/^[ACGT]{1,8}$/.test(bottom5)) {
    throw new Error("Each 5′ overhang must be 1–8 bases of A, C, G, or T.");
  }
  const addedG = overhangs.forceG === true || !guide.startsWith("G");
  const insert = addedG ? `G${guide}` : guide;
  return { top: top5 + insert, bottom: bottom5 + reverseComplement(insert), addedG };
}

/** First "<prefix> N" not already used by a feature (case-insensitive), so reopened dialogs never repeat a name. */
export function findUnusedGuideName(prefix: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, (name) => name.trim().toLowerCase()));
  let n = 1;
  while (used.has(`${prefix} ${n}`.toLowerCase())) n++;
  return `${prefix} ${n}`;
}

const inFeature = (f: Pick<Feature, "start" | "end">, pos: number): boolean =>
  f.start <= f.end ? pos >= f.start && pos <= f.end : pos >= f.start || pos <= f.end;

/** Names of the annotated features a guide cuts (Cas9) or overlaps (other systems); CDS first. */
export function guideLocationLabel(
  features: readonly Feature[],
  guide: Pick<CrisprGuideCandidate, "start" | "end" | "cutSite">,
): string {
  const hit = (f: Feature): boolean => typeof guide.cutSite === "number"
    ? inFeature(f, guide.cutSite)
    : inFeature(f, guide.start) || inFeature(f, guide.end) || inFeature({ start: guide.start, end: guide.end }, f.start);
  const found = features.filter((f) => f.type !== "source" && !/^Cas(?:9|13) guide \d+$/.test(f.name) && hit(f));
  found.sort((a, b) => Number(b.type === "CDS") - Number(a.type === "CDS"));
  if (found.length === 0) return "";
  const [first] = found;
  return `${first.type === "CDS" ? "CDS " : ""}${first.name}${found.length > 1 ? ` +${found.length - 1}` : ""}`;
}

/** The 1-based pieces of a range; a range with start > end crosses the origin of a circular record. */
const rangePieces = (r: { start: number; end: number }): Array<[number, number]> =>
  r.start <= r.end ? [[r.start, r.end]] : [[r.start, Number.POSITIVE_INFINITY], [1, r.end]];

/** Whether a guide's target range overlaps a 1-based inclusive region; either one may cross the origin. */
function guideInRegion(guide: Pick<CrisprGuideCandidate, "start" | "end">, region: { start: number; end: number }): boolean {
  return rangePieces(guide).some(([gs, ge]) => rangePieces(region).some(([rs, re]) => gs <= re && ge >= rs));
}

function bundledGenomeLabel(label: string, approxBytes: number): string {
  if (/\(~[^)]*(?:kb|mb|gb)[^)]*\)/i.test(label)) return label;
  const sizeLabel = approxBytes >= 1024 * 1024
    ? `${(approxBytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.round(approxBytes / 1024)} KB`;
  return `${label} (${sizeLabel})`;
}

function crispStrandLabel(label: CrisprGuideCandidate["strandLabel"]): string {
  return label === "top strand" ? "Top" : "Bottom";
}

function crisprYieldEvery(sequenceLength: number): number {
  if (sequenceLength <= 10_000) return Math.max(1, sequenceLength + 1);
  if (sequenceLength <= 50_000) return 2_000;
  return 1_000;
}

export class CrisprGuideModal extends MolBioModal {
  private readonly plasmid: Plasmid;
  private readonly reviewedTemplateRevision: ReturnType<typeof computeTemplateBasesRevision>;
  private readonly file: TFile;
  private readonly setupOptions: ModuleSetupOptions;

  private profileId = "spcas9-ngg";
  private customPam = "NGG";
  private customGuideLength = 20;
  private maxResults = 50;
  private scoringMethod: "local" | "crisprater" = "local";
  private scoringSelect!: HTMLSelectElement;
  /** Bundled-genome id for genome-wide off-target search, or "none". */
  private offTargetGenomeId: string = "none";
  /** Max mismatches in genome-wide off-target scan (0..4). */
  private offTargetMaxMismatches = 3;
  private resultsEl!: HTMLElement;
  private countEl!: HTMLElement;
  private customPamRow!: HTMLElement;
  private customGuideLengthRow!: HTMLElement;
  private moduleSelect!: HTMLSelectElement;
  private moduleRunBtn!: HTMLButtonElement;
  private moduleStatusEl!: HTMLElement;
  private scanBtn!: HTMLButtonElement;
  private cancelScanBtn!: HTMLButtonElement;
  /** AbortController for the in-flight scan. null when no scan is running. */
  private activeScanController: AbortController | null = null;
  private activeGuideScanController: AbortController | null = null;
  private activeOffTargetController: AbortController | null = null;
  private activeRowOffTargetControllers?: Set<AbortController>;
  /** Invalidates delayed packaged-reference loads from an older scan/settings state. */
  private scanGeneration = 0;
  private currentGuides: CrisprGuideCandidate[] = [];
  private currentTotalCandidates = 0;
  private settingsStale = false;
  private scanned = false;
  private readonly addedGuides = new Set<string>();
  /** Cached per-(guide,pam) off-target results to avoid re-scanning. */
  private offTargetResultsByGuideId = new Map<string, OffTargetSearchResult>();
  /** Where each shown guide's reference result goes, so results land in the main table. */
  private referenceSlots = new Map<string, HTMLElement>();
  private referenceGuides = new Map<string, { guide: CrisprGuideCandidate; rank: number }>();
  private referencePam = "NGG";
  private referenceBusy = false;
  /** Reference settings the visible rows were scanned with; later edits only raise the rescan banner. */
  private scanSettings = { genomeId: "none", maxMismatches: 3 };
  /** Empty when the visible profile can be checked against the packaged reference; otherwise why not. */
  private referenceBlocker = "";
  private referenceEngine: OffTargetEngine | null = null;
  private referenceStatusEl: HTMLElement | null = null;
  private referenceMs = 0;
  private targetMode: "whole" | "feature" | "range" = "whole";
  private targetFeatureIndex = -1;
  private rangeStart = 1;
  private rangeEnd: number;
  private targetFeatureSelect!: HTMLSelectElement;
  private targetRangeEl!: HTMLElement;
  private mismatchRows: HTMLElement[] = [];
  private formErrorEl!: HTMLElement;
  private staleEl!: HTMLElement;
  private oligoVector: (typeof SGRNA_VECTOR_PRESETS)[number]["id"] = "px330";
  private oligoCustom = { top: "CACC", bottom: "AAAC" };
  /** Opt-in: prepend a 5′ G even when the spacer already starts with one. */
  private oligoAlwaysG = false;

  constructor(opts: CrisprGuideModalOptions) {
    super(opts.app, { title: `CRISPR guides — ${opts.plasmid.name}` });
    this.plasmid = opts.plasmid;
    this.reviewedTemplateRevision = computeTemplateBasesRevision(opts.plasmid);
    this.file = opts.file;
    this.setupOptions = opts.setup ?? {};
    this.rangeEnd = Math.max(1, opts.plasmid.sequence?.length ?? opts.plasmid.length ?? 1);
    const { start, end, featureName } = opts.target ?? {};
    const index = featureName ? (opts.plasmid.features ?? []).findIndex((f) => f.name === featureName) : -1;
    if (index >= 0) {
      this.targetMode = "feature";
      this.targetFeatureIndex = index;
    } else if (Number.isInteger(start) && Number.isInteger(end)) {
      this.targetMode = "range";
      this.rangeStart = start!;
      this.rangeEnd = end!;
    }
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-crispr-modal");

    if (!this.plasmid.sequence) {
      // Canonical empty state — icon → H3 title → muted desc → CTA
      // pair, matching orf-finder-modal.ts and digest-modal.ts.
      const emptyEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "dna");
      emptyEl.createEl("h3", {
        text: "No sequence attached.",
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
        text: `${this.plasmid.name} has no sequence yet. Add a sequence to find CRISPR guides; this dialog reopens after you save.`,
      });

      const actions = emptyEl.createDiv({
        cls: "molbio-modal-empty-state-actions",
      });
      const addSequenceBtn = actions.createEl("button", {
        cls: "mod-cta",
        text: "Add sequence…",
        attr: { type: "button" },
      });
      addSequenceBtn.addEventListener("click", () => this.openAddSequence(this.file, () => { void this.reopenWithSequence(); }));
      const importBtn = actions.createEl("button", {
        text: "Import GenBank",
        attr: { type: "button" },
      });
      importBtn.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        const opened =
          commands?.executeCommandById?.("molbio:import-genbank")
          ?? commands?.executeCommandById?.("import-genbank")
          ?? false;
        if (!opened) {
          notify.openFailed("GenBank import");
          return;
        }
        this.close();
      });
      this.dockFooter(contentEl);
      return;
    }

    this.buildForm(contentEl);

    this.countEl = contentEl.createDiv({ cls: "molbio-crispr-count" });
    this.resultsEl = contentEl.createDiv({ cls: "molbio-crispr-results" });
    // Layout-shift guard: during a scan the results region swaps between
    // progress label + Cancel and the guide table; a reserved height keeps that
    // swap from jumping. The reservation is applied in
    // runScan() (not here) so the modal opens COMPACT — reserving ~280px before
    // any scan would leave the modal a tall, mostly-empty shell (~40% blank).
    // It expands only once the user scans.
    this.resultsEl.createDiv({
      cls: "molbio-crispr-hint",
      text: "Choose a nuclease profile and scan the current sequence.",
    });

    this.buildModuleTools(contentEl);

    this.scope.register(["Mod"], "Enter", () => {
      this.scanBtn.click();
    });

    this.dockFooter(contentEl);
  }

  /** Once Add sequence has saved bases, reopen this dialog on the note as it now reads. */
  private async reopenWithSequence(): Promise<void> {
    try {
      const block = extractFirstPlasmidBlock(await this.app.vault.read(this.file));
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (parsed?.ok && parsed.plasmid.sequence) {
        new CrisprGuideModal({ app: this.app, plasmid: parsed.plasmid, file: this.file, setup: this.setupOptions }).open();
        return;
      }
    } catch { /* fall through to the notice */ }
    notify.warn("Sequence added. Open CRISPR guides again to find guides.");
  }

  private dockFooter(parent: HTMLElement): void {
    renderModalFooter(parent.createDiv({ cls: "molbio-crispr-footer" }), this, { actions: [], closeLabel: "Close" });
  }

  onClose(): void {
    // Abort any in-flight scan so the compute stops as soon as the user
    // closes the modal — otherwise the CRISPR scanner can keep running
    // through its remaining yield ticks even after the DOM is torn down.
    this.activeScanController?.abort();
    this.activeScanController = null;
    this.activeGuideScanController?.abort();
    this.activeOffTargetController?.abort();
    this.activeOffTargetController = null;
    this.abortRowOffTargetChecks();
    this.referenceBusy = false;
    this.scanGeneration++;
    this.contentEl.empty();
    super.onClose();
  }

  private buildForm(parent: HTMLElement): void {
    const form = parent.createDiv({ cls: "molbio-crispr-form" });
    const changed = (): void => this.markSettingsChanged();

    form.createEl("h4", { text: "Nuclease profile", cls: "molbio-primer-section-header" });
    const profileRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    profileRow.createSpan({ text: "Profile" });
    const profileSelect = profileRow.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { "aria-label": "CRISPR nuclease profile" },
    }) as HTMLSelectElement;

    for (const profile of DEFAULT_CRISPR_PROFILES) {
      profileSelect.createEl("option", { value: profile.id, text: profile.label });
    }
    profileSelect.createEl("option", { value: "custom-cas9", text: "Cas9 custom PAM" });
    profileSelect.value = this.profileId;
    profileSelect.addEventListener("change", () => {
      this.profileId = profileSelect.value;
      this.refreshCustomControls();
      changed();
    });

    const scoringRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    scoringRow.createSpan({ text: "Ranking" });
    this.scoringSelect = scoringRow.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { "aria-label": "CRISPR guide scoring method" },
    }) as HTMLSelectElement;
    this.scoringSelect.createEl("option", { value: "local", text: "Local sequence quality" });
    this.scoringSelect.createEl("option", { value: "crisprater", text: "CRISPRater (crisprScore-compatible)" });
    this.scoringSelect.value = this.scoringMethod;
    this.scoringSelect.addEventListener("change", () => {
      this.scoringMethod = this.scoringSelect.value === "crisprater" ? "crisprater" : "local";
      changed();
    });

    this.customPamRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    this.customPamRow.createSpan({ text: "PAM" });
    const pamInput = this.customPamRow.createEl("input", {
      cls: "molbio-primer-input-sm",
      attr: {
        type: "text",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        "aria-label": "Custom Cas9 PAM motif",
      },
    }) as HTMLInputElement;
    pamInput.value = this.customPam;
    pamInput.addEventListener("change", () => {
      this.customPam = pamInput.value.trim().toUpperCase() || "NGG";
      changed();
    });

    this.customGuideLengthRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    this.customGuideLengthRow.createSpan({ text: "Guide length" });
    const guideLenInput = this.customGuideLengthRow.createEl("input", {
      cls: "molbio-primer-input-xs",
      attr: {
        type: "number",
        min: "10",
        max: "40",
        step: "1",
        "aria-label": "Custom Cas9 guide length",
      },
    }) as HTMLInputElement;
    guideLenInput.value = String(this.customGuideLength);
    guideLenInput.addEventListener("change", () => {
      this.customGuideLength = parseInt(guideLenInput.value, 10) || 20;
      changed();
    });

    // Target: the whole record, one feature, or a start..end range. Guides are
    // ranked on the whole record, then limited to guides touching the target.
    const features = this.plasmid.features ?? [];
    const targetRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    targetRow.createEl("label", { text: "Target", attr: { for: "molbio-crispr-target" } });
    const targetSelect = targetRow.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { id: "molbio-crispr-target", "aria-label": "Guide target region" },
    }) as HTMLSelectElement;
    targetSelect.createEl("option", { value: "whole", text: "Whole sequence" });
    if (features.length > 0) targetSelect.createEl("option", { value: "feature", text: "Feature…" });
    targetSelect.createEl("option", { value: "range", text: "Start..End" });
    this.targetFeatureSelect = targetRow.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { "aria-label": "Target feature" },
    }) as HTMLSelectElement;
    features.forEach((f, index) => {
      this.targetFeatureSelect.createEl("option", { value: String(index), text: `${f.name} (${f.start}..${f.end})` });
    });
    if (this.targetMode === "feature" && features.length === 0) this.targetMode = "whole";
    if (this.targetFeatureIndex < 0) this.targetFeatureIndex = 0;
    this.targetFeatureSelect.value = String(this.targetFeatureIndex);
    this.targetFeatureSelect.addEventListener("change", () => {
      this.targetFeatureIndex = parseInt(this.targetFeatureSelect.value, 10) || 0;
      changed();
    });
    this.targetRangeEl = targetRow.createSpan({ cls: "molbio-crispr-target-range" });
    const rangeInput = (label: string, value: number, set: (n: number) => void): void => {
      const input = this.targetRangeEl.createEl("input", {
        cls: "molbio-primer-input-sm",
        attr: { type: "number", min: "1", step: "1", "aria-label": label },
      }) as HTMLInputElement;
      input.value = String(value);
      input.addEventListener("change", () => {
        set(parseInt(input.value, 10));
        changed();
      });
    };
    rangeInput("Target start", this.rangeStart, (n) => { this.rangeStart = n; });
    this.targetRangeEl.createSpan({ text: ".." });
    rangeInput("Target end", this.rangeEnd, (n) => { this.rangeEnd = n; });
    const refreshTarget = (): void => {
      this.targetFeatureSelect.style.display = this.targetMode === "feature" ? "" : "none";
      this.targetRangeEl.style.display = this.targetMode === "range" ? "" : "none";
    };
    targetSelect.value = this.targetMode;
    refreshTarget();
    targetSelect.addEventListener("change", () => {
      this.targetMode = targetSelect.value as typeof this.targetMode;
      refreshTarget();
      changed();
    });

    form.createEl("h4", {
      text: "Genome-wide off-target",
      cls: "molbio-primer-section-header",
    });
    const offTargetRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    offTargetRow.createSpan({ text: "Reference" });
    const offTargetSelect = offTargetRow.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { "aria-label": "Bundled off-target reference genome" },
    }) as HTMLSelectElement;
    offTargetSelect.createEl("option", {
      value: "none",
      text: "None (local seed-repeats only)",
    });
    for (const meta of BUNDLED_GENOMES) {
      offTargetSelect.createEl("option", {
        value: meta.id,
        text: bundledGenomeLabel(meta.label, meta.approxBytes),
      });
    }
    offTargetSelect.value = this.offTargetGenomeId;
    offTargetSelect.addEventListener("change", () => {
      this.offTargetGenomeId = offTargetSelect.value;
      this.refreshReferenceControls();
      changed();
    });
    const mmRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    mmRow.createSpan({ text: "Max mismatches" });
    const mmInput = mmRow.createEl("input", {
      cls: "molbio-primer-input-xs",
      attr: {
        type: "number",
        min: "0",
        max: "5",
        step: "1",
        "aria-label": "Maximum mismatches for genome-wide off-target scan",
      },
    }) as HTMLInputElement;
    mmInput.value = String(this.offTargetMaxMismatches);
    mmInput.addEventListener("change", () => {
      const parsed = parseInt(mmInput.value, 10);
      this.offTargetMaxMismatches = Number.isFinite(parsed)
        ? Math.max(0, Math.min(5, parsed))
        : 3;
      changed();
    });
    const mmNote = form.createDiv({
      cls: "molbio-crispr-external-note",
      text: `Mismatch-only scan; no bulges. Checks the top ${REFERENCE_SCAN_GUIDE_LIMIT} ranked guides; use Check off-targets on any other row.`,
    });
    this.mismatchRows = [mmRow, mmNote];
    this.refreshReferenceControls();

    form.createEl("h4", { text: "Results", cls: "molbio-primer-section-header" });
    const resultsRow = form.createDiv({ cls: "molbio-crispr-control-row" });
    resultsRow.createSpan({ text: "Max rows" });
    const maxInput = resultsRow.createEl("input", {
      cls: "molbio-primer-input-sm",
      attr: {
        type: "number",
        min: "1",
        max: "1000",
        step: "10",
        "aria-label": "Maximum guide results",
      },
    }) as HTMLInputElement;
    maxInput.value = String(this.maxResults);
    maxInput.addEventListener("change", () => {
      const parsed = parseInt(maxInput.value, 10);
      // Clamp to [1, 1000] so a user typing `-5` or `0` doesn't drift between
      // the visible input and the actual scan size.
      const clamped = Number.isFinite(parsed) && parsed > 0
        ? Math.min(1000, parsed)
        : 50;
      this.maxResults = clamped;
      if (String(clamped) !== maxInput.value) maxInput.value = String(clamped);
      changed();
    });

    const scanRow = form.createDiv({ cls: "molbio-crispr-scan-row" });
    this.scanBtn = scanRow.createEl("button", {
      text: "Scan guides",
      cls: "mod-cta molbio-crispr-scan-btn",
      // aria-live so screen readers announce the "Scanning N / M…" progress
      // label as the scan proceeds, not just the initial "Scanning…" state.
      attr: { type: "button", "aria-live": "polite", "aria-atomic": "true" },
    }) as HTMLButtonElement;
    this.scanBtn.addEventListener("click", () => { void this.runScan(); });

    // Cancel button is hidden by default. It becomes visible only while a
    // scan is in flight so users can abort a long off-target scan without
    // closing the modal. The abort actually stops compute via AbortSignal —
    // see findCrisprGuidesAsync() in src/plasmid/crispr.ts.
    this.cancelScanBtn = scanRow.createEl("button", {
      text: "Cancel",
      cls: "molbio-action-btn molbio-crispr-cancel-btn",
      attr: { type: "button" },
    }) as HTMLButtonElement;
    this.cancelScanBtn.hide();
    this.cancelScanBtn.addEventListener("click", () => {
      this.activeScanController?.abort();
    });
    // Calm banner: option edits keep the visible results and only ask for a rescan.
    this.staleEl = scanRow.createSpan({
      cls: "molbio-crispr-stale",
      text: "Settings changed — rescan",
      attr: { role: "status" },
    });
    this.staleEl.hide();
    this.formErrorEl = form.createDiv({ cls: "molbio-crispr-form-error", attr: { role: "alert" } });

    this.refreshCustomControls();
  }

  private buildModuleTools(parent: HTMLElement): void {
    const section = parent.createEl("details", { cls: "molbio-crispr-external molbio-crispr-external-details" });
    const summary = section.createEl("summary", { cls: "molbio-crispr-external-summary" });
    summary.createSpan({ text: "Local CRISPR modules" });
    summary.createSpan({
      cls: "molbio-crispr-external-summary-meta",
      text: "Optional genome-aware adapters",
    });
    section.createDiv({
      cls: "molbio-crispr-external-note",
      text: "Reviewed adapters for genome-aware scoring.",
    });

    const moduleRow = section.createDiv({ cls: "molbio-crispr-module-row" });
    this.moduleSelect = moduleRow.createEl("select", {
      cls: "molbio-crispr-module-select",
      attr: { "aria-label": "CRISPR local module" },
    }) as HTMLSelectElement;
    this.moduleRunBtn = moduleRow.createEl("button", {
      text: "Run",
      cls: "molbio-action-btn molbio-crispr-module-run-btn",
      attr: {
        type: "button",
        "aria-label": "Run selected CRISPR local module",
      },
    }) as HTMLButtonElement;
    this.moduleRunBtn.addEventListener("click", () => void this.runSelectedModule());
    moduleRow.createEl("button", {
      text: "Modules",
      cls: "molbio-action-btn",
      attr: { type: "button" },
    }).addEventListener("click", () => {
      executeWorkbenchCommand(this.app, "open-module-manager", "Open Module Manager from the command palette.");
    });

    const quickAdd = section.createDiv({ cls: "molbio-crispr-quick-add" });
    for (const recipe of CRISPR_RECIPE_BUTTONS) {
      quickAdd.createEl("button", {
        text: recipe.label,
        attr: { "aria-label": `Add ${recipe.label} module draft`, type: "button" },
        cls: "molbio-action-btn",
      }).addEventListener("click", () => {
        void this.addRecipeDraft(recipe.id);
      });
    }

    this.moduleStatusEl = section.createDiv({ cls: "molbio-crispr-module-status" });
    this.refreshModuleList();
  }

  private refreshCustomControls(): void {
    const custom = this.profileId === "custom-cas9";
    this.customPamRow.style.display = custom ? "" : "none";
    this.customGuideLengthRow.style.display = custom ? "" : "none";
    if (this.scoringSelect) {
      this.scoringSelect.disabled = this.profileId !== "spcas9-ngg";
      for (const attr of ["title", "aria-description"]) this.scoringSelect.setAttribute(attr, this.scoringSelect.disabled ? "CRISPRater ranking applies to SpCas9 NGG guides." : "");
      if (this.scoringSelect.disabled) this.scoringMethod = "local";
      this.scoringSelect.value = this.scoringMethod;
    }
  }

  /** Hide the mismatch controls while no reference genome is selected. */
  private refreshReferenceControls(): void {
    for (const el of this.mismatchRows) el.style.display = this.offTargetGenomeId === "none" ? "none" : "";
  }

  /** An option changed: keep the visible results and ask for a rescan instead of wiping them. */
  private markSettingsChanged(): void {
    this.settingsStale = true;
    this.formErrorEl?.empty();
    if (this.staleEl && (this.scanned || this.activeScanController)) this.staleEl.style.removeProperty("display");
  }

  /** The 1-based inclusive region guides must touch, or null for the whole record. Throws a user-facing message. */
  private targetRegion(): { start: number; end: number; label: string } | null {
    if (this.targetMode === "whole") return null;
    const length = this.plasmid.sequence?.length ?? 0;
    const circular = this.plasmid.topology === "circular";
    if (this.targetMode === "feature") {
      const feature = this.plasmid.features?.[this.targetFeatureIndex];
      if (!feature) throw new Error("Choose a feature to target.");
      // A feature across the origin of a circular plasmid has start > end; guides on either side of it count.
      if (feature.start > feature.end && !circular) throw new Error(`${feature.name} runs past the end of a linear sequence; target a start..end range instead.`);
      return { start: feature.start, end: feature.end, label: `${feature.name} (${feature.start.toLocaleString()}..${feature.end.toLocaleString()})` };
    }
    const { rangeStart: start, rangeEnd: end } = this;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > length || (start > end && !circular)) {
      throw new Error(circular
        ? `Enter a start and end between 1 and ${length.toLocaleString()}. A start after the end crosses the origin.`
        : `Enter a start and end between 1 and ${length.toLocaleString()}, start first.`);
    }
    return { start, end, label: `${start.toLocaleString()}..${end.toLocaleString()}` };
  }

  private async runScan(): Promise<void> {
    if (!this.plasmid.sequence) return;
    let region: ReturnType<CrisprGuideModal["targetRegion"]>;
    try {
      region = this.targetRegion();
    } catch (err) {
      this.formErrorEl.setText(err instanceof Error ? err.message : String(err));
      return;
    }
    this.formErrorEl.empty();

    // If a previous scan is still running (user double-clicked), abort it
    // before starting a new one so we don't have two scans racing onto the
    // same DOM nodes.
    this.activeScanController?.abort();
    this.activeGuideScanController?.abort();
    this.activeOffTargetController?.abort();
    this.activeOffTargetController = null;
    this.abortRowOffTargetChecks();
    const scanGeneration = ++this.scanGeneration;
    this.currentGuides = [];
    this.currentTotalCandidates = 0;
    this.settingsStale = false;
    this.scanned = false;
    this.staleEl.hide();
    this.scanSettings = { genomeId: this.offTargetGenomeId, maxMismatches: this.offTargetMaxMismatches };
    this.referenceEngine = null;
    this.referenceMs = 0;
    this.referenceBusy = false;
    this.referenceSlots.clear();

    this.resultsEl.empty();
    // Reserve the results height now (scan started) so the
    // progress→table swap doesn't jump. The modal opened compact; from here it
    // expands. (Persists across later resultsEl.empty() calls — empty() clears
    // children, not the element's own class.)
    this.resultsEl.addClass("molbio-crispr-results-reserve");
    this.countEl.empty();
    this.offTargetResultsByGuideId.clear();
    // Disabling the focused Scan button would drop focus to the page, so Cancel
    // takes it only in that case; focus the user placed elsewhere stays put.
    const scanHadFocus = this.scanBtn.ownerDocument.activeElement === this.scanBtn;
    this.scanBtn.disabled = true;
    this.scanBtn.textContent = "Scanning…";
    this.cancelScanBtn.style.removeProperty("display");
    this.cancelScanBtn.disabled = false;

    const controller = new AbortController();
    this.activeScanController = controller;
    if (scanHadFocus) {
      window.requestAnimationFrame(() => {
        if (this.activeScanController === controller && this.cancelScanBtn.isConnected) this.cancelScanBtn.focus();
      });
    }

    // Throttle progress label updates: we get a callback every yieldEvery
    // positions (default 200) from the scanner, but we only want to repaint
    // the button label every ~80 ms so the text stays readable instead of
    // strobing. The latest progress is always reflected on the next paint.
    let lastLabelPaintMs = 0;
    const onProgress = (done: number, total: number): void => {
      const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
      if (done < total && now - lastLabelPaintMs < 80) return;
      lastLabelPaintMs = now;
      this.scanBtn.textContent = total > 0
        ? `Scanning ${done.toLocaleString()} / ${total.toLocaleString()}…`
        : "Scanning…";
    };

    try {
      const result = await findCrisprGuidesAsync(this.plasmid.sequence, {
        profile: this.profileId === "custom-cas9"
          ? makeCustomCas9Profile(this.customPam, this.customGuideLength)
          : undefined,
        profileId: this.profileId === "custom-cas9" ? undefined : this.profileId,
        topology: this.plasmid.topology,
        // A target is applied after ranking, so rank the whole record first.
        maxResults: region ? 1_000 : this.maxResults,
        scoringMethod: this.scoringMethod,
        // Small plasmids finish faster in one bounded pass; background
        // Electron renderers can clamp setTimeout(0) yields to ~1s each.
        yieldEvery: crisprYieldEvery(this.plasmid.sequence.length),
        onProgress,
        signal: controller.signal,
      });
      // An abort between the last yield and resolve drops the result. A small plasmid scans in one pass, so a
      // Cancel lands here: the catch shows "Scan cancelled." unless a newer scan replaced this one.
      controller.signal.throwIfAborted();
      const view: ScanView = region
        ? (() => {
          const inRegion = result.guides.filter((guide) => guideInRegion(guide, region));
          const guides = inRegion.slice(0, this.maxResults);
          return { ...result, guides, returnedCandidates: guides.length, totalCandidates: inRegion.length, region,
            partial: result.totalCandidates > result.guides.length ? result.totalCandidates : 0 };
        })()
        : result;
      this.currentGuides = view.guides;
      this.currentTotalCandidates = view.totalCandidates;
      const referenceStatus = this.renderResults(view);
      // The form is taller than a short modal viewport. Reveal the result
      // summary after a successful scan so the visible response matches the
      // button the user just pressed instead of leaving every result below the
      // docked footer. Do not steal focus; keyboard users remain on Scan while
      // the scroll position advances to the new content.
      const renderedGuides = view.guides;
      window.requestAnimationFrame(() => {
        if (
          this.countEl.isConnected
          && this.currentGuides === renderedGuides
        ) {
          scrollIntoViewRespectingMotion(this.countEl, {
            behavior: "smooth",
            block: "start",
            inline: "nearest",
          });
        }
      });

      // Off-target scan runs async after the local results render so we
      // never block the modal first paint. The scan is gated behind the
      // genome dropdown ("None" by default → no work).
      if (this.scanSettings.genomeId !== "none" && view.guides.length > 0) {
        void this.runOffTargetScan(view, referenceStatus, scanGeneration);
      }
    } catch (err) {
      // Skip DOM writes if the user closed the modal mid-scan (resultsEl is
      // now detached) or if a newer scan has already started — both cases
      // are fine, the result is just discarded.
      if (this.activeScanController === controller && this.contentEl.isConnected) {
        const cancelled = controller.signal.aborted;
        const message = cancelled ? "Scan cancelled." : err instanceof Error ? err.message : String(err);
        this.resultsEl.createDiv({ cls: "molbio-crispr-empty", text: message });
        // The results area is not a live region, so a cancel is also announced.
        if (cancelled) this.announce(message);
      }
    } finally {
      // Only the still-active scan should restore the scan button + hide
      // Cancel. A superseded scan (controller B started, A still finishing)
      // would otherwise race B's "Scanning N/M…" label back to "Scan guides".
      if (this.activeScanController === controller) {
        this.activeScanController = null;
        const cancelHadFocus = this.cancelScanBtn.ownerDocument.activeElement === this.cancelScanBtn;
        this.scanBtn.disabled = false;
        this.scanBtn.textContent = "Scan guides";
        this.cancelScanBtn.hide();
        if (cancelHadFocus) this.scanBtn.focus();
      }
    }
  }

  /** Why the packaged reference cannot check these guides, or "" when it can. */
  private referenceLimit(profile: FindCrisprGuidesResult["profile"], guides: readonly CrisprGuideCandidate[]): string {
    if (profile.flankKind === "none") return "Packaged reference scanning requires a PAM/PFS profile.";
    const targetLength = guides[0]?.targetDna?.length ?? profile.guideLength;
    if (targetLength > 30) return `Packaged reference scanning supports targets up to 30 nt. This profile uses ${targetLength} nt.`;
    const pam = profile.flankMotif ?? "";
    if (pam.length > 8) return `Packaged reference scanning supports PAM/PFS motifs up to 8 bases. This profile uses ${pam.length}.`;
    return "";
  }

  private abortRowOffTargetChecks(): void {
    if (!this.activeRowOffTargetControllers) return;
    for (const controller of this.activeRowOffTargetControllers) {
      controller.abort();
    }
    this.activeRowOffTargetControllers.clear();
  }

  /**
   * Run the packaged-reference off-target scan for the top-ranked guides and
   * paint each result into its guide's row.
   *
   * Uses the engine's async batch worker path when available so genome scans
   * never block the main thread, with automatic fallback to synchronous search.
   */
  private async runOffTargetScan(
    localResult: FindCrisprGuidesResult,
    status: HTMLElement,
    scanGeneration = this.scanGeneration,
  ): Promise<void> {
    const { genomeId, maxMismatches } = this.scanSettings;
    const referenceName = (BUNDLED_GENOMES.find((g) => g.id === genomeId)?.label ?? genomeId)
      .replace(/\s*\(~[^)]*\)$/, "");
    const shown = localResult.guides.length;
    const noChecks = `0 of ${shown} shown guide${shown === 1 ? "" : "s"} checked.`;
    this.referenceStatusEl = status;
    this.referenceGuides = new Map(localResult.guides.map((guide, i) => [guide.id, { guide, rank: i + 1 }]));
    this.referenceBlocker = this.referenceLimit(localResult.profile, localResult.guides);
    this.referencePam = localResult.profile.flankMotif;
    this.referenceBusy = true;
    this.activeOffTargetController?.abort();
    const offTargetController = new AbortController();
    this.activeOffTargetController = offTargetController;
    const stop = (text: string): void => {
      this.referenceBusy = false;
      status.setText(text);
      this.paintReferenceSlots();
    };
    if (this.referenceBlocker) return stop(`${this.referenceBlocker} ${noChecks}`);

    status.setText(`Loading the ${referenceName} reference index… ${noChecks}`);
    let engine: OffTargetEngine;
    try {
      engine = await loadOffTargetEngine(this.app, genomeId);
    } catch (err) {
      if (scanGeneration !== this.scanGeneration || offTargetController.signal.aborted) return;
      return stop(err instanceof OffTargetIndexNotFoundError
        ? `The first-use reference index download failed. ${noChecks} Check network access and retry.`
        : `Reference engine failed to load. ${noChecks} ${err instanceof Error ? err.message : String(err)}`);
    }
    if (scanGeneration !== this.scanGeneration || offTargetController.signal.aborted) return;
    this.referenceEngine = engine;

    const topN = Math.min(REFERENCE_SCAN_GUIDE_LIMIT, localResult.guides.length);
    status.setText(
      `Checking the top ${topN} of ${shown} shown guides against ${engine.organism} (${engine.genomeSize.toLocaleString()} bp, ≤${maxMismatches} mismatches)…`,
    );

    // Run all top-N guide queries as a single off-thread batch when the engine
    // supports it; fall back to a sequential loop otherwise. Results are kept
    // only when the whole batch succeeds.
    const topGuides = localResult.guides.slice(0, topN);
    const rows: Array<{ guide: CrisprGuideCandidate; result: OffTargetSearchResult }> = [];
    let totalMs = 0;
    try {
      if (typeof engine.searchBatch === "function") {
        // The reference engine matches protospacers/targets (identical to
        // guideDna for Cas9; target orientation rather than antisense crRNA for Cas13).
        const queries = topGuides.map((guide) => ({
          guide: guide.targetDna,
          pam: this.referencePam,
          maxMismatches,
        }));
        const results = await engine.searchBatch(queries, offTargetController.signal);
        if (scanGeneration !== this.scanGeneration || offTargetController.signal.aborted) return;
        for (let i = 0; i < topGuides.length; i++) {
          const result = results[i];
          rows.push({ guide: topGuides[i], result });
          totalMs += result.scanMs;
        }
      } else {
        for (let i = 0; i < topN; i++) {
          const guide = topGuides[i];
          const result = engine.search(guide.targetDna, this.referencePam, maxMismatches);
          rows.push({ guide, result });
          totalMs += result.scanMs;
        }
      }
    } catch (err) {
      if (
        scanGeneration !== this.scanGeneration
        || offTargetController.signal.aborted
        || (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      const completed = typeof (err as { completedCount?: unknown })?.completedCount === "number"
        ? (err as { completedCount: number }).completedCount
        : rows.length;
      const progress = completed > 0
        ? `Stopped after ${completed} of ${topN} planned checks. Partial results were discarded.`
        : noChecks;
      return stop(`Reference scan failed. ${progress} ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (this.activeOffTargetController === offTargetController) {
        this.activeOffTargetController = null;
      }
    }
    if (scanGeneration !== this.scanGeneration || offTargetController.signal.aborted) return;
    for (const { guide, result } of rows) this.offTargetResultsByGuideId.set(guide.id, result);
    this.referenceMs = totalMs;
    this.referenceBusy = false;
    this.paintReferenceSlots();
    this.updateReferenceStatus();
  }

  /** Coverage line: counts across every guide checked so far, whether by the scan or a row button. */
  private updateReferenceStatus(): void {
    const status = this.referenceStatusEl;
    if (!status) return;
    let checked = 0;
    let totalHits = 0;
    let onTarget = 0;
    for (const [id, { guide }] of this.referenceGuides) {
      const result = this.offTargetResultsByGuideId.get(id);
      if (!result) continue;
      checked++;
      totalHits += result.hits.length;
      // Every hit is a reference hit. Only a guide's own locus, where the
      // plasmid is known to be the reference, counts as on-target.
      if (summarizeReferenceHits(guide, result.hits, result.chromosomes, this.plasmid?.genbank).own) onTarget++;
    }
    const shown = this.referenceGuides.size;
    const rest = totalHits - onTarget;
    const hitWord = (n: number): string => `reference hit${n === 1 ? "" : "s"}`;
    const counts = onTarget > 0
      ? `${onTarget.toLocaleString()} on-target and ${rest.toLocaleString()} other ${hitWord(rest)}`
      : `${totalHits.toLocaleString()} ${hitWord(totalHits)}`;
    const notChecked = shown - checked;
    status.setText(
      `Scan complete: ${counts} across ${checked} of ${shown} shown guide${shown === 1 ? "" : "s"} in ${this.referenceMs.toFixed(1)} ms.`
      + (notChecked > 0 ? ` ${notChecked} lower-ranked guide${notChecked === 1 ? " was" : "s were"} not checked.` : ""),
    );
  }

  private paintReferenceSlots(): void {
    for (const id of this.referenceSlots?.keys() ?? []) this.paintReferenceSlot(id);
  }

  /** Fill one row's reference cell: its result, a pending note, or an unchecked note with a Check button. */
  private paintReferenceSlot(id: string): void {
    const slot = this.referenceSlots?.get(id);
    const info = this.referenceGuides?.get(id);
    if (!slot || !info) return;
    slot.empty();
    const result = this.offTargetResultsByGuideId.get(id);
    if (result) return this.renderReferenceHits(slot, { guide: info.guide, result, originalRank: info.rank });
    if (this.referenceBusy && info.rank <= REFERENCE_SCAN_GUIDE_LIMIT) {
      slot.createDiv({ cls: "molbio-crispr-subtle", text: "Reference check pending…" });
      return;
    }
    const line = slot.createDiv({ cls: "molbio-crispr-subtle molbio-crispr-reference-unchecked", text: "Not checked against the reference" });
    if (this.referenceBusy || this.referenceBlocker) return;
    const button = line.createEl("button", {
      text: "Check off-targets",
      cls: "molbio-action-btn molbio-crispr-reference-check-btn",
      attr: { type: "button", "aria-label": `Check off-targets for guide ${info.rank}` },
    }) as HTMLButtonElement;
    button.addEventListener("click", () => { void this.checkGuideReference(id, button); });
  }

  /** Check one more guide against the reference the visible rows were scanned with. */
  private async checkGuideReference(id: string, button: HTMLButtonElement): Promise<void> {
    const info = this.referenceGuides.get(id);
    if (!info) return;
    const generation = this.scanGeneration;
    const { genomeId, maxMismatches } = this.scanSettings;
    const rowController = new AbortController();
    const controllers = (this.activeRowOffTargetControllers ??= new Set());
    controllers.add(rowController);
    await withBusyButton(button, "Checking…", async () => {
      try {
        const engine = this.referenceEngine ?? await loadOffTargetEngine(this.app, genomeId);
        if (generation !== this.scanGeneration || rowController.signal.aborted) return;
        this.referenceEngine = engine;
        let result: OffTargetSearchResult;
        if (typeof engine.searchBatch === "function") {
          const [batchResult] = await engine.searchBatch(
            [{ guide: info.guide.targetDna, pam: this.referencePam, maxMismatches }],
            rowController.signal,
          );
          if (generation !== this.scanGeneration || rowController.signal.aborted) return;
          result = batchResult;
        } else {
          result = engine.search(info.guide.targetDna, this.referencePam, maxMismatches);
        }
        this.offTargetResultsByGuideId.set(id, result);
        this.referenceMs += result.scanMs;
        this.paintReferenceSlot(id);
        this.updateReferenceStatus();
      } catch (err) {
        if (
          generation !== this.scanGeneration
          || rowController.signal.aborted
          || (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        this.referenceSlots.get(id)?.createDiv({
          cls: "molbio-crispr-form-error",
          text: `Reference check failed. ${err instanceof Error ? err.message : String(err)}`,
          attr: { role: "alert" },
        });
      } finally {
        controllers.delete(rowController);
      }
    });
  }

  /** Key to the glyphs, and what the mismatch counts mean. */
  private renderReferenceLegend(parent: HTMLElement): void {
    const legend = parent.createDiv({ cls: "molbio-crispr-note molbio-crispr-legend" });
    legend.createSpan({ text: "Specificity: ● High · ◐ Medium · ○ Low." });
    const mm = Array.from({ length: this.scanSettings.maxMismatches + 1 }, (_, n) => n).join("·");
    legend.createSpan({ text: ` MM ${mm}: reference hits with that many mismatches.` });
  }

  /** One guide's reference result inside its row: specificity tier, mismatch counts, and an expandable list of loci. */
  private renderReferenceHits(
    parent: HTMLElement,
    { guide, result, originalRank }: { guide: CrisprGuideCandidate; result: OffTargetSearchResult; originalRank: number },
  ): void {
    const maxMm = this.scanSettings.maxMismatches;
    const { own, others, bins, tier, label } = summarizeReferenceHits(guide, result.hits, result.chromosomes, this.plasmid?.genbank);
    const line = parent.createDiv({ cls: "molbio-crispr-reference-line" });
    const glyphCell = line.createSpan({ cls: "molbio-crispr-offtarget-glyph" });
    glyphCell.createSpan({
      cls: `molbio-crispr-offtarget-glyph-mark molbio-crispr-offtarget-glyph-mark--${tier}`,
      text: tier === "ok" ? "●" : tier === "warn" ? "◐" : "○",
    });
    glyphCell.setAttribute("aria-label", label);
    line.createSpan({ cls: "molbio-crispr-reference-tier", text: tier === "ok" ? "High" : tier === "warn" ? "Medium" : "Low" });
    this.renderMismatchSparkline(line.createSpan({ cls: "molbio-crispr-offtarget-spark" }), bins, maxMm);

    const top = others[0] ?? own;
    if (!top) {
      line.createSpan({ cls: "molbio-crispr-subtle", text: "No reference hits" });
      return;
    }
    // The engine's `pos` is 0-based; the guide's own range ("Guide target") is 1-based.
    const site = (h: OffTargetHit): string => `${h.chrom}:${(h.pos + 1).toLocaleString()} (${h.strand})`;
    const details = parent.createEl("details", { cls: "molbio-crispr-reference-details" });
    details.createEl("summary", {
      text: others.length > 0
        ? `${others.length} other hit${others.length === 1 ? "" : "s"}${own ? " + on-target" : ""}`
        : "On-target only",
    });
    details.createDiv({
      cls: "molbio-crispr-offtarget-top-pos",
      text: top === own ? `On-target ${site(top)}` : site(top),
    });
    const align = details.createDiv({ cls: "molbio-crispr-offtarget-top-align" });
    this.renderCaseFoldedProtospacer(align, guide.targetDna || guide.guideDna, top.protospacer);
    align.createSpan({ cls: "molbio-crispr-offtarget-pam", text: ` + ${top.pamSeq}` });
    align.createSpan({
      cls: "molbio-crispr-offtarget-mm-label",
      text: top === own ? " (on-target)" : ` (${top.mismatches}mm)`,
    });
    if (own && top !== own) details.createDiv({ cls: "molbio-crispr-offtarget-top-pos", text: `On-target ${site(own)}` });
    for (const hit of others.slice(1, 6)) {
      details.createDiv({ cls: "molbio-crispr-locus", text: `${site(hit)} · ${hit.mismatches}mm` });
    }
    if (others.length > 6) details.createDiv({ cls: "molbio-crispr-subtle", text: `${others.length - 6} more in the TSV` });
    details
      .createEl("button", { text: "Copy TSV", cls: "molbio-action-btn", attr: { type: "button" } })
      .addEventListener("click", () => {
        this.copyToClipboard(this.offTargetHitsAsTsv(guide, result), `Reference hits for guide #${originalRank} copied`);
      });
  }

  /**
   * Render one sparkline cell for each requested mismatch bucket (0..5). Cells
   * with zero hits show a "·" placeholder; non-zero cells get a colored tint
   * keyed to off-target severity (0 = red/bad, 1-2 = amber/warn, 3-5 = green/ok).
   */
  private renderMismatchSparkline(
    parent: HTMLElement,
    bins: Map<number, number>,
    maxMm: number,
  ): void {
    const buckets = Math.min(6, Math.max(1, maxMm + 1));
    for (let mm = 0; mm < buckets; mm++) {
      const count = bins.get(mm) ?? 0;
      const severity = mm === 0 ? "bad" : mm <= 2 ? "warn" : "ok";
      const cell = parent.createSpan({
        cls: [
          "molbio-crispr-mm-cell",
          `molbio-crispr-mm-cell--mm${mm}`,
          `molbio-crispr-mm-cell--${severity}`,
          count === 0 ? "molbio-crispr-mm-cell--empty" : "molbio-crispr-mm-cell--hit",
        ].join(" "),
      });
      cell.createSpan({
        cls: "molbio-crispr-mm-cell-count",
        text: count === 0 ? "·" : String(count),
      });
      cell.setAttribute(
        "aria-label",
        `${count} hit${count === 1 ? "" : "s"} at ${mm} mismatch${mm === 1 ? "" : "es"}`,
      );
    }
  }

  /**
   * Walk the guide and protospacer together; emit uppercase spans for
   * matching positions and lowercase `--mismatch` spans for diverging
   * positions so mismatches stand out inline.
   */
  private renderCaseFoldedProtospacer(
    parent: HTMLElement,
    guide: string,
    protospacer: string,
  ): void {
    const code = parent.createEl("code", { cls: "molbio-crispr-offtarget-protospacer" });
    const G = guide.toUpperCase();
    const P = protospacer.toUpperCase();
    const len = Math.max(G.length, P.length);
    for (let i = 0; i < len; i++) {
      const g = G[i] ?? "-";
      const p = P[i] ?? "-";
      if (g === p) {
        code.createSpan({ text: p });
      } else {
        code.createSpan({
          cls: "molbio-crispr-offtarget-protospacer-mismatch",
          text: p.toLowerCase(),
        });
      }
    }
  }

  private offTargetHitsAsTsv(
    guide: CrisprGuideCandidate,
    result: OffTargetSearchResult,
  ): string {
    const head = [
      "search_dna",
      "pam",
      "chrom",
      "pos",
      "strand",
      "mismatches",
      "protospacer",
      "pam_seq",
    ].join("\t");
    const body = result.hits
      .map((h) =>
        [
          guide.targetDna || guide.guideDna,
          result.pam,
          h.chrom,
          String(h.pos),
          h.strand,
          String(h.mismatches),
          h.protospacer,
          h.pamSeq,
        ].join("\t"),
      )
      .join("\n");
    return `${head}\n${body}`;
  }

  private renderResults(result: ScanView): HTMLElement {
    this.resultsEl.empty();
    this.referenceSlots = new Map();
    this.referenceGuides = new Map();
    const reference = this.scanSettings.genomeId !== "none";
    this.referenceBusy = reference && result.guides.length > 0;
    this.referenceBlocker = reference ? this.referenceLimit(result.profile, result.guides) : "";
    this.scanned = true;
    if (this.staleEl) this.staleEl.style.display = this.settingsStale ? "" : "none";
    // The scope is stated beside the counts: the whole record, or the target the guides must touch.
    const topology = this.plasmid?.topology ? `, ${this.plasmid.topology}` : "";
    const length = `${result.sequenceLength.toLocaleString()} bp${topology}`;
    const { region } = result;
    this.countEl.setText(
      `${region ? `Target ${region.label} searched in a ${length} record` : `Whole record searched (${length})`}`
      + ` · ${result.totalCandidates.toLocaleString()} candidates · ${result.returnedCandidates.toLocaleString()} shown · ${result.profile.system === "cas13" ? "RNA" : "DNA"}.`
      + (result.partial ? ` Only the 1,000 top-ranked of ${result.partial.toLocaleString()} record candidates were searched.` : ""),
    );

    const note = this.resultsEl.createDiv({ cls: "molbio-crispr-note" });
    note.setText(
      this.scoringMethod === "crisprater"
        ? "Score: CRISPRater raw value (crisprScore-compatible, source 1.14.0), not the 0–100 local score. Higher raw scores rank first; these are not probabilities. A dash means the guide is not 20 unambiguous A/C/G/T bases, so it has no score and ranks after scored guides. Runs locally without R. Verify off-targets before ordering."
        : "Score: local sequence-quality heuristic, 0–100, from the guide's own sequence (GC, runs, self-complementarity and, for Cas9, a G start) and its seed repeats within this record. It is not an on-target efficiency prediction. Verify off-targets before ordering.",
    );
    // Reference coverage: only a selected genome is ever searched. Rows without
    // a result say so and offer a Check off-targets button.
    const referenceStatus = this.resultsEl.createDiv({
      cls: !reference
        ? "molbio-crispr-note molbio-crispr-reference-coverage"
        : "molbio-crispr-note molbio-crispr-reference-coverage molbio-crispr-offtarget-status",
      attr: { role: "status" },
      text: !reference
        ? "No reference genome selected: no guide was checked against a genome, and seed counts cover this record only."
        : result.guides.length === 0
          ? "Reference check skipped because the local scan returned no guides."
          : "Reference check pending.",
    });
    if (reference && result.guides.length > 0) this.renderReferenceLegend(this.resultsEl);

    const copyAllRow = this.resultsEl.createDiv({ cls: "molbio-crispr-copy-all-row" });
    copyAllRow.createEl("button", {
      text: "Copy TSV",
      cls: "molbio-action-btn",
      attr: { type: "button", "aria-label": "Copy TSV: Copy shown CRISPR guides as TSV" },
    }).addEventListener("click", () => {
      this.copyToClipboard(this.guidesAsTsv(result.guides), "Guide TSV copied");
    });

    if (result.guides.length === 0) {
      this.resultsEl.createDiv({
        cls: "molbio-crispr-empty",
        text: "No guides matched this profile. Try a different PAM/PFS profile or custom PAM.",
      });
      return referenceStatus;
    }

    const header = this.resultsEl.createDiv({
      cls: "molbio-crispr-row molbio-crispr-row--header",
    });
    header.createSpan({ cls: "molbio-crispr-rank", text: "#" });
    header.createSpan({
      cls: "molbio-crispr-score",
      text: "Score",
      attr: { "aria-label": this.scoringMethod === "crisprater" ? "CRISPRater raw score" : "Local sequence-quality score, 0 to 100" },
    });
    header.createSpan({ cls: "molbio-crispr-strand", text: "Strand" });
    header.createSpan({ cls: "molbio-crispr-range", text: "Guide target" });
    header.createSpan({ cls: "molbio-crispr-flank", text: "PAM/PFS" });
    header.createSpan({ cls: "molbio-crispr-guide", text: "Guide" });
    header.createSpan({ cls: "molbio-crispr-actions", text: "" });

    result.guides.forEach((guide, index) => {
      this.renderGuideRow(this.resultsEl, guide, index + 1);
    });
    return referenceStatus;
  }

  private renderGuideRow(parent: HTMLElement, guide: CrisprGuideCandidate, rank: number): void {
    const row = parent.createDiv({ cls: "molbio-crispr-row" });

    row.createSpan({ cls: "molbio-crispr-rank", text: String(rank) });

    const scoreCell = row.createSpan({ cls: "molbio-crispr-score" });
    if (this.scoringMethod === "crisprater") {
      scoreCell.createSpan({ cls: "molbio-crispr-score-value", text: guide.onTargetScore ? guide.onTargetScore.value.toFixed(3) : "—" });
      scoreCell.setAttribute("aria-label", guide.onTargetScore ? `${guide.onTargetScore.method}; raw score; ${guide.onTargetScore.sourceVersion}` : "Requires 20 unambiguous DNA bases.");
    } else {
      const scoreTrack = scoreCell.createDiv({ cls: "molbio-primer-score-bar-track" });
      const scoreFill = scoreTrack.createDiv({ cls: "molbio-primer-score-bar-fill" });
      scoreFill.style.width = `${guide.score}%`;
      scoreFill.style.backgroundColor = guide.score >= 70 ? "var(--molbio-primer-score-good)"
        : guide.score >= 40 ? "var(--molbio-primer-score-warn)" : "var(--molbio-primer-score-poor)";
      scoreCell.createSpan({ cls: "molbio-crispr-score-value", text: `${guide.score}` });
      scoreCell.setAttribute("aria-label", `Local sequence-quality score ${guide.score} of 100; not a CRISPRater or efficiency score`);
    }

    const strandCell = row.createSpan({ cls: "molbio-crispr-strand" });
    strandCell.createSpan({
      cls: guide.strand === 1
        ? "molbio-crispr-strand-pill molbio-crispr-strand-pill--sense"
        : "molbio-crispr-strand-pill molbio-crispr-strand-pill--antisense",
      text: crispStrandLabel(guide.strandLabel),
    });
    strandCell.setAttribute("aria-label", `${guide.strandLabel}; ${guide.relationship}`);

    const rangeCell = row.createSpan({ cls: "molbio-crispr-range" });
    rangeCell.createDiv({ text: this.formatRange(guide.start, guide.end) });
    if (typeof guide.cutSite === "number") {
      rangeCell.createDiv({ cls: "molbio-crispr-subtle", text: `cut ~${guide.cutSite.toLocaleString()}` });
    }
    const features = this.plasmid?.features ?? [];
    if (features.length > 0) {
      const where = guideLocationLabel(features, guide);
      rangeCell.createDiv({ cls: "molbio-crispr-subtle molbio-crispr-location", text: where ? `In ${where}` : "No feature" });
    }

    const flankCell = row.createSpan({ cls: "molbio-crispr-flank" });
    flankCell.createDiv({ text: guide.flankKind === "none" ? guide.flankLabel : `${guide.flankKind} ${guide.flankSequence}` });
    if (guide.flankKind !== "none") {
      flankCell.createDiv({
        cls: "molbio-crispr-subtle",
        text: `${guide.flankStart}..${guide.flankEnd} · top ${guide.flankTopSequence}`,
      });
    }

    const guideCell = row.createSpan({ cls: "molbio-crispr-guide" });
    guideCell.createEl("code", {
      text: guide.system === "cas13" ? guide.guideRna : guide.guideDna,
    });
    guideCell.createDiv({
      cls: "molbio-crispr-subtle",
      text: `GC ${guide.gc.toFixed(0)}% · seed ${guide.localSeedMatches}`,
    });
    // Reference results land here; rows the scan did not cover say so and offer a check.
    if (this.scanSettings.genomeId !== "none") {
      this.referenceSlots.set(guide.id, guideCell.createDiv({ cls: "molbio-crispr-reference" }));
      this.referenceGuides.set(guide.id, { guide, rank });
      this.paintReferenceSlot(guide.id);
    }
    if (guide.warnings.length > 0) {
      const warn = guideCell.createDiv({ cls: "molbio-crispr-warnings" });
      for (const warning of guide.warnings.slice(0, 3)) {
        warn.createSpan({ cls: "molbio-primer-warning-badge", text: warning });
      }
    }
    if (guide.system === "cas9" && /^[ACGT]{10,40}$/.test(guide.guideDna)) this.renderOligoDesigner(guideCell, guide, rank);

    const actions = row.createSpan({ cls: "molbio-crispr-actions" });
    const copyBtn = actions.createEl("button", {
      cls: "molbio-action-btn molbio-crispr-icon-action",
      attr: { "aria-label": `Copy guide ${rank}`, type: "button" },
    });
    setIcon(copyBtn, "copy");
    copyBtn.addEventListener("click", () => {
      this.copyToClipboard(
        guide.system === "cas13" ? guide.guideRna : guide.guideDna,
        "Guide copied",
      );
    });

    const addBtn = actions.createEl("button", {
      text: this.addedGuides.has(guide.id) ? "Added" : "Feature",
      cls: "molbio-action-btn",
      attr: { "aria-label": `Add guide ${rank} as feature`, type: "button" },
    }) as HTMLButtonElement;
    if (this.addedGuides.has(guide.id)) {
      addBtn.disabled = true;
      addBtn.addClass("molbio-action-btn--added");
    }
    addBtn.addEventListener("click", () => {
      void this.handleAddFeature(guide, addBtn);
    });

    // "Save as primer" handoff so users can drop a designed
    // guide straight into Primers.md without retyping the spacer. We send
    // only the DNA spacer (no scaffold) — adding scaffolds (e.g. SpCas9
    // tracrRNA) belongs in primer design where the user picks the vendor
    // construct. Pre-fills name with the guide id and the note with the
    // source plasmid so provenance survives the handoff.
    // Use the shared handoff button styling and a clear verb label matching
    // PCR, digest, and BLAST handoffs.
    const saveBtn = actions.createEl("button", {
      text: "Primer",
      cls: "molbio-pcr-handoff-btn molbio-crispr-primer-handoff-btn",
      attr: {
        "aria-label": `Save guide ${rank} as a primer`,
        type: "button",
      },
    }) as HTMLButtonElement;
    saveBtn.addEventListener("click", () => {
      this.openSaveAsPrimer(guide, rank);
    });
  }

  /** Expandable sgRNA cloning-oligo designer; the panel is built on first open so long tables stay light. */
  private renderOligoDesigner(parent: HTMLElement, guide: CrisprGuideCandidate, rank: number): void {
    const details = parent.createEl("details", { cls: "molbio-crispr-oligo" });
    details.createEl("summary", {
      text: "Design sgRNA cloning oligos",
      cls: "molbio-crispr-oligo-summary",
      attr: { "aria-label": `Design sgRNA cloning oligos for guide ${rank}` },
    });
    let built = false;
    details.addEventListener("toggle", () => {
      if (!details.open || built) return;
      built = true;
      this.buildOligoPanel(details.createDiv({ cls: "molbio-crispr-oligo-body" }), guide, rank);
    });
  }

  private buildOligoPanel(body: HTMLElement, guide: CrisprGuideCandidate, rank: number): void {
    const id = `molbio-crispr-oligo-${rank}`;
    const row = body.createDiv({ cls: "molbio-crispr-oligo-row" });
    row.createEl("label", { text: "Vector", attr: { for: `${id}-vector` } });
    const select = row.createEl("select", {
      cls: "molbio-crispr-profile-select",
      attr: { id: `${id}-vector` },
    }) as HTMLSelectElement;
    for (const preset of SGRNA_VECTOR_PRESETS) select.createEl("option", { value: preset.id, text: preset.label });
    select.value = this.oligoVector;
    const custom = row.createSpan({ cls: "molbio-crispr-oligo-custom" });
    const overhang = (label: string, key: "top" | "bottom"): void => {
      const input = custom.createEl("input", {
        cls: "molbio-primer-input-sm",
        attr: { type: "text", spellcheck: "false", autocomplete: "off", "aria-label": label },
      }) as HTMLInputElement;
      input.value = this.oligoCustom[key];
      input.addEventListener("input", () => {
        this.oligoCustom[key] = input.value;
        paint();
      });
    };
    overhang("Top oligo 5′ overhang", "top");
    overhang("Bottom oligo 5′ overhang", "bottom");
    const alwaysRow = body.createDiv({ cls: "molbio-crispr-oligo-row" });
    const alwaysInput = alwaysRow.createEl("input", { attr: { type: "checkbox", id: `${id}-always-g` } }) as HTMLInputElement;
    alwaysInput.checked = this.oligoAlwaysG;
    alwaysRow.createEl("label", { text: "Always prepend 5′-G", attr: { for: `${id}-always-g` } });
    alwaysInput.addEventListener("change", () => {
      this.oligoAlwaysG = alwaysInput.checked;
      paint();
    });
    const out = body.createDiv({ cls: "molbio-crispr-oligo-out", attr: { "aria-live": "polite" } });
    const error = body.createDiv({ cls: "molbio-crispr-form-error", attr: { role: "alert" } });
    const actions = body.createDiv({ cls: "molbio-crispr-oligo-actions" });
    const copyBtn = actions.createEl("button", { text: "Copy oligos", cls: "molbio-action-btn", attr: { type: "button" } }) as HTMLButtonElement;
    const saveBtn = actions.createEl("button", { text: "Save pair to primer library", cls: "molbio-action-btn", attr: { type: "button" } }) as HTMLButtonElement;
    const base = `${this.plasmid.name}_${guide.nuclease}_guide${rank}`.replace(/[\s/\\:*?"<>|]+/g, "_");
    let pair: ReturnType<typeof designSgrnaOligos> | null = null;

    const paint = (): void => {
      const preset = SGRNA_VECTOR_PRESETS.find((candidate) => candidate.id === select.value) ?? SGRNA_VECTOR_PRESETS[0];
      this.oligoVector = preset.id;
      custom.style.display = preset.id === "custom" ? "" : "none";
      out.empty();
      error.empty();
      try {
        pair = designSgrnaOligos(guide.guideDna, { ...(preset.id === "custom" ? this.oligoCustom : preset), forceG: this.oligoAlwaysG });
      } catch (err) {
        pair = null;
        error.setText(err instanceof Error ? err.message : String(err));
      }
      copyBtn.disabled = saveBtn.disabled = !pair;
      if (!pair) return;
      for (const [label, sequence] of [["Top 5′→3′", pair.top], ["Bottom 5′→3′", pair.bottom]]) {
        const line = out.createDiv({ cls: "molbio-crispr-oligo-seq" });
        line.createSpan({ text: label });
        line.createEl("code", { text: sequence });
      }
      if (pair.addedG) out.createDiv({ cls: "molbio-crispr-subtle", text: "5′ G added for U6 transcription." });
      else out.createDiv({ cls: "molbio-crispr-subtle", text: "The guide already starts with G, so no 5′ G is added." });
    };
    select.addEventListener("change", paint);
    copyBtn.addEventListener("click", () => {
      if (pair) this.copyToClipboard(`${base}_oligo_F\t${pair.top}\n${base}_oligo_R\t${pair.bottom}`, "Oligos copied");
    });
    saveBtn.addEventListener("click", () => {
      if (!pair) return;
      try {
        const stats = (sequence: string) => ({ tm: parseFloat(tmNearestNeighbor(sequence).toFixed(1)), gc: parseFloat(gcContent(sequence).toFixed(1)) });
        const top = stats(pair.top);
        const bottom = stats(pair.bottom);
        const source = { templateName: this.plasmid.name, templatePath: this.file.path, bindingStart: guide.start, bindingEnd: guide.end };
        const session = this.captureModalSession();
        new SaveToLibraryDialog(this.app, pair.top, top.tm, top.gc, "forward", undefined, {
          suggestedName: `${base}_oligo_F`,
          templatePath: this.file.path,
          templateRevision: this.reviewedTemplateRevision,
          source: { ...source, strand: guide.strand },
          receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
          onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
          companion: {
            sequence: pair.bottom,
            ...bottom,
            suggestedName: `${base}_oligo_R`,
            source: { ...source, strand: guide.strand === 1 ? -1 : 1 },
          },
        }).open();
      } catch {
        notify.warn("The oligos are too short to compute a melting temperature.");
      }
    });
    paint();
  }

  /** Save the spacer by itself, with the same template guard used for the oligo pair. */
  private openSaveAsPrimer(guide: CrisprGuideCandidate, rank: number): void {
    const name = `${this.plasmid.name}_${guide.nuclease}_guide${rank}`.replace(/[\s/\\:*?"<>|]+/g, "_");
    const note = `[[${this.file.basename}]] — CRISPR guide from ${this.plasmid.name} (${guide.nuclease}, rank ${rank}, ${guide.strandLabel}, ${guide.start}..${guide.end})`;
    const primer = buildLibraryPrimerFromSelection(guide.guideDna, name, "other", note);
    new SaveToLibraryDialog(this.app, primer.sequence, primer.tm, primer.gc, "other", undefined, {
      suggestedName: name,
      suggestedNote: note,
      libraryPath: userPrimerLibraryPath(this.app, this.file.path),
      templatePath: this.file.path,
      templateRevision: this.reviewedTemplateRevision,
    }).open();
  }

  private formatRange(start: number, end: number): string {
    return `${start.toLocaleString()}..${end.toLocaleString()}`;
  }

  private guidesAsTsv(guides: CrisprGuideCandidate[]): string {
    const withOnTarget = guides.some((guide) => guide.onTargetScore);
    const rows = [
      [
        "nuclease",
        "score",
        "strand",
        "target_start",
        "target_end",
        "guide",
        "target_sequence",
        "flank_kind",
        "flank_sequence",
        "flank_start",
        "flank_end",
        "gc_percent",
        "local_seed_matches",
        "warnings",
        ...(withOnTarget ? ["on_target_method", "on_target_raw_score", "on_target_source"] : []),
      ],
    ];
    for (const guide of guides) {
      rows.push([
        guide.nuclease,
        String(guide.score),
        guide.strandLabel,
        String(guide.start),
        String(guide.end),
        guide.system === "cas13" ? guide.guideRna : guide.guideDna,
        guide.system === "cas13" ? guide.targetRna : guide.targetDna,
        guide.flankKind,
        guide.flankSequence || "none",
        guide.flankStart ? String(guide.flankStart) : "",
        guide.flankEnd ? String(guide.flankEnd) : "",
        guide.gc.toFixed(1),
        String(guide.localSeedMatches),
        guide.warnings.join("; "),
        ...(withOnTarget ? [guide.onTargetScore?.method ?? "", guide.onTargetScore ? String(guide.onTargetScore.value) : "", guide.onTargetScore?.sourceVersion ?? ""] : []),
      ]);
    }
    return rows.map((row) => row.map((cell) => cell.replace(/\t|\n/g, " ")).join("\t")).join("\n");
  }

  private refreshModuleList(): void {
    if (!this.moduleSelect || !this.moduleRunBtn || !this.moduleStatusEl) return;
    this.moduleSelect.empty();
    const modules = this.crisprModules({ enabledOnly: true });
    const drafts = this.crisprModules({ enabledOnly: false }).filter((config) => !config.enabled);
    if (modules.length === 0) {
      this.moduleSelect.createEl("option", {
        value: "",
        text: "Built-in scanner only",
      });
      this.moduleRunBtn.disabled = true;
      this.moduleStatusEl.setText(
        drafts.length > 0
          ? `${drafts.length} draft${drafts.length === 1 ? "" : "s"} off in Module Manager.`
          : "Built-in ready. Add optional drafts below.",
      );
      return;
    }
    for (const moduleConfig of modules) {
      this.moduleSelect.createEl("option", {
        value: moduleConfig.id,
        text: moduleConfig.label,
      });
    }
    this.moduleRunBtn.disabled = false;
    this.moduleStatusEl.setText(
      `${modules.length} enabled module${modules.length === 1 ? "" : "s"} available.`,
    );
  }

  private crisprModules(opts: { enabledOnly: boolean }): LocalModuleConfig[] {
    return this.moduleConfigs().filter((config) => {
      if (!this.isCrisprModule(config)) return false;
      return !opts.enabledOnly
        || isLocalModuleLocallyApproved(config, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) });
    });
  }

  private moduleConfigs(): LocalModuleConfig[] {
    return (this.pluginLike()?.settings?.moduleConfigs ?? [])
      .map((config) => normalizeLocalModuleConfig(config));
  }

  private pluginLike():
    | { settings?: { moduleConfigs?: LocalModuleConfig[] }; saveSettings?: () => Promise<void> }
    | undefined {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins as
      | Record<string, { settings?: { moduleConfigs?: LocalModuleConfig[] }; saveSettings?: () => Promise<void> }>
      | undefined;
    return getMolBioPlugin(registry);
  }

  private isCrisprModule(config: LocalModuleConfig): boolean {
    if (config.capabilities?.includes("guidescan2")
      && (config.args[0] === "enumerate" || config.capabilities.includes("genome-specificity"))) {
      return guideScanReferenceForConfig(config) !== null;
    }
    const haystack = [
      config.id,
      config.label,
      config.description,
      config.toolClass ?? "",
      config.reportKind ?? "",
      ...(config.capabilities ?? []),
    ].join(" ").toLowerCase();
    return haystack.includes("crispr")
      || haystack.includes("guide-design")
      || haystack.includes("cas9")
      || haystack.includes("cas13")
      || haystack.includes("casrx")
      || haystack.includes("pam")
      || haystack.includes("pfs");
  }

  private async addRecipeDraft(recipeId: CrisprRecipeId): Promise<void> {
    const plugin = this.pluginLike();
    if (!plugin?.settings || typeof plugin.saveSettings !== "function") {
      notify.warn("Open Module Manager from the command palette to add CRISPR recipe drafts.");
      return;
    }
    const entry = moduleRecipeCatalog(undefined, this.setupOptions).find((config) => config.id === recipeId);
    const recipe = entry?.config;
    if (!recipe) {
      notify.warn(`CRISPR recipe not found: ${recipeId}`);
      return;
    }

    const current = this.moduleConfigs();
    if (current.some((config) => config.id === recipe.id)) {
      notify.warn(`${recipe.label} is already configured. Open Module Manager to review, probe, or enable it.`);
      this.refreshModuleList();
      return;
    }

    const draft = normalizeLocalModuleConfig({
      ...recipe,
      enabled: false,
      agentEnabled: false,
      createdBy: "crispr-guide-modal",
      updatedAt: new Date().toISOString(),
    });
    const setup = entry?.setup;
    if (setup?.presetHelperId && !moduleSetupUnsupportedReason(setup, this.setupOptions.platform)) await installModulePresetHelper(setup.presetHelperId, this.setupOptions.helperRoot);
    const latest = this.moduleConfigs();
    if (latest.some((config) => config.id === recipe.id)) {
      this.refreshModuleList();
      return;
    }
    plugin.settings.moduleConfigs = [...latest, draft];
    await plugin.saveSettings?.();
    notify.ok(`Added ${draft.label} draft. Review, probe, and enable it in Module Manager.`);
    this.refreshModuleList();
  }

  private async runSelectedModule(): Promise<void> {
    const moduleId = this.moduleSelect?.value;
    const moduleConfig = this.crisprModules({ enabledOnly: true }).find((config) => config.id === moduleId);
    if (!moduleConfig) {
      notify.warn("No CRISPR module selected.");
      this.refreshModuleList();
      return;
    }
    const vaultRoot = getLocalModuleVaultRoot(this.app.vault.adapter);
    const validation = validateLocalModuleConfig(moduleConfig, { vaultRoot });
    if (!validation.ok) {
      notify.warn(validation.errors.join("; "));
      return;
    }
    if (!this.plasmid.sequence) return;
    const guideScanReference = guideScanReferenceForConfig(moduleConfig);
    const guideScanGeneration = this.scanGeneration;
    const guideScanQueries = guideScanReference
      ? this.currentGuides.filter((guide) => guide.profileId === "spcas9-ngg" && /^[ACGT]{20}$/.test(guide.targetDna))
        .slice(0, GUIDESCAN_MAX_GUIDES).map((guide) => ({ id: guide.id, spacer: guide.targetDna }))
      : undefined;
    if (guideScanQueries && (this.activeScanController || guideScanQueries.length === 0)) {
      this.moduleStatusEl.setText("Scan for SpCas9 NGG guides before running GuideScan2.");
      return;
    }
    const omittedGuides = guideScanQueries ? Math.max(0, this.currentTotalCandidates - guideScanQueries.length) : 0;
    const session = this.captureModalSession();
    this.moduleStatusEl.setText(`Running ${moduleConfig.label} on ${this.plasmid.name}…`);
    // Route through withBusyButton so aria-busy + label swap +
    // finally cleanup is consistent with every other Run button in the plugin.
    await withBusyButton(this.moduleRunBtn, "Running…", async () => {
      const controller = guideScanReference ? new AbortController() : null;
      this.activeGuideScanController = controller;
      try {
        const path = this.file.path;
        const source = await captureVaultPlasmidSource(this.app, path);
        if (this.app.vault.getAbstractFileByPath(path) !== this.file || !source.plasmid.sequence
          || source.plasmid.name !== this.plasmid.name || source.plasmid.sequence !== this.plasmid.sequence
          || source.plasmid.topology !== this.plasmid.topology) {
          throw new Error("The source note changed. Reopen CRISPR guides before running the module.");
        }
        if (!this.isModalSessionCurrent(session)) return;
        if (guideScanQueries && guideScanGeneration !== this.scanGeneration) {
          this.moduleStatusEl.setText("The guide scan changed. Run GuideScan2 on the current guides.");
          return;
        }
        const sourceRevision = captureResultSourceRevision(path, source.plasmid, "template-bases-v1");
        const sourceRange = {
          path, revision: source.revision, start: 1, end: source.plasmid.length,
          length: source.plasmid.length, selectedLength: source.plasmid.sequence.length,
          topology: source.plasmid.topology,
        };
        const text = guideScanQueries
          ? prepareGuideScanInput(guideScanQueries)
          : prepareModuleSourceInput(moduleConfig, source.plasmid.name, source.plasmid.sequence, sourceRange).text;
        const indexSnapshot = guideScanReference
          ? await captureGuideScanIndexSnapshot(guideScanReference, controller?.signal)
          : undefined;
        if (indexSnapshot) assertGuideScanIndexApproved(moduleConfig, indexSnapshot);
        if (indexSnapshot) await assertVaultPlasmidSourceCurrent(this.app, source, true);
        if (!this.isModalSessionCurrent(session)) return;
        controller?.signal.throwIfAborted();
        const result = await runLocalModuleCommand(moduleConfig, {
          text,
          filename: guideScanQueries ? "input.csv" : "input.fasta",
        }, { requireLocalApproval: true, vaultRoot, signal: controller?.signal });
        if (result.ok && indexSnapshot) await assertGuideScanIndexSnapshotCurrent(indexSnapshot);
        if (guideScanQueries) await assertVaultPlasmidSourceCurrent(this.app, source, true);
        if (!this.isModalSessionCurrent(session)) return;
        if (guideScanQueries && guideScanGeneration !== this.scanGeneration) {
          this.moduleStatusEl.setText("The guide scan changed. Run GuideScan2 on the current guides.");
          return;
        }
        let guideScanReview: GuideScanResult | undefined;
        if (result.ok && guideScanQueries && indexSnapshot) {
          const provenance = guideScanProvenanceForResult(moduleConfig, result, indexSnapshot);
          if (!provenance) throw new Error("GuideScan2 did not attest the configured reference index.");
          guideScanReview = parseGuideScanResult(result.outputText, guideScanQueries, provenance);
        }
        this.moduleStatusEl.setText(result.ok
          ? `${moduleConfig.label} completed in ${result.durationMs} ms.`
          : `${moduleConfig.label} failed.`);
        this.openModuleResult(moduleConfig, result, source, sourceRevision, guideScanReview, omittedGuides);
      } catch (err) {
        if (!this.isModalSessionCurrent(session)) return;
        if (controller?.signal.aborted) {
          this.moduleStatusEl.setText("The guide scan changed. Run GuideScan2 on the current guides.");
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.moduleStatusEl.setText(msg);
        notify.error("Run module", err);
      } finally {
        if (this.activeGuideScanController === controller) this.activeGuideScanController = null;
      }
    });
  }

  private openModuleResult(
    config: LocalModuleConfig,
    result: LocalModuleRunResult,
    source: VaultPlasmidSourceSnapshot,
    sourceRevision: ResultSourceRevision,
    guideScanReview?: GuideScanResult,
    omittedGuides = 0,
  ): void {
    const output = result.ok ? result.outputText : result.outputText || result.stderr || result.errors.join("\n");
    const review = guideScanReview && formatGuideScanReview(guideScanReview, omittedGuides);
    const publishedOutput = guideScanReview ? serializeGuideScanReview(guideScanReview) : output;
    let report: TFile | undefined;
    const modal = new BioResultModal({
      app: this.app,
      sourcePaths: [source.path],
      sourcePrivate: source.isPrivate,
      title: `${config.label} results`,
      subtitle: result.ok ? `${source.plasmid.name} · ${result.durationMs} ms` : "Module failed",
      content: review ? `${review}\n\nNormalized GuideScan2 matches\n${publishedOutput}` : output || "(no output)",
      previewChars: MODULE_PREVIEW_CHARS,
      extraActions: [{
        label: "Save report",
        cta: true,
        onClick: async (button) => {
          if (report) {
            const file = report;
            await withBusyButton(button, "Opening…", async () => {
              await this.app.workspace.getLeaf("tab").openFile(file);
              modal.close();
              this.closeNow();
            });
            return;
          }
          await withBusyButton(button, "Saving…", async () => {
            try {
              report = await saveCrisprModuleReport(this.app, {
                config, result, source, sourceRevision,
                output: review ? `${review}\n\nNormalized GuideScan2 matches\n${publishedOutput}` : publishedOutput,
              });
              notify.createdNote(report.basename, report.path);
            } catch (err) {
              if (!(err instanceof StandaloneExportCancelled)) throw err;
            }
          });
          if (report) button.setText("Open report");
        },
      }],
    });
    modal.open();
  }

  private async handleAddFeature(guide: CrisprGuideCandidate, btn: HTMLButtonElement): Promise<void> {
    if (this.addedGuides.has(guide.id)) return;
    const generation = this.scanGeneration;
    // Guard against double-click races. The `addedGuides.has` check
    // alone isn't enough because the Set is only populated after
    // vault.process resolves (50-200ms window). Disable + mark up-front, then
    // roll back on error so the user can retry.
    // This site can't use withBusyButton wholesale because the
    // success state ("Added", stays disabled) differs from the failure state
    // (re-enable + restore label). We manually add aria-busy for screen-reader support.
    const originalLabel = btn.textContent ?? "Add as feature";
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.textContent = "Adding…";
    this.addedGuides.add(guide.id);

    const prefix = `${guide.system === "cas13" ? "Cas13" : "Cas9"} guide`;
    let name = "";
    const notes = [
      guide.nuclease,
      `guide=${guide.system === "cas13" ? guide.guideRna : guide.guideDna}`,
      guide.flankKind !== "none" ? `${guide.flankKind}=${guide.flankSequence} at ${guide.flankStart}..${guide.flankEnd}` : "no required PFS",
      `score=${guide.score}`,
      ...(guide.onTargetScore ? [`onTargetMethod=${guide.onTargetScore.method}`, `onTargetRawScore=${guide.onTargetScore.value}`, `scoreSource=${guide.onTargetScore.sourceVersion}`] : []),
    ].join("; ");

    try {
      await processEditorSafeText(this.app, this.file, this.file.path, (source) => {
        if (generation !== this.scanGeneration) {
          throw new Error("The guide results changed. Review the current results before adding a feature.");
        }
        const block = extractFirstPlasmidBlock(source);
        const current = block ? parsePlasmidBlock(block) : null;
        if (!current?.ok || current.plasmid.id !== this.plasmid.id
          || computeTemplateBasesRevision(current.plasmid) !== this.reviewedTemplateRevision) {
          throw new Error("The guide source changed. Reopen the dialog and scan the current note before adding a feature.");
        }
        // Name against the note as it is now, so a reopened dialog never repeats an earlier guide's name.
        name = findUnusedGuideName(prefix, current.plasmid.features.map((feature) => feature.name));
        return insertFeatureLine(source, serializeFeatureLine({
          id: createMolBioId("mbf"),
          name,
          start: guide.start,
          end: guide.end,
          strand: guide.strand,
          type: "protein_bind",
          notes,
        }));
      });
      btn.removeAttribute("aria-busy");
      btn.textContent = "Added";
      btn.addClass("molbio-action-btn--added");
      notify.ok(`Added ${name} as feature`);
    } catch (err) {
      // Roll back so the user can retry.
      this.addedGuides.delete(guide.id);
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      btn.textContent = originalLabel;
      notify.error("Add feature", err);
    }
  }

  private copyToClipboard(text: string, successMsg: string): void {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      copyStandaloneExport(this.app, text, [this.file.path])
        .then(() => notify.ok(successMsg))
        .catch(() => notify.copyFailed("manual"));
    } else {
      notify.copyFailed("no-api");
    }
  }
}
