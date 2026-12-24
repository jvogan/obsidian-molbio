/**
 * provenance-timeline-modal.ts — Vertical SVG provenance timeline viewer.
 *
 * Renders a `ProvenanceTimeline` (built by
 * `src/notebook-provenance-timeline.ts`) as a vertical, oldest-top → newest-
 * bottom SVG timeline. Each event is a circle on its lane at its timestamp y,
 * coloured by kind. Lines connect parents to children. Hover surfaces the
 * full event in a sticky side panel; clicking opens the linked note.
 *
 * The modal is purely a presentation layer:
 *   - The bootstrap (`provenance-timeline-modal-bootstrap.ts`) collects events
 *     by walking the vault for activity-log files.
 *   - This modal accepts the raw event list, applies the date/kind filters,
 *     pipes the result through `buildProvenanceTimeline`, and renders.
 */

import { App, normalizePath, setIcon } from "obsidian";
import {
  buildEpisodeChainIndex,
  buildProvenanceTimeline,
  computeEpisodeChainDepth,
  computeEpisodeChainDepthWithIndex,
  effectiveProvenanceTimestamp,
  EPISODE_CHAIN_DEPTH_WARN,
  formatProvenanceEventDay,
  formatProvenanceEventRelativeTime,
  formatProvenanceEventTime,
  layoutDeepChainLabels,
  provenanceEventMatchesDateRange,
  type DeepChainLabelInput,
  type ProvenanceEvent,
  type ProvenanceTimeline,
  type ProvenanceTimelineNode,
} from "../notebook-provenance-timeline";
import { setupAccessibleTablist, showLoadingOverlay, type AccessibleTablistController } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { middleTruncate } from "../notebook-graph-live";
import { notify } from "../util/notify";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. SVG timeline — no positions; just the
 *  filter state the user curated last time. */
export interface PersistedProvenanceTimelineViewerState {
  targetPath?: string;
  dateRangeId: "7" | "30" | "90" | "all";
  activeKinds: string[];
  version: 1;
  savedAt: number;
}

export type ProvenanceTimelineModalPlugin = PersistedModalPlugin<"provenanceTimelineViewerState", PersistedProvenanceTimelineViewerState>;

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

const LANE_GAP = 64;
const LANE_PAD_X = 36;
/** Longest event label drawn beside a dot, and the clear space kept before the next lane. */
const NODE_LABEL_MAX_CHARS = 18;
const NODE_LABEL_CHAR_WIDTH = 6.2;
const NODE_LABEL_LANE_CLEARANCE = 16;
// Beside each dot: the kind and its day on one line, the note's name on the next.
const NODE_LABEL_X = 14;
const NODE_LABEL_PX = 12; // the labels' --molbio-fs-2xs
const NODE_DAY_GAP = 8;
const NODE_NOTE_Y = 19;
const NODE_NOTE_MAX_WIDTH = 190;
/** Two events on one lane stand at least this far apart, so the two lines never meet the next dot. */
const NODE_BLOCK_HEIGHT = 34;
const ROW_MIN = 40; // minimum vertical pixels per event
const ROW_PAD_TOP = 32;
const ROW_PAD_BOTTOM = 32;
const NODE_RADIUS = 8;
const NODE_RADIUS_HOVER = 11;
const SVG_MIN_W = 360;
const SVG_MIN_H = 240;

/** Date filter ranges (in ms windows from "now"). */
const DATE_RANGES: { id: string; label: string; ms: number | null }[] = [
  { id: "7", label: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "30", label: "30d", ms: 30 * 24 * 60 * 60 * 1000 },
  { id: "90", label: "90d", ms: 90 * 24 * 60 * 60 * 1000 },
  { id: "all", label: "All", ms: null },
];

/**
 * Kind → CSS variable name mapping. Each kind resolves at paint time against
 * body-scoped tokens (see the role/feature blocks in styles.css), so mono mode
 * and other themes remap event dot colors. The chromatic hex in
 * KIND_HEX_FALLBACK is used only when the variable is undefined (for example a
 * vanilla Obsidian theme without the plugin's overrides loaded). The trailing
 * comments name the role token each kind maps to.
 */
const KIND_VAR: Record<string, string> = {
  import: "--molbio-color-source", // incoming material → source role
  digest: "--molbio-color-analysis", // analytical op
  ligation: "--molbio-color-construct", // construction op
  clone: "--molbio-color-construct",
  assembly: "--molbio-color-construct",
  annotate: "--molbio-color-note", // metadata op
  "auto-annotate": "--molbio-color-note",
  edit: "--molbio-color-note", // chrome edit → mono-aware note role
  export: "--molbio-color-artifact", // outgoing object
  pcr: "--molbio-color-analysis",
  verify: "--molbio-color-evidence",
  rename: "--molbio-color-note", // mono-aware note role
  delete: "--molbio-color-evidence", // mono-aware evidence role
  other: "--molbio-color-material", // mono-aware material role
};

/** Chromatic fallback hex values. Only fire when the CSS variable resolves
 *  empty (rare — happens before our mono/feature blocks load). Keeping these
 *  as the last-ditch default so vanilla themes still get a coloured timeline. */
const KIND_HEX_FALLBACK: Record<string, string> = {
  import: "#5b8def",
  digest: "#d97a4a",
  ligation: "#3aa676",
  clone: "#3aa676",
  annotate: "#7d6bcf",
  edit: "#a564c8",
  export: "#c0a23c",
  assembly: "#3aa676",
  pcr: "#d97a4a",
  verify: "#3aa676",
  "auto-annotate": "#7d6bcf",
  rename: "#888",
  delete: "#c95b5b",
  other: "#8c8c8c",
};

const KIND_FALLBACK_VAR = "--text-muted";
const KIND_FALLBACK_HEX = "#7d8c97";

/** Per-kind radius weighting. Major construction / synthesis events get a
 *  larger circle so they stand out at a glance; chrome edits and renames get
 *  a smaller circle to recede into the background. */
const KIND_RADIUS: Record<string, number> = {
  ligation: 11,
  clone: 11,
  assembly: 11,
  pcr: 10,
  digest: 9,
  import: 9,
  export: 9,
  verify: 8,
  annotate: 7,
  "auto-annotate": 7,
  edit: 6,
  rename: 5,
  delete: 7,
  other: 7,
};

// ────────────────────────────────────────────────────────────────────────────
// Public input shape
// ────────────────────────────────────────────────────────────────────────────

export interface ProvenanceTimelineModalInput {
  /** Raw events harvested from activity logs. The modal handles filtering. */
  events: readonly ProvenanceEvent[];
  /** Initial target path. Empty string ⇒ "all events". */
  targetPath?: string;
  /** Optional list of all known note paths so the picker can offer suggestions. */
  knownPaths?: readonly string[];
  /** Optional re-collect callback for the "Refresh" button. */
  refresh?: () => Promise<ProvenanceTimelineModalInput>;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

interface LayoutNode {
  node: ProvenanceTimelineNode;
  x: number;
  y: number;
  color: string;
  /** The event's day, and where it starts after the kind. */
  day: string;
  dayX: number;
  /** The note's name, and the part of it the lane has room for. */
  note: string;
  noteShown: string;
}

interface RenderedLayout {
  nodes: LayoutNode[];
  width: number;
  height: number;
  /** Distance between neighbouring lanes, wide enough for the longest label drawn beside a dot. */
  laneGap: number;
}

export class ProvenanceTimelineModal extends MolBioModal {
  private events: readonly ProvenanceEvent[];
  private targetPath: string;
  private knownPaths: string[];
  // Default to the last 30 days so first-open surfaces recent
  // activity (the common case) rather than dumping the entire vault history.
  // Users can still expand to "All" via the chip row.
  private dateRangeId = "30";
  private kindFilter = new Set<string>(); // empty = all kinds
  private refreshHandler: (() => Promise<ProvenanceTimelineModalInput>) | null = null;
  private readonly plugin: ProvenanceTimelineModalPlugin | null;
  private resetBtnEl: HTMLButtonElement | null = null;

  // DOM refs.
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private targetInputEl: HTMLInputElement | null = null;
  private rangeChipsEl: HTMLDivElement | null = null;
  // Tablist controller for the date-range chips (roving tabindex, arrow-key
  // navigation, tab/panel association).
  private rangeTablist: AccessibleTablistController<string> | null = null;
  private kindChipsEl: HTMLDivElement | null = null;
  private statsEl: HTMLDivElement | null = null;
  private warningsEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private timelineWrapEl: HTMLDivElement | null = null;
  private detailEl: HTMLDivElement | null = null;
  private detailContentEl: HTMLDivElement | null = null;

  // Cached rendering state.
  private currentTimeline: ProvenanceTimeline | null = null;
  private hoveredEventId: string | null = null;
  private allKinds: string[] = [];

  // Watches `body class` so mid-modal theme switches (e.g. toggling mono mode)
  // repaint the timeline with the freshly-resolved CSS-variable palette.
  private themeObserver: MutationObserver | null = null;

