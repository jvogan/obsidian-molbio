/**
 * index-health-modal.ts — Graph/Debug Health Panel.
 *
 * Surfaces the metrics that `IndexBase`, the per-file extract cache, and
 * the three index subclasses (Graph, Conflicts, Similarity) already
 * collect. These counters are otherwise only available from `getMetrics()`
 * returns, invisible to users + developers debugging a
 * slow vault. This panel makes them inspectable, exportable, and gives
 * an in-app handle to force-rebuild when caches drift.
 *
 * Surfaces shown:
 *
 *   1. Per-index card (×3): state chip, rebuild/hit/staleskip counts,
 *      last-build duration, last-build error (truncated), and the
 *      incremental-delta ratio (graph index only). The graph card also
 *      shows the per-file cache totals and the live snapshot path count.
 *
 *   2. Per-file cache card: total entries, hits, misses, hit ratio,
 *      eviction count. The cache is owned by `MolBioGraphIndex` but
 *      shared with `ConflictsIndex`, so this card is the
 *      single source of truth.
 *
 *   3. Vault rollup: total notes, plasmid notes, inventory notes.
 *
 *   4. Actions row: Force full rebuild (graph), Force full rebuild
 *      (all), Clear per-file cache, Export as JSON. The export copies
 *      the current `HealthSnapshot` (including the plugin manifest
 *      version) to the clipboard, ready to paste into a bug report.
 *
 * Polling strategy:
 *
 *   - Modal opens → start a 1s interval that recaptures the snapshot
 *     and updates only the changed text nodes (no DOM rebuild). This
 *     keeps the panel calm — no flicker, no layout jumps.
 *   - Vault and metadata events maintain note counts by path. A 60s full
 *     reconciliation catches any missed event while the modal is open.
 *   - Visibility hidden (page covered) → pause the interval. Visibility
 *     back → resume.
 *   - Modal closes → clear timers and detach event listeners.
 *
 * Force-rebuild buttons show inline status (not a Notice toast) so the
 * panel stays self-contained. The buttons are disabled while the
 * rebuild is in flight; when it lands, the status row clears and the
 * fresh metrics are picked up by the next poll tick.
 */
import { App, Plugin, TFile, setIcon, type EventRef, type TAbstractFile } from "obsidian";
import { notify } from "../util/notify";
import { graphIndex } from "../molbio-graph-index";
import { conflictsIndex } from "../conflicts-index";
import { similarityIndex } from "../similarity-index";
import { MolBioModal } from "./molbio-modal";
import {
  captureHealthSnapshot,
  indexHealthGuidance,
  formatRelativeTime,
  truncateError,
  type HealthSnapshot,
  type IndexMetricsSnapshot,
  type VaultSnapshot,
  VaultHealthCounts,
} from "./index-health-snapshot";

// ────────────────────────────────────────────────────────────────────────────
// Public bootstrap
// ────────────────────────────────────────────────────────────────────────────

/**
 * Open the Index Health Panel. Accepted by `main.ts` as the
 * command-palette callback.
 */
export function openIndexHealthModal(app: App, plugin: Plugin): void {
  new IndexHealthModal(app, plugin).open();
}

/**
 * Metric help text helper.
 *
 * Diagnostic panels avoid hover poppers over dense
 * metric grids. Keep the explanation programmatic and searchable without
 * creating native or Obsidian tooltip chrome.
 *
 * Use everywhere metric help text is added so the 33+ Index Health
 * surfaces (metric labels, value cells, state chip, error row, version chip)
 * carry consistent low-chaos semantics.
 */
