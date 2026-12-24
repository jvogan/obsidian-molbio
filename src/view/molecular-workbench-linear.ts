import { focusWorkbenchSequenceInput, syncCutControlRow } from "./workbench-sequence-controls";
import type { App, TFile } from "obsidian";
import { getMolBioPlugin } from "../plugin-id";
import { computeLinearLayout, type LinearLayout, type LinearLayoutOptions } from "../plasmid/linear-layout";
import { isWholeRecordSourceFeature } from "../plasmid/display-features";
import { precomputeLinearLayoutOptions } from "../plasmid/layout-precompute";
import { installLinearControlsStackBoundary } from "./workbench-linear-controls-boundary";
import {
  monospaceCellEm,
  renderLinearSequence,
  shouldUseCanvasRendererForLength,
  type ChipPartialRefreshCallbacks,
  type LinearActionPanelState,
  type PinnedSequenceChange,
  type PinnedSequenceTranslation,
  type RenderLinearOptions,
} from "../plasmid/linear-render";
import {
  normalizeStoredFilePins,
  toStoredFilePins,
  type PinChange,
  type StoredFileTranslationPins,
} from "../plasmid/translation-pins";
import {
  DEFAULT_GENETIC_CODE_ID,
  formatGeneticCodeContext,
  formatReadingFrameLabel,
  type GeneticCodeId,
} from "../plasmid/bio";
import type { MapPrimerSite, PrimerBindingSite } from "../plasmid/primer-binding-scan";
import type { Feature, Plasmid } from "../plasmid/types";
import { COMMON_ENZYMES, enzymeSetFingerprint, resolveEnzymeSelection, type Enzyme, type RestrictionSite } from "../plasmid/restrict";
import type { SequenceEditRequest } from "../plasmid/sequence-edit";
import { notify } from "../util/notify";
import { describeFrameList, translationModeLabel } from "../plasmid/translation-labels";
import { buildReverseComplementRangeNote } from "../plasmid/derived-notes";
import { ensureGeneratedOutputFolder, generatedOutputFolder, generatedOutputName, outputIdentityName } from "../vault-names";
import { formatNoteReference } from "../note-references";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { logActivity } from "./activity-log";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { keepReadingRowInView } from "./sequence-reading-row";
import { CreatePrimerFromSelectionModal } from "./create-primer-modal";
import {
  attachFrameSelector,
  attachJumpInput,
  attachSearchBar,
  attachTrackChips,
  buildAnnotationPanel,
  openSelectionTranslationModal,
  type FrameChipsRef,
} from "./linear-sequence-view";

const DEFAULT_WORKBENCH_WRAP = 60;
const LOCAL_LINEAR_RERENDER_DEBOUNCE_MS = 80;
/** Quiet time after the last zoom step before feature and enzyme names are fitted to the new size. */
const NAME_METRICS_SETTLE_MS = 160;

// wrapTail carries the post-origin [1..end] half of an origin-spanning
// selection so it persists across rerenders (chip toggle / CRUD) — without it an
// origin-spanning feature renders half-highlighted after any rerender.
type LinearSelection = { kind?: "cursor" | "range"; start: number; end: number; anchor: number; wrapTail?: { lo: number; hi: number } | null };
type LinearSelectionMeta = Parameters<NonNullable<RenderLinearOptions["onSelectionChange"]>>[1];

export interface WorkbenchTranslationContext {
  cds?: boolean;
  geneticCode: GeneticCodeId;
  geneticCodeLabel: string;
  frames: string[];
  strands: Array<"+" | "-">;
}

export interface WorkbenchLinearTrackState {
  activeTracks: string[];
  featureLayout: "track" | "inline";
  wrap: number;
  annotationPanelVisible: boolean;
  renderer: "canvas" | "dom";
  workerLayout: boolean;
  translation: WorkbenchTranslationContext | null;
  orfs: WorkbenchTranslationContext | null;
}

export interface WorkbenchFeatureVisibilityChange {
  feature: Feature;
  featureId: string | null;
  featureKey: string | null;
  yamlIndex?: number;
  hidden: boolean;
}

export interface WorkbenchLinearPaneHandle {
  cleanup: () => void;
  /** Whether this pane mounted the empty-annotation banner's slot. */
  hasAnnotationSlot?: () => boolean;
  updateZoom: (zoom: number) => void;
  refreshCanvasRows: () => void;
  updateWrap: (wrap: number) => void;
  /** Rebuild the enzyme track of the row that holds `el` (see the renderer's callback). */
  rebuildRestrictionRowOf?: (el: Element) => boolean;
  /**
   * Redraw the rows' enzyme set. `beforeNextPaint` computes the layout on the
   * main thread, so rows a closing dialog uncovers never show the old cuts.
   */
  updateRestrictionEnzymes: (enzymes?: readonly (Enzyme | string)[], opts?: { beforeNextPaint?: boolean }) => void;
  updateRestrictionSites: (sites: RestrictionSite[]) => void;
  updatePrimerSites: (sites: readonly MapPrimerSite[]) => void;
  /**
   * In-place plasmid swap for same-file refreshes whose block changed. Keeps
   * the controls stack, search input, and sequence container mounted and only
   * re-renders the rows (plus the jump datalist, which captures the plasmid
   * at attach time). Resets the pane-local selection so the owner can push
   * the reconciled/post-edit selection exactly like a fresh mount.
   */
  /** Redraw with the pins saved for this note (null clears them). */
  setPins: (pins: StoredFileTranslationPins | null) => Promise<void>;
  updatePlasmid: (
    plasmid: Plasmid,
    primerSites?: readonly MapPrimerSite[],
    options?: {
      deferRestrictionScan?: boolean;
      nextPins?: StoredFileTranslationPins | null;
    },
  ) => Promise<void>;
}

