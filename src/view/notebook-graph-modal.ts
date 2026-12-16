import { viewAction } from "./view-action";
import { captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
/**
 * notebook-graph-modal.ts - Interactive force-directed Notebook Knowledge Graph.
 *
 * Wraps the pure ForceLayout engine from src/notebook-graph-live.ts in a
 * canvas-driven Obsidian Modal with pan/zoom, drag-fix, hover tooltips,
 * role filter chips, and node selection.
 *
 * Layout and motion behaviour:
 *   - Fixed modal size; no width/height jumps as the simulation settles.
 *   - 30 invisible warmup ticks before the first paint, so users never see
 *     the classic "explode then settle" artefact.
 *   - Eased fade-in on the canvas after warmup completes.
 *   - Animation auto-stops once the engine reports converged for 30
 *     consecutive frames; pointer events resume the loop.
 */
import { App, FuzzySuggestModal, TFile, setIcon, type EventRef } from "obsidian";
import {
  buildNotebookGraph,
  notebookNodeTitle,
  applyNotebookGraphPathChanges,
  type NotebookGraph,
  type NotebookGraphPathChange,
  type NotebookGraphNode,
  type NotebookNoteFact,
} from "../notebook-graph";
import {
  buildForceLayoutFromGraph,
  ForceLayout,
  middleTruncate,
  NeighborhoodFocus,
  roleColorToken,
  splitLabelForMiddleEllipsis,
  titleDisambiguators,
  type LiveEdge,
  type LiveNode,
  type PositionSnapshot,
  type SerializedForceLayout,
} from "../notebook-graph-live";
import { prefersReducedMotion } from "./ui-utils";
import { captureAndRestoreFocus } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import {
  WARMUP_TICKS,
  FADE_IN_MS,
  STABLE_FRAMES_NEEDED,
  STABILITY_THRESHOLD,
  INITIAL_ANIMATION_BUDGET_MS,
  REHEAT_ANIMATION_BUDGET_MS,
  graphAnimationShouldContinue,
  warmForceLayoutForInitialFit,
  warmForceLayoutForInitialFitInSlices,
} from "./force-layout-defaults";
// Surface the graph emitter in the modal so the
// user can hand-off the live notebook graph to Excalidraw without dropping
// into the command palette.
import { graphToExcalidraw, wrapForObsidian } from "../notebook-excalidraw";
import {
  isExcalidrawInstalled,
  openInExcalidraw,
} from "../excalidraw-plugin-bridge";
import { findUnusedVaultPath } from "../vault-names";
import { notify } from "../util/notify";
import {
  clampLabelRectX,
  clampLabelRectY,
  cullLabelsByDensity,
  rectOverlapsDisk,
  rectsOverlap,
  resolveLabelOverlaps,
  type LabelDensityNode,
  type OverlapCandidate,
  type LabelRect,
  graphWorldViewport,
  graphPointVisible,
  graphSegmentVisible,
  wrapGraphLabel,
  wrapGraphLabels,
} from "./graph-label-cull";
import { GraphInteractionKernel, type GraphSpatialItem } from "./graph-interaction-kernel";
import { computeLabelledGraphFit, type LabelledGraphPoint, type ReadableGraphFit } from "./graph-camera-fit";
import { openGraphNote } from "./graph-open-helpers";
import { openMolBioNote } from "./molbio-note-navigation";
import { canvasFont, invalidateCanvasFont } from "./canvas-font";
import { setCanvasFade, setCanvasPointer, setHoverCardVisible } from "./graph-surface-state";
import {
  createGraphWarningsDisclosure,
  type GraphWarningsDisclosure,
} from "./graph-warnings-disclosure";
import { graphIndex } from "../molbio-graph-index";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for layout persistence
// ────────────────────────────────────────────────────────────────────────────

/**
 * Minimal plugin shape the modal needs in order to persist layout snapshots.
 * Defined locally to avoid pulling main.ts into this view module.
 */
export interface NotebookGraphModalPlugin {
  settings: {
    notebookGraphLayout?: PersistedNotebookGraphLayout;
  };
  saveSettings: () => Promise<void>;
}

interface PersistedNotebookGraphLayout {
  positions: Record<string, { x: number; y: number; fixed: boolean }>;
  filters: { hiddenRoles: string[] };
  version: 1;
  savedAt: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/** how the one-line chip row gives way in a narrow pane. The secondary actions fold into "More" first (`fold`);
 *  when the roles alone are still wider than the row, the row is tight (`is-tight`): the nodes' counts go and the row
 *  wraps rather than clip a name (CSS). Before that, a row only a little too wide draws each role chip's marker,
 *  name and count closer (`is-snug`) and keeps the counts. Returns whether the actions are folded. */
export function settleChipRow(row: HTMLElement, containerWidth: number, fold: (folded: boolean) => void): boolean {
  row.classList.remove("is-tight", "is-snug");
  const wider = (): boolean => row.scrollWidth > row.clientWidth + 1;
  const narrow = containerWidth < 600 || wider();
  fold(narrow);
  if (narrow && wider()) row.classList.add("is-snug");
  if (narrow && wider()) row.classList.replace("is-snug", "is-tight");
  return narrow;
}

const NODE_RADIUS = 18;
const NODE_RADIUS_HOVER = 22;
/** the ring of canvas colour around each node, in screen pixels. */
const NODE_HALO = 3;
const HOVER_HIT_PADDING = 6;

// label cull/overlap thresholds. The density grid is in screen px,
// the overlap padding pads each label rect so we leave breathing room between
// adjacent labels.
const LABEL_DENSITY_CELL_PX = 100;
const LABEL_DENSITY_PER_CELL = 2;
const LABEL_MAX_UNPINNED = 28;
/** Above this node count the label pass enables density culling on top of
 * overlap resolution. Below it, the graph is sparse enough that overlap-only
 * is sufficient. */
const LABEL_DENSE_NODE_THRESHOLD = 14;
const LABEL_RECT_PAD_X = 8;
const LABEL_RECT_PAD_Y = 4;
/** Opacity of every edge at rest (one weight for all kinds): 3:1 or more
 *  against the ground in light and dark; full under high contrast. */
const EDGE_ALPHA = 0.7;
const EMPTY_CULLED: ReadonlySet<string> = new Set();

/** Zoom floor applied when the list jumps to a node, so the selected node is
 *  never drawn at a microscopic scale. */
const LIST_FOCUS_MIN_SCALE = 0.6;
const LIST_FOCUS_SCALE = 0.85;

/** A canvas label stays on one line up to this width (px), else wraps to two
 *  lines; only a single word wider than the cap is cut, at its end. */
const CANVAS_LABEL_LINE_PX = 180;
const CANVAS_LABEL_MAX_PX = 240;
/** Folder context under a repeated title in the list and hover card. */
const TITLE_CONTEXT_MAX_CHARS = 48;
/** Label-score boosts for the note that was active when the graph opened,
 *  its neighbours, and the most recently modified notes. */
const ACTIVE_NOTE_LABEL_BOOST = 900;
const ACTIVE_NEIGHBOR_LABEL_BOOST = 260;
const RECENT_LABEL_BOOST = 240;
const RECENT_LABEL_COUNT = 8;
/** Degree beyond this adds nothing, so a hub cannot outrank focus boosts. */
const LABEL_DEGREE_CAP = 40;
/** Gap between a node's edge and a label placed beside it, in screen px. */
const LABEL_SIDE_GAP_PX = 12;
/** Gap between a node's edge and a label above or below it: it clears the
 *  selection ring (NODE_RADIUS_HOVER + 6), so a click never touches a label. */
const LABEL_STACK_GAP_PX = 14;
/** The furthest a fit zooms in on a small graph whose names are all drawn. */
const LABELLED_FIT_MAX_SCALE = 2.5;

// Roles that render with a known CSS-variable accent. Anything outside this
// list deterministically maps to one of the palette slots based on role hash.
const ROLE_PALETTE = [
  "source",
  "protocol",
  "experiment",
  "construct",
  "primer",
  "protein",
  "analysis",
  "report",
  "trace",
  "artifact",
  "material",
  "evidence",
  "stock",
  "note",
  "project",
] as const;

/** Promote protocol notes arriving with the generic `source` role to `protocol`
 * so filters, list labels, and node colours stay consistent. */
export function graphWithProtocolRoles(graph: NotebookGraph): NotebookGraph {
  let changed = false;
  const nodes = graph.nodes.map((node) => {
    const protocol = node.role === "source" && (
      node.tags.some((tag) => tag.replace(/^#/, "").toLowerCase() === "protocol")
      || /(^|\/)protocols?\//i.test(node.path)
    );
    const title = notebookNodeTitle(node);
    if (!protocol && title === node.title) return node;
    changed = true;
    return { ...node, title, ...(protocol ? { role: "protocol" } : {}) };
  });
  return changed ? { ...graph, nodes } : graph;
}

const STATE_BORDER_DASH: Record<string, number[]> = {
  planned: [4, 3],
  active: [],
  running: [6, 2, 2, 2],
  review: [3, 3],
  complete: [],
  archived: [2, 2],
  // A note with no state draws a solid ring: a dash marks a state.
  unknown: [],
};

const STATE_OPACITY: Record<string, number> = {
  planned: 0.6,
  active: 1,
  running: 0.95,
  review: 0.95,
  complete: 1,
  archived: 0.55,
  unknown: 0.7,
};

function alphaBucket(alpha: number): number {
  return Math.round(Math.max(0, Math.min(1, alpha)) * 16) / 16;
}

/** Same id as `VIEW_TYPE_MOLECULAR_WORKBENCH`; importing the workbench view
 *  here would pull the whole workbench into the graph's module graph. */
const MOLECULAR_WORKBENCH_VIEW_TYPE = "molbio-molecular-workbench";

/**
 * The note the graph was opened from. The Molecular Workbench is a fileless
 * view, so `getActiveFile()` is null (or a stale note) while it has focus;
 * read the workbench's own plasmid first, as `resolveActivePlasmidFile` does.
 */
export function graphContextPath(app: App): string | null {
  const workspace = app.workspace as (App["workspace"] & {
    getMostRecentLeaf?: () => { view?: unknown } | null;
  }) | undefined;
  const view = workspace?.getMostRecentLeaf?.()?.view as {
    getViewType?: () => string;
    getCurrentFile?: () => TFile | null;
  } | undefined;
  if (view?.getViewType?.() === MOLECULAR_WORKBENCH_VIEW_TYPE) {
    const file = view.getCurrentFile?.();
    if (file && file.extension === "md") return file.path;
  }
  return workspace?.getActiveFile?.()?.path ?? null;
}

// Grayscale fallback palette for unknown roles. Every standard role token
// (`--molbio-color-experiment` ... `--molbio-color-note`) is defined inside
// the mono block in styles.css, so this fallback should rarely fire — only
// for custom roles outside the canonical 11 (e.g., a user-coined `research-meeting`
// role) or during the brief window before our CSS overrides apply. A chromatic
// fallback (red/orange/blue/etc.) is jarring under mono mode and during CSS
// race conditions, so we use grayscale.
//
// Dark extremes (#3a3a3a, #4a4a4a, #5a5a5a) render invisible on dark Obsidian
// (`--background-primary` ≈ #1e1e1e), so the palette is a mid-tone band
// (#7a–#aa) that reads on BOTH light and dark backgrounds. The palette stays
// achromatic so mono mode is unaffected.
const FALLBACK_HUES = [
  "#7a7a7a",
  "#828282",
  "#8a8a8a",
  "#929292",
  "#9a9a9a",
  "#a2a2a2",
  "#aaaaaa",
];

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single-instance guard. The Notebook Knowledge Graph modal is heavy to
 * construct (force layout + role indexing) and rapid double-invocation via
 * command palette or UI buttons can stack two modals. Hub-embed instances are
 * excluded because they never call `.open()` — the hub owns their lifecycle.
 */
let activeNotebookGraphModal: NotebookGraphModal | null = null;
/** Unique ids for the canvas label; the modal and a hub embed can coexist. */
let notebookGraphCanvasLabelSequence = 0;

/** A placed label that an edge runs under moves to the one of its own spots with the fewest edges
 *  under it, where that spot is clear of every dot and every other label. No label is dropped, none moves
 *  to more crossings, and a label no edge runs under stays put, so a resting graph does not change. */
export function labelsOffEdges(
  placed: ReadonlyArray<{ id: string; rect: LabelRect }>,
  candidates: ReadonlyArray<{ id: string; rect: LabelRect; alternates?: ReadonlyArray<LabelRect> }>,
  dots: ReadonlyArray<{ x: number; y: number; radius: number }>,
  segments: ReadonlyArray<readonly [number, number, number, number]>,
): Array<{ id: string; rect: LabelRect }> {
  const out = placed.map((p) => ({ ...p }));
  if (segments.length === 0) return out;
  const under = (rect: LabelRect): number => segments.reduce(
    (n, [ax, ay, bx, by]) => n + (graphSegmentVisible(ax, ay, bx, by, rect) ? 1 : 0), 0);
  const spotsOf = new Map(candidates.map((c) => [c.id, [c.rect, ...(c.alternates ?? [])]]));
  out.forEach((p, i) => {
    let least = under(p.rect);
    if (least === 0) return;
    for (const spot of spotsOf.get(p.id) ?? []) {
      if (dots.some((dot) => rectOverlapsDisk(spot, dot))) continue;
      if (out.some((q, j) => j !== i && rectsOverlap(spot, q.rect))) continue;
      const n = under(spot);
      if (n < least) { least = n; out[i] = { ...p, rect: spot }; }
    }
  });
  return out;
}

/** A node's outline, its fill mixed toward the text colour (a pale fill gets a darker edge). */
export function graphNodeEdge(fill: string, text: string): string {
  return `color-mix(in srgb, ${fill} 55%, ${text})`;
}

/** The edges a label keeps off, as world segments: at most 600, chosen by list position
 *  (every edge, or the overview's drawn third, thinned evenly past 600), in view. */
export function graphLabelEdges(
  edges: ReadonlyArray<{ source: string; target: string }>,
  at: ReadonlyMap<string, { x: number; y: number }>,
  overview: boolean,
  view: LabelRect,
): Array<[number, number, number, number]> {
  let step = Math.max(1, Math.ceil(edges.length / (overview ? 1800 : 600)));
  if (overview) step *= 3;
  const out: Array<[number, number, number, number]> = [];
  for (let i = 0; i < edges.length; i += step) {
    const a = at.get(edges[i].source), b = at.get(edges[i].target);
    if (a && b && graphSegmentVisible(a.x, a.y, b.x, b.y, view)) out.push([a.x, a.y, b.x, b.y]);
  }
  return out;
}

export class NotebookGraphModal extends MolBioModal {
  // facts / graph / layout are not `readonly`: `setData()` can swap the
  // resolved fact set in after the modal has already opened (skeleton-first
  // bootstrap). The mutation only happens inside the class — external callers
  // go through `setData()` rather than touching the fields directly.
  private facts: NotebookNoteFact[];
  private liveNotebookFacts: Map<string, NotebookNoteFact> | null = null;
  private graph!: NotebookGraph;
  private layout!: ForceLayout;
  private readonly plugin: NotebookGraphModalPlugin | null;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `onClose()` cannot touch the live
   * instance's state. */
  private suppressed = false;
  /**
   * True when the modal restored a saved layout from settings and applied it
   * before the first tick, skipping warmup ticks so saved positions stay undisturbed.
   */
  private restoredFromSnapshot = false;

  // DOM references built during onOpen.
  private rootEl!: HTMLDivElement;
  private chipRowEl: HTMLDivElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private listToggleBtnEl: HTMLButtonElement | null = null;
  /** The divider before "Show all", after the last role chip. */
  private showAllDividerEl: HTMLElement | null = null;
  private listPanelEl: HTMLDivElement | null = null;
  private listSearchInputEl: HTMLInputElement | null = null;
  private listSortSelectEl: HTMLSelectElement | null = null;
  private listItemsEl: HTMLUListElement | null = null;
  private legendEl: HTMLDivElement | null = null;
  private statsEl: HTMLDivElement | null = null;
  private canvasWrapEl: HTMLDivElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  /** List-panel state — toggled visibility, search filter, sort order. */
  private listPanelOpen = false;
  private listSearchQuery = "";
  private listSortBy: "title" | "degree" | "role" = "title";
  private listRenderGeneration = 0;
  /** Persistently selected node (list jump or node click). Drawn with an
   *  accent ring and an emphasized label until Esc or a background click. */
  private selectedNodeId: string | null = null;
  private selectedNodeDetailEl: HTMLDivElement | null = null;
  /** True while the camera re-fits every frame as a fresh layout settles.
   *  Cleared once the loop stops or the user moves the camera. */
  private autoFitActive = false;
  /** Visually hidden accessible name for the canvas (aria-labelledby). */
  private canvasLabelEl: HTMLSpanElement | null = null;
  private warningsDisclosure: GraphWarningsDisclosure | null = null;
  private cssChangeRef: EventRef | null = null;
  /**
   * Visually-hidden live region for screen-reader announcements.
   * Force-directed canvases are inherently visual; without this region a SR
   * user has no way to know the graph loaded, what it contains, or that a
   * filter chip just hid 30 nodes. Updates fire only on state changes (load,
   * filter toggle, selection) — never per frame.
   */
  private srRegionEl: HTMLDivElement | null = null;
  /** Last announcement text — guards against duplicate textContent writes that
   * would otherwise re-trigger SRs without semantic change. */
  private lastSrAnnouncement = "";

  // The shared kernel owns camera, input, hit-test and frame state.
  private readonly interactionKernel = new GraphInteractionKernel<LiveNode>();
  private get cameraX(): number { return this.interactionKernel.camera.x; }
  private set cameraX(value: number) {
    this.interactionKernel.setCamera({ ...this.interactionKernel.camera, x: value });
  }
  private get cameraY(): number { return this.interactionKernel.camera.y; }
  private set cameraY(value: number) {
    this.interactionKernel.setCamera({ ...this.interactionKernel.camera, y: value });
  }
  private get cameraScale(): number { return this.interactionKernel.camera.scale; }
  private set cameraScale(value: number) {
    this.interactionKernel.setCamera({ ...this.interactionKernel.camera, scale: value });
  }

  // Interaction state.
  private get isPanning(): boolean { return this.interactionKernel.isPanning; }
  private draggingNodeId: string | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  /** screen-pixel position where the current pointer gesture started. */
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  /** true once the drag has crossed the 3-px threshold and the node is
   * pinned. Stationary clicks never flip this flag, so they leave the node
   * un-fixed. Reset in onPointerUp. */
  private dragPinned = false;
  /** Consume the browser click dispatched after a moved pointer gesture. */
  private suppressClickAfterPointerGesture = false;
  private hoverNodeId: string | null = null;
  /** per-frame transient hover state for edge proximity. */
  private hoverEdgeKey: string | null = null;
  /** Dims everything outside the hovered (else selected) node's
   *  neighbourhood. Updated in paint(); allocates nothing per frame. */
  private readonly neighborhoodFocus = new NeighborhoodFocus();
  /** Wrapped canvas label lines per font and title, so a frame does not
   *  rebuild them. Bounded by the number of distinct titles. */
  private readonly canvasLabelCache = new Map<string, string[]>();
  private readonly labelWidthCache = new Map<string, Map<string, number>>();
  private nodeDegreeCache: { layout: ForceLayout; filtered: ReadonlySet<string>; degrees: Map<string, number> } | null = null;
  private labelBoostCache: { layout: ForceLayout; boosts: ReadonlyMap<string, number> } | null = null;
  /** The layout's edge list, copied once per layout instead of per frame. */
  private edgeListCache: { layout: ForceLayout; count: number; edges: readonly LiveEdge[] } | null = null;
  private labelLayer: HTMLCanvasElement | null = null;
  private labelLayerKey = "";
  private labelLayerLayout: ForceLayout | null = null;
  private labelLayerColors: ResolvedThemeColors | null = null;
  private positionGeneration = 0;
  private lastPositionMapCache: { layout: ForceLayout; generation: number; map: Map<string, PositionSnapshot> } | null = null;
  private spatialIndexState: { layout: ForceLayout; generation: number; filtered: ReadonlySet<string> } | null = null;
  private labelPlacementCache: {
    key: string;
    layout: ForceLayout;
    filtered: ReadonlySet<string>;
    placed: Array<{ id: string; rect: LabelRect }>;
    placedIds: Set<string>;
    labels: Map<string, { lines: string[]; width: number; hasSpots: boolean }>;
    obstacles: Array<{ x: number; y: number; radius: number }>;
    originX: number;
    originY: number;
    restRadius: number;
    labelFont: string;
    lineHeight: number;
  } | null = null;
  private hoverCardNodeId: string | null = null;
  private hoverCardLayout: ForceLayout | null = null;
  private hoverCardFiltered: ReadonlySet<string> | null = null;
  private hoverCardSize: { width: number; height: number } | null = null;
  /** Folder context for titles that repeat among the visible nodes, keyed
   *  to the graph and filtered set it was computed from. */
  private titleContextCache: {
    graph: NotebookGraph;
    filtered: ReadonlySet<string>;
    contexts: Map<string, string>;
  } | null = null;
  /** edge currently shown in the inspector. Cleared when the user
   * clicks empty canvas or selects a different edge. */
  private selectedEdge: { source: string; target: string; kind?: string; label?: string } | null = null;
  /** The open Edges list; it closes with the graph. */
  private edgeSuggester: EdgeSuggestModal | null = null;
  /** inspector panel DOM, lazily created on first edge click. */
  private edgeDetailEl: HTMLDivElement | null = null;

  // Animation loop state.
  private lastFrameTime = 0;
  private warmupRemaining = WARMUP_TICKS;
  private stableStreak = 0;
  private firstPaintAt = 0;
  private animationDeadline = 0;
  /** Large layout ticks yield between batches; serialize them with paints. */
  private largeTickInFlight = false;
  private largeTickResumeRequested = false;
  private largeTickGeneration = 0;
  /** Node gestures pause an active settle loop without reheating the layout. */
  private animationPausedByNodeGesture = false;
  /** Resolved CSS-variable colors, refreshed on theme changes. */
  private themeColors: ResolvedThemeColors | null = null;

  // Filter state.
  // availableRoles is writable: setData() re-derives roles from the new fact
  // set (length mutation already happens via push).
  private availableRoles: string[] = [];
  private readonly hiddenRoles = new Set<string>();
  private filteredNodeIds = new Set<string>();

  // Resize observer for DPR-safe canvas sizing.
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;

  // overlay shown over the canvas when all role chips are hidden
  // but the graph has nodes. Cleared alongside canvasWrapEl on every remount.
  private filteredEmptyOverlayEl: HTMLDivElement | null = null;
  // ResizeObserver watching the chip row; collapses 4 secondary
  // chips into an overflow <select> at container width < 600 px.
  private chipRowResizeObserver: ResizeObserver | null = null;
  /** Re-decides which toolbar buttons fold into "More" after its content changes. */
  private refitChipRow: (() => void) | null = null;
  // debounce timer for the list-panel search input so rapid
  // keystrokes do not rebuild the <ul> on every frame.
  private filterDebounceTimer: number | null = null;

  // Hub-embed mode (see ConstructDepsModal).
  // When true the modal mounts into a host container supplied by the
  // Visualize hub and skips the modal-frame chrome.
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  // When true, `onOpen()` renders a centered loading
  // skeleton and skips the heavy `mountGraph` build until `setData()` is
  // called by the bootstrap. Lets click → modal-frame transitions feel
  // instant even when the vault fact scan + graph build cost hundreds of
  // ms on larger notebooks.
  private pendingData = false;
  private readonly liveVaultRefresh: boolean;
  private stopLiveVaultRefresh: (() => void) | null = null;
  private liveRefreshGeneration = 0;

  constructor(
    app: App,
    facts: readonly NotebookNoteFact[],
    plugin: NotebookGraphModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement; pendingData?: boolean; liveVaultRefresh?: boolean; initialGraph?: NotebookGraph | null } = {},
  ) {
    super(app, { title: "Notebook knowledge graph" });
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
    this.plugin = plugin;
    this.facts = [...facts];
    this.pendingData = options.pendingData === true;
    this.liveVaultRefresh = options.liveVaultRefresh === true;
    // Single-instance guard (modal-mode only; hub embeds are owned by the
    // hub's tab lifecycle). If a Notebook Graph modal is already open, mark
    // this construction as suppressed so open() / onClose() short-circuit.
    if (!this.hubEmbed && activeNotebookGraphModal && !activeNotebookGraphModal.suppressed) {
      this.suppressed = true;
      return;
    }
    if (options.initialGraph) this.setGraphModel(options.initialGraph);
    else this.rebuildGraphAndRoles();
    // Hidden-role state must be restored before recomputeFilteredNodes() so
    // the very first paint reflects the user's saved chip selection.
    this.restoreFromSettings();
    this.recomputeFilteredNodes();
  }

  /**
   * Shared graph + layout + role-discovery work for
   * both the initial constructor build and the deferred `setData()` build
   * after a skeleton open. Returns nothing — mutates `this.graph`,
   * `this.layout`, `this.availableRoles` in place.
   */
  private rebuildGraphAndRoles(): void {
    this.setGraphModel(buildNotebookGraph(this.facts));
  }

  private setGraphModel(graph: NotebookGraph): void {
    this.canvasLabelCache.clear();
    this.labelWidthCache.clear();
    this.edgeListCache = null;
    this.labelLayerKey = "";
    this.labelPlacementCache = null;
    this.lastPositionMapCache = null;
    this.spatialIndexState = null;
    this.hoverCardNodeId = null;
    this.hoverCardLayout = null;
    this.hoverCardFiltered = null;
    this.hoverCardSize = null;
    this.positionGeneration += 1;
    this.graph = graphWithProtocolRoles(graph);
    this.layout = buildForceLayoutFromGraph(this.graph, graph.nodes.length > 300 ? { gridCellSize: 180 } : undefined);
    this.nodeDegreeCache = null;
    this.labelBoostCache = null;
    this.titleContextCache = null;
    const seenRoles = new Set<string>();
    this.availableRoles = [];
    for (const node of this.graph.nodes) {
      if (!seenRoles.has(node.role)) {
        seenRoles.add(node.role);
        this.availableRoles.push(node.role);
      }
    }
    this.availableRoles.sort((a, b) => a.localeCompare(b));
  }

  open(): void {
    if (this.suppressed) return;
    activeNotebookGraphModal = this;
    super.open();
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      return;
    }
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-notebook-graph-modal");
    if (this.pendingData) {
      // Skeleton-first open. The bootstrap will
      // call `setData()` once the vault fact scan resolves; defer the
      // heavy mountGraph (force layout + canvas + warmup ticks) until
      // then so the first paint after click is a centered spinner.
      this.renderSkeletonInto(contentEl);
      this.startLiveVaultRefresh();
      return;
    }
    this.mountGraph(contentEl);
    this.startLiveVaultRefresh();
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
    host.addClass("molbio-notebook-graph-modal");
    const wrap = host.createDiv({
      cls: "molbio-notebook-graph-skeleton",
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
   * mount path rather than attempting to refresh stale DOM references.
   */
  public setSkeleton(): void {
    if (this.hubEmbed) return;
    this.interactionKernel.dispose();
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    // Stop any animation loop / observers from a prior mount so the
    // skeleton state has a clean slate.
    this.stopAnimation();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.chipRowResizeObserver?.disconnect();
    this.chipRowResizeObserver = null;
    if (this.filterDebounceTimer !== null) {
      window.clearTimeout(this.filterDebounceTimer);
      this.filterDebounceTimer = null;
    }
    // Drop DOM references built during the previous mount so setData's
    // mountGraph rebuilds them cleanly.
    this.canvasEl = null;
    this.canvasWrapEl = null;
    this.filteredEmptyOverlayEl = null;
    this.chipRowEl = null;
    this.showAllDividerEl = null;
    this.statsEl = null;
    this.legendEl = null;
    this.hoverCardEl = null;
    this.selectedNodeDetailEl = null;
    this.listPanelEl = null;
    this.listItemsEl = null;
    this.renderSkeletonInto(host);
  }

  /**
   * Render an error state inside the modal body with an optional retry.
   * Used by the bootstrap when the initial vault fact scan throws.
   */
  public setError(err: unknown, retry?: () => void): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    this.stopAnimation();
    host.empty();
    host.addClass("molbio-notebook-graph-modal");
    const message = err instanceof Error ? err.message : String(err ?? "unknown error");
    const wrap = host.createDiv({
      cls: "molbio-notebook-graph-error",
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
   * Hand the resolved facts to the modal. When the modal was opened in
   * skeleton mode (`pendingData = true`), this rebuilds the graph +
   * layout from the new facts, restores any persisted positions, and
   * performs the deferred mountGraph. Safe to call multiple times. Empty
   * `facts` is allowed — the modal will fall through to its existing
   * empty-state copy.
   */
  public setData(facts: readonly NotebookNoteFact[]): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.facts = [...facts];
    const graph = buildNotebookGraph(this.facts);
    if (this.pendingData) {
      this.setGraphModel(graph);
      // Re-apply persisted positions / hidden-role filters now that the
      // layout has real node ids to anchor them to. Skipped on the
      // constructor path because the layout was empty at that point.
      this.restoreFromSettings();
      this.recomputeFilteredNodes();
      this.pendingData = false;
      host.empty();
      host.addClass("molbio-notebook-graph-modal");
      this.mountGraph(host);
      return;
    }
    this.refreshMountedGraph(graph);
  }

  /** Replace vault data without replacing the mounted interaction shell. */
  public setGraph(graph: NotebookGraph | null): void {
    const next = graph ?? buildNotebookGraph([]);
    if (this.pendingData) {
      const host = this.hubMounted && this.hubHost ? this.hubHost : this.contentEl;
      if (!host) return;
      this.setGraphModel(next);
      this.restoreFromSettings();
      this.recomputeFilteredNodes();
      this.pendingData = false;
      host.empty();
      host.addClass("molbio-notebook-graph-modal");
      this.mountGraph(host);
      return;
    }
    this.refreshMountedGraph(next);
  }

  private startLiveVaultRefresh(): void {
    if (!this.liveVaultRefresh || this.stopLiveVaultRefresh) return;
    const generation = ++this.liveRefreshGeneration;
    void graphIndex.getOrInit(this.app).then((facts) => {
      if (generation !== this.liveRefreshGeneration) return;
      // Bind/reset the singleton before subscribing: getOrInit's cross-App
      // guard clears old-App subscribers as part of the reset.
      let delivered = false;
      const stop = graphIndex.subscribeNotebookDeltas(this.app, (update) => {
        if (generation !== this.liveRefreshGeneration) return;
        delivered = true;
        if (update.kind === "reset") {
          this.liveNotebookFacts = new Map(update.facts.map((fact) => [fact.path, fact]));
          this.setGraph(update.facts.length ? buildNotebookGraph(update.facts) : null);
        } else if (update.kind === "graph") {
          this.liveNotebookFacts = null;
          this.setGraph(update.graph);
        } else {
          this.applyLiveGraphChanges(update.changes);
        }
      });
      if (!stop) {
        // A different App reset the singleton between getOrInit resolving and
        // this continuation. Fail into the existing visible retry state rather
        // than binding to foreign data or starting an unbounded App tug-of-war.
        throw new Error("Notebook graph data source changed while opening.");
      }
      this.stopLiveVaultRefresh = stop;
      // Dirty-during-build results are returned to the caller but deliberately
      // omitted from the cache. Use that coherent result until its follow-up
      // rebuild publishes; a warm cache was already replayed by subscribe().
      if (!delivered) this.setGraph(facts.notebookGraph);
    }).catch((error) => {
      if (generation !== this.liveRefreshGeneration) return;
      if (this.pendingData) {
        this.setError(error, () => {
          this.stopLiveRefresh();
          this.startLiveVaultRefresh();
        });
      } else {
        console.warn("[molbio] notebook graph refresh failed:", error);
      }
    });
  }

  private stopLiveRefresh(): void {
    this.liveRefreshGeneration += 1;
    this.stopLiveVaultRefresh?.();
    this.stopLiveVaultRefresh = null;
    this.liveNotebookFacts = null;
  }

  private applyLiveGraphChanges(changes: readonly NotebookGraphPathChange[]): void {
    if (!this.liveNotebookFacts || changes.length === 0) return;
    for (const change of changes) {
      if (change.next) this.liveNotebookFacts.set(change.path, change.next);
      else this.liveNotebookFacts.delete(change.path);
    }
    const graph = applyNotebookGraphPathChanges(this.graph, this.liveNotebookFacts, changes);
    if (!graph) {
      this.setGraph(buildNotebookGraph([...this.liveNotebookFacts.values()]));
      return;
    }
    this.refreshMountedGraph(graph, true);
  }

  private refreshMountedGraph(graph: NotebookGraph, incremental = false): void {
    graph = graphWithProtocolRoles(graph);
    if (!this.canvasEl) {
      const host = this.hubMounted && this.hubHost ? this.hubHost : this.contentEl;
      if (!host) return;
      this.setGraphModel(graph);
      this.recomputeFilteredNodes();
      host.empty();
      host.addClass("molbio-notebook-graph-modal");
      this.mountGraph(host);
      return;
    }

    const active = this.canvasEl.ownerDocument.activeElement as HTMLElement | null;
    const inspectorButtons = this.edgeDetailEl
      ? Array.from(this.edgeDetailEl.querySelectorAll<HTMLButtonElement>("button"))
      : [];
    const inspectorFocusIndex = active && this.edgeDetailEl?.contains(active)
      ? inspectorButtons.indexOf(active.closest("button") as HTMLButtonElement)
      : -1;
    this.autoFitActive = false;
    const positions = incremental ? [] : this.layout.snapshot();
    const selected = this.selectedEdge;
    this.stopAnimation();
    if (incremental) {
      this.autoFitActive = false;
      this.patchMountedLayout(graph);
    } else {
      this.setGraphModel(graph);
      this.layout.applySerializedLayout({ version: 1, nodes: positions });
      this.positionGeneration += 1;
      this.restoredFromSnapshot = positions.length > 0;
    }
    if (selected && !this.layout.getEdges().some((edge) =>
      edge.source === selected.source && edge.target === selected.target
      && edge.kind === selected.kind && edge.label === selected.label)) {
      this.clearEdgeSelection(false);
    }
    if (this.hoverNodeId) {
      this.hoverNodeId = null;
      if (this.hoverCardEl) setHoverCardVisible(this.hoverCardEl, false);
      if (this.canvasEl) setCanvasPointer(this.canvasEl, false);
    }
    if (this.selectedNodeId && !this.layout.getNode(this.selectedNodeId)) this.selectedNodeId = null;
    this.syncRoleChips();
    this.recomputeFilteredNodes(false);
    this.refreshChips();
    this.refreshStats();
    this.refreshCanvasAriaLabel();
    // The roles' counts (a role going from 9 to 10 nodes) are final here; the list's count fits the toolbar again.
    this.refreshListAfterFilterChange();
    if (this.selectedEdge) {
      this.renderEdgeInspector();
      if (inspectorFocusIndex >= 0) {
        const replacement = this.edgeDetailEl
          ?.querySelectorAll<HTMLButtonElement>("button")[inspectorFocusIndex];
        (replacement ?? (this.listPanelOpen ? this.listSearchInputEl : this.canvasEl))
          ?.focus({ preventScroll: true });
      }
    } else if (inspectorFocusIndex >= 0) {
      (this.listPanelOpen ? this.listSearchInputEl : this.canvasEl)?.focus({ preventScroll: true });
    }
    this.stableStreak = incremental ? STABLE_FRAMES_NEEDED : 0;
    this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
    this.animationDeadline = performance.now() + REHEAT_ANIMATION_BUDGET_MS;
    if (incremental) this.requestStaticPaint();
    else this.requestPaint();
  }

  private patchMountedLayout(graph: NotebookGraph): void {
    const oldNodes = new Map(this.graph.nodes.map((node) => [node.id, node]));
    const nextNodes = new Map(graph.nodes.map((node) => [node.id, node]));
    this.layout.removeNodes(new Set([...oldNodes.keys()].filter((id) => !nextNodes.has(id))));
    const oldEdges = new Set(graph.relations.map((edge) =>
      `${edge.fromPath}\u0000${edge.toPath}\u0000${edge.kind}\u0000${edge.label}`));
    const oldPaths = new Map(this.graph.nodes.map((node) => [node.id, node.path]));
    this.layout.removeEdges((edge) => !oldEdges.has(
      `${oldPaths.get(edge.source)}\u0000${oldPaths.get(edge.target)}\u0000${edge.kind}\u0000${edge.label}`));
    const additions = graph.nodes.filter((node) => JSON.stringify(oldNodes.get(node.id)) !== JSON.stringify(node));
    this.layout.addNodes(additions);
    const pathToId = new Map(graph.nodes.map((node) => [node.path, node.id]));
    const layoutEdges = new Set(this.layout.getEdges().map((edge) =>
      `${edge.source}\u0000${edge.target}\u0000${edge.kind}\u0000${edge.label}`));
    this.layout.addEdges(graph.relations.filter((edge) => !layoutEdges.has(
      `${pathToId.get(edge.fromPath)}\u0000${pathToId.get(edge.toPath)}\u0000${edge.kind}\u0000${edge.label}`))
      .map((edge) => ({ source: pathToId.get(edge.fromPath) ?? "", target: pathToId.get(edge.toPath) ?? "",
        kind: edge.kind, label: edge.label })));
    for (const node of additions) {
      if (oldNodes.has(node.id)) continue;
      const neighbors = [...this.layout.neighbors(node.id)]
        .map((id) => this.layout.getNode(id)).filter((item): item is LiveNode => !!item && oldNodes.has(item.id));
      if (neighbors.length === 0) continue;
      const x = neighbors.reduce((sum, item) => sum + item.x, 0) / neighbors.length;
      const y = neighbors.reduce((sum, item) => sum + item.y, 0) / neighbors.length;
      this.layout.moveNode(node.id, x + 24, y + 24);
    }
    this.graph = graph;
    this.availableRoles = [...new Set(graph.nodes.map((node) => node.role))].sort((a, b) => a.localeCompare(b));
    this.canvasLabelCache.clear();
    this.labelWidthCache.clear();
    this.edgeListCache = null;
    this.labelLayerKey = "";
    this.labelPlacementCache = null;
    this.lastPositionMapCache = null;
    this.spatialIndexState = null;
    this.hoverCardNodeId = null;
    this.hoverCardSize = null;
    this.positionGeneration += 1;
    this.nodeDegreeCache = null;
    this.labelBoostCache = null;
  }

  /** Mount the graph UI into a hub-supplied container. */
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-notebook-graph-modal");
    host.addClass("molbio-visualize-hub-tab-knowledge");
    this.mountGraph(host);
    this.hubMounted = true;
    this.startLiveVaultRefresh();
  }

  /** Mirrors `onClose` teardown for hub-driven tab swaps. Idempotent. */
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    this.edgeSuggester?.close();
    this.listRenderGeneration += 1;
    this.stopLiveRefresh();
    void this.persistToSettings();
    this.interactionKernel.dispose();
    this.canvasLabelCache.clear();
    this.labelWidthCache.clear();
    this.edgeListCache = null;
    this.nodeDegreeCache = null;
    this.labelBoostCache = null;
    this.titleContextCache = null;
    this.labelLayer = null;
    this.labelLayerLayout = null;
    this.labelLayerColors = null;
    this.labelPlacementCache = null;
    this.lastPositionMapCache = null;
    this.spatialIndexState = null;
    this.hoverCardNodeId = null;
    this.hoverCardLayout = null;
    this.hoverCardFiltered = null;
    this.hoverCardSize = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.chipRowResizeObserver?.disconnect();
    this.chipRowResizeObserver = null;
    if (this.filterDebounceTimer !== null) {
      window.clearTimeout(this.filterDebounceTimer);
      this.filterDebounceTimer = null;
    }
    this.filteredEmptyOverlayEl = null;
    this.detachCssChangeListener();
    this.selectedNodeId = null;
    this.selectedNodeDetailEl = null;
    this.autoFitActive = false;
    this.warningsDisclosure = null;
    this.canvasLabelEl = null;
    this.srRegionEl = null;
    this.lastSrAnnouncement = "";
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-notebook-graph-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-knowledge");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  private mountGraph(container: HTMLElement): void {
    this.rootEl = container.createDiv({ cls: "molbio-notebook-graph-root" });

    // Mount the screen-reader live region as the very first child of the root
    // so AT users hear the graph state before any visual chrome.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-offscreen-live-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    if (this.graph.nodes.length === 0) {
      this.renderEmptyState();
      return;
    }

    this.renderHeader();
    this.renderCanvas();
    this.renderLegend();
    this.attachInteractions();
    void this.startWarmupAndAnimation();
    this.announceGraphLoaded();

    // Focus the canvas so wheel/zoom and keyboard pan land immediately. Run on
    // the next microtask so Obsidian's modal layout settles before we steal
    // focus — avoids a visible jump.
    if (this.canvasEl) {
      this.canvasEl.tabIndex = 0;
      const target = this.canvasEl;
      // Embedded loading must retain the hub's keyboard tab focus. The
      // standalone graph still starts on its keyboard-accessible canvas.
      if (!this.hubEmbed) {
        queueMicrotask(() => {
          if (target.isConnected) target.focus({ preventScroll: true });
        });
      }
    }

    // Mod+L toggles the tab-traversable node list. Cmd on macOS,
    // Ctrl elsewhere — Obsidian's `scope.register` handles the platform map.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });
  }

  onClose(): void {
    if (this.suppressed) return;
    if (this.hubEmbed) return; // Teardown is via destroyEmbed
    this.edgeSuggester?.close();
    this.listRenderGeneration += 1;
    this.stopLiveRefresh();
    super.onClose();
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeNotebookGraphModal === this) {
      activeNotebookGraphModal = null;
    }
    // Persist the curated layout *before* tearing down the simulation so the
    // engine still has live node positions to read.
    void this.persistToSettings();
    this.interactionKernel.dispose();
    this.canvasLabelCache.clear();
    this.labelWidthCache.clear();
    this.edgeListCache = null;
    this.nodeDegreeCache = null;
    this.labelBoostCache = null;
    this.titleContextCache = null;
    this.labelLayer = null;
    this.labelLayerLayout = null;
    this.labelLayerColors = null;
    this.labelPlacementCache = null;
    this.lastPositionMapCache = null;
    this.spatialIndexState = null;
    this.hoverCardNodeId = null;
    this.hoverCardLayout = null;
    this.hoverCardFiltered = null;
    this.hoverCardSize = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.chipRowResizeObserver?.disconnect();
    this.chipRowResizeObserver = null;
    if (this.filterDebounceTimer !== null) {
      window.clearTimeout(this.filterDebounceTimer);
      this.filterDebounceTimer = null;
    }
    this.filteredEmptyOverlayEl = null;
    this.detachCssChangeListener();
    this.selectedNodeId = null;
    this.selectedNodeDetailEl = null;
    this.autoFitActive = false;
    this.warningsDisclosure = null;
    this.canvasLabelEl = null;
    this.srRegionEl = null;
    this.lastSrAnnouncement = "";
    this.contentEl.empty();
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM construction
  // ──────────────────────────────────────────────────────────────────────

  private renderEmptyState(): void {
    const wrap = this.rootEl.createDiv({ cls: "molbio-modal-empty-state" });
    const icon = wrap.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(icon, "git-branch");
    wrap.createEl("p", {
      text: "No connections in your notebook graph.",
      cls: "molbio-modal-empty-state-title",
    });
    wrap.createEl("p", {
      text:
        "This view maps how your notes refer to each other. When a note names another " +
        "in its properties, such as a plasmid and the note it came from, both appear here.",
      cls: "molbio-modal-empty-state-desc",
    });
    wrap.createEl("p", {
      text: "Tip: open Notebook and add a parent or source link to any row.",
      cls: "molbio-modal-empty-state-desc",
    });
  }

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-notebook-graph-header" });

    // Stats text and the warnings disclosure share one row. The disclosure
    // list opens as a dropdown anchored to this row, so opening it never
    // resizes the canvas below.
    const statsRow = header.createDiv({ cls: "molbio-notebook-graph-stats-row" });
    const stats = statsRow.createDiv({ cls: "molbio-notebook-graph-stats" });
    this.statsEl = stats;
    this.warningsDisclosure = createGraphWarningsDisclosure(statsRow, {
      cls: "molbio-notebook-graph-warnings",
      // Every notebook-graph warning is a link to a note that does not exist.
      summary: (count) => `${count.toLocaleString()} missing link${count === 1 ? "" : "s"}`,
      announce: (count) => `Notebook graph has ${count.toLocaleString()} missing link${count === 1 ? "" : "s"}.`,
    });
    this.refreshStats();

    const chipRow = header.createDiv({
      cls: "molbio-notebook-graph-chips",
      attr: { role: "group", "aria-label": "Filter graph by role" },
    });
    this.chipRowEl = chipRow;

    // The role chips are the toggles and the key. "Show all" is not a chip:
    // a text button after a divider at the end of the roles, enabled only
    // while a role is hidden.
    // a caption says the chips are filters ("Show"), not only a key to the colours.
    chipRow.createSpan({ cls: "molbio-notebook-graph-chips-label", text: "Show" });
    for (const role of this.availableRoles) this.addRoleChip(chipRow, role);
    this.showAllDividerEl = chipRow.createSpan({ cls: "molbio-notebook-graph-show-all-divider", attr: { "aria-hidden": "true" } });
    const allChip = this.makeChip(chipRow, {
      label: "Show all",
      key: "__all",
      description: "Show every role",
    });
    allChip.removeAttribute("aria-pressed");
    allChip.addClass("molbio-notebook-graph-show-all");
    allChip.addEventListener("click", () => {
      if (allChip.getAttribute("aria-disabled") === "true") return;
      this.hiddenRoles.clear();
      this.recomputeFilteredNodes();
      this.refreshChips();
      // An idle "Show all" is not drawn (CSS), so focus moves to the first role.
      if (allChip.ownerDocument.activeElement === allChip) {
        chipRow.querySelector<HTMLElement>('.molbio-notebook-graph-chip[data-role]:not([data-role="__all"])')?.focus({ preventScroll: true });
      }
      this.refreshStats();
      this.refreshCanvasAriaLabel();
      this.announceFilterChanged();
      this.refreshListAfterFilterChange();
      // The camera stays; a role shows or hides in place.
      this.autoFitActive = false;
      this.stopAnimation();
      this.requestStaticPaint();
    });

    // List-nodes toggle. Force-directed canvases are inherently visual;
    // tab-traversable list gives keyboard / SR users a deterministic jump-table.
    const listToggle = chipRow.createEl("button", {
      cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-graph-list-toggle",
      attr: {
        type: "button",
        "aria-label": "Toggle node list",
        "aria-description": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "data-full-text": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "aria-expanded": "false",
        "aria-controls": "molbio-notebook-graph-list-panel",
      },
    });
    const listIcon = listToggle.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-graph-list-toggle-icon" });
    setIcon(listIcon, "list");
    listToggle.createSpan({
      text: `Nodes (${this.filteredNodeIds.size})`,
      cls: "molbio-graph-list-toggle-label",
      // the count keeps the room of its largest value (the whole graph), so a role click that shortens it does not move the toolbar.
      attr: { "data-reserve": this.nodesCountReserve() },
    });
    listToggle.addEventListener("click", () => this.toggleListPanel());
    this.listToggleBtnEl = listToggle;

    // cross-modal jump → Connections Center. Surfaces the
    // unified 5-lens view (lineage / construction / similarity / provenance /
    // notebook graph) for the user's currently-active note. Piggy-backs on
    // the command-palette entry so we don't import the modal here. Shares the
    // chip class so it matches the row's rhythm, but uses a `share-2` icon
    // and its own modifier class so it reads
    // as a navigation chip distinct from the role-filter toggles.
    // Hidden in hubEmbed mode since Connections is a sibling tab.
    if (!this.hubEmbed) {
      const connectionsChip = chipRow.createEl("button", {
        cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-notebook-graph-connections",
        attr: {
          type: "button",
          "aria-label": "Open Connections Center",
          "aria-description": "Switch to the unified 5-lens connections view for the selected node",
          "data-full-text": "Switch to the unified 5-lens connections view for the selected node",
        },
      });
      const connectionsIcon = connectionsChip.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-notebook-graph-connections-icon" });
      setIcon(connectionsIcon, "share-2");
      connectionsChip.createSpan({ text: "Connections" });
      connectionsChip.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:open-connections-center")) {
          this.close();
          return;
        }
        if (commands?.executeCommandById?.("open-connections-center")) {
          this.close();
          return;
        }
        notify.openFailed("Connections Center");
      });
    }

    // Reset button — clears the saved snapshot and re-runs the simulation
    // from scratch. Re-uses the existing chip class so it matches the row's
    // visual rhythm, but pairs a refresh icon with a subtly muted appearance
    // so it reads as a meta-action distinct
    // from the role filter chips it sits beside.
    const reset = chipRow.createEl("button", {
      cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-notebook-graph-reset",
      attr: {
        type: "button",
        "aria-label": "Reset notebook graph layout",
        "aria-description": "Discard saved positions and re-run the force simulation",
        "data-full-text": "Discard saved positions and re-run the force simulation",
      },
    });
    const resetIcon = reset.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-notebook-graph-reset-icon" });
    setIcon(resetIcon, "rotate-ccw");
    reset.createSpan({ text: "Reset" });
    reset.addEventListener("click", () => this.resetLayout());
    this.resetBtnEl = reset;

    // Excalidraw export chip. Mirrors the pattern
    // pioneered by connections-center-modal.ts (`Export → Excalidraw`): same
    // chip class for layout consistency, an `image-down` lucide icon, and an
    // is-loading state during the async vault write that flips the icon to
    // `loader-2` and disables the button so re-clicks are no-ops.
    const exportChip = chipRow.createEl("button", {
      cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-notebook-graph-export",
      attr: {
        type: "button",
        "aria-label": "Export notebook graph to Excalidraw",
        "aria-description": "Export the notebook graph as an Excalidraw scene",
        "data-full-text": "Export the notebook graph as an Excalidraw scene",
      },
    });
    const exportIcon = exportChip.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-notebook-graph-export-icon" });
    setIcon(exportIcon, "image-down");
    exportChip.createSpan({ text: "Export" });
    exportChip.addEventListener("click", viewAction("Export notebook graph", () => this.exportToExcalidraw(exportChip, exportIcon)));

    // Cross-modal jump to the Operation Sankey for the
    // same lineage data. Mirrors the provenance-timeline-modal pattern:
    // piggy-backs on the command palette so we don't need
    // to import the Sankey modal here. Plugin-id prefix first, bare id
    // fallback (Obsidian normalises both), Notice as last resort.
    // Hidden in hubEmbed mode since Flow (Sankey) is a sibling tab.
    if (!this.hubEmbed) {
      const sankeyChip = chipRow.createEl("button", {
        cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-notebook-graph-sankey",
        attr: {
          type: "button",
          "aria-label": "View operation Sankey for this lineage",
          "aria-description": "Open the Operation Sankey diagram for this lineage",
          "data-full-text": "Open the Operation Sankey diagram for this lineage",
        },
      });
      const sankeyIcon = sankeyChip.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-notebook-graph-sankey-icon" });
      setIcon(sankeyIcon, "git-branch");
      sankeyChip.createSpan({ text: "Sankey" });
      sankeyChip.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:sankey-operations")) {
          this.close();
          return;
        }
        if (commands?.executeCommandById?.("sankey-operations")) {
          this.close();
          return;
        }
        notify.openFailed("the Operation Sankey command");
      });
    }

    // keyboard-accessible edge inspector entry point. The
    // canvas itself is mouse-only. This chip
    // opens a FuzzySuggestModal listing visible edges; selecting one
    // calls selectEdge(edge). Tab-reachable, Enter-activatable,
    // type-to-filter, Escape-dismissable — all standard Obsidian
    // suggester ergonomics.
    const browseEdgesChip = chipRow.createEl("button", {
      cls: "molbio-chip molbio-notebook-graph-chip molbio-notebook-graph-action molbio-notebook-graph-browse-edges",
      attr: {
        type: "button",
        "aria-label": "Browse edges (open inspector via keyboard)",
        "aria-description": "Open an edge inspector via the keyboard (Cmd/Ctrl+E)",
        "data-full-text": "Open an edge inspector via the keyboard (Cmd/Ctrl+E)",
      },
    });
    const browseEdgesIcon = browseEdgesChip.createSpan({ cls: "molbio-notebook-graph-action-icon molbio-notebook-graph-browse-edges-icon" });
    setIcon(browseEdgesIcon, "list-tree");
    browseEdgesChip.createSpan({ text: "Edges" });
    browseEdgesChip.addEventListener("click", () => this.openEdgeSuggester());

    // Scope-level Cmd/Ctrl+E shortcut, since the chip is the only
    // keyboard entry but a power-user shortcut is courteous.
    this.scope.register(["Mod"], "e", (evt) => {
      evt.preventDefault();
      this.openEdgeSuggester();
      return false;
    });

    // Escape inside the modal closes just the edge inspector when one is open,
    // not the entire modal. The same pattern extends to the list panel — if the
    // panel is open, Escape collapses it rather than closing the whole modal
    // (filter state is preserved). The edge inspector is checked first.
    // When neither overlay is open, fall through to Obsidian's default
    // close-modal handler.
    this.scope.register([], "Escape", (evt) => {
      if (this.selectedEdge !== null) {
        evt.preventDefault();
        this.clearEdgeSelection();
        return false;
      }
      if (this.listPanelOpen) {
        evt.preventDefault();
        this.setListPanelOpen(false);
        return false;
      }
      if (this.warningsDisclosure?.isOpen()) {
        evt.preventDefault();
        this.warningsDisclosure.setOpen(false);
        return false;
      }
      if (this.selectedNodeId !== null) {
        evt.preventDefault();
        this.clearNodeSelection();
        return false;
      }
      return undefined;
    });

    // Collect the 4 secondary chips that collapse at narrow
    // widths, then wire up an overflow <select> + ResizeObserver so the chip
    // row stays single-row on modals narrower than 600 px.
    const overflowChipEls: HTMLElement[] = [];
    const connectionsEl = chipRow.querySelector<HTMLElement>(".molbio-notebook-graph-connections");
    if (connectionsEl) overflowChipEls.push(connectionsEl);
    const exportEl = chipRow.querySelector<HTMLElement>(".molbio-notebook-graph-export");
    if (exportEl) overflowChipEls.push(exportEl);
    const sankeyEl = chipRow.querySelector<HTMLElement>(".molbio-notebook-graph-sankey");
    if (sankeyEl) overflowChipEls.push(sankeyEl);
    const browseEdgesEl = chipRow.querySelector<HTMLElement>(".molbio-notebook-graph-browse-edges");
    if (browseEdgesEl) overflowChipEls.push(browseEdgesEl);

    const overflowSelect = chipRow.createEl("select", {
      cls: "molbio-notebook-graph-chip molbio-notebook-graph-overflow-select",
      attr: {
        "aria-label": "More actions",
        "aria-description": "More actions",
        "data-full-text": "More actions",
      },
    });
    const blankOpt = overflowSelect.createEl("option", { value: "", text: "More" });
    blankOpt.disabled = true;
    blankOpt.selected = true;
    if (!this.hubEmbed) {
      overflowSelect.createEl("option", { value: "connections", text: "Connections" });
    }
    overflowSelect.createEl("option", { value: "export", text: "Export" });
    if (!this.hubEmbed) {
      overflowSelect.createEl("option", { value: "sankey", text: "Sankey" });
    }
    overflowSelect.createEl("option", { value: "browse-edges", text: "Edges" });

    overflowSelect.addEventListener("change", () => {
      const value = overflowSelect.value;
      overflowSelect.value = "";
      blankOpt.selected = true;
      const commands = (this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      }).commands;
      if (value === "connections") {
        if (commands?.executeCommandById?.("molbio:open-connections-center")) { this.close(); return; }
        if (commands?.executeCommandById?.("open-connections-center")) { this.close(); return; }
        notify.openFailed("Connections Center");
      } else if (value === "export") {
        void this.exportToExcalidraw();
      } else if (value === "sankey") {
        if (commands?.executeCommandById?.("molbio:sankey-operations")) { this.close(); return; }
        if (commands?.executeCommandById?.("sankey-operations")) { this.close(); return; }
        notify.openFailed("the Operation Sankey command");
      } else if (value === "browse-edges") {
        this.openEdgeSuggester();
      }
    });
    overflowSelect.hide();

    // The row is one line (it scrolls sideways when even the folded row is
    // wider than the pane): when every button does not fit, the four
    // secondary ones fold into "More". Decided again when the width or the
    // row's content (role chips, the Nodes count) changes.
    let overflowWidth = -1;
    const applyChipOverflow = (containerWidth: number, force = false): void => {
      if (!force && containerWidth === overflowWidth) return;
      overflowWidth = containerWidth;
      const active = chipRow.ownerDocument.activeElement;
      const hadFocus = overflowChipEls.some((el) => el === active || el.contains(active));
      for (const el of overflowChipEls) el.style.removeProperty("display");
      overflowSelect.hide();
      const narrow = settleChipRow(chipRow, containerWidth, (folded) => {
        for (const el of overflowChipEls) el.style.display = folded ? "none" : "";
        overflowSelect.style.display = folded ? "" : "none";
      });
      // A focused action that folds into "More" hands its focus to "More".
      if (narrow && hadFocus) overflowSelect.focus({ preventScroll: true });
    };
    this.refitChipRow = () => applyChipOverflow(chipRow.clientWidth, true);

    if (typeof ResizeObserver !== "undefined") {
      this.chipRowResizeObserver = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width ?? chipRow.clientWidth;
        applyChipOverflow(w);
      });
      this.chipRowResizeObserver.observe(chipRow);
      applyChipOverflow(chipRow.clientWidth);
    }

    this.refreshChips();
  }

  private renderCanvas(): void {
    const wrap = this.rootEl.createDiv({ cls: "molbio-notebook-graph-canvas-wrap" });
    this.canvasWrapEl = wrap;
    const canvas = wrap.createEl("canvas", { cls: "molbio-notebook-graph-canvas" });
    this.canvasEl = canvas;
    // role="img" plus aria-labelledby gives the canvas a reliable accessible
    // name without an aria-label, which Obsidian renders as a hover tooltip
    // over the graph. Same construct as construct-deps-modal.ts.
    const label = wrap.createSpan({ cls: "molbio-sr-only" });
    label.id = `molbio-notebook-graph-canvas-label-${++notebookGraphCanvasLabelSequence}`;
    this.canvasLabelEl = label;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", label.id);
    canvas.tabIndex = 0;
    // Concrete summary so non-sighted users know what they've focused. The
    // text is intentionally short so SRs don't recite it on every Tab.
    this.refreshCanvasAriaLabel();

    const hoverLayer = wrap.createDiv({
      cls: "molbio-notebook-graph-hover-layer",
      attr: { "aria-hidden": "true" },
    });
    const hoverCard = hoverLayer.createDiv({
      cls: "molbio-graph-hover-card molbio-popover-fade",
      attr: { role: "tooltip" },
    });
    this.hoverCardEl = hoverCard;

    // Zoom out, zoom in and Fit at the canvas's bottom-right corner (the
    // wheel and a pinch zoom too).
    const zoomBar = wrap.createDiv({
      cls: "molbio-notebook-graph-zoom",
      attr: { role: "group", "aria-label": "Zoom" },
    });
    const zoomButton = (icon: string, label: string, run: () => void): void => {
      const btn = zoomBar.createEl("button", {
        cls: "molbio-notebook-graph-zoom-btn",
        attr: { type: "button", "aria-label": label },
      });
      setIcon(btn, icon);
      btn.addEventListener("click", run);
    };
    zoomButton("minus", "Zoom out", () => this.zoomBy(1 / 1.25));
    zoomButton("plus", "Zoom in", () => this.zoomBy(1.25));
    zoomButton("maximize", "Fit the graph to the view", () => {
      this.autoFitActive = false;
      this.fitCameraToBounds();
      this.requestStaticPaint();
    });

    // overlay shown when all role chips are hidden but the graph
    // has nodes. Sits above the (blank) canvas; hidden by default. Visibility
    // is toggled by recomputeFilteredNodes() whenever filter state changes.
    const filteredEmpty = wrap.createDiv({
      cls: "molbio-notebook-graph-filtered-empty",
    });
    filteredEmpty.hide();
    filteredEmpty.createEl("p", {
      text: "All roles are hidden.",
      cls: "molbio-modal-empty-state-title",
    });
    filteredEmpty.createEl("p", {
      text: "Click “Show all” to restore.",
      cls: "molbio-modal-empty-state-desc",
    });
    this.filteredEmptyOverlayEl = filteredEmpty;

    this.selectedNodeDetailEl = wrap.createDiv({ cls: "molbio-graph-node-detail" });
    this.renderNodeDetail();

    // tab-traversable list panel mounted as a sibling overlay. Hidden
    // by default; toggled in/out from the right with a 180ms ease-out slide.
    this.renderListPanel(wrap);
  }

  /**
   * build the (hidden) list-panel overlay that lets keyboard / SR
   * users traverse every node and jump the camera to any one of them.
   *
   * Layout: a right-anchored sliding panel with a search input, sort select,
   * and a tabbable `<ul>` of node buttons. Uses a 180 ms ease-out slide
   * (instant under prefers-reduced-motion).
   */
  private renderListPanel(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-graph-list-panel",
      attr: {
        id: "molbio-notebook-graph-list-panel",
        role: "region",
        "aria-label": "Node list",
        "aria-hidden": "true",
        // Also `inert` so hidden children stay
        // out of the tab order until the slide-in animation completes.
        inert: "",
      },
    });
    panel.classList.add("is-collapsed");
    this.listPanelEl = panel;

    const head = panel.createDiv({ cls: "molbio-graph-list-panel-head" });
    head.createEl("strong", {
      text: "All nodes",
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
        "aria-label": "Filter nodes by title",
      },
    });
    // debounce so rapid keystrokes don't rebuild the <ul> on
    // every frame. 60 ms is sub-perceptible to humans but prevents ~16 rebuilds
    // during a fast word typed at 10 ms/keystroke on a large vault.
    search.addEventListener("input", () => {
      this.listSearchQuery = search.value;
      if (this.filterDebounceTimer !== null) window.clearTimeout(this.filterDebounceTimer);
      this.filterDebounceTimer = window.setTimeout(() => {
        this.filterDebounceTimer = null;
        this.refreshListItems();
      }, 60);
    });
    this.listSearchInputEl = search;

    const sortLabel = controls.createEl("label", {
      cls: "molbio-graph-list-panel-sort",
    });
    sortLabel.createSpan({
      text: "Sort",
      cls: "molbio-graph-list-panel-sort-label",
    });
    const sort = sortLabel.createEl("select", {
      attr: { "aria-label": "Sort node list" },
    });
    for (const opt of [
      { value: "title", label: "Title" },
      { value: "degree", label: "Degree (most connected first)" },
      { value: "role", label: "Role" },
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

  /** toggle the right-side list panel open/closed. */
  private toggleListPanel(): void {
    this.setListPanelOpen(!this.listPanelOpen);
  }

  /** imperative open/close so Ctrl+L and the close button share code. */
  private setListPanelOpen(open: boolean): void {
    this.listPanelOpen = open;
    const panel = this.listPanelEl;
    const toggle = this.listToggleBtnEl;
    if (panel) {
      panel.classList.toggle("is-collapsed", !open);
      panel.setAttribute("aria-hidden", String(!open));
      // Hidden panels would leak Tab focus because
      // `transform + opacity:0 + pointer-events:none + aria-hidden`
      // doesn't remove children from the tab order. `inert` is the
      // canonical fix (mirrors edgeDetailEl).
      if (open) {
        panel.removeAttribute("inert");
      } else {
        panel.setAttribute("inert", "");
      }
    }
    if (toggle) {
      // A disclosure button: aria-expanded carries the state, and is-active
      // gives it the same selected look as an enabled role chip.
      toggle.setAttribute("aria-expanded", String(open));
      toggle.toggleClass("is-active", open);
    }
    this.requestStaticPaint();
    if (open) {
      if (this.graph.nodes.length > 300 && this.listItemsEl?.childElementCount === 0) {
        this.refreshListItems();
      }
      // Defer so the slide-in transition starts before focus capture (focus on
      // a hidden element is unreliable across browsers).
      const target = this.listSearchInputEl;
      if (target) {
        queueMicrotask(() => target.focus({ preventScroll: true }));
      }
    } else if (this.canvasEl) {
      if (this.graph.nodes.length > 300 && this.listItemsEl && this.listItemsEl.childElementCount < this.filteredNodeIds.size) {
        this.listRenderGeneration += 1;
        this.listItemsEl.empty();
      }
      // Return focus to the canvas so subsequent Tab traversal lands somewhere
      // sensible after the panel closes.
      const canvas = this.canvasEl;
      queueMicrotask(() => canvas.focus({ preventScroll: true }));
    }
  }

  /**
   * rebuild the list-panel `<ul>` body from the current graph state.
   * Cheap to call: O(n log n) sort over the visible-node set; never invoked
   * inside the rAF loop.
   */
  private refreshListItems(): void {
    const items = this.listItemsEl;
    if (!items) return;
    const generation = this.listRenderGeneration = (this.listRenderGeneration ?? 0) + 1;
    if (!this.listPanelOpen && this.graph.nodes.length > 300) {
      items.empty();
      return;
    }
    const active = items.ownerDocument.activeElement as HTMLElement | null;
    const focusedNodeId = active && items.contains(active)
      ? active.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId
      : undefined;
    items.empty();
    const query = this.listSearchQuery.trim().toLowerCase();
    const degreeById = this.computeNodeDegrees();
    const filtered: Array<{ node: NotebookGraphNode; degree: number }> = [];
    for (const node of this.graph.nodes) {
      if (!this.filteredNodeIds.has(node.id)) continue;
      const title = (node.title || node.id).toLowerCase();
      if (query && !title.includes(query)) continue;
      filtered.push({ node, degree: degreeById.get(node.id) ?? 0 });
    }
    filtered.sort((a, b) => {
      switch (this.listSortBy) {
        case "degree":
          return b.degree - a.degree
            || (a.node.title || a.node.id).localeCompare(b.node.title || b.node.id);
        case "role": {
          const r = (a.node.role || "").localeCompare(b.node.role || "");
          if (r !== 0) return r;
          return (a.node.title || a.node.id).localeCompare(b.node.title || b.node.id);
        }
        case "title":
        default:
          return (a.node.title || a.node.id).localeCompare(b.node.title || b.node.id);
      }
    });
    if (filtered.length === 0) {
      const empty = items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: query
          ? `No nodes match "${this.listSearchQuery}"`
          : "No nodes available.",
      });
      empty.setAttribute("role", "presentation");
      if (focusedNodeId) this.listSearchInputEl?.focus({ preventScroll: true });
      return;
    }
    const colors = this.colorPalette();
    const contexts = this.visibleTitleContexts();
    let cursor = 0;
    const renderChunk = (): void => {
      if (generation !== this.listRenderGeneration) return;
      const end = Math.min(filtered.length, cursor + (filtered.length > 300 ? 32 : filtered.length));
      for (; cursor < end; cursor++) {
        const entry = filtered[cursor];
        const title = entry.node.title || entry.node.id;
        const context = contexts.get(entry.node.id);
        const li = items.createEl("li", { cls: "molbio-graph-list-panel-item" });
        const btn = li.createEl("button", {
          cls: "molbio-graph-list-panel-btn",
          attr: {
            type: "button",
            // <button> already has intrinsic role="button"
            // + is in the tab order; we set them explicitly so the role
            // shows up in DOM inspectors and survives ATs that strip
            // implicit semantics from custom-styled native buttons.
            role: "button",
            tabindex: "0",
            "aria-label":
              `${title}${context ? `, in ${context}` : ""}, role ${entry.node.role}, ${entry.degree} connection${entry.degree === 1 ? "" : "s"}`,
          },
        });
        btn.dataset.nodeId = entry.node.id;
        const dot = btn.createSpan({
          cls: "molbio-graph-list-panel-dot molbio-role-marker",
          attr: markerAttrs(entry.node.role),
        });
        const fill = colors.role.get(entry.node.role)
          ?? colors.fallbackForRole(entry.node.role);
        dot.style.backgroundColor = fill;
        const text = btn.createSpan({ cls: "molbio-graph-list-panel-text" });
        // Long titles lose their middle, not their distinguishing end.
        renderMiddleEllipsis(text, title, "molbio-graph-list-panel-label");
        // A repeated title gets its folder so namesakes can be told apart.
        if (context) renderMiddleEllipsis(text, context, "molbio-graph-list-panel-context", 18);
        text.createSpan({
          text: `${titleCase(entry.node.role)} · ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
          cls: "molbio-graph-list-panel-sub",
        });
        btn.addEventListener("click", () => this.focusNodeFromList(entry.node.id));
        btn.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            const live = this.layout.getNode(entry.node.id);
            if (live) void this.openLink(live, ev);
          } else if (ev.key === " ") {
            ev.preventDefault();
            this.focusNodeFromList(entry.node.id);
          }
        });
      }
      if (cursor < filtered.length) {
        window.setTimeout(renderChunk, 0);
      } else if (focusedNodeId) {
        const replacement = Array.from(items.querySelectorAll<HTMLButtonElement>("[data-node-id]"))
          .find((button) => button.dataset.nodeId === focusedNodeId);
        (replacement ?? this.listSearchInputEl)?.focus({ preventScroll: true });
      }
    };
    renderChunk();
  }

  /** Folder context for nodes whose title repeats among the visible nodes
   *  (see titleDisambiguators). Recomputed only when the graph or the role
   *  filter changes, so hover-card updates reuse it. */
  private visibleTitleContexts(): Map<string, string> {
    const cache = this.titleContextCache;
    if (cache && cache.graph === this.graph && cache.filtered === this.filteredNodeIds) {
      return cache.contexts;
    }
    const visible: NotebookGraphNode[] = [];
    for (const node of this.graph.nodes) {
      if (this.filteredNodeIds.has(node.id)) visible.push(node);
    }
    const contexts = titleDisambiguators(visible);
    this.titleContextCache = { graph: this.graph, filtered: this.filteredNodeIds, contexts };
    return contexts;
  }

  /** degree count over the *filtered* edge set, used by the list
   *  sub-label and the degree sort. The graph stores relations by `fromPath`
   *  / `toPath`, while the node id is a stableId derived from the path — so
   *  we resolve via a path → id lookup before summing degrees. */
  private computeNodeDegrees(): Map<string, number> {
    const idByPath = new Map<string, string>();
    for (const node of this.graph.nodes) idByPath.set(node.path, node.id);
    const degrees = new Map<string, number>();
    for (const node of this.graph.nodes) degrees.set(node.id, 0);
    for (const edge of this.graph.relations) {
      const a = idByPath.get(edge.fromPath);
      const b = idByPath.get(edge.toPath);
      if (!a || !b) continue;
      if (!this.filteredNodeIds.has(a) || !this.filteredNodeIds.has(b)) continue;
      degrees.set(a, (degrees.get(a) ?? 0) + 1);
      degrees.set(b, (degrees.get(b) ?? 0) + 1);
    }
    return degrees;
  }

  /** the Nodes button's longest text (every node of the graph), which its width is held to. */
  private nodesCountReserve(): string {
    return `Nodes (${this.graph?.nodes?.length ?? this.filteredNodeIds.size})`;
  }

  /** keep the list-toggle count badge + items in sync after a filter
   *  toggle. No-op when the panel hasn't been mounted yet. */
  private refreshListAfterFilterChange(): void {
    if (this.listToggleBtnEl) {
      const labelEl = this.listToggleBtnEl.querySelector<HTMLSpanElement>(
        ".molbio-graph-list-toggle-label",
      );
      if (labelEl) {
        labelEl.setText(`Nodes (${this.filteredNodeIds.size})`);
        labelEl.setAttribute("data-reserve", this.nodesCountReserve());
        this.refitChipRow?.();
      }
    }
    if (this.listPanelOpen) this.refreshListItems();
  }

  /**
   * respond to a click / Enter on a list item by centring the camera
   * on that node, selecting it (accent ring + emphasized label until Esc or
   * a background click), announcing the focus to assistive tech, and closing
   * the list panel.
   */
  private focusNodeFromList(nodeId: string): void {
    const live = this.layout.getNode(nodeId);
    if (!live) return;
    // A list jump moves the camera, so the settle-time auto-fit must not
    // pull it back to the whole-graph view on the next frame.
    this.autoFitActive = false;
    // Raise the zoom floor first so the centring math below uses the final
    // scale; centring at the old scale would leave the node off-centre.
    if (this.cameraScale < LIST_FOCUS_MIN_SCALE) this.cameraScale = LIST_FOCUS_SCALE;
    // Center math: the paint() pipeline applies translate(w/2 - camX, h/2 -
    // camY) then scale(camScale). Solving for "world point lands at screen
    // center" gives camX = node.x * camScale (and same for Y).
    this.cameraX = live.x * this.cameraScale;
    this.cameraY = live.y * this.cameraScale;
    this.selectedNodeId = nodeId;
    this.renderNodeDetail();
    const degree = this.computeNodeDegrees().get(nodeId) ?? 0;
    const title = live.data.title || live.data.id;
    this.announce(
      `Focused on ${title}. Role: ${titleCase(live.data.role)}. ${degree} connection${degree === 1 ? "" : "s"}.`,
    );
    this.requestStaticPaint();
    // Close the panel — list acts as a navigation jump-table; staying open
    // would obscure the very node we just centred on.
    this.setListPanelOpen(false);
  }

  /**
   * Push a short string into the visually-hidden live region. Repeats are
   * suppressed because identical textContent writes still cause some screen
   * readers to re-announce — this keeps the experience calm.
   */
  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    if (message === this.lastSrAnnouncement) return;
    this.lastSrAnnouncement = message;
    this.srRegionEl.textContent = message;
  }

  /** Refresh the canvas accessible name (hidden labelledby text) from the
   *  current graph + filter state. */
  private refreshCanvasAriaLabel(): void {
    const label = this.canvasLabelEl;
    if (!label) return;
    const counts = this.drawnCounts();
    // Mod+L lives on the modal scope, which a hub embed never activates.
    const listHint = this.hubEmbed
      ? "Use the Nodes button to list nodes."
      : "Press Ctrl+L or Cmd+L to list nodes.";
    label.textContent = `Notebook graph: ${counts.nodes}, ${counts.edges}. ${listHint}`;
  }

  /**
   * What the canvas draws: "9 of 14 nodes" and the edges between drawn nodes
   * while a role filter hides some, else "14 nodes". The header, the canvas
   * name and both announcements use this one phrase.
   */
  private drawnCounts(): { nodes: string; edges: string } {
    const total = this.graph.nodes.length;
    const visible = this.filteredNodeIds.size;
    const idsByPath = new Map(this.graph.nodes.map((node) => [node.path, node.id]));
    const edges = this.graph.relations.filter((edge) => {
      const from = idsByPath.get(edge.fromPath);
      const to = idsByPath.get(edge.toPath);
      return !!from && !!to && this.filteredNodeIds.has(from) && this.filteredNodeIds.has(to);
    }).length;
    const totalPart = `${total.toLocaleString()} node${total === 1 ? "" : "s"}`;
    return {
      nodes: visible < total ? `${visible.toLocaleString()} of ${totalPart}` : totalPart,
      edges: `${edges.toLocaleString()} edge${edges === 1 ? "" : "s"}`,
    };
  }

  /** Announce the initial graph load — fires once from onOpen(). */
  private announceGraphLoaded(): void {
    const counts = this.drawnCounts();
    this.announce(
      `Force-directed graph: ${counts.nodes}, ${counts.edges}. Use Tab to traverse.`,
    );
  }

  /** Announce the drawn counts after a chip toggle. */
  private announceFilterChanged(): void {
    const counts = this.drawnCounts();
    this.announce(`Showing ${counts.nodes}, ${counts.edges}.`);
  }

  /** Announce the title of the node the user just selected (clicked). */
  private announceNodeSelected(node: LiveNode): void {
    const title = node.data.title || node.id;
    this.announce(`Selected node: ${title}.`);
  }

  private renderLegend(): void {
    const legend = this.rootEl.createDiv({
      cls: "molbio-notebook-graph-legend",
      attr: { role: "note" },
    });
    // Grouping keeps the legend skimmable: navigation verbs first, then the
    // direct manipulation pattern (drag pins, double-click opens).
    legend.createSpan({
      text: "Wheel zoom · drag pan · click selects · double-click opens",
      cls: "molbio-notebook-graph-legend-text",
    });
    this.legendEl = legend;
  }

  private makeChip(
    parent: HTMLElement,
    opts: { label: string; key: string; description: string },
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      text: opts.label,
      cls: "molbio-chip molbio-notebook-graph-chip",
      attr: {
        type: "button",
        "data-role": opts.key,
        "aria-description": opts.description,
        "data-full-text": opts.description,
        "aria-pressed": "true",
      },
    });
    return btn;
  }

  private addRoleChip(parent: HTMLElement, role: string, before?: Element | null): HTMLButtonElement {
    const chip = this.makeChip(parent, {
      label: titleCase(role),
      key: role,
      description: `Toggle visibility of ${role} nodes`,
    });
    chip.createSpan({
      cls: "molbio-notebook-graph-role-swatch molbio-role-marker",
      attr: { "aria-hidden": "true", ...markerAttrs(role) },
    });
    // the chip has its count from the start, so the row's width is known before the first fit of its buttons.
    chip.createSpan({ cls: "molbio-notebook-graph-chip-count", text: String(this.roleNodeCount(role)) });
    if (before) parent.insertBefore(chip, before);
    chip.addEventListener("click", () => {
      if (this.hiddenRoles.has(role)) this.hiddenRoles.delete(role);
      else this.hiddenRoles.add(role);
      this.recomputeFilteredNodes();
      this.refreshChips();
      this.refreshStats();
      this.refreshCanvasAriaLabel();
      this.announceFilterChanged();
      this.refreshListAfterFilterChange();
      // The camera stays; a role shows or hides in place.
      this.autoFitActive = false;
      this.stopAnimation();
      this.requestStaticPaint();
    });
    return chip;
  }

  /** How many nodes a role has in the graph, shown or hidden. */
  private roleNodeCount(role: string): number {
    return this.graph.nodes.filter((node) => node.role === role).length;
  }

  private syncRoleChips(): void {
    const row = this.chipRowEl;
    if (!row) return;
    const roles = new Set(this.availableRoles);
    const active = row.ownerDocument.activeElement;
    let removedFocusedChip = false;
    const byRole = new Map<string, HTMLButtonElement>();
    for (const chip of Array.from(row.querySelectorAll<HTMLButtonElement>("button[data-role]"))) {
      const role = chip.dataset.role ?? "";
      if (role === "__all") continue;
      if (roles.has(role)) {
        byRole.set(role, chip);
        continue;
      }
      removedFocusedChip ||= active === chip;
      chip.remove();
    }
    let before: Element | null = this.showAllDividerEl ?? this.listToggleBtnEl;
    for (let index = this.availableRoles.length - 1; index >= 0; index -= 1) {
      const role = this.availableRoles[index];
      const chip = byRole.get(role) ?? this.addRoleChip(row, role, before);
      if (chip.nextElementSibling !== before) {
        row.insertBefore(chip, before);
        if (active === chip) chip.focus({ preventScroll: true });
      }
      before = chip;
    }
    if (removedFocusedChip) {
      row.querySelector<HTMLButtonElement>('button[data-role="__all"]')?.focus({ preventScroll: true });
    }
  }

  private refreshChips(): void {
    if (!this.chipRowEl) return;
    const palette = this.colorPalette();
    // Only role filters are toggle buttons. Action buttons (Nodes, Reset,
    // Export, ...) share the chip class but carry no data-role and must not
    // gain is-active / aria-pressed.
    // "Show all" is a plain button, enabled only while a role is hidden
    // (aria-disabled, not disabled, so a focused "Show all" keeps focus).
    const anyHidden = this.availableRoles.some((role) => this.hiddenRoles.has(role));
    this.chipRowEl.querySelector('[data-role="__all"]')?.setAttribute("aria-disabled", anyHidden ? "false" : "true");
    const chips = this.chipRowEl.querySelectorAll<HTMLButtonElement>(
      '.molbio-notebook-graph-chip[data-role]:not([data-role="__all"])',
    );
    chips.forEach((chip) => {
      const key = chip.getAttribute("data-role") ?? "";
      let active: boolean;
      if (key === "__all") {
        active = this.availableRoles.every((role) => !this.hiddenRoles.has(role));
      } else {
        active = !this.hiddenRoles.has(key);
      }
      chip.toggleClass("is-active", active);
      chip.setAttribute("aria-pressed", active ? "true" : "false");
      if (key !== "__all") {
        // how many nodes the role has (all of them, whether shown or hidden), after its name.
        const count = chip.querySelector<HTMLElement>(".molbio-notebook-graph-chip-count") ?? chip.createSpan({ cls: "molbio-notebook-graph-chip-count" });
        count.setText(String(this.roleNodeCount(key)));
        const swatch = chip.querySelector<HTMLElement>(".molbio-notebook-graph-role-swatch");
        // A hidden role's marker is hollow, in the chip's text colour (CSS).
        if (swatch) swatch.style.backgroundColor = active ? palette.role.get(key) ?? palette.fallbackForRole(key) : "";
      }
    });
  }

  private refreshStats(): void {
    if (!this.statsEl) return;
    // A role filter leads with the drawn count: "9 of 14 nodes • 8 edges".
    const { nodes: nodesPart, edges: edgesPart } = this.drawnCounts();
    // The warning count is the disclosure's summary, next to this text.
    const referencedOnly = this.graph.nodes.filter((node) => node.referencedOnly).length;
    const scopePart = referencedOnly > 0
      ? ` · ${referencedOnly.toLocaleString()} linked note${referencedOnly === 1 ? "" : "s"} not in the Notebook (dashed ring)`
      : "";
    this.statsEl.setText(`${nodesPart} • ${edgesPart}${scopePart}`);
    this.warningsDisclosure?.update(this.graph.warnings);
  }

  private recomputeFilteredNodes(restoreSelectionFocus = true): void {
    this.filteredNodeIds = new Set(
      this.graph.nodes
        .filter((node) => !this.hiddenRoles.has(node.role))
        .map((node) => node.id),
    );
    this.nodeDegreeCache = null;
    this.renderNodeDetail();
    // Clear the selected edge if a chip filter just
    // hid either of its endpoints. Otherwise the inspector would show
    // stale source/target titles for an edge no longer visible.
    if (this.selectedEdge) {
      if (
        !this.filteredNodeIds.has(this.selectedEdge.source)
        || !this.filteredNodeIds.has(this.selectedEdge.target)
      ) {
        this.clearEdgeSelection(restoreSelectionFocus);
      }
    }
    if (this.hoverEdgeKey) this.hoverEdgeKey = null;
    // when every role chip is hidden but the graph has nodes the
    // canvas paints blank. Surface a soft overlay so the user knows why.
    if (this.filteredEmptyOverlayEl) {
      const showOverlay = this.filteredNodeIds.size === 0 && this.graph.nodes.length > 0;
      this.filteredEmptyOverlayEl.style.display = showOverlay ? "" : "none";
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Animation
  // ──────────────────────────────────────────────────────────────────────

  private async startWarmupAndAnimation(): Promise<void> {
    this.warmupRemaining = WARMUP_TICKS;
    this.stableStreak = 0;
    const reduced = prefersReducedMotion();
    const layout = this.layout;
    // Warmup runs synchronously (without painting) so users never see the
    // explode-then-settle effect. When a saved snapshot was applied, positions
    // are already curated — running warmup would merely re-disturb pinned
    // nodes' free neighbours. Go straight to the
    // eased fade-in instead.
    if (!this.restoredFromSnapshot) {
      // When the user prefers reduced motion, settle further (up to ~10s of
      // simulated physics) so the very first paint shows a converged layout
      // rather than mid-settle motion. Cap the inner loop with a tight budget
      // to avoid stalling on unsolvable graphs.
      if (reduced && layout.nodeCount > 300) {
        await warmForceLayoutForInitialFitInSlices(layout, {
          reducedMotion: true,
          isCurrent: () => this.layout === layout && this.canvasEl?.isConnected === true,
        });
        if (this.layout !== layout || !this.canvasEl?.isConnected) {
          this.releaseDetachedCanvas();
          return;
        }
      } else {
        warmForceLayoutForInitialFit(layout, { reducedMotion: reduced });
      }
      this.positionGeneration += 1;
    }
    this.warmupRemaining = 0;
    this.ensureCanvasSize();
    this.fitCameraToBounds();
    // A fresh layout is still spreading after the capped warmup: stragglers
    // on the outer seed rings make this first fit far too small. Keep
    // re-fitting each frame until the loop settles or the user moves the
    // camera. A restored snapshot is already curated, so it keeps one fit.
    this.autoFitActive = !this.restoredFromSnapshot;
    this.lastFrameTime = performance.now();
    if (reduced) {
      // Skip fade-in by parking firstPaintAt in the past so the opacity lerp
      // clamps to 1 on the first paint. Pre-load the converged streak so the
      // animation loop exits after a single frame (no settle wobble).
      this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
      this.stableStreak = STABLE_FRAMES_NEEDED;
      if (this.canvasEl) setCanvasFade(this.canvasEl, "shown");
    } else {
      this.firstPaintAt = 0;
    }
    this.animationDeadline = performance.now() + INITIAL_ANIMATION_BUDGET_MS;
    this.requestPaint();
  }

  private requestPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (this.largeTickInFlight) {
      this.largeTickResumeRequested = true;
      return;
    }
    if (this.interactionKernel.hasAnimationFrame) return;
    this.lastFrameTime = performance.now();
    this.interactionKernel.requestAnimationFrame(viewAction("Draw notebook graph", (ts: number) => this.frame(ts)));
  }

  private layoutEdges(): readonly LiveEdge[] {
    const cached = this.edgeListCache;
    if (cached?.layout === this.layout && cached.count === this.layout.edgeCount) return cached.edges;
    const edges = this.layout.getEdges();
    this.edgeListCache = { layout: this.layout, count: edges.length, edges };
    return edges;
  }

  private reheat(): void {
    this.largeTickGeneration += 1;
    this.stableStreak = 0;
    this.animationDeadline = performance.now() + REHEAT_ANIMATION_BUDGET_MS;
    this.requestPaint();
  }

  private requestStaticPaint(prepareGestureBitmap = true): void {
    if (this.releaseDetachedCanvas()) return;
    if (!this.canvasEl) return;
    this.interactionKernel.requestStaticFrame(() => {
      if (this.releaseDetachedCanvas()) return;
      if (!this.canvasEl) return;
      this.paint(this.layout.snapshot());
      if (prepareGestureBitmap) this.interactionKernel.prepareGestureBitmapWhenIdle();
    });
  }

  private releaseDetachedCanvas(): boolean {
    if (!this.canvasEl || this.canvasEl.isConnected) return false;
    if (this.hubEmbed) this.destroyEmbed();
    else this.onClose();
    return true;
  }

  private stopAnimation(): void {
    this.interactionKernel.cancelFrames();
  }

  private async frame(timestamp: number): Promise<void> {
    if (this.releaseDetachedCanvas()) return;
    if (!this.canvasEl) return;
    const dt = Math.max(1 / 240, Math.min(0.1, (timestamp - this.lastFrameTime) / 1000));
    this.lastFrameTime = timestamp;

    const layout = this.layout;
    let positions: readonly PositionSnapshot[];
    if (layout.nodeCount > 300) {
      // A nominal tick budget cannot interrupt a single repulsion pass. The
      // sliced path yields every few hundred nodes so each browser task stays
      // short, and lets a pointer gesture cancel the unfinished step before
      // it can move the rest of the graph.
      if (this.draggingNodeId !== null || this.largeTickInFlight) return;
      const generation = this.largeTickGeneration;
      this.largeTickInFlight = true;
      this.largeTickResumeRequested = false;
      let tickCompleted = false;
      try {
        tickCompleted = await layout.tickSliced(
          () => new Promise<void>((resolve) => window.setTimeout(resolve, 0)),
          undefined,
          () => this.layout === layout
            && this.largeTickGeneration === generation
            && this.draggingNodeId === null
            && this.canvasEl?.isConnected === true,
        );
      } finally {
        this.largeTickInFlight = false;
      }
      if (this.releaseDetachedCanvas() || !this.canvasEl) return;
      if (this.layout !== layout) {
        const resumeNewLayout = this.largeTickResumeRequested;
        this.largeTickResumeRequested = false;
        if (resumeNewLayout) this.requestPaint();
        return;
      }
      if (!tickCompleted) {
        if (this.draggingNodeId !== null) return;
        if (this.largeTickResumeRequested) {
          this.largeTickResumeRequested = false;
          this.requestPaint();
        }
        return;
      }
      positions = layout.snapshot();
    } else {
      if (this.draggingNodeId !== null) return;
      positions = layout.tick(dt);
    }
    this.positionGeneration += 1;
    if (this.autoFitActive) this.fitCameraToBounds(positions);
    this.paint(positions);

    const now = performance.now();
    if (this.firstPaintAt === 0) this.firstPaintAt = now;

    const ratio = layout.convergedRatio();
    if (ratio >= STABILITY_THRESHOLD) {
      this.stableStreak += 1;
    } else {
      this.stableStreak = 0;
    }

    const shouldKeepAnimating = graphAnimationShouldContinue(
      now, this.animationDeadline, this.stableStreak,
      this.firstPaintAt, this.draggingNodeId !== null,
    );

    if (shouldKeepAnimating) {
      // The loop paints next frame, so a static paint queued by this frame's
      // focus fade would only draw the same frame twice.
      this.interactionKernel.cancelStaticFrame();
      this.interactionKernel.requestAnimationFrame(viewAction("Draw notebook graph", (ts: number) => this.frame(ts)));
    } else {
      // Settled: the last frame already fitted the final layout.
      this.autoFitActive = false;
      this.interactionKernel.prepareGestureBitmapWhenIdle();
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Painting
  // ──────────────────────────────────────────────────────────────────────

  private paint(positions: readonly PositionSnapshot[], bitmap?: HTMLCanvasElement,
    bitmapWidth?: number, bitmapHeight?: number): void {
    if (!bitmap) this.interactionKernel.markSharpPaint();
    const canvas = bitmap ?? this.canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (!bitmap) this.ensureCanvasSize();
    const dpr = window.devicePixelRatio || 1;
    const w = bitmapWidth ?? canvas.clientWidth;
    const h = bitmapHeight ?? canvas.clientHeight;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const colors = this.colorPalette();

    // Apply camera transform: center on (w/2, h/2), then translate by camera,
    // then scale.
    this.interactionKernel.applyWorldTransform(ctx, w, h);

    // Neighbourhood focus: the hovered node, else the selected node, when a
    // role filter has not hidden it.
    const focus = this.neighborhoodFocus;
    const wantedFocus = this.hoverNodeId ?? this.draggingNodeId ?? this.selectedNodeId;
    const focusId = wantedFocus !== null && this.filteredNodeIds.has(wantedFocus) ? wantedFocus : null;
    const focusFading = focus.update(
      focusId,
      focusId !== null ? this.layout.neighbors(focusId) : null,
      performance.now(),
      prefersReducedMotion,
    );

    // Edges first.
    const gen = this.positionGeneration ?? 0;
    let positionMap =
      this.lastPositionMapCache?.layout === this.layout
      && this.lastPositionMapCache.generation === gen
      && this.lastPositionMapCache.map.size === positions.length
        ? this.lastPositionMapCache.map
        : null;
    if (!positionMap) {
      positionMap = new Map<string, PositionSnapshot>();
      for (const p of positions) positionMap.set(p.id, p);
      this.lastPositionMapCache = { layout: this.layout, generation: gen, map: positionMap };
    }
    if (
      this.spatialIndexState?.layout !== this.layout
      || this.spatialIndexState.generation !== gen
      || this.spatialIndexState.filtered !== this.filteredNodeIds
    ) {
      const spatialItems: GraphSpatialItem<LiveNode>[] = [];
      for (const node of this.layout.getNodes()) {
        if (!this.filteredNodeIds.has(node.id)) continue;
        const position = positionMap.get(node.id);
        if (position) spatialItems.push({ id: node.id, x: position.x, y: position.y, value: node });
      }
      this.interactionKernel.updateSpatialIndex(spatialItems);
      this.spatialIndexState = { layout: this.layout, generation: gen, filtered: this.filteredNodeIds };
    }
    const edgeViewport = graphWorldViewport(w, h, this.cameraX, this.cameraY, this.cameraScale, 8);
    const nodeViewport = graphWorldViewport(w, h, this.cameraX, this.cameraY, this.cameraScale, 120);
    const overview = this.layout.nodeCount > 500 && this.cameraScale < 0.7;
    const visibleEdges: LiveEdge[] = [];
    const selectedEdgeKey = this.selectedEdge ? edgeKey(this.selectedEdge) : null;
    const allEdges = this.layoutEdges();
    for (let edgeIndex = 0; edgeIndex < allEdges.length; edgeIndex++) {
      const edge = allEdges[edgeIndex];
      if (!this.filteredNodeIds.has(edge.source) || !this.filteredNodeIds.has(edge.target)) continue;
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b || !graphSegmentVisible(a.x, a.y, b.x, b.y, edgeViewport)) continue;
      // Overview detail keeps a fixed third of the edges, chosen by list
      // position so the same edges stay drawn while the camera pans, plus
      // every edge of the focused node and the hovered or selected edge.
      if (overview && edgeIndex % 3 !== 0 && edge.source !== focusId && edge.target !== focusId) {
        const key = this.hoverEdgeKey !== null || selectedEdgeKey !== null ? edgeKey(edge) : null;
        if (key === null || (key !== this.hoverEdgeKey && key !== selectedEdgeKey)) continue;
      }
      visibleEdges.push(edge);
    }

    // The edges labels keep off come from the laid-out graph alone: never the
    // pointer, a selection or a role filter, so no label moves when they change.
    // The overview keeps to its fixed third; past 600 edges, an even share of
    // them chosen by list position (decided from the whole graph, so a pan never
    // flips it).
    const labelEdges = graphLabelEdges(allEdges, positionMap, overview, edgeViewport);
    const baseLineWidth = (overview ? 0.8 : 1.5) / Math.max(this.cameraScale, 0.5);
    const accentLineWidth = 3.5 / Math.max(this.cameraScale, 0.5);
    const selectedKey = this.selectedEdge ? edgeKey(this.selectedEdge) : null;
    const edgeGroups = new Map<number, LiveEdge[]>();
    const accentEdges: LiveEdge[] = [];
    const restEdgeAlpha = document.body.classList.contains("molbio-high-contrast") ? 1 : EDGE_ALPHA;
    for (const edge of visibleEdges) {
      const key = edgeKey(edge);
      const isSelected = key === selectedKey;
      const isHovered = !isSelected && key === this.hoverEdgeKey;
      if (isSelected || isHovered) {
        accentEdges.push(edge);
        continue;
      }
      // One weight and colour for every kind of link.
      const alpha = alphaBucket(focus.edgeAlpha(edge.source, edge.target) * restEdgeAlpha);
      const group = edgeGroups.get(alpha) ?? [];
      group.push(edge);
      edgeGroups.set(alpha, group);
    }
    for (const [alpha, edges] of edgeGroups) {
      ctx.globalAlpha = alpha;
      ctx.lineWidth = baseLineWidth;
      ctx.strokeStyle = colors.edge;
      ctx.beginPath();
      for (const edge of edges) {
        const a = positionMap.get(edge.source);
        const b = positionMap.get(edge.target);
        if (!a || !b) continue;
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // accent pass for hovered/selected edges. Slightly thicker
    // line + accent color to make the affordance feel responsive.
    for (const edge of accentEdges) {
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b) continue;
      const key = edgeKey(edge);
      const isSelected = key === selectedKey;
      const isHovered = !isSelected && key === this.hoverEdgeKey;
      if (!isSelected && !isHovered) continue;
      ctx.lineWidth = accentLineWidth;
      ctx.strokeStyle = isSelected ? colors.accent : colors.edgeHover;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.lineWidth = baseLineWidth;

    // Nodes (bodies first, labels in a second pass so we can cull dense clumps).
    const liveNodes = this.layout.getNodes();
    const visibleNodes: Array<{
      node: LiveNode;
      pos: PositionSnapshot;
      isHover: boolean;
      isDragging: boolean;
      radius: number;
    }> = [];
    const nodeGroups = new Map<string, {
      fill: string; marker: RoleMarker; dash: number[]; alpha: number; radius: number; lineWidth: number;
      positions: PositionSnapshot[];
    }>();
    for (const node of liveNodes) {
      if (!this.filteredNodeIds.has(node.id)) continue;
      const pos = positionMap.get(node.id);
      if (!pos) continue;
      if (!graphPointVisible(pos.x, pos.y, nodeViewport)) continue;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      // A whole number of screen pixels, so the disk edge is crisp.
      const radius = Math.max(1, Math.round(
        this.worldNodeRadius(isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS) * this.cameraScale,
      )) / this.cameraScale;
      const fill = colors.role.get(node.data.role) ?? colors.fallbackForRole(node.data.role);
      const marker = colors.mono ? roleMarker(node.data.role) : PLAIN_MARKER;
      const dash = STATE_BORDER_DASH[node.data.state] ?? STATE_BORDER_DASH.unknown;
      const alpha = alphaBucket((STATE_OPACITY[node.data.state] ?? 0.85) * focus.nodeAlpha(node.id));
      const lineWidth = (isDragging ? 3 : 2) / Math.max(this.cameraScale, 0.5);
      const key = `${fill}|${marker.shape}|${marker.fill}|${node.data.state}|${alpha}|${radius}|${lineWidth}`;
      let group = nodeGroups.get(key);
      if (!group) {
        group = { fill, marker, dash, alpha, radius, lineWidth, positions: [] };
        nodeGroups.set(key, group);
      }
      group.positions.push(pos);
      visibleNodes.push({ node, pos, isHover, isDragging, radius });
    }
    // a ring of the canvas's own colour around every node keeps the edges that meet at a hub
    // off its rim, so they end in a clear gap instead of piling up on the disk. Drawn for all nodes
    // before any node, so a ring never cuts into a neighbour.
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.canvasBg;
    ctx.beginPath();
    for (const group of nodeGroups.values()) {
      for (const pos of group.positions) {
        const x = (Math.round((w / 2 - this.cameraX + pos.x * this.cameraScale) * dpr) / dpr
          - (w / 2 - this.cameraX)) / this.cameraScale;
        const y = (Math.round((h / 2 - this.cameraY + pos.y * this.cameraScale) * dpr) / dpr
          - (h / 2 - this.cameraY)) / this.cameraScale;
        traceNodeShape(ctx, group.marker.shape, x, y, group.radius + NODE_HALO / this.cameraScale);
      }
    }
    ctx.fill();
    for (const group of nodeGroups.values()) {
      // Each node's edge is its own fill, darkened toward the text, so a pale role still
      // stands off the canvas.
      ctx.strokeStyle = graphNodeEdge(group.fill, colors.text);
      ctx.lineWidth = group.lineWidth;
      ctx.lineJoin = group.marker.shape === "circle" ? "miter" : "round";
      ctx.setLineDash(group.dash);
      ctx.beginPath();
      const holes: number[] = [];
      for (const pos of group.positions) {
        const x = (Math.round((w / 2 - this.cameraX + pos.x * this.cameraScale) * dpr) / dpr
          - (w / 2 - this.cameraX)) / this.cameraScale;
        const y = (Math.round((h / 2 - this.cameraY + pos.y * this.cameraScale) * dpr) / dpr
          - (h / 2 - this.cameraY)) / this.cameraScale;
        traceNodeShape(ctx, group.marker.shape, x, y, group.radius);
        if (group.marker.fill !== "solid") holes.push(x, y);
      }
      // An opaque ground first, so no edge shows through a faded disk.
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.canvasBg;
      ctx.fill();
      ctx.globalAlpha = group.alpha;
      ctx.fillStyle = group.fill;
      ctx.fill();
      ctx.stroke();
      if (holes.length > 0) {
        // A hollow marker's inside shows the canvas at full strength, so the
        // edges that meet at its centre never show through, even when dimmed.
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors.canvasBg;
        ctx.beginPath();
        for (let i = 0; i < holes.length; i += 2) {
          traceNodeShape(ctx, group.marker.shape, holes[i], holes[i + 1], group.radius * MARKER_HOLE);
        }
        ctx.fill();
        if (group.marker.fill === "dot") {
          ctx.globalAlpha = group.alpha;
          ctx.fillStyle = group.fill;
          ctx.beginPath();
          for (let i = 0; i < holes.length; i += 2) {
            traceNodeShape(ctx, "circle", holes[i], holes[i + 1], group.radius * MARKER_DOT);
          }
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.fillStyle = colors.text;
      ctx.beginPath();
      let hasPins = false;
      for (const pos of group.positions) {
        if (!pos.fixed) continue;
        hasPins = true;
        const x = pos.x + group.radius * 0.65;
        const y = pos.y - group.radius * 0.65;
        ctx.moveTo(x + 4, y);
        ctx.arc(x, y, 4, 0, Math.PI * 2);
      }
      if (hasPins) ctx.fill();
    }
    ctx.setLineDash([]);
    ctx.lineJoin = "miter";
    ctx.globalAlpha = 1;
    // A linked note outside the Notebook wears a dashed ring (the stats line names it).
    const outside = visibleNodes.filter((v) => v.node.data.referencedOnly);
    if (outside.length > 0) {
      const gap = 3.5 / this.cameraScale;
      ctx.save();
      ctx.strokeStyle = colors.muted;
      ctx.lineWidth = 1.25 / Math.max(this.cameraScale, 0.5);
      ctx.setLineDash([3 / this.cameraScale, 2.5 / this.cameraScale]);
      ctx.beginPath();
      for (const v of outside) {
        ctx.moveTo(v.pos.x + v.radius + gap, v.pos.y);
        ctx.arc(v.pos.x, v.pos.y, v.radius + gap, 0, Math.PI * 2);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Label cull-or-cluster pass. A label for every visible node
    // produces a hairball at the default 50-node view, so we
    // (a) density-cull labels per 100×100 screen-px cell
    // when the graph is dense, and (b) greedily resolve any remaining bbox
    // overlaps so labels read cleanly.
    const labelKey = [
      this.positionGeneration, this.cameraX, this.cameraY, this.cameraScale,
      w, h, dpr, this.hoverNodeId, this.selectedNodeId, this.draggingNodeId,
      [...this.hiddenRoles].join("|"),
    ].join(";");
    let labelLayer = this.labelLayer;
    if (!labelLayer) this.labelLayer = labelLayer = document.createElement("canvas");
    const layerWidth = Math.max(1, Math.round(w * dpr));
    const layerHeight = Math.max(1, Math.round(h * dpr));
    const resizeLayer = labelLayer.width !== layerWidth || labelLayer.height !== layerHeight;
    if (resizeLayer) {
      labelLayer.width = layerWidth;
      labelLayer.height = layerHeight;
    }
    if (resizeLayer || focusFading || this.labelLayerKey !== labelKey
      || this.labelLayerLayout !== this.layout || this.labelLayerColors !== colors) {
      const labelCtx = labelLayer.getContext("2d");
      if (labelCtx) {
        labelCtx.setTransform(1, 0, 0, 1, 0, 0);
        labelCtx.clearRect(0, 0, layerWidth, layerHeight);
        this.drawNodeLabels(labelCtx, visibleNodes, colors, w, h, labelEdges);
        this.labelLayerKey = labelKey;
        this.labelLayerLayout = this.layout;
        this.labelLayerColors = colors;
      }
    }
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.drawImage(labelLayer, 0, 0, w, h);
    ctx.restore();

    // Selection ring. Drawn last so it sits above edges and node borders.
    // A selected node hidden by a chip filter keeps its selection but is not
    // drawn until the filter shows it again.
    if (this.selectedNodeId) {
      const pos = positionMap.get(this.selectedNodeId);
      if (pos && this.filteredNodeIds.has(this.selectedNodeId)) {
        ctx.save();
        ctx.globalAlpha = focus.nodeAlpha(this.selectedNodeId);
        ctx.lineWidth = 3 / Math.max(this.cameraScale, 0.5);
        ctx.strokeStyle = colors.accent;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, this.worldNodeRadius(NODE_RADIUS_HOVER + 6), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    ctx.restore();

    // Smooth fade-in for the first ~220ms after warmup.
    const elapsedSinceFirst = performance.now() - this.firstPaintAt;
    const fade = this.firstPaintAt === 0
      ? 0
      : Math.min(1, elapsedSinceFirst / FADE_IN_MS);
    if (!bitmap) canvas.style.opacity = String(0.001 + 0.999 * fade);

    // The dim fade has no physics to drive it; queue frames until it lands.
    if (focusFading) this.requestStaticPaint();
  }

  /**
   * label pass. Three stages, all on the resting graph: a hover,
   * a click or the focus it starts never changes a label's box, side or lines.
   *   1. Score: the note that was active when the graph opened and its
   *      neighbours, recently modified notes, and hubs.
   *   2. Density cull: bucket nodes into 100×100 screen-px cells and cap how
   *      many labels can render per cell (dense graphs only).
   *   3. Placement: greedy by score. Each label tries below, above, right,
   *      left, then the corners, and takes a spot clear of every node disk
   *      and earlier label; it leaves "below" for a free spot only when that
   *      saves two or more edge crossings. No label covers a dot.
   *
   * Labels draw lowest score first, each on a plate; the hovered, dragged or
   * selected label draws last, outlined, and when it found no spot it draws
   * on top at its first spot clear of dots, without taking a spot. The cell and overlap math runs in screen space so the
   * heuristic adapts to pan + zoom, and type stays a constant on-screen size.
   */
  private drawNodeLabels(
    ctx: CanvasRenderingContext2D,
    visibleNodes: ReadonlyArray<{
      node: LiveNode;
      pos: PositionSnapshot;
      isHover: boolean;
      isDragging: boolean;
      radius: number;
    }>,
    colors: ResolvedThemeColors,
    canvasWidth: number,
    canvasHeight: number,
    edges: ReadonlyArray<readonly [number, number, number, number]> = [],
  ): void {
    if (visibleNodes.length === 0) return;

    const selectedId = this.selectedNodeId;
    const focus = this.neighborhoodFocus;
    const anchors = new Set<string>();
    for (const v of visibleNodes) {
      const id = v.node.id;
      if (v.isHover || v.isDragging || id === selectedId) anchors.add(id);
    }

    const canvas = this.canvasEl ?? ctx.canvas;
    const fontPx = 12;
    const labelFont = canvasFont(canvas, fontPx);
    const rolesKey = this.hiddenRoles ? [...this.hiddenRoles].join("|") : "";
    const placementKey = [
      this.positionGeneration ?? 0,
      this.cameraX,
      this.cameraY,
      this.cameraScale,
      canvasWidth,
      canvasHeight,
      rolesKey,
      labelFont,
      visibleNodes.length,
      edges.length,
    ].join(";");

    const buildNodeSpots = (
      sx: number,
      sy: number,
      width: number,
      labelHeight: number,
      restRadius: number,
    ): { spots: LabelRect[]; sides: number } => {
      const box = (centerX: number, top: number, boxWidth: number): LabelRect => ({
        left: centerX - boxWidth / 2 - LABEL_RECT_PAD_X,
        right: centerX + boxWidth / 2 + LABEL_RECT_PAD_X,
        top: top - LABEL_RECT_PAD_Y,
        bottom: top + labelHeight + LABEL_RECT_PAD_Y,
      });
      const r = restRadius;
      // Labels under or over a dot near the canvas edge slide inward rather
      // than being cut by the edge (a 520 px window cut "01 - pET28a Exp…").
      const below = clampLabelRectX(box(sx, sy + r + LABEL_STACK_GAP_PX, width), 0, canvasWidth);
      const above = clampLabelRectX(box(sx, sy - r - LABEL_STACK_GAP_PX - labelHeight, width), 0, canvasWidth);
      // A dot whose disk is partly on the canvas keeps a side label that slides along the edge.
      const side = (centerX: number): LabelRect => {
        const rect = box(centerX, sy - labelHeight / 2, width);
        return sy + r > 0 && sy - r < canvasHeight ? clampLabelRectY(rect, 0, canvasHeight) : rect;
      };
      const right = side(sx + r + LABEL_SIDE_GAP_PX + width / 2);
      const left = side(sx - r - LABEL_SIDE_GAP_PX - width / 2);
      // The four corners, tried after the four sides.
      const k = r * 0.75 + LABEL_STACK_GAP_PX;
      const corner = (dx: number, dy: number): LabelRect =>
        box(sx + dx * (k + width / 2), dy > 0 ? sy + k : sy - k - labelHeight, width);
      // A spot only counts when the whole label is on the canvas (the resolver
      // keeps a label that is merely partly on screen); with none, no label.
      const inside = (rect: LabelRect): boolean => rect.left >= 0 && rect.right <= canvasWidth
        && rect.top >= 0 && rect.bottom <= canvasHeight;
      const spots = [below, above, right, left].filter(inside);
      if (spots.length === 0) return { spots, sides: 0 };
      const sides = spots.length;
      spots.push(...[corner(1, 1), corner(-1, 1), corner(1, -1), corner(-1, -1)].filter(inside));
      return { spots, sides };
    };

    let cached = this.labelPlacementCache;
    if (
      !cached
      || cached.key !== placementKey
      || cached.layout !== this.layout
      || cached.filtered !== this.filteredNodeIds
    ) {
      const degreeById = this.layoutNodeDegrees();
      const boostById = this.labelBoosts();
      const dense = visibleNodes.length > LABEL_DENSE_NODE_THRESHOLD;
      const originX = canvasWidth / 2 - this.cameraX;
      const originY = canvasHeight / 2 - this.cameraY;
      // The resting disk radius in screen px (a hovered disk grows, a selected
      // one gains a ring; neither moves a label).
      const restRadius = Math.max(1, Math.round(this.worldNodeRadius(NODE_RADIUS) * this.cameraScale));

      // Stage 1 — score each visible node once.
      const densityNodes: LabelDensityNode[] = [];
      const scoreById = new Map<string, number>();
      for (const v of visibleNodes) {
        const id = v.node.id;
        const score =
          (v.pos.fixed ? 200 : 0)
          + (boostById.get(id) ?? 0)
          + Math.min(degreeById.get(id) ?? 0, LABEL_DEGREE_CAP) * 18
          - (String(v.node.data.title ?? "").length > 24 ? 6 : 0);
        scoreById.set(id, score);
        densityNodes.push({
          id,
          x: originX + v.pos.x * this.cameraScale,
          y: originY + v.pos.y * this.cameraScale,
          priority: score,
        });
      }

      // Stage 2 — density cull (dense graphs only).
      const culled = dense
        ? cullLabelsByDensity(densityNodes, {
            cellW: LABEL_DENSITY_CELL_PX,
            cellH: LABEL_DENSITY_CELL_PX,
            thresholdPerCell: LABEL_DENSITY_PER_CELL,
          }).culled
        : EMPTY_CULLED;

      // Stage 3 — place the survivors. Every dot, at its resting size, keeps
      // labels off it.
      const obstacles: Array<{ x: number; y: number; radius: number }> = [];
      for (const v of visibleNodes) {
        obstacles.push({
          x: originX + v.pos.x * this.cameraScale,
          y: originY + v.pos.y * this.cameraScale,
          radius: restRadius + 3,
        });
      }

      const lineHeight = Math.max(10, fontPx * 1.25);
      const widths = this.labelWidthCache.get(labelFont) ?? new Map<string, number>();
      this.labelWidthCache.set(labelFont, widths);
      const candidates: OverlapCandidate[] = [];
      const sideCandidates: OverlapCandidate[] = [];
      const labels = new Map<string, { lines: string[]; width: number; hasSpots: boolean }>();
      ctx.save();
      const measure = (text: string): number => {
        let measured = widths.get(text);
        if (measured === undefined) {
          ctx.font = labelFont;
          measured = ctx.measureText(text).width;
          widths.set(text, measured);
        }
        return measured;
      };
      // Every visible title's lines first, so two names that a cut would make
      // read alike keep their ends.
      const titles = new Map<string, string>();
      for (const v of visibleNodes) {
        if (v.node.data.title) titles.set(v.node.id, v.node.data.title);
      }
      const wrapped = wrapGraphLabels(titles, (_id, title, keepEnd) =>
        this.canvasLabel(title, labelFont, measure, keepEnd));
      for (const v of visibleNodes) {
        const id = v.node.id;
        const lines = wrapped.get(id) ?? [];
        if (lines.length === 0) continue;
        const width = Math.max(...lines.map(measure));
        const labelHeight = lineHeight * lines.length;
        const sx = originX + v.pos.x * this.cameraScale;
        const sy = originY + v.pos.y * this.cameraScale;
        const { spots, sides } = buildNodeSpots(sx, sy, width, labelHeight, restRadius);
        labels.set(id, { lines, width, hasSpots: spots.length > 0 });
        if (spots.length === 0 || culled.has(id)) continue;
        const score = scoreById.get(id) ?? 0;
        const candidate = { id, rect: spots[0], alternates: spots.slice(1), score };
        candidates.push(candidate);
        sideCandidates.push({ ...candidate, alternates: spots.slice(1, sides) });
      }
      ctx.restore();

      const plainOptions = {
        viewport: { left: 0, right: canvasWidth, top: 0, bottom: canvasHeight },
        obstacles,
        maxLabels: dense
          ? LABEL_MAX_UNPINNED + Math.max(0, Math.floor((this.cameraScale - 0.5) * 14))
          : Number.POSITIVE_INFINITY,
      };
      const screenEdges = edges.map(([ax, ay, bx, by]) => [
        originX + ax * this.cameraScale, originY + ay * this.cameraScale,
        originX + bx * this.cameraScale, originY + by * this.cameraScale,
      ] as const);
      let { placed } = resolveLabelOverlaps(candidates, {
        ...plainOptions,
        segments: screenEdges,
        firstSpotBias: 1,
      });
      // Never fewer labels than plain first-fit over the four sides (which
      // leaves "below" only when below is taken).
      const plain = resolveLabelOverlaps(sideCandidates, plainOptions).placed;
      if (plain.length > placed.length) placed = plain;
      placed = labelsOffEdges(placed, candidates, obstacles, screenEdges);
      cached = {
        key: placementKey,
        layout: this.layout,
        filtered: this.filteredNodeIds,
        placed,
        placedIds: new Set(placed.map((p) => p.id)),
        labels,
        obstacles,
        originX,
        originY,
        restRadius,
        labelFont,
        lineHeight,
      };
      this.labelPlacementCache = cached;
    }

    const labelCache = cached;
    // A focused label the resting placement left out draws last, on top, at
    // its first spot clear of dots; it takes no spot from another label.
    const extra: Array<{ id: string; rect: LabelRect }> = [];
    if (anchors.size > 0) {
      for (const v of visibleNodes) {
        const id = v.node.id;
        if (!anchors.has(id) || labelCache.placedIds.has(id)) continue;
        const meta = labelCache.labels.get(id);
        if (!meta || !meta.hasSpots) continue;
        const sx = labelCache.originX + v.pos.x * this.cameraScale;
        const sy = labelCache.originY + v.pos.y * this.cameraScale;
        const { spots } = buildNodeSpots(
          sx,
          sy,
          meta.width,
          labelCache.lineHeight * meta.lines.length,
          labelCache.restRadius,
        );
        if (spots.length === 0) continue;
        const clear = spots.find((rect) => labelCache.obstacles.every((disk) => !rectOverlapsDisk(rect, disk)));
        extra.push({ id, rect: clear ?? spots[0] });
      }
    }
    // Lowest score first; the focused labels last, so they land on top.
    const order = [
      ...labelCache.placed.filter((p) => !anchors.has(p.id)).reverse(),
      ...labelCache.placed.filter((p) => anchors.has(p.id)),
      ...extra,
    ];
    if (order.length === 0) return;

    // Each label replaces paint()'s world transform with a screen-px one at its spot.
    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.lineWidth = 1;
    for (const { id, rect } of order) {
      const label = labelCache.labels.get(id);
      if (!label) continue;
      const alpha = focus.nodeAlpha(id);
      const x = (rect.left + rect.right) / 2;
      const y = rect.top + LABEL_RECT_PAD_Y;
      ctx.setTransform(dpr, 0, 0, dpr, Math.round(x * dpr), Math.round(y * dpr));
      // Plate: an opaque pill in the canvas colour, so no line passes through
      // a letter. The focused label's pill is outlined.
      traceRoundedRect(ctx, -label.width / 2 - 4, -2, label.width + 8, labelCache.lineHeight * label.lines.length + 4, 4);
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.canvasBg;
      ctx.fill();
      ctx.globalAlpha = alpha;
      if (anchors.has(id)) {
        ctx.strokeStyle = colors.stroke;
        ctx.stroke();
      }
      ctx.font = labelCache.labelFont;
      ctx.fillStyle = colors.text;
      label.lines.forEach((line, index) => ctx.fillText(line, 0, index * labelCache.lineHeight));
    }
    ctx.restore();
  }

  /** Label-score boosts for the note that was active when the graph opened,
   *  its neighbours, and the most recently modified notes. Computed once per
   *  layout, so a frame only reads the map. */
  private labelBoosts(): ReadonlyMap<string, number> {
    const cached = this.labelBoostCache;
    if (cached?.layout === this.layout) return cached.boosts;
    const boosts = new Map<string, number>();
    const add = (id: string, value: number): void => {
      boosts.set(id, (boosts.get(id) ?? 0) + value);
    };
    const activePath = graphContextPath(this.app);
    const recent: Array<{ id: string; mtime: number }> = [];
    for (const node of this.layout.getNodes()) {
      if (activePath !== null && node.data.path === activePath) {
        add(node.id, ACTIVE_NOTE_LABEL_BOOST);
        for (const neighbor of this.layout.neighbors(node.id)) add(neighbor, ACTIVE_NEIGHBOR_LABEL_BOOST);
      }
      if (node.data.referencedOnly) continue;
      const file = this.app.vault?.getAbstractFileByPath?.(node.data.path);
      const mtime = file instanceof TFile ? file.stat?.mtime : undefined;
      if (typeof mtime === "number" && Number.isFinite(mtime)) recent.push({ id: node.id, mtime });
    }
    recent.sort((a, b) => b.mtime - a.mtime);
    recent.slice(0, RECENT_LABEL_COUNT).forEach((entry, index) => {
      // The newest note gets the full boost, the eighth about half of it.
      add(entry.id, RECENT_LABEL_BOOST * (1 - index / (RECENT_LABEL_COUNT * 2)));
    });
    this.labelBoostCache = { layout: this.layout, boosts };
    return boosts;
  }

  /** Canvas label lines for a title in a font: the whole title, wrapped to
   *  two lines when it is long (see wrapGraphLabel). */
  private canvasLabel(title: string | undefined, font: string, measure: (text: string) => number, keepEnd = false): string[] {
    if (!title) return [];
    const key = `${font}\n${keepEnd ? "e" : ""}\n${title}`;
    let lines = this.canvasLabelCache.get(key);
    if (lines === undefined) {
      lines = wrapGraphLabel(title, CANVAS_LABEL_LINE_PX, CANVAS_LABEL_MAX_PX, measure, keepEnd);
      this.canvasLabelCache.set(key, lines);
    }
    return lines;
  }

  /** Count of edges incident on each visible-graph node. Used by drawNodeLabels
   *  to prioritize labels of well-connected hubs over leaves. */
  private layoutNodeDegrees(): Map<string, number> {
    const cached = this.nodeDegreeCache;
    if (cached?.layout === this.layout && cached.filtered === this.filteredNodeIds) return cached.degrees;
    const degrees = new Map<string, number>();
    for (const node of this.layout.getNodes()) degrees.set(node.id, 0);
    for (const edge of this.layoutEdges()) {
      if (!this.filteredNodeIds.has(edge.source) || !this.filteredNodeIds.has(edge.target)) {
        continue;
      }
      degrees.set(edge.source, (degrees.get(edge.source) ?? 0) + 1);
      degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
    }
    this.nodeDegreeCache = { layout: this.layout, filtered: this.filteredNodeIds, degrees };
    return degrees;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Camera helpers
  // ──────────────────────────────────────────────────────────────────────

  private ensureCanvasSize(): void {
    const canvas = this.canvasEl;
    const wrap = this.canvasWrapEl;
    if (!canvas || !wrap) return;
    const dpr = window.devicePixelRatio || 1;
    // The list is an overlay; the drawing keeps its size when it opens.
    const w = Math.max(1, wrap.clientWidth);
    const h = wrap.clientHeight;
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }

  private worldNodeRadius(screenRadius: number): number {
    return screenRadius / Math.max(this.cameraScale, 0.6);
  }

  /** Zoom about the canvas centre; the kernel clamps the scale. */
  private zoomBy(factor: number): void {
    const { x, y, scale } = this.interactionKernel.camera;
    this.interactionKernel.setCamera({ x, y, scale: scale * factor });
    const ratio = this.cameraScale / scale;
    this.interactionKernel.setCamera({ x: x * ratio, y: y * ratio, scale: this.cameraScale });
    this.autoFitActive = false;
    this.requestStaticPaint();
  }

  private fitCameraToBounds(positions?: readonly PositionSnapshot[]): void {
    const wrap = this.canvasWrapEl;
    const w = this.canvasEl?.clientWidth || wrap?.clientWidth || 800;
    const h = wrap?.clientHeight ?? 480;
    const labelled = this.labelledFit(positions, w, h);
    if (labelled) {
      this.interactionKernel.applyFit(labelled, 0);
      return;
    }
    const bounds = this.visibleLayoutBounds(positions) ?? this.layout.bounds();
    this.interactionKernel.fit(bounds, { width: w, height: h }, {
      minScale: 0,
      maxScale: 1.6,
    });
  }

  /**
   * A graph whose every name is drawn fits by its dots and names together,
   * up to 2.5x, so a few notes fill the canvas instead of a small patch in
   * its centre. Names keep their size; the fit reads positions only, so the
   * same graph opens the same way every time.
   */
  private labelledFit(
    snapshot: readonly PositionSnapshot[] | undefined,
    width: number,
    height: number,
  ): ReadableGraphFit | null {
    const shown = this.filteredNodeIds;
    const canvas = this.canvasEl;
    if (shown.size === 0 || shown.size > LABEL_DENSE_NODE_THRESHOLD || !canvas) return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const titles = new Map(this.graph.nodes.map((node) => [node.id, node.title]));
    const font = canvasFont(canvas, 12);
    ctx.save();
    ctx.font = font;
    const measure = (text: string): number => ctx.measureText(text).width;
    const points: LabelledGraphPoint[] = [];
    for (const pos of snapshot ?? this.layout.snapshot()) {
      if (!shown.has(pos.id)) continue;
      const lines = this.canvasLabel(titles.get(pos.id), font, measure);
      const half = lines.length ? Math.max(...lines.map(measure)) / 2 + LABEL_RECT_PAD_X : 0;
      points.push({
        x: pos.x,
        y: pos.y,
        left: Math.max(NODE_RADIUS + 3, half),
        right: Math.max(NODE_RADIUS + 3, half),
        top: NODE_RADIUS + 3,
        bottom: NODE_RADIUS + LABEL_STACK_GAP_PX + lines.length * 15 + LABEL_RECT_PAD_Y,
      });
    }
    ctx.restore();
    return computeLabelledGraphFit(points, { width, height }, {
      maxScale: LABELLED_FIT_MAX_SCALE,
      marginX: 28,
      marginY: 40,
    });
  }

  private visibleLayoutBounds(
    snapshot?: readonly PositionSnapshot[],
  ): { minX: number; maxX: number; minY: number; maxY: number } | null {
    if (this.filteredNodeIds.size === 0) return null;
    // The frame loop passes the tick's snapshot to avoid a second copy.
    const positions = snapshot ?? this.layout.snapshot();
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const pos of positions) {
      if (!this.filteredNodeIds.has(pos.id)) continue;
      if (pos.x < minX) minX = pos.x;
      if (pos.x > maxX) maxX = pos.x;
      if (pos.y < minY) minY = pos.y;
      if (pos.y > maxY) maxY = pos.y;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
    return { minX, maxX, minY, maxY };
  }

  private screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    return this.interactionKernel.screenToWorld(clientX, clientY);
  }

  private hitTest(clientX: number, clientY: number): LiveNode | null {
    return this.interactionKernel.hitTest(clientX, clientY);
  }

  /**
   * Edge hit-testing. Returns the nearest edge whose segment is
   * within `8 / cameraScale` world units of the click point, or null.
   * Tolerance is screen-pixel-stable so edges feel equally clickable at
   * any zoom level (there is no Math.max scale floor, so the
   * effective screen tolerance stays at 8 px even at zoom-out levels
   * below 0.5).
   */
  private hitTestEdge(clientX: number, clientY: number): LiveEdge | null {
    const world = this.screenToWorld(clientX, clientY);
    const tolerance = 8 / this.cameraScale;
    const toleranceSq = tolerance * tolerance;
    const gen = this.positionGeneration ?? 0;
    let positionMap =
      this.lastPositionMapCache?.layout === this.layout && this.lastPositionMapCache.generation === gen
        ? this.lastPositionMapCache.map
        : null;
    if (!positionMap) {
      positionMap = new Map(this.layout.snapshot().map((p) => [p.id, p] as const));
      this.lastPositionMapCache = { layout: this.layout, generation: gen, map: positionMap };
    }
    let nearest: { edge: LiveEdge; distSq: number } | null = null;
    for (const edge of this.layoutEdges()) {
      if (!this.filteredNodeIds.has(edge.source)) continue;
      if (!this.filteredNodeIds.has(edge.target)) continue;
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b) continue;
      const minX = a.x < b.x ? a.x : b.x;
      const maxX = a.x > b.x ? a.x : b.x;
      if (world.x < minX - tolerance || world.x > maxX + tolerance) continue;
      const minY = a.y < b.y ? a.y : b.y;
      const maxY = a.y > b.y ? a.y : b.y;
      if (world.y < minY - tolerance || world.y > maxY + tolerance) continue;
      const distSq = pointToSegmentDistSq(world.x, world.y, a.x, a.y, b.x, b.y);
      if (distSq <= toleranceSq) {
        if (!nearest || distSq < nearest.distSq) nearest = { edge, distSq };
      }
    }
    return nearest?.edge ?? null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Interaction
  // ──────────────────────────────────────────────────────────────────────

  private attachInteractions(): void {
    const canvas = this.canvasEl;
    if (!canvas || !this.canvasWrapEl) return;

    this.interactionKernel.attach(canvas, {
      hitRadius: (_item, scale) => (NODE_RADIUS + HOVER_HIT_PADDING) / Math.max(scale, 0.6),
      maxHitRadius: (scale) => (NODE_RADIUS + HOVER_HIT_PADDING) / Math.max(scale, 0.6),
      isActive: (item) => this.filteredNodeIds.has(item.id)
        && this.layout.getNode(item.id) === item.value,
      onPointerDown: (ev, node, world) => this.onPointerDown(ev, node, world),
      onNodePointerMove: (ev, _node, world) => this.onPointerMove(ev, world),
      onPointerUp: (ev) => this.onPointerUp(ev),
      onPanEnd: (moved) => { if (moved) this.autoFitActive = false; },
      onHoverMove: (ev, node) => this.onHoverMove(ev, node),
      onPointerLeave: () => this.clearHover(),
      onClick: (ev, node) => this.onClick(ev, node),
      onDoubleClick: (ev, node) => this.onDoubleClick(ev, node),
      onCameraGesture: () => { this.autoFitActive = false; },
      drawSharp: () => {
        if (!this.releaseDetachedCanvas() && this.canvasEl) this.paint(this.layout.snapshot());
      },
      drawBitmap: (bitmap, width, height) => {
        if (!this.releaseDetachedCanvas() && this.canvasEl) {
          this.paint(this.layout.snapshot(), bitmap, width, height);
        }
      },
      // The hub embed never activates this modal's scope, so Esc on the
      // focused canvas clears the node selection here as well.
      onKeyDown: (ev) => this.onCanvasKeyDown(ev),
    });

    const initialPositions = new Map(this.layout.snapshot().map((position) => [position.id, position] as const));
    this.interactionKernel.updateSpatialIndex(
      this.layout.getNodes()
        .filter((node) => this.filteredNodeIds.has(node.id))
        .flatMap((node) => {
          const position = initialPositions.get(node.id);
          return position ? [{ id: node.id, x: position.x, y: position.y, value: node }] : [];
        }),
    );
    this.spatialIndexState = {
      layout: this.layout,
      generation: this.positionGeneration ?? 0,
      filtered: this.filteredNodeIds,
    };

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.canvasWrapEl);
    }
    // Watch theme/dark-mode changes so we refresh the resolved palette and
    // the cached canvas font family.
    this.themeObserver = new MutationObserver(() => this.onThemeChange());
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    // Font settings change CSS variables without touching body classes.
    this.detachCssChangeListener();
    const workspace = this.app?.workspace;
    if (workspace && typeof workspace.on === "function") {
      this.cssChangeRef = workspace.on("css-change", () => this.onThemeChange());
    }
  }

  private onThemeChange(): void {
    this.themeColors = null;
    this.labelWidthCache.clear();
    this.labelPlacementCache = null;
    this.labelLayerKey = "";
    this.hoverCardSize = null;
    if (this.canvasEl) invalidateCanvasFont(this.canvasEl);
    this.refreshChips();
    this.requestStaticPaint();
  }

  private detachCssChangeListener(): void {
    if (!this.cssChangeRef) return;
    this.app?.workspace?.offref(this.cssChangeRef);
    this.cssChangeRef = null;
  }

  private onPointerDown(
    ev: PointerEvent,
    node: LiveNode | null,
    world: { x: number; y: number },
  ): boolean {
    if (ev.button !== 0) return false;
    // A new primary gesture is independent from any prior drag whose browser
    // did not dispatch a click (for example after pointer cancellation).
    this.suppressClickAfterPointerGesture = false;
    this.dragStartClientX = ev.clientX;
    this.dragStartClientY = ev.clientY;
    if (node) {
      this.animationPausedByNodeGesture = this.interactionKernel.hasAnimationFrame || this.largeTickInFlight;
      if (this.animationPausedByNodeGesture) this.interactionKernel.cancelFrames();
      this.draggingNodeId = node.id;
      this.dragOffsetX = world.x - node.x;
      this.dragOffsetY = world.y - node.y;
      this.hoverNodeId = null;
      this.hoverEdgeKey = null;
      if (this.hoverCardEl) setHoverCardVisible(this.hoverCardEl, false);
      // setNodePosition (which pins the node) is deferred until the
      // pointer has actually moved ≥3 px from the recorded origin so a plain
      // click-through never permanently pins the node.
      this.dragPinned = false;
    }
    if (node) this.requestStaticPaint(false);
    return node !== null;
  }

  private onPointerMove(ev: PointerEvent, world: { x: number; y: number }): void {
    if (this.draggingNodeId) {
      // suppress movement until the pointer has travelled ≥3 px from the
      // gesture origin. This prevents a stationary click-through from pinning
      // the node via the first setNodePosition call.
      if (!this.dragPinned) {
        if (Math.hypot(ev.clientX - this.dragStartClientX, ev.clientY - this.dragStartClientY) < 3) {
          return;
        }
        this.dragPinned = true;
        this.autoFitActive = false;
        this.clearEdgeSelection(false, false);
        this.hoverEdgeKey = null;
      }
      this.layout.setNodePosition(this.draggingNodeId, world.x - this.dragOffsetX, world.y - this.dragOffsetY, { reheat: false });
      this.positionGeneration += 1;
      this.requestStaticPaint(false);
      this.updateHoverCard(this.draggingNodeId, ev.clientX, ev.clientY);
    }
  }

  private onHoverMove(ev: PointerEvent, node: LiveNode | null): void {
    if (node) {
      const changed = this.hoverNodeId !== node.id || this.hoverEdgeKey !== null;
      this.hoverNodeId = node.id;
      this.hoverEdgeKey = null;
      this.updateHoverCard(node.id, ev.clientX, ev.clientY);
      if (this.canvasEl) setCanvasPointer(this.canvasEl, true);
      if (changed) this.requestStaticPaint();
    } else {
      // when no node is under the cursor, try edge hit-testing for
      // the hover affordance. Edges thicken in the paint pipeline when
      // hoverEdgeKey matches their composite key.
      const edge = this.hitTestEdge(ev.clientX, ev.clientY);
      if (edge) {
        const key = edgeKey(edge);
        if (this.hoverEdgeKey !== key || this.hoverNodeId !== null) {
          this.hoverEdgeKey = key;
          this.hoverNodeId = null;
          if (this.hoverCardEl) setHoverCardVisible(this.hoverCardEl, false);
          this.requestStaticPaint();
        }
        if (this.canvasEl) setCanvasPointer(this.canvasEl, true);
      } else {
        this.clearHover();
      }
    }
  }

  private onPointerUp(_ev: PointerEvent): void {
    const wasDraggingNode = this.draggingNodeId !== null;
    const wasPinnedDrag = this.dragPinned;
    const resumeAnimation = this.animationPausedByNodeGesture;
    this.animationPausedByNodeGesture = false;
    if (wasDraggingNode) this.suppressClickAfterPointerGesture = wasPinnedDrag;
    if (this.draggingNodeId) {
      // Leave the node pinned at its drop point. Persistence relies on the
      // engine's `fixed` flag, and users expect "I moved this here" to be
      // sticky across sessions. Double-click (handled below) releases a
      // pinned node back to free motion if the user wants the simulation to
      // re-balance the graph around it.
      this.draggingNodeId = null;
      this.dragPinned = false; // reset for next gesture
    }
    if (wasDraggingNode) {
      if (resumeAnimation && graphAnimationShouldContinue(
        performance.now(), this.animationDeadline, this.stableStreak, this.firstPaintAt, false,
      )) {
        this.requestPaint();
      } else {
        this.requestStaticPaint();
      }
    }
  }

  private onClick(ev: MouseEvent, node: LiveNode | null): void {
    if (this.suppressClickAfterPointerGesture) {
      this.suppressClickAfterPointerGesture = false;
      return;
    }
    // pointerup already cleared dragging; this fires after for plain clicks.
    if (this.draggingNodeId !== null || this.isPanning) return;
    if (ev.detail >= 2) return; // a double-click; the dblclick handler owns it
    if (node) {
      this.clearEdgeSelection();
      this.selectedNodeId = node.id;
      this.renderNodeDetail();
      this.announceNodeSelected(node);
      this.canvasEl?.focus({ preventScroll: true });
      this.requestStaticPaint();
      if (ev.metaKey || ev.ctrlKey) void this.openLink(node, ev);
      return;
    }
    // Fall through to edge hit-testing. Clicking an edge opens
    // the inspector card with relation kind + endpoint titles.
    const edge = this.hitTestEdge(ev.clientX, ev.clientY);
    if (edge) {
      this.selectEdge(edge);
    } else {
      // A background click clears both the edge and the node selection.
      this.clearEdgeSelection();
      this.clearNodeSelection();
    }
  }

  private onCanvasKeyDown(ev: KeyboardEvent): void {
    if (ev.key === "Enter" && this.selectedNodeId) {
      const selected = this.layout.getNode(this.selectedNodeId);
      if (selected) {
        ev.preventDefault();
        void this.openLink(selected, ev);
      }
      return;
    }
    if (ev.key !== "Escape" || this.selectedNodeId === null) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.clearNodeSelection();
  }

  /** Drop the persistent node selection (Esc or a background click). */
  private clearNodeSelection(): void {
    if (this.selectedNodeId === null) return;
    this.selectedNodeId = null;
    this.renderNodeDetail();
    this.requestStaticPaint();
  }

  private renderNodeDetail(): void {
    const panel = this.selectedNodeDetailEl;
    if (!panel) return;
    const node = this.selectedNodeId && this.filteredNodeIds.has(this.selectedNodeId)
      ? this.layout.getNode(this.selectedNodeId) : null;
    panel.empty();
    panel.style.display = node ? "" : "none";
    if (!node) return;
    panel.createEl("strong", { text: node.data.title || node.id, cls: "molbio-graph-node-detail-title" });
    panel.createSpan({ text: titleCase(node.data.role), cls: "molbio-graph-node-detail-role" });
    const open = panel.createEl("button", { text: "Open", attr: { type: "button" } });
    open.addEventListener("click", (ev) => { void this.openLink(node, ev); });
  }

  /**
   * Double-click opens a node. Alt-double-click preserves the pinned-node
   * release gesture for users arranging the layout.
   */
  private onDoubleClick(ev: MouseEvent, node: LiveNode | null): void {
    ev.preventDefault();
    ev.stopPropagation();
    if (!node) return;
    if (ev.altKey) {
      const live = this.layout.getNode(node.id);
      if (live?.fixed) {
        this.layout.unfix(node.id);
        this.reheat();
      }
      return;
    }
    void this.openLink(node, ev);
  }

  private async openLink(node: LiveNode, ev?: MouseEvent | KeyboardEvent): Promise<void> {
    // Unified open path (see graph-open-helpers): vault notes, link/url nodes,
    // and missing files (Obsidian's own "create" prompt). The helper centralizes
    // the logic.
    try {
      const newTab = !!(ev?.metaKey || ev?.ctrlKey);
      const file = this.app.vault.getAbstractFileByPath(node.data.path);
      const opened = file instanceof TFile
        ? (await openMolBioNote(this.app, file, ev, { paneType: newTab ? "tab" : false }), true)
        : await openGraphNote(this.app, node.data.path, { newLeaf: newTab });
      // In hubEmbed mode the hub owns lifecycle; do not close.
      if (opened && !this.hubEmbed && !newTab) this.close();
    } catch (err) {
      notify.error(`Open ${node.data.title}`, err);
    }
  }

  private clearHover(): void {
    const hadHover = this.hoverNodeId !== null || this.hoverEdgeKey !== null;
    this.hoverNodeId = null;
    // Also drop the edge hover key + repaint so the
    // accent stroke fades when the cursor leaves the canvas while
    // hovering an edge.
    this.hoverEdgeKey = null;
    if (this.canvasEl) setCanvasPointer(this.canvasEl, false);
    if (this.hoverCardEl) {
      setHoverCardVisible(this.hoverCardEl, false);
    }
    if (hadHover) this.requestStaticPaint();
  }

  /**
   * Open a FuzzySuggestModal listing all currently-visible edges.
   * Selecting an item calls `selectEdge(edge)` which mounts the inspector.
   * Provides keyboard-only access to the edge inspector.
   */
  private openEdgeSuggester(): void {
    const positions = this.layout.snapshot();
    const positionMap = new Map(positions.map((p) => [p.id, p] as const));
    const visibleEdges = this.layout.getEdges().filter((edge) =>
      this.filteredNodeIds.has(edge.source)
      && this.filteredNodeIds.has(edge.target)
      && positionMap.has(edge.source)
      && positionMap.has(edge.target),
    );
    if (visibleEdges.length === 0) {
      notify.warn("No edges currently visible. Adjust the role filter chips and try again.");
      return;
    }
    const labelForEdge = (edge: LiveEdge): string => {
      const sourceNode = this.layout.getNode(edge.source);
      const targetNode = this.layout.getNode(edge.target);
      const sourceTitle = sourceNode?.data.title ?? edge.source;
      const targetTitle = targetNode?.data.title ?? edge.target;
      const kindLabel = edge.label ?? (edge.kind ? humanizeRelationKind(edge.kind) : "related");
      return `${sourceTitle} → ${targetTitle} (${kindLabel})`;
    };
    this.edgeSuggester?.close();
    const suggester = new EdgeSuggestModal(
      this.app,
      visibleEdges,
      labelForEdge,
      (edge) => this.selectEdge(edge),
      () => {
        if (this.edgeSuggester === suggester) this.edgeSuggester = null;
      },
    );
    this.edgeSuggester = suggester;
    suggester.open();
  }

  /**
   * open the edge inspector for `edge`. Lazily mounts the panel on
   * first call and reuses it on subsequent calls.
   */
  private selectEdge(edge: LiveEdge): void {
    this.selectedEdge = { source: edge.source, target: edge.target, kind: edge.kind, label: edge.label };
    this.renderEdgeInspector();
    this.requestStaticPaint();
  }

  private clearEdgeSelection(restoreFocus = true, repaint = true): void {
    if (this.selectedEdge === null && !this.edgeDetailEl) return;
    this.selectedEdge = null;
    if (this.edgeDetailEl) {
      this.edgeDetailEl.classList.remove("is-open");
      this.edgeDetailEl.setAttribute("aria-hidden", "true");
      // Prevent the inner buttons from being
      // Tab-focusable while the inspector is invisible. `inert` is the
      // canonical mechanism; we also bump visibility for older browsers.
      this.edgeDetailEl.setAttribute("inert", "");
      this.edgeDetailEl.classList.add("is-dismissed");
    }
    // Return focus to the canvas so the
    // user's Tab cursor doesn't fall to document.body and have to
    // re-traverse modal chrome from scratch.
    if (restoreFocus) {
      queueMicrotask(() => {
        this.canvasEl?.focus({ preventScroll: true });
      });
    }
    if (repaint) this.requestStaticPaint();
  }

  private ensureEdgeDetailEl(): HTMLDivElement | null {
    if (this.edgeDetailEl) return this.edgeDetailEl;
    const wrap = this.canvasWrapEl;
    if (!wrap) return null;
    const el = wrap.createDiv({ cls: "molbio-notebook-graph-edge-detail" });
    el.setAttribute("role", "region");
    el.setAttribute("aria-label", "Selected edge inspector");
    this.edgeDetailEl = el;
    return el;
  }

  private renderEdgeInspector(): void {
    const el = this.ensureEdgeDetailEl();
    const edge = this.selectedEdge;
    if (!el || !edge) return;
    el.empty();
    // Restore tab-reachability + visibility when
    // re-rendering (clearEdgeSelection sets inert / visibility).
    el.setAttribute("aria-hidden", "false");
    el.removeAttribute("inert");
    el.classList.remove("is-dismissed");

    const sourceNode = this.layout.getNode(edge.source);
    const targetNode = this.layout.getNode(edge.target);
    const sourceTitle = sourceNode?.data.title ?? edge.source;
    const targetTitle = targetNode?.data.title ?? edge.target;
    // Title-case the relation kind so the header reads
    // consistently with the uppercase role chips below it.
    const rawKindLabel = edge.label ?? (edge.kind ? humanizeRelationKind(edge.kind) : "related");
    const kindLabel = titleCase(rawKindLabel);

    // Announce edge selection to the SR live region so
    // a screen-reader user gets audible confirmation that the inspector
    // opened and what it contains.
    this.announce(`Selected edge: ${kindLabel} from ${sourceTitle} to ${targetTitle}.`);

    const header = el.createDiv({ cls: "molbio-notebook-graph-edge-detail__header" });
    header.createSpan({ cls: "molbio-notebook-graph-edge-detail__kind", text: kindLabel });
    // Use setIcon('x') instead of raw × character
    // so the glyph matches other close buttons (e.g., list-panel) and SRs
    // don't read it as "multiplication sign".
    const closeBtn = header.createEl("button", {
      cls: "molbio-notebook-graph-edge-detail__close",
      attr: { type: "button", "aria-label": "Close edge inspector" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.clearEdgeSelection());

    const body = el.createDiv({ cls: "molbio-notebook-graph-edge-detail__body" });

    const sourceRow = body.createDiv({ cls: "molbio-notebook-graph-edge-detail__row" });
    sourceRow.createSpan({ cls: "molbio-notebook-graph-edge-detail__role", text: sourceNode?.data.role ?? "" });
    const sourceLink = sourceRow.createEl("button", {
      cls: "molbio-notebook-graph-edge-detail__link",
      text: sourceTitle,
      attr: { type: "button" },
    });
    sourceLink.addEventListener("click", () => {
      if (sourceNode) void this.openLink(sourceNode);
    });

    const arrow = body.createDiv({ cls: "molbio-notebook-graph-edge-detail__arrow" });
    arrow.setText("→");
    arrow.setAttribute("aria-hidden", "true");

    const targetRow = body.createDiv({ cls: "molbio-notebook-graph-edge-detail__row" });
    targetRow.createSpan({ cls: "molbio-notebook-graph-edge-detail__role", text: targetNode?.data.role ?? "" });
    const targetLink = targetRow.createEl("button", {
      cls: "molbio-notebook-graph-edge-detail__link",
      text: targetTitle,
      attr: { type: "button" },
    });
    targetLink.addEventListener("click", () => {
      if (targetNode) void this.openLink(targetNode);
    });

    el.classList.add("is-open");
  }

  private updateHoverCard(nodeId: string, clientX: number, clientY: number): void {
    const card = this.hoverCardEl;
    const wrap = this.canvasWrapEl;
    if (!card || !wrap) return;
    const node = this.layout.getNode(nodeId);
    if (!node) {
      setHoverCardVisible(card, false);
      this.hoverCardNodeId = null;
      this.hoverCardSize = null;
      return;
    }
    const needsRebuild =
      this.hoverCardNodeId !== nodeId
      || this.hoverCardLayout !== this.layout
      || this.hoverCardFiltered !== this.filteredNodeIds
      || !this.hoverCardSize;
    if (needsRebuild) {
      this.hoverCardNodeId = nodeId;
      this.hoverCardLayout = this.layout;
      this.hoverCardFiltered = this.filteredNodeIds;
      this.hoverCardSize = null;
      card.empty();
      card.createEl("strong", { text: node.data.title, cls: "molbio-graph-hover-card-title" });
      // A repeated title shows its folder under the title; that line replaces
      // the path line below, which would repeat it.
      const context = this.visibleTitleContexts().get(nodeId);
      if (context) {
        card.createDiv({
          text: middleTruncate(context, TITLE_CONTEXT_MAX_CHARS),
          cls: "molbio-graph-hover-card-context",
          attr: { "aria-description": node.data.path || context, "data-full-text": node.data.path || context },
        });
      }
      const role = card.createDiv({ cls: "molbio-graph-hover-card-meta" });
      role.createSpan({ text: titleCase(node.data.role), cls: "molbio-graph-hover-card-role" });
      role.createSpan({ text: " • ", cls: "molbio-graph-hover-card-sep" });
      role.createSpan({ text: titleCase(node.data.state), cls: "molbio-graph-hover-card-state" });
      if (node.data.path && !context) {
        // Show parent folder and filename; keep the full path in ARIA/data attributes instead of `title` to avoid a native tooltip.
        card.createDiv({
          text: prettifyPath(node.data.path),
          cls: "molbio-graph-hover-card-path",
          attr: {
            "aria-description": node.data.path,
            "data-full-text": node.data.path,
          },
        });
      }
    }
    const wrapRect = wrap.getBoundingClientRect();
    const padding = 30;
    const edgeMargin = 4;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    let cardWidth: number;
    let cardHeight: number;
    if (this.hoverCardSize) {
      cardWidth = this.hoverCardSize.width;
      cardHeight = this.hoverCardSize.height;
    } else {
      // Show off-screen first to measure, then clamp to wrap bounds.
      card.style.transform = `translate(${x}px, ${y}px)`;
      setHoverCardVisible(card, true);
      const cardRect = card.getBoundingClientRect();
      cardWidth = cardRect.width;
      cardHeight = cardRect.height;
      if (cardWidth > 0 && cardHeight > 0) {
        this.hoverCardSize = { width: cardWidth, height: cardHeight };
      }
    }
    const initialRight = wrapRect.left + x + cardWidth;
    const initialBottom = wrapRect.top + y + cardHeight;
    y = clientY - wrapRect.top - cardHeight - padding;
    if (y < edgeMargin) y = clientY - wrapRect.top - cardHeight / 2;
    if (initialRight > wrapRect.right - edgeMargin) {
      x = clientX - wrapRect.left - cardWidth - padding;
    }
    if (initialBottom > wrapRect.bottom - edgeMargin) {
      y = clientY - wrapRect.top - cardHeight - padding;
    }
    const maxX = Math.max(edgeMargin, wrapRect.width - cardWidth - edgeMargin);
    const maxY = Math.max(edgeMargin, wrapRect.height - cardHeight - edgeMargin);
    x = Math.max(edgeMargin, Math.min(x, maxX));
    y = Math.max(edgeMargin, Math.min(y, maxY));
    card.style.transform = `translate(${x}px, ${y}px)`;
    setHoverCardVisible(card, true);
  }

  private onResize(): void {
    this.hoverCardSize = null;
    this.ensureCanvasSize();
    this.requestStaticPaint();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Hydrate the engine and the hidden-role chip set from settings, if a
   * snapshot exists. Called from the constructor before recomputing the
   * filtered-node set. Stale node ids (notes deleted between sessions) are
   * silently dropped — they simply do not match anything in the engine.
   */
  private restoreFromSettings(): void {
    const saved = this.plugin?.settings?.notebookGraphLayout;
    if (!saved || saved.version !== 1) return;
    let appliedAny = false;
    if (saved.positions && typeof saved.positions === "object") {
      const positionEntries: Array<{ id: string; x: number; y: number; fixed: boolean }> = [];
      for (const [id, pos] of Object.entries(saved.positions)) {
        if (!pos || typeof pos !== "object") continue;
        const x = Number((pos as { x?: unknown }).x);
        const y = Number((pos as { y?: unknown }).y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        positionEntries.push({ id, x, y, fixed: (pos as { fixed?: unknown }).fixed === true });
      }
      if (positionEntries.length) {
        this.layout.applySerializedLayout({
          version: 1,
          nodes: positionEntries,
        });
        this.positionGeneration += 1;
        // A snapshot that covers only a few nodes (for example one pinned
        // node) is not a curated layout: every other node still sits on the
        // seed rings. Treat it like a fresh open so warmup and auto-fit run;
        // pinned nodes stay fixed through warmup.
        const nodeIds = new Set(this.layout.getNodes().map((node) => node.id));
        const matched = positionEntries.filter((entry) => nodeIds.has(entry.id)).length;
        appliedAny = nodeIds.size > 0 && matched >= Math.ceil(nodeIds.size * 0.9);
      }
    }
    if (saved.filters?.hiddenRoles && Array.isArray(saved.filters.hiddenRoles)) {
      for (const role of saved.filters.hiddenRoles) {
        if (typeof role === "string" && role) this.hiddenRoles.add(role);
      }
    }
    this.restoredFromSnapshot = appliedAny;
  }

  /**
   * Capture the curated layout + filter state and write it through to
   * settings. Best-effort: any I/O failure is logged but never thrown — we
   * are firing this from onClose() and the modal is already gone.
   */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const snapshot = this.layout.serializeLayout();
      const positions: Record<string, { x: number; y: number; fixed: boolean }> = {};
      for (const entry of snapshot.nodes) {
        positions[entry.id] = { x: entry.x, y: entry.y, fixed: entry.fixed };
      }
      const hiddenRoles = [...this.hiddenRoles].sort();
      const hasPositions = snapshot.nodes.length > 0;
      const hasFilters = hiddenRoles.length > 0;
      if (!hasPositions && !hasFilters) {
        // Nothing curated this session. Leave any previous snapshot intact so
        // a brief "open and close" does not silently wipe the user's
        // accumulated layout — only the explicit Reset button does that.
        return;
      }
      plugin.settings.notebookGraphLayout = {
        positions,
        filters: { hiddenRoles },
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist notebook graph layout:", err);
    }
  }

  /**
   * Discard the saved positions, drop every pinned position, and re-run the
   * simulation. Called by the "Reset" button. Layout only: role filters are
   * kept, both on screen and in the saved settings.
   */
  private resetLayout(): void {
    this.largeTickGeneration += 1;
    this.restoredFromSnapshot = false;
    // Unpin every node so nothing carries over from the old curated state.
    for (const node of this.layout.getNodes()) {
      if (node.fixed) this.layout.unfix(node.id);
    }
    this.positionGeneration += 1;
    this.labelPlacementCache = null;
    this.lastPositionMapCache = null;
    if (this.plugin?.settings && this.plugin.settings.notebookGraphLayout !== undefined) {
      const hiddenRoles = [...this.hiddenRoles].sort();
      this.plugin.settings.notebookGraphLayout = hiddenRoles.length
        ? { positions: {}, filters: { hiddenRoles }, version: 1, savedAt: Date.now() }
        : undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear notebook graph layout:", err);
        }
      })();
    }
    // Re-warm and fade the simulation so the reset feels like a fresh open.
    void this.startWarmupAndAnimation();
    this.announce("Layout reset. Role filters kept.");
    notify.ok("Notebook graph layout reset.");
  }

  /**
   * Emit the live notebook graph as an Excalidraw
   * scene, write it next to the active note (root if no active note), and
   * open it in the Excalidraw view when the plugin is installed. Mirrors the
   * write/open dance from connections-center-modal.ts:exportToExcalidraw —
   * same loader spinner, same path-normalisation guard for the vault root,
   * same `vault.adapter.exists` short-circuit so re-export overwrites cleanly.
   */
  private async exportToExcalidraw(
    chipEl?: HTMLButtonElement,
    chipIconEl?: HTMLElement,
  ): Promise<void> {
    if (chipEl && chipIconEl) {
      chipEl.disabled = true;
      chipEl.classList.add("is-loading");
      chipEl.setAttribute("aria-busy", "true");
      setIcon(chipIconEl, "loader-2");
    }
    try {
      // The role chips define the visible graph. Export the same nodes and
      // only edges whose two endpoints are visible, so a filtered hand-off
      // cannot disclose records that the current graph view has hidden.
      const visibleNodes = this.graph.nodes.filter((node) => this.filteredNodeIds.has(node.id));
      if (visibleNodes.length === 0) {
        notify.warn("No notebook graph nodes are visible for export. Adjust the role filters and try again.");
        return;
      }
      // The current node positions live in the live ForceLayout — use them so
      // the exported scene matches what the user is looking at right now,
      // rather than re-running the layout cold.
      const liveNodes = this.layout.getNodes();
      const livePosById = new Map<string, { x: number; y: number }>();
      for (const n of liveNodes) livePosById.set(n.id, { x: n.x, y: n.y });

      const activeFile = this.app.workspace.getActiveFile();
      const activeBasename = activeFile && activeFile.extension.toLowerCase() === "md"
        ? activeFile.basename
        : "";
      const title = activeBasename
        ? `Notebook Graph — ${activeBasename}`
        : "Notebook Graph";

      const exNodes = visibleNodes.map((n) => {
        const pos = livePosById.get(n.id);
        return {
          id: n.id,
          label: n.title || n.path,
          kind: n.role,
          x: pos?.x,
          y: pos?.y,
        };
      });
      const idByPath = new Map<string, string>();
      for (const n of visibleNodes) idByPath.set(n.path, n.id);
      const exEdges = this.graph.relations
        .map((rel) => {
          const source = idByPath.get(rel.fromPath);
          const target = idByPath.get(rel.toPath);
          if (!source || !target) return null;
          return { source, target, label: rel.label };
        })
        .filter((e): e is { source: string; target: string; label: string } => e !== null);

      const scene = graphToExcalidraw({
        title,
        nodes: exNodes,
        edges: exEdges,
        sourceNotePath: activeFile?.path,
      });
      // emit a clickable Source: [[…]] line tied to the
      // active note so deep-links survive Excalidraw plugin disable.
      // Keep the fallback wiki-link qualified: a title/basename is friendly in
      // the scene title, but may point to the wrong note when the vault has
      // duplicate basenames in different folders.
      const body = wrapForObsidian(scene, activeFile ? { sourceNoteName: activeFile.path } : undefined);

      // Normalize vault-root `parent.path` ("/") to "" so joined export paths do not start with "//".
      const rawFolder = activeFile?.parent?.path ?? "";
      const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
      const safeBase = (activeBasename
        ? `${activeBasename}-notebook-graph`
        : "Notebook Graph"
      ).replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").trim();
      const path = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;

      const finalPath = findUnusedVaultPath(this.app, path, ".excalidraw.md");
      const sources = [...new Set([...(activeFile ? [activeFile.path] : []), ...visibleNodes.filter(node => !node.referencedOnly || this.app.vault.getAbstractFileByPath(node.path)).map(node => node.path)])];
      const captured = await captureStandaloneExportPrivacy(this.app, sources);
      const includesPrivate = captured.isPrivate || captured.matches([finalPath, body, title, ...exNodes.map(node => node.label), ...exEdges.map(edge => edge.label)].join("\n"));
      const privacy = await prepareStandaloneExport(this.app, sources, includesPrivate,
        includesPrivate ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured, {
          title: "Save private graph",
          body: "This graph includes data from a private note. Save it as private?",
          confirm: "Save as private",
        });
      const content = privacy.isPrivate ? mutateSourceFrontmatter(body, fm => { fm.private = true; }) : body;
      const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path: finalPath, content });
      const target: TFile | null = created instanceof TFile ? created : null;

      if (!target) {
        notify.ok(`Excalidraw scene written to ${finalPath}.`);
        return;
      }
      if (isExcalidrawInstalled(this.app)) {
        await openInExcalidraw(this.app, target);
        // Hand the user off to the Excalidraw editor cleanly.
        // In hubEmbed mode the hub owns lifecycle; do not close.
        if (!this.hubEmbed) this.close();
      } else {
        notify.warn(
          `Excalidraw scene written to ${finalPath}. Install Obsidian-Excalidraw-Plugin via Community Plugins to view it inline.`,
        );
      }
    } catch (err) {
      if (!(err instanceof StandaloneExportCancelled)) notify.error("Export notebook graph to Excalidraw", err);
    } finally {
      if (chipEl && chipIconEl) {
        chipEl.disabled = false;
        chipEl.classList.remove("is-loading");
        chipEl.removeAttribute("aria-busy");
        setIcon(chipIconEl, "image-down");
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Theme / palette
  // ──────────────────────────────────────────────────────────────────────

  private colorPalette(): ResolvedThemeColors {
    if (this.themeColors) return this.themeColors;
    // Read inside the view, where the plugin sets its accents, so a selected node's ring and
    // edge take the role's text blue (lighter in dark, for contrast). Until the view is in the page
    // the body is read, and that reading is not kept, so a later redraw cannot change the colour.
    const scope = this.canvasEl?.isConnected ? this.canvasEl : this.rootEl?.isConnected ? this.rootEl : null;
    const styles = getComputedStyle(scope ?? document.body);
    const role = new Map<string, string>();
    for (const r of ROLE_PALETTE) {
      const value = styles.getPropertyValue(roleColorToken(r)).trim()
        || styles.getPropertyValue(`--molbio-color-${r}`).trim();
      if (value) role.set(r, value);
    }
    const accent = styles.getPropertyValue("--text-accent").trim() || styles.getPropertyValue("--interactive-accent").trim() || "#5b8def";
    const text = styles.getPropertyValue("--text-normal").trim() || "#222";
    const muted = styles.getPropertyValue("--text-muted").trim() || "#888";
    const border = styles.getPropertyValue("--background-modifier-border").trim() || "#aaa";
    // Forced colours repaint the canvas's wrapper in the system Canvas colour, so a
    // hollow marker's hole and a label's halo take that colour, not the token's.
    const canvasBg = window.matchMedia?.("(forced-colors: active)").matches
      ? "Canvas"
      : styles.getPropertyValue("--background-primary-alt").trim() || "#222";

    const fallback = (raw: string): string => {
      const idx = Math.abs(hashRole(raw)) % FALLBACK_HUES.length;
      return FALLBACK_HUES[idx];
    };

    const colors: ResolvedThemeColors = {
      role,
      accent,
      text,
      muted,
      stroke: border,
      canvasBg,
      edge: muted,
      // edge hover stroke. Sits between muted edge and accent so
      // hover and selection are visually distinct.
      edgeHover: text,
      fallbackForRole: fallback,
      mono: document.body.classList.contains("molbio-theme-mono"),
    };
    if (scope) this.themeColors = colors;
    return colors;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

interface ResolvedThemeColors {
  role: Map<string, string>;
  accent: string;
  text: string;
  muted: string;
  stroke: string;
  canvasBg: string;
  edge: string;
  /** lighter accent used for edge hover (non-selected) so it reads
   * as a transient affordance rather than a final selection. */
  edgeHover: string;
  fallbackForRole: (role: string) => string;
  /** Monotone: nodes take their role's marker (see roleMarker). */
  mono?: boolean;
}

type RoleShape = "circle" | "square" | "diamond" | "triangle" | "hexagon";
type RoleFill = "solid" | "hollow" | "dot";
interface RoleMarker { shape: RoleShape; fill: RoleFill }
const ROLE_SHAPES: readonly RoleShape[] = ["circle", "square", "diamond", "triangle", "hexagon"];
const ROLE_FILLS: readonly RoleFill[] = ["solid", "hollow", "dot"];
/** In Monotone the role greys sit close together, so each built-in role has a
 * marker of its own, a shape and a fill (hollow, or hollow with a centre dot),
 * on its canvas node, its chip's swatch and its Nodes list dot (styles.css). */
const ROLE_MARKER: Record<string, string> = {
  construct: "circle solid", material: "circle dot", project: "circle hollow",
  note: "square solid", protocol: "square hollow", analysis: "square dot",
  report: "diamond solid", experiment: "diamond hollow", evidence: "diamond dot",
  protein: "triangle solid", primer: "triangle hollow", artifact: "triangle dot",
  stock: "hexagon solid", source: "hexagon hollow", trace: "hexagon dot",
};
const PLAIN_MARKER: RoleMarker = { shape: "circle", fill: "solid" };
/** A hollow marker's inside, and a dotted marker's dot, as shares of its size. */
const MARKER_HOLE = 0.5;
const MARKER_DOT = 0.24;

function roleMarker(role: string): RoleMarker {
  // Own keys only: a custom role named "constructor" or "__proto__" must not
  // find an inherited member.
  const named = Object.hasOwn(ROLE_MARKER, role) ? ROLE_MARKER[role].split(" ") : undefined;
  if (named) return { shape: named[0] as RoleShape, fill: named[1] as RoleFill };
  const h = Math.abs(hashRole(role));
  return { shape: ROLE_SHAPES[h % ROLE_SHAPES.length], fill: ROLE_FILLS[Math.floor(h / ROLE_SHAPES.length) % ROLE_FILLS.length] };
}

function markerAttrs(role: string): Record<string, string> {
  const marker = roleMarker(role);
  return { "data-shape": marker.shape, "data-fill": marker.fill };
}

/** Add one node's outline to the current path. Every shape is inscribed in
 * the circle the other themes draw (corners at most 1 radius out) and is
 * stroked with round joins, so all of it, stroke included, lies inside that
 * circle's pixels: inside the hit radius and the selection ring, at rest,
 * hovered and dragged, at every zoom. */
function traceNodeShape(ctx: CanvasRenderingContext2D, shape: RoleShape, x: number, y: number, r: number): void {
  const poly = (points: Array<[number, number]>): void => {
    points.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(x + px * r, y + py * r) : ctx.lineTo(x + px * r, y + py * r)));
    ctx.closePath();
  };
  switch (shape) {
    case "square": ctx.rect(x - r * 0.707, y - r * 0.707, r * 1.414, r * 1.414); return;
    case "diamond": poly([[0, -1], [1, 0], [0, 1], [-1, 0]]); return;
    case "triangle": poly([[0, -1], [0.866, 0.5], [-0.866, 0.5]]); return;
    case "hexagon": poly([[1, 0], [0.5, 0.866], [-0.5, 0.866], [-1, 0], [-0.5, -0.866], [0.5, -0.866]]); return;
    default:
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, Math.PI * 2);
  }
}

/** Trace a rounded-rectangle path for a label halo. */
function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function titleCase(value: string): string {
  if (!value) return "";
  return value.replace(/(^|[-_])([a-z])/g, (_, prefix: string, char: string) =>
    `${prefix && prefix !== "_" && prefix !== "-" ? prefix : prefix ? " " : ""}${char.toUpperCase()}`,
  );
}

/**
 * Render `value` as a head span that CSS ellipsizes and a tail span that
 * always shows, which reads as a middle ellipsis at any width. The element's
 * text content stays the full value.
 */
function renderMiddleEllipsis(
  parent: HTMLElement,
  value: string,
  cls: string,
  tailChars?: number,
): HTMLSpanElement {
  const el = parent.createSpan({ cls: `${cls} molbio-graph-middle-ellipsis` });
  const { head, tail } = splitLabelForMiddleEllipsis(value, tailChars);
  el.createSpan({ text: head, cls: "molbio-graph-middle-ellipsis-head" });
  if (tail) el.createSpan({ text: tail, cls: "molbio-graph-middle-ellipsis-tail" });
  return el;
}

/**
 * Render a vault path in a skimmable form: when it's short enough, return as
 * is; otherwise show "<folder>/<file>" preserving the immediate parent dir +
 * filename. The full path is preserved on the element's title attribute so
 * power users can still inspect via the native tooltip.
 *
 * Examples:
 *   "Notebook/Constructs/2024-09-12 — pUC19 derivative.md"
 *     → "Constructs / 2024-09-12 — pUC19 derivative.md"
 *   "deeply/nested/folder/tree/x/note.md"
 *     → "x / note.md"
 *   "note.md" (root)
 *     → "note.md"
 */
function prettifyPath(path: string): string {
  if (path.length <= 48) return path;
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return path;
  const file = segments[segments.length - 1];
  const dir = segments[segments.length - 2];
  return `${dir} / ${file}`;
}

function hashRole(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return hash | 0;
}

/**
 * Composite key for an edge (used to compare two LiveEdge instances by
 * value rather than reference). source+target+kind is sufficient because
 * `buildNotebookGraph` already dedupes parallel edges of the same kind.
 */
function edgeKey(edge: { source: string; target: string; kind?: string }): string {
  return `${edge.source}\x1f${edge.target}\x1f${edge.kind ?? ""}`;
}

/**
 * Human-readable relation label for an edge kind. Mirrors the engine's
 * `relationLabel()` for kinds that already have a custom label there,
 * but kept separate so the modal can fall back to a friendly form
 * (title-case + spaces) for kinds the engine does not customize.
 */
function humanizeRelationKind(kind: string): string {
  if (kind === "derivative") return "derivative";
  if (kind === "source") return "source";
  if (kind === "material") return "material";
  if (kind === "stock") return "stocked as";
  if (kind === "primer") return "primer";
  if (kind === "trace") return "trace";
  if (kind === "report") return "report";
  if (kind === "artifact") return "artifact";
  if (kind === "evidence") return "evidence";
  if (kind === "protein") return "protein";
  if (kind === "operation") return "operation";
  return kind.replace(/[-_]+/g, " ");
}

/**
 * Squared perpendicular distance from point (px,py) to the segment
 * (ax,ay)–(bx,by). Returns 0 for points that project inside the segment
 * exactly on the line, and distance to the nearest endpoint when the
 * projection falls outside [0,1].
 *
 * Squared form avoids the sqrt cost; caller compares to toleranceSq.
 */
function pointToSegmentDistSq(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

/**
 * FuzzySuggestModal that lists every visible edge as a single
 * row. Keyboard-driven entry point for the edge inspector.
 */
class EdgeSuggestModal extends FuzzySuggestModal<LiveEdge> {
  constructor(
    app: App,
    private readonly edges: readonly LiveEdge[],
    private readonly labeller: (edge: LiveEdge) => string,
    private readonly onChoose: (edge: LiveEdge) => void,
    private readonly onDismiss: () => void,
  ) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(this);
    this.setPlaceholder("Filter edges…");
  }

  onOpen(): void | Promise<void> {
    const opening = super.onOpen?.();
    // A suggester has no title or close control of its own; the Edges list
    // gets both in a header row. It follows the filter in the DOM, so the
    // filter keeps first focus, and CSS draws it above.
    const header = this.modalEl.createDiv({ cls: "molbio-notebook-graph-edge-suggest-header" });
    header.createSpan({ cls: "molbio-notebook-graph-edge-suggest-title", text: "Edges" });
    const close = header.createEl("button", {
      cls: "clickable-icon molbio-notebook-graph-edge-suggest-close",
      attr: { type: "button", "aria-label": "Close edge list" },
    });
    setIcon(close, "x");
    close.addEventListener("click", () => this.close());
    this.inputEl.parentElement?.after(header);
    return opening;
  }

  onClose(): void {
    super.onClose?.();
    this.onDismiss();
  }

  getItems(): LiveEdge[] {
    return [...this.edges];
  }

  getItemText(edge: LiveEdge): string {
    return this.labeller(edge);
  }

  onChooseItem(edge: LiveEdge): void {
    this.onChoose(edge);
  }
}

// Re-export the types so the bootstrap can import everything from one place.
export type { NotebookNoteFact, NotebookGraphNode, LiveEdge };

// Re-export the helper for tests that exercise the geometry directly.
export { pointToSegmentDistSq };
