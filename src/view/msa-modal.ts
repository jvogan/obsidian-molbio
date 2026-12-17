import { createMsaZoom } from "./msa-zoom";
import { writeWithPrivateOwnership, MSA_VAULT_SAVE_PRIVATE_PROMPT, prepareStandaloneExport, prepareStandaloneReportSave, captureStandaloneExportPrivacy, copyStandaloneExport, StandaloneExportCancelled, StandaloneExportPrivacy } from "../standalone-export-privacy";
import { prepareMsaInputs, applyMsaInputAdjustments, suggestMsaOrientation, type MsaInputAdjustment, type MsaSequenceInput, type MsaOrientation } from "../plasmid/msa-input-preparation";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate, localDateTimeStamp } from "../util/local-date.ts";
/**
 * msa-modal.ts — Interactive multi-sequence alignment modal.
 *
 * Opens when the user runs `MolBio: MSA: Align sequences…`.
 *
 * Layout (top to bottom):
 *   1. Sequence entries list (name + sequence/plasmid selector per entry)
 *   2. "Add sequence" button
 *   3. "Align" button
 *   4. Results section: aligned sequences, conservation, consensus, identity,
 *      guide tree, copy buttons
 */

import { App, TFile, setIcon, setTooltip, type Scope } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { attemptPostCommitNavigation, revealWorkbenchFile } from "./molecular-workbench-navigation";
import { formatError, notify } from "../util/notify";
import { plural } from "../util/i18n";
import {
  MAX_MSA_TOTAL_PAIRWISE_CELLS,
  assertMsaMainThreadFallbackSafe,
  assertMsaSequenceBudgets,
  buildMsaResultFromAligned,
  computeMsaConsensus,
  computeMsaPairwiseIdentityMatrix,
  detectMsaAlphabet,
  extractMsaRegion,
  resolveMsaConfiguration,
  formatAlignedFasta,
  formatMsaAlphabetLabel,
  formatMsaIdentityMatrixCsv,
  formatClustalAln,
  formatStockholm,
  formatPhylip,
  formatNexus,
  msaColumnConservationSymbol,
  msaExportRows,
  msaSerializedArtifacts,
  msaSequenceLimits,
  verifyExternalMsaRows,
  parseAlignedFasta,
  parseClustalAln,
  parseStockholm,
  progressiveAlign,
  type MsaAlphabet,
  type MsaConsensusThreshold,
  type MsaResult,
  type MsaTreeMetadata,
} from "../plasmid/msa";
import { parseGenBank } from "../plasmid/genbank";
import { parseSnapGeneDna } from "../plasmid/snapgene";
import { confirmDialog } from "./modal-utils";
import type { AlignmentWorkerClient } from "../alignment-worker-client";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { saveMsaExportFile } from "./msa-export-file";
import { MSA_ALIGNMENT_FILE_EXTENSIONS, MAX_MSA_IMPORT_FILE_BYTES } from "./sequence-file-formats";
import { sequenceFileIsPrivate } from "./sequence-file-note";
import { computeVaultBinaryRevision } from "../vault-revision";
import { decodeSequenceText } from "./genbank-file";
import { attachNewickDrop, NEWICK_FILE_EXTENSIONS } from "./newick-file-input";
import { loadMsaVaultFastaFiles, msaPastedBases, parseMsaFastaRows, type MsaFastaRow, type MsaVaultFastaFile } from "./msa-fasta-input";
import { parseNewick, renderCladogram } from "../plasmid/phylo-render";
import { buildImportedTreeMetadata, formatNewickArtifact, inferNewickMime, type ImportedMsaTreeMetadata, type MsaTreeArtifactEntry } from "../plasmid/msa-tree";
import { computeLogoColumns, renderLogo } from "../plasmid/logo-render";
import {
  applyMsaSourceCodonSelection,
  buildMsaFrameChipStrip,
  buildMsaTranslationRows,
  clearMsaSourceCodonSelection,
  createMsaTranslationCodonCache,
  handleMsaTranslationCodonActivation,
  prepareMsaTranslationCodonCache,
  type MsaSourceCodonSelection,
  type MsaTranslationCodonCache,
  type MsaTranslationFrame,
} from "./msa-translation-overlay";
import {
  buildMsaBackendProfiles,
  getLocalModuleVaultRoot,
  isLocalModuleLocallyApproved,
  normalizeLocalModuleConfig,
  runLocalModuleCommand,
  validateLocalModuleConfig,
  type LocalModuleConfig,
  type MsaBackendProfile,
} from "../modules/local-modules";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote, buildOperationReportNotebook, renderOperationReportMarkdown } from "../plasmid/operation-report";
import { configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, generatedOutputName } from "../vault-names";
import { getMolBioPlugin } from "../plugin-id";
import { MsaTreeCompareModal, type MsaTreeReport } from "./msa-tree-compare-modal";
import { buildMsaPdf } from "../util/pdf-export";
import {
  buildMsaAlignmentSvg,
  buildMsaReportVisuals,
  collectMsaReportSidecars,
  renderMsaPdfVisuals,
  renderMsaReportSidecarEmbeds,
  renderMsaReportVisualSummary,
} from "./msa-report-visuals";
import { assertMsaSourceRevisions, msaSourceInputRevision, type MsaSourceRevision } from "../plasmid/msa-source-revisions";
import { SequenceRecoveryModal } from "./sequence-recovery-modal";
import { searchMsaVaultSources } from "./msa-source-options";
import { alignmentSearchDna, bindAlignmentOption, createAlignmentSearch, renderPastedAlignmentOption, suggestionItems } from "./alignment-row-picker";
import { bindMsaFindShortcut, createMsaFind, paintMsaFindHit } from "./msa-find";
import { clearObsidianTooltips } from "./tooltip-utils";
import { createMsaActionMenu, createMsaOverviewYielding, formatMsaBaseIdentity, formatMsaLowIdentity, formatMsaNoComparison, formatMsaPercent, formatMsaReferenceDifferences, formatMsaRowIdentity, formatMsaUncomparedOverhang, MSA_CONSENSUS_COMPARISON_NOTE, MSA_ROW_COVERAGE_NOTE, MSA_ROW_IDENTITY_NOTE, MSA_ROW_IDENTITY_WITH_GAPS_NOTE, msaAgreement, msaReadConflicts, msaBaseIdentityFraction, msaComparisonConsensus, msaComparisonNote, msaConsensusComparisonRow, msaConservationIdentity, msaConsensusWording, msaNoReferenceOrder, msaOppositeOverhangs, msaReferenceRows, msaResidueColorClass, msaResiduesThrough, msaResidueUnit, msaRowBaseIdentity, msaSourceResidueNumber, renderMsaIdentityMatrixPanel, requestMsaAlignmentTab, msaDirectComparison, type MsaColorMode, type MsaComparison, type MsaRowSource } from "./msa-result-overview";
import { formatAmbiguousPositions, msaCompareResidues, msaIsDefiniteResidue } from "../plasmid/msa-conservation";
import {
  computeMsaColumnPage,
  MSA_MODAL_DOM_CELL_BUDGET,
} from "./msa-render-budget";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface MsaInitialEntry {
  name: string;
  sequence: string;
  vaultPath?: string;
  region?: string;
  circular?: boolean;
  /** The strand the saved alignment used for this row, restored so re-aligning reproduces it. */
  orientation?: "forward" | "reverse-complement";
}

export interface MsaModalOptions {
  app: App;
  chunkSize?: number;
  /**
   * Optional worker client that runs progressiveAlign off the main thread.
   * When absent, the modal falls back to the synchronous in-thread kernel —
   * behavior is identical, but the UI may freeze on large N/L inputs. Wired
   * by the plugin to `this.alignmentClient`.
   */
  alignmentClient?: AlignmentWorkerClient;
  /** "Align with…": vault plasmid notes, FASTA files or folders to fill rows from. */
  sourcePaths?: readonly string[];
  alignmentFile?: TFile;
  /** Prefilled rows for "Edit / Re-align…" from a saved alignment tab. */
  initialEntries?: readonly MsaInitialEntry[];
  initialAlphabet?: MsaAlphabet;
  initialNoReference?: boolean;
  initialGuideTree?: string;
  /** The consensus threshold the saved alignment used. */
  initialConsensusThreshold?: MsaConsensusThreshold;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal types
// ────────────────────────────────────────────────────────────────────────────

interface SequenceEntry {
  /** User-visible row element. */
  rowEl: HTMLElement;
  nameInput: HTMLInputElement;
  /** 'manual' | 'plasmid' */
  sourceMode: "manual" | "plasmid";
  manualTextarea: HTMLTextAreaElement;
  /** Autocomplete input (in place of a plain <select>) */
  plasmidInput: HTMLInputElement;
  suggestionsEl: HTMLElement;
  recoveryEl: HTMLElement;
  /** Region sub-range input (e.g., "1..500") */
  regionInput: HTMLInputElement;
  /** Feature region shortcut populated from selected vault plasmid features. */
  featureSelect?: HTMLSelectElement;
  selectedVaultPlasmid: VaultPlasmid | null;
  /** The name a vault pick put in the Name field. */
  pickedName?: string;
  /** The vault file behind a manually editable row. */
  vaultFileSource?: MsaVaultFileSource;
  pendingVaultFastaPick?: number;
  modeSwitchBtn: HTMLButtonElement;
  moveUpBtn?: HTMLButtonElement;
  moveDownBtn?: HTMLButtonElement;
  removeBtn: HTMLButtonElement;
  /** Persistent, row-local validation feedback shown before alignment starts. */
  validationEl: HTMLElement;
  orientationSelect?: HTMLSelectElement;
  orientationHint?: HTMLElement;
  /** Circular rows may have their origin moved to match the reference. */
  circularInput?: HTMLInputElement;
  /** The source the Circular default was last taken from; a new source resets it. */
  circularSource?: string;
}

interface MsaVaultFileSource {
  revision: MsaSourceRevision;
  isPrivate: boolean;
}

interface MsaReportSourceMetadata {
  sourceNotePaths: string[];
  sourceRevisions?: MsaSourceRevision[];
  isPrivate: boolean;
  backendLabel?: string;
  backendModuleId?: string;
  /** The threshold the displayed result was built with, so a later settings change cannot rewrite it. */
  consensusThreshold?: MsaConsensusThreshold;
}

/** A report that is on disk: the note plus how many sidecar files it links. */
interface SavedMsaReport {
  file: TFile;
  sidecarCount: number;
  displayName: string;
}

/**
 * Every file one report save writes, fixed before the first write. A failed
 * save keeps its plan, so the retry resumes the same paths instead of leaving
 * the first attempt's sidecars behind as orphans.
 */
interface PlannedMsaReport {
  privacy?: StandaloneExportPrivacy;
  notePath: string;
  note: string;
  displayName: string;
  assetsFolderPath: string | null;
  sidecars: { path: string; content: string }[];
}

// ────────────────────────────────────────────────────────────────────────────
// Module-level caches (shared across all MsaModal instances)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cache of joined `molbio-msa-char ${cls} ${baseCls}` className strings.
 *
 * At N=50 × L=5000 a template literal would allocate a fresh string per
 * character (~260K `${cls} ${baseCls}` evaluations) inside the render hot
 * loop. Conservation × base-class is a tiny finite set (3 conservation tiers
 * × ~7 base classes = ~21 unique strings), so a Map lookup eliminates the
 * allocation entirely.
 *
 * Module-level instead of per-modal so re-renders / multiple modals share
 * the same warm cache.
 */
const charClassCache = new Map<string, string>();

function getCharClass(consClass: string, baseClass: string): string {
  const key = `${consClass}|${baseClass}`;
  let cached = charClassCache.get(key);
  if (cached === undefined) {
    cached = `molbio-msa-char ${consClass} ${baseClass}`;
    charClassCache.set(key, cached);
  }
  return cached;
}

/** Compact strand/origin evidence for the dialog and saved report. */
export function msaInputAdjustmentSummary(adjustment: MsaInputAdjustment): string {
  return `${adjustment.name}: ${adjustment.orientation === "reverse-complement" ? "reverse complement" : "as supplied"}`
    + (adjustment.orientationUndecided ? "; automatic orientation undecided" : "")
    + (adjustment.placementAmbiguous ? "; multiple equivalent fragment placements" : "")
    + (adjustment.rotationAmbiguous ? "; multiple equivalent circular origins" : "")
    + (adjustment.rotation ? `; rotated ${adjustment.rotation.toLocaleString("en-US")} bp` : "");
}

/** Yield to the browser so the paint+layout from the prior chunk can settle. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function normalizeChunkSize(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 60;
}

/** Reject oversized local imports before FileReader duplicates them in memory. */
function msaImportSizeError(file: Pick<File, "name" | "size">): string | null {
  if (!Number.isSafeInteger(file.size) || file.size < 0) {
    return `${file.name} has invalid size.`;
  }
  if (file.size <= MAX_MSA_IMPORT_FILE_BYTES) return null;
  return `${file.name} is too large (${file.size.toLocaleString()} bytes; limit ${MAX_MSA_IMPORT_FILE_BYTES.toLocaleString()} bytes).`;
}

/**
 * Collapse external aligner stderr to a single readable tail.
 *
 * External aligner stderr is usually a multi-line progress log followed by a
 * one-line diagnostic ("ERROR: file not found", "Killed", "exit code 1").
 * Show just the last 240 chars so the error toast stays compact but still
 * carries the actionable bit. Whitespace is normalized so multi-line stderr
 * doesn't blow up notice height.
 */
function truncateBackendStderr(stderr: string): string {
  const collapsed = stderr.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 240) return collapsed;
  return `…${collapsed.slice(-240)}`;
}

export { msaSerializedArtifacts } from "../plasmid/msa";

// ────────────────────────────────────────────────────────────────────────────
// Protein auto-detection
// ────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when the sequence looks like a protein rather than DNA/RNA.
 *
 * All DNA/RNA IUPAC ambiguity symbols count as nucleotide. Only a sequence
 * containing protein-specific symbols is treated as protein.
 */
