/**
 * go-dag-modal.ts — viewer for the GO DAG slice engine.
 *
 * Reads `molbio-go-terms` from the active note's frontmatter (or a manually
 * entered list) and renders the resulting QuickGO DAG slice as a vertically
 * stacked, layered tree (root → leaves, top → bottom). One panel per
 * namespace (BP / MF / CC), with a Sugiyama-style layout that puts every
 * term at depth = `depthById[term.id]` and orders columns alphabetically by
 * term ID for stability.
 *
 * The layout helper `layoutGoDag` is a pure function: callers pass a built
 * DAG plus namespace and get back nodes with `{x, y}` coords plus edges with
 * pre-baked SVG path strings. Tests can use it without importing Obsidian.
 */
import { App, setIcon } from "obsidian";
import { notify } from "../util/notify";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";
import {
  buildGoDagSlice,
  type GoDag,
  type GoEdge,
  type GoNamespace,
  type GoRelation,
  type GoTerm,
} from "../protein/go";
import { obsidianProteinHttp } from "../protein/obsidian-transport";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { withBusyButton } from "./modal-utils";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { MolBioModal } from "./molbio-modal";

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. SVG-only viewer — no node positions
 *  to track; just the seeds and active namespace tab. */
export interface PersistedGoDagViewerState {
  goIds: string[];
  activeNamespace: GoNamespace;
  layoutCacheKey?: string;
  version: 1;
  savedAt: number;
}

/** Minimal plugin shape needed to persist viewer state, declared
 *  locally so the modal never imports main.ts. */
export interface GoDagModalPlugin
  extends PersistedModalPlugin<"goDagViewerState", PersistedGoDagViewerState> {}

// ────────────────────────────────────────────────────────────────────────────
// Public layout function (pure; safe to test without Obsidian)
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

const NODE_W = 168;
const NODE_H = 42;
const COL_GAP = 24;
const ROW_GAP = 28;
const PAD = 24;
const SVG_MIN_W = 480;

export interface GoLayoutNode {
  id: string;
  x: number;
  y: number;
  term: GoTerm;
}

export interface GoLayoutEdge {
  from: string;
  to: string;
  relation: GoRelation;
  /** Pre-baked SVG `d` attribute connecting child → parent. */
  path: string;
}

export interface GoLayout {
  nodes: GoLayoutNode[];
  edges: GoLayoutEdge[];
  width: number;
  height: number;
}

/**
 * Pure Sugiyama-style layered layout for a single namespace slice of a GO DAG.
 *
 * - Layer = `dag.depthById[term.id]` (root layer 0 at the top, leaves at the
 *   bottom).
 * - Within a layer, terms are ordered alphabetically by ID for stability.
 * - Equal column spacing per layer; constant row height.
 * - Returned width/height feed straight into the SVG `viewBox`.
 */
export function layoutGoDag(dag: GoDag, namespace: GoNamespace): GoLayout {
  const namespaceTerms = dag.terms.filter((t) => t.namespace === namespace);
  if (namespaceTerms.length === 0) {
    return { nodes: [], edges: [], width: SVG_MIN_W, height: 80 };
  }

  // Group terms by their layer (depth from any namespace root in slice).
  const byLayer = new Map<number, GoTerm[]>();
  let maxDepth = 0;
  for (const term of namespaceTerms) {
    const depth = dag.depthById[term.id] ?? 0;
    if (depth > maxDepth) maxDepth = depth;
    let bucket = byLayer.get(depth);
    if (!bucket) {
      bucket = [];
      byLayer.set(depth, bucket);
    }
    bucket.push(term);
  }
  for (const bucket of byLayer.values()) {
    bucket.sort((a, b) => a.id.localeCompare(b.id));
  }

  // Width is bounded by the layer with the most terms; height by depth.
  let widestLayer = 0;
  for (const bucket of byLayer.values()) {
    if (bucket.length > widestLayer) widestLayer = bucket.length;
  }

  const innerWidth = Math.max(
    SVG_MIN_W - PAD * 2,
    widestLayer * NODE_W + Math.max(0, widestLayer - 1) * COL_GAP,
  );
  const totalWidth = innerWidth + PAD * 2;
  const totalHeight = (maxDepth + 1) * NODE_H + maxDepth * ROW_GAP + PAD * 2;

  // Place nodes: each layer is centered horizontally inside `innerWidth`.
  const nodes: GoLayoutNode[] = [];
  const positionById = new Map<string, GoLayoutNode>();
  for (let depth = 0; depth <= maxDepth; depth++) {
    const bucket = byLayer.get(depth) ?? [];
    const layerWidth =
      bucket.length * NODE_W + Math.max(0, bucket.length - 1) * COL_GAP;
    const startX = PAD + (innerWidth - layerWidth) / 2;
    const y = PAD + depth * (NODE_H + ROW_GAP);
    for (let i = 0; i < bucket.length; i++) {
      const term = bucket[i];
      const x = startX + i * (NODE_W + COL_GAP);
      const node: GoLayoutNode = { id: term.id, x, y, term };
      nodes.push(node);
      positionById.set(term.id, node);
    }
  }

  // Edges: draw child (from) up to parent (to). We use a stable orthogonal
  // path with a small mid-cubic bend so crossings are easier to follow.
  const edges: GoLayoutEdge[] = [];
  const namespaceEdges = filterEdgesToNamespace(dag.edges, positionById);
  for (const edge of namespaceEdges) {
    const child = positionById.get(edge.fromId);
    const parent = positionById.get(edge.toId);
    if (!child || !parent) continue;
    const childCx = child.x + NODE_W / 2;
    const childTopY = child.y;
    const parentCx = parent.x + NODE_W / 2;
    const parentBottomY = parent.y + NODE_H;
    // Cubic Bezier with vertical tangents so the curve enters/exits each node
    // from the top/bottom edge cleanly.
    const span = childTopY - parentBottomY;
    const tangent = Math.max(12, Math.abs(span) * 0.4);
    const path =
      `M ${parentCx.toFixed(2)} ${parentBottomY.toFixed(2)} ` +
      `C ${parentCx.toFixed(2)} ${(parentBottomY + tangent).toFixed(2)}, ` +
      `${childCx.toFixed(2)} ${(childTopY - tangent).toFixed(2)}, ` +
      `${childCx.toFixed(2)} ${childTopY.toFixed(2)}`;
    edges.push({
      from: edge.fromId,
      to: edge.toId,
      relation: edge.relation,
      path,
    });
  }

  return { nodes, edges, width: totalWidth, height: totalHeight };
}