export interface MountMolecularWorkbenchLinearPaneOptions {
  app: App;
  file: TFile | null;
  plasmid: Plasmid;
  controlsHost: HTMLElement;
  sequenceHost: HTMLElement;
  wrap: number;
  /** Compute the first wrap after the scrollport and sequence font are in place. */
  resolveInitialWrap?: () => number;
  zoom: number;
  restrictionEnzymes?: readonly (Enzyme | string)[];
  initialRestrictionSites?: RestrictionSite[];
  initialPrimerSites?: readonly MapPrimerSite[];
  canvasPool?: HTMLCanvasElement[];
  /**
   * Render extra rows into the View popover (bases per line, today). The
   * popover stays owned by the sequence renderer; hosts get a dedicated
   * element instead of querying the renderer's DOM.
   */
  extraViewControls?: (host: HTMLElement) => void;
  onSequenceHostReady?: (host: HTMLElement | null) => void;
  onLayoutRendered?: (layout: LinearLayout) => void;
  /** A row's enzyme names and cut marks were built or rebuilt; the host marks its selected site on them again. */
  onRestrictionRowBuilt?: (rowEl: HTMLElement) => void;
  /** The id of the selected cut site, if any (see the renderer's option). */
  selectedRestrictionSiteId?: () => string | null | undefined;
  /** The selected cut site's enzyme and its digest, if any (see the renderer's option). */
  selectedSiteDigest?: () => { enzyme: string; open: () => void } | null;
  onTrackStateChange?: (state: WorkbenchLinearTrackState) => void;
  initialPins?: StoredFileTranslationPins | null;
  /** A pin was added, removed or cleared on a sequence of `shape`; `shown` is what the pane now draws. */
  onPinsChange?: (change: PinChange, shown: StoredFileTranslationPins | null, shape: Pick<Plasmid, "length" | "topology" | "sequence" | "features">) => void;
  onWrapChange?: (wrap: number) => void;
  onSelectionChange?: (
    selection: LinearSelection | null,
    layout: LinearLayout,
    meta?: LinearSelectionMeta,
  ) => void;
  onUserClearSelection?: () => void;
  onFeatureSelect?: (feature: Feature, source: string | undefined, yamlIndex?: number) => void;
  onEditFeature?: RenderLinearOptions["onEditFeature"];
  onNudgeFeatureLinear?: RenderLinearOptions["onNudgeFeatureLinear"];
  onReverseFeatureStrand?: RenderLinearOptions["onReverseFeatureStrand"];
  onDuplicateFeature?: RenderLinearOptions["onDuplicateFeature"];
  onChangeFeatureColor?: RenderLinearOptions["onChangeFeatureColor"];
  onDeleteFeature?: RenderLinearOptions["onDeleteFeature"];
  onResizeFeature?: RenderLinearOptions["onResizeFeature"];
  onFeatureVisibilityChange?: (detail: WorkbenchFeatureVisibilityChange) => void;
  onRestrictionSelect?: (detail: {
    restrictId?: string;
    enzyme?: string;
    position?: number;
    recognition?: string;
    recognitionStart?: number;
    recognitionEnd?: number;
    topCutPosition?: number;
    bottomCutPosition?: number;
    overhangKind?: string;
  }) => void;
  /** A Sequence-tab primer site; the range is the whole site in 1-based bp. */
  onPrimerSelect?: (detail: { primerName: string; startBp: number; endBp: number }) => void;
  onCreateFeature?: (range: { start: number; end: number } | null) => void;
  /** Selection bar Design primers and PCR; the owning view opens each on its selection. */
  onDesignPrimersFromSelection?: RenderLinearOptions["onDesignPrimersFromSelection"];
  onPcrFromSelection?: RenderLinearOptions["onPcrFromSelection"];
  onAutoAnnotate?: () => void;
  getSelectionGeneration?: () => number;
  onApplySequenceEdit: (request: SequenceEditRequest, selectionGeneration?: number) => Promise<void>;
}

interface MolBioWorkbenchRuntime {
  settings?: {
    useWorkerLayout?: boolean;
    showSourceFeature?: boolean;
    useCanvasRenderer?: boolean;
    sequenceFontSize?: number;
  };
  layoutClient?: {
    compute: (plasmid: Plasmid, options: LinearLayoutOptions) => Promise<LinearLayout>;
  };
  /** The plugin's BLAST dialog (`main.ts`); it asks before anything goes to NCBI. */
  openBlastSearchModal?(opts: { sequence: string; queryName?: string }): Promise<void>;
}

export function initialWorkbenchLinearActiveTracks(options: LinearLayoutOptions): string[] {
  const tracks = new Set<string>();
  if (options.complement) tracks.add("complement");
  if (options.gc) tracks.add("gc");
  if (options.showOrfs) tracks.add("orfs");
  if (options.translation != null) tracks.add("translation");
  if (hasRestrictionTrack(options.restriction)) tracks.add("restriction");
  return [...tracks].sort();
}

export function formatWorkbenchLinearTrackSummary(state: WorkbenchLinearTrackState | null): string {
  if (!state || state.activeTracks.length === 0) return "No tracks";
  // The genetic code is named once: the translation and ORF tracks share it.
  const namedCodes = new Set<string>();
  const tracks = state.activeTracks.map((track) => {
    if (track === "translation" && state.translation) {
      return `Translation ${formatTranslationContextSummary(state.translation, namedCodes)}`;
    }
    if (track === "orfs" && state.orfs) {
      return `ORFs ${formatTranslationContextSummary(state.orfs, namedCodes)}`;
    }
    return trackLabel(track);
  });
  if (state.annotationPanelVisible) tracks.push("Annotations");
  return tracks.join(", ");
}

