import { notebookNodeTitle } from "../notebook-graph";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTime } from "../util/local-date.ts";
/**
 * connections-center-modal.ts — The "Connections Center", a flagship unified
 * view that ties all 5 typed graphs (notebook, lineage, construct-deps,
 * similarity, provenance) together for an active construct.
 *
 * Scope:
 *   - Read the active vault file as the "target construct" and short-circuit
 *     to an empty state when nothing useful is open.
 *   - Build the 5 sub-graphs in parallel from the vault, then call
 *     `buildNotebookConnections` to fold them into a single deduplicated view.
 *   - Render the unified view through the canonical ForceLayout engine reused
 *     by every other graph modal so the calm-UI guarantees (warmup, fade-in,
 *     stable-frame exit) carry over for free.
 *   - Lens chip row filters the displayed sub-graph (All / Lineage / Operations
 *     / Notebook / Similarity / Provenance) without recomputing the engine.
 *   - Right-side detail panel surfaces the selected node's path, role, depth,
 *     contributing sub-graph sources, and an "Open in Connections" affordance
 *     that retargets the modal at the clicked node.
 *   - Reset chip clears persisted positions + active lens and rebuilds.
 *
 * Calm-UI guarantees:
 *   - Fixed modal size; no width/height jumps once the graph settles.
 *   - 30 invisible warmup ticks before first paint; eased fade-in afterwards.
 *   - Saved-snapshot restores skip warmup so curated positions stay still.
 *   - Animation auto-stops once converged for STABLE_FRAMES_NEEDED frames.
 *   - prefers-reduced-motion: extends pre-paint warmup and skips fade-in.
 *
 * Persistence:
 *   - `connectionsViewerState` setting captures (targetPath, activeLens,
 *     maxDepth, sparse positions). `graphCacheKey` gates the position
 *     restoration so a different target/depth/lens does not paste stale
 *     coordinates onto a fresh node set.
 *
 * Styling:
 *   - Static styles live in styles.css under "Connections Center modal".
 */

import { App, type EventRef, FuzzySuggestModal, TFile, setIcon } from "obsidian";

import {
  buildNotebookGraph,
  type NotebookGraph,
  type NotebookGraphNode,
} from "../notebook-graph";
import { collectNotebookFacts } from "../notebook-graph-facts";
import {
  buildConstructDepGraph,
  type ConstructDepGraph,
  type ConstructDepKind,
  type ConstructDepNote,
} from "../construct-deps";
import {
  buildLineageGraph,
  type LineageCanvasNote,
} from "../plasmid/lineage-canvas";
import {
  buildProvenanceTimeline,
  type ProvenanceTimeline,
} from "../notebook-provenance-timeline";
import {
  buildNotebookConnections,
  type ConnectionsEdge,
  type ConnectionsLens,
  type ConnectionsNode,
  type NotebookConnectionsView,
} from "../notebook-connections";
import {
  ForceLayout,
  middleTruncate,
  NeighborhoodFocus,
  roleColorToken,
  splitLabelForMiddleEllipsis,
  titleDisambiguators,
  type LiveNode,
  type PositionSnapshot,
} from "../notebook-graph-live";
import {
  makeSmartConnectionsBridge,
  type SmartConnectionsBridge,
  type SmartConnectionsResult,
} from "../smart-connections-bridge";
import { prefersReducedMotion, rafDebounce, showLoadingOverlay } from "./ui-utils";
import { recordModalOpen, type ModalSource } from "../usage-counts";
import { MolBioModal } from "./molbio-modal";
import {
  FADE_IN_MS,
  INITIAL_ANIMATION_BUDGET_MS,
  REHEAT_ANIMATION_BUDGET_MS,
  STABLE_FRAMES_NEEDED,
  STABILITY_THRESHOLD,
  graphAnimationShouldContinue,
  warmForceLayoutForInitialFit,
  warmForceLayoutForInitialFitInSlices,
} from "./force-layout-defaults";
import {
  connectionsToExcalidraw,
  wrapForObsidian,
} from "../notebook-excalidraw";
import {
  isExcalidrawInstalled,
  openInExcalidraw,
} from "../excalidraw-plugin-bridge";
import { STOCK_KEYS } from "../molbio-relation-keys";
import { noteDisplayName } from "../notebook-classify";
import { findUnusedVaultPath } from "../vault-names";
import { captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
import { notify } from "../util/notify";
import {
  cullLabelsByDensity,
  graphSegmentVisible,
  rectOverlapsDisk,
  type LabelDensityNode,
  wrapGraphLabel,
  wrapGraphLabels,
} from "./graph-label-cull";
import { GraphInteractionKernel, type GraphSpatialItem } from "./graph-interaction-kernel";
import { computeLabelledGraphFit, type LabelledGraphPoint, type ReadableGraphFit } from "./graph-camera-fit";
import { shownConnectionsRole } from "./connections-shown-role";
import { placeConnectionsLabels, type ConnectionsLabelInput, type ConnectionsLabelPlacement } from "./connections-label-place";
import { canvasFont, invalidateCanvasFont } from "./canvas-font";
import {
  openGraphNote,
  shouldShowConnectionsCanvasEmptyOverlay,
  setOverlayVisible,
} from "./graph-open-helpers";
import {
  collectVaultFacts,
  emptyVaultFacts,
  buildConnectionsViewFromVaultFacts,
  buildSimilaritySliceFromMatrix,
  type ConnectionsVaultFacts as SharedConnectionsVaultFacts,
} from "../connections-vault-facts";
import { graphIndex } from "../molbio-graph-index";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { consumeLastHubState } from "./visualize-hub-state";
import { setCanvasFade, setCanvasPointer, setHoverCardVisible } from "./graph-surface-state";
// Structural-similarity matrix queried on retarget so the Similarity lens
// populates without requiring Smart Connections. The on-demand sequence
// builder (openSimilarityBuilder) remains available via the detail CTA.
import { similarityIndex } from "../similarity-index";
import type { SimilarityGraph } from "../plasmid/similarity-graph";

class ConnectionsNotePicker extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly choose: (file: TFile) => void) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder("Choose a MolBio note…");
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((file) => {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm) return false;
      return fm.type === "plasmid"
        || fm.type === "molbio-operation-report"
        || Object.keys(fm).some((key) => key.startsWith("molbio-"));
    });
  }

  getItemText(file: TFile): string { return `${file.basename} · ${file.path}`; }
  onChooseItem(file: TFile): void { this.choose(file); }
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for layout persistence
// ────────────────────────────────────────────────────────────────────────────

export interface PersistedConnectionsViewerState {
  targetPath: string;
  // `"semantic"` is allowed here so the user's lens preference
  // round-trips across sessions when Smart Connections is installed. If the
  // plugin is missing on next open, the modal silently falls back to "all"
  // so the chip-row never shows a lens that has nowhere to render.
  activeLens: ConnectionsLens | "all" | "semantic";
  maxDepth: number;
  graphCacheKey?: string;
  /**
   * Position record keyed differently per version:
   *   - version 1: keyed by ForceLayout node id (slug-only)
   *   - version 2: keyed by vault path
   * Path-keyed (v2) is resilient to id-format changes; v1 is loaded with a
   * direct id-match fallback. Writers always emit v2.
   */
  positions: Record<string, { x: number; y: number; fixed: boolean }>;
  version: 1 | 2;
  savedAt: number;
  /**
   * Per-target lens memory. Map from vault path → user's last
   * chosen lens for that note. Survives pivots so user A→B→A returns to the
   * lens they had on A, not the kind-aware default.
   *
   * Capped at a small LRU (`MAX_PER_TARGET_LENS_ENTRIES`) so settings.json
   * doesn't bloat on a vault with thousands of notes; entries are evicted in
   * insertion order, which approximates LRU when we touch each entry on
   * write.
   *
   * Optional + missing-tolerant: older saved states omit this field;
   * the modal silently falls back to the kind-aware default for those paths.
   */
  lensByTarget?: Record<string, ConnectionsLens | "all" | "semantic">;
}

/**
 * cap on `lensByTarget` entries. Keeps settings.json bounded
 * even when the user pivots through many notes; eviction is FIFO/insertion-
 * order which approximates LRU since we re-insert on every save.
 */
const MAX_PER_TARGET_LENS_ENTRIES = 50;

/**
 * Minimal plugin contract the modal needs in order to persist viewer state.
 * Defined locally so the view module never imports `main.ts` (avoids a cyclic
 * dependency; the modal stays loadable in tests with a null plugin).
 */
export interface ConnectionsCenterModalPlugin {
  settings: {
    connectionsViewerState?: PersistedConnectionsViewerState;
  };
  saveSettings(): Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// Public input
// ────────────────────────────────────────────────────────────────────────────

export interface ConnectionsCenterModalInput {
  /** Target construct path (vault-relative). Empty string → empty state. */
  targetPath: string;
  /** Pre-collected vault facts, ready to feed each sub-graph engine. */
  vaultFacts: ConnectionsVaultFacts;
  /**
   * Optional pre-built structural-similarity slice
   * rooted at `targetPath`. The bootstrap pulls this from
   * `similarityIndex.getOrInit(app)` and feeds it through here so the
   * Similarity lens populates without requiring Smart Connections.
   *
   * When omitted, the Similarity lens stays empty unless the user runs
   * the on-demand sequence builder.
   */
  similarity?: SimilarityGraph | null;
}

// Re-export the shared type for back-compat — every external caller already
// imports it from this module. The actual definition lives in
// `src/connections-vault-facts.ts`.
export type ConnectionsVaultFacts = SharedConnectionsVaultFacts;

function withOpenWarnings(
  facts: ConnectionsVaultFacts,
  warnings: readonly string[],
): ConnectionsVaultFacts {
  if (warnings.length === 0) return facts;
  return {
    ...facts,
    partialErrors: [
      ...(facts.partialErrors ?? []),
      ...warnings,
    ],
  };
}

function withVaultFactWarnings(
  view: NotebookConnectionsView,
  facts: ConnectionsVaultFacts,
): NotebookConnectionsView {
  const partialErrors = facts.partialErrors ?? [];
  if (partialErrors.length === 0) return view;
  const warnings = [
    ...view.warnings,
    ...partialErrors.map((warning) => `Connections Center data warning: ${warning}`),
  ];
  return {
    ...view,
    warnings: [...new Set(warnings)].sort((a, b) => a.localeCompare(b)),
  };
}

function formatOpenError(err: unknown): string {
  const message = err instanceof Error ? (err.message || err.name) : String(err);
  return message.length > 140 ? `${message.slice(0, 137)}…` : message;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const NODE_RADIUS = 16;
const NODE_RADIUS_TARGET = 22;
const NODE_RADIUS_HOVER = 20;
const NODE_RADIUS_HOVER_TARGET = 26;
const HOVER_HIT_PADDING = 6;
const GRAPH_DRAG_THRESHOLD_PX = 4;
const LABEL_DENSE_NODE_THRESHOLD = 8;
/** Resting edge strength (as in the notebook graph); 1 under high contrast. */
const CONNECTIONS_EDGE_ALPHA = 0.7;
const LABEL_RECT_PAD_X = 10;
const LABEL_RECT_PAD_Y = 6;
/** A canvas label stays on one line up to this width (px), else wraps to two. */
const CANVAS_LABEL_LINE_PX = 160;
const CANVAS_LABEL_MAX_PX = 220;
const DEFAULT_MAX_DEPTH = 1;

/** Duration (ms) of the accent ring around a node when focused from
 *  the tab-traversable list. */
const LIST_HIGHLIGHT_MS = 600;
/** Folder context under a repeated title in the list and hover card. */
const TITLE_CONTEXT_MAX_CHARS = 48;
/** Label-score boost that lets a focused node's neighbours win label space. */
const FOCUS_LABEL_BOOST = 600;
/** Label score of a pinned node (hovered, dragged, selected, target, or list
 *  highlight); the hovered or dragged node adds it again, so its label is
 *  placed first and drawn last. */
const PINNED_LABEL_SCORE = 10_000;

function alphaBucket(alpha: number): number {
  return Math.round(Math.max(0, Math.min(1, alpha)) * 16) / 16;
}

/**
 * `"semantic"` is a runtime-only lens contributed by the Smart
 * Connections companion plugin. It is NOT part of the engine's `ConnectionsLens`
 * union (which is type-narrowed to the five typed-graph slices in
 * `view.byLens`). Every code path that touches `view.byLens[lens]` MUST guard
 * against the semantic key by checking `lens === "semantic"` first.
 */
type LensKey = "all" | ConnectionsLens | "semantic";

const LENS_ORDER: readonly LensKey[] = [
  "all",
  "lineage",
  "deps",
  "notebook",
  "similarity",
  "provenance",
  "semantic",
];

const LENS_LABELS: Record<LensKey, string> = {
  all: "All",
  lineage: "Lineage",
  // Named "Construction" (not "Operations") to avoid
  // collision with the user's mental model of "ops history" (which is the
  // separate provenance lens). "Construction" matches bio-natural language —
  // these are the parts/primers/deps that built the construct.
  deps: "Construction",
  notebook: "Notebook",
  similarity: "Similarity",
  provenance: "Provenance",
  // semantic similarity from Smart Connections plugin embeddings.
  semantic: "Semantic",
};

const LENS_ICONS: Record<LensKey, string> = {
  all: "circle-dot",
  lineage: "git-branch",
  deps: "share-2",
  notebook: "book-open",
  similarity: "git-compare",
  provenance: "history",
  semantic: "sparkles",
};

// Per-lens edge tints. Falls back to muted when CSS resolution misses.
const LENS_EDGE_HINT: Record<ConnectionsLens, string> = {
  notebook: "#6b7280",
  lineage: "#5e7c5b",
  deps: "#7c6d4a",
  similarity: "#5b6e7c",
  provenance: "#7a5a6b",
};

// Role → palette slot (mirrors notebook-graph-modal but compressed).
const ROLE_PALETTE: readonly string[] = [
  "stock",
  "construct",
  "plasmid",
  "operation",
  "primer",
  "part",
  "raw-sequence",
  "source",
  "note",
  "project",
  "experiment",
  "report",
  "trace",
  "artifact",
  "evidence",
  "material",
  "protein",
];

// Narrowed dark end-points so unknown-role nodes stay
// visible on dark Obsidian backgrounds. Mid-tones (#7a–#aa) read on both light
// and dark while remaining chromatically-neutral for mono.
const FALLBACK_HUES: readonly string[] = [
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
 * Single-instance guard. The Connections Center is opened via command palette,
 * Visualize hub jump-out, and several jump-to chips throughout the UI. Rapid
 * re-invocations can otherwise stack two modals (`molbio:open-connections-center`
 * could open TWO instances simultaneously). Hub-embed instances are excluded from
 * the guard because they never call `.open()` and are owned by the hub's
 * lifecycle, not the modal API.
 */
let activeConnectionsCenterModal: ConnectionsCenterModal | null = null;
let connectionsCanvasLabelSequence = 0;

function connectionsCenterModalIsConnected(modal: ConnectionsCenterModal): boolean {
  if (typeof document === "undefined") return true;
  const container = modal.containerEl as HTMLElement | undefined;
  const host = modal.modalEl as HTMLElement | undefined;
  return Boolean(
    container?.isConnected
      && host?.isConnected
      && document.body.contains(container)
      && document.body.contains(host),
  );
}

function clearStaleConnectionsCenterModal(): void {
  if (activeConnectionsCenterModal && !connectionsCenterModalIsConnected(activeConnectionsCenterModal)) {
    activeConnectionsCenterModal = null;
  }
}

export class ConnectionsCenterModal extends MolBioModal {
  private input: ConnectionsCenterModalInput;
  private readonly plugin: ConnectionsCenterModalPlugin | null;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `onClose()` cannot touch the live
   * instance's state. */
  private suppressed = false;

  // Build state. Definite-assignment (`!`) is required because the
  // single-instance guard may suppress the constructor body before these are
  // initialized; the open()/onClose() short-circuits ensure they're never read
  // on a suppressed instance.
  private view!: NotebookConnectionsView;
  private cachedBuiltView: {
    vaultFacts: ConnectionsCenterModalInput["vaultFacts"];
    targetPath: string;
    maxDepth: number;
    structuralSimilarity: SimilarityGraph | null;
    view: NotebookConnectionsView;
  } | null = null;
  private rebuildGeneration = 0;
  private notebookRoles: {
    view: NotebookConnectionsView;
    byId: Map<string, string>;
    depsById: Map<string, string>;
  } | null = null;
  private layout!: ForceLayout;
  /** The lines painted for `layout`; the header and canvas description count them. */
  private linesCache: { layout: ForceLayout; lines: ReturnType<ForceLayout["getEdges"]> } | null = null;
  private maxDepth = DEFAULT_MAX_DEPTH;
  private activeLens: LensKey = "all";
  /** Lens the modal chose (per-note memory, legacy save, or note-kind
   *  default) before `fallBackFromEmptyLens` moved it to "all". Persistence
   *  writes this lens, not "all", so the fallback never enters the per-note
   *  lens memory. Null when no fallback is active. */
  private lensFallbackFrom: LensKey | null = null;

  // Smart Connections bridge + semantic-lens cache. The bridge
  // is constructed once per modal so chip-rendering and lens-swap can read
  // `isInstalled()` cheaply. Semantic results are fetched on lens switch and
  // cached until the next retarget; switching back to semantic re-renders
  // from cache (no re-fetch) until the user reopens the modal.
  private smartConnections!: SmartConnectionsBridge;
  /** Request token bumped on every retarget. Any in-flight
   * semantic load whose captured token doesn't match the current
   * generation must discard its result rather than overwriting state
   * for a different target (guards the Smart Connections async race). */
  private semanticRequestToken = 0;
  /** disposed flag set on close. Belts-and-suspenders so a
   * very late semantic result doesn't write into a torn-down modal. */
  private modalDisposed = false;
  private semanticResults: SmartConnectionsResult[] | null = null;
  private semanticState: "idle" | "loading" | "ready" | "empty" | "indexing" | "uninstalled" = "idle";
  private semanticListEl: HTMLDivElement | null = null;

  // Whether we restored saved positions before first paint. Skips warmup so
  // curated coordinates stay still (calm-UI promise).
  private restoredFromSnapshot = false;
  private pendingPositions: Record<string, { x: number; y: number; fixed: boolean }> | null = null;

  // DOM references.
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private subtitleEl: HTMLDivElement | null = null;
  private chipRowEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private canvasWrapEl: HTMLDivElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  /** Off-screen accessible name for the canvas (aria-labelledby target). An
   *  aria-label on the canvas renders as an Obsidian hover tooltip whenever
   *  the pointer rests on the graph. */
  private canvasLabelEl: HTMLSpanElement | null = null;
  /** Wrapped canvas label lines and width, by font and title. */
  private readonly labelLinesCache = new Map<string, { lines: string[]; width: number }>();
  // in-canvas overlay shown when the active lens has zero nodes,
  // mirroring the list-panel "No nodes in the active lens." placeholder.
  private canvasEmptyOverlayEl: HTMLDivElement | null = null;
  /** the key to the graph, over the canvas's bottom-left corner. */
  private canvasKeyEl: HTMLDivElement | null = null;
  /** the camera and the key's room as the last fit left them (see noteFitted). */
  private fittedCamera: { scale: number; x: number; y: number; keyRoom: number } | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private hoverCardNodeId: string | null = null;
  private hoverCardSize: { width: number; height: number } | null = null;
  private detailEl: HTMLDivElement | null = null;
  private warningsEl: HTMLDivElement | null = null;
  private srRegionEl: HTMLDivElement | null = null;
  private lastSrAnnouncement = "";

  // "Show in Inventory" jump chip.
  // Hidden via display:none when the active note has zero linked stocks
  // (mirrors plasmid-view's chip pattern). Synced via syncInventoryChip()
  // on initial render and on retarget.
  private inventoryChipBtn: HTMLButtonElement | null = null;
  private inventoryChipLabel: HTMLSpanElement | null = null;

  // list-panel state. The list reflects the *active
  // lens's* filtered node set rather than the unified `view.nodes` so the
  // jump-table stays consistent with what's actually drawn on the canvas.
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
  /**
   * Each materialized `<li>` plus its precomputed
   * lowercase label haystack. Populated at the end of every
   * `refreshListItems` build (sort changes, lens swap) so the search
   * input can toggle `style.display` on keystroke instead of rebuilding
   * the entire ul.
   *
   * Sort changes still go through `refreshListItems` (because the row
   * ORDER changes); only the search input rides the show/hide path.
   * Category-filter changes (lens swap) also rebuild — they reshape the
   * underlying node set, which the show/hide path can't infer.
   */
  private listItemEntries: Array<{ li: HTMLLIElement; haystack: string }> = [];
  /** "No match" placeholder, pre-built once at the end of refreshListItems. */
  private listEmptyResultsLi: HTMLLIElement | null = null;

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
  /** Re-fit the camera every frame while the layout is still settling after
   *  the warmup, so outer nodes that converge late do not leave the graph as
   *  a small cluster. Cleared when the loop stops or the user moves the
   *  camera (wheel, pan, node drag, list jump). */
  private autoFitUntilSettled = false;

  // Interaction state.
  private get isPanning(): boolean { return this.interactionKernel.isPanning; }
  private draggingNodeId: string | null = null;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private dragStartClientX = 0;
  private dragStartClientY = 0;
  private dragPinned = false;
  private suppressNextClick = false;
  private hoverNodeId: string | null = null;
  private selectedNodeId: string | null = null;
  /** true once the person cleared the selection, so a rebuild does not select the open note again. */
  private selectionCleared = false;
  /** true while the selected note is the one the dialog chose on open, not a person's pick. */
  private openingSelection = false;
  /** Dims everything outside the hovered (else selected) node's
   *  neighbourhood. Updated in paint(); allocates nothing per frame. */
  private readonly neighborhoodFocus = new NeighborhoodFocus();
  /** Folder context for titles that repeat in the active lens, keyed to the
   *  node list it was computed from. */
  private titleContextCache: {
    nodes: readonly ConnectionsNode[];
    contexts: Map<string, string>;
  } | null = null;

  // Animation loop state.
  private lastFrameTime = 0;
  private stableStreak = 0;
  private firstPaintAt = 0;
  private animationDeadline = 0;
  private largeTickInFlight = false;
  private largeTickResumeRequested = false;
  private largeTickGeneration = 0;
  private animationPausedByNodeGesture = false;
  private themeColors: ResolvedThemeColors | null = null;

  // Reuse frame positions in the paint and label passes instead of rebuilding
  // a Map after each layout tick. Node hit-testing lives in the kernel index.
  private lastPositionMap: Map<string, PositionSnapshot> | null = null;
  private positionGeneration = 0;
  private spatialIndexState: { layout: ForceLayout; generation: number; lens: LensKey } | null = null;
  private nodeDegreeCache: { layout: ForceLayout; edgeCount: number; degrees: Map<string, number> } | null = null;
  private labelLayer: HTMLCanvasElement | null = null;
  private labelLayerKey = "";
  private labelLayerLayout: ForceLayout | null = null;
  private labelLayerColors: ResolvedThemeColors | null = null;
  private labelPlacementCache: {
    key: string;
    layout: ForceLayout;
    byId: Map<string, {
      placement: ConnectionsLabelPlacement;
      lines: string[];
      width: number;
      fontSize: number;
      isTarget: boolean;
      prioritized: boolean;
    }>;
    allNodesById: Map<string, {
      node: LiveNode;
      sx: number;
      sy: number;
      lines: string[];
      width: number;
      fontSize: number;
      isTarget: boolean;
      clear: number;
    }>;
    disks: Array<{ id: string; x: number; y: number; radius: number }>;
    segments: Array<readonly [number, number, number, number]>;
  } | null = null;

  // Memoize computeNodeDegrees() — the result only depends on
  // the active lens's node + edge sets, so the same map gets reused across
  // search-input rebuilds until lens/graph data changes.
  private cachedDegrees: Map<string, number> | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private resizeRafId: number | null = null;
  private themeObserver: MutationObserver | null = null;
  private cssChangeRef: EventRef | null = null;

  /** Bootstrap-supplied closure that re-collects vault facts for retargeting. */
  private retargetHandler: ((targetPath: string) => Promise<void>) | null = null;

  /**
   * Structural-similarity slice for the active target, fetched from
   * `similarityIndex.getOrInit(app)` before `retarget()`. Null when the index
   * has no entries for this path. Independent of the on-demand sequence
   * similarity builder behind the "Compute similarity for current set" action.
   */
  private structuralSimilarity: SimilarityGraph | null = null;

  // Hub-embed mode. Same pattern as SankeyModal /
  // ConstructDepsModal: the Visualize hub instantiates the modal with
  // `hubEmbed: true`, never calls `.open()`, and drives the lifecycle
  // through `mountIntoHub` / `destroyEmbed`.
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  constructor(
    app: App,
    input: ConnectionsCenterModalInput,
    plugin: ConnectionsCenterModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement } = {},
  ) {
    super(app, { title: "Connections center" });
    this.input = input;
    this.plugin = plugin;
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
    clearStaleConnectionsCenterModal();
    // Single-instance guard (modal-mode only; hub embeds are owned by the
    // hub's tab lifecycle). If a Connections Center modal is already open,
    // mark this construction as suppressed so open() / onClose() short-circuit.
    if (!this.hubEmbed && activeConnectionsCenterModal && !activeConnectionsCenterModal.suppressed) {
      this.suppressed = true;
      return;
    }
    // capture the bootstrap-supplied structural similarity slice
    // so the Similarity lens populates without re-running the O(N^2)
    // pairwise scan on every retarget.
    this.structuralSimilarity = input.similarity ?? null;
    // defensive bridge to the Smart Connections plugin. The
    // factory is cheap and never throws — it just caches a plugin lookup
    // and exposes a graceful-degradation API if the plugin is missing.
    this.smartConnections = makeSmartConnectionsBridge(app);
    // Restore scalar state (lens, depth) before the first build so the
    // graphCacheKey comparison reflects the fully-hydrated open state.
    this.restoreScalarsFromSettings();
    this.view = this.buildView();
    this.fallBackFromEmptyLens();
    this.layout = this.buildLayout(this.view);
    this.maybeApplySavedPositions();
  }

  open(): void {
    if (this.suppressed) return;
    activeConnectionsCenterModal = this;
    super.open();
  }

  isAcceptingRetargets(): boolean {
    return !this.suppressed && !this.modalDisposed;
  }

  /**
   * Allow the bootstrap to inject a re-target callback. The callback receives
   * the new target path and is responsible for re-scanning the vault and
   * calling `retarget()` with fresh facts. Decoupled so the modal stays
   * UI-only.
   */
  setRetargetHandler(handler: ((targetPath: string) => Promise<void>) | null): void {
    this.retargetHandler = handler;
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      return;
    }
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-connections-center-modal");
    this.mountConnectionsTree(contentEl);
  }

  /** Mount the Connections UI into a hub-supplied container. */
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-connections-center-modal");
    host.addClass("molbio-visualize-hub-tab-connections");
    this.mountConnectionsTree(host);
    this.hubMounted = true;
  }

