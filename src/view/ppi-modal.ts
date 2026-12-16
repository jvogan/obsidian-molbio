/**
 * ppi-modal.ts — interactive viewer for STRING-DB protein-protein
 * interaction networks.
 *
 * Wraps the pure engine in `src/protein/ppi.ts` plus the reusable force
 * simulation `ForceLayout` from `src/notebook-graph-live.ts` in a canvas-driven
 * Obsidian Modal. Search input + species dropdown + score slider drive the
 * STRING fetch; results are rendered as a force-directed graph with hover
 * cards, drag-to-pin, click-to-act, and a score-strength legend.
 *
 * Calm-UI guarantees:
 *   - Fixed modal size; no width/height jumps as the simulation settles.
 *   - 30 invisible warmup ticks before the first paint, so the explode-then-
 *     settle artefact is never shown.
 *   - Eased fade-in on the canvas after warmup completes.
 *   - Animation auto-stops once the engine reports converged for 30 frames;
 *     pointer events resume the loop.
 *   - Pending fetch can be aborted by closing the modal.
 */
import { reportViewFailure } from "./view-action";
import { App, TFile, setIcon } from "obsidian";
import { notify } from "../util/notify";
import {
  fetchPpiNetwork,
  type PpiNetwork,
  type PpiNode,
  type PpiEdge,
  type PpiQueryInput,
  type PpiScoreBreakdown,
} from "../protein/ppi";
import { obsidianProteinHttp } from "../protein/obsidian-transport";
import {
  ForceLayout,
  type LiveNode,
  type PositionSnapshot,
  type NotebookGraphNode,
} from "../notebook-graph-live";
import { prefersReducedMotion, rafDebounce } from "./ui-utils";
import {
  FADE_IN_MS,
  STABLE_FRAMES_NEEDED,
  STABILITY_THRESHOLD,
  warmForceLayoutForInitialFit,
  warmForceLayoutForInitialFitInSlices,
} from "./force-layout-defaults";
import { MolBioModal } from "./molbio-modal";
import {
  computeEdgeStyle,
  computeScoreRange,
  pickEdgeGradient,
  type EdgeGradientStops,
  type ScoreRange,
} from "./ppi-edge-style";
import { computeReadableGraphFit } from "./graph-camera-fit";
import { canvasFont, invalidateCanvasFont } from "./canvas-font";
import {
  isPopoverInteractive,
  setCanvasFade,
  setCanvasPointer,
  setHoverCardVisible,
  setPopoverInteractive,
} from "./graph-surface-state";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for layout persistence
// ────────────────────────────────────────────────────────────────────────────

/**
 * Minimal plugin shape the modal needs in order to persist its viewer state
 * (last-fetched identifier, species/score sliders, dragged node positions).
 * Defined locally to avoid pulling main.ts into this view module.
 *
 * Mirrors the NotebookGraphModalPlugin pattern.
 */
export interface PpiModalPlugin {
  settings: {
    ppiViewerState?: PersistedPpiViewerState;
  };
  saveSettings: () => Promise<void>;
}

/**
 * Persistent snapshot of the PPI viewer. Sparse: only manually-pinned node
 * positions are recorded. The `networkCacheKey` is a hash over (identifier,
 * species, requiredScore) — when those query inputs change, we still pre-fill
 * the controls so the user can recall their last query, but we deliberately
 * do not restore positions onto a different node set.
 */
