/**
 * similarity-graph-modal.ts — Force-directed sequence similarity graph viewer.
 *
 * Wraps the pure k-mer similarity engine (src/plasmid/similarity-graph.ts)
 * around the existing ForceLayout from src/notebook-graph-live.ts. The modal
 * is intentionally agnostic about input source: it reads the active note's
 * MSA codeblock, lets the user pick plasmids from the vault library, or
 * accepts a pasted FASTA blob.
 *
 * Layout and motion behaviour matches the notebook-graph modal:
 *   - 30 invisible warmup ticks before first paint.
 *   - Eased fade-in once the layout has settled.
 *   - Animation auto-stops when the engine reports converged for 30 frames;
 *     pointer events resume the loop.
 */
import { App, setIcon, TFile } from "obsidian";
import {
  getSimilarityGraphWorkerSource,
  loadSimilarityGraphWorkerSource,
} from "../workers/similarity-graph-worker-source";
import { notify } from "../util/notify";
import { ForceLayout, type LiveNode, type PositionSnapshot } from "../notebook-graph-live";
import {
  createSimilarityGraphSession,
  similarityGraphForceNodes,
  SIMILARITY_GRAPH_DEFAULT_K_DNA,
  SIMILARITY_GRAPH_DEFAULT_K_PROTEIN,
  SIMILARITY_GRAPH_MAX_K,
  SIMILARITY_GRAPH_MIN_K,
  type SimilarityGraph,
  type SimilarityGraphInput,
} from "../plasmid/similarity-graph";
import { parseFasta } from "../plasmid/fasta";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { createActionButton, prefersReducedMotion, rafDebounce } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { openGraphNote } from "./graph-open-helpers";
import { computeReadableGraphFit } from "./graph-camera-fit";
import { canvasFont, invalidateCanvasFont } from "./canvas-font";
import { setCanvasFade, setCanvasPointer, setHoverCardVisible } from "./graph-surface-state";
import { buildSimilarityHitIndex, hitSimilarityNode, visibleSimilarityEdges } from "./similarity-graph-render-plan";
import {
  cullLabelsByDensity,
  resolveLabelOverlaps,
  type LabelDensityNode,
  type LabelRect,
  type OverlapCandidate,
} from "./graph-label-cull";
import {
  FADE_IN_MS,
  STABLE_FRAMES_NEEDED,
  STABILITY_THRESHOLD,
  warmForceLayoutForInitialFit,
  warmForceLayoutForInitialFitInSlices,
} from "./force-layout-defaults";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. Force-directed canvas — positions are
 *  carried with a graphCacheKey gate so they only re-apply when the same
 *  source/type/k/threshold/sequence-set combination is rebuilt. */
export interface PersistedSimilarityViewerState {
  source: "active-msa" | "plasmid-library" | "paste-fasta";
  type: "dna" | "protein";
  kmer: number;
  threshold: number;
  selectedPlasmids?: string[];
  /** Truncated to first 8KB to keep the settings payload small. */
  pastedFasta?: string;
  positions: Record<string, { x: number; y: number; fixed: boolean }>;
  graphCacheKey?: string;
  version: 1;
  savedAt: number;
}

export interface SimilarityGraphModalPlugin
  extends PersistedModalPlugin<"similarityViewerState", PersistedSimilarityViewerState> {
  register?(callback: () => void): void;
}

/** Maximum bytes of pasted FASTA we persist. Keeping the snapshot small
 *  matters because settings.json is loaded synchronously on every open. */
const SIMILARITY_PASTED_FASTA_MAX_BYTES = 8 * 1024;

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const NODE_RADIUS = 14;
const NODE_RADIUS_HOVER = 18;
const HOVER_HIT_PADDING = 6;

/** Duration (ms) of the accent ring around a node when focused from
 *  the tab-traversable list. */
const LIST_HIGHLIGHT_MS = 600;

const LABEL_DENSITY_CELL_PX = 100;
const LABEL_DENSITY_PER_CELL = 4;
const LABEL_DENSE_NODE_THRESHOLD = 10;
const LABEL_RECT_PAD_X = 8;
const LABEL_RECT_PAD_Y = 4;
const EMPTY_CULLED: ReadonlySet<string> = new Set();
const SIMILARITY_DRAG_THRESHOLD_PX = 3;
const LARGE_GRAPH_NODE_LIMIT = 180;
const LARGE_GRAPH_EDGE_LIMIT = 600;
const ANIMATION_MAX_MS = 4000;
let similarityCanvasLabelSequence = 0;