  /** Mirrors `onClose` teardown for hub-driven tab swaps. Idempotent. */
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    this.modalDisposed = true;
    this.semanticRequestToken += 1;
    this.largeTickGeneration += 1;
    this.rebuildGeneration += 1;
    this.cachedBuiltView = null;
    void this.persistToSettings();
    this.interactionKernel.dispose();
    this.labelLayer = null;
    this.labelLayerKey = "";
    this.labelLayerLayout = null;
    this.labelLayerColors = null;
    this.labelPlacementCache = null;
    this.nodeDegreeCache = null;
    this.spatialIndexState = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.cancelScheduledResize();
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.detachCssChangeListener();
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
      this.listHighlightTimerId = null;
    }
    this.srRegionEl = null;
    this.lastSrAnnouncement = "";
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-connections-center-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-connections");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  private mountConnectionsTree(container: HTMLElement): void {
    this.rootEl = container.createDiv({ cls: "molbio-connections-center-root" });

    // SR live region anchored as the first child so AT users hear the load
    // state before any visual chrome.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-offscreen-live-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    if (!this.input.targetPath) {
      this.renderEmptyState();
      return;
    }

    this.renderHeader();
    this.renderBody();
    this.renderWarnings();
    this.attachInteractions();
    void this.startWarmupAndAnimation();
    this.announceGraphLoaded();

    if (this.canvasEl) {
      this.canvasEl.tabIndex = 0;
      const target = this.canvasEl;
      if (!this.hubEmbed) {
        queueMicrotask(() => {
          if (target.isConnected) target.focus({ preventScroll: true });
        });
      }
    }

    // Mod+L toggles the tab-traversable node list panel.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });
  }

  onClose(): void {
    if (this.suppressed) return;
    if (this.hubEmbed) {
      // Hub-driven lifecycle: teardown is via `destroyEmbed`.
      return;
    }
    super.onClose();
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeConnectionsCenterModal === this) {
      activeConnectionsCenterModal = null;
    }
    // set disposed before doing any teardown so an in-flight
    // semantic load that resumes after this point drops its result.
    this.modalDisposed = true;
    this.semanticRequestToken += 1;
    this.largeTickGeneration += 1;
    this.rebuildGeneration += 1;
    this.cachedBuiltView = null;
    void this.persistToSettings();
    this.interactionKernel.dispose();
    this.labelLayer = null;
    this.labelLayerKey = "";
    this.labelLayerLayout = null;
    this.labelLayerColors = null;
    this.labelPlacementCache = null;
    this.nodeDegreeCache = null;
    this.spatialIndexState = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.cancelScheduledResize();
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.detachCssChangeListener();
    if (this.listHighlightTimerId !== null) {
      window.clearTimeout(this.listHighlightTimerId);
      this.listHighlightTimerId = null;
    }
    this.srRegionEl = null;
    this.lastSrAnnouncement = "";
    this.contentEl.empty();
  }

  // ────────────────────────────────────────────────────────────────────────
  // Build
  // ────────────────────────────────────────────────────────────────────────

  private buildView(): NotebookConnectionsView {
    const cached = this.cachedBuiltView;
    if (
      cached
      && cached.vaultFacts === this.input.vaultFacts
      && cached.targetPath === this.input.targetPath
      && cached.maxDepth === this.maxDepth
      && cached.structuralSimilarity === this.structuralSimilarity
    ) {
      return cached.view;
    }
    // Reuse the shared vault-facts builder so the modal and MCP tools assemble
    // the unified view through one code path.
    const view = buildConnectionsViewFromVaultFacts(
      this.input.vaultFacts,
      this.input.targetPath,
      this.maxDepth,
      this.structuralSimilarity ?? undefined,
    );
    // The shared builder retains disconnected vault nodes and leaves lens
    // slices unfiltered. The modal is a local graph rooted at the active note.
    const local = (nodes: ConnectionsNode[], edges: ConnectionsEdge[]) => {
      const kept = nodes.filter((node) => node.depth >= 0 && node.depth <= this.maxDepth);
      const ids = new Set(kept.map((node) => node.id));
      return {
        nodes: kept.map((node) => ({
          ...node,
          title: notebookNodeTitle({ ...node, title: this.displayNoteTitle(node.path, node.title) }),
        })),
        edges: edges.filter((edge) => ids.has(edge.fromId) && ids.has(edge.toId)),
      };
    };
    const all = local(view.nodes, view.edges);
    const byLens = {
      notebook: local(view.byLens.notebook.nodes, view.byLens.notebook.edges),
      lineage: local(view.byLens.lineage.nodes, view.byLens.lineage.edges),
      deps: local(view.byLens.deps.nodes, view.byLens.deps.edges),
      similarity: local(view.byLens.similarity.nodes, view.byLens.similarity.edges),
      provenance: local(view.byLens.provenance.nodes, view.byLens.provenance.edges),
    };
    const perLens = {
      notebook: { nodes: byLens.notebook.nodes.length, edges: byLens.notebook.edges.length },
      lineage: { nodes: byLens.lineage.nodes.length, edges: byLens.lineage.edges.length },
      deps: { nodes: byLens.deps.nodes.length, edges: byLens.deps.edges.length },
      similarity: { nodes: byLens.similarity.nodes.length, edges: byLens.similarity.edges.length },
      provenance: { nodes: byLens.provenance.nodes.length, edges: byLens.provenance.edges.length },
    };
    const result = withVaultFactWarnings({
      ...view, ...all, byLens,
      summary: {
        nodeCount: all.nodes.length,
        edgeCount: all.edges.length,
        perLens,
        populatedLenses: view.summary.populatedLenses.filter((lens) => perLens[lens].nodes > 0),
      },
    }, this.input.vaultFacts);
    this.cachedBuiltView = {
      vaultFacts: this.input.vaultFacts,
      targetPath: this.input.targetPath,
      maxDepth: this.maxDepth,
      structuralSimilarity: this.structuralSimilarity,
      view: result,
    };
    return result;
  }

  private displayNoteTitle(path: string, constructName?: string | null): string {
    const file = this.app.vault.getAbstractFileByPath(path);
    const metadataCache = (this.app as App & {
      metadataCache?: { getFileCache?: (file: TFile) => { frontmatter?: unknown } | null };
    }).metadataCache;
    const frontmatter = file instanceof TFile && metadataCache?.getFileCache
      ? metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined
      : undefined;
    return noteDisplayName({ path, frontmatter, constructName }).title;
  }

  private buildLayout(view: NotebookConnectionsView): ForceLayout {
    const layout = new ForceLayout({ seed: hashSeed(view.targetPath) });
    const liveNodes = this.liveNodesForLens(view, this.activeLens);
    layout.addNodes(liveNodes.nodes);
    layout.addEdges(liveNodes.edges);
    // The open note starts selected, so the side panel tells about it from the first frame.
    const centre = liveNodes.nodes.find((node) => node.path === view.targetPath)?.id ?? "";
    // Once the person has cleared the selection, a refresh or a lens change leaves it clear.
    if (!this.selectionCleared && (!this.selectedNodeId || !layout.getNode(this.selectedNodeId))) {
      this.selectedNodeId = centre || null;
      // a selection nobody made does not dim the rest of the graph; a click, a hover or a list choice does.
      this.openingSelection = true;
    }
    return layout;
  }

  /**
   * Compute the engine-shape node + edge set for the currently active lens.
   * "all" returns the unified view; other lenses return the lens slice.
   * Re-runs when the user toggles the chip row.
   *
   * the semantic lens has no engine slice — it renders a flat
   * list overlay instead of a graph — so we feed the layout an empty set so
   * the canvas paint loop has something stable. The chip-handler hides the
   * canvas when semantic is active and shows the list panel instead.
   */
  private liveNodesForLens(
    view: NotebookConnectionsView,
    lens: LensKey,
  ): { nodes: NotebookGraphNode[]; edges: { source: string; target: string; kind?: string; label?: string }[] } {
    if (lens === "semantic") {
      return { nodes: [], edges: [] };
    }
    const slice =
      lens === "all"
        ? { nodes: view.nodes, edges: view.edges }
        : view.byLens[lens];
    const nodes: NotebookGraphNode[] = slice.nodes.map((node) => ({
      id: node.id,
      path: node.path,
      title: node.title,
      role: this.shownRole(node),
      state: node.depth === 0 ? "active" : "complete",
      tags: node.sources.slice(),
      referencedOnly: false,
    }));
    const edges = slice.edges.map((edge) => ({
      source: edge.fromId,
      target: edge.toId,
      kind: edge.source,
      label: edge.relation,
    }));
    return { nodes, edges };
  }

  /**
   * Rebuild after a scalar change (depth slider, lens swap). Pending positions
   * are dropped — the new node set / edge set might not align with curated
   * coordinates, and a quick warmup is calmer than ghost positions.
   *
   * Surfaces an "Updating graph…" overlay on the canvas wrap
   * while the invisible layout warmup runs. The canvas wrap has min-height:
   * 360px so the area stays sized; the overlay is mounted, then we yield a
   * frame so the spinner can paint before the heavy compute starts. The
   * overlay is dismissed in a `finally` so an exception in buildView /
   * buildLayout never leaves a stranded spinner.
   */
  private async rebuild(options: { lensChosenByUser?: boolean } = {}): Promise<void> {
    const rebuildGen = ++this.rebuildGeneration;
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    const wrap = this.canvasWrapEl;
    const overlay = wrap
      ? showLoadingOverlay(wrap, { text: "Updating graph…" })
      : null;
    try {
      // Yield a frame so the overlay paints before the synchronous warmup
      // loop locks the main thread.
      if (overlay) await new Promise<void>((r) => requestAnimationFrame(() => r()));
      if (rebuildGen !== this.rebuildGeneration || this.modalDisposed) return;
      this.view = this.buildView();
      // An explicit chip click keeps an empty lens (the in-canvas overlay
      // explains it); retarget and reset fall back to "all".
      if (options.lensChosenByUser) this.lensFallbackFrom = null;
      else this.fallBackFromEmptyLens();
      this.layout = this.buildLayout(this.view);
      // Graph data was replaced — drop cached
      // position map + degree memo so stale ids can't survive a rebuild.
      this.largeTickGeneration += 1;
      this.positionGeneration += 1;
      this.lastPositionMap = null;
      this.spatialIndexState = null;
      this.nodeDegreeCache = null;
      this.labelPlacementCache = null;
      this.labelLayerKey = "";
      this.cachedDegrees = null;
      this.firstPaintAt = 0;
      this.stableStreak = 0;
      const reduced = prefersReducedMotion();
      const layout = this.layout;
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
      this.fitCameraToBounds();
      this.autoFitUntilSettled = true;
      this.refreshSubtitle();
      this.refreshChips();
      this.refreshCanvasAriaLabel();
      this.refreshListAfterChange();
      this.renderWarnings();
      this.renderDetailPanel();
      // Re-read frontmatter for the new
      // target so the inventory chip reflects the active note's stocks count.
      this.syncInventoryChip();
      // keep the semantic overlay visibility in sync with the
      // active lens so toggling away hides the list (and toggling back shows
      // it without re-rendering). Re-fetch is gated by loadSemanticIfNeeded.
      this.refreshSemanticOverlay();
      // keep the in-canvas empty overlay in sync with the freshly
      // built lens slice (lens swap, retarget, depth change all land here).
      this.updateCanvasEmptyOverlay();
      if (reduced) {
        this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
        this.stableStreak = STABLE_FRAMES_NEEDED;
        if (this.canvasEl) setCanvasFade(this.canvasEl, "shown");
      }
      this.requestPaint();
      this.announceGraphLoaded();
    } finally {
      overlay?.hide();
    }
  }

  /** Refresh a hub generation without retargeting or resetting its reader state. */
  public refreshData(input: ConnectionsCenterModalInput): void {
    const active = this.rootEl?.ownerDocument.activeElement as HTMLElement | null;
    const focusedNode = active && this.listItemsEl?.contains(active)
      ? active.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId : undefined;
    const detailButtons = Array.from(this.detailEl?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    const detailFocus = active && this.detailEl?.contains(active)
      ? detailButtons.indexOf(active.closest("button") as HTMLButtonElement) : -1;
    const positions = this.layout.snapshot();
    this.input = input;
    this.structuralSimilarity = input.similarity ?? null;
    this.cachedBuiltView = null;
    // A background refresh keeps the reader's lens, even one the new
    // generation leaves empty: the in-canvas overlay explains it, as after
    // an explicit chip click. Only retarget and reset fall back to "all".
    this.view = this.buildView();
    this.layout = this.buildLayout(this.view);
    this.layout.applySerializedLayout({ version: 1, nodes: positions });
    this.restoredFromSnapshot = positions.length > 0;
    this.pendingPositions = null;
    this.autoFitUntilSettled = false;
    this.largeTickGeneration += 1;
    this.positionGeneration += 1;
    this.lastPositionMap = null;
    this.spatialIndexState = null;
    this.nodeDegreeCache = null;
    this.labelPlacementCache = null;
    this.labelLayerKey = "";
    this.cachedDegrees = null;
    if (this.selectedNodeId && !this.layout.getNode(this.selectedNodeId)) this.selectedNodeId = null;
    this.refreshSubtitle();
    this.refreshChips();
    this.refreshCanvasAriaLabel();
    this.refreshListAfterChange();
    if (focusedNode) {
      const replacement = Array.from(this.listItemsEl?.querySelectorAll<HTMLElement>("[data-node-id]") ?? [])
        .find((node) => node.dataset.nodeId === focusedNode);
      (replacement ?? this.listSearchInputEl)?.focus({ preventScroll: true });
    }
    this.renderWarnings();
    this.renderDetailPanel();
    if (detailFocus >= 0) {
      (this.detailEl?.querySelectorAll<HTMLButtonElement>("button")[detailFocus]
        ?? this.canvasEl)?.focus({ preventScroll: true });
    }
    this.syncInventoryChip();
    this.refreshSemanticOverlay();
    this.updateCanvasEmptyOverlay();
    this.requestPaint();
  }

  /**
   * Replace the input set (fresh vault facts + new target) and rebuild.
   * Called by the bootstrap when the user clicks "Open in Connections" on a
   * detail-panel node, or hits the Reset chip while a different note is
   * active.
   */
  retarget(input: ConnectionsCenterModalInput): void {
    this.input = input;
    // Capture the freshly-resolved structural similarity slice before rebuild()
    // assembles the next view.
    this.structuralSimilarity = input.similarity ?? null;
    this.cachedBuiltView = null;
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    this.selectedNodeId = null;
    this.selectionCleared = false;
    this.hoverNodeId = null;
    // drop the semantic cache — results are target-specific.
    this.semanticResults = null;
    this.semanticState = "idle";
    // bump request token so any in-flight semantic load
    // whose captured token doesn't match drops its result.
    this.semanticRequestToken += 1;
    if (!input.targetPath) {
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      this.cancelScheduledResize();
      this.rootEl.empty();
      this.renderEmptyState();
      return;
    }
    this.maxDepth = DEFAULT_MAX_DEPTH;
    // restore the user's last-chosen lens for THIS target if we
    // have one persisted in lensByTarget. Falls through to the kind-aware
    // default otherwise. Without this, pivoting A → B → A loses the lens
    // preference for A because the modal blindly resets to the default on
    // every retarget. Honours the semantic-lens-Smart-Connections-installed
    // guard so we never land on a hidden lens.
    const remembered = this.rememberedLensFor(input.targetPath);
    if (remembered !== null) {
      this.activeLens = remembered;
    } else {
      // kind-aware default lens on retarget too, not just initial open.
      this.activeLens = this.defaultLensForNote(input.targetPath);
    }
    // Lens changed — degree memo must not survive into rebuild.
    this.cachedDegrees = null;
    this.spatialIndexState = null;
    this.positionGeneration += 1;
    // empty-state → valid target requires a full remount because
    // renderEmptyState() destroyed the header/canvas/detail DOM. Without this,
    // the user clicks "Use the active note" and gets a stuck empty view.
    if (!this.canvasEl) {
      const host = this.hubMounted && this.hubHost
        ? this.hubHost
        : this.contentEl;
      if (host) {
        // Rebuild view + layout up-front so mountConnectionsTree paints the
        // real graph on first frame (matches the constructor path).
        this.view = this.buildView();
        this.fallBackFromEmptyLens();
        this.layout = this.buildLayout(this.view);
        this.maybeApplySavedPositions();
        host.empty();
        host.addClass("molbio-connections-center-modal");
        this.mountConnectionsTree(host);
        return;
      }
    }
    void this.rebuild().catch((err) => {
      console.error("[molbio] connections center rebuild failed:", err);
      notify.error("Update Connections Center", err);
    });
  }

  // ────────────────────────────────────────────────────────────────────────
  // DOM construction
  // ────────────────────────────────────────────────────────────────────────

  private renderEmptyState(): void {
    const wrap = this.rootEl.createDiv({ cls: "molbio-modal-empty-state molbio-connections-empty" });
    const icon = wrap.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(icon, "share-2");
    wrap.createEl("p", {
      text: "Choose a note",
      cls: "molbio-modal-empty-state-title",
    });
    wrap.createEl("p", {
      text: "No note is active. Choose a MolBio note to see its connections.",
      cls: "molbio-modal-empty-state-desc",
    });

    // Inline lens legend. Helps the user understand what to expect *before*
    // opening a note, so the empty state pulls double duty as a primer.
    const legend = wrap.createDiv({ cls: "molbio-connections-empty-legend" });
    const legendLenses: readonly { lens: ConnectionsLens; hint: string }[] = [
      { lens: "lineage", hint: "parent / child plasmids" },
      { lens: "deps", hint: "primers, parts, op inputs" },
      { lens: "notebook", hint: "linked notebook entries" },
      // Hint describes the structural slice; the action below opens the
      // on-demand sequence-level builder.
      { lens: "similarity", hint: "shared structure (parents, stocks, kind)" },
      { lens: "provenance", hint: "operation history events" },
    ];
    for (const { lens, hint } of legendLenses) {
      const row = legend.createDiv({ cls: "molbio-connections-empty-legend-row" });
      const lensIcon = row.createSpan({ cls: "molbio-connections-empty-legend-icon" });
      setIcon(lensIcon, LENS_ICONS[lens]);
      row.createSpan({
        text: LENS_LABELS[lens],
        cls: "molbio-connections-empty-legend-label",
      });
      row.createSpan({
        text: hint,
        cls: "molbio-connections-empty-legend-hint",
      });
    }

    if (this.retargetHandler) {
      const retryBtn = wrap.createEl("button", {
        text: "Choose a MolBio note",
        cls: "mod-cta molbio-connections-empty-cta",
        attr: {
          type: "button",
          "aria-description": "Choose a MolBio note from this vault",
          "data-full-text": "Choose a MolBio note from this vault",
        },
      });
      retryBtn.addEventListener("click", () => {
        new ConnectionsNotePicker(this.app, (file) => {
          void this.retargetHandler?.(file.path);
        }).open();
      });
    }
  }

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-connections-header" });
    this.headerEl = header;

    const titleWrap = header.createDiv({ cls: "molbio-connections-title-wrap" });
    titleWrap.createDiv({
      text: this.displayNoteTitle(this.input.targetPath),
      cls: "molbio-connections-target",
      attr: { "aria-description": this.input.targetPath, "data-full-text": this.input.targetPath },
    });
    // the note's name and its counts share one line; the lens in use is the pressed chip below, not repeated here.
    this.subtitleEl = titleWrap.createDiv({ cls: "molbio-connections-subtitle" });
    this.refreshSubtitle();

    // Two named chip rows — lens filters above, action chips below —
    // so the header doesn't read as chip-soup at typical modal widths
    // (1100px). The wrapper preserves the original `chipRowEl` reference
    // (for post-render syncing) by aliasing it to the lens row.
    const chipRowGroup = header.createDiv({
      cls: "molbio-connections-chip-row-group",
    });
    const chipRow = chipRowGroup.createDiv({
      cls: "molbio-connections-chips molbio-connections-chips--lenses",
      attr: { role: "group", "aria-label": "Filter Connections Center by lens" },
    });
    this.chipRowEl = chipRow;
    // Action row receives List nodes / Reset / Export / Inventory / Sankey
    // chips below the lens filters. role="group" with a distinct label so
    // screen readers announce the second group as a different cluster.
    const actionRow = chipRowGroup.createDiv({
      cls: "molbio-connections-chips molbio-connections-chips--actions",
      attr: { role: "group", "aria-label": "Connections Center actions" },
    });

    // Render the semantic chip only when Smart Connections is enabled;
    // without it, show the five built-in lenses. While its index warms up,
    // the chip stays visible and reads "indexing".
    const semanticVisible = this.smartConnections.isInstalled();
    for (const lens of LENS_ORDER) {
      if (lens === "semantic" && !semanticVisible) continue;
      const chip = chipRow.createEl("button", {
        cls: "molbio-chip molbio-connections-chip",
        attr: {
          type: "button",
          "data-lens": lens,
          "aria-pressed": String(this.activeLens === lens),
          "aria-description": chipTitle(lens),
          "data-full-text": chipTitle(lens),
        },
      });
      const iconEl = chip.createSpan({ cls: "molbio-connections-chip-icon" });
      setIcon(iconEl, LENS_ICONS[lens]);
      chip.createSpan({ text: LENS_LABELS[lens], cls: "molbio-connections-chip-label" });
      chip.addEventListener("click", () => {
        if (this.activeLens === lens) {
          // Clicking "All" after an empty-lens fallback confirms it as the
          // lens to remember for this note.
          if (this.lensFallbackFrom !== null) {
            this.lensFallbackFrom = null;
            void this.persistToSettings();
          }
          return;
        }
        this.activeLens = lens;
        // Degree memo is keyed by active lens — invalidate before rebuilding.
        this.cachedDegrees = null;
        void this.rebuild({ lensChosenByUser: true });
        void this.persistToSettings();
        // Semantic lens fetches its data lazily on first selection; subsequent
        // toggles re-render from cache until retarget() resets it.
        if (lens === "semantic") void this.loadSemanticIfNeeded();
      });
    }
    // Depth stepper: how many links away from the open note to show (1 or 2).
    // An end step stays focusable and reads as disabled, so focus never drops.
    // it leads the actions at the row's right end, so a lens chip that appears at depth 2 moves no step under the pointer.
    const depth = actionRow.createDiv({
      cls: "molbio-connections-depth",
      attr: { role: "group", "aria-label": "Depth: links away from this note" },
    });
    const stepButton = (text: string, label: string): HTMLButtonElement => depth.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-connections-depth-step",
      text,
      attr: { type: "button", "aria-label": label },
    });
    const fewer = stepButton("\u2212", "Show only notes linked directly");
    const depthValue = depth.createSpan({ cls: "molbio-connections-depth-value" });
    const more = stepButton("+", "Also show notes two links away");
    const syncDepth = (): void => {
      depthValue.setText(`Depth: ${this.maxDepth}`);
      fewer.setAttribute("aria-disabled", String(this.maxDepth <= 1));
      more.setAttribute("aria-disabled", String(this.maxDepth >= 2));
    };
    const stepDepth = (to: number): void => {
      if (this.maxDepth === to) return;
      this.maxDepth = to;
      syncDepth();
      void this.rebuild();
      void this.persistToSettings();
    };
    fewer.addEventListener("click", () => stepDepth(1));
    more.addEventListener("click", () => stepDepth(2));
    syncDepth();

    // List-nodes toggle. Tab-traversable jump-table for the active
    // lens's filtered node set (not the unified view) so the list mirrors
    // exactly what the user sees on the canvas right now.
    // Mounted into actionRow (not chipRow) so action
    // chips group separately from lens filters.
    const listToggle = actionRow.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-graph-list-toggle",
      attr: {
        type: "button",
        "aria-label": "Toggle node list",
        "aria-description": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "data-full-text": "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "aria-expanded": "false",
        "aria-controls": "molbio-connections-list-panel",
      },
    });
    const listIcon = listToggle.createSpan({ cls: "molbio-connections-chip-icon" });
    setIcon(listIcon, "list");
    // Pin the chip count to the data source for the
    // active lens. activeLensNodes() returns [] for the semantic lens (its
    // results render via the dedicated overlay, not the canvas), so the
    // chip would otherwise read "List nodes (0)" even when SC returned matches.
    listToggle.createSpan({
      text: `List (${this.activeLensListCount()})`,
      cls: "molbio-graph-list-toggle-label",
    });
    listToggle.addEventListener("click", () => this.toggleListPanel());
    this.listToggleBtnEl = listToggle;

    // Action chips live in actionRow so visual
    // grouping is "lenses → actions". The trailing reset / inventory /
    // sankey / export buttons share this row.
    const reset = actionRow.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-connections-reset",
      attr: {
        type: "button",
        "aria-label": "Reset Connections Center layout",
        "aria-description": "Discard saved positions and re-target the active note",
        "data-full-text": "Discard saved positions and re-target the active note",
      },
    });
    const resetIcon = reset.createSpan({ cls: "molbio-connections-chip-icon" });
    setIcon(resetIcon, "rotate-ccw");
    reset.createSpan({ text: "Reset" });
    reset.addEventListener("click", () => this.resetState());

    // Export-to-Excalidraw chip. Renders the active lens slice
    // (or full graph when "all" is selected) as an Excalidraw scene, writes
    // the .excalidraw.md file alongside the target note, and opens it in the
    // Excalidraw view when the plugin is installed. Surgical addition — keeps
    // the existing chip row layout, no popover.
    const exportChip = actionRow.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-connections-export",
      attr: {
        type: "button",
        "aria-label": "Export to Excalidraw",
        "aria-description": "Export the active lens or unified graph as an Excalidraw scene",
        "data-full-text": "Export the active lens or unified graph as an Excalidraw scene",
      },
    });
    const exportIcon = exportChip.createSpan({ cls: "molbio-connections-chip-icon" });
    setIcon(exportIcon, "image-down");
    exportChip.createSpan({ text: "Export" });
    // Pass the chip + icon span so the export
    // method can show an is-loading state (spinner + disabled) during the
    // async write. Idempotency: re-clicks while loading are a no-op.
    exportChip.addEventListener("click", () => this.exportToExcalidraw(exportChip, exportIcon));

    // "Show in Inventory" jump chip.
    // Mirrors the plasmid view's chip — hidden via display:none when the
    // active note has zero linked stocks (never shown as a disabled stub),
    // count-aware label updates on retarget.
    // Placed on the title line rather than in the toolbar so adding a stock on refresh does not wrap the lens row or shift Depth.
    const stockSlot = titleWrap.createDiv({ cls: "molbio-connections-chips molbio-connections-chips--actions molbio-connections-title-stock" });
    const inventoryChip = stockSlot.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-connections-inventory",
      attr: {
        type: "button",
        "aria-label": "Show linked inventory stocks",
        "aria-description": "Show linked inventory items",
        "data-full-text": "Show linked inventory items",
      },
    });
    const inventoryIcon = inventoryChip.createSpan({ cls: "molbio-connections-chip-icon" });
    setIcon(inventoryIcon, "package");
    const inventoryLabel = inventoryChip.createSpan({
      cls: "molbio-connections-chip-label",
      text: "0 stocks",
    });
    inventoryChip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const commands = (this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      }).commands;
      if (commands?.executeCommandById?.("molbio:open-inventory")) return;
      if (commands?.executeCommandById?.("open-inventory")) return;
      notify.openFailed("Inventory");
    });
    // The slot goes with the link: an empty slot would still take a 12 px gap from the title.
    stockSlot.hide();
    this.inventoryChipBtn = inventoryChip;
    this.inventoryChipLabel = inventoryLabel;
    this.syncInventoryChip();

    // Cross-modal jump to the Operation Sankey for the
    // same lineage data. Mirrors the provenance-timeline-modal pattern
    // piggy-backs on the command palette so we don't need
    // to import the Sankey modal here. Plugin-id prefix first, bare id
    // fallback (Obsidian normalises both), Notice as last resort.
    const sankeyChip = actionRow.createEl("button", {
      cls: "molbio-chip molbio-connections-chip molbio-connections-sankey",
      attr: {
        type: "button",
        "aria-label": "View operation Sankey for this lineage",
        "aria-description": "Open the Operation Sankey diagram for this lineage",
        "data-full-text": "Open the Operation Sankey diagram for this lineage",
      },
    });
    const sankeyIcon = sankeyChip.createSpan({ cls: "molbio-connections-chip-icon" });
    setIcon(sankeyIcon, "git-branch");
    sankeyChip.createSpan({ text: "Sankey" });
    sankeyChip.addEventListener("click", (ev) => {
      ev.stopPropagation();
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
    this.refreshChips();
  }

  /** returns the node set currently rendered on the canvas, which
   *  depends on the active lens. "all" → unified view; otherwise the lens
   *  slice. Cheap; safe to call from list-panel render paths.
   *  semantic lens returns an empty set; its data renders via
   *  the dedicated semantic overlay. */
  /**
   * The role a node is drawn, listed and keyed by. The lineage and similarity
   * engines default notes to plasmid or construct, which can outrank the
   * notebook's own role; stock notes (including construct-deps stock entries)
   * and notebook-typed reports, projects or proteins are shown using the
   * notebook and deps slices the view already holds.
   */
  private shownRole(node: { id: string; role: string }): string {
    if (this.notebookRoles?.view !== this.view) {
      this.notebookRoles = {
        view: this.view,
        byId: new Map((this.view?.byLens?.notebook?.nodes ?? []).map((n) => [n.id, n.role])),
        depsById: new Map((this.view?.byLens?.deps?.nodes ?? []).map((n) => [n.id, n.role])),
      };
    }
    return shownConnectionsRole(
      node.role,
      this.notebookRoles.byId.get(node.id),
      this.notebookRoles.depsById.get(node.id),
    );
  }

  private activeLensNodes(): readonly ConnectionsNode[] {
    if (this.activeLens === "all") return this.view.nodes;
    if (this.activeLens === "semantic") return [];
    return this.view.byLens[this.activeLens]?.nodes ?? [];
  }

  /** Count for the "List nodes" chip label. Uses `activeLensNodes()` except on
   *  the semantic lens, where it returns `semanticResults.length` so the count
   *  matches the visible overlay instead of showing 0. */
  private activeLensListCount(): number {
    if (this.activeLens === "semantic") {
      return this.semanticResults?.length ?? 0;
    }
    return this.activeLensNodes().length;
  }

  /**
   * toggle the in-canvas "empty lens" overlay. Driven solely by
   * the active lens node count (excluding the semantic lens, which renders via
   * its own overlay) so it never collides with the list-panel search
   * placeholder — see shouldShowConnectionsCanvasEmptyOverlay.
   */
  private updateCanvasEmptyOverlay(): void {
    const isSemanticLens = this.activeLens === "semantic";
    const lensNodeCount = this.activeLensNodes().length;
    const show = shouldShowConnectionsCanvasEmptyOverlay({ lensNodeCount, isSemanticLens });
    // A note with no links draws one lone dot: say why under it, not over it.
    const lone = !show && !isSemanticLens && lensNodeCount === 1 && this.view.summary.edgeCount === 0;
    const el = this.canvasEmptyOverlayEl;
    if (el) {
      el.classList.toggle("is-lone", lone);
      const [title, desc] = Array.from(el.children);
      if (title) title.textContent = lone ? "No links yet." : "No nodes in this lens.";
      if (desc) desc.textContent = lone
        ? "Link this note to a plasmid or another note, and its connections show here."
        : "Switch to another lens, or pick the All lens to see every connection.";
    }
    setOverlayVisible(el, show || lone);
    this.refreshCanvasKey();
  }

  /** the key to the graph stays on the canvas, bottom left, whether or not a note is selected. */
  private refreshCanvasKey(): void {
    const wrap = this.canvasWrapEl;
    if (!wrap) return;
    const host = this.canvasKeyEl ?? (this.canvasKeyEl = wrap.createDiv({ cls: "molbio-connections-key" }));
    host.empty();
    this.renderNodeLegend(host);
    // A refresh that adds a role or a mark can make the key taller with no resize: fit clear of it as a resize does.
    this.refitForKey();
  }

  /** edges currently drawn. Mirrors the lens-filter logic above so
   *  degree counts in the list reflect what the canvas actually shows. */
  private activeLensEdges(): readonly ConnectionsEdge[] {
    if (this.activeLens === "all") return this.view.edges;
    if (this.activeLens === "semantic") return [];
    return this.view.byLens[this.activeLens]?.edges ?? [];
  }

  /** The lines the canvas paints: one per pair of notes, grouped once per layout. */
  private paintedLines(): ReturnType<ForceLayout["getEdges"]> {
    if (this.linesCache?.layout !== this.layout) {
      this.linesCache = { layout: this.layout, lines: drawnLines(this.layout.getEdges(), (e) => [e.source, e.target]) };
    }
    return this.linesCache.lines;
  }

  private refreshSubtitle(): void {
    if (!this.subtitleEl) return;
    const summary = this.view.summary;
    const visible = this.activeLens === "all"
      ? summary.nodeCount
      : this.activeLens === "semantic"
        ? (this.semanticResults?.length ?? 0)
        : (this.view.byLens[this.activeLens]?.nodes.length ?? 0);
    const visibleEdges = this.activeLens === "all"
      ? summary.edgeCount
      : this.activeLens === "semantic"
        ? 0
        : (this.view.byLens[this.activeLens]?.edges.length ?? 0);
    // the totals of the slice in view; the pressed lens chip already names the slice.
    this.subtitleEl.empty();
    // Semantic lens has no graph nodes/edges; show the result count + a
    // status string ("indexing", "uninstalled", etc.) instead of the
    // graph-shape totals so the user understands what the count means.
    if (this.activeLens === "semantic") {
      this.subtitleEl.createSpan({
        text: `${visible.toLocaleString()} result${visible === 1 ? "" : "s"}`,
      });
      this.subtitleEl.createSpan({ text: " · ", cls: "molbio-connections-subtitle-sep" });
      this.subtitleEl.createSpan({
        text: describeSemanticState(this.semanticState),
      });
    } else {
      this.subtitleEl.createSpan({ text: countOf(visible, "node") });
      this.subtitleEl.createSpan({ text: " · ", cls: "molbio-connections-subtitle-sep" });
      const lines = this.paintedLines().length;
      const edgesEl = this.subtitleEl.createSpan({ text: countOf(lines, "edge") });
      if (lines < visibleEdges) {
        edgesEl.setAttribute("aria-label", `${visibleEdges.toLocaleString()} ${visibleEdges === 1 ? "link" : "links"}: a pair of notes linked more than one way shares one line`);
      }
    }
  }

  private refreshChips(): void {
    if (!this.chipRowEl) return;
    const chips = this.chipRowEl.querySelectorAll<HTMLButtonElement>(".molbio-connections-chip[data-lens]");
    chips.forEach((chip) => {
      const key = chip.getAttribute("data-lens") as LensKey | null;
      if (!key) return;
      const isActive = this.activeLens === key;
      chip.toggleClass("is-active", isActive);
      chip.setAttribute("aria-pressed", String(isActive));
      const count = key === "all"
        ? this.view.summary.nodeCount
        : key === "semantic"
          ? (this.semanticResults?.length ?? 0)
          : (this.view.byLens[key]?.nodes.length ?? 0);
      const populated = count > 0;
      chip.toggleClass("is-empty", !populated);

      // Refresh inline count badge so each chip self-documents its slice
      // size without forcing the user to toggle through every lens.
      let countEl = chip.querySelector<HTMLSpanElement>(".molbio-connections-chip-count");
      if (!countEl) {
        countEl = chip.createSpan({ cls: "molbio-connections-chip-count" });
      }
      countEl.setText(formatChipCount(count));

      // Tooltip surfaces the slice count + a hint of *why* the chip is muted.
      // Helps the reduced-motion path before any click.
      const baseTitle = chipTitle(key, count);
      if (key === "semantic") {
        // Semantic chip has its own state-aware tooltip (indexing, no
        // results, etc.) — guard against the generic "no data yet" copy
        // which would mislead users when SC is still indexing.
        const semanticTitle = describeSemanticState(this.semanticState);
        chip.setAttribute("aria-description", `${baseTitle} — ${semanticTitle}`);
        chip.setAttribute("data-full-text", `${baseTitle} — ${semanticTitle}`);
        chip.setAttribute(
          "aria-label",
          `Semantic lens, ${count} result${count === 1 ? "" : "s"}. ${semanticTitle}.`,
        );
      } else if (key === "similarity" && populated) {
        // Surface the slice's `source` ("structural" vs. "semantic") in the
        // Similarity chip tooltip and count so users can tell the signals apart.
        const sliceSource = this.similarityChipSourceLabel();
        const labelText = `${count} similar (${sliceSource})`;
        countEl.setText(labelText);
        chip.setAttribute("aria-description", `${baseTitle}, ${sliceSource}`);
        chip.setAttribute("data-full-text", `${baseTitle}, ${sliceSource}`);
        chip.setAttribute(
          "aria-label",
          `${LENS_LABELS[key]} lens, ${count} ${sliceSource} node${count === 1 ? "" : "s"}.`,
        );
        chip.setAttribute("data-similarity-source", sliceSource);
      } else if (!populated && key !== "all") {
        chip.setAttribute("aria-description", `${LENS_LABELS[key]} lens — no data for this construct yet.`);
        chip.setAttribute("data-full-text", `${LENS_LABELS[key]} lens — no data for this construct yet.`);
        chip.setAttribute("aria-label", `${LENS_LABELS[key]} lens, empty for this construct.`);
      } else {
        chip.setAttribute("aria-description", baseTitle);
        chip.setAttribute("data-full-text", baseTitle);
        chip.setAttribute(
          "aria-label",
          `${LENS_LABELS[key]} lens, ${count} node${count === 1 ? "" : "s"}.`,
        );
      }
    });
  }

  /**
   * Read the slice-wide `source` from the structural
   * similarity slice. Returns "structural" by default (back-compat with
   * legacy slices that don't carry the field).
   */
  private similarityChipSourceLabel(): "structural" | "semantic" {
    const slice = this.structuralSimilarity;
    if (!slice || !slice.nodes || slice.nodes.length === 0) return "structural";
    // Read from the first node carrying `source`. The slice builder
    // assigns the same source to every node today; reading the first
    // hit avoids a full scan on render.
    for (const node of slice.nodes) {
      if (node.source === "semantic") return "semantic";
      if (node.source === "structural") return "structural";
    }
    return "structural";
  }

  /**
   * Keep the title-row "Show in
   * Inventory" chip in sync with the active note's `inventory-stocks`
   * frontmatter (3 supported keys). Hides the chip entirely when no stocks
   * are linked rather than showing a disabled stub — calm UI matches the
   * plasmid-view chip pattern. Updates the label + tooltip with the count.
   */
  private syncInventoryChip(): void {
    if (!this.inventoryChipBtn || !this.inventoryChipLabel) return;
    let count = 0;
    if (this.input.targetPath) {
      const file = this.app.vault.getAbstractFileByPath(this.input.targetPath);
      if (file instanceof TFile) {
        const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter
          ?? null) as Record<string, unknown> | null;
        let raw: unknown = undefined;
        for (const key of STOCK_KEYS) {
          if (fm?.[key] != null) { raw = fm[key]; break; }
        }
        if (Array.isArray(raw)) {
          for (const entry of raw) {
            if (typeof entry === "string" && entry.trim().length > 0) count++;
          }
        } else if (typeof raw === "string" && raw.trim().length > 0) {
          count = 1;
        }
      }
    }
    const slot = this.inventoryChipBtn.parentElement;
    if (count <= 0) {
      if (slot) slot.hide();
      return;
    }
    if (slot) slot.show();
    this.inventoryChipLabel.setText(`${count} ${count === 1 ? "stock" : "stocks"}`);
    const tooltip = `Show ${count} linked inventory item${count === 1 ? "" : "s"}`;
    this.inventoryChipBtn.setAttribute("aria-label", tooltip);
    this.inventoryChipBtn.setAttribute("aria-description", tooltip);
    this.inventoryChipBtn.setAttribute("data-full-text", tooltip);
  }

  private renderBody(): void {
    const body = this.rootEl.createDiv({ cls: "molbio-connections-body" });
    this.bodyEl = body;

    // Canvas wrap (left). Keeps a fixed 70/30 split with the detail panel on
    // the right so the layout stays predictable across themes.
    const wrap = body.createDiv({ cls: "molbio-connections-canvas-wrap" });
    this.canvasWrapEl = wrap;
    const label = wrap.createSpan({ cls: "molbio-sr-only", text: "Connections Center graph" });
    label.id = `molbio-connections-canvas-label-${++connectionsCanvasLabelSequence}`;
    this.canvasLabelEl = label;
    const canvas = wrap.createEl("canvas", { cls: "molbio-connections-canvas" });
    this.canvasEl = canvas;
    // Use role="img" with aria-labelledby pointing to an off-screen span so
    // screen readers announce the canvas without Obsidian showing an aria-label
    // hover tooltip over the graph.
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", label.id);
    this.refreshCanvasAriaLabel();

    const hoverLayer = wrap.createDiv({
      cls: "molbio-connections-hover-layer",
      attr: { "aria-hidden": "true" },
    });
    const hoverCard = hoverLayer.createDiv({
      cls: "molbio-graph-hover-card molbio-popover-fade",
      attr: { role: "tooltip" },
    });
    this.hoverCardEl = hoverCard;

    // Tab-traversable list panel mounted as a sibling overlay onto
    // the canvas wrap, bound to the active lens's slice.
    this.renderListPanel(wrap);

    // semantic-lens overlay. Sits on top of the canvas so we
    // don't interfere with the force-graph hot path; toggled visible only
    // when activeLens === "semantic". The list lives in its own DOM element
    // so the canvas keeps its mouse-event handlers without conditionals.
    this.renderSemanticOverlay(wrap);

    // in-canvas "empty lens" overlay. Mirrors the list-panel
    // placeholder over the canvas so a lens with zero nodes reads as
    // intentional rather than a broken paint. Hidden by default; visibility
    // is driven by updateCanvasEmptyOverlay(). pointer-events:none so it never
    // intercepts canvas drag/pan.
    const emptyOverlay = wrap.createDiv({
      cls: "molbio-connections-canvas-empty",
      attr: { role: "status", "aria-live": "polite" },
    });
    emptyOverlay.hide();
    emptyOverlay.createEl("p", {
      text: "No nodes in this lens.",
      cls: "molbio-modal-empty-state-title",
    });
    emptyOverlay.createEl("p", {
      text: "Switch to another lens, or pick the All lens to see every connection.",
      cls: "molbio-modal-empty-state-desc",
    });
    this.canvasEmptyOverlayEl = emptyOverlay;
    this.updateCanvasEmptyOverlay();

    // Detail panel (right). Built once and refreshed on selection.
    this.detailEl = body.createDiv({ cls: "molbio-connections-detail" });
    this.renderDetailPanel();

    // If the modal opened directly into the semantic lens (e.g. user
    // persisted that preference), show the overlay + kick off the fetch.
    if (this.activeLens === "semantic") {
      this.refreshSemanticOverlay();
      void this.loadSemanticIfNeeded();
    }
  }

  /**
   * Build the hidden list-panel overlay: a right-anchored sliding panel with
   * search, sort, and a tabbable `<ul>` of buttons for the active lens's
   * filtered node set (180ms ease-out; instant under prefers-reduced-motion).
   */
  private renderListPanel(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-graph-list-panel",
      attr: {
        id: "molbio-connections-list-panel",
        role: "region",
        "aria-label": "Node list",
        "aria-hidden": "true",
        // Also `inert` so hidden children
        // (search input, sort select, close button, list items)
        // stay out of the tab order until the panel slides in.
        inert: "",
      },
    });
    panel.classList.add("is-collapsed");
    this.listPanelEl = panel;

    const head = panel.createDiv({ cls: "molbio-graph-list-panel-head" });
    head.createEl("strong", {
      text: "Lens nodes",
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
        "aria-label": "Filter nodes",
      },
    });
    // Keystrokes flip `style.display` on the
    // already-materialized `<li>` rows instead of rebuilding the entire
    // `<ul>`, avoiding filter-flash, lost focus and scroll-jump. Sort
    // changes and lens swaps still call `refreshListItems()` because they
    // reshape the row ORDER / underlying node set.
    //
    // Keystrokes are still coalesced into a single per-frame pass to avoid
    // scheduling redundant work — the show/hide pass is cheap but still
    // better off batched.
    const applyListSearchDebounced = rafDebounce(() =>
      this.applyListSearchVisibility(),
    );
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

  private toggleListPanel(): void {
    this.setListPanelOpen(!this.listPanelOpen);
  }

  private setListPanelOpen(open: boolean): void {
    this.listPanelOpen = open;
    const panel = this.listPanelEl;
    const toggle = this.listToggleBtnEl;
    if (open) {
      // The panel is built during the modal's initial empty/placeholder graph
      // render, while the real vault graph often arrives asynchronously. Keep
      // the hidden row DOM aligned with the visible List(n) count every time
      // the user opens it, otherwise a freshly loaded graph can advertise
      // List(130) while the panel still says "No nodes in the active lens."
      this.refreshListItems();
    }
    if (panel) {
      panel.classList.toggle("is-collapsed", !open);
      panel.setAttribute("aria-hidden", String(!open));
      // Hidden panels would leak Tab focus because
      // `opacity:0 + pointer-events:none + aria-hidden` doesn't remove
      // children from the tab order. `inert` is the canonical fix
      // (as in the notebook-graph edge inspector). All modern
      // Obsidian-shipped Electron Chromium builds support inert.
      if (open) {
        panel.removeAttribute("inert");
      } else {
        panel.setAttribute("inert", "");
      }
    }
    if (toggle) toggle.setAttribute("aria-expanded", String(open));
    this.requestStaticPaint();
    if (open) {
      const target = this.listSearchInputEl;
      if (target) queueMicrotask(() => target.focus({ preventScroll: true }));
    } else if (this.canvasEl) {
      const canvas = this.canvasEl;
      queueMicrotask(() => canvas.focus({ preventScroll: true }));
    }
  }

  /**
   * Rebuild the list `<ul>` from the *active lens's* node set so the
   * list always mirrors what's drawn on the canvas. Per-call cost is O(n
   * log n + e); invoked from human-driven control changes (lens swap, sort),
   * never inside the rAF loop. Search keystrokes go through
   * `applyListSearchVisibility` instead.
   *
   * Each rendered `<li>` is stashed in `listItemEntries` with its
   * precomputed lowercase haystack so the keystroke filter can toggle
   * visibility without rebuilding the DOM.
   */
  /** Folder context for nodes whose title repeats in `nodes` (the active
   *  lens). Cached per node list, so hover-card updates reuse it. */
  private lensTitleContexts(nodes: readonly ConnectionsNode[]): Map<string, string> {
    const cache = this.titleContextCache;
    if (cache && cache.nodes === nodes) return cache.contexts;
    const contexts = titleDisambiguators(nodes);
    this.titleContextCache = { nodes, contexts };
    return contexts;
  }

  private refreshListItems(): void {
    const items = this.listItemsEl;
    if (!items) return;
    items.empty();
    this.listItemEntries = [];
    this.listEmptyResultsLi = null;
    const nodes = this.activeLensNodes();
    if (nodes.length === 0) {
      items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: "No nodes in the active lens.",
      });
      return;
    }
    const degreeById = this.computeNodeDegrees();
    // Build the FULL sorted list (no search filter
    // applied here). The keystroke handler will toggle each item's
    // visibility against the query.
    const sorted: Array<{ node: ConnectionsNode; degree: number; haystack: string }> = [];
    for (const node of nodes) {
      const label = (node.title || node.id).toLowerCase();
      sorted.push({
        node,
        degree: degreeById.get(node.id) ?? 0,
        haystack: label,
      });
    }
    sorted.sort((a, b) => {
      const aLabel = a.node.title || a.node.id;
      const bLabel = b.node.title || b.node.id;
      switch (this.listSortBy) {
        case "degree":
          return b.degree - a.degree || aLabel.localeCompare(bLabel);
        case "role": {
          const r = this.shownRole(a.node).localeCompare(this.shownRole(b.node));
          if (r !== 0) return r;
          return aLabel.localeCompare(bLabel);
        }
        case "title":
        default:
          return aLabel.localeCompare(bLabel);
      }
    });
    const colors = this.colorPalette();
    const contexts = this.lensTitleContexts(nodes);
    for (const entry of sorted) {
      const li = items.createEl("li", { cls: "molbio-graph-list-panel-item" });
      const fill = this.roleFill(colors, this.shownRole(entry.node));
      const label = entry.node.title || entry.node.id;
      const context = contexts.get(entry.node.id);
      const btn = li.createEl("button", {
        cls: "molbio-graph-list-panel-btn",
        attr: {
          type: "button",
          tabindex: "0",
          "data-node-id": entry.node.id,
          "data-full-text": label,
          "aria-label":
            `${label}${context ? `, in ${context}` : ""}, role ${this.shownRole(entry.node)}, ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
        },
      });
      const dot = btn.createSpan({ cls: "molbio-graph-list-panel-dot" });
      dot.style.setProperty("--molbio-dot-fill", fill);
      const text = btn.createSpan({ cls: "molbio-graph-list-panel-text" });
      // Long titles lose their middle, not their distinguishing end.
      renderMiddleEllipsis(text, label, "molbio-graph-list-panel-label");
      // A repeated title gets its folder so namesakes can be told apart.
      if (context) renderMiddleEllipsis(text, context, "molbio-graph-list-panel-context", 18);
      text.createSpan({
        text: `${titleCase(this.shownRole(entry.node))} · ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
        cls: "molbio-graph-list-panel-sub",
      });
      btn.addEventListener("click", () => this.focusNodeFromList(entry.node.id));
      btn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.focusNodeFromList(entry.node.id);
        }
      });
      this.listItemEntries.push({ li, haystack: entry.haystack });
    }
    // Pre-build the "no match" placeholder; flipped by
    // `applyListSearchVisibility` when zero items match the query.
    this.listEmptyResultsLi = items.createEl("li", {
      cls: "molbio-graph-list-panel-empty",
      text: "",
    });
    this.listEmptyResultsLi.hide();
    // Sync visibility against the live query so a sort change while a
    // query is active doesn't leak filtered-out rows.
    this.applyListSearchVisibility();
  }

  /**
   * Keystroke search filter — toggles `style.display`
   * on each materialized `<li>` instead of rebuilding the whole list.
   * Updates the "no match" placeholder text and visibility in the same
   * pass so the empty-state copy stays in sync with the live query.
   */
  private applyListSearchVisibility(): void {
    if (this.listItemEntries.length === 0) return;
    const query = this.listSearchQuery.trim().toLowerCase();
    let visibleCount = 0;
    for (const entry of this.listItemEntries) {
      const show = query ? entry.haystack.includes(query) : true;
      entry.li.style.display = show ? "" : "none";
      if (show) visibleCount++;
    }
    if (this.listEmptyResultsLi) {
      if (visibleCount === 0) {
        this.listEmptyResultsLi.setText(
          query
            ? `No nodes match "${this.listSearchQuery}"`
            : "No nodes to show.",
        );
        this.listEmptyResultsLi.show();
      } else {
        this.listEmptyResultsLi.hide();
      }
    }
  }

  /** Degree count over the active lens's edge set.
   *
   *  Memoized — the result only changes when the active lens
   *  flips or the underlying graph data is replaced. Search keystrokes,
   *  sort-by changes, and re-renders all reuse the cached map. Invalidated
   *  in `rebuild()` and the lens-chip click handler. */
  private computeNodeDegrees(): Map<string, number> {
    if (this.cachedDegrees) return this.cachedDegrees;
    const degrees = new Map<string, number>();
    for (const node of this.activeLensNodes()) degrees.set(node.id, 0);
    for (const edge of this.activeLensEdges()) {
      degrees.set(edge.fromId, (degrees.get(edge.fromId) ?? 0) + 1);
      degrees.set(edge.toId, (degrees.get(edge.toId) ?? 0) + 1);
    }
    this.cachedDegrees = degrees;
    return degrees;
  }

  /** keep the toggle's count badge + items in sync after a lens
   *  swap, depth change, or rebuild. */
  private refreshListAfterChange(): void {
    if (this.listToggleBtnEl) {
      const labelEl = this.listToggleBtnEl.querySelector<HTMLSpanElement>(
        ".molbio-graph-list-toggle-label",
      );
      if (labelEl) {
        // Same data-source-pinned count as the
        // initial render path above (semantic uses semanticResults.length).
        labelEl.setText(`List (${this.activeLensListCount()})`);
      }
    }
    if (this.listPanelOpen) this.refreshListItems();
  }

  /** react to a list selection by centring the camera on the chosen
   *  node, flashing an accent ring, selecting it as a canvas click does, and
   *  announcing the selection. */
  private focusNodeFromList(nodeId: string): void {
    const live = this.layout.getNode(nodeId);
    if (!live) return;
    // Close the list first: closing it re-fits the whole graph, which would
    // undo the centring below.
    this.setListPanelOpen(false);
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
    // The detail pane shows the row's node, as after a canvas click.
    this.selectedNodeId = nodeId;
    this.selectionCleared = false;
    this.openingSelection = false;
    this.renderDetailPanel();
    const meta = this.findNodeMeta(nodeId);
    const title = meta?.title || live.data.title || nodeId;
    const role = (meta ? this.shownRole(meta) : "") || String(live.data.role) || "node";
    const degree = this.computeNodeDegrees().get(nodeId) ?? 0;
    this.announce(
      `Selected ${title}. Role: ${titleCase(role)}. ${degree} connection${degree === 1 ? "" : "s"}.`,
    );
    this.requestPaint();
  }

  private renderDetailPanel(): void {
    const el = this.detailEl;
    if (!el) return;
    el.empty();

    if (!this.selectedNodeId) {
      this.renderDetailPlaceholder(el);
      return;
    }

    const liveNode = this.layout.getNode(this.selectedNodeId);
    if (!liveNode) {
      this.renderDetailPlaceholder(el);
      return;
    }
    // Cross-reference the unified view so we get the right `sources` array
    // even when the active lens is a sub-graph slice.
    const meta = this.findNodeMeta(liveNode.id);
    const node = meta ?? {
      id: liveNode.id,
      path: liveNode.data.path,
      title: liveNode.data.title,
      role: liveNode.data.role,
      depth: 0,
      sources: liveNode.data.tags as ConnectionsLens[],
    };

    const head = el.createDiv({ cls: "molbio-connections-detail-head" });
    head.createEl("h3", {
      text: node.title || "(untitled)",
      cls: "molbio-connections-detail-title",
    });
    if (node.path) {
      head.createDiv({
        text: prettifyPath(node.path),
        cls: "molbio-connections-detail-path",
        attr: { "aria-description": node.path, "data-full-text": node.path },
      });
    }

    const meta1 = el.createDiv({ cls: "molbio-connections-detail-meta" });
    meta1.createSpan({ text: "Role", cls: "molbio-connections-detail-meta-label" });
    meta1.createSpan({
      text: titleCase(this.shownRole(node) || "note"),
      cls: "molbio-connections-detail-meta-value",
    });

    if (node.depth >= 0) {
      const meta2 = el.createDiv({ cls: "molbio-connections-detail-meta" });
      meta2.createSpan({ text: "Depth", cls: "molbio-connections-detail-meta-label" });
      meta2.createSpan({
        text: node.depth === 0
          ? "Target (0 hops)"
          : `${node.depth} hop${node.depth === 1 ? "" : "s"}`,
        cls: "molbio-connections-detail-meta-value",
      });
    }

    if (node.sources.length) {
      const sourcesRow = el.createDiv({ cls: "molbio-connections-detail-sources" });
      const sourceCount = node.sources.length;
      sourcesRow.createSpan({
        text: `Appears in ${sourceCount} lens${sourceCount === 1 ? "" : "es"}`,
        cls: "molbio-connections-detail-meta-label",
      });
      const list = sourcesRow.createDiv({ cls: "molbio-connections-detail-sources-list" });
      for (const lens of node.sources) {
        const tag = list.createSpan({
          cls: "molbio-connections-source-tag",
          attr: {
            "aria-description": `Contributed by the ${LENS_LABELS[lens]} lens`,
            "data-full-text": `Contributed by the ${LENS_LABELS[lens]} lens`,
          },
        });
        const iconEl = tag.createSpan({ cls: "molbio-connections-source-tag-icon" });
        setIcon(iconEl, LENS_ICONS[lens]);
        tag.createSpan({ text: LENS_LABELS[lens] });
      }
    }

    const canRetarget =
      Boolean(node.path)
      && node.path !== this.input.targetPath
      && this.retargetHandler != null;

    // no "Open note" for the note the tab behind the dialog already shows (opening it would only close the dialog,
    // which Close and Esc do); a note shown nowhere, or in another tab, keeps it.
    const offerOpen = Boolean(node.path) && !this.showsInActiveTab(node.path);
    if (!canRetarget && !offerOpen) {
      this.renderEdgeEvidence(el, node);
      return;
    }
    const actions = el.createDiv({ cls: "molbio-connections-detail-actions" });

    // Primary action depends on whether re-targeting is available. If yes, the
    // user is most likely exploring outward through the graph, so the primary
    // CTA stays "show this construct's connections"; "Open note" drops to a
    // secondary action. Otherwise "Open note" is the primary CTA.
    if (canRetarget) {
      const retargetBtn = actions.createEl("button", {
        text: "Show this construct's connections",
        cls: "mod-cta molbio-connections-detail-action molbio-connections-detail-action-primary",
        attr: {
          type: "button",
          "aria-description": "Re-target the Connections Center at this construct",
          "data-full-text": "Re-target the Connections Center at this construct",
        },
      });
      const icon = retargetBtn.createSpan({ cls: "molbio-connections-detail-action-icon" });
      setIcon(icon, "share-2");
      retargetBtn.addEventListener("click", () => {
        if (this.retargetHandler) {
          void this.retargetHandler(node.path);
        }
      });
    }

    if (offerOpen) {
      const openBtn = actions.createEl("button", {
        text: "Open note",
        cls: canRetarget
          ? "molbio-connections-detail-action molbio-connections-detail-action-secondary"
          : "mod-cta molbio-connections-detail-action molbio-connections-detail-action-primary",
        attr: {
          type: "button",
          "aria-description": "Open this note in the editor and close the modal",
          "data-full-text": "Open this note in the editor and close the modal",
        },
      });
      openBtn.addEventListener("click", () => {
        void this.openNote(node.path);
      });
    }

    // render evidence for every edge touching this node. The
    // user sees not just "what's connected" but "why" — frontmatter key,
    // source file, timestamp/actor for provenance edges. Click a row to
    // open the source file. Every edge is explainable.
    this.renderEdgeEvidence(el, node);
  }

  /** whether the tab a note would open in (the one behind the dialog) already shows this note, as a note or in the
   *  Workbench (whose view state names its file). */
  private showsInActiveTab(path: string): boolean {
    const leaf = this.app?.workspace?.getMostRecentLeaf?.();
    const view = leaf?.getViewState?.();
    // A pinned tab is not where a note opens: Obsidian opens it in another tab, so the button stays.
    if (!view || view.pinned) return false;
    const state = view.state as { file?: unknown } | undefined;
    return typeof state?.file === "string" && state.file === path;
  }

  private renderEdgeEvidence(
    el: HTMLDivElement,
    node: ConnectionsNode,
  ): void {
    const incoming: ConnectionsEdge[] = [];
    const outgoing: ConnectionsEdge[] = [];
    for (const edge of this.view.edges) {
      if (edge.fromId === node.id) outgoing.push(edge);
      else if (edge.toId === node.id) incoming.push(edge);
    }
    if (incoming.length + outgoing.length === 0) return;

    // A note joined in several ways is one row with all its relations, not one row for each.
    const groups = groupEdgesByNote(incoming, outgoing);

    const section = el.createDiv({ cls: "molbio-connections-detail-evidence" });
    section.createEl("h4", {
      text: `Connections (${new Set(groups.map((group) => group.otherId)).size})`,
      cls: "molbio-connections-detail-section-title",
    });

    const list = section.createDiv({
      cls: "molbio-connections-detail-evidence-list",
    });

    // two different notes with one title (one plasmid name in two folders) each show where they are.
    const pathsByTitle = new Map<string, Set<string>>();
    for (const group of groups) {
      const other = this.view.nodes.find((n) => n.id === group.otherId);
      const title = other?.title ?? other?.path ?? group.otherId;
      pathsByTitle.set(title, (pathsByTitle.get(title) ?? new Set<string>()).add(other?.path ?? group.otherId));
    }
    const whereByPath = new Map<string, string>();
    for (const paths of pathsByTitle.values()) {
      if (paths.size > 1) for (const [path, label] of pathLabels([...paths])) whereByPath.set(path, label);
    }

    for (const group of groups) {
      const other = this.view.nodes.find((n) => n.id === group.otherId);
      const otherTitle = other?.title ?? other?.path ?? group.otherId;
      const row = list.createDiv({ cls: "molbio-connections-detail-evidence-row" });

      const head = row.createDiv({ cls: "molbio-connections-detail-evidence-head" });
      head.createSpan({
        text: group.direction === "in" ? "←" : "→",
        cls: "molbio-connections-detail-evidence-arrow",
        attr: { "aria-label": group.direction === "in" ? "incoming" : "outgoing" },
      });
      // the note's name opens it, so a line of evidence in that same note does not print its path a second time.
      const otherPath = other?.path ?? "";
      if (otherPath) {
        const open = head.createEl("button", {
          text: otherTitle,
          cls: "molbio-connections-detail-evidence-other",
          attr: { type: "button", "aria-label": `Open ${otherPath}`, "data-full-text": `Open ${otherPath}` },
        });
        open.addEventListener("click", () => {
          void this.openNote(otherPath);
        });
      } else {
        head.createSpan({ text: otherTitle, cls: "molbio-connections-detail-evidence-other" });
      }
      const rels = head.createSpan({ cls: "molbio-connections-detail-evidence-rels" });
      for (const relation of group.relations) {
        rels.createSpan({ text: relation, cls: "molbio-connections-detail-evidence-rel" });
      }
      if (otherPath && (pathsByTitle.get(otherTitle)?.size ?? 0) > 1) {
        row.createDiv({ text: whereByPath.get(otherPath) ?? prettifyPath(otherPath), cls: "molbio-connections-detail-evidence-detail molbio-connections-detail-evidence-where" });
      }

      // Each relation's own evidence: its source files with the properties they declare, then its times and actors; a relation
      // with none says so. A line that supports every relation of the row needs no label; one that supports only some names them.
      for (const { relations, files, stamps, by } of group.evidence) {
        let label = relations.length < group.relations.length || !!by;
        const detail = (cls = ""): HTMLDivElement => {
          const ev = row.createDiv({ cls: `molbio-connections-detail-evidence-detail${cls}` });
          if (label) {
            ev.createSpan({ text: `${relations.join(", ")}${by ? ` (${by})` : ""}`, cls: "molbio-connections-detail-evidence-for" });
            label = false;
          }
          return ev;
        };
        if (!files.length && !stamps.length) {
          detail(" molbio-connections-detail-evidence-empty").createSpan({ text: "(no evidence)" });
          continue;
        }
        for (const { file, properties } of files) {
          // A file that is the row's own note is reached by its name: its line says so in words, with its property and label.
          const inOther = !!file && file === otherPath;
          const ev = detail();
          if (properties.length) {
            ev.createEl("span", {
              text: namedInWording(properties, inOther ? "other" : file && file === node.path ? "self" : "file"),
              cls: "molbio-connections-detail-evidence-key",
            });
          } else if (inOther) {
            ev.createEl("span", { text: "In the linked note", cls: "molbio-connections-detail-evidence-key" });
          }
          if (file && !inOther) {
            const link = ev.createEl("button", {
              text: prettifyPath(file),
              cls: "molbio-connections-detail-evidence-link",
              attr: {
                type: "button",
                "aria-label": `Open ${file}`,
                "data-full-text": `Open ${file}`,
              },
            });
            link.addEventListener("click", () => {
              void this.openNote(file);
            });
          }
        }
        if (stamps.length) {
          const ev = detail();
          // each exact instant and actor once; a time and its actor are one unit that wraps together.
          for (const stamp of evidenceTimeLines(stamps)) {
            const unit = ev.createSpan({ cls: "molbio-connections-detail-evidence-stamp" });
            unit.createSpan({
              text: stamp.text,
              cls: "molbio-connections-detail-evidence-time",
            });
            if (stamp.actor) {
              unit.createSpan({
                text: `by ${stamp.actor}`,
                cls: "molbio-connections-detail-evidence-actor",
              });
            }
          }
        }
      }
    }
  }

  /** A role's fill as CSS: its theme token, so a mark follows the theme; a role without one gets its fallback hue. */
  private roleFill(colors: ResolvedThemeColors, role: string): string {
    return colors.role.has(role)
      ? `var(${roleColorToken(role)}, var(--molbio-color-${role}))`
      : colors.fallbackForRole(role);
  }

  /** The key to the canvas: each role's colour, the open note's ring and the bridge ring. */
  private renderNodeLegend(parent: HTMLElement): void {
    const nodes = this.activeLensNodes();
    if (nodes.length === 0) return;
    const rank = (role: string): number => {
      const index = ROLE_PALETTE.indexOf(role);
      return index < 0 ? ROLE_PALETTE.length : index;
    };
    const roles = [...new Set(nodes.map((node) => this.shownRole(node) || "note"))]
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const colors = this.colorPalette();
    const list = parent.createEl("ul", { cls: "molbio-connections-legend", attr: { "aria-label": "Key to the graph" } });
    const item = (label: string, cls: string, fill: string): void => {
      const row = list.createEl("li", { cls: "molbio-connections-legend-item" });
      const mark = row.createSpan({ cls: `molbio-connections-legend-mark${cls}` });
      if (fill) mark.style.setProperty("--molbio-legend-fill", fill);
      row.createSpan({ text: label });
    };
    const fillOf = (role: string): string => this.roleFill(colors, role);
    for (const role of roles) item(titleCase(role), "", fillOf(role));
    // the open note is drawn in its role's colour inside the accent ring, so its mark is too.
    const open = nodes.find((node) => node.path === this.input.targetPath);
    if (this.input.targetPath) item("The open note", " is-open", open ? fillOf(this.shownRole(open) || "note") : "");
    if (nodes.some((node) => node.sources.length >= 3)) item("Linked three or more ways", " is-bridge", "");
  }

  private renderDetailPlaceholder(el: HTMLDivElement): void {
    const wrap = el.createDiv({ cls: "molbio-connections-detail-placeholder" });
    wrap.createEl("p", {
      text: "Select a note to see its connections.",
      cls: "molbio-connections-detail-placeholder-desc",
    });
    if (this.activeLens === "similarity"
      && (this.view.byLens.similarity?.nodes.length ?? 0) === 0) {
      const note = wrap.createDiv({ cls: "molbio-connections-detail-similarity-note" });
      const heading = note.createDiv({ cls: "molbio-connections-detail-similarity-heading" });
      const headingIcon = heading.createSpan({
        cls: "molbio-connections-detail-similarity-heading-icon",
      });
      setIcon(headingIcon, "git-compare");
      heading.createSpan({
        text: "No similarity graph yet",
        cls: "molbio-connections-detail-similarity-heading-text",
      });
      note.createEl("p", {
        // Distinguish the two similarity layers explicitly
        // so the user trusts the structural slice: the empty state shows
        // because the *structural* similarity signal turned up no neighbors,
        // which copy about only the k-mer/sequence builder would not explain.
        text:
          "Structural similarity (parents, stocks, linked plasmids) found no neighbors. "
          + "To explore sequence-level similarity, open the Sequence similarity builder.",
      });
      // The copy doesn't promise that the saved graph will "fold into this
      // view on next reopen": buildView() always passes `similarity: undefined`,
      // so only PersistedSimilarityViewerState (config) survives across
      // reopens, not the resulting SimilarityGraph. The CTA simply launches
      // the standalone builder.
      const ctaRow = note.createDiv({ cls: "molbio-connections-detail-similarity-cta-row" });
      const ctaBtn = ctaRow.createEl("button", {
        cls: "mod-cta molbio-connections-detail-similarity-cta",
        attr: {
          type: "button",
          "aria-description": "Open the Sequence similarity graph builder",
          "data-full-text": "Open the Sequence similarity graph builder",
        },
      });
      const ctaIcon = ctaBtn.createSpan({ cls: "molbio-connections-detail-similarity-cta-icon" });
      setIcon(ctaIcon, "git-compare");
      // The CTA label disambiguates between structural
      // (cached, already populated above when present) and sequence-
      // level (the on-demand builder this button opens).
      ctaBtn.createSpan({ text: "Compute sequence similarity" });
      ctaBtn.addEventListener("click", () => {
        // Lazy import the modal opener to avoid circular dep churn at module
        // load time. The bundled output collapses this to a normal call.
        void this.openSimilarityBuilder();
      });
    }
  }

  /** Open the standalone similarity builder. The user picks a source there
   *  (active MSA / vault library / paste) and on save the result is stashed
   *  in PersistedSimilarityViewerState; reopening the Connections Center
   *  picks it up via the regular vault-facts path. */
  private async openSimilarityBuilder(): Promise<void> {
    try {
      const mod = await import("./similarity-graph-modal");
      // Pass through the underlying MolBio plugin so the similarity modal can
      // persist its viewer state — both modals share the same plugin instance
      // at runtime even though the contract types differ.
      const sharedPlugin = (this.plugin ?? null) as unknown as
        import("./similarity-graph-modal").SimilarityGraphModalPlugin
        | null;
      mod.openSimilarityGraphModal(this.app, undefined, sharedPlugin);
    } catch (err) {
      notify.error("Open similarity builder", err);
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Semantic lens (Smart Connections)
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Mount the (initially-hidden) semantic overlay onto the canvas wrap. The
   * overlay covers the canvas exactly when the user toggles to the semantic
   * lens; the rest of the time it sits dormant with `display: none` so the
   * canvas hit-testing isn't affected.
   */
  private renderSemanticOverlay(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-connections-semantic-panel",
      attr: {
        role: "region",
        "aria-label": "Semantic similarity (Smart Connections)",
      },
    });
    panel.hide();
    this.semanticListEl = panel;
  }

  /**
   * Show / hide the semantic overlay and re-render its contents based on the
   * current semanticState + semanticResults. Cheap; safe to call from any
   * scalar-change path.
   */
  private refreshSemanticOverlay(): void {
    const panel = this.semanticListEl;
    if (!panel) return;
    // Smooth the canvas blank-out when the user
    // toggles between graph lenses (canvas-driven) and the semantic lens
    // (overlay-driven): cross-fade via the
    // .molbio-connections-canvas-fading class (200ms opacity transition,
    // disabled under prefers-reduced-motion via scoped CSS below). We keep
    // visibility toggling so the canvas layer stops accepting clicks once
    // hidden — fade just buffers the transition visually.
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (this.activeLens !== "semantic") {
      panel.hide();
      // Restore the canvas if it was hidden during a prior semantic view.
      if (this.canvasEl) {
        const canvas = this.canvasEl;
        canvas.toggleVisibility(true);
        if (reduced) {
          canvas.classList.remove("molbio-connections-canvas-fading");
        } else {
          // Two-stage: clear visibility first, then drop the fading class
          // on the next frame so the opacity transitions from 0 → 1.
          canvas.classList.add("molbio-connections-canvas-fading");
          window.requestAnimationFrame(() => {
            canvas.classList.remove("molbio-connections-canvas-fading");
          });
        }
      }
      return;
    }
    // Hide the canvas + force-graph paint while the semantic list is up.
    // The canvas keeps its layout footprint so the modal doesn't reflow,
    // but its pixels are blank (visibility: hidden, not display:none).
    if (this.canvasEl) {
      const canvas = this.canvasEl;
      if (reduced) {
        canvas.toggleVisibility(false);
      } else {
        // Fade out, then hide once the transition completes so subsequent
        // clicks on the overlay don't fall through to the canvas.
        canvas.classList.add("molbio-connections-canvas-fading");
        window.setTimeout(() => {
          // Re-check the active lens — user might have toggled back during
          // the 200ms window; in that case we don't want to hide the canvas.
          if (this.activeLens === "semantic") {
            canvas.toggleVisibility(false);
          }
        }, 200);
      }
    }
    panel.show();
    panel.empty();

    const head = panel.createDiv({ cls: "molbio-connections-semantic-head" });
    const headIcon = head.createSpan({ cls: "molbio-connections-semantic-head-icon" });
    setIcon(headIcon, "sparkles");
    head.createSpan({
      text: "Semantic similarity",
      cls: "molbio-connections-semantic-head-title",
    });
    head.createSpan({
      text: describeSemanticState(this.semanticState),
      cls: "molbio-connections-semantic-head-status",
    });

    if (!this.smartConnections.isInstalled()) {
      this.renderSemanticEmpty(
        panel,
        "key-round",
        "Smart Connections plugin not detected",
        "Install the Smart Connections community plugin to enable semantic similarity. The lens disappears when the plugin is uninstalled — your other 5 lenses keep working as before.",
      );
      return;
    }
    if (this.semanticState === "loading") {
      // Use the canonical showLoadingOverlay helper
      // for consistency across the plugin.
      // The overlay is the only thing painted into the panel for this state,
      // so its 150ms debounce avoids one-frame spinner flashes on cached
      // results. (No `.hide()` is needed; the panel is fully re-rendered
      // when the state transitions, naturally removing the overlay.)
      showLoadingOverlay(panel, {
        text: "Searching for semantically similar notes…",
      });
      return;
    }
    if (this.semanticState === "indexing") {
      this.renderSemanticEmpty(
        panel,
        "loader",
        "Smart Connections is indexing",
        "The plugin is still building embeddings for your vault. Open the Smart Connections pane to monitor progress; this lens will populate once indexing completes.",
      );
      return;
    }
    const results = this.semanticResults ?? [];
    if (!results.length) {
      this.renderSemanticEmpty(
        panel,
        "compass",
        "No semantically similar notes yet",
        "Smart Connections didn't return any matches for this note. The plugin may still be indexing — check back in a moment, or open the Smart Connections pane to verify the embedding for this note exists.",
      );
      return;
    }

    // Score-descending list rendering. Each row is a focusable button so
    // keyboard users can tab through the results without the list-panel.
    const list = panel.createEl("ul", {
      cls: "molbio-connections-semantic-list",
      attr: { role: "list" },
    });
    for (const result of results) {
      const li = list.createEl("li", { cls: "molbio-connections-semantic-item" });
      const btn = li.createEl("button", {
        cls: "molbio-connections-semantic-btn",
        attr: {
          type: "button",
          "data-full-text": result.path,
          "aria-label": `${this.displayNoteTitle(result.path)}, similarity ${formatScore(result.score)}.`,
        },
      });
      const dot = btn.createSpan({ cls: "molbio-connections-semantic-dot" });
      // Dot uses the semantic lens color so the row reads as "this is a
      // semantic suggestion" at a glance.
      dot.style.setProperty("--molbio-dot-fill", "var(--molbio-color-lens-semantic)");
      const text = btn.createSpan({ cls: "molbio-connections-semantic-text" });
      text.createSpan({
        text: this.displayNoteTitle(result.path),
        cls: "molbio-connections-semantic-label",
      });
      text.createSpan({
        text: prettifyPath(result.path),
        cls: "molbio-connections-semantic-path",
      });
      btn.createSpan({
        text: formatScore(result.score),
        cls: "molbio-connections-semantic-score",
      });
      btn.addEventListener("click", () => {
        void this.openNote(result.path);
      });
    }

    panel.createEl("p", {
      text: "Powered by the Smart Connections plugin's vector index.",
      cls: "molbio-connections-semantic-footnote",
    });
  }

  private renderSemanticEmpty(
    panel: HTMLElement,
    icon: string,
    title: string,
    body: string,
  ): void {
    const wrap = panel.createDiv({ cls: "molbio-connections-semantic-empty" });
    const iconEl = wrap.createSpan({ cls: "molbio-connections-semantic-empty-icon" });
    setIcon(iconEl, icon);
    wrap.createEl("p", {
      text: title,
      cls: "molbio-connections-semantic-empty-title",
    });
    wrap.createEl("p", {
      text: body,
      cls: "molbio-connections-semantic-empty-desc",
    });
  }

  /**
   * Lazy-fetch semantic results for the current target. Idempotent —
   * subsequent calls within the same target/session are no-ops while the
   * cache is populated. Re-fetches on retarget (cache cleared in retarget()).
   */
  private async loadSemanticIfNeeded(): Promise<void> {
    if (!this.input.targetPath) return;
    if (this.semanticResults !== null) {
      // Cached results; nothing to do beyond rendering.
      this.refreshSemanticOverlay();
      return;
    }
    if (this.semanticState === "loading") return;
    if (!this.smartConnections.isInstalled()) {
      this.semanticState = "uninstalled";
      this.refreshSemanticOverlay();
      return;
    }
    if (!this.smartConnections.isReady()) {
      this.semanticState = "indexing";
      this.refreshSemanticOverlay();
      return;
    }

    this.semanticState = "loading";
    this.refreshSemanticOverlay();

    const file = this.app.vault.getAbstractFileByPath(this.input.targetPath);
    if (!(file instanceof TFile)) {
      // Target path resolved to a non-file or missing — gracefully fall back
      // to empty rather than blowing up. Could happen mid-rename.
      this.semanticResults = [];
      this.semanticState = "empty";
      this.refreshSemanticOverlay();
      this.refreshSubtitle();
      this.refreshChips();
      this.refreshCanvasAriaLabel();
      return;
    }

    // capture the request token at call time. After the
    // await we compare against the current generation; if a retarget
    // (or close) has happened in the meantime, we drop the result
    // rather than writing it onto the new target's state.
    const myToken = this.semanticRequestToken;
    const myTargetPath = this.input.targetPath;
    try {
      const results = await this.smartConnections.getSimilarNotes(file, {
        limit: 20,
      });
      if (this.modalDisposed) return;
      if (myToken !== this.semanticRequestToken) return;
      if (myTargetPath !== this.input.targetPath) return;
      this.semanticResults = results;
      this.semanticState = results.length > 0 ? "ready" : "empty";
    } catch (err) {
      // Defensive guard in case the bridge throws unexpectedly.
      console.warn("[molbio] semantic lens fetch failed:", err);
      if (this.modalDisposed) return;
      if (myToken !== this.semanticRequestToken) return;
      if (myTargetPath !== this.input.targetPath) return;
      this.semanticResults = [];
      this.semanticState = "empty";
    }

    this.refreshSemanticOverlay();
    this.refreshSubtitle();
    this.refreshChips();
    this.refreshCanvasAriaLabel();
    this.announceLensChanged();
  }

  /**
   * Edge tint for the semantic lens — read from CSS so theme overrides flow
   * through, with a hardcoded fallback for ancient Style Settings configs.
   */
  private renderWarnings(): void {
    if (!this.warningsEl) {
      this.warningsEl = this.rootEl.createDiv({ cls: "molbio-connections-warnings" });
    }
    const el = this.warningsEl;
    el.empty();
    const warnings = this.view.warnings;
    if (!warnings.length) {
      el.hide();
      return;
    }
    el.show();
    const details = el.createEl("details", { cls: "molbio-connections-warning-details" });
    details.createEl("summary", {
      text: `Warnings (${warnings.length})`,
      cls: "molbio-connections-warning-summary",
    });
    const visible = warnings.slice(0, 3);
    for (const warning of visible) {
      details.createDiv({ text: warning, cls: "molbio-connections-warning" });
    }
    if (warnings.length > visible.length) {
      details.createDiv({
        text: `+${warnings.length - visible.length} more`,
        cls: "molbio-connections-warning-more",
      });
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // SR announcements
  // ────────────────────────────────────────────────────────────────────────

  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    if (message === this.lastSrAnnouncement) return;
    this.lastSrAnnouncement = message;
    this.srRegionEl.textContent = message;
  }

  private refreshCanvasAriaLabel(): void {
    if (!this.canvasEl) return;
    const lensLabel = LENS_LABELS[this.activeLens];
    let summary: string;
    if (this.activeLens === "semantic") {
      const count = this.semanticResults?.length ?? 0;
      summary = `Connections Center (Semantic): ${count} similar note${count === 1 ? "" : "s"} for ${this.displayNoteTitle(this.input.targetPath)}.`;
    } else {
      const visible = this.activeLens === "all"
        ? this.view.summary.nodeCount
        : (this.view.byLens[this.activeLens]?.nodes.length ?? 0);
      const edges = edgesText(this.paintedLines().length, this.activeLensEdges().length);
      summary = `Connections Center (${lensLabel}): ${countOf(visible, "node")}, ${edges} around ${this.displayNoteTitle(this.input.targetPath)}.`;
    }
    this.canvasEl.setAttribute("aria-description", summary);
    this.canvasEl.setAttribute("data-full-text", summary);
  }

  private announceGraphLoaded(): void {
    const summary = this.view.summary;
    const edges = edgesText(drawnLines(this.view.edges, (e) => [e.fromId, e.toId]).length, summary.edgeCount);
    this.announce(
      `Connections Center: ${countOf(summary.nodeCount, "node")}, ${edges} across ${countOf(summary.populatedLenses.length, "kind")} of link around ${this.displayNoteTitle(this.input.targetPath)}. Use Tab to traverse.`,
    );
  }

  private announceLensChanged(): void {
    if (this.activeLens === "semantic") {
      const count = this.semanticResults?.length ?? 0;
      this.announce(
        `Semantic lens active. ${count} similar note${count === 1 ? "" : "s"}. ${describeSemanticState(this.semanticState)}.`,
      );
      return;
    }
    const visible = this.activeLens === "all"
      ? this.view.summary.nodeCount
      : (this.view.byLens[this.activeLens]?.nodes.length ?? 0);
    this.announce(
      `${LENS_LABELS[this.activeLens]} lens active. Showing ${visible} ${visible === 1 ? "node" : "nodes"}.`,
    );
  }

  private announceNodeSelected(node: LiveNode): void {
    const title = node.data.title || node.id;
    this.announce(`Selected node: ${title}.`);
  }

  // ────────────────────────────────────────────────────────────────────────
  // Animation
  // ────────────────────────────────────────────────────────────────────────

  private async startWarmupAndAnimation(): Promise<void> {
    this.stableStreak = 0;
    const reduced = prefersReducedMotion();
    if (!this.restoredFromSnapshot) {
      const layout = this.layout;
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
    }
    this.fitCameraToBounds();
    this.autoFitUntilSettled = !this.restoredFromSnapshot;
    this.positionGeneration += 1;
    this.lastPositionMap = null;
    this.spatialIndexState = null;
    this.lastFrameTime = performance.now();
    if (reduced) {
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
    this.interactionKernel.requestAnimationFrame((ts) => { void this.frame(ts); });
  }

  private requestStaticPaint(): void {
    if (this.releaseDetachedCanvas()) return;
    if (!this.canvasEl) return;
    this.interactionKernel.requestStaticFrame(() => {
      if (this.releaseDetachedCanvas()) return;
      if (!this.canvasEl) return;
      const positions = this.layout.snapshot();
      this.updatePositionCache(positions);
      this.paint(positions);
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

  private updatePositionCache(positions: readonly PositionSnapshot[]): void {
    const cachedMap = new Map<string, PositionSnapshot>();
    for (const p of positions) cachedMap.set(p.id, p);
    this.lastPositionMap = cachedMap;
  }

  private async frame(timestamp: number): Promise<void> {
    if (this.releaseDetachedCanvas()) return;
    if (!this.canvasEl) return;
    const dt = Math.max(1 / 240, Math.min(0.1, (timestamp - this.lastFrameTime) / 1000));
    this.lastFrameTime = timestamp;

    const layout = this.layout;
    let positions: readonly PositionSnapshot[];
    if (layout.nodeCount > 300) {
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
      positions = layout.tick(dt);
    }
    this.positionGeneration += 1;
    // Keep the render map and kernel spatial index aligned with this tick.
    this.updatePositionCache(positions);
    if (this.autoFitUntilSettled) this.fitCameraToBounds();
    this.paint(positions);

    const now = performance.now();
    if (this.firstPaintAt === 0) this.firstPaintAt = now;

    const ratio = layout.convergedRatio();
    if (ratio >= STABILITY_THRESHOLD) {
      this.stableStreak += 1;
    } else {
      this.stableStreak = 0;
    }

    const interactiveBusy = this.draggingNodeId !== null || this.isPanning;
    const highlightActive =
      this.listHighlightNodeId !== null && this.listHighlightUntil > now;
    const shouldKeepAnimating =
      interactiveBusy
      || highlightActive
      || graphAnimationShouldContinue(
        now,
        this.animationDeadline || (now + INITIAL_ANIMATION_BUDGET_MS),
        this.stableStreak,
        this.firstPaintAt,
        interactiveBusy,
      );

    if (shouldKeepAnimating) {
      // The loop paints next frame, so a static paint queued by this frame's
      // focus fade would only draw the same frame twice.
      this.interactionKernel.cancelStaticFrame();
      this.interactionKernel.requestAnimationFrame((ts) => { void this.frame(ts); });
    } else {
      this.autoFitUntilSettled = false;
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Painting
  // ────────────────────────────────────────────────────────────────────────

  private paint(positions: readonly PositionSnapshot[], bitmap?: HTMLCanvasElement,
    bitmapWidth?: number, bitmapHeight?: number): void {
    if (!bitmap) this.interactionKernel.markSharpPaint();
    const canvas = bitmap ?? this.canvasEl;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (!bitmap) this.ensureCanvasSize();
    const dpr = this.canvasDpr();
    const w = bitmapWidth ?? canvas.clientWidth;
    const h = bitmapHeight ?? canvas.clientHeight;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const colors = this.colorPalette();

    this.interactionKernel.applyWorldTransform(ctx, w, h);

    // Reuse the cached map populated by frame() when present
    // (the common case — paint() is called from frame() right after we built
    // it). Build a fresh one only when paint() is invoked directly (e.g.
    // requestPaint() called outside the rAF loop with no prior tick).
    let positionMap = this.lastPositionMap;
    if (!positionMap) {
      positionMap = new Map<string, PositionSnapshot>();
      for (const p of positions) positionMap.set(p.id, p);
      this.lastPositionMap = positionMap;
    }

    if (
      this.spatialIndexState?.layout !== this.layout
      || this.spatialIndexState.generation !== this.positionGeneration
      || this.spatialIndexState.lens !== this.activeLens
    ) {
      const activeIds = new Set(this.activeLensNodes().map((node) => node.id));
      const spatialItems: GraphSpatialItem<LiveNode>[] = [];
      for (const node of this.layout.getNodes()) {
        if (!activeIds.has(node.id)) continue;
        const position = positionMap.get(node.id);
        if (position) spatialItems.push({ id: node.id, x: position.x, y: position.y, value: node });
      }
      this.interactionKernel.updateSpatialIndex(spatialItems);
      this.spatialIndexState = {
        layout: this.layout,
        generation: this.positionGeneration,
        lens: this.activeLens,
      };
    }

    // Neighbourhood focus: the hovered node, else the selected node, when it
    // is in the current layout (a lens switch can drop the selected node).
    const focus = this.neighborhoodFocus;
    const wantedFocus = connectionsFocusId(this.hoverNodeId, this.draggingNodeId, this.selectedNodeId, this.openingSelection);
    const focusId = wantedFocus !== null && positionMap.has(wantedFocus) ? wantedFocus : null;
    const focusFading = focus.update(
      focusId,
      focusId !== null ? this.layout.neighbors(focusId) : null,
      performance.now(),
      prefersReducedMotion,
    );

    // Edges first: one stroke per pair of notes, however many links join them.
    // Resting edges draw at 70%, as in the notebook graph; full strength
    // under high contrast.
    ctx.lineWidth = 1.4 / Math.max(this.cameraScale, 0.5);
    const restEdgeAlpha = document.body.classList.contains("molbio-high-contrast") ? 1 : CONNECTIONS_EDGE_ALPHA;
    const edgeGroups = new Map<string, { strokeStyle: string; alpha: number; coords: number[] }>();
    for (const edge of this.paintedLines()) {
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b) continue;
      const lens = (edge.kind ?? "notebook") as ConnectionsLens;
      const alpha = alphaBucket(focus.edgeAlpha(edge.source, edge.target) * restEdgeAlpha);
      if (alpha <= 0) continue;
      const key = `${lens}\0${alpha}`;
      let group = edgeGroups.get(key);
      if (!group) {
        group = {
          strokeStyle: colors.edge.get(lens) ?? colors.edgeFallback,
          alpha,
          coords: [],
        };
        edgeGroups.set(key, group);
      }
      group.coords.push(a.x, a.y, b.x, b.y);
    }
    const sortedEdgeGroups = Array.from(edgeGroups.values()).sort((a, b) => a.alpha - b.alpha);
    for (const group of sortedEdgeGroups) {
      if (group.alpha <= 0) continue;
      ctx.globalAlpha = group.alpha;
      ctx.strokeStyle = group.strokeStyle;
      ctx.beginPath();
      const coords = group.coords;
      for (let i = 0; i < coords.length; i += 4) {
        ctx.moveTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[i + 2], coords[i + 3]);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Nodes first, labels second. The separate label pass can cull dense
    // graphs without changing node hit targets or force-layout behavior.
    const targetId = this.targetNodeId();
    for (const node of this.layout.getNodes()) {
      const pos = positionMap.get(node.id);
      if (!pos) continue;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      const isSelected = this.selectedNodeId === node.id;
      const isTarget = node.id === targetId;
      this.drawNode(
        ctx, node, pos, isHover, isDragging, isSelected, isTarget, colors, focus.nodeAlpha(node.id),
      );
    }
    this.paintNodeLabelsLayered(ctx, positionMap, targetId, colors, w, h, dpr);

    // list-focus highlight ring drawn after nodes so it sits on top.
    if (this.listHighlightNodeId) {
      const now = performance.now();
      const remaining = this.listHighlightUntil - now;
      if (remaining > 0) {
        const pos = positionMap.get(this.listHighlightNodeId);
        if (pos) {
          const alpha = Math.min(1, remaining / LIST_HIGHLIGHT_MS);
          const isTarget = this.listHighlightNodeId === targetId;
          const ringRadius = this.worldNodeRadius((isTarget ? NODE_RADIUS_HOVER_TARGET : NODE_RADIUS_HOVER) + 6);
          ctx.save();
          ctx.globalAlpha = 0.35 + 0.55 * alpha;
          ctx.lineWidth = 3 / Math.max(this.cameraScale, 0.5);
          ctx.strokeStyle = colors.accent;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, ringRadius, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    ctx.restore();

    const elapsedSinceFirst = performance.now() - this.firstPaintAt;
    const fade = this.firstPaintAt === 0 ? 0 : Math.min(1, elapsedSinceFirst / FADE_IN_MS);
    if (!bitmap) canvas.style.opacity = String(0.001 + 0.999 * fade);

    // The dim fade has no physics to drive it; queue frames until it lands.
    if (focusFading) this.requestStaticPaint();
  }

  private drawNode(
    ctx: CanvasRenderingContext2D,
    node: LiveNode,
    pos: PositionSnapshot,
    isHover: boolean,
    isDragging: boolean,
    isSelected: boolean,
    isTarget: boolean,
    colors: ResolvedThemeColors,
    focusAlpha = 1,
  ): void {
    const role = String(node.data.role);
    const fill = colors.role.get(role) ?? colors.fallbackForRole(role);
    const stroke = isSelected || isTarget ? colors.accent : colors.stroke;
    const baseRadius = isTarget ? NODE_RADIUS_TARGET : NODE_RADIUS;
    const hoverRadius = isTarget ? NODE_RADIUS_HOVER_TARGET : NODE_RADIUS_HOVER;
    // A whole number of screen pixels, so the disk edge is crisp.
    const radius = Math.max(1, Math.round(
      this.worldNodeRadius(isHover || isDragging || isSelected ? hoverRadius : baseRadius) * this.cameraScale,
    )) / this.cameraScale;

    ctx.save();
    const dpr = this.canvasDpr();
    const w = ctx.canvas.width / dpr;
    const h = ctx.canvas.height / dpr;
    const x = (Math.round((w / 2 - this.cameraX + pos.x * this.cameraScale) * dpr) / dpr
      - (w / 2 - this.cameraX)) / this.cameraScale;
    const y = (Math.round((h / 2 - this.cameraY + pos.y * this.cameraScale) * dpr) / dpr
      - (h / 2 - this.cameraY)) / this.cameraScale;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    // An opaque ground first, so no edge shows through a faded disk.
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.canvasBg;
    ctx.fill();
    ctx.globalAlpha = focusAlpha;
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth =
      (isDragging ? 3 : isSelected || isTarget ? 2.6 : 2)
      / Math.max(this.cameraScale, 0.5);
    ctx.strokeStyle = stroke;
    ctx.stroke();

    // Pin glyph for fixed nodes.
    if (pos.fixed) {
      ctx.fillStyle = colors.text;
      ctx.beginPath();
      ctx.arc(x + radius * 0.65, y - radius * 0.65, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // Multi-source halo: a faint accent ring for nodes that participate in
    // 3+ lenses, signalling "this note bridges several layers".
    const sources = (node.data.tags ?? []).length;
    if (sources >= 3) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 4, 0, Math.PI * 2);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = 1 / Math.max(this.cameraScale, 0.5);
      ctx.globalAlpha = 0.4 * focusAlpha;
      ctx.stroke();
      ctx.globalAlpha = focusAlpha;
    }
    ctx.restore();
  }

  private canvasDpr(): number {
    return this.canvasEl?.ownerDocument?.defaultView?.devicePixelRatio || window.devicePixelRatio || 1;
  }

  private fontCanvas(fallback: HTMLCanvasElement): HTMLCanvasElement {
    return this.canvasEl ?? fallback;
  }

  private drawHoverLabelOverlay(
    ctx: CanvasRenderingContext2D,
    dpr: number,
    canvasWidth: number,
    canvasHeight: number,
    colors: ResolvedThemeColors,
  ): void {
    const hoverId = this.hoverNodeId;
    const cache = this.labelPlacementCache;
    if (!hoverId || !cache) return;
    const cachedHover = cache.byId.get(hoverId);
    if (cachedHover) {
      this.drawLabelPill(
        ctx, dpr, cachedHover.placement.cx, cachedHover.placement.top,
        cachedHover.width, cachedHover.fontSize, cachedHover.lines,
        cachedHover.isTarget, true, 1, colors,
      );
      return;
    }
    const info = cache.allNodesById.get(hoverId);
    if (!info) return;
    const spot = this.findHoverLabelSpot(info, canvasWidth, canvasHeight, cache.disks, cache.segments);
    if (spot) {
      this.drawLabelPill(
        ctx, dpr, spot.cx, spot.top,
        info.width, info.fontSize, info.lines,
        info.isTarget, true, 1, colors,
      );
    }
  }

  private paintNodeLabelsLayered(
    ctx: CanvasRenderingContext2D,
    positionMap: ReadonlyMap<string, PositionSnapshot>,
    targetId: string,
    colors: ResolvedThemeColors,
    canvasWidth: number,
    canvasHeight: number,
    dpr: number,
  ): void {
    const now = performance.now();
    const restingFocusId = connectionsFocusId(null, this.draggingNodeId, this.selectedNodeId, this.openingSelection);
    const listHighlightActive = this.listHighlightNodeId !== null && this.listHighlightUntil > now;
    const restingListId = listHighlightActive ? this.listHighlightNodeId! : "";
    const labelKey = [
      this.positionGeneration, this.cameraX, this.cameraY, this.cameraScale,
      canvasWidth, canvasHeight, dpr, this.activeLens,
      restingFocusId ?? "", this.draggingNodeId ?? "", this.selectedNodeId ?? "",
      this.openingSelection ? "1" : "0", restingListId, targetId,
    ].join(";");
    const focus = this.neighborhoodFocus;
    const cacheValid =
      this.labelPlacementCache !== null
      && this.labelPlacementCache.key === labelKey
      && this.labelPlacementCache.layout === this.layout;

    if (!focus.active) {
      let labelLayer = this.labelLayer;
      if (!labelLayer) this.labelLayer = labelLayer = document.createElement("canvas");
      const layerWidth = Math.max(1, Math.round(canvasWidth * dpr));
      const layerHeight = Math.max(1, Math.round(canvasHeight * dpr));
      const resizeLayer = labelLayer.width !== layerWidth || labelLayer.height !== layerHeight;
      if (resizeLayer) {
        labelLayer.width = layerWidth;
        labelLayer.height = layerHeight;
      }
      const labelCtx = labelLayer.getContext("2d");
      if (!labelCtx) {
        this.drawNodeLabels(ctx, positionMap, targetId, colors, canvasWidth, canvasHeight, dpr);
        return;
      }
      const needsLayerRebuild =
        resizeLayer
        || this.labelLayerKey !== labelKey
        || this.labelLayerLayout !== this.layout
        || this.labelLayerColors !== colors
        || !cacheValid;
      if (needsLayerRebuild) {
        labelCtx.setTransform(1, 0, 0, 1, 0, 0);
        labelCtx.clearRect(0, 0, layerWidth, layerHeight);
        if (!cacheValid) {
          this.drawRestingNodeLabels(labelCtx, positionMap, targetId, colors, canvasWidth, canvasHeight, dpr, labelKey, now, restingFocusId, true);
        } else if (this.labelPlacementCache) {
          for (const entry of this.labelPlacementCache.byId.values()) {
            this.drawLabelPill(
              labelCtx, dpr, entry.placement.cx, entry.placement.top,
              entry.width, entry.fontSize, entry.lines, entry.isTarget, entry.prioritized, 1, colors,
            );
          }
        }
        this.labelLayerKey = labelKey;
        this.labelLayerLayout = this.layout;
        this.labelLayerColors = colors;
      }
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.drawImage(labelLayer, 0, 0, canvasWidth, canvasHeight);
      ctx.restore();
      this.drawHoverLabelOverlay(ctx, dpr, canvasWidth, canvasHeight, colors);
      return;
    }

    // Active neighborhood focus (hover, selection, or fade): paint cached
    // placements directly so every plate stays opaque and each label tracks
    // its live focus alpha smoothly.
    if (!cacheValid) {
      this.drawRestingNodeLabels(ctx, positionMap, targetId, colors, canvasWidth, canvasHeight, dpr, labelKey, now, restingFocusId, false);
    }
    const cache = this.labelPlacementCache;
    if (!cache) return;
    for (const [id, entry] of cache.byId) {
      if (id === this.hoverNodeId || focus.includes(id)) continue;
      this.drawLabelPill(
        ctx, dpr, entry.placement.cx, entry.placement.top,
        entry.width, entry.fontSize, entry.lines, entry.isTarget, entry.prioritized,
        focus.nodeAlpha(id), colors,
      );
    }
    for (const [id, entry] of cache.byId) {
      if (id === this.hoverNodeId || !focus.includes(id)) continue;
      this.drawLabelPill(
        ctx, dpr, entry.placement.cx, entry.placement.top,
        entry.width, entry.fontSize, entry.lines, entry.isTarget, entry.prioritized,
        focus.nodeAlpha(id), colors,
      );
    }
    this.drawHoverLabelOverlay(ctx, dpr, canvasWidth, canvasHeight, colors);
  }

  private drawLabelPill(
    ctx: CanvasRenderingContext2D,
    dpr: number,
    cx: number,
    top: number,
    width: number,
    fontSize: number,
    lines: readonly string[],
    isTarget: boolean,
    prioritized: boolean,
    alpha: number,
    colors: ResolvedThemeColors,
  ): void {
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, Math.round(cx * dpr), Math.round(top * dpr));
    // An opaque plate, so no line passes through a letter.
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.canvasBg;
    ctx.fillRect(-width / 2 - 5, -3, width + 10, fontSize * 1.25 * lines.length + 6);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = isTarget || prioritized ? colors.accent : colors.text;
    ctx.font = canvasFont(this.fontCanvas(ctx.canvas), fontSize, isTarget ? "600" : "");
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    lines.forEach((line, index) => ctx.fillText(line, 0, index * fontSize * 1.25));
    ctx.restore();
  }

  private findHoverLabelSpot(
    info: {
      node: LiveNode;
      sx: number;
      sy: number;
      width: number;
      fontSize: number;
      lines: readonly string[];
      clear: number;
    },
    canvasWidth: number,
    canvasHeight: number,
    disks: ReadonlyArray<{ id: string; x: number; y: number; radius: number }>,
    segments: ReadonlyArray<readonly [number, number, number, number]>,
  ): { cx: number; top: number } | null {
    const height = Math.max(10, info.fontSize * 1.25) * info.lines.length;
    const sides: Array<[number, number]> = [
      [info.sx, info.sy + info.clear],
      [info.sx, info.sy - info.clear - height],
      [info.sx + info.clear + info.width / 2, info.sy - height / 2],
      [info.sx - info.clear - info.width / 2, info.sy - height / 2],
    ];
    let best: { cx: number; top: number } | null = null;
    let bestCrossings = Number.POSITIVE_INFINITY;
    let fallback: { cx: number; top: number } | null = null;
    for (const [cx, top] of sides) {
      const box = {
        left: cx - info.width / 2 - LABEL_RECT_PAD_X,
        right: cx + info.width / 2 + LABEL_RECT_PAD_X,
        top: top - LABEL_RECT_PAD_Y,
        bottom: top + height + LABEL_RECT_PAD_Y,
      };
      if (box.left < 0 || box.top < 0 || box.right > canvasWidth || box.bottom > canvasHeight) continue;
      if (!fallback) fallback = { cx, top };
      if (disks.some((disk) => disk.id !== info.node.id && rectOverlapsDisk(box, disk))) continue;
      const crossings = segments.filter(([ax, ay, bx, by]) => graphSegmentVisible(ax, ay, bx, by, box)).length;
      if (crossings < bestCrossings) {
        best = { cx, top };
        bestCrossings = crossings;
        if (crossings === 0) break;
      }
    }
    return best ?? fallback;
  }

  private drawRestingNodeLabels(
    ctx: CanvasRenderingContext2D,
    positionMap: ReadonlyMap<string, PositionSnapshot>,
    targetId: string,
    colors: ResolvedThemeColors,
    canvasWidth: number,
    canvasHeight: number,
    dpr: number,
    cacheKey: string,
    now: number,
    restingFocusId: string | null,
    paintToCtx = true,
  ): void {
    const nodes = this.layout.getNodes().filter((node) => positionMap.has(node.id));
    if (nodes.length === 0) {
      this.labelPlacementCache = null;
      return;
    }
    const dense = this.layout.getNodes().length >= 30;
    const degreeById = this.layoutNodeDegrees();
    const toScreen = (x: number, y: number): [number, number] => [
      canvasWidth / 2 - this.cameraX + x * this.cameraScale,
      canvasHeight / 2 - this.cameraY + y * this.cameraScale,
    ];
    const restScore = (node: LiveNode, isTarget: boolean): number => {
      const sourceCount = (node.data.tags ?? []).length;
      return (isTarget ? 300 : 0)
        + (sourceCount >= 3 ? 80 + sourceCount * 10 : 0)
        + (degreeById.get(node.id) ?? 0) * 18;
    };
    const screenOf = new Map<string, [number, number]>();
    for (const node of nodes) {
      const pos = positionMap.get(node.id);
      if (pos) screenOf.set(node.id, toScreen(pos.x, pos.y));
    }

    const densityNodes: LabelDensityNode[] = nodes.map((node) => {
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      const isTarget = node.id === targetId;
      return { id: node.id, x, y, priority: (isTarget ? PINNED_LABEL_SCORE : 0) + restScore(node, isTarget) };
    });
    const restCulled = dense
      ? cullLabelsByDensity(densityNodes, {
          cellW: 100,
          cellH: 100,
          thresholdPerCell: 5,
          pinned: new Set<string>(targetId ? [targetId] : []),
        }).culled
      : new Set<string>();

    const fontTarget = this.fontCanvas(ctx.canvas);
    const fontOf = (isTarget: boolean): string => canvasFont(fontTarget, isTarget ? 12 : 11, isTarget ? "600" : "");
    const titles = new Map<string, string>(nodes.map((node): [string, string] => [node.id, String(node.data.title ?? node.id)]));
    const widthById = new Map<string, number>();
    const linesById = wrapGraphLabels(titles, (id, title, keepEnd) => {
      const wrapped = this.wrappedLabel(ctx, fontOf(id === targetId), title, keepEnd);
      widthById.set(id, wrapped.width);
      return wrapped.lines;
    });

    const restingNeighbors = restingFocusId !== null ? this.layout.neighbors(restingFocusId) : null;
    const inputs: ConnectionsLabelInput[] = [];
    const drawInfo = new Map<string, { lines: string[]; fontSize: number; isTarget: boolean; prioritized: boolean }>();
    const allNodesById = new Map<string, {
      node: LiveNode;
      sx: number;
      sy: number;
      lines: string[];
      width: number;
      fontSize: number;
      isTarget: boolean;
      clear: number;
    }>();
    for (const node of nodes) {
      const lines = linesById.get(node.id) ?? [];
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      if (lines.length === 0) continue;
      const isTarget = node.id === targetId;
      const isDragging = this.draggingNodeId === node.id;
      const isListHighlight = this.listHighlightNodeId === node.id && this.listHighlightUntil > now;
      const forceable = isDragging || this.selectedNodeId === node.id || isListHighlight;
      const inFocus = restingFocusId !== null && (node.id === restingFocusId || Boolean(restingNeighbors?.has(node.id)));
      const sourceCount = (node.data.tags ?? []).length;
      const fontSize = isTarget ? 12 : 11;
      const width = widthById.get(node.id) ?? 0;
      const clear = this.worldNodeRadius(isTarget ? NODE_RADIUS_HOVER_TARGET : NODE_RADIUS_HOVER) * this.cameraScale + 6;
      allNodesById.set(node.id, { node, sx: x, sy: y, lines, width, fontSize, isTarget, clear });
      const score = restScore(node, isTarget) - (String(node.data.title ?? "").length > 24 ? 8 : 0);
      inputs.push({
        id: node.id,
        x,
        y,
        width,
        height: Math.max(10, fontSize * 1.25) * lines.length,
        clear,
        atRest: (!dense || isTarget || sourceCount >= 3 || (degreeById.get(node.id) ?? 0) >= 3) && !restCulled.has(node.id),
        capped: !isTarget,
        restScore: score,
        forceable,
        inFocus,
        focusScore: (forceable ? PINNED_LABEL_SCORE : 0)
          + (isDragging ? PINNED_LABEL_SCORE : 0)
          + (inFocus ? FOCUS_LABEL_BOOST : 0)
          + score,
      });
      drawInfo.set(node.id, { lines, fontSize, isTarget, prioritized: forceable });
    }
    const disks = nodes.map((node) => {
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      const base = node.id === targetId ? NODE_RADIUS_TARGET : NODE_RADIUS;
      return { id: node.id, x, y, radius: this.worldNodeRadius(base + 3) * this.cameraScale };
    });
    const segments: Array<readonly [number, number, number, number]> = [];
    for (const edge of this.paintedLines()) {
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (a && b) segments.push([...toScreen(a.x, a.y), ...toScreen(b.x, b.y)] as const);
    }
    const cap = dense
      ? Math.min(42, Math.max(12, Math.round(8 + Math.sqrt(this.layout.getNodes().length) * this.cameraScale * 2)))
      : Number.POSITIVE_INFINITY;
    const placements = placeConnectionsLabels(inputs, {
      width: canvasWidth,
      height: canvasHeight,
      cap,
      padX: LABEL_RECT_PAD_X,
      padY: LABEL_RECT_PAD_Y,
      disks,
      segments,
    });
    const byId = new Map<string, {
      placement: ConnectionsLabelPlacement;
      lines: string[];
      width: number;
      fontSize: number;
      isTarget: boolean;
      prioritized: boolean;
    }>();
    for (const placement of placements) {
      const info = drawInfo.get(placement.id);
      if (!info) continue;
      const width = widthById.get(placement.id) ?? 0;
      byId.set(placement.id, {
        placement,
        lines: info.lines,
        width,
        fontSize: info.fontSize,
        isTarget: info.isTarget,
        prioritized: info.prioritized,
      });
      if (paintToCtx) {
        this.drawLabelPill(
          ctx, dpr, placement.cx, placement.top,
          width, info.fontSize, info.lines, info.isTarget, info.prioritized, 1, colors,
        );
      }
    }
    this.labelPlacementCache = {
      key: cacheKey,
      layout: this.layout,
      byId,
      allNodesById,
      disks,
      segments,
    };
  }

  private drawNodeLabels(
    ctx: CanvasRenderingContext2D,
    positionMap: ReadonlyMap<string, PositionSnapshot>,
    targetId: string,
    colors: ResolvedThemeColors,
    canvasWidth: number,
    canvasHeight: number,
    dpr = this.canvasDpr(),
  ): void {
    const nodes = this.layout.getNodes().filter((node) => positionMap.has(node.id));
    if (nodes.length === 0) return;
    const now = performance.now();
    const dense = this.layout.getNodes().length >= 30;
    const degreeById = this.layoutNodeDegrees();
    const toScreen = (x: number, y: number): [number, number] => [
      canvasWidth / 2 - this.cameraX + x * this.cameraScale,
      canvasHeight / 2 - this.cameraY + y * this.cameraScale,
    ];
    const restScore = (node: LiveNode, isTarget: boolean): number => {
      const sourceCount = (node.data.tags ?? []).length;
      return (isTarget ? 300 : 0)
        + (sourceCount >= 3 ? 80 + sourceCount * 10 : 0)
        + (degreeById.get(node.id) ?? 0) * 18;
    };
    const screenOf = new Map<string, [number, number]>();
    for (const node of nodes) {
      const pos = positionMap.get(node.id);
      if (pos) screenOf.set(node.id, toScreen(pos.x, pos.y));
    }

    // density cull at the screen-grid level: 100×100 px cells,
    // five labels a cell. It reads resting data only, so a hover or a
    // selection never culls, moves or covers another note's label.
    const densityNodes: LabelDensityNode[] = nodes.map((node) => {
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      const isTarget = node.id === targetId;
      return { id: node.id, x, y, priority: (isTarget ? PINNED_LABEL_SCORE : 0) + restScore(node, isTarget) };
    });
    const restCulled = dense
      ? cullLabelsByDensity(densityNodes, {
          cellW: 100,
          cellH: 100,
          thresholdPerCell: 5,
          pinned: new Set<string>(targetId ? [targetId] : []),
        }).culled
      : new Set<string>();

    // Every title's lines first, so two names a cut would make alike keep their ends.
    const fontTarget = this.fontCanvas(ctx.canvas);
    const fontOf = (isTarget: boolean): string => canvasFont(fontTarget, isTarget ? 12 : 11, isTarget ? "600" : "");
    const titles = new Map<string, string>(nodes.map((node): [string, string] => [node.id, String(node.data.title ?? node.id)]));
    const widthById = new Map<string, number>();
    const linesById = wrapGraphLabels(titles, (id, title, keepEnd) => {
      const wrapped = this.wrappedLabel(ctx, fontOf(id === targetId), title, keepEnd);
      widthById.set(id, wrapped.width);
      return wrapped.lines;
    });

    const focus = this.neighborhoodFocus;
    const inputs: ConnectionsLabelInput[] = [];
    const drawInfo = new Map<string, { lines: string[]; fontSize: number; isTarget: boolean; prioritized: boolean }>();
    for (const node of nodes) {
      const lines = linesById.get(node.id) ?? [];
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      if (lines.length === 0) continue;
      const isTarget = node.id === targetId;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      const isListHighlight = this.listHighlightNodeId === node.id && this.listHighlightUntil > now;
      const forceable = isHover || isDragging || this.selectedNodeId === node.id || isListHighlight;
      const inFocus = focus.active && focus.includes(node.id);
      const sourceCount = (node.data.tags ?? []).length;
      const fontSize = isTarget ? 12 : 11;
      const score = restScore(node, isTarget) - (String(node.data.title ?? "").length > 24 ? 8 : 0);
      inputs.push({
        id: node.id,
        x,
        y,
        width: widthById.get(node.id) ?? 0,
        height: Math.max(10, fontSize * 1.25) * lines.length,
        // The gap clears the enlarged (hovered or selected) disk, so the box
        // is the same in every state.
        clear: this.worldNodeRadius(isTarget ? NODE_RADIUS_HOVER_TARGET : NODE_RADIUS_HOVER) * this.cameraScale + 6,
        atRest: (!dense || isTarget || sourceCount >= 3 || (degreeById.get(node.id) ?? 0) >= 3) && !restCulled.has(node.id),
        capped: !isTarget,
        restScore: score,
        forceable,
        inFocus,
        focusScore: (forceable ? PINNED_LABEL_SCORE : 0)
          + (isHover || isDragging ? PINNED_LABEL_SCORE : 0)
          + (inFocus ? FOCUS_LABEL_BOOST : 0)
          + score,
      });
      drawInfo.set(node.id, { lines, fontSize, isTarget, prioritized: forceable });
    }
    const disks = nodes.map((node) => {
      const [x, y] = screenOf.get(node.id) ?? [0, 0];
      const base = node.id === targetId ? NODE_RADIUS_TARGET : NODE_RADIUS;
      return { id: node.id, x, y, radius: this.worldNodeRadius(base + 3) * this.cameraScale };
    });
    const segments: Array<readonly [number, number, number, number]> = [];
    for (const edge of this.paintedLines()) {
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (a && b) segments.push([...toScreen(a.x, a.y), ...toScreen(b.x, b.y)] as const);
    }
    const cap = dense
      ? Math.min(42, Math.max(12, Math.round(8 + Math.sqrt(this.layout.getNodes().length) * this.cameraScale * 2)))
      : Number.POSITIVE_INFINITY;
    const placements = placeConnectionsLabels(inputs, {
      width: canvasWidth,
      height: canvasHeight,
      cap,
      padX: LABEL_RECT_PAD_X,
      padY: LABEL_RECT_PAD_Y,
      disks,
      segments,
    });
    for (const placement of placements) {
      const info = drawInfo.get(placement.id);
      if (!info) continue;
      const width = widthById.get(placement.id) ?? 0;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, Math.round(placement.cx * dpr), Math.round(placement.top * dpr));
      // An opaque plate, so no line passes through a letter.
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.canvasBg;
      ctx.fillRect(-width / 2 - 5, -3, width + 10, info.fontSize * 1.25 * info.lines.length + 6);
      ctx.globalAlpha = focus.nodeAlpha(placement.id);
      ctx.fillStyle = info.isTarget || info.prioritized ? colors.accent : colors.text;
      ctx.font = canvasFont(fontTarget, info.fontSize, info.isTarget ? "600" : "");
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      info.lines.forEach((line, index) => ctx.fillText(line, 0, index * info.fontSize * 1.25));
      ctx.restore();
    }
  }

  /** Wrapped lines and width of a title in a font, cached. */
  private wrappedLabel(ctx: CanvasRenderingContext2D, font: string, title: string, keepEnd: boolean): { lines: string[]; width: number } {
    const key = `${font}\n${keepEnd ? "e" : ""}\n${title}`;
    let wrapped = this.labelLinesCache.get(key);
    if (!wrapped) {
      ctx.save();
      ctx.font = font;
      const measure = (text: string): number => ctx.measureText(text).width;
      const lines = wrapGraphLabel(title, CANVAS_LABEL_LINE_PX, CANVAS_LABEL_MAX_PX, measure, keepEnd);
      wrapped = { lines, width: lines.length ? Math.max(...lines.map(measure)) : 0 };
      ctx.restore();
      if (this.labelLinesCache.size > 2000) this.labelLinesCache.clear();
      this.labelLinesCache.set(key, wrapped);
    }
    return wrapped;
  }

  private layoutNodeDegrees(): Map<string, number> {
    const edgeCount = this.layout.getEdges().length;
    const cached = this.nodeDegreeCache;
    if (cached?.layout === this.layout && cached.edgeCount === edgeCount) {
      return cached.degrees;
    }
    const degrees = new Map<string, number>();
    for (const node of this.layout.getNodes()) degrees.set(node.id, 0);
    for (const edge of this.layout.getEdges()) {
      degrees.set(edge.source, (degrees.get(edge.source) ?? 0) + 1);
      degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
    }
    this.nodeDegreeCache = { layout: this.layout, edgeCount, degrees };
    return degrees;
  }

  private targetNodeId(): string {
    const path = this.input.targetPath;
    if (!path) return "";
    for (const node of this.layout.getNodes()) {
      if (node.data.path === path) return node.id;
    }
    return "";
  }

  // ────────────────────────────────────────────────────────────────────────
  // Camera helpers
  // ────────────────────────────────────────────────────────────────────────

  private ensureCanvasSize(): void {
    const canvas = this.canvasEl;
    const wrap = this.canvasWrapEl;
    if (!canvas || !wrap) return;
    const dpr = this.canvasDpr();
    // The list is an overlay, so the drawing keeps its size when it opens.
    const w = Math.max(1, wrap.clientWidth);
    const h = wrap.clientHeight;
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    const styleW = `${w}px`;
    const styleH = `${h}px`;
    if (canvas.style.width !== styleW) canvas.style.width = styleW;
    if (canvas.style.height !== styleH) canvas.style.height = styleH;
  }

  private worldNodeRadius(screenRadius: number): number {
    return screenRadius / Math.max(this.cameraScale, 0.6);
  }

  private fitCameraToBounds(): void {
    const wrap = this.canvasWrapEl;
    const w = this.canvasEl?.clientWidth || wrap?.clientWidth || 800;
    const h = wrap?.clientHeight ?? 480;
    const labelled = this.labelledFit(w, h);
    if (labelled) {
      this.interactionKernel.applyFit(labelled, 0.2);
      this.noteFitted();
      return;
    }
    const bounds = this.layout.bounds();
    // the key over the canvas's bottom-left corner keeps clear of the dots too (its height and a node's reach).
    const keyRoom = this.canvasKeyRoom();
    const below = keyRoom > 0 ? keyRoom + NODE_RADIUS_HOVER : 0;
    this.interactionKernel.fit(bounds, { width: w, height: h }, {
      minScale: 0.2,
      maxScale: 1.6,
      marginX: 0.08,
      marginY: 0.1,
      maxPaddingX: 96,
      ...(below > 0 ? { minPaddingY: below } : {}),
      maxPaddingY: Math.max(96, below),
    });
    this.noteFitted();
  }

  /** where the last fit left the camera and the key's room then, so a resize that wraps the key taller or
   *  shorter can fit again while the camera is still there (onResize). */
  private noteFitted(): void {
    this.fittedCamera = { scale: this.cameraScale, x: this.cameraX, y: this.cameraY, keyRoom: this.canvasKeyRoom() };
  }

  /** the room the key to the graph takes at the canvas's bottom, with a margin; 0 while there is no key. */
  private canvasKeyRoom(): number {
    const height = this.canvasKeyEl?.offsetHeight ?? 0;
    return height > 0 ? height + 16 : 0;
  }

  /**
   * A graph that draws every name (under 30 notes) fits by its dots and
   * names together, up to 2.5x, so a few notes fill the canvas. Names keep
   * their size; positions alone decide it, so every open looks the same.
   */
  private labelledFit(width: number, height: number): ReadableGraphFit | null {
    const canvas = this.canvasEl;
    const ctx = canvas?.getContext("2d");
    const nodes = this.layout.getNodes();
    if (!canvas || !ctx || nodes.length === 0 || nodes.length >= 30) return null;
    const targetId = this.targetNodeId();
    const at = new Map(this.layout.snapshot().map((pos) => [pos.id, pos]));
    const points: LabelledGraphPoint[] = [];
    for (const node of nodes) {
      const pos = at.get(node.id);
      if (!pos) continue;
      const isTarget = node.id === targetId;
      const font = canvasFont(canvas, isTarget ? 12 : 11, isTarget ? "600" : "");
      const label = this.wrappedLabel(ctx, font, String(node.data.title ?? node.id), false);
      const clear = (isTarget ? NODE_RADIUS_HOVER_TARGET : NODE_RADIUS_HOVER) + 6;
      const half = label.width / 2 + LABEL_RECT_PAD_X;
      points.push({
        x: pos.x,
        y: pos.y,
        left: Math.max(clear, half),
        right: Math.max(clear, half),
        top: clear,
        bottom: clear + Math.max(10, (isTarget ? 12 : 11) * 1.25) * label.lines.length + LABEL_RECT_PAD_Y,
      });
    }
    // the key over the canvas's bottom-left corner keeps clear of the fitted names.
    const keyRoom = this.canvasKeyRoom();
    return computeLabelledGraphFit(points, { width, height }, { maxScale: 2.5, minScale: 0.2, marginX: 28, marginY: Math.max(28, keyRoom) });
  }

  private screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    return this.interactionKernel.screenToWorld(clientX, clientY);
  }

  private hitTest(clientX: number, clientY: number): LiveNode | null {
    return this.interactionKernel.hitTest(clientX, clientY);
  }

  // ────────────────────────────────────────────────────────────────────────
  // Interaction
  // ────────────────────────────────────────────────────────────────────────

  private attachInteractions(): void {
    const canvas = this.canvasEl;
    if (!canvas || !this.canvasWrapEl) return;
    let hitTargetId = "";

    // Route all 8 canvas listeners through an AbortController
    // so onClose() / destroyEmbed() tear them down in one shot. Without this,
    // closing the modal mid-interaction could leave the canvas's references
    // alive in the listener closures, defeating GC of the modal graph.
    this.interactionKernel.attach(canvas, {
      prepareHitTest: () => { hitTargetId = this.targetNodeId(); },
      hitRadius: (item, scale) =>
        ((item.value.id === hitTargetId ? NODE_RADIUS_TARGET : NODE_RADIUS)
          + HOVER_HIT_PADDING) / Math.max(scale, 0.6),
      maxHitRadius: (scale) =>
        (Math.max(NODE_RADIUS_TARGET, NODE_RADIUS) + HOVER_HIT_PADDING) / Math.max(scale, 0.6),
      isActive: (item) => this.layout.getNode(item.id) === item.value,
      onPointerDown: (ev, node, world) => this.onPointerDown(ev, node, world),
      onNodePointerMove: (ev, _node, world) => this.onPointerMove(ev, world),
      onPointerUp: (ev) => this.onPointerUp(ev),
      onPanEnd: (moved) => { if (moved) this.autoFitUntilSettled = false; },
      onHoverMove: (ev, node) => this.onHoverMove(ev, node),
      onPointerLeave: () => this.clearHover(),
      onClick: (ev, node) => this.onClick(ev, node),
      onDoubleClick: (ev, node) => this.onDoubleClick(ev, node),
      onCameraGesture: () => { this.autoFitUntilSettled = false; },
      drawSharp: () => {
        if (this.releaseDetachedCanvas() || !this.canvasEl) return;
        const positions = this.layout.snapshot();
        this.updatePositionCache(positions);
        this.paint(positions);
      },
      drawBitmap: (bitmap, width, height) => {
        if (this.releaseDetachedCanvas() || !this.canvasEl) return;
        const positions = this.layout.snapshot();
        this.updatePositionCache(positions);
        this.paint(positions, bitmap, width, height);
      },
    });

    const initialPositions = new Map(this.layout.snapshot().map((position) => [position.id, position] as const));
    const activeIds = new Set(this.activeLensNodes().map((node) => node.id));
    this.interactionKernel.updateSpatialIndex(
      this.layout.getNodes()
        .filter((node) => activeIds.has(node.id))
        .flatMap((node) => {
          const position = initialPositions.get(node.id);
          return position ? [{ id: node.id, x: position.x, y: position.y, value: node }] : [];
        }),
    );
    this.spatialIndexState = { layout: this.layout, generation: this.positionGeneration, lens: this.activeLens };

    this.resizeObserver?.disconnect();
    this.cancelScheduledResize();
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleResize());
      this.resizeObserver.observe(this.canvasWrapEl);
    }
    const onThemeChange = (): void => {
      this.themeColors = null;
      this.labelLayerColors = null;
      this.labelLayerKey = "";
      this.labelPlacementCache = null;
      this.labelLinesCache.clear();
      invalidateCanvasFont(canvas);
      if (this.canvasEl && this.canvasEl !== canvas) invalidateCanvasFont(this.canvasEl);
      this.requestStaticPaint();
    };
    this.themeObserver = new MutationObserver(onThemeChange);
    const ownerDoc = canvas.ownerDocument ?? document;
    if (ownerDoc.body) this.themeObserver.observe(ownerDoc.body, { attributes: true, attributeFilter: ["class"] });
    this.detachCssChangeListener();
    const workspace = this.app?.workspace as { on?: (name: "css-change", callback: () => void) => EventRef } | undefined;
    if (workspace && typeof workspace.on === "function") {
      this.cssChangeRef = workspace.on("css-change", onThemeChange);
    }
  }

  private detachCssChangeListener(): void {
    if (!this.cssChangeRef) return;
    this.app?.workspace?.offref?.(this.cssChangeRef);
    this.cssChangeRef = null;
  }

  private onPointerDown(
    ev: PointerEvent,
    node: LiveNode | null,
    world: { x: number; y: number },
  ): boolean {
    if (ev.button !== 0) return false;
    this.dragStartClientX = ev.clientX;
    this.dragStartClientY = ev.clientY;
    if (node) {
      this.animationPausedByNodeGesture = this.interactionKernel.hasAnimationFrame || this.largeTickInFlight;
      if (this.animationPausedByNodeGesture) this.interactionKernel.cancelFrames();
      this.largeTickGeneration += 1;
      this.draggingNodeId = node.id;
      this.dragOffsetX = world.x - node.x;
      this.dragOffsetY = world.y - node.y;
      this.dragPinned = false;
    }
    if (node) this.requestStaticPaint();
    return node !== null;
  }

  private onPointerMove(ev: PointerEvent, world: { x: number; y: number }): void {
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
        this.largeTickGeneration += 1;
        this.interactionKernel?.cancelFrames?.();
      }
      this.layout.setNodePosition(
        this.draggingNodeId,
        world.x - this.dragOffsetX,
        world.y - this.dragOffsetY,
      );
      this.positionGeneration += 1;
      this.lastPositionMap = null;
      this.requestStaticPaint();
      this.updateHoverCard(this.draggingNodeId, ev.clientX, ev.clientY);
    }
  }

  private onHoverMove(ev: PointerEvent, node: LiveNode | null): void {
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

  private onPointerUp(_ev: PointerEvent): void {
    const wasDraggingNode = this.draggingNodeId !== null;
    const wasPinnedDrag = this.dragPinned;
    const resumeAnimation = this.animationPausedByNodeGesture;
    this.animationPausedByNodeGesture = false;
    if (this.draggingNodeId) this.draggingNodeId = null;
    this.dragPinned = false;
    if (wasDraggingNode && wasPinnedDrag) {
      this.animationDeadline = performance.now() + REHEAT_ANIMATION_BUDGET_MS;
      this.requestPaint();
    } else if (wasDraggingNode) {
      if (resumeAnimation) this.requestPaint();
      else this.requestStaticPaint();
    }
  }

  private onClick(ev: MouseEvent, node: LiveNode | null): void {
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      return;
    }
    if (this.draggingNodeId !== null || this.isPanning) return;
    if (ev.detail >= 2) return;
    if (!node) {
      // Clicking empty space clears the selection so the detail panel returns
      // to the "select a node" placeholder.
      if (this.selectedNodeId !== null) {
        this.selectedNodeId = null;
        this.selectionCleared = true;
        this.renderDetailPanel();
        this.requestStaticPaint();
      }
      return;
    }
    this.selectedNodeId = node.id;
    this.selectionCleared = false;
    this.openingSelection = false;
    this.announceNodeSelected(node);
    this.renderDetailPanel();
    this.requestStaticPaint();
  }

  /** Double-click on a pinned node releases the pin so it rejoins the sim. */
  private onDoubleClick(ev: MouseEvent, node: LiveNode | null): void {
    ev.preventDefault();
    ev.stopPropagation();
    if (!node) return;
    const live = this.layout.getNode(node.id);
    if (!live?.fixed) return;
    this.layout.unfix(node.id);
    this.largeTickGeneration += 1;
    this.animationDeadline = performance.now() + REHEAT_ANIMATION_BUDGET_MS;
    this.requestPaint();
  }

  private async openNote(path: string): Promise<void> {
    // Use the shared note-open helper across graph viewers.
    try {
      if (await openGraphNote(this.app, path)) this.close();
    } catch (err) {
      notify.error(`Open ${path}`, err);
    }
  }

  private clearHover(): void {
    const hadHover = this.hoverNodeId !== null;
    this.hoverNodeId = null;
    this.hoverCardNodeId = null;
    this.hoverCardSize = null;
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
      this.hoverCardNodeId = null;
      this.hoverCardSize = null;
      return;
    }
    if (this.hoverCardNodeId !== nodeId) {
      this.hoverCardNodeId = nodeId;
      this.hoverCardSize = null;
      card.empty();
      card.createEl("strong", {
        text: node.data.title,
        cls: "molbio-graph-hover-card-title",
        attr: { "aria-description": node.data.title, "data-full-text": node.data.title },
      });
      // A repeated title shows its folder under the title; that line
      // replaces the path line below, which would repeat it.
      const context = this.lensTitleContexts(this.activeLensNodes()).get(nodeId);
      if (context) {
        card.createDiv({
          text: middleTruncate(context, TITLE_CONTEXT_MAX_CHARS),
          cls: "molbio-graph-hover-card-context",
          attr: {
            "aria-description": node.data.path || context,
            "data-full-text": node.data.path || context,
          },
        });
      }
      const meta = card.createDiv({ cls: "molbio-graph-hover-card-meta" });
      meta.createSpan({
        text: titleCase(String(node.data.role)),
        cls: "molbio-graph-hover-card-role",
      });
      const sources = (node.data.tags ?? []) as ConnectionsLens[];
      if (sources.length) {
        meta.createSpan({ text: " · ", cls: "molbio-graph-hover-card-sep" });
        meta.createSpan({
          text: sources.map((s) => LENS_LABELS[s]).join(", "),
          cls: "molbio-graph-hover-card-state",
        });
      }
      if (node.data.path && !context) {
        card.createDiv({
          text: prettifyPath(node.data.path),
          cls: "molbio-graph-hover-card-path",
          attr: { "aria-description": node.data.path, "data-full-text": node.data.path },
        });
      }
    }
    const wrapRect = wrap.getBoundingClientRect();
    const padding = 30;
    const edgeMargin = 4;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    card.style.transform = `translate(${x}px, ${y}px)`;
    setHoverCardVisible(card, true);
    if (!this.hoverCardSize) {
      const cardRect = card.getBoundingClientRect();
      this.hoverCardSize = { width: cardRect.width, height: cardRect.height };
    }
    const cardWidth = this.hoverCardSize.width;
    const cardHeight = this.hoverCardSize.height;
    y = clientY - wrapRect.top - cardHeight - padding;
    if (y < edgeMargin) y = clientY - wrapRect.top - cardHeight / 2;
    if (x + cardWidth > wrapRect.width - edgeMargin) {
      x = clientX - wrapRect.left - cardWidth - padding;
    }
    if (y + cardHeight > wrapRect.height - edgeMargin) {
      y = clientY - wrapRect.top - cardHeight - padding;
    }
    const maxX = Math.max(edgeMargin, wrapRect.width - cardWidth - edgeMargin);
    const maxY = Math.max(edgeMargin, wrapRect.height - cardHeight - edgeMargin);
    x = Math.max(edgeMargin, Math.min(x, maxX));
    y = Math.max(edgeMargin, Math.min(y, maxY));
    card.style.transform = `translate(${x}px, ${y}px)`;
  }

  private scheduleResize(): void {
    if (this.modalDisposed || !this.canvasWrapEl?.isConnected) return;
    if (this.resizeRafId !== null) return;
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame.bind(window)
        : null;
    if (!raf) {
      this.onResize();
      return;
    }
    let completed = false;
    const id = raf(() => {
      completed = true;
      this.resizeRafId = null;
      if (this.modalDisposed || !this.canvasWrapEl?.isConnected) return;
      this.onResize();
    });
    if (!completed) this.resizeRafId = id;
  }

  private cancelScheduledResize(): void {
    if (this.resizeRafId === null) return;
    const cancel = typeof cancelAnimationFrame === "function"
      ? cancelAnimationFrame
      : typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function"
        ? window.cancelAnimationFrame.bind(window)
        : null;
    cancel?.(this.resizeRafId);
    this.resizeRafId = null;
  }

  private onResize(): void {
    this.ensureCanvasSize();
    this.refitForKey();
    this.requestStaticPaint();
  }

  /** a narrower pane wraps the key taller (a wider one shorter), and a refresh can add to it. A camera still
   *  where the last fit left it is fitted again, clear of the key; one the person has moved or zoomed is left alone. */
  private refitForKey(): void {
    const fitted = this.fittedCamera;
    if (fitted && !this.autoFitUntilSettled && this.canvasKeyRoom() !== fitted.keyRoom
      && this.cameraScale === fitted.scale && this.cameraX === fitted.x && this.cameraY === fitted.y) {
      this.fitCameraToBounds();
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Persistence
  // ────────────────────────────────────────────────────────────────────────

  private computeCacheKey(targetPath: string, lens: LensKey, depth: number): string {
    return `${targetPath}::lens=${lens}::d=${depth}`;
  }

  /** Open every new target on its local, combined neighbourhood. A saved
   * per-note lens still wins when the user explicitly chose one. */
  private defaultLensForNote(_targetPath: string): LensKey {
    return "all";
  }

  /**
   * Opening on an empty graph lens shows a blank canvas even when "All" has
   * nodes (a report note defaults to Provenance, which is often empty). Call
   * right after `buildView()` on non-interactive builds: when the active lens
   * is a graph lens with no nodes, switch to "all" and drop pending positions
   * saved for the empty lens. `lensFallbackFrom` keeps the original lens so
   * persistence does not record the fallback.
   */
  private fallBackFromEmptyLens(): void {
    this.lensFallbackFrom = null;
    const lens = this.activeLens;
    if (lens === "all" || lens === "semantic") return;
    if ((this.view.byLens[lens]?.nodes.length ?? 0) > 0) return;
    this.lensFallbackFrom = lens;
    this.activeLens = "all";
    this.pendingPositions = null;
    this.cachedDegrees = null;
  }

  /**
   * look up the user's last-chosen lens for `targetPath` in the
   * persisted lensByTarget map. Returns `null` when no entry exists or when
   * the entry would land on a hidden lens (e.g. saved "semantic" but Smart
   * Connections is uninstalled). Callers fall back to `defaultLensForNote`
   * when this returns null.
   */
  private rememberedLensFor(targetPath: string): LensKey | null {
    if (!targetPath) return null;
    const lensByTarget = this.plugin?.settings?.connectionsViewerState?.lensByTarget;
    if (!lensByTarget || typeof lensByTarget !== "object") return null;
    const raw = lensByTarget[targetPath];
    if (typeof raw !== "string") return null;
    if (!(LENS_ORDER as readonly string[]).includes(raw)) return null;
    // Gracefully degrade a stale semantic preference when SC is
    // no longer installed — otherwise the modal would land on a hidden lens.
    if (raw === "semantic" && !this.smartConnections.isInstalled()) {
      return null;
    }
    return raw as LensKey;
  }

  private restoreScalarsFromSettings(): void {
    // start with the kind-aware default so a fresh open lands
    // on the most useful lens for this note. Persisted state (below)
    // overrides this when the user has explicitly chosen a lens for the
    // same target.
    this.activeLens = this.defaultLensForNote(this.input.targetPath);

    const saved = this.plugin?.settings?.connectionsViewerState;
    // Support version 1 (id-keyed) AND
    // version 2 (path-keyed; resilient to id-format changes). Older saves
    // still load — they get id-mapped through the
    // current view's nodes — but cross-session position recovery is most
    // reliable in v2.
    if (!saved) return;
    if (saved.version !== 1 && saved.version !== 2) return;
    if (saved.targetPath === this.input.targetPath && typeof saved.maxDepth === "number" && Number.isFinite(saved.maxDepth)) {
      this.maxDepth = saved.maxDepth === 2 ? 2 : DEFAULT_MAX_DEPTH;
    }
    // Prefer the per-target lensByTarget memory over the legacy
    // single-slot activeLens. Falls through to the legacy slot when the
    // map is missing this target (covers older saved states).
    const remembered = this.rememberedLensFor(this.input.targetPath);
    if (remembered !== null) {
      this.activeLens = remembered;
    } else if (typeof saved.activeLens === "string"
      && (LENS_ORDER as readonly string[]).includes(saved.activeLens)
      && saved.targetPath === this.input.targetPath) {
      // Legacy path: same-target saves win over the kind-aware default;
      // cross-target saves do not (the user's prior lens choice was for a
      // *different* note, so its applicability to this note is weak).
      // Ignore a persisted "semantic" preference when Smart
      // Connections is no longer installed — otherwise the modal would open
      // on a hidden lens with nothing to render. Defaults to "all" instead.
      if (saved.activeLens === "semantic" && !this.smartConnections.isInstalled()) {
        this.activeLens = "all";
      } else {
        this.activeLens = saved.activeLens as LensKey;
      }
    }
    // Only carry positions across sessions when target path matches; sparse
    // positions for a different construct would mostly overlap on nothing.
    if (saved.targetPath !== this.input.targetPath) return;
    const expectedKey = this.computeCacheKey(this.input.targetPath, this.activeLens, this.maxDepth);
    if (saved.graphCacheKey && saved.graphCacheKey !== expectedKey) return;
    if (saved.positions && typeof saved.positions === "object") {
      this.pendingPositions = saved.positions;
    }
  }

  private maybeApplySavedPositions(): void {
    const positions = this.pendingPositions;
    this.pendingPositions = null;
    if (!positions) return;
    // positions may be either id-keyed (v1) or path-keyed (v2).
    // We resolve both via the current view's path↔id map so a snapshot
    // written under one id format still binds to current nodes.
    const idByPath = new Map<string, string>();
    const pathById = new Map<string, string>();
    for (const node of this.view.nodes) {
      idByPath.set(node.path, node.id);
      pathById.set(node.id, node.path);
    }
    const entries: Array<{ id: string; x: number; y: number; fixed: boolean }> = [];
    for (const [key, pos] of Object.entries(positions)) {
      if (!pos || typeof pos !== "object") continue;
      const x = Number((pos as { x?: unknown }).x);
      const y = Number((pos as { y?: unknown }).y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      // Prefer path lookup (v2 semantics); fall back to direct id lookup
      // (v1 semantics — works when ids haven't drifted).
      let id = idByPath.get(key);
      if (!id && pathById.has(key)) id = key;
      if (!id) continue;
      entries.push({ id, x, y, fixed: (pos as { fixed?: unknown }).fixed === true });
    }
    if (!entries.length) return;
    this.layout.applySerializedLayout({ version: 1, nodes: entries });
    this.restoredFromSnapshot = true;
  }

  /**
   * merge `targetPath → activeLens` into the persisted
   * lensByTarget map, evicting the oldest entry (insertion order) when the
   * cap is exceeded. Pure: takes the prior map, returns the next map.
   */
  private mergeLensByTarget(
    prior: Record<string, ConnectionsLens | "all" | "semantic"> | undefined,
    targetPath: string,
    activeLens: ConnectionsLens | "all" | "semantic",
  ): Record<string, ConnectionsLens | "all" | "semantic"> {
    const next: Record<string, ConnectionsLens | "all" | "semantic"> = {};
    // Re-insert prior entries (minus the current key — we'll add it last so
    // it's the freshest in insertion order) so eviction approximates LRU.
    if (prior && typeof prior === "object") {
      for (const [k, v] of Object.entries(prior)) {
        if (k === targetPath) continue;
        if (typeof v !== "string") continue;
        if (!(LENS_ORDER as readonly string[]).includes(v)) continue;
        next[k] = v as ConnectionsLens | "all" | "semantic";
      }
    }
    next[targetPath] = activeLens;
    // Cap at MAX_PER_TARGET_LENS_ENTRIES — drop the oldest entries (those
    // inserted first).
    const keys = Object.keys(next);
    if (keys.length > MAX_PER_TARGET_LENS_ENTRIES) {
      const overflow = keys.length - MAX_PER_TARGET_LENS_ENTRIES;
      for (let i = 0; i < overflow; i++) {
        delete next[keys[i]];
      }
    }
    return next;
  }

  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    if (!this.input.targetPath) return;
    try {
      const snapshot = this.layout.serializeLayout();
      // store positions keyed by vault PATH (version 2) so the
      // saved state survives id-format changes. The id↔path map comes from
      // the current view; stale ids (nodes deleted between sessions) are
      // silently dropped.
      const pathById = new Map<string, string>();
      for (const node of this.view.nodes) {
        pathById.set(node.id, node.path);
      }
      const positions: Record<string, { x: number; y: number; fixed: boolean }> = {};
      for (const entry of snapshot.nodes) {
        const path = pathById.get(entry.id);
        if (!path) continue;
        positions[path] = { x: entry.x, y: entry.y, fixed: entry.fixed };
      }
      // propagate the user's lens choice into the per-target
      // memory so the next pivot back to this note restores the right lens.
      // An empty-lens fallback to "all" is not a lens choice: keep the
      // per-target entry as it was and save the lens the modal chose.
      const priorLensByTarget = plugin.settings.connectionsViewerState?.lensByTarget;
      const lensByTarget = this.lensFallbackFrom === null
        ? this.mergeLensByTarget(priorLensByTarget, this.input.targetPath, this.activeLens)
        : { ...(priorLensByTarget ?? {}) };
      plugin.settings.connectionsViewerState = {
        targetPath: this.input.targetPath,
        activeLens: this.lensFallbackFrom ?? this.activeLens,
        maxDepth: this.maxDepth,
        graphCacheKey: this.computeCacheKey(this.input.targetPath, this.activeLens, this.maxDepth),
        positions,
        version: 2,
        savedAt: Date.now(),
        lensByTarget,
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist connections viewer state:", err);
    }
  }

  private resetState(): void {
    this.restoredFromSnapshot = false;
    this.pendingPositions = null;
    for (const node of this.layout.getNodes()) {
      if (node.fixed) this.layout.unfix(node.id);
    }
    if (this.plugin?.settings && this.plugin.settings.connectionsViewerState !== undefined) {
      this.plugin.settings.connectionsViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear connections viewer state:", err);
        }
      })();
    }
    // Re-target to the active note when possible — Reset is a "give me a
    // fresh view of where I am" affordance.
    const active = resolveActivePlasmidFile(this.app);
    if (active && active.path !== this.input.targetPath && this.retargetHandler) {
      void this.retargetHandler(active.path);
      notify.ok("Connections Center reset and re-targeted.");
      return;
    }
    this.activeLens = "all";
    this.cachedDegrees = null;
    this.cachedBuiltView = null;
    this.maxDepth = DEFAULT_MAX_DEPTH;
    this.selectedNodeId = null;
    this.selectionCleared = false;
    void this.rebuild();
    notify.ok("Connections Center reset.");
  }

  /**
   * Export the active lens (or full graph) as an Excalidraw
   * scene. Pulls the same node/edge slice the user is currently viewing,
   * runs it through `connectionsToExcalidraw`, and writes a `.excalidraw.md`
   * file alongside the target note. When the Excalidraw plugin is enabled
   * the scene opens directly in its editor; otherwise a Notice surfaces the
   * file path + the install link from `excalidraw-plugin-bridge`.
   *
   * `ConnectionsLens` ("deps") is renamed to the engine's "construction"
   * naming convention to match the in-app chip label and the docs.
   */
  private async exportToExcalidraw(
    chipEl?: HTMLButtonElement,
    chipIconEl?: HTMLElement,
  ): Promise<void> {
    if (!this.input.targetPath) {
      notify.warn("Open a note first to export its connections.");
      return;
    }
    // Set the chip into is-loading state so
    // re-clicks during the async write are no-ops (prevents duplicate
    // .excalidraw.md writes). Spinner via the existing "loader-2" lucide icon
    // + .is-loading scoped CSS that animates `svg` via the global molbio-spin
    // keyframe. Restored on completion (success or error).
    if (chipEl && chipIconEl) {
      chipEl.disabled = true;
      chipEl.classList.add("is-loading");
      // Announce the in-flight write to AT users: the visual "is-loading"
      // state (opacity + spinner) is silent for screen readers on its own, so
      // aria-busy="true" gives the chip its own status until the finally
      // block clears it.
      chipEl.setAttribute("aria-busy", "true");
      setIcon(chipIconEl, "loader-2");
    }
    try {
      // Use the active-lens slice when a specific lens is selected so the
      // user's filter is honoured; "all" emits the unified deduplicated view.
      const nodes = this.activeLensNodes();
      const edges = this.activeLensEdges();
      const centerName = this.displayNoteTitle(this.input.targetPath);
      // Map ConnectionsLens → Excalidraw engine lens names. The engine uses
      // "construction" where the Connections engine uses "deps" so the lens
      // sectors match the labels users see in the chip row.
      const toEngineLens = (lens: ConnectionsLens): "lineage" | "construction" | "notebook" | "similarity" | "provenance" => {
        if (lens === "deps") return "construction";
        return lens;
      };
      // Order: prefer the active lens when one is selected (so the export
      // matches the visible canvas), otherwise the full 5-lens layout.
      const lenses: Array<"lineage" | "construction" | "notebook" | "similarity" | "provenance"> =
        this.activeLens !== "all" && this.activeLens !== "semantic"
          ? [toEngineLens(this.activeLens)]
          : ["lineage", "construction", "notebook", "similarity", "provenance"];
      const exNodes = nodes.map((n) => ({
        id: n.id,
        label: n.title || this.displayNoteTitle(n.path),
        // Each node's `sources[]` lists every lens it appeared in; pick the
        // first one so the engine has a definite sector to place it in.
        lens: toEngineLens(n.sources[0] ?? "notebook"),
        isCenter: n.path === this.input.targetPath,
      }));
      const exEdges = edges.map((e) => ({
        source: e.fromId,
        target: e.toId,
        lens: toEngineLens(e.source),
      }));
      const scene = connectionsToExcalidraw({
        centerNoteName: centerName,
        lenses,
        nodes: exNodes,
        edges: exEdges,
      });
      // bind the scene to the center note so the
      // emitted `Source: [[centerName]]` link survives Excalidraw plugin
      // disable/uninstall and stays clickable from the wrapped markdown.
      const body = wrapForObsidian(scene, centerName ? { sourceNoteName: centerName } : undefined);
      const targetFile = this.app.vault.getAbstractFileByPath(this.input.targetPath);
      const rawFolder = targetFile && targetFile.parent ? targetFile.parent.path : "";
      // Obsidian represents the vault root with `/`. A
      // `folder ? folder/safeBase : safeBase` ternary would turn `/` into a leading
      // double-slash. `vault.create` masks it via internal normalisation, but
      // `vault.adapter.write` preserves it.
      // Strip leading slashes / treat root as the empty case explicitly.
      const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
      const safeBase = `Connections — ${centerName}`.replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").trim();
      const desired = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;
      const path = findUnusedVaultPath(this.app, desired, ".excalidraw.md");
      // The center may be public while an included review (or copied label)
      // is private. Screen the exact output and keep the reviewed snapshot.
      const sources = [...new Set([this.input.targetPath, ...nodes.filter(n => !n.missing).map(n => n.path)])];
      const captured = await captureStandaloneExportPrivacy(this.app, sources);
      const includesPrivate = captured.isPrivate || captured.matches([centerName, path, body, ...exNodes.map(n => n.label)].join("\n"));
      const privacy = await prepareStandaloneExport(this.app, sources, includesPrivate,
        includesPrivate ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured, {
          title: "Save private connections",
          body: "This graph includes data from a private note. Save it as private?",
          confirm: "Save as private",
        });
      const content = privacy.isPrivate ? mutateSourceFrontmatter(body, fm => { fm.private = true; }) : body;
      // Don't silently overwrite an existing scene at
      // `desired` — find the next free filename (`-2`, `-3`, ...) so each
      // re-export creates a new clickable note instead of clobbering user
      // edits with zero feedback.
      const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path, content });
      const target: TFile | null = created instanceof TFile ? created : null;
      const displayName = path.split("/").pop() ?? path;
      notify.createdNote(displayName, path);
      if (!target) {
        return;
      }
      if (isExcalidrawInstalled(this.app)) {
        await openInExcalidraw(this.app, target);
        // Close the modal so the user can interact with the new Excalidraw
        // scene without juggling overlapping panes.
        this.close();
      } else {
        // the Created notice already names the file; this says only how to open it.
        notify.warn("Install Excalidraw from Community plugins to open this scene.");
      }
    } catch (err) {
      if (!(err instanceof StandaloneExportCancelled)) notify.error("Export connections to Excalidraw", err);
    } finally {
      // always restore the chip — covers success, early-return
      // when the vault file isn't a TFile, and any thrown error in between.
      // Modal may already be closed (success path with Excalidraw installed),
      // in which case the chip is gone from the DOM; the writes are still
      // safe — the element is just orphaned.
      if (chipEl && chipIconEl) {
        chipEl.disabled = false;
        chipEl.classList.remove("is-loading");
        // Pair with the aria-busy="true" set on click.
        chipEl.removeAttribute("aria-busy");
        setIcon(chipIconEl, "image-down");
      }
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Theme / palette
  // ────────────────────────────────────────────────────────────────────────

  private colorPalette(): ResolvedThemeColors {
    if (this.themeColors) return this.themeColors;
    // Read computed styles inside the mounted view so canvas labels and thin rings pick up
    // the view's theme-adjusted accents; before mounting, fall back to document.body without caching.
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
    const canvasBg = styles.getPropertyValue("--background-primary-alt").trim() || "#222";

    const fallback = (raw: string): string => {
      const idx = Math.abs(hashRole(raw)) % FALLBACK_HUES.length;
      return FALLBACK_HUES[idx];
    };

    const edge = new Map<ConnectionsLens, string>();
    for (const lens of ["notebook", "lineage", "deps", "similarity", "provenance"] as ConnectionsLens[]) {
      const css = styles.getPropertyValue(`--molbio-color-lens-${lens}`).trim();
      edge.set(lens, css || LENS_EDGE_HINT[lens]);
    }

    const colors: ResolvedThemeColors = {
      role,
      accent,
      text,
      muted,
      stroke: border,
      canvasBg,
      edge,
      edgeFallback: muted,
      fallbackForRole: fallback,
    };
    if (scope) this.themeColors = colors;
    return colors;
  }

  // ────────────────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────────────────

  private findNodeMeta(id: string): ConnectionsNode | null {
    const unified = this.view.nodes.find((node) => node.id === id) ?? null;
    if (this.activeLens !== "all" && this.activeLens !== "semantic") {
      const sliceNode = this.view.byLens?.[this.activeLens]?.nodes.find((node) => node.id === id);
      if (sliceNode) {
        if (!unified) return sliceNode;
        return {
          ...sliceNode,
          role: unified.role,
          sources: unified.sources.length > sliceNode.sources.length
            ? unified.sources
            : sliceNode.sources,
        };
      }
    }
    return unified;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bootstrap entry point
// ────────────────────────────────────────────────────────────────────────────

export function openConnectionsCenterModal(
  app: App,
  plugin?: ConnectionsCenterModalPlugin | null,
  options: { source?: ModalSource } = {},
): Promise<void> {
  // Multi-vault isolation: namespace the counts by appId.
  recordModalOpen("open-connections-center", options.source ?? "palette", app);
  return runOpen(app, plugin ?? null);
}

async function runOpen(
  app: App,
  plugin: ConnectionsCenterModalPlugin | null,
): Promise<void> {
  try {
    const hubState = consumeLastHubState();
    const target = hubState?.activeTab === "connections"
      ? hubState.targetPath
      : resolveActiveConstructPath(app);
    const modal = new ConnectionsCenterModal(
      app,
      {
        targetPath: target,
        vaultFacts: emptyVaultFacts(),
      },
      plugin,
    );
    modal.setRetargetHandler(async (path) => {
      await retarget(app, modal, path);
    });
    modal.open();
    if (!target || !modal.isAcceptingRetargets()) return;

    // open the modal deterministically before graph
    // indexes do any work. A slow or failed index must degrade the graph data,
    // not make the command look successful while no modal appears.
    void refreshConnectionsCenterData(app, modal, target);
  } catch (err) {
    notify.error("Open Connections Center", err);
  }
}

async function refreshConnectionsCenterData(
  app: App,
  modal: ConnectionsCenterModal,
  targetPath: string,
): Promise<void> {
  try {
    const factsResult = await loadVaultFactsForOpen(app);
    const similarityResult = await loadSimilaritySliceForOpen(app, targetPath);
    if (!modal.isAcceptingRetargets()) return;
    modal.retarget({
      targetPath,
      vaultFacts: withOpenWarnings(
        factsResult.facts,
        [...factsResult.warnings, ...similarityResult.warnings],
      ),
      similarity: similarityResult.similarity,
    });
  } catch (err) {
    console.error("[molbio] connections center data refresh failed:", err);
    notify.error("Update Connections Center", err);
  }
}

async function loadVaultFactsForOpen(
  app: App,
): Promise<{ facts: ConnectionsVaultFacts; warnings: string[] }> {
  try {
    return { facts: await graphIndex.getOrInit(app), warnings: [] };
  } catch (graphErr) {
    const graphWarning = `Graph index unavailable; using direct vault scan (${formatOpenError(graphErr)}).`;
    console.warn("[molbio] connections center: graph index unavailable; falling back to direct scan:", graphErr);
    try {
      return {
        facts: await collectVaultFacts(app),
        warnings: [graphWarning],
      };
    } catch (scanErr) {
      const scanWarning = `Direct vault scan failed; showing an empty graph (${formatOpenError(scanErr)}).`;
      console.warn("[molbio] connections center: direct vault scan failed:", scanErr);
      return {
        facts: emptyVaultFacts(),
        warnings: [graphWarning, scanWarning],
      };
    }
  }
}

async function retarget(
  app: App,
  modal: ConnectionsCenterModal,
  targetPath: string,
): Promise<void> {
  if (!targetPath) {
    modal.retarget({
      targetPath: "",
      vaultFacts: {
        notebookGraph: null,
        lineageNotes: [],
        constructDepNotes: [],
        provenanceEvents: [],
      },
    });
    return;
  }
  // vault facts come from the Graph Index cache when available.
  // Falls back to a fresh collectVaultFacts when the index isn't initialized.
  // similarity is target-specific — re-resolve on every retarget.
  // The index itself caches the full matrix; we only slice it per target.
  await refreshConnectionsCenterData(app, modal, targetPath);
}

/**
 * pull the structural similarity slice for a given target.
 *
 * The `similarityIndex` caches the FULL matrix; this helper just
 * extracts the target's row and converts it to a `SimilarityGraph` shape
 * the typed-graph engine can ingest. Returns null on miss or error so
 * callers can fall through to the Similarity lens's empty state.
 */
async function loadSimilaritySliceForOpen(
  app: App,
  targetPath: string,
): Promise<{ similarity: SimilarityGraph | null; warnings: string[] }> {
  if (!targetPath) return { similarity: null, warnings: [] };
  try {
    const matrix = await similarityIndex.getOrInit(app);
    const neighbors = matrix.neighbors.get(targetPath);
    if (!neighbors || neighbors.length === 0) return { similarity: null, warnings: [] };
    return {
      similarity: buildSimilaritySliceFromMatrix(neighbors, targetPath),
      warnings: [],
    };
  } catch (err) {
    console.warn("[molbio] connections center: similarity slice fetch failed:", err);
    return {
      similarity: null,
      warnings: [`Similarity index unavailable; Similarity lens is using fallback state (${formatOpenError(err)}).`],
    };
  }
}

/**
 * Active-construct heuristic: prefer the active file when its frontmatter
 * declares `molbio-kind` (any value: plasmid, construct, operation-report,
 * etc.) OR contains a `plasmid` codeblock. Falls back to "any markdown file"
 * so the user can still get a notebook/provenance neighborhood for plain
 * notes — this surfaces lineage even on legacy notes lacking explicit kind
 * declarations.
 */
function resolveActiveConstructPath(app: App): string {
  const active = resolveActivePlasmidFile(app);
  if (!active) return "";
  if (active.extension.toLowerCase() !== "md") return "";
  // Always allow markdown files. The engine returns an empty graph when no
  // sub-graph mentions the path, so the modal will show "0 nodes" rather than
  // bombing — the empty-state copy nudges the user toward a different note.
  return active.path;
}

// ────────────────────────────────────────────────────────────────────────────
// Vault scan helpers
//
// The vault-fact collectors (collectVaultFacts, the 4
// sub-collectors, and their shared parsers) live in src/connections-vault-
// facts.ts so external callers — such as the MCP
// `molbio_connections_center_build` tool — can run the same scan without
// going through the modal. The bootstrap above imports that module's
// `collectVaultFacts` directly.
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers (string formatters, palette utilities)
// ────────────────────────────────────────────────────────────────────────────

interface ResolvedThemeColors {
  role: Map<string, string>;
  accent: string;
  text: string;
  muted: string;
  stroke: string;
  canvasBg: string;
  edge: Map<ConnectionsLens, string>;
  edgeFallback: string;
  fallbackForRole: (role: string) => string;
}

/**
 * Tooltip copy for a lens chip. Shape: "<verb> the <lens> lens — <hint>".
 * The hint clarifies what kind of relationships the lens surfaces so the user
 * can pick the right one without trial and error.
 */
function chipTitle(lens: LensKey, count?: number): string {
  const tail = typeof count === "number" && count > 0 ? ` (${count} node${count === 1 ? "" : "s"})` : "";
  switch (lens) {
    case "all":
      return `Show every contributing lens${tail}`;
    case "lineage":
      return `Show only the Lineage lens${tail} — parent / child plasmids`;
    case "deps":
      return `Show only the Construction lens${tail} — primers, parts, and op inputs`;
    case "notebook":
      return `Show only the Notebook lens${tail} — notes that link to this construct`;
    case "similarity":
      return `Show only the Similarity lens${tail} — sequences with shared k-mers`;
    case "provenance":
      return `Show only the Provenance lens${tail} — operation history events`;
    case "semantic":
      return `Show semantic similarity${tail} — Smart Connections embeddings`;
  }
}

/**
 * human-friendly status copy for the semantic lens. Surfaced in
 * the subtitle, chip tooltip, and SR announcements so the same string is
 * heard, hovered, and read.
 */
function describeSemanticState(
  state: "idle" | "loading" | "ready" | "empty" | "indexing" | "uninstalled",
): string {
  switch (state) {
    case "idle":
      return "Click to load similarity";
    case "loading":
      return "Loading…";
    case "ready":
      return "Ready";
    case "empty":
      return "No matches";
    case "indexing":
      return "Smart Connections is indexing";
    case "uninstalled":
      return "Smart Connections not installed";
  }
}

/** the note whose neighbourhood stays bright: the hovered one, else the dragged one, else the
 *  selected one, but not a selection the dialog made on open (nobody chose it, so it dims nothing). */
export function connectionsFocusId(hover: string | null, dragging: string | null, selected: string | null, opening: boolean): string | null {
  return hover ?? dragging ?? (opening ? null : selected);
}

/** one inspector block of evidence: the relations it supports, the files (with the properties each declares) and the
 *  times that carry it; `by` names the lens only where one relation word stands on edges that differ in having evidence. */
export interface EvidenceBlock {
  relations: string[]; files: Array<{ file: string | null; properties: string[] }>; stamps: Array<{ timestamp: string; actor?: string }>; by?: string;
}

/** the edges that touch one note, grouped by the note at their other end and the direction: one
 *  row each, with every distinct relation word. The evidence stays with the relation it supports: for each
 *  relation, the files that carry it (the properties each file declares stay beside that file) and each
 *  time and actor once; relations whose evidence reads the same share one block, and a relation with none is a block that says so. */
export function groupEdgesByNote(incoming: readonly ConnectionsEdge[], outgoing: readonly ConnectionsEdge[]): Array<{
  direction: "in" | "out"; otherId: string; relations: string[]; evidence: EvidenceBlock[];
}> {
  const groups = new Map<string, { direction: "in" | "out"; otherId: string; edges: ConnectionsEdge[] }>();
  const add = (edge: ConnectionsEdge, direction: "in" | "out"): void => {
    const otherId = direction === "in" ? edge.fromId : edge.toId;
    const key = `${direction}|${otherId}`;
    const group = groups.get(key) ?? { direction, otherId, edges: [] };
    group.edges.push(edge);
    groups.set(key, group);
  };
  for (const edge of incoming) add(edge, "in");
  for (const edge of outgoing) add(edge, "out");
  const unique = <T,>(values: T[], same: (a: T, b: T) => boolean = (a, b) => a === b): T[] =>
    values.filter((value, index) => values.findIndex((other) => same(other, value)) === index);
  return [...groups.values()].map(({ direction, otherId, edges }) => {
    const relations = unique(edges.map((edge) => plainWords(edge.relation)));
    // An edge has evidence when it names a file, a property or a time.
    const proves = (edge: ConnectionsEdge): boolean => !!(edge.evidence && (edge.evidence.sourceFile || edge.evidence.frontmatterKey || edge.evidence.timestamp));
    const lensOf = (list: ConnectionsEdge[]): string => unique(list.map((edge) => (LENS_LABELS as Record<string, string>)[edge.source] ?? edge.source)).join(", ");
    const blocks = relations.flatMap((relation) => {
      const mine = edges.filter((edge) => plainWords(edge.relation) === relation);
      const proven = mine.filter(proves), bare = mine.filter((edge) => !proves(edge));
      if (!proven.length) return [{ relations: [relation], files: [], stamps: [] } as EvidenceBlock];
      const files = new Map<string | null, string[]>();
      for (const edge of proven) {
        const found = edge.evidence!;
        const key = found.sourceFile || null;
        const properties = files.get(key) ?? [];
        if (found.frontmatterKey) properties.push(plainWords(found.frontmatterKey.replace(/^molbio[-_]/i, "")));
        files.set(key, properties);
      }
      const kept = [...files].map(([file, properties]) => ({ file, properties: unique(properties) }))
        .filter((entry) => entry.file || entry.properties.length);
      const stamps = unique(proven.flatMap((edge) => edge.evidence?.timestamp
        ? [{ timestamp: edge.evidence.timestamp, actor: edge.evidence.actor }] : []),
        (a, b) => a.timestamp === b.timestamp && a.actor === b.actor);
      const block: EvidenceBlock = { relations: [relation], files: kept, stamps };
      // The same relation word on two edges, one with evidence and one without (two lenses that say the same thing): each says
      // which lens it is, so the edge without evidence keeps its "(no evidence)".
      if (!bare.length) return [block];
      return [{ ...block, by: lensOf(proven) }, { relations: [relation], files: [], stamps: [], by: lensOf(bare) }];
    });
    const evidence: EvidenceBlock[] = [];
    for (const block of blocks) {
      const same = (other: EvidenceBlock): boolean => JSON.stringify([other.files, other.stamps, other.by]) === JSON.stringify([block.files, block.stamps, block.by]);
      const twin = evidence.find(same);
      if (twin) twin.relations.push(...block.relations);
      else evidence.push(block);
    }
    return { direction, otherId, relations, evidence };
  });
}

/** The offset of the clock a time was shown on, "UTC-08:00": the person's own clock, in a form that tells two instants apart. */
export function utcOffsetLabel(when: Date): string {
  const minutes = -when.getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** the time lines of one inspector relation block: each exact instant and actor once, in the person's local time (to the
 *  second). Two different instants that read the same are told apart: by the UTC offset where the clock differs (the hour
 *  it falls back), by milliseconds where they differ only inside a second. */
export function evidenceTimeLines(
  stamps: ReadonlyArray<{ timestamp: string; actor?: string }>,
  format: (when: Date) => string = localDateTime,
  offsetOf: (when: Date) => string = utcOffsetLabel,
): Array<{ text: string; actor?: string }> {
  type Line = { text: string; actor?: string; offset: string; ms: string };
  const seen = new Set<string>();
  const lines: Line[] = [];
  for (const stamp of stamps) {
    const when = new Date(stamp.timestamp);
    const valid = !Number.isNaN(when.getTime());
    const key = `${valid ? when.getTime() : stamp.timestamp}\u0000${stamp.actor ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push({
      text: valid ? format(when) : stamp.timestamp, actor: stamp.actor,
      offset: valid ? offsetOf(when) : "", ms: valid ? String(when.getMilliseconds()).padStart(3, "0") : "",
    });
  }
  const groups = (keyOf: (line: Line) => string): Map<string, Line[]> => {
    const map = new Map<string, Line[]>();
    for (const line of lines) map.set(keyOf(line), [...(map.get(keyOf(line)) ?? []), line]);
    return map;
  };
  const read = (line: Line): string => `${line.text}\u0000${line.actor ?? ""}`;
  const alike = groups(read);
  const showOffset = (line: Line): boolean => {
    const same = alike.get(read(line)) ?? [];
    return same.length > 1 && new Set(same.map((other) => other.offset)).size > 1;
  };
  const withOffset = (line: Line): string => `${read(line)}\u0000${showOffset(line) ? line.offset : ""}`;
  const stillAlike = groups(withOffset);
  return lines.map((line) => ({
    text: `${line.text}${line.ms && (stillAlike.get(withOffset(line))?.length ?? 0) > 1 ? `.${line.ms}` : ""}${showOffset(line) ? ` ${line.offset}` : ""}`,
    actor: line.actor,
  }));
}

/** the properties that name a note, in plain words: "Named in its parent notes" (the row's note holds them),
 *  "Named in this note's source note" (the inspected note holds them) or "Named in parent notes" (another file, linked beside). */
export function namedInWording(properties: readonly string[], holder: "other" | "self" | "file"): string {
  const list = properties.length > 1
    ? `${properties.slice(0, -1).join(", ")} and ${properties[properties.length - 1]}`
    : properties[0] ?? "";
  const owner = holder === "other" ? "its " : holder === "self" ? "this note's " : "";
  return `Named in ${owner}${list}`;
}

export function plainWords(key: string): string {
  return key.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

export function drawnLines<E>(edges: readonly E[], ends: (edge: E) => readonly [string, string]): E[] {
  const lines = new Map<string, E>();
  for (const edge of edges) {
    const [a, b] = ends(edge);
    if (a !== b) lines.set(a < b ? `${a}\n${b}` : `${b}\n${a}`, edge);
  }
  return [...lines.values()];
}

function countOf(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

/** "20 edges (38 links)": the lines drawn, then the links when more. */
function edgesText(lines: number, links: number): string {
  return links > lines ? `${countOf(lines, "edge")} (${countOf(links, "link")})` : countOf(lines, "edge");
}

/**
 * Format a 0..1 cosine score as a 2-decimal fixed string with a
 * leading separator, e.g. `0.84`. SC scores can dip below 0 in edge cases
 * (vector orientation); we clamp to [0, 1] for display.
 */
function formatScore(score: number): string {
  if (!Number.isFinite(score)) return "—";
  const clamped = Math.max(0, Math.min(1, score));
  return clamped.toFixed(2);
}

/** Compact node-count label for a lens chip. Folds large slices to "99+". */
function formatChipCount(count: number): string {
  if (count <= 0) return "0";
  if (count >= 100) return "99+";
  return String(count);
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

function prettifyPath(path: string): string {
  if (path.length <= 48) return path;
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return path;
  const file = segments[segments.length - 1];
  const dir = segments[segments.length - 2];
  return `${dir} / ${file}`;
}

/**
 * What each of several same-titled notes shows as its place: the short form of its path, and where two would read alike
 * (the same last folder and name under different parents) the folders are added one at a time until they differ.
 */
export function pathLabels(paths: readonly string[]): Map<string, string> {
  const labels = new Map(paths.map((path) => [path, prettifyPath(path)] as const));
  const seen = new Map<string, number>();
  for (const label of labels.values()) seen.set(label, (seen.get(label) ?? 0) + 1);
  const alike = paths.filter((path) => (seen.get(labels.get(path) ?? "") ?? 0) > 1);
  if (alike.length < 2) return labels;
  const others = new Set(paths.filter((path) => !alike.includes(path)).map((path) => labels.get(path) ?? ""));
  const parts = alike.map((path) => path.split("/").filter(Boolean));
  for (let depth = 3; ; depth++) {
    const tails = parts.map((segments) => segments.slice(-depth).join(" / "));
    if ((new Set(tails).size === tails.length && !tails.some((tail) => others.has(tail))) || parts.every((segments) => segments.length <= depth)) {
      alike.forEach((path, index) => labels.set(path, tails[index]));
      return labels;
    }
  }
}

function hashRole(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return hash | 0;
}

function hashSeed(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// Re-export view types for downstream importers (modal harnesses, tests).
export type { ConnectionsLens, ConnectionsNode, ConnectionsEdge, NotebookConnectionsView };
