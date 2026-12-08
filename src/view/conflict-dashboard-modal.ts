/**
 * conflict-dashboard-modal.ts — Conflict Dashboard.
 *
 * Surfaces every facet of the existing `find_conflicts` operation as a
 * tab so a vault owner can triage broken parent refs, broken inventory
 * links, non-binding primers, and out-of-bounds features in one place.
 *
 * Pure UI:
 *   - Calls `find_conflicts` via the operation registry on open.
 *   - Renders one tab per non-empty facet, plus an "All" overview tab.
 *   - Each entry shows the source note (clickable, opens via
 *     `workspace.openLinkText`), a brief reason line, and — when a
 *     straightforward "fix" exists — a contextual CTA.
 *
 * Fix CTAs wired:
 *   - missingParents       → "Open child note"
 *   - brokenInventoryLinks → "Register stock" (opens Inventory modal
 *                            with `initialLinkPlasmid` pre-bound)
 *   - unbindingPrimers     → "Open primer note"
 *   - featureOutOfBounds   → "Open plasmid"
 *   - frontmatterDrift     → open the note to review differing values
 *
 * a11y:
 *   - Tab strip uses `setupAccessibleTablist` (role=tablist + roving
 *     tabindex + ←/→/Home/End nav + aria-controls).
 *   - sr-only live region announces tab switches.
 *   - Reduced-motion is respected via `prefersReducedMotion`.
 */
import { App, setIcon } from "obsidian";
import { notify } from "../util/notify";
import { findOperation } from "../operation-registry";
import { openInventoryModal } from "./inventory-modal-bootstrap";
import type { InventoryModalPlugin } from "./inventory-modal";
import {
  diagnoseFrontmatterDrift,
  type FrontmatterDriftEntry,
} from "../molbio-relation-keys";
import { conflictsIndex } from "../conflicts-index";
import type { FindConflictsResult } from "../conflicts-compute";
import {
  prefersReducedMotion,
  setupAccessibleTablist,
  type AccessibleTablistController,
} from "./ui-utils";
import { MolBioModal } from "./molbio-modal";

// ────────────────────────────────────────────────────────────────────────────
// Result shape — mirrors the `find_conflicts` operation in operations.ts.
// ────────────────────────────────────────────────────────────────────────────

interface MissingParentEntry {
  note: string;
  missingParent: string;
}
interface BrokenInventoryLinkEntry {
  plasmid: string;
  missingStockId: string;
}
interface UnbindingPrimerEntry {
  primer: string;
  targetPlasmid: string;
  reason: string;
}
interface FeatureOutOfBoundsEntry {
  plasmid: string;
  feature: string;
  start: number;
  end: number;
  length: number;
  reason: string;
}

/**
 * duplicate barcode entry. One group per shared barcode value.
 * The engine clusters every inventory note that declares the same barcode
 * (case-sensitive); the dashboard renders one row per group with the sample
 * paths inline.
 */
interface DuplicateBarcodeEntry {
  barcode: string;
  paths: string[];
}

/** two-or-more markdown files sharing the same basename. */
interface DuplicatePlasmidBasenameEntry {
  basename: string;
  paths: string[];
}

/** primer name appearing more than once in Primers.md. */
interface DuplicatePrimerNameEntry {
  name: string;
  sources: string[];
}

/** same feature name with divergent coords inside one plasmid. */
interface DuplicateFeatureNameEntry {
  plasmidPath: string;
  name: string;
  features: Array<{ start: number; end: number }>;
}

/**
 * Frontmatter drift facet entry. One row per drifted note, summarised
 * (entries grouped per file rather than per drift entry so the dashboard
 * doesn't show many rows for a single note).
 */
interface FrontmatterDriftFileEntry {
  notePath: string;
  noteBasename: string;
  driftCount: number;
  /** Summary line: e.g. "parent → molbio-parent-notes, child → molbio-child-notes" */
  driftSummary: string;
}

/** Compatibility export; the shared diagnostic owns the drift rule. */
export function actionableFrontmatterDrift(fm: Record<string, unknown>): readonly FrontmatterDriftEntry[] {
  return diagnoseFrontmatterDrift(fm);
}

export function conflictRuleGroups(result: ConflictDashboardResult): Array<{ id: FacetId; count: number }> {
  return FACET_ORDER.filter((meta) => meta.id !== "all")
    .map((meta) => ({ id: meta.id, count: (result[meta.id as Exclude<FacetId, "all">] as readonly unknown[]).length }))
    .filter((group) => group.count > 0);
}

export interface ConflictDashboardResult {
  missingParents: MissingParentEntry[];
  brokenInventoryLinks: BrokenInventoryLinkEntry[];
  unbindingPrimers: UnbindingPrimerEntry[];
  featureOutOfBounds: FeatureOutOfBoundsEntry[];
  /** Frontmatter drift facet (per-file). */
  frontmatterDrift: FrontmatterDriftFileEntry[];
  /** duplicate inventory barcodes across notes. */
  duplicateBarcodes: DuplicateBarcodeEntry[];
  /** multiple markdown files sharing the same basename. */
  duplicatePlasmidBasenames: DuplicatePlasmidBasenameEntry[];
  /** duplicate primer entries in Primers.md. */
  duplicatePrimerNames: DuplicatePrimerNameEntry[];
  /** duplicate feature names within a single plasmid. */
  duplicateFeatureNames: DuplicateFeatureNameEntry[];
  summary: { total: number };
}

// ────────────────────────────────────────────────────────────────────────────
// Facet metadata — single source of truth for tab order, labels, icons.
// ────────────────────────────────────────────────────────────────────────────

type FacetId =
  | "all"
  | "missingParents"
  | "brokenInventoryLinks"
  | "unbindingPrimers"
  | "featureOutOfBounds"
  // Frontmatter drift facet: current/older property disagreements.
  // Click-through opens the note.
  | "frontmatterDrift"
  // four duplicate-detection facets surfacing silent
  // integrity bugs already detected elsewhere (inventory barcodes, plasmid
  // basenames, primer-library entries, intra-plasmid feature names) so the
  // conflict dashboard becomes the single triage surface.
  | "duplicateBarcodes"
  | "duplicatePlasmidBasenames"
  | "duplicatePrimerNames"
  | "duplicateFeatureNames";

