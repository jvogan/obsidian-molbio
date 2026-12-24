import { reportViewFailure, viewAction } from "./view-action";
import { mountSchemeSequence, type MountedSchemeSequence } from "./scheme-sequence";
import { SchemeVisual, schemeSwitch, type SchemeViewMode } from "./scheme-visual";
import { cloningRecordView } from "./cloning-record-view";
import { resolveDisplayedFeatureIndex } from "../plasmid/feature-display-identity";
import { readMolBioFrontmatterFromSource } from "../vault-metadata";
import { getVaultNoteIndex } from "../vault-note-index";
import { savedReviewStanding, savedReviewStandingLabel } from "./direct-review-standing";
import { plasmidNoteNeedsSequence } from "../plasmid-note-setup";
import { showChangedParent } from "./result-source-check";
import { AtomicVaultTextConflictError, parseSourceFrontmatter } from "../util/source-frontmatter";
import { applyInlineMapInk } from "./svg-export-style";
import { MOLBIO_PALETTE_CHANGE_EVENT } from "../molbio-theme";
import { renderLibraryAnnotationReview } from "./library-annotation-review";
import { countChecksAttention, runWhenIdle } from "./workbench-checks-attention";
import { formatAmbiguousPositions } from "../plasmid/msa-conservation";
import { formatMsaAlphabetLabel } from "../plasmid/msa";
import { formatMsaPercent, msaConservationIdentity } from "./msa-result-overview";
import { extractWorkbenchMsaBlockSlices } from "./molecular-workbench-msa-block-parser";
import { parseMsaBlockReviewModel } from "./msa-block-review-model";
import { projectMultipartMapParts, multipartPartRecordId, markMultipartMapPartsReadOnly } from "../plasmid/multipart-display";
import { renderMultipartFeatureInventory } from "./molecular-workbench-features";
/**
 * molecular-workbench-view.ts — Molecular Workbench ItemView.
 *
 * Owns the leaf chrome, entity tabs (Sequence, Map, Features, Cloning,
 * Description, Metadata, Relations, Alignment), utility rail, and status strip
 * while leaving the standalone side panel and Markdown code-block renderers independent.
 */

import { FuzzySuggestModal, ItemView, Menu, TFile, WorkspaceLeaf, setIcon, setTooltip, type App, type EventRef, type Events, type Notice, type TAbstractFile, type ViewStateResult } from "obsidian";
import { noteDisplayName } from "../notebook-classify";
import { distinguishingFolder } from "./home-model";
import {
  extractRange,
  featureSequence,
  gcContent,
  isAnnotatedCdsFeature,
  reverseComplement,
  translatedResidueCount,
  translateFeatureForAction,
} from "../plasmid/bio";
import { openSelectionTranslationModal } from "./linear-sequence-view";
import { safeTm } from "../plasmid/tm-utils";
import { validateSnapGeneExport } from "../plasmid/snapgene-write";
import { colorVarForFeature } from "../plasmid/colors";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import { autoAnnotateVariantLabel, genBankRegulatoryClass, visibleAutoAnnotateNotes } from "../plasmid/auto-annotate-apply";
import type { LinearLayout } from "../plasmid/linear-layout";
import { sequenceCanvasFontFamily } from "../plasmid/canvas-row-renderer";
import {
  CANVAS_MIN_PLASMID_LENGTH,
  markFoldedRestrictionSelection,
  absoluteToRangeOffsetPosition,
  measureSelectionArmSpan,
  rangeOffsetToAbsolutePosition,
  shouldUseCanvasRendererForLength,
  type SelectionArmSpan,
} from "../plasmid/linear-render";
import { drawLinearMapSelection, linearMapBpToX, linearMapXToBp, renderLinearRestrictionMap, type LinearMapRestrictionTarget } from "../plasmid/linear-map-render";
import { MAP_GRAB_CLASS, MAP_PANNING_CLASS, isMapZoomWheel, mapWheelPanDelta, mapWheelZoomFactor, mapZoomKeyAction, trackSpacePan } from "../plasmid/map-input";
import { scanRecordPrimerSites, type MapPrimerSite } from "../plasmid/primer-binding-scan";
import { parsePrimerLibrary, type LibraryPrimer } from "../plasmid/primer-library";
import { PRIMERS_PATH, findActivePrimerLibraryFile, findPrimerLibraryFile } from "../primer-library-file";
import { featureContainsPosition, featureRangesOverlap, featureSpanLength } from "../plasmid/feature-stack";
import type { LinearMapExportSource, MapPrimerExportSource } from "./export-map";
import { formatBp, formatBpRange } from "../plasmid/format-range";
import { ALL_ENZYMES, COMMON_ENZYMES, enzymeIsActiveForMethylationContext, enzymeSetFingerprint, resolveEnzymeSelection, type Enzyme, type RestrictionSite } from "../plasmid/restrict";
import {
  getCachedRestrictionSites,
  getCachedRestrictionSitesAsync,
  peekCachedRestrictionSites,
} from "../plasmid/restriction-site-cache";
import { restrictionCutGeometry, restrictionCutId, type RestrictionCutGeometry } from "../plasmid/digest";
import { parsePlasmidBlockShared } from "../plasmid/parse-memo";
import { changeTopologyInSource, LINEAR_ENDS_NOTICE, readTopologyProperties, topologyChangeRefusal } from "../plasmid/topology-source";
import { refreshGeneratedFeatureCount } from "./dataview-sync";
import {
  extractFirstPlasmidBlock,
  extractPlasmidBlockBody,
  plasmidBlockRanges,
  replacePlasmidBlockBody,
} from "../plasmid/feature-yaml";
import {
  sequenceEditAnchorsFingerprint,
  updateOutputLengthLineFromPlasmidBlock,
} from "../plasmid/sequence-edit-source";
import { pinStoreFor } from "../plasmid/translation-pins";
import { dropPinsForRewrite, followPinsThroughEdits, followPinsThroughFeatureBlock, replayEntryPins } from "./translation-pin-sync";
import { remapSequenceAnchor, type SequenceEditRequest, typedReplaceRequest } from "../plasmid/sequence-edit";
import {
  duplicateFeatureLineForMutation,
  removeFeatureLineForMutation,
  featureEditActivityDetail,
  replaceFeatureLineForMutation,
  resolveFeatureForMutation,
} from "../plasmid/feature-mutation";
import {
  applyFeatureDirectManipulation,
  FeatureDirectManipulationError,
  type FeatureDirectManipulation,
} from "../plasmid/feature-direct-manipulation";
import { createMolBioId } from "../plasmid/identity";
import { formatZoomScale, updateMapZoomIndicator } from "../plasmid/render";
import {
  clampInteractiveMapScale,
  DEFAULT_VIEWPORT,
  type Feature,
  type LayoutResult,
  type Plasmid,
  type Topology,
  type Viewport,
} from "../plasmid/types";
import {
  FeatureSaveValidationError,
  saveFeatureWorkbenchMutation,
  type FeatureSaveResult,
} from "./add-feature-modal";
import {
  renderFeatureWorkbenchForm,
  type FeatureWorkbenchFormHandle,
  type FeatureWorkbenchFormState,
} from "./feature-workbench-form";
import { logActivity, processNoteTextWithActivity, readActivityAsync, type ActivityEntry } from "./activity-log";
import {
  CLONING_WORKFLOW_GROUPS,
  MOLBIO_SELECTION_HANDOFF_EVENT,
  SANGER_ALIGN_DESCRIPTION,
  SANGER_ALIGN_LABEL,
  SANGER_VERIFY_DESCRIPTION,
  SANGER_VERIFY_LABEL,
  assemblyDraftActionIds,
  dispatchSelectionHandoff,
  executeWorkbenchAction,
  executeWorkbenchCommand,
  openSangerTraceAlignment,
  openSangerTraceImport,
  sangerVerificationAvailability,
  selectionHandoffToWorkbenchSelection,
  workbenchSelectionToHandoff,
  WORKFLOW_DOCK_ACTIONS,
  type ActionContext,
  type SelectionHandoff,
} from "./workbench-actions";
import { withActivePlasmidScope } from "./active-plasmid-scope";
import { escapeClosedMenu, keepMenuAboveBar, trackWorkbenchMenu, type MenuAvoidBounds } from "./workbench-menu-escape";
import { afterFirstPaint, confirmDialog, featureDeleteMessage } from "./modal-utils";
import {
  UndoSourceDriftError,
  UndoTopologyPropertiesConflictError,
  describeTypedSequence,
  assertUndoEntryCurrent,
  inverseUndoEntry,
  hasPendingUndoOperation,
  queueUndoReplay,
  reserveUndoOrder,
  restoreUndoSequenceAnchors,
  type UndoEntry,
} from "../undo-stack";
import type { FeatureUndoStack } from "../undo-stack";
import {
  MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT,
  MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT,
  type DigestSavedEnzymeSetsChange,
  type DigestSelectedEnzymesChange,
} from "./digest-events";
import {
  clearObsidianTooltips,
  drawPlasmidSetupCard,
  setInlineStatus,
  setupAccessibleTablist,
  setupRovingListboxNavigation,
  type AccessibleTablistController,
} from "./ui-utils";
import { renderRestrictionCutSchematic } from "./restriction-cut-schematic";
import { notify } from "../util/notify";
import { countLabel as workbenchCount } from "../util/i18n";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { openEditorDiffers, UnsavedEditorEditsError, WorkbenchSequenceEditConflictError } from "./workbench-sequence-edit-guard";
import { commitSequenceEditWithRevision, plasmidBlockSequenceChanged, replayCaret } from "./sequence-edit-commit";
import { getMolBioPlugin } from "../plugin-id";
import { applyLayoutPrefs, applyLayoutPrefsWithActive, LAYOUT_PREFS_CHANGED_EVENT, type LayoutPrefs } from "../layout-prefs";
import { displayFeatureCount, isWholeRecordSourceFeature } from "../plasmid/display-features";
import { inspectSavedEnzymeSets } from "../plasmid/saved-enzyme-sets";
import {
  mergeRestrictionEnzymes,
  restrictionEnzymeNameResolver,
  sanitizeCustomRestrictionEnzymes,
  type CustomRestrictionEnzymeDefinition,
  type RestrictionEnzymeNameResolver,
} from "../plasmid/custom-restriction-enzymes";
import { collectVaultFacts, findReverseVerificationLinks, type ConnectionsVaultFacts } from "../connections-vault-facts";
import { graphIndex } from "../molbio-graph-index";
import {
  renderMolecularWorkbenchActivityRail,
  type MolecularWorkbenchCommentDraft,
} from "./molecular-workbench-activity";
import {
  announceMolecularWorkbenchFile,
  focusFirstIn,
  openMolecularWorkbenchFile,
  requestedWorkbenchLeafState,
  resolveWorkbenchLeaf,
  returnFocusToWorkbenchLeaf,
  revealWorkbenchFile,
  setWorkbenchLeafViewState,
  tryFocusElement,
} from "./molecular-workbench-navigation";
import {
  buildWorkbenchFeatureInventoryRows,
  buildWorkbenchFeatureTypeOptions,
  circularPrimerStandIns,
  filterSortWorkbenchFeatureRows,
  keySwatchToFeature,
  monotoneKeysShown,
  paintFeatureSwatch,
  renderMolecularWorkbenchFeatureInventory,
  setFeatureSelectionBarCopy,
  syncFeatureSelectionRows,
  workbenchFeatureId,
  type FeatureSwatchStandIn,
  type WorkbenchFeatureSortDirection,
  type WorkbenchFeatureSortKey,
} from "./molecular-workbench-features";
import { createSequenceFindScope, focusWorkbenchSequenceInput, installCompactSequenceControls, syncCutControlRow } from "./workbench-sequence-controls";
import {
  formatWorkbenchLinearTrackSummary,
  mountMolecularWorkbenchLinearPane,
  type WorkbenchFeatureVisibilityChange,
  type WorkbenchLinearPaneHandle,
  type WorkbenchLinearTrackState,
} from "./molecular-workbench-linear";
import {
  resolveWorkbenchLinearAutoWrap,
  syncWorkbenchLinearAutoWrapSelect,
  workbenchTextRowFixedColumns,
} from "./workbench-linear-auto-wrap";
import { renderWorkbenchSequenceOverviewRulerTicks, syncWorkbenchRulerFeatureKeyboard } from "./molecular-workbench-ruler";
import {
  MOLECULAR_WORKBENCH_RAIL_TABS,
  renderMolecularWorkbenchRailShell,
  type MolecularWorkbenchRailShell,
} from "./molecular-workbench-rail";
import {
  captureMountedWorkbenchDescriptionDraft,
  renderWorkbenchDescriptionMain,
  renderWorkbenchMetadataMain,
  syncMountedWorkbenchDescriptionPanel,
  type WorkbenchDescriptionDraft,
  type WorkbenchEntityTabContext,
} from "./molecular-workbench-metadata";
import type { WorkbenchMsaSummary } from "./molecular-workbench-msa";
import {
  buildMolecularWorkbenchStatusChips,
  fitWorkbenchStatusTrack,
  patchWorkbenchStatusChipElement,
  setWorkbenchStatusChipValue,
  workbenchMoreDetailsLabel,
  resolveMolecularWorkbenchRuntime,
  type WorkbenchStatusChip,
} from "./molecular-workbench-status";
import { renderMolecularWorkbenchWorkflowResults } from "./molecular-workbench-results";
import { msaReviewVerdict, readMsaReviewSnapshots, readVerificationsList } from "../vault-metadata";
import { loadSangerReviewEvidenceHashes, sangerReferenceFingerprints } from "./sanger-msa/sanger-msa-document";
import {
  buildMolecularWorkbenchRelationsFromFacts,
  captureWorkbenchRelationsUiState,
  collectWorkbenchInventoryItems,
  collectWorkbenchPlasmidOrigins,
  collectWorkbenchPrimerLinks,
  collectWorkbenchVerificationLinks,
  findWorkbenchRelationFile,
  resolveWorkbenchRelationNotes,
  resolveWorkbenchWikiLinks,
  restoreWorkbenchRelationsUiState,
  workbenchReferenceLabel,
  workbenchRelationsSignature,
  workbenchRelationTypeFilterOptions,
  workbenchRelationTypeIcon,
  workbenchRelationTypeLabel,
  WorkbenchRelationsLiveRefresh,
  type MolecularWorkbenchRelations,
  type WorkbenchRelationItem,
  type WorkbenchRelationsUiState,
  type WorkbenchRelevantItemType,
} from "./molecular-workbench-relations";
import {
  DEFAULT_WORKBENCH_STATE,
  WORKBENCH_RAIL_COMPACT_BELOW_PX,
  WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH,
  WORKBENCH_RIGHT_RAIL_TABS,
  WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
  WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
  WORKBENCH_SPLITTER_WIDTH,
  WORKBENCH_SPLIT_RATIO_MAX,
  WORKBENCH_SPLIT_RATIO_MIN,
  WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT,
  WORKBENCH_LINEAR_WRAP_PRESETS,
  WORKBENCH_TABS,
  createWorkbenchFeatureSelection,
  createWorkbenchRangeSelection,
  createWorkbenchStateStore,
  deriveWorkbenchSplitGeometry,
  findWorkbenchLeafMemory,
  latestWorkbenchLeafFilePath,
  rememberWorkbenchLeafMemory,
  reconcileWorkbenchRangeForPlasmid,
  resolveWorkbenchFeatureSelection,
  resolveWorkbenchMapProjection,
  resolveWorkbenchRailLayout,
  resolveWorkbenchRightRailOpen,
  selectionContractToWorkbenchSelectionState,
  workbenchSelectionFeatureId,
  workbenchSelectionRange,
  workbenchRangeContainsBp,
  workbenchRangeLength,
  workbenchRangeSegments,
  type WorkbenchLeafMemory,
  type WorkbenchRailLayout,
  type WorkbenchRightRailTab,
  type WorkbenchSelectionContract,
  type WorkbenchState,
  type WorkbenchStateStore,
  type WorkbenchViewportState,
  type WorkbenchSelectedRange,
  type WorkbenchSelectionSource,
  type WorkbenchMapProjection,
  type WorkbenchTab,
} from "./molecular-workbench-state";
import {
  installSequenceMapDivider,
  sequenceMapShareValue,
  WORKBENCH_MAP_SHARE_PROPERTY,
  WORKBENCH_SIDE_BY_SIDE_MIN_PX,
} from "./molecular-workbench-pane-divider";
import {
  type WorkbenchCircularMapMode,
  renderWorkbenchCircularMap,
  type WorkbenchCircularMapHandle,
} from "./molecular-workbench-circular";
import {
  mountWorkbenchLocusLens,
  type WorkbenchLocusLensHandle,
} from "./molecular-workbench-locus-lens";
import type { ParserWorkerClient } from "../parser-worker-client";
import { importDroppedSequenceFiles, registerSequenceFileDrop } from "./sequence-file-drop";
import { focusedView } from "../util/focused-view";

export const VIEW_TYPE_MOLECULAR_WORKBENCH = "molbio-molecular-workbench";

function noteSupportsWorkbenchMsa(app: App, file: TFile | null, source: string): boolean {
  if (file && extractWorkbenchMsaBlockSlices(source).length > 0) return true;
  if (!file) return false;
  if (readVerificationsList(app, file).msaPaths.length > 0) return true;
  return findReverseVerificationLinks(app, file.path).length > 0;
}

function summarizeSavedWorkbenchMsa(
  source: string,
  sourcePath = "active note",
): WorkbenchMsaSummary | null {
  const block = extractWorkbenchMsaBlockSlices(source)
    .find((candidate) => candidate.kind === "molbio-msa");
  if (!block) return null;
  const parsed = parseMsaBlockReviewModel(block.body);
  if (!parsed.ok) return null;
  const { result, title, backend, treeMethod, treeSource } = parsed.model;
  const conservation = msaConservationIdentity(result);
  return {
    title,
    source: sourcePath,
    alphabet: formatMsaAlphabetLabel(result.aligned, result.alphabet),
    sequenceCount: result.aligned.length,
    columnCount: result.consensus.length,
    conservedPercent: conservation === null ? null : conservation * 100,
    ...(result.ambiguousPositions ? { ambiguousPositions: result.ambiguousPositions } : {}),
    alignmentMethod: backend || "not recorded",
    tree: result.guideTree
      ? `${treeSource || "linked"} · ${treeMethod || "not recorded"}`
      : "none",
  };
}

type MolecularWorkbenchTabId = WorkbenchTab;

interface MolecularWorkbenchTab {
  id: MolecularWorkbenchTabId;
  label: string;
  /** Secondary entity sections share the same restrained top-level strip. */
  secondary?: boolean;
}

interface MolecularWorkbenchTabPanelEntry {
  id: MolecularWorkbenchTabId;
  button: HTMLButtonElement;
  panel: HTMLElement;
}

/** What one read of a note's activity log came to: taken in, failed, or dropped because the held log was cleared meanwhile. */
type ActivityReadOutcome =
  | { state: "loaded"; entries: readonly ActivityEntry[] }
  | { state: "failed" }
  | { state: "stale" };

interface WorkbenchSnapshot {
  file: TFile | null;
  source: string;
  /** Strong revision of the exact note bytes used to render this snapshot. */
  revision: VaultRevision | null;
  plasmid: Plasmid | null;
  parseErrors: string[];
  hasSangerMsa: boolean;
  /**
   * The exact fenced plasmid block text `plasmid` was parsed from (or `null`
   * when there is no block / no parsed plasmid). `refreshFromFile` compares
   * this against a freshly extracted block on a same-file refresh so a note
   * edit that never touches the plasmid block — the frontmatter write
   * `logActivity` performs right after every edit commit is the common case —
   * can reuse the already-parsed `Plasmid` instead of re-parsing.
   */
  plasmidBlockText: string | null;
}

interface WorkbenchStatusViewMetrics {
  startBp: number | null;
  endBp: number | null;
  lengthBp: number | null;
  gcPercent: number | null;
  selectedText: string;
}

type WorkbenchLinearRevealIntent =
  | { kind: "feature"; featureId: string }
  | { kind: "range"; range: WorkbenchSelectedRange; targetBp: number }
  | { kind: "position"; targetBp: number };
type WorkbenchLinearWrapMode = "auto" | "manual";

export interface WorkbenchAgentSelectionContext {
  kind: WorkbenchSelectionContract["kind"];
  filePath: string;
  source: WorkbenchSelectionSource;
  feature: {
    id: string | null;
    workbenchId: string | null;
    yamlIndex: number | null;
    name: string;
    type: string;
    startBp: number;
    endBp: number;
    strand: Feature["strand"];
  } | null;
  range: {
    startBp: number;
    endBp: number;
    lengthBp: number;
    strand: WorkbenchSelectedRange["strand"];
    kind: WorkbenchSelectedRange["kind"];
    label: string | null;
    sequenceAvailable: boolean;
    sequencePreview: string | null;
    sequencePreviewTruncatedBp: number;
  };
}

type MolecularWorkbenchLeafState = Record<string, unknown>;
function sidebarWidthPx(split: unknown): number {
  const dock = split as { collapsed?: boolean; containerEl?: HTMLElement; size?: number } | undefined;
  if (!dock || dock.collapsed === true) return 0;
  const w = dock.containerEl?.getBoundingClientRect?.().width || dock.containerEl?.offsetWidth || (typeof dock.size === "number" && Number.isFinite(dock.size) ? dock.size : 0);
  return w > 0 ? Math.round(w) : 0;
}

interface WorkbenchFocusCanvasRestoreState {
  leftSidebarCollapsed: boolean;
  rightSidebarCollapsed: boolean;
  leftPx: number;
  rightPx: number;
  /** Another main-area tab is in front, so the sidebars are given back. */
  suspended: boolean;
  /** Width class on entry. Exit restores the sidebars, so the Workbench
   * returns to this class; a rail request that exits focus canvas is stored
   * for it rather than for the temporarily widened canvas. */
  railLayout: WorkbenchRailLayout;
  /** Workbench width on entry, fallback when sidebar widths cannot be measured. */
  rootWidthPx: number;
}

interface WorkbenchInlineFeatureEditorState {
  sessionId: number;
  mode: "add" | "edit";
  filePath: string;
  selectionAnchor: string;
  draft: FeatureWorkbenchFormState;
  appearanceOpen: boolean;
  editing: {
    yamlIndex: number;
    feature: Feature;
  } | null;
  saving: boolean;
  /** The width class in which opening this form also opened the rail; Cancel closes it again there. */
  openedRail: WorkbenchRailLayout | null;
}

type WorkbenchDigestPluginLike = {
  settings?: {
    layout?: { workbenchTabs?: LayoutPrefs; rightRailPanels?: LayoutPrefs };
    showSourceFeature?: boolean;
    savedEnzymeSets?: Array<{ name: string; enzymes: string[] }>;
    customRestrictionEnzymes?: CustomRestrictionEnzymeDefinition[];
    sequenceFontSize?: number;
  };
};

type WorkbenchToolbarButtonOptions = {
  actionId?: string;
  disabled?: boolean;
  disabledReason?: string;
  iconOnly?: boolean;
  primary?: boolean;
  /** Says what the action keeps or removes when the label alone cannot. */
  hint?: string;
};

interface WorkbenchDirectFeatureMutationQueue {
  tail: Promise<void>;
  pending: number;
  latestFeature: Feature;
}

type WorkbenchSequenceKeyboardQueueItem = { reservation: ReturnType<typeof reserveUndoOrder> } & ({
  kind: "edit";
  key: string;
  typingRun?: object;
  generation: number;
  range: WorkbenchSelectedRange | null;
} | {
  kind: "history";
  action: "undo" | "redo";
  filePath: string;
  toolbarRedoEntry?: UndoEntry;
  complete: () => void;
});

interface WorkbenchLinearSchematicSurface {
  mapPlasmid: Plasmid;
  host: HTMLElement;
  plasmid: Plasmid;
  syncLinear: boolean;
  fixedWidth: number | null;
  observer: ResizeObserver | null;
  resizeRaf: number;
  restoreRaf: number;
  scrollCleanup: (() => void) | null;
  resizeEndCleanup: (() => void) | null;
  containerWidth: number;
  containerHeight: number;
  renderedWidth: number;
}

interface MapSlotSignature {
  plasmid: Plasmid;
  restrictionOverlayKey: string;
  primerSites: readonly MapPrimerSite[];
  showSourceFeature: boolean;
  showDigest: boolean;
  paneMode: string;
  widthBucket: number;
  rotationDeg: number;
  linearMapZoom: number;
}

interface ConcurrentMapShell {
  mapPane: HTMLElement;
  toolbar: HTMLElement;
  displayButton: HTMLButtonElement;
  displayPanel: HTMLElement;
  orientationSection: HTMLElement;
  layersSection: HTMLElement;
  linearZoomPill: HTMLElement;
  circularZoomPill: HTMLElement;
  circularSlot: HTMLElement;
  linearSlot: HTMLElement;
  setupBanner: HTMLElement | null;
  circularSignature: MapSlotSignature | null;
  linearSignature: MapSlotSignature | null;
  plasmid: Plasmid;
  snapshot: WorkbenchSnapshot;
}

const BASE_ENTITY_TABS: MolecularWorkbenchTab[] = [
  { id: "sequence", label: "Sequence" },
  { id: "map", label: "Map" },
  { id: "features", label: "Features" },
  { id: "cloning", label: "Cloning" },
  { id: "description", label: "Description", secondary: true },
  { id: "metadata", label: "Metadata", secondary: true },
  // The entity-map graph and "Relevant Items" are the SAME
  // dataset (relevantItems is literally a flatMap of the entity-map groups,
  // molecular-workbench-relations.ts), so they share one "Relations" tab
  // using the richer table view (search / type-filter / bulk open +
  // copy-paths) rather than a second, decorative graph tab.
  { id: "relevant-items", label: "Relations", secondary: true },
];

const SANGER_MSA_TAB: MolecularWorkbenchTab = {
  id: "sanger-msa",
  label: "Sanger/MSA",
};

function isSecondaryWorkbenchTabId(id: MolecularWorkbenchTabId): boolean {
  return BASE_ENTITY_TABS.some((tab) => tab.id === id && tab.secondary === true);
}

function isSequenceMapWorkbenchTab(id: MolecularWorkbenchTabId): id is "sequence" | "map" {
  return id === "sequence" || id === "map";
}

/** Rows a Properties list draws before one "Show all N" row holds the rest. */
const PROPERTY_LIST_ROW_LIMIT = 60;
/** Each "Show all unique cutters" button's own redraw, so a button in one tab can bring the others' to the one shared state. */
const allUniqueCutterPaints = new WeakMap<Element, () => void>();
const DEFAULT_LINEAR_WRAP = 60;
const NARROW_LINEAR_WRAP = 40;
const LINEAR_WRAP_OPTIONS = WORKBENCH_LINEAR_WRAP_PRESETS;
const SANGER_RAIL_AUTO_COLLAPSE_BELOW_PX = 1200;
/** The feature actions (by icon) that live behind the inspector's "More" button: Duplicate and Delete feature. */
const MORE_FEATURE_ACTION_ICONS: ReadonlySet<string> = new Set(["copy-plus", "trash-2"]);
const LINEAR_WRAP_AUTO_VALUE = "auto";
const NO_MAP_PRIMERS: readonly MapPrimerSite[] = Object.freeze([]);
const NO_SWATCH_STAND_INS: ReadonlyMap<string, FeatureSwatchStandIn> = new Map();
/**
 * The last Primers library read per app. A Workbench tab opened after the
 * first starts from it, so its map toolbar draws the Primers button with its
 * first paint instead of after its own read.
 */
const mapPrimerLibraryByApp = new WeakMap<object, { key: string; primers: LibraryPrimer[] }>();
/* Sequence base-row zoom bounds (min/max/step), shared by the floating zoom pill. */
const LINEAR_ZOOM_MIN = 0.75;
const LINEAR_ZOOM_MAX = 2.5;
const LINEAR_ZOOM_FACTOR = 1.25;

/** A zoom step from `from` that passes 1x, or ends within 3% of it, lands on 1x. */
function landOnDefaultLinearZoom(from: number, next: number): number {
  // Already at 1x (updateLinearZoom ignores a smaller difference): let it leave.
  if (Math.abs(from - 1) < 0.001) return next;
  return (from - 1) * (next - 1) < 0 || Math.abs(next - 1) <= 0.03 ? 1 : next;
}
const LINEAR_MAP_ZOOM_MIN = 1;
const LINEAR_MAP_ZOOM_MAX = 8;
/** Idle time after the last wheel or pinch zoom frame before the map is rebuilt. */
const LINEAR_MAP_ZOOM_SETTLE_MS = 160;
const DEFAULT_STATUS_METRICS: WorkbenchStatusViewMetrics = {
  startBp: null,
  endBp: null,
  lengthBp: null,
  gcPercent: null,
  selectedText: "none",
};
const WORKBENCH_RESTRICTION_COMMON_VALUE = "__molbio-workbench-common-enzymes";
const WORKBENCH_RESTRICTION_CURRENT_DIGEST_VALUE = "__molbio-workbench-current-digest";
const WORKBENCH_RESTRICTION_SAVED_PREFIX = "saved:";
/** Dragging the wide splitter right past this requested rail width arms rail collapse on release. */
const WORKBENCH_RIGHT_RAIL_COLLAPSE_THRESHOLD_PX = 120;
let workbenchProjectionDescriptionCounter = 0;
let workbenchMapDisplayCounter = 0;
let sequencePaneCounter = 0;

interface WorkbenchSequenceDomState {
  searchQuery: string;
  regexMode: boolean;
  hadFocus: boolean;
}

/**
 * Same-file refreshes preserve biological position, not an opaque pixel
 * offset. The outer concurrent canvas may keep its scrollTop only when its
 * layout fingerprint is unchanged; a Sequence↔Map stack/reflow resets it.
 */
interface WorkbenchConcurrentCanvasScrollState {
  scrollTop: number;
  layoutKey: string;
}

type WorkbenchMapFocus =
  | { kind: "navigation"; action: string }
  | { kind: "projection"; projection: string }
  | { kind: "linear-viewport"; action: string }
  | { kind: "rotation"; action: string }
  | { kind: "feature"; id: string }
  | { kind: "restriction"; id: string }
  | { kind: "svg" };

export class MolecularWorkbenchView extends ItemView {
  private activeTab: MolecularWorkbenchTabId = "sequence";
  private entityTabEntries: MolecularWorkbenchTabPanelEntry[] = [];
  private entityTabStripEl: HTMLElement | null = null;
  private entityTabRowEl: HTMLElement | null = null;
  private syncMapToggleBtnEl: HTMLButtonElement | null = null;
  /** Content width of the Sequence/Map query container, from the divider's observer. */
  private syncMapContainerWidthPx = 0;
  /** User preference for circular constructs. Linear topology only overrides the
   * effective projection while that construct is open; it never rewrites this. */
  private mapProjection: WorkbenchMapProjection = "circular";
  private splitRatio = 0.72;
  /** Sequence pane's share beside the map on the Sequence tab (the pane divider). */
  private sequenceMapRatio = WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT;
  /** Whether the companion map beside Sequence is collapsed by the user. */
  private sequenceMapCollapsed = false;
  private syncMapExpandSyncFrame = 0;
  private linearZoom = 1;
  private linearMapZoom = LINEAR_MAP_ZOOM_MIN;
  private linearMapCenterBp: number | null = null;
  private linearMapZoomRaf = 0;
  private linearMapZoomSettleTimer = 0;
  private pendingLinearMapZoom: number | null = null;
  /** The base a pointer zoom keeps under the pointer, `viewportX` px from the map's left edge. */
  private linearMapZoomAnchor: { bp: number; viewportX: number } | null = null;
  private committingLinearMapZoom = false;
  /** The last selection a zoomed linear map scrolled to show, or chose not to (revealSelectionOnLinearMaps). */
  private linearMapRevealedSelection: WorkbenchSelectionContract | null = null;
  /** Rendered rail state: the preference for the current width class, or
   * closed while focus canvas is active. */
  private rightRailOpen = true;
  /** Rail preference at Workbench widths of WORKBENCH_RAIL_WIDE_FROM_PX and up. */
  private rightRailWideOpen = true;
  /** Rail preference below WORKBENCH_RAIL_WIDE_FROM_PX; starts as the icon strip. */
  private rightRailCompactOpen = false;
  private sangerRailNarrow = false;
  private sangerRailManuallyOpened = false;
  /** Width class of the Workbench root, from a ResizeObserver on contentEl. */
  private workbenchRailLayout: WorkbenchRailLayout = "wide";
  private workbenchRootResizeObserver: ResizeObserver | null = null;
  /** Last Workbench root width seen at open or by the root observer; 0 until known. */
  private workbenchRootWidthPx = 0;
  /** The Workbench control that last opened the rail; focus returns there when the sheet closes. */
  private railOpener: HTMLElement | null = null;
  /** Watches the body of the window the view is in for Monotone and the overlay; rebound when the view moves. */
  private swatchKeyThemeObserver: MutationObserver | null = null;
  private stopWorkbenchRootMigrationListener?: () => void;
  private rightRailActiveTab: WorkbenchRightRailTab = "properties";
  private rightRailWidthPx = 360;
  /** Focus canvas is deliberately session-only. The restore snapshot keeps
   * Obsidian chrome exactly as the user left them; the inspector preferences
   * are never written while it is active, so exit restores them unchanged. */
  private focusCanvasRestoreState: WorkbenchFocusCanvasRestoreState | null = null;
  private focusCanvasLeafChangeRef: EventRef | null = null;
  private inlineFeatureEditorState: WorkbenchInlineFeatureEditorState | null = null;
  private inlineFeatureEditorSessionId = 0;
  private inlineFeatureEditorRenderGeneration = 0;
  private inlineFeatureEditorFormHandle: FeatureWorkbenchFormHandle | null = null;
  private inlineFeatureEditorStatusEl: HTMLElement | null = null;
  private inlineFeatureEditorSaveButton: HTMLButtonElement | null = null;
  private inlineFeatureEditorCancelButton: HTMLButtonElement | null = null;
  private linearWrap = DEFAULT_LINEAR_WRAP;
  private linearWrapMode: WorkbenchLinearWrapMode = "auto";
  private workbenchStatePersistTimer = 0;
  private linearSchematicSurfaces = new Map<HTMLElement, WorkbenchLinearSchematicSurface>();
  private featureInventoryQuery = "";
  private featureInventoryTypeFilter = "all";
  private featureInventorySortKey: WorkbenchFeatureSortKey = "range";
  private featureInventorySortDirection: WorkbenchFeatureSortDirection = "asc";
  private hiddenFeatureIds = new Set<string>();
  private currentFile: TFile | null = null;
  private selection: WorkbenchSelectionContract | null = null;
  private mapSelectionPaintGeneration = 0;
  private dispatchingSelectionHandoff = false;
  private pendingPersistedFeatureId: string | null = null;
  private snapshot: WorkbenchSnapshot | null = null;
  private readonly mapPlasmidByHost = new WeakMap<Element, Plasmid>();
  private mapFeatureMenu: Menu | null = null;
  private headerMenu: Menu | null = null;
  /**
   * Snapshot held when the current refreshFromFile started. Lets
   * renderWorkbench's in-place early exit compare the previous revision
   * against the new one (same file? block changed? MSA presence stable?)
   * after refreshFromFile has already stored the fresh snapshot.
   */
  private refreshPreviousSnapshot: WorkbenchSnapshot | null = null;
  /** Currently hovered feature key (yamlIndex) for cross-pane emphasis. */
  private hoveredFeatureKey: string | null = null;
  private lastHoveredFeatureKey: string | null = null;
  private hoverInkRaf = 0;
  private readonly pendingHoverInkKeys = new Set<string>();
  private readonly workbenchSyncedRangeEls = new Set<HTMLElement>();
  private fileSwitchPlaceholderTimer = 0;
  private tabPanelHostEl: HTMLElement | null = null;
  private readonly concurrentMapShells = new WeakMap<HTMLElement, ConcurrentMapShell>();
  private readonly dirtySelectionRailPanels = new WeakMap<HTMLElement, Set<WorkbenchRightRailTab>>();
  /** A placeholder while a fresh snapshot reads activity, which can change independently of the note. */
  private readonly cachedActivityByPath = new Map<string, readonly ActivityEntry[]>();
  private pendingHiddenModifyFile: TFile | null = null;
  private pendingHiddenPrimerRefresh = false;
  private pendingHiddenCssRefresh = false;
  private pendingHiddenPaletteRefresh = false;
  private refreshGeneration = 0;
  private noteModifySerial = 0;
  private renderedModifySerial = 0;
  private sameFileRefreshTimer = 0;
  private sequenceFollowupTimer = 0;
  private sequenceFollowupPending = false;
  private readonly workbenchWriteInFlightPaths = new Set<string>();
  private readonly deferredWorkbenchModifyPaths = new Set<string>();
  private selfWrittenNoteRevision: { filePath: string; revision: VaultRevision } | null = null;
  private sequenceEditWriteInFlight = false;
  private sequenceKeyboardCaptureActive = false;
  private sequenceKeyboardCaptureFilePath: string | null = null;
  private sequenceKeyboardCaptureTimer = 0;
  private sequenceKeyboardDrainActive = false;
  private sequenceKeyboardListenerDoc: Document | null = null;
  private sequenceKeyboardFocusObserver: MutationObserver | null = null;
  private sequenceKeyboardFocusRoot: HTMLElement | null = null;
  private sequenceSelectionGeneration = 0;
  private sequenceKeyboardContinuation: { generation: number; range: WorkbenchSelectedRange } | null = null;
  /** A history marker makes the next buffered edit start from the replayed caret,
   * rather than from the selection captured before Undo/Redo completed. */
  private sequenceKeyboardNeedsLiveRange = false;
  /** Keeps keystrokes capturable while an ordered Undo/Redo replay is refreshing
   * the sequence DOM and temporarily has no editable selection. */
  private sequenceKeyboardHistoryInFlight = false;
  /** The newest sequence edit's notice; its Undo is only true while that edit is newest. */
  private sequenceEditUndoNotice: Notice | null = null;
  private sequenceUndoButton: HTMLButtonElement | null = null;
  private sequenceRedoButton: HTMLButtonElement | null = null;
  private pendingRedoFocusGeneration: number | null = null;
  private readonly queuedSequenceKeyboardKeys: WorkbenchSequenceKeyboardQueueItem[] = [];
  private sequenceTypingRun: { token: object; lastKeyAt: number } | null = null;
  private readonly endSequenceTypingRun = (): void => { this.sequenceTypingRun = null; };
  private pendingSequenceDomState: WorkbenchSequenceDomState | null = null;
  private pendingConcurrentCanvasScrollState: WorkbenchConcurrentCanvasScrollState | null = null;
  private concurrentCanvasScrollRestoreRaf = 0;
  private pendingWorkbenchMapFocus: WorkbenchMapFocus | null = null;
  private linearRenderGeneration = 0;
  private linearSequenceCleanup: (() => void) | null = null;
  private linearSequenceHostEl: HTMLElement | null = null;
  private sequenceRestrictionReadoutHostEl: HTMLElement | null = null;
  private linearPaneHandle: WorkbenchLinearPaneHandle | null = null;
  private readonly sequenceCanvasPool: HTMLCanvasElement[] = [];
  private sequenceCanvasWarmup: number | null = null;
  private linearLayout: LinearLayout | null = null;
  private linearTrackState: WorkbenchLinearTrackState | null = null;
  private pendingLinearReveal: WorkbenchLinearRevealIntent | null = null;
  private linearViewportAnchorBp: number | null = null;
  private pendingLinearViewportRestoreBp: number | null = null;
  /** Workspace restore must place the reading row before its first paint. */
  private pendingLeafReadingAnchorRestore = false;
  private static readonly LINEAR_VIEWPORT_POSITION_CACHE_MAX = 64;
  private linearViewportPositionByFile = new Map<string, { bp: number; offsetPx: number }>();
  /** Revision of the note's pins that the sequence pane last drew. */
  private pinsDrawnRev = 0;
  private pinsWriting = false;
  private pendingLinearScrollFilePath: string | null = null;
  private pendingLinearViewportOffsetPx = 0;
  private linearViewportScrollCleanup: (() => void) | null = null;
  private linearViewportRestoreTimer = 0;
  private linearViewportRestoreRaf = 0;
  private linearMaterializeFrame = 0;
  private linearViewportUserScrollIntent = false;
  /** The reader's place for the next in-place refresh to keep (delete, undo, redo). */
  private pendingSequenceReadingAnchor: SequenceReadingAnchor | null = null;
  /** A wrap change is re-flowing rows that stay mounted (see noteLinearReflow). */
  private linearViewportReflowPending = false;
  /** Watches the rows while holdLinearPlace keeps the reader's place. */
  private linearPlaceHoldObserver: ResizeObserver | null = null;
  private linearPlaceHoldMutationObserver: MutationObserver | null = null;
  /** The sequence pane whose scroll anchoring holdLinearPlace turned off. */
  private linearPlaceHoldOwner: HTMLElement | null = null;
  private linearPlaceHoldScrollCleanup: (() => void) | null = null;
  private suppressLinearSelectionEvents = false;
  private linearRendererSelectionApplied = false;
  private circularViewport: Viewport = { ...DEFAULT_VIEWPORT };
  private circularRotationDeg = 0;
  private circularRotationRaf = 0;
  private pendingCircularRotationDeg: number | null = null;
  private pendingCircularRotationSettle = true;
  /** The map's Display popover stays open across a redraw of the map pane; its listeners while open. */
  private mapDisplayOpen = false;
  private mapDisplayListenersOff: (() => void) | null = null;
  private circularMapHandles: Array<{ mode: WorkbenchCircularMapMode; handle: WorkbenchCircularMapHandle; owner: HTMLElement }> = [];
  /** The primer_bind features the circular map last drew as a library primer, by feature id (see `circularPrimerStandIns`). */
  private circularPrimerStandIns: ReadonlyMap<string, FeatureSwatchStandIn> = NO_SWATCH_STAND_INS;
  private paintedFeatureSelectionId: string | null = null;
  /** Optional, session-only child surface. It owns no persisted Workbench state
   * and is absent from the DOM until a user explicitly inspects a selection. */
  private locusLensHandle: WorkbenchLocusLensHandle | null = null;
  private useTransientRestrictionSet = false;
  private transientRestrictionEnzymeNames: string[] = [];
  private activeWorkbenchRestrictionSetName: string | null = null;
  /** The last digest's enzymes on this file, offered as "Last digest (N)". */
  private lastDigestEnzymeNames: string[] = [];
  /** View ▸ Primers, saved once for every tab. Null follows the default: on whenever a library primer binds. */
  private mapPrimersVisible: boolean | null = null;
  /** The Primers note the sequence view's primer track reads, keyed by path and mtime. */
  private mapPrimerLibrary: { key: string; primers: LibraryPrimer[] } | null = null;
  private mapPrimerLibraryLoading: string | null = null;
  /** Fences cachedRead completions across same-mtime primer edits, deletes and leaf close. */
  private mapPrimerLibraryGeneration = 0;
  private mapPrimerSiteCache: { plasmid: Plasmid; libraryKey: string; sites: MapPrimerSite[] } | null = null;
  private mapPrimerToggle: HTMLInputElement | null = null;
  /** Primer Design's candidate on this note, drawn with the saved primers while the dialog shows it. */
  private primerCandidatePreview: readonly MapPrimerSite[] | null = null;
  private mapPrimerPreviewCache: { saved: readonly MapPrimerSite[]; candidates: readonly MapPrimerSite[]; sites: readonly MapPrimerSite[] } | null = null;
  /** The reader's enzyme set while an open digest previews its own; restored on close. */
  private digestPreviewRestore: { useTransient: boolean; names: string[]; setName: string | null } | null = null;
  private digestPreviewObserver: MutationObserver | null = null;
  /** The open Digest dialog's modal container, while one previews on this view. */
  private digestPreviewContainer: HTMLElement | null = null;
  private tabOverflowObserver: ResizeObserver | null = null;
  private tabOverflowRaf = 0;
  private syncTabOverflow: (() => void) | null = null;
  private tabChromeFrame = 0;
  private tabStatusNeedsRefresh = false;
  private tabRailGeometryNeedsSync = false;
  private restrictionCutListExpanded = false;
  /** Properties shows the unique cutters of the whole enzyme list below the chosen list's. Session only, for the open file. */
  private allEnzymeUniqueCuttersShown = false;
  private restrictionRefreshGeneration = 0;
  private pendingFirstPaintPlasmid: Plasmid | null = null;
  private firstPaintFrame = 0;
  private firstPaintTimer = 0;
  private sangerMsaCleanup: (() => void) | null = null;
  private statusStripEl: HTMLElement | null = null;
  private statusFitWidth = 0;
  private statusActivity = new WeakMap<WorkbenchSnapshot, readonly ActivityEntry[]>();
  /** How many items the Checks panel asks the reader to look at, once per snapshot (see syncChecksAttention). */
  private checksAttention = new WeakMap<WorkbenchSnapshot, number>();
  private checksAttentionQueued = new WeakSet<WorkbenchSnapshot>();
  /** Snapshots whose activity log could not be read: the mark then counts the annotation updates alone. */
  private checksLogUnreadable = new WeakSet<WorkbenchSnapshot>();
  /** Counts up each time the held activity is cleared, so a read that began earlier cannot refill it. */
  private activityGeneration = 0;
  /** The note's last action the bar showed, kept while an edit's new snapshot is being read. */
  private statusLastActivity: { path: string; entry: ActivityEntry | null } | null = null;
  /** Snapshots whose log the status bar has asked for; a failed ask stays here until the held log is cleared. */
  private activityReads = new WeakSet<WorkbenchSnapshot>();
  /** The one read of a snapshot's log now in flight, shared by the status bar and the Checks panel. */
  private activityReadsInFlight = new WeakMap<WorkbenchSnapshot, { generation: number; read: Promise<ActivityReadOutcome> }>();
  private statusDiagnosticsOpen = false;
  /** Opens or closes the details of the bar now on screen; set with each render of the bar. */
  private statusDiagnosticsSet: ((open: boolean, refocus?: boolean) => void) | null = null;
  private statusDiagnosticsUnwatch: (() => void) | null = null;
  /** Each mounted workspace owns its splitter observer and transient drag state. */
  private workspaceSplitLifecycles = new Map<HTMLElement, () => void>();
  private linearAutoWrapResizeObserver: ResizeObserver | null = null;
  private linearOverviewRulerResizeObserver: ResizeObserver | null = null;
  /** Refits the one-row status bar on a width change; released with the strip. */
  private statusStripResizeObserver: ResizeObserver | null = null;
  private statusStripResizeRaf = 0;
  private statusStripDeferredResize = false;
  private statusStripResizeEndCleanup: (() => void) | null = null;
  private statusRenderedState: {
    strip: HTMLElement;
    chipSignature: string;
    chipEls: Map<string, HTMLElement>;
    hasOverflow: boolean;
    totalValueChars: number;
    headroomPx: number;
  } | null = null;
  private cachedHeaderPathVisible: { el: HTMLElement | null; visible: boolean } | null = null;
  private lastStatusTrayHeight: string | null = null;
  private lastSelectionGcCache: {
    plasmid: Plasmid;
    startBp: number;
    endBp: number;
    gcPercent: number | null;
  } | null = null;
  private linearAutoWrapResizeEndCleanup: (() => void) | null = null;
  private linearOverviewRulerResizeRaf = 0;
  private tabRevealFrame = 0;
  private concurrentWorkspaceMainEl: HTMLElement | null = null;
  private linearAutoWrapResizeRaf = 0;
  private linearAutoWrapZoomRaf = 0;
  private linearAutoWrapHost: HTMLElement | null = null;
  private linearAutoWrapViewport: HTMLElement | null = null;
  private linearAutoWrapViewportWidthPx: number | null = null;
  private linearAutoWrapMeasuredViewport: HTMLElement | null = null;
  private lastAutoLinearWrapWidthPx: number | null = null;
  private lastAutoLinearWrapZoom: number | null = null;
  private lastAutoLinearWrapResolved: number | null = null;
  /** Canvas pitch the cached Auto-fit used; a newly painted canvas re-solves it. */
  private lastAutoLinearWrapCanvasPitch: string | null = null;
  /** Length of the plasmid the linear pane is mounting, before `snapshot` is set. */
  private linearWrapPlasmidLength: number | null = null;
  /** Measures letters before a canvas row paints them. It keeps no width: a font can change its letters and keep its name. */
  private canvasPitchProbe: CanvasRenderingContext2D | null = null;
  /**
   * The letter width the mounted canvas rows reported at a zoom step, with the letter size
   * they were painted at. While they still report it they have not repainted since, and it
   * is out of date unless the zoom has come back to that size. A theme change leaves it: the
   * rows may still be waiting to repaint, and reading their old width would cut bases off.
   */
  private linearCanvasPitchBeforeZoom: { charWidth: string; fontSize: string } | null = null;
  /** Pane width the sequence viewport does not get (scrollbar gutter, padding), learned from a mounted pane. */
  private linearViewportInsetPx = 0;
  private pendingLinearAutoWrap: number | null = null;
  private linearDomBasePitch: { zoom: number; fontSizeKey: number; pitch: number } | null = null;
  private statusMetrics: WorkbenchStatusViewMetrics = { ...DEFAULT_STATUS_METRICS };
  private tabController: AccessibleTablistController<MolecularWorkbenchTabId> | null = null;
  private railTabController: AccessibleTablistController<WorkbenchRightRailTab> | null = null;
  private rightRailShells = new WeakMap<HTMLElement, MolecularWorkbenchRailShell>();
  private rightRailScrollTopByTab = new Map<WorkbenchRightRailTab, number>();
  private lastUserRailTabChoiceAt = 0;
  // TFile identity survives renames and keeps deleted/recreated paths separate.
  // Drafts stay local to this workbench session, never in shared vault metadata.
  private commentDrafts = new WeakMap<TFile, MolecularWorkbenchCommentDraft>();
  private pendingCommentFocus: {
    file: TFile;
    start: number;
    end: number;
    direction: "forward" | "backward" | "none";
    scrollTop: number;
  } | null = null;
  private pendingDescriptionDraft: { filePath: string; draft: WorkbenchDescriptionDraft } | null = null;
  private commentFocusObserver: MutationObserver | null = null;
  private mountedRailPanelTabs = new WeakMap<HTMLElement, Set<WorkbenchRightRailTab>>();
  /** The plasmid a caret-mode Properties panel was built from; a caret move patches the panel only while it is still current. */
  private caretPlasmids = new WeakMap<HTMLElement, Plasmid>();
  private mountedRailPanelGenerations = new WeakMap<HTMLElement, Map<WorkbenchRightRailTab, number>>();
  private stateStore: WorkbenchStateStore | null = null;
  private hasOpened = false;
  /**
   * Obsidian can deliver setState either before or after onOpen. Keep an early
   * payload here instead of asking the newly constructed view for its own
   * getState(): before hydration that self-read reports file:null and would
   * erase a valid persisted viewport before the requested file arrives.
   */
  private pendingInitialLeafState: MolecularWorkbenchLeafState | null = null;
  private tabPanelEls = new Map<MolecularWorkbenchTabId, HTMLElement>();
  private mountedTabSourceGenerations = new Map<MolecularWorkbenchTabId, number>();
  private relationsLoadKey: string | null = null;
  private relationsLoadPromise: Promise<MolecularWorkbenchRelations> | null = null;
  private relationsAttachmentPaths?: ReadonlySet<string>;
  /** keeps the mounted Relations table current with graph-index commits. */
  private relationsLive: WorkbenchRelationsLiveRefresh<ConnectionsVaultFacts> | null = null;
  private directFeatureMutationQueues = new Map<string, WorkbenchDirectFeatureMutationQueue>();
  private directFeatureMutationSession = 0;

  constructor(leaf: WorkspaceLeaf, private readonly injectedFeatureUndoStack: FeatureUndoStack | null = null) {
    super(leaf);
    this.navigation = true;
  }

  getViewType(): string {
    return VIEW_TYPE_MOLECULAR_WORKBENCH;
  }

  getDisplayText(): string {
    const file = this.snapshot?.file ?? this.currentFile;
    return file ? this.tabNoteTitle(file, this.workbenchNoteTitle(file, this.snapshot?.plasmid)) : "Molecular workbench";
  }

  /**
   * Notes that share a file name carry their folder in the tab, so two tabs never read the same.
   * The folder leads: a narrow tab cuts the end of its title, and the end is the part the notes share.
   */
  private tabNoteTitle(file: TFile, title: string): string {
    if (title !== file.basename) return title;
    const name = file.basename.toLowerCase();
    const same = this.app.vault.getMarkdownFiles().filter((other) => other.path !== file.path && other.basename.toLowerCase() === name);
    return same.length ? `${distinguishingFolder(file.path, same.map((other) => other.path))}/${title}` : title;
  }

  /** Another note that gains or loses this note's file name changes what this tab must say. */
  private refreshTabTitleForSameName(file: TAbstractFile, oldPath = ""): void {
    const current = this.currentFile;
    if (!current || !(file instanceof TFile) || file.path === current.path) return;
    const name = current.basename.toLowerCase();
    const stem = (path: string): string => path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "").toLowerCase();
    if (stem(file.path) === name || stem(oldPath) === name) this.refreshTabTitle();
  }

  private refreshTabTitle(): void {
    const leafHeader = this.leaf as WorkspaceLeaf & { updateHeader?: () => void; tabHeaderInnerTitleEl?: HTMLElement };
    leafHeader.updateHeader?.();
    if (leafHeader.tabHeaderInnerTitleEl) leafHeader.tabHeaderInnerTitleEl.textContent = this.getDisplayText();
  }

  private workbenchNoteTitle(file: TFile, plasmid: Plasmid | null | undefined): string {
    return noteDisplayName({
      path: file.path,
      frontmatter: this.app.metadataCache.getFileCache(file)?.frontmatter,
      constructName: plasmid?.name,
      preferBasename: Boolean(plasmid),
    }).title;
  }

  getIcon(): string {
    return "dna";
  }

  public getCurrentFile(): TFile | null {
    return this.currentFile;
  }

  public getSelectionExportContext(): { plasmid: Plasmid; selection: { absStart: number; absEnd: number }; sourcePath: string } | null {
    const plasmid = this.snapshot?.plasmid;
    const range = this.activeRangeSelection();
    const sourcePath = this.currentFile?.path ?? this.snapshot?.file?.path;
    if (!plasmid?.sequence || !range || !sourcePath) return null;
    return {
      plasmid,
      selection: { absStart: range.startBp, absEnd: range.endBp },
      sourcePath,
    };
  }

  /**
   * Reveal a first-class Workbench section after an external launcher opens or
   * reuses this leaf. Returns false while the leaf has no renderable snapshot
   * (for example, when no plasmid note is open).
   */
  public revealTab(tab: WorkbenchTab): boolean {
    if (!this.snapshot || !this.tabPanelEls.has(tab)) return false;
    this.activateWorkbenchTab(tab, this.snapshot);
    return true;
  }

  public getAgentSelectionContext(): WorkbenchAgentSelectionContext | null {
    const selection = this.selection;
    const plasmid = this.snapshot?.plasmid ?? null;
    if (!selection || !plasmid) return null;
    const range = selection.range;
    const lengthBp = selectedRangeLength(range, plasmid.length, plasmid.topology);
    const sequence = selectedRangeSequencePreview(plasmid, range);
    const feature = selection.kind === "feature"
      ? {
        id: selection.identity.id,
        workbenchId: selection.featureId,
        yamlIndex: selection.yamlIndex,
        name: selection.identity.name,
        type: selection.identity.type,
        startBp: selection.identity.startBp,
        endBp: selection.identity.endBp,
        strand: selection.identity.strand,
      }
      : null;
    return {
      kind: selection.kind,
      filePath: selection.filePath,
      source: selection.source,
      feature,
      range: {
        startBp: range.startBp,
        endBp: range.endBp,
        lengthBp,
        strand: range.strand,
        kind: range.kind,
        label: range.label ?? null,
        sequenceAvailable: sequence.available,
        sequencePreview: sequence.preview,
        sequencePreviewTruncatedBp: sequence.truncatedBp,
      },
    };
  }

  public getDigestPreselectedEnzymes(filePath?: string | null): string[] {
    const currentPath = this.currentFile?.path ?? this.snapshot?.file?.path ?? null;
    if (!currentPath || (filePath && currentPath !== filePath)) return [];

    const selectedRange = this.activeRangeSelection();
    if (selectedRange?.kind === "restriction-site") {
      const selectedCut = this.snapshot?.plasmid
        ? this.resolveSelectedRestrictionCut(this.snapshot.plasmid, selectedRange)
        : null;
      const selectedEnzymeName = selectedCut?.site.enzyme.name ?? selectedRange.label?.trim() ?? "";
      const selected = this.workbenchRestrictionResolver()(selectedEnzymeName);
      if (selected) return [selected.name];
      if (selectedEnzymeName) return [selectedEnzymeName];
    }

    return this.activeWorkbenchRestrictionEnzymes()?.map((enzyme) => enzyme.name) ?? [];
  }

  public getDigestPreselectedRestrictId(filePath?: string | null): string | undefined {
    const currentPath = this.currentFile?.path ?? this.snapshot?.file?.path ?? null;
    if (!currentPath || (filePath && currentPath !== filePath)) return undefined;

    const selectedRange = this.activeRangeSelection();
    if (selectedRange?.kind !== "restriction-site") return undefined;
    const selectedCut = this.snapshot?.plasmid
      ? this.resolveSelectedRestrictionCut(this.snapshot.plasmid, selectedRange)
      : null;
    return selectedCut?.id;
  }

  public getDigestPreselectedEnzymeSetName(filePath?: string | null): string | undefined {
    const currentPath = this.currentFile?.path ?? this.snapshot?.file?.path ?? null;
    if (!currentPath || (filePath && currentPath !== filePath)) return undefined;

    const selectedRange = this.activeRangeSelection();
    if (selectedRange?.kind === "restriction-site") return undefined;

    return this.useTransientRestrictionSet && this.activeWorkbenchRestrictionSetName
      ? this.activeWorkbenchRestrictionSetName
      : undefined;
  }

  private linearViewportPositionForState(captureLive = false): { bp: number | null; offsetPx: number } {
    const filePath = this.currentFile?.path ?? null;
    const plasmid = this.snapshot?.file?.path === filePath ? this.snapshot?.plasmid : null;
    const live = captureLive && plasmid ? this.linearViewportPositionToKeep(plasmid) : null;
    const bp = live?.bp ?? this.linearViewportAnchorBp;
    const kept = filePath ? this.linearViewportPositionByFile.get(filePath) : null;
    const offsetPx = live?.offsetPx
      ?? (bp !== null && this.pendingLinearViewportRestoreBp === bp ? this.pendingLinearViewportOffsetPx : undefined)
      ?? (kept?.bp === bp ? kept?.offsetPx : 0);
    return { bp, offsetPx: bp === null ? 0 : normalizeReadingAnchorOffsetPx(offsetPx) };
  }

  override getState(): Record<string, unknown> {
    // Capture even a scroll whose debounce has not fired. Hidden panes keep
    // their last biological anchor and fractional position within its row.
    const position = this.linearViewportPositionForState(true);
    return {
      ...super.getState(),
      file: this.currentFile?.path ?? null,
      activeTab: this.activeTab,
      readingAnchorBp: position.bp,
      readingAnchorOffsetPx: position.offsetPx,
      mapProjection: this.mapProjection,
      rightRailActiveTab: this.rightRailActiveTab,
      rightRailWidthPx: this.rightRailWidthPx,
      rightRailOpen: this.preferredRightRailOpen(),
      rightRailCompactOpen: this.rightRailCompactOpen,
      sequenceMapCollapsed: this.sequenceMapCollapsed,
    };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const leafState = asMolecularWorkbenchLeafState(state);
    if (!this.hasOpened) {
      this.pendingInitialLeafState = { ...leafState };
      return;
    }

    const requestedTab = molecularWorkbenchTabFromLeafState(leafState.activeTab);
    let chromeChanged = false;
    if (requestedTab && requestedTab !== this.activeTab) {
      const sangerTransition = this.activeTab === "sanger-msa" || requestedTab === "sanger-msa";
      this.activeTab = requestedTab;
      this.sangerRailManuallyOpened = false;
      if (sangerTransition) this.rightRailOpen = this.effectiveRightRailOpen();
      chromeChanged = true;
    }
    const requestedProjection = molecularWorkbenchMapProjectionFromLeafState(leafState);
    if (requestedProjection && requestedProjection !== this.mapProjection) {
      this.mapProjection = requestedProjection;
      chromeChanged = true;
    }
    // `rightRailOpen` is the wide-width preference (the only rail field in
    // leaf state written before the compact preference existed), so a
    // restored `true` does not reopen the inspector in a narrow pane.
    let railPreferenceChanged = false;
    if (
      typeof leafState.rightRailOpen === "boolean"
      && leafState.rightRailOpen !== this.preferredRightRailOpen()
    ) {
      this.rightRailWideOpen = leafState.rightRailOpen;
      railPreferenceChanged = true;
    }
    if (
      typeof leafState.rightRailCompactOpen === "boolean"
      && leafState.rightRailCompactOpen !== this.rightRailCompactOpen
    ) {
      this.rightRailCompactOpen = leafState.rightRailCompactOpen;
      railPreferenceChanged = true;
    }
    if (railPreferenceChanged) {
      // Focus canvas keeps the rail hidden; its exit reads these preferences.
      if (!this.focusCanvasRestoreState) this.rightRailOpen = this.effectiveRightRailOpen();
      chromeChanged = true;
    }
    if (
      typeof leafState.sequenceMapCollapsed === "boolean"
      && leafState.sequenceMapCollapsed !== this.sequenceMapCollapsed
    ) {
      this.sequenceMapCollapsed = leafState.sequenceMapCollapsed;
      chromeChanged = true;
    }
    if (
      isMolecularWorkbenchRightRailTabId(leafState.rightRailActiveTab)
      && leafState.rightRailActiveTab !== this.rightRailActiveTab
    ) {
      this.rightRailActiveTab = leafState.rightRailActiveTab;
      chromeChanged = true;
    }
    if (typeof leafState.rightRailWidthPx === "number") {
      const nextRailWidth = clamp(
        leafState.rightRailWidthPx,
        WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
        WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
      );
      if (nextRailWidth !== this.rightRailWidthPx) {
        this.rightRailWidthPx = nextRailWidth;
        chromeChanged = true;
      }
    }
    const filePath = filePathFromLeafState(leafState);
    const readingAnchorChanged = this.restoreLeafReadingAnchor(leafState, filePath);
    if (filePath === undefined) {
      if (chromeChanged && this.snapshot) {
        this.persistWorkbenchState();
        await this.renderWorkbench(this.snapshot);
      }
      return;
    }
    // leaf.setViewState() constructs a new leaf's view, runs onOpen() to
    // completion, and only then calls this setState() with the very state
    // object setViewState was given (see activateMolecularWorkbenchAtTab in
    // main.ts). onOpen() already resolved and loaded a file for this open —
    // from an earlier setState that raced ahead of it (workspace restore), or
    // its own pendingInitialLeafState/persisted-state fallback (a fresh
    // command-driven open) — before this call can ever arrive, since
    // `hasOpened` (checked above) is only set once onOpen reaches its own
    // refreshFromFile call. refreshFromFile assigns `currentFile` and its
    // terminal snapshot synchronously ahead of returning, so when this
    // setState names that same file, the Workbench is already showing it for
    // this open; replaying refreshFromFile here would re-parse and remount
    // the whole Workbench a second time for pixels already on screen.
    const alreadyShowingRequestedFile = typeof filePath === "string"
      && this.currentFile?.path === filePath;
    if (alreadyShowingRequestedFile) {
      if (chromeChanged && this.snapshot) {
        this.persistWorkbenchState();
        await this.renderWorkbench(this.snapshot);
      }
      if (readingAnchorChanged && this.snapshot?.plasmid) {
        this.restorePendingLinearViewportAnchor(this.snapshot.plasmid);
      }
      return;
    }
    await this.refreshFromFile(typeof filePath === "string" ? this.fileFromPath(filePath) : null);
  }

  /** The note's pins changed elsewhere: draw them here too. */
  private onPinsChanged(filePath: string): void {
    const store = pinStoreFor(this.app);
    const plasmid = this.snapshot?.plasmid;
    const pins = store.get(filePath);
    if (this.pinsWriting || filePath !== this.currentFile?.path || !plasmid || !this.linearPaneHandle) return;
    if (pins && (pins.length !== plasmid.length || pins.topology !== plasmid.topology)) return;
    // While this pane writes the note it still shows the bases from before the write, so it cannot check the pins
    // against them; the refresh that follows hands the pins over.
    if (this.workbenchWriteInFlightPaths.has(filePath)) return;
    this.pinsDrawnRev = store.rev(filePath);
    void this.linearPaneHandle.setPins(pins);
  }

  private restoreLeafReadingAnchor(state: MolecularWorkbenchLeafState, filePath: string | null | undefined): boolean {
    const bp = state.readingAnchorBp;
    if (typeof filePath !== "string" || typeof bp !== "number" || !Number.isSafeInteger(bp) || bp < 1) return false;
    const offsetPx = normalizeReadingAnchorOffsetPx(state.readingAnchorOffsetPx);
    this.recordLinearViewportPosition(filePath, { bp, offsetPx });
    this.pendingLeafReadingAnchorRestore = true;
    if (!this.currentFile || this.currentFile.path === filePath) {
      this.linearViewportAnchorBp = bp;
      this.pendingLinearViewportRestoreBp = bp;
      this.pendingLinearScrollFilePath = filePath;
      this.pendingLinearViewportOffsetPx = offsetPx;
      this.linearViewportUserScrollIntent = false;
    }
    return true;
  }

  /**
   * Obsidian hides background tabs with display:none, causing sequence rows
   * to re-measure on return so a raw scrollTop can drift to other bases.
   * Hold the reader's line while the rows settle.
   */
  private holdLinearPlaceOnShow(): void {
    const plasmid = this.snapshot?.plasmid ?? null;
    const filePath = this.currentFile?.path ?? null;
    if (!plasmid || this.pendingLinearReveal || !this.linearSequenceIsShowing() || !this.linearLayout) return;
    // A restore that waited for this hidden tab to be measured can run now.
    if (this.pendingLinearViewportRestoreBp !== null) {
      this.restorePendingLinearViewportAnchor(plasmid);
      return;
    }
    const kept = filePath ? this.linearViewportPositionByFile.get(filePath) : undefined;
    // Until a jump settles, its target can differ from the last saved row;
    // replaying that older place would undo the jump.
    if (!kept || kept.bp !== this.linearViewportAnchorBp) return;
    this.pendingLinearScrollFilePath = filePath;
    this.linearViewportAnchorBp = kept.bp;
    this.pendingLinearViewportRestoreBp = kept.bp;
    this.pendingLinearViewportOffsetPx = kept.offsetPx;
    this.linearViewportUserScrollIntent = false;
    this.linearViewportReflowPending = true;
    this.restorePendingLinearViewportAnchor(plasmid);
  }

  /** Obsidian's id for this tab, kept across restarts; "" when there is none. */
  private leafMemoryId(): string {
    const id = (this.leaf as WorkspaceLeaf & { id?: unknown }).id;
    return typeof id === "string" ? id : "";
  }

  private persistedLeafMemory(
    persisted: WorkbenchState,
    leafId: string,
    filePath: string,
  ): WorkbenchLeafMemory | null {
    const own = findWorkbenchLeafMemory(persisted, leafId, filePath);
    if (own) return own;
    // State saved before per-tab memory existed came from the only tab.
    if ((persisted.leafMemory ?? []).length === 0 && persisted.activeFilePath === filePath) {
      return { leafId, filePath, selection: persisted.selection, viewport: persisted.viewport };
    }
    return null;
  }

  /** Restore one file's map and sequence position, or start fresh without one. */
  private restorePersistedLeafViewport(viewport: WorkbenchViewportState | null): void {
    this.pendingLinearViewportOffsetPx = viewport?.linearStartOffsetPx ?? 0;
    this.linearZoom = clamp(viewport?.zoom ?? 1, LINEAR_ZOOM_MIN, LINEAR_ZOOM_MAX);
    this.linearWrapMode = viewport?.linearWrapMode ?? "auto";
    // Auto-fit is derived from the newly mounted pane. Only manual widths
    // restore verbatim; a previous window's resolved Auto-fit value is stale.
    this.linearWrap = this.linearWrapMode === "manual"
      ? viewport!.linearWrapBp
      : DEFAULT_LINEAR_WRAP;
    if (!viewport) {
      this.circularViewport = { ...DEFAULT_VIEWPORT };
      this.circularRotationDeg = 0;
      this.linearMapZoom = LINEAR_MAP_ZOOM_MIN;
      this.linearMapCenterBp = null;
      this.linearViewportAnchorBp = null;
      this.pendingLinearViewportRestoreBp = null;
      this.pendingLinearViewportOffsetPx = 0;
      return;
    }
    this.linearMapZoom = clamp(viewport.linearMapZoom, LINEAR_MAP_ZOOM_MIN, LINEAR_MAP_ZOOM_MAX);
    this.linearMapCenterBp = viewport.linearMapCenterBp;
    this.linearViewportAnchorBp = viewport.linearStartBp;
    this.pendingLinearViewportRestoreBp = viewport.linearStartBp;
    this.circularViewport = {
      // Circular scale restores from its OWN persisted field (not derived from
      // the linear `zoom`, which never saved the circular scale and would
      // reopen maps misframed: the saved pan applied at a linear-derived scale).
      scale: clampInteractiveMapScale(viewport.circularZoom),
      panX: viewport.panX,
      panY: viewport.panY,
    };
    this.circularRotationDeg = normalizeWorkbenchRotationDeg(viewport.circularRotationDeg);
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("molbio-molecular-workbench");
    if (!this.contentEl.hasAttribute("tabindex")) this.contentEl.tabIndex = -1;
    this.contentEl.dataset.workbenchFocusCanvas = "false";
    this.setupFeatureHoverDelegation();
    this.registerDomEvent(this.contentEl, "contextmenu", (ev: MouseEvent) => this.openMapFeatureMenu(ev));
    this.registerDomEvent(this.contentEl, "keydown", (ev: KeyboardEvent) => this.handleWorkbenchKeydown(ev));
    this.scope = createSequenceFindScope(this.app, this.contentEl, () => {
      if (this.activeTab !== "sequence") return null;
      if (this.rightRailOpen && this.workbenchRailLayout === "sheet") {
        const comment = this.currentFile && this.commentDrafts.get(this.currentFile);
        if (this.inlineFeatureEditorState || comment?.text || comment?.saving) return null;
      }
      return this.contentEl.querySelector<HTMLInputElement>(".molbio-seq-search-input");
    }, () => {
      // Only uncover Find once it has the keyboard. Restoring the sheet opener
      // here would take focus straight back out of the search field.
      if (this.rightRailOpen && this.workbenchRailLayout === "sheet") {
        this.setRightRailOpen(false, this.snapshot, { persist: false });
      }
    });
    // GenBank, FASTA and SnapGene files dropped on the Workbench import as
    // new plasmid notes, as they do on the plasmid panel.
    registerSequenceFileDrop(this, this.contentEl, (files) => {
      const plugin = getMolBioPlugin<{ settings?: { useParserWorker?: boolean }; parserClient?: ParserWorkerClient }>(
        (this.app as any).plugins?.plugins,
      );
      const parserClient = plugin?.settings?.useParserWorker ? plugin.parserClient : undefined;
      void importDroppedSequenceFiles(this.app, this.contentEl, files, parserClient);
    });
    this.attachSequenceKeyboardListener();
    this.register(() => this.detachSequenceKeyboardListener());
    const layoutChangeListener = (): void => {
      this.refreshWorkbenchTabStrip();
      this.refreshWorkbenchRightRailTabs();
    };
    document.addEventListener(LAYOUT_PREFS_CHANGED_EVENT, layoutChangeListener);
    this.register(() => document.removeEventListener(LAYOUT_PREFS_CHANGED_EVENT, layoutChangeListener));
    this.watchSwatchKeyTheme();
    this.register(() => {
      this.swatchKeyThemeObserver?.disconnect();
      this.swatchKeyThemeObserver = null;
    });
    this.register(pinStoreFor(this.app).subscribe((path) => this.onPinsChanged(path)));
    this.stateStore = createWorkbenchStateStore(this.app);
    const persisted = this.stateStore.load();
    this.mapPrimersVisible = persisted.mapPrimers ? null : false;

    // Do not call leaf.getViewState() here. WorkspaceLeaf derives that value
    // from this view's getState(), which necessarily contains file:null before
    // hydration. Use an early setState payload when Obsidian supplied one, or
    // the state MolBio's own navigation is delivering (Obsidian runs onOpen
    // before setState); otherwise restore persisted state until the normal
    // post-open setState.
    const leafState = this.pendingInitialLeafState ?? requestedWorkbenchLeafState(this.leaf) ?? {};
    this.pendingInitialLeafState = null;
    this.activeTab = molecularWorkbenchTabFromLeafState(leafState.activeTab) ?? persisted.activeTab;
    this.mapProjection = molecularWorkbenchMapProjectionFromLeafState(leafState) ?? persisted.mapProjection;
    this.splitRatio = clamp(
      persisted.splitRatio,
      WORKBENCH_SPLIT_RATIO_MIN,
      WORKBENCH_SPLIT_RATIO_MAX,
    );
    this.sequenceMapRatio = persisted.sequenceMapRatio;
    // Each Workbench tab keeps its own companion-map choice; the vault value
    // seeds tabs whose saved layout predates it.
    this.sequenceMapCollapsed = typeof leafState.sequenceMapCollapsed === "boolean"
      ? leafState.sequenceMapCollapsed
      : persisted.sequenceMapCollapsed === true;
    this.rightRailWideOpen = typeof leafState.rightRailOpen === "boolean"
      ? leafState.rightRailOpen
      : persisted.rightRail.open;
    this.rightRailCompactOpen = typeof leafState.rightRailCompactOpen === "boolean"
      ? leafState.rightRailCompactOpen
      : persisted.rightRail.compactOpen;
    // Measure once while contentEl is still empty (a cheap layout), so the
    // first render already has the right rail for this width. A hidden leaf
    // measures 0 and keeps "wide" until the root observer reports a size.
    const initialWidthPx = this.contentEl.getBoundingClientRect().width;
    this.workbenchRootWidthPx = initialWidthPx > 0 ? initialWidthPx : 0;
    this.workbenchRailLayout = resolveWorkbenchRailLayout(initialWidthPx) ?? this.workbenchRailLayout;
    this.sangerRailNarrow = initialWidthPx > 0 && initialWidthPx < SANGER_RAIL_AUTO_COLLAPSE_BELOW_PX;
    // The attribute keeps two values: the sheet class (620 px and less) reads "compact".
    this.contentEl.dataset.workbenchRailLayout = this.workbenchRailLayout === "wide" ? "wide" : "compact";
    this.contentEl.dataset.workbenchSurfaceLayout = "single";
    this.rightRailOpen = this.effectiveRightRailOpen();
    this.observeWorkbenchRootWidth();
    this.stopWorkbenchRootMigrationListener = this.contentEl.onWindowMigrated?.(() => {
      this.closeStatusDiagnostics();
      this.observeWorkbenchRootWidth();
      // The theme watch follows the view to the new window's body, and the keys' words take that window's theme.
      this.watchSwatchKeyTheme();
      this.syncFeatureSwatchesWithMap();
      this.attachSequenceKeyboardListener();
    });
    this.rightRailActiveTab = isMolecularWorkbenchRightRailTabId(leafState.rightRailActiveTab)
      ? leafState.rightRailActiveTab
      : persisted.rightRail.activeTab;
    this.rightRailWidthPx = clamp(
      typeof leafState.rightRailWidthPx === "number" ? leafState.rightRailWidthPx : persisted.rightRail.widthPx,
      WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
      WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
    );

    // Selection and position belong to one tab and one file. A restored tab
    // whose state has not arrived yet reopens the file it showed last, not
    // the file another tab saved last.
    const leafId = this.leafMemoryId();
    const stateFilePath = filePathFromLeafState(leafState);
    const filePath = stateFilePath === undefined
      ? latestWorkbenchLeafFilePath(persisted, leafId) ?? persisted.activeFilePath
      : stateFilePath;
    const memory = typeof filePath === "string" ? this.persistedLeafMemory(persisted, leafId, filePath) : null;
    this.restorePersistedLeafViewport(memory?.viewport ?? null);
    this.restoreLeafReadingAnchor(leafState, filePath);
    const persistedSelection = memory?.selection ?? null;
    this.pendingPersistedFeatureId = persistedSelection?.selectedFeatureIds[0] ?? null;
    this.selection = !this.pendingPersistedFeatureId && persistedSelection?.selectedRange && typeof filePath === "string"
      ? createWorkbenchRangeSelection({
        filePath,
        source: persistedSelection.selectedRange.source,
        range: persistedSelection.selectedRange,
      })
      : null;
    // A restored selection is not a new one: a zoomed linear map keeps the restored place.
    this.linearMapRevealedSelection = this.selection;
    const file = typeof filePath === "string"
      ? this.fileFromPath(filePath)
      : null;
    // A deleted persisted file cannot own a viewport forever. Clear its
    // position before the first later file is opened, otherwise the initial
    // null -> new-file refresh has no previous path with which to detect the
    // cross-file transition.
    if (typeof filePath === "string" && !file) {
      this.circularViewport = { ...DEFAULT_VIEWPORT };
      this.circularRotationDeg = 0;
      this.linearMapZoom = LINEAR_MAP_ZOOM_MIN;
      this.linearMapCenterBp = null;
      this.linearViewportAnchorBp = null;
      this.pendingLinearViewportRestoreBp = null;
      this.pendingLinearViewportOffsetPx = 0;
    }

    this.registerEvent(
      this.app.vault.on("modify", (changed) => {
        if (changed instanceof TFile && this.currentFile && changed.path === this.currentFile.path) {
          this.noteModifySerial++;
          this.hideMapFeatureMenu();
          if (!this.isWorkbenchViewShown()) {
            this.pendingHiddenModifyFile = changed;
            return;
          }
          this.pendingHiddenModifyFile = null;
          this.queueSameFileRefresh(changed);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (changed, oldPath) => {
        // Activity may reference another note or a descendant of a renamed folder.
        this.scheduleActivityPathRefresh();
        if (!(changed instanceof TFile)) return;
        if (this.currentFile && (oldPath === this.currentFile.path || changed.path === this.currentFile.path)) {
          const title = this.contentEl.querySelector<HTMLElement>(".molbio-molecular-workbench-title");
          if (title) title.textContent = this.workbenchNoteTitle(changed, this.snapshot?.plasmid);
          this.rebindInlineFeatureEditorToRenamedNote(oldPath, changed);
          this.refreshRailPropertiesName();
          const fileChip = this.contentEl.querySelector<HTMLElement>(".molbio-molecular-workbench-subtitle span");
          if (fileChip) fileChip.textContent = changed.path;
          this.refreshTabTitle();
          void this.refreshFromFile(changed);
        }
      }),
    );
    this.registerEvent(this.app.vault.on("create", (created) => this.refreshTabTitleForSameName(created)));
    this.registerEvent(this.app.vault.on("delete", (deleted) => this.refreshTabTitleForSameName(deleted)));
    this.registerEvent(this.app.vault.on("rename", (renamed, oldPath) => this.refreshTabTitleForSameName(renamed, oldPath)));
    // A Primers note created, edited, renamed or deleted (a Gibson or PCR
    // save) re-reads the map library; the maps redraw when the read lands.
    const primerNoteChanged = (file: TAbstractFile, oldPath = ""): void => {
      const plasmid = this.snapshot?.plasmid;
      const key = this.mapPrimerLibrary?.key ?? "";
      if (![file.path, oldPath].some((path) => path.endsWith(PRIMERS_PATH) || (path && key.includes(`${path}:`)))) return;
      // Obsidian may preserve mtime across an external replacement. The
      // event is authoritative: invalidate both this view and the warm
      // per-app entry, then fence any older same-key read from publishing.
      this.mapPrimerLibraryGeneration++;
      this.mapPrimerLibrary = null;
      this.mapPrimerLibraryLoading = null;
      this.mapPrimerSiteCache = null;
      this.mapPrimerPreviewCache = null;
      mapPrimerLibraryByApp.delete(this.app);
      if (!this.isWorkbenchViewShown()) {
        this.pendingHiddenPrimerRefresh = true;
        return;
      }
      this.pendingHiddenPrimerRefresh = false;
      if (plasmid) this.workbenchPrimerSites(plasmid);
    };
    this.registerEvent(this.app.vault.on("create", primerNoteChanged));
    this.registerEvent(this.app.vault.on("modify", primerNoteChanged));
    this.registerEvent(this.app.vault.on("delete", primerNoteChanged));
    this.registerEvent(this.app.vault.on("rename", primerNoteChanged));
    this.registerEvent(
      this.app.vault.on("delete", (deleted) => {
        this.scheduleActivityPathRefresh();
        if (deleted instanceof TFile && this.currentFile && deleted.path === this.currentFile.path) {
          void this.refreshFromFile(null);
        }
      }),
    );
    // Theme or snippet swaps change glyph metrics without touching zoom or
    // the font-size setting, so the keyed DOM base-pitch memo cannot detect
    // them itself. Drop it here; the next Auto-fit resolution re-measures
    // once against the new CSS instead of reusing a stale pitch.
    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        this.linearDomBasePitch = null;
        if (!this.isWorkbenchViewShown()) {
          this.pendingHiddenCssRefresh = true;
          return;
        }
        this.pendingHiddenCssRefresh = false;
        this.pendingHiddenPaletteRefresh = false;
        this.linearPaneHandle?.refreshCanvasRows();
        this.contentEl.querySelectorAll<SVGSVGElement>("svg.molbio-linear-rmap-svg, svg.molbio-plasmid-svg").forEach(svg => applyInlineMapInk(svg));
      }),
    );
    // A palette change in Settings changes only the ink: repaint the Sequence rows and live map labels in place.
    this.registerEvent(
      (this.app.workspace as Events).on(MOLBIO_PALETTE_CHANGE_EVENT, () => {
        if (!this.isWorkbenchViewShown()) {
          this.pendingHiddenPaletteRefresh = true;
          return;
        }
        this.pendingHiddenPaletteRefresh = false;
        this.linearPaneHandle?.refreshCanvasRows();
        this.contentEl.querySelectorAll<SVGSVGElement>("svg.molbio-linear-rmap-svg, svg.molbio-plasmid-svg").forEach((svg) => applyInlineMapInk(svg));
      }),
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.flushPendingHiddenWorkbenchUpdates();
        if (leaf === this.leaf) this.holdLinearPlaceOnShow();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.flushPendingHiddenWorkbenchUpdates();
      }),
    );
    const digestSelectionListener = (ev: Event): void => {
      const detail = (ev as CustomEvent<DigestSelectedEnzymesChange>).detail;
      if (!detail || !this.currentFile || detail.filePath !== this.currentFile.path) return;
      this.previewDigestRestrictionSelectionOnWorkbench(detail.enzymes, detail.savedEnzymeSetName ?? null);
    };
    document.addEventListener(MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT, digestSelectionListener);
    this.register(() => document.removeEventListener(MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT, digestSelectionListener));

    const digestSavedSetsListener = (ev: Event): void => {
      const detail = (ev as CustomEvent<DigestSavedEnzymeSetsChange>).detail;
      if (!detail || !this.currentFile) return;
      this.handleWorkbenchRestrictionSavedSetsChange(detail.sets);
    };
    document.addEventListener(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, digestSavedSetsListener);
    this.register(() => document.removeEventListener(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, digestSavedSetsListener));

    const selectionHandoffListener = (ev: Event): void => {
      if (this.dispatchingSelectionHandoff || !this.currentFile || !this.snapshot?.plasmid) return;
      const handoff = (ev as CustomEvent<SelectionHandoff>).detail;
      if (!handoff || handoff.filePath !== this.currentFile.path || handoff.originWorkbench) return;
      if (handoff.kind === "clear") {
        this.clearWorkbenchSelection({ syncLinear: true, broadcastHandoff: false });
        return;
      }
      const next = selectionHandoffToWorkbenchSelection(
        handoff,
        this.snapshot.plasmid.features,
        (feature, index) => workbenchFeatureId(feature, index, this.snapshot!.plasmid!.features),
      );
      if (!next) return;
      if (next.kind === "feature") {
        this.applySelectedFeature(next.featureId, {
          source: next.source,
          syncLinear: true,
          broadcastHandoff: false,
        });
      } else {
        this.applySelectedRange(next.range, {
          syncLinear: true,
          broadcastHandoff: false,
        });
      }
    };
    document.addEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, selectionHandoffListener);
    this.register(() => document.removeEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, selectionHandoffListener));

    // The view is fully initialized before the first vault read begins. Mark
    // it open now so a concurrent setState() can supersede that read, and so
    // onClose() cannot be undone by this continuation when the read settles.
    this.hasOpened = true;
    await this.refreshFromFile(file);
  }

  async onClose(): Promise<void> {
    // Invalidate every in-flight cachedRead/relation computation before any
    // teardown. A leaf can close while a source read is suspended; the old
    // generation must not publish a Workbench into a detached view.
    this.refreshGeneration++;
    this.mapPrimerLibraryGeneration++;
    this.mapPrimerLibraryLoading = null;
    this.headerMenu?.hide();
    this.hideMapFeatureMenu();
    this.mapDisplayListenersOff?.();
    this.mapDisplayListenersOff = null;
    this.endDigestPreviewWatch();
    this.activeCloningCleanup?.();
    this.activeCloningCleanup = null;
    this.cloningSchemeState = null;
    this.tabOverflowObserver?.disconnect();
    this.tabOverflowObserver = null;
    if (this.tabOverflowRaf !== 0) window.cancelAnimationFrame(this.tabOverflowRaf);
    this.tabOverflowRaf = 0;
    this.syncTabOverflow = null;
    this.clearFileSwitchPlaceholderTimer();
    if (this.hoverInkRaf !== 0) window.cancelAnimationFrame(this.hoverInkRaf);
    this.hoverInkRaf = 0;
    this.pendingHoverInkKeys.clear();
    this.workbenchSyncedRangeEls.clear();
    this.cachedActivityByPath.clear();
    this.statusRenderedState = null;
    this.cachedHeaderPathVisible = null;
    this.lastStatusTrayHeight = null;
    this.lastSelectionGcCache = null;
    this.tabPanelHostEl = null;
    this.entityTabStripEl = null;
    this.syncMapToggleBtnEl = null;
    this.syncMapContainerWidthPx = 0;
    this.contentEl.removeClass("is-status-diagnostics-open");
    if (this.tabChromeFrame !== 0) window.cancelAnimationFrame(this.tabChromeFrame);
    this.tabChromeFrame = 0;
    this.tabStatusNeedsRefresh = false;
    this.tabRailGeometryNeedsSync = false;
    this.relationsLive?.dispose();
    this.relationsLive = null;
    this.cancelTabRevealFrame();
    this.cancelSyncMapExpandSyncFrame();
    this.mapSelectionPaintGeneration++;
    this.stopSequenceKeyboardCapture();
    this.detachSequenceKeyboardListener();
    this.cancelSequenceFollowup();
    this.commentFocusObserver?.disconnect();
    this.commentFocusObserver = null;
    this.pendingCommentFocus = null;
    this.pendingDescriptionDraft = null;
    // Focus canvas borrows global Obsidian layout state. Always pay that state
    // back before the view disappears, including plugin reloads and leaf close.
    this.setFocusCanvasMode(false, { persist: false, updateDom: false });
    this.resetInlineFeatureEditor();
    this.hasOpened = false;
    this.pendingInitialLeafState = null;
    this.directFeatureMutationSession++;
    this.directFeatureMutationQueues.clear();
    this.pendingLinearReveal = null;
    const closingPlasmid = this.snapshot?.plasmid ?? null;
    if (closingPlasmid) {
      const position = this.linearViewportPositionToKeep(closingPlasmid);
      if (position) {
        this.linearViewportAnchorBp = position.bp;
        if (this.currentFile) this.recordLinearViewportPosition(this.currentFile.path, position);
      }
    }
    if (this.workbenchStatePersistTimer !== 0) {
      window.clearTimeout(this.workbenchStatePersistTimer);
      this.workbenchStatePersistTimer = 0;
    }
    if (this.sameFileRefreshTimer !== 0) {
      window.clearTimeout(this.sameFileRefreshTimer);
      this.sameFileRefreshTimer = 0;
    }
    this.cancelPendingMapGestures();
    this.cancelConcurrentCanvasScrollRestore();
    this.cancelPendingFirstPaint();
    this.restrictionRefreshGeneration++;
    this.pendingFirstPaintPlasmid = null;
    this.persistWorkbenchState();
    this.linearViewportPositionByFile.clear();
    this.lastHoveredFeatureKey = null;
    this.pendingHiddenModifyFile = null;
    this.pendingHiddenPrimerRefresh = false;
    this.pendingHiddenCssRefresh = false;
    this.pendingHiddenPaletteRefresh = false;
    this.linearViewportAnchorBp = null;
    this.pendingLinearViewportRestoreBp = null;
    this.pendingLeafReadingAnchorRestore = false;
    this.linearViewportUserScrollIntent = false;
    this.pendingSequenceDomState = null;
    this.pendingConcurrentCanvasScrollState = null;
    this.pendingWorkbenchMapFocus = null;
    // View teardown is the only lifecycle point that invalidates the DOM
    // base-pitch memo: remounts keep it (keyed on zoom + font-size key),
    // zoom changes null it in updateLinearZoom, and theme/snippet swaps null
    // it via the workspace css-change listener.
    this.linearDomBasePitch = null;
    this.canvasPitchProbe = null;
    this.disposeLinearSequence();
    if (this.sequenceCanvasWarmup !== null) {
      if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(this.sequenceCanvasWarmup);
      else window.clearTimeout(this.sequenceCanvasWarmup);
      this.sequenceCanvasWarmup = null;
    }
    this.sequenceCanvasPool.length = 0;
    this.disposeLinearSchematics();
    this.disposeCircularMaps();
    this.disposeSangerMsa();
    this.disconnectWorkspaceSplitResizeObservers();
    this.stopWorkbenchRootMigrationListener?.();
    this.stopWorkbenchRootMigrationListener = undefined;
    this.workbenchRootResizeObserver?.disconnect();
    this.workbenchRootResizeObserver = null;
    this.disconnectStatusStripObserver();
    // A status read that settles after the view closed must not rebuild the bar (and its press listener).
    this.statusStripEl = null;
    this.resetWorkbenchTabMounts();
    this.tabController = null;
    this.railTabController = null;
    this.stateStore = null;
    this.contentEl.empty();
  }

  /**
   * Vault writes often emit a short burst of modify/metadata notifications.
   * One coalesced refresh prevents repeated full Workbench remounts while still
   * keeping direct user edits visually near-instant.
   */
  private queueSameFileRefresh(file: TFile): void {
    if (this.sameFileRefreshTimer !== 0) {
      window.clearTimeout(this.sameFileRefreshTimer);
    }
    this.sameFileRefreshTimer = window.setTimeout(() => {
      this.sameFileRefreshTimer = 0;
      if (this.currentFile?.path !== file.path) return;
      if (this.workbenchWriteInFlightPaths.has(file.path)) {
        this.deferredWorkbenchModifyPaths.add(file.path);
        return;
      }
      void this.refreshSameFileAfterModify(file);
    }, 48);
  }

  private async refreshSameFileAfterModify(file: TFile): Promise<void> {
    const modifySerial = this.noteModifySerial;
    if (this.currentFile?.path !== file.path) return;
    const ownWrite = this.selfWrittenNoteRevision;
    if (ownWrite?.filePath === file.path) {
      try {
        const source = await this.app.vault.read(file);
        if (this.currentFile?.path !== file.path) return;
        // A committed write is not proof that its source has been rendered.
        // Undo/redo and sequence edits record the write before refreshing.
        if (
          computeVaultRevision(source) === ownWrite.revision
          && this.snapshot?.file?.path === file.path
          && this.snapshot.revision === ownWrite.revision
        ) {
          if (modifySerial === this.noteModifySerial) this.renderedModifySerial = modifySerial;
          return;
        }
        if (this.selfWrittenNoteRevision === ownWrite) this.selfWrittenNoteRevision = null;
      } catch {
        // Keep the normal refresh as the recovery path if the authoritative
        // read fails while Obsidian is processing a file notification.
      }
    }
    if (this.currentFile?.path === file.path) await this.refreshFromFile(file);
  }

  private beginWorkbenchWrite(filePath: string): void {
    this.workbenchWriteInFlightPaths.add(filePath);
  }

  private noteWorkbenchWriteRevision(filePath: string, source: string): void {
    this.selfWrittenNoteRevision = {
      filePath,
      revision: computeVaultRevision(source),
    };
  }

  private isCurrentWorkbenchFile(file: TFile | null): boolean {
    return this.hasOpened && !!file && this.currentFile?.path === file.path;
  }

  private async finishWorkbenchWrite(file: TFile, writePath: string, preserveRedoFocus = false): Promise<void> {
    const filePath = file.path;
    this.workbenchWriteInFlightPaths.delete(writePath);
    if (!this.deferredWorkbenchModifyPaths.delete(writePath)) return;
    if (!this.isCurrentWorkbenchFile(file)) return;

    const modifySerial = this.noteModifySerial;
    try {
      const source = await this.app.vault.read(file);
      if (!this.isCurrentWorkbenchFile(file)) return;
      const revision = computeVaultRevision(source);
      if (this.snapshot?.file?.path === filePath && this.snapshot.revision === revision) {
        if (modifySerial === this.noteModifySerial) this.renderedModifySerial = modifySerial;
        return;
      }
      if (this.selfWrittenNoteRevision?.filePath === filePath) this.selfWrittenNoteRevision = null;
    } catch {
      // Fall through to refreshFromFile, which reports an in-view read error.
    }
    if (this.isCurrentWorkbenchFile(file)) await this.refreshFromFile(file, preserveRedoFocus);
  }

  private viewDocument(): Document {
    return this.contentEl?.ownerDocument ?? this.containerEl?.ownerDocument ?? document;
  }

  private attachSequenceKeyboardListener(): void {
    const doc = this.viewDocument();
    if (this.sequenceKeyboardListenerDoc === doc) return;
    this.detachSequenceKeyboardListener();
    doc.addEventListener("keydown", this.captureSequenceKeyboardInput, true);
    doc.addEventListener("pointerdown", this.endSequenceTypingRun, true);
    this.sequenceKeyboardListenerDoc = doc;
  }

  private detachSequenceKeyboardListener(): void {
    const doc = this.sequenceKeyboardListenerDoc;
    if (!doc) return;
    doc.removeEventListener("keydown", this.captureSequenceKeyboardInput, true);
    doc.removeEventListener("pointerdown", this.endSequenceTypingRun, true);
    this.endSequenceTypingRun();
    this.sequenceKeyboardListenerDoc = null;
  }

  private ensureSequenceKeyboardCapture(filePath: string): boolean {
    const root = this.contentEl.querySelector<HTMLElement>(".molbio-seq-root");
    const doc = root?.ownerDocument ?? this.viewDocument();
    if (!root || !root.contains(doc.activeElement)) return false;

    this.sequenceKeyboardCaptureActive = true;
    this.sequenceKeyboardCaptureFilePath = filePath;
    this.sequenceKeyboardFocusRoot = root;
    if (this.sequenceKeyboardCaptureTimer !== 0) {
      window.clearTimeout(this.sequenceKeyboardCaptureTimer);
      this.sequenceKeyboardCaptureTimer = 0;
    }
    const Observer = this.contentEl.ownerDocument.defaultView?.MutationObserver;
    if (Observer && !this.sequenceKeyboardFocusObserver) {
      this.sequenceKeyboardFocusObserver = new Observer(() => {
        if (
          !this.sequenceKeyboardCaptureActive
          || !this.sequenceEditWriteInFlight
          || this.currentFile?.path !== this.sequenceKeyboardCaptureFilePath
        ) return;
        const nextRoot = this.contentEl.querySelector<HTMLElement>(".molbio-seq-root");
        const previousRoot = this.sequenceKeyboardFocusRoot;
        if (!nextRoot?.isConnected || nextRoot === previousRoot) return;
        const activeDoc = nextRoot.ownerDocument;
        const active = activeDoc.activeElement;
        const lostSequenceFocus = active === activeDoc.body
          || active === previousRoot
          || Boolean(previousRoot?.contains(active));
        this.sequenceKeyboardFocusRoot = nextRoot;
        if (lostSequenceFocus) nextRoot.focus({ preventScroll: true });
      });
      this.sequenceKeyboardFocusObserver.observe(this.contentEl, { childList: true, subtree: true });
    }
    return true;
  }

  private beginSequenceKeyboardCapture(filePath: string): boolean {
    if (!this.ensureSequenceKeyboardCapture(filePath)) return false;
    this.sequenceEditWriteInFlight = true;
    return true;
  }

  private isWorkbenchViewShown(): boolean {
    const container = this.containerEl as (HTMLElement & { isShown?: () => boolean }) | undefined;
    if (typeof container?.isShown === "function") return container.isShown();
    const content = this.contentEl as (HTMLElement & { isShown?: () => boolean }) | undefined;
    if (typeof content?.isShown === "function") return content.isShown();
    return true;
  }

  override onResize(): void {
    super.onResize?.();
    if (this.hasOpened) this.attachSequenceKeyboardListener();
    this.flushPendingHiddenWorkbenchUpdates();
  }

  private flushPendingHiddenWorkbenchUpdates(): void {
    if (!this.hasOpened || !this.isWorkbenchViewShown()) return;
    const pendingFile = this.pendingHiddenModifyFile;
    const pendingPrimers = this.pendingHiddenPrimerRefresh;
    const pendingCss = this.pendingHiddenCssRefresh;
    const pendingPalette = this.pendingHiddenPaletteRefresh;
    this.pendingHiddenModifyFile = null;
    this.pendingHiddenPrimerRefresh = false;
    this.pendingHiddenCssRefresh = false;
    this.pendingHiddenPaletteRefresh = false;
    if (pendingFile && this.currentFile && pendingFile.path === this.currentFile.path) {
      this.queueSameFileRefresh(pendingFile);
    }
    if (pendingPrimers && this.snapshot?.plasmid) {
      this.workbenchPrimerSites(this.snapshot.plasmid);
    }
    if (pendingCss || pendingPalette) {
      this.linearPaneHandle?.refreshCanvasRows();
      this.contentEl.querySelectorAll<SVGSVGElement>("svg.molbio-linear-rmap-svg, svg.molbio-plasmid-svg").forEach((svg) => applyInlineMapInk(svg));
    }
    for (const entry of this.circularMapHandles) {
      if (entry.owner.isConnected) entry.handle.flushPendingInkRefresh?.();
    }
  }

  private recordLinearViewportPosition(filePath: string, position: { bp: number; offsetPx: number }): void {
    this.linearViewportPositionByFile.delete(filePath);
    this.linearViewportPositionByFile.set(filePath, position);
    while (this.linearViewportPositionByFile.size > MolecularWorkbenchView.LINEAR_VIEWPORT_POSITION_CACHE_MAX) {
      const oldest = this.linearViewportPositionByFile.keys().next().value;
      if (oldest === undefined) break;
      this.linearViewportPositionByFile.delete(oldest);
    }
  }

  private readonly captureSequenceKeyboardInput = (event: KeyboardEvent): void => {
    const existingSession = this.sequenceKeyboardCaptureActive;
    const targetNode = event.target as Node | null;
    if (!existingSession && (!targetNode || !this.contentEl.contains(targetNode))) {
      return;
    }
    const isTyping = /^[ACGTNRYSWKMBDHV]$/i.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey;
    if (!isTyping && event.key !== "Shift") this.endSequenceTypingRun();
    const file = this.currentFile;
    const filePath = this.sequenceKeyboardCaptureFilePath ?? file?.path ?? null;
    if (
      !filePath
      || file?.path !== filePath
      || event.metaKey
      || event.ctrlKey
      || event.altKey
    ) return;
    const key = /^[ACGTNRYSWKMBDHV]$/i.test(event.key)
      ? event.key.toUpperCase()
      : event.key === "Backspace" || event.key === "Delete"
        ? event.key
        : null;
    if (!key) return;

    const doc = this.viewDocument();
    const root = this.contentEl.querySelector<HTMLElement>(".molbio-seq-root");
    const isElement = (node: EventTarget | null): node is HTMLElement =>
      Boolean(node && typeof (node as Element).closest === "function");
    const target = isElement(event.target) ? event.target : null;
    const activeEl = doc.activeElement;
    const active = isElement(activeEl) ? activeEl : null;
    const editableSelector = "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']";
    if (target?.closest(editableSelector) || active?.closest(editableSelector)) return;
    const targetInSequence = Boolean(root && target && root.contains(target));
    const focusInSequence = Boolean(root && root.contains(activeEl));
    if (!targetInSequence && !focusInSequence && activeEl !== doc.body) return;
    const range = this.activeRangeSelection();
    // A base typed on the sequence surface replaces a selected range; the run continues at the caret.
    const editable = range?.kind === "cursor"
      || (isTyping && range?.kind === "range" && target === root);
    if (!existingSession) {
      if ((!targetInSequence && !focusInSequence) || !editable) return;
      if (!this.ensureSequenceKeyboardCapture(filePath)) return;
    } else if (
      this.sequenceKeyboardCaptureFilePath !== filePath
      || (!this.sequenceEditWriteInFlight && !this.sequenceKeyboardHistoryInFlight && !editable)
    ) {
      return;
    }

    const snapshot = this.snapshot;
    if (
      !this.sequenceEditWriteInFlight
      && key === "Backspace"
      && range?.kind === "cursor"
      && range.startBp === 1
      && snapshot?.plasmid?.topology === "linear"
    ) return;

    event.preventDefault();
    event.stopPropagation();
    let typingRun: object | undefined;
    if (isTyping) {
      const now = Date.now();
      if (!this.sequenceTypingRun || now - this.sequenceTypingRun.lastKeyAt > 750) {
        this.sequenceTypingRun = { token: {}, lastKeyAt: now };
      }
      this.sequenceTypingRun.lastKeyAt = now;
      typingRun = this.sequenceTypingRun.token;
    }
    this.queuedSequenceKeyboardKeys.push({
      kind: "edit",
      reservation: reserveUndoOrder(file),
      key,
      typingRun,
      generation: this.sequenceSelectionGeneration,
      range,
    });
    if (!this.sequenceEditWriteInFlight) {
      void this.restoreSequenceKeyboardInput(filePath);
    }
  };

  /** Clear the ordered keyboard/history queue without leaving callers awaiting
   * an Undo/Redo marker forever. Returns the number of buffered edit keys. */
  private clearQueuedSequenceKeyboardActions(): number {
    const queued = this.queuedSequenceKeyboardKeys.splice(0);
    let editCount = 0;
    for (const item of queued) {
      item.reservation.release();
      if (item.kind === "edit") editCount++;
      else item.complete();
    }
    return editCount;
  }

  private async restoreSequenceKeyboardInput(filePath: string): Promise<void> {
    if (!this.sequenceKeyboardCaptureActive) return;
    if (this.currentFile?.path !== filePath || this.sequenceKeyboardCaptureFilePath !== filePath) {
      this.stopSequenceKeyboardCapture();
      return;
    }
    if (this.sequenceEditWriteInFlight || this.sequenceKeyboardDrainActive) return;

    this.sequenceKeyboardDrainActive = true;
    try {
      while (
        this.sequenceKeyboardCaptureActive
        && !this.sequenceEditWriteInFlight
        && this.queuedSequenceKeyboardKeys.length > 0
      ) {
        const root = this.contentEl.querySelector<HTMLElement>(".molbio-seq-root");
        const snapshot = this.snapshot;
        const queued = this.queuedSequenceKeyboardKeys[0];
        if (queued.kind === "history") {
          this.queuedSequenceKeyboardKeys.shift();
          const file = this.currentFile;
          if (!file || file.path !== queued.filePath) {
            queued.reservation.release();
            queued.complete();
            continue;
          }
          // Replay is an explicit ordering boundary. Keys already ahead of the
          // marker use their captured continuation; keys after it start at the
          // caret restored by Undo/Redo, even if they were pressed while the
          // preceding write was still pending.
          this.sequenceKeyboardContinuation = null;
          this.sequenceKeyboardNeedsLiveRange = true;
          this.sequenceKeyboardHistoryInFlight = true;
          try {
            const stack = this.getFeatureUndoStack();
            await queued.reservation.ready;
            await (queued.action === "undo"
              ? this.replayUndo(file, stack)
              : this.replayRedo(file, stack, queued.toolbarRedoEntry));
          } catch (err) {
            notify.error(queued.action === "undo" ? "Undo" : "Redo", err);
          } finally {
            this.sequenceKeyboardHistoryInFlight = false;
            queued.reservation.release();
            queued.complete();
          }
          continue;
        }
        const continuation = this.sequenceKeyboardContinuation;
        const useLiveRange = this.sequenceKeyboardNeedsLiveRange;
        const range = useLiveRange
          ? this.activeRangeSelection()
          : continuation?.generation === queued.generation
            ? continuation.range
            : queued.range;
        const selectionGeneration = useLiveRange ? this.sequenceSelectionGeneration : queued.generation;
        const isBase = /^[ACGTNRYSWKMBDHV]$/.test(queued.key);
        if (!(range?.kind === "cursor" || (isBase && range?.kind === "range"))) {
          this.queuedSequenceKeyboardKeys.shift();
          queued.reservation.release();
          if (useLiveRange) this.sequenceKeyboardNeedsLiveRange = false;
          notify.warn("A buffered sequence key was not applied because its caret is no longer available.");
          continue;
        }
        if (
          !root?.isConnected
          || this.currentFile?.path !== filePath
          || snapshot?.file?.path !== filePath
          || !snapshot.plasmid?.sequence
        ) return;

        this.queuedSequenceKeyboardKeys.shift();
        const { key, typingRun } = queued;
        if (useLiveRange) this.sequenceKeyboardNeedsLiveRange = false;
        const position = range.startBp;
        let request: SequenceEditRequest | null = null;
        if (isBase && range.kind === "range") {
          request = typedReplaceRequest(snapshot.plasmid, position, range.endBp, key);
        } else if (isBase) {
          const afterEnd = position > snapshot.plasmid.length;
          request = {
            intent: afterEnd ? "insert-after" : "insert-before",
            absStart: afterEnd ? position - 1 : position,
            absEnd: afterEnd ? position - 1 : position,
            replacement: key,
            cursorEdit: true,
            cursorAfter: position + 1,
          };
        } else if (
          key === "Backspace"
          && (position > 1 || snapshot.plasmid.topology === "circular")
        ) {
          const deletePosition = position === 1 ? snapshot.plasmid.length : position - 1;
          request = {
            intent: "delete",
            absStart: deletePosition,
            absEnd: deletePosition,
            cursorEdit: true,
            ...(position === 1 ? { cursorAfter: 1 } : {}),
          };
        } else if (key === "Delete" && position <= snapshot.plasmid.length) {
          request = {
            intent: "delete",
            absStart: position,
            absEnd: position,
            cursorEdit: true,
          };
        }
        try {
          if (!request) continue;
          await this.handleWorkbenchSequenceEdit(snapshot, request, typingRun, selectionGeneration, queued.reservation);
        } catch (err) {
          const discardedEdits = this.clearQueuedSequenceKeyboardActions();
          this.sequenceKeyboardNeedsLiveRange = false;
          notify.error("Sequence edit", err);
          if (discardedEdits > 0) {
            notify.warn(`${discardedEdits} buffered sequence ${discardedEdits === 1 ? "key was" : "keys were"} not applied because the preceding edit failed.`);
          }
          return;
        } finally {
          queued.reservation.release();
        }
      }
    } finally {
      this.sequenceKeyboardDrainActive = false;
      this.scheduleSequenceKeyboardCaptureStop();
    }
  }

  private scheduleSequenceKeyboardCaptureStop(): void {
    if (!this.sequenceKeyboardCaptureActive) return;
    if (this.sequenceKeyboardCaptureTimer !== 0) window.clearTimeout(this.sequenceKeyboardCaptureTimer);
    this.sequenceKeyboardCaptureTimer = window.setTimeout(() => {
      this.sequenceKeyboardCaptureTimer = 0;
      if (!this.sequenceEditWriteInFlight && this.queuedSequenceKeyboardKeys.length > 0) {
        void this.restoreSequenceKeyboardInput(this.sequenceKeyboardCaptureFilePath ?? "");
      }
      if (
        this.sequenceEditWriteInFlight
        || this.sequenceKeyboardDrainActive
        || this.queuedSequenceKeyboardKeys.length > 0
      ) {
        this.scheduleSequenceKeyboardCaptureStop();
        return;
      }
      this.stopSequenceKeyboardCapture();
    }, 350);
  }

  private stopSequenceKeyboardCapture(): void {
    this.sequenceKeyboardContinuation = null;
    this.sequenceKeyboardNeedsLiveRange = false;
    this.sequenceKeyboardHistoryInFlight = false;
    this.sequenceKeyboardCaptureActive = false;
    this.sequenceEditWriteInFlight = false;
    this.sequenceKeyboardCaptureFilePath = null;
    this.sequenceKeyboardFocusRoot = null;
    this.clearQueuedSequenceKeyboardActions();
    if (this.sequenceKeyboardCaptureTimer !== 0) {
      window.clearTimeout(this.sequenceKeyboardCaptureTimer);
      this.sequenceKeyboardCaptureTimer = 0;
    }
    this.sequenceKeyboardFocusObserver?.disconnect();
    this.sequenceKeyboardFocusObserver = null;
  }

  private clearFileSwitchPlaceholderTimer(): void {
    if (this.fileSwitchPlaceholderTimer !== 0) {
      const win = this.contentEl.ownerDocument.defaultView ?? window;
      win.clearTimeout(this.fileSwitchPlaceholderTimer);
      this.fileSwitchPlaceholderTimer = 0;
    }
    if (this.contentEl.inert) this.contentEl.inert = false;
  }

  public async refreshFromFile(
    file: TFile | null | undefined,
    preserveRedoFocus = false,
    knownSource?: { filePath: string; source: string },
  ): Promise<void> {
    this.clearFileSwitchPlaceholderTimer();
    const modifySerial = this.noteModifySerial;
    this.hideMapFeatureMenu();
    const carrySequenceFollowup = this.sequenceFollowupPending && file?.path === this.currentFile?.path;
    this.cancelSequenceFollowup();
    this.cancelTabRevealFrame();
    this.cancelSyncMapExpandSyncFrame();
    if (this.sameFileRefreshTimer !== 0) {
      window.clearTimeout(this.sameFileRefreshTimer);
      this.sameFileRefreshTimer = 0;
    }
    this.refreshPreviousSnapshot = this.snapshot;
    // The overflow owner lives above the individual inspector panels. Capture
    // it before a same-file source refresh replaces the Workbench DOM.
    this.captureRightRailScrollPositions();
    const target = file ?? null;
    const previousFilePath = this.currentFile?.path ?? null;
    const nextFilePath = target?.path ?? null;
    if (previousFilePath && this.snapshot?.plasmid) {
      const position = this.linearViewportPositionToKeep(this.snapshot.plasmid);
      if (position) this.recordLinearViewportPosition(previousFilePath, position);
    }
    if (previousFilePath !== nextFilePath) {
      this.pendingHiddenModifyFile = null;
    }
    const sameFileRefresh = previousFilePath !== null && previousFilePath === nextFilePath;
    this.commentFocusObserver?.disconnect();
    this.commentFocusObserver = null;
    const viewDoc = this.viewDocument();
    const focusedComment = sameFileRefresh
      ? this.contentEl.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input")
      : null;
    this.pendingCommentFocus = focusedComment && viewDoc.activeElement === focusedComment && target
      ? {
        file: target,
        start: focusedComment.selectionStart,
        end: focusedComment.selectionEnd,
        direction: focusedComment.selectionDirection,
        scrollTop: focusedComment.scrollTop,
      }
      : null;
    if (sameFileRefresh) {
      // Same-file refresh contract: retain the visible biological anchor and
      // map control focus, but never blindly replay stale pixels after a CSS
      // breakpoint/reflow changes the stacked Sequence/Map geometry.
      const plasmid = this.snapshot?.plasmid ?? null;
      if (plasmid) {
        const position = this.linearViewportPositionToKeep(plasmid)
          ?? (previousFilePath ? this.linearViewportPositionByFile.get(previousFilePath) : null);
        if (position) {
          this.linearViewportAnchorBp = position.bp;
          this.pendingLinearViewportRestoreBp = position.bp;
          this.pendingLinearViewportOffsetPx = position.offsetPx;
          this.linearViewportUserScrollIntent = false;
        } else {
          this.pendingLinearViewportRestoreBp = null;
        }
      } else {
        this.pendingLinearViewportRestoreBp = null;
      }
      this.pendingWorkbenchMapFocus = this.captureWorkbenchMapFocus();
      const searchInput = this.contentEl.querySelector<HTMLInputElement>(".molbio-seq-search-input");
      const regexButton = this.contentEl.querySelector<HTMLButtonElement>(".molbio-seq-regex-btn");
      if (searchInput) {
        this.pendingSequenceDomState = {
          searchQuery: searchInput.value,
          regexMode: regexButton?.getAttribute("aria-pressed") === "true",
          hadFocus: viewDoc.activeElement === searchInput,
        };
      }
      const concurrentCanvas = this.contentEl.querySelector<HTMLElement>(
        '[data-workbench-concurrent-canvas="sequence-map"]',
      );
      if (concurrentCanvas) {
        this.pendingConcurrentCanvasScrollState = {
          scrollTop: Math.max(0, concurrentCanvas.scrollTop),
          layoutKey: this.concurrentCanvasLayoutKey(concurrentCanvas),
        };
      } else {
        this.pendingConcurrentCanvasScrollState = null;
      }
    } else {
      this.pendingSequenceDomState = null;
      this.pendingConcurrentCanvasScrollState = null;
      this.pendingWorkbenchMapFocus = null;
    }
    const generation = ++this.refreshGeneration;
    if (previousFilePath !== nextFilePath) this.resetInlineFeatureEditor();
    if (previousFilePath !== nextFilePath) this.pendingDescriptionDraft = null;
    this.currentFile = target;
    if (previousFilePath !== nextFilePath) {
      this.cloningSchemeState = null;
      this.activeCloningCleanup?.();
      this.activeCloningCleanup = null;
      this.headerMenu?.hide();
      this.closeStatusDiagnostics();
      this.cancelPendingFirstPaint();
      this.pendingFirstPaintPlasmid = null;
      this.pendingLinearScrollFilePath = nextFilePath;
      // A cachedRead can be suspended. Release the old note's hidden workspace
      // now, so its observers and 160 ms map timers cannot run during the read.
      this.cancelPendingMapGestures();
      for (const tab of ["sequence", "map"] as const) {
        if (this.mountedTabSourceGenerations.has(tab)) this.unmountWorkbenchTabPanel(tab);
      }
      // Show the loading placeholder only if a cold read takes longer than two frames,
      // avoiding an unnecessary DOM clear flash on fast cached note switches. Keep
      // outgoing controls inert while the read is pending so clicks cannot target
      // the previous note under the updated currentFile path.
      if (target && target.extension === "md") {
        this.contentEl.inert = true;
        const win = this.contentEl.ownerDocument.defaultView ?? window;
        this.fileSwitchPlaceholderTimer = win.setTimeout(() => {
          this.fileSwitchPlaceholderTimer = 0;
          if (generation !== this.refreshGeneration || !this.contentEl.isConnected) return;
          this.contentEl.empty();
          this.contentEl.createDiv({
            cls: "molbio-molecular-workbench-opening",
            text: nextFilePath ? `Opening ${nextFilePath}…` : "Opening Molecular workbench…",
          });
        }, 32);
      }
    }
    if (previousFilePath !== nextFilePath) {
      announceMolecularWorkbenchFile(nextFilePath, this.leaf);
      this.rightRailScrollTopByTab.clear();
      this.hiddenFeatureIds.clear();
      this.directFeatureMutationSession++;
      this.directFeatureMutationQueues.clear();
      if (previousFilePath !== null) {
        this.circularViewport = { ...DEFAULT_VIEWPORT };
        this.circularRotationDeg = 0;
        this.linearMapZoom = LINEAR_MAP_ZOOM_MIN;
        this.linearMapCenterBp = null;
        this.linearViewportAnchorBp = null;
        this.pendingLinearViewportRestoreBp = null;
        this.pendingLinearViewportOffsetPx = 0;
      }
      const position = nextFilePath ? this.linearViewportPositionByFile.get(nextFilePath) : null;
      if (position) {
        this.linearViewportAnchorBp = position.bp;
        this.pendingLinearViewportRestoreBp = position.bp;
        this.pendingLinearViewportOffsetPx = position.offsetPx;
      }
      this.useTransientRestrictionSet = false;
      this.transientRestrictionEnzymeNames = [];
      this.activeWorkbenchRestrictionSetName = null;
      this.lastDigestEnzymeNames = [];
      this.endDigestPreviewWatch();
      // The previous file's dialog must never restore an overlay on this file.
      this.digestPreviewRestore = null;
      this.restrictionCutListExpanded = false;
      this.allEnzymeUniqueCuttersShown = false;
      this.linearRendererSelectionApplied = false;
    }
    if (!target || (this.selection && this.selection.filePath !== target.path)) {
      this.selection = null;
      this.pendingPersistedFeatureId = null;
      this.pendingLinearReveal = null;
    }
    this.persistWorkbenchState();

    if (!target) {
      this.snapshot = {
        file: null,
        source: "",
        revision: null,
        plasmid: null,
        parseErrors: [],
        hasSangerMsa: false,
        plasmidBlockText: null,
      };
      this.renderEmptyState("no-file");
      return;
    }

    if (target.extension !== "md") {
      this.snapshot = {
        file: target,
        source: "",
        revision: null,
        plasmid: null,
        parseErrors: [],
        hasSangerMsa: false,
        plasmidBlockText: null,
      };
      this.renderEmptyState("not-markdown");
      return;
    }

    let source = "";
    try {
      // Same-file refreshes also follow our own writes (feature/sequence edits and
      // undo/redo). cachedRead can still return the pre-write block here;
      // that would retain stale rows and a stale CAS revision indefinitely
      // when the modify notification is coalesced with this refresh.
      source = knownSource && knownSource.filePath === target.path
        ? knownSource.source
        : sameFileRefresh
          ? await this.app.vault.read(target)
          : await this.app.vault.cachedRead(target);
    } catch (err) {
      if (generation !== this.refreshGeneration) return;
      this.clearFileSwitchPlaceholderTimer();
      this.hideMapFeatureMenu();
      this.renderedModifySerial = modifySerial;
      this.snapshot = {
        file: target,
        source: "",
        revision: null,
        plasmid: null,
        parseErrors: [err instanceof Error ? err.message : String(err)],
        hasSangerMsa: false,
        plasmidBlockText: null,
      };
      this.renderEmptyState("read-error");
      return;
    }
    if (generation !== this.refreshGeneration) return;
    this.clearFileSwitchPlaceholderTimer();
    this.hideMapFeatureMenu();
    this.renderedModifySerial = modifySerial;

    const hasSangerMsa = noteSupportsWorkbenchMsa(this.app, target, source);
    const block = extractFirstPlasmidBlock(source);
    if (!block) {
      this.snapshot = {
        file: target,
        source,
        revision: computeVaultRevision(source),
        plasmid: null,
        parseErrors: [],
        hasSangerMsa,
        plasmidBlockText: null,
      };
      if (hasSangerMsa) {
        await this.renderWorkbench(this.snapshot);
        return;
      }
      this.renderEmptyState("no-plasmid-block");
      return;
    }

    // Perf gate: a same-file refresh whose plasmid block text is byte-identical
    // to the block the currently-held snapshot was parsed from did not touch
    // the plasmid — the frontmatter write `logActivity` performs right after
    // every edit commit (and duplicate modify/changed events for one save)
    // are the common trigger. Reuse the already-parsed Plasmid instead of
    // re-running the YAML parse + feature normalisation and re-priming the
    // restriction-site cache (whose cache key itself costs an O(length) scan
    // over the sequence to compute). `parsePlasmidBlock` never mutates its
    // result in place and nothing downstream in this view mutates
    // `snapshot.plasmid` either (tab switches already reuse `this.snapshot`
    // across renders without reparsing), so holding onto the object for one
    // more refresh is safe. When the block is reusable AND the skip conditions
    // below hold, `renderWorkbench` is skipped as well (see the identical-block
    // skip after the parse) and only note-derived surfaces refresh in place —
    // otherwise it still runs unconditionally so every ancillary panel
    // (activity/provenance, notebook links, frontmatter-driven chips,
    // sanger-msa tab availability) refreshes normally.
    const previousSnapshot = this.snapshot;
    const reusablePlasmid = sameFileRefresh
      && previousSnapshot !== null
      && previousSnapshot.plasmid !== null
      && previousSnapshot.plasmidBlockText === block
      ? previousSnapshot.plasmid
      : null;

    let plasmid: Plasmid;
    if (reusablePlasmid) {
      plasmid = reusablePlasmid;
    } else {
      // Shared with the inline `plasmid` code-block processor and
      // PlasmidView's open-path parse of the same note (see parse-memo.ts) so
      // opening a note doesn't parse the same YAML block up to three times.
      const parsed = parsePlasmidBlockShared(block);
      if (!parsed.ok) {
        this.snapshot = {
          file: target,
          source,
          revision: computeVaultRevision(source),
          plasmid: null,
          parseErrors: parsed.errors.map((error) =>
            error.line != null ? `line ${error.line}: ${error.message}` : error.message,
          ),
          hasSangerMsa,
          plasmidBlockText: block,
        };
        if (hasSangerMsa) {
          await this.renderWorkbench(this.snapshot);
          return;
        }
        this.renderEmptyState("parse-error");
        return;
      }
      plasmid = parsed.plasmid;

      // The first Sequence layout uses an empty cut-site lane. Start the scan
      // after that frame and publish its result to the mounted surfaces.
      this.pendingFirstPaintPlasmid = plasmid.sequence && isSequenceMapWorkbenchTab(this.activeTab) ? plasmid : null;
    }

    // Identical-block skip: the plasmid above is the previous snapshot's object
    // by reference, so every plasmid-derived surface (sequence pane, circular
    // map, rulers, minimap, selection, header chips) is already correct and a
    // full `renderWorkbench` would only destroy scroll position, focus, and
    // inline-editor state. The skip additionally requires unchanged MSA
    // presence (`noteSupportsWorkbenchMsa` also reads vault-wide verification
    // links, so it can flip while the note bytes are identical) and a
    // still-mounted Workbench for this file (an empty state has no tab panels
    // to keep). Only surfaces reading the note outside the plasmid block
    // refresh in place; the fresh snapshot is still stored so revision/CAS
    // checks and later mounts see current bytes.
    const activePanel = this.tabPanelEls.get(this.activeTab);
    if (
      reusablePlasmid !== null
      && previousSnapshot !== null
      && previousSnapshot.file?.path === target.path
      && previousSnapshot.hasSangerMsa === hasSangerMsa
      && activePanel?.isConnected === true
    ) {
      this.snapshot = {
        file: target,
        source,
        revision: computeVaultRevision(source),
        plasmid,
        parseErrors: [],
        hasSangerMsa,
        plasmidBlockText: block,
      };
      // The captures at the top of this method were taken for a rebuild that
      // is not happening. The live DOM is authoritative; leaving them set
      // would replay stale viewport/search/focus state into the next real
      // refresh (e.g. via restorePendingLinearViewportAnchor on a late layout
      // callback). The retained linearViewportAnchorBp stays: it still
      // describes the live viewport.
      this.pendingLinearViewportRestoreBp = null;
      this.pendingWorkbenchMapFocus = null;
      this.pendingSequenceDomState = null;
      this.pendingConcurrentCanvasScrollState = null;
      this.refreshNoteDerivedSurfaces(this.snapshot);
      // A prose/metadata save can overtake the trailing typing update without
      // changing the DNA. Its retained rows still need the pending map/scan.
      if (carrySequenceFollowup) this.queueSequenceFollowup(this.snapshot);
      return;
    }

    this.snapshot = {
      file: target,
      source,
      revision: computeVaultRevision(source),
      plasmid,
      parseErrors: [],
      hasSangerMsa,
      plasmidBlockText: block,
    };
    if (sameFileRefresh && previousSnapshot?.plasmid && previousSnapshot.plasmid.topology !== plasmid.topology) {
      const range = this.activeRangeSelection();
      if (range && (range.kind === "restriction-site" || (plasmid.topology === "linear" && range.startBp > range.endBp))) {
        this.selection = null;
        this.broadcastSelectionHandoff({ kind: "clear", source: "sequence", filePath: target.path });
      }
    }
    const renderUpdate = this.renderWorkbench(this.snapshot, preserveRedoFocus);
    if (renderUpdate) await renderUpdate;
  }

  private refreshWorkbenchTabStrip(syncOverflow = true): void {
    const row = this.entityTabRowEl;
    if (!row?.isConnected || this.entityTabEntries.length === 0) return;
    const defaults = WORKBENCH_TABS.filter((id) => this.entityTabEntries.some((entry) => entry.id === id));
    const prefs = this.workbenchDigestPlugin()?.settings?.layout?.workbenchTabs;
    const ordered = applyLayoutPrefs(defaults, { order: prefs?.order ?? [], hidden: [] });
    const visible = new Set(applyLayoutPrefs(defaults, prefs));
    this.entityTabEntries.sort((a, b) => ordered.indexOf(a.id) - ordered.indexOf(b.id));
    for (const [index, entry] of this.entityTabEntries.entries()) {
      const show = visible.has(entry.id) || entry.id === this.activeTab;
      entry.button.hidden = !show;
      entry.button.style.display = show ? "" : "none";
      // appendChild moves an already mounted button and invalidates the whole
      // tab strip even when its order has not changed.
      if (row.children[index] !== entry.button) row.insertBefore(entry.button, row.children[index] ?? null);
    }
    if (syncOverflow) this.syncTabOverflow?.();
    else this.markWorkbenchTabMenuCurrent();
  }

  /**
   * When the open section is folded into the "More" menu (a narrow pane), the button carries the
   * open mark and says which section is open, so the row never shows a tab that comes and goes on a click.
   */
  private markWorkbenchTabMenuCurrent(foldedOverride?: boolean): void {
    const trigger = this.entityTabRowEl?.parentElement?.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-tab-menu");
    const active = this.entityTabEntries.find((entry) => entry.id === this.activeTab)?.button;
    if (!trigger || !active) return;
    const folded = foldedOverride !== undefined
      ? foldedOverride
      : active.classList.contains("is-folded")
        || trigger.ownerDocument.defaultView?.getComputedStyle(active).display === "none";
    trigger.classList.toggle("is-current", folded);
    const label = folded ? `More sections, ${active.textContent ?? ""} open` : "More sections";
    if (trigger.getAttribute("aria-label") !== label) trigger.setAttribute("aria-label", label);
  }

  /**
   * Mark the edge of the section tab row that hides tabs, so a narrow pane
   * fades that edge instead of cutting a tab off with no sign the row scrolls.
   */
  /**
   * When a narrow pane cannot show every section tab, a menu button at the end
   * of the strip lists them all, so a cut-off tab is never the only way in.
   * CSS shows it only while the row overflows; the row's arrow keys still
   * reach every tab.
   */
  private renderWorkbenchTabMenu(strip: HTMLElement, entries: MolecularWorkbenchTabPanelEntry[]): void {
    const trigger = strip.createEl("button", {
      cls: "molbio-molecular-workbench-tab-menu",
      attr: { type: "button", "aria-label": "More sections", "aria-haspopup": "menu" },
    });
    setIcon(trigger, "ellipsis");
    // A narrow pane folds Description, Metadata and Relations into this menu; it then reads "More".
    const moreLabel = trigger.ownerDocument.createElement("span");
    moreLabel.className = "molbio-molecular-workbench-tab-menu-label";
    moreLabel.textContent = "More";
    trigger.prepend(moreLabel);
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = new Menu();
      for (const entry of entries) {
        if (entry.button.hidden) continue;
        menu.addItem((item) => item
          .setTitle(entry.button.textContent ?? entry.id)
          .setChecked(entry.id === this.activeTab)
          .onClick(() => {
            entry.button.scrollIntoView({ block: "nearest", inline: "nearest" });
            this.activateWorkbenchTab(entry.id, this.snapshot ?? undefined);
          }));
      }
      trackWorkbenchMenu(menu, trigger);
      const rect = trigger.getBoundingClientRect();
      menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, trigger.ownerDocument);
    });
  }

  private watchWorkbenchTabOverflow(strip: HTMLElement, row: HTMLElement): void {
    const sync = (): void => {
      const scrollLeft = row.scrollLeft;
      const hidden = row.scrollWidth - row.clientWidth;
      const edges = [
        scrollLeft > 1 ? "start" : "",
        scrollLeft < hidden - 1 ? "end" : "",
      ].filter(Boolean).join(" ");
      if (edges) {
        if (strip.dataset.tabOverflow !== edges) strip.dataset.tabOverflow = edges;
      } else if (strip.dataset.tabOverflow !== undefined) {
        delete strip.dataset.tabOverflow;
      }
      // Batch-read row, menu, and all tab bounds before mutating `is-folded`
      // so tab layout checks never interleave reads and writes.
      const box = row.getBoundingClientRect();
      const menuBox = strip.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-tab-menu")?.getBoundingClientRect();
      const tabs = Array.from(row.children) as HTMLElement[];
      const tabRects = tabs.map((tab) => tab.getBoundingClientRect());
      const menuInRow = menuBox !== undefined && menuBox.width > 0 && menuBox.left >= box.right - 0.5;
      const from = box.left + (!menuInRow && scrollLeft > 1 ? 32 : 0);
      const to = box.right - (menuInRow ? 0 : (edges ? 32 : 0) + (scrollLeft < hidden - 1 ? 32 : 0));
      const activeButton = this.entityTabEntries.find((entry) => entry.id === this.activeTab)?.button;
      let activeFolded: boolean | undefined;
      for (let i = 0; i < tabs.length; i++) {
        const tab = tabs[i];
        const rect = tabRects[i];
        const folded = edges !== "" && rect.width > 0 && (rect.left < from - 0.5 || rect.right > to + 0.5);
        tab.classList.toggle("is-folded", folded);
        if (tab === activeButton && box.width > 0) {
          activeFolded = folded || (rect.width === 0 && rect.height === 0);
        }
      }
      this.markWorkbenchTabMenuCurrent(activeFolded);
    };
    // The strip and the tabs are watched with the row: the tabs' own widths change when their labels or padding
    // do, and a row that keeps its width would otherwise keep a fade and chevron that no longer apply.
    let lastMetrics = "";
    const metrics = (): string => `${strip.clientWidth}/${row.clientWidth}/${row.scrollWidth}`;
    const scheduleSync = (): void => {
      if (this.tabOverflowRaf !== 0) return;
      const win = row.ownerDocument.defaultView ?? window;
      this.tabOverflowRaf = win.requestAnimationFrame(() => {
        this.tabOverflowRaf = 0;
        if (!row.isConnected) return;
        sync();
      });
    };
    row.addEventListener("scroll", scheduleSync, { passive: true });
    this.tabOverflowObserver?.disconnect();
    if (this.tabOverflowRaf !== 0) {
      window.cancelAnimationFrame(this.tabOverflowRaf);
      this.tabOverflowRaf = 0;
    }
    const Observer = row.ownerDocument.defaultView?.ResizeObserver;
    this.tabOverflowObserver = Observer
      ? new Observer(() => {
          const next = metrics();
          if (next === lastMetrics) return;
          lastMetrics = next;
          scheduleSync();
        })
      : null;
    this.tabOverflowObserver?.observe(row);
    this.tabOverflowObserver?.observe(strip);
    for (const tab of Array.from(row.children)) this.tabOverflowObserver?.observe(tab);
    this.syncTabOverflow = sync;
    sync();
    lastMetrics = metrics();
  }

  private refreshWorkbenchRightRailTabs(): void {
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => this.applyWorkbenchRightRailLayout(rail));
  }

  private applyWorkbenchRightRailLayout(rail: HTMLElement): void {
    const shell = this.rightRailShells.get(rail);
    const tablist = rail.querySelector<HTMLElement>(".molbio-molecular-workbench-rail-tabs");
    if (!shell || !tablist) return;

    const prefs = this.workbenchDigestPlugin()?.settings?.layout?.rightRailPanels;
    const { ordered, visible } = applyLayoutPrefsWithActive(
      WORKBENCH_RIGHT_RAIL_TABS,
      prefs,
      shell.getActiveTab(),
    );
    const buttons = new Map<string, HTMLButtonElement>();
    const currentOrder: WorkbenchRightRailTab[] = [];
    tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]').forEach((button) => {
      for (const id of WORKBENCH_RIGHT_RAIL_TABS) {
        if (button.getAttribute("aria-controls") === shell.panels[id].id) {
          buttons.set(id, button);
          currentOrder.push(id);
          break;
        }
      }
    });
    const currentPanelOrder = Array.from(shell.scrollHost.children).map((element) =>
      WORKBENCH_RIGHT_RAIL_TABS.find((id) => shell.panels[id] === element));
    const unchanged = ordered.every((id, index) => currentOrder[index] === id)
      && currentOrder.length === ordered.length
      && ordered.every((id) => {
        const button = buttons.get(id);
        const show = visible.includes(id);
        return button !== undefined
          && button.hidden === !show
          && button.style.display === (show ? "" : "none");
      })
      && ordered.every((id, index) => currentPanelOrder[index] === id)
      && currentPanelOrder.length === ordered.length;
    if (unchanged) return;

    for (const id of ordered) {
      const button = buttons.get(id);
      const panel = shell.panels[id];
      if (!button || !panel) continue;
      const show = visible.includes(id);
      button.hidden = !show;
      button.style.display = show ? "" : "none";
      tablist.appendChild(button);
      shell.scrollHost.appendChild(panel);
    }
  }

  private prewarmSequenceCanvases(plasmid: Plasmid | null): void {
    const plugin = getMolBioPlugin<{ settings?: { useCanvasRenderer?: boolean } }>((this.app as any).plugins?.plugins);
    if (!plasmid || plasmid.length < CANVAS_MIN_PLASMID_LENGTH || plugin?.settings?.useCanvasRenderer !== true
      || this.sequenceCanvasWarmup !== null || this.sequenceCanvasPool.length >= 40) return;
    const warm = (): void => {
      this.sequenceCanvasWarmup = null;
      if (!this.hasOpened) return;
      while (this.sequenceCanvasPool.length < 40) {
        this.sequenceCanvasPool.push(document.createElement("canvas"));
      }
    };
    this.sequenceCanvasWarmup = typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(warm)
      : window.setTimeout(warm, 0);
  }

  private renderWorkbench(snapshot: WorkbenchSnapshot, preserveRedoFocus = false): Promise<void> | undefined {
    this.headerMenu?.hide();
    this.cancelPendingFirstPaint();
    // Consume the previous snapshot here so only the refresh that stored it
    // can take the in-place path; a later chrome-only re-render of the same
    // snapshot (setState chrome change, rail toggle) must rebuild the shell.
    const previous = this.refreshPreviousSnapshot;
    this.refreshPreviousSnapshot = null;
    if (previous && this.canUpdateWorkbenchInPlace(snapshot, previous)) {
      return this.updateWorkbenchInPlace(snapshot);
    }
    this.cancelPendingMapGestures();
    const plasmid = snapshot.plasmid;
    const msaSummary = plasmid
      ? null
      : summarizeSavedWorkbenchMsa(
        snapshot.source,
        snapshot.file?.path ?? "active note",
      );
    if (!plasmid && !snapshot.hasSangerMsa) {
      this.renderEmptyState("no-plasmid-block");
      return;
    }
    if (!plasmid) {
      this.resetInlineFeatureEditor();
      this.selection = null;
      this.pendingPersistedFeatureId = null;
      this.pendingLinearReveal = null;
      this.persistWorkbenchState();
    } else {
      this.reconcileSelectionForSnapshot(snapshot, plasmid);
    }
    if (plasmid) this.reconcileHiddenFeatureIds(plasmid);

    const tabs = plasmid
      ? snapshot.hasSangerMsa
        ? [...BASE_ENTITY_TABS, SANGER_MSA_TAB]
        : BASE_ENTITY_TABS
      : [SANGER_MSA_TAB];
    if (!tabs.some((tab) => tab.id === this.activeTab)) {
      this.activeTab = plasmid ? "sequence" : "sanger-msa";
      this.sangerRailManuallyOpened = false;
      this.rightRailOpen = this.effectiveRightRailOpen();
    }

    const root = this.contentEl;
    // Capture focus just before tearing down the toolbar. The user may have
    // moved on while the source was read or the history write was pending.
    const redo = this.sequenceRedoButton;
    this.pendingRedoFocusGeneration = preserveRedoFocus && redo?.isConnected && root.ownerDocument.activeElement === redo
      ? this.refreshGeneration
      : null;
    if (this.activeTab === "description" && snapshot.file?.path && previous?.file?.path === snapshot.file.path) {
      const descriptionPanel = this.tabPanelEls.get("description");
      const draft = descriptionPanel
        ? captureMountedWorkbenchDescriptionDraft(descriptionPanel, snapshot.file.path)
        : null;
      if (draft) this.pendingDescriptionDraft = { filePath: snapshot.file.path, draft };
    } else if (previous?.file?.path !== snapshot.file?.path) {
      this.pendingDescriptionDraft = null;
    }
    this.cancelConcurrentCanvasScrollRestore();
    this.disposeLinearSequence();
    this.disposeLinearSchematics();
    this.disposeCircularMaps();
    this.disposeSangerMsa();
    this.disconnectWorkspaceSplitResizeObservers();
    this.resetWorkbenchTabMounts();
    this.linearSequenceHostEl = null;
    this.sequenceRestrictionReadoutHostEl = null;
    this.disconnectStatusStripObserver();
    this.statusStripEl = null;
    this.statusRenderedState = null;
    this.cachedHeaderPathVisible = null;
    this.lastStatusTrayHeight = null;
    this.contentEl.removeClass("is-status-diagnostics-open");
    this.statusMetrics = plasmid ? statusMetricsForPlasmid(plasmid) : { ...DEFAULT_STATUS_METRICS };
    // A full rebuild (a note switch, a refresh that rebuilds the shell) closes the map's Display popover.
    this.mapDisplayOpen = false;
    this.mapDisplayListenersOff?.();
    this.mapDisplayListenersOff = null;
    root.empty();
    this.refreshStaleProductBanner(snapshot);

    if (snapshot.parseErrors.length > 0) {
      const warning = root.createDiv({
        cls: "molbio-molecular-workbench-parse-warning",
        attr: { role: "alert" },
      });
      const warningBody = warning.createDiv({ cls: "molbio-molecular-workbench-parse-warning-body" });
      warningBody.createEl("strong", { text: "Plasmid block needs attention" });
      warningBody.createSpan({ text: snapshot.parseErrors.join(" · ") });
      if (snapshot.file) {
        this.renderToolbarButton(warning, "Open source", "file-warning", () => {
          this.openSourceNote(snapshot.file);
        }, { actionId: "open-parse-error-source" });
      }
    }

    const header = root.createDiv({ cls: "molbio-molecular-workbench-header" });
    const identity = header.createDiv({ cls: "molbio-molecular-workbench-identity" });
    const titleRow = identity.createDiv({ cls: "molbio-molecular-workbench-title-row" });
    const icon = titleRow.createSpan({ cls: "molbio-molecular-workbench-entity-icon" });
    setIcon(icon, plasmid ? "dna" : "align-start-horizontal");
    const titleText = plasmid && snapshot.file
      ? this.workbenchNoteTitle(snapshot.file, plasmid)
      : msaSummary?.title || snapshot.file?.basename || "Sanger/MSA";
    // the header shows the name once; the note's path is the name's hover label (and the status line's Path).
    titleRow.createEl("h2", {
      cls: "molbio-molecular-workbench-title",
      text: titleText,
      attr: { title: snapshot.file ? `${titleText}\n${snapshot.file.path}` : titleText },
    });
    const subtitle = identity.createDiv({ cls: "molbio-molecular-workbench-subtitle" });
    const sourcePath = snapshot.file?.path ?? "No source note";
    subtitle.createSpan({ text: sourcePath, attr: { title: sourcePath } });
    const blockCount = snapshot.file ? countWorkbenchPlasmidBlocks(snapshot.source) : 0;
    if (plasmid && blockCount > 1) {
      const picker = identity.createEl("select", {
        cls: "molbio-molecular-workbench-block-indicator",
        attr: {
          "aria-label": "Plasmid block",
          title: `Showing the first of ${blockCount} plasmid blocks. Open source to inspect another block.`,
        },
      });
      picker.createEl("option", { value: "0", text: `Block 1 of ${blockCount}` });
      for (let index = 1; index < blockCount; index++) {
        picker.createEl("option", { value: String(index), text: `Block ${index + 1}: open source` });
      }
      picker.addEventListener("change", () => {
        if (picker.value !== "0") this.openSourceNote(snapshot.file);
        picker.value = "0";
      });
    }

    const meta = identity.createDiv({ cls: "molbio-molecular-workbench-meta" });
    if (plasmid) {
      this.renderPlasmidMetrics(meta, plasmid);
    } else if (msaSummary) {
      this.renderMetricChip(meta, workbenchCount(msaSummary.sequenceCount, "sequence", "sequences"));
      this.renderMetricChip(meta, workbenchCount(msaSummary.columnCount, "column", "columns"));
      this.renderMetricChip(meta, msaSummary.alphabet);
    } else {
      this.renderMetricChip(meta, "Sanger/MSA");
      this.renderMetricChip(meta, "verification note");
    }

    // header actions (Refresh / Open source / rail toggle) as a compact
    // icon cluster pinned to the right edge of the identity row, instead of a
    // standalone toolbar band (one fewer header row on every tab). The rail
    // toggle lives here, not in the rail, so a collapsed rail can be reopened.
    const headerActions = identity.createDiv({ cls: "molbio-molecular-workbench-header-actions" });
    // Share sits on every entity's header. Reuse the Share project
    // package flow for this note, under the same name it has everywhere else:
    // it writes a local package folder, not a link to the note. Icon only at
    // every width, like Refresh beside it; the name stays in its accessible
    // name and tooltip.
    if (snapshot.file) {
      this.renderToolbarButton(headerActions, "Share project package", "share-2", () => {
        executeWorkbenchCommand(
          this.app,
          "export-ro-crate-package",
          "Open a note before sharing it as a project package.",
          { file: snapshot.file, workbench: this },
        );
      }, "share-project-package");
    }
    if (snapshot.plasmid && snapshot.file) {
      const trigger = this.renderToolbarButton(headerActions, "Export", "image-down", () => {
        this.openHeaderExportMenu(trigger);
      }, "export-map");
      trigger.querySelector(".molbio-molecular-workbench-button-label")?.append(" ▾");
      trigger.classList.add("molbio-molecular-workbench-button--labeled");
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
    }
    this.renderToolbarButton(headerActions, "Refresh", "refresh-cw", () => {
      void this.refreshFromFile(this.currentFile);
    }, "refresh");
    if (snapshot.file) {
      this.renderToolbarButton(headerActions, "Open source", "file-text", () => {
        this.openSourceNote(snapshot.file);
      }, "open-source");
    }
    const focusCanvasToggle = this.renderToolbarButton(
      headerActions,
      this.focusCanvasRestoreState ? "Exit focus canvas" : "Focus canvas",
      this.focusCanvasRestoreState ? "minimize-2" : "maximize-2",
      () => this.setFocusCanvasMode(this.focusCanvasRestoreState === null),
      "toggle-focus-canvas",
    );
    focusCanvasToggle.setAttribute("aria-pressed", String(this.focusCanvasRestoreState !== null));
    focusCanvasToggle.classList.toggle("is-active", this.focusCanvasRestoreState !== null);
    this.renderHeaderActionsMenu(headerActions);

    const tabStrip = root.createDiv({ cls: "molbio-molecular-workbench-tab-strip" });
    const tabRow = tabStrip.createDiv({ cls: "molbio-molecular-workbench-tabs" });
    const panelHost = root.createDiv({ cls: "molbio-molecular-workbench-panel-host" });
    this.tabPanelHostEl = panelHost;
    const sourceGeneration = this.refreshGeneration;
    const tabEntries: MolecularWorkbenchTabPanelEntry[] = tabs.map((tab) => {
      const button = tabRow.createEl("button", {
        cls: "molbio-molecular-workbench-tab",
        text: tab.label,
        attr: { type: "button", "data-workbench-tab-button": tab.id },
      });
      if (tab.id === "sequence" || tab.id === "map") {
        const focus = tab.id === "sequence" ? "sequence" : "map";
        button.dataset.fullText = `Shows the ${focus} in the full pane`;
        button.setAttribute("aria-description", `Shows the ${focus} in the full pane.`);
      }
      if (tab.secondary) button.addClass("is-secondary");
      const panel = tab.id === "map" && this.tabPanelEls.has("sequence")
        ? this.tabPanelEls.get("sequence")!
        : panelHost.createDiv({ cls: "molbio-molecular-workbench-tab-panel" });
      if (tab.id !== "map") panel.dataset.workbenchTab = tab.id;
      this.tabPanelEls.set(tab.id, panel);
      return { id: tab.id, button, panel };
    });
    this.entityTabEntries = tabEntries;
    this.entityTabStripEl = tabStrip;
    this.entityTabRowEl = tabRow;
    this.syncMapContainerWidthPx = 0;
    this.renderWorkbenchTabMenu(tabStrip, tabEntries);
    const paneSwitches = tabStrip.createDiv({
      cls: "molbio-molecular-workbench-pane-switches",
      attr: { role: "group", "aria-label": "Panes" },
    });
    const syncMapToggle = paneSwitches.createEl("button", {
      cls: "molbio-molecular-workbench-sync-map-toggle molbio-molecular-workbench-pane-switch",
      attr: {
        type: "button",
        "data-workbench-action": "toggle-sync-map",
      },
    });
    syncMapToggle.createSpan({
      cls: "molbio-molecular-workbench-button-icon",
      attr: { "aria-hidden": "true" },
    });
    // "Side map", not "Map": the tab row already has a Map tab. The
    // accessible name and tooltip contain these words.
    syncMapToggle.createSpan({
      cls: "molbio-sync-map-toggle-label",
      text: "Side map",
    });
    syncMapToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      if (syncMapToggle.getAttribute("aria-disabled") === "true") return;
      if (this.isCompanionMapShownNow()) {
        this.setSequenceMapCollapsed(true);
      } else {
        const rootWidth = this.workbenchRootWidthPx;
        if (
          this.rightRailOpen
          && rootWidth > 0
          && rootWidth < WORKBENCH_RAIL_COMPACT_BELOW_PX
        ) {
          this.setRightRailOpen(false, this.snapshot);
        }
        this.setSequenceMapCollapsed(false);
      }
    });
    this.syncMapToggleBtnEl = syncMapToggle;
    this.syncSequenceMapToggleButton(syncMapToggle);

    const railLabel = this.rightRailToggleLabel();
    const railToggle = paneSwitches.createEl("button", {
      cls: "molbio-molecular-workbench-rail-toggle molbio-molecular-workbench-pane-switch",
      attr: {
        type: "button",
        "data-workbench-action": "toggle-rail",
        "data-workbench-icon": "panel-right",
        "aria-label": railLabel,
        "data-full-text": railLabel,
        "aria-expanded": String(this.rightRailOpen),
      },
    });
    railToggle.classList.toggle("is-active", this.rightRailOpen);
    setTooltip(railToggle, railLabel);
    const railToggleIcon = railToggle.createSpan({
      cls: "molbio-molecular-workbench-button-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(railToggleIcon, "panel-right");
    railToggle.createSpan({
      cls: "molbio-molecular-workbench-button-label molbio-pane-switch-label",
      text: "Inspector",
    });
    railToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      // Live snapshot: reopening the rail after an identical-block refresh
      // (which stores a newer snapshot without rebuilding this strip) must
      // mount the rail from current note bytes, not render-time ones.
      this.setRightRailOpen(!this.rightRailOpen, this.snapshot ?? snapshot);
    });

    const paneMenuBtn = paneSwitches.createEl("button", {
      cls: "molbio-molecular-workbench-pane-menu-trigger molbio-molecular-workbench-pane-switch",
      attr: {
        type: "button",
        "data-workbench-action": "pane-layout-menu",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-label": "Workspace panes and layouts",
        "data-full-text": "Panes & layouts",
      },
    });
    setTooltip(paneMenuBtn, "Panes & layouts");
    const paneMenuIcon = paneMenuBtn.createSpan({
      cls: "molbio-molecular-workbench-button-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(paneMenuIcon, "chevron-down");
    paneMenuBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      this.openWorkspacePanesMenu(paneMenuBtn);
    });
    this.watchWorkbenchTabOverflow(tabStrip, tabRow);
    this.refreshWorkbenchTabStrip();
    // Every section tab shows inline: at every workbench width all seven section
    // tabs fit with room to spare, so hiding some behind a "More" disclosure would
    // make a wider pane appear to show FEWER tabs than a narrow one. The tab
    // row scrolls horizontally (overflow-x:auto) on a genuinely narrow
    // pane, and roving-key nav covers all tabs once show-secondary is set.
    if (tabs.some((tab) => tab.secondary)) {
      tabStrip.addClass("show-secondary");
    }
    this.mountWorkbenchTabPanel(this.activeTab, snapshot, sourceGeneration);
    this.prewarmSequenceCanvases(snapshot.plasmid);
    this.paintedFeatureSelectionId = this.selectedFeatureIdForSelection();

    const tabListLabelId = `molbio-wb-tabs-label-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    tabStrip.createSpan({
      cls: "molbio-sr-only",
      text: "Workbench sections",
      attr: { id: tabListLabelId },
    });
    this.tabController = setupAccessibleTablist<MolecularWorkbenchTabId>(
      tabRow,
      tabEntries,
      {
        activeId: this.activeTab,
        ariaLabelledBy: tabListLabelId,
        isNavigable: (entry) => !entry.button.hidden && !entry.button.classList.contains("is-folded") && (!isSecondaryWorkbenchTabId(entry.id) || tabStrip.hasClass("show-secondary"))
          // A narrow pane folds the secondary sections into the More menu (CSS display none).
          && entry.button.ownerDocument.defaultView?.getComputedStyle(entry.button).display !== "none",
        onSelect: (id) => {
          // Resolve the snapshot at selection time, not render time: an
          // identical-block same-file refresh stores a newer snapshot without
          // rebuilding this tab strip, and mounting a tab with the render-time
          // snapshot would show stale note bytes.
          this.activateWorkbenchTab(id, this.snapshot ?? snapshot);
        },
      },
    );
    this.syncPanelHostSequenceTabClass();

    this.renderStatusStrip(root, snapshot);
  }

  /**
   * In-place gate for the block-CHANGED same-file case (the sequence-edit
   * path: handleWorkbenchSequenceEdit writes the note, refreshFromFile
   * re-parses a changed block, then calls renderWorkbench). A full rebuild
   * empties the view root and re-creates the shell, header, tab strip,
   * panels, rails, status strip, linear pane, and map; the update below keeps
   * every mounted element and only swaps plasmid-derived content. Every
   * condition is a case the update cannot serve: no mounted shell to keep
   * (cold open, empty state, pane never mounted), a file switch, unchanged block (handled by the
   * identical-block skip before renderWorkbench is reached, or a chrome-only
   * re-render with the same snapshot object), an MSA-presence flip (tab
   * strip membership changes), a missing/failed parse, a sequence
   * presence transition (the linear pane's empty-inline structure differs),
   * or a zero-feature plasmid when the pane has no annotation callout slot.
   * Panes opened empty reuse their mounted slot through feature-count changes.
   */
  private canUpdateWorkbenchInPlace(snapshot: WorkbenchSnapshot, previous: WorkbenchSnapshot): boolean {
    const plasmid = snapshot.plasmid;
    if (this.snapshot !== snapshot) return false;
    if (!plasmid) return false;
    const previousPlasmid = previous.plasmid;
    if (!previousPlasmid) return false;
    if (!snapshot.file || previous.file?.path !== snapshot.file.path) return false;
    if (snapshot.parseErrors.length > 0 || (previous.parseErrors?.length ?? 0) > 0) return false;
    if (previous.hasSangerMsa !== snapshot.hasSangerMsa) return false;
    if (previous.plasmidBlockText === snapshot.plasmidBlockText) return false;
    if (!plasmid.sequence || !previousPlasmid.sequence) return false;
    if (plasmid.features.length === 0 && !this.linearPaneHandle?.hasAnnotationSlot?.()) return false;
    if (!isSequenceMapWorkbenchTab(this.activeTab)) return false;
    const activePanel = this.tabPanelEls.get(this.activeTab);
    if (!activePanel || activePanel.isConnected !== true) return false;
    if (!activePanel.querySelector('[data-workbench-concurrent-views="sequence,map"]')) return false;
    if (!this.linearPaneHandle || !this.linearSequenceHostEl?.isConnected) return false;
    return true;
  }

  /**
   * Same-file, block-changed refresh without rebuilding the shell. The fresh
   * snapshot is already stored (refreshFromFile assigns it before calling
   * renderWorkbench), so live-resolving closures see the new revision.
   * Keeps: header/tab-strip/panel/rail/status elements, controls stack,
   * search input, zoom pill, wrap select, action bar, auto-wrap + splitter
   * observers (their observed nodes survive), and delegated hover channels.
   * Rebinds: linear rows (pane rerender disposes row listeners via
   * cleanupRender and renderLinearSequence rebinds them), circular maps
   * (disposeCircularMapsIn + handle.destroy inside renderConcurrentMapPane),
   * the ruler ResizeObserver (renderLinearOverviewRuler disconnects first).
   * The inline feature editor follows renderWorkbench exactly: it is only
   * closed when the reconciled selection moves its anchor (via
   * reconcileSelectionForSnapshot), never unconditionally.
   */
  private async updateWorkbenchInPlace(snapshot: WorkbenchSnapshot): Promise<void> {
    this.refreshStaleProductBanner(snapshot);
    this.pendingFirstPaintPlasmid = null;
    const generation = this.refreshGeneration;
    const plasmid = snapshot.plasmid;
    const handle = this.linearPaneHandle;
    if (!plasmid || !handle) return;
    // The sequence viewport survives this update. Replaying its biological
    // anchor after the rows update nudges the *other* pane on a shared file.
    const sequenceScrollHost = this.linearSequenceHostEl;
    const sequenceScrollTop = sequenceScrollHost?.scrollTop ?? null;
    const readingAnchor = this.pendingSequenceReadingAnchor;
    this.pendingSequenceReadingAnchor = null;
    this.pendingLinearViewportRestoreBp = null;
    this.reconcileSelectionForSnapshot(snapshot, plasmid);
    this.reconcileHiddenFeatureIds(plasmid);
    this.statusMetrics = statusMetricsForPlasmid(plasmid);
    // The pane's rerender builds a fresh renderer with no selection; mirror
    // mountLinearPane so the post-layout affordance pass re-applies it.
    this.linearRendererSelectionApplied = false;
    // Hold the place while the rows rebuild too: held only afterwards, the
    // pane would briefly show other bases.
    // The wheel or click that brought the reader here came before the edit,
    // so it must not cancel the hold; one during the hold still does.
    if (sequenceScrollHost && readingAnchor) {
      this.linearViewportUserScrollIntent = false;
      this.holdSequenceReadingAnchor(readingAnchor);
    }
    const typing = this.sequenceKeyboardDrainActive;
    // Pins are handed over again only when they changed since the pane drew them.
    const store = pinStoreFor(this.app);
    const filePath = snapshot.file?.path;
    const stored = filePath ? store.get(filePath) : null;
    let nextPins: typeof stored | undefined;
    if (filePath && store.rev(filePath) !== this.pinsDrawnRev
      && (!stored || (stored.length === plasmid.length && stored.topology === plasmid.topology))) {
      nextPins = stored;
      this.pinsDrawnRev = store.rev(filePath);
    }
    await handle.updatePlasmid(plasmid, this.workbenchMapPrimerSites(plasmid), {
      deferRestrictionScan: typing,
      ...(nextPins !== undefined ? { nextPins } : {}),
    });
    if (generation !== this.refreshGeneration || this.snapshot !== snapshot) return;
    // A delete, undo or redo can change the height of rows above the reader;
    // it holds the reader's bases line instead of the old scrollTop.
    if (sequenceScrollHost && readingAnchor) {
      this.holdSequenceReadingAnchor(readingAnchor);
    } else if (sequenceScrollHost) {
      if (sequenceScrollTop !== null) restoreSequenceScrollTop(sequenceScrollHost, sequenceScrollTop);
      for (let pass = 0; pass < 4 && this.materializeLinearRowsInViewNow(); pass++) {
        if (sequenceScrollTop !== null) sequenceScrollHost.scrollTop = sequenceScrollTop;
      }
    }
    if (typing) {
      this.queueSequenceFollowup(snapshot);
    } else {
      this.finishWorkbenchSequenceUpdate(snapshot, generation);
    }
  }

  private cancelSequenceFollowup(): void {
    if (this.sequenceFollowupTimer) window.clearTimeout(this.sequenceFollowupTimer);
    this.sequenceFollowupTimer = 0;
    this.sequenceFollowupPending = false;
  }

  private queueSequenceFollowup(snapshot: WorkbenchSnapshot, scannedSites?: RestrictionSite[]): void {
    this.cancelSequenceFollowup();
    this.sequenceFollowupPending = true;
    const generation = this.refreshGeneration;
    const restrictionGeneration = this.restrictionRefreshGeneration;
    this.sequenceFollowupTimer = window.setTimeout(() => {
      this.sequenceFollowupTimer = 0;
      if (generation !== this.refreshGeneration || this.snapshot !== snapshot || !this.contentEl.isConnected) return;
      if (restrictionGeneration !== this.restrictionRefreshGeneration) {
        this.queueSequenceFollowup(snapshot);
        return;
      }
      if (this.sequenceKeyboardDrainActive || this.sequenceEditWriteInFlight || this.queuedSequenceKeyboardKeys.length) {
        this.queueSequenceFollowup(snapshot, scannedSites);
        return;
      }
      const plasmid = snapshot.plasmid;
      if (!plasmid?.sequence) return;
      const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
      void (scannedSites ? Promise.resolve(scannedSites) : getCachedRestrictionSitesAsync(plasmid.sequence, enzymes, plasmid.topology))
        .catch(() => this.workbenchRestrictionSites(plasmid, enzymes))
        .then(sites => {
          if (generation !== this.refreshGeneration || this.snapshot !== snapshot || !this.contentEl.isConnected) return;
          if (restrictionGeneration !== this.restrictionRefreshGeneration) {
            this.queueSequenceFollowup(snapshot);
            return;
          }
          // A new key may have started a slow atomic write while the scan ran.
          if (this.sequenceKeyboardDrainActive || this.sequenceEditWriteInFlight || this.queuedSequenceKeyboardKeys.length) {
            this.queueSequenceFollowup(snapshot, sites);
            return;
          }
          this.sequenceFollowupPending = false;
          this.linearPaneHandle?.updateRestrictionSites(sites);
          this.finishWorkbenchSequenceUpdate(snapshot, generation);
        }).catch(error => console.warn("[molbio] Typing follow-up failed:", error));
    }, 120);
  }

  private finishWorkbenchSequenceUpdate(snapshot: WorkbenchSnapshot, generation: number): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const linearPane = this.linearSequenceHostEl?.closest<HTMLElement>(
      ".molbio-molecular-workbench-linear-pane",
    ) ?? null;
    if (linearPane) {
      const ruler = linearPane.querySelector<HTMLElement>(
        ".molbio-molecular-workbench-linear-ruler",
      );
      if (ruler) this.renderLinearOverviewRuler(ruler, plasmid);
      // The search input survived but the rows it filters were replaced:
      // re-dispatch so match state and count rebuild, exactly like the
      // post-mount restore on the rebuild path.
      this.restorePendingSequenceDomState(linearPane);
      this.pendingSequenceDomState = null;
    }
    this.updateSequenceRestrictionReadout(snapshot);
    const activePanel = this.tabPanelEls.get(this.activeTab);
    const mapPane = activePanel?.querySelector<HTMLElement>(
      ".molbio-molecular-workbench-sync-map-pane",
    ) ?? null;
    if (mapPane) {
      this.renderConcurrentMapPane(mapPane, plasmid, snapshot);
      this.restorePendingWorkbenchMapFocus();
    }
    if (generation !== this.refreshGeneration || this.snapshot !== snapshot) return;
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        const shell = this.rightRailShells.get(rail);
        const visibleTab = shell?.getActiveTab() ?? this.rightRailActiveTab;
        if (this.isRailPanelMounted(rail, visibleTab)) {
          this.mountRailPanel(rail, visibleTab, snapshot, { force: true, preserveScroll: true });
        }
        // Other mounted tabs keep stale plasmid content: drop them from the
        // mounted sets so they re-mount from the fresh snapshot on next visit
        // (their stored generation is stale regardless after this refresh).
        const mountedTabs = this.mountedRailPanelTabs.get(rail);
        const mountedGenerations = this.mountedRailPanelGenerations.get(rail);
        mountedTabs?.forEach((tab) => {
          if (tab !== visibleTab) {
            mountedTabs.delete(tab);
            mountedGenerations?.delete(tab);
          }
        });
      });
    const activeRail = activePanel?.querySelector<HTMLElement>(".molbio-molecular-workbench-rail");
    if (activeRail && !activeRail.matches('[data-molbio-workbench-rail="tabbed"]')) {
      this.renderUtilityRail(activeRail, snapshot);
    }
    this.updateWorkbenchHeaderForSnapshot(snapshot, plasmid);
    this.updateStatusStrip(snapshot);
    // The concurrent canvas element survived with its scrollTop intact, so
    // the captured pixel restore must not replay (same rule as the
    // identical-block skip). The viewport anchor and map-focus pendings are
    // consumed by the pane layout callback and map restore above.
    this.pendingConcurrentCanvasScrollState = null;
  }

  private cancelPendingFirstPaint(): void {
    if (this.firstPaintFrame !== 0) {
      window.cancelAnimationFrame(this.firstPaintFrame);
      this.firstPaintFrame = 0;
    }
    if (this.firstPaintTimer !== 0) {
      window.clearTimeout(this.firstPaintTimer);
      this.firstPaintTimer = 0;
    }
  }

  /** Refresh the header title + metric chips for the new plasmid in place. */
  private updateWorkbenchHeaderForSnapshot(snapshot: WorkbenchSnapshot, plasmid: Plasmid): void {
    this.cachedHeaderPathVisible = null;
    const header = this.contentEl.querySelector<HTMLElement>(".molbio-molecular-workbench-header");
    const title = header?.querySelector<HTMLElement>(".molbio-molecular-workbench-title") ?? null;
    if (title) {
      title.textContent = snapshot.file
        ? this.workbenchNoteTitle(snapshot.file, plasmid)
        : plasmid.name || "Sanger/MSA";
      title.title = snapshot.file ? `${title.textContent}\n${snapshot.file.path}` : title.textContent;
    }
    const fileChip = header?.querySelector<HTMLElement>(".molbio-molecular-workbench-subtitle span") ?? null;
    if (fileChip) {
      fileChip.textContent = snapshot.file?.path ?? "No source note";
      fileChip.title = fileChip.textContent;
    }
    const meta = header?.querySelector<HTMLElement>(".molbio-molecular-workbench-meta") ?? null;
    if (!meta) return;
    meta.empty();
    this.renderPlasmidMetrics(meta, plasmid);
  }

  private mountWorkbenchTabPanel(
    tab: MolecularWorkbenchTabId,
    snapshot: WorkbenchSnapshot,
    sourceGeneration: number,
    opts: { force?: boolean } = {},
  ): void {
    const panel = this.tabPanelEls.get(tab);
    if (!panel) return;
    if (
      !opts.force &&
      this.mountedTabSourceGenerations.get(tab) === sourceGeneration
      && panel.dataset.workbenchMountedSourceGeneration === String(sourceGeneration)
    ) {
      return;
    }
    if (tab === "description" && snapshot.plasmid && this.trySyncMountedDescriptionPanel(panel, snapshot)) {
      this.mountedTabSourceGenerations.set(tab, sourceGeneration);
      panel.dataset.workbenchMountedSourceGeneration = String(sourceGeneration);
      return;
    }

    this.disposeCircularMapsIn(panel);
    this.disposeLinearSchematicsIn(panel);
    this.disposeWorkspaceSplitLifecyclesIn(panel);
    if (tab === "cloning") {
      this.activeCloningCleanup?.();
      this.activeCloningCleanup = null;
    }
    panel.empty();
    this.renderTabPanel(panel, tab, snapshot);
    this.mountedTabSourceGenerations.set(tab, sourceGeneration);
    panel.dataset.workbenchMountedSourceGeneration = String(sourceGeneration);
  }

  private activateWorkbenchTab(
    tab: MolecularWorkbenchTabId,
    snapshot: WorkbenchSnapshot = this.snapshot!,
    opts: { forceMount?: boolean } = {},
  ): void {
    clearObsidianTooltips();
    const wasActive = this.activeTab === tab;
    if (!wasActive) {
      const openDisplayBtn = this.contentEl.querySelector<HTMLButtonElement>(
        '.molbio-molecular-workbench-map-display-button[aria-expanded="true"]',
      );
      if (openDisplayBtn) this.setMapDisplayOpen(openDisplayBtn, false);
      const openViewBtn = this.contentEl.querySelector<HTMLButtonElement>(
        '.molbio-seq-viewbar-btn[aria-expanded="true"]',
      );
      if (openViewBtn) openViewBtn.click();
    }
    const previousTab = this.activeTab;
    const sharedPanelSwitch = !wasActive
      && !opts.forceMount
      && isSequenceMapWorkbenchTab(previousTab)
      && isSequenceMapWorkbenchTab(tab)
      && this.tabPanelEls.get(previousTab) === this.tabPanelEls.get(tab)
      && this.mountedTabSourceGenerations.get(previousTab) === this.refreshGeneration
      && this.tabPanelEls.get(previousTab)?.querySelector('[data-workbench-concurrent-views="sequence,map"]')?.isConnected === true;
    if (!wasActive && isSequenceMapWorkbenchTab(previousTab) && !sharedPanelSwitch) {
      // A retained shared panel never moves its scroll owner. Only an actual
      // move/remount needs a geometry-based viewport capture.
      this.queueLinearViewportRestore();
    }
    const movedConcurrentWorkspace = !wasActive
      && !opts.forceMount
      && isSequenceMapWorkbenchTab(previousTab)
      && isSequenceMapWorkbenchTab(tab)
      && this.moveMountedSequenceMapWorkspace(
        previousTab,
        tab,
        this.refreshGeneration,
      );
    if (
      !wasActive
      && !movedConcurrentWorkspace
      && isSequenceMapWorkbenchTab(previousTab)
      && (opts.forceMount || isSequenceMapWorkbenchTab(tab))
    ) {
      // A Sequence↔Map switch that could not move the workspace, or a forced
      // fresh source-generation mount, disposes its singleton renderer cleanly.
      // A plain Sequence↔Map emphasis switch takes the zero-remount path above,
      // and leaving for any other tab keeps the workspace mounted but hidden.
      this.unmountWorkbenchTabPanel(previousTab);
    }
    const keptWorkspaceShown = !wasActive
      && !isSequenceMapWorkbenchTab(previousTab)
      && isSequenceMapWorkbenchTab(tab)
      && this.showKeptSequenceMapWorkspace(tab, opts.forceMount === true);
    this.activeTab = tab;
    if (!wasActive && (previousTab === "sanger-msa" || tab === "sanger-msa")) {
      this.sangerRailManuallyOpened = false;
      this.syncRightRailOpen();
    }
    this.refreshWorkbenchTabStrip(false);
    // Measure tab overflow and fit status details after the tab switch.
    const sequenceFocusChanged = (previousTab === "sequence") !== (tab === "sequence");
    this.tabStatusNeedsRefresh ||= sequenceFocusChanged || (previousTab === "cloning") !== (tab === "cloning");
    // The rendered rail narrows beside the companion map on the Sequence tab
    // only. The workspace keeps its outer width, so its observer reports no
    // resize; re-derive the rail in the next frame instead of reading layout here.
    this.tabRailGeometryNeedsSync ||= sequenceFocusChanged;
    if (this.tabChromeFrame === 0) {
      this.tabChromeFrame = window.requestAnimationFrame(() => {
        this.tabChromeFrame = 0;
        if (this.tabRailGeometryNeedsSync) {
          this.tabRailGeometryNeedsSync = false;
          this.syncOpenWorkspaceRailGeometries();
        }
        if (this.entityTabRowEl?.isConnected) this.syncTabOverflow?.();
        if (this.tabStatusNeedsRefresh) {
          this.tabStatusNeedsRefresh = false;
          if (this.statusStripEl && this.snapshot) this.updateStatusStrip(this.snapshot);
        }
      });
    }
    if (!movedConcurrentWorkspace && !keptWorkspaceShown) {
      this.mountWorkbenchTabPanel(tab, snapshot, this.refreshGeneration, { force: opts.forceMount });
    }
    if (tab === "features" && this.rightRailOpen && this.rightRailActiveTab === "features") {
      this.showPropertiesRail(snapshot);
    }
    this.tabController?.setActive(tab);
    this.syncPanelHostSequenceTabClass();
    if (!wasActive && tab === "features") {
      const featuresMain = this.tabPanelEls.get("features")?.querySelector<HTMLElement>(".molbio-molecular-workbench-features-tab");
      if (featuresMain) this.updateRailFeatureSelectionAffordances(featuresMain);
    }
    if (!wasActive && this.rightRailOpen) {
      const activePanel = this.tabPanelEls.get(tab);
      const rail = activePanel?.querySelector<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]');
      if (rail) {
        const visibleRailTab = this.rightRailShells.get(rail)?.getActiveTab() ?? this.rightRailActiveTab;
        this.reconcileDirtyRailPanel(rail, visibleRailTab, snapshot);
      }
    }
    if ((movedConcurrentWorkspace || keptWorkspaceShown) && snapshot.plasmid && !sharedPanelSwitch && !(tab === "sequence" && this.selection)) {
      this.linearViewportReflowPending = true;
      this.restorePendingLinearViewportAnchor(snapshot.plasmid);
    }
    if (!wasActive && isSequenceMapWorkbenchTab(tab)) {
      this.syncVisibleMapsAfterTabActivation();
    }
    this.relationsLive?.setActive(tab === "relevant-items");
    this.persistWorkbenchState();
    if (!wasActive) this.app.workspace.requestSaveLayout?.();
    if (!wasActive && isSequenceMapWorkbenchTab(tab) && !(tab === "sequence" && this.selection)) {
      this.ensureLinearVisibleRowsMaterializedSoon();
    }
    if (!wasActive && tab === "sequence" && this.selection) {
      // A selected feature may have come from Features, Map, or an external
      // handoff. Reveal its start in the first frame without a layout probe or
      // a second viewport materialization pass.
      this.pendingLinearViewportRestoreBp = null;
      if (this.linearMaterializeFrame !== 0) window.cancelAnimationFrame(this.linearMaterializeFrame);
      this.linearMaterializeFrame = 0;
      this.cancelTabRevealFrame();
      const generation = this.refreshGeneration;
      this.tabRevealFrame = window.requestAnimationFrame(() => {
        this.tabRevealFrame = 0;
        if (this.hasOpened && generation === this.refreshGeneration && this.activeTab === "sequence") {
          this.revealSelectionOnSequenceSurfaceIfNeeded();
          const host = this.linearSequenceHostEl;
          if (host?.isConnected) {
            const target = host.querySelector<HTMLElement>(".molbio-seq-root") ?? host;
            target.dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { bubbles: true }));
          }
        }
      });
    }
    if (!wasActive) {
      const button = this.contentEl.querySelector<HTMLElement>(
        `.molbio-molecular-workbench-tab[data-workbench-tab-button="${tab}"]`,
      );
      if (button) {
        const document = button.ownerDocument;
        if (document.activeElement !== button) button.focus({ preventScroll: true });
      }
    }
  }

  private cancelTabRevealFrame(): void {
    if (this.tabRevealFrame !== 0) window.cancelAnimationFrame(this.tabRevealFrame);
    this.tabRevealFrame = 0;
  }

  private syncPanelHostSequenceTabClass(): void {
    const panelHost = this.tabPanelHostEl;
    if (!panelHost) return;
    const seqPanel = this.tabPanelEls.get("sequence");
    const active = Boolean(
      seqPanel
      && !seqPanel.hidden
      && seqPanel.dataset.workbenchTab === "sequence"
      && this.activeTab === "sequence",
    );
    panelHost.toggleClass("has-sequence-tab-active", active);
    this.syncSyncMapToggleAvailability();
  }

  private syncVisibleMapsAfterTabActivation(): void {
    for (const entry of this.circularMapHandles) {
      if (!entry.owner.isConnected || entry.owner.hidden) continue;
      entry.handle.syncToContainerSize?.();
      entry.handle.flushPendingInkRefresh?.();
    }
    for (const surface of this.fullLinearMapSurfaces()) {
      if (surface.host.hidden || surface.host.clientWidth <= 0) continue;
      const width = this.measureWorkbenchLinearSchematicWidth(surface.host);
      if (Math.abs(width - surface.containerWidth) < 4
        && Math.abs(surface.host.clientHeight - surface.containerHeight) < 22) continue;
      if (surface.resizeRaf !== 0) {
        window.cancelAnimationFrame(surface.resizeRaf);
        surface.resizeRaf = 0;
      }
      this.renderWorkbenchLinearSchematicSurface(surface);
    }
  }

  /**
   * Sequence and Map are two emphasis states over one mounted scientific
   * workspace. Their shared panel changes focus without rebuilding the
   * renderer, preserving search, selection, and viewport state.
   */
  private moveMountedSequenceMapWorkspace(
    fromTab: "sequence" | "map",
    toTab: "sequence" | "map",
    sourceGeneration: number,
  ): boolean {
    const fromPanel = this.tabPanelEls.get(fromTab);
    const toPanel = this.tabPanelEls.get(toTab);
    if (!fromPanel || !toPanel) return false;
    if (
      this.mountedTabSourceGenerations.get(fromTab) !== sourceGeneration
      || fromPanel.dataset.workbenchMountedSourceGeneration !== String(sourceGeneration)
    ) {
      return false;
    }
    const main = this.concurrentWorkspaceMainEl ?? fromPanel.querySelector<HTMLElement>(
      '[data-workbench-concurrent-views="sequence,map"]',
    );
    if (!main || !fromPanel.contains(main)) return false;
    this.concurrentWorkspaceMainEl = main;

    if (fromPanel === toPanel) {
      main.closest(".molbio-molecular-workbench-workspace")?.classList.add("molbio-molecular-workbench-workspace--linear");
      main.removeClass(
        "molbio-molecular-workbench-main--sequence-focus",
        "molbio-molecular-workbench-main--map-focus",
      );
      main.addClass(`molbio-molecular-workbench-main--${toTab}-focus`);
      main.dataset.workbenchPrimaryView = toTab;
      this.syncSequenceMapCollapsedDom();
      toPanel.dataset.workbenchTab = toTab;
      this.mountedTabSourceGenerations.delete(fromTab);
      this.mountedTabSourceGenerations.set(toTab, sourceGeneration);
      return true;
    }

    // The inactive peer panel should normally be empty. Clean only any stale
    // map-owned surfaces there; never dispose the live Sequence singleton that
    // is about to move from the active panel.
    this.disposeCircularMapsIn(toPanel);
    this.disposeLinearSchematicsIn(toPanel);
    this.disposeWorkspaceSplitLifecyclesIn(toPanel);
    toPanel.empty();
    while (fromPanel.firstChild) toPanel.appendChild(fromPanel.firstChild);

    main.removeClass(
      "molbio-molecular-workbench-main--sequence-focus",
      "molbio-molecular-workbench-main--map-focus",
    );
    main.addClass(`molbio-molecular-workbench-main--${toTab}-focus`);
    main.dataset.workbenchPrimaryView = toTab;
    this.syncSequenceMapCollapsedDom();

    fromPanel.removeAttribute("data-workbench-mounted-source-generation");
    this.mountedTabSourceGenerations.delete(fromTab);
    toPanel.dataset.workbenchMountedSourceGeneration = String(sourceGeneration);
    this.mountedTabSourceGenerations.set(toTab, sourceGeneration);
    return true;
  }

  /**
   * Sequence and Map stay mounted, hidden, while another tab is open. Show
   * that live workspace on return instead of rebuilding its sequence layout,
   * map, and rail: as is when it sits in `tab`'s panel, or moved from the
   * peer panel. A stale source generation or a forced mount disposes it and
   * returns false so the caller mounts afresh.
   */
  private showKeptSequenceMapWorkspace(tab: "sequence" | "map", forceMount: boolean): boolean {
    const generation = this.refreshGeneration;
    for (const keptTab of ["sequence", "map"] as const) {
      const panel = this.tabPanelEls.get(keptTab);
      if (!panel?.hasAttribute("data-workbench-mounted-source-generation")) continue;
      const main = this.concurrentWorkspaceMainEl ?? panel.querySelector<HTMLElement>(
        '[data-workbench-concurrent-views="sequence,map"]',
      );
      if (main) this.concurrentWorkspaceMainEl = main;
      const mountedTab = this.mountedTabSourceGenerations.get(keptTab) === generation
        ? keptTab
        : this.mountedTabSourceGenerations.get(keptTab === "sequence" ? "map" : "sequence") === generation
          ? (keptTab === "sequence" ? "map" : "sequence")
          : null;
      const current = mountedTab !== null
        && panel.dataset.workbenchMountedSourceGeneration === String(generation)
        && Boolean(main && panel.contains(main));
      if (forceMount || !current) {
        this.unmountWorkbenchTabPanel(keptTab);
        continue;
      }
      if (mountedTab === tab) {
        this.syncSequenceMapCollapsedDom();
        return true;
      }
      if (mountedTab && this.moveMountedSequenceMapWorkspace(mountedTab, tab, generation)) return true;
      this.unmountWorkbenchTabPanel(keptTab);
      return false;
    }
    return false;
  }

  private unmountWorkbenchTabPanel(tab: MolecularWorkbenchTabId): void {
    const panel = this.tabPanelEls.get(tab);
    if (!panel) return;
    if (
      isSequenceMapWorkbenchTab(tab)
      || (this.linearSequenceHostEl && panel.contains(this.linearSequenceHostEl))
    ) {
      // Invalidate an in-flight async mount even before onSequenceHostReady has
      // published its host. Otherwise a detached panel can later reclaim the
      // singleton selection/scroll bridge.
      this.disposeLinearSequence();
    }
    this.disposeCircularMapsIn(panel);
    this.disposeLinearSchematicsIn(panel);
    this.disposeWorkspaceSplitLifecyclesIn(panel);
    if (tab === "cloning") {
      this.activeCloningCleanup?.();
      this.activeCloningCleanup = null;
    }
    panel.empty();
    panel.removeAttribute("data-workbench-mounted-source-generation");
    this.mountedTabSourceGenerations.delete(tab);
    if (isSequenceMapWorkbenchTab(tab) && this.tabPanelEls.get("sequence") === this.tabPanelEls.get("map")) {
      this.mountedTabSourceGenerations.delete(tab === "sequence" ? "map" : "sequence");
    }
  }

  private ensureLinearVisibleRowsMaterializedSoon(): void {
    const host = this.linearSequenceHostEl;
    if (!host?.isConnected) return;
    if (this.linearMaterializeFrame !== 0) return;
    this.linearMaterializeFrame = window.requestAnimationFrame(() => {
      this.linearMaterializeFrame = 0;
      if (host !== this.linearSequenceHostEl || !host.isConnected) return;
      const target = host.querySelector<HTMLElement>(".molbio-seq-root") ?? host;
      target.dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { bubbles: true }));
    });
  }

  private renderTabPanel(parent: HTMLElement, tab: MolecularWorkbenchTabId, snapshot: WorkbenchSnapshot): void {
    parent.empty();
    switch (tab) {
      case "sequence":
        this.renderSequencePanel(parent, snapshot);
        return;
      case "map":
        this.renderMapPanel(parent, snapshot);
        return;
      case "features":
        this.renderFeaturesPanel(parent, snapshot);
        return;
      case "cloning":
        this.renderCloningPanel(parent, snapshot);
        return;
      case "description":
        this.renderDescriptionPanel(parent, snapshot);
        return;
      case "metadata":
        this.renderMetadataPanel(parent, snapshot);
        return;
      case "relevant-items":
        this.renderRelevantItemsPanel(parent, snapshot);
        return;
      case "sanger-msa":
        this.renderSangerMsaPanel(parent, snapshot);
        return;
    }
  }

  /** Features tab reuses the rail's full feature inventory (search /
   *  filter / sort / select / show-hide) at full width — no second engine. */
  private renderFeaturesPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    // Mount the standard workspace shell here too so the inventory's
    // "Open properties" action always has a rail to reveal on this tab.
    const layout = this.renderWorkspaceLayout(parent);
    const wrap = layout.main.createDiv({ cls: "molbio-molecular-workbench-features-tab" });
    // Design primers and PCR sit in the selection bar under the table, not on a
    // row of their own. The row stays only for the missing-sequence action.
    const actions = wrap.createDiv({ cls: "molbio-molecular-workbench-rail-actions" });
    this.renderMissingSequenceAction(actions, snapshot);
    if (!actions.hasChildNodes()) actions.remove();
    this.renderRailFeaturesPanel(wrap, snapshot, { showHeader: false });
    this.renderUtilityRail(layout.rail, snapshot);
  }

  /** Switch this tab to another plasmid note, searching the vault's plasmids by name. */
  private async openCloningPlasmidSwitcher(): Promise<void> {
    // Notes whose properties mark them as plasmids: read from Obsidian's cache, so no note is opened.
    const plasmidFiles = new Map<string, TFile>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter?.["molbio-kind"] === "plasmid" || frontmatter?.type === "plasmid") plasmidFiles.set(file.path, file);
    }
    // And notes that only hold a plasmid block, whatever their properties say; the index's default scope leaves out exports and templates.
    for (const entry of getVaultNoteIndex(this.app)?.query() ?? []) {
      if (entry.hasPlasmidBlock && entry.file.extension === "md") plasmidFiles.set(entry.path, entry.file);
    }
    const choices = [...plasmidFiles.values()].map((file) => ({
      value: file.path,
      label: file.basename,
      note: file.parent && !file.parent.isRoot() ? file.parent.path : undefined,
    }));
    if (choices.length === 0) {
      notify.warn("No plasmid notes found. Start with a sequence, or import one.");
      return;
    }
    const { FuzzySourceModal } = await import("./fuzzy-source-picker");
    new FuzzySourceModal(this.app, choices, (choice) => {
      const file = this.app.vault.getAbstractFileByPath(choice.value);
      if (!(file instanceof TFile) || file === this.currentFile) return;
      // A tab already showing that plasmid is brought forward, not duplicated.
      const shown = resolveWorkbenchLeaf(this.app, file.path);
      if (shown && shown !== this.leaf) {
        void openMolecularWorkbenchFile(this.app, file, "cloning");
        return;
      }
      // Each plasmid keeps its own reading place, so this tab's does not carry over.
      const { readingAnchorBp: _bp, readingAnchorOffsetPx: _offset, ...state } = this.getState();
      void setWorkbenchLeafViewState(this.leaf, { ...state, file: file.path, activeTab: "cloning" });
    }).open();
  }

  private readonly cloningSourceUpdates = new WeakMap<HTMLElement, (source: string) => void>();
  private cloningSchemeState: {
    filePath: string | null;
    graphical: boolean;
    view: SchemeViewMode;
    zoom: number;
  } | null = null;
  private activeCloningCleanup: (() => void) | null = null;

  /** Cloning tab — surface the cloning operations in one place with
   *  plain-language descriptions, instead of hunting the command palette. */
  private renderCloningPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    this.activeCloningCleanup?.();
    if (this.activeCloningCleanup !== undefined) this.activeCloningCleanup = null;
    const plasmid = snapshot.plasmid;
    const plasmidName = plasmid?.name ?? "No active plasmid";
    // A length-only map has no bases: one strip says so, and the methods that
    // read bases stay off. Assemblies pick their own sources, so they stay on.
    const lengthOnly = Boolean(snapshot.file && plasmid && !plasmid.sequence);
    const plasmidMeta = plasmid ? `${plasmid.length.toLocaleString()} bp · ${plasmid.topology}` : "";
    const wrap = parent.createDiv({ cls: "molbio-workbench-cloning" });
    const header = wrap.createDiv({ cls: "molbio-workbench-cloning-header" });
    const top = header.createDiv({ cls: "molbio-scheme-top" });
    const title = top.createEl("h2", {
      cls: "molbio-workbench-cloning-heading",
      text: "Build a construct",
    });
    if (plasmid) {
      const activeFilePath = snapshot.file?.path ?? null;
      const savedSchemeState = this.cloningSchemeState?.filePath === activeFilePath
        ? this.cloningSchemeState
        : null;
      const updateSchemeState = (patch: Partial<{ graphical: boolean; view: SchemeViewMode; zoom: number }>) => {
        if (this.cloningSchemeState === undefined) return;
        const prev = this.cloningSchemeState?.filePath === activeFilePath
          ? this.cloningSchemeState
          : { filePath: activeFilePath, graphical: false, view: "Stairs" as SchemeViewMode, zoom: 100 };
        this.cloningSchemeState = { ...prev, ...patch };
      };
      let visual: SchemeVisual | undefined;
      let seqMount: MountedSchemeSequence | undefined;
      let source = snapshot.source;
      let presentation: ReturnType<typeof cloningRecordView> | undefined;
      let lastSeqKey = "";
      const cleanup = () => {
        seqMount?.destroy();
        seqMount = undefined;
        visual?.destroy();
        visual = undefined;
      };
      if (this.activeCloningCleanup !== undefined) this.activeCloningCleanup = cleanup;
      const review = () => {
        const next = cloningRecordView(source, plasmid);
        const mappedRecordedParts = next.source === "Recorded parts"
          && next.items.length > 0
          && next.items.every((item) => typeof item.start === "number" && typeof item.end === "number");
        const linkedSequence = next.source === "Feature overview" || mappedRecordedParts;
        const seqKey = JSON.stringify({
          source: next.source,
          linked: linkedSequence,
          spans: mappedRecordedParts ? next.items.map((item) => [item.name, item.start, item.end, item.strand]) : null,
        });
        if (!visual) {
          visual = new SchemeVisual(wrap, next);
          visual.onViewChange = (view) => updateSchemeState({ view });
          visual.onZoom = (zoom) => updateSchemeState({ zoom });
          if (savedSchemeState?.view && savedSchemeState.view !== "Stairs") visual.setView(savedSchemeState.view);
          if (savedSchemeState?.zoom && savedSchemeState.zoom !== 100) visual.setZoom(savedSchemeState.zoom);
        } else if (JSON.stringify(next) !== JSON.stringify(presentation)) {
          visual.update(next);
        }
        if (seqKey !== lastSeqKey && plasmid.sequence) {
          seqMount?.destroy();
          visual.root.querySelector(".molbio-scheme-sequence")?.remove();
          const seqFeatures = mappedRecordedParts
            ? next.items.map((item) => ({
                ...(item.id ? { id: item.id } : {}),
                name: item.name,
                start: item.start!,
                end: item.end!,
                strand: item.strand ?? 1,
                type: item.kind || "part",
              }))
            : plasmid.features.map((feature, index) => ({ ...feature, color: feature.color ?? `var(${colorVarForFeature(index)})` }));
          seqMount = mountSchemeSequence(visual, plasmidName, plasmid.sequence, seqFeatures, linkedSequence, {
            preserveOrder: mappedRecordedParts,
          });
          lastSeqKey = seqKey;
        }
        presentation = next;
      };
      this.cloningSourceUpdates?.set(wrap, updated => {
        source = updated;
        if (visual) review();
      });
      const actions = top.createDiv({ cls: "molbio-scheme-actions" });
      const file = snapshot.file;
      if (file) {
        const link = actions.createEl("button", {
          text: "Link to entry…", attr: { type: "button" },
        });
        link.addEventListener("click", viewAction("Link to entry", async () => {
          if (link.disabled) return;
          link.disabled = true;
          try {
            const { chooseSchemeEntry } = await import("./scheme-entry-link");
            if (link.isConnected) await chooseSchemeEntry(this.app, file);
          } catch (err) { notify.error("Link to entry", err); }
          finally { link.disabled = false; }
        }));
        if (plasmid.sequence && !plasmid.multipart) {
          const copy = actions.createEl("button", {
            text: "New sequence copy…", attr: { type: "button" },
          });
          copy.addEventListener("click", viewAction("Copy saved sequence", async () => {
            if (copy.disabled) return;
            copy.disabled = true;
            try {
              const { copySchemeRecord, schemeCopyPath } = await import("./scheme-note-copy");
              if (!copy.isConnected) return;
              const reviewed = source;
              const path = schemeCopyPath(this.app, file);
              if (!await confirmDialog(this.app, {
                title: "Copy saved sequence?",
                message: "Create " + path + " from " + file.path + ". The copy keeps the saved sequence, features and diagram details, plus the source path and revision. Private notes stay private. Board positions stay in this view.",
                confirmText: "Create copy",
              })) return;
              const created = await copySchemeRecord(this.app, file, reviewed, plasmid, path);
              try {
                await openMolecularWorkbenchFile(this.app, created, "sequence", undefined, true);
              } catch (err) {
                notify.error("Saved " + created.path + " but could not open its tab", err);
              }
            } catch (err) { notify.error("Copy saved sequence", err); }
            finally { copy.disabled = false; }
          }));
        }
      }
      schemeSwitch(top, "Tools", graphical => {
        updateSchemeState({ graphical });
        if (graphical && !visual) review();
        wrap.classList.toggle("is-graphical", graphical);
        if (visual) visual.root.hidden = !graphical;
        title.textContent = graphical ? "Cloning scheme" : "Build a construct";
      }, Boolean(savedSchemeState?.graphical));
    }
    const context = header.createDiv({
      cls: "molbio-workbench-cloning-context",
      attr: { role: "note", "aria-label": `Starting plasmid: ${plasmidName}${plasmidMeta ? `, ${plasmidMeta}` : ""}` },
    });
    setIcon(context.createSpan({
      cls: "molbio-workbench-cloning-context-icon",
      attr: { "aria-hidden": "true" },
    }), "dna");
    context.createSpan({ cls: "molbio-workbench-cloning-context-label", text: "Starting plasmid" });
    context.createSpan({
      cls: "molbio-workbench-cloning-context-name",
      text: plasmidName,
      attr: { title: plasmidName },
    });
    if (plasmidMeta) context.createSpan({ cls: "molbio-workbench-cloning-context-meta", text: `· ${plasmidMeta}` });
    const activeSelection = typeof this.getAgentSelectionContext === "function"
      ? this.getAgentSelectionContext()
      : null;
    if (activeSelection && plasmid) {
      const selLen = activeSelection.range.lengthBp;
      const selLabel = activeSelection.feature
        ? `${activeSelection.feature.name} (${selLen.toLocaleString()} bp)`
        : `${activeSelection.range.startBp.toLocaleString()}..${activeSelection.range.endBp.toLocaleString()} (${selLen.toLocaleString()} bp)`;
      context.createSpan({
        cls: "molbio-workbench-cloning-selection",
        text: `Selected: ${selLabel}`,
        attr: { title: "Active selection carries into assembly and primer tools" },
      });
    }
    context.createEl("button", {
      cls: "molbio-workbench-cloning-switch",
      text: "Switch plasmid…",
      attr: { type: "button" },
    }).addEventListener("click", () => void this.openCloningPlasmidSwitcher());
    if (lengthOnly) {
      const strip = wrap.createDiv({ cls: "molbio-workbench-cloning-strip", attr: { role: "note" } });
      strip.createSpan({ text: "This map has no sequence yet · " });
      this.renderAddSequenceLink(strip, snapshot, "Add sequence…");
    }

    // Use the canonical action registry for availability and dispatch, with a
    // newcomer-specific decision hierarchy for copy and order. The first
    // viewport answers “which assembly method?” before offering supporting
    // Digest/PCR tools, so those preparatory tools do not displace every
    // method below the fold at the minimum supported window size.
    const selectedFeature = activeSelection?.feature && plasmid
      ? plasmid.features.find((f) => f.name === activeSelection.feature!.name && f.start === activeSelection.feature!.startBp && f.end === activeSelection.feature!.endBp) ?? null
      : null;
    const ctx: ActionContext = {
      app: this.app,
      currentFile: snapshot.file,
      currentPlasmid: plasmid,
      selectedFeature,
      sourceWorkbench: this,
    };
    const actionById = new Map(WORKFLOW_DOCK_ACTIONS.map((action) => [action.id, action] as const));
    const drafts = assemblyDraftActionIds(this.app, snapshot.file?.path);
    for (const group of CLONING_WORKFLOW_GROUPS) {
      const section = wrap.createEl("section", {
        cls: `molbio-workbench-cloning-section molbio-workbench-cloning-section--${group.id}`,
      });
      const headingId = `molbio-workbench-cloning-${group.id}`;
      section.setAttribute("aria-labelledby", headingId);
      const sectionHeader = section.createDiv({ cls: "molbio-workbench-cloning-stage-header" });
      sectionHeader.createEl("h3", {
        cls: "molbio-workbench-cloning-stage",
        text: group.label,
        attr: { id: headingId },
      });
      if (lengthOnly && group.id === "assemble") {
        sectionHeader.createSpan({ cls: "molbio-workbench-cloning-note", text: "Each method picks its sources from across the vault." });
      }
      const grid = section.createDiv({ cls: "molbio-workbench-cloning-grid" });

      for (const item of group.actions) {
        const action = actionById.get(item.actionId);
        if (!action) continue;
        const availability = action.availability?.(ctx);
        const blocked = availability?.enabled === false;
        const reason = blocked ? availability?.reason ?? "" : "";
        // The strip above already says why; a card repeats it only for other reasons.
        const explainedByStrip = blocked && lengthOnly && reason === "Add a sequence to this plasmid first.";
        const hasDraft = drafts.has(item.actionId);
        const card = grid.createEl("button", {
          cls: "molbio-workbench-cloning-card",
          attr: {
            type: "button",
            "data-cloning-action": item.actionId,
            "aria-label": (blocked && reason
              ? `${item.label} — ${reason}`
              : `${item.label}: ${item.description}`) + (hasDraft ? ". Saved draft" : ""),
          },
        });
        setIcon(card.createSpan({
          cls: "molbio-workbench-cloning-icon",
          attr: { "aria-hidden": "true" },
        }), action.icon ?? "workflow");
        const body = card.createDiv({ cls: "molbio-workbench-cloning-body" });
        body.createSpan({ cls: "molbio-workbench-cloning-title", text: item.label });
        body.createSpan({ cls: "molbio-workbench-cloning-desc", text: item.description });
        if (hasDraft) body.createSpan({ cls: "molbio-workbench-cloning-badge", text: "Draft" });
        if (blocked) {
          card.disabled = true;
          if (reason && !explainedByStrip) {
            body.createSpan({ cls: "molbio-workbench-cloning-reason", text: reason });
          }
        }
        card.addEventListener("click", () => {
          if (item.actionId === "ligate-fragments" && snapshot.file) {
            // Read at the click: the note may have changed before the
            // Workbench's modify handler has painted its next snapshot.
            const file = snapshot.file;
            card.disabled = true;
            void (async () => {
              const [{ lastDigestLigationOptions }, { LigationModal }] = await Promise.all([
                import("./ligation-preload"), import("./ligation-modal"),
              ]);
              const source = await this.app.vault.read(file);
              if (!card.isConnected) return;
              const options = lastDigestLigationOptions(file, computeVaultRevision(source));
              new LigationModal(this.app, options).open();
            })().catch((error) => notify.error("Open ligation", error)).finally(() => {
              card.disabled = blocked;
            });
            return;
          }
          executeWorkbenchAction(action, ctx);
        });
      }
    }

    // After the build: check it against sequencing reads. Launchers only; each opens on this construct.
    const verify = wrap.createEl("section", {
      cls: "molbio-workbench-cloning-section molbio-workbench-cloning-section--verify",
    });
    verify.setAttribute("aria-labelledby", "molbio-workbench-cloning-verify");
    verify.createDiv({ cls: "molbio-workbench-cloning-stage-header" }).createEl("h3", {
      cls: "molbio-workbench-cloning-stage",
      text: "Check the result",
      attr: { id: "molbio-workbench-cloning-verify" },
    });
    const sangerAvailability = sangerVerificationAvailability(snapshot.file, plasmid);
    const verifyGrid = verify.createDiv({ cls: "molbio-workbench-cloning-grid" });
    const addSangerCard = (actionId: string, label: string, description: string, icon: string, open: () => void): void => {
      const card = verifyGrid.createEl("button", {
        cls: "molbio-workbench-cloning-card",
        attr: {
          type: "button",
          "data-cloning-action": actionId,
          "aria-label": sangerAvailability.enabled ? `${label}: ${description}` : `${label} — ${sangerAvailability.reason}`,
        },
      });
      setIcon(card.createSpan({ cls: "molbio-workbench-cloning-icon", attr: { "aria-hidden": "true" } }), icon);
      const body = card.createDiv({ cls: "molbio-workbench-cloning-body" });
      body.createSpan({ cls: "molbio-workbench-cloning-title", text: label });
      body.createSpan({ cls: "molbio-workbench-cloning-desc", text: description });
      if (!sangerAvailability.enabled) {
        card.disabled = true;
        if (!lengthOnly) body.createSpan({ cls: "molbio-workbench-cloning-reason", text: sangerAvailability.reason });
      }
      card.addEventListener("click", open);
    };
    addSangerCard("verify-sanger", SANGER_VERIFY_LABEL, SANGER_VERIFY_DESCRIPTION, "scan-line",
      () => openSangerTraceImport(this.app, this.snapshot?.file ?? snapshot.file));
    addSangerCard("align-sanger-traces", SANGER_ALIGN_LABEL, SANGER_ALIGN_DESCRIPTION, "audio-waveform",
      () => openSangerTraceAlignment(this.app, this.snapshot?.file ?? snapshot.file));

    // Supporting libraries and calculators: links, not methods.
    const tools = wrap.createDiv({
      cls: "molbio-workbench-cloning-tools",
      attr: { role: "group", "aria-label": "Tools & references" },
    });
    tools.createSpan({ cls: "molbio-workbench-cloning-tools-label", text: "Tools & references" });
    for (const id of ["primer-library", "molecular-calculators"] as const) {
      const action = actionById.get(id);
      if (!action) continue;
      const link = tools.createEl("button", {
        cls: "molbio-workbench-cloning-tool-link",
        attr: { type: "button", "data-cloning-tool": id },
      });
      setIcon(link.createSpan({ cls: "molbio-workbench-cloning-tool-icon", attr: { "aria-hidden": "true" } }), action.icon ?? "workflow");
      link.createSpan({ text: action.label });
      link.addEventListener("click", () => executeWorkbenchAction(action, ctx));
    }
  }

  private renderSequencePanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    this.renderSequenceMapWorkspace(parent, snapshot, "sequence");
  }

  private renderSequenceMapWorkspace(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    emphasis: "sequence" | "map",
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    this.linearWrapPlasmidLength = plasmid.length;
    this.cancelConcurrentCanvasScrollRestore();
    let disposeDivider: (() => void) | null = null;
    const layout = this.renderWorkspaceLayout(parent, () => {
      disposeDivider?.();
      disposeDivider = null;
    });
    const main = layout.main;
    layout.workspace.addClass("molbio-molecular-workbench-workspace--linear");
    main.addClass("molbio-molecular-workbench-main--linear");
    main.addClass(`molbio-molecular-workbench-main--${emphasis}-focus`);
    main.dataset.workbenchConcurrentViews = "sequence,map";
    main.dataset.workbenchPrimaryView = emphasis;
    this.concurrentWorkspaceMainEl = main;
    const concurrentCanvas = main.createDiv({
      cls: "molbio-molecular-workbench-concurrent-canvas",
      attr: {
        "data-workbench-concurrent-canvas": "sequence-map",
        "data-workbench-scroll-contract": "same-file-layout-key",
      },
    });
    // Before the first layout, so a reopened Workbench paints the saved split.
    concurrentCanvas.style.setProperty(WORKBENCH_MAP_SHARE_PROPERTY, sequenceMapShareValue(this.sequenceMapRatio));
    if (this.pendingConcurrentCanvasScrollState !== null) {
      const scrollState = this.pendingConcurrentCanvasScrollState;
      this.pendingConcurrentCanvasScrollState = null;
      const generation = this.refreshGeneration;
      this.concurrentCanvasScrollRestoreRaf = window.requestAnimationFrame(() => {
        this.concurrentCanvasScrollRestoreRaf = 0;
        if (generation !== this.refreshGeneration || !concurrentCanvas.isConnected) return;
        // Breakpoint changes can turn the side-by-side workspace into a
        // stacked scroller (or vice versa). Raw pixels are meaningful only
        // when the same layout fingerprint and box are still present.
        if (this.concurrentCanvasLayoutKey(concurrentCanvas) !== scrollState.layoutKey) {
          concurrentCanvas.scrollTop = 0;
          return;
        }
        const maxScroll = Math.max(0, concurrentCanvas.scrollHeight - concurrentCanvas.clientHeight);
        concurrentCanvas.scrollTop = Math.min(scrollState.scrollTop, maxScroll);
      });
    }
    const paneId = ++sequencePaneCounter;
    const paneLabelId = `molbio-workbench-sequence-${paneId}`;
    const mapLabelId = `molbio-workbench-map-${paneId}`;
    const syncMapPaneId = `molbio-workbench-sync-map-${paneId}`;
    const linearPane = concurrentCanvas.createDiv({
      cls: "molbio-molecular-workbench-linear-pane",
      attr: {
        role: "region",
        "data-workbench-concurrent-view": "sequence",
      },
    });
    // Shown by styles.css only where the map sits beside the bases; tab order runs Sequence, divider, Map.
    const paneDivider = concurrentCanvas.createDiv({
      cls: "molbio-molecular-workbench-pane-divider",
      attr: {
        role: "separator",
        tabindex: "0",
        "aria-orientation": "vertical",
        "aria-label": "Resize sequence and map",
      },
    });
    const syncMapPane = concurrentCanvas.createDiv({
      cls: "molbio-molecular-workbench-sync-map-pane",
      attr: {
        id: syncMapPaneId,
        role: "region",
        tabindex: "-1",
        "data-workbench-concurrent-view": "map",
      },
    });
    this.syncSequenceMapCollapsedDom();
    disposeDivider = installSequenceMapDivider({
      canvas: concurrentCanvas,
      divider: paneDivider,
      mapPane: syncMapPane,
      getRatio: () => this.sequenceMapRatio,
      setRatio: (ratio) => {
        this.sequenceMapRatio = ratio;
      },
      persist: () => this.persistWorkbenchState(),
      isCollapsed: () => this.sequenceMapCollapsed,
      onToggleCollapse: () => this.setSequenceMapCollapsed(!this.sequenceMapCollapsed),
      onCollapseDrag: () => this.setSequenceMapCollapsed(true),
      onWidthChange: (widthPx) => {
        this.syncMapContainerWidthPx = widthPx;
        this.syncSequenceMapCollapsedDom();
      },
    });
    linearPane.setAttribute("aria-labelledby", paneLabelId);
    syncMapPane.setAttribute("aria-labelledby", mapLabelId);
    linearPane.createSpan({ cls: "molbio-sr-only", text: "Sequence", attr: { id: paneLabelId } });

    // The zoom row follows the toolbar in normal flow in a narrow pane; from
    // 760 px of pane width the CSS lifts it onto the toolbar's first line, so
    // no band sits above the bases. Bases per line stays in the View popover.
    linearPane.createSpan({
      cls: "molbio-molecular-workbench-linear-pane-label",
      text: "Sequence",
      attr: { "aria-hidden": "true" },
    });
    const toolbar = linearPane.createDiv({ cls: "molbio-molecular-workbench-linear-toolbar" });
    const controlsHost = toolbar.createDiv({ cls: "molbio-molecular-workbench-linear-control-stack-host" });
    const zoomRow = toolbar.createDiv({ cls: "molbio-molecular-workbench-linear-zoom-row" });
    const restrictionReadoutHost = zoomRow.createDiv({
      cls: "molbio-molecular-workbench-sequence-restriction-readout-host",
    });
    this.sequenceRestrictionReadoutHostEl = restrictionReadoutHost;
    this.updateSequenceRestrictionReadout(snapshot);
    this.renderLinearZoomPill(zoomRow, snapshot);
    // A construct opens here, so a changed parent shows here too, as on
    // Relations, first in a row that already holds its height: the bases do not move.
    if (snapshot.file) {
      const parentStatus = zoomRow.ownerDocument.createElement("div");
      zoomRow.prepend(parentStatus);
      void showChangedParent(this.app, snapshot.file.path, snapshot.source, parentStatus);
    }

    const ruler = linearPane.createDiv({ cls: "molbio-molecular-workbench-linear-ruler" });
    installCompactSequenceControls(toolbar, ruler, paneLabelId);
    this.renderLinearOverviewRuler(ruler, plasmid);

    const sequenceHost = linearPane.createDiv({ cls: "molbio-molecular-workbench-linear-sequence" });
    const shouldRenderSequence = Boolean(plasmid.sequence);
    if (!shouldRenderSequence) {
      this.disposeLinearSequence();
    } else {
      this.observeLinearAutoWrap(linearPane);
    }
    this.linearSequenceHostEl = null;
    sequenceHost.style.setProperty(
      "--molbio-seq-font-size",
      `${(this.workbenchSequenceFontSize() * this.linearZoom).toFixed(1)}px`,
    );

    if (!plasmid.sequence) {
      controlsHost.empty();
      this.linearTrackState = null;
      sequenceHost.createDiv({
        cls: "molbio-molecular-workbench-empty-inline",
        text: "No stored bases are available. The Map shows the annotated length and features.",
      });
      const file = snapshot.file;
      if (file) this.renderToolbarButton(sequenceHost, "Add sequence", "file-input", () => this.openAddSequence(snapshot), { actionId: "add-sequence" });
      this.renderToolbarButton(sequenceHost, "Show linear map", "git-commit-horizontal", () => {
        this.setMapProjection("linear", snapshot);
        // In a single-surface pane the Sequence tab hides the map; open it.
        if (this.activeTab === "sequence") this.activateWorkbenchTab("map", this.snapshot ?? snapshot);
      }, { actionId: "show-linear-map" });
    } else {
      void this.mountWorkbenchLinearSequence(sequenceHost, controlsHost, snapshot, linearPane);
    }

    if (this.pendingFirstPaintPlasmid === plasmid) {
      this.pendingFirstPaintPlasmid = null;
      if (emphasis === "map") {
        syncMapPane.createDiv({ cls: "molbio-molecular-workbench-linear-loading", text: "Rendering map…" });
      }
      this.firstPaintFrame = window.requestAnimationFrame(() => {
        this.firstPaintFrame = 0;
        this.firstPaintTimer = window.setTimeout(() => {
          this.firstPaintTimer = 0;
          if (this.snapshot?.plasmid !== plasmid || !syncMapPane.isConnected) return;
          const sequence = plasmid.sequence;
          const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
          const restrictionGeneration = this.restrictionRefreshGeneration;
          const enzymeFingerprint = enzymeSetFingerprint(enzymes);
          const scan = sequence
            ? getCachedRestrictionSitesAsync(sequence, enzymes, plasmid.topology)
            : Promise.resolve([]);
          void scan.catch((error) => {
            console.warn("[molbio] Workbench restriction precompute failed:", error);
            return sequence ? this.workbenchRestrictionSites(plasmid, enzymes) : [];
          }).then((sites) => {
            if (this.snapshot?.plasmid !== plasmid || !syncMapPane.isConnected) return;
            if (
              restrictionGeneration === this.restrictionRefreshGeneration
              && enzymeFingerprint === enzymeSetFingerprint(this.effectiveWorkbenchRestrictionEnzymes())
            ) this.linearPaneHandle?.updateRestrictionSites?.(sites);
            this.renderConcurrentMapPane(syncMapPane, plasmid, this.snapshot);
            this.restorePendingWorkbenchMapFocus();
            this.renderUtilityRail(layout.rail, this.snapshot);
          });
        }, 0);
      });
    } else {
      this.renderConcurrentMapPane(syncMapPane, plasmid, snapshot);
      this.restorePendingWorkbenchMapFocus();
      this.renderUtilityRail(layout.rail, snapshot);
    }
  }

  private buildMapSlotSignature(
    mapPane: HTMLElement,
    plasmid: Plasmid,
    knownWidth?: number,
  ): MapSlotSignature {
    const effective = this.effectiveWorkbenchRestrictionEnzymes();
    const active = this.activeWorkbenchRestrictionEnzymes();
    const restrictionOverlayKey = `${enzymeSetFingerprint(effective)}|${active ? enzymeSetFingerprint(active) : ""}`;
    const width = knownWidth ?? (mapPane.clientWidth || 0);
    return {
      plasmid,
      restrictionOverlayKey,
      primerSites: this.workbenchMapPrimerSites(plasmid),
      showSourceFeature: this.showSourceFeature(),
      showDigest: this.workbenchMapShowsDigest(),
      paneMode: this.activeTab === "map" ? "map-focus" : "sequence-focus",
      widthBucket: Math.round(width / 16),
      rotationDeg: Math.round(this.circularRotationDeg),
      linearMapZoom: Math.round(this.linearMapZoom * 1000) / 1000,
    };
  }

  private mapSlotSignatureMatches(
    previous: MapSlotSignature | null,
    next: MapSlotSignature,
    projection: WorkbenchMapProjection,
  ): boolean {
    if (!previous) return false;
    return previous.plasmid === next.plasmid
      && previous.restrictionOverlayKey === next.restrictionOverlayKey
      && previous.primerSites === next.primerSites
      && previous.showSourceFeature === next.showSourceFeature
      && previous.showDigest === next.showDigest
      && previous.paneMode === next.paneMode
      && previous.widthBucket === next.widthBucket
      && (projection === "circular"
        ? previous.rotationDeg === next.rotationDeg
        : previous.linearMapZoom === next.linearMapZoom);
  }

  private syncPersistentMapProjectionToggle(
    toolbar: HTMLElement,
    plasmid: Plasmid,
    effectiveProjection: WorkbenchMapProjection,
  ): void {
    const group = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-projection-toggle");
    if (!group) return;
    let blockedDescription = toolbar.querySelector<HTMLElement>(
      ":scope > .molbio-molecular-workbench-map-projection-description",
    );
    if (plasmid.topology === "linear") {
      if (!blockedDescription) {
        blockedDescription = toolbar.ownerDocument.createElement("span");
        blockedDescription.className = "molbio-sr-only molbio-molecular-workbench-map-projection-description";
        blockedDescription.textContent = "Circular projection is unavailable because this construct is biologically linear.";
        blockedDescription.id = `molbio-map-projection-description-${++workbenchProjectionDescriptionCounter}`;
        toolbar.insertBefore(blockedDescription, group.nextSibling);
      }
      group.setAttribute("aria-describedby", blockedDescription.id);
    } else {
      blockedDescription?.remove();
      blockedDescription = null;
      group.removeAttribute("aria-describedby");
    }
    group.querySelectorAll<HTMLButtonElement>("button[data-map-projection]").forEach((button) => {
      const projection = button.dataset.mapProjection === "linear" ? "linear" : "circular";
      const label = projection === "circular" ? "Circular" : "Linear";
      const topologyBlocked = projection === "circular" && plasmid.topology === "linear";
      const pressed = effectiveProjection === projection;
      button.setAttribute("aria-pressed", pressed ? "true" : "false");
      button.toggleClass("is-active", pressed);
      button.disabled = topologyBlocked;
      button.setAttribute(
        "aria-label",
        topologyBlocked
          ? "Circular projection unavailable because this construct is biologically linear"
          : `Show ${label.toLowerCase()} map`,
      );
      if (topologyBlocked) {
        button.setAttribute("aria-describedby", blockedDescription?.id ?? "");
        button.dataset.fullText = "This construct is biologically linear.";
      } else {
        button.removeAttribute("aria-describedby");
        delete button.dataset.fullText;
      }
    });
  }

  private syncPersistentMapToolbarControls(toolbar: HTMLElement, plasmid: Plasmid): void {
    const sets = this.savedWorkbenchRestrictionSets();
    const select = toolbar.querySelector<HTMLSelectElement>(".molbio-molecular-workbench-map-overlay-select");
    if (select) this.populateWorkbenchRestrictionOverlaySelect(select, sets, plasmid);
    const status = toolbar.querySelector<HTMLElement>(".molbio-molecular-workbench-map-overlay-status");
    if (status) status.setText(this.workbenchRestrictionOverlayStatus(sets, plasmid));
    const clear = toolbar.querySelector<HTMLButtonElement>(
      '.molbio-molecular-workbench-map-overlay-button[aria-label="Clear restriction overlay"]',
    );
    if (clear) clear.disabled = !this.useTransientRestrictionSet;
    const digest = toolbar.querySelector<HTMLButtonElement>(
      '.molbio-molecular-workbench-map-overlay-button[data-workbench-action="simulate-digest"]',
    );
    if (digest) this.applyWorkbenchDigestButtonState(digest, plasmid);
    const primers = toolbar.querySelector<HTMLButtonElement>('button[data-workbench-action="map-primers-layer"]');
    if (primers) this.syncMapPrimersLayerButton(primers, plasmid);
  }

  private renderConcurrentMapPane(
    mapPane: HTMLElement,
    plasmid: Plasmid,
    snapshot: WorkbenchSnapshot,
  ): void {
    const effectiveProjection = this.effectiveMapProjection(plasmid);
    // Read pane width before mutating toolbar or slot visibility to avoid a forced layout.
    const initialMapPaneWidth = mapPane.clientWidth || 0;
    let shell = this.concurrentMapShells.get(mapPane);
    const canReuseShell = Boolean(shell && shell.toolbar.isConnected && mapPane.contains(shell.toolbar));
    const previousPlasmid = shell?.plasmid ?? null;

    if (!canReuseShell || !shell) {
      const displayFocus = this.mapDisplayFocusKey(mapPane);
      const displayWasOpen = this.mapDisplayOpen === true;
      this.mapDisplayListenersOff?.();
      this.mapDisplayListenersOff = null;
      this.disposeCircularMapsIn(mapPane);
      this.disposeLinearSchematicsIn(mapPane);
      mapPane.empty();
      const labelId = mapPane.getAttribute("aria-labelledby");
      if (labelId) mapPane.createSpan({ cls: "molbio-sr-only", text: "Map", attr: { id: labelId } });
      mapPane.dataset.workbenchMapProjection = effectiveProjection;
      const toolbar = this.renderWorkbenchRestrictionOverlayToolbar(mapPane, plasmid);
      toolbar.addClass("molbio-molecular-workbench-map-toolbar--concurrent");
      // Keep DOM order aligned with the visual toolbar order for Tab navigation.
      this.renderMapProjectionToggle(toolbar, plasmid, snapshot, effectiveProjection);
      const projectionToggle = toolbar.querySelector<HTMLElement>(".molbio-molecular-workbench-map-projection-toggle");
      if (projectionToggle) toolbar.insertBefore(projectionToggle, toolbar.firstChild);
      const displayButton = toolbar.querySelector<HTMLButtonElement>(":scope > .molbio-molecular-workbench-map-display-button")!;
      const displayPanel = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-display-panel")
        ?? this.renderMapDisplayPopover(toolbar);
      const layersSection = displayPanel.querySelector<HTMLElement>(':scope > [data-map-display-section="layers"]')!;
      const orientationSection = this.renderMapDisplaySection(displayPanel, "Orientation", "orientation");
      this.renderCircularRotationControls(orientationSection);
      if (layersSection) displayPanel.appendChild(layersSection);
      this.renderNarrowMapControlsMenu(toolbar, effectiveProjection);
      this.renderLinearMapViewportControls(toolbar);
      const linearZoomPill = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-linear-viewport-controls")!;
      this.renderCircularMapZoomPill(toolbar, mapPane);
      const circularZoomPill = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-circular-zoom-pill")!;
      const circularSlot = mapPane.createDiv({ cls: "molbio-map-slot--circular" });
      const linearSlot = mapPane.createDiv({
        cls: "molbio-molecular-workbench-map-linear-host molbio-map-slot--linear",
      });
      shell = {
        mapPane,
        toolbar,
        displayButton,
        displayPanel,
        orientationSection,
        layersSection,
        linearZoomPill,
        circularZoomPill,
        circularSlot,
        linearSlot,
        setupBanner: null,
        circularSignature: null,
        linearSignature: null,
        plasmid,
        snapshot,
      };
      this.concurrentMapShells.set(mapPane, shell);
      if (displayWasOpen) this.setMapDisplayOpen(displayButton, true);
      this.restoreMapDisplayFocus(toolbar, displayFocus);
    } else {
      mapPane.dataset.workbenchMapProjection = effectiveProjection;
      shell.plasmid = plasmid;
      shell.snapshot = snapshot;
      this.syncPersistentMapProjectionToggle(shell.toolbar, plasmid, effectiveProjection);
      if (previousPlasmid !== plasmid) {
        this.syncPersistentMapToolbarControls(shell.toolbar, plasmid);
      }
    }

    const activeShell = shell;
    const file = snapshot.file;
    const syncSetupBanner = (): void => {
      if (file && !plasmid.sequence) {
        if (!activeShell.setupBanner || !activeShell.setupBanner.isConnected || previousPlasmid !== plasmid) {
          activeShell.setupBanner?.remove();
          activeShell.setupBanner = mapPane.createDiv({ cls: "molbio-workbench-map-setup" });
          drawPlasmidSetupCard(activeShell.setupBanner, () => this.openAddSequence(this.currentWorkbenchSnapshot(snapshot) ?? snapshot), "length-only");
        }
      } else if (activeShell.setupBanner) {
        activeShell.setupBanner.remove();
        activeShell.setupBanner = null;
      }
    };

    const nextSignature = this.buildMapSlotSignature(mapPane, plasmid, initialMapPaneWidth);

    if (effectiveProjection === "linear") {
      if (shell.orientationSection.parentElement === shell.displayPanel) {
        if (shell.orientationSection.contains(mapPane.ownerDocument.activeElement)) {
          shell.displayButton.focus({ preventScroll: true });
        }
        shell.orientationSection.remove();
      }
      if (shell.circularZoomPill.parentElement === shell.toolbar) shell.circularZoomPill.remove();
      if (shell.linearZoomPill.parentElement !== shell.toolbar) shell.toolbar.appendChild(shell.linearZoomPill);
      this.syncLinearMapViewportControls(shell.linearZoomPill);
      shell.circularSlot.hidden = true;
      shell.linearSlot.hidden = false;
      const host = shell.linearSlot;
      const existingSurface = this.linearSchematicSurfaces.get(host);
      if (
        existingSurface
        && this.mapSlotSignatureMatches(shell.linearSignature, nextSignature, "linear")
        && host.querySelector("svg.molbio-linear-rmap-svg") !== null
      ) {
        const hidden = host.querySelector<SVGElement>("[data-hidden-feature-indexes]")?.dataset.hiddenFeatureIndexes;
        const range = this.selectedRangeForSelection();
        const selectedId = this.selectedFeatureIdForSelection();
        const needsBar = hidden?.split(",").some((index) => {
          const feature = plasmid.features[Number(index)];
          return feature && (workbenchFeatureId(feature, Number(index), plasmid.features) === selectedId
            || (range && featureRangesOverlap(feature, { start: range.startBp, end: range.endBp }, plasmid.length)));
        });
        if (needsBar) {
          this.renderWorkbenchLinearSchematicSurface(existingSurface);
        } else {
          this.applySchematicSelectionHighlightForHost(host, plasmid);
          this.updateFeatureVisibilityAffordances(host);
          if (this.hoveredFeatureKey !== null) this.applyHoveredFeatureKey(host);
        }
        this.revealSelectionOnLinearMaps(plasmid);
      } else {
        this.renderWorkbenchLinearSchematic(host, plasmid, { syncLinear: true });
        shell.linearSignature = nextSignature;
      }
      syncSetupBanner();
      return;
    }

    if (shell.orientationSection.parentElement !== shell.displayPanel) {
      shell.displayPanel.insertBefore(shell.orientationSection, shell.layersSection);
    }
    this.syncCircularRotationControls();
    if (shell.linearZoomPill.parentElement === shell.toolbar) shell.linearZoomPill.remove();
    if (shell.circularZoomPill.parentElement !== shell.toolbar) shell.toolbar.appendChild(shell.circularZoomPill);
    this.syncCircularMapZoomPills();
    shell.linearSlot.hidden = true;
    shell.circularSlot.hidden = false;
    const cachedCircular = this.circularMapHandles.find(
      (entry) => entry.owner === activeShell.circularSlot && entry.mode === "full",
    );
    if (cachedCircular && this.mapSlotSignatureMatches(shell.circularSignature, nextSignature, "circular")) {
      cachedCircular.handle.updateSelection(this.selectedFeatureIdForSelection(), this.activeRangeSelection());
      cachedCircular.handle.flushPendingInkRefresh?.();
      this.updateFeatureVisibilityAffordances(shell.circularSlot);
      if (this.hoveredFeatureKey !== null) this.applyHoveredFeatureKey(shell.circularSlot);
    } else {
      this.disposeCircularMapsIn(shell.circularSlot);
      shell.circularSlot.empty();
      // The full-pane Map tab uses the responsive renderer so Fit, bounded zoom,
      // pointer activation, and label density match the dedicated map surface.
      this.renderCircularPreview(shell.circularSlot, plasmid, "full", { syncLinear: true });
      shell.circularSignature = nextSignature;
    }
    syncSetupBanner();
  }

  private openAddSequence(snapshot: WorkbenchSnapshot): void {
    const live = this.currentWorkbenchSnapshot(snapshot);
    // Outside-block refreshes keep the same map and its buttons mounted.
    const targetSnapshot = live && snapshot.plasmid && live.plasmid === snapshot.plasmid ? live : snapshot;
    const { file, revision, source, plasmid } = targetSnapshot;
    if (!file || !revision) return;
    const block = plasmidBlockRanges(source).next().value;
    if (plasmid && !block) return;
    const target = { path: file.path, revision, openLine: block ? block.openLine : null };
    void import("./sequence-recovery-modal").then(({ SequenceRecoveryModal }) => {
      new SequenceRecoveryModal({ app: this.app, file, target }).open();
    }).catch((error) => notify.error("Add sequence", error));
  }

  private renderAddSequenceLink(parent: HTMLElement, snapshot: WorkbenchSnapshot, text: string, label = text): void {
    const button = parent.createEl("button", {
      cls: "molbio-add-sequence-link",
      text,
      attr: { type: "button", "aria-label": label },
    });
    button.addEventListener("click", () => this.openAddSequence(snapshot));
  }

  private renderMissingSequenceAction(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    if (!snapshot.file || !snapshot.plasmid || snapshot.plasmid.sequence) return;
    const line = parent.createDiv({ cls: "molbio-workbench-sequence-recovery" });
    this.renderAddSequenceLink(line, snapshot, "Add a sequence to this plasmid first.");
  }

  private mapDisplayFocusKey(mapPane: HTMLElement): string | null {
    const active = mapPane.ownerDocument.activeElement;
    if (!(active instanceof HTMLElement) || !mapPane.contains(active)) return null;
    if (active.classList.contains("molbio-molecular-workbench-map-display-button")) return "display";
    if (!active.closest(".molbio-molecular-workbench-map-display-panel")) return null;
    return active.getAttribute("aria-label") ?? active.getAttribute("data-workbench-action") ?? "display";
  }

  private restoreMapDisplayFocus(toolbar: HTMLElement, key: string | null): void {
    if (!key) return;
    const button = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-display-button");
    const panel = toolbar.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-display-panel");
    const match = key === "display" || !panel || panel.hidden
      ? null
      : Array.from(panel.querySelectorAll<HTMLElement>("button, select, input")).find((el) =>
        (el.getAttribute("aria-label") ?? el.getAttribute("data-workbench-action")) === key
        && !(el as HTMLButtonElement).disabled) ?? null;
    (match ?? button)?.focus({ preventScroll: true });
  }

  private concurrentCanvasLayoutKey(canvas: HTMLElement): string {
    const style = typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(canvas)
      : null;
    return [
      style?.gridTemplateColumns ?? "",
      style?.gridTemplateRows ?? "",
      Math.round(canvas.clientWidth),
      Math.round(canvas.clientHeight),
    ].join("|");
  }

  private captureWorkbenchMapFocus(): WorkbenchMapFocus | null {
    const active = this.contentEl.ownerDocument.activeElement;
    if (!(active instanceof Element)) return null;
    const mapPane = active.closest<HTMLElement>('[data-workbench-concurrent-view="map"]');
    if (!mapPane) return null;

    const navigation = active.closest<HTMLElement>("[data-map-navigation-action]");
    if (navigation?.dataset.mapNavigationAction) {
      return { kind: "navigation", action: navigation.dataset.mapNavigationAction };
    }
    const projection = active.closest<HTMLElement>("[data-map-projection]");
    if (projection?.dataset.mapProjection) {
      return { kind: "projection", projection: projection.dataset.mapProjection };
    }
    const linearViewport = active.closest<HTMLElement>("[data-linear-map-viewport-action]");
    if (linearViewport?.dataset.linearMapViewportAction) {
      return { kind: "linear-viewport", action: linearViewport.dataset.linearMapViewportAction };
    }
    const rotation = active.closest<HTMLElement>("[data-circular-map-rotation-action]");
    if (rotation?.dataset.circularMapRotationAction) {
      return { kind: "rotation", action: rotation.dataset.circularMapRotationAction };
    }
    const feature = active.closest<SVGElement>("[data-workbench-feature-id]");
    if (feature?.dataset.workbenchFeatureId) {
      return { kind: "feature", id: feature.dataset.workbenchFeatureId };
    }
    const restriction = active.closest<SVGElement>("[data-restrict-id]");
    if (restriction?.dataset.restrictId) {
      return { kind: "restriction", id: restriction.dataset.restrictId };
    }
    if (active.closest("svg.molbio-molecular-workbench-circular-svg")) {
      return { kind: "svg" };
    }
    return null;
  }

  private restorePendingWorkbenchMapFocus(): void {
    const pending = this.pendingWorkbenchMapFocus;
    if (!pending) return;
    const generation = this.refreshGeneration;
    const activeBeforeFrame = this.contentEl.ownerDocument.activeElement;
    this.pendingWorkbenchMapFocus = null;
    window.requestAnimationFrame(() => {
      if (generation !== this.refreshGeneration || !this.contentEl.isConnected) return;
      const active = this.contentEl.ownerDocument.activeElement;
      // A user may have moved focus while the source was loading. Only restore
      // the old map target when focus is still on the document/view shell.
      if (
        active !== activeBeforeFrame
        && active !== this.contentEl.ownerDocument.body
        && active !== this.contentEl
      ) return;
      const mapPane = this.contentEl.querySelector<HTMLElement>('[data-workbench-concurrent-view="map"]');
      if (!mapPane) return;
      let target: HTMLElement | SVGElement | null = null;
      if (pending.kind === "navigation") {
        target = Array.from(mapPane.querySelectorAll<HTMLElement>("[data-map-navigation-action]"))
          .find((el) => el.dataset.mapNavigationAction === pending.action) ?? null;
      } else if (pending.kind === "projection") {
        target = Array.from(mapPane.querySelectorAll<HTMLElement>("[data-map-projection]"))
          .find((el) => el.dataset.mapProjection === pending.projection) ?? null;
      } else if (pending.kind === "linear-viewport") {
        target = Array.from(mapPane.querySelectorAll<HTMLElement>("[data-linear-map-viewport-action]"))
          .find((el) => el.dataset.linearMapViewportAction === pending.action) ?? null;
      } else if (pending.kind === "rotation") {
        target = Array.from(mapPane.querySelectorAll<HTMLElement>("[data-circular-map-rotation-action]"))
          .find((el) => el.dataset.circularMapRotationAction === pending.action) ?? null;
      } else if (pending.kind === "feature") {
        target = Array.from(mapPane.querySelectorAll<SVGElement>("[data-workbench-feature-id][role=\"button\"]"))
          .find((el) => el.dataset.workbenchFeatureId === pending.id) ?? null;
      } else if (pending.kind === "restriction") {
        target = Array.from(mapPane.querySelectorAll<SVGElement>("[data-restrict-id][role=\"button\"]"))
          .find((el) => el.dataset.restrictId === pending.id) ?? null;
      } else {
        target = mapPane.querySelector<SVGElement>("svg.molbio-molecular-workbench-circular-svg");
      }
      target?.focus({ preventScroll: true });
    });
  }

  /** Render one registered linear-map surface. Map and Sequence can remain
   * mounted simultaneously, so each surface owns its own resize lifecycle. */
  private renderWorkbenchLinearSchematic(
    host: HTMLElement,
    plasmid: Plasmid,
    opts: { syncLinear?: boolean; fixedWidth?: number } = {},
  ): void {
    this.mapPlasmidByHost.set(host, plasmid);
    this.disposeLinearSchematic(host);
    host.empty();
    host.addClass("molbio-molecular-workbench-linear-schematic");
    const surface: WorkbenchLinearSchematicSurface = {
      mapPlasmid: projectMultipartMapParts(plasmid),
      host,
      plasmid,
      syncLinear: opts.syncLinear === true,
      fixedWidth: opts.fixedWidth ?? null,
      observer: null,
      resizeRaf: 0,
      restoreRaf: 0,
      scrollCleanup: null,
      resizeEndCleanup: null,
      containerWidth: 0,
      containerHeight: 0,
      renderedWidth: 0,
    };
    if (surface.fixedWidth === null) {
      surface.scrollCleanup = this.wireLinearMapViewportInput(surface);
    }
    this.linearSchematicSurfaces.set(host, surface);
    this.renderWorkbenchLinearSchematicSurface(surface);
    this.observeWorkbenchLinearSchematicResize(surface);
  }

  /**
   * Pointer and keyboard input for a full linear map, on its scrolling host so
   * it works over the whole pane, not just the drawn SVG (which the renderer
   * replaces on every settle and resize). The conventions match the circular
   * map (map-input.ts): pinch and Command/Control/Option-wheel zoom at the
   * pointer; a plain wheel pans a zoomed map; Space or middle-button drag pans;
   * double-click zooms in at the pointer; a background click or Escape clears
   * the selection; with the map focused, + / - / 0 (also with Command or
   * Control) zoom in, out and to Fit. Returns the cleanup.
   */
  private wireLinearMapViewportInput(surface: WorkbenchLinearSchematicSurface): () => void {
    const { host } = surface;
    const doc = host.ownerDocument;
    const ElementCtor = doc.defaultView?.Element ?? Element;
    // Focusable from a click (Escape, zoom keys) without adding a tab stop.
    if (!host.hasAttribute("tabindex")) host.setAttribute("tabindex", "-1");
    const spacePan = trackSpacePan(host, (held) => host.classList.toggle(MAP_GRAB_CLASS, held));
    /** Features, their names, cut ticks, name lists and other controls own their clicks. */
    const isControl = (target: EventTarget | null): boolean =>
      target instanceof ElementCtor
      && target !== host
      && (target.closest('[style*="cursor: pointer"], [role="button"], [data-feature-label-hit], [data-feature-id], [data-restrict-id], button, a, input, select, textarea') !== null
        || doc.defaultView?.getComputedStyle(target).cursor === "pointer");

    const onScroll = (): void => {
      this.keepLinearFragmentLabelsVisible(surface);
      if (this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN) return;
      this.captureLinearMapViewportCenter(surface);
      this.scheduleWorkbenchStatePersist();
    };
    const onWheel = (event: WheelEvent): void => {
      if (isMapZoomWheel(event)) {
        if (event.deltaY === 0) return;
        const factor = mapWheelZoomFactor(event);
        // At a zoom bound the wheel is left to the pane.
        if (Math.abs(clamp(this.linearMapZoom * factor, LINEAR_MAP_ZOOM_MIN, LINEAR_MAP_ZOOM_MAX) - this.linearMapZoom) < 0.001) return;
        event.preventDefault();
        event.stopPropagation();
        this.zoomLinearMapAt(surface, factor, event.clientX);
        return;
      }
      // At Fit the whole molecule shows: the wheel scrolls the pane.
      if (this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN || host.scrollWidth <= host.clientWidth) return;
      // Zoomed in, the map owns the wheel even at either end of the molecule:
      // handing it to the pane there would jump the page mid-gesture.
      event.preventDefault();
      // A zoomed linear map pans along the molecule for either wheel axis.
      const { dx, dy } = mapWheelPanDelta(event, host.clientWidth);
      const delta = dx + dy;
      if (delta === 0) return;
      host.scrollLeft = clamp(host.scrollLeft + delta, 0, host.scrollWidth - host.clientWidth);
      this.keepLinearFragmentLabelsVisible(surface);
    };

    // Space + drag and middle-button drag pan; they never start a selection.
    let pan: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
    let suppressClick = false;
    // Where the last press began: a drag released off the SVG clicks the host.
    let pressX = 0;
    let pressY = 0;
    const onPanMove = (event: MouseEvent): void => {
      if (!pan) return;
      const dx = event.clientX - pan.x;
      const dy = event.clientY - pan.y;
      if (!pan.moved && Math.abs(dx) <= 3 && Math.abs(dy) <= 3) return;
      pan.moved = true;
      event.preventDefault();
      host.scrollLeft = pan.left - dx;
      host.scrollTop = pan.top - dy;
    };
    const onPanEnd = (): void => {
      if (!pan) return;
      doc.removeEventListener("mousemove", onPanMove);
      doc.removeEventListener("mouseup", onPanEnd);
      host.classList.remove(MAP_PANNING_CLASS);
      // The click after a pan (or a Space + click: the hand tool) selects nothing.
      suppressClick = true;
      window.setTimeout(() => { suppressClick = false; }, 160);
      pan = null;
    };
    const onMouseDownCapture = (event: MouseEvent): void => {
      pressX = event.clientX;
      pressY = event.clientY;
      if (!(event.button === 1 || (event.button === 0 && spacePan.held()))) return;
      // Before the SVG's own handler, so no range selection starts.
      event.preventDefault();
      event.stopPropagation();
      host.focus({ preventScroll: true });
      pan = { x: event.clientX, y: event.clientY, left: host.scrollLeft, top: host.scrollTop, moved: false };
      host.classList.add(MAP_PANNING_CLASS);
      doc.addEventListener("mousemove", onPanMove);
      doc.addEventListener("mouseup", onPanEnd);
    };
    const onPointerDown = (event: PointerEvent): void => {
      // Escape and the zoom keys reach a clicked map; a control keeps its own focus.
      if (!isControl(event.target)) host.focus({ preventScroll: true });
    };
    const onClickCapture = (event: MouseEvent): void => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };
    const onClick = (event: MouseEvent): void => {
      if (event.button !== 0 || event.shiftKey || isControl(event.target)) return;
      // The end of a range drag (its click lands on the host when released
      // below the SVG) keeps the range it made.
      if (Math.abs(event.clientX - pressX) > 3 || Math.abs(event.clientY - pressY) > 3) return;
      // A click on empty map clears the selection, as on the circular map.
      if (this.selection) this.clearWorkbenchSelection({ syncLinear: surface.syncLinear });
    };
    const onDblClick = (event: MouseEvent): void => {
      if (isControl(event.target)) return;
      // One step in at the pointer, as the + control does; Option/Alt steps out.
      this.zoomLinearMapAt(surface, event.altKey ? 1 / 1.25 : 1.25, event.clientX, true);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || escapeClosedMenu(event)) return;
        if (!this.selection) return;
        event.preventDefault();
        event.stopPropagation();
        this.clearWorkbenchSelection({ syncLinear: surface.syncLinear });
        return;
      }
      const zoomKey = mapZoomKeyAction(event);
      if (!zoomKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (zoomKey === "fit") {
        this.fitLinearMapViewport();
        return;
      }
      this.updateLinearMapZoom(this.linearMapZoom * (zoomKey === "in" ? 1.25 : 1 / 1.25), { settleOnIdle: false });
      this.commitLinearMapZoom();
    };
    host.addEventListener("scroll", onScroll, { passive: true });
    host.addEventListener("wheel", onWheel, { passive: false });
    host.addEventListener("mousedown", onMouseDownCapture, true);
    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("click", onClickCapture, true);
    host.addEventListener("click", onClick);
    host.addEventListener("dblclick", onDblClick);
    host.addEventListener("keydown", onKeyDown);
    return () => {
      onPanEnd();
      spacePan.release();
      host.classList.remove(MAP_GRAB_CLASS);
      host.removeEventListener("scroll", onScroll);
      host.removeEventListener("wheel", onWheel);
      host.removeEventListener("mousedown", onMouseDownCapture, true);
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("click", onClickCapture, true);
      host.removeEventListener("click", onClick);
      host.removeEventListener("dblclick", onDblClick);
      host.removeEventListener("keydown", onKeyDown);
    };
  }

  /**
   * Zoom the full linear map by `factor`, keeping the base under `clientX`
   * under the pointer through the stretched preview and the rebuilt map.
   */
  private zoomLinearMapAt(
    surface: WorkbenchLinearSchematicSurface,
    factor: number,
    clientX: number,
    commit = false,
  ): void {
    const { host, mapPlasmid } = surface;
    const svg = host.querySelector<SVGSVGElement>(":scope > svg");
    const svgRect = svg?.getBoundingClientRect();
    let anchor: { bp: number; viewportX: number } | undefined;
    if (svgRect && svgRect.width > 0 && surface.renderedWidth > 0 && mapPlasmid.length > 0) {
      const x = clamp((clientX - svgRect.left) / svgRect.width, 0, 1) * surface.renderedWidth;
      anchor = {
        bp: clamp(linearMapXToBp(surface.renderedWidth, mapPlasmid.length, x), 1, mapPlasmid.length),
        viewportX: clientX - host.getBoundingClientRect().left - host.clientLeft,
      };
    }
    this.updateLinearMapZoom(this.linearMapZoom * factor, { settleOnIdle: !commit, anchor });
    if (commit) this.commitLinearMapZoom();
  }

  /** Scroll so the anchored base sits under the pointer on a map drawn `scale` times its rendered width. */
  private placeLinearMapZoomAnchor(
    surface: WorkbenchLinearSchematicSurface,
    anchor: { bp: number; viewportX: number },
    scale: number,
  ): void {
    const { host, mapPlasmid } = surface;
    const svg = host.querySelector<SVGSVGElement>(":scope > svg");
    if (!svg || surface.renderedWidth <= 0) return;
    // The SVG's left edge in the host's scrolled content (its padding).
    const svgLeft = svg.getBoundingClientRect().left - host.getBoundingClientRect().left - host.clientLeft + host.scrollLeft;
    const x = svgLeft + linearMapBpToX(surface.renderedWidth, mapPlasmid.length, anchor.bp) * scale;
    host.scrollLeft = clamp(x - anchor.viewportX, 0, Math.max(0, host.scrollWidth - host.clientWidth));
  }

  private renderWorkbenchLinearSchematicSurface(
    surface: WorkbenchLinearSchematicSurface,
    anchor = this.linearMapZoomAnchor,
  ): void {
    const { host, plasmid, syncLinear } = surface;
    const ownsFullViewport = surface.fixedWidth === null;
    if (ownsFullViewport && !this.committingLinearMapZoom && surface.renderedWidth > 0 && this.linearMapZoom > LINEAR_MAP_ZOOM_MIN) {
      this.captureLinearMapViewportCenter(surface);
    }
    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const sites = this.workbenchRestrictionSites(plasmid, enzymes);
    const containerWidth = surface.fixedWidth ?? this.measureWorkbenchLinearSchematicWidth(host);
    const width = surface.fixedWidth ?? Math.max(
      containerWidth,
      Math.round(containerWidth * this.linearMapZoom),
    );
    const hostClientHeight = host.clientHeight;
    const scrollbarGutterPx = ownsFullViewport ? Math.max(0, host.offsetWidth - host.clientWidth) : 0;
    surface.containerWidth = containerWidth;
    surface.containerHeight = hostClientHeight;
    surface.renderedWidth = width;
    const selectCut = (target: LinearMapRestrictionTarget): void => {
      // The map positions its tick at the cut and passes that display site
      // to this callback. Its target retains the original recognition span.
      this.applySelectedRange(
        {
          startBp: target.recognitionStart,
          endBp: target.recognitionEnd,
          strand: "both",
          source: "map-linear",
          kind: "restriction-site",
          label: target.enzymeName,
          restrictId: target.restrictId,
        },
        { syncLinear },
      );
    };
    const selectFeature = (feature: Feature, featureId?: string): void => {
      const groupId = multipartPartRecordId(feature);
      if (groupId) { this.openMultipartInspector(plasmid, groupId); return; }
      const match = featureId
        ? findSelectedFeature(plasmid, featureId)
        : findFeatureByIdentityForWorkbench(plasmid, feature);
      if (match) this.applySelectedFeature(match.id, { source: "map-linear", syncLinear });
    };
    renderLinearRestrictionMap(host, {
      plasmid: surface.mapPlasmid,
      enzymes,
      sites,
      width,
      deferInlineMapInk: true,
      showFragmentLengths: this.workbenchMapShowsDigest(),
      showSourceFeature: this.showSourceFeature(),
      primerSites: this.workbenchMapPrimerSites(plasmid),
      featureIdForIndex: (feature, index) => workbenchFeatureId(feature, index, surface.mapPlasmid.features),
      selectedFeatureId: this.selectedFeatureIdForSelection(),
      selectedRange: this.selectedRangeForSelection(),
      preserveFeatureNames: ownsFullViewport,
      // Reserve the header/restriction names and ruler; excess protected
      // annotations can grow vertically in the map's scrolling viewport.
      maxFeatureLanes: ownsFullViewport && hostClientHeight > 0 ? Math.max(1, Math.floor((hostClientHeight - 280) / 22)) : undefined,
      onFeatureClick: selectFeature,
      // "+N more" lists each feature past the lane cap with its span;
      // choosing one selects it like its glyph.
      onHiddenFeaturesOpen: (hidden, anchor) => {
        const menu = new Menu();
        for (const { feature, featureId } of hidden) {
          menu.addItem((item) => item
            .setTitle(`${feature.name || "Unnamed feature"} · ${feature.start}..${feature.end}`)
            .setIcon("tag")
            .onClick(() => selectFeature(feature, featureId)));
        }
        trackWorkbenchMenu(menu, anchor);
        const rect = anchor.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, anchor.ownerDocument);
        keepMenuAboveBar(menu, this.statusStripEl, { x: rect.left, y: rect.top - 4 });
      },
      onSelectRange: (startBp, endBp) => {
        this.applySelectedRange({
          startBp,
          endBp,
          strand: "both",
          source: "map-linear",
          kind: "range",
        }, { syncLinear });
      },
      onRangePreview: (range) => this.previewMapDragRange(range),
      // Shift + click or drag extends this selection (its host owns wheel zoom).
      selectionRange: () => this.selectedRangeForSelection(),
      onTickClick: (_site, target) => selectCut(target),
      // "+N names" lists each cut whose name did not fit, in cut order with
      // its position; choosing one selects that cut like its tick.
      combineHiddenNames: true,
      onHiddenNamesOpen: (hidden, anchor, features = []) => {
        const menu = new Menu();
        for (const { target } of hidden) {
          menu.addItem((item) => item
            .setTitle(`${target.enzymeName} at ${formatBp(target.cutPosition)}`)
            .setIcon("scissors")
            .onClick(() => selectCut(target)));
        }
        for (const { feature, featureId } of features) {
          menu.addItem((item) => item
            .setTitle(`${feature.name || "Unnamed feature"} · ${feature.start}..${feature.end}`)
            .setIcon("tag")
            .onClick(() => selectFeature(feature, featureId)));
        }
        trackWorkbenchMenu(menu, anchor);
        const rect = anchor.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, anchor.ownerDocument);
        keepMenuAboveBar(menu, this.statusStripEl, { x: rect.left, y: rect.top - 4 });
      },
    });
    // Reserve the scrollbar gutter at the end of a zoomed map so the final bases stay reachable.
    const svg = ownsFullViewport ? host.querySelector<SVGSVGElement>(":scope > svg") : null;
    if (svg) svg.style.marginInlineEnd = width > containerWidth ? `${scrollbarGutterPx}px` : "";
    markMultipartMapPartsReadOnly(host, surface.mapPlasmid);
    this.applySchematicSelectionHighlightForHost(host, plasmid);
    this.updateFeatureVisibilityAffordances(host);
    this.applyHoveredFeatureKey(host);
    this.updateMapSlotSignatureForElement(host, plasmid);
    if (ownsFullViewport) {
      if (host.clientWidth > 0) {
        if (surface.restoreRaf !== 0) {
          window.cancelAnimationFrame(surface.restoreRaf);
          surface.restoreRaf = 0;
        }
        this.applyLinearMapViewportPosition(surface, anchor);
      } else {
        this.restoreLinearMapViewportCenterSoon(surface, anchor);
      }
    }
  }

  private keepLinearFragmentLabelsVisible(surface: WorkbenchLinearSchematicSurface): void {
    const { host } = surface;
    if (host.clientWidth <= 0) return;
    const left = host.scrollLeft + 8;
    const right = host.scrollLeft + host.clientWidth - 8;
    host.querySelectorAll<SVGTextElement>("text.molbio-linear-rmap-frag-label[data-fragment-anchor-x]")
      .forEach((label) => {
        const anchor = Number(label.dataset.fragmentAnchorX);
        const halfWidth = Number(label.dataset.fragmentLabelWidth) / 2;
        if (!Number.isFinite(anchor) || !Number.isFinite(halfWidth)) return;
        const entersLeft = anchor - halfWidth < left && anchor + halfWidth > left;
        const entersRight = anchor + halfWidth > right && anchor - halfWidth < right;
        const next = entersLeft ? left + halfWidth : entersRight ? right - halfWidth : anchor;
        label.setAttribute("x", String(next));
      });
  }

  private measureWorkbenchLinearSchematicWidth(host: HTMLElement): number {
    const hostOuterWidth = host.clientWidth || host.getBoundingClientRect().width;
    const computed = typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(host)
      : null;
    const horizontalPadding = computed
      ? (Number.parseFloat(computed.paddingLeft) || 0) + (Number.parseFloat(computed.paddingRight) || 0)
      : 0;
    const hostWidth = Math.max(0, hostOuterWidth - horizontalPadding);
    const parent = host.parentElement;
    const parentWidth = parent?.clientWidth || parent?.getBoundingClientRect().width || 0;
    // "Fit" must mean the full molecule is actually visible, even when the
    // concurrent Map pane is compact beside Sequence. The renderer shrinks its
    // side bearings and fans names in two tiers, and "+N names" lists any that
    // still do not fit, so a 260 px pane draws the whole map without a
    // sideways scrollbar.
    return Math.max(120, Math.round(hostWidth || parentWidth || 900));
  }

  private observeWorkbenchLinearSchematicResize(surface: WorkbenchLinearSchematicSurface): void {
    if (typeof ResizeObserver === "undefined" || surface.fixedWidth !== null) return;
    let deferred = false;
    surface.observer = new ResizeObserver(() => {
      scheduleResize();
    });
    const scheduleResize = (): void => {
      if (!surface.host.isConnected || surface.host.hidden || this.linearSchematicSurfaces.get(surface.host) !== surface) return;
      if (surface.host.closest(".molbio-molecular-workbench-workspace")?.classList.contains("is-resizing")) {
        deferred = true;
        return;
      }
      if (surface.resizeRaf !== 0) return;
      surface.resizeRaf = window.requestAnimationFrame(() => {
        surface.resizeRaf = 0;
        if (!surface.host.isConnected || surface.host.hidden || this.linearSchematicSurfaces.get(surface.host) !== surface) return;
        if (surface.host.closest(".molbio-molecular-workbench-workspace")?.classList.contains("is-resizing")) {
          deferred = true;
          return;
        }
        const width = this.measureWorkbenchLinearSchematicWidth(surface.host);
        // Ignore sub-pixel/scrollbar jitter: rebuilding the SVG can change its
        // height and nudge the available width by 1px. The established linear
        // map resize path uses the same 4px deadband to prevent feedback loops.
        if (Math.abs(width - surface.containerWidth) < 4
          && Math.abs(surface.host.clientHeight - surface.containerHeight) < 22) return;
        this.renderWorkbenchLinearSchematicSurface(surface);
      });
    };
    const resizeTarget = surface.host.closest(".molbio-molecular-workbench-workspace") ?? this.contentEl;
    const onResizeEnd = (): void => {
      if (!deferred) return;
      deferred = false;
      scheduleResize();
    };
    resizeTarget.addEventListener("molbio:pane-resize-end", onResizeEnd);
    surface.resizeEndCleanup = () => {
      resizeTarget.removeEventListener("molbio:pane-resize-end", onResizeEnd);
    };
    surface.observer.observe(surface.host);
  }

  private disposeLinearSchematic(host: HTMLElement): void {
    const surface = this.linearSchematicSurfaces.get(host);
    if (!surface) return;
    surface.observer?.disconnect();
    if (surface.resizeRaf !== 0) {
      window.cancelAnimationFrame(surface.resizeRaf);
    }
    if (surface.restoreRaf !== 0) {
      window.cancelAnimationFrame(surface.restoreRaf);
    }
    surface.scrollCleanup?.();
    surface.resizeEndCleanup?.();
    this.linearSchematicSurfaces.delete(host);
  }

  private fullLinearMapSurfaces(): WorkbenchLinearSchematicSurface[] {
    return [...this.linearSchematicSurfaces.values()].filter((surface) =>
      surface.fixedWidth === null
      && surface.host.isConnected,
    );
  }

  private captureLinearMapViewportCenter(surface: WorkbenchLinearSchematicSurface): number | null {
    const { host, plasmid } = surface;
    const clientWidth = host.clientWidth;
    const scrollWidth = host.scrollWidth;
    if (plasmid.length <= 0 || clientWidth <= 0 || scrollWidth <= clientWidth + 1) {
      return this.linearMapCenterBp;
    }
    const centerPx = host.scrollLeft + clientWidth / 2;
    const fraction = clamp(centerPx / scrollWidth, 0, 1);
    const centerBp = Math.round(1 + fraction * Math.max(0, plasmid.length - 1));
    this.linearMapCenterBp = clamp(centerBp, 1, plasmid.length);
    return this.linearMapCenterBp;
  }

  private applyLinearMapViewportPosition(
    surface: WorkbenchLinearSchematicSurface,
    anchor: { bp: number; viewportX: number } | null,
  ): void {
    if (!surface.host.isConnected || this.linearSchematicSurfaces?.get(surface.host) !== surface) return;
    if (this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN) {
      surface.host.scrollLeft = 0;
      return;
    }
    if (anchor) {
      // The rebuilt map keeps the pointer's base where the preview had it.
      this.placeLinearMapZoomAnchor(surface, anchor, 1);
      this.captureLinearMapViewportCenter(surface);
      this.keepLinearFragmentLabelsVisible(surface);
      return;
    }
    const { host, plasmid } = surface;
    const centerBp = clamp(
      this.linearMapCenterBp ?? Math.ceil(plasmid.length / 2),
      1,
      Math.max(1, plasmid.length),
    );
    const fraction = plasmid.length <= 1 ? 0 : (centerBp - 1) / (plasmid.length - 1);
    const maxScroll = Math.max(0, host.scrollWidth - host.clientWidth);
    host.scrollLeft = clamp(
      fraction * host.scrollWidth - host.clientWidth / 2,
      0,
      maxScroll,
    );
    this.keepLinearFragmentLabelsVisible(surface);
    // A map shown again (its tab was hidden) catches up with a selection made meanwhile.
    if (this.snapshot?.plasmid) this.revealSelectionOnLinearMaps(this.snapshot.plasmid);
  }

  private restoreLinearMapViewportCenterSoon(
    surface: WorkbenchLinearSchematicSurface,
    anchor = this.linearMapZoomAnchor,
  ): void {
    if (surface.restoreRaf !== 0) window.cancelAnimationFrame(surface.restoreRaf);
    surface.restoreRaf = window.requestAnimationFrame(() => {
      surface.restoreRaf = 0;
      this.applyLinearMapViewportPosition(surface, anchor);
    });
  }

  /**
   * a selection made off the map (the sequence, the Features table, the rail) scrolls a zoomed linear map,
   * at once, to show it: centred, or from its start when wider than the view. A selection already in view, or made
   * on the linear map itself, leaves the map where it is.
   */
  private revealSelectionOnLinearMaps(plasmid: Plasmid): void {
    const selection = this.selection;
    if (selection === this.linearMapRevealedSelection) return;
    const feature = this.resolveSelectedFeature(plasmid)?.feature;
    const range = feature ? { startBp: feature.start, endBp: feature.end } : this.selectedRangeForSelection();
    if (!selection || !range || selection.source === "map-linear" || this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN) {
      this.linearMapRevealedSelection = selection;
      return;
    }
    if (this.pendingLinearMapZoom !== null) return;
    let shown = false;
    for (const surface of this.fullLinearMapSurfaces()) {
      const { host, mapPlasmid } = surface;
      const svg = host.querySelector<SVGSVGElement>(":scope > svg");
      if (!svg || host.clientWidth <= 0 || surface.renderedWidth <= 0) continue;
      shown = true;
      const svgLeft = svg.getBoundingClientRect().left - host.getBoundingClientRect().left - host.clientLeft + host.scrollLeft;
      const x = (bp: number): number => svgLeft + linearMapBpToX(surface.renderedWidth, mapPlasmid.length, bp);
      // A range across the origin shows from its start to the end of the molecule.
      const left = x(range.startBp);
      const right = x(range.endBp >= range.startBp ? range.endBp : mapPlasmid.length);
      const inset = 12;
      const view = { left: host.scrollLeft, right: host.scrollLeft + host.clientWidth };
      const fits = right - left <= host.clientWidth - 2 * inset;
      if (fits ? left >= view.left && right <= view.right : left <= view.left && right >= view.right) continue;
      const target = fits ? (left + right - host.clientWidth) / 2 : left - inset;
      host.scrollLeft = clamp(target, 0, Math.max(0, host.scrollWidth - host.clientWidth));
      this.captureLinearMapViewportCenter(surface);
      this.keepLinearFragmentLabelsVisible(surface);
    }
    if (shown) this.linearMapRevealedSelection = selection;
  }

  private updateLinearMapZoom(
    zoom: number,
    options: { settleOnIdle?: boolean; anchor?: { bp: number; viewportX: number } } = {},
    controlsRoot?: HTMLElement,
  ): void {
    const next = clamp(zoom, LINEAR_MAP_ZOOM_MIN, LINEAR_MAP_ZOOM_MAX);
    if (
      Math.abs(next - this.linearMapZoom) < 0.001
      && this.pendingLinearMapZoom === null
    ) return;
    // A pointer zoom keeps the base under the pointer; the pill's steps
    // and keys keep the selection (or the view's centre) in view.
    this.linearMapZoomAnchor = options.anchor ?? null;
    if (this.pendingLinearMapZoom === null && !options.anchor) {
      const plasmid = this.snapshot?.plasmid;
      const feature = plasmid ? this.resolveSelectedFeature(plasmid)?.feature : null;
      const range = this.selectedRangeForSelection();
      const start = feature?.start ?? range?.startBp;
      const end = feature?.end ?? range?.endBp;
      if (start !== undefined && end !== undefined) {
        this.linearMapCenterBp = Math.round((start + end) / 2);
      } else {
        for (const surface of this.fullLinearMapSurfaces()) {
          if (this.linearMapZoom > LINEAR_MAP_ZOOM_MIN) this.captureLinearMapViewportCenter(surface);
        }
      }
    }
    this.linearMapZoom = next;
    this.pendingLinearMapZoom = next;
    this.syncLinearMapViewportControls(controlsRoot);
    // A wheel or pinch gesture only stretches the drawn map each frame; the
    // map (every feature and cut site) is rebuilt once, when the gesture settles.
    if (this.linearMapZoomSettleTimer !== 0) {
      window.clearTimeout(this.linearMapZoomSettleTimer);
      this.linearMapZoomSettleTimer = 0;
    }
    if (options.settleOnIdle !== false) {
      this.linearMapZoomSettleTimer = window.setTimeout(() => {
        this.linearMapZoomSettleTimer = 0;
        this.commitLinearMapZoom();
      }, LINEAR_MAP_ZOOM_SETTLE_MS);
    }
    if (this.linearMapZoomRaf !== 0) return;
    this.linearMapZoomRaf = window.requestAnimationFrame(() => {
      this.linearMapZoomRaf = 0;
      if (this.pendingLinearMapZoom === null) return;
      for (const surface of this.fullLinearMapSurfaces()) {
        this.previewLinearMapZoom(surface);
      }
    });
  }

  /** Stretch the drawn map to the pending zoom's width, keeping its centre base in view. */
  private previewLinearMapZoom(surface: WorkbenchLinearSchematicSurface): void {
    const { host, plasmid } = surface;
    const svg = host.querySelector<SVGSVGElement>(":scope > svg");
    if (!svg || surface.renderedWidth <= 0 || surface.containerWidth <= 0) return;
    const width = Math.max(surface.containerWidth, Math.round(surface.containerWidth * this.linearMapZoom));
    const scale = width / surface.renderedWidth;
    svg.classList.add("is-zoom-previewed");
    svg.style.transform = Math.abs(scale - 1) < 0.001 ? "" : `scaleX(${scale.toFixed(4)})`;
    if (this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN) {
      host.scrollLeft = 0;
      return;
    }
    if (this.linearMapZoomAnchor) {
      this.placeLinearMapZoomAnchor(surface, this.linearMapZoomAnchor, scale);
      this.captureLinearMapViewportCenter(surface);
      return;
    }
    const centerBp = clamp(this.linearMapCenterBp ?? Math.ceil(plasmid.length / 2), 1, Math.max(1, plasmid.length));
    const fraction = plasmid.length <= 1 ? 0 : (centerBp - 1) / (plasmid.length - 1);
    host.scrollLeft = clamp(fraction * width - host.clientWidth / 2, 0, Math.max(0, width - host.clientWidth));
  }

  private commitLinearMapZoom(): void {
    if (this.linearMapZoomSettleTimer !== 0) {
      window.clearTimeout(this.linearMapZoomSettleTimer);
      this.linearMapZoomSettleTimer = 0;
    }
    if (this.linearMapZoomRaf !== 0) {
      window.cancelAnimationFrame(this.linearMapZoomRaf);
      this.linearMapZoomRaf = 0;
    }
    if (this.pendingLinearMapZoom === null) return;
    this.pendingLinearMapZoom = null;
    // The gesture kept this centre in view. A stretched preview's scroll
    // geometry is not the new map's, so do not let the rebuild re-capture it.
    const anchor = this.linearMapZoomAnchor;
    const centerBp = this.linearMapCenterBp;
    this.committingLinearMapZoom = true;
    try {
      for (const surface of this.fullLinearMapSurfaces()) {
        this.renderWorkbenchLinearSchematicSurface(surface);
      }
    } finally {
      this.committingLinearMapZoom = false;
    }
    if (!anchor) this.linearMapCenterBp = centerBp;
    // Each rebuilt surface applied or scheduled its scroll restore with the active anchor.
    this.linearMapZoomAnchor = null;
    this.scheduleWorkbenchStatePersist();
  }

  private cancelPendingMapGestures(): void {
    if (this.linearMapZoomRaf !== 0) {
      window.cancelAnimationFrame(this.linearMapZoomRaf);
      this.linearMapZoomRaf = 0;
    }
    if (this.linearMapZoomSettleTimer !== 0) {
      window.clearTimeout(this.linearMapZoomSettleTimer);
      this.linearMapZoomSettleTimer = 0;
    }
    this.pendingLinearMapZoom = null;
    this.linearMapZoomAnchor = null;
    if (this.circularRotationRaf !== 0) {
      window.cancelAnimationFrame(this.circularRotationRaf);
      this.circularRotationRaf = 0;
    }
    this.pendingCircularRotationDeg = null;
  }

  private fitLinearMapViewport(): void {
    if (this.linearMapZoomRaf !== 0) {
      window.cancelAnimationFrame(this.linearMapZoomRaf);
      this.linearMapZoomRaf = 0;
    }
    if (this.linearMapZoomSettleTimer !== 0) {
      window.clearTimeout(this.linearMapZoomSettleTimer);
      this.linearMapZoomSettleTimer = 0;
    }
    // A gesture that returned to Fit still shows its stretched preview.
    const changed = this.pendingLinearMapZoom !== null
      || this.linearMapZoom !== LINEAR_MAP_ZOOM_MIN
      || this.linearMapCenterBp !== null;
    this.pendingLinearMapZoom = null;
    this.linearMapZoomAnchor = null;
    this.linearMapZoom = LINEAR_MAP_ZOOM_MIN;
    this.linearMapCenterBp = null;
    if (!changed) return;
    for (const surface of this.fullLinearMapSurfaces()) {
      this.renderWorkbenchLinearSchematicSurface(surface);
    }
    this.syncLinearMapViewportControls();
    this.scheduleWorkbenchStatePersist();
  }

  private panLinearMapViewport(direction: -1 | 1): void {
    const surface = this.fullLinearMapSurfaces()[0];
    if (!surface || this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN) return;
    const delta = Math.max(120, surface.host.clientWidth * 0.72) * direction;
    const maxScroll = Math.max(0, surface.host.scrollWidth - surface.host.clientWidth);
    surface.host.scrollLeft = clamp(surface.host.scrollLeft + delta, 0, maxScroll);
    this.captureLinearMapViewportCenter(surface);
    this.scheduleWorkbenchStatePersist();
  }

  private centerLinearMapOnSelection(plasmid: Plasmid): void {
    const range = this.selectedRangeForSelection();
    if (!range) return;
    this.linearMapCenterBp = workbenchRangeCenterBp(range, plasmid.length, plasmid.topology);
    for (const surface of this.fullLinearMapSurfaces()) {
      this.restoreLinearMapViewportCenterSoon(surface, null);
    }
    this.scheduleWorkbenchStatePersist();
  }

  private disposeLinearSchematicsIn(root: HTMLElement): void {
    for (const host of [...this.linearSchematicSurfaces.keys()]) {
      if (host === root || root.contains(host)) this.disposeLinearSchematic(host);
    }
  }

  private disposeLinearSchematics(): void {
    for (const host of [...this.linearSchematicSurfaces.keys()]) {
      this.disposeLinearSchematic(host);
    }
  }

  /** Reflect the shared selection; repack only if a newly selected annotation
   * was hidden by the lane budget. Ordinary highlights reuse the SVG. */
  private updateMapSlotSignatureForElement(slotHost: HTMLElement, plasmid: Plasmid): void {
    const mapPane = slotHost.parentElement;
    if (!mapPane) return;
    const shell = this.concurrentMapShells?.get(mapPane);
    if (!shell) return;
    const signature = this.buildMapSlotSignature(mapPane, plasmid);
    if (shell.circularSlot === slotHost) shell.circularSignature = signature;
    else if (shell.linearSlot === slotHost) shell.linearSignature = signature;
  }

  private applySchematicSelectionHighlight(plasmid: Plasmid): void {
    for (const [host] of [...this.linearSchematicSurfaces]) {
      if (!host.isConnected) {
        this.disposeLinearSchematic(host);
        continue;
      }
      if (host.hidden) continue;
      const hidden = host.querySelector<SVGElement>("[data-hidden-feature-indexes]")?.dataset.hiddenFeatureIndexes;
      const range = this.selectedRangeForSelection();
      const selectedId = this.selectedFeatureIdForSelection();
      const needsBar = hidden?.split(",").some(index => {
        const feature = plasmid.features[Number(index)];
        return feature && (workbenchFeatureId(feature, Number(index), plasmid.features) === selectedId
          || (range && featureRangesOverlap(feature, { start: range.startBp, end: range.endBp }, plasmid.length)));
      });
      const surface = this.linearSchematicSurfaces.get(host);
      if (needsBar && surface) this.renderWorkbenchLinearSchematicSurface(surface);
      else this.applySchematicSelectionHighlightForHost(host, plasmid);
    }
    this.revealSelectionOnLinearMaps(plasmid);
  }

  private applySchematicSelectionHighlightForHost(host: HTMLElement, plasmid: Plasmid): void {
    const selectedFeature = this.resolveSelectedFeature(plasmid);
    const selectedFeatureId = selectedFeature?.id ?? null;
    const selectedRange = this.activeRangeSelection();
    host
      .querySelectorAll<SVGElement>(
        ".molbio-linear-rmap-feature, .molbio-linear-rmap-feature-label",
      )
      .forEach((g) => {
        const featureId = g.getAttribute("data-workbench-feature-id") ?? g.getAttribute("data-feature-id");
        const selected = selectedFeatureId !== null && featureId === selectedFeatureId;
        g.classList.toggle("is-selected", selected);
        // As on the circular map, the other annotations step back.
        g.classList.toggle("is-dimmed", selectedFeatureId !== null && !selected);
        if (g.getAttribute("role") === "button") {
          g.setAttribute("aria-pressed", String(selected));
          g.setAttribute("aria-selected", String(selected));
        }
      });
    host.querySelectorAll<SVGElement>(".molbio-linear-rmap-selection-overlay").forEach((el) => {
      el.remove();
    });
    host
      .querySelectorAll<SVGElement>(
        ".molbio-linear-rmap-tick, .molbio-linear-rmap-tick-label",
      )
      .forEach((el) => {
        const selected = selectedRange?.kind === "restriction-site"
          && linearRestrictionSchematicElementMatchesRange(el, selectedRange);
        el.classList.toggle("is-selected", selected);
        el.classList.toggle("is-highlighted", selected);
        if (el.classList.contains("molbio-linear-rmap-tick")) {
          el.setAttribute("aria-selected", String(selected));
          el.setAttribute("aria-pressed", String(selected));
        }
      });
    const svg = host.querySelector<SVGSVGElement>("svg.molbio-linear-rmap-svg");
    if (svg) applyInlineMapInk(svg);
    if (selectedFeature) {
      const { start, end } = selectedFeature.feature;
      this.renderLinearSchematicRangeSelection(host, plasmid, { startBp: start, endBp: end }, "feature");
    } else if (selectedRange) {
      this.renderLinearSchematicRangeSelection(host, plasmid, selectedRange, selectedRange.kind);
    }
  }

  private renderLinearSchematicRangeSelection(
    host: HTMLElement,
    plasmid: Plasmid,
    range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
    kind: string,
  ): void {
    const svg = host.querySelector<SVGSVGElement>("svg.molbio-linear-rmap-svg");
    if (!svg) return;
    // The map's own selection drawing, which its drag previews with.
    drawLinearMapSelection(svg, plasmid.length, range, rangeSegments(range, plasmid.length, plasmid.topology), kind);
  }

  /**
   * The in-flow zoom row reuses the map's navigation controls and keeps
   * `− Fit 1× +` above the sequence viewport. Every path still funnels through
   * `updateLinearZoom` for bounds, step and persistence.
   */
  private renderLinearZoomPill(parent: HTMLElement, _snapshot: WorkbenchSnapshot): void {
    const pill = parent.createDiv({
      cls: "molbio-map-navigation-controls molbio-molecular-workbench-linear-zoom-pill",
      attr: { role: "group" },
    });
    pill.setAttribute("aria-label", "Sequence base-row zoom");
    const makeButton = (action: string, label: string, text: string): HTMLButtonElement => {
      const button = pill.createEl("button", {
        cls: `molbio-map-navigation-button molbio-molecular-workbench-linear-zoom-${action}`,
        text,
        attr: {
          type: "button",
          "aria-label": label,
          "data-linear-zoom-action": action,
        },
      });
      return button;
    };
    makeButton("zoom-out", "Zoom sequence rows out", "−").addEventListener("click", () => {
      this.updateLinearZoom(this.linearZoom / LINEAR_ZOOM_FACTOR);
    });
    const reset = makeButton("reset", "Fit sequence rows to the default zoom", "");
    reset.addClass("molbio-map-navigation-reset");
    reset.setAttribute("aria-live", "polite");
    reset.createSpan({ cls: "molbio-map-navigation-fit-label", text: "Fit" });
    reset.createSpan({ cls: "molbio-map-navigation-scale" });
    reset.addEventListener("click", () => {
      this.updateLinearZoom(1);
    });
    makeButton("zoom-in", "Zoom sequence rows in", "+").addEventListener("click", () => {
      this.updateLinearZoom(this.linearZoom * LINEAR_ZOOM_FACTOR);
    });
    this.syncLinearZoomPill(pill);
  }

  private syncLinearZoomPill(target?: HTMLElement): void {
    const scaleText = formatZoomScale(this.linearZoom);
    const pills = target
      ? [target]
      : Array.from(this.contentEl.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-linear-zoom-pill"));
    pills
      .forEach((pill) => {
        const reset = pill.querySelector<HTMLButtonElement>('[data-linear-zoom-action="reset"]');
        const scale = pill.querySelector<HTMLElement>(".molbio-map-navigation-scale");
        if (scale) scale.setText(scaleText);
        if (reset) {
          reset.setAttribute(
            "aria-label",
            `Fit sequence rows to the default zoom (${scaleText})`,
          );
          // Deliberately NOT disabled at 1x: this button doubles as the zoom
          // readout, and a disabled button dims it to near-illegible.
          reset.classList.toggle("is-default", scaleText === "1×");
        }
        const out = pill.querySelector<HTMLButtonElement>('[data-linear-zoom-action="zoom-out"]');
        if (out) out.disabled = this.linearZoom <= LINEAR_ZOOM_MIN + 0.001;
        const inBtn = pill.querySelector<HTMLButtonElement>('[data-linear-zoom-action="zoom-in"]');
        if (inBtn) inBtn.disabled = this.linearZoom >= LINEAR_ZOOM_MAX - 0.001;
      });
  }

  /**
   * Rendered into the View popover (see the `extraViewControls` extension
   * point) rather than a dedicated chrome band. The visible label is
   * "Bases per line".
   */
  private renderLinearWrapControl(parent: HTMLElement, _snapshot: WorkbenchSnapshot, linearPane: HTMLElement): void {
    const wrap = parent.createDiv({ cls: "molbio-molecular-workbench-linear-control" });
    wrap.createSpan({ text: "Bases per line" });
    const select = document.createElement("select");
    select.className = "molbio-molecular-workbench-linear-wrap-select";
    select.setAttribute("aria-label", "Bases per line");
    select.setAttribute(
      "aria-description",
      "Auto-fit adapts bases per row to the available pane; fixed values keep rows static.",
    );
    select.dataset.fullText = "Auto-fit adapts bases per row to the available pane; fixed values keep rows static.";
    select.dataset.wrapMode = this.linearWrapMode;
    const autoOption = document.createElement("option");
    autoOption.value = LINEAR_WRAP_AUTO_VALUE;
    autoOption.textContent = `Auto-fit (${this.resolveAutoLinearWrap(linearPane)} bp)`;
    autoOption.selected = this.linearWrapMode === "auto";
    select.appendChild(autoOption);
    for (const value of LINEAR_WRAP_OPTIONS) {
      const option = document.createElement("option");
      option.value = String(value);
      option.textContent = `${value} bp`;
      option.selected = this.linearWrapMode === "manual" && value === this.linearWrap;
      select.appendChild(option);
    }
    select.addEventListener("change", () => {
      if (select.value === LINEAR_WRAP_AUTO_VALUE) {
        this.updateLinearWrapAuto(linearPane);
        select.dataset.wrapMode = this.linearWrapMode;
        return;
      }
      const next = Number.parseInt(select.value, 10);
      if (!LINEAR_WRAP_OPTIONS.includes(next as typeof LINEAR_WRAP_OPTIONS[number])) return;
      this.updateLinearWrap(next);
      select.dataset.wrapMode = this.linearWrapMode;
    });
    wrap.appendChild(select);
  }

  private updateLinearZoom(zoom: number): void {
    const next = landOnDefaultLinearZoom(this.linearZoom, clamp(zoom, LINEAR_ZOOM_MIN, LINEAR_ZOOM_MAX));
    if (Math.abs(next - this.linearZoom) < 0.001) return;
    const previousWrap = this.linearWrap;
    const plasmid = this.snapshot?.plasmid ?? null;
    const paintedCharWidth = this.linearAutoWrapHost
      ?.querySelector<HTMLCanvasElement>(".molbio-seq-canvas[data-char-width]")?.dataset.charWidth ?? null;
    const canvasRowsMounted = paintedCharWidth !== null;
    if (paintedCharWidth === null) {
      this.linearCanvasPitchBeforeZoom = null;
    } else if (paintedCharWidth !== this.linearCanvasPitchBeforeZoom?.charWidth) {
      this.linearCanvasPitchBeforeZoom = { charWidth: paintedCharWidth, fontSize: this.canvasRowFontSize() };
    }
    this.linearZoom = next;
    this.linearDomBasePitch = null;
    this.scheduleWorkbenchStatePersist();
    const autoWrapHost = this.linearAutoWrapHost;
    // Canvas rows repaint frames after a zoom, so their new letter width comes
    // from their font, not from the page. They re-wrap before the new letter size
    // reaches the page: it moves the rows, and the reader's place has to be read
    // from where they still are.
    if (canvasRowsMounted && this.linearWrapMode === "auto" && autoWrapHost?.isConnected) {
      this.updateLinearWrapAuto(autoWrapHost);
    }
    // Rows about to be replaced are not held: the re-wrap keeps the place itself.
    const rowsStay = this.linearSequenceHostEl?.isConnected
      && this.linearWrap === previousWrap
      && this.linearLayout?.options.wrap === previousWrap;
    const readingAnchor = rowsStay && this.pendingLinearViewportRestoreBp === null && !this.pendingLinearReveal
      ? this.captureSequenceReadingAnchor() : null;
    // DOM zoom also rescales the heights of virtual rows. Capture the place
    // before that happens, even when a bases line is available to hold.
    const readingPosition = rowsStay && plasmid && (this.linearWrapMode === "auto" || !readingAnchor)
      ? this.linearViewportPositionToKeep(plasmid)
      : null;
    this.linearPaneHandle?.updateZoom(next);
    this.syncLinearZoomPill();
    if (autoWrapHost?.isConnected) {
      if (this.linearWrapMode === "auto") {
        // DOM glyph metrics update synchronously, so keep the control responsive
        // immediately. The coalesced second measurement picks up a canvas that
        // has repainted since.
        if (!canvasRowsMounted) this.updateLinearWrapAuto(autoWrapHost, readingPosition);
        if (this.linearAutoWrapZoomRaf !== 0) window.cancelAnimationFrame(this.linearAutoWrapZoomRaf);
        this.linearAutoWrapZoomRaf = window.requestAnimationFrame(() => {
          this.linearAutoWrapZoomRaf = 0;
          if (autoWrapHost.isConnected && this.linearWrapMode === "auto") {
            this.lastAutoLinearWrapResolved = null;
            this.updateLinearWrapAuto(
              autoWrapHost,
              !this.linearViewportUserScrollIntent ? readingPosition : null,
            );
          }
        });
      } else {
        this.syncLinearWrapControl(autoWrapHost);
      }
    }
    if (this.linearWrap === previousWrap && this.linearSequenceHostEl?.isConnected) {
      if (readingAnchor) {
        this.linearViewportUserScrollIntent = false;
        this.holdSequenceReadingAnchor(readingAnchor);
      } else if (plasmid && readingPosition) {
        const scrollHost = this.linearSequenceHostEl;
        const rowEl = this.linearRowContainerForBp(readingPosition.bp, plasmid);
        if (rowEl) {
          const viewportRect = scrollHost.getBoundingClientRect();
          const rowRect = rowEl.getBoundingClientRect();
          if (viewportRect.height > 2 && rowRect.height > 0) {
            scrollHost.scrollTop += rowRect.top - viewportRect.top + Math.min(readingPosition.offsetPx, rowRect.height - 1);
          }
        }
      }
    }
  }

  private updateLinearWrap(wrap: number): void {
    if (!LINEAR_WRAP_OPTIONS.includes(wrap as typeof LINEAR_WRAP_OPTIONS[number])) return;
    this.linearWrapMode = "manual";
    this.scheduleWorkbenchStatePersist();
    this.pendingLinearAutoWrap = null;
    this.lastAutoLinearWrapResolved = null;
    if (this.linearAutoWrapHost?.isConnected) this.syncLinearWrapControl(this.linearAutoWrapHost);
    if (wrap === this.linearWrap) return;
    this.noteLinearReflow();
    this.queueLinearViewportRestore();
    this.linearWrap = wrap;
    this.linearPaneHandle?.updateWrap(wrap);
  }

  /** `placeToKeep` is the reader's place when it was read before the rows moved; without it the rows are read now. */
  private updateLinearWrapAuto(host: HTMLElement, placeToKeep: { bp: number; offsetPx: number } | null = null): void {
    const canvasPitch = host.querySelector<HTMLCanvasElement>(".molbio-seq-canvas[data-char-width]")?.dataset.charWidth ?? null;
    const canReuse = this.linearWrapMode === "auto"
      && this.linearAutoWrapViewportWidthPx !== null
      && this.linearAutoWrapViewportWidthPx === this.lastAutoLinearWrapWidthPx
      && this.linearZoom === this.lastAutoLinearWrapZoom
      && canvasPitch === this.lastAutoLinearWrapCanvasPitch
      && this.lastAutoLinearWrapResolved !== null;
    const next = canReuse
      ? this.lastAutoLinearWrapResolved!
      : this.resolveAutoLinearWrap(host);
    if (!canReuse) {
      this.lastAutoLinearWrapWidthPx = this.linearAutoWrapViewportWidthPx;
      this.lastAutoLinearWrapZoom = this.linearZoom;
      this.lastAutoLinearWrapCanvasPitch = canvasPitch;
      this.lastAutoLinearWrapResolved = next;
    }
    const wasManual = this.linearWrapMode === "manual";
    const wrapChanged = next !== this.linearWrap;
    this.linearWrapMode = "auto";
    if (wasManual || wrapChanged) this.scheduleWorkbenchStatePersist();
    if (wrapChanged) {
      this.noteLinearReflow();
      this.queueLinearViewportRestore(placeToKeep);
      this.linearWrap = next;
      // A quick step out and back asks for the rows that are still mounted: nothing is pending then,
      // and the wrap asked for in between never mounts to clear its own mark.
      this.pendingLinearAutoWrap = this.linearPaneHandle && this.linearLayout?.options.wrap !== next ? next : null;
      this.linearPaneHandle?.updateWrap(next);
    }
    this.syncLinearWrapControl(host, next);
  }

  /** Rows already on screen are about to re-wrap; their restore runs as soon as the new layout mounts. */
  private noteLinearReflow(): void {
    if (this.linearLayout && this.linearSequenceHostEl?.isConnected) this.linearViewportReflowPending = true;
  }

  private applyLinearAutoWrap(host: HTMLElement): void {
    if (this.linearWrapMode !== "auto") return;
    this.linearWrap = this.resolveAutoLinearWrap(host);
  }

  private resolveAutoLinearWrap(host: HTMLElement): number {
    const viewport = this.linearSequenceHostEl && host.contains(this.linearSequenceHostEl)
      ? this.linearSequenceHostEl
      : host.querySelector<HTMLElement>(".molbio-seq-container");
    const hasStashedWidth = Boolean(
      viewport
      && this.linearAutoWrapMeasuredViewport === viewport
      && typeof this.linearAutoWrapViewportWidthPx === "number"
      && this.linearAutoWrapViewportWidthPx > 0,
    );
    const width = hasStashedWidth
      ? this.linearAutoWrapViewportWidthPx!
      : this.measureLinearAutoWrapWidth(host, viewport);
    if (width <= 0) {
      return Number.isFinite(this.linearWrap) && this.linearWrap > 0
        ? this.linearWrap
        : DEFAULT_LINEAR_WRAP;
    }
    const canvas = host.querySelector<HTMLCanvasElement>(".molbio-seq-canvas[data-char-width]");
    const canvasPitch = Number.parseFloat(canvas?.dataset.charWidth ?? "");
    // Canvas rows paint one six-character coordinate prefix. DOM rows also
    // print an end number, so they budget its digits as well.
    // Budget for the renderer the pane uses, not for what is mounted now: a
    // remount has no canvas yet, so using the DOM budget on remount would shift
    // Auto-fit across tab switches.
    const canvasPainted = Number.isFinite(canvasPitch) && canvasPitch > 0;
    const canvasRows = canvasPainted || this.linearPaneUsesCanvasRows();
    let measuredBasePitch: number | undefined;
    const beforeZoom = this.linearCanvasPitchBeforeZoom;
    const awaitsRepaint = beforeZoom !== null
      && canvas?.dataset.charWidth === beforeZoom.charWidth
      && beforeZoom.fontSize !== this.canvasRowFontSize();
    if (canvasPainted && !awaitsRepaint) {
      measuredBasePitch = canvasPitch;
    } else if (canvasPainted) {
      // Painted before the last zoom: fitting to that width would cut off the
      // end of every row after a zoom in, and leave the pane part empty after
      // a zoom out.
      measuredBasePitch = this.canvasRowPitchBeforePaint(host) ?? canvasPitch;
    } else if (canvasRows) {
      // The same measurement the canvas makes once it paints, so the first
      // layout and the painted one agree on bases per row.
      measuredBasePitch = this.canvasRowPitchBeforePaint(host);
    } else {
      const fontSizeKey = this.workbenchSequenceFontSize();
      if (
        this.linearDomBasePitch !== null
        && Math.abs(this.linearDomBasePitch.zoom - this.linearZoom) < 0.001
        && this.linearDomBasePitch.fontSizeKey === fontSizeKey
      ) {
        measuredBasePitch = this.linearDomBasePitch.pitch;
      } else {
        this.linearDomBasePitch = null;
        const base = host.querySelector<HTMLElement>(".molbio-seq-base-char");
        const domPitch = base?.getBoundingClientRect().width;
        if (typeof domPitch === "number" && domPitch > 0) {
          measuredBasePitch = domPitch;
          this.linearDomBasePitch = {
            zoom: this.linearZoom,
            fontSizeKey,
            pitch: domPitch,
          };
        } else if (!base) {
          // No row to read yet: the first layout uses the letters' real width too,
          // or it could settle one step short of the rows that fit.
          measuredBasePitch = this.canvasRowPitchBeforePaint(host);
        }
      }
    }
    return resolveWorkbenchLinearAutoWrap({
      viewportWidthPx: width,
      zoom: this.linearZoom,
      basePitchPx: measuredBasePitch && measuredBasePitch > 0 ? measuredBasePitch : undefined,
      // Where nothing can be measured, estimate the pitch from the font size the rows will use.
      baseFontSizePx: this.workbenchSequenceFontSize(),
      fixedColumns: canvasRows ? 6 : workbenchTextRowFixedColumns(this.linearWrapPlasmidLength ?? this.snapshot?.plasmid?.length),
      fallback: NARROW_LINEAR_WRAP,
    });
  }

  /**
   * The sequence viewport's width. Before the viewport exists only the pane
   * can be measured; take off the gutter a mounted viewport showed (scrollbar,
   * padding), or the first layout is a few bases wider than the painted one.
   */
  private measureLinearAutoWrapWidth(host: HTMLElement, viewport: HTMLElement | null): number {
    const viewportWidth = viewport?.clientWidth || viewport?.getBoundingClientRect().width || 0;
    if (viewportWidth > 0) {
      const hostWidth = host.clientWidth;
      if (hostWidth > viewportWidth && hostWidth - viewportWidth < 80) {
        this.linearViewportInsetPx = hostWidth - viewportWidth;
      }
      return viewportWidth;
    }
    const hostWidth = host.clientWidth || host.getBoundingClientRect().width;
    return Math.max(0, hostWidth - this.linearViewportInsetPx);
  }

  /** The size canvas rows paint their letters at: the sequence font size times the zoom, as the pane sets it. */
  private canvasRowFontSize(): string {
    return `${(this.workbenchSequenceFontSize() * this.linearZoom).toFixed(1)}px`;
  }

  /**
   * The base pitch rows will report: `measureText("A")` in their font,
   * measured before any row paints. The weight and face are read from a mounted
   * row, as the painter reads them, or from the pane when none is mounted.
   * Undefined where 2D canvas is unavailable.
   */
  private canvasRowPitchBeforePaint(host: HTMLElement): number | undefined {
    const row = host.querySelector<HTMLElement>(".molbio-seq-canvas")?.closest<HTMLElement>(".molbio-seq-bases-line") ?? host;
    const style = host.ownerDocument.defaultView?.getComputedStyle(row);
    const family = sequenceCanvasFontFamily(style?.getPropertyValue("--font-monospace").trim() || style?.fontFamily || "monospace");
    const weight = style?.fontWeight && style.fontWeight !== "400" ? `${style.fontWeight} ` : "";
    try {
      this.canvasPitchProbe ??= host.ownerDocument.createElement("canvas").getContext("2d");
    } catch {
      this.canvasPitchProbe = null;
    }
    const context = this.canvasPitchProbe;
    if (!context) return undefined;
    context.font = `${weight}${this.canvasRowFontSize()} ${family}`;
    const pitch = context.measureText("A").width;
    return Number.isFinite(pitch) && pitch > 0 ? pitch : undefined;
  }

  /** Whether the linear pane paints canvas rows (the setting, the length, and reduced motion agree). */
  private linearPaneUsesCanvasRows(): boolean {
    const length = this.linearWrapPlasmidLength ?? this.snapshot?.plasmid?.length;
    const plugin = getMolBioPlugin<{ settings?: { useCanvasRenderer?: boolean } }>((this.app as any).plugins?.plugins);
    if (typeof length !== "number" || !shouldUseCanvasRendererForLength(length, plugin?.settings?.useCanvasRenderer === true)) return false;
    // linear-render paints DOM rows when reduced motion is requested.
    return !(typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  }

  private observeLinearAutoWrap(host: HTMLElement): void {
    this.disconnectLinearAutoWrapObserver();
    this.linearAutoWrapHost = host;
    if (typeof ResizeObserver === "undefined") return;
    let deferred = false;
    const scheduleAutoWrapUpdate = (): void => {
      if (this.linearAutoWrapResizeRaf !== 0) return;
      this.linearAutoWrapResizeRaf = window.requestAnimationFrame(() => {
        this.linearAutoWrapResizeRaf = 0;
        if (!host.isConnected) return;
        if (host.closest(".molbio-molecular-workbench-workspace")?.classList.contains("is-resizing")) {
          deferred = true;
          return;
        }
        // Keep the Auto option's forecast current even while a fixed wrap is
        // selected. Only Auto mode is allowed to change rendered row wrapping.
        if (this.linearWrapMode === "auto") {
          this.updateLinearWrapAuto(host);
        } else {
          this.syncLinearWrapControl(host);
        }
      });
    };
    this.linearAutoWrapResizeObserver = new ResizeObserver((entries) => {
      if (!host.isConnected) return;
      if (host.closest(".molbio-molecular-workbench-workspace")?.classList.contains("is-resizing")) {
        deferred = true;
        return;
      }
      for (const entry of entries) {
        const width = entry.contentRect?.width;
        if (typeof width === "number" && width > 0) {
          const target = entry.target as HTMLElement;
          if (
            target === this.linearAutoWrapViewport ||
            target === this.linearSequenceHostEl ||
            target?.classList?.contains("molbio-seq-container")
          ) {
            // contentRect excludes padding (.molbio-seq-container carries
            // 2px of padding-right) while the measuring path uses clientWidth;
            // a 2px narrower budget can flip the wrap by one column and force a
            // re-layout on every open. Layout is clean inside an observer
            // callback, so clientWidth is a free read here and matches exactly.
            this.linearAutoWrapViewportWidthPx = target.clientWidth || width;
            this.linearAutoWrapMeasuredViewport = target;
            // Keep the gutter for the pane-width fallback when a viewport
            // cannot be measured.
            const inset = host.clientWidth - this.linearAutoWrapViewportWidthPx;
            if (inset > 0 && inset < 80) this.linearViewportInsetPx = inset;
          }
        }
      }
      scheduleAutoWrapUpdate();
    });
    const resizeTarget = host.closest(".molbio-molecular-workbench-workspace") ?? this.contentEl;
    const onResizeEnd = (): void => {
      if (!deferred || !host.isConnected) return;
      deferred = false;
      this.linearAutoWrapViewportWidthPx = null;
      this.linearAutoWrapMeasuredViewport = null;
      scheduleAutoWrapUpdate();
    };
    resizeTarget.addEventListener("molbio:pane-resize-end", onResizeEnd);
    this.linearAutoWrapResizeEndCleanup = () => {
      resizeTarget.removeEventListener("molbio:pane-resize-end", onResizeEnd);
    };
    this.linearAutoWrapResizeObserver.observe(host);
    const viewport = host.querySelector<HTMLElement>(".molbio-seq-container");
    if (viewport) this.observeLinearAutoWrapViewport(viewport);
  }

  private observeLinearAutoWrapViewport(viewport: HTMLElement): void {
    if (!this.linearAutoWrapResizeObserver || viewport === this.linearAutoWrapViewport) return;
    this.clearLinearAutoWrapStash();
    if (this.linearAutoWrapViewport) this.linearAutoWrapResizeObserver.unobserve(this.linearAutoWrapViewport);
    this.linearAutoWrapViewport = viewport;
    this.linearAutoWrapResizeObserver.observe(viewport);
  }

  private syncLinearWrapControl(host: HTMLElement, resolvedWrap?: number): void {
    const select = host.querySelector<HTMLSelectElement>(".molbio-molecular-workbench-linear-wrap-select");
    if (!select) return;
    syncWorkbenchLinearAutoWrapSelect(select, {
      autoValue: LINEAR_WRAP_AUTO_VALUE,
      resolvedWrap: resolvedWrap ?? this.resolveAutoLinearWrap(host),
      mode: this.linearWrapMode,
      pendingWrap: this.pendingLinearAutoWrap,
    });
  }

  private confirmLinearAutoWrap(renderedWrap: number | undefined): void {
    if (this.pendingLinearAutoWrap === null || renderedWrap !== this.pendingLinearAutoWrap) return;
    this.pendingLinearAutoWrap = null;
    if (this.linearAutoWrapHost?.isConnected) {
      const resolvedWrap = this.linearWrapMode === "auto" ? this.linearWrap : undefined;
      this.syncLinearWrapControl(this.linearAutoWrapHost, resolvedWrap);
    }
  }

  private clearLinearAutoWrapStash(): void {
    this.linearAutoWrapViewportWidthPx = null;
    this.linearAutoWrapMeasuredViewport = null;
    this.lastAutoLinearWrapWidthPx = null;
    this.lastAutoLinearWrapZoom = null;
    this.lastAutoLinearWrapCanvasPitch = null;
    this.lastAutoLinearWrapResolved = null;
    this.linearCanvasPitchBeforeZoom = null;
  }

  private disconnectLinearAutoWrapObserver(): void {
    this.clearLinearAutoWrapStash();
    this.linearAutoWrapResizeEndCleanup?.();
    this.linearAutoWrapResizeEndCleanup = null;
    this.linearAutoWrapResizeObserver?.disconnect();
    this.linearAutoWrapResizeObserver = null;
    if (this.linearAutoWrapResizeRaf !== 0) {
      window.cancelAnimationFrame(this.linearAutoWrapResizeRaf);
      this.linearAutoWrapResizeRaf = 0;
    }
    if (this.linearAutoWrapZoomRaf !== 0) {
      window.cancelAnimationFrame(this.linearAutoWrapZoomRaf);
      this.linearAutoWrapZoomRaf = 0;
    }
    this.linearAutoWrapHost = null;
    this.linearAutoWrapViewport = null;
    this.pendingLinearAutoWrap = null;
  }

  private disconnectLinearOverviewRulerObserver(): void {
    this.linearOverviewRulerResizeObserver?.disconnect();
    this.linearOverviewRulerResizeObserver = null;
    if (this.linearOverviewRulerResizeRaf !== 0) {
      window.cancelAnimationFrame(this.linearOverviewRulerResizeRaf);
      this.linearOverviewRulerResizeRaf = 0;
    }
  }

  private renderLinearOverviewRuler(parent: HTMLElement, plasmid: Plasmid): void {
    this.disconnectLinearOverviewRulerObserver();
    parent.empty();
    delete parent.dataset.rulerTicksFingerprint;
    if (typeof ResizeObserver === "undefined") {
      renderWorkbenchSequenceOverviewRulerTicks(parent, plasmid.length);
    } else {
      let lastRenderedWidth = -1;
      let pendingWidth = 0;
      this.linearOverviewRulerResizeObserver = new ResizeObserver((entries) => {
        if (!parent.isConnected) return;
        const entry = entries[entries.length - 1];
        const nextWidth = entry?.contentRect?.width;
        if (typeof nextWidth === "number" && nextWidth > 0) {
          const rounded = Math.round(nextWidth);
          if (rounded !== lastRenderedWidth) {
            pendingWidth = nextWidth;
            if (this.linearOverviewRulerResizeRaf !== 0) return;
            this.linearOverviewRulerResizeRaf = window.requestAnimationFrame(() => {
              this.linearOverviewRulerResizeRaf = 0;
              if (!parent.isConnected) return;
              const width = pendingWidth;
              const nextRounded = Math.round(width);
              if (nextRounded === lastRenderedWidth) return;
              lastRenderedWidth = nextRounded;
              const currentPlasmid = this.snapshot?.plasmid ?? plasmid;
              renderWorkbenchSequenceOverviewRulerTicks(parent, currentPlasmid.length, width);
            });
          }
        }
      });
      this.linearOverviewRulerResizeObserver.observe(parent);
    }
    const featureLayer = parent.createDiv({ cls: "molbio-molecular-workbench-ruler-features" });
    for (const [yamlIndex, feature] of plasmid.features.entries()) {
      if (!this.showSourceFeature() && isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology)) continue;
      const featureId = workbenchFeatureId(feature, yamlIndex, plasmid.features);
      for (const segment of linearFeatureSegments(feature, plasmid.length)) {
        const label = `${feature.name || "Unnamed feature"} ${formatBpRange(feature.start, feature.end)}`;
        const bar = featureLayer.createEl("button", {
          cls: "molbio-molecular-workbench-ruler-feature",
          attr: {
            type: "button",
            "aria-label": `Select feature ${label}`,
          },
        });
        bar.dataset.featureId = featureId;
        // Same hover key the circular arcs + linear segments use (the
        // plasmid.features index === FeatureSegment.yamlIndex), so hovering this
        // ruler bar correlates across panes and bands the feature's bases.
        bar.dataset.featureKey = String(yamlIndex);
        bar.style.left = `${segment.left}%`;
        bar.style.width = `${segment.width}%`;
        bar.style.setProperty(
          "--molbio-workbench-ruler-feature-color",
          feature.color ?? `var(${colorVarForFeature(yamlIndex)})`,
        );
        bar.dataset.featureLabel = label;
      }
    }
    syncWorkbenchRulerFeatureKeyboard(featureLayer);
    this.updateLinearSelectionAffordances();
    this.updateFeatureVisibilityAffordances(parent);
  }

  private async mountWorkbenchLinearSequence(
    sequenceHost: HTMLElement,
    controlsHost: HTMLElement,
    snapshot: WorkbenchSnapshot,
    linearPane: HTMLElement,
  ): Promise<void> {
    const plasmid = snapshot.plasmid;
    if (!plasmid?.sequence) return;

    // The linear pane outlives a same-file in-place refresh (see
    // updateWorkbenchInPlace): these resolvers read the live snapshot instead
    // of the render-time captures below. During a normal mount the live
    // values ARE the render-time ones, so behaviour is unchanged there.
    const livePlasmid = (): Plasmid => {
      const live = this.snapshot;
      return live?.plasmid && live.file?.path === snapshot.file?.path ? live.plasmid : plasmid;
    };
    const liveSnapshot = (): WorkbenchSnapshot => {
      const live = this.snapshot;
      return live && live.file?.path === snapshot.file?.path ? live : snapshot;
    };

    const generation = ++this.linearRenderGeneration;
    this.linearPaneHandle = null;
    this.linearLayout = null;
    this.linearRendererSelectionApplied = false;
    this.linearSequenceCleanup?.();
    this.linearSequenceCleanup = null;
    // The DOM base-pitch memo is keyed on zoom + font-size key, so it stays
    // valid across remounts of the same view: keep it here (and in
    // disposeLinearSequence) instead of re-measuring on every rebuild. Zoom
    // changes null it in updateLinearZoom; theme/snippet swaps null it via the
    // workspace css-change listener; view teardown nulls it in onClose.
    sequenceHost.empty();
    controlsHost.empty();
    sequenceHost.createDiv({ cls: "molbio-molecular-workbench-linear-loading", text: "Rendering sequence…" });

    if (snapshot.file) this.pinsDrawnRev = pinStoreFor(this.app).rev(snapshot.file.path);
    const handle = await mountMolecularWorkbenchLinearPane({
      app: this.app,
      file: snapshot.file,
      plasmid,
      canvasPool: this.sequenceCanvasPool,
      initialPrimerSites: this.workbenchMapPrimerSites(plasmid),
      controlsHost,
      sequenceHost,
      wrap: this.linearWrap,
      resolveInitialWrap: () => {
        // The scrollport owns the scrollbar gutter. Measure it before the
        // first layout, so the observer agrees at the same width.
        this.applyLinearAutoWrap(linearPane);
        return this.linearWrap;
      },
      zoom: this.linearZoom,
      restrictionEnzymes: this.effectiveWorkbenchRestrictionEnzymes(),
      initialRestrictionSites: peekCachedRestrictionSites(
        plasmid.sequence,
        this.effectiveWorkbenchRestrictionEnzymes(),
        plasmid.topology,
      ) ?? (this.pendingFirstPaintPlasmid === plasmid ? [] : undefined),
      // Bases-per-line rides in the View popover instead of its own chrome band.
      // The renderer owns the popover, so it hands us a host element rather than
      // letting the Workbench reach into its DOM.
      extraViewControls: (host) => {
        if (generation !== this.linearRenderGeneration) return;
        this.renderLinearWrapControl(host, snapshot, linearPane);
        this.renderMapPrimerToggle(host, plasmid);
      },
      onSequenceHostReady: (host) => {
        if (generation !== this.linearRenderGeneration) return;
        this.linearViewportScrollCleanup?.();
        this.linearViewportScrollCleanup = null;
        if (host !== this.linearSequenceHostEl) {
          this.clearLinearAutoWrapStash();
        }
        this.linearSequenceHostEl = host;
        if (host) {
          this.observeLinearAutoWrapViewport(host);
          this.observeLinearViewportScrolling(host, plasmid);
        }
      },
      onLayoutRendered: (linearLayout) => {
        if (generation !== this.linearRenderGeneration) return;
        // A restriction refresh or older worker can finish after Auto-fit has
        // requested a newer wrap. Do not let that stale layout consume the
        // current reveal/viewport anchor or replace the authoritative layout.
        if (linearLayout.options.wrap !== this.linearWrap) return;
        this.linearLayout = linearLayout;
        this.confirmLinearAutoWrap(linearLayout.options.wrap);
        this.statusMetrics = statusMetricsForLayout(livePlasmid(), linearLayout);
        this.updateStatusStrip(liveSnapshot(), undefined, { selectionUpdate: true });
        const hadPendingReveal = this.pendingLinearReveal !== null;
        if (!hadPendingReveal) this.updateLinearSelectionAffordances();
        this.flushPendingLinearReveal();
        this.restorePendingLinearViewportAnchor(livePlasmid());
      },
      onRestrictionRowBuilt: (rowEl) => {
        // Rows built after the selection was marked (they came into view, or a
        // settled zoom repacked their names) get the selected site's marks too.
        if (generation !== this.linearRenderGeneration) return;
        if (this.selection?.kind !== "range" || this.selection.range.kind !== "restriction-site") return;
        if (this.selectedFeatureIdForSelection() !== null) return;
        this.updateLinearRestrictionSelectionAffordances(this.activeRangeSelection(), rowEl);
      },
      selectedRestrictionSiteId: () => {
        if (generation !== this.linearRenderGeneration) return null;
        if (this.selection?.kind !== "range" || this.selection.range.kind !== "restriction-site") return null;
        return this.selection.range.restrictId ?? null;
      },
      // The digest command reads this view's selected site, so the dialog opens with its enzyme chosen.
      selectedSiteDigest: () => {
        if (generation !== this.linearRenderGeneration || this.activeRangeSelection()?.kind !== "restriction-site") return null;
        const { file } = liveSnapshot();
        const enzyme = this.getDigestPreselectedEnzymes(file?.path)[0];
        return enzyme ? {
          enzyme,
          open: () => executeWorkbenchCommand(this.app, "simulate-digest", "Could not open Restriction digest.", { file, workbench: this }),
        } : null;
      },
      onTrackStateChange: (state) => {
        if (generation !== this.linearRenderGeneration) return;
        const prev = this.linearTrackState;
        this.linearTrackState = state;
        this.updateStatusStrip(liveSnapshot(), undefined, { selectionUpdate: true });
        if (!linearTrackStateEqualForRail(prev, state)) {
          this.updateInspectorRails();
        }
      },
      initialPins: snapshot.file ? pinStoreFor(this.app).get(snapshot.file.path) : null,
      onPinsChange: (change, shown, shape) => {
        if (generation !== this.linearRenderGeneration) return;
        const path = snapshot.file?.path;
        if (!path || this.currentFile?.path !== path) return;
        const store = pinStoreFor(this.app);
        const live = this.snapshot?.plasmid;
        // A renderer behind the note (a write in flight, a change not yet drawn, or an older sequence) cannot change its pins.
        if (
          this.workbenchWriteInFlightPaths.has(path) || this.renderedModifySerial !== this.noteModifySerial
          || (live && (live.length !== shape.length || live.topology !== shape.topology))
        ) {
          this.pinsDrawnRev = -1;
          return;
        }
        this.pinsWriting = true;
        try { if (!store.change(path, shape, change)) store.set(path, shown); } finally { this.pinsWriting = false; }
        this.pinsDrawnRev = store.rev(path);
        // The change landed on the note's own pins; a pane that showed others redraws them.
        if (!store.matches(path, shown)) void this.linearPaneHandle?.setPins(store.get(path));
      },
      // Deliberately omit `onWrapChange`: renderer callbacks also echo
      // programmatic Auto-fit updates and can arrive after an older worker
      // layout. The Workbench select is the sole owner of wrap mode and value;
      // `onLayoutRendered` confirms which worker result actually mounted.
      onSelectionChange: (sel, linearLayout, meta) => {
        if (generation !== this.linearRenderGeneration) return;
        if (this.suppressLinearSelectionEvents) return;
        if (sel) {
          this.linearRendererSelectionApplied = true;
        }
        if (sel && !meta?.featureDriven) {
          // The sequence renderer already paints pointer-drag previews on its
          // own animation-frame path. Return before even translating offsets
          // into a Workbench range; pointer-up emits one settled callback that
          // commits the complete selection below.
          if (meta?.transient) return;
          const range = selectedRangeFromLinearSelection(livePlasmid(), linearLayout, sel);
          if (range) {
            // Selection does not change the visible layout. Reuse its cached
            // start/end/length/GC metrics and update only the selected label;
            // recomputing statusMetricsForLayout would rescan the full visible
            // sequence on every click or completed drag.
            this.statusMetrics = {
              ...this.statusMetrics,
              selectedText: selectionStatusText(livePlasmid(), linearLayout, sel),
            };
            this.applySelectedRange(range, {
              syncLinear: false,
              skipLinearRenderer: true,
              deferPersistence: true,
            });
          }
        } else if (sel === null && !meta?.featureDriven) {
          this.linearRendererSelectionApplied = false;
          this.statusMetrics = { ...this.statusMetrics, selectedText: "none" };
          this.clearWorkbenchSelection({ syncLinear: false });
        }
      },
      onUserClearSelection: () => {
        if (generation !== this.linearRenderGeneration) return;
        this.linearRendererSelectionApplied = false;
        this.statusMetrics = statusMetricsForPlasmid(livePlasmid());
        this.clearWorkbenchSelection({ syncLinear: false });
      },
      onFeatureSelect: (feature, _source, yamlIndex) => {
        if (generation !== this.linearRenderGeneration) return;
        const match = findFeatureByIdentityForWorkbench(livePlasmid(), feature, yamlIndex);
        if (!match) return;
        this.applySelectedFeature(match.id, { source: "sequence", syncLinear: false, skipLinearRenderer: true });
      },
      onEditFeature: (feature, yamlIndex) => {
        if (generation !== this.linearRenderGeneration) return;
        this.openInlineFeatureEditorForEdit(snapshot, feature, yamlIndex);
      },
      onNudgeFeatureLinear: (feature, yamlIndex, boundary, delta) => {
        if (generation !== this.linearRenderGeneration) return;
        void this.handleDirectWorkbenchFeatureMutation(snapshot, feature, yamlIndex, {
          kind: "nudge",
          boundary,
          delta,
        });
      },
      onReverseFeatureStrand: (feature, yamlIndex) => {
        if (generation !== this.linearRenderGeneration) return;
        void this.handleDirectWorkbenchFeatureMutation(snapshot, feature, yamlIndex, {
          kind: "reverse-strand",
        });
      },
      onDuplicateFeature: (feature, yamlIndex) => {
        if (generation !== this.linearRenderGeneration) return;
        void this.handleDuplicateWorkbenchFeature(snapshot, feature, yamlIndex);
      },
      onChangeFeatureColor: (feature, yamlIndex, color) => {
        if (generation !== this.linearRenderGeneration) return;
        void this.handleDirectWorkbenchFeatureMutation(snapshot, feature, yamlIndex, {
          kind: "change-color",
          color,
        });
      },
      onDeleteFeature: (feature, yamlIndex) => {
        if (generation !== this.linearRenderGeneration) return;
        // Both renderer entry points confirm before invoking this callback:
        // the context menu uses an armed second click and the feature picker
        // uses the shared themed confirmation dialog.
        void this.handleDeleteWorkbenchFeature(snapshot, feature, yamlIndex, true);
      },
      onResizeFeature: (feature, yamlIndex, boundary, absolutePosition) => {
        if (generation !== this.linearRenderGeneration) return;
        void this.handleDirectWorkbenchFeatureMutation(snapshot, feature, yamlIndex, {
          kind: "resize",
          boundary,
          absolutePosition,
        });
      },
      onFeatureVisibilityChange: (detail) => {
        if (generation !== this.linearRenderGeneration) return;
        this.applyLinearAnnotationVisibility(detail);
      },
      onRestrictionSelect: (detail) => {
        if (generation !== this.linearRenderGeneration) return;
        if (!detail || typeof detail.position !== "number" || !detail.enzyme) return;
        // Clicking a restriction label/arrow selects the enzyme's RECOGNITION
        // span (not just the cut base) and highlights it in the sequence bases.
        // syncLinear:true routes through selectRangeInLinearWithoutRangeRewrite,
        // so the bases highlight without a jarring range re-layout.
        const hasRecognitionSpan =
          typeof detail.recognitionStart === "number" && typeof detail.recognitionEnd === "number";
        // Preserve the biological direction of an origin-wrapped recognition
        // span (for example length-1..4). Sorting these endpoints turns six
        // selected bases into almost the entire circular plasmid.
        const startBp = hasRecognitionSpan ? detail.recognitionStart as number : detail.position;
        const endBp = hasRecognitionSpan ? detail.recognitionEnd as number : detail.position;
        this.applySelectedRange({
          startBp,
          endBp,
          strand: "both",
          source: "sequence",
          kind: "restriction-site",
          label: detail.enzyme,
          restrictId: detail.restrictId,
        }, { syncLinear: true });
        // syncLinear already reveals startBp once (flushPendingLinearReveal); a second call would be a second reveal.
      },
      onPrimerSelect: (detail) => {
        if (generation !== this.linearRenderGeneration) return;
        this.applySelectedRange({
          startBp: detail.startBp,
          endBp: detail.endBp,
          strand: "both",
          source: "sequence",
          kind: "range",
          label: detail.primerName,
        }, { syncLinear: false });
      },
      onCreateFeature: (range) => {
        if (range) {
          this.openInlineFeatureEditorForRange(snapshot, {
            startBp: range.start,
            endBp: range.end,
            strand: "both",
            source: "sequence",
            kind: "range",
          });
          return;
        }
        this.openInlineFeatureEditorForCreate(snapshot);
      },
      // The selection the bar acts on is this view's agent selection, which
      // both dialogs read to prefill their target feature or range.
      onDesignPrimersFromSelection: () => {
        executeWorkbenchCommand(
          this.app,
          "design-primers",
          "Open a sequence-backed plasmid before designing primers.",
          { file: liveSnapshot().file, workbench: this },
        );
      },
      onPcrFromSelection: () => this.openPcrForSelection(),
      onAutoAnnotate: () => this.openAutoAnnotateModal(liveSnapshot()),
      getSelectionGeneration: () => this.sequenceSelectionGeneration,
      onApplySequenceEdit: (request, selectionGeneration) => {
        // The linear pane survives identical-block refreshes without a
        // remount, so the render-time snapshot can be stale here (its revision
        // would trip the staleness guard in handleWorkbenchSequenceEdit even
        // though the plasmid is unchanged). Resolve the live snapshot — same
        // plasmid object, current revision — exactly like the inline feature
        // editor entries do via currentWorkbenchSnapshot. The revision CAS
        // inside handleWorkbenchSequenceEdit still guards the write itself.
        const live = this.currentWorkbenchSnapshot(snapshot);
        if (!live) {
          notify.warn("Reload the plasmid note before editing its sequence.");
          return Promise.resolve();
        }
        return this.handleWorkbenchSequenceEdit(live, request, undefined, selectionGeneration);
      },
    });

    if (generation !== this.linearRenderGeneration || !sequenceHost.isConnected) {
      handle.cleanup();
      return;
    }
    this.linearPaneHandle = handle;
    // Pins that changed while the pane was mounting were not drawn to a pane that did not exist yet.
    if (snapshot.file && pinStoreFor(this.app).rev(snapshot.file.path) !== this.pinsDrawnRev) this.onPinsChanged(snapshot.file.path);
    // The first library read may finish while the async pane is mounting.
    handle.updatePrimerSites?.(this.workbenchMapPrimerSites(livePlasmid()));
    const readySites = peekCachedRestrictionSites(
      plasmid.sequence,
      this.effectiveWorkbenchRestrictionEnzymes(),
      plasmid.topology,
    );
    if (readySites) handle.updateRestrictionSites?.(readySites);
    handle.updateZoom(this.linearZoom);
    const renderedWrap = (this.linearLayout as LinearLayout | null)?.options.wrap;
    if (this.linearWrapMode === "auto" && renderedWrap !== this.linearWrap) {
      this.pendingLinearAutoWrap = this.linearWrap;
      if (this.linearAutoWrapHost?.isConnected) this.syncLinearWrapControl(this.linearAutoWrapHost, this.linearWrap);
    }
    handle.updateWrap(this.linearWrap);
    if (this.pendingLeafReadingAnchorRestore) this.restorePendingLinearViewportAnchor(livePlasmid());
    // Digest selections can arrive while the async linear pane is still
    // mounting. Replay the current Workbench enzyme set once the handle exists
    // so the circular and base-level sequence restriction overlays stay in sync.
    handle.updateRestrictionEnzymes(this.effectiveWorkbenchRestrictionEnzymes());
    this.linearSequenceCleanup = () => {
      handle.cleanup();
      if (this.linearPaneHandle === handle) this.linearPaneHandle = null;
    };
    this.restorePendingSequenceDomState(controlsHost);
    // Both history buttons stay mounted. aria-disabled keeps them focusable and preserves their tooltips.
    const viewBar = controlsHost.querySelector(".molbio-seq-viewbar");
    if (viewBar) {
      const undo = viewBar.createEl("button", { cls: "molbio-seq-viewbar-btn molbio-seq-undo-btn", attr: { type: "button" } });
      setIcon(undo, "undo-2");
      undo.addEventListener("click", () => { if (this.canUndo()) void this.handleUndo(); });
      this.sequenceUndoButton = undo;

      const redo = viewBar.createEl("button", { cls: "molbio-seq-viewbar-btn molbio-seq-redo-btn", attr: { type: "button" } });
      setIcon(redo, "redo-2");
      this.sequenceRedoButton = redo;
      this.syncSequenceHistoryButtons();
      if (this.pendingRedoFocusGeneration === this.refreshGeneration) {
        this.pendingRedoFocusGeneration = null;
        const doc = redo.ownerDocument;
        if (doc.activeElement === doc.body) redo.focus({ preventScroll: true });
      }
    }
    this.ensureLinearVisibleRowsMaterializedSoon();
  }

  private syncSequenceHistoryButtons(): void {
    const undo = this.sequenceUndoButton;
    const redo = this.sequenceRedoButton;
    if (!undo?.isConnected || !redo?.isConnected) return;
    const path = this.currentFile?.path;
    const stack = path ? this.getFeatureUndoStack() : null;
    const undoEntry = path ? stack?.peekUndo?.(path) : undefined;
    const redoEntry = path ? stack?.peekRedo?.(path) : undefined;
    undo.setAttribute("aria-disabled", String(!undoEntry));
    undo.setAttribute("aria-label", undoEntry ? `Undo: ${undoEntry.description} (Ctrl/Cmd+Z)` : "Nothing to undo");
    redo.setAttribute("aria-disabled", String(!redoEntry));
    redo.setAttribute("aria-label", redoEntry ? `Redo: ${redoEntry.description} (Ctrl/Cmd+Shift+Z)` : "Nothing to redo");
    // Bind the click to the entry named by the label until the next sync.
    redo.onclick = redoEntry ? () => {
      if (redo.isConnected && this.currentFile?.path === path) void this.queueRedo(redoEntry);
    } : null;
  }

  private restorePendingSequenceDomState(controlsHost: HTMLElement): void {
    const state = this.pendingSequenceDomState;
    if (!state) return;
    const input = controlsHost.querySelector<HTMLInputElement>(".molbio-seq-search-input");
    const regexButton = controlsHost.querySelector<HTMLButtonElement>(".molbio-seq-regex-btn");
    if (!input) return;
    this.pendingSequenceDomState = null;

    const currentRegexMode = regexButton?.getAttribute("aria-pressed") === "true";
    if (regexButton && currentRegexMode !== state.regexMode) regexButton.click();
    input.value = state.searchQuery;
    // Marked as a restore: the search bar reruns the query in place instead
    // of selecting and revealing its first match.
    input.dispatchEvent(new CustomEvent("input", { bubbles: true, detail: { restoring: true } }));
    if (state.hadFocus) focusWorkbenchSequenceInput(input, { preventScroll: true });
  }

  private renderMapPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    this.renderSequenceMapWorkspace(parent, snapshot, "map");
  }

  private renderMapProjectionToggle(
    parent: HTMLElement,
    plasmid: Plasmid,
    snapshot: WorkbenchSnapshot,
    effectiveProjection: WorkbenchMapProjection,
  ): void {
    const blockedDescription = plasmid.topology === "linear"
      ? parent.createSpan({
        cls: "molbio-sr-only molbio-molecular-workbench-map-projection-description",
        text: "Circular projection is unavailable because this construct is biologically linear.",
        attr: {
          id: `molbio-map-projection-description-${++workbenchProjectionDescriptionCounter}`,
        },
      })
      : null;
    const group = parent.createDiv({
      cls: "molbio-molecular-workbench-map-projection-toggle molbio-molecular-workbench-linear-mode-toggle",
      attr: { role: "group", "aria-label": "Map projection" },
    });
    if (blockedDescription) {
      group.setAttribute("aria-describedby", blockedDescription.id);
    }
    const createProjectionButton = (
      projection: WorkbenchMapProjection,
      label: string,
      iconName: string,
    ): void => {
      const topologyBlocked = projection === "circular" && plasmid.topology === "linear";
      const button = group.createEl("button", {
        cls: "molbio-molecular-workbench-linear-mode-btn",
        attr: {
          type: "button",
          "aria-pressed": effectiveProjection === projection ? "true" : "false",
          "aria-label": topologyBlocked
            ? "Circular projection unavailable because this construct is biologically linear"
            : `Show ${label.toLowerCase()} map`,
        },
      });
      button.dataset.mapProjection = projection;
      button.toggleClass("is-active", effectiveProjection === projection);
      button.disabled = topologyBlocked;
      if (topologyBlocked) {
        button.setAttribute("aria-describedby", blockedDescription?.id ?? "");
        button.dataset.fullText = "This construct is biologically linear.";
      }
      setIcon(button.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), iconName);
      // data-label feeds a hidden bold twin of the text (CSS), so the pressed weight does not widen the segment.
      button.createSpan({ text: label, attr: { "data-label": label } });
      button.addEventListener("click", (event) => {
        this.setMapProjection(projection, this.currentWorkbenchSnapshot(snapshot) ?? snapshot, { restoreProjectionFocus: event.detail === 0 });
      });
    };
    createProjectionButton("circular", "Circular", "circle");
    createProjectionButton("linear", "Linear", "git-commit-horizontal");
  }

  private renderCircularRotationControls(parent: HTMLElement): void {
    const group = parent.createDiv({
      cls: "molbio-molecular-workbench-map-viewport-controls molbio-molecular-workbench-map-rotation-controls",
      attr: { role: "group", "aria-label": "Circular map orientation" },
    });
    const makeButton = (
      action: string,
      label: string,
      icon: string,
      onClick: () => void,
    ): HTMLButtonElement => {
      const button = group.createEl("button", {
        cls: "molbio-molecular-workbench-map-viewport-button",
        attr: {
          type: "button",
          "aria-label": label,
          "data-full-text": label,
          "data-circular-map-rotation-action": action,
        },
      });
      setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
      button.addEventListener("click", onClick);
      return button;
    };
    makeButton("counterclockwise", "Rotate circular map counterclockwise 15 degrees", "rotate-ccw", () => {
      this.updateCircularRotation(this.circularRotationDeg - 15);
    });
    const orientation = document.createElement("input");
    orientation.type = "range";
    orientation.className = "molbio-molecular-workbench-map-rotation-input";
    orientation.min = "0";
    orientation.max = "355";
    orientation.step = "5";
    orientation.value = String(Math.round(this.circularRotationDeg / 5) * 5 % 360);
    orientation.setAttribute("aria-label", "Circular map orientation");
    orientation.setAttribute("aria-valuetext", `${Math.round(this.circularRotationDeg)} degrees clockwise`);
    orientation.addEventListener("input", () => {
      this.updateCircularRotation(Number.parseFloat(orientation.value), { settleOnIdle: false });
    });
    orientation.addEventListener("change", () => this.commitCircularRotation());
    group.appendChild(orientation);
    group.createSpan({
      cls: "molbio-molecular-workbench-map-rotation-readout",
      text: `${Math.round(this.circularRotationDeg)}°`,
      attr: { "aria-hidden": "true" },
    });
    makeButton("clockwise", "Rotate circular map clockwise 15 degrees", "rotate-cw", () => {
      this.updateCircularRotation(this.circularRotationDeg + 15);
    });
    const reset = makeButton("reset", "Reset circular map orientation", "locate-fixed", () => {
      this.updateCircularRotation(0);
    });
    // Show the text label inside the Display popover where there is room alongside the icon.
    reset.createSpan({ cls: "molbio-molecular-workbench-map-rotation-reset-text", text: "Reset" });
    reset.disabled = Math.abs(this.circularRotationDeg) < 0.001;
  }

  private updateCircularRotation(
    rotationDeg: number,
    options: { settleOnIdle?: boolean } = {},
  ): void {
    const next = normalizeWorkbenchRotationDeg(rotationDeg);
    if (Math.abs(next - this.circularRotationDeg) < 0.001) return;
    this.circularRotationDeg = next;
    this.pendingCircularRotationDeg = next;
    this.pendingCircularRotationSettle = options.settleOnIdle !== false;
    this.syncCircularRotationControls();
    if (this.circularRotationRaf === 0) {
      this.circularRotationRaf = window.requestAnimationFrame(() => {
        this.circularRotationRaf = 0;
        const pending = this.pendingCircularRotationDeg;
        const settle = this.pendingCircularRotationSettle;
        this.pendingCircularRotationDeg = null;
        if (pending == null || !this.hasOpened) return;
        // Rotate the drawn map only; each map solves its labels once the
        // gesture settles, or at once on slider release (commitCircularRotation).
        for (const entry of this.circularMapHandles) {
          if (entry.mode === "full" && entry.owner.isConnected) {
            entry.handle.previewRotation(pending, { settle });
          }
        }
        if (settle) this.scheduleWorkbenchStatePersist(320);
      });
    }
  }

  private commitCircularRotation(): void {
    if (this.circularRotationRaf !== 0) {
      window.cancelAnimationFrame(this.circularRotationRaf);
      this.circularRotationRaf = 0;
    }
    this.pendingCircularRotationDeg = null;
    for (const entry of this.circularMapHandles) {
      if (entry.mode === "full" && entry.owner.isConnected && !entry.owner.hidden) {
        entry.handle.updateRotation(this.circularRotationDeg);
        if (this.snapshot?.plasmid) this.updateMapSlotSignatureForElement(entry.owner, this.snapshot.plasmid);
      }
    }
    this.scheduleWorkbenchStatePersist();
  }

  private syncCircularRotationControls(): void {
    const rounded = Math.round(this.circularRotationDeg);
    this.contentEl
      .querySelectorAll<HTMLInputElement>(".molbio-molecular-workbench-map-rotation-input")
      .forEach((input) => {
        input.value = String(Math.round(this.circularRotationDeg / 5) * 5 % 360);
        input.setAttribute("aria-valuetext", `${rounded} degrees clockwise`);
      });
    this.contentEl
      .querySelectorAll<HTMLElement>(".molbio-molecular-workbench-map-rotation-readout")
      .forEach((readout) => readout.setText(`${rounded}°`));
    this.contentEl
      .querySelectorAll<HTMLButtonElement>('[data-circular-map-rotation-action="reset"]')
      .forEach((button) => {
        button.disabled = Math.abs(this.circularRotationDeg) < 0.001;
      });
  }

  /**
   * one zoom pill on both maps at every width, − / Fit / + as the circular map draws it; once zoomed the
   * middle shows the scale in Fit's place, still fitting on a click. Pan and Center on selection are in More map
   * controls; a focused map takes + - 0.
   */
  private renderMapZoomPill(
    parent: HTMLElement,
    cls: string,
    label: string,
    data: string,
    actions: Record<"zoom-out" | "fit" | "zoom-in", () => void>,
  ): HTMLElement {
    const pill = parent.createDiv({ cls: `molbio-molecular-workbench-map-zoom-pill ${cls}`, attr: { role: "group", "aria-label": label } });
    const make = (action: "zoom-out" | "fit" | "zoom-in", text: string, aria: string): HTMLButtonElement => {
      const button = pill.createEl("button", {
        cls: `molbio-map-navigation-button molbio-map-navigation-${action}`,
        text,
        attr: { type: "button", "aria-label": aria, [data]: action },
      });
      button.addEventListener("click", actions[action]);
      return button;
    };
    make("zoom-out", "−", "Zoom out");
    const fit = make("fit", "", "Fit to view");
    fit.addClass("molbio-map-navigation-reset");
    fit.setAttribute("aria-live", "polite");
    fit.createSpan({ cls: "molbio-map-navigation-fit-label", text: "Fit" });
    fit.createSpan({ cls: "molbio-map-navigation-scale" });
    make("zoom-in", "+", "Zoom in");
    return pill;
  }

  /** Show `scale` on a zoom pill; a step that reaches its bound hands focus to the other step, as the map's own does. */
  private syncMapZoomPill(pill: Element, scale: number, atMin: boolean, atMax: boolean): void {
    const fit = pill.querySelector<HTMLElement>(".molbio-map-navigation-reset");
    if (fit) updateMapZoomIndicator(fit, scale);
    const [out, zoomIn] = [".molbio-map-navigation-zoom-out", ".molbio-map-navigation-zoom-in"]
      .map((selector) => pill.querySelector<HTMLButtonElement>(selector));
    const active = pill.ownerDocument.activeElement;
    if (out) out.disabled = atMin;
    if (zoomIn) zoomIn.disabled = atMax;
    if (active === out && atMin && zoomIn && !atMax) zoomIn.focus({ preventScroll: true });
    if (active === zoomIn && atMax && out && !atMin) out.focus({ preventScroll: true });
  }

  private renderLinearMapViewportControls(parent: HTMLElement): void {
    const step = (factor: number) => () => {
      this.updateLinearMapZoom(this.linearMapZoom * factor, { settleOnIdle: false }, pill);
      this.commitLinearMapZoom();
    };
    const pill = this.renderMapZoomPill(parent, "molbio-molecular-workbench-map-linear-viewport-controls", "Linear map viewport",
      "data-linear-map-viewport-action", { "zoom-out": step(1 / 1.25), fit: () => this.fitLinearMapViewport(), "zoom-in": step(1.25) });
    this.syncLinearMapViewportControls(pill);
  }

  private syncLinearMapViewportControls(controlsRoot?: HTMLElement): void {
    // Keep caret updates out of the thousands of sequence row placeholders.
    const groups = Array.from(this.contentEl.getElementsByClassName("molbio-molecular-workbench-map-linear-viewport-controls"));
    if (controlsRoot && !groups.includes(controlsRoot)) groups.push(controlsRoot);
    for (const root of groups) {
      this.syncMapZoomPill(root, this.linearMapZoom, this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN, this.linearMapZoom >= LINEAR_MAP_ZOOM_MAX);
    }
  }

  /**
   * the companion map's row carries the circular map's pill (its pill on the drawing is hidden there; the
   * Map tab hides this one). Its steps press the drawing's own buttons, looked up each time: a redraw replaces them.
   */
  private renderCircularMapZoomPill(toolbar: HTMLElement, mapPane: HTMLElement): void {
    const press = (action: string) => () => mapPane
      .querySelector<HTMLButtonElement>(`.molbio-plasmid-container [data-map-navigation-action="${action}"]`)?.click();
    this.renderMapZoomPill(toolbar, "molbio-molecular-workbench-map-circular-zoom-pill", "Circular map zoom",
      "data-circular-map-zoom-action", { "zoom-out": press("zoom-out"), fit: press("reset"), "zoom-in": press("zoom-in") });
    this.syncCircularMapZoomPills();
  }

  private syncCircularMapZoomPills(): void {
    const scale = clampInteractiveMapScale(this.circularViewport.scale);
    for (const pill of Array.from(this.contentEl.getElementsByClassName("molbio-molecular-workbench-map-circular-zoom-pill"))) {
      this.syncMapZoomPill(pill, scale, clampInteractiveMapScale(scale / 1.25) === scale, clampInteractiveMapScale(scale * 1.25) === scale);
    }
  }

  private setMapProjection(
    projection: WorkbenchMapProjection,
    snapshot: WorkbenchSnapshot,
    opts: { restoreProjectionFocus?: boolean } = {},
  ): void {
    this.cancelPendingMapGestures();
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    if (plasmid.topology === "linear") {
      if (projection === "circular") {
        notify.warn("Circular projection is unavailable for a biologically linear construct.");
        return;
      }
      // Linear is the topology-forced effective projection, not a new display
      // preference for the next circular construct. If invoked from a metadata
      // section, return to the concurrent Sequence + Map canvas.
      if (!isSequenceMapWorkbenchTab(this.activeTab)) {
        this.activateWorkbenchTab("map", snapshot);
      } else {
        if (this.activeTab === "sequence" && this.sequenceMapCollapsed) {
          this.setSequenceMapCollapsed(false);
        }
        this.rerenderActiveConcurrentMapPane(snapshot);
      }
      if (opts.restoreProjectionFocus) this.focusMapProjectionButton(projection);
      return;
    }
    const changed = this.mapProjection !== projection;
    if (!changed && isSequenceMapWorkbenchTab(this.activeTab)) {
      if (this.activeTab === "sequence" && this.sequenceMapCollapsed) {
        this.setSequenceMapCollapsed(false);
      }
      return;
    }
    if (changed && projection === "linear" && this.linearMapCenterBp === null) {
      const range = this.selectedRangeForSelection();
      if (range) {
        this.linearMapCenterBp = workbenchRangeCenterBp(range, plasmid.length, plasmid.topology);
      }
    }
    this.mapProjection = projection;
    // The swatches follow the projection shown: only the circular map draws a primer for a feature.
    this.syncFeatureSwatchesWithMap();
    if (isSequenceMapWorkbenchTab(this.activeTab)) {
      if (this.activeTab === "sequence" && this.sequenceMapCollapsed) {
        this.setSequenceMapCollapsed(false, false);
      }
      this.rerenderActiveConcurrentMapPane(snapshot);
    } else {
      this.activateWorkbenchTab("map", snapshot);
    }
    if (opts.restoreProjectionFocus) this.focusMapProjectionButton(projection);
    this.persistWorkbenchState();
    if (changed) this.app.workspace.requestSaveLayout?.();
  }

  private rerenderActiveConcurrentMapPane(snapshot: WorkbenchSnapshot): void {
    const panel = this.tabPanelEls.get(this.activeTab);
    const mapPane = panel?.querySelector<HTMLElement>("[data-workbench-concurrent-view=\"map\"]");
    const plasmid = snapshot.plasmid;
    if (!mapPane || !plasmid) return;
    this.renderConcurrentMapPane(mapPane, plasmid, snapshot);
    this.ensureLinearVisibleRowsMaterializedSoon();
  }

  private focusMapProjectionButton(projection: WorkbenchMapProjection): void {
    this.contentEl
      .querySelector<HTMLButtonElement>(
        `.molbio-molecular-workbench-map-projection-toggle [data-map-projection="${projection}"]`,
      )
      ?.focus({ preventScroll: true });
  }

  private renderLinearMapPreview(parent: HTMLElement, plasmid: Plasmid): void {
    const header = parent.createDiv({ cls: "molbio-molecular-workbench-sync-map-header" });
    header.createEl("h3", { text: "Linear map" });
    this.renderToolbarButton(header, "Open linear map", "maximize-2", () => {
      if (!this.snapshot) return;
      this.setMapProjection("linear", this.snapshot);
    }, { actionId: "open-linear-map" });
    const host = parent.createDiv({
      cls: "molbio-molecular-workbench-linear-schematic molbio-molecular-workbench-linear-schematic--sync",
    });
    this.renderWorkbenchLinearSchematic(host, plasmid, { syncLinear: true, fixedWidth: 420 });
  }

  private effectiveMapProjection(plasmid: Plasmid | null | undefined): WorkbenchMapProjection {
    return resolveWorkbenchMapProjection(this.mapProjection, plasmid?.topology);
  }

  private descriptionTabContext(snapshot: WorkbenchSnapshot): WorkbenchEntityTabContext {
    return {
      app: this.app,
      file: snapshot.file,
      source: snapshot.source,
      plasmid: snapshot.plasmid!,
      onUpdated: () => this.isCurrentWorkbenchFile(snapshot.file) ? this.refreshFromFile(snapshot.file) : undefined,
    };
  }

  private trySyncMountedDescriptionPanel(panel: HTMLElement, snapshot: WorkbenchSnapshot): boolean {
    if (!snapshot.plasmid) return false;
    return syncMountedWorkbenchDescriptionPanel(panel, this.descriptionTabContext(snapshot));
  }

  private renderDescriptionPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const layout = this.renderWorkspaceLayout(parent);
    const main = layout.main;
    const unsavedDraft = this.pendingDescriptionDraft && snapshot.file?.path === this.pendingDescriptionDraft.filePath
      ? this.pendingDescriptionDraft.draft
      : null;
    this.pendingDescriptionDraft = null;
    renderWorkbenchDescriptionMain(main, {
      ...this.descriptionTabContext(snapshot),
      ...(unsavedDraft ? { unsavedDraft } : {}),
    });
    this.renderUtilityRail(layout.rail, snapshot);
  }

  private renderMetadataPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    let stopEvidence: (() => void) | undefined;
    const layout = this.renderWorkspaceLayout(parent, () => stopEvidence?.());
    const main = layout.main;
    stopEvidence = renderWorkbenchMetadataMain(main, {
      app: this.app,
      file: snapshot.file,
      source: snapshot.source,
      plasmid,
      onUpdated: () => this.isCurrentWorkbenchFile(snapshot.file) ? this.refreshFromFile(snapshot.file) : undefined,
    });
    this.renderUtilityRail(layout.rail, snapshot);
  }

  private renderRelevantItemsPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const layout = this.renderWorkspaceLayout(parent);
    const main = layout.main;
    main.addClass("molbio-molecular-workbench-main--relations");
    const shell = main.createDiv({ cls: "molbio-molecular-workbench-relations-shell" });
    const status = shell.createDiv();
    if (snapshot.file) void showChangedParent(this.app, snapshot.file.path, snapshot.source, status,
      (path) => findWorkbenchRelationFile(this.app, path));
    const body = shell.createDiv({ cls: "molbio-molecular-workbench-relations-body" });
    this.renderRelationsLoading(body, "Loading relevant items…");
    // An edit to the open note re-mounts this tab; keep the reader's filter,
    // sort, selection, and scroll from the table it replaces.
    const ownerPath = snapshot.file?.path ?? "";
    const inherited = this.relationsLive?.takeUiState(ownerPath) ?? null;
    let lastScrollTop = 0;
    body.addEventListener("scroll", () => { lastScrollTop = body.scrollTop; }, { passive: true });
    let renderedSignature: string | null = null;
    let loading = false;
    const load = (live: boolean, inheritedState: WorkbenchRelationsUiState | null = null): void => {
      const relationsKey = this.relationsKey(snapshot);
      loading = true;
      const relationsPromise = this.ensureRelations(snapshot);
      relationsPromise
        .then((relations) => {
          if (
            !body.isConnected
            || relationsKey !== this.relationsLoadKey
            || relationsPromise !== this.relationsLoadPromise
          ) return;
          // A commit elsewhere in the vault often leaves this neighborhood as it was.
          const signature = workbenchRelationsSignature(relations);
          if (live && signature === renderedSignature) return;
          const kept = live ? captureWorkbenchRelationsUiState(body) : inheritedState;
          this.renderRelevantItems(body, relations, snapshot);
          if (kept) restoreWorkbenchRelationsUiState(body, kept);
          renderedSignature = signature;
        })
        .catch((err) => {
          if (
            !body.isConnected
            || relationsKey !== this.relationsLoadKey
            || relationsPromise !== this.relationsLoadPromise
          ) return;
          if (!live || renderedSignature === null) this.renderRelationsError(body, err);
        })
        .finally(() => {
          loading = false;
          liveRefresh.loadSettled();
        });
    };
    // Subscribe before the first read so a commit landing mid-load is not missed.
    this.relationsLive?.dispose();
    const liveRefresh = this.relationsLive = new WorkbenchRelationsLiveRefresh<ConnectionsVaultFacts>({
      app: this.app,
      source: graphIndex,
      isDetached: () => !body.isConnected,
      isVisible: () => this.hasOpened
        && this.activeTab === "relevant-items"
        && (typeof body.isShown !== "function" || body.isShown()),
      refresh: () => {
        this.relationsLoadKey = null;
        this.relationsLoadPromise = null;
        load(true);
      },
      ownerPath,
      attachmentPaths: () => this.relationsAttachmentPaths,
      isLoading: () => loading,
      commitKey: (facts) => {
        const inputs = workbenchRelationsInputs(this.app, snapshot, facts);
        const projected = buildMolecularWorkbenchRelationsFromFacts(inputs);
        const paths = new Set(projected.relevantItems.map((item) => item.path));
        paths.add(ownerPath);
        for (const dep of workbenchRelationAttachmentPaths(this.app, inputs)) if (/\.md$/i.test(dep)) paths.add(dep);
        const relatedSources = (facts.sourceNotes ?? []).filter((note) => paths.has(note.path))
          .map((note) => [note.path, note.content ?? ""] as const).sort(([a], [b]) => a.localeCompare(b));
        return JSON.stringify([workbenchRelationsSignature(projected), relatedSources]);
      },
      // By the time a re-mount asks, this body is detached and reads scroll 0.
      captureUi: () => ({ ...captureWorkbenchRelationsUiState(body), bodyScrollTop: lastScrollTop }),
    });
    load(false, inherited);
    this.renderUtilityRail(layout.rail, snapshot);
  }

  private ensureRelations(snapshot: WorkbenchSnapshot): Promise<MolecularWorkbenchRelations> {
    const key = this.relationsKey(snapshot);
    if (this.relationsLoadKey === key && this.relationsLoadPromise) {
      return this.relationsLoadPromise;
    }
    this.relationsLoadKey = key;
    this.relationsAttachmentPaths = undefined;
    const promise = this.loadRelations(snapshot, (paths) => {
      if (this.relationsLoadPromise === promise) this.relationsAttachmentPaths = paths;
    });
    this.relationsLoadPromise = promise;
    return promise;
  }

  private relationsKey(snapshot: WorkbenchSnapshot): string {
    return `${this.refreshGeneration}:${snapshot.file?.path ?? ""}:${snapshot.source.length}`;
  }

  private async loadRelations(
    snapshot: WorkbenchSnapshot,
    registerAttachments?: (paths: ReadonlySet<string>) => void,
  ): Promise<MolecularWorkbenchRelations> {
    const file = snapshot.file;
    const targetPath = file?.path ?? "";
    let facts;
    try {
      facts = await graphIndex.getOrInit(this.app);
    } catch {
      facts = await collectVaultFacts(this.app);
    }
    const inputs = workbenchRelationsInputs(this.app, snapshot, facts);
    const { origins, verificationLinks: reviewLinks } = inputs;
    registerAttachments?.(workbenchRelationAttachmentPaths(this.app, inputs));
    // Each review row names its verdict by the freshness rule Connections uses.
    let fingerprints: ReadonlySet<string> | undefined;
    const evidenceHashes = await loadSangerReviewEvidenceHashes(this.app, reviewLinks.map((link) => link.path));
    const verificationLinks = reviewLinks.map((link) => ({ ...link,
      verdict: msaReviewVerdict(this.app, link.path, targetPath,
        () => fingerprints ??= sangerReferenceFingerprints(snapshot.source, targetPath), evidenceHashes) ?? undefined,
    }));
    const inventoryItems = file ? await collectWorkbenchInventoryItems(this.app) : [];
    const relations = buildMolecularWorkbenchRelationsFromFacts({
      ...inputs,
      verificationLinks,
      inventoryItems,
    });
    return resolveWorkbenchRelationNotes(this.app, relations, origins);
  }

  private renderRelationsLoading(parent: HTMLElement, text: string): void {
    parent.empty();
    const loading = parent.createDiv({ cls: "molbio-molecular-workbench-relations-loading" });
    const icon = loading.createSpan({ cls: "molbio-molecular-workbench-relations-loading-icon" });
    setIcon(icon, "loader-2");
    loading.createSpan({ text });
  }

  private renderRelationsError(parent: HTMLElement, err: unknown): void {
    parent.empty();
    const empty = parent.createDiv({ cls: "molbio-molecular-workbench-relations-empty" });
    const icon = empty.createSpan({ cls: "molbio-molecular-workbench-relations-empty-icon" });
    setIcon(icon, "circle-alert");
    empty.createEl("h4", { text: "Relationships could not be loaded" });
    empty.createDiv({
      cls: "molbio-molecular-workbench-empty-inline",
      text: err instanceof Error ? err.message : String(err),
    });
  }

  private renderRelevantItems(
    parent: HTMLElement,
    relations: MolecularWorkbenchRelations,
    snapshot: WorkbenchSnapshot,
  ): void {
    parent.empty();
    if (relations.importSource) {
      const { name, path } = relations.importSource;
      const source = parent.createDiv({ cls: "molbio-molecular-workbench-empty-inline", text: `Imported from ${path ? "" : name}` });
      if (path) {
        const link = source.createEl("a", { text: name, cls: "internal-link", attr: { role: "link", tabindex: "0" } });
        const open = (event: Event): void => {
          event.preventDefault();
          event.stopPropagation();
          void findWorkbenchRelationFile(this.app, path)
            .then((attachment) => {
              if (attachment) return revealWorkbenchFile(this.app, attachment);
              link.replaceWith(name);
            })
            .catch((err) => notify.error(`Open ${name}`, err));
        };
        link.addEventListener("click", open);
        link.addEventListener("keydown", (event) => {
          if (event.key === "Enter") open(event);
        });
      }
    }
    if (relations.relevantItems.some((item) => item.missingParent)) {
      parent.createDiv({
        cls: "molbio-molecular-workbench-empty-inline",
        text: "Restore the missing parent note or update its link in this note.",
      });
    }
    if (relations.relevantItems.length === 0) {
      this.renderRelationsEmpty(
        parent,
        // One line with the Link button beside it: no icon and no explainer, since the button names what to do.
        relations.importSource?.path ? "No other linked items." : "No linked items.",
        snapshot.file ? () => new WorkbenchRelationPicker(this.app, snapshot.file!).open() : undefined,
      );
      return;
    }

    const toolbar = parent.createDiv({ cls: "molbio-molecular-workbench-relevant-toolbar" });
    const filter = document.createElement("select");
    filter.setAttribute("aria-label", "Relevant item type filter");
    for (const [value, label] of workbenchRelationTypeFilterOptions(relations.relevantItems)) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      filter.appendChild(option);
    }
    toolbar.appendChild(filter);
    if (snapshot.file) {
      const linkButton = toolbar.createEl("button", {
        text: "Link…", cls: "molbio-molecular-workbench-relevant-bulk-btn", attr: { type: "button" },
      });
      linkButton.addEventListener("click", () => new WorkbenchRelationPicker(this.app, snapshot.file!).open());
    }

    const searchWrap = toolbar.createDiv({ cls: "molbio-molecular-workbench-relevant-search" });
    setIcon(searchWrap.createSpan(), "search");
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "Search";
    search.setAttribute("aria-label", "Search relevant items");
    searchWrap.appendChild(search);
    const count = toolbar.createSpan({ cls: "molbio-molecular-workbench-relevant-count" });

    // Bulk-actions toolbar (right-aligned; revealed only when ≥1 row is selected).
    const bulk = toolbar.createDiv({ cls: "molbio-molecular-workbench-relevant-bulk" });
    bulk.hidden = true;
    const bulkCount = bulk.createSpan({ cls: "molbio-molecular-workbench-relevant-bulk-count" });
    const bulkOpen = bulk.createEl("button", { cls: "molbio-molecular-workbench-relevant-bulk-btn", attr: { type: "button" }, text: "Open" });
    const bulkCopy = bulk.createEl("button", { cls: "molbio-molecular-workbench-relevant-bulk-btn", attr: { type: "button" }, text: "Copy paths" });
    const bulkClear = bulk.createEl("button", { cls: "molbio-molecular-workbench-relevant-bulk-btn", attr: { type: "button" }, text: "Clear" });
    const bulkStatus = bulk.createSpan({
      cls: "molbio-molecular-workbench-relevant-bulk-status",
      attr: { role: "status", "aria-live": "polite" },
    });

    type RelevantRow = { el: HTMLElement; item: WorkbenchRelationItem; check: HTMLInputElement };
    const COLS = ["Item", "Type", "Relation", "Found in"];
    const cellText = (item: WorkbenchRelationItem, col: number): string => {
      switch (col) {
        case 1: return relationTypeLabel(item.type);
        case 2: return workbenchReferenceLabel(item);
        case 3: return item.sources.join(", ");
        default: return item.title;
      }
    };

    const table = parent.createDiv({ cls: "molbio-molecular-workbench-relevant-table" });
    const head = table.createDiv({ cls: "molbio-molecular-workbench-relevant-row molbio-molecular-workbench-relevant-row--head" });

    const selectAllCell = head.createDiv({ cls: "molbio-molecular-workbench-relevant-check" });
    const selectAll = selectAllCell.createEl("input", { attr: { type: "checkbox", "aria-label": "Select all relevant items" } });

    let sort: { col: number; dir: "asc" | "desc" } | null = null;
    const headButtons: HTMLButtonElement[] = [];
    COLS.forEach((label, col) => {
      const th = head.createEl("button", {
        cls: "molbio-molecular-workbench-relevant-th",
        attr: { type: "button", "aria-label": `Sort by ${label}`, "aria-pressed": "false" },
      });
      th.createSpan({ text: label });
      th.createSpan({ cls: "molbio-molecular-workbench-relevant-sort-caret" });
      th.addEventListener("click", () => {
        sort = sort && sort.col === col
          ? (sort.dir === "asc" ? { col, dir: "desc" } : null)
          : { col, dir: "asc" };
        applySort();
      });
      headButtons.push(th);
    });

    const rows: RelevantRow[] = [];
    for (const item of relations.relevantItems) {
      const row = table.createDiv({
        cls: "molbio-molecular-workbench-relevant-row molbio-molecular-workbench-relevant-row--item",
      });
      row.dataset.fullText = `${item.title}\n${item.path}`;
      row.dataset.path = item.path;
      if (item.primerRecord) row.dataset.relationKey = item.id;
      row.dataset.type = item.type;
      row.dataset.search = [
        item.title,
        item.type,
        item.relation,
        item.references.join(" "),
        item.sources.join(" "),
        item.path,
        // The words the row shows are searchable too ("made from this").
        relationTypeLabel(item.type),
        workbenchReferenceLabel(item),
      ].join(" ").toLowerCase();

      const checkCell = row.createDiv({ cls: "molbio-molecular-workbench-relevant-check" });
      const check = checkCell.createEl("input", { attr: { type: "checkbox", "aria-label": `Select ${item.title}` } });
      check.disabled = item.missingParent === true;
      check.addEventListener("click", (event) => event.stopPropagation());
      check.addEventListener("change", () => updateSelection());

      const open = (): void => { void this.openWorkbenchRelationItem(item); };
      const title = row.createEl(item.missingParent ? "span" : "button", {
        cls: "molbio-molecular-workbench-relevant-title",
        attr: item.missingParent ? undefined : { type: "button", "aria-label": `Open ${item.title}` },
      });
      setIcon(title.createSpan({ cls: "molbio-molecular-workbench-relation-icon" }), relationIconForType(item.type, item.verdict));
      title.createSpan({ text: item.title });
      if (item.missingParent) {
        row.classList.add("is-missing-parent");
      } else {
        title.addEventListener("click", (event) => {
          event.stopPropagation();
          open();
        });
        row.addEventListener("click", (event) => {
          if (isInteractiveRelevantRowTarget(event.target)) return;
          open();
        });
      }
      row.createSpan({ cls: "molbio-molecular-workbench-relevant-type", text: relationTypeLabel(item.type) });
      row.createSpan({ cls: "molbio-molecular-workbench-relevant-ref", text: workbenchReferenceLabel(item) });
      row.createSpan({ cls: "molbio-molecular-workbench-relevant-source", text: item.sources.join(", ") });

      rows.push({ el: row, item, check });
    }

    const filteredEmpty = parent.createDiv({
      cls: "molbio-molecular-workbench-relevant-filter-empty",
      text: "No relevant items match the current filter.",
    });
    filteredEmpty.hidden = true;

    const selectableRows = (): RelevantRow[] => rows.filter((r) => !r.el.hidden && !r.check.disabled);
    const selectedRows = (): RelevantRow[] => rows.filter((r) => r.check.checked && !r.el.hidden);

    const updateSelection = (): void => {
      const selected = selectedRows();
      bulk.hidden = selected.length === 0;
      bulkCount.setText(`${selected.length} selected`);
      const visible = selectableRows();
      selectAll.disabled = visible.length === 0;
      selectAll.checked = visible.length > 0 && visible.every((r) => r.check.checked);
      selectAll.indeterminate = selected.length > 0 && !selectAll.checked;
      for (const r of rows) r.el.toggleClass("is-selected", r.check.checked && !r.el.hidden);
    };

    selectAll.addEventListener("change", () => {
      const target = selectAll.checked;
      for (const r of selectableRows()) r.check.checked = target;
      updateSelection();
    });
    bulkOpen.addEventListener("click", () => {
      for (const r of selectedRows()) void this.openWorkbenchRelationItem(r.item);
    });
    bulkCopy.addEventListener("click", viewAction("Copy paths", async () => {
      const selected = selectedRows();
      if (selected.length === 0) return;
      const clipboardNavigator = this.getClipboardNavigator();
      if (!clipboardNavigator.clipboard?.writeText) {
        notify.copyFailed("no-api");
        return;
      }
      bulkCopy.disabled = true;
      try {
        const paths = [...new Set(selected.map((r) => r.item.path))];
        await clipboardNavigator.clipboard.writeText(paths.join("\n"));
        bulkCopy.setText("Copied ✓");
        bulkStatus.setText(`Copied ${paths.length} path${paths.length === 1 ? "" : "s"}`);
        window.setTimeout(() => bulkCopy.setText("Copy paths"), 1200);
        window.setTimeout(() => bulkStatus.setText(""), 1800);
      } catch {
        bulkStatus.setText("Copy failed");
        notify.copyFailed("manual");
      } finally {
        bulkCopy.disabled = false;
      }
    }));
    bulkClear.addEventListener("click", () => {
      for (const r of rows) r.check.checked = false;
      updateSelection();
    });

    const applySort = (): void => {
      const activeSort = sort;
      headButtons.forEach((btn, col) => {
        const sortDir = activeSort?.col === col ? activeSort.dir : null;
        const isSortCol = sortDir !== null;
        btn.toggleClass("is-sort-asc", sortDir === "asc");
        btn.toggleClass("is-sort-desc", sortDir === "desc");
        btn.setAttribute("aria-pressed", isSortCol ? "true" : "false");
        btn.setAttribute(
          "aria-label",
          isSortCol
            ? `Sort by ${COLS[col]} (${sortDir === "asc" ? "ascending" : "descending"})`
            : `Sort by ${COLS[col]}`,
        );
      });
      const ordered = [...rows];
      if (sort) {
        const { col, dir } = sort;
        ordered.sort((a, b) => {
          const cmp = cellText(a.item, col).localeCompare(cellText(b.item, col), undefined, { numeric: true, sensitivity: "base" });
          return dir === "asc" ? cmp : -cmp;
        });
      }
      for (const r of ordered) table.appendChild(r.el);
    };

    const applyFilter = (): void => {
      const type = filter.value as WorkbenchRelevantItemType | "all";
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      for (const r of rows) {
        const typeOk = type === "all" || r.el.dataset.type === type;
        const queryOk = !query || (r.el.dataset.search ?? "").includes(query);
        const show = typeOk && queryOk;
        r.el.hidden = !show;
        if (show) visible++;
      }
      count.setText(`${visible} of ${rows.length}`);
      filteredEmpty.hidden = visible > 0;
      updateSelection();
    };
    filter.addEventListener("change", applyFilter);
    search.addEventListener("input", applyFilter);
    applyFilter();
  }

  private renderRelationsEmpty(parent: HTMLElement, text: string, onLink?: () => void): void {
    const empty = parent.createDiv({ cls: "molbio-molecular-workbench-relations-empty molbio-molecular-workbench-relations-empty--inline" });
    empty.createSpan({ text });
    if (onLink) {
      const button = empty.createEl("button", { text: "Link a note…", attr: { type: "button" } });
      button.addEventListener("click", onLink);
    }
  }

  private async openWorkbenchRelationItem(item: WorkbenchRelationItem): Promise<void> {
    try {
      const resolved = await findWorkbenchRelationFile(this.app, item.path);
      if (resolved) await revealWorkbenchFile(this.app, resolved);
      else if (item.type === "inventory" && !this.app.vault.getAbstractFileByPath(item.path)) {
        executeWorkbenchCommand(this.app, "open-inventory", "Could not open inventory.");
      }
    } catch (err) {
      notify.error(`Open ${item.title}`, err);
    }
  }

  private renderSangerMsaPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const layout = this.renderWorkspaceLayout(parent);
    const main = layout.main;
    main.addClass("molbio-molecular-workbench-main--msa");
    let cancelled = false;
    let cleanup: (() => void) | null = null;
    this.sangerMsaCleanup = () => {
      cancelled = true;
      cleanup?.();
      cleanup = null;
    };
    void import("./molecular-workbench-msa")
      .then(({ renderMolecularWorkbenchMsa }) => {
        if (cancelled || !main.isConnected) return;
        cleanup = renderMolecularWorkbenchMsa(main, {
          app: this.app,
          file: snapshot.file,
          source: snapshot.source,
        });
      })
      .catch((error) => {
        if (!cancelled) notify.error("Load alignment view", error);
      });
    this.renderUtilityRail(layout.rail, snapshot);
  }

  private renderWorkspaceLayout(
    parent: HTMLElement,
    onDispose?: () => void,
  ): { workspace: HTMLElement; main: HTMLElement; rail: HTMLElement } {
    this.disposeWorkspaceSplitLifecyclesIn(parent);
    const workspace = parent.createDiv({ cls: "molbio-molecular-workbench-workspace" });
    workspace.dataset.workbenchRail = this.rightRailOpen ? "open" : "closed";
    const initialRailWidth = this.effectiveRenderedRailWidthPx(
      parent.clientWidth || Math.round(parent.getBoundingClientRect().width || 0) || this.workbenchRootWidthPx,
    );
    workspace.style.setProperty("--molbio-workbench-split", `${(this.splitRatio * 100).toFixed(2)}%`);
    workspace.style.setProperty("--molbio-workbench-rail-width", `${initialRailWidth}px`);
    workspace.style.setProperty("--molbio-workbench-rail-collapsed-width", `${WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH}px`);
    this.applyWorkspaceRailLayout(workspace);
    const main = workspace.createDiv({ cls: "molbio-molecular-workbench-main" });
    const split = workspace.createEl("button", {
      cls: "molbio-molecular-workbench-split-handle",
      attr: {
        type: "button",
        role: "separator",
        "aria-label": "Resize molecular workbench panes",
        "aria-orientation": "vertical",
        "aria-valuemin": String(Math.round(WORKBENCH_SPLIT_RATIO_MIN * 100)),
        "aria-valuemax": String(Math.round(WORKBENCH_SPLIT_RATIO_MAX * 100)),
        "aria-valuenow": String(Math.round(this.splitRatio * 100)),
        "aria-valuetext": `${Math.round(this.splitRatio * 100)}% main pane`,
      },
    });
    split.createSpan({ cls: "molbio-molecular-workbench-split-grip", attr: { "aria-hidden": "true" } });
    const rail = workspace.createDiv({ cls: "molbio-molecular-workbench-rail" });
    rail.style.width = this.rightRailOpen
      ? `${initialRailWidth}px`
      : `${WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH}px`;
    if (!this.rightRailOpen) rail.addClass("is-collapsed");
    split.hidden = !this.rightRailOpen;
    let disposed = false;
    let geometryRaf = 0;
    let geometryRafWindow: (Window & typeof globalThis) | null = null;
    let resizeObserver: ResizeObserver | null = null;
    const ownerWindow = (): Window & typeof globalThis =>
      workspace.ownerDocument.defaultView ?? globalThis.window;
    const maxRailWidthFor = (workspaceWidthPx: number, keepCompanionMap = true): number => {
      if (!(workspaceWidthPx > 0)) return WORKBENCH_RIGHT_RAIL_WIDTH_MAX;
      let available = Math.floor(
        workspaceWidthPx - WORKBENCH_SPLITTER_WIDTH - (workspaceWidthPx * WORKBENCH_SPLIT_RATIO_MIN),
      );
      if (keepCompanionMap && this.activeTab === "sequence" && !this.sequenceMapCollapsed) {
        const keepMapMax = Math.floor(
          workspaceWidthPx - WORKBENCH_SPLITTER_WIDTH - WORKBENCH_SIDE_BY_SIDE_MIN_PX,
        );
        if (keepMapMax >= WORKBENCH_RIGHT_RAIL_WIDTH_MIN) {
          available = Math.min(available, keepMapMax);
        }
      }
      return Math.max(
        WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
        Math.min(WORKBENCH_RIGHT_RAIL_WIDTH_MAX, available),
      );
    };
    const applyRailWidth = (
      requestedRailWidth: number,
      persist = true,
      rectOverride?: DOMRect,
      keepCompanionMap = true,
    ): void => {
      if (disposed) return;
      const rect = rectOverride ?? workspace.getBoundingClientRect();
      this.rightRailWidthPx = clamp(
        requestedRailWidth,
        WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
        maxRailWidthFor(rect.width, keepCompanionMap),
      );
      const railWidthValue = `${this.rightRailWidthPx}px`;
      if (rail.style.width !== railWidthValue) rail.style.width = railWidthValue;
      if (dragging) {
        // Avoid mutating inherited custom properties on workspace during drag;
        // set non-inherited grid columns directly and commit the token on release.
        const dragGrid = `minmax(0, 1fr) ${WORKBENCH_SPLITTER_WIDTH}px ${railWidthValue}`;
        if (workspace.style.gridTemplateColumns !== dragGrid) {
          workspace.style.gridTemplateColumns = dragGrid;
        }
      } else {
        if (workspace.style.getPropertyValue("--molbio-workbench-rail-width") !== railWidthValue) {
          workspace.style.setProperty("--molbio-workbench-rail-width", railWidthValue);
        }
        this.applyWorkspaceRailLayout(workspace);
      }
      this.syncWorkspaceSplitGeometry(workspace, split, rail, rect.width, dragging ? false : undefined);
      if (persist) this.persistWorkbenchState();
    };
    const applyRatio = (ratio: number, persist = true, rectOverride?: DOMRect): void => {
      if (disposed) return;
      const rect = rectOverride ?? workspace.getBoundingClientRect();
      const nextRatio = clamp(
        ratio,
        WORKBENCH_SPLIT_RATIO_MIN,
        WORKBENCH_SPLIT_RATIO_MAX,
      );
      if (rect.width > 0) {
        const requestedRailWidth = Math.round(
          rect.width - WORKBENCH_SPLITTER_WIDTH - (rect.width * nextRatio),
        );
        applyRailPreference(requestedRailWidth, rect);
        return;
      }
      this.splitRatio = nextRatio;
      applyRailWidth(this.rightRailWidthPx, persist, rect);
    };
    /**
     * Saves a width from the keyboard or a reset. Beside the companion map the
     * rail is drawn narrower than the saved width; a key the drawn rail cannot
     * follow (wider, at that cap) leaves the saved width as it is.
     */
    const applyRailPreference = (requestedRailWidth: number, rect: DOMRect, reset = false): void => {
      if (disposed) return;
      const next = clamp(requestedRailWidth, WORKBENCH_RIGHT_RAIL_WIDTH_MIN, maxRailWidthFor(rect.width, false));
      if (
        !reset
        && this.effectiveRenderedRailWidthPx(rect.width, next) === this.effectiveRenderedRailWidthPx(rect.width)
      ) return;
      applyRailWidth(next, true, rect, false);
    };
    let dragging = false;
    let activePointerId: number | null = null;
    let dragWorkspaceRect: DOMRect | null = null;
    let dragWindow: (Window & typeof globalThis) | null = null;
    let dragHeldCanvas: HTMLElement | null = null;
    let dragHeldCanvasPrevCols = "";
    // The drag moves the rail from where it is drawn, which can be narrower
    // than the saved width while Sequence shares the main pane with the map.
    let dragStartRailWidth = this.rightRailWidthPx;
    let dragSavedRailWidth = this.rightRailWidthPx;
    let dragStartClientX = 0;
    let dragMoved = false;
    let dragCollapseArmed = false;
    let pendingPointerX: number | null = null;
    let pointerMoveRaf = 0;
    const setFromPointer = (clientX: number, persist = false): void => {
      if (disposed || !Number.isFinite(clientX)) return;
      const rect = dragWorkspaceRect ?? workspace.getBoundingClientRect();
      if (rect.width <= 0) return;
      const requestedRailWidth = Math.round(dragStartRailWidth + (dragStartClientX - clientX));
      dragCollapseArmed = requestedRailWidth <= WORKBENCH_RIGHT_RAIL_COLLAPSE_THRESHOLD_PX;
      workspace.classList.toggle("is-rail-collapse-armed", dragCollapseArmed);
      applyRailWidth(requestedRailWidth, persist, rect);
    };
    const flushPointerMove = (): void => {
      const window = dragWindow ?? ownerWindow();
      if (pointerMoveRaf !== 0) {
        window.cancelAnimationFrame(pointerMoveRaf);
        pointerMoveRaf = 0;
      }
      if (pendingPointerX === null) return;
      const clientX = pendingPointerX;
      pendingPointerX = null;
      setFromPointer(clientX, false);
    };
    const onPointerMove = (ev: PointerEvent): void => {
      if (disposed || !dragging || ev.pointerId !== activePointerId) return;
      // No button held: it was let go outside the window, so the drag ends here.
      if (ev.pointerType && !ev.buttons) return stopDragging();
      ev.preventDefault();
      dragMoved = true;
      pendingPointerX = ev.clientX;
      const window = dragWindow ?? ownerWindow();
      if (pointerMoveRaf === 0) {
        pointerMoveRaf = window.requestAnimationFrame(() => {
          pointerMoveRaf = 0;
          if (!dragging) return;
          flushPointerMove();
        });
      }
    };
    const releasePointerCaptureSafely = (pointerId: number | null): void => {
      if (pointerId === null || typeof split.releasePointerCapture !== "function") return;
      try {
        if (typeof split.hasPointerCapture === "function" && !split.hasPointerCapture(pointerId)) return;
        split.releasePointerCapture(pointerId);
      } catch {
        // The splitter can be detached between pointerup and teardown.
      }
    };
    const preventSelection = (ev: Event): void => ev.preventDefault();
    const stopDragging = (ev?: PointerEvent): void => {
      if (!dragging) return;
      if (ev && activePointerId !== null && typeof ev.pointerId === "number" && ev.pointerId !== activePointerId) return;
      const isPointerUp = ev?.type === "pointerup";
      if (isPointerUp && (dragMoved || ev.clientX !== dragStartClientX)) {
        pendingPointerX = ev.clientX;
      }
      flushPointerMove();
      const shouldCollapse = isPointerUp && dragCollapseArmed;
      // A drag that ends at its starting width keeps the saved preference.
      if (this.rightRailWidthPx === dragStartRailWidth) this.rightRailWidthPx = dragSavedRailWidth;
      const widthChanged = this.rightRailWidthPx !== dragSavedRailWidth;
      const restoreWidthPx = clamp(
        dragSavedRailWidth,
        WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
        WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
      );
      const window = dragWindow ?? ownerWindow();
      dragging = false;
      dragMoved = false;
      dragCollapseArmed = false;
      const pointerId = activePointerId;
      activePointerId = null;
      dragWorkspaceRect = null;
      dragWindow = null;
      releasePointerCaptureSafely(pointerId);
      if (dragHeldCanvas) {
        dragHeldCanvas.style.gridTemplateColumns = dragHeldCanvasPrevCols;
        dragHeldCanvas = null;
        dragHeldCanvasPrevCols = "";
      }
      workspace.removeClass("is-resizing");
      workspace.removeClass("is-resizing-side-by-side");
      workspace.classList.remove("is-rail-collapse-armed");
      const committedWidth = `${this.rightRailWidthPx}px`;
      if (workspace.style.getPropertyValue("--molbio-workbench-rail-width") !== committedWidth) {
        workspace.style.setProperty("--molbio-workbench-rail-width", committedWidth);
      }
      this.applyWorkspaceRailLayout(workspace);
      this.syncWorkspaceSplitGeometry(workspace, split, rail, undefined, false);
      if (!disposed && workspace.isConnected) {
        workspace.dispatchEvent(new CustomEvent("molbio:pane-resize-end", { bubbles: true }));
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopDragging);
      window.removeEventListener("pointercancel", stopDragging);
      window.removeEventListener("selectstart", preventSelection, true);
      window.removeEventListener("blur", stopDragging as () => void);
      if (shouldCollapse) {
        this.rightRailWidthPx = restoreWidthPx;
        this.setRightRailOpen(false, this.snapshot);
        return;
      }
      if (isPointerUp && widthChanged) {
        this.persistWorkbenchState();
      }
    };
    split.addEventListener("pointerdown", (ev) => {
      if (disposed || ev.button !== 0 || ev.isPrimary === false || dragging) return;
      // The press focuses the handle natively, as on the sequence/map divider:
      // a scripted focus (or a cancelled press) would show the keyboard ring after
      // every drag. Text selection is held off for the drag instead.
      const window = ownerWindow();
      dragging = true;
      activePointerId = ev.pointerId;
      dragWorkspaceRect = workspace.getBoundingClientRect();
      dragWindow = window;
      dragSavedRailWidth = this.rightRailWidthPx;
      dragStartRailWidth = this.effectiveRenderedRailWidthPx(dragWorkspaceRect.width);
      dragStartClientX = Number.isFinite(ev.clientX) ? ev.clientX : 0;
      dragMoved = false;
      dragCollapseArmed = false;
      // Preserve the active 2-column split formula while main--linear pauses
      // container-query re-evaluation during active dragging.
      const canvas = workspace.querySelector<HTMLElement>(
        ".molbio-molecular-workbench-main--sequence-focus > .molbio-molecular-workbench-concurrent-canvas",
      );
      let isSideBySide = false;
      if (canvas && !this.sequenceMapCollapsed && !canvas.classList.contains("is-sync-map-collapsed")) {
        const win = canvas.ownerDocument.defaultView;
        const computedCols = win?.getComputedStyle?.(canvas).gridTemplateColumns ?? "";
        const trackCount = computedCols.trim() ? computedCols.trim().split(/\s+/).length : 0;
        if (trackCount >= 2) {
          isSideBySide = true;
          dragHeldCanvas = canvas;
          dragHeldCanvasPrevCols = canvas.style.gridTemplateColumns;
          const share = canvas.style.getPropertyValue("--molbio-workbench-map-share") || "38%";
          canvas.style.gridTemplateColumns = `minmax(400px, 1fr) minmax(280px, ${share})`;
        }
      }
      workspace.toggleClass("is-resizing-side-by-side", isSideBySide);
      workspace.addClass("is-resizing");
      try {
        split.setPointerCapture?.(ev.pointerId);
      } catch {
        // Window listeners below retain drag ownership when capture is unavailable.
      }
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", stopDragging);
      window.addEventListener("pointercancel", stopDragging);
      window.addEventListener("selectstart", preventSelection, true);
      // Leaving the window can take the release with it.
      window.addEventListener("blur", stopDragging as () => void);
    });
    split.addEventListener("lostpointercapture", stopDragging);
    split.addEventListener("dblclick", (ev) => {
      if (disposed) return;
      ev.preventDefault();
      applyRailPreference(DEFAULT_WORKBENCH_STATE.rightRail.widthPx, workspace.getBoundingClientRect(), true);
    });
    split.addEventListener("keydown", (ev) => {
      if (disposed) return;
      const step = ev.shiftKey ? 0.05 : 0.02;
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        applyRatio(this.splitRatio - step);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        applyRatio(this.splitRatio + step);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        applyRatio(WORKBENCH_SPLIT_RATIO_MIN);
      } else if (ev.key === "End") {
        ev.preventDefault();
        applyRatio(WORKBENCH_SPLIT_RATIO_MAX);
      }
    });
    this.syncWorkspaceSplitGeometry(workspace, split, rail);
    // Width measured inside the ResizeObserver callback (layout is clean there)
    // and applied on the next frame so rAF callbacks do not force a synchronous
    // layout of the freshly rendered Workbench.
    let observedWorkspaceWidth: number | null = null;
    let observedSplitDisplayNone: boolean | null = null;
    const scheduleGeometrySync = (): void => {
      if (disposed || geometryRaf !== 0) return;
      const window = ownerWindow();
      geometryRafWindow = window;
      geometryRaf = window.requestAnimationFrame(() => {
        geometryRaf = 0;
        geometryRafWindow = null;
        if (disposed || !workspace.isConnected) return;
        const width = observedWorkspaceWidth ?? undefined;
        const splitDisplayNone = observedSplitDisplayNone ?? undefined;
        observedWorkspaceWidth = null;
        observedSplitDisplayNone = null;
        if (this.syncWorkspaceSplitGeometry(workspace, split, rail, width, splitDisplayNone)) {
          this.scheduleWorkbenchStatePersist();
        }
      });
    };
    const disposeWorkspace = (): void => {
      if (disposed) return;
      const wasDragging = dragging;
      if (wasDragging) stopDragging();
      disposed = true;
      const window = dragWindow ?? ownerWindow();
      if (geometryRaf !== 0) {
        (geometryRafWindow ?? window).cancelAnimationFrame(geometryRaf);
        geometryRaf = 0;
        geometryRafWindow = null;
      }
      if (pointerMoveRaf !== 0) {
        window.cancelAnimationFrame(pointerMoveRaf);
        pointerMoveRaf = 0;
      }
      dragWindow = null;
      pendingPointerX = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      onDispose?.();
      if (this.workspaceSplitLifecycles.get(workspace) === disposeWorkspace) {
        this.workspaceSplitLifecycles.delete(workspace);
      }
    };
    this.workspaceSplitLifecycles.set(workspace, disposeWorkspace);
    if (typeof ResizeObserver !== "undefined") {
      try {
        const observer = new ResizeObserver((entries) => {
          if (disposed || !workspace.isConnected || dragging) return;
          const entry = entries[entries.length - 1];
          const entryWidth = entry?.contentRect?.width;
          const window = ownerWindow();
          observedWorkspaceWidth = typeof entryWidth === "number" && entryWidth > 0
            ? entryWidth
            : workspace.getBoundingClientRect().width;
          observedSplitDisplayNone = window.getComputedStyle(split).display === "none";
          scheduleGeometrySync();
        });
        resizeObserver = observer;
        observer.observe(workspace);
      } catch {
        resizeObserver?.disconnect();
        resizeObserver = null;
      }
    }
    return { workspace, main, rail };
  }

  /**
   * When Sequence and the Companion Map are both active on a >= 930px workspace,
   * yield the rendered inspector rail width down toward its 240px floor so all
   * three panes stay visible side-by-side without overwriting the user's saved
   * rail width preference.
   */
  private effectiveRenderedRailWidthPx(workspaceWidthPx: number, savedWidthPx = this.rightRailWidthPx): number {
    const preferred = clamp(
      savedWidthPx,
      WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
      WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
    );
    if (!(workspaceWidthPx > 0)) return preferred;
    const wantsCompanionMap = this.activeTab === "sequence" && !this.sequenceMapCollapsed;
    if (!wantsCompanionMap) return preferred;
    const maxRailKeepingMap = Math.floor(
      workspaceWidthPx - WORKBENCH_SPLITTER_WIDTH - WORKBENCH_SIDE_BY_SIDE_MIN_PX,
    );
    if (maxRailKeepingMap >= WORKBENCH_RIGHT_RAIL_WIDTH_MIN && preferred > maxRailKeepingMap) {
      return maxRailKeepingMap;
    }
    return preferred;
  }

  private syncOpenWorkspaceRailGeometries(): void {
    if (!this.rightRailOpen) return;
    this.contentEl
      .querySelectorAll<HTMLElement>(".molbio-molecular-workbench-workspace")
      .forEach((workspace) => {
        const split = workspace.querySelector<HTMLElement>(".molbio-molecular-workbench-split-handle");
        const rail = workspace.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-rail");
        if (split && rail) {
          this.syncWorkspaceSplitGeometry(workspace, split, rail);
        }
      });
  }

  private applyWorkspaceRailLayout(workspace: HTMLElement): void {
    let gridTemplateColumns: string;
    if (!this.rightRailOpen) {
      gridTemplateColumns = "minmax(0, 1fr) 0 var(--molbio-workbench-rail-collapsed-width)";
    } else {
      gridTemplateColumns = `minmax(0, calc(100% - var(--molbio-workbench-rail-width) - ${WORKBENCH_SPLITTER_WIDTH}px)) ${WORKBENCH_SPLITTER_WIDTH}px minmax(${WORKBENCH_RIGHT_RAIL_WIDTH_MIN}px, var(--molbio-workbench-rail-width))`;
    }
    if (workspace.style.gridTemplateColumns !== gridTemplateColumns) {
      workspace.style.gridTemplateColumns = gridTemplateColumns;
    }
  }

  /**
   * The inspector width is the durable preference. Recompute the ratio and
   * separator semantics from the rendered box so ARIA never reports a
   * percentage that the grid is not actually showing.
   */
  private syncWorkspaceSplitGeometry(
    workspace: HTMLElement,
    split: HTMLElement,
    rail: HTMLElement,
    widthOverride?: number,
    splitDisplayNone?: boolean,
  ): boolean {
    if (!this.rightRailOpen || split.hidden) return false;
    const window = workspace.ownerDocument.defaultView ?? globalThis.window;
    // The computed-style read forces a style recalculation of everything dirty
    // at that moment; observer-driven callers evaluate it inside the observer
    // callback (style is clean there) and pass the answer in.
    const displayNone = splitDisplayNone
      ?? (typeof window !== "undefined" && window.getComputedStyle(split).display === "none");
    if (displayNone) return false;
    const width = widthOverride ?? workspace.getBoundingClientRect().width;
    if (width <= 0) return false;

    const previousRatio = this.splitRatio;
    const previousRailWidth = this.rightRailWidthPx;
    const renderedRailWidth = this.effectiveRenderedRailWidthPx(width);
    const geometry = deriveWorkbenchSplitGeometry(width, renderedRailWidth);
    this.splitRatio = geometry.mainRatio;
    this.rightRailWidthPx = clamp(
      this.rightRailWidthPx,
      WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
      WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
    );

    const splitValue = `${(geometry.mainRatio * 100).toFixed(2)}%`;
    const railWidthValue = `${geometry.railWidthPx}px`;
    const geometryChanged = Math.abs(previousRatio - this.splitRatio) > 0.0005
      || previousRailWidth !== this.rightRailWidthPx
      || rail.style.width !== railWidthValue;
    const isResizingWorkspace = workspace.classList.contains("is-resizing");
    const geometryAlreadySynchronized = !geometryChanged
      && (isResizingWorkspace || (
        workspace.style.getPropertyValue("--molbio-workbench-split") === splitValue
        && workspace.style.getPropertyValue("--molbio-workbench-rail-width") === railWidthValue
      ))
      && rail.style.width === railWidthValue
      && split.getAttribute("aria-valuemin") === String(geometry.minMainPercent)
      && split.getAttribute("aria-valuemax") === String(geometry.maxMainPercent)
      && split.getAttribute("aria-valuenow") === String(geometry.mainPercent)
      && split.getAttribute("aria-valuetext") === `${geometry.mainPercent}% main pane; inspector ${geometry.railWidthPx}px`
      && split.dataset.mainPanePercent === String(geometry.mainPercent)
      && split.dataset.inspectorWidthPx === String(geometry.railWidthPx);
    if (geometryAlreadySynchronized) return false;
    if (!isResizingWorkspace) {
      if (workspace.style.getPropertyValue("--molbio-workbench-split") !== splitValue) {
        workspace.style.setProperty("--molbio-workbench-split", splitValue);
      }
      if (workspace.style.getPropertyValue("--molbio-workbench-rail-width") !== railWidthValue) {
        workspace.style.setProperty("--molbio-workbench-rail-width", railWidthValue);
      }
      if (rail.style.width !== railWidthValue) rail.style.width = railWidthValue;
      this.applyWorkspaceRailLayout(workspace);
    } else if (rail.style.width !== railWidthValue) {
      rail.style.width = railWidthValue;
    }
    const setAttributeIfChanged = (name: string, value: string): void => {
      if (split.getAttribute(name) !== value) split.setAttribute(name, value);
    };
    setAttributeIfChanged("aria-valuemin", String(geometry.minMainPercent));
    setAttributeIfChanged("aria-valuemax", String(geometry.maxMainPercent));
    setAttributeIfChanged("aria-valuenow", String(geometry.mainPercent));
    setAttributeIfChanged(
      "aria-valuetext",
      `${geometry.mainPercent}% main pane; inspector ${geometry.railWidthPx}px`,
    );
    const mainPercent = String(geometry.mainPercent);
    const inspectorWidth = String(geometry.railWidthPx);
    if (split.dataset.mainPanePercent !== mainPercent) split.dataset.mainPanePercent = mainPercent;
    if (split.dataset.inspectorWidthPx !== inspectorWidth) split.dataset.inspectorWidthPx = inspectorWidth;

    return geometryChanged;
  }

  private disposeWorkspaceSplitLifecyclesIn(root: HTMLElement): void {
    for (const [workspace, dispose] of this.workspaceSplitLifecycles) {
      if (workspace === root || root.contains(workspace)) dispose();
    }
  }

  private disconnectWorkspaceSplitResizeObservers(): void {
    for (const dispose of this.workspaceSplitLifecycles.values()) dispose();
    this.workspaceSplitLifecycles.clear();
  }

  private renderUtilityRail(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    this.renderUtilityRailContent(parent, snapshot);
  }

  private renderUtilityRailContent(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    if (!isWorkbenchRightRailTabId(this.rightRailActiveTab)) {
      this.rightRailActiveTab = "properties";
    }
    const previousShell = this.rightRailShells.get(parent);
    if (previousShell) {
      this.rememberRightRailScrollPosition(previousShell, previousShell.getActiveTab());
    }
    let railController: AccessibleTablistController<WorkbenchRightRailTab> | null = null;
    let railShell: MolecularWorkbenchRailShell | null = null;
    const shell = renderMolecularWorkbenchRailShell(parent, {
      activeTab: this.rightRailActiveTab,
      onSelect: (id) => {
        if (railShell) {
          this.rememberRightRailScrollPosition(railShell, railShell.getActiveTab());
        }
        this.lastUserRailTabChoiceAt = Date.now();
        const target = id === "features" && this.activeTab === "features" ? "properties" : id;
        this.rightRailActiveTab = target;
        railController?.setActive(target);
        this.applyWorkbenchRightRailLayout(parent);
        if (!this.rightRailOpen) {
          this.setRightRailOpen(true, this.snapshot ?? snapshot);
          return;
        }
        this.mountRailPanel(parent, target, this.snapshot ?? snapshot);
        this.persistWorkbenchState();
      },
    });
    railShell = shell;
    railController = shell.controller;
    this.railTabController = shell.controller;
    // Shown by styles.css only where the open rail covers the pane as a sheet;
    // beside the pane the Inspector button in the pane switches is the toggle.
    const sheetClose = parent.createEl("button", {
      cls: "molbio-molecular-workbench-rail-close",
      attr: { type: "button", "aria-label": "Hide Inspector" },
    });
    setIcon(sheetClose, "x");
    setTooltip(sheetClose, "Hide Inspector");
    sheetClose.addEventListener("click", () => this.closeRailSheet());
    parent.insertBefore(sheetClose, shell.scrollHost);
    // Plain listener on purpose: the shell (and its scrollHost) is rebuilt on
    // every render, so a view-registered handler would accumulate one entry
    // per refresh for the view's lifetime. The element takes the listener
    // with it when the old DOM is discarded.
    shell.scrollHost.addEventListener("scroll", () => {
      shell.everScrolled = true;
    }, { passive: true });
    this.rightRailShells.set(parent, shell);
    this.syncChecksAttention(snapshot);
    this.mountedRailPanelTabs.set(parent, new Set());
    this.mountedRailPanelGenerations.set(parent, new Map());
    this.applyWorkbenchRightRailLayout(parent);
    if (this.rightRailOpen) this.mountRailPanel(parent, this.rightRailActiveTab, snapshot);
  }

  private mountRailPanel(
    rail: HTMLElement,
    tab: WorkbenchRightRailTab,
    snapshot: WorkbenchSnapshot,
    options: { force?: boolean; preserveScroll?: boolean } = {},
  ): void {
    const shell = this.rightRailShells.get(rail);
    const panel = shell?.panels[tab];
    if (!shell || !panel) return;

    const mountedTabs = this.mountedRailPanelTabs.get(rail) ?? new Set<WorkbenchRightRailTab>();
    const mountedGenerations = this.mountedRailPanelGenerations.get(rail) ?? new Map<WorkbenchRightRailTab, number>();
    this.mountedRailPanelTabs.set(rail, mountedTabs);
    this.mountedRailPanelGenerations.set(rail, mountedGenerations);

    const generation = this.refreshGeneration;
    if (!options.force && mountedTabs.has(tab) && mountedGenerations.get(tab) === generation) {
      this.reconcileDirtyRailPanel(rail, tab, snapshot);
      if (shell.getActiveTab() === tab) this.restoreRightRailScrollPosition(shell, tab);
      return;
    }

    const active = shell.getActiveTab() === tab;
    if (options.preserveScroll && active) {
      this.rememberRightRailScrollPosition(shell, tab);
    }
    const commentInput = tab === "comments"
      ? panel.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input")
      : null;
    const commentFocus = commentInput && panel.ownerDocument.activeElement === commentInput
      ? {
        start: commentInput.selectionStart,
        end: commentInput.selectionEnd,
        direction: commentInput.selectionDirection,
        scrollTop: commentInput.scrollTop,
      }
      : null;
    panel.empty();
    this.renderRailPanel(panel, tab, snapshot);
    panel.dataset.workbenchRailMounted = "true";
    panel.dataset.workbenchMountedSourceGeneration = String(generation);
    mountedTabs.add(tab);
    mountedGenerations.set(tab, generation);
    this.dirtySelectionRailPanels.get(rail)?.delete(tab);
    if (active) this.restoreRightRailScrollPosition(shell, tab);
    if (commentFocus) {
      const replacement = panel.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input");
      if (replacement) {
        replacement.focus({ preventScroll: true });
        replacement.setSelectionRange(commentFocus.start, commentFocus.end, commentFocus.direction);
        replacement.scrollTop = commentFocus.scrollTop;
      }
    }
    if (tab === "features") {
      this.updateRailFeatureSelectionAffordances(panel);
      this.updateFeatureVisibilityAffordances(panel);
    }
  }

  private markSelectionRailPanelDirty(rail: HTMLElement, tab: WorkbenchRightRailTab): void {
    let dirty = this.dirtySelectionRailPanels.get(rail);
    if (!dirty) {
      dirty = new Set();
      this.dirtySelectionRailPanels.set(rail, dirty);
    }
    dirty.add(tab);
  }

  private patchChecksSelectionRow(panel: HTMLElement): void {
    const key = this.selection ? "1" : "0";
    if (panel.dataset.workbenchChecksSelection === key) return;
    panel.dataset.workbenchChecksSelection = key;
    const row = Array.from(panel.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-rail-check"))
      .find((candidate) => candidate.querySelector(".molbio-molecular-workbench-rail-check-label")?.textContent === "Selection");
    if (!row) return;
    const value = this.selection ? "Active" : "None";
    const status = this.selection ? "ok" : "muted";
    row.classList.toggle("molbio-molecular-workbench-rail-check--ok", status === "ok");
    row.classList.toggle("molbio-molecular-workbench-rail-check--muted", status === "muted");
    row.setAttribute("aria-description", `Selection: ${value}`);
    row.dataset.fullText = `Selection: ${value}`;
    const field = row.querySelector<HTMLElement>(".molbio-molecular-workbench-rail-check-value");
    if (field) field.textContent = value;
  }

  private reconcileDirtyRailPanel(
    rail: HTMLElement,
    tab: WorkbenchRightRailTab,
    snapshot: WorkbenchSnapshot,
  ): void {
    const dirty = this.dirtySelectionRailPanels.get(rail);
    if (!dirty?.has(tab)) return;
    dirty.delete(tab);
    const shell = this.rightRailShells.get(rail);
    const panel = shell?.panels[tab];
    if (!shell || !panel) return;
    if (tab === "properties") {
      if (!this.patchFeaturePropertiesSelection(panel, snapshot)
        && !this.patchCaretSelection(panel, snapshot)) {
        const savedScrollTop = shell.scrollHost.scrollTop;
        panel.empty();
        this.renderRailPropertiesPanel(panel, snapshot);
        if (savedScrollTop > 0) shell.scrollHost.scrollTop = savedScrollTop;
      }
      return;
    }
    if (tab === "features") {
      this.updateRailFeatureSelectionAffordances(panel);
      return;
    }
    if (tab === "checks") {
      this.patchChecksSelectionRow(panel);
    }
  }

  private rememberRightRailScrollPosition(
    shell: MolecularWorkbenchRailShell,
    tab: WorkbenchRightRailTab,
  ): void {
    if (!shell.everScrolled) {
      this.rightRailScrollTopByTab.set(tab, 0);
      return;
    }
    const scrollTop = shell.scrollHost.scrollTop;
    this.rightRailScrollTopByTab.set(tab, Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0);
  }

  private restoreRightRailScrollPosition(
    shell: MolecularWorkbenchRailShell,
    tab: WorkbenchRightRailTab,
  ): void {
    const remembered = this.rightRailScrollTopByTab.get(tab);
    if (remembered !== undefined) {
      // Scroll events are delivered asynchronously, so a user scroll in the
      // same frame as a refresh sees everScrolled=false once: in that case the
      // write is skipped and the host keeps the user's real position, which is
      // the correct outcome.
      if (!shell.everScrolled && remembered === 0) return;
      shell.scrollHost.scrollTop = remembered;
    }
  }

  private captureRightRailScrollPositions(): void {
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        const owner = rail.closest<HTMLElement>("[data-workbench-tab]");
        if (owner?.hidden) return;
        const shell = this.rightRailShells.get(rail);
        if (shell) this.rememberRightRailScrollPosition(shell, shell.getActiveTab());
      });
  }

  private renderRailPanel(parent: HTMLElement, tab: WorkbenchRightRailTab, snapshot: WorkbenchSnapshot): void {
    switch (tab) {
      case "properties":
        this.renderRailPropertiesPanel(parent, snapshot);
        return;
      case "tools":
        this.renderRailToolsPanel(parent, snapshot);
        return;
      case "features":
        // The rail's Annotate tab names the panel and the filter row counts it,
        // so no "Features · N of M annotated" header (that would repeat the count).
        this.renderRailFeaturesPanel(parent, snapshot, { showHeader: false });
        return;
      case "activity":
        renderMolecularWorkbenchActivityRail(parent, {
          app: this.app,
          file: snapshot.file,
          entityName: snapshot.plasmid?.name ?? snapshot.file?.basename ?? "active entity",
          mode: "activity",
          // onChanged: () => this.updateInspectorRails()
          onChanged: () => this.refreshRailsAfterActivityChange(),
        });
        return;
      case "comments":
        renderMolecularWorkbenchActivityRail(parent, {
          app: this.app,
          file: snapshot.file,
          entityName: snapshot.plasmid?.name ?? snapshot.file?.basename ?? "active entity",
          mode: "comments",
          commentDraft: this.commentDraftForFile(snapshot.file),
          // onChanged: () => this.updateInspectorRails()
          onChanged: () => this.refreshRailsAfterActivityChange(),
        });
        this.restoreCommentFocusWhenReady(parent, snapshot.file);
        return;
      case "checks":
        this.renderRailChecksPanel(parent, snapshot);
        return;
    }
  }

  private restoreCommentFocusWhenReady(parent: HTMLElement, file: TFile | null): void {
    const pending = this.pendingCommentFocus;
    if (!pending || pending.file !== file) return;
    const restore = (): void => {
      if (this.pendingCommentFocus !== pending || this.currentFile !== file) {
        this.commentFocusObserver?.disconnect();
        this.commentFocusObserver = null;
        return;
      }
      const input = parent.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input");
      if (!input?.isConnected) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange(pending.start, pending.end, pending.direction);
      input.scrollTop = pending.scrollTop;
      this.pendingCommentFocus = null;
      this.commentFocusObserver?.disconnect();
      this.commentFocusObserver = null;
    };
    const Observer = parent.ownerDocument.defaultView?.MutationObserver;
    if (Observer) {
      this.commentFocusObserver?.disconnect();
      this.commentFocusObserver = new Observer(restore);
      this.commentFocusObserver.observe(parent, { childList: true, subtree: true });
    }
    restore();
  }

  private commentDraftForFile(file: TFile | null): MolecularWorkbenchCommentDraft | undefined {
    if (!file) return undefined;
    let draft = this.commentDrafts.get(file);
    if (!draft) {
      draft = { text: "", saving: false, status: "idle" };
      this.commentDrafts.set(file, draft);
    }
    return draft;
  }

  private renderRailPropertiesPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const plasmid = snapshot.plasmid;
    const selected = this.resolveSelectedFeature(plasmid);
    const selectedRange = this.activeRangeSelection();
    const header = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-header" });
    const titleWrap = header.createDiv({ cls: "molbio-molecular-workbench-inspector-header-title" });
    setIcon(titleWrap.createSpan({ cls: "molbio-molecular-workbench-inspector-header-icon" }), "sliders-horizontal");
    // The active rail facet tab already reads "Properties" immediately above this
    // panel, so a second bold "Properties" heading would only echo it. Keep the
    // h3 for the SR document outline but hide the visible duplicate; the header
    // row still carries the icon and the eraser (clear-selection) action.
    titleWrap.createEl("h3", { cls: "molbio-sr-only", text: "Properties" });
    const clear = header.createEl("button", {
      cls: "molbio-molecular-workbench-inspector-clear",
      attr: {
        type: "button",
        "aria-label": "Clear selection",
        "data-full-text": "Clear selection",
      },
    });
    // The control says what it does in words; with nothing selected it is disabled and CSS keeps its box hidden.
    clear.setText("Clear selection");
    clear.disabled = !this.selection;
    clear.addEventListener("click", () => this.clearWorkbenchSelection({ syncLinear: true }));
    // The button goes with the selection. Its focus moves to the bases where they show.
    clear.addEventListener("click", () => {
      if (this.activeTab === "sequence" && this.workbenchRailLayout !== "sheet") {
        this.linearSequenceHostEl?.querySelector<HTMLElement>(".molbio-seq-root")?.focus({ preventScroll: true });
      }
    });

    if (
      plasmid
      && snapshot.file
      && this.inlineFeatureEditorState?.filePath === snapshot.file.path
      && this.inlineFeatureEditorState.selectionAnchor === this.inlineFeatureEditorSelectionKey()
    ) {
      this.renderInlineFeatureEditor(parent, snapshot, this.inlineFeatureEditorState);
    } else if (plasmid && selected) {
      parent.dataset.workbenchInspectorFeatureId = selected.id;
      this.renderFeatureInspector(parent, snapshot, selected.feature, selected.index);
    } else if (plasmid && selectedRange) {
      delete parent.dataset.workbenchInspectorFeatureId;
      this.renderRangeInspector(parent, snapshot, selectedRange);
    } else {
      delete parent.dataset.workbenchInspectorFeatureId;
      this.renderDefaultPropertiesInspector(parent, snapshot);
    }
  }

  private renderDefaultPropertiesInspector(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const plasmid = snapshot.plasmid;
    if (plasmid) {
      const seq = plasmid.sequence ?? "";
      // The inspector's first line says what it inspects, as a selected feature's does: name, length, topology.
      const summary = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-summary is-entity" });
      setIcon(summary.createSpan({ cls: "molbio-molecular-workbench-inspector-range-icon" }), "dna");
      const copy = summary.createDiv({ cls: "molbio-molecular-workbench-inspector-title-copy" });
      // The title row above already gives its length, topology and name, so the panel's
      // first line says what it inspects and the second how to inspect something smaller.
      copy.createEl("h4", { text: "Whole construct" });
      copy.createSpan({ text: "Select a feature or cut site" });
      // The status strip gives the GC beside the selection, so the rail does not repeat it; a
      // length-only note says once, here, that its sequence is not stored. The header names the note, so a
      // construct stored under another name says that name here, once.
      const storedName = this.wholeConstructStoredName(snapshot.file, plasmid);
      const facts: Array<[string, string]> = [];
      if (storedName) facts.push(["Name", storedName]);
      if (facts.length || !seq) {
        const grid = this.renderMetadataGrid(parent, facts);
        if (!seq) {
          const row = this.renderMetadataRow(grid, "Sequence", "not stored");
          const value = row.lastElementChild as HTMLElement;
          if (snapshot.file) {
            value.empty();
            this.renderAddSequenceLink(value, snapshot, "not stored", "Sequence not stored. Add sequence…");
          }
        }
      }
      this.renderRailRestrictionCutList(parent, plasmid, snapshot);
      // The Features tab already is the feature table: the same list beside it would only repeat it.
      // Ask the panel this rail sits in (each tab renders its own rail), and the active tab when it is not attached yet.
      const railTab = parent.closest<HTMLElement>("[data-workbench-tab]")?.dataset.workbenchTab ?? this.activeTab;
      if (railTab !== "features") this.renderRailFeatureList(parent, plasmid);
      return;
    }
    const msaSummary = summarizeSavedWorkbenchMsa(
      snapshot.source,
      snapshot.file?.path ?? "active note",
    );
    const summary = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-summary" });
    const icon = summary.createSpan({ cls: "molbio-molecular-workbench-inspector-range-icon" });
    setIcon(icon, msaSummary ? "align-start-horizontal" : "file-question");
    const copy = summary.createDiv({ cls: "molbio-molecular-workbench-inspector-title-copy" });
    copy.createEl("h4", {
      text: msaSummary?.title ?? snapshot.file?.basename ?? "No active molecular entity",
    });
    copy.createSpan({
      text: msaSummary
        ? `${workbenchCount(msaSummary.sequenceCount, "sequence", "sequences")} · ${workbenchCount(msaSummary.columnCount, "column", "columns")} · ${msaSummary.alphabet}`
        : "Open a plasmid or saved MSA note to populate molecular properties.",
    });

    if (msaSummary) {
      const { conservedPercent, ambiguousPositions } = msaSummary;
      this.renderMetadataGrid(parent, [
        ["Source", msaSummary.source],
        ["Alphabet", msaSummary.alphabet],
        ["Sequences", msaSummary.sequenceCount.toLocaleString()],
        ["Columns", msaSummary.columnCount.toLocaleString()],
        ["Fully conserved", `${formatMsaPercent(conservedPercent === null ? null : conservedPercent / 100)}${formatAmbiguousPositions(ambiguousPositions)}`],
        ["Alignment method", msaSummary.alignmentMethod],
        ["Tree", msaSummary.tree],
      ]);
    } else {
      this.renderMetadataGrid(parent, [
        ["Source", snapshot.file?.path ?? "none"],
        ["Plasmid block", snapshot.parseErrors.length > 0 ? "parse errors" : "not detected"],
      ]);
    }
  }

  private renderRailToolsPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const plasmid = snapshot.plasmid;
    // The rail's Tools tab names this panel; no title or explainer line above
    // the two groups.
    const workbenchActions = this.renderInspectorActionSection(parent, "Workbench", "flask-conical");
    this.renderToolbarButton(workbenchActions, "Add feature", "plus-square", () => {
      this.openInlineFeatureEditorForCreate(snapshot);
    }, {
      disabled: !plasmid,
      disabledReason: "Open a plasmid note first.",
      primary: true,
    });
    this.renderToolbarButton(workbenchActions, "Auto-annotate", "wand-sparkles", () => {
      this.openAutoAnnotateModal(snapshot);
    }, {
      disabled: !plasmid?.sequence,
      disabledReason: plasmid ? "Add a sequence before auto-annotation." : "Open a sequence-backed plasmid first.",
    });
    this.renderToolbarButton(workbenchActions, "Restriction digest", "scissors-line-dashed", () => {
      executeWorkbenchCommand(
        this.app,
        "simulate-digest",
        "Open a sequence-backed plasmid before digest simulation.",
        { file: snapshot.file, workbench: this },
      );
    }, {
      disabled: !plasmid?.sequence,
      disabledReason: plasmid ? "Add a sequence before digest simulation." : "Open a sequence-backed plasmid first.",
      actionId: "simulate-digest",
    });
    this.renderPrimerActions(workbenchActions, snapshot);
    // Named like its dialog and command; it opens on the active plasmid.
    this.renderToolbarButton(workbenchActions, "Pairwise alignment", "git-compare", () => {
      executeWorkbenchCommand(this.app, "align-sequences", "Could not open Pairwise alignment.", { file: snapshot.file, workbench: this });
    }, { actionId: "align-sequences" });
    this.renderToolbarButton(workbenchActions, "Multiple-sequence alignment (MSA)", "list-filter", () => {
      executeWorkbenchCommand(
        this.app,
        "multi-sequence-alignment",
        "Could not open Multiple-sequence alignment (MSA).",
        { file: snapshot.file, workbench: this },
      );
    }, { actionId: "multi-sequence-alignment" });
    const sangerAvailability = sangerVerificationAvailability(snapshot.file, snapshot.plasmid);
    this.renderToolbarButton(workbenchActions, SANGER_VERIFY_LABEL, "scan-line", () => {
      // Read at the click: the Workbench may have moved on since it drew.
      openSangerTraceImport(this.app, this.snapshot?.file ?? snapshot.file);
    }, {
      actionId: "verify-sanger",
      disabled: !sangerAvailability.enabled,
      disabledReason: sangerAvailability.reason,
    });
    if (snapshot.file) {
      this.renderToolbarButton(workbenchActions, "Open source", "file-text", () => {
        this.openSourceNote(snapshot.file);
      });
    }
    this.renderMissingSequenceAction(workbenchActions, snapshot);

    const agentActions = this.renderInspectorActionSection(parent, "Agent", "terminal");
    this.renderToolbarButton(agentActions, "Terminal", "terminal", () => {
      executeWorkbenchCommand(
        this.app,
        "open-agent-terminal",
        "Could not open the MolBio agent terminal.",
        { file: snapshot.file, workbench: this },
      );
    }, {
      primary: true,
      disabled: !snapshot.file,
      disabledReason: "Open a plasmid or MolBio note first.",
    });
    this.renderToolbarButton(agentActions, "Model review", "brain-circuit", () => {
      void import("./model-sequence-proposal-modal")
        .then(({ openModelSequenceProposalModal }) => {
          openModelSequenceProposalModal(this.app, {
            file: snapshot.file,
            plasmid: snapshot.plasmid,
            onApplied: () => {
              if (snapshot.file) void this.refreshFromFile(snapshot.file);
            },
          });
        })
        .catch((error) => notify.error("Open model review", error));
    }, {
      disabled: !snapshot.file,
      disabledReason: "Open a note before reviewing model sequence proposals.",
    });
  }

  private renderPrimerActions(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const ctx: ActionContext = {
      app: this.app,
      currentFile: snapshot.file,
      currentPlasmid: snapshot.plasmid,
      sourceWorkbench: this,
    };
    for (const id of ["design-primers", "simulate-pcr"] as const) {
      const action = WORKFLOW_DOCK_ACTIONS.find(candidate => candidate.id === id)!;
      const availability = action.availability!(ctx);
      this.renderToolbarButton(parent, action.label, action.icon!, () => {
        if (id === "simulate-pcr") this.openPcrForSelection();
        else executeWorkbenchCommand(this.app, id, availability.reason, { file: snapshot.file, workbench: this });
      }, { actionId: id, disabled: !availability.enabled, disabledReason: availability.reason });
    }
  }

  /**
   * What a map export of this note should draw: the linear restriction map,
   * with the Map tab's enzymes, while the Map tab shows the linear
   * projection; null means the circular map. The export command asks, so the
   * header button and the palette both export what is visible.
   */
  public getLinearMapExportSource(filePath: string | null): LinearMapExportSource | null {
    const snapshot = this.snapshot;
    const plasmid = snapshot?.plasmid;
    if (!plasmid?.sequence || !snapshot?.file || (filePath && snapshot.file.path !== filePath)) return null;
    if (this.effectiveMapProjection(plasmid) !== "linear") return null;
    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    return {
      enzymes,
      sites: this.workbenchRestrictionSites(plasmid, enzymes),
      showSourceFeature: this.showSourceFeature(),
    };
  }

  /** Snapshot the library sites and layer state before the export dialog takes focus. */
  public getMapPrimerExportSource(filePath: string | null): MapPrimerExportSource | null {
    const snapshot = this.snapshot;
    const plasmid = snapshot?.plasmid;
    if (!plasmid?.sequence || !snapshot?.file || (filePath && snapshot.file.path !== filePath)) return null;
    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    return {
      circular: {
        enzymes,
        sites: this.workbenchRestrictionSites(plasmid, enzymes),
        showSourceFeature: this.showSourceFeature(),
      },
      primerSites: this.workbenchPrimerSites(plasmid),
      includePrimers: this.mapPrimersVisible !== false,
    };
  }

  /**
   * Virtual PCR on the displayed molecule. With a feature or range selected,
   * the dialog opens its primer designer on that target, the way Design
   * primers opens on the selection.
   */
  openPcrForSelection(): void {
    const file = this.currentFile;
    const selection = this.getAgentSelectionContext();
    const hasTarget = !!selection && (!!selection.feature || selection.range.lengthBp > 1);
    const scope = { file, workbench: this };
    void import("./pcr-modal").then(({ PcrModal }) => {
      withActivePlasmidScope(this.app, scope, () => {
        new PcrModal(this.app, {
          suggestedTemplate: file ?? undefined,
          openDesignPicker: hasTarget,
        }).open();
      });
    }).catch((error) => notify.error("Open PCR", error));
  }

  private renderInspectorActionSection(parent: HTMLElement, title: string, iconName: string): HTMLElement {
    const section = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-section molbio-molecular-workbench-action-section" });
    const sectionTitle = section.createDiv({ cls: "molbio-molecular-workbench-inspector-section-title" });
    setIcon(sectionTitle.createSpan({ cls: "molbio-molecular-workbench-inspector-section-icon" }), iconName);
    sectionTitle.createEl("h4", { text: title });
    return section.createDiv({ cls: "molbio-molecular-workbench-rail-actions" });
  }

  private renderRailRestrictionCutList(parent: HTMLElement, plasmid: Plasmid, snapshot = this.snapshot): void {
    const section = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-section molbio-molecular-workbench-cut-list" });
    const title = section.createDiv({ cls: "molbio-molecular-workbench-inspector-section-title" });
    setIcon(title.createSpan({ cls: "molbio-molecular-workbench-inspector-section-icon" }), "scissors-line-dashed");
    title.createEl("h4", { text: "Restriction cuts" });

    const seq = plasmid.sequence ?? "";
    if (!seq) {
      const empty = section.createDiv({ cls: "molbio-molecular-workbench-cut-list-empty" });
      const reason = "Add sequence to list cut positions.";
      if (snapshot?.file && snapshot.plasmid === plasmid) this.renderAddSequenceLink(empty, snapshot, reason);
      else empty.setText(reason);
      return;
    }

    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const sites = this.workbenchRestrictionCuts(plasmid, enzymes);
    const selectedRange = this.activeRangeSelection();
    const countsByEnzyme = new Map<string, number>();
    for (const entry of sites) countsByEnzyme.set(entry.site.enzyme.name, (countsByEnzyme.get(entry.site.enzyme.name) ?? 0) + 1);
    const isUnique = (entry: WorkbenchRestrictionCut): boolean => countsByEnzyme.get(entry.site.enzyme.name) === 1;

    const meta = section.createDiv({ cls: "molbio-molecular-workbench-cut-list-meta" });
    const singleCuts = sites.filter(isUnique);
    const uniqueCutters = singleCuts.length;
    const repeatHeading = "Cut twice or more";
    const setName = this.useTransientRestrictionSet
      ? this.activeWorkbenchRestrictionSetName ?? this.workbenchDigestOptionLabel()
      : "Common enzymes";
    // The count is of the chosen list only: say which one and how many enzymes it holds.
    const listLabel = this.useTransientRestrictionSet
      ? `${workbenchCount(enzymes.length, "enzyme", "enzymes")} in ${setName}`
      : `${enzymes.length} common ${enzymes.length === 1 ? "enzyme" : "enzymes"}`;
    meta.createSpan({ text: `${workbenchCount(uniqueCutters, "unique cutter", "unique cutters")} among ${listLabel}` });

    // One selection call for every row of this list: the recognition span, as the map selects it.
    const selectCut = ({ site, geometry, id }: WorkbenchRestrictionCut, syncLinear = true): void => this.applySelectedRange({
      startBp: geometry.recognitionStart,
      endBp: geometry.recognitionEnd,
      strand: "both",
      source: "feature-table",
      kind: "restriction-site",
      label: site.enzyme.name,
      restrictId: id,
    }, { syncLinear });
    // A compact row follows the sequence pane only when it is showing, as a feature row does; it never switches tabs.
    const selectCompact = (entry: WorkbenchRestrictionCut) => selectCut(entry, this.linearSequenceIsShowing());
    const offerAllUniqueCutters = (): void => this.renderRailAllEnzymeUniqueCutters(section, plasmid, enzymes, selectCompact);

    if (sites.length === 0) {
      section.createDiv({
        cls: "molbio-molecular-workbench-cut-list-empty",
        text: `No cut sites for ${listLabel}.`,
      });
      offerAllUniqueCutters();
      return;
    }
    // One toggle before the rows: Show all lists every cut in detail, Compact list returns to the compact rows. The
    // press redraws the rail; focus moves to the toggle drawn in the same place, without scrolling. A compact group too
    // long to show whole ends in a Show all row that does the same.
    const expanded = this.restrictionCutListExpanded;
    const toggleList = (): void => {
      this.restrictionCutListExpanded = !expanded;
      this.updateInspectorRails();
      parent.querySelector<HTMLElement>(".molbio-molecular-workbench-cut-list-meta > [aria-expanded]")?.focus({ preventScroll: true });
    };
    meta.createEl("button", {
      cls: "molbio-molecular-workbench-cut-list-overflow",
      text: expanded ? "Compact list" : "Show all",
      attr: {
        type: "button",
        "aria-expanded": String(expanded),
        "aria-label": expanded ? "Compact list of restriction cuts" : `Show all ${workbenchCount(sites.length, "restriction cut", "restriction cuts")}`,
      },
    }).addEventListener("click", toggleList);
    if (!expanded) {
      if (uniqueCutters) this.renderRailCutterRows(section, singleCuts, countsByEnzyme, selectCompact, undefined, undefined, toggleList);
      if (uniqueCutters < sites.length) {
        section.createDiv({ cls: "molbio-molecular-workbench-cut-list-meta", text: repeatHeading });
        this.renderRailCutterRows(section, sites.filter(entry => !isUnique(entry)), countsByEnzyme, selectCompact, repeatHeading, undefined, toggleList);
      }
      offerAllUniqueCutters();
      return;
    }

    const listbox = section.createDiv({
      cls: "molbio-molecular-workbench-cut-list-rows",
      attr: {
        role: "listbox",
        "aria-label": "Restriction cut positions",
      },
    });
    const renderCut = (parent: HTMLElement, entry: WorkbenchRestrictionCut): void => {
      const { site, geometry, id } = entry;
      const cutPosition = geometry.topCutPosition;
      const selected = isSelectedRestrictionCut(site, cutPosition, selectedRange, id);
      const enzymeCutCount = countsByEnzyme.get(site.enzyme.name) ?? 0;
      const rowCutSummary = formatWorkbenchRestrictionCutLabel(site, geometry, enzymeCutCount, plasmid.length, plasmid.topology);
      const row = parent.createEl("button", {
        cls: `molbio-molecular-workbench-cut-list-row${selected ? " is-selected" : ""}`,
        attr: {
          type: "button",
          role: "option",
          "data-restrict-id": id,
          "aria-selected": selected ? "true" : "false",
        },
      });
      row.dataset.cutSummary = rowCutSummary;
      const primary = row.createDiv({ cls: "molbio-molecular-workbench-cut-list-primary" });
      primary.createSpan({
        cls: "molbio-molecular-workbench-cut-list-enzyme",
        text: site.enzyme.name,
      });
      primary.createSpan({
        cls: "molbio-molecular-workbench-cut-list-position",
        text: formatBp(cutPosition),
      });
      const detail = row.createDiv({ cls: "molbio-molecular-workbench-cut-list-detail" });
      detail.createSpan({
        cls: `molbio-molecular-workbench-cut-list-end molbio-molecular-workbench-cut-list-end--${geometry.overhangKind}`,
        text: formatWorkbenchRestrictionCutType(site, geometry),
      });
      detail.createSpan({
        cls: "molbio-molecular-workbench-cut-list-nicks",
        text: `nicks top ${formatBp(geometry.topCutPosition)} · bottom ${formatBp(geometry.bottomCutPosition)}`,
      });
      this.renderWorkbenchRestrictionCutSchematic(detail, site, geometry, id, plasmid.length);
      const typeIIsOffset = formatWorkbenchRestrictionTypeIIsOffset(site, geometry, plasmid.length, plasmid.topology);
      if (typeIIsOffset) {
        detail.createSpan({
          cls: "molbio-molecular-workbench-cut-list-type-iis-offset",
          text: typeIIsOffset,
        });
      }
      row.createSpan({
        cls: "molbio-molecular-workbench-cut-list-strand",
        text: site.strand === 1 ? "+" : "-",
      });
      row.addEventListener("click", () => selectCut(entry));
    };
    for (const entry of singleCuts) renderCut(listbox, entry);
    const repeatCuts = sites.filter(entry => !isUnique(entry));
    if (repeatCuts.length) {
      const group = listbox.createDiv({ attr: { role: "group", "aria-label": repeatHeading } });
      group.createDiv({ cls: "molbio-molecular-workbench-cut-list-meta", text: repeatHeading, attr: { "aria-hidden": "true" } });
      for (const entry of repeatCuts) renderCut(group, entry);
    }
    setupRovingListboxNavigation(listbox);
    offerAllUniqueCutters();
  }

  /** Show predicted unique cuts below the chosen list when it omits any enzyme in the digest catalog. */
  private renderRailAllEnzymeUniqueCutters(
    section: HTMLElement,
    plasmid: Plasmid,
    chosen: readonly Enzyme[],
    select: (entry: WorkbenchRestrictionCut) => void,
  ): void {
    const catalog = this.allWorkbenchRestrictionEnzymes();
    const chosenNames = new Set(chosen.map((enzyme) => enzyme.name));
    if (catalog.every((enzyme) => chosenNames.has(enzyme.name))) return;
    const toggle = section.createEl("button", { cls: "molbio-molecular-workbench-cut-list-all-toggle", attr: { type: "button" } });
    const result = section.createDiv({ cls: "molbio-molecular-workbench-cut-list-all" });
    const paint = (): void => {
      const open = this.allEnzymeUniqueCuttersShown;
      toggle.setText(`${open ? "Hide" : "Show"} all unique cutters`);
      toggle.setAttribute("aria-expanded", String(open));
      result.replaceChildren();
      result.hidden = !open;
      if (!open) return;
      const scannedEnzymes = catalog.filter((enzyme) => enzymeIsActiveForMethylationContext(enzyme, "unknown"));
      const cuts = this.workbenchRestrictionCuts(plasmid, scannedEnzymes);
      const countsByEnzyme = new Map<string, number>();
      for (const { site } of cuts) countsByEnzyme.set(site.enzyme.name, (countsByEnzyme.get(site.enzyme.name) ?? 0) + 1);
      const unique = cuts.filter(({ site }) => countsByEnzyme.get(site.enzyme.name) === 1);
      const meta = result.createDiv({ cls: "molbio-molecular-workbench-cut-list-meta" });
      const uniqueLabel = workbenchCount(unique.length, "predicted unique cutter", "predicted unique cutters");
      const enzymeLabel = workbenchCount(scannedEnzymes.length, "enzyme", "enzymes");
      meta.createSpan({ text: `${uniqueLabel} among ${enzymeLabel} · host methylation unknown` });
      // Every cutter this reports is one press away: no "Show all N" row behind the first 60.
      if (unique.length) this.renderRailCutterRows(result, unique, countsByEnzyme, select, "Predicted unique cutters", unique.length);
    };
    allUniqueCutterPaints.set(toggle, paint);
    toggle.addEventListener("click", () => {
      this.allEnzymeUniqueCuttersShown = !this.allEnzymeUniqueCuttersShown;
      paint();
      // The same panel is mounted under the other tabs too: each button says what the one shared state is.
      this.contentEl.querySelectorAll(".molbio-molecular-workbench-cut-list-all-toggle").forEach((other) => {
        if (other !== toggle) allUniqueCutterPaints.get(other)?.();
      });
    });
    paint();
  }

  /** Compact rows for one group of restriction cuts, in cut order. */
  private renderRailCutterRows(
    section: HTMLElement,
    sites: readonly WorkbenchRestrictionCut[],
    countsByEnzyme: ReadonlyMap<string, number>,
    select: (entry: WorkbenchRestrictionCut) => void,
    label = "Restriction cut positions",
    rowLimit = PROPERTY_LIST_ROW_LIMIT,
    showAll?: () => void,
  ): void {
    this.renderRailPropertyRows(section, "cutters", label, sites.map((entry) => {
      const name = entry.site.enzyme.name;
      const place = formatBp(entry.geometry.topCutPosition);
      const count = countsByEnzyme.get(name) ?? 0;
      return {
        cells: [name, place],
        label: `${name}, ${count === 1 ? "unique cutter" : workbenchCount(count, "site", "sites")}, cut after ${place}`,
        select: () => select(entry),
      };
    }), rowLimit, showAll);
  }

  /**
   * Compact Properties rows: one button per item, its name and where it sits. Rows past the limit wait behind one
   * "Show all N" row, which adds them in place, or runs `showAll` when the list has its own way to show everything.
   */
  private renderRailPropertyRows(
    section: HTMLElement,
    key: "cutters" | "features",
    label: string,
    items: readonly WorkbenchPropertyRow[],
    rowLimit = PROPERTY_LIST_ROW_LIMIT,
    showAll?: () => void,
  ): void {
    const list = section.createDiv({ cls: `molbio-prop-list is-${key}`, attr: { role: "listbox", "aria-label": label } });
    // The range column (monospace) is as wide as the longest range of all the rows, so Show all adds none wider.
    if (key === "features") list.style.setProperty("--molbio-prop-range-ch", String(items.reduce((most, item) => Math.max(most, item.cells[2]?.length ?? 0), 0)));
    const addRow = (item: WorkbenchPropertyRow): HTMLElement => {
      const row = list.createEl("button", {
        cls: `molbio-prop-row is-${key}`,
        attr: { type: "button", role: "option", "aria-selected": "false", "aria-label": item.label },
      });
      if (item.swatch !== undefined) {
        const swatch = row.createEl("i", { cls: "molbio-prop-swatch", attr: { "aria-hidden": "true" } });
        swatch.style.background = item.swatch;
        if (item.swatchKey) this.keyFeatureSwatch(swatch, item.swatchKey.feature, item.swatchKey.id, item.swatch);
      }
      for (const cell of item.cells) row.createSpan({ text: cell });
      row.addEventListener("click", () => item.select());
      return row;
    };
    items.slice(0, rowLimit).forEach(addRow);
    setupRovingListboxNavigation(list);
    if (items.length <= rowLimit) return;
    const total = items.length.toLocaleString();
    const more = section.createEl("button", {
      cls: "molbio-molecular-workbench-cut-list-overflow",
      text: `Show all ${total}`,
      attr: { type: "button", "aria-label": `Show all ${total} ${key}` },
    });
    more.addEventListener("click", showAll ?? (() => {
      const first = items.slice(rowLimit).map(addRow)[0];
      more.remove();
      setupRovingListboxNavigation(list);
      first.focus({ preventScroll: true });
    }));
  }

  /** The annotated features in Properties while nothing is selected: name, type and range, by start. */
  private renderRailFeatureList(parent: HTMLElement, plasmid: Plasmid): void {
    const rows = filterSortWorkbenchFeatureRows(
      buildWorkbenchFeatureInventoryRows(plasmid.features, plasmid.length, plasmid.topology, this.showSourceFeature()),
      { query: "", typeFilter: "all", sortKey: "range", sortDirection: "asc" },
    );
    if (rows.length === 0) return;
    const section = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-section" });
    const title = section.createDiv({ cls: "molbio-molecular-workbench-inspector-section-title" });
    setIcon(title.createSpan({ cls: "molbio-molecular-workbench-inspector-section-icon" }), "list-tree");
    title.createEl("h4", { text: "Features" });
    this.renderRailPropertyRows(section, "features", "Features", rows.map((row) => ({
      cells: [row.name, row.typeLabel, row.rangeLabel],
      label: `${row.name}, ${row.typeLabel}, ${row.rangeLabel}`,
      swatch: row.color,
      swatchKey: { feature: row.feature, id: row.featureId },
      // The Features table's call; the sequence pane follows only when it is already showing.
      select: () => this.applySelectedFeature(row.featureId, { source: "feature-table", syncLinear: this.linearSequenceIsShowing() }),
    })));
  }

  private renderWorkbenchRestrictionCutSchematic(
    parent: HTMLElement,
    site: RestrictionSite,
    geometry: RestrictionCutGeometry,
    restrictId: string,
    plasmidLength: number,
  ): void {
    const schematic = renderRestrictionCutSchematic(parent, {
      enzymeName: site.enzyme.name,
      recognition: site.enzyme.recognition,
      strand: site.strand,
      typeIIs: Boolean(site.enzyme.typeIIs),
    }, geometry, {
      datasetFlag: "workbenchRestrictCutSchematic",
      compact: true,
      decorative: true,
      plasmidLength,
    });
    schematic.addClass("molbio-molecular-workbench-cut-list-schematic");
    schematic.dataset.restrictId = restrictId;
    schematic.setAttribute("data-restrict-id", restrictId);
  }

  /**
   * The primer_bind features the circular map draws as a library primer, read from the layout the map drew
   * (`circularPrimerStandIns`): never from the primer list, because a primer that found no free lane is not drawn and
   * the feature's own arc stays. Only the circular projection drops a feature for a primer; the Linear map draws every
   * feature's own bar beside the primer arrows, so there each swatch keeps its colour.
   */
  private swatchStandIns(): ReadonlyMap<string, FeatureSwatchStandIn> {
    return this.effectiveMapProjection(this.snapshot?.plasmid) === "circular" ? this.circularPrimerStandIns ?? NO_SWATCH_STAND_INS : NO_SWATCH_STAND_INS;
  }

  /** A feature's swatch shows what the map draws: the arc's colour, the primer's paint when a primer stands for it, and the class key in Monotone. */
  private keyFeatureSwatch(swatch: HTMLElement, feature: Feature, featureId: string, color: string): void {
    swatch.dataset.featureSwatchId = featureId;
    swatch.dataset.featureSwatchColor = color;
    keySwatchToFeature(swatch, feature);
    paintFeatureSwatch(swatch, color, this.swatchStandIns().get(featureId), this.swatchesFollowLinearMap());
  }

  /** The Linear map is the one chosen: it draws every feature's own bar, and Monotone's keys take its glyphs. */
  private swatchesFollowLinearMap(): boolean {
    return this.effectiveMapProjection(this.snapshot?.plasmid) === "linear";
  }

  /** Monotone and the high-contrast overlay are body classes set from Settings; the keys' words follow them. Called again after a window move: it drops the old window's watch. */
  private watchSwatchKeyTheme(): void {
    this.swatchKeyThemeObserver?.disconnect();
    this.swatchKeyThemeObserver = null;
    const body = this.contentEl.ownerDocument.body;
    const Observer = this.contentEl.ownerDocument.defaultView?.MutationObserver;
    if (!Observer) return;
    let shown = monotoneKeysShown(body);
    const observer = new Observer(() => {
      if (monotoneKeysShown(body) === shown) return;
      shown = !shown;
      this.syncFeatureSwatchesWithMap();
    });
    observer.observe(body, { attributes: true, attributeFilter: ["class"] });
    this.swatchKeyThemeObserver = observer;
  }

  /** The circular map redrew: the swatches follow the primers it now draws, by feature id. */
  private noteCircularLayoutDrawn(layout: LayoutResult, mode: WorkbenchCircularMapMode): void {
    // The thumbnail beside the Sequence tab stands aside for a full map; a full map is the one a person reads.
    if (mode === "sync" && this.circularMapHandles.some((entry) => entry.mode === "full")) return;
    const next = new Map<string, FeatureSwatchStandIn>();
    for (const [index, standIn] of circularPrimerStandIns(layout)) {
      const feature = layout.plasmid.features[index];
      if (feature) next.set(workbenchFeatureId(feature, index, layout.plasmid.features), standIn);
    }
    this.setCircularPrimerStandIns(next);
  }

  private setCircularPrimerStandIns(next: ReadonlyMap<string, FeatureSwatchStandIn>): void {
    const current = this.circularPrimerStandIns ?? NO_SWATCH_STAND_INS;
    if (next.size === current.size && [...next].every(([id, standIn]) => current.get(id) === standIn)) return;
    this.circularPrimerStandIns = next;
    this.syncFeatureSwatchesWithMap();
  }

  /** Repaint every drawn swatch from what the active map draws (a redraw of the map, a projection switch). */
  private syncFeatureSwatchesWithMap(): void {
    const standIns = this.swatchStandIns();
    const linear = this.swatchesFollowLinearMap();
    this.contentEl.querySelectorAll<HTMLElement>("[data-feature-swatch-id]").forEach((swatch) => {
      paintFeatureSwatch(swatch, swatch.dataset.featureSwatchColor ?? "", standIns.get(swatch.dataset.featureSwatchId ?? ""), linear);
    });
  }

  private renderRailFeaturesPanel(parent: HTMLElement, snapshot: WorkbenchSnapshot, opts: { showHeader?: boolean } = {}): void {
    const plasmid = snapshot.plasmid;
    const allRows = plasmid ? buildWorkbenchFeatureInventoryRows(plasmid.features, plasmid.length, plasmid.topology, this.showSourceFeature()) : [];
    const typeOptions = buildWorkbenchFeatureTypeOptions(allRows);
    if (this.featureInventoryTypeFilter !== "all" && !typeOptions.includes(this.featureInventoryTypeFilter)) {
      this.featureInventoryTypeFilter = "all";
    }
    const visibleRows = filterSortWorkbenchFeatureRows(allRows, {
      query: this.featureInventoryQuery,
      typeFilter: this.featureInventoryTypeFilter,
      sortKey: this.featureInventorySortKey,
      sortDirection: this.featureInventorySortDirection,
    });
    // The Features TAB is already named by the active workbench tab, so it passes
    // showHeader:false to drop the redundant "Features" h3 + the static (stale-
    // after-filter) "N of M annotated" counter; the live toolbar counter remains.
    // The right-rail sidebar keeps the header (it disambiguates stacked panels).
    if (opts.showHeader !== false) {
      this.renderRailPanelHeader(
        parent,
        "Features",
        plasmid ? `${visibleRows.length.toLocaleString()} of ${allRows.length.toLocaleString()} annotated` : "No plasmid loaded",
        "list-tree",
      );
    }

    if (!plasmid) {
      this.renderRailEmpty(parent, "Open a plasmid note to inspect annotated features.");
      return;
    }

    renderMultipartFeatureInventory(parent, plasmid, id => this.openMultipartInspector(plasmid, id));
    const standIns = (): ReadonlyMap<string, FeatureSwatchStandIn> => this.swatchStandIns();
    const onLinearMap = (): boolean => this.swatchesFollowLinearMap();
    renderMolecularWorkbenchFeatureInventory(parent, {
      // Read on every row rebuild (a sort or a filter after a projection switch), not kept from the mount.
      get primerStandIns() { return standIns(); },
      get onLinearMap() { return onLinearMap(); },
      rows: allRows,
      totalRows: allRows.length,
      typeOptions,
      selectedFeatureId: this.selectedFeatureIdForSelection(),
      hiddenFeatureIds: this.hiddenFeatureIds,
      query: this.featureInventoryQuery,
      typeFilter: this.featureInventoryTypeFilter,
      sortKey: this.featureInventorySortKey,
      sortDirection: this.featureInventorySortDirection,
      onQueryChange: (query) => {
        this.featureInventoryQuery = query;
      },
      onTypeFilterChange: (typeFilter) => {
        this.featureInventoryTypeFilter = typeFilter;
      },
      onSortChange: (sortKey) => {
        if (this.featureInventorySortKey === sortKey) {
          this.featureInventorySortDirection = this.featureInventorySortDirection === "asc" ? "desc" : "asc";
        } else {
          this.featureInventorySortKey = sortKey;
          this.featureInventorySortDirection = "asc";
        }
      },
      onSelectFeature: (featureId) => {
        this.applySelectedFeature(featureId, { source: "feature-table", syncLinear: false });
      },
      renderSelectionActions: (actions) => this.renderPrimerActions(actions, snapshot),
      onInspectFeature: (featureId) => {
        this.openFeatureInspector(featureId, snapshot);
      },
      onEditFeature: (featureId) => {
        this.openInlineFeatureEditorForFeatureId(featureId, snapshot);
      },
      onCreateFeature: () => {
        this.openInlineFeatureEditorForCreate(snapshot);
      },
      onAutoAnnotate: plasmid.sequence
        ? () => {
            this.openAutoAnnotateModal(snapshot);
          }
        : undefined,
      onHoverFeatureKey: (featureKey) => {
        this.setHoveredFeatureKey(featureKey);
      },
      onToggleVisibility: (featureId) => {
        if (this.hiddenFeatureIds.has(featureId)) {
          this.hiddenFeatureIds.delete(featureId);
        } else {
          this.hiddenFeatureIds.add(featureId);
        }
        this.updateFeatureVisibilityAffordances();
      },
    });
  }

  /**
   * The Checks tab's attention mark. The count comes from the sources the Checks
   * panel lists (workflow outputs with warnings, annotations with a library update),
   * is worked out once per snapshot while the window is idle, and is kept until the
   * activity log changes. Selecting, scrolling, zooming and resizing never reach it.
   */
  private syncChecksAttention(snapshot: WorkbenchSnapshot | null): void {
    if (!snapshot) return;
    const known = this.checksAttention.get(snapshot);
    if (known !== undefined) {
      this.paintChecksAttention(known);
      return;
    }
    // The activity log is read once per snapshot; that read calls back here when it lands, or when it
    // fails (then only the annotation updates count).
    if (snapshot.file && this.statusActivity.get(snapshot) === undefined && !this.checksLogUnreadable.has(snapshot)) return;
    if (this.checksAttentionQueued.has(snapshot)) return;
    this.checksAttentionQueued.add(snapshot);
    runWhenIdle(this.contentEl.ownerDocument.defaultView, () => {
      this.checksAttentionQueued.delete(snapshot);
      if (this.snapshot !== snapshot || !this.contentEl.isConnected) return;
      const entries = this.statusActivity.get(snapshot);
      if (snapshot.file && entries === undefined && !this.checksLogUnreadable.has(snapshot)) return;
      const count = countChecksAttention({
        entries: entries ?? null,
        plasmid: snapshot.plasmid,
        hasSourceNote: snapshot.file !== null,
        sourceEntity: snapshot.plasmid?.name ?? snapshot.file?.basename ?? "active entity",
        sourcePath: snapshot.file?.path ?? "",
      });
      this.checksAttention.set(snapshot, count);
      this.paintChecksAttention(count);
    });
  }

  /**
   * Take a finished read of a note's activity log into what the view holds. A read that began before the
   * held log was cleared is dropped. The mark's count is dropped whenever the entries held change, so it is
   * worked out again from the entries the Checks panel shows.
   */
  private acceptActivityRead(snapshot: WorkbenchSnapshot, file: TFile, entries: readonly ActivityEntry[], generation: number): boolean {
    if (generation !== this.activityGeneration) return false;
    const changed = this.statusActivity.get(snapshot) !== entries || this.checksLogUnreadable.has(snapshot);
    this.statusActivity.set(snapshot, entries);
    if (this.snapshot === snapshot) this.cachedActivityByPath.set(file.path, entries);
    this.checksLogUnreadable.delete(snapshot);
    if (changed) this.checksAttention.delete(snapshot);
    return true;
  }

  /**
   * A read of the log failed: with no log held, the mark counts the annotation updates alone. The failure is
   * remembered for the snapshot until the held log is cleared, so later status updates neither read the log
   * again nor count again. Returns whether the failure still applied (a read from before a clear is dropped).
   */
  private noteActivityReadFailed(snapshot: WorkbenchSnapshot, generation: number): boolean {
    if (generation !== this.activityGeneration || this.statusActivity.get(snapshot) !== undefined) return false;
    if (this.checksLogUnreadable.has(snapshot)) return true;
    this.checksLogUnreadable.add(snapshot);
    this.checksAttention.delete(snapshot);
    if (this.snapshot === snapshot) {
      if (snapshot.file) this.cachedActivityByPath.delete(snapshot.file.path);
      if (this.statusLastActivity?.entry && this.statusLastActivity.path === snapshot.file?.path) {
        this.statusLastActivity = null;
        this.updateStatusStrip(snapshot);
      }
      this.syncChecksAttention(snapshot);
    }
    return true;
  }

  /**
   * Read a note's activity log for a snapshot. The status bar and the Checks panel both ask, and while one
   * read is in flight for the same snapshot and generation they share it, so both see the same result and a
   * failure is the same failure for both. A read that finishes after the held log was cleared is dropped.
   */
  private readSnapshotActivity(snapshot: WorkbenchSnapshot, file: TFile): Promise<ActivityReadOutcome> {
    const generation = this.activityGeneration;
    const shared = this.activityReadsInFlight.get(snapshot);
    if (shared && shared.generation === generation) return shared.read;
    const read: Promise<ActivityReadOutcome> = readActivityAsync(this.app, file, { sourceText: snapshot.source }).then(
      (entries): ActivityReadOutcome => this.acceptActivityRead(snapshot, file, entries, generation)
        ? { state: "loaded", entries }
        : { state: "stale" },
      (): ActivityReadOutcome => this.noteActivityReadFailed(snapshot, generation)
        ? { state: "failed" }
        : { state: "stale" },
    ).finally(() => {
      // Also when taking the result in threw, so a failed promise is never handed out again.
      if (this.activityReadsInFlight.get(snapshot)?.read === read) this.activityReadsInFlight.delete(snapshot);
    });
    this.activityReadsInFlight.set(snapshot, { generation, read });
    return read;
  }

  private paintChecksAttention(count: number): void {
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => this.rightRailShells.get(rail)?.setChecksAttention(count));
  }

  private renderRailChecksPanel(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    activityEntries?: readonly ActivityEntry[],
  ): void {
    const plasmid = snapshot.plasmid;
    const snapshotEntries = activityEntries ?? this.statusActivity.get(snapshot);
    const cachedByPath = snapshot.file ? this.cachedActivityByPath.get(snapshot.file.path) : undefined;
    parent.dataset.workbenchChecksSelection = this.selection ? "1" : "0";
    this.renderRailPanelHeader(parent, "Checks", "Source and workflow readiness", "badge-check");
    const workflowHost = parent.createDiv({ cls: "molbio-molecular-workbench-checks-workflow-host" });
    const renderWorkflowInto = (target: HTMLElement, loaded: readonly ActivityEntry[]): void => {
      renderMolecularWorkbenchWorkflowResults(target, {
        entries: loaded,
        sourceEntity: snapshot.plasmid?.name ?? snapshot.file?.basename ?? "active entity",
        sourcePath: snapshot.file?.path ?? "",
        onOpenPath: (path) => this.openWorkflowReviewOutput(path),
        onRunCommand: (commandId) => this.runWorkflowReviewCommand(commandId),
      });
    };
    const initialEntries = snapshotEntries ?? cachedByPath;
    if (initialEntries !== undefined) {
      renderWorkflowInto(workflowHost, initialEntries);
    } else if (snapshot.file) {
      workflowHost.createDiv({
        cls: "molbio-molecular-workbench-linear-loading",
        text: "Loading workflow history…",
      });
    } else {
      renderWorkflowInto(workflowHost, []);
    }
    if (snapshotEntries === undefined && snapshot.file) {
      const targetFile = snapshot.file;
      if (this.checksLogUnreadable.has(snapshot)) {
        // This snapshot's log already failed to read; that stays so until the held log is cleared.
        workflowHost.setText("Workflow history unavailable.");
      } else {
        void this.readSnapshotActivity(snapshot, targetFile).then((outcome) => {
          if (outcome.state === "stale" || this.snapshot !== snapshot) return;
          if (outcome.state === "loaded") this.syncChecksAttention(snapshot);
          if (!workflowHost.isConnected) return;
          if (outcome.state === "failed") {
            workflowHost.setText("Workflow history unavailable.");
          } else if (outcome.entries !== initialEntries) {
            workflowHost.empty();
            renderWorkflowInto(workflowHost, outcome.entries);
          }
        });
      }
    }

    if (plasmid && snapshot.file) this.renderLibraryAnnotationReview(parent, snapshot);

    const trackSummary = formatWorkbenchLinearTrackSummary(this.linearTrackState);
    const rows: Array<[string, string, "ok" | "warn" | "muted"]> = [
      ["Source note", snapshot.file?.path ?? "No active source note", snapshot.file ? "ok" : "warn"],
      ["Plasmid block", plasmid ? "Parsed" : snapshot.parseErrors.length > 0 ? "Needs attention" : "Not detected", plasmid ? "ok" : "warn"],
      ["Sequence", plasmid?.sequence ? `${formatBp(plasmid.sequence.length)} bp stored` : "Length-only or unavailable", plasmid?.sequence ? "ok" : "muted"],
      ["Features", plasmid ? workbenchCount(displayFeatureCount(plasmid.features, plasmid.length, plasmid.topology, this.showSourceFeature()), "annotation", "annotations") : "No feature table", plasmid ? "ok" : "muted"],
      ["Linear tracks", trackSummary, this.linearTrackState ? "ok" : "muted"],
      ["Sanger/MSA", snapshot.hasSangerMsa ? "Detected" : "Not detected", snapshot.hasSangerMsa ? "ok" : "muted"],
      ["Selection", this.selection ? "Active" : "None", this.selection ? "ok" : "muted"],
    ];

    const list = parent.createDiv({ cls: "molbio-molecular-workbench-rail-check-list" });
    for (const [label, value, status] of rows) {
      const row = list.createDiv({
        cls: `molbio-molecular-workbench-rail-check molbio-molecular-workbench-rail-check--${status}`,
        attr: {
          "aria-description": `${label}: ${value}`,
          "data-full-text": `${label}: ${value}`,
        },
      });
      row.createSpan({ cls: "molbio-molecular-workbench-rail-check-label", text: label });
      row.createSpan({ cls: "molbio-molecular-workbench-rail-check-value", text: value });
    }

    const actions = parent.createDiv({ cls: "molbio-molecular-workbench-rail-actions" });
    this.renderToolbarButton(actions, "Refresh", "refresh-cw", () => {
      void this.refreshFromFile(this.currentFile);
    });
    if (snapshot.file) {
      this.renderToolbarButton(actions, "Open source", "file-text", () => {
        this.openSourceNote(snapshot.file);
      });
    }
  }

  private openSourceNote(file: TFile | null): void {
    if (!file) return;
    revealWorkbenchFile(this.app, file).catch((error: unknown) => notify.error("Open source", error));
  }

  private openWorkflowReviewOutput(path: string): void {
    void this.openWorkflowReviewOutputAsync(path);
  }

  private async openWorkflowReviewOutputAsync(path: string): Promise<void> {
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        await revealWorkbenchFile(this.app, file);
        return;
      }
      await this.app.workspace.openLinkText(path, this.currentFile?.path ?? "", false);
    } catch (err) {
      notify.error(`Open workflow output ${path}`, err);
    }
  }

  private runWorkflowReviewCommand(commandId: string): void {
    this.contentEl.focus();
    executeWorkbenchCommand(this.app, commandId, `Could not open ${commandId}.`, {
      file: this.snapshot?.file ?? this.currentFile,
      workbench: this,
    });
  }

  private renderRailPanelHeader(parent: HTMLElement, title: string, detail: string, iconName: string): void {
    const header = parent.createDiv({ cls: "molbio-molecular-workbench-rail-panel-header" });
    const titleWrap = header.createDiv({ cls: "molbio-molecular-workbench-rail-panel-title" });
    setIcon(titleWrap.createSpan({ cls: "molbio-molecular-workbench-rail-panel-icon" }), iconName);
    titleWrap.createEl("h3", { text: title });
    header.createSpan({ cls: "molbio-molecular-workbench-rail-panel-detail", text: detail });
  }

  private renderRailEmpty(parent: HTMLElement, text: string): void {
    parent.createDiv({
      cls: "molbio-molecular-workbench-rail-empty",
      text,
    });
  }

  private renderFeatureInspector(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const model = this.featureInspectorModel(plasmid, feature, yamlIndex);
    const summary = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-summary" });
    const swatch = summary.createSpan({ cls: "molbio-molecular-workbench-inspector-swatch" });
    // Match the inventory/map hue for auto-coloured features so the selected
    // feature keeps the same colour between the Features table and Properties.
    swatch.style.background = model.swatchColor;
    this.keyFeatureSwatch(swatch, feature, workbenchFeatureId(feature, yamlIndex, plasmid.features), model.swatchColor);
    const copy = summary.createDiv({ cls: "molbio-molecular-workbench-inspector-title-copy" });
    const name = copy.createEl("h4", { text: model.title });
    this.setInspectorHeadTooltip(name, model.title);
    copy.createSpan({ text: model.detail });
    this.renderMetadataGrid(parent, model.metadataRows);
    this.renderLibraryAnnotationReview(parent, snapshot, yamlIndex);

    // The map's menu lists every action; here they are one quiet row, the rest behind "More actions".
    const actions = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-actions molbio-molecular-workbench-inspector-actions--quiet" });
    this.renderFeatureInspectorActions(actions, snapshot, feature, yamlIndex, model.sequence);
    this.renderMoreFeatureActions(actions);
  }

  /**
   * Duplicate and Delete feature leave the inspector's grid for one "More" button (its accessible name is
   * "More actions") that lists them as the map's menu does (Delete after a divider, in red). Every button stays in the
   * markup, hidden, and the menu runs its click, so words and behaviour never drift; Inspect locus stays in the grid
   * (it is a toggle that shows the Lens is open, and the Lens returns focus to it). The menu closes with a note
   * refresh, and an item does nothing once the note or the selection has changed.
   */
  private renderMoreFeatureActions(actions: HTMLElement): void {
    const folded = Array.from(actions.querySelectorAll<HTMLButtonElement>(":scope > button"))
      .filter((button) => MORE_FEATURE_ACTION_ICONS.has(button.dataset.workbenchIcon ?? ""));
    if (folded.length === 0) return;
    for (const button of folded) button.classList.add("is-in-more");
    const trigger = this.renderToolbarButton(actions, "More", "ellipsis", () => {
      // The row can outlive a prose-only save (the snapshot is replaced and the panel stays), so what an item checks is
      // read when the menu opens, as the map's menu reads it.
      const snapshot = this.snapshot;
      const generation = this.refreshGeneration;
      const selectedId = this.resolveSelectedFeature(snapshot?.plasmid ?? null)?.id ?? null;
      this.hideMapFeatureMenu();
      const menu = new Menu();
      this.mapFeatureMenu = menu;
      trackWorkbenchMenu(menu, trigger, () => {
        if (this.mapFeatureMenu === menu) this.mapFeatureMenu = null;
        trigger.setAttribute("aria-expanded", "false");
      });
      this.addFeatureActionItems(menu, folded, () => (
        this.snapshot === snapshot
        && this.refreshGeneration === generation
        && this.renderedModifySerial === this.noteModifySerial
        && this.resolveSelectedFeature(snapshot?.plasmid ?? null)?.id === selectedId
      ));
      trigger.setAttribute("aria-expanded", "true");
      const rect = trigger.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
    });
    trigger.setAttribute("aria-label", "More actions");
    trigger.dataset.fullText = "More actions";
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    trigger.dataset.workbenchAction = "feature-more-actions";
  }

  /**
   * One menu item for each feature-action button: its name and icon, greyed while the button is, in red after a
   * divider for Delete feature. An item runs the button's own click while `canRun` still holds.
   */
  private addFeatureActionItems(menu: Menu, buttons: readonly HTMLButtonElement[], canRun: () => boolean): void {
    for (const button of buttons) {
      // Delete feature is the inspector's last action; here it sits apart, after a divider, in red.
      const destructive = button.dataset.workbenchIcon === "trash-2";
      if (destructive) menu.addSeparator();
      // A greyed item shows its name only: the reason would stretch the menu (it is the item's hover label).
      const label = button.getAttribute("aria-label") ?? "";
      const reason = button.dataset.disabledReason;
      const title = button.disabled && reason && label.endsWith(`: ${reason}`) ? label.slice(0, -(reason.length + 2)) : label;
      menu.addItem((item) => {
        if (destructive) item.setWarning(true);
        item.setTitle(title).setDisabled(button.disabled).onClick(() => {
          if (canRun()) button.click();
        });
        if (button.dataset.workbenchIcon) item.setIcon(button.dataset.workbenchIcon);
        if (button.getAttribute("aria-expanded") === "true") item.setChecked(true);
        const dom = (item as unknown as { dom?: HTMLElement }).dom;
        if (dom && button.disabled && reason) setTooltip(dom, reason, { placement: "right" });
      });
    }
  }

  /** A long feature name ends in an ellipsis in the rail's head; the app's own hover label gives it whole. */
  private setInspectorHeadTooltip(head: HTMLElement, name: string): void {
    setTooltip(head, name, { placement: "bottom", delay: 450 });
    head.removeAttribute("title");
  }

  private renderLibraryAnnotationReview(parent: HTMLElement, snapshot: WorkbenchSnapshot, yamlIndex?: number): void {
    if (!snapshot.plasmid || !snapshot.file) return;
    const file = snapshot.file;
    renderLibraryAnnotationReview(parent, {
      app: this.app, file, plasmid: snapshot.plasmid, yamlIndex,
      undoStack: this.getFeatureUndoStack(),
      onApplied: async () => {
        if (this.currentFile?.path === file.path) await this.refreshFromFile(file);
      },
    });
  }

  private featureInspectorModel(
    plasmid: Plasmid,
    feature: Feature,
    yamlIndex: number,
  ): {
    swatchColor: string;
    title: string;
    detail: string;
    sequence: string | null;
    metadataRows: Array<[string, string]>;
  } {
    const sequence = featureSequence(plasmid, feature);
    // A CDS row reports the protein from its /codon_start, /transl_table and
    // initiator Met, the same protein the Translate action copies.
    const translation = sequence && isAnnotatedCdsFeature(feature)
      ? translateFeatureForAction(plasmid, feature)
      : null;
    let proteinSummary = "not translated";
    if (translation?.ok) {
      const residues = translatedResidueCount(translation.protein);
      const internalStops = (translation.protein.slice(0, residues).match(/\*/g) || []).length;
      proteinSummary = `${residues.toLocaleString()} aa`
        + (internalStops > 0 ? `, ${internalStops} internal stop${internalStops === 1 ? "" : "s"}` : "");
    } else if (translation && translation.reason === "invalid-cds") {
      proteinSummary = "not translated (CDS metadata error)";
    }
    const variantIdentity = autoAnnotateVariantLabel(feature.notes);
    const visibleNotes = visibleAutoAnnotateNotes(feature.notes);
    // Notes shows only note text, so the type names a regulatory class:
    // the T7 promoter and the T7 terminator read apart.
    const regulatoryClass = genBankRegulatoryClass(feature.notes);
    const typeLabel = `${formatFeatureTypeLabel(feature.type)}${regulatoryClass ? ` (${regulatoryClass})` : ""}`;
    return {
      swatchColor: feature.color ?? `var(${colorVarForFeature(yamlIndex)})`,
      title: feature.name || "Unnamed feature",
      // the selection's numbers (start, end, length) are the status bar's; the rail's head names the kind.
      detail: typeLabel,
      sequence,
      // the head line above the grid gives the name and type, so the grid starts at what it does not say
      // (as the range inspector does); the head's name wraps rather than being cut.
      metadataRows: [
        ["Strand", feature.strand === 1 ? "Forward" : feature.strand === -1 ? "Reverse" : "Both"],
        ...(variantIdentity ? [["Identity", variantIdentity] as [string, string]] : []),
        ["GC", sequence ? `${gcContent(sequence).toFixed(1)}%` : "not available"],
        // An empty value is left out, not printed as a dash; Protein is said only of a CDS.
        ...(translation ? [["Protein", proteinSummary] as [string, string]] : []),
        ...(feature.uniprot ? [["UniProt", feature.uniprot] as [string, string]] : []),
        ...(visibleNotes ? [["Notes", visibleNotes] as [string, string]] : []),
      ],
    };
  }

  private renderFeatureInspectorActions(
    actions: HTMLElement,
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
    sequence: string | null,
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const hasSequence = Boolean(plasmid.sequence);
    this.renderToolbarButton(actions, "Copy seq", "copy", () => {
      this.copyText(sequence, `Copied feature sequence, ${workbenchCount(sequence?.length ?? 0, "base", "bases")}.`);
    }, {
      disabled: !hasSequence || !sequence,
      disabledReason: !hasSequence || !sequence ? "No sequence is stored for this feature." : undefined,
    });
    this.renderToolbarButton(actions, "Show in sequence", "align-left", () => {
      const selected = findFeatureByIdentityForWorkbench(plasmid, feature, yamlIndex);
      if (!selected) {
        notify.warn("Could not resolve this feature in the current plasmid.");
        return;
      }
      this.requestLinearReveal({ kind: "feature", featureId: selected.id });
    }, {
      actionId: "show-in-sequence",
      disabled: !hasSequence,
      disabledReason: !hasSequence ? "No sequence is stored for this plasmid." : undefined,
    });
    this.renderInspectLocusAction(actions, snapshot, {
      startBp: feature.start,
      endBp: feature.end,
      strand: feature.strand === -1 ? "-" : feature.strand === 1 ? "+" : "both",
      source: "feature-table",
      kind: "range",
      label: feature.name,
    });
    // Only a CDS that translates has a protein; the Protein row says "not
    // translated" otherwise, so the button agrees with it. A CDS that cannot
    // be translated says why.
    const translation = sequence && isAnnotatedCdsFeature(feature) ? translateFeatureForAction(plasmid, feature) : null;
    const translates = !!translation?.ok;
    this.renderToolbarButton(actions, "Copy protein", "hexagon", () => {
      if (!sequence) {
        notify.warn("No sequence is stored for this feature.");
        return;
      }
      // CDS rules for a CDS, plain frame +1 for any other feature; the
      // notice names which rules produced the copied protein.
      const result = translateFeatureForAction(plasmid, feature);
      if (!result.ok) {
        notify.warn(result.message);
        return;
      }
      this.copyText(result.protein, `Copied ${feature.name || "feature"} translation (${result.rules}).`);
    }, {
      disabled: !translates,
      disabledReason: !sequence
        ? "No sequence is stored for this feature."
        : translation && !translation.ok
          ? translation.message
          : "Only a CDS feature has a protein. To translate other bases, select them and use Translate.",
    });
    this.renderToolbarButton(actions, "Edit", "pencil", () => {
      this.openInlineFeatureEditorForEdit(snapshot, feature, yamlIndex);
    });
    this.renderToolbarButton(actions, "Duplicate", "copy-plus", () => {
      void this.handleDuplicateWorkbenchFeature(snapshot, feature, yamlIndex);
    });
    // The selection bar's "Delete bases" removes sequence; this removes only
    // the annotation, so the label and hint name what goes.
    this.renderToolbarButton(actions, "Delete feature", "trash-2", () => {
      void this.handleDeleteWorkbenchFeature(snapshot, feature, yamlIndex);
    }, { hint: "Remove this annotation. The bases stay." });
  }

  private renderRangeInspector(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    range: WorkbenchSelectedRange,
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const selectedCut = range.kind === "restriction-site"
      ? this.resolveSelectedRestrictionCut(plasmid, range)
      : null;
    const seq = extractRange(plasmid, range.startBp, range.endBp, range.strand === "-" ? -1 : 1);
    if (range.kind !== "cursor") {
      const title = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-summary" });
      const icon = title.createSpan({ cls: "molbio-molecular-workbench-inspector-range-icon" });
      setIcon(icon, range.kind === "restriction-site" ? "scissors" : "scan-line");
      const copy = title.createDiv({ cls: "molbio-molecular-workbench-inspector-title-copy" });
      if (selectedCut || range.label) copy.createEl("h4", { text: selectedCut?.site.enzyme.name ?? range.label });
      copy.createSpan({
        // the cut model below holds the site and nick positions; the head says what is selected.
        text: selectedRangeHeading(range, plasmid),
      });

      if (selectedCut) {
        this.renderSelectedRestrictionCutInspector(parent, plasmid, selectedCut);
      } else {
        const recognitionOnly = range.kind === "restriction-site" && range.label
          ? this.workbenchRestrictionResolver()(range.label) : null;
        if (recognitionOnly?.digestUnavailableReason) copy.createSpan({ text: recognitionOnly.digestUnavailableReason });
        this.renderMetadataGrid(parent, [
          ["Strand", range.strand],
          ["GC", seq ? `${gcContent(seq).toFixed(1)}%` : "not available"],
        ]);
      }
    }

    // A caret keeps the default summary where it was; its actions and one Inside row (the feature it
    // sits inside, or "Not in a feature") follow the lists in a block that sticks to the pane's bottom.
    let host = parent;
    if (range.kind === "cursor") {
      this.caretPlasmids.set(parent, plasmid);
      this.renderDefaultPropertiesInspector(parent, snapshot);
      host = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-caret" });
    }
    const actions = host.createDiv({ cls: "molbio-molecular-workbench-inspector-actions" });
    this.renderRangeActions(actions, snapshot, range, seq);
    if (host !== parent) {
      this.renderMetadataGrid(host, [["Inside", this.insideLabel(plasmid, range.startBp)]])
        .dataset.caretInside = "true";
    }
  }

  /** The actions for a range or a caret; a caret move rebuilds only this row. */
  private renderRangeActions(
    actions: HTMLElement,
    snapshot: WorkbenchSnapshot,
    range: WorkbenchSelectedRange,
    seq: ReturnType<typeof extractRange> = snapshot.plasmid ? extractRange(snapshot.plasmid, range.startBp, range.endBp, range.strand === "-" ? -1 : 1) : null,
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid) return;
    const hasSequence = Boolean(plasmid.sequence);
    const lengthBp = selectedRangeLength(range, plasmid.length, plasmid.topology);
    // The notice says what was copied and how many bases.
    const bases = workbenchCount(seq?.length ?? 0, "base", "bases");
    const copyBtn = this.renderToolbarButton(actions, "Copy", "copy", () => {
      this.copyText(seq, `Copied ${bases}`);
    }, {
      disabled: !hasSequence || !seq,
      disabledReason: !hasSequence || !seq ? "No sequence is stored for this plasmid." : undefined,
    });
    const copyRcBtn = this.renderToolbarButton(actions, "Copy RC", "flip-horizontal-2", () => {
      this.copyText(seq ? reverseComplement(seq) : null, `Copied reverse complement, ${bases}`);
    }, {
      disabled: !hasSequence || !seq,
      disabledReason: !hasSequence || !seq ? "No sequence is stored for this plasmid." : undefined,
    });
    this.renderInspectLocusAction(actions, snapshot, range);
    // Translate the selected range -> protein (modal with "Create protein note"),
    // reachable from a feature click since that yields a range selection. Mirrors
    // the standalone view's selection-translation modal.
    const translateBtn = this.renderToolbarButton(actions, "Translate", "hexagon", () => {
      if (seq) {
        openSelectionTranslationModal(
          this.app, snapshot.file ?? null, plasmid, seq, range.startBp, range.endBp, "forward",
        );
      }
    }, {
      disabled: !hasSequence || !seq || lengthBp < 3,
      disabledReason: !hasSequence || !seq
        ? "No sequence is stored for this plasmid."
        : lengthBp < 3
          ? "Select at least 3 bases to translate"
          : undefined,
    });
    const featureBtn = this.renderToolbarButton(actions, "+ Feature", "plus-square", () => {
      this.openInlineFeatureEditorForRange(snapshot, range);
    });
    // On a range selection, "+ Feature" is the contextual primary —
    // the forward/committing action — so it carries the filled accent like
    // the anchored call to action; Copy / Copy RC / Digest stay ghost. One filled
    // primary per panel.
    featureBtn.classList.add("molbio-molecular-workbench-button--primary");
    // The Sequence tab's selection bar has these four; CSS hides them here on that tab only.
    if (plasmid.sequence) for (const button of [copyBtn, copyRcBtn, translateBtn, featureBtn]) button.classList.add("is-seq-dup");
    this.renderToolbarButton(actions, "Digest", "scissors-line-dashed", () => {
      executeWorkbenchCommand(
        this.app,
        "simulate-digest",
        "Open a sequence-backed plasmid before digest simulation.",
        { file: snapshot.file, workbench: this },
      );
    }, {
      actionId: "simulate-digest",
      disabled: !hasSequence,
      disabledReason: !hasSequence ? "No sequence is stored for this plasmid." : undefined,
    });
    this.renderToolbarButton(actions, "Golden Gate", "shapes", () => {
      executeWorkbenchCommand(
        this.app,
        "golden-gate-assembly",
        "Open a sequence-backed plasmid before Golden Gate assembly.",
        { file: snapshot.file, workbench: this },
      );
    }, {
      actionId: "golden-gate-assembly",
      disabled: !hasSequence,
      disabledReason: !hasSequence ? "No sequence is stored for this plasmid." : undefined,
    });
    if (snapshot.file && snapshot.revision && plasmid.sequence) {
      this.renderToolbarButton(actions, "Run module", "terminal", () => {
        const plugin = getMolBioPlugin<{ settings?: { moduleConfigs?: import("../modules/local-modules").LocalModuleConfig[] } }>((this.app as any).plugins?.plugins);
        void import("./module-run-selection-modal").then(({ ModuleRunSelectionModal }) => {
          new ModuleRunSelectionModal(
            this.app, snapshot.file!.path, range.startBp, range.endBp,
            plugin?.settings?.moduleConfigs ?? [], snapshot.revision!,
          ).open();
        }).catch((error) => notify.error("Open module runner", error));
      }, { actionId: "run-module-selection" });
    }
  }

  /** The innermost feature the caret sits inside, plus how many more hold it; "none" keeps the row's height. */
  private insideLabel(plasmid: Plasmid, caretBp: number): string {
    const length = plasmid.length;
    // A caret sits between two bases and is inside a feature only when both bases are; a circle wraps at the origin.
    const base = (bp: number): number => plasmid.topology === "circular" ? (bp - 1 + length) % length + 1 : bp;
    const inside = plasmid.features.filter((feature) => !isWholeRecordSourceFeature(feature, length, plasmid.topology)
      && featureContainsPosition(feature, base(caretBp - 1), length) && featureContainsPosition(feature, base(caretBp), length));
    inside.sort((a, b) => featureSpanLength(a, length) - featureSpanLength(b, length));
    return inside.length ? `${inside[0].name || "feature"}${inside.length > 1 ? ` +${inside.length - 1}` : ""}` : "Not in a feature";
  }

  /**
   * Locus Lens stays out of the canonical sequence renderer and appears only
   * beside a concrete biological selection. Keeping this action in the
   * selection inspector makes the optional module removable without expanding
   * the shared renderer API or adding dormant work to every Sequence surface.
   */
  private renderInspectLocusAction(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    range: WorkbenchSelectedRange,
  ): void {
    const plasmid = snapshot.plasmid;
    if (!plasmid?.sequence || plasmid.topology !== "circular") return;
    const button = this.renderToolbarButton(
      parent,
      "Inspect locus",
      "scan-search",
      () => this.openLocusLens(snapshot, range, button),
      { actionId: "inspect-locus" },
    );
    const open = Boolean(this.locusLensHandle?.root.isConnected);
    button.classList.toggle("is-active", open);
    button.setAttribute("aria-expanded", String(open));
    if (open && this.locusLensHandle) {
      button.setAttribute("aria-controls", this.locusLensHandle.root.id);
    }
  }

  private openLocusLens(
    snapshot: WorkbenchSnapshot,
    requestedRange: WorkbenchSelectedRange,
    opener: HTMLElement,
  ): void {
    const currentSnapshot = this.snapshot ?? snapshot;
    const plasmid = currentSnapshot.plasmid;
    if (!plasmid?.sequence) {
      notify.sequenceRequired("Locus Lens");
      return;
    }
    if (plasmid.topology !== "circular") {
      notify.warn("Locus Lens is available for circular molecules only.");
      return;
    }

    if (this.locusLensHandle?.root.isConnected) {
      this.disposeLocusLens(true);
      return;
    }

    // Feature/selection inspectors can also be reached from secondary tabs.
    // Move to the persistent Sequence+Map workspace first; the normal panes
    // stay mounted and the Lens is appended as a third child only after this.
    if (!isSequenceMapWorkbenchTab(this.activeTab)) {
      this.activateWorkbenchTab("sequence", currentSnapshot);
    }
    const activePanel = this.tabPanelEls.get(this.activeTab);
    const concurrentCanvas = activePanel?.querySelector<HTMLElement>(
      '[data-workbench-concurrent-canvas="sequence-map"]',
    ) ?? this.contentEl.querySelector<HTMLElement>(
      '.molbio-molecular-workbench-tab-panel.is-active [data-workbench-concurrent-canvas="sequence-map"]',
    );
    if (!concurrentCanvas) {
      notify.warn("Open the Sequence or Map workspace before inspecting a locus.");
      return;
    }

    const restrictionSites = this.workbenchRestrictionSites(
      plasmid,
      this.effectiveWorkbenchRestrictionEnzymes(),
    );
    const handle = mountWorkbenchLocusLens({
      parent: concurrentCanvas,
      plasmid,
      initialRange: requestedRange,
      selection: this.selectedRangeForSelection(),
      opener,
      restrictionSites,
      onCommitRange: (range) => {
        this.applySelectedRange(range, { syncLinear: true });
      },
      onCopySequence: (sequence, orientation) => {
        this.copyText(
          sequence,
          orientation === "forward"
            ? "Copied visible locus."
            : "Copied visible reverse complement.",
        );
      },
      onRequestClose: () => this.disposeLocusLens(true),
      resolveFocusFallback: () =>
        this.contentEl.querySelector<HTMLElement>('[data-workbench-action="inspect-locus"]')
        ?? this.tabPanelEls.get("sequence")?.querySelector<HTMLElement>(
          '[data-workbench-concurrent-view="sequence"]',
        )
        ?? this.contentEl,
    });
    this.locusLensHandle = handle;
    this.syncLocusLensTriggers();
  }

  private disposeLocusLens(restoreFocus = false): void {
    const handle = this.locusLensHandle;
    this.locusLensHandle = null;
    handle?.destroy({ restoreFocus });
    this.syncLocusLensTriggers();
  }

  private syncLocusLensTriggers(): void {
    const open = Boolean(this.locusLensHandle?.root.isConnected);
    this.contentEl
      .querySelectorAll<HTMLButtonElement>('[data-workbench-action="inspect-locus"]')
      .forEach((button) => {
        button.classList.toggle("is-active", open);
        button.setAttribute("aria-expanded", String(open));
        if (open && this.locusLensHandle) {
          button.setAttribute("aria-controls", this.locusLensHandle.root.id);
        } else {
          button.removeAttribute("aria-controls");
        }
      });
  }

  private resolveSelectedRestrictionCut(plasmid: Plasmid, range: WorkbenchSelectedRange): ResolvedWorkbenchRestrictionCut | null {
    if (range.kind !== "restriction-site" || !plasmid.sequence) return null;
    const active = this.activeWorkbenchRestrictionEnzymes();
    const primaryEnzymes = active ? commonPlusActiveRestrictionEnzymes(active) : COMMON_ENZYMES;
    const primary = resolveWorkbenchRestrictionCutFromEnzymes(plasmid, range, primaryEnzymes);
    if (primary) return primary;

    const named = range.label
      ? this.workbenchRestrictionResolver()(range.label)
      : null;
    return named ? resolveWorkbenchRestrictionCutFromEnzymes(plasmid, range, [named]) : null;
  }

  /**
   * Keep the selected enzyme's physical cut model beside the bases that drove
   * the selection. The full Properties inspector remains available, but this
   * compact readout prevents an inactive rail tab from hiding strand nicks,
   * overhang polarity, or Type IIS offsets during sequence review.
   */
  private updateSequenceRestrictionReadout(snapshot: WorkbenchSnapshot | null = this.snapshot): void {
    const host = this.sequenceRestrictionReadoutHostEl;
    if (!host) return;
    host.empty();
    host.hidden = true;
    syncCutControlRow(host);

    const plasmid = snapshot?.plasmid ?? null;
    const range = this.activeRangeSelection();
    if (!plasmid || range?.kind !== "restriction-site") return;
    const cut = this.resolveSelectedRestrictionCut(plasmid, range);
    if (!cut) return;

    const { site, geometry, enzymeCutCount } = cut;
    host.hidden = false;
    // The zoom row already exists for every selection. Keep the rare cut
    // model in an on-demand overlay, so selecting a site never inserts a row
    // above the bases or reserves empty space in every sequence pane.
    const details = host.createEl("details", { cls: "molbio-molecular-workbench-sequence-restriction-details" });
    // One toolbar line that may end in an ellipsis: the tooltip and the description carry the whole cut model.
    const cutModel = formatWorkbenchRestrictionInspectorSummary(site, geometry);
    const summary = details.createEl("summary", {
      cls: "molbio-molecular-workbench-sequence-restriction-toggle",
      text: `${site.enzyme.name} cut details`,
      attr: { title: `${site.enzyme.name} cut details: ${cutModel}`, "aria-description": cutModel },
    });
    details.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !details.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      summary.focus({ preventScroll: true });
    });
    const panel = details.createDiv({ cls: "molbio-molecular-workbench-sequence-restriction-panel" });
    const readout = panel.createDiv({
      cls: "molbio-molecular-workbench-sequence-restriction-readout",
      attr: {
        role: "group",
        "aria-label": `${site.enzyme.name} restriction cut model: ${cutModel}`,
        "data-restrict-id": cut.id,
      },
    });
    readout.dataset.enzyme = site.enzyme.name;
    syncCutControlRow(host);
    readout.dataset.overhangKind = geometry.overhangKind;
    if (site.enzyme.typeIIs) readout.dataset.typeIIs = "true";

    const identity = readout.createDiv({ cls: "molbio-molecular-workbench-sequence-restriction-identity" });
    setIcon(identity.createSpan({
      cls: "molbio-molecular-workbench-sequence-restriction-icon",
      attr: { "aria-hidden": "true" },
    }), "scissors-line-dashed");
    const identityCopy = identity.createDiv({ cls: "molbio-molecular-workbench-sequence-restriction-identity-copy" });
    identityCopy.createSpan({
      cls: "molbio-molecular-workbench-sequence-restriction-name",
      text: site.enzyme.name,
    });
    identityCopy.createSpan({
      cls: "molbio-molecular-workbench-sequence-restriction-recognition",
      text: `${site.enzyme.recognition} · ${enzymeCutCount === 1 ? "unique cutter" : workbenchCount(enzymeCutCount, "site", "sites")}`,
    });

    const schematicHost = readout.createDiv({
      cls: "molbio-molecular-workbench-sequence-restriction-schematic-host",
    });
    renderRestrictionCutSchematic(schematicHost, {
      enzymeName: site.enzyme.name,
      recognition: site.enzyme.recognition,
      strand: site.strand,
      typeIIs: Boolean(site.enzyme.typeIIs),
    }, geometry, {
      classPrefix: "molbio-molecular-workbench-sequence-restriction-schematic",
      datasetFlag: "workbenchSequenceRestrictionSchematic",
      compact: true,
      decorative: true,
      plasmidLength: plasmid.length,
    });

    const metrics = readout.createDiv({ cls: "molbio-molecular-workbench-sequence-restriction-metrics" });
    const values: Array<[string, string]> = [
      ["Top", `after ${formatBp(geometry.topCutPosition)}`],
      ["Bottom", `after ${formatBp(geometry.bottomCutPosition)}`],
      ["End", formatWorkbenchRestrictionCutType(site, geometry)],
      ["Overhang", formatWorkbenchRestrictionOverhangSpan(geometry)],
    ];
    const typeIIsOffset = formatWorkbenchRestrictionTypeIIsOffset(
      site,
      geometry,
      plasmid.length,
      plasmid.topology,
    );
    if (typeIIsOffset) values.push(["Offset", typeIIsOffset]);
    for (const [label, value] of values) {
      const metric = metrics.createSpan({
        cls: "molbio-molecular-workbench-sequence-restriction-metric molbio-label-value-pair",
        attr: {
          "data-full-text": `${label}: ${value}`,
          "data-restriction-metric": label.toLowerCase(),
        },
      });
      metric.createSpan({ cls: "molbio-molecular-workbench-sequence-restriction-metric-label", text: label });
      metric.createSpan({ cls: "molbio-molecular-workbench-sequence-restriction-metric-value", text: value });
    }

    const clear = readout.createEl("button", {
      cls: "molbio-molecular-workbench-sequence-restriction-clear",
      attr: {
        type: "button",
        "aria-label": `Clear ${site.enzyme.name} cut selection`,
        "data-full-text": "Clear cut selection",
        "data-action-id": "clear-restriction-selection",
      },
    });
    setIcon(clear, "x");
    clear.addEventListener("click", () => this.clearWorkbenchSelection({ syncLinear: false }));
  }

  private renderSelectedRestrictionCutInspector(
    parent: HTMLElement,
    plasmid: Plasmid,
    cut: ResolvedWorkbenchRestrictionCut,
  ): void {
    const { site, geometry, enzymeCutCount } = cut;
    const section = parent.createDiv({ cls: "molbio-molecular-workbench-inspector-section molbio-molecular-workbench-restriction-inspector" });
    section.dataset.restrictId = cut.id;
    section.dataset.enzyme = site.enzyme.name;
    section.dataset.recognitionStart = String(geometry.recognitionStart);
    section.dataset.recognitionEnd = String(geometry.recognitionEnd);
    section.dataset.topCut = String(geometry.topCutPosition);
    section.dataset.bottomCut = String(geometry.bottomCutPosition);
    section.dataset.overhangKind = geometry.overhangKind;
    if (site.enzyme.typeIIs) section.dataset.typeIIs = "true";
    section.setAttribute("data-restrict-id", cut.id);
    const title = section.createDiv({ cls: "molbio-molecular-workbench-inspector-section-title" });
    setIcon(title.createSpan({ cls: "molbio-molecular-workbench-inspector-section-icon" }), "scissors-line-dashed");
    title.createEl("h4", { text: "Cut model" });

    const schematicHost = section.createDiv({ cls: "molbio-molecular-workbench-restriction-inspector-schematic-host" });
    renderRestrictionCutSchematic(schematicHost, {
      enzymeName: site.enzyme.name,
      recognition: site.enzyme.recognition,
      strand: site.strand,
      typeIIs: !!site.enzyme.typeIIs,
    }, geometry, {
      classPrefix: "molbio-molecular-workbench-restriction-inspector-schematic",
      datasetFlag: "workbenchRestrictionInspectorSchematic",
      compact: true,
      decorative: true,
      plasmidLength: plasmid.length,
    });

    const rows: Array<[string, string, string?]> = [
      ["Recognition", site.enzyme.recognition, "mono"],
      ["Site", `${formatBpRange(geometry.recognitionStart, geometry.recognitionEnd)} (${site.strand === -1 ? "-" : "+"})`, "mono"],
      ["Top nick", `after ${formatBp(geometry.topCutPosition)}`, "mono"],
      ["Bottom nick", `after ${formatBp(geometry.bottomCutPosition)}`, "mono"],
      ["End", formatWorkbenchRestrictionCutType(site, geometry)],
      ["Overhang", formatWorkbenchRestrictionOverhangSpan(geometry), "mono"],
      ["Class", formatWorkbenchRestrictionCutClass(site, geometry, plasmid.length, plasmid.topology)],
      ["Sites", enzymeCutCount === 1 ? "unique cutter" : `${workbenchCount(enzymeCutCount, "cut", "cuts")} for ${site.enzyme.name}`],
    ];
    const typeIIsOffset = formatWorkbenchRestrictionTypeIIsOffset(site, geometry, plasmid.length, plasmid.topology);
    if (typeIIsOffset) rows.splice(6, 0, ["Type IIS offset", typeIIsOffset, "mono strong"]);

    const grid = section.createDiv({ cls: "molbio-molecular-workbench-restriction-inspector-grid" });
    for (const [label, value, tone] of rows) {
      const row = grid.createDiv({
        cls: "molbio-molecular-workbench-restriction-inspector-row",
        attr: {
          "aria-description": `${label}: ${value}`,
          "data-full-text": `${label}: ${value}`,
        },
      });
      row.createSpan({ cls: "molbio-molecular-workbench-restriction-inspector-label", text: label });
      row.createSpan({
        cls: `molbio-molecular-workbench-restriction-inspector-value${tone?.includes("mono") ? " is-mono" : ""}${tone?.includes("strong") ? " is-strong" : ""}`,
        text: value,
      });
    }
  }

  private renderWorkbenchRestrictionOverlayToolbar(parent: HTMLElement, plasmid: Plasmid): HTMLElement {
    const sets = this.savedWorkbenchRestrictionSets();
    const toolbar = parent.createDiv({ cls: "molbio-molecular-workbench-map-toolbar" });
    // The row keeps the projection switch and one Display button; the enzyme set, its count, Clear,
    // Digest and Primers sit in the Display popover, which the Menu key's map menu still reaches (toolbar descendants).
    const displayPanel = this.renderMapDisplayPopover(toolbar);
    const enzymes = this.renderMapDisplaySection(displayPanel, "Restriction enzymes", "enzymes");
    const setRow = enzymes.createDiv({ cls: "molbio-molecular-workbench-map-display-row" });
    const group = setRow.createDiv({ cls: "molbio-molecular-workbench-map-overlay-control" });
    // The select already carries an equivalent aria-label, so the visible
    // "Restriction overlay" text would just repeat chrome in a toolbar that needs
    // to fit the segmented control, the select, the status, and two icon buttons
    // on one 32px row. Keep the label for screen readers only.
    group.createSpan({
      cls: "molbio-molecular-workbench-map-overlay-label molbio-sr-only",
      text: "Restriction overlay",
    });

    const select = group.createEl("select", {
      cls: "molbio-molecular-workbench-map-overlay-select",
      attr: {
        "aria-label": "Restriction enzyme overlay",
      },
    });
    this.populateWorkbenchRestrictionOverlaySelect(select, sets, plasmid);
    select.addEventListener("change", () => {
      this.applyWorkbenchRestrictionOverlaySelection(select.value, this.savedWorkbenchRestrictionSets());
    });

    setRow.createSpan({
      cls: "molbio-molecular-workbench-map-overlay-status",
      text: this.workbenchRestrictionOverlayStatus(sets, plasmid),
    });

    const actionRow = enzymes.createDiv({ cls: "molbio-molecular-workbench-map-display-row" });
    const clear = actionRow.createEl("button", {
      cls: "molbio-molecular-workbench-map-overlay-button is-clear",
      attr: {
        type: "button",
        "aria-label": "Clear restriction overlay",
      },
    });
    setIcon(clear, "x");
    // A word beside the icon where the toolbar has room; icon only in a narrow pane.
    clear.createSpan({ cls: "molbio-molecular-workbench-map-overlay-button-text", text: "Clear" });
    clear.disabled = !this.useTransientRestrictionSet;
    clear.addEventListener("click", () => this.clearWorkbenchRestrictionOverlay());

    const digest = actionRow.createEl("button", {
      cls: "molbio-molecular-workbench-map-overlay-button",
      attr: {
        type: "button",
        "aria-label": "Open restriction digest",
        "data-workbench-action": "simulate-digest",
      },
    });
    setIcon(digest, "scissors-line-dashed");
    digest.createSpan({ cls: "molbio-molecular-workbench-map-overlay-button-text", text: "Digest" });
    this.applyWorkbenchDigestButtonState(digest, plasmid);
    digest.addEventListener("click", () => {
      this.openDialogFromMapDisplay(displayPanel, () => {
        executeWorkbenchCommand(
          this.app,
          "simulate-digest",
          "Open a sequence-backed plasmid before digest simulation.",
          { file: this.snapshot?.file ?? this.currentFile, workbench: this },
        );
      });
    });

    // Library primers on both maps and the Sequence tab: the same saved
    // setting as View ▸ Primers. Last of the left-packed controls,
    // so its showing or hiding after the library
    // read moves no other control. DOM order follows the visual order (Tab).
    const primers = this.renderMapDisplaySection(displayPanel, "Show on map", "layers").createEl("button", {
      cls: "molbio-molecular-workbench-map-primers-button",
      text: "Primers",
      attr: { type: "button", "data-workbench-action": "map-primers-layer" },
    });
    primers.addEventListener("click", () => this.setMapPrimersVisible(this.mapPrimersVisible === false));
    this.syncMapPrimersLayerButton(primers, plasmid);
    return toolbar;
  }

  /**
   * The map's one Display button and its popover (a non-modal dialog). The popover is a child of the
   * map's row, so the row's controls keep one lookup root; it opens under the button, over the map, and moves
   * nothing. Escape closes it and gives focus back to the button; a click or focus outside closes it.
   */
  private renderMapDisplayPopover(toolbar: HTMLElement): HTMLElement {
    const serial = ++workbenchMapDisplayCounter;
    const button = toolbar.createEl("button", {
      cls: "molbio-molecular-workbench-map-display-button",
      attr: {
        type: "button",
        id: `molbio-map-display-button-${serial}`,
        "aria-haspopup": "dialog",
        "aria-expanded": "false",
        "aria-controls": `molbio-map-display-panel-${serial}`,
        "aria-label": "Display settings for the map",
      },
    });
    setIcon(button.createSpan({ cls: "molbio-molecular-workbench-map-display-icon", attr: { "aria-hidden": "true" } }), "layers");
    button.createSpan({ cls: "molbio-molecular-workbench-map-display-label", text: "Display" });
    setIcon(button.createSpan({ cls: "molbio-molecular-workbench-map-display-caret", attr: { "aria-hidden": "true" } }), "chevron-down");
    const panel = toolbar.createDiv({
      cls: "molbio-molecular-workbench-map-display-panel",
      attr: { id: `molbio-map-display-panel-${serial}`, role: "dialog", "aria-labelledby": button.id },
    });
    panel.hidden = true;
    button.addEventListener("click", () => this.setMapDisplayOpen(button, button.getAttribute("aria-expanded") !== "true"));
    return panel;
  }

  private renderMapDisplaySection(panel: HTMLElement, title: string, key: string): HTMLElement {
    const section = panel.createDiv({
      cls: "molbio-molecular-workbench-map-display-section",
      attr: { role: "group", "data-map-display-section": key },
    });
    const heading = section.createDiv({
      cls: "molbio-molecular-workbench-map-display-heading",
      text: title,
      attr: { id: `molbio-map-display-${key}-${++workbenchMapDisplayCounter}` },
    });
    section.setAttribute("aria-labelledby", heading.id);
    return section;
  }

  /**
   * A control inside an open Display popover that opens a dialog. The dialog takes focus back to its opener when
   * it closes (`captureAndRestoreFocus`), and the popover closes as focus moves into the dialog, which would leave
   * that opener hidden: close the popover first, with focus on the Display button, so the dialog's opener is the
   * Display button, whichever way the dialog closes. Opened from anywhere else (the map menu, the command palette)
   * the popover is shut and nothing changes.
   */
  private openDialogFromMapDisplay(panel: HTMLElement, open: () => void): void {
    const button = panel.parentElement?.querySelector<HTMLButtonElement>(":scope > .molbio-molecular-workbench-map-display-button") ?? null;
    if (button && !panel.hidden) this.setMapDisplayOpen(button, false, true);
    open();
  }

  private setMapDisplayOpen(button: HTMLButtonElement | null, open: boolean, restoreFocus = false): void {
    this.mapDisplayOpen = open;
    this.mapDisplayListenersOff?.();
    this.mapDisplayListenersOff = null;
    const panel = button?.parentElement?.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-map-display-panel") ?? null;
    if (!button || !panel) return;
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    button.classList.toggle("is-active", open);
    if (!open) {
      if (restoreFocus) button.focus({ preventScroll: true });
      return;
    }
    if (this.activeTab === "sequence" && this.sequenceMapCollapsed) {
      this.setSequenceMapCollapsed(false);
    }
    this.placeMapDisplayPanel(button, panel);
    const doc = button.ownerDocument;
    const win = doc.defaultView ?? window;
    // Obsidian can take Escape at document capture: listen on the window while open.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || panel.hidden || !panel.isConnected) return;
      if (!button.isConnected || button.closest("[hidden]") !== null) {
        this.setMapDisplayOpen(button, false, false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.setMapDisplayOpen(button, false, true);
    };
    // A click or focus anywhere else (Shift+Tab to the projection switch too) closes it, focus staying there.
    const onPointer = (event: Event): void => {
      const path = event.composedPath();
      if (path.includes(panel) || path.includes(button)) return;
      this.setMapDisplayOpen(button, false);
    };
    const onResize = (): void => {
      if (!panel.hidden && panel.isConnected) this.placeMapDisplayPanel(button, panel);
    };
    win.addEventListener("keydown", onKey, true);
    doc.addEventListener("pointerdown", onPointer, true);
    doc.addEventListener("focusin", onPointer, true);
    win.addEventListener("resize", onResize);
    this.mapDisplayListenersOff = () => {
      win.removeEventListener("keydown", onKey, true);
      doc.removeEventListener("pointerdown", onPointer, true);
      doc.removeEventListener("focusin", onPointer, true);
      win.removeEventListener("resize", onResize);
    };
  }

  /**
   * Under the Display button (above it when the map has more room there), inside the map pane: a popover taller
   * than the room scrolls its own contents, so the pane never gains a scrollbar and the drawing keeps its width.
   */
  private placeMapDisplayPanel(button: HTMLElement, panel: HTMLElement): void {
    const host = panel.offsetParent instanceof HTMLElement ? panel.offsetParent : panel.parentElement;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    const bounds = (button.closest<HTMLElement>('[data-workbench-concurrent-view="map"]') ?? host).getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left - hostRect.left, hostRect.width - panel.offsetWidth - 8));
    panel.style.removeProperty("max-height");
    const natural = panel.offsetHeight;
    const below = bounds.bottom - rect.bottom - 14;
    const above = rect.top - bounds.top - 14;
    const up = natural > below && above > below;
    const room = Math.max(96, up ? above : below);
    if (natural > room) panel.style.maxHeight = `${Math.floor(room)}px`;
    const height = Math.min(natural, room);
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(up ? rect.top - hostRect.top - 6 - height : rect.bottom - hostRect.top + 6)}px`;
  }

  private openHeaderExportMenu(trigger: HTMLButtonElement): void {
    const file = this.snapshot?.file;
    const plasmid = this.snapshot?.plasmid;
    if (!file || !plasmid || !trigger.isConnected) return;
    // The narrow header invokes the folded button through Workbench actions.
    const opener = trigger.getClientRects().length ? trigger :
      trigger.parentElement?.querySelector<HTMLButtonElement>(".molbio-molecular-workbench-header-menu-button") ?? trigger;
    const menu = new Menu();
    menu.setUseNativeMenu?.(false);
    const formats = [
      ["Map image", "export-map-png", "Saves a .png image in this vault."],
      ["GenBank", "export-genbank", "Saves a .gb file in this vault."],
      ["FASTA", "export-fasta", "Saves a .fasta file in this vault."],
      ["SnapGene", null, "Saves a .dna file in this vault."],
      ["Features as CSV", "export-feature-table-csv", "Saves a .csv feature table in this vault."],
    ] as const;
    let snapGeneReason: string | undefined;
    try {
      validateSnapGeneExport(plasmid);
    } catch (error) {
      snapGeneReason = !plasmid.sequence ? "Add a sequence first." : error instanceof Error ? error.message : String(error);
    }
    const doc = opener.ownerDocument;
    const rows: Array<{ target: HTMLElement; description: string; reason?: string }> = [];
    for (const [label, command, description] of formats) {
      const reason = label === "SnapGene" ? snapGeneReason
        : label === "FASTA" && !plasmid.sequence ? "Add a sequence to this plasmid before exporting FASTA." : undefined;
      const title = doc.createDocumentFragment();
      const target = doc.createElement("span");
      target.textContent = label;
      title.append(target);
      rows.push({ target, description, reason });
      if (reason) {
        target.className = "molbio-workbench-export-menu-disabled";
        target.textContent = `${label} `;
        target.createSpan({
          cls: "molbio-workbench-export-menu-reason",
          text: !plasmid.sequence ? "No sequence" : plasmid.multipart?.features.length ? "Joined features" : "Unavailable",
        });
      }
      menu.addItem(item => item.setTitle(title).onClick(() => {
        // Enter on a row Obsidian has arrowed to ends here (the host closes the menu): say why.
        if (reason) { notify.warn(reason); return; }
        if (!trigger.isConnected || this.currentFile !== file) return;
        if (!command) {
          void import("./export-genbank-modal").then(({ ExportGenBankModal }) => {
            if (!trigger.isConnected || this.currentFile !== file) return;
            new ExportGenBankModal({ app: this.app, file, plasmid, initialFormat: "dna" }).open();
          }).catch(error => notify.error("Export SnapGene", error));
          return;
        }
        // The shared commands capture the active Workbench's note and map projection synchronously.
        if (focusedView(this.app) !== this) this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
        executeWorkbenchCommand(
          this.app,
          command,
          "Open a plasmid note before exporting.",
          { file, workbench: this },
        );
      }));
    }
    let focusDetail: HTMLElement | undefined;
    let detailRow: HTMLElement | undefined;
    const clearFocusDetail = (row?: HTMLElement) => {
      if (row && detailRow !== row) return;
      focusDetail?.remove();
      focusDetail = detailRow = undefined;
    };
    // Obsidian's menu keeps focus on the opener and marks the arrowed row `selected`; a pointer shows the
    // app's tooltip, so the detail below the menu is for the keyboard only. The menu's own key handler stops an
    // arrow before it reaches the document, so the key is read on the window.
    const win = doc.defaultView;
    let byKey = false;
    // The browser repeats a stationary pointer's last move after the menu changes; only a new position counts.
    let at = "";
    const keyed = () => { byKey = true; };
    const pointed = (event: MouseEvent) => {
      const now = `${event.screenX},${event.screenY}`;
      if (now !== at) byKey = false;
      at = now;
    };
    const watchers: MutationObserver[] = [];
    win?.addEventListener("keydown", keyed, true);
    win?.addEventListener("mousemove", pointed, true);
    this.showHeaderMenu(menu, opener, trigger, () => {
      clearFocusDetail();
      win?.removeEventListener("keydown", keyed, true);
      win?.removeEventListener("mousemove", pointed, true);
      for (const watcher of watchers) watcher.disconnect();
    });
    for (const { target, description, reason } of rows) {
      const row = target.closest<HTMLElement>(".menu-item, [role='menuitem']");
      if (!row) continue;
      row.setAttribute("role", "menuitem");
      const detail = reason ? `${reason} ${description}` : description;
      row.setAttribute("aria-description", detail);
      setTooltip(row, detail, { placement: "left" });
      if (!reason) continue;
      // Keep unavailable formats in the host's arrow-key order.
      row.setAttribute("aria-disabled", "true");
      row.tabIndex = 0;
      const showDetail = () => {
        clearFocusDetail();
        detailRow = row;
        focusDetail = doc.body.createDiv({ cls: "molbio-workbench-export-focus-detail", text: reason, attr: { role: "status" } });
        const bounds = (row.closest(".menu, [role='menu']") ?? row).getBoundingClientRect();
        const viewport = doc.documentElement;
        focusDetail.style.top = `${bounds.bottom + 4}px`;
        const detailBounds = focusDetail.getBoundingClientRect();
        focusDetail.style.right = `${Math.max(8, viewport.clientWidth - Math.max(bounds.right, detailBounds.width + 8))}px`;
        if (detailBounds.bottom > viewport.clientHeight) {
          focusDetail.style.removeProperty("top");
          focusDetail.style.bottom = `${viewport.clientHeight - bounds.top + 4}px`;
        }
      };
      row.addEventListener("focus", showDetail);
      row.addEventListener("blur", () => clearFocusDetail(row));
      const Observer = win?.MutationObserver;
      if (Observer) {
        const watcher = new Observer(() => {
          if (!row.classList.contains("selected")) clearFocusDetail(row);
          else if (byKey) showDetail();
        });
        watcher.observe(row, { attributes: true, attributeFilter: ["class"] });
        watchers.push(watcher);
      }
      row.addEventListener("click", event => {
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      row.addEventListener("keydown", event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    }
  }

  /** Opens under its button. The actions at the header's right end share the button's right edge; a button beside the name shares its left. */
  private showHeaderMenu(menu: Menu, opener: HTMLButtonElement, trigger = opener, onHide?: () => void, edge: "left" | "right" = "right"): void {
    this.headerMenu?.hide();
    this.headerMenu = menu;
    trigger.setAttribute("aria-expanded", "true");
    if (trigger !== opener) opener.setAttribute("aria-expanded", "true");
    trackWorkbenchMenu(menu, opener, () => {
      onHide?.();
      if (this.headerMenu !== menu) return;
      this.headerMenu = null;
      trigger.setAttribute("aria-expanded", "false");
      if (trigger !== opener) opener.setAttribute("aria-expanded", "false");
    });
    const rect = opener.getBoundingClientRect();
    menu.showAtPosition(edge === "left"
      ? { x: rect.left, y: rect.bottom + 4 }
      : { x: rect.right, y: rect.bottom + 4, left: true }, opener.ownerDocument);
  }

  /**
   * A narrow pane cannot fit the header's action cluster beside the note name.
   * Below a container width CSS folds header buttons away and shows this one
   * menu button; the menu runs each folded button's own click, so the two
   * never drift.
   */
  private renderHeaderActionsMenu(headerActions: HTMLElement): void {
    const trigger = headerActions.createEl("button", {
      cls: "molbio-molecular-workbench-button molbio-molecular-workbench-header-menu-button",
      attr: {
        type: "button",
        "aria-label": "Workbench actions",
        "data-full-text": "Workbench actions",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
      },
    });
    trigger.dataset.workbenchAction = "header-actions-menu";
    setIcon(trigger.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), "ellipsis");
    // Same shape as the other header buttons: the header CSS hides the last
    // span (the label), never the icon.
    trigger.createSpan({ cls: "molbio-molecular-workbench-button-label", text: "Workbench actions" });
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = new Menu();
      // List the actions the container query folded away; one still on
      // screen is not repeated in the menu.
      for (const button of Array.from(headerActions.querySelectorAll<HTMLButtonElement>(":scope > button"))) {
        if (button === trigger || button.getClientRects().length > 0) continue;
        const title = button.getAttribute("aria-label") ?? button.textContent ?? "";
        menu.addItem((item) => {
          item.setTitle(title).setDisabled(button.disabled).onClick(() => button.click());
          if (button.dataset.workbenchIcon) item.setIcon(button.dataset.workbenchIcon);
          if (button.getAttribute("aria-pressed") === "true") item.setChecked(true);
        });
      }
      this.showHeaderMenu(menu, trigger);
    });
  }

  private renderNarrowMapControlsMenu(toolbar: HTMLElement, projection: "circular" | "linear"): void {
    const trigger = toolbar.createEl("button", {
      cls: "molbio-molecular-workbench-map-overflow-button",
      attr: { type: "button", "aria-label": "More map controls" },
    });
    setIcon(trigger, "ellipsis");
    trigger.addEventListener("click", () => {
      const activeProjection = toolbar.closest<HTMLElement>("[data-workbench-map-projection]")?.dataset.workbenchMapProjection;
      const effectiveProjection: "circular" | "linear" = activeProjection === "linear"
        ? "linear"
        : activeProjection === "circular"
          ? "circular"
          : projection;
      this.openMapControlsMenu(toolbar, effectiveProjection, trigger);
    });
  }

  /**
   * The map's own menu: the map toolbar's controls in one list. The "More map controls" button opens it under
   * itself; the menu key (or Shift+F10) with focus on the map and no feature selected opens it at `at`, the
   * map's centre, as the one map menu (a note refresh closes it, like the feature menu).
   */
  private openMapControlsMenu(
    toolbar: HTMLElement,
    projection: "circular" | "linear",
    opener: HTMLElement,
    at: { x: number; y: number } | null = null,
    titleBounds: MenuAvoidBounds | null = null,
  ): void {
    const menu = new Menu();
    const addButtonAction = (selector: string, label: string): void => {
      const button = toolbar.querySelector<HTMLButtonElement>(selector);
      menu.addItem((item) => item.setTitle(label).setDisabled(!button || button.disabled).onClick(() => button?.click()));
    };
    addButtonAction('[aria-label="Clear restriction overlay"]', "Clear restriction overlay");
    addButtonAction('[data-workbench-action="simulate-digest"]', "Open restriction digest");
    // Shown only while a library primer binds, like the toolbar button it clicks.
    const primers = toolbar.querySelector<HTMLButtonElement>('[data-workbench-action="map-primers-layer"]');
    // a narrow circular map keeps Primers in its row; More map controls lists only what the row folded.
    if (primers && !primers.hidden && (at !== null || primers.getClientRects().length === 0)) {
      menu.addItem((item) => item
        .setTitle("Primers")
        .setChecked(primers.getAttribute("aria-pressed") === "true")
        .onClick(() => primers.click()));
    }
    menu.addSeparator();
    if (projection === "circular") {
      addButtonAction('[data-circular-map-rotation-action="counterclockwise"]', "Rotate counterclockwise 15°");
      addButtonAction('[data-circular-map-rotation-action="clockwise"]', "Rotate clockwise 15°");
      addButtonAction('[data-circular-map-rotation-action="reset"]', "Reset orientation");
    } else {
      // the zoom pill stays in the row at every width; the menu holds what the row does not.
      const plasmid = this.snapshot?.plasmid;
      const atFit = this.linearMapZoom <= LINEAR_MAP_ZOOM_MIN;
      menu.addItem((item) => item.setTitle("Pan left").setDisabled(atFit).onClick(() => this.panLinearMapViewport(-1)));
      menu.addItem((item) => item.setTitle("Pan right").setDisabled(atFit).onClick(() => this.panLinearMapViewport(1)));
      menu.addItem((item) => item.setTitle("Center on selection")
        .setDisabled(atFit || !plasmid || this.selectedRangeForSelection() === null)
        .onClick(() => { if (plasmid) this.centerLinearMapOnSelection(plasmid); }));
    }
    // Tracked, so Escape closes this menu alone and gives focus back to its opener.
    trackWorkbenchMenu(menu, opener, at ? () => { if (this.mapFeatureMenu === menu) this.mapFeatureMenu = null; } : undefined);
    if (at) {
      this.hideMapFeatureMenu();
      this.mapFeatureMenu = menu;
      menu.showAtPosition(at, opener.ownerDocument);
      keepMenuAboveBar(menu, this.statusStripEl, at, titleBounds ? { bounds: titleBounds } : null);
      return;
    }
    const rect = opener.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, opener.ownerDocument);
  }

  private populateWorkbenchRestrictionOverlaySelect(
    select: HTMLSelectElement,
    sets: readonly { name: string; enzymes: readonly string[] }[],
    plasmid: Plasmid,
  ): void {
    select.disabled = !plasmid.sequence;
    select.replaceChildren();
    select.createEl("option", { text: "Common enzymes", value: WORKBENCH_RESTRICTION_COMMON_VALUE });
    const digestNames = this.workbenchDigestOptionNames();
    if (digestNames.length > 0) {
      select.createEl("option", {
        text: `${this.workbenchDigestOptionLabel()} (${digestNames.length})`,
        value: WORKBENCH_RESTRICTION_CURRENT_DIGEST_VALUE,
      });
    }
    for (const set of sets) {
      const canonicalCount = this.canonicalWorkbenchDigestEnzymeNames(set.enzymes).length;
      select.createEl("option", {
        text: `${set.name} (${canonicalCount})`,
        value: `${WORKBENCH_RESTRICTION_SAVED_PREFIX}${set.name}`,
      });
    }
    select.value = this.activeWorkbenchRestrictionOverlayValue(sets);
  }

  /**
   * Gate the restriction-overlay "Open restriction digest" toolbar button the
   * same way the sibling enzyme-set <select> is gated: a length-only plasmid
   * (no sequence) cannot run a digest, so disable the button with a reason
   * instead of letting it look enabled and fail via a toast.
   */
  private applyWorkbenchDigestButtonState(button: HTMLButtonElement, plasmid: Plasmid): void {
    const enabled = !!plasmid.sequence;
    button.disabled = !enabled;
    const label = enabled
      ? "Open restriction digest"
      : "Add a sequence to this plasmid first to run a restriction digest";
    button.setAttribute("aria-label", label);
    if (enabled) button.removeAttribute("title");
    else button.setAttribute("title", label);
  }

  private syncWorkbenchRestrictionOverlayControls(): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    const sets = this.savedWorkbenchRestrictionSets();
    this.contentEl.querySelectorAll<HTMLSelectElement>(".molbio-molecular-workbench-map-overlay-select").forEach((select) => {
      this.populateWorkbenchRestrictionOverlaySelect(select, sets, plasmid);
    });
    this.contentEl.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-map-overlay-status").forEach((status) => {
      status.setText(this.workbenchRestrictionOverlayStatus(sets, plasmid));
    });
    this.contentEl
      .querySelectorAll<HTMLButtonElement>('.molbio-molecular-workbench-map-overlay-button[aria-label="Clear restriction overlay"]')
      .forEach((button) => {
        button.disabled = !this.useTransientRestrictionSet;
      });
    this.contentEl
      .querySelectorAll<HTMLButtonElement>('.molbio-molecular-workbench-map-overlay-button[data-workbench-action="simulate-digest"]')
      .forEach((button) => this.applyWorkbenchDigestButtonState(button, plasmid));
  }

  private savedWorkbenchRestrictionSets(): Array<{ name: string; enzymes: string[] }> {
    return inspectSavedEnzymeSets(
      this.workbenchDigestPlugin()?.settings?.savedEnzymeSets,
      this.workbenchRestrictionResolver(),
    ).sets;
  }

  private workbenchDigestPlugin(): WorkbenchDigestPluginLike | undefined {
    return getMolBioPlugin<WorkbenchDigestPluginLike>((this.app as any).plugins?.plugins);
  }

  private showSourceFeature(): boolean {
    return this.workbenchDigestPlugin()?.settings?.showSourceFeature === true;
  }

  private workbenchSequenceFontSize(): number {
    const value = this.workbenchDigestPlugin()?.settings?.sequenceFontSize;
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(10, Math.min(20, value))
      : 12;
  }

  private customWorkbenchRestrictionDefinitions(): CustomRestrictionEnzymeDefinition[] {
    return sanitizeCustomRestrictionEnzymes(this.workbenchDigestPlugin()?.settings?.customRestrictionEnzymes);
  }

  private workbenchRestrictionResolver(): RestrictionEnzymeNameResolver {
    return restrictionEnzymeNameResolver(this.customWorkbenchRestrictionDefinitions());
  }

  private allWorkbenchRestrictionEnzymes(): Enzyme[] {
    return mergeRestrictionEnzymes(ALL_ENZYMES, this.customWorkbenchRestrictionDefinitions());
  }

  private canonicalWorkbenchDigestEnzymeNames(names: readonly string[]): string[] {
    return canonicalWorkbenchDigestEnzymeNames(names, this.workbenchRestrictionResolver());
  }

  private activeWorkbenchRestrictionOverlayValue(sets: readonly { name: string; enzymes: readonly string[] }[]): string {
    if (!this.useTransientRestrictionSet) return WORKBENCH_RESTRICTION_COMMON_VALUE;
    if (
      this.activeWorkbenchRestrictionSetName &&
      sets.some((set) => set.name.toLowerCase() === this.activeWorkbenchRestrictionSetName?.toLowerCase())
    ) {
      const activeSet = sets.find((set) => set.name.toLowerCase() === this.activeWorkbenchRestrictionSetName?.toLowerCase());
      return `${WORKBENCH_RESTRICTION_SAVED_PREFIX}${activeSet?.name ?? this.activeWorkbenchRestrictionSetName}`;
    }
    return WORKBENCH_RESTRICTION_CURRENT_DIGEST_VALUE;
  }

  private workbenchRestrictionOverlayStatus(
    sets: readonly { name: string; enzymes: readonly string[] }[],
    plasmid: Plasmid,
  ): string {
    if (!plasmid.sequence) return "Add sequence to show cut markers";
    // The status shows the actual number of cut sites the active overlay marks:
    // the dropdown owns the set name, the status owns the result.
    // activeWorkbenchRestrictionEnzymes() falls back to the common set.
    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const cutCount = this.workbenchRestrictionSites(plasmid, enzymes).length;
    // Short form ("N sites") so the status fits the consolidated single-row
    // toolbar without ellipsizing.
    return workbenchCount(cutCount, "site", "sites");
  }

  private applyWorkbenchRestrictionOverlaySelection(
    value: string,
    sets: readonly { name: string; enzymes: readonly string[] }[],
  ): void {
    // The reader chose a set: closing an open digest keeps this choice.
    this.digestPreviewRestore = null;
    if (value === WORKBENCH_RESTRICTION_COMMON_VALUE) {
      this.clearWorkbenchRestrictionOverlay();
      return;
    }
    if (value === WORKBENCH_RESTRICTION_CURRENT_DIGEST_VALUE) {
      const digestNames = this.workbenchDigestOptionNames();
      if (digestNames.length === 0) {
        this.clearWorkbenchRestrictionOverlay();
        return;
      }
      this.useTransientRestrictionSet = true;
      this.transientRestrictionEnzymeNames = [...digestNames];
      this.activeWorkbenchRestrictionSetName = null;
      this.restrictionCutListExpanded = false;
      this.remountCircularMapsForRestrictionOverlay();
      return;
    }
    if (value.startsWith(WORKBENCH_RESTRICTION_SAVED_PREFIX)) {
      const name = value.slice(WORKBENCH_RESTRICTION_SAVED_PREFIX.length);
      const set = sets.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
      if (!set) return;
      this.useTransientRestrictionSet = true;
      this.activeWorkbenchRestrictionSetName = set.name;
      this.transientRestrictionEnzymeNames = this.canonicalWorkbenchDigestEnzymeNames(set.enzymes);
      this.restrictionCutListExpanded = false;
      this.remountCircularMapsForRestrictionOverlay();
    }
  }

  private clearWorkbenchRestrictionOverlay(): void {
    if (!this.useTransientRestrictionSet && this.transientRestrictionEnzymeNames.length === 0 && !this.activeWorkbenchRestrictionSetName) return;
    this.useTransientRestrictionSet = false;
    this.transientRestrictionEnzymeNames = [];
    this.activeWorkbenchRestrictionSetName = null;
    this.restrictionCutListExpanded = false;
    this.remountCircularMapsForRestrictionOverlay();
  }

  private handleWorkbenchRestrictionSavedSetsChange(
    sets: readonly { name: string; enzymes: readonly string[] }[],
  ): void {
    if (this.activeWorkbenchRestrictionSetName) {
      const set = sets.find((entry) => entry.name.toLowerCase() === this.activeWorkbenchRestrictionSetName?.toLowerCase());
      if (!set) {
        this.clearWorkbenchRestrictionOverlay();
        return;
      }
      this.activeWorkbenchRestrictionSetName = set.name;
      this.transientRestrictionEnzymeNames = this.canonicalWorkbenchDigestEnzymeNames(set.enzymes);
      this.restrictionCutListExpanded = false;
    }
    this.remountCircularMapsForRestrictionOverlay();
  }

  private activeWorkbenchRestrictionEnzymes(): Enzyme[] | undefined {
    if (!this.useTransientRestrictionSet) return undefined;
    const names = new Set(this.transientRestrictionEnzymeNames.map((name) => name.toLowerCase()));
    return this.allWorkbenchRestrictionEnzymes().filter((enzyme) => names.has(enzyme.name.toLowerCase()));
  }

  /**
   * Every simultaneously visible scientific surface consumes this exact list.
   * `activeWorkbenchRestrictionEnzymes` retains the UI distinction between a
   * transient Digest set and the default, while this resolver makes "default"
   * unambiguously mean the curated Common set everywhere.
   */
  private effectiveWorkbenchRestrictionEnzymes(): Enzyme[] {
    return this.activeWorkbenchRestrictionEnzymes() ?? COMMON_ENZYMES;
  }

  private workbenchRestrictionSites(
    plasmid: Plasmid,
    enzymes: readonly Enzyme[] = this.effectiveWorkbenchRestrictionEnzymes(),
  ): RestrictionSite[] {
    if (!plasmid.sequence || enzymes.length === 0) return [];
    return getCachedRestrictionSites(
      plasmid.sequence,
      enzymes,
      plasmid.topology,
    );
  }

  /** Cuts in order, omitting recognition-only hits and hits that would cut beyond a linear end. */
  private workbenchRestrictionCuts(plasmid: Plasmid, enzymes: readonly Enzyme[]): WorkbenchRestrictionCut[] {
    return this.workbenchRestrictionSites(plasmid, enzymes)
      .flatMap((site): WorkbenchRestrictionCut[] => {
        const geometry = restrictionCutGeometry(site, plasmid.length, plasmid.topology);
        return geometry ? [{ site, geometry, id: restrictionCutId(site, geometry) }] : [];
      })
      .sort((a, b) =>
        a.geometry.topCutPosition - b.geometry.topCutPosition
        || a.site.enzyme.name.localeCompare(b.site.enzyme.name)
        || a.geometry.bottomCutPosition - b.geometry.bottomCutPosition
      );
  }

  /** Enzymes behind the digest option: the active digest set, else the last digest. */
  private workbenchDigestOptionNames(): string[] {
    return this.useTransientRestrictionSet && !this.activeWorkbenchRestrictionSetName
      && this.transientRestrictionEnzymeNames.length > 0
      ? this.transientRestrictionEnzymeNames
      : this.lastDigestEnzymeNames;
  }

  /**
   * Digest fragments are a digest's result. The linear map draws them only
   * while it shows the enzymes the last digest ran with, never for the
   * Common overlay or a saved set no digest has used.
   */
  private workbenchMapShowsDigest(): boolean {
    if (!this.useTransientRestrictionSet || this.lastDigestEnzymeNames.length === 0) return false;
    const shown = new Set(this.transientRestrictionEnzymeNames.map((name) => name.toLowerCase()));
    return shown.size === this.lastDigestEnzymeNames.length
      && this.lastDigestEnzymeNames.every((name) => shown.has(name.toLowerCase()));
  }

  private workbenchDigestOptionLabel(): string {
    return this.digestPreviewRestore ? "Digest preview" : "Last digest";
  }

  /**
   * An open digest previews its enzymes on the map and sequence. Its first
   * change remembers the reader's own set; closing the digest restores that
   * set and keeps the digest's enzymes as the "Last digest (N)" choice.
   */
  private previewDigestRestrictionSelectionOnWorkbench(names: readonly string[], savedEnzymeSetName: string | null): void {
    const showedDigest = this.workbenchMapShowsDigest();
    this.lastDigestEnzymeNames = this.canonicalWorkbenchDigestEnzymeNames(names);
    if (!this.digestPreviewRestore) {
      const container = this.contentEl.ownerDocument.querySelector(".molbio-digest-modal")?.closest<HTMLElement>(".modal-container");
      if (container) {
        this.digestPreviewRestore = {
          useTransient: this.useTransientRestrictionSet,
          names: [...this.transientRestrictionEnzymeNames],
          setName: this.activeWorkbenchRestrictionSetName,
        };
        this.watchDigestPreviewClose(container);
      }
    }
    this.mirrorDigestRestrictionSelectionOnWorkbench(names, savedEnzymeSetName);
    // The map may already show these enzymes (a saved set); its fragment row
    // still has to appear once they are a digest's.
    if (this.workbenchMapShowsDigest() !== showedDigest) this.remountCircularMapsForRestrictionOverlay();
  }

  private watchDigestPreviewClose(container: HTMLElement): void {
    this.digestPreviewObserver?.disconnect();
    // The dialog's own window builds the observer, so a popout works too.
    const Observer = container.ownerDocument.defaultView?.MutationObserver;
    if (!Observer) return;
    const observer = new Observer(() => {
      if (container.isConnected) return;
      this.endDigestPreviewWatch();
      this.restoreWorkbenchSetAfterDigestPreview();
    });
    observer.observe(container.parentElement ?? container.ownerDocument.body, { childList: true });
    this.digestPreviewObserver = observer;
    this.digestPreviewContainer = container;
  }

  private endDigestPreviewWatch(): void {
    this.digestPreviewObserver?.disconnect();
    this.digestPreviewObserver = null;
    this.digestPreviewContainer = null;
  }

  /**
   * True while the open Digest dialog's modal container spans this view's
   * window. The Sequence rows behind it then keep their drawn enzyme set; the
   * dialog's close draws the newest one. Only a dialog in this view's own
   * document counts: `aria-hidden` and `inert` mark the workspace for any
   * modal in any window, so they never mean this view is covered.
   */
  private sequenceCoveredByDigest(): boolean {
    const container = this.digestPreviewContainer;
    return container !== null
      && this.digestPreviewRestore !== null
      && container.isConnected
      && container.ownerDocument === this.contentEl.ownerDocument;
  }

  private restoreWorkbenchSetAfterDigestPreview(): void {
    const restore = this.digestPreviewRestore;
    this.digestPreviewRestore = null;
    if (!restore) {
      this.syncWorkbenchRestrictionOverlayControls();
      return;
    }
    const savedSet = restore.setName
      ? this.savedWorkbenchRestrictionSets().find((set) => set.name.toLowerCase() === restore.setName?.toLowerCase()) ?? null
      : null;
    if (restore.useTransient && !restore.setName && this.lastDigestEnzymeNames.length > 0) {
      // The reader was following the last digest: show the newest one.
      this.useTransientRestrictionSet = true;
      this.transientRestrictionEnzymeNames = [...this.lastDigestEnzymeNames];
      this.activeWorkbenchRestrictionSetName = null;
    } else if (savedSet) {
      this.useTransientRestrictionSet = true;
      this.transientRestrictionEnzymeNames = this.canonicalWorkbenchDigestEnzymeNames(savedSet.enzymes);
      this.activeWorkbenchRestrictionSetName = savedSet.name;
    } else {
      this.useTransientRestrictionSet = restore.useTransient && !restore.setName && restore.names.length > 0;
      this.transientRestrictionEnzymeNames = this.useTransientRestrictionSet ? restore.names : [];
      this.activeWorkbenchRestrictionSetName = null;
    }
    this.restrictionCutListExpanded = false;
    // The observer runs before paint. Hide preview cuts now, including while
    // the restriction scan is pending; reveal only a complete replacement. A
    // map in a hidden slot never followed the preview and the scan skips it:
    // it keeps its drawing, and a later show compares its set.
    for (const { handle, owner } of this.circularMapHandles) if (!owner.hidden) handle.hideRestrictionOverlay();
    this.commitSequenceRestrictionAfterDigest();
    this.remountCircularMapsForRestrictionOverlay(true);
  }

  /**
   * The dialog is gone, and this microtask runs before the next paint. Start
   * drawing the Sequence rows' set now, never a superseded preview, and hold
   * the reader's line while the row heights change. When the set is the one
   * the rows drew before the dialog opened, nothing is redrawn.
   */
  private commitSequenceRestrictionAfterDigest(): void {
    const handle = this.linearPaneHandle;
    if (!handle) return;
    const enzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const current = this.linearLayout?.options.restriction;
    if (Array.isArray(current) && enzymeSetFingerprint(resolveEnzymeSelection(current, [])) === enzymeSetFingerprint(enzymes)) return;
    // Cut lanes sit above each row's bases line, so a set with fewer enzymes
    // shortens every row above the line. Holding the row's top would move the
    // reader's bases line by about 100 px when 170 enzymes become 2;
    // hold the bases line instead. The reader's last scroll came before the
    // dialog opened, so it must not cancel the hold.
    const readingAnchor = this.captureSequenceReadingAnchor();
    if (readingAnchor) {
      this.pendingLinearViewportRestoreBp = null;
      this.linearViewportUserScrollIntent = false;
      this.holdSequenceReadingAnchor(readingAnchor);
    } else {
      this.noteLinearReflow();
      this.queueLinearViewportRestore();
    }
    // The worker's layout would land a frame after the rows are uncovered,
    // and that frame would show the cuts drawn before the dialog opened.
    handle.updateRestrictionEnzymes(enzymes, { beforeNextPaint: true });
  }

  private mirrorDigestRestrictionSelectionOnWorkbench(names: readonly string[], savedEnzymeSetName: string | null = null): void {
    const canonical = this.canonicalWorkbenchDigestEnzymeNames(names);
    if (canonical.length === 0) {
      this.clearWorkbenchRestrictionOverlay();
      return;
    }
    const savedSet = savedEnzymeSetName
      ? this.savedWorkbenchRestrictionSets().find((set) => set.name === savedEnzymeSetName) ?? null
      : null;
    const before = this.transientRestrictionEnzymeNames.join("\0");
    const after = canonical.join("\0");
    const beforeSavedSetName = this.activeWorkbenchRestrictionSetName;
    this.useTransientRestrictionSet = true;
    this.transientRestrictionEnzymeNames = canonical;
    this.activeWorkbenchRestrictionSetName = savedSet?.name ?? null;
    if (before === after && beforeSavedSetName === this.activeWorkbenchRestrictionSetName) return;
    this.restrictionCutListExpanded = false;
    this.remountCircularMapsForRestrictionOverlay();
  }

  private remountCircularMapsForRestrictionOverlay(afterDigest = false): void {
    if (!this.snapshot?.plasmid) return;
    const generation = ++this.restrictionRefreshGeneration;
    const plasmid = this.snapshot.plasmid;
    const effectiveRestrictionEnzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const activeRestrictionEnzymes = this.activeWorkbenchRestrictionEnzymes();
    const precompute = plasmid.sequence
      ? getCachedRestrictionSitesAsync(
        plasmid.sequence,
        effectiveRestrictionEnzymes,
        plasmid.topology,
      )
      : Promise.resolve([]);
    // Maps this scan has already handed their sites to.
    const updated = new Set<WorkbenchCircularMapHandle>();
    void precompute
      .catch((error) => {
        console.warn("[molbio] Workbench restriction overlay precompute failed:", error);
        return this.workbenchRestrictionSites(plasmid, effectiveRestrictionEnzymes);
      })
      // Behind an open Digest the maps redraw in a task of their own, so the
      // dialog's next key never waits behind a map layout. A timer, unlike a
      // frame, still runs while Obsidian is in the background, and the
      // generation guard below drops it once a newer set supersedes it.
      .then((sites) => new Promise<RestrictionSite[]>((resolve) => {
        if (this.sequenceCoveredByDigest()) window.setTimeout(() => resolve(sites), 0);
        else resolve(sites);
      }))
      .then((sites) => {
        if (
          generation !== this.restrictionRefreshGeneration
          || this.snapshot?.plasmid !== plasmid
        ) return;
        // An open Digest covers the Sequence rows: keep their DOM and heights
        // and let the dialog's close draw only the newest set. The maps keep
        // following the preview.
        const sequenceCovered = this.sequenceCoveredByDigest();
        if (!sequenceCovered) this.linearPaneHandle?.updateRestrictionEnzymes(effectiveRestrictionEnzymes);
        const circularEntries = [...this.circularMapHandles];
        // This is a low-frequency, explicit state change after an asynchronous
        // restriction scan, not a pointer-move paint loop. Commit it directly:
        // Electron suspends requestAnimationFrame while Obsidian is backgrounded,
        // which otherwise leaves the selector/status on the new enzyme set while
        // every map continues to show biologically stale cut sites until another
        // unrelated render occurs. The generation and plasmid guards above make
        // the direct commit safe against superseded scans.
        for (const entry of circularEntries) {
          if (!this.circularMapHandles.includes(entry) || entry.owner.hidden) continue;
          entry.handle.updateRestrictionOverlay(
            effectiveRestrictionEnzymes,
            activeRestrictionEnzymes,
            sites,
            { yieldToMainThread: afterDigest || (sequenceCovered && plasmid.length > 20_000) },
          );
          this.updateMapSlotSignatureForElement(entry.owner, plasmid);
          updated.add(entry.handle);
        }
        for (const surface of [...this.linearSchematicSurfaces.values()]) {
          if (!surface.host.isConnected) {
            this.disposeLinearSchematic(surface.host);
            continue;
          }
          if (surface.host.hidden) continue;
          this.renderWorkbenchLinearSchematicSurface(surface);
        }
        this.syncWorkbenchRestrictionOverlayControls();
        if (!sequenceCovered) this.ensureLinearVisibleRowsMaterializedSoon();
        if (afterDigest) {
          // Rail construction must not extend the close's map/control slice.
          window.setTimeout(() => {
            if (generation === this.restrictionRefreshGeneration && this.snapshot?.plasmid === plasmid) this.updateInspectorRails();
          }, 0);
        } else this.updateInspectorRails();
      })
      .catch((error) => {
        // A failed scan or redraw must not leave a map hidden after a Digest
        // close: draw the maps this scan did not reach without cut sites.
        console.warn("[molbio] Workbench restriction overlay refresh failed:", error);
        if (generation !== this.restrictionRefreshGeneration) return;
        for (const entry of [...this.circularMapHandles]) {
          if (updated.has(entry.handle)) continue;
          try {
            entry.handle.updateRestrictionOverlay([], [], []);
          } catch (retryError) {
            console.warn("[molbio] Workbench map redraw without cut sites failed:", retryError);
          }
        }
      });
  }

  /**
   * Library primers that bind `plasmid`, read from the library the Primers
   * window shows and saves to, and from the vault's own Primers note. A
   * second Primers note (Gibson writes one) never hides the first. The read
   * is async; the maps redraw when it lands, and when a Primers note changes.
   */
  private workbenchPrimerSites(plasmid: Plasmid): MapPrimerSite[] {
    // Hosts without link resolution (or a Primers note) simply draw no primers.
    const metadataCache = this.app.metadataCache as Partial<App["metadataCache"]> | undefined;
    const files = typeof metadataCache?.getFirstLinkpathDest === "function"
      ? [...new Set([findActivePrimerLibraryFile(this.app), findPrimerLibraryFile(this.app)])]
        .filter((file): file is TFile => !!file && typeof file.path === "string" && !!file.stat)
      : [];
    const key = files.map((file) => `${file.path}:${file.stat.mtime}`).join("|");
    const shared = mapPrimerLibraryByApp.get(this.app);
    if (this.mapPrimerLibrary?.key !== key && shared?.key === key) this.mapPrimerLibrary = shared;
    const library = this.mapPrimerLibrary;
    if (library?.key !== key && this.mapPrimerLibraryLoading !== key) {
      this.mapPrimerLibraryLoading = key;
      const generation = this.mapPrimerLibraryGeneration;
      void Promise.all(files.map((file) => this.app.vault.cachedRead(file)
        .then((markdown) => parsePrimerLibrary(markdown).primers, () => [] as LibraryPrimer[])))
        .then((lists) => lists.flat())
        .then((primers) => {
          if (generation !== this.mapPrimerLibraryGeneration || this.mapPrimerLibraryLoading !== key) return;
          this.mapPrimerLibraryLoading = null;
          this.mapPrimerLibrary = { key, primers };
          mapPrimerLibraryByApp.set(this.app, this.mapPrimerLibrary);
          this.refreshWorkbenchMapPrimers();
        });
    }
    if (!library) return [];
    const cached = this.mapPrimerSiteCache;
    if (cached?.plasmid === plasmid && cached.libraryKey === library.key) return cached.sites;
    const sites = scanRecordPrimerSites(plasmid.sequence, plasmid.topology, library.primers);
    this.mapPrimerSiteCache = { plasmid, libraryKey: library.key, sites };
    return sites;
  }

  /**
   * The primer sites the maps and the Sequence tab draw: no library primers
   * while the Primers layer is off, then any Primer Design candidate on this
   * note, last so saved primers keep their lanes.
   */
  private workbenchMapPrimerSites(plasmid: Plasmid): readonly MapPrimerSite[] {
    const sites = this.workbenchPrimerSites(plasmid);
    const saved = this.mapPrimersVisible === false || sites.length === 0 ? NO_MAP_PRIMERS : sites;
    const candidates = this.primerCandidatePreview;
    if (!candidates) return saved;
    const cached = this.mapPrimerPreviewCache;
    if (cached?.saved !== saved || cached.candidates !== candidates) {
      this.mapPrimerPreviewCache = { saved, candidates, sites: [...saved, ...candidates] };
    }
    return this.mapPrimerPreviewCache!.sites;
  }

  /**
   * Primer Design's candidate on this note (it calls this while it shows a
   * pair), drawn with the saved primers on the maps and the Sequence tab
   * until it calls again; empty clears it.
   */
  public previewPrimerCandidate(sites: readonly MapPrimerSite[]): void {
    this.primerCandidatePreview = sites.length ? sites : null;
    this.refreshWorkbenchMapPrimers();
  }

  private refreshWorkbenchMapPrimers(): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    const sites = this.workbenchMapPrimerSites(plasmid);
    this.linearPaneHandle?.updatePrimerSites?.(sites);
    for (const entry of [...this.circularMapHandles]) {
      if (entry.owner.hidden) continue;
      entry.handle.updatePrimerSites?.(sites);
      this.updateMapSlotSignatureForElement(entry.owner, plasmid);
    }
    for (const surface of [...this.linearSchematicSurfaces.values()]) {
      if (!surface.host.isConnected) {
        this.disposeLinearSchematic(surface.host);
        continue;
      }
      if (surface.host.hidden) continue;
      this.renderWorkbenchLinearSchematicSurface(surface);
    }
    this.syncMapPrimerToggle();
  }

  /** View ▸ Primers: library primers on the circular and linear maps. */
  private renderMapPrimerToggle(parent: HTMLElement, plasmid: Plasmid): void {
    const row = parent.createEl("label", { cls: "molbio-molecular-workbench-linear-control molbio-map-primer-toggle" });
    const input = row.createEl("input", {
      cls: "molbio-map-primer-toggle-input",
      attr: { type: "checkbox", "data-workbench-action": "toggle-map-primers" },
    });
    row.createSpan({ text: "Primers" });
    this.mapPrimerToggle = input;
    input.addEventListener("change", () => {
      this.setMapPrimersVisible(input.checked);
    });
    this.workbenchPrimerSites(plasmid);
    this.syncMapPrimerToggle();
  }

  /** View ▸ Primers is one saved setting; every open Workbench tab follows it. */
  private setMapPrimersVisible(visible: boolean): void {
    if (this.stateStore) this.stateStore.save({ ...this.stateStore.load(), mapPrimers: visible });
    const views = new Set<MolecularWorkbenchView>([this]);
    for (const leaf of this.app.workspace.getLeavesOfType?.(VIEW_TYPE_MOLECULAR_WORKBENCH) ?? []) {
      if (leaf.view instanceof MolecularWorkbenchView) views.add(leaf.view);
    }
    for (const view of views) {
      view.mapPrimersVisible = visible ? null : false;
      view.refreshWorkbenchMapPrimers();
    }
  }

  private syncMapPrimerToggle(): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    // The map toolbar's button follows the library read as well as the checkbox.
    this.contentEl
      .querySelectorAll<HTMLButtonElement>('button[data-workbench-action="map-primers-layer"]')
      .forEach((button) => this.syncMapPrimersLayerButton(button, plasmid));
    // The View popover builds its controls before it is attached, so this
    // runs on a detached input too.
    const input = this.mapPrimerToggle;
    if (!input) return;
    const count = this.workbenchPrimerSites(plasmid).length;
    input.disabled = count === 0;
    input.checked = count > 0 && this.mapPrimersVisible !== false;
    const description = this.mapPrimersDescription(count);
    input.setAttribute("aria-description", description);
    input.parentElement?.setAttribute("data-full-text", description);
  }

  /** The map toolbar's Primers button: shown only when a library primer binds. */
  private syncMapPrimersLayerButton(button: HTMLButtonElement, plasmid: Plasmid): void {
    const count = this.workbenchPrimerSites(plasmid).length;
    button.hidden = count === 0;
    button.setAttribute("aria-pressed", String(this.mapPrimersVisible !== false));
    button.setAttribute("aria-description", this.mapPrimersDescription(count));
  }

  private mapPrimersDescription(count: number): string {
    return count === 0
      ? "No library primers bind this sequence."
      : `Show ${count} library primer ${count === 1 ? "site" : "sites"} on the maps and the Sequence tab.`;
  }

  private renderCircularPreview(
    parent: HTMLElement,
    plasmid: Plasmid,
    mode: "full" | "sync" = "full",
    opts: { syncLinear?: boolean } = {},
  ): void {
    this.mapPlasmidByHost.set(parent, plasmid);
    if (plasmid.topology !== "circular") {
      this.renderLinearMapPreview(parent, plasmid);
      return;
    }
    const syncLinear = opts.syncLinear ?? mode === "sync";
    const ownsViewport = mode === "full";
    const activeRestrictionEnzymes = this.activeWorkbenchRestrictionEnzymes();
    const fullMapRestrictionEnzymes = this.effectiveWorkbenchRestrictionEnzymes();
    const precomputedRestrictionSites = this.workbenchRestrictionSites(
      plasmid,
      fullMapRestrictionEnzymes,
    );
    if (mode === "sync") {
      const header = parent.createDiv({ cls: "molbio-molecular-workbench-sync-map-header" });
      header.createEl("h3", { text: "Circular map" });
      this.renderToolbarButton(header, "Open circular map", "maximize-2", () => {
        if (!this.snapshot) return;
        this.setMapProjection("circular", this.snapshot);
      }, { actionId: "open-circular-map" });
      this.renderToolbarButton(header, "Open linear map", "git-commit-horizontal", () => {
        if (!this.snapshot) return;
        this.setMapProjection("linear", this.snapshot);
      }, { actionId: "open-linear-map" });
    }
    const handle = renderWorkbenchCircularMap(parent, {
      plasmid,
      showSourceFeature: this.showSourceFeature(),
      mode,
      selectedFeatureId: this.selectedFeatureIdForSelection(),
      selectedRange: this.activeRangeSelection(),
      restrictionEnzymes: fullMapRestrictionEnzymes,
      highlightRestrictionEnzymes: activeRestrictionEnzymes,
      precomputedRestrictionSites,
      primerSites: this.workbenchMapPrimerSites(plasmid),
      rotationDeg: ownsViewport ? this.circularRotationDeg : 0,
      // Keep the synced overview thumbnail at a fixed Fit view; only the full Map
      // reads or persists `this.circularViewport` so zooming the full Map never
      // crops the thumbnail across renders or reloads.
      viewport: ownsViewport ? this.circularViewport : { scale: 1, panX: 0, panY: 0 },
      onViewportChange: ownsViewport
        ? (viewport) => {
          this.circularViewport = { ...viewport };
          this.syncCircularMapZoomPills();
          this.scheduleWorkbenchStatePersist(320);
        }
        : undefined,
      onInspectMultipart: id => this.openMultipartInspector(plasmid, id),
      onSelectFeature: (featureId) => {
        this.applySelectedFeature(featureId, { source: "map-circular", syncLinear });
      },
      onSelectRange: (range) => {
        this.applySelectedRange(range, { syncLinear });
      },
      onRangePreview: (range) => this.previewMapDragRange(range),
      onClearSelection: () => {
        this.clearWorkbenchSelection({ syncLinear });
      },
      onLayoutDrawn: (layout) => this.noteCircularLayoutDrawn(layout, mode),
    });
    this.circularMapHandles.push({ mode, handle, owner: parent });
    this.updateFeatureVisibilityAffordances(parent);
  }

  private reconcileSelectionForSnapshot(snapshot: WorkbenchSnapshot, plasmid: Plasmid): void {
    const filePath = snapshot.file?.path ?? null;
    // A restored or re-read selection is the one the linear map already showed (or will): it does not move the map.
    const shown = this.selection === this.linearMapRevealedSelection;
    let changed = false;
    if (!filePath) {
      if (this.selection || this.pendingPersistedFeatureId) changed = true;
      this.selection = null;
      this.pendingPersistedFeatureId = null;
    } else if (this.pendingPersistedFeatureId) {
      const selected = findSelectedFeature(plasmid, this.pendingPersistedFeatureId);
      this.selection = selected
        ? createWorkbenchFeatureSelection({
          filePath,
          source: "external",
          featureId: selected.id,
          yamlIndex: selected.index,
          feature: selected.feature,
        })
        : null;
      this.pendingPersistedFeatureId = null;
      changed = true;
    } else if (this.selection?.filePath !== filePath) {
      this.selection = null;
      changed = true;
    }

    if (this.selection?.kind === "feature") {
      const resolved = resolveWorkbenchFeatureSelection(plasmid.features, this.selection, (feature, index) =>
        workbenchFeatureId(feature, index, plasmid.features));
      if (!resolved) {
        this.selection = null;
        changed = true;
      } else if (
        resolved.index !== this.selection.yamlIndex
        || resolved.featureId !== this.selection.featureId
        || resolved.feature !== this.selection.feature
      ) {
        this.selection = createWorkbenchFeatureSelection({
          filePath: filePath ?? this.selection.filePath,
          source: this.selection.source,
          featureId: resolved.featureId,
          yamlIndex: resolved.index,
          feature: resolved.feature,
        });
        changed = true;
      }
    }

    if (this.selection?.kind === "range") {
      const reconciled = reconcileWorkbenchRangeForPlasmid(this.selection.range, plasmid);
      if (!reconciled) {
        this.selection = null;
        changed = true;
      } else if (
        reconciled.startBp !== this.selection.range.startBp
        || reconciled.endBp !== this.selection.range.endBp
      ) {
        this.selection = createWorkbenchRangeSelection({
          filePath: filePath ?? this.selection.filePath,
          source: this.selection.source,
          range: reconciled,
        });
        changed = true;
      }
    }

    this.resetInlineFeatureEditorForSelection(this.selection, filePath);
    if (shown) this.linearMapRevealedSelection = this.selection;
    if (changed) {
      this.persistWorkbenchState();
    }
  }

  private selectedFeatureIdForSelection(): string | null {
    return workbenchSelectionFeatureId(this.selection);
  }

  private selectedRangeForSelection(): WorkbenchSelectedRange | null {
    return workbenchSelectionRange(this.selection);
  }

  private activeRangeSelection(): WorkbenchSelectedRange | null {
    return this.selection?.kind === "range" ? { ...this.selection.range } : null;
  }

  /** The range a map drag covers right now, shown in the status strip until release. */
  private mapDragPreview: { startBp: number; endBp: number } | null = null;
  private mapDragPreviewFrame: number | null = null;

  /**
   * A map drag reports its range as it changes and `null` when it ends. Once a
   * frame the status strip, the GC in Properties, the sequence rows and their
   * overview bar show the dragged range, as the map does; when the drag ends
   * they go back to the selection (release commits the new selection).
   */
  private syncRulerSelectionBars(
    ruler: HTMLElement,
    segments: readonly { left: number; width: number }[],
  ): void {
    const existing = ruler.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-ruler-selection");
    if (segments.length === 0) {
      existing?.remove();
      return;
    }
    const layer = existing ?? ruler.createDiv({ cls: "molbio-molecular-workbench-ruler-selection" });
    while (layer.children.length > segments.length) {
      layer.lastElementChild?.remove();
    }
    for (let i = 0; i < segments.length; i++) {
      let bar = layer.children.item(i) as HTMLElement | null;
      if (!bar) {
        bar = layer.createSpan({ cls: "molbio-molecular-workbench-ruler-selection-bar" });
      }
      const left = `${segments[i].left}%`;
      const width = `${segments[i].width}%`;
      if (bar.style.left !== left) bar.style.left = left;
      if (bar.style.width !== width) bar.style.width = width;
    }
  }

  private previewMapDragRange(range: { startBp: number; endBp: number } | null): void {
    this.mapDragPreview = range ? { ...range } : null;
    if (this.mapDragPreviewFrame !== null) return;
    const win = this.contentEl.ownerDocument.defaultView ?? window;
    this.mapDragPreviewFrame = win.requestAnimationFrame(() => {
      this.mapDragPreviewFrame = null;
      const plasmid = this.snapshot?.plasmid;
      if (!this.snapshot || !plasmid) return;
      this.updateStatusStrip(this.snapshot, undefined, { selectionUpdate: true, dragPreview: this.mapDragPreview !== null });
      this.patchRailRangeGc();
      const preview = this.mapDragPreview;
      if (!preview) {
        this.updateLinearSelectionAffordances();
        return;
      }
      const range: WorkbenchSelectedRange = { ...preview, strand: "both", source: "map-circular", kind: "range" };
      this.selectRangeInLinearWithoutRangeRewrite(range, plasmid);
      const pane = this.linearSequenceHostEl?.closest<HTMLElement>(".molbio-molecular-workbench-linear-pane");
      const segments = linearRangeSegments(range, plasmid.length, plasmid.topology);
      for (const ruler of Array.from(pane?.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-linear-ruler") ?? [])) {
        ruler.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-ruler-feature.is-selected").forEach((bar) => bar.classList.remove("is-selected"));
        this.syncRulerSelectionBars(ruler, segments);
      }
    });
  }

  /**
   * A range in Properties shows its GC. During a map drag it follows the dragged
   * range, as the status strip does, and goes back to the selection's when the
   * drag ends; release redraws Properties.
   */
  private patchRailRangeGc(): void {
    const plasmid = this.snapshot?.plasmid;
    const range = this.mapDragPreview ?? this.activeRangeSelection();
    if (!plasmid || !range || !this.rightRailOpen) return;
    const summaries = Array.from(
      this.contentEl.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-inspector-range-icon"),
    );
    if (summaries.length === 0) return;
    let gc: string | null = null;
    for (const summary of summaries) {
      const panel = summary.closest<HTMLElement>(".molbio-molecular-workbench-rail-panel");
      if (!panel || panel.hidden) continue;
      const row = Array.from(panel.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-meta-row"))
        .find((candidate) => candidate.querySelector(".molbio-molecular-workbench-meta-label")?.textContent === "GC");
      const value = row?.querySelector<HTMLElement>(".molbio-molecular-workbench-meta-value");
      if (!row || !value) continue;
      if (gc === null) {
        const cached = this.lastSelectionGcCache;
        if (
          cached
          && cached.plasmid === plasmid
          && cached.startBp === range.startBp
          && cached.endBp === range.endBp
        ) {
          gc = cached.gcPercent != null ? `${cached.gcPercent.toFixed(1)}%` : "not available";
        } else {
          const seq = extractRange(plasmid, range.startBp, range.endBp, 1);
          gc = seq ? `${gcContent(seq).toFixed(1)}%` : "not available";
        }
      }
      if (value.textContent !== gc) value.setText(gc);
      const nextLabel = `GC: ${gc}`;
      if (row.getAttribute("aria-label") !== nextLabel) row.setAttribute("aria-label", nextLabel);
    }
  }

  private resolveSelectedFeature(plasmid: Plasmid | null | undefined): { feature: Feature; index: number; id: string } | null {
    if (!plasmid) return null;
    const resolved = resolveWorkbenchFeatureSelection(plasmid.features, this.selection, (feature, index) =>
      workbenchFeatureId(feature, index, plasmid.features));
    return resolved ? { feature: resolved.feature, index: resolved.index, id: resolved.featureId } : null;
  }

  /** Reveal the selected feature in the dedicated Properties inspector.
   * Feature-table clicks keep users in the inventory for comparison; the
   * explicit contextual action performs the pane switch and opens a collapsed
   * rail, matching the selected-row -> inspector handoff. */
  private openFeatureInspector(featureId: string, snapshot: WorkbenchSnapshot): void {
    const plasmid = this.snapshot?.plasmid ?? snapshot.plasmid;
    if (!plasmid || !findSelectedFeature(plasmid, featureId)) return;
    if (this.selectedFeatureIdForSelection() !== featureId) {
      this.applySelectedFeature(featureId, { source: "feature-table", syncLinear: true });
    }
    this.showPropertiesRail(this.snapshot ?? snapshot);
  }

  private showPropertiesRail(
    snapshot: WorkbenchSnapshot,
    options: { forceMount?: boolean; scrollToTop?: boolean } = {},
  ): void {
    if (options.scrollToTop) this.rightRailScrollTopByTab.set("properties", 0);
    this.rightRailActiveTab = "properties";
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        const shell = this.rightRailShells.get(rail);
        if (!shell) return;
        if (shell.getActiveTab() !== "properties") {
          this.rememberRightRailScrollPosition(shell, shell.getActiveTab());
          shell.controller.setActive("properties");
        }
        this.applyWorkbenchRightRailLayout(rail);
      });

    if (!this.rightRailOpen) {
      this.setRightRailOpen(true, this.snapshot ?? snapshot);
      if (options.forceMount) {
        this.contentEl
          .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
          .forEach((rail) => this.mountRailPanel(
            rail,
            "properties",
            this.snapshot ?? snapshot,
            { force: true },
          ));
      }
    } else {
      this.contentEl
        .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
        .forEach((rail) => this.mountRailPanel(
          rail,
          "properties",
          this.snapshot ?? snapshot,
          { force: options.forceMount },
        ));
      this.persistWorkbenchState();
    }
  }

  /** Select and reveal a vault-search hit after its file opens in this Workbench. */
  public revealSequenceRange(filePath: string, startBp: number, endBp: number, avoidRect?: DOMRect): boolean {
    if (this.currentFile?.path !== filePath || !this.snapshot?.plasmid) return false;
    this.applySelectedRange({
      startBp, endBp, strand: "both", source: "external", kind: startBp === endBp ? "cursor" : "range",
    }, { syncLinear: true });
    if (avoidRect && this.linearLayout && this.linearSequenceHostEl) {
      const plasmid = this.snapshot.plasmid;
      const layout = this.linearLayout;
      const wraps = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
      const offset = absoluteToRangeOffsetPosition(startBp, layout.rangeStart, plasmid.length, wraps);
      const rowIdx = offset === null ? -1 : layout.rows.findIndex((row) => offset >= row.rangeOffset && offset < row.rangeOffset + row.bases.length);
      const host = this.linearSequenceHostEl;
      requestAnimationFrame(() => {
        const scrollOwner = host.matches(".molbio-seq-container")
          ? host : host.querySelector<HTMLElement>(".molbio-seq-container");
        const row = scrollOwner?.querySelector<HTMLElement>(`[data-row-idx="${rowIdx}"] .molbio-seq-row`);
        if (!scrollOwner || !row) return;
        const pane = scrollOwner.getBoundingClientRect();
        const overlapsX = avoidRect.left < pane.right && avoidRect.right > pane.left;
        if (!overlapsX) return;
        const topRoom = Math.max(0, Math.min(pane.bottom, avoidRect.top) - pane.top);
        const bottomRoom = Math.max(0, pane.bottom - Math.max(pane.top, avoidRect.bottom));
        if (Math.max(topRoom, bottomRoom) < row.getBoundingClientRect().height + 8) return;
        const targetY = topRoom >= bottomRoom
          ? pane.top + topRoom / 2
          : pane.bottom - bottomRoom / 2;
        const rect = row.getBoundingClientRect();
        scrollOwner.scrollTop += rect.top + rect.height / 2 - targetY;
      });
    }
    return true;
  }

  /** Select and reveal a vault-search hit after its file opens in this Workbench. */
  public selectFeatureFromExternal(filePath: string, featureIndex: number): boolean {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid || this.currentFile?.path !== filePath) return false;
    const feature = plasmid.features[featureIndex];
    if (!feature) return false;
    this.applySelectedFeature(workbenchFeatureId(feature, featureIndex, plasmid.features), { source: "external", syncLinear: true });
    return true;
  }

  private applySelectedFeature(
    featureId: string | null,
    opts: {
      source: WorkbenchSelectionSource;
      syncLinear: boolean;
      skipLinearRenderer?: boolean;
      broadcastHandoff?: boolean;
    },
  ): void {
    const filePath = this.currentFile?.path ?? this.snapshot?.file?.path ?? null;
    if (!this.snapshot?.plasmid || !featureId || !filePath) {
      this.clearWorkbenchSelection({ syncLinear: opts.syncLinear });
      return;
    }
    const selected = findSelectedFeature(this.snapshot.plasmid, featureId);
    if (!selected) {
      this.clearWorkbenchSelection({ syncLinear: opts.syncLinear });
      return;
    }
    const nextSelection = createWorkbenchFeatureSelection({
      filePath,
      source: opts.source,
      featureId: selected.id,
      yamlIndex: selected.index,
      feature: selected.feature,
    });
    this.resetInlineFeatureEditorForSelection(nextSelection, filePath);
    this.sequenceSelectionGeneration++;
    this.endSequenceTypingRun();
    this.selection = nextSelection;
    const mapClick = opts.source === "map-linear" || opts.source === "map-circular";
    this.pendingPersistedFeatureId = null;
    if (mapClick) {
      this.linearViewportUserScrollIntent = false;
    }
    if (mapClick) {
      this.updateCircularSelectionAffordances();
      this.scheduleWorkbenchStatePersist();
    } else {
      this.mapSelectionPaintGeneration++;
      this.persistWorkbenchState();
    }
    if (opts.syncLinear && !mapClick) {
      this.requestLinearReveal({ kind: "feature", featureId: selected.id });
    }
    const finish = () => {
      if (mapClick) this.persistWorkbenchState();
      if (mapClick && opts.syncLinear) this.requestLinearReveal({ kind: "feature", featureId: selected.id });
      this.updateSelectionSurfaces({ skipLinearRenderer: opts.syncLinear || opts.skipLinearRenderer === true });
      if (this.rightRailOpen
        && Date.now() - this.lastUserRailTabChoiceAt > 4000
        && this.rightRailActiveTab !== "properties"
        && this.rightRailActiveTab !== "features") {
        this.showPropertiesRail(this.snapshot!);
      }
      if (opts.broadcastHandoff !== false) this.broadcastSelectionHandoff(nextSelection);
    };
    if (mapClick) this.finishMapSelectionAfterPaint(nextSelection, finish);
    else finish();
  }

  private applySelectedRange(
    range: WorkbenchSelectedRange,
    opts: {
      syncLinear: boolean;
      skipLinearRenderer?: boolean;
      deferPersistence?: boolean;
      broadcastHandoff?: boolean;
      /** A post-save caret continues its existing selection generation. */
      sequenceEdit?: boolean;
    },
  ): void {
    if (!this.currentFile) return;
    if (!opts.sequenceEdit) { this.sequenceSelectionGeneration++; this.endSequenceTypingRun(); }
    clearObsidianTooltips();
    const nextSelection = createWorkbenchRangeSelection({
      filePath: this.currentFile.path,
      source: range.source,
      range,
    });
    this.resetInlineFeatureEditorForSelection(nextSelection, this.currentFile.path);
    this.selection = nextSelection;
    const mapClick = range.source === "map-linear" || range.source === "map-circular";
    this.pendingPersistedFeatureId = null;
    if (mapClick) {
      this.linearViewportUserScrollIntent = false;
    }
    if (mapClick) this.updateCircularSelectionAffordances();
    if (opts.deferPersistence || mapClick) this.scheduleWorkbenchStatePersist();
    else this.persistWorkbenchState();
    if (opts.syncLinear && !mapClick) {
      this.requestLinearReveal({
        kind: "range",
        range: { ...range },
        targetBp: range.startBp,
      });
    }
    const finish = () => {
      if (mapClick) this.persistWorkbenchState();
      if (mapClick && opts.syncLinear) this.requestLinearReveal({
        kind: "range", range: { ...range }, targetBp: range.startBp,
      });
      this.updateSelectionSurfaces({
        skipLinearRenderer: opts.syncLinear || opts.skipLinearRenderer === true,
      });
      if (opts.broadcastHandoff !== false) this.broadcastSelectionHandoff(nextSelection);
    };
    if (mapClick) this.finishMapSelectionAfterPaint(nextSelection, finish);
    else { this.mapSelectionPaintGeneration++; finish(); }
  }

  private finishMapSelectionAfterPaint(selection: WorkbenchSelectionContract, finish: () => void): void {
    const generation = ++this.mapSelectionPaintGeneration;
    window.requestAnimationFrame(() => window.setTimeout(() => {
      if (generation === this.mapSelectionPaintGeneration && this.selection === selection && this.contentEl.isConnected) finish();
    }, 0));
  }

  private clearWorkbenchSelection(opts: { syncLinear: boolean; broadcastHandoff?: boolean; sequenceEdit?: boolean }): void {
    if (!opts.sequenceEdit) { this.sequenceSelectionGeneration++; this.endSequenceTypingRun(); }
    this.mapSelectionPaintGeneration++;
    const filePath = this.currentFile?.path ?? this.snapshot?.file?.path ?? null;
    const hadSelection = this.selection !== null || this.pendingPersistedFeatureId !== null;
    const hadStatusSelection = this.statusMetrics.selectedText !== "none";
    clearObsidianTooltips();
    this.resetInlineFeatureEditorForSelection(
      null,
      this.currentFile?.path ?? this.snapshot?.file?.path ?? null,
    );
    this.selection = null;
    this.pendingPersistedFeatureId = null;
    this.pendingLinearReveal = null;
    this.statusMetrics = { ...this.statusMetrics, selectedText: "none" };
    this.persistWorkbenchState();
    if (opts.syncLinear) {
      this.clearLinearRendererSelectionForWorkbench();
    }
    if (hadSelection || hadStatusSelection) this.updateSelectionSurfaces();
    if (filePath && opts.broadcastHandoff !== false) {
      this.broadcastSelectionHandoff({
        kind: "clear",
        source: "map",
        filePath,
      });
    }
  }

  private broadcastSelectionHandoff(selection: WorkbenchSelectionContract | SelectionHandoff): void {
    const handoff = "filePath" in selection && "source" in selection && "kind" in selection
      && (selection.kind === "clear" || selection.kind === "restriction" || selection.kind === "primer")
      ? selection
      : workbenchSelectionToHandoff(selection as WorkbenchSelectionContract);
    this.dispatchingSelectionHandoff = true;
    try {
      dispatchSelectionHandoff({ ...handoff, originWorkbench: true });
    } finally {
      this.dispatchingSelectionHandoff = false;
    }
  }

  private captureLinearViewportAnchorBp(plasmid: Plasmid): number | null {
    return this.captureLinearViewportPosition(plasmid)?.bp ?? null;
  }

  private captureLinearViewportPosition(plasmid: Plasmid): { bp: number; offsetPx: number } | null {
    const host = this.linearSequenceHostEl;
    const layout = this.linearLayout;
    if (!host || !layout || layout.totalBases <= 0) return null;
    const scrollOwner = host.matches(".molbio-seq-container")
      ? host
      : host.querySelector<HTMLElement>(".molbio-seq-container");
    if (!scrollOwner) return null;
    const viewportRect = scrollOwner.getBoundingClientRect();
    if (viewportRect.width <= 2 || viewportRect.height <= 2) return null;
    const probeX = Math.max(
      viewportRect.left + 1,
      Math.min(viewportRect.right - 1, viewportRect.left + Math.min(48, viewportRect.width / 2)),
    );
    let row: HTMLElement | null = null;
    // Virtualization retains a lightweight container for every row. Reading all
    // of their rectangles turns a resize into an O(total rows) forced-layout
    // scan on large sequences. Hit-test the viewport edge instead: browser
    // layout already knows the first visible row at that point.
    for (const insetY of [1, 8, 24, 48]) {
      const probeY = Math.min(viewportRect.bottom - 1, viewportRect.top + insetY);
      for (const element of document.elementsFromPoint(probeX, probeY)) {
        const candidate = element.closest<HTMLElement>(
          ".molbio-seq-row-container[data-row-range-start][data-row-bases-count]",
        );
        if (candidate && host.contains(candidate)) {
          row = candidate;
          break;
        }
      }
      if (row) break;
    }
    if (!row) return null;
    const rangeStart = Number(row.dataset.rowRangeStart);
    const basesCount = Number(row.dataset.rowBasesCount);
    const rowRect = row.getBoundingClientRect();
    if (!Number.isFinite(rangeStart) || !Number.isFinite(basesCount) || basesCount <= 0 || rowRect.height <= 0) return null;
    const offset = rangeStart;
    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    return {
      bp: rangeOffsetToAbsolutePosition(offset, layout.rangeStart, plasmid.length, isWrappingRange),
      // Negative when the row starts below the pane's top (the first row sits under the root's 6 px
      // padding): clamping it to 0 would scroll the rows by 6 px on every rail toggle.
      offsetPx: Math.min(viewportRect.top - rowRect.top, rowRect.height - 1),
    };
  }

  private observeLinearViewportScrolling(host: HTMLElement, plasmid: Plasmid): void {
    this.linearViewportScrollCleanup?.();
    const scrollOwner = host.querySelector<HTMLElement>(".molbio-seq-container") ?? host;
    let captureTimer = 0;
    let revealCaptureTimer = 0;
    let programmaticReveal = false;
    const stopRevealCapture = (): void => {
      programmaticReveal = false;
      window.clearTimeout(revealCaptureTimer);
      revealCaptureTimer = 0;
    };
    const markUserScrollIntent = (): void => {
      stopRevealCapture();
      this.linearViewportUserScrollIntent = true;
      this.pendingLeafReadingAnchorRestore = false;
      this.pendingLinearViewportRestoreBp = null;
      this.pendingLinearScrollFilePath = null;
      this.linearViewportReflowPending = false;
      if (this.linearViewportRestoreTimer !== 0) {
        window.clearTimeout(this.linearViewportRestoreTimer);
        this.linearViewportRestoreTimer = 0;
      }
      this.stopLinearPlaceHold();
    };
    const capture = (): void => {
      captureTimer = 0;
      if (this.linearSequenceHostEl !== host || !host.isConnected) return;
      // Save a reveal's visible row and offset before a background tab can
      // remeasure it. Reopen/reflow restores must still keep their saved place.
      if (!this.linearViewportUserScrollIntent && (!programmaticReveal
        || this.pendingLinearViewportRestoreBp !== null
        || this.linearViewportReflowPending)) return;
      if (!this.linearSequenceIsShowing()) return;
      const position = this.captureLinearViewportPosition(plasmid);
      const filePath = this.currentFile?.path;
      const previous = filePath ? this.linearViewportPositionByFile.get(filePath) : null;
      if (filePath && position) this.recordLinearViewportPosition(filePath, position);
      if (!position || (position.bp === this.linearViewportAnchorBp && position.offsetPx === previous?.offsetPx)) return;
      this.linearViewportAnchorBp = position.bp;
      this.scheduleWorkbenchStatePersist(320);
    };
    const onScroll = (): void => {
      if (captureTimer !== 0) window.clearTimeout(captureTimer);
      captureTimer = window.setTimeout(capture, 120);
    };
    const onReveal = (event: Event): void => {
      if (event.type === "molbio-select-range" && (event as CustomEvent).detail?.reveal === false) return;
      stopRevealCapture();
      // A saved-place restore also asks the renderer to materialize its row.
      // Its own completion owns the anchor, including after the hold ends.
      if (this.pendingLinearViewportRestoreBp !== null) return;
      programmaticReveal = true;
      // linear-render's revealOffset settles virtual rows for 600 ms. Scroll
      // events save quiet positions along the way; this final capture also
      // covers a reveal whose cached position did not emit a scroll event.
      revealCaptureTimer = window.setTimeout(() => {
        revealCaptureTimer = 0;
        if (captureTimer !== 0) window.clearTimeout(captureTimer);
        capture();
        programmaticReveal = false;
      }, 720);
    };
    const revealEvents = ["molbio-scroll-to-offset", "molbio-jump-to-offset", "molbio-reveal-feature", "molbio-select-range"];
    for (const type of revealEvents) host.addEventListener(type, onReveal, true);
    scrollOwner.addEventListener("scroll", onScroll, { passive: true });
    scrollOwner.addEventListener("wheel", markUserScrollIntent, { passive: true });
    scrollOwner.addEventListener("pointerdown", markUserScrollIntent, { passive: true });
    scrollOwner.addEventListener("touchstart", markUserScrollIntent, { passive: true });
    scrollOwner.addEventListener("keydown", markUserScrollIntent);
    this.linearViewportScrollCleanup = () => {
      stopRevealCapture();
      for (const type of revealEvents) host.removeEventListener(type, onReveal, true);
      scrollOwner.removeEventListener("scroll", onScroll);
      scrollOwner.removeEventListener("wheel", markUserScrollIntent);
      scrollOwner.removeEventListener("pointerdown", markUserScrollIntent);
      scrollOwner.removeEventListener("touchstart", markUserScrollIntent);
      scrollOwner.removeEventListener("keydown", markUserScrollIntent);
      if (captureTimer !== 0) window.clearTimeout(captureTimer);
      captureTimer = 0;
    };
  }

  /**
   * The position a move, remount, or reflow should return to. Until a pending
   * restore lands, the live scroll owner still sits at its remount origin (a
   * moved subtree loses scrollTop), so reading it would replace the reader's
   * place with base 1. A user scroll clears the pending restore.
   */
  private linearViewportPositionToKeep(plasmid: Plasmid): { bp: number; offsetPx: number } | null {
    const filePath = this.currentFile?.path ?? null;
    if (
      this.pendingLinearViewportRestoreBp !== null
      && !this.linearViewportUserScrollIntent
      && (!this.pendingLinearScrollFilePath || this.pendingLinearScrollFilePath === filePath)
    ) {
      return { bp: this.pendingLinearViewportRestoreBp, offsetPx: this.pendingLinearViewportOffsetPx };
    }
    const live = this.captureLinearViewportPosition(plasmid);
    // After a reflow the reader's base sits inside a row that starts earlier.
    // Keep that base while its row is still the first one shown: taking the
    // row's start instead would move the reader back a row on every reflow
    // (four rail toggles would walk the base back four rows).
    const kept = this.linearViewportAnchorBp;
    const keptRow = live && kept !== null && kept !== live.bp ? this.linearRowContainerForBp(kept, plasmid) : null;
    if (live && kept !== null && keptRow && keptRow === this.linearRowContainerForBp(live.bp, plasmid)) {
      return { bp: kept, offsetPx: live.offsetPx };
    }
    return live;
  }

  private queueLinearViewportRestore(measured: { bp: number; offsetPx: number } | null = null): void {
    const plasmid = this.snapshot?.plasmid ?? null;
    if (!plasmid || this.pendingLinearReveal) return;
    const filePath = this.currentFile?.path ?? null;
    const position = measured
      ?? this.linearViewportPositionToKeep(plasmid)
      ?? (filePath ? this.linearViewportPositionByFile.get(filePath) : null)
      ?? (this.linearViewportAnchorBp === null ? null : { bp: this.linearViewportAnchorBp, offsetPx: 0 });
    if (!position) return;
    if (filePath) this.recordLinearViewportPosition(filePath, position);
    this.pendingLinearScrollFilePath = filePath;
    this.linearViewportAnchorBp = position.bp;
    this.pendingLinearViewportRestoreBp = position.bp;
    this.pendingLinearViewportOffsetPx = position.offsetPx;
    this.linearViewportUserScrollIntent = false;
  }

  private restorePendingLinearViewportAnchor(plasmid: Plasmid): void {
    if (this.pendingLinearReveal) return;
    let anchor = this.pendingLinearViewportRestoreBp;
    const filePath = this.currentFile?.path ?? null;
    if (anchor === null || (this.pendingLinearScrollFilePath && this.pendingLinearScrollFilePath !== filePath)) return;
    if (this.pendingLeafReadingAnchorRestore) {
      anchor = clamp(anchor, 1, plasmid.length);
      this.pendingLinearViewportRestoreBp = anchor;
    }
    if (this.linearViewportRestoreTimer !== 0) window.clearTimeout(this.linearViewportRestoreTimer);
    this.linearViewportRestoreTimer = 0;
    this.stopLinearPlaceHold();
    const restoreStillWanted = (): boolean => !this.linearViewportUserScrollIntent
      && Boolean(this.linearSequenceHostEl?.isConnected)
      && this.pendingLinearViewportRestoreBp === anchor;
    /** Put the row holding the anchor where the reader had it; false until it can. */
    const placeAnchorRow = (): boolean => {
      const scrollHost = this.linearSequenceHostEl;
      const layout = this.linearLayout;
      // After a wrap change the old rows are still mounted until the new
      // layout arrives; its onLayoutRendered call restores against the new rows.
      if (!scrollHost || !layout || layout.options.wrap !== this.linearWrap) return false;
      const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
      const rowIdxForBp = (bp: number): number => {
        const offset = absoluteToRangeOffsetPosition(bp, layout.rangeStart, plasmid.length, isWrappingRange);
        return offset === null ? -1 : layout.rows.findIndex((candidate) =>
          candidate.rangeOffset <= offset && offset < candidate.rangeOffset + candidate.bases.length,
        );
      };
      const rowElAt = (idx: number): HTMLElement | null => {
        const row = layout.rows[idx];
        return row ? scrollHost.querySelector<HTMLElement>(
          `.molbio-seq-row-container[data-row-range-start="${row.rangeOffset}"]`,
        ) : null;
      };
      const anchorIdx = rowIdxForBp(anchor);
      const rowEl = anchorIdx >= 0 ? rowElAt(anchorIdx) : null;
      if (!rowEl) return false;
      const viewportRect = scrollHost.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      if (viewportRect.height <= 2 || rowRect.height <= 0) return false;
      const anchorDelta = rowRect.top - viewportRect.top + Math.min(this.pendingLinearViewportOffsetPx, rowRect.height - 1);
      // When a floating sheet covers the bottom of the scroller, keep the active
      // selection visible above it in the same scrollTop write.
      let sheetAdjust = 0;
      const sheetRoom = parseFloat(scrollHost.style.getPropertyValue("--molbio-seq-sheet-room")) || 0;
      const selRange = this.selection?.range;
      if (sheetRoom > 0 && selRange) {
        const visH = Math.max(1, viewportRect.height - sheetRoom);
        const visBottom = viewportRect.top + visH;
        const rowBounds = (idx: number): [number, number] | null => {
          const r = rowElAt(idx)?.getBoundingClientRect();
          return r && r.height > 0 ? [r.top - anchorDelta, r.bottom - anchorDelta] : null;
        };
        const arm = (lo: number, hi: number): SelectionArmSpan | null => {
          const sIdx = rowIdxForBp(lo);
          const eIdx = hi !== lo ? rowIdxForBp(hi) : sIdx;
          return sIdx >= 0 && eIdx >= 0
            ? measureSelectionArmSpan(sIdx, eIdx, rowBounds, viewportRect.top, viewportRect.bottom, visBottom)
            : null;
        };
        const wraps = plasmid.topology === "circular" && !isWrappingRange && selRange.startBp > selRange.endBp;
        const lead = arm(selRange.startBp, wraps ? plasmid.length : selRange.endBp);
        const tail = wraps ? arm(1, selRange.endBp) : null;
        const inView = (a: SelectionArmSpan | null) => Boolean(a && a.fullBottom > viewportRect.top && a.fullTop < viewportRect.bottom);
        const clearAbove = (a: SelectionArmSpan | null) => Boolean(a && a.revealTop >= viewportRect.top && a.revealBottom <= visBottom);
        const target = tail && (
          (inView(tail) && !inView(lead))
          || (inView(tail) && inView(lead) && clearAbove(tail) && !clearAbove(lead))
        ) ? tail : (lead ?? tail);
        if (target) {
          const margin = Math.min(16, Math.max(0, (visH - (target.revealBottom - target.revealTop)) / 2));
          if (target.revealBottom > visBottom) sheetAdjust = target.revealBottom - (visBottom - margin);
          else if (target.revealTop < viewportRect.top) sheetAdjust = target.revealTop - (viewportRect.top + margin);
        }
      }
      if (Math.abs(anchorDelta + sheetAdjust) >= 0.5) {
        scrollHost.scrollTop += rowRect.top - viewportRect.top + Math.min(this.pendingLinearViewportOffsetPx, rowRect.height - 1) + sheetAdjust;
      }
      return true;
    };
    const finish = (): void => {
      this.pendingLinearScrollFilePath = null;
      this.pendingLinearViewportRestoreBp = null;
      this.pendingLeafReadingAnchorRestore = false;
      this.linearViewportAnchorBp = anchor;
      this.scheduleWorkbenchStatePersist();
    };
    if (this.pendingLeafReadingAnchorRestore) {
      if (!this.linearLayout || this.linearLayout.options.wrap !== this.linearWrap) return;
      // Inactive workspace leaves have no measured viewport yet. Keep their
      // pending base until a visible layout arrives instead of consuming it.
      if ((this.linearSequenceHostEl?.getBoundingClientRect().height ?? 0) <= 2) return;
      // Reuse the renderer's reveal to materialize a distant virtual row,
      // then align it at the top and hold it through final wrap/zoom layout.
      // Both happen synchronously in onLayoutRendered, before paint.
      if (!this.scrollLinearToBp(anchor, plasmid)) return;
      this.holdLinearPlace((inObserver) => {
        if (!placeAnchorRow() || inObserver) return;
        for (let pass = 0; pass < 4 && this.materializeLinearRowsInViewNow(); pass++) placeAnchorRow();
      }, restoreStillWanted, finish);
      return;
    }
    if (this.linearViewportReflowPending && this.linearLayout?.options.wrap === this.linearWrap) {
      // A width or zoom change re-wrapped rows that stay mounted. Place the
      // row before the new rows paint, materialize visible rows immediately,
      // and keep it there while they settle.
      this.linearViewportReflowPending = false;
      this.holdLinearPlace((inObserver) => {
        if (!placeAnchorRow() || inObserver) return;
        for (let pass = 0; pass < 4 && this.materializeLinearRowsInViewNow(); pass++) placeAnchorRow();
      }, restoreStillWanted, finish);
      return;
    }
    // The first layout callback can run while mountWorkbenchLinearSequence is
    // still installing the pane handle and virtual rows. Restore on the next
    // paint so its coordinate is measured against the settled scroll owner.
    // The renderer's handle performs its final zoom/wrap synchronization just
    // after the first layout callback. A short coalescing delay prevents that
    // follow-up DOM pass from moving the just-restored base one row upward.
    this.linearViewportRestoreTimer = window.setTimeout(() => {
      this.linearViewportRestoreTimer = 0;
      this.linearViewportRestoreRaf = window.requestAnimationFrame(() => {
        this.linearViewportRestoreRaf = 0;
        if (restoreStillWanted() && placeAnchorRow()) finish();
      });
    }, 120);
  }

  private requestLinearReveal(intent: WorkbenchLinearRevealIntent): void {
    const snapshot = this.snapshot;
    const plasmid = snapshot?.plasmid ?? null;
    if (!snapshot || !plasmid) {
      this.pendingLinearReveal = null;
      return;
    }
    if (!plasmid.sequence) {
      this.pendingLinearReveal = null;
      return;
    }

    this.pendingLeafReadingAnchorRestore = false;
    this.pendingLinearReveal = cloneWorkbenchRevealIntent(intent);
    // A jump supersedes a delayed viewport restore from the previous tab.
    this.pendingLinearViewportRestoreBp = null;
    if (!this.linearSequenceIsShowing()) {
      const shouldForceMount = !this.linearSequenceHostEl;
      this.activateWorkbenchTab("sequence", snapshot, { forceMount: shouldForceMount });
    }
    this.flushPendingLinearReveal();
  }

  /** Whether the active tab already shows the base-level sequence pane. */
  private linearSequenceIsShowing(): boolean {
    const activePanel = isSequenceMapWorkbenchTab(this.activeTab)
      ? this.tabPanelEls.get(this.activeTab)
      : null;
    return Boolean(
      activePanel
      ?.querySelector<HTMLElement>('[data-workbench-concurrent-views="sequence,map"]')
      ?.isConnected,
    );
  }

  private flushPendingLinearReveal(): void {
    const intent = this.pendingLinearReveal;
    const plasmid = this.snapshot?.plasmid ?? null;
    if (!intent || !plasmid?.sequence || !this.linearSequenceHostEl || !this.linearLayout) return;

    if (intent.kind === "position") {
      if (this.scrollLinearToBp(intent.targetBp, plasmid)) {
        this.pendingLinearViewportRestoreBp = null;
      }
      this.pendingLinearReveal = null;
      return;
    }

    if (intent.kind === "feature") {
      const selected = findSelectedFeature(plasmid, intent.featureId);
      if (!selected) {
        this.pendingLinearReveal = null;
        return;
      }
      this.selectFeatureInLinearWithoutRangeRewrite(selected.feature, selected.index);
      this.scrollLinearToBp(selected.feature.start, plasmid);
      this.pendingLinearViewportRestoreBp = null;
      this.pendingLinearReveal = null;
      return;
    }

    if (!this.selectRangeInLinearWithoutRangeRewrite(intent.range, plasmid)) {
      this.clearLinearRendererSelectionForWorkbench();
      this.updateLinearSelectionAffordances();
    }
    this.scrollLinearToBp(intent.targetBp, plasmid);
    this.pendingLinearViewportRestoreBp = null;
    this.pendingLinearReveal = null;
  }

  private selectFeatureInLinearWithoutRangeRewrite(feature: Feature, yamlIndex: number): void {
    const host = this.linearSequenceHostEl;
    if (!host) return;
    this.linearRendererSelectionApplied = true;
    this.suppressLinearSelectionEvents = true;
    try {
      host.dispatchEvent(new CustomEvent("molbio-select-feature", {
        detail: { feature, yamlIndex, source: "workbench" },
        bubbles: false,
      }));
    } finally {
      this.suppressLinearSelectionEvents = false;
    }
  }

  private hydrateFeatureSelectionInLinear(feature: Feature, yamlIndex: number): void {
    const host = this.linearSequenceHostEl;
    if (!host) return;
    this.linearRendererSelectionApplied = true;
    this.suppressLinearSelectionEvents = true;
    try {
      host.dispatchEvent(new CustomEvent("molbio-select-feature", {
        detail: { feature, yamlIndex, source: "workbench" },
        bubbles: false,
      }));
    } finally {
      this.suppressLinearSelectionEvents = false;
    }
  }

  private selectRangeInLinearWithoutRangeRewrite(
    range: WorkbenchSelectedRange,
    plasmid: Plasmid,
  ): boolean {
    const host = this.linearSequenceHostEl;
    const layout = this.linearLayout;
    if (!host || !layout || layout.totalBases <= 0) return false;

    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    // A typing caret may sit after the final base without moving the origin.
    const afterEnd = range.kind === "cursor"
      && range.startBp === plasmid.length + 1 && range.endBp === range.startBp;
    const segments = (afterEnd ? [{ startBp: range.startBp, endBp: range.endBp }]
      : workbenchRangeSegments(range, plasmid.length, plasmid.topology))
      .map((segment) => {
        const startOffset = absoluteToRangeOffsetPosition(segment.startBp, layout.rangeStart, plasmid.length, isWrappingRange);
        const endOffset = absoluteToRangeOffsetPosition(segment.endBp, layout.rangeStart, plasmid.length, isWrappingRange);
        if (startOffset === null || endOffset === null) return null;
        const lo = Math.max(0, Math.min(layout.totalBases - (afterEnd ? 0 : 1), Math.min(startOffset, endOffset)));
        const hi = Math.max(0, Math.min(layout.totalBases - (afterEnd ? 0 : 1), Math.max(startOffset, endOffset)));
        return hi >= lo ? { lo, hi } : null;
      })
      .filter((segment): segment is { lo: number; hi: number } => segment !== null);
    if (segments.length === 0) return false;

    const sorted = [...segments].sort((a, b) => a.lo - b.lo);
    const contiguous = sorted.length > 1 && sorted.every((segment, index) =>
      index === 0 || sorted[index - 1].hi + 1 >= segment.lo,
    );
    const primary = contiguous
      ? { lo: sorted[0].lo, hi: sorted[sorted.length - 1].hi }
      : segments[0];
    const wrapTail = !contiguous && segments.length > 1 ? segments[1] : null;

    this.linearRendererSelectionApplied = true;
    this.suppressLinearSelectionEvents = true;
    try {
      host.dispatchEvent(new CustomEvent("molbio-select-range", {
        detail: {
          kind: range.kind === "cursor" ? "cursor" : "range",
          start: primary.lo,
          end: primary.hi,
          anchor: primary.lo,
          wrapTail,
          reveal: false,
          transient: this.mapDragPreview !== null,
        },
        bubbles: false,
      }));
    } finally {
      this.suppressLinearSelectionEvents = false;
    }
    return true;
  }

  private scrollLinearToBp(bp: number, plasmid: Plasmid): boolean {
    const host = this.linearSequenceHostEl;
    const layout = this.linearLayout;
    if (!host || !layout || !Number.isFinite(bp)) return false;
    const targetBp = normalizeWorkbenchBp(bp, plasmid.length, plasmid.topology);
    if (targetBp === null) return false;
    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    const offset = absoluteToRangeOffsetPosition(targetBp, layout.rangeStart, plasmid.length, isWrappingRange);
    if (offset === null || offset < 0 || offset >= layout.totalBases) return false;
    host.dispatchEvent(new CustomEvent<number>("molbio-scroll-to-offset", {
      detail: offset,
      bubbles: false,
    }));
    this.linearViewportUserScrollIntent = false;
    this.linearViewportAnchorBp = targetBp;
    this.scheduleWorkbenchStatePersist();
    return true;
  }

  private revealSelectionOnSequenceSurfaceIfNeeded(): void {
    const host = this.linearSequenceHostEl;
    const layout = this.linearLayout;
    const plasmid = this.snapshot?.plasmid;
    const selection = this.selection;
    if (!host?.isConnected || !layout || !plasmid || !selection) return;
    const targetBp = selection.range.startBp;
    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    const offset = absoluteToRangeOffsetPosition(targetBp, layout.rangeStart, plasmid.length, isWrappingRange);
    if (offset === null) return;
    // The renderer already knows the row for this offset and can reveal it
    // from its cached geometry. Reading every row and two rectangles here
    // forces layout immediately after the tab's focus classes change.
    this.scrollLinearToBp(targetBp, plasmid);
  }

  /**
   * Correlated cross-pane hover emphasis. A single delegated listener on
   * the workbench root: hovering any feature glyph (a circular arc OR a linear
   * feature box, both tagged `data-feature-key={yamlIndex}`) lifts every element
   * sharing that key, so the circular arc and its linear box light up together.
   *
   * This is deliberately local chrome, never a sequence selection: it touches
   * no selection state and does not paint a base band. `mouseover` bubbles so
   * one listener covers both panes; `setHoveredFeatureKey` is a no-op unless
   * the key actually changes, so the querySelectorAll sweep runs only on
   * feature enter/leave.
   */
  private setupFeatureHoverDelegation(): void {
    this.registerDomEvent(this.contentEl, "mouseover", (e: MouseEvent) => {
      const target = e.target as Element | null;
      const el = target?.closest?.("[data-feature-key]") as HTMLElement | null;
      this.setHoveredFeatureKey(el?.dataset?.featureKey ?? null);
    });
    this.registerDomEvent(this.contentEl, "mouseleave", () => {
      this.setHoveredFeatureKey(null);
    });
    // Click a linear overview ruler feature -> select its sequence (reveal +
    // highlight its bases), so the linear feature representation is selectable
    // like the circular arcs and the inspector Features list already are.
    // Clicking a feature highlights its bases (then Copy).
    // Scoped to the ruler bars so it never double-handles circular-arc clicks.
    this.registerDomEvent(this.contentEl, "click", (e: MouseEvent) => {
      const target = e.target as Element | null;
      const bar = target?.closest?.(
        ".molbio-molecular-workbench-ruler-feature[data-feature-id]",
      ) as HTMLElement | null;
      const featureId = bar?.dataset?.featureId;
      if (featureId) {
        const plasmid = this.snapshot?.plasmid ?? null;
        const selected = plasmid ? findSelectedFeature(plasmid, featureId) : null;
        const needsReveal = this.activeTab !== "sequence" || !this.linearSequenceHostEl;
        this.applySelectedFeature(featureId, { source: "sequence", syncLinear: needsReveal });
        if (!needsReveal && plasmid && selected) this.scrollLinearToBp(selected.feature.start, plasmid);
      }
    });
  }

  private hideMapFeatureMenu(): void {
    const menu = this.mapFeatureMenu;
    this.mapFeatureMenu = null;
    menu?.hide();
  }

  private mapPlasmidForGlyph(glyph: Element): Plasmid | null {
    for (let ancestor: Element | null = glyph; ancestor; ancestor = ancestor.parentElement) {
      const plasmid = this.mapPlasmidByHost.get(ancestor);
      if (plasmid) return plasmid;
    }
    return null;
  }

  /**
   * Right-click a feature on a Workbench map (circular or linear): select it
   * with the map's own click, then list the rail's feature actions. Each item
   * runs its rail button's click, so words and behaviour never drift. The
   * sequence view handles its own right-click and prevents the default.
   * `selectedGlyph` is the drawn mark of the feature that is already selected
   * (the menu key with focus elsewhere on the map): the menu opens at it and
   * no click is sent, so the selection is exactly as it was.
   */
  private openMapFeatureMenu(e: MouseEvent | KeyboardEvent, selectedGlyph: Element | null = null): void {
    if (this.renderedModifySerial !== this.noteModifySerial) return;
    const el = selectedGlyph ?? (e.target as Element | null)?.closest?.("svg [data-workbench-feature-id]");
    const featureId = el?.getAttribute("data-workbench-feature-id") ?? null;
    const snapshot = this.snapshot;
    const plasmid = snapshot?.plasmid;
    if (e.defaultPrevented || !el || !snapshot || !plasmid || this.mapPlasmidForGlyph(el) !== plasmid) return;
    const hit = findSelectedFeature(plasmid, featureId);
    if (!hit || multipartPartRecordId(hit.feature)) return;
    e.preventDefault();
    this.hideMapFeatureMenu();
    const generation = this.refreshGeneration;
    const at = e.type === "keydown" ? this.mapFeatureAnchor(el) : null;
    const View = el.ownerDocument.defaultView ?? window;
    if (!selectedGlyph) el.dispatchEvent(new View.MouseEvent("click", { bubbles: true, cancelable: true }));
    const selected = this.resolveSelectedFeature(plasmid);
    if (this.snapshot !== snapshot || selected?.id !== hit.id) return;
    const actions = el.ownerDocument.createElement("div");
    const { sequence } = this.featureInspectorModel(plasmid, selected.feature, selected.index);
    this.renderFeatureInspectorActions(actions, snapshot, selected.feature, selected.index, sequence);
    const menu = new Menu();
    this.mapFeatureMenu = menu;
    // Escape closes this menu only, and focus goes back to the feature the keyboard opened it from.
    const focused = e.target as Element | null;
    const opener = e.type === "keydown" && focused?.isConnected ? focused : el.ownerDocument.activeElement;
    trackWorkbenchMenu(menu, opener, () => {
      if (this.mapFeatureMenu === menu) this.mapFeatureMenu = null;
    });
    // the menu's first line names the feature it acts on, as the rail's head does (a narrow pane closes the
    // rail, and the map's own label can sit far from the pointer). A label, not an action.
    menu.addItem((item) => {
      item.setTitle(`${selected.feature.name || "Unnamed feature"} · ${formatFeatureTypeLabel(selected.feature.type || "misc_feature")}`);
      if (typeof item.setIsLabel === "function") item.setIsLabel(true);
      else item.setDisabled(true);
    });
    menu.addSeparator();
    this.addFeatureActionItems(menu, Array.from(actions.querySelectorAll<HTMLButtonElement>("button")), () => (
      this.snapshot === snapshot
      && this.refreshGeneration === generation
      && this.renderedModifySerial === this.noteModifySerial
      && this.resolveSelectedFeature(snapshot.plasmid)?.id === hit.id
    ));
    if (at) menu.showAtPosition(at, el.ownerDocument);
    else menu.showAtMouseEvent(e as MouseEvent);
    // Obsidian keeps a menu inside the window, and the status bar is inside it: open upward instead, clear of
    // the feature's own label.
    const label = Array.from(el.closest("svg")?.querySelectorAll("text[data-workbench-feature-id]") ?? [])
      .find((text) => text.getAttribute("data-workbench-feature-id") === featureId) ?? null;
    // Nor over the map's centre title (the plasmid's name and length).
    const centre = Array.from(el.closest("svg")?.querySelectorAll(".molbio-center-name, .molbio-center-length") ?? []);
    keepMenuAboveBar(menu, this.statusStripEl, at ?? { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY }, label, centre);
  }

  /**
   * The menu key and Shift+F10 with focus on a Workbench map drawing: the menu a right-click gives, with no
   * pointer. On a feature: that feature's menu (the map's own click selects it first). Elsewhere on the map
   * (a restriction site, a label, the drawing): the selected feature's menu, at that feature, with the
   * selection as it was; with nothing selected, or the feature not drawn here, the map's own menu at the map's
   * centre, under the centre title. Focus outside a drawing leaves the key to the platform. Escape closes
   * the menu alone (workbench-menu-escape.ts) and the selection stays.
   */
  private openMapMenuByKey(ev: KeyboardEvent): void {
    const target = ev.target as Element | null;
    const drawing = target?.closest?.("svg") ?? null;
    const plasmid = this.snapshot?.plasmid;
    if (ev.defaultPrevented || !target || !drawing || !plasmid) return;
    if (this.mapPlasmidForGlyph(drawing) !== plasmid) return;
    if (target.closest("[data-workbench-feature-id]")) {
      this.openMapFeatureMenu(ev);
      return;
    }
    if (this.renderedModifySerial !== this.noteModifySerial) return;
    const selected = this.resolveSelectedFeature(plasmid);
    const marks = selected
      ? Array.from(drawing.querySelectorAll("[data-workbench-feature-id]")).filter((el) => el.getAttribute("data-workbench-feature-id") === selected.id)
      : [];
    const glyph = marks.find((el) => el.tagName.toLowerCase() !== "text") ?? marks[0] ?? null;
    if (glyph) {
      this.openMapFeatureMenu(ev, glyph);
      return;
    }
    const pane = drawing.closest<HTMLElement>("[data-workbench-map-projection]");
    const trigger = pane?.querySelector<HTMLElement>(".molbio-molecular-workbench-map-overflow-button") ?? null;
    const toolbar = trigger?.parentElement ?? null;
    if (!pane || !toolbar) return;
    ev.preventDefault();
    const box = drawing.getBoundingClientRect();
    const opener = target.isConnected ? target : drawing.ownerDocument.activeElement;
    const title = Array.from(drawing.querySelectorAll(".molbio-center-name, .molbio-center-length"), (el) => el.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0);
    const titleBounds = title.length ? {
      left: Math.min(...title.map((rect) => rect.left)),
      top: Math.min(...title.map((rect) => rect.top)),
      right: Math.max(...title.map((rect) => rect.right)),
      bottom: Math.max(...title.map((rect) => rect.bottom)),
    } : null;
    const at = this.linearMapMenuAnchor(drawing) ?? {
      x: box.left + box.width / 2,
      y: Math.max(box.top + box.height / 2, titleBounds ? titleBounds.bottom + 4 : 0),
    };
    this.openMapControlsMenu(
      toolbar,
      pane.dataset.workbenchMapProjection === "linear" ? "linear" : "circular",
      (opener ?? drawing) as HTMLElement,
      at,
      titleBounds,
    );
  }

  /** Centre of the visible part of the drawing or feature in the scrolling linear map. */
  private linearMapMenuAnchor(el: Element): { x: number; y: number } | null {
    const host = el.closest<HTMLElement>(".molbio-molecular-workbench-map-linear-host");
    if (!host) return null;
    const pane = host.getBoundingClientRect();
    const paneLeft = pane.left + host.clientLeft;
    const paneTop = pane.top + host.clientTop;
    const box = el.getBoundingClientRect();
    const left = Math.max(paneLeft, box.left), right = Math.min(paneLeft + host.clientWidth, box.right);
    const top = Math.max(paneTop, box.top), bottom = Math.min(paneTop + host.clientHeight, box.bottom);
    if (left >= right || top >= bottom) return { x: paneLeft + host.clientWidth / 2, y: paneTop + host.clientHeight / 2 };
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }

  /** Use the visible mark on a linear map, or a point halfway around the circular mark's outline. */
  private mapFeatureAnchor(el: Element): { x: number; y: number } {
    const visible = this.linearMapMenuAnchor(el);
    if (visible) return visible;
    const shape = el as Partial<SVGGeometryElement>;
    const ctm = (el as Partial<SVGGraphicsElement>).getScreenCTM?.();
    if (ctm && shape.getTotalLength && shape.getPointAtLength) {
      try {
        const p = shape.getPointAtLength(shape.getTotalLength() / 2);
        return { x: ctm.a * p.x + ctm.c * p.y + ctm.e, y: ctm.b * p.x + ctm.d * p.y + ctm.f };
      } catch { /* a shape with no outline: use its box */ }
    }
    const box = el.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  private setHoveredFeatureKey(key: string | null): void {
    if (key === this.hoveredFeatureKey) return;
    this.hoveredFeatureKey = key;
    this.applyHoveredFeatureKey();
  }

  private scheduleHoverInlineMapInk(): void {
    if (this.hoverInkRaf !== 0) return;
    const win = this.contentEl.ownerDocument.defaultView ?? window;
    this.hoverInkRaf = win.requestAnimationFrame(() => {
      this.hoverInkRaf = 0;
      if (!this.contentEl.isConnected || this.pendingHoverInkKeys.size === 0) {
        this.pendingHoverInkKeys.clear();
        return;
      }
      const keys = [...this.pendingHoverInkKeys];
      this.pendingHoverInkKeys.clear();
      this.contentEl
        .querySelectorAll<SVGSVGElement>("svg.molbio-linear-rmap-svg, svg.molbio-plasmid-svg")
        .forEach((svg) => {
          if (svg.closest("[hidden]")) return;
          for (const featureKey of keys) applyInlineMapInk(svg, undefined, featureKey);
        });
    });
  }

  private applyHoveredFeatureKey(scopeRoot?: HTMLElement): void {
    const prev = this.lastHoveredFeatureKey;
    const key = this.hoveredFeatureKey;
    const selectorFor = (featureKey: string): string => {
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(featureKey)
        : featureKey.replace(/["\\]/g, "\\$&");
      return `[data-feature-key="${escaped}"]`;
    };
    if (scopeRoot) {
      if (key === null) return;
      scopeRoot
        .querySelectorAll<HTMLElement | SVGElement>(selectorFor(key))
        .forEach((el) => el.classList.add("is-feature-hover"));
      this.pendingHoverInkKeys.add(key);
      this.scheduleHoverInlineMapInk();
      return;
    }
    if (prev === null && key === null) return;
    const changedKeys: string[] = [];
    if (prev !== null && prev !== key) {
      changedKeys.push(prev);
      this.contentEl
        .querySelectorAll<HTMLElement | SVGElement>(selectorFor(prev))
        .forEach((el) => el.classList.remove("is-feature-hover"));
    }
    if (key !== null) {
      changedKeys.push(key);
      this.contentEl
        .querySelectorAll<HTMLElement | SVGElement>(selectorFor(key))
        .forEach((el) => el.classList.add("is-feature-hover"));
    }
    if (changedKeys.length > 0) {
      for (const featureKey of changedKeys) this.pendingHoverInkKeys.add(featureKey);
      this.scheduleHoverInlineMapInk();
    }
    this.lastHoveredFeatureKey = key;
  }

  private updateSelectionSurfaces(opts: { skipLinearRenderer?: boolean } = {}): void {
    if (!this.snapshot?.plasmid) return;
    const previousFeatureId = this.paintedFeatureSelectionId;
    const nextFeatureId = this.selectedFeatureIdForSelection();
    const featureSelectionChanged = previousFeatureId !== nextFeatureId;
    this.updateCircularSelectionAffordances();
    this.updateLinearSelectionAffordances({
      skipRenderer: opts.skipLinearRenderer === true,
      changedFeatureIds: [previousFeatureId, nextFeatureId],
      skipRestriction: previousFeatureId !== null && nextFeatureId !== null,
    });
    this.locusLensHandle?.updateSelection(this.selectedRangeForSelection());
    // Hidden-feature paint is independent of selection and has its own
    // mutation/mount refresh paths. Avoid scanning every feature-bearing DOM
    // node whenever a base range or feature selection changes.
    if (featureSelectionChanged) {
      let foundRail = false;
      for (const workspace of this.workspaceSplitLifecycles.keys()) {
        const rail = Array.from(workspace.children).find((child) =>
          child.classList.contains("molbio-molecular-workbench-rail")) as HTMLElement | undefined;
        if (!rail) continue;
        foundRail = true;
        const shell = this.rightRailShells.get(rail);
        if (shell) {
          if (this.isRailPanelMounted(rail, "features")) {
            const railOpen = this.rightRailOpen && !rail.classList.contains("is-collapsed");
            if (railOpen && shell.getActiveTab() === "features") {
              this.updateRailFeatureSelectionAffordances(shell.panels.features, [previousFeatureId, nextFeatureId]);
            } else {
              this.markSelectionRailPanelDirty(rail, "features");
            }
          }
        } else {
          this.updateRailFeatureSelectionAffordances(rail, [previousFeatureId, nextFeatureId]);
        }
      }
      if (!foundRail) {
        this.updateRailFeatureSelectionAffordances(this.contentEl, [previousFeatureId, nextFeatureId]);
      } else if (this.activeTab === "features") {
        // The Features tab keeps its table and its selection bar beside its rail, not in it.
        const featuresMain = this.tabPanelEls.get("features")?.querySelector<HTMLElement>(".molbio-molecular-workbench-features-tab");
        if (featuresMain) this.updateRailFeatureSelectionAffordances(featuresMain, [previousFeatureId, nextFeatureId]);
      }
    }
    this.updateSequenceRestrictionReadout();
    this.updateInspectorRails({ selectionOnly: true });
    this.updateStatusStrip(this.snapshot, undefined, { selectionUpdate: true });
    this.syncLinearMapViewportControls();
    this.paintedFeatureSelectionId = nextFeatureId;
  }

  private updateCircularSelectionAffordances(): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    const selectedFeatureId = this.selectedFeatureIdForSelection();
    const range = this.activeRangeSelection();
    for (const entry of this.circularMapHandles) {
      if (entry.owner.hidden) continue;
      entry.handle.updateSelection(selectedFeatureId, range);
    }
  }

  private updateLinearSelectionAffordances(opts: {
    skipRenderer?: boolean;
    changedFeatureIds?: readonly (string | null)[];
    skipRestriction?: boolean;
  } = {}): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    // Linear-map SVGs and the base-level Sequence pane share the same
    // selection contract, but remain distinct surfaces.
    this.applySchematicSelectionHighlight(plasmid);
    const selectedFeatureId = this.selectedFeatureIdForSelection();
    const selectedRange = this.activeRangeSelection();
    const selectedFeature = this.resolveSelectedFeature(plasmid);
    if (!opts.skipRenderer && this.linearSequenceHostEl && this.linearLayout) {
      if (selectedFeature) {
        this.hydrateFeatureSelectionInLinear(selectedFeature.feature, selectedFeature.index);
      } else if (selectedRange) {
        this.selectRangeInLinearWithoutRangeRewrite(selectedRange, plasmid);
      } else {
        this.clearLinearRendererSelectionForWorkbench();
      }
    }
    this.clearWorkbenchManagedLinearRangeSelection(opts.skipRenderer === true);
    this.updateLinearFeatureSelectionAffordances(selectedFeature?.id ?? null, opts.changedFeatureIds);
    this.updateLinearAnnotationSelectionAffordances(selectedFeature?.feature ?? null, selectedFeature?.index);
    if (!opts.skipRestriction) {
      this.updateLinearRestrictionSelectionAffordances(selectedFeatureId === null ? selectedRange : null);
    }
    const pane = this.linearSequenceHostEl?.closest<HTMLElement>(".molbio-molecular-workbench-linear-pane");
    const rulerHost = pane?.querySelector<HTMLElement>(".molbio-molecular-workbench-linear-ruler") ?? this.contentEl;
    rulerHost.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-ruler-feature[data-feature-id]").forEach((bar) => {
      bar.classList.toggle("is-selected", selectedFeatureId !== null && bar.dataset.featureId === selectedFeatureId);
    });
    const rulers = rulerHost === this.contentEl
      ? Array.from(this.contentEl.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-linear-ruler"))
      : [rulerHost];
    if (selectedFeatureId !== null || selectedRange === null) {
      rulers.forEach((ruler) => this.syncRulerSelectionBars(ruler, []));
      return;
    }
    if (!opts.skipRenderer) {
      this.applyWorkbenchManagedLinearRangeSelection(selectedRange, plasmid);
    }
    const segments = linearRangeSegments(selectedRange, plasmid.length, plasmid.topology);
    rulers.forEach((ruler) => this.syncRulerSelectionBars(ruler, segments));
  }

  private clearLinearRendererSelectionForWorkbench(): void {
    const host = this.linearSequenceHostEl;
    if (!host || !this.linearRendererSelectionApplied) return;
    this.suppressLinearSelectionEvents = true;
    try {
      host.dispatchEvent(new CustomEvent("molbio-clear-selection", { bubbles: false }));
    } finally {
      this.suppressLinearSelectionEvents = false;
      this.linearRendererSelectionApplied = false;
    }
  }

  private clearWorkbenchManagedLinearRangeSelection(preserveRendererSelection = false): void {
    if (this.workbenchSyncedRangeEls.size === 0) return;
    for (const el of this.workbenchSyncedRangeEls) {
      el.classList.remove("molbio-workbench-synced-range");
      if (!preserveRendererSelection) el.classList.remove("molbio-seq-selected");
      delete el.dataset.workbenchSyncedSelection;
    }
    this.workbenchSyncedRangeEls.clear();
  }

  private applyWorkbenchManagedLinearRangeSelection(
    range: WorkbenchSelectedRange,
    plasmid: Plasmid,
  ): void {
    const host = this.linearSequenceHostEl;
    if (!host) return;
    host
      .querySelectorAll<HTMLElement>(".molbio-seq-base-char:not(.molbio-seq-complement-char)[data-range-offset]")
      .forEach((span) => {
        const offset = Number(span.dataset.rangeOffset);
        const bp = this.linearRangeOffsetToBp(offset, plasmid);
        const selected = bp !== null && workbenchRangeContainsBp(range, bp, plasmid.length, plasmid.topology);
        if (!selected) return;
        span.classList.add("molbio-workbench-synced-range", "molbio-seq-selected");
        span.dataset.workbenchSyncedSelection = range.kind;
        this.workbenchSyncedRangeEls.add(span);
      });
  }

  private linearRangeOffsetToBp(offset: number, plasmid: Plasmid): number | null {
    if (!Number.isFinite(offset)) return null;
    const layout = this.linearLayout;
    if (layout) {
      const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
      return rangeOffsetToAbsolutePosition(offset, layout.rangeStart, plasmid.length, isWrappingRange);
    }
    const bp = Math.floor(offset) + 1;
    return bp >= 1 && bp <= plasmid.length ? bp : null;
  }

  private updateLinearFeatureSelectionAffordances(
    featureId: string | null,
    changedFeatureIds?: readonly (string | null)[],
  ): void {
    const host = this.linearSequenceHostEl;
    if (!host) return;
    host
      .querySelectorAll<HTMLElement>(".molbio-seq-feature-box, .molbio-seq-feature-hotspot")
      .forEach((el) => {
        if (changedFeatureIds && !changedFeatureIds.includes(el.dataset.workbenchFeatureId ?? null)) return;
        const selected = featureId !== null && el.dataset.workbenchFeatureId === featureId;
        if (el.classList.contains("molbio-seq-feature-hotspot")) {
          el.classList.remove("is-selected");
          el.removeAttribute("aria-selected");
          if (selected) {
            el.dataset.featureSelected = "true";
          } else {
            delete el.dataset.featureSelected;
          }
          return;
        }
        el.classList.toggle("is-selected", selected);
        el.setAttribute("aria-selected", String(selected));
      });
  }

  private updateLinearAnnotationSelectionAffordances(feature: Feature | null, yamlIndex?: number): void {
    const host = this.linearSequenceHostEl;
    if (!host) return;
    host.querySelectorAll<HTMLElement>(".molbio-seq-annotations-panel").forEach((panel) => {
      const setActiveRow = (panel as unknown as { _setActiveRow?: (feature: Feature | string | null, yamlIndex?: number) => void })._setActiveRow;
      if (typeof setActiveRow === "function") {
        setActiveRow(feature, yamlIndex);
        return;
      }
      panel.querySelectorAll<HTMLElement>(".molbio-seq-annotations-row.is-active").forEach((row) => {
        row.classList.remove("is-active");
        row.setAttribute("aria-selected", "false");
      });
    });
  }

  private updateLinearRestrictionSelectionAffordances(range: WorkbenchSelectedRange | null, scope?: HTMLElement): void {
    const host = scope ?? this.linearSequenceHostEl;
    if (!host) return;
    host.querySelectorAll<HTMLElement>(".molbio-seq-restrict-label").forEach((label) => {
      const selected = range?.kind === "restriction-site" && linearRestrictionLabelMatchesRange(label, range);
      label.classList.toggle("is-selected", selected);
      label.classList.remove("is-highlighted");
      label.classList.toggle("molbio-workbench-synced-restriction", selected);
      label.setAttribute("aria-selected", String(selected));
      label.setAttribute("aria-pressed", String(selected));
    });
    // A selected site folded into "+N more" is marked on its entry in the list, and the
    // chip shows that it holds the selection.
    const foldedSelected = markFoldedRestrictionSelection(
      host,
      (entry) => range?.kind === "restriction-site" && linearRestrictionLabelMatchesRange(entry, range),
    );
    host
      .querySelectorAll<HTMLElement>(
        ".molbio-seq-restrict-cut-region, .molbio-seq-restrict-recognition-region",
      )
      .forEach((region) => {
        const selected = range?.kind === "restriction-site"
          && linearRestrictionRegionMatchesRange(region, range);
        region.classList.toggle("is-selected", selected);
        region.classList.remove("is-highlighted");
        if (selected) region.dataset.restrictSelected = "true";
        else region.removeAttribute("data-restrict-selected");
      });
    // A selection that has just landed on a folded name rebuilds that one row's names,
    // so the site gets its own lane now rather than at the next zoom. The rebuilt row
    // is marked through the scoped call, which never rebuilds.
    if (!scope) {
      for (const entry of foldedSelected) {
        if (entry.isConnected) this.linearPaneHandle?.rebuildRestrictionRowOf?.(entry);
      }
    }
  }

  private updateFeatureVisibilityAffordances(root: HTMLElement = this.contentEl): void {
    root
      .querySelectorAll<HTMLElement | SVGElement>("[data-feature-id], [data-workbench-feature-id]")
      .forEach((el) => {
        const featureId = el.getAttribute("data-workbench-feature-id") ?? el.getAttribute("data-feature-id");
        const hidden = featureId !== null && this.hiddenFeatureIds.has(featureId);
        el.classList.toggle("is-hidden-by-inventory", hidden);
        el.setAttribute("data-feature-visible", hidden ? "false" : "true");
        if (el instanceof HTMLElement && el.matches(".molbio-molecular-workbench-feature-inventory-row")) {
          const visibility = el.querySelector<HTMLButtonElement>(".molbio-molecular-workbench-feature-inventory-visibility");
          if (visibility) {
            const featureName = el
              .querySelector<HTMLElement>(".molbio-molecular-workbench-feature-inventory-name")
              ?.textContent
              ?.trim() || "feature";
            const label = `${hidden ? "Show" : "Hide"} ${featureName}`;
            const pressed = hidden ? "false" : "true";
            if (visibility.getAttribute("aria-pressed") !== pressed) visibility.setAttribute("aria-pressed", pressed);
            if (visibility.getAttribute("aria-label") !== label) visibility.setAttribute("aria-label", label);
            if (visibility.dataset.fullText !== label) visibility.dataset.fullText = label;
            let srLabel = visibility.querySelector<HTMLElement>(":scope > .molbio-sr-only");
            if (srLabel && srLabel.textContent !== label) srLabel.textContent = label;
            const desiredIcon = hidden ? "eye-off" : "eye";
            const hasIcon = visibility.querySelector(":scope > svg") !== null;
            if (visibility.dataset.visibilityIcon !== desiredIcon || !hasIcon) {
              // Obsidian's setIcon appends; visibility sync can run repeatedly as
              // workbench surfaces mount, so clear only the prior icon and retain
              // the referenced screen-reader label.
              visibility.querySelectorAll(":scope > svg").forEach((icon) => icon.remove());
              setIcon(visibility, desiredIcon);
              visibility.dataset.visibilityIcon = desiredIcon;
              // Some Obsidian builds replace the button's children in setIcon()
              // instead of appending. Recreate the accessible label when that
              // happens and never use a detached node as insertBefore's anchor.
              if (!srLabel || srLabel.parentNode !== visibility) {
                srLabel = document.createElement("span");
                srLabel.className = "molbio-sr-only";
                srLabel.textContent = label;
                visibility.appendChild(srLabel);
              }
              const icon = visibility.querySelector(":scope > svg");
              if (icon?.parentNode === visibility && srLabel.parentNode === visibility) {
                visibility.insertBefore(icon, srLabel);
              }
            }
          }
        }
      });
  }

  private applyLinearAnnotationVisibility(detail: WorkbenchFeatureVisibilityChange): void {
    const featureId = this.resolveWorkbenchFeatureIdForVisibilityChange(detail);
    if (!featureId) return;
    if (detail.hidden) {
      this.hiddenFeatureIds.add(featureId);
    } else {
      this.hiddenFeatureIds.delete(featureId);
    }
    this.updateFeatureVisibilityAffordances();
  }

  private resolveWorkbenchFeatureIdForVisibilityChange(detail: WorkbenchFeatureVisibilityChange): string | null {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return null;
    const index = resolveDisplayedFeatureIndex(plasmid.features, detail.feature, detail.yamlIndex);
    return index === null ? null : workbenchFeatureId(plasmid.features[index], index, plasmid.features);
  }

  private updateInspectorRails(opts: { selectionOnly?: boolean } = {}): void {
    if (!this.snapshot) return;
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        // Full source refresh uses renderUtilityRailContent(parent, snapshot);
        // selection-only updates refresh the mounted panels in place.
        this.refreshMountedSelectionRailPanels(rail, this.snapshot!, opts.selectionOnly === true);
      });
  }

  /** Wide-width rail preference, persisted as `rightRail.open` and leaf `rightRailOpen`. */
  private preferredRightRailOpen(): boolean {
    return this.rightRailWideOpen;
  }

  /** The rail preference that applies at the Workbench's current width. */
  private preferredRightRailOpenForLayout(): boolean {
    return resolveWorkbenchRightRailOpen(
      { open: this.rightRailWideOpen, compactOpen: this.rightRailCompactOpen },
      this.workbenchRailLayout,
    );
  }

  private effectiveRightRailOpen(): boolean {
    if (this.focusCanvasRestoreState) return false;
    return this.activeTab === "sanger-msa" && this.sangerRailNarrow
      ? this.sangerRailManuallyOpened
      : this.preferredRightRailOpenForLayout();
  }

  /** Records an explicit open/close as the preference for a width class
   * (the current one by default). Returns true when the preference changed. */
  private rememberRightRailPreference(
    open: boolean,
    layout: WorkbenchRailLayout = this.workbenchRailLayout,
  ): boolean {
    if (layout === "sheet") return false;
    if (layout === "compact") {
      if (this.rightRailCompactOpen === open) return false;
      this.rightRailCompactOpen = open;
      return true;
    }
    if (this.rightRailWideOpen === open) return false;
    this.rightRailWideOpen = open;
    return true;
  }

  /**
   * The Workbench root is the width that matters: the Obsidian sidebars, not
   * the window, decide how much room the canvas has. ResizeObserver callbacks
   * run after layout and before paint, so collapsing or expanding the rail
   * here lands in the same frame as the resize, with no stale frame.
   */
  private observeWorkbenchRootWidth(): void {
    this.workbenchRootResizeObserver?.disconnect();
    this.workbenchRootResizeObserver = null;
    const root = this.contentEl;
    const Observer = root.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry || !root.isConnected) return;
      this.workbenchRootWidthPx = entry.contentRect.width;
      this.syncWorkbenchRailLayout(entry.contentRect.width);
    });
    observer.observe(root);
    this.workbenchRootResizeObserver = observer;
  }

  private syncWorkbenchRailLayout(widthPx: number): void {
    const layout = resolveWorkbenchRailLayout(widthPx);
    if (!layout) return;
    const narrow = widthPx < SANGER_RAIL_AUTO_COLLAPSE_BELOW_PX;
    if (layout === this.workbenchRailLayout && narrow === this.sangerRailNarrow) return;
    this.sangerRailNarrow = narrow;
    if (!narrow) this.sangerRailManuallyOpened = false;
    this.workbenchRailLayout = layout;
    this.contentEl.dataset.workbenchRailLayout = layout === "wide" ? "wide" : "compact";
    this.syncRightRailOpen();
    this.syncSequenceMapCollapsedDom();
  }

  private syncRightRailOpen(): void {
    const open = this.effectiveRightRailOpen();
    if (open === this.rightRailOpen) return;
    if (!this.contentEl.querySelector(".molbio-molecular-workbench-workspace")) {
      // Tabs without the canvas workspace show no rail; the next workspace
      // render reads this state. Never rebuild the Workbench on a resize.
      this.rightRailOpen = open;
      this.updateRightRailToggleButton();
      return;
    }
    this.setRightRailOpen(open, this.snapshot, { persist: false, exitFocusCanvas: false });
  }

  private setFocusCanvasMode(
    active: boolean,
    options: { persist?: boolean; updateDom?: boolean } = {},
  ): void {
    const currentlyActive = this.focusCanvasRestoreState !== null;
    if (active === currentlyActive) return;

    const leftSidebar = this.app.workspace.leftSplit;
    const rightSidebar = this.app.workspace.rightSplit;
    if (active) {
      this.focusCanvasRestoreState = {
        leftSidebarCollapsed: leftSidebar.collapsed === true,
        rightSidebarCollapsed: rightSidebar.collapsed === true,
        leftPx: sidebarWidthPx(leftSidebar),
        rightPx: sidebarWidthPx(rightSidebar),
        suspended: false,
        railLayout: this.workbenchRailLayout,
        rootWidthPx: this.workbenchRootWidthPx,
      };
      this.contentEl.dataset.workbenchFocusCanvas = "true";
      if (!leftSidebar.collapsed) leftSidebar.collapse();
      if (!rightSidebar.collapsed) rightSidebar.collapse();
      this.watchFocusCanvasTabSwitches();
      this.setRightRailOpen(false, this.snapshot, {
        persist: false,
        exitFocusCanvas: false,
      });
    } else {
      const restore = this.focusCanvasRestoreState;
      if (!restore) return;
      this.focusCanvasRestoreState = null;
      this.contentEl.dataset.workbenchFocusCanvas = "false";
      this.unwatchFocusCanvasTabSwitches();

      // A suspended focus canvas has already given the sidebars back.
      if (!restore.suspended) this.restoreFocusCanvasSidebars(restore);
      // Focus canvas widened the Workbench by collapsing the sidebars; the
      // root observer updates the width class once they are back, so this
      // restore and any later correction both read the stored preferences.
      this.setRightRailOpen(this.effectiveRightRailOpen(), this.snapshot, {
        persist: false,
        exitFocusCanvas: false,
      });
    }

    if (options.updateDom !== false) {
      this.updateFocusCanvasToggleButton();
      this.updateRightRailToggleButton();
    }
    if (options.persist !== false) this.persistWorkbenchState();
  }

  private restoreFocusCanvasSidebars(restore: WorkbenchFocusCanvasRestoreState): void {
    const leftSidebar = this.app.workspace.leftSplit;
    const rightSidebar = this.app.workspace.rightSplit;
    if (leftSidebar.collapsed !== restore.leftSidebarCollapsed) {
      if (restore.leftSidebarCollapsed) leftSidebar.collapse();
      else leftSidebar.expand();
    }
    if (rightSidebar.collapsed !== restore.rightSidebarCollapsed) {
      if (restore.rightSidebarCollapsed) rightSidebar.collapse();
      else rightSidebar.expand();
    }
  }

  /**
   * Focus canvas belongs to this tab, but the sidebars it collapses are
   * shared. Give them back while another main-area tab is in front, and
   * collapse them again when this tab returns.
   */
  private watchFocusCanvasTabSwitches(): void {
    const workspace = this.app.workspace;
    if (this.focusCanvasLeafChangeRef || typeof workspace.on !== "function" || typeof workspace.offref !== "function") return;
    this.focusCanvasLeafChangeRef = workspace.on(
      "active-leaf-change",
      (leaf) => this.syncFocusCanvasWithActiveLeaf(leaf),
    );
    this.registerEvent(this.focusCanvasLeafChangeRef);
  }

  private unwatchFocusCanvasTabSwitches(): void {
    if (!this.focusCanvasLeafChangeRef) return;
    this.app.workspace.offref(this.focusCanvasLeafChangeRef);
    this.focusCanvasLeafChangeRef = null;
  }

  private syncFocusCanvasWithActiveLeaf(leaf: WorkspaceLeaf | null): void {
    const restore = this.focusCanvasRestoreState;
    if (!restore || !leaf) return;
    const workspace = this.app.workspace;
    if (leaf === this.leaf) {
      if (!restore.suspended) return;
      // Resume after every other tab has handled this change, so a focus
      // canvas being left gives the sidebars back before this one reads them.
      queueMicrotask(() => {
        if (this.focusCanvasRestoreState !== restore || !restore.suspended) return;
        if (workspace.getActiveViewOfType(MolecularWorkbenchView) !== this) return;
        restore.suspended = false;
        restore.leftSidebarCollapsed = workspace.leftSplit.collapsed === true;
        restore.rightSidebarCollapsed = workspace.rightSplit.collapsed === true;
        restore.leftPx = sidebarWidthPx(workspace.leftSplit);
        restore.rightPx = sidebarWidthPx(workspace.rightSplit);
        restore.railLayout = this.workbenchRailLayout;
        restore.rootWidthPx = this.workbenchRootWidthPx;
        if (!workspace.leftSplit.collapsed) workspace.leftSplit.collapse();
        if (!workspace.rightSplit.collapsed) workspace.rightSplit.collapse();
      });
      return;
    }
    // A sidebar or pop-out leaf does not replace this tab on screen.
    if (restore.suspended || leaf.getRoot() !== workspace.rootSplit) return;
    restore.suspended = true;
    this.restoreFocusCanvasSidebars(restore);
  }

  private setRightRailOpen(
    open: boolean,
    snapshot: WorkbenchSnapshot | null = this.snapshot,
    options: { persist?: boolean; exitFocusCanvas?: boolean; preferenceLayout?: WorkbenchRailLayout } = {},
  ): void {
    const narrowSanger = this.activeTab === "sanger-msa" && this.sangerRailNarrow;
    if (narrowSanger && options.persist !== false) this.sangerRailManuallyOpened = open;
    // Collapsing or expanding the inspector moves the Workbench tabs beneath
    // the stationary pointer. Obsidian's shared tooltip singleton otherwise
    // survives that reflow and can describe the element that used to occupy
    // the pointer position. Clear it before changing geometry so the compact
    // rail never inherits stale hover chrome.
    clearObsidianTooltips();
    let exitedFocusCanvas = false;
    let preferenceLayout = options.preferenceLayout ?? this.workbenchRailLayout;
    if (open && this.focusCanvasRestoreState && options.exitFocusCanvas !== false) {
      preferenceLayout = this.focusCanvasRestoreState.railLayout;
      this.setFocusCanvasMode(false, { persist: false });
      exitedFocusCanvas = true;
    }
    // A persisted request is the user's choice for this width class. Resize
    // and focus-canvas calls pass persist:false and leave both preferences.
    const preferenceChanged = options.persist !== false && !narrowSanger
      && this.rememberRightRailPreference(open, preferenceLayout);
    if (this.rightRailOpen === open) {
      // Exiting focus can restore an already-open rail before this outer
      // request resumes. Still persist any tab change that accompanied the
      // request (for example “Open properties” from the Features inventory).
      if ((exitedFocusCanvas || preferenceChanged) && options.persist !== false) this.persistWorkbenchState();
      return;
    }
    if (!open) this.captureRightRailScrollPositions();
    // Closing the rail by hand under an open form makes its next opening the person's own.
    // A narrow pane that closes it for a while does not.
    if (!open && options.persist !== false && this.inlineFeatureEditorState) this.inlineFeatureEditorState.openedRail = null;
    const focused = this.contentEl.ownerDocument.activeElement as HTMLElement | null;
    this.railOpener = open && focused && this.contentEl.contains(focused) ? focused : null;
    this.rightRailOpen = open;

    let updated = false;
    this.contentEl
      .querySelectorAll<HTMLElement>(".molbio-molecular-workbench-workspace")
      .forEach((workspace) => {
        updated = true;
        const wsWidth = workspace.clientWidth
          || Math.round(workspace.getBoundingClientRect().width || 0)
          || this.workbenchRootWidthPx;
        const renderedRailWidth = this.effectiveRenderedRailWidthPx(wsWidth);
        workspace.dataset.workbenchRail = open ? "open" : "closed";
        workspace.style.setProperty("--molbio-workbench-rail-width", `${renderedRailWidth}px`);
        workspace.style.setProperty("--molbio-workbench-rail-collapsed-width", `${WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH}px`);
        this.applyWorkspaceRailLayout(workspace);

        const split = workspace.querySelector<HTMLElement>(".molbio-molecular-workbench-split-handle");
        if (split) split.hidden = !open;

        // A first paint builds the tab shell late. Collapse the rail before
        // then too, or its tabs lie in a row inside the 48 px strip.
        const rail = workspace.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-rail");
        if (rail) {
          rail.classList.toggle("is-collapsed", !open);
          rail.style.width = open ? `${renderedRailWidth}px` : `${WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH}px`;
        }
        if (rail?.dataset.molbioWorkbenchRail === "tabbed") {
          if (open && snapshot) {
            const shell = this.rightRailShells.get(rail);
            if (shell && shell.getActiveTab() !== this.rightRailActiveTab) {
              this.rememberRightRailScrollPosition(shell, shell.getActiveTab());
              shell.controller.setActive(this.rightRailActiveTab);
            }
            this.applyWorkbenchRightRailLayout(rail);
            this.mountRailPanel(rail, this.rightRailActiveTab, snapshot);
          }
          if (split && open) this.syncWorkspaceSplitGeometry(workspace, split, rail);
        }
      });

    if (options.persist !== false) this.persistWorkbenchState();
    this.updateRightRailToggleButton();
    this.syncSequenceMapCollapsedDom();
    if (!updated && snapshot) this.renderWorkbench(snapshot)?.catch(error => reportViewFailure("Refresh workbench", error));
  }

  /**
   * Closes the rail where it covers the pane as a sheet or a cancelled form had
   * opened it, and returns focus to the control that opened it or, when that is
   * gone, to a header control.
   */
  private closeRailSheet(): void {
    const opener = this.railOpener;
    this.setRightRailOpen(false, this.snapshot);
    const target = [
      opener,
      this.contentEl.querySelector<HTMLElement>('[data-workbench-action="toggle-rail"]'),
      this.contentEl.querySelector<HTMLElement>('[data-workbench-action="header-actions-menu"]'),
    ].find((el) => el?.isConnected && el.getClientRects().length > 0);
    target?.focus({ preventScroll: true });
  }

  /**
   * The width a layout preset has to fit after exiting Focus canvas: the
   * current Workbench width minus the widths of sidebars that will expand.
   */
  private presetWidthPx(): number {
    const r = this.focusCanvasRestoreState;
    if (!r || r.suspended) return this.workbenchRootWidthPx;
    const l = !r.leftSidebarCollapsed && this.app.workspace.leftSplit.collapsed === true;
    const ri = !r.rightSidebarCollapsed && this.app.workspace.rightSplit.collapsed === true;
    if (!l && !ri) return this.workbenchRootWidthPx;
    const sb = (l ? r.leftPx : 0) + (ri ? r.rightPx : 0);
    return sb > 0 && this.workbenchRootWidthPx > 0
      ? Math.max(1, this.workbenchRootWidthPx - sb)
      : (r.rootWidthPx > 0 ? r.rootWidthPx : this.workbenchRootWidthPx);
  }

  /** Leaves Focus canvas for a preset; returns the width class the Workbench goes back to. */
  private leaveFocusCanvasForPreset(): WorkbenchRailLayout {
    const r = this.focusCanvasRestoreState;
    const layout = (r ? resolveWorkbenchRailLayout(this.presetWidthPx()) ?? r.railLayout : null) ?? this.workbenchRailLayout;
    if (r) this.setFocusCanvasMode(false);
    return layout;
  }

  /** Move keyboard focus into the Workbench's active pane without changing tabs. */
  public focusCurrentPane(): boolean {
    const panel = this.tabPanelEls?.get(this.activeTab) ?? null;
    const isSequenceOrMap = this.activeTab === "sequence" || this.activeTab === "map";
    const scope = isSequenceOrMap
      ? (panel?.querySelector<HTMLElement>(`[data-workbench-concurrent-view="${this.activeTab}"]`) ?? panel)
      : (panel?.querySelector<HTMLElement>(".molbio-molecular-workbench-main") ?? panel);

    const preferred: Array<Element | null | undefined> = [];
    if (this.activeTab === "sequence") {
      preferred.push(
        scope?.querySelector<HTMLElement>(".molbio-seq-root"),
        this.linearSequenceHostEl?.querySelector<HTMLElement>(".molbio-seq-root"),
      );
    } else if (this.activeTab === "map") {
      preferred.push(
        scope?.querySelector<SVGElement>("svg.molbio-molecular-workbench-circular-svg"),
        scope?.querySelector<HTMLElement>(".molbio-molecular-workbench-linear-schematic"),
      );
    } else if (this.activeTab === "description") {
      preferred.push(scope?.querySelector<HTMLElement>(".molbio-molecular-workbench-description-editor"));
    }
    for (const candidate of preferred) {
      if (tryFocusElement(candidate)) return true;
    }

    if (scope) {
      if (focusFirstIn(scope)) return true;
      if (!scope.hasAttribute("tabindex")) scope.tabIndex = -1;
      if (tryFocusElement(scope)) return true;
    }
    if (panel && panel !== scope && focusFirstIn(panel, undefined, ".molbio-molecular-workbench-rail")) {
      return true;
    }

    const activeTabBtn = this.contentEl?.querySelector<HTMLElement>(
      `.molbio-molecular-workbench-tab[data-workbench-tab-button="${this.activeTab}"]`,
    );
    return tryFocusElement(activeTabBtn) || tryFocusElement(this.contentEl);
  }

  private openWorkspacePanesMenu(trigger: HTMLButtonElement): void {
    const menu = new Menu();
    menu.setUseNativeMenu?.(false);
    const snapshot = this.snapshot ?? undefined;
    const isSequence = this.activeTab === "sequence";
    // An alignment-only note has no Sequence tab; the Sequence items need one.
    const hasSequenceTab = this.entityTabEntries.some((entry) => entry.id === "sequence");
    const rootWidth = this.workbenchRootWidthPx;
    const minRootForCompanionMap = WORKBENCH_SIDE_BY_SIDE_MIN_PX + WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH;
    const canFitSideMap = rootWidth === 0
      || rootWidth >= minRootForCompanionMap
      || this.syncMapContainerWidthPx >= WORKBENCH_SIDE_BY_SIDE_MIN_PX;
    const focusCanvasActive = this.focusCanvasRestoreState !== null;
    // Presets are judged at the width they produce: below 621 px an open
    // Inspector covers the pane as a sheet instead of sitting beside it.
    const presetWidth = this.presetWidthPx();
    const presetRailLayout = resolveWorkbenchRailLayout(presetWidth);
    const presetFitsSideMap = focusCanvasActive
      ? presetWidth === 0 || presetWidth >= minRootForCompanionMap
      : canFitSideMap;
    const presetFitsInspector = presetRailLayout !== "sheet";
    const canFitAllPanes = presetWidth === 0 || presetWidth >= WORKBENCH_RAIL_COMPACT_BELOW_PX;
    const sideMapVisible = isSequence && canFitSideMap && this.isCompanionMapShownNow();
    const plasmidSidebarOpen = (this.app.workspace.getLeavesOfType?.("molbio-plasmid-view") ?? []).length > 0;

    if (hasSequenceTab) {
      menu.addItem((item) => item
        .setTitle(canFitSideMap ? "Side map" : "Side map (needs wider pane)")
        .setIcon("columns-2")
        .setChecked(sideMapVisible)
        .setDisabled(!canFitSideMap)
        .onClick(() => {
          if (!canFitSideMap) return;
          if (this.activeTab !== "sequence") {
            this.activateWorkbenchTab("sequence", snapshot);
            if (this.rightRailOpen && rootWidth > 0 && rootWidth < WORKBENCH_RAIL_COMPACT_BELOW_PX) {
              this.setRightRailOpen(false, this.snapshot);
            }
            if (this.sequenceMapCollapsed) this.setSequenceMapCollapsed(false);
            return;
          }
          this.syncMapToggleBtnEl?.click();
        }));
    }

    menu.addItem((item) => item
      .setTitle(!this.rightRailOpen && presetRailLayout === "sheet" ? "Inspector (opens as a sheet)" : "Inspector")
      .setIcon("panel-right")
      .setChecked(this.rightRailOpen)
      .onClick(() => {
        this.setRightRailOpen(!this.rightRailOpen, this.snapshot);
      }));

    menu.addItem((item) => item
      .setTitle("Right sidebar plasmid panel")
      .setIcon("sidebar-open")
      .setChecked(plasmidSidebarOpen)
      .onClick(() => {
        const plugins = (this.app as App & {
          plugins?: { plugins?: Record<string, { togglePlasmidSidebarPanel?: (sourceLeaf?: WorkspaceLeaf) => Promise<boolean> }> };
        }).plugins?.plugins;
        const plugin = getMolBioPlugin(plugins);
        if (typeof plugin?.togglePlasmidSidebarPanel === "function") {
          void plugin.togglePlasmidSidebarPanel(this.leaf);
          return;
        }
        const leaves = this.app.workspace.getLeavesOfType("molbio-plasmid-view");
        if (leaves.length > 0) {
          for (const leaf of leaves) leaf.detach();
          returnFocusToWorkbenchLeaf(this.app, this.leaf);
        } else {
          executeWorkbenchCommand(this.app, "open-plasmid-panel", "Unable to open the plasmid panel.", {
            file: this.currentFile,
            workbench: this,
          });
        }
      }));

    menu.addItem((item) => item
      .setTitle(focusCanvasActive ? "Exit focus canvas" : "Focus canvas")
      .setIcon(focusCanvasActive ? "minimize-2" : "maximize-2")
      .setChecked(focusCanvasActive)
      .onClick(() => {
        this.setFocusCanvasMode(!focusCanvasActive);
      }));

    menu.addSeparator();

    for (const tab of MOLECULAR_WORKBENCH_RAIL_TABS) {
      menu.addItem((item) => item
        .setTitle(`Inspector: ${tab.label}`)
        .setIcon(tab.icon)
        .setChecked(this.rightRailOpen && this.rightRailActiveTab === tab.id)
        // The Features section is the Annotate panel; it opens Properties there.
        .setDisabled(tab.id === "features" && this.activeTab === "features")
        .onClick(() => {
          if (tab.id === "features" && this.activeTab === "features") return;
          this.selectWorkbenchRailTab(tab.id, this.snapshot);
        }));
    }

    menu.addSeparator();

    if (hasSequenceTab) {
      menu.addItem((item) => item
        .setTitle(presetFitsSideMap ? "Layout: Sequence + Side map" : "Layout: Sequence + Side map (needs wider pane)")
        .setIcon("columns-2")
        .setDisabled(!presetFitsSideMap)
        .onClick(() => {
          if (!presetFitsSideMap) return;
          const preferenceLayout = this.leaveFocusCanvasForPreset();
          if (this.activeTab !== "sequence") this.activateWorkbenchTab("sequence", snapshot);
          this.setRightRailOpen(false, this.snapshot, { preferenceLayout });
          this.setSequenceMapCollapsed(false);
        }));

      menu.addItem((item) => item
        .setTitle(presetFitsInspector ? "Layout: Sequence + Inspector" : "Layout: Sequence + Inspector (needs wider pane)")
        .setIcon("panel-right")
        .setDisabled(!presetFitsInspector)
        .onClick(() => {
          if (!presetFitsInspector) return;
          const preferenceLayout = this.leaveFocusCanvasForPreset();
          if (this.activeTab !== "sequence") this.activateWorkbenchTab("sequence", snapshot);
          this.setSequenceMapCollapsed(true);
          this.setRightRailOpen(true, this.snapshot, { preferenceLayout });
        }));

      menu.addItem((item) => item
        .setTitle(canFitAllPanes ? "Layout: All panes" : "Layout: All panes (needs wider pane)")
        .setIcon("layout-panel-left")
        .setDisabled(!canFitAllPanes)
        .onClick(() => {
          if (!canFitAllPanes) return;
          const preferenceLayout = this.leaveFocusCanvasForPreset();
          if (this.activeTab !== "sequence") this.activateWorkbenchTab("sequence", snapshot);
          this.setSequenceMapCollapsed(false);
          this.setRightRailOpen(true, this.snapshot, { preferenceLayout });
        }));

      menu.addItem((item) => item
        .setTitle("Layout: Focus sequence")
        .setIcon("maximize-2")
        .onClick(() => {
          if (this.activeTab !== "sequence") this.activateWorkbenchTab("sequence", snapshot);
          this.setSequenceMapCollapsed(true);
          this.setRightRailOpen(false, this.snapshot);
        }));
    }

    menu.addItem((item) => item
      .setTitle("Reset pane layout")
      .setIcon("rotate-ccw")
      .onClick(() => {
        if (this.focusCanvasRestoreState) this.setFocusCanvasMode(false);
        this.sequenceMapRatio = WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT;
        this.rightRailWidthPx = DEFAULT_WORKBENCH_STATE.rightRail.widthPx;
        this.rightRailWideOpen = DEFAULT_WORKBENCH_STATE.rightRail.open;
        this.rightRailCompactOpen = DEFAULT_WORKBENCH_STATE.rightRail.compactOpen;
        const share = `${((1 - this.sequenceMapRatio) * 100).toFixed(2)}%`;
        this.contentEl
          .querySelectorAll<HTMLElement>('[data-workbench-concurrent-canvas="sequence-map"]')
          .forEach((canvas) => canvas.style.setProperty("--molbio-workbench-map-share", share));
        this.setSequenceMapCollapsed(false);
        this.setRightRailOpen(this.effectiveRightRailOpen(), this.snapshot, { persist: false });
        this.syncOpenWorkspaceRailGeometries();
        this.persistWorkbenchState();
        // The saved workspace holds these widths and flags too. It is only
        // rewritten when asked, and no flag above need have changed.
        this.app.workspace.requestSaveLayout?.();
      }));

    this.showHeaderMenu(menu, trigger);
  }

  private selectWorkbenchRailTab(tabId: WorkbenchRightRailTab, snapshot: WorkbenchSnapshot | null): void {
    const target: WorkbenchRightRailTab = tabId === "features" && this.activeTab === "features" ? "properties" : tabId;
    const rails = Array.from(
      this.contentEl.querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]'),
    );
    for (const rail of rails) {
      const shell = this.rightRailShells.get(rail);
      if (shell) this.rememberRightRailScrollPosition(shell, shell.getActiveTab());
    }
    this.lastUserRailTabChoiceAt = Date.now();
    this.rightRailActiveTab = target;
    this.railTabController?.setActive(target);
    if (!this.rightRailOpen) {
      this.setRightRailOpen(true, snapshot ?? this.snapshot);
      return;
    }
    for (const rail of rails) {
      const shell = this.rightRailShells.get(rail);
      if (shell) shell.controller.setActive(target);
      this.applyWorkbenchRightRailLayout(rail);
      if (snapshot ?? this.snapshot) this.mountRailPanel(rail, target, (snapshot ?? this.snapshot)!);
    }
    this.persistWorkbenchState();
  }

  private updateRightRailToggleButton(): void {
    const button = this.contentEl.querySelector<HTMLButtonElement>('[data-workbench-action="toggle-rail"]');
    if (!button) return;
    const label = this.rightRailToggleLabel();
    button.setAttribute("aria-label", label);
    button.setAttribute("data-full-text", label);
    button.setAttribute("aria-expanded", String(this.rightRailOpen));
    button.classList.toggle("is-active", this.rightRailOpen);
    button.dataset.workbenchIcon = "panel-right";
    setTooltip(button, label);
    const icon = button.querySelector<HTMLElement>(".molbio-molecular-workbench-button-icon");
    if (icon) {
      icon.empty();
      setIcon(icon, "panel-right");
    }
  }

  private cancelSyncMapExpandSyncFrame(): void {
    if (this.syncMapExpandSyncFrame !== 0) {
      window.cancelAnimationFrame(this.syncMapExpandSyncFrame);
      this.syncMapExpandSyncFrame = 0;
    }
  }

  private isCompanionMapShownNow(): boolean {
    if (this.sequenceMapCollapsed) return false;
    const mainWidth = this.syncMapContainerWidthPx;
    if (mainWidth > 0) return mainWidth >= WORKBENCH_SIDE_BY_SIDE_MIN_PX;
    const rootWidth = this.workbenchRootWidthPx;
    if (rootWidth > 0 && this.rightRailOpen && rootWidth < WORKBENCH_RAIL_COMPACT_BELOW_PX) {
      return false;
    }
    return true;
  }

  private syncSequenceMapToggleButton(button: HTMLButtonElement): void {
    // A pane with no room for the map beside the bases (even with the
    // Inspector as its strip) keeps the switch in place, inert, and its name
    // says what it needs.
    const unavailable = this.isSideMapTooNarrow();
    const shown = !unavailable && this.isCompanionMapShownNow();
    const label = unavailable ? "Side map (needs wider pane)" : shown ? "Hide side map" : "Show side map";
    const iconName = "columns-2";
    button.toggleClass("is-active", shown);
    button.setAttribute("aria-expanded", String(shown));
    if (unavailable) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
    button.setAttribute("aria-label", label);
    button.setAttribute("data-full-text", label);
    setTooltip(button, label);
    const icon = button.querySelector<HTMLElement>(".molbio-molecular-workbench-button-icon");
    if (icon && (button.dataset.workbenchIcon !== iconName || !icon.firstChild)) {
      icon.empty();
      setIcon(icon, iconName);
    }
    button.dataset.workbenchIcon = iconName;
  }

  /**
   * True while the Workbench cannot show the map beside the bases: Sequence and
   * Map fit either beside an open rail (>= 930px) or with the rail collapsed
   * (>= 728px). A hidden leaf (0px) is never too narrow.
   */
  private isSideMapTooNarrow(): boolean {
    const mainWidth = this.syncMapContainerWidthPx;
    const rootWidth = this.workbenchRootWidthPx;
    const minRootForCompanionMap = WORKBENCH_SIDE_BY_SIDE_MIN_PX + WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH;
    const wideEnough = rootWidth > 0
      ? rootWidth >= minRootForCompanionMap || mainWidth >= WORKBENCH_SIDE_BY_SIDE_MIN_PX
      : (mainWidth > 0 ? mainWidth >= WORKBENCH_SIDE_BY_SIDE_MIN_PX : true);
    return !wideEnough;
  }

  private syncSyncMapToggleAvailability(): void {
    const strip = this.entityTabStripEl;
    if (!strip?.isConnected) return;
    const main = this.concurrentWorkspaceMainEl;
    const sequenceFocusActive = Boolean(
      this.activeTab === "sequence"
      && main?.isConnected
      && main.classList.contains("molbio-molecular-workbench-main--sequence-focus"),
    );
    // Show the companion Map pill whenever Sequence+Map can fit, so opening the
    // inspector on 728-929px panes never makes the Map button vanish. Where
    // they cannot, the strip marks the switch unavailable instead; styles.css
    // shows it dimmed when the tab row has room for it.
    const tooNarrow = this.isSideMapTooNarrow();
    strip.toggleClass("has-sync-map-toggle", sequenceFocusActive && !tooNarrow);
    strip.toggleClass("is-sync-map-unavailable", sequenceFocusActive && tooNarrow);
    const toggle = this.syncMapToggleBtnEl;
    if (toggle && (toggle.getAttribute("aria-disabled") === "true") !== tooNarrow) {
      this.syncSequenceMapToggleButton(toggle);
    }
  }

  private syncSequenceMapCollapsedDom(): void {
    // The retained Sequence/Map workspace and the tab strip each have one
    // owner. Avoid walking every sequence placeholder on each tab switch.
    // A length-only note releases the linear renderer (and its main ref).
    const main = this.concurrentWorkspaceMainEl ?? this.contentEl.querySelector<HTMLElement>(
      `[data-workbench-concurrent-views="sequence,map"]`,
    );
    let activeSyncMapId = "";
    if (main) {
      const collapseActive = this.sequenceMapCollapsed
        && main.classList.contains("molbio-molecular-workbench-main--sequence-focus");
      main.toggleClass("is-sync-map-collapsed", collapseActive);
      const canvas = main.querySelector<HTMLElement>(':scope > [data-workbench-concurrent-canvas="sequence-map"]');
      if (canvas) {
        canvas.toggleClass("is-sync-map-collapsed", collapseActive);
      }
      const paneId = main.querySelector<HTMLElement>(".molbio-molecular-workbench-sync-map-pane")?.id ?? "";
      if (paneId) activeSyncMapId = paneId;
    }
    const toggle = this.syncMapToggleBtnEl;
    if (toggle && (toggle.isConnected || this.contentEl.contains(toggle))) {
      if (activeSyncMapId) toggle.setAttribute("aria-controls", activeSyncMapId);
      this.syncSequenceMapToggleButton(toggle);
    }
    this.syncSyncMapToggleAvailability();
  }

  private scheduleSyncMapExpandRefit(): void {
    this.cancelSyncMapExpandSyncFrame();
    const generation = this.refreshGeneration;
    this.syncMapExpandSyncFrame = window.requestAnimationFrame(() => {
      this.syncMapExpandSyncFrame = 0;
      if (!this.hasOpened || generation !== this.refreshGeneration || this.sequenceMapCollapsed) return;
      const syncMapPane = this.concurrentWorkspaceMainEl?.querySelector<HTMLElement>(
        ".molbio-molecular-workbench-sync-map-pane",
      );
      if (!syncMapPane?.isConnected) return;
      for (const entry of this.circularMapHandles) {
        if (!entry.owner.isConnected || entry.owner.hidden || !syncMapPane.contains(entry.owner)) continue;
        entry.handle.syncToContainerSize?.();
        entry.handle.flushPendingInkRefresh?.();
      }
      for (const surface of this.fullLinearMapSurfaces()) {
        if (!surface.host.isConnected || surface.host.hidden || !syncMapPane.contains(surface.host)) continue;
        if (surface.host.clientWidth <= 0) continue;
        const width = this.measureWorkbenchLinearSchematicWidth(surface.host);
        if (
          Math.abs(width - surface.containerWidth) < 4
          && Math.abs(surface.host.clientHeight - surface.containerHeight) < 22
        ) continue;
        if (surface.resizeRaf !== 0) {
          window.cancelAnimationFrame(surface.resizeRaf);
          surface.resizeRaf = 0;
        }
        this.renderWorkbenchLinearSchematicSurface(surface);
      }
    });
  }

  private setSequenceMapCollapsed(collapsed: boolean, persist = true): void {
    const next = Boolean(collapsed);
    const changed = this.sequenceMapCollapsed !== next;
    clearObsidianTooltips();
    if (next && this.activeTab === "sequence" && this.mapDisplayOpen) {
      const displayButton = this.concurrentWorkspaceMainEl?.querySelector<HTMLButtonElement>(
        ".molbio-molecular-workbench-sync-map-pane .molbio-molecular-workbench-map-display-button",
      ) ?? null;
      if (displayButton) this.setMapDisplayOpen(displayButton, false);
    }
    const focusToggle = (): void => {
      const toggleBtn = this.syncMapToggleBtnEl?.isConnected
        ? this.syncMapToggleBtnEl
        : this.contentEl.querySelector<HTMLButtonElement>('[data-workbench-action="toggle-sync-map"]');
      toggleBtn?.focus({ preventScroll: true });
    };
    const activeEl = this.contentEl.ownerDocument.activeElement;
    const focusedDivider = next
      ? activeEl?.closest<HTMLElement>(".molbio-molecular-workbench-pane-divider") ?? null
      : null;
    if (next) {
      const main = this.concurrentWorkspaceMainEl;
      const syncMapPane = main?.querySelector<HTMLElement>(".molbio-molecular-workbench-sync-map-pane");
      if (syncMapPane && activeEl && syncMapPane.contains(activeEl)) focusToggle();
    }
    this.sequenceMapCollapsed = next;
    this.syncOpenWorkspaceRailGeometries();
    this.syncSequenceMapCollapsedDom();
    // Collapsing can hand the width back to the inspector and take the main
    // pane below the side-by-side breakpoint, which hides the divider too.
    if (
      focusedDivider?.isConnected
      && focusedDivider.ownerDocument.defaultView?.getComputedStyle(focusedDivider).display === "none"
    ) {
      focusToggle();
    }
    if (persist && changed) {
      this.persistWorkbenchState();
      this.app.workspace.requestSaveLayout?.();
    }
    const workspace = this.concurrentWorkspaceMainEl?.closest<HTMLElement>(".molbio-molecular-workbench-workspace")
      ?? this.contentEl.querySelector<HTMLElement>(".molbio-molecular-workbench-workspace--linear");
    if (changed && workspace?.isConnected) {
      workspace.dispatchEvent(new CustomEvent("molbio:pane-resize-end", { bubbles: true }));
    }
    if (!next && changed) {
      this.scheduleSyncMapExpandRefit();
    } else if (next) {
      this.cancelSyncMapExpandSyncFrame();
    }
  }

  private rightRailToggleLabel(): string {
    if (this.focusCanvasRestoreState) return "Show Inspector and exit focus canvas";
    return this.rightRailOpen ? "Hide Inspector" : "Show Inspector";
  }

  private updateFocusCanvasToggleButton(): void {
    const button = this.contentEl.querySelector<HTMLButtonElement>('[data-workbench-action="toggle-focus-canvas"]');
    if (!button) return;
    const active = this.focusCanvasRestoreState !== null;
    const label = active ? "Exit focus canvas" : "Focus canvas";
    button.setAttribute("aria-label", label);
    button.setAttribute("data-full-text", label);
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("is-active", active);
    button.dataset.workbenchIcon = active ? "minimize-2" : "maximize-2";
    const icon = button.querySelector<HTMLElement>(".molbio-molecular-workbench-button-icon");
    if (icon) {
      icon.empty();
      setIcon(icon, active ? "minimize-2" : "maximize-2");
    }
    const copy = button.querySelector<HTMLElement>(".molbio-molecular-workbench-button-label");
    if (copy) copy.setText(label);
  }

  private refreshMountedSelectionRailPanels(rail: HTMLElement, snapshot: WorkbenchSnapshot, selectionOnly = false): void {
    const shell = this.rightRailShells.get(rail);
    const railOpen = this.rightRailOpen && !rail.classList.contains("is-collapsed");
    const visibleTab = shell?.getActiveTab() ?? this.rightRailActiveTab;
    if (this.isRailPanelMounted(rail, "properties")) {
      const panel = shell?.panels.properties;
      if (panel) {
        if (selectionOnly && (!railOpen || visibleTab !== "properties")) {
          this.markSelectionRailPanelDirty(rail, "properties");
        } else {
          this.dirtySelectionRailPanels.get(rail)?.delete("properties");
          if (!this.patchFeaturePropertiesSelection(panel, snapshot)
            && !(selectionOnly && this.patchCaretSelection(panel, snapshot))) {
            const savedScrollTop = shell?.scrollHost.scrollTop ?? 0;
            panel.empty();
            this.renderRailPropertiesPanel(panel, snapshot);
            if (shell && savedScrollTop > 0) shell.scrollHost.scrollTop = savedScrollTop;
          }
        }
      }
    }
    if (this.isRailPanelMounted(rail, "checks")) {
      const panel = shell?.panels.checks;
      if (panel) {
        if (selectionOnly && !railOpen) {
          this.markSelectionRailPanelDirty(rail, "checks");
        } else {
          this.dirtySelectionRailPanels.get(rail)?.delete("checks");
          this.patchChecksSelectionRow(panel);
        }
      }
    }
  }

  private patchFeaturePropertiesSelection(panel: HTMLElement, snapshot: WorkbenchSnapshot): boolean {
    const selected = this.resolveSelectedFeature(snapshot.plasmid);
    if (!selected || !panel.dataset.workbenchInspectorFeatureId || this.inlineFeatureEditorState) return false;
    if (panel.dataset.workbenchInspectorFeatureId === selected.id) return true;
    const summary = panel.querySelector<HTMLElement>(".molbio-molecular-workbench-inspector-summary");
    const grid = panel.querySelector<HTMLElement>(".molbio-molecular-workbench-meta-grid");
    const actions = panel.querySelector<HTMLElement>(".molbio-molecular-workbench-inspector-actions");
    const swatch = summary?.querySelector<HTMLElement>(".molbio-molecular-workbench-inspector-swatch");
    const title = summary?.querySelector<HTMLElement>("h4");
    const detail = summary?.querySelector<HTMLElement>(".molbio-molecular-workbench-inspector-title-copy span");
    if (!summary || !swatch || !title || !detail || !grid || !actions) return false;

    const plasmid = snapshot.plasmid;
    if (!plasmid) return false;
    const model = this.featureInspectorModel(plasmid, selected.feature, selected.index);
    if (swatch.dataset.featureSwatchColor !== model.swatchColor || swatch.dataset.featureSwatchId !== selected.id) {
      this.keyFeatureSwatch(swatch, selected.feature, selected.id, model.swatchColor);
    }
    if (title.textContent !== model.title) title.textContent = model.title;
    this.setInspectorHeadTooltip(title, model.title);
    if (detail.textContent !== model.detail) detail.textContent = model.detail;
    this.patchFeatureInspectorMetadataGrid(grid, model.metadataRows);

    const focusedAction = panel.contains(panel.ownerDocument.activeElement)
      ? panel.ownerDocument.activeElement?.closest?.("button")?.getAttribute("aria-label")
      : null;
    panel.querySelectorAll(".molbio-library-annotation-review").forEach(row => row.remove());
    this.renderLibraryAnnotationReview(panel, snapshot, selected.index);
    panel.appendChild(actions);
    actions.empty();
    this.renderFeatureInspectorActions(actions, snapshot, selected.feature, selected.index, model.sequence);
    this.renderMoreFeatureActions(actions);
    if (focusedAction) {
      Array.from(actions.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.getAttribute("aria-label") === focusedAction)
        ?.focus({ preventScroll: true });
    }
    panel.dataset.workbenchInspectorFeatureId = selected.id;
    const clear = panel.querySelector<HTMLButtonElement>(".molbio-molecular-workbench-inspector-clear");
    if (clear) clear.disabled = false;
    return true;
  }

  /** Caret to caret: rebuild the action row and the "Inside" row only. The cut and feature lists do not change, so they stay mounted. */
  private patchCaretSelection(panel: HTMLElement, snapshot: WorkbenchSnapshot): boolean {
    const plasmid = snapshot.plasmid;
    const range = this.activeRangeSelection();
    if (!plasmid || range?.kind !== "cursor" || this.caretPlasmids.get(panel) !== plasmid || this.inlineFeatureEditorState) return false;
    const dock = ":scope > .molbio-molecular-workbench-inspector-caret > ";
    const actions = panel.querySelector<HTMLElement>(`${dock}.molbio-molecular-workbench-inspector-actions`);
    const inside = panel.querySelector<HTMLElement>(`${dock}[data-caret-inside]`);
    if (!actions || !inside) return false;
    this.patchFeatureInspectorMetadataGrid(inside, [["Inside", this.insideLabel(plasmid, range.startBp)]]);
    actions.empty();
    this.renderRangeActions(actions, snapshot, range);
    return true;
  }

  private patchFeatureInspectorMetadataGrid(grid: HTMLElement, rows: Array<[string, string]>): void {
    const rowsByLabel = new Map<string, HTMLElement>();
    grid.querySelectorAll<HTMLElement>(":scope > .molbio-molecular-workbench-meta-row").forEach((row) => {
      const label = row.querySelector<HTMLElement>(".molbio-molecular-workbench-meta-label")?.textContent ?? "";
      if (label) rowsByLabel.set(label, row);
    });

    const nextRows = rows.map(([label, value]) => {
      let row = rowsByLabel.get(label);
      if (row) {
        rowsByLabel.delete(label);
      } else {
        row = grid.ownerDocument.createElement("div");
        row.className = "molbio-molecular-workbench-meta-row";
        const labelEl = grid.ownerDocument.createElement("span");
        labelEl.className = "molbio-molecular-workbench-meta-label";
        labelEl.textContent = label;
        const valueEl = grid.ownerDocument.createElement("span");
        // A row the patch adds (Notes, Protein) takes the class the first render gives it.
        valueEl.className = `molbio-molecular-workbench-meta-value${label === "Notes" || label === "Protein" ? " is-multiline" : ""}`;
        row.append(labelEl, valueEl);
      }

      const ariaLabel = `${label}: ${value}`;
      if (row.getAttribute("aria-label") !== ariaLabel) row.setAttribute("aria-label", ariaLabel);
      const valueEl = row.querySelector<HTMLElement>(".molbio-molecular-workbench-meta-value");
      if (valueEl && valueEl.textContent !== value) valueEl.textContent = value;
      return row;
    });

    nextRows.forEach((row, index) => {
      const current = grid.children.item(index);
      if (current !== row) grid.insertBefore(row, current);
    });
    while (grid.children.length > nextRows.length) grid.lastElementChild?.remove();
  }

  private activityPathRefreshQueued = false;

  /** A folder rename emits one event per file: refresh the rails once per task. */
  private scheduleActivityPathRefresh(): void {
    if (this.activityPathRefreshQueued) return;
    this.activityPathRefreshQueued = true;
    window.setTimeout(() => {
      this.activityPathRefreshQueued = false;
      if (this.contentEl.isConnected) this.refreshRailsAfterActivityChange();
    }, 0);
  }

  private refreshRailsAfterActivityChange(): void {
    if (!this.snapshot) return;
    if (this.snapshot.file) {
      this.cachedActivityByPath.delete(this.snapshot.file.path);
      this.statusActivity.delete(this.snapshot);
      this.activityReads.delete(this.snapshot);
      this.checksAttention.delete(this.snapshot);
      this.checksLogUnreadable.delete(this.snapshot);
      this.activityGeneration++;
    }
    // Properties is not derived from the activity log, so it stays mounted: redrawing it on a rename or delete
    // anywhere in the vault would dismiss an open inline edit and collapse its expanded lists.
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        if (this.isRailPanelMounted(rail, "activity")) {
          this.mountRailPanel(rail, "activity", this.snapshot!, { force: true, preserveScroll: true });
        }
        if (this.isRailPanelMounted(rail, "comments")) {
          this.mountRailPanel(rail, "comments", this.snapshot!, { force: true, preserveScroll: true });
        }
        if (this.isRailPanelMounted(rail, "checks")) {
          this.mountRailPanel(rail, "checks", this.snapshot!, { force: true, preserveScroll: true });
        }
      });
    this.updateStatusStrip(this.snapshot);
  }

  private isRailPanelMounted(rail: HTMLElement, tab: WorkbenchRightRailTab): boolean {
    return this.mountedRailPanelTabs.get(rail)?.has(tab) === true;
  }

  /**
   * In-place refresh for the identical-block skip path in refreshFromFile.
   * Only surfaces whose content derives from the note OUTSIDE the plasmid
   * block can differ from the live DOM: the activity/comments rails (live
   * activity log), the checks rail (workflow results over that log), the
   * status strip (last-activity chip), and — when the active tab itself
   * renders note bytes — that tab's main panel. Everything plasmid-derived
   * keeps its live DOM nodes: sequence pane, circular map, rulers, minimap,
   * selection, scroll position, zoom, inline feature editor, and rail scroll
   * positions (the force mounts below preserve each rail's scroll offset).
   * Properties/features/tools rails are pure functions of the (identical)
   * plasmid object plus selection, so they are deliberately left mounted.
   */
  private refreshStaleProductBanner(snapshot: WorkbenchSnapshot): void {
    Array.from(this.contentEl.children).find((child) => child.hasAttribute("data-stale-cloning-product"))?.remove();
    const changed = parseSourceFrontmatter(snapshot.source ?? "").frontmatter?.["molbio-stale-product"];
    if (!changed) return;
    const warning = this.contentEl.createDiv({ cls: "molbio-molecular-workbench-parse-warning",
      attr: { role: "alert", "data-stale-cloning-product": "" } });
    const body = warning.createDiv({ cls: "molbio-molecular-workbench-parse-warning-body" });
    body.createEl("strong", { text: "Stale cloning product" });
    body.createSpan({ text: `${String(changed)} changed during save. This product must be re-made before use.` });
    this.contentEl.prepend(warning);
  }

  /** The name the whole-construct Properties says: the construct's stored name, only when the note's title is not it. */
  private wholeConstructStoredName(file: TFile | null | undefined, plasmid: Plasmid): string | null {
    const stored = plasmid.name?.trim() ?? "";
    return file && stored && stored !== this.workbenchNoteTitle(file, plasmid) ? stored : null;
  }

  /**
   * The whole-construct Properties says the construct's stored name only when it differs from the
   * note's title, so a rename changes that one row. The identical-block refresh that follows a rename leaves
   * Properties mounted, so the row is added, changed or taken out here, in place: an open inline editor, the
   * scroll and an expanded list stay as they are. A panel that shows a feature, a range or the editor has no Name row.
   */
  private refreshRailPropertiesName(): void {
    const snapshot = this.snapshot;
    if (!snapshot?.plasmid) return;
    const name = this.wholeConstructStoredName(snapshot.file, snapshot.plasmid);
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        if (!this.isRailPanelMounted(rail, "properties")) return;
        const panel = this.rightRailShells.get(rail)?.panels.properties;
        const summary = panel?.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-inspector-summary.is-entity");
        if (summary) this.setPropertiesNameRow(summary, name);
      });
  }

  private setPropertiesNameRow(summary: HTMLElement, name: string | null): void {
    const next = summary.nextElementSibling;
    let grid = next?.classList.contains("molbio-molecular-workbench-meta-grid") ? next as HTMLElement : null;
    const row = Array.from(grid?.children ?? []).find((child) =>
      child.querySelector(".molbio-molecular-workbench-meta-label")?.textContent === "Name") as HTMLElement | undefined;
    if (!name) {
      row?.remove();
      if (grid && grid.childElementCount === 0) grid.remove();
      return;
    }
    if (row) {
      row.setAttribute("aria-label", `Name: ${name}`);
      const value = row.querySelector<HTMLElement>(".molbio-molecular-workbench-meta-value");
      if (value && value.textContent !== name) value.textContent = name;
      return;
    }
    if (!grid) {
      grid = this.renderMetadataGrid(summary.parentElement!, []);
      summary.after(grid);
    }
    grid.prepend(this.renderMetadataRow(grid, "Name", name));
  }

  private refreshNoteDerivedSurfaces(snapshot: WorkbenchSnapshot): void {
    this.refreshStaleProductBanner(snapshot);
    const cloning = this.contentEl.querySelector<HTMLElement>(".molbio-workbench-cloning");
    if (cloning) this.cloningSourceUpdates?.get(cloning)?.(snapshot.source);
    this.contentEl
      .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
      .forEach((rail) => {
        if (this.isRailPanelMounted(rail, "activity")) {
          this.mountRailPanel(rail, "activity", snapshot, { force: true, preserveScroll: true });
        }
        if (this.isRailPanelMounted(rail, "comments")) {
          this.mountRailPanel(rail, "comments", snapshot, { force: true, preserveScroll: true });
        }
        if (this.isRailPanelMounted(rail, "checks")) {
          this.mountRailPanel(rail, "checks", snapshot, { force: true, preserveScroll: true });
        }
      });
    this.updateStatusStrip(snapshot);
    // Source-derived tab mains go stale when the note changes outside the
    // block (a prose/description/metadata edit, or a new wikilink). Re-mount
    // just the active tab when it is one of those. Cloning refreshes the
    // recorded labels in place so a prose save does not reset its board.
    // Inactive tabs are empty shells that mount lazily with this.snapshot on
    // their next visit, so they self-heal without work here.
    if (
      this.activeTab === "description"
      || this.activeTab === "metadata"
      || this.activeTab === "relevant-items"
      || this.activeTab === "sanger-msa"
    ) {
      // mountWorkbenchTabPanel disposes maps/schematics/split lifecycles but
      // not the MSA renderer: release it first so the re-mount cannot leak or
      // double-mount (renderWorkbench disposes it for the same reason).
      if (this.activeTab === "sanger-msa") this.disposeSangerMsa();
      this.mountWorkbenchTabPanel(this.activeTab, snapshot, this.refreshGeneration, { force: true });
    }
  }

  private updateRailFeatureSelectionAffordances(
    parent: ParentNode = this.contentEl,
    changedIds?: readonly (string | null)[],
  ): void {
    const selectedFeatureId = this.selectedFeatureIdForSelection();
    syncFeatureSelectionRows(parent, selectedFeatureId, changedIds);

    const selectedFeature = this.resolveSelectedFeature(this.snapshot?.plasmid)?.feature ?? null;
    parent
      .querySelectorAll<HTMLElement>('[data-feature-selection-bar="true"]')
      .forEach((bar) => {
        const selected = selectedFeatureId !== null && selectedFeature !== null;
        bar.classList.toggle("is-empty", !selected);
        bar.setAttribute("aria-hidden", String(!selected));
        bar.dataset.featureId = selectedFeatureId ?? "";
        setFeatureSelectionBarCopy(bar, selectedFeature && selectedFeatureId !== null ? {
          featureId: selectedFeatureId,
          name: selectedFeature.name || "Unnamed feature",
          typeLabel: formatFeatureTypeLabel(selectedFeature.type),
        } : null);
        const inspect = bar.querySelector<HTMLButtonElement>(
          ".molbio-molecular-workbench-feature-inventory-inspect",
        );
        if (inspect) {
          inspect.dataset.featureId = selectedFeatureId ?? "";
          inspect.disabled = !selected;
        }
        const edit = bar.querySelector<HTMLButtonElement>(
          ".molbio-molecular-workbench-feature-inventory-edit",
        );
        if (edit) {
          edit.dataset.featureId = selectedFeatureId ?? "";
          edit.disabled = !selected;
        }
      });
  }

  private openInlineFeatureEditorForEdit(
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
  ): void {
    const liveSnapshot = this.currentWorkbenchSnapshot(snapshot);
    if (!liveSnapshot?.file || !liveSnapshot.plasmid) {
      notify.warn("Open a plasmid note before editing features.");
      return;
    }
    const resolved = findFeatureByIdentityForWorkbench(liveSnapshot.plasmid, feature, yamlIndex);
    if (!resolved) {
      notify.warn("This feature changed or disappeared. Select it again before editing.");
      return;
    }
    if (this.selectedFeatureIdForSelection() !== resolved.id) {
      this.applySelectedFeature(resolved.id, { source: "feature-table", syncLinear: false });
    }
    this.beginInlineFeatureEditor(liveSnapshot, {
      editing: {
        yamlIndex: resolved.index,
        feature: resolved.feature,
      },
    });
  }

  private openInlineFeatureEditorForFeatureId(
    featureId: string,
    snapshot: WorkbenchSnapshot,
  ): void {
    const liveSnapshot = this.currentWorkbenchSnapshot(snapshot);
    const selected = liveSnapshot?.plasmid
      ? findSelectedFeature(liveSnapshot.plasmid, featureId)
      : null;
    if (!liveSnapshot || !selected) {
      notify.warn("This feature is no longer available.");
      return;
    }
    this.openInlineFeatureEditorForEdit(liveSnapshot, selected.feature, selected.index);
  }

  private openInlineFeatureEditorForRange(
    snapshot: WorkbenchSnapshot,
    range: WorkbenchSelectedRange,
  ): void {
    this.beginInlineFeatureEditor(snapshot, {
      defaultStart: range.startBp,
      defaultEnd: range.endBp,
    });
  }

  private openInlineFeatureEditorForCreate(snapshot: WorkbenchSnapshot): void {
    this.beginInlineFeatureEditor(snapshot);
  }

  private beginInlineFeatureEditor(
    snapshot: WorkbenchSnapshot,
    options: {
      editing?: { yamlIndex: number; feature: Feature };
      defaultStart?: number;
      defaultEnd?: number;
    } = {},
  ): void {
    const liveSnapshot = this.currentWorkbenchSnapshot(snapshot);
    if (!liveSnapshot?.file || !liveSnapshot.plasmid) {
      notify.warn("Open a plasmid note before adding features.");
      return;
    }
    const editing = options.editing ?? null;
    const draft: FeatureWorkbenchFormState = editing
      ? {
          name: editing.feature.name,
          start: String(editing.feature.start),
          end: String(editing.feature.end),
          strand: editing.feature.strand === -1 ? "-" : editing.feature.strand === 0 ? "0" : "+",
          type: editing.feature.type,
          shape: editing.feature.shape ?? "auto",
          colorOverride: editing.feature.color,
        }
      : {
          name: "",
          start: options.defaultStart == null ? "" : String(options.defaultStart),
          end: options.defaultEnd == null ? "" : String(options.defaultEnd),
          strand: "+",
          type: "CDS",
          shape: "auto",
          colorOverride: undefined,
        };

    this.inlineFeatureEditorState = {
      sessionId: ++this.inlineFeatureEditorSessionId,
      mode: editing ? "edit" : "add",
      filePath: liveSnapshot.file.path,
      selectionAnchor: this.inlineFeatureEditorSelectionKey(),
      draft,
      appearanceOpen: Boolean(draft.colorOverride || (draft.shape && draft.shape !== "auto")),
      editing,
      saving: false,
      openedRail: editing || this.focusCanvasRestoreState ? null
        : this.rightRailOpen ? this.inlineFeatureEditorState?.openedRail ?? null : this.workbenchRailLayout,
    };
    this.showPropertiesRail(liveSnapshot, { forceMount: true, scrollToTop: true });
  }

  private currentWorkbenchSnapshot(snapshot: WorkbenchSnapshot): WorkbenchSnapshot | null {
    const current = this.snapshot?.file?.path === snapshot.file?.path
      ? this.snapshot
      : snapshot;
    if (!current) return null;
    return current.file?.path === this.currentFile?.path ? current : null;
  }

  private renderInlineFeatureEditor(
    parent: HTMLElement,
    snapshot: WorkbenchSnapshot,
    editor: WorkbenchInlineFeatureEditorState,
  ): void {
    const plasmid = snapshot.plasmid;
    const file = snapshot.file;
    if (!plasmid || !file || editor.filePath !== file.path) {
      this.resetInlineFeatureEditor();
      return;
    }
    const renderGeneration = ++this.inlineFeatureEditorRenderGeneration;

    const headingId = `molbio-workbench-inline-feature-title-${editor.sessionId}`;
    const statusId = `molbio-workbench-inline-feature-status-${editor.sessionId}`;
    const form = parent.createEl("form", {
      cls: "molbio-molecular-workbench-inline-feature-editor",
      attr: {
        "aria-labelledby": headingId,
        "aria-describedby": statusId,
        "data-feature-editor-mode": editor.mode,
        novalidate: "",
      },
    });
    form.setAttribute("aria-busy", String(editor.saving));
    const header = form.createDiv({ cls: "molbio-molecular-workbench-inline-feature-header" });
    const titleWrap = header.createDiv({ cls: "molbio-molecular-workbench-inline-feature-title" });
    setIcon(titleWrap.createSpan({ cls: "molbio-molecular-workbench-inline-feature-icon" }), editor.mode === "edit" ? "pencil" : "plus-square");
    const titleCopy = titleWrap.createDiv();
    titleCopy.createEl("h4", {
      text: editor.mode === "edit" ? "Edit feature" : "Add feature",
      attr: { id: headingId },
    });


    const handle = renderFeatureWorkbenchForm(form, editor.draft, {
      plasmidLength: plasmid.length,
      hint: `${file.basename} · ${plasmid.length.toLocaleString()} bp`,
      titleIdPrefix: `molbio-workbench-inline-feature-${editor.sessionId}`,
      allowCircularWrapEnd: plasmid.topology === "circular",
      compact: true,
      appearanceOpen: editor.appearanceOpen,
      onAppearanceToggle: (open) => {
        if (this.inlineFeatureEditorState?.sessionId === editor.sessionId) {
          this.inlineFeatureEditorState.appearanceOpen = open;
        }
      },
    });
    this.inlineFeatureEditorFormHandle = handle;

    const status = form.createDiv({
      cls: "molbio-feature-workbench-status molbio-molecular-workbench-inline-feature-status",
      attr: {
        id: statusId,
        role: "status",
        "aria-live": "polite",
      },
    });
    this.inlineFeatureEditorStatusEl = status;
    setInlineStatus(status, "Enter saves from text fields · Cmd/Ctrl+Enter saves anywhere · Esc cancels.");

    const footer = form.createDiv({ cls: "molbio-feature-workbench-footer molbio-molecular-workbench-inline-feature-footer" });
    const cancel = this.renderToolbarButton(footer, "Cancel", "x", () => {
      this.cancelInlineFeatureEditor();
    });
    cancel.type = "button";
    cancel.disabled = editor.saving;
    this.inlineFeatureEditorCancelButton = cancel;
    const save = this.renderToolbarButton(
      footer,
      editor.mode === "edit" ? "Save changes" : "Add feature",
      "check",
      () => {
        this.syncInlineFeatureEditorDraft(handle, editor);
        void this.saveInlineFeatureEditor(editor.sessionId);
      },
      { primary: true },
    );
    save.type = "submit";
    save.disabled = editor.saving;
    this.inlineFeatureEditorSaveButton = save;

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.syncInlineFeatureEditorDraft(handle, editor);
      void this.saveInlineFeatureEditor(editor.sessionId);
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing && !editor.saving) {
        event.preventDefault();
        event.stopPropagation();
        this.cancelInlineFeatureEditor();
        return;
      }
      if (
        event.key === "Enter"
        && (event.metaKey || event.ctrlKey)
        && !event.altKey
        && !event.shiftKey
        && !event.isComposing
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.syncInlineFeatureEditorDraft(handle, editor);
        void this.saveInlineFeatureEditor(editor.sessionId);
      }
    }, { capture: true });

    const isCoarsePointer = typeof window !== "undefined"
      && window.matchMedia?.("(pointer: coarse)")?.matches;
    if (!editor.saving && !isCoarsePointer) {
      window.requestAnimationFrame(() => {
        if (
          this.inlineFeatureEditorState?.sessionId !== editor.sessionId
          || this.inlineFeatureEditorRenderGeneration !== renderGeneration
          || this.inlineFeatureEditorFormHandle !== handle
          || !handle.nameInput.isConnected
        ) return;
        handle.nameInput.focus({ preventScroll: true });
        if (editor.mode === "edit") handle.nameInput.select();
      });
    }
  }

  private syncInlineFeatureEditorDraft(
    form: FeatureWorkbenchFormHandle,
    editor: WorkbenchInlineFeatureEditorState,
  ): void {
    editor.draft.name = form.nameInput.value;
    editor.draft.start = form.startInput.value;
    editor.draft.end = form.endInput.value;
  }

  private async saveInlineFeatureEditor(sessionId: number): Promise<void> {
    const editor = this.inlineFeatureEditorState;
    const snapshot = this.snapshot;
    if (
      !editor
      || editor.sessionId !== sessionId
      || editor.saving
      || !snapshot?.file
      || !snapshot.plasmid
      || snapshot.file.path !== editor.filePath
    ) return;

    this.clearInlineFeatureEditorValidation();
    editor.saving = true;
    this.setInlineFeatureEditorBusy(true);
    const session = this.directFeatureMutationSession;
    const focusGuard = this.watchFeatureMutationFocus();
    setInlineStatus(this.inlineFeatureEditorStatusEl, "Saving feature…");
    const reservation = reserveUndoOrder(snapshot.file);
    try {
      await reservation.ready;
      await afterFirstPaint();
      if (
        this.inlineFeatureEditorState?.sessionId !== sessionId
        || this.snapshot?.file?.path !== editor.filePath
      ) {
        if (this.inlineFeatureEditorState?.sessionId === sessionId) {
          editor.saving = false;
          this.setInlineFeatureEditorBusy(false);
          setInlineStatus(this.inlineFeatureEditorStatusEl, "The plasmid changed. Review this feature and save again.");
        }
        return;
      }
      const outcome = await saveFeatureWorkbenchMutation({
        app: this.app,
        file: snapshot.file,
        plasmidLength: snapshot.plasmid.length,
        topology: snapshot.plasmid.topology,
        draft: editor.draft,
        editing: editor.editing ?? undefined,
        canStartCommit: () => this.inlineFeatureEditorState?.sessionId === sessionId
          && this.isCurrentDirectFeatureMutationSession(session, editor.filePath),
      });
      if (outcome.status === "cancelled") {
        if (this.inlineFeatureEditorState?.sessionId === sessionId) {
          editor.saving = false;
          this.setInlineFeatureEditorBusy(false);
          // Nothing changed: close quietly, as Cancel does and as the
          // standalone editor does for an untouched form.
          if (outcome.unchanged) this.cancelInlineFeatureEditor();
          else setInlineStatus(this.inlineFeatureEditorStatusEl, "Save cancelled. No feature was changed.");
        }
        return;
      }

      if (this.inlineFeatureEditorState?.sessionId === sessionId) {
        this.resetInlineFeatureEditor();
      }
      notify.ok(
        outcome.result.mode === "edit"
          ? `Updated feature "${outcome.result.name}"`
          : `Added feature "${outcome.result.name}"`,
      );
      await this.handleWorkbenchFeatureSaved(snapshot.file, outcome.result, session, focusGuard);
      if (this.isCurrentDirectFeatureMutationSession(session, snapshot.file.path) && (editor.mode === "add" || this.activeTab !== "features")) {
        await this.restoreSequenceEditorFocus({ focusOwner: null, focusGuard });
      }
    } catch (err) {
      if (this.inlineFeatureEditorState?.sessionId !== sessionId) {
        notify.error(`${editor.mode === "edit" ? "Update" : "Add"} feature`, err);
        return;
      }
      editor.saving = false;
      this.setInlineFeatureEditorBusy(false);
      if (err instanceof FeatureSaveValidationError) {
        this.showInlineFeatureEditorValidation(err);
      } else {
        setInlineStatus(this.inlineFeatureEditorStatusEl, "Could not save this feature.", { error: true });
        notify.error(`${editor.mode === "edit" ? "Update" : "Add"} feature`, err);
      }
    } finally {
      reservation.release();
      focusGuard.stop();
    }
  }

  private watchFeatureMutationFocus() {
    const host = this.contentEl;
    // The editor's heading id names its session, so a form the rail redraws still counts as the editor.
    const form = ".molbio-molecular-workbench-inline-feature-editor";
    const editorId = host?.querySelector(form)?.getAttribute("aria-labelledby");
    const guard = { moved: false, stop: () => {
      host?.removeEventListener("focusin", onFocus, true);
      host?.removeEventListener("pointerdown", onFocus, true);
    } };
    const onFocus = (event: Event): void => {
      const target = event.target;
      if (target instanceof Element
        && !this.linearSequenceHostEl?.contains(target)
        && !(editorId && target.closest(form)?.getAttribute("aria-labelledby") === editorId)) guard.moved = true;
    };
    host?.addEventListener("focusin", onFocus, true);
    host?.addEventListener("pointerdown", onFocus, true);
    return guard;
  }

  private showInlineFeatureEditorValidation(error: FeatureSaveValidationError): void {
    const input = error.field === "name"
      ? this.inlineFeatureEditorFormHandle?.nameInput
      : error.field === "start"
        ? this.inlineFeatureEditorFormHandle?.startInput
        : this.inlineFeatureEditorFormHandle?.endInput;
    setInlineStatus(this.inlineFeatureEditorStatusEl, error.message, { error: true });
    this.inlineFeatureEditorFormHandle?.markBadCoordinates();
    input?.setAttribute("aria-invalid", "true");
    if (this.inlineFeatureEditorStatusEl?.id) {
      input?.setAttribute("aria-describedby", this.inlineFeatureEditorStatusEl.id);
    }
    input?.focus();
    input?.select();
    notify.warn(error.message);
  }

  private clearInlineFeatureEditorValidation(): void {
    const inputs = [
      this.inlineFeatureEditorFormHandle?.nameInput,
      this.inlineFeatureEditorFormHandle?.startInput,
      this.inlineFeatureEditorFormHandle?.endInput,
    ];
    for (const input of inputs) {
      input?.removeAttribute("aria-describedby");
      if (input === this.inlineFeatureEditorFormHandle?.nameInput) {
        input?.removeAttribute("aria-invalid");
      }
    }
  }

  private setInlineFeatureEditorBusy(busy: boolean): void {
    if (this.inlineFeatureEditorSaveButton) this.inlineFeatureEditorSaveButton.disabled = busy;
    if (this.inlineFeatureEditorCancelButton) this.inlineFeatureEditorCancelButton.disabled = busy;
    this.inlineFeatureEditorSaveButton
      ?.closest<HTMLElement>(".molbio-molecular-workbench-inline-feature-editor")
      ?.setAttribute("aria-busy", String(busy));
  }

  private cancelInlineFeatureEditor(): void {
    if (this.inlineFeatureEditorState?.saving) return;
    // A cancelled add returns to the sequence; an edit returns to its Properties rail.
    const toSequence = this.inlineFeatureEditorState?.mode === "add" && isSequenceMapWorkbenchTab(this.activeTab);
    const closeRail = this.inlineFeatureEditorState?.openedRail === this.workbenchRailLayout;
    this.resetInlineFeatureEditor();
    const snapshot = this.snapshot;
    if (!snapshot) return;
    if (closeRail) {
      // A rail that only the form opened gives the bases their width back. Its
      // Properties are drawn when it next opens. The wider bases may be drawn anew,
      // so the focus stays with the control that opened the form or in the header.
      this.contentEl
        .querySelectorAll<HTMLElement>('.molbio-molecular-workbench-rail[data-molbio-workbench-rail="tabbed"]')
        .forEach((rail) => {
          this.rightRailShells.get(rail)?.panels.properties.empty();
          this.mountedRailPanelTabs.get(rail)?.delete("properties");
        });
      this.closeRailSheet();
      return;
    }
    this.showPropertiesRail(snapshot, { forceMount: true });
    if (this.workbenchRailLayout === "sheet") {
      // The sheet still covers the bases. Its active Properties tab stays
      // available even when there is no selection to clear.
      this.tabPanelEls.get(this.activeTab)
        ?.querySelector<HTMLButtonElement>('.molbio-molecular-workbench-rail-tab[aria-selected="true"]')
        ?.focus({ preventScroll: true });
      return;
    }
    if (toSequence) { void this.restoreSequenceEditorFocus(); return; }
    window.requestAnimationFrame(() => {
      this.contentEl
        .querySelector<HTMLButtonElement>('.molbio-molecular-workbench-rail-panel[data-workbench-rail-tab="properties"] button')
        ?.focus({ preventScroll: true });
    });
  }

  private resetInlineFeatureEditor(): void {
    this.inlineFeatureEditorState = null;
    this.inlineFeatureEditorRenderGeneration += 1;
    this.inlineFeatureEditorFormHandle = null;
    this.inlineFeatureEditorStatusEl = null;
    this.inlineFeatureEditorSaveButton = null;
    this.inlineFeatureEditorCancelButton = null;
  }

  private inlineFeatureEditorSelectionKey(
    selection: WorkbenchSelectionContract | null = this.selection,
    filePath: string | null = this.currentFile?.path ?? this.snapshot?.file?.path ?? null,
  ): string {
    if (!filePath) return "none";
    if (!selection) return `none:${filePath}`;
    if (selection.kind === "feature") {
      return `feature:${selection.filePath}:${selection.featureId}`;
    }
    const range = selection.range;
    return [
      "range",
      selection.filePath,
      range.startBp,
      range.endBp,
      range.strand,
      range.kind,
      range.restrictId ?? "",
    ].join(":");
  }

  /**
   * A rename does not redraw Properties, so an open inline edit stays and must follow its note. Its draft names the
   * file it saves into and the selection it belongs to; both would still hold the old path, and Save would return silently.
   */
  private rebindInlineFeatureEditorToRenamedNote(oldPath: string, renamed: TFile): void {
    const editor = this.inlineFeatureEditorState;
    if (!editor || editor.filePath !== oldPath) return;
    const newPath = renamed.path;
    if (this.selection?.filePath === oldPath) this.selection = { ...this.selection, filePath: newPath };
    editor.filePath = newPath;
    editor.selectionAnchor = this.inlineFeatureEditorSelectionKey(this.selection, newPath);
    // The form names the note it saves into above its fields: it says the new name, not the one it opened under.
    // Every mounted form of this editor says it (opened from Features, it can sit in the visible and the retained Properties rail).
    const length = this.snapshot?.plasmid?.length;
    if (length != null) {
      this.contentEl.querySelectorAll<HTMLElement>(".molbio-molecular-workbench-inline-feature-editor .molbio-feature-workbench-hint")
        .forEach((hint) => { hint.textContent = `${renamed.basename} · ${length.toLocaleString()} bp`; });
    }
  }

  private resetInlineFeatureEditorForSelection(
    nextSelection: WorkbenchSelectionContract | null,
    filePath: string | null,
  ): void {
    const editor = this.inlineFeatureEditorState;
    if (!editor) return;
    if (editor.selectionAnchor !== this.inlineFeatureEditorSelectionKey(nextSelection, filePath)) {
      this.resetInlineFeatureEditor();
    }
  }

  private getFeatureUndoStack(): FeatureUndoStack | null {
    if (this.injectedFeatureUndoStack) return this.injectedFeatureUndoStack;
    const plugin = getMolBioPlugin<{ featureUndoStack?: FeatureUndoStack }>((this.app as any).plugins?.plugins);
    return plugin?.featureUndoStack ?? null;
  }

  private async handleWorkbenchSequenceEdit(
    snapshot: WorkbenchSnapshot,
    request: SequenceEditRequest,
    typingRun?: object,
    selectionGeneration = this.sequenceSelectionGeneration,
    reserved?: ReturnType<typeof reserveUndoOrder>,
  ): Promise<void> {
    if (!typingRun) this.endSequenceTypingRun();
    const file = snapshot.file;
    if (!file) throw new Error("Open a plasmid note before editing its sequence.");
    if (!snapshot.revision) {
      throw new Error("Reload the plasmid note before editing its sequence.");
    }
    if (this.currentFile?.path !== file.path || this.snapshot !== snapshot) {
      throw new WorkbenchSequenceEditConflictError(
        file.path,
        snapshot.revision,
        this.snapshot?.revision ?? null,
      );
    }

    const expectedRevision = snapshot.revision;
    const mutationSession = this.directFeatureMutationSession;
    const sequenceScrollTop = this.captureSequenceEditorScrollTop();
    let readingAnchor: SequenceReadingAnchor | null = null;
    const focusOwnerAtStart = this.viewDocument().activeElement;
    const captureKeyboard = request.cursorEdit && this.beginSequenceKeyboardCapture(file.path);
    const writePath = file.path;
    const reservation = reserved ?? reserveUndoOrder(file);
    await reservation.ready;
    this.beginWorkbenchWrite(writePath);
    try {
      const committed = await commitSequenceEditWithRevision(
        this.app,
        file,
        expectedRevision,
        request,
      );
      if (!committed) {
        // Replacing a base with itself still advances a text-edit caret.
        if (request.cursorEdit && request.cursorAfter && this.snapshot === snapshot) {
          const range: WorkbenchSelectedRange = {
            startBp: request.cursorAfter, endBp: request.cursorAfter,
            kind: "cursor", strand: "both", source: "sequence",
          };
          this.sequenceKeyboardContinuation = { generation: selectionGeneration, range };
          if (selectionGeneration === this.sequenceSelectionGeneration) {
            this.applySelectedRange(range, { syncLinear: false, sequenceEdit: true });
          }
        }
        return;
      }
      const result = committed.preview;
      notify.edits(result.notices, file.path, result.nextPlasmid);
      if (result.multipartChanges?.notices.length) notify.ok(result.multipartChanges.notices.join(" "));
      const pinDelta = followPinsThroughEdits(this.app, file.path, [result], snapshot.plasmid?.features, Boolean(typingRun));
      const { beforeBlock, afterBlock } = committed;
      const postSelection = request.cursorEdit && (request.cursorAfter || request.absStart <= request.absEnd)
        ? (() => {
          const cursor = request.cursorAfter ?? (request.intent === "insert-before"
            ? request.absStart + 1
            : request.intent === "insert-after"
              ? request.absEnd + 1
              : request.absStart);
          const position = Math.max(1, Math.min(result.nextPlasmid.length + 1, cursor));
          return { absStart: position, absEnd: position };
        })()
        : result.postSelection;

      const span = `${result.request.absStart}..${result.request.absEnd}`;
      const insertSpan = result.request.absStart === result.request.absEnd ? `${result.request.absStart}` : span;
      const operation = result.request.intent === "reverse-complement-range"
        ? `Reverse-complement sequence ${span}`
        : result.request.intent === "replace"
          ? `Replace sequence ${span}`
          : result.request.intent === "insert-before"
            ? `Insert sequence before ${insertSpan}`
            : result.request.intent === "insert-after"
              ? `Insert sequence after ${insertSpan}`
              : `Delete sequence ${span}`;
      const replacedSequence = request.intent === "replace" && snapshot.plasmid?.sequence
        ? request.absStart <= request.absEnd
          ? snapshot.plasmid.sequence.slice(request.absStart - 1, request.absEnd)
          : snapshot.plasmid.sequence.slice(request.absStart - 1) + snapshot.plasmid.sequence.slice(0, request.absEnd)
        : undefined;
      const typedSequence = typingRun
        ? { bases: result.request.replacement ?? "", start: result.request.intent === "insert-after" ? result.request.absEnd + 1 : result.request.absStart,
          replaced: replacedSequence, end: request.absEnd }
        : undefined;
      const undoEntry = {
        description: typedSequence ? describeTypedSequence(typedSequence)
          : replacedSequence && replacedSequence.length > 1
            ? describeTypedSequence({ bases: result.request.replacement ?? "", start: request.absStart, end: request.absEnd, replaced: replacedSequence })
            : operation,
        typedSequence,
        carets: [request.intent === "insert-before" ? request.absStart : request.absEnd + 1,
          (postSelection?.absEnd ?? request.absStart) + ((request.replacement || request.intent === "reverse-complement-range") && !request.cursorEdit ? 1 : 0)],  // a redone reverse complement ends after its range, as its undo does
        snapshot: beforeBlock,
        expectedSnapshot: afterBlock,
        sequenceSourceSnapshot: committed.beforeSource,
        expectedSequenceAnchors: sequenceEditAnchorsFingerprint(committed.afterSource),
        ...(pinDelta ? { pinDelta } : {}),
        timestamp: new Date().toISOString(),
      };
      this.getFeatureUndoStack()?.push(file.path, undoEntry, typingRun);
      // Typing runs stay quiet; other edits say what changed and offer Undo.
      // An older notice's Undo would now undo this edit, so it goes.
      this.sequenceEditUndoNotice?.hide();
      this.sequenceEditUndoNotice = null;
      if (!typingRun && !request.cursorEdit && this.getFeatureUndoStack()) {
        const at = result.request.absStart === result.request.absEnd ? `base ${result.request.absStart}` : span;
        this.offerSequenceEditUndo(file, undoEntry, `${result.request.intent === "reverse-complement-range" ? "Reverse-complemented"
          : result.request.intent === "replace" ? "Replaced"
            : result.request.intent === "delete" ? "Deleted"
              : `Inserted bases ${result.request.intent === "insert-before" ? "before" : "after"}`} ${at}.`);
      }

      // Sequence and provenance are committed together. Re-attest the biological
      // block from authoritative bytes before refreshing and binding selection.
      if (!this.isCurrentDirectFeatureMutationSession(mutationSession, file.path)) return;
      let postActivitySource: string;
      try {
        postActivitySource = await this.app.vault.read(file);
        if (!this.isCurrentDirectFeatureMutationSession(mutationSession, file.path)) return;
        if (extractPlasmidBlockBody(postActivitySource) !== committed.afterBlock) return;
      } catch {
        return;
      }
      const postActivityRevision = computeVaultRevision(postActivitySource);
      this.noteWorkbenchWriteRevision(file.path, postActivitySource);
      // A completed save may advance its own caret, never a newer user selection.
      if (selectionGeneration === this.sequenceSelectionGeneration) {
        if (postSelection) {
          this.mapSelectionPaintGeneration++;
          this.resetInlineFeatureEditorForSelection(null, file.path);
          this.selection = null;
          this.pendingPersistedFeatureId = null;
          this.pendingLinearReveal = null;
          this.statusMetrics = { ...this.statusMetrics, selectedText: "none" };
        } else {
          this.clearWorkbenchSelection({ syncLinear: false, sequenceEdit: true });
        }
      }
      if (request.intent === "delete" && !request.cursorEdit) {
        readingAnchor = this.captureSequenceReadingAnchor();
        if (readingAnchor) {
          // Follow the same bases when a deletion precedes the reader. A
          // deleted anchor falls back to the surviving base at the cut.
          readingAnchor.bp = Math.max(1, Math.min(result.nextPlasmid.length,
            remapSequenceAnchor(result, readingAnchor.bp)));
        }
        // Reuse feature-delete's synchronous row painting and reading hold.
        this.pendingSequenceReadingAnchor = readingAnchor;
      }
      await this.refreshFromFile(file, false, { filePath: file.path, source: postActivitySource });
      if (
        postSelection
        && this.currentFile?.path === file.path
        && this.directFeatureMutationSession === mutationSession
        && this.snapshot?.revision === postActivityRevision
      ) {
        const range: WorkbenchSelectedRange = {
          startBp: postSelection.absStart,
          endBp: postSelection.absEnd,
          strand: "both",
          source: "sequence",
          kind: request.cursorEdit || !result.request.replacement ? "cursor" : "range",
          label: "Edited sequence",
        };
        // Buffered keys retain their selection generation even when the user
        // has moved elsewhere. Only keys in this run consume this continuation.
        this.sequenceKeyboardContinuation = {
          generation: selectionGeneration,
          range,
        };
        if (selectionGeneration !== this.sequenceSelectionGeneration) return;
        this.applySelectedRange(range, { syncLinear: false, sequenceEdit: true });
      }
    } finally {
      reservation.release();
      if (this.pendingSequenceReadingAnchor === readingAnchor) this.pendingSequenceReadingAnchor = null;
      await this.finishWorkbenchWrite(file, writePath);
      this.syncSequenceHistoryButtons();
      if (this.isCurrentDirectFeatureMutationSession(mutationSession, file.path)) {
        // The biological hold owns scrolling after a range deletion; replaying
        // the old pixel offset here would move the reader again after paint.
        await this.restoreSequenceEditorFocus({ scrollTop: readingAnchor ? undefined : sequenceScrollTop, focusOwner: focusOwnerAtStart });
      }
      if (captureKeyboard) {
        this.sequenceEditWriteInFlight = false;
        await this.restoreSequenceKeyboardInput(file.path);
        this.scheduleSequenceKeyboardCaptureStop();
      }
    }
  }

  private async handleWorkbenchFeatureSaved(
    file: TFile,
    result: FeatureSaveResult,
    session: number,
    focusGuard: { moved: boolean },
  ): Promise<void> {
    if (result.undoSnapshot !== result.undoExpectedSnapshot) {
      this.getFeatureUndoStack()?.push(file.path, {
        description: workbenchFeatureUndoDescription(result),
        snapshot: result.undoSnapshot,
        expectedSnapshot: result.undoExpectedSnapshot,
        featureEditYamlIndex: result.yamlIndex,
        ...followPinsThroughFeatureBlock(this.app, file.path, result.undoExpectedSnapshot, result.undoSnapshot),
        timestamp: new Date().toISOString(),
      });
    }
    await logActivity(
      this.app,
      file,
      result.mode === "add" ? "add-feature" : "edit-feature",
      workbenchFeatureActivityDetail(result),
      "user",
    );
    if (!this.isCurrentDirectFeatureMutationSession(session, file.path)) return;
    await this.refreshFromFile(file);
    if (!this.isCurrentDirectFeatureMutationSession(session, file.path)) return;
    this.selectSavedWorkbenchFeature(result);
    if (this.activeTab === "features") {
      const row = this.contentEl.querySelector<HTMLElement>('.molbio-molecular-workbench-feature-inventory-row[aria-selected="true"]');
      if (row) {
        row.tabIndex = -1;
        const doc = this.contentEl.ownerDocument, active = doc.activeElement;
        if (!focusGuard.moved && !(active?.isConnected && active !== doc.body && !this.contentEl.contains(active))) row.focus({ preventScroll: true });
      }
    }
  }

  private async handleDuplicateWorkbenchFeature(
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
  ): Promise<void> {
    const file = snapshot.file;
    if (!file || !snapshot.plasmid) {
      notify.warn("Open a plasmid note before duplicating features.");
      return;
    }

    const session = this.directFeatureMutationSession;
    const copyId = createMolBioId("mbf");
    let copied: Feature = feature;
    let undoSnapshot: string | null = null;
    let undoExpectedSnapshot: string | null = null;

    const reservation = reserveUndoOrder(file);
    try {
      await reservation.ready;
      if (session !== this.directFeatureMutationSession || this.currentFile?.path !== file.path) return;
      await this.app.vault.process(file, (source) => {
        undoSnapshot = extractPlasmidBlockBody(source);
        const result = duplicateFeatureLineForMutation(source, {
          fallbackYamlIndex: yamlIndex,
          expectedFeature: feature,
          expectedFeatureId: feature.id,
          newId: copyId,
        });
        copied = result.duplicated;
        undoExpectedSnapshot = extractPlasmidBlockBody(result.source);
        return refreshGeneratedFeatureCount(result.source);
      });
      const baseName = feature.name || "feature";
      this.pushFeatureUndoSnapshots(
        file,
        `Duplicate feature '${baseName}'`,
        undoSnapshot,
        undoExpectedSnapshot,
      );
      await logActivity(
        this.app,
        file,
        "add-feature",
        `Duplicated ${baseName} as ${copied.name} at ${copied.start}..${copied.end}`,
        "user",
      );
      if (this.isCurrentWorkbenchFile(file)) {
        await this.refreshFromFile(file);
        if (this.isCurrentWorkbenchFile(file)) this.selectFeatureAfterWorkbenchMutation(copied);
      }
      notify.ok(`Duplicated feature "${baseName}"`);
    } catch (err) {
      notify.error("Duplicate feature", err);
    } finally {
      reservation.release();
    }
  }

  private handleDirectWorkbenchFeatureMutation(
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
    mutation: FeatureDirectManipulation,
  ): Promise<void> {
    const file = snapshot.file;
    if (!file || !snapshot.plasmid) {
      notify.warn("Open a plasmid note before changing features.");
      return Promise.resolve();
    }

    const queueKey = workbenchDirectFeatureMutationQueueKey(file.path, feature, yamlIndex, snapshot.plasmid.features);
    const session = this.directFeatureMutationSession;
    let queue = this.directFeatureMutationQueues.get(queueKey);
    if (!queue) {
      queue = { tail: Promise.resolve(), pending: 0, latestFeature: feature };
      this.directFeatureMutationQueues.set(queueKey, queue);
    }
    queue.pending++;

    // One queue per feature makes key-repeat deterministic: every mutation
    // resolves against the prior successful result, never the stale feature
    // object captured by the renderer before its async refresh.
    const reservation = reserveUndoOrder(file);
    const run = queue.tail
      .catch(() => undefined)
      .then(async () => {
        await reservation.ready;
        if (session !== this.directFeatureMutationSession || this.currentFile?.path !== file.path) return;
        const updated = await this.performDirectWorkbenchFeatureMutation(
          snapshot,
          queue.latestFeature,
          yamlIndex,
          mutation,
          session,
        );
        if (updated) queue.latestFeature = updated;
      });
    queue.tail = run;

    return run.finally(() => {
      reservation.release();
      queue.pending--;
      if (queue.pending === 0 && this.directFeatureMutationQueues.get(queueKey) === queue) {
        this.directFeatureMutationQueues.delete(queueKey);
      }
    });
  }

  private async performDirectWorkbenchFeatureMutation(
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
    mutation: FeatureDirectManipulation,
    session: number,
  ): Promise<Feature | null> {
    const file = snapshot.file;
    const plasmid = snapshot.plasmid;
    if (!file || !plasmid) return null;
    // Captured before the write: a modify notification can rebuild the rows,
    // and drop focus, before this mutation's own refresh runs.
    const focusedHandle = mutation.kind === "resize"
      ? this.focusedLinearResizeHandle(yamlIndex, mutation.boundary)
      : null;
    const handleTopBefore = focusedHandle ? this.linearOnScreenTop(focusedHandle) : null;

    // Validate immediately for responsive pointer/keyboard feedback. The same
    // computation runs again against the live, race-resolved plasmid inside
    // vault.process before any YAML is replaced.
    try {
      const preview = applyFeatureDirectManipulation(feature, {
        length: plasmid.length,
        topology: plasmid.topology,
      }, mutation);
      if (!preview.changed) {
        if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
          notify.warn(workbenchDirectFeatureNoopMessage(feature, mutation));
        }
        return feature;
      }
    } catch (err) {
      if (!this.isCurrentDirectFeatureMutationSession(session, file.path)) return feature;
      if (err instanceof FeatureDirectManipulationError) {
        notify.warn(err.message);
      } else {
        notify.error("Change feature", err);
      }
      return feature;
    }

    let undoSnapshot: string | null = null;
    let undoExpectedSnapshot: string | null = null;
    let updatedFeature = feature;
    let updatedIndex = yamlIndex;
    let wroteFeature = false;

    try {
      await this.app.vault.process(file, (source) => {
        undoSnapshot = extractPlasmidBlockBody(source);
        const resolved = resolveFeatureForMutation(source, {
          filePath: file.path,
          fallbackYamlIndex: yamlIndex,
          expectedFeature: feature,
          expectedFeatureId: feature.id,
        });
        const applied = applyFeatureDirectManipulation(resolved.feature, {
          length: resolved.plasmid.length,
          topology: resolved.plasmid.topology,
        }, mutation);
        if (!applied.changed) {
          undoExpectedSnapshot = undoSnapshot;
          return source;
        }

        updatedFeature = applied.feature;
        updatedIndex = resolved.yamlIndex;
        wroteFeature = true;
        const nextSource = replaceFeatureLineForMutation(source, {
          filePath: file.path,
          fallbackYamlIndex: resolved.yamlIndex,
          expectedFeature: resolved.feature,
          expectedFeatureId: resolved.feature.id,
          fields: mutation.kind === "change-color" ? { color: updatedFeature.color }
            : mutation.kind === "reverse-strand" ? { strand: updatedFeature.strand }
            : { [mutation.boundary]: updatedFeature[mutation.boundary] },
        });
        undoExpectedSnapshot = extractPlasmidBlockBody(nextSource);
        return nextSource;
      });

      if (!wroteFeature) {
        if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
          notify.warn(workbenchDirectFeatureNoopMessage(feature, mutation));
        }
        return feature;
      }

      const labels = workbenchDirectFeatureMutationLabels(feature, updatedFeature, mutation);
      this.pushFeatureUndoSnapshots(file, labels.undo, undoSnapshot, undoExpectedSnapshot, updatedIndex);
      await logActivity(this.app, file, "edit-feature", labels.activity, "user");
      if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
        await this.refreshFromFile(file);
        if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
          if (mutation.kind === "resize") {
            // A resize keeps the reader's place: no reveal of the feature's
            // start, and focus goes back to the handle they were using.
            this.selectFeatureAfterWorkbenchMutation(updatedFeature, updatedIndex, { revealLinear: false });
            await this.keepResizedBoundaryInPlace(updatedFeature, mutation.boundary, focusedHandle, handleTopBefore);
          } else {
            this.selectFeatureAfterWorkbenchMutation(updatedFeature, updatedIndex);
          }
          notify.ok(labels.notice);
        }
      }
      return updatedFeature;
    } catch (err) {
      if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
        notify.error("Change feature", err);
      }
      return null;
    }
  }

  private isCurrentDirectFeatureMutationSession(session: number, filePath: string): boolean {
    return this.hasOpened
      && session === this.directFeatureMutationSession
      && this.currentFile?.path === filePath;
  }

  private async handleDeleteWorkbenchFeature(
    snapshot: WorkbenchSnapshot,
    feature: Feature,
    yamlIndex: number,
    confirmationHandled = false,
  ): Promise<void> {
    const file = snapshot.file;
    if (!file || !snapshot.plasmid) {
      notify.warn("Open a plasmid note before deleting features.");
      return;
    }

    const session = this.directFeatureMutationSession;
    const name = feature.name || "feature";
    if (!confirmationHandled) {
      const accepted = await confirmDialog(this.app, {
        title: "Delete feature?",
        message: featureDeleteMessage(feature),
        confirmText: "Delete",
        cancelText: "Cancel",
        destructive: true,
      });
      if (!accepted) {
        await this.restoreSequenceEditorFocus();
        return;
      }
    }

    let undoSnapshot: string | null = null;
    let undoExpectedSnapshot: string | null = null;
    let readingAnchor: SequenceReadingAnchor | null = null;
    // Hold the vault's modify refresh until this one has kept the reader's
    // place; otherwise it can rebuild the rows first, from the old scrollTop.
    const writePath = file.path;
    const reservation = reserveUndoOrder(file);
    await reservation.ready;
    if (session !== this.directFeatureMutationSession || this.currentFile?.path !== file.path) {
      reservation.release();
      return;
    }
    this.beginWorkbenchWrite(writePath);
    const focusGuard = this.watchFeatureMutationFocus();
    try {
      if (!confirmationHandled) await this.restoreSequenceEditorFocus();
      await this.app.vault.process(file, (source) => {
        undoSnapshot = extractPlasmidBlockBody(source);
        const nextSource = removeFeatureLineForMutation(source, {
          filePath: file.path,
          fallbackYamlIndex: yamlIndex,
          expectedFeature: feature,
        });
        undoExpectedSnapshot = extractPlasmidBlockBody(nextSource);
        return refreshGeneratedFeatureCount(nextSource);
      });
      this.pushFeatureUndoSnapshots(
        file,
        `Delete feature '${name}'`,
        undoSnapshot,
        undoExpectedSnapshot,
      );
      await logActivity(
        this.app,
        file,
        "delete-feature",
        `${name} at ${feature.start}..${feature.end}`,
        "user",
      );
      if (this.isCurrentWorkbenchFile(file)) {
        this.clearWorkbenchSelection({ syncLinear: true });
        readingAnchor = this.captureSequenceReadingAnchor();
        this.pendingSequenceReadingAnchor = readingAnchor;
        await this.refreshFromFile(file);
      }
      notify.ok(`Deleted feature "${name}"`);
    } catch (err) {
      notify.error("Delete feature", err);
    } finally {
      reservation.release();
      if (this.pendingSequenceReadingAnchor === readingAnchor) this.pendingSequenceReadingAnchor = null;
      try {
        await this.finishWorkbenchWrite(file, writePath);
        if (this.isCurrentDirectFeatureMutationSession(session, file.path)) {
          await this.restoreSequenceEditorFocus({ focusOwner: null, focusGuard });
        }
      } finally {
        focusGuard.stop();
      }
    }
  }

  private pushFeatureUndoSnapshots(
    file: TFile,
    description: string,
    snapshot: string | null,
    expectedSnapshot: string | null,
    featureEditYamlIndex?: number,
  ): void {
    if (snapshot === null || expectedSnapshot === null || snapshot === expectedSnapshot) return;
    this.getFeatureUndoStack()?.push(file.path, {
      description,
      snapshot,
      expectedSnapshot,
      featureEditYamlIndex,
      ...followPinsThroughFeatureBlock(this.app, file.path, expectedSnapshot, snapshot),
      timestamp: new Date().toISOString(),
    });
  }

  private selectSavedWorkbenchFeature(result: FeatureSaveResult): void {
    const snapshot = this.snapshot;
    const index = result.yamlIndex;
    const committed = index !== undefined && snapshot?.plasmidBlockText === result.undoExpectedSnapshot
      ? snapshot.plasmid?.features[index]
      : undefined;
    if (committed) this.selectFeatureAfterWorkbenchMutation(committed, index);
    else this.selectFeatureAfterWorkbenchMutation(workbenchFeatureTargetFromSaveResult(result));
  }

  private selectFeatureAfterWorkbenchMutation(
    target: Feature,
    preferredIndex?: number,
    opts: { revealLinear?: boolean } = {},
  ): void {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid) return;
    const match = preferredIndex == null
      ? findFeatureByIdentityForWorkbench(plasmid, target)
      : findFeatureByIdentityForWorkbench(plasmid, target, preferredIndex);
    if (!match) return;
    if (opts.revealLinear === false) {
      this.applySelectedFeature(match.id, { source: "feature-table", syncLinear: false });
      return;
    }
    // Saving keeps the reader on their tab. The sequence pane follows the
    // edit only when it is already showing; a reveal would switch tabs.
    this.applySelectedFeature(match.id, { source: "feature-table", syncLinear: this.linearSequenceIsShowing() });
  }

  /** The focused resize handle for this feature end in the sequence pane. */
  private focusedLinearResizeHandle(yamlIndex: number, boundary: "start" | "end"): HTMLElement | null {
    const host = this.linearSequenceHostEl;
    const active = host?.ownerDocument.activeElement as HTMLElement | null;
    if (!active || typeof active.matches !== "function" || !host?.contains(active)) return null;
    if (!active.matches(".molbio-seq-resize-handle") || active.dataset.handle !== boundary) return null;
    const box = active.closest<HTMLElement>(".molbio-seq-feature-box");
    return box?.dataset.featureKey === String(yamlIndex) ? active : null;
  }

  /** The selected feature's rendered resize handle for one end, if its row is mounted. */
  private selectedFeatureResizeHandle(boundary: "start" | "end"): HTMLElement | null {
    const featureId = this.selectedFeatureIdForSelection();
    const host = this.linearSequenceHostEl;
    if (!featureId || !host) return null;
    for (const box of Array.from(host.querySelectorAll<HTMLElement>(".molbio-seq-feature-box"))) {
      if (box.dataset.workbenchFeatureId !== featureId) continue;
      const handle = box.querySelector<HTMLElement>(`:scope > .molbio-seq-resize-handle-${boundary}`);
      if (handle) return handle;
    }
    return null;
  }

  /** An element's top in the viewport, or null when the sequence pane does not show it. */
  private linearOnScreenTop(el: HTMLElement): number | null {
    const owner = this.linearSequenceScrollOwner();
    const pane = owner?.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    if (!pane || pane.height <= 0 || rect.bottom <= pane.top || rect.top >= pane.bottom) return null;
    return rect.top;
  }

  private linearSequenceScrollOwner(): HTMLElement | null {
    const host = this.linearSequenceHostEl;
    if (!host) return null;
    return host.matches(".molbio-seq-container") ? host : host.querySelector<HTMLElement>(".molbio-seq-container");
  }

  /** The mounted row container that holds `bp` in the current layout. */
  private linearRowContainerForBp(bp: number, plasmid: Plasmid): HTMLElement | null {
    const owner = this.linearSequenceScrollOwner();
    const layout = this.linearLayout;
    if (!owner || !layout) return null;
    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    const offset = absoluteToRangeOffsetPosition(bp, layout.rangeStart, plasmid.length, isWrappingRange);
    const row = offset === null ? null : layout.rows.find((candidate) =>
      candidate.rangeOffset <= offset && offset < candidate.rangeOffset + candidate.bases.length,
    );
    return row
      ? owner.querySelector<HTMLElement>(`.molbio-seq-row-container[data-row-range-start="${row.rangeOffset}"]`)
      : null;
  }

  /**
   * The reader's place: the first row whose bases line shows in full at the
   * top of the sequence pane, as that row's first base, the bases line's top
   * on screen, and its distance below the row's top. The top edge is
   * hit-tested, so only rows near it are read.
   */
  private captureSequenceReadingAnchor(): SequenceReadingAnchor | null {
    const plasmid = this.snapshot?.plasmid;
    const owner = this.linearSequenceScrollOwner();
    const layout = this.linearLayout;
    const top = plasmid ? this.captureLinearViewportPosition(plasmid) : null;
    if (!plasmid || !owner || !layout || !top) return null;
    const paneTop = owner.getBoundingClientRect().top;
    const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    let row: Element | null = this.linearRowContainerForBp(top.bp, plasmid);
    // The row at the top edge can show only its lower strand; the first line
    // the reader sees whole is then in a row below it.
    for (let step = 0; row && step < 4; step++, row = row.nextElementSibling) {
      const rowEl = row as HTMLElement;
      if (!rowEl.matches(".molbio-seq-row-container[data-row-range-start]")) continue;
      const lineTop = rowEl.querySelector<HTMLElement>(".molbio-seq-bases-line")?.getBoundingClientRect().top;
      if (lineTop === undefined || lineTop < paneTop - 0.5) continue;
      const offset = Number(rowEl.dataset.rowRangeStart);
      if (!Number.isFinite(offset)) return null;
      return {
        bp: rangeOffsetToAbsolutePosition(offset, layout.rangeStart, plasmid.length, isWrappingRange),
        basesTop: lineTop,
        basesOffset: lineTop - rowEl.getBoundingClientRect().top,
      };
    }
    return null;
  }

  /**
   * Keep the reader's bases line at the height it had while rebuilt rows
   * settle from estimated heights. Deleting a feature, or undoing that,
   * changes the height of rows above the reader, so restoring the old
   * scrollTop would show different bases. Stops when the reader scrolls or
   * another restore starts.
   */
  private holdSequenceReadingAnchor(anchor: SequenceReadingAnchor): void {
    const owner = this.linearSequenceScrollOwner();
    if (!owner) return;
    const placeAnchor = (): boolean => {
      const plasmid = this.snapshot?.plasmid;
      const row = plasmid ? this.linearRowContainerForBp(anchor.bp, plasmid) : null;
      if (!row) return false;
      // A row still waiting to materialize has no bases line yet; place it by its top.
      const line = row.querySelector<HTMLElement>(".molbio-seq-bases-line");
      const lineTop = line
        ? line.getBoundingClientRect().top
        : row.getBoundingClientRect().top + anchor.basesOffset;
      const drift = lineTop - anchor.basesTop;
      if (Math.abs(drift) >= 1) owner.scrollTop += drift;
      return true;
    };
    this.holdLinearPlace((inObserver) => {
      if (!placeAnchor() || inObserver) return;
      // Rebuilt rows start as placeholders and would otherwise paint blank for
      // a frame. Materialize visible rows before paint, then re-align the
      // anchor (skipped inside the ResizeObserver callback to avoid loops).
      for (let pass = 0; pass < 4 && this.materializeLinearRowsInViewNow(); pass++) placeAnchor();
    }, () => owner.isConnected && !this.linearViewportUserScrollIntent);
  }

  /**
   * Have the renderer materialize the rows inside the sequence pane before
   * this frame paints, or paint them once all are real. True when it
   * materialized a row, which moves the rows below it.
   */
  private materializeLinearRowsInViewNow(): boolean {
    const root = this.linearSequenceScrollOwner()?.querySelector<HTMLElement>(".molbio-seq-root");
    if (!root) return false;
    const detail = { now: true, changed: false };
    root.dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { detail }));
    return detail.changed;
  }

  /**
   * Run `place` now, on every frame, and whenever the rows change size, for
   * SEQUENCE_PLACE_HOLD_MS. Rebuilt rows settle from estimated heights over
   * several frames; a ResizeObserver callback runs after layout and before
   * paint, so a frame whose rows changed height is corrected before it
   * shows. `place` learns whether that observer called it. Ends early once
   * `stillWanted` is false; calls `done` at the end.
   */
  private holdLinearPlace(place: (inObserver: boolean) => void, stillWanted: () => boolean, done?: () => void): void {
    this.stopLinearPlaceHold();
    const holdUntil = performance.now() + SEQUENCE_PLACE_HOLD_MS;
    // Disable native scroll anchoring while the hold runs so the browser does
    // not double-correct the same row-height changes.
    const owner = this.linearSequenceScrollOwner();
    if (owner) {
      owner.classList.add("is-placement-held");
      this.linearPlaceHoldOwner = owner;
    }
    const apply = (inObserver = false): boolean => {
      if (!stillWanted()) {
        this.stopLinearPlaceHold();
        return false;
      }
      place(inObserver);
      return true;
    };
    // Virtual placeholder measurements can clamp scrollTop between frames.
    // Scroll events run before rAF, so correct and fill the pane there too.
    if (owner) {
      const onScroll = (): void => { apply(); };
      owner.addEventListener("scroll", onScroll, { passive: true });
      this.linearPlaceHoldScrollCleanup = () => owner.removeEventListener("scroll", onScroll);
    }
    const rows = this.linearSequenceScrollOwner()?.querySelector<HTMLElement>(".molbio-seq-root");
    // Height-cache styles and virtualization can move the reading line without
    // changing the root's total size. Settle those mutations before rAF too.
    if (rows && typeof MutationObserver !== "undefined") {
      const observer = new MutationObserver(() => {
        if (this.linearPlaceHoldMutationObserver === observer) apply(true);
      });
      this.linearPlaceHoldMutationObserver = observer;
      observer.observe(rows, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    }
    if (rows && typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        if (this.linearPlaceHoldObserver === observer) apply(true);
      });
      this.linearPlaceHoldObserver = observer;
      observer.observe(rows);
    }
    const step = (): void => {
      this.linearViewportRestoreRaf = 0;
      if (!apply()) return;
      if (performance.now() < holdUntil) {
        this.linearViewportRestoreRaf = window.requestAnimationFrame(step);
        return;
      }
      this.stopLinearPlaceHold();
      done?.();
    };
    step();
  }

  private stopLinearPlaceHold(): void {
    if (this.linearViewportRestoreRaf !== 0) window.cancelAnimationFrame(this.linearViewportRestoreRaf);
    this.linearViewportRestoreRaf = 0;
    this.linearPlaceHoldObserver?.disconnect();
    this.linearPlaceHoldObserver = null;
    this.linearPlaceHoldMutationObserver?.disconnect();
    this.linearPlaceHoldMutationObserver = null;
    this.linearPlaceHoldScrollCleanup?.();
    this.linearPlaceHoldScrollCleanup = null;
    this.linearPlaceHoldOwner?.classList.remove("is-placement-held");
    this.linearPlaceHoldOwner = null;
  }

  /**
   * After a resize refresh: return focus to the handle the reader was using,
   * so the next arrow key keeps resizing, and keep the reader's place. An end
   * that was on screen stays at the same height; an end that was not is
   * revealed, and the reveal goes to that end, not to the feature's start.
   */
  private async keepResizedBoundaryInPlace(
    feature: Feature,
    boundary: "start" | "end",
    focusedHandle: HTMLElement | null,
    handleTopBefore: number | null,
  ): Promise<void> {
    const plasmid = this.snapshot?.plasmid;
    if (!plasmid || !this.linearSequenceIsShowing()) return;
    let handle = this.selectedFeatureResizeHandle(boundary);
    if (!handle) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      handle = this.selectedFeatureResizeHandle(boundary);
    }
    const edgeBp = boundary === "start" ? feature.start : feature.end;
    const owner = this.linearSequenceScrollOwner();
    if (handle && owner && handleTopBefore !== null) {
      this.holdResizeHandleAt(boundary, handleTopBefore, owner);
    } else if (!handle || this.linearOnScreenTop(handle) === null) {
      // The reveal materializes the edited end's row, so its handle exists after.
      this.scrollLinearToBp(edgeBp, plasmid);
      handle = this.selectedFeatureResizeHandle(boundary);
    }
    if (!focusedHandle || !handle) return;
    // A reader who moved focus elsewhere while the save ran keeps it.
    const doc = handle.ownerDocument;
    const active = doc.activeElement;
    if (active === focusedHandle && focusedHandle.isConnected) return;
    if (active && active !== doc.body && active !== focusedHandle) return;
    handle.focus({ preventScroll: true });
  }

  /**
   * Rebuilt rows start at estimated heights and settle over a few frames, so
   * a restored scrollTop alone can still move the content by hundreds of
   * pixels. Hold the edited handle at the height the reader last saw it.
   */
  private holdResizeHandleAt(boundary: "start" | "end", top: number, owner: HTMLElement, framesLeft = 12): void {
    const handle = this.selectedFeatureResizeHandle(boundary);
    if (handle) {
      const drift = handle.getBoundingClientRect().top - top;
      if (Math.abs(drift) >= 1) owner.scrollTop += drift;
    }
    if (framesLeft <= 0) return;
    requestAnimationFrame(() => {
      if (owner.isConnected) this.holdResizeHandleAt(boundary, top, owner, framesLeft - 1);
    });
  }

  public getCurrentFilePath(): string | null {
    return this.currentFile?.path ?? null;
  }

  public captureSequenceEditorScrollTop(): number | null {
    const host = this.linearSequenceHostEl;
    if (!host) return null;
    const scrollOwner = host.matches(".molbio-seq-container")
      ? host
      : host.querySelector<HTMLElement>(".molbio-seq-container");
    return scrollOwner?.scrollTop ?? null;
  }

  public async restoreSequenceEditorFocus(opts: {
    scrollTop?: number | null;
    refresh?: boolean;
    clearSelection?: boolean;
    /** Element that had focus when the edit began. When given, focus returns to
     * the sequence only if the user has not moved it somewhere else since. */
    focusOwner?: Element | null;
    focusGuard?: { moved: boolean };
  } = {}): Promise<void> {
    const file = this.currentFile;
    const session = this.directFeatureMutationSession;
    const current = () => this.hasOpened && session === this.directFeatureMutationSession && this.currentFile === file;
    const scrollTop = opts.scrollTop === undefined && opts.refresh
      ? this.captureSequenceEditorScrollTop()
      : opts.scrollTop;
    if (opts.refresh && file) await this.refreshFromFile(file);
    if (!current()) return;
    if (opts.clearSelection) this.clearWorkbenchSelection({ syncLinear: false });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (!current() || opts.focusGuard?.moved) return;
    const host = this.linearSequenceHostEl;
    if (!host?.isConnected) return;
    const scrollOwner = host.matches(".molbio-seq-container")
      ? host
      : host.querySelector<HTMLElement>(".molbio-seq-container");
    if (scrollOwner && Number.isFinite(scrollTop)) {
      restoreSequenceScrollTop(scrollOwner, scrollTop as number);
    }
    if (opts.focusOwner !== undefined) {
      const doc = host.ownerDocument;
      const active = doc.activeElement;
      const movedElsewhere = active != null
        && active !== doc.body
        && active !== opts.focusOwner
        && !host.contains(active);
      if (movedElsewhere) return;
    }
    host.querySelector<HTMLElement>(".molbio-seq-root")?.focus({ preventScroll: true });
  }

  public canUndo(): boolean {
    const file = this.currentFile;
    return Boolean(file && (this.getFeatureUndoStack()?.canUndo(file.path) || hasPendingUndoOperation(file)));
  }

  public canRedo(): boolean {
    const file = this.currentFile;
    return Boolean(file && (this.getFeatureUndoStack()?.canRedo(file.path) || hasPendingUndoOperation(file)));
  }

  /** The notice's Undo runs the Cmd/Ctrl+Z handler, but only while `edit` is still the newest change. */
  private offerSequenceEditUndo(file: TFile, edit: object, message: string): void {
    const fragment = document.createDocumentFragment();
    fragment.append(`${message} `);
    const undo = fragment.appendChild(document.createElement("button"));
    undo.type = "button";
    undo.textContent = "Undo";
    const notice = notify.actionable(fragment, 10_000);
    this.sequenceEditUndoNotice = notice;
    undo.addEventListener("click", () => {
      notice.hide();
      if (this.currentFile?.path !== file.path) notify.warn(`Open ${file.basename} to undo this edit.`);
      else if (this.getFeatureUndoStack()?.peekUndo(file.path) !== edit) notify.warn("A newer change came after this one. Undo it first with Cmd/Ctrl+Z.");
      else void this.handleUndo();
    });
  }

  /** Put history replay in the same ordered stream as typed keys. An Undo
   * pressed while a save is pending must observe that save and every key that
   * was pressed before it; a separate undo queue cannot provide that order. */
  private queueSequenceHistoryAfterTyping(action: "undo" | "redo", file: TFile, toolbarRedoEntry?: UndoEntry): Promise<void> | null {
    if (
      !this.sequenceKeyboardCaptureActive
      || this.sequenceKeyboardCaptureFilePath !== file.path
      || !(
        this.sequenceEditWriteInFlight
        || this.sequenceKeyboardDrainActive
        || this.sequenceKeyboardHistoryInFlight
        || this.queuedSequenceKeyboardKeys.length > 0
      )
    ) return null;

    const pending = new Promise<void>((complete) => {
      this.queuedSequenceKeyboardKeys.push({
        kind: "history", action, filePath: file.path, toolbarRedoEntry, complete,
        reservation: reserveUndoOrder(file, queueUndoReplay),
      });
    });
    if (!this.sequenceEditWriteInFlight && !this.sequenceKeyboardDrainActive) {
      void this.restoreSequenceKeyboardInput(file.path);
    }
    return pending;
  }

  public async handleUndo(): Promise<void> {
    this.sequenceEditUndoNotice?.hide();
    this.sequenceEditUndoNotice = null;
    this.endSequenceTypingRun();
    const file = this.currentFile;
    if (!file) return;
    const queued = this.queueSequenceHistoryAfterTyping("undo", file);
    if (queued) {
      await queued;
      return;
    }
    const stack = this.getFeatureUndoStack();
    await queueUndoReplay(file, () => this.replayUndo(file, stack));
  }

  private async replayUndo(file: TFile, stack: FeatureUndoStack | null): Promise<void> {
    const filePath = file.path;
    const entry = stack?.popUndo(filePath);
    if (!stack || !entry) {
      notify.warn("Nothing to undo. Undo and Redo cover edits, not creating a note.");
      return;
    }
    const focusedTopology = this.contentEl?.querySelector(".molbio-workbench-topology-button:focus");
    const focusOwner = this.contentEl?.querySelector(":focus") ?? null;

    let currentSnapshot = "";
    let sourceBeforeUndo = "";
    let sourceAfterUndo = "";
    let readingAnchor: SequenceReadingAnchor | null = null;
    const after = parsePlasmidBlockShared(entry.snapshot);
    this.beginWorkbenchWrite(filePath);
    try {
      let committed: { source: string; value: string } | null = null;
      try {
        committed = await processNoteTextWithActivity(this.app, file, (source) => {
          sourceBeforeUndo = source;
          try {
            currentSnapshot = extractPlasmidBlockBody(source);
          } catch {
            throw new UndoSourceDriftError();
          }
          assertUndoEntryCurrent(entry, currentSnapshot);
          let nextSource = replacePlasmidBlockBody(source, entry.snapshot);
          if (!entry.annotationRepair) {
            const before = parsePlasmidBlockShared(currentSnapshot);
            if (before.ok && after.ok && before.plasmid.features.length !== after.plasmid.features.length) {
              nextSource = refreshGeneratedFeatureCount(nextSource);
            }
            if (plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) {
              nextSource = updateOutputLengthLineFromPlasmidBlock(nextSource, entry.snapshot);
            }
          }
          nextSource = restoreUndoSequenceAnchors(entry, source, nextSource);
          sourceAfterUndo = nextSource;
          return { source: nextSource, value: currentSnapshot };
        }, { action: "edit", detail: `Undo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
      } catch (err) {
        if (err instanceof UndoSourceDriftError) {
          stack.clear(filePath);
          notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
        } else {
          stack.pushUndoOnly(filePath, entry);
          if (err instanceof UndoTopologyPropertiesConflictError || err instanceof UnsavedEditorEditsError) notify.warn(err.message);
          else notify.error("Undo", err);
        }
        return;
      }
      if (committed) this.noteWorkbenchWriteRevision(filePath, committed.source);
      if (after.ok) notify.edits([], filePath, after.plasmid, true);

      stack.pushRedo(filePath, inverseUndoEntry(entry, currentSnapshot, sourceBeforeUndo, sourceAfterUndo, replayEntryPins(this.app, filePath, entry, currentSnapshot)));
      notify.ok(`Undid: ${entry.description}`);
      if (this.currentFile?.path === filePath) {
        // The write is in flight, so no refresh has moved the rows yet.
        const caret = replayCaret(entry);
        if (caret) this.selection = null;
        const featureSelection = this.captureFeatureEditSelection(entry);
        readingAnchor = this.captureSequenceReadingAnchor();
        this.pendingSequenceReadingAnchor = readingAnchor;
        await this.refreshFromFile(file);
        if (featureSelection) this.restoreFeatureEditSelection(filePath, entry.snapshot, featureSelection);
        // A note's sequence view of this file ignores a caret handoff, so it is told to drop the selection it kept from the edit.
        if (caret) this.broadcastSelectionHandoff({ kind: "clear", source: "sequence", filePath });
        if (caret) this.applySelectedRange({ startBp: caret, endBp: caret, kind: "cursor", source: "sequence", strand: "both" }, { syncLinear: false });
      }
    } finally {
      if (this.pendingSequenceReadingAnchor === readingAnchor) this.pendingSequenceReadingAnchor = null;
      await this.finishWorkbenchWrite(file, filePath);
      this.syncSequenceHistoryButtons();
      if (this.currentFile?.path === filePath) await this.restoreHistoryFocus(focusedTopology, focusOwner);
    }
  }

  public async handleRedo(): Promise<void> {
    await this.queueRedo();
  }

  private async queueRedo(toolbarEntry?: UndoEntry): Promise<void> {
    this.endSequenceTypingRun();
    const file = this.currentFile;
    if (!file) return;
    const queued = this.queueSequenceHistoryAfterTyping("redo", file, toolbarEntry);
    if (queued) {
      await queued;
      return;
    }
    const stack = this.getFeatureUndoStack();
    await queueUndoReplay(file, () => this.replayRedo(file, stack, toolbarEntry));
  }

  private async replayRedo(file: TFile, stack: FeatureUndoStack | null, toolbarEntry?: UndoEntry): Promise<void> {
    const filePath = file.path;
    if (toolbarEntry && stack?.peekRedo(filePath) !== toolbarEntry) return;
    const entry = stack?.popRedo(filePath);
    if (!stack || !entry) {
      notify.warn("Nothing to redo. Undo and Redo cover edits, not creating a note.");
      return;
    }
    const fromToolbar = toolbarEntry !== undefined;
    const focusedTopology = this.contentEl?.querySelector(".molbio-workbench-topology-button:focus");
    const focusOwner = this.contentEl?.querySelector(":focus") ?? null;

    let currentSnapshot = "";
    let sourceBeforeRedo = "";
    let sourceAfterRedo = "";
    let readingAnchor: SequenceReadingAnchor | null = null;
    this.beginWorkbenchWrite(filePath);
    try {
      let committed: { source: string; value: string } | null = null;
      try {
        committed = await processNoteTextWithActivity(this.app, file, (source) => {
          sourceBeforeRedo = source;
          try {
            currentSnapshot = extractPlasmidBlockBody(source);
          } catch {
            throw new UndoSourceDriftError();
          }
          assertUndoEntryCurrent(entry, currentSnapshot);
          let nextSource = replacePlasmidBlockBody(source, entry.snapshot);
          if (!entry.annotationRepair) {
            const before = parsePlasmidBlockShared(currentSnapshot);
            const after = parsePlasmidBlockShared(entry.snapshot);
            if (before.ok && after.ok && before.plasmid.features.length !== after.plasmid.features.length) {
              nextSource = refreshGeneratedFeatureCount(nextSource);
            }
            if (plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) {
              nextSource = updateOutputLengthLineFromPlasmidBlock(nextSource, entry.snapshot);
            }
          }
          nextSource = restoreUndoSequenceAnchors(entry, source, nextSource);
          sourceAfterRedo = nextSource;
          return { source: nextSource, value: currentSnapshot };
        }, { action: "edit", detail: `Redo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
      } catch (err) {
        if (err instanceof UndoSourceDriftError) {
          stack.clear(filePath);
          notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
        } else {
          stack.pushRedo(filePath, entry);
          if (err instanceof UndoTopologyPropertiesConflictError || err instanceof UnsavedEditorEditsError) notify.warn(err.message);
          else notify.error("Redo", err);
        }
        return;
      }
      if (committed) this.noteWorkbenchWriteRevision(filePath, committed.source);
      { const redone = parsePlasmidBlockShared(entry.snapshot); if (redone.ok) notify.edits([], filePath, redone.plasmid, true); } // as undo

      stack.pushUndoOnly(filePath, inverseUndoEntry(entry, currentSnapshot, sourceBeforeRedo, sourceAfterRedo, replayEntryPins(this.app, filePath, entry, currentSnapshot)));
      notify.ok(`Redid: ${entry.description}`);
      if (this.currentFile?.path === filePath) {
        // The write is in flight, so no refresh has moved the rows yet.
        const caret = replayCaret(entry);
        if (caret) this.selection = null;
        const featureSelection = this.captureFeatureEditSelection(entry);
        readingAnchor = this.captureSequenceReadingAnchor();
        this.pendingSequenceReadingAnchor = readingAnchor;
        await this.refreshFromFile(file, fromToolbar);
        if (featureSelection) this.restoreFeatureEditSelection(filePath, entry.snapshot, featureSelection);
        // A note's sequence view of this file ignores a caret handoff, so it is told to drop the selection it kept from the edit.
        if (caret) this.broadcastSelectionHandoff({ kind: "clear", source: "sequence", filePath });
        if (caret) this.applySelectedRange({ startBp: caret, endBp: caret, kind: "cursor", source: "sequence", strand: "both" }, { syncLinear: false });
      }
    } finally {
      if (this.pendingSequenceReadingAnchor === readingAnchor) this.pendingSequenceReadingAnchor = null;
      await this.finishWorkbenchWrite(file, filePath, fromToolbar);
      this.syncSequenceHistoryButtons();
      if (!fromToolbar && this.currentFile?.path === filePath) await this.restoreHistoryFocus(focusedTopology, focusOwner);
    }
  }

  private captureFeatureEditSelection(entry: UndoEntry): { index: number; source: WorkbenchSelectionSource; generation: number } | null {
    const index = entry.featureEditYamlIndex;
    if (index === undefined || this.snapshot?.plasmidBlockText !== entry.expectedSnapshot) return null;
    if (this.selection?.kind !== "feature" || this.selection.yamlIndex !== index) return null;
    return { index, source: this.selection.source, generation: this.sequenceSelectionGeneration };
  }

  private restoreFeatureEditSelection(
    filePath: string,
    block: string,
    captured: { index: number; source: WorkbenchSelectionSource; generation: number },
  ): void {
    if (captured.generation !== this.sequenceSelectionGeneration
      || this.snapshot?.file?.path !== filePath || this.snapshot.plasmidBlockText !== block) return;
    const plasmid = this.snapshot.plasmid;
    const feature = plasmid?.features[captured.index];
    if (!feature || !plasmid) return;
    this.applySelectedFeature(workbenchFeatureId(feature, captured.index, plasmid.features), {
      source: captured.source,
      syncLinear: false,
      broadcastHandoff: false,
    });
  }

  private async restoreHistoryFocus(focusedTopology: Element | null | undefined, focusOwner: Element | null): Promise<void> {
    if (!focusedTopology) return this.restoreSequenceEditorFocus({ focusOwner });
    const content = this.contentEl;
    if (!content) return;
    const doc = content.ownerDocument;
    if (doc.activeElement === doc.body || doc.activeElement === focusedTopology) {
      content.querySelector<HTMLElement>(".molbio-workbench-topology-button")?.focus({ preventScroll: true });
    }
  }

  private handleWorkbenchKeydown(ev: KeyboardEvent): void {
    // The menu key and Shift+F10 with focus on a map open its right-click menu without a pointer.
    if (ev.key === "ContextMenu" || (ev.key === "F10" && ev.shiftKey)) {
      this.openMapMenuByKey(ev);
      return;
    }
    const editingText = Boolean(eventElement(ev.target)?.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']"));
    if (
      ev.key === "Escape"
      && this.rightRailOpen
      && this.workbenchRailLayout === "sheet"
      && !editingText
      && !ev.defaultPrevented
      && !escapeClosedMenu(ev)
    ) {
      // The open rail covers the pane; Escape closes it before anything under it.
      ev.preventDefault();
      this.closeRailSheet();
      return;
    }
    if (ev.key === "Escape" && this.selectedFeatureIdForSelection() !== null && !editingText) {
      // An Escape that closed a menu is the menu's: the selection stays.
      if (escapeClosedMenu(ev)) return;
      ev.preventDefault();
      this.clearWorkbenchSelection({ syncLinear: true });
      return;
    }
    if (!(ev.metaKey || ev.ctrlKey) || ev.key.toLowerCase() !== "z") return;
    const fromTopology = eventElement(ev.target)?.closest("button.molbio-workbench-topology-button");
    if (!fromTopology && isWorkbenchEditableShortcutTarget(ev.target)) return;
    ev.preventDefault();
    if (ev.shiftKey) {
      void this.handleRedo();
    } else {
      void this.handleUndo();
    }
  }

  private openMultipartInspector(plasmid: Plasmid, groupId: string): void {
    const sourcePath = this.snapshot?.file?.path ?? this.currentFile?.path;
    void import("./multipart-feature-inspector")
      .then(({ openMultipartFeatureInspector }) => {
        openMultipartFeatureInspector(this.app, plasmid, groupId, sourcePath);
      })
      .catch((error) => notify.error("Inspect joined annotation", error));
  }

  private openAutoAnnotateModal(snapshot: WorkbenchSnapshot): void {
    if (!snapshot.file || !snapshot.plasmid) {
      notify.warn("Open a sequence-backed plasmid before auto-annotation.");
      return;
    }
    if (!snapshot.plasmid.sequence) {
      notify.sequenceRequired("Auto-annotate");
      return;
    }
    const file = snapshot.file;
    const plasmid = snapshot.plasmid;
    void import("./auto-annotate-modal")
      .then(({ AutoAnnotateModal }) => {
        new AutoAnnotateModal({
          app: this.app,
          file,
          plasmid,
        }).open();
      })
      .catch((error) => notify.error("Open auto-annotate", error));
  }

  private getClipboardNavigator(): Navigator {
    return this.contentEl.ownerDocument.defaultView?.navigator ?? navigator;
  }

  private copyText(text: string | null | undefined, noticeText: string): void {
    if (!text) {
      notify.warn("No sequence is available to copy.");
      return;
    }
    const clipboardNavigator = this.getClipboardNavigator();
    if (!clipboardNavigator.clipboard?.writeText) {
      notify.copyFailed("no-api");
      return;
    }
    clipboardNavigator.clipboard.writeText(text)
      .then(() => notify.ok(noticeText))
      // A refused write says why ("Document is not focused") and how to copy by hand.
      .catch((err: unknown) => notify.warn(`Copy failed: ${String(err instanceof Error ? err.message : err).replace(/\.$/, "")}. Select the bases and press Cmd/Ctrl+C`));
  }

  private renderStatusStrip(parent: HTMLElement, snapshot: WorkbenchSnapshot): void {
    const strip = parent.createDiv({
      cls: "molbio-molecular-workbench-status",
      attr: {
        role: "status",
        "aria-live": "polite",
      },
    });
    this.disconnectStatusStripObserver();
    this.statusStripEl = strip;
    this.statusRenderedState = null;
    this.cachedHeaderPathVisible = null;
    if (typeof ResizeObserver !== "undefined") {
      const scheduleStatusRefit = (): void => {
        if (this.statusStripResizeRaf !== 0) return;
        const win = strip.ownerDocument.defaultView ?? window;
        this.statusStripResizeRaf = win.requestAnimationFrame(() => {
          this.statusStripResizeRaf = 0;
          if (!strip.isConnected || this.statusStripEl !== strip || !this.snapshot) return;
          if (this.contentEl.querySelector(".molbio-molecular-workbench-workspace.is-resizing")) {
            this.statusStripDeferredResize = true;
            return;
          }
          this.cachedHeaderPathVisible = null;
          this.updateStatusStrip(this.snapshot);
        });
      };
      this.statusStripResizeObserver = new ResizeObserver((entries) => {
        if (!strip.isConnected) {
          this.disconnectStatusStripObserver();
          return;
        }
        if (this.statusStripEl !== strip || !this.snapshot) return;
        const entryWidth = entries[entries.length - 1]?.contentRect?.width;
        const measured = typeof entryWidth === "number" && entryWidth > 0 ? Math.round(entryWidth) : strip.clientWidth;
        if (Math.abs(measured - this.statusFitWidth) < 2) return;
        if (this.contentEl.querySelector(".molbio-molecular-workbench-workspace.is-resizing")) {
          this.statusStripDeferredResize = true;
          return;
        }
        scheduleStatusRefit();
      });
      this.statusStripResizeObserver.observe(strip);
      const onResizeEnd = (): void => {
        if (!this.statusStripDeferredResize) return;
        this.statusStripDeferredResize = false;
        scheduleStatusRefit();
      };
      this.contentEl.addEventListener("molbio:pane-resize-end", onResizeEnd);
      this.statusStripResizeEndCleanup = () => {
        this.contentEl.removeEventListener("molbio:pane-resize-end", onResizeEnd);
      };
    }
    this.updateStatusStrip(snapshot);
  }

  private disconnectStatusStripObserver(): void {
    this.statusStripResizeObserver?.disconnect();
    this.statusStripResizeObserver = null;
    if (this.statusStripResizeRaf !== 0) {
      window.cancelAnimationFrame(this.statusStripResizeRaf);
      this.statusStripResizeRaf = 0;
    }
    this.statusStripDeferredResize = false;
    this.statusStripResizeEndCleanup?.();
    this.statusStripResizeEndCleanup = null;
    this.statusRenderedState = null;
    this.statusDiagnosticsSet = null;
    this.contentEl.removeClass("is-status-diagnostics-open");
    this.watchStatusDiagnostics(false);
  }

  private closeStatusDiagnostics(): void {
    if (this.statusDiagnosticsSet) {
      this.statusDiagnosticsSet(false);
    } else {
      this.statusDiagnosticsOpen = false;
      this.contentEl.removeClass("is-status-diagnostics-open");
      this.watchStatusDiagnostics(false);
    }
  }

  /**
   * While the status details are open, Escape (focus goes back to the
   * button) and a press outside the bar close them. The listeners go when the
   * details close, when the bar is rebuilt without them and with the view.
   */
  private watchStatusDiagnostics(open: boolean): void {
    if (!open) {
      this.statusDiagnosticsUnwatch?.();
      this.statusDiagnosticsUnwatch = null;
      return;
    }
    if (this.statusDiagnosticsUnwatch) return;
    const root = this.contentEl;
    const doc = root.ownerDocument;
    const inBar = (target: EventTarget | null): boolean => target !== null && Boolean(this.statusStripEl?.contains(target as Node));
    const onKey = (ev: KeyboardEvent): void => {
      // An Escape that closed a Workbench menu closes only the menu; the details stay open.
      if (ev.key !== "Escape" || ev.defaultPrevented || escapeClosedMenu(ev)) return;
      // A text box outside the bar keeps its own Escape.
      if (!inBar(ev.target) && (ev.target as Element | null)?.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.statusDiagnosticsSet?.(false, true);
    };
    const onPress = (ev: Event): void => {
      if (inBar(ev.target)) return;
      // The map's hidden-names note steps above the open details; a press on it must not close them (the
      // note would move back before the button is released and the click would be lost).
      if (root.contains(ev.target as Node) && (ev.target as Element | null)?.closest?.(".molbio-circular-hidden-label-count, .molbio-circular-hidden-label-details")) return;
      this.statusDiagnosticsSet?.(false);
    };
    root.addEventListener("keydown", onKey, true);
    doc.addEventListener("pointerdown", onPress, true);
    this.statusDiagnosticsUnwatch = () => {
      root.removeEventListener("keydown", onKey, true);
      doc.removeEventListener("pointerdown", onPress, true);
    };
  }

  /** The setting that shows the engine, worker and bridge rows changed: redraw the bar's details. */
  refreshStatusDetails(): void {
    if (this.snapshot) this.updateStatusStrip(this.snapshot);
  }

  private setStatusTrayHeight(heightPx: string): void {
    if (this.lastStatusTrayHeight === heightPx) return;
    this.lastStatusTrayHeight = heightPx;
    this.contentEl.style.setProperty("--molbio-status-tray-h", heightPx);
  }

  private updateStatusStrip(
    snapshot: WorkbenchSnapshot,
    activityEntries?: readonly ActivityEntry[],
    opts: { selectionUpdate?: boolean; dragPreview?: boolean } = {},
  ): void {
    this.syncSequenceHistoryButtons();
    if (!this.statusStripEl) return;
    const strip = this.statusStripEl;
    const plasmid = snapshot.plasmid;
    const metrics = this.statusMetrics;
    const dragPreview = this.mapDragPreview;
    const selected = dragPreview ? null : this.resolveSelectedFeature(plasmid);
    const selectedRange: WorkbenchSelectedRange | null = dragPreview
      ? { startBp: dragPreview.startBp, endBp: dragPreview.endBp, strand: "both", source: "map-circular", kind: "range" }
      : this.activeRangeSelection();
    // Start, End and Length already give a selection's coordinates; the
    // Selected field names it, and only a cursor shows its position here.
    const selectedText = selected
      ? selected.feature.name
      : selectedRange && plasmid
        ? selectedRange.kind === "cursor"
          ? formatSelectedRange(selectedRange, plasmid)
          : selectedRange.label ?? (selectedRange.kind === "restriction-site" ? "recognition site" : "range")
        : metrics.selectedText;
    // When a feature/range is selected, Start/End/Length/GC/Tm recompute for that
    // selection; otherwise Start/End/Length are omitted and GC reflects the visible range.
    const selectionMetrics = computeWorkbenchSelectionMetrics(plasmid, selected, selectedRange);
    this.lastSelectionGcCache = plasmid && selectedRange && selectionMetrics
      ? {
          plasmid,
          startBp: selectedRange.startBp,
          endBp: selectedRange.endBp,
          gcPercent: selectionMetrics.gcPercent,
        }
      : null;
    const effectiveMetrics: WorkbenchStatusViewMetrics = selectionMetrics
      ? {
          startBp: selectionMetrics.startBp,
          endBp: selectionMetrics.endBp,
          lengthBp: selectionMetrics.lengthBp,
          gcPercent: selectionMetrics.gcPercent,
          selectedText: metrics.selectedText,
        }
      : metrics;
    const runtime = resolveMolecularWorkbenchRuntime(this.app);
    const loadedActivity = activityEntries ?? this.statusActivity.get(snapshot);
    const notePath = snapshot.file?.path ?? "";
    const lastActivity = loadedActivity
      ? loadedActivity[0] ?? null
      : this.statusLastActivity?.path === notePath ? this.statusLastActivity.entry : null;
    if (loadedActivity) this.statusLastActivity = { path: notePath, entry: lastActivity };
    if (snapshot.file && !loadedActivity && !this.activityReads.has(snapshot) && !this.checksLogUnreadable.has(snapshot)) {
      this.activityReads.add(snapshot);
      void this.readSnapshotActivity(snapshot, snapshot.file).then((outcome) => {
        if (outcome.state !== "loaded" || this.snapshot !== snapshot) return;
        this.syncChecksAttention(snapshot);
        this.updateStatusStrip(snapshot);
      });
    }
    const noSourceSelection = !selected && !selectedRange && (!metrics.selectedText || metrics.selectedText === "none");
    const chips = buildMolecularWorkbenchStatusChips({
      filePath: snapshot.file?.path ?? null,
      parseErrors: snapshot.parseErrors,
      hasSangerMsa: snapshot.hasSangerMsa,
      plasmid,
      metrics: effectiveMetrics,
      selectedText,
      cursorActive: selectedRange?.kind === "cursor",
      nothingSelected: noSourceSelection,
      tmCelsius: selectionMetrics?.tmCelsius ?? null,
      selectionActive: selectionMetrics != null,
      runtime,
      lastActivity,
    });
    // Diagram focus is independent of the sequence editor selection.
    const allChips: WorkbenchStatusChip[] = this.activeTab === "cloning" && noSourceSelection
      ? chips.filter(chip => chip.id !== "selected") : [...chips];
    const header = this.contentEl.querySelector<HTMLElement>(".molbio-molecular-workbench-header");
    const headerPath = header?.querySelector<HTMLElement>(".molbio-molecular-workbench-subtitle span") ?? null;
    let headerPathVisible: boolean;
    if (opts.selectionUpdate && this.cachedHeaderPathVisible && this.cachedHeaderPathVisible.el === headerPath) {
      headerPathVisible = this.cachedHeaderPathVisible.visible;
    } else {
      headerPathVisible = Boolean(headerPath && headerPath.getClientRects().length > 0);
      this.cachedHeaderPathVisible = { el: headerPath, visible: headerPathVisible };
    }
    const pathAt = allChips.findIndex((chip) => chip.id === "path");
    if (pathAt >= 0 && snapshot.file && headerPath?.textContent === snapshot.file.path && headerPathVisible) {
      allChips.splice(pathAt, 1);
    }
    const headerName = header?.querySelector<HTMLElement>(".molbio-molecular-workbench-title");
    if (headerName?.textContent && snapshot.file) {
      const nextHeaderTitle = `${headerName.textContent}\n${snapshot.file.path}`;
      if (headerName.title !== nextHeaderTitle) headerName.title = nextHeaderTitle;
    }
    if (plasmid && this.activeTab === "sequence") {
      const trackSummary = formatWorkbenchLinearTrackSummary(this.linearTrackState);
      allChips.splice(allChips.findIndex((chip) => chip.id === "last-operation") + 1, 0, {
        id: "linear-tracks",
        label: "Tracks",
        value: trackSummary,
        title: !this.linearTrackState
          ? "Linear pane tracks are unavailable until a sequence-backed plasmid is rendered."
          : runtime.settings?.showStatusDiagnostics === true
            ? `Visible linear pane tracks: ${trackSummary}. Renderer: ${this.linearTrackState.renderer}${this.linearTrackState.workerLayout ? " with worker layout" : ""}.`
            : `Visible linear pane tracks: ${trackSummary}.`,
        tone: this.linearTrackState ? "ok" : "muted",
        priority: "runtime",
      });
    }
    if (!lastActivity) allChips.splice(allChips.findIndex((chip) => chip.id === "last-operation") >>> 0, 1);

    const chipSignature = allChips.map((chip) => `${chip.id}:${chip.priority}:${chip.label ? "1" : "0"}`).join("|");
    const totalValueChars = allChips.reduce((sum, chip) => sum + chip.value.length, 0);
    const previousMore = strip.querySelector(".molbio-molecular-workbench-status-more");
    const moreHadFocus = previousMore !== null && strip.ownerDocument.activeElement === previousMore;

    const cachedStatus = this.statusRenderedState;
    const growthPxEstimate = cachedStatus ? Math.max(0, totalValueChars - cachedStatus.totalValueChars) * 9 : Number.POSITIVE_INFINITY;
    const canPatchInPlace = (opts.selectionUpdate || opts.dragPreview)
      && !this.statusDiagnosticsOpen
      && !moreHadFocus
      && cachedStatus !== null
      && cachedStatus.strip === strip
      && cachedStatus.chipSignature === chipSignature
      && (
        opts.dragPreview
        || (!cachedStatus.hasOverflow && growthPxEstimate <= cachedStatus.headroomPx)
        || (cachedStatus.hasOverflow && totalValueChars <= cachedStatus.totalValueChars)
      );
    if (canPatchInPlace) {
      for (const chip of allChips) {
        const el = cachedStatus.chipEls.get(chip.id);
        if (el) patchWorkbenchStatusChipElement(el, chip);
      }
      if (totalValueChars > cachedStatus.totalValueChars) {
        cachedStatus.headroomPx = Math.max(0, cachedStatus.headroomPx - growthPxEstimate);
        cachedStatus.totalValueChars = totalValueChars;
      }
      return;
    }

    strip.empty();
    const chipEls = new Map<string, HTMLElement>();
    const primary = strip.createDiv({ cls: "molbio-molecular-workbench-status-primary" });
    const primaryTrack = primary.createDiv({ cls: "molbio-molecular-workbench-status-primary-track" });
    const detailOnly = (chip: WorkbenchStatusChip): boolean => chip.priority === "runtime" && chip.id !== "linear-tracks";
    const coreChips = allChips.filter((chip) => !detailOnly(chip));
    const diagnosticChips = allChips.filter(detailOnly);
    for (const chip of coreChips) chipEls.set(chip.id, this.renderStatusChip(primaryTrack, chip));
    const selectionField = primaryTrack.querySelector<HTMLElement>(':scope > [data-status-id="selected"]');
    const otherFacts = Array.from(primaryTrack.querySelectorAll<HTMLElement>(':scope > [data-status-priority]:not([data-status-priority="core"])'));
    if (selectionField && otherFacts.length > 0) {
      for (const fact of otherFacts) fact.hide();
      const kept = selectionField.getBoundingClientRect().width;
      for (const fact of otherFacts) fact.style.removeProperty("display");
      if (kept > 0) selectionField.style.flex = `0 0 ${kept}px`;
    }
    const initialHeadroomPx = Math.max(0, primaryTrack.clientWidth - primaryTrack.scrollWidth);
    let hasOverflow = false;
    if (diagnosticChips.length === 0 && primaryTrack.scrollWidth <= primaryTrack.clientWidth) {
      this.statusFitWidth = strip.clientWidth;
      strip.removeClass("is-diagnostics-open");
      this.contentEl.removeClass("is-status-diagnostics-open");
      this.setStatusTrayHeight("0px");
      this.statusDiagnosticsOpen = false;
      this.statusDiagnosticsSet = null;
      this.watchStatusDiagnostics(false);
    } else {
      const more = primary.createEl("button", {
        cls: "molbio-molecular-workbench-status-more",
        attr: { type: "button", "aria-expanded": String(this.statusDiagnosticsOpen) },
      });
      const closedLabel = more.createSpan({ cls: "molbio-molecular-workbench-status-more-closed" });
      const count = closedLabel.createSpan({ cls: "molbio-molecular-workbench-status-more-count" });
      more.createSpan({ cls: "molbio-molecular-workbench-status-more-less", text: "Less" });
      const secondary = strip.createDiv({ cls: "molbio-molecular-workbench-status-secondary" });
      for (const chip of diagnosticChips) {
        if (chip.id === "renderer") {
          secondary.createSpan({
            cls: "molbio-molecular-workbench-status-chip",
            attr: { "data-status-id": "diagnostics", "data-status-priority": "runtime", title: "How the plugin is running, for troubleshooting." },
          }).createSpan({ cls: "molbio-molecular-workbench-status-chip-label", text: "Diagnostics" });
        }
        chipEls.set(chip.id, this.renderStatusChip(secondary, chip));
      }
      const shownRows = (): HTMLElement[] => (Array.from(secondary.children) as HTMLElement[]).filter((el) => (
        el.dataset.statusId !== "diagnostics" && el.ownerDocument.defaultView?.getComputedStyle(el).display !== "none"
      ));
      const ownRows = shownRows().length;
      fitWorkbenchStatusTrack(primaryTrack, secondary, (moved) => { count.textContent = workbenchMoreDetailsLabel(ownRows + moved); });
      this.statusFitWidth = strip.clientWidth;
      const shown = shownRows();
      const hidden = shown.length;
      if (hidden === 0) {
        more.remove();
        secondary.remove();
        strip.removeClass("is-diagnostics-open");
        this.contentEl.removeClass("is-status-diagnostics-open");
        this.setStatusTrayHeight("0px");
        this.statusDiagnosticsOpen = false;
        this.statusDiagnosticsSet = null;
        this.watchStatusDiagnostics(false);
        this.statusRenderedState = {
          strip,
          chipSignature,
          chipEls,
          hasOverflow: false,
          totalValueChars,
          headroomPx: initialHeadroomPx,
        };
        this.syncHeaderPathRoute(snapshot, headerPathVisible, headerName);
        return;
      }
      hasOverflow = true;
      count.textContent = workbenchMoreDetailsLabel(hidden);
      const names: string[] = [];
      for (const el of shown) {
        const name = el.dataset.statusPriority === "runtime" && el.dataset.statusId !== "linear-tracks" ? "Diagnostics" : el.firstChild?.textContent;
        if (name && !names.includes(name)) names.push(name);
      }
      const syncMoreLabel = () => more.setAttribute(
        "aria-label",
        this.statusDiagnosticsOpen
          ? `Less: hide the ${hidden} status details: ${names.join(", ")}`
          : `Show ${hidden} more status details: ${names.join(", ")}`,
      );
      syncMoreLabel();
      strip.toggleClass("is-diagnostics-open", this.statusDiagnosticsOpen);
      this.contentEl.toggleClass("is-status-diagnostics-open", this.statusDiagnosticsOpen);
      const syncTrayHeight = (open: boolean): void => {
        this.setStatusTrayHeight(open ? `${secondary.offsetHeight}px` : "0px");
      };
      syncTrayHeight(this.statusDiagnosticsOpen);
      const setOpen = (open: boolean, refocus = false): void => {
        this.statusDiagnosticsOpen = open;
        strip.toggleClass("is-diagnostics-open", open);
        this.contentEl.toggleClass("is-status-diagnostics-open", open);
        syncTrayHeight(open);
        more.setAttribute("aria-expanded", String(open));
        syncMoreLabel();
        this.watchStatusDiagnostics(open);
        if (refocus) more.focus();
      };
      this.statusDiagnosticsSet = setOpen;
      this.watchStatusDiagnostics(this.statusDiagnosticsOpen);
      more.addEventListener("click", () => setOpen(!this.statusDiagnosticsOpen));
      if (moreHadFocus) more.focus({ preventScroll: true });
    }
    this.statusRenderedState = {
      strip,
      chipSignature,
      chipEls,
      hasOverflow,
      totalValueChars,
      headroomPx: hasOverflow ? 0 : initialHeadroomPx,
    };
    this.syncHeaderPathRoute(snapshot, headerPathVisible, headerName);
  }

  private syncHeaderPathRoute(snapshot: WorkbenchSnapshot, headerPathVisible: boolean, name: HTMLElement | null | undefined): void {
    if (!name) return;
    const path = snapshot.file?.path ?? "";
    const onScreen = !path || headerPathVisible;
    const identity = name.closest<HTMLElement>(".molbio-molecular-workbench-identity");
    let card = identity?.querySelector<HTMLElement>(":scope > .molbio-molecular-workbench-path-card") ?? null;
    if (onScreen) {
      name.removeAttribute("tabindex");
      name.removeAttribute("aria-label");
      card?.remove();
      return;
    }
    name.tabIndex = 0;
    name.setAttribute("aria-label", `${name.textContent}, ${path}`);
    if (identity) {
      card ??= identity.createDiv({ cls: "molbio-molecular-workbench-path-card", attr: { "aria-hidden": "true" } });
      if (card.textContent !== path) card.textContent = path;
    }
  }

  private disposeLinearSequence(): void {
    // Locus Lens is a child of the live Sequence+Map subtree. Any lifecycle
    // path that tears down that subtree must cancel its private RAF/timers and
    // observers first; a plain Sequence↔Map emphasis move skips this method and
    // therefore preserves the open lens together with the existing panes.
    this.disposeLocusLens(false);
    this.disconnectLinearAutoWrapObserver();
    this.disconnectLinearOverviewRulerObserver();
    this.concurrentWorkspaceMainEl = null;
    if (this.linearViewportRestoreTimer !== 0) {
      window.clearTimeout(this.linearViewportRestoreTimer);
      this.linearViewportRestoreTimer = 0;
    }
    this.stopLinearPlaceHold();
    if (this.linearMaterializeFrame !== 0) window.cancelAnimationFrame(this.linearMaterializeFrame);
    this.linearMaterializeFrame = 0;
    this.linearViewportScrollCleanup?.();
    this.linearViewportScrollCleanup = null;
    this.linearRenderGeneration++;
    this.linearSequenceCleanup?.();
    this.linearSequenceCleanup = null;
    this.linearSequenceHostEl = null;
    this.workbenchSyncedRangeEls.clear();
    this.sequenceRestrictionReadoutHostEl = null;
    this.linearPaneHandle = null;
    this.linearLayout = null;
    this.linearTrackState = null;
    this.linearRendererSelectionApplied = false;
    // Kept across remounts on purpose: the memo is keyed on zoom +
    // font-size key (see mountWorkbenchLinearSequence). onClose is the only
    // teardown that invalidates it.
  }

  private cancelConcurrentCanvasScrollRestore(): void {
    if (this.concurrentCanvasScrollRestoreRaf !== 0) {
      window.cancelAnimationFrame(this.concurrentCanvasScrollRestoreRaf);
      this.concurrentCanvasScrollRestoreRaf = 0;
    }
  }

  private disposeCircularMaps(): void {
    for (const entry of this.circularMapHandles) entry.handle.destroy();
    this.circularMapHandles = [];
    this.setCircularPrimerStandIns(NO_SWATCH_STAND_INS);
  }

  private disposeCircularMapsIn(root: HTMLElement): void {
    const remaining: Array<{ mode: WorkbenchCircularMapMode; handle: WorkbenchCircularMapHandle; owner: HTMLElement }> = [];
    for (const entry of this.circularMapHandles) {
      if (entry.owner === root || root.contains(entry.owner)) {
        entry.handle.destroy();
      } else {
        remaining.push(entry);
      }
    }
    this.circularMapHandles = remaining;
    if (remaining.length === 0) this.setCircularPrimerStandIns(NO_SWATCH_STAND_INS);
  }

  private disposeSangerMsa(): void {
    this.sangerMsaCleanup?.();
    this.sangerMsaCleanup = null;
  }

  private resetWorkbenchTabMounts(): void {
    this.activeCloningCleanup?.();
    this.activeCloningCleanup = null;
    this.tabPanelEls.clear();
    this.mountedTabSourceGenerations.clear();
  }

  private renderEmptyState(
    kind: "no-file" | "not-markdown" | "read-error" | "no-plasmid-block" | "parse-error",
  ): void {
    this.headerMenu?.hide();
    this.cancelPendingMapGestures();
    this.resetInlineFeatureEditor();
    const root = this.contentEl;
    this.disposeLinearSequence();
    this.disconnectLinearOverviewRulerObserver();
    this.disposeLinearSchematics();
    this.disposeCircularMaps();
    this.disposeSangerMsa();
    this.disconnectWorkspaceSplitResizeObservers();
    this.resetWorkbenchTabMounts();
    this.disconnectStatusStripObserver();
    this.statusDiagnosticsOpen = false;
    this.statusStripEl = null;
    this.statusRenderedState = null;
    this.cachedHeaderPathVisible = null;
    this.lastStatusTrayHeight = null;
    this.tabPanelHostEl = null;
    this.entityTabStripEl = null;
    this.syncMapToggleBtnEl = null;
    this.syncMapContainerWidthPx = 0;
    this.contentEl.removeClass("is-status-diagnostics-open");
    root.empty();

    const empty = root.createDiv({ cls: "molbio-molecular-workbench-empty" });
    const icon = empty.createSpan({ cls: "molbio-molecular-workbench-empty-icon" });
    setIcon(icon, "dna");

    const title = empty.createEl("h2");
    const body = empty.createDiv({ cls: "molbio-molecular-workbench-empty-copy" });
    const actions = empty.createDiv({ cls: "molbio-molecular-workbench-empty-actions" });

    // On the Cloning tab the assemblies do not need an open plasmid: each picks
    // its sources from the vault, so they open from here, beside the ways to get a plasmid.
    const emptyScope = { file: this.currentFile ?? null, workbench: this };
    const renderCloningLaunchers = (): void => {
      if (this.activeTab !== "cloning") return;
      for (const item of CLONING_WORKFLOW_GROUPS[0].actions) {
        const action = WORKFLOW_DOCK_ACTIONS.find((candidate) => candidate.id === item.actionId);
        const commandId = action?.commandId;
        if (!commandId) continue;
        this.renderToolbarButton(actions, item.label, action.icon ?? "workflow", () => {
          executeWorkbenchCommand(this.app, commandId, undefined, emptyScope);
        }, { actionId: item.actionId });
      }
      if (kind === "no-file") return;
      this.renderToolbarButton(actions, "Start with a sequence", "file-plus", () => {
        executeWorkbenchCommand(this.app, "new-plasmid", undefined, emptyScope);
      });
      this.renderToolbarButton(actions, "Plasmid library", "library-big", () => {
        executeWorkbenchCommand(this.app, "open-library", undefined, emptyScope);
      });
    };

    if (kind === "no-file") {
      title.setText("No plasmid note open.");
      body.setText("Open a plasmid note to show it here.");
      renderCloningLaunchers();
      this.renderToolbarButton(actions, "Start with a sequence", "file-plus", () => {
        executeWorkbenchCommand(this.app, "new-plasmid", undefined, emptyScope);
      });
      this.renderToolbarButton(actions, "Plasmid library", "library-big", () => {
        executeWorkbenchCommand(this.app, "open-library", undefined, emptyScope);
      });
      return;
    }

    if (kind === "not-markdown") {
      title.setText("Active file is not a plasmid note.");
      body.setText(`${this.currentFile?.path ?? "The active file"} is not a markdown note. Open a plasmid note and run the workbench command again.`);
      renderCloningLaunchers();
      return;
    }

    if (kind === "read-error") {
      title.setText("Could not read source note.");
      body.setText(this.snapshot?.parseErrors[0] ?? "Obsidian could not read the active file.");
      return;
    }

    if (kind === "parse-error") {
      title.setText("Plasmid block needs attention.");
      const errors = this.snapshot?.parseErrors ?? [];
      body.setText(errors.length > 0 ? errors.join("\n") : "The plasmid block could not be parsed.");
      if (this.currentFile) {
        this.renderToolbarButton(actions, "Open source", "file-text", () => {
          this.openSourceNote(this.currentFile);
        });
      }
      return;
    }

    // a note whose properties say it is a plasmid, with no map yet,
    // is offered its sequence here; any other note is told plainly what it lacks.
    const noteName = this.currentFile?.basename ?? "This note";
    const file = this.currentFile;
    const snapshot = this.snapshot;
    if (file && snapshot && plasmidNoteNeedsSequence(snapshot.source)) {
      title.setText("This plasmid has no sequence yet.");
      body.setText(`Add the sequence of ${noteName} to draw its map here and in the note.`);
      const add = this.renderToolbarButton(actions, "Add sequence…", "file-input", () => this.openAddSequence(snapshot), { actionId: "add-sequence" });
      add.addClass("mod-cta");
    } else {
      title.setText("No plasmid map in this note.");
      body.setText(`${noteName} has no plasmid map. Open a plasmid note to see its map here.`);
    }
    const standing = snapshot && savedReviewStanding(readMolBioFrontmatterFromSource(snapshot.source).verification, null);
    if (standing) body.createEl("p", { text: `Verification · ${savedReviewStandingLabel(standing)}` });
    renderCloningLaunchers();
    if (this.currentFile) {
      this.renderToolbarButton(actions, "Open source", "file-text", () => {
        this.openSourceNote(this.currentFile);
      });
    }
  }

  private renderToolbarButton(
    parent: HTMLElement,
    label: string,
    iconName: string,
    onClick: () => void,
    options: string | WorkbenchToolbarButtonOptions = {},
  ): HTMLButtonElement {
    const opts: WorkbenchToolbarButtonOptions = typeof options === "string" ? { actionId: options } : options;
    const ariaLabel = opts.disabled && opts.disabledReason ? `${label}: ${opts.disabledReason}` : label;
    const buttonAttrs: Record<string, string> = {
      type: "button",
      "aria-label": ariaLabel,
      "data-full-text": ariaLabel,
      ...(opts.hint ? { title: opts.hint, "aria-description": opts.hint } : {}),
    };
    const button = parent.createEl("button", {
      cls: "molbio-molecular-workbench-button",
      attr: buttonAttrs,
    });
    if (opts.actionId) button.dataset.workbenchAction = opts.actionId;
    button.dataset.workbenchIcon = iconName;
    if (opts.iconOnly) button.classList.add("molbio-molecular-workbench-button--icon-only");
    if (opts.primary) button.classList.add("molbio-molecular-workbench-button--primary");
    if (opts.disabled) {
      button.disabled = true;
      if (opts.disabledReason) {
        button.dataset.disabledReason = opts.disabledReason;
        button.title = opts.disabledReason;
      }
    }
    setIcon(button.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), iconName);
    button.createSpan({ cls: "molbio-molecular-workbench-button-label", text: label });
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      if (button.disabled) return;
      onClick();
    });
    return button;
  }

  private renderPlasmidMetrics(meta: HTMLElement, plasmid: Plasmid): void {
    this.renderMetricChip(meta, `${formatBp(plasmid.length)} bp`);
    // No feature count here: the Features tab lists them, and the chip would crowd the topology menu.
    if (plasmid.multipart?.features.length) this.renderMetricChip(meta, workbenchCount(plasmid.multipart.features.length, "multipart", "multipart"), plasmid.multipart.explanation ?? "Supported joins · Read-only map parts; excluded from residue tracks");
    const label = plasmid.sequence ? `${plasmid.topology} dsDNA` : `${plasmid.topology} · length-only`;
    if (!this.snapshot?.file) {
      this.renderMetricChip(meta, label);
      return;
    }
    const name = `Change topology (${label})`;
    const button = meta.createEl("button", {
      cls: "molbio-molecular-workbench-chip molbio-workbench-topology-button",
      text: label,
      attr: { type: "button", "aria-label": name, "aria-haspopup": "menu", "aria-expanded": "false" },
    });
    setTooltip(button, name);
    setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), "chevron-down");
    button.addEventListener("click", () => {
      const snapshot = this.snapshot;
      if (!snapshot?.file || snapshot.plasmid !== plasmid) return;
      const menu = new Menu();
      menu.setUseNativeMenu?.(false);
      menu.addItem(item => item.setTitle("Topology").setIsLabel(true));
      for (const topology of ["circular", "linear"] as const) {
        menu.addItem(item => item.setTitle(topology === "circular" ? "Circular molecule" : "Linear molecule")
          .setChecked(topology === plasmid.topology)
          .onClick(() => {
            if (topology !== plasmid.topology && button.isConnected) void this.confirmTopologyChange(snapshot, topology, button);
          }));
      }
      this.showHeaderMenu(menu, button, button, undefined, "left");
      const toggle = Array.from(this.contentEl.querySelectorAll(".molbio-molecular-workbench-map-projection-toggle"))
        .find(el => el.getClientRects().length > 0);
      if (toggle) {
        const rect = button.getBoundingClientRect();
        // Where the start of the map's projection switch is below the button, the menu ends before the switch and
        // stays directly under the header. Where that would leave the button, it opens below the switch.
        const el = (menu as unknown as { dom?: HTMLElement }).dom;
        const box = el?.getBoundingClientRect();
        const keep = toggle.getBoundingClientRect();
        const right = Math.min(rect.right, keep.left - 4);
        if (el && box && box.left < keep.right && box.right > keep.left && box.bottom > keep.top && right > rect.left + rect.width / 2) {
          el.style.left = `${Math.max(0, right - box.width - 2)}px`;
        }
        keepMenuAboveBar(menu, this.statusStripEl, { x: rect.left, y: rect.bottom + 4 }, null, [toggle]);
      }
    });
  }

  private async confirmTopologyChange(snapshot: WorkbenchSnapshot, topology: Topology, opener?: HTMLButtonElement): Promise<void> {
    const { file, plasmid, revision } = snapshot;
    if (!file || !plasmid || !revision || opener?.disabled) return;
    const refuse = topologyChangeRefusal(plasmid, topology);
    if (refuse) {
      notify.warn(refuse);
      return;
    }
    const description = `Change topology to ${topology}`;
    const stale = "The note changed before topology could be saved. Reopen the topology menu and try again.";
    const path = file.path;
    if (opener) opener.disabled = true;
    try {
      if (!await confirmDialog(this.app, {
        title: `${description}?`,
        message: `This changes the map and which restriction sites can be cut.${topology === "linear" ? ` ${LINEAR_ENDS_NOTICE}` : ""}`,
        confirmText: topology === "linear" ? "Make linear" : "Make circular",
      })) return;
      this.endSequenceTypingRun();
      const reservation = reserveUndoOrder(file);
      await reservation.ready;
      this.beginWorkbenchWrite(path);
      try {
        if (this.currentFile !== file || file.path !== path) throw new Error(stale);
        let reviewedSource: string | undefined;
        const checkEditor = (source: string) => {
          if (openEditorDiffers(this.app, file, source)) throw new Error("The note has unsaved edits. Save them before changing topology.");
        };
        const committed = await processNoteTextWithActivity(this.app, file, (current) => {
          // Obsidian's read drops a byte-order mark that the atomic write still sees.
          if (file.path !== path || computeVaultRevision(current.replace(/^\uFEFF/, "")) !== revision) throw new Error(stale);
          checkEditor(current);
          reviewedSource = current;
          const next = changeTopologyInSource(current, topology);
          return { source: next, value: {
            before: extractPlasmidBlockBody(current),
            after: extractPlasmidBlockBody(next),
            topologyChange: { before: readTopologyProperties(current), after: readTopologyProperties(next) },
          } };
        }, { action: "edit", detail: description, by: "user" }, {
          preserveProperties: true,
          beforeCommit: () => {
            if (reviewedSource !== undefined) checkEditor(reviewedSource);
          },
        });
        if (!committed) return;
        const { before, after, topologyChange } = committed.value;
        const entry: UndoEntry = {
          description, snapshot: before, expectedSnapshot: after, timestamp: new Date().toISOString(),
          topologyChange,
        };
        const pinDelta = dropPinsForRewrite(this.app, path, this.snapshot?.plasmid?.features);
        if (pinDelta) entry.pinDelta = pinDelta;
        const stack = this.getFeatureUndoStack();
        stack?.push(path, entry);
        this.noteWorkbenchWriteRevision(path, committed.source);
        if (this.currentFile === file && file.path === path) {
          if (this.contentEl) await this.refreshFromFile(file);
          if (this.currentFile === file && file.path === path) {
            const content = this.contentEl;
            content?.querySelector<HTMLElement>(".molbio-workbench-topology-button")?.focus({ preventScroll: true });
            this.sequenceEditUndoNotice?.hide();
            this.sequenceEditUndoNotice = null;
            if (stack && content) this.offerSequenceEditUndo(file, entry, `Topology changed to ${topology}.`);
            else notify.ok(`Topology changed to ${topology}.`);
          }
        }
      } finally {
        reservation.release();
        await this.finishWorkbenchWrite(file, path);
        this.syncSequenceHistoryButtons();
      }
    } catch (error) {
      notify.error("Change topology", error instanceof AtomicVaultTextConflictError ? new Error(stale) : error);
    } finally {
      if (opener) {
        opener.disabled = false;
        if (opener.isConnected) opener.focus({ preventScroll: true });
      }
    }
  }

  private renderMetricChip(parent: HTMLElement, text: string, title = text): void {
    parent.createSpan({ cls: "molbio-molecular-workbench-chip", text, attr: { title } });
  }

  private renderStatusChip(parent: HTMLElement, chip: WorkbenchStatusChip): HTMLElement {
    const el = parent.createSpan({
      cls: "molbio-molecular-workbench-status-chip",
    });
    el.dataset.statusId = chip.id;
    el.dataset.statusTone = chip.tone;
    el.dataset.statusPriority = chip.priority;
    if (chip.id === "linear-tracks" || chip.priority === "fault") el.setAttribute("aria-label", chip.title);
    else if (chip.id !== "selected" || chip.label) el.title = chip.id === "selected" ? `${chip.label} ${chip.value}` : chip.title;
    if (chip.label) el.createSpan({ cls: "molbio-molecular-workbench-status-chip-label", text: chip.label });
    const value = el.createSpan({ cls: "molbio-molecular-workbench-status-chip-value" });
    setWorkbenchStatusChipValue(value, chip);
    return el;
  }

  private renderMetadataGrid(parent: HTMLElement, rows: Array<[string, string]>): HTMLElement {
    const grid = parent.createDiv({ cls: "molbio-molecular-workbench-meta-grid" });
    for (const [label, value] of rows) this.renderMetadataRow(grid, label, value);
    return grid;
  }

  private renderMetadataRow(grid: HTMLElement, label: string, value: string): HTMLElement {
    const row = grid.createDiv({
      cls: "molbio-molecular-workbench-meta-row",
      attr: {
        "aria-label": `${label}: ${value}`,
      },
    });
    row.createSpan({ cls: "molbio-molecular-workbench-meta-label", text: label });
    row.createSpan({ cls: `molbio-molecular-workbench-meta-value${label === "Notes" || label === "Protein" ? " is-multiline" : ""}`, text: value });
    return row;
  }

  private reconcileHiddenFeatureIds(plasmid: Plasmid): void {
    if (this.hiddenFeatureIds.size === 0) return;
    const current = new Set(plasmid.features.map((feature, index) => workbenchFeatureId(feature, index, plasmid.features)));
    for (const featureId of [...this.hiddenFeatureIds]) {
      if (!current.has(featureId)) this.hiddenFeatureIds.delete(featureId);
    }
  }

  private fileFromPath(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  private persistWorkbenchState(): void {
    // Any immediate save supersedes a queued interaction save. Clearing the
    // timer here prevents a later stale duplicate write after another control
    // (tab, rail, clear, close) has already persisted the newest state.
    if (this.workbenchStatePersistTimer !== 0) {
      window.clearTimeout(this.workbenchStatePersistTimer);
      this.workbenchStatePersistTimer = 0;
    }
    if (!this.stateStore) return;
    const prev = this.stateStore.load();
    // Convert the active selection contract into the persisted selection shape
    // (`selectedFeatureIds` and `selectedRange`).
    const persistedSelection = selectionContractToWorkbenchSelectionState(this.selection);
    const position = this.linearViewportPositionForState();
    const viewport: WorkbenchViewportState = {
      ...prev.viewport,
      linearStartBp: position.bp,
      linearStartOffsetPx: position.offsetPx,
      zoom: this.linearZoom,
      linearMapZoom: this.linearMapZoom,
      linearMapCenterBp: this.linearMapCenterBp,
      linearWrapMode: this.linearWrapMode,
      linearWrapBp: this.linearWrap,
      circularZoom: this.circularViewport.scale,
      panX: this.circularViewport.panX,
      panY: this.circularViewport.panY,
      circularRotationDeg: this.circularRotationDeg,
    };
    const filePath = this.currentFile?.path ?? null;
    this.stateStore.save({
      ...prev,
      activeFilePath: filePath,
      activeTab: this.activeTab,
      mapProjection: this.mapProjection,
      splitRatio: this.splitRatio,
      sequenceMapRatio: this.sequenceMapRatio,
      sequenceMapCollapsed: this.sequenceMapCollapsed,
      rightRail: {
        ...prev.rightRail,
        // Focus canvas is a reversible session affordance, not a saved layout
        // preference. Persist the state that will be restored on exit.
        open: this.preferredRightRailOpen(),
        activeTab: this.rightRailActiveTab,
        widthPx: this.rightRailWidthPx,
        compactOpen: this.rightRailCompactOpen,
      },
      selection: {
        ...prev.selection,
        ...persistedSelection,
      },
      viewport,
      leafMemory: filePath
        ? rememberWorkbenchLeafMemory(prev.leafMemory, {
          leafId: this.leafMemoryId(),
          filePath,
          selection: persistedSelection,
          viewport,
        })
        : prev.leafMemory,
    });
  }

  private scheduleWorkbenchStatePersist(delayMs = 220): void {
    if (!this.stateStore) return;
    if (this.workbenchStatePersistTimer !== 0) {
      window.clearTimeout(this.workbenchStatePersistTimer);
    }
    this.workbenchStatePersistTimer = window.setTimeout(() => {
      this.workbenchStatePersistTimer = 0;
      this.persistWorkbenchState();
    }, delayMs);
  }
}

function molecularWorkbenchTabFromLeafState(value: unknown): MolecularWorkbenchTabId | null {
  if (value === "linear-map") return "sequence";
  if (value === "plasmid-map") return "map";
  return typeof value === "string" && (WORKBENCH_TABS as readonly string[]).includes(value)
    ? value as MolecularWorkbenchTabId
    : null;
}

function molecularWorkbenchMapProjectionFromLeafState(
  state: MolecularWorkbenchLeafState,
): WorkbenchMapProjection | null {
  if (state.activeTab === "plasmid-map") return "circular";
  return state.mapProjection === "circular" || state.mapProjection === "linear"
    ? state.mapProjection
    : null;
}

function asMolecularWorkbenchLeafState(state: unknown): MolecularWorkbenchLeafState {
  return state && typeof state === "object" ? state as MolecularWorkbenchLeafState : {};
}

function filePathFromLeafState(state: MolecularWorkbenchLeafState): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(state, "file")) return undefined;
  return typeof state.file === "string" ? state.file : null;
}

function isMolecularWorkbenchRightRailTabId(value: unknown): value is WorkbenchRightRailTab {
  return typeof value === "string" && (WORKBENCH_RIGHT_RAIL_TABS as readonly string[]).includes(value);
}

function isWorkbenchRightRailTabId(value: unknown): value is WorkbenchRightRailTab {
  return typeof value === "string" && (WORKBENCH_RIGHT_RAIL_TABS as readonly string[]).includes(value);
}

function countWorkbenchPlasmidBlocks(markdown: string): number {
  return [...markdown.matchAll(/^(`{3,}|~{3,})plasmid(?:[ \t]+[^\r\n]*)?(?:\r?\n|$)/gm)].length;
}

function collectWikiLinks(markdown: string): string[] {
  const links = new Set<string>();
  const re = /\[\[([^\]|#]+)(?:[^\]]*)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const link = match[1]?.trim();
    if (link) links.add(link);
  }
  return [...links];
}

function workbenchRelationsInputs(app: App, snapshot: WorkbenchSnapshot, facts: ConnectionsVaultFacts) {
  const file = snapshot.file;
  const targetPath = file?.path ?? "";
  const origins = file ? collectWorkbenchPlasmidOrigins(app, file, snapshot.source, facts.pathResolver) : undefined;
  return {
    facts,
    targetPath,
    targetTitle: snapshot.plasmid?.name ?? file?.basename ?? "Active entity",
    origins,
    wikiLinks: file ? resolveWorkbenchWikiLinks(app, collectWikiLinks(snapshot.source), file.path, origins?.declaredReferences) : [],
    verificationLinks: file ? collectWorkbenchVerificationLinks(app, file) : [],
    primerLinks: snapshot.plasmid && file ? collectWorkbenchPrimerLinks(app, facts, targetPath) : [],
    maxDepth: 4,
  };
}

function workbenchRelationAttachmentPaths(
  app: App, { origins, verificationLinks }: ReturnType<typeof workbenchRelationsInputs>,
): ReadonlySet<string> {
  const paths = new Set<string>();
  const recordedPath = origins?.importSource?.recordedPath;
  if (recordedPath) paths.add(recordedPath);
  for (const link of verificationLinks) {
    const review = app.vault.getAbstractFileByPath(link.path);
    if (!(review instanceof TFile)) continue;
    for (const snapshot of readMsaReviewSnapshots(app, review)) {
      for (const dependency of snapshot.reviewedSources ?? []) paths.add(dependency.path);
    }
  }
  return paths;
}

// Relations type names, icons, and direction labels live with the relation
// model so the table, its filter, and tests share one policy.
function relationIconForType(type: WorkbenchRelevantItemType, verdict?: string): string {
  return workbenchRelationTypeIcon(type, verdict);
}

function relationTypeLabel(type: WorkbenchRelevantItemType): string {
  return workbenchRelationTypeLabel(type);
}

export { workbenchReferenceLabel };

function rangeForFeature(feature: Feature, source: WorkbenchSelectionSource): WorkbenchSelectedRange {
  return {
    startBp: feature.start,
    endBp: feature.end,
    strand: feature.strand === 1 ? "+" : feature.strand === -1 ? "-" : "both",
    source,
    kind: "range",
    label: feature.name,
  };
}

function selectedRangeFromLinearSelection(
  plasmid: Plasmid,
  layout: LinearLayout,
  sel: { kind?: "cursor" | "range"; start: number; end: number; anchor: number; wrapTail?: { lo: number; hi: number } | null },
): WorkbenchSelectedRange | null {
  const lo = Math.min(sel.start, sel.end);
  const hi = Math.max(sel.start, sel.end);
  const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
  const absStart = rangeOffsetToAbsolutePosition(lo, layout.rangeStart, plasmid.length, isWrappingRange);
  const absEnd = rangeOffsetToAbsolutePosition(sel.wrapTail?.hi ?? hi, layout.rangeStart, plasmid.length, isWrappingRange);
  if (absStart == null || absEnd == null) return null;
  return {
    startBp: absStart,
    endBp: absEnd,
    strand: "both",
    source: "sequence",
    kind: sel.kind ?? (lo === hi ? "cursor" : "range"),
  };
}

function findFeatureByIdentityForWorkbench(
  plasmid: Plasmid,
  target: Feature,
  preferredIndex?: number,
): { feature: Feature; index: number; id: string } | null {
  const index = resolveDisplayedFeatureIndex(plasmid.features, target, preferredIndex);
  if (index === null) return null;
  const feature = plasmid.features[index];
  return { feature, index, id: workbenchFeatureId(feature, index, plasmid.features) };
}

function linearFeatureSegments(feature: Feature, length: number): Array<{ left: number; width: number }> {
  if (!Number.isFinite(length) || length <= 0) return [{ left: 0, width: 100 }];
  const startBp = clamp(Math.floor(feature.start), 1, length);
  const endBp = clamp(Math.floor(feature.end), 1, length);
  if (feature.end >= feature.start) {
    return [linearFeatureSegmentToPct(startBp, endBp, length)];
  }
  return [
    linearFeatureSegmentToPct(startBp, length, length),
    linearFeatureSegmentToPct(1, endBp, length),
  ];
}

function linearFeatureSegmentToPct(startBp: number, endBp: number, length: number): { left: number; width: number } {
  const left = clamp(((startBp - 1) / length) * 100, 0, 100);
  const right = clamp((endBp / length) * 100, 0, 100);
  return {
    left,
    width: Math.max(0.45, right - left),
  };
}

function statusMetricsForPlasmid(plasmid: Plasmid): WorkbenchStatusViewMetrics {
  return {
    startBp: plasmid.length > 0 ? 1 : null,
    endBp: plasmid.length > 0 ? plasmid.length : null,
    lengthBp: plasmid.length > 0 ? plasmid.length : null,
    gcPercent: plasmid.sequence ? gcContent(plasmid.sequence) : null,
    selectedText: "none",
  };
}

function statusMetricsForLayout(
  plasmid: Plasmid,
  layout: LinearLayout,
  selectedText = "none",
): WorkbenchStatusViewMetrics {
  return {
    startBp: layout.rangeStart,
    endBp: layout.rangeEnd,
    lengthBp: layout.totalBases,
    gcPercent: plasmid.sequence ? gcContent(rangeSequenceForLayout(plasmid, layout)) : null,
    selectedText,
  };
}

/**
 * Compute the bottom-strip numeric metrics (Start/End/Length/GC/Tm) for the
 * active selection — a selected feature or a range selection. Returns null when
 * nothing is selected, in which case the strip falls back to the visible-range
 * metrics. GC/Tm are computed from the selected subsequence; Tm uses the shared
 * nearest-neighbor estimator (NaN-safe) and is null when too short / no sequence.
 */
function computeWorkbenchSelectionMetrics(
  plasmid: Plasmid | null,
  selected: { feature: Feature } | null,
  range: WorkbenchSelectedRange | null,
): { startBp: number; endBp: number; lengthBp: number; gcPercent: number | null; tmCelsius: number | null } | null {
  if (!plasmid || plasmid.length <= 0) return null;
  if (selected) {
    const feature = selected.feature;
    const seq = featureSequence(plasmid, feature) ?? "";
    const lengthBp = feature.end >= feature.start
      ? feature.end - feature.start + 1
      : plasmid.length - feature.start + 1 + feature.end;
    return {
      startBp: feature.start,
      endBp: feature.end,
      lengthBp,
      gcPercent: seq.length > 0 ? gcContent(seq) : null,
      tmCelsius: finiteSelectionTm(seq),
    };
  }
  if (range && range.kind !== "cursor") {
    const sequence = plasmid.sequence ?? "";
    const seq = sequence
      ? workbenchRangeSegments(range, plasmid.length, plasmid.topology)
          .map((segment) => sequence.slice(segment.startBp - 1, segment.endBp))
          .join("")
          .toUpperCase()
      : "";
    return {
      startBp: range.startBp,
      endBp: range.endBp,
      lengthBp: workbenchRangeLength(range, plasmid.length, plasmid.topology),
      gcPercent: seq.length > 0 ? gcContent(seq) : null,
      tmCelsius: finiteSelectionTm(seq),
    };
  }
  return null;
}

/** Shortest selection the status bar estimates Tm for; matches the inline view's 10–60 bp readout. */
const MIN_STATUS_TM_BASES = 10;

function finiteSelectionTm(seq: string): number | null {
  // Nearest-neighbour Tm on a few bases is meaningless (a 3 bp selection
  // yields -109.8 °C), so short selections show no estimate.
  if (!seq || seq.length < MIN_STATUS_TM_BASES) return null;
  const { tm } = safeTm(seq);
  return Number.isFinite(tm) ? tm : null;
}

function linearTrackStateEqualForRail(
  prev: WorkbenchLinearTrackState | null,
  next: WorkbenchLinearTrackState,
): boolean {
  return !!prev
    && prev.activeTracks.join("\u0000") === next.activeTracks.join("\u0000")
    && prev.featureLayout === next.featureLayout
    && prev.annotationPanelVisible === next.annotationPanelVisible
    && prev.renderer === next.renderer
    && prev.workerLayout === next.workerLayout;
}

function selectionStatusText(
  plasmid: Plasmid,
  layout: LinearLayout,
  sel: { start: number; end: number; anchor: number } | null,
): string {
  if (!sel) return "none";
  const lo = Math.min(sel.start, sel.end);
  const hi = Math.max(sel.start, sel.end);
  const isWrappingRange = plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
  const absStart = rangeOffsetToAbsolutePosition(lo, layout.rangeStart, plasmid.length, isWrappingRange);
  const absEnd = rangeOffsetToAbsolutePosition(hi, layout.rangeStart, plasmid.length, isWrappingRange);
  if (absStart == null || absEnd == null) return "none";
  const sequence = rangeSequenceForLayout(plasmid, layout).slice(lo, hi + 1);
  if (lo === hi) return `${formatBp(absStart)}${sequence ? ` · ${sequence}` : ""}`;
  const gc = sequence.length > 0 ? gcContent(sequence) : 0;
  return `${formatBpRange(absStart, absEnd)} · ${formatBp(hi - lo + 1)} bp · GC ${gc.toFixed(1)}%`;
}

function rangeSequenceForLayout(plasmid: Plasmid, layout: LinearLayout): string {
  const sequence = plasmid.sequence ?? "";
  if (!sequence) return "";
  if (plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd) {
    return (
      sequence.slice(layout.rangeStart - 1) +
      sequence.slice(0, layout.rangeEnd)
    ).toUpperCase();
  }
  return sequence.slice(layout.rangeStart - 1, layout.rangeEnd).toUpperCase();
}

function findSelectedFeature(
  plasmid: Plasmid | null | undefined,
  selectedFeatureId: string | null,
): { feature: Feature; index: number; id: string } | null {
  if (!plasmid || selectedFeatureId === null) return null;
  for (let index = 0; index < plasmid.features.length; index++) {
    const feature = plasmid.features[index];
    const id = workbenchFeatureId(feature, index, plasmid.features);
    if (id === selectedFeatureId) return { feature, index, id };
  }
  return null;
}

function linearRestrictionLabelMatchesRange(label: HTMLElement, range: WorkbenchSelectedRange): boolean {
  if (range.restrictId && label.dataset.restrictId) return label.dataset.restrictId === range.restrictId;
  const datasetPosition = Number(label.dataset.restrictPosition);
  const positionMatch = Number.isFinite(datasetPosition) ? null : label.title.match(/\bat position\s+(\d+)\b/i);
  const position = positionMatch ? Number(positionMatch[1]) : NaN;
  const resolvedPosition = Number.isFinite(datasetPosition) ? datasetPosition : position;
  if (!Number.isFinite(resolvedPosition) || resolvedPosition !== Math.floor(range.startBp)) return false;
  const enzyme = label.dataset.restrictEnzyme ?? label.querySelector<HTMLElement>(".molbio-seq-restrict-name")?.textContent?.trim() ?? "";
  return range.label == null || enzyme === range.label;
}

function linearRestrictionRegionMatchesRange(region: HTMLElement, range: WorkbenchSelectedRange): boolean {
  if (range.restrictId && region.dataset.restrictId) {
    return region.dataset.restrictId === range.restrictId;
  }
  const position = Number(region.dataset.restrictPosition);
  if (!Number.isFinite(position) || position !== Math.floor(range.startBp)) return false;
  const enzyme = region.dataset.restrictEnzyme ?? "";
  return range.label == null || enzyme === range.label;
}

function linearRestrictionSchematicElementMatchesRange(el: SVGElement, range: WorkbenchSelectedRange): boolean {
  const restrictId = el.getAttribute("data-restrict-id");
  if (range.restrictId && restrictId) return restrictId === range.restrictId;
  const position = Number(el.getAttribute("data-position"));
  if (!Number.isFinite(position) || position !== Math.floor(range.startBp)) return false;
  const enzyme = el.getAttribute("data-enzyme") ?? "";
  return range.label == null || enzyme === range.label;
}

interface WorkbenchRestrictionCut {
  site: RestrictionSite;
  geometry: RestrictionCutGeometry;
  id: string;
}

/** One compact Properties row: its cells in order, its screen-reader name, and the selection it makes. */
interface WorkbenchPropertyRow {
  cells: string[];
  label: string;
  select: () => void;
  /** a feature row's colour, the arc's on the map, drawn as a swatch before its cells. */
  swatch?: string;
  /** What the swatch keys to on the map: the feature's class (Monotone) and whether a drawn primer stands for it. */
  swatchKey?: { feature: Feature; id: string };
}

interface ResolvedWorkbenchRestrictionCut extends WorkbenchRestrictionCut {
  enzymeCutCount: number;
}

function resolveWorkbenchRestrictionCutFromEnzymes(
  plasmid: Plasmid,
  range: WorkbenchSelectedRange,
  enzymes: readonly Enzyme[],
): ResolvedWorkbenchRestrictionCut | null {
  const cuts = scanWorkbenchRestrictionCuts(plasmid, enzymes);
  const byId = range.restrictId
    ? cuts.find((cut) => cut.id === range.restrictId)
    : null;
  if (byId) return byId;
  return cuts.find((cut) => workbenchRestrictionCutMatchesRange(cut, range)) ?? null;
}

function scanWorkbenchRestrictionCuts(
  plasmid: Plasmid,
  enzymes: readonly Enzyme[],
): ResolvedWorkbenchRestrictionCut[] {
  const seq = plasmid.sequence ?? "";
  if (!seq) return [];
  const entries = getCachedRestrictionSites(seq, enzymes, plasmid.topology)
    .flatMap((site): WorkbenchRestrictionCut[] => {
      const geometry = restrictionCutGeometry(site, plasmid.length, plasmid.topology);
      return geometry ? [{ site, geometry, id: restrictionCutId(site, geometry) }] : [];
    });
  const countsByEnzyme = new Map<string, number>();
  for (const entry of entries) {
    countsByEnzyme.set(entry.site.enzyme.name, (countsByEnzyme.get(entry.site.enzyme.name) ?? 0) + 1);
  }
  return entries.map((entry) => ({
    ...entry,
    enzymeCutCount: countsByEnzyme.get(entry.site.enzyme.name) ?? 0,
  }));
}

function workbenchRestrictionCutMatchesRange(cut: WorkbenchRestrictionCut, range: WorkbenchSelectedRange): boolean {
  const expectedStart = Math.floor(range.startBp);
  const expectedEnd = Math.floor(range.endBp);
  const enzymeMatches = !range.label || cut.site.enzyme.name.toLowerCase() === range.label.toLowerCase();
  if (!enzymeMatches) return false;
  if (
    cut.geometry.recognitionStart === expectedStart
    && cut.geometry.recognitionEnd === expectedEnd
  ) {
    return true;
  }
  if (cut.geometry.topCutPosition === expectedStart) {
    return expectedEnd === expectedStart || cut.geometry.topCutPosition === expectedEnd;
  }
  if (cut.site.position === expectedStart) {
    return expectedEnd === expectedStart || cut.site.position === expectedEnd;
  }
  return false;
}

function formatWorkbenchRestrictionCutType(site: RestrictionSite, geometry: RestrictionCutGeometry): string {
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) return "blunt";
  const side = geometry.overhangKind === "5prime" ? "5' sticky" : "3' sticky";
  const prefix = site.enzyme.typeIIs ? "Type IIS " : "";
  return `${prefix}${geometry.overhangLength} bp ${side}`;
}

function formatWorkbenchRestrictionInspectorSummary(site: RestrictionSite, geometry: RestrictionCutGeometry): string {
  return [
    formatWorkbenchRestrictionCutType(site, geometry),
    `top ${formatBp(geometry.topCutPosition)}`,
    `bottom ${formatBp(geometry.bottomCutPosition)}`,
    `site ${formatBpRange(geometry.recognitionStart, geometry.recognitionEnd)}`,
  ].join(" · ");
}

function formatWorkbenchRestrictionOverhangSpan(geometry: RestrictionCutGeometry): string {
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) {
    return `cut ${formatBp(geometry.topCutPosition)}`;
  }
  return `${formatBpRange(geometry.overhangStartPosition, geometry.overhangEndPosition)} (${geometry.overhangLength} bp)`;
}

function formatWorkbenchRestrictionCutClass(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  plasmidLength?: number,
  topology?: "linear" | "circular",
): string {
  const meta = site.enzyme.typeIIs;
  if (!meta) return "Type II";
  const topDelta = relativeWorkbenchTypeIIsCutOffset(site, geometry, geometry.topCutPosition, plasmidLength, topology);
  const bottomDelta = relativeWorkbenchTypeIIsCutOffset(site, geometry, geometry.bottomCutPosition, plasmidLength, topology);
  return `Type IIS ${formatWorkbenchSignedOffset(topDelta)}/${formatWorkbenchSignedOffset(bottomDelta)}`;
}

function formatWorkbenchRestrictionTypeIIsOffset(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  plasmidLength: number,
  topology: "linear" | "circular",
): string | null {
  if (!site.enzyme.typeIIs) return null;
  const topDelta = relativeWorkbenchTypeIIsCutOffset(site, geometry, geometry.topCutPosition, plasmidLength, topology);
  const bottomDelta = relativeWorkbenchTypeIIsCutOffset(site, geometry, geometry.bottomCutPosition, plasmidLength, topology);
  return `cuts top ${formatWorkbenchSignedOffset(topDelta)} · bottom ${formatWorkbenchSignedOffset(bottomDelta)} from site ${formatBpRange(geometry.recognitionStart, geometry.recognitionEnd)}`;
}

function relativeWorkbenchTypeIIsCutOffset(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  cutPosition: number,
  plasmidLength?: number,
  topology?: "linear" | "circular",
): number {
  const anchor = site.strand === -1
    ? geometry.recognitionStart - 1
    : geometry.recognitionEnd;
  let delta = cutPosition - anchor;
  if (topology === "circular" && plasmidLength && plasmidLength > 0) {
    const half = plasmidLength / 2;
    if (delta > half) delta -= plasmidLength;
    if (delta < -half) delta += plasmidLength;
  }
  return delta;
}

function formatWorkbenchSignedOffset(value: number): string {
  if (value === 0) return "0";
  return value > 0 ? `+${value}` : String(value);
}

function formatWorkbenchRestrictionCutLabel(
  site: RestrictionSite,
  geometry: RestrictionCutGeometry,
  enzymeCutCount: number,
  plasmidLength?: number,
  topology?: "linear" | "circular",
): string {
  return [
    `${site.enzyme.name} (${site.enzyme.recognition})`,
    enzymeCutCount === 1 ? "unique cutter" : workbenchCount(enzymeCutCount, "site", "sites"),
    `recognition ${formatBpRange(geometry.recognitionStart, geometry.recognitionEnd)}`,
    `top nick after ${formatBp(geometry.topCutPosition)}`,
    `bottom nick after ${formatBp(geometry.bottomCutPosition)}`,
    formatWorkbenchRestrictionCutType(site, geometry),
    formatWorkbenchRestrictionCutClass(site, geometry, plasmidLength, topology),
  ].join(", ");
}

function isSelectedRestrictionCut(
  site: RestrictionSite,
  cutPosition: number,
  range: WorkbenchSelectedRange | null,
  restrictId?: string,
): boolean {
  if (range?.kind !== "restriction-site") return false;
  if (range.restrictId && restrictId) return range.restrictId === restrictId;
  return range.startBp === cutPosition
    && range.endBp === cutPosition
    && range.label?.toLowerCase() === site.enzyme.name.toLowerCase();
}

/**
 * Where the reader is reading: the first base of the first row whose bases
 * line shows whole, that line's top on screen, and its distance below the
 * row's top.
 */
type SequenceReadingAnchor = { bp: number; basesTop: number; basesOffset: number };

/** How long the sequence pane holds the reader's place while rebuilt rows settle. */
const SEQUENCE_PLACE_HOLD_MS = 600;

/**
 * Put a sequence pane back at `scrollTop` after its rows were rebuilt. Rebuilt
 * rows start at estimated heights, so the scroll height can be short for a
 * few frames and the browser clamps the first write: otherwise an edit near
 * the end of a plasmid can jump upward while rows settle. Re-apply the value
 * while the rows grow back, for a few frames at most.
 */
function restoreSequenceScrollTop(owner: HTMLElement, scrollTop: number, framesLeft = 12): void {
  owner.scrollTop = scrollTop;
  if (Math.abs(owner.scrollTop - scrollTop) < 1 || framesLeft <= 0) return;
  const clampedAt = owner.scrollTop;
  requestAnimationFrame(() => {
    // Scroll anchoring may nudge a clamped value by a few pixels as rows
    // settle; a larger move is the reader scrolling, which wins.
    if (!owner.isConnected || Math.abs(owner.scrollTop - clampedAt) > 48) return;
    restoreSequenceScrollTop(owner, scrollTop, framesLeft - 1);
  });
}

function workbenchFeatureUndoDescription(result: FeatureSaveResult): string {
  if (result.mode === "add") return `Add feature '${result.name}'`;
  return `Edit feature '${result.previous?.name ?? result.name}'`;
}

function workbenchFeatureTargetFromSaveResult(
  result: FeatureSaveResult,
): Feature {
  return {
    ...result.previous,
    id: result.featureId ?? result.previous?.id,
    color: result.colorOverride,
    shape: result.shape,
    name: result.name,
    start: result.start,
    end: result.end,
    strand: featureSaveStrandNumber(result.strand),
    type: result.type,
  };
}

function workbenchFeatureActivityDetail(result: FeatureSaveResult): string {
  const strandSym = featureSaveStrandGlyph(result.strand);
  const coords = `${result.start}..${result.end}`;
  if (result.mode === "add") {
    return `${result.name} at ${coords} (${strandSym}, ${formatFeatureTypeLabel(result.type)})`;
  }

  return result.previous ? featureEditActivityDetail(result.previous, {
    name: result.name, start: result.start, end: result.end,
    strand: featureSaveStrandNumber(result.strand), type: result.type,
    shape: result.shape, color: result.colorOverride,
  }) || `${result.name} at ${coords}` : `${result.name} at ${coords}`;
}

function workbenchDirectFeatureMutationLabels(
  previous: Feature,
  next: Feature,
  mutation: FeatureDirectManipulation,
): { undo: string; activity: string; notice: string } {
  const name = previous.name || "feature";
  if (mutation.kind === "reverse-strand") {
    return {
      undo: `Reverse strand '${name}'`,
      activity: `${name}: strand ${formatFeatureStrand(previous.strand)} → ${formatFeatureStrand(next.strand)}`,
      notice: `Reversed strand for "${name}".`,
    };
  }
  if (mutation.kind === "change-color") {
    return {
      undo: `Change color '${name}'`,
      activity: `${name}: color ${previous.color ?? "automatic"} → ${next.color ?? "automatic"}`,
      notice: `Changed color for "${name}".`,
    };
  }
  const operation = mutation.kind === "resize" ? "Resize" : "Nudge";
  return {
    undo: `${operation} feature '${name}'`,
    activity: `${name}: ${previous.start}..${previous.end} → ${next.start}..${next.end}`,
    notice: `${operation}d "${name}" to ${next.start}..${next.end}.`,
  };
}

function workbenchDirectFeatureMutationQueueKey(
  filePath: string,
  feature: Feature,
  yamlIndex: number,
  features: readonly Feature[],
): string {
  // Index keys keep queued edits on a row independent of mutable coordinates.
  const id = workbenchFeatureId(feature, yamlIndex, features);
  const identity = id === feature.id ? `id:${id}` : `index:${yamlIndex}:${feature.id ?? ""}:${feature.name}:${feature.type}`;
  return `${filePath}\u0000${identity}`;
}

function workbenchDirectFeatureNoopMessage(
  feature: Feature,
  mutation: FeatureDirectManipulation,
): string {
  const name = feature.name || "feature";
  if (mutation.kind === "reverse-strand") return `"${name}" has no strand to reverse.`;
  if (mutation.kind === "change-color") return `"${name}" already uses that color.`;
  return `"${name}" is already at that boundary.`;
}

function featureSaveStrandGlyph(strand: FeatureSaveResult["strand"]): string {
  if (strand === "-") return "−";
  if (strand === "+") return "+";
  return "·";
}

function featureSaveStrandNumber(strand: FeatureSaveResult["strand"]): Feature["strand"] {
  if (strand === "-") return -1;
  if (strand === "+") return 1;
  return 0;
}

function formatFeatureSelection(feature: Feature): string {
  return `${feature.name} ${formatBpRange(feature.start, feature.end)}`;
}

function formatFeatureStrand(strand: Feature["strand"]): string {
  if (strand === 1) return "+";
  if (strand === -1) return "-";
  return "both";
}

/** the rail names what is selected; its start, end and length are the status bar's, once. */
function selectedRangeHeading(range: WorkbenchSelectedRange, plasmid: Plasmid): string {
  if (range.kind === "restriction-site") return "Recognition site";
  if (selectedRangeLength(range, plasmid.length, plasmid.topology) !== 1) return "Selected range";
  const base = plasmid.sequence?.[range.startBp - 1]?.toUpperCase();
  return base ? `Base ${base}` : "One base";
}

function formatSelectedRange(range: WorkbenchSelectedRange, plasmid: Plasmid): string {
  if (range.kind === "cursor") return formatBp(range.startBp);
  const length = selectedRangeLength(range, plasmid.length, plasmid.topology);
  const prefix = range.kind === "restriction-site" ? "Recognition site" : "Range";
  if (length === 1 && range.kind !== "restriction-site") {
    const base = plasmid.sequence?.[range.startBp - 1]?.toUpperCase();
    return `${formatBp(range.startBp)}${base ? ` · ${base}` : ""}`;
  }
  return `${prefix} ${formatBpRange(range.startBp, range.endBp)} · ${formatBp(length)} bp`;
}

function selectedRangeSequencePreview(
  plasmid: Plasmid,
  range: WorkbenchSelectedRange,
  maxBp = 240,
): { available: boolean; preview: string | null; truncatedBp: number } {
  const strand = range.strand === "-" ? -1 : 1;
  const sequence = extractRange(plasmid, range.startBp, range.endBp, strand);
  if (sequence === null) return { available: false, preview: null, truncatedBp: 0 };
  const preview = sequence.slice(0, maxBp);
  return {
    available: true,
    preview,
    truncatedBp: Math.max(0, sequence.length - preview.length),
  };
}

function selectedRangeLength(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): number {
  return workbenchRangeLength(range, plasmidLength, topology);
}

function rangeSegments(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): Array<{ startBp: number; endBp: number }> {
  return workbenchRangeSegments(range, plasmidLength, topology);
}

function linearRangeSegments(
  range: WorkbenchSelectedRange,
  plasmidLength: number,
  topology: Plasmid["topology"],
): Array<{ left: number; width: number }> {
  return rangeSegments(range, plasmidLength, topology).map((segment) =>
    linearFeatureSegmentToPct(segment.startBp, segment.endBp, plasmidLength),
  );
}

function workbenchRangeCenterBp(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): number {
  const length = Math.max(1, Math.floor(plasmidLength));
  const startBp = clamp(Math.round(range.startBp), 1, length);
  const selectedLength = Math.max(1, workbenchRangeLength(range, length, topology));
  return ((startBp - 1 + Math.floor((selectedLength - 1) / 2)) % length) + 1;
}

function normalizeWorkbenchRotationDeg(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

function formatNullableBp(value: number | null): string {
  return value == null ? "-" : formatBp(value);
}

function canonicalWorkbenchDigestEnzymeNames(
  names: readonly string[],
  resolveEnzyme: RestrictionEnzymeNameResolver = restrictionEnzymeNameResolver(),
): string[] {
  const unique = new Set<string>();
  for (const raw of names) {
    const enzyme = resolveEnzyme(raw);
    if (enzyme) unique.add(enzyme.name);
  }
  return [...unique].sort((a, b) => a.localeCompare(b));
}

function commonPlusActiveRestrictionEnzymes(active: readonly Enzyme[]): Enzyme[] {
  const byName = new Map<string, Enzyme>();
  for (const enzyme of COMMON_ENZYMES) byName.set(enzyme.name.toLowerCase(), enzyme);
  for (const enzyme of active) byName.set(enzyme.name.toLowerCase(), enzyme);
  return [...byName.values()];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeWorkbenchBp(
  value: number,
  plasmidLength: number,
  topology: Plasmid["topology"],
): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(plasmidLength) || plasmidLength <= 0) return null;
  const rounded = Math.round(value);
  if (topology === "circular") {
    return ((rounded - 1) % plasmidLength + plasmidLength) % plasmidLength + 1;
  }
  return clamp(rounded, 1, plasmidLength);
}

function cloneWorkbenchRevealIntent(intent: WorkbenchLinearRevealIntent): WorkbenchLinearRevealIntent {
  if (intent.kind === "feature") return { kind: "feature", featureId: intent.featureId };
  if (intent.kind === "position") return { kind: "position", targetBp: intent.targetBp };
  return { kind: "range", range: { ...intent.range }, targetBp: intent.targetBp };
}

/** The element an event came from, whichever window it lives in (a pop-out's elements fail `instanceof` here). */
function eventElement(target: EventTarget | null): Element | null {
  return (target as Node | null)?.nodeType === 1 ? target as Element : null;
}

function isInteractiveRelevantRowTarget(target: EventTarget | null): boolean {
  return Boolean(eventElement(target)?.closest("button, input, select, textarea, a"));
}

function isWorkbenchEditableShortcutTarget(target: EventTarget | null): boolean {
  return Boolean(eventElement(target)?.closest("input, textarea, select, button, a, [contenteditable='true'], [contenteditable='']"));
}

class WorkbenchRelationPicker extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly sourceFile: TFile) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder("Choose a note to link");
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((file) => file.path !== this.sourceFile.path);
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(target: TFile): void {
    const link = this.app.fileManager.generateMarkdownLink(target, this.sourceFile.path);
    void this.app.vault.process(this.sourceFile, (source) => {
      if (source.includes(link)) return source;
      return `${source}${source.endsWith("\n") ? "\n" : "\n\n"}See also ${link}\n`;
    }).catch((error) => notify.error("Link note", error));
  }
}

/** Older layouts have no in-row offset; invalid pixels must never reach scrollTop. */
function normalizeReadingAnchorOffsetPx(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}