function filterEdgesToNamespace(
  edges: readonly GoEdge[],
  positionById: Map<string, GoLayoutNode>,
): GoEdge[] {
  const out: GoEdge[] = [];
  for (const edge of edges) {
    if (positionById.has(edge.fromId) && positionById.has(edge.toId)) {
      out.push(edge);
    }
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export interface GoDagModalOptions {
  seedIds?: string[];
}

interface NamespaceTab {
  id: GoNamespace;
  label: string;
  short: string;
}

const NAMESPACE_TABS: NamespaceTab[] = [
  { id: "biological_process", label: "Biological Process", short: "BP" },
  { id: "molecular_function", label: "Molecular Function", short: "MF" },
  { id: "cellular_component", label: "Cellular Component", short: "CC" },
];

/** Vertically-stacked GO DAG viewer modal. */
export class GoDagModal extends MolBioModal {
  private readonly initialSeedIds: string[];
  private readonly plugin: GoDagModalPlugin | null;

  // DOM refs
  private inputEl: HTMLInputElement | null = null;
  private fetchBtn: HTMLButtonElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private saveBtnEl: HTMLButtonElement | null = null;
  private saveHintEl: HTMLSpanElement | null = null;
  private warningsEl: HTMLDivElement | null = null;
  private tabBarEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private tooltipEl: HTMLDivElement | null = null;
  private tooltipMoveRafId: number | null = null;
  private pendingTooltipPoint: { clientX: number; clientY: number } | null = null;

  // State
  private dag: GoDag | null = null;
  private activeNamespace: GoNamespace = "biological_process";
  private abortController: AbortController | null = null;
  /** Snapshot was applied during construction — first paint should reflect
   *  the saved seeds + namespace without disturbing them. */
  private restoredFromSnapshot = false;

  constructor(
    app: App,
    opts: GoDagModalOptions = {},
    plugin: GoDagModalPlugin | null = null,
  ) {
    super(app, { title: "Gene Ontology DAG" });
    this.plugin = plugin;
    const callerSeeds = (opts.seedIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    // Restore saved seeds + namespace before falling through to caller seeds.
    // Caller seeds (e.g. invoked via context menu on a UniProt note) win when
    // present; otherwise reuse last-session state for a calm reopen.
    this.restoreFromSettings();
    this.initialSeedIds = callerSeeds.length > 0
      ? callerSeeds
      : this.restoredFromSnapshot
        ? [...(this.plugin?.settings?.goDagViewerState?.goIds ?? [])]
        : [];
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-go-dag-modal");


    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text:
        "Look up GO terms via QuickGO and render their ancestor DAG slice as a layered tree. " +
        "Click any term to open it in QuickGO.",
    });

    this.renderHeader();
    this.warningsEl = contentEl.createDiv({
      cls: "molbio-go-dag-warnings",
      attr: { role: "alert", "aria-live": "polite" },
    });
    this.warningsEl.hide();
    this.renderTabBar();
    const bodyId = `molbio-go-dag-body-${Math.random().toString(36).slice(2, 8)}`;
    this.bodyEl = contentEl.createDiv({
      cls: "molbio-go-dag-body molbio-go-dag-body-reserve",
      attr: { id: bodyId, role: "tabpanel" },
    });
    // Reserve vertical space so the loader → results card swap doesn't cause
    // a visible frame jump (layout shift). ~200px covers the loading
    // spinner area without over-reserving for the larger results card.
    // Wire up aria-controls/aria-labelledby on each tab after the panel exists.
    if (this.tabBarEl) {
      const tabs = this.tabBarEl.querySelectorAll<HTMLButtonElement>(".molbio-go-dag-tab");
      tabs.forEach((tab) => tab.setAttribute("aria-controls", bodyId));
    }
    this.tooltipEl = contentEl.createDiv({
      cls: "molbio-go-dag-tooltip",
      attr: { role: "tooltip", "aria-hidden": "true" },
    });

    if (this.initialSeedIds.length > 0) {
      void this.runFetch();
    } else {
      this.renderEmptyState();
    }

    // Focus the GO IDs input so the user can edit the seed immediately.
    // Defer past Obsidian's modal layout so focus doesn't trigger a jump.
    const input = this.inputEl;
    if (input) {
      queueMicrotask(() => {
        input.focus({ preventScroll: true });
        const len = input.value.length;
        try { input.setSelectionRange(len, len); } catch { /* unsupported */ }
      });
    }

    // Mod+Enter triggers the primary action from anywhere
    // in the modal, as in the restriction-heatmap modal —
    // keyboard users editing the seed input or anywhere on the
    // canvas can refresh without grabbing the mouse.
    this.scope.register(["Mod"], "Enter", () => {
      this.fetchBtn?.click();
    });
  }

  onClose(): void {
    // Persist the curated state before tearing the DOM down — onOpen will
    // re-apply it on the next session unless the caller passes fresh seeds.
    void this.persistToSettings();
    this.abortController?.abort();
    this.abortController = null;
    this.cancelTooltipMove();
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Header / input
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.contentEl.createDiv({ cls: "molbio-go-dag-header" });

    const inputId = "molbio-go-dag-ids";
    const label = header.createEl("label", {
      cls: "molbio-go-dag-input-label",
      text: "GO IDs",
      attr: { for: inputId },
    });
    void label;

    const input = header.createEl("input", {
      type: "text",
      cls: "molbio-go-dag-input",
      attr: {
        id: inputId,
        placeholder: "GO:0006468, GO:0004672",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    input.value = this.initialSeedIds.join(", ");
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.runFetch();
      }
    });
    input.addEventListener("input", () => this.refreshSaveButtonState());
    this.inputEl = input;

    const btn = header.createEl("button", {
      cls: "molbio-go-dag-fetch-btn mod-cta",
      text: "Fetch GO DAG",
      attr: { type: "button" },
    });
    btn.addEventListener("click", () => void this.runFetch());
    this.fetchBtn = btn;

    // Save-back: write the deduped seed list to the active note's
    // `molbio-go-terms` frontmatter. Mirrors the read path used by
    // readGoTermsFromActiveFile so a round-trip is lossless. Disabled when
    // there is no active note or no GO IDs to save.
    const saveBtn = header.createEl("button", {
      cls: "molbio-go-dag-save-btn",
      text: "Save GO terms to active note",
      attr: {
        type: "button",
        title: "Write the current GO IDs to the active note's frontmatter",
      },
    });
    saveBtn.addEventListener("click", () => void this.saveGoTermsToActiveNote());
    this.saveBtnEl = saveBtn;

    const saveHint = header.createEl("span", {
      cls: "molbio-go-dag-save-hint",
      text: "Open a CDS note to enable saving.",
    });
    this.saveHintEl = saveHint;

    this.refreshSaveButtonState();

    // Reset chip. Clears the saved snapshot and the
    // current input. Only rendered when persistence is wired so the UI
    // stays unchanged for null-plugin test rigs.
    if (this.plugin) {
      const reset = header.createEl("button", {
        cls: "molbio-go-dag-reset-btn",
        attr: {
          type: "button",
          title: "Discard saved seeds and namespace",
          "aria-label": "Reset GO DAG viewer",
        },
      });
      const resetIcon = reset.createSpan({ cls: "molbio-go-dag-reset-icon" });
      setIcon(resetIcon, "rotate-ccw");
      reset.createSpan({ text: "Reset" });
      reset.addEventListener("click", () => this.resetState());
      this.resetBtnEl = reset;
    }
  }

  /** Deduped list of GO IDs the modal would persist. Prefers the DAG's
   *  normalized seed list when a fetch has succeeded; falls back to the
   *  raw input so the button stays useful pre-fetch. */
  private collectCurrentGoIds(): string[] {
    const fromDag = this.dag?.seedIds ?? [];
    const source = fromDag.length > 0 ? fromDag : this.parseSeedIds();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of source) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /** Refresh the save button's disabled state + hint text based on whether
   *  there's an active file and any GO IDs to save. Safe to call before
   *  the button exists (no-op). */
  private refreshSaveButtonState(): void {
    if (!this.saveBtnEl) return;
    const hasActiveFile = this.app.workspace.getActiveFile() != null;
    const idCount = this.collectCurrentGoIds().length;
    const canSave = hasActiveFile && idCount > 0;
    this.saveBtnEl.disabled = !canSave;
    if (this.saveHintEl) {
      this.saveHintEl.style.display = hasActiveFile ? "none" : "";
    }
  }

  /** Persist the deduped GO ID list to the active note's frontmatter
   *  via Obsidian's atomic `processFrontMatter` API.
   *
   *  Wrap with safeProcessFrontMatter and snapshot the
   *  active file's mtime at Save-click time. The DAG UI runs against the
   *  user's curated seed list (no auto-refresh against the file), so if a
   *  foreign tool (Obsidian Sync / external editor) rewrote the note
   *  while the user was curating, we refuse to clobber and surface a
   *  refresh prompt. */
  private async saveGoTermsToActiveNote(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      notify.warn("Open a CDS note to enable saving.");
      return;
    }
    const ids = this.collectCurrentGoIds();
    if (ids.length === 0) {
      notify.warn("No GO terms to save.");
      return;
    }
    const expectedMtime = file.stat.mtime;
    try {
      await safeProcessFrontMatter(
        this.app,
        file,
        (fm) => {
          fm["molbio-go-terms"] = ids;
        },
        { expectedMtime },
      );
      notify.ok(`Saved ${ids.length} GO terms to ${file.basename}`);
    } catch (err) {
      if (err instanceof SafeProcessConflictError) {
        notify.warn(
          `${file.basename} changed externally — refresh the note and re-save GO terms.`,
        );
        return;
      }
      notify.error("Save GO terms", err);
    }
  }

  private renderTabBar(): void {
    const bar = this.contentEl.createDiv({
      cls: "molbio-go-dag-tabbar",
      attr: { role: "tablist", "aria-label": "GO namespaces" },
    });
    this.tabBarEl = bar;
    for (const ns of NAMESPACE_TABS) {
      const btn = bar.createEl("button", {
        cls: "molbio-go-dag-tab",
        attr: {
          type: "button",
          role: "tab",
          "data-namespace": ns.id,
          "aria-selected": ns.id === this.activeNamespace ? "true" : "false",
          tabindex: ns.id === this.activeNamespace ? "0" : "-1",
        },
      });
      btn.createSpan({ text: ns.label, cls: "molbio-go-dag-tab-label" });
      btn.createSpan({ text: " (0)", cls: "molbio-go-dag-tab-count" });
      btn.addEventListener("click", () => this.setActiveNamespace(ns.id));
      btn.addEventListener("keydown", (ev) => this.handleTabKeydown(ev));
    }
    this.refreshTabCounts();
  }

  private handleTabKeydown(ev: KeyboardEvent): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
    ev.preventDefault();
    const idx = NAMESPACE_TABS.findIndex((t) => t.id === this.activeNamespace);
    let nextIdx = idx;
    if (ev.key === "ArrowRight") nextIdx = (idx + 1) % NAMESPACE_TABS.length;
    else if (ev.key === "ArrowLeft")
      nextIdx = (idx - 1 + NAMESPACE_TABS.length) % NAMESPACE_TABS.length;
    else if (ev.key === "Home") nextIdx = 0;
    else if (ev.key === "End") nextIdx = NAMESPACE_TABS.length - 1;
    this.setActiveNamespace(NAMESPACE_TABS[nextIdx].id);
    const next = this.tabBarEl?.querySelector<HTMLButtonElement>(
      `[data-namespace="${NAMESPACE_TABS[nextIdx].id}"]`,
    );
    next?.focus();
  }

  private setActiveNamespace(ns: GoNamespace): void {
    this.activeNamespace = ns;
    this.refreshTabCounts();
    this.renderActivePanel();
    // Persist on every tab swap so the user's last-touched namespace is the
    // one they land on next session. Best-effort; failures log silently.
    void this.persistToSettings();
  }

  private refreshTabCounts(): void {
    if (!this.tabBarEl) return;
    const counts: Record<GoNamespace, number> = {
      biological_process: 0,
      molecular_function: 0,
      cellular_component: 0,
    };
    if (this.dag) {
      for (const t of this.dag.terms) counts[t.namespace] += 1;
    }
    for (const ns of NAMESPACE_TABS) {
      const btn = this.tabBarEl.querySelector<HTMLButtonElement>(
        `[data-namespace="${ns.id}"]`,
      );
      if (!btn) continue;
      const isActive = ns.id === this.activeNamespace;
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
      btn.setAttribute("tabindex", isActive ? "0" : "-1");
      btn.toggleClass("is-active", isActive);
      const countEl = btn.querySelector<HTMLElement>(".molbio-go-dag-tab-count");
      if (countEl) countEl.textContent = ` (${counts[ns.id]})`;
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Fetch + render pipeline
  // ──────────────────────────────────────────────────────────────────────

  private parseSeedIds(): string[] {
    const raw = this.inputEl?.value ?? "";
    return raw
      .split(/[,;\s]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }

  private async runFetch(): Promise<void> {
    const seedIds = this.parseSeedIds();
    if (seedIds.length === 0) {
      notify.warn("Enter at least one GO ID (e.g., GO:0006468).");
      return;
    }

    // Cancel any in-flight request.
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    this.renderLoading();

    // Route through withBusyButton so the Fetch CTA shows a busy label
    // + aria-busy while the QuickGO network round-trip is in flight. The
    // ownership guard (`this.abortController === controller`) is preserved so
    // a superseded run doesn't clobber the newer run's controller state, and
    // the cancel path can still flip the button state independently.
    const runOperation = async (): Promise<void> => {
      try {
        const dag = await buildGoDagSlice(
          seedIds,
          obsidianProteinHttp,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        this.dag = dag;
        this.activeNamespace = pickActiveNamespace(dag, this.activeNamespace);
        this.renderWarnings(dag.warnings);
        this.refreshTabCounts();
        this.renderActivePanel();
        this.refreshSaveButtonState();
        // Persist the seed list + chosen namespace once we have a usable view.
        void this.persistToSettings();
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.renderError(msg);
      } finally {
        // Only clear ownership if this run is still the active one — a newer
        // fetch may have replaced us.
        if (this.abortController === controller) {
          this.abortController = null;
        }
      }
    };

    if (this.fetchBtn) {
      await withBusyButton(this.fetchBtn, "Fetching…", runOperation);
    } else {
      await runOperation();
    }
  }

  private renderLoading(): void {
    if (!this.bodyEl) return;
    this.bodyEl.empty();
    const wrap = this.bodyEl.createDiv({ cls: "molbio-go-dag-loading" });
    wrap.createSpan({ cls: "molbio-loading-spinner" });
    wrap.createSpan({
      cls: "molbio-loading-text",
      text: "Fetching GO DAG slice from QuickGO…",
    });
    // Visible Cancel button next to the spinner so users can abort a
    // slow QuickGO request without closing the modal. Secondary styling
    // (re-uses the save-btn class so we don't introduce new CSS).
    const cancelBtn = wrap.createEl("button", {
      cls: "molbio-go-dag-save-btn molbio-go-dag-cancel-btn",
      text: "Cancel",
      attr: {
        type: "button",
        tabindex: "0",
        title: "Abort the in-flight QuickGO request",
        "aria-label": "Cancel GO ontology fetch",
      },
    });
    cancelBtn.addEventListener("click", () => this.onCancelClicked());
  }

  /** User-initiated cancel via the Cancel button on the loading panel.
   *  Aborts the QuickGO fetch and surfaces the empty state with a calm
   *  cancelled message so the spinner doesn't vanish without explanation. */
  private onCancelClicked(): void {
    if (!this.abortController) return;
    this.abortController.abort();
    this.abortController = null;
    if (this.fetchBtn) this.fetchBtn.disabled = false;
    this.renderCancelled();
  }

  private renderCancelled(): void {
    if (!this.bodyEl) return;
    this.bodyEl.empty();
    const wrap = this.bodyEl.createDiv({ cls: "molbio-go-dag-namespace-empty" });
    const iconEl = wrap.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconEl, "x-circle");
    wrap.createEl("p", {
      cls: "molbio-modal-empty-state-title",
      text: "GO DAG fetch cancelled.",
    });
    wrap.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
      text: "Edit the GO IDs above and press Fetch again, or close this modal.",
    });
    notify.warn("GO DAG fetch cancelled.");
  }

  private renderEmptyState(): void {
    if (!this.bodyEl) return;
    this.bodyEl.empty();
    const empty = this.bodyEl.createDiv({ cls: "molbio-modal-empty-state" });
    const iconEl = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconEl, "git-branch");
    empty.createEl("p", {
      cls: "molbio-modal-empty-state-title",
      text: "Enter GO IDs above to load the slice.",
    });
    empty.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
      text:
        "Paste one or more GO term IDs (e.g., GO:0006468, GO:0004672) " +
        "or pre-seed via the active note's `molbio-go-terms` frontmatter.",
    });
    const tip = empty.createDiv({ cls: "molbio-go-dag-empty-tip" });
    const tipIcon = tip.createSpan({ cls: "molbio-go-dag-empty-tip-icon" });
    setIcon(tipIcon, "lightbulb");
    tip.createSpan({
      cls: "molbio-go-dag-empty-tip-text",
      text:
        "Where to find GO IDs: open a UniProt entry and copy the GO terms " +
        "from the \"Function\", \"Cellular Component\", or \"Biological Process\" " +
        "sections — each entry begins with GO:NNNNNNN.",
    });
  }

  private renderError(message: string): void {
    if (!this.bodyEl) return;
    this.bodyEl.empty();
    this.bodyEl.createDiv({
      cls: "molbio-go-dag-error",
      text: `Could not load GO DAG: ${message}`,
    });
  }

  private renderWarnings(warnings: readonly string[]): void {
    if (!this.warningsEl) return;
    this.warningsEl.empty();
    if (warnings.length === 0) {
      this.warningsEl.hide();
      return;
    }
    this.warningsEl.style.removeProperty("display");
    const banner = this.warningsEl.createDiv({
      cls: "molbio-go-dag-warning-banner",
    });
    const icon = banner.createSpan({ cls: "molbio-go-dag-warning-icon" });
    setIcon(icon, "alert-triangle");
    const list = banner.createEl("ul", { cls: "molbio-go-dag-warning-list" });
    for (const w of warnings) list.createEl("li", { text: w });
  }

  private renderActivePanel(): void {
    if (!this.bodyEl) return;
    if (!this.dag) {
      this.renderEmptyState();
      return;
    }
    const layout = layoutGoDag(this.dag, this.activeNamespace);
    this.bodyEl.empty();

    if (layout.nodes.length === 0) {
      const empty = this.bodyEl.createDiv({ cls: "molbio-go-dag-namespace-empty" });
      const iconEl = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "leaf");
      empty.createEl("p", {
        cls: "molbio-modal-empty-state-title",
        text: "No terms in this namespace.",
      });
      empty.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
        text: "Switch to another namespace tab or add seeds covering this aspect.",
      });
      return;
    }

    const scroll = this.bodyEl.createDiv({ cls: "molbio-go-dag-scroll" });
    const svg = this.buildSvg(layout);
    scroll.appendChild(svg);
    this.renderRelationLegend(this.bodyEl);
  }

  private renderRelationLegend(parent: HTMLElement): void {
    const legend = parent.createDiv({
      cls: "molbio-go-dag-legend",
      attr: { role: "note", "aria-label": "Edge relation legend" },
    });
    const items: Array<{ cls: string; label: string; description: string }> = [
      { cls: "molbio-go-edge--is_a", label: "is_a", description: "child is a kind of parent" },
      { cls: "molbio-go-edge--part_of", label: "part_of", description: "child is a component of parent" },
      { cls: "molbio-go-edge--regulates", label: "regulates", description: "child modulates parent" },
      { cls: "molbio-go-edge--positively_regulates", label: "positively_regulates", description: "child upregulates parent" },
      { cls: "molbio-go-edge--negatively_regulates", label: "negatively_regulates", description: "child downregulates parent" },
      { cls: "molbio-go-edge--other", label: "other", description: "rare or unspecified relation" },
    ];
    for (const item of items) {
      const row = legend.createDiv({
        cls: "molbio-go-dag-legend-item",
        attr: { title: `${item.label} — ${item.description}` },
      });
      // SVG swatch so the dash pattern reads identically to the in-graph edges.
      const swatchSvg = document.createElementNS(SVG_NS, "svg");
      swatchSvg.setAttribute("class", "molbio-go-dag-legend-swatch-svg");
      swatchSvg.setAttribute("viewBox", "0 0 28 8");
      swatchSvg.setAttribute("width", "28");
      swatchSvg.setAttribute("height", "8");
      swatchSvg.setAttribute("aria-hidden", "true");
      const swatchLine = document.createElementNS(SVG_NS, "line");
      swatchLine.setAttribute("x1", "1");
      swatchLine.setAttribute("y1", "4");
      swatchLine.setAttribute("x2", "27");
      swatchLine.setAttribute("y2", "4");
      swatchLine.setAttribute("class", `molbio-go-dag-edge ${item.cls}`);
      swatchSvg.appendChild(swatchLine);
      row.appendChild(swatchSvg);
      row.createSpan({ text: item.label, cls: "molbio-go-dag-legend-label" });
      row.createSpan({ text: item.description, cls: "molbio-go-dag-legend-desc" });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // SVG build
  // ──────────────────────────────────────────────────────────────────────

  private buildSvg(layout: GoLayout): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg") as SVGSVGElement;
    svg.setAttribute("class", "molbio-go-dag-svg");
    svg.setAttribute(
      "viewBox",
      `0 0 ${layout.width.toFixed(2)} ${layout.height.toFixed(2)}`,
    );
    svg.setAttribute("preserveAspectRatio", "xMidYMin meet");
    svg.setAttribute("role", "img");
    const ns = NAMESPACE_TABS.find((t) => t.id === this.activeNamespace);
    const aria =
      `${ns?.label ?? "GO"} DAG slice with ${layout.nodes.length} term` +
      `${layout.nodes.length === 1 ? "" : "s"}`;
    // SVG nodes are named through referenced <desc> elements: an SVG
    // aria-label crashes Obsidian's hover tooltip ("isShown is not a function").
    setSvgAccessibleLabel(svg, aria, svg);
    svg.setAttribute("width", String(layout.width));
    svg.setAttribute("height", String(layout.height));

    const titleEl = document.createElementNS(SVG_NS, "title");
    titleEl.textContent = aria;
    svg.appendChild(titleEl);

    // Edges first so nodes paint above them.
    const edgesGroup = document.createElementNS(SVG_NS, "g") as SVGGElement;
    edgesGroup.setAttribute("class", "molbio-go-dag-edges");
    for (const edge of layout.edges) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", edge.path);
      path.setAttribute("fill", "none");
      path.setAttribute(
        "class",
        `molbio-go-dag-edge ${edgeClass(edge.relation)}`,
      );
      const titleNode = document.createElementNS(SVG_NS, "title");
      titleNode.textContent = `${edge.from} ${edge.relation} ${edge.to}`;
      path.appendChild(titleNode);
      edgesGroup.appendChild(path);
    }
    svg.appendChild(edgesGroup);

    // Nodes.
    const seedSet = new Set(this.dag?.seedIds ?? []);
    const nodesGroup = document.createElementNS(SVG_NS, "g") as SVGGElement;
    nodesGroup.setAttribute("class", "molbio-go-dag-nodes");
    for (const node of layout.nodes) {
      const group = document.createElementNS(SVG_NS, "g") as SVGGElement;
      group.setAttribute(
        "class",
        `molbio-go-dag-node${seedSet.has(node.id) ? " is-seed" : ""}` +
          `${node.term.obsolete ? " is-obsolete" : ""}`,
      );
      group.setAttribute("transform", `translate(${node.x.toFixed(2)} ${node.y.toFixed(2)})`);
      group.setAttribute("tabindex", "0");
      group.setAttribute("role", "button");
      setSvgAccessibleLabel(
        group,
        `${node.term.id} ${node.term.name}${node.term.obsolete ? " (obsolete)" : ""}`,
        svg,
      );

      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("class", "molbio-go-dag-node-bg");
      rect.setAttribute("x", "0");
      rect.setAttribute("y", "0");
      rect.setAttribute("width", String(NODE_W));
      rect.setAttribute("height", String(NODE_H));
      rect.setAttribute("rx", "6");
      rect.setAttribute("ry", "6");
      group.appendChild(rect);

      const idText = document.createElementNS(SVG_NS, "text");
      idText.setAttribute("class", "molbio-go-dag-node-id");
      idText.setAttribute("x", "8");
      idText.setAttribute("y", "13");
      idText.textContent = node.term.id;
      group.appendChild(idText);

      // Append a small "(obsolete)" suffix on the ID line for clarity. The
      // strikethrough on the name handles "this term is deprecated" visually,
      // but the suffix lets screen-reader / colorblind users see it too.
      if (node.term.obsolete) {
        const obsoleteFlag = document.createElementNS(SVG_NS, "text");
        obsoleteFlag.setAttribute("class", "molbio-go-dag-node-obsolete-flag");
        obsoleteFlag.setAttribute("x", String(NODE_W - 8));
        obsoleteFlag.setAttribute("y", "13");
        obsoleteFlag.setAttribute("text-anchor", "end");
        obsoleteFlag.textContent = "(obsolete)";
        group.appendChild(obsoleteFlag);
      }

      // Two-line wrap so longer GO term names (avg ~30 chars) stay readable
      // without ballooning the node width. Falls back to a clean ellipsis.
      const rawName = node.term.name || "(unnamed)";
      const wrapped = wrapTermName(rawName, 22, 22);
      const nameLine1 = document.createElementNS(SVG_NS, "text");
      nameLine1.setAttribute("class", "molbio-go-dag-node-name");
      nameLine1.setAttribute("x", "8");
      nameLine1.setAttribute("y", "25");
      nameLine1.textContent = wrapped[0];
      group.appendChild(nameLine1);
      if (wrapped[1]) {
        const nameLine2 = document.createElementNS(SVG_NS, "text");
        nameLine2.setAttribute("class", "molbio-go-dag-node-name molbio-go-dag-node-name-2");
        nameLine2.setAttribute("x", "8");
        nameLine2.setAttribute("y", "33");
        nameLine2.textContent = wrapped[1];
        group.appendChild(nameLine2);
      }
      // Native SVG <title> so the full unwrapped name is reachable on
      // hover/focus even when truncated. Does not interfere with the custom
      // tooltip — Obsidian's native browser tooltip just provides a fallback.
      const nodeTitle = document.createElementNS(SVG_NS, "title");
      nodeTitle.textContent =
        `${node.term.id} ${rawName}` +
        (node.term.obsolete ? " (obsolete)" : "");
      group.appendChild(nodeTitle);

      // Discreet external-link icon at the right edge that strengthens on
      // hover — signals "click to leave the app" without shouting.
      const linkIcon = document.createElementNS(SVG_NS, "g");
      linkIcon.setAttribute("class", "molbio-go-dag-node-link-icon");
      linkIcon.setAttribute(
        "transform",
        `translate(${NODE_W - 14} ${NODE_H - 13})`,
      );
      const linkPath = document.createElementNS(SVG_NS, "path");
      // Compact "open in new" glyph: arrow + box corner.
      linkPath.setAttribute(
        "d",
        "M2 0h6v6 M8 0l-5 5 M0 2v6h6",
      );
      linkPath.setAttribute("fill", "none");
      linkPath.setAttribute("stroke", "currentColor");
      linkPath.setAttribute("stroke-width", "1");
      linkPath.setAttribute("stroke-linecap", "round");
      linkPath.setAttribute("stroke-linejoin", "round");
      linkIcon.appendChild(linkPath);
      group.appendChild(linkIcon);

      // Tooltip + click + keyboard handlers.
      group.addEventListener("pointerenter", (ev) => this.showTooltip(ev, node.term));
      group.addEventListener("pointermove", (ev) => this.scheduleTooltipMove(ev));
      group.addEventListener("pointerleave", () => this.hideTooltip());
      group.addEventListener("focus", () => this.showTooltipForNode(group, node.term));
      group.addEventListener("blur", () => this.hideTooltip());
      group.addEventListener("click", () => openQuickGO(node.term.id));
      group.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          openQuickGO(node.term.id);
        }
      });

      nodesGroup.appendChild(group);
    }
    svg.appendChild(nodesGroup);

    return svg;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Tooltip
  // ──────────────────────────────────────────────────────────────────────

  private showTooltip(ev: MouseEvent, term: GoTerm): void {
    if (!this.tooltipEl) return;
    this.tooltipEl.empty();
    const title = this.tooltipEl.createDiv({ cls: "molbio-go-dag-tooltip-title" });
    title.createSpan({ text: term.id, cls: "molbio-go-dag-tooltip-id" });
    title.createSpan({ text: " · " });
    title.createSpan({ text: term.name, cls: "molbio-go-dag-tooltip-name" });
    if (term.obsolete) {
      this.tooltipEl.createDiv({
        cls: "molbio-go-dag-tooltip-warning",
        text: "Obsolete",
      });
    }
    if (term.definition) {
      this.tooltipEl.createDiv({
        cls: "molbio-go-dag-tooltip-def",
        text: term.definition,
      });
    } else {
      this.tooltipEl.createDiv({
        cls: "molbio-go-dag-tooltip-def molbio-go-dag-tooltip-def--missing",
        text: "No definition available.",
      });
    }
    this.tooltipEl.createDiv({
      cls: "molbio-go-dag-tooltip-hint",
      text: "Click to open in QuickGO",
    });
    this.tooltipEl.addClass("is-visible");
    this.tooltipEl.setAttribute("aria-hidden", "false");
    this.moveTooltip(ev);
  }

  private showTooltipForNode(group: SVGGElement, term: GoTerm): void {
    if (!this.tooltipEl) return;
    const rect = group.getBoundingClientRect();
    const fakeEvent = { clientX: rect.left + rect.width / 2, clientY: rect.top } as MouseEvent;
    this.showTooltip(fakeEvent, term);
  }

  private moveTooltip(ev: MouseEvent): void {
    this.moveTooltipTo(ev.clientX, ev.clientY);
  }

  private scheduleTooltipMove(ev: MouseEvent): void {
    this.pendingTooltipPoint = { clientX: ev.clientX, clientY: ev.clientY };
    if (this.tooltipMoveRafId !== null) return;
    this.tooltipMoveRafId = requestAnimationFrame(() => {
      this.tooltipMoveRafId = null;
      const point = this.pendingTooltipPoint;
      this.pendingTooltipPoint = null;
      if (point) this.moveTooltipTo(point.clientX, point.clientY);
    });
  }

  private moveTooltipTo(clientX: number, clientY: number): void {
    if (!this.tooltipEl || !this.bodyEl) return;
    const bodyRect = this.bodyEl.getBoundingClientRect();
    const px = clientX - bodyRect.left + 12;
    const py = clientY - bodyRect.top + 14;
    const tipRect = this.tooltipEl.getBoundingClientRect();
    const maxX = bodyRect.width - tipRect.width - 8;
    const maxY = bodyRect.height - tipRect.height - 8;
    this.tooltipEl.style.left = `${Math.max(8, Math.min(px, maxX))}px`;
    this.tooltipEl.style.top = `${Math.max(8, Math.min(py, maxY))}px`;
  }

  private hideTooltip(): void {
    this.cancelTooltipMove();
    if (!this.tooltipEl) return;
    this.tooltipEl.removeClass("is-visible");
    this.tooltipEl.setAttribute("aria-hidden", "true");
  }

  private cancelTooltipMove(): void {
    if (this.tooltipMoveRafId !== null) {
      cancelAnimationFrame(this.tooltipMoveRafId);
      this.tooltipMoveRafId = null;
    }
    this.pendingTooltipPoint = null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /** Hydrate seeds + active namespace from the plugin snapshot. Called from
   *  the constructor before onOpen, so the very first paint reflects the
   *  saved view. Stale fields are silently dropped. */
  private restoreFromSettings(): void {
    const saved = this.plugin?.settings?.goDagViewerState;
    if (!saved || saved.version !== 1) return;
    const ids: string[] = [];
    if (Array.isArray(saved.goIds)) {
      for (const raw of saved.goIds) {
        if (typeof raw === "string" && raw.trim().length > 0) {
          ids.push(raw.trim());
        }
      }
    }
    if (
      saved.activeNamespace === "biological_process" ||
      saved.activeNamespace === "molecular_function" ||
      saved.activeNamespace === "cellular_component"
    ) {
      this.activeNamespace = saved.activeNamespace;
    }
    this.restoredFromSnapshot = ids.length > 0;
  }

  /** Capture seed IDs + active namespace and write through to settings.
   *  Best-effort; logs and continues on any I/O failure. */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const goIds = this.parseSeedIds();
      // Don't overwrite a useful snapshot with an empty input — the user may
      // have just opened the modal to peek at the persisted view.
      if (goIds.length === 0) return;
      const layoutCacheKey = computeGoDagCacheKey(goIds, this.activeNamespace);
      plugin.settings.goDagViewerState = {
        goIds,
        activeNamespace: this.activeNamespace,
        layoutCacheKey,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist GO DAG viewer state:", err);
    }
  }

  /** Discard the saved snapshot and reset the modal to the empty state. */
  private resetState(): void {
    this.restoredFromSnapshot = false;
    this.dag = null;
    this.activeNamespace = "biological_process";
    if (this.inputEl) this.inputEl.value = "";
    if (this.plugin?.settings && this.plugin.settings.goDagViewerState !== undefined) {
      this.plugin.settings.goDagViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear GO DAG viewer state:", err);
        }
      })();
    }
    this.refreshTabCounts();
    this.refreshSaveButtonState();
    this.renderEmptyState();
    notify.ok("GO DAG viewer reset.");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bootstrap entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Open the GO DAG modal. If `opts.seedIds` is omitted, we read
 * `molbio-go-terms` from the active note's frontmatter when available.
 *
 * `plugin` is optional so test rigs (and external callers) can keep working
 * without persistence — null/undefined disables the snapshot path entirely.
 */
