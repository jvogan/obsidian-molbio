/**
 * construct-deps-modal.ts — Force-directed Construct Dependency DAG viewer.
 *
 * Takes a `ConstructDepGraph` from the pure engine in
 * `src/construct-deps.ts` and renders it as an interactive force-directed
 * canvas, mirroring the calm-UI guarantees of the Notebook Knowledge Graph
 * modal (no layout jumps, warmup ticks, eased fade-in, debounced repaints
 * once the layout converges).
 *
 * UI contract:
 *   - Auto-target the active note; bootstrap converts the active file path
 *     into a graph build.
 *   - Render nodes with kind-aware colors; operation nodes draw as rounded
 *     rectangles to distinguish processes from concrete artifacts.
 *   - Toolbar controls:
 *       • depth slider (1–10) — recomputes the DAG on input change
 *       • "Show operations" toggle — hides operation nodes (and the edges
 *         they participate in) for a cleaner artifact-only view
 *       • "Recompute from current note" — re-targets the modal at the
 *         currently active file without closing it
 *   - Hover: tooltip with title, kind, and path.
 *   - Click: opens the note via `app.workspace.openLinkText(path, "", false)`
 *     and closes the modal.
 *   - Empty state: prompt to open a construct note first.
 */

import { reportViewFailure } from "./view-action";
import { App, setIcon, type EventRef } from "obsidian";
import { notify } from "../util/notify";
import {
  ForceLayout,
  type LiveNode,
  type PositionSnapshot,
} from "../notebook-graph-live";
import type {
  ConstructDepGraph,
  ConstructDepNode,
  ConstructDepNote,
} from "../construct-deps";
import {
  buildConstructDepGraph,
  constructDepEdgeKey,
  layoutConstructDependencyTree,
  reduceSimpleTreeEdges,
} from "../construct-deps";
import type { VaultPathIdentityLookup } from "../vault-path-resolver";
import { prefersReducedMotion, rafDebounce } from "./ui-utils";
import {
  FADE_IN_MS,
  STABLE_FRAMES_NEEDED,
  STABILITY_THRESHOLD,
} from "./force-layout-defaults";
import { MolBioModal } from "./molbio-modal";
import {
  openGraphNote,
  shouldShowConstructDepsLoneNodeHint,
  setOverlayVisible,
} from "./graph-open-helpers";
import { computeReadableGraphFit } from "./graph-camera-fit";
import { canvasFont, invalidateCanvasFont } from "./canvas-font";
import { setCanvasFade, setCanvasPointer, setHoverCardVisible } from "./graph-surface-state";

let constructDepsCanvasLabelSequence = 0;

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for layout persistence
// ────────────────────────────────────────────────────────────────────────────

/**
 * Persistent state for the construct dependency DAG viewer. Captures the
 * user's last viewed target along with the depth slider, "Show operations"
 * toggle, and any manually-pinned node positions. Restored on reopen so the
 * viewer feels stateful across sessions.
 *
 * Sparse: only nodes the user has dragged (`fixed === true`) are stored.
 * `graphCacheKey` is a fingerprint of (targetPath, depth, showOperations) —
 * positions are only applied when the snapshot matches the open call so a
 * different construct or depth doesn't paste stale coordinates onto a fresh
 * node set.
 */
export interface PersistedConstructDepsState {
  /** Vault-relative path of the construct that was being viewed. */
  targetPath: string;
  /** Last depth slider value (1–10). */
  depth: number;
  /** Whether the "Show operations" toggle was active. */
  showOperations: boolean;
  /** Fingerprint of (targetPath, depth, showOperations); positions only restore when this matches. */
  graphCacheKey?: string;
  /** Marks positions saved with the generation layout. Older force layouts are discarded. */
  generationLayout?: true;
  /** Sparse map of node id → curated position. Only manually-pinned nodes appear here. */
  positions: Record<string, { x: number; y: number; fixed: boolean }>;
  /** Schema version. Bump if the shape ever changes. */
  version: 1;
  /** Timestamp written when the snapshot was last persisted (epoch ms). */
  savedAt: number;
}

/**
 * Minimal plugin shape the modal needs in order to persist viewer state.
 * Defined locally to avoid pulling main.ts into this view module.
 */
export interface ConstructDepsModalPlugin {
  settings: {
    constructDepsViewerState?: PersistedConstructDepsState;
  };
  saveSettings: () => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const NODE_RADIUS = 18;
const NODE_RADIUS_HOVER = 22;
const OP_NODE_W = 60;
const OP_NODE_H = 30;
const OP_NODE_W_HOVER = 70;
const OP_NODE_H_HOVER = 36;
const HOVER_HIT_PADDING = 6;
const GRAPH_DRAG_THRESHOLD_PX = 4;
const MIN_DEPTH = 1;
const MAX_DEPTH = 10;
const DEFAULT_DEPTH = 6;

/** Duration (ms) of the accent ring around a node when focused from
 *  the tab-traversable list. Calm-UI: long enough to register; short enough
 *  not to feel like a strobe. */
const LIST_HIGHLIGHT_MS = 600;

// Map dependency kinds to vivid, theme-friendly hues. The palette below is
// hand-tuned to remain readable on both light and dark Obsidian themes; the
// modal additionally consults `--molbio-color-*` CSS vars when present so
// future theme tweaks flow through automatically.
// Fallback values used when the CSS var lookup at runtime returns empty.
// CSS-var path: the dialog's computed `--molbio-color-<kind>`
// wins when set. These fallbacks are deliberately grayscale so an unset var
// doesn't produce jarring chromatic flashes (mono mode, theme-load race).
const KIND_COLORS: Record<string, string> = {
  construct: "#4a4a4a",
  plasmid: "#5e5e5e",
  primer: "#6a6a6a",
  part: "#737373",
  operation: "#7c7c7c",
  "raw-sequence": "#858585",
  source: "#8c8c8c",
};

// ────────────────────────────────────────────────────────────────────────────
// Public input
// ────────────────────────────────────────────────────────────────────────────

export interface ConstructDepsModalInput {
  /** Vault-relative path of the active construct note. Empty → render empty state. */
  targetPath: string;
  /** Note facts gathered by the bootstrap. */
  notes: readonly ConstructDepNote[];
  /** Live IDs from the shared vault note index. */
  identityLookup?: VaultPathIdentityLookup;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single-instance guard. The Construct Dependency DAG modal is slow to build
 * (graph + force layout) so rapid double-invocation via command palette or UI
 * buttons can stack two modals. Hub-embed instances are excluded because they
 * never call `.open()` — the hub owns their lifecycle.
 */
let activeConstructDepsModal: ConstructDepsModal | null = null;

export class ConstructDepsModal extends MolBioModal {
  private input: ConstructDepsModalInput;
  private depth = DEFAULT_DEPTH;
  private hideOperations = false;
  private visibleEdgeKeys = new Set<string>();
  private modeHintEl: HTMLElement | null = null;
  private readonly plugin: ConstructDepsModalPlugin | null;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `onClose()` cannot touch the live
   * instance's state. */
  private suppressed = false;
  /**
   * True when the modal restored saved positions from settings and applied
   * them before the first paint. Used to skip the warmup ticks (which would
   * otherwise re-disturb the curated positions and break the calm-UI promise).
   * Recomputed on every rebuild — only the *initial* open with a matching
   * cache key sets this; subsequent in-session rebuilds always run warmup.
   */
  private restoredFromSnapshot = false;
  /** Captured during construction so the very first build sees user-curated values. */
  private pendingPositions: Record<string, { x: number; y: number; fixed: boolean }> | null = null;

  // Current build state. Definite-assignment (`!`) is required because the
  // single-instance guard may suppress the constructor body before these are
  // initialized; the open()/onClose() short-circuits ensure they're never read
  // on a suppressed instance.
  private graph!: ConstructDepGraph;
  private layout!: ForceLayout;

  // DOM references built during onOpen.
  private rootEl!: HTMLDivElement;
  private depthInputEl: HTMLInputElement | null = null;
  private depthLabelEl: HTMLSpanElement | null = null;
  private hideOpsBtnEl: HTMLButtonElement | null = null;
  private recomputeBtnEl: HTMLButtonElement | null = null;
  /** Workspace event subscriptions keeping the Recompute label synced to the active file. */
  private activeFileWatchRefs: EventRef[] = [];
  private statsEl: HTMLDivElement | null = null;
  private legendEl: HTMLDivElement | null = null;
  private canvasWrapEl: HTMLDivElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  private canvasLabelEl: HTMLSpanElement | null = null;
  // In-canvas hint shown when the DAG resolved to a single node
  // (the active construct has no parents/operations/primers to walk).
  private loneNodeHintEl: HTMLDivElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private warningsEl: HTMLDivElement | null = null;
  /**
   * Visually-hidden screen-reader live region. Force-directed canvases
   * are inherently visual; without this, a SR user can't tell the DAG loaded
   * or that depth/operation toggles changed the graph.
   */
  private srRegionEl: HTMLDivElement | null = null;
  private lastSrAnnouncement = "";

  // list-panel state. Mounted onto the canvas wrap; panel slides
  // in from the right with a 180ms ease-out (instant under reduced motion).
  private listToggleBtnEl: HTMLButtonElement | null = null;
  private listPanelEl: HTMLDivElement | null = null;
  private listSearchInputEl: HTMLInputElement | null = null;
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
   *  the warmup, so outer nodes that converge late do not leave the DAG as a
   *  small cluster. Cleared when the loop stops or the user moves the camera
   *  (wheel, pan, node drag, list jump). */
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

  // Animation loop state.
  private rafId: number | null = null;
  private staticPaintRafId: number | null = null;
  private lastFrameTime = 0;
  private stableStreak = 0;
  private firstPaintAt = 0;

  // Filter state — "operation" kind toggle hides those nodes from view.
  private filteredNodeIds = new Set<string>();

  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private themeColors: ResolvedThemeColors | null = null;

  // Route all 8 canvas listeners through an
  // AbortController so onClose() / destroyEmbed() tear them down in one shot.
  // Without this, closing the modal mid-interaction could leave the canvas's
  // references alive in the listener closures, defeating GC of the modal graph.
  private canvasAbort: AbortController | null = null;