const MSA_CODEBLOCK_RE = /^(?<fence>`{3,})molbio-msa[^\r\n]*\r?\n(?<body>[\s\S]*?)\r?\n\k<fence>[ \t]*\r?$/m;

type SourceMode = "active-msa" | "plasmid-library" | "paste-fasta";

export interface SimilarityGraphModalOptions {
  /** Pre-fill the FASTA paste box. Useful for tests / scripted callers. */
  initialFasta?: string;
  /** Pre-select a source mode. */
  initialSource?: SourceMode;
  /** Override the threshold default (0..1). */
  initialThreshold?: number;
  /** Override the type radio default. */
  initialType?: "dna" | "protein";
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class SimilarityGraphModal extends MolBioModal {
  private readonly viewOpts: SimilarityGraphModalOptions;
  private readonly plugin: SimilarityGraphModalPlugin | null;
  /** Snapshot loaded during construction. Null when no plugin or no saved
   *  state. Cleared after first successful position application. */
  private restoredSnapshot: PersistedSimilarityViewerState | null = null;
  /** True when the most recent build applied saved positions so `refreshGraphView` skips warmup ticks. */
  private restoredFromSnapshot = false;
  /** Pending position dictionary, applied to the layout once it has been
   *  rebuilt with matching node IDs. */
  private pendingPositions: Record<string, { x: number; y: number; fixed: boolean }> | null = null;

  // Header DOM refs.
  private rootEl!: HTMLDivElement;
  private sourceSelectEl: HTMLSelectElement | null = null;
  private typeDnaRadio: HTMLInputElement | null = null;
  private typeProteinRadio: HTMLInputElement | null = null;
  private kSliderEl: HTMLInputElement | null = null;
  private kValueEl: HTMLSpanElement | null = null;
  private kHintEl: HTMLDivElement | null = null;
  private thresholdSliderEl: HTMLInputElement | null = null;
  private thresholdValueEl: HTMLSpanElement | null = null;
  private thresholdHintEl: HTMLDivElement | null = null;
  private librarySelectEl: HTMLDivElement | null = null;
  private libraryControlsEl: HTMLDivElement | null = null;
  private libraryFilterEl: HTMLInputElement | null = null;
  private libraryCountEl: HTMLSpanElement | null = null;
  private editLibrarySelectionBtnEl: HTMLButtonElement | null = null;
  private librarySelectionExpanded = false;
  private libraryScanComplete = false;
  private libraryScanPromise: Promise<void> | null = null;
  private lastLibrarySelectionIndex: number | null = null;
  private libraryRetryBtn: HTMLButtonElement | null = null;
  private fastaTextareaEl: HTMLTextAreaElement | null = null;
  private buildBtnEl: HTMLButtonElement | null = null;
  private cancelBtnEl: HTMLButtonElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private statsEl: HTMLDivElement | null = null;
  private warningsEl: HTMLDivElement | null = null;
  private canvasWrapEl: HTMLDivElement | null = null;
  private noLinksEl: HTMLDivElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  /** Off-screen accessible name for the canvas (aria-labelledby target). An
   *  aria-label on the canvas renders as an Obsidian hover tooltip. */
  private canvasLabelEl: HTMLSpanElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private emptyStateEl: HTMLDivElement | null = null;
  private progressEl: HTMLDivElement | null = null;
  private emptyStateDescEl: HTMLParagraphElement | null = null;
  /**
   * Visually-hidden screen-reader live region. Force-directed
   * canvases are inherently visual — without this, an SR user has no way to
   * know the similarity graph rebuilt or what's in it.
   */
  private srRegionEl: HTMLDivElement | null = null;
  private lastSrAnnouncement = "";

  // Graph + layout state.
  private graph: SimilarityGraph = { nodes: [], edges: [], warnings: [] };
  private displayGraph: SimilarityGraph = this.graph;
  private displayCenterId: string | null = null;
  private readonly fallbackSession = createSimilarityGraphSession();
  private similarityWorker: Worker | null = null;
  private similarityWorkerUrl: string | null = null;
  private pendingWorkerBuild: {
    id: number;
    input: SimilarityGraphInput;
    resolve: (graph: SimilarityGraph | Promise<SimilarityGraph>) => void;
    reject: (error: Error) => void;
  } | null = null;
  /** Set once the Blob worker fails to run the engine; later builds stay on
   *  the sliced main-thread path instead of failing Compute. */
  private similarityWorkerFailed = false;
  private layout: ForceLayout | null = null;
  private degreeById = new Map<string, number>();
  private builtInputKey: string | null = null;
  private edgeCanvas: HTMLCanvasElement | null = null;
  private edgePositions: readonly PositionSnapshot[] | null = null;
  private edgeCacheWidth = 0;
  private edgeCacheHeight = 0;
  private edgeCameraX = 0;
  private edgeCameraY = 0;
  private edgeCameraScale = 1;
  private paintEdges: SimilarityGraph["edges"] = [];
  private hitCells = new Map<string, LiveNode[]>();
  private hitPositions: readonly PositionSnapshot[] | null = null;

  // List-panel state.
  private listToggleBtnEl: HTMLButtonElement | null = null;
  private listPanelEl: HTMLDivElement | null = null;
  private listSearchInputEl: HTMLInputElement | null = null;
  private listSortSelectEl: HTMLSelectElement | null = null;
  private listItemsEl: HTMLUListElement | null = null;
  private listPanelOpen = false;
  private listSearchQuery = "";
  private listSortBy: "title" | "degree" | "role" = "title";
  private listHighlightNodeId: string | null = null;
  private listHighlightUntil = 0;
  private listHighlightTimerId: number | null = null;

  // Camera state.
  private cameraX = 0;
  private cameraY = 0;
  private cameraScale = 0.9;
  /** Re-fit the camera every frame while the layout is still settling after
   *  the warmup, so outer nodes that converge late do not leave the graph as
   *  a small cluster. Cleared when the loop stops or the user moves the
   *  camera (wheel, pan, node drag, list jump). */
  private autoFitUntilSettled = false;

  // Interaction state.
  private isPanning = false;
  private panLastX = 0;
  private panLastY = 0;
  private draggingNodeId: string | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragPinned = false;
  private suppressNextClick = false;
  private hoverNodeId: string | null = null;

  // Animation loop.
  private rafId: number | null = null;
  private staticPaintRafId: number | null = null;
  private lastFrameTime = 0;
  private stableStreak = 0;
  private firstPaintAt = 0;
  private animationStartedAt = 0;

  // Vault library cache (loaded async after onOpen).
  private vaultPlasmids: VaultPlasmid[] = [];
  private vaultScanError: string | null = null;

  // ResizeObserver / theme observer.
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;

  // Route all canvas listeners through an AbortController so onClose() tears
  // them down in one shot. Without this, closing the modal mid-interaction
  // could leave the canvas references alive in the listener closures,
  // defeating GC of the modal graph.
  private canvasAbort: AbortController | null = null;
  /** Fence async vault scans/builds and deferred focus work by modal session. */
  private vaultScanGeneration = 0;
  private buildGeneration = 0;
  private similarityBuildCancelled = false;
  private similarityInitialFocusTimer: number | null = null;
  private readonly onHeaderInput = (event: Event): void => {
    this.invalidateBuildForInput(event);
    this.refreshEmptyStatePrompt();
  };

  constructor(
    app: App,
    opts?: SimilarityGraphModalOptions,
    plugin: SimilarityGraphModalPlugin | null = null,
  ) {
    super(app, { title: "Sequence similarity graph" });
    this.viewOpts = opts ?? {};
    this.plugin = plugin;
    const WeakRefClass = (globalThis as unknown as {
      WeakRef?: new (modal: SimilarityGraphModal) => { deref(): SimilarityGraphModal | undefined };
    }).WeakRef;
    if (WeakRefClass) {
      const modal = new WeakRefClass(this);
      plugin?.register?.(() => modal.deref()?.cancelSimilarityBuild());
    } else {
      plugin?.register?.(() => this.cancelSimilarityBuild());
    }
    // Surface the saved snapshot so renderHeader() and the auto-build path can
    // consult it when picking the initial source / sliders / library selection.
    this.restoredSnapshot = this.loadSavedSnapshot();
  }

  /** Read + validate the persisted viewer state. Bad data is silently
   *  dropped — calling code expects a usable snapshot or null. */
  private loadSavedSnapshot(): PersistedSimilarityViewerState | null {
    const saved = this.plugin?.settings?.similarityViewerState;
    if (!saved || saved.version !== 1) return null;
    if (
      saved.source !== "active-msa" &&
      saved.source !== "plasmid-library" &&
      saved.source !== "paste-fasta"
    ) return null;
    if (saved.type !== "dna" && saved.type !== "protein") return null;
    if (typeof saved.kmer !== "number" || !Number.isFinite(saved.kmer)) return null;
    if (typeof saved.threshold !== "number" || !Number.isFinite(saved.threshold)) return null;
    return saved;
  }

  private initialSourceMode(): SourceMode {
    if (this.viewOpts.initialSource) return this.viewOpts.initialSource;
    if (this.restoredSnapshot?.source === "paste-fasta"
      && !(this.viewOpts.initialFasta || this.restoredSnapshot.pastedFasta)?.trim()) return "plasmid-library";
    return this.restoredSnapshot?.source ?? "plasmid-library";
  }

  onOpen(): void {
    super.onOpen();
    this.similarityBuildCancelled = false;
    // Re-read settings when the same controller instance is reopened. A prior
    // close may have persisted a newer snapshot than the constructor saw.
    this.restoredSnapshot = this.loadSavedSnapshot();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-similarity-graph-modal");
    this.rootEl = contentEl.createDiv({ cls: "molbio-similarity-graph-root" });

    // Mount the SR live region as the very first child so screen readers
    // hear graph-state announcements before any visual chrome.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-offscreen-live-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    this.renderHeader();
    this.rootEl.addEventListener("input", this.onHeaderInput);
    this.rootEl.addEventListener("change", this.onHeaderInput);
    this.renderCanvas();
    this.renderEmptyState();
    this.refreshEmptyStatePrompt();
    this.attachInteractions();

    // Vault scan runs in the background; the dropdown picks it up when ready.
    this.libraryScanPromise = this.refreshVaultLibrary();

    // Initial focus: paste textarea when source is paste-fasta, else source dropdown.
    const session = this.captureModalSession();
    this.similarityInitialFocusTimer = window.setTimeout(() => {
      this.similarityInitialFocusTimer = null;
      if (!this.isModalSessionCurrent(session)) return;
      const initialMode = this.initialSourceMode();
      if (initialMode === "paste-fasta" && this.fastaTextareaEl?.isConnected) {
        this.fastaTextareaEl.focus();
      } else if (this.sourceSelectEl?.isConnected) {
        this.sourceSelectEl.focus();
      }
    }, 0);

    // Auto-build when the active note has an MSA codeblock
    // and the user is on the (default) active-msa source. Mirrors the
    // PPI/notebook-graph pattern where the modal opens already populated.
    // Skipped silently when no MSA codeblock is present so the empty state
    // stays put with its calm onboarding copy.
    const initialMode = this.initialSourceMode();
    if (initialMode === "active-msa" || (!this.viewOpts.initialSource && !this.restoredSnapshot?.source)) {
      void this.maybeAutoBuildFromActiveMsa();
    }

    // Mod+Enter triggers Compute similarity from anywhere, as in the restriction
    // heatmap modal, so users editing the FASTA textarea or sliders never have
    // to grab the mouse.
    this.scope.register(["Mod"], "Enter", () => {
      this.buildBtnEl?.click();
    });

    // Mod+L toggles the tab-traversable node list panel.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });
  }

  /** Detect whether the active note carries a `molbio-msa` codeblock and, if
   *  so, auto-fire the Build flow. Errors are swallowed silently — failing
   *  back to the manual empty state is the correct UX. */
  private async maybeAutoBuildFromActiveMsa(): Promise<void> {
    const session = this.captureModalSession();
    const useLibrary = (): void => {
      if (this.viewOpts.initialSource || !this.isModalSessionCurrent(session) || this.buildBtnEl?.disabled) return;
      if (this.sourceSelectEl?.value === "active-msa") {
        this.sourceSelectEl.value = "plasmid-library";
        this.sourceSelectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    try {
      const file = this.app.workspace.getActiveFile();
      if (!file || !(file instanceof TFile) || file.extension.toLowerCase() !== "md") {
        useLibrary();
        return;
      }
      const content = await this.app.vault.cachedRead(file);
      if (
        !this.isModalSessionCurrent(session)
        || this.app.workspace.getActiveFile()?.path !== file.path
      ) return;
      if (!extractMsaCodeblockBody(content)) {
        useLibrary();
        return;
      }
      if (this.buildBtnEl?.disabled || this.viewOpts.initialSource === "plasmid-library") return;
      if (this.sourceSelectEl?.value === "plasmid-library") {
        this.sourceSelectEl.value = "active-msa";
        this.sourceSelectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      // Defer one microtask so the modal frame paints first; users see the
      // empty state for a single frame, then the canvas fades in.
      queueMicrotask(() => {
        if (!this.isModalSessionCurrent(session)) return;
        void this.handleBuild();
      });
    } catch {
      useLibrary();
    }
  }

  onClose(): void {
    super.onClose();
    this.vaultScanGeneration += 1;
    this.cancelSimilarityBuild();
    this.rootEl?.removeEventListener("input", this.onHeaderInput);
    this.rootEl?.removeEventListener("change", this.onHeaderInput);
    if (this.similarityInitialFocusTimer !== null) {
      window.clearTimeout(this.similarityInitialFocusTimer);
      this.similarityInitialFocusTimer = null;
    }
    // Abort canvas listeners first so subsequent teardown cannot race with a
    // pointer event still in flight.
    this.canvasAbort?.abort();
    this.canvasAbort = null;
    // Persist final state (including settled positions) before tearing the
    // engine down. Snapshot is best-effort — if the layout is empty (no graph
    // built) we still save the form state so reopening lands on the same source.
    void this.persistToSettings();
    this.stopAnimation();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
      this.listHighlightTimerId = null;
    }
    this.srRegionEl = null;
    this.canvasLabelEl = null;
    this.autoFitUntilSettled = false;
    this.lastSrAnnouncement = "";
    this.contentEl.empty();
    this.graph = { nodes: [], edges: [], warnings: [] };
    this.displayGraph = this.graph;
    this.layout = null;
    this.degreeById.clear();
    this.edgeCanvas = null;
    this.hitCells.clear();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /** Capture form state + curated positions and write through to settings.
   *  When called without a precomputed cacheKey, derives one from the live
   *  form values + node IDs. Best-effort; failures log silently. */
  private async persistToSettings(precomputedCacheKey?: string): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const positions: Record<string, { x: number; y: number; fixed: boolean }> = {};
      if (this.layout) {
        const snap = this.layout.serializeLayout();
        for (const entry of snap.nodes) {
          positions[entry.id] = { x: entry.x, y: entry.y, fixed: entry.fixed };
        }
      }
      const source = this.currentSource();
      const selectedPlasmids = source === "plasmid-library" && this.librarySelectEl
        ? this.selectedLibraryPaths()
        : undefined;
      const pastedRaw = source === "paste-fasta" ? (this.fastaTextareaEl?.value ?? "") : "";
      const pastedFasta = source === "paste-fasta" && pastedRaw.length > 0
        ? truncateFastaForStorage(pastedRaw)
        : undefined;
      const cacheKey = precomputedCacheKey ?? computeSimilarityCacheKey({
        source,
        type: this.currentType(),
        kmer: this.currentK(),
        threshold: this.currentThreshold(),
        nodeIds: this.graph.nodes.map((n) => n.id),
      });
      plugin.settings.similarityViewerState = {
        source,
        type: this.currentType(),
        kmer: this.currentK(),
        threshold: this.currentThreshold(),
        selectedPlasmids,
        pastedFasta,
        positions,
        graphCacheKey: cacheKey,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist similarity viewer state:", err);
    }
  }

  /** Discard the saved snapshot, clear the active graph, and unfix any
   *  pinned nodes. Mirrors the connections-center reset semantics. */
  private resetState(): void {
    this.cancelActiveBuild();
    this.restoredSnapshot = null;
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    if (this.layout) {
      for (const node of this.layout.getNodes()) {
        if (node.fixed) this.layout.unfix(node.id);
      }
    }
    if (this.plugin?.settings && this.plugin.settings.similarityViewerState !== undefined) {
      this.plugin.settings.similarityViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear similarity viewer state:", err);
        }
      })();
    }
    this.graph = { nodes: [], edges: [], warnings: [] };
    this.builtInputKey = null;
    this.canvasWrapEl?.classList.remove("is-stale");
    this.displayGraph = this.graph;
    this.displayCenterId = null;
    this.terminateSimilarityWorker();
    this.fallbackSession.clear();
    this.layout = null;
    this.degreeById.clear();
    if (this.canvasEl) setCanvasFade(this.canvasEl, "blank");
    this.refreshStats();
    this.refreshWarnings();
    this.refreshCanvasAriaLabel();
    this.librarySelectionExpanded = this.currentSource() === "plasmid-library";
    this.refreshSourcePanel();
    this.refreshEmptyStatePrompt();
    // Keep the list panel synced with the empty graph.
    this.refreshListToggleLabel();
    this.refreshListItems();
    this.showEmptyState();
    notify.ok("Similarity graph viewer reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-similarity-graph-header" });

    // Source row
    const sourceRow = header.createDiv({ cls: "molbio-similarity-graph-row" });
    const sourceLabel = sourceRow.createEl("label", { cls: "molbio-similarity-graph-field" });
    sourceLabel.createSpan({ text: "Sequence source" });
    const select = sourceLabel.createEl("select", {
      cls: "molbio-similarity-graph-source",
      attr: { "aria-label": "Sequence source" },
    });
    const opts: { value: SourceMode; label: string; description: string }[] = [
      {
        value: "active-msa",
        label: "Active note's MSA codeblock",
        description: "Use the active molbio-msa block.",
      },
      {
        value: "plasmid-library",
        label: "Selected plasmids from library",
        description: "Compare selected plasmid notes.",
      },
      {
        value: "paste-fasta",
        label: "Paste FASTA…",
        description: "Paste raw or aligned multi-FASTA.",
      },
    ];
    // Initial source = caller-supplied opts win; otherwise reuse last-session
    // source from the snapshot; otherwise the default ("active-msa").
    const initialSourceMode = this.initialSourceMode();
    for (const opt of opts) {
      const optEl = select.createEl("option", { text: opt.label, value: opt.value });
      // <option title> falls back to the dropdown's own tooltip on most platforms;
      // we mirror it on the live select element below so users always see the
      // active option's description without opening the dropdown.
      optEl.title = opt.description;
      if (initialSourceMode === opt.value) optEl.selected = true;
    }
    // Inline helper text under the select describing the active option. Calmer
    // than tooltips alone — keyboard users see the description on focus.
    const sourceHint = sourceLabel.createDiv({
      cls: "molbio-similarity-graph-source-hint",
      attr: { "aria-live": "polite" },
    });
    const refreshHint = (): void => {
      const value = select.value as SourceMode;
      const desc = opts.find((o) => o.value === value)?.description ?? "";
      sourceHint.setText(desc);
      select.title = desc;
    };
    select.addEventListener("change", () => {
      this.librarySelectionExpanded = this.currentSource() === "plasmid-library";
      this.refreshSourcePanel();
      this.warningsEl?.empty();
      if (this.warningsEl) this.warningsEl.hide();
      this.refreshEmptyStatePrompt();
      refreshHint();
    });
    refreshHint();
    this.sourceSelectEl = select;
    this.librarySelectionExpanded = initialSourceMode === "plasmid-library";

    // Type radio
    const typeField = sourceRow.createDiv({ cls: "molbio-similarity-graph-field" });
    typeField.createSpan({ text: "Sequence type" });
    const typeGroup = typeField.createDiv({
      cls: "molbio-similarity-graph-radio-group",
      attr: { role: "radiogroup", "aria-label": "Sequence type" },
    });
    const dnaWrap = typeGroup.createEl("label", { cls: "molbio-similarity-graph-radio" });
    this.typeDnaRadio = dnaWrap.createEl("input", { attr: { type: "radio", name: "molbio-sim-type", value: "dna" } });
    dnaWrap.createSpan({ text: "DNA" });
    const proteinWrap = typeGroup.createEl("label", { cls: "molbio-similarity-graph-radio" });
    this.typeProteinRadio = proteinWrap.createEl("input", { attr: { type: "radio", name: "molbio-sim-type", value: "protein" } });
    proteinWrap.createSpan({ text: "Protein" });
    // Initial type = caller opts > snapshot > default ("dna").
    const initialType: "dna" | "protein" =
      this.viewOpts.initialType ?? this.restoredSnapshot?.type ?? "dna";
    this.typeDnaRadio.checked = initialType === "dna";
    this.typeProteinRadio.checked = initialType === "protein";
    this.typeDnaRadio.addEventListener("change", () => this.recommendKForType());
    this.typeProteinRadio.addEventListener("change", () => this.recommendKForType());

    // Slider row: k + threshold.
    const sliderRow = header.createDiv({ cls: "molbio-similarity-graph-row" });

    const kField = sliderRow.createDiv({ cls: "molbio-similarity-graph-field" });
    const kLabel = kField.createEl("label", { cls: "molbio-similarity-graph-slider-label" });
    kLabel.createSpan({ text: "k-mer size" });
    this.kValueEl = kLabel.createSpan({ cls: "molbio-similarity-graph-slider-value" });
    this.kSliderEl = kField.createEl("input", {
      cls: "molbio-similarity-graph-slider",
      attr: {
        type: "range",
        min: String(SIMILARITY_GRAPH_MIN_K),
        max: String(SIMILARITY_GRAPH_MAX_K),
        step: "1",
        "aria-label": "k-mer size",
        // Initial aria-valuetext; kept in sync by
        // refreshSliderLabels() below.
        "aria-valuetext": `k = ${SIMILARITY_GRAPH_MIN_K}`,
        title:
          "Smaller k = more sensitive (catches distant similarity, slower). "
          + "Larger k = faster, only catches strong/local similarity.",
      },
    });
    // Initial k = snapshot if present, else type-recommended default.
    const snapshotK = this.restoredSnapshot?.kmer;
    const defaultK = initialType === "protein" ? SIMILARITY_GRAPH_DEFAULT_K_PROTEIN : SIMILARITY_GRAPH_DEFAULT_K_DNA;
    const initialK = typeof snapshotK === "number" && Number.isFinite(snapshotK)
      ? Math.max(SIMILARITY_GRAPH_MIN_K, Math.min(SIMILARITY_GRAPH_MAX_K, Math.round(snapshotK)))
      : defaultK;
    this.kSliderEl.value = String(initialK);
    // Inline hint under the k slider that re-words tooltip + reacts to value.
    this.kHintEl = kField.createDiv({
      cls: "molbio-similarity-graph-slider-hint",
      attr: { "aria-live": "polite" },
    });
    this.kSliderEl.addEventListener("input", () => this.refreshSliderLabels());

    const tField = sliderRow.createDiv({ cls: "molbio-similarity-graph-field" });
    const tLabel = tField.createEl("label", { cls: "molbio-similarity-graph-slider-label" });
    tLabel.createSpan({ text: "Query identity threshold" });
    this.thresholdValueEl = tLabel.createSpan({ cls: "molbio-similarity-graph-slider-value" });
    this.thresholdSliderEl = tField.createEl("input", {
      cls: "molbio-similarity-graph-slider",
      attr: {
        type: "range",
        min: "0.1",
        max: "1.0",
        step: "0.01",
        "aria-label": "Query identity threshold",
        // Initial aria-valuetext; kept in sync by
        // refreshSliderLabels() below.
        "aria-valuetext": "at least 50% query identity",
        title:
          "Draw an edge when this fraction of the shorter sequence's bases match at its best ungapped placement.",
      },
    });
    // Initial threshold = caller opts > snapshot > 0.5.
    const initThreshold = clampThresholdValue(
      this.viewOpts.initialThreshold ?? this.restoredSnapshot?.threshold ?? 0.5,
    );
    this.thresholdSliderEl.value = String(initThreshold);
    // Inline hint under the threshold slider, mirroring the k pattern.
    this.thresholdHintEl = tField.createDiv({
      cls: "molbio-similarity-graph-slider-hint",
      attr: { "aria-live": "polite" },
    });
    this.thresholdSliderEl.addEventListener("input", () => this.refreshSliderLabels());

    // Source-specific input panel
    const sourcePanel = header.createDiv({ cls: "molbio-similarity-graph-source-panel" });
    sourcePanel.setAttribute("data-source-panel", "true");

    // Plasmid multi-select
    const librarySelect = sourcePanel.createDiv({
      cls: "molbio-similarity-graph-library",
      attr: { role: "group", "aria-label": "Selected plasmids" },
    });
    librarySelect.hide();
    this.librarySelectEl = librarySelect;
    const libraryControls = sourcePanel.createDiv({ cls: "molbio-similarity-graph-library-controls" });
    this.libraryControlsEl = libraryControls;
    const filter = libraryControls.createEl("input", {
      cls: "molbio-similarity-graph-library-filter",
      attr: { type: "search", placeholder: "Filter plasmids…", "aria-label": "Filter plasmids" },
    });
    filter.addEventListener("input", () => this.filterLibraryRows());
    this.libraryFilterEl = filter;
    const selectAll = libraryControls.createEl("button", { text: "Select all", attr: { type: "button" } });
    selectAll.addEventListener("click", () => this.setLibrarySelection(true));
    const clear = libraryControls.createEl("button", { text: "Clear", attr: { type: "button" } });
    clear.addEventListener("click", () => this.setLibrarySelection(false));
    this.libraryCountEl = libraryControls.createSpan({ cls: "molbio-similarity-graph-library-count" });
    librarySelect.addEventListener("change", () => this.refreshLibraryCount());

    const libraryRetryBtn = sourcePanel.createEl("button", {
      text: "Retry library scan",
      cls: "molbio-similarity-graph-retry",
      attr: { type: "button" },
    });
    libraryRetryBtn.hide();
    libraryRetryBtn.addEventListener("click", () => {
      this.vaultScanError = null;
      this.libraryScanPromise = this.refreshVaultLibrary();
    });
    this.libraryRetryBtn = libraryRetryBtn;

    // Paste textarea
    const fastaTextarea = sourcePanel.createEl("textarea", {
      cls: "molbio-similarity-graph-fasta",
      attr: {
        rows: "6",
        placeholder: ">sequence_1\nATCGATCG…\n>sequence_2\nATCG…",
        "aria-label": "FASTA input",
      },
    });
    fastaTextarea.hide();
    // Initial FASTA = caller opts > snapshot pastedFasta > empty.
    if (this.viewOpts.initialFasta) {
      fastaTextarea.value = this.viewOpts.initialFasta;
    } else if (this.restoredSnapshot?.pastedFasta) {
      fastaTextarea.value = this.restoredSnapshot.pastedFasta;
    }
    this.fastaTextareaEl = fastaTextarea;

    // Build CTA + stats row. The label "Compute similarity" says what the action
    // does: a similarity computation that yields a graph.
    const ctaRow = header.createDiv({ cls: "molbio-similarity-graph-cta-row" });
    // Route through createActionButton so the
    // similarity-graph CTA picks up the shared `molbio-action-btn` tokens.
    const buildBtn = createActionButton(ctaRow, {
      text: "Compute",
      cta: true,
      cls: "molbio-similarity-graph-build",
      onClick: () => void this.handleBuild(),
    });
    buildBtn.title = "Compute pairwise k-mer similarity and draw the graph.";
    this.buildBtnEl = buildBtn;
    const editLibrarySelectionBtn = createActionButton(ctaRow, {
      text: "Edit plasmids",
      cls: "molbio-similarity-graph-edit-plasmids",
      onClick: () => {
        this.librarySelectionExpanded = !this.librarySelectionExpanded;
        this.refreshSourcePanel();
      },
    });
    editLibrarySelectionBtn.hidden = true;
    this.editLibrarySelectionBtnEl = editLibrarySelectionBtn;
    const cancelBtn = ctaRow.createEl("button", {
      text: "Cancel",
      cls: "molbio-similarity-graph-cancel",
      attr: { type: "button" },
    });
    cancelBtn.hidden = true;
    cancelBtn.addEventListener("click", () => this.cancelActiveBuild());
    this.cancelBtnEl = cancelBtn;

    // List-nodes toggle. Reuses the reset chip's visual style so the
    // meta-action cluster reads as a single navigation strip.
    const listToggle = ctaRow.createEl("button", {
      cls: "molbio-similarity-graph-reset molbio-graph-list-toggle",
      attr: {
        type: "button",
        title: "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "aria-label": "Toggle node list",
        "aria-expanded": "false",
        "aria-controls": "molbio-similarity-graph-list-panel",
      },
    });
    const listIcon = listToggle.createSpan({ cls: "molbio-graph-list-toggle-icon" });
    setIcon(listIcon, "list");
    listToggle.createSpan({
      text: "Nodes (0)",
      cls: "molbio-graph-list-toggle-label",
    });
    listToggle.addEventListener("click", () => this.toggleListPanel());
    this.listToggleBtnEl = listToggle;

    // Reset chip. Clears the saved snapshot and the in-memory graph; hidden
    // when persistence is not wired (for example in test rigs).
    if (this.plugin) {
      const resetBtn = ctaRow.createEl("button", {
        cls: "molbio-similarity-graph-reset",
        attr: {
          type: "button",
          title: "Discard saved positions, sliders, and selection.",
          "aria-label": "Reset similarity graph viewer",
        },
      });
      const resetIcon = resetBtn.createSpan({ cls: "molbio-similarity-graph-reset-icon" });
      setIcon(resetIcon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetBtnEl = resetBtn;
    }

    const stats = ctaRow.createDiv({ cls: "molbio-similarity-graph-stats" });
    stats.setText("Choose a sequence source, then Compute.");
    this.statsEl = stats;

    this.warningsEl = header.createDiv({
      cls: "molbio-similarity-graph-warnings",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.warningsEl.hide();

    this.refreshSourcePanel();
    this.refreshSliderLabels();
  }

  private renderCanvas(): void {
    const wrap = this.rootEl.createDiv({ cls: "molbio-similarity-graph-canvas-wrap" });
    this.canvasWrapEl = wrap;
    const label = wrap.createSpan({ cls: "molbio-sr-only" });
    label.id = `molbio-similarity-graph-canvas-label-${++similarityCanvasLabelSequence}`;
    this.canvasLabelEl = label;
    const canvas = wrap.createEl("canvas", { cls: "molbio-similarity-graph-canvas" });
    this.canvasEl = canvas;
    // Keep the canvas Tab-focusable alongside the list panel; `role="img"` with
    // `aria-labelledby` announces the graph without triggering Obsidian's `aria-label` hover tooltip.
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", label.id);
    // Hide the canvas until first paint so users never see the explode-then-
    // settle simulation; reduced-motion users skip the fade-in entirely, so the
    // canvas starts at opacity 1.
    setCanvasFade(canvas, prefersReducedMotion() ? "shown" : "blank");
    this.refreshCanvasAriaLabel();

    // Message shown inside the card when the graph has nodes but no links, so
    // nothing moves in the layout when it appears.
    this.noLinksEl = wrap.createDiv({ cls: "molbio-similarity-graph-nolinks" });
    this.noLinksEl.hidden = true;

    const hoverLayer = wrap.createDiv({
      cls: "molbio-similarity-graph-hover-layer",
      attr: { "aria-hidden": "true" },
    });
    const card = hoverLayer.createDiv({
      cls: "molbio-similarity-graph-hover-card molbio-popover-fade",
      attr: { role: "tooltip" },
    });
    this.hoverCardEl = card;

    // Tab-traversable list panel mounted as a sibling overlay.
    this.renderListPanel(wrap);
  }

  /** Build the (hidden) list-panel overlay for the similarity graph. */
  private renderListPanel(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-graph-list-panel",
      attr: {
        id: "molbio-similarity-graph-list-panel",
        role: "region",
        "aria-label": "Node list",
        "aria-hidden": "true",
        inert: "",
      },
    });
    panel.classList.add("is-collapsed");
    this.listPanelEl = panel;

    const head = panel.createDiv({ cls: "molbio-graph-list-panel-head" });
    head.createEl("strong", {
      text: "All sequences",
      cls: "molbio-graph-list-panel-title",
    });
    const closeBtn = head.createEl("button", {
      cls: "molbio-graph-list-panel-close",
      attr: {
        type: "button",
        title: "Close node list (Ctrl+L / Cmd+L)",
        "aria-label": "Close node list",
      },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.setListPanelOpen(false));

    const controls = panel.createDiv({ cls: "molbio-graph-list-panel-controls" });
    const search = controls.createEl("input", {
      cls: "molbio-graph-list-panel-search",
      attr: {
        type: "search",
        placeholder: "Filter sequences…",
        "aria-label": "Filter sequences",
      },
    });
    const applyListSearchDebounced = rafDebounce(() => this.refreshListItems());
    search.addEventListener("input", () => {
      this.listSearchQuery = search.value;
      applyListSearchDebounced();
    });
    this.listSearchInputEl = search;

    const sortLabel = controls.createEl("label", { cls: "molbio-graph-list-panel-sort" });
    sortLabel.createSpan({ text: "Sort", cls: "molbio-graph-list-panel-sort-label" });
    const sort = sortLabel.createEl("select", {
      attr: { "aria-label": "Sort node list" },
    });
    for (const opt of [
      { value: "title", label: "Name" },
      { value: "degree", label: "Degree (most connected first)" },
      { value: "role", label: "Length (longest first)" },
    ] as const) {
      const o = sort.createEl("option", { value: opt.value, text: opt.label });
      if (this.listSortBy === opt.value) o.selected = true;
    }
    sort.addEventListener("change", () => {
      const value = sort.value;
      if (value === "title" || value === "degree" || value === "role") {
        this.listSortBy = value;
        this.refreshListItems();
      }
    });
    this.listSortSelectEl = sort;

    const items = panel.createEl("ul", {
      cls: "molbio-graph-list-panel-items",
      attr: { role: "list" },
    });
    this.listItemsEl = items;
    this.refreshListItems();
  }

  private toggleListPanel(): void {
    this.setListPanelOpen(!this.listPanelOpen);
  }

  private setListPanelOpen(open: boolean): void {
    this.listPanelOpen = open;
    const panel = this.listPanelEl;
    const toggle = this.listToggleBtnEl;
    if (panel) {
      panel.classList.toggle("is-collapsed", !open);
      panel.setAttribute("aria-hidden", String(!open));
      if (open) {
        panel.removeAttribute("inert");
      } else {
        panel.setAttribute("inert", "");
      }
    }
    if (toggle) toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      this.refreshListItems();
      const target = this.listSearchInputEl;
      if (target) queueMicrotask(() => target.focus({ preventScroll: true }));
    } else if (this.canvasEl) {
      const canvas = this.canvasEl;
      queueMicrotask(() => canvas.focus({ preventScroll: true }));
    }
    this.requestStaticPaint();
  }

  /** Rebuild the list `<ul>` from the active similarity graph. The
   *  `role` sort doubles as a length sort (longer = more informative for
   *  k-mer similarity); reusing the same key surface keeps the modal pattern
   *  uniform across the five force-directed graphs. */
  private refreshListItems(): void {
    const items = this.listItemsEl;
    if (!items) return;
    items.empty();
    if (this.graph.nodes.length === 0) {
      items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: "No sequences loaded.",
      });
      return;
    }
    if (!this.listPanelOpen && this.graph.nodes.length > 300) {
      items.createEl("li", { cls: "molbio-graph-list-panel-empty", text: "Open Nodes to browse all sequences." });
      return;
    }
    const query = this.listSearchQuery.trim().toLowerCase();
    const filtered: Array<{ node: SimilarityGraph["nodes"][number]; degree: number }> = [];
    for (const node of this.graph.nodes) {
      const label = (node.name || node.id).toLowerCase();
      if (query && !label.includes(query)) continue;
      filtered.push({ node, degree: this.degreeById.get(node.id) ?? 0 });
    }
    filtered.sort((a, b) => {
      const aLabel = a.node.name || a.node.id;
      const bLabel = b.node.name || b.node.id;
      switch (this.listSortBy) {
        case "degree":
          return b.degree - a.degree || aLabel.localeCompare(bLabel);
        case "role":
          return b.node.length - a.node.length || aLabel.localeCompare(bLabel);
        case "title":
        default:
          return aLabel.localeCompare(bLabel);
      }
    });
    if (filtered.length === 0) {
      items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: query
          ? `No sequences match "${this.listSearchQuery}"`
          : "No sequences to show.",
      });
      return;
    }
    const colors = resolvePalette(this.contentEl);
    for (const entry of filtered) {
      const li = items.createEl("li", { cls: "molbio-graph-list-panel-item" });
      const label = entry.node.name || entry.node.id;
      const btn = li.createEl("button", {
        cls: "molbio-graph-list-panel-btn",
        attr: {
          type: "button",
          tabindex: "0",
          "aria-label":
            `${label}, length ${entry.node.length.toLocaleString()}, ${entry.degree.toLocaleString()} edge${entry.degree === 1 ? "" : "s"}`,
        },
      });
      const dot = btn.createSpan({ cls: "molbio-graph-list-panel-dot" });
      dot.style.backgroundColor = colors.node;
      const text = btn.createSpan({ cls: "molbio-graph-list-panel-text" });
      text.createSpan({ text: label, cls: "molbio-graph-list-panel-label" });
      text.createSpan({
        text: `length ${entry.node.length.toLocaleString()} · ${entry.degree.toLocaleString()} edge${entry.degree === 1 ? "" : "s"}`,
        cls: "molbio-graph-list-panel-sub",
      });
      btn.addEventListener("click", () => this.focusNodeFromList(entry.node.id));
      btn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.focusNodeFromList(entry.node.id);
        }
      });
    }
  }

  /** Keep the toggle's count badge + items in sync. */
  private refreshListToggleLabel(): void {
    if (!this.listToggleBtnEl) return;
    const labelEl = this.listToggleBtnEl.querySelector<HTMLSpanElement>(
      ".molbio-graph-list-toggle-label",
    );
    if (!labelEl) return;
    labelEl.setText(`Nodes (${this.graph.nodes.length.toLocaleString()})`);
  }

  /** React to a list item click by centring the camera on the chosen
   *  node, flashing an accent ring, and announcing the focus. */
  private focusNodeFromList(nodeId: string): void {
    const layout = this.layout;
    if (!layout) return;
    const live = layout.getNode(nodeId);
    if (!live) {
      if (this.graph.nodes.length > 300) {
        this.displayCenterId = nodeId;
        void this.refreshGraphView().then(() => this.focusNodeFromList(nodeId));
      }
      return;
    }
    // Raise the zoom before centring: the camera offset is in scaled units,
    // so centring first would place the node off-centre after the zoom.
    this.autoFitUntilSettled = false;
    if (this.cameraScale < 0.6) this.cameraScale = 0.95;
    this.cameraX = live.x * this.cameraScale;
    this.cameraY = live.y * this.cameraScale;
    this.listHighlightNodeId = nodeId;
    this.listHighlightUntil = performance.now() + LIST_HIGHLIGHT_MS;
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
    }
    this.listHighlightTimerId = window.setTimeout(() => {
      this.listHighlightNodeId = null;
      this.listHighlightTimerId = null;
      this.requestPaint();
    }, LIST_HIGHLIGHT_MS + 16);
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    const title = node?.name || nodeId;
    const degree = this.degreeById.get(nodeId) ?? 0;
    this.announce(
      `Focused on ${title}. Role: sequence. ${degree.toLocaleString()} connection${degree === 1 ? "" : "s"}.`,
    );
    this.requestPaint();
    this.setListPanelOpen(false);
  }

  /** Push a message to the visually-hidden SR live region. */
  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    if (message === this.lastSrAnnouncement) return;
    this.lastSrAnnouncement = message;
    this.srRegionEl.textContent = message;
  }

  /** Refresh the canvas' off-screen accessible name from current graph state. */
  private refreshCanvasAriaLabel(): void {
    if (!this.canvasLabelEl) return;
    const n = this.graph.nodes.length;
    const m = this.graph.edges.length;
    this.canvasLabelEl.textContent = n === 0
      ? "Sequence similarity force-directed graph (no graph yet). Choose a sequence source and click Compute."
      : `Sequence similarity force-directed graph: ${n.toLocaleString()} sequences, ${m.toLocaleString()} edges. Showing ${this.displayGraph.nodes.length.toLocaleString()} sequences on canvas.`;
  }

  /** Announce that the similarity graph has rebuilt. */
  private announceGraphRebuilt(): void {
    const n = this.graph.nodes.length;
    const m = this.graph.edges.length;
    if (n === 0) {
      this.announce("No similarity graph: no sequences gathered.");
      return;
    }
    this.announce(
      `Similarity graph rebuilt: ${n.toLocaleString()} nodes, ${m.toLocaleString()} edges. Use Tab to traverse.`,
    );
  }

  private renderEmptyState(): void {
    const wrap = this.canvasWrapEl;
    if (!wrap) return;
    const empty = wrap.createDiv({
      cls: "molbio-modal-empty-state molbio-similarity-graph-empty",
    });
    const iconHost = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconHost, "network");
    empty.createEl("h3", {
      text: "No sequences yet",
      cls: "molbio-modal-empty-state-title",
    });
    this.emptyStateDescEl = empty.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
    });
    createActionButton(empty, {
      text: "Compute graph",
      cls: "molbio-similarity-graph-empty-compute",
      onClick: () => void this.handleBuild(),
    });
    this.emptyStateEl = empty;
    const progress = wrap.createDiv({ cls: "molbio-similarity-graph-progress", attr: { role: "status", "aria-live": "polite" } });
    progress.createEl("strong", { text: "Building similarity graph…" });
    progress.createDiv({ cls: "molbio-similarity-graph-progress-detail", text: "Gathering sequences…" });
    progress.hidden = true;
    this.progressEl = progress;
    if (this.buildBtnEl) this.buildBtnEl.hidden = true;
  }

  private hideEmptyState(): void {
    if (!this.emptyStateEl) return;
    this.emptyStateEl.hide();
    if (this.buildBtnEl) this.buildBtnEl.hidden = false;
  }

  private showEmptyState(): void {
    if (!this.emptyStateEl) return;
    this.emptyStateEl.show();
    if (this.buildBtnEl) this.buildBtnEl.hidden = true;
  }

  private setBuildProgress(message: string): void {
    this.statsEl?.setText(message);
    const detail = this.progressEl?.querySelector<HTMLElement>(".molbio-similarity-graph-progress-detail");
    detail?.setText(message);
  }

  private setBuilding(building: boolean): void {
    if (this.buildBtnEl) this.buildBtnEl.disabled = building;
    if (this.cancelBtnEl) this.cancelBtnEl.hidden = !building;
    if (this.progressEl) this.progressEl.hidden = !building;
    if (this.emptyStateEl) this.emptyStateEl.style.display = building ? "none" : this.graph.nodes.length ? "none" : "";
    if (this.buildBtnEl) this.buildBtnEl.hidden = !building && !this.graph.nodes.length;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Source panel
  // ──────────────────────────────────────────────────────────────────────

  private refreshSourcePanel(): void {
    const mode = this.currentSource();
    const librarySource = mode === "plasmid-library";
    const showLibraryPicker = librarySource && this.librarySelectionExpanded;
    if (this.libraryControlsEl) {
      this.libraryControlsEl.style.display = showLibraryPicker ? "" : "none";
    }
    if (this.librarySelectEl) {
      this.librarySelectEl.style.display = showLibraryPicker ? "" : "none";
    }
    if (this.libraryFilterEl?.parentElement) {
      this.libraryFilterEl.parentElement.style.display = showLibraryPicker ? "" : "none";
    }
    if (this.libraryRetryBtn) {
      this.libraryRetryBtn.style.display =
        librarySource && this.vaultScanError ? "" : "none";
    }
    if (this.editLibrarySelectionBtnEl) {
      this.editLibrarySelectionBtnEl.hidden = !librarySource || this.graph.nodes.length === 0;
      this.editLibrarySelectionBtnEl.setText(showLibraryPicker ? "Hide plasmids" : "Edit plasmids");
      this.editLibrarySelectionBtnEl.setAttribute("aria-expanded", showLibraryPicker ? "true" : "false");
    }
    if (this.fastaTextareaEl) {
      this.fastaTextareaEl.style.display = mode === "paste-fasta" ? "" : "none";
    }
    this.refreshEmptyStatePrompt();
  }

  private refreshEmptyStatePrompt(): void {
    const desc = this.emptyStateDescEl;
    if (!desc || this.graph.nodes.length > 0) return;

    let message: string;
    if (this.currentSource() === "plasmid-library") {
      if (this.vaultScanError) {
        message = "The plasmid library could not be loaded. Retry the scan, then Compute.";
      } else if (!this.libraryScanComplete) {
        message = "Scanning the plasmid library…";
      } else if (this.vaultPlasmids.length === 0) {
        message = "No plasmid notes found. Choose another source, then Compute.";
      } else {
        const selectedPaths = new Set(this.selectedLibraryPaths());
        const usableCount = this.vaultPlasmids.filter((plasmid) =>
          selectedPaths.has(plasmid.path) && Boolean(plasmid.plasmid?.sequence),
        ).length;
        const selectedCount = selectedPaths.size;
        const missingSequenceCount = selectedCount - usableCount;
        if (usableCount >= 2) {
          message = `Compute will compare ${usableCount.toLocaleString()} selected plasmid sequences.`;
          if (missingSequenceCount > 0) {
            message += ` ${missingSequenceCount.toLocaleString()} selected plasmid${missingSequenceCount === 1 ? " has" : "s have"} no sequence and will be skipped.`;
          }
        } else if (usableCount === 1) {
          message = "Compute needs at least two plasmid sequences. One selected plasmid has a sequence.";
        } else {
          message = "Select at least two plasmids with sequences, then Compute.";
        }
      }
    } else if (this.currentSource() === "paste-fasta") {
      message = "Paste two or more FASTA sequences, then Compute.";
    } else {
      message = "Open a note with an MSA code block, then Compute.";
    }

    desc.setText(message);
    if (this.statsEl && !this.buildBtnEl?.disabled) this.statsEl.setText(message);
  }

  private currentSource(): SourceMode {
    const value = this.sourceSelectEl?.value;
    if (value === "plasmid-library" || value === "paste-fasta") return value;
    return "active-msa";
  }

  private currentType(): "dna" | "protein" {
    return this.typeProteinRadio?.checked ? "protein" : "dna";
  }

  private currentK(): number {
    const raw = Number.parseInt(this.kSliderEl?.value ?? "", 10);
    if (!Number.isFinite(raw)) {
      return this.currentType() === "protein"
        ? SIMILARITY_GRAPH_DEFAULT_K_PROTEIN
        : SIMILARITY_GRAPH_DEFAULT_K_DNA;
    }
    return Math.max(SIMILARITY_GRAPH_MIN_K, Math.min(SIMILARITY_GRAPH_MAX_K, raw));
  }

  private currentThreshold(): number {
    const raw = Number.parseFloat(this.thresholdSliderEl?.value ?? "");
    return clampThresholdValue(raw);
  }

  /** Bump the k slider toward the recommended default when the user changes type. */
  private recommendKForType(): void {
    if (!this.kSliderEl) return;
    const recommended =
      this.currentType() === "protein"
        ? SIMILARITY_GRAPH_DEFAULT_K_PROTEIN
        : SIMILARITY_GRAPH_DEFAULT_K_DNA;
    this.kSliderEl.value = String(recommended);
    this.refreshSliderLabels();
  }

  private refreshSliderLabels(): void {
    if (this.kValueEl && this.kSliderEl) {
      this.kValueEl.setText(this.kSliderEl.value);
      // Keep the numeric value explicit for screen readers.
      this.kSliderEl.setAttribute("aria-valuetext", `k = ${this.kSliderEl.value}`);
    }
    if (this.kHintEl && this.kSliderEl) {
      this.kHintEl.setText(kHintFor(Number.parseInt(this.kSliderEl.value, 10), this.currentType()));
    }
    if (this.thresholdValueEl && this.thresholdSliderEl) {
      const value = Number.parseFloat(this.thresholdSliderEl.value);
      this.thresholdValueEl.setText(`${(value * 100).toFixed(0)}% minimum`);
      // Screen readers hear a percentage rather than a 0..1 fraction.
      this.thresholdSliderEl.setAttribute(
        "aria-valuetext",
        `at least ${(value * 100).toFixed(0)}% query identity`,
      );
    }
    if (this.thresholdHintEl && this.thresholdSliderEl) {
      const value = Number.parseFloat(this.thresholdSliderEl.value);
      this.thresholdHintEl.setText(thresholdHintFor(value));
    }
  }

  private async refreshVaultLibrary(): Promise<void> {
    if (!this.librarySelectEl) return;
    this.libraryScanComplete = false;
    this.refreshEmptyStatePrompt();
    const session = this.captureModalSession();
    const generation = ++this.vaultScanGeneration;
    const librarySelectEl = this.librarySelectEl;
    let plasmids: VaultPlasmid[];
    let scanError: string | null = null;
    try {
      plasmids = await loadVaultPlasmids(this.app);
    } catch (err) {
      plasmids = [];
      scanError = "Could not scan plasmid notes. Use active MSA, paste FASTA, or retry the library scan.";
      console.warn("similarity-graph: vault scan failed", err);
    }
    if (
      !this.isModalSessionCurrent(session)
      || generation !== this.vaultScanGeneration
      || this.librarySelectEl !== librarySelectEl
      || !librarySelectEl.isConnected
    ) return;
    this.libraryScanComplete = true;
    this.vaultPlasmids = plasmids;
    this.vaultScanError = scanError;
    this.refreshSourcePanel();
    librarySelectEl.empty();
    if (this.vaultPlasmids.length === 0) {
      librarySelectEl.createDiv({ text: this.vaultScanError ?? "No plasmid notes found" });
      this.refreshLibraryCount();
      this.refreshEmptyStatePrompt();
      return;
    }
    // Restore the saved selection set when present so reopening on the
    // plasmid-library source doesn't lose the user's last picks.
    const savedSelection = new Set(this.restoredSnapshot?.selectedPlasmids ?? []);
    this.lastLibrarySelectionIndex = null;
    for (const [index, plasmid] of this.vaultPlasmids.entries()) {
      const row = librarySelectEl.createEl("label", { cls: "molbio-similarity-graph-library-row" });
      const checkbox = row.createEl("input", { type: "checkbox" }) as HTMLInputElement;
      checkbox.value = plasmid.path;
      checkbox.checked = this.restoredSnapshot?.selectedPlasmids === undefined || savedSelection.has(plasmid.path);
      checkbox.addEventListener("click", (event) => {
        if (event.shiftKey && this.lastLibrarySelectionIndex !== null) {
          const checkboxes = Array.from(librarySelectEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
          const start = Math.min(index, this.lastLibrarySelectionIndex);
          const end = Math.max(index, this.lastLibrarySelectionIndex);
          for (let i = start; i <= end; i++) checkboxes[i].checked = checkbox.checked;
        }
        this.lastLibrarySelectionIndex = index;
      });
      row.createSpan({ text: plasmid.name });
      row.createSpan({ cls: "molbio-similarity-graph-library-path", text: plasmid.path });
    }
    this.filterLibraryRows();
    this.refreshLibraryCount();
    this.refreshEmptyStatePrompt();
  }

  private filterLibraryRows(): void {
    const query = this.libraryFilterEl?.value.trim().toLowerCase() ?? "";
    for (const row of Array.from(this.librarySelectEl?.querySelectorAll<HTMLElement>(".molbio-similarity-graph-library-row") ?? [])) {
      row.hidden = !!query && !row.textContent?.toLowerCase().includes(query);
    }
  }

  private setLibrarySelection(checked: boolean): void {
    for (const row of Array.from(this.librarySelectEl?.querySelectorAll<HTMLElement>(".molbio-similarity-graph-library-row") ?? [])) {
      if (row.hidden) continue;
      const input = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (input) input.checked = checked;
    }
    this.refreshLibraryCount();
    this.refreshEmptyStatePrompt();
    this.markResultStale();
  }

  private refreshLibraryCount(): void {
    this.libraryCountEl?.setText(`${this.selectedLibraryPaths().length.toLocaleString()} of ${this.vaultPlasmids.length.toLocaleString()} selected`);
    this.refreshEmptyStatePrompt();
  }

  private selectedLibraryPaths(): string[] {
    return Array.from(this.librarySelectEl?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked') ?? [])
      .map((input) => input.value);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Build pipeline
  // ──────────────────────────────────────────────────────────────────────

  private async handleBuild(): Promise<void> {
    const session = this.captureModalSession();
    if (this.buildBtnEl?.disabled) return;
    const generation = ++this.buildGeneration;
    const buildBtnEl = this.buildBtnEl;
    const source = this.currentSource();
    const type = this.currentType();
    const threshold = this.currentThreshold();
    const kmer = this.currentK();
    this.setBuilding(true);
    this.setBuildProgress("Gathering sequences…");
    this.announce("Building similarity graph.");
    try {
      if (source === "plasmid-library") await this.libraryScanPromise;
      const sequences = await this.collectSequences(source);
      if (!this.isModalSessionCurrent(session) || generation !== this.buildGeneration) return;
      if (sequences.length === 0) {
        if (this.statsEl) {
          this.statsEl.empty();
          const emptyDiv = this.statsEl.createDiv({ cls: "molbio-modal-empty-state" });
          emptyDiv.createEl("div", { cls: "molbio-modal-empty-state-title", text: "No sequences gathered from the selected source." });
          emptyDiv.createEl("div", { cls: "molbio-modal-empty-state-desc", text: "Try selecting a different source." });
        }
        this.showEmptyState();
        if (this.canvasEl) setCanvasFade(this.canvasEl, "blank");
        this.announce("Could not gather any sequences from the selected source.");
        notify.warn("Could not gather any sequences from the selected source.");
        return;
      }

      const input: SimilarityGraphInput = {
        sequences,
        type,
        threshold,
        kmerSize: kmer,
        metric: "query-identity",
      };
      const graph = await this.computeGraph(input, generation);
      if (!this.isModalSessionCurrent(session) || generation !== this.buildGeneration) return;
      this.graph = graph;
      // Stage saved positions for refreshGraphView to apply, but only
      // when the new build's cacheKey matches the snapshot's. A different
      // source/k/threshold/sequence-set combination produces a fresh layout.
      const newCacheKey = computeSimilarityCacheKey({
        source,
        type,
        kmer,
        threshold,
        nodeIds: this.graph.nodes.map((n) => n.id),
      });
      if (
        this.restoredSnapshot &&
        this.restoredSnapshot.graphCacheKey &&
        this.restoredSnapshot.graphCacheKey === newCacheKey
      ) {
        this.pendingPositions = this.restoredSnapshot.positions ?? null;
      } else {
        this.pendingPositions = null;
      }
      this.builtInputKey = this.currentInputKey();
      this.canvasWrapEl?.classList.remove("is-stale");
      if (this.buildBtnEl) this.buildBtnEl.setText("Recompute");
      if (source === "plasmid-library") {
        this.librarySelectionExpanded = false;
        this.refreshSourcePanel();
      }
      await this.refreshGraphView();
      if (!this.isModalSessionCurrent(session) || generation !== this.buildGeneration) return;
      // Persist the curated form state + the new cache key. Positions are
      // captured separately on close (we don't yet have a final settled
      // layout).
      void this.persistToSettings(newCacheKey);
    } catch (err) {
      if (!this.isModalSessionCurrent(session) || generation !== this.buildGeneration) return;
      const message = err instanceof Error ? err.message : String(err);
      this.announce(`Could not build similarity graph: ${message}`);
      notify.error("Build similarity graph", err);
    } finally {
      if (
        this.isModalSessionCurrent(session)
        && generation === this.buildGeneration
        && this.buildBtnEl === buildBtnEl
      ) {
        this.setBuilding(false);
      }
    }
  }

  private currentInputKey(): string {
    return JSON.stringify([
      this.currentSource(), this.currentType(), this.currentK(), this.currentThreshold(),
      this.currentSource() === "plasmid-library" ? this.selectedLibraryPaths() : this.fastaTextareaEl?.value,
    ]);
  }

  private markResultStale(): void {
    if (!this.builtInputKey || this.currentInputKey() === this.builtInputKey) return;
    this.statsEl?.setText("Graph out of date. Recompute to apply these settings.");
    if (this.noLinksEl) this.noLinksEl.hidden = true;
    this.canvasWrapEl?.classList.add("is-stale");
    if (this.buildBtnEl) this.buildBtnEl.setText("Recompute");
  }

  private cancelActiveBuild(): void {
    if (!this.buildBtnEl?.disabled) return;
    this.buildGeneration += 1;
    this.terminateSimilarityWorker();
    this.fallbackSession.clear();
    this.setBuilding(false);
    this.statsEl?.setText("Build cancelled.");
    this.announce("Similarity graph build cancelled.");
  }

  private invalidateBuildForInput(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target === this.libraryFilterEl) return;
    if (!target.matches(".molbio-similarity-graph-header input, .molbio-similarity-graph-header select, .molbio-similarity-graph-header textarea, .molbio-similarity-graph-library input")) return;
    const wasBuilding = this.buildBtnEl?.disabled === true;
    if (wasBuilding) {
      this.cancelActiveBuild();
      this.statsEl?.setText("Inputs changed. Compute to update the graph.");
    }
    this.markResultStale();
  }

  private terminateSimilarityWorker(): void {
    this.pendingWorkerBuild?.reject(new DOMException("Similarity computation cancelled", "AbortError"));
    this.pendingWorkerBuild = null;
    this.similarityWorker?.terminate();
    this.similarityWorker = null;
    if (this.similarityWorkerUrl) URL.revokeObjectURL(this.similarityWorkerUrl);
    this.similarityWorkerUrl = null;
  }

  private cancelSimilarityBuild(): void {
    if (this.similarityBuildCancelled) return;
    this.similarityBuildCancelled = true;
    this.buildGeneration += 1;
    this.terminateSimilarityWorker();
    this.fallbackSession.clear();
  }

  /** Same engine on the main thread, in ~12 ms slices with progress. */
  private computeGraphOnMainThread(input: SimilarityGraphInput, generation: number): Promise<SimilarityGraph> {
    return this.fallbackSession.buildAsync(input, (done, total) => {
      if (generation !== this.buildGeneration) throw new DOMException("Similarity computation cancelled", "AbortError");
      this.setBuildProgress(`Comparing ${done} of ${total} sequences…`);
    });
  }

  /** A worker that cannot run the engine hands its build to the main thread. */
  private failSimilarityWorker(): void {
    const pending = this.pendingWorkerBuild;
    this.pendingWorkerBuild = null;
    this.similarityWorkerFailed = true;
    this.terminateSimilarityWorker();
    if (pending) pending.resolve(this.computeGraphOnMainThread(pending.input, pending.id));
  }

  private async computeGraph(input: SimilarityGraphInput, generation: number): Promise<SimilarityGraph> {
    if (typeof Worker === "undefined" || this.similarityWorkerFailed) {
      return this.computeGraphOnMainThread(input, generation);
    }
    const workerSource = getSimilarityGraphWorkerSource() ?? await loadSimilarityGraphWorkerSource();
    if (generation !== this.buildGeneration) {
      throw new DOMException("Similarity computation cancelled", "AbortError");
    }
    if (!workerSource) {
      return this.computeGraphOnMainThread(input, generation);
    }
    if (!this.similarityWorker) {
      try {
        const blob = new Blob([workerSource], { type: "text/javascript" });
        this.similarityWorkerUrl = URL.createObjectURL(blob);
        this.similarityWorker = new Worker(this.similarityWorkerUrl);
      } catch {
        this.similarityWorkerFailed = true;
        this.terminateSimilarityWorker();
        return this.computeGraphOnMainThread(input, generation);
      }
      this.similarityWorker.onmessage = (event: MessageEvent<{ id: number; graph?: SimilarityGraph; progress?: number; total?: number; error?: string }>) => {
        const message = event.data;
        const pending = this.pendingWorkerBuild;
        if (!pending || message.id !== pending.id) return;
        if (message.progress !== undefined) {
          this.setBuildProgress(`Comparing ${message.progress} of ${message.total} sequences…`);
          return;
        }
        if (message.graph) {
          this.pendingWorkerBuild = null;
          pending.resolve(message.graph);
        } else {
          console.warn("[molbio] similarity worker failed; computing on the main thread:", message.error);
          this.failSimilarityWorker();
        }
      };
      this.similarityWorker.onerror = (event) => {
        event.preventDefault?.();
        console.warn("[molbio] similarity worker failed; computing on the main thread:", event.message);
        this.failSimilarityWorker();
      };
    }
    return new Promise<SimilarityGraph>((resolve, reject) => {
      this.pendingWorkerBuild = { id: generation, input, resolve, reject };
      try {
        this.similarityWorker!.postMessage({ id: generation, input });
      } catch {
        this.failSimilarityWorker();
      }
    });
  }

  /** Resolve the chosen source into a list of typed sequences. */
  private async collectSequences(source = this.currentSource()): Promise<{ id: string; name: string; sequence: string }[]> {
    switch (source) {
      case "active-msa":
        return await this.sequencesFromActiveMsa();
      case "plasmid-library":
        return this.sequencesFromLibrary();
      case "paste-fasta":
        return this.sequencesFromFasta(this.fastaTextareaEl?.value ?? "");
    }
  }

  private async sequencesFromActiveMsa(): Promise<{ id: string; name: string; sequence: string }[]> {
    const file = this.app.workspace.getActiveFile();
    if (!file || !(file instanceof TFile) || file.extension.toLowerCase() !== "md") {
      notify.noMsaBlock();
      return [];
    }
    const content = await this.app.vault.cachedRead(file);
    const block = extractMsaCodeblockBody(content);
    if (!block) {
      notify.noMsaBlock();
      return [];
    }
    const fasta = extractAlignedFasta(block);
    if (!fasta) {
      notify.invalidMsaBlock("missing alignedFasta field");
      return [];
    }
    return this.sequencesFromFasta(fasta);
  }

  private sequencesFromLibrary(): { id: string; name: string; sequence: string }[] {
    if (!this.librarySelectEl) return [];
    const selected = this.selectedLibraryPaths();
    const out: { id: string; name: string; sequence: string }[] = [];
    for (const path of selected) {
      const plasmid = this.vaultPlasmids.find((p) => p.path === path);
      if (!plasmid) continue;
      const sequence = plasmid.plasmid?.sequence ?? "";
      if (!sequence) continue;
      out.push({ id: plasmid.path, name: plasmid.name, sequence });
    }
    return out;
  }

  private sequencesFromFasta(text: string): { id: string; name: string; sequence: string }[] {
    if (!text.trim()) return [];
    const parsed = parseFasta(text);
    if (!parsed.ok) return [];
    const out: { id: string; name: string; sequence: string }[] = [];
    for (let i = 0; i < parsed.records.length; i++) {
      const rec = parsed.records[i];
      const id = rec.name || `seq_${i + 1}`;
      // Strip alignment gaps before passing to the engine; the engine cleans
      // the alphabet itself, but stripping here keeps the length stat sensible.
      const sequence = rec.sequence.replace(/-/g, "");
      out.push({ id, name: rec.name || id, sequence });
    }
    return out;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Graph rendering
  // ──────────────────────────────────────────────────────────────────────

  private async refreshGraphView(): Promise<void> {
    this.stopAnimation();
    this.refreshStats();
    this.refreshWarnings();
    this.refreshCanvasAriaLabel();
    // Refresh the toggle's count badge eagerly so it reflects the new
    // graph state even on the empty-state path. The full item rebuild happens
    // below once degree counts have been computed.
    this.refreshListToggleLabel();

    if (this.graph.nodes.length === 0) {
      this.layout = null;
      this.degreeById.clear();
      this.refreshListItems();
      if (this.canvasEl) setCanvasFade(this.canvasEl, "blank");
      this.showEmptyState();
      this.announceGraphRebuilt();
      return;
    }
    this.hideEmptyState();
    this.announceGraphRebuilt();
    this.ensureCanvasSize();

    // Keep every score and edge in graph; only the canvas is scoped for large results.
    this.displayGraph = this.scopeDisplayGraph();
    this.refreshCanvasAriaLabel();
    if (this.displayGraph.nodes.length < this.graph.nodes.length) {
      this.statsEl?.appendText(` · Canvas: ${this.displayGraph.nodes.length} strongest neighbours, ${this.displayGraph.edges.length} connections near ${this.graph.nodes.find((node) => node.id === this.displayCenterId)?.name ?? "selected sequence"}. Open Nodes to choose another.`);
    }
    // Degree count for hover card, computed from the threshold-filtered edges.
    this.degreeById.clear();
    for (const node of this.graph.nodes) this.degreeById.set(node.id, 0);
    for (const edge of this.graph.edges) {
      this.degreeById.set(edge.fromId, (this.degreeById.get(edge.fromId) ?? 0) + 1);
      this.degreeById.set(edge.toId, (this.degreeById.get(edge.toId) ?? 0) + 1);
    }
    // Refresh the list panel now that degree counts are available.
    this.refreshListItems();

    const layout = new ForceLayout({
      springStrength: 0.07,
      springRestLength: 160,
      repulsion: 9000,
      centerStrength: 0.025,
      damping: 0.86,
      maxStep: 50,
      minSeparation: 28,
    });
    layout.addNodes(similarityGraphForceNodes(this.displayGraph));
    this.paintEdges = visibleSimilarityEdges(this.displayGraph.edges);
    if (this.paintEdges.length < this.displayGraph.edges.length) {
      this.statsEl?.appendText(` · Canvas shows ${this.paintEdges.length.toLocaleString()} strongest edges`);
    }
    layout.addEdges(this.paintEdges.map((edge) => ({ source: edge.fromId, target: edge.toId })));
    this.layout = layout;
    this.edgePositions = null;
    this.hitPositions = null;

    // Apply pending positions when the new graph matches the cached
    // node set. Mirrors the connections-center pattern; preserves curated
    // user layouts across sessions only when the cache key matches.
    const appliedSnapshot = this.maybeApplySavedPositions(layout);
    this.restoredFromSnapshot = appliedSnapshot;

    // Warmup synchronously so the user never sees the explode-then-settle.
    // When we restored saved positions we skip warmup entirely — the user's
    // curated layout is the desired first paint, not a re-disturbed re-settle.
    // Honour prefers-reduced-motion by also skipping the eased fade-in (the
    // first paint goes straight to opacity 1 in `paint()`).
    const reducedMotion = prefersReducedMotion();
    if (reducedMotion && !appliedSnapshot && layout.nodeCount > 300) {
      await warmForceLayoutForInitialFitInSlices(layout, {
        reducedMotion: true,
        isCurrent: () => this.layout === layout && this.canvasEl?.isConnected === true,
      });
      if (this.layout !== layout || !this.canvasEl?.isConnected) {
        this.releaseDetachedCanvas();
        return;
      }
    } else {
      warmForceLayoutForInitialFit(layout, {
        reducedMotion,
        restoredFromSnapshot: appliedSnapshot,
      });
    }
    this.fitCameraToBounds();
    this.autoFitUntilSettled = !appliedSnapshot;
    this.firstPaintAt = 0;
    this.animationStartedAt = 0;
    this.stableStreak = 0;
    this.lastFrameTime = performance.now();
    this.requestPaint();
  }

  private scopeDisplayGraph(): SimilarityGraph {
    if (this.graph.nodes.length <= 300) return this.graph;
    const degree = new Map<string, number>();
    for (const edge of this.graph.edges) {
      degree.set(edge.fromId, (degree.get(edge.fromId) ?? 0) + 1);
      degree.set(edge.toId, (degree.get(edge.toId) ?? 0) + 1);
    }
    const center = this.graph.nodes.find((node) => node.id === this.displayCenterId)
      ?? this.graph.nodes.reduce((best, node) => (degree.get(node.id) ?? 0) > (degree.get(best.id) ?? 0) ? node : best);
    this.displayCenterId = center.id;
    const ranked = this.graph.edges.filter((edge) => edge.fromId === center.id || edge.toId === center.id)
      .sort((a, b) => b.similarity - a.similarity);
    const ids = new Set<string>([center.id]);
    for (const edge of ranked) {
      if (ids.size >= LARGE_GRAPH_NODE_LIMIT) break;
      ids.add(edge.fromId === center.id ? edge.toId : edge.fromId);
    }
    const nodes = this.graph.nodes.filter((node) => ids.has(node.id));
    const candidates = this.graph.edges.filter((edge) => ids.has(edge.fromId) && ids.has(edge.toId));
    const centerEdges = candidates.filter((edge) => edge.fromId === center.id || edge.toId === center.id);
    const otherEdges = candidates.filter((edge) => edge.fromId !== center.id && edge.toId !== center.id)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, Math.max(0, LARGE_GRAPH_EDGE_LIMIT - centerEdges.length));
    const retained = new Set([...centerEdges, ...otherEdges]);
    const edges = this.graph.edges.filter((edge) => retained.has(edge));
    return { nodes, edges, warnings: this.graph.warnings };
  }

  /** When `pendingPositions` matches the live node set, apply those
   *  coordinates and pin status to the engine. Returns true on apply. */
  private maybeApplySavedPositions(layout: ForceLayout): boolean {
    const positions = this.pendingPositions;
    if (!positions) return false;
    const liveIds = new Set(layout.getNodes().map((n) => n.id));
    const entries: Array<{ id: string; x: number; y: number; fixed: boolean }> = [];
    for (const [id, pos] of Object.entries(positions)) {
      if (!liveIds.has(id)) continue;
      if (!pos || typeof pos !== "object") continue;
      const x = Number((pos as { x?: unknown }).x);
      const y = Number((pos as { y?: unknown }).y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      entries.push({ id, x, y, fixed: (pos as { fixed?: unknown }).fixed === true });
    }
    if (entries.length === 0) return false;
    layout.applySerializedLayout({ version: 1, nodes: entries });
    return true;
  }

  private refreshStats(): void {
    const el = this.statsEl;
    if (!el) return;
    const n = this.graph.nodes.length;
    const m = this.graph.edges.length;
    const possible = n > 1 ? (n * (n - 1)) / 2 : 0;
    const density = possible > 0 ? (m / possible) * 100 : 0;
    // Density is descriptive, not a health grade; keep it in the neutral palette.
    el.empty();
    el.createSpan({ text: `${n.toLocaleString()} sequence${n === 1 ? "" : "s"}` });
    el.appendText(" · ");
    el.createSpan({ text: `${m.toLocaleString()} edge${m === 1 ? "" : "s"}` });
    el.appendText(" · ");
    const densitySpan = el.createSpan({
      text: `density ${density.toFixed(1)}%`,
      cls: "molbio-similarity-graph-density",
    });
    densitySpan.title = "Share of all possible sequence pairs with a similarity edge.";
    if (this.noLinksEl) {
      this.noLinksEl.hidden = !(n > 0 && m === 0);
      const pct = Math.round(Number(this.thresholdSliderEl?.value ?? "0.5") * 100);
      const floor = Math.round(Number(this.thresholdSliderEl?.min ?? "0.1") * 100);
      this.noLinksEl.setText(
        n < 2
          ? "A graph needs at least two sequences. Select another to see links."
          : pct <= floor
            ? `No pair of sequences reaches ${pct}% identity, the lowest threshold.`
            : `No pair of sequences reaches ${pct}% identity. Lower the threshold and press Recompute to see links.`,
      );
    }
  }

  private refreshWarnings(): void {
    if (!this.warningsEl) return;
    this.warningsEl.empty();
    if (this.graph.warnings.length === 0) {
      this.warningsEl.hide();
      return;
    }
    this.warningsEl.show();
    for (const warning of this.graph.warnings) {
      this.warningsEl.createDiv({ cls: "molbio-similarity-graph-warning", text: warning });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Animation
  // ──────────────────────────────────────────────────────────────────────

  private requestPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (!this.layout) return;
    if (this.rafId !== null) return;
    this.lastFrameTime = performance.now();
    if (this.lastFrameTime - this.animationStartedAt >= ANIMATION_MAX_MS) this.animationStartedAt = 0;
    this.rafId = requestAnimationFrame((ts) => this.frame(ts));
  }

  private requestStaticPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (!this.layout || !this.canvasEl) return;
    if (this.rafId !== null || this.staticPaintRafId !== null) return;
    this.staticPaintRafId = requestAnimationFrame(() => {
      this.staticPaintRafId = null;
      if (this.releaseDetachedCanvas()) return;
      if (!this.layout || !this.canvasEl) return;
      this.paint(this.hitPositions ?? this.layout.snapshot());
    });
  }

  private releaseDetachedCanvas(): boolean {
    if (!this.canvasEl || this.canvasEl.isConnected) return false;
    this.onClose();
    return true;
  }

  private stopAnimation(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.staticPaintRafId !== null) {
      cancelAnimationFrame(this.staticPaintRafId);
      this.staticPaintRafId = null;
    }
  }

  private frame(timestamp: number): void {
    this.rafId = null;
    if (this.releaseDetachedCanvas()) return;
    const layout = this.layout;
    if (!layout || !this.canvasEl) return;
    const dt = Math.max(1 / 240, Math.min(0.1, (timestamp - this.lastFrameTime) / 1000));
    this.lastFrameTime = timestamp;
    const positions = layout.tickWithBudget(dt);
    if (this.autoFitUntilSettled) this.fitCameraToBounds();
    if (this.firstPaintAt === 0) this.firstPaintAt = timestamp;
    if (this.animationStartedAt === 0) this.animationStartedAt = timestamp;
    this.paint(positions);
    const ratio = layout.convergedRatio();
    if (ratio >= STABILITY_THRESHOLD) this.stableStreak += 1;
    else this.stableStreak = 0;
    const interactiveBusy = this.draggingNodeId !== null || this.isPanning;
    const fadeStillRunning = !prefersReducedMotion() && timestamp - this.firstPaintAt < FADE_IN_MS;
    const highlightActive =
      this.listHighlightNodeId !== null && this.listHighlightUntil > timestamp;
    const shouldKeepAnimating = this.displayGraph.nodes.length < 100 && timestamp - this.animationStartedAt < ANIMATION_MAX_MS && (
      interactiveBusy || highlightActive || this.stableStreak < STABLE_FRAMES_NEEDED || fadeStillRunning
    );
    if (shouldKeepAnimating) {
      this.rafId = requestAnimationFrame((ts) => this.frame(ts));
    } else {
      this.autoFitUntilSettled = false;
      this.firstPaintAt = performance.now() - FADE_IN_MS;
      this.paint(positions);
      setCanvasFade(this.canvasEl, "shown");
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Painting
  // ──────────────────────────────────────────────────────────────────────

  private paint(positions: readonly PositionSnapshot[]): void {
    const canvas = this.canvasEl;
    const layout = this.layout;
    if (!canvas || !layout) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    this.ensureCanvasSize();
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const colors = resolvePalette(this.contentEl);

    const positionMap = new Map<string, PositionSnapshot>();
    for (const p of positions) positionMap.set(p.id, p);

    // Cached edge bitmap follows the camera transform; hover and pan never trace edges.
    ctx.restore();
    this.paintEdgeLayer(ctx, positions, positionMap, colors, w, h, dpr);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.translate(w / 2 - this.cameraX, h / 2 - this.cameraY);
    ctx.scale(this.cameraScale, this.cameraScale);

    // Nodes.
    const liveNodes = layout.getNodes();
    if (this.hitPositions !== positions) {
      this.hitCells = buildSimilarityHitIndex(liveNodes);
      this.hitPositions = positions;
    }
    const left = (this.cameraX - w / 2) / this.cameraScale - 80;
    const right = (this.cameraX + w / 2) / this.cameraScale + 80;
    const top = (this.cameraY - h / 2) / this.cameraScale - 40;
    const bottom = (this.cameraY + h / 2) / this.cameraScale + 60;
    const visibleNodes: Array<{
      node: LiveNode;
      pos: PositionSnapshot;
      isHover: boolean;
      isDragging: boolean;
      radius: number;
    }> = [];
    for (const node of liveNodes) {
      const pos = positionMap.get(node.id);
      if (!pos || pos.x < left || pos.x > right || pos.y < top || pos.y > bottom) continue;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      const radius = isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS;
      this.drawNode(ctx, node, pos, isHover, isDragging, colors);
      visibleNodes.push({ node, pos, isHover, isDragging, radius });
    }

    // List-focus highlight ring on top of the node body.
    if (this.listHighlightNodeId) {
      const now = performance.now();
      const remaining = this.listHighlightUntil - now;
      if (remaining > 0) {
        const pos = positionMap.get(this.listHighlightNodeId);
        if (pos) {
          const styles = getComputedStyle(this.contentEl);
          const accent = styles.getPropertyValue("--interactive-accent").trim() || "#5b8def";
          const alpha = Math.min(1, remaining / LIST_HIGHLIGHT_MS);
          ctx.save();
          ctx.globalAlpha = 0.35 + 0.55 * alpha;
          ctx.lineWidth = 3 / Math.max(this.cameraScale, 0.5);
          ctx.strokeStyle = accent;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, NODE_RADIUS_HOVER + 6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    this.drawNodeLabels(ctx, visibleNodes, colors, w, h);

    ctx.restore();

    if (prefersReducedMotion()) {
      // Honour prefers-reduced-motion: skip the eased fade-in entirely and
      // show the canvas at full opacity from frame 1.
      setCanvasFade(canvas, "shown");
    } else {
      const elapsedSinceFirst = performance.now() - this.firstPaintAt;
      const fade = this.firstPaintAt === 0 ? 0 : Math.min(1, elapsedSinceFirst / FADE_IN_MS);
      canvas.style.opacity = String(0.001 + 0.999 * fade);
    }
  }

  private paintEdgeLayer(
    ctx: CanvasRenderingContext2D, positions: readonly PositionSnapshot[],
    positionMap: ReadonlyMap<string, PositionSnapshot>, colors: ResolvedPalette,
    w: number, h: number, dpr: number,
  ): void {
    let cache = this.edgeCanvas;
    if (!cache) cache = this.edgeCanvas = document.createElement("canvas");
    const cacheW = w * 2;
    const cacheH = h * 2;
    const resized = cache.width !== Math.round(cacheW * dpr) || cache.height !== Math.round(cacheH * dpr);
    if (resized) {
      cache.width = Math.max(1, Math.round(cacheW * dpr));
      cache.height = Math.max(1, Math.round(cacheH * dpr));
    }
    const cameraDrift = Math.hypot(this.cameraX - this.edgeCameraX, this.cameraY - this.edgeCameraY);
    const zoomRatio = this.cameraScale / this.edgeCameraScale;
    if (resized || this.edgePositions !== positions || cameraDrift > Math.min(w, h) / 3 || zoomRatio < 0.7 || zoomRatio > 1.4) {
      const layer = cache.getContext("2d");
      if (!layer) return;
      layer.setTransform(dpr, 0, 0, dpr, 0, 0);
      layer.clearRect(0, 0, cacheW, cacheH);
      layer.translate(cacheW / 2 - this.cameraX, cacheH / 2 - this.cameraY);
      layer.scale(this.cameraScale, this.cameraScale);
      layer.strokeStyle = colors.edge;
      // Dense results suppress per-edge percentages: thousands of labels obscure the nodes.
      const labelEdges = this.paintEdges.length <= 100;
      for (const edge of this.paintEdges) {
        const a = positionMap.get(edge.fromId);
        const b = positionMap.get(edge.toId);
        if (!a || !b) continue;
        layer.lineWidth = (0.6 + edge.similarity * 2.6) / Math.max(this.cameraScale, 0.5);
        layer.globalAlpha = 0.45 + edge.similarity * 0.45;
        layer.beginPath();
        layer.moveTo(a.x, a.y);
        layer.lineTo(b.x, b.y);
        layer.stroke();
        if (!labelEdges) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distance = Math.hypot(dx, dy);
        if (distance < 65 / this.cameraScale) continue;
        const x = (a.x + b.x) / 2 - dy / distance * 9 / this.cameraScale;
        const y = (a.y + b.y) / 2 + dx / distance * 9 / this.cameraScale;
        layer.globalAlpha = 1;
        layer.font = canvasFont(layer.canvas, 11 / this.cameraScale);
        layer.textAlign = "center";
        layer.textBaseline = "middle";
        const label = `${Math.round(edge.similarity * 100)}%`;
        const width = layer.measureText(label).width + 8 / this.cameraScale;
        const height = 15 / this.cameraScale;
        layer.fillStyle = colors.background;
        layer.fillRect(x - width / 2, y - height / 2, width, height);
        layer.fillStyle = colors.text;
        layer.fillText(label, x, y);
      }
      this.edgePositions = positions;
      this.edgeCacheWidth = cacheW;
      this.edgeCacheHeight = cacheH;
      this.edgeCameraX = this.cameraX;
      this.edgeCameraY = this.cameraY;
      this.edgeCameraScale = this.cameraScale;
    }
    const ratio = this.cameraScale / this.edgeCameraScale;
    const dx = w / 2 - this.cameraX - ratio * (this.edgeCacheWidth / 2 - this.edgeCameraX);
    const dy = h / 2 - this.cameraY - ratio * (this.edgeCacheHeight / 2 - this.edgeCameraY);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.drawImage(cache, dx, dy, this.edgeCacheWidth * ratio, this.edgeCacheHeight * ratio);
    ctx.restore();
  }

  private drawNode(
    ctx: CanvasRenderingContext2D,
    node: LiveNode,
    pos: PositionSnapshot,
    isHover: boolean,
    isDragging: boolean,
    colors: ResolvedPalette,
  ): void {
    const radius = isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS;
    ctx.save();
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = colors.node;
    ctx.fill();
    ctx.lineWidth = (isDragging ? 2.5 : 1.5) / Math.max(this.cameraScale, 0.5);
    ctx.strokeStyle = colors.stroke;
    ctx.stroke();
    if (pos.fixed) {
      ctx.fillStyle = colors.text;
      ctx.beginPath();
      ctx.arc(pos.x + radius * 0.65, pos.y - radius * 0.65, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    // Title labels are drawn in drawNodeLabels as a separate de-crowded pass.
  }

  private drawNodeLabels(
    ctx: CanvasRenderingContext2D,
    visibleNodes: ReadonlyArray<{
      node: LiveNode;
      pos: PositionSnapshot;
      isHover: boolean;
      isDragging: boolean;
      radius: number;
    }>,
    colors: ResolvedPalette,
    canvasWidth: number,
    canvasHeight: number,
  ): void {
    if (visibleNodes.length === 0) return;

    const now = performance.now();
    const dense = visibleNodes.length > LABEL_DENSE_NODE_THRESHOLD;
    const densityNodes: LabelDensityNode[] = [];
    const pinned = new Set<string>();

    for (const v of visibleNodes) {
      const sx = canvasWidth / 2 - this.cameraX + v.pos.x * this.cameraScale;
      const sy = canvasHeight / 2 - this.cameraY + v.pos.y * this.cameraScale;
      const degree = this.degreeById.get(v.node.id) ?? 0;
      const isListHighlight =
        this.listHighlightNodeId === v.node.id && this.listHighlightUntil > now;
      const isFixed = v.pos.fixed === true;
      const isPinned = v.isHover || v.isDragging || isListHighlight;
      if (isPinned) pinned.add(v.node.id);
      densityNodes.push({
        id: v.node.id,
        x: sx,
        y: sy,
        priority:
          (isPinned ? 1_000 : 0)
          + (isFixed ? 200 : 0)
          + degree * 22
          - (String(v.node.data.title ?? "").length > 22 ? 6 : 0),
      });
    }

    const culled = dense
      ? cullLabelsByDensity(densityNodes, {
          cellW: LABEL_DENSITY_CELL_PX,
          cellH: LABEL_DENSITY_CELL_PX,
          thresholdPerCell: LABEL_DENSITY_PER_CELL,
          pinned,
        }).culled
      : EMPTY_CULLED;

    const labelScale = 1 / this.cameraScale;
    const fontPx = 12;
    const candidates: OverlapCandidate[] = [];
    ctx.save();
    ctx.font = canvasFont(ctx.canvas, fontPx);
    for (const v of visibleNodes) {
      if (culled.has(v.node.id)) continue;
      const title = truncate(v.node.data.title, 28);
      if (!title) continue;
      const measured = ctx.measureText(title);
      const screenX = canvasWidth / 2 - this.cameraX + v.pos.x * this.cameraScale;
      const screenY =
        canvasHeight / 2 - this.cameraY
        + (v.pos.y + v.radius + 4 * labelScale) * this.cameraScale;
      const screenFont = fontPx * this.cameraScale * labelScale;
      const width = measured.width * this.cameraScale * labelScale;
      const height = Math.max(10, screenFont * 1.25);
      const rect: LabelRect = {
        left: screenX - width / 2 - LABEL_RECT_PAD_X,
        right: screenX + width / 2 + LABEL_RECT_PAD_X,
        top: screenY - LABEL_RECT_PAD_Y,
        bottom: screenY + height + LABEL_RECT_PAD_Y,
      };
      const degree = this.degreeById.get(v.node.id) ?? 0;
      const isListHighlight =
        this.listHighlightNodeId === v.node.id && this.listHighlightUntil > now;
      const isPinned = v.isHover || v.isDragging || isListHighlight;
      candidates.push({
        id: v.node.id,
        rect,
        score:
          (isPinned ? 1_000 : 0)
          + (v.pos.fixed ? 200 : 0)
          + degree * 22
          - (String(v.node.data.title ?? "").length > 22 ? 6 : 0),
        forceShow: isPinned,
      });
    }
    ctx.restore();

    const { visible } = resolveLabelOverlaps(candidates, {
      viewport: { left: 0, right: this.listPanelOpen ? canvasWidth - (this.listPanelEl?.offsetWidth ?? 0) : canvasWidth, top: 0, bottom: canvasHeight },
    });
    if (visible.size === 0) return;

    for (const v of visibleNodes) {
      if (!visible.has(v.node.id)) continue;
      const title = truncate(v.node.data.title, 28);
      if (!title) continue;
      ctx.save();
      ctx.translate(v.pos.x, v.pos.y + v.radius + 4 * labelScale);
      ctx.scale(labelScale, labelScale);
      ctx.fillStyle = colors.text;
      ctx.font = canvasFont(ctx.canvas, fontPx);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const labelWidth = ctx.measureText(title).width;
      ctx.fillStyle = colors.background;
      ctx.fillRect(-labelWidth / 2 - 3, -2, labelWidth + 6, fontPx + 4);
      ctx.fillStyle = colors.text;
      ctx.fillText(title, 0, 0);
      ctx.restore();
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Camera
  // ──────────────────────────────────────────────────────────────────────

  private ensureCanvasSize(): void {
    const canvas = this.canvasEl;
    const wrap = this.canvasWrapEl;
    if (!canvas || !wrap) return;
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }

  private fitCameraToBounds(): void {
    const layout = this.layout;
    if (!layout) return;
    const bounds = layout.bounds();
    const wrap = this.canvasWrapEl;
    const w = wrap?.clientWidth ?? 800;
    const h = wrap?.clientHeight ?? 480;
    const fit = computeReadableGraphFit(bounds, { width: w, height: h }, {
      minScale: 0.2,
      maxScale: 1.6,
      marginY: 0.09,
    });
    this.cameraScale = fit.cameraScale;
    this.cameraX = fit.cameraX;
    this.cameraY = fit.cameraY;
  }

  private screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const canvas = this.canvasEl;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const wx = (cx - (w / 2 - this.cameraX)) / this.cameraScale;
    const wy = (cy - (h / 2 - this.cameraY)) / this.cameraScale;
    return { x: wx, y: wy };
  }

  private hitTest(clientX: number, clientY: number): LiveNode | null {
    const layout = this.layout;
    if (!layout) return null;
    const world = this.screenToWorld(clientX, clientY);
    const radius = NODE_RADIUS + HOVER_HIT_PADDING;
    if (this.hitCells.size === 0) this.hitCells = buildSimilarityHitIndex(layout.getNodes());
    return hitSimilarityNode(this.hitCells, world.x, world.y, radius);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Interaction
  // ──────────────────────────────────────────────────────────────────────

  private attachInteractions(): void {
    const canvas = this.canvasEl;
    if (!canvas || !this.canvasWrapEl) return;
    // One controller for all canvas listeners.
    this.canvasAbort = new AbortController();
    const signal = this.canvasAbort.signal;
    canvas.addEventListener("wheel", (ev) => this.onWheel(ev), { passive: false, signal });
    canvas.addEventListener("pointerdown", (ev) => this.onPointerDown(ev), { signal });
    let pendingPointerMove: PointerEvent | null = null;
    let pointerMoveRaf = 0;
    canvas.addEventListener("pointermove", (ev) => {
      pendingPointerMove = ev;
      if (pointerMoveRaf) return;
      pointerMoveRaf = requestAnimationFrame(() => {
        pointerMoveRaf = 0;
        const latest = pendingPointerMove;
        pendingPointerMove = null;
        if (latest) this.onPointerMove(latest);
      });
    }, { signal });
    const flushPointerMove = () => {
      if (pointerMoveRaf) cancelAnimationFrame(pointerMoveRaf);
      pointerMoveRaf = 0;
      const latest = pendingPointerMove;
      pendingPointerMove = null;
      if (latest) this.onPointerMove(latest);
    };
    signal.addEventListener("abort", () => {
      if (pointerMoveRaf) cancelAnimationFrame(pointerMoveRaf);
      pointerMoveRaf = 0;
      pendingPointerMove = null;
    }, { once: true });
    canvas.addEventListener("pointerup", (ev) => {
      flushPointerMove();
      this.onPointerUp(ev);
    }, { signal });
    canvas.addEventListener("pointercancel", (ev) => {
      flushPointerMove();
      this.onPointerUp(ev);
    }, { signal });
    canvas.addEventListener("pointerleave", () => {
      flushPointerMove();
      this.clearHover();
    }, { signal });
    canvas.addEventListener("click", (ev) => this.onClick(ev), { signal });
    canvas.addEventListener("dblclick", (ev) => this.onDoubleClick(ev), { signal });
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.canvasWrapEl);
    }
    // Watch theme/dark-mode toggles on document.body so the canvas refreshes
    // its CSS-resolved palette even after the simulation has converged and
    // the rAF loop has paused.
    if (typeof MutationObserver !== "undefined") {
      this.themeObserver = new MutationObserver(() => {
        invalidateCanvasFont(canvas);
        this.edgePositions = null;
        this.requestStaticPaint();
      });
      this.themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }
  }

  private onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const canvas = this.canvasEl;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const worldBefore = this.screenToWorld(ev.clientX, ev.clientY);
    const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
    this.autoFitUntilSettled = false;
    this.cameraScale = Math.max(0.2, Math.min(4.0, this.cameraScale * factor));
    this.cameraX = w / 2 - mx + worldBefore.x * this.cameraScale;
    this.cameraY = h / 2 - my + worldBefore.y * this.cameraScale;
    this.requestStaticPaint();
  }

  private onPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    const canvas = this.canvasEl;
    const layout = this.layout;
    if (!canvas || !layout) return;
    canvas.setPointerCapture(ev.pointerId);
    this.dragStartClientX = ev.clientX;
    this.dragStartClientY = ev.clientY;
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (node) {
      this.draggingNodeId = node.id;
      const world = this.screenToWorld(ev.clientX, ev.clientY);
      this.dragOffsetX = world.x - node.x;
      this.dragOffsetY = world.y - node.y;
      this.dragStartClientX = ev.clientX;
      this.dragStartClientY = ev.clientY;
      this.dragPinned = false;
    } else {
      this.isPanning = true;
      this.panLastX = ev.clientX;
      this.panLastY = ev.clientY;
    }
    this.requestStaticPaint();
  }

  private onPointerMove(ev: PointerEvent): void {
    const layout = this.layout;
    if (!layout) return;
    if (this.draggingNodeId) {
      if (!this.dragPinned) {
        const distance = Math.hypot(
          ev.clientX - this.dragStartClientX,
          ev.clientY - this.dragStartClientY,
        );
        if (distance < SIMILARITY_DRAG_THRESHOLD_PX) return;
        this.dragPinned = true;
        this.autoFitUntilSettled = false;
        this.suppressNextClick = true;
      }
      const world = this.screenToWorld(ev.clientX, ev.clientY);
      layout.setNodePosition(
        this.draggingNodeId,
        world.x - this.dragOffsetX,
        world.y - this.dragOffsetY,
      );
      this.requestPaint();
      this.updateHoverCard(this.draggingNodeId, ev.clientX, ev.clientY);
      return;
    }
    if (this.isPanning) {
      const distance = Math.hypot(ev.clientX - this.dragStartClientX, ev.clientY - this.dragStartClientY);
      if (this.autoFitUntilSettled && distance < SIMILARITY_DRAG_THRESHOLD_PX) return;
      this.autoFitUntilSettled = false;
      const dx = ev.clientX - this.panLastX;
      const dy = ev.clientY - this.panLastY;
      this.panLastX = ev.clientX;
      this.panLastY = ev.clientY;
      this.cameraX -= dx;
      this.cameraY -= dy;
      if (distance >= SIMILARITY_DRAG_THRESHOLD_PX) {
        this.suppressNextClick = true;
      }
      this.requestStaticPaint();
      return;
    }
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (node) {
      const changed = this.hoverNodeId !== node.id;
      this.hoverNodeId = node.id;
      this.updateHoverCard(node.id, ev.clientX, ev.clientY);
      if (this.canvasEl) setCanvasPointer(this.canvasEl, true);
      if (changed) this.requestStaticPaint();
    } else {
      this.clearHover();
    }
  }

  private onPointerUp(ev: PointerEvent): void {
    const layout = this.layout;
    const wasDraggingNode = this.draggingNodeId !== null;
    const wasPinnedDrag = this.dragPinned;
    const wasPanning = this.isPanning;
    if (this.canvasEl) {
      try {
        this.canvasEl.releasePointerCapture(ev.pointerId);
      } catch {
        /* released already */
      }
    }
    if (this.draggingNodeId && layout && this.dragPinned) {
      const node = this.graph.nodes.find((n) => n.id === this.draggingNodeId);
      if (node) this.updateHoverCard(node.id, ev.clientX, ev.clientY);
    }
    this.draggingNodeId = null;
    this.dragPinned = false;
    this.isPanning = false;
    if (wasDraggingNode && wasPinnedDrag) this.requestPaint();
    else if (wasDraggingNode || wasPanning) this.requestStaticPaint();
  }

  private onClick(ev: MouseEvent): void {
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      return;
    }
    if (ev.detail >= 2) return;
    if (this.draggingNodeId !== null || this.isPanning) return;
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (!node) return;
    void this.openNoteForNode(node);
  }

  private onDoubleClick(ev: MouseEvent): void {
    ev.preventDefault();
    ev.stopPropagation();
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (!node || !this.layout) return;
    const live = this.layout.getNode(node.id);
    if (!live?.fixed) return;
    this.layout.unfix(node.id);
    this.requestPaint();
  }

  private async openNoteForNode(node: LiveNode): Promise<void> {
    // Unified open path (see graph-open-helpers). Similarity nodes carry only a
    // title, so use the title shape: the helper synthesizes `${title}.md` and
    // routes through openLinkText so missing notes surface Obsidian's own
    // create prompt.
    try {
      if (await openGraphNote(this.app, node.data.title, { asTitle: true })) {
        this.close();
      }
    } catch (err) {
      notify.error(`Open ${node.data.title}`, err);
    }
  }

  private clearHover(): void {
    const hadHover = this.hoverNodeId !== null;
    this.hoverNodeId = null;
    if (this.canvasEl) setCanvasPointer(this.canvasEl, false);
    if (this.hoverCardEl) setHoverCardVisible(this.hoverCardEl, false);
    if (hadHover) this.requestStaticPaint();
  }

  private updateHoverCard(nodeId: string, clientX: number, clientY: number): void {
    const card = this.hoverCardEl;
    const wrap = this.canvasWrapEl;
    if (!card || !wrap) return;
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    if (!node) {
      setHoverCardVisible(card, false);
      return;
    }
    const degree = this.degreeById.get(nodeId) ?? 0;
    if (card.dataset.nodeId !== nodeId) {
      card.empty();
      card.dataset.nodeId = nodeId;
      card.createEl("strong", {
        text: node.name,
        cls: "molbio-similarity-graph-hover-title",
      });
      card.createDiv({
        cls: "molbio-similarity-graph-hover-meta",
        text: `length ${node.length.toLocaleString()} | degree ${degree}`,
      });
    }
    const wrapRect = wrap.getBoundingClientRect();
    const padding = 14;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    card.style.transform = `translate(${x}px, ${y}px)`;
    setHoverCardVisible(card, true);
    const cardRect = card.getBoundingClientRect();
    if (cardRect.right > wrapRect.right - 4) {
      x = clientX - wrapRect.left - cardRect.width - padding;
    }
    if (cardRect.bottom > wrapRect.bottom - 4) {
      y = clientY - wrapRect.top - cardRect.height - padding;
    }
    card.style.transform = `translate(${x}px, ${y}px)`;
  }

  private onResize(): void {
    this.ensureCanvasSize();
    this.edgePositions = null;
    this.requestStaticPaint();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bootstrap entry
// ────────────────────────────────────────────────────────────────────────────

/** Exposed entry point; main.ts binds this to a command. */
export function openSimilarityGraphModal(
  app: App,
  opts?: SimilarityGraphModalOptions,
  plugin: SimilarityGraphModalPlugin | null = null,
): void {
  new SimilarityGraphModal(app, opts, plugin).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers (exported for the test harness)
// ────────────────────────────────────────────────────────────────────────────

/** Strip the ```molbio-msa fence from a markdown body and return the YAML. */
export function extractMsaCodeblockBody(markdown: string): string | null {
  if (!markdown) return null;
  const match = markdown.match(MSA_CODEBLOCK_RE);
  return match?.groups?.body ?? null;
}

/** Pull the `alignedFasta: |` literal out of a YAML body in best-effort fashion. */
export function extractAlignedFasta(yaml: string): string | null {
  if (!yaml) return null;
  const sourceLines = yaml.split(/\r?\n/);
  const fieldIndex = sourceLines.findIndex((line) => /^\s*alignedFasta\s*:\s*\|\s*$/.test(line));
  if (fieldIndex < 0) return null;
  const lines: string[] = [];
  for (let index = fieldIndex + 1; index < sourceLines.length; index++) {
    const line = sourceLines[index];
    if (line.trim() && !/^[ \t]/.test(line)) break;
    lines.push(line);
  }
  if (lines.length === 0) return null;
  // Strip the leading 2-space indent that typical YAML literal blocks carry.
  let indent = Infinity;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const m = line.match(/^(\s*)/);
    if (!m) continue;
    indent = Math.min(indent, m[1].length);
  }
  if (!Number.isFinite(indent) || indent === Infinity) indent = 0;
  return lines.map((line) => line.slice(indent)).join("\n").trim();
}