export function openGoDagModal(
  app: App,
  opts: { seedIds?: string[] } = {},
  plugin: GoDagModalPlugin | null = null,
): void {
  const seedIds = opts.seedIds ?? readGoTermsFromActiveFile(app);
  new GoDagModal(app, { seedIds }, plugin).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function edgeClass(relation: GoRelation): string {
  switch (relation) {
    case "is_a":
      return "molbio-go-dag-edge--is_a";
    case "part_of":
      return "molbio-go-dag-edge--part_of";
    case "regulates":
      return "molbio-go-dag-edge--regulates";
    case "positively_regulates":
      return "molbio-go-dag-edge--positively_regulates";
    case "negatively_regulates":
      return "molbio-go-dag-edge--negatively_regulates";
    default:
      return "molbio-go-dag-edge--other";
  }
}

function pickActiveNamespace(dag: GoDag, current: GoNamespace): GoNamespace {
  // Prefer keeping the current namespace if it has terms; otherwise hop to
  // the first one that does (BP → MF → CC).
  const counts: Record<GoNamespace, number> = {
    biological_process: 0,
    molecular_function: 0,
    cellular_component: 0,
  };
  for (const t of dag.terms) counts[t.namespace] += 1;
  if (counts[current] > 0) return current;
  for (const ns of NAMESPACE_TABS) {
    if (counts[ns.id] > 0) return ns.id;
  }
  return current;
}

function openQuickGO(id: string): void {
  const url = `https://www.ebi.ac.uk/QuickGO/term/${encodeURIComponent(id)}`;
  window.open(url, "_blank");
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(1, max - 1)) + "…";
}