function passiveMetricDescription(el: HTMLElement, text: string): void {
  el.setAttribute("aria-description", text);
  el.setAttribute("data-full-text", text);
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/** Default poll cadence — 1s. */
const POLL_MS = 1000;
const RECONCILE_MS = 60_000;

/** Display label for each `IndexBaseState` value. The chip uses these
 * verbatim so they need to stay short + lowercase. */
const STATE_LABELS: Record<string, string> = {
  init: "init",
  building: "building",
  ready: "ready",
  stale: "stale",
  error: "error",
  disposed: "disposed",
};

/**
 * explanatory metadata for every metric row + the state
 * chip. Metric labels carry one-line explanations without hover chrome so
 * newcomers don't need to read the
 * source to learn what each counter means. Keys correspond to the
 * `liveCells` Map keys (`<indexKey>.<field>`) — the same stable
 * identifier the live-update path uses. We keep the strings concise
 * (one sentence each) so the tooltip fits in Obsidian's default panel
 * size without scroll. */
const METRIC_TOOLTIPS: Record<string, string> = {
  // State chip — the only non-row tooltip target. Wired in
  // `buildIndexCard()` with the `${key}.state` key.
  "graph.state":
    "Index lifecycle: init / building / ready / stale / error / disposed. " +
    "Building is normal during cold start or after vault changes.",
  "conflicts.state":
    "Index lifecycle: init / building / ready / stale / error / disposed. " +
    "Building is normal during cold start or after vault changes.",
  "similarity.state":
    "Index lifecycle: init / building / ready / stale / error / disposed. " +
    "Building is normal during cold start or after vault changes.",

  // Per-index base metrics (rendered on all three cards).
  "graph.rebuildCount":
    "Total full rebuilds of this index since the plugin loaded.",
  "graph.hitCount":
    "Lookups served from the cached snapshot without rebuilding.",
  "graph.staleSkipCount":
    "Rebuilds that landed but didn't cache — the cache was already " +
    "dirty from a newer change. Higher = more churn.",
  "graph.concurrentWaiterCount":
    "Requests from the interface or MCP clients that arrived while a rebuild was " +
    "running and waited for it to finish.",
  "graph.buildTokenBumps":
    "Times this index was reset because the vault it was built for changed. " +
    "A reset drops the cache and discards any rebuild still running.",
  "graph.lastBuildMs":
    "Wall-clock duration of the most recent full rebuild.",
  "graph.lastBuiltAt":
    "Time since this index last finished rebuilding. Lower = fresher.",
  "graph.lastInvalidatedAt":
    "Time since this index was last marked stale. A value below " +
    "Last built means a rebuild is overdue.",

  "conflicts.rebuildCount":
    "Total full rebuilds of this index since the plugin loaded.",
  "conflicts.hitCount":
    "Lookups served from the cached snapshot without rebuilding.",
  "conflicts.staleSkipCount":
    "Rebuilds that landed but didn't cache — the cache was already " +
    "dirty from a newer change.",
  "conflicts.concurrentWaiterCount":
    "Requests from the interface or MCP clients that arrived while a rebuild was " +
    "running and waited for it to finish.",
  "conflicts.buildTokenBumps":
    "Times this index was reset because the vault it was built for changed. " +
    "A reset drops the cache and discards any rebuild still running.",
  "conflicts.lastBuildMs":
    "Wall-clock duration of the most recent full rebuild.",
  "conflicts.lastBuiltAt":
    "Time since this index last finished rebuilding.",
  "conflicts.lastInvalidatedAt":
    "Time since this index was last marked stale.",

  "similarity.rebuildCount":
    "Total full rebuilds of this index since the plugin loaded.",
  "similarity.hitCount":
    "Lookups served from the cached snapshot without rebuilding.",
  "similarity.staleSkipCount":
    "Rebuilds that landed but didn't cache — the cache was already " +
    "dirty from a newer change.",
  "similarity.concurrentWaiterCount":
    "Requests from the interface or MCP clients that arrived while a rebuild was " +
    "running and waited for it to finish.",
  "similarity.buildTokenBumps":
    "Times this index was reset because the vault it was built for changed. " +
    "A reset drops the cache and discards any rebuild still running.",
  "similarity.lastBuildMs":
    "Wall-clock duration of the most recent full rebuild.",
  "similarity.lastBuiltAt":
    "Time since this index last finished rebuilding.",
  "similarity.lastInvalidatedAt":
    "Time since this index was last marked stale.",

  // Graph-only extras (incremental-delta metrics).
  "graph.incrementalRatio":
    "Share of changes applied incrementally instead of by a full rebuild, as a " +
    "percentage. High values (>80%) mean most vault edits skip the full rebuild.",
  "graph.deltaApplyCount":
    "Successful per-path delta applications since plugin load.",
  "graph.deltaFallbackCount":
    "Delta attempts that fell back to a full rebuild. Higher = the " +
    "delta path is missing cases or the change set was non-local.",
  "graph.lastDeltaApplyMs":
    "Wall-clock duration of the most recent delta apply.",
  "graph.snapshotPathCount":
    "Per-path slices currently held in the cached snapshot.",

  // Conflicts extras (shared per-file cache).
  "conflicts.perFileCacheHits":
    "Per-file extract cache hits attributable to the conflicts index " +
    "(shares the cache owned by the graph index).",
  "conflicts.perFileCacheSize":
    "Number of file entries currently held in the shared per-file " +
    "extract cache.",

  // Similarity extras.
  "similarity.totalNotes":
    "Tagged notes in the lineage graph scored for shared MolBio metadata. " +
    "Sequence similarity graph builds are separate and do not change this count.",
  "similarity.totalPairs":
    "Lineage-note pairs above the structural metadata threshold. This does not count sequence matches.",

  // Per-file cache card.
  "perFileCache.entries":
    "File entries currently held in the per-file extract cache.",
  "perFileCache.hits":
    "Lookups served from the per-file extract cache without re-reading " +
    "the note from disk.",
  "perFileCache.misses":
    "Lookups that had to re-read and re-parse the note from disk.",
  "perFileCache.hitRatio":
    "Share of lookups answered from the cache (hits divided by hits plus misses). " +
    "Values above 0.95 are healthy.",
  "perFileCache.evictions":
    "Entries removed from the per-file cache because it filled up or the " +
    "note changed.",

  // Vault rollup.
  "vault.totalNotes":
    "Total markdown notes in the vault, regardless of molbio-kind.",
  "vault.plasmidNotes":
    "Notes with molbio-kind: plasmid (or type: plasmid).",
  "vault.inventoryNotes":
    "Notes with molbio-kind: inventory.",
  "vault.stockNotes":
    "Notes with molbio-kind: stock (distinct from inventory).",
};

export class IndexHealthModal extends MolBioModal {
  private readonly plugin: Plugin;

  /** setInterval handle for the 1s poll loop. Null when paused or
   *  before onOpen completes. */
  private pollTimer: number | null = null;
  private reconcileTimer: number | null = null;
  private vaultCounts: VaultHealthCounts<TFile> | null = null;
  private readonly vaultEvents: EventRef[] = [];
  private metadataEvent: EventRef | null = null;
  private countsRefreshQueued = false;

  /** Bound visibilitychange listener so we can detach on close. */
  private readonly visHandler: () => void;

  /** Inline status for the action buttons. Cleared after the
   *  force-rebuild settles. */
  private actionStatus: HTMLElement | null = null;
  /** Set when a force-rebuild is in flight; disables buttons + flips
   *  aria-busy on the live region. */
  private actionInFlight = false;

  /** Live cell handles, keyed by a stable path so updateMetrics() can
   *  rewrite just the text content without rebuilding the DOM. */
  private liveCells: Map<string, HTMLElement> = new Map();

  /** Cached snapshot from the most recent poll. Null pre-open. */
  private latestSnapshot: HealthSnapshot | null = null;

  constructor(app: App, plugin: Plugin) {
    super(app, { title: "Index health" });
    this.plugin = plugin;
    this.visHandler = (): void => {
      if (typeof document === "undefined") return;
      if (document.hidden) {
        this.stopPolling();
      } else {
        this.startPolling();
        // Run one tick immediately so the panel shows fresh data on
        // resume rather than waiting up to POLL_MS for the next tick.
        this.refresh();
      }
    };
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    this.modalEl.addClass("molbio-index-health-dialog");
    contentEl.empty();
    contentEl.addClass("molbio-index-health-modal");

    this.buildLayout();
    this.startVaultCounts();
    // Kick the three indexes BEFORE the first refresh so
    // the synchronous prefix of `getOrInit` populates `buildPromise`
    // before refresh captures the snapshot. The initial render then
    // shows state=building instead of a 1-second window of state=init
    // (the panel's poll loop would otherwise catch up on the next tick).
    //
    // Kick the three indexes on open so the
    // panel shows live metrics instead of all-zeros + "init" on a cold
    // start. Fire-and-forget; the 1s poll loop picks up the build
    // metrics. Errors per-index are independent and surface in their
    // respective card error-row, so we swallow exceptions here.
    void Promise.all([
      graphIndex.getOrInit(this.app).catch(() => undefined),
      conflictsIndex.getOrInit(this.app).catch(() => undefined),
      similarityIndex.getOrInit(this.app).catch(() => undefined),
    ]);
    this.refresh();
    this.startPolling();
    this.contentEl.setAttribute("tabindex", "-1");
    window.requestAnimationFrame(() => {
      if (this.contentEl.isConnected) this.contentEl.focus({ preventScroll: true });
    });

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.visHandler);
    }

    // Keyboard: Esc closes (Obsidian default), Cmd/Ctrl+E exports JSON
    // for power users who don't want to mouse to the action button.
    this.scope.register(["Mod"], "e", () => {
      void this.exportSnapshotAsJson();
      return false;
    });
  }

  onClose(): void {
    this.stopPolling();
    this.stopVaultCounts();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visHandler);
    }
    this.liveCells.clear();
    this.actionStatus = null;
    this.latestSnapshot = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ── Poll loop ─────────────────────────────────────────────────────────────

  /**
   * Begin the 1s poll. Idempotent — re-entry returns immediately. The
   * timer is paused on `visibilitychange → hidden` and resumed on
   * `visibilitychange → visible`.
   */
  private startPolling(): void {
    if (this.pollTimer !== null) return;
    if (typeof window === "undefined") return;
    this.pollTimer = window.setInterval(() => {
      this.refresh();
    }, POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return;
    if (typeof window !== "undefined") {
      window.clearInterval(this.pollTimer);
    }
    this.pollTimer = null;
  }

  /**
   * Capture a fresh snapshot + update the live cells. This is the only
   * place that touches the indexes during the modal's open lifetime
   * — everything else routes through it.
   */
  private refresh(): void {
    const snap = this.captureSnapshot();
    this.latestSnapshot = snap;
    this.updateLiveCells(snap);
  }

  private captureSnapshot(): HealthSnapshot {
    return captureHealthSnapshot({
      graphIndex,
      conflictsIndex,
      similarityIndex,
      perFileCache: graphIndex.getPerFileCache(),
      manifest: { version: this.plugin.manifest.version ?? "0.0.0" },
      collectVaultStats: () => this.vaultCounts?.snapshot() ?? null,
    });
  }

  private startVaultCounts(): void {
    const counts = new VaultHealthCounts<TFile>((file) =>
      this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined,
    );
    this.vaultCounts = counts;
    const reconcile = (): void => {
      try {
        counts.reconcile(this.app.vault.getMarkdownFiles());
        this.queueCountsRefresh();
      } catch { /* The next reconciliation retries if the vault is unavailable. */ }
    };
    reconcile();
    const update = (file: TAbstractFile): void => {
      if (file instanceof TFile && this.app.vault.getAbstractFileByPath(file.path) === file) {
        counts.update(file);
        this.queueCountsRefresh();
      }
    };
    this.vaultEvents.push(
      this.app.vault.on("create", update),
      this.app.vault.on("modify", update),
      this.app.vault.on("delete", (file) => {
        counts.remove(file.path);
        this.queueCountsRefresh();
      }),
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) counts.rename(file, oldPath);
        else counts.remove(oldPath);
        this.queueCountsRefresh();
      }),
    );
    this.metadataEvent = this.app.metadataCache.on("changed", update);
    this.reconcileTimer = window.setInterval(reconcile, RECONCILE_MS);
  }

  private queueCountsRefresh(): void {
    if (this.countsRefreshQueued) return;
    this.countsRefreshQueued = true;
    queueMicrotask(() => {
      this.countsRefreshQueued = false;
      if (this.vaultCounts) this.refresh();
    });
  }

  private stopVaultCounts(): void {
    if (this.reconcileTimer !== null) window.clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    for (const event of this.vaultEvents.splice(0)) this.app.vault.offref(event);
    if (this.metadataEvent) this.app.metadataCache.offref(this.metadataEvent);
    this.metadataEvent = null;
    this.vaultCounts = null;
  }

  // ── DOM build ─────────────────────────────────────────────────────────────

  private buildLayout(): void {
    const root = this.contentEl.createDiv({
      cls: "molbio-index-health-root",
    });

    // No separate visually-hidden live region.
    // The visible inline action-status (`.molbio-index-health-actions-
    // status` built in `buildActionsRow`) already carries `aria-live=
    // "polite"` + `aria-busy` and is the single source of SR
    // announcements for force-rebuild / clear-cache / export.

    // All-clear banner. Lives above the index cards
    // so a healthy vault sees a positive summary first. Hidden while
    // there are errors; replaced by an "X issues" warning chip in that
    // case. Updated on every poll via updateBanner().
    this.buildBanner(root);
    this.buildVaultCard(root);

    this.buildActionsRow(root);

    const details = root.createEl("details", { cls: "molbio-index-health-details" });
    details.createEl("summary", { text: "Details" });
    this.buildHeader(details);

    // Indexes section.
    const indexesGrid = details.createDiv({
      cls: "molbio-index-health-indexes",
    });
    this.buildIndexCard(indexesGrid, "graph", "MolBio Graph Index", "graph");
    this.buildIndexCard(indexesGrid, "conflicts", "Conflicts Index", "git-merge");
    this.buildIndexCard(indexesGrid, "similarity", "Structural Similarity Index", "share-2");

    this.buildPerFileCacheCard(details);
  }

  /**
   * Top-level health banner. Two visual modes,
   * toggled on each poll via `.is-healthy` / `.is-warning`:
   *
   *   - Healthy (no errors, no stale indexes): accent-green border,
   *     "All indexes healthy" + last-rebuild timestamp.
   *   - Warning (≥1 error or ≥1 stale state): muted warning chrome,
   *     "X issue(s)" + breakdown.
   *
   * Pure CSS toggle — the DOM structure is built once here so updates
   * are setText-only (preserves the modal's calm-UI promise: zero
   * layout jumps on the 1s poll tick).
   */
  private buildBanner(root: HTMLElement): void {
    const banner = root.createDiv({
      cls: "molbio-index-health-banner is-healthy",
    });
    const iconHost = banner.createSpan({
      cls: "molbio-index-health-banner-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, "check-circle");
    const text = banner.createDiv({
      cls: "molbio-index-health-banner-text",
    });
    text.createEl("h3", {
      cls: "molbio-index-health-banner-title",
      text: "Checking indexed notes…",
    });
    text.createEl("p", {
      cls: "molbio-index-health-banner-subtitle",
      text: "",
    });
    // Register cells for poll-time updates.
    this.liveCells.set("banner.root", banner);
    this.liveCells.set("banner.icon", iconHost);
    this.liveCells.set("banner.title", text.children[0] as HTMLElement);
    this.liveCells.set("banner.subtitle", text.children[1] as HTMLElement);
  }

  private buildHeader(root: HTMLElement): void {
    const header = root.createDiv({ cls: "molbio-index-health-header" });
    const titleWrap = header.createDiv({ cls: "molbio-index-health-header-text" });
    titleWrap.createEl("h3", {
      cls: "molbio-index-health-section-title",
      text: "Index metrics",
    });
    titleWrap.createEl("p", {
      cls: "molbio-index-health-section-desc",
      text: "Live cache and rebuild status.",
    });

    const versionChip = header.createDiv({
      cls: "molbio-index-health-version-chip",
    });
    // Keep version help passive so the
    // metric grid does not create hover poppers. Embed
    // the version inline (identifying aria-label
    // shape: "Plugin version 1.2.3 — ...").
    const versionStr = this.plugin.manifest.version ?? "unknown";
    passiveMetricDescription(
      versionChip,
      `Plugin version ${versionStr} — Include this in bug reports along with ` +
      "the JSON export so issues can be tied to a specific build.",
    );
    versionChip.createSpan({
      cls: "molbio-index-health-version-label",
      text: "v",
    });
    versionChip.createSpan({
      cls: "molbio-index-health-version-value",
      text: this.plugin.manifest.version ?? "—",
    });
  }

  /**
   * Build one index card (graph / conflicts / similarity). The fields
   * are stable; only the text content is updated on poll. Extras vary
   * per index — the graph card adds incremental-delta metrics, the
   * conflicts + graph cards add per-file cache projections, and the
   * similarity card adds totalNotes/totalPairs.
   */
  private buildIndexCard(
    parent: HTMLElement,
    key: "graph" | "conflicts" | "similarity",
    label: string,
    icon: string,
  ): void {
    const card = parent.createDiv({
      cls: `molbio-index-health-card molbio-index-health-card-${key}`,
    });

    const head = card.createDiv({ cls: "molbio-index-health-card-head" });
    const iconHost = head.createSpan({
      cls: "molbio-index-health-card-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, icon);
    head.createEl("h4", {
      cls: "molbio-index-health-card-title",
      text: label,
    });

    const stateChip = head.createSpan({
      cls: "molbio-index-health-state-chip is-init",
      attr: { "data-key": `${key}.state`, role: "status" },
      text: "init",
    });
    // prime dataset.state so updateIndexCard's
    // change-detection guard treats the initial "init" state as the
    // baseline and won't redundantly re-apply on the first poll tick.
    stateChip.dataset.state = "init";
    // explain the state chip with passive metadata so the
    // dense card header does not create hover chrome.
    const stateTooltip = METRIC_TOOLTIPS[`${key}.state`];
    if (stateTooltip) {
      passiveMetricDescription(stateChip, stateTooltip);
    }
    this.liveCells.set(`${key}.state`, stateChip);

    // Metric grid: 2-column key/value rows.
    const grid = card.createDiv({ cls: "molbio-index-health-metric-grid" });
    this.metricRow(grid, key, "rebuildCount", "Rebuilds");
    this.metricRow(grid, key, "hitCount", "Cache hits");
    this.metricRow(grid, key, "staleSkipCount", "Stale skips");
    this.metricRow(grid, key, "concurrentWaiterCount", "Shared waiters");
    this.metricRow(grid, key, "buildTokenBumps", "Index resets");
    this.metricRow(grid, key, "lastBuildMs", "Build duration");
    this.metricRow(grid, key, "lastBuiltAt", "Last built");
    this.metricRow(grid, key, "lastInvalidatedAt", "Last invalidated");

    if (key === "graph") {
      // Incremental-delta metrics — headline of the
      // graph card. The ratio is the single most useful diagnostic for
      // whether deltas are working in production.
      this.metricRow(grid, key, "incrementalRatio", "Incremental");
      this.metricRow(grid, key, "deltaApplyCount", "Deltas applied");
      this.metricRow(grid, key, "deltaFallbackCount", "Delta fallbacks");
      this.metricRow(grid, key, "lastDeltaApplyMs", "Last delta");
      this.metricRow(grid, key, "snapshotPathCount", "Snapshot paths");
    } else if (key === "conflicts") {
      // conflicts shares the graph's per-file cache. The
      // overlay surface lets users see the cache is hitting on this
      // consumer too without flipping between cards.
      this.metricRow(grid, key, "perFileCacheHits", "Per-file cache hits");
      this.metricRow(grid, key, "perFileCacheSize", "Per-file cache size");
    } else if (key === "similarity") {
      this.metricRow(grid, key, "totalNotes", "Tagged lineage notes scored");
      this.metricRow(grid, key, "totalPairs", "Metadata pairs above threshold");
    }

    // Error row — hidden by default; revealed when `lastBuildError` is
    // set. Truncated to ~240 chars for inline display; the full message
    // is in the JSON export.
    const errorRow = card.createDiv({
      cls: "molbio-index-health-error-row is-hidden",
      attr: { role: "alert" },
    });
    // explain that this row shows the most recent rebuild
    // error. The error string itself is rendered inline (truncated); the full
    // message is in the JSON export.
    passiveMetricDescription(
      errorRow,
      "Most recent rebuild error for this index. Empty when there have " +
      "been no errors. Truncated to 240 chars; the full message is in the " +
      "JSON export (Export as JSON button).",
    );
    const errIcon = errorRow.createSpan({
      cls: "molbio-index-health-error-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(errIcon, "alert-triangle");
    const errMsg = errorRow.createSpan({
      cls: "molbio-index-health-error-msg",
    });
    this.liveCells.set(`${key}.errorRow`, errorRow);
    this.liveCells.set(`${key}.errorMsg`, errMsg);
  }

  /**
   * One key/value row inside a metric grid. The value cell is wired
   * into `liveCells` under a stable key so `updateLiveCells` can
   * rewrite its text without touching the DOM structure.
   *
   * if explanatory copy is registered in `METRIC_TOOLTIPS` for
   * `${indexKey}.${field}` we attach it to BOTH the label and the value cell
   * passively. This lets users learn the meaning of "stale skip count" /
   * "incremental ratio" / etc. without adding hover poppers to the panel.
   */
  private metricRow(
    grid: HTMLElement,
    indexKey: string,
    field: string,
    label: string,
  ): void {
    const cellKey = `${indexKey}.${field}`;
    const labelEl = grid.createDiv({
      cls: "molbio-index-health-metric-label",
      text: label,
    });
    const valueEl = grid.createDiv({
      cls: "molbio-index-health-metric-value",
      text: "—",
      attr: { "data-key": cellKey },
    });
    const tooltip = METRIC_TOOLTIPS[cellKey];
    if (tooltip) {
      // Attach to both halves so either the label or value carries the same
      // passive explanation without a hover popup.
      passiveMetricDescription(labelEl, tooltip);
      passiveMetricDescription(valueEl, tooltip);
    }
    this.liveCells.set(cellKey, valueEl);
  }

  private buildPerFileCacheCard(root: HTMLElement): void {
    const card = root.createDiv({
      cls: "molbio-index-health-card molbio-index-health-cache-card",
    });
    const head = card.createDiv({ cls: "molbio-index-health-card-head" });
    const iconHost = head.createSpan({
      cls: "molbio-index-health-card-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, "database");
    head.createEl("h4", {
      cls: "molbio-index-health-card-title",
      text: "Per-file extract cache",
    });
    head.createSpan({
      cls: "molbio-index-health-card-subtitle",
      text: "Owned by the graph index; the conflicts index reuses the same cache.",
    });

    const grid = card.createDiv({ cls: "molbio-index-health-metric-grid" });
    this.metricRow(grid, "perFileCache", "entries", "Entries");
    this.metricRow(grid, "perFileCache", "hits", "Hits");
    this.metricRow(grid, "perFileCache", "misses", "Misses");
    this.metricRow(grid, "perFileCache", "hitRatio", "Hit ratio");
    this.metricRow(grid, "perFileCache", "evictions", "Evictions");
  }

  private buildVaultCard(root: HTMLElement): void {
    const card = root.createDiv({
      cls: "molbio-index-health-card molbio-index-health-vault-card",
    });
    const head = card.createDiv({ cls: "molbio-index-health-card-head" });
    const iconHost = head.createSpan({
      cls: "molbio-index-health-card-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, "folder-tree");
    head.createEl("h4", {
      cls: "molbio-index-health-card-title",
      text: "Vault snapshot",
    });

    const grid = card.createDiv({ cls: "molbio-index-health-metric-grid" });
    this.metricRow(grid, "vault", "totalNotes", "Total notes");
    this.metricRow(grid, "vault", "plasmidNotes", "Plasmid notes");
    this.metricRow(grid, "vault", "inventoryNotes", "Inventory notes");
    // split out "Stock notes" from "Inventory notes" so
    // each row's count matches its label. The vault snapshot's
    // `stockNotes` is populated by `collectVaultStats()` above.
    this.metricRow(grid, "vault", "stockNotes", "Stock notes");
  }

  private buildActionsRow(root: HTMLElement): void {
    const actions = root.createDiv({ cls: "molbio-index-health-actions" });
    const head = actions.createDiv({ cls: "molbio-index-health-actions-head" });
    head.createEl("h4", {
      cls: "molbio-index-health-section-title",
      text: "Actions",
    });

    const buttonsRow = actions.createDiv({
      cls: "molbio-index-health-actions-row",
    });

    this.makeActionButton(buttonsRow, {
      label: "Rebuild graph",
      icon: "refresh-cw",
      onClick: () => this.forceRebuild(["graph"], "Graph index"),
    });
    this.makeActionButton(buttonsRow, {
      label: "Rebuild all",
      icon: "rotate-cw",
      onClick: () => this.forceRebuild(["graph", "conflicts", "similarity"], "all indexes"),
    });
    this.makeActionButton(buttonsRow, {
      label: "Clear cache",
      icon: "trash-2",
      onClick: () => this.clearPerFileCache(),
    });
    this.makeActionButton(buttonsRow, {
      label: "Export JSON",
      icon: "clipboard-copy",
      onClick: () => this.exportSnapshotAsJson(),
    });

    // Inline status — "Rebuilding graph index…" etc. Empty by default;
    // toggled visible while a force-rebuild is in flight. We deliberately
    // do NOT use a Notice toast because the panel is meant to be
    // self-contained.
    this.actionStatus = actions.createDiv({
      cls: "molbio-index-health-actions-status is-empty",
      attr: { "aria-live": "polite" },
    });
  }

  /** Build one action button. Buttons store their pristine label so the
   *  in-flight state can swap it back when the operation completes. */
  private makeActionButton(
    parent: HTMLElement,
    opts: { label: string; icon: string; onClick: () => Promise<void> | void },
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls: "molbio-index-health-action-btn",
      attr: { type: "button", "aria-label": opts.label },
    });
    const iconHost = btn.createSpan({
      cls: "molbio-index-health-action-btn-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, opts.icon);
    btn.createSpan({ text: opts.label });
    btn.addEventListener("click", () => {
      if (this.actionInFlight) return;
      void opts.onClick();
    });
    return btn;
  }

  // ── Live-cell update ─────────────────────────────────────────────────────

  /**
   * Rewrite every live cell's text content from `snap`. The DOM
   * structure is fixed; only `setText` calls fire here — no node
   * append/remove. Combined with `tabular-nums` on the value cells
   * this keeps the panel layout perfectly stable across 1s ticks.
   */
  private updateLiveCells(snap: HealthSnapshot): void {
    this.updateBanner(snap);
    this.updateIndexCard("graph", snap.indexes.graph, snap.capturedAt);
    this.updateIndexCard("conflicts", snap.indexes.conflicts, snap.capturedAt);
    this.updateIndexCard("similarity", snap.indexes.similarity, snap.capturedAt);
    this.updatePerFileCacheCard(snap);
    this.updateVaultCard(snap.vault);
  }

  /**
   * Refresh the top-level all-clear / warning banner.
   * Aggregates errors (any index with `lastBuildError`) and warnings
   * (any index in `stale` or `error` state) across the three index
   * cards.
   */
  private updateBanner(snap: HealthSnapshot): void {
    const banner = this.liveCells.get("banner.root");
    const iconHost = this.liveCells.get("banner.icon");
    const title = this.liveCells.get("banner.title");
    const subtitle = this.liveCells.get("banner.subtitle");
    if (!banner || !iconHost || !title || !subtitle) return;

    const guidance = indexHealthGuidance(snap);
    const healthy = !guidance.needsAction;

    banner.toggleClass("is-healthy", healthy);
    banner.toggleClass("is-warning", !healthy);

    iconHost.empty();
    setIcon(iconHost, healthy ? "check-circle" : "alert-triangle");
    title.setText(guidance.title);
    subtitle.setText(guidance.detail);
  }

  private updateIndexCard(
    key: "graph" | "conflicts" | "similarity",
    snap: IndexMetricsSnapshot,
    capturedAt: number,
  ): void {
    const stateChip = this.liveCells.get(`${key}.state`);
    if (stateChip) {
      // Gate the mutation on an actual state
      // change. Rewriting the chip's text + class on every
      // 1s poll tick would (a) produce gratuitous DOM
      // mutations 3× per second and (b) could trigger screen-reader
      // re-announcement on aggressive ATs. The `dataset.state` flag
      // captures the last applied state so we only touch the DOM when
      // the state actually transitions.
      const nextLabel = STATE_LABELS[snap.state] ?? snap.state;
      const lastState = stateChip.dataset.state ?? "";
      if (lastState !== snap.state) {
        stateChip.setText(nextLabel);
        // Reset class state — the chip toggles a single is-* class so
        // theme tokens can paint each state distinctly.
        stateChip.removeClass(
          "is-init",
          "is-building",
          "is-ready",
          "is-stale",
          "is-error",
          "is-disposed",
        );
        stateChip.addClass(`is-${snap.state}`);
        stateChip.dataset.state = snap.state;
      }
    }
    const setCell = (field: string, value: string): void => {
      const el = this.liveCells.get(`${key}.${field}`);
      if (el) el.setText(value);
    };
    const m = snap.base;
    setCell("rebuildCount", m.rebuildCount.toLocaleString());
    setCell("hitCount", m.hitCount.toLocaleString());
    setCell("staleSkipCount", m.staleSkipCount.toLocaleString());
    setCell("concurrentWaiterCount", m.concurrentWaiterCount.toLocaleString());
    setCell("buildTokenBumps", m.buildTokenBumps.toLocaleString());
    setCell("lastBuildMs", m.lastBuildMs > 0 ? `${m.lastBuildMs.toFixed(1)} ms` : "—");
    setCell(
      "lastBuiltAt",
      formatRelativeTime(m.lastBuiltAt, capturedAt) || "—",
    );
    setCell(
      "lastInvalidatedAt",
      formatRelativeTime(m.lastInvalidatedAt, capturedAt) || "—",
    );

    if (key === "graph") {
      const extras = snap.extras;
      setCell("incrementalRatio", String(extras.incrementalRatioPct ?? "—"));
      setCell("deltaApplyCount", Number(extras.deltaApplyCount ?? 0).toLocaleString());
      setCell("deltaFallbackCount", Number(extras.deltaFallbackCount ?? 0).toLocaleString());
      const lastDelta = Number(extras.lastDeltaApplyMs ?? 0);
      setCell("lastDeltaApplyMs", lastDelta > 0 ? `${lastDelta.toFixed(1)} ms` : "—");
      setCell("snapshotPathCount", (extras.snapshotPathCount ?? 0).toLocaleString());
    } else if (key === "conflicts") {
      setCell("perFileCacheHits", Number(snap.extras.perFileCacheHits ?? 0).toLocaleString());
      setCell("perFileCacheSize", Number(snap.extras.perFileCacheSize ?? 0).toLocaleString());
    } else if (key === "similarity") {
      setCell("totalNotes", (snap.extras.totalNotes ?? 0).toLocaleString());
      setCell("totalPairs", (snap.extras.totalPairs ?? 0).toLocaleString());
    }

    // Error row — only revealed when `lastBuildError` is populated.
    // We truncate for visual brevity; the JSON export preserves the
    // full message.
    const errorRow = this.liveCells.get(`${key}.errorRow`);
    const errorMsg = this.liveCells.get(`${key}.errorMsg`);
    if (errorRow && errorMsg) {
      if (m.lastBuildError) {
        errorRow.removeClass("is-hidden");
        errorMsg.setText(truncateError(m.lastBuildError));
      } else {
        errorRow.addClass("is-hidden");
        errorMsg.setText("");
      }
    }
  }

  private updatePerFileCacheCard(snap: HealthSnapshot): void {
    const setCell = (field: string, value: string): void => {
      const el = this.liveCells.get(`perFileCache.${field}`);
      if (el) el.setText(value);
    };
    const c = snap.perFileCache;
    setCell("entries", c.entries.toLocaleString());
    setCell("hits", c.hits.toLocaleString());
    setCell("misses", c.misses.toLocaleString());
    setCell(
      "hitRatio",
      c.hits + c.misses === 0
        ? "—"
        : `${(c.hitRatio * 100).toFixed(1)}%`,
    );
    setCell("evictions", c.evictions.toLocaleString());
  }

  private updateVaultCard(v: VaultSnapshot): void {
    const setCell = (field: string, value: string): void => {
      const el = this.liveCells.get(`vault.${field}`);
      if (el) el.setText(value);
    };
    setCell("totalNotes", v.totalNotes.toLocaleString());
    setCell("plasmidNotes", v.plasmidNotes.toLocaleString());
    setCell("inventoryNotes", v.inventoryNotes.toLocaleString());
    // render the separate stockNotes count.
    setCell("stockNotes", (v.stockNotes ?? 0).toLocaleString());
  }

  // ── Action handlers ───────────────────────────────────────────────────────

  /**
   * Force a full rebuild on one or more indexes.
   *
   * Uses the synchronous `idx.forceRebuild()`
   * API which (a) cancels any pending debounce timer, (b) drops the
   * cache + subclass-specific derived structures, and (c) awaits the
   * actual rebuild. (`invalidate(undefined)` only SCHEDULES a debounced
   * rebuild and `getOrInit()` would return the still-warm cache, so the
   * button's "Rebuilt" status would appear before the rebuild had run.)
   */
  private async forceRebuild(
    keys: Array<"graph" | "conflicts" | "similarity">,
    label: string,
  ): Promise<void> {
    if (this.actionInFlight) return;
    this.setActionStatus(`Rebuilding ${label}…`, true);
    try {
      // Synchronous force-rebuild via the
      // IndexBase API. Each promise resolves only after the build
      // actually completes.
      await Promise.all(
        keys.map(async (k) => {
          const idx = this.getIndexForKey(k);
          await idx.forceRebuild();
        }),
      );
      this.setActionStatus(`Rebuilt ${label}.`, false);
      // The next poll tick will pick up the fresh metrics. Force one
      // immediately so the user sees the change without a 1s lag.
      this.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setActionStatus(`Rebuild failed: ${msg}`, false);
      notify.error(`MolBio: ${label} rebuild`, err);
    }
  }

  private clearPerFileCache(): void {
    const cache = graphIndex.getPerFileCache();
    if (!cache) {
      this.setActionStatus("Per-file cache not initialized.", false);
      return;
    }
    cache.clear();
    this.setActionStatus("Per-file cache cleared.", false);
    this.refresh();
  }

  /**
   * Serialize the current snapshot to JSON + copy to clipboard. Falls
   * back to a Notice failure when the clipboard API is unavailable
   * (headless test runners, restrictive browsers).
   */
  private async exportSnapshotAsJson(): Promise<void> {
    const snap = this.latestSnapshot ?? this.captureSnapshot();
    const json = JSON.stringify(snap, null, 2);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(json);
        this.setActionStatus(
          `Copied snapshot to clipboard (${json.length} bytes).`,
          false,
        );
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setActionStatus(`Clipboard write failed: ${msg}`, false);
        return;
      }
    }
    this.setActionStatus("Clipboard API unavailable in this context.", false);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private getIndexForKey(
    key: "graph" | "conflicts" | "similarity",
  ):
    | typeof graphIndex
    | typeof conflictsIndex
    | typeof similarityIndex {
    if (key === "graph") return graphIndex;
    if (key === "conflicts") return conflictsIndex;
    return similarityIndex;
  }

  /**
   * Update the inline action-status line + toggle the busy state on
   * action buttons. `inFlight === true` disables the buttons and flips
   * the live region's aria-busy attribute so screen readers know
   * something is happening.
   */
  private setActionStatus(text: string, inFlight: boolean): void {
    this.actionInFlight = inFlight;
    if (this.actionStatus) {
      this.actionStatus.setText(text);
      this.actionStatus.toggleClass("is-empty", text === "");
      this.actionStatus.toggleClass("is-busy", inFlight);
      this.actionStatus.setAttribute("aria-busy", inFlight ? "true" : "false");
    }
    // Disable / re-enable buttons.
    const buttons = this.contentEl.querySelectorAll<HTMLButtonElement>(
      ".molbio-index-health-action-btn",
    );
    buttons.forEach((btn) => {
      btn.disabled = inFlight;
      btn.setAttribute("aria-disabled", inFlight ? "true" : "false");
    });
  }
}
