/**
 * all-actions-modal.ts — Standalone "All MolBio actions" modal.
 *
 * Background: the workflow dock's "All actions" grid is
 * rendered exclusively inside the plasmid side panel — power users cannot
 * reach "everything in one place" unless a plasmid note is the active leaf.
 * This modal lifts the same descriptor set (`WORKFLOW_DOCK_ACTIONS`) out of
 * the panel and exposes it from anywhere: command palette, hotkey, or a
 * dock entry point. Actions are grouped by `WorkflowStage` (Start, Annotate,
 * Run, Visualize, Organize and export) and filtered live by a search input.
 *
 * Each action button dispatches via `executeWorkbenchCommand`, which is
 * the same call path used by `renderWorkbenchActionButton` inside the dock
 * — so a button click here is functionally identical to a click in the
 * inline grid (molbio: prefix resolution, legacy-id fallback, Notice on
 * miss). The modal closes immediately after a successful dispatch so the
 * user lands on whatever surface the action opened (modal, sidebar, new
 * note) without a stale "All actions" overlay in their face.
 *
 * No-plasmid handling: many actions in `WORKFLOW_DOCK_ACTIONS` declare
 * `availability: requiresPlasmid` (or `requiresSequence`) — they'll Notice
 * "Open a plasmid note first" if invoked without a plasmid. Rather than
 * gray out half the grid (which hides discoverability — the user can't
 * SEE that a tool exists), we display a single non-modal banner at the
 * top when no plasmid is open. Buttons stay clickable; the per-action
 * availability gate fires on click and surfaces the same "open a plasmid"
 * Notice it already does in the inline dock, keeping discovery first.
 */