export async function mountMolecularWorkbenchLinearPane(
  opts: MountMolecularWorkbenchLinearPaneOptions,
): Promise<WorkbenchLinearPaneHandle> {
  const { app, controlsHost, sequenceHost } = opts;
  // Mutable swap target for updatePlasmid: every layout/render read below goes
  // through currentPlasmid so a same-file refresh re-renders the new sequence
  // without remounting the controls stack or sequence container.
  let currentPlasmid = opts.plasmid;
  let destroyed = false;
  let cleanupRender: (() => void) | undefined;
  let disposeControlsBoundary: (() => void) | undefined;
  let chipCallbacks: ChipPartialRefreshCallbacks | null = null;
  let pendingInitialLayout: LinearLayout | null = null;
  let currentLayout: LinearLayout | null = null;
  let searchBarHandle: { setRangeSeq: (seq: string, circular?: boolean) => void } | null = null;
  let jumpDatalistUpdater: ((features: Feature[], layout: LinearLayout) => void) | null = null;
  let annotationPanel: ReturnType<typeof buildAnnotationPanel> | null = null;
  let annotationEmptyCallout: HTMLElement | null = null;
  let annotationPanelVisible = false;
  let persistedSelection: LinearSelection | null = null;
  let persistedRowHeightCache: number[] | undefined;
  let persistedRowHeightCacheKey = "";
  const keyboardEdit: NonNullable<RenderLinearOptions["keyboardEdit"]> = { queue: Promise.resolve(), cursor: null };
  const actionPanelState: LinearActionPanelState = {
    translationIntent: null,
    translationFrame: 1,
    translationFrameChosen: false,
    editIntent: null,
    editSelectionKey: "",
    editDraft: "",
    pinnedTranslations: [],
    selectedFeatureKey: null,
    restoreFocusToTrackSelect: false,
  };
  let pendingStoredPins: StoredFileTranslationPins | null | undefined = opts.initialPins === undefined
    ? undefined
    : normalizeStoredFilePins(opts.initialPins);
  // Only a person's pin, unpin or clear is reported; drawing pins never is.
  const emitPins = (pins: readonly PinnedSequenceTranslation[], change: PinnedSequenceChange, plasmid: Plasmid): void => {
    const stored = (list: readonly PinnedSequenceTranslation[]) => toStoredFilePins(plasmid, list)?.pins;
    const [add] = change.add ? stored([change.add]) ?? [] : [];
    const [remove] = change.remove ? stored([change.remove]) ?? [] : [];
    opts.onPinsChange?.({ add, remove, clear: change.clear }, toStoredFilePins(plasmid, pins), plasmid);
  };
  let renderToken = 0;
  /** True from the start of the newest rows rebuild until it has finished. */
  let renderInFlight = false;
  let currentRenderer: "canvas" | "dom" = "dom";
  let currentWorkerLayout = false;
  let liveZoom = opts.zoom;
  let localRerenderTimer = 0;
  let jumpInputRefreshTimer = 0;
  let jumpInputRefreshPending = false;
  let zoomRepaintRaf = 0;
  let restrictionRefreshToken = 0;
  let primerSites = opts.initialPrimerSites ?? [];

  const linearPane = controlsHost.closest<HTMLElement>(".molbio-molecular-workbench-linear-pane")
    ?? sequenceHost.closest<HTMLElement>(".molbio-molecular-workbench-linear-pane");
  const linearToolbar = controlsHost.closest<HTMLElement>(".molbio-molecular-workbench-linear-toolbar");
  const controlsToggle = linearPane?.querySelector<HTMLElement>(":scope > .molbio-seq-controls-toggle") ?? null;

  const syncAnnotationEmptyCalloutClass = (): void => {
    const hasCallout = Boolean(
      annotationEmptyCallout
      && !annotationEmptyCallout.hidden
      && annotationEmptyCallout.isConnected,
    );
    linearPane?.classList.toggle("has-annotation-empty-callout", hasCallout);
    linearToolbar?.classList.toggle("has-annotation-empty-callout", hasCallout);
  };

  const syncControlsExpandedClass = (): void => {
    linearPane?.classList.toggle(
      "is-controls-expanded",
      controlsToggle?.getAttribute("aria-expanded") === "true",
    );
  };
  syncControlsExpandedClass();

  let controlsToggleObserver: MutationObserver | null = null;
  if (controlsToggle && typeof MutationObserver !== "undefined") {
    controlsToggleObserver = new MutationObserver(() => {
      if (!destroyed) syncControlsExpandedClass();
    });
    controlsToggleObserver.observe(controlsToggle, {
      attributes: true,
      attributeFilter: ["aria-expanded"],
    });
  }

  controlsHost.empty();
  sequenceHost.empty();
  // Reuse the standalone sequence host's container-query contract so the
  // annotation panel and compact controls respond to this pane's width, not
  // the enclosing Obsidian window.
  sequenceHost.classList.add("molbio-seq-host");

  const controlsStack = controlsHost.createDiv({
    cls: "molbio-seq-controls-stack molbio-molecular-workbench-linear-controls-stack",
  });
  // Pin the stack to its measured natural height (contain: layout
  // size) so chrome label and chip changes inside it stop re-laying out the
  // rows and map. The stack, not the host: a flex item is never a boundary.
  disposeControlsBoundary = installLinearControlsStackBoundary(controlsStack);
  const wrapper = sequenceHost.createDiv({
    cls: "molbio-seq-wrapper molbio-molecular-workbench-linear-wrapper",
  });
  const seqContainer = wrapper.createDiv({
    cls: "molbio-seq-container molbio-molecular-workbench-linear-sequence-inner",
  });
  // Actions occupy one persistent row below the viewport. Disabled actions
  // remain visible at rest, so every selection keeps the same viewport box.
  const actionBarHost = sequenceHost.createDiv({
    cls: "molbio-seq-action-host molbio-molecular-workbench-linear-action-host",
  });
  if (currentPlasmid.sequence && displayFeatures(currentPlasmid).length === 0) {
    const emptyActions = controlsStack.createDiv({
      cls: "molbio-seq-annotation-empty-callout",
      attr: {
        role: "status",
        "aria-live": "polite",
      },
    });
    annotationEmptyCallout = emptyActions;
    // One control among the others, not a banner: the state is announced,
    // and "+ Feature" already sits in the action row below the sequence.
    const copy = emptyActions.createDiv({ cls: "molbio-seq-annotation-empty-copy molbio-sr-only" });
    copy.createSpan({ cls: "molbio-seq-annotation-empty-title", text: "No annotations yet" });
    const actionRow = emptyActions.createDiv({ cls: "molbio-seq-annotation-empty-actions" });
    const autoAnnotateBtn = actionRow.createEl("button", {
      text: "Auto-annotate",
      cls: "molbio-seq-annotation-empty-btn molbio-seq-annotation-empty-btn--primary",
      attr: { type: "button" },
    });
    autoAnnotateBtn.addEventListener("click", () => {
      seqContainer.dispatchEvent(new CustomEvent("molbio-annotation-auto-annotate", { bubbles: true }));
    });
  }
  syncAnnotationEmptyCalloutClass();

  const onControlsFocusIn = (event: FocusEvent): void => {
    if (!jumpInputRefreshPending) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".molbio-seq-jump-bar")) {
      flushPendingJumpInputRefresh();
    }
  };
  controlsStack.addEventListener("focusin", onControlsFocusIn);
  // Resolve the base sequence font BEFORE the first applyZoomVariable() call.
  // Declaring it further down would put the binding in the temporal dead zone,
  // so the first call would throw "Cannot access before initialization" and the
  // whole sequence pane would stay blank.
  let sequenceFontSize = workbenchSequenceFontSize(app);
  const onFontSizeChange = (): void => {
    const next = workbenchSequenceFontSize(app);
    if (next === sequenceFontSize || destroyed) return;
    sequenceFontSize = next;
    applyZoomVariable();
    refreshCanvasRows();
    scheduleNameMetricsRefresh();
  };
  document.addEventListener("molbio-sequence-font-size-change", onFontSizeChange);
  // Feature names are fitted, and enzyme names packed, for one base-cell width. A zoom,
  // a font size change or a font that finishes loading changes it; the built rows are
  // fitted again once the change settles, never on each zoom step.
  let nameMetricsRefreshTimer = 0;
  // The refit fell due while the rows were about to be rebuilt; it runs again after the rebuild.
  let nameMetricsRefreshAfterRender = false;
  function scheduleNameMetricsRefresh(): void {
    if (destroyed) return;
    window.clearTimeout(nameMetricsRefreshTimer);
    nameMetricsRefreshTimer = window.setTimeout(() => {
      nameMetricsRefreshTimer = 0;
      if (destroyed) return;
      // A queued or running rebuild fits names and packs enzyme names for the new cell
      // width itself. Refitting the rows it is about to replace would repack their enzyme
      // tracks for nothing (a zoom-out often changes the row width a frame later).
      if (localRerenderTimer !== 0 || renderInFlight) {
        nameMetricsRefreshAfterRender = true;
        return;
      }
      chipCallbacks?.refreshFeatureNameMetrics(currentFeatureNameCellPx());
    }, NAME_METRICS_SETTLE_MS);
  }
  const documentFonts = (seqContainer.ownerDocument as Document & { fonts?: FontFaceSet }).fonts;
  const onFontsLoaded = (): void => scheduleNameMetricsRefresh();
  documentFonts?.addEventListener?.("loadingdone", onFontsLoaded);
  // A theme or snippet can switch the interface font to another installed face with
  // no zoom, no font size change and no font load: fit the names again then too.
  const cssChangeRef = typeof app.workspace?.on === "function"
    ? app.workspace.on("css-change", scheduleNameMetricsRefresh)
    : undefined;
  opts.onSequenceHostReady?.(seqContainer);
  applyZoomVariable();

  const liveOpts: LinearLayoutOptions = {
    showSourceFeature: resolveWorkbenchRuntime(app)?.settings?.showSourceFeature === true,
    rangeStart: 1,
    rangeEnd: currentPlasmid.length,
    wrap: (opts.resolveInitialWrap?.() ?? opts.wrap) || DEFAULT_WORKBENCH_WRAP,
    showFeatures: true,
    restriction: [...(opts.restrictionEnzymes ?? COMMON_ENZYMES)],
    precomputedRestrictionSites: opts.initialRestrictionSites,
    primerBindings: sequencePrimerBindings(primerSites, currentPlasmid.length),
    reserveRestrictionTrack: false,
    // Calm default: open the Sequence on bases + feature annotations
    // (+ MCS restriction sites), NOT the loud 3-frame translation. The colored
    // amino-acid ribbon is the single biggest source of "rainbow" noise; it's
    // one click away (View → Translation).
    translation: undefined,
    cdsTranslation: true,
    gc: false,
    gcWindow: 12,
    complement: true,
    showOrfs: false,
  };
  const liveRenderOpts: { featureLayout: "track" | "inline" } = {
    featureLayout: "track",
  };

  const activeTracks = new Set<string>(initialWorkbenchLinearActiveTracks(liveOpts));

  function cleanup(): void {
    destroyed = true;
    document.removeEventListener("molbio-sequence-font-size-change", onFontSizeChange);
    documentFonts?.removeEventListener?.("loadingdone", onFontsLoaded);
    if (cssChangeRef && typeof app.workspace?.offref === "function") app.workspace.offref(cssChangeRef);
    window.clearTimeout(nameMetricsRefreshTimer);
    controlsStack.removeEventListener("focusin", onControlsFocusIn);
    controlsToggleObserver?.disconnect();
    controlsToggleObserver = null;
    window.clearTimeout(localRerenderTimer);
    localRerenderTimer = 0;
    window.clearTimeout(jumpInputRefreshTimer);
    jumpInputRefreshTimer = 0;
    jumpInputRefreshPending = false;
    if (zoomRepaintRaf !== 0) {
      window.cancelAnimationFrame(zoomRepaintRaf);
      zoomRepaintRaf = 0;
    }
    cleanupRender?.();
    cleanupRender = undefined;
    persistedRowHeightCache = undefined;
    persistedRowHeightCacheKey = "";
    annotationPanel?.destroy();
    annotationPanel = null;
    disposeControlsBoundary?.();
    disposeControlsBoundary = undefined;
    controlsHost.empty();
    sequenceHost.empty();
    syncAnnotationEmptyCalloutClass();
    linearPane?.classList.remove("is-controls-expanded");
    opts.onSequenceHostReady?.(null);
  }

  /** Width of one base cell at the current zoom, in the monospace face the rows use. */
  function currentFeatureNameCellPx(): number {
    return sequenceFontSize * liveZoom * monospaceCellEm();
  }

  function applyZoomVariable(): void {
    const fontSize = `${(sequenceFontSize * liveZoom).toFixed(1)}px`;
    sequenceHost.style.setProperty("--molbio-seq-font-size", fontSize);
    seqContainer?.style.setProperty("--molbio-seq-font-size", fontSize);
  }

  function scheduleLocalRerender(): void {
    if (destroyed) return;
    window.clearTimeout(localRerenderTimer);
    localRerenderTimer = window.setTimeout(() => {
      localRerenderTimer = 0;
      void rerender();
    }, LOCAL_LINEAR_RERENDER_DEBOUNCE_MS);
  }

  function updateZoom(zoom: number): void {
    if (!Number.isFinite(zoom) || Math.abs(zoom - liveZoom) < 0.001) return;
    const previousZoom = liveZoom;
    liveZoom = zoom;
    applyZoomVariable();
    seqContainer.dispatchEvent(new CustomEvent("molbio:sequence-zoom", {
      detail: { ratio: zoom / previousZoom },
    }));
    scheduleNameMetricsRefresh();
    if (zoomRepaintRaf !== 0) window.cancelAnimationFrame(zoomRepaintRaf);
    zoomRepaintRaf = window.requestAnimationFrame(() => {
      zoomRepaintRaf = 0;
      if (destroyed || !seqContainer.isConnected) return;
      if (chipCallbacks) {
        chipCallbacks.refreshGcCanvasRows({ visibleOnly: true });
        (seqContainer.querySelector(".molbio-seq-root") ?? seqContainer)
          .dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { bubbles: true }));
      }
    });
  }

  function refreshCanvasRows(): void {
    if (destroyed || !seqContainer.isConnected) return;
    // Each row coalesces redraw requests into its next animation frame.
    chipCallbacks?.refreshGcCanvasRows();
  }

  function updateWrap(wrap: number): void {
    if (!Number.isFinite(wrap) || wrap <= 0 || wrap === liveOpts.wrap) return;
    liveOpts.wrap = wrap;
    opts.onWrapChange?.(liveOpts.wrap ?? DEFAULT_WORKBENCH_WRAP);
    scheduleLocalRerender();
  }

  function updateRestrictionEnzymes(enzymes?: readonly (Enzyme | string)[], updateOpts: { beforeNextPaint?: boolean } = {}): void {
    const nextRestriction: LinearLayoutOptions["restriction"] = [...(enzymes ?? COMMON_ENZYMES)];
    if (restrictionOptionKey(liveOpts.restriction) === restrictionOptionKey(nextRestriction)) return;

    liveOpts.restriction = nextRestriction;
    liveOpts.precomputedRestrictionSites = undefined;
    if (hasRestrictionTrack(nextRestriction)) activeTracks.add("restriction");
    else activeTracks.delete("restriction");
    applyActiveTracksAttr();
    emitTrackState();

    const token = ++restrictionRefreshToken;
    void getLayout({ mainThread: updateOpts.beforeNextPaint }).then((layout) => {
      if (destroyed || token !== restrictionRefreshToken || !seqContainer.isConnected) return;

      if (!chipCallbacks) {
        pendingInitialLayout = layout;
        scheduleLocalRerender();
        return;
      }

      if (chipCallbacks.refreshRestriction(layout) === false) {
        scheduleLocalRerender();
        return;
      }
      opts.onLayoutRendered?.(layout);
      emitTrackState();
      window.requestAnimationFrame(() => {
        if (destroyed || token !== restrictionRefreshToken || !seqContainer.isConnected) return;
        (seqContainer.querySelector(".molbio-seq-root") ?? seqContainer)
          .dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { bubbles: true }));
      });
    }).catch((err) => {
      console.warn("[molbio] workbench restriction overlay refresh failed:", err);
      scheduleLocalRerender();
    });
  }

  function updateRestrictionSites(sites: RestrictionSite[]): void {
    if (jumpInputRefreshPending) flushPendingJumpInputRefresh();
    if (liveOpts.precomputedRestrictionSites === sites) return;
    liveOpts.precomputedRestrictionSites = sites;
    const token = ++restrictionRefreshToken;
    void getLayout().then((layout) => {
      if (destroyed || token !== restrictionRefreshToken || !seqContainer.isConnected) return;
      if (!chipCallbacks) {
        pendingInitialLayout = layout;
        scheduleLocalRerender();
        return;
      }
      if (chipCallbacks.refreshRestriction(layout) === false) {
        scheduleLocalRerender();
        return;
      }
      opts.onLayoutRendered?.(layout);
      emitTrackState();
    });
  }

  function updatePrimerSites(sites: readonly MapPrimerSite[]): void {
    if (primerSites === sites || (primerSites.length === 0 && sites.length === 0)) return;
    primerSites = sites;
    liveOpts.primerBindings = sequencePrimerBindings(sites, currentPlasmid.length);
    scheduleLocalRerender();
  }

  function loadPins(pins: StoredFileTranslationPins | null): void {
    actionPanelState.pinnedTranslations = [];
    pendingStoredPins = normalizeStoredFilePins(pins);
  }

  /** Draw the pins another leaf saved for this note, if they fit the sequence shown. */
  async function setPins(pins: StoredFileTranslationPins | null): Promise<void> {
    if (pins && (pins.length !== currentPlasmid.length || pins.topology !== currentPlasmid.topology)) return;
    loadPins(pins);
    await rerender();
  }

  async function updatePlasmid(
    next: Plasmid,
    sites: readonly MapPrimerSite[] = primerSites,
    options: {
      deferRestrictionScan?: boolean;
      nextPins?: StoredFileTranslationPins | null;
    } = {},
  ): Promise<void> {
    currentPlasmid = next;
    primerSites = sites;
    liveOpts.primerBindings = sequencePrimerBindings(sites, next.length);
    // Typing publishes the new bases immediately; the owner scans only the
    // final committed sequence and refreshes the restriction lane afterwards.
    liveOpts.precomputedRestrictionSites = options.deferRestrictionScan ? [] : undefined;
    ++restrictionRefreshToken;
    liveOpts.rangeStart = 1;
    liveOpts.rangeEnd = next.length;
    // A fresh mount starts with no renderer selection; the owner pushes the
    // reconciled (or post-edit) selection after the refresh resolves.
    persistedSelection = null;
    actionPanelState.editIntent = null;
    actionPanelState.editSelectionKey = "";
    actionPanelState.editDraft = "";
    // Pins not handed in stay drawn; each is checked against the new bases.
    if (options.nextPins !== undefined) loadPins(options.nextPins);
    if (annotationEmptyCallout) {
      // Keep the mounted slot through both last-feature removal and first-
      // feature addition so the sequence below it stays at the same top.
      annotationEmptyCallout.classList.toggle("is-reserved", !(next.sequence && displayFeatures(next).length === 0));
    }
    syncAnnotationEmptyCalloutClass();
    if (options.deferRestrictionScan) {
      scheduleDeferredJumpInputRefresh();
    } else {
      flushPendingJumpInputRefresh(true);
    }
    await rerender();
  }

  function scheduleDeferredJumpInputRefresh(): void {
    jumpInputRefreshPending = true;
    window.clearTimeout(jumpInputRefreshTimer);
    jumpInputRefreshTimer = window.setTimeout(() => {
      jumpInputRefreshTimer = 0;
      if (destroyed || !jumpInputRefreshPending) return;
      flushPendingJumpInputRefresh();
    }, 180);
  }

  function flushPendingJumpInputRefresh(force = false): void {
    window.clearTimeout(jumpInputRefreshTimer);
    jumpInputRefreshTimer = 0;
    if (!force && !jumpInputRefreshPending) return;
    jumpInputRefreshPending = false;
    refreshJumpInput();
  }

  /**
   * The jump bar resolves positions against the plasmid captured at attach
   * time (topology/length for negative wrap, feature list for annotation
   * mode), so it must be re-attached for the new plasmid. Re-insert at the
   * original index so control order never shifts.
   */
  function refreshJumpInput(): void {
    const previousBar = controlsStack.querySelector(":scope > .molbio-seq-jump-bar");
    if (!previousBar) return;
    const doc = previousBar.ownerDocument;
    const active = doc.activeElement;
    const focusedInside = active instanceof HTMLElement && previousBar.contains(active);
    const prevModeBtn = previousBar.querySelector<HTMLButtonElement>(".molbio-seq-jump-mode-btn");
    const prevInput = previousBar.querySelector<HTMLInputElement>("input");
    const prevGoBtn = previousBar.querySelector<HTMLButtonElement>(".molbio-seq-jump-btn");
    const wasAnnotationMode = prevModeBtn?.getAttribute("aria-pressed") === "true";
    const prevValue = prevInput?.value ?? "";
    const prevSelStart = prevInput?.selectionStart ?? null;
    const prevSelEnd = prevInput?.selectionEnd ?? null;
    const focusedRole: "mode" | "input" | "go" | null = !focusedInside
      ? null
      : active === prevModeBtn
        ? "mode"
        : active === prevGoBtn
          ? "go"
          : "input";

    const anchor = previousBar.nextSibling;
    previousBar.remove();
    jumpDatalistUpdater = attachJumpInput(controlsStack, seqContainer, liveOpts, currentPlasmid);
    const freshBar = controlsStack.lastElementChild;
    if (freshBar && anchor && freshBar !== anchor) controlsStack.insertBefore(freshBar, anchor);
    if (freshBar) {
      const nextModeBtn = freshBar.querySelector<HTMLButtonElement>(".molbio-seq-jump-mode-btn");
      const nextInput = freshBar.querySelector<HTMLInputElement>("input");
      const nextGoBtn = freshBar.querySelector<HTMLButtonElement>(".molbio-seq-jump-btn");
      if (wasAnnotationMode && nextModeBtn && nextModeBtn.getAttribute("aria-pressed") !== "true") {
        nextModeBtn.click();
      }
      if (nextInput && prevValue) {
        nextInput.value = prevValue;
      }
      if (focusedRole === "mode") {
        nextModeBtn?.focus({ preventScroll: true });
      } else if (focusedRole === "go") {
        nextGoBtn?.focus({ preventScroll: true });
      } else if (focusedRole === "input" && nextInput) {
        nextInput.focus({ preventScroll: true });
        if (prevSelStart !== null && prevSelEnd !== null) {
          try {
            nextInput.setSelectionRange(prevSelStart, prevSelEnd);
          } catch {
            // Numeric inputs reject setSelectionRange in Chromium.
          }
        }
      }
    }
  }

  function applyActiveTracksAttr(): void {
    seqContainer.dataset.activeTracks = [...activeTracks].sort().join(" ");
    const translation = buildWorkbenchTranslationContext(liveOpts.translation, activeTracks.has("translation"), liveOpts.cdsTranslation === true);
    const orfs = buildWorkbenchOrfContext(liveOpts, activeTracks.has("orfs"));
    applyTranslationDataset(seqContainer, "translation", translation);
    applyTranslationDataset(seqContainer, "orfs", orfs);
  }

  function emitTrackState(): void {
    const translation = buildWorkbenchTranslationContext(liveOpts.translation, activeTracks.has("translation"), liveOpts.cdsTranslation === true);
    const orfs = buildWorkbenchOrfContext(liveOpts, activeTracks.has("orfs"));
    opts.onTrackStateChange?.({
      activeTracks: [...activeTracks].sort(),
      featureLayout: liveRenderOpts.featureLayout,
      wrap: liveOpts.wrap ?? DEFAULT_WORKBENCH_WRAP,
      annotationPanelVisible,
      renderer: currentRenderer,
      workerLayout: currentWorkerLayout,
      translation,
      orfs,
    });
  }

  function getSequenceTranslationTrackValue(): string {
    const frameSelect = controlsStack.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
    if (frameSelect) return frameSelect.value || "none";
    if (!activeTracks.has("translation") || liveOpts.translation == null) return "none";
    return liveOpts.cdsTranslation ? "cds" : String(liveOpts.translation);
  }

  function setSequenceTranslationTrackValue(mode: string): void {
    const frameSelect = controlsStack.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
    if (!frameSelect || frameSelect.value === mode) return;
    frameSelect.value = mode;
    frameSelect.dispatchEvent(new Event("change"));
  }

  function syncTranslationTrackPicker(): void {
    const sheetSelect = actionBarHost.querySelector<HTMLSelectElement>(".molbio-seq-translation-track-select");
    if (!sheetSelect) return;
    const value = getSequenceTranslationTrackValue();
    if (sheetSelect.value !== value) sheetSelect.value = value;
  }

  function updateTrackVisibility(track: string, active: boolean): void {
    const apply = (): void => {
      if (active) activeTracks.add(track);
      else activeTracks.delete(track);
      applyActiveTracksAttr();
    };
    if (track === "minimap") keepReadingRowInView(seqContainer, apply);
    else apply();
    if (track === "translation") syncTranslationTrackPicker();
    emitTrackState();
  }

  function setAnnotationPanelVisible(active: boolean): void {
    annotationPanelVisible = active;
    annotationPanel?.setVisible(active);
    controlsStack.querySelectorAll<HTMLElement>(".molbio-seq-track-chip").forEach((chip) => {
      if (chip.textContent !== "Annotations") return;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
      chip.setAttribute("aria-expanded", String(active));
    });
    emitTrackState();
  }

  function displayFeatures(plasmid: Plasmid): Feature[] {
    const showSourceFeature = resolveWorkbenchRuntime(app)?.settings?.showSourceFeature === true;
    return plasmid.features.filter((feature) =>
      showSourceFeature || !isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology));
  }

  /**
   * The worker's layout arrives a task or more later. `mainThread` computes it
   * here, so it lands in the same task when the restriction scan is cached.
   */
  async function getLayout({ mainThread = false }: { mainThread?: boolean } = {}): Promise<LinearLayout> {
    const runtime = resolveWorkbenchRuntime(app);
    liveOpts.showSourceFeature = runtime?.settings?.showSourceFeature === true;
    const useWorker = !mainThread && runtime?.settings?.useWorkerLayout === true && !!runtime.layoutClient;
    currentWorkerLayout = useWorker;
    if (useWorker && runtime?.layoutClient) {
      try {
        return await runtime.layoutClient.compute(currentPlasmid, liveOpts);
      } catch (err) {
        currentWorkerLayout = false;
        console.warn("[molbio] workbench worker layout failed, falling back to sync:", err);
      }
    }
    return computeLinearLayout(currentPlasmid, await precomputeLinearLayoutOptions(currentPlasmid, liveOpts));
  }

  async function rerender(): Promise<void> {
    const myToken = ++renderToken;
    renderInFlight = true;
    const restrictionToken = restrictionRefreshToken;
    seqContainer.setAttribute("aria-busy", "true");
    opts.onWrapChange?.(liveOpts.wrap ?? DEFAULT_WORKBENCH_WRAP);

    try {
      const initialLayout = pendingInitialLayout;
      pendingInitialLayout = null;
      const layout = initialLayout ?? await getLayout();
      if (destroyed || myToken !== renderToken || !seqContainer.isConnected) return;
      // A partial cutter refresh can overtake this full row layout. Rebuild
      // with the current choice rather than publishing the older scan's rows.
      if (restrictionToken !== restrictionRefreshToken) { await rerender(); return; }

      // Keep the previous sequence interactive while worker layout is pending,
      // then replace it only after the newest request has a complete layout.
      cleanupRender?.();
      cleanupRender = undefined;
      const initialStoredPins = pendingStoredPins;
      pendingStoredPins = undefined;
      currentRenderer = shouldUseCanvasRenderer(app, currentPlasmid) ? "canvas" : "dom";
      applyZoomVariable();
      chipCallbacks = null;
      currentLayout = layout;
      const rowHeightCacheKey = `${layout.options.wrap}:${layout.plasmid.length}:${layout.rangeStart}:${layout.rangeEnd}`;
      if (rowHeightCacheKey !== persistedRowHeightCacheKey) {
        persistedRowHeightCache = undefined;
        persistedRowHeightCacheKey = rowHeightCacheKey;
      }
      cleanupRender = renderLinearSequence(seqContainer, layout, {
        app,
        recordPath: opts.file?.path ?? null,
        onRestrictionRowBuilt: opts.onRestrictionRowBuilt,
        selectedRestrictionSiteId: opts.selectedRestrictionSiteId,
        selectedSiteDigest: opts.selectedSiteDigest,
        actionBarHost,
        featureLayout: liveRenderOpts.featureLayout,
        // Annotation tracks (translation/ORF) sit above the bases.
        annotationsAbove: true,
        surface: "workbench",
        density: "workbench",
        // Names are fitted to their bars by width; a base cell is this wide at the current zoom,
        // in the monospace face the rows actually use.
        featureNameCellPx: currentFeatureNameCellPx(),
        ariaLabel: `${currentPlasmid.name} linear sequence workbench`,
        miniMapScrollContainer: seqContainer,
        prevRowHeightCache: persistedRowHeightCache,
        onRowHeightCacheUpdate: (cache: number[]) => {
          if (rowHeightCacheKey === persistedRowHeightCacheKey) {
            persistedRowHeightCache = cache;
          }
        },
        keyboardEdit,
        actionPanelState,
        initialPins: initialStoredPins,
        onPinsChange: (pins, change) => emitPins(pins, change, layout.plasmid),
        sequenceTranslationTrack: {
          getValue: getSequenceTranslationTrackValue,
          setValue: setSequenceTranslationTrackValue,
          supportsCds: Boolean(controlsStack.querySelector('.molbio-seq-frame-selector-select option[value="cds"]')),
        },
        initialSelection: persistedSelection ?? undefined,
        onSelectionChange: (selection, meta) => {
          persistedSelection = selection;
          opts.onSelectionChange?.(selection, layout, meta);
        },
        onUserClearSelection: () => opts.onUserClearSelection?.(),
        onFocusSearch: () => {
          const input = controlsStack.querySelector<HTMLInputElement>(".molbio-seq-search-input");
          focusWorkbenchSequenceInput(input);
          input?.select();
        },
        onFocusJump: () => focusWorkbenchSequenceInput(controlsStack.querySelector(".molbio-seq-jump-input")),
        onCreateFeatureFromSelection: (start, end) => opts.onCreateFeature?.({ start, end }),
        onDesignPrimersFromSelection: opts.onDesignPrimersFromSelection,
        onPcrFromSelection: opts.onPcrFromSelection,
        // BLAST opens the plugin's dialog, named as a note's view names it. A
        // runtime without the dialog leaves BLAST disabled; this file must not
        // import the dialog (tests bundle this pane without it).
        onBlastSearch: resolveWorkbenchRuntime(app)?.openBlastSearchModal
          ? (sequence, absStart, absEnd) => void resolveWorkbenchRuntime(app)?.openBlastSearchModal?.({ sequence, queryName: `${layout.plasmid.name}_${absStart}-${absEnd}` })
          : undefined,
        // Keep direct feature manipulation in the owning Workbench view. The
        // renderer supplies the popover/context-menu/resize gestures; the view
        // supplies race-safe persistence, undo, activity, refresh, and selection.
        onEditFeature: opts.onEditFeature,
        onNudgeFeatureLinear: opts.onNudgeFeatureLinear,
        onReverseFeatureStrand: opts.onReverseFeatureStrand,
        onDuplicateFeature: opts.onDuplicateFeature,
        onChangeFeatureColor: opts.onChangeFeatureColor,
        onDeleteFeature: opts.onDeleteFeature,
        onResizeFeature: opts.onResizeFeature,
        // Selection -> protein. Mirrors the standalone linear view so the Translate
        // / reverse-translate action bar buttons work in the workbench.
        onTranslateSelection: (sequence, absStart, absEnd) => {
          openSelectionTranslationModal(app, opts.file, currentPlasmid, sequence, absStart, absEnd, "forward");
        },
        onTranslateFeature: (feature) => {
          openSelectionTranslationModal(app, opts.file, currentPlasmid, "", feature.start, feature.end, "forward", feature);
        },
        onReverseTranslateSelection: (sequence, absStart, absEnd) => {
          openSelectionTranslationModal(app, opts.file, currentPlasmid, sequence, absStart, absEnd, "reverse");
        },
        onCreatePrimerFromSelection: (sequence, absStart, absEnd) => {
          // Capture this rendered selection and source before the modal opens;
          // a background refresh or note rename must not retarget its draft.
          const sourcePath = opts.file?.path;
          const sourceRange = `Bases ${absStart}..${absEnd}`;
          new CreatePrimerFromSelectionModal({
            app,
            sequence,
            defaultName: `${layout.plasmid.name}_${absStart}-${absEnd}`,
            defaultNote: sourcePath ? `${formatNoteReference(sourcePath)} · ${sourceRange}` : sourceRange,
          }).open();
        },
        onCreateReverseComplementSelection: async (_sequence, absStart, absEnd) => {
          if (!opts.file) return;
          try {
            const naming = generatedOutputName(app, `${currentPlasmid.name} ${absStart}-${absEnd} RC`, {
              fallback: "reverse-complement",
              folder: generatedOutputFolder(app, opts.file.path),
            });
            const result = buildReverseComplementRangeNote(currentPlasmid, absStart, absEnd, {
              sourceNoteName: opts.file.path,
              name: outputIdentityName(naming),
              extraFrontmatter: plasmidAliasFrontmatter(app, naming.filePath, outputIdentityName(naming)),
            });
            await ensureGeneratedOutputFolder(app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
            const created = await app.vault.create(naming.filePath, result.note);
            await logActivity(app, opts.file, "reverse-complement", `Created reverse-complement note ${naming.displayName}`, "user", {
              operationId: "reverse-complement",
              outputNotePath: naming.filePath,
              displayName: naming.displayName,
              fullOutputName: naming.provenanceName,
              outputFileStem: naming.fileStem,
              resultStatus: "succeeded",
            });
            notify.createdNote(naming.displayName, naming.filePath);
            await openCreatedPlasmidNote(app, created);
          } catch (err) {
            notify.error("Create reverse-complement note", err);
          }
        },
        // The owning Workbench commits sequence edits so the atomic write,
        // undo snapshot, activity entry, post-edit selection, and agent-visible
        // context move forward as one coordinated workflow.
        getSelectionGeneration: opts.getSelectionGeneration,
        onApplySequenceEdit: opts.onApplySequenceEdit,
        onNotice: (message) => notify.ok(message),
        onChipPartialRefreshReady: (callbacks) => {
          chipCallbacks = callbacks;
        },
        useCanvasRenderer: currentRenderer === "canvas",
        canvasPool: opts.canvasPool,
      });

      const rangeSeq = layout.rows.map((row) => row.bases).join("");
      searchBarHandle?.setRangeSeq(rangeSeq, layout.plasmid.topology === "circular" && rangeSeq.length === layout.plasmid.length);
      jumpDatalistUpdater?.(layout.plasmid.features, layout);
      annotationPanel?.update(displayFeatures(layout.plasmid), () => setAnnotationPanelVisible(false));
      opts.onLayoutRendered?.(layout);
      emitTrackState();
    } catch (err) {
      if (!destroyed && myToken === renderToken && seqContainer.isConnected) {
        notify.error("Update sequence", err);
      }
    } finally {
      if (!destroyed && myToken === renderToken && seqContainer.isConnected) {
        seqContainer.removeAttribute("aria-busy");
      }
      if (myToken === renderToken) {
        renderInFlight = false;
        if (nameMetricsRefreshAfterRender) {
          nameMetricsRefreshAfterRender = false;
          scheduleNameMetricsRefresh();
        }
      }
    }
  }

  function rerenderFromControl(): void {
    scheduleLocalRerender();
  }

  applyActiveTracksAttr();
  emitTrackState();

  seqContainer.addEventListener("molbio-select-feature", ((event: Event) => {
    const detail = (event as CustomEvent<{ feature?: Feature; source?: string; yamlIndex?: number }>).detail;
    const feature = detail?.feature;
    if (!feature) return;
    if (detail?.source !== "workbench") {
      opts.onFeatureSelect?.(feature, detail?.source, detail?.yamlIndex);
    }
    (annotationPanel?.el as unknown as { _setActiveRow?: (feature: Feature | string | null, yamlIndex?: number) => void })._setActiveRow?.(feature, detail?.yamlIndex);
  }));

  seqContainer.addEventListener("molbio-reveal-feature", ((event: Event) => {
    const detail = (event as CustomEvent<{ feature?: Feature; source?: string; yamlIndex?: number }>).detail;
    const feature = detail?.feature;
    if (!feature) return;
    if (detail?.source !== "workbench") {
      opts.onFeatureSelect?.(feature, detail?.source, detail?.yamlIndex);
    }
    (annotationPanel?.el as unknown as { _setActiveRow?: (feature: Feature | string | null, yamlIndex?: number) => void })._setActiveRow?.(feature, detail?.yamlIndex);
  }));

  seqContainer.addEventListener("molbio-annotation-toggle-visibility", ((event: Event) => {
    const detail = (event as CustomEvent<{
      feature?: Feature;
      featureId?: string | null;
      featureKey?: string;
      yamlIndex?: number;
      hidden?: boolean;
    }>).detail;
    if (!detail?.feature || typeof detail.hidden !== "boolean") return;
    opts.onFeatureVisibilityChange?.({
      feature: detail.feature,
      featureId: typeof detail.featureId === "string" ? detail.featureId : detail.feature.id ?? null,
      featureKey: typeof detail.featureKey === "string" ? detail.featureKey : null,
      yamlIndex: detail.yamlIndex,
      hidden: detail.hidden,
    });
  }));

  seqContainer.addEventListener("molbio-select-restriction-site", ((event: Event) => {
    const detail = (event as CustomEvent<{
      restrictId?: string;
      enzyme?: string;
      position?: number;
      recognition?: string;
      recognitionStart?: number;
      recognitionEnd?: number;
      topCutPosition?: number;
      bottomCutPosition?: number;
      overhangKind?: string;
    }>).detail;
    // Restriction selection replaces feature selection. Clear the annotation
    // row synchronously so the shared panel never shows two selected
    // biological entities while the Workbench handoff is being reconciled.
    (annotationPanel?.el as unknown as {
      _setActiveRow?: (feature: Feature | string | null) => void;
    })._setActiveRow?.(null);
    opts.onRestrictionSelect?.(detail ?? {});
  }));

  seqContainer.addEventListener("molbio-select-primer-binding", ((event: Event) => {
    const detail = (event as CustomEvent<{ primerName?: string; startBp?: number; endBp?: number }>).detail;
    if (!detail?.primerName || typeof detail.startBp !== "number" || typeof detail.endBp !== "number") return;
    (annotationPanel?.el as unknown as {
      _setActiveRow?: (feature: Feature | string | null) => void;
    })._setActiveRow?.(null);
    opts.onPrimerSelect?.({ primerName: detail.primerName, startBp: detail.startBp, endBp: detail.endBp });
  }));

  seqContainer.addEventListener("molbio-annotation-create-new", (() => {
    opts.onCreateFeature?.(persistedSelection ? {
      start: Math.min(persistedSelection.start, persistedSelection.end) + 1,
      end: (persistedSelection.wrapTail?.hi ?? Math.max(persistedSelection.start, persistedSelection.end)) + 1,
    } : null);
  }));

  seqContainer.addEventListener("molbio-annotation-auto-annotate", (() => {
    opts.onAutoAnnotate?.();
  }));

  try {
    pendingInitialLayout = await getLayout();
  } catch (err) {
    sequenceHost.empty();
    sequenceHost.createDiv({
      cls: "molbio-molecular-workbench-empty-inline",
      text: `Could not render sequence: ${err instanceof Error ? err.message : String(err)}`,
    });
    return {
      cleanup,
      hasAnnotationSlot: () => annotationEmptyCallout !== null,
      updateZoom,
      refreshCanvasRows,
      updateWrap,
      updateRestrictionEnzymes,
      updateRestrictionSites,
      updatePrimerSites,
      updatePlasmid: async (next: Plasmid): Promise<void> => {
        currentPlasmid = next;
      },
      setPins: async () => {},
    };
  }
  if (destroyed || !seqContainer.isConnected) {
    return {
      cleanup,
      hasAnnotationSlot: () => annotationEmptyCallout !== null,
      updateZoom,
      refreshCanvasRows,
      updateWrap,
      updateRestrictionEnzymes,
      updateRestrictionSites,
      updatePrimerSites,
      updatePlasmid: async (next: Plasmid): Promise<void> => {
        currentPlasmid = next;
      },
      setPins: async () => {},
    };
  }

  const initialRangeSeq = pendingInitialLayout.rows.map((row) => row.bases).join("");
  searchBarHandle = attachSearchBar(controlsStack, seqContainer, initialRangeSeq, undefined, { onStatusChange: () => syncCutControlRow(controlsStack), getLayout: () => currentLayout ?? pendingInitialLayout, circular: pendingInitialLayout.plasmid.topology === "circular" && initialRangeSeq.length === pendingInitialLayout.plasmid.length });
  jumpDatalistUpdater = attachJumpInput(controlsStack, seqContainer, liveOpts, currentPlasmid);

  const frameChipsRef: FrameChipsRef = { setTranslationChipActive: null };
  attachFrameSelector(controlsStack, liveOpts, liveOpts, rerenderFromControl, frameChipsRef, updateTrackVisibility);
  attachTrackChips(
    controlsStack,
    liveOpts,
    liveOpts,
    rerenderFromControl,
    frameChipsRef,
    false,
    undefined,
    setAnnotationPanelVisible,
    liveRenderOpts,
    emitTrackState,
    updateTrackVisibility,
    undefined,
    () => chipCallbacks,
    getLayout,
    () => currentLayout,
    { extraViewControls: opts.extraViewControls, hostControlsWrap: true },
  );

  annotationPanel = buildAnnotationPanel(displayFeatures(currentPlasmid), seqContainer, annotationPanelVisible, app, () => {
    setAnnotationPanelVisible(false);
  }, () => currentPlasmid.features);
  wrapper.appendChild(annotationPanel.el);
  controlsStack.querySelectorAll<HTMLElement>('[data-sequence-track="annotations"]').forEach((chip) => {
    chip.setAttribute("aria-controls", annotationPanel!.el.id);
    chip.setAttribute("aria-expanded", String(annotationPanelVisible));
  });

  void rerender();
  const rebuildRestrictionRowOf = (el: Element): boolean => chipCallbacks?.rebuildRestrictionRowOf?.(el) ?? false;
  return { cleanup, hasAnnotationSlot: () => annotationEmptyCallout !== null, updateZoom, refreshCanvasRows, updateWrap, updateRestrictionEnzymes, updateRestrictionSites, updatePrimerSites, updatePlasmid, setPins, rebuildRestrictionRowOf };
}