  // Hub-embed mode: the timeline mounts into a container supplied by the
  // Visualize hub instead of opening its own modal frame.
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  // When true, `onOpen()` renders a centered loading skeleton and skips the
  // heavy `mountIntoContainer` build until `setData()` is called. The bootstrap
  // sets it so the first paint after a click is a spinner rather than an empty
  // timeline (which would flash an empty-state card before the scan resolves).
  private pendingData = false;

  // Set transiently by `setData()` so `mountIntoContainer` skips its automatic
  // `runRefresh()`: the data just received is already the result of that
  // refresh, so a second scan would be wasted work.
  private suppressInitialRefresh = false;

  constructor(
    app: App,
    input: ProvenanceTimelineModalInput,
    plugin: ProvenanceTimelineModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement; pendingData?: boolean } = {},
  ) {
    super(app, { title: "Provenance timeline" });
    this.plugin = plugin;
    this.events = input.events;
    this.targetPath = input.targetPath?.trim() ?? "";
    this.knownPaths = [...(input.knownPaths ?? [])];
    this.refreshHandler = input.refresh ?? null;
    // Restore the curated filter state before the first refresh; caller-
    // supplied `targetPath` wins over the saved snapshot so explicit calls
    // (right-click → "Show provenance for note") respect the active note.
    this.restoreFromSettings(input.targetPath);
    // Capture hub-embed options.
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
    this.pendingData = options.pendingData === true;
  }

  /** Hydrate filter state from settings. Caller-supplied targetPath wins. */
  private restoreFromSettings(callerTargetPath: string | undefined): void {
    const saved = this.plugin?.settings?.provenanceTimelineViewerState;
    if (!saved || saved.version !== 1) return;
    if (
      saved.dateRangeId === "7" ||
      saved.dateRangeId === "30" ||
      saved.dateRangeId === "90" ||
      saved.dateRangeId === "all"
    ) {
      this.dateRangeId = saved.dateRangeId;
    }
    if (Array.isArray(saved.activeKinds)) {
      this.kindFilter = new Set(
        saved.activeKinds.filter((k): k is string => typeof k === "string"),
      );
    }
    // Only fall back to the saved targetPath when the caller didn't pin one.
    if ((callerTargetPath === undefined || callerTargetPath === "") && saved.targetPath) {
      this.targetPath = saved.targetPath;
    }
  }

  setRefreshHandler(handler: (() => Promise<ProvenanceTimelineModalInput>) | null): void {
    this.refreshHandler = handler;
  }

  /** Replace the in-flight input set without closing the modal. Used by the
   *  bootstrap when "Refresh" re-scans the vault. */
  reload(input: ProvenanceTimelineModalInput): void {
    this.events = input.events;
    this.targetPath = input.targetPath?.trim() ?? this.targetPath;
    this.knownPaths = [...(input.knownPaths ?? this.knownPaths)];
    if (input.refresh) this.refreshHandler = input.refresh;
    this.refreshAll();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Skeleton-first open
  //
  // The bootstrap opens the modal immediately and calls `setSkeleton()`
  // so the user sees a centered spinner instead of a blank-modal flash
  // while activity logs are scanned. When the scan resolves, the bootstrap
  // calls `setData()` (or `reload()`) which mounts the full timeline UI.
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Render a centered loading skeleton (spinner + "Loading data…" label)
   * inside the modal body. Safe to call after `open()`; no-ops gracefully
   * for hub-embedded instances (the hub owns its own loading UX). Resets
   * `pendingData` so a subsequent setData() takes the full-mount path.
   */
  public setSkeleton(): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    // Drop rendered state from a previous mount so the next setData() takes the
    // full-mount path (pendingData = true means rootEl is treated as unset).
    this.bodyEl = null;
    this.timelineWrapEl = null;
    this.renderSkeletonInto(host);
  }