interface FacetMeta {
  id: FacetId;
  label: string;
  icon: string; // Obsidian setIcon name
  description: string;
}

const FACET_ORDER: ReadonlyArray<FacetMeta> = [
  {
    id: "all",
    label: "All",
    icon: "list",
    description: "Every conflict surfaced across the vault.",
  },
  {
    id: "missingParents",
    label: "Missing parents",
    icon: "git-branch",
    description: "Notes whose `molbio-parent-notes` references don't resolve.",
  },
  {
    id: "brokenInventoryLinks",
    label: "Broken inventory",
    icon: "package-x",
    description: "Plasmid notes whose `inventory-stocks` reference missing stock notes.",
  },
  {
    id: "unbindingPrimers",
    label: "Non-binding primers",
    icon: "scan",
    description: "Primer notes whose sequence doesn't bind on the linked plasmid.",
  },
  {
    id: "featureOutOfBounds",
    label: "Out-of-bounds features",
    icon: "square-asterisk",
    description: "Features whose start/end falls outside the plasmid length.",
  },
  {
    id: "frontmatterDrift",
    label: "Frontmatter drift",
    icon: "file-cog",
    description: "Current and older property values disagree. The current value wins.",
  },
  {
    id: "duplicateBarcodes",
    label: "Duplicate inventory barcodes",
    icon: "scan-barcode",
    description: "Inventory items sharing a barcode value. Re-using a barcode breaks the freezer map's 1:1 scan-to-item guarantee.",
  },
  {
    id: "duplicatePlasmidBasenames",
    label: "Duplicate plasmid basenames",
    icon: "files",
    description: "Two or more markdown files sharing a basename. When notes share a basename, anything that resolves plasmids by name cannot tell them apart. Rename one to clear the ambiguity.",
  },
  {
    id: "duplicatePrimerNames",
    label: "Duplicate primer names",
    icon: "dna",
    description: "Multiple entries in Primers.md with the same name. Engines that look up primers by name silently merge or drop duplicates.",
  },
  {
    id: "duplicateFeatureNames",
    label: "Duplicate feature names",
    icon: "tag",
    description: "Same feature name with divergent coordinates inside one plasmid. Annotators and renderers pick one arbitrarily.",
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class ConflictDashboardModal extends MolBioModal {
  private readonly inventoryPlugin: InventoryModalPlugin | null;

  // State
  private result: ConflictDashboardResult | null = null;
  private activeFacet: FacetId = "all";
  private loadError: string | null = null;

  // DOM
  private rootEl!: HTMLDivElement;
  private headerEl: HTMLDivElement | null = null;
  private tabBarEl: HTMLDivElement | null = null;
  private panelEl: HTMLDivElement | null = null;
  /** scan-generation token. Bumped on every runScan;
   * a stale async resolution drops its result rather than overwriting
   * a fresher scan or writing into a closed modal. */
  private scanToken = 0;
  /** Last scan wall-clock in ms (rounded). Used by the
   * all-clear state to give the user a sense
   * of what was just checked. Null until the first scan resolves. */
  private lastScanMs: number | null = null;
  /** Total notes the scan considered (vault markdown
   * file count at runScan start). Distinct from `summary.total`, which is
   * conflict-count not note-count. */
  private lastScanNoteCount: number | null = null;
  /** tracked timeout ids so onClose can clear them. */
  private fadeTimeoutId: number | null = null;
  private announceTimeoutId: number | null = null;
  /** stable panel id wired into tab aria-controls. */
  private readonly panelDomId = `molbio-conflict-dashboard-panel-${Math.random().toString(36).slice(2, 10)}`;
  // Dashboard-local live region. Distinct from the base class's
  // MolBioModal.liveRegion because the dashboard re-attaches its live
  // region across re-renders (renderLoading → renderError → renderFull)
  // and uses the clear-then-set pattern to force SR re-announce. The
  // base class's announce() is unused here; we override it to route
  // through this local element so callers can still use protected
  // announce() if they want.
  private liveRegionEl: HTMLDivElement | null = null;
  private tabController: AccessibleTablistController<FacetId> | null = null;
  private panelRenderToken = 0;

  constructor(app: App, inventoryPlugin: InventoryModalPlugin | null = null) {
    super(app, { title: "Conflict dashboard" });
    this.inventoryPlugin = inventoryPlugin;
  }

  // ────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ────────────────────────────────────────────────────────────────────

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-conflict-dashboard-modal");

    this.rootEl = contentEl.createDiv({
      cls: "molbio-conflict-dashboard-root",
    });

    // Live region for SR users — placed at the top so screen readers
    // discover it before they navigate the tab strip.
    this.liveRegionEl = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-live",
      attr: { role: "status", "aria-live": "polite" },
    });

    // Loading placeholder until find_conflicts resolves.
    this.renderLoading();

    // Kick the scan. find_conflicts is read-only + lazy (only reads the
    // plasmid body when a primer note references it), so we don't bother
    // with a cancel token — it returns in well under a second on a
    // normal-sized vault.
    void this.runScan();
  }

  onClose(): void {
    // bump the scan token so any in-flight
    // find_conflicts resolution drops its result. Clear tracked timeouts
    // so they don't fire on detached DOM.
    this.scanToken += 1;
    this.panelRenderToken += 1;
    if (this.fadeTimeoutId !== null) {
      window.clearTimeout(this.fadeTimeoutId);
      this.fadeTimeoutId = null;
    }
    if (this.announceTimeoutId !== null) {
      window.clearTimeout(this.announceTimeoutId);
      this.announceTimeoutId = null;
    }
    this.contentEl.empty();
    this.tabController = null;
    super.onClose();
  }

  // ────────────────────────────────────────────────────────────────────
  // Scan + render lifecycle
  // ────────────────────────────────────────────────────────────────────

  private async runScan(force = false): Promise<void> {
    // Capture token before await; bail if the modal
    // closed or another scan started (Rescan re-entrant case). onClose
    // bumps `scanToken`, so a stale token reliably signals "drop this".
    // We deliberately don't check `contentEl.isConnected` because the
    // modal can be mounted headless (no real DOM attach); the token check
    // alone is sufficient given the lifecycle is fully under our control.
    const myToken = ++this.scanToken;
    // Capture wall-clock + note-count so the
    // all-clear state can quote real
    // numbers instead of a generic line.
    const startMs = (typeof performance !== "undefined" && typeof performance.now === "function")
      ? performance.now()
      : Date.now();
    const noteCountAtStart = (() => {
      try {
        return this.app.vault.getMarkdownFiles().length;
      } catch {
        return 0;
      }
    })();
    try {
      const op = findOperation("find_conflicts");
      if (!op) throw new Error("find_conflicts operation is not registered");
      const raw = force
        ? await conflictsIndex.forceRebuild()
        : await op.execute({}, this.app);
      if (myToken !== this.scanToken) return;
      this.result = this.normalizeResult({
        ...raw as FindConflictsResult,
        frontmatterDrift: conflictsIndex.getFrontmatterDrift(raw as FindConflictsResult),
      });
      this.loadError = null;
    } catch (err) {
      if (myToken !== this.scanToken) return;
      this.result = null;
      this.loadError = err instanceof Error ? err.message : String(err);
    }
    const endMs = (typeof performance !== "undefined" && typeof performance.now === "function")
      ? performance.now()
      : Date.now();
    this.lastScanMs = Math.max(0, Math.round(endMs - startMs));
    this.lastScanNoteCount = noteCountAtStart;
    this.renderFull();
  }

  /**
   * Defensive normalizer — tolerant of older operation versions that may
   * have shipped without one of the optional facet arrays.
   */
  private normalizeResult(raw: unknown): ConflictDashboardResult {
    // Compute summary.total from the NORMALIZED
    // arrays, not the raw input. If the engine returned a non-array iterable
    // (Set, generator), the coerced facet would be an empty `[]` but a total
    // derived from `r` directly would measure the iterable's own length.
    const r = (raw ?? {}) as Partial<ConflictDashboardResult>;
    const normalized: ConflictDashboardResult = {
      missingParents: Array.isArray(r.missingParents) ? r.missingParents : [],
      brokenInventoryLinks: Array.isArray(r.brokenInventoryLinks) ? r.brokenInventoryLinks : [],
      unbindingPrimers: Array.isArray(r.unbindingPrimers) ? r.unbindingPrimers : [],
      featureOutOfBounds: Array.isArray(r.featureOutOfBounds) ? r.featureOutOfBounds : [],
      // Drift shares the same per-path snapshot as the conflict result.
      frontmatterDrift: Array.isArray(r.frontmatterDrift)
        ? r.frontmatterDrift
        : [],
      // The four duplicate-detection facets are populated by
      // the engine (`computeConflicts`). The `[]` fallback exists so older
      // cached engine snapshots that pre-date them render cleanly
      // instead of crashing the dashboard.
      duplicateBarcodes: Array.isArray(r.duplicateBarcodes) ? r.duplicateBarcodes : [],
      duplicatePlasmidBasenames: Array.isArray(r.duplicatePlasmidBasenames) ? r.duplicatePlasmidBasenames : [],
      duplicatePrimerNames: Array.isArray(r.duplicatePrimerNames) ? r.duplicatePrimerNames : [],
      duplicateFeatureNames: Array.isArray(r.duplicateFeatureNames) ? r.duplicateFeatureNames : [],
      summary: { total: 0 },
    };
    normalized.summary.total = this.facetTotal(normalized);
    return normalized;
  }

  private facetTotal(r: ConflictDashboardResult): number {
    return (
      (r.missingParents?.length ?? 0)
      + (r.brokenInventoryLinks?.length ?? 0)
      + (r.unbindingPrimers?.length ?? 0)
      + (r.featureOutOfBounds?.length ?? 0)
      + (r.frontmatterDrift?.length ?? 0)
      // Sum the duplicate-detection facets so the header
      // summary chip reflects them in the overall conflict count.
      + (r.duplicateBarcodes?.length ?? 0)
      + (r.duplicatePlasmidBasenames?.length ?? 0)
      + (r.duplicatePrimerNames?.length ?? 0)
      + (r.duplicateFeatureNames?.length ?? 0)
    );
  }

  private renderLoading(): void {
    this.rootEl.empty();
    if (this.liveRegionEl) this.rootEl.appendChild(this.liveRegionEl);

    // structural skeleton placeholders. The modal
    // reserves min-height: 480px and the eventual layout is header → tab
    // strip → facet panel, so we pre-render that shape with low-opacity
    // gray tiles. This eliminates the "spinner-on-blank-modal" feel and
    // makes the wait time feel structured rather than empty.
    //
    // The spinner + status text are preserved (and given precedence in the
    // DOM order so SR users still hear "Scanning vault for conflicts").
    // The skeleton tiles are decorative — aria-hidden so AT doesn't read
    // them, and aria-busy on the wrapper so any AT that does descend
    // understands they're pending content.
    const loader = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-loader",
    });
    const icon = loader.createSpan({
      cls: "molbio-conflict-dashboard-loader-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, "loader-2");
    loader.createSpan({
      cls: "molbio-conflict-dashboard-loader-label",
      text: "Scanning vault for conflicts…",
    });

    // Skeleton tab strip — 9 placeholders matching the 9 facet checks.
    const tabSkel = this.rootEl.createDiv({
      cls: "molbio-conflict-skeleton-tabs",
      attr: {
        "aria-busy": "true",
        "aria-hidden": "true",
      },
    });
    for (let i = 0; i < 9; i++) {
      tabSkel.createDiv({ cls: "molbio-conflict-skeleton-tab" });
    }

    // Skeleton facet cards — 4 full-width placeholders matching the
    // eventual list of facet rows the dashboard renders.
    const cardSkel = this.rootEl.createDiv({
      cls: "molbio-conflict-skeleton-cards",
      attr: {
        "aria-busy": "true",
        "aria-hidden": "true",
      },
    });
    for (let i = 0; i < 4; i++) {
      cardSkel.createDiv({ cls: "molbio-conflict-skeleton-card" });
    }

    this.announce("Scanning vault for conflicts");
  }

  private renderError(): void {
    this.rootEl.empty();
    if (this.liveRegionEl) this.rootEl.appendChild(this.liveRegionEl);
    const errBox = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-error",
      attr: { role: "alert" },
    });
    const icon = errBox.createSpan({
      cls: "molbio-conflict-dashboard-error-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, "alert-triangle");
    errBox.createSpan({
      cls: "molbio-conflict-dashboard-error-msg",
      text: `Could not run conflict scan: ${this.loadError ?? "unknown error"}`,
    });
    // The error state offers a primary "Try again" CTA that re-runs the
    // scan in place, so the user needn't close and re-open the modal to retry.
    const retryBtn = errBox.createEl("button", {
      cls: "molbio-conflict-dashboard-cta is-primary",
      attr: { type: "button" },
    });
    const retryIcon = retryBtn.createSpan({
      cls: "molbio-conflict-dashboard-cta-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(retryIcon, "refresh-cw");
    retryBtn.createSpan({ text: "Try again" });
    retryBtn.addEventListener("click", () => {
      this.result = null;
      this.loadError = null;
      this.renderLoading();
      void this.runScan();
    });
    this.announce("Conflict scan failed");
  }

  private renderFull(): void {
    if (this.loadError !== null) {
      this.renderError();
      return;
    }
    if (!this.result) {
      this.renderLoading();
      return;
    }

    this.rootEl.empty();
    if (this.liveRegionEl) this.rootEl.appendChild(this.liveRegionEl);

    this.renderHeader();
    this.renderTabs();
    this.renderPanel();

    // If the user just clicked Rescan, focus returns
    // to the newly-rendered rescan button so keyboard tab order doesn't
    // escape to the modal root.
    if (this.shouldRefocusRescan) {
      this.shouldRefocusRescan = false;
      const newRescan = this.headerEl?.querySelector<HTMLButtonElement>(".molbio-conflict-dashboard-rescan");
      newRescan?.focus();
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Header — summary chip + rescan
  // ────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const r = this.result;
    if (!r) return;
    this.headerEl = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-header",
    });

    const total = r.summary.total;
    const summary = this.headerEl.createDiv({
      cls: "molbio-conflict-dashboard-summary",
    });
    const summaryIcon = summary.createSpan({
      cls: "molbio-conflict-dashboard-summary-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(summaryIcon, total > 0 ? "alert-triangle" : "check-circle-2");
    summary.toggleClass("is-clean", total === 0);

    const summaryText = summary.createDiv({
      cls: "molbio-conflict-dashboard-summary-text",
    });
    summaryText.createEl("h3", {
      cls: "molbio-conflict-dashboard-summary-title",
      text: total === 0
        ? "No vault conflicts found"
        : `${total} vault conflict${total === 1 ? "" : "s"} found`,
    });
    // In-app definition for new users: 1-line description of what this modal
    // is. Always rendered (independent of scan state) so the explainer is
    // never hidden by the dynamic copy below.
    summaryText.createEl("p", {
      cls: "molbio-modal-subtitle",
      text:
        "Vault-wide checks cover links, duplicates, and plasmid features. Inventory health checks inventory records and operations, so its count can differ.",
    });
    summaryText.createEl("p", {
      cls: "molbio-conflict-dashboard-summary-subtitle",
      text: total === 0
        ? "Links, properties, names, primers, and plasmid features look clear."
        : "Review each rule below. Preview and copy affected paths for a batch review.",
    });

    // Rescan button — read-only op, cheap to re-run.
    const rescanBtn = this.headerEl.createEl("button", {
      cls: "molbio-conflict-dashboard-rescan",
      attr: { type: "button", "aria-label": "Rescan vault for conflicts" },
    });
    const rescanIcon = rescanBtn.createSpan({
      cls: "molbio-conflict-dashboard-rescan-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(rescanIcon, "refresh-cw");
    rescanBtn.createSpan({ text: "Rescan" });
    rescanBtn.addEventListener("click", () => {
      this.result = null;
      this.loadError = null;
      // Remember we initiated from Rescan so that
      // when runScan re-renders the full UI, focus returns to the new
      // rescan button rather than escaping to the modal root.
      this.shouldRefocusRescan = true;
      this.renderLoading();
      void this.runScan(true);
    });
  }

  /** Set when the user clicked Rescan; consumed in
   * renderFull after re-render to restore focus to the new button. */
  private shouldRefocusRescan = false;

  // ────────────────────────────────────────────────────────────────────
  // Tab strip
  // ────────────────────────────────────────────────────────────────────

  private renderTabs(): void {
    const r = this.result;
    if (!r) return;

    this.tabBarEl = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-tabs",
    });

    // Build tab descriptors. We show "All" always; show a facet tab only
    // when its count > 0 (otherwise the strip would clutter with
    // empty zero-count chips). If every facet is empty, render only the
    // "All" tab — which then shows the clean state.
    const tabs: Array<{
      id: FacetId;
      button: HTMLButtonElement;
    }> = [];

    for (const meta of FACET_ORDER) {
      const count = meta.id === "all"
        ? r.summary.total
        : this.facetEntries(r, meta.id).length;
      if (meta.id !== "all" && count === 0) continue;

      const btn = this.tabBarEl.createEl("button", {
        cls: "molbio-conflict-dashboard-tab",
        attr: { type: "button" },
      });
      const icon = btn.createSpan({
        cls: "molbio-conflict-dashboard-tab-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(icon, meta.icon);
      btn.createSpan({
        cls: "molbio-conflict-dashboard-tab-label",
        text: meta.label,
      });
      btn.createSpan({
        cls: `molbio-conflict-dashboard-tab-badge${count === 0 ? " is-zero" : ""}`,
        text: String(count),
        attr: { "aria-label": `${count} conflict${count === 1 ? "" : "s"}` },
      });
      // Wire aria-controls so screen readers
      // associate each tab with the shared panel. Tab id used as the
      // tab button's DOM id so the panel can also point back via
      // aria-labelledby on render.
      btn.id = `${this.panelDomId}-tab-${meta.id}`;
      btn.setAttribute("aria-controls", this.panelDomId);
      tabs.push({ id: meta.id, button: btn });
    }

    // If the current activeFacet is no longer present (e.g. user
    // rescanned and the previously-active facet cleared), fall back to
    // "all" so the panel doesn't render against a missing tab.
    if (!tabs.find((t) => t.id === this.activeFacet)) {
      this.activeFacet = "all";
    }

    this.tabController = setupAccessibleTablist<FacetId>(
      this.tabBarEl,
      tabs,
      {
        activeId: this.activeFacet,
        ariaLabel: "Conflict facets",
        onSelect: (id) => {
          if (id === this.activeFacet) return;
          this.activeFacet = id;
          this.tabController?.setActive(id);
          this.renderPanel();
          const meta = FACET_ORDER.find((m) => m.id === id);
          this.announce(`${meta?.label ?? id} tab selected.`);
        },
      },
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Panel — facet content
  // ────────────────────────────────────────────────────────────────────

  private renderPanel(): void {
    const r = this.result;
    if (!r) return;

    if (this.panelEl) {
      this.panelEl.remove();
    }
    this.panelRenderToken += 1;
    this.panelEl = this.rootEl.createDiv({
      cls: "molbio-conflict-dashboard-panel",
    });
    // wire ARIA panel role + association to the active
    // tab button so screen readers report the tab→panel relationship.
    this.panelEl.id = this.panelDomId;
    this.panelEl.setAttribute("role", "tabpanel");
    this.panelEl.setAttribute("aria-labelledby", `${this.panelDomId}-tab-${this.activeFacet}`);
    if (!prefersReducedMotion()) {
      this.panelEl.addClass("molbio-conflict-dashboard-fade-in");
      // track timer id so onClose can clear it; capture
      // the panel locally so a fast tab switch doesn't remove the class
      // from the wrong panel.
      if (this.fadeTimeoutId !== null) {
        window.clearTimeout(this.fadeTimeoutId);
      }
      const panel = this.panelEl;
      this.fadeTimeoutId = window.setTimeout(() => {
        this.fadeTimeoutId = null;
        panel.removeClass("molbio-conflict-dashboard-fade-in");
      }, 200);
    }

    if (this.activeFacet === "all") {
      this.renderAllFacet();
    } else {
      this.renderSingleFacet(this.activeFacet);
    }
  }

  private renderAllFacet(): void {
    const r = this.result;
    if (!r || !this.panelEl) return;

    if (r.summary.total === 0) {
      const notes = this.lastScanNoteCount ?? 0;
      this.panelEl.createEl("p", {
        cls: "molbio-conflict-dashboard-scan-stats",
        text: notes > 0
          ? `${notes.toLocaleString()} ${notes === 1 ? "note" : "notes"} scanned in ${this.lastScanMs ?? 0} ms.`
          : "Scan complete.",
      });
      return;
    }

    // Each rule is one collapsible group. Expand on demand so a vault with
    // thousands of matches does not create thousands of cards on open.
    let openedFirst = false;
    for (const group of conflictRuleGroups(r)) {
      const meta = FACET_ORDER.find((item) => item.id === group.id)!;
      const entries = this.facetEntries(r, group.id);
      const section = this.panelEl.createEl("details", { cls: "molbio-conflict-dashboard-section" });
      const summary = section.createEl("summary", { cls: "molbio-conflict-dashboard-rule-summary" });
      this.renderFacetHeader(summary, meta, group.count);
      this.renderBulkPreview(section, group.id, entries);
      const list = section.createDiv({ cls: "molbio-conflict-dashboard-entries", attr: { role: "list" } });
      section.addEventListener("toggle", () => {
        if (section.open && list.childElementCount === 0) this.renderEntriesChunked(list, group.id, entries);
      });
      if (!openedFirst) {
        openedFirst = true;
        section.open = true;
        this.renderEntriesChunked(list, group.id, entries);
      }
    }
  }

  private renderSingleFacet(facetId: FacetId): void {
    if (!this.panelEl || !this.result) return;
    const meta = FACET_ORDER.find((m) => m.id === facetId);
    if (!meta) return;
    const entries = this.facetEntries(this.result, facetId);

    this.renderFacetHeader(this.panelEl, meta, entries.length);

    if (entries.length === 0) {
      // Pass `withBackToAll: true` so the empty card offers a
      // "Back to All" CTA that switches the active facet back
      // to the overview tab, instead of dead-ending the user.
      this.renderEmptyState(this.panelEl, "No conflicts in this category.", {
        withBackToAll: true,
      });
      return;
    }

    this.renderBulkPreview(this.panelEl, facetId, entries);
    const list = this.panelEl.createDiv({
      cls: "molbio-conflict-dashboard-entries",
      attr: { role: "list" },
    });
    this.renderEntriesChunked(list, facetId, entries);
  }

  private renderEntriesChunked(list: HTMLElement, facetId: FacetId, entries: readonly unknown[]): void {
    const token = this.panelRenderToken;
    const pageSize = 40;
    let offset = 0;
    const append = (): void => {
      if (token !== this.panelRenderToken) return;
      const next = Math.min(offset + pageSize, entries.length);
      this.renderEntries(list, facetId, entries.slice(offset, next));
      offset = next;
      if (offset < entries.length) {
        const more = list.createEl("button", {
          cls: "molbio-conflict-dashboard-cta",
          text: `Show next ${Math.min(pageSize, entries.length - offset)} (${entries.length - offset} remaining)`,
          attr: { type: "button" },
        });
        more.addEventListener("click", () => {
          more.remove();
          append();
        });
      }
    };
    append();
  }

  private affectedPaths(facetId: FacetId, entries: readonly unknown[]): string[] {
    const paths = new Set<string>();
    for (const item of entries) {
      const entry = item as Record<string, unknown>;
      const value = facetId === "missingParents" ? entry.note
        : facetId === "brokenInventoryLinks" || facetId === "featureOutOfBounds" ? entry.plasmid
        : facetId === "unbindingPrimers" ? entry.primer
        : facetId === "frontmatterDrift" ? entry.notePath
        : facetId === "duplicateFeatureNames" ? entry.plasmidPath
        : facetId === "duplicatePrimerNames" ? "Primers.md" : entry.paths;
      for (const path of Array.isArray(value) ? value : [value]) {
        if (typeof path === "string" && path) paths.add(path);
      }
    }
    return [...paths].sort();
  }

  private renderBulkPreview(parent: HTMLElement, facetId: FacetId, entries: readonly unknown[]): void {
    const paths = this.affectedPaths(facetId, entries);
    if (paths.length === 0) return;
    const preview = parent.createEl("details", { cls: "molbio-conflict-dashboard-bulk-preview" });
    preview.createEl("summary", { text: `Preview ${paths.length} affected ${paths.length === 1 ? "path" : "paths"}` });
    preview.createEl("p", { text: "Review the paths before copying them. No notes will change." });
    let rendered = false;
    preview.addEventListener("toggle", () => {
      if (!preview.open || rendered) return;
      rendered = true;
      preview.createEl("pre", { cls: "molbio-conflict-dashboard-path-preview", text: paths.join("\n") });
    });
    const copy = preview.createEl("button", { text: "Copy paths", attr: { type: "button" } });
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(paths.join("\n"))
        .then(() => this.announce(`${paths.length} ${paths.length === 1 ? "path" : "paths"} copied.`))
        .catch((err) => notify.error("Copy paths", err));
    });
  }

  private renderFacetHeader(
    parent: HTMLElement,
    meta: FacetMeta,
    count: number,
  ): void {
    const header = parent.createDiv({
      cls: "molbio-conflict-dashboard-facet-header",
    });
    const icon = header.createSpan({
      cls: "molbio-conflict-dashboard-facet-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, meta.icon);
    const titleWrap = header.createDiv({
      cls: "molbio-conflict-dashboard-facet-titles",
    });
    const titleRow = titleWrap.createDiv({
      cls: "molbio-conflict-dashboard-facet-title-row",
    });
    titleRow.createEl("h4", {
      cls: "molbio-conflict-dashboard-facet-title",
      text: meta.label,
    });
    titleRow.createSpan({
      cls: "molbio-conflict-dashboard-facet-count",
      text: `${count} entr${count === 1 ? "y" : "ies"}`,
    });
    titleWrap.createEl("p", {
      cls: "molbio-conflict-dashboard-facet-description",
      text: meta.description,
    });
  }

  private renderEmptyState(
    parent: HTMLElement,
    label: string,
    opts: { withBackToAll?: boolean } = {},
  ): void {
    const empty = parent.createDiv({
      cls: "molbio-conflict-dashboard-empty",
    });
    const icon = empty.createSpan({
      cls: "molbio-conflict-dashboard-empty-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, "check-circle-2");
    empty.createSpan({
      cls: "molbio-conflict-dashboard-empty-label",
      text: label,
    });
    // Optionally offer a "Back to All" CTA so a facet-tab
    // empty state doesn't dead-end the user. The dashboard's tab strip
    // already filters out zero-count facets, so this CTA mostly fires in
    // race conditions (e.g., between a rescan that just cleared the
    // active facet and the next selection).
    if (opts.withBackToAll) {
      const backBtn = empty.createEl("button", {
        cls: "molbio-conflict-dashboard-cta",
        attr: { type: "button" },
      });
      const backIcon = backBtn.createSpan({
        cls: "molbio-conflict-dashboard-cta-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(backIcon, "arrow-left");
      backBtn.createSpan({ text: "Back to all" });
      backBtn.addEventListener("click", () => {
        if (this.activeFacet === "all") return;
        this.activeFacet = "all";
        this.tabController?.setActive("all");
        this.renderPanel();
        this.announce("All tab selected.");
      });
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Entry rendering — facet-typed dispatch.
  // ────────────────────────────────────────────────────────────────────

  private facetEntries(
    r: ConflictDashboardResult,
    facetId: FacetId,
  ): readonly unknown[] {
    switch (facetId) {
      case "missingParents": return r.missingParents;
      case "brokenInventoryLinks": return r.brokenInventoryLinks;
      case "unbindingPrimers": return r.unbindingPrimers;
      case "featureOutOfBounds": return r.featureOutOfBounds;
      case "frontmatterDrift": return r.frontmatterDrift;
      // The four duplicate-detection facets.
      case "duplicateBarcodes": return r.duplicateBarcodes;
      case "duplicatePlasmidBasenames": return r.duplicatePlasmidBasenames;
      case "duplicatePrimerNames": return r.duplicatePrimerNames;
      case "duplicateFeatureNames": return r.duplicateFeatureNames;
      case "all": return [];
    }
  }

  private renderEntries(
    list: HTMLElement,
    facetId: FacetId,
    entries: readonly unknown[],
  ): void {
    for (const entry of entries) {
      const row = list.createDiv({
        cls: "molbio-conflict-dashboard-entry",
        attr: { role: "listitem" },
      });
      switch (facetId) {
        case "missingParents":
          this.renderMissingParentEntry(row, entry as MissingParentEntry);
          break;
        case "brokenInventoryLinks":
          this.renderBrokenInventoryEntry(row, entry as BrokenInventoryLinkEntry);
          break;
        case "unbindingPrimers":
          this.renderUnbindingPrimerEntry(row, entry as UnbindingPrimerEntry);
          break;
        case "featureOutOfBounds":
          this.renderFeatureOutOfBoundsEntry(row, entry as FeatureOutOfBoundsEntry);
          break;
        case "frontmatterDrift":
          this.renderFrontmatterDriftEntry(row, entry as FrontmatterDriftFileEntry);
          break;
        // The four duplicate-detection facet renderers.
        case "duplicateBarcodes":
          this.renderDuplicateBarcodeEntry(row, entry as DuplicateBarcodeEntry);
          break;
        case "duplicatePlasmidBasenames":
          this.renderDuplicatePlasmidBasenameEntry(row, entry as DuplicatePlasmidBasenameEntry);
          break;
        case "duplicatePrimerNames":
          this.renderDuplicatePrimerNameEntry(row, entry as DuplicatePrimerNameEntry);
          break;
        case "duplicateFeatureNames":
          this.renderDuplicateFeatureNameEntry(row, entry as DuplicateFeatureNameEntry);
          break;
      }
    }
  }

  // ── individual facet renderers ───────────────────────────────────────

  private renderMissingParentEntry(
    row: HTMLElement,
    entry: MissingParentEntry,
  ): void {
    this.renderEntryBody(row, {
      sourcePath: entry.note,
      sourceLabel: this.basenameOf(entry.note),
      sourcePrefix: "Child note",
      reason: `References missing parent: ${entry.missingParent}`,
      ctas: [
        {
          label: "Open child note",
          icon: "file-text",
          onClick: () => void this.openNote(entry.note),
        },
      ],
    });
  }

  private renderBrokenInventoryEntry(
    row: HTMLElement,
    entry: BrokenInventoryLinkEntry,
  ): void {
    this.renderEntryBody(row, {
      sourcePath: entry.plasmid,
      sourceLabel: this.basenameOf(entry.plasmid),
      sourcePrefix: "Plasmid",
      reason: `Missing stock note: ${entry.missingStockId}`,
      ctas: [
        {
          label: "Register stock",
          icon: "package-plus",
          primary: true,
          onClick: () => {
            // Pre-bind the canonical plasmid path in the Inventory modal.
            // Keeping this exact path lets registration validate one note
            // without waiting for a cold shared-note-index alias scan.
            this.close();
            try {
              // pass `enteredFrom: "conflicts"`
              // so the Inventory modal can render a breadcrumb chip
              // ("From Conflicts dashboard") and keep the workflow
              // context visible to the user.
              openInventoryModal(this.app, this.inventoryPlugin, {
                initialLinkPlasmid: entry.plasmid,
                enteredFrom: "conflicts",
              });
            } catch (err) {
              notify.error("Open inventory", err);
            }
          },
        },
        {
          label: "Open plasmid",
          icon: "external-link",
          onClick: () => void this.openNote(entry.plasmid),
        },
      ],
    });
  }

  private renderUnbindingPrimerEntry(
    row: HTMLElement,
    entry: UnbindingPrimerEntry,
  ): void {
    this.renderEntryBody(row, {
      sourcePath: entry.primer,
      sourceLabel: this.basenameOf(entry.primer),
      sourcePrefix: "Primer",
      reason: `Target ${entry.targetPlasmid}: ${entry.reason}`,
      ctas: [
        {
          label: "Open primer note",
          icon: "file-text",
          primary: true,
          onClick: () => void this.openNote(entry.primer),
        },
      ],
    });
  }

  private renderFeatureOutOfBoundsEntry(
    row: HTMLElement,
    entry: FeatureOutOfBoundsEntry,
  ): void {
    this.renderEntryBody(row, {
      sourcePath: entry.plasmid,
      sourceLabel: this.basenameOf(entry.plasmid),
      sourcePrefix: "Plasmid",
      reason: `Feature "${entry.feature}" (${entry.start}–${entry.end}) — ${entry.reason} (plasmid length ${entry.length})`,
      ctas: [
        {
          label: "Open plasmid",
          icon: "file-text",
          primary: true,
          onClick: () => void this.openNote(entry.plasmid),
        },
      ],
    });
  }

  /**
   * Differing property values need a human choice. The current key stays
   * authoritative; this row only opens the source note for inspection.
   */
  private renderFrontmatterDriftEntry(
    row: HTMLElement,
    entry: FrontmatterDriftFileEntry,
  ): void {
    const reason = entry.driftSummary
      ? `Values differ: ${entry.driftSummary}`
      : `${entry.driftCount} differing ${entry.driftCount === 1 ? "value" : "values"}`;
    this.renderEntryBody(row, {
      sourcePath: entry.notePath,
      sourceLabel: entry.noteBasename,
      sourcePrefix: "Note",
      reason,
      ctas: [
        {
          label: "Open note",
          icon: "file-text",
          onClick: () => void this.openNote(entry.notePath),
        },
      ],
    });
  }

  /**
   * Duplicate barcode renderer. Each group is a single barcode
   * value shared by 2+ inventory notes. The first path becomes the row's
   * canonical source link; the remaining paths appear in the reason line
   * so the user can see at a glance which other notes carry the same code.
   * Each colliding note gets an "Open <basename>" CTA so the user can hop
   * directly to any of them. Resolution is manual (rename the barcode on
   * the stale items) — there's no auto-fix because the canonical mapping
   * is a user judgement call, so no primary CTA is set.
   */
  private renderDuplicateBarcodeEntry(
    row: HTMLElement,
    entry: DuplicateBarcodeEntry,
  ): void {
    const paths = entry.paths ?? [];
    const primaryPath = paths[0] ?? "";
    const others = paths.slice(1);
    const reason = others.length > 0
      ? `Barcode "${entry.barcode}" also appears on: ${others.map((p) => this.basenameOf(p)).join(", ")}`
      : `Barcode "${entry.barcode}" appears on ${paths.length} inventory items.`;
    this.renderEntryBody(row, {
      sourcePath: primaryPath,
      sourceLabel: this.basenameOf(primaryPath),
      sourcePrefix: "Inventory",
      reason,
      ctas: paths.map((p) => ({
        label: `Open ${this.basenameOf(p)}`,
        icon: "file-text",
        onClick: () => void this.openNote(p),
      })),
    });
  }

  /**
   * Duplicate plasmid-basename renderer. Two markdown files
   * with the same basename (e.g., `Inbox/pUC19.md` and `Archive/pUC19.md`)
   * make the HTTP bridge's plasmid resolver raise AMBIGUOUS_PLASMID. The
   * row exposes Open buttons on every colliding path so the user can pick
   * which one to keep / rename.
   */
  private renderDuplicatePlasmidBasenameEntry(
    row: HTMLElement,
    entry: DuplicatePlasmidBasenameEntry,
  ): void {
    const paths = entry.paths ?? [];
    const primaryPath = paths[0] ?? "";
    const others = paths.slice(1);
    const reason = others.length > 0
      ? `Basename "${entry.basename}" also at: ${others.join(", ")}`
      : `Basename "${entry.basename}" appears on ${paths.length} ${paths.length === 1 ? "file" : "files"}.`;
    this.renderEntryBody(row, {
      sourcePath: primaryPath,
      sourceLabel: entry.basename,
      sourcePrefix: "Path",
      reason,
      ctas: paths.map((p) => ({
        label: `Open ${p}`,
        icon: "external-link",
        onClick: () => void this.openNote(p),
      })),
    });
  }

  /**
   * Duplicate primer-name renderer. All entries live in the
   * same `Primers.md` doc, so the row links to it directly. The reason
   * line lists the 1-based entry indices (rendered by the engine in the
   * `sources` array) so the user can locate the colliding rows quickly.
   */
  private renderDuplicatePrimerNameEntry(
    row: HTMLElement,
    entry: DuplicatePrimerNameEntry,
  ): void {
    const sources = entry.sources ?? [];
    const reason = sources.length > 0
      ? `Primer name "${entry.name}" appears at ${sources.join("; ")}`
      : `Primer name "${entry.name}" appears more than once.`;
    this.renderEntryBody(row, {
      sourcePath: "Primers.md",
      sourceLabel: "Primers.md",
      sourcePrefix: "Library",
      reason,
      ctas: [
        {
          label: "Open Primers.md",
          icon: "file-text",
          primary: true,
          onClick: () => void this.openNote("Primers.md"),
        },
      ],
    });
  }

  /**
   * Duplicate feature-name renderer. Surfaces a single plasmid
   * note that has two features sharing a name but with different start/end
   * coords. Reason line spells out each coord pair so the user can decide
   * whether to rename or merge.
   */
  private renderDuplicateFeatureNameEntry(
    row: HTMLElement,
    entry: DuplicateFeatureNameEntry,
  ): void {
    const features = entry.features ?? [];
    const coordList = features.map((f) => `${f.start}-${f.end}`).join(", ");
    const reason = `Feature "${entry.name}" appears ${features.length} times with coords: ${coordList}`;
    this.renderEntryBody(row, {
      sourcePath: entry.plasmidPath,
      sourceLabel: this.basenameOf(entry.plasmidPath),
      sourcePrefix: "Plasmid",
      reason,
      ctas: [
        {
          label: "Open plasmid",
          icon: "file-text",
          primary: true,
          onClick: () => void this.openNote(entry.plasmidPath),
        },
      ],
    });
  }

  // ── shared body rendering ────────────────────────────────────────────

  private renderEntryBody(
    row: HTMLElement,
    opts: {
      sourcePath: string;
      sourceLabel: string;
      sourcePrefix: string;
      reason: string;
      ctas: Array<{
        label: string;
        icon?: string;
        primary?: boolean;
        onClick: () => void;
      }>;
    },
  ): void {
    const meta = row.createDiv({ cls: "molbio-conflict-dashboard-entry-meta" });
    meta.createSpan({
      cls: "molbio-conflict-dashboard-entry-prefix",
      text: `${opts.sourcePrefix}:`,
    });
    const link = meta.createEl("button", {
      cls: "molbio-conflict-dashboard-entry-link",
      text: opts.sourceLabel,
      attr: {
        type: "button",
        "aria-label": `Open ${opts.sourceLabel}`,
        "aria-description": opts.sourcePath,
        "data-full-text": opts.sourcePath,
      },
    });
    link.addEventListener("click", () => void this.openNote(opts.sourcePath));

    row.createDiv({
      cls: "molbio-conflict-dashboard-entry-reason",
      text: opts.reason,
    });

    if (opts.ctas.length === 0) return;
    const actions = row.createDiv({
      cls: "molbio-conflict-dashboard-entry-actions",
    });
    for (const cta of opts.ctas) {
      const btn = actions.createEl("button", {
        cls: `molbio-conflict-dashboard-cta${cta.primary ? " is-primary" : ""}`,
        attr: { type: "button" },
      });
      if (cta.icon) {
        const icon = btn.createSpan({
          cls: "molbio-conflict-dashboard-cta-icon",
          attr: { "aria-hidden": "true" },
        });
        setIcon(icon, cta.icon);
      }
      btn.createSpan({ text: cta.label });
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        cta.onClick();
      });
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────────────

  private basenameOf(path: string): string {
    const slash = path.lastIndexOf("/");
    const stem = slash >= 0 ? path.slice(slash + 1) : path;
    return stem.replace(/\.md$/i, "");
  }

  private async openNote(path: string): Promise<void> {
    try {
      await this.app.workspace.openLinkText(path, "", false);
      this.close();
    } catch (err) {
      notify.error(`Open ${path}`, err);
    }
  }

  /**
   * Override the base-class announce() so the dashboard's clear-then-set
   * re-announce pattern survives. Identical text triggers a 30 ms quiet
   * window before re-setting so screen readers re-read it (otherwise SRs
   * silently ignore identical setText calls).
   */
  protected announce(message: string): void {
    if (!this.liveRegionEl) return;
    this.liveRegionEl.setText("");
    // Track the timer id so onClose can clear
    // it; otherwise close-mid-announce would still leave the setText running.
    if (this.announceTimeoutId !== null) {
      window.clearTimeout(this.announceTimeoutId);
    }
    this.announceTimeoutId = window.setTimeout(() => {
      this.announceTimeoutId = null;
      this.liveRegionEl?.setText(message);
    }, 30);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Public open helper — main.ts wires this to the command.
// ────────────────────────────────────────────────────────────────────────────

export function openConflictDashboardModal(
  app: App,
  inventoryPlugin: InventoryModalPlugin | null = null,
): void {
  new ConflictDashboardModal(app, inventoryPlugin).open();
}