function resolveWorkbenchRuntime(app: App): MolBioWorkbenchRuntime | undefined {
  const registry = (app as unknown as { plugins?: { plugins?: Record<string, MolBioWorkbenchRuntime> } })
    .plugins?.plugins;
  return getMolBioPlugin<MolBioWorkbenchRuntime>(registry);
}

function shouldUseCanvasRenderer(app: App, plasmid: Plasmid): boolean {
  const runtime = resolveWorkbenchRuntime(app);
  return shouldUseCanvasRendererForLength(plasmid.length, runtime?.settings?.useCanvasRenderer === true);
}

function workbenchSequenceFontSize(app: App): number {
  const value = resolveWorkbenchRuntime(app)?.settings?.sequenceFontSize;
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(10, Math.min(20, value))
    : 12;
}

function hasRestrictionTrack(restriction: LinearLayoutOptions["restriction"]): boolean {
  if (!restriction) return false;
  if (Array.isArray(restriction)) return restriction.length > 0;
  return true;
}

function restrictionOptionKey(restriction: LinearLayoutOptions["restriction"]): string {
  if (!restriction || typeof restriction === "string") return restriction ?? "";
  return enzymeSetFingerprint(resolveEnzymeSelection(restriction, []));
}

function trackLabel(track: string): string {
  switch (track) {
    case "complement":
      return "Complement";
    case "gc":
      return "GC";
    case "minimap":
      return "Mini-map";
    case "restriction":
      return "Restriction";
    case "translation":
      return "Translation";
    case "orfs":
      return "ORFs";
    default:
      return track;
  }
}