import { App, type TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import {
  WORKFLOW_DOCK_ACTIONS,
  WORKFLOW_STAGE_ORDER,
  type ActionContext,
  type WorkbenchAction,
  type WorkbenchActionId,
  type WorkflowStage,
  executeWorkbenchCommand,
  executeWorkbenchAction,
  renderWorkbenchActionButton,
} from "./workbench-actions";
import { rafDebounce } from "./ui-utils";
import { anchorModalTop } from "./modal-layout-stability";
import { notify } from "../util/notify";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import {
  closeAllActionsAfterSuccessfulDispatch,
  readAllActionsPlasmid,
} from "./all-actions-runtime";

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Stable grouping of every workflow-dock action by its declared stage.
 * Mirrors `getWorkflowActionsForStage` but returns the full map in one
 * pass so we don't iterate `WORKFLOW_DOCK_ACTIONS` once per stage.
 *
 * Exported for test coverage — the test asserts (a) every action ends up
 * in exactly one bucket and (b) no ids are duplicated across buckets.
 */
export function groupActionsByStage(
  actions: ReadonlyArray<WorkbenchAction> = WORKFLOW_DOCK_ACTIONS,
): Record<WorkflowStage, WorkbenchAction[]> {
  const buckets: Record<WorkflowStage, WorkbenchAction[]> = {
    "Start": [],
    "Annotate": [],
    "Run": [],
    "Visualize": [],
    "Organize and export": [],
  };
  for (const action of actions) {
    if (!action.stage) continue;
    buckets[action.stage].push(action);
  }
  return buckets;
}

export interface AllActionsCatalogGroup {
  label: string | null;
  actions: WorkbenchAction[];
}

interface AllActionsCatalogGroupDefinition {
  label: string;
  actionIds: ReadonlyArray<WorkbenchActionId>;
}

/**
 * Decision-oriented subgroups for the broad lifecycle stages. The action
 * registry remains the source of truth; these arrays only define scan order
 * and headings in the “All actions” catalog.
 */
export const ALL_ACTIONS_CATALOG_GROUPS: Partial<
  Record<WorkflowStage, ReadonlyArray<AllActionsCatalogGroupDefinition>>
> = {
  Start: [
    { label: "Create or plan", actionIds: ["guided-workflow", "create-plasmid", "create-length-map", "create-plasmid-from-sample"] },
    { label: "Import", actionIds: ["import-sequence-into-note", "import-genbank", "import-fasta", "import-accession"] },
  ],
  Annotate: [
    { label: "Annotate this plasmid", actionIds: ["add-feature", "auto-annotate", "find-orfs"] },
    { label: "Search and libraries", actionIds: ["find-feature", "primer-library", "open-feature-library"] },
  ],
  Run: [
    { label: "Prepare and analyze", actionIds: ["simulate-digest", "linear-restriction-map", "simulate-pcr", "design-primers", "molecular-calculators"] },
    { label: "Edit sequence", actionIds: ["design-sdm", "find-crispr-guides", "optimize-codons"] },
    { label: "Assemble constructs", actionIds: ["gibson-assembly", "golden-gate-assembly", "ligate-fragments", "gateway"] },
  ],
  "Organize and export": [
    { label: "Compare and verify", actionIds: ["compare-plasmids", "align-sequences", "multi-sequence-alignment", "open-vault-alignment", "compare-msa-trees", "import-ab1", "open-msa-builder"] },
    { label: "Plan and document", actionIds: ["create-cloning-canvas", "batch-operations", "new-notebook-entry", "design-review-packet", "open-notebook-index", "open-library", "open-inventory"] },
    { label: "Tools and integrations", actionIds: ["sync-plasmid-metadata", "open-module-manager", "open-agent-terminal"] },
    { label: "Export", actionIds: ["excalidraw-export-active-note", "export-genbank", "export-fasta", "export-map-png", "export-map-svg", "export-feature-table-csv"] },
  ],
};

/** Group one stage without dropping newly registered actions. */
export function groupActionsForCatalogStage(
  stage: WorkflowStage,
  actions: ReadonlyArray<WorkbenchAction>,
): AllActionsCatalogGroup[] {
  const definitions = ALL_ACTIONS_CATALOG_GROUPS[stage];
  if (!definitions) return [{ label: null, actions: [...actions] }];

  const byId = new Map(actions.map((action) => [action.id, action] as const));
  const claimed = new Set<WorkbenchActionId>();
  const groups: AllActionsCatalogGroup[] = [];
  for (const definition of definitions) {
    const groupedActions = definition.actionIds
      .map((id) => byId.get(id))
      .filter((action): action is WorkbenchAction => Boolean(action));
    if (groupedActions.length === 0) continue;
    for (const action of groupedActions) claimed.add(action.id);
    groups.push({ label: definition.label, actions: groupedActions });
  }
  const ungrouped = actions.filter((action) => !claimed.has(action.id));
  if (ungrouped.length > 0) groups.push({ label: "Other", actions: ungrouped });
  return groups;
}

/**
 * The row Enter in the search field runs: the first shown row a person can
 * use. Unavailable rows stay clickable (they explain themselves with a
 * notice) and carry `aria-disabled`, not the native `disabled`, so both are
 * checked. When every shown row is unavailable, the first shown row still
 * runs, so Enter answers with its reason instead of doing nothing.
 */
export function pickAllActionsEnterTarget<T extends {
  style: { display: string };
  disabled: boolean;
  getAttribute(name: string): string | null;
}>(rows: ReadonlyArray<T>): T | undefined {
  const shown = rows.filter((row) => row.style.display !== "none" && !row.disabled);
  return shown.find((row) => row.getAttribute("aria-disabled") !== "true") ?? shown[0];
}

/** Words the shorter descriptions dropped: a search that found the row before still finds it. */
const ALL_ACTIONS_SEARCH_ALIASES: Readonly<Record<string, string>> = {
  "create-plasmid-from-sample": "sample example demo pUC19 pBR322 pET28a",
  "golden-gate-assembly": "multiple parts",
  "open-agent-terminal": "MolBio-aware",
};

function catalogGroupLabelForAction(action: WorkbenchAction): string {
  if (!action.stage) return "";
  const definition = ALL_ACTIONS_CATALOG_GROUPS[action.stage]?.find((group) =>
    group.actionIds.includes(action.id));
  return definition?.label ?? "";
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Lowercased haystack for each action — precomputed once at modal open so
 * keystroke filtering is a single `String.includes` per row, not a join +
 * toLowerCase rebuild every input event.
 */
interface ActionWithHaystack {
  action: WorkbenchAction;
  haystackLower: string;
}

/** Preserve an originating panel's plasmid file when its custom leaf is
 * active. Obsidian's `getActiveFile()` can be null for non-Markdown leaves. */
export function resolveAllActionsContextFile(app: App, preferredFile?: TFile | null): TFile | null {
  return preferredFile ?? resolveActivePlasmidFile(app);
}

export class AllActionsModal extends MolBioModal {
  private query = "";
  private resultsEl: HTMLElement | null = null;
  private searchEl: HTMLInputElement | null = null;
  private emptyEl: HTMLElement | null = null;
  private contextBannerEl: HTMLElement | null = null;
  private isOpen = false;
  private contextLoadRevision = 0;
  /**
   * Cached action context built once at open. Action availability gates
   * (requiresPlasmid / requiresSequence) read from this object — we pass
   * the active file + the canonical plasmid parsed from its note body. Until
   * that asynchronous read resolves, the grid stays in a loading state so a
   * user cannot dispatch against guessed or fabricated sequence readiness.
   */
  private ctx: ActionContext;
  /**
   * Precomputed `{action, haystackLower}` array — built once in onOpen() and
   * reused across every keystroke, instead of a per-keystroke join + toLowerCase
   * loop in `matches()` for ~30 actions × N keystrokes.
   */
  private indexed: ActionWithHaystack[] = [];
  /**
   * Cached `groupActionsByStage()` result — the grouping doesn't change for
   * the modal's lifetime, so it is built once rather than on every keystroke.
   */
  private groupedCache: Record<WorkflowStage, WorkbenchAction[]> | null = null;
  /**
   * Track each rendered action button with
   * its precomputed haystack so `updateVisibility()` can toggle display
   * on input change instead of rebuilding the entire grid (~65 buttons,
   * each with icon + description + click handler) on every keystroke.
   *
   * - `actionRowEntries` is one entry per rendered button.
   * - `stageSectionEntries` holds each stage container and a list of button
   *   indices belonging to it — so we can hide the whole stage when none of
   *   its buttons match.
   */
  private actionRowEntries: Array<{
    el: HTMLButtonElement;
    haystack: string;
    intrinsicallyHidden: boolean;
  }> = [];
  private stageSectionEntries: Array<{
    el: HTMLElement;
    rowIndices: number[];
  }> = [];
  private catalogGroupEntries: Array<{
    el: HTMLElement;
    rowIndices: number[];
  }> = [];
  private emptyTitleEl: HTMLElement | null = null;
  private enterTargetEl: HTMLButtonElement | null = null;
  /**
   * RAF-debounced visibility update — coalesces multiple keystrokes in
   * the same frame into one DOM pass. Rebuilding the entire
   * stage-grouped grid (~65 buttons) on every keystroke would cause a
   * perceptible filter-flash + reflow per input event.
   */
  private renderResultsDebounced = rafDebounce(() => this.updateVisibility());
  private readonly preferredFile?: TFile | null;

  constructor(app: App, preferredFile?: TFile | null) {
    super(app, {
      title: "All MolBio actions",
      description:
        "Search by method, enzyme, or outcome, or browse the list.",
      size: "lg",
    });
    this.preferredFile = preferredFile;
    const currentFile = resolveAllActionsContextFile(app, preferredFile);
    this.ctx = {
      app,
      currentFile,
      currentPlasmid: null,
      selectedFeature: null,
      selectedFeatures: [],
    };
  }

  onOpen(): void {
    super.onOpen();
    this.isOpen = true;
    const loadRevision = ++this.contextLoadRevision;
    this.ctx.currentFile = resolveAllActionsContextFile(this.app, this.preferredFile);
    this.ctx.currentPlasmid = null;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-all-actions-modal");

    // ── Precompute indexed haystacks + grouping ────────────────────────────
    // The action list is static for the modal's lifetime, so we build the
    // lowercased haystack and the stage-grouping exactly once here instead
    // of rebuilding both on every keystroke.
    this.indexed = WORKFLOW_DOCK_ACTIONS.map((action) => ({
      action,
      haystackLower: [
        action.label ?? "",
        action.description ?? "",
        action.id ?? "",
        action.stage ?? "",
        catalogGroupLabelForAction(action),
        ALL_ACTIONS_SEARCH_ALIASES[action.id] ?? "",
      ]
        .join(" ")
        .toLowerCase(),
    }));
    this.groupedCache = groupActionsByStage();

    // ── Search input ───────────────────────────────────────────────────────
    const search = contentEl.createEl("input", {
      cls: "molbio-shortcuts-search molbio-all-actions-search",
      attr: {
        type: "search",
        name: "molbio-action-search",
        placeholder: "Search actions by name or description…",
        "aria-label": "Search MolBio actions",
        autocomplete: "off",
        spellcheck: "false",
      },
    }) as HTMLInputElement;
    this.searchEl = search;
    search.disabled = true;
    search.setAttribute("aria-busy", "true");
    search.addEventListener("input", () => {
      this.query = search.value.trim().toLowerCase();
      // Coalesce keystrokes via rafDebounce so rapid
      // typing produces one DOM rebuild per frame, not one per keystroke.
      this.renderResultsDebounced();
    });
    // Enter triggers the first matching button. We hook on the input so
    // the user never has to leave the search field to fire the top hit —
    // a power-user pattern matching command palette behavior.
    //
    // With show/hide filtering, hidden buttons remain in the
    // DOM (display: none), so the bare `:not([disabled])` selector would
    // happily fire the first FILTERED-OUT button. Walk `actionRowEntries`
    // in document order and pick the first whose owner button is both
    // visible AND usable — matches what the user actually sees.
    search.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      // The filter runs on the next frame; apply the typed query now so a fast
      // Enter runs a row of this query, not of the previous one.
      this.updateVisibility();
      const firstBtn = pickAllActionsEnterTarget(this.actionRowEntries.map((entry) => entry.el));
      if (firstBtn) {
        ev.preventDefault();
        firstBtn.click();
      }
    });

    // ── Active-note readiness ──────────────────────────────────────────────
    // The note body is asynchronous. The search field leads; this line sits under it. Keep the list non-interactive until the
    // canonical parser has established plasmid + sequence truth, rather than
    // guessing from metadata-cache code-section hints.
    this.contextBannerEl = contentEl.createDiv({
      cls: "molbio-all-actions-banner",
      text: "Checking the active note…",
      attr: { role: "status", "aria-live": "polite" },
    });

    this.resultsEl = contentEl.createDiv({
      cls: "molbio-all-actions-results",
      attr: { "aria-busy": "true" },
    });
    contentEl.addEventListener("focusin", () => this.syncEnterTarget());
    this.resultsEl.addEventListener("focusout", () => window.setTimeout(() => this.syncEnterTarget(), 0));
    this.resultsEl.createDiv({
      cls: "molbio-modal-empty-state-desc",
      text: "Loading available actions…",
      attr: { role: "status" },
    });

    void this.loadActionContext(loadRevision);
  }

  private async loadActionContext(loadRevision: number): Promise<void> {
    const plasmid = await readAllActionsPlasmid(
      this.app,
      this.ctx.currentFile ?? null,
    );
    if (!this.isOpen || loadRevision !== this.contextLoadRevision) return;

    this.ctx.currentPlasmid = plasmid;
    if (this.contextBannerEl) {
      if (plasmid) {
        this.contextBannerEl.hide();
        this.contextBannerEl.setAttribute("aria-hidden", "true");
      } else {
        this.contextBannerEl.style.removeProperty("display");
        this.contextBannerEl.removeAttribute("aria-hidden");
        this.contextBannerEl.setAttribute("role", "note");
        this.contextBannerEl.removeAttribute("aria-live");
        this.contextBannerEl.setText(
          "No plasmid open. Import and library actions still work; sequence-level tools are disabled until you open a plasmid.",
        );
      }
    }
    this.searchEl?.removeAttribute("aria-busy");
    if (this.searchEl) this.searchEl.disabled = false;
    this.resultsEl?.removeAttribute("aria-busy");
    this.renderResults();
    // Keep the search field where it opened: as in a command palette, a
    // search shortens the list below it instead of re-centring the dialog.
    // The frame of the dialog's own window: a pop-out draws on its own clock, and the main window (minimized, say) may draw none.
    const frameWindow = this.containerEl?.ownerDocument?.defaultView ?? window;
    frameWindow.requestAnimationFrame(() => {
      if (this.isOpen && loadRevision === this.contextLoadRevision) anchorModalTop(this, { reset: true });
    });
    this.focusInitialControl(this.searchEl);
  }

  /**
   * `renderResults` builds the complete
   * stage-grouped grid exactly once. Every subsequent input change calls
   * `updateVisibility()` to toggle `style.display` on the existing
   * buttons + stage containers — no DOM rebuild, no listener churn, no
   * filter-flash.
   *
   * Empty-state element is pre-built (hidden) and flipped on/off from
   * `updateVisibility()` based on the visible-button count.
   */
  private renderResults(): void {
    const host = this.resultsEl;
    if (!host) return;
    host.empty();
    this.emptyEl = null;
    this.emptyTitleEl = null;
    this.actionRowEntries = [];
    this.enterTargetEl = null;
    this.stageSectionEntries = [];
    this.catalogGroupEntries = [];

    // Reuse the cached stage grouping built once at
    // onOpen(). The action list doesn't mutate during the modal's lifetime,
    // so re-bucketing on every keystroke is pure waste.
    const grouped = this.groupedCache ?? groupActionsByStage();

    // Pre-build a `haystackLower` lookup keyed by action id so each row
    // can find its precomputed haystack in O(1) without re-running the
    // join + toLowerCase per button.
    const haystackById = new Map<string, string>();
    for (const entry of this.indexed) {
      if (entry.action.id) {
        haystackById.set(entry.action.id, entry.haystackLower);
      }
    }

    for (const stage of WORKFLOW_STAGE_ORDER) {
      const all = grouped[stage] ?? [];
      if (all.length === 0) continue;

      const section = host.createEl("section", {
        cls: "molbio-workflow-stage molbio-all-actions-stage",
      });
      // One visible heading tier: the decision groups ("Import", "Edit
      // sequence") name the rows; the lifecycle stage above them is kept for
      // screen readers only. A stage without groups shows its own name.
      const catalogGroups = groupActionsForCatalogStage(stage, all);
      const stageHeadingVisible = catalogGroups.every((group) => !group.label);
      const header = section.createDiv({
        cls: stageHeadingVisible
          ? "molbio-workflow-stage-header"
          : "molbio-workflow-stage-header molbio-sr-only",
      });
      const headingId = `molbio-all-actions-${stage.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
      header.createEl("h3", {
        cls: "molbio-workflow-stage-title",
        text: stage,
        attr: { id: headingId },
      });
      section.setAttribute("aria-labelledby", headingId);

      const rowIndices: number[] = [];
      for (const catalogGroup of catalogGroups) {
        const group = section.createDiv({ cls: "molbio-all-actions-subgroup" });
        if (catalogGroup.label) {
          const subgroupId = `${headingId}-${catalogGroup.label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
          group.createEl("h4", {
            cls: "molbio-all-actions-subgroup-title",
            text: catalogGroup.label,
            attr: { id: subgroupId },
          });
          group.setAttribute("aria-labelledby", subgroupId);
        }
        const grid = group.createDiv({
          cls: "molbio-workflow-stage-grid molbio-all-actions-grid",
        });

        const groupRowIndices: number[] = [];
        for (const action of catalogGroup.actions) {
          const btn = renderWorkbenchActionButton(grid, action, this.ctx, {
            compact: true,
            showDescription: true,
            extraClass: "molbio-workflow-stage-btn",
            allowDisabledClicks: true,
            onExecuted: (succeeded) => {
              closeAllActionsAfterSuccessfulDispatch(succeeded, () => {
                // Defer until the dispatched command has opened its destination
                // surface; synchronous closure can otherwise disturb focus while
                // Obsidian is creating the next modal or leaf.
                window.setTimeout(() => this.closeNow(), 0);
              });
            },
          });
          // The banner already says once that no plasmid is open, so a row
          // that only needs a plasmid keeps describing what it does (muted
          // as unavailable) instead of repeating that reason on every line.
          // Other reasons ("Add a sequence to this plasmid first.") stay.
          if (btn.dataset.disabledReason === "Open a plasmid note first." && action.description) {
            const descEl = btn.querySelector(
              ".molbio-workbench-btn-desc",
            ) as HTMLElement | null;
            if (descEl) {
              descEl.textContent = action.description;
              descEl.classList.remove("molbio-workbench-btn-desc--reason");
            }
          }
          const haystack = (action.id && haystackById.get(action.id)) ?? "";
          const rowIndex = this.actionRowEntries.length;
          this.actionRowEntries.push({
            el: btn,
            haystack,
            intrinsicallyHidden: btn.hidden,
          });
          rowIndices.push(rowIndex);
          groupRowIndices.push(rowIndex);
        }
        this.catalogGroupEntries.push({ el: group, rowIndices: groupRowIndices });
      }

      this.stageSectionEntries.push({
        el: section,
        rowIndices,
      });
    }

    // Pre-build the empty-state container — hidden by default, flipped
    // on by `updateVisibility()` when the visible-button count hits zero.
    this.emptyEl = host.createDiv({
      cls: "molbio-modal-empty-state",
      attr: { role: "status" },
    });
    this.emptyEl.hide();
    this.emptyTitleEl = this.emptyEl.createEl("div", {
      cls: "molbio-modal-empty-state-title",
      text: "No actions available.",
    });
    this.emptyEl.createEl("div", {
      cls: "molbio-modal-empty-state-desc",
      text:
        "Try a different search term, or open the command palette (Cmd/Ctrl + P) for every MolBio command.",
    });

    // First-pass visibility + count sync.
    this.updateVisibility();
  }

  /**
   * Incremental show/hide for the all-actions grid.
   *
   * Walks each tracked action button, decides display via the text-query
   * match against its precomputed haystack, then walks each stage section
   * and toggles its visibility based on whether any of its buttons are
   * visible (also re-texts the stage count to the in-stage tally).
   * Finally toggles the empty-state container.
   *
   * No DOM allocation, no listener churn — just `style.display` writes.
   * Preserves focus because nothing is re-mounted; the search field
   * keeps caret + selection across the call.
   */
  private updateVisibility(): void {
    if (this.actionRowEntries.length === 0) return;

    const q = this.query;
    let visibleTotal = 0;
    const visibleByEntry: boolean[] = new Array(this.actionRowEntries.length);

    for (let i = 0; i < this.actionRowEntries.length; i++) {
      const entry = this.actionRowEntries[i];
      // Empty query matches all rows (mirrors the legacy
      // `action.id ? has(id) : !q` shape: an id-less row matched only
      // when q was empty — equivalent to matching all when q is empty).
      const queryMatches = q ? entry.haystack.includes(q) : true;
      const show = !entry.intrinsicallyHidden && queryMatches;
      entry.el.style.display = show ? "" : "none";
      visibleByEntry[i] = show;
      if (show) visibleTotal++;
    }

    for (const group of this.catalogGroupEntries) {
      const hasVisibleAction = group.rowIndices.some((idx) => visibleByEntry[idx]);
      group.el.style.display = hasVisibleAction ? "" : "none";
    }

    // Stage sections: hide a section when none of its buttons are visible.
    for (const stage of this.stageSectionEntries) {
      const stageHasVisible = stage.rowIndices.some((idx) => visibleByEntry[idx]);
      stage.el.style.display = stageHasVisible ? "" : "none";
    }

    // Empty-state container.
    if (this.emptyEl) {
      if (visibleTotal === 0) {
        if (this.emptyTitleEl) {
          this.emptyTitleEl.setText(
            q ? `No actions match "${q}".` : "No actions available.",
          );
        }
        this.emptyEl.style.removeProperty("display");
      } else {
        this.emptyEl.hide();
      }
    }
    this.syncEnterTarget();
  }

  /**
   * Mark the row that Enter in the search field runs, as a command palette
   * does, so the list reads as actions and the top hit is visible. The mark
   * leaves while focus is on a row (that row's focus ring leads instead) and
   * is not drawn on an unavailable row: Enter on one only shows its reason.
   */
  private syncEnterTarget(): void {
    const doc = this.contentEl.ownerDocument;
    const focusInList = Boolean(this.resultsEl?.contains(doc?.activeElement ?? null));
    const picked = focusInList
      ? null
      : pickAllActionsEnterTarget(this.actionRowEntries.map((entry) => entry.el)) ?? null;
    // A row that is only unavailable still answers Enter with its reason, but it is not a hit Enter would run.
    const next = picked?.getAttribute("aria-disabled") === "true" ? null : picked;
    if (next === this.enterTargetEl) return;
    this.enterTargetEl?.classList.remove("is-enter-target");
    next?.classList.add("is-enter-target");
    this.enterTargetEl = next;
  }

  onClose(): void {
    this.isOpen = false;
    this.contextLoadRevision += 1;
    this.contentEl.empty();
    super.onClose();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Public opener
// ────────────────────────────────────────────────────────────────────────────

/**
 * Convenience opener so main.ts (and any callsite that lazy-imports this
 * module) doesn't have to instantiate the class directly. Wrapped in a
 * try/catch so a constructor failure surfaces as a Notice instead of an
 * unhandled DOM exception — matches the pattern in connections-center-modal
 * and visualize-hub-modal.
 */
export function openAllActionsModal(app: App, preferredFile?: TFile | null): void {
  try {
    new AllActionsModal(app, preferredFile).open();
  } catch (err) {
    console.error("[molbio] failed to open All actions modal:", err);
    notify.openFailed("All actions");
  }
}

// Re-export the action execution helpers so a future consumer (e.g. a
// hotkey-driven "fire action by id" callsite) can stay co-located with the
// modal without re-importing workbench-actions directly.
export { executeWorkbenchCommand, executeWorkbenchAction };