/**
 * Wrap a GO term name onto at most two lines of roughly `maxPerLine` chars,
 * preferring word boundaries. Returns `[line1, line2|""]`. Strategy:
 *
 *   1. If the whole string fits on line1, no wrap.
 *   2. Otherwise prefer the rightmost space at or before line1Max.
 *   3. If no good word break exists (split would be too unbalanced), keep
 *      everything on line1 and ellipsize — better one truncated line than
 *      an awkward mid-word break.
 */
function wrapTermName(
  value: string,
  line1Max: number,
  line2Max: number,
): [string, string] {
  if (!value) return ["(unnamed)", ""];
  if (value.length <= line1Max) return [value, ""];
  const breakAt = value.lastIndexOf(" ", line1Max);
  // Require a word break to be at least 1/3 of line1Max in to avoid leaving
  // a stub first line. If we can't get a balanced break, ellipsize on line1.
  if (breakAt < Math.floor(line1Max / 3)) {
    return [value.slice(0, Math.max(1, line1Max - 1)) + "…", ""];
  }
  const head = value.slice(0, breakAt).trim();
  const tail = value.slice(breakAt).trim();
  if (!tail) return [head, ""];
  if (tail.length <= line2Max) return [head, tail];
  return [head, tail.slice(0, Math.max(1, line2Max - 1)) + "…"];
}

function readGoTermsFromActiveFile(app: App): string[] {
  const file = app.workspace.getActiveFile();
  if (!file) return [];
  const cache = app.metadataCache.getFileCache(file);
  const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
  if (!fm) return [];
  const raw = fm["molbio-go-terms"];
  return collectGoIds(raw);
}

function collectGoIds(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (v: unknown): void => {
    if (v == null) return;
    if (typeof v === "string") {
      for (const part of v.split(/[,;\s]+/)) {
        const cleaned = part.trim();
        if (!cleaned) continue;
        if (!seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (typeof v === "object") {
      const r = v as Record<string, unknown>;
      visit(r["id"]);
    }
  };
  visit(value);
  return out;
}

/** Hash (sorted seeds, namespace) → cache key. The persistence layer compares
 *  this against the next-open seeds to decide whether to keep or discard the
 *  saved layout (currently used only as a fingerprint). */
function computeGoDagCacheKey(
  goIds: readonly string[],
  namespace: GoNamespace,
): string {
  const sorted = [...goIds].sort();
  const seed = `${namespace}|${sorted.join(",")}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