function clampThresholdValue(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  if (value < 0.1) return 0.1;
  if (value > 1) return 1;
  return Math.round(value * 100) / 100;
}

/** Cap pasted FASTA at the configured byte budget; preserves leading content
 *  rather than truncating mid-sequence. The user always sees their original
 *  text in the textarea — only the persisted snapshot is trimmed. */
function truncateFastaForStorage(text: string): string {
  if (!text) return "";
  if (text.length <= SIMILARITY_PASTED_FASTA_MAX_BYTES) return text;
  return text.slice(0, SIMILARITY_PASTED_FASTA_MAX_BYTES);
}

/** Cheap stable hash over the inputs that determine graph node identity +
 *  layout shape. The persistence layer compares this against the next-build
 *  cacheKey to decide whether saved positions can re-apply. */
function computeSimilarityCacheKey(input: {
  source: SourceMode;
  type: "dna" | "protein";
  kmer: number;
  threshold: number;
  nodeIds: readonly string[];
}): string {
  const sortedNodes = [...input.nodeIds].sort();
  const seed = `${input.source}|${input.type}|${input.kmer}|${input.threshold.toFixed(3)}|${sortedNodes.join(",")}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Plain-language description of the k-mer size — sensitivity vs speed
 * tradeoff. Anchored against DNA/protein defaults so the user knows whether
 * they're tuning above or below the recommended value.
 */
function kHintFor(k: number, type: "dna" | "protein"): string {
  if (!Number.isFinite(k)) return "";
  const defaultK =
    type === "protein" ? SIMILARITY_GRAPH_DEFAULT_K_PROTEIN : SIMILARITY_GRAPH_DEFAULT_K_DNA;
  if (k < defaultK) {
    return `k=${k} · sensitive`;
  }
  if (k > defaultK) {
    return `k=${k} · faster`;
  }
  return `k=${k} · ${type.toUpperCase()} default`;
}

/**
 * Plain-language description of the query identity threshold and what it means in
 * terms of edge count. Anchored against the typical 0.5/0.7/0.9 inflection
 * points so the user can quickly land on a sensible value.
 */
function thresholdHintFor(value: number): string {
  if (!Number.isFinite(value)) return "";
  const pct = (value * 100).toFixed(0);
  if (value <= 0.3) return `${pct}% query identity · permissive`;
  if (value <= 0.6) return `${pct}% query identity · balanced`;
  if (value <= 0.85) return `${pct}% query identity · strict`;
  return `${pct}% query identity · near-duplicates`;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(1, max - 1)) + "…";
}

interface ResolvedPalette {
  node: string;
  stroke: string;
  edge: string;
  text: string;
  background: string;
}

function resolvePalette(scope?: Element | null): ResolvedPalette {
  // Prefer CSS-resolved tokens so the modal tracks light/dark/mono themes
  // automatically; fall back to neutral tones when running outside Obsidian
  // (tests, headless harnesses). A MolBio theme sets the host colors on the
  // dialog, not on <body>, so the dialog is where they are read.
  const styles = typeof document !== "undefined" ? getComputedStyle(scope ?? document.body) : null;
  const get = (name: string, fallback: string): string => {
    if (!styles) return fallback;
    return styles.getPropertyValue(name).trim() || fallback;
  };
  return {
    node: get("--interactive-accent", "#5b8def"),
    stroke: get("--background-modifier-border", "#aaa"),
    edge: get("--text-muted", "#888"),
    text: get("--text-normal", "#222"),
    background: get("--background-primary-alt", "#fff"),
  };
}