function buildWorkbenchTranslationContext(
  translation: LinearLayoutOptions["translation"],
  active: boolean,
  cds: boolean,
): WorkbenchTranslationContext | null {
  if (!active || translation == null) return null;
  return { ...translationContextFromFrames(cds ? [] : translationFrameLabels(translation)), cds };
}

function buildWorkbenchOrfContext(options: LinearLayoutOptions, active: boolean): WorkbenchTranslationContext | null {
  return active && options.showOrfs ? translationContextFromFrames(translationFrameLabels("6frame")) : null;
}

function translationFrameLabels(
  translation: NonNullable<LinearLayoutOptions["translation"]>,
): string[] {
  if (translation === "3forward") return ["+1", "+2", "+3"];
  if (translation === "6frame") return ["+1", "+2", "+3", "-1", "-2", "-3"];
  const strand = translation < 0 ? -1 : 1;
  const frame = Math.abs(translation) - 1;
  return [formatReadingFrameLabel(strand, frame as 0 | 1 | 2)];
}

function translationContextFromFrames(frames: string[]): WorkbenchTranslationContext {
  const strands = new Set<"+" | "-">();
  for (const frame of frames) strands.add(frame.startsWith("-") ? "-" : "+");
  return {
    geneticCode: DEFAULT_GENETIC_CODE_ID,
    geneticCodeLabel: formatGeneticCodeContext(DEFAULT_GENETIC_CODE_ID),
    frames,
    strands: [...strands],
  };
}