  // Hub-embed mode (see SankeyModal for the pattern). When true
  // the modal mounts into a host container supplied by the Visualize hub
  // and skips the modal-frame chrome.
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  // When true, `onOpen()` renders only a centered
  // loading skeleton and skips the heavy `mountDepsTree` build until
  // `setData()` is called by the bootstrap. Lets the click → modal-frame
  // transition feel instant even on vaults where the dep-note scan runs
  // hundreds of ms (cachedRead per markdown file).
  private pendingData = false;

  constructor(
    app: App,
    input: ConstructDepsModalInput,
    plugin: ConstructDepsModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement; pendingData?: boolean } = {},
  ) {
    super(app, { title: "Construct dependencies" });
    this.input = input;
    this.plugin = plugin;
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
    this.pendingData = options.pendingData === true;
    // Single-instance guard (modal-mode only; hub embeds are owned by the
    // hub's tab lifecycle). If a Construct Deps modal is already open, mark
    // this construction as suppressed so open() / onClose() short-circuit.
    if (!this.hubEmbed && activeConstructDepsModal && !activeConstructDepsModal.suppressed) {
      this.suppressed = true;
      return;
    }
    // Restore depth + showOperations BEFORE we build the graph so the very
    // first build matches the saved cacheKey. Position application happens
    // post-build in maybeApplySavedPositions().
    this.restoreScalarsFromSettings();
    this.graph = this.buildGraph();
    this.layout = this.buildLayout(this.graph);
    this.maybeApplySavedPositions();
    this.recomputeFilteredNodes();
  }

  open(): void {
    if (this.suppressed) return;
    activeConstructDepsModal = this;
    super.open();
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      // Skip super.onOpen() — the workspace-inert + live region setup
      // belongs to standalone modal mode only; the hub host owns its own.
      return;
    }
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-construct-deps-modal");
    if (this.pendingData) {
      // Skeleton-first open. The bootstrap will
      // call `setData()` once the dep-note vault scan resolves; defer
      // the heavy mountDepsTree build until then so the first paint is
      // a centered spinner rather than an empty-state card.
      this.renderSkeletonInto(contentEl);
      return;
    }
    this.mountDepsTree(contentEl);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Skeleton / error / data
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Internal helper: render a centered spinner inside `host`. Used by
   * `onOpen()` (pendingData path) and `setSkeleton()` (retry path).
   */
  private renderSkeletonInto(host: HTMLElement): void {
    host.empty();
    host.addClass("molbio-construct-deps-modal");
    const wrap = host.createDiv({
      cls: "molbio-construct-deps-skeleton",
      attr: {
        role: "status",
        "aria-busy": "true",
        "aria-live": "polite",
        style:
          "display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; min-height: 240px; padding: 32px 16px;",
      },
    });
    wrap.createSpan({ cls: "molbio-loading-spinner" });
    wrap.createSpan({
      cls: "molbio-loading-text",
      text: "Loading data…",
    });
  }

  /**
   * Render a centered loading skeleton inside the modal body. Safe to
   * call after `open()`; no-ops gracefully for hub-embedded instances.
   * Sets `pendingData = true` so a follow-up `setData()` takes the full-
   * mount path rather than the in-place `retarget()` path.
   */
  public setSkeleton(): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    // Wipe DOM references that were built during the previous mount so
    // setData() / retarget() can detect "fresh mount needed" reliably.
    this.canvasWrapEl = null;
    this.canvasEl = null;
    this.canvasLabelEl = null;
    this.renderSkeletonInto(host);
  }

