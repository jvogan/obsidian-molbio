import { safeErrorMessage } from "../util/safe-error";
import { viewAction } from "./view-action";
import { captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
/**
 * visualize-hub-modal.ts — Unified "Visualize" hub.
 *
 * The hub consolidates the highest-traffic graph surfaces under one modal so
 * users have a single, predictable entry point for relationship views. Its
 * tabs are:
 *
 *   - Connections (host: ConnectionsCenterModal)
 *   - Lineage      (host: ConstructDepsModal)
 *   - Flow         (host: SankeyModal)
 *   - Knowledge    (host: NotebookGraphModal)
 *   - Provenance   (host: ProvenanceTimelineModal)
 *   - Operon       (host: OperonModal)
 *   - Strategy     (a preview of the cloning strategy plus an embedded CloningGraphModal)
 *   - Specialized  (a gallery of cards that open standalone modals)
 *
 * Each tab embeds its source modal via the `hubEmbed` constructor flag. The
 * source modals also work as standalone modals from the palette and dock.
 * The hub never calls `.open()` on embedded modals — it instantiates them with
 * `hubEmbed: true` and drives mount / teardown directly through
 * `mountIntoHub(host)` / `destroyEmbed()`.
 *
 * Lazy mount:
 *   - Tabs are not mounted until first selection. Switching back to a
 *     already-mounted tab is instant; the embedded modal is kept alive
 *     between switches so its state (filters, layout) persists.
 *   - Switching tabs hides the inactive pane(s); they are not destroyed by
 *     default, to keep tab switching calm. Closing the hub modal tears
 *     everything down via `onClose`.
 */

import { App, TFile, setIcon } from "obsidian";
import { graphIndex } from "../molbio-graph-index";
import { buildNotebookGraph } from "../notebook-graph";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import {
  graphToExcalidraw,
  wrapForObsidian,
  type GraphInput,
} from "../notebook-excalidraw";
import {
  isExcalidrawInstalled,
  openInExcalidraw,
} from "../excalidraw-plugin-bridge";
import { setupAccessibleTablist } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { createGraphWarningsDisclosure } from "./graph-warnings-disclosure";
import type {
  ConnectionsCenterModalPlugin,
  ConnectionsVaultFacts,
} from "./connections-center-modal";
import type {
  ConstructDepsModalPlugin,
  ConstructDepNote,
} from "./construct-deps-modal";
import type { SankeyModalPlugin } from "./sankey-modal";
import type { SimilarityGraph } from "../plasmid/similarity-graph";
// Imports for the Knowledge graph, Provenance, Operon and Strategy preview tabs.
// Each host modal accepts the hubEmbed flag.
import type {
  NotebookGraphModalPlugin,
} from "./notebook-graph-modal";
import type { NotebookNoteFact } from "../notebook-graph";
import type {
  ProvenanceTimelineModalPlugin,
} from "./provenance-timeline-modal";
import type { ProvenanceEvent } from "../notebook-provenance-timeline";
import type {
  OperonModalPlugin,
} from "./operon-modal";
import type { CloningGraphModal } from "./cloning-graph-modal";
import {
  computeStrategyPreview,
  renderStrategyPreviewInto,
  peekRestorablePersistedState,
  splitListInput,
  type StrategyFormState,
} from "./strategy-canvas-preview";
import type { AssemblyMethod, PrimerSpec } from "../notebook-canvas-strategy";
import { recordModalOpen } from "../usage-counts";
import { findUnusedVaultPath } from "../vault-names";
import { notify } from "../util/notify";
import {
  consumeLastHubState,
  stashHubState,
  type RestoredHubState as SharedRestoredHubState,
} from "./visualize-hub-state";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type VisualizeTabId =
  | "connections"
  | "lineage"
  | "flow"
  | "knowledge"
  | "provenance"
  | "operon"
  | "strategy"
  // Specialized gallery (dispatches to standalone modals).
  | "specialized";

/**
 * Pre-collected strategy seed for the Strategy preview tab.
 * The bootstrap reads the active plasmid note's basename and (optionally)
 * any persisted form state restored from a prior failed Generate; the tab
 * feeds this into `computeStrategyPreview` for the Preview view and into
 * `CloningGraphModal` for the Graph view.
 */
export interface HubStrategySeed {
  targetPath: string;
  targetBasename: string;
  assemblyMethod?: AssemblyMethod;
  digestEnzymes?: readonly string[];
  insertName?: string;
  primers?: readonly PrimerSpec[];
}

export interface HubConnectionsData {
  vaultFacts: ConnectionsVaultFacts;
  similaritySlice: SimilarityGraph | null;
}

/** A collector warning that still leaves usable data available to the tab. */
export interface HubLoadDiagnostic {
  scope: string;
  message: string;
  path?: string;
}

/** Explicit state for one lazy hub collector. */
export interface HubLoadState {
  status: "ok" | "partial" | "error";
  diagnostics: readonly HubLoadDiagnostic[];
}

/** Additive internal envelope used by default collectors. Existing injected
 * loaders may continue returning their original payloads unchanged. */
export interface HubCollectorResult<T> {
  readonly __hubCollectorResult: true;
  readonly data: T;
  readonly diagnostics: readonly HubLoadDiagnostic[];
}

/**
 * Expensive vault-wide inputs are loaded per tab. Implementations must cache
 * both settled values and in-flight work so rapid tab changes cannot launch
 * duplicate scans.
 */
export interface HubDataLoaders {
  loadConnections(targetPath: string): Promise<HubConnectionsData>;
  loadLineage(): Promise<readonly ConstructDepNote[]>;
  loadKnowledge(): Promise<readonly NotebookNoteFact[]>;
  /** Invalidate graph-backed caches without forcing a vault/index rebuild. */
  invalidate?(facts: ConnectionsVaultFacts): void;
  /** Clear only collectors that read Obsidian's asynchronously parsed metadata. */
  invalidateMetadata?(): void;
  /** Optional, so a loader set that omits it still works. */
  loadProvenance?(): Promise<readonly ProvenanceEvent[]>;
  /** Diagnostics are out-of-band so existing payload shapes remain stable. */
  getLoadState?(tab: VisualizeTabId): HubLoadState;
  /** Clear the selected tab's settled data before a user retry. */
  retry?(tab: VisualizeTabId): void | Promise<void>;
}

/**
 * Shared context the hub passes to each tab on mount. The bootstrap collects
 * lightweight target metadata synchronously and supplies cached loaders for
 * expensive vault-wide data. A loader is not invoked until its tab is first
 * selected.
 */
export interface HubContext {
  /** Vault-relative path of the active note. Empty when no note is open. */
  targetPath: string;
  /** Frontmatter `molbio-kind` of the active note, when present. */
  activeNoteKind: string;
  /** Cached, in-flight-deduplicated collectors keyed to the tabs that use them. */
  dataLoaders: HubDataLoaders;
  /**
   * Pre-collected provenance event log for the Provenance tab. `null` tells
   * the hub to collect it on first selection so the provenance bootstrap is
   * not evaluated merely because the Visualize shell opened.
   */
  provenanceEvents: readonly ProvenanceEvent[] | null;
  /** Note paths the Provenance picker can suggest. */
  provenanceKnownPaths: readonly string[];
  /** Plasmid identity for the Strategy preview tab. Null when none. */
  strategySeed: HubStrategySeed | null;
}

function uniqueProvenancePaths(
  events: readonly ProvenanceEvent[],
): readonly string[] {
  const paths = new Set<string>();
  for (const event of events) {
    if (event.notePath) paths.add(event.notePath);
  }
  return [...paths].sort();
}

/**
 * Minimal plugin contract the hub needs. Mirrors the union of plugin shapes
 * the embedded modals require. Kept locally so the view layer
 * never imports `main.ts`.
 */
export type VisualizeHubModalPlugin = ConnectionsCenterModalPlugin
  & ConstructDepsModalPlugin
  & SankeyModalPlugin
  // Plugin shapes for the Knowledge, Provenance and Operon tabs. CloningGraphModal takes no
  // plugin instance so it is not intersected here.
  & NotebookGraphModalPlugin
  & ProvenanceTimelineModalPlugin
  & OperonModalPlugin;

// ────────────────────────────────────────────────────────────────────────────
// Tab definitions
// ────────────────────────────────────────────────────────────────────────────

interface TabDescriptor {
  id: VisualizeTabId;
  label: string;
  icon: string;
  /** Tooltip text and aria-label suffix. */
  description: string;
  /** Command id of the standalone modal — used for "Open in new modal". */
  standaloneCommandId: string | null;
}

const TAB_DEFINITIONS: readonly TabDescriptor[] = [
  {
    id: "connections",
    label: "Connections",
    icon: "share-2",
    description: "Lineage, dependencies, notebook links, similarity, and provenance around this note.",
    standaloneCommandId: "open-connections-center",
  },
  {
    id: "lineage",
    label: "Lineage",
    icon: "git-branch",
    description: "Parent / child derivations and cloning steps for the active construct.",
    standaloneCommandId: "open-construct-deps",
  },
  {
    id: "flow",
    label: "Flow",
    icon: "activity",
    description: "Frequency-weighted Sankey of operations across the vault.",
    standaloneCommandId: "sankey-operations",
  },
  {
    id: "knowledge",
    label: "Knowledge",
    icon: "git-fork",
    description: "Vault-wide notebook knowledge graph.",
    standaloneCommandId: "open-notebook-knowledge-graph",
  },
  {
    id: "provenance",
    label: "Provenance",
    icon: "clock",
    description: "Activity timeline for the active note (or vault-wide when cleared).",
    standaloneCommandId: "open-provenance-timeline",
  },
  {
    id: "operon",
    label: "Operon",
    icon: "dna",
    description: "Gene neighborhood around a chromosomal position via NCBI E-utilities.",
    standaloneCommandId: "open-operon-context",
  },
  {
    id: "strategy",
    label: "Strategy",
    icon: "layout-template",
    description: "Read-only preview of the cloning strategy for the active plasmid.",
    standaloneCommandId: "emit-strategy-canvas",
  },
  // Specialized gallery — opens standalone modals via a card grid.
  {
    id: "specialized",
    label: "Specialized",
    icon: "layout-grid",
    description: "Specialized analyses (similarity, Gene Ontology, MSA, heatmap, codon clusters, taxonomy, protein interactions).",
    standaloneCommandId: null,
  },
];

// Card descriptors for the Specialized gallery tab. Each card opens
// its standalone modal via executeCommandById; no hubEmbed extraction.
interface SpecializedCard {
  id: string;
  commandId: string;
  label: string;
  description: string;
  icon: string;
}

const SPECIALIZED_CARDS: readonly SpecializedCard[] = [
  {
    id: "similarity-graph",
    commandId: "open-similarity-graph",
    label: "Sequence similarity graph",
    description: "k-mer Jaccard neighborhood for vault sequences.",
    icon: "share-2",
  },
  {
    id: "ppi-network",
    commandId: "open-ppi-network",
    label: "Protein interaction network",
    description: "STRING-derived PPI for protein notes.",
    icon: "network",
  },
  {
    id: "go-dag",
    commandId: "open-go-dag",
    label: "Gene Ontology DAG",
    description: "GO term hierarchy for the active protein.",
    icon: "git-branch",
  },
  {
    id: "taxonomy",
    commandId: "open-taxonomy-tree",
    label: "NCBI taxonomy tree",
    description: "Taxonomy lineage from species to root.",
    icon: "leaf",
  },
  {
    id: "codon-cluster",
    commandId: "open-codon-cluster",
    label: "Codon usage clustering",
    description: "Cluster organisms by codon-usage similarity.",
    icon: "scatter-chart",
  },
  {
    id: "msa-tree",
    commandId: "compare-msa-trees",
    label: "Compare MSA trees",
    description: "Side-by-side phylogenetic trees from an MSA.",
    icon: "list-tree",
  },
  {
    id: "restriction-heatmap",
    commandId: "open-restriction-heatmap",
    label: "Restriction heatmap",
    description: "Enzyme cut counts across vault plasmids.",
    icon: "table",
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Tab panel runtime — each instance owns one embedded modal + its DOM host
// ────────────────────────────────────────────────────────────────────────────

interface MountedPanel {
  id: VisualizeTabId;
  host: HTMLElement;
  destroy: () => void;
  /** Update this instance only after its async data proves current. */
  refresh?: (isCurrent: () => boolean) => Promise<void>;
  /**
   * Optional Excalidraw emitter. Returns a GraphInput-shaped scene
   * if the active tab supports export, or null/undefined when not
   * implemented. The hub's toolbar button gates on this presence.
   */
  getExcalidrawScene?: () => GraphInput | null;
}

/**
 * Per-instance state for the Strategy preview tab. Held by
 * the hub between tab switches so toggling between Preview and Graph is
 * instant and the embedded CloningGraphModal is reused.
 */
interface StrategyTabState {
  view: "preview" | "graph";
  previewCountEl: HTMLElement;
  previewThumbEl: HTMLElement;
  previewWarningsEl: HTMLOListElement;
  graphPane: HTMLElement;
  graphModal: CloningGraphModal | null;
  graphLoadPromise: Promise<void> | null;
}

// ────────────────────────────────────────────────────────────────────────────
// Transient hub-state handoff for "Open in new modal".
//
// When the user clicks "Open in new modal", the hub closes itself and then
// dispatches the standalone palette command for the active tab. The
// standalone modal opener (e.g. `openConnectionsCenterModal`) re-discovers
// the active note via `resolveActiveConstructPath`, but any hub-level
// scoping (which tab was active, which note was scoped, the displayed kind)
// is silently dropped — leaving the standalone modal with whatever default
// it computes, not what the user was actually looking at.
//
// This module-level slot is a transient handoff: the hub writes its
// observable state into `lastHubState` immediately before invoking the
// standalone command. The standalone modal opener may opt-in by calling
// `consumeLastHubState()` early in its open flow. The slot is single-use
// (consume clears it) and TTL-bounded (defensive cleanup if no consumer
// fires within ~5s — the standalone modal should open near-instantly).
//
// Why not extend each embedded modal's options surface? Because the call
// path goes through `executeCommandById`, the standalone openers can't be
// passed structured arguments — they have to re-discover state. A
// module-level transient store sidesteps that without touching any of the
// per-modal call signatures.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of hub state forwarded to the standalone modal. Intentionally
 * narrow — full ctx is not included because the standalone modal already
 * collects its own facts; this is just the things the hub knows that the
 * standalone command can't infer.
 */
export type RestoredHubState = SharedRestoredHubState<VisualizeTabId>;
export { consumeLastHubState };

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single-instance guard. The Visualize hub is opened via command palette and
 * via every "Open in Visualize" jump in the UI, so rapid double-invocation can
 * stack two hub modals (each lazy-mounting its own embedded modal set). The
 * guard refuses to construct a second instance while one is live.
 */
let activeVisualizeHubModal: VisualizeHubModal | null = null;

export class VisualizeHubModal extends MolBioModal {
  private readonly plugin: VisualizeHubModalPlugin | null;
  private ctx: HubContext;
  private initialTab: VisualizeTabId;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `onClose()` cannot touch the live
   * instance's state. */
  private suppressed = false;

  // DOM references built during `onOpen`.
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private breadcrumbEl: HTMLSpanElement | null = null;
  /** The note a Lineage Recompute re-targeted to; null while Lineage shows the hub's target. */
  private lineageTargetPath: string | null = null;
  private tabbarEl: HTMLDivElement | null = null;
  private tabToolbarEl: HTMLDivElement | null = null;
  private panesWrapEl: HTMLDivElement | null = null;
  private panesByTab = new Map<VisualizeTabId, HTMLDivElement>();
  private tabButtons = new Map<VisualizeTabId, HTMLButtonElement>();
  private srRegionEl: HTMLDivElement | null = null;
  private openInModalBtn: HTMLButtonElement | null = null;
  // Hub-level Export to Excalidraw button refs.
  private exportBtnEl: HTMLButtonElement | null = null;
  private exportBtnIconEl: HTMLElement | null = null;
  private exportStatusEl: HTMLElement | null = null;

  // Active tab + per-tab mount state.
  private activeTab: VisualizeTabId = "connections";
  private mounted = new Map<VisualizeTabId, MountedPanel>();
  /** In-flight tab module loads, deduplicated per tab. */
  private pendingMounts = new Map<VisualizeTabId, Promise<void>>();
  /**
   * Invalidates async imports whenever the hub closes or its target changes.
   * Dynamic imports cannot be cancelled, so late resolutions must prove they
   * still belong to the live hub before constructing or touching DOM.
   */
  private mountEpoch = 0;
  private hubOpen = false;
  private stopGraphRefresh: (() => void) | null = null;
  private stopMetadataRefresh: (() => void) | null = null;
  // Count metadata changes so an in-flight batch can paint, then follow up once.
  private metadataEpoch = 0;
  private graphSubscriptionEpoch = 0;
  private graphRefreshStarting = false;
  private graphRefreshTimer: number | null = null;
  private dirtyTabs = new Set<VisualizeTabId>();
  private pendingRefreshes = new Map<VisualizeTabId, Promise<void>>();
  // ResizeObserver that toggles is-overflowing class on the tabbar.
  private tabbarOverflowObserver: ResizeObserver | null = null;

  // Strategy preview tab owns extra state (view toggle, graph
  // modal cache, preview element refs). Persists across tab switches because
  // the hub keeps the panel mounted between switches.
  private strategyTabState: StrategyTabState | null = null;

  constructor(
    app: App,
    plugin: VisualizeHubModalPlugin | null,
    initialContext: HubContext,
    initialTab: VisualizeTabId = "connections",
  ) {
    super(app, { title: "Graphs and lineage" });
    this.plugin = plugin;
    this.ctx = initialContext;
    this.initialTab = initialTab;
    this.activeTab = initialTab;
    // Single-instance guard: if a Visualize hub is already open, mark this
    // construction as suppressed so open() / onClose() short-circuit.
    // When a per-tab palette command fires while the hub is already open,
    // respect the initialTab intent by switching the existing instance to that
    // tab instead of silently discarding the request.
    // Guard against a dead-hub slot (e.g. DOM removed by Obsidian
    // force-close or CDP teardown without onClose running). If the cached
    // instance's contentEl is no longer in the document, clear the slot and
    // fall through to construct a fresh instance.
    if (activeVisualizeHubModal && !activeVisualizeHubModal.suppressed) {
      const stillMounted = document.body.contains(activeVisualizeHubModal.contentEl);
      if (!stillMounted) {
        activeVisualizeHubModal.onClose();
        activeVisualizeHubModal = null;
        // fall through to construction
      } else {
        if (initialTab) {
          activeVisualizeHubModal.setActiveTab(initialTab);
        }
        this.suppressed = true;
        return;
      }
    }
  }

  open(): void {
    if (this.suppressed) return;
    activeVisualizeHubModal = this;
    super.open();
  }

  // ────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ────────────────────────────────────────────────────────────────────────

  onOpen(): void {
    super.onOpen();
    this.hubOpen = true;
    this.mountEpoch += 1;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-visualize-hub-modal");


    this.rootEl = contentEl.createDiv({
      cls: "molbio-visualize-hub-root",
    });

    // SR live region.
    this.srRegionEl = this.rootEl.createDiv({ cls: "molbio-visualize-sr-region" });
    this.srRegionEl.setAttribute("role", "status");
    this.srRegionEl.setAttribute("aria-live", "polite");
    this.srRegionEl.setAttribute("aria-atomic", "true");

    this.renderHeader();
    this.renderTabbar();
    this.renderTabToolbar();
    this.renderPanesShell();

    this.startMetadataRefresh();
    this.startGraphRefresh();

    // Mount only the active tab to honor the lazy-mount contract.
    this.ensureMounted(this.activeTab);
    this.setActiveTab(this.activeTab, { fromInit: true });

    // Hub-scoped hotkeys. Alt+1 through Alt+9 jump to the
    // corresponding tab in TAB_DEFINITIONS order so power users can flip
    // through surfaces without leaving the keyboard. Alt+0 drops the
    // target scope (equivalent to clicking the "Drop target" chip). Modal
    // scope only fires while the hub is open, so there's no collision with
    // the workspace's number shortcuts.
    TAB_DEFINITIONS.forEach((tab, idx) => {
      if (idx >= 9) return;
      const key = String((idx + 1) % 10);
      this.scope.register(["Alt"], key, (evt) => {
        evt.preventDefault();
        if (tab.id === this.activeTab) return;
        this.setActiveTab(tab.id);
      });
    });
    this.scope.register(["Alt"], "0", (evt) => {
      evt.preventDefault();
      if (this.ctx.targetPath) this.clearTarget();
    });
  }

  onClose(): void {
    if (this.suppressed) return;
    this.hubOpen = false;
    this.graphSubscriptionEpoch += 1;
    this.graphRefreshStarting = false;
    this.stopGraphRefresh?.();
    this.stopGraphRefresh = null;
    this.stopMetadataRefresh?.();
    this.stopMetadataRefresh = null;
    if (this.graphRefreshTimer !== null) window.clearTimeout(this.graphRefreshTimer);
    this.graphRefreshTimer = null;
    this.dirtyTabs.clear();
    this.pendingRefreshes.clear();
    if (this.ctx.dataLoaders.loadProvenance) this.ctx = { ...this.ctx, provenanceEvents: null, provenanceKnownPaths: [] };
    this.mountEpoch += 1;
    this.pendingMounts.clear();
    super.onClose();
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeVisualizeHubModal === this) {
      activeVisualizeHubModal = null;
    }
    // Destroy every mounted tab so each embedded modal runs its teardown.
    for (const panel of this.mounted.values()) {
      try {
        panel.destroy();
      } catch (err) {
        console.warn("[molbio] visualize hub: tab destroy failed:", err);
      }
    }
    this.mounted.clear();
    this.panesByTab.clear();
    this.tabButtons.clear();
    this.headerEl = null;
    this.breadcrumbEl = null;
    this.tabbarOverflowObserver?.disconnect();
    this.tabbarOverflowObserver = null;
    this.tabbarEl = null;
    this.tabToolbarEl = null;
    this.panesWrapEl = null;
    this.srRegionEl = null;
    this.openInModalBtn = null;
    this.exportStatusEl = null;
    this.contentEl.empty();
  }

  // ────────────────────────────────────────────────────────────────────────
  // Header (title chrome + breadcrumb)
  // ────────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-visualize-hub-header" });
    this.headerEl = header;

    const title = header.createDiv({ cls: "molbio-visualize-hub-title" });
    // The modal chrome title already reads "Visualize", so the header omits a duplicate
    // in-content title word and "·" separator and shows just the scope crumb.
    this.breadcrumbEl = title.createSpan({
      cls: "molbio-visualize-hub-breadcrumb",
      text: this.breadcrumbText(),
    });

    const chipRow = header.createDiv({ cls: "molbio-visualize-hub-chip-row" });

    // Target chip clears the per-note scope and re-mounts each tab
    // with an empty target so the user can browse vault-wide views.
    if (this.ctx.targetPath) {
      const clear = chipRow.createEl("button", {
        cls: "molbio-chip molbio-visualize-hub-chip",
        attr: {
          type: "button",
          "aria-label": "Clear target — browse vault-wide views",
          "aria-description": "Clear scope and browse views without an active note.",
          "data-full-text": "Clear scope and browse views without an active note.",
        },
      });
      const clearIcon = clear.createSpan({
        cls: "molbio-visualize-hub-chip-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(clearIcon, "x");
      clear.createSpan({ text: "Target" });
      clear.addEventListener("click", () => this.clearTarget());
    }
  }

  private breadcrumbText(): string {
    // Same-named notes in different folders are distinct scientific sources.
    // On Lineage, the crumb names the note a Recompute re-targeted to.
    const lineage = this.activeTab === "lineage" ? this.lineageTargetPath : null;
    return (lineage ?? this.ctx.targetPath) || "Entire vault";
  }

  // ────────────────────────────────────────────────────────────────────────
  // Tabbar
  // ────────────────────────────────────────────────────────────────────────

  private renderTabbar(): void {
    const bar = this.rootEl.createDiv({ cls: "molbio-visualize-hub-tabbar" });
    this.tabbarEl = bar;

    const tabs = TAB_DEFINITIONS.map((tab, idx) => {
      // Surface the Alt+<digit> shortcut in passive metadata.
      const shortcut = idx < 9 ? `Alt+${(idx + 1) % 10}` : "";
      const tabDetail = shortcut
        ? `${tab.description} (${shortcut})`
        : tab.description;
      const button = bar.createEl("button", {
        cls: "molbio-visualize-hub-tab",
        attr: {
          type: "button",
          "aria-description": tabDetail,
          "data-full-text": tabDetail,
          // Include description in aria-label so SR users hear the richer
          // tooltip text. Plain tab.label would shadow the title and the
          // visible inner span already conveys the short name on its own.
          "aria-label": `${tab.label}. ${tab.description}`,
        },
      });
      const icon = button.createSpan({
        cls: "molbio-visualize-hub-tab-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(icon, tab.icon);
      button.createSpan({
        text: tab.label,
        cls: "molbio-visualize-hub-tab-label",
      });
      button.id = `molbio-visualize-hub-tab-${tab.id}`;
      this.tabButtons.set(tab.id, button);
      return { id: tab.id, button, idx };
    });

    setupAccessibleTablist<VisualizeTabId>(
      bar,
      tabs.map((t) => ({ id: t.id, button: t.button })),
      {
        activeId: this.activeTab,
        ariaLabel: "Graphs and lineage tabs",
        onSelect: (id) => {
          if (id === this.activeTab) return;
          this.setActiveTab(id);
        },
      },
    );

    // aria-controls links each tab button to its panel so SR users can
    // navigate directly from tab to content. Set after setupAccessibleTablist
    // so our attribute isn't overwritten by the helper.
    for (const { id, button } of tabs) {
      button.setAttribute("aria-controls", `molbio-vh-pane-${id}`);
    }

    // Toggle `is-overflowing` so the CSS edge-fade only appears when
    // the tab strip actually overflows the container (avoids false fades at
    // wide modal widths where all 8 tabs fit within the client area).
    const syncOverflow = () =>
      bar.toggleClass("is-overflowing", bar.scrollWidth > bar.clientWidth);
    syncOverflow();
    this.tabbarOverflowObserver = new ResizeObserver(syncOverflow);
    this.tabbarOverflowObserver.observe(bar);
  }

  // ────────────────────────────────────────────────────────────────────────
  // Tab toolbar — Open in new modal
  // ────────────────────────────────────────────────────────────────────────

  private renderTabToolbar(): void {
    const toolbar = this.rootEl.createDiv({
      cls: "molbio-visualize-hub-toolbar",
    });
    this.tabToolbarEl = toolbar;

    // "Open in new modal" — the universal fallback. Closes the hub and
    // dispatches the standalone palette command for the active tab so users
    // who hit a hub limitation can fall through to the original modal.
    const openInModal = toolbar.createEl("button", {
      cls: "molbio-chip molbio-visualize-hub-toolbar-chip",
      attr: {
        type: "button",
        // aria-label is updated on each tab switch in setActiveTab() so
        // SR users hear which tab will open, not just "Open in new modal".
        "aria-label": "Open in its standalone modal",
        "aria-description": "Open the active tab in its standalone modal.",
        "data-full-text": "Open the active tab in its standalone modal.",
      },
    });
    const openIcon = openInModal.createSpan({
      cls: "molbio-visualize-hub-chip-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(openIcon, "external-link");
    openInModal.createSpan({ text: "Open" });
    openInModal.addEventListener("click", () => this.openActiveTabStandalone());
    this.openInModalBtn = openInModal;

    // Hub-level Export to Excalidraw. Delegates to the active tab's
    // `getExcalidrawScene()` callback when present; falls back to a disabled
    // state with explanatory tooltip when not implemented. Connections and
    // Knowledge tabs keep their own inline Export chips inside their
    // embedded toolbars; this button covers the tabs that lack one.
    const exportBtn = toolbar.createEl("button", {
      cls: "molbio-chip molbio-visualize-hub-toolbar-chip molbio-visualize-hub-export-chip",
      attr: { type: "button" },
    });
    const exportIcon = exportBtn.createSpan({
      cls: "molbio-visualize-hub-chip-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(exportIcon, "image-down");
    exportBtn.createSpan({ text: "Export" });
    exportBtn.addEventListener("click", viewAction("Export visualization", () => this.exportActiveTabToExcalidraw()));
    this.exportBtnEl = exportBtn;
    this.exportBtnIconEl = exportIcon;
    this.exportStatusEl = toolbar.createSpan({
      cls: "molbio-sr-only",
      attr: { id: "molbio-visualize-hub-export-status" },
    });
    this.refreshExportButtonState();
  }

  // ────────────────────────────────────────────────────────────────────────
  // Panes
  // ────────────────────────────────────────────────────────────────────────

  private renderPanesShell(): void {
    const panes = this.rootEl.createDiv({ cls: "molbio-visualize-hub-panes" });
    this.panesWrapEl = panes;
    for (const tab of TAB_DEFINITIONS) {
      const pane = panes.createDiv({
        cls: `molbio-visualize-hub-pane molbio-visualize-hub-pane-${tab.id}`,
      });
      pane.setAttribute("role", "tabpanel");
      // Stable id so aria-controls on the tab button has a target.
      pane.id = `molbio-vh-pane-${tab.id}`;
      pane.setAttribute("aria-labelledby", `molbio-visualize-hub-tab-${tab.id}`);
      // Hidden until selected — the tablist primitive toggles `is-hidden`
      // through panel refs, but our embed pattern needs us to keep the panes
      // alive between tab switches, so we manage visibility ourselves.
      pane.hidden = tab.id !== this.activeTab;
      pane.toggleClass("is-hidden", tab.id !== this.activeTab);
      this.panesByTab.set(tab.id, pane);
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Tab switching + lazy mounting
  // ────────────────────────────────────────────────────────────────────────

  private refreshExportButtonState(): void {
    if (!this.exportBtnEl) return;
    this.exportBtnEl.hidden = this.activeTab === "connections" || this.activeTab === "knowledge";
    const panel = this.mounted.get(this.activeTab);
    const getter = panel?.getExcalidrawScene;
    const def = TAB_DEFINITIONS.find((t) => t.id === this.activeTab);
    const label = def?.label ?? this.activeTab;
    let supports = false;
    let hasData = false;
    if (getter) {
      supports = true;
      try {
        hasData = getter() != null;
      } catch {
        hasData = false;
      }
    }
    const enable = supports && hasData;
    this.exportBtnEl.disabled = !enable;
    this.exportBtnEl.setAttribute("aria-disabled", String(!enable));
    this.exportBtnEl.setAttribute("aria-describedby", "molbio-visualize-hub-export-status");
    this.exportBtnEl.toggleClass("is-disabled", !enable);
    let statusText: string;
    if (!supports) {
      statusText = `Excalidraw export is not supported for the ${label} tab.`;
    } else if (!hasData) {
      statusText = `${label}: nothing to export yet (no data on this view).`;
    } else {
      statusText = `Export the ${label} view as an Excalidraw scene.`;
    }
    this.exportBtnEl.setAttribute("aria-label", statusText);
    this.exportBtnEl.setAttribute("aria-description", statusText);
    this.exportBtnEl.setAttribute("data-full-text", statusText);
    this.exportStatusEl?.setText(statusText);
  }

  /**
   * Dispatch to the active tab's getExcalidrawScene callback, build
   * a scene via the shared graphToExcalidraw bridge, write it
   * next to the active note (or vault root when none), and open it in
   * Excalidraw when the plugin is installed.
   */
  private async exportActiveTabToExcalidraw(): Promise<void> {
    const panel = this.mounted.get(this.activeTab);
    const getter = panel?.getExcalidrawScene;
    if (!getter) {
      notify.warn("Excalidraw export is not supported for this tab.");
      return;
    }
    const input = getter();
    if (!input) {
      notify.warn("Nothing to export — this tab has no data yet.");
      return;
    }
    if (this.exportBtnEl && this.exportBtnIconEl) {
      this.exportBtnEl.disabled = true;
      this.exportBtnEl.classList.add("is-loading");
      this.exportBtnEl.setAttribute("aria-busy", "true");
      setIcon(this.exportBtnIconEl, "loader-2");
    }
    try {
      const activeFile = this.resolveExportSourceFile(input.sourceNotePath ?? this.ctx.targetPath ?? "");
      const activeBasename = activeFile && activeFile.extension.toLowerCase() === "md"
        ? activeFile.basename
        : "";
      const scene = graphToExcalidraw({
        ...input,
        sourceNotePath: input.sourceNotePath ?? activeFile?.path,
      });
      const body = wrapForObsidian(
        scene,
        activeBasename ? { sourceNoteName: activeBasename } : undefined,
      );
      const rawFolder = activeFile?.parent?.path ?? "";
      const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
      const suggestedBase = activeBasename
        ? `${activeBasename}-${this.activeTab}`
        : `MolBio ${this.activeTab}`;
      const safeBase = suggestedBase
        .replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_")
        .trim();
      const desiredPath = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;

      // Keep the compound extension when choosing a fresh path for a re-export.
      const finalPath = findUnusedVaultPath(this.app, desiredPath, ".excalidraw.md");
      const sources = [...new Set([activeFile?.path, ...(input.sourceNotePaths ?? [])].filter((path): path is string => Boolean(path)))];
      const captured = await captureStandaloneExportPrivacy(this.app, sources);
      const includesPrivate = captured.isPrivate || captured.matches([finalPath, body, input.title, ...input.nodes.map(node => node.label), ...input.edges.map(edge => edge.label ?? "")].join("\n"));
      const privacy = await prepareStandaloneExport(this.app, sources, includesPrivate,
        includesPrivate ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured, {
          title: "Save private graph",
          body: "This graph includes data from a private note. Save it as private?",
          confirm: "Save as private",
        });
      const content = privacy.isPrivate ? mutateSourceFrontmatter(body, fm => { fm.private = true; }) : body;
      const created = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path: finalPath, content });
      const target: TFile | null = created instanceof TFile ? created : null;
      // The toast shows the basename the file actually landed at (e.g. "MolBio overview-2" after a
      // collision). `safeBase` is passed too, so the "(renamed from X)" tail appears when the two differ.
      const finalBasename = finalPath.split("/").pop()?.replace(/\.excalidraw\.md$/, "") ?? safeBase;
      notify.createdNote(finalBasename, finalPath, safeBase);

      if (!target) {
        return;
      }
      if (isExcalidrawInstalled(this.app)) {
        await openInExcalidraw(this.app, target);
        this.close();
      } else {
        notify.warn(
          `Install Obsidian-Excalidraw-Plugin to view ${finalPath} inline.`,
        );
      }
    } catch (err) {
      if (!(err instanceof StandaloneExportCancelled)) notify.error("Export to Excalidraw", err);
    } finally {
      if (this.exportBtnEl && this.exportBtnIconEl) {
        this.exportBtnEl.disabled = false;
        this.exportBtnEl.classList.remove("is-loading");
        this.exportBtnEl.removeAttribute("aria-busy");
        setIcon(this.exportBtnIconEl, "image-down");
        // Re-evaluate disabled state in case the active tab changed.
        this.refreshExportButtonState();
      }
    }
  }

  private resolveExportSourceFile(path: string): TFile | null {
    if (!path) return null;
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && file.extension.toLowerCase() === "md" ? file : null;
  }

  private setActiveTab(
    id: VisualizeTabId,
    options: { fromInit?: boolean } = {},
  ): void {
    this.activeTab = id;
    this.breadcrumbEl?.setText(this.breadcrumbText());

    // Sync tab button state without re-running the tablist primitive's
    // setActive(): the tablist's onSelect already triggers the right ARIA
    // updates on user click; for programmatic moves we mirror those flags.
    let activeBtn: HTMLElement | null = null;
    for (const tab of TAB_DEFINITIONS) {
      const btn = this.tabButtons.get(tab.id);
      if (!btn) continue;
      const active = tab.id === id;
      btn.toggleClass("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.setAttribute("tabindex", active ? "0" : "-1");
      if (active) activeBtn = btn;
    }

    // When the tabbar overflows horizontally (narrow modal widths,
    // 8 tabs), keep the active tab visible after hotkey/programmatic
    // moves. Instant scroll ("auto") rather than smooth: the tabstrip
    // is short and animating it adds latency without aiding orientation.
    if (activeBtn && this.tabbarEl) {
      const bar = this.tabbarEl;
      const left = activeBtn.offsetLeft - bar.offsetLeft;
      const right = left + activeBtn.offsetWidth;
      if (left < bar.scrollLeft) bar.scrollLeft = left;
      else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth;
    }

    for (const tab of TAB_DEFINITIONS) {
      const pane = this.panesByTab.get(tab.id);
      if (!pane) continue;
      const active = tab.id === id;
      pane.hidden = !active;
      pane.toggleClass("is-hidden", !active);
    }

    // Lazy mount on selection.
    this.ensureMounted(id);

    // Update the standalone-fallback label so the user knows which modal will
    // open when they click "Open in new modal".
    const def = TAB_DEFINITIONS.find((t) => t.id === id);
    if (this.openInModalBtn && def) {
      const openLabel = `Open ${def.label} in its standalone modal.`;
      // Keep aria-label in sync so SR users hear the tab-specific label.
      this.openInModalBtn.setAttribute("aria-label", openLabel);
      this.openInModalBtn.setAttribute("aria-description", openLabel);
      this.openInModalBtn.setAttribute("data-full-text", openLabel);
    }
    // Recompute the Export button's enabled/disabled state for the
    // new active tab. Tabs that compute their view asynchronously
    // (Flow's Sankey, Provenance's filter pass, Operon's NCBI fetch,
    // Strategy's Graph-view layout) won't have data on the first call,
    // so re-run the check after the typical settle windows.
    this.refreshExportButtonState();
    window.setTimeout(() => this.refreshExportButtonState(), 350);
    window.setTimeout(() => this.refreshExportButtonState(), 1200);

    if (!options.fromInit) {
      this.announce(`${def?.label ?? id} tab selected.`);
    }
  }

  /** Metadata may catch up after the graph commit has already refreshed these tabs. */
  private startMetadataRefresh(): void {
    if (this.stopMetadataRefresh) return;
    const ref = this.app.metadataCache.on("changed", (file) => {
      if (!this.hubOpen || file.extension.toLowerCase() !== "md") return;
      this.ctx.dataLoaders.invalidateMetadata?.();
      this.metadataEpoch += 1;
      // Keep the running mount/refresh guarded. Its result may paint before
      // one follow-up consumes every metadata change accumulated during it.
      for (const id of ["knowledge", "lineage"] as const) {
        this.dirtyTabs.add(id);
      }
      if (this.activeTab === "knowledge" || this.activeTab === "lineage") this.scheduleGraphRefresh();
    });
    this.stopMetadataRefresh = () => this.app.metadataCache.offref(ref);
  }

  /** Subscribe to coherent commits; subscribe replays a warm generation. */
  private startGraphRefresh(): void {
    if (this.stopGraphRefresh || this.graphRefreshStarting) return;
    const openEpoch = ++this.graphSubscriptionEpoch;
    let seen: ConnectionsVaultFacts | undefined;
    const onCommit = (facts: ConnectionsVaultFacts): void => {
      if (!this.hubOpen || this.graphSubscriptionEpoch !== openEpoch || facts === seen) return;
      const first = seen === undefined;
      seen = facts;
      this.ctx.dataLoaders.invalidate?.(facts);
      // A synchronous replay seeds the first load; it is not a second render.
      if (first && this.pendingMounts.size === 0 && this.mounted.size === 0) return;
      this.mountEpoch += 1;
      this.pendingMounts.clear();
      this.pendingRefreshes.clear();
      for (const id of ["connections", "lineage", "knowledge", "provenance"] as const) this.dirtyTabs.add(id);
      this.ctx = { ...this.ctx, provenanceEvents: null, provenanceKnownPaths: [] };
      this.scheduleGraphRefresh();
    };
    const stop = graphIndex.subscribe(this.app, onCommit);
    if (stop) {
      this.stopGraphRefresh = stop;
      return;
    }
    // Match Relations: bind a cold index once, then subscribe. Closing while
    // initialization is pending must neither attach nor start another load.
    this.graphRefreshStarting = true;
    void graphIndex.getOrInit(this.app).then(() => {
      if (!this.hubOpen || this.graphSubscriptionEpoch !== openEpoch) return;
      this.stopGraphRefresh = graphIndex.subscribe(this.app, onCommit);
      if (!this.stopGraphRefresh) throw new Error("Graphs and lineage data source changed while opening. Retry to load this vault again.");
    }).catch((error) => {
      if (this.hubOpen && this.graphSubscriptionEpoch === openEpoch) {
        const host = this.panesByTab.get(this.activeTab);
        if (host) this.renderPanelError(this.activeTab, host, error);
      }
    }).finally(() => {
      if (this.graphSubscriptionEpoch === openEpoch) this.graphRefreshStarting = false;
    });
  }

  private scheduleGraphRefresh(): void {
    if (this.graphRefreshTimer !== null) return;
    this.graphRefreshTimer = window.setTimeout(() => {
      this.graphRefreshTimer = null;
      if (this.hubOpen) this.ensureMounted(this.activeTab);
    }, 0);
  }

  private metadataEpochFor(id: VisualizeTabId): number | undefined {
    return id === "knowledge" || id === "lineage" ? this.metadataEpoch : undefined;
  }

  private refreshMountedPanel(id: VisualizeTabId, panel: MountedPanel): void {
    if (!panel.refresh || this.pendingRefreshes.has(id)) return;
    const epoch = this.mountEpoch;
    const metadataEpoch = this.metadataEpochFor(id);
    const isCurrent = (): boolean => this.hubOpen && this.mountEpoch === epoch
      && this.activeTab === id && this.mounted.get(id) === panel;
    const task = panel.refresh(isCurrent).then(() => {
      if (!isCurrent()) return;
      if (this.metadataEpochFor(id) === metadataEpoch) this.dirtyTabs.delete(id);
      panel.host.querySelector(".molbio-visualize-hub-error")?.remove();
      this.renderPanelDiagnostics(id, panel.host);
      this.refreshExportButtonState();
    }).catch((error) => {
      if (isCurrent()) this.renderPanelError(id, panel.host, error);
    });
    this.pendingRefreshes.set(id, task);
    void task.finally(() => {
      if (this.pendingRefreshes.get(id) !== task) return;
      this.pendingRefreshes.delete(id);
      if (isCurrent() && this.metadataEpochFor(id) !== metadataEpoch) this.scheduleGraphRefresh();
    });
  }

  /** A failed projection is not evidence that the vault is empty. */
  private assertGraphLoadUsable(id: "knowledge" | "lineage", empty: boolean): void {
    const state = this.ctx.dataLoaders.getLoadState?.(id);
    if (state?.status === "error" || (empty && state?.status === "partial")) {
      throw new Error(state.diagnostics.map((diagnostic) => diagnostic.message).join("; ")
        || "Collection failed. Retry to load the graph again.");
    }
  }

  private ensureMounted(id: VisualizeTabId): void {
    if (!this.hubOpen) return;
    const mounted = this.mounted.get(id);
    if (mounted) {
      if (this.dirtyTabs.has(id)) this.refreshMountedPanel(id, mounted);
      return;
    }
    if (this.pendingMounts.has(id)) return;
    const host = this.panesByTab.get(id);
    if (!host) return;
    const epoch = this.mountEpoch;
    const metadataEpoch = this.metadataEpochFor(id);
    this.renderPanelLoading(id, host);

    const task = this.mountPanel(id, host, epoch)
      .then((panel) => {
        if (!panel) return;
        if (!this.isMountCurrent(id, host, epoch)) {
          try {
            panel.destroy();
          } catch (error) {
            console.warn("[molbio] Could not release the visualization", safeErrorMessage(error));
          }
          return;
        }
        host.removeAttribute("aria-busy");
        this.mounted.set(id, panel);
        if (this.metadataEpochFor(id) === metadataEpoch) this.dirtyTabs.delete(id);
        this.renderPanelDiagnostics(id, host);
        if (this.activeTab === id) {
          this.refreshExportButtonState();
          const def = TAB_DEFINITIONS.find((tab) => tab.id === id);
          this.announce(`${def?.label ?? id} tab loaded.`);
        }
      })
      .catch((err: unknown) => {
        if (!this.isMountCurrent(id, host, epoch)) return;
        this.renderPanelError(id, host, err);
        console.warn("[molbio] visualize hub: mount failed for", id, err);
      });

    this.pendingMounts.set(id, task);
    void task.finally(() => {
      if (this.pendingMounts.get(id) === task) {
        this.pendingMounts.delete(id);
        if (this.hubOpen && this.mountEpoch === epoch && this.activeTab === id
          && this.metadataEpochFor(id) !== metadataEpoch) this.scheduleGraphRefresh();
      }
    });
  }

  private isMountCurrent(
    id: VisualizeTabId,
    host: HTMLElement,
    epoch: number,
  ): boolean {
    return this.hubOpen
      && this.mountEpoch === epoch
      && this.panesByTab.get(id) === host
      && !this.mounted.has(id);
  }

  private renderPanelLoading(id: VisualizeTabId, host: HTMLElement): void {
    const label = TAB_DEFINITIONS.find((tab) => tab.id === id)?.label ?? id;
    host.empty();
    host.setAttribute("aria-busy", "true");
    const status = host.createDiv({
      cls: "molbio-visualize-hub-loading",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });
    status.createEl("p", {
      text: `Loading ${label}…`,
      cls: "molbio-visualize-hub-loading-text",
    });
  }

  private renderPanelError(
    id: VisualizeTabId,
    host: HTMLElement,
    err: unknown,
  ): void {
    const label = TAB_DEFINITIONS.find((tab) => tab.id === id)?.label ?? id;
    const message = err instanceof Error ? err.message : String(err);
    // Refresh failures keep the mounted graph and its interaction state.
    if (!this.mounted.has(id)) host.empty();
    host.querySelector(".molbio-visualize-hub-error")?.remove();
    host.removeAttribute("aria-busy");
    const errorWrap = host.createDiv({
      cls: "molbio-visualize-hub-error",
      attr: {
        role: "alert",
        "aria-live": "assertive",
        "aria-atomic": "true",
      },
    });
    errorWrap.createEl("p", {
      text: `Could not load ${label}: ${message}`,
      cls: "molbio-visualize-hub-error-text",
    });
    const retry = errorWrap.createEl("button", {
      text: "Retry",
      cls: "molbio-chip",
      attr: {
        type: "button",
        "aria-label": `Retry loading ${label}`,
      },
    });
    retry.addEventListener("click", () => { void this.retryTab(id); });
    this.announce(`${label} could not be loaded.`);
  }

  private renderPanelDiagnostics(id: VisualizeTabId, host: HTMLElement): void {
    const state = this.ctx.dataLoaders.getLoadState?.(id);
    host.querySelector<HTMLElement>(".molbio-visualize-hub-diagnostics")?.remove();
    if (!state || state.status !== "partial" || state.diagnostics.length === 0) return;

    const label = TAB_DEFINITIONS.find((tab) => tab.id === id)?.label ?? id;
    // One collapsed row ("N warnings" + Retry) above the tab content. The
    // list opens on request inside a bounded scroller, and only the count is
    // announced, so hundreds of collector warnings cannot push the graph
    // thousands of pixels down or flood the live region.
    const wrap = host.createDiv({
      cls: "molbio-visualize-hub-diagnostics molbio-graph-warnings-bar",
      attr: { "data-status": state.status },
    });
    const disclosure = createGraphWarningsDisclosure(wrap, {
      summary: (count) => `${count.toLocaleString()} data warning${count === 1 ? "" : "s"}`,
      announce: (count) =>
        `${label} loaded with ${count.toLocaleString()} warning${count === 1 ? "" : "s"}.`,
    });
    disclosure.update(state.diagnostics.map((diagnostic) => (
      diagnostic.path ? `${diagnostic.path}: ${diagnostic.message}` : diagnostic.message
    )));
    wrap.createSpan({
      text: "Some notes or links could not be indexed. Open warnings for details.",
      cls: "molbio-visualize-hub-diagnostics-hint",
    });
    const retry = wrap.createEl("button", {
      text: "Retry",
      cls: "molbio-chip",
      attr: {
        type: "button",
        "aria-label": `Retry loading ${label} to resolve warnings`,
      },
    });
    retry.addEventListener("click", () => { void this.retryTab(id); });
    host.insertBefore(wrap, host.firstChild);
  }

  private async retryTab(id: VisualizeTabId): Promise<void> {
    if (!this.hubOpen) return;
    this.mountEpoch += 1;
    const host = this.panesByTab.get(id);
    if (!host) return;
    // A successful Provenance mount stores its event list in the hub context
    // so tab switches stay instant. Retry must discard that snapshot as well
    // as the loader promise; otherwise the next mount would bypass the
    // refreshed collector and paint the previous partial result again.
    if (id === "provenance" && this.ctx.provenanceEvents !== null) {
      this.ctx = {
        ...this.ctx,
        provenanceEvents: null,
        provenanceKnownPaths: [],
      };
    }
    this.pendingMounts.clear();
    this.pendingRefreshes.clear();
    this.dirtyTabs.add(id);
    const epoch = this.mountEpoch;
    try {
      await this.ctx.dataLoaders.retry?.(id);
    } catch (err) {
      if (this.hubOpen && this.mountEpoch === epoch) this.renderPanelError(id, host, err);
      return;
    }
    if (!this.hubOpen || this.activeTab !== id) return;
    this.startGraphRefresh();
    this.ensureMounted(id);
  }

  private async mountPanel(
    id: VisualizeTabId,
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    // Record a hub-source open for the standalone command this tab
    // wraps, so usage analytics can compare hub and palette traffic.
    const def = TAB_DEFINITIONS.find((t) => t.id === id);
    if (def?.standaloneCommandId) {
      recordModalOpen(def.standaloneCommandId, "hub", this.app);
    }
    switch (id) {
      case "connections":
        return this.mountConnections(host, epoch);
      case "lineage":
        return this.mountLineage(host, epoch);
      case "flow":
        return this.mountFlow(host, epoch);
      case "knowledge":
        return this.mountKnowledge(host, epoch);
      case "provenance":
        return this.mountProvenance(host, epoch);
      case "operon":
        return this.mountOperon(host, epoch);
      case "strategy":
        return this.isMountCurrent(id, host, epoch)
          ? this.mountStrategy(host)
          : null;
      case "specialized":
        return this.isMountCurrent(id, host, epoch)
          ? this.mountSpecialized(host)
          : null;
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Connections tab — embed ConnectionsCenterModal
  // ────────────────────────────────────────────────────────────────────────

  private async mountConnections(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const targetPath = this.ctx.targetPath;
    const [{ ConnectionsCenterModal }, data] = await Promise.all([
      import("./connections-center-modal"),
      this.ctx.dataLoaders.loadConnections(targetPath),
    ]);
    if (!this.isMountCurrent("connections", host, epoch)) return null;
    const modal = new ConnectionsCenterModal(
      this.app,
      {
        targetPath,
        vaultFacts: data.vaultFacts,
        similarity: data.similaritySlice,
      },
      this.plugin,
      { hubEmbed: true, hubContainer: host },
    );
    modal.mountIntoHub(host);
    return {
      id: "connections",
      host,
      refresh: async (isCurrent) => {
        const data = await this.ctx.dataLoaders.loadConnections(this.ctx.targetPath);
        if (isCurrent()) modal.refreshData({ targetPath: this.ctx.targetPath, vaultFacts: data.vaultFacts, similarity: data.similaritySlice });
      },
      destroy: () => modal.destroyEmbed(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Lineage tab — embed ConstructDepsModal
  // Its collapsed view is the embedded modal's own "Hide operations" toggle; a separate
  // "Simple tree" toggle would need a second copy of the LineageModal's tree renderer.
  // ────────────────────────────────────────────────────────────────────────

  private async mountLineage(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const targetPath = this.ctx.targetPath;
    const [{ ConstructDepsModal }, { retargetConstructDepsModal }, notes] = await Promise.all([
      import("./construct-deps-modal"),
      import("./construct-deps-modal-bootstrap"),
      this.ctx.dataLoaders.loadLineage(),
    ]);
    if (!this.isMountCurrent("lineage", host, epoch)) return null;
    this.assertGraphLoadUsable("lineage", notes.length === 0);
    const modal = new ConstructDepsModal(
      this.app,
      {
        targetPath,
        notes,
      },
      this.plugin,
      { hubEmbed: true, hubContainer: host },
    );
    // Recompute re-targets this tab at the active note by the stand-alone
    // Lineage window's own path.
    this.lineageTargetPath = null;
    modal.setRetargetHandler(viewAction("Refresh dependencies", async () => {
      await retargetConstructDepsModal(this.app, modal);
      this.lineageTargetPath = modal.currentTargetPath();
      this.breadcrumbEl?.setText(this.breadcrumbText());
    }));
    modal.mountIntoHub(host);
    return {
      id: "lineage",
      host,
      refresh: async (isCurrent) => {
        const notes = await this.ctx.dataLoaders.loadLineage();
        if (!isCurrent()) return;
        this.assertGraphLoadUsable("lineage", notes.length === 0);
        // Keep a re-targeted Lineage tab on the note the reader chose.
        modal.refreshData({ targetPath: modal.currentTargetPath(), notes });
      },
      destroy: () => modal.destroyEmbed(),
      getExcalidrawScene: () => modal.getHubExcalidrawScene(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Flow tab — embed SankeyModal
  // ────────────────────────────────────────────────────────────────────────

  private async mountFlow(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const { SankeyModal } = await import("./sankey-modal");
    if (!this.isMountCurrent("flow", host, epoch)) return null;
    const modal = new SankeyModal(this.app, this.plugin, {
      hubEmbed: true,
      hubContainer: host,
    });
    modal.mountIntoHub(host);
    return {
      id: "flow",
      host,
      destroy: () => modal.destroyEmbed(),
      getExcalidrawScene: () => modal.getHubExcalidrawScene(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Knowledge tab (NotebookGraphModal, vault-wide)
  // ────────────────────────────────────────────────────────────────────────

  private async mountKnowledge(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const loadGraph = async () => buildNotebookGraph(await this.ctx.dataLoaders.loadKnowledge());
    const [{ NotebookGraphModal }, graph] = await Promise.all([
      import("./notebook-graph-modal"),
      loadGraph(),
    ]);
    if (!this.isMountCurrent("knowledge", host, epoch)) return null;
    this.assertGraphLoadUsable("knowledge", !graph || graph.nodes.length === 0);
    const modal = new NotebookGraphModal(
      this.app,
      [],
      this.plugin,
      { hubEmbed: true, hubContainer: host, initialGraph: graph },
    );
    modal.mountIntoHub(host);
    return {
      id: "knowledge",
      host,
      refresh: async (isCurrent) => {
        const graph = await loadGraph();
        if (!isCurrent()) return;
        this.assertGraphLoadUsable("knowledge", !graph || graph.nodes.length === 0);
        modal.setGraph(graph);
      },
      destroy: () => modal.destroyEmbed(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Provenance tab (ProvenanceTimelineModal)
  // ────────────────────────────────────────────────────────────────────────

  private async mountProvenance(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const useLoader = this.ctx.provenanceEvents === null
      && typeof this.ctx.dataLoaders.loadProvenance === "function";
    const imports = await Promise.all([
      import("./provenance-timeline-modal"),
      this.ctx.provenanceEvents === null && !useLoader
        ? import("./provenance-timeline-modal-bootstrap")
        : Promise.resolve(null),
    ]);
    if (!this.isMountCurrent("provenance", host, epoch)) return null;

    const [{ ProvenanceTimelineModal }, provenanceBootstrap] = imports;
    let events = this.ctx.provenanceEvents;
    if (events === null) {
      events = useLoader
        ? await this.ctx.dataLoaders.loadProvenance!()
        : await provenanceBootstrap!.collectProvenanceEvents(this.app);
      if (!this.isMountCurrent("provenance", host, epoch)) return null;
      this.ctx = {
        ...this.ctx,
        provenanceEvents: events,
        provenanceKnownPaths: uniqueProvenancePaths(events),
      };
    }

    const modal = new ProvenanceTimelineModal(
      this.app,
      {
        events,
        targetPath: this.ctx.targetPath,
        knownPaths: this.ctx.provenanceKnownPaths,
      },
      this.plugin,
      { hubEmbed: true, hubContainer: host },
    );
    modal.mountIntoHub(host);
    return {
      id: "provenance",
      host,
      refresh: async (isCurrent) => {
        let events: readonly ProvenanceEvent[];
        if (this.ctx.dataLoaders.loadProvenance) events = await this.ctx.dataLoaders.loadProvenance();
        else {
          const bootstrap = await import("./provenance-timeline-modal-bootstrap");
          if (!isCurrent()) return;
          events = await bootstrap.collectProvenanceEvents(this.app);
        }
        if (!isCurrent()) return;
        this.ctx = { ...this.ctx, provenanceEvents: events, provenanceKnownPaths: uniqueProvenancePaths(events) };
        modal.refreshData({ events, knownPaths: this.ctx.provenanceKnownPaths });
      },
      destroy: () => modal.destroyEmbed(),
      getExcalidrawScene: () => modal.getHubExcalidrawScene(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Operon tab (OperonModal, NCBI-backed)
  // The modal scrapes the active note's frontmatter for accession/position
  // itself on mount, so the hub passes empty opts.
  // ────────────────────────────────────────────────────────────────────────

  private async mountOperon(
    host: HTMLElement,
    epoch: number,
  ): Promise<MountedPanel | null> {
    const { OperonModal } = await import("./operon-modal");
    if (!this.isMountCurrent("operon", host, epoch)) return null;
    const modal = new OperonModal(
      this.app,
      {},
      this.plugin,
      { hubEmbed: true, hubContainer: host },
    );
    modal.mountIntoHub(host);
    return {
      id: "operon",
      host,
      destroy: () => modal.destroyEmbed(),
      getExcalidrawScene: () => modal.getHubExcalidrawScene(),
    };
  }

  // ────────────────────────────────────────────────────────────────────────
  // Strategy preview tab (composite: toggle + slot + emit CTA)
  // ────────────────────────────────────────────────────────────────────────

  private mountStrategy(host: HTMLElement): MountedPanel {
    host.empty();
    host.addClass("molbio-visualize-hub-tab-strategy");

    if (!this.ctx.strategySeed) {
      const empty = host.createDiv({ cls: "molbio-strategy-preview-empty" });
      empty.createEl("p", {
        text: "Open a plasmid note to preview its cloning strategy.",
        cls: "molbio-strategy-preview-empty-text",
      });
      const emitBtn = empty.createEl("button", {
        text: "Open form",
        cls: "molbio-chip molbio-strategy-preview-emit-cta",
        attr: { type: "button" },
      });
      emitBtn.addEventListener("click", () => this.invokeEmitStrategyCanvas());
      return {
        id: "strategy",
        host,
        destroy: () => {
          host.removeClass("molbio-visualize-hub-tab-strategy");
          host.empty();
        },
      };
    }

    const seed = this.ctx.strategySeed;
    const wrap = host.createDiv({ cls: "molbio-strategy-preview-wrap" });

    // Top row: View toggle (Preview / Graph) + Emit canvas CTA.
    const topRow = wrap.createDiv({ cls: "molbio-strategy-preview-toprow" });
    const toggleEl = topRow.createDiv({
      cls: "molbio-strategy-preview-toggle",
      attr: { role: "group", "aria-label": "Strategy preview view mode" },
    });
    const previewBtn = toggleEl.createEl("button", {
      text: "Preview",
      cls: "molbio-strategy-preview-toggle-btn is-active",
      attr: { type: "button", "aria-pressed": "true" },
    });
    const graphBtn = toggleEl.createEl("button", {
      text: "Graph",
      cls: "molbio-strategy-preview-toggle-btn",
      attr: { type: "button", "aria-pressed": "false" },
    });
    const emitBtn = topRow.createEl("button", {
      text: "Emit canvas",
      cls: "mod-cta molbio-strategy-preview-emit-cta",
      attr: {
        type: "button",
        "aria-description": "Open the strategy canvas form to generate a canvas file.",
        "data-full-text": "Open the strategy canvas form to generate a canvas file.",
      },
    });
    emitBtn.addEventListener("click", () => this.invokeEmitStrategyCanvas());

    // Slot: contains either the preview (count + thumb + warnings) or the
    // embedded cloning graph modal. We pre-create both DOM sub-trees so the
    // toggle just flips visibility — keeping the toggle calm with no remount
    // on every switch.
    const slotEl = wrap.createDiv({ cls: "molbio-strategy-preview-slot" });

    const previewPane = slotEl.createDiv({
      cls: "molbio-strategy-preview-pane molbio-strategy-preview-pane-preview",
    });
    const previewMeta = previewPane.createDiv({ cls: "molbio-strategy-preview-meta" });
    previewMeta.createSpan({
      text: seed.targetBasename,
      cls: "molbio-strategy-preview-basename",
    });
    const previewCountEl = previewMeta.createSpan({
      cls: "molbio-strategy-preview-count",
    });
    const previewThumbEl = previewPane.createDiv({ cls: "molbio-strategy-preview-thumb" });
    const previewWarningsEl = previewPane.createEl("ol", {
      cls: "molbio-strategy-preview-warnings",
    });
    previewWarningsEl.hide();

    const graphPane = slotEl.createDiv({
      cls: "molbio-strategy-preview-pane molbio-strategy-preview-pane-graph is-hidden",
    });
    graphPane.hidden = true;

    // Paint the initial preview.
    this.refreshStrategyPreview(seed, { previewCountEl, previewThumbEl, previewWarningsEl });

    // Toggle handlers.
    const setView = (view: "preview" | "graph") => {
      if (!this.strategyTabState) return;
      if (this.strategyTabState.view === view) return;
      this.strategyTabState.view = view;
      const isPreview = view === "preview";
      previewBtn.toggleClass("is-active", isPreview);
      previewBtn.setAttribute("aria-pressed", isPreview ? "true" : "false");
      graphBtn.toggleClass("is-active", !isPreview);
      graphBtn.setAttribute("aria-pressed", !isPreview ? "true" : "false");
      previewPane.hidden = !isPreview;
      previewPane.toggleClass("is-hidden", !isPreview);
      graphPane.hidden = isPreview;
      graphPane.toggleClass("is-hidden", isPreview);
      if (!isPreview && !this.strategyTabState.graphModal) {
        this.mountStrategyGraph(graphPane, seed);
      }
    };
    previewBtn.addEventListener("click", () => {
      setView("preview");
      // Refresh the hub export button when the toggle flips.
      this.refreshExportButtonState();
    });
    graphBtn.addEventListener("click", () => {
      setView("graph");
      this.refreshExportButtonState();
      // The CloningGraphModal builds its layout asynchronously, so the
      // export-button getter returns null until the layout settles. Schedule
      // a follow-up refresh once the layout has had time to compute.
      window.setTimeout(() => this.refreshExportButtonState(), 350);
      window.setTimeout(() => this.refreshExportButtonState(), 1200);
    });

    this.strategyTabState = {
      view: "preview",
      previewCountEl,
      previewThumbEl,
      previewWarningsEl,
      graphPane,
      graphModal: null,
      graphLoadPromise: null,
    };

    return {
      id: "strategy",
      host,
      destroy: () => {
        if (this.strategyTabState?.graphModal) {
          try {
            this.strategyTabState.graphModal.destroyEmbed();
          } catch (error) {
            console.warn("[molbio] Could not release the visualization", safeErrorMessage(error));
          }
          this.strategyTabState.graphModal = null;
        }
        this.strategyTabState = null;
        host.removeClass("molbio-visualize-hub-tab-strategy");
        host.empty();
      },
      // Export to Excalidraw is supported only when the
      // Graph view is active and the embedded CloningGraphModal has built
      // its layout. The Preview view is intentionally read-only.
      getExcalidrawScene: () => {
        const state = this.strategyTabState;
        if (!state || state.view !== "graph") return null;
        return state.graphModal?.getHubExcalidrawScene() ?? null;
      },
    };
  }

  private refreshStrategyPreview(
    seed: HubStrategySeed,
    targets: {
      previewCountEl: HTMLElement;
      previewThumbEl: HTMLElement;
      previewWarningsEl: HTMLOListElement;
    },
  ): void {
    const state = this.buildStrategyFormState(seed);
    const preview = computeStrategyPreview(state);
    renderStrategyPreviewInto(
      {
        countEl: targets.previewCountEl,
        thumbEl: targets.previewThumbEl,
        warningsEl: targets.previewWarningsEl,
      },
      preview,
    );
  }

  /**
   * Synthesize a StrategyFormState for the preview view.
   * Tries restoring persisted form state from localStorage (so a recent
   * failed Generate shows its previous fields), else falls back to a
   * minimal stub keyed only to the plasmid identity.
   */
  private buildStrategyFormState(seed: HubStrategySeed): StrategyFormState {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        // Wrap window.localStorage so the strategy-canvas persistence keys are
        // scoped to this vault's appId. Without this wrapper the hub preview
        // would inherit a failed Generate state from a sibling vault.
        const app = this.app;
        const ls = window.localStorage;
        const namespacedStorage = {
          getItem: (k: string) => ls.getItem(vaultLocalStorageKey(app, k)),
          setItem: (k: string, v: string) => ls.setItem(vaultLocalStorageKey(app, k), v),
          removeItem: (k: string) => ls.removeItem(vaultLocalStorageKey(app, k)),
        };
        const restored = peekRestorablePersistedState(namespacedStorage, seed.targetPath);
        if (restored) return restored;
      }
    } catch {
      // localStorage may throw under restrictive sandboxes; fall through.
    }
    const defaultMethod: AssemblyMethod = seed.assemblyMethod ?? "Gibson";
    return {
      version: 1,
      targetPath: seed.targetPath,
      targetBasename: seed.targetBasename,
      insertName: seed.insertName ?? "",
      primersRaw: seed.primers?.map((p) => p.path || p.name).join("\n") ?? "",
      enzymesRaw: seed.digestEnzymes?.join(", ") ?? "",
      assemblyMethod: defaultMethod,
      outputPath: "",
    };
  }

  private mountStrategyGraph(host: HTMLElement, seed: HubStrategySeed): void {
    const tabState = this.strategyTabState;
    if (!tabState || tabState.graphModal || tabState.graphLoadPromise) return;
    const epoch = this.mountEpoch;
    host.empty();
    host.setAttribute("aria-busy", "true");
    const loading = host.createDiv({
      cls: "molbio-visualize-hub-loading",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });
    loading.createEl("p", {
      text: "Loading strategy graph…",
      cls: "molbio-visualize-hub-loading-text",
    });

    const task = (async () => {
      const { CloningGraphModal } = await import("./cloning-graph-modal");
      if (!this.isStrategyGraphCurrent(tabState, host, epoch)) return;
      const state = this.buildStrategyFormState(seed);
      const enzymes = splitListInput(state.enzymesRaw);
      const primers: readonly PrimerSpec[] = splitListInput(state.primersRaw).map((raw) => {
        const match = seed.primers?.find((p) => p.path === raw || p.name === raw);
        return match ?? { name: raw };
      });
      const modal = new CloningGraphModal(
        this.app,
        {
          targetPath: seed.targetPath,
          targetBasename: seed.targetBasename,
          assemblyMethod: state.assemblyMethod,
          insertName: state.insertName.trim() || "Insert",
          digestEnzymes: enzymes,
          primers,
        },
        { hubEmbed: true, hubContainer: host },
      );
      modal.mountIntoHub(host);
      if (!this.isStrategyGraphCurrent(tabState, host, epoch)) {
        modal.destroyEmbed();
        return;
      }
      host.removeAttribute("aria-busy");
      tabState.graphModal = modal;
      this.refreshExportButtonState();
    })()
      .catch((err: unknown) => {
        if (!this.isStrategyGraphCurrent(tabState, host, epoch)) return;
        const message = err instanceof Error ? err.message : String(err);
        host.empty();
        host.removeAttribute("aria-busy");
        const errorWrap = host.createDiv({
          cls: "molbio-visualize-hub-error",
          attr: {
            role: "alert",
            "aria-live": "assertive",
            "aria-atomic": "true",
          },
        });
        errorWrap.createEl("p", {
          text: `Could not load the strategy graph: ${message}`,
          cls: "molbio-visualize-hub-error-text",
        });
        const retry = errorWrap.createEl("button", {
          text: "Retry",
          cls: "molbio-chip",
          attr: {
            type: "button",
            "aria-label": "Retry loading the strategy graph",
          },
        });
        retry.addEventListener("click", () => this.mountStrategyGraph(host, seed));
        this.announce("Strategy graph could not be loaded.");
        console.warn("[molbio] visualize hub: strategy graph mount failed:", err);
      });

    tabState.graphLoadPromise = task;
    void task.finally(() => {
      if (tabState.graphLoadPromise === task) {
        tabState.graphLoadPromise = null;
      }
    });
  }

  private isStrategyGraphCurrent(
    tabState: StrategyTabState,
    host: HTMLElement,
    epoch: number,
  ): boolean {
    return this.hubOpen
      && this.mountEpoch === epoch
      && this.strategyTabState === tabState
      && tabState.graphPane === host
      && !tabState.graphModal;
  }

  // ────────────────────────────────────────────────────────────────────────
  // Specialized gallery (dispatches to standalone modals)
  // ────────────────────────────────────────────────────────────────────────

  private mountSpecialized(host: HTMLElement): MountedPanel {
    host.empty();
    host.addClass("molbio-visualize-hub-tab-specialized");

    const wrap = host.createDiv({ cls: "molbio-specialized-gallery-wrap" });
    const intro = wrap.createDiv({ cls: "molbio-specialized-gallery-intro" });
    intro.createSpan({
      text: "Specialized analyses",
      cls: "molbio-specialized-gallery-intro-title",
    });
    intro.createSpan({
      text: "Each card opens its own window; the hub closes.",
      cls: "molbio-specialized-gallery-intro-sub",
    });

    const grid = wrap.createDiv({
      cls: "molbio-specialized-gallery-grid",
      attr: { role: "list" },
    });
    for (const card of SPECIALIZED_CARDS) {
      const cardEl = grid.createEl("button", {
        cls: "molbio-specialized-gallery-card",
        attr: {
          type: "button",
          role: "listitem",
          "aria-label": `${card.label}. ${card.description}`,
          "aria-description": card.description,
          "data-full-text": card.description,
        },
      });
      const iconWrap = cardEl.createSpan({
        cls: "molbio-specialized-gallery-card-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(iconWrap, card.icon);
      const textWrap = cardEl.createSpan({ cls: "molbio-specialized-gallery-card-text" });
      textWrap.createSpan({
        text: card.label,
        cls: "molbio-specialized-gallery-card-label",
      });
      textWrap.createSpan({
        text: card.description,
        cls: "molbio-specialized-gallery-card-desc",
      });
      cardEl.addEventListener("click", () => this.invokeSpecializedCard(card));
    }

    return {
      id: "specialized",
      host,
      destroy: () => {
        host.removeClass("molbio-visualize-hub-tab-specialized");
        host.empty();
      },
    };
  }

  private invokeSpecializedCard(card: SpecializedCard): void {
    const commandsApi = (this.app as unknown as {
      commands?: {
        commands?: Record<string, unknown>;
        executeCommandById?: (id: string) => boolean;
      };
    }).commands;
    const registered = commandsApi?.commands ?? {};
    const direct = card.commandId;
    const fallback = `molbio:${direct}`;
    const resolved = registered[direct] ? direct
                   : registered[fallback] ? fallback
                   : null;
    if (!resolved) { notify.openFailed(card.label); return; }
    const ok = commandsApi?.executeCommandById?.(resolved);
    if (!ok) {
      notify.openFailed(card.label);
      return;
    }
    this.close();
  }

  private invokeEmitStrategyCanvas(): void {
    const commandsApi = (this.app as unknown as {
      commands?: {
        commands?: Record<string, unknown>;
        executeCommandById?: (id: string) => boolean;
      };
    }).commands;
    const registered = commandsApi?.commands ?? {};
    const direct = "emit-strategy-canvas";
    const fallback = `molbio:${direct}`;
    const resolved = registered[direct] ? direct
                   : registered[fallback] ? fallback
                   : null;
    if (!resolved) { notify.openFailed("the strategy canvas form"); return; }
    const ok = commandsApi?.executeCommandById?.(resolved);
    if (!ok) {
      notify.openFailed("the strategy canvas form");
      return;
    }
    this.close();
  }

  // ────────────────────────────────────────────────────────────────────────
  // Toolbar actions
  // ────────────────────────────────────────────────────────────────────────

  private openActiveTabStandalone(): void {
    const def = TAB_DEFINITIONS.find((t) => t.id === this.activeTab);
    if (!def?.standaloneCommandId) return;
    const commandsApi = (this.app as unknown as {
      commands?: {
        commands?: Record<string, unknown>;
        executeCommandById?: (id: string) => boolean;
      };
    }).commands;
    const registered = commandsApi?.commands ?? {};
    const direct = def.standaloneCommandId;
    const fallback = `molbio:${def.standaloneCommandId}`;
    const resolved = registered[direct] ? direct
                   : registered[fallback] ? fallback
                   : null;
    if (!resolved) { notify.openFailed(`${def.label} as a standalone modal`); return; }
    // Stash hub state BEFORE invoking the standalone command so a
    // state-aware opener can read it via `consumeLastHubState()`. The
    // snapshot is single-use + TTL-bounded; if the command dispatch
    // fails we drop the snapshot so it doesn't leak into a later,
    // unrelated palette invocation. See the module-level doc block.
    stashHubState({
      activeTab: this.activeTab,
      targetPath: this.ctx.targetPath,
      activeNoteKind: this.ctx.activeNoteKind,
      capturedAt: Date.now(),
    });
    const ok = commandsApi?.executeCommandById?.(resolved);
    if (!ok) {
      consumeLastHubState();
      notify.openFailed(`${def.label} as a standalone modal`);
      return;
    }
    // Close the hub once the standalone modal kicks off.
    this.close();
  }

  private clearTarget(): void {
    if (!this.ctx.targetPath) return;
    this.mountEpoch += 1;
    this.pendingMounts.clear();
    this.pendingRefreshes.clear();
    this.dirtyTabs.clear();
    // Wipe target from ctx and remount each open tab so each embedded modal
    // shows its empty-state / vault-wide view. The strategy seed is nulled too,
    // so the Strategy preview tab degrades to its empty state.
    const cleared: HubContext = {
      ...this.ctx,
      targetPath: "",
      activeNoteKind: "",
      strategySeed: null,
    };
    this.ctx = cleared;
    this.lineageTargetPath = null;
    if (this.breadcrumbEl) this.breadcrumbEl.setText(this.breadcrumbText());
    // Destroy all mounted panels and clear the map in one pass. The entries
    // are snapshotted first so that modifications inside the loop (mounted.delete)
    // don't affect the iteration, and so that ensureMounted() calls cannot add
    // new entries that the for…of would then re-visit and destroy in an endless loop.
    const entries = [...this.mounted];
    this.mounted.clear();
    for (const [, panel] of entries) {
      try {
        panel.destroy();
      } catch (error) {
        console.warn("[molbio] Could not release the visualization", safeErrorMessage(error));
      }
      panel.host.empty();
    }
    // Defer the re-mount by one task tick so any fire-and-forget
    // persistToSettings() Promises from the destroyed embeds settle before
    // the new embed writes its own initial state into the same settings slot.
    window.setTimeout(() => {
      if (this.panesByTab.size === 0) return; // hub closed before tick fired
      this.ensureMounted(this.activeTab);
    }, 0);
    this.announce("Scope cleared. Browsing vault-wide views.");
  }

  // ────────────────────────────────────────────────────────────────────────
  // Accessibility helpers
  // ────────────────────────────────────────────────────────────────────────

  protected announce(message: string): void {
    if (!this.srRegionEl) return;
    this.srRegionEl.setText(message);
  }
}