function formatTranslationContextSummary(context: WorkbenchTranslationContext, namedCodes: Set<string>): string {
  if (context.cds) return translationModeLabel("cds");
  const frameText = describeFrameList(context.frames);
  if (namedCodes.has(context.geneticCodeLabel)) return frameText;
  namedCodes.add(context.geneticCodeLabel);
  return `${frameText} · ${context.geneticCodeLabel}`;
}

function applyTranslationDataset(
  el: HTMLElement,
  prefix: "translation" | "orfs",
  context: WorkbenchTranslationContext | null,
): void {
  const dataset = el.dataset as Record<string, string | undefined>;
  const keyPrefix = prefix === "translation" ? "translation" : "orf";
  if (!context) {
    delete dataset[`${keyPrefix}GeneticCode`];
    delete dataset[`${keyPrefix}GeneticCodeLabel`];
    delete dataset[`${keyPrefix}Frames`];
    delete dataset[`${keyPrefix}Strands`];
    return;
  }
  dataset[`${keyPrefix}GeneticCode`] = context.geneticCode;
  dataset[`${keyPrefix}GeneticCodeLabel`] = context.geneticCodeLabel;
  dataset[`${keyPrefix}Frames`] = context.frames.join(" ");
  dataset[`${keyPrefix}Strands`] = context.strands.join(" ");
}

/** Whole-record map sites projected onto the Sequence pane's 0-based columns. */
function sequencePrimerBindings(sites: readonly MapPrimerSite[], length: number): PrimerBindingSite[] {
  return sites.flatMap((site) => {
    const binding = { primerName: site.primerName, strand: site.strand, siteStartBp: site.start, siteEndBp: site.end,
      ...(site.preview ? { preview: true as const } : {}), ...(site.tail ? { tailLength: site.tail.length } : {}) };
    return site.start <= site.end
      ? [{ ...binding, startCol: site.start - 1, endCol: site.end - 1 }]
      : [
        { ...binding, startCol: site.start - 1, endCol: length - 1 },
        { ...binding, startCol: 0, endCol: site.end - 1 },
      ];
  });
}