export interface PersistedPpiViewerState {
  identifier: string;
  species: number;
  requiredScore: number;
  positions: Record<string, { x: number; y: number; fixed: boolean }>;
  networkCacheKey?: string;
  version: 1;
  savedAt: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const NODE_RADIUS = 18;
const NODE_RADIUS_HOVER = 22;
const HOVER_HIT_PADDING = 6;
const GRAPH_DRAG_THRESHOLD_PX = 4;
let ppiCanvasLabelSequence = 0;

/** Duration (ms) of the accent ring drawn around a node when the user
 *  focuses it from the tab-traversable list. Calm-UI: long enough to register,
 *  short enough not to feel like a strobe. */
const LIST_HIGHLIGHT_MS = 600;

const DEFAULT_SPECIES = 9606;
const DEFAULT_REQUIRED_SCORE = 700;
const DEFAULT_LIMIT = 10;
const DEFAULT_SEED_IDENTIFIER = "TP53";

// Each species combines common name, binomial, and NCBI taxon id so the
// dropdown reads correctly to research scientists at a glance: "Human
// (H. sapiens, 9606)". Order biased toward the species we expect users to
// query most often (human first, then common model organisms).
const SPECIES_OPTIONS: ReadonlyArray<{ id: number; label: string }> = [
  { id: 9606, label: "Human (H. sapiens, 9606)" },
  { id: 10090, label: "Mouse (M. musculus, 10090)" },
  { id: 10116, label: "Rat (R. norvegicus, 10116)" },
  { id: 7227, label: "Drosophila (D. melanogaster, 7227)" },
  { id: 6239, label: "C. elegans (C. elegans, 6239)" },
  { id: 7955, label: "Zebrafish (D. rerio, 7955)" },
  { id: 4932, label: "Yeast (S. cerevisiae, 4932)" },
  { id: 562, label: "E. coli (E. coli, 562)" },
];

const FRONTMATTER_UNIPROT_KEYS = [
  "molbio-uniprot-accession",
  "uniprot_accession",
  "uniprot",
] as const;

// Edge gradient stops live in `./ppi-edge-style` so the pure helpers can be
// imported directly from the Node test runner without dragging in `obsidian`.

// Fallback fill for the protein nodes if the theme has no `--molbio-color-protein`.
const DEFAULT_PROTEIN_FILL_LIGHT = "#5b8def";
const DEFAULT_PROTEIN_FILL_DARK = "#7aa9f5";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export interface PpiModalOptions {
  /** Seed identifier (UniProt accession or gene symbol) to pre-fill on open. */
  seedIdentifier?: string;
  /** Species to pre-select on open. Defaults to 9606 (Human). */
  species?: number;
}

interface ResolvedThemeColors {
  proteinFill: string;
  text: string;
  textMuted: string;
  stroke: string;
  panelBg: string;
  /** Gradient stops to use for edge-strength shading on this theme. */
  edgeGradient: EdgeGradientStops;
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Bootstrap entry point, wired into main.ts as a command.
 *
 * Command id: `open-ppi-network`
 * Command name: `Visualize: Protein interaction network`
 *
 * If `opts.seedIdentifier` is omitted, the modal inspects the active note's
 * frontmatter for `molbio-uniprot-accession` / `uniprot_accession` / `uniprot`
 * and uses that. Otherwise it falls back to TP53 as a sensible demo seed.
 *
 * `plugin` is optional so test rigs and external callers don't have to fake
 * a plugin shell — the modal degrades gracefully to in-memory state (i.e.
 * no persistence) when the reference is absent. When a saved snapshot exists
 * for the resolved identifier/species/score, the modal pre-fills inputs and,
 * if the cache key matches, restores dragged positions instead of running
 * a fresh force simulation.
 */
export function openPpiModal(
  app: App,
  plugin?: PpiModalPlugin | null,
  opts: PpiModalOptions = {},
): void {
  const seed = opts.seedIdentifier ?? deriveSeedFromActiveNote(app) ?? DEFAULT_SEED_IDENTIFIER;
  const species = opts.species ?? DEFAULT_SPECIES;
  new PpiModal(app, { seedIdentifier: seed, species }, plugin ?? null).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class PpiModal extends MolBioModal {
  private readonly initialSeed: string;
  private readonly initialSpecies: number;
  private readonly initialRequiredScore: number;
  private readonly plugin: PpiModalPlugin | null;
  /**
   * True when the modal restored dragged-node positions from settings before
   * the first paint. Used to skip the warmup ticks (which would re-disturb
   * the curated positions and break the calm-UI promise).
   */
  private restoredFromSnapshot = false;
  /** Cache key matching the persisted snapshot, if any. Compared against the
   * active query before restoring positions; mismatches mean we still pre-fill
   * the controls but treat the next fetch as a fresh layout. */
  private savedCacheKey: string | null = null;
  /** Sparse positions read from settings; consumed once a fetch arrives whose
   * cache key matches. Keyed by stringId. */
  private savedPositions: Record<string, { x: number; y: number; fixed: boolean }> = {};

  // Header inputs.
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private identifierInput!: HTMLInputElement;
  private speciesSelect!: HTMLSelectElement;
  private scoreSlider!: HTMLInputElement;
  private scoreValueEl!: HTMLSpanElement;
  private fetchBtn!: HTMLButtonElement;
  private cancelBtn: HTMLButtonElement | null = null;
  private statusEl!: HTMLDivElement;

  // Body.
  private bodyEl!: HTMLDivElement;
  private canvasWrapEl: HTMLDivElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  /** Off-screen accessible name for the canvas (aria-labelledby target). An
   *  aria-label on the canvas renders as an Obsidian hover tooltip. */
  private canvasLabelEl: HTMLSpanElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private menuEl: HTMLDivElement | null = null;
  private legendEl: HTMLDivElement | null = null;
  private emptyStateEl: HTMLDivElement | null = null;
  private spinnerEl: HTMLDivElement | null = null;
  /** list-panel state + DOM. The panel mounts onto the canvas wrap
   *  and overlays from the right; only meaningful once a network is loaded. */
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
   * Visually-hidden screen-reader announcement region. The user-visible
   * `statusEl` already has aria-live, but it doubles as a status text label
   * that mixes localised "Fetching from STRING-DB…" copy with sticky meta
   * ("3 warnings"). Keeping the SR region separate gives us a single, clean
   * channel for canonical AT messages without re-routing the visible status.
   */
  private srRegionEl: HTMLDivElement | null = null;
  private lastSrAnnouncement = "";

  // Network state.
  private layout: ForceLayout | null = null;
  private currentNetwork: PpiNetwork | null = null;
  // Map node id (stringId) → PpiNode for hover/click detail look-up.
  private readonly nodeDetail = new Map<string, PpiNode>();
  // Map canonical edge key → PpiEdge for hover (edges aren't directly
  // clickable).
  private readonly edgeBySource = new Map<string, PpiEdge>();
  /** Dynamic min/max combined score across the current network's edges, used
   *  to spread the WEAK ↔ STRONG gradient onto the actual returned range
   *  instead of mapping straight off [0,1]. Recomputed each `applyNetwork()`. */
  private edgeScoreRange: ScoreRange = { min: 0, max: 1 };
  private abortCtl: AbortController | null = null;
  private fetchSeq = 0; // bumped on every fetch so stale responses are ignored.

  // Camera state.
  private cameraX = 0;
  private cameraY = 0;
  private cameraScale = 1.0;
  /** Re-fit the camera every frame while the layout is still settling after
   *  the warmup, so outer nodes that converge late do not leave the network
   *  as a small cluster. Cleared when the loop stops or the user moves the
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

  // Animation loop state.
  private rafId: number | null = null;
  private staticPaintRafId: number | null = null;
  private lastFrameTime = 0;
  private firstPaintAt = 0;
  private stableStreak = 0;

  // Theme.
  private themeColors: ResolvedThemeColors | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;

  // Route all canvas + document + header
  // listeners through an AbortController so onClose() tears them down in one
  // shot. Without this, closing the modal mid-interaction could leave the
  // canvas / document's references alive in listener closures, defeating GC.
  // (Distinct from the per-fetch `abortCtl`.)
  private canvasAbort: AbortController | null = null;

  constructor(
    app: App,
    opts: PpiModalOptions,
    plugin: PpiModalPlugin | null = null,
  ) {
    super(app, { title: "Protein interaction network" });
    this.plugin = plugin;
    // Hydrate from settings BEFORE resolving the initial controls so the saved
    // identifier/species/score win over the active-note seed when present.
    this.restoreFromSettings();
    const seedFromOpts = (opts.seedIdentifier ?? "").trim();
    const savedIdentifier =
      this.plugin?.settings?.ppiViewerState?.identifier?.trim() ?? "";
    this.initialSeed =
      seedFromOpts || savedIdentifier || DEFAULT_SEED_IDENTIFIER;
    const savedSpecies = this.plugin?.settings?.ppiViewerState?.species;
    this.initialSpecies =
      opts.species ?? (typeof savedSpecies === "number" ? savedSpecies : DEFAULT_SPECIES);
    const savedScore = this.plugin?.settings?.ppiViewerState?.requiredScore;
    this.initialRequiredScore =
      typeof savedScore === "number" ? savedScore : DEFAULT_REQUIRED_SCORE;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-ppi-modal");
    this.rootEl = contentEl.createDiv({ cls: "molbio-ppi-root" });

    // Mount the SR live region as the very first child so AT users hear fetch
    // status before any canvas chrome.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-offscreen-live-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    this.renderHeader();
    this.renderBody();
    this.renderLegend();
    this.attachInteractions();

    this.identifierInput.value = this.initialSeed;
    this.speciesSelect.value = String(this.initialSpecies);
    this.scoreSlider.value = String(this.initialRequiredScore);
    this.scoreValueEl.setText(String(this.initialRequiredScore));
    this.renderEmptyState([]);

    // Focus the identifier input so the user can immediately edit the seed.
    // Defer past Obsidian's modal layout so focus doesn't fight a layout pass.
    const input = this.identifierInput;
    queueMicrotask(() => {
      input.focus({ preventScroll: true });
      // Place the caret at the end so a quick edit doesn't blow away the seed.
      const len = input.value.length;
      try { input.setSelectionRange(len, len); } catch { /* unsupported */ }
    });