  /**
   * Render an error state inside the modal body with an optional retry
   * button. Used by the bootstrap when the initial dep-note vault scan
   * throws. Keeps `pendingData = true` so a successful retry remounts.
   */
  public setError(err: unknown, retry?: () => void): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    this.canvasWrapEl = null;
    this.canvasEl = null;
    this.canvasLabelEl = null;
    host.empty();
    host.addClass("molbio-construct-deps-modal");
    const message = err instanceof Error ? err.message : String(err ?? "unknown error");
    const wrap = host.createDiv({
      cls: "molbio-construct-deps-error",
      attr: {
        role: "alert",
        style:
          "display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; min-height: 200px; padding: 32px 16px;",
      },
    });
    const iconHost = wrap.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(iconHost, "alert-triangle");
    wrap.createEl("p", {
      text: `Failed to load: ${message}`,
      cls: "molbio-error",
      attr: { style: "color: var(--text-error, #c53f3f); margin: 0; text-align: center;" },
    });
    if (retry) {
      const retryBtn = wrap.createEl("button", {
        text: "Retry",
        cls: "mod-cta",
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", () => {
        retry();
      });
    }
  }

  /**
   * Hand the resolved input set to the modal. When the modal was opened
   * in skeleton mode (`pendingData = true`), this performs the deferred
   * mountDepsTree build with the resolved data. Otherwise it delegates to
   * `retarget()` for an in-place rebuild. Safe to call multiple times.
   */
  public setData(input: ConstructDepsModalInput): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    if (this.pendingData) {
      this.input = input;
      // Rebuild graph + layout from the resolved input so the first
      // mountDepsTree paint reflects the real DAG. Mirrors the work the
      // constructor would have done with non-empty input.
      this.graph = this.buildGraph();
      this.layout = this.buildLayout(this.graph);
      this.maybeApplySavedPositions();
      this.recomputeFilteredNodes();
      this.pendingData = false;
      host.empty();
      host.addClass("molbio-construct-deps-modal");
      this.mountDepsTree(host);
      return;
    }
    this.retarget(input);
  }

  /** Replace committed vault data while keeping the reader's camera and controls. */
  public refreshData(input: ConstructDepsModalInput): void {
    const active = this.rootEl?.ownerDocument.activeElement as HTMLElement | null;
    const focusedNode = active && this.listItemsEl?.contains(active)
      ? active.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId : undefined;
    const positions = this.layout.snapshot();
    this.input = input;
    this.graph = this.buildGraph();
    this.layout = this.buildLayout(this.graph);
    this.restoredFromSnapshot = false;
    this.recomputeFilteredNodes();
    this.layout.applySerializedLayout({ version: 1, nodes: positions });
    this.restoredFromSnapshot = positions.length > 0;
    this.autoFitUntilSettled = false;
    this.refreshStats();
    this.refreshCanvasAriaLabel();
    this.refreshRecomputeLabel();
    this.refreshListAfterFilterChange();
    if (focusedNode) {
      const replacement = Array.from(this.listItemsEl?.querySelectorAll<HTMLElement>("[data-node-id]") ?? [])
        .find((node) => node.dataset.nodeId === focusedNode);
      (replacement ?? this.listSearchInputEl)?.focus({ preventScroll: true });
    }
    this.updateLoneNodeHint();
    this.renderWarnings();
    this.requestPaint();
  }

  /** Mount the DAG UI into a hub-supplied container. */
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-construct-deps-modal");
    host.addClass("molbio-visualize-hub-tab-lineage");
    this.mountDepsTree(host);
    this.hubMounted = true;
  }

  /**
   * Build an Excalidraw-ready snapshot of the current lineage DAG so the
   * Visualize hub can dispatch the active tab's emitter to a shared writer.
   * Returns null when there is no target or no nodes to export. Honors
   * `hideOperations` so the exported scene matches what is shown on screen.
   */
  getHubExcalidrawScene(): {
    title: string;
    nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
    edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    sourceNotePath?: string;
    sourceNotePaths?: readonly string[];
  } | null {
    if (!this.graph || this.graph.nodes.length === 0) return null;
    const livePosById = new Map<string, { x: number; y: number }>();
    for (const n of this.layout.getNodes()) {
      livePosById.set(n.id, { x: n.x, y: n.y });
    }
    const allowedIds = new Set<string>();
    for (const n of this.graph.nodes) {
      if (this.hideOperations && n.kind === "operation") continue;
      allowedIds.add(n.id);
    }
    const nodes = this.graph.nodes
      .filter((n) => allowedIds.has(n.id))
      .map((n) => {
        const pos = livePosById.get(n.id);
        return {
          id: n.id,
          label: n.title || n.path || n.id,
          kind: typeof n.kind === "string" ? n.kind : undefined,
          x: pos?.x,
          y: pos?.y,
        };
      });
    const edges = this.graph.edges
      .filter((e) => allowedIds.has(e.fromId) && allowedIds.has(e.toId)
        && this.visibleEdgeKeys.has(constructDepEdgeKey(e)))
      .map((e) => ({
        source: e.fromId,
        target: e.toId,
        label: typeof e.relation === "string" ? e.relation : undefined,
      }));
    const targetNode = this.graph.nodes.find((n) => n.path === this.graph.targetPath);
    const title = targetNode
      ? `Construct dependencies - ${targetNode.title}`
      : "Construct dependencies";
    return {
      title,
      nodes,
      edges,
      sourceNotePath: this.graph.targetPath || undefined,
      sourceNotePaths: this.graph.nodes.filter(n => allowedIds.has(n.id) && !n.missing).map(n => n.path).filter(Boolean),
    };
  }

  /** Mirrors `onClose` teardown for hub-driven tab swaps. Idempotent. */
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    // Abort canvas listeners first so subsequent teardown cannot race with an
    // in-flight pointer event.
    this.canvasAbort?.abort();
    this.canvasAbort = null;
    void this.persistToSettings();
    this.stopAnimation();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.clearActiveFileWatch();
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
      this.listHighlightTimerId = null;
    }
    this.canvasLabelEl = null;
    this.srRegionEl = null;
    this.modeHintEl = null;
    this.visibleEdgeKeys.clear();
    this.lastSrAnnouncement = "";
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-construct-deps-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-lineage");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  private mountDepsTree(container: HTMLElement): void {
    this.rootEl = container.createDiv({ cls: "molbio-construct-deps-root" });

    // Mount the visually-hidden SR live region as the root's first child so
    // assistive tech hears DAG-state announcements before any visual chrome.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-offscreen-live-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    if (!this.input.targetPath) {
      this.renderEmptyState();
      return;
    }

    this.renderToolbar();
    this.renderCanvas();
    this.renderLegend();
    this.renderWarnings();
    this.attachInteractions();
    void this.startWarmupAndAnimation();
    this.announceGraphLoaded();
    // Track active note changes via workspace events so the Recompute button stays current without polling.
    this.clearActiveFileWatch();
    if (typeof this.app.workspace.on === "function") {
      this.activeFileWatchRefs.push(
        this.app.workspace.on("active-leaf-change", () => {
          this.refreshRecomputeLabel();
        }),
        this.app.workspace.on("file-open", () => {
          this.refreshRecomputeLabel();
        }),
      );
    }

    // Focus the depth slider so arrow keys immediately tune the walk depth.
    // Defer past Obsidian's modal layout pass so focus doesn't fight a reflow.
    const slider = this.depthInputEl;
    if (slider) {
      queueMicrotask(() => slider.focus({ preventScroll: true }));
    }

    // Mod+Enter triggers Recompute from anywhere — keyboard
    // users adjusting the depth slider can rebuild without grabbing the mouse.
    this.scope.register(["Mod"], "Enter", () => {
      this.recomputeBtnEl?.click();
    });

    // Mod+L toggles the tab-traversable node list panel.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });
  }

  onClose(): void {
    if (this.suppressed) return;
    if (this.hubEmbed) {
      // Hub-driven lifecycle. Teardown is via `destroyEmbed`.
      // Skip super.onClose() — workspace-inert + live region were never
      // applied in hub-embed mode (we short-circuited onOpen).
      return;
    }
    // Abort canvas listeners first so subsequent teardown cannot race with an
    // in-flight pointer event.
    this.canvasAbort?.abort();
    this.canvasAbort = null;
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeConstructDepsModal === this) {
      activeConstructDepsModal = null;
    }
    // Persist before tearing down the simulation so the engine still has live
    // positions to read.
    void this.persistToSettings();
    this.stopAnimation();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.clearActiveFileWatch();
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
      this.listHighlightTimerId = null;
    }
    this.canvasLabelEl = null;
    this.srRegionEl = null;
    this.modeHintEl = null;
    this.visibleEdgeKeys.clear();
    this.lastSrAnnouncement = "";
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Build / rebuild
  // ──────────────────────────────────────────────────────────────────────

  private clearActiveFileWatch(): void {
    for (const ref of this.activeFileWatchRefs.splice(0)) {
      this.app.workspace.offref?.(ref);
    }
  }

  private buildGraph(): ConstructDepGraph {
    return buildConstructDepGraph({
      targetPath: this.input.targetPath,
      notes: this.input.notes,
      maxDepth: this.depth,
      identityLookup: this.input.identityLookup,
    });
  }

  private buildLayout(graph: ConstructDepGraph): ForceLayout {
    const layout = new ForceLayout({ seed: hashSeed(graph.targetPath) });
    // Adapt our nodes/edges to the canonical ForceLayout shape. ForceLayout's
    // node `data` field expects something with `id`, `path`, `title`, `role`,
    // `state`. We synthesize a compatible record using the dependency kind as
    // the role so the layout/legend code stays simple.
    layout.addNodes(graph.nodes.map((node) => ({
      id: node.id,
      path: node.path,
      title: node.missing ? `Missing: ${node.title}` : node.title,
      role: node.kind,
      state: "active",
      tags: [],
      referencedOnly: false,
    })));
    layout.addEdges(graph.edges.map((edge) => ({
      source: edge.fromId,
      target: edge.toId,
      kind: edge.relation,
      label: edge.relation,
    })));
    return layout;
  }

  /**
   * Rebuild the graph + layout in place. Called when the depth slider moves
   * or when the user re-targets the modal. A rebuild always creates a fresh
   * `ForceLayout` with new node ids, so any prior "restored from snapshot"
   * status no longer applies — the new node set must warm up like a normal
   * build.
   */
  private async rebuild(): Promise<void> {
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    this.graph = this.buildGraph();
    this.layout = this.buildLayout(this.graph);
    this.recomputeFilteredNodes();
    this.firstPaintAt = 0;
    this.stableStreak = 0;
    const reduced = prefersReducedMotion();
    // Generation positions are fixed during recomputeFilteredNodes.
    this.fitCameraToBounds();
    this.autoFitUntilSettled = false;
    this.refreshStats();
    this.refreshCanvasAriaLabel();
    this.refreshRecomputeLabel();
    this.refreshListAfterFilterChange();
    // a depth change / re-target may collapse the DAG to a lone
    // node (or restore dependencies) — keep the hint in sync.
    this.updateLoneNodeHint();
    this.renderWarnings();
    if (reduced) {
      this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
      this.stableStreak = STABLE_FRAMES_NEEDED;
      if (this.canvasEl) setCanvasFade(this.canvasEl, "shown");
    }
    this.requestPaint();
    this.announceGraphLoaded();
  }

  /**
   * Replace the input set (typically when "Recompute from current note" is
   * clicked) and rebuild.
   *
   * If the modal was previously rendered as empty-state
   * (`renderEmptyState()` wiped `rootEl`) and the user re-targets at a real
   * note, `rebuild()` alone is insufficient — the toolbar, canvas, list panel
   * etc. were never re-mounted, so the canvas would stay blank. Detect this
   * state (no `canvasEl`) and perform a full mount instead of an in-place
   * rebuild.
   */
  retarget(input: ConstructDepsModalInput): void {
    this.input = input;
    if (!input.targetPath) {
      this.renderEmptyState();
      return;
    }
    // empty-state → valid target requires a full remount because
    // renderEmptyState() destroyed the toolbar/canvas DOM. Without this, the
    // user clicks "Use the active note" and gets a stuck empty view.
    if (!this.canvasEl) {
      const host = this.hubMounted && this.hubHost ? this.hubHost : this.contentEl;
      if (host) {
        // Rebuild the graph + layout from the resolved input so the first
        // paint reflects the real DAG (matches setData()'s skeleton-resolve
        // path).
        this.graph = this.buildGraph();
        this.layout = this.buildLayout(this.graph);
        this.maybeApplySavedPositions();
        this.recomputeFilteredNodes();
        host.empty();
        host.addClass("molbio-construct-deps-modal");
        this.mountDepsTree(host);
        return;
      }
    }
    this.rebuild().catch(error => reportViewFailure("Refresh dependencies", error));
  }

  /**
   * Toggle `aria-busy` on the canvas wrap so AT users
   * hear the canvas region announce busy → idle while an async retarget
   * walks the vault. Caller is the bootstrap's `retarget` closure; safe to
   * call when the canvas hasn't been rendered (empty-state path) — the
   * call no-ops cleanly.
   */
  setBusy(busy: boolean): void {
    if (this.canvasWrapEl) {
      this.canvasWrapEl.setAttribute("aria-busy", busy ? "true" : "false");
    }
  }

  private recomputeFilteredNodes(): void {
    this.filteredNodeIds = new Set(
      this.graph.nodes
        .filter((node) => !this.hideOperations || node.kind !== "operation")
        .map((node) => node.id),
    );
    const visibleEdges = this.graph.edges.filter((edge) =>
      this.filteredNodeIds.has(edge.fromId) && this.filteredNodeIds.has(edge.toId));
    const renderedEdges = this.hideOperations ? reduceSimpleTreeEdges(visibleEdges) : visibleEdges;
    this.visibleEdgeKeys = new Set(renderedEdges.map(constructDepEdgeKey));
    if (!this.restoredFromSnapshot) {
      const tree = layoutConstructDependencyTree(
        this.graph.nodes.filter((node) => this.filteredNodeIds.has(node.id)),
        renderedEdges,
      );
      this.layout.applySerializedLayout({ version: 1, nodes: tree.positions.map((position) => ({ ...position, fixed: true })) });
    }
    this.refreshModeHint();
  }

  private refreshModeHint(): void {
    if (!this.modeHintEl) return;
    if (!this.hideOperations) {
      this.modeHintEl.setText("All nodes and links shown.");
      return;
    }
    const allowedIds = new Set(this.graph.nodes
      .filter((node) => node.kind !== "operation")
      .map((node) => node.id));
    const allowedEdges = this.graph.edges.filter((edge) =>
      allowedIds.has(edge.fromId) && allowedIds.has(edge.toId));
    const transitiveCount = allowedEdges.length - reduceSimpleTreeEdges(allowedEdges).length;
    if (transitiveCount > 0) {
      this.modeHintEl.setText(`Hides ${transitiveCount} transitive parent link${transitiveCount === 1 ? "" : "s"}.`);
      return;
    }
    const hiddenOperationCount = this.graph.nodes.filter((node) => node.kind === "operation").length;
    this.modeHintEl.setText(hiddenOperationCount > 0
      ? "Operation nodes hidden."
      : "No redundant links to hide.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM construction
  // ──────────────────────────────────────────────────────────────────────

  private renderEmptyState(): void {
    this.rootEl.empty();
    // The canvas went with the DOM: a later retarget() must remount, not repaint detached nodes.
    this.canvasWrapEl = null;
    this.canvasEl = null;
    this.canvasLabelEl = null;
    const wrap = this.rootEl.createDiv({ cls: "molbio-modal-empty-state molbio-construct-deps-empty" });
    const icon = wrap.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(icon, "git-branch");
    wrap.createEl("p", {
      text: "Open a construct note.",
      cls: "molbio-modal-empty-state-title",
    });
    wrap.createEl("p", {
      text: "Open a plasmid or construct note, then run again.",
      cls: "molbio-modal-empty-state-desc",
    });
    // Direct affordance — when the workspace already has another file open the
    // user can re-target without closing/reopening. Falls back to a hint line
    // when no retarget handler has been wired (e.g. tests).
    if (this.retargetHandler) {
      const tryAgainBtn = wrap.createEl("button", {
        text: "Use the active note",
        cls: "mod-cta molbio-construct-deps-empty-cta",
        attr: { type: "button" },
      });
      tryAgainBtn.addEventListener("click", () => {
        if (this.retargetHandler) this.retargetHandler();
      });
    }
  }

  private renderToolbar(): void {
    const toolbar = this.rootEl.createDiv({ cls: "molbio-construct-deps-toolbar" });

    const left = toolbar.createDiv({ cls: "molbio-construct-deps-toolbar-left" });
    const stats = left.createDiv({ cls: "molbio-construct-deps-stats" });
    this.statsEl = stats;
    this.refreshStats();

    const right = toolbar.createDiv({ cls: "molbio-construct-deps-toolbar-right" });

    // Depth slider — htmlFor associates the visible label with the slider so
    // AT users hear the label text and click-on-label-to-focus works.
    const depthSliderId = "molbio-construct-deps-depth-slider";
    const depthGroup = right.createDiv({ cls: "molbio-construct-deps-depth" });
    const depthLabel = depthGroup.createEl("label", {
      text: "Depth",
      cls: "molbio-construct-deps-depth-label",
      attr: { for: depthSliderId },
    });
    const slider = depthGroup.createEl("input", {
      type: "range",
      cls: "molbio-construct-deps-depth-slider",
      attr: {
        id: depthSliderId,
        min: String(MIN_DEPTH),
        max: String(MAX_DEPTH),
        step: "1",
        value: String(this.depth),
        "aria-label": "Maximum dependency walk depth",
        "aria-description": depthHelpText(this.depth),
        "data-full-text": depthHelpText(this.depth),
        // SR users hear "depth 3" instead of the raw number.
        "aria-valuetext": `depth ${this.depth}`,
      },
    });
    const value = depthGroup.createSpan({
      text: String(this.depth),
      cls: "molbio-construct-deps-depth-value",
    });
    depthLabel.appendChild(value);
    // Inline depth helper — explains what "1" vs "10" actually traverse
    // without needing the user to hover the slider.
    const depthHint = depthGroup.createDiv({
      cls: "molbio-construct-deps-depth-hint",
      attr: { "aria-live": "polite" },
    });
    depthHint.setText(depthHintFor(this.depth));
    this.depthInputEl = slider;
    this.depthLabelEl = value;

    slider.addEventListener("input", () => {
      const next = Number(slider.value);
      if (!Number.isFinite(next)) return;
      const clamped = Math.max(MIN_DEPTH, Math.min(MAX_DEPTH, Math.round(next)));
      if (clamped === this.depth) return;
      this.depth = clamped;
      value.setText(String(clamped));
      depthHint.setText(depthHintFor(clamped));
      slider.setAttribute("aria-description", depthHelpText(clamped));
      slider.setAttribute("data-full-text", depthHelpText(clamped));
      // keep aria-valuetext in sync with the visible readout.
      slider.setAttribute("aria-valuetext", `depth ${clamped}`);
      this.rebuild().catch(error => reportViewFailure("Refresh dependencies", error));
      // Persist on change so a crash/force-quit doesn't lose the last value.
      void this.persistToSettings();
    });

    // Mode toggle (Simple tree / Full DAG), a declarative segmented
    // control in place of a single "Show operations" button. Simple tree mode
    // hides operation nodes and removes transitive
    // parent links; Full DAG mode shows every node and link.
    // Underlying `hideOperations` flag is unchanged so persisted settings
    // and graphCacheKey computations continue to round-trip.
    const modeWrap = right.createDiv({
      cls: "molbio-construct-deps-mode",
      attr: { role: "tablist", "aria-label": "Lineage view mode" },
    });
    const simpleBtn = modeWrap.createEl("button", {
      text: "Simple tree",
      cls: "molbio-construct-deps-mode-btn",
      attr: {
        type: "button",
        role: "tab",
        "aria-description": "Hide operation nodes and transitive parent links.",
        "data-full-text": "Hide operation nodes and transitive parent links.",
      },
    });
    const fullBtn = modeWrap.createEl("button", {
      text: "Full DAG",
      cls: "molbio-construct-deps-mode-btn",
      attr: {
        type: "button",
        role: "tab",
        "aria-description": "Show all nodes and links, including operation nodes.",
        "data-full-text": "Show all nodes and links, including operation nodes.",
      },
    });
    this.modeHintEl = right.createSpan({
      cls: "molbio-construct-deps-mode-hint",
      attr: { role: "status", "aria-live": "polite" },
    });
    const syncModeButtons = () => {
      const simple = this.hideOperations;
      simpleBtn.toggleClass("is-active", simple);
      fullBtn.toggleClass("is-active", !simple);
      // role="tab" uses aria-selected only; mixing in aria-pressed causes screen
      // readers to announce state inconsistently.
      simpleBtn.setAttribute("aria-selected", simple ? "true" : "false");
      fullBtn.setAttribute("aria-selected", simple ? "false" : "true");
      if (this.canvasWrapEl) {
        this.canvasWrapEl.toggleClass("is-simple-tree", simple);
      }
      this.refreshModeHint();
    };
    syncModeButtons();
    const setMode = (simple: boolean) => {
      if (this.hideOperations === simple) return;
      this.hideOperations = simple;
      this.layout = this.buildLayout(this.graph);
      this.restoredFromSnapshot = false;
      syncModeButtons();
      this.recomputeFilteredNodes();
      this.fitCameraToBounds();
      this.refreshStats();
      this.refreshCanvasAriaLabel();
      this.announceFilterChanged();
      this.refreshListAfterFilterChange();
      this.requestPaint();
      void this.persistToSettings();
    };
    simpleBtn.addEventListener("click", () => setMode(true));
    fullBtn.addEventListener("click", () => setMode(false));
    // Keep `hideOpsBtnEl` pointing at the active segment button so
    // accessibility queries and state updates resolve consistently.
    this.hideOpsBtnEl = simpleBtn;

    // Recompute button. We make it context-aware: when the active note no
    // longer matches the modal's target, the label switches to surface the
    // pending re-target ("View deps for <name>") so the action is
    // self-explanatory. The plain "Recompute…" label only appears when there's
    // nothing to switch to.
    // A host that cannot re-target gets no button rather than a dead one.
    if (this.retargetHandler) {
      const recomputeBtn = right.createEl("button", {
        text: "Recompute",
        cls: "molbio-construct-deps-recompute",
        attr: {
          type: "button",
          "aria-description": "Re-target this view at the active note",
          "data-full-text": "Re-target this view at the active note",
        },
      });
      this.recomputeBtnEl = recomputeBtn;
      recomputeBtn.addEventListener("click", () => this.retargetHandler?.());
      this.refreshRecomputeLabel();
    }

    // List-nodes toggle. Tab-traversable jump-table for keyboard /
    // SR users. Sits next to Recompute so the meta-actions cluster reads
    // visually as "navigate this graph" controls.
    const listToggle = right.createEl("button", {
      cls: "molbio-construct-deps-recompute molbio-graph-list-toggle",
      attr: {
        type: "button",
        "aria-label": "Toggle node list",
        "aria-description": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "data-full-text": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "aria-expanded": "false",
        "aria-controls": "molbio-construct-deps-list-panel",
      },
    });
    const listIcon = listToggle.createSpan({ cls: "molbio-graph-list-toggle-icon" });
    setIcon(listIcon, "list");
    listToggle.createSpan({
      text: `Nodes (${this.graph.nodes.length})`,
      cls: "molbio-graph-list-toggle-label",
    });
    listToggle.addEventListener("click", () => this.toggleListPanel());
    this.listToggleBtnEl = listToggle;

    // Reset button — drops saved positions/depth/showOps and re-runs the
    // simulation from a clean state. Visually de-emphasised next to Recompute:
    // muted text + transparent background hints "destructive-light" so users
    // don't reach for it accidentally while still keeping it discoverable.
    const resetBtn = right.createEl("button", {
      text: "Reset",
      cls: "molbio-construct-deps-recompute molbio-construct-deps-reset clickable-icon",
      attr: {
        type: "button",
        "aria-label": "Reset construct dependency viewer state",
        "aria-description":
          "Discard saved viewer state (depth, toggle, pinned positions) and restart from defaults",
        "data-full-text":
          "Discard saved viewer state (depth, toggle, pinned positions) and restart from defaults",
      },
    });
    // Visual state-machine driven by CSS — base "destructive-light"
    // muted look is on `.molbio-construct-deps-reset`, brighter
    // hover/focus-visible state is handled by pseudo-class rules in styles.css,
    // and the armed/confirm state is keyed off `[data-armed="true"]`.
    // Two-click "tap-again to confirm" pattern. Reset
    // discards pinned node positions + saved depth/mode — irreversible. The
    // first click swaps the button label to "Confirm reset" with a 3s arming
    // window. A second click within that window actually resets. Clicking
    // anywhere else (or letting the timer lapse) returns the button to its
    // default state. Skipped entirely when there's nothing to lose.
    let armTimerId: number | null = null;
    const disarm = (): void => {
      if (armTimerId !== null) {
        window.clearTimeout(armTimerId);
        armTimerId = null;
      }
      resetBtn.setText("Reset");
      resetBtn.removeAttribute("data-armed");
      resetBtn.setAttribute(
        "aria-description",
        "Discard saved viewer state (depth, toggle, pinned positions) and restart from defaults",
      );
      resetBtn.setAttribute(
        "data-full-text",
        "Discard saved viewer state (depth, toggle, pinned positions) and restart from defaults",
      );
      resetBtn.setAttribute("aria-label", "Reset construct dependency viewer state");
    };
    const hasState = (): boolean => {
      if (this.depth !== DEFAULT_DEPTH) return true;
      if (this.hideOperations) return true;
      for (const n of this.layout.getNodes()) if (n.fixed) return true;
      return Boolean(this.plugin?.settings?.constructDepsViewerState);
    };
    resetBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      // Nothing to lose → reset immediately so users at the default state
      // don't see a phantom confirm step.
      if (!hasState()) {
        this.resetState();
        return;
      }
      if (resetBtn.getAttribute("data-armed") === "true") {
        disarm();
        this.resetState();
        return;
      }
      resetBtn.setText("Confirm reset");
      resetBtn.setAttribute("data-armed", "true");
      resetBtn.setAttribute(
        "aria-description",
        "Tap again to discard pinned positions + saved state. Disarms in 3s.",
      );
      resetBtn.setAttribute(
        "data-full-text",
        "Tap again to discard pinned positions + saved state. Disarms in 3s.",
      );
      resetBtn.setAttribute(
        "aria-label",
        "Confirm reset (discards pinned positions and saved viewer state)",
      );
      if (armTimerId !== null) window.clearTimeout(armTimerId);
      armTimerId = window.setTimeout(disarm, 3000);
    });
    // Clicking anywhere else within the modal disarms the button so a user
    // who has second thoughts doesn't accidentally double-click later.
    resetBtn.addEventListener("blur", disarm);
  }

  private retargetHandler: (() => void) | null = null;

  /**
   * Allow the bootstrap to inject a re-target callback that re-collects vault
   * facts and feeds them back via `retarget()`. Decoupled from the bootstrap
   * so the modal stays UI-only.
   */
  setRetargetHandler(handler: (() => void) | null): void {
    this.retargetHandler = handler;
  }

  /** The note this view is rooted at, after any re-target. */
  currentTargetPath(): string {
    return this.input.targetPath;
  }

  private renderCanvas(): void {
    // Pre-seed `aria-busy="false"` on the canvas wrap so
    // the bootstrap's `setBusy(true)` during an async re-scan flips a real
    // attribute (rather than introducing one mid-flight, which some screen
    // readers treat as "no busy state was ever set").
    const wrap = this.rootEl.createDiv({
      cls: "molbio-construct-deps-canvas-wrap",
      attr: { "aria-busy": "false" },
    });
    this.canvasWrapEl = wrap;
    const label = wrap.createSpan({ cls: "molbio-sr-only" });
    label.id = `molbio-construct-deps-canvas-label-${++constructDepsCanvasLabelSequence}`;
    this.canvasLabelEl = label;
    const canvas = wrap.createEl("canvas", { cls: "molbio-construct-deps-canvas" });
    this.canvasEl = canvas;
    // Tab-focusable to match notebook-graph and connections-center; role="img"
    // with aria-labelledby announces the accessible name without triggering
    // Obsidian's aria-label hover tooltip (the list panel remains the primary
    // keyboard entry point).
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", label.id);
    this.refreshCanvasAriaLabel();

    const hoverLayer = wrap.createDiv({
      cls: "molbio-construct-deps-hover-layer",
      attr: { "aria-hidden": "true" },
    });
    const hoverCard = hoverLayer.createDiv({
      cls: "molbio-graph-hover-card molbio-popover-fade",
      attr: { role: "tooltip" },
    });
    this.hoverCardEl = hoverCard;

    // lone-node hint. The DAG built fine but resolved to a single
    // node — the active construct has no upstream dependencies. Surface a soft
    // hint so the near-empty canvas reads as "no dependencies" rather than a
    // failed render. Hidden by default; toggled by updateLoneNodeHint().
    const loneHint = wrap.createDiv({
      cls: "molbio-construct-deps-lone-hint",
      attr: { role: "status", "aria-live": "polite" },
    });
    loneHint.hide();
    loneHint.createEl("p", {
      text: "No dependencies found.",
      cls: "molbio-modal-empty-state-title",
    });
    loneHint.createEl("p", {
      text: "Add parent links or operation reports to build the graph.",
      cls: "molbio-modal-empty-state-desc",
    });
    this.loneNodeHintEl = loneHint;
    this.updateLoneNodeHint();

    // tab-traversable list panel mounted as a sibling overlay.
    this.renderListPanel(wrap);
  }

  /**
   * toggle the lone-node hint when the DAG has exactly one node.
   */
  private updateLoneNodeHint(): void {
    const show = shouldShowConstructDepsLoneNodeHint(this.graph?.nodes.length ?? 0);
    setOverlayVisible(this.loneNodeHintEl, show);
  }

  /**
   * build the (hidden) list-panel overlay. A right-anchored sliding
   * panel with search + sort + a tabbable `<ul>` of node buttons. 180ms
   * ease-out; instant under prefers-reduced-motion.
   */
  private renderListPanel(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-graph-list-panel",
      attr: {
        id: "molbio-construct-deps-list-panel",
        role: "region",
        "aria-label": "Node list",
        "aria-hidden": "true",
      },
    });
    panel.classList.add("is-collapsed");
    this.listPanelEl = panel;

    const head = panel.createDiv({ cls: "molbio-graph-list-panel-head" });
    head.createEl("strong", {
      text: "All dependencies",
      cls: "molbio-graph-list-panel-title",
    });
    const closeBtn = head.createEl("button", {
      cls: "molbio-graph-list-panel-close",
      attr: {
        type: "button",
        "aria-label": "Close node list",
        "aria-description": "Close node list (Ctrl+L / Cmd+L)",
        "data-full-text": "Close node list (Ctrl+L / Cmd+L)",
      },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.setListPanelOpen(false));

    const controls = panel.createDiv({ cls: "molbio-graph-list-panel-controls" });
    const search = controls.createEl("input", {
      cls: "molbio-graph-list-panel-search",
      attr: {
        type: "search",
        placeholder: "Filter nodes…",
        "aria-label": "Filter dependency nodes",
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
      { value: "title", label: "Title" },
      { value: "degree", label: "Degree (most connected first)" },
      { value: "role", label: "Kind" },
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
      const target = this.listSearchInputEl;
      if (target) queueMicrotask(() => target.focus({ preventScroll: true }));
    } else if (this.canvasEl) {
      const canvas = this.canvasEl;
      queueMicrotask(() => canvas.focus({ preventScroll: true }));
    }
  }

  /** rebuild the list `<ul>` from the active DAG. Respects the
   *  hideOperations toggle so the list mirrors what's drawn on the canvas. */
  private refreshListItems(): void {
    const items = this.listItemsEl;
    if (!items) return;
    items.empty();
    const query = this.listSearchQuery.trim().toLowerCase();
    const degreeById = this.computeNodeDegrees();
    const filtered: Array<{ node: ConstructDepNode; degree: number }> = [];
    for (const node of this.graph.nodes) {
      if (!this.filteredNodeIds.has(node.id)) continue;
      const label = (node.title || node.id).toLowerCase();
      if (query && !label.includes(query)) continue;
      filtered.push({ node, degree: degreeById.get(node.id) ?? 0 });
    }
    filtered.sort((a, b) => {
      const aLabel = a.node.title || a.node.id;
      const bLabel = b.node.title || b.node.id;
      switch (this.listSortBy) {
        case "degree":
          return b.degree - a.degree || aLabel.localeCompare(bLabel);
        case "role": {
          const r = String(a.node.kind ?? "").localeCompare(String(b.node.kind ?? ""));
          if (r !== 0) return r;
          return aLabel.localeCompare(bLabel);
        }
        case "title":
        default:
          return aLabel.localeCompare(bLabel);
      }
    });
    if (filtered.length === 0) {
      items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: query
          ? `No nodes match "${this.listSearchQuery}"`
          : "No nodes available.",
      });
      return;
    }
    const colors = this.colorPalette();
    for (const entry of filtered) {
      const li = items.createEl("li", { cls: "molbio-graph-list-panel-item" });
      const kind = String(entry.node.kind ?? "");
      const fill = colors.kind.get(kind) ?? KIND_COLORS[kind] ?? "#888";
      const label = entry.node.title || entry.node.id;
      const btn = li.createEl("button", {
        cls: "molbio-graph-list-panel-btn",
        attr: {
          type: "button",
          tabindex: "0",
          "data-node-id": entry.node.id,
          "aria-label":
            `${label}, kind ${kind || "unknown"}, ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
        },
      });
      const dot = btn.createSpan({ cls: "molbio-graph-list-panel-dot" });
      dot.style.backgroundColor = fill;
      const text = btn.createSpan({ cls: "molbio-graph-list-panel-text" });
      text.createSpan({ text: label, cls: "molbio-graph-list-panel-label" });
      text.createSpan({
        text: `${titleCase(kind || "node")} · ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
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

  /** degree count over the *filtered* edge set. */
  private computeNodeDegrees(): Map<string, number> {
    const degrees = new Map<string, number>();
    for (const node of this.graph.nodes) degrees.set(node.id, 0);
    for (const edge of this.graph.edges) {
      if (!this.filteredNodeIds.has(edge.fromId)) continue;
      if (!this.filteredNodeIds.has(edge.toId)) continue;
      if (!this.visibleEdgeKeys.has(constructDepEdgeKey(edge))) continue;
      degrees.set(edge.fromId, (degrees.get(edge.fromId) ?? 0) + 1);
      degrees.set(edge.toId, (degrees.get(edge.toId) ?? 0) + 1);
    }
    return degrees;
  }

  /** keep the toggle's count badge + items in sync after filter or
   *  rebuild changes. Cheap; safe to call from any control handler. */
  private refreshListAfterFilterChange(): void {
    if (this.listToggleBtnEl) {
      const labelEl = this.listToggleBtnEl.querySelector<HTMLSpanElement>(
        ".molbio-graph-list-toggle-label",
      );
      if (labelEl) {
        labelEl.setText(`Nodes (${this.filteredNodeIds.size})`);
      }
    }
    if (this.listPanelOpen) this.refreshListItems();
  }

  /**
   * react to a list selection by centring the camera on the chosen
   * node, flashing an accent ring, and announcing the focus to AT.
   */
  private focusNodeFromList(nodeId: string): void {
    const live = this.layout.getNode(nodeId);
    if (!live) return;
    // Raise the zoom before centring: the camera offset is in scaled units,
    // so centring first would place the node off-centre after the zoom.
    this.autoFitUntilSettled = false;
    if (this.cameraScale < 0.6) this.cameraScale = 0.85;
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
    const degree = this.computeNodeDegrees().get(nodeId) ?? 0;
    const node = this.graph.nodes.find((n) => n.id === nodeId);
    const title = node?.title || nodeId;
    const kind = String(node?.kind ?? "node");
    this.announce(
      `Focused on ${title}. Role: ${titleCase(kind)}. ${degree} connection${degree === 1 ? "" : "s"}.`,
    );
    this.requestPaint();
    this.setListPanelOpen(false);
  }

  /**
   * Push a message to the visually-hidden SR live region.
   * Overrides the base-class announce() so this modal's
   * dedupe-against-last-announcement pattern survives — the construct-deps
   * canvas re-emits announcements during graph rebuilds and dedupe avoids
   * SR spam. Method must be `protected` to satisfy the base class contract.
   */
  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    if (message === this.lastSrAnnouncement) return;
    this.lastSrAnnouncement = message;
    this.srRegionEl.textContent = message;
  }

  /** Refresh the canvas' off-screen accessible name from current DAG state. */
  private refreshCanvasAriaLabel(): void {
    if (!this.canvasLabelEl) return;
    const total = this.graph.nodes.length;
    const visible = this.filteredNodeIds.size;
    const edges = this.visibleEdgeKeys.size;
    const totalLabel = `${total} ${total === 1 ? "node" : "nodes"}`;
    const visiblePart = visible === total ? totalLabel : `${visible} of ${totalLabel}`;
    this.canvasLabelEl.textContent =
      `Construct dependencies: ${visiblePart}, ${edges} ${edges === 1 ? "edge" : "edges"}, depth ${this.depth}.`;
  }

  /** Announce the DAG load — fires after the initial open and after rebuilds. */
  private announceGraphLoaded(): void {
    const total = this.graph.nodes.length;
    const edges = this.visibleEdgeKeys.size;
    this.announce(
      `Construct dependencies: ${total} ${total === 1 ? "node" : "nodes"}, ${edges} ${edges === 1 ? "edge" : "edges"}, depth ${this.depth}. Use Tab to traverse.`,
    );
  }

  /** Announce a filter / depth change. */
  private announceFilterChanged(): void {
    const total = this.graph.nodes.length;
    const visible = this.filteredNodeIds.size;
    const filtered = total - visible;
    if (filtered === 0) {
      this.announce(`Showing all ${visible} ${visible === 1 ? "node" : "nodes"}.`);
      return;
    }
    this.announce(`Showing ${visible} visible ${visible === 1 ? "node" : "nodes"} (${filtered} filtered out).`);
  }

  private renderLegend(): void {
    const legend = this.rootEl.createDiv({
      cls: "molbio-construct-deps-legend",
      attr: { role: "note" },
    });
    legend.createSpan({
      text: "Wheel zoom · drag pan · click opens",
      cls: "molbio-construct-deps-legend-text",
    });
    // Route legend swatch fill through `colorPalette()`
    // so a CSS-var override on `--molbio-color-dep-<kind>` (mono mode, theme
    // tweak) flows through here too. KIND_COLORS still serves as the
    // final fallback when both the live var and the palette miss.
    const palette = this.colorPalette();
    const swatchRow = legend.createDiv({ cls: "molbio-construct-deps-legend-swatches" });
    for (const kind of ["construct", "plasmid", "primer", "part", "operation", "raw-sequence", "source"]) {
      const item = swatchRow.createDiv({
        cls: "molbio-construct-deps-legend-item",
        attr: {
          "aria-description": legendTitleFor(kind),
          "data-full-text": legendTitleFor(kind),
        },
      });
      const swatch = item.createSpan({
        cls: `molbio-construct-deps-legend-swatch molbio-construct-deps-kind-${kind.replace(/[^a-z0-9]+/g, "-")}`,
      });
      swatch.style.backgroundColor = palette.kind.get(kind) ?? KIND_COLORS[kind] ?? "#888";
      // Shape semantics: operation nodes draw as rounded rectangles, source
      // nodes get a dashed border. Mirror those shapes in the legend so the
      // visual vocabulary stays consistent.
      if (kind === "operation") swatch.addClass("molbio-construct-deps-legend-swatch--operation");
      else if (kind === "source") swatch.addClass("molbio-construct-deps-legend-swatch--source");
      item.createSpan({ text: titleCase(kind), cls: "molbio-construct-deps-legend-label" });
    }
    this.legendEl = legend;
  }

  /**
   * Update the Recompute button label to reflect the divergence (if any)
   * between the active note and this modal's current target. When the user
   * drifts to a different note in the editor, the button's label and tooltip
   * surface that drift directly so the next action is self-evident.
   */
  private refreshRecomputeLabel(): void {
    const btn = this.recomputeBtnEl;
    if (!btn) return;
    const active = this.app.workspace.getActiveFile?.();
    const activePath = active?.path ?? "";
    const activeName = active?.basename ?? "";
    if (!activePath || activePath === this.input.targetPath) {
      btn.setText("Recompute");
      btn.setAttribute(
        "aria-description",
        "Rebuild the DAG from the active note (kept in sync with new frontmatter / report changes).",
      );
      btn.setAttribute(
        "data-full-text",
        "Rebuild the DAG from the active note (kept in sync with new frontmatter / report changes).",
      );
      btn.removeClass("is-divergent");
      return;
    }
    btn.setText(`View deps for ${truncate(activeName, 28)}`);
    btn.setAttribute(
      "aria-description",
      `Active note (${activeName}) differs from the current target. Click to re-target.`,
    );
    btn.setAttribute(
      "data-full-text",
      `Active note (${activeName}) differs from the current target. Click to re-target.`,
    );
    btn.addClass("is-divergent");
  }

  private renderWarnings(): void {
    if (!this.warningsEl) {
      // Tag the warnings panel as an alert region so AT
      // users hear engine warnings on rebuild without polling the canvas
      // wrap. `aria-live="polite"` so the announcement queues behind active
      // dialog activity rather than barging.
      this.warningsEl = this.rootEl.createDiv({
        cls: "molbio-construct-deps-warnings",
        attr: { role: "alert", "aria-live": "polite" },
      });
    }
    const el = this.warningsEl;
    el.empty();
    if (this.graph.warnings.length === 0) {
      el.hide();
      return;
    }
    el.show();
    for (const warning of this.graph.warnings) {
      el.createDiv({ text: warning, cls: "molbio-construct-deps-warning" });
    }
  }

  private refreshStats(): void {
    if (!this.statsEl) return;
    const totalNodes = this.graph.nodes.length;
    const visibleNodes = this.filteredNodeIds.size;
    const totalEdges = this.visibleEdgeKeys.size;
    const target = this.graph.nodes.find((node) => node.path === this.graph.targetPath)?.title ?? this.input.targetPath;
    const edges = this.graph.edges.filter((edge) => this.visibleEdgeKeys.has(constructDepEdgeKey(edge)));
    const generations = layoutConstructDependencyTree(this.graph.nodes.filter((node) => this.filteredNodeIds.has(node.id)), edges).generations;
    const text = `${target} · ${visibleNodes.toLocaleString()}/${totalNodes.toLocaleString()} ${totalNodes === 1 ? "node" : "nodes"} • ${totalEdges.toLocaleString()} edge${totalEdges === 1 ? "" : "s"} • ${generations} generation${generations === 1 ? "" : "s"}`;
    this.statsEl.setText(text);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Animation
  // ──────────────────────────────────────────────────────────────────────

  private async startWarmupAndAnimation(): Promise<void> {
    this.stableStreak = 0;
    const reduced = prefersReducedMotion();
    // Generation positions are fixed before the first paint.
    this.fitCameraToBounds();
    this.autoFitUntilSettled = false;
    this.lastFrameTime = performance.now();
    if (reduced) {
      // Skip fade-in by parking firstPaintAt in the past so the opacity lerp
      // clamps to 1, and pre-load the converged streak so the animation loop
      // exits after a single frame (no visible settle wobble).
      this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
      this.stableStreak = STABLE_FRAMES_NEEDED;
      if (this.canvasEl) setCanvasFade(this.canvasEl, "shown");
    } else {
      this.firstPaintAt = 0;
    }
    this.requestPaint();
  }

  private requestPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (this.rafId !== null) return;
    this.lastFrameTime = performance.now();
    this.rafId = requestAnimationFrame((ts) => this.frame(ts));
  }

  private requestStaticPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (!this.canvasEl) return;
    if (this.rafId !== null || this.staticPaintRafId !== null) return;
    this.staticPaintRafId = requestAnimationFrame(() => {
      this.staticPaintRafId = null;
      if (this.releaseDetachedCanvas()) return;
      if (!this.canvasEl) return;
      this.paint(this.layout.snapshot());
    });
  }

  private releaseDetachedCanvas(): boolean {
    if (!this.canvasEl || this.canvasEl.isConnected) return false;
    if (this.hubEmbed) this.destroyEmbed();
    else this.onClose();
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
    if (!this.canvasEl) return;
    const dt = Math.max(1 / 240, Math.min(0.1, (timestamp - this.lastFrameTime) / 1000));
    this.lastFrameTime = timestamp;

    const positions = this.layout.tick(dt);
    if (this.autoFitUntilSettled) this.fitCameraToBounds();
    this.paint(positions);

    if (this.firstPaintAt === 0) this.firstPaintAt = timestamp;

    const ratio = this.layout.convergedRatio();
    if (ratio >= STABILITY_THRESHOLD) {
      this.stableStreak += 1;
    } else {
      this.stableStreak = 0;
    }

    const interactiveBusy = this.draggingNodeId !== null || this.isPanning;
    const highlightActive =
      this.listHighlightNodeId !== null && this.listHighlightUntil > timestamp;
    const shouldKeepAnimating =
      interactiveBusy
      || highlightActive
      || this.stableStreak < STABLE_FRAMES_NEEDED
      || timestamp - this.firstPaintAt < FADE_IN_MS;

    if (shouldKeepAnimating) {
      this.rafId = requestAnimationFrame((ts) => this.frame(ts));
    } else {
      this.autoFitUntilSettled = false;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Painting
  // ──────────────────────────────────────────────────────────────────────

  private paint(positions: readonly PositionSnapshot[]): void {
    const canvas = this.canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    this.ensureCanvasSize();
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const colors = this.colorPalette();

    ctx.translate(w / 2 - this.cameraX, h / 2 - this.cameraY);
    ctx.scale(this.cameraScale, this.cameraScale);

    const positionMap = new Map<string, PositionSnapshot>();
    for (const p of positions) positionMap.set(p.id, p);

    // Edges first (so they sit behind node fills).
    ctx.lineWidth = 1.5 / Math.max(this.cameraScale, 0.5);
    for (const edge of this.layout.getEdges()) {
      if (!this.filteredNodeIds.has(edge.source)) continue;
      if (!this.filteredNodeIds.has(edge.target)) continue;
      if (!this.visibleEdgeKeys.has(`${edge.source}\u0000${edge.target}\u0000${edge.kind ?? ""}`)) continue;
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b) continue;
      ctx.strokeStyle = edgeColorForRelation(edge.kind ?? "", colors);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      drawArrowHead(ctx, a, b, colors, this.cameraScale);
    }

    // Nodes.
    for (const node of this.layout.getNodes()) {
      if (!this.filteredNodeIds.has(node.id)) continue;
      const pos = positionMap.get(node.id);
      if (!pos) continue;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      const isTarget = node.id === this.targetNodeId();
      this.drawNode(ctx, node, pos, isHover, isDragging, isTarget, colors);
    }

    // list-focus highlight ring on top of nodes / edges.
    if (this.listHighlightNodeId) {
      const now = performance.now();
      const remaining = this.listHighlightUntil - now;
      if (remaining > 0) {
        const pos = positionMap.get(this.listHighlightNodeId);
        if (pos && this.filteredNodeIds.has(this.listHighlightNodeId)) {
          const alpha = Math.min(1, remaining / LIST_HIGHLIGHT_MS);
          ctx.save();
          ctx.globalAlpha = 0.35 + 0.55 * alpha;
          ctx.lineWidth = 3 / Math.max(this.cameraScale, 0.5);
          ctx.strokeStyle = colors.accent;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, NODE_RADIUS_HOVER + 6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    ctx.restore();

    // Smooth fade-in for the first ~220ms after warmup.
    const elapsedSinceFirst = performance.now() - this.firstPaintAt;
    const fade = this.firstPaintAt === 0 ? 0 : Math.min(1, elapsedSinceFirst / FADE_IN_MS);
    canvas.style.opacity = String(0.001 + 0.999 * fade);
  }

  private targetNodeId(): string {
    return this.graph.nodes[0]?.id ?? "";
  }

  private drawNode(
    ctx: CanvasRenderingContext2D,
    node: LiveNode,
    pos: PositionSnapshot,
    isHover: boolean,
    isDragging: boolean,
    isTarget: boolean,
    colors: ResolvedThemeColors,
  ): void {
    const kind = String(node.data.role);
    const fill = colors.kind.get(kind) ?? KIND_COLORS[kind] ?? "#6c8aaa";
    const stroke = isTarget ? colors.accent : colors.stroke;

    ctx.save();
    ctx.lineWidth = (isDragging ? 3 : isTarget ? 2.4 : 2) / Math.max(this.cameraScale, 0.5);
    ctx.strokeStyle = stroke;
    ctx.fillStyle = fill;

    if (kind === "operation") {
      const w = isHover || isDragging ? OP_NODE_W_HOVER : OP_NODE_W;
      const h = isHover || isDragging ? OP_NODE_H_HOVER : OP_NODE_H;
      drawRoundedRect(ctx, pos.x - w / 2, pos.y - h / 2, w, h, 6);
      ctx.fill();
      ctx.stroke();
    } else if (kind === "source") {
      // Italic-ish styling: lighter fill + dashed border to mark "external."
      const radius = isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      const radius = isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    if (pos.fixed) {
      ctx.fillStyle = colors.text;
      ctx.beginPath();
      const cx = kind === "operation"
        ? pos.x + (OP_NODE_W / 2) - 4
        : pos.x + NODE_RADIUS * 0.65;
      const cy = kind === "operation"
        ? pos.y - (OP_NODE_H / 2) + 4
        : pos.y - NODE_RADIUS * 0.65;
      ctx.arc(cx, cy, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Label below node, inverse-scaled for stable on-screen size.
    const labelScale = 1 / Math.max(this.cameraScale, 0.6);
    const labelOffsetY = kind === "operation" ? OP_NODE_H / 2 + 4 : NODE_RADIUS + 4;
    ctx.save();
    ctx.translate(pos.x, pos.y + labelOffsetY * 1 + 2 * labelScale);
    ctx.scale(labelScale, labelScale);
    ctx.fillStyle = kind === "source" ? colors.muted : colors.text;
    ctx.font = canvasFont(ctx.canvas, 12, kind === "source" ? "italic" : "");
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const title = truncate(node.data.title, 32);
    ctx.strokeStyle = colors.background;
    ctx.lineWidth = 4;
    ctx.lineJoin = "round";
    ctx.strokeText(title, 0, 0);
    ctx.fillText(title, 0, 0);
    ctx.restore();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Camera helpers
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
    const visible = this.layout.snapshot().filter((node) => this.filteredNodeIds.has(node.id));
    const bounds = visible.length ? {
      minX: Math.min(...visible.map((node) => node.x)),
      maxX: Math.max(...visible.map((node) => node.x)),
      minY: Math.min(...visible.map((node) => node.y)),
      maxY: Math.max(...visible.map((node) => node.y)),
    } : this.layout.bounds();
    const wrap = this.canvasWrapEl;
    const w = wrap?.clientWidth ?? 800;
    const h = wrap?.clientHeight ?? 480;
    const fit = computeReadableGraphFit(bounds, { width: w, height: h }, {
      minScale: 0.2,
      maxScale: 1.6,
      marginY: 0.1,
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
    const world = this.screenToWorld(clientX, clientY);
    const positions = this.layout.snapshot();
    const positionMap = new Map(positions.map((p) => [p.id, p] as const));
    let nearest: { node: LiveNode; distSq: number } | null = null;
    for (const live of this.layout.getNodes()) {
      if (!this.filteredNodeIds.has(live.id)) continue;
      const pos = positionMap.get(live.id);
      if (!pos) continue;
      const kind = String(live.data.role);
      const radius = kind === "operation"
        ? Math.max(OP_NODE_W, OP_NODE_H) / 2 + HOVER_HIT_PADDING
        : NODE_RADIUS + HOVER_HIT_PADDING;
      const dx = pos.x - world.x;
      const dy = pos.y - world.y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= radius * radius) {
        if (!nearest || distSq < nearest.distSq) nearest = { node: live, distSq };
      }
    }
    return nearest?.node ?? null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Interaction
  // ──────────────────────────────────────────────────────────────────────

  private attachInteractions(): void {
    const canvas = this.canvasEl;
    if (!canvas || !this.canvasWrapEl) return;

    // One controller for all 8 canvas listeners.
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
    this.themeObserver = new MutationObserver(() => {
      this.themeColors = null;
      invalidateCanvasFont(canvas);
      this.requestStaticPaint();
    });
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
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
    if (!canvas) return;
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
    if (this.draggingNodeId) {
      if (!this.dragPinned) {
        const distance = Math.hypot(
          ev.clientX - this.dragStartClientX,
          ev.clientY - this.dragStartClientY,
        );
        if (distance < GRAPH_DRAG_THRESHOLD_PX) return;
        this.dragPinned = true;
        this.autoFitUntilSettled = false;
        this.suppressNextClick = true;
      }
      const world = this.screenToWorld(ev.clientX, ev.clientY);
      this.layout.setNodePosition(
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
      if (this.autoFitUntilSettled && distance < GRAPH_DRAG_THRESHOLD_PX) return;
      this.autoFitUntilSettled = false;
      const dx = ev.clientX - this.panLastX;
      const dy = ev.clientY - this.panLastY;
      this.panLastX = ev.clientX;
      this.panLastY = ev.clientY;
      this.cameraX -= dx;
      this.cameraY -= dy;
      if (distance >= GRAPH_DRAG_THRESHOLD_PX) this.suppressNextClick = true;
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
    if (this.draggingNodeId) {
      // Leave the node pinned at its drop point — matches the canonical
      // notebook-graph pattern. Double-click on a pinned node releases it back
      // to the simulation so the layout can rebalance.
      this.draggingNodeId = null;
    }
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
    if (this.draggingNodeId !== null || this.isPanning) return;
    if (ev.detail >= 2) return; // a double-click; the dblclick handler owns it
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (!node) return;
    void this.openLink(node);
  }

  /**
   * Double-click on a pinned node unpins it (so the simulation can drift it
   * back into the natural force equilibrium). Mirrors the notebook-graph
   * "drag pins; dblclick releases" pattern.
   */
  private onDoubleClick(ev: MouseEvent): void {
    ev.preventDefault();
    ev.stopPropagation();
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (!node) return;
    const live = this.layout.getNode(node.id);
    if (!live?.fixed) return;
    this.layout.unfix(node.id);
    this.requestPaint();
  }

  private async openLink(node: LiveNode): Promise<void> {
    // Use the shared note-open helper across graph viewers.
    try {
      if (await openGraphNote(this.app, node.data.path)) this.close();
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
    const node = this.layout.getNode(nodeId);
    if (!node) {
      setHoverCardVisible(card, false);
      return;
    }
    card.empty();
    card.createEl("strong", {
      text: node.data.title,
      cls: "molbio-graph-hover-card-title",
    });
    const meta = card.createDiv({ cls: "molbio-graph-hover-card-meta" });
    meta.createSpan({
      text: titleCase(String(node.data.role)),
      cls: "molbio-graph-hover-card-role",
    });
    if (node.data.path) {
      card.createDiv({
        text: node.data.path,
        cls: "molbio-graph-hover-card-path",
      });
    }
    const wrapRect = wrap.getBoundingClientRect();
    const padding = 14;
    const edgeMargin = 4;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    card.style.transform = `translate(${x}px, ${y}px)`;
    setHoverCardVisible(card, true);
    const cardRect = card.getBoundingClientRect();
    if (cardRect.right > wrapRect.right - edgeMargin) {
      x = clientX - wrapRect.left - cardRect.width - padding;
    }
    if (cardRect.bottom > wrapRect.bottom - edgeMargin) {
      y = clientY - wrapRect.top - cardRect.height - padding;
    }
    // Final clamp pass, as in notebook-graph-modal, so a card placed
    // near the canvas edge cannot escape the wrap bounds (both right/bottom
    // flip + this clamp are required for the corner case where the flipped
    // origin still places the card outside the wrap).
    const maxX = Math.max(edgeMargin, wrapRect.width - cardRect.width - edgeMargin);
    const maxY = Math.max(edgeMargin, wrapRect.height - cardRect.height - edgeMargin);
    x = Math.max(edgeMargin, Math.min(x, maxX));
    y = Math.max(edgeMargin, Math.min(y, maxY));
    card.style.transform = `translate(${x}px, ${y}px)`;
  }

  private onResize(): void {
    this.ensureCanvasSize();
    if (this.hubEmbed) this.fitCameraToBounds();
    this.requestStaticPaint();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Compute a deterministic fingerprint of (targetPath, depth, hideOperations)
   * — the inputs that materially affect the produced node set. Saved positions
   * are only re-applied when the open call's fingerprint matches the stored
   * one. Different construct, depth, or operations toggle → fresh layout.
   */
  private computeCacheKey(targetPath: string, depth: number, hideOperations: boolean): string {
    return `${targetPath}::d=${depth}::ops=${hideOperations ? 0 : 1}`;
  }

  /**
   * Read depth + showOperations from settings and stash any saved positions
   * in `pendingPositions` for later application by `maybeApplySavedPositions`.
   * Called once during construction, before `buildGraph()`, so the very first
   * build matches the saved cacheKey when the user reopens the same construct.
   *
   * Positions for a different target are NOT stashed — they belong to a
   * different node set and would simply not match anything in the engine,
   * but discarding them eagerly keeps the diagnostic surface clean.
   */
  private restoreScalarsFromSettings(): void {
    const saved = this.plugin?.settings?.constructDepsViewerState;
    if (!saved || saved.version !== 1) return;
    if (typeof saved.depth === "number" && Number.isFinite(saved.depth)) {
      this.depth = Math.max(MIN_DEPTH, Math.min(MAX_DEPTH, Math.round(saved.depth)));
    }
    if (typeof saved.showOperations === "boolean") {
      this.hideOperations = !saved.showOperations;
    }
    // Only carry positions forward when the saved fingerprint matches the
    // current open. Cross-construct restore would paint stale coordinates onto
    // a freshly-built node set with no overlap. The cacheKey includes the
    // already-restored depth + showOperations so the comparison reflects the
    // fully-hydrated open state.
    if (saved.targetPath !== this.input.targetPath) return;
    const expectedKey = this.computeCacheKey(this.input.targetPath, this.depth, this.hideOperations);
    if (saved.graphCacheKey && saved.graphCacheKey !== expectedKey) return;
    if (saved.generationLayout === true && saved.positions && typeof saved.positions === "object") {
      this.pendingPositions = saved.positions;
    }
  }

  /**
   * Apply any positions we stashed in the constructor onto the freshly-built
   * `ForceLayout`. Called once per construction (right after `buildLayout`) —
   * in-session rebuilds (slider/toggle changes or a retarget) clear the
   * pending positions and run a full warmup instead, because they reflect a
   * user-driven change that produces a different node set.
   */
  private maybeApplySavedPositions(): void {
    const positions = this.pendingPositions;
    this.pendingPositions = null;
    if (!positions) return;
    const entries: Array<{ id: string; x: number; y: number; fixed: boolean }> = [];
    for (const [id, pos] of Object.entries(positions)) {
      if (!pos || typeof pos !== "object") continue;
      const x = Number((pos as { x?: unknown }).x);
      const y = Number((pos as { y?: unknown }).y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      entries.push({ id, x, y, fixed: (pos as { fixed?: unknown }).fixed === true });
    }
    if (!entries.length) return;
    this.layout.applySerializedLayout({ version: 1, nodes: entries });
    // Mark restored so the warmup loop skips its disturbing tick budget on the
    // first paint. Stale ids in `entries` (notes deleted between sessions)
    // simply do not match anything in the engine and are silently dropped by
    // applySerializedLayout — `restoredFromSnapshot` still flips so the calm
    // path runs even if only a subset of the saved nodes survived.
    this.restoredFromSnapshot = true;
  }

  /**
   * Capture the current viewer state and write it through to settings.
   * Best-effort: any I/O failure is logged but never thrown — we are firing
   * this from onClose() and from quick toolbar interactions where the user
   * has already moved on.
   */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    if (!this.input.targetPath) return;
    try {
      const snapshot = this.layout.serializeLayout();
      const positions: Record<string, { x: number; y: number; fixed: boolean }> = {};
      for (const entry of snapshot.nodes) {
        positions[entry.id] = { x: entry.x, y: entry.y, fixed: entry.fixed };
      }
      // Always persist the scalar state (depth, showOperations, target) so a
      // reopen restores the slider/toggle even when nothing has been pinned.
      // Sparse positions: empty map is fine — the cacheKey check still gates
      // future restores cleanly.
      plugin.settings.constructDepsViewerState = {
        targetPath: this.input.targetPath,
        depth: this.depth,
        showOperations: !this.hideOperations,
        graphCacheKey: this.computeCacheKey(this.input.targetPath, this.depth, this.hideOperations),
        generationLayout: true,
        positions,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist construct deps viewer state:", err);
    }
  }

  /**
   * Discard the saved snapshot, drop every pinned position, reset the depth
   * + show-operations toggle to defaults, and re-seed the simulation from
   * scratch. Called by the "Reset" toolbar button.
   */
  private resetState(): void {
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    // Unpin every node so nothing carries over from the curated state.
    for (const node of this.layout.getNodes()) {
      if (node.fixed) this.layout.unfix(node.id);
    }
    if (
      this.plugin?.settings
      && this.plugin.settings.constructDepsViewerState !== undefined
    ) {
      this.plugin.settings.constructDepsViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear construct deps viewer state:", err);
        }
      })();
    }
    this.depth = DEFAULT_DEPTH;
    this.hideOperations = false;
    if (this.depthInputEl) this.depthInputEl.value = String(this.depth);
    if (this.depthLabelEl) this.depthLabelEl.setText(String(this.depth));
    if (this.hideOpsBtnEl) {
      this.hideOpsBtnEl.toggleClass("is-active", !this.hideOperations);
      // role="tab" → aria-selected is the canonical state attribute.
      this.hideOpsBtnEl.setAttribute("aria-selected", String(!this.hideOperations));
    }
    // rebuild() rebuilds the graph at the reset depth/showOps, runs warmup,
    // and refreshes stats/warnings. Calm-UI is preserved because we never
    // applied positions on the fresh layout.
    this.rebuild().catch(error => reportViewFailure("Refresh dependencies", error));
    notify.ok("Construct dependency viewer reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Theme / palette
  // ──────────────────────────────────────────────────────────────────────

  private colorPalette(): ResolvedThemeColors {
    if (this.themeColors) return this.themeColors;
    // A MolBio theme sets the host colors on the dialog, not on <body>. In a
    // hub the graph mounts into the host and contentEl stays detached.
    const styles = getComputedStyle(this.hubHost ?? this.contentEl);
    const kind = new Map<string, string>();
    for (const k of Object.keys(KIND_COLORS)) {
      const css = styles.getPropertyValue(`--molbio-color-dep-${k}`).trim();
      kind.set(k, css || KIND_COLORS[k]);
    }
    const accent = styles.getPropertyValue("--interactive-accent").trim() || "#5b8def";
    const text = styles.getPropertyValue("--text-normal").trim() || "#222";
    const muted = styles.getPropertyValue("--text-muted").trim() || "#888";
    const border = styles.getPropertyValue("--background-modifier-border").trim() || "#aaa";
    const background = styles.getPropertyValue("--background-primary-alt").trim() || "#fff";

    this.themeColors = {
      kind,
      accent,
      text,
      muted,
      stroke: border,
      edge: muted,
      background,
    };
    return this.themeColors;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

interface ResolvedThemeColors {
  kind: Map<string, string>;
  accent: string;
  text: string;
  muted: string;
  stroke: string;
  edge: string;
  background: string;
}

function edgeColorForRelation(relation: string, colors: ResolvedThemeColors): string {
  switch (relation) {
    case "primer-of":
      return KIND_COLORS.primer;
    case "input-of":
      return KIND_COLORS.plasmid;
    case "output-of":
      return KIND_COLORS.operation;
    case "source-of":
      return KIND_COLORS.source;
    default:
      return colors.edge;
  }
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: { x: number; y: number },
  to: { x: number; y: number },
  colors: ResolvedThemeColors,
  cameraScale: number,
): void {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length < 1) return;
  const ux = dx / length;
  const uy = dy / length;
  // Pull the arrow back so it lands on the node edge rather than its center.
  const back = NODE_RADIUS;
  const tipX = to.x - ux * back;
  const tipY = to.y - uy * back;
  const headSize = 7 / Math.max(cameraScale, 0.5);
  const angle = Math.atan2(dy, dx);
  ctx.save();
  ctx.fillStyle = colors.edge;
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(
    tipX - headSize * Math.cos(angle - Math.PI / 7),
    tipY - headSize * Math.sin(angle - Math.PI / 7),
  );
  ctx.lineTo(
    tipX - headSize * Math.cos(angle + Math.PI / 7),
    tipY - headSize * Math.sin(angle + Math.PI / 7),
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function titleCase(value: string): string {
  if (!value) return "";
  return value.replace(/(^|[-_])([a-z0-9])/g, (_, prefix: string, char: string) =>
    `${prefix && prefix !== "_" && prefix !== "-" ? prefix : prefix ? " " : ""}${char.toUpperCase()}`,
  );
}

/**
 * Inline depth helper text. The slider exposes 1..10 but the practical
 * meaning at the extremes (and the midpoint) is opaque without context;
 * giving the user a 1-line gloss next to the value is calmer than asking
 * them to read the README.
 */
function depthHintFor(depth: number): string {
  if (depth <= 1) return "direct";
  if (depth <= 2) return "near";
  if (depth <= 4) return "mid";
  if (depth <= 7) return "deep";
  return "full";
}

/** Tooltip for the depth slider — same idea as depthHintFor but more verbose. */
function depthHelpText(depth: number): string {
  return `Maximum walk depth (currently ${depth}). 1 = direct parents only; 10 = full traceable lineage.`;
}

/** Tooltip for the Show operations toggle — explains both states. */
function showOpsTitleFor(currentlyHiding: boolean): string {
  if (currentlyHiding) {
    return "Currently hiding cloning steps. Click to also show operation nodes.";
  }
  return "Currently showing cloning steps. Click to hide operation nodes and show only constructs and parts.";
}

/** Per-kind legend tooltip — explains what each shape/color represents. */
function legendTitleFor(kind: string): string {
  switch (kind) {
    case "construct":
      return "Construct: an assembled, named cloning artifact (filled circle).";
    case "plasmid":
      return "Plasmid: a sequence-bearing vector (filled circle).";
    case "primer":
      return "Primer: an oligo used in a cloning step (filled circle).";
    case "part":
      return "Part: a reusable building-block sequence (filled circle).";
    case "operation":
      return "Operation: a cloning step or transformation (rounded rectangle).";
    case "raw-sequence":
      return "Raw sequence: an unannotated input (filled circle).";
    case "source":
      return "Source: an external reference (Addgene, paper, etc) — dashed border.";
    default:
      return titleCase(kind);
  }
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(1, max - 1)) + "…";
}

function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// Re-export types for the bootstrap.
export type { ConstructDepNote };