  /**
   * Render an error state inside the modal body with an optional retry.
   * Used by the bootstrap when the initial vault scan throws. Keeps the
   * modal in `pendingData` mode so a retry that succeeds takes the full-
   * mount path rather than the in-place reload path.
   */
  public setError(err: unknown, retry?: () => void): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    this.pendingData = true;
    this.bodyEl = null;
    this.timelineWrapEl = null;
    host.empty();
    host.addClass("molbio-provenance-timeline-modal");
    const message = err instanceof Error ? err.message : String(err ?? "unknown error");
    const wrap = host.createDiv({
      cls: "molbio-prov-timeline-error",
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
   * Hand the resolved input set to the modal. Thin wrapper around `reload`
   * that also performs the deferred full mount when the modal was opened
   * in skeleton mode (`pendingData = true`). Safe to call multiple times.
   */
  public setData(input: ProvenanceTimelineModalInput): void {
    if (this.hubEmbed) return;
    const host = this.contentEl;
    if (!host) return;
    if (this.pendingData) {
      // Capture the resolved data so mountIntoContainer's first paint
      // reflects it rather than the constructor's empty placeholder.
      this.events = input.events;
      this.targetPath = input.targetPath?.trim() ?? this.targetPath;
      this.knownPaths = [...(input.knownPaths ?? this.knownPaths)];
      if (input.refresh) this.refreshHandler = input.refresh;
      this.pendingData = false;
      // Skip the auto-fired `runRefresh` inside mountIntoContainer for this mount:
      // the data passed in is already the result of that refresh (the bootstrap just
      // ran it). Otherwise a second vault walk would start a microtask after the
      // first paint and flash the loading overlay over freshly rendered content.
      this.suppressInitialRefresh = true;
      this.mountIntoContainer(host);
      this.suppressInitialRefresh = false;
      return;
    }
    this.reload(input);
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      return;
    }
    super.onOpen();
    // Use the large visualization frame: the timeline SVG, tooltip and filters
    // need about 1100×720, and Obsidian's default ~580px width crops the timeline
    // to a single column.
    this.setVizCanvasSize();
    const { contentEl } = this;
    if (this.pendingData) {
      // Skeleton-first open: show the spinner and skip the heavy mount until the
      // bootstrap calls `setData()` once the activity-log scan resolves.
      this.renderSkeletonInto(contentEl);
      return;
    }
    this.mountIntoContainer(contentEl);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Skeleton / error / data
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Internal helper: render a centered spinner inside `host`. Used both
   * by `onOpen()` (pendingData path) and by `setSkeleton()` for retries.
   * Reuses the canonical loading classes from ui-utils so the visual
   * matches showLoadingOverlay (spinner glyph + reduced-motion handling).
   */
  private renderSkeletonInto(host: HTMLElement): void {
    host.empty();
    host.addClass("molbio-provenance-timeline-modal");
    const wrap = host.createDiv({
      cls: "molbio-prov-timeline-skeleton",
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

  /** Update an embedded timeline without resetting its target or filters. */
  public refreshData(input: ProvenanceTimelineModalInput): void {
    const selectedId = this.hoveredEventId;
    const active = this.rootEl?.ownerDocument.activeElement as HTMLElement | null;
    const focusedKind = active && this.kindChipsEl?.contains(active) ? active.dataset.kind : undefined;
    const focusedEvent = active && this.timelineWrapEl?.contains(active) ? active.dataset.eventId : undefined;
    this.events = input.events;
    this.knownPaths = [...(input.knownPaths ?? this.knownPaths)];
    this.allKinds = collectKinds(this.events);
    this.refreshKindChips();
    this.refreshAll();
    if (selectedId) {
      const selected = this.currentTimeline?.nodes.find((node) => node.event.id === selectedId);
      if (selected) this.showDetail(selected);
      else this.resetDetailPanel();
    }
    if (focusedKind) {
      const chip = Array.from(this.kindChipsEl?.querySelectorAll<HTMLElement>("[data-kind]") ?? [])
        .find((node) => node.dataset.kind === focusedKind);
      (chip ?? this.targetInputEl)?.focus({ preventScroll: true });
    } else if (focusedEvent) {
      const event = Array.from(this.timelineWrapEl?.querySelectorAll<HTMLElement>("[data-event-id]") ?? [])
        .find((node) => node.dataset.eventId === focusedEvent);
      (event ?? this.targetInputEl)?.focus({ preventScroll: true });
    }
  }

  // Mount the timeline UI into a hub-supplied container.
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.addClass("molbio-visualize-hub-tab-provenance");
    this.mountIntoContainer(host);
    this.hubMounted = true;
  }

  // Shared mount path used by both the modal-frame `onOpen` and the hub-embed
  // `mountIntoHub`; it takes the container element so the hub can supply its own
  // host.
  private mountIntoContainer(container: HTMLElement): void {
    container.empty();
    container.addClass("molbio-provenance-timeline-modal");

    this.allKinds = collectKinds(this.events);
    this.rootEl = container.createDiv({ cls: "molbio-prov-timeline-root" });
    this.renderHeader();
    this.renderBody();
    this.refreshAll();

    // Auto-fire `runRefresh()` on first open so the timeline populates without
    // the user having to find the Refresh button. It is scheduled as a microtask
    // after the initial paint, so the empty layout shows for a single frame before
    // the populated state. Skipped when no refresh handler is wired.
    //
    // Also skipped when `suppressInitialRefresh` is true: `setData()` sets that flag
    // because the data it was handed is already the result of a fresh vault scan.
    if (this.refreshHandler && !this.suppressInitialRefresh) {
      queueMicrotask(() => {
        void this.runRefresh();
      });
    }

    // Repaint on theme class changes so mono mode (or any other theme switch)
    // remaps the kind palette without forcing the user to reopen the modal.
    if (typeof MutationObserver !== "undefined") {
      this.themeObserver = new MutationObserver(() => this.refreshAll());
      this.themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    // Initial focus: target picker so the user can scope the timeline
    // immediately. Falls back to the Refresh button when the picker isn't
    // there (defensive — should not happen in normal flow).
    // The embedded view retains the hub tablist's focus during activation.
    // Standalone opening still lands on the target picker.
    if (!this.hubEmbed) {
      setTimeout(() => {
        if (this.targetInputEl?.isConnected) {
          this.targetInputEl.focus();
          return;
        }
        const refreshBtn = this.headerEl?.querySelector<HTMLButtonElement>(
          ".molbio-prov-timeline-refresh",
        );
        refreshBtn?.focus();
      }, 0);
    }
  }

  onClose(): void {
    if (this.hubEmbed) return;
    void this.persistToSettings();
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.contentEl.empty();
    super.onClose();
  }

  /**
   * Build an Excalidraw-ready snapshot of the current provenance timeline so
   * the Visualize hub's shared Export button can dispatch to this tab's emitter.
   * Each event becomes a node; supersession (`invalidatedBy`) yields edges. The
   * date/kind filters apply, so the exported scene matches what the user sees.
   */
  getHubExcalidrawScene(): {
    title: string;
    nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
    edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    sourceNotePath?: string;
    sourceNotePaths?: readonly string[];
  } | null {
    const filtered = this.applyFilters(this.events);
    if (filtered.length === 0) return null;
    // Position events horizontally by timestamp and vertically by event kind
    // so a quick visual scan of the exported scene preserves the lane shape.
    const kindLane = new Map<string, number>();
    for (const ev of filtered) {
      if (!kindLane.has(ev.kind)) kindLane.set(ev.kind, kindLane.size);
    }
    const minTs = Math.min(...filtered.map((e) => effectiveProvenanceTimestamp(e)));
    const maxTs = Math.max(...filtered.map((e) => effectiveProvenanceTimestamp(e)));
    const span = Math.max(1, maxTs - minTs);
    const XSPAN = 1400;
    const YSTEP = 120;
    const ids = new Set(filtered.map((e) => e.id));
    const nodes = filtered.map((ev) => ({
      id: ev.id,
      label: ev.summary
        ? `${ev.kind}: ${ev.summary}`
        : `${ev.kind} (${ev.notePath.split("/").pop() ?? ev.notePath})`,
      kind: ev.kind,
      x: Math.round(((effectiveProvenanceTimestamp(ev) - minTs) / span) * XSPAN),
      y: (kindLane.get(ev.kind) ?? 0) * YSTEP,
    }));
    const edges: { source: string; target: string; label?: string; weight?: number }[] = [];
    for (const ev of filtered) {
      if (ev.invalidatedBy && ids.has(ev.invalidatedBy)) {
        edges.push({ source: ev.id, target: ev.invalidatedBy, label: "superseded by" });
      }
    }
    const targetBasename = this.targetPath
      ? (this.targetPath.split("/").pop() ?? this.targetPath).replace(/\.md$/i, "")
      : "";
    const title = targetBasename
      ? `Provenance timeline - ${targetBasename}`
      : "Provenance timeline";
    return {
      title,
      nodes,
      edges,
      sourceNotePath: this.targetPath || undefined,
      sourceNotePaths: filtered.map(event => event.notePath).filter(path => /\.md$/i.test(path) && this.app.vault.getAbstractFileByPath(path)),
    };
  }

  // Mirrors `onClose` teardown for hub-driven tab swaps. Idempotent.
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    void this.persistToSettings();
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-provenance-timeline-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-provenance");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const dateRangeId = this.dateRangeId === "7" || this.dateRangeId === "30" || this.dateRangeId === "90"
        ? this.dateRangeId
        : "all";
      const activeKinds = [...this.kindFilter].sort();
      plugin.settings.provenanceTimelineViewerState = {
        targetPath: this.targetPath || undefined,
        dateRangeId: dateRangeId,
        activeKinds,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist provenance-timeline viewer state:", err);
    }
  }

  private resetState(): void {
    this.targetPath = "";
    this.dateRangeId = "30";
    this.kindFilter.clear();
    if (this.targetInputEl) this.targetInputEl.value = "";
    if (this.plugin?.settings && this.plugin.settings.provenanceTimelineViewerState !== undefined) {
      this.plugin.settings.provenanceTimelineViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear provenance-timeline viewer state:", err);
        }
      })();
    }
    this.refreshRangeChips();
    this.refreshKindChips();
    this.refreshAll();
    notify.ok("Provenance timeline reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Rendering: header (target picker, range chips, kind chips, refresh)
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-prov-timeline-header" });
    this.headerEl = header;

    // In-app definition for new users: 1-line description of what this modal
    // is. Placed before any controls so the static explainer is read first.
    header.createEl("p", {
      text: "Event history for plasmid operations.",
      cls: "molbio-modal-subtitle",
    });

    // Target picker.
    const targetGroup = header.createDiv({ cls: "molbio-prov-timeline-target" });
    targetGroup.createEl("label", {
      text: "Target",
      cls: "molbio-prov-timeline-label",
      attr: { for: "molbio-prov-timeline-target-input" },
    });
    const input = targetGroup.createEl("input", {
      type: "text",
      cls: "molbio-prov-timeline-target-input",
      attr: {
        id: "molbio-prov-timeline-target-input",
        placeholder: "All notes",
        spellcheck: "false",
        autocomplete: "off",
        list: "molbio-prov-timeline-target-list",
        "aria-label": "Target note path filter",
      },
    });
    input.value = this.targetPath;
    this.targetInputEl = input;
    const applyTarget = () => {
      const path = input.value.trim();
      this.targetPath = path ? normalizePath(path) : "";
      this.refreshAll();
    };
    input.addEventListener("change", applyTarget);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyTarget();
      }
    });
    const datalist = targetGroup.createEl("datalist", {
      attr: { id: "molbio-prov-timeline-target-list" },
    });
    for (const path of this.knownPaths.slice(0, 100)) {
      datalist.createEl("option", { attr: { value: path } });
    }

    // Date-range chips: a tablist (setupAccessibleTablist) with roving tabindex,
    // arrow-key navigation and aria-controls association.
    const rangeWrap = header.createDiv({ cls: "molbio-prov-timeline-range" });
    rangeWrap.createSpan({ text: "Range", cls: "molbio-prov-timeline-label" });
    const rangeChips = rangeWrap.createDiv({
      cls: "molbio-prov-timeline-chips",
    });
    this.rangeChipsEl = rangeChips;
    const rangeTabs = DATE_RANGES.map((range) => {
      const button = rangeChips.createEl("button", {
        text: range.label,
        cls: "molbio-prov-timeline-chip",
        attr: { "data-range": range.id },
      });
      button.toggleClass("is-active", range.id === this.dateRangeId);
      return { id: range.id, button };
    });
    this.rangeTablist = setupAccessibleTablist<string>(rangeChips, rangeTabs, {
      activeId: this.dateRangeId,
      ariaLabel: "Date range filter",
      onSelect: (id) => {
        if (this.dateRangeId === id) return;
        this.dateRangeId = id;
        this.refreshRangeChips();
        this.refreshAll();
      },
    });

    // Kind chips.
    const kindWrap = header.createDiv({ cls: "molbio-prov-timeline-kind" });
    kindWrap.createSpan({ text: "Kinds", cls: "molbio-prov-timeline-label" });
    const kindChips = kindWrap.createDiv({
      cls: "molbio-prov-timeline-chips",
      attr: { role: "group", "aria-label": "Event kind filter" },
    });
    this.kindChipsEl = kindChips;
    this.refreshKindChips();

    // Refresh button.
    const actions = header.createDiv({ cls: "molbio-prov-timeline-actions" });
    const refreshBtn = actions.createEl("button", {
      cls: "molbio-prov-timeline-refresh",
      attr: { type: "button", "aria-label": "Refresh vault events" },
    });
    const icon = refreshBtn.createSpan({ cls: "molbio-prov-timeline-refresh-icon" });
    setIcon(icon, "refresh-cw");
    refreshBtn.createSpan({ text: "Refresh" });
    refreshBtn.addEventListener("click", () => {
      void this.runRefresh();
    });

