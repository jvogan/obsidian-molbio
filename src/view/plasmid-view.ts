import { reportViewFailure } from "./view-action";
import { plasmidNoteNeedsSequence } from "../plasmid-note-setup";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * plasmid-view.ts — dedicated side panel that shows the plasmid map
 * of whatever note is currently active.
 *
 * Layout (top → bottom inside the side-pane):
 *   1. Title bar — plasmid name (or file basename fallback).
 *   2. Hint line — placeholder text when there's nothing to show.
 *   3. Map host — a topology-aware circular or linear SVG map.
 *   4. Feature list — a scrollable list of all features in the current
 *      plasmid. Clicking a row highlights the corresponding feature on the
 *      map above (click-to-select).
 *
 * Selection state lives here (not in render.ts) because it spans both the
 * map and the list. When a feature is selected, we add a "selected" CSS
 * class on its <path> in the SVG and on its <li> in the list, and a
 * "dimmed" class on everyone else.
 *
 * Registration lives in main.ts. The view type ID is exported so main.ts
 * can reference it consistently.
 */

import { App, ItemView, Menu, TFile, TFolder, WorkspaceLeaf, setIcon, setTooltip, type Events } from "obsidian";
import { MOLBIO_PALETTE_CHANGE_EVENT } from "../molbio-theme";
import { applyInlineMapInk, invalidateInlineMapInkCache } from "./svg-export-style";
import { parsePlasmidBlockShared } from "../plasmid/parse-memo";
import { parseDocument } from "../plasmid/yaml-browser";
import { computeLayout, bpToAngle } from "../plasmid/layout";
import type { Feature, LayoutOptions, LayoutResult, MapGeometry, Plasmid, RenderedFeature, RenderedRestrictionSite, Strand, Topology, Viewport } from "../plasmid/types";
import { DEFAULT_VIEWPORT } from "../plasmid/types";
import { precomputeMapLayoutOptions } from "../plasmid/layout-precompute";
import {
  renderPlasmid,
  disposeRenderedPlasmid,
  renderError,
  computeViewBox,
  updateViewBox,
  updateMapZoomIndicator,
  buildBackboneBandPath,
  cullRenderedMapControlCollisions,
  invalidateRenderedMapCullGeometry,
} from "../plasmid/render";
import { colorVarForType } from "../plasmid/colors";
import { circularMapEnzymeLabelsFit, clampCircularMapLayoutSize } from "./molecular-workbench-circular";
import { FeatureModal } from "./add-feature-modal";
import { plasmidBlockSequenceChanged } from "./sequence-edit-commit";
import { followPinsThroughFeatureBlock, replayEntryPins } from "./translation-pin-sync";
import { UnsavedEditorEditsError } from "./workbench-sequence-edit-guard";
import type { FeatureSaveResult } from "./add-feature-modal";
import {
  FeatureUndoStack,
  UndoSourceDriftError,
  UndoTopologyPropertiesConflictError,
  assertUndoEntryCurrent,
  inverseUndoEntry,
  hasPendingUndoOperation,
  queueUndoReplay,
  queueUndoableEdit,
  restoreUndoSequenceAnchors,
  type UndoEntry,
} from "../undo-stack";
import { extractFirstPlasmidBlock, extractPlasmidBlockBody, replacePlasmidBlockBody } from "../plasmid/feature-yaml";
import {
  updateOutputLengthLineFromPlasmidBlock,
} from "../plasmid/sequence-edit-source";
import { duplicateFeatureLineForMutation, removeFeatureLineForMutation, replaceFeatureLineForMutation } from "../plasmid/feature-mutation";
import {
  featureSequence,
  gcContent,
  reverseComplement,
  translate,
  translatedResidueCount,
  translateFeatureForAction,
  translationStopSummary,
  translationStopShort,
} from "../plasmid/bio";
import {
  ALL_ENZYMES,
  enzymeSetFingerprint,
  findRestrictionSites,
  resolveEnzymeSelection,
  uniqueCutters,
  type Enzyme,
} from "../plasmid/restrict";
import { djb2Hash, sequenceFingerprint as sharedSequenceFingerprint } from "../plasmid/primer-cache-utils";
import { renderLinearRestrictionMap } from "../plasmid/linear-map-render";
import {
  mergeRestrictionEnzymes,
  restrictionEnzymeNameResolver,
  sanitizeCustomRestrictionEnzymes,
  type CustomRestrictionEnzymeDefinition,
  type RestrictionEnzymeNameResolver,
} from "../plasmid/custom-restriction-enzymes";
import { BioResultModal } from "./bio-result-modal";
import { ProteinNoteOptionsModal } from "./protein-note-modal";
import {
  type ActivityEntry,
  actionGlyph,
  activityActorLabel,
  actionLabel,
  logActivity,
  processNoteTextWithActivity,
  readActivityAsync,
  relativeTime,
} from "./activity-log";
// Lazy-load StructureModal at each callsite below
// (3 sites) so the 672-line modal + ChimeraX glue is parsed only when
// a user actually invokes "View protein structure".
// (Imported lazily; see callsites.)
import {
  MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT,
  MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT,
  type DigestSavedEnzymeSetsChange,
  type DigestSelectedEnzymesChange,
} from "./digest-events";
import type { DigestModalOptions } from "./digest-modal";
import { appendMiddleTruncatedName, attachLongPressHandler, prefersReducedMotion, setupRovingListboxNavigation, showLoadingOverlay, type LoadingController } from "./ui-utils";
import { buildWorkbenchPlasmidNote } from "../plasmid/workbench-note";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import type { ParserWorkerClient } from "../parser-worker-client";
import { createMolBioId } from "../plasmid/identity";
import { getMolBioPlugin } from "../plugin-id";
import { inspectSavedEnzymeSets } from "../plasmid/saved-enzyme-sets";
import { VIEW_TYPE_INVENTORY } from "./page-scale-views";
import { activatePersistentPageView } from "./page-view-navigation";
import { loadSimilarityGraphWorkerSource } from "../workers/similarity-graph-worker-source";
import type { InventoryModalPlugin } from "./inventory-modal";
import {
  cycleFeatureStackMember,
  featureDisplayId,
  featureStackForFeature,
  featureStackAtPosition,
  sortFeatureStackMembers,
  type FeatureStackMember,
} from "../plasmid/feature-stack";
import { resolveFeatureShape } from "../plasmid/feature-shapes";
import { autoAnnotateVariantLabel } from "../plasmid/auto-annotate-apply";
import { openFeatureStackPicker, type FeatureStackPickerAction } from "./feature-stack-picker";
import {
  buildProteinNote,
  buildReverseComplementRangeNote,
} from "../plasmid/derived-notes";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote } from "../plasmid/operation-report";
import { buildLibraryPrimerFromSelection, serializePrimerLibrary } from "../plasmid/primer-library";
import {
  GFP_FRAGMENT_SAMPLE,
  PBR322_SAMPLE,
  PBR322_SOURCE,
  PET28A_SAMPLE,
  PET28A_PLUS_SOURCE,
  PUC19_SAMPLE,
  PUC19_SOURCE,
  SAMPLE_GFP_CDS,
  SAMPLE_GFP_CDS_SOURCE,
  SAMPLE_RBS,
} from "../sample-vector-records";
import {
  SAMPLE_ALIGNMENT_FILENAME,
  SAMPLE_ARTICLE_FILENAME,
  SAMPLE_ASSEMBLED_FILENAME,
  SAMPLE_CLONING_FILENAME,
  SAMPLE_DIGEST_FILENAME,
  SAMPLE_DIGEST_GEL_FILENAME,
  SAMPLE_ENTRY_FILENAME,
  SAMPLE_EXAMPLE_FILENAMES,
  SAMPLE_FP_MSA_FILENAME,
  SAMPLE_FRAGMENT_FILENAME,
  SAMPLE_INVENTORY_FILENAME,
  SAMPLE_MSA_FILENAME,
  SAMPLE_PBR322_FILENAME,
  SAMPLE_PET28A_FILENAME,
  SAMPLE_PLATE_CSV_FILENAME,
  SAMPLE_PROJECT_FILENAME,
  SAMPLE_PROTEIN_FILENAME,
  SAMPLE_PROTOCOL_FILENAME,
  SAMPLE_SANGER_MSA_FILENAME,
  buildSampleMsaNote,
  buildSampleNotebookEntry,
} from "../sample-notebook-notes";
import {
  buildSampleArticleNote,
  buildSampleAssembledConstructNote,
  buildSampleFluorescentProteinMsaNote,
  buildSamplePlateMapCsv,
  buildSampleProtocolNote,
  buildSampleSangerMsaNote,
} from "../sample-cloning-records";
import {
  SAMPLE_SANGER_FWD_FILENAME,
  SAMPLE_SANGER_REV_FILENAME,
  buildSampleSangerTraces,
} from "../plasmid/sample-sanger-ab1";
import { buildSampleCloningOverview, buildSampleInventoryNote, matchesSampleExample } from "../sample-tour";
import { buildSampleDigestReportNote, sampleDigestGelBytes } from "../sample-digest-gel";
import { writeWithPrivateOwnership } from "../standalone-export-privacy";
import { matchesSample, readCurrentSampleNote, sampleContents } from "./sample-plasmid-reference";
import { ensureGeneratedOutputFolder, findUnusedVaultPath, generatedOutputFolder, generatedOutputName, outputIdentityName } from "../vault-names";
import { generatedFolders } from "../molbio-folders";
import { isExportedPath, vaultExportRoots } from "../vault-scope";
import { loadVaultPlasmids } from "../vault-utils";
import { notify } from "../util/notify";
import { plural } from "../util/i18n";
import { dedupeWorkbenchSummary, importDroppedSequenceFiles, registerSequenceFileDrop } from "./sequence-file-drop";
import {
  MSA_REVIEW_NO_VERDICT_LABEL,
  MSA_BUILT_NOT_REVIEWED_LABEL,
  msaReviewVerdict,
  readMolBioFrontmatterFromSource,
  readOutdatedMsaPaths,
  readUncheckedMsaPaths,
  readUnverdictedMsaPaths,
  readVerificationsList,
  readVerifiedMsaPaths,
  readMsaReviewSnapshots,
  readBuiltAgainstPaths,
  writeReverseVerificationLink,
  type SangerReviewEvidenceHashes,
} from "../vault-metadata";
import { findDanglingReverseLinks, findReverseVerificationLinks } from "../connections-vault-facts";
import { loadSangerReviewEvidenceHashes, sangerReferenceFingerprints } from "./sanger-msa/sanger-msa-document";
import { sangerScopedVerdict, verificationLabel } from "../plasmid/identity";
import { savedReviewStanding, savedReviewStandingLabel } from "./direct-review-standing";
import {
  VIEW_TYPE_MOLECULAR_WORKBENCH,
  type WorkbenchAgentSelectionContext,
} from "./molecular-workbench-view";
import { confirmDialog, featureDeleteMessage } from "./modal-utils";
import {
	  dispatchSelectionHandoff,
	  EXPORT_SUBGROUP_ACTION_IDS,
	  executeWorkbenchCommand,
	  FEATURE_INSPECTOR_ACTIONS,
	  matchFeatureByIdentity,
	  MOLBIO_SELECTION_HANDOFF_EVENT,
	  renderWorkbenchActionButton,
	  WORKFLOW_DOCK_ACTIONS,
	  type ActionContext,
	  type SelectionHandoff,
	  type SelectionHandoffSource,
	  type WorkbenchActionId,
	} from "./workbench-actions";
import { syncPlasmidMetadata } from "./dataview-sync";
import { renderRestrictionCutSchematic } from "./restriction-cut-schematic";
import type { RestrictionCutGeometry } from "../plasmid/digest";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { focusedView } from "../util/focused-view";
import {
  MOLBIO_WORKBENCH_FILE_CHANGE_EVENT,
  focusFirstIn,
  focusMolecularWorkbenchFile,
  isWorkbenchLeafInView,
  openMolecularWorkbenchFile,
  resolveVisibleWorkbenchLeaf,
  returnFocusToWorkbenchLeaf,
  tryFocusElement,
  type MolecularWorkbenchFileChange,
} from "./molecular-workbench-navigation";
// Keep the workbench dock anchored to the last active plasmid when the user opens a Sanger trace (.ab1/.abi).
import { VIEW_TYPE_SANGER } from "./sanger-trace-open";

export const VIEW_TYPE_PLASMID = "molbio-plasmid-view";

/** True when a Molecular Workbench tab that is on screen shows `filePath`. */
export function isFileShownInWorkbench(app: App, filePath: string): boolean {
  for (const leaf of app.workspace.getLeavesOfType(VIEW_TYPE_MOLECULAR_WORKBENCH)) {
    const view = leaf.view as { getCurrentFile?: () => TFile | null; containerEl?: HTMLElement };
    if (view.getCurrentFile?.()?.path !== filePath) continue;
    const containerEl = view.containerEl;
    const shown = typeof containerEl?.isShown === "function"
      ? containerEl?.isShown()
      : Boolean(containerEl?.isConnected && !containerEl.closest?.("[hidden]"));
    if (shown) return true;
  }
  return false;
}

let plasmidViewDomIdSeq = 0;
const TRANSIENT_RESTRICTION_SET_VALUE = "__molbio-current-digest-selection";

interface MolBioPluginLike {
  settings?: {
    showFeatureHeatmap?: boolean;
    showSourceFeature?: boolean;
    firstRunComplete?: boolean;
    /** HTTP bridge port surfaced by OperationsListModal in its connection
     * helpers. Optional — the modal renders without it if undefined. */
    httpBridgePort?: number;
    /** User-saved restriction enzyme lists shared with Digest. */
    savedEnzymeSets?: Array<{ name: string; enzymes: string[] }>;
    /** User-defined restriction enzymes shared with Digest and Workbench. */
    customRestrictionEnzymes?: CustomRestrictionEnzymeDefinition[];
  };
  saveSettings?: () => Promise<void>;
  pendingFeatureSelection?: { filePath: string; featureIndex: number } | null;
}

function isPanelContainerShown(containerEl: HTMLElement | undefined): boolean {
  return typeof containerEl?.isShown === "function" ? containerEl.isShown() : true;
}

const PLASMID_PANEL_SECTIONS_STORAGE_KEY = "molbio-plasmid-panel-sections";

interface PlasmidPanelSectionStates {
  workflowDock: boolean;
  map: boolean;
  actionBar: boolean;
  features: boolean;
  legend: boolean;
  restrict: boolean;
  connections: boolean;
  activity: boolean;
}

export class PlasmidView extends ItemView {
  private readonly viewDomId = `molbio-view-${++plasmidViewDomIdSeq}`;
  /** Card wrapper containing the map header, SVG host, and selection action bar. */
  private mapCard!: HTMLElement;
  /** The host element where we paint the SVG map. */
  private mapHost!: HTMLElement;
  /** Sticky title bar showing the current plasmid name. */
  private titleBar!: HTMLElement;
  /** Small hint text under the title bar. */
  private hint!: HTMLElement;
  /** Persistent mouse-first workflow dock for the active construct. */
  private workflowDock!: HTMLElement;
  /** Whether the workflow dock's Next actions body is expanded. */
  private workflowDockExpanded = true;
  /** Whether the circular/linear map preview host is expanded. */
  private mapExpanded = true;
  /** Toggle button in the Map section header. */
  private mapToggleBtn: HTMLButtonElement | null = null;
  /** Whether the feature-selection action bar's button toolbar is expanded. */
  private actionBarExpanded = true;
  /** Whether the features list section is expanded. */
  private featuresExpanded = true;
  /** The dock's "Open Molecular Workbench" handoff block, when rendered. */
  private workflowDockHandoff: HTMLElement | null = null;
  /** Compact notice shown when an active visible Workbench already owns this file. */
  private workbenchOwnedCard: HTMLElement | null = null;
  /** Non-persisted per-file override when the user explicitly requests the sidebar preview alongside Workbench. */
  private forceShowDespiteWorkbenchPath: string | null = null;
  /** Tracks whether this panel is currently yielded to an on-screen Workbench tab. */
  private yieldedToWorkbench = false;
  /** True when the user's most recently focused main surface was a Markdown note rather than Workbench. */
  private markdownOwnerActive = false;
  /** Header row for feature tools; hidden until a parsed map exists. */
  private featureHeader!: HTMLElement;
  /** In-panel Add Feature button; map-scoped. */
  private addFeatureBtn!: HTMLButtonElement;
  /** In-panel draw-feature toggle; map-scoped. */
  private drawFeatureBtn!: HTMLButtonElement;
  /** <ul> of feature rows below the map. */
  private featureList!: HTMLElement;
  /** Header for the restriction sites section (holds the toggle button). */
  private restrictHeader!: HTMLElement;
  /** Container for the restriction sites list, or a "no sequence" message. */
  private restrictBody!: HTMLElement;
  /** Whether the restriction sites section body is expanded. */
  private restrictExpanded = true;
  /** Saved digest/enzyme set selector for map overlays. */
  private restrictSetSelect: HTMLSelectElement | null = null;
  /** Action bar shown when a feature is selected. */
  private actionBar!: HTMLElement;
  /** Header for the activity log section. */
  private activityHeader!: HTMLElement;
  /** Container for the activity log rows. */
  private activityBody!: HTMLElement;
  private activityRequest = 0;
  /**
   * Whether the activity log is expanded. Collapsed by default so it
   * doesn't dominate the panel; users click the header to toggle.
   */
  private activityExpanded = false;
  /** Whether the legend section is expanded. */
  private legendExpanded = true;
  /** Header element for the legend section. */
  private legendHeader!: HTMLElement;
  /** Body element for the legend section. */
  private legendBody!: HTMLElement;
  /**
   * bidirectional surfaces for inventory linkage. The
   * inventory modal writes `inventory-stocks: [PL-…, …]` into the plasmid's
   * frontmatter; this panel reads it back here so the link is visible from
   * both sides of the relationship instead of one-way.
   */
  private stocksHeader!: HTMLElement;
  private stocksBody!: HTMLElement;
  /** Connections rail. Shows top connections of the active
   *  plasmid (parent, derived, stocks, primers) with click-through to the
   *  full Connections Center modal. */
  private connectionsHeader!: HTMLElement;
  private connectionsBody!: HTMLElement;
  private connectionsExpanded = true;
  /** The shown note's text as last read; its sequences decide which saved reviews still apply. */
  private connectionsSource: { path: string; source: string; fingerprints?: Set<string> } | null = null;
  private connectionsEvidenceGeneration = 0;
  /** The file we are currently showing, for change-detection. */
  private currentFile: TFile | null = null;
  private linkedContextPath: string | null = null;
  private linkedPlasmidPath: string | null = null;
  private linkedPickerEl: HTMLLabelElement | null = null;
  /** Currently selected feature ids. */
  private selectedIds = new Set<string>();
  /** The last feature clicked (for Shift range selection). */
  private lastClickedFeatureId: string | null = null;
  /** Source surface for the current selection when it is handed to agents. */
  private lastSelectionSource: WorkbenchAgentSelectionContext["source"] = "feature-table";
  /** Monotonic token for async map-only rerenders. */
  private mapRenderGeneration = 0;
  /**
   * View-level memo for the precomputed restriction-site array returned by
   * `precomputeMapLayoutOptions`. Keyed on
   *   `<sequenceFingerprint>:<topology>:<restrictionMode>:<enzymeSet>`
   * — the only inputs that actually affect the result. Viewport and the
   * responsive layout box (`width`/`height`) are *not* in the key because
   * neither is consumed by the precompute step (the layout options object
   * just passes them through). Hits let us skip the `await`
   * microtask + spread allocation in `precomputeOrCache()` below; the
   * underlying scan is also module-cached in layout-precompute.ts, so this
   * is a thin near-zero-cost wrapper. Bounded at PRECOMPUTE_CACHE_BOUND
   * entries; we clear oldest on overflow (Map preserves insertion order).
   * Deliberately retained across file switches: the key already covers every
   * input (sequence, topology, restriction mode + enzyme set). Exact sequence
   * equality is also checked on hits, so a fingerprint collision only causes
   * a harmless recompute rather than reuse of another note's sites.
   */
  private precomputeCache: Map<
    string,
    {
      sequence: string;
      sites: NonNullable<LayoutOptions["precomputedRestrictionSites"]>;
    }
  > = new Map();
  private static readonly PRECOMPUTE_CACHE_BOUND = 4;
  /**
   * Nominal circular-map layout size used until the map host reports a real
   * box (hidden pane or pre-layout paint). Matches the layout engine's
   * 640-unit default rather than the workbench's 720-unit size.
   */
  private static readonly MAP_LAYOUT_FALLBACK_SIZE = 640;
  /**
   * Below this layout size the panel's enzyme labels are hidden by the ≤420px
   * container rule and feature labels are unreadable either way, so sizing
   * further down only shrinks the ring (243px pane: 172 → 86px radius for a
   * 3.7 → 4.9px label). Hold the ring.
   */
  private static readonly MAP_LAYOUT_MIN_RING_SIZE = 480;
  /**
   * Settle window for map-host resize samples. ResizeObserver fires in a tight
   * loop while a split is dragged; a short timer coalesces the relayout and,
   * unlike a lone requestAnimationFrame, still completes when Obsidian is
   * backgrounded or driven by test automation. Mirrors the workbench full map.
   */
  private static readonly MAP_RESIZE_SETTLE_MS = 40;
  /** Fast lookup for rendered features by stable render id. */
  private featureById = new Map<string, RenderedFeature>();
  /** Fast lookup for rendered restriction sites by stable render id. */
  private restrictById = new Map<string, RenderedRestrictionSite>();
  /** Map/list elements for each restriction site, used for diffed highlighting. */
  private restrictEls = new Map<string, Element[]>();
  private prevHighlightedRestrictId: string | null = null;
  private prevHoveredRestrictId: string | null = null;

  // ── transient base-range band ────────────────────────────────────
  /** The live <path> for the transient base-range highlight band painted by
   *  `highlightRangeFromExternal`, or null when no band is showing. This is a
   *  PURE visual overlay on the backbone ring — it is NEVER part of
   *  `selectedIds` / `featureById` / the action-bar state machine. */
  private rangeBandEl: SVGPathElement | null = null;
  private activeRangeBand: { absStart: number; absEnd: number; strand?: Strand; expiresAt: number } | null = null;
  /** Auto-dismiss timer for the range band (cleared + restarted on each new
   *  band, cancelled on feature-select / file-change / close). */
  private rangeBandTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long a transient range band lingers before auto-dismissing (ms). */
  private static readonly RANGE_BAND_DISMISS_MS = 2600;

  /** Public accessor for the selected feature (used by commands like protein lookup). */
  getSelectedFeature(): Feature | null {
    if (this.selectedIds.size === 0 || !this.currentLayout) return null;
    const firstId = [...this.selectedIds][0];
    return this.currentLayout.features.find(
      (rf) => rf.id === firstId
    )?.source ?? null;
  }

  /**
   * Return the file currently rendered by this side-panel view.
   *
   * The panel is a file-backed view but is not a Markdown leaf, so callers
   * cannot recover its context through `workspace.getActiveFile()` while the
   * user is selecting a feature here.
   */
  public getCurrentFile(): TFile | null {
    return this.currentFile;
  }

  /**
   * Expose the panel's selected feature through the same contract used by the
   * Molecular Workbench.  Agent Terminal can therefore retain the feature,
   * range, and bounded sequence preview when the selection was made in this
   * side panel.
   */
  public getAgentSelectionContext(): WorkbenchAgentSelectionContext | null {
    const rendered = this.getSelectedRenderedFeature();
    const plasmid = this.currentLayout?.plasmid ?? null;
    const file = this.currentFile;
    if (!rendered || !plasmid || !file) return null;

    const feature = rendered.source;
    const lengthBp = feature.end >= feature.start
      ? feature.end - feature.start + 1
      : plasmid.length - feature.start + 1 + feature.end;
    const sequence = featureSequence(plasmid, feature);
    const preview = sequence?.slice(0, 240) ?? null;

    return {
      kind: "feature",
      filePath: file.path,
      source: this.lastSelectionSource,
      feature: {
        id: feature.id ?? null,
        workbenchId: rendered.id,
        yamlIndex: rendered.yamlIndex,
        name: feature.name,
        type: feature.type,
        startBp: feature.start,
        endBp: feature.end,
        strand: feature.strand,
      },
      range: {
        startBp: feature.start,
        endBp: feature.end,
        lengthBp,
        strand: feature.strand === 1 ? "+" : feature.strand === -1 ? "-" : "both",
        kind: "range",
        label: feature.name || null,
        sequenceAvailable: sequence !== null,
        sequencePreview: preview,
        sequencePreviewTruncatedBp: sequence ? Math.max(0, sequence.length - preview!.length) : 0,
      },
    };
  }

  public getCurrentFilePath(): string | null {
    return this.currentFile?.path ?? null;
  }

  public getCurrentPlasmid(): Plasmid | null {
    return this.currentLayout?.plasmid ?? null;
  }

  public digestOverlayCallbacks(): Pick<DigestModalOptions, "onSelectedEnzymesChange" | "onSavedEnzymeSetsChange"> {
    return {
      onSelectedEnzymesChange: (change) => {
        this.mirrorDigestSelectionOnMap(change.enzymes, change.savedEnzymeSetName ?? null);
      },
      onSavedEnzymeSetsChange: () => {
        this.handleSavedRestrictionSetsChanged();
      },
    };
  }

  public selectFeatureFromExternal(
    target: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type"> | null | undefined,
    opts: { zoom?: boolean } = {},
  ): void {
    if (!target) return;
    if (!isPanelContainerShown(this.containerEl)) {
      this.pendingExternalHandoff = {
        kind: "feature",
        filePath: this.currentFile?.path ?? null,
        target,
        opts,
      };
      return;
    }
    this.pendingExternalHandoff = null;
    if (!this.currentLayout) return;
    // a feature selection supersedes any transient base-range band so
    // the band never lingers on top of (and competes with) the feature
    // .is-selected highlight. Pure visual teardown — no selection-state change.
    this.clearRangeBand();
    const match = matchFeatureByIdentity(
      this.currentLayout.features.map((feature) => feature.source),
      target,
    );
    if (!match) return;
    // `matchFeatureByIdentity` returns the EXACT `feature.source`
    // object from this layout, so resolve the RenderedFeature by reference
    // identity rather than `source.id === match.id`: id-LESS features (the
    // common case for the sample fixtures, whose YAML carries no feature ids)
    // would all satisfy `undefined === undefined`, so a sequence-pane click
    // would select the FIRST id-less feature's arc on the map. Reference
    // identity is unambiguous for both id-bearing and id-less features and
    // needs no coordinate fallback.
    const rendered = this.currentLayout.features.find((feature) => feature.source === match);
    if (!rendered) return;
    const alreadySelected = this.selectedIds.size === 1 && this.selectedIds.has(rendered.id);
    this.selectedIds.clear();
    this.selectedIds.add(rendered.id);
    this.lastClickedFeatureId = rendered.id;
    if (!alreadySelected) {
      this.updateSelectionClasses();
      this.updateActionBar();
    }
    const targetId = rendered.id;
    const win = this.containerEl.ownerDocument?.defaultView;
    if (win && typeof win.requestAnimationFrame === "function") {
      if (this.externalRowScrollFrame !== null) win.cancelAnimationFrame(this.externalRowScrollFrame);
      this.externalRowScrollFrame = win.requestAnimationFrame(() => {
        this.externalRowScrollFrame = null;
        if (!this.containerEl.isConnected) return;
        this.scrollFeatureRowIntoView(targetId);
      });
    } else {
      this.scrollFeatureRowIntoView(targetId);
    }
  }

  /**
   * MAP-side deselect driven by a cross-view `kind:"clear"` handoff
   * (sequence-pane Escape, or this map's own background click). Drops the
   * feature selection and dismisses any transient base-range band. PURE local
   * teardown — it NEVER dispatches a handoff, so it cannot echo back to the
   * originating gesture. Idempotent: a no-op when nothing is selected and no
   * band is showing.
   */
  public clearSelectionFromExternal(): void {
    this.clearRangeBand();
    if (this.selectedIds.size === 0 && this.lastClickedFeatureId === null) return;
    this.selectedIds.clear();
    this.lastClickedFeatureId = null;
    this.updateSelectionClasses();
    this.updateActionBar();
  }

  /**
   * Paint a TRANSIENT, NON-SELECTING highlight band on the
   * backbone ring for an absolute base range dragged in the sequence pane.
   *
   * Contract / invariants (load-bearing):
   *   • PURE visual overlay. NEVER touches `selectedIds`, `lastClickedFeatureId`,
   *     `featureById`, `updateActionBar`, or any selection-state machine. It
   *     only appends/removes one `<path class="molbio-range-band">` to the live
   *     SVG and (re)arms an auto-dismiss timer.
   *   • Visually distinct from feature `.is-selected` (own class → own hue +
   *     opacity in styles.css; the band sits ON the backbone, not on a feature).
   *   • Auto-dismisses after RANGE_BAND_DISMISS_MS, and is cleared eagerly on the
   *     next feature select / file change / view close.
   *   • Single-base / empty ranges are intentionally skipped by the dispatcher
   *     (sequence view), but we also no-op here defensively if the band would be
   *     degenerate or the map is not currently painted.
   *
   * @param absStart  1-based absolute start position (inclusive).
   * @param absEnd    1-based absolute end position (inclusive). May be < absStart
   *                  to signal an origin-crossing selection on a circular plasmid.
   * @param _strand   Informational only — the band rides the shared backbone ring
   *                  regardless of strand. Accepted for API symmetry.
   * @param opts.dismissMs  Override the auto-dismiss delay (mainly for tests).
   */
  public highlightRangeFromExternal(
    absStart: number,
    absEnd: number,
    _strand?: Strand,
    opts: { dismissMs?: number } = {},
  ): void {
    // Need a painted map + geometry to anchor the band to.
    const svg = this.currentSvg;
    const layout = this.currentLayout;
    if (!svg || !layout || !svg.isConnected) return;
    const length = layout.plasmid.length;
    if (!Number.isFinite(length) || length <= 0) return;
    if (!Number.isFinite(absStart) || !Number.isFinite(absEnd)) return;

    // Normalise into [1..length]. A wrapping selection keeps absStart > absEnd;
    // buildBackboneBandPath sweeps clockwise across the origin in that case.
    const geometry: MapGeometry = layout.geometry;
    const wrap = (bp: number): number => ((Math.round(bp) - 1) % length + length) % length + 1;
    const start = wrap(absStart);
    const end = wrap(absEnd);

    const pathD = buildBackboneBandPath(geometry, length, start, end);

    // Replace any prior band element (don't accumulate) but reuse the node if
    // it is still attached so we just swap its `d`.
    if (this.rangeBandEl && this.rangeBandEl.isConnected && this.rangeBandEl.ownerSVGElement === svg) {
      this.rangeBandEl.setAttribute("d", pathD);
    } else {
      this.clearRangeBand();
      const band = document.createElementNS("http://www.w3.org/2000/svg", "path");
      band.classList.add("molbio-range-band");
      band.setAttribute("d", pathD);
      band.setAttribute("pointer-events", "none");
      band.setAttribute("aria-hidden", "true");
      // Paint above feature arcs/labels so the band is never occluded, but it is
      // pointer-transparent so it can't intercept map interactions.
      svg.appendChild(band);
      this.rangeBandEl = band;
    }

    // (Re)arm the auto-dismiss timer.
    if (this.rangeBandTimer !== null) {
      clearTimeout(this.rangeBandTimer);
      this.rangeBandTimer = null;
    }
    const delay = opts.dismissMs ?? PlasmidView.RANGE_BAND_DISMISS_MS;
    this.activeRangeBand = { absStart, absEnd, strand: _strand, expiresAt: Date.now() + delay };
    this.rangeBandTimer = setTimeout(() => {
      this.rangeBandTimer = null;
      this.clearRangeBand();
    }, delay);
  }

  /** Remove the transient range band and cancel its dismiss timer.
   *  Idempotent; safe to call when no band is showing. Pure visual teardown. */
  private clearRangeBand(): void {
    if (this.rangeBandTimer !== null) {
      clearTimeout(this.rangeBandTimer);
      this.rangeBandTimer = null;
    }
    this.activeRangeBand = null;
    if (this.rangeBandEl) {
      this.rangeBandEl.remove();
      this.rangeBandEl = null;
    }
  }
  /** Currently highlighted restriction site id (or null). */
  private highlightedRestrictId: string | null = null;
  /** Last computed layout — we keep it around so the action bar can pull
   *  data about the currently-selected feature without re-parsing. */
  private currentLayout: LayoutResult | null = null;
  /**
   * User's preferred restriction site display mode. Persists across
   * re-renders within a session. Default: "unique" — only enzymes that
   * cut exactly once.
   */
  private restrictMode: "unique" | "all" | "none" = "unique";
  /** Name of the saved enzyme set currently used as the restriction scan set. */
  private activeRestrictionSetName = "";
  /** Transient Digest modal selection currently mirrored on the map. */
  private transientRestrictionEnzymeNames: string[] = [];
  private useTransientRestrictionSet = false;
  /**
   * Current pan/zoom viewport for the circular map. Reset to default when
   * the active file changes. Preserved across re-renders (e.g. restriction
   * mode cycling) so the user doesn't lose their zoom position.
   */
  private viewport: Viewport = { ...DEFAULT_VIEWPORT };
  /**
   * Layout-unit size the circular map is currently computed at.
   *
   * `this.viewport` pan is expressed in viewBox user units, so it only means
   * the same point of interest while this value holds. `resolveMapLayoutSize()`
   * is the single place the size may change; `reconcileViewportForLayoutSize()`
   * then restates the pan against the new extents — the in-note equivalent of
   * the workbench's "convert only at the renderer boundary" rule.
   */
  private mapLayoutSizeUnits: number = PlasmidView.MAP_LAYOUT_FALLBACK_SIZE;
  /** Set when the next re-layout runs at a new size, so the pan is restated once. */
  private mapLayoutSizeChanged = false;
  /**
   * Measured map-host WIDTH in CSS px for the current layout (0 = not measured
   * yet). The enzyme-label budget is a screen-pixel question, so it reads this
   * raw width rather than `mapLayoutSizeUnits`, which is floored at 480 units
   * and would report every narrow pane as wide enough.
   */
  private mapHostWidthPx = 0;
  /** Width in px last rendered by the linear sidebar map (0 when inactive). */
  private linearMapRenderedWidthPx = 0;
  /** Minimum width delta before a sidebar resize rebuilds the linear map SVG. */
  private static readonly LINEAR_MAP_RESIZE_THRESHOLD_PX = 24;
  /** ResizeObserver on `mapHost`; re-lays the circular map when the pane resizes. */
  private mapResizeObserver: ResizeObserver | null = null;
  /** Settle timer coalescing a burst of ResizeObserver samples into one relayout. */
  private mapResizeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The scale value used for the most recent full renderPlasmid() call.
   * Compared against the live viewport scale to decide when a settled layout
   * rebuild is still needed.
   */
  private lastRenderedScale: number = DEFAULT_VIEWPORT.scale;
  /**
   * The viewport scale seen on the most recent interactive frame, kept
   * separate from `lastRenderedScale` so pan-only frames during a zoom settle
   * window do not re-arm the zoom rebuild timer.
   */
  private lastViewportScale: number = DEFAULT_VIEWPORT.scale;
  /**
   * Reference to the live <svg> element painted by the most recent
   * renderPlasmid() call. Kept so the pan-only fast path can update the
   * viewBox without touching the DOM. Nulled out on full re-renders before
   * renderPlasmid() replaces it.
   */
  private currentSvg: SVGSVGElement | null = null;
  /**
   * requestAnimationFrame ID for the current zoom-to-feature animation, or 0
   * when no animation is running. Used to cancel the in-flight animation if a
   * new one starts before the previous one finishes.
   */
  private zoomAnimationId = 0;
  /**
   * requestAnimationFrame ID for a pending pan-only-fast-path label/control
   * cull (see `rerenderMap`), or 0 when none is scheduled. The cull itself
   * cannot be skipped or served from a cache — panning moves every label's
   * screen position while the nav-control overlay stays put — but it doesn't
   * need to run synchronously inside the drag-release/momentum-settle
   * handler that commits the pan, so it's deferred one frame and coalesced
   * the same way the wheel-zoom path already throttles onViewportChange.
   */
  private panCullRaf = 0;
  /** Debounce timer for full layout rebuild after interactive zoom settles. */
  private zoomRebuildTimer: ReturnType<typeof setTimeout> | null = null;
  /** Current sort order for the feature list panel. */
  private featureSortMode: "position" | "name" | "type" = "position";
  /** Current text filter for the feature list panel. */
  private featureFilterText = "";
  /** Sub-container for feature list <li> rows; preserved across re-renders so
   *  the filter input and sort controls above it are never recreated. */
  private featureListItems: HTMLElement | null = null;
  /**
   * Rebuilding the feature list on every filter keystroke would lose focus
   * and flash. Instead each row is built once (during renderFeatureList) and
   * its element is stashed next to its precomputed lowercase haystack here.
   * Filter input events toggle `el.style.display` rather than wiping +
   * recreating the list.
   *
   * Sort changes reuse the same `featureRowEntries` array and re-order via
   * `parent.appendChild(el)`, which moves the existing nodes instead of
   * allocating fresh ones (and keeps the delegated listeners).
   */
  private featureRowEntries: { el: HTMLElement; haystack: string; feature: RenderedFeature }[] = [];
  /** Pre-built "no matching features" / "no annotations yet" row, hidden
   *  by default and surfaced via applyFeatureFilter() when the live
   *  count drops to zero. */
  private featureListEmptyRow: HTMLElement | null = null;
  /** Monotonically-increasing counter to detect superseded refreshes. */
  private refreshGeneration = 0;

  // ── Partial-update guards ──────────────────────────────────────────────
  /** Key representing the last selection rendered into the action bar.
   *  Null forces a rebuild on the next updateActionBar() call. */
  private lastActionBarKey: string | null = null;
  /** Generation counter for the feature legend. Increment whenever features
   *  may have changed so renderLegend() knows to rebuild. */
  private legendGeneration: number = 0;
  /** Generation that was last rendered into the legend body. */
  private renderedLegendGeneration: number = -1;
  /** Generation counter for the restriction list. Increment whenever
   *  features or restriction mode may have changed. */
  private restrictGeneration: number = 0;
  /** Generation that was last rendered into the restriction body. */
  private renderedRestrictGeneration: number = -1;

  /** Armed state for the two-click delete confirmation in the context menu. */
  private contextDeleteArmed = false;
  private contextDeleteTimer: ReturnType<typeof setTimeout> | null = null;

  /** Debounce timer for editor-change events (300ms). */
  private editorChangeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Debounce timer for vault.modify refreshes on the active file (250ms). */
  private vaultModifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Short deferral so Workbench finishes painting before the sidebar rebuilds (100ms). */
  private workbenchFileChangeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Monotonic navigation generation incremented on leaf/file changes to invalidate deferred handoffs. */
  private workbenchNavigationEpoch = 0;
  /** Deferred animation frame for scrolling the sidebar feature row on external selection. */
  private externalRowScrollFrame: number | null = null;
  /** Latest external selection or range handoff deferred while this panel is hidden. */
  private pendingExternalHandoff:
    | {
      kind: "feature";
      filePath: string | null;
      target: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type">;
      opts: { zoom?: boolean };
    }
    | { kind: "clear"; filePath: string | null }
    | { kind: "range"; filePath: string | null; start: number; end: number; strand?: Strand; expiresAt: number }
    | null = null;
  /**
   * True when a debounced editor-change refresh was skipped because this
   * panel's leaf was hidden (collapsed sidebar, or an inactive stacked tab
   * behind Outline/Backlinks). Flushed by `flushPendingHiddenEditorRefresh`.
   */
  private pendingHiddenEditorRefresh = false;
  /** True when a theme or palette change arrived while this panel was hidden. */
  private pendingHiddenInkRefresh = false;
  /** Animation-frame coalescer for active-leaf/file-open refresh bursts. */
  private activeRefreshFrame: number | null = null;
  /** Last file/source pair that completed a full panel render. */
  private lastRenderedSourceKey: string | null = null;

  /** Draw-mode state: when true, pointerdown on SVG draws a feature arc. */
  private drawMode = false;
  private drawListenersAttached = false;
  /**
   * Detach for the circular map's touch long-press handler. The SVG is
   * rebuilt on every full re-render, so the previous detach MUST run before a
   * new handler is attached — otherwise each registered closure keeps its old
   * SVG subtree reachable for the pane's lifetime. Detached eagerly on every
   * re-wire (top of wireMapClickHandlers, covering circular→linear switches
   * too) and nulled in onClose; the single view-close teardown registered via
   * ensureLongPressTeardownRegistered covers unload-without-onClose.
   */
  private detachSvgLongPress: (() => void) | null = null;
  /** Per-row detaches for the restriction list's touch long-press handlers.
   *  Each renderRestrictionList call rebuilds every <li>, so these
   *  accumulate the same way the SVG handler did — drained at the top of each
   *  rebuild (after the generation early-exit) and in onClose. */
  private restrictRowLongPressCleanups: Array<() => void> = [];
  /** Guard so the view-close long-press teardown below registers exactly once
   *  no matter how many re-renders attach handlers. The closure only captures
   *  `this` (never a per-render node), so retaining it is retention-free. */
  private longPressTeardownRegistered = false;
  private drawStartBp: number | null = null;
  private drawCurrentBp: number | null = null;
  private drawPointerId: number | null = null;
  private drawPointerCaptureTarget: SVGSVGElement | null = null;
  private drawMoveRaf = 0;
  private pendingDrawMove: PointerEvent | null = null;
  private ghostArcEl: SVGPathElement | null = null;


  /**
   * Tracks all rendered selectable DOM elements keyed by feature id.
   * Populated during renderFeatureList and wireMapClickHandlers; cleared at the
   * start of each full re-render. Enables O(delta) updateSelectionClasses().
   */
  private selectableEls = new Map<string, Element[]>();
  /** Selection state from the previous updateSelectionClasses call, used to diff. */
  private prevSelectedIds = new Set<string>();
  /** Currently hovered feature id, used by diff-based setHover. */
  private prevHoveredId: string | null = null;

  /** Shared floating hover card — one element reused for all feature arcs. */
  private featureHoverCard: HTMLElement | null = null;
  private featureHoverCardOwner: Element | null = null;
  private readonly featureHoverCardId = `molbio-feature-hover-card-${Math.random().toString(36).slice(2)}`;
  /** Cached container bounding rect for mouseover/pointermove hover tracking. */
  private mapContainerRect: DOMRect | null = null;
  /** Accent color memoized per feature id and theme signature. */
  private featureAccentColorCache = new Map<string, { themeSig: string; color: string }>();
  /** Cached child element refs inside the shared hover card. */
  private featureHoverCardElements: {
    card: HTMLElement;
    nameEl: HTMLElement;
    typeEl: HTMLElement;
    rangeEl: HTMLElement;
    strandEl: HTMLElement;
    bpEl: HTMLElement;
  } | null = null;
  /** Content key of the currently populated feature hover card. */
  private currentHoverCardContentKey = "";
  /** Measured hover card size cached per content key. */
  private hoverCardSizeCache = new Map<
    string,
    {
      themeSig: string;
      maxCardWidth: number;
      maxCardHeight: number;
      cardWidth: number;
      cardHeight: number;
    }
  >();
  /** Shared stacked-feature picker handle for dense map/list interactions. */
  private featureStackPicker: { close: () => void } | null = null;

  /** Drag-to-resize handle state. */
  private resizeDragging = false;
  private resizeDragHandle: "start" | "end" | null = null;
  private resizeDragFeature: RenderedFeature | null = null;
  private resizeDragCurrentBp: number | null = null;
  private resizePointerId: number | null = null;
  private resizePointerCaptureTarget: SVGCircleElement | null = null;
  private resizeListenersAttached = false;
  private resizeGhostEl: SVGPathElement | null = null;
  private resizeMoveRaf = 0;
  private pendingResizeMove: PointerEvent | null = null;
  /** Cleanup callbacks for active resize handle pointerdown listeners. */
  private resizeHandleCleanups: Array<() => void> = [];

  /** yamlIndex of the feature currently being renamed inline, or null. */
  private inlineRenamingIndex: number | null = null;

  /**
   * Whether to overlay the feature-density heatmap ring on the circular map.
   * Initialized from plugin settings on open; persisted back to settings on toggle.
   */
  private showHeatmap = false;

  /** Open the source construct's first-class Sequence workspace. */
  private linearViewBtn!: HTMLButtonElement;
  /** Connections Center trigger in the title row; hidden until a plasmid layout is loaded. */
  private connectionsBtn: HTMLButtonElement | null = null;
  /**
   * "Show in Inventory" chip in the title row. Hidden when
   * the active note has no `inventory-stocks` linked. The label updates with
   * the count ("3 stocks") so users see the linkage at a glance without
   * expanding the dedicated stocks panel further down.
   */
  private inventoryChipBtn: HTMLButtonElement | null = null;
  private inventoryChipLabel: HTMLElement | null = null;
  /**
   * sr-only aria-live region used to announce when the
   * inventory chip transitions from hidden → visible. Without this, screen
   * reader users get no signal when the bidirectional plasmid-stock link
   * lands.
   */
  private inventoryChipSrLive: HTMLElement | null = null;
  /** Last-known visibility of the inventory chip, used to detect 0 → ≥1 transitions. */
  private inventoryChipWasVisible = false;
  /** Explicit restriction-mode toggle buttons. */
  private restrictModeButtons: Partial<Record<"unique" | "all" | "none", HTMLButtonElement>> = {};

  /**
   * Per-file undo/redo stack for feature edits made through the panel UI.
   * Injected by main.ts so the command palette handler and the view share
   * a single instance — otherwise `Cmd+Z` from the command and direct
   * in-view operations would read/write to different stacks.
   */
  private readonly featureUndoStack: FeatureUndoStack;
  /** Optional parser worker client for off-main-thread GenBank/FASTA parsing. */
  private readonly parserClient?: ParserWorkerClient;

  constructor(leaf: WorkspaceLeaf, featureUndoStack: FeatureUndoStack, parserClient?: ParserWorkerClient) {
    super(leaf);
    this.featureUndoStack = featureUndoStack;
    this.parserClient = parserClient;
  }

  getViewType(): string {
    return VIEW_TYPE_PLASMID;
  }

  getDisplayText(): string {
    return "Plasmid map";
  }

  getIcon(): string {
    return "circle-dashed";
  }

  private setPanelTitle(text: string): void {
    this.titleBar.setText(text);
    this.titleBar.setAttribute("aria-label", text);
    this.titleBar.setAttribute("data-full-text", text);
  }

  /**
   * Keep title-bar actions accessible without invoking the browser's native
   * `title` popup. Obsidian's tooltip is deliberately delayed and anchored
   * below the compact toolbar, so it cannot paint across neighbouring icons.
   */
  private setHeaderActionTooltip(button: HTMLButtonElement, text: string): void {
    button.setAttribute("aria-label", text);
    setTooltip(button, text, { placement: "bottom", delay: 450 });
    // Clear any native `title` attribute so it cannot overlap Obsidian's tooltip.
    button.removeAttribute("title");
  }

  private describeMapHost(description: string): void {
    this.mapHost.setAttribute("title", description);
    this.mapHost.setAttribute("aria-label", description);
  }

  private setEmptyStartMode(active: boolean): void {
    this.contentEl.classList.toggle("molbio-view--empty-start", active);
    if (this.mapCard) {
      this.mapCard.classList.toggle("is-map-collapsed", !active && this.mapExpanded === false);
    }
  }

  private loadPanelSectionStates(): void {
    let stored: unknown = null;
    try {
      const appWithStorage = this.app as unknown as {
        loadLocalStorage?: (key: string) => unknown;
      };
      stored = appWithStorage?.loadLocalStorage?.(PLASMID_PANEL_SECTIONS_STORAGE_KEY);
    } catch {
      stored = null;
    }
    if (!stored) return;
    let parsed: Record<string, unknown> | null = null;
    if (typeof stored === "string") {
      try {
        const decoded = JSON.parse(stored);
        if (decoded && typeof decoded === "object") {
          parsed = decoded as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    } else if (typeof stored === "object") {
      parsed = stored as Record<string, unknown>;
    }
    if (!parsed) return;
    if (typeof parsed.workflowDock === "boolean") this.workflowDockExpanded = parsed.workflowDock;
    if (typeof parsed.map === "boolean") this.mapExpanded = parsed.map;
    if (typeof parsed.actionBar === "boolean") this.actionBarExpanded = parsed.actionBar;
    if (typeof parsed.features === "boolean") this.featuresExpanded = parsed.features;
    if (typeof parsed.legend === "boolean") this.legendExpanded = parsed.legend;
    if (typeof parsed.restrict === "boolean") this.restrictExpanded = parsed.restrict;
    if (typeof parsed.connections === "boolean") this.connectionsExpanded = parsed.connections;
    if (typeof parsed.activity === "boolean") this.activityExpanded = parsed.activity;
  }

  private savePanelSectionStates(): void {
    const state: PlasmidPanelSectionStates = {
      workflowDock: this.workflowDockExpanded,
      map: this.mapExpanded,
      actionBar: this.actionBarExpanded,
      features: this.featuresExpanded,
      legend: this.legendExpanded,
      restrict: this.restrictExpanded,
      connections: this.connectionsExpanded,
      activity: this.activityExpanded,
    };
    try {
      const appWithStorage = this.app as unknown as {
        saveLocalStorage?: (key: string, data: unknown) => void;
      };
      appWithStorage?.saveLocalStorage?.(PLASMID_PANEL_SECTIONS_STORAGE_KEY, state);
    } catch {
      // Ignore storage errors in restricted or mock environments.
    }
  }

  private molbioPlugin(): MolBioPluginLike | undefined {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, MolBioPluginLike> } } | undefined)
      ?.plugins?.plugins;
    return getMolBioPlugin(registry);
  }

  /**
   * The stock chip opens the persistent Inventory page (or reveals the
   * open one) showing this plasmid's stocks. The scope clears any restored
   * search or location filter, so the page lists the stocks the chip counted.
   */
  private async showInventoryStocks(plasmidPath: string): Promise<void> {
    try {
      const leaf = await activatePersistentPageView(this.app.workspace, VIEW_TYPE_INVENTORY);
      const view = (leaf as { view?: { showPlasmidStocks?: (path: string) => void } }).view;
      if (plasmidPath && typeof view?.showPlasmidStocks === "function") {
        view.showPlasmidStocks(plasmidPath);
      }
    } catch {
      notify.openFailed("Inventory");
    }
  }

  /** Called from settings onChange to live-apply the heatmap toggle. */
  public refreshHeatmap(value: boolean): void {
    this.showHeatmap = value;
    // forceFull: the ring is a showHeatmap-gated SVG child, so it only
    // appears/disappears on a full rebuild — bypass the pan-only fast path.
    void this.rerenderMap(true);
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("molbio-plasmid-view");
    // Make panel focusable for keyboard navigation.
    container.setAttribute("tabindex", "0");

    // Load persisted heatmap display setting and panel section collapse states.
    {
      const plugin = this.molbioPlugin();
      if (plugin?.settings?.showFeatureHeatmap != null) {
        this.showHeatmap = plugin.settings.showFeatureHeatmap;
      }
    }
    this.loadPanelSectionStates();

    const titleRow = container.createDiv({ cls: "molbio-view-title-row" });
    this.titleBar = titleRow.createDiv({ cls: "molbio-view-title" });
    this.titleBar.setAttribute("role", "heading");
    this.titleBar.setAttribute("aria-level", "2");
    this.setPanelTitle("Plasmid map");

    const titleToolbar = titleRow.createDiv({
      cls: "molbio-view-title-toolbar",
      attr: {
        role: "toolbar",
        "aria-label": "Plasmid panel actions",
      },
    });

    // No top-toolbar shortcut "?": it would duplicate the
    // "MolBio: Help & shortcuts" ribbon icon. The shortcuts modal is
    // reachable via the ribbon and palette.

    this.linearViewBtn = titleToolbar.createEl("button", {
      cls: "molbio-view-heatmap-toggle",
      attr: {
        type: "button",
      },
    });
    this.setHeaderActionTooltip(this.linearViewBtn, "Open Sequence in Molecular Workbench");
    setIcon(this.linearViewBtn, "align-left");
    this.linearViewBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.openLinearView();
    });

    // Export-to-Excalidraw lives in the workbench dock's "Organize and export"
    // section under the `excalidraw-export-active-note` action descriptor in
    // main.ts, not in the top toolbar.

    // Cross-modal jump to Connections Center. Surfaces the
    // active construct's lineage / construction / similarity / provenance /
    // notebook graph in one unified 5-lens view. Piggy-backs on the
    // command-palette entry (`molbio:open-connections-center`) so we don't
    // need to import the modal here — keeps the chip surgical.
    const connectionsBtn = titleToolbar.createEl("button", {
      cls: "molbio-view-heatmap-toggle",
      attr: {
        type: "button",
      },
    });
    this.setHeaderActionTooltip(connectionsBtn, "Open in Connections Center");
    setIcon(connectionsBtn, "share-2");
    connectionsBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const commands = (this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      }).commands;
      if (commands?.executeCommandById?.("molbio:open-connections-center")) return;
      // Fallback: try without plugin prefix (Obsidian normalises both).
      if (commands?.executeCommandById?.("open-connections-center")) return;
      notify.openFailed("Connections Center");
    });
    this.connectionsBtn = connectionsBtn;

    // "Show in Inventory" chip with stock count. Visible only
    // when the active note has non-empty `inventory-stocks` frontmatter.
    // Hidden (display:none) when no stocks are linked so the title row stays
    // calm — never shown as a disabled stub. Label and visibility are kept in
    // sync via `syncInventoryChip()`, called from refresh().
    const inventoryChip = titleToolbar.createEl("button", {
      cls: "molbio-view-heatmap-toggle molbio-view-inventory-chip",
      attr: {
        type: "button",
      },
    });
    this.setHeaderActionTooltip(inventoryChip, "Show linked inventory stocks");
    const inventoryIcon = inventoryChip.createSpan({ cls: "molbio-view-inventory-chip-icon" });
    setIcon(inventoryIcon, "package");
    const inventoryLabel = inventoryChip.createSpan({
      cls: "molbio-view-inventory-chip-label",
      text: "0 stocks",
    });
    inventoryChip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      // In empty-state CTA mode ("Register stock for this plasmid…"), open the
      // register form pre-filled for this plasmid; otherwise open the Inventory
      // view filtered to its linked stocks.
      const isEmptyCta = inventoryChip.classList.contains(
        "molbio-view-inventory-chip-empty",
      );
      const plasmidPath = this.currentFile?.path ?? "";
      if (isEmptyCta && plasmidPath) {
        const plugin = this.molbioPlugin() ?? null;
        void import("./inventory-modal-bootstrap")
          .then(({ openInventoryModal }) => {
            openInventoryModal(
              this.app,
              plugin as unknown as InventoryModalPlugin | null,
              { initialLinkPlasmid: plasmidPath },
            );
          })
          .catch((error) => notify.error("Open inventory", error));
        return;
      }
      void this.showInventoryStocks(plasmidPath);
    });
    // Keep the chip out of layout until a plasmid is loaded so empty sidebars
    // do not reserve unused width beside the remaining toolbar action.
    this.inventoryChipBtn = inventoryChip;
    this.inventoryChipLabel = inventoryLabel;
    this.inventoryChipWasVisible = false;
    this.setInventoryChipVisible(false);

    // sr-only aria-live region paired with the inventory chip.
    // Without this, screen-reader users get no announcement when the chip
    // transitions from hidden → visible after a fresh `inventory_link`
    // operation lands. The region is moved off-screen by its class.
    // aria-live="polite" so the announcement does not
    // interrupt user input.
    const inventoryChipSrLive = titleRow.createDiv({ cls: "molbio-offscreen-live-region" });
    inventoryChipSrLive.setAttribute("role", "status");
    inventoryChipSrLive.setAttribute("aria-live", "polite");
    inventoryChipSrLive.setAttribute("aria-atomic", "true");
    this.inventoryChipSrLive = inventoryChipSrLive;

    this.hint = container.createDiv({ cls: "molbio-view-hint molbio-hint" });
    this.hint.setText("Create a plasmid map, import FASTA/GenBank, or open the plasmid library.");

    this.workflowDock = container.createDiv({ cls: "molbio-workflow-dock" });

    const mapCard = container.createDiv({ cls: "molbio-view-map-card" });
    this.mapCard = mapCard;
    const mapHostId = `${this.viewDomId}-map`;
    const mapHeader = mapCard.createDiv({ cls: "molbio-view-map-header" });
    mapHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Map",
    });
    const mapToggle = mapHeader.createEl("button", {
      cls: "molbio-view-legend-toggle",
      attr: {
        type: "button",
        "aria-expanded": String(this.mapExpanded),
        "aria-controls": mapHostId,
      },
    });
    this.mapToggleBtn = mapToggle;
    this.setSectionChevronIcon(mapToggle, this.mapExpanded);
    this.setHeaderActionTooltip(
      mapToggle,
      this.mapExpanded ? "Collapse plasmid map" : "Expand plasmid map",
    );
    mapToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.setMapExpanded(!this.mapExpanded);
    });
    this.mapHost = mapCard.createDiv({ cls: "molbio-view-map-host" });
    this.mapHost.id = mapHostId;
    this.describeMapHost("Plasmid map preview area");
    mapCard.classList.toggle("is-map-collapsed", !this.mapExpanded);
    this.actionBar = mapCard.createDiv({
      cls: "molbio-action-bar molbio-view-selection-inspector",
    });
    this.actionBar.classList.toggle("is-actions-collapsed", !this.actionBarExpanded);
    this.actionBar.hide();

    // Feature list + toolbar above it with the "Add feature" button.
    this.featureHeader = container.createDiv({
      cls: "molbio-view-features-header",
    });
    this.featureHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Features",
    });
    const featureActions = this.featureHeader.createDiv({
      cls: "molbio-view-features-actions",
    });
    const addBtn = featureActions.createEl("button", {
      cls: "molbio-view-add-btn",
      text: "+ Add",
      attr: { type: "button" },
    });
    addBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.openAddFeatureModal();
    });
    this.addFeatureBtn = addBtn;

    const drawBtn = featureActions.createEl("button", {
      cls: "molbio-view-draw-btn",
      text: "Draw feature",
      attr: { type: "button", "aria-label": "Draw Feature on map" },
    });
    drawBtn.setAttribute("aria-pressed", "false");
    drawBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.toggleDrawMode(drawBtn);
    });
    this.drawFeatureBtn = drawBtn;

    const featureListId = `${this.viewDomId}-features`;
    // The chevron ends the heading row, as in the other sections; a collapsed
    // section shows only its heading and chevron.
    const featuresToggle = this.featureHeader.createEl("button", {
      cls: "molbio-view-legend-toggle molbio-view-features-toggle",
      attr: {
        type: "button",
        "aria-expanded": String(this.featuresExpanded),
        "aria-controls": featureListId,
      },
    });
    this.setSectionChevronIcon(featuresToggle, this.featuresExpanded);
    this.setHeaderActionTooltip(
      featuresToggle,
      this.featuresExpanded ? "Collapse features list" : "Expand features list",
    );
    featuresToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.featuresExpanded = !this.featuresExpanded;
      this.setSectionChevronIcon(featuresToggle, this.featuresExpanded);
      featuresToggle.setAttribute("aria-expanded", String(this.featuresExpanded));
      this.setHeaderActionTooltip(
        featuresToggle,
        this.featuresExpanded ? "Collapse features list" : "Expand features list",
      );
      this.featureList.classList.toggle("is-collapsed", !this.featuresExpanded);
      this.featureHeader.classList.toggle("is-section-collapsed", !this.featuresExpanded);
      if (!this.featuresExpanded && this.drawMode) this.toggleDrawMode(drawBtn);
      this.savePanelSectionStates();
    });

    this.featureList = container.createDiv({
      cls: "molbio-view-feature-list molbio-collapsible-body",
    });
    this.featureList.id = featureListId;
    if (!this.featuresExpanded) this.featureList.classList.add("is-collapsed");
    this.featureHeader.classList.toggle("is-section-collapsed", !this.featuresExpanded);
    this.syncMapScopedControls();

    // ── Legend section ──────────────────────────────────────────────────
    this.legendHeader = container.createDiv({
      cls: "molbio-view-features-header molbio-view-legend-header",
    });
    this.legendHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Feature types",
    });
    const legendBodyId = `${this.viewDomId}-legend`;
    const legendToggle = this.legendHeader.createEl("button", {
      cls: "molbio-view-legend-toggle",
      attr: { type: "button" },
    });
    this.setSectionChevronIcon(legendToggle, this.legendExpanded);
    legendToggle.setAttribute("title", "Toggle feature type legend");
    legendToggle.setAttribute("aria-label", this.legendExpanded ? "Collapse feature type legend" : "Expand feature type legend");
    legendToggle.setAttribute("aria-expanded", String(this.legendExpanded));
    legendToggle.setAttribute("aria-controls", legendBodyId);
    legendToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.legendExpanded = !this.legendExpanded;
      this.setSectionChevronIcon(legendToggle, this.legendExpanded);
      legendToggle.setAttribute("aria-label", this.legendExpanded ? "Collapse feature type legend" : "Expand feature type legend");
      legendToggle.setAttribute("aria-expanded", String(this.legendExpanded));
      this.legendBody.classList.toggle("is-collapsed", !this.legendExpanded);
      this.savePanelSectionStates();
    });
    this.legendBody = container.createDiv({ cls: "molbio-view-legend-body molbio-collapsible-body" });
    this.legendBody.id = legendBodyId;
    if (!this.legendExpanded) this.legendBody.classList.add("is-collapsed");

    // ── Restriction sites section ────────────────────────────────────────
    this.restrictHeader = container.createDiv({
      cls: "molbio-view-features-header molbio-view-restrict-header",
    });
    this.restrictHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Restriction sites",
    });
    const restrictModes = this.restrictHeader.createDiv({
      cls: "molbio-view-restrict-modes",
    });
    (["unique", "all", "none"] as const).forEach((mode) => {
      const btn = restrictModes.createEl("button", {
        cls: "molbio-view-restrict-mode",
        text: mode === "all" ? "All" : mode === "none" ? "Off" : "Unique",
      });
      const label = mode === "unique"
        ? "Show enzymes with one site"
        : mode === "all"
          ? "Show all restriction sites"
          : "Hide restriction sites";
      btn.setAttribute("data-mode", mode);
      btn.setAttribute("aria-label", label);
      btn.setAttribute("data-full-text", label);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.setRestrictMode(mode);
      });
      this.restrictModeButtons[mode] = btn;
    });
    this.restrictSetSelect = this.restrictHeader.createEl("select", {
      cls: "molbio-view-restrict-set-select",
      attr: {
        "aria-label": "Restriction enzyme set overlay",
        "data-full-text": "Show a saved digest enzyme set on the map",
      },
    });
    this.restrictSetSelect.addEventListener("change", () => {
      this.setActiveRestrictionSet(this.restrictSetSelect?.value ?? "");
    });
    const restrictBodyId = `${this.viewDomId}-restrict`;
    const restrictToggle = this.restrictHeader.createEl("button", {
      cls: "molbio-view-connections-toggle molbio-view-restrict-toggle",
      attr: { type: "button" },
    });
    this.setSectionChevronIcon(restrictToggle, this.restrictExpanded);
    restrictToggle.setAttribute("title", "Toggle restriction sites list");
    restrictToggle.setAttribute("aria-label", this.restrictExpanded ? "Collapse restriction sites" : "Expand restriction sites");
    restrictToggle.setAttribute("aria-expanded", String(this.restrictExpanded));
    restrictToggle.setAttribute("aria-controls", restrictBodyId);
    restrictToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.restrictExpanded = !this.restrictExpanded;
      this.setSectionChevronIcon(restrictToggle, this.restrictExpanded);
      restrictToggle.setAttribute("aria-label", this.restrictExpanded ? "Collapse restriction sites" : "Expand restriction sites");
      restrictToggle.setAttribute("aria-expanded", String(this.restrictExpanded));
      this.restrictBody.classList.toggle("is-collapsed", !this.restrictExpanded);
      this.restrictHeader.classList.toggle("is-section-collapsed", !this.restrictExpanded);
      this.savePanelSectionStates();
      if (this.restrictExpanded && this.currentLayout) {
        this.renderRestrictionList(this.currentLayout);
        this.updateRestrictClasses();
      }
    });
    this.restrictBody = container.createDiv({
      cls: "molbio-view-restrict-body molbio-collapsible-body",
    });
    this.restrictBody.id = restrictBodyId;
    if (!this.restrictExpanded) this.restrictBody.classList.add("is-collapsed");
    this.restrictHeader.classList.toggle("is-section-collapsed", !this.restrictExpanded);

    // ── Linked stocks section ────────────────────────────────────────────
    // surface the `inventory-stocks` frontmatter array so the
    // bidirectional inventory ↔ plasmid linkage is visible from both sides.
    // Hidden when the array is empty so the panel stays calm for plasmids
    // without registered stocks.
    this.stocksHeader = container.createDiv({
      cls: "molbio-view-features-header molbio-view-stocks-header",
    });
    this.stocksHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Linked stocks",
    });
    this.stocksBody = container.createDiv({
      cls: "molbio-view-stocks-body",
    });
    this.stocksHeader.hide();
    this.stocksBody.hide();

    // ── Connections rail ──────────────────────────────────────
    // Inline summary of the most useful connections of the current plasmid:
    // parent / derived / stocks / primers / proteins. Each row links
    // straight to the underlying note; the section header opens the full
    // Connections Center modal. Hidden when there are no connections so
    // the panel stays calm.
    this.connectionsHeader = container.createDiv({
      cls: "molbio-view-features-header molbio-view-connections-header",
    });
    this.connectionsHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Connections",
    });
    const connectionsBodyId = `${this.viewDomId}-connections`;
    // Long text ("Open in Center") clips to "Open in C…"
    // in the standard 270 px workspace sidebar. Use an icon-only button with
    // an explicit aria-label + title so both screen readers and tooltip
    // readers see the full intent.
    const connectionsOpenBtn = this.connectionsHeader.createEl("button", {
      cls: "molbio-view-connections-open",
      attr: {
        type: "button",
        title: "Open the full Connections Center for this plasmid",
        "aria-label": "Open Connections Center",
      },
    });
    setIcon(connectionsOpenBtn, "share-2");
    connectionsOpenBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      // lazy load Connections Center.
      void (async () => {
        try {
          void loadSimilarityGraphWorkerSource();
          const { openConnectionsCenterModal } = await import("./connections-center-modal");
          if (connectionsOpenBtn.isConnected) await openConnectionsCenterModal(this.app);
        } catch (err) {
          reportViewFailure("Open Connections Center", err);
        }
      })();
    });
    const connectionsToggle = this.connectionsHeader.createEl("button", {
      cls: "molbio-view-connections-toggle",
      attr: { type: "button" },
    });
    this.setSectionChevronIcon(connectionsToggle, this.connectionsExpanded);
    connectionsToggle.setAttribute("title", "Toggle connections panel");
    connectionsToggle.setAttribute("aria-label", this.connectionsExpanded ? "Collapse connections" : "Expand connections");
    connectionsToggle.setAttribute("aria-expanded", String(this.connectionsExpanded));
    connectionsToggle.setAttribute("aria-controls", connectionsBodyId);
    connectionsToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.connectionsExpanded = !this.connectionsExpanded;
      this.setSectionChevronIcon(connectionsToggle, this.connectionsExpanded);
      connectionsToggle.setAttribute("aria-label", this.connectionsExpanded ? "Collapse connections" : "Expand connections");
      connectionsToggle.setAttribute("aria-expanded", String(this.connectionsExpanded));
      this.connectionsBody.classList.toggle("is-collapsed", !this.connectionsExpanded);
      this.savePanelSectionStates();
      if (this.connectionsExpanded && this.currentFile) {
        this.renderConnectionsList(this.currentFile);
      }
    });
    this.connectionsBody = container.createDiv({
      cls: "molbio-view-connections-body molbio-collapsible-body",
    });
    this.connectionsBody.id = connectionsBodyId;
    if (!this.connectionsExpanded) this.connectionsBody.classList.add("is-collapsed");
    this.connectionsHeader.hide();
    this.connectionsBody.hide();

    // ── Activity log section ─────────────────────────────────────────────
    // Collapsible header — clicking toggles the body's display.
    this.activityHeader = container.createDiv({
      cls: "molbio-view-features-header molbio-view-activity-header",
    });
    this.activityHeader.createSpan({
      cls: "molbio-view-features-title",
      text: "Activity",
    });
    const activityBodyId = `${this.viewDomId}-activity`;
    const activityToggle = this.activityHeader.createEl("button", {
      cls: "molbio-view-activity-toggle",
      attr: { type: "button" },
    });
    this.setSectionChevronIcon(activityToggle, this.activityExpanded);
    activityToggle.setAttribute("title", "Toggle activity log");
    activityToggle.setAttribute("aria-label", this.activityExpanded ? "Collapse activity log" : "Expand activity log");
    activityToggle.setAttribute("aria-expanded", String(this.activityExpanded));
    activityToggle.setAttribute("aria-controls", activityBodyId);
    activityToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.activityExpanded = !this.activityExpanded;
      this.setSectionChevronIcon(activityToggle, this.activityExpanded);
      activityToggle.setAttribute("aria-label", this.activityExpanded ? "Collapse activity log" : "Expand activity log");
      activityToggle.setAttribute("aria-expanded", String(this.activityExpanded));
      this.activityBody.classList.toggle("is-collapsed", !this.activityExpanded);
      this.savePanelSectionStates();
      if (this.activityExpanded && this.currentFile) {
        this.renderActivityList(this.currentFile);
      }
    });
    this.activityBody = container.createDiv({
      cls: "molbio-view-activity-body molbio-collapsible-body",
    });
    this.activityBody.id = activityBodyId;
    if (!this.activityExpanded) this.activityBody.classList.add("is-collapsed");

    // React to workspace events so the panel tracks the active note.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        // Switching to this panel's own tab within a stacked sidebar (e.g.
        // away from Outline/Backlinks) changes the active leaf, so this is
        // the hook that catches that transition; see onResize below for the
        // collapsed-sidebar transition, which does not always change which
        // leaf is active.
        this.flushPendingHiddenEditorRefresh();
        this.workbenchNavigationEpoch += 1;
        if (this.workbenchFileChangeTimer !== null) {
          clearTimeout(this.workbenchFileChangeTimer);
          this.workbenchFileChangeTimer = null;
        }
        this.flushPendingHiddenInkRefresh();
        this.flushPendingExternalHandoff();
        const leafViewType = leaf?.view?.getViewType?.();
        if (leafViewType === "markdown") this.markdownOwnerActive = true;
        else if (leafViewType === VIEW_TYPE_MOLECULAR_WORKBENCH || leafViewType === "empty") {
          this.markdownOwnerActive = false;
        }
        this.syncWorkflowDockHandoff();
        if (!isPanelContainerShown(this.containerEl)) {
          this.pendingHiddenEditorRefresh = true;
          return;
        }
        // Keep the right-rail anchored to the last viewed plasmid context
        // when the user switches to an .ab1/.abi trace leaf.
        const viewType = leaf?.view?.getViewType?.();
        if (viewType === VIEW_TYPE_SANGER) {
          this.renderWorkflowDock();
          return;
        }
        this.scheduleActiveLeafRefresh();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("editor-change", () => {
        // Debounce editor-change to avoid re-rendering on every keystroke.
        // The vault.modify handler below fires for programmatic changes
        // (e.g. Add Feature) immediately; the refreshGeneration counter
        // handles the race if both fire close together.
        if (this.editorChangeTimer !== null) {
          clearTimeout(this.editorChangeTimer);
        }
        this.editorChangeTimer = setTimeout(() => {
          this.editorChangeTimer = null;
          // This panel may be behind a collapsed sidebar or an inactive
          // stacked tab (Outline/Backlinks) while the user keeps typing
          // elsewhere — a keystroke-driven trigger, so this is the highest-
          // frequency refresh source. Recompute nothing nobody can see;
          // record the request and let flushPendingHiddenEditorRefresh run
          // it once the panel is actually shown again.
          if (!this.containerEl.isShown()) {
            this.pendingHiddenEditorRefresh = true;
            return;
          }
          this.scheduleActiveLeafRefresh();
        }, 300);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        this.workbenchNavigationEpoch += 1;
        if (this.workbenchFileChangeTimer !== null) {
          clearTimeout(this.workbenchFileChangeTimer);
          this.workbenchFileChangeTimer = null;
        }
        if (!isPanelContainerShown(this.containerEl)) {
          this.pendingHiddenEditorRefresh = true;
          return;
        }
        this.scheduleActiveLeafRefresh();
      }),
    );
    // Opening, closing, or splitting tabs can reveal a previously hidden panel
    // and changes whether the dock's Workbench handoff is redundant.
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.syncWorkflowDockHandoff();
        this.flushPendingHiddenEditorRefresh();
        this.flushPendingHiddenInkRefresh();
        this.flushPendingExternalHandoff();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        this.handleThemeOrPaletteChange();
      }),
    );
    this.registerEvent(
      (this.app.workspace as Events).on(MOLBIO_PALETTE_CHANGE_EVENT, () => {
        this.handleThemeOrPaletteChange();
      }),
    );
    const workbenchFileChangeListener = (event: Event): void => {
      const detail = (event as CustomEvent<MolecularWorkbenchFileChange>).detail;
      const file = detail?.filePath
        ? this.app.vault.getAbstractFileByPath(detail.filePath)
        : null;
      this.syncWorkflowDockHandoff();
      // Several Workbench tabs can load at once (restore, a background open).
      // Only the tab the user is looking at may redirect this panel; the
      // active-leaf refresh follows the others when they come forward.
      if (detail?.leaf && !isWorkbenchLeafInView(this.app, detail.leaf)) return;
      if (!isPanelContainerShown(this.containerEl)) {
        this.pendingHiddenEditorRefresh = true;
        return;
      }
      const scheduledEpoch = this.workbenchNavigationEpoch;
      if (this.workbenchFileChangeTimer !== null) {
        clearTimeout(this.workbenchFileChangeTimer);
      }
      this.workbenchFileChangeTimer = setTimeout(() => {
        this.workbenchFileChangeTimer = null;
        if (scheduledEpoch !== this.workbenchNavigationEpoch) return;
        if (detail?.leaf && !isWorkbenchLeafInView(this.app, detail.leaf)) return;
        if (!isPanelContainerShown(this.containerEl)) {
          this.pendingHiddenEditorRefresh = true;
          return;
        }
        this.scheduleActiveLeafRefresh(file instanceof TFile ? file : undefined, true);
      }, 100);
    };
    document.addEventListener(MOLBIO_WORKBENCH_FILE_CHANGE_EVENT, workbenchFileChangeListener);
    this.register(() => {
      document.removeEventListener(MOLBIO_WORKBENCH_FILE_CHANGE_EVENT, workbenchFileChangeListener);
    });
    const refreshConnectionsForSource = (file: { path: string }, oldPath?: string): void => {
      const reference = this.currentFile;
      if (!reference || !this.connectionsBody) return;
      if (!isPanelContainerShown(this.containerEl)) {
        this.pendingHiddenEditorRefresh = true;
        return;
      }
      const reviewedSource = readVerificationsList(this.app, reference).msaPaths.some(path => {
        const review = this.app.vault.getAbstractFileByPath(path);
        return review instanceof TFile && readMsaReviewSnapshots(this.app, review).some(snapshot =>
          snapshot.reviewedSources?.some(source => source.path === file.path || source.path === oldPath));
      });
      if (reviewedSource) this.renderConnectionsList(reference);
    };
    // `vault.modify` fires for ANY file change including external edits or
    // programmatic changes via `app.vault.process()` (which is how the
    // "Add feature" command applies its edits). `editor-change` only fires
    // for the in-editor edit path, so we need both — but if an editor-change
    // debounce is already pending, that path will drive the refresh, so we
    // skip the vault.modify branch to avoid firing twice.
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (this.editorChangeTimer !== null) return;
        if (!isPanelContainerShown(this.containerEl)) {
          this.pendingHiddenEditorRefresh = true;
          return;
        }
        if (file instanceof TFile && this.currentFile && file.path === this.currentFile.path) {
          if (this.vaultModifyTimer !== null) {
            clearTimeout(this.vaultModifyTimer);
          }
          this.vaultModifyTimer = setTimeout(() => {
            this.vaultModifyTimer = null;
            if (this.editorChangeTimer !== null) return;
            if (!isPanelContainerShown(this.containerEl)) {
              this.pendingHiddenEditorRefresh = true;
              return;
            }
            if (this.currentFile && file.path === this.currentFile.path) {
              this.scheduleActiveLeafRefresh(file);
            }
          }, 250);
        } else refreshConnectionsForSource(file);
      }),
    );
    this.registerEvent(this.app.vault.on("delete", (file) => refreshConnectionsForSource(file)));
    // The renamed file already has its new path when Obsidian emits this.
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => refreshConnectionsForSource(file, oldPath)));

    // Review verdicts belong to the linked MSA, so refresh after its metadata
    // settles even if a reference-link write failed or the reference is unchanged.
    if (typeof this.app.metadataCache.on === "function") {
      this.registerEvent(this.app.metadataCache.on("changed", (changed) => {
        const reference = this.currentFile;
        if (!reference || !this.connectionsBody) return;
        if (!isPanelContainerShown(this.containerEl)) {
          this.pendingHiddenEditorRefresh = true;
          return;
        }
        const linked = readVerificationsList(this.app, reference).msaPaths.some((raw) => {
          const path = raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
          return path === changed.path || this.app.metadataCache.getFirstLinkpathDest(path, reference.path)?.path === changed.path;
        });
        if (changed.path === reference.path || linked || readBuiltAgainstPaths(this.app, changed).includes(reference.path)) {
          this.renderConnectionsList(reference);
        }
      }));
    }

    // SEQ→MAP base-RANGE handoff. The sequence pane fires a
    // document-level `molbio-selection-handoff` with kind:"range" carrying an
    // ABSOLUTE base range whenever the user drag-selects bases. We paint a
    // transient band on THIS view's map iff the handoff is for the file we are
    // showing. Decoupled from the feature-selection state machine on purpose:
    // it routes straight to the pure-visual `highlightRangeFromExternal`, never
    // through `selectFeatureFromExternal`/`updateActionBar`. Raw addEventListener
    // (the custom event name isn't in Obsidian's registerDomEvent typed map) with
    // `this.register` so the listener is torn down on view close.
    const rangeHandoffListener = (ev: Event): void => {
      const detail = (ev as CustomEvent<SelectionHandoff>).detail;
      if (!detail || !this.currentFile || detail.filePath !== this.currentFile.path) return;
      if (!isPanelContainerShown(this.containerEl)) {
        if (detail.kind === "clear") {
          this.pendingExternalHandoff = { kind: "clear", filePath: detail.filePath };
        } else if (detail.kind === "range" && detail.range) {
          this.pendingExternalHandoff = {
            kind: "range",
            filePath: detail.filePath,
            start: detail.range.start,
            end: detail.range.end,
            strand: detail.range.strand,
            expiresAt: Date.now() + PlasmidView.RANGE_BAND_DISMISS_MS,
          };
        }
        return;
      }
      this.pendingExternalHandoff = null;
      if (detail.kind === "clear") {
        this.clearSelectionFromExternal();
        return;
      }
      if (detail.kind !== "range" || !detail.range) return;
      this.highlightRangeFromExternal(detail.range.start, detail.range.end, detail.range.strand);
    };
    document.addEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, rangeHandoffListener);
    this.register(() => document.removeEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, rangeHandoffListener));

    const digestSelectionListener = (ev: Event): void => {
      const detail = (ev as CustomEvent<DigestSelectedEnzymesChange>).detail;
      if (!detail || !this.currentFile || detail.filePath !== this.currentFile.path) return;
      this.mirrorDigestSelectionOnMap(detail.enzymes, detail.savedEnzymeSetName ?? null);
    };
    document.addEventListener(MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT, digestSelectionListener);
    this.register(() => document.removeEventListener(MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT, digestSelectionListener));

    const digestSavedSetsListener = (ev: Event): void => {
      const detail = (ev as CustomEvent<DigestSavedEnzymeSetsChange>).detail;
      if (!detail) return;
      this.handleSavedRestrictionSetsChanged();
    };
    document.addEventListener(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, digestSavedSetsListener);
    this.register(() => document.removeEventListener(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, digestSavedSetsListener));

    // Keyboard navigation within the panel.
    this.registerDomEvent(this.contentEl, "keydown", (ev: KeyboardEvent) => {
      this.handleKeyDown(ev);
    });

    // Invalidate cached map container rect and measured hover card sizes on scroll or resize.
    this.registerDomEvent(
      window,
      "scroll",
      () => {
        this.mapContainerRect = null;
      },
      { capture: true, passive: true },
    );
    this.registerDomEvent(
      window,
      "resize",
      () => {
        this.mapContainerRect = null;
        this.hoverCardSizeCache?.clear();
        if (this.currentSvg) invalidateRenderedMapCullGeometry(this.currentSvg);
      },
      { passive: true },
    );

    // The window "resize" handler above only invalidates cached rects. A split
    // drag, sidebar resize, or workspace layout change moves the map host
    // without a window resize, and the circular map's screen-space typography
    // is a function of that box — so observe the host itself.
    this.installMapResizeObserver();

    // ── Multi-file drag-drop handler ────────────────────────────────────────
    // Allow users to drop .gb/.gbk, .fa/.fasta files directly onto the panel
    // to import them as new plasmid notes. .ab1/.abi files are acknowledged
    // but deferred (require user-guided import for trace data).
    registerSequenceFileDrop(this, this.contentEl, (files) => void this.handleDroppedFiles(files));

    // Initial paint.
    this.renderWorkflowDock();
    this.updateRestrictModeButtons();
    await this.refreshFromActiveLeaf();
  }

  async onClose(): Promise<void> {
    // Invalidate cachedRead/layout continuations before clearing their DOM
    // targets. Without this, a slow initial refresh can repaint a closed leaf.
    this.refreshGeneration++;
    this.mapRenderGeneration++;
    if (this.editorChangeTimer !== null) {
      clearTimeout(this.editorChangeTimer);
      this.editorChangeTimer = null;
    }
    if (this.vaultModifyTimer !== null) {
      clearTimeout(this.vaultModifyTimer);
      this.vaultModifyTimer = null;
    }
    if (this.workbenchFileChangeTimer !== null) {
      clearTimeout(this.workbenchFileChangeTimer);
      this.workbenchFileChangeTimer = null;
    }
    this.pendingExternalHandoff = null;
    this.pendingHiddenEditorRefresh = false;
    this.pendingHiddenInkRefresh = false;
    if (this.externalRowScrollFrame !== null) {
      this.containerEl.ownerDocument?.defaultView?.cancelAnimationFrame(this.externalRowScrollFrame);
      this.externalRowScrollFrame = null;
    }
    if (this.activeRefreshFrame !== null) {
      cancelAnimationFrame(this.activeRefreshFrame);
      this.activeRefreshFrame = null;
    }
    if (this.zoomAnimationId !== 0) {
      cancelAnimationFrame(this.zoomAnimationId);
      this.zoomAnimationId = 0;
    }
    if (this.panCullRaf !== 0) {
      cancelAnimationFrame(this.panCullRaf);
      this.panCullRaf = 0;
    }
    if (this.zoomRebuildTimer) {
      clearTimeout(this.zoomRebuildTimer);
      this.zoomRebuildTimer = null;
    }
    this.teardownMapResizeObserver();
    this.cancelResizeDrag();
    this.clearResizeHandles();
    this.cancelDrawGesture();
    this.detachSvgLongPress?.();
    this.detachSvgLongPress = null;
    this.drainRestrictRowLongPress();
    this.clearRangeBand();
    if (this.mapHost) disposeRenderedPlasmid(this.mapHost);
    this.featureStackPicker?.close();
    this.featureStackPicker = null;
    this.featureHoverCardOwner?.removeAttribute("aria-describedby");
    this.featureHoverCardOwner = null;
    this.featureHoverCard?.remove();
    this.featureHoverCard = null;
    this.featureHoverCardElements = null;
    this.currentHoverCardContentKey = "";
    this.hoverCardSizeCache?.clear();
    this.featureAccentColorCache?.clear();
    this.mapContainerRect = null;
    this.selectedIds.clear();
    this.featureById.clear();
    this.restrictById.clear();
    this.selectableEls.clear();
    this.restrictEls.clear();
    this.currentSvg = null;
    this.currentLayout = null;
    this.linearMapRenderedWidthPx = 0;
    this.currentFile = null;
    this.linkedContextPath = null;
    this.linkedPlasmidPath = null;
    this.linkedPickerEl?.remove();
    this.linkedPickerEl = null;
    this.workflowDockHandoff = null;
    this.workbenchOwnedCard = null;
    this.forceShowDespiteWorkbenchPath = null;
    this.yieldedToWorkbench = false;
    this.markdownOwnerActive = false;
    this.contentEl.classList.remove("molbio-view--in-workbench");
    this.contentEl.empty();
  }

  /** Import files dropped onto the plasmid panel; see `importDroppedSequenceFiles`. */
  private async handleDroppedFiles(files: ArrayLike<File>): Promise<void> {
    await importDroppedSequenceFiles(this.app, this.contentEl, files, this.parserClient);
  }

  /**
   * Compute a stable fingerprint of a sequence string for cache keying.
   * Length + shared dual hash; matches the format used inside
   * `layout-precompute.ts::sequenceHash` so the two layers' assumptions
   * about "same sequence" stay aligned.
   */
  private sequenceFingerprint(seq: string): string {
    return sharedSequenceFingerprint(seq);
  }

  private savedRestrictionSets(): Array<{ name: string; enzymes: string[] }> {
    return inspectSavedEnzymeSets(this.molbioPlugin()?.settings?.savedEnzymeSets, this.restrictionEnzymeResolver()).sets;
  }

  private customRestrictionDefinitions(): CustomRestrictionEnzymeDefinition[] {
    return sanitizeCustomRestrictionEnzymes(this.molbioPlugin()?.settings?.customRestrictionEnzymes);
  }

  private restrictionEnzymeResolver(): RestrictionEnzymeNameResolver {
    return restrictionEnzymeNameResolver(this.customRestrictionDefinitions());
  }

  private allRestrictionEnzymes(): Enzyme[] {
    return mergeRestrictionEnzymes(ALL_ENZYMES, this.customRestrictionDefinitions());
  }

  private activeRestrictionEnzymes(): Enzyme[] | undefined {
    if (this.useTransientRestrictionSet) {
      const names = new Set(this.transientRestrictionEnzymeNames.map((name) => name.toLowerCase()));
      return this.allRestrictionEnzymes().filter((enzyme) => names.has(enzyme.name.toLowerCase()));
    }
    if (!this.activeRestrictionSetName) return undefined;
    const set = this.savedRestrictionSets().find((entry) => entry.name.toLowerCase() === this.activeRestrictionSetName.toLowerCase());
    if (!set) {
      this.activeRestrictionSetName = "";
      return undefined;
    }
    const names = new Set(set.enzymes.map((name) => name.toLowerCase()));
    return this.allRestrictionEnzymes().filter((enzyme) => names.has(enzyme.name.toLowerCase()));
  }

  private restrictionEnzymeCacheKey(selection: LayoutOptions["restrictionEnzymes"]): string {
    if (selection === undefined) return "common";
    return enzymeSetFingerprint(resolveEnzymeSelection(selection, []));
  }

  /**
   * Measure the circular-map layout size so SVG layout units track CSS pixels
   * rather than downscaling a fixed 640-unit viewBox into a narrow sidebar.
   * Clamping, rounding, and fallback semantics match the workbench via
   * `clampCircularMapLayoutSize`.
   */
  private measureMapLayoutSize(): number {
    const host = this.mapHost;
    if (!host) return PlasmidView.MAP_LAYOUT_FALLBACK_SIZE;
    const width = host.getBoundingClientRect().width || host.clientWidth;
    this.mapHostWidthPx = width;
    return this.mapLayoutSizeForHostWidth(width);
  }

  /**
   * Host width → layout size. The host is height-capped by CSS
   * (`max-height: min(60vh, clamp(360px, 46vh, 640px))`, `overflow: hidden`)
   * and the square SVG carries `max-height: 100%`, so at a wide pane the
   * HEIGHT binds and a width-only size would overstate the box (900px pane
   * at a 900px window: 414px tall → 0.44 px/unit at size 860). Size from the
   * shorter of the two, then hold the ring floor. Not measurable → the
   * nominal 640.
   */
  private mapLayoutSizeForHostWidth(width: number): number {
    if (!Number.isFinite(width) || width <= 0) return PlasmidView.MAP_LAYOUT_FALLBACK_SIZE;
    let edge = width;
    const host = this.mapHost;
    const view = host?.ownerDocument?.defaultView;
    if (host && view && typeof view.getComputedStyle === "function") {
      const maxHeight = parseFloat(view.getComputedStyle(host).maxHeight);
      if (Number.isFinite(maxHeight) && maxHeight > 0) edge = Math.min(edge, maxHeight);
    }
    return clampCircularMapLayoutSize(
      Math.max(edge, PlasmidView.MAP_LAYOUT_MIN_RING_SIZE),
      PlasmidView.MAP_LAYOUT_FALLBACK_SIZE,
    );
  }

  /**
   * The single place the circular map's layout size may change.
   *
   * Callers that only pan take rerenderMap's viewBox fast path and never
   * reach here, so a pan burst cannot churn the size. When the size does
   * change, flag the pending re-layout so the viewport is restated against
   * the new extents once they exist (see reconcileViewportForLayoutSize).
   */
  private resolveMapLayoutSize(): number {
    const next = this.measureMapLayoutSize();
    if (next !== this.mapLayoutSizeUnits) {
      this.mapLayoutSizeUnits = next;
      this.mapLayoutSizeChanged = true;
    }
    this.mapHost?.setAttribute("data-molbio-map-layout-size", String(next));
    this.mapHost?.setAttribute(
      "data-molbio-map-enzyme-labels",
      circularMapEnzymeLabelsFit(this.mapHostWidthPx) ? "shown" : "hidden",
    );
    return next;
  }

  /**
   * Restate the persisted pan after a re-layout at a new unit size.
   *
   * Pan is an offset in viewBox user units from the map center. The ring and
   * every feature anchor scale with the LAYOUT SIZE (extents only grow
   * affinely, by a near-constant label margin), so the point the user parked
   * under the pane center — a feature on the ring — stays there only when the
   * pan is restated by the old→new size ratio, the same rule the workbench
   * full map applies at its renderer boundary (`layoutSize / FULL_MAP_SIZE`).
   * An extents ratio drifts by ~20% of the visible width for a zoomed user.
   * Zoom `scale` is a ratio and is deliberately untouched. The pan is in the
   * units of the painted layout, however many resizes came before this solve.
   */
  private reconcileViewportForLayoutSize(previous: LayoutResult | null): void {
    if (!this.mapLayoutSizeChanged) return;
    this.mapLayoutSizeChanged = false;
    if (!previous) return;
    if (this.viewport.panX === 0 && this.viewport.panY === 0) return;
    const factor = this.mapLayoutSizeUnits / previous.geometry.width;
    if (factor === 1) return;
    this.viewport = {
      scale: this.viewport.scale,
      panX: this.viewport.panX * factor,
      panY: this.viewport.panY * factor,
    };
  }

  private linearMapWidthForHost(hostWidth: number): number {
    const measured = Math.floor(hostWidth > 0 ? hostWidth : 420);
    return Math.max(240, Math.min(900, measured));
  }

  /**
   * Observe the map host so a pane/split/window resize re-lays circular and
   * linear maps to match the current sidebar width without distorting text.
   */
  private installMapResizeObserver(): void {
    if (this.mapResizeObserver || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries.find((candidate) => candidate.target === this.mapHost) ?? entries[0];
      if (!entry) return;
      // A hidden leaf reports a 0-wide box; mapping that to the fallback size
      // would rebuild the map while hidden and again on show. The show sample
      // carries the real width, so skipping keeps hidden tabs covered.
      if (!(entry.contentRect.width > 0)) return;
      if (this.currentSvg) invalidateRenderedMapCullGeometry(this.currentSvg);
      const topology = this.currentLayout?.plasmid.topology;
      if (topology === "linear") {
        // Re-render a mounted linear map once the sidebar width shifts past
        // the hysteresis threshold, avoiding circular layout recomputation.
        this.clearScheduledMapResize();
        if (!(this.linearMapRenderedWidthPx > 0)) return;
        const nextWidth = this.linearMapWidthForHost(entry.contentRect.width);
        if (Math.abs(nextWidth - this.linearMapRenderedWidthPx) <= PlasmidView.LINEAR_MAP_RESIZE_THRESHOLD_PX) {
          return;
        }
        this.mapResizeTimer = setTimeout(() => {
          this.mapResizeTimer = null;
          void this.rerenderLinearMapForResize();
        }, PlasmidView.MAP_RESIZE_SETTLE_MS);
        return;
      }
      if (topology !== "circular") return;
      const nextSize = this.mapLayoutSizeForHostWidth(entry.contentRect.width);
      // A newer sample supersedes every pending target, including a return to
      // the already-rendered size — without cancelling first a stale target
      // can still fire after the pane has settled back.
      this.clearScheduledMapResize();
      // The 480-unit ring floor makes an unchanged size normal across the
      // enzyme-label threshold, so track flips explicitly alongside size delta.
      const enzymeLabelVerdictFlipped =
        circularMapEnzymeLabelsFit(entry.contentRect.width)
        !== circularMapEnzymeLabelsFit(this.mapHostWidthPx);
      // Fractional CSS geometry oscillates by a pixel during flex/grid
      // settling. That is not visually meaningful and must not rebuild the
      // label solver repeatedly.
      if (Math.abs(nextSize - this.mapLayoutSizeUnits) <= 1 && !enzymeLabelVerdictFlipped) return;
      this.mapResizeTimer = setTimeout(() => {
        this.mapResizeTimer = null;
        if (this.currentLayout?.plasmid.topology !== "circular") return;
        void this.rerenderMap(true);
      }, PlasmidView.MAP_RESIZE_SETTLE_MS);
    });
    observer.observe(this.mapHost);
    this.mapResizeObserver = observer;
    // Backstop for unload-without-onClose, matching the long-press teardown.
    this.register(() => this.teardownMapResizeObserver());
  }

  private async rerenderLinearMapForResize(): Promise<void> {
    if (!this.currentLayout || this.currentLayout.plasmid.topology !== "linear") return;
    const liveWidth = this.mapHost.getBoundingClientRect().width || this.mapHost.clientWidth || 0;
    if (!(liveWidth > 0)) return;
    const nextWidth = this.linearMapWidthForHost(liveWidth);
    if (
      this.linearMapRenderedWidthPx > 0
      && Math.abs(nextWidth - this.linearMapRenderedWidthPx) <= PlasmidView.LINEAR_MAP_RESIZE_THRESHOLD_PX
    ) {
      return;
    }
    try {
      const gen = ++this.mapRenderGeneration;
      const layout = this.currentLayout;
      const layoutOpts = await this.precomputeMapLayoutOptionsCached(
        layout.plasmid,
        this.mapLayoutOptions(layout.plasmid),
      );
      if (gen !== this.mapRenderGeneration) return;
      if (!this.currentLayout || this.currentLayout.plasmid.topology !== "linear") return;

      if (this.prevHoveredId) {
        const prevEls = this.selectableEls?.get(this.prevHoveredId);
        if (prevEls) {
          for (const el of prevEls) el.classList.remove("is-hovered");
        }
      }
      this.prevHoveredId = null;
      this.hideFeatureHoverCard();

      const mapDoc = this.mapHost.ownerDocument;
      const mapHadFocus = Boolean(mapDoc?.activeElement && this.mapHost.contains(mapDoc.activeElement));

      this.currentSvg = null;
      this.currentSvg = this.renderTopologyAwareMap(this.currentLayout, layoutOpts);
      this.wireMapClickHandlers();
      this.reattachFeatureListSelectables();
      this.prevSelectedIds = new Set();
      this.updateSelectionClasses();
      this.updateRestrictClasses();
      if (mapHadFocus) this.focusSidePreviewTarget();
    } catch (err) {
      console.error("[molbio] linear map resize rerender failed", err);
    }
  }

  private clearScheduledMapResize(): void {
    if (this.mapResizeTimer === null) return;
    clearTimeout(this.mapResizeTimer);
    this.mapResizeTimer = null;
  }

  private teardownMapResizeObserver(): void {
    this.clearScheduledMapResize();
    this.mapResizeObserver?.disconnect();
    this.mapResizeObserver = null;
  }

  /**
   * The 1x frame of the drawn record, kept at every other scale so a settle never shrinks the map, and the view the
   * first layout at the current zoom was solved for, kept so a pan or a redraw at that zoom moves no name.
   */
  private fitFrame: [unknown[], LayoutResult["extents"], Viewport?] | null = null;

  private fitLayout(plasmid: Plasmid, opts: LayoutOptions): LayoutResult {
    // Solve for the live view, not the one the options were captured with: a Fit or a pan during an await replaces
    // it. A resize first restates the pan in the new layout units.
    this.reconcileViewportForLayoutSize(this.currentLayout);
    const vp = this.viewport;
    const of = [plasmid, opts.width, opts.enzymeLabels, opts.restrictionMode, opts.precomputedRestrictionSites, opts.showSourceFeature,
      this.restrictionEnzymeCacheKey(opts.restrictionEnzymes), opts.showAllEnzymeLabels];
    const held = this.fitFrame, same = held?.[0].every((v, i) => v === of[i]);
    const fit = vp.scale === 1 ? null : same
      ? held![1] : computeLayout(plasmid, { ...opts, viewport: DEFAULT_VIEWPORT }).extents;
    const view = fit && same && held![2]?.scale === vp.scale ? held![2] : vp;
    const layout = computeLayout(plasmid, { ...opts, viewport: view, fitExtents: fit });
    this.fitFrame = [of, fit ?? layout.extents, view];
    return layout;
  }

  private mapLayoutOptions(plasmid?: Plasmid | null): LayoutOptions {
    const restrictionEnzymes = this.activeRestrictionEnzymes();
    // Linear molecules render through renderLinearRestrictionMap, which
    // measures its own width; the circular layout box would only churn the
    // geometry cache for a result the linear path never paints.
    const size = plasmid?.topology === "linear" ? null : this.resolveMapLayoutSize();
    return {
      showSourceFeature: this.molbioPlugin()?.settings?.showSourceFeature === true,
      ...(size === null ? {} : {
        width: size,
        height: size,
        // enzyme label text is sized in layout units and every placed
        // box widens the extents, so a narrow pane pays a large ring-radius
        // tax for names it renders at 5-6px. Below the shared host threshold
        // the layout skips them entirely; cut ticks stay. Linear molecules
        // omit it with width/height — they paint through a different path.
        enzymeLabels: circularMapEnzymeLabelsFit(this.mapHostWidthPx),
      }),
      restrictionMode: this.restrictMode,
      restrictionEnzymes,
      showAllEnzymeLabels: restrictionEnzymes !== undefined ? true : undefined,
      viewport: this.viewport,
    };
  }

  private syncRestrictionSetSelect(): void {
    const select = this.restrictSetSelect;
    if (!select) return;
    const sets = this.savedRestrictionSets();
    if (this.activeRestrictionSetName) {
      const activeSet = sets.find((set) => set.name.toLowerCase() === this.activeRestrictionSetName.toLowerCase());
      this.activeRestrictionSetName = activeSet?.name ?? "";
    }

    const previous = select.value;
    select.empty();
    select.createEl("option", {
      text: "Common enzymes",
      value: "",
    });
    if (this.useTransientRestrictionSet) {
      select.createEl("option", {
        text: `Current digest (${this.transientRestrictionEnzymeNames.length})`,
        value: TRANSIENT_RESTRICTION_SET_VALUE,
      });
    }
    for (const set of sets) {
      select.createEl("option", {
        text: `${set.name} (${set.enzymes.length})`,
        value: set.name,
      });
    }
    select.value = this.useTransientRestrictionSet ? TRANSIENT_RESTRICTION_SET_VALUE : this.activeRestrictionSetName;
    select.disabled = sets.length === 0 && !this.useTransientRestrictionSet;
    const helpText = sets.length === 0
      ? "Save enzyme sets from Digest to show them on the map"
      : "Show a saved digest enzyme set on the map";
    select.removeAttribute("title");
    select.setAttribute("data-full-text", helpText);
    const activeLabel = this.useTransientRestrictionSet
      ? "current digest selection"
      : this.activeRestrictionSetName || "common enzymes";
    if (previous !== select.value || select.getAttribute("aria-label") === "Restriction enzyme set overlay") {
      select.setAttribute("aria-label", `Restriction enzyme set overlay: ${activeLabel}`);
    }
  }

  private setActiveRestrictionSet(name: string): void {
    if (name === TRANSIENT_RESTRICTION_SET_VALUE) {
      if (!this.useTransientRestrictionSet) {
        this.useTransientRestrictionSet = true;
        this.activeRestrictionSetName = "";
        this.restrictGeneration++;
        void this.rerenderMap(true);
      }
      return;
    }
    if (this.activeRestrictionSetName === name && !this.useTransientRestrictionSet) return;
    this.activeRestrictionSetName = name;
    this.useTransientRestrictionSet = false;
    if (!name) this.transientRestrictionEnzymeNames = [];
    if (name && this.restrictMode === "none") {
      this.restrictMode = "all";
    } else if (name) {
      this.restrictMode = "all";
    }
    this.highlightedRestrictId = null;
    this.restrictGeneration++;
    this.updateRestrictModeButtons();
    this.syncRestrictionSetSelect();
    void this.rerenderMap(true);
  }

  private mirrorDigestSelectionOnMap(names: readonly string[], savedEnzymeSetName: string | null = null): void {
    const resolveEnzyme = this.restrictionEnzymeResolver();
    const uniqueNames = [
      ...new Set(
        names
          .map((name) => resolveEnzyme(name)?.name ?? "")
          .filter(Boolean),
      ),
    ].sort((a, b) => a.localeCompare(b));
    if (uniqueNames.length === 0) {
      if (!this.useTransientRestrictionSet && this.transientRestrictionEnzymeNames.length === 0 && !this.activeRestrictionSetName) {
        return;
      }
      this.transientRestrictionEnzymeNames = [];
      this.useTransientRestrictionSet = false;
      this.activeRestrictionSetName = "";
      if (this.restrictMode === "none") this.restrictMode = "all";
      this.highlightedRestrictId = null;
      this.restrictGeneration++;
      this.updateRestrictModeButtons();
      this.syncRestrictionSetSelect();
      void this.rerenderMap(true);
      return;
    }
    const savedSet = savedEnzymeSetName
      ? this.savedRestrictionSets().find((entry) => entry.name === savedEnzymeSetName) ?? null
      : null;
    const nextKey = uniqueNames.join("\0");
    const prevKey = this.transientRestrictionEnzymeNames.join("\0");
    const previousSavedSetName = this.activeRestrictionSetName;
    if (this.useTransientRestrictionSet && nextKey === prevKey && previousSavedSetName === (savedSet?.name ?? "")) return;
    this.transientRestrictionEnzymeNames = uniqueNames;
    this.useTransientRestrictionSet = savedSet === null;
    this.activeRestrictionSetName = savedSet?.name ?? "";
    if (this.restrictMode === "none") this.restrictMode = "all";
    else this.restrictMode = "all";
    this.highlightedRestrictId = null;
    this.restrictGeneration++;
    this.updateRestrictModeButtons();
    this.syncRestrictionSetSelect();
    void this.rerenderMap(true);
  }

  private handleSavedRestrictionSetsChanged(): void {
    const before = this.activeRestrictionSetName;
    this.syncRestrictionSetSelect();
    if (before) {
      this.restrictGeneration++;
      void this.rerenderMap(true);
    }
  }

  /**
   * Memoized wrapper around `precomputeMapLayoutOptions` keyed on the only
   * inputs that affect the resulting `precomputedRestrictionSites` array:
   *
   *   `<sequenceFingerprint>:<topology>:<restrictionMode>:<enzymeSet>`
   *
   * Viewport and the responsive `width`/`height` box are part of `opts` but
   * not part of the cache key — neither affects what gets precomputed
   * (`precomputeMapLayoutOptions` reads only the sequence, topology,
   * restriction mode, and enzyme set; the geometry is spread straight
   * through to `computeLayout`, which keys its own geometry cache on it).
   * A pane resize therefore reuses the restriction scan. On a hit we skip
   * the underlying `await` +
   * spread allocation and synthesize the LayoutOptions synchronously by
   * stamping the cached array onto the current `opts`. On a miss we await,
   * then store, then enforce the bound.
   */
  private async precomputeMapLayoutOptionsCached(
    plasmid: Plasmid,
    opts: LayoutOptions,
  ): Promise<LayoutOptions> {
    // Short-circuit the cases where the function returns `opts` unchanged —
    // no point caching a passthrough.
    if (
      !plasmid.sequence
      || opts.restrictionMode === "none"
      || opts.precomputedRestrictionSites
    ) {
      return opts;
    }
    const sequence = plasmid.sequence;
    const key = `${this.sequenceFingerprint(sequence)}:${plasmid.topology}:${opts.restrictionMode ?? "default"}:${this.restrictionEnzymeCacheKey(opts.restrictionEnzymes)}`;
    const hit = this.precomputeCache.get(key);
    if (hit?.sequence === sequence) {
      return { ...opts, precomputedRestrictionSites: hit.sites };
    }
    const result = await precomputeMapLayoutOptions(plasmid, opts);
    // Only cache when the result actually got populated (it might not have,
    // e.g. an unexpected restrictionMode value falls through to passthrough).
    if (result.precomputedRestrictionSites) {
      this.precomputeCache.set(key, {
        sequence,
        sites: result.precomputedRestrictionSites,
      });
      // Bound the cache — drop oldest on overflow. Map preserves insertion
      // order, so the first key is the least-recently-inserted.
      while (this.precomputeCache.size > PlasmidView.PRECOMPUTE_CACHE_BOUND) {
        const oldest = this.precomputeCache.keys().next().value;
        if (oldest === undefined) break;
        this.precomputeCache.delete(oldest);
      }
    }
    return result;
  }

  private sourceFingerprint(source: string): string {
    return `${source.length}:${djb2Hash(source)}`;
  }

  private renderedSourceKey(file: TFile, source: string): string {
    return `${file.path}:${this.sourceFingerprint(source)}`;
  }

  private hasPendingFeatureSelectionFor(file: TFile): boolean {
    const pending = this.molbioPlugin()?.pendingFeatureSelection;
    return pending?.filePath === file.path;
  }

  private scheduleActiveLeafRefresh(fileOverride?: TFile | null, exactOverride = false): void {
    if (this.activeRefreshFrame !== null) {
      cancelAnimationFrame(this.activeRefreshFrame);
    }
    this.activeRefreshFrame = requestAnimationFrame(() => {
      this.activeRefreshFrame = null;
      const stableFileOverride =
        exactOverride
          ? fileOverride ?? null
          : fileOverride && this.currentFile?.path === fileOverride.path
            ? fileOverride
            : null;
      void this.refreshFromActiveLeaf(stableFileOverride);
    });
  }

  /**
   * Run an editor-change refresh that was skipped while this panel was
   * hidden. `isShown()` is Obsidian's official check for "attached to the
   * DOM and no ancestor is display:none" — exactly the collapsed-sidebar and
   * inactive-stacked-tab cases a plasmid panel can be behind. Safe to call
   * whether or not a refresh is actually pending, and safe to call while
   * still hidden (it's a no-op either way).
   */
  private refreshMapHostInlineInk(): void {
    this.pendingHiddenInkRefresh = false;
    this.featureAccentColorCache?.clear();
    if (!this.mapHost) return;
    this.mapHost
      .querySelectorAll<SVGSVGElement>("svg.molbio-plasmid-svg, svg.molbio-linear-rmap-svg")
      .forEach((svg) => applyInlineMapInk(svg));
  }

  private handleThemeOrPaletteChange(): void {
    invalidateInlineMapInkCache();
    this.featureAccentColorCache?.clear();
    if (!isPanelContainerShown(this.containerEl)) {
      this.pendingHiddenInkRefresh = true;
      return;
    }
    this.refreshMapHostInlineInk();
  }

  private flushPendingHiddenInkRefresh(): void {
    if (!this.pendingHiddenInkRefresh) return;
    if (!isPanelContainerShown(this.containerEl)) return;
    this.refreshMapHostInlineInk();
  }

  private flushPendingExternalHandoff(): void {
    const pending = this.pendingExternalHandoff;
    if (!pending) return;
    if (!isPanelContainerShown(this.containerEl)) return;
    this.pendingExternalHandoff = null;
    if (pending.filePath && this.currentFile?.path !== pending.filePath) return;
    if (pending.kind === "clear") {
      this.clearSelectionFromExternal();
    } else if (pending.kind === "feature") {
      this.selectFeatureFromExternal(pending.target, pending.opts);
    } else if (pending.kind === "range") {
      const remainingMs = pending.expiresAt - Date.now();
      if (remainingMs > 0) {
        this.highlightRangeFromExternal(pending.start, pending.end, pending.strand, { dismissMs: remainingMs });
      }
    }
  }

  private flushPendingHiddenEditorRefresh(): void {
    if (!this.pendingHiddenEditorRefresh) return;
    if (!this.containerEl.isShown()) return;
    this.pendingHiddenEditorRefresh = false;
    if (this.vaultModifyTimer !== null) {
      clearTimeout(this.vaultModifyTimer);
      this.vaultModifyTimer = null;
    }
    if (this.workbenchFileChangeTimer !== null) {
      clearTimeout(this.workbenchFileChangeTimer);
      this.workbenchFileChangeTimer = null;
    }
    if (this.externalRowScrollFrame !== null) {
      this.containerEl.ownerDocument?.defaultView?.cancelAnimationFrame(this.externalRowScrollFrame);
      this.externalRowScrollFrame = null;
    }
    if (this.activeRefreshFrame !== null) {
      cancelAnimationFrame(this.activeRefreshFrame);
      this.activeRefreshFrame = null;
    }
    void this.refreshFromActiveLeaf();
  }

  /**
   * Obsidian calls this when the view's container is resized, which fires on
   * a sidebar collapse/expand even when that transition does not change
   * which leaf is globally "active" (so `active-leaf-change` alone would
   * miss it). Covers the other half of the hidden-panel catch-up alongside
   * the `active-leaf-change` handler registered in onOpen.
   */
  override onResize(): void {
    super.onResize();
    this.mapContainerRect = null;
    this.hoverCardSizeCache?.clear();
    if (this.currentSvg) invalidateRenderedMapCullGeometry(this.currentSvg);
    this.flushPendingHiddenEditorRefresh();
    this.flushPendingHiddenInkRefresh();
    this.flushPendingExternalHandoff();
    this.syncWorkflowDockHandoff();
  }

  /**
   * Find the currently-viewed markdown file, read it, extract the first
   * plasmid block, and paint it into `mapHost`. Updates the title bar, hint
   * text, and feature list.
   *
   * Safe to call repeatedly — this is the single entry point for re-renders.
   *
   * File resolution order:
   *   1. `resolveActivePlasmidFile()` — the Workbench-visible file first,
   *      then the active markdown file.
   *   2. First markdown leaf we can find — fallback for when no file is
   *      active but the user has markdown open somewhere.
   */
  public async refreshFromActiveLeaf(fileOverride?: TFile | null): Promise<void> {
    const gen = ++this.refreshGeneration;
    this.mapRenderGeneration++;
    if (this.zoomRebuildTimer) {
      clearTimeout(this.zoomRebuildTimer);
      this.zoomRebuildTimer = null;
    }
    this.setEmptyStartMode(false);
    this.closeFeatureStackPicker();
    // Force action-bar and legend/restriction rebuilds after any vault refresh —
    // feature data may have changed even if the selection set key is the same.
    this.lastActionBarKey = null;
    this.legendGeneration++;
    this.restrictGeneration++;
    let file = fileOverride ?? this.resolveMarkdownFile();

    if (!file) {
      this.linkedContextPath = null;
      this.linkedPlasmidPath = null;
      this.linkedPickerEl?.remove();
      this.linkedPickerEl = null;
      this.forceShowDespiteWorkbenchPath = null;
      this.lastRenderedSourceKey = null;
      this.currentFile = null;
      this.currentLayout = null;
      this.currentSvg = null;
      this.selectedIds.clear();
      this.prevSelectedIds.clear();
      this.selectableEls.clear();
      this.lastClickedFeatureId = null;
      this.viewport = { ...DEFAULT_VIEWPORT };
      this.lastRenderedScale = DEFAULT_VIEWPORT.scale;
      this.lastViewportScale = DEFAULT_VIEWPORT.scale;
      this.setPanelTitle("Plasmid map");
      this.describeMapHost("MolBio welcome and quick-start actions");
      this.hideHint();
      disposeRenderedPlasmid(this.mapHost);
      this.mapHost.empty();
      this.featureList.empty();
      this.featureListItems = null;
      // Drop row cache so a stale entry can't survive
      // into the next renderFeatureList() call after a tear-down.
      this.featureRowEntries = [];
      this.featureListEmptyRow = null;
      this.syncMapScopedControls();
      this.renderLegend();
      this.restrictBody.empty();
      this.activityBody.empty();
      this.updateActionBar();
      this.syncLinearViewBtn();
      // No plasmid context → keep the inventory chip
      // hidden (no plasmid to register a stock against).
      this.syncInventoryChip(0, false);
      this.renderWorkflowDock();
      this.showWelcomeCard();
      return;
    }

    // Reset viewport when the file changes (new plasmid = new context).
    if (file !== this.currentFile) {
      // A feature jump still on its way belongs to the record being left.
      cancelAnimationFrame(this.zoomAnimationId);
      this.viewport = { ...DEFAULT_VIEWPORT };
      this.lastRenderedScale = DEFAULT_VIEWPORT.scale;
      this.lastViewportScale = DEFAULT_VIEWPORT.scale;
      this.currentSvg = null;
      this.lastRenderedSourceKey = null;
      // The precompute cache is intentionally NOT cleared here: it is keyed
      // on <sequenceFingerprint>:<topology>:<restrictionMode>:<enzymeSet> —
      // every input precomputeMapLayoutOptions consumes — so entries from
      // another file can never collide, and the PRECOMPUTE_CACHE_BOUND LRU
      // cap already bounds growth. Clearing on every switch only defeated
      // reuse when toggling between two notes.
    }

    let source: string;
    try {
      source = await this.app.vault.cachedRead(file);
    } catch (error) {
      if (gen !== this.refreshGeneration) return;
      if (this.forceShowDespiteWorkbenchPath && this.forceShowDespiteWorkbenchPath !== file.path) {
        this.forceShowDespiteWorkbenchPath = null;
      }
      this.lastRenderedSourceKey = null;
      this.currentLayout = null;
      this.currentSvg = null;
      this.selectedIds.clear();
      this.prevSelectedIds.clear();
      this.selectableEls.clear();
      this.lastClickedFeatureId = null;
      this.setPanelTitle(file.basename);
      this.describeMapHost(`Could not read ${file.basename}`);
      this.hideHint();
      this.mapHost.classList.remove("molbio-view-map-host--linear");
      disposeRenderedPlasmid(this.mapHost);
      renderError(
        this.mapHost,
        "Could not read plasmid note",
        error instanceof Error ? error.message : String(error),
      );
      this.featureList.empty();
      this.featureListItems = null;
      this.featureRowEntries = [];
      this.featureListEmptyRow = null;
      this.syncMapScopedControls();
      this.renderLegend();
      this.restrictBody.empty();
      this.activityBody.empty();
      this.updateActionBar();
      this.syncLinearViewBtn();
      this.syncInventoryChip(0, false);
      this.renderWorkflowDock();
      return;
    }
    if (gen !== this.refreshGeneration) return; // superseded by a newer refresh
    let setupLinked: Array<{ file: TFile; source: string }> = [];
    if (!extractFirstPlasmidBlock(source)) {
      const contextFile = file;
      const linked = await this.linkedPlasmidsInNote(contextFile, source);
      if (gen !== this.refreshGeneration) return;
      if (this.linkedContextPath !== contextFile.path) {
        this.linkedContextPath = contextFile.path;
        this.linkedPlasmidPath = null;
      }
      // a note that says it is a plasmid shows its own Add sequence card
      // first; a linked map shows when the person picks it from that card.
      const explicit = linked.find((candidate) => candidate.file.path === this.linkedPlasmidPath);
      const ownFirst = !explicit && plasmidNoteNeedsSequence(source);
      if (ownFirst) setupLinked = linked;
      const selected = ownFirst ? undefined : explicit ?? linked[0];
      this.showLinkedPlasmidPicker(contextFile, ownFirst ? [] : linked);
      if (selected) {
        this.linkedPlasmidPath = selected.file.path;
        file = selected.file;
        source = selected.source;
      }
    } else {
      this.linkedContextPath = null;
      this.linkedPlasmidPath = null;
      this.linkedPickerEl?.remove();
      this.linkedPickerEl = null;
    }
    this.currentFile = file;
    if (this.forceShowDespiteWorkbenchPath && this.forceShowDespiteWorkbenchPath !== file.path) {
      this.forceShowDespiteWorkbenchPath = null;
    }
    if (this.connectionsSource?.path !== file.path || this.connectionsSource.source !== source) {
      this.connectionsSource = { path: file.path, source };
    }
    const sourceKey = this.renderedSourceKey(file, source);
    if (
      sourceKey === this.lastRenderedSourceKey &&
      this.currentLayout !== null &&
      this.currentSvg !== null &&
      this.currentSvg.isConnected
    ) {
      if (this.hasPendingFeatureSelectionFor(file)) {
        this.applyPendingFeatureSelection();
      }
      this.syncWorkflowDockHandoff();
      return;
    }
    const block = extractFirstPlasmidBlock(source);

    if (block == null) {
      this.lastRenderedSourceKey = null;
      this.currentLayout = null;
      this.currentSvg = null;
      this.selectedIds.clear();
      this.prevSelectedIds.clear();
      this.selectableEls.clear();
      this.lastClickedFeatureId = null;
      const standing = savedReviewStanding(readMolBioFrontmatterFromSource(source).verification, null);
      this.setPanelTitle(standing ? `${file.basename} · ${savedReviewStandingLabel(standing)}` : file.basename);
      this.describeMapHost(`Start with a sequence options for ${file.basename}`);
      this.hideHint();
      disposeRenderedPlasmid(this.mapHost);
      this.mapHost.empty();
      this.mapHost.classList.remove("molbio-view-map-host--linear");
      if (plasmidNoteNeedsSequence(source)) this.showAddSequenceCard(file, setupLinked);
      else this.showNoPlasmidCard(file.basename);
      this.featureList.empty();
      this.featureListItems = null;
      // Drop row cache so a stale entry can't survive
      // into the next renderFeatureList() call after a tear-down.
      this.featureRowEntries = [];
      this.featureListEmptyRow = null;
      this.syncMapScopedControls();
      this.renderLegend();
      this.restrictBody.empty();
      this.activityBody.empty();
      this.updateActionBar();
      this.syncLinearViewBtn();
      // No plasmid block in the active note → hide.
      this.syncInventoryChip(0, false);
      // even without a plasmid block, surface the connections rail
      // so the user can navigate the graph context of this construct.
      this.renderConnectionsList(file);
      this.renderWorkflowDock();
      return;
    }

    // Shared with the inline `plasmid` code-block processor and
    // MolecularWorkbenchView's open-path parse of the same note (see
    // parse-memo.ts) so opening a note doesn't parse the same YAML block up
    // to three times.
    const parsed = parsePlasmidBlockShared(block);
    if (!parsed.ok) {
      this.lastRenderedSourceKey = null;
      this.currentLayout = null;
      this.currentSvg = null;
      this.selectedIds.clear();
      this.prevSelectedIds.clear();
      this.selectableEls.clear();
      this.lastClickedFeatureId = null;
      this.setPanelTitle(file.basename);
      this.describeMapHost(`Plasmid parse error for ${file.basename}`);
      this.hideHint();
      this.mapHost.classList.remove("molbio-view-map-host--linear");
      // Parse error → no usable plasmid context, hide.
      this.syncInventoryChip(0, false);
      const body = parsed.errors
        .map((e) => (e.line != null ? `line ${e.line}: ${e.message}` : e.message))
        .join("\n");
      disposeRenderedPlasmid(this.mapHost);
      renderError(this.mapHost, "Plasmid block — parse error", body);
      this.featureList.empty();
      this.featureListItems = null;
      // Drop row cache so a stale entry can't survive
      // into the next renderFeatureList() call after a tear-down.
      this.featureRowEntries = [];
      this.featureListEmptyRow = null;
      this.syncMapScopedControls();
      this.renderLegend();
      this.restrictBody.empty();
      this.updateActionBar();
      this.syncLinearViewBtn();
      this.renderWorkflowDock();
      return;
    }

    // ── Loading overlay ─────────────────────────────────────────────────────
    // Large plasmids (>50kb) hit a 200ms–2s blocking window across the
    // restriction WASM scan, layout compute, and SVG paint. Without an
    // overlay the user sees a frozen panel with zero feedback. We show the
    // canonical molbio spinner immediately (debounceMs: 0), yield one
    // animation frame so the browser actually paints the overlay before the
    // heavy synchronous work starts, then run the existing pipeline inside
    // a nested try/finally so the overlay is always torn down — including
    // when render throws or the refresh generation is superseded.
    const LARGE_SEQUENCE_BP = 50_000;
    const isLargeSequence = (parsed.plasmid.length ?? 0) > LARGE_SEQUENCE_BP;
    let loadingOverlay: LoadingController | null = null;
    if (isLargeSequence) {
      loadingOverlay = showLoadingOverlay(this.mapHost, {
        text: "Rendering plasmid…",
        debounceMs: 0,
      });
      // Yield one frame so the spinner paints before the heavy work blocks
      // the main thread. Without this the overlay DOM and the heavy work
      // run in the same task and the browser skips the intermediate paint.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      // The view may have been superseded by another refresh (file change,
      // close) while we yielded — drop the stale overlay and bail.
      if (gen !== this.refreshGeneration) {
        loadingOverlay.hide();
        return;
      }
    }

    try {
      // Save current selection before re-render so we can restore it if the
      // features still exist after the refresh (e.g. editor-change events).
      const prevSelectedIds = new Set(this.selectedIds);
      const layoutOpts = await this.precomputeMapLayoutOptionsCached(parsed.plasmid, this.mapLayoutOptions(parsed.plasmid));
      if (gen !== this.refreshGeneration) return;
      const layout = this.fitLayout(parsed.plasmid, layoutOpts);
      const frontmatter = readMolBioFrontmatterFromSource(source);
      this.currentLayout = layout;
      const standing = savedReviewStanding(frontmatter.verification, parsed.plasmid);
      const verifyText = frontmatter.verification
        ? ` · ${standing ? savedReviewStandingLabel(standing) : verificationLabel(frontmatter.verification)}` : "";
      this.setPanelTitle(parsed.plasmid.name + verifyText);
      this.describeMapHost(
        parsed.plasmid.topology === "linear"
          ? `Interactive linear map for ${parsed.plasmid.name}`
          : `Interactive circular map for ${parsed.plasmid.name}`,
      );
      this.hideHint();
      // a full re-render replaces the SVG (CRUD edit, restriction-mode
      // toggle, zoom). Drop any transient band so it cannot dangle on the
      // about-to-be-destroyed SVG; a fresh drag re-paints it on the new map.
      // (Pan-only updates take the updateViewBox fast path and never reach here,
      //  so the band correctly pans with the map.)
      this.clearRangeBand();
      this.currentSvg = null;
      this.currentSvg = this.renderTopologyAwareMap(layout, layoutOpts);
      this.lastRenderedScale = this.viewport.scale;
      this.lastViewportScale = this.viewport.scale;
      this.pendingHiddenInkRefresh = false;
      this.syncMapScopedControls();
      this.wireMapClickHandlers();
      this.renderFeatureList(layout);
      this.renderLegend();
      this.renderRestrictionList(layout);
      this.renderStocksList(file);
      this.renderConnectionsList(file);
      this.renderActivityList(file);
      // Restore selection — keep IDs that still exist in the new layout.
      // `wireMapClickHandlers()` (called above) populated `featureById` from
      // the freshly-computed layout, so we can use the map directly instead
      // of doing O(n) DOM querySelectors with CSS.escape — same answer, no
      // attribute selector scan + reflow.
      this.selectedIds.clear();
      for (const id of prevSelectedIds) {
        if (this.featureById.has(id)) this.selectedIds.add(id);
      }
      // If the lastClickedFeatureId was removed, clear it too.
      if (this.lastClickedFeatureId && !this.selectedIds.has(this.lastClickedFeatureId)) {
        this.lastClickedFeatureId = this.selectedIds.size > 0 ? [...this.selectedIds][this.selectedIds.size - 1] : null;
      }
      this.highlightedRestrictId = null;
      this.prevSelectedIds = new Set();
      this.updateSelectionClasses();
      this.updateActionBar();
      this.syncLinearViewBtn();
      this.renderWorkflowDock();
      // Apply a pending feature selection from FeatureSearchModal, if any.
      this.applyPendingFeatureSelection();
      this.lastRenderedSourceKey = sourceKey;
    } catch (err) {
      this.lastRenderedSourceKey = null;
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      this.setPanelTitle(file.basename);
      this.describeMapHost(`Plasmid render error for ${file.basename}`);
      this.hideHint();
      this.mapHost.classList.remove("molbio-view-map-host--linear");
      disposeRenderedPlasmid(this.mapHost);
      renderError(this.mapHost, "Plasmid block — render error", msg);
      this.featureList.empty();
      this.featureListItems = null;
      // Drop row cache so a stale entry can't survive
      // into the next renderFeatureList() call after a tear-down.
      this.featureRowEntries = [];
      this.featureListEmptyRow = null;
      this.restrictBody.empty();
      this.currentLayout = null;
      this.currentSvg = null;
      this.syncMapScopedControls();
      this.updateActionBar();
      this.syncLinearViewBtn();
      this.renderWorkflowDock();
    } finally {
      // Always dismiss the large-sequence overlay. Covers the
      // happy path, render exceptions, and the early-return inside the try
      // when the refresh generation is superseded mid-pipeline.
      if (loadingOverlay) loadingOverlay.hide();
    }
  }

  /**
   * Render circular molecules with the circular SVG renderer and linear
   * molecules with the shared linear restriction-map renderer.
   */
  private renderTopologyAwareMap(
    layout: LayoutResult,
    layoutOpts: LayoutOptions,
  ): SVGSVGElement | null {
    const { plasmid } = layout;
    const isLinear = plasmid.topology === "linear";
    this.mapHost.classList.toggle("molbio-view-map-host--linear", isLinear);
    if (isLinear) {
      this.mapHost.dataset.molbioWheelZoomActive = "false";
    }

    if (!isLinear) {
      this.linearMapRenderedWidthPx = 0;
      return renderPlasmid(this.mapHost, layout, {
        viewport: this.viewport,
        labelViewport: this.fitFrame?.[2],
        onViewportChange: (next) => {
          this.viewport = next;
          void this.rerenderMap();
        },
        selectedFeatureId: null,
        highlightedRestrictId: this.highlightedRestrictId,
        showHeatmap: this.showHeatmap,
      });
    }

    const enzymes = resolveEnzymeSelection(layoutOpts.restrictionEnzymes);
    const scannedSites =
      layoutOpts.restrictionMode === "none" || !plasmid.sequence
        ? []
        : layoutOpts.precomputedRestrictionSites
          ?? findRestrictionSites(plasmid.sequence, enzymes, "linear");
    const sites = layoutOpts.restrictionMode === "unique"
      ? uniqueCutters([...scannedSites])
      : [...scannedSites];
    const measuredWidth = Math.floor(this.mapHost.getBoundingClientRect().width || this.mapHost.clientWidth || 420);
    const width = this.linearMapWidthForHost(measuredWidth);
    this.linearMapRenderedWidthPx = width;

    disposeRenderedPlasmid(this.mapHost);
    renderLinearRestrictionMap(this.mapHost, {
      plasmid,
      enzymes,
      sites,
      width,
      featureIdForIndex: (_feature, index) =>
        layout.features.find((rendered) => rendered.yamlIndex === index)?.id
        ?? `feature-${index}`,
      onFeatureClick: (_feature, featureId) => {
        if (!featureId) return;
        this.toggleSelection(featureId, { additive: false, range: false }, "map");
      },
      onTickClick: (_site, target) => {
        if (!this.currentFile) return;
        this.toggleRestrictHighlight(target.restrictId);
        dispatchSelectionHandoff({
          kind: "restriction",
          source: "map",
          filePath: this.currentFile.path,
          enzyme: target.enzymeName,
          restrictId: target.restrictId,
        });
      },
    });
    const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-linear-rmap-svg");
    return svg;
  }

  /**
   * Register the single view-close teardown that releases whichever touch
   * long-press handlers are still attached (current SVG handler + any live
   * restriction rows). Runs at most once per view lifetime; the closure
   * captures only `this`, so it retains no per-render DOM. Eager per-render
   * detaches (top of wireMapClickHandlers / renderRestrictionList) do the
   * steady-state work — this is the backstop for unload-without-onClose.
   */
  private ensureLongPressTeardownRegistered(): void {
    if (this.longPressTeardownRegistered) return;
    this.longPressTeardownRegistered = true;
    this.register(() => {
      this.detachSvgLongPress?.();
      this.detachSvgLongPress = null;
      this.drainRestrictRowLongPress();
    });
  }

  /** Run + drop all pending restriction-row long-press detaches. Same
   *  drain-loop shape as clearResizeHandles (no per-row retention after). */
  private drainRestrictRowLongPress(): void {
    let cleanup: (() => void) | undefined;
    while ((cleanup = this.restrictRowLongPressCleanups.pop()) !== undefined) {
      cleanup();
    }
  }

  /**
   * Populate the panel's shared feature/restriction selection indexes for a
   * linear map. The linear renderer owns click/keyboard callbacks; this bridge
   * keeps list↔map hover, selected classes, and restriction highlighting in
   * sync without applying circular angle or pan/zoom math.
   */
  private wireLinearMapClickHandlers(): void {
    this.selectableEls.clear();
    this.featureById.clear();
    this.restrictById.clear();
    this.restrictEls.clear();
    this.prevHoveredRestrictId = null;
    this.prevHighlightedRestrictId = null;

    const layout = this.currentLayout;
    if (!layout) return;
    for (const feature of layout.features) {
      this.featureById.set(feature.id, feature);
    }
    for (const site of layout.restrictionSites) {
      this.restrictById.set(site.id, site);
    }

    this.mapHost
      .querySelectorAll<SVGElement>(".molbio-linear-rmap-feature[data-feature-id]")
      .forEach((glyph) => {
        const id = glyph.getAttribute("data-feature-id");
        if (!id) return;
        const existing = this.selectableEls.get(id) ?? [];
        existing.push(glyph);
        this.selectableEls.set(id, existing);
        glyph.addEventListener("pointerenter", () => this.setHover(id));
        glyph.addEventListener("pointerleave", () => this.setHover(null));
        glyph.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const feature = this.featureById.get(id);
          if (feature) this.openFeatureContextMenu(feature, event);
        });
      });

    this.mapHost
      .querySelectorAll<SVGElement>(".molbio-linear-rmap-svg [data-restrict-id]")
      .forEach((element) => {
        const id = element.getAttribute("data-restrict-id");
        if (!id) return;
        const existing = this.restrictEls.get(id) ?? [];
        existing.push(element);
        this.restrictEls.set(id, existing);
      });
  }

  /**
   * After render.ts paints the SVG into `mapHost`, attach click + hover
   * handlers to each feature path so interacting with a feature selects or
   * highlights it. Hover is bidirectional with the feature list.
   */
  private wireMapClickHandlers(): void {
    // Detach the previous SVG's touch long-press BEFORE anything else: every
    // full re-render replaces the SVG, and the old detach (registered or
    // stored) is the only thing releasing its 4 listeners. Placed before the
    // linear early-return so circular→linear switches detach too.
    this.detachSvgLongPress?.();
    this.detachSvgLongPress = null;
    if (this.currentLayout?.plasmid.topology === "linear") {
      this.wireLinearMapClickHandlers();
      return;
    }
    // Rebuild the selectable-element map for SVG elements. The feature-list
    // rows are added by renderFeatureList. Clearing here (not in renderFeatureList)
    // keeps a single clear point per full render cycle.
    this.selectableEls.clear();
    this.featureById.clear();
    this.restrictById.clear();
    this.restrictEls.clear();
    this.prevHoveredRestrictId = null;
    this.prevHighlightedRestrictId = null;
    if (this.currentLayout) {
      for (const feature of this.currentLayout.features) {
        this.featureById.set(feature.id, feature);
      }
      for (const site of this.currentLayout.restrictionSites) {
        this.restrictById.set(site.id, site);
      }
    }
    const mapContainer = this.mapHost.querySelector<HTMLElement>(
      ".molbio-plasmid-container",
    );
    this.mapContainerRect = null;
    this.featureAccentColorCache?.clear();
    this.hoverCardSizeCache?.clear();
    const getMapContainerRect = (): DOMRect | null => {
      if (!mapContainer) return null;
      this.mapContainerRect ??= mapContainer.getBoundingClientRect();
      return this.mapContainerRect;
    };

    const paths = this.mapHost.querySelectorAll<SVGPathElement>(
      "path.molbio-feature[data-feature-id]",
    );
    paths.forEach((path) => {
      const id = path.getAttribute("data-feature-id");
      if (id) {
        const existing = this.selectableEls.get(id) ?? [];
        existing.push(path);
        this.selectableEls.set(id, existing);
      }
    });

    // Click + hover handlers for restriction site ticks on the map.
    const registerRestrictElement = (el: Element): void => {
      const ids = [
        el.getAttribute("data-restrict-id") ?? el.getAttribute("data-restrict-decoration-id"),
        ...(el.getAttribute("data-restrict-member-ids") ?? "").split(/\s+/),
      ].filter((id): id is string => Boolean(id));
      for (const rid of new Set(ids)) {
        const existing = this.restrictEls.get(rid) ?? [];
        existing.push(el);
        this.restrictEls.set(rid, existing);
      }
    };
    const restrictPaths = this.mapHost.querySelectorAll<SVGPathElement>(
      "path.molbio-restrict-site[data-restrict-id], path.molbio-restrict-cut-span[data-restrict-decoration-id], path.molbio-restrict-bottom-cut[data-restrict-decoration-id], path.molbio-enzyme-label-leader[data-restrict-id]",
    );
    restrictPaths.forEach((rpath) => {
      registerRestrictElement(rpath);
    });

    // Enzyme label text elements — mirror hover from labels to restrict paths.
    const enzymeLabels = this.mapHost.querySelectorAll<SVGTextElement>(
      "text.molbio-enzyme-label[data-restrict-id]",
    );
    enzymeLabels.forEach((label) => {
      registerRestrictElement(label);
    });

    // Feature label text elements — add to selectable map for selection styling.
    this.mapHost.querySelectorAll<SVGTextElement>(
      "text.molbio-label[data-feature-id]",
    ).forEach((label) => {
      const id = label.getAttribute("data-feature-id");
      if (id) {
        const existing = this.selectableEls.get(id) ?? [];
        existing.push(label);
        this.selectableEls.set(id, existing);
      }
    });

    const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
    if (svg) {
      const closestFeatureEl = (target: EventTarget | null): Element | null =>
        target instanceof Element ? target.closest("[data-feature-id]") : null;
      const closestRestrictEl = (target: EventTarget | null): Element | null =>
        target instanceof Element ? target.closest("[data-restrict-id]") : null;

      svg.addEventListener("click", (ev) => {
        const featureEl = closestFeatureEl(ev.target);
        if (featureEl) {
          ev.stopPropagation();
          if (this.drawMode || this.resizeDragging) return;
          const id = featureEl.getAttribute("data-feature-id");
          if (!id) return;
          const primary = this.featureById.get(id);
          if (primary && !(ev.metaKey || ev.ctrlKey || ev.shiftKey)) {
            const bp = this.clientToSvgBp(svg, ev);
            // Build the sorted member list once and reuse it for both stack lookups below.
            const members = this.allFeatureStackMembers();
            const len = this.currentLayout?.plasmid.length ?? 0;
            let stack = featureStackAtPosition(members, bp, len);
            if (stack.length <= 1 || !stack.some((member) => member.id === id)) {
              stack = featureStackForFeature(members, primary.id, len);
            }
            if (stack.length > 1) {
              this.openFeatureStackPickerForMap(stack, { x: ev.clientX, y: ev.clientY }, id);
              return;
            }
          }
          this.toggleSelection(id, {
            additive: ev.metaKey || ev.ctrlKey,
            range: ev.shiftKey,
          }, "map");
          return;
        }

        const restrictEl = closestRestrictEl(ev.target);
        if (restrictEl) {
          ev.stopPropagation();
          const id = restrictEl.getAttribute("data-restrict-id");
          if (!id || !this.currentFile || !this.currentLayout) return;
          const site = this.restrictById.get(id);
          if (!site) return;
          this.toggleRestrictHighlight(id);
          dispatchSelectionHandoff({
            kind: "restriction",
            source: "map",
            filePath: this.currentFile.path,
            enzyme: site.enzyme,
            restrictId: id,
          });
          return;
        }

        if (ev.target === svg) {
          this.clearUserSelection();
        }
      });

      svg.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const featureEl = closestFeatureEl(ev.target);
        if (featureEl) {
          const id = featureEl.getAttribute("data-feature-id");
          if (!id || !this.currentLayout) return;
          const feature = this.featureById.get(id);
          if (!feature) return;
          this.openFeatureContextMenu(feature, ev);
          return;
        }
        // Background click (no feature arc under cursor): minimal menu.
        this.openMapBackgroundContextMenu(ev);
      });

      // Pair the right-click `contextmenu` handler with a
      // touch-only long-press so iPad/Android users can reach the same
      // feature menu via a fingertip long-hold. The helper filters by
      // `pointerType === "touch"` so desktop right-click stays unchanged.
      this.detachSvgLongPress = attachLongPressHandler(svg as unknown as HTMLElement, (ev) => {
        const featureEl = closestFeatureEl(ev.target);
        if (!featureEl) return;
        const id = featureEl.getAttribute("data-feature-id");
        if (!id || !this.currentLayout) return;
        const feature = this.featureById.get(id);
        if (!feature) return;
        this.openFeatureContextMenu(feature, ev);
      });
      this.ensureLongPressTeardownRegistered();

      svg.addEventListener("mouseover", (ev) => {
        const featureEl = closestFeatureEl(ev.target);
        if (featureEl) {
          const id = featureEl.getAttribute("data-feature-id");
          if (id != null) this.setHover(id);
          const feature = id ? this.featureById.get(id) : undefined;
          if (feature && id) {
            // Re-measure once per hover entry: a layout shift above the map
            // (no scroll, no resize) would otherwise leave the card offset.
            // Per-frame repositioning still reuses this rect.
            this.mapContainerRect = null;
            const rect = getMapContainerRect();
            if (rect) {
              const themeSig = document.body?.className ?? "";
              let accentColor: string | undefined = feature.colorOverride;
              if (!accentColor) {
                this.featureAccentColorCache ??= new Map();
                const cached = this.featureAccentColorCache.get(id);
                if (cached && cached.themeSig === themeSig) {
                  accentColor = cached.color;
                } else {
                  const style = getComputedStyle(featureEl);
                  accentColor =
                    style.getPropertyValue(feature.colorVar).trim() ||
                    getComputedStyle(document.documentElement)
                      .getPropertyValue(feature.colorVar)
                      .trim();
                  this.featureAccentColorCache.set(id, { themeSig, color: accentColor });
                }
              }
              this.showFeatureHoverCard(
                feature,
                ev.clientX - rect.left,
                ev.clientY - rect.top,
                accentColor,
                featureEl,
              );
            }
          }
        }

        const restrictEl = closestRestrictEl(ev.target);
        const rid = restrictEl?.getAttribute("data-restrict-id");
        if (rid != null) this.setHoverRestrict(rid);
      });

      svg.addEventListener("mouseout", (ev) => {
        const nextFeatureId = closestFeatureEl(ev.relatedTarget)?.getAttribute("data-feature-id") ?? null;
        const featureId = closestFeatureEl(ev.target)?.getAttribute("data-feature-id") ?? null;
        if (featureId && featureId !== nextFeatureId) {
          this.setHover(null);
          this.hideFeatureHoverCard();
        }
        const nextRestrictId = closestRestrictEl(ev.relatedTarget)?.getAttribute("data-restrict-id") ?? null;
        const restrictId = closestRestrictEl(ev.target)?.getAttribute("data-restrict-id") ?? null;
        if (restrictId && restrictId !== nextRestrictId) {
          this.setHoverRestrict(null);
        }
      });

      // rAF-debounce the SVG pointermove handler. Native
      // mousemove fires several hundred times per second on fast pointers;
      // re-anchoring the hover card off every raw event saturates the main
      // thread when the cursor sweeps across a busy map. Coalescing into a
      // single per-frame callback caps the work at the display refresh rate
      // (~60-120 Hz) and preserves visual smoothness — only the most recent
      // pointer position matters, since each call simply repositions the card.
      let pmRafPending = false;
      let lastPmEvent: PointerEvent | null = null;
      svg.addEventListener("pointermove", (ev) => {
        lastPmEvent = ev;
        if (pmRafPending) return;
        pmRafPending = true;
        requestAnimationFrame(() => {
          pmRafPending = false;
          const e = lastPmEvent;
          lastPmEvent = null;
          if (!e) return;
          if (!closestFeatureEl(e.target)) return;
          const rect = getMapContainerRect();
          if (!rect) return;
          this.repositionFeatureHoverCard(e.clientX - rect.left, e.clientY - rect.top);
        });
      });

      // ── Draw mode handlers ─────────────────────────────────────────────────
      // Use pointer events instead of mouse events so iPad Safari
      // (which doesn't reliably dispatch `mousedown` for touch) gets the same
      // draw-mode workflow as desktop. PointerEvent covers mouse, pen, and
      // touch in a single API.
      svg.addEventListener("pointerdown", (ev) => {
        if (!this.drawMode || !this.currentLayout) return;
        if (!ev.isPrimary || ev.button !== 0 || this.drawPointerId !== null) return;
        // Only start drawing on the background, not on feature arcs or sites
        const target = ev.target as Element;
        if (target.closest(".molbio-feature") || target.closest(".molbio-restrict-site")) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.drawStartBp = this.clientToSvgBp(svg, ev);
        this.drawCurrentBp = this.drawStartBp;
        this.drawPointerId = ev.pointerId;
        this.drawPointerCaptureTarget = svg;
        try {
          svg.setPointerCapture?.(ev.pointerId);
        } catch {
          // Document listeners provide the fallback.
        }
      });

      svg.addEventListener("lostpointercapture", (ev) => {
        if (this.drawPointerId !== ev.pointerId) return;
        this.cancelDrawGesture();
      });

      // Draw-mode document listeners are registered once (not per re-render)
      // to avoid accumulating duplicate handlers on every pan/zoom.
      if (!this.drawListenersAttached) {
        this.drawListenersAttached = true;

        const onDrawMove = (ev: PointerEvent) => {
          if (
            !this.drawMode ||
            this.drawStartBp == null ||
            !this.currentLayout ||
            this.drawPointerId !== ev.pointerId
          ) return;
          this.pendingDrawMove = ev;
          if (this.drawMoveRaf) return;
          this.drawMoveRaf = requestAnimationFrame(() => {
            this.drawMoveRaf = 0;
            const latest = this.pendingDrawMove;
            this.pendingDrawMove = null;
            if (
              !latest ||
              !this.drawMode ||
              this.drawStartBp == null ||
              !this.currentLayout ||
              this.drawPointerId !== latest.pointerId
            ) return;
            const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
            if (!svg) return;
            this.drawCurrentBp = this.clientToSvgBp(svg, latest);
            this.renderGhostArc(svg);
          });
        };

        const onDrawUp = (ev: PointerEvent) => {
          if (this.drawPointerId !== ev.pointerId) return;
          if (this.drawMoveRaf) {
            cancelAnimationFrame(this.drawMoveRaf);
            this.drawMoveRaf = 0;
          }
          this.pendingDrawMove = null;
          const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
          if (svg && this.drawStartBp != null) {
            this.drawCurrentBp = this.clientToSvgBp(svg, ev);
          }
          const layout = this.currentLayout;
          const len = layout?.plasmid.length ?? 0;
          const s = this.drawStartBp;
          const e = this.drawCurrentBp;
          this.cancelDrawGesture();
          if (s == null || e == null) return;
          if (!len) return;
          const { startBp, endBp } = resolveCircularDrawSpan(s, e, len);
          if (startBp === endBp) return;
          this.openDrawFeatureModal(startBp, endBp);
        };

        const onDrawCancel = (ev: PointerEvent) => {
          if (this.drawPointerId !== ev.pointerId) return;
          this.cancelDrawGesture();
        };

        document.addEventListener("pointermove", onDrawMove);
        document.addEventListener("pointerup", onDrawUp);
        document.addEventListener("pointercancel", onDrawCancel);
        this.register(() => {
          this.cancelDrawGesture();
          document.removeEventListener("pointermove", onDrawMove);
          document.removeEventListener("pointerup", onDrawUp);
          document.removeEventListener("pointercancel", onDrawCancel);
        });
      }
    }
  }

  /**
   * Re-render only the map (not the feature list, restriction list, etc.)
   * after a viewport change. Preserves the current selection state.
   *
   * Fast path (pan-only): when the scale hasn't changed since the last full
   * render, we skip computeLayout() + renderPlasmid() entirely and just update
   * the SVG viewBox attribute. This cuts ~100-200 DOM operations per pan frame
   * down to a single setAttribute call.
   *
   * Full path (scale changed): recompute the layout so tick density, label
   * culling thresholds, enzyme label visibility, and ring count adapt to the
   * new zoom level, then rebuild the SVG DOM.
   *
   * `forceFull` 2 marks a redraw started again because a refresh drew first:
   * it lists the cutters again for the layout it draws.
   */
  private async rerenderMap(forceFull: boolean | 2 = false): Promise<void> {
    if (!this.currentLayout) return;
    // Cancel any in-progress resize drag before re-rendering — external file
    // changes (e.g. vault.modify events) would otherwise leave stale state.
    if (this.resizeDragging) {
      this.cancelResizeDrag();
    }
    if (this.drawPointerId !== null) {
      this.cancelDrawGesture();
    }

    // ViewBox fast path: update viewBox synchronously during pan/zoom, defer pan
    // collision culling by one frame, and debounce full zoom rebuilds (~140 ms).
    // `forceFull` bypasses this path when non-viewport state changes.
    if (forceFull && this.zoomRebuildTimer) {
      clearTimeout(this.zoomRebuildTimer);
      this.zoomRebuildTimer = null;
    }
    // A zoom is not a pan: whichever path draws the next frame replaces a view held for the names, even when the
    // zoom comes back to its scale.
    const scaleChangedSinceLastFrame = this.viewport.scale !== (this.lastViewportScale ?? this.lastRenderedScale);
    if (scaleChangedSinceLastFrame && this.fitFrame) this.fitFrame[2] = undefined;
    if (
      this.currentLayout.plasmid.topology === "circular" &&
      !forceFull &&
      this.currentSvg !== null
    ) {
      const applied = updateViewBox(
        this.currentSvg,
        this.currentLayout.extents,
        this.viewport,
      );
      if (applied) {
        this.lastViewportScale = this.viewport.scale;

        const container = this.currentSvg.closest<HTMLElement>(".molbio-plasmid-container");
        if (container && typeof requestAnimationFrame === "function") {
          const svg = this.currentSvg;
          this.panCullRaf ??= 0;
          if (this.panCullRaf !== 0) cancelAnimationFrame(this.panCullRaf);
          this.panCullRaf = requestAnimationFrame(() => {
            this.panCullRaf = 0;
            if (this.currentSvg !== svg) return;
            cullRenderedMapControlCollisions(container, svg);
          });
        }

        if (this.viewport.scale === this.lastRenderedScale && this.fitFrame?.[2]) {
          if (this.zoomRebuildTimer) {
            clearTimeout(this.zoomRebuildTimer);
            this.zoomRebuildTimer = null;
          }
          return;
        }
        if (scaleChangedSinceLastFrame) {
          if (this.zoomRebuildTimer) clearTimeout(this.zoomRebuildTimer);
          this.zoomRebuildTimer = setTimeout(() => {
            this.zoomRebuildTimer = null;
            void this.rerenderMap(true);
          }, 140);
        }
        return;
      }
      // SVG was detached (e.g. Obsidian replaced the host); fall through to
      // full re-render to reconnect.
      this.currentSvg = null;
    }

    // ── Full re-render path (scale changed or SVG detached) ─────────────────
    try {
      const gen = ++this.mapRenderGeneration;
      const drawn = this.currentLayout;
      const layoutOpts = await this.precomputeMapLayoutOptionsCached(drawn.plasmid, this.mapLayoutOptions(drawn.plasmid));
      if (gen !== this.mapRenderGeneration) return;
      // A refresh that finished during the await drew another layout and listed the cutters for the set it read:
      // start again with its options. The list is out of date now and again when this redraw draws, even if the
      // restriction section opens on the way and lists the refresh's layout.
      if (drawn !== this.currentLayout) {
        this.restrictGeneration++;
        return this.rerenderMap(2);
      }
      const newLayout = this.fitLayout(drawn.plasmid, layoutOpts);

      // Capture navigation/SVG focus and any active range band before tearing down the SVG.
      const doc = this.mapHost?.ownerDocument;
      const active = doc?.activeElement ?? null;
      const ElementCtor = doc?.defaultView?.Element ?? (typeof Element !== "undefined" ? Element : null);
      let capturedFocus: { kind: "control"; action: string } | { kind: "svg" } | { kind: "map-host" } | null = null;
      if (ElementCtor && active instanceof ElementCtor && this.mapHost?.contains(active)) {
        const action = active.closest<HTMLElement>("[data-map-navigation-action]")?.dataset.mapNavigationAction;
        if (action) capturedFocus = { kind: "control", action };
        else if (active === this.currentSvg) capturedFocus = { kind: "svg" };
        else capturedFocus = { kind: "map-host" };
      }

      if (this.prevHoveredId) {
        const prevEls = this.selectableEls?.get(this.prevHoveredId);
        if (prevEls) {
          for (const el of prevEls) el.classList.remove("is-hovered");
        }
      }
      this.prevHoveredId = null;
      this.hideFeatureHoverCard();

      const pendingRangeBand = this.rangeBandEl?.isConnected && this.activeRangeBand
        ? { ...this.activeRangeBand }
        : null;
      if (this.rangeBandEl) {
        this.rangeBandEl.remove();
        this.rangeBandEl = null;
      }

      this.currentLayout = newLayout;
      this.currentSvg = null;
      this.currentSvg = this.renderTopologyAwareMap(newLayout, layoutOpts);
      this.lastRenderedScale = this.viewport.scale;
      this.lastViewportScale = this.viewport.scale;
      this.pendingHiddenInkRefresh = false;
      this.wireMapClickHandlers();
      this.reattachFeatureListSelectables();
      this.prevSelectedIds = new Set();
      this.updateSelectionClasses();
      this.renderRestrictionList(newLayout, forceFull === 2);
      this.updateRestrictClasses();

      if (pendingRangeBand) {
        const remainingMs = pendingRangeBand.expiresAt - Date.now();
        if (remainingMs > 0) {
          this.highlightRangeFromExternal(
            pendingRangeBand.absStart,
            pendingRangeBand.absEnd,
            pendingRangeBand.strand,
            { dismissMs: remainingMs },
          );
        } else {
          this.clearRangeBand();
        }
      }

      if (capturedFocus && this.mapHost) {
        if (capturedFocus.kind === "map-host" || !this.currentSvg?.isConnected) {
          this.focusSidePreviewTarget();
        } else {
          let focusTarget: HTMLElement | SVGElement | null = null;
          if (capturedFocus.kind === "svg") {
            focusTarget = this.currentSvg;
          } else {
            const escapedAction = typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(capturedFocus.action)
              : capturedFocus.action.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
            focusTarget = this.mapHost.querySelector<HTMLElement>(
              `[data-map-navigation-action="${escapedAction}"]`,
            );
            const ButtonCtor = doc?.defaultView?.HTMLButtonElement ?? (typeof HTMLButtonElement !== "undefined" ? HTMLButtonElement : null);
            if (ButtonCtor && focusTarget instanceof ButtonCtor && focusTarget.disabled) {
              const fallbackAction = capturedFocus.action === "zoom-in"
                ? "zoom-out"
                : capturedFocus.action === "zoom-out"
                  ? "zoom-in"
                  : "reset";
              focusTarget = this.mapHost.querySelector<HTMLElement>(
                `[data-map-navigation-action="${fallbackAction}"]:not(:disabled)`,
              ) ?? this.currentSvg;
            }
          }
          focusTarget?.focus({ preventScroll: true });
          if (doc && doc.activeElement !== focusTarget) this.focusSidePreviewTarget();
        }
      }
    } catch (err) {
      // Silently ignore render errors during pan/zoom — the map just stays
      // as it was. A layout error here would be surprising (viewport can't
      // cause layout bugs), but we guard anyway.
      console.warn("molbio: rerenderMap error", err);
    }
  }

  /**
   * Build the feature list from a fresh layout. Each row shows a color dot,
   * feature name, coordinates, strand glyph, and type. Clicking a row selects
   * the feature (same effect as clicking the feature on the map).
   */
  private renderFeatureList(layout: LayoutResult): void {
    // ── Remove stale list-row entries from the selectable map ────────────────
    // SVG entries (added by wireMapClickHandlers) stay intact — only
    // HTMLElement (li) entries are pruned.
    for (const [id, els] of this.selectableEls) {
      const svgOnly = els.filter((el) => el.namespaceURI !== "http://www.w3.org/1999/xhtml");
      if (svgOnly.length === 0) {
        this.selectableEls.delete(id);
      } else {
        this.selectableEls.set(id, svgOnly);
      }
    }

    // ── Filter control — created only on the first call ───────────────────────
    // Preserving the input element across re-renders avoids the visible flash
    // caused by clearing and recreating it, and keeps the user's cursor/selection.
    let savedFeatureScrollTop = 0;
    if (this.featureListItems === null) {
      const controlsRow = this.featureList.createDiv({
        cls: "molbio-view-feature-controls",
      });
      const filterInput = controlsRow.createEl("input", {
        type: "text",
        cls: "molbio-view-feature-filter",
        placeholder: "Filter features…",
      });
      filterInput.setAttribute("title", "Filter features by name or type");
      filterInput.setAttribute("aria-label", "Filter features by name or type");
      filterInput.value = this.featureFilterText;
      // Keystrokes toggle row visibility against a precomputed haystack
      // instead of tearing down and rebuilding the list.
      filterInput.addEventListener("input", () => {
        this.featureFilterText = filterInput.value;
        this.applyFeatureFilter();
      });

      const sortRow = controlsRow.createDiv({
        cls: "molbio-view-feature-sort-row",
      });
      const sortSelect = sortRow.createEl("select", {
        cls: "molbio-view-feature-sort",
      });
      sortSelect.setAttribute("aria-label", "Sort features");
      const sortOptions: { value: "position" | "name" | "type"; label: string }[] = [
        { value: "position", label: "Position" },
        { value: "name", label: "Name" },
        { value: "type", label: "Type" },
      ];
      for (const opt of sortOptions) {
        const el = sortSelect.createEl("option", { text: opt.label });
        el.value = opt.value;
        if (opt.value === this.featureSortMode) el.selected = true;
      }
      // Sort change reorders existing DOM nodes
      // via `parent.appendChild(el)` (which moves, not copies) instead
      // of emptying the list + rebuilding rows. Listener delegations
      // already live on the parent <ul> so this is a pure node-shuffle.
      sortSelect.addEventListener("change", () => {
        this.featureSortMode = sortSelect.value as "position" | "name" | "type";
        this.applyFeatureSort();
      });

      // Sub-container for the <li> rows — cleared on every re-render while the
      // controls above are left untouched.
      //
      // a11y: the list is a single-select-by-default listbox that also accepts
      // Cmd/Ctrl-click and Shift-click for multi-select, so we mark it
      // aria-multiselectable="true". Each <li> below carries role="option"
      // (the only valid child role for a listbox). Using role="option" rather
      // than role="button" + aria-pressed + aria-selected avoids conflicting
      // widget semantics, which make screen readers announce state
      // inconsistently.
      this.featureListItems = this.featureList.createEl("ul", {
        cls: "molbio-feature-list-items",
        attr: {
          role: "listbox",
          "aria-multiselectable": "true",
          "aria-label": "Plasmid features",
        },
      });
      // ── Container-level event delegation ─────────────────────────────────
      // Per-li listeners (click/keydown/contextmenu/dblclick/mouseenter/
      // mouseleave/focus/blur + the 4 listeners that attachLongPressHandler
      // adds) would total ~12 listeners × ~100–150 features = 1200–1800
      // listeners attached on every refresh. Tearing those down and rebuilding
      // them on each refresh pegs the main thread on busy maps.
      //
      // A single set of delegation handlers on the parent
      // <ul> caps the listener count at ~10 regardless of feature count
      // and keeps every per-row behaviour intact:
      //  • click            → row-level multi-select toggle
      //  • dblclick on name → inline rename (matched by data-action)
      //  • Enter/Space      → keyboard activation (delegated keydown)
      //  • contextmenu      → feature menu (right-click)
      //  • long-press       → touch fallback to context menu
      //  • pointerover/out  → hover card on/off (mouseenter/leave don't
      //                       bubble; pointerover/out do and provide
      //                       relatedTarget for boundary checks)
      //  • focusin/focusout → show/hide hover card on keyboard focus
      //
      // Roving listbox keyboard nav (Arrow/Home/End) is left to
      // setupRovingListboxNavigation, which already runs at the container
      // level and is unaffected by the delegation.
      const itemsEl = this.featureListItems;
      const findRow = (target: EventTarget | null): HTMLElement | null =>
        target instanceof HTMLElement
          ? target.closest<HTMLElement>("li[data-feature-id]")
          : null;
      const featureFromRow = (row: HTMLElement | null): RenderedFeature | null => {
        if (!row) return null;
        const id = row.dataset.featureId;
        if (!id) return null;
        return this.featureById.get(id) ?? null;
      };
      const showRowHoverCardFor = (row: HTMLElement, f: RenderedFeature): void => {
        this.setHover(f.id);
        if (!this.currentLayout) return;
        const mapContainer = this.mapHost.querySelector<HTMLElement>(
          ".molbio-plasmid-container",
        );
        if (!mapContainer) return;
        // Anchor against the SVG feature path so the card lands ON the
        // plasmid map (not floating beside the list row). Fall back to
        // the row's mid-point if no SVG path exists for this feature.
        const featurePath = this.mapHost.querySelector<SVGPathElement>(
          `path.molbio-feature[data-feature-id="${f.id}"]`,
        );
        const containerRect = this.mapContainerRect
          ?? (this.mapContainerRect = mapContainer.getBoundingClientRect());
        const anchorRect = featurePath?.getBoundingClientRect() ?? row.getBoundingClientRect();
        const offsetX = anchorRect.left + anchorRect.width / 2 - containerRect.left;
        const offsetY = anchorRect.top + anchorRect.height / 2 - containerRect.top;
        let accentColor: string | undefined = f.colorOverride;
        if (!accentColor) {
          const themeSig = document.body?.className ?? "";
          this.featureAccentColorCache ??= new Map();
          const cached = this.featureAccentColorCache.get(f.id);
          if (cached && cached.themeSig === themeSig) {
            accentColor = cached.color;
          } else {
            const sample = featurePath ?? row;
            const style = window.getComputedStyle(sample);
            accentColor =
              style.getPropertyValue(f.colorVar).trim() ||
              window
                .getComputedStyle(document.documentElement)
                .getPropertyValue(f.colorVar)
                .trim();
            this.featureAccentColorCache.set(f.id, { themeSig, color: accentColor });
          }
        }
        this.showFeatureHoverCard(f, offsetX, offsetY, accentColor, row);
      };
      const hideRowHoverCard = (): void => {
        this.setHover(null);
        this.hideFeatureHoverCard();
      };

      itemsEl.addEventListener("click", (ev) => {
        const row = findRow(ev.target);
        const f = featureFromRow(row);
        if (!row || !f) return;
        ev.stopPropagation();
        this.toggleSelection(f.id, {
          additive: ev.metaKey || ev.ctrlKey,
          range: ev.shiftKey,
        }, "feature-list", row);
      });

      itemsEl.addEventListener("dblclick", (ev) => {
        // Only the name span triggers inline rename; double-clicking elsewhere on the row is ignored.
        const nameEl = (ev.target instanceof HTMLElement)
          ? ev.target.closest<HTMLElement>('[data-action="rename"]')
          : null;
        if (!nameEl) return;
        const row = findRow(nameEl);
        const f = featureFromRow(row);
        if (!row || !f) return;
        ev.stopPropagation();
        this.beginInlineRename(f.yamlIndex, nameEl, f);
      });

      itemsEl.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const row = findRow(ev.target);
        const f = featureFromRow(row);
        if (!row || !f) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.toggleSelection(f.id, {
          additive: ev.metaKey || ev.ctrlKey,
          range: ev.shiftKey,
        }, "feature-list", row);
      });

      itemsEl.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const row = findRow(ev.target);
        const f = featureFromRow(row);
        if (!row || !f) return;
        this.openFeatureContextMenu(f, ev);
      });

      // Hover card via pointerover/pointerout — mouseenter/mouseleave do
      // not bubble, but pointerover/pointerout do, and they expose a
      // relatedTarget that lets us suppress events triggered by moving
      // between child elements within the same row.
      itemsEl.addEventListener("pointerover", (ev) => {
        if (ev.pointerType === "touch") return; // mouse / pen only for hover
        const row = findRow(ev.target);
        if (!row) return;
        const relatedRow = findRow(ev.relatedTarget);
        if (relatedRow === row) return; // moving within the same row
        const f = featureFromRow(row);
        if (!f) return;
        showRowHoverCardFor(row, f);
      });
      itemsEl.addEventListener("pointerout", (ev) => {
        if (ev.pointerType === "touch") return;
        const row = findRow(ev.target);
        if (!row) return;
        const relatedRow = findRow(ev.relatedTarget);
        if (relatedRow === row) return; // still inside the same row
        hideRowHoverCard();
      });

      // Show the same hover card on keyboard focus (`focusin`/`focusout` bubble,
      // unlike `focus`/`blur`) so Tab navigation surfaces feature metadata.
      itemsEl.addEventListener("focusin", (ev) => {
        const row = findRow(ev.target);
        const f = featureFromRow(row);
        if (!row || !f) return;
        showRowHoverCardFor(row, f);
      });
      itemsEl.addEventListener("focusout", (ev) => {
        const row = findRow(ev.target);
        if (!row) return;
        const relatedRow = findRow(ev.relatedTarget);
        if (relatedRow === row) return; // focus still within the same row
        hideRowHoverCard();
      });

      // Delegated touch long-press — mirrors attachLongPressHandler's
      // semantics (touch-only, 500 ms delay, 8 px move-cancel) but uses
      // a single state machine on the container instead of one per row.
      // Pointer events bubble, so the container sees every pointerdown
      // and can resolve to the originating row via closest('li[...]').
      const LONG_PRESS_DELAY_MS = 500;
      const LONG_PRESS_MOVE_PX = 8;
      let lpTimer: number | null = null;
      let lpStartX = 0;
      let lpStartY = 0;
      let lpRowId: string | null = null;
      const lpClearTimer = (): void => {
        if (lpTimer !== null) {
          window.clearTimeout(lpTimer);
          lpTimer = null;
        }
        lpRowId = null;
      };
      itemsEl.addEventListener("pointerdown", (ev) => {
        if (ev.pointerType !== "touch") return;
        const row = findRow(ev.target);
        const f = featureFromRow(row);
        if (!row || !f) return;
        // Clear any in-flight press first (a previous gesture that didn't
        // resolve via pointerup/cancel), THEN seed this gesture's state so
        // it isn't wiped by the same clear.
        lpClearTimer();
        lpStartX = ev.clientX;
        lpStartY = ev.clientY;
        lpRowId = f.id;
        lpTimer = window.setTimeout(() => {
          lpTimer = null;
          const fNow = this.featureById.get(lpRowId ?? "");
          lpRowId = null;
          if (fNow) this.openFeatureContextMenu(fNow, ev);
        }, LONG_PRESS_DELAY_MS);
      });
      itemsEl.addEventListener("pointermove", (ev) => {
        if (lpTimer === null) return;
        const dx = ev.clientX - lpStartX;
        const dy = ev.clientY - lpStartY;
        if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_PX) {
          lpClearTimer();
        }
      });
      itemsEl.addEventListener("pointerup", lpClearTimer);
      itemsEl.addEventListener("pointercancel", lpClearTimer);
    } else {
      // Wipe only the list rows so filter and sort controls stay intact.
      savedFeatureScrollTop = this.featureListItems.scrollTop;
      this.featureListItems.empty();
    }
    // Reset the row-entries cache before re-populating — a data refresh
    // (file change / feature add-edit-delete) means the old element
    // references are gone, so we must rebuild the cache from scratch.
    this.featureRowEntries = [];
    this.featureListEmptyRow = null;

    // ── Build rows in stable initial order ─────────────────────────────────
    // We build EVERY feature row once (not just the filtered subset). The
    // current filter is applied via show/hide in applyFeatureFilter(); the
    // current sort is applied via parent.appendChild moves in
    // applyFeatureSort(). Keeping the build phase order-stable means the
    // post-build aria-setsize/aria-posinset reflect the *full* feature
    // count, which is the accessible total. (applyFeatureFilter() updates
    // aria-setsize/posinset on visible rows to match the live count.)
    const features = [...layout.features];
    features.sort((a, b) => a.source.start - b.source.start);
    for (const f of features) {
      const strandSym =
        f.source.strand === -1 ? "−" : f.source.strand === 1 ? "+" : "·";

      const li = this.featureListItems.createEl("li", {
        cls: "molbio-feature-row",
      });
      li.setAttribute("data-feature-id", f.id);
      // a11y: role="option" inside the parent role="listbox".
      // aria-selected is the canonical state attribute for listbox
      // options (aria-pressed is invalid here).
      li.setAttribute("role", "option");
      li.setAttribute("tabindex", "0");
      li.setAttribute("aria-selected", "false");
      li.setAttribute("aria-label", `Select feature ${f.source.name}, ${f.source.start} to ${f.source.end}, ${prettyType(f.source.type)}`);
      // Register in the selectable map (SVG entries were added by wireMapClickHandlers).
      {
        const existing = this.selectableEls.get(f.id) ?? [];
        existing.push(li);
        this.selectableEls.set(f.id, existing);
      }

      // Color swatch — uses the same per-feature CSS var (and YAML colorOverride)
      // as the feature arc, overlaid with the strand glyph (+/−/·).
      const swatch = li.createSpan({
        cls: "molbio-feature-swatch",
        text: strandSym,
      });
      swatch.addClass(
        f.source.strand === -1
          ? "strand-minus"
          : f.source.strand === 1
            ? "strand-plus"
            : "strand-neutral",
      );
      const fill = f.colorOverride ?? `var(${f.colorVar})`;
      swatch.style.background = fill;

      // Name — double-click opens inline rename. The actual dblclick
      // handler is wired once at the container level; data-action="rename"
      // tells the delegation handler to treat this span as the rename
      // trigger.
      const featureName = li.createSpan({
        cls: "molbio-feature-name molbio-feature-name-editable",
        attr: {
          "data-action": "rename",
          title: f.source.name,
        },
      });
      appendMiddleTruncatedName(featureName, f.source.name);

      // Metadata line — coords + strand + type
      const meta = li.createSpan({ cls: "molbio-feature-meta" });
      meta.setText(
        `${f.source.start.toLocaleString()}..${f.source.end.toLocaleString()} ${strandSym} · ${prettyType(f.source.type)}`,
      );

      // Per-row interaction listeners (click / dblclick / keydown /
      // contextmenu / mouseenter / mouseleave / focus / blur /
      // long-press × 4) are intentionally NOT attached here. They live
      // on the parent <ul> as a single delegation set — see the
      // "Container-level event delegation" block above.
      // The row hover card on focus/hover is still provided via the
      // delegated focusin/pointerover handlers.

      // Precompute the lowercase haystack once so the
      // keystroke-driven applyFeatureFilter() can do pure includes()
      // checks (O(rows) substring ops, no DOM allocation).
      const haystack = `${f.source.name} ${prettyType(f.source.type)} ${f.source.type}`.toLowerCase();
      this.featureRowEntries.push({ el: li, haystack, feature: f });
    }

    // Empty state — pre-built once and hidden by default. applyFeatureFilter
    // surfaces it when zero rows match the current query; the rendered text
    // also differs between "no features at all" vs "filter excluded all
    // features", which is decided here at build time using layout data.
    const empty = this.featureListItems.createEl("li", {
      cls: "molbio-feature-row-empty",
    });
    const hasFeatures = layout.features.length > 0;
    empty.createEl("strong", {
      text: hasFeatures ? "No matching features" : "No annotations.",
    });
    empty.createSpan({
      text: hasFeatures
        ? "Adjust the filter to show annotated features."
        : "This sequence has a map. Auto-annotate it or add the first feature manually.",
    });
    if (!hasFeatures) {
      const actions = empty.createDiv({ cls: "molbio-feature-row-empty-actions" });
      renderWorkbenchActionButton(
        actions,
        {
          id: "auto-annotate",
          label: "Auto-annotate",
          icon: "sparkles",
          description: "Scan this sequence against built-in and custom feature libraries.",
          commandId: "auto-annotate",
          tone: "primary",
        },
        { app: this.app, currentFile: this.currentFile, currentPlasmid: layout.plasmid, sourcePlasmidView: this },
        { compact: true },
      );
      renderWorkbenchActionButton(
        actions,
        {
          id: "add-feature",
          label: "Add feature",
          icon: "plus",
          description: "Add a feature by name, type, coordinates, and strand.",
          commandId: "add-feature",
        },
        { app: this.app, currentFile: this.currentFile, currentPlasmid: layout.plasmid, sourcePlasmidView: this },
        { compact: true },
      );
    }
    // The empty row's display is driven by applyFeatureFilter; default to
    // hidden when at least one feature row exists so the freshly-rebuilt
    // list doesn't flash the empty state during the brief gap before the
    // visibility pass below.
    empty.style.display = hasFeatures ? "none" : "";
    this.featureListEmptyRow = empty;

    // Apply current sort + filter against the freshly-built rows.
    // These run in O(rows) without any DOM rebuild — see method docs.
    this.applyFeatureSort();
    this.applyFeatureFilter();

    // a11y: WAI-ARIA listbox roving tabindex + Home/End/Arrow nav.
    // Every <li> above carries tabindex="0"; the shared helper rewrites that
    // so only the active option is in the tab order while arrow / Home / End
    // keys move DOM focus among the options. Re-calling the helper on each
    // re-render is a no-op past the first wiring — the helper memoizes per
    // element and just re-syncs tab stops, which is what we want after the
    // list contents change.
    setupRovingListboxNavigation(this.featureListItems);
    if (savedFeatureScrollTop > 0) this.featureListItems.scrollTop = savedFeatureScrollTop;
  }

  /**
   * Pure show/hide pass against pre-built feature rows.
   * Called on every keystroke in the feature-list filter input. No DOM
   * allocation, no listener churn, no focus loss — only `style.display`
   * flips on the cached elements. Also re-stamps aria-setsize / posinset
   * so screen readers continue to announce the correct "X of N" while the
   * filter changes the live count.
   *
   * The empty-state row (`featureListEmptyRow`) is surfaced when zero
   * rows match the current query.
   */
  private applyFeatureFilter(): void {
    if (this.featureRowEntries.length === 0) {
      // Nothing built yet — empty-row visibility is governed by the
      // build phase ("no annotations yet" path).
      return;
    }
    const filterLower = this.featureFilterText.toLowerCase();
    // First pass: decide visibility per row.
    const visible: HTMLElement[] = [];
    for (const entry of this.featureRowEntries) {
      const show = filterLower ? entry.haystack.includes(filterLower) : true;
      entry.el.style.display = show ? "" : "none";
      if (show) visible.push(entry.el);
    }
    const total = visible.length;
    // Second pass: refresh aria position metadata on visible rows so
    // screen readers hear an accurate "row K of N" while filtering.
    for (let i = 0; i < visible.length; i++) {
      visible[i].setAttribute("aria-setsize", String(total));
      visible[i].setAttribute("aria-posinset", String(i + 1));
    }
    // Empty-state row: show only when the user has filtered to zero
    // matches AND at least one feature exists (otherwise the build
    // phase has already set up the "no annotations yet" empty state).
    if (this.featureListEmptyRow) {
      const hasFeatures = this.featureRowEntries.length > 0;
      const showEmpty = hasFeatures ? total === 0 && filterLower.length > 0 : false;
      // When the list is non-empty but query matches nothing, show
      // the "No matching features" placeholder. When the list is
      // genuinely empty (no features at all), the build phase has
      // already shown it and we should not override here.
      if (hasFeatures) {
        this.featureListEmptyRow.style.display = showEmpty ? "" : "none";
      }
    }
  }

  /**
   * Re-order existing feature-row DOM nodes via
   * `parent.appendChild(el)` — which MOVES the node rather than copying.
   * This preserves all delegated listeners on the parent <ul> and keeps
   * the cached row references in this.featureRowEntries pointed at the
   * same elements, and is smoother than emptying and rebuilding.
   *
   * After the move, applyFeatureFilter() re-runs to refresh the
   * aria-posinset values (which depend on visible order).
   */
  private applyFeatureSort(): void {
    if (this.featureRowEntries.length === 0 || !this.featureListItems) return;
    const sorted = [...this.featureRowEntries];
    if (this.featureSortMode === "name") {
      sorted.sort((a, b) => a.feature.source.name.localeCompare(b.feature.source.name));
    } else if (this.featureSortMode === "type") {
      sorted.sort((a, b) => {
        const tc = a.feature.source.type.localeCompare(b.feature.source.type);
        return tc !== 0 ? tc : a.feature.source.start - b.feature.source.start;
      });
    } else {
      sorted.sort((a, b) => a.feature.source.start - b.feature.source.start);
    }
    // appendChild on an existing child moves it to the end without
    // re-creating it — running the loop in sorted order reproduces the
    // desired sort cheaply. The empty-state row is left at its current
    // position so it shows up after every feature row, regardless of
    // current sort.
    const parent = this.featureListItems;
    for (const entry of sorted) {
      parent.appendChild(entry.el);
    }
    if (this.featureListEmptyRow) {
      parent.appendChild(this.featureListEmptyRow);
    }
    // Persist the new cached order so the next applyFeatureFilter
    // pass walks rows in their visual order (which is what
    // aria-posinset needs to reflect).
    this.featureRowEntries = sorted;
    this.applyFeatureFilter();
  }

  /**
   * Build the legend section from the current layout, summarising all feature
   * types present in the plasmid with their associated colors and counts.
   * Also renders a stacked distribution bar at the bottom.
   *
   * Clears the body when there is no current layout (no file / parse error).
   */
  private renderLegend(): void {
    // Early-exit when the legend content hasn't changed since the last render.
    // The generation counter is incremented in refreshFromActiveLeaf() whenever
    // the vault file is re-read, which covers all feature-mutation paths.
    if (this.renderedLegendGeneration === this.legendGeneration) return;

    this.legendBody.empty();
    if (!this.currentLayout) {
      this.renderedLegendGeneration = this.legendGeneration;
      return;
    }

    // Count features by type.
    const typeCounts = new Map<string, number>();
    for (const rf of this.currentLayout.features) {
      const t = rf.source.type;
      typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
    }

    if (typeCounts.size === 0) {
      this.renderedLegendGeneration = this.legendGeneration;
      return;
    }

    // Sort by count descending, then alphabetically for stable ordering.
    const sorted = [...typeCounts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    );

    // Render one row per type.
    for (const [type, count] of sorted) {
      const row = this.legendBody.createDiv({ cls: "molbio-legend-row" });
      const swatch = row.createSpan({ cls: "molbio-legend-swatch" });
      swatch.style.backgroundColor = `var(${colorVarForType(type)})`;
      row.createSpan({ cls: "molbio-legend-type-name", text: prettyType(type) });
      row.createSpan({ cls: "molbio-legend-count", text: `(${count})` });
    }

    // Stacked distribution bar.
    const bar = this.legendBody.createDiv({ cls: "molbio-legend-bar" });
    for (const [type, count] of sorted) {
      const seg = bar.createDiv({ cls: "molbio-legend-bar-segment" });
      seg.style.flex = String(count);
      seg.style.background = `var(${colorVarForType(type)})`;
    }

    this.renderedLegendGeneration = this.legendGeneration;
  }

  /**
   * Build the restriction sites list from the current layout. Each row shows
   * the enzyme name and position, colored green for unique cutters. Clicking
   * a row highlights the corresponding tick on the map.
   *
   * Shows a placeholder message when no sequence is attached to the plasmid.
   */
  private renderRestrictionList(layout: LayoutResult, again?: boolean): void {
    // Always keep the mode buttons in sync (they are cheap CSS-class updates).
    this.updateRestrictModeButtons();
    this.syncRestrictionSetSelect();

    // Early-exit when the restriction list content hasn't changed since the
    // last render.  The generation counter is incremented in
    // refreshFromActiveLeaf() on every vault re-read and in setRestrictMode()
    // when the mode changes.
    // highlightedRestrictId lives on `this` and is applied by
    // updateRestrictClasses() independently, so it is safe to skip the DOM
    // rebuild here.
    // `again` builds the list even so.
    if (!again && this.renderedRestrictGeneration === this.restrictGeneration) return;

    // Defer the heavy restriction-row DOM build while this section is collapsed;
    // leaving `renderedRestrictGeneration` un-updated causes toggle-open to build
    // the rows immediately.
    if (this.restrictExpanded === false) {
      this.drainRestrictRowLongPress();
      this.restrictBody.empty();
      return;
    }

    // The <ul>/<li> below are rebuilt fresh, so release the previous rows'
    // touch long-press handlers FIRST — their detaches would otherwise keep
    // every old row reachable for the pane's lifetime (same accumulation as
    // the SVG handler). After the generation early-exit above: an early-exit
    // reuses the live rows, whose handlers must stay attached.
    this.drainRestrictRowLongPress();
    this.restrictBody.empty();

    if (!layout.plasmid.sequence) {
      const empty1 = this.restrictBody.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl1 = empty1.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl1, "scissors");
      empty1.createEl("p", {
        text: "No sequence attached.",
        cls: "molbio-modal-empty-state-title",
      });
      empty1.createEl("p", {
        text: "Add `sequence:` to the plasmid block to see restriction sites.",
        cls: "molbio-modal-empty-state-desc",
      });
      this.renderedRestrictGeneration = this.restrictGeneration;
      return;
    }

    if (this.restrictMode === "none") {
      const empty2 = this.restrictBody.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl2 = empty2.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl2, "scissors");
      empty2.createEl("p", {
        text: "Restriction sites hidden.",
        cls: "molbio-modal-empty-state-title",
      });
      empty2.createEl("p", {
        text: "Use the Restriction sites mode toggle to show them again.",
        cls: "molbio-modal-empty-state-desc",
      });
      this.renderedRestrictGeneration = this.restrictGeneration;
      return;
    }

    const sites = layout.restrictionSites;
    if (sites.length === 0) {
      const empty3 = this.restrictBody.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl3 = empty3.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl3, "scissors");
      const digestSelectionIsEmpty = this.useTransientRestrictionSet && this.transientRestrictionEnzymeNames.length === 0;
      empty3.createEl("p", {
        text: digestSelectionIsEmpty ? "No digest enzymes selected." : "No sites found.",
        cls: "molbio-modal-empty-state-title",
      });
      empty3.createEl("p", {
        text: digestSelectionIsEmpty
          ? "Select enzymes in Digest to mirror their cuts on the map."
          : "No enzyme in the scan set cuts this sequence.",
        cls: "molbio-modal-empty-state-desc",
      });
      this.renderedRestrictGeneration = this.restrictGeneration;
      return;
    }

    // Count header.
    const activeSet = this.activeRestrictionSetName
      ? this.savedRestrictionSets().find((set) => set.name === this.activeRestrictionSetName)
      : null;
    const setSuffix = activeSet ? ` from ${activeSet.name}` : "";
    const countMsg =
      this.restrictMode === "unique"
        ? `${sites.length} unique ${sites.some((site) => site.digestUnavailableReason) ? "site" : "cutter"}${sites.length === 1 ? "" : "s"}${setSuffix}`
        : `${sites.length} site${sites.length === 1 ? "" : "s"}${setSuffix}`;
    this.restrictBody.createDiv({
      cls: "molbio-view-restrict-count",
      text: countMsg,
    });

    // Scrollable list of sites.
    //
    // a11y: single-select listbox semantics. Each <li> below carries
    // role="option" (the only valid child role for a listbox). Using
    // role="option" rather than role="button" + aria-selected avoids mixed
    // widget semantics (button state is aria-pressed; option state is
    // aria-selected), which make screen readers announce state inconsistently.
    const list = this.restrictBody.createEl("ul", {
      cls: "molbio-view-restrict-list",
      attr: {
        role: "listbox",
        "aria-multiselectable": "false",
        "aria-label": "Restriction sites",
      },
    });
    for (const s of sites) {
      const li = list.createEl("li", { cls: "molbio-restrict-row" });
      if (s.unique) li.addClass("molbio-restrict-row--unique");
      li.setAttribute("data-restrict-id", s.id);
      li.setAttribute("role", "option");
      li.setAttribute("tabindex", "0");
      li.setAttribute("aria-selected", "false");
      li.setAttribute("aria-label", formatPanelRestrictionCutLabel(s));
      {
        const existing = this.restrictEls.get(s.id) ?? [];
        existing.push(li);
        this.restrictEls.set(s.id, existing);
      }

      li.createSpan({ cls: "molbio-restrict-name", text: s.enzyme });
      li.createSpan({
        cls: "molbio-restrict-pos",
        text: s.digestUnavailableReason ? `Site ${s.recognitionStartPosition?.toLocaleString()}..${s.recognitionEndPosition?.toLocaleString()}` : s.position.toLocaleString(),
      });
      const detail = li.createDiv({ cls: "molbio-restrict-cut-detail" });
      if (s.digestUnavailableReason) {
        detail.createSpan({ text: s.digestUnavailableReason });
      } else {
        detail.createSpan({
          cls: `molbio-restrict-end-type molbio-restrict-end-type--${s.overhangKind ?? "blunt"}`,
          text: formatPanelRestrictionCutType(s),
        });
        detail.createSpan({
          cls: "molbio-restrict-nicks",
          text: `top ${(s.topCutPosition ?? s.position).toLocaleString()} · bottom ${(s.bottomCutPosition ?? s.position).toLocaleString()}`,
        });
        renderPanelRestrictionCutSchematic(detail, s, layout.plasmid.length);
        const typeIIsOffset = formatPanelRestrictionTypeIIsOffset(s);
        if (typeIIsOffset) {
          detail.createSpan({
            cls: "molbio-restrict-type-iis-offset",
            text: typeIIsOffset,
          });
        }
      }
      detail.createSpan({
        cls: "molbio-restrict-recognition",
        text: s.recognition,
      });

      li.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.toggleRestrictHighlight(s.id);
        if (this.currentFile) {
          dispatchSelectionHandoff({
            kind: "restriction",
            source: "panel",
            filePath: this.currentFile.path,
            enzyme: s.enzyme,
            restrictId: s.id,
          });
        }
      });
      li.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        ev.stopPropagation();
        this.toggleRestrictHighlight(s.id);
        if (this.currentFile) {
          dispatchSelectionHandoff({
            kind: "restriction",
            source: "panel",
            filePath: this.currentFile.path,
            enzyme: s.enzyme,
            restrictId: s.id,
          });
        }
      });
      li.addEventListener("mouseenter", () => this.setHoverRestrict(s.id));
      li.addEventListener("mouseleave", () => this.setHoverRestrict(null));
      li.addEventListener("focus", () => this.setHoverRestrict(s.id));
      li.addEventListener("blur", () => this.setHoverRestrict(null));
      // Shared menu builder so right-click + long-press fire the same items.
      const openRestrictMenu = (ev: MouseEvent | PointerEvent) => {
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("Copy recognition sequence")
            .setIcon("copy")
            .onClick(() => {
              void navigator.clipboard.writeText(s.recognition);
              notify.copied(`${s.enzyme} recognition sequence`);
            }),
        );
        menu.addItem((item) =>
          item
            .setTitle(`Digest with ${s.enzyme}`)
            .setIcon("scissors")
            .onClick(() => {
              if (!this.currentFile || !this.currentLayout) {
                notify.warn("No plasmid loaded. Open a note that contains a plasmid code block.");
                return;
              }
              const plasmid = this.currentLayout.plasmid;
              const file = this.currentFile;
              const overlayCallbacks = this.digestOverlayCallbacks();
              void import("./digest-modal")
                .then(({ DigestModal }) => {
                  new DigestModal({
                    app: this.app,
                    plasmid,
                    file,
                    preselectedEnzyme: s.enzyme,
                    preselectedRestrictId: s.id,
                    ...overlayCallbacks,
                  }).open();
                })
                .catch((error) => notify.error("Open restriction digest", error));
            }),
        );
        menu.showAtMouseEvent(ev);
      };
      li.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openRestrictMenu(ev);
      });
      // Touch-only long-press fallback so fingertip users reach
      // the same restriction-site menu as right-click on desktop. Tracked
      // per-row (not this.register) so the next rebuild drains them — see
      // drainRestrictRowLongPress at the top of this method.
      this.restrictRowLongPressCleanups.push(attachLongPressHandler(li, (ev) => {
        openRestrictMenu(ev);
      }));
    }
    // One view-close backstop for all rows pushed above (guarded: registers
    // at most once per view lifetime).
    this.ensureLongPressTeardownRegistered();
    // a11y: WAI-ARIA listbox roving tabindex + Home/End/Arrow nav.
    // Every <li> above carries tabindex="0"; the shared helper rewrites that
    // so only the active option is in the tab order while arrow / Home / End
    // keys move DOM focus among the options. The per-row Enter/Space
    // handler above still drives selection toggling — this just adds the
    // missing single-tabstop + arrow-key focus traversal expected by the
    // listbox pattern.
    setupRovingListboxNavigation(list);
    // Record the generation after successful list population.
    this.renderedRestrictGeneration = this.restrictGeneration;
  }

  private openPanelLink(target: string, sourcePath: string): void {
    const failed = (error: unknown) => notify.error(`Open ${target}`, error);
    try {
      this.app.workspace.openLinkText(target, sourcePath, false).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /**
   * Render the `inventory-stocks` frontmatter array as a
   * compact, clickable list. Each id resolves to its underlying inventory
   * note via the conventional `Inventory/<id>.md` path (matching the engine
   * + inventory modal), with a fallback that opens an empty link when the
   * note is missing — Obsidian's stock "Create new note" prompt handles
   * the rest.
   */
  private renderStocksList(file: TFile): void {
    this.stocksBody.empty();

    const cache = this.app.metadataCache.getFileCache(file);
    const fm: Record<string, unknown> | null = cache?.frontmatter ?? null;
    const raw = fm?.["inventory-stocks"]
      ?? fm?.["inventoryStocks"]
      ?? fm?.["inventory_stocks"];
    const ids: string[] = [];
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string" && entry.trim().length > 0) {
          ids.push(entry.trim());
        }
      }
    } else if (typeof raw === "string" && raw.trim().length > 0) {
      ids.push(raw.trim());
    }

    // Update the header label so a glance gives the count without expanding.
    const titleEl = this.stocksHeader.querySelector<HTMLElement>(
      ".molbio-view-features-title",
    );
    if (titleEl) {
      titleEl.setText(
        ids.length === 0 ? "Linked stocks" : `Linked stocks (${ids.length})`,
      );
    }

    // keep the title-row inventory chip in sync with the same
    // frontmatter signal that drives the dedicated stocks panel below. Hidden
    // when there are no linked stocks; otherwise shows the count.
    this.syncInventoryChip(ids.length);

    // No stocks → keep the section hidden so the panel stays calm.
    if (ids.length === 0) {
      this.stocksHeader.hide();
      this.stocksBody.hide();
      return;
    }
    this.stocksHeader.show();
    this.stocksBody.show();

    const list = this.stocksBody.createEl("ul", {
      cls: "molbio-view-stocks-list",
    });
    // Strip any `[[wikilink]]` syntax left in the
    // frontmatter ids, so the href doesn't land users on a ghost file `[[id]]`
    // in the vault root. Mirrors the connections-rail's stripWiki
    // normalization so the displayed name is clean and the link router gets
    // the bare id.
    const stripWiki = (raw: string): string =>
      raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
    for (const rawId of ids) {
      const id = stripWiki(rawId);
      if (!id) continue;
      const li = list.createEl("li", { cls: "molbio-view-stocks-item" });
      const target = `Inventory/${id}.md`;
      const link = li.createEl("a", {
        cls: "molbio-view-stocks-link internal-link",
        text: id,
        attr: {
          href: target,
          title: `Open inventory note ${id}`,
          "data-href": target,
        },
      });
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        // Use Obsidian's link router so the user lands on the inventory note
        // even if it lives somewhere besides the conventional folder (the
        // workspace.openLinkText resolver walks the metadata cache).
        this.openPanelLink(id, file.path);
      });
    }
  }

  /**
   * Connections rail render. Surfaces the highest-value
   * connections of the current plasmid (parent / derived / stocks /
   * primers / proteins) as clickable rows that route through Obsidian's
   * link resolver. The header has an "Open in Center" button that hands
   * off to the full Connections Center modal for deep navigation.
   */
  private renderConnectionsList(file: TFile, evidenceHashes?: SangerReviewEvidenceHashes): void {
    if (!isPanelContainerShown(this.containerEl)) {
      this.pendingHiddenEditorRefresh = true;
      return;
    }
    this.connectionsBody.empty();
    const generation = this.connectionsEvidenceGeneration = (this.connectionsEvidenceGeneration ?? 0) + 1;
    const verifiedMsaPaths = readVerificationsList(this.app, file).msaPaths;
    const cache = this.app.metadataCache.getFileCache(file);
    const fm: Record<string, unknown> | null = cache?.frontmatter ?? null;

    const stripWiki = (raw: string): string =>
      raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();

    // Normalize before deduping so `[[X]]` and bare `X` collapse to one entry.
    const readLinks = (keys: readonly string[]): string[] => {
      if (!fm) return [];
      const out = new Set<string>();
      const push = (raw: string): void => {
        const cleaned = stripWiki(raw);
        if (cleaned) out.add(cleaned);
      };
      for (const key of keys) {
        const value = fm[key];
        if (Array.isArray(value)) {
          for (const v of value) if (typeof v === "string") push(v);
        } else if (typeof value === "string") {
          push(value);
        }
      }
      return [...out];
    };

    // Defer reverse-link scanning, async evidence hashing, and row DOM builds
    // while the Connections section is collapsed; toggling open re-renders.
    if (this.connectionsExpanded === false) {
      const directCount =
        readLinks(["molbio-parent-notes", "parent", "parents"]).length
        + readLinks(["molbio-derived-from", "derivativeOf", "derivative_of"]).length
        + readLinks(["inventory-stocks", "inventoryStocks", "inventory_stocks"]).length
        + readLinks(["molbio-primers-used", "primers", "primers_used"]).length
        + readLinks(["molbio-protein-note", "proteins"]).length
        + verifiedMsaPaths.length;
      const titleEl = this.connectionsHeader.querySelector<HTMLElement>(
        ".molbio-view-features-title",
      );
      if (titleEl) {
        titleEl.setText(directCount === 0 ? "Connections" : `Connections (${directCount})`);
      }
      const hasAny = directCount > 0 || findReverseVerificationLinks(this.app, file.path).length > 0;
      this.connectionsHeader.style.display = hasAny ? "" : "none";
      this.connectionsBody.style.display = hasAny ? "" : "none";
      return;
    }

    const reverseLinks = findReverseVerificationLinks(this.app, file.path);
    if (!evidenceHashes) {
      const paths = [...new Set([...verifiedMsaPaths, ...reverseLinks])];
      if (paths.some(path => {
        const review = this.app.vault.getAbstractFileByPath(path);
        return review instanceof TFile && readMsaReviewSnapshots(this.app, review).some(snapshot => !!snapshot.evidenceHash);
      })) void loadSangerReviewEvidenceHashes(this.app, paths).then(hashes => {
        if (generation === this.connectionsEvidenceGeneration && this.currentFile === file && this.connectionsBody.isConnected) {
          this.renderConnectionsList(file, hashes);
        }
      });
    }

    // Read once per text of this note, and only when a review asks.
    const held = this.connectionsSource?.path === file.path ? this.connectionsSource : null;
    const referenceFingerprints = (): ReadonlySet<string> =>
      held ? held.fingerprints ??= sangerReferenceFingerprints(held.source, file.path) : new Set();

    const verifiedIds = readVerifiedMsaPaths(this.app, file, undefined, referenceFingerprints, evidenceHashes);
    const uncheckedIds = readUncheckedMsaPaths(this.app, file, referenceFingerprints, evidenceHashes);
    const noVerdictIds = readUnverdictedMsaPaths(this.app, file);

    const sections: { label: string; icon: string; ids: string[]; cls: string; action?: string }[] = [
      {
        label: "Parent",
        icon: "git-branch",
        cls: "molbio-view-connections-row--parent",
        ids: readLinks(["molbio-parent-notes", "parent", "parents"]),
      },
      {
        label: "Derived from",
        icon: "git-merge",
        cls: "molbio-view-connections-row--derived",
        ids: readLinks(["molbio-derived-from", "derivativeOf", "derivative_of"]),
      },
      {
        label: "Stocks",
        icon: "package",
        cls: "molbio-view-connections-row--stock",
        ids: readLinks(["inventory-stocks", "inventoryStocks", "inventory_stocks"]),
      },
      {
        label: "Primers",
        icon: "scan-line",
        cls: "molbio-view-connections-row--primer",
        ids: readLinks(["molbio-primers-used", "primers", "primers_used"]),
      },
      {
        label: "Proteins",
        icon: "atom",
        cls: "molbio-view-connections-row--protein",
        ids: readLinks(["molbio-protein-note", "proteins"]),
      },
      // MSA notes that have marked this plasmid as verified. Folds in the
      // `molbio-verifications` alias key so entries deduplicate after wikilink stripping.
      {
        label: "Verified by",
        icon: "shield-check",
        cls: "molbio-view-connections-row--verification",
        ids: verifiedIds,
      },
      // Verified, but nothing here can say it still applies: no reference
      // record, or a trace with a new date. Opening it shows the evidence check.
      {
        label: "Verified earlier",
        icon: "shield",
        cls: "molbio-view-connections-row--unchecked",
        ids: uncheckedIds,
        action: "Open to confirm",
      },
      // Saved as Verified, but the reference changed since, or the review
      // predates the current evidence rules. Its Sanger view says the same.
      {
        label: "Verdict out of date",
        icon: "shield-alert",
        cls: "molbio-view-connections-row--outdated",
        ids: readOutdatedMsaPaths(this.app, file, [...verifiedIds, ...uncheckedIds], referenceFingerprints, evidenceHashes),
        action: "Review again",
      },
      // Reviews saved before verdicts existed. Never counted as verified;
      // reopening one shows "Record verdict" in its Sanger review.
      {
        label: MSA_REVIEW_NO_VERDICT_LABEL,
        icon: "shield-question",
        cls: "molbio-view-connections-row--no-verdict",
        ids: noVerdictIds.filter(path => msaReviewVerdict(this.app, path, file.path) === MSA_REVIEW_NO_VERDICT_LABEL),
        action: "Record verdict",
      },
      {
        label: MSA_BUILT_NOT_REVIEWED_LABEL,
        icon: "shield-question",
        cls: "molbio-view-connections-row--no-verdict",
        ids: noVerdictIds.filter(path => msaReviewVerdict(this.app, path, file.path) === MSA_BUILT_NOT_REVIEWED_LABEL),
        action: "Save review",
      },
    ];

    const totalCount = sections.reduce((acc, s) => acc + s.ids.length, 0);

    // Update the header label.
    const titleEl = this.connectionsHeader.querySelector<HTMLElement>(
      ".molbio-view-features-title",
    );
    if (titleEl) {
      titleEl.setText(totalCount === 0 ? "Connections" : `Connections (${totalCount})`);
    }

    // A review whose reference does not list it is still a connection: Repair shows alone.
    const dangling = findDanglingReverseLinks(
      this.app,
      file.path,
      verifiedMsaPaths,
      referenceFingerprints,
      evidenceHashes,
      reverseLinks,
    );
    if (totalCount === 0 && dangling.length === 0) {
      this.connectionsHeader.hide();
      this.connectionsBody.hide();
      return;
    }

    this.connectionsHeader.show();
    this.connectionsBody.show();

    for (const section of sections) {
      if (section.ids.length === 0) continue;
      const row = this.connectionsBody.createDiv({
        cls: `molbio-view-connections-row ${section.cls}`,
      });
      // Section header has icon + label + per-section
      // count chip so users can see "Parent (1)", "Stocks (3)" at a glance.
      const labelRow = row.createDiv({ cls: "molbio-view-connections-label-row" });
      const iconEl = labelRow.createSpan({ cls: "molbio-view-connections-label-icon" });
      setIcon(iconEl, section.icon);
      labelRow.createSpan({
        cls: "molbio-view-connections-label",
        text: section.label,
      });
      labelRow.createSpan({
        cls: "molbio-view-connections-label-count",
        text: String(section.ids.length),
      });
      const list = row.createEl("ul", { cls: "molbio-view-connections-list" });
      for (const id of section.ids.slice(0, 8)) {
        const li = list.createEl("li", { cls: "molbio-view-connections-item" });
        // Display only the basename of the referenced note ("pUC19", not
        // "Plasmids/pUC19", when the frontmatter wikilink includes a folder).
        const displayLabel = id.split("/").pop()!.replace(/\.md$/i, "") || id;
        const link = li.createEl("a", {
          cls: "molbio-view-connections-link internal-link",
          text: displayLabel,
          attr: {
            href: id,
            title: `Open ${displayLabel}`,
            "data-href": id,
          },
        });
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          this.openPanelLink(id, file.path);
        });
        if (section.label === "Verified by") {
          const reviewFile = this.app.metadataCache.getFirstLinkpathDest(id, file.path);
          if (reviewFile) for (const snapshot of readMsaReviewSnapshots(this.app, reviewFile, {
            path: file.path, fingerprints: referenceFingerprints, evidence: evidenceHashes,
          })) {
            const span = snapshot.reviewedSpan;
            // The verdict's qualifiers, as its label names them.
            const accepted = snapshot.acceptedDifferences ?? 0;
            const readErrors = snapshot.readErrors ?? 0;
            const outside = span ? snapshot.outsideSpanDifferences ?? 0 : 0;
            // The span in the words the Notebook uses: "Insert over 31–215 (185 of 815 bp)".
            const feature = snapshot.reviewedSpanLabel?.match(/^(.*) \d+\.\.\d+$/)?.[1];
            li.createSpan({ text: (span
              ? ` · ${feature && feature !== "reference" ? `${feature} ` : ""}${sangerScopedVerdict("", span, snapshot.reviewedReferenceLength).trimStart()}`
              : " · Whole reference")
              + (accepted ? `, ${accepted} accepted difference${accepted === 1 ? "" : "s"}` : "")
              + (readErrors ? `; ${readErrors} read error${readErrors === 1 ? "" : "s"} recorded` : "")
              + (outside ? `; ${outside} difference${outside === 1 ? "" : "s"} outside the span` : "") });
          }
        }
        if (section.action) {
          const action = li.createEl("button", {
            cls: "molbio-view-connections-action",
            text: section.action,
            attr: { type: "button", "aria-label": `${section.action} for ${displayLabel}: open its review` },
          });
          action.addEventListener("click", () => this.openPanelLink(id, file.path));
        }
      }
      if (section.ids.length > 8) {
        list.createEl("li", {
          cls: "molbio-view-connections-overflow",
          text: `…and ${section.ids.length - 8} more`,
        });
      }
    }

    // detect MSA half-writes. The "Verified by" section above
    // reads the plasmid's `verifications:` list, which is only HALF of the
    // bidirectional link the Mark Verified flow writes (the MSA side is the
    // other half). If step 2 of that flow ever failed (network glitch, an
    // mtime conflict, as above, or a vault-process abort), the MSA carries
    // `built_against: <this-plasmid>` but the plasmid's verifications: list
    // doesn't include it. Without a reverse scan, that asymmetry is invisible
    // here.
    //
    // We scan every md note for `built_against === file.path`, subtract the
    // already-listed MSAs, and render a Repair card if any dangle. The repair
    // action writes the missing reverse-link via writeReverseVerificationLink
    // (the same helper Mark Verified uses), which is idempotent — clicking
    // Repair twice doesn't dupe.
    if (dangling.length > 0) {
      this.renderVerificationRepairCard(file, dangling);
    }
  }

  /**
   * render the "asymmetric verification link" repair card.
   *
   * Surfaces dangling MSA → plasmid pointers (MSAs claiming to verify this
   * plasmid that aren't in the plasmid's `verifications:` list). Triggered
   * only when {@link findDanglingReverseLinks} returns ≥1 path; rendered as
   * a one-line Warning row inside the Connections body with a Repair button.
   *
   * Repair semantics: write the missing reverse-link for each dangling MSA
   * via `writeReverseVerificationLink`. The helper has set-semantics, so
   * clicking Repair twice is a no-op; clicking it during a foreign edit
   * surfaces the SafeProcessConflictError as a notify.warn.
   */
  private renderVerificationRepairCard(file: TFile, danglingMsaPaths: string[]): void {
    const card = this.connectionsBody.createDiv({
      cls: "molbio-view-connections-row molbio-view-connections-row--verification-repair",
      attr: {
        role: "alert",
        "aria-label": "Asymmetric verification links detected",
      },
    });

    const labelRow = card.createDiv({ cls: "molbio-view-connections-label-row" });
    const iconEl = labelRow.createSpan({ cls: "molbio-view-connections-label-icon" });
    setIcon(iconEl, "alert-triangle");
    labelRow.createSpan({
      cls: "molbio-view-connections-label",
      text: "Asymmetric verifications",
    });
    labelRow.createSpan({
      cls: "molbio-view-connections-label-count",
      text: String(danglingMsaPaths.length),
    });

    const msg = card.createDiv({ cls: "molbio-view-connections-repair-msg" });
    const n = danglingMsaPaths.length;
    msg.setText(
      `${n} MSA${n === 1 ? "" : "s"} point${n === 1 ? "s" : ""} at this plasmid but ${n === 1 ? "isn't" : "aren't"} in its verifications list. Repair will append the missing reverse link${n === 1 ? "" : "s"}.`,
    );

    // Show up to 5 dangling MSA names so the user knows what's affected.
    const list = card.createEl("ul", { cls: "molbio-view-connections-list" });
    for (const msaPath of danglingMsaPaths.slice(0, 5)) {
      const li = list.createEl("li", { cls: "molbio-view-connections-item" });
      const displayLabel = msaPath.split("/").pop()!.replace(/\.md$/i, "") || msaPath;
      const link = li.createEl("a", {
        cls: "molbio-view-connections-link internal-link",
        text: displayLabel,
        attr: { href: msaPath, title: `Open ${displayLabel}` },
      });
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        this.openPanelLink(msaPath, file.path);
      });
    }
    if (danglingMsaPaths.length > 5) {
      list.createEl("li", {
        cls: "molbio-view-connections-overflow",
        text: `…and ${danglingMsaPaths.length - 5} more`,
      });
    }

    const btn = card.createEl("button", {
      cls: "molbio-view-connections-repair-btn",
      text: `Repair ${n} link${n === 1 ? "" : "s"}`,
      attr: { title: "Append missing MSA entries to this plasmid's verifications: list" },
    });
    btn.addEventListener("click", () => {
      void this.repairAsymmetricVerifications(file, danglingMsaPaths, btn);
    });
  }

  /**
   * perform the repair. For each dangling MSA path, append it
   * to the plasmid's `verifications:` list via writeReverseVerificationLink
   * (set semantics → idempotent). Snapshots the plasmid's mtime at click
   * time so a concurrent edit aborts the repair instead of clobbering it.
   *
   * On success: re-renders the Connections list so the repaired entries
   * shift from the Repair card to the "Verified by" section.
   */
  private async repairAsymmetricVerifications(
    file: TFile,
    danglingMsaPaths: string[],
    btn: HTMLButtonElement,
  ): Promise<void> {
    btn.setAttribute("disabled", "true");
    const originalText = btn.textContent ?? "";
    btn.setText("Repairing…");

    // Snapshot the plasmid mtime ONCE for the whole repair batch — the writes
    // happen sequentially against the same file and each will bump mtime as
    // it lands. We re-snapshot per-write to avoid the second write tripping
    // its own guard on the bumped mtime from the first.
    let success = 0;
    let failed = 0;
    for (const msaPath of danglingMsaPaths) {
      const expectedMtime = file.stat.mtime;
      try {
        await writeReverseVerificationLink(this.app, file, msaPath, { expectedMtime });
        success += 1;
      } catch (err) {
        failed += 1;
        // Surface the first failure but keep going — partial repair is
        // strictly better than aborting on the first dangle that conflicts.
        notify.warn(
          `Repair failed for ${msaPath.split("/").pop()}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (success > 0) {
      notify.ok(
        `Repaired ${success} verification link${success === 1 ? "" : "s"}${failed > 0 ? ` (${failed} failed)` : ""}.`,
      );
    } else if (failed > 0) {
      notify.error(
        `All ${failed} repair attempts failed.`,
        new Error(`Repair failed for ${failed} of ${danglingMsaPaths.length} MSAs`),
      );
    }

    btn.removeAttribute("disabled");
    btn.setText(originalText);
    // Re-render the Connections list so the repaired entries shift from the
    // Repair card to the "Verified by" section.
    if (this.currentFile?.path === file.path) this.renderConnectionsList(file);
  }

  /**
   * Read the activity log for the displayed file. A refresh or retry can
   * finish before a previous request for the same file.
   */
  private renderActivityList(file: TFile): void {
    const request = ++this.activityRequest;
    const current = () => request === this.activityRequest && this.currentFile?.path === file.path;
    readActivityAsync(this.app, file).then((entries) => {
      if (current()) this.renderActivityEntries(entries);
    }).catch(() => {
      if (!current()) return;
      this.activityHeader.querySelector<HTMLElement>(".molbio-view-features-title")?.setText("Activity");
      this.activityBody.setText("Activity unavailable.");
    });
  }

  /**
   * Render the most recent 15 entries in newest-first order.
   *
   * The header counter ("Activity (12)") reflects the total count, not the
   * displayed count, so the user knows if more entries exist under the fold.
   */
  private renderActivityEntries(entries: readonly ActivityEntry[]): void {
    this.activityBody.empty();

    // Update the header count next to the "Activity" label.
    const titleEl = this.activityHeader.querySelector<HTMLElement>(
      ".molbio-view-features-title",
    );
    if (titleEl) {
      titleEl.setText(
        entries.length === 0 ? "Activity" : `Activity (${entries.length})`,
      );
    }

    if (!this.activityExpanded) return;

    if (entries.length === 0) {
      const empty = this.activityBody.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "activity");
      empty.createEl("p", {
        text: "No activity.",
        cls: "molbio-modal-empty-state-title",
      });
      empty.createEl("p", {
        text: "Add, edit, or delete a feature to start a log.",
        cls: "molbio-modal-empty-state-desc",
      });
      return;
    }

    const list = this.activityBody.createEl("ul", {
      cls: "molbio-view-activity-list",
    });

    const now = Date.now();
    const maxRows = 15;
    for (const entry of entries.slice(0, maxRows)) {
      const li = list.createEl("li", { cls: "molbio-activity-row" });
      li.setAttribute("tabindex", "0");
      li.setAttribute("role", "button");
      li.setAttribute("aria-label", `Inspect activity: ${actionLabel(entry.action)} ${entry.detail}`);
      li.setAttribute("title", this.activityDetailText(entry));
      const showDetail = () => notify.ok(this.activityDetailText(entry));
      li.addEventListener("click", showDetail);
      li.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          showDetail();
        }
      });

      // Glyph column.
      li.createSpan({
        cls: "molbio-activity-glyph",
        text: actionGlyph(entry.action),
      });

      // Main text: action label + detail + provenance.
      const body = li.createSpan({ cls: "molbio-activity-body" });
      body.createSpan({
        cls: "molbio-activity-action",
        text: actionLabel(entry.action),
      });
      if (entry.detail) {
        body.createSpan({
          cls: "molbio-activity-detail",
          text: ` ${entry.detail}`,
        });
      }
      // Provenance suffix — only show when non-user (keeps user rows clean).
      if (entry.by && entry.by !== "user") {
        body.createSpan({
          cls: "molbio-activity-by",
          text: ` · ${activityActorLabel(entry.by)}`,
        });
        li.addClass("molbio-activity-row--agent");
      }

      // Relative time column on the right.
      const time = li.createSpan({
        cls: "molbio-activity-time",
        text: relativeTime(entry.time, now),
      });
      time.setAttribute("title", `${entry.time}${entry.by ? `\nby: ${entry.by}` : ""}`);
    }

    if (entries.length > maxRows) {
      this.activityBody.createDiv({
        cls: "molbio-view-activity-footnote",
        text: `+ ${entries.length - maxRows} older activity entries`,
      });
    }
  }

  /**
   * Append an activity entry for the current file. Safe no-op when there
   * is no current file. Failures are logged to the dev console but never
   * surface to the user because the primary action already succeeded.
   */
  private async logAction(action: string, detail: string): Promise<void> {
    if (!this.currentFile) return;
    // Panel-initiated edits are always "user" — anything coming from an
    // external agent flows through the HTTP bridge and logs itself with
    // "http-bridge" before it reaches the panel.
    await logActivity(this.app, this.currentFile, action, detail, "user");
    // Re-render so the panel shows the new entry right away. The
    // `vault.modify` listener would also trigger this eventually but the
    // metadata cache update has a short delay, so doing it here is snappier.
    if (this.currentFile) this.renderActivityList(this.currentFile);
  }

  private activityDetailText(entry: ActivityEntry): string {
    const parts = [
      `${actionLabel(entry.action)}${entry.detail ? `: ${entry.detail}` : ""}`,
      `time: ${entry.time}`,
      `by: ${activityActorLabel(entry.by || "user")}`,
      entry.metadata?.actorClient ? `client: ${entry.metadata.actorClient}` : null,
      entry.metadata?.operationId ? `operation: ${entry.metadata.operationId}` : null,
      entry.metadata?.targetFeatureId ? `feature: ${entry.metadata.targetFeatureId}` : null,
      entry.metadata?.outputNotePath ? `output: ${entry.metadata.outputNotePath}` : null,
      entry.metadata?.previousCoordinates || entry.metadata?.newCoordinates
        ? `coords: ${entry.metadata?.previousCoordinates ?? "?"} -> ${entry.metadata?.newCoordinates ?? "?"}`
        : null,
      entry.metadata?.resultStatus ? `status: ${entry.metadata.resultStatus}` : null,
    ].filter((part): part is string => part != null);
    return parts.join("\n");
  }

  /**
   * Toggle the highlight on a restriction site. Highlighted sites get a
   * thicker stroke on the SVG tick and a background on the list row.
   */
  private toggleRestrictHighlight(id: string): void {
    if (this.highlightedRestrictId === id) {
      this.highlightedRestrictId = null;
    } else {
      this.highlightedRestrictId = id;
    }
    this.updateRestrictClasses();
  }

  /** Apply the current restriction highlight state to the DOM. */
  private updateRestrictClasses(): void {
    const id = this.highlightedRestrictId;
    if (this.prevHighlightedRestrictId && this.prevHighlightedRestrictId !== id) {
      for (const el of this.restrictEls.get(this.prevHighlightedRestrictId) ?? []) {
        el.classList.remove("is-highlighted");
        if (el.namespaceURI === "http://www.w3.org/1999/xhtml") el.setAttribute("aria-selected", "false");
      }
    }
    if (id) {
      for (const el of this.restrictEls.get(id) ?? []) {
        el.classList.add("is-highlighted");
        if (el.namespaceURI === "http://www.w3.org/1999/xhtml") el.setAttribute("aria-selected", "true");
      }
    }
    this.prevHighlightedRestrictId = id;
  }

  private setRestrictMode(mode: "unique" | "all" | "none"): void {
    if (this.restrictMode === mode) return;
    this.restrictMode = mode;
    // Reset highlight (the old id may not exist in the new mode).
    this.highlightedRestrictId = null;
    this.restrictGeneration++;
    this.updateRestrictModeButtons();
    if (this.currentLayout) {
      void this.rerenderMap(true);
    } else {
      void this.refreshFromActiveLeaf();
    }
  }

  private updateRestrictModeButtons(): void {
    (["unique", "all", "none"] as const).forEach((mode) => {
      const btn = this.restrictModeButtons[mode];
      if (!btn) return;
      const active = this.restrictMode === mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }

  /**
   * Apply a transient "hovered" CSS class mirrored on both the map feature
   * and its corresponding list row. Called from either side — we don't care
   * which one the pointer entered.
   */
  private setHover(id: string | null): void {
    // Diff-based hover via the pre-built selectableEls map avoids repeated
    // full-DOM sweeps on pointer movement.
    if (this.prevHoveredId === id) return;
    const prevId = this.prevHoveredId;
    if (prevId !== null) {
      const prev = this.selectableEls.get(prevId);
      if (prev) {
        for (const el of prev) el.classList.remove("is-hovered");
      }
    }
    if (id !== null) {
      const next = this.selectableEls.get(id);
      if (next) {
        for (const el of next) el.classList.add("is-hovered");
      }
    }
    this.prevHoveredId = id;
    const svg = this.currentSvg ?? this.mapHost?.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg, svg.molbio-linear-rmap-svg");
    if (svg?.isConnected) {
      if (prevId !== null) applyInlineMapInk(svg, undefined, prevId);
      if (id !== null) applyInlineMapInk(svg, undefined, id);
    }
  }

  /**
   * Ensure the shared feature hover card element exists inside the
   * `.molbio-plasmid-container` that render.ts creates on each full render.
   * Called lazily from wireMapClickHandlers so it runs after the container
   * exists in the DOM.
   */
  private ensureFeatureHoverCard(): HTMLElement | null {
    const container = this.mapHost.querySelector<HTMLElement>(
      ".molbio-plasmid-container",
    );
    if (!container) {
      this.featureHoverCard = null;
      return null;
    }

    // If we already have a card and it's still attached to the current
    // container, reuse it.
    if (
      this.featureHoverCard &&
      this.featureHoverCard.parentElement === container
    ) {
      return this.featureHoverCard;
    }

    // Build a new card using safe DOM methods (no innerHTML).
    const card = document.createElement("div");
    card.className = "molbio-feature-hover-card";
    card.id = this.featureHoverCardId;
    card.setAttribute("role", "tooltip");
    card.setAttribute("aria-hidden", "true");
    card.hidden = true;

    const nameEl = document.createElement("div");
    nameEl.className = "molbio-hover-card-name";

    const metaEl = document.createElement("div");
    metaEl.className = "molbio-hover-card-meta";

    const typeEl = document.createElement("span");
    typeEl.className = "molbio-hover-card-type";

    const rangeEl = document.createElement("span");
    rangeEl.className = "molbio-hover-card-range";

    const strandEl = document.createElement("span");
    strandEl.className = "molbio-hover-card-strand";

    const bpEl = document.createElement("span");
    bpEl.className = "molbio-hover-card-bp";

    metaEl.appendChild(typeEl);
    metaEl.appendChild(rangeEl);
    metaEl.appendChild(strandEl);
    metaEl.appendChild(bpEl);
    card.appendChild(nameEl);
    card.appendChild(metaEl);

    container.appendChild(card);
    this.featureHoverCard = card;
    this.featureHoverCardElements = {
      card,
      nameEl,
      typeEl,
      rangeEl,
      strandEl,
      bpEl,
    };
    return card;
  }

  /**
   * Populate and show the feature hover card near the given pointer position.
   * offsetX/offsetY are relative to `.molbio-plasmid-container`.
   */
  private showFeatureHoverCard(
    feature: RenderedFeature,
    offsetX: number,
    offsetY: number,
    accentColor: string,
    owner?: Element | null,
  ): void {
    const card = this.ensureFeatureHoverCard();
    if (!card) return;
    if (this.featureHoverCardOwner && this.featureHoverCardOwner !== owner) {
      this.featureHoverCardOwner.removeAttribute("aria-describedby");
    }
    if (owner) {
      owner.setAttribute("aria-describedby", this.featureHoverCardId);
      this.featureHoverCardOwner = owner;
    } else {
      this.featureHoverCardOwner = null;
    }

    const src = feature.source;
    let els = this.featureHoverCardElements;
    if (!els || els.card !== card) {
      const nameEl = card.querySelector<HTMLElement>(".molbio-hover-card-name");
      const typeEl = card.querySelector<HTMLElement>(".molbio-hover-card-type");
      const rangeEl = card.querySelector<HTMLElement>(".molbio-hover-card-range");
      const strandEl = card.querySelector<HTMLElement>(".molbio-hover-card-strand");
      const bpEl = card.querySelector<HTMLElement>(".molbio-hover-card-bp");
      if (nameEl && typeEl && rangeEl && strandEl && bpEl) {
        els = { card, nameEl, typeEl, rangeEl, strandEl, bpEl };
        this.featureHoverCardElements = els;
      }
    }
    if (!els) return;

    els.nameEl.textContent = src.name;
    els.typeEl.textContent = src.type;
    els.rangeEl.textContent = `${src.start}..${src.end}`;

    // Length in bp — wrap-around aware for origin-spanning features.
    const plasmidLen = this.currentLayout?.plasmid.length ?? 0;
    let len: number;
    if (src.start <= src.end) {
      len = src.end - src.start + 1;
    } else {
      len = plasmidLen - src.start + src.end + 1;
    }
    els.bpEl.textContent = `${len} bp`;

    const strandText = src.strand === -1 ? "←" : src.strand === 0 ? "–" : "→";
    els.strandEl.textContent = strandText;

    this.currentHoverCardContentKey = `${src.name}\0${src.type}\0${src.start}..${src.end}\0${len} bp\0${strandText}`;

    // The card paints the feature colour as an inset bar rather than a
    // 3px border-left, so the hairline outline stays uniform round its
    // 10px corners. See --molbio-hover-card-accent in styles.css.
    card.style.setProperty("--molbio-hover-card-accent", accentColor);
    card.hidden = false;
    card.setAttribute("aria-hidden", "false");
    this.positionFeatureHoverCard(card, offsetX, offsetY);
    card.classList.add("is-visible");
  }

  /** Move the feature hover card to a new pointer position. */
  private repositionFeatureHoverCard(offsetX: number, offsetY: number): void {
    if (!this.featureHoverCard) return;
    this.positionFeatureHoverCard(this.featureHoverCard, offsetX, offsetY);
  }

  private positionFeatureHoverCard(card: HTMLElement, offsetX: number, offsetY: number): void {
    const container = card.parentElement;
    const margin = 8;
    const gap = 14;
    const hostRect = this.mapContainerRect ?? container?.getBoundingClientRect();
    if (hostRect && !this.mapContainerRect) {
      this.mapContainerRect = hostRect;
    }
    const hostWidth = hostRect?.width || container?.clientWidth || this.mapHost.clientWidth || 260;
    const hostHeight = hostRect?.height || container?.clientHeight || this.mapHost.clientHeight || 140;
    const viewportRight = hostRect ? window.innerWidth - hostRect.left - margin : hostWidth - margin;
    const viewportBottom = hostRect ? window.innerHeight - hostRect.top - margin : hostHeight - margin;
    const usableRight = Math.max(margin + 120, Math.min(hostWidth - margin, viewportRight));
    const usableBottom = Math.max(margin + 48, Math.min(hostHeight - margin, viewportBottom));
    const maxCardWidth = Math.max(120, Math.min(260, usableRight - margin));
    const maxCardHeight = Math.max(48, usableBottom - margin);

    const themeSig = document.body?.className ?? "";
    this.hoverCardSizeCache ??= new Map();
    const cached = this.currentHoverCardContentKey
      ? this.hoverCardSizeCache.get(this.currentHoverCardContentKey)
      : undefined;

    let cardWidth: number;
    let cardHeight: number;

    if (
      cached &&
      cached.themeSig === themeSig &&
      cached.maxCardWidth === maxCardWidth &&
      cached.maxCardHeight === maxCardHeight
    ) {
      cardWidth = cached.cardWidth;
      cardHeight = cached.cardHeight;
    } else {
      const maxWStr = `${maxCardWidth}px`;
      const maxHStr = `${maxCardHeight}px`;
      if (card.style.maxWidth !== maxWStr) {
        card.style.maxWidth = maxWStr;
      }
      if (card.style.maxHeight !== maxHStr) {
        card.style.maxHeight = maxHStr;
      }

      cardWidth = Math.min(card.offsetWidth || maxCardWidth, maxCardWidth);
      cardHeight = Math.min(card.offsetHeight || 64, maxCardHeight);

      if (this.currentHoverCardContentKey) {
        this.hoverCardSizeCache.set(this.currentHoverCardContentKey, {
          themeSig,
          maxCardWidth,
          maxCardHeight,
          cardWidth,
          cardHeight,
        });
      }
    }

    const maxLeft = Math.max(margin, usableRight - cardWidth);
    const maxTop = Math.max(margin, usableBottom - cardHeight);

    let left = offsetX + gap;
    if (left > maxLeft) {
      left = offsetX - cardWidth - gap;
    }
    let top = offsetY + gap;
    if (top > maxTop) {
      top = offsetY - cardHeight - gap;
    }

    card.style.left = `${Math.round(Math.max(margin, Math.min(left, maxLeft)))}px`;
    card.style.top = `${Math.round(Math.max(margin, Math.min(top, maxTop)))}px`;
  }

  /** Hide the feature hover card. */
  private hideFeatureHoverCard(): void {
    if (this.featureHoverCard) {
      this.featureHoverCard.classList.remove("is-visible");
      this.featureHoverCard.setAttribute("aria-hidden", "true");
      this.featureHoverCard.hidden = true;
    }
    if (this.featureHoverCardOwner) {
      this.featureHoverCardOwner.removeAttribute("aria-describedby");
      this.featureHoverCardOwner = null;
    }
    this.currentHoverCardContentKey = "";
  }

  private closeFeatureStackPicker(): void {
    this.featureStackPicker?.close();
    this.featureStackPicker = null;
  }

  private allFeatureStackMembers(): FeatureStackMember[] {
    if (!this.currentLayout) return [];
    return sortFeatureStackMembers(
      this.currentLayout.features.map((feature, idx) => ({
        id: feature.id,
        feature: feature.source,
        yamlIndex: feature.yamlIndex,
        color: feature.colorOverride ?? `var(${feature.colorVar})`,
        shape: feature.shape ?? resolveFeatureShape(feature.source),
        source: "map" as const,
      })),
      this.currentLayout.plasmid.length,
    ).map((member, idx) => ({
      ...member,
      id: member.id || featureDisplayId(member.feature, idx),
    }));
  }

  private openFeatureStackPickerForMap(
    members: FeatureStackMember[],
    anchor: HTMLElement | { x: number; y: number },
    selectedId: string | null,
  ): void {
    if (members.length === 0) return;
    this.closeFeatureStackPicker();
    this.hideFeatureHoverCard();
    const initialId = selectedId ?? members[0]?.id ?? null;
    if (initialId) {
      this.selectedIds.clear();
      this.selectedIds.add(initialId);
      this.lastClickedFeatureId = initialId;
      this.updateSelectionClasses();
      this.updateActionBar();
      this.syncSelectedFeatureToSequence(this.featureById.get(initialId) ?? null, "map");
    }
    this.featureStackPicker = openFeatureStackPicker({
      items: members,
      selectedId: initialId,
      anchor,
      container: this.containerEl,
      title: "Overlapping features",
      onSelect: (member) => {
        this.toggleSelection(member.id, {}, "map");
      },
      getActions: (member) => this.featureStackPickerActions(member),
      onClose: () => {
        this.featureStackPicker = null;
      },
    });
  }

  private featureStackPickerActions(member: FeatureStackMember): FeatureStackPickerAction[] {
    const rendered = this.featureById.get(member.id);
    if (!rendered) return [];
    const hasSequence = !!this.currentLayout?.plasmid.sequence;
    return [
      {
        id: "edit",
        label: "Edit",
        onClick: () => this.openEditFeatureModal(rendered),
      },
      {
        id: "reveal",
        label: "Sequence",
        title: "Reveal feature in the linear sequence view",
        onClick: () => {
          void this.revealFeatureInSequence(rendered, true);
        },
      },
      {
        id: "zoom",
        label: "Zoom",
        title: "Zoom the circular map to this feature",
        onClick: () => this.zoomToFeature(rendered.id),
      },
      {
        id: "translate",
        label: "Translate",
        disabled: !hasSequence,
        title: hasSequence ? "Translate this feature" : "No sequence attached to this plasmid.",
        onClick: () => this.handleTranslate(rendered),
      },
      {
        id: "primer",
        label: "Primer",
        disabled: !hasSequence,
        title: hasSequence ? "Create a primer from this feature" : "No sequence attached to this plasmid.",
        onClick: () => this.buildFeatureActionHandlers(rendered)["feature-create-primer"]?.(),
      },
      {
        id: "copy-coords",
        label: "Coords",
        onClick: () => this.copyText(`${rendered.source.start}..${rendered.source.end}`, "Copied coordinates"),
      },
      {
        id: "start-minus",
        label: "S−1",
        title: "Nudge start −1 bp",
        onClick: () => {
          void this.nudgeFeature(rendered, "start", -1);
        },
      },
      {
        id: "start-plus",
        label: "S+1",
        title: "Nudge start +1 bp",
        onClick: () => {
          void this.nudgeFeature(rendered, "start", 1);
        },
      },
      {
        id: "end-minus",
        label: "E−1",
        title: "Nudge end −1 bp",
        onClick: () => {
          void this.nudgeFeature(rendered, "end", -1);
        },
      },
      {
        id: "end-plus",
        label: "E+1",
        title: "Nudge end +1 bp",
        onClick: () => {
          void this.nudgeFeature(rendered, "end", 1);
        },
      },
      {
        id: "delete",
        label: "Delete",
        danger: true,
        onClick: () => {
          void (async () => {
            const accepted = await confirmDialog(this.app, {
              title: "Delete feature?",
              message: featureDeleteMessage(rendered.source),
              confirmText: "Delete",
              cancelText: "Cancel",
              destructive: true,
            });
            if (accepted) void this.handleDelete(rendered);
          })();
        },
      },
    ];
  }

  /**
   * Toggle selection on a feature id with multi-select support.
   * Plain click: select only this feature. Additive clicks toggle membership.
   * Additive (Cmd/Ctrl+click): toggle this feature in/out of the selection set.
   * Range (Shift+click): select all features between lastClickedFeatureId and id.
   */
  private toggleSelection(
    id: string,
    opts?: { additive?: boolean; range?: boolean },
    source: SelectionHandoffSource = "feature-list",
    anchorRow?: HTMLElement | null,
  ): void {
    const additive = opts?.additive ?? false;
    const range = opts?.range ?? false;

    this.lastSelectionSource = source === "map"
      ? (this.currentLayout?.plasmid.topology === "linear" ? "map-linear" : "map-circular")
      : source === "sequence"
        ? "sequence"
        : source === "feature-list"
          ? "feature-table"
          : "external";

    if (range && this.lastClickedFeatureId) {
      // Shift+click: select range by visible DOM row order (respects current sort).
      const rows = Array.from(
        this.featureList.querySelectorAll<HTMLElement>(".molbio-feature-row[data-feature-id]"),
      );
      const rowIds = rows.map((r) => r.getAttribute("data-feature-id") ?? "");
      const lastIdx = rowIds.indexOf(this.lastClickedFeatureId);
      const curIdx = rowIds.indexOf(id);
      if (lastIdx >= 0 && curIdx >= 0) {
        const lo = Math.min(lastIdx, curIdx);
        const hi = Math.max(lastIdx, curIdx);
        if (!additive) this.selectedIds.clear();
        for (let i = lo; i <= hi; i++) {
          this.selectedIds.add(rowIds[i]);
        }
      }
    } else if (additive) {
      // Cmd/Ctrl+click: toggle this feature
      if (this.selectedIds.has(id)) {
        this.selectedIds.delete(id);
      } else {
        this.selectedIds.add(id);
      }
    } else {
      // Plain click: keep a stable single-feature selection so repeated clicks
      // refocus the associated actions instead of dismissing them.
      this.selectedIds.clear();
      this.selectedIds.add(id);
    }
    this.lastClickedFeatureId = id;
    this.updateSelectionClasses();
    const resolvedAnchorRow =
      source === "feature-list"
        ? anchorRow ?? this.featureList?.querySelector<HTMLElement>(`.molbio-feature-row[data-feature-id="${id}"]`) ?? null
        : null;
    this.updateActionBar(resolvedAnchorRow ? { anchorRow: resolvedAnchorRow } : undefined);
    if (this.selectedIds.size === 1 && this.selectedIds.has(id)) {
      this.syncSelectedFeatureToSequence(this.featureById.get(id) ?? null, source);
    }
  }

  private cycleSelectedFeatureStack(direction: 1 | -1): boolean {
    if (!this.currentLayout || this.selectedIds.size !== 1) return false;
    const currentId = [...this.selectedIds][0];
    const stack = featureStackForFeature(
      this.allFeatureStackMembers(),
      currentId,
      this.currentLayout.plasmid.length,
    );
    if (stack.length <= 1) return false;
    const next = cycleFeatureStackMember(stack, currentId, direction);
    if (!next) return false;
    this.selectedIds.clear();
    this.selectedIds.add(next.id);
    this.lastClickedFeatureId = next.id;
    this.updateSelectionClasses();
    this.updateActionBar();
    const rendered = this.featureById.get(next.id);
    if (rendered) {
      this.scrollFeatureRowIntoView(next.id);
      this.syncSelectedFeatureToSequence(rendered, "map");
    }
    notify.ok(`Selected ${next.feature.name} (${stack.findIndex((member) => member.id === next.id) + 1}/${stack.length})`);
    return true;
  }

  /**
   * After a full refresh, check if FeatureSearchModal left a pending feature
   * selection request. If so, apply it: select the feature and zoom to it.
   * The pending state is cleared immediately to prevent re-application on the
   * next refresh triggered by the zoom animation itself.
   */
  private applyPendingFeatureSelection(): void {
    const plugin = this.molbioPlugin();
    if (!plugin?.pendingFeatureSelection) return;
    const pending = plugin.pendingFeatureSelection;
    if (!this.currentFile || !this.currentLayout) return;
    if (pending.filePath !== this.currentFile.path) return;

    // Clear the pending state before acting so we don't loop.
    plugin.pendingFeatureSelection = null;

    // Find the rendered feature by yamlIndex (matches the raw feature index).
    const rendered = this.currentLayout.features.find(
      (f) => f.yamlIndex === pending.featureIndex,
    );
    if (!rendered) return;

    // Clear other selections and select this feature.
    this.selectedIds.clear();
    this.selectedIds.add(rendered.id);
    this.lastClickedFeatureId = rendered.id;
    this.updateSelectionClasses();
    this.updateActionBar();
    this.syncSelectedFeatureToSequence(rendered, "jump");

    // Zoom to the feature using the existing animation.
    this.zoomToFeature(rendered.id);
  }

  /**
   * Animate the viewport to center on the given feature at ~2.5× zoom.
   * Called on feature row double-click or feature arc double-click to
   * "focus" the map on a specific feature. Computes the feature's
   * midpoint angle, maps it to a point on the feature ring, and solves
   * for the viewport pan that centers that point.
   *
   * The transition uses a 300ms ease-out cubic tween. Only the SVG viewBox
   * attribute is updated each frame; a full re-render happens only on the
   * final frame so labels reflow at the new zoom level.
   *
   * Pass featureId = null to animate back to DEFAULT_VIEWPORT.
   */
  private zoomToFeature(featureId: string | null): void {
    if (!this.currentLayout || this.currentLayout.plasmid.topology !== "circular") return;

    // Cancel any in-flight animation before starting a new one.
    if (this.zoomAnimationId !== 0) {
      cancelAnimationFrame(this.zoomAnimationId);
      this.zoomAnimationId = 0;
    }

    // A jump is not a pan: the names are placed again for where it lands, whatever view a redraw on the way held.
    const land = () => {
      if (this.fitFrame) this.fitFrame[2] = undefined;
      void this.rerenderMap(true);
    };
    const { extents } = this.currentLayout;
    let targetVp: { scale: number; panX: number; panY: number };

    if (featureId === null) {
      // Animate back to the default viewport.
      targetVp = { ...DEFAULT_VIEWPORT };
    } else {
      const feature = this.currentLayout.features.find((f) => f.id === featureId);
      if (!feature) return;
      // Asked from the Features list, the map can be scrolled out of the panel: show it, or the jump goes unseen.
      this.mapHost.scrollIntoView?.({ block: "nearest" });

      const plasmid = this.currentLayout.plasmid;
      const { cx, cy } = this.currentLayout.center;

      const spanBp = feature.source.end >= feature.source.start
        ? feature.source.end - feature.source.start + 1
        : plasmid.length - feature.source.start + 1 + feature.source.end;
      const midBp = feature.source.start + spanBp / 2;
      const theta = bpToAngle(midBp, plasmid.length);

      // Target point on the feature ring (~70% of half the map diagonal from center).
      const ringRadius = Math.min(extents.width, extents.height) * 0.35;
      const tx = cx + ringRadius * Math.cos(theta);
      const ty = cy + ringRadius * Math.sin(theta);

      // Solve for pan such that (tx, ty) is at the center of the new viewBox at scale 2.5.
      const scale = 2.5;
      const vbW = extents.width / scale;
      const vbH = extents.height / scale;
      const vbX = tx - vbW / 2;
      const vbY = ty - vbH / 2;
      const panX = vbX - extents.minX - (extents.width - vbW) / 2;
      const panY = vbY - extents.minY - (extents.height - vbH) / 2;

      targetVp = { scale, panX, panY };
    }

    const duration = 300; // ms

    if (prefersReducedMotion()) {
      this.viewport = targetVp;
      const svg = this.mapHost.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
      if (svg) {
        svg.setAttribute("viewBox", computeViewBox(this.currentLayout.extents, this.viewport));
        const overlay = this.mapHost.querySelector<HTMLElement>(".molbio-zoom-indicator-overlay");
        if (overlay) {
          updateMapZoomIndicator(overlay, this.viewport.scale);
        }
      }
      land();
      return;
    }

    const startVp = { ...this.viewport };
    const startTime = performance.now();
    // Snapshot the layout extents for the animation closure (re-render may swap currentLayout).
    const animExtents = this.currentLayout.extents;

    const animate = (now: number): void => {
      // A resize on the way laid the map out in other units: start the jump again from where it is.
      if (this.currentLayout?.extents.width !== animExtents.width) return this.zoomToFeature(featureId);
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / duration);
      // Ease-out cubic: smooth deceleration into the target.
      const ease = 1 - Math.pow(1 - t, 3);

      this.viewport = {
        scale: startVp.scale + (targetVp.scale - startVp.scale) * ease,
        panX: startVp.panX + (targetVp.panX - startVp.panX) * ease,
        panY: startVp.panY + (targetVp.panY - startVp.panY) * ease,
      };

      // Update the SVG viewBox directly on each animation frame, matching drag-pan,
      // and rebuild the full layout only on the final frame.
      const svg = this.mapHost.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
      if (svg) {
        svg.setAttribute("viewBox", computeViewBox(animExtents, this.viewport));
        // Update the HTML zoom overlay text if present.
        const overlay = this.mapHost.querySelector<HTMLElement>(".molbio-zoom-indicator-overlay");
        if (overlay) {
          updateMapZoomIndicator(overlay, this.viewport.scale);
        }
      }

      if (t < 1) {
        this.zoomAnimationId = requestAnimationFrame(animate);
      } else {
        this.zoomAnimationId = 0;
        // Final frame: full re-render so labels reflow at the new zoom level.
        land();
      }
    };

    this.zoomAnimationId = requestAnimationFrame(animate);
  }

  /**
   * Yield this companion sidebar into a compact single-card handoff while an
   * on-screen Workbench tab already shows the exact same plasmid file, avoiding
   * a duplicate circular map and feature list. Preserves all saved section
   * collapse preferences and restores the full panel immediately when focus
   * moves to a Markdown note or another construct.
   */
  private syncWorkflowDockHandoff(): void {
    const activeViewType = focusedView(this.app)?.getViewType?.();
    if (activeViewType === "markdown") this.markdownOwnerActive = true;
    else if (activeViewType === VIEW_TYPE_MOLECULAR_WORKBENCH || activeViewType === "empty") {
      this.markdownOwnerActive = false;
    }
    const path = this.currentFile?.path ?? null;
    if (
      this.forceShowDespiteWorkbenchPath
      && !isFileShownInWorkbench(this.app, this.forceShowDespiteWorkbenchPath)
    ) {
      this.forceShowDespiteWorkbenchPath = null;
    }
    const shownInWorkbench = Boolean(path && isFileShownInWorkbench(this.app, path));
    const hasOwnedCard = Boolean(this.currentLayout?.plasmid && this.workbenchOwnedCard);
    const yielded = hasOwnedCard
      && shownInWorkbench
      && !this.markdownOwnerActive
      && this.forceShowDespiteWorkbenchPath !== path
      && !this.linkedPickerEl;
    const wasYielded = this.yieldedToWorkbench;
    this.yieldedToWorkbench = yielded;
    this.contentEl.classList.toggle("molbio-view--in-workbench", yielded);
    const handoff = this.workflowDockHandoff;
    if (handoff) {
      handoff.classList.toggle("molbio-workflow-dock-summary--hidden", shownInWorkbench);
    }
    if (wasYielded && !yielded && this.mapExpanded && this.currentLayout) {
      if (isPanelContainerShown(this.containerEl)) {
        void this.rerenderMap(true);
      } else {
        this.pendingHiddenEditorRefresh = true;
      }
    }
  }

  /** Record whether a Markdown note owned focus before revealing this sidebar panel. */
  public setMarkdownOwnerActive(active: boolean): void {
    this.markdownOwnerActive = active;
  }

  /** Move keyboard focus to the restored side preview map or first visible control. */
  private focusSidePreviewTarget(): boolean {
    const exclude = this.mapExpanded
      ? ".molbio-view-workbench-owned, .molbio-workflow-dock-summary--hidden"
      : ".molbio-view-workbench-owned, .molbio-workflow-dock-summary--hidden, .molbio-view-map-host";
    if (this.mapExpanded && this.mapHost) {
      if (tryFocusElement(this.currentSvg, exclude)) return true;
      if (focusFirstIn(this.mapHost, "[data-map-navigation-action]:not(:disabled), button:not(:disabled), [tabindex='0']", exclude)) {
        return true;
      }
    }
    for (const candidate of [this.linearViewBtn, this.connectionsBtn, this.mapToggleBtn]) {
      if (tryFocusElement(candidate, exclude)) return true;
    }
    return focusFirstIn(this.contentEl, undefined, exclude) || tryFocusElement(this.contentEl, exclude);
  }

  private renderWorkflowDock(): void {
    this.workflowDock.empty();
    this.workflowDockHandoff = null;
    this.workbenchOwnedCard = null;
    const plasmid = this.currentLayout?.plasmid ?? null;
    this.workflowDock.classList.toggle("molbio-workflow-dock--empty", !plasmid);
    if (!plasmid) {
      this.workflowDock.classList.remove("is-collapsed");
      this.yieldedToWorkbench = false;
      this.contentEl.classList.remove("molbio-view--in-workbench");
    }

    if (!plasmid) {
      return;
    }

    const ownedCard = this.workflowDock.createDiv({
      cls: "molbio-view-workbench-owned",
    });
    this.workbenchOwnedCard = ownedCard;
    ownedCard.createEl("p", {
      cls: "molbio-view-workbench-owned-title",
      text: "This plasmid is open in the Molecular Workbench",
    });
    ownedCard.createEl("p", {
      cls: "molbio-view-workbench-owned-desc",
      text: "Close this panel to reclaim space, or switch to a Markdown note to use it as a note companion.",
    });
    const ownedActions = ownedCard.createDiv({ cls: "molbio-view-workbench-owned-actions" });
    const focusWorkbenchBtn = ownedActions.createEl("button", {
      cls: "mod-cta molbio-view-workbench-owned-btn",
      text: "Focus Workbench",
      attr: { type: "button" },
    });
    focusWorkbenchBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this.currentFile) {
        void focusMolecularWorkbenchFile(this.app, this.currentFile);
      }
    });
    const closePanelBtn = ownedActions.createEl("button", {
      cls: "molbio-view-workbench-owned-btn",
      text: "Close panel",
      attr: { type: "button" },
    });
    closePanelBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const wbLeaf = resolveVisibleWorkbenchLeaf(this.app, this.currentFile?.path ?? null);
      this.leaf.detach();
      returnFocusToWorkbenchLeaf(this.app, wbLeaf);
    });
    const previewAnywayBtn = ownedCard.createEl("button", {
      cls: "molbio-view-workbench-owned-link",
      text: "Show side preview anyway",
      attr: { type: "button" },
    });
    previewAnywayBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const path = this.currentFile?.path ?? null;
      if (!path) return;
      this.forceShowDespiteWorkbenchPath = path;
      this.syncWorkflowDockHandoff();
      this.focusSidePreviewTarget();
    });

    const ctx = this.buildActionContext();
    const summary = this.workflowDock.createDiv({
      cls: "molbio-workflow-dock-summary molbio-workflow-dock-summary--handoff",
    });
    this.workflowDockHandoff = summary;
    summary.createEl("strong", {
      cls: "molbio-workflow-dock-title",
      text: "Molecular workbench",
    });
    summary.createSpan({
      cls: "molbio-workflow-dock-meta",
      text: `${plasmid.length.toLocaleString()} bp · ${plasmid.topology}`,
    });
    summary.createEl("p", {
      cls: "molbio-workflow-dock-guidance",
      text: "Use the full canvas for map, sequence, alignment, and construct work.",
    });

    const launchAction = WORKFLOW_DOCK_ACTIONS.find(
      (action) => action.id === "open-molecular-workbench",
    );
    if (launchAction) {
      renderWorkbenchActionButton(
        summary,
        { ...launchAction, label: "Open molecular workbench", tone: "primary" },
        ctx,
        {
          compact: true,
          showDescription: false,
          nativeTitle: true,
          extraClass: "molbio-workflow-dock-launch",
        },
      );
    }
    this.syncWorkflowDockHandoff();

    const dockExpanded = this.workflowDockExpanded !== false;
    const commandCenterId = `${this.viewDomId ?? "molbio-view"}-workflow-dock`;
    const dockHeader = this.workflowDock.createDiv({ cls: "molbio-workflow-dock-header" });
    dockHeader.createDiv({
      cls: "molbio-workflow-stage-title",
      text: "Next",
    });
    const dockToggle = dockHeader.createEl("button", {
      cls: "molbio-view-legend-toggle",
      attr: {
        type: "button",
        "aria-expanded": String(dockExpanded),
        "aria-controls": commandCenterId,
      },
    });
    this.setSectionChevronIcon(dockToggle, dockExpanded);
    this.setHeaderActionTooltip(
      dockToggle,
      dockExpanded ? "Collapse next actions" : "Expand next actions",
    );
    dockToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const nextExpanded = this.workflowDockExpanded === false;
      this.workflowDockExpanded = nextExpanded;
      this.setSectionChevronIcon(dockToggle, nextExpanded);
      dockToggle.setAttribute("aria-expanded", String(nextExpanded));
      this.setHeaderActionTooltip(
        dockToggle,
        nextExpanded ? "Collapse next actions" : "Expand next actions",
      );
      this.workflowDock.classList.toggle("is-collapsed", !nextExpanded);
      this.savePanelSectionStates();
    });

    const commandCenter = this.workflowDock.createDiv({ cls: "molbio-command-center" });
    commandCenter.id = commandCenterId;
    this.renderNextWorkflowSection(commandCenter, ctx);

    const more = commandCenter.createEl("button", {
      cls: "molbio-workflow-dock-more",
      text: "Browse all actions…",
      attr: {
        type: "button",
        title: "Open the searchable catalog of MolBio actions",
        "aria-label": "Browse all actions…: Browse all MolBio actions",
      },
    });
    more.addEventListener("click", () => {
      import("./all-actions-modal").then(({ openAllActionsModal }) => {
        openAllActionsModal(this.app, this.currentFile);
      }).catch(() => {
        notify.warn("All actions is not available");
      });
    });
    this.workflowDock.classList.toggle("is-collapsed", !dockExpanded);
  }

  private renderNextWorkflowSection(parent: HTMLElement, ctx: ActionContext): void {
    const actions = this.nextWorkflowActions(ctx)
      .filter((action) => action.id !== "open-molecular-workbench")
      .slice(0, 3);
    const section = parent.createDiv({ cls: "molbio-workflow-stage molbio-workflow-stage--next" });
    section.createEl("p", {
      cls: "molbio-command-center-note molbio-sr-only",
      text: this.currentLayout?.plasmid
        ? "Focused actions for the current construct. Use the full grid when you want every tool at once."
        : "Start with a pasted sequence or import a record, then the dock will follow the active construct.",
    });
    const grid = section.createDiv({ cls: "molbio-workflow-stage-grid molbio-workflow-stage-grid--next" });
    for (const action of actions) {
      renderWorkbenchActionButton(grid, action, ctx, {
        compact: true,
        showDescription: true,
        extraClass: "molbio-workflow-stage-btn",
      });
    }
  }

  private nextWorkflowActions(ctx: ActionContext): typeof WORKFLOW_DOCK_ACTIONS {
    const byId = new Map(WORKFLOW_DOCK_ACTIONS.map((action) => [action.id, action]));
    const plasmid = this.currentLayout?.plasmid;
    const preferredIds: WorkbenchActionId[] = !plasmid
      ? ["create-plasmid", "import-genbank", "import-fasta", "open-library"]
      : !plasmid.sequence
        ? ["import-sequence-into-note", "add-feature", "open-notebook-index", "sync-plasmid-metadata"]
        : this.currentLayout?.features.length === 0
          ? ["auto-annotate", "add-feature", "simulate-digest", "design-primers", "open-notebook-index"]
          : ["add-feature", "simulate-digest", "design-primers", "export-genbank", "open-notebook-index"];
    const selected = new Set<WorkbenchActionId>();
    const addAvailable = (id: WorkbenchActionId): boolean => {
      const action = byId.get(id);
      if (!action || selected.has(id)) return false;
      const availability = action.availability?.(ctx) ?? { enabled: true };
      if (!availability.enabled || availability.visible === false) return false;
      selected.add(id);
      return true;
    };
    for (const id of preferredIds) addAvailable(id);
    if (selected.size < 4) {
      for (const action of WORKFLOW_DOCK_ACTIONS) {
        if (selected.size >= 4) break;
        addAvailable(action.id);
      }
    }
    return WORKFLOW_DOCK_ACTIONS.filter((action) => selected.has(action.id));
  }

  private getSelectedRenderedFeature(): RenderedFeature | null {
    if (!this.currentLayout || this.selectedIds.size !== 1) return null;
    const selectedId = [...this.selectedIds][0];
    return this.currentLayout.features.find((feature) => feature.id === selectedId) ?? null;
  }

  private buildActionContext(selectedFeature?: RenderedFeature | null): ActionContext {
    const feature = selectedFeature ?? this.getSelectedRenderedFeature();
    return {
      app: this.app,
      currentFile: this.currentFile,
      currentPlasmid: this.currentLayout?.plasmid ?? null,
      selectedFeature: feature?.source ?? null,
      selectedFeatures: this.currentLayout
        ? this.currentLayout.features
            .filter((entry) => this.selectedIds.has(entry.id))
            .map((entry) => entry.source)
        : [],
      localHandlers: feature ? this.buildFeatureActionHandlers(feature) : {},
      sourcePlasmidView: this,
    };
  }

  private buildFeatureActionHandlers(
    feature: RenderedFeature,
  ): Partial<Record<WorkbenchActionId, () => void>> {
    return {
      "feature-find-sequence": () => {
        void this.revealFeatureInSequence(feature, true);
      },
      "feature-create-primer": () => {
        const seq = this.currentLayout ? featureSequence(this.currentLayout.plasmid, feature.source) : null;
        if (!seq) {
          notify.warn("No sequence attached. Add a sequence to the plasmid code block in your note.");
          return;
        }
        void import("./create-primer-modal")
          .then(({ CreatePrimerFromSelectionModal }) => {
            new CreatePrimerFromSelectionModal({
              app: this.app,
              sequence: seq,
              defaultName: `${feature.source.name}_primer`,
              defaultStrand: feature.source.strand === -1 ? "reverse" : "forward",
            }).open();
          })
          .catch((error) => notify.error("Create primer", error));
      },
      "feature-copy-sequence": () => this.handleCopySequence(feature),
      "feature-translate": () => this.handleTranslate(feature),
      "feature-create-rc-note": () => {
        void this.createReverseComplementFeatureNote(feature);
      },
      "feature-structure": () => {
        if (!this.currentLayout) return;
        // lazy load StructureModal.
        const layout = this.currentLayout;
        void (async () => {
          const { StructureModal } = await import("./structure-modal");
          new StructureModal({
            app: this.app,
            feature: feature.source,
            plasmid: layout.plasmid,
          }).open();
        })();
      },
      "feature-zoom-map": () => this.zoomToFeature(feature.id),
      "feature-edit": () => this.openEditFeatureModal(feature),
      "feature-duplicate": () => {
        void this.handleDuplicateFeature(feature);
      },
      "feature-delete": () => {
        void (async () => {
          const accepted = await confirmDialog(this.app, {
            title: "Delete feature?",
            message: featureDeleteMessage(feature.source),
            confirmText: "Delete",
            cancelText: "Cancel",
            destructive: true,
          });
          if (accepted) void this.handleDelete(feature);
        })();
      },
    };
  }

  private syncSelectedFeatureToSequence(
    feature: RenderedFeature | null,
    source: SelectionHandoffSource,
  ): void {
    if (!feature || !this.currentFile) return;
    dispatchSelectionHandoff({
      kind: "feature",
      source,
      filePath: this.currentFile.path,
      featureId: feature.id,
      yamlIndex: feature.yamlIndex,
      feature: {
        id: feature.source.id,
        name: feature.source.name,
        start: feature.source.start,
        end: feature.source.end,
        strand: feature.source.strand,
        type: feature.source.type,
      },
    });
  }

  private async revealFeatureInSequence(
    feature: RenderedFeature,
    ensureLinearView = false,
  ): Promise<void> {
    const dispatch = () => this.syncSelectedFeatureToSequence(feature, "sequence");
    if (!ensureLinearView) {
      dispatch();
      return;
    }
    await this.openLinearView();
    window.setTimeout(dispatch, 150);
  }

  private getPanelScrollContainer(): HTMLElement | null {
    if (this.contentEl && (this.contentEl.scrollHeight > this.contentEl.clientHeight || this.contentEl.scrollTop > 0)) {
      return this.contentEl;
    }
    if (this.containerEl && (this.containerEl.scrollHeight > this.containerEl.clientHeight || this.containerEl.scrollTop > 0)) {
      return this.containerEl;
    }
    return this.contentEl ?? this.containerEl ?? null;
  }

  private clearUserSelection(): void {
    // Capture whether anything was selected or banded before clearing so we
    // only broadcast a clear handoff when state actually changed.
    const hadSelection =
      this.selectedIds.size > 0 || this.lastClickedFeatureId !== null || this.rangeBandEl !== null;
    this.selectedIds.clear();
    this.lastClickedFeatureId = null;
    this.updateSelectionClasses();
    this.updateActionBar();
    // Dismiss any transient range band and propagate the deselect to synced
    // views. Receivers clear idempotently and never re-dispatch.
    this.clearRangeBand();
    if (hadSelection && this.currentFile) {
      dispatchSelectionHandoff({
        kind: "clear",
        source: "map",
        filePath: this.currentFile.path,
      });
    }
  }

  private setSectionChevronIcon(btn: HTMLElement, expanded: boolean): void {
    const iconName = expanded ? "chevron-down" : "chevron-right";
    btn.empty();
    setIcon(btn, iconName);
    btn.dataset.sectionIcon = iconName;
  }

  private setMapExpanded(expanded: boolean, persist = true): void {
    const next = Boolean(expanded);
    const wasExpanded = this.mapExpanded !== false;
    this.mapExpanded = next;
    if (this.mapToggleBtn) {
      this.setSectionChevronIcon(this.mapToggleBtn, next);
      this.mapToggleBtn.setAttribute("aria-expanded", String(next));
      this.setHeaderActionTooltip(
        this.mapToggleBtn,
        next ? "Collapse plasmid map" : "Expand plasmid map",
      );
    }
    this.mapCard?.classList.toggle("is-map-collapsed", !next);
    if (persist) this.savePanelSectionStates();
    if (!wasExpanded && next) {
      void this.rerenderMap(true);
    }
  }

  private setActionBarExpanded(expanded: boolean, persist = true): void {
    const next = Boolean(expanded);
    this.actionBarExpanded = next;
    this.actionBar?.classList.toggle("is-actions-collapsed", !next);
    const collapseBtn = this.actionBar?.querySelector<HTMLButtonElement>(".molbio-action-collapse-btn");
    if (collapseBtn) {
      this.setSectionChevronIcon(collapseBtn, next);
      collapseBtn.setAttribute("aria-expanded", String(next));
      this.setHeaderActionTooltip(
        collapseBtn,
        next ? "Collapse feature actions" : "Expand feature actions",
      );
    }
    if (persist) this.savePanelSectionStates();
  }

  private appendActionHeaderControls(header: HTMLElement): void {
    const expanded = this.actionBarExpanded !== false;
    const controls = header.createDiv({ cls: "molbio-action-header-controls" });
    const collapseBtn = controls.createEl("button", {
      cls: "molbio-view-legend-toggle molbio-action-collapse-btn",
      attr: {
        type: "button",
        "aria-expanded": String(expanded),
      },
    });
    this.setSectionChevronIcon(collapseBtn, expanded);
    this.setHeaderActionTooltip(
      collapseBtn,
      expanded ? "Collapse feature actions" : "Expand feature actions",
    );
    collapseBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.setActionBarExpanded(this.actionBarExpanded === false);
    });

    const clearBtn = controls.createEl("button", {
      cls: "molbio-view-legend-toggle molbio-action-clear-btn",
      attr: {
        type: "button",
      },
    });
    setIcon(clearBtn, "x");
    clearBtn.dataset.sectionIcon = "x";
    this.setHeaderActionTooltip(clearBtn, "Clear selection");
    clearBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const originId = this.lastClickedFeatureId;
      const hadFocus = clearBtn.ownerDocument.activeElement === clearBtn;
      this.clearUserSelection();
      if (!hadFocus) return;
      // Clearing hides the action bar along with this button; keep keyboard
      // focus in the panel, on the feature row the selection came from.
      const rows = originId !== null && this.featuresExpanded && this.featureListItems
        ? Array.from(this.featureListItems.querySelectorAll<HTMLElement>("li.molbio-feature-row"))
        : [];
      const row = rows.find((li) => li.dataset.featureId === originId && li.style.display !== "none");
      (row ?? this.contentEl).focus({ preventScroll: true });
    });
  }

  /**
   * Refresh the action bar based on the current selection. When something
   * is selected, show the feature summary + action buttons split into safe
   * and destructive groups. When nothing is selected, hide the bar entirely.
   */
  private updateActionBar(opts?: { anchorRow?: HTMLElement | null }): void {
    const scroller = this.getPanelScrollContainer();
    const anchorRow = opts?.anchorRow ?? null;
    let shouldAnchor = false;
    let anchorEl: HTMLElement | null = anchorRow;
    if (scroller && this.actionBar && this.featureList) {
      if (anchorRow) {
        shouldAnchor = true;
      } else if (scroller.scrollTop > 0) {
        const scrollerRect = scroller.getBoundingClientRect();
        const refEl = this.mapCard ?? this.actionBar;
        const refRect = refEl.getBoundingClientRect();
        if (scrollerRect.height > 0 && refRect.height > 0 && refRect.bottom <= scrollerRect.top + 4) {
          shouldAnchor = true;
          anchorEl = this.featureHeader ?? this.featureList;
        }
      }
    }
    const beforeAnchorRect = shouldAnchor && anchorEl ? anchorEl.getBoundingClientRect() : null;
    const beforeAnchorMeasured = Boolean(
      beforeAnchorRect && (beforeAnchorRect.height > 0 || beforeAnchorRect.width > 0),
    );
    const beforeAnchorTop = beforeAnchorRect ? beforeAnchorRect.top : 0;
    const beforeBarHeight = shouldAnchor ? this.actionBar.offsetHeight : 0;

    const adjustScroll = (): void => {
      if (!shouldAnchor || !scroller) return;
      const afterAnchorRect = anchorEl ? anchorEl.getBoundingClientRect() : null;
      const afterAnchorMeasured = Boolean(
        afterAnchorRect && (afterAnchorRect.height > 0 || afterAnchorRect.width > 0),
      );
      const anchorDelta = afterAnchorRect ? afterAnchorRect.top - beforeAnchorTop : 0;
      const barDelta = this.actionBar.offsetHeight - beforeBarHeight;
      // When the layout engine measures the anchor row, trust anchorDelta alone
      // (a 0 delta means native scroll anchoring already held it in place).
      const delta = beforeAnchorMeasured && afterAnchorMeasured ? anchorDelta : barDelta;
      if (Math.abs(delta) >= 0.5) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
      }
    };

    // ── Decide visibility first, before touching the DOM ────────────────────
    if (this.currentLayout == null || this.selectedIds.size === 0) {
      this.actionBar.hide();
      // Clear the key so the next non-empty selection always rebuilds.
      this.lastActionBarKey = null;
      adjustScroll();
      return;
    }
    this.actionBar.show();
    this.actionBar.classList.toggle("is-actions-collapsed", this.actionBarExpanded === false);

    // ── Early-exit when the selection set is identical to last render ─────────
    // Sorting the ids ensures that different insertion orders for the same set
    // produce the same key.
    const key = [...this.selectedIds].sort().join(",");
    if (key === this.lastActionBarKey) {
      adjustScroll();
      return;
    }

    // ── Rebuild inner content synchronously to avoid blank frames ────────────
    let inner = this.actionBar.querySelector<HTMLElement>(
      ".molbio-action-bar-content",
    );
    if (!inner) {
      inner = this.actionBar.createDiv({ cls: "molbio-action-bar-content" });
    } else {
      inner.replaceChildren();
    }
    this._populateActionBar(inner);
    // Record the key only after we have committed to a rebuild.
    this.lastActionBarKey = key;
    adjustScroll();
  }

  /** Populate the action bar inner wrapper with the current selection state. */
  private _populateActionBar(container: HTMLElement): void {

    // ── Multi-select bar (2+ features) ────────────────────────────────────
    if (this.selectedIds.size > 1) {
      const multiHeader = container.createDiv({ cls: "molbio-action-header" });
      multiHeader.createSpan({
        cls: "molbio-action-name",
        text: `${this.selectedIds.size} features selected`,
      });
      this.appendActionHeaderControls(multiHeader);

      const multiRow = container.createDiv({
        cls: "molbio-action-buttons molbio-action-primary-row molbio-view-selection-toolbar",
      });

      // Copy names button
      const copyNamesBtn = multiRow.createEl("button", {
        cls: "molbio-action-btn",
        text: "Copy names",
      });
      copyNamesBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!this.currentLayout) return;
        const names = [...this.selectedIds]
          .map((id) => this.currentLayout!.features.find((f) => f.id === id)?.source.name ?? "")
          .filter(Boolean)
          .join(", ");
        this.copyText(names, `Copied ${this.selectedIds.size} feature names`);
      });

      // Bulk delete button (two-click confirmation)
      let bulkDeletePending = false;
      let bulkDeleteTimer: number | null = null;
      const resetBulkDelete = (btn: HTMLButtonElement) => {
        bulkDeletePending = false;
        btn.setText(`Delete ${this.selectedIds.size}`);
        btn.removeClass("is-armed");
        if (bulkDeleteTimer !== null) {
          window.clearTimeout(bulkDeleteTimer);
          bulkDeleteTimer = null;
        }
      };
      const bulkDeleteBtn = multiRow.createEl("button", {
        cls: "molbio-action-btn molbio-action-btn-danger",
        text: `Delete ${this.selectedIds.size}`,
      });
      bulkDeleteBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!bulkDeletePending) {
          bulkDeletePending = true;
          bulkDeleteBtn.setText("Click again to confirm");
          bulkDeleteBtn.addClass("is-armed");
          bulkDeleteTimer = window.setTimeout(() => resetBulkDelete(bulkDeleteBtn), 3000);
          return;
        }
        resetBulkDelete(bulkDeleteBtn);
        void this.handleBulkDelete();
      });

      return;
    }

    // ── Single-select bar ─────────────────────────────────────────────────
    const feature = this.getSelectedRenderedFeature();
    if (!feature) {
      this.actionBar.hide();
      return;
    }

    const header = container.createDiv({
      cls: "molbio-action-header molbio-view-selection-header",
    });
    const swatch = header.createSpan({ cls: "molbio-action-swatch" });
    swatch.style.background = feature.colorOverride
      ? feature.colorOverride
      : `var(${colorVarForType(feature.source.type)})`;

    header.createSpan({
      cls: "molbio-action-name",
      text: feature.source.name,
    });
    header.createSpan({
      cls: "molbio-view-selection-type",
      text: prettyType(feature.source.type),
    });

    // Strand + sequence status chips sit in the header next to the
    // feature title, so they describe the inspected feature in context
    // instead of floating as unlabeled chips below the Delete button.
    const strandLabel =
      feature.source.strand === 1
        ? "Forward"
        : feature.source.strand === -1
          ? "Reverse"
          : "Neutral";
    const strandChip = header.createSpan({
      cls: "molbio-view-selection-meta-item molbio-view-selection-header-chip",
      text: strandLabel,
    });
    strandChip.setAttribute(
      "title",
      `Strand orientation: ${strandLabel.toLowerCase()}`,
    );
    if (this.currentLayout?.plasmid.sequence) {
      const seqChip = header.createSpan({
        cls: "molbio-view-selection-meta-item molbio-view-selection-header-chip",
        text: "Sequence ready",
      });
      seqChip.setAttribute(
        "title",
        "A nucleotide sequence is attached — sequence-dependent actions are available.",
      );
    }

    const lengthBp =
      feature.source.end >= feature.source.start
        ? feature.source.end - feature.source.start + 1
        : feature.source.end +
          (this.currentLayout!.plasmid.length - feature.source.start) +
          1;

    const variantLabel = autoAnnotateVariantLabel(feature.source.notes);
    if (variantLabel) header.createSpan({
      cls: "molbio-view-selection-meta-item molbio-view-selection-header-chip",
      text: variantLabel,
      attr: { title: `Auto-annotate variant: ${variantLabel}` },
    });

    header.createSpan({
      cls: "molbio-action-coords",
      text: `${feature.source.start}..${feature.source.end} ${strandLabel} · ${lengthBp} bp`,
    });
    this.appendActionHeaderControls(header);

    const toolbar = container.createDiv({
      cls: "molbio-action-buttons molbio-view-selection-toolbar",
    });
    const ctx = this.buildActionContext(feature);
    // The action list is split into two groups so the feature-inspector Delete
    // is visually quarantined from the read-only actions (Copy seq,
    // Translate, Zoom map, etc.): safe actions first, then a thin divider, then
    // destructive actions (those with `tone: "danger"`). The divider is a
    // non-button element so keyboard navigation skips it; the stylesheet
    // paints the hairline.
    const safeActions = FEATURE_INSPECTOR_ACTIONS.filter((a) => a.tone !== "danger");
    const dangerActions = FEATURE_INSPECTOR_ACTIONS.filter((a) => a.tone === "danger");
    for (const action of safeActions) {
      const btn = renderWorkbenchActionButton(toolbar, action, ctx, {
        compact: true,
        extraClass: "molbio-view-selection-btn",
      });
      // When an action is disabled in the inspector toolbar, a slightly
      // lighter label color is visually identical to enabled siblings and
      // leaves the user clicking and getting silence. So we stamp a
      // visible disabled affordance: switch the cursor to "not-allowed"
      // and paint a dashed border so the affordance reads as "blocked,
      // not subtle". The dim itself is left to the `.molbio-workbench-btn:
      // disabled` CSS rule (an inline opacity stamp here would shadow that
      // rule's vetted 0.6 contrast value with a hard-coded 0.5). The
      // explanatory tooltip + aria-describedby are already wired by
      // renderWorkbenchActionButton via `availability.reason`.
      if (btn.disabled) {
        btn.addClass("molbio-view-selection-btn--blocked");
      }
    }
    if (dangerActions.length > 0) {
      // Thin separator (decorative, aria-hidden) between safe + destructive.
      toolbar.createDiv({
        cls: "molbio-view-selection-divider",
        attr: { "aria-hidden": "true" },
      });
      const dangerGroup = toolbar.createDiv({
        cls: "molbio-view-selection-danger-group",
      });
      for (const action of dangerActions) {
        const btn = renderWorkbenchActionButton(dangerGroup, action, ctx, {
          compact: true,
          extraClass: "molbio-view-selection-btn molbio-feature-delete",
        });
        if (btn.disabled) {
          // Dim comes from `.molbio-workbench-
          // btn:disabled` (opacity 0.6) instead of an inline stamp here —
          // see the safe-actions loop above for the full rationale.
          btn.addClass("molbio-view-selection-btn--blocked");
        }
      }
    }
  }

  /**
   * Open the FeatureModal in edit mode, pre-filled with the given rendered
   * feature. On save, the modal re-resolves the feature in the live source
   * before replacing the YAML row, so concurrent inserts don't shift the target.
   */
  private openEditFeatureModal(feature: RenderedFeature): void {
    if (!this.currentFile || !this.currentLayout) {
      notify.warn("No plasmid loaded. Open a note that contains a plasmid code block.");
      return;
    }
    const file = this.currentFile;
    const modal = new FeatureModal({
      app: this.app,
      file,
      plasmidLength: this.currentLayout.plasmid.length,
      topology: this.currentLayout.plasmid.topology,
      editing: {
        yamlIndex: feature.yamlIndex,
        feature: feature.source,
      },
      onSaved: (result) => {
        this.pushFeatureUndoAfterSave(
          file,
          `Edit feature '${feature.source.name}'`,
          result,
        );
        // The vault.modify listener will auto-refresh the panel. Keep the
        // selection on the same yamlIndex so the user sees their change
        // stay highlighted after the refresh.
        void this.handleFeatureSaved(result);
      },
    });
    modal.open();
  }

  /**
   * Translate the selected feature. A CDS uses its GenBank /codon_start,
   * /transl_table and initiator Met (translateAnnotatedCds); any other
   * feature gets a plain frame +1 translation, and the subtitle says which.
   * Opens a BioResultModal with the protein, length, and any stops. The
   * protein note created from it stores the same protein. Bails with a
   * Notice if the plasmid has no sequence or the CDS metadata is bad.
   */
  private handleTranslate(feature: RenderedFeature): void {
    if (!this.currentLayout) return;
    const result = translateFeatureForAction(this.currentLayout.plasmid, feature.source);
    if (!result.ok) {
      notify.warn(result.message);
      return;
    }
    const { protein, sequence: seq, mode, rules } = result;
    // Count stops — more than one often means the feature isn't actually
    // a CDS or isn't in-frame. Surface that in the subtitle.
    const subtitleParts = [
      `${feature.source.name}`,
      `${seq.length} bp`,
      `${translatedResidueCount(protein)} aa`,
      rules,
      translationStopSummary(protein, mode),
    ];

    new BioResultModal({
      app: this.app,
      sourcePaths: this.currentFile ? [this.currentFile.path] : [],
      title: mode === "cds" ? "CDS translation" : "Translation",
      // Short line; the rules sentence is the tooltip.
      subtitle: [feature.source.name, `${feature.source.start}..${feature.source.end}`,
        `${translatedResidueCount(protein)} aa`, translationStopShort(protein)].join(" · "),
      subtitleDetail: subtitleParts.join(" · "),
      content: protein,
      extraActions: [
        {
          label: "Create protein note",
          cta: true,
          onClick: () => this.createProteinNoteFromFeature(feature, seq, protein, rules),
        },
      ],
    }).open();
  }

  private async createProteinNoteFromFeature(
    feature: RenderedFeature,
    dnaSequence: string,
    proteinSequence: string,
    rules: string,
  ): Promise<void> {
    if (!this.currentLayout) return;
    const sourceFile = this.currentFile;
    const proteinName = `${feature.source.name} protein`;
    new ProteinNoteOptionsModal({
      app: this.app,
      defaultName: proteinName,
      sourceSummary: `${feature.source.name} · ${this.currentLayout.plasmid.name} ${feature.source.start}..${feature.source.end}`,
      proteinLength: proteinSequence.length,
      stopSummary: stopSummaryForProtein(proteinSequence),
      onCreate: async ({ proteinName: chosenName, annotation }) => {
        if (!this.currentLayout) return;
        const normalizedProteinName = /\bprotein\b/i.test(chosenName)
          ? chosenName
          : `${chosenName} protein`;
        const preservePrefix = sourceFile?.basename?.startsWith("__fixture_ui_") ?? false;
        const outputName = preservePrefix
          ? `${sourceFile?.basename} protein ${normalizedProteinName}`
          : normalizedProteinName;
        const naming = generatedOutputName(this.app, outputName, {
          fallback: "protein-note",
          folder: generatedOutputFolder(this.app, sourceFile?.path),
          preserveGeneratedPrefix: preservePrefix,
          preserveLeadingUnderscores: preservePrefix,
          fileStemMax: preservePrefix ? 96 : undefined,
        });
        const note = buildProteinNote({
          proteinName: outputIdentityName(naming),
          proteinSequence,
          dnaSequence,
          sourcePlasmidName: this.currentLayout.plasmid.name,
          sourceNoteName: sourceFile?.path,
          sourceFeature: feature.source,
          sourceRange: {
            start: feature.source.start,
            end: feature.source.end,
            strand: feature.source.strand,
          },
          directionLabel: `feature translation: ${rules}`,
          annotation,
        });
        await ensureGeneratedOutputFolder(this.app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
        const created = await this.app.vault.create(naming.filePath, note);
        if (sourceFile) {
          await logActivity(
            this.app,
            sourceFile,
            "translate",
            `Created protein note ${naming.displayName} from ${feature.source.name}`,
            "user",
            {
              operationId: "translate",
              outputNotePath: naming.filePath,
              displayName: naming.displayName,
              fullOutputName: naming.provenanceName,
              outputFileStem: naming.fileStem,
              resultStatus: "succeeded",
            },
          );
        }
        notify.createdNote(naming.displayName, naming.filePath);
        await this.app.workspace.getLeaf(false).openFile(created);
      },
    }).open();
  }

  /**
   * Show a modal with the reverse complement of the selected feature's
   * sequence (reading the bottom strand 5'→3').
   */
  private handleReverseComplement(feature: RenderedFeature): void {
    if (!this.currentLayout) return;
    const seq = featureSequence(this.currentLayout.plasmid, feature.source);
    if (!seq) {
      notify.warn("No sequence attached. Add a sequence to the plasmid code block in your note.");
      return;
    }
    // featureSequence already returns the sequence in the feature's strand
    // direction, so we need to rev-comp it again to get the OTHER strand.
    const rc = reverseComplement(seq);
    new BioResultModal({
      app: this.app,
      sourcePaths: this.currentFile ? [this.currentFile.path] : [],
      title: "Reverse complement",
      subtitle: `${feature.source.name} · ${rc.length} bp`,
      content: rc,
      groupEvery: 10,
      extraActions: [
        {
          label: "Create RC note",
          cta: true,
          onClick: () => this.createReverseComplementFeatureNote(feature),
        },
      ],
    }).open();
  }

  private async createReverseComplementFeatureNote(feature: RenderedFeature): Promise<void> {
    if (!this.currentLayout || !this.currentFile) return;
    const desiredName = `${this.currentLayout.plasmid.name} ${feature.source.name} RC`;
    const naming = generatedOutputName(this.app, desiredName, { fallback: "reverse-complement", folder: generatedOutputFolder(this.app, this.currentFile.path) });
    const result = buildReverseComplementRangeNote(
      this.currentLayout.plasmid,
      feature.source.start,
      feature.source.end,
      {
        sourceNoteName: this.currentFile.path,
        name: outputIdentityName(naming),
        extraFrontmatter: plasmidAliasFrontmatter(this.app, naming.filePath, outputIdentityName(naming)),
      },
    );
    await ensureGeneratedOutputFolder(this.app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
    const created = await this.app.vault.create(naming.filePath, result.note);
    await logActivity(
      this.app,
      this.currentFile,
      "reverse-complement",
      `Created reverse-complement note ${naming.displayName} from ${feature.source.name}`,
      "user",
      {
        operationId: "reverse-complement",
        outputNotePath: naming.filePath,
        displayName: naming.displayName,
        fullOutputName: naming.provenanceName,
        outputFileStem: naming.fileStem,
        resultStatus: "succeeded",
      },
    );
    notify.createdNote(naming.displayName, naming.filePath);
    await this.app.workspace.getLeaf(false).openFile(created);
  }

  /**
   * Compute the GC content of the selected feature and show it via Notice.
   * Short output — no need for a modal.
   */
  private handleGcContent(feature: RenderedFeature): void {
    if (!this.currentLayout) return;
    const seq = featureSequence(this.currentLayout.plasmid, feature.source);
    if (!seq) {
      notify.warn("No sequence attached. Add a sequence to the plasmid code block in your note.");
      return;
    }
    const gc = gcContent(seq);
    notify.ok(`${feature.source.name}: ${gc.toFixed(1)}% GC (${seq.length} bp)`);
  }

  /**
   * Open the ExportSelectionModal pre-filled with the right-clicked
   * feature's nucleotide range. The modal handles FASTA vs GenBank, the
   * filename suggestion, and writing the file with the standard collision
   * prompt — this handler just bridges feature → selection range and
   * forwards the active source path so the export lands in the same folder.
   */
  private handleExportSelection(feature: RenderedFeature): void {
    if (!this.currentLayout) return;
    if (!this.currentLayout.plasmid.sequence) {
      notify.sequenceRequired("Export selection");
      return;
    }
    if (!Number.isFinite(feature.source.start) || !Number.isFinite(feature.source.end)) {
      notify.warn("Export selection needs a feature with finite start and end coordinates.");
      return;
    }
    const plasmid = this.currentLayout.plasmid;
    const sourcePath = this.currentFile?.path;
    void import("./export-selection-modal")
      .then(({ ExportSelectionModal }) => {
        new ExportSelectionModal({
          app: this.app,
          plasmid,
          selection: { absStart: feature.source.start, absEnd: feature.source.end },
          sourcePath,
        }).open();
      })
      .catch((error) => notify.error("Export selection", error));
  }

  /**
   * Copy the selected feature's sequence to the clipboard. For short
   * sequences we Notice; longer ones open the result modal so the user
   * can verify before copying.
   */
  private handleCopySequence(feature: RenderedFeature): void {
    if (!this.currentLayout) return;
    const seq = featureSequence(this.currentLayout.plasmid, feature.source);
    if (!seq) {
      notify.warn("No sequence attached. Add a sequence to the plasmid code block in your note.");
      return;
    }
    if (seq.length <= 80) {
      this.copyText(seq, `Copied ${seq.length} bp`);
    } else {
      new BioResultModal({
        app: this.app,
        sourcePaths: this.currentFile ? [this.currentFile.path] : [],
        title: "Sequence",
        subtitle: `${feature.source.name} · ${seq.length} bp`,
        content: seq,
        groupEvery: 10,
      }).open();
    }
  }

  private async handleDuplicateFeature(feature: RenderedFeature): Promise<void> {
    const file = this.currentFile;
    if (!file) return;
    const newId = createMolBioId("mbf");
    let duplicatedName = feature.source.name;
    try {
      await this.captureSnapshotThen(
        `Duplicate feature '${feature.source.name}'`,
        (source) => {
          const result = duplicateFeatureLineForMutation(source, {
            fallbackYamlIndex: feature.yamlIndex,
            expectedFeature: feature.source,
            expectedFeatureId: feature.source.id,
            newId,
          });
          duplicatedName = result.duplicated.name;
          return result.source;
        },
      );
      // The shared mutation helper records the undo snapshot, but the panel
      // still owns the user-facing activity row for this direct action.
      await logActivity(this.app, file, "add-feature", `Duplicated ${duplicatedName}`, "user");
      if (this.currentFile?.path === file.path) this.renderActivityList(file);
      notify.ok(`Duplicated feature "${duplicatedName}"`);
    } catch (err) {
      notify.error("Duplicate feature", err);
    }
  }

  /**
   * Delete the given feature by removing its YAML line from the source file.
   * Uses `app.vault.process()` for an atomic read-modify-write. Selection
   * clears after the delete since the feature no longer exists.
   */
  private async handleDelete(feature: RenderedFeature): Promise<void> {
    const file = this.currentFile;
    if (!file) return;
    try {
      await this.captureSnapshotThen(
        `Delete feature '${feature.source.name}'`,
        (source) => removeFeatureLineForMutation(source, {
          filePath: file.path,
          fallbackYamlIndex: feature.yamlIndex,
          expectedFeature: feature.source,
        }),
      );
      notify.ok(`Deleted feature "${feature.source.name}"`);
      this.selectedIds.clear();
      this.lastClickedFeatureId = null;
      // The vault.modify listener auto-refreshes, but we also clear selection
      // explicitly so the action bar hides without waiting for the re-render.
      this.updateActionBar();
      await this.logAction(
        "delete-feature",
        `${feature.source.name} at ${feature.source.start}..${feature.source.end}`,
      );
    } catch (err) {
      notify.error("Delete feature", err);
    }
  }

  /**
   * Delete all currently selected features in a single atomic vault operation.
   * Removes YAML lines in reverse yamlIndex order so earlier indices stay valid.
   */
  private async handleBulkDelete(): Promise<void> {
    const file = this.currentFile;
    if (!file || !this.currentLayout) return;
    const toDelete = [...this.selectedIds]
      .map((id) => this.currentLayout!.features.find((f) => f.id === id))
      .filter((f): f is NonNullable<typeof f> => f != null);

    if (toDelete.length === 0) return;

    // Sort descending by yamlIndex so we remove from bottom-up (preserves indices).
    toDelete.sort((a, b) => b.yamlIndex - a.yamlIndex);

    const desc = `Delete ${toDelete.length} feature${toDelete.length === 1 ? "" : "s"}`;

    try {
      await this.captureSnapshotThen(desc, (source) => {
        let result = source;
        for (const feature of toDelete) {
          result = removeFeatureLineForMutation(result, {
            filePath: file.path,
            fallbackYamlIndex: feature.yamlIndex,
            expectedFeature: feature.source,
          });
        }
        return result;
      });
      notify.ok(`Deleted ${toDelete.length} ${plural(toDelete.length, { one: "feature", other: "features" })}`);
      this.selectedIds.clear();
      this.lastClickedFeatureId = null;
      this.updateActionBar();
      await this.logAction(
        "delete-feature",
        `${toDelete.length} ${plural(toDelete.length, { one: "feature", other: "features" })} deleted`,
      );
    } catch (err) {
      notify.error("Delete features", err);
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Inline feature rename
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Begin an inline rename for the feature at `yamlIndex`. Replaces `nameSpan`
   * with a text input; Enter/blur commits, Escape cancels.
   */
  private beginInlineRename(
    yamlIndex: number,
    nameSpan: HTMLElement,
    feature: RenderedFeature,
  ): void {
    // Only one rename at a time.
    if (this.inlineRenamingIndex !== null) return;

    const original = feature.source.name;
    this.inlineRenamingIndex = yamlIndex;

    const input = document.createElement("input");
    input.type = "text";
    input.value = original;
    input.className = "molbio-feature-name-input";
    input.setAttribute("aria-label", "Rename feature");
    nameSpan.replaceWith(input);
    input.focus();
    input.select();

    let committed = false;
    const commit = async () => {
      if (committed) return;
      committed = true;
      const newName = input.value.trim();
      if (!newName) {
        // Shake animation + revert — let user try again.
        input.classList.add("molbio-feature-name-input-error");
        setTimeout(() => input.classList.remove("molbio-feature-name-input-error"), 400);
        committed = false;
        input.focus();
        return;
      }
      if (newName === original) {
        // No change — cancel quietly.
        input.replaceWith(nameSpan);
        this.inlineRenamingIndex = null;
        return;
      }
      try {
        const file = this.currentFile;
        if (!file) throw new Error("No current file");
        // Clear before the async write so a re-render triggered by vault.modify
        // doesn't find a stale inlineRenamingIndex.
        this.inlineRenamingIndex = null;
        await this.captureSnapshotThen(
          `Rename feature '${original}' → '${newName}'`,
          (source) => replaceFeatureLineForMutation(source, {
            filePath: file.path,
            fallbackYamlIndex: yamlIndex,
            expectedFeature: feature.source,
            fields: { name: newName },
          }),
        );
        await this.logAction(
          "rename-feature",
          `'${original}' → '${newName}'`,
        );
        // vault.modify event triggers rerenderMap automatically; no manual
        // replaceWith needed — the whole list is rebuilt with the new name.
      } catch (err) {
        notify.errorAction("Rename feature", err, "Check that the note is not locked.");
        input.replaceWith(nameSpan);
        this.inlineRenamingIndex = null;
      }
    };
    const cancel = () => {
      if (committed) return;
      committed = true;
      input.replaceWith(nameSpan);
      this.inlineRenamingIndex = null;
    };
    input.addEventListener("keydown", (kev) => {
      if (kev.key === "Enter") {
        kev.preventDefault();
        void commit();
      } else if (kev.key === "Escape") {
        kev.preventDefault();
        cancel();
      }
      kev.stopPropagation();  // don't let panel keyboard shortcuts fire
    });
    input.addEventListener("blur", () => {
      // Guard against blur from DOM removal (e.g. external vault.modify
      // rebuilt the feature list). In that case `isConnected` is false and
      // we should cancel rather than commit a half-typed rename to the
      // original feature.
      if (!input.isConnected) {
        cancel();
        return;
      }
      void commit();
    });
    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("dblclick", (ev) => ev.stopPropagation());
  }

  // ────────────────────────────────────────────────────────────────────────
  // Undo/redo support
  // ────────────────────────────────────────────────────────────────────────

  private pushFeatureUndoAfterSave(
    file: TFile,
    description: string,
    result: FeatureSaveResult,
  ): void {
    if (result.undoSnapshot === result.undoExpectedSnapshot) return;
    this.featureUndoStack.push(file.path, {
      description,
      snapshot: result.undoSnapshot,
      expectedSnapshot: result.undoExpectedSnapshot,
      ...followPinsThroughFeatureBlock(this.app, file.path, result.undoExpectedSnapshot, result.undoSnapshot),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Apply a source mutation and capture both undo snapshots inside the same
   * vault.process callback. Failed or no-op mutations are not recorded.
   */
  async captureSnapshotThen(
    description: string,
    mutate: (source: string) => string,
  ): Promise<void> {
    const file = this.currentFile;
    if (!file || !this.currentLayout) {
      return;
    }
    await queueUndoableEdit(file, async () => {
      let snapshot: string | null = null;
      let expectedSnapshot: string | null = null;
      await this.app.vault.process(file, (source) => {
        snapshot = extractPlasmidBlockBody(source);
        const nextSource = mutate(source);
        expectedSnapshot = extractPlasmidBlockBody(nextSource);
        return nextSource;
      });
      if (snapshot === null || expectedSnapshot === null) return;
      if (snapshot === expectedSnapshot) return;
      this.featureUndoStack.push(file.path, {
        description,
        snapshot,
        expectedSnapshot,
        ...followPinsThroughFeatureBlock(this.app, file.path, expectedSnapshot, snapshot),
        timestamp: new Date().toISOString(),
      });
    });
  }

  /**
   * Undo the last feature edit for the currently-displayed file.
   * Restores the plasmid block body to its state before that edit.
   */
  async handleUndo(): Promise<void> {
    const file = this.currentFile;
    if (!file) return;
    await queueUndoReplay(file, () => this.replayUndo(file));
  }

  private async replayUndo(file: TFile): Promise<void> {
    const filePath = file.path;
    const entry = this.featureUndoStack.popUndo(filePath);
    if (!entry) {
      notify.warn("Nothing to undo");
      return;
    }
    let currentSnapshot = "";
    let sourceBeforeUndo = "";
    let sourceAfterUndo = "";
    // Apply the undo FIRST. Only push the redo entry on success so a failed
    // vault.process can't leave the redo stack out of sync with reality.
    try {
      await processNoteTextWithActivity(this.app, file, (src) => {
        sourceBeforeUndo = src;
        try {
          currentSnapshot = extractPlasmidBlockBody(src);
        } catch {
          throw new UndoSourceDriftError();
        }
        assertUndoEntryCurrent(entry, currentSnapshot);
        let nextSource = replacePlasmidBlockBody(src, entry.snapshot);
        if (plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) nextSource = updateOutputLengthLineFromPlasmidBlock(nextSource, entry.snapshot);
        nextSource = restoreUndoSequenceAnchors(entry, src, nextSource);
        sourceAfterUndo = nextSource;
        return { source: nextSource, value: currentSnapshot };
      }, { action: "edit", detail: `Undo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
    } catch (err) {
      if (err instanceof UndoSourceDriftError) {
        this.featureUndoStack.clear(filePath);
        notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
      } else {
        // Transient write failures leave the entry valid, so retain it.
        this.featureUndoStack.pushUndoOnly(filePath, entry);
        if (err instanceof UndoTopologyPropertiesConflictError || err instanceof UnsavedEditorEditsError) notify.warn(err.message);
        else notify.error("Undo", err);
      }
      return;
    }
    this.featureUndoStack.pushRedo(filePath, inverseUndoEntry(entry, currentSnapshot, sourceBeforeUndo, sourceAfterUndo, replayEntryPins(this.app, filePath, entry, currentSnapshot)));
    if (this.currentFile?.path === filePath) this.renderActivityList(file);
    notify.ok(`Undid: ${entry.description}`);
  }

  /**
   * Redo the last undone feature edit for the currently-displayed file.
   * Symmetric with handleUndo.
   */
  async handleRedo(): Promise<void> {
    const file = this.currentFile;
    if (!file) return;
    await queueUndoReplay(file, () => this.replayRedo(file));
  }

  private async replayRedo(file: TFile): Promise<void> {
    const filePath = file.path;
    const entry = this.featureUndoStack.popRedo(filePath);
    if (!entry) {
      notify.warn("Nothing to redo");
      return;
    }
    let currentSnapshot = "";
    let sourceBeforeRedo = "";
    let sourceAfterRedo = "";
    // Apply FIRST, then push — same reason as handleUndo.
    try {
      await processNoteTextWithActivity(this.app, file, (src) => {
        sourceBeforeRedo = src;
        try {
          currentSnapshot = extractPlasmidBlockBody(src);
        } catch {
          throw new UndoSourceDriftError();
        }
        assertUndoEntryCurrent(entry, currentSnapshot);
        let nextSource = replacePlasmidBlockBody(src, entry.snapshot);
        if (plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) nextSource = updateOutputLengthLineFromPlasmidBlock(nextSource, entry.snapshot);
        nextSource = restoreUndoSequenceAnchors(entry, src, nextSource);
        sourceAfterRedo = nextSource;
        return { source: nextSource, value: currentSnapshot };
      }, { action: "edit", detail: `Redo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
    } catch (err) {
      if (err instanceof UndoSourceDriftError) {
        this.featureUndoStack.clear(filePath);
        notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
      } else {
        this.featureUndoStack.pushRedo(filePath, entry);
        if (err instanceof UndoTopologyPropertiesConflictError || err instanceof UnsavedEditorEditsError) notify.warn(err.message);
        else notify.error("Redo", err);
      }
      return;
    }
    this.featureUndoStack.pushUndoOnly(filePath, inverseUndoEntry(entry, currentSnapshot, sourceBeforeRedo, sourceAfterRedo, replayEntryPins(this.app, filePath, entry, currentSnapshot)));
    if (this.currentFile?.path === filePath) this.renderActivityList(file);
    notify.ok(`Redid: ${entry.description}`);
  }

  /** A pending edit or replay can make Undo available before the command runs. */
  canUndo(): boolean {
    if (!this.currentFile) return false;
    return this.featureUndoStack.canUndo(this.currentFile.path) || hasPendingUndoOperation(this.currentFile);
  }

  /** A pending edit or replay can make Redo available before the command runs. */
  canRedo(): boolean {
    if (!this.currentFile) return false;
    return this.featureUndoStack.canRedo(this.currentFile.path) || hasPendingUndoOperation(this.currentFile);
  }

  private toggleDrawMode(btn: HTMLButtonElement): void {
    if (!this.currentLayout || !this.currentSvg) {
      this.drawMode = false;
      this.cancelDrawGesture();
      btn.setAttribute("aria-pressed", "false");
      btn.classList.remove("is-active");
      this.mapHost.classList.remove("molbio-draw-mode");
      notify.warn("Draw Feature is available after a plasmid map renders.");
      return;
    }
    this.drawMode = !this.drawMode;
    if (this.drawMode && this.mapExpanded === false) {
      this.setMapExpanded(true);
    }
    btn.setAttribute("aria-pressed", String(this.drawMode));
    btn.classList.toggle("is-active", this.drawMode);
    this.mapHost.classList.toggle("molbio-draw-mode", this.drawMode);
    // Clear any in-progress draw when toggling off
    if (!this.drawMode) {
      this.cancelDrawGesture();
    }
  }

  /**
   * Convert a mouse event's client coordinates to a base-pair position on the
   * circular map. Uses the SVG's screen coordinate transform matrix to go from
   * client pixels → SVG user units, then atan2 to get the angle, then the
   * inverse of bpToAngle to get the bp.
   */
  private clientToSvgBp(svg: SVGSVGElement, ev: MouseEvent): number {
    const layout = this.currentLayout;
    if (!layout) return 1;
    const ctm = svg.getScreenCTM();
    if (!ctm) return 1;
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    const svgPt = pt.matrixTransform(ctm.inverse());
    const { cx, cy } = layout.geometry;
    const angle = Math.atan2(svgPt.y - cy, svgPt.x - cx);
    // bpToAngle maps bp 1 to -π/2 (12 o'clock). Inverse:
    // angle = ((bp - 1) / length) * 2π - π/2
    // bp = ((angle + π/2) / 2π) * length + 1
    const TAU = 2 * Math.PI;
    const normalizedAngle = ((angle + Math.PI / 2) % TAU + TAU) % TAU;
    const bp = Math.round((normalizedAngle / TAU) * layout.plasmid.length) + 1;
    return Math.max(1, Math.min(bp, layout.plasmid.length));
  }

  private renderGhostArc(svg: SVGSVGElement): void {
    const layout = this.currentLayout;
    if (!layout || this.drawStartBp == null || this.drawCurrentBp == null) return;

    const { cx, cy, ringOuter, ringInner } = layout.geometry;
    const len = layout.plasmid.length;
    const { startBp, endBp } = resolveCircularDrawSpan(this.drawStartBp, this.drawCurrentBp, len);
    const d = buildCircularGhostArcPath(cx, cy, ringOuter, ringInner, len, startBp, endBp);

    if (!this.ghostArcEl) {
      this.ghostArcEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
      this.ghostArcEl.classList.add("molbio-draw-ghost");
      svg.appendChild(this.ghostArcEl);
    }
    this.ghostArcEl.setAttribute("d", d);
  }

  private clearGhostArc(): void {
    if (this.ghostArcEl) {
      this.ghostArcEl.remove();
      this.ghostArcEl = null;
    }
  }

  /** Cancels an active draw without opening the feature modal. */
  private cancelDrawGesture(): void {
    if (this.drawMoveRaf) {
      cancelAnimationFrame(this.drawMoveRaf);
      this.drawMoveRaf = 0;
    }
    this.pendingDrawMove = null;
    this.drawStartBp = null;
    this.drawCurrentBp = null;
    this.clearGhostArc();
    const pointerId = this.drawPointerId;
    const target = this.drawPointerCaptureTarget;
    this.drawPointerId = null;
    this.drawPointerCaptureTarget = null;
    if (pointerId == null || !target || typeof target.releasePointerCapture !== "function") return;
    try {
      if (typeof target.hasPointerCapture !== "function" || target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // pointercancel or DOM removal can release capture first.
    }
  }

  // ── Drag-to-resize handles ────────────────────────────────────────────────

  /**
   * Remove any existing handle elements and detach their per-handle pointerdown
   * listeners. Document-level move/up/key listeners are kept (they guard via
   * resizeDragging) — only the per-handle pointerdown attachments are cleaned up.
   */
  private clearResizeHandles(): void {
    // Run stored cleanup callbacks (removes per-handle pointerdown listeners).
    let fn: (() => void) | undefined;
    while ((fn = this.resizeHandleCleanups.pop()) !== undefined) {
      fn();
    }
    // Remove the SVG group from whichever SVG currently contains it.
    const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
    svg?.querySelector("g.molbio-resize-handles")?.remove();
  }

  /**
   * Draw two small circle handles at the start and end bp of the single
   * selected feature. Calls clearResizeHandles first so stale handles and
   * their listeners are always removed. Short-circuits when selection size
   * is not exactly 1 — no DOM work needed in that case.
   */
  private renderResizeHandles(svg: SVGSVGElement): void {
    this.clearResizeHandles();

    if (this.selectedIds.size !== 1 || !this.currentLayout) return;

    const [selectedId] = this.selectedIds;
    const feature = this.currentLayout.features.find((f) => f.id === selectedId);
    if (!feature) return;

    const { cx, cy, ringOuter, ringInner } = this.currentLayout.geometry;
    const len = this.currentLayout.plasmid.length;
    // Place handles at the midpoint radius of the feature ring.
    const r = (ringOuter + ringInner) / 2;

    const startAngle = bpToAngle(feature.source.start, len);
    const endAngle = bpToAngle(feature.source.end + 1, len);

    const sx = cx + r * Math.cos(startAngle);
    const sy = cy + r * Math.sin(startAngle);
    const ex = cx + r * Math.cos(endAngle);
    const ey = cy + r * Math.sin(endAngle);

    const SVG_NS = "http://www.w3.org/2000/svg";
    const g = document.createElementNS(SVG_NS, "g");
    g.classList.add("molbio-resize-handles");

    const makeHandle = (x: number, y: number, handle: "start" | "end") => {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.classList.add("molbio-resize-handle");
      circle.setAttribute("cx", String(x));
      circle.setAttribute("cy", String(y));
      circle.setAttribute("r", "6");
      circle.setAttribute("data-handle", handle);
      circle.setAttribute("role", "button");
      circle.setAttribute("tabindex", "0");
      circle.setAttribute("aria-label", `Resize ${handle} of ${feature.source.name}`);
      circle.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight");
      return circle;
    };

    g.appendChild(makeHandle(sx, sy, "start"));
    g.appendChild(makeHandle(ex, ey, "end"));
    svg.appendChild(g);

    // Wire pointerdown listeners immediately and record their cleanups.
    this.wireResizeHandles(svg);
  }

  /**
   * Attach pointerdown listeners to every `.molbio-resize-handle` in the SVG.
   * Each attachment is recorded in resizeHandleCleanups so clearResizeHandles
   * can remove them. Document-level pointermove/pointerup/keydown handlers are
   * registered once (guarded by resizeListenersAttached) to avoid duplicates.
   *
   * Pointer events instead of mouse events so iPad Safari (which
   * doesn't dispatch `mousedown` reliably on touch) gets the resize-drag
   * workflow as well as desktop. Keyboard fallback (ArrowLeft/ArrowRight with
   * Shift=10x) works too.
   */
  private wireResizeHandles(svg: SVGSVGElement): void {
    const handles = svg.querySelectorAll<SVGCircleElement>(".molbio-resize-handle");
    handles.forEach((handle) => {
      const onPointerdown = (ev: PointerEvent) => {
        if (!ev.isPrimary || ev.button !== 0 || this.resizeDragging) return;
        ev.stopPropagation();
        ev.preventDefault();
        if (!this.currentLayout) return;
        // Don't start a resize while an inline rename is active — the two
        // modes would race on vault.process with stale yamlIndex values.
        if (this.inlineRenamingIndex !== null) return;
        const [selectedId] = this.selectedIds;
        const feature = this.currentLayout.features.find((f) => f.id === selectedId);
        if (!feature) return;
        const handleAttr = handle.getAttribute("data-handle");
        if (handleAttr !== "start" && handleAttr !== "end") return;
        this.resizeDragging = true;
        this.resizeDragHandle = handleAttr;
        this.resizeDragFeature = feature;
        this.resizeDragCurrentBp = handleAttr === "start" ? feature.source.start : feature.source.end;
        this.resizePointerId = ev.pointerId;
        this.resizePointerCaptureTarget = handle;
        try {
          handle.setPointerCapture?.(ev.pointerId);
        } catch {
          // Document listeners provide the fallback.
        }

        if (!this.resizeListenersAttached) {
          this.resizeListenersAttached = true;
          document.addEventListener("pointermove", this.onResizeMove);
          document.addEventListener("pointerup", this.onResizeUp);
          document.addEventListener("pointercancel", this.onResizeCancel);
          document.addEventListener("keydown", this.onResizeKey);
          this.register(() => {
            document.removeEventListener("pointermove", this.onResizeMove);
            document.removeEventListener("pointerup", this.onResizeUp);
            document.removeEventListener("pointercancel", this.onResizeCancel);
            document.removeEventListener("keydown", this.onResizeKey);
          });
        }
      };
      const onLostPointerCapture = (ev: PointerEvent) => {
        if (this.resizePointerId !== ev.pointerId) return;
        this.cancelResizeDrag();
      };
      const onKeydown = (ev: KeyboardEvent) => {
        if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
        ev.stopPropagation();
        ev.preventDefault();
        if (!this.currentLayout || this.inlineRenamingIndex !== null) return;
        const [selectedId] = this.selectedIds;
        const feature = this.currentLayout.features.find((f) => f.id === selectedId);
        if (!feature) return;
        const handleAttr = handle.getAttribute("data-handle");
        if (handleAttr !== "start" && handleAttr !== "end") return;
        const step = ev.shiftKey ? 10 : 1;
        const delta = ev.key === "ArrowLeft" ? -step : step;
        void this.nudgeFeature(feature, handleAttr, delta);
      };
      handle.addEventListener("pointerdown", onPointerdown);
      handle.addEventListener("lostpointercapture", onLostPointerCapture);
      handle.addEventListener("keydown", onKeydown);
      this.resizeHandleCleanups.push(() => handle.removeEventListener("pointerdown", onPointerdown));
      this.resizeHandleCleanups.push(() => handle.removeEventListener("lostpointercapture", onLostPointerCapture));
      this.resizeHandleCleanups.push(() => handle.removeEventListener("keydown", onKeydown));
    });
  }

  private onResizeMove = (ev: PointerEvent): void => {
    if (!this.resizeDragging || this.resizePointerId !== ev.pointerId) return;
    this.pendingResizeMove = ev;
    if (this.resizeMoveRaf) return;
    this.resizeMoveRaf = requestAnimationFrame(() => {
      this.resizeMoveRaf = 0;
      const latest = this.pendingResizeMove;
      this.pendingResizeMove = null;
      if (!latest || !this.resizeDragging || this.resizePointerId !== latest.pointerId) return;
      const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
      if (!svg || !this.currentLayout) return;
      const len = this.currentLayout.plasmid.length;
      const raw = this.clientToSvgBp(svg, latest);
      this.resizeDragCurrentBp = Math.max(1, Math.min(raw, len));
      this.renderResizeGhost(svg);
    });
  };

  private onResizeUp = (ev: PointerEvent): void => {
    if (!this.resizeDragging || this.resizePointerId !== ev.pointerId) return;
    if (this.resizeMoveRaf) {
      cancelAnimationFrame(this.resizeMoveRaf);
      this.resizeMoveRaf = 0;
    }
    this.pendingResizeMove = null;
    const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
    if (svg && this.currentLayout) {
      const len = this.currentLayout.plasmid.length;
      const raw = this.clientToSvgBp(svg, ev);
      this.resizeDragCurrentBp = Math.max(1, Math.min(raw, len));
    }
    void this.commitResizeDrag();
  };

  private onResizeCancel = (ev: PointerEvent): void => {
    if (!this.resizeDragging || this.resizePointerId !== ev.pointerId) return;
    this.cancelResizeDrag();
  };

  private onResizeKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      this.cancelResizeDrag();
    }
  };

  /**
   * Render a ghost arc showing the feature's new extent while dragging.
   * Removes any existing ghost first.
   */
  private renderResizeGhost(svg: SVGSVGElement): void {
    this.resizeGhostEl?.remove();
    this.resizeGhostEl = null;

    const feature = this.resizeDragFeature;
    const handle = this.resizeDragHandle;
    const newBp = this.resizeDragCurrentBp;
    if (!feature || !handle || newBp == null || !this.currentLayout) return;

    const newStart = handle === "start" ? newBp : feature.source.start;
    const newEnd = handle === "end" ? newBp : feature.source.end;

    const { cx, cy, ringOuter, ringInner } = this.currentLayout.geometry;
    const len = this.currentLayout.plasmid.length;
    const d = buildCircularGhostArcPath(cx, cy, ringOuter, ringInner, len, newStart, newEnd);

    const ghost = document.createElementNS("http://www.w3.org/2000/svg", "path");
    ghost.classList.add("molbio-resize-ghost");
    ghost.setAttribute("d", d);
    svg.appendChild(ghost);
    this.resizeGhostEl = ghost;
  }

  /**
   * Commit the in-progress resize drag: write the new start/end to the YAML
   * via captureSnapshotThen (makes it undoable), then tear down drag state.
   */
  private async commitResizeDrag(): Promise<void> {
    const feature = this.resizeDragFeature;
    const handle = this.resizeDragHandle;
    const newBp = this.resizeDragCurrentBp;

    // Tear down drag state before the async write so mousemove events during
    // the await don't keep updating state.
    this.resizeDragging = false;
    this.resizeDragHandle = null;
    this.resizeDragFeature = null;
    this.resizeDragCurrentBp = null;
    this.resizeGhostEl?.remove();
    this.resizeGhostEl = null;
    this.releaseResizePointerCapture();

    const file = this.currentFile;
    if (!feature || !handle || newBp == null || !file) return;

    const newStart = handle === "start" ? newBp : feature.source.start;
    const newEnd = handle === "end" ? newBp : feature.source.end;

    // No-op if the handle didn't actually move — avoids wasting an undo slot
    // on a click-without-drag and skips a pointless vault.process round-trip.
    if (newStart === feature.source.start && newEnd === feature.source.end) {
      return;
    }


    try {
      await this.captureSnapshotThen(
        `Resize feature '${feature.source.name}'`,
        (source) => replaceFeatureLineForMutation(source, {
          filePath: file.path,
          fallbackYamlIndex: feature.yamlIndex,
          expectedFeature: feature.source,
          fields: { [handle]: handle === "start" ? newStart : newEnd },
        }),
      );
      await this.logAction(
        "edit-feature",
        `Resized ${feature.source.name}: ${newStart}..${newEnd}`,
      );
    } catch (err) {
      notify.errorAction("Resize feature", err, "Try undoing with Cmd+Z.");
    }
  }

  /**
   * Cancel an in-progress resize drag without committing any change.
   */
  private cancelResizeDrag(): void {
    if (this.resizeMoveRaf) {
      cancelAnimationFrame(this.resizeMoveRaf);
      this.resizeMoveRaf = 0;
    }
    this.pendingResizeMove = null;
    this.resizeDragging = false;
    this.resizeDragHandle = null;
    this.resizeDragFeature = null;
    this.resizeDragCurrentBp = null;
    this.resizeGhostEl?.remove();
    this.resizeGhostEl = null;
    this.releaseResizePointerCapture();
  }

  private releaseResizePointerCapture(): void {
    const pointerId = this.resizePointerId;
    const target = this.resizePointerCaptureTarget;
    this.resizePointerId = null;
    this.resizePointerCaptureTarget = null;
    if (pointerId == null || !target || typeof target.releasePointerCapture !== "function") return;
    try {
      if (typeof target.hasPointerCapture !== "function" || target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // pointercancel or DOM removal can release capture first.
    }
  }

  private openDrawFeatureModal(startBp: number, endBp: number): void {
    const file = this.currentFile;
    if (!file || !this.currentLayout) return;
    new FeatureModal({
      app: this.app,
      file,
      plasmidLength: this.currentLayout.plasmid.length,
      topology: this.currentLayout.plasmid.topology,
      defaultStart: startBp,
      defaultEnd: endBp,
      onSaved: (result) => {
        this.pushFeatureUndoAfterSave(
          file,
          `Add feature '${result.name}'`,
          result,
        );
        void this.handleFeatureSaved(result);
      },
    }).open();
  }

  /**
   * Open the AddFeatureModal for the currently-displayed plasmid.
   * Bails with a notice if there's no current file or no parsed plasmid.
   */
  private openAddFeatureModal(): void {
    if (!this.currentFile) {
      notify.warn("Open a note with a plasmid block first.");
      return;
    }
    if (!this.currentLayout) {
      notify.warn("No plasmid to add features to.");
      return;
    }
    const file = this.currentFile;
    const modal = new FeatureModal({
      app: this.app,
      file,
      plasmidLength: this.currentLayout.plasmid.length,
      topology: this.currentLayout.plasmid.topology,
      onSaved: (result) => {
        this.pushFeatureUndoAfterSave(
          file,
          `Add feature '${result.name}'`,
          result,
        );
        // Re-render after the file save so the new feature appears.
        void this.handleFeatureSaved(result);
      },
    });
    modal.open();
  }

  /**
   * Shared handler for "the feature modal just saved" — for both add and
   * edit modes. Writes an activity log entry and triggers a refresh. The
   * log entry format distinguishes add vs. edit and, for edits, includes
   * a concise summary of what changed (name rename, coord shift, etc.).
   */
  private async handleFeatureSaved(result: FeatureSaveResult): Promise<void> {
    const strandSym =
      result.strand === "-" ? "−" : result.strand === "+" ? "+" : "·";
    const coords = `${result.start}..${result.end}`;

    if (result.mode === "add") {
      await this.logAction(
        "add-feature",
        `${result.name} at ${coords} (${strandSym}, ${result.type})`,
      );
    } else {
      // Build a compact diff summary so the log row is meaningful.
      const prev = result.previous;
      const diffs: string[] = [];
      if (prev) {
        if (prev.name !== result.name) diffs.push(`"${prev.name}" → "${result.name}"`);
        if (prev.start !== result.start || prev.end !== result.end) {
          diffs.push(`${prev.start}..${prev.end} → ${coords}`);
        }
        const prevStrandGlyph =
          prev.strand === -1 ? "−" : prev.strand === 1 ? "+" : "·";
        if (prevStrandGlyph !== strandSym) {
          diffs.push(`strand ${prevStrandGlyph} → ${strandSym}`);
        }
        if (prev.type !== result.type) {
          diffs.push(`type ${prev.type} → ${result.type}`);
        }
      }
      const detail = diffs.length > 0 ? diffs.join(", ") : `${result.name} at ${coords}`;
      await this.logAction("edit-feature", detail);
    }

    const savedFile = this.currentFile;
    await this.refreshFromActiveLeaf(savedFile);
    this.selectSavedPanelFeature(result);
  }

  /** Re-register existing feature-list rows after a map-only rebuild clears selectableEls. */
  private reattachFeatureListSelectables(): void {
    const rows = this.featureList?.querySelectorAll<HTMLElement>(".molbio-feature-row[data-feature-id]");
    if (!rows) return;
    for (const row of Array.from(rows)) {
      const id = row.getAttribute("data-feature-id");
      if (!id) continue;
      row.classList.remove("is-selected", "is-hovered");
      row.setAttribute("aria-selected", "false");
      const existing = this.selectableEls.get(id) ?? [];
      if (!existing.includes(row)) {
        existing.push(row);
        this.selectableEls.set(id, existing);
      }
    }
  }

  /** Restore the exact saved row after a modal edit rebuilt rendered ids. */
  private selectSavedPanelFeature(result: FeatureSaveResult): void {
    const expectedStrand = result.strand === "+" ? 1 : result.strand === "-" ? -1 : 0;
    const candidates = [...this.featureById.values()];
    const saved = candidates.find((feature) => (
      result.previous?.id
        ? feature.source.id === result.previous.id
        : result.yamlIndex != null
          && feature.yamlIndex === result.yamlIndex
          && feature.source.name === result.name
          && feature.source.start === result.start
          && feature.source.end === result.end
          && feature.source.strand === expectedStrand
          && feature.source.type === result.type
    )) ?? candidates.find((feature) => (
      feature.source.name === result.name
      && feature.source.start === result.start
      && feature.source.end === result.end
      && feature.source.strand === expectedStrand
      && feature.source.type === result.type
    ));
    if (!saved) return;
    this.selectedIds.clear();
    this.selectedIds.add(saved.id);
    this.lastClickedFeatureId = saved.id;
    this.lastSelectionSource = "feature-table";
    this.prevSelectedIds = new Set();
    this.updateSelectionClasses();
    // A stable feature id can survive an edit even though its displayed
    // name/coordinates changed. The normal action-bar fingerprint is keyed
    // by selected ids, so force this post-save refresh to rebuild from the
    // new rendered feature synchronously instead of reusing stale copy.
    this.lastActionBarKey = null;
    this.actionBar.querySelector<HTMLElement>(".molbio-action-bar-content")?.remove();
    this.updateActionBar();
    this.syncSelectedFeatureToSequence(saved, "feature-list");
  }

  /**
   * Write text to the system clipboard and show a subtle Obsidian notice.
   * Uses the async Clipboard API with a safe fallback.
   */
  private copyText(text: string, noticeText: string): void {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => {
          notify.ok(noticeText);
        })
        .catch(() => {
          notify.copyFailed("manual");
        });
    } else {
      notify.copyFailed("no-api");
    }
  }

  /**
   * Reflect the current selection on both the SVG feature paths and the
   * feature list rows using CSS classes. Supports multi-select.
   *
   * Uses the pre-built selectableEls map to avoid querySelectorAll sweeps:
   * only elements whose selection state changed are touched (O(delta)). The
   * is-dimmed class is only swept globally when the hasSelection boolean flips.
   */
  private updateSelectionClasses(): void {
    const hasSelection = this.selectedIds.size > 0;
    const hadSelection = this.prevSelectedIds.size > 0;

    // Determine which IDs are newly selected or newly deselected.
    const nowSelected: string[] = [];
    const nowDeselected: string[] = [];
    for (const id of this.selectedIds) {
      if (!this.prevSelectedIds.has(id)) nowSelected.push(id);
    }
    for (const id of this.prevSelectedIds) {
      if (!this.selectedIds.has(id)) nowDeselected.push(id);
    }

    // Apply is-selected delta.
    for (const id of nowSelected) {
      const els = this.selectableEls.get(id);
      if (els) for (const el of els) this.setSelectableElementState(el, true);
    }
    for (const id of nowDeselected) {
      const els = this.selectableEls.get(id);
      if (els) for (const el of els) this.setSelectableElementState(el, false);
    }

    // Apply is-dimmed. Only a full pass is needed when hasSelection flips.
    if (hasSelection !== hadSelection) {
      // hasSelection changed — sweep all tracked elements.
      for (const [id, els] of this.selectableEls) {
        const selected = this.selectedIds.has(id);
        for (const el of els) el.classList.toggle("is-dimmed", hasSelection && !selected);
      }
    } else if (hasSelection) {
      // hasSelection stayed true — only update elements whose is-selected changed.
      for (const id of nowSelected) {
        const els = this.selectableEls.get(id);
        if (els) for (const el of els) el.classList.remove("is-dimmed");
      }
      for (const id of nowDeselected) {
        const els = this.selectableEls.get(id);
        if (els) for (const el of els) el.classList.add("is-dimmed");
      }
    }

    // Save state for the next diff.
    this.prevSelectedIds = new Set(this.selectedIds);

    const activeSvg = this.currentSvg ?? this.mapHost?.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg, svg.molbio-linear-rmap-svg");
    if (activeSvg?.isConnected) {
      if (hasSelection !== hadSelection) {
        applyInlineMapInk(activeSvg);
      } else {
        for (const id of nowSelected) applyInlineMapInk(activeSvg, undefined, id);
        for (const id of nowDeselected) applyInlineMapInk(activeSvg, undefined, id);
      }
    }

    // Resize handles — update via short-circuited helper.
    const svg = this.mapHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg");
    if (svg) {
      this.renderResizeHandles(svg);
    }
  }

  private setSelectableElementState(el: Element, selected: boolean): void {
    el.classList.toggle("is-selected", selected);
    const role = el.getAttribute("role");
    if (role === "button") {
      // Legacy button-role rows (restrict-site list, etc.) — keep both
      // attributes for back-compat with their existing SR contract.
      el.setAttribute("aria-pressed", String(selected));
      el.setAttribute("aria-selected", String(selected));
    } else if (role === "option") {
      // listbox options take aria-selected only — aria-pressed is invalid
      // on role="option" and would confuse screen readers.
      el.setAttribute("aria-selected", String(selected));
    }
    if (el.namespaceURI === "http://www.w3.org/2000/svg") {
      el.setAttribute("aria-selected", String(selected));
    }
  }

  /**
   * Find a markdown TFile to display in the panel. Tries active file first,
   * then falls back to iterating markdown leaves.
   */
  private resolveMarkdownFile(): TFile | null {
    const active = resolveActivePlasmidFile(this.app);
    if (active && active.extension === "md") return active;

    // Fallback: look through markdown leaves for any file.
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const state = leaf.view.getState() as { file?: string };
      if (typeof state.file === "string") {
        const abs = this.app.vault.getAbstractFileByPath(state.file);
        if (abs instanceof TFile && abs.extension === "md") return abs;
      }
    }
    return null;
  }

  private async linkedPlasmidsInNote(
    note: TFile, source: string,
  ): Promise<Array<{ file: TFile; source: string }>> {
    const cache = this.app.metadataCache.getFileCache(note);
    const targets = [...source.matchAll(/\[\[([^\]]+)\]\]/g)].map((match) => match[1].split("|")[0].split("#")[0].trim());
    for (const link of [...(cache?.links ?? []), ...(cache?.frontmatterLinks ?? [])]) {
      targets.push(link.link);
    }
    const frontmatter: Record<string, unknown> | undefined = cache?.frontmatter;
    for (const key of ["linked-plasmid", "molbio-source-plasmid", "source-plasmid", "plasmid", "target"]) {
      const value = frontmatter?.[key];
      if (typeof value === "string") targets.push(value.replace(/^\[\[|\]\]$/g, ""));
    }
    const seen = new Set<string>();
    const linked: Array<{ file: TFile; source: string }> = [];
    for (const target of targets) {
      if (!target) continue;
      const resolved = this.app.metadataCache.getFirstLinkpathDest(target, note.path);
      if (!(resolved instanceof TFile) || resolved.extension !== "md" || resolved.path === note.path || seen.has(resolved.path)) continue;
      seen.add(resolved.path);
      let candidateSource: string;
      try {
        candidateSource = await this.app.vault.cachedRead(resolved);
      } catch {
        continue;
      }
      if (extractFirstPlasmidBlock(candidateSource)) linked.push({ file: resolved, source: candidateSource });
    }
    return linked;
  }

  private showLinkedPlasmidPicker(
    note: TFile, linked: Array<{ file: TFile; source: string }>,
  ): void {
    this.linkedPickerEl?.remove();
    this.linkedPickerEl = null;
    if (linked.length < 2) return;
    const picker = document.createElement("label");
    picker.className = "molbio-view-linked-plasmid-picker";
    picker.appendText("Linked plasmid");
    const select = picker.createEl("select", { attr: { "aria-label": "Linked plasmid" } });
    for (const { file } of linked) {
      const option = select.createEl("option", { text: file.basename });
      option.value = file.path;
    }
    select.value = this.linkedPlasmidPath && linked.some(({ file }) => file.path === this.linkedPlasmidPath)
      ? this.linkedPlasmidPath : linked[0].file.path;
    select.addEventListener("change", () => {
      this.linkedContextPath = note.path;
      this.linkedPlasmidPath = select.value;
      void this.refreshFromActiveLeaf(note);
    });
    this.mapHost.parentElement?.insertBefore(picker, this.mapHost);
    this.linkedPickerEl = picker;
  }

  private async nudgeFeature(
    feature: RenderedFeature,
    which: "start" | "end",
    delta: number,
  ): Promise<void> {
    const nudgeFile = this.currentFile;
    const nudgeLayout = this.currentLayout;
    if (!nudgeFile || !nudgeLayout) return;
    const pLen = nudgeLayout.plasmid.length;
    const isCircular = nudgeLayout.plasmid.topology === "circular";
    let newStart = feature.source.start;
    let newEnd = feature.source.end;
    if (which === "start") {
      newStart = feature.source.start + delta;
      if (isCircular) {
        if (newStart < 1) newStart = pLen;
        else if (newStart > pLen) newStart = 1;
      } else if (newStart < 1 || newStart > pLen) {
        return;
      }
    } else {
      newEnd = feature.source.end + delta;
      if (isCircular) {
        if (newEnd < 1) newEnd = pLen;
        else if (newEnd > pLen) newEnd = 1;
      } else if (newEnd < 1 || newEnd > pLen) {
        return;
      }
    }
    try {
      await this.captureSnapshotThen(
        `Nudge feature '${feature.source.name}' ${which} ${delta > 0 ? "+" : ""}${delta}`,
        (source) => replaceFeatureLineForMutation(source, {
          filePath: nudgeFile.path,
          fallbackYamlIndex: feature.yamlIndex,
          expectedFeature: feature.source,
          fields: { [which]: which === "start" ? newStart : newEnd },
        }),
      );
      await this.logAction(
        "edit-feature",
        `Nudged ${feature.source.name} ${which} ${delta > 0 ? "+" : ""}${delta}`,
      );
    } catch (err) {
      notify.error("Nudge feature", err);
    }
  }

  /**
   * Minimal context menu shown when right-clicking the circular-map SVG
   * background (no feature arc under the cursor). Suppresses the browser's
   * native context menu and offers always-useful map-level actions only.
   * Target: ≤4 items (no-selection state).
   */
  private openMapBackgroundContextMenu(ev: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("Select All features")
        .setIcon("check-square")
        .onClick(() => {
          const rows = this.featureList.querySelectorAll<HTMLElement>(".molbio-feature-row");
          this.selectedIds.clear();
          rows.forEach((row) => {
            const id = row.getAttribute("data-feature-id");
            if (id) this.selectedIds.add(id);
          });
          this.updateSelectionClasses();
          this.updateActionBar();
        }),
    );
    menu.showAtMouseEvent(ev);
  }

  /**
   * Build and display an Obsidian context Menu for a feature without
   * mutating the current selection. Shared by the feature arc right-click
   * handler and the feature list row right-click handler so both call sites
   * produce identical menus.
   */
  private openFeatureContextMenu(feature: RenderedFeature, ev: MouseEvent): void {
    // Reset any pending armed delete from a prior feature.
    if (this.contextDeleteTimer) {
      clearTimeout(this.contextDeleteTimer);
      this.contextDeleteTimer = null;
    }
    this.contextDeleteArmed = false;

    const hasSequence = !!(this.currentLayout?.plasmid.sequence);
    const strandStr =
      feature.source.strand === -1
        ? '"-"'
        : feature.source.strand === 1
          ? '"+"'
          : "0";
    const yaml = `- { name: ${feature.source.name}, start: ${feature.source.start}, end: ${feature.source.end}, strand: ${strandStr}, type: ${feature.source.type} }`;

    const menu = new Menu();

    menu.addItem((item) =>
      item
        .setTitle("Edit feature")
        .setIcon("pencil")
        .onClick(() => this.openEditFeatureModal(feature)),
    );
    menu.addItem((item) =>
      item
        .setTitle("Reveal feature in sequence")
        .setIcon("panel-left")
        .onClick(() => {
          void this.revealFeatureInSequence(feature, true);
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle("Zoom on map")
        .setIcon("maximize-2")
        .onClick(() => {
          this.zoomToFeature(feature.id);
        }),
    );

    // ── Nudge start/end ±1 bp ────────────────────────────────────────────────
    if (this.currentFile && this.currentLayout) {
      const makeNudgeHandler = (
        which: "start" | "end",
        delta: number,
      ) => async () => {
        await this.nudgeFeature(feature, which, delta);
      };

      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Nudge start \u22121")
          .setIcon("chevron-left")
          .onClick(makeNudgeHandler("start", -1)),
      );
      menu.addItem((item) =>
        item
          .setTitle("Nudge start +1")
          .setIcon("chevron-right")
          .onClick(makeNudgeHandler("start", +1)),
      );
      menu.addItem((item) =>
        item
          .setTitle("Nudge end \u22121")
          .setIcon("chevron-left")
          .onClick(makeNudgeHandler("end", -1)),
      );
      menu.addItem((item) =>
        item
          .setTitle("Nudge end +1")
          .setIcon("chevron-right")
          .onClick(makeNudgeHandler("end", +1)),
      );
    }

    menu.addItem((item) =>
      item
        .setTitle(this.contextDeleteArmed ? "Confirm delete" : "Delete feature")
        .setIcon("trash")
        .onClick(() => {
          if (this.contextDeleteArmed) {
            this.contextDeleteArmed = false;
            if (this.contextDeleteTimer) clearTimeout(this.contextDeleteTimer);
            this.contextDeleteTimer = null;
            void this.handleDelete(feature);
          } else {
            this.contextDeleteArmed = true;
            if (this.contextDeleteTimer) clearTimeout(this.contextDeleteTimer);
            this.contextDeleteTimer = setTimeout(() => {
              this.contextDeleteArmed = false;
              this.contextDeleteTimer = null;
            }, 3000);
            notify.warn("Right-click again within 3s to confirm deletion");
          }
        }),
    );

    // Sequence-dependent items: only shown when the plasmid has a sequence.
    // Hiding rather than disabling avoids a block of greyed-out items and
    // the double-separator that would otherwise appear between Delete and
    // Copy name when no sequence is loaded.
    if (hasSequence) {
      menu.addSeparator();
      menu.addItem((item) => {
        item
          .setTitle("Copy sequence")
          .setIcon("copy")
          .onClick(() => this.handleCopySequence(feature));
      });
      menu.addItem((item) => {
        item
          .setTitle("Translate")
          .setIcon("dna")
          .onClick(() => this.handleTranslate(feature));
      });
      menu.addItem((item) => {
        item
          .setTitle("Reverse complement")
          .setIcon("arrow-left-right")
          .onClick(() => this.handleReverseComplement(feature));
      });
      menu.addItem((item) => {
        item
          .setTitle("GC content")
          .setIcon("percent")
          .onClick(() => this.handleGcContent(feature));
      });
      menu.addItem((item) => {
        item
          .setTitle("Export selection…")
          .setIcon("file-down")
          .onClick(() => this.handleExportSelection(feature));
      });
    }

    menu.addSeparator();

    menu.addItem((item) =>
      item
        .setTitle("Copy name")
        .setIcon("type")
        .onClick(() => this.copyText(feature.source.name, "Copied feature name")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Copy coords")
        .setIcon("map-pin")
        .onClick(() =>
          this.copyText(
            `${feature.source.start}..${feature.source.end}`,
            "Copied coordinates",
          ),
        ),
    );
    menu.addItem((item) =>
      item
        .setTitle("Copy YAML line")
        .setIcon("code")
        .onClick(() => this.copyText(yaml, "Copied YAML line")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Copy details")
        .setIcon("info")
        .onClick(() => this.copyText(feature.tooltip, "Copied feature details")),
    );

    // ── Protein structure (CDS / gene features only) ─────────────────────────
    const ftype = feature.source.type;
    if (ftype === "CDS" || ftype === "gene") {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("View protein structure")
          .setIcon("box")
          .onClick(() => {
            if (!this.currentLayout) return;
            // lazy load StructureModal.
            const layout = this.currentLayout;
            void (async () => {
              const { StructureModal } = await import("./structure-modal");
              new StructureModal({
                app: this.app,
                feature: feature.source,
                plasmid: layout.plasmid,
              }).open();
            })();
          }),
      );
    }

    menu.showAtMouseEvent(ev);
  }

  /**
   * Apply a transient "hovered" CSS class mirrored on both the map restriction
   * tick path and its corresponding list row. Analogous to setHover for features.
   */
  private setHoverRestrict(id: string | null): void {
    if (this.prevHoveredRestrictId === id) return;
    if (this.prevHoveredRestrictId) {
      for (const el of this.restrictEls.get(this.prevHoveredRestrictId) ?? []) {
        el.classList.remove("is-hovered");
      }
    }
    if (id) {
      for (const el of this.restrictEls.get(id) ?? []) {
        el.classList.add("is-hovered");
      }
    }
    this.prevHoveredRestrictId = id;
  }

  /**
   * Handle keyboard events fired on the panel container. Arrows cycle the
   * selection through features, Enter opens the edit modal, Delete/Backspace
   * triggers the two-click delete (which arms the action bar), and Escape
   * clears selection and restriction highlight.
   *
   * Guards: does nothing if the event originated in a native/ARIA control, or
   * if there is no loaded layout.
   */
  private handleKeyDown(ev: KeyboardEvent): void {
    // Don't interfere while typing in Obsidian's own inputs or while a focused
    // control is handling Enter/Space itself.
    const target = ev.target as HTMLElement;
    if (target.closest("input, textarea, select, button, a, [contenteditable='true'], [role='tab'], [role='switch'], [role='menuitem'], [role='option']")) return;

    // Only act for events that originated inside our panel.
    if (
      !(ev.target instanceof Node) ||
      !this.contentEl.contains(ev.target)
    )
      return;

    const key = ev.key;

    // Show shortcuts overlay on "?"
    if (key === "?" && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      this.openShortcutsModal();
      ev.preventDefault();
      return;
    }

    if (key === "Escape" && this.drawMode) {
      this.drawMode = false;
      this.cancelDrawGesture();
      this.mapHost.classList.remove("molbio-draw-mode");
      const drawBtn = this.contentEl.querySelector<HTMLButtonElement>(".molbio-view-draw-btn");
      if (drawBtn) {
        drawBtn.setAttribute("aria-pressed", "false");
        drawBtn.classList.remove("is-active");
      }
      ev.preventDefault();
      return;
    }

    if (key === "Escape") {
      this.selectedIds.clear();
      this.lastClickedFeatureId = null;
      this.highlightedRestrictId = null;
      this.updateSelectionClasses();
      this.updateRestrictClasses();
      this.updateActionBar();
      ev.preventDefault();
      return;
    }

    // Cmd/Ctrl+A: select all visible features.
    if ((ev.metaKey || ev.ctrlKey) && key === "a") {
      ev.preventDefault();
      const rows = this.featureList.querySelectorAll<HTMLElement>(".molbio-feature-row");
      this.selectedIds.clear();
      rows.forEach((row) => {
        const id = row.getAttribute("data-feature-id");
        if (id) this.selectedIds.add(id);
      });
      this.updateSelectionClasses();
      this.updateActionBar();
      return;
    }

    // Cmd/Ctrl+Z: undo / redo feature edits.
    if ((ev.metaKey || ev.ctrlKey) && key.toLowerCase() === "z") {
      ev.preventDefault();
      if (ev.shiftKey) {
        this.handleRedo().catch((error: unknown) => notify.error("Redo", error));
      } else {
        this.handleUndo().catch((error: unknown) => notify.error("Undo", error));
      }
      return;
    }

    if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && (key === "]" || key === "[")) {
      if (this.cycleSelectedFeatureStack(key === "]" ? 1 : -1)) {
        ev.preventDefault();
        return;
      }
    }

    if (!this.currentLayout || this.currentLayout.features.length === 0) return;

    // Navigate visible (sorted + filtered) feature rows, not the raw layout array.
    const visibleRows = Array.from(this.featureList.querySelectorAll(".molbio-feature-row")) as HTMLElement[];
    const visibleIds = visibleRows.map((r) => (r).dataset.featureId ?? "");
    if (visibleIds.length === 0) return;

    const features = this.currentLayout.features;
    // For arrow navigation, use the last clicked feature as anchor (or first selected).
    const anchorId = this.lastClickedFeatureId ?? [...this.selectedIds][0] ?? null;
    const currentIdx = visibleIds.indexOf(anchorId ?? "");

    if (key === "ArrowDown" || key === "ArrowRight") {
      ev.preventDefault();
      const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % visibleIds.length;
      const nextId = visibleIds[nextIdx] ?? null;
      // Arrow keys always set single selection (clear multi-select).
      this.selectedIds.clear();
      if (nextId) this.selectedIds.add(nextId);
      this.lastClickedFeatureId = nextId;
      this.updateSelectionClasses();
      this.updateActionBar({ anchorRow: visibleRows[nextIdx] ?? null });
      if (nextId) this.scrollFeatureRowIntoView(nextId);
      return;
    }

    if (key === "ArrowUp" || key === "ArrowLeft") {
      ev.preventDefault();
      const prevIdx =
        currentIdx <= 0 ? visibleIds.length - 1 : currentIdx - 1;
      const prevId = visibleIds[prevIdx] ?? null;
      // Arrow keys always set single selection (clear multi-select).
      this.selectedIds.clear();
      if (prevId) this.selectedIds.add(prevId);
      this.lastClickedFeatureId = prevId;
      this.updateSelectionClasses();
      this.updateActionBar({ anchorRow: visibleRows[prevIdx] ?? null });
      if (prevId) this.scrollFeatureRowIntoView(prevId);
      return;
    }

    if (key === "Enter") {
      if (this.selectedIds.size === 0) return;
      // Enter always edits the first selected feature.
      const firstId = [...this.selectedIds][0];
      const feature = features.find((f: { id: string }) => f.id === firstId);
      if (!feature) return;
      ev.preventDefault();
      this.openEditFeatureModal(feature);
      return;
    }

    if (key === "Delete" || key === "Backspace") {
      if (this.selectedIds.size === 0) return;
      // Expand collapsed actions first so confirmation prompts remain visible.
      if (this.actionBarExpanded === false) {
        this.setActionBarExpanded(true);
      }
      // Delegate to the action bar's Delete button (bulk two-click or single-feature delete).
      const deleteBtn = this.actionBar.querySelector<HTMLButtonElement>(
        ".molbio-action-btn-danger, .molbio-feature-delete, .molbio-workbench-btn--danger",
      );
      if (deleteBtn) {
        ev.preventDefault();
        deleteBtn.click();
      }
    }
  }

  /**
   * Scroll the feature list row for a given id into view inside the feature
   * list container without shifting the outer Plasmid Panel scroll position.
   */
  private scrollFeatureRowIntoView(id: string): void {
    const row = this.featureList.querySelector<HTMLElement>(
      `.molbio-feature-row[data-feature-id="${id}"]`,
    );
    if (!row) return;
    const scroller = this.featureListItems;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) {
      const containerRect = scroller.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const pad = 4;
      if (rowRect.top < containerRect.top + pad) {
        const target = scroller.scrollTop + (rowRect.top - containerRect.top) - pad;
        scroller.scrollTo({ top: Math.max(0, target), behavior: reduceMotion ? "auto" : "smooth" });
      } else if (rowRect.bottom > containerRect.bottom - pad) {
        const target = scroller.scrollTop + (rowRect.bottom - containerRect.bottom) + pad;
        scroller.scrollTo({ top: Math.max(0, target), behavior: reduceMotion ? "auto" : "smooth" });
      }
      return;
    }
    row.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
  }

  /**
   * Show a rich welcome card when the panel has no active plasmid note.
   * Provides quick-start buttons for new users.
   */
  private showWelcomeCard(): void {
    this.showStartMolBioSurface();
  }

  private showNoPlasmidCard(noteName: string): void {
    this.showStartMolBioSurface(noteName);
  }

  /**
   * a note whose properties say it is a plasmid, with no map yet.
   * Its next step is its own sequence, not "open a plasmid note".
   */
  private showAddSequenceCard(file: TFile, linked: Array<{ file: TFile }> = []): void {
    this.setEmptyStartMode(true);
    const card = this.mapHost.createDiv({ cls: "molbio-panel-empty-state molbio-start-molbio-surface" });
    card.createEl("h3", { cls: "molbio-panel-empty-title molbio-start-molbio-title", text: "This plasmid has no sequence yet." });
    card.createEl("p", {
      cls: "molbio-panel-empty-desc molbio-start-molbio-desc",
      text: `Add the sequence of ${file.basename} to draw its map here and in the note.`,
    });
    const add = card.createEl("button", { cls: "molbio-add-sequence-link", text: "Add sequence…", attr: { type: "button" } });
    add.addEventListener("click", () => {
      void import("./sequence-recovery-modal").then(({ SequenceRecoveryModal }) => {
        new SequenceRecoveryModal({ app: this.app, file }).open();
      }).catch((error) => notify.error("Add sequence", error));
    });
    // The routes the start card offered stay reachable, quietly, below the one action for this note.
    const more = card.createDiv({ cls: "molbio-start-molbio-footer molbio-start-molbio-footer--secondary" });
    const link = (label: string, run: () => void): HTMLButtonElement => {
      const btn = more.createEl("button", { cls: "molbio-start-molbio-footer-link", text: label, attr: { type: "button" } });
      btn.addEventListener("click", (ev) => { ev.stopPropagation(); run(); });
      return btn;
    };
    for (const candidate of linked.slice(0, 3)) {
      link(`Show linked map: ${candidate.file.basename}`, () => {
        this.linkedContextPath = file.path;
        this.linkedPlasmidPath = candidate.file.path;
        void this.refreshFromActiveLeaf(file);
      });
    }
    link("Start with a sequence", () => executeWorkbenchCommand(this.app, "new-plasmid"));
    // As on the start card: the sample while the vault has no plasmid, the library once it has one.
    let sampleRun = (): void => { void this.createSamplePlasmid(); };
    const sample = link(occupiedSamplePlasmid(this.app) ? "Open pUC19 sample" : "Install pUC19 + sample notes", () => sampleRun());
    void loadVaultPlasmids(this.app).then((entries) => {
      if (!sample.isConnected || entries.length < 1) return;
      sample.setText("Plasmid library");
      sampleRun = () => executeWorkbenchCommand(this.app, "open-library");
    }).catch(() => undefined);
    link("Notebook", () => executeWorkbenchCommand(this.app, "open-notebook-index"));
    link("Shortcuts", () => this.openShortcutsModal());
    link("All actions", () => {
      void import("./all-actions-modal").then(({ openAllActionsModal }) => openAllActionsModal(this.app, file))
        .catch((error) => notify.error("All actions", error));
    });
  }

  private shortcutsOpenInFlight = false;

  private openShortcutsModal(): void {
    if (executeWorkbenchCommand(this.app, "show-shortcuts")) return;
    if (this.shortcutsOpenInFlight) return;
    this.shortcutsOpenInFlight = true;
    void import("./shortcuts-modal")
      .then(({ ShortcutsModal }) => {
        new ShortcutsModal(this.app).open();
      })
      .catch((error) => notify.error("Open shortcuts", error))
      .finally(() => {
        this.shortcutsOpenInFlight = false;
      });
  }

  private showStartMolBioSurface(noteName?: string): void {
    this.setEmptyStartMode(true);
    // Use the same 3-card action stack for both first-run and returning empty
    // states, adding a welcome banner above the cards on first run.
    const isFirstRun = this.molbioPlugin()?.settings?.firstRunComplete === false;
    const card = this.mapHost.createDiv({
      cls: isFirstRun
        ? "molbio-panel-empty-state molbio-start-molbio-surface molbio-start-molbio-surface--first-run"
        : "molbio-panel-empty-state molbio-start-molbio-surface",
    });

    if (isFirstRun) {
      // First-run welcome banner: tiny tinted strip above the eyebrow so
      // the unified hero still acknowledges newcomers. The stylesheet
      // tones the background; this view only paints the class + copy.
      const banner = card.createDiv({
        cls: "molbio-start-molbio-banner",
      });
      banner.createSpan({
        cls: "molbio-start-molbio-banner-text",
        text: "New here? Start with pUC19.",
      });
    }

    // The eyebrow gets 4 px of bottom padding and a tighter letter-spacing
    // (0.06em instead of the inherited 0.08em) so it separates from the
    // title below it.
    card.createDiv({
      cls: "molbio-panel-empty-eyebrow molbio-start-molbio-eyebrow",
      text: "Workbench",
    });
    card.createEl("h3", {
      cls: "molbio-panel-empty-title molbio-start-molbio-title",
      text: "Start MolBio",
    });
    const emptyDescription = card.createEl("p", {
      cls: "molbio-panel-empty-desc molbio-start-molbio-desc",
      text: noteName
        ? "No plasmid map."
        : "Create or open a plasmid.",
    });

    // Start With Sequence and Import both fire `new-plasmid`, so they are
    // one card. The Notebook link sits with the other help links in the
    // footer row below.
    const pUC19AlreadyInstalled = occupiedSamplePlasmid(this.app) !== null;
    const primaryAction = {
      id: "welcome-create-sample",
      // Copy matches the welcome modal so a user
      // who hits both surfaces (panel card here + welcome modal first-card)
      // reads the same canonical action. The welcome card also names the
      // sample folder the files go into; the panel keeps the short
      // description.
      label: pUC19AlreadyInstalled ? "Open pUC19 sample" : "Install pUC19 + sample notes",
      icon: pUC19AlreadyInstalled ? "dna" : "flask-conical",
      description: pUC19AlreadyInstalled ? "Continue with the installed sample." : "Sample plasmid and notes.",
      tone: "primary",
    } satisfies Parameters<typeof renderWorkbenchActionButton>[1];
    const createPlasmidAction = {
      id: "welcome-create-new",
      label: "Start with a sequence",
      icon: "file-plus",
      description: "Paste, import, or fetch DNA.",
    } satisfies Parameters<typeof renderWorkbenchActionButton>[1];
    const openLibraryAction = {
      id: "open-library",
      label: "Open plasmid library",
      icon: "library-big",
      description: "Browse saved plasmids.",
      commandId: "open-library",
    } satisfies Parameters<typeof renderWorkbenchActionButton>[1];

    const ctx: ActionContext = {
      app: this.app,
      currentFile: this.currentFile,
      currentPlasmid: null,
      localHandlers: {
        "welcome-create-sample": () => {
          void this.createSamplePlasmid();
        },
        "welcome-create-new": () => {
          executeWorkbenchCommand(this.app, "new-plasmid");
        },
      },
    };

    const actions = card.createDiv({
      cls: "molbio-panel-empty-actions molbio-start-molbio-actions",
    });

    // Single 3-card stack for both first-run and returning empty states.
    //
    // The "Open plasmid library" card is gated on the
    // vault's plasmid count. On a brand-new vault with zero plasmids, the
    // library IS empty, so the card would be a dead end (open the library → see
    // a blank list). Render the create/create-sample pair first, then
    // async-resolve the vault plasmid count and append the library card
    // only when count >= 1. The async append avoids blocking the first
    // paint and matches the existing pattern of post-mount enrichment for
    // this surface. Worst case (count == 0) we render two cards and the
    // user sees no flash; otherwise the library card lands within one
    // microtask after the vault scan completes.
    //
    // Icon alignment: the flask / file-plus / library-big icons
    // would render ~1 px below cap-height of the H4 card title because the
    // `.molbio-start-molbio-action` grid centres the icon against the
    // full copy block (title + description) rather than aligning to the
    // title row. The helper post-processes each rendered action card to align
    // the icon glyph to the title baseline: the class centres the button's
    // content and shifts the icon up by 1 px so the optical centerline
    // matches the H4 cap-height.
    const alignActionCardIconBaseline = (host: HTMLElement): void => {
      const btn = host.lastElementChild as HTMLElement | null;
      if (!btn) return;
      btn.addClass("molbio-start-molbio-action--icon-aligned");
    };

    for (const action of [primaryAction, createPlasmidAction]) {
      renderWorkbenchActionButton(
        actions,
        action,
        ctx,
        {
          extraClass: "molbio-panel-empty-action molbio-start-molbio-action",
          showDescription: true,
        },
      );
      alignActionCardIconBaseline(actions);
    }
    const sampleActionEl = actions.firstElementChild;
    // Snapshot the actions host so we can append the library card from the
    // async path below without holding a closure over a re-rendered tree.
    const actionsHost = actions;
    void loadVaultPlasmids(this.app)
      .then((entries) => {
        // Defensive: bail if the panel re-rendered while we were resolving.
        if (!actionsHost.isConnected) return;
        if (entries.length >= 1) {
          if (noteName) emptyDescription.setText("Open a plasmid note to see its map.");
          sampleActionEl?.remove();
          renderWorkbenchActionButton(
            actionsHost,
            openLibraryAction,
            ctx,
            {
              extraClass: "molbio-panel-empty-action molbio-start-molbio-action",
              showDescription: true,
            },
          );
          alignActionCardIconBaseline(actionsHost);
        }
      })
      .catch(() => {
        // Vault scan failed (rare — only on teardown). Fall back to
        // rendering the library card so existing users
        // are not orphaned without the link.
        if (!actionsHost.isConnected) return;
        renderWorkbenchActionButton(
          actionsHost,
          openLibraryAction,
          ctx,
          {
            extraClass: "molbio-panel-empty-action molbio-start-molbio-action",
            showDescription: true,
          },
        );
        alignActionCardIconBaseline(actionsHost);
      });

    // The help off-ramps render in ONE flex-wrap row (Notebook / shortcuts /
    // all actions) so the user sees a tidy cluster that wraps cleanly,
    // never a lonely orphan link. We keep the existing
    // `--secondary` CSS class (which already wires flex-wrap + gap).
    //
    // The welcome panel is dismissed-once, so first-run users
    // who close it have no on-screen path back to glossary/shortcuts/all-
    // actions. A row of quiet help off-ramps keeps discoverability
    // alive after modal dismissal. The links route through Obsidian's command
    // registry (executeCommandById) rather than instantiating modals
    // directly so a single shape covers both the workspace-prefixed and
    // bare command id variants Obsidian uses, and failure falls back to a
    // notify hint instead of a silent no-op.
    //
    // First-run and returning users see the SAME helper row (no branched
    // off-ramps), so the empty hero is identical across states.
    const helpRow = card.createDiv({
      cls: "molbio-start-molbio-footer molbio-start-molbio-footer--secondary",
    });
    // The row tolerates narrow panels: each link stays tight (no individual
    // stretch), the cluster is centred, and it wraps cleanly when there isn't
    // horizontal room for one row.
    helpRow.addClass("molbio-start-molbio-footer--wrap");

    const footerLink = helpRow.createEl("button", {
      cls: "molbio-start-molbio-footer-link",
      text: "Notebook",
      attr: {
        type: "button",
        title: "Open Notebook",
        "aria-label": "Notebook: Open Notebook",
      },
    });
    footerLink.addEventListener("click", (ev) => {
      ev.stopPropagation();
      executeWorkbenchCommand(this.app, "open-notebook-index");
    });

    const shortcutsLink = helpRow.createEl("button", {
      cls: "molbio-start-molbio-footer-link",
      text: "Shortcuts",
      attr: {
        type: "button",
        title: "Open the keyboard-shortcuts reference",
        "aria-label": "Shortcuts: Show keyboard shortcuts",
      },
    });
    shortcutsLink.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.openShortcutsModal();
    });

    const allActionsLink = helpRow.createEl("button", {
      cls: "molbio-start-molbio-footer-link",
      text: "All actions",
      attr: {
        type: "button",
        title: "Open the All Actions grid (every MolBio command)",
        "aria-label": "All actions: Browse all actions",
      },
    });
    allActionsLink.addEventListener("click", (ev) => {
      ev.stopPropagation();
      // Mirror the dynamic-import shape used in main.ts
      // so the All Actions modal's transitive deps stay off the empty-hero
      // render path until a user actually clicks the link.
      import("./all-actions-modal").then(({ openAllActionsModal }) => {
        openAllActionsModal(this.app, this.currentFile);
      }).catch(() => {
        notify.warn("All actions is not available");
      });
    });

  }

  /**
   * Panel empty-state "Install pUC19 + sample notes" action: install the
   * sample files, then open pUC19 in the main area. The panel is already
   * visible here because the user opened it, so it follows the new note.
   */
  public async createSamplePlasmid(): Promise<void> {
    let sampleFile: TFile | null;
    try {
      sampleFile = await PlasmidView.installSampleFiles(this.app);
    } catch (err) {
      notify.error("Sample install", err);
      return;
    }
    if (sampleFile) await this.app.workspace.getLeaf(false).openFile(sampleFile);
  }

  /**
   * Write the sample workspace (pUC19, its primer list, and the numbered
   * sample notes) into the sample folder and return the pUC19 note.
   * Opens nothing: the welcome and Home installers (main.ts
   * `installSampleWorkspace`) open the Molecular Workbench on the result, so
   * the install needs no plasmid panel. Reuse compatible samples and put a
   * fresh workspace in a subfolder when older examples occupy those paths.
   *
   * No activity entry is logged, so the install adds no activity appendix.
   * The note's own frontmatter
   * (`source`/`molbio-operation: molbio-sample-plasmid`) already records
   * where it came from, and the numbered sample notes never had one.
   */
  public static async installSampleFiles(app: App): Promise<TFile | null> {
    const workspace = await findSampleWorkspace(app);
    if (!workspace) throw new Error("Both sample folders are inside export packages.");
    const { folder, reference, complete } = workspace;
    if (complete && reference) {
      await assertCurrentSampleReference(app, reference, reference.path);
      notify.ok("Samples already installed. Opening pUC19.");
      return reference;
    }
    await ensureGeneratedOutputFolder(app, folder);
    const samplePath = `${folder}/pUC19.md`;
    let sampleFile = reference;
    let createdPrimary = false;

    if (!sampleFile) {
      const sample = { ...PUC19_SAMPLE, id: createMolBioId("mbp") };
      const sampleBody = dedupeWorkbenchSummary(buildWorkbenchPlasmidNote(sample, {
        mode: "created",
        source: "MolBio sample plasmid",
        timestamp: localDate(),
        extraFrontmatter: {
          ...plasmidAliasFrontmatter(app, samplePath, PUC19_SAMPLE.name),
          tags: ["sample"],
        },
        aboutNotes: [
          `${PUC19_SAMPLE.name}, ${PUC19_SOURCE}. Circular, 2,686 bp.`,
          `Open [[${folder}/${SAMPLE_PROJECT_FILENAME}|Sample Project]] to try a restriction digest and save your result.`,
        ],
      }));

      const created = await app.vault.create(samplePath, sampleBody);
      sampleFile = created instanceof TFile ? created : null;
      createdPrimary = true;
      if (sampleFile) {
        try {
          await syncPlasmidMetadata(app, sampleFile, sample);
        } catch (err) {
          console.warn("MolBio: failed to sync sample plasmid metadata", err);
        }
      }
    }

    if (!sampleFile) return null;
    const installedPath = sampleFile.path;
    const sampleWorkspace = await PlasmidView.createSampleWorkspaceNotes(app, folder, sampleFile);
    await assertCurrentSampleReference(app, sampleFile, installedPath);
    const createdCount = sampleWorkspace.created.length + (createdPrimary ? 1 : 0);
    if (createdCount > 0) {
      notify.ok(`Added ${createdCount} sample file${createdCount === 1 ? "" : "s"} to ${folder}.`);
    } else {
      notify.ok("Samples already installed. Opening pUC19.");
    }
    return sampleFile;
  }

  private static async createSampleWorkspaceNotes(app: App, folder: string, reference: TFile): Promise<{ created: string[]; skipped: string[] }> {
    const samplePlasmidPath = reference.path;
    const created: string[] = [];
    const skipped: string[] = [];
    const installedAt = new Date();
    const installedDate = localDate(installedAt);
    const projectPath = `${folder}/${SAMPLE_PROJECT_FILENAME}`;
    const reportPath = `${folder}/${SAMPLE_DIGEST_FILENAME}`;
    const msaPath = `${folder}/${SAMPLE_MSA_FILENAME}`;
    const sangerPath = `${folder}/${SAMPLE_SANGER_MSA_FILENAME}`;
    const protocolPath = `${folder}/${SAMPLE_PROTOCOL_FILENAME}`;
    const articlePath = `${folder}/${SAMPLE_ARTICLE_FILENAME}`;
    const plateCsvPath = `${folder}/${SAMPLE_PLATE_CSV_FILENAME}`;
    const petPath = `${folder}/${SAMPLE_PET28A_FILENAME}`;
    const pbrPath = `${folder}/${SAMPLE_PBR322_FILENAME}`;
    const gfpPath = `${folder}/${SAMPLE_FRAGMENT_FILENAME}`;
    const assembledPath = `${folder}/${SAMPLE_ASSEMBLED_FILENAME}`;
    let sangerTraces: ReturnType<typeof buildSampleSangerTraces> | null = null;
    const getSangerTraces = () => {
      sangerTraces ??= buildSampleSangerTraces();
      return sangerTraces;
    };
    let verifiedSangerFwdPath = `${folder}/${SAMPLE_SANGER_FWD_FILENAME}`;
    for (const sample of buildMolBioSampleWorkspaceNotes(app, folder, samplePlasmidPath, installedAt)) {
      const existing = app.vault.getAbstractFileByPath(sample.path);
      const superseded = sample.skipIfPathExists
        ? app.vault.getAbstractFileByPath(sample.skipIfPathExists)
        : null;
      if (existing || superseded) {
        skipped.push(sample.path);
        if (sample.path === reportPath && existing) {
          const existingReportSource = existing instanceof TFile ? await readCurrentSampleNote(app, existing) : null;
          const extractedGel = existingReportSource ? extractSampleGelPath(existingReportSource) : null;
          if (!isValidSampleGelPath(folder, extractedGel)) {
            throw new Error("The sample digest report changed during installation. Try installing the samples again.");
          }
          const targetGelPath = extractedGel;
          const gelBytes = new Uint8Array(sampleDigestGelBytes());
          if (await matchesSampleBinary(app, targetGelPath, gelBytes)) {
            skipped.push(targetGelPath);
          } else if (!app.vault.getAbstractFileByPath(targetGelPath)) {
            await writeSampleBinaryAsset(app, targetGelPath, sampleBinaryArrayBuffer(gelBytes));
            if (!await matchesSampleBinary(app, targetGelPath, gelBytes)) {
              throw new Error("The sample digest gel changed during installation. Try installing the samples again.");
            }
            created.push(targetGelPath);
          } else {
            throw new Error(`The sample digest gel at ${targetGelPath} does not match the bundled asset. Try installing the samples again.`);
          }
        } else if (sample.path === sangerPath && existing) {
          const existingSangerSource = existing instanceof TFile ? await readCurrentSampleNote(app, existing) : null;
          const referencedTraces = existingSangerSource ? extractSampleSangerTracePaths(existingSangerSource) : {};
          if (!isValidSampleTracePath(folder, referencedTraces.forward)
            || !isValidSampleTracePath(folder, referencedTraces.reverse)) {
            throw new Error("The sample Sanger review changed during installation. Try installing the samples again.");
          }
          const [fwdTrace, revTrace] = getSangerTraces();
          const pairs: Array<{ trace: typeof fwdTrace; targetPath: string; isForward: boolean }> = [
            { trace: fwdTrace, targetPath: referencedTraces.forward, isForward: true },
            { trace: revTrace, targetPath: referencedTraces.reverse, isForward: false },
          ];
          for (const { trace, targetPath, isForward } of pairs) {
            if (await matchesSampleBinary(app, targetPath, trace.bytes)) {
              skipped.push(targetPath);
            } else if (!app.vault.getAbstractFileByPath(targetPath)) {
              await writeSampleBinaryAsset(app, targetPath, sampleBinaryArrayBuffer(trace.bytes));
              if (!await matchesSampleBinary(app, targetPath, trace.bytes)) {
                throw new Error("A sample Sanger trace changed during installation. Try installing the samples again.");
              }
              created.push(targetPath);
            } else {
              throw new Error(`The sample Sanger trace at ${targetPath} does not match the bundled asset. Try installing the samples again.`);
            }
            if (isForward) verifiedSangerFwdPath = targetPath;
          }
        }
        continue;
      }
      let body = sample.body;
      let verifiedReportGelPath: string | null = null;
      let reportGelBytes: Uint8Array | null = null;
      if (sample.path === reportPath) {
        await assertCurrentSampleReference(app, reference, samplePlasmidPath);
        reportGelBytes = new Uint8Array(sampleDigestGelBytes());
        verifiedReportGelPath = await ensureSampleDigestGel(app, folder, created, skipped);
        if (!await matchesSampleBinary(app, verifiedReportGelPath, reportGelBytes)) {
          throw new Error("The sample digest gel changed during installation. Try installing the samples again.");
        }
        body = buildSampleDigestReportNote({
          sourceNotePath: samplePlasmidPath,
          gelImagePath: verifiedReportGelPath,
          createdAt: installedAt.toISOString(),
          molbioId: createMolBioId("mbp"),
        });
      } else if (sample.path === msaPath) {
        const originMsaId = await resolveSampleOriginMsaId(app, msaPath);
        body = buildSampleMsaNote({ molbioId: originMsaId });
      } else if (sample.path === assembledPath) {
        await assertCurrentSamplePlasmid(app, petPath, PET28A_SAMPLE);
        await assertCurrentSamplePlasmid(app, gfpPath, GFP_FRAGMENT_SAMPLE);
        const assembledAliasesRaw = plasmidAliasFrontmatter(app, assembledPath, "pET-28a(+)-EGFP").aliases;
        const assembledAliases = Array.isArray(assembledAliasesRaw)
          ? assembledAliasesRaw.filter((value): value is string => typeof value === "string")
          : undefined;
        body = dedupeWorkbenchSummary(buildSampleAssembledConstructNote({
          petPath,
          gfpPath,
          projectPath,
          protocolPath,
          articlePath,
          createdDate: installedDate,
          molbioId: createMolBioId("mbp"),
          aliases: assembledAliases,
        }));
      } else if (sample.path === sangerPath) {
        await assertCurrentSampleReference(app, reference, samplePlasmidPath);
        const [fwdTrace, revTrace] = getSangerTraces();
        const existingPlateFile = app.vault.getAbstractFileByPath(plateCsvPath);
        let verifiedFwdPath: string;
        if (existingPlateFile) {
          const existingPlateSource = existingPlateFile instanceof TFile ? await readCurrentSampleNote(app, existingPlateFile) : null;
          const platePreferredFwd = existingPlateSource ? extractSamplePlateTracePath(existingPlateSource) : null;
          if (!isValidSampleTracePath(folder, platePreferredFwd)) {
            throw new Error("The sample plate map changed during installation. Try installing the samples again.");
          }
          if (await matchesSampleBinary(app, platePreferredFwd, fwdTrace.bytes)) {
            skipped.push(platePreferredFwd);
            verifiedFwdPath = platePreferredFwd;
          } else if (!app.vault.getAbstractFileByPath(platePreferredFwd)) {
            await writeSampleBinaryAsset(app, platePreferredFwd, sampleBinaryArrayBuffer(fwdTrace.bytes));
            created.push(platePreferredFwd);
            verifiedFwdPath = platePreferredFwd;
          } else {
            throw new Error(`The sample Sanger trace at ${platePreferredFwd} does not match the bundled asset. Try installing the samples again.`);
          }
        } else {
          verifiedFwdPath = await ensureSampleBinaryAsset(app, folder, fwdTrace.filename, fwdTrace.bytes, created, skipped);
        }
        const verifiedRevPath = await ensureSampleBinaryAsset(app, folder, revTrace.filename, revTrace.bytes, created, skipped);
        if (!await matchesSampleBinary(app, verifiedFwdPath, fwdTrace.bytes)
          || !await matchesSampleBinary(app, verifiedRevPath, revTrace.bytes)) {
          throw new Error("A sample Sanger trace changed during installation. Try installing the samples again.");
        }
        verifiedSangerFwdPath = verifiedFwdPath;
        body = buildSampleSangerMsaNote({
          samplePlasmidPath,
          forwardTracePath: verifiedFwdPath,
          reverseTracePath: verifiedRevPath,
          molbioId: createMolBioId("mbp"),
        });
      } else if (sample.path === plateCsvPath) {
        const [fwdTrace] = getSangerTraces();
        if (!await matchesSampleBinary(app, verifiedSangerFwdPath, fwdTrace.bytes)) {
          throw new Error("A sample Sanger trace changed during installation. Try installing the samples again.");
        }
        body = buildSamplePlateMapCsv({
          samplePlasmidPath,
          petPath,
          pbrPath,
          assembledPath,
          forwardTracePath: verifiedSangerFwdPath,
        });
      }
      const createdNote = await app.vault.create(sample.path, body);
      if (sample.path === reportPath) {
        if (!verifiedReportGelPath || !reportGelBytes
          || !await matchesSampleBinary(app, verifiedReportGelPath, reportGelBytes)) {
          throw new Error("The sample digest gel changed during installation. Try installing the samples again.");
        }
      } else if (sample.path === assembledPath) {
        await assertCurrentSamplePlasmid(app, petPath, PET28A_SAMPLE);
        await assertCurrentSamplePlasmid(app, gfpPath, GFP_FRAGMENT_SAMPLE);
      } else if (sample.path === sangerPath) {
        const [fwdTrace, revTrace] = getSangerTraces();
        const createdFile = createdNote instanceof TFile ? createdNote : app.vault.getAbstractFileByPath(sample.path);
        const writtenSource = createdFile instanceof TFile ? await readCurrentSampleNote(app, createdFile) : null;
        const writtenRefs = writtenSource ? extractSampleSangerTracePaths(writtenSource) : {};
        if (!isValidSampleTracePath(folder, writtenRefs.forward)
          || !isValidSampleTracePath(folder, writtenRefs.reverse)
          || writtenRefs.forward !== verifiedSangerFwdPath
          || !await matchesSampleBinary(app, writtenRefs.forward, fwdTrace.bytes)
          || !await matchesSampleBinary(app, writtenRefs.reverse, revTrace.bytes)) {
          throw new Error("A sample Sanger trace changed during installation. Try installing the samples again.");
        }
      }
      created.push(sample.path);
    }
    return { created, skipped };
  }

  private syncLinearViewBtn(): void {
    if (this.linearViewBtn) {
      this.linearViewBtn.disabled = !this.currentLayout;
      // No inline opacity stamp here: it would shadow
      // the shared `button:disabled { opacity: var(--molbio-disabled-
      // opacity) }` baseline. `.molbio-view-heatmap-
      // toggle` has no more-specific `:disabled` rule of its own, so the
      // baseline applies automatically once `disabled` is toggled above.
    }
    // Gate the Connections Center button on a plasmid being loaded so the
    // empty hero state stays calm and does not offer an unavailable action.
    const hasLayout = !!this.currentLayout;
    if (this.connectionsBtn) {
      this.connectionsBtn.disabled = !hasLayout;
      this.connectionsBtn.style.display = hasLayout ? "" : "none";
    }
  }

  private syncMapScopedControls(): void {
    const hasMap = !!(this.currentLayout && this.currentSvg);
    const hasCircularMap = hasMap && this.currentLayout?.plasmid.topology === "circular";
    if (this.featureHeader) {
      this.featureHeader.style.display = hasMap ? "" : "none";
    }
    if (this.featureList) {
      this.featureList.style.display = hasMap ? "" : "none";
    }
    if (this.addFeatureBtn) {
      this.addFeatureBtn.disabled = !hasMap;
    }
    if (this.drawFeatureBtn) {
      this.drawFeatureBtn.disabled = !hasCircularMap;
      this.drawFeatureBtn.style.display = hasCircularMap ? "" : "none";
      if (!hasCircularMap) {
        this.drawFeatureBtn.setAttribute("aria-pressed", "false");
        this.drawFeatureBtn.classList.remove("is-active");
      }
    }
    if (!hasCircularMap && this.drawMode) {
      this.drawMode = false;
      this.cancelDrawGesture();
      this.mapHost?.classList.remove("molbio-draw-mode");
    }
  }

  /**
   * keep the title-row "Show in Inventory" chip in sync with
   * the active note's `inventory-stocks` frontmatter. Hides the chip entirely
   * when no stocks are linked (rather than showing a disabled stub) so the
   * row stays visually calm — matches the surrounding heatmap-toggle pattern.
   * Updates the label to show the current count and the tooltip to reflect
   * singular vs plural.
   */
  private setInventoryChipVisible(visible: boolean): void {
    const chip = this.inventoryChipBtn;
    if (!chip) return;
    chip.hidden = !visible;
    if (typeof chip.toggle === "function") {
      chip.toggle(visible);
    } else {
      chip.style.display = visible ? "" : "none";
    }
  }

  private syncInventoryChip(count: number, hasPlasmid: boolean = true): void {
    if (!this.inventoryChipBtn || !this.inventoryChipLabel) return;

    const iconHost = this.inventoryChipBtn.querySelector<HTMLElement>(
      ".molbio-view-inventory-chip-icon",
    );
    if (count <= 0 && !hasPlasmid) {
      this.setInventoryChipVisible(false);
      this.inventoryChipBtn.classList.remove("molbio-view-inventory-chip-empty");
      this.inventoryChipWasVisible = false;
      return;
    }
    if (count <= 0) {
      this.setInventoryChipVisible(true);
      // The empty-state class styles the chip as a calm call to action: dashed
      // border, faint text and icon, and subtle hover and focus feedback.
      this.inventoryChipBtn.classList.add("molbio-view-inventory-chip-empty");
      if (iconHost) {
        iconHost.empty();
        setIcon(iconHost, "package-plus");
      }
      this.inventoryChipLabel.setText("Register stock");
      const emptyTooltip = "Register an inventory stock linked to this plasmid";
      this.setHeaderActionTooltip(this.inventoryChipBtn, emptyTooltip);
      this.inventoryChipWasVisible = false;
      return;
    }
    const wasVisible = this.inventoryChipWasVisible;
    this.setInventoryChipVisible(true);
    this.inventoryChipBtn.classList.remove("molbio-view-inventory-chip-empty");
    if (iconHost) {
      iconHost.empty();
      setIcon(iconHost, "package");
    }
    this.inventoryChipLabel.setText(`${count} ${count === 1 ? "stock" : "stocks"}`);
    const tooltip = `Show ${count} linked inventory item${count === 1 ? "" : "s"}`;
    this.setHeaderActionTooltip(this.inventoryChipBtn, tooltip);
    this.inventoryChipWasVisible = true;

    // announce hidden → visible transition for SR users.
    // The visual chip fade-in is silent for AT — this fills the gap. We
    // clear the message after a short delay so a second transition (e.g.,
    // closing + reopening the note) re-announces instead of being deduped
    // by aria-live's identical-content suppression.
    if (!wasVisible && this.inventoryChipSrLive) {
      const liveRegion = this.inventoryChipSrLive;
      const message = `${count} linked stock${count === 1 ? "" : "s"} now available — see header.`;
      liveRegion.setText(message);
      window.setTimeout(() => {
        // Only clear if the message is still ours (a later sync may have
        // overwritten it with a fresher announcement).
        if (liveRegion.textContent === message) liveRegion.setText("");
      }, 800);
    }
  }

  /**
   * Export the active plasmid is handled by the
   * `excalidraw-export-active-note` command in main.ts.
   */
  private async openLinearView(): Promise<void> {
    const sourceFile = this.currentFile;
    if (!sourceFile || !this.currentLayout?.plasmid) {
      notify.warn("No plasmid loaded. Open a note that contains a plasmid code block.");
      return;
    }
    await openMolecularWorkbenchSequence(this.app, sourceFile);
  }

  private hideHint(): void {
    this.hint.hide();
  }
}

/**
 * Open the Molecular Workbench Sequence facet for one exact vault file.
 *
 * This deliberately routes by `file.path`, never by the plasmid's biological
 * display name, and never inserts a ```sequence block at the active editor
 * cursor, which could silently modify an unrelated note when the panel and
 * editor are showing different files.
 */
export async function openMolecularWorkbenchSequence(app: App, sourceFile: TFile): Promise<void> {
  await openMolecularWorkbenchFile(app, sourceFile, "sequence");
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Nicer human-readable type labels for the feature list meta line.
 * Leaves unknown types alone.
 */
function prettyType(type: string): string {
  const pretty: Record<string, string> = {
    CDS: "CDS",
    rep_origin: "origin",
    protein_bind: "binding",
    primer_bind: "primer",
    misc_feature: "misc",
    polyA_signal: "polyA",
  };
  return pretty[type] ?? type;
}

function stopSummaryForProtein(protein: string): string {
  const stops = (protein.match(/\*/g) || []).length;
  if (stops === 0) return "no stop codons";
  const firstStop = protein.indexOf("*") + 1;
  if (stops === 1 && protein.endsWith("*")) return `terminal stop at aa ${firstStop}`;
  return `${stops} stop codons; first at aa ${firstStop}`;
}

// Avoid an unused-import warning while keeping the type import for clarity.
type _FeatureRef = Feature;

// Compatibility fallback for vaults that already have sample pUC19.md or Primers.md at the vault root.
const LEGACY_SAMPLE_PLASMID_PATH = "pUC19.md";
const ROOT_PRIMER_LIBRARY_PATH = "Primers.md";
// Frontmatter `source` / `molbio-operation` slug that buildWorkbenchPlasmidNote
// derives from the installer's "MolBio sample plasmid" source label.
const SAMPLE_PLASMID_OPERATION = "molbio-sample-plasmid";

function sampleWorkspaceFolderAt(root: string, index: number): string {
  return index <= 0 ? root : `${root}/Updated Samples${index === 1 ? "" : `-${index}`}`;
}

/** Existing additive installations, newest number first, including gaps left by moved folders. */
function updatedSampleFolders(app: App, root: string): string[] {
  const rootFolder = app.vault.getAbstractFileByPath(root);
  if (!(rootFolder instanceof TFolder)) return [];
  const folders: { index: number; path: string }[] = [];
  for (const folder of rootFolder.children ?? []) {
    if (!(folder instanceof TFolder)) continue;
    const match = /^Updated Samples(?:-([1-9]\d*))?$/.exec(folder.name);
    if (!match) continue;
    const index = Number(match[1] ?? 1);
    if (Number.isSafeInteger(index) && folder.path === sampleWorkspaceFolderAt(root, index)) folders.push({ index, path: folder.path });
  }
  return folders.sort((a, b) => b.index - a.index).map(folder => folder.path);
}

/**
 * Where a sample install can be, in the order the installer and the picker
 * search: each sample folder's additive installs, newest first, then the
 * sample folders, the one new output goes to first.
 */
function sampleFolders(app: App) {
  const roots = generatedFolders(app, "Samples");
  const candidates = [...roots.flatMap((root) => updatedSampleFolders(app, root)), ...roots];
  // Probe a prospective file so even a folder with only a package marker is excluded.
  const exportRoots = vaultExportRoots(app, candidates.map(folder => ({ path: `${folder}/pUC19.md` })));
  const folders = candidates.filter(folder => !isExportedPath(folder, exportRoots));
  return { folders, root: roots.find(root => folders.includes(root)) };
}

/** An edited sample still reserves its filename when the user requests a fresh copy. */
function occupiedSamplePlasmid(app: App): TFile | null {
  for (const folder of sampleFolders(app).folders) {
    const file = app.vault.getAbstractFileByPath(`${folder}/pUC19.md`);
    if (file instanceof TFile) return file;
  }
  return findLegacySamplePlasmid(app);
}

export async function findInstalledSamplePlasmid(app: App, id: "pUC19" | "pBR322" = "pUC19", forCopy = false): Promise<TFile | null> {
  const workspace = await findSampleWorkspace(app);
  if (id === "pBR322") return workspace?.pbr ?? null;
  return workspace?.reference ?? (forCopy ? (occupiedSamplePlasmid(app) ?? await findLegacySamplePlasmidAsync(app)) : null);
}

export async function hasCurrentSampleWorkspace(app: App): Promise<boolean> {
  return (await findSampleWorkspace(app))?.complete === true;
}

function isLegacySampleFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  return fm?.source === SAMPLE_PLASMID_OPERATION
    || fm?.["molbio-operation"] === SAMPLE_PLASMID_OPERATION;
}

function parseMarkdownFrontmatterRecord(source: string): Record<string, unknown> | null {
  const fmMatch = source.replace(/^\uFEFF/, "").match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return null;
  try {
    const parsed = parseDocument(fmMatch[1]).toJS();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function frontmatterHasMolbioId(fm: Record<string, unknown> | null | undefined, id: string): boolean {
  if (!fm) return false;
  const underscore = typeof fm.molbio_id === "string" ? fm.molbio_id.trim() : "";
  const hyphen = typeof fm["molbio-id"] === "string" ? fm["molbio-id"].trim() : "";
  return underscore === id || hyphen === id;
}

function findLegacySamplePlasmid(app: App): TFile | null {
  const legacy = app.vault.getAbstractFileByPath(LEGACY_SAMPLE_PLASMID_PATH);
  if (!(legacy instanceof TFile) || legacy.path !== LEGACY_SAMPLE_PLASMID_PATH) return null;
  const fm = app.metadataCache.getFileCache(legacy)?.frontmatter as Record<string, unknown> | undefined;
  return isLegacySampleFrontmatter(fm) ? legacy : null;
}

async function findLegacySamplePlasmidAsync(app: App): Promise<TFile | null> {
  const legacy = app.vault.getAbstractFileByPath(LEGACY_SAMPLE_PLASMID_PATH);
  if (!(legacy instanceof TFile) || legacy.path !== LEGACY_SAMPLE_PLASMID_PATH) return null;
  const fm = app.metadataCache.getFileCache(legacy)?.frontmatter as Record<string, unknown> | undefined;
  if (isLegacySampleFrontmatter(fm)) return legacy;
  const source = await readCurrentSampleNote(app, legacy);
  if (source == null) return null;
  const parsedFm = parseMarkdownFrontmatterRecord(source);
  return isLegacySampleFrontmatter(parsedFm) ? legacy : null;
}

async function assertCurrentSampleReference(app: App, reference: TFile, path: string): Promise<void> {
  if (reference.path !== path || !await matchesSample(app, reference, sampleContents(PUC19_SAMPLE))) {
    throw new Error("The pUC19 sample changed during installation. Try installing the samples again.");
  }
}

async function assertCurrentSamplePlasmid(app: App, path: string, expected: Plasmid): Promise<void> {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || !await matchesSample(app, file, sampleContents(expected))) {
    throw new Error(`The ${expected.name} sample changed during installation. Try installing the samples again.`);
  }
}

function isDirectChildInFolder(folder: string, candidatePath: string): boolean {
  if (!candidatePath.startsWith(`${folder}/`)) return false;
  const rel = candidatePath.slice(folder.length + 1);
  return rel.length > 0 && !rel.includes("/") && !rel.includes("\\") && rel !== "." && rel !== "..";
}

function isValidSampleGelPath(folder: string, candidatePath: string | null | undefined): candidatePath is string {
  return Boolean(candidatePath && isDirectChildInFolder(folder, candidatePath) && /\.png$/i.test(candidatePath));
}

function isValidSampleTracePath(folder: string, candidatePath: string | null | undefined): candidatePath is string {
  return Boolean(candidatePath && isDirectChildInFolder(folder, candidatePath) && /\.(?:ab1|abi)$/i.test(candidatePath));
}

function extractSampleGelPath(source: string): string | null {
  const embed = source.match(/!\[\[([^|\]]+\.png)(?:\|[^\]]+)?\]\]/i);
  return embed?.[1]?.trim() || null;
}

function extractSampleSangerTracePaths(source: string): { forward?: string; reverse?: string } {
  const block = source.replace(/^\uFEFF/, "").match(/```molbio-sanger-msa[ \t]*\r?\n([\s\S]*?)```/)?.[1];
  if (!block) return {};
  try {
    const parsed = parseDocument(block).toJS();
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { reads?: unknown }).reads)) return {};
    let forward: string | undefined;
    let reverse: string | undefined;
    for (const read of (parsed as { reads: unknown[] }).reads) {
      if (!read || typeof read !== "object") continue;
      const rec = read as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const file = typeof rec.file === "string" ? rec.file.trim() : "";
      if (!file) continue;
      if (id === "pUC19_M13rev_fwd") forward = file;
      else if (id === "pUC19_lacZa_rev") reverse = file;
    }
    return { forward, reverse };
  } catch {
    return {};
  }
}

function parseSampleCsvRow(line: string): string[] {
  const cols: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let j = 0; j < line.length; j += 1) {
    const ch = line[j];
    if (ch === '"') {
      if (inQuotes && line[j + 1] === '"') {
        current += '"';
        j += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

function extractSamplePlateTracePath(source: string): string | null {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.length < 2) return null;
  const headerCols = parseSampleCsvRow(lines[0].trim()).map((col) => col.trim());
  const wellIndex = headerCols.indexOf("well");
  const wellCol = wellIndex >= 0 ? wellIndex : 0;
  const traceIndex = headerCols.indexOf("tracePath");
  const traceCol = traceIndex >= 0 ? traceIndex : 4;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = parseSampleCsvRow(line);
    if (cols[wellCol]?.trim() !== "A1") continue;
    return cols[traceCol]?.trim() || null;
  }
  return null;
}

async function matchesSampleBinary(app: App, path: string, expectedBytes: Uint8Array): Promise<boolean> {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return false;
  if (typeof app.vault.readBinary !== "function") {
    return true;
  }
  try {
    const current = await app.vault.readBinary(file);
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) return false;
    return sampleBytesEqual(sampleBytesFromVaultBinary(current), expectedBytes);
  } catch {
    return false;
  }
}

interface SampleWorkspace {
  folder: string;
  reference: TFile | null;
  pbr?: TFile;
  complete?: boolean;
}

/** Prefer an intact workspace across both roots before filling gaps in a partial one. */
export async function findSampleWorkspace(app: App): Promise<SampleWorkspace | null> {
  const { folders, root } = sampleFolders(app);
  if (!root) return null;
  const puc19 = sampleContents(PUC19_SAMPLE);
  const pbr322 = sampleContents(PBR322_SAMPLE);
  const pet28a = sampleContents(PET28A_SAMPLE);
  const gfpFragment = sampleContents(GFP_FRAGMENT_SAMPLE);
  const expectedGelBytes = new Uint8Array(sampleDigestGelBytes());
  const [fwdTrace, revTrace] = buildSampleSangerTraces();
  const legacy = await findLegacySamplePlasmidAsync(app);
  const legacyReference = legacy && await matchesSample(app, legacy, puc19) ? legacy : null;
  let partial: SampleWorkspace | undefined, empty: SampleWorkspace | undefined;
  let fewestMissing = Infinity;
  for (const folder of folders) {
    const existingFolder = app.vault.getAbstractFileByPath(folder);
    if (existingFolder && !(existingFolder instanceof TFolder)) continue;
    const path = `${folder}/pUC19.md`;
    const current = app.vault.getAbstractFileByPath(path);
    if (current && (!(current instanceof TFile) || !await matchesSample(app, current, puc19))) continue;
    const guide = app.vault.getAbstractFileByPath(`${folder}/${SAMPLE_PROJECT_FILENAME}`);
    // An installed guide can still point to a root-level pUC19 after the preferred folder changes.
    const reference = current instanceof TFile ? current : folder === root || guide ? legacyReference : null;
    const refPath = reference?.path ?? path;
    const pbrPath = `${folder}/${SAMPLE_PBR322_FILENAME}`;
    const pbr = app.vault.getAbstractFileByPath(pbrPath);
    if (pbr && (!(pbr instanceof TFile) || !await matchesSample(app, pbr, pbr322))) continue;

    // Missing examples can be added. An occupied path must be a compatible
    // sample before the project or the tour can safely link to it.
    const readSources = new Map<string, string>();
    const compatible = await Promise.all(SAMPLE_EXAMPLE_FILENAMES.map(async name => {
      if (name === SAMPLE_PBR322_FILENAME) return true;
      const file = app.vault.getAbstractFileByPath(`${folder}/${name}`);
      if (!file) return true;
      if (!(file instanceof TFile)) return false;
      if (name === SAMPLE_PET28A_FILENAME) return matchesSample(app, file, pet28a);
      if (name === SAMPLE_FRAGMENT_FILENAME) return matchesSample(app, file, gfpFragment);
      const source = await readCurrentSampleNote(app, file);
      if (source == null || !matchesSampleExample(name, source, folder, refPath)) return false;
      readSources.set(name, source);
      return true;
    }));
    if (!compatible.every(Boolean)) continue;

    const reportSource = readSources.get(SAMPLE_DIGEST_FILENAME);
    const extractedGel = reportSource ? extractSampleGelPath(reportSource) : null;
    if (reportSource && !isValidSampleGelPath(folder, extractedGel)) continue;
    const gelPath = extractedGel ?? `${folder}/${SAMPLE_DIGEST_GEL_FILENAME}`;

    const sangerSource = readSources.get(SAMPLE_SANGER_MSA_FILENAME);
    const sangerRefs = sangerSource ? extractSampleSangerTracePaths(sangerSource) : {};
    if (sangerSource && (
      !isValidSampleTracePath(folder, sangerRefs.forward)
      || !isValidSampleTracePath(folder, sangerRefs.reverse)
    )) continue;

    const plateSource = readSources.get(SAMPLE_PLATE_CSV_FILENAME);
    const plateTracePath = plateSource ? extractSamplePlateTracePath(plateSource) : null;
    if (plateSource) {
      if (!isValidSampleTracePath(folder, plateTracePath)) continue;
      if (sangerSource && plateTracePath !== sangerRefs.forward) continue;
    }

    const fwdPath = sangerRefs.forward ?? plateTracePath ?? `${folder}/${SAMPLE_SANGER_FWD_FILENAME}`;
    const revPath = sangerRefs.reverse ?? `${folder}/${SAMPLE_SANGER_REV_FILENAME}`;

    const [hasGel, hasFwdTrace, hasRevTrace] = await Promise.all([
      matchesSampleBinary(app, gelPath, expectedGelBytes),
      matchesSampleBinary(app, fwdPath, fwdTrace.bytes),
      matchesSampleBinary(app, revPath, revTrace.bytes),
    ]);
    // If an existing note references a binary path that is occupied by non-matching bytes,
    // treat this folder as incompatible so reinstall provisions a clean Updated Samples copy.
    if (reportSource && app.vault.getAbstractFileByPath(gelPath) && !hasGel) continue;
    if ((sangerSource || plateSource) && app.vault.getAbstractFileByPath(fwdPath) && !hasFwdTrace) continue;
    if (sangerSource && app.vault.getAbstractFileByPath(revPath) && !hasRevTrace) continue;

    if (!reference && !pbr) {
      if (folder === root || folder.startsWith(`${root}/`)) empty ??= { folder, reference };
      continue;
    }
    const found = { folder, reference, pbr: pbr ?? undefined };
    const installed = (name: string) => app.vault.getAbstractFileByPath(`${folder}/${name}`) instanceof TFile;
    // A root library substitutes for the sample library, just as it does on first install.
    const primers = installed(ROOT_PRIMER_LIBRARY_PATH) || app.vault.getAbstractFileByPath(ROOT_PRIMER_LIBRARY_PATH) instanceof TFile;

    const missing = SAMPLE_EXAMPLE_FILENAMES.filter(name => !installed(name)).length
      + Number(!reference) + Number(!primers)
      + Number(!hasGel)
      + Number(!hasFwdTrace)
      + Number(!hasRevTrace);
    if (!missing) return { ...found, complete: true };
    if (missing < fewestMissing || (missing === fewestMissing && reference && !partial?.reference)) {
      partial = found;
      fewestMissing = missing;
    }
  }
  partial ??= empty;
  if (partial) return partial;
  let index = 1;
  let folder = sampleWorkspaceFolderAt(root, index);
  while (app.vault.getAbstractFileByPath(folder)?.path === folder) folder = sampleWorkspaceFolderAt(root, ++index);
  return { folder, reference: null };
}

async function resolveSampleOriginMsaId(app: App, targetPath: string): Promise<string> {
  const preferredId = "mbp_sample_origin_msa";
  const files = app.vault.getMarkdownFiles?.() ?? [];
  for (const file of files) {
    if (file.path === targetPath) continue;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    if (frontmatterHasMolbioId(fm, preferredId)) {
      return createMolBioId("mbp");
    }
    try {
      const text = typeof app.vault.read === "function"
        ? await app.vault.read(file)
        : typeof app.vault.cachedRead === "function"
          ? await app.vault.cachedRead(file)
          : "";
      if (!text) continue;
      const parsed = parseMarkdownFrontmatterRecord(text);
      if (frontmatterHasMolbioId(parsed, preferredId)) {
        return createMolBioId("mbp");
      }
    } catch {
      // Ignore unreadable unrelated files.
    }
  }
  return preferredId;
}

interface SampleWorkspaceNote {
  path: string;
  body: string;
  /** Skip this note when a file already exists at this path. */
  skipIfPathExists?: string;
}

function sampleBytesFromVaultBinary(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function sampleBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < right.byteLength; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sampleBinaryArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function writeSampleBinaryAsset(app: App, path: string, content: ArrayBuffer): Promise<void> {
  await writeWithPrivateOwnership(app, {}, { path, content });
}

/**
 * Write or verify a bundled binary sample file before creating a note that links it.
 * Reuses an existing file only when its bytes match the bundled asset exactly.
 */
async function ensureSampleBinaryAsset(
  app: App,
  folder: string,
  filename: string,
  expectedBytes: Uint8Array,
  created: string[],
  skipped: string[],
): Promise<string> {
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : "";
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidatePath = attempt === 0
      ? `${folder}/${filename}`
      : `${folder}/${stem} ${attempt + 1}${ext}`;
    const existing = app.vault.getAbstractFileByPath(candidatePath);
    if (!existing) {
      await writeSampleBinaryAsset(app, candidatePath, sampleBinaryArrayBuffer(expectedBytes));
      created.push(candidatePath);
      return candidatePath;
    }
    if (existing instanceof TFile
      && typeof app.vault.readBinary === "function"
      && await matchesSampleBinary(app, candidatePath, expectedBytes)) {
      skipped.push(candidatePath);
      return candidatePath;
    }
  }
  throw new Error(`Could not find an available path for ${filename} in ${folder}.`);
}

/**
 * Write or verify the sample digest gel image before creating the digest report.
 * Reuses an existing file only when its binary contents match the bundled PNG.
 */
async function ensureSampleDigestGel(
  app: App,
  folder: string,
  created: string[],
  skipped: string[],
): Promise<string> {
  return ensureSampleBinaryAsset(
    app,
    folder,
    SAMPLE_DIGEST_GEL_FILENAME,
    new Uint8Array(sampleDigestGelBytes()),
    created,
    skipped,
  );
}

function buildMolBioSampleWorkspaceNotes(app: App, folder: string, samplePlasmidPath: string, installedAt: Date = new Date()): SampleWorkspaceNote[] {
  // Samples are dated by when they were installed, like the pUC19 note.
  const installedDate = localDate(installedAt);
  const installedIso = installedAt.toISOString();
  const gfpCdsStart = SAMPLE_RBS.length + 1;
  const gfpCdsEnd = SAMPLE_RBS.length + SAMPLE_GFP_CDS.length;
  const projectPath = `${folder}/${SAMPLE_PROJECT_FILENAME}`;
  const petPath = `${folder}/${SAMPLE_PET28A_FILENAME}`;
  const pbrPath = `${folder}/${SAMPLE_PBR322_FILENAME}`;
  const gfpPath = `${folder}/${SAMPLE_FRAGMENT_FILENAME}`;
  const proteinPath = `${folder}/${SAMPLE_PROTEIN_FILENAME}`;
  const assembledPath = `${folder}/${SAMPLE_ASSEMBLED_FILENAME}`;
  const protocolPath = `${folder}/${SAMPLE_PROTOCOL_FILENAME}`;
  const articlePath = `${folder}/${SAMPLE_ARTICLE_FILENAME}`;
  const plateCsvPath = `${folder}/${SAMPLE_PLATE_CSV_FILENAME}`;
  const primerPath = `${folder}/Primers.md`;
  const gfpPlasmid: Plasmid = {
    id: createMolBioId("mbp"),
    name: "GFP coding fragment",
    length: SAMPLE_RBS.length + SAMPLE_GFP_CDS.length,
    topology: "linear",
    sequence: SAMPLE_RBS + SAMPLE_GFP_CDS,
    features: [
      { id: "mbf_sample_gfp_rbs", name: "RBS", start: 1, end: SAMPLE_RBS.length, strand: 1, type: "misc_feature" },
      { id: "mbf_sample_gfp_cds", name: "EGFP CDS", start: gfpCdsStart, end: gfpCdsEnd, strand: 1, type: "CDS", notes: SAMPLE_GFP_CDS_SOURCE },
    ],
  };
  const gfpProtein = translate(SAMPLE_GFP_CDS, { frame: 0 });
  const gfpFeature = gfpPlasmid.features[1];

  return [
    {
      path: primerPath,
      body: buildSamplePrimerLibraryNote(installedIso, samplePlasmidPath, petPath),
      // A root Primers.md is the vault's primer library (the user's own, or
      // an existing root-level sample). A second "Primers" note
      // would make the `Primers` link name ambiguous, so skip the sample.
      skipIfPathExists: ROOT_PRIMER_LIBRARY_PATH,
    },
    {
      path: projectPath,
      // Link the primer list the installer actually keeps: the sample list,
      // or a root Primers.md that makes the installer skip it (see above).
      body: buildSampleProjectNote(folder, samplePlasmidPath,
        app.vault.getAbstractFileByPath(ROOT_PRIMER_LIBRARY_PATH) ? "Primers" : primerPath.replace(/\.md$/i, "")),
    },
    {
      path: petPath,
      body: dedupeWorkbenchSummary(buildWorkbenchPlasmidNote({ ...PET28A_SAMPLE, id: createMolBioId("mbp") }, {
        mode: "created",
        source: "MolBio bundled sample",
        timestamp: installedDate,
        extraFrontmatter: {
          ...plasmidAliasFrontmatter(app, petPath, PET28A_SAMPLE.name),
          tags: ["sample"],
        },
        aboutNotes: [
          "Used to make proteins from a cloned gene in bacteria (an \"expression vector\"). The full 5,369 bp pET-28a(+) sequence, so digest, primer design, and translation work on it.",
          `Source: ${PET28A_PLUS_SOURCE}, in Novagen's numbering: the T7 promoter (370–386), cloning sites (158–203), and T7 terminator (26–72) read on the complementary strand.`,
        ],
      })),
    },
    {
      path: pbrPath,
      body: dedupeWorkbenchSummary(buildWorkbenchPlasmidNote({ ...PBR322_SAMPLE, id: createMolBioId("mbp") }, {
        mode: "created",
        source: "MolBio bundled sample",
        timestamp: installedDate,
        extraFrontmatter: {
          ...plasmidAliasFrontmatter(app, pbrPath, PBR322_SAMPLE.name),
          tags: ["sample"],
        },
        aboutNotes: [
          "A circular cloning vector with ampicillin and tetracycline resistance.",
          `${PBR322_SAMPLE.name}, ${PBR322_SOURCE}.`,
          "The map shows five annotations from J01749.1: tet, rop, bla, the replication origin, and the bla P3 promoter.",
        ],
      })),
    },
    {
      path: `${folder}/${SAMPLE_ENTRY_FILENAME}`,
      body: buildSampleNotebookEntry({
        projectLink: `${folder}/${SAMPLE_PROJECT_FILENAME.slice(0, -3)}`,
        plasmidLink: samplePlasmidPath,
        reportLink: `${folder}/${SAMPLE_DIGEST_FILENAME.slice(0, -3)}`,
        createdAt: installedIso,
        molbioId: createMolBioId("mbp"),
      }),
    },
    {
      path: gfpPath,
      body: dedupeWorkbenchSummary(buildWorkbenchPlasmidNote(gfpPlasmid, {
        mode: "created",
        source: "MolBio bundled sample",
        timestamp: installedDate,
        extraFrontmatter: {
          ...plasmidAliasFrontmatter(app, gfpPath, gfpPlasmid.name),
          tags: ["sample"],
        },
        aboutNotes: [
          "A short linear stretch of DNA that codes for enhanced green fluorescent protein (EGFP — a glowing protein tag used to track cells and proteins), after a ribosome binding site. Use it to try translation, primer design, alignment, and feature inspection.",
          `Source: ${SAMPLE_GFP_CDS_SOURCE}`,
        ],
      })),
    },
    {
      path: `${folder}/${SAMPLE_PROTEIN_FILENAME}`,
      body: buildProteinNote({
        proteinName: "EGFP protein sample",
        proteinSequence: gfpProtein,
        dnaSequence: SAMPLE_GFP_CDS,
        sourcePlasmidName: gfpPlasmid.name,
        sourceNoteName: gfpPath,
        sourceFeature: gfpFeature,
        sourceRange: { start: gfpCdsStart, end: gfpCdsEnd, strand: 1 },
        directionLabel: "sample CDS translation",
        annotation: `Bundled protein sample for Notebook and translation review. ${SAMPLE_GFP_CDS_SOURCE} UniProt has no entry for EGFP itself; P42212 is wild-type Aequorea GFP.`,
        createdDate: installedDate,
      }),
    },
    {
      path: `${folder}/${SAMPLE_ALIGNMENT_FILENAME}`,
      body: buildSampleAlignmentNote(),
    },
    {
      // Body is built in createSampleWorkspaceNotes after writing/verifying the gel PNG.
      path: `${folder}/${SAMPLE_DIGEST_FILENAME}`,
      body: "",
    },
    {
      // Body is built in createSampleWorkspaceNotes after checking vault-wide molbio_id uniqueness.
      path: `${folder}/${SAMPLE_MSA_FILENAME}`,
      body: "",
    },
    {
      path: `${folder}/${SAMPLE_CLONING_FILENAME}`,
      body: buildSampleCloningOverview(folder, samplePlasmidPath),
    },
    {
      path: `${folder}/${SAMPLE_INVENTORY_FILENAME}`,
      body: buildSampleInventoryNote(folder, samplePlasmidPath, createMolBioId("mbp")),
    },
    {
      // Body is built in createSampleWorkspaceNotes after verifying both parent plasmids.
      path: assembledPath,
      body: "",
    },
    {
      path: `${folder}/${SAMPLE_FP_MSA_FILENAME}`,
      body: buildSampleFluorescentProteinMsaNote({
        proteinPath,
        molbioId: createMolBioId("mbp"),
      }),
    },
    {
      // Body is built in createSampleWorkspaceNotes after writing/verifying the synthetic AB1 traces.
      path: `${folder}/${SAMPLE_SANGER_MSA_FILENAME}`,
      body: "",
    },
    {
      path: protocolPath,
      body: buildSampleProtocolNote({
        projectPath,
        petPath,
        gfpPath,
        assembledPath,
        articlePath,
        plateCsvPath,
        createdDate: installedDate,
        molbioId: createMolBioId("mbp"),
      }),
    },
    {
      path: articlePath,
      body: buildSampleArticleNote({
        projectPath,
        protocolPath,
        assembledPath,
        createdDate: installedDate,
        molbioId: createMolBioId("mbp"),
      }),
    },
    {
      // Body is built in createSampleWorkspaceNotes after resolving the sample Sanger trace path.
      path: plateCsvPath,
      body: "",
    },
  ];
}

function buildSampleProjectNote(folder: string, samplePlasmidPath: string, primerLibraryLink: string): string {
  // Vaults with an existing root-level sample keep their marked pUC19 at the
  // vault root. Link every newly added example to the actual sample the
  // installer reused. The link keeps its .md: a bare root name turns ambiguous
  // once a second pUC19 exists.
  const samplePlasmidLink = samplePlasmidPath;
  return [
    "---",
    "type: molbio-project",
    "molbio-kind: other",
    "molbio-research-kind: project",
    "molbio-review-status: open",
    `molbio_id: ${JSON.stringify(createMolBioId("mbp"))}`,
    "project: MolBio sample workspace",
    "tags:",
    "  - molbio",
    "  - sample",
    "  - project",
    "---",
    "",
    "# MolBio Sample Workspace",
    "",
    "Try pUC19, pET-28a(+), pBR322, and an assembled pET-28a(+)-EGFP construct, each backed by public sequences. The project also includes a GFP fragment and protein, DNA and protein alignments, a synthetic Sanger review, a saved digest report, a finished notebook entry, a protocol, a reference article, and a 96-well plate layout.",
    "",
    "## Your First Saved Workflow",
    "",
    `1. **Source:** Click [[${samplePlasmidLink}|pUC19]] to open the Workbench. If you see the note instead, click the microscope icon (**Open in workbench**) in the note's header. Check that pUC19 is 2,686 bp, then choose **Cloning** and **Restriction digest**.`,
    "2. **Analyze and review:** Select EcoRI and HindIII. Inspect the fragment sizes, cut positions, and predicted gel. This is an in-silico prediction, not an experimental verification.",
    "3. **Save the result:** Click **Save digest result**, then **Open report** in the notice. If the notice is gone, close the dialog and open the report from the file list. Check that it links to pUC19.",
    "4. **Record your decision:** Return to this project and click **New entry in this project**. Enter a title such as pUC19 digest review, choose **Structured experiment**, and select pUC19 in **Linked plasmid**. Click **Create entry**, then write your interpretation and add a wikilink to the saved report.",
    `   [[${folder}/${SAMPLE_ENTRY_FILENAME.slice(0, -3)}|pUC19 Digest Review]] shows a finished entry.`,
    "5. **Reopen:** On **Home**, click **Notebook**. Search for your entry title and open it. Follow its plasmid and report links to confirm the source, result, and your interpretation stay connected after the dialog closes.",
    "",
    "## Repeat With Your Own Sequence",
    "",
    "On **Home**, click **Start with a sequence**. Under **Import**, choose **GenBank** for a .gb/.gbk file with annotations or **FASTA** for a .fasta/.fa file. To paste instead, use **Paste DNA → circular map** (plasmid) / **Paste DNA → linear map** (fragment) on the first screen. Confirm the imported name, topology, and sequence length before repeating the workflow above. In **Linked plasmid**, choose your own construct instead of pUC19.",
    "",
    "## Explore Next",
    "",
    "- With a plasmid open in the Workbench, choose **Cloning**, then **Design primers** to generate primer pairs.",
    `- Open [[${folder}/04 - GFP Coding Fragment|GFP Coding Fragment]] and translate the CDS or design primers.`,
    `- Open [[${folder}/05 - GFP Protein|GFP Protein]] to inspect a protein note in Notebook.`,
    `- Open [[${folder}/${SAMPLE_ASSEMBLED_FILENAME.slice(0, -3)}|pET-28a(+)-EGFP]] in the Workbench (and **Cloning → Graphical** in a local vault) to inspect the assembled construct, fusion ORF, and Gibson primers.`,
    `- Open [[${folder}/06 - MCS Alignment|MCS Alignment]] to see an inline alignment block.`,
    `- Open [[${folder}/${SAMPLE_MSA_FILENAME.slice(0, -3)}|Origin of Replication MSA]] or [[${folder}/${SAMPLE_FP_MSA_FILENAME.slice(0, -3)}|Fluorescent Protein MSA]] to inspect DNA and protein alignments, guide trees, and tree comparison.`,
    `- Open [[${folder}/${SAMPLE_SANGER_MSA_FILENAME.slice(0, -3)}|pUC19 MCS Sanger Review]] to inspect simulated demonstration chromatograms aligned across the pUC19 MCS.`,
    `- Open [[${folder}/${SAMPLE_DIGEST_FILENAME.slice(0, -3)}|Sample Digest Report]] to see a durable workflow report.`,
    `- Open [[${folder}/${SAMPLE_PROTOCOL_FILENAME.slice(0, -3)}|Gibson Assembly Protocol]] and [[${folder}/${SAMPLE_ARTICLE_FILENAME.slice(0, -3)}|Gibson 2009 Assembly Paper]] to explore research notes and citations, or inspect the companion \`${SAMPLE_PLATE_CSV_FILENAME}\` in the sample folder with **Plate map**.`,
    `- Open [[${primerLibraryLink}|Primers]] to see saved primers; sequence views mark where they bind.`,
    "- For definitions of common terms, open **Welcome** from **Home**, then choose **More actions** and **Glossary**.",
    "",
    "> [!tip] Next steps",
    "> On **Home**, choose a starting point.",
    "> - **New entry** opens templates for experiments, protocols, and other entries.",
    "> - **Plasmids** opens the plasmid library.",
    "> - **Notebook** lists entries, plasmids, proteins, and reports.",
    "",
    "## Sample Files",
    "",
    // Table cells escape the alias pipe (`\|`); an unescaped `|` inside a
    // wikilink ends the cell in Obsidian's table parser.
    "| File | What it demonstrates |",
    "| --- | --- |",
    `| [[${samplePlasmidLink}\\|pUC19]] | Complete public plasmid sequence, feature map, digest, primers, exports |`,
    `| [[${folder}/01 - pET28a Expression Vector\\|pET-28a(+) Expression Vector]] | Complete public pET-28a(+) sequence (Novagen); T7 expression features |`,
    `| [[${folder}/${SAMPLE_PBR322_FILENAME.slice(0, -3)}\\|pBR322]] | Complete pBR322 sequence from GenBank J01749.1 |`,
    `| [[${folder}/04 - GFP Coding Fragment\\|GFP Coding Fragment]] | Linear DNA with a translatable CDS |`,
    `| [[${folder}/05 - GFP Protein\\|GFP Protein]] | Protein note with source metadata |`,
    `| [[${folder}/${SAMPLE_ENTRY_FILENAME.slice(0, -3)}\\|pUC19 Digest Review]] | Finished structured notebook entry linked to pUC19 and the digest report |`,
    `| [[${folder}/06 - MCS Alignment\\|MCS Alignment]] | Inline sequence alignment |`,
    `| [[${folder}/${SAMPLE_MSA_FILENAME.slice(0, -3)}\\|Origin of Replication MSA]] | Multiple sequence alignment of three public vectors |`,
    `| [[${folder}/${SAMPLE_DIGEST_FILENAME.slice(0, -3)}\\|Sample Digest Report]] | Operation-report indexing and review |`,
    // A shared copy can omit the Canvas. The guide opens it directly in the original vault.
    `| \`${SAMPLE_CLONING_FILENAME}\` | On **Home**, choose **Explore samples** and open **Cloning scheme** to see how the notes connect. |`,
    `| [[${folder}/${SAMPLE_INVENTORY_FILENAME}\\|Sample Inventory]] | A fictional table of linked records, separate from your stock list |`,
    `| [[${folder}/${SAMPLE_ASSEMBLED_FILENAME.slice(0, -3)}\\|pET-28a(+)-EGFP]] | Saved Gibson assembly with parent lineage, fusion ORF, and Gibson primers |`,
    `| [[${folder}/${SAMPLE_FP_MSA_FILENAME.slice(0, -3)}\\|Fluorescent Protein MSA]] | Five-protein alignment with ClustalX coloring, guide tree, and tree comparison |`,
    `| [[${folder}/${SAMPLE_SANGER_MSA_FILENAME.slice(0, -3)}\\|pUC19 MCS Sanger Review]] | Simulated Sanger chromatograms aligned over the pUC19 MCS (non-evidence demo) |`,
    `| [[${folder}/${SAMPLE_PROTOCOL_FILENAME.slice(0, -3)}\\|Gibson Assembly Protocol]] | Structured protocol linked to sources, article citation, and construct |`,
    `| [[${folder}/${SAMPLE_ARTICLE_FILENAME.slice(0, -3)}\\|Gibson 2009 Assembly Paper]] | Literature note with DOI and citation metadata for Articles & Citations |`,
    `| \`${SAMPLE_PLATE_CSV_FILENAME}\` | Companion 96-well plate layout CSV in the sample folder (zero stock added) |`,
    `| [[${primerLibraryLink}\\|Primers]] | Saved primer list and primer binding tracks |`,
    "",
    "## Review",
    "",
    "- [ ] Open Notebook and confirm the samples appear in the saved views.",
    "- [ ] Run one digest or primer workflow from pUC19.",
    "- [ ] Reopen your saved entry and follow its links to the source and report.",
    "- [ ] Repeat with your own imported or pasted sequence.",
    "",
  ].join("\n");
}

function buildSamplePrimerLibraryNote(installedAt: string, samplePlasmidPath: string, petPath: string): string {
  // Tm and GC% come from the same engine the primer library uses when a
  // primer is saved, so the sample never shows a value MolBio cannot produce.
  // Knowledge reads a primer's note as a link, so a note names the sample
  // the primer binds (M13 in pUC19, T7 in pET-28a(+)), by path so a second
  // pUC19 cannot make it ambiguous. GFP_start keeps no note.
  const primer = (
    name: string,
    sequence: string,
    purpose: "forward" | "reverse" | "sequencing",
    note?: string,
  ) => {
    const record = { ...buildLibraryPrimerFromSelection(sequence, name, purpose, note), createdAt: installedAt };
    if (!note) delete record.note;
    return record;
  };
  return serializePrimerLibrary({
    primers: [
      primer("M13_fwd", "GTAAAACGACGGCCAGT", "sequencing", samplePlasmidPath),
      primer("M13_rev", "CAGGAAACAGCTATGAC", "sequencing", samplePlasmidPath),
      primer("T7_fwd", "TAATACGACTCACTATAGGG", "sequencing", petPath),
      primer("GFP_start", "ATGGTGAGCAAGGGCGAG", "forward"),
    ],
  });
}

function formatPanelRestrictionCutType(site: RenderedRestrictionSite): string {
  const kind = site.overhangKind ?? "blunt";
  const length = site.overhangLength ?? 0;
  if (kind === "blunt" || length === 0) return "blunt";
  const side = kind === "5prime" ? "5' sticky" : "3' sticky";
  const prefix = site.typeIIs ? "Type IIS " : "";
  return `${prefix}${length} bp ${side}`;
}

function renderPanelRestrictionCutSchematic(parent: HTMLElement, site: RenderedRestrictionSite, plasmidLength?: number): void {
  const geometry = panelRestrictionCutGeometry(site);
  if (!geometry) return;
  const schematic = renderRestrictionCutSchematic(parent, {
    enzymeName: site.enzyme,
    recognition: site.recognition,
    strand: site.strand,
    typeIIs: Boolean(site.typeIIs),
  }, geometry, {
    classPrefix: "molbio-restrict-cut-schematic",
    datasetFlag: "panelRestrictCutSchematic",
    compact: true,
    decorative: true,
    plasmidLength,
  });
  schematic.dataset.restrictId = site.id;
  schematic.setAttribute("data-restrict-id", site.id);
}

function panelRestrictionCutGeometry(site: RenderedRestrictionSite): RestrictionCutGeometry | null {
  const {
    recognitionStartPosition,
    recognitionEndPosition,
    topCutPosition,
    bottomCutPosition,
    overhangStartPosition,
    overhangEndPosition,
    overhangLength,
    overhangKind,
  } = site;
  if (
    typeof recognitionStartPosition !== "number" ||
    typeof recognitionEndPosition !== "number" ||
    typeof topCutPosition !== "number" ||
    typeof bottomCutPosition !== "number" ||
    typeof overhangStartPosition !== "number" ||
    typeof overhangEndPosition !== "number" ||
    typeof overhangLength !== "number" ||
    !overhangKind
  ) {
    return null;
  }
  return {
    recognitionStart: recognitionStartPosition,
    recognitionEnd: recognitionEndPosition,
    topCutPosition,
    bottomCutPosition,
    overhangStartPosition,
    overhangEndPosition,
    overhangLength,
    overhangKind,
  };
}

function formatPanelRestrictionCutClass(site: RenderedRestrictionSite): string {
  return site.typeIIs ? "Type IIS" : "Type II";
}

function formatPanelRestrictionTypeIIsOffset(site: RenderedRestrictionSite): string | null {
  if (!site.typeIIs) return null;
  const topOffset = site.typeIIsTopOffset;
  const bottomOffset = site.typeIIsBottomOffset;
  if (typeof topOffset !== "number" || typeof bottomOffset !== "number") return null;
  const recognition = site.recognitionStartPosition && site.recognitionEndPosition
    ? ` from site ${site.recognitionStartPosition.toLocaleString()}..${site.recognitionEndPosition.toLocaleString()}`
    : " from recognition site";
  return `cuts top ${formatPanelSignedOffset(topOffset)} · bottom ${formatPanelSignedOffset(bottomOffset)}${recognition}`;
}

function formatPanelSignedOffset(value: number): string {
  if (value === 0) return "0";
  return value > 0 ? `+${value}` : String(value);
}

function formatPanelRestrictionCutLabel(site: RenderedRestrictionSite): string {
  if (site.digestUnavailableReason) return site.tooltip;
  const top = site.topCutPosition ?? site.position;
  const bottom = site.bottomCutPosition ?? site.position;
  const parts = [
    `${site.enzyme} (${site.recognition})`,
    site.unique ? "unique cutter" : `${site.totalSites} sites`,
    site.recognitionStartPosition && site.recognitionEndPosition
      ? `recognition ${site.recognitionStartPosition}..${site.recognitionEndPosition}`
      : null,
    `top nick after bp ${top}`,
    `bottom nick after bp ${bottom}`,
    formatPanelRestrictionCutType(site),
    formatPanelRestrictionCutClass(site),
    formatPanelRestrictionTypeIIsOffset(site),
  ].filter((part): part is string => Boolean(part));
  return parts.join(", ");
}

function buildSampleAlignmentNote(): string {
  return [
    "---",
    "type: molbio-alignment",
    "molbio-kind: other",
    "molbio-review-status: open",
    `molbio_id: ${JSON.stringify(createMolBioId("mbp"))}`,
    "tags:",
    "  - molbio",
    "  - sample",
    "  - alignment",
    "---",
    "",
    "# MCS Alignment",
    "",
    "Compare the pUC19 cloning site from GenBank M77789.2 with an example that changes two bases.",
    "",
    "```alignment",
    "mode: global",
    "seqA: AAGCTTGCATGCCTGCAGGTCGACTCTAGAGGATCCCCGGGTACCGAGCTCGAATTC",
    "seqB: AAGCTTGCATGCCTGCAGGTCGACTCTAGAGGATCCACCGGTACCGAGCTCGAATTC",
    "```",
    "",
    "## Next Actions",
    "",
    "- Run MolBio: Analyze: Pairwise alignment… with your own sequences.",
    "- Open MolBio: MSA: Align sequences… for larger DNA or protein sets.",
    "",
  ].join("\n");
}

function resolveCircularDrawSpan(s: number, e: number, len: number): { startBp: number; endBp: number } {
  const cwSpan = ((e - s) % len + len) % len;
  const ccwSpan = len - cwSpan;
  if (cwSpan <= ccwSpan) {
    return {
      startBp: s,
      endBp: s + cwSpan > len ? (s + cwSpan) - len : s + cwSpan,
    };
  }
  return {
    startBp: e,
    endBp: e + ccwSpan > len ? (e + ccwSpan) - len : e + ccwSpan,
  };
}

function buildCircularGhostArcPath(
  cx: number,
  cy: number,
  ringOuter: number,
  ringInner: number,
  len: number,
  startBp: number,
  endBp: number,
): string {
  const thetaStart = bpToAngle(startBp, len);
  const thetaEnd = bpToAngle(endBp + 1, len);
  let span = thetaEnd - thetaStart;
  if (span < 0) span += 2 * Math.PI;
  const largeArc = span > Math.PI ? 1 : 0;

  const ox1 = cx + ringOuter * Math.cos(thetaStart);
  const oy1 = cy + ringOuter * Math.sin(thetaStart);
  const ox2 = cx + ringOuter * Math.cos(thetaEnd);
  const oy2 = cy + ringOuter * Math.sin(thetaEnd);
  const ix1 = cx + ringInner * Math.cos(thetaEnd);
  const iy1 = cy + ringInner * Math.sin(thetaEnd);
  const ix2 = cx + ringInner * Math.cos(thetaStart);
  const iy2 = cy + ringInner * Math.sin(thetaStart);

  return [
    `M ${ox1} ${oy1}`,
    `A ${ringOuter} ${ringOuter} 0 ${largeArc} 1 ${ox2} ${oy2}`,
    `L ${ix1} ${iy1}`,
    `A ${ringInner} ${ringInner} 0 ${largeArc} 0 ${ix2} ${iy2}`,
    "Z",
  ].join(" ");
}