export function isProteinSequence(seq: string): boolean {
  try {
    return detectMsaAlphabet([{ sequence: seq }]) === "protein";
  } catch {
    return false;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class MsaModal extends MolBioModal {
  private readonly chunkSize: number;
  private entries: SequenceEntry[] = [];
  /** The scientist's Reference choice; null means the first vault plasmid, else row 1. */
  private referenceEntry: SequenceEntry | null = null;
  /** "None" as the reference: rows are compared with the consensus, and their order changes nothing. */
  private noReference = false;
  /** The one reference control: a row, or none. */
  private referenceSelect: HTMLSelectElement | null = null;
  /** The last run's rows by name (external aligners may reorder), so a Reference picked in the result realigns. */
  private runEntries = new Map<string, SequenceEntry>();
  private readonly reportSourcesByResult = new WeakMap<MsaResult, MsaReportSourceMetadata>();
  /** With no reference, the row strand and origin follow: the first in the run's order. */
  private readonly noReferenceAnchors = new WeakMap<MsaResult, string>();
  private entriesContainer!: HTMLElement;
  private resultsEl!: HTMLElement;
  private modeIndicatorEl!: HTMLElement;
  private vaultPlasmids: VaultPlasmid[] = [];
  /** Vault FASTA files listed in search; picking one fills one row per record. */
  private vaultFastaFiles = new Map<string, MsaVaultFastaFile>();
  private nextEntryId = 0;
  private forcedMode: "dna" | "protein" | null = null;
  private modeToggleAutoBtn: HTMLButtonElement | null = null;
  private modeToggleDnaBtn: HTMLButtonElement | null = null;
  private modeToggleProteinBtn: HTMLButtonElement | null = null;
  private modeIconEl: HTMLElement | null = null;
  private capacityHintEl: HTMLElement | null = null;
  private settingsTreeEl: HTMLElement | null = null;
  private alignReasonEl: HTMLElement | null = null;
  private alignmentRunning = false;
  private backendSelectEl: HTMLSelectElement | null = null;
  private backendStatusEl: HTMLElement | null = null;
  private backendProfiles: MsaBackendProfile[] = [];
  private selectedBackendId = "builtin";
  private lastBackendLabel = "Built-in progressive MSA";
  private lastBackendModuleId = "builtin-msa";
  private gapOpenOverride: number | undefined = undefined;
  private gapExtendOverride: number | undefined = undefined;
  private freeEndGapsOverride: boolean | undefined = undefined;
  private consensusThreshold: MsaConsensusThreshold = "plurality";
  private thresholdSelectEl: HTMLSelectElement | null = null;
  private clearTreeBtn: HTMLButtonElement | null = null;
  private formBodyEl: HTMLElement | null = null;
  private moduleManagerObserver: MutationObserver | null = null;
  private cleanupResultListeners: (() => void) | null = null;
  private colorMode: MsaColorMode = "mismatches";
  private showMatchDots = false;
  private reportSaveInFlight = false;
  /** Reports already on disk; Open in tab and Open report note reuse them instead of saving again. */
  private readonly savedReportsByResult = new WeakMap<MsaResult, SavedMsaReport>();
  /** The one in-flight save that Save report and Save and open in tab share. */
  private readonly reportSavesByResult = new WeakMap<MsaResult, Promise<SavedMsaReport>>();
  private readonly pendingReportWritesByResult = new WeakMap<MsaResult, PlannedMsaReport>();
  private reportButtons: { result: MsaResult; save: HTMLButtonElement; openInTab: HTMLButtonElement } | null = null;
  private pdfSaveInFlight = false;
  private importedTreeNewick = "";
  private importedTreeMetadata: MsaTreeMetadata | null = null;
  private importedTreeStatusEl: HTMLElement | null = null;
  private vaultLoadStatusEl: HTMLElement | null = null;
  private vaultLoadError: string | null = null;
  /**
   * FileReader cannot be tied to an AbortSignal. Track readers explicitly so
   * closing/reopening the controller cannot let an old file selection mutate
   * the new modal session. Separate generations also make the latest import of
   * each kind win when reads or tree hashing finish out of order.
   */
  private sequenceImportGeneration = 0;
  private appliedReplacement = 0;
  private latestVaultFastaPick?: number;
  private sequenceImports?: Promise<void>;
  private alignmentOpenGeneration = 0;
  private treeImportGeneration = 0;
  private pendingGuideImport?: Promise<boolean>;
  private activeFileReaders = new Set<FileReader>();
  /**
   * Tracks the in-flight progressive alignment so closing the modal mid-run
   * (or starting a fresh alignment) aborts the prior work instead of writing
   * results into a no-longer-mounted DOM.
   */
  private abortController: AbortController | null = null;
  /**
   * In-flight Cancel button shown next to Align while alignment is running.
   * Hidden by default; toggled in
   * runAlignment(). Wired to abortController so users can stop a long-running
   * MSA without closing the entire modal.
   */
  private cancelAlignBtn: HTMLButtonElement | null = null;
  /** Progress lives in the docked controls row so it shows without scrolling. */
  private runProgress: { root: HTMLElement; bar: HTMLProgressElement; text: HTMLElement } | null = null;
  private runProgressTimer: number | null = null;
  private alignBtn: HTMLButtonElement | null = null;
  private openTabBtn: HTMLButtonElement | null = null;
  private readonly alignmentClient?: AlignmentWorkerClient;
  private readonly sourcePaths: readonly string[];
  private readonly alignmentFile?: TFile;
  private readonly initialEntries?: readonly MsaInitialEntry[];
  private readonly initialAlphabet?: MsaAlphabet;
  private readonly initialNoReference?: boolean;
  private readonly initialGuideTree?: string;
  private readonly initialConsensusThreshold?: MsaConsensusThreshold;
  /**
   * Current translation reading-frame selection for the consensus overlay.
   * Defaults to "off" so the existing render path is
   * unchanged for users who don't use the feature. Modal-local state only:
   * not persisted to vault, matches Sanger MSA behavior (per-session).
   */
  private translationFrame: MsaTranslationFrame = "off";
  private selectedSourceCodon: MsaSourceCodonSelection | null = null;
  /** Invalidates a yielded translation rebuild when the frame or results change. */
  private translationRebuildGeneration = 0;
  private cancelOverviewGesture?: () => void;
  private sourcePickerScope: Scope | null = null;
  private sourcePickerScopeActive = false;
  private suppressedSourceFocusInput: HTMLInputElement | null = null;
  private readonly openingPlasmidPath: string | undefined;

  constructor(opts: MsaModalOptions) {
    super(opts.app, { title: "Multiple-sequence alignment (MSA)" });
    this.chunkSize = normalizeChunkSize(opts.chunkSize ?? 60);
    this.alignmentClient = opts.alignmentClient;
    this.sourcePaths = opts.sourcePaths ?? [];
    this.alignmentFile = opts.alignmentFile;
    this.initialEntries = opts.initialEntries;
    this.initialAlphabet = opts.initialAlphabet;
    this.initialNoReference = opts.initialNoReference;
    this.initialGuideTree = opts.initialGuideTree;
    this.initialConsensusThreshold = opts.initialConsensusThreshold;
    this.openingPlasmidPath = resolveActivePlasmidFile(opts.app)?.path;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    // A guide tree is input for one alignment session, not a controller
    // preference. Reused modal instances must not silently apply the previous
    // session's tree after the visible status has returned to "No tree".
    this.importedTreeNewick = "";
    this.importedTreeMetadata = null;
    this.vaultLoadError = null;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-msa-modal");

    // Single delegated outside-click closer for autocomplete panels. Attached
    // once per modal open, instead of once per row (leaked on each addEntry).
    contentEl.addEventListener("click", (ev) => {
      const target = ev.target as Node;
      const wraps = contentEl.querySelectorAll<HTMLElement>(
        ".molbio-msa-autocomplete-wrap",
      );
      for (const wrap of Array.from(wraps)) {
        if (wrap.contains(target)) continue;
        const panel = wrap.querySelector<HTMLElement>(".molbio-msa-suggestions");
        if (panel) panel.hide();
        const recovery = wrap.querySelector<HTMLElement>(".molbio-msa-source-recovery");
        if (recovery) recovery.hide();
        const input = wrap.querySelector<HTMLInputElement>(".molbio-msa-plasmid-input");
        input?.setAttribute("aria-expanded", "false");
        input?.removeAttribute("aria-activedescendant");
      }
      this.syncSourcePickerScope();
    });

    this.backendProfiles = this.loadBackendProfiles();
    this.buildUI();

    // A child Scope temporarily sits above the modal's default Escape handler
    // while a combobox popup is open. DOM stopPropagation is too late for
    // Obsidian's keymap; the child scope makes the first Escape collapse the
    // picker and lets a second Escape fall back to normal modal dismissal.
    const ScopeCtor = this.scope.constructor as new (parent?: Scope) => Scope;
    this.sourcePickerScope = new ScopeCtor(this.scope);
    this.sourcePickerScope.register([], "Escape", (ev) => {
      if (this.cancelOverviewGesture) {
        ev.preventDefault();
        ev.stopPropagation();
        this.cancelOverviewGesture();
        return false;
      }
      const active = document.activeElement;
      const focusedEntry = active instanceof HTMLElement
        ? this.entries.find((candidate) => candidate.rowEl.contains(active))
        : undefined;
      const isPickerOpen = (candidate: SequenceEntry): boolean => (
        candidate.suggestionsEl.style.display !== "none"
        || candidate.recoveryEl.style.display !== "none"
      );
      // Focus can move to another row or the footer while an autocomplete is
      // still open. Escape must close the owning picker, not the focused row
      // (which may have nothing open) and never fall through to modal dismiss.
      const entry = focusedEntry && isPickerOpen(focusedEntry)
        ? focusedEntry
        : this.entries.find(isPickerOpen);
      if (!entry) return undefined;
      ev.preventDefault();
      ev.stopPropagation();
      this.suppressedSourceFocusInput = entry.plasmidInput;
      this.closeSourceMatches(entry);
      entry.plasmidInput.focus();
      return false;
    });

    if (this.alignmentFile) {
      const file = this.alignmentFile;
      this.trackReplacement(this.openAlignmentFile(file, session));
    }

    if (this.initialAlphabet) this.setForcedMode(this.initialAlphabet);
    if (this.initialNoReference) this.noReference = true;
    if (this.initialConsensusThreshold !== undefined && this.thresholdSelectEl) {
      this.consensusThreshold = this.initialConsensusThreshold;
      this.thresholdSelectEl.value = String(this.initialConsensusThreshold);
    }
    if (this.initialGuideTree?.trim()) {
      try {
        const meta = buildImportedTreeMetadata(this.initialGuideTree, [], {
          source: "imported",
          role: "imported-tree-source",
        });
        this.importedTreeNewick = meta.newick;
        this.importedTreeMetadata = meta;
        this.importedTreeStatusEl?.setText(`Loaded saved tree (${meta.leafCount} leaves)`);
        this.syncClearTreeButton();
      } catch {
        // Ignore malformed saved tree on reopen.
      }
    }
    this.updateSettingsSummary();

    const sourcePaths = this.sourcePaths ?? [];
    const startupSourceGeneration = sourcePaths.length > 0 ? ++this.sequenceImportGeneration : undefined;
    this.vaultLoadStatusEl?.setText("Loading vault suggestions.");
    void Promise.all([loadVaultPlasmids(this.app), loadMsaVaultFastaFiles(this.app).catch(() => [])])
      .then(async ([plasmids, fastaFiles]) => {
        if (!this.isModalSessionCurrent(session)) return;
        this.vaultFastaFiles = new Map(fastaFiles.map((file) => [file.path, file]));
        this.vaultPlasmids = [...plasmids, ...fastaFiles.map(fastaVaultSource)];
        this.vaultLoadError = null;
        this.updateVaultLoadStatus();
        if (this.alignmentFile) return;
        if (this.initialEntries && this.initialEntries.length > 0) {
          this.applyInitialEntries(this.initialEntries);
        } else if (sourcePaths.length > 0) await this.addSourceRows(sourcePaths, session, startupSourceGeneration);
        else this.prefillActivePlasmid(plasmids, this.openingPlasmidPath ?? resolveActivePlasmidFile(this.app)?.path);
      })
      .catch((err) => {
        if (!this.isModalSessionCurrent(session)) return;
        this.vaultLoadError = `Vault suggestions unavailable: ${formatError(err)}`;
        this.updateVaultLoadStatus();
      });
  }

  private applyInitialEntries(prefill: readonly MsaInitialEntry[]): void {
    for (const entry of this.entries) entry.rowEl.remove();
    this.entries = [];
    for (const item of prefill) {
      this.addEntry();
      const entry = this.entries[this.entries.length - 1];
      const matched = item.vaultPath
        ? this.vaultPlasmids.find((vp) => vp.path === item.vaultPath && !this.vaultFastaFiles.has(vp.path))
        : undefined;
      if (matched) {
        entry.selectedVaultPlasmid = matched;
        entry.plasmidInput.value = matched.name;
        entry.nameInput.value = item.name || matched.name;
        entry.pickedName = matched.name;
        this.populateFeatureOptions(entry);
        if (item.region) entry.regionInput.value = item.region;
        this.syncEntryName(entry);
      } else {
        if (entry.sourceMode !== "manual") entry.modeSwitchBtn.click();
        entry.nameInput.value = item.name;
        entry.manualTextarea.value = item.sequence.replace(/[-.\s]/g, "");
        if (item.region) entry.regionInput.value = item.region;
        this.syncEntryName(entry);
      }
      if (entry.circularInput && item.circular !== undefined) {
        entry.circularInput.checked = item.circular;
        entry.circularSource = matched ? matched.path : "manual";
      }
      if (entry.orientationSelect && item.orientation) entry.orientationSelect.value = item.orientation;
    }
    while (this.entries.length < 2) this.addEntry();
    this.renumberEntries();
    this.updateCapacityHint();
  }

  private prefillActivePlasmid(plasmids: VaultPlasmid[], activePath: string | undefined): void {
    const active = plasmids.find(plasmid => plasmid.path === activePath);
    const first = this.entries[0];
    if (!active || first?.sourceMode !== "plasmid" || first.selectedVaultPlasmid
      || first.plasmidInput.value || first.manualTextarea.value || first.nameInput.value) return;
    if (!active.plasmid.sequence?.trim()) {
      const hint = this.entriesContainer.ownerDocument.createElement("div");
      hint.className = "molbio-modal-hint molbio-msa-active-source-hint";
      hint.setAttribute("role", "status");
      hint.append(`${active.name} has no stored bases. `);
      const add = hint.createEl("button", {
        cls: "molbio-add-sequence-link",
        text: "Add a sequence",
        attr: { type: "button", "aria-label": `Add a sequence to ${active.name}` },
      });
      hint.append(" to align it.");
      add.addEventListener("click", () => this.openSequenceRecovery(first, active, hint));
      this.entriesContainer.before(hint);
      return;
    }
    first.selectedVaultPlasmid = active;
    first.plasmidInput.value = active.name;
    first.nameInput.value = active.name;
    this.populateFeatureOptions(first);
    this.syncEntryName(first);
    this.updateCapacityHint();
  }

  onClose(): void {
    this.deactivateSourcePickerScope();
    this.sourcePickerScope = null;
    this.suppressedSourceFocusInput = null;
    super.onClose();
    // Abort any in-flight alignment so the worker stops yielding pairwise
    // computations and we don't race to render results into a torn-down DOM.
    this.abortController?.abort();
    this.abortController = null;
    this.moduleManagerObserver?.disconnect();
    this.moduleManagerObserver = null;
    this.cleanupResultListeners?.();
    this.cleanupResultListeners = null;
    if (this.runProgressTimer !== null) {
      window.clearInterval(this.runProgressTimer);
      this.runProgressTimer = null;
    }
    this.sequenceImportGeneration++;
    this.sequenceImports = undefined;
    this.alignmentOpenGeneration++;
    this.treeImportGeneration++;
    this.pendingGuideImport = undefined;
    for (const reader of this.activeFileReaders) {
      if (reader.readyState === FileReader.LOADING) reader.abort();
    }
    this.activeFileReaders.clear();
    this.translationRebuildGeneration++;
    this.contentEl.empty();
    this.entries = [];
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UI construction
  // ──────────────────────────────────────────────────────────────────────────

  private buildUI(): void {
    const { contentEl } = this;
    const formBody = contentEl.createDiv({ cls: "molbio-msa-form-body" });
    this.formBodyEl = formBody;

    const settings = formBody.createEl("details", { cls: "molbio-msa-settings" });
    const summary = settings.createEl("summary", {
      cls: "molbio-msa-settings-summary",
      text: "Alignment settings",
    });
    // A loaded guide tree is never hidden: the closed summary says so.
    this.settingsTreeEl = summary.createSpan({ cls: "molbio-msa-tree-import-status", text: " · guide tree loaded" });
    this.settingsTreeEl.hidden = true;
    const settingsBody = settings.createDiv({ cls: "molbio-msa-settings-body" });

    // The guide tree is a setting of the run, first in the settings.
    const treeImportGroup = settingsBody.createDiv({
      cls: "molbio-msa-import-group molbio-msa-import-group--tree",
    });
    treeImportGroup.createSpan({
      cls: "molbio-msa-import-label",
      text: "Optional guide tree",
    });
    const importTreeBtn = treeImportGroup.createEl("button", {
      text: "Newick",
      cls: "molbio-msa-import-btn",
      attr: {
        type: "button",
        "aria-label": "Newick: Load optional Newick guide tree",
      },
    });
    importTreeBtn.addEventListener("click", () => this.importNewickTree());
    const guideSession = this.captureModalSession();
    attachNewickDrop(importTreeBtn, file => this.readGuideTree(file, guideSession));
    this.importedTreeStatusEl = treeImportGroup.createSpan({
      cls: "molbio-msa-tree-import-status",
      text: "No tree",
    });
    // A loaded tree can be set aside, so the run returns to the tree it derives itself.
    this.clearTreeBtn = treeImportGroup.createEl("button", {
      text: "Clear tree",
      cls: "molbio-msa-import-btn molbio-msa-clear-tree-btn",
      attr: { type: "button", "aria-label": "Clear tree — use the tree derived from the alignment" },
    });
    this.clearTreeBtn.hidden = true;
    this.clearTreeBtn.addEventListener("click", () => this.clearImportedTree());


    const backendRow = settingsBody.createDiv({ cls: "molbio-msa-backend-row" });
    const backendLabel = backendRow.createEl("label", { cls: "molbio-msa-backend-label" });
    backendLabel.createSpan({ text: "Backend" });
    this.backendSelectEl = backendLabel.createEl("select", {
      attr: {
        name: "molbio-msa-backend",
        "aria-label": "MSA alignment backend",
      },
    });
    this.renderBackendOptions();
    this.backendSelectEl.addEventListener("change", () => {
      this.selectedBackendId = this.backendSelectEl?.value ?? "builtin";
      this.persistPreferredBackend();
      this.updateSettingsSummary();
      this.updateBackendStatus();
      this.markResultsStale();
    });
    const probeBtn = backendRow.createEl("button", {
      text: "Check",
      cls: "molbio-msa-backend-check",
      attr: { type: "button", "aria-label": "Check selected MSA backend" },
    });
    probeBtn.addEventListener("click", () => this.updateBackendStatus(true));
    const modulesBtn = backendRow.createEl("button", {
      text: "Open module manager…",
      cls: "molbio-msa-backend-modules-btn",
      attr: { type: "button", "aria-label": "Open module manager… to configure external aligners" },
    });
    modulesBtn.addEventListener("click", () => this.openModuleManager());
    this.backendStatusEl = backendRow.createDiv({ cls: "molbio-msa-backend-status" });
    this.updateBackendStatus();
    this.vaultLoadStatusEl = formBody.createDiv({
      cls: "molbio-inline-status",
      attr: { "aria-live": "polite" },
    });

    // ── Mode indicator row ────────────────────────────────────────────────
    // Displayed at the top of the modal; updates when Align is clicked.
    const modeRow = settingsBody.createDiv("molbio-msa-mode-row");

    this.modeIconEl = modeRow.createSpan("molbio-msa-mode-icon");
    setIcon(this.modeIconEl, "dna");

    const modeCopy = modeRow.createDiv({ cls: "molbio-msa-mode-copy" });
    this.modeIndicatorEl = modeCopy.createSpan({
      cls: "molbio-msa-mode-text",
      text: "Mode: auto-detect",
    });
    modeCopy.createSpan({
      cls: "molbio-msa-mode-hint",
      text: "Auto treats IUPAC-only input as DNA; choose Protein to override.",
    });

    // 3-state toggle pill
    const toggleGroup = modeRow.createDiv("molbio-msa-mode-toggle");
    toggleGroup.setAttribute("role", "group");
    toggleGroup.setAttribute("aria-label", "MSA mode override");

    this.modeToggleAutoBtn = toggleGroup.createEl("button", { cls: "molbio-msa-override-btn", text: "Auto", attr: { type: "button" } });
    this.modeToggleAutoBtn.setAttribute("aria-pressed", "true");
    this.modeToggleAutoBtn.addEventListener("click", () => this.setForcedMode(null));

    this.modeToggleDnaBtn = toggleGroup.createEl("button", { cls: "molbio-msa-override-btn", text: "DNA", attr: { type: "button" } });
    this.modeToggleDnaBtn.setAttribute("aria-pressed", "false");
    this.modeToggleDnaBtn.addEventListener("click", () => this.setForcedMode("dna"));

    this.modeToggleProteinBtn = toggleGroup.createEl("button", { cls: "molbio-msa-override-btn", text: "Protein", attr: { type: "button" } });
    this.modeToggleProteinBtn.setAttribute("aria-pressed", "false");
    this.modeToggleProteinBtn.addEventListener("click", () => this.setForcedMode("protein"));

    // ── Gap penalties, end gaps & consensus threshold ─────────────────────
    const scoringRow = settingsBody.createDiv({ cls: "molbio-msa-scoring-row" });

    const gapOpenLabel = scoringRow.createEl("label", { cls: "molbio-msa-scoring-field" });
    gapOpenLabel.createSpan({ text: "Gap open" });
    const gapOpenInput = gapOpenLabel.createEl("input", {
      cls: "molbio-msa-scoring-input",
      attr: { type: "number", max: "0", step: "1", placeholder: "Auto", "aria-label": "Gap open penalty" },
    });
    gapOpenInput.addEventListener("input", () => {
      const raw = gapOpenInput.value.trim();
      const parsed = raw === "" ? Number.NaN : Number(raw);
      this.gapOpenOverride = Number.isFinite(parsed) ? -Math.abs(parsed) : undefined;
      this.updateSettingsSummary();
      this.markResultsStale();
    });

    const gapExtendLabel = scoringRow.createEl("label", { cls: "molbio-msa-scoring-field" });
    gapExtendLabel.createSpan({ text: "Gap extend" });
    const gapExtendInput = gapExtendLabel.createEl("input", {
      cls: "molbio-msa-scoring-input",
      attr: { type: "number", max: "0", step: "1", placeholder: "Auto", "aria-label": "Gap extend penalty" },
    });
    gapExtendInput.addEventListener("input", () => {
      const raw = gapExtendInput.value.trim();
      const parsed = raw === "" ? Number.NaN : Number(raw);
      this.gapExtendOverride = Number.isFinite(parsed) ? -Math.abs(parsed) : undefined;
      this.updateSettingsSummary();
      this.markResultsStale();
    });

    const endGapsLabel = scoringRow.createEl("label", { cls: "molbio-msa-scoring-field" });
    endGapsLabel.createSpan({ text: "Free end gaps" });
    const endGapsSelect = endGapsLabel.createEl("select", {
      cls: "molbio-msa-scoring-select",
      attr: { "aria-label": "Free end gaps" },
    });
    endGapsSelect.createEl("option", { value: "auto", text: "Auto (free for DNA)" });
    endGapsSelect.createEl("option", { value: "free", text: "Free" });
    endGapsSelect.createEl("option", { value: "penalized", text: "Penalized" });
    endGapsSelect.addEventListener("change", () => {
      this.freeEndGapsOverride = endGapsSelect.value === "free"
        ? true
        : endGapsSelect.value === "penalized"
          ? false
          : undefined;
      this.updateSettingsSummary();
      this.markResultsStale();
    });

    const thresholdLabel = scoringRow.createEl("label", { cls: "molbio-msa-scoring-field" });
    thresholdLabel.createSpan({ text: "Consensus threshold" });
    const thresholdSelect = thresholdLabel.createEl("select", {
      cls: "molbio-msa-scoring-select",
      attr: { "aria-label": "Consensus threshold" },
    });
    for (const [value, text] of [
      ["plurality", "Plurality"],
      ["50", "50%"],
      ["70", "70%"],
      ["90", "90%"],
      ["100", "100%"],
    ] as const) {
      thresholdSelect.createEl("option", { value, text });
    }
    this.thresholdSelectEl = thresholdSelect;
    thresholdSelect.addEventListener("change", () => {
      this.consensusThreshold = thresholdSelect.value === "plurality"
        ? "plurality"
        : (Number(thresholdSelect.value) as MsaConsensusThreshold);
      this.updateSettingsSummary();
      this.markResultsStale();
    });

    // ── Sequence entries list ─────────────────────────────────────────────
    this.entriesContainer = formBody.createDiv({ cls: "molbio-msa-entries" });

    // Two rows are sufficient for the supported pairwise fast path. Extra
    // rows remain one click away instead of blocking a valid two-sequence run.
    this.addEntry();
    this.addEntry();

    // ── Import buttons ────────────────────────────────────────────────────
    const importRow = formBody.createDiv({ cls: "molbio-msa-import-row" });
    const session = this.captureModalSession();

    const importSeqBtn = importRow.createEl("button", {
      text: "Import sequences…",
      cls: "molbio-msa-import-btn",
      attr: {
        type: "button",
        "aria-label": "Import sequences… from FASTA, GenBank, SnapGene, or alignment files",
      },
    });
    importSeqBtn.addEventListener("click", () => this.pickSequenceFiles(session));

    const openAlignment = importRow.createEl("button", {
      text: "Open existing alignment…",
      cls: "molbio-msa-import-btn",
      attr: {
        type: "button",
        "aria-description": "Choose or drop an aligned FASTA, Clustal, or Stockholm file.",
      },
    });
    const openFile = (files: FileList | null | undefined): void => {
      if (!this.isModalSessionCurrent(session) || !files?.length) return;
      if (files.length !== 1) { notify.warn("Open one alignment at a time."); return; }
      this.trackReplacement(this.openAlignmentFileWithConfirm(files[0], session));
    };
    openAlignment.addEventListener("click", () => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = [...MSA_ALIGNMENT_FILE_EXTENSIONS, "txt"].map(extension => `.${extension}`).join(",");
      input.addEventListener("change", () => {
        openFile(input.files);
        input.value = "";
      });
      input.click();
    });
    openAlignment.addEventListener("dragover", (event) => event.preventDefault());
    openAlignment.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openFile(event.dataTransfer?.files);
    });

    // Modal-wide drag-and-drop for sequence files, alignments, trees, and .ab1 redirect.
    formBody.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      formBody.addClass("is-drag-over");
    });
    formBody.addEventListener("dragleave", (event) => {
      if (event.relatedTarget instanceof Node && formBody.contains(event.relatedTarget)) return;
      formBody.removeClass("is-drag-over");
    });
    formBody.addEventListener("drop", (event) => {
      formBody.removeClass("is-drag-over");
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      this.handleDroppedFiles(files, formBody, session);
    });

    // ── Add sequence / Add from vault row ─────────────────────────────────
    const addRow = formBody.createDiv({ cls: "molbio-msa-add-row" });
    const addBtn = addRow.createEl("button", {
      text: "Add sequence",
      cls: "molbio-msa-add-btn",
      attr: { type: "button" },
    });
    addBtn.addEventListener("click", () => {
      this.addEntry();
      this.entries.at(-1)?.plasmidInput.focus();
    });
    const addFromVaultBtn = addRow.createEl("button", {
      text: "Add from vault…",
      cls: "molbio-msa-add-btn molbio-msa-vault-picker-btn",
      attr: { type: "button", "aria-label": "Add from vault… choose one or more sequences" },
    });
    addFromVaultBtn.addEventListener("click", () => this.openVaultPicker(session));
    // Aligners need no reference row. With "None", each row is compared with the consensus.
    const referencePicker = addRow.createEl("label", { cls: "molbio-msa-reference-picker" });
    referencePicker.createSpan({ text: "Reference" });
    const referenceSelect = referencePicker.createEl("select", { attr: { "aria-label": "Reference: the row the others are compared with, or none" } });
    referenceSelect.addEventListener("change", () => this.chooseReference(referenceSelect.value));
    this.referenceSelect = referenceSelect;

    // Keep advanced backend/mode controls after the sequence inputs. This is
    // the order a new user needs: choose reads first, tune the aligner only if
    // the default is not sufficient.
    formBody.appendChild(settings);

    // ── Results area ──────────────────────────────────────────────────────
    this.resultsEl = formBody.createDiv({
      cls: "molbio-msa-results",
      attr: { role: "status", "aria-live": "polite" },
    });

    // ── Docked controls row ───────────────────────────────────────────────
    this.capacityHintEl = contentEl.createEl("p", { cls: "molbio-modal-hint molbio-msa-capacity-hint", attr: { "aria-live": "polite" } });
    const controlRow = contentEl.createDiv({ cls: "molbio-msa-controls" });
    const runProgress = controlRow.createDiv({
      cls: "molbio-msa-run-progress",
      attr: { role: "status", "aria-live": "polite" },
    });
    runProgress.hidden = true;
    const runProgressBar = runProgress.createEl("progress", { cls: "molbio-msa-run-progress-bar" });
    runProgressBar.max = 1;
    runProgressBar.value = 0;
    const runProgressText = runProgress.createSpan({ cls: "molbio-msa-run-progress-text" });
    this.runProgress = { root: runProgress, bar: runProgressBar, text: runProgressText };

    // Why Align is off, beside it; empty, it keeps its place, so nothing moves when the last row fills.
    this.alignReasonEl = controlRow.createDiv({ cls: "molbio-msa-align-reason", attr: { id: `molbio-msa-reason-${Math.random().toString(36).slice(2, 10)}`, "aria-live": "polite" } });
    const closeBtn = controlRow.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());

    // Visible Cancel button. It shares Align's
    // slot, so starting or ending a run moves neither Close nor the slot;
    // it aborts the AbortController without closing the modal.
    const runSlot = controlRow.createDiv({ cls: "molbio-msa-run-slot" });
    const cancelAlignBtn = runSlot.createEl("button", {
      text: "Cancel",
      cls: "molbio-msa-cancel-btn is-inactive",
      attr: { type: "button", "aria-label": "Cancel alignment" },
    });
    cancelAlignBtn.addEventListener("click", () => {
      // Abort the in-flight alignment, worker or external module. The
      // runAlignment() error path swallows AbortError. The previous result
      // stays; the progress bar goes at once rather than when the run unwinds.
      this.abortController?.abort();
      this.setRunControlsActive(false);
      this.alignmentRunning = false;
      this.updateCapacityHint();
    });
    this.cancelAlignBtn = cancelAlignBtn;

    const alignBtn = runSlot.createEl("button", {
      text: "Align sequences",
      cls: "mod-cta molbio-msa-align-btn",
    });
    alignBtn.addEventListener("click", () => {
      void this.runAlignment();
    });
    this.alignBtn = alignBtn;
    this.setAlignButtonLabel(false);
    this.scope?.register?.(["Mod"], "Enter", () => {
      if (!alignBtn.disabled) alignBtn.click();
      return false;
    });
    for (const event of ["input", "change", "click"]) {
      this.entriesContainer.addEventListener(event, () => {
        if (event !== "click") this.setPrimaryAction(false);
        queueMicrotask(() => this.updateCapacityHint());
      });
    }
    this.updateSettingsSummary();
    this.updateCapacityHint();

  }

  private openModuleManager(): void {
    const commands = (this.app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
    const before = new Set(Array.from(document.querySelectorAll(".modal-container")));
    const opened = ["molbio:open-module-manager", "obsidian-molbio:open-module-manager", "open-module-manager"]
      .some((id) => commands?.executeCommandById?.(id) === true);
    if (!opened) {
      notify.warn("Module Manager is not available.");
      return;
    }
    // The Module Manager is another dialog over this one. When it closes, re-read the aligners it configures.
    this.moduleManagerObserver?.disconnect();
    const opening = (): Element | undefined => Array.from(document.querySelectorAll(".modal-container")).find((element) => !before.has(element));
    let tracked = opening();
    const observer = new MutationObserver(() => {
      tracked ??= opening();
      if (!tracked || tracked.isConnected) return;
      observer.disconnect();
      if (this.moduleManagerObserver === observer) this.moduleManagerObserver = null;
      if (this.contentEl.isConnected) this.refreshBackendProfiles();
    });
    this.moduleManagerObserver = observer;
    observer.observe(document.body, { childList: true });
  }

  private openVaultPicker(session: number): void {
    void import("./msa-vault-picker-modal").then(({ MsaVaultPickerModal }) => {
      if (!this.isModalSessionCurrent(session)) return;
      new MsaVaultPickerModal(this.app, (picked) => {
        if (!this.isModalSessionCurrent(session) || picked.length === 0) return;
        this.addVaultPickerSequences(picked);
      }).open();
    }).catch((err) => notify.error("Vault sequence picker", err));
  }

  private addVaultPickerSequences(picked: readonly { name: string; sequence: string; source: string; notePath: string; topology?: "linear" | "circular" }[]): void {
    const ab1Paths = picked.filter((item) => item.source === "ab1").map((item) => item.notePath);
    const usable = picked.filter((item) => item.source !== "ab1");
    let added = 0;
    for (const item of usable) {
      let entry = this.entries.find(isEmptyEntry);
      if (!entry) {
        this.addEntry();
        entry = this.entries[this.entries.length - 1];
      }
      const vaultMatch = item.source === "plasmid-codeblock"
        ? this.vaultPlasmids.find((vp) => vp.path === item.notePath && !this.vaultFastaFiles.has(vp.path))
        : undefined;
      if (vaultMatch) {
        if (entry.sourceMode !== "plasmid") entry.modeSwitchBtn.click();
        entry.selectedVaultPlasmid = vaultMatch;
        entry.plasmidInput.value = vaultMatch.name;
        entry.nameInput.value = item.name || vaultMatch.name;
        entry.pickedName = vaultMatch.name;
        this.populateFeatureOptions(entry);
        this.syncEntryName(entry);
        added++;
        continue;
      }
      const bases = item.sequence.replace(/[-.\s]/g, "");
      if (!bases) continue;
      if (entry.sourceMode !== "manual") entry.modeSwitchBtn.click();
      entry.selectedVaultPlasmid = null;
      entry.plasmidInput.value = "";
      entry.nameInput.value = item.name;
      entry.manualTextarea.value = bases;
      if (entry.circularInput) {
        entry.circularInput.checked = item.topology === "circular";
        entry.circularSource = "manual";
      }
      this.syncEntryName(entry);
      added++;
    }
    if (added > 0) {
      this.setPrimaryAction(false);
      this.updateCapacityHint();
      notify.ok(`Added ${added} ${plural(added, { one: "sequence", other: "sequences" })} from the vault.`);
    }
    if (ab1Paths.length > 0 && this.formBodyEl) this.showAb1RedirectBanner(this.formBodyEl, { vaultPaths: ab1Paths });
  }

  private updateSettingsSummary(): void {
    const el = this.settingsTreeEl;
    if (!el) return;
    const badges: string[] = [];
    if (this.forcedMode === "protein") badges.push("Protein");
    else if (this.forcedMode === "dna") badges.push("DNA");
    const backend = this.currentBackend();
    if (backend.type !== "builtin") badges.push(backend.label);
    if (this.gapOpenOverride !== undefined || this.gapExtendOverride !== undefined) {
      badges.push(`Gap ${this.gapOpenOverride ?? "auto"}/${this.gapExtendOverride ?? "auto"}`);
    }
    if (this.freeEndGapsOverride === true) badges.push("Free end gaps");
    else if (this.freeEndGapsOverride === false) badges.push("Penalized end gaps");
    const threshold = this.consensusThreshold ?? "plurality";
    if (threshold !== "plurality") badges.push(`${threshold}% consensus`);
    if (this.importedTreeNewick) badges.push("guide tree loaded");
    el.textContent = badges.length > 0 ? ` · ${badges.join(" · ")}` : "";
    el.hidden = badges.length === 0;
  }

  /** One filled button: Align, or Save and open in tab while a result matches the inputs. */
  private setPrimaryAction(result: boolean): void {
    this.alignBtn?.classList.toggle("mod-cta", !result);
    this.openTabBtn?.classList.toggle("mod-cta", result);
  }

  /**
   * A setting the shown result was built with has changed. The result stays on screen, marked
   * as out of date, and Align takes the filled button back.
   */
  private markResultsStale(): void {
    if (!this.resultsEl || !this.openTabBtn) return;
    this.setPrimaryAction(false);
    this.setAlignButtonLabel(false);
    if (this.resultsEl.querySelector(".molbio-msa-stale-note")) return;
    const note = this.resultsEl.createDiv({
      cls: "molbio-modal-hint molbio-msa-stale-note",
      text: "Alignment settings changed. Align again to update this result.",
    });
    this.resultsEl.prepend(note);
  }

  /** Show Clear tree only while an imported guide tree is loaded. */
  private syncClearTreeButton(): void {
    if (this.clearTreeBtn) this.clearTreeBtn.hidden = !this.importedTreeNewick;
  }

  private clearImportedTree(): void {
    this.treeImportGeneration++;
    this.importedTreeNewick = "";
    this.importedTreeMetadata = null;
    this.importedTreeStatusEl?.setText("No tree");
    this.syncClearTreeButton();
    this.updateSettingsSummary();
    this.markResultsStale();
  }

  /** Rebuild the backend dropdown from the current profiles. */
  private renderBackendOptions(): void {
    const select = this.backendSelectEl;
    if (!select) return;
    select.replaceChildren();
    for (const profile of this.backendProfiles) {
      const option = select.createEl("option", {
        value: profile.id,
        text: profile.id === "builtin"
          ? "Built-in"
          : profile.enabled
            ? profile.label
            : `${profile.label} (disabled)`,
      });
      option.disabled = !profile.enabled;
    }
    if (this.backendProfiles.some((profile) => profile.id === this.selectedBackendId && profile.enabled)) {
      select.value = this.selectedBackendId;
    } else {
      this.selectedBackendId = "builtin";
      select.value = "builtin";
    }
  }

  /** Re-read the aligners Module Manager configures, keeping the current choice while it still runs. */
  private refreshBackendProfiles(): void {
    const previous = this.selectedBackendId;
    this.backendProfiles = this.loadBackendProfiles();
    if (this.backendProfiles.some((profile) => profile.id === previous && profile.enabled)) this.selectedBackendId = previous;
    this.renderBackendOptions();
    this.updateSettingsSummary();
    this.updateBackendStatus();
    this.updateCapacityHint();
  }

  private setAlignButtonLabel(showingResult: boolean): void {
    const button = this.alignBtn;
    if (!button) return;
    const label = showingResult ? "Align the rows above again" : "Align these sequences";
    if (button.getAttribute("aria-label") === label) return;
    button.setAttribute("aria-label", label);
    setTooltip(button, label);
  }

  /** Swap Align and Cancel in their shared slot and show or hide progress. */
  private setRunControlsActive(active: boolean): void {
    if (!active && this.cancelAlignBtn && !this.cancelAlignBtn.classList.contains("is-inactive")) {
      clearObsidianTooltips();
    }
    this.cancelAlignBtn?.classList.toggle("is-inactive", !active);
    this.alignBtn?.classList.toggle("is-inactive", active);
    if (this.runProgressTimer !== null) {
      window.clearInterval(this.runProgressTimer);
      this.runProgressTimer = null;
    }
    const progress = this.runProgress;
    if (!progress) return;
    progress.root.hidden = !active;
    if (!active) return;
    progress.bar.value = 0;
    const started = Date.now();
    let label = "Aligning sequences…";
    const paint = (): void => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      progress.text.textContent = `${label} · ${elapsed} elapsed`;
    };
    this.reportRunProgress = (fraction: number, next: string): void => {
      progress.bar.value = fraction;
      label = next;
      paint();
    };
    paint();
    this.runProgressTimer = window.setInterval(paint, 1000);
  }

  private reportRunProgress: (fraction: number, label: string) => void = () => {};

  // ──────────────────────────────────────────────────────────────────────────
  // Import helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Replace all current entries with data from an aligned import.
   * Strips alignment gaps (`-`/`.`) consistently so rows are ready for realignment.
   */
  private populateEntriesFromAligned(aligned: { name: string; sequence: string }[]): void {
    // Remove all existing entries
    for (const entry of this.entries) {
      entry.rowEl.remove();
    }
    this.entries = [];

    // Add new entries for each aligned sequence
    for (const { name, sequence } of aligned) {
      this.addEntry();
      const entry = this.entries[this.entries.length - 1];
      entry.nameInput.value = name;
      this.syncEntryName(entry);
      // Switch to manual mode
      if (entry.sourceMode !== "manual") {
        entry.modeSwitchBtn.click();
      }
      entry.manualTextarea.value = sequence.replace(/[-.]/g, "");
    }
    this.updateCapacityHint();
  }

  /**
   * Fill rows for "Align with…": a plasmid note, each record of a FASTA file,
   * or every plasmid note and FASTA file with bases inside a folder.
   *
   * Guards EVERY iteration (before and after each async read) against both
   * modal close and any concurrent replacement (e.g. `Open existing alignment…`)
   * so remaining folder files never append into a newly opened alignment.
   */
  private async addSourceRows(
    paths: readonly string[],
    session = this.captureModalSession(),
    batchGeneration = ++this.sequenceImportGeneration,
  ): Promise<void> {
    const batchCurrent = (): boolean =>
      this.isModalSessionCurrent(session) && batchGeneration >= (this.appliedReplacement ?? 0);
    if (!batchCurrent()) return;
    const sources = paths.flatMap((path) => {
      const exact = this.vaultPlasmids.filter((source) => source.path === path);
      return exact.length > 0 ? exact : this.vaultPlasmids.filter((source) =>
        source.path.startsWith(`${path}/`) && !!source.plasmid.sequence?.trim());
    });
    const coveredPaths = new Set(sources.map((s) => s.path));
    const mdCandidates: TFile[] = [];
    const seenMd = new Set<string>();
    const mdFiles = typeof this.app.vault.getMarkdownFiles === "function" ? this.app.vault.getMarkdownFiles() : [];
    for (const path of paths) {
      const direct = this.app.vault.getAbstractFileByPath(path);
      if (direct instanceof TFile && direct.extension === "md" && !coveredPaths.has(direct.path) && !seenMd.has(direct.path)) {
        seenMd.add(direct.path);
        mdCandidates.push(direct);
      }
      for (const f of mdFiles) {
        if ((f.path === path || f.path.startsWith(`${path}/`)) && !coveredPaths.has(f.path) && !seenMd.has(f.path)) {
          seenMd.add(f.path);
          mdCandidates.push(f);
        }
      }
    }
    const noteSources: Array<{
      name: string;
      sequence?: string;
      plasmid?: VaultPlasmid;
      region?: string;
      isProtein?: boolean;
    }> = [];
    for (const file of mdCandidates) {
      if (!batchCurrent()) return;
      let content = "";
      try {
        content = await this.app.vault.cachedRead(file);
      } catch {
        continue;
      }
      if (!batchCurrent()) return;
      const proteinMatch = content.match(/^```protein[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/m);
      if (proteinMatch) {
        const parts = proteinMatch[1].split(/^---[ \t]*$/m);
        const raw = (parts[parts.length - 1] ?? "").replace(/\s+/g, "").replace(/\*+$/, "");
        if (/^[A-Za-z*]{5,}$/.test(raw)) {
          noteSources.push({ name: file.basename, sequence: raw.toUpperCase(), isProtein: true });
          continue;
        }
      }
      const seqMatch = content.match(/^```sequence[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/m);
      if (seqMatch) {
        const body = seqMatch[1];
        const plasmidRef = body.match(/^[ \t]*plasmid[ \t]*:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m)?.[1]?.trim();
        const rangeRef = body.match(/^[ \t]*range[ \t]*:[ \t]*["']?(\d+\.\.\d+)["']?[ \t]*$/m)?.[1]?.trim();
        if (plasmidRef) {
          const cleanRef = plasmidRef.replace(/^\[\[|\]\]$/g, "").split("|")[0].trim();
          const linked = this.vaultPlasmids.find((vp) => {
            const base = vp.path.replace(/^.*\//, "").replace(/\.md$/i, "");
            return vp.name === cleanRef || base === cleanRef || vp.path === cleanRef || vp.path === `${cleanRef}.md`;
          });
          if (linked) {
            noteSources.push({ name: file.basename, plasmid: linked, region: rangeRef });
            continue;
          }
        }
        const raw = body
          .split(/\r?\n/)
          .filter((line) => !line.trim().startsWith(">") && !/^[a-z0-9_-]+\s*:/i.test(line.trim()))
          .join("")
          .replace(/\s+/g, "")
          .replace(/\*+$/, "");
        if (/^[A-Za-z*]{5,}$/.test(raw)) {
          const upper = raw.toUpperCase();
          noteSources.push({ name: file.basename, sequence: upper, isProtein: isProteinSequence(upper) });
        }
      }
    }
    if (sources.length === 0 && noteSources.length === 0) {
      notify.warn(`No plasmid, sequence, protein, or FASTA entries found in ${paths.join(", ")}. Choose a source in each row.`);
      return;
    }
    for (const source of sources) {
      if (!batchCurrent()) return;
      let entry = this.entries.find(isEmptyEntry);
      if (!entry) {
        this.addEntry();
        entry = this.entries[this.entries.length - 1];
      }
      const fasta = this.vaultFastaFiles.get(source.path);
      if (fasta) {
        await this.pickVaultFasta(entry, fasta, false, batchGeneration);
        if (!batchCurrent()) return;
        continue;
      }
      entry.selectedVaultPlasmid = source;
      entry.plasmidInput.value = source.name;
      entry.nameInput.value = source.name;
      this.populateFeatureOptions(entry);
      this.syncEntryName(entry);
    }
    for (const noteSource of noteSources) {
      if (!batchCurrent()) return;
      let entry = this.entries.find(isEmptyEntry);
      if (!entry) {
        this.addEntry();
        entry = this.entries[this.entries.length - 1];
      }
      if (noteSource.plasmid) {
        entry.selectedVaultPlasmid = noteSource.plasmid;
        entry.plasmidInput.value = noteSource.plasmid.name;
        entry.nameInput.value = noteSource.name;
        this.populateFeatureOptions(entry);
        if (noteSource.region) entry.regionInput.value = noteSource.region;
        this.syncEntryName(entry);
      } else if (noteSource.sequence) {
        if (entry.sourceMode !== "manual") entry.modeSwitchBtn.click();
        entry.nameInput.value = noteSource.name;
        entry.manualTextarea.value = noteSource.sequence;
        this.syncEntryName(entry);
      }
    }
    if (batchCurrent()) this.updateCapacityHint();
  }

  private async pickVaultFasta(
    entry: SequenceEntry,
    fasta: MsaVaultFastaFile,
    returnFocus = false,
    fixedGeneration?: number,
  ): Promise<void> {
    const session = this.captureModalSession();
    const generation = fixedGeneration ?? ++this.sequenceImportGeneration;
    entry.pendingVaultFastaPick = generation;
    if (fixedGeneration === undefined) this.latestVaultFastaPick = generation;
    const current = () => this.isModalSessionCurrent(session) && generation >= (this.appliedReplacement ?? 0)
      && entry.pendingVaultFastaPick === generation && this.entries.includes(entry);
    this.updateCapacityHint();
    try {
      const captured = await this.readVaultMsaFile(fasta.file, current, fasta.path);
      if (!captured || !current()) return;
      const parsed = parseMsaFastaRows(captured.text);
      if (!parsed?.rows.length) {
        notify.warn(`${fasta.name} has no FASTA records. ${parsed?.errors[0] ?? "Each record needs a line starting with > and bases under it."}`);
        return;
      }
      const isPrivate = await sequenceFileIsPrivate(this.app, fasta.file, captured.text);
      if (!current()) return;
      captured.assertCurrent();
      const restoreFocus = returnFocus && document.activeElement === entry.plasmidInput;
      this.fillRowsFromFasta(entry, parsed.rows, true, {
        name: fasta.name, errors: parsed.errors, vaultFileSource: { revision: captured.revision, isPrivate },
      });
      if (restoreFocus) entry.manualTextarea.focus();
    } catch (error) {
      if (current()) notify.error(`Open ${fasta.name}`, error);
    } finally {
      if (entry.pendingVaultFastaPick === generation) {
        entry.pendingVaultFastaPick = undefined;
        if (this.isModalSessionCurrent(session) && this.entries.includes(entry)) this.updateCapacityHint();
      }
    }
  }

  private async readVaultMsaFile(file: TFile, stillCurrent: () => boolean, path = file.path) {
    const { size, mtime } = file.stat;
    const sizeError = msaImportSizeError({ name: file.name, size });
    if (sizeError) throw new Error(sizeError);
    const changed = "The alignment file changed. Open it again from the vault.";
    const assertCurrent = () => {
      if (this.app.vault.getAbstractFileByPath(path) !== file || file.path !== path
        || file.stat.mtime !== mtime || file.stat.size !== size) throw new Error(changed);
    };
    assertCurrent();
    const bytes = await this.app.vault.readBinary(file);
    if (!stillCurrent()) return null;
    assertCurrent();
    const actualSizeError = msaImportSizeError({ name: file.name, size: bytes.byteLength });
    if (actualSizeError) throw new Error(actualSizeError);
    if (bytes.byteLength !== size) throw new Error(changed);
    const revision: MsaSourceRevision = { path, revision: computeVaultBinaryRevision(bytes), binary: true };
    return { text: decodeSequenceText(bytes), revision, assertCurrent };
  }

  // Later appends wait for every earlier choice. Replacements can finish promptly,
  // and only a successful replacement supersedes rows from earlier choices.
  private trackReplacement(operation: Promise<void>): void {
    this.sequenceImports = Promise.all([this.sequenceImports, operation]).then(() => {});
  }

  private isSequenceReplacementCurrent(generation: number, session: number): boolean {
    return generation >= this.appliedReplacement && generation >= (this.latestVaultFastaPick ?? 0)
      && this.isModalSessionCurrent(session);
  }

  private async openAlignmentFile(file: Pick<File, "name" | "size" | "text"> | TFile, session: number): Promise<void> {
    const size = "stat" in file ? file.stat.size : file.size;
    const sizeError = msaImportSizeError({ name: file.name, size });
    if (sizeError) { notify.warn(sizeError); return; }
    const generation = ++this.sequenceImportGeneration;
    const run = this.alignmentOpenGeneration;
    const current = (): boolean => run === this.alignmentOpenGeneration
      && this.isSequenceReplacementCurrent(generation, session);
    try {
      const captured = "stat" in file ? await this.readVaultMsaFile(file, current) : undefined;
      if (captured === null || !current()) return;
      const text = captured?.text ?? ("text" in file ? await file.text() : undefined);
      if (text === undefined || !current()) return;
      const header = text.trimStart();
      const fasta = header.replace(/^(?:;[^\r\n]*[\r\n]+\s*)+/, "").startsWith(">");
      const parse = fasta ? parseAlignedFasta
        : /^#\s*STOCKHOLM\b/i.test(header) ? parseStockholm
        : /^(?:CLUSTAL|MUSCLE|Kalign)\b/i.test(header) ? parseClustalAln : null;
      if (!parse) { notify.warn("Choose an aligned FASTA, Clustal, or Stockholm file."); return; }
      const parsed = parse(text);
      if (!parsed.ok) { notify.warn(parsed.errors.join("; ")); return; }
      const source = captured && "stat" in file ? {
        revision: captured.revision,
        isPrivate: await sequenceFileIsPrivate(this.app, file, text),
      } : undefined;
      if (!current()) return;
      while (this.pendingGuideImport) {
        const guide = this.pendingGuideImport;
        const loaded = await guide;
        if (!current()) return;
        if (!loaded && this.pendingGuideImport === undefined) return;
      }
      captured?.assertCurrent();
      const consensusThreshold = this.consensusThreshold ?? "plurality";
      const result = this.applyImportedTree(buildMsaResultFromAligned(parsed.aligned, {
        deriveTree: !this.importedTreeNewick, consensusThreshold,
        alphabet: this.forcedMode === "dna" || this.forcedMode === "protein" ? this.forcedMode : undefined,
      }));
      this.appliedReplacement = generation;
      this.abortController?.abort();
      const controller = this.abortController = new AbortController();
      this.alignmentRunning = false;
      this.setRunControlsActive(false);
      this.referenceEntry = null;
      this.noReference = false;
      this.populateEntriesFromAligned(result.aligned.map(row => ({ name: row.name, sequence: row.sequence.replace(/-/g, "") })));
      if (source) for (const entry of this.entries) entry.vaultFileSource = source;
      this.runEntries = new Map(this.entries.map(entry => [entry.nameInput.value, entry]));
      this.reportSourcesByResult.set(result, {
        backendLabel: "Imported alignment", backendModuleId: "imported-alignment",
        consensusThreshold,
        sourceNotePaths: source ? [source.revision.path] : [],
        sourceRevisions: source ? [source.revision] : undefined,
        isPrivate: source?.isPrivate ?? false,
      });
      this.translationRebuildGeneration++;
      this.selectedSourceCodon = null;
      await this.renderResults(result, controller.signal);
      if (!current() || controller.signal.aborted) return;
      this.collapseInputRows(result.aligned.length);
      this.revealResults();
    } catch (error) {
      if (current()) notify.error(`Open ${file.name}`, error);
    }
  }

  private async openAlignmentFileWithConfirm(
    file: Pick<File, "name" | "size" | "text"> | TFile,
    session: number,
  ): Promise<void> {
    const hasNonEmptyRows = this.entries.some((entry) => !isEmptyEntry(entry));
    if (hasNonEmptyRows && this.app?.workspace) {
      const confirmed = await confirmDialog(this.app, {
        title: "Replace current rows?",
        message: `Opening ${file.name} replaces the input rows with the sequences from that alignment.`,
        confirmText: "Replace rows",
      });
      if (!confirmed || !this.isModalSessionCurrent(session)) return;
    }
    await this.openAlignmentFile(file, session);
  }

  private pickSequenceFiles(session: number): void {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".fasta,.fa,.fna,.fas,.faa,.gb,.gbk,.genbank,.dna,.aln,.sto,.afa,.txt";
    input.addEventListener("change", () => {
      if (!this.isModalSessionCurrent(session)) return;
      const files = Array.from(input.files ?? []);
      input.value = "";
      this.importSequenceFileList(files, session);
    });
    input.click();
  }

  private handleDroppedFiles(files: File[], formBody: HTMLElement, session: number): void {
    const ab1Files = files.filter((f) => /\.(?:ab1|abi)$/i.test(f.name));
    const treeFiles = files.filter((f) => /\.(?:nwk|newick|tree|tre|treefile|contree)$/i.test(f.name));
    const otherFiles = files.filter((f) => !/\.(?:ab1|abi|nwk|newick|tree|tre|treefile|contree)$/i.test(f.name));
    if (ab1Files.length > 0) {
      this.showAb1RedirectBanner(formBody, { files: ab1Files });
    }
    if (treeFiles.length > 0) {
      this.readGuideTree(treeFiles[0], session);
    }
    if (otherFiles.length > 0) {
      this.importSequenceFileList(otherFiles, session);
    }
  }

  /** Offer the Sanger builder for trace files dropped or picked here, with those files loaded into it. */
  private showAb1RedirectBanner(formBody: HTMLElement, ab1: { files?: File[]; vaultPaths?: string[] }): void {
    formBody.querySelector(".molbio-msa-ab1-redirect")?.remove();
    const names = [...(ab1.files ?? []).map((file) => file.name), ...(ab1.vaultPaths ?? []).map((path) => path.split("/").pop() ?? path)];
    if (names.length === 0) return;
    const banner = formBody.createDiv({
      cls: "molbio-export-warning molbio-export-warning--info molbio-msa-ab1-redirect",
      attr: { role: "status" },
    });
    banner.createSpan({
      text: `${names.length} Sanger trace file${names.length === 1 ? "" : "s"} (${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}) ${names.length === 1 ? "uses" : "use"} the Sanger MSA Builder. `,
    });
    const openBtn = banner.createEl("button", {
      cls: "mod-cta molbio-msa-import-btn",
      text: "Open in Sanger MSA Builder…",
      attr: { type: "button" },
    });
    openBtn.addEventListener("click", () => {
      void this.openSangerBuilder({
        ...(ab1.files?.length ? { initialFiles: ab1.files } : {}),
        ...(ab1.vaultPaths?.length ? { initialVaultPaths: ab1.vaultPaths } : {}),
      }).then((opened) => { if (opened) banner.remove(); })
        .catch((err) => notify.error("Open Sanger MSA builder", err));
    });
    formBody.prepend(banner);
  }

  /**
   * Open the Sanger builder with `launch`. The builder registers its global opener only once
   * loaded, so the plugin, which loads it on first use, goes first; the palette command is last.
   */
  private async openSangerBuilder(launch: Record<string, unknown>): Promise<boolean> {
    type Handle = { launchMsaBuilder?: (launch: Record<string, unknown>, reference?: TFile | null) => Promise<boolean> };
    const plugin = getMolBioPlugin<Handle>((this.app as unknown as { plugins?: { plugins?: Record<string, Handle> } }).plugins?.plugins);
    if (plugin?.launchMsaBuilder) return plugin.launchMsaBuilder(launch, null);
    const loaded = (globalThis as { __molbioOpenMsaBuilder?: (app: App, items: unknown, anchor: unknown, options: unknown, launch: Record<string, unknown>) => void }).__molbioOpenMsaBuilder;
    if (typeof loaded === "function") { loaded(this.app, undefined, undefined, undefined, launch); return true; }
    const commands = (this.app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
    if (commands?.executeCommandById?.("molbio:open-msa-builder") === true) return true;
    notify.warn("Could not open the Sanger MSA builder. Check that MolBio is enabled.");
    return false;
  }

  private importSequenceFileList(files: File[], session: number): void {
    if (files.length === 0 || !this.isModalSessionCurrent(session)) return;
    const generation = ++this.sequenceImportGeneration;
    const current = (): boolean => generation >= (this.appliedReplacement ?? 0) && this.isModalSessionCurrent(session);
    const append = async (): Promise<void> => {
      for (const file of files) {
        if (!current()) return;
        const sizeError = msaImportSizeError(file);
        if (sizeError) { notify.warn(sizeError); continue; }
        try {
          if (/\.dna$/i.test(file.name)) {
            const buffer = await file.arrayBuffer();
            if (!current()) return;
            const parsed = await parseSnapGeneDna(buffer, { defaultName: file.name.replace(/\.dna$/i, "") });
            if (!current()) return;
            if (!parsed.ok || !parsed.plasmid.sequence) {
              notify.warn(`Could not read sequence from ${file.name}: ${parsed.ok ? "no sequence found" : parsed.error}`);
              continue;
            }
            this.appendImportedRow(parsed.plasmid.name || file.name.replace(/\.dna$/i, ""), parsed.plasmid.sequence, parsed.plasmid.topology === "circular");
            notify.ok(`Loaded 1 sequence from ${file.name}.`);
            continue;
          }
          const text = await file.text();
          if (!current()) return;
          if (/\.(?:gb|gbk|genbank)$/i.test(file.name) || /^\s*LOCUS\s+/m.test(text)) {
            const parsed = parseGenBank(text);
            if (!parsed.ok || !parsed.plasmid?.sequence) {
              notify.warn(`Could not parse GenBank ${file.name}: ${parsed.ok ? "no sequence found" : parsed.errors.join("; ")}`);
              continue;
            }
            this.appendImportedRow(parsed.plasmid.name || file.name.replace(/\.(?:gb|gbk|genbank)$/i, ""), parsed.plasmid.sequence, parsed.plasmid.topology === "circular");
            notify.ok(`Loaded 1 sequence from ${file.name}.`);
            if (parsed.warnings.some((warning) => /multiple GenBank records/i.test(warning))) {
              notify.warn(`${file.name} holds more than one GenBank record. Only the first, ${parsed.plasmid.name || "the first record"}, was added. Import the others one at a time.`);
            }
            continue;
          }
          const trimmed = text.trimStart();
          if (/^(?:CLUSTAL|MUSCLE|Kalign)\b/i.test(trimmed) || /\.aln$/i.test(file.name)) {
            const parsed = parseClustalAln(text);
            if (!parsed.ok) { notify.warn(`Failed to parse ${file.name}: ${parsed.errors.join("; ")}`); continue; }
            for (const row of parsed.aligned) this.appendImportedRow(row.name, row.sequence.replace(/[-.]/g, ""), false);
            notify.ok(`Loaded ${parsed.aligned.length} ${plural(parsed.aligned.length, { one: "sequence", other: "sequences" })} from ${file.name} for realignment.`);
            continue;
          }
          if (/^#\s*STOCKHOLM\b/i.test(trimmed) || /\.sto$/i.test(file.name)) {
            const parsed = parseStockholm(text);
            if (!parsed.ok) { notify.warn(`Failed to parse ${file.name}: ${parsed.errors.join("; ")}`); continue; }
            for (const row of parsed.aligned) this.appendImportedRow(row.name, row.sequence.replace(/[-.]/g, ""), false);
            notify.ok(`Loaded ${parsed.aligned.length} ${plural(parsed.aligned.length, { one: "sequence", other: "sequences" })} from ${file.name} for realignment.`);
            continue;
          }
          // FASTA (aligned or unaligned): strip alignment gaps consistently for realignment.
          const parsedFasta = parseMsaFastaRows(text);
          if (parsedFasta && parsedFasta.rows.length > 0) {
            const stripped = parsedFasta.rows.map((r) => ({ ...r, sequence: r.sequence.replace(/[-.]/g, "") }));
            const start = this.entries.find(isEmptyEntry);
            if (start) this.fillRowsFromFasta(start, stripped, true, { name: file.name, errors: parsedFasta.errors });
            else {
              this.addEntry();
              this.fillRowsFromFasta(this.entries[this.entries.length - 1], stripped, true, { name: file.name, errors: parsedFasta.errors });
            }
            if (!parsedFasta.errors.length) {
              notify.ok(`Loaded ${stripped.length} ${plural(stripped.length, { one: "sequence", other: "sequences" })} from ${file.name}.`);
            }
          } else {
            this.addFastaRows(text, file.name);
          }
        } catch (error) {
          if (current()) notify.error(`Read ${file.name}`, error);
        }
      }
    };
    this.sequenceImports = (this.sequenceImports ?? Promise.resolve()).then(append);
  }

  private appendImportedRow(name: string, sequence: string, circular: boolean): void {
    let entry = this.entries.find(isEmptyEntry);
    if (!entry) {
      this.addEntry();
      entry = this.entries[this.entries.length - 1];
    }
    if (entry.sourceMode !== "manual") entry.modeSwitchBtn.click();
    entry.selectedVaultPlasmid = null;
    entry.plasmidInput.value = "";
    entry.nameInput.value = name;
    entry.manualTextarea.value = sequence.replace(/[-.\s]/g, "");
    if (entry.circularInput) {
      entry.circularInput.checked = circular;
      entry.circularSource = "manual";
    }
    this.syncEntryName(entry);
    this.clearEntryValidation(entry);
    this.updateCapacityHint();
  }

  /** Fill empty rows first, then add rows, one per FASTA record in `text`. */
  private addFastaRows(text: string, sourceName: string): boolean {
    const parsed = parseMsaFastaRows(text);
    if (!parsed || parsed.rows.length === 0) {
      notify.warn(`${sourceName} has no FASTA records. ${parsed?.errors[0] ?? "Each record needs a line starting with > and bases under it."}`);
      return false;
    }
    const start = this.entries.find(isEmptyEntry);
    const source = { name: sourceName, errors: parsed.errors };
    if (start) this.fillRowsFromFasta(start, parsed.rows, true, source);
    else {
      this.addEntry();
      this.fillRowsFromFasta(this.entries[this.entries.length - 1], parsed.rows, true, source);
    }
    const count = parsed.rows.length;
    if (!parsed.errors.length) notify.ok(`Loaded ${count} ${plural(count, { one: "sequence", other: "sequences" })} from ${sourceName}.`);
    return true;
  }

  /**
   * Turn FASTA text in a pasted row into one row per record, named from the
   * headers. Returns false, with the reason shown on the row, when the text
   * has headers but no usable record.
   */
  private splitFastaEntry(entry: SequenceEntry): boolean {
    const parsed = parseMsaFastaRows(entry.manualTextarea.value);
    if (!parsed) return true;
    if (parsed.errors.length > 0 || parsed.rows.length === 0) {
      this.showEntryValidation(entry, entry.manualTextarea, parsed.errors[0] ?? "Add bases under each FASTA header.");
      return false;
    }
    this.fillRowsFromFasta(entry, parsed.rows, false);
    return true;
  }

  /**
   * Put the first record in `start` and each later record in the next empty
   * row, adding rows as needed. `start` keeps a typed name unless `renameStart`.
   */
  private fillRowsFromFasta(start: SequenceEntry, rows: readonly MsaFastaRow[], renameStart: boolean,
    source?: { name: string; errors?: string[]; vaultFileSource?: MsaVaultFileSource }): void {
    const binding = source ? source.vaultFileSource : start.vaultFileSource;
    let index = this.entries.indexOf(start);
    rows.forEach((row, i) => {
      let entry: SequenceEntry | undefined = i === 0 ? start : undefined;
      while (!entry) {
        index += 1;
        if (index >= this.entries.length) this.addEntry();
        if (isEmptyEntry(this.entries[index])) entry = this.entries[index];
      }
      if (entry.sourceMode !== "manual") entry.modeSwitchBtn.click();
      entry.vaultFileSource = binding;
      entry.selectedVaultPlasmid = null;
      entry.plasmidInput.value = "";
      entry.manualTextarea.value = row.sequence;
      if (i > 0 || renameStart || !entry.nameInput.value.trim()) entry.nameInput.value = row.name;
      this.clearEntryValidation(entry);
    });
    this.updateCapacityHint();
    if (source?.errors?.length) {
      notify.warn(`${source.name}: loaded ${rows.length} valid FASTA ${rows.length === 1 ? "record" : "records"}. ${source.errors[0]}`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Entry management
  // ──────────────────────────────────────────────────────────────────────────

  private syncEntryName(entry: SequenceEntry): void {
    const custom = entry.nameInput.value.trim() !== ""
      && entry.nameInput.value.trim() !== entry.plasmidInput.value.trim();
    const visible = entry.sourceMode === "manual" || custom;
    entry.nameInput.hidden = !visible;
    const rename = entry.rowEl.querySelector<HTMLButtonElement>(".molbio-msa-rename-btn");
    if (rename) rename.hidden = visible;
    this.syncReferenceOptions();
  }

  private addEntry(): void {
    const id = this.nextEntryId++;
    const rowEl = this.entriesContainer.createDiv({ cls: "molbio-msa-entry" });

    // Line 1: the search or name field, then Paste sequence, Rename and remove.
    const headerEl = rowEl.createDiv({ cls: "molbio-msa-entry-header" });
    const autocompleteWrap = headerEl.createDiv({ cls: "molbio-msa-autocomplete-wrap" });

    const nameInput = headerEl.createEl("input", {
      type: "text",
      placeholder: `Sequence ${id + 1} name`,
      cls: "molbio-msa-name-input",
    });
    nameInput.setAttribute("aria-label", `Sequence ${id + 1} name`);
    const modeSwitchBtn = headerEl.createEl("button", {
      text: "Paste sequence",
      cls: "molbio-msa-mode-btn",
      attr: { type: "button" },
    });

    const renameBtn = headerEl.createEl("button", {
      text: "Rename", cls: "molbio-msa-rename-btn", attr: { type: "button" },
    });
    renameBtn.addEventListener("click", () => {
      renameBtn.hidden = true;
      nameInput.hidden = false;
      nameInput.focus();
      nameInput.select();
    });
    nameInput.addEventListener("blur", () => this.syncEntryName(entry));

    const moveUpBtn = headerEl.createEl("button", {
      cls: "molbio-msa-reorder-btn",
      attr: { type: "button", "aria-label": `Move sequence ${id + 1} up` },
    });
    setIcon(moveUpBtn, "chevron-up");
    const moveDownBtn = headerEl.createEl("button", {
      cls: "molbio-msa-reorder-btn",
      attr: { type: "button", "aria-label": `Move sequence ${id + 1} down` },
    });
    setIcon(moveDownBtn, "chevron-down");

    const removeBtn = headerEl.createEl("button", {
      cls: "molbio-msa-remove-btn",
      attr: {
        type: "button",
        "aria-label": `Remove sequence ${id + 1}`,
      },
    });
    setIcon(removeBtn, "x");

    // Start at vault search, where saved sequences can be added directly.
    const manualTextarea = rowEl.createEl("textarea", {
      placeholder: "Paste sequence",
      cls: "molbio-msa-seq-textarea",
    });
    manualTextarea.setAttribute("aria-label", `Sequence ${id + 1} manual sequence`);

    const { plasmidInput, suggestionsEl, recoveryEl } = createAlignmentSearch(
      autocompleteWrap, `molbio-msa-suggestions-${id + 1}`, `molbio-msa-source-recovery-${id + 1}`,
      `Sequence ${id + 1}`,
      () => this.renderSourceMatches(entry, plasmidInput.value, plasmidInput.value.trim().length > 0),
    );
    plasmidInput.placeholder = "Search plasmids or FASTA…";

    // Line 2: Region, Feature shortcut, Strand and Circular.
    const strandRow = rowEl.createDiv({ cls: "molbio-msa-entry-orientation" });
    const regionInput = strandRow.createEl("input", {
      type: "text",
      cls: "molbio-msa-region-input",
      placeholder: "Region (e.g. 1..500)",
    });
    regionInput.setAttribute("aria-label", `Sequence ${id + 1} region`);
    const featureSelect = strandRow.createEl("select", {
      cls: "molbio-msa-feature-picker",
      attr: { "aria-label": `Sequence ${id + 1} feature region` },
    });
    featureSelect.hidden = true;
    featureSelect.addEventListener("change", () => {
      if (!featureSelect.value) return;
      regionInput.value = featureSelect.value;
      // The chosen feature stays in view. A minus-strand feature reads as its reverse complement.
      const selected = entry.selectedVaultPlasmid?.plasmid.features?.find((feature) => `${feature.start}..${feature.end}` === featureSelect.value);
      if (entry.orientationSelect && selected) entry.orientationSelect.value = selected.strand === -1 ? "reverse-complement" : "auto";
      this.clearEntryValidation(entry);
      this.setPrimaryAction(false);
      this.updateCapacityHint();
    });
    // Typing a region by hand leaves the picker on "Feature…" rather than naming a stale choice.
    regionInput.addEventListener("input", () => {
      if (featureSelect.value !== regionInput.value.trim()) featureSelect.value = "";
    });
    autocompleteWrap.hide();

    const strandLabel = strandRow.createEl("label", { text: "Strand " });
    const orientationSelect = strandLabel.createEl("select", { attr: { "aria-label": `Sequence ${id + 1} strand` } });
    for (const [value, text] of [["auto", "Auto"], ["forward", "As supplied"], ["reverse-complement", "Reverse complement"]]) {
      orientationSelect.createEl("option", { text, attr: { value } });
    }
    const orientationHint = strandRow.createSpan({ attr: { "aria-live": "polite" } });
    orientationSelect.addEventListener("change", () => this.updateCapacityHint());
    const circularLabel = strandRow.createEl("label", { cls: "molbio-msa-entry-circular" });
    const circularInput = circularLabel.createEl("input", { attr: { type: "checkbox", "aria-label": `Sequence ${id + 1} is circular` } });
    circularLabel.createSpan({ text: "Circular" });

    const validationId = `molbio-msa-entry-error-${id + 1}`;
    const validationEl = rowEl.createDiv({
      cls: "molbio-msa-entry-error is-hidden",
      attr: {
        id: validationId,
        role: "alert",
        "aria-live": "polite",
      },
    });

    const entry: SequenceEntry = {
      rowEl,
      nameInput,
      sourceMode: "plasmid",
      manualTextarea,
      plasmidInput,
      suggestionsEl,
      recoveryEl,
      regionInput,
      featureSelect,
      selectedVaultPlasmid: null,
      modeSwitchBtn,
      moveUpBtn,
      moveDownBtn,
      removeBtn,
      validationEl,
      orientationSelect,
      orientationHint,
      circularInput,
    };
    rowEl.addClass("is-vault");

    const syncSourceMode = (): void => {
      const manual = entry.sourceMode === "manual";
      rowEl.toggleClass("is-manual", manual);
      rowEl.toggleClass("is-vault", !manual);
      manualTextarea.style.display = manual ? "" : "none";
      autocompleteWrap.style.display = manual ? "none" : "";
      regionInput.style.removeProperty("display");
      this.populateFeatureOptions(entry);
      const switchLabel = manual ? "Vault file" : "Paste sequence";
      modeSwitchBtn.setText(switchLabel);
      modeSwitchBtn.setAttribute("aria-label", `${switchLabel} for sequence ${this.entries.indexOf(entry) + 1}`);
      modeSwitchBtn.setAttribute("aria-pressed", String(!manual));
      this.syncEntryName(entry);
      if (manual) this.closeSourceMatches(entry);
      this.clearEntryValidation(entry);
    };
    syncSourceMode();

    const moveEntry = (delta: -1 | 1): void => {
      const idx = this.entries.indexOf(entry);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= this.entries.length) return;
      const other = this.entries[target];
      this.entries[idx] = other;
      this.entries[target] = entry;
      if (delta < 0) other.rowEl.before(entry.rowEl);
      else other.rowEl.after(entry.rowEl);
      this.renumberEntries();
      this.setPrimaryAction(false);
      this.updateCapacityHint();
    };
    moveUpBtn.addEventListener("click", () => moveEntry(-1));
    moveDownBtn.addEventListener("click", () => moveEntry(1));

    // Editing a row takes precedence over a pending file selection.
    for (const input of [nameInput, plasmidInput, manualTextarea, regionInput]) {
      input.addEventListener("input", () => { entry.pendingVaultFastaPick = undefined; });
    }

    // Autocomplete: filter on input
    plasmidInput.addEventListener("input", () => {
      this.clearEntryValidation(entry);
      if (entry.selectedVaultPlasmid?.name !== plasmidInput.value) {
        entry.selectedVaultPlasmid = null;
        this.populateFeatureOptions(entry);
      }
      this.renderSourceMatches(entry, plasmidInput.value, true);
    });
    plasmidInput.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain");
      if (!text || !/[\r\n]/.test(text) || plasmidInput.selectionStart !== 0
        || plasmidInput.selectionEnd !== plasmidInput.value.length) return;
      // The search input flattens lines. Read supported sequence formatting
      // while the line breaks are still available.
      const bases = msaPastedBases(text);
      if (!bases || !alignmentSearchDna(bases)) return;
      event.preventDefault();
      plasmidInput.value = bases;
      plasmidInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Autocomplete: show on focus
    plasmidInput.addEventListener("focus", () => {
      if (this.suppressedSourceFocusInput === plasmidInput) {
        this.suppressedSourceFocusInput = null;
        return;
      }
      this.renderSourceMatches(entry, plasmidInput.value, plasmidInput.value.trim().length > 0);
    });

    // Outside-click closer is a single delegated listener installed in
    // onOpen(); no per-row listener needed here.

    // Mode toggle
    modeSwitchBtn.addEventListener("click", () => {
      entry.pendingVaultFastaPick = undefined;
      entry.sourceMode = entry.sourceMode === "manual" ? "plasmid" : "manual";
      syncSourceMode();
    });

    manualTextarea.addEventListener("input", (ev) => {
      this.clearEntryValidation(entry);
      // Pasted or dropped FASTA becomes one row per record at once.
      if ((ev as InputEvent).inputType?.startsWith("insertFrom")) this.splitFastaEntry(entry);
    });
    regionInput.addEventListener("input", () => this.clearEntryValidation(entry));

    // Remove handler — keep at least 2 entries
    removeBtn.addEventListener("click", () => {
      if (this.entries.length <= 2) {
        notify.warn("At least 2 sequences are required.");
        return;
      }
      rowEl.remove();
      this.entries = this.entries.filter((e) => e !== entry);
      this.renumberEntries();
      this.setPrimaryAction(false);
    });

    this.entries.push(entry);
    this.renumberEntries();
    this.updateCapacityHint();
  }

  private populateFeatureOptions(entry: SequenceEntry): void {
    const select = entry.featureSelect;
    if (!select) return;
    const features = entry.sourceMode === "plasmid" ? (entry.selectedVaultPlasmid?.plasmid.features ?? []) : [];
    select.replaceChildren();
    if (features.length === 0) {
      select.hidden = true;
      return;
    }
    select.createEl("option", { value: "", text: "Feature…" });
    for (const feature of features) {
      select.createEl("option", {
        value: `${feature.start}..${feature.end}`,
        text: `${feature.name} (${feature.start}..${feature.end})`,
      });
    }
    select.value = "";
    select.hidden = false;
  }

  private renumberEntries(): void {
    this.entries.forEach((entry, index) => {
      const label = `Sequence ${index + 1}`;
      entry.nameInput.placeholder = `${label} name`;
      entry.nameInput.setAttribute("aria-label", `${label} name`);
      entry.manualTextarea.setAttribute("aria-label", `${label} manual sequence`);
      entry.plasmidInput.setAttribute("aria-label", `${label} plasmid search`);
      entry.suggestionsEl.setAttribute("aria-label", `${label} ready vault plasmids`);
      entry.recoveryEl.setAttribute("aria-label", `${label} vault records that need sequence`);
      entry.regionInput.setAttribute("aria-label", `${label} region`);
      entry.featureSelect?.setAttribute("aria-label", `${label} feature region`);
      entry.orientationSelect?.setAttribute("aria-label", `${label} strand`);
      entry.circularInput?.setAttribute("aria-label", `${label} is circular`);
      if (entry.moveUpBtn) {
        entry.moveUpBtn.disabled = index === 0;
        entry.moveUpBtn.setAttribute("aria-label", `Move sequence ${index + 1} up`);
      }
      if (entry.moveDownBtn) {
        entry.moveDownBtn.disabled = index === this.entries.length - 1;
        entry.moveDownBtn.setAttribute("aria-label", `Move sequence ${index + 1} down`);
      }
      entry.removeBtn.setAttribute("aria-label", `Remove sequence ${index + 1}`);
      entry.rowEl.querySelector(".molbio-msa-rename-btn")?.setAttribute("aria-label", `Rename sequence ${index + 1}`);
      entry.modeSwitchBtn.setAttribute("aria-label", `${entry.modeSwitchBtn.textContent} for sequence ${index + 1}`);
    });
    this.syncReferenceOptions();
  }

  /** The Reference control lists the rows by name, then "None", and shows the row the run will use. */
  private syncReferenceOptions(): void {
    const select = this.referenceSelect;
    if (!select) return;
    const labels = [...this.entries.map((entry, index) =>
      entry.nameInput.value.trim() || entry.selectedVaultPlasmid?.name || `Sequence ${index + 1}`), "None"];
    if (labels.length !== select.options.length || labels.some((label, index) => select.options[index].textContent !== label)) {
      select.replaceChildren();
      labels.forEach((label, index) => select.createEl("option", { text: label, attr: { value: index < this.entries.length ? String(index) : "none" } }));
    }
    const reference = this.referenceForRun();
    select.value = reference ? String(this.entries.indexOf(reference)) : "none";
  }

  /** The one reference control: a row, or none; with a result on screen, the rows are aligned again with it. */
  private chooseReference(value: string): void {
    if (value === "none") this.noReference = true;
    else {
      const entry = this.entries[Number(value)];
      if (!entry) return;
      this.referenceEntry = entry;
      this.noReference = false;
    }
    this.updateCapacityHint();
    if (!this.alignmentRunning && this.resultsEl.querySelector(".molbio-msa-result-content")) void this.runAlignment("reference");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Autocomplete suggestions
  // ──────────────────────────────────────────────────────────────────────────

  private updateVaultLoadStatus(): string {
    const missing = this.entries.filter(entry => !(entry.sourceMode === "manual"
      ? msaPastedBases(entry.manualTextarea.value) ?? entry.manualTextarea.value
      : entry.selectedVaultPlasmid?.plasmid.sequence ?? "").trim()).length;
    const rowStatus = missing > 0
      ? `${missing.toLocaleString()} ${missing === 1 ? "row needs" : "rows need"} a sequence.`
      : "";
    // The top line says only what the footer does not: whether the vault list loaded.
    this.vaultLoadStatusEl?.setText(this.vaultLoadError ?? "");
    return rowStatus;
  }

  private renderSourceMatches(
    entry: SequenceEntry,
    query: string,
    showRecovery: boolean,
  ): void {
    const dna = alignmentSearchDna(query);
    const wasOpen = entry.suggestionsEl.style.display !== "none" || entry.recoveryEl.style.display !== "none";
    const matches = searchMsaVaultSources(this.vaultPlasmids, query, 8);
    // DNA in the search is offered as a source after any vault match, never instead of one.
    this.renderSuggestions(entry.suggestionsEl, matches.ready, entry, entry.plasmidInput, dna ? () => {
      entry.manualTextarea.value = dna;
      // The name a vault pick gave this row belonged to that record, not to the pasted bases.
      if (entry.pickedName !== undefined && entry.nameInput.value === entry.pickedName) entry.nameInput.value = "";
      entry.pickedName = undefined;
      entry.selectedVaultPlasmid = null;
      entry.plasmidInput.value = "";
      entry.modeSwitchBtn.click();
      entry.manualTextarea.focus({ preventScroll: true });
    } : null);
    this.renderRecoverySources(entry.recoveryEl, showRecovery ? matches.needsSequence : [], entry);
    const pickerOpen = entry.suggestionsEl.style.display !== "none"
      || entry.recoveryEl.style.display !== "none";
    entry.plasmidInput.setAttribute("aria-expanded", String(pickerOpen));
    if (pickerOpen && !wasOpen) {
      // Opens on the side of the field with room, once: the list stays put while the user types.
      const pop = entry.suggestionsEl.parentElement!;
      const area = pop.closest(".molbio-msa-form-body")?.getBoundingClientRect();
      const header = entry.plasmidInput.closest(".molbio-msa-entry-header")!.getBoundingClientRect();
      const below = (area?.bottom ?? Infinity) - header.bottom;
      pop.toggleClass("is-above", below < pop.offsetHeight + 8 && header.top - (area?.top ?? 0) > below);
    }
    this.syncSourcePickerScope();
  }

  private closeSourceMatches(entry: SequenceEntry): void {
    entry.suggestionsEl.hide();
    entry.recoveryEl.hide();
    entry.plasmidInput.setAttribute("aria-expanded", "false");
    entry.plasmidInput.removeAttribute("aria-activedescendant");
    for (const item of suggestionItems(entry.suggestionsEl)) {
      item.setAttribute("tabindex", "-1");
      item.removeClass("is-keyboard-active");
    }
    this.syncSourcePickerScope();
  }

  private syncSourcePickerScope(): void {
    if (!this.sourcePickerScope) return;
    const pickerOpen = !!this.cancelOverviewGesture || this.entries.some((entry) => (
      entry.suggestionsEl.style.display !== "none"
      || entry.recoveryEl.style.display !== "none"
    ));
    if (pickerOpen && !this.sourcePickerScopeActive) {
      this.app.keymap?.pushScope(this.sourcePickerScope);
      this.sourcePickerScopeActive = true;
    } else if (!pickerOpen) {
      this.deactivateSourcePickerScope();
    }
  }

  private deactivateSourcePickerScope(): void {
    if (!this.sourcePickerScopeActive || !this.sourcePickerScope) return;
    this.app.keymap?.popScope(this.sourcePickerScope);
    this.sourcePickerScopeActive = false;
  }

  private renderSuggestions(
    container: HTMLElement,
    matches: VaultPlasmid[],
    entry: SequenceEntry,
    input: HTMLInputElement,
    usePasted: (() => void) | null = null,
  ): void {
    container.empty();
    if (matches.length === 0 && !usePasted) {
      container.hide();
      return;
    }
    container.style.removeProperty("display");
    for (const [index, vp] of matches.entries()) {
      const item = container.createDiv({ cls: "molbio-msa-suggestion-item" });
      item.id = `${container.id}-option-${index + 1}`;
      item.setAttribute("role", "option");
      item.setAttribute("tabindex", "-1");
      item.setAttribute("aria-selected", String(entry.selectedVaultPlasmid?.path === vp.path));
      item.createSpan({ text: vp.name, cls: "molbio-msa-suggestion-name" });
      const meta = item.createSpan({ cls: "molbio-msa-suggestion-meta" });
      const duplicateName = this.vaultPlasmids.some((source) => source.name === vp.name && source.path !== vp.path);
      const location = duplicateName ? vp.path : vp.folder;
      const sourceLocation = location && location !== "/" ? ` \u00b7 ${location}` : "";
      const fasta = this.vaultFastaFiles.get(vp.path);
      meta.setText(fasta
        ? `FASTA \u00b7 ${fasta.rows.length} ${plural(fasta.rows.length, { one: "record", other: "records" })}${sourceLocation}`
        : `${vp.plasmid.length} bp \u00b7 ${vp.plasmid.topology}${sourceLocation}`);
      const pick = (returnFocus: boolean) => {
        if (fasta) {
          this.closeSourceMatches(entry);
          if (returnFocus) this.focusAfterVaultPick(entry);
          void this.pickVaultFasta(entry, fasta, returnFocus);
          return;
        }
        entry.pendingVaultFastaPick = undefined;
        entry.selectedVaultPlasmid = vp;
        input.value = vp.name;
        entry.nameInput.value = vp.name;
        entry.pickedName = vp.name;
        this.populateFeatureOptions?.(entry);
        this.syncEntryName(entry);
        this.closeSourceMatches(entry);
        this.clearEntryValidation(entry);
        this.updateCapacityHint();
        if (returnFocus) this.focusAfterVaultPick(entry);
      };
      bindAlignmentOption(item, container, input, pick);
    }
    if (usePasted) renderPastedAlignmentOption(container, input, usePasted);
  }

  private focusAfterVaultPick(entry: SequenceEntry): void {
    // Return focus without opening the just-closed suggestion list again.
    if (document.activeElement !== entry.plasmidInput) this.suppressedSourceFocusInput = entry.plasmidInput;
    entry.plasmidInput.focus();
    this.suppressedSourceFocusInput = null;
  }

  private renderRecoverySources(
    container: HTMLElement,
    matches: VaultPlasmid[],
    entry: SequenceEntry,
  ): void {
    container.empty();
    if (matches.length === 0) {
      container.hide();
      return;
    }
    container.style.removeProperty("display");
    container.createDiv({
      cls: "molbio-msa-source-recovery-heading",
      text: "Needs sequence before alignment",
    });
    for (const vp of matches) {
      const action = container.createEl("button", {
        cls: "molbio-msa-source-recovery-btn",
        attr: {
          type: "button",
          "aria-label": `Add sequence to ${vp.name}`,
        },
      });
      const icon = action.createSpan({ cls: "molbio-msa-source-recovery-icon" });
      setIcon(icon, "file-plus-2");
      const location = vp.folder && vp.folder !== "/" ? ` — ${vp.folder}` : "";
      action.createSpan({ cls: "molbio-msa-source-recovery-name", text: `${vp.name}${location}` });
      action.createSpan({ cls: "molbio-msa-source-recovery-action", text: "Add sequence" });
      action.addEventListener("click", () => this.openSequenceRecovery(entry, vp));
    }
  }

  private openSequenceRecovery(entry: SequenceEntry, source: VaultPlasmid, startupHint?: HTMLElement): void {
    const file = this.app.vault.getAbstractFileByPath(source.path);
    if (!(file instanceof TFile)) {
      notify.warn(`Could not open ${source.name} for sequence recovery.`);
      return;
    }
    this.closeSourceMatches(entry);
    const session = this.captureModalSession();
    new SequenceRecoveryModal({
      app: this.app,
      file,
      onApplied: () => {
        startupHint?.remove();
        void this.refreshRecoveredSource(entry, source.path, session, !!startupHint);
      },
    }).open();
  }

  private async refreshRecoveredSource(
    entry: SequenceEntry,
    path: string,
    session: number,
    onlyFillEmptyRow = false,
  ): Promise<void> {
    const isCurrent = (): boolean => (
      this.isModalSessionCurrent(session)
      && this.entries.includes(entry)
      && entry.rowEl.isConnected
    );
    if (!isCurrent()) return;
    try {
      const plasmids = await loadVaultPlasmids(this.app);
      if (!isCurrent()) return;
      // Vault FASTA files stay listed beside the refreshed plasmid notes.
      this.vaultPlasmids = plasmids.concat([...this.vaultFastaFiles.values()].map(fastaVaultSource));
      this.vaultLoadError = null;
      this.updateVaultLoadStatus();
      const recovered = this.vaultPlasmids.find((source) => source.path === path);
      if (!recovered?.plasmid.sequence?.trim()) {
        notify.warn("Sequence was added, but the MSA source could not refresh. Reopen Multiple-sequence alignment (MSA) and try again.");
        return;
      }
      if (onlyFillEmptyRow && (entry.sourceMode !== "plasmid" || !isEmptyEntry(entry) || entry.nameInput.value)) return;
      entry.selectedVaultPlasmid = recovered;
      entry.plasmidInput.value = recovered.name;
      if (!entry.nameInput.value.trim()) entry.nameInput.value = recovered.name;
      this.populateFeatureOptions(entry);
      this.syncEntryName(entry);
      this.clearEntryValidation(entry);
      this.updateCapacityHint();
      entry.plasmidInput.focus({ preventScroll: true });
    } catch {
      if (isCurrent()) {
        notify.warn("Sequence was added, but the MSA source could not refresh. Reopen Multiple-sequence alignment (MSA) and try again.");
      }
    }
  }

  private clearEntryValidation(entry: SequenceEntry): void {
    entry.rowEl.removeClass("is-invalid");
    entry.validationEl.empty();
    entry.validationEl.addClass("is-hidden");
    for (const input of [entry.manualTextarea, entry.plasmidInput, entry.regionInput]) {
      input.removeAttribute("aria-invalid");
      if (input.getAttribute("aria-describedby") === entry.validationEl.id) {
        input.removeAttribute("aria-describedby");
      }
    }
  }

  private showEntryValidation(
    entry: SequenceEntry,
    target: HTMLInputElement | HTMLTextAreaElement,
    message: string,
    action?: { label: string; onClick: () => void },
  ): void {
    this.clearEntryValidation(entry);
    entry.rowEl.addClass("is-invalid");
    entry.validationEl.createSpan({ text: message });
    if (action) {
      const actionBtn = entry.validationEl.createEl("button", {
        cls: "molbio-msa-entry-recovery-btn",
        text: action.label,
        attr: { type: "button" },
      });
      actionBtn.addEventListener("click", action.onClick);
    }
    entry.validationEl.removeClass("is-hidden");
    target.setAttribute("aria-invalid", "true");
    target.setAttribute("aria-describedby", entry.validationEl.id);
    target.focus({ preventScroll: true });
    entry.rowEl.scrollIntoView?.({ block: "center", behavior: "auto" });
  }

  private parseAlignmentRegion(value: string): { start: number; end: number } | null {
    const match = value.trim().replace(/(\d),(?=\d)/g, "$1").match(/^(\d+)\s*(?:\.\.|[-\u2013\u2014:])\s*(\d+)$/);
    if (!match) return null;
    const range = { start: Number(match[1]), end: Number(match[2]) };
    const { start, end } = range;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) return null;
    return range;
  }

  private effectiveEntryName(entry: SequenceEntry, index: number): string {
    const regionStr = entry.regionInput?.value?.trim() ?? "";
    const base = entry.sourceMode === "plasmid"
      ? (entry.nameInput?.value?.trim() || entry.selectedVaultPlasmid?.name || `Sequence ${index + 1}`)
      : (entry.nameInput?.value?.trim() || `Sequence ${index + 1}`);
    return regionStr ? `${base} (${regionStr})` : base;
  }

  /**
   * Validate and collect rows before mutating any busy/progress state. Returning
   * null means the first invalid row is already explained inline and focused.
   */
  private collectAlignmentSequences(): MsaSequenceInput[] | null {
    const sequences: MsaSequenceInput[] = [];
    // Typed FASTA headers become rows the same way a paste does.
    for (const entry of [...this.entries]) {
      if (entry.sourceMode === "manual" && !this.splitFastaEntry(entry)) return null;
    }

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      this.clearEntryValidation(entry);
      const fallbackName = entry.nameInput.value.trim() || `Sequence ${i + 1}`;

      if (entry.sourceMode === "plasmid") {
        if (!entry.selectedVaultPlasmid) {
          this.showEntryValidation(entry, entry.plasmidInput, "Choose a vault plasmid before aligning this row.");
          notify.warn(`${fallbackName}: choose a vault plasmid.`);
          return null;
        }

        let seq = entry.selectedVaultPlasmid.plasmid.sequence ?? "";
        if (!seq.trim()) {
          const selected = entry.selectedVaultPlasmid;
          this.showEntryValidation(
            entry,
            entry.plasmidInput,
            `“${selected.name}” has no sequence.`,
            {
              label: "Add sequence",
              onClick: () => this.openSequenceRecovery(entry, selected),
            },
          );
          notify.warn(`${entry.selectedVaultPlasmid.name}: no sequence available.`);
          return null;
        }

        const regionStr = entry.regionInput.value.trim();
        if (regionStr) {
          const regionMatch = this.parseAlignmentRegion(regionStr);
          if (!regionMatch) {
            this.showEntryValidation(entry, entry.regionInput, "Use a region like 1..500 or leave it blank.");
            notify.warn(`${fallbackName}: region must look like 1..500.`);
            return null;
          }
          try {
            seq = extractMsaRegion(seq, regionMatch, entry.selectedVaultPlasmid.plasmid.topology === "circular");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.showEntryValidation(entry, entry.regionInput, message);
            notify.warn(`${fallbackName}: ${message}`);
            return null;
          }
        }

        sequences.push({
          name: `${entry.nameInput.value.trim() || entry.selectedVaultPlasmid.name}${regionStr ? ` (${regionStr})` : ""}`,
          sequence: seq,
          // Until the row's Circular box has synced to this source, the note's topology holds.
          circular: !regionStr && (entry.circularInput && entry.circularSource === entry.selectedVaultPlasmid.path
            ? entry.circularInput.checked : entry.selectedVaultPlasmid.plasmid.topology === "circular"),
        });
        continue;
      }

      let seq = msaPastedBases(entry.manualTextarea.value);
      if (seq === null) {
        const message = "Remove non-ASCII sequence characters before aligning.";
        this.showEntryValidation(entry, entry.manualTextarea, message);
        notify.warn(`${fallbackName}: ${message}`);
        return null;
      }
      if (!seq) {
        this.showEntryValidation(entry, entry.manualTextarea, "Paste a sequence or switch this row to Vault file.");
        notify.warn(`${fallbackName}: add a sequence.`);
        return null;
      }
      const regionStr = entry.regionInput?.value?.trim() ?? "";
      if (regionStr) {
        const regionMatch = this.parseAlignmentRegion(regionStr);
        if (!regionMatch) {
          this.showEntryValidation(entry, entry.regionInput, "Use a region like 1..500 or leave it blank.");
          notify.warn(`${fallbackName}: region must look like 1..500.`);
          return null;
        }
        try {
          seq = extractMsaRegion(seq, regionMatch, Boolean(entry.circularInput?.checked));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.showEntryValidation(entry, entry.regionInput, message);
          notify.warn(`${fallbackName}: ${message}`);
          return null;
        }
      }
      sequences.push({
        name: `${entry.nameInput.value.trim() || `Sequence ${i + 1}`}${regionStr ? ` (${regionStr})` : ""}`,
        sequence: seq,
        ...(!regionStr && entry.circularInput?.checked ? { circular: true } : {}),
      });
    }

    // Inline duplicate-name validation so rows remain unambiguous across results, trees, and exports.
    const seenNames = new Map<string, number>();
    for (let i = 0; i < sequences.length; i++) {
      const key = sequences[i].name;
      if (seenNames.has(key)) {
        const dupEntry = this.entries[i];
        dupEntry.nameInput.hidden = false;
        const rename = dupEntry.rowEl.querySelector<HTMLButtonElement>(".molbio-msa-rename-btn");
        if (rename) rename.hidden = true;
        const message = `Duplicate name "${key}". Rename one row before aligning.`;
        this.showEntryValidation(dupEntry, dupEntry.nameInput, message);
        notify.warn(message);
        return null;
      }
      seenNames.set(key, i);
    }

    const rows = sequences.map((row, index) => ({ ...row, orientation: (this.entries[index].orientationSelect?.value ?? "auto") as MsaOrientation }));
    // The reference is row 1 of the run: preparation orients and rotates against it.
    // With no reference, the run order depends only on the sequences.
    const reference = Math.max(0, this.entries.indexOf(this.referenceForRun()!));
    const order = this.noReference ? msaNoReferenceOrder(rows) : [reference, ...rows.keys()].filter((index, at) => at === 0 || index !== reference);
    // In row order, so a run with no reference can show its rows as entered.
    this.runEntries = new Map(rows.map((row, index) => [row.name, this.entries[index]]));
    return order.map((index) => rows[index]);
  }

  /** The reference note's CDS features, when the reference row came from a vault plasmid; on a circular one, those across the origin too. */
  private referenceCdsFeatures(result: MsaResult): MsaCds[] {
    const entry = this.runEntries?.get(result.aligned[0]?.name ?? "");
    const plasmid = entry?.sourceMode === "plasmid" ? entry.selectedVaultPlasmid?.plasmid : undefined;
    const circularLength = plasmid?.topology === "circular" ? plasmid.length : 0;
    return (plasmid?.features ?? []).filter((feature) => /^cds$/i.test(String(feature.type)) && feature.strand !== 0
      && (feature.start <= feature.end || (circularLength > 0 && feature.start <= circularLength)))
      .map((feature) => ({ ...feature, circularLength }));
  }

  /** With no reference, which row the strands and origins were set against. */
  private noReferenceAnchorNote(result: MsaResult): string {
    const anchor = this.noReferenceAnchors?.get(result);
    return anchor ? `With no reference, strand and origin follow ${anchor}, the longest sequence.` : "";
  }

  /** The chosen reference row, else the first vault plasmid, else row 1; none with "No reference". */
  private referenceForRun(): SequenceEntry | undefined {
    if (this.noReference) return undefined;
    return (this.referenceEntry && this.entries.includes(this.referenceEntry) ? this.referenceEntry : null)
      ?? this.entries.find((entry) => entry.sourceMode === "plasmid" && entry.selectedVaultPlasmid) ?? this.entries[0];
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Mode override
  // ──────────────────────────────────────────────────────────────────────────

  private setForcedMode(mode: "dna" | "protein" | null): void {
    this.forcedMode = mode;
    // Update aria-pressed on all 3 buttons
    this.modeToggleAutoBtn?.setAttribute("aria-pressed", mode === null ? "true" : "false");
    this.modeToggleDnaBtn?.setAttribute("aria-pressed", mode === "dna" ? "true" : "false");
    this.modeToggleProteinBtn?.setAttribute("aria-pressed", mode === "protein" ? "true" : "false");
    // Update mode indicator text + icon
    if (mode === "dna") {
      this.modeIndicatorEl.textContent = "Mode: DNA (forced)";
      if (this.modeIconEl) setIcon(this.modeIconEl, "dna");
    } else if (mode === "protein") {
      this.modeIndicatorEl.textContent = "Mode: Protein (forced)";
      if (this.modeIconEl) setIcon(this.modeIconEl, "flask-conical");
    } else {
      this.modeIndicatorEl.textContent = "Mode: auto-detect";
      if (this.modeIconEl) setIcon(this.modeIconEl, "dna");
    }
    this.updateSettingsSummary();
    this.updateCapacityHint();
    this.markResultsStale();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Alignment execution
  // ──────────────────────────────────────────────────────────────────────────

  private async runAlignment(trigger: "align" | "reference" = "align"): Promise<void> {
    if (this.entries.some(entry => entry.pendingVaultFastaPick)) return;
    // The previous result stays until a new result or an error replaces it,
    // so Cancel leaves it in place.
    const clearResults = (): void => {
      this.translationRebuildGeneration++;
      this.resultsEl.empty();
      this.selectedSourceCodon = null;
      this.openTabBtn = null;
      this.alignBtn?.classList.add("mod-cta");
      this.setAlignButtonLabel(false);
    };

    // Validate first. Invalid rows remain ordinary editable rows with an inline
    // explanation; the modal must not flash a false progress state or expose a
    // Cancel action for work that never started.
    const sequences = this.collectAlignmentSequences();
    if (!sequences) return;
    const backend = this.currentBackend();
    const forcedMode = this.forcedMode;
    const noReference = this.noReference === true;
    const rowOrder = [...this.runEntries.keys()];
    const importedSources = [...new Set(this.entries.flatMap(entry =>
      entry.sourceMode === "manual" && entry.vaultFileSource ? [entry.vaultFileSource] : []))];
    const sourceRevisions = importedSources.map(source => source.revision);
    for (const [rowName, entry] of this.runEntries) {
      if (entry.sourceMode !== "plasmid" || !entry.selectedVaultPlasmid) continue;
      const selected = entry.selectedVaultPlasmid;
      const range = this.parseAlignmentRegion(entry.regionInput.value) ?? undefined;
      sourceRevisions.push({ path: selected.path, revision: selected.sourceRevision!, rowName,
        inputRevision: msaSourceInputRevision(selected.plasmid, range), range });
    }
    const consensusThreshold = this.consensusThreshold ?? "plurality";
    const reportSources: MsaReportSourceMetadata = {
      backendLabel: backend.label,
      backendModuleId: backend.moduleId ?? "builtin-msa",
      sourceNotePaths: [...new Set(sourceRevisions.map(source => source.path))],
      sourceRevisions,
      isPrivate: importedSources.some(source => source.isPrivate) || this.entries.some((entry) =>
        entry.sourceMode === "plasmid" && entry.selectedVaultPlasmid?.isPrivate === true),
      consensusThreshold,
    };
    if (sequences.length < 2) {
      clearResults();
      this.resultsEl.createEl("p", {
        cls: "molbio-msa-form-error",
        text: "Add at least two sequences before aligning.",
      });
      this.revealResults();
      notify.warn("At least 2 sequences are required for MSA.");
      return;
    }
    try {
      await assertMsaSourceRevisions(this.app.vault, reportSources.sourceRevisions);
      assertMsaSequenceBudgets(sequences, backend.type === "builtin" ? "builtin" : "external");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      clearResults();
      this.resultsEl.createEl("p", {
        cls: "molbio-msa-form-error",
        text: message,
      });
      this.revealResults();
      notify.warn(message);
      return;
    }

    // Abort any previous in-flight alignment (e.g. a programmatic repeat)
    // only after the new request has passed preflight.
    this.alignmentOpenGeneration++;
    this.abortController?.abort();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.alignmentRunning = true;
    // Disable align button
    const alignBtn = this.contentEl.querySelector<HTMLButtonElement>(".molbio-msa-align-btn");
    if (alignBtn) alignBtn.disabled = true;
    // Reveal the in-flight Cancel button so users can stop the run without
    // closing the modal.
    this.setRunControlsActive(true);

    try {
      // Resolve one explicit alphabet for scoring, consensus semantics, saved
      // provenance, and downstream units. Valid IUPAC ambiguity remains DNA.
      const { alphabet, options: baseBuiltinOptions } = resolveMsaConfiguration(sequences, forcedMode);
      const builtinOptions = {
        ...baseBuiltinOptions,
        ...(this.gapOpenOverride !== undefined ? { gapOpen: this.gapOpenOverride } : {}),
        ...(this.gapExtendOverride !== undefined ? { gapExtend: this.gapExtendOverride } : {}),
        ...(this.freeEndGapsOverride !== undefined ? { freeEndGaps: this.freeEndGapsOverride } : {}),
      };
      const useProtein = alphabet === "protein";

      // Update mode indicator only when in Auto mode (forced mode display was
      // already set by setForcedMode).
      if (forcedMode === null && this.forcedMode === null) {
        if (useProtein) {
          this.modeIndicatorEl.textContent = "Mode: Protein (auto-detected)";
          if (this.modeIconEl) setIcon(this.modeIconEl, "flask-conical");
        } else {
          this.modeIndicatorEl.textContent = "Mode: DNA (auto-detected)";
          if (this.modeIconEl) setIcon(this.modeIconEl, "dna");
        }
      }

      // Run alignment (yield to event loop first)
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      this.lastBackendLabel = backend.label;
      this.lastBackendModuleId = backend.moduleId ?? "builtin-msa";
      const onProgress = (progress: import("../plasmid/msa").MsaProgress): void => {
        if (signal.aborted) return;
        const completed = Math.floor(progress.done);
        const current = progress.done - completed;
        const detail = current > 0 ? ` · ${Math.floor(current * 100)}% of this ${progress.phase === "pairs" ? "pair" : progress.phase === "prepare" ? "sequence" : "merge"}` : "";
        this.reportRunProgress(
          progress.fraction,
          `${progress.phase === "pairs" ? "Comparing pairs" : progress.phase === "prepare" ? "Preparing sequences" : "Merging profiles"} ${completed}/${progress.total}${detail}`,
        );
      };
      let result: MsaResult;
      if (backend.type === "builtin") {
        if (this.alignmentClient) {
          result = await this.alignmentClient.msa(sequences, builtinOptions, signal, alphabet, onProgress, noReference ? undefined : sequences[0].name);
        } else {
          assertMsaMainThreadFallbackSafe(sequences);
          result = await progressiveAlign({
            sequences,
            reference: noReference ? undefined : sequences[0].name,
            options: builtinOptions,
            alphabet,
            consensusThreshold,
            onAlignmentProgress: onProgress,
            signal,
          });
        }
      } else {
        const prepared = prepareMsaInputs(sequences, alphabet);
        result = await this.runModuleBackend(backend, prepared.sequences, alphabet, signal);
        result = applyMsaInputAdjustments(result, prepared.adjustments);
        if (!noReference) {
          const directComparisons = [];
          let directCells = 0;
          for (let index = 1; index < sequences.length; index++) {
            const pairInputs = [sequences[0], sequences[index]];
            // External aligners accept larger inputs than the built-in pair path.
            // A direct check must stay inside that path's existing limits.
            try {
              const lengths = assertMsaSequenceBudgets(pairInputs);
              const cells = (lengths[0] + 1) * (lengths[1] + 1);
              if (directCells + cells > MAX_MSA_TOTAL_PAIRWISE_CELLS) continue;
              if (!this.alignmentClient) assertMsaMainThreadFallbackSafe(pairInputs);
              directCells += cells;
            } catch { continue; }
            let pair: MsaResult;
            try {
              pair = this.alignmentClient
                ? await this.alignmentClient.msa(pairInputs, builtinOptions, signal, alphabet)
                : await progressiveAlign({ sequences: pairInputs, options: builtinOptions, signal, alphabet });
            } catch (error) {
              // A missing Worker must not invalidate an external alignment.
              if (error instanceof Error && error.message.startsWith("Built-in alignment needs the background Worker")) continue;
              throw error;
            }
            const notice = msaDirectComparison([result.aligned[0], result.aligned[index]], pair.aligned, alphabet);
            if (notice) directComparisons.push(notice);
          }
          if (directComparisons.length) result = { ...result, directComparisons };
        }
      }

      // If the modal was closed mid-run, the contentEl is empty and we'd
      // otherwise paint results into a detached node — bail silently.
      if (signal.aborted || !this.contentEl.isConnected) return;

      await assertMsaSourceRevisions(this.app.vault, reportSources.sourceRevisions);
      this.reportRunProgress?.(1, "Rendering alignment…");
      const thresholdedResult = (backend.type !== "builtin" || this.alignmentClient) && consensusThreshold !== "plurality"
        ? { ...result, consensus: computeMsaConsensus(result.aligned, result.alphabet, consensusThreshold) }
        : result;
      const treeResult = this.applyImportedTree(thresholdedResult);
      // With no reference, rows show in the order entered and are compared with the consensus.
      const reportResult: MsaResult & MsaComparison = noReference ? { ...treeResult, comparedWith: "consensus",
        aligned: msaRowsInInputOrder(treeResult.aligned, rowOrder),
        ...(treeResult.inputAdjustments ? { inputAdjustments: msaRowsInInputOrder(treeResult.inputAdjustments, rowOrder) } : {}) } : treeResult;
      this.reportSourcesByResult.set(reportResult, reportSources);
      if (noReference && sequences[0]) this.noReferenceAnchors?.set(reportResult, sequences[0].name);
      this.translationRebuildGeneration++;
      this.selectedSourceCodon = null;
      await this.renderResults(reportResult, signal);
      if (trigger === "align" && !signal.aborted && this.contentEl.isConnected) {
        this.collapseInputRows(reportResult.aligned.length);
        this.resultsEl.tabIndex = -1;
        this.resultsEl.setAttribute("aria-label", "Alignment result");
        // Drop the limits line before the scroll, so the result does not move after it lands.
        this.updateCapacityHint();
        this.revealResults();
        this.resultsEl.focus({ preventScroll: true });
      }

    } catch (err) {
      // Aborts are not user-facing errors — the modal is gone or a fresh run
      // is already in progress.
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      this.setRunControlsActive(false);
      const message = err instanceof Error ? err.message : String(err);
      clearResults();
      this.resultsEl.createEl("p", {
        text: `Error: ${message}`,
        cls: "molbio-seq-error",
      });
      this.updateCapacityHint();
      this.revealResults();
      notify.warn(message);

    } finally {
      if (this.abortController?.signal === signal) {
        this.alignmentRunning = false;
        this.updateCapacityHint();
      }
      // Hide the in-flight Cancel button on completion or error — only the
      // abort path leaves it hidden (the click
      // handler already hid it). Guard on isConnected to avoid touching a
      // torn-down node after onClose.
      if (this.abortController?.signal === signal && this.contentEl.isConnected) {
        this.setRunControlsActive(false);
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Results rendering
  // ──────────────────────────────────────────────────────────────────────────

  private collapseInputRows(count: number): void {
    const form = this.entriesContainer?.parentElement;
    if (!form) return;
    form.querySelector(".molbio-msa-edit-rows")?.remove();
    const summary = form.createDiv({ cls: "molbio-msa-edit-rows" });
    summary.createSpan({ text: `${count} sequences · ` });
    const edit = summary.createEl("button", { text: "Edit", attr: { type: "button", "aria-label": "Edit alignment inputs" } });
    form.prepend(summary);
    form.addClass("is-showing-result");
    edit.addEventListener("click", () => {
      form.removeClass("is-showing-result");
      summary.remove();
      const first = this.entries[0];
      if (first) (first.sourceMode === "manual" ? first.manualTextarea : first.plasmidInput).focus();
    });
  }

  /**
   * Scroll the form so the result, or the error that took its place, starts
   * where the eye is, instead of rendering below the fold unannounced.
   * One scroll of the form body, once the whole result is in place.
   */
  private revealResults(): void {
    const host = this.resultsEl.parentElement;
    if (!host) return;
    if (host.classList.contains("is-showing-result")) {
      host.scrollTop = 0;
      return;
    }
    host.scrollTop += this.resultsEl.getBoundingClientRect().top - host.getBoundingClientRect().top;
  }

  /** Paint in bounded batches; Cancel restores the prior complete result. */
  private async renderResults(result: MsaResult & MsaComparison, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.contentEl.isConnected) return;
    const { aligned, alphabet, consensus, conservation, guideTree } = result;
    // With no reference, every row is compared with the consensus instead of with row 1.
    const comparisonConsensus = msaComparisonConsensus(result);
    const comparator = comparisonConsensus === undefined ? aligned[0] : msaConsensusComparisonRow(aligned, consensus);
    const comparatorName = comparisonConsensus === undefined ? aligned[0]?.name ?? "" : "the consensus";
    const resultsHost = this.resultsEl;
    const resultsEl = document.createElement("div");
    resultsEl.className = "molbio-msa-result-content";
    const unit = msaResidueUnit(alphabet);
    const nSeqs = aligned.length;
    const alignLen = consensus.length;

    const previous = Array.from(resultsHost.childNodes);
    let complete = false;
    const restore = (): void => {
      if (resultsHost.firstChild === resultsEl) resultsHost.replaceChildren(...previous);
    };
    this.cleanupResultListeners?.();
    this.cleanupResultListeners = null;
    const isAborted = (): boolean => (signal?.aborted ?? false) || !this.contentEl.isConnected;
    let sliceStarted = performance.now();
    const yieldRender = async (): Promise<void> => {
      // A real task boundary also works in hosts/tests whose rAF is a microtask.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (isAborted()) throw new DOMException("Aborted", "AbortError");
      sliceStarted = performance.now();
    };
    signal?.addEventListener("abort", restore, { once: true });
    try {
    // A useful summary is visible before overview/grid allocation begins.
    const statsEl = resultsEl.createDiv({ cls: "molbio-msa-stats" });
    const summary = statsEl.createSpan({
      text: `${nSeqs} ${formatMsaAlphabetLabel(aligned, alphabet)} sequences aligned across ${alignLen.toLocaleString()} columns.`,
      cls: "molbio-msa-stats-text",
    });
    const preview = resultsEl.createEl("pre", {
      cls: "molbio-msa-render-preview",
      text: aligned.slice(0, 3).map(row => `${row.name}\n${row.sequence.slice(0, 60)}`).join("\n"),
      attr: { "aria-label": "First 60 alignment columns" },
    });
    resultsHost.replaceChildren(resultsEl);
    await nextFrame();
    await yieldRender();
    const rowStats = msaReferenceRows(aligned, alphabet, comparisonConsensus);
    const conflicts = msaReadConflicts(aligned, alphabet, comparator.sequence);
    // Each row base against base, once, not once per column page.
    const baseIdentities = aligned.map((row) => msaRowBaseIdentity(row.sequence, comparator.sequence, alphabet));

    // Map reference base numbers back to their source coordinates (region, reverse complement, or rotated origin).
    const referenceRange = aligned[0]?.name.match(/\((\d+)(?:\.\.|[:-])(\d+)\)$/);
    const referenceSource: MsaRowSource = {
      range: referenceRange ? this.reportSourcesByResult.get(result)?.sourceRevisions?.map((revision) => revision.range)
        .find((range) => range?.start === Number(referenceRange[1]) && range.end === Number(referenceRange[2])) : undefined,
      reverse: aligned[0]?.orientation === "reverse-complement",
      rotation: aligned[0]?.rotation ?? 0,
    };

    // ── Summary stats ─────────────────────────────────────────────────────
    // The agreement the tab and the PDF show too: a fraction only when every
    // row covers every column, else the differences by kind and row, so an
    // insert with vector arms does not read "7.6% of the 792 columns ... match".
    const agreement = msaAgreement(result, rowStats);
    summary.textContent = `${nSeqs} ${formatMsaAlphabetLabel(aligned, alphabet)} sequences aligned across ${alignLen.toLocaleString()} columns; ${agreement.text}.`;
    if (comparisonConsensus !== undefined) statsEl.createDiv({ cls: "molbio-msa-input-adjustment molbio-msa-comparison-note", text: MSA_CONSENSUS_COMPARISON_NOTE });
    const adjusted = (result.inputAdjustments ?? []).filter((adjustment) =>
      adjustment.orientation === "reverse-complement"
      || Boolean(adjustment.rotation)
      || Boolean(adjustment.orientationUndecided)
      || Boolean(adjustment.placementAmbiguous)
      || Boolean(adjustment.rotationAmbiguous),
    );
    for (const adjustment of adjusted) statsEl.createDiv({ cls: "molbio-msa-input-adjustment", text: msaInputAdjustmentSummary(adjustment) });
    const anchorNote = this.noReferenceAnchorNote(result);
    if (adjusted.length && anchorNote) statsEl.createDiv({ cls: "molbio-msa-input-adjustment", text: anchorNote });
    const overhanging = alphabet === "dna" && comparisonConsensus === undefined ? msaOppositeOverhangs(aligned).join(", ") : "";
    if (overhanging) {
      statsEl.createDiv({ cls: "molbio-msa-input-adjustment",
        text: `${aligned[0].name} and ${overhanging} overhang at opposite ends, as a circular sequence with another origin does: tick Circular for ${overhanging} and align again.` });
    }
    for (const row of rowStats) {
      const notice = formatMsaUncomparedOverhang(row, unit);
      if (notice) statsEl.createDiv({ cls: "molbio-msa-input-adjustment", text: notice });
      const lowIdentity = formatMsaLowIdentity(row);
      if (lowIdentity) statsEl.createDiv({ cls: "molbio-msa-input-adjustment", text: lowIdentity });
    }
    for (const warning of result.treeMetadata?.warnings ?? []) {
      statsEl.createSpan({ cls: "molbio-export-warning molbio-export-warning--warning", text: warning });
    }
    // Row statistics compare each row with the reference, row 1, or with the
    // consensus; the form's Reference control changes it and realigns.

    // ── Color legend & view options strip ─────────────────────────────────
    const legendEl = resultsEl.createDiv({ cls: "molbio-msa-legend molbio-msa-view-options" });
    legendEl.createSpan({ text: "Matches are plain · mismatches highlighted · gaps marked", cls: "molbio-msa-legend-label" });
    let activeColorMode: MsaColorMode = this.colorMode ?? "mismatches";
    let activeMatchDots = Boolean(this.showMatchDots);
    const colorLabel = legendEl.createEl("label", { cls: "molbio-msa-color-mode-label" });
    colorLabel.createSpan({ text: "Color" });
    const colorSelect = colorLabel.createEl("select", {
      cls: "molbio-msa-color-mode-select",
      attr: { "aria-label": "Alignment color scheme" },
    });
    colorSelect.createEl("option", { value: "mismatches", text: "Mismatches" });
    colorSelect.createEl("option", {
      value: "residues",
      text: alphabet === "protein" ? "ClustalX" : "Nucleotide",
    });
    colorSelect.createEl("option", { value: "conservation", text: "Conservation" });
    colorSelect.value = activeColorMode;

    const dotsLabel = legendEl.createEl("label", { cls: "molbio-msa-dots-toggle" });
    const dotsCheckbox = dotsLabel.createEl("input", { attr: { type: "checkbox" } });
    dotsCheckbox.checked = activeMatchDots;
    dotsLabel.createSpan({ text: "Show matches as dots (.)" });

    // ── Translation frame chip strip ─────────────────────
    // Sits above the alignment grid so its state persists visually while the
    // user scrolls. Clicking a chip re-renders the per-block translation
    // rows in-place without re-running alignment (rebuildTranslation()).
    let translationCodonCache: MsaTranslationCodonCache | undefined;
    // The consensus, or the row the scientist chose: a clone's own codons.
    let translated = { sequence: consensus, name: "consensus" };
    if (alphabet === "dna") {
      translationCodonCache = createMsaTranslationCodonCache(consensus);
      // The controls start closed so the alignment rows lead; they
      // stay open once a frame is on.
      const translationDetails = resultsEl.createEl("details", { cls: "molbio-msa-translation-details" });
      translationDetails.open = this.translationFrame !== "off";
      translationDetails.createEl("summary", { cls: "molbio-msa-section-header" }).createEl("h4", { text: "Translation" });
      const translationStripEl = translationDetails.createDiv({
        cls: "molbio-msa-translation-strip",
      });
      const retranslate = (): void => {
        // Drop frames from the prior choice so cycling through all six does
        // not retain every consensus-wide codon array for the modal's life.
        translationCodonCache = createMsaTranslationCodonCache(translated.sequence);
        void this.rebuildTranslationRows(translated.sequence, translationCodonCache, translated.name);
      };
      let frameNote: HTMLElement | null = null;
      const chips = (): HTMLElement => buildMsaFrameChipStrip(translationStripEl.ownerDocument, this.translationFrame, (frame) => {
        this.translationFrame = frame;
        frameNote?.setText("");
        retranslate();
      });
      let chipStrip = translationStripEl.appendChild(chips());
      const rowLabel = translationStripEl.createEl("label", { cls: "molbio-msa-translation-source" });
      rowLabel.createSpan({ text: "Translate" });
      const rowSelect = rowLabel.createEl("select");
      rowSelect.createEl("option", { text: "Consensus", attr: { value: "" } });
      aligned.forEach((row, index) => rowSelect.createEl("option", { text: row.name, attr: { value: String(index) } }));
      // A reference CDS sets the frame in which the chosen row's codons start where the CDS does.
      const cdsList = this.referenceCdsFeatures(result)
        .filter((cds) => msaCdsFrame(aligned[0].sequence, aligned[0].sequence, referenceSource, rowStats[0].length, cds) !== null);
      const cdsSelect = cdsList.length ? translationStripEl.createEl("label", { cls: "molbio-msa-translation-source" }) : null;
      cdsSelect?.createSpan({ text: "Frame from CDS" });
      const cdsPicker = cdsSelect?.createEl("select");
      cdsPicker?.createEl("option", { text: "None", attr: { value: "" } });
      cdsList.forEach((cds, index) => cdsPicker?.createEl("option", { text: `${cds.name} (${cds.start}..${cds.end})`, attr: { value: String(index) } }));
      frameNote = cdsSelect ? translationStripEl.createSpan({ cls: "molbio-msa-translation-source", attr: { "aria-live": "polite" } }) : null;
      const applyCdsFrame = (): void => {
        const cds = cdsList[Number(cdsPicker?.value)];
        frameNote?.setText("");
        if (!cdsPicker?.value || !cds) return;
        const frame = msaCdsFrame(translated.sequence, aligned[0].sequence, referenceSource, rowStats[0].length, cds);
        if (frame === null) return;
        if (frame === "off") frameNote?.setText(`${translated.name} covers none of ${cds.name}, so translation is off.`);
        this.translationFrame = frame;
        chipStrip.replaceWith(chipStrip = chips());
      };
      rowSelect.addEventListener("change", () => {
        const row = aligned[Number(rowSelect.value)];
        translated = rowSelect.value && row ? { sequence: row.sequence, name: row.name } : { sequence: consensus, name: "consensus" };
        applyCdsFrame();
        retranslate();
      });
      cdsPicker?.addEventListener("change", () => {
        applyCdsFrame();
        retranslate();
      });
    } else {
      this.translationFrame = "off";
      this.selectedSourceCodon = null;
    }

    // ── Sequence logo (above the alignment) ───────────────────────────────
    // `computeLogoColumns` iterates aligned.length × alignLen
    // (~250K for N=50,L=5000) and `renderLogo` produces an SVG with thousands
    // of glyphs. Most users never look at the logo, so deferring behind a
    // `<details>` keeps the result paint fast and only pays the cost when
    // the user actually expands.
    // The logo and the full names are optional; they sit below the
    // alignment, before the tree, so the rows lead.
    const belowGrid = document.createElement("div");
    belowGrid.className = "molbio-msa-below-grid";
    if (aligned.length > 0) {
      const logoSection = belowGrid.createDiv({ cls: "molbio-msa-logo-section" });
      const logoDetails = logoSection.createEl("details", { cls: "molbio-msa-logo-details" });
      const logoSummary = logoDetails.createEl("summary", { cls: "molbio-msa-section-header" });
      logoSummary.createEl("h4", { text: "Sequence logo" });
      const logoHost = logoDetails.createDiv({ cls: "molbio-msa-logo-host" });
      let logoRendered = false;
      const renderLogoOnce = (): void => {
        if (logoRendered || !logoDetails.open) return;
        logoRendered = true;
        try {
          const columns = computeLogoColumns(
            aligned.map((a) => a.sequence),
            { alphabet: alphabet === "protein" ? "protein" : "auto" },
          );
          const logoSvg = renderLogo(columns, { columnWidth: 14, height: 60 });
          logoHost.appendChild(logoSvg);
        } catch (err) {
          logoHost.createEl("p", {
            text: `Could not render logo: ${err instanceof Error ? err.message : String(err)}`,
            cls: "molbio-seq-error",
          });
        }
      };
      logoDetails.addEventListener("toggle", renderLogoOnce);
    }

    // ── Aligned sequences grid ────────────────────────────────────────────
    // Only one exact coordinate page is mounted at a time. Alignment, copy,
    // export, tree, and translation computation still use the complete result.
    const pagingControls = resultsEl.createDiv({ cls: "molbio-msa-progressive-controls" });
    const previousColumnsBtn = pagingControls.createEl("button", {
      cls: "molbio-msa-copy-btn",
      text: "Previous columns",
      attr: { type: "button", "aria-label": "Previous columns: Show previous alignment columns" },
    });
    const pagingStatus = pagingControls.createSpan({
      cls: "molbio-msa-progressive-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    const nextColumnsBtn = pagingControls.createEl("button", {
      cls: "molbio-msa-copy-btn",
      text: "Next columns",
      attr: { type: "button", "aria-label": "Next columns: Show next alignment columns" },
    });
    const names = belowGrid.createEl("details", { cls: "molbio-msa-full-names molbio-msa-logo-details" });
    names.createEl("summary", { cls: "molbio-msa-section-header" }).createEl("h4", { text: "Full sequence names" });
    names.createEl("pre", { text: aligned.map((row) => row.name + (row.orientation === "reverse-complement" ? " (reverse complement)" : "")).join("\n") });
    const overviewLabel = resultsEl.createDiv({ cls: "molbio-msa-overview-label", text: "Overview · substitutions above, gaps below" });
    overviewLabel.setAttribute("aria-description", "Click or use arrow keys to choose a column");
    const visibleText = overviewLabel.createSpan({ cls: "molbio-msa-overview-visible" });
    if (rowStats.some(row => row.lowIdentityRegions?.length)) overviewLabel.append(" · shaded spans: low identity");
    await yieldRender();
    let overviewWidth = 0;
    let previewColumn: number | null = null;
    const overview = await createMsaOverviewYielding(yieldRender, document, aligned, (column) => {
      const end = Number(gridEl.dataset.columnEnd);
      if (overviewWidth) visibleText.textContent = "Viewing " + (column + 1).toLocaleString() + "–" + (column + overviewWidth).toLocaleString();
      if (overviewWidth && overview.classList.contains("is-dragging")
        && (previewColumn !== null || column < Number(gridEl.dataset.columnStart) - 1 || column + overviewWidth > end)) {
        // A single movement may cross dozens of pages. Render just the
        // visible letters until release, then restore a scrollable page.
        previewColumn = column;
        void renderGridPage(column, false, true);
        return;
      }
      void revealColumn(column);
    }, alphabet,
      comparisonConsensus === undefined ? {} : { consensus: comparisonConsensus });
    overview.addEventListener("msa-overview-grab", event => {
      this.cancelOverviewGesture = (event as CustomEvent<() => void>).detail;
      this.syncSourcePickerScope();
    });
    overview.addEventListener("msa-overview-release", () => {
      this.cancelOverviewGesture = undefined;
      this.syncSourcePickerScope();
      if (previewColumn === null || isAborted()) return;
      const column = previewColumn;
      previewColumn = null;
      void revealColumn(column, true);
    });
    resultsEl.appendChild(overview);
    const gridEl = resultsEl.createDiv({ cls: "molbio-msa-grid molbio-msa-horizontal" });
    gridEl.dataset.msaColorMode = activeColorMode;
    resultsEl.appendChild(belowGrid);
    gridEl.tabIndex = 0;
    gridEl.setAttribute("role", "region");
    gridEl.setAttribute("aria-label", "Aligned sequences; scroll horizontally to inspect columns");
    const handleTranslationCodonActivate = (event: MouseEvent | KeyboardEvent): void => {
      const selected = handleMsaTranslationCodonActivation(gridEl, event);
      if (selected) {
        this.selectedSourceCodon = selected;
      }
    };
    gridEl.addEventListener("click", handleTranslationCodonActivate);
    gridEl.addEventListener("keydown", handleTranslationCodonActivate);

    // Column colour class based on conservation
    function conservationClass(score: number, ch: string): string {
      if (ch === "-") return "molbio-msa-gap";
      if (score >= 0.9) return "molbio-msa-high";
      if (score >= 0.6) return "molbio-msa-med";
      return "molbio-msa-low";
    }

    // Keep the first row of the current page for measuring character width.
    // Searching the entire grid on every resize can stall a long result.
    let pitchRow: HTMLElement | undefined;
    const appendChars = async (
      target: HTMLElement,
      source: string,
      colStart: number,
      colEnd: number,
      lowIdentityRegions?: [number, number][],
      isReferenceOrConsensus = false,
    ): Promise<void> => {
      let frag = document.createDocumentFragment();
      for (let col = colStart; col < colEnd; col++) {
        const ch = source[col] ?? "-";
        const isGap = ch === "-" || ch === ".";
        const consCls = conservationClass(conservation[col] ?? 0, ch);
        const comparison = msaCompareResidues(ch, comparator?.sequence[col] ?? "-", alphabet);
        const lowIdentity = !isGap && lowIdentityRegions?.some(([start, end]) => col >= start && col < end);
        const baseCls = lowIdentity ? "molbio-msa-low-identity" : isGap ? "molbio-msa-base-gap" : comparison === true ? "molbio-msa-match" : comparison === false ? "molbio-msa-mismatch" : "";
        const span = document.createElement("span");
        let cls: string;
        if (activeColorMode === "residues") {
          const resCls = isGap ? "molbio-msa-base-gap" : msaResidueColorClass(ch, alphabet);
          cls = ["molbio-msa-char", resCls, comparison === false && !isReferenceOrConsensus ? "molbio-msa-mismatch" : "", lowIdentity ? "molbio-msa-low-identity" : ""].filter(Boolean).join(" ");
        } else if (activeColorMode === "conservation") {
          cls = getCharClass(consCls, isGap ? "molbio-msa-base-gap" : comparison === false && !isReferenceOrConsensus ? "molbio-msa-mismatch" : "");
        } else {
          cls = getCharClass(lowIdentity ? "" : consCls, baseCls);
        }
        if (!isReferenceOrConsensus && conflicts[col] && msaIsDefiniteResidue(ch, alphabet)) cls += " molbio-msa-read-conflict";
        const asDot = activeMatchDots && !isReferenceOrConsensus && !isGap && comparison === true;
        if (asDot) {
          cls += " is-match-dot";
          span.dataset.msaResidue = ch;
          span.textContent = ".";
        } else {
          span.textContent = ch;
        }
        span.className = cls;
        span.setAttribute("data-msa-column", String(col + 1));
        frag.appendChild(span);
        if (col % 64 === 63) {
          target.appendChild(frag);
          frag = document.createDocumentFragment();
          if (performance.now() - sliceStarted >= 6) await yieldRender();
        }
      }
      target.appendChild(frag);
    };

    // Reserve for the maximum six translation lanes so switching frames never
    // makes the currently mounted page exceed the same DOM budget.
    const renderedRowCount = nSeqs + 4 + (alphabet === "dna" ? 6 : 0);
    // Keep page starts on a ruler decade so the first two labels cannot collide.
    const CHUNK = 10;
    const pageChunk = Math.min(CHUNK, this.chunkSize ?? CHUNK);
    let msaFind: ReturnType<typeof createMsaFind> | null = null;
    let requestedColumnStart = 0;
    let gridRenderGeneration = 0;
    // Keep full-size pages for short alignments. Long imports need a smaller
    // render window to keep up with large jumps across the overview.
    const pageBudget = alignLen > 20_000
      ? Math.min(MSA_MODAL_DOM_CELL_BUDGET, Math.max(8_000, renderedRowCount * 400))
      : MSA_MODAL_DOM_CELL_BUDGET;

    const buildGridPage = async (requestedStart: number, previewOnly: boolean): Promise<void> => {
      const generation = ++gridRenderGeneration;
      const page = computeMsaColumnPage(
        renderedRowCount,
        alignLen,
        requestedStart,
        pageBudget,
        pageChunk,
      );
      if (previewOnly) {
        sliceStarted = performance.now();
        page.start = Math.floor(requestedStart / CHUNK) * CHUNK;
        page.end = Math.min(alignLen, requestedStart + overviewWidth + CHUNK);
      } else if (page.end < alignLen && requestedStart + overviewWidth > page.end) {
        // Overlap the next page so one step at a boundary still moves one
        // column. Leave some room for continued scrolling in both directions.
        const extra = Math.max(overviewWidth, Math.floor(page.columnsPerPage / 4));
        page.end = Math.min(alignLen, page.end + extra);
        const capacity = Math.floor(MSA_MODAL_DOM_CELL_BUDGET / renderedRowCount / pageChunk) * pageChunk;
        if (capacity > 0) {
          const start = Math.ceil((page.end - capacity) / pageChunk) * pageChunk;
          page.start = Math.max(page.start, Math.min(start, Math.floor(requestedStart / pageChunk) * pageChunk));
        }
      }
      page.end = Math.min(page.end, page.start + Math.floor(MSA_MODAL_DOM_CELL_BUDGET / renderedRowCount));
      page.estimatedCells = (page.end - page.start) * renderedRowCount;
      requestedColumnStart = requestedStart;
      previousColumnsBtn.disabled = true;
      nextColumnsBtn.disabled = true;
      gridEl.setAttribute("aria-busy", "true");
      // Keep the previous page visible until its replacement is complete.
      // Appending thousands of spans on screen forces repeated grid layout.
      const pageGrid = gridEl.ownerDocument.createElement("div");

      for (let chunk = page.start; chunk < page.end; chunk = page.end) {
        if (isAborted() || generation !== gridRenderGeneration) return;
        const chunkEnd = page.end;

        const blockEl = pageGrid.createDiv({ cls: "molbio-msa-block" });
        const header = blockEl.createDiv({ cls: "molbio-msa-seq-row molbio-msa-column-header" });
        const heading = header.createSpan({ cls: "molbio-msa-seq-label molbio-msa-row-stats" });
        for (const text of ["Sequence", `Length (${unit})`, "Subs", `Gap ${unit}`]) heading.createSpan({ text });
        heading.createSpan({ text: "Identity", attr: { "aria-description": msaComparisonNote(MSA_ROW_IDENTITY_NOTE, comparisonConsensus !== undefined) } });
        heading.createSpan({ text: "Coverage", attr: { "aria-description": msaComparisonNote(MSA_ROW_COVERAGE_NOTE, comparisonConsensus !== undefined) } });
        const ruler = header.createSpan({ cls: "molbio-msa-seq-chars molbio-msa-ruler" });
        for (let col = chunk; col < chunkEnd; col++) {
          const tick = ruler.createSpan({ cls: "molbio-msa-char" });
          if (col === chunk || (col + 1) % 10 === 0) tick.createSpan({ text: String(col + 1), cls: "molbio-msa-ruler-tick" });
          if (col % 64 === 63 && performance.now() - sliceStarted >= 6) await yieldRender();
        }
        // With no reference there are no reference base numbers; the columns are numbered above.
        if (comparisonConsensus === undefined) {
          const referenceRuler = blockEl.createDiv({ cls: "molbio-msa-seq-row molbio-msa-reference-ruler" });
          referenceRuler.createSpan({ text: `Reference ${alphabet === "protein" ? "residue" : "base"}`, cls: "molbio-msa-seq-label" });
          const referenceTicks = referenceRuler.createSpan({ cls: "molbio-msa-seq-chars molbio-msa-ruler" });
          let residue = chunk > 0 ? msaResiduesThrough(aligned[0].sequence, chunk - 1) : 0;
          for (let col = chunk; col < chunkEnd; col++) {
            const tick = referenceTicks.createSpan({ cls: "molbio-msa-char" });
            if (col % 64 === 63 && performance.now() - sliceStarted >= 6) await yieldRender();
            const ch = aligned[0].sequence[col];
            if (ch === undefined || ch === "-" || ch === ".") continue;
            const base = msaSourceResidueNumber(++residue, rowStats[0].length, referenceSource);
            if (base % 10 === 0) tick.createSpan({ text: base.toLocaleString(), cls: "molbio-msa-ruler-tick" });
          }
        }

        for (const [rowIndex, seq] of aligned.entries()) {
          if (isAborted() || generation !== gridRenderGeneration) return;
          const isReference = rowIndex === 0 && comparisonConsensus === undefined;
          const rowEl = blockEl.createDiv({ cls: `molbio-msa-seq-row molbio-msa-data-row${isReference ? " is-reference" : ""}` });
          rowEl.dataset.msaFindRow = String(rowIndex);
          const labelEl = rowEl.createSpan({
            cls: "molbio-msa-seq-label molbio-msa-row-stats",
          });
          labelEl.dataset.fullText = seq.name;
          labelEl.title = seq.name;
          const stats = rowStats[rowIndex];
          const nameEl = labelEl.createSpan({ cls: "molbio-msa-row-name" });
          if (isReference) nameEl.createSpan({ text: "Ref", cls: "molbio-msa-reference-tag" });
          nameEl.append(seq.name + (seq.orientation === "reverse-complement" ? " (reverse complement)" : ""));
          labelEl.createSpan({ text: stats.length.toLocaleString(), cls: "molbio-msa-row-length" });
          labelEl.createSpan({ text: stats.substitutions.toLocaleString(), cls: "molbio-msa-row-subs" });
          labelEl.createSpan({ text: stats.gaps.toLocaleString(), cls: "molbio-msa-row-gaps" });
          // Shown base against base; gap columns are the Gap column.
          // "—" where the two share no column with a base in both.
          const baseIdentity = baseIdentities[rowIndex];
          const identityText = formatMsaRowIdentity(baseIdentity);
          const lowIdentityNote = formatMsaLowIdentity(stats);
          const identityEl = labelEl.createSpan({ text: identityText, cls: "molbio-msa-row-identity",
            attr: { "aria-description": `${baseIdentity.compared ? formatMsaBaseIdentity(baseIdentity, alphabet) : formatMsaNoComparison(seq.name, comparatorName, alphabet, stats.ambiguousPositions)}${formatAmbiguousPositions(stats.ambiguousPositions)}${lowIdentityNote ? "; " + lowIdentityNote : ""}` } });
          if (stats.ambiguousPositions) identityEl.createEl("sup", {
            text: ` [${stats.ambiguousPositions}]`,
            attr: { "aria-label": formatAmbiguousPositions(stats.ambiguousPositions).trim() },
          });
          labelEl.createSpan({ text: formatMsaPercent(stats.coverage), cls: "molbio-msa-row-coverage" });
          labelEl.setAttribute("aria-label", `${seq.name}${isReference ? ", reference" : ""}: length ${stats.length.toLocaleString()} ${unit}, ${formatMsaReferenceDifferences(stats, unit)}, ${baseIdentity.compared ? `${identityText} identity to ${comparatorName}` : `no identity to ${comparatorName} (nothing to compare)`}${formatAmbiguousPositions(stats.ambiguousPositions)}, ${formatMsaPercent(stats.coverage)} coverage`);

          const direct = comparisonConsensus === undefined ? result.directComparisons?.find(row => row.name === seq.name) : undefined;
          if (direct) {
            labelEl.createSpan({ cls: "molbio-msa-direct-notice", text: direct.notice });
            labelEl.setAttribute("aria-description", direct.notice);
          }

          const seqEl = rowEl.createSpan({ cls: "molbio-msa-seq-chars" });
          await appendChars(seqEl, seq.sequence, chunk, chunkEnd, stats.lowIdentityRegions, isReference);
          if (performance.now() - sliceStarted >= 6) await yieldRender();
        }

        if (isAborted() || generation !== gridRenderGeneration) return;

        const consensusRow = blockEl.createDiv({ cls: "molbio-msa-seq-row molbio-msa-consensus-row" });
        consensusRow.createSpan({
          text: "Consensus",
          cls: "molbio-msa-seq-label molbio-msa-consensus-label",
        });
        const consensusSeqEl = consensusRow.createSpan({ cls: "molbio-msa-seq-chars" });
        await appendChars(consensusSeqEl, consensus, chunk, chunkEnd, undefined, true);
        if (performance.now() - sliceStarted >= 6) await yieldRender();

        blockEl.dataset.chunkStart = String(chunk);
        blockEl.dataset.chunkEnd = String(chunkEnd);
        if (alphabet === "dna") {
          const transRows = buildMsaTranslationRows(
            blockEl.ownerDocument,
            translated.sequence,
            this.translationFrame,
            chunk,
            chunkEnd,
            translationCodonCache,
            translated.name,
          );
          for (const row of transRows) {
            blockEl.appendChild(row);
          }
        }

        const barRow = blockEl.createDiv({ cls: "molbio-msa-seq-row molbio-msa-bar-row" });
        barRow.createSpan({ text: "Conservation", cls: "molbio-msa-seq-label" });
        const barEl = barRow.createSpan({ cls: "molbio-msa-seq-chars" });
        let barFrag = document.createDocumentFragment();
        for (let col = chunk; col < chunkEnd; col++) {
          const score = conservation[col] ?? 0;
          const symbol = msaColumnConservationSymbol(aligned.map((row) => row.sequence[col]), score, alphabet);
          const span = document.createElement("span");
          span.className = "molbio-msa-char molbio-msa-bar-char";
          span.textContent = symbol;
          span.setAttribute("data-conservation", `${(score * 100).toFixed(0)}%`);
          barFrag.appendChild(span);
          if (col % 64 === 63) {
            barEl.appendChild(barFrag);
            barFrag = document.createDocumentFragment();
            if (performance.now() - sliceStarted >= 6) await yieldRender();
          }
        }
        barEl.appendChild(barFrag);
        if (!previewOnly) await yieldRender();
      }

      if (isAborted() || generation !== gridRenderGeneration) return;
      pitchRow = pageGrid.querySelector<HTMLElement>(".molbio-msa-data-row .molbio-msa-seq-chars") ?? undefined;
      gridEl.replaceChildren(...Array.from(pageGrid.childNodes));
      gridEl.dataset.columnStart = String(page.start + 1);
      gridEl.dataset.columnEnd = String(page.end);
      gridEl.dataset.estimatedDomCells = String(page.estimatedCells);
      refreshCharPitch();
      gridEl.scrollLeft = previewOnly ? (requestedStart - page.start) * cachedCharPitch : 0;
      if (alphabet === "dna" && this.selectedSourceCodon) {
        const selectionResult = applyMsaSourceCodonSelection(gridEl, this.selectedSourceCodon);
        if (selectionResult.selectedAaCount < 1) {
          this.selectedSourceCodon = null;
          clearMsaSourceCodonSelection(gridEl);
        } else {
          this.selectedSourceCodon = {
            ...this.selectedSourceCodon,
            highlightedBaseCount: selectionResult.highlightedBaseCount,
          };
        }
      }

      pagingControls.hidden = page.pageCount <= 1;
      previousColumnsBtn.disabled = page.pageIndex === 0;
      nextColumnsBtn.disabled = page.pageIndex >= page.pageCount - 1;
      pagingStatus.textContent = alignLen === 0
        ? "No alignment columns"
        : `Columns ${(page.start + 1).toLocaleString()}-${page.end.toLocaleString()} of ${alignLen.toLocaleString()} · page ${page.pageIndex + 1}/${page.pageCount}`;
      paintMsaFindHit(gridEl, msaFind?.current() ?? null);
    };

    let cachedCharPitch = 8;
    const refreshCharPitch = (): void => {
      const w = pitchRow?.firstElementChild?.getBoundingClientRect().width ?? 0;
      cachedCharPitch = w > 0 ? w : 8;
    };
    const pitchResizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          refreshCharPitch();
          if (!pendingGridRender) emitVisibleColumn();
        })
      : null;
    pitchResizeObserver?.observe(gridEl);
    let scrollRafId: number | null = null;
    const cancelScheduledScroll = (): void => {
      if (scrollRafId === null) return;
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafId);
      else clearTimeout(scrollRafId);
      scrollRafId = null;
    };
    this.cleanupResultListeners = () => {
      this.cancelOverviewGesture?.();
      pitchResizeObserver?.disconnect();
      cancelScheduledScroll();
    };
    signal?.addEventListener("abort", () => this.cleanupResultListeners?.(), { once: true });

    let pendingGridRender: Promise<void> | null = null;
    const renderGridPage = async (requestedStart: number, restoreScroll = false, previewOnly = false): Promise<void> => {
      const left = gridEl.scrollLeft;
      const pending = buildGridPage(requestedStart, previewOnly);
      pendingGridRender = pending;
      try {
        await pending;
      } catch (error) {
        if (!isAborted()) throw error;
      } finally {
        if (pendingGridRender === pending) {
          pendingGridRender = null;
          gridEl.removeAttribute("aria-busy");
          if (restoreScroll) gridEl.scrollLeft = left;
          emitVisibleColumn();
        }
      }
    };

    let navigationGeneration = 0;
    const revealColumn = async (column: number, restorePage = false): Promise<void> => {
      const generation = ++navigationGeneration;
      // A pending mount can reset scrolling even when the target is on the current page.
      while (pendingGridRender) await pendingGridRender;
      if (generation !== navigationGeneration || isAborted()) return;
      const start = Number(gridEl.dataset.columnStart) - 1;
      const end = Number(gridEl.dataset.columnEnd);
      const crossesPage = end < alignLen && column + overviewWidth > end;
      if (restorePage || column < start || column >= end || crossesPage) await renderGridPage(column);
      if (generation !== navigationGeneration || isAborted()) return;
      const pageStart = Number(gridEl.dataset.columnStart) - 1;
      gridEl.scrollLeft = Math.max(0, (column - pageStart) * cachedCharPitch);
      emitVisibleColumn();
    };
    colorSelect.addEventListener("change", () => {
      activeColorMode = colorSelect.value as MsaColorMode;
      this.colorMode = activeColorMode;
      gridEl.dataset.msaColorMode = activeColorMode;
      void renderGridPage(requestedColumnStart, true);
    });
    dotsCheckbox.addEventListener("change", () => {
      activeMatchDots = dotsCheckbox.checked;
      this.showMatchDots = activeMatchDots;
      void renderGridPage(requestedColumnStart, true);
    });

    let findGeneration = 0;
    msaFind = createMsaFind(pagingControls.parentElement!, aligned, alphabet, hit => {
      const generation = ++findGeneration;
      if (!hit) {
        navigationGeneration++;
        paintMsaFindHit(gridEl, null);
        return;
      }
      void revealColumn(hit.start).then(() => {
        if (generation === findGeneration && !isAborted()) paintMsaFindHit(gridEl, hit);
      });
    }, comparisonConsensus === undefined && aligned[0] ? {
      referenceRow: {
        name: aligned[0].name,
        sequence: aligned[0].sequence,
        length: rowStats[0]?.length ?? 0,
        source: referenceSource,
      },
    } : undefined);
    pagingControls.before(msaFind.root);
    bindMsaFindShortcut(resultsEl, msaFind, this.app, this.scope);
    // Inspect only the visible ruler cells and a label's worth of overscan.
    // A long final label may need the space of the preceding decade.
    function fitRulerLabels(gutter: number, available: number): void {
      const left = gridEl.getBoundingClientRect().left + gridEl.clientLeft + gutter;
      const from = Math.max(0, Math.floor(gridEl.scrollLeft / cachedCharPitch) - 12);
      const through = Math.ceil((gridEl.scrollLeft + available) / cachedCharPitch) + 12;
      for (const ruler of Array.from(gridEl.querySelectorAll<HTMLElement>(".molbio-msa-ruler"))) {
        let limit = left + available + 0.5;
        for (let i = Math.min(through, ruler.children.length - 1); i >= from; i--) {
          const label = ruler.children[i].firstElementChild as HTMLElement | null;
          if (!label) continue;
          const rect = label.getBoundingClientRect();
          const fits = rect.left >= left - 0.5 && rect.right <= limit;
          label.style.visibility = fits ? "" : "hidden";
          if (fits) limit = rect.left - 4;
        }
      }
    }
    function gridBounds() {
      const gutter = pitchRow?.previousElementSibling?.getBoundingClientRect().width ?? 0;
      const padding = parseFloat(gridEl.ownerDocument.defaultView!.getComputedStyle(gridEl).paddingRight) || 0;
      return { gutter, available: Math.max(0, gridEl.clientWidth - gutter - padding) };
    }
    function emitVisibleColumn(): void {
      scrollRafId = null;
      if (isAborted() || pendingGridRender || !gridEl.dataset.columnStart) return;
      const first = Number(gridEl.dataset.columnStart) - 1;
      const end = Number(gridEl.dataset.columnEnd);
      const ViewEvent = gridEl.ownerDocument.defaultView?.CustomEvent ?? CustomEvent;
      if (gridEl.clientWidth && pitchRow) {
        // The sticky label and right padding are not alignment columns.
        const { gutter, available } = gridBounds();
        fitRulerLabels(gutter, available);
        if (previewColumn !== null) return;
        const visible = Math.max(1, Math.floor(available / cachedCharPitch));
        overviewWidth = Math.min(visible, end - first);
        overview.dispatchEvent(new ViewEvent("msa-window-columns", { detail: overviewWidth }));
      }
      const rightStop = gridEl.clientWidth > 0 && gridEl.scrollLeft > 0 &&
        gridEl.scrollLeft + gridEl.clientWidth >= gridEl.scrollWidth - 1;
      const column = rightStop ? end - overviewWidth : first + Math.round(gridEl.scrollLeft / Math.max(1, cachedCharPitch));
      overview.dispatchEvent(new ViewEvent("msa-column-visible", { detail: column }));
      if (overviewWidth) visibleText.textContent = "Viewing " + (column + 1).toLocaleString() + "–" + Math.min(end, column + overviewWidth).toLocaleString();
    }
    gridEl.addEventListener("scroll", () => {
      if (scrollRafId !== null) return;
      scrollRafId = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(emitVisibleColumn)
        : window.setTimeout(emitVisibleColumn, 16);
    });

    previousColumnsBtn.addEventListener("click", () => {
      const current = computeMsaColumnPage(
        renderedRowCount,
        alignLen,
        requestedColumnStart,
        pageBudget,
        pageChunk,
      );
      this.selectedSourceCodon = null;
      void renderGridPage(Math.max(0, current.start - current.columnsPerPage));
    });
    nextColumnsBtn.addEventListener("click", () => {
      const current = computeMsaColumnPage(
        renderedRowCount,
        alignLen,
        requestedColumnStart,
        pageBudget,
        pageChunk,
      );
      this.selectedSourceCodon = null;
      void renderGridPage(Math.min(
        Math.max(0, alignLen - 1),
        current.start + current.columnsPerPage,
      ));
    });

    await renderGridPage(0);

    if (isAborted()) return;
    const gridStyle = gridEl.ownerDocument.defaultView?.getComputedStyle(gridEl);
    const configuredSize = Math.max(11, parseFloat(gridStyle?.getPropertyValue("--molbio-msa-font-size") ?? "") || 13);
    createMsaZoom(legendEl, gridEl, configuredSize, (scale, pointerX, edge) => {
      const { gutter, available } = gridBounds();
      const atEnd = pointerX === undefined && gridEl.scrollLeft > 0
        && gridEl.scrollLeft + gridEl.clientWidth >= gridEl.scrollWidth - 1;
      const anchor = pointerX === undefined ? (gridEl.scrollLeft === 0 ? 0 : available / 2)
        : Math.max(0, Math.min(available, pointerX - gridEl.getBoundingClientRect().left - gridEl.clientLeft - gutter));
      const column = (gridEl.scrollLeft + anchor) / cachedCharPitch;
      gridEl.style.setProperty("--msa-grid-size", String(Math.round(configuredSize * scale)) + "px");
      refreshCharPitch();
      if (edge) {
        // The new window may extend outside the mounted page.
        overviewWidth = Math.min(alignLen, Math.max(1, Math.floor(gridBounds().available / cachedCharPitch)));
        const first = edge.fixed - (edge.edge === "left" ? overviewWidth : 0);
        void revealColumn(Math.max(0, Math.min(alignLen - overviewWidth, first)));
        return;
      }
      gridEl.scrollLeft = atEnd ? gridEl.scrollWidth - gridEl.clientWidth : Math.max(0, column * cachedCharPitch - anchor);
      emitVisibleColumn();
    }, overview);
    preview.remove();

    // ── Collapsible pairwise identity matrix ──────────────────────────────
    if (aligned.length >= 2) {
      const matrixSources = this.reportSourcesByResult?.get(result);
      const identityMatrix = computeMsaPairwiseIdentityMatrix(aligned, alphabet);
      const matrixCsv = (privacy: StandaloneExportPrivacy): string => {
        const m = computeMsaPairwiseIdentityMatrix(msaSerializedArtifacts(result, privacy).rows, alphabet);
        return formatMsaIdentityMatrixCsv(m.names, m.identities);
      };
      renderMsaIdentityMatrixPanel(belowGrid, identityMatrix, {
        onCopyCsv: () => {
          this.copyMsaExport(result, matrixCsv, "#").then(() => {
            notify.copied("identity matrix CSV");
          }).catch((error) => {
            if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy identity matrix", error);
          });
        },
        onExportCsv: (btn) => {
          const matrixSources = this.reportSourcesByResult?.get(result);
          void saveMsaExportFile(
            this.app,
            "identity matrix CSV",
            this.msaExportPath(result, "identity.csv"),
            matrixCsv,
            matrixSources?.sourceNotePaths,
            matrixSources?.isPrivate,
            {
              button: btn,
              report: this.savedReportsByResult?.get(result)?.file,
              sourceRevisions: matrixSources?.sourceRevisions?.filter(source => source.binary),
            },
          );
        },
      });
    }

    // ── Guide tree ────────────────────────────────────────────────────────
    if (guideTree) {
      const treeSection = resultsEl.createDiv({ cls: "molbio-msa-tree-section" });
      const treeHeader = treeSection.createDiv({ cls: "molbio-msa-section-header" });
      treeHeader.createEl("h4", { text: result.treeMetadata?.source === "imported" ? "Imported tree" : "Guide tree" });
      const copyBtn = treeHeader.createEl("button", {
        text: "Copy Newick",
        cls: "molbio-msa-copy-btn",
      });
      copyBtn.addEventListener("click", () => {
        void this.copyMsaExport(result, privacy => msaSerializedArtifacts(result, privacy).newick, "[").then(() => notify.copied("Newick")).catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy Newick", error); });
      });

      // Bidirectional handoff (MSA → MSA Tree Compare): hand the
      // just-computed (or imported) tree straight to the comparison modal
      // as Tree A so the user doesn't have to first save the alignment
      // and re-pick it. Closes the MSA modal before opening the next
      // so focus restoration lands cleanly.
      const compareBtn = treeHeader.createEl("button", {
        text: "Compare trees",
        cls: "molbio-pcr-handoff-btn molbio-msa-tree-compare-handoff-btn",
        attr: {
          type: "button",
          "aria-label": "Compare trees: Compare this tree against a saved MSA tree",
        },
      });
      compareBtn.dataset.passiveHint = "Compare this tree against a saved MSA tree artifact";
      compareBtn.addEventListener("click", () => {
        const treeKind = result.treeMetadata?.source === "imported" ? "Imported tree" : "Guide tree";
        const title = `${treeKind} (${this.reportSourcesByResult.get(result)?.backendLabel ?? this.lastBackendLabel})`;
        const preloadedTreeA: MsaTreeReport = {
          path: `current-msa#${Date.now()}`,
          title,
          newick: guideTree,
          source: result.treeMetadata?.source ?? "guide",
          sourceNotePaths: this.reportSourcesByResult.get(result)?.sourceNotePaths,
          isPrivate: this.reportSourcesByResult.get(result)?.isPrivate,
          ...(result.treeMetadata?.source === "imported" && (result.treeMetadata as ImportedMsaTreeMetadata).sourceArtifact
            ? { sourceArtifact: (result.treeMetadata as ImportedMsaTreeMetadata).sourceArtifact }
            : {}),
        };
        // Keep the unsaved MSA modal open underneath so users don't lose work.
        new MsaTreeCompareModal(this.app, { preloadedTreeA }).open();
      });
      // The tree opens collapsed: its labels need more width than the result has.
      const treeDetails = treeSection.createEl("details", { cls: "molbio-msa-logo-details" });
      treeDetails.createEl("summary", { cls: "molbio-msa-section-header" }).createEl("h4", { text: "Show tree" });
      const treeHost = treeDetails.createDiv({ cls: "molbio-msa-tree-host" });
      try {
        const treeRoot = parseNewick(guideTree);
        const treeSvg = renderCladogram(treeRoot, {
          width: 720,
          // 30 px per leaf keeps branch-length annotations clear of adjacent branches.
          leafHeight: 30,
          showBranchLengths: true,
          showInternalLabels: true,
        });
        treeHost.appendChild(treeSvg);
      } catch (_e) {
        // Fallback to raw text if parse fails
        treeHost.createEl("pre", { text: guideTree });
      }
    }

    // ── Consolidated action bar: Save & open in tab + Copy ▾ + Export ▾ ──
    const btnRow = resultsEl.createDiv({ cls: "molbio-msa-copy-row" });
    const exportAlignment = (privacy: StandaloneExportPrivacy) => msaSerializedArtifacts(result, privacy);

    const openInTabBtn = btnRow.createEl("button", {
      text: "Save and open in tab",
      cls: "molbio-msa-copy-btn molbio-msa-open-tab-btn",
      attr: { type: "button" },
    });
    openInTabBtn.addEventListener("click", () => this.startMsaOpenInTab(result, openInTabBtn));
    this.openTabBtn = openInTabBtn;
    this.setPrimaryAction(true);

    const alnText = (privacy: StandaloneExportPrivacy): string => {
      const exported = exportAlignment(privacy);
      return formatClustalAln(exported.rows, result.conservation, result.alphabet);
    };
    const fastaText = (privacy: StandaloneExportPrivacy): string => {
      const exported = exportAlignment(privacy);
      return formatAlignedFasta(exported.rows);
    };
    const stoText = (privacy: StandaloneExportPrivacy): string => formatStockholm(exportAlignment(privacy).rows, result.conservation, result.alphabet);
    const phyText = (privacy: StandaloneExportPrivacy): string => formatPhylip(exportAlignment(privacy).rows);
    const nexText = (privacy: StandaloneExportPrivacy): string => formatNexus(exportAlignment(privacy).rows, result.alphabet, exportAlignment(privacy).newick);
    const svgText = (privacy: StandaloneExportPrivacy): string =>
      buildMsaAlignmentSvg(exportAlignment(privacy).rows, { alphabet: result.alphabet }) ?? "";
    const currentSources = () => this.reportSourcesByResult?.get(result);
    const exportOpts = (button: HTMLButtonElement) => {
      const sources = currentSources();
      return {
        button,
        report: this.savedReportsByResult?.get(result)?.file,
        sourceRevisions: sources?.sourceRevisions?.filter(source => source.binary),
      };
    };

    createMsaActionMenu(btnRow, "Copy ▾", [
      {
        label: "Copy aligned FASTA",
        onClick: () => {
          this.copyMsaExport(result, fastaText).then(() => notify.copied("aligned FASTA"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy aligned FASTA", error); });
        },
      },
      {
        label: "Copy consensus",
        onClick: () => {
          this.copyMsaExport(result, consensus).then(() => notify.copied("consensus"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.warn("Could not copy to clipboard."); });
        },
      },
      {
        label: "Copy .aln",
        onClick: () => {
          this.copyMsaExport(result, alnText).then(() => notify.copied(".aln"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy .aln", error); });
        },
      },
      {
        label: "Copy Stockholm (.sto)",
        onClick: () => {
          this.copyMsaExport(result, stoText, "#").then(() => notify.copied("Stockholm"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy Stockholm", error); });
        },
      },
      {
        label: "Copy PHYLIP (.phy)",
        onClick: () => {
          this.copyMsaExport(result, phyText, "#").then(() => notify.copied("PHYLIP"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy PHYLIP", error); });
        },
      },
      {
        label: "Copy Nexus (.nex)",
        onClick: () => {
          this.copyMsaExport(result, nexText, "[").then(() => notify.copied("Nexus"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy Nexus", error); });
        },
      },
      {
        label: "Copy pretty Newick",
        disabled: !guideTree,
        onClick: () => {
          if (!guideTree) return;
          const newickText = (privacy: StandaloneExportPrivacy) => {
            const newick = msaSerializedArtifacts(result, privacy).newick;
            return newick ? formatNewickArtifact(newick, { trailingSemicolon: true }) : "";
          };
          this.copyMsaExport(result, newickText, "[").then(() => notify.copied("pretty Newick"))
            .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy pretty Newick", error); });
        },
      },
    ]);

    const exportMenu = createMsaActionMenu(btnRow, "Export ▾", [
      {
        label: "Save report",
        onClick: (btn) => this.startMsaReportSave(result, btn),
      },
      {
        label: "Export PDF",
        passiveHint: "Save a PDF report of this alignment to the vault",
        onClick: (btn) => this.startMsaPdfSave(result, btn),
      },
      {
        label: "Export aligned FASTA",
        ariaLabel: "Export aligned FASTA: Save the aligned FASTA file in the vault",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "aligned FASTA", this.msaExportPath(result, "aligned.fasta"), fastaText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
      {
        label: "Export .aln",
        ariaLabel: "Export .aln: Save the alignment as a ClustalW .aln file in the vault",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "ClustalW .aln", this.msaExportPath(result, "aln"), alnText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
      {
        label: "Export Stockholm (.sto)",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "Stockholm .sto", this.msaExportPath(result, "sto"), stoText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
      {
        label: "Export PHYLIP (.phy)",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "PHYLIP .phy", this.msaExportPath(result, "phy"), phyText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
      {
        label: "Export Nexus (.nex)",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "Nexus .nex", this.msaExportPath(result, "nex"), nexText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
      {
        label: "Export SVG",
        onClick: (btn) => {
          const sources = currentSources();
          void saveMsaExportFile(this.app, "alignment SVG", this.msaExportPath(result, "svg"), svgText, sources?.sourceNotePaths, sources?.isPrivate, exportOpts(btn));
        },
      },
    ]);
    const saveReportBtn = exportMenu.buttons.get("Save report")!;
    this.reportButtons = { result, save: saveReportBtn, openInTab: openInTabBtn };
    this.syncReportButtons();
    complete = !isAborted();
    if (complete) this.setAlignButtonLabel(true);
    } catch (error) {
      if (!isAborted()) throw error;
    } finally {
      signal?.removeEventListener("abort", restore);
      if (!complete) restore();
      // Grid callbacks outlive this paint; do not retain detached prior results.
      previous.length = 0;
    }
  }

  private copyMsaExport(result: MsaResult, content: string | ((privacy: StandaloneExportPrivacy) => string), comment = ";"): Promise<void> {
    const sources = this.reportSourcesByResult.get(result);
    const sourceRevisions = sources?.sourceRevisions?.filter(source => source.binary);
    return copyStandaloneExport(this.app, content, sources?.sourceNotePaths, sources?.isPrivate, comment, [],
      sourceRevisions?.length ? () => assertMsaSourceRevisions(this.app.vault, sourceRevisions) : undefined);
  }

  /** An export's default path: next to the saved report, else a dated name in the report folder. */
  private msaExportPath(result: MsaResult, extension: "aln" | "aligned.fasta" | "sto" | "phy" | "nex" | "svg" | "identity.csv"): string {
    const saved = this.savedMsaReport(result);
    if (saved) return findUnusedVaultPath(this.app, saved.file.path.replace(/\.md$/i, `.${extension}`));
    const subject = result.aligned[0]?.name ?? "alignment";
    const label = result.aligned.length > 1 ? `${subject} and ${result.aligned.length - 1} more` : subject;
    return generatedOutputName(this.app, `MSA ${label} ${localDate(new Date())}`, {
      folder: configuredReportFolder(this.app),
      fallback: "msa-alignment",
      extension,
    }).filePath;
  }

  /** The saved report for this result, while its note still exists. */
  private savedMsaReport(result: MsaResult): SavedMsaReport | null {
    // Optional chaining keeps prototype-only test hosts, which skip field initializers, working.
    const saved = this.savedReportsByResult?.get(result);
    if (!saved || this.app.vault.getAbstractFileByPath(saved.file.path) !== saved.file) return null;
    return saved;
  }

  /** Save once per result; concurrent callers share the in-flight save. */
  private ensureMsaReportSaved(result: MsaResult): Promise<SavedMsaReport> {
    const saved = this.savedMsaReport(result);
    if (saved) return Promise.resolve(saved);
    const inFlight = this.reportSavesByResult.get(result);
    if (inFlight) return inFlight;
    const save = this.saveMsaReport(result)
      .then((report) => {
        this.savedReportsByResult.set(result, report);
        return report;
      })
      .finally(() => {
        this.reportSavesByResult.delete(result);
      });
    this.reportSavesByResult.set(result, save);
    return save;
  }

  /** Labels say whether a click writes: a saved result only navigates. */
  private syncReportButtons(): void {
    const buttons = this.reportButtons;
    if (!buttons) return;
    const saved = this.savedMsaReport(buttons.result) !== null;
    buttons.save.textContent = saved ? "Open report note" : "Save report";
    buttons.save.dataset.passiveHint = saved ? "Open the saved report note" : "Save the report and its files to the vault";
    buttons.openInTab.textContent = saved ? "Open in tab" : "Save and open in tab";
    buttons.openInTab.dataset.passiveHint = saved
      ? "Open the saved report in a full-width tab"
      : "Save the report and open it in a full-width tab";
    for (const button of [buttons.save, buttons.openInTab]) {
      button.disabled = this.reportSaveInFlight;
      if (!this.reportSaveInFlight) button.removeAttribute("aria-busy");
    }
  }

  private startMsaReportSave(result: MsaResult, button: HTMLButtonElement): void {
    if (this.reportSaveInFlight) {
      notify.warn("An MSA report save is already in progress.");
      return;
    }
    const alreadySaved = this.savedMsaReport(result);
    this.reportSaveInFlight = true;
    this.syncReportButtons();
    button.setAttribute("aria-busy", "true");
    void this.ensureMsaReportSaved(result)
      .then(async (saved) => {
        const reportFile = saved.file;
        this.close();
        const opened = await attemptPostCommitNavigation(() => revealWorkbenchFile(this.app, reportFile));
        if (!opened.ok) {
          notify.warn(`Saved report: ${saved.displayName}. Could not open it: ${formatError(opened.error)}`);
        } else if (!alreadySaved) {
          notify.ok(`Saved alignment and ${saved.sidecarCount} files in ${saved.file.path.split("/").slice(0, -1).join("/") || "the vault root"}: ${saved.displayName}`);
        }
      })
      .catch((err) => { if (!(err instanceof StandaloneExportCancelled)) notify.error("Save MSA report", err); })
      .finally(() => {
        this.reportSaveInFlight = false;
        this.syncReportButtons();
      });
  }

  /**
   * Save the report if it is not on disk, then open it in a full-width tab.
   * The dialog closes only after the tab opens; a failed open leaves the
   * saved report in place and the button reads Open in tab.
   */
  private startMsaOpenInTab(result: MsaResult, button: HTMLButtonElement): void {
    if (this.reportSaveInFlight) {
      notify.warn("An MSA report save is already in progress.");
      return;
    }
    const alreadySaved = this.savedMsaReport(result);
    this.reportSaveInFlight = true;
    this.syncReportButtons();
    button.setAttribute("aria-busy", "true");
    void this.ensureMsaReportSaved(result)
      .then(async (saved) => {
        this.reportSaveInFlight = false;
        this.syncReportButtons();
        const opened = await attemptPostCommitNavigation(() => requestMsaAlignmentTab(saved.file));
        if (!opened.ok) {
          notify.warn(alreadySaved
            ? `Could not open the alignment tab: ${formatError(opened.error)}`
            : `Saved report: ${saved.displayName}. Could not open the alignment tab: ${formatError(opened.error)}`);
          return;
        }
        this.close();
        notify.ok(alreadySaved
          ? `Opened ${saved.displayName} in a tab`
          : `Saved alignment and ${saved.sidecarCount} files in ${saved.file.path.split("/").slice(0, -1).join("/") || "the vault root"}. Opened in a tab`);
      })
      .catch((err) => { if (!(err instanceof StandaloneExportCancelled)) notify.error("Save MSA report", err); })
      .finally(() => {
        this.reportSaveInFlight = false;
        this.syncReportButtons();
      });
  }

  private startMsaPdfSave(result: MsaResult, button: HTMLButtonElement): void {
    if (this.pdfSaveInFlight) {
      notify.warn("An MSA PDF save is already in progress.");
      return;
    }
    this.pdfSaveInFlight = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    void this.saveMsaReportPdf(result)
      .catch((err) => { if (!(err instanceof StandaloneExportCancelled)) notify.error("Save MSA PDF", err); })
      .finally(() => {
        this.pdfSaveInFlight = false;
        if (!button.isConnected) return;
        button.disabled = false;
        button.removeAttribute("aria-busy");
      });
  }

  /**
   * Re-render the translation row(s) inside every
   * `.molbio-msa-block` to match the current `this.translationFrame`.
   * Removes any existing translation rows in place and re-inserts the new
   * ones under the consensus row of each block. Avoids re-running the full
   * MSA paint (which is the expensive part).
   *
   * Lives on the modal (not the shared overlay module) because it needs to
   * walk `this.resultsEl` for blocks and use the per-block dataset coords
   * stamped during the initial render.
   */
  private async rebuildTranslationRows(
    consensus: string,
    codonCache?: MsaTranslationCodonCache,
    rowName?: string,
  ): Promise<void> {
    if (!this.resultsEl || !this.resultsEl.isConnected) return;
    const generation = ++this.translationRebuildGeneration;
    const frame = this.translationFrame;
    const hadSourceCodonSelection = this.selectedSourceCodon !== null;
    clearMsaSourceCodonSelection(this.resultsEl);
    if (hadSourceCodonSelection) this.selectedSourceCodon = null;

    // Let the pressed chip paint before consensus-wide translation starts.
    await nextFrame();
    const isCurrent = (): boolean =>
      generation === this.translationRebuildGeneration
      && this.resultsEl.isConnected;
    if (!isCurrent()) return;

    const preparedCache = prepareMsaTranslationCodonCache(
      codonCache?.alignedConsensus === consensus
        ? codonCache
        : createMsaTranslationCodonCache(consensus),
      frame,
    );
    const blocks = Array.from(
      this.resultsEl.querySelectorAll<HTMLElement>(".molbio-msa-block"),
    );
    const renderedFrameCount = frame === "all" ? 6 : frame === "off" ? 0 : 1;
    const CELLS_PER_FRAME = 2_000;
    const BLOCKS_PER_FRAME = 24;
    let cellsSinceYield = 0;
    let blocksSinceYield = 0;

    for (const block of blocks) {
      if (!isCurrent()) return;

      // Remove any prior translation rows (from a previous chip click).
      const olds = block.querySelectorAll<HTMLElement>(".molbio-msa-translation-row");
      for (const old of Array.from(olds)) old.remove();

      const chunkStart = Number(block.dataset.chunkStart ?? "0");
      const chunkEnd = Number(block.dataset.chunkEnd ?? "0");
      if (!Number.isFinite(chunkStart) || !Number.isFinite(chunkEnd)) continue;
      if (chunkEnd <= chunkStart) continue;

      // Find the consensus row inside this block so new translation rows can
      // be inserted right after it (and before the conservation bar).
      const consensusRow = block.querySelector<HTMLElement>(".molbio-msa-consensus-row");
      const transRows = buildMsaTranslationRows(
        block.ownerDocument,
        consensus,
        frame,
        chunkStart,
        chunkEnd,
        preparedCache,
        rowName,
      );

      // Insert each row after the consensus row. We collect a reference node
      // and walk forward as we insert so the order matches buildMsaTranslationRows.
      let anchor: HTMLElement | null = consensusRow;
      for (const row of transRows) {
        if (anchor && anchor.parentElement === block) {
          if (anchor.nextSibling) {
            block.insertBefore(row, anchor.nextSibling);
          } else {
            block.appendChild(row);
          }
        } else {
          block.appendChild(row);
        }
        anchor = row;
      }

      cellsSinceYield += (chunkEnd - chunkStart) * Math.max(renderedFrameCount, 1);
      blocksSinceYield++;
      if (cellsSinceYield >= CELLS_PER_FRAME || blocksSinceYield >= BLOCKS_PER_FRAME) {
        cellsSinceYield = 0;
        blocksSinceYield = 0;
        await nextFrame();
      }
    }
  }

  private importNewickTree(): void {
    const session = this.captureModalSession();
    const input = document.createElement("input");
    input.type = "file";
    input.accept = NEWICK_FILE_EXTENSIONS;
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.value = "";
      if (file) this.readGuideTree(file, session);
    });
    input.click();
  }

  private readGuideTree(file: File, session: number): void {
    if (!this.isModalSessionCurrent(session)) return;
    const sizeError = msaImportSizeError(file);
    if (sizeError) { notify.warn(sizeError); return; }
    const generation = ++this.treeImportGeneration;
    const reader = new FileReader();
    this.activeFileReaders.add(reader);
    const current = () => generation === this.treeImportGeneration && this.isModalSessionCurrent(session);
    let finish!: (loaded: boolean) => void;
    const pending = this.pendingGuideImport = new Promise<boolean>(resolve => { finish = resolve; });
    const done = (loaded: boolean) => {
      if (this.pendingGuideImport === pending) this.pendingGuideImport = undefined;
      finish(loaded);
    };
    reader.onloadend = () => { this.activeFileReaders.delete(reader); };
    reader.onload = async event => {
      let loaded = false;
      try {
        if (!current()) return;
        const text = event.target?.result;
        if (typeof text !== "string") { this.dropImportedTree(); return; }
        const sha256 = await sha256Text(text);
        if (!current()) return;
        const metadata = buildImportedTreeMetadata(text, [], {
          filename: file.name, path: file.name, mime: inferNewickMime(file.name), sha256,
          source: "file-import", role: "imported-tree-source",
        });
        this.importedTreeNewick = metadata.newick;
        this.importedTreeMetadata = metadata;
        this.importedTreeStatusEl?.setText(`Imported ${metadata.leafCount} tree leaves from ${file.name}`);
        this.syncClearTreeButton();
        this.updateSettingsSummary();
        this.markResultsStale();
        notify.ok(`Imported Newick tree (${metadata.leafCount} leaves)`);
        loaded = true;
      } catch (error) {
        if (current()) { this.dropImportedTree(); notify.error("Parse Newick", error); }
      } finally {
        done(loaded);
      }
    };
    reader.onerror = () => {
      if (current()) { this.dropImportedTree(); notify.error(`Read ${file.name}`, reader.error?.message ?? "unknown error"); }
      done(false);
    };
    reader.onabort = () => done(false);
    reader.readAsText(file);
  }

  /** A tree that cannot be read leaves no earlier tree behind: not in the run, not in the summary. */
  private dropImportedTree(): void {
    this.importedTreeNewick = "";
    this.importedTreeMetadata = null;
    this.importedTreeStatusEl?.setText("Tree could not be read");
    this.syncClearTreeButton();
    this.updateSettingsSummary();
  }

  private applyImportedTree(result: MsaResult): MsaResult {
    if (!this.importedTreeNewick) return result;
    const labels = result.aligned.map((entry) => entry.name);
    const importedMetadata = this.importedTreeMetadata as ImportedMsaTreeMetadata | null;
    const treeMetadata = buildImportedTreeMetadata(this.importedTreeNewick, labels, {
      filename: importedMetadata?.originalFilename,
      path: importedMetadata?.originalPath,
      sourceArtifact: importedMetadata?.sourceArtifact,
    });
    this.importedTreeMetadata = treeMetadata;
    if (this.importedTreeStatusEl) {
      this.importedTreeStatusEl.setText(
        treeMetadata.warnings.length
          ? `Imported tree (${treeMetadata.warnings.length} warning${treeMetadata.warnings.length === 1 ? "" : "s"})`
          : `Imported tree matched ${treeMetadata.leafCount} leaves`,
      );
    }
    return { ...result, guideTree: treeMetadata.newick, treeMetadata };
  }


  private loadBackendProfiles(): MsaBackendProfile[] {
    const plugin = this.pluginLike();
    const configs = (plugin?.settings?.moduleConfigs ?? []).map((config) => normalizeLocalModuleConfig(config));
    const profiles = buildMsaBackendProfiles(configs, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) });
    const preferred = plugin?.settings?.preferredMsaBackendId;
    // Accept the bare config ID saved by older guided setup versions.
    const preferredId = profiles.find((profile) => profile.id === preferred || profile.moduleId === preferred)?.id;
    this.selectedBackendId = preferredId ?? "builtin";
    return profiles;
  }

  private pluginLike(): {
    settings?: { moduleConfigs?: LocalModuleConfig[]; preferredMsaBackendId?: string };
    saveSettings?: () => Promise<void>;
  } | undefined {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins;
    return getMolBioPlugin(registry) as
      | { settings?: { moduleConfigs?: LocalModuleConfig[]; preferredMsaBackendId?: string }; saveSettings?: () => Promise<void> }
      | undefined;
  }

  private persistPreferredBackend(): void {
    const plugin = this.pluginLike();
    if (!plugin?.settings) return;
    plugin.settings.preferredMsaBackendId = this.selectedBackendId;
    void plugin.saveSettings?.();
  }

  private currentBackend(): MsaBackendProfile {
    return this.backendProfiles.find((profile) => profile.id === this.selectedBackendId && profile.enabled)
      ?? this.backendProfiles[0]
      ?? { ...buildMsaBackendProfiles([])[0] };
  }

  private updateCapacityHint(): void {
    const missing = this.updateVaultLoadStatus();
    if (!this.capacityHintEl || !this.alignBtn) return;
    const backend = this.currentBackend();
    const kind = backend.type === "builtin" ? "builtin" : "external";
    const limits = msaSequenceLimits(kind);
    const sequences = this.entries.map((entry) => {
      let sequence = entry.sourceMode === "manual" ? msaPastedBases(entry.manualTextarea.value) ?? ""
        : entry.selectedVaultPlasmid?.plasmid.sequence ?? "";
      const region = this.parseAlignmentRegion(entry.regionInput?.value ?? "");
      if (region) {
        const isCircular = entry.sourceMode === "plasmid"
          ? entry.selectedVaultPlasmid?.plasmid.topology === "circular"
          : Boolean(entry.circularInput?.checked);
        try { sequence = extractMsaRegion(sequence, region, isCircular); }
        catch { sequence = ""; } // Invalid regions are explained on the row when aligning.
      }
      return { sequence: sequence.replace(/[\s-]/g, "").toUpperCase() };
    });
    let effectiveAlphabet: "dna" | "protein" = this.forcedMode ?? "dna";
    if (this.forcedMode === null) {
      try {
        effectiveAlphabet = resolveMsaConfiguration(
          sequences.map((row, i) => ({ ...row, name: String(i) })),
          null,
        ).alphabet;
      } catch {
        effectiveAlphabet = "dna";
      }
    }
    const isProteinMode = effectiveAlphabet === "protein";
    const reference = this.referenceForRun();
    this.syncReferenceOptions();
    for (const entry of this.entries) {
      if (entry.orientationSelect) {
        entry.orientationSelect.disabled = isProteinMode;
      }
      if (!entry.circularInput) continue;
      // Plasmid notes carry their topology; pasted and FASTA rows start linear.
      const vault = entry.sourceMode === "plasmid";
      const source = vault ? entry.selectedVaultPlasmid?.path ?? "" : "manual";
      if (entry.circularSource !== source) {
        entry.circularSource = source;
        entry.circularInput.checked = vault && entry.selectedVaultPlasmid?.plasmid.topology === "circular";
      }
      // Protein sequences and extracted regions are linear.
      entry.circularInput.disabled = isProteinMode || (entry.regionInput?.value?.trim() ?? "") !== "";
    }
    // With no reference, the row the run orients against is the first in its order.
    this.updateOrientationHints(sequences, this.noReference ? msaNoReferenceOrder(sequences.map((row, index) => ({ name: this.entries[index]?.nameInput.value ?? "", ...row })))[0] ?? 0
      : Math.max(0, this.entries.indexOf(reference!)));
    let reason = "";
    // Blank/source/range errors remain row-level validation. Capacity feedback
    // is available as soon as enough sequences have been chosen.
    if (sequences.length >= 2 && sequences.every((entry) => entry.sequence.length > 0)) {
      try { assertMsaSequenceBudgets(sequences, kind); }
      catch (error) { reason = error instanceof Error ? error.message : String(error); }
    }
    // Live duplicate-name check across ready rows.
    let duplicateReason = "";
    if (!missing && sequences.length >= 2) {
      const seen = new Set<string>();
      for (let i = 0; i < this.entries.length; i++) {
        const effName = this.effectiveEntryName(this.entries[i], i);
        if (seen.has(effName)) {
          duplicateReason = `Duplicate name "${effName}". Rename one row before aligning.`;
          break;
        }
        seen.add(effName);
      }
    }
    // The limits matter before the first run; once a result shows, only a reason does.
    const hasResult = !!this.resultsEl?.querySelector?.(".molbio-msa-result-content");
    const hint = reason
      ? hasResult && kind === "builtin"
        ? "You can explore and save this alignment. To realign these rows, choose an external backend or shorten the input. " + reason
        : `${reason} ${kind === "builtin" ? "Choose an external backend or reduce the input." : "Reduce the input before aligning."}`
      : hasResult ? ""
      // Name the backend only when the user chose an external one.
      : `${kind === "builtin" ? "Up" : `${backend.label}: up`} to 50 sequences, ${(limits.maxLength / 1000).toLocaleString()} kb each, ${(limits.maxTotal / 1000).toLocaleString()} kb in total.`;
    this.capacityHintEl.setText(hint);
    if (reason && kind === "builtin" && typeof this.capacityHintEl.createEl === "function") {
      this.capacityHintEl.append?.(" ");
      const openModules = this.capacityHintEl.createEl("button", {
        text: "Open module manager…",
        cls: "molbio-msa-inline-link-btn",
        attr: { type: "button" },
      });
      openModules.addEventListener("click", () => this.openModuleManager());
    }
    this.capacityHintEl.hidden = !hint;
    const footerReason = missing || duplicateReason;
    // Align is never offered while a row has no sequence or duplicate name; the line beside it says why.
    this.alignBtn.disabled = this.alignmentRunning || !!reason || !!footerReason || this.entries.some(entry => entry.pendingVaultFastaPick);
    this.alignReasonEl?.setText(footerReason);
    // The visible hint carries the reason; link it instead of a native title
    // hover (dense review surfaces keep title hovers to names).
    if (!this.capacityHintEl.id) this.capacityHintEl.id = `molbio-msa-capacity-${Math.random().toString(36).slice(2, 10)}`;
    const why = reason ? this.capacityHintEl : footerReason ? this.alignReasonEl : null;
    if (why) this.alignBtn.setAttribute("aria-describedby", why.id);
    else this.alignBtn.removeAttribute("aria-describedby");
  }

  private updateOrientationHints(sequences: { sequence: string }[], referenceIndex = 0): void {
    let alphabet: "dna" | "protein";
    try { alphabet = resolveMsaConfiguration(sequences.map((row, i) => ({ ...row, name: String(i) })), this.forcedMode).alphabet; }
    catch { return; }
    const first = this.entries[referenceIndex];
    const referenceRows = prepareMsaInputs([{ name: "reference", sequence: sequences[referenceIndex]?.sequence ?? "",
      orientation: (alphabet === "dna" ? first?.orientationSelect?.value ?? "auto" : "forward") as MsaOrientation }], alphabet);
    const reference = referenceRows.sequences[0]?.sequence ?? "";
    this.entries.forEach((entry, index) => {
      if (!entry.orientationHint) return;
      // A row with no bases has no strand result yet.
      if (!sequences[index]?.sequence) return void entry.orientationHint.setText("");
      const selected = entry.orientationSelect?.value ?? "auto";
      if (alphabet === "protein") {
        entry.orientationHint.setText(selected === "reverse-complement" ? " Reverse complement requires DNA mode" : " Protein: as supplied");
        return;
      }
      const suggested = index !== referenceIndex && reference ? suggestMsaOrientation(reference, sequences[index]?.sequence ?? "").orientation : "forward";
      const reversed = selected === "reverse-complement" || (selected === "auto" && suggested === "reverse-complement");
      // The hint is the strand Auto chose, or advice against a manual choice; it never repeats the menu.
      entry.orientationHint.setText(selected === "forward" && suggested === "reverse-complement" ? " As supplied; reverse complement matches better"
        : selected !== "auto" ? "" : reversed ? " Reverse complement (auto)" : " As supplied (auto)");
    });
  }

  private updateBackendStatus(showNotice = false): void {
    const backend = this.currentBackend();
    this.updateCapacityHint();
    if (!this.backendStatusEl) return;
    this.backendStatusEl.empty();
    // Give an actionable status for non-builtin backends: a disabled
    // or missing-binary backend reports "module disabled" and "path
    // empty" separately. Re-validate live against the current settings
    // so users get the same diagnostic in the selector that they'd get on
    // a failed run.
    let text: string;
    let ok = true;
    if (backend.type === "builtin") {
      text = "Ready";
    } else {
      const config = this.pluginLike()?.settings?.moduleConfigs?.find(
        (entry) => normalizeLocalModuleConfig(entry).id === backend.moduleId,
      );
      if (!config) {
        text = `${backend.label}: module is no longer set up. Set it up again in Module Manager or pick another backend.`;
        ok = false;
      } else {
        const validation = validateLocalModuleConfig(config, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) });
        const normalized = validation.normalized ?? normalizeLocalModuleConfig(config);
        if (!isLocalModuleLocallyApproved(normalized, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) })) {
          text = `${backend.label}: not locally approved. Probe, fixture-test, and enable it in Module Manager.`;
          ok = false;
        } else if (!validation.ok) {
          text = `${backend.label}: ${validation.errors.join("; ")}`;
          ok = false;
        } else {
          text = `${backend.label}: ${normalized.commandPath}`;
        }
      }
    }
    this.backendStatusEl.createSpan({ text });
    if (!ok) {
      this.backendStatusEl.append(" ");
      const openModules = this.backendStatusEl.createEl("button", {
        text: "Open module manager…",
        cls: "molbio-msa-inline-link-btn",
        attr: { type: "button" },
      });
      openModules.addEventListener("click", () => this.openModuleManager());
    }
    if (showNotice) {
      if (ok) notify.ok(text);
      else notify.warn(text);
    }
  }

  private async runModuleBackend(
    backend: MsaBackendProfile,
    sequences: { name: string; sequence: string }[],
    alphabet: MsaAlphabet,
    signal?: AbortSignal,
  ): Promise<MsaResult> {
    // Re-resolve the underlying module config at run time and
    // pre-validate before shelling out. The dropdown is built from a snapshot
    // taken at modal-open; if the user disabled the module in Module Manager
    // (or another vault sync changed it) between opening and clicking Align,
    // the backend list is stale. Re-reading settings + running
    // validateLocalModuleConfig surfaces "Command does not exist: /…" or
    // "Module is disabled" *before* we waste a process spawn and produce a
    // generic execFile error message.
    const moduleId = backend.moduleId;
    const config = this.pluginLike()?.settings?.moduleConfigs?.find((entry) => normalizeLocalModuleConfig(entry).id === moduleId);
    if (!config) throw new Error(`MSA backend ${backend.label} is no longer configured. Open Module Manager and reinstall or pick a different backend.`);
    const vaultRoot = getLocalModuleVaultRoot(this.app.vault.adapter);
    const validation = validateLocalModuleConfig(config, { vaultRoot });
    if (!validation.ok || !validation.normalized || !isLocalModuleLocallyApproved(validation.normalized, { vaultRoot })) {
      const reason = validation.normalized && !isLocalModuleLocallyApproved(validation.normalized, { vaultRoot })
        ? "Backend is not locally approved — probe, fixture-test, and enable it in Module Manager before running."
        : validation.errors.join("; ");
      throw new Error(`MSA backend ${backend.label} cannot run: ${reason}`);
    }
    const exportRows = msaExportRows(sequences, true);
    const fasta = exportRows.map((seq) => `>${seq.name}\n${seq.sequence}`).join("\n") + "\n";
    const run = await runLocalModuleCommand(config, { text: fasta, filename: "input.fasta", msaAlphabet: alphabet }, { requireLocalApproval: true, vaultRoot, signal });
    if (!run.ok) {
      // Surface stderr in failure messages so users can see the
      // actual tool diagnostic (e.g. "No such file or directory",
      // "MUSCLE 5.1: invalid argument", …) instead of just our wrapper text.
      // Without this, a misconfigured aligner just shows "Module timed out"
      // or "Module exited with code 1" with no clue.
      const stderrTail = run.stderr?.trim() ? ` (stderr: ${truncateBackendStderr(run.stderr)})` : "";
      throw new Error(`${run.errors.join("; ") || `MSA backend ${backend.label} failed.`}${stderrTail}`);
    }
    const parsed = backend.outputFormat === "clustal"
      ? parseClustalAln(run.outputText)
      : backend.outputFormat === "stockholm"
        ? parseStockholm(run.outputText)
        : parseAlignedFasta(run.outputText);
    if (!parsed.ok) {
      // Parse failures usually mean the tool wrote a banner /
      // version line to stdout and the real failure is in stderr. Include
      // both so the user sees what the binary actually said.
      const stderrTail = run.stderr?.trim() ? ` (stderr: ${truncateBackendStderr(run.stderr)})` : "";
      throw new Error(`${parsed.errors.join("; ") || `Could not parse ${backend.label} output.`}${stderrTail}`);
    }
    return buildMsaResultFromAligned(verifyExternalMsaRows(exportRows, parsed.aligned).map((row, index) => ({
      ...row,
      name: sequences[index].name,
    })), { alphabet });
  }

  /** Write the report note and its sidecars. Navigation is the caller's. */
  private async saveMsaReport(result: MsaResult & MsaComparison, reviewed?: {
    privacy: StandaloneExportPrivacy; backendLabel: string; backendModuleId: string; sources: MsaReportSourceMetadata;
  }): Promise<SavedMsaReport> {
    const pending = this.pendingReportWritesByResult.get(result);
    // The controls remain interactive while sidecar hashes and vault writes
    // await. Snapshot the provenance that belongs to this result so a newer
    // alignment/backend selection cannot leak into the older report.
    const reportSources = { ...(reviewed?.sources ?? this.reportSourcesByResult.get(result) ?? { sourceNotePaths: [], isPrivate: false }) };
    const backendLabel = reviewed?.backendLabel ?? reportSources.backendLabel ?? this.lastBackendLabel;
    const backendModuleId = reviewed?.backendModuleId ?? reportSources.backendModuleId ?? this.lastBackendModuleId;
    await assertMsaSourceRevisions(this.app.vault, reportSources.sourceRevisions);
    if (pending) return this.writeMsaReport(result, pending);
    const captured = reviewed?.privacy ?? await captureStandaloneExportPrivacy(this.app, reportSources.sourceNotePaths, reportSources.isPrivate);
    const sharesPrivateBases = !captured.isPrivate && [result.consensus, ...result.aligned.map(row => row.sequence)]
      .some(sequence => captured.matches(sequence.replace(/[-.]/g, "")));
    const privacy = reviewed?.privacy ?? await prepareStandaloneExport(this.app, reportSources.sourceNotePaths, reportSources.isPrivate,
      sharesPrivateBases ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured,
      sharesPrivateBases ? { ...MSA_VAULT_SAVE_PRIVATE_PROMPT,
        body: "This alignment shares bases with a private note, so the saved report would be left out. Save it as private?" } : MSA_VAULT_SAVE_PRIVATE_PROMPT);
    reportSources.isPrivate = privacy.isPrivate;
    const now = new Date();
    const stamp = localDate(now);
    const folder = configuredReportFolder(this.app);
    const reportSubject = privacy.label(result.aligned[0]?.name ?? backendLabel);
    const subjectLabel = result.aligned.length > 1
      ? `${reportSubject} and ${result.aligned.length - 1} more`
      : reportSubject;
    const naming = generatedOutputName(this.app, `MSA ${subjectLabel} ${stamp}`, {
      folder,
      fallback: "msa-report",
    });
    const publicAligned = privacy.records(result.aligned, row => `${row.name}\n${row.sequence.replace(/-/g, "")}`);
    const { rows: exportRows, newick: exportNewick, directComparisons = [] } = msaSerializedArtifacts(result, privacy);
    const alignedFasta = formatAlignedFasta(exportRows);
    const clustal = formatClustalAln(exportRows, result.conservation, result.alphabet);
    const treeMetadata = result.treeMetadata;
    const treeKind = treeMetadata?.source ?? (result.guideTree ? "guide" : "none");
    const treeMethod = treeMetadata?.method ?? (result.guideTree ? "UPGMA" : "none");
    const treeSource = treeMetadata?.source ?? (result.guideTree ? "guide" : "none");
    const treeWarnings = treeMetadata?.warnings ?? [];
    const alignedFastaPath = findUnusedVaultPath(this.app, naming.filePath.replace(/\.md$/i, ".aligned.fasta"));
    const clustalPath = findUnusedVaultPath(this.app, naming.filePath.replace(/\.md$/i, ".aln"));
    const formattedNewick = exportNewick
      ? formatNewickArtifact(exportNewick, { trailingSemicolon: true })
      : "";
    const treePath = formattedNewick ? findUnusedVaultPath(this.app, naming.filePath.replace(/\.md$/i, ".nwk")) : "";
    // ── Visual sidecars (tree / logo / alignment SVG) ──
    // Build the pure-string SVGs first, then plan their on-disk paths inside
    // `<stem>.assets/` (a folder co-located with the .md so Obsidian renders
    // the embed via plain relative links). Each visual is opt-out — when a
    // builder returns null we drop both the file and the markdown link.
    const visuals = buildMsaReportVisuals({
      aligned: exportRows,
      guideTree: exportNewick,
      alphabet: result.alphabet,
    });
    const visualSidecars = collectMsaReportSidecars(visuals);
    const reportStem = naming.filePath.replace(/\.md$/i, "");
    const assetsFolderPath = `${reportStem}.assets`;
    // Filenames are short fixed strings (tree.svg / logo.svg / alignment.svg) so
    // findUnusedVaultPath is unnecessary — the folder itself is unique per save.
    const visualSidecarFiles = visualSidecars.map((sc) => ({
      label: sc.alt,
      path: `${assetsFolderPath}/${sc.filename}`,
      kind: "svg",
      mime: "image/svg+xml",
      source: "msa-report-save",
      role:
        sc.filename === "tree.svg"
          ? "tree-visual"
          : sc.filename === "logo.svg"
            ? "logo-visual"
            : "alignment-visual",
      content: sc.content,
    }));
    // Markdown embeds use a folder name *relative to the .md file*, which is
    // the report stem's last path segment + ".assets". Strip any folder
    // prefix from naming.filePath so the embed link stays portable.
    const assetsRelative = `${reportStem.split("/").pop() ?? "msa-report"}.assets`;
    const visualEmbedMd = renderMsaReportSidecarEmbeds(visualSidecars, assetsRelative);
    const visualSummaryMd = renderMsaReportVisualSummary(visualEmbedMd, visuals.logoCoverage);

    const sidecarFiles = [
      { label: "Aligned FASTA", path: alignedFastaPath, kind: "fasta", mime: "text/x-fasta", source: "msa-report-save", role: "aligned-fasta", content: alignedFasta },
      { label: "Clustal alignment", path: clustalPath, kind: "clustal", mime: "text/x-clustal", source: "msa-report-save", role: "aligned-clustal", content: clustal },
      ...(formattedNewick && treePath
        ? [{ label: "Newick tree", path: treePath, kind: "newick", mime: inferNewickMime(treePath), source: treeSource, role: "tree", content: formattedNewick }]
        : []),
      ...visualSidecarFiles,
    ];
    const privateRows = result.aligned.some(row => privacy.matches(`${row.name}\n${row.sequence.replace(/-/g, "")}`));
    for (const artifact of sidecarFiles) {
      artifact.content = /\.svg$/i.test(artifact.path) ? privacy.svgText(artifact.content, privateRows)
        : privacy.text(artifact.content, artifact.kind === "newick" ? "[" : /\.fasta$/i.test(artifact.path) ? ";" : "#");
    }
    const generatedArtifacts = await Promise.all(sidecarFiles.map((artifact) => buildSavedArtifact(artifact)));
    const sourceTreeArtifact = treeSourceArtifact(treeMetadata);
    const artifactEntries = [
      ...generatedArtifacts,
      ...(sourceTreeArtifact ? [{ label: "Imported Newick source", ...sourceTreeArtifact }] : []),
    ];
    const operationArtifacts = artifactEntries.map((artifact) => ({
      label: artifact.label,
      kind: artifact.kind,
      path: artifact.path,
      mime: artifact.mime,
      sha256: artifact.sha256,
      source: artifact.source,
      role: artifact.role,
      description: artifactDescription(artifact),
      ...(reportSources.isPrivate ? { private: true } : {}),
    }));
    const treeMetaJson = JSON.stringify({
      kind: treeKind,
      method: treeMethod,
      source: treeSource,
      distanceMetric: treeMetadata?.distanceMetric ?? null,
      warnings: treeWarnings,
      sourceArtifact: sourceTreeArtifact ?? null,
      artifacts: artifactEntries.map(publicArtifactEntry),
    }, null, 2);
    const msaBlock = [
      "````molbio-msa",
      `title: ${JSON.stringify(`MSA report - ${backendLabel}`)}`,
      `backend: ${JSON.stringify(backendLabel)}`,
      `alphabet: ${JSON.stringify(result.alphabet)}`,
      `consensusThreshold: ${JSON.stringify(reportSources.consensusThreshold ?? "plurality")}`,
      `sourceRevisions: ${JSON.stringify(reportSources.sourceRevisions ?? [])}`,
      `inputAdjustments: ${JSON.stringify(result.inputAdjustments ?? [])}`,
      ...(directComparisons.length ? [`directComparisons: ${JSON.stringify(directComparisons)}`] : []),
      // No reference: reopening compares each row with the consensus again.
      ...(msaComparisonConsensus(result) === undefined ? [] : ['comparedWith: "consensus"']),
      `displayNames: ${JSON.stringify(Object.fromEntries(exportRows.map((row, index) => [row.name, publicAligned[index].name])))}`,
      exportNewick ? `newick: ${JSON.stringify(exportNewick)}` : "newick: \"\"",
      "treeMetadata:",
      `  kind: ${JSON.stringify(treeKind)}`,
      `  method: ${JSON.stringify(treeMethod)}`,
      `  source: ${JSON.stringify(treeSource)}`,
      `  distanceMetric: ${JSON.stringify(treeMetadata?.distanceMetric ?? "")}`,
      ...(treeWarnings.length > 0
        ? ["  warnings:", ...treeWarnings.map((warning) => `    - ${JSON.stringify(warning)}`)]
        : ["  warnings: []"]),
      ...renderOptionalArtifactYaml("  sourceArtifact", sourceTreeArtifact),
      ...renderArtifactListYaml("artifacts", artifactEntries),
      "alignedFasta: |",
      ...alignedFasta.split("\n").map((line) => `  ${line}`),
      "````",
    ].join("\n");
    const alphabetLabel = formatMsaAlphabetLabel(result.aligned, result.alphabet);
    const report = buildOperationReportNotebook({
      operationName: "multiple-sequence-alignment",
      status: "succeeded",
      title: `MSA: ${subjectLabel}`,
      summary: `${result.aligned.length} ${alphabetLabel} sequences aligned across ${result.consensus.length.toLocaleString()} columns; ${msaAgreement(result).text}.`,
      source: MOLBIO_REPORT_SOURCES.msa,
      by: "user",
      createdAt: now.toISOString(),
      sourceNotePaths: reportSources.sourceNotePaths,
      isPrivate: reportSources.isPrivate,
      outputs: [
        { label: "Backend", value: backendLabel },
        { label: "Alphabet", value: alphabetLabel },
        { label: "Sequences", value: result.aligned.length },
        { label: "Alignment length", value: result.consensus.length, unit: "columns" },
        { label: "Fully conserved columns", value: formatMsaPercent(msaConservationIdentity(result)), unit: formatAmbiguousPositions(result.ambiguousPositions) },
      ],
      artifacts: operationArtifacts,
      warnings: treeWarnings,
      review: {
        outputLength: result.consensus.length,
        provenance: backendLabel,
        changedFiles: [
          alignedFastaPath,
          clustalPath,
          ...(treePath ? [treePath] : []),
          ...visualSidecarFiles.map((sc) => sc.path),
          naming.filePath,
        ],
        nextActions: ["Review the alignment and open the linked export files below."],
      },
      sections: [
        ...(result.inputAdjustments?.length ? [{ title: "Input orientation", body: [...result.inputAdjustments.map((adjustment) => `- ${msaInputAdjustmentSummary(adjustment)}`),
          ...(this.noReferenceAnchorNote(result) ? [`- ${this.noReferenceAnchorNote(result)}`] : [])].join("\n") }] : []),
        { title: "Files saved", body: [
          `- Report: ${naming.filePath}`,
          ...sidecarFiles.map((artifact) => `- ${artifact.label}: ${artifact.path}`),
        ].join("\n") },
        // Keep portable visual embeds ahead of the raw text sections. The
        // interactive alignment is promoted just after Summary below.
        ...(visualSummaryMd
          ? [{ title: "Visual summary", body: visualSummaryMd }]
          : []),
        { title: "Interactive alignment block", body: msaBlock },
        { title: msaComparisonConsensus(result) === undefined ? "Differences from the reference" : "Differences from the consensus", body: msaReferenceTable(result) },
        { title: "Aligned FASTA", body: `\`\`\`fasta\n${alignedFasta}\n\`\`\`` },
        { title: "Clustal", body: `\`\`\`clustal\n${clustal}\n\`\`\`` },
        ...(exportNewick
          ? [{ title: "Newick guide tree", body: `\`\`\`newick\n${exportNewick}\n\`\`\`` }]
          : []),
        { title: "Tree metadata", body: `\`\`\`json\n${treeMetaJson}\n\`\`\`` },
        { title: "Source revisions", body: JSON.stringify(reportSources.sourceRevisions ?? [], null, 2) },
        { title: "Consensus", body: `\`\`\`text\n${result.consensus}\n\`\`\`` },
      ],
      frontmatter: {
        kind: "alignment",
        cssclasses: ["molbio-workbench-note", "molbio-msa-report"],
        "molbio-module-id": backendModuleId,
      },
    });
    // Present the saved alignment before the generic audit/metadata cells.
    // Keep every structured cell and artifact unchanged and available below.
    const alignmentIndex = report.cells.findIndex((cell) => cell.title === "Interactive alignment block");
    if (alignmentIndex >= 0) {
      const [alignmentCell] = report.cells.splice(alignmentIndex, 1);
      report.cells.splice(1, 0, alignmentCell);
    }
    const filesIndex = report.cells.findIndex((cell) => cell.title === "Files saved");
    if (filesIndex >= 0) {
      const [filesCell] = report.cells.splice(filesIndex, 1);
      report.cells.splice(2, 0, filesCell);
    }
    const propertyOrder = new Map<string, number>(["created", "source", "operation", "molbio-operation-status", "artifacts"]
      .map((key, index): [string, number] => [key, index]));
    report.frontmatter.sort((a, b) => (propertyOrder.get(a.key) ?? 100) - (propertyOrder.get(b.key) ?? 100));
    const rendered = renderOperationReportMarkdown(report);
    const approved = await prepareStandaloneReportSave(this.app, privacy, rendered);
    if (approved !== privacy) return this.saveMsaReport(result, { privacy: approved, backendLabel, backendModuleId, sources: reportSources });
    const note = privacy.text(rendered, ">");
    try {
      await ensureGeneratedOutputFolder(this.app, folder);
    } catch {
      // Folder may have been created concurrently.
    }
    const plan: PlannedMsaReport = {
      privacy,
      notePath: naming.filePath,
      note,
      displayName: naming.displayName,
      assetsFolderPath: visualSidecarFiles.length > 0 ? assetsFolderPath : null,
      sidecars: sidecarFiles.map((artifact) => ({ path: artifact.path, content: artifact.content })),
    };
    this.pendingReportWritesByResult.set(result, plan);
    return this.writeMsaReport(result, plan);
  }

  private async writeMsaReport(result: MsaResult, plan: PlannedMsaReport): Promise<SavedMsaReport> {
    const sources = this.reportSourcesByResult.get(result);
    const privacy = plan.privacy ?? await prepareStandaloneExport(this.app, sources?.sourceNotePaths, sources?.isPrivate, undefined, MSA_VAULT_SAVE_PRIVATE_PROMPT);
    await assertMsaSourceRevisions(this.app.vault, this.reportSourcesByResult.get(result)?.sourceRevisions);
    // Ownership must exist before any sidecar can contain private content.
    await privacy.assertCurrent();
    const owner = { privacy, file: { path: plan.notePath, content: plan.note } };
    const file = await writeWithPrivateOwnership(this.app, owner, owner.file, { reuseExisting: true });
    // Ensure the .assets/ folder exists before we drop visual sidecars into
    // it (vault.create rejects writes into a non-existent folder).
    if (plan.assetsFolderPath) {
      try {
        if (!this.app.vault.getAbstractFileByPath(plan.assetsFolderPath)) {
          await this.app.vault.createFolder(plan.assetsFolderPath);
        }
      } catch {
        // Folder may have been created concurrently — proceed and let the
        // per-file create() surface any real error.
      }
    }
    for (const artifact of plan.sidecars) {
      await privacy.assertCurrent();
      await writeWithPrivateOwnership(this.app, owner, artifact, { reuseExisting: true });
    }
    await assertMsaSourceRevisions(this.app.vault, this.reportSourcesByResult.get(result)?.sourceRevisions);
    await privacy.assertCurrent();
    this.pendingReportWritesByResult.delete(result);
    return { file, sidecarCount: plan.sidecars.length, displayName: file.path.split("/").pop()!.replace(/\.md$/i, "") };
  }

  /**
   * Native PDF emission for the MSA report.
   *
   * Mirrors `saveMsaReport` but produces a `.pdf` file (binary) instead of
   * a markdown note. Uses `src/util/pdf-export.ts` (in-tree, no external
   * deps). Output is
   * a structured multi-section PDF: header → consensus → per-sequence
   * identity table → Newick tree.
   *
   * Output location: same report folder as `saveMsaReport`, so
   * users see both the markdown and PDF flavours side-by-side. Filename
   * collisions are resolved via `findUnusedVaultPath` (existing pattern).
   */
  private async saveMsaReportPdf(result: MsaResult & MsaComparison, reviewed?: {
    privacy: StandaloneExportPrivacy; backendLabel: string; sources: MsaReportSourceMetadata;
  }): Promise<void> {
    const sourceMetadata = { ...(reviewed?.sources ?? this.reportSourcesByResult.get(result) ?? { sourceNotePaths: [], isPrivate: false }) };
    const backendLabel = reviewed?.backendLabel ?? sourceMetadata.backendLabel ?? this.lastBackendLabel;
    await assertMsaSourceRevisions(this.app.vault, sourceMetadata.sourceRevisions);
    const captured = reviewed?.privacy ?? await captureStandaloneExportPrivacy(this.app, sourceMetadata.sourceNotePaths, sourceMetadata.isPrivate);
    const sharesPrivateBases = !captured.isPrivate && [result.consensus, ...result.aligned.map(row => row.sequence)]
      .some(sequence => captured.matches(sequence.replace(/[-.]/g, "")));
    const privacy = reviewed?.privacy ?? await prepareStandaloneExport(this.app, sourceMetadata.sourceNotePaths, sourceMetadata.isPrivate,
      sharesPrivateBases ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured,
      { ...MSA_VAULT_SAVE_PRIVATE_PROMPT,
        title: "Save private alignment PDF",
        body: sharesPrivateBases
          ? "This alignment shares bases with a private note, so the saved PDF would be left out. Save it as private?"
          : "This source is private. The exported alignment PDF will include its private data and be saved as private. Keep the PDF private and review it before sharing." });
    sourceMetadata.isPrivate = privacy.isPrivate;
    const now = new Date();
    const stamp = localDateTimeStamp(now);
    const folder = configuredReportFolder(this.app);
    const naming = generatedOutputName(this.app, `MSA ${privacy.label(backendLabel)} ${stamp}`, {
      folder,
      fallback: "msa-report",
      extension: "pdf",
    });
    const pdfPath = findUnusedVaultPath(this.app, naming.filePath);

    // Each row's identity as the dialog shows it, base against base, against the reference or the consensus;
    // null where the two share no column with a base in both. The headline's agreement goes with it.
    const comparisonConsensus = msaComparisonConsensus(result);
    const rowStats = msaReferenceRows(result.aligned, result.alphabet, comparisonConsensus);
    const comparator = comparisonConsensus === undefined ? result.aligned[0] : msaConsensusComparisonRow(result.aligned, comparisonConsensus);
    const agreement = msaAgreement(result, rowStats);
    const kept = privacy.records(result.aligned.map((row, index) => {
      const identity = msaRowBaseIdentity(row.sequence, comparator?.sequence ?? "", result.alphabet);
      return { row, stats: { identity: identity.compared ? msaBaseIdentityFraction(identity) : null, ambiguousPositions: rowStats[index].ambiguousPositions } };
    }), ({ row }) => `${row.name}\n${row.sequence.replace(/-/g, "")}`);
    const rows = msaExportRows(kept.map(({ row }) => row));
    const consensus = privacy.matches(result.consensus.replace(/-/g, "")) ? "" : result.consensus;
    if (!consensus && result.consensus) privacy.label(result.consensus);
    const serializedForPdf = msaSerializedArtifacts(result, privacy);
    const guideTreeForPdf = privacy.label(serializedForPdf.newick) || undefined;
    const pdfVisuals = await renderMsaPdfVisuals({
      aligned: rows,
      guideTree: guideTreeForPdf ?? "",
      alphabet: result.alphabet,
    });
    const pdfBytes = buildMsaPdf({
      title: `MSA report - ${privacy.label(backendLabel)}${privacy.notices.size ? ". " + [...privacy.notices].join(" ") : ""}`,
      backendLabel: privacy.label(backendLabel),
      alphabet: result.alphabet,
      sequenceCount: rows.length,
      alignmentLength: result.consensus.length,
      identity: result.identity,
      ambiguousPositions: result.ambiguousPositions ?? 0,
      hasConservationEvidence: msaConservationIdentity(result) !== null,
      agreement: agreement.conserved ? undefined : privacy.label(agreement.text),
      displayNames: kept.map(({ row }) => row.name),
      aligned: rows,
      consensus,
      rowIdentity: { comparedWith: comparisonConsensus === undefined ? privacy.label(result.aligned[0]?.name ?? "the reference") : "consensus",
        rows: kept.map(({ stats }) => stats) },
      directComparisons: (serializedForPdf.directComparisons ?? []).map(row => `${row.name}: ${row.notice}`),
      guideTree: guideTreeForPdf,
      gridPng: pdfVisuals.gridPng,
      treePng: pdfVisuals.treePng,
      logoPng: pdfVisuals.logoPng,
    });
    // vault.createBinary expects an ArrayBuffer (or ArrayBufferLike);
    // we slice the underlying buffer to the exact length to avoid
    // carrying any unused capacity from Uint8Array.
    const ab = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;
    await assertMsaSourceRevisions(this.app.vault, this.reportSourcesByResult.get(result)?.sourceRevisions);
    await privacy.assertCurrent();
    const sourceReportPath = findUnusedVaultPath(this.app, pdfPath.replace(/\.pdf$/i, ".report.md"));
    const rawSourceReport = buildOperationReportNote({
      operationName: "multiple-sequence-alignment-pdf",
      status: "succeeded",
      title: `MSA PDF report - ${backendLabel}`,
      summary: `${result.aligned.length} sequences aligned into a ${result.consensus.length}-column PDF report.`,
      source: MOLBIO_REPORT_SOURCES.msa,
      by: "user",
      sourceNotePaths: sourceMetadata.sourceNotePaths,
      isPrivate: sourceMetadata.isPrivate,
      outputs: [{ label: "PDF report", value: pdfPath }, { label: "Source revisions", value: JSON.stringify(sourceMetadata.sourceRevisions ?? []) }],
      artifacts: [{
        label: "MSA PDF report",
        path: pdfPath,
        kind: "pdf",
        mime: "application/pdf",
        private: sourceMetadata.isPrivate,
      }],
    });
    const approved = await prepareStandaloneReportSave(this.app, privacy, rawSourceReport);
    if (approved !== privacy) return this.saveMsaReportPdf(result, { privacy: approved, backendLabel, sources: sourceMetadata });
    const sourceReport = privacy.text(rawSourceReport, ">");
    try {
      await ensureGeneratedOutputFolder(this.app, folder);
    } catch {
      // Folder may have been created concurrently.
    }
    await writeWithPrivateOwnership(this.app, { privacy, file: { path: sourceReportPath, content: sourceReport } },
      { path: pdfPath, content: ab }, {
        beforeContent: () => assertMsaSourceRevisions(this.app.vault, this.reportSourcesByResult.get(result)?.sourceRevisions),
      });
    notify.ok(`Saved MSA PDF report: ${pdfPath}. Sources recorded in ${sourceReportPath}${sourceMetadata.isPrivate ? " (private)" : ""}.`);
  }

}

interface MsaSavedArtifact extends MsaTreeArtifactEntry {
  label: string;
}

interface MsaSidecarFile extends MsaSavedArtifact {
  content: string;
}

async function buildSavedArtifact(input: MsaSidecarFile): Promise<MsaSavedArtifact> {
  const sha256 = await sha256Text(input.content);
  return {
    label: input.label,
    path: input.path,
    kind: input.kind,
    mime: input.mime,
    source: input.source,
    role: input.role,
    ...(sha256 ? { sha256 } : {}),
  };
}

function treeSourceArtifact(metadata: MsaTreeMetadata | undefined): MsaTreeArtifactEntry | null {
  const maybe = metadata as ImportedMsaTreeMetadata | undefined;
  return maybe?.sourceArtifact ?? null;
}

function publicArtifactEntry(artifact: MsaSavedArtifact | MsaTreeArtifactEntry): Record<string, string> {
  return {
    path: artifact.path,
    kind: artifact.kind,
    mime: artifact.mime,
    ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
    ...(artifact.source ? { source: artifact.source } : {}),
    ...(artifact.role ? { role: artifact.role } : {}),
    ...(artifact.filename ? { filename: artifact.filename } : {}),
  };
}

function artifactDescription(artifact: MsaSavedArtifact): string {
  const parts = [
    artifact.mime,
    artifact.role ? `role ${artifact.role}` : "",
    artifact.sha256 ? `sha256 ${artifact.sha256}` : "",
  ].filter(Boolean);
  return parts.join("; ");
}

function renderOptionalArtifactYaml(key: string, artifact: MsaTreeArtifactEntry | null): string[] {
  if (!artifact) return [];
  return [
    `${key}:`,
    ...renderYamlObject(publicArtifactEntry(artifact), 4),
  ];
}

function renderArtifactListYaml(key: string, artifacts: readonly (MsaSavedArtifact | MsaTreeArtifactEntry)[]): string[] {
  if (artifacts.length === 0) return [`${key}: []`];
  const lines = [`${key}:`];
  for (const artifact of artifacts) {
    const entry = publicArtifactEntry(artifact);
    const keys = Object.keys(entry);
    const first = keys.shift();
    if (!first) continue;
    lines.push(`  - ${first}: ${yamlScalar(entry[first])}`);
    for (const itemKey of keys) {
      lines.push(`    ${itemKey}: ${yamlScalar(entry[itemKey])}`);
    }
  }
  return lines;
}

function renderYamlObject(entry: Record<string, string>, indent: number): string[] {
  const pad = " ".repeat(indent);
  return Object.entries(entry).map(([key, value]) => `${pad}${key}: ${yamlScalar(value)}`);
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

/**
 * An external aligner may reorder rows (MUSCLE 3 groups them by default). Put
 * them back in input order by name, so the reference stays row 1.
 */
export function msaRowsInInputOrder<T extends { name: string }>(rows: readonly T[], names: readonly string[]): T[] {
  const order = new Map(names.map((name, index) => [name, index]));
  return [...rows].sort((a, b) => (order.get(a.name) ?? names.length) - (order.get(b.name) ?? names.length));
}

/**
 * Per-row substitutions, gap residues, identity and coverage against row 1,
 * or against the consensus with no reference, for the saved note; the notes
 * under the table define the last three. Identity is the dialog's, base
 * against base; Identity with gaps keeps the gap positions in its
 * denominator. A reverse-complemented row says so.
 */
export function msaReferenceTable(result: Pick<MsaResult, "aligned" | "alphabet" | "consensus" | "directComparisons"> & MsaComparison): string {
  const unit = msaResidueUnit(result.alphabet);
  const cell = (text: string): string => text.replace(/\|/g, "\\|");
  const consensus = msaComparisonConsensus(result);
  const stats = msaReferenceRows(result.aligned, result.alphabet, consensus);
  const comparator = consensus === undefined ? result.aligned[0] : msaConsensusComparisonRow(result.aligned, consensus);
  const worded = (note: string): string => consensus === undefined ? note : msaConsensusWording(note);
  return [
    consensus === undefined ? `Reference: ${cell(result.aligned[0]?.name ?? "none")}` : MSA_CONSENSUS_COMPARISON_NOTE,
    "",
    `| Sequence | Length (${unit}) | Substitutions | Gap ${unit} | Identity | Identity with gaps | Coverage |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...stats.map((row, index) =>
      `| ${cell(row.name)}${result.aligned[index]?.orientation === "reverse-complement" ? " (reverse complement)" : ""}${index === 0 && consensus === undefined ? " (reference)" : ""} | ${row.length} | ${row.substitutions} | ${row.gaps} | ${formatMsaRowIdentity(msaRowBaseIdentity(result.aligned[index].sequence, comparator?.sequence ?? "", result.alphabet))} | ${formatMsaPercent(row.comparedPositions ? row.identity : null)} | ${formatMsaPercent(row.coverage)} |`),
    "",
    ...(consensus === undefined ? (result.directComparisons ?? []).map(row => `${cell(row.name)}: ${cell(row.notice)}`) : []),
    `Identity: ${worded(MSA_ROW_IDENTITY_NOTE)}`,
    `Identity with gaps: ${worded(MSA_ROW_IDENTITY_WITH_GAPS_NOTE)}`,
    `Coverage: ${worded(MSA_ROW_COVERAGE_NOTE)}`,
    ...stats.flatMap(row => [formatMsaUncomparedOverhang(row, unit), formatMsaLowIdentity(row)]).filter(Boolean),
  ].join("\n");
}

type MsaCds = { name: string; start: number; end: number; strand: number; circularLength?: number };

/**
 * The frame in which `row` reads a reference CDS in step with its codons,
 * phased from the first CDS base the row covers. Forward frames count from
 * the row's first base, reverse frames from its last. Null when the
 * reference lacks the CDS's first base; "off" when the row covers none of it.
 */
function msaCdsFrame(row: string, reference: string, source: MsaRowSource, referenceLength: number, cds: MsaCds): MsaTranslationFrame | null {
  const columns = new Map<number, number>();
  let residue = 0;
  for (let col = 0; col < reference.length; col++) {
    if (reference[col] !== "-" && reference[col] !== ".") columns.set(msaSourceResidueNumber(++residue, referenceLength, source), col);
  }
  if (!columns.has(cds.strand === -1 ? cds.end : cds.start)) return null;
  // A CDS across the origin of a circular template runs on from its last base to base 1.
  const wrap = cds.start > cds.end ? cds.circularLength ?? 0 : 0;
  for (let k = 0; k <= cds.end - cds.start + wrap; k++) {
    const base = cds.strand === -1 ? cds.end - k : cds.start + k;
    const column = columns.get(base < 1 ? base + wrap : base > wrap && wrap ? base - wrap : base);
    if (column === undefined || row[column] === "-" || row[column] === ".") continue;
    const at = msaResiduesThrough(row, column);
    return (cds.strand === -1) === !!source.reverse
      ? (((at - 1 - k) % 3 + 3) % 3 + 1) as MsaTranslationFrame
      : -(((msaResiduesThrough(row, row.length - 1) - at - k) % 3 + 3) % 3 + 1) as MsaTranslationFrame;
  }
  return "off";
}

/** A row with nothing chosen or pasted yet. */
function isEmptyEntry(entry: SequenceEntry): boolean {
  if (entry.pendingVaultFastaPick) return false;
  return entry.sourceMode === "manual"
    ? !entry.manualTextarea.value.trim()
    : !entry.selectedVaultPlasmid && !entry.plasmidInput.value.trim();
}

/** List a vault FASTA file beside plasmid notes in the row search. */
function fastaVaultSource(file: MsaVaultFastaFile): VaultPlasmid {
  const first = file.rows[0];
  return {
    name: file.name,
    path: file.path,
    folder: file.folder,
    plasmid: { name: file.name, length: first.sequence.length, topology: "linear", features: [], sequence: first.sequence },
    tags: [],
    gc: null,
    uniqueCutters: null,
    verificationStatus: "unverified",
    hasSequence: true,
  };
}

async function sha256Text(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  try {
    const bytes = new TextEncoder().encode(text);
    const digest = await subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}