    // Cross-modal jump: "View as Sankey" opens the Sankey view of the same event
    // feed through the Obsidian command palette, so this modal does not import the
    // Sankey modal. Skipped in hub-embed mode: the Visualize hub already has the
    // Sankey view as its Flow tab, and `this.close()` would tear down the entire
    // hub.
    if (!this.hubEmbed) {
      const sankeyChip = actions.createEl("button", {
        cls: "molbio-prov-timeline-sankey-chip",
        attr: {
          type: "button",
          "aria-label": "View as Operation Sankey",
          "aria-description": "Open the Operation Sankey diagram for the same event feed",
          "data-full-text": "Open the Operation Sankey diagram for the same event feed",
        },
      });
      const sankeyIcon = sankeyChip.createSpan({ cls: "molbio-prov-timeline-sankey-icon" });
      setIcon(sankeyIcon, "git-branch");
      sankeyChip.createSpan({ text: "View as Sankey" });
      sankeyChip.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:sankey-operations")) {
          this.close();
          return;
        }
        // Fallback: try without the plugin-id prefix (Obsidian normalises both).
        if (commands?.executeCommandById?.("sankey-operations")) {
          this.close();
          return;
        }
        notify.openFailed("the Operation Sankey command");
      });
    }

    // Reset chip. Hidden when persistence isn't wired.
    if (this.plugin) {
      const resetBtn = actions.createEl("button", {
        cls: "molbio-prov-timeline-reset",
        attr: {
          type: "button",
          "aria-label": "Reset provenance timeline viewer",
          "aria-description": "Discard saved target / range / kind filter.",
          "data-full-text": "Discard saved target / range / kind filter.",
        },
      });
      const resetIcon = resetBtn.createSpan({ cls: "molbio-prov-timeline-reset-icon" });
      setIcon(resetIcon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetBtnEl = resetBtn;
    }

    // Stats line.
    this.statsEl = header.createDiv({ cls: "molbio-prov-timeline-stats" });

    // Warnings line.
    this.warningsEl = header.createDiv({
      cls: "molbio-prov-timeline-warnings",
      attr: { role: "alert", "aria-live": "polite" },
    });
    this.warningsEl.hide();
  }

  private refreshRangeChips(): void {
    if (!this.rangeChipsEl) return;
    // The tablist controller sets aria-selected, tabindex and the is-active
    // class for every tab in one call, and keeps roving tabindex consistent so
    // keyboard users land on the active chip first when they tab into the strip.
    if (this.rangeTablist) {
      this.rangeTablist.setActive(this.dateRangeId);
      return;
    }
    // Fallback when the controller is missing: sync the chips by hand.
    for (const range of DATE_RANGES) {
      const chip = this.rangeChipsEl.querySelector<HTMLButtonElement>(
        `[data-range="${range.id}"]`,
      );
      if (!chip) continue;
      const active = range.id === this.dateRangeId;
      chip.toggleClass("is-active", active);
      chip.setAttribute("aria-selected", active ? "true" : "false");
    }
  }

  private refreshKindChips(): void {
    if (!this.kindChipsEl) return;
    this.kindChipsEl.empty();
    // Count events per kind across the full event corpus so
    // the chip label reads "Import (3)" — gives users a sense of which kinds
    // dominate before they even click.
    const kindCounts = new Map<string, number>();
    for (const ev of this.events) {
      if (!ev || typeof ev !== "object") continue;
      if (typeof ev.kind !== "string") continue;
      const k = ev.kind.trim() || "other";
      kindCounts.set(k, (kindCounts.get(k) ?? 0) + 1);
    }
    for (const kind of this.allKinds) {
      const count = kindCounts.get(kind) ?? 0;
      const kindDescription =
        `${count} ${kind} event${count === 1 ? "" : "s"} in current scan`;
      const chip = this.kindChipsEl.createEl("button", {
        cls: "molbio-prov-timeline-chip molbio-prov-timeline-chip--kind",
        attr: {
          type: "button",
          "aria-pressed": this.isKindActive(kind) ? "true" : "false",
          "data-kind": kind,
          "aria-description": kindDescription,
          "data-full-text": kindDescription,
        },
      });
      const swatch = chip.createSpan({ cls: "molbio-prov-timeline-chip-swatch" });
      swatch.style.backgroundColor = colorForKind(kind);
      chip.createSpan({
        text: kind,
        cls: "molbio-prov-timeline-chip-label",
      });
      chip.createSpan({
        text: ` (${count})`,
        cls: "molbio-prov-timeline-chip-count",
      });
      chip.toggleClass("is-active", this.isKindActive(kind));
      chip.addEventListener("click", () => {
        // Empty filter set ⇒ all kinds shown. First click on any chip
        // collapses to "only this kind" (the inverted toggle), giving the
        // user fast access to a focused timeline. Subsequent clicks add or
        // remove kinds.
        if (this.kindFilter.size === 0) {
          this.kindFilter.add(kind);
        } else if (this.kindFilter.has(kind)) {
          this.kindFilter.delete(kind);
        } else {
          this.kindFilter.add(kind);
        }
        // Refresh every chip so all kinds reflect the new filter state.
        this.refreshKindChips();
        this.refreshAll();
      });
    }
    if (this.allKinds.length === 0) {
      this.kindChipsEl.createSpan({
        text: "No kinds yet.",
        cls: "molbio-prov-timeline-chips-empty",
      });
    }
  }

  private isKindActive(kind: string): boolean {
    // Empty filter set → all kinds shown. Otherwise, the chip is active when
    // it appears in the filter set.
    return this.kindFilter.size === 0 || this.kindFilter.has(kind);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Rendering: body (timeline SVG + sticky detail panel)
  // ──────────────────────────────────────────────────────────────────────

  private renderBody(): void {
    const body = this.rootEl.createDiv({ cls: "molbio-prov-timeline-body" });
    this.bodyEl = body;

    // Label the timeline wrap as a region so screen readers announce "Provenance
    // events timeline" on entry; refresh handlers toggle `aria-busy` to report
    // vault scan progress.
    const timelineWrap = body.createDiv({
      cls: "molbio-prov-timeline-svg-wrap",
      attr: {
        role: "region",
        "aria-label": "Provenance events timeline",
        "aria-busy": "false",
      },
    });
    this.timelineWrapEl = timelineWrap;

    const detail = body.createDiv({
      cls: "molbio-prov-timeline-detail",
      attr: { role: "complementary", "aria-label": "Selected event detail" },
    });
    this.detailEl = detail;
    detail.createDiv({
      cls: "molbio-prov-timeline-detail-title",
      text: "Event details",
    });
    const detailContent = detail.createDiv({ cls: "molbio-prov-timeline-detail-content" });
    // Placeholder shown when nothing is selected, with a mouse-pointer icon so it
    // reads as a call to action rather than a missing-data message.
    const placeholder = detailContent.createDiv({
      cls: "molbio-prov-timeline-detail-placeholder",
    });
    const iconHost = placeholder.createSpan({
      cls: "molbio-prov-timeline-detail-placeholder-icon",
    });
    setIcon(iconHost, "mouse-pointer-click");
    placeholder.createDiv({
      cls: "molbio-prov-timeline-detail-empty",
      text: "Click a circle to see event details",
    });
    placeholder.createDiv({
      cls: "molbio-prov-timeline-detail-empty-sub",
      text: "Hovering also previews. Selecting opens the linked note.",
    });
    this.detailContentEl = detailContent;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Build pipeline: filter input → engine → SVG
  // ──────────────────────────────────────────────────────────────────────

  private refreshAll(): void {
    const filtered = this.applyFilters(this.events);
    const timeline = buildProvenanceTimeline({
      events: filtered,
      targetPath: this.targetPath || undefined,
    });
    this.currentTimeline = timeline;
    this.refreshStats(timeline);
    this.refreshWarnings(timeline);
    this.renderTimeline(timeline);
  }

  private applyFilters(events: readonly ProvenanceEvent[]): ProvenanceEvent[] {
    const range = DATE_RANGES.find((r) => r.id === this.dateRangeId) ?? DATE_RANGES[3];
    const cutoff = range.ms == null ? -Infinity : Date.now() - range.ms;
    const out: ProvenanceEvent[] = [];
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (!provenanceEventMatchesDateRange(ev, cutoff)) continue;
      if (this.kindFilter.size > 0 && !this.kindFilter.has(ev.kind)) continue;
      out.push(ev);
    }
    return out;
  }

  private refreshStats(timeline: ProvenanceTimeline): void {
    if (!this.statsEl) return;
    const total = timeline.nodes.length;
    const lanes = timeline.laneCount;
    const kindSummary = Object.entries(timeline.kindCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([kind, count]) => `${kind} ${count}`)
      .join(" · ");
    // With no events, leave the stats line empty: the empty-state card below
    // already explains why (no events yet, none for this note, or none matching
    // the filters), and repeating it here would show the same message twice. The
    // stats line only summarizes events that exist.
    if (total === 0) {
      this.statsEl.setText("");
      return;
    }
    const target = this.targetPath ? ` for "${this.targetPath}"` : "";
    const text = `${total.toLocaleString()} event${total === 1 ? "" : "s"}${target} · ${lanes} lane${lanes === 1 ? "" : "s"}` +
      (kindSummary ? ` · ${kindSummary}` : "");
    this.statsEl.setText(text);
  }

  private refreshWarnings(timeline: ProvenanceTimeline): void {
    const el = this.warningsEl;
    if (!el) return;
    el.empty();
    // Drop the engine's "No events found for target path: X" warning when the
    // empty-state card below already reports the same condition; any other
    // warning is still listed.
    const visibleWarnings =
      timeline.nodes.length === 0 && this.targetPath
        ? timeline.warnings.filter(
            (w) => !w.startsWith("No events found for target path:"),
          )
        : timeline.warnings;
    if (visibleWarnings.length === 0) {
      el.hide();
      return;
    }
    el.style.removeProperty("display");
    const first = visibleWarnings[0];
    const more = visibleWarnings.length - 1;
    el.createSpan({
      text: more > 0 ? `${first} (+${more} more)` : first,
      cls: "molbio-prov-timeline-warning-text",
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Timeline SVG
  // ──────────────────────────────────────────────────────────────────────

  private renderTimeline(timeline: ProvenanceTimeline): void {
    const wrap = this.timelineWrapEl;
    if (!wrap) return;
    wrap.empty();

    if (timeline.nodes.length === 0) {
      // Actionable empty state. If the user has filters
      // narrowing the timeline, point them at the filters; otherwise nudge
      // them to run an operation that produces provenance entries.
      this.resetDetailPanel();
      const filtered =
        this.events.length > 0 &&
        (this.dateRangeId !== "all" || this.kindFilter.size > 0 || this.targetPath);
      // The empty-state card is the single place that reports "no events". With
      // only a target path set (no date/kind filters), use a note-specific title and
      // description; when filters are also active, show the "no match for filters"
      // copy so the user knows to widen them.
      const isTargetOnly =
        this.targetPath &&
        this.dateRangeId === "all" &&
        this.kindFilter.size === 0;
      const empty = wrap.createDiv({ cls: "molbio-modal-empty-state molbio-prov-timeline-empty" });
      const iconHost = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconHost, "clock");
      empty.createEl("h3", {
        cls: "molbio-modal-empty-state-title",
        text: isTargetOnly
          ? "No events for this note"
          : filtered
            ? "No matches."
            : "No events.",
      });
      const desc = empty.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
      });
      if (isTargetOnly) {
        desc.setText("Activity and note properties have no events for this note yet.");
        const actionRow = empty.createDiv({ cls: "molbio-prov-timeline-empty-actions" });
        const clearTarget = actionRow.createEl("button", {
          text: "Show all events",
          cls: "molbio-prov-timeline-empty-btn",
          attr: { type: "button" },
        });
        clearTarget.addEventListener("click", () => {
          this.targetPath = "";
          if (this.targetInputEl) this.targetInputEl.value = "";
          this.refreshAll();
        });
      } else if (filtered) {
        desc.setText("Widen range or clear kinds.");
        const actionRow = empty.createDiv({ cls: "molbio-prov-timeline-empty-actions" });
        const widen = actionRow.createEl("button", {
          text: "All dates",
          cls: "molbio-prov-timeline-empty-btn",
          attr: { type: "button" },
        });
        widen.addEventListener("click", () => {
          this.dateRangeId = "all";
          this.kindFilter.clear();
          this.targetPath = "";
          if (this.targetInputEl) this.targetInputEl.value = "";
          this.refreshRangeChips();
          this.refreshKindChips();
          this.refreshAll();
        });
      } else {
        desc.setText("History comes from activity, import notes, and operation reports.");
      }
      return;
    }

    const layout = computeLayout(timeline, Math.max(0, wrap.clientWidth - 16), labelMeasurer(wrap));
    const svg = this.buildSvg(layout, timeline);
    wrap.appendChild(svg);
  }

  private buildSvg(layout: RenderedLayout, timeline: ProvenanceTimeline): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "molbio-prov-timeline-svg");
    const w = Math.max(SVG_MIN_W, layout.width);
    const h = Math.max(SVG_MIN_H, layout.height);
    svg.setAttribute("viewBox", `0 0 ${w.toFixed(2)} ${h.toFixed(2)}`);
    svg.setAttribute("preserveAspectRatio", "xMinYMin meet");
    svg.setAttribute("role", "img");
    // Include the active date range and kind filters in the SVG's accessible
    // label so screen-reader users know what has been narrowed. The detail panel
    // carries per-event metadata once a node is focused.
    const rangeLabel =
      DATE_RANGES.find((r) => r.id === this.dateRangeId)?.label ?? "All";
    const kindSuffix =
      this.kindFilter.size > 0
        ? `, filtered to ${Array.from(this.kindFilter).join(", ")}`
        : "";
    // SVG nodes are named through referenced <desc> elements: an SVG
    // aria-label crashes Obsidian's hover tooltip ("isShown is not a function").
    setSvgAccessibleLabel(
      svg,
      `Provenance timeline: ${layout.nodes.length} event${layout.nodes.length === 1 ? "" : "s"} across ${timeline.laneCount} lane${timeline.laneCount === 1 ? "" : "s"} (range ${rangeLabel}${kindSuffix})`,
      svg,
    );
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
    const svgDescription =
      `Provenance timeline (${layout.nodes.length} events, ${timeline.laneCount} lanes)`;
    svg.setAttribute("aria-description", svgDescription);
    svg.setAttribute("data-full-text", svgDescription);

    // Lane columns (subtle background guide).
    const laneGroup = document.createElementNS(SVG_NS, "g");
    laneGroup.setAttribute("class", "molbio-prov-timeline-lanes");
    for (let i = 0; i < timeline.laneCount; i++) {
      const x = laneX(i, layout.laneGap);
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("class", "molbio-prov-timeline-lane");
      line.setAttribute("x1", x.toFixed(2));
      line.setAttribute("y1", String(ROW_PAD_TOP - 12));
      line.setAttribute("x2", x.toFixed(2));
      line.setAttribute("y2", (h - ROW_PAD_BOTTOM + 12).toFixed(2));
      laneGroup.appendChild(line);
    }
    svg.appendChild(laneGroup);

    // Time-axis date markers. Compute tick interval from the
    // active range and the timestamp span; draw a faint horizontal guide line
    // + a small date label at each tick. The labels sit just inside the right
    // padding so they don't fight node labels for space.
    const dateAxisGroup = this.buildDateAxis(layout, w, h);
    if (dateAxisGroup) svg.appendChild(dateAxisGroup);

    // Edges (parent → child) drawn behind nodes.
    const edgeGroup = document.createElementNS(SVG_NS, "g");
    edgeGroup.setAttribute("class", "molbio-prov-timeline-edges");
    const layoutById = new Map(layout.nodes.map((n) => [n.node.event.id, n] as const));
    for (const layoutNode of layout.nodes) {
      for (const parentId of layoutNode.node.parents) {
        const parent = layoutById.get(parentId);
        if (!parent) continue;
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("class", "molbio-prov-timeline-edge");
        path.setAttribute("d", buildEdgePath(parent, layoutNode));
        path.setAttribute("fill", "none");
        edgeGroup.appendChild(path);
      }
    }
    // Supersession arrows: a dashed edge from the superseded node to its
    // replacement, running forwards in time ("this earlier event was later
    // replaced by …").
    //
    // When the chain from an event is longer than EPISODE_CHAIN_DEPTH_WARN hops,
    // the edge gets a `--deep-chain` modifier so styling can flag the long
    // supersession trail. Depth is computed over the projected ProvenanceEvent
    // list, which already contains every event needed to walk the chain.
    const projectedEvents = layout.nodes.map((n) => n.node.event);
    // Build the chain-walk index once for the whole render loop. Rebuilding it
    // per node would cost O(N) per iteration, O(N×M) in total (up to ~100M map
    // fills at the 10k-event cap), instead of O(N + M).
    const chainIndex = buildEpisodeChainIndex(projectedEvents);
    // Collect the deep-chain label positions first, then lay them out in one
    // pass that staggers Y offsets when labels would crowd. Each label also gets a
    // pill background so the text stays legible against the supersession stroke.
    const deepChainSpecs: DeepChainLabelInput[] = [];
    for (const layoutNode of layout.nodes) {
      const replacementId = layoutNode.node.event.invalidatedBy;
      if (!replacementId) continue;
      const replacement = layoutById.get(replacementId);
      if (!replacement) continue;
      const path = document.createElementNS(SVG_NS, "path");
      // The chain walk returns { depth, reason }. The `--deep-chain` modifier
      // applies only to "head" / "cap" reasons: a "cycle" or "dangling" walk usually
      // points to corrupted data and is not styled as a "consolidate" signal (the
      // detail panel still shows the chain-depth row for those).
      const chain = computeEpisodeChainDepthWithIndex(chainIndex, layoutNode.node.event.id);
      const deepCls = chain.depth > EPISODE_CHAIN_DEPTH_WARN
        && (chain.reason === "head" || chain.reason === "cap")
        ? " molbio-prov-timeline-edge--deep-chain"
        : "";
      path.setAttribute(
        "class",
        `molbio-prov-timeline-edge molbio-prov-timeline-edge--superseded${deepCls}`,
      );
      path.setAttribute("d", buildEdgePath(layoutNode, replacement));
      path.setAttribute("fill", "none");
      path.setAttribute("stroke-dasharray", "4 3");
      if (deepCls) {
        path.setAttribute("data-chain-depth", String(chain.depth));
        path.setAttribute("data-chain-reason", chain.reason);
      }
      edgeGroup.appendChild(path);
      if (deepCls) {
        const midX = (layoutNode.x + replacement.x) / 2;
        const midY = (layoutNode.y + replacement.y) / 2;
        deepChainSpecs.push({ depth: chain.depth, midX, midY });
      }
    }
    // Layout-aware label placement: labels within 24px of each other on Y are
    // offset alternately by 0 and -12px so they do not collide. Each label sits on
    // a pill-background `<rect>` so the digit stays legible against the edge
    // stroke (it matches the warning-styled stroke color).
    const deepChainLabels = layoutDeepChainLabels(deepChainSpecs);
    // The pill is appended FIRST so the text paints on top of it.
    const PILL_W = 24;
    const PILL_H = 18;
    for (const spec of deepChainLabels) {
      const labelY = spec.midY + spec.yOffset;
      const pill = document.createElementNS(SVG_NS, "rect");
      pill.setAttribute("class", "molbio-prov-timeline-edge-depth-label-pill");
      pill.setAttribute("x", (spec.midX - PILL_W / 2).toFixed(2));
      pill.setAttribute("y", (labelY - PILL_H / 2).toFixed(2));
      pill.setAttribute("width", String(PILL_W));
      pill.setAttribute("height", String(PILL_H));
      pill.setAttribute("rx", "4");
      pill.setAttribute("aria-hidden", "true");
      edgeGroup.appendChild(pill);
      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("class", "molbio-prov-timeline-edge-depth-label");
      label.setAttribute("x", spec.midX.toFixed(2));
      label.setAttribute("y", labelY.toFixed(2));
      label.setAttribute("aria-hidden", "true");
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("dominant-baseline", "central");
      label.textContent = String(spec.depth);
      edgeGroup.appendChild(label);
    }
    svg.appendChild(edgeGroup);

    // Nodes — keyboard-focusable circles + invisible click overlays.
    const nodeGroup = document.createElementNS(SVG_NS, "g");
    nodeGroup.setAttribute("class", "molbio-prov-timeline-nodes");
    // Each event's day and note, in a layer of their own: an event's group holds its dot and its kind, and names
    // the time and the note's path in its label. Hidden from a screen reader, which reads that label.
    const metaGroup = document.createElementNS(SVG_NS, "g");
    metaGroup.setAttribute("class", "molbio-prov-timeline-node-metas");
    metaGroup.setAttribute("aria-hidden", "true");
    for (const layoutNode of layout.nodes) {
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", "molbio-prov-timeline-node");
      g.setAttribute("data-event-id", layoutNode.node.event.id);
      g.setAttribute("transform", `translate(${layoutNode.x.toFixed(2)} ${layoutNode.y.toFixed(2)})`);
      g.setAttribute("tabindex", "0");
      g.setAttribute("role", "button");
      // Announce when this event was superseded, so screen-reader users hear the
      // supersession trail without opening the detail panel.
      const ariaSupersededSuffix = layoutNode.node.event.invalidatedBy
        ? "; superseded by a later event"
        : "";
      // Append relative time + actor + summary to the
      // node aria-label so SR users hear "digest on pET28a 3h ago by user;
      // summary" without needing to enter the detail panel first.
      const ariaRelative = formatProvenanceEventRelativeTime(layoutNode.node.event);
      const ariaActor = layoutNode.node.event.actor
        ? ` by ${layoutNode.node.event.actor}`
        : "";
      const ariaSummary = layoutNode.node.event.summary
        ? `; ${truncate(layoutNode.node.event.summary, 80)}`
        : "";
      setSvgAccessibleLabel(
        g,
        `${layoutNode.node.event.kind} on ${layoutNode.node.event.notePath} (${formatProvenanceEventTime(
          layoutNode.node.event,
        )}${ariaRelative ? `, ${ariaRelative}` : ""})${ariaActor}${ariaSummary}${ariaSupersededSuffix}`,
        svg,
      );

      // Scale circle radius by kind importance so cloning /
      // ligation events visually dominate over chrome edits / renames.
      const baseR =
        KIND_RADIUS[(layoutNode.node.event.kind || "other").toLowerCase()] ??
        NODE_RADIUS;
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("class", "molbio-prov-timeline-node-circle");
      circle.setAttribute("r", String(baseR));
      circle.setAttribute("data-base-radius", String(baseR));
      circle.setAttribute("fill", layoutNode.color);
      g.appendChild(circle);

      // Inline kind label tucked to the right of the dot.
      const text = document.createElementNS(SVG_NS, "text");
      text.setAttribute("class", "molbio-prov-timeline-node-label");
      text.setAttribute("x", String(NODE_LABEL_X));
      text.setAttribute("y", "4");
      text.textContent = truncate(layoutNode.node.event.kind, NODE_LABEL_MAX_CHARS);
      g.appendChild(text);
      // Its day beside the kind and its note's name below; the detail panel has the full time and path.
      const meta = document.createElementNS(SVG_NS, "g");
      meta.setAttribute("class", "molbio-prov-timeline-node-meta");
      meta.setAttribute("data-for-event-id", layoutNode.node.event.id);
      meta.setAttribute("transform", g.getAttribute("transform")!);
      const day = document.createElementNS(SVG_NS, "text");
      day.setAttribute("class", "molbio-prov-timeline-node-day");
      day.setAttribute("x", layoutNode.dayX.toFixed(2));
      day.setAttribute("y", "4");
      day.textContent = layoutNode.day;
      meta.appendChild(day);
      const note = document.createElementNS(SVG_NS, "text");
      note.setAttribute("class", "molbio-prov-timeline-node-note");
      note.setAttribute("x", String(NODE_LABEL_X));
      note.setAttribute("y", String(NODE_NOTE_Y));
      note.setAttribute("data-full-text", layoutNode.note);
      note.textContent = layoutNode.noteShown;
      meta.appendChild(note);
      metaGroup.appendChild(meta);

      // Hover/click handlers.
      g.addEventListener("mouseenter", () => this.showDetail(layoutNode.node));
      g.addEventListener("focus", () => this.showDetail(layoutNode.node));
      g.addEventListener("mouseleave", () => this.clearHover());
      g.addEventListener("blur", () => this.clearHover());
      g.addEventListener("click", () => {
        void this.openNote(layoutNode.node.event.notePath);
      });
      g.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          void this.openNote(layoutNode.node.event.notePath);
        }
      });

      nodeGroup.appendChild(g);
    }
    svg.appendChild(nodeGroup);
    svg.appendChild(metaGroup);

    return svg;
  }

  /** Build a horizontal date-axis group: faint guide lines + date labels at
   *  appropriate intervals based on the active range (every day for 7d,
   *  every week for 30d, every 2 weeks for 90d, every month for All). */
  private buildDateAxis(
    layout: RenderedLayout,
    width: number,
    height: number,
  ): SVGGElement | null {
    if (layout.nodes.length === 0) return null;
    const tsList = layout.nodes.map((n) => effectiveProvenanceTimestamp(n.node.event));
    const tsMin = Math.min(...tsList);
    const tsMax = Math.max(...tsList);
    const span = tsMax - tsMin;
    if (span <= 0) return null;

    // Pick step in ms based on active date range so labels stay readable.
    const DAY = 24 * 60 * 60 * 1000;
    let stepMs: number;
    let formatTick: (d: Date) => string;
    if (this.dateRangeId === "7") {
      stepMs = DAY;
      formatTick = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } else if (this.dateRangeId === "30") {
      stepMs = 7 * DAY;
      formatTick = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } else if (this.dateRangeId === "90") {
      stepMs = 14 * DAY;
      formatTick = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } else {
      // "All" — pick an adaptive step so we get ≤8 ticks regardless of span.
      const targetTicks = 6;
      const raw = span / targetTicks;
      // Round to nearest day/week/month-ish bucket.
      const candidates = [DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 90 * DAY, 180 * DAY, 365 * DAY];
      stepMs = candidates.find((c) => c >= raw) ?? candidates[candidates.length - 1];
      formatTick = (d) =>
        stepMs >= 30 * DAY
          ? d.toLocaleDateString(undefined, { month: "short", year: "numeric" })
          : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }

    // Anchor ticks to midnight on the first tick at-or-before tsMin so the
    // labels read as round dates, not arbitrary fractional days.
    const startDate = new Date(tsMin);
    startDate.setHours(0, 0, 0, 0);
    let tickTs = startDate.getTime();
    while (tickTs > tsMin) tickTs -= stepMs;
    const ticks: number[] = [];
    while (tickTs <= tsMax + stepMs / 2) {
      if (tickTs >= tsMin - stepMs / 2) ticks.push(tickTs);
      tickTs += stepMs;
    }
    if (ticks.length === 0) return null;
    // Cap at ~10 ticks to avoid clutter on dense data.
    const stride = Math.max(1, Math.ceil(ticks.length / 10));
    const displayed = ticks.filter((_, i) => i % stride === 0);

    // Map a timestamp to y the same way computeLayout does.
    const innerHeight = Math.max(SVG_MIN_H - ROW_PAD_TOP - ROW_PAD_BOTTOM, ROW_MIN);
    const yFor = (ts: number): number => ROW_PAD_TOP + ((ts - tsMin) / span) * innerHeight;
    void height;

    const SVG = SVG_NS;
    const group = document.createElementNS(SVG, "g");
    group.setAttribute("class", "molbio-prov-timeline-date-axis");
    for (const tick of displayed) {
      const y = yFor(tick);
      // Faint horizontal guide line spanning the full lane area.
      const line = document.createElementNS(SVG, "line");
      line.setAttribute("class", "molbio-prov-timeline-date-axis-line");
      line.setAttribute("x1", String(LANE_PAD_X / 2));
      line.setAttribute("y1", y.toFixed(2));
      line.setAttribute("x2", String(width - LANE_PAD_X / 2));
      line.setAttribute("y2", y.toFixed(2));
      group.appendChild(line);
      // Date label, anchored at the right edge.
      const label = document.createElementNS(SVG, "text");
      label.setAttribute("class", "molbio-prov-timeline-date-axis-label");
      label.setAttribute("x", String(width - 6));
      label.setAttribute("y", (y - 3).toFixed(2));
      label.setAttribute("text-anchor", "end");
      label.textContent = formatTick(new Date(tick));
      group.appendChild(label);
    }
    return group;
  }

  private showDetail(node: ProvenanceTimelineNode): void {
    if (!this.detailEl || !this.detailContentEl) return;
    this.hoveredEventId = node.event.id;
    const titleEl = this.detailEl.querySelector<HTMLElement>(".molbio-prov-timeline-detail-title");
    if (titleEl) {
      // Use textContent then append a sibling badge so the existing reset
      // path (which sets textContent = "Event details") still wipes both
      // pieces cleanly without a dedicated child node to track.
      titleEl.textContent = node.event.kind;
      // If this event was auto-suffixed because the requested output path already
      // existed, render a "(renamed)" badge next to the title with the requested and
      // resolved paths. The data comes from the optional `outputCollision` field
      // (recorded as `ActivityMetadata.outputCollision`); events without it show no
      // badge.
      const collision = (node.event as { outputCollision?: { requested?: string; resolved?: string } })
        .outputCollision;
      if (
        collision
        && typeof collision.requested === "string"
        && collision.requested.length > 0
        && typeof collision.resolved === "string"
        && collision.resolved.length > 0
        && collision.requested !== collision.resolved
      ) {
        const badge = titleEl.createSpan({
          cls: "molbio-modal-hint--footnote molbio-modal-hint--inline",
          text: "(renamed)",
        });
        const collisionDescription =
          `Originally requested ${collision.requested}; auto-renamed to ${collision.resolved}`;
        badge.setAttribute(
          "aria-description",
          collisionDescription,
        );
        badge.setAttribute(
          "data-full-text",
          collisionDescription,
        );
        badge.setAttribute(
          "aria-label",
          collisionDescription,
        );
      }
    }
    const content = this.detailContentEl;
    content.empty();

    // Time and actor row: the absolute time is the visible label, and the
    // relative time ("3h ago") goes in the assistive description and tooltip text,
    // so both formats are available without cluttering the row.
    const meta = content.createDiv({ cls: "molbio-prov-timeline-detail-meta" });
    const absolute = formatProvenanceEventTime(node.event);
    const relative = formatProvenanceEventRelativeTime(node.event);
    const timeEl = meta.createSpan({
      text: absolute,
      cls: "molbio-prov-timeline-detail-time",
    });
    if (relative) {
      const timeDescription = `${relative} · ${absolute}`;
      timeEl.setAttribute("aria-description", timeDescription);
      timeEl.setAttribute("data-full-text", timeDescription);
      timeEl.setAttribute("aria-label", `${absolute} (${relative})`);
    }
    if (node.event.actor) {
      meta.createSpan({
        text: node.event.actor,
        cls: "molbio-prov-timeline-detail-actor",
      });
    }

    // Note path link row.
    const pathRow = content.createDiv({ cls: "molbio-prov-timeline-detail-path" });
    const pathLabel = pathRow.createSpan({
      text: "Note: ",
      cls: "molbio-prov-timeline-detail-path-label",
    });
    void pathLabel;
    pathRow.createSpan({
      text: node.event.notePath,
      cls: "molbio-prov-timeline-detail-path-value",
    });

    if (node.event.summary) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-summary",
        text: node.event.summary,
      });
    }

    // Temporal episode badges. Each row is omitted when its field is absent, so
    // events without episode data render without it.
    if (node.event.invalidatedBy) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-superseded",
        text: "Superseded by a later event",
      });
    }
    // Chain-depth badge: when the supersession chain from this event is longer
    // than EPISODE_CHAIN_DEPTH_WARN hops, the detail panel says so, since a long
    // fix-up trail may be worth consolidating.
    if (node.event.invalidatedBy && this.currentTimeline) {
      const events = this.currentTimeline.nodes.map((n) => n.event);
      // The row appears for any deep chain, including a corrupted cycle (so the user
      // is still prompted to fix it), but the wording depends on the reason:
      // cycle/dangling reads as "investigate", the others as "consider
      // consolidating".
      const chain = computeEpisodeChainDepth(events, node.event.id);
      if (chain.depth > EPISODE_CHAIN_DEPTH_WARN) {
        const row = content.createDiv({
          cls: "molbio-prov-timeline-detail-chain-depth",
        });
        row.createSpan({
          text: "Chain depth",
          cls: "molbio-prov-timeline-detail-key",
        });
        const tail = chain.reason === "cycle"
          ? " — cyclic chain detected, investigate"
          : chain.reason === "dangling"
            ? " — broken supersession reference, investigate"
            : chain.reason === "cap"
              ? " (capped) — consider consolidating"
              : " — consider consolidating";
        row.createSpan({
          text: `${chain.depth} hop${chain.depth === 1 ? "" : "s"}${tail}`,
          cls: "molbio-prov-timeline-detail-value",
        });
      }
    }
    if (
      typeof node.event.validFrom === "number"
      && node.event.validFrom !== node.event.timestamp
    ) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-validfrom",
        text: `Valid from ${formatTime(node.event.validFrom)}`,
      });
    }
    if (node.event.source) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-source",
        text: `Source: ${node.event.source}`,
      });
    }

    if (node.event.checksum) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-checksum",
        text: `sha256: ${shorten(node.event.checksum)}`,
      });
    }
    if (node.event.parentChecksum) {
      content.createDiv({
        cls: "molbio-prov-timeline-detail-checksum",
        text: `parent sha256: ${shorten(node.event.parentChecksum)}`,
      });
    }

    if (node.event.artifacts && node.event.artifacts.length > 0) {
      const list = content.createEl("ul", { cls: "molbio-prov-timeline-detail-artifacts" });
      for (const artifact of node.event.artifacts) {
        list.createEl("li", { text: artifact });
      }
    }

    const lineageRow = content.createDiv({ cls: "molbio-prov-timeline-detail-lineage" });
    lineageRow.createSpan({
      text: `${node.parents.length} parent${node.parents.length === 1 ? "" : "s"} · ${node.children.length} child${node.children.length === 1 ? "" : "ren"} · depth ${node.depth} · lane ${node.lane}`,
      cls: "molbio-prov-timeline-detail-lineage-text",
    });

    content.createDiv({
      cls: "molbio-prov-timeline-detail-hint",
      text: "Click to open the note.",
    });
  }

  private clearHover(): void {
    this.hoveredEventId = null;
  }

  /** Reset the detail side panel back to its empty/placeholder state. Used
   *  when a refresh wipes the nodes, so a stale "selected event" detail view
   *  doesn't ghost behind the empty timeline. */
  private resetDetailPanel(): void {
    if (!this.detailEl || !this.detailContentEl) return;
    const titleEl = this.detailEl.querySelector<HTMLElement>(
      ".molbio-prov-timeline-detail-title",
    );
    if (titleEl) titleEl.textContent = "Event details";
    const content = this.detailContentEl;
    content.empty();
    const placeholder = content.createDiv({
      cls: "molbio-prov-timeline-detail-placeholder",
    });
    const iconHost = placeholder.createSpan({
      cls: "molbio-prov-timeline-detail-placeholder-icon",
    });
    setIcon(iconHost, "mouse-pointer-click");
    placeholder.createDiv({
      cls: "molbio-prov-timeline-detail-empty",
      text: "Click a circle to see event details",
    });
    placeholder.createDiv({
      cls: "molbio-prov-timeline-detail-empty-sub",
      text: "Hovering also previews. Selecting opens the linked note.",
    });
    this.hoveredEventId = null;
  }

  private async openNote(path: string): Promise<void> {
    if (!path) return;
    try {
      await this.app.workspace.openLinkText(path, "", false);
      this.close();
    } catch (err) {
      notify.error(`Could not open ${path}`, err);
    }
  }

  private async runRefresh(): Promise<void> {
    if (!this.refreshHandler) {
      // Without a handler we can still re-render with the current data — the
      // user might have toggled something between refreshes.
      this.refreshAll();
      return;
    }
    // Overlay the timeline area while the bootstrap re-walks activity logs.
    // Cached scans under 150 ms skip the overlay entirely (debounced). Setting
    // `aria-busy` lets assistive tech report "busy" during the scan and "idle"
    // once results paint (or the scan fails).
    if (this.timelineWrapEl) this.timelineWrapEl.setAttribute("aria-busy", "true");
    const loading = this.timelineWrapEl
      ? showLoadingOverlay(this.timelineWrapEl, {
          text: "Scanning vault for events…",
        })
      : null;
    try {
      const next = await this.refreshHandler();
      loading?.update(
        `Loaded ${next.events.length} event${next.events.length === 1 ? "" : "s"}`,
      );
      this.events = next.events;
      this.knownPaths = [...(next.knownPaths ?? this.knownPaths)];
      this.allKinds = collectKinds(this.events);
      this.refreshKindChips();
      loading?.hide();
      this.refreshAll();
    } catch (err) {
      loading?.hide();
      notify.error("Could not refresh provenance timeline", err);
    } finally {
      if (this.timelineWrapEl) this.timelineWrapEl.setAttribute("aria-busy", "false");
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Layout helpers (pure)
// ────────────────────────────────────────────────────────────────────────────

/** A label's width in the drawing's units. */
type MeasureLabel = (text: string) => number;

/** Measures a label in the drawing's type; an average letter where there is no canvas. */
function labelMeasurer(host: HTMLElement): MeasureLabel {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = document.createElement("canvas").getContext("2d");
    if (ctx) ctx.font = `${NODE_LABEL_PX}px ${getComputedStyle(host).fontFamily || "sans-serif"}`;
  } catch {
    ctx = null;
  }
  const widths = new Map<string, number>();
  return (text) => {
    let width = widths.get(text);
    if (width === undefined) {
      width = ctx?.measureText(text).width ?? text.length * NODE_LABEL_CHAR_WIDTH;
      widths.set(text, width);
    }
    return width;
  };
}

/** `room` is the width the card has for the drawing (0 when unknown). */
function computeLayout(timeline: ProvenanceTimeline, room: number, measure: MeasureLabel): RenderedLayout {
  if (timeline.nodes.length === 0) {
    return { nodes: [], width: SVG_MIN_W, height: SVG_MIN_H, laneGap: LANE_GAP };
  }
  const labels = timeline.nodes.map(({ event }) => {
    const day = formatProvenanceEventDay(event);
    const note = (event.notePath.split("/").pop() || event.notePath).replace(/\.md$/i, "");
    const dayX = NODE_LABEL_X + measure(truncate(event.kind, NODE_LABEL_MAX_CHARS)) + NODE_DAY_GAP;
    return { day, dayX, note };
  });
  // Lanes are as wide as the kind and day need. They widen for the notes' names while the drawing still fits the card.
  const longest = (widths: number[]): number => Math.ceil(widths.reduce((max, w) => Math.max(max, w), 0)) + NODE_LABEL_LANE_CLEARANCE;
  const least = Math.max(laneGapFor(timeline), longest(labels.map((l) => l.dayX + measure(l.day))));
  const wanted = longest(labels.map((l) => NODE_LABEL_X + Math.min(NODE_NOTE_MAX_WIDTH, measure(l.note))));
  const tsList = timeline.nodes.map((n) => effectiveProvenanceTimestamp(n.event));
  const tsMin = Math.min(...tsList);
  const tsMax = Math.max(...tsList);
  // Right of the last lane the date axis's labels ("Dec 2026") keep their own room.
  const axisLabel = tsMax > tsMin ? measure(new Date(tsMax).toLocaleDateString(undefined, { month: "short", year: "numeric" })) : 0;
  const padRight = Math.max(LANE_PAD_X, Math.ceil(axisLabel));
  const fits = room > 0 ? Math.floor((room - LANE_PAD_X - padRight) / Math.max(1, timeline.laneCount)) : wanted;
  const laneGap = Math.max(least, Math.min(wanted, fits));
  const noteRoom = laneGap - NODE_LABEL_X - NODE_LABEL_LANE_CLEARANCE;
  const cut = (note: string): string => {
    let shown = note;
    for (let max = Math.min(note.length, Math.ceil((note.length * noteRoom) / measure(note))); measure(shown) > noteRoom && max > 0; max--) {
      shown = middleTruncate(note, max);
    }
    return shown;
  };

  // Y axis: timestamp range → pixels. Linear interpolation between min/max
  // so dense bursts compress and quiet weeks remain visible without huge
  // gaps. Each event guarantees a minimum row height for legibility.
  const range = Math.max(1, tsMax - tsMin);
  const nMinRows = Math.max(2, timeline.nodes.length);
  const innerHeight = Math.max(SVG_MIN_H - ROW_PAD_TOP - ROW_PAD_BOTTOM, ROW_MIN * (nMinRows - 1));
  const height = innerHeight + ROW_PAD_TOP + ROW_PAD_BOTTOM;
  const width = Math.max(
    SVG_MIN_W,
    LANE_PAD_X + Math.max(1, timeline.laneCount) * laneGap + padRight,
  );

  // Track per-lane "last y" so equal-timestamp events on different lanes do
  // not stack on top of each other; we nudge them down a few pixels.
  const lastYByLane = new Map<number, number>();
  const kindColors = new Map<string, string>();

  const nodes: LayoutNode[] = timeline.nodes.map((node, i) => {
    const t = effectiveProvenanceTimestamp(node.event);
    const fraction = range > 0 ? (t - tsMin) / range : 0;
    let y = ROW_PAD_TOP + fraction * innerHeight;
    const last = lastYByLane.get(node.lane);
    if (last != null && y - last < NODE_BLOCK_HEIGHT) {
      y = last + NODE_BLOCK_HEIGHT;
    }
    lastYByLane.set(node.lane, y);
    const x = laneX(node.lane, laneGap);
    return {
      node,
      x,
      y,
      color: colorForKind(node.event.kind, kindColors),
      ...labels[i],
      noteShown: cut(labels[i].note),
    };
  });

  // Re-emit width/height to cover events that overflow due to nudges.
  const maxY = nodes.reduce((acc, n) => Math.max(acc, n.y), 0);
  const finalHeight = Math.max(height, maxY + ROW_PAD_BOTTOM);
  return { nodes, width, height: finalHeight, laneGap };
}

/**
 * A label sits to the right of its dot, so neighbouring lanes must be further apart than
 * the longest label is wide, or events at the same time print their names over each other.
 */
function laneGapFor(timeline: ProvenanceTimeline): number {
  const longest = timeline.nodes.reduce(
    (max, node) => Math.max(max, Math.min(node.event.kind.length, NODE_LABEL_MAX_CHARS)),
    0,
  );
  const needed = NODE_LABEL_X + longest * NODE_LABEL_CHAR_WIDTH + NODE_LABEL_LANE_CLEARANCE;
  return Math.max(LANE_GAP, Math.ceil(needed));
}

function laneX(lane: number, laneGap: number): number {
  return LANE_PAD_X + lane * laneGap;
}

function buildEdgePath(parent: LayoutNode, child: LayoutNode): string {
  // Slight S-curve so visual flow reads top→down with a gentle lateral hop
  // when parent and child sit on different lanes.
  const x1 = parent.x;
  const y1 = parent.y;
  const x2 = child.x;
  const y2 = child.y;
  if (x1 === x2) {
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} L ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  }
  const midY = (y1 + y2) / 2;
  return (
    `M ${x1.toFixed(2)} ${y1.toFixed(2)} ` +
    `C ${x1.toFixed(2)} ${midY.toFixed(2)} ` +
    `${x2.toFixed(2)} ${midY.toFixed(2)} ` +
    `${x2.toFixed(2)} ${y2.toFixed(2)}`
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers (pure)
// ────────────────────────────────────────────────────────────────────────────

function collectKinds(events: readonly ProvenanceEvent[]): string[] {
  const seen = new Set<string>();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (typeof ev.kind !== "string") continue;
    const k = ev.kind.trim() || "other";
    seen.add(k);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/**
 * Resolve the dot color for a kind from a body-scoped CSS variable (so mono
 * mode and other themes remap it), falling back to the chromatic hex only when
 * the variable is undefined.
 */
function colorForKind(kind: string, cache?: Map<string, string>): string {
  const k = (kind || "other").toLowerCase();
  if (cache) {
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
  }
  const varName = KIND_VAR[k] ?? KIND_FALLBACK_VAR;
  const hex = KIND_HEX_FALLBACK[k] ?? KIND_FALLBACK_HEX;
  let result = hex;
  // getComputedStyle on document.body picks up the `body.molbio-theme-mono`
  // overrides.
  try {
    const resolved = getComputedStyle(document.body).getPropertyValue(varName).trim();
    if (resolved) result = resolved;
  } catch {
    // SSR/test environments without document.body — fall through to hex.
  }
  if (cache) {
    cache.set(k, result);
  }
  return result;
}

function formatTime(timestamp: number): string {
  return formatProvenanceEventTime({ timestamp });
}

function shorten(hash: string): string {
  return hash.length > 14 ? `${hash.slice(0, 14)}…` : hash;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}