    // Mod+L toggles the tab-traversable node list.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });
  }

  onClose(): void {
    super.onClose();
    // Abort canvas + document + header listeners first so
    // subsequent teardown can't race with a pointer event still in flight.
    // (Also supersedes the previous explicit document.removeEventListener.)
    this.canvasAbort?.abort();
    this.canvasAbort = null;
    // Persist viewer state *before* tearing down the simulation so the engine
    // still has live node positions to read.
    void this.persistToSettings();
    this.cancelInFlight();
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
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM construction
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-ppi-header" });
    this.headerEl = header;

    // Row 1: identifier + species.
    const queryRow = header.createDiv({ cls: "molbio-ppi-row" });

    const idLabel = queryRow.createEl("label", { cls: "molbio-ppi-field" });
    idLabel.createSpan({ text: "Identifier", cls: "molbio-ppi-label" });
    this.identifierInput = idLabel.createEl("input", {
      cls: "molbio-ppi-input",
      attr: {
        type: "text",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        placeholder: "TP53, BRCA1, EGFR, P04637…",
        "aria-label": "Protein identifier (UniProt accession or gene symbol)",
      },
    });
    // Mod+Enter from anywhere in the form submits the fetch. Plain Enter is
    // already wired on the identifier input below; Mod+Enter is the canonical
    // "submit form" gesture on the Mac and matches Obsidian's editor parity.
    this.identifierInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.runFetch();
      }
    });

    const speciesLabel = queryRow.createEl("label", { cls: "molbio-ppi-field" });
    speciesLabel.createSpan({ text: "Species", cls: "molbio-ppi-label" });
    this.speciesSelect = speciesLabel.createEl("select", {
      cls: "molbio-ppi-select",
      attr: { "aria-label": "Species (NCBI taxon ID)" },
    });
    for (const opt of SPECIES_OPTIONS) {
      const o = this.speciesSelect.createEl("option", {
        value: String(opt.id),
        text: opt.label,
      });
      if (opt.id === this.initialSpecies) o.selected = true;
    }

    // Row 2: score slider + fetch button.
    const controlRow = header.createDiv({ cls: "molbio-ppi-row" });

    const scoreLabel = controlRow.createEl("label", { cls: "molbio-ppi-field molbio-ppi-field-grow" });
    const scoreHead = scoreLabel.createDiv({ cls: "molbio-ppi-slider-head" });
    scoreHead.createSpan({ text: "Required score", cls: "molbio-ppi-label" });
    this.scoreValueEl = scoreHead.createSpan({ cls: "molbio-ppi-slider-value" });
    // The slider value text doubles as a confidence-band annotation so users
    // intuit "what does 700 mean" without consulting STRING docs. Bands match
    // STRING-DB's published thresholds: ≥900 highest, 700–899 high, 400–699
    // medium, <400 low.
    this.scoreValueEl.setText(`${DEFAULT_REQUIRED_SCORE} · ${scoreBandLabel(DEFAULT_REQUIRED_SCORE)}`);

    this.scoreSlider = scoreLabel.createEl("input", {
      cls: "molbio-ppi-slider",
      attr: {
        type: "range",
        min: "0",
        max: "1000",
        step: "10",
        value: String(DEFAULT_REQUIRED_SCORE),
        "aria-label": "Minimum STRING combined score (0–1000): 700 = high confidence",
        // SR users hear "700, high" rather than the raw 700.
        "aria-valuetext": `${DEFAULT_REQUIRED_SCORE}, ${scoreBandLabel(DEFAULT_REQUIRED_SCORE)} confidence`,
        title: "Minimum STRING combined score — higher = fewer, stronger edges",
      },
    });
    this.scoreSlider.addEventListener("input", () => {
      const v = Number.parseInt(this.scoreSlider.value, 10) || 0;
      this.scoreValueEl.setText(`${v} · ${scoreBandLabel(v)}`);
      // keep aria-valuetext in sync with the visible readout.
      this.scoreSlider.setAttribute("aria-valuetext", `${v}, ${scoreBandLabel(v)} confidence`);
    });

    this.fetchBtn = controlRow.createEl("button", {
      text: "Fetch network",
      cls: "mod-cta molbio-ppi-fetch-btn",
      attr: { type: "button" },
    });
    this.fetchBtn.addEventListener("click", () => {
      void this.runFetch();
    });

    // List-nodes toggle. Tab-traversable jump-table for keyboard /
    // SR users; the count badge updates after each successful fetch.
    const listToggle = controlRow.createEl("button", {
      cls: "molbio-chip molbio-graph-list-toggle",
      attr: {
        type: "button",
        title: "Toggle a tab-traversable list of every node (Ctrl+L / Cmd+L)",
        "aria-label": "Toggle node list",
        "aria-expanded": "false",
        "aria-controls": "molbio-ppi-list-panel",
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

    // Reset chip — clears any saved viewer state and re-runs the fetch +
    // simulation from a clean slate. Uses the same `.molbio-chip` styling as
    // the notebook-graph reset button so we don't need new CSS.
    const reset = controlRow.createEl("button", {
      text: "Reset",
      cls: "molbio-chip molbio-ppi-reset",
      attr: {
        type: "button",
        title: "Discard saved positions and re-run the simulation",
        "aria-label": "Reset PPI viewer state",
      },
    });
    reset.addEventListener("click", () => this.resetState());
    this.resetBtnEl = reset;

    // Status / warning row.
    this.statusEl = header.createDiv({
      cls: "molbio-ppi-status",
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  private renderBody(): void {
    this.bodyEl = this.rootEl.createDiv({ cls: "molbio-ppi-body" });

    const wrap = this.bodyEl.createDiv({ cls: "molbio-ppi-canvas-wrap" });
    this.canvasWrapEl = wrap;

    const label = wrap.createSpan({ cls: "molbio-sr-only" });
    label.id = `molbio-ppi-canvas-label-${++ppiCanvasLabelSequence}`;
    this.canvasLabelEl = label;
    const canvas = wrap.createEl("canvas", { cls: "molbio-ppi-canvas" });
    this.canvasEl = canvas;
    // Tab-focusable for keyboard parity with notebook-graph + connections-
    // center; role="img" plus aria-labelledby makes the accessible name
    // reliably announce without triggering Obsidian's aria-label hover tooltip
    // over the graph (the list panel remains the keyboard entry point).
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", label.id);
    // Initial empty-state name; refreshed once a network arrives.
    this.refreshCanvasAriaLabel();

    const overlay = wrap.createDiv({
      cls: "molbio-ppi-overlay",
      attr: { "aria-hidden": "true" },
    });

    const hoverCard = overlay.createDiv({
      cls: "molbio-ppi-hover-card molbio-popover-fade",
      attr: { role: "tooltip" },
    });
    this.hoverCardEl = hoverCard;

    const menu = overlay.createDiv({
      cls: "molbio-ppi-menu molbio-popover-fade",
      attr: { role: "menu" },
    });
    this.menuEl = menu;

    const spinner = wrap.createDiv({
      cls: "molbio-ppi-spinner",
      attr: { role: "status", "aria-label": "Loading interaction network" },
    });
    spinner.hide();
    spinner.createDiv({ cls: "molbio-ppi-spinner-ring" });
    spinner.createSpan({ text: "Fetching from STRING…", cls: "molbio-ppi-spinner-text" });
    // Visible Cancel button alongside the spinner so users can abort a
    // 5-30s STRING fetch without closing the entire modal. Inherits the same
    // `.molbio-chip` styling pattern the Reset chip uses — secondary, not
    // destructive. Hidden whenever the spinner is hidden (see setLoading).
    const cancelBtn = spinner.createEl("button", {
      cls: "molbio-chip molbio-ppi-cancel-btn",
      text: "Cancel",
      attr: {
        type: "button",
        tabindex: "-1",
        title: "Abort the in-flight STRING-DB request",
        "aria-label": "Cancel STRING-DB fetch",
        "aria-hidden": "true",
      },
    });
    cancelBtn.disabled = true;
    cancelBtn.addEventListener("click", () => this.onCancelClicked());
    this.cancelBtn = cancelBtn;
    this.spinnerEl = spinner;

    // tab-traversable list panel mounted as a sibling overlay.
    this.renderListPanel(wrap);
  }

  /**
   * build the (hidden) list-panel overlay. Layout: a right-anchored
   * sliding panel with search input, sort select, and a tabbable `<ul>` of
   * node buttons. Calm UI: 180ms ease-out slide; instant under reduced motion.
   */
  private renderListPanel(parent: HTMLElement): void {
    const panel = parent.createDiv({
      cls: "molbio-graph-list-panel",
      attr: {
        id: "molbio-ppi-list-panel",
        role: "region",
        "aria-label": "Node list",
        "aria-hidden": "true",
      },
    });
    panel.classList.add("is-collapsed");
    this.listPanelEl = panel;

    const head = panel.createDiv({ cls: "molbio-graph-list-panel-head" });
    head.createEl("strong", {
      text: "All proteins",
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
        placeholder: "Filter proteins…",
        "aria-label": "Filter proteins by name",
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
      { value: "role", label: "Species / role" },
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

  /**
   * rebuild the list `<ul>` body from the active network. Cheap to
   * call: O(n log n) over the visible-node set, never inside the rAF loop.
   */
  private refreshListItems(): void {
    const items = this.listItemsEl;
    if (!items) return;
    items.empty();
    const network = this.currentNetwork;
    if (!network || network.nodes.length === 0) {
      items.createEl("li", {
        cls: "molbio-graph-list-panel-empty",
        text: "No network loaded.",
      });
      return;
    }
    const query = this.listSearchQuery.trim().toLowerCase();
    const degreeById = this.computeNodeDegrees();
    const filtered: Array<{ node: PpiNode; degree: number }> = [];
    for (const node of network.nodes) {
      const label = (node.preferredName || node.stringId).toLowerCase();
      if (query && !label.includes(query)) continue;
      filtered.push({ node, degree: degreeById.get(node.stringId) ?? 0 });
    }
    filtered.sort((a, b) => {
      const aLabel = a.node.preferredName || a.node.stringId;
      const bLabel = b.node.preferredName || b.node.stringId;
      switch (this.listSortBy) {
        case "degree":
          return b.degree - a.degree || aLabel.localeCompare(bLabel);
        case "role": {
          const aR = String(a.node.species ?? "");
          const bR = String(b.node.species ?? "");
          const r = aR.localeCompare(bR);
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
          ? `No proteins match "${this.listSearchQuery}"`
          : "No proteins to show.",
      });
      return;
    }
    const colors = this.colorPalette();
    for (const entry of filtered) {
      const li = items.createEl("li", { cls: "molbio-graph-list-panel-item" });
      const label = entry.node.preferredName || entry.node.stringId;
      const speciesLabel = entry.node.species ? `taxon ${entry.node.species}` : "protein";
      const btn = li.createEl("button", {
        cls: "molbio-graph-list-panel-btn",
        attr: {
          type: "button",
          tabindex: "0",
          "aria-label":
            `${label}, ${speciesLabel}, ${entry.degree} interaction${entry.degree === 1 ? "" : "s"}`,
        },
      });
      const dot = btn.createSpan({ cls: "molbio-graph-list-panel-dot" });
      dot.style.backgroundColor = colors.proteinFill;
      const text = btn.createSpan({ cls: "molbio-graph-list-panel-text" });
      text.createSpan({ text: label, cls: "molbio-graph-list-panel-label" });
      text.createSpan({
        text: `${speciesLabel} · ${entry.degree} edge${entry.degree === 1 ? "" : "s"}`,
        cls: "molbio-graph-list-panel-sub",
      });
      btn.addEventListener("click", () => this.focusNodeFromList(entry.node.stringId));
      btn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.focusNodeFromList(entry.node.stringId);
        }
      });
    }
  }

  /** degree count over the loaded edge set (no filter for PPI). */
  private computeNodeDegrees(): Map<string, number> {
    const degrees = new Map<string, number>();
    const network = this.currentNetwork;
    if (!network) return degrees;
    for (const node of network.nodes) degrees.set(node.stringId, 0);
    for (const edge of network.edges) {
      degrees.set(edge.fromStringId, (degrees.get(edge.fromStringId) ?? 0) + 1);
      degrees.set(edge.toStringId, (degrees.get(edge.toStringId) ?? 0) + 1);
    }
    return degrees;
  }

  /** keep the toggle's count badge in sync with the active network. */
  private refreshListToggleLabel(): void {
    if (!this.listToggleBtnEl) return;
    const labelEl = this.listToggleBtnEl.querySelector<HTMLSpanElement>(
      ".molbio-graph-list-toggle-label",
    );
    if (!labelEl) return;
    const count = this.currentNetwork?.nodes.length ?? 0;
    labelEl.setText(`Nodes (${count})`);
  }

  /**
   * react to a list selection by centring the camera on the chosen
   * node, flashing an accent ring, and announcing the focus to assistive tech.
   */
  private focusNodeFromList(nodeId: string): void {
    const layout = this.layout;
    if (!layout) return;
    const live = layout.getNode(nodeId);
    if (!live) return;
    const wrap = this.canvasWrapEl;
    if (wrap) {
      // Raise the zoom before centring: the camera offset is in scaled units,
      // so centring first would place the node off-centre after the zoom.
      this.autoFitUntilSettled = false;
      if (this.cameraScale < 0.6) this.cameraScale = 0.95;
      this.cameraX = live.x * this.cameraScale;
      this.cameraY = live.y * this.cameraScale;
    }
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
    const detail = this.nodeDetail.get(nodeId);
    const title = detail?.preferredName || nodeId;
    const degree = this.computeNodeDegrees().get(nodeId) ?? 0;
    this.announce(
      `Focused on ${title}. Role: protein. ${degree} connection${degree === 1 ? "" : "s"}.`,
    );
    this.requestPaint();
    this.setListPanelOpen(false);
  }

  private renderLegend(): void {
    const legend = this.rootEl.createDiv({
      cls: "molbio-ppi-legend",
      attr: { role: "note" },
    });
    legend.createSpan({
      text: "Edge strength:",
      cls: "molbio-ppi-legend-label",
    });
    const bar = legend.createDiv({ cls: "molbio-ppi-legend-bar" });
    bar.createSpan({ text: "weak", cls: "molbio-ppi-legend-end" });
    bar.createDiv({ cls: "molbio-ppi-legend-gradient" });
    bar.createSpan({ text: "strong", cls: "molbio-ppi-legend-end" });
    legend.createSpan({
      text: "Drag a node to pin · click for actions · wheel to zoom",
      cls: "molbio-ppi-legend-hint",
    });
    this.legendEl = legend;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Fetch lifecycle
  // ──────────────────────────────────────────────────────────────────────

  private cancelInFlight(): void {
    if (this.abortCtl) {
      this.abortCtl.abort();
      this.abortCtl = null;
    }
  }

  /** User-initiated cancel via the visible Cancel button. Aborts the
   * in-flight STRING request and surfaces a calm cue so the spinner doesn't
   * vanish without explanation. */
  private onCancelClicked(): void {
    if (!this.abortCtl) return;
    this.cancelInFlight();
    this.setLoading(false);
    this.fetchBtn.disabled = false;
    const msg = "Cancelled. Pick a new query or close.";
    this.statusEl.setText(msg);
    this.statusEl.removeClass("is-error");
    this.announce(msg);
  }

  /** Push a message to the visually-hidden SR live region. */
  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    if (message === this.lastSrAnnouncement) return;
    this.lastSrAnnouncement = message;
    this.srRegionEl.textContent = message;
  }

  /** Refresh the canvas' off-screen accessible name from current network state. */
  private refreshCanvasAriaLabel(): void {
    if (!this.canvasLabelEl) return;
    const network = this.currentNetwork;
    this.canvasLabelEl.textContent = !network || network.nodes.length === 0
      ? "Protein interaction force-directed graph (no network loaded yet). Use the fetch form to load interactions."
      : `Protein interaction force-directed graph: ${network.nodes.length} ${network.nodes.length === 1 ? "node" : "nodes"}, ${network.edges.length} ${network.edges.length === 1 ? "edge" : "edges"}.`;
  }

  private async runFetch(): Promise<void> {
    const identifier = this.identifierInput.value.trim();
    if (!identifier) {
      const msg = "Enter a UniProt accession or gene symbol to fetch a network.";
      this.statusEl.setText(msg);
      this.statusEl.removeClass("is-error");
      this.announce(msg);
      return;
    }
    const species = Number.parseInt(this.speciesSelect.value, 10) || DEFAULT_SPECIES;
    const requiredScore = Number.parseInt(this.scoreSlider.value, 10) || DEFAULT_REQUIRED_SCORE;
    const query: PpiQueryInput = {
      identifier,
      species,
      requiredScore,
      limit: DEFAULT_LIMIT,
      networkType: "functional",
    };

    this.cancelInFlight();
    const ctl = new AbortController();
    this.abortCtl = ctl;
    const seq = ++this.fetchSeq;

    this.setLoading(true);
    this.fetchBtn.disabled = true;
    this.statusEl.setText("Fetching from STRING-DB…");
    this.statusEl.removeClass("is-error");
    this.announce(`Fetching protein interaction network for ${identifier}.`);
    this.dismissMenu();

    try {
      const network = await fetchPpiNetwork(query, obsidianProteinHttp, ctl.signal);
      // Stale-response guard: only the most recent request renders.
      if (seq !== this.fetchSeq) return;
      this.applyNetwork(network);
    } catch (err) {
      if (seq !== this.fetchSeq) return;
      const message = err instanceof Error ? err.message : String(err);
      if (ctl.signal.aborted || /aborted/i.test(message)) {
        // Quiet abort; intentional UI cancel.
        return;
      }
      this.statusEl.setText(`STRING request failed: ${message}`);
      this.statusEl.addClass("is-error");
      this.announce(`STRING request failed: ${message}`);
      this.stopAnimation();
      this.layout = null;
      this.renderEmptyState([
        "Could not reach STRING-DB.",
        "Check your network connection and try again.",
      ]);
      this.refreshCanvasAriaLabel();
    } finally {
      if (seq === this.fetchSeq) {
        this.setLoading(false);
        this.fetchBtn.disabled = false;
        if (this.abortCtl === ctl) this.abortCtl = null;
      }
    }
  }

  private setLoading(loading: boolean): void {
    if (!this.spinnerEl) return;
    this.spinnerEl.style.display = loading ? "" : "none";
    if (this.canvasEl) {
      this.canvasEl.style.opacity = loading ? "0.25" : this.canvasEl.style.opacity;
    }
    // Keep the Cancel button focusable + clickable only while fetching.
    if (this.cancelBtn) {
      this.cancelBtn.disabled = !loading;
      this.cancelBtn.setAttribute("aria-hidden", loading ? "false" : "true");
      this.cancelBtn.tabIndex = loading ? 0 : -1;
    }
  }

  private applyNetwork(network: PpiNetwork): void {
    this.currentNetwork = network;
    this.nodeDetail.clear();
    this.edgeBySource.clear();
    this.dismissMenu();
    this.clearHover();

    if (network.nodes.length === 0) {
      const messages = network.warnings.length
        ? network.warnings
        : [`No interactions returned for "${network.query.identifier}".`];
      this.layout = null;
      this.renderEmptyState(messages);
      this.statusEl.setText(messages[0]);
      this.statusEl.removeClass("is-error");
      this.announce(messages[0]);
      this.refreshCanvasAriaLabel();
      return;
    }

    // Build a fresh layout. We deliberately do not reuse the previous one so
    // a new fetch starts with a clean ring layout instead of inheriting any
    // stale positions or pinned nodes from the prior network.
    const layout = new ForceLayout({
      springStrength: 0.05,
      springRestLength: 160,
      repulsion: 14000,
      centerStrength: 0.025,
      seed: 0xc0ffee ^ hashString(network.query.identifier),
    });
    const graphNodes: NotebookGraphNode[] = network.nodes.map((node) => ({
      id: node.stringId,
      path: "",
      title: node.preferredName || node.stringId,
      role: "protein",
      state: "active",
      tags: [],
      referencedOnly: false,
    }));
    layout.addNodes(graphNodes);
    layout.addEdges(
      network.edges.map((edge) => ({
        source: edge.fromStringId,
        target: edge.toStringId,
      })),
    );
    this.layout = layout;
    for (const node of network.nodes) {
      this.nodeDetail.set(node.stringId, node);
    }
    for (const edge of network.edges) {
      const key = canonicalEdgeKey(edge.fromStringId, edge.toStringId);
      this.edgeBySource.set(key, edge);
    }
    // spread the edge-strength gradient onto the actual returned
    // score range so the WEAK ↔ STRONG legend reads true. Without this every
    // edge sits in [requiredScore/1000, 1.0] and the canvas looks like one
    // beige color.
    this.edgeScoreRange = computeScoreRange(
      network.edges.map((e) => e.combinedScore),
    );

    // If the new fetch's cache key matches a saved snapshot, restore the
    // curated positions BEFORE the first paint — applySerializedLayout() must
    // run before tick() so the warmup-skip path can take over and the user
    // never sees the "explode then settle" artefact on a remembered network.
    this.restoredFromSnapshot = false;
    const cacheKey = computePpiCacheKey(network.query);
    if (
      this.savedCacheKey
      && this.savedCacheKey === cacheKey
      && Object.keys(this.savedPositions).length > 0
    ) {
      const positionEntries: Array<{ id: string; x: number; y: number; fixed: boolean }> = [];
      for (const [id, pos] of Object.entries(this.savedPositions)) {
        if (!pos || typeof pos !== "object") continue;
        const x = Number(pos.x);
        const y = Number(pos.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        positionEntries.push({ id, x, y, fixed: pos.fixed === true });
      }
      if (positionEntries.length) {
        layout.applySerializedLayout({
          version: 1,
          nodes: positionEntries,
        });
        this.restoredFromSnapshot = true;
      }
    }

    this.removeEmptyState();
    this.warmupAndPaint().catch(error => reportViewFailure("Draw interaction network", error));
    // refresh list-panel content + count badge for the new network.
    this.refreshListToggleLabel();
    this.refreshListItems();
    // Persist after every successful fetch so a subsequent open with the same
    // identifier/species/score restores the same network even if the user
    // forgot to drag anything.
    void this.persistToSettings();

    const warnPart = network.warnings.length
      ? ` · ${network.warnings.length} warning${network.warnings.length === 1 ? "" : "s"}`
      : "";
    this.statusEl.setText(
      `${network.nodes.length} node${network.nodes.length === 1 ? "" : "s"} · ` +
      `${network.edges.length} edge${network.edges.length === 1 ? "" : "s"}${warnPart}`,
    );
    this.statusEl.removeClass("is-error");
    this.refreshCanvasAriaLabel();
    this.announce(
      `Force-directed graph: ${network.nodes.length} ${network.nodes.length === 1 ? "node" : "nodes"}, ${network.edges.length} ${network.edges.length === 1 ? "edge" : "edges"}. Use Tab to traverse.`,
    );
  }

  private renderEmptyState(messages: readonly string[]): void {
    this.removeEmptyState();
    if (!this.canvasWrapEl) return;
    const wrap = this.canvasWrapEl.createDiv({ cls: "molbio-ppi-empty" });
    const icon = wrap.createDiv({ cls: "molbio-ppi-empty-icon" });
    setIcon(icon, "git-fork");
    wrap.createEl("p", {
      text: "No interaction network to show",
      cls: "molbio-ppi-empty-title",
    });
    const list = wrap.createEl("ul", { cls: "molbio-ppi-empty-list" });
    for (const msg of messages) {
      list.createEl("li", { text: msg });
    }

    // Suggest a handful of well-known seeds so a user staring at an empty
    // canvas has a concrete next action. Clicking a chip pre-fills the
    // identifier and triggers the same fetch path as Enter-on-input. The label
    // is aria-hidden because the chips themselves carry full aria-labels.
    const suggestionsHead = wrap.createEl("p", {
      text: "Try a popular seed:",
      cls: "molbio-ppi-empty-suggest-label",
    });
    suggestionsHead.setAttribute("aria-hidden", "true");
    const chipRow = wrap.createDiv({ cls: "molbio-ppi-empty-suggest-row" });
    const examples = ["TP53", "BRCA1", "EGFR", "MYC"] as const;
    for (const seed of examples) {
      const chip = chipRow.createEl("button", {
        text: seed,
        cls: "molbio-chip molbio-ppi-empty-suggest-chip",
        attr: {
          type: "button",
          "aria-label": `Fetch network for ${seed}`,
        },
      });
      chip.addEventListener("click", () => {
        if (!this.identifierInput) return;
        this.identifierInput.value = seed;
        void this.runFetch();
      });
    }

    this.emptyStateEl = wrap;
    if (this.canvasEl) setCanvasFade(this.canvasEl, "blank");
  }

  private removeEmptyState(): void {
    this.emptyStateEl?.remove();
    this.emptyStateEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Animation
  // ──────────────────────────────────────────────────────────────────────

  private async warmupAndPaint(): Promise<void> {
    if (!this.layout) return;
    const reduced = prefersReducedMotion();
    // Warmup invisibly so the user never sees the explode-then-settle artefact.
    // When the user prefers reduced motion, settle further (up to ~10s of
    // simulated physics, capped at convergence) so the very first paint shows
    // a stable layout instead of mid-settle motion.
    //
    // Skip the warmup loop entirely when a saved snapshot was applied:
    // positions are already curated and running ticks would re-disturb pinned
    // neighbours, breaking the calm-UI promise — and the eased fade-in would
    // visibly settle on top of the user's saved positions.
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
    this.stableStreak = 0;
    this.fitCameraToBounds();
    this.autoFitUntilSettled = !this.restoredFromSnapshot;
    this.lastFrameTime = performance.now();
    if (reduced || this.restoredFromSnapshot) {
      // Skip fade-in by parking firstPaintAt in the past so the opacity lerp
      // clamps to 1, and pre-load the converged streak so the animation loop
      // exits after a single frame (no visible settle).
      this.firstPaintAt = performance.now() - FADE_IN_MS - 1;
      this.stableStreak = STABLE_FRAMES_NEEDED;
      if (this.canvasEl) setCanvasFade(this.canvasEl, "shown");
    } else {
      this.firstPaintAt = 0;
      if (this.canvasEl) setCanvasFade(this.canvasEl, "default");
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
    if (!this.layout || !this.canvasEl) return;
    if (this.rafId !== null || this.staticPaintRafId !== null) return;
    this.staticPaintRafId = requestAnimationFrame(() => {
      this.staticPaintRafId = null;
      if (this.releaseDetachedCanvas()) return;
      if (!this.layout || !this.canvasEl) return;
      this.paint(this.layout.snapshot());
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
    if (!this.canvasEl || !this.layout) return;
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
      interactiveBusy ||
      highlightActive ||
      this.stableStreak < STABLE_FRAMES_NEEDED ||
      timestamp - this.firstPaintAt < FADE_IN_MS;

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
    const layout = this.layout;
    if (!canvas || !layout) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    this.ensureCanvasSize();
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;

    const colors = this.colorPalette();

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.translate(w / 2 - this.cameraX, h / 2 - this.cameraY);
    ctx.scale(this.cameraScale, this.cameraScale);

    const positionMap = new Map<string, PositionSnapshot>();
    for (const p of positions) positionMap.set(p.id, p);

    // Edges first. Color + width come from the same per-edge
    // `computeEdgeStyle()` helper so the WEAK ↔ STRONG legend's promise
    // is satisfied by two reinforcing signals (hue + thickness), spread
    // across the network's actual score range.
    const edgeRange = this.edgeScoreRange;
    const edgeGradient = colors.edgeGradient;
    for (const edge of layout.getEdges()) {
      const a = positionMap.get(edge.source);
      const b = positionMap.get(edge.target);
      if (!a || !b) continue;
      const key = canonicalEdgeKey(edge.source, edge.target);
      const detail = this.edgeBySource.get(key);
      const score = detail?.combinedScore ?? 0.5;
      const style = computeEdgeStyle(score, edgeRange, edgeGradient);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width / Math.max(this.cameraScale, 0.5);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // Nodes.
    const liveNodes = layout.getNodes();
    for (const node of liveNodes) {
      const pos = positionMap.get(node.id);
      if (!pos) continue;
      const isHover = this.hoverNodeId === node.id;
      const isDragging = this.draggingNodeId === node.id;
      this.drawNode(ctx, node, pos, isHover, isDragging, colors);
    }

    // list-focus highlight ring. Drawn after nodes so it sits on top.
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

    ctx.restore();

    // Smooth fade-in for the first ~220ms after warmup.
    const elapsedSinceFirst = performance.now() - this.firstPaintAt;
    const fade = this.firstPaintAt === 0
      ? 0
      : Math.min(1, elapsedSinceFirst / FADE_IN_MS);
    canvas.style.opacity = String(0.001 + 0.999 * fade);
  }

  private drawNode(
    ctx: CanvasRenderingContext2D,
    node: LiveNode,
    pos: PositionSnapshot,
    isHover: boolean,
    isDragging: boolean,
    colors: ResolvedThemeColors,
  ): void {
    const radius = isHover || isDragging ? NODE_RADIUS_HOVER : NODE_RADIUS;

    ctx.save();
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = colors.proteinFill;
    ctx.fill();
    ctx.lineWidth = (isDragging ? 3 : 2) / Math.max(this.cameraScale, 0.5);
    ctx.strokeStyle = colors.stroke;
    ctx.stroke();

    if (pos.fixed) {
      ctx.fillStyle = colors.text;
      ctx.beginPath();
      ctx.arc(pos.x + radius * 0.65, pos.y - radius * 0.65, 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Label drawn at constant screen-size by inverse-scaling the font.
    const labelScale = 1 / Math.max(this.cameraScale, 0.6);
    ctx.save();
    ctx.translate(pos.x, pos.y + radius + 4 * labelScale);
    ctx.scale(labelScale, labelScale);
    ctx.fillStyle = colors.text;
    ctx.font = canvasFont(ctx.canvas, 12);
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const detail = this.nodeDetail.get(node.id);
    const label = detail?.preferredName ?? node.data.title;
    ctx.fillText(truncate(label, 24), 0, 0);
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
    if (!this.layout) return;
    const bounds = this.layout.bounds();
    const wrap = this.canvasWrapEl;
    const w = wrap?.clientWidth ?? 800;
    const h = wrap?.clientHeight ?? 480;
    const fit = computeReadableGraphFit(bounds, { width: w, height: h }, {
      minScale: 0.3,
      maxScale: 1.6,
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
    if (!this.layout) return null;
    const world = this.screenToWorld(clientX, clientY);
    const radius = NODE_RADIUS + HOVER_HIT_PADDING;
    const radiusSq = radius * radius;
    let nearest: { node: LiveNode; distSq: number } | null = null;
    for (const live of this.layout.getNodes()) {
      const pos = this.layout.getNode(live.id);
      if (!pos) continue;
      const dx = pos.x - world.x;
      const dy = pos.y - world.y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= radiusSq) {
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

    // One controller for all 8 canvas
    // listeners + the document-level dismiss-menu listener + the header
    // Mod+Enter keydown. All share the modal's lifetime.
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

    // Click outside the menu dismisses it.
    document.addEventListener("pointerdown", this.onDocPointerDown, { capture: true, signal });

    // Mod+Enter submits the form from any header control. Plain Enter on the
    // identifier input is wired in renderHeader(); on a slider or select that
    // gesture would adjust the value instead, which is why we use the Mod
    // shortcut for the global "submit from anywhere" pattern.
    if (this.headerEl) {
      this.headerEl.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        if (!(ev.metaKey || ev.ctrlKey)) return;
        ev.preventDefault();
        void this.runFetch();
      }, { signal });
    }
  }

  private onDocPointerDown = (ev: PointerEvent): void => {
    const menu = this.menuEl;
    if (!menu || !isPopoverInteractive(menu)) return;
    const target = ev.target as Node | null;
    if (target && menu.contains(target)) return;
    this.dismissMenu();
  };

  private onWheel(ev: WheelEvent): void {
    if (!this.layout) return;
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
    this.cameraScale = Math.max(0.3, Math.min(4.0, this.cameraScale * factor));

    this.cameraX = w / 2 - mx + worldBefore.x * this.cameraScale;
    this.cameraY = h / 2 - my + worldBefore.y * this.cameraScale;
    this.requestStaticPaint();
  }

  private onPointerDown(ev: PointerEvent): void {
    if (!this.layout) return;
    if (ev.button !== 0) return;
    const canvas = this.canvasEl;
    if (!canvas) return;
    canvas.setPointerCapture(ev.pointerId);
    this.dismissMenu();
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
    if (!this.layout) return;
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
    this.openActionMenu(node, ev.clientX, ev.clientY);
  }

  /**
   * Double-click on a pinned node unpins it (so the simulation can drift it
   * back into the natural force equilibrium). Mirrors the notebook-graph
   * "drag pins; dblclick releases" pattern.
   */
  private onDoubleClick(ev: MouseEvent): void {
    if (!this.layout) return;
    ev.preventDefault();
    ev.stopPropagation();
    const node = this.hitTest(ev.clientX, ev.clientY);
    if (!node) return;
    const live = this.layout.getNode(node.id);
    if (!live?.fixed) return;
    this.layout.unfix(node.id);
    this.requestPaint();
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
    const detail = this.nodeDetail.get(nodeId);
    if (!detail) {
      setHoverCardVisible(card, false);
      return;
    }
    card.empty();
    card.createEl("strong", {
      text: detail.preferredName || nodeId,
      cls: "molbio-ppi-hover-title",
    });
    const sub = card.createDiv({ cls: "molbio-ppi-hover-meta" });
    sub.createSpan({ text: nodeId, cls: "molbio-ppi-hover-id" });
    if (detail.species) {
      sub.createSpan({ text: ` · taxon ${detail.species}`, cls: "molbio-ppi-hover-species" });
    }
    if (detail.annotation) {
      card.createDiv({
        text: detail.annotation,
        cls: "molbio-ppi-hover-annotation",
      });
    }
    // Show the score breakdown of the strongest edge that touches this node
    // as a faint footnote (a useful glance without an extra hit-test).
    const strongest = this.strongestEdgeFor(nodeId);
    if (strongest) {
      const breakdownLine = formatScoreBreakdown(strongest);
      if (breakdownLine) {
        card.createDiv({
          text: breakdownLine,
          cls: "molbio-ppi-hover-breakdown",
        });
      }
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

  private strongestEdgeFor(nodeId: string): PpiEdge | null {
    let best: PpiEdge | null = null;
    for (const edge of this.edgeBySource.values()) {
      if (edge.fromStringId !== nodeId && edge.toStringId !== nodeId) continue;
      if (!best || edge.combinedScore > best.combinedScore) best = edge;
    }
    return best;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Action menu
  // ──────────────────────────────────────────────────────────────────────

  private openActionMenu(node: LiveNode, clientX: number, clientY: number): void {
    const menu = this.menuEl;
    const wrap = this.canvasWrapEl;
    if (!menu || !wrap) return;
    const detail = this.nodeDetail.get(node.id);
    if (!detail) return;

    menu.empty();
    menu.createEl("strong", {
      text: detail.preferredName || node.id,
      cls: "molbio-ppi-menu-title",
    });
    menu.createDiv({
      text: node.id,
      cls: "molbio-ppi-menu-subtitle",
    });

    const accession = uniprotAccessionFromStringId(node.id);

    const openBtn = menu.createEl("button", {
      cls: "molbio-ppi-menu-item",
      attr: { type: "button", role: "menuitem" },
    });
    openBtn.setText("Open in UniProt");
    openBtn.addEventListener("click", () => {
      const url = `https://www.uniprot.org/uniprotkb/${encodeURIComponent(accession)}/entry`;
      window.open(url, "_blank", "noopener,noreferrer");
      this.dismissMenu();
    });

    const noteBtn = menu.createEl("button", {
      cls: "molbio-ppi-menu-item",
      attr: { type: "button", role: "menuitem" },
    });
    noteBtn.setText("Copy accession");
    noteBtn.addEventListener("click", () => {
      const proteinName = detail.preferredName || node.id;
      const clipboard = (typeof navigator !== "undefined" ? navigator.clipboard : null);
      if (clipboard && typeof clipboard.writeText === "function") {
        clipboard.writeText(accession).then(
          () => notify.ok(
            `Copied ${accession} (${proteinName}) for a protein note.`,
          ),
          () => notify.warn(
            `Copy this accession to create a protein note manually: ${accession}.`,
          ),
        );
      } else {
        notify.warn(
          `Copy this accession to create a protein note manually: ${accession}.`,
        );
      }
      this.dismissMenu();
    });

    const wrapRect = wrap.getBoundingClientRect();
    const padding = 12;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    menu.style.transform = `translate(${x}px, ${y}px)`;
    setPopoverInteractive(menu, true);
    const menuRect = menu.getBoundingClientRect();
    if (menuRect.right > wrapRect.right - 4) {
      x = clientX - wrapRect.left - menuRect.width - padding;
    }
    if (menuRect.bottom > wrapRect.bottom - 4) {
      y = clientY - wrapRect.top - menuRect.height - padding;
    }
    menu.style.transform = `translate(${x}px, ${y}px)`;
  }

  private dismissMenu(): void {
    if (!this.menuEl) return;
    setPopoverInteractive(this.menuEl, false);
  }

  private onResize(): void {
    this.ensureCanvasSize();
    this.requestStaticPaint();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Read the saved viewer state from settings into local fields. Called from
   * the constructor BEFORE the controls are wired so the resolved
   * identifier/species/score win over the active-note defaults. The saved
   * positions are stashed but not applied; applyNetwork() consumes them once
   * a fetch arrives whose computed cacheKey matches the persisted one.
   */
  private restoreFromSettings(): void {
    const saved = this.plugin?.settings?.ppiViewerState;
    if (!saved || saved.version !== 1) return;
    this.savedCacheKey = typeof saved.networkCacheKey === "string"
      ? saved.networkCacheKey
      : null;
    if (saved.positions && typeof saved.positions === "object") {
      const out: Record<string, { x: number; y: number; fixed: boolean }> = {};
      for (const [id, pos] of Object.entries(saved.positions)) {
        if (!pos || typeof pos !== "object") continue;
        const x = Number((pos as { x?: unknown }).x);
        const y = Number((pos as { y?: unknown }).y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        out[id] = { x, y, fixed: (pos as { fixed?: unknown }).fixed === true };
      }
      this.savedPositions = out;
    }
  }

  /**
   * Capture the current viewer snapshot (identifier + sliders + curated
   * positions) and write it through to settings. Best-effort: any I/O failure
   * is logged but never thrown — onClose() callers cannot do anything about
   * it and the modal is already gone.
   */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    // No network fetched this session: keep the saved snapshot.
    if (!plugin || typeof plugin.saveSettings !== "function" || !this.currentNetwork) return;
    const identifier = this.identifierInput?.value.trim() ?? "";
    const species = Number.parseInt(this.speciesSelect?.value ?? "", 10);
    const requiredScore = Number.parseInt(this.scoreSlider?.value ?? "", 10);
    if (!identifier || !Number.isFinite(species) || !Number.isFinite(requiredScore)) return;
    try {
      const positions: Record<string, { x: number; y: number; fixed: boolean }> = {};
      const layout = this.layout;
      if (layout) {
        // Sparse: serializeLayout() only includes nodes the user pinned.
        const snapshot = layout.serializeLayout();
        for (const entry of snapshot.nodes) {
          positions[entry.id] = { x: entry.x, y: entry.y, fixed: entry.fixed };
        }
      }
      const network = this.currentNetwork;
      const cacheKey = network
        ? computePpiCacheKey(network.query)
        : computePpiCacheKey({ identifier, species, requiredScore });
      plugin.settings.ppiViewerState = {
        identifier,
        species,
        requiredScore,
        positions,
        networkCacheKey: cacheKey,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist PPI viewer state:", err);
    }
  }

  /**
   * Discard the saved snapshot, drop pinned positions, and re-fetch the
   * network from scratch. Called by the "Reset" header chip.
   */
  private resetState(): void {
    this.restoredFromSnapshot = false;
    this.savedCacheKey = null;
    this.savedPositions = {};
    if (this.layout) {
      for (const node of this.layout.getNodes()) {
        if (node.fixed) this.layout.unfix(node.id);
      }
    }
    if (this.plugin?.settings && this.plugin.settings.ppiViewerState !== undefined) {
      this.plugin.settings.ppiViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear PPI viewer state:", err);
        }
      })();
    }
    notify.ok("PPI viewer state reset.");
    void this.runFetch();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Theme / palette
  // ──────────────────────────────────────────────────────────────────────

  private colorPalette(): ResolvedThemeColors {
    if (this.themeColors) return this.themeColors;
    // A MolBio theme sets the host colors on the dialog, not on <body>.
    // The theme classes themselves stay on <body>.
    const styles = getComputedStyle(this.contentEl);
    const proteinVar = styles.getPropertyValue("--molbio-color-protein").trim();
    const isDark = document.body.classList.contains("theme-dark");
    const proteinFill = proteinVar
      || (isDark ? DEFAULT_PROTEIN_FILL_DARK : DEFAULT_PROTEIN_FILL_LIGHT);
    const text = styles.getPropertyValue("--text-normal").trim() || (isDark ? "#dcdde1" : "#222");
    const muted = styles.getPropertyValue("--text-muted").trim() || (isDark ? "#9aa0a6" : "#888");
    const stroke = styles.getPropertyValue("--background-modifier-border").trim()
      || (isDark ? "#2a2c2f" : "#aaa");
    const panelBg = styles.getPropertyValue("--background-primary-alt").trim()
      || (isDark ? "#1c1d1f" : "#f6f7f9");

    const isMono = document.body.classList.contains("molbio-theme-mono");
    this.themeColors = {
      proteinFill,
      text,
      textMuted: muted,
      stroke,
      panelBg,
      edgeGradient: pickEdgeGradient({ isMono, isDark }),
    };
    return this.themeColors;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Module-level helpers
// ────────────────────────────────────────────────────────────────────────────

function deriveSeedFromActiveNote(app: App): string | null {
  const file = app.workspace.getActiveFile();
  if (!file || !(file instanceof TFile)) return null;
  const cache = app.metadataCache.getFileCache(file);
  const fm: Record<string, unknown> | null = cache?.frontmatter ?? null;
  if (!fm) return null;
  for (const key of FRONTMATTER_UNIPROT_KEYS) {
    const value = fm[key];
    if (typeof value === "string" && value.trim().length) return value.trim();
  }
  return null;
}

function uniprotAccessionFromStringId(stringId: string): string {
  // STRING ids are formatted like "9606.ENSP00000269305"; the part after the
  // dot is an Ensembl protein id, NOT a UniProt accession. We still
  // strip the species prefix and pass the remainder to UniProt — UniProt's
  // `/uniprotkb/{id}/entry` URL accepts Ensembl protein ids and redirects to
  // the canonical UniProt entry, so the resulting URL works for both
  // accession-shaped and Ensembl-shaped stringIds.
  const dot = stringId.indexOf(".");
  if (dot === -1 || dot === stringId.length - 1) return stringId;
  return stringId.slice(dot + 1);
}

function canonicalEdgeKey(a: string, b: string): string {
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Map a STRING combined-score (0–1000) to a confidence-band label that
 * matches STRING-DB's published thresholds. Surfaced beside the slider value
 * so a researcher immediately understands "what does 700 mean".
 *
 * STRING-DB bands:
 *   ≥ 900 → highest confidence
 *   ≥ 700 → high
 *   ≥ 400 → medium
 *   < 400 → low (often a lot of noise)
 */
function scoreBandLabel(score: number): string {
  if (score >= 900) return "highest confidence";
  if (score >= 700) return "high confidence";
  if (score >= 400) return "medium confidence";
  return "low confidence";
}

function formatScoreBreakdown(edge: PpiEdge): string | null {
  const parts: string[] = [];
  parts.push(`combined ${(edge.combinedScore * 1000).toFixed(0)}`);
  const breakdown = edge.scoreBreakdown;
  if (breakdown) {
    const channels: ReadonlyArray<[keyof PpiScoreBreakdown, string]> = [
      ["experimental", "exp"],
      ["database", "db"],
      ["textmining", "tm"],
      ["coexpression", "coex"],
      ["neighborhood", "nbr"],
      ["fusion", "fus"],
      ["cooccurence", "cooc"],
    ];
    for (const [key, label] of channels) {
      const v = breakdown[key];
      if (v && v > 0.05) parts.push(`${label} ${(v * 1000).toFixed(0)}`);
    }
  }
  return parts.length > 1 ? `Strongest edge — ${parts.join(", ")}` : null;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(1, max - 1)) + "…";
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Compute the cache key used to gate position restoration. Only the three
 * inputs that change the node set are hashed: a different identifier
 * obviously yields a different network, and changing species or
 * requiredScore is enough to swap which proteins STRING returns. Limit is
 * intentionally excluded — bumping `limit` without changing the seed
 * identifier returns a superset of the previous nodes, so existing pins
 * still apply correctly.
 *
 * Exported (via the module namespace) so the engine-level tests can verify
 * the gate logic without booting a Modal.
 */
export function computePpiCacheKey(query: {
  identifier: string;
  species?: number;
  requiredScore?: number;
}): string {
  const id = (query.identifier ?? "").trim().toLowerCase();
  const species = Number.isFinite(query.species)
    ? Math.round(query.species as number)
    : DEFAULT_SPECIES;
  const score = Number.isFinite(query.requiredScore)
    ? Math.round(query.requiredScore as number)
    : DEFAULT_REQUIRED_SCORE;
  return `${id}|${species}|${score}`;
}
