/**
 * strategy-canvas-modal.ts — Canvas Strategy Generator UI.
 *
 * Two-step flow that backs the `molbio:emit-strategy-canvas` command:
 *   1. FuzzySuggestModal — pick the target plasmid note from the vault.
 *      Filters to markdown files that contain a ```plasmid``` codeblock so
 *      the agent never sees a primer or notebook entry by mistake.
 *   2. StrategyCanvasFormModal — collect the rest of the inputs (insert
 *      name, digest enzymes, assembly method, optional comma/newline
 *      primer paths). Clicking "Generate canvas" calls the registered
 *      `canvas_strategy_emit` operation (NOT the engine directly) so the
 *      single source-of-truth is the operation registry that HTTP and MCP
 *      callers also hit.
 *
 * Modal styling reuses the existing `molbio-cloning-*` CSS classes so the
 * visual language stays consistent without new stylesheet entries.
 */

import { App, FuzzySuggestModal, renderResults, type EventRef, type FuzzyMatch, TFile } from "obsidian";
import { notify } from "../util/notify";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { findOperation } from "../operation-registry";
import type { StrategyCanvasOverwriteReview } from "../operations";
import { computeVaultRevision } from "../vault-revision";
import { setInlineStatus } from "./ui-utils";
import { renderModalFooter } from "./modal-footer-actions";
import { MolBioModal } from "./molbio-modal";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import {
  buildStrategyCanvas,
  cleanPrimerLink,
  isOperationReportFrontmatter,
  resolvePrimerInputs,
  type AssemblyMethod,
  type CanvasData,
  type CanvasNode,
  type PrimerSpec,
  type ReportSpec,
} from "../notebook-canvas-strategy";
import { parsePlasmidBlock } from "../plasmid/parse";
import { parsePrimerLibrary } from "../plasmid/primer-library";
import { resolveEnzymeSelectionDetailed } from "../plasmid/restrict";
import { findPrimerLibraryFile, isBundledSamplePrimerPath } from "../primer-library-file";
import { extractPlasmidBlockBody, hasPlasmidBlock } from "../plasmid/feature-yaml";
import { findUnusedVaultPath } from "../vault-names";
import { shouldReadFileForPlasmid } from "../vault-utils";
import { logActivity } from "./activity-log";
import {
  clearStrategyFormState,
  computeStrategyPreview,
  computeThumbnailGeometry,
  createPreviewScheduler,
  loadStrategyFormState,
  peekRestorablePersistedState,
  saveStrategyFormState,
  splitListInput,
  type StorageHandle,
  type StrategyFormState,
  type StrategyPreview,
} from "./strategy-canvas-preview";

// Form labels carry no trailing colon.

// localStorage key for the "never show restore prompt" preference. The
// restore-prompt banner offers a "Never show again" CTA that flips this flag;
// subsequent modal opens honor the flag and skip the banner even when
// persisted state exists for the picked plasmid.
//
// The flag is **per-vault**, not per-device. The bare key declared here is
// wrapped by `getLocalStorageHandle(app)` via `vaultLocalStorageKey`, so each
// vault's preference is independent.
const STRATEGY_CANVAS_NO_RESTORE_KEY = "molbio-strategy-canvas-no-restore";
/** The stored attempt is replaced by the next Generate (a failed one stores its own, a good one clears it). */
const ATTEMPT_REPLACED_NOTE = "Generating again replaces this attempt.";
/** Quick-pick digest enzymes; names are checked against the enzyme library (ALL_ENZYMES) as the field changes. */
const QUICK_ENZYMES = ["EcoRI", "BamHI", "HindIII", "XhoI", "NdeI", "NcoI", "NotI", "XbaI", "KpnI", "SacI", "BsaI", "BsmBI"] as const;
let strategyCanvasIdSeq = 0;

function nextStrategyCanvasId(prefix: string): string {
  strategyCanvasIdSeq += 1;
  return `molbio-strategy-canvas-${prefix}-${strategyCanvasIdSeq}`;
}

/**
 * Bind the modal's persistence layer to the real `localStorage`
 * with defensive fallbacks. The lazy getter means we don't crash on
 * environments where `window.localStorage` throws on access (e.g. some
 * iframe sandboxes); in that case the modal's retry feature gracefully
 * degrades to a no-op rather than dying mid-render.
 *
 * Every key passed through this handle is
 * suffixed with the active vault's appId so two vaults open at once
 * never read or stomp each other's persisted form state.
 */
function getLocalStorageHandle(app: App): StorageHandle | null {
  try {
    const ls = window.localStorage;
    if (!ls) return null;
    return {
      getItem: (k) => ls.getItem(vaultLocalStorageKey(app, k)),
      setItem: (k, v) => ls.setItem(vaultLocalStorageKey(app, k), v),
      removeItem: (k) => ls.removeItem(vaultLocalStorageKey(app, k)),
    };
  } catch {
    return null;
  }
}

interface PlasmidPickerItem {
  file: TFile;
  basename: string;
  path: string;
}

/**
 * Step 1 — fuzzy picker over vault plasmid notes. The matched item is
 * piped into a callback so the caller decides what comes next (we use it
 * to open the form modal below).
 */
// Synthetic sentinel rendered while the async scan resolves. Without it the
// picker would show an empty suggestion list, which screen readers announce
// as "no results" the moment the modal opens. The sentinel keeps the SR
// announcement informative + hints visibly that the index is still loading.
const LOADING_SENTINEL_PATH = "__molbio_loading_sentinel__";
const LOADING_SENTINEL: PlasmidPickerItem = {
  // `file` is intentionally null-shaped — the `loading` sentinel never
  // reaches onChooseItem because we early-return there. Cast-around the
  // strict TFile typing on the interface; the value is only used for the
  // visible row text below.
  file: null as unknown as TFile,
  basename: "Loading plasmid index…",
  path: LOADING_SENTINEL_PATH,
};

/**
 * Options for opening the plasmid picker. The picker supports two modes:
 *   - Single-select (`onPick`): the picker calls `onPick(item)` after the
 *     user selects one plasmid, then closes.
 *   - Multi-select (`onDone`): the picker accumulates 1..N plasmids and
 *     calls `onDone(items)` when the user presses the "Done" footer
 *     button or Esc with a non-empty selection. Selecting an item adds
 *     it to the list and re-opens the picker so the user can keep adding.
 * Exactly one of the two callbacks must be provided.
 */
export interface StrategyCanvasPickerOptions {
  onPick?: (item: PlasmidPickerItem) => void;
  onDone?: (items: PlasmidPickerItem[]) => void;
  initialSelected?: PlasmidPickerItem[];
}

function isGeneratedTestPlasmidName(basename: string): boolean {
  return basename.startsWith("__test_") || basename.startsWith("__fixture_") || basename.startsWith("__write_check");
}

export class StrategyCanvasPlasmidPickerModal extends FuzzySuggestModal<PlasmidPickerItem> {
  private items: PlasmidPickerItem[] = [];
  private loading = true;
  private readonly onPickSingle?: (item: PlasmidPickerItem) => void;
  private readonly onDoneMulti?: (items: PlasmidPickerItem[]) => void;
  private readonly selected: PlasmidPickerItem[];
  private didFinalize = false;
  // Inline status region for warmup state, instead of a per-click Notice toast
  // that would stack when users repeatedly hit ENTER on the loading sentinel.
  // The element is created in `onOpen` and updated in-place; no stacking, no
  // transient noise.
  private inlineStatusEl: HTMLDivElement | null = null;

  /**
   * Two construction shapes:
   *   - Legacy:  `new StrategyCanvasPlasmidPickerModal(app, onPick)` for
   *              single-select callers. Preserves the original two-arg
   *              signature so existing tests and call sites compile
   *              without change.
   *   - Options: `new StrategyCanvasPlasmidPickerModal(app, { onDone, ... })`
   *              for multi-select callers.
   */
  constructor(
    app: App,
    optsOrPick:
      | StrategyCanvasPickerOptions
      | ((item: PlasmidPickerItem) => void),
  ) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    if (typeof optsOrPick === "function") {
      this.onPickSingle = optsOrPick;
      this.selected = [];
    } else {
      this.onPickSingle = optsOrPick.onPick;
      this.onDoneMulti = optsOrPick.onDone;
      this.selected = Array.isArray(optsOrPick.initialSelected)
        ? [...optsOrPick.initialSelected]
        : [];
    }
    this.setPlaceholder("Type to search plasmid notes…");
    this.applyInstructions();
  }

  /**
   * Re-render the picker's instruction bar. In multi-select mode the bar
   * shows the running selection so the user always knows what will be
   * emitted when they press Done.
   */
  private applyInstructions(): void {
    if (this.onDoneMulti) {
      const summary = this.selected.length > 0
        ? `selected: ${this.selected.map((s) => s.basename).join(", ")}`
        : "no constructs selected yet";
      this.setInstructions([
        { command: "↑↓", purpose: "navigate" },
        { command: "↵", purpose: "add construct" },
        { command: "esc", purpose: this.selected.length > 0 ? `done (${this.selected.length})` : "cancel" },
        { command: "", purpose: summary },
      ]);
    } else {
      this.setInstructions([
        { command: "↑↓", purpose: "navigate" },
        { command: "↵", purpose: "select plasmid" },
        { command: "esc", purpose: "cancel" },
      ]);
    }
  }

  onOpen(): void {
    super.onOpen();
    // Inline status band — mounted above the input so the warmup state
    // is visible without firing a transient toast on every ENTER hit.
    // Uses the existing `molbio-inline-status` convention (see
    // gibson-assembly-modal, alignment-modal).
    const modalEl = (this as unknown as { modalEl: HTMLElement }).modalEl;
    const inputEl = (this as unknown as { inputEl: HTMLInputElement }).inputEl;
    if (modalEl && inputEl?.parentElement) {
      this.inlineStatusEl = document.createElement("div");
      this.inlineStatusEl.addClass("molbio-inline-status");
      this.inlineStatusEl.setAttribute("role", "status");
      this.inlineStatusEl.setAttribute("aria-live", "polite");
      this.inlineStatusEl.setText("Loading plasmid index…");
      inputEl.parentElement.insertBefore(this.inlineStatusEl, inputEl);
    }
    // Gather plasmid files asynchronously so the modal stays responsive
    // on large vaults. The picker shows a "Loading plasmid index…"
    // sentinel row until the scan resolves, then re-renders the list.
    void this.collectItems();
  }

  /**
   * In multi-select mode, Esc finalizes the selection
   * (calls onDone with the running list) instead of being a pure cancel.
   * If no constructs have been selected, Esc still cancels as today.
   */
  onClose(): void {
    super.onClose();
    if (
      this.onDoneMulti
      && !this.didFinalize
      && this.selected.length > 0
    ) {
      this.didFinalize = true;
      this.onDoneMulti([...this.selected]);
    }
  }

  private async collectItems(): Promise<void> {
    // Prefer metadataCache.frontmatter (synchronous, kept hot by Obsidian for
    // graph/backlinks); a body-regex scan would read every md file (slow on
    // 2000-note vaults). Fall back to the body scan only for files that don't
    // have a frontmatter `molbio-kind` (older notes written before the kind
    // convention).
    //
    // Publish the frontmatter-indexed set immediately, then continue the legacy
    // body scan incrementally: waiting for every old note's body read would make
    // the picker look frozen in vaults with hundreds of legacy notes.
    const out: PlasmidPickerItem[] = [];
    const fallback: TFile[] = [];
    const seen = new Set<string>();
    const publish = (clearStatus: boolean) => {
      out.sort((a, b) => a.basename.localeCompare(b.basename));
      this.items = [...out];
      this.loading = false;
      const inputEl = (this as unknown as { inputEl?: HTMLInputElement }).inputEl;
      if (clearStatus && this.inlineStatusEl) {
        this.inlineStatusEl.remove();
        this.inlineStatusEl = null;
      } else if (!clearStatus && this.inlineStatusEl) {
        this.inlineStatusEl.setText("Scanning plasmid notes…");
      }
      inputEl?.dispatchEvent(new Event("input"));
    };
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (isGeneratedTestPlasmidName(file.basename)) continue;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const kind = fm?.["molbio-kind"];
      if (typeof kind === "string" && kind.trim().toLowerCase() === "plasmid") {
        out.push({ file, basename: file.basename, path: file.path });
        seen.add(file.path);
        continue;
      }
      // No molbio-kind at all → candidate for the legacy body scan. Files
      // with a `molbio-kind` that isn't "plasmid" are skipped — they were
      // explicitly tagged as something else (primer, inventory, …).
      if (typeof kind !== "string" || kind.trim().length === 0) {
        // Perf pre-filter: the legacy body
        // scan only tests `hasPlasmidBlock`, which requires a fenced code
        // section. When the converged metadata cache shows the note has no
        // code section — and the note is neither cache-missing nor within
        // the 2-minute recent-modification window — the read cannot
        // surface a plasmid, so it is skipped without changing the result
        // set. Reuses vault-utils' pre-filter (same contract the plasmid
        // index scan applies).
        if (shouldReadFileForPlasmid(this.app, file)) fallback.push(file);
      }
    }
    publish(out.length > 0);
    let changedSincePublish = false;
    for (let index = 0; index < fallback.length; index++) {
      const file = fallback[index];
      if (seen.has(file.path)) continue;
      try {
        const content = await this.app.vault.cachedRead(file);
        if (hasPlasmidBlock(content)) {
          out.push({ file, basename: file.basename, path: file.path });
          seen.add(file.path);
          changedSincePublish = true;
        }
      } catch {
        // Skip unreadable files silently.
      }
      if (index % 25 === 24) {
        if (changedSincePublish) {
          publish(out.length > 0);
          changedSincePublish = false;
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
    }
    publish(true);
  }

  getItems(): PlasmidPickerItem[] {
    // While the async scan is in flight, surface a single sentinel row
    // so the picker reads "Loading plasmid index…" to screen readers
    // instead of the silent empty-results state.
    if (this.loading) return [LOADING_SENTINEL];
    return this.items;
  }

  getItemText(item: PlasmidPickerItem): string {
    if (item.path === LOADING_SENTINEL_PATH) return item.basename;
    return `${item.basename} — ${item.path}`;
  }

  renderSuggestion(match: FuzzyMatch<PlasmidPickerItem>, el: HTMLElement): void {
    el.addClass("mod-complex");
    const content = el.createDiv({ cls: "suggestion-content" });
    renderResults(content.createDiv({ cls: "suggestion-title" }), match.item.basename, match.match);
    if (match.item.path !== LOADING_SENTINEL_PATH) {
      renderResults(content.createDiv({ cls: "suggestion-note" }), match.item.path, match.match,
        -(match.item.basename.length + 3));
    }
  }

  onChooseItem(item: PlasmidPickerItem): void {
    // ENTER on the loading sentinel is a no-op — the picker stays open
    // until the scan resolves and a real item is selected. Kept as
    // defense-in-depth alongside the `selectSuggestion` override below
    // (which is what actually prevents the modal from closing).
    if (item.path === LOADING_SENTINEL_PATH) return;
    // Multi-select path: append the picked item to the
    // running list and reopen the picker with the updated selection
    // visible in the instructions bar. The user finalizes via Esc, which
    // delivers the full list through `onDone` in `onClose` above.
    if (this.onDoneMulti) {
      const alreadyPicked = this.selected.some((s) => s.path === item.path);
      if (!alreadyPicked) {
        this.selected.push(item);
      }
      const captured = [...this.selected];
      const onDone = this.onDoneMulti;
      const onPick = this.onPickSingle;
      // Suppress the onClose finalize path for this picker — the
      // successor picker carries the list and is responsible for
      // finalizing when the user presses Esc on it (or selects more).
      this.didFinalize = true;
      // Defer the reopen so Obsidian's close path completes cleanly
      // before the new modal mounts. We do NOT pre-fire onDone here so
      // the user only finalizes once they have added every construct
      // they want and presses Esc on the final picker.
      window.setTimeout(() => {
        const next = new StrategyCanvasPlasmidPickerModal(this.app, {
          onDone,
          onPick,
          initialSelected: captured,
        });
        next.open();
      }, 0);
      return;
    }
    if (this.onPickSingle) {
      this.onPickSingle(item);
    }
  }

  /**
   * Override `selectSuggestion` so ENTER on the loading sentinel doesn't
   * dismiss the picker. Obsidian's `FuzzySuggestModal.selectSuggestion` calls
   * `onChooseItem(value, evt)` AND `this.close()` regardless of
   * `onChooseItem`'s return value, so an early return in `onChooseItem` cannot
   * stop the modal from closing. We intercept at the upstream layer, update the
   * inline status region (no toast, which would stack Notices on every
   * keystroke), and skip the `super.selectSuggestion(...)` call entirely.
   */
  selectSuggestion(
    value: FuzzyMatch<PlasmidPickerItem>,
    evt: MouseEvent | KeyboardEvent,
  ): void {
    if (value.item.path === LOADING_SENTINEL_PATH) {
      // `preventDefault` exists on KeyboardEvent and MouseEvent; guard
      // for the rare case Obsidian dispatches a synthetic without it.
      (evt as { preventDefault?: () => void }).preventDefault?.();
      // Reflect the still-loading state in the inline status band rather
      // than stacking transient toasts. The text is identical across
      // repeated activations so aria-live polite announces once.
      if (this.inlineStatusEl) {
        this.inlineStatusEl.setText("Loading plasmid index — try again in a moment.");
      }
      return;
    }
    super.selectSuggestion(value, evt);
  }
}

/**
 * Step 2 — form modal for everything that isn't the target plasmid.
 * Renders a small set of fields then dispatches to the
 * `canvas_strategy_emit` operation. On success, opens the new
 * `.canvas` file in the active leaf.
 */
export class StrategyCanvasFormModal extends MolBioModal {
  private insertInput!: HTMLInputElement;
  private primerInput!: HTMLTextAreaElement;
  private enzymeInput!: HTMLInputElement;
  private methodSelect!: HTMLSelectElement;
  private outputInput!: HTMLInputElement;
  // Inline error/status region so engine failures and validation messages
  // don't only live in transient Notice toasts. Uses setInlineStatus from
  // ui-utils which sets role + aria-live automatically.
  // `inlineStatusEl` is the outer visual band; the inner
  // `inlineStatusMessageEl` is the actual role="alert" text span, and
  // `inlineStatusActionsEl` carries the Retry button OUTSIDE the alert region
  // (wrapped in role="group" aria-label="Recovery actions"). SR users hear the
  // error text and the recovery cluster as separate landmarks instead of
  // having the button label absorbed into the alert.
  private inlineStatusEl: HTMLDivElement | null = null;
  private inlineStatusMessageEl: HTMLSpanElement | null = null;
  private inlineStatusActionsEl: HTMLDivElement | null = null;
  // Inline preview region: shows node count, warnings, and a
  // tiny SVG sketch of the canvas layout. Updates on every form change
  // (debounced through createPreviewScheduler) so the user knows what
  // they'll get before they hit Generate.
  private previewEl: HTMLDivElement | null = null;
  private previewCountEl: HTMLSpanElement | null = null;
  private previewThumbEl: HTMLDivElement | null = null;
  private previewWarningsEl: HTMLOListElement | null = null;
  private previewScheduler: ReturnType<typeof createPreviewScheduler> | null = null;
  // Retry button rendered on the inline error region. Saved as
  // a field so we can clear it on the next Generate attempt without
  // re-querying the DOM.
  private retryBtn: HTMLButtonElement | null = null;
  // Persisted form state (if the user is retrying after a
  // previous Generate failed). Held as a constructor argument so the
  // factory function can decide whether to restore.
  private restoreState: StrategyFormState | null;
  // Optional restore-suggestion state. When set, the
  // modal renders an in-modal banner ABOVE the form offering to restore
  // the persisted attempt. Distinct from `restoreState` (which pre-fills
  // the form on open) — `restoreSuggestion` is what the banner OFFERS
  // to put into the form. Declining is non-destructive: state survives
  // until the user explicitly clicks "Discard" or "Never show again".
  private restoreSuggestion: StrategyFormState | null;
  // DOM handle for the restore banner so the action
  // callbacks can remove it from the layout without touching siblings.
  private restoreBannerEl: HTMLDivElement | null = null;
  // DOM handle for the output-collision actions group
  // so the modal can render an "Overwrite" / "Cancel" choice inline
  // instead of leaving the user with a transient Notice toast. Stored
  // as a field because setInlineMessage may need to clear it between
  // calls (a new failure should drop the stale collision actions).
  private collisionActionsEl: HTMLDivElement | null = null;
  /** One Generate at a time, whether it started at the footer, a shortcut or an Overwrite/Rename button. */
  private emitting = false;
  private destinationGeneration = 0;
  private reviewedDestination: { file: TFile; path: string } | null = null;
  private destinationEvents: EventRef[] = [];
  /** Quick-pick enzyme chips and the hint under the enzyme field. */
  private enzymeChips: HTMLButtonElement[] = [];
  private enzymeHintEl: HTMLElement | null = null;
  /** Primers picked from the Primers library: they are names, not notes, so a missing note is not a warning. */
  private libraryPrimerNames = new Set<string>();

  // Additional constructs picked alongside the primary
  // plasmid. Each entry adds a vertical "stripe" of cards on the emitted
  // canvas. Empty array (the default) means single-plasmid mode.
  // The list is mutated by the in-modal "Add construct" button and its
  // chip-remove affordances. Held as a field so runEmit can read it.
  private additionalConstructs: { path: string; basename: string }[];
  // DOM container for the additional-construct chip row,
  // re-rendered when the list changes (add / remove).
  private additionalConstructsRowEl: HTMLDivElement | null = null;

  constructor(
    app: App,
    private targetPath: string,
    private targetBasename: string,
    restoreState: StrategyFormState | null = null,
    restoreSuggestion: StrategyFormState | null = null,
    additionalConstructs: { path: string; basename: string }[] = [],
  ) {
    super(app, { title: `Generate strategy canvas — ${targetBasename}` });
    this.restoreState = restoreState;
    this.restoreSuggestion = restoreSuggestion;
    this.additionalConstructs = additionalConstructs.filter(
      (c) => c && typeof c.path === "string" && c.path !== this.targetPath,
    );
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-cloning-modal");

    // Restore-suggestion banner. When the entry point detected a stranded
    // persisted state for THIS plasmid, it threads it in via `restoreSuggestion`
    // and we render an in-modal banner ABOVE the form offering [Restore]
    // [Discard] [Never show again]. Closing the modal without clicking any action
    // is non-destructive (state survives for the next open).
    if (this.restoreSuggestion) {
      this.renderRestoreBanner(contentEl, this.restoreSuggestion);
    }

    // Wrap form + preview in a grid container so the
    // preview lives in a right-side column at width >= 640px and is
    // ALWAYS in viewport on common laptop screen sizes. The grid CSS
    // collapses to a single column below 640px so the preview stacks
    // below the form on narrow modals without breaking the workflow.
    // Class is `.molbio-strategy-modal-content` so styles.css can
    // target it without affecting any other cloning modal.
    const layout = contentEl.createDiv({ cls: "molbio-strategy-modal-content" });
    const form = layout.createDiv({ cls: "molbio-cloning-form" });

    // Section headers use Title Case source text
    // ("Insert", "Primers", …), not all-caps strings,
    // so the CSS class molbio-cloning-section-header
    // controls visual emphasis (weight/size/letter-spacing) without semantic
    // shouting on screen readers.
    // ── Insert name ───────────────────────────────────────────────────
    form.createEl("h3", { text: "Insert", cls: "molbio-cloning-section-header" });
    const insertRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    insertRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Insert name",
      attr: { for: "molbio-strategy-insert" },
    });
    this.insertInput = insertRow.createEl("input", {
      cls: "molbio-cloning-name-input",
      attr: {
        type: "text",
        id: "molbio-strategy-insert",
        placeholder: "e.g. GFP, mCherry-PEST",
      },
    }) as HTMLInputElement;
    this.insertInput.value = "Insert";

    // ── Primers ───────────────────────────────────────────────────────
    form.createEl("h3", { text: "Primers", cls: "molbio-cloning-section-header" });
    const primerRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    primerRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Primers (names or note paths, comma or newline-separated, optional)",
      attr: { for: "molbio-strategy-primers" },
    });
    this.primerInput = primerRow.createEl("textarea", {
      cls: "molbio-cloning-enzyme-input",
      attr: {
        id: "molbio-strategy-primers",
        rows: "3",
        placeholder: "Choose primers or paste names",
      },
    }) as HTMLTextAreaElement;
    const addPrimerBtn = primerRow.createEl("button", {
      text: "Choose primer",
      cls: "molbio-strategy-add-construct-btn",
      attr: { type: "button" },
    });
    addPrimerBtn.addEventListener("click", () => {
      new StrategyPrimerPickerModal(this.app, (entry) => {
        const existing = splitListInput(this.primerInput.value);
        if (entry.library) this.libraryPrimerNames.add(entry.text);
        if (!existing.includes(entry.text)) {
          this.primerInput.value = [...existing, entry.text].join("\n");
          this.primerInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }).open();
    });

    // ── Digest enzymes ────────────────────────────────────────────────
    form.createEl("h3", { text: "Digest enzymes", cls: "molbio-cloning-section-header" });
    const enzymeRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    enzymeRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Enzymes (comma or newline-separated)",
      attr: { for: "molbio-strategy-enzymes" },
    });
    this.enzymeInput = enzymeRow.createEl("input", {
      cls: "molbio-cloning-enzyme-input",
      attr: {
        type: "text",
        id: "molbio-strategy-enzymes",
        placeholder: "e.g. EcoRI, BamHI",
      },
    }) as HTMLInputElement;
    // Quick picks toggle a name in the field; the field stays the source of truth.
    const chipRow = enzymeRow.createDiv({ cls: "molbio-cloning-enzyme-chips" });
    for (const name of QUICK_ENZYMES) {
      const chip = chipRow.createEl("button", {
        text: name,
        cls: "molbio-cloning-enzyme-chip",
        attr: { type: "button", "aria-pressed": "false" },
      }) as HTMLButtonElement;
      chip.addEventListener("click", () => {
        const names = splitListInput(this.enzymeInput.value);
        const at = names.findIndex((n) => n.toLowerCase() === name.toLowerCase());
        if (at >= 0) names.splice(at, 1);
        else names.push(name);
        this.enzymeInput.value = names.join(", ");
        this.enzymeInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      this.enzymeChips.push(chip);
    }
    this.enzymeHintEl = enzymeRow.createDiv({
      cls: "molbio-modal-hint",
      attr: { "aria-live": "polite" },
    });
    this.enzymeInput.addEventListener("input", () => this.syncEnzymeChips());

    // ── Assembly method ───────────────────────────────────────────────
    form.createEl("h3", { text: "Assembly method", cls: "molbio-cloning-section-header" });
    const methodRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    methodRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Method",
      attr: { for: "molbio-strategy-method" },
    });
    this.methodSelect = methodRow.createEl("select", {
      cls: "molbio-cloning-select",
      attr: { id: "molbio-strategy-method" },
    }) as HTMLSelectElement;
    // "Golden Gate" is offered so Strategy Canvas covers the dedicated Golden Gate
    // modal's assembly method.
    for (const opt of ["Gibson", "Ligation", "PCR", "Golden Gate"] as const) {
      this.methodSelect.createEl("option", { text: opt, value: opt });
    }
    this.methodSelect.value = "Gibson";

    // ── Output path override ──────────────────────────────────────────
    form.createEl("h3", { text: "Output path (optional)", cls: "molbio-cloning-section-header" });
    const outputRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    outputRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Canvas file path",
      attr: { for: "molbio-strategy-output" },
    });
    this.outputInput = outputRow.createEl("input", {
      cls: "molbio-cloning-name-input",
      attr: {
        type: "text",
        id: "molbio-strategy-output",
        placeholder: "Defaults to <folder>/<name>-strategy.canvas",
      },
    }) as HTMLInputElement;

    // ── Additional constructs ────────────────────────────────────────
    // Optional list of additional plasmids to lay out on
    // the same canvas. Each added construct emits its own vertical
    // stripe of strategy cards. Single-plasmid mode (the default) keeps
    // the canvas unchanged; only when at least
    // one extra construct is added does the modal switch to the
    // in-modal merge path.
    form.createEl("h3", {
      text: "Additional constructs (optional)",
      cls: "molbio-cloning-section-header",
    });
    const constructsRow = form.createDiv({ cls: "molbio-cloning-field-row" });
    constructsRow.createEl("label", {
      cls: "molbio-cloning-label",
      text: "Each construct gets its own row.",
    });
    this.additionalConstructsRowEl = constructsRow.createDiv({
      cls: "molbio-strategy-additional-constructs",
    });
    this.renderAdditionalConstructs();
    const addConstructBtn = constructsRow.createEl("button", {
      text: "+ Add construct",
      cls: "molbio-strategy-add-construct-btn",
      attr: { type: "button" },
    });
    addConstructBtn.addEventListener("click", () => {
      // Open the single-select picker. When a plasmid is chosen, add it
      // to the list (skipping duplicates) and re-render the chip row.
      // The picker is single-select to keep the affordance click-light:
      // each click adds one. If the user wants more, they hit + again.
      const picker = new StrategyCanvasPlasmidPickerModal(this.app, (item) => {
        if (item.path === this.targetPath) {
          notify.warn(`"${item.basename}" is already the target plasmid.`);
          return;
        }
        if (this.additionalConstructs.some((c) => c.path === item.path)) {
          notify.warn(`"${item.basename}" already added.`);
          return;
        }
        this.additionalConstructs.push({ path: item.path, basename: item.basename });
        this.renderAdditionalConstructs();
        this.schedulePreview();
      });
      picker.open();
    });

    // ── Inline preview region ─────────────────────────────────────────
    // Live preview of the canvas the user is about to emit.
    // Shows node count + warnings + a 200×120 SVG sketch of the column
    // layout. Updates on every form change via the debounced scheduler.
    // The whole region is wrapped in role="region" + aria-live="polite"
    // so screen-reader users hear the live updates without the focus
    // jumping (assertive would be too disruptive on every keystroke).
    // Preview mounts into the grid layout (sibling of
    // the form) so it sits in the right column at width >= 640px and
    // stacks below the form on narrow viewports. The extra
    // `molbio-strategy-preview-side` class is the layout hook for the
    // grid column placement and short-viewport max-height.
    const previewTitleId = nextStrategyCanvasId("preview-title");
    this.previewEl = layout.createDiv({
      cls: "molbio-strategy-preview molbio-strategy-preview-side",
      attr: {
        role: "region",
        "aria-labelledby": previewTitleId,
        "aria-live": "polite",
      },
    });
    const previewHeader = this.previewEl.createDiv({
      cls: "molbio-strategy-preview-header",
    });
    previewHeader.createSpan({
      cls: "molbio-strategy-preview-title",
      attr: { id: previewTitleId },
      text: "Preview:",
    });
    this.previewCountEl = previewHeader.createSpan({
      cls: "molbio-strategy-preview-count",
      // Initial label is filled in by renderPreview() below; we set a
      // placeholder so the SR sees something semantic if the first
      // render is slow.
      text: "computing…",
    });
    this.previewThumbEl = this.previewEl.createDiv({
      cls: "molbio-strategy-preview-thumb",
    });
    this.previewWarningsEl = this.previewEl.createEl("ol", {
      cls: "molbio-strategy-preview-warnings",
    }) as HTMLOListElement;
    this.previewWarningsEl.hide();

    // ── Inline status / error region ──────────────────────────────────
    // A persistent inline region above the footer keeps engine errors (primer
    // typos, output-path collisions) visible until the user reacts.
    // setInlineStatus from ui-utils handles role + aria-live. The region is split
    // into an inner message span (carries the alert role + aria-live via
    // setInlineStatus) and a sibling actions group (role="group"
    // aria-label="Recovery actions") so the Retry button is NOT a child of the
    // live region. SR users hear the error text and the recovery cluster as
    // separate landmarks instead of having the button label absorbed into the
    // alert.
    this.inlineStatusEl = contentEl.createDiv({
      cls: "molbio-cloning-inline-status",
    });
    this.inlineStatusEl.hide();
    this.inlineStatusMessageEl = this.inlineStatusEl.createSpan({
      cls: "molbio-cloning-inline-status-message",
    });
    this.inlineStatusActionsEl = this.inlineStatusEl.createDiv({
      cls: "molbio-cloning-inline-status-actions",
      attr: {
        role: "group",
        "aria-label": "Recovery actions",
      },
    });
    this.inlineStatusActionsEl.hide();

    // ── Footer ────────────────────────────────────────────────────────
    // The shared footer docks Cancel and Generate and wires Mod+Enter and
    // the busy state for the primary action.
    const { closeBtn } = renderModalFooter(contentEl, this, {
      closeLabel: "Cancel",
      actions: [{
        label: "Generate canvas",
        primary: true,
        description: "Generate a JSON Canvas file showing the cloning strategy at the selected output path.",
        busyLabel: "Generating…",
        onClick: () => this.runEmit(),
      }],
    });
    // The visible word stays "Cancel"; the accessible name adds the key that does the same.
    for (const [name, value] of Object.entries({ "aria-label": "Cancel (Esc)" })) closeBtn.setAttribute(name, value);

    // ── Restore persisted state (Retry flow) ──────────────────────────
    // When the user clicks Retry from a previously-failed
    // Generate, we re-open this modal pre-populated with the form state
    // that was in flight at the time of the failure. The state is read
    // from localStorage by the entry point and threaded in via the
    // constructor.
    if (this.restoreState) {
      this.insertInput.value = this.restoreState.insertName;
      this.primerInput.value = this.restoreState.primersRaw;
      this.enzymeInput.value = this.restoreState.enzymesRaw;
      this.methodSelect.value = this.restoreState.assemblyMethod;
      this.outputInput.value = this.restoreState.outputPath;
    }
    this.syncEnzymeChips();

    // ── Wire preview scheduler + change listeners ─────────────────────
    // Every input change triggers a debounced preview compute.
    // The scheduler cancels any in-flight run so rapid form fills only
    // compute once. We bind window timers; tests rebuild the scheduler
    // with a fake clock.
    //
    // ─────────── 200ms DEBOUNCE RATIONALE ───────────
    //
    // The debounce window is NOT chosen for CPU cost: a perf measurement
    // shows `computeStrategyPreview` at 0.025-0.038ms per call (typical
    // 5-primer + 3-enzyme + Gibson input). That's ~8,000× smaller than the
    // 200ms window — even a 60fps keystroke storm (one preview per 16ms)
    // would consume <1% of the frame budget.
    //
    // Instead, 200ms targets two non-CPU costs:
    //
    //   1. SR aria-live politeness. The preview region is wrapped in
    //      `role="region"` + `aria-live="polite"`. Without debounce, every
    //      keystroke queues another announcement on the SR's polite queue;
    //      the queue would grow unbounded during a typing burst and only
    //      drain at the end. 200ms is roughly one "human typing-pause"
    //      window — long enough that announcements settle in real time as
    //      the user pauses, short enough that intentional field edits
    //      still feel responsive.
    //
    //   2. DOM-thrash avoidance. `renderPreview` runs `empty()` + a
    //      `createElementNS` SVG rebuild (~5-25 nodes) + warnings list
    //      DOM writes. At 60fps keystroke cadence this would do real
    //      layout work on every intermediate state. 200ms collapses a
    //      typing burst into a single layout pass.
    //
    // Don't tighten to 150ms (risks SR announcement collisions). Don't
    // relax to 300ms (would feel laggy on intentional field edits — the
    // visible preview update should track user pauses, not bake them
    // into the cadence).
    this.previewScheduler = createPreviewScheduler({
      env: {
        setTimer: (fn, delay) => window.setTimeout(fn, delay),
        clearTimer: (h) => window.clearTimeout(h),
      },
      delayMs: 200,
      onFire: (preview) => this.renderPreview(preview),
    });
    const triggerPreview = () => this.schedulePreview();
    this.insertInput.addEventListener("input", triggerPreview);
    this.primerInput.addEventListener("input", triggerPreview);
    this.enzymeInput.addEventListener("input", triggerPreview);
    this.methodSelect.addEventListener("change", triggerPreview);
    this.outputInput.addEventListener("input", () => {
      this.invalidateDestinationReview();
      triggerPreview();
    });
    const vault = this.app.vault;
    const destinationChanged = (file: { path: string }, oldPath?: string) => {
      const reviewed = this.reviewedDestination;
      const affects = (path: string, destination: string) => destination === path || destination.startsWith(`${path}/`);
      if (reviewed && (file === reviewed.file || affects(file.path, reviewed.path)
        || (oldPath && affects(oldPath, reviewed.path)))) {
        this.invalidateDestinationReview("The canvas destination changed. Generate again to review it.");
      }
    };
    const events = [
      vault.on?.("modify", destinationChanged),
      vault.on?.("delete", destinationChanged),
      vault.on?.("rename", destinationChanged),
    ];
    this.destinationEvents = events.filter((event): event is EventRef => !!event);

    // Render the initial preview synchronously so the user sees the
    // shape of the canvas before they type anything. We bypass the
    // scheduler here because there's no debounce window to honor on
    // first paint.
    this.renderPreview(computeStrategyPreview(this.getCurrentFormState()));
  }

  private schedulePreview(): void {
    this.previewScheduler?.schedule(this.getCurrentFormState());
  }

  /** Mark the quick-pick chips that are in the field and name any enzyme the library lacks. */
  private syncEnzymeChips(): void {
    const names = splitListInput(this.enzymeInput.value);
    const present = new Set(names.map((n) => n.toLowerCase()));
    for (const chip of this.enzymeChips) {
      const on = present.has((chip.textContent ?? "").toLowerCase());
      chip.toggleClass("is-selected", on);
      chip.setAttribute("aria-pressed", String(on));
    }
    const unknown = resolveEnzymeSelectionDetailed(names, []).unknownNames;
    this.enzymeHintEl?.setText(unknown.length > 0 ? `Not in the enzyme library: ${unknown.join(", ")}` : "");
  }

  /**
   * Snapshot the form's current values as a {@link StrategyFormState}.
   * Centralized so the preview, persist, and runEmit paths all read
   * from the same source.
   */
  private getCurrentFormState(): StrategyFormState {
    const method = this.methodSelect.value;
    return {
      version: 1,
      targetPath: this.targetPath,
      targetBasename: this.targetBasename,
      insertName: this.insertInput.value,
      primersRaw: this.primerInput.value,
      enzymesRaw: this.enzymeInput.value,
      assemblyMethod:
        method === "Gibson" || method === "Ligation" || method === "PCR" || method === "Golden Gate"
          ? method
          : "Gibson",
      outputPath: this.outputInput.value,
      ...(this.additionalConstructs.length > 0
        ? { additionalConstructs: this.additionalConstructs.map((c) => ({ ...c })) }
        : {}),
    };
  }

  /**
   * Paint the preview region with a freshly computed {@link StrategyPreview}.
   * Idempotent — safe to call from both the scheduler (debounced) and
   * the initial-render path.
   *
   * Visual contract: node count label always present; warnings list
   * hidden when empty; SVG thumbnail built via `createElementNS` so
   * none of the markup goes through `innerHTML`. The thumbnail data
   * is engine-derived (no user strings reach the SVG attributes), but
   * the safe DOM API gives us a defense-in-depth guarantee.
   */
  private renderPreview(preview: StrategyPreview): void {
    if (this.previewCountEl) {
      const noun = preview.nodeCount === 1 ? "node" : "nodes";
      this.previewCountEl.setText(`${preview.nodeCount} ${noun}`);
    }
    if (this.previewThumbEl) {
      this.previewThumbEl.empty();
      const geom = computeThumbnailGeometry(preview);
      const svgNs = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNs, "svg");
      svg.setAttribute("viewBox", `0 0 ${geom.width} ${geom.height}`);
      svg.setAttribute("width", String(geom.width));
      svg.setAttribute("height", String(geom.height));
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-hidden", "true");
      const bg = document.createElementNS(svgNs, "rect");
      bg.setAttribute("width", String(geom.width));
      bg.setAttribute("height", String(geom.height));
      bg.setAttribute("rx", "6");
      bg.setAttribute("class", "molbio-strategy-preview-thumb-bg");
      svg.appendChild(bg);
      const colW = preview.columns.length > 0
        ? Math.floor((geom.width - 8 - (preview.columns.length - 1) * 4) / preview.columns.length)
        : 0;
      preview.columns.forEach((col, i) => {
        const label = document.createElementNS(svgNs, "text");
        label.setAttribute("x", String(4 + i * (colW + 4) + colW / 2));
        label.setAttribute("y", "17");
        label.setAttribute("text-anchor", "middle");
        label.setAttribute("class", "molbio-strategy-preview-label");
        label.textContent = col.label;
        svg.appendChild(label);
      });
      for (const rect of geom.rects) {
        const r = document.createElementNS(svgNs, "rect");
        r.setAttribute("x", String(rect.x));
        r.setAttribute("y", String(rect.y));
        r.setAttribute("width", String(rect.width));
        r.setAttribute("height", String(rect.height));
        // The class drives the theme-aware `fill` via CSS tokens. We deliberately do
        // NOT call `setAttribute("fill", hex)` because raw fill attributes ignore CSS
        // variables. The class hooks into per-column rules in styles.css so Mono
        // renders grayscale and Fresh Tech renders saffron.
        r.setAttribute(
          "class",
          `molbio-strategy-preview-card molbio-strategy-preview-card--col${rect.colKind}`,
        );
        r.setAttribute("opacity", String(rect.opacity));
        r.setAttribute("rx", String(rect.rx));
        svg.appendChild(r);
      }
      this.previewThumbEl.appendChild(svg);
    }
    if (this.previewWarningsEl) {
      this.previewWarningsEl.empty();
      if (preview.warnings.length === 0) {
        this.previewWarningsEl.hide();
      } else {
        this.previewWarningsEl.style.removeProperty("display");
        // Cap visible warnings at 10 entries with a trailing "... N more" hint when
        // the engine returns more. Long warning lists (e.g. 30+ unresolved primer
        // paths in a paste-bomb scenario) would otherwise push the preview region
        // into a scrolling tower that obscures the rest of the form. Cap + tail
        // summary keeps the preview compact while leaving the overflow signal
        // visible.
        const WARNING_CAP = 10;
        const total = preview.warnings.length;
        const visible = preview.warnings.slice(0, WARNING_CAP);
        for (const w of visible) {
          this.previewWarningsEl.createEl("li", { text: w });
        }
        if (total > WARNING_CAP) {
          const overflow = total - WARNING_CAP;
          this.previewWarningsEl.createEl("li", {
        text: `… ${overflow} more`,
            cls: "molbio-strategy-preview-warnings-overflow",
          });
        }
      }
    }
  }

  /**
   * Show or clear the inline error/status region above the footer.
   *
   * When `opts.withRetry` is set, the region also shows a Retry
   * button that re-opens the modal with the persisted form state. The
   * retry button stores onto the modal so a follow-up call without the
   * flag wipes it (preventing two retry buttons stacking).
   *
   * The Retry button is mounted into
   * `inlineStatusActionsEl` (a sibling role="group" aria-label="Recovery
   * actions") so it is NOT a child of the role="alert" message span.
   * This prevents NVDA / VoiceOver from absorbing the button label into
   * the alert text.
   */
  private setInlineMessage(
    message: string,
    opts: { error?: boolean; withRetry?: boolean } = {},
  ): void {
    const wrapper = this.inlineStatusEl;
    const messageEl = this.inlineStatusMessageEl;
    const actionsEl = this.inlineStatusActionsEl;
    if (!wrapper || !messageEl || !actionsEl) return;
    // Drop any stale retry button before re-rendering — without this a
    // user who triggers two failures in a row would see two buttons.
    if (this.retryBtn) {
      this.retryBtn.remove();
      this.retryBtn = null;
    }
    // also drop any stale collision-actions cluster so
    // the inline-status pattern works consistently across error and
    // collision states. Without this, an Overwrite prompt followed by
    // a subsequent error would leave the Overwrite/Cancel buttons
    // visible next to the new error text.
    if (this.collisionActionsEl) {
      this.collisionActionsEl.remove();
      this.collisionActionsEl = null;
    }
    if (!message) {
      wrapper.hide();
      // Clear inner children but preserve the message/actions sub-elements
      // so subsequent calls don't need to re-create them.
      messageEl.setText("");
      messageEl.removeClass("molbio-inline-error", "molbio-inline-status");
      messageEl.removeAttribute("role");
      messageEl.removeAttribute("aria-live");
      actionsEl.hide();
      return;
    }
    wrapper.style.removeProperty("display");
    // The role="alert" + aria-live live on the inner message span ONLY.
    // The outer wrapper carries no role so children aren't part of the
    // alert. setInlineStatus uses setText (replaces children), so we're
    // safe to call it on a span that previously held only text.
    setInlineStatus(messageEl, message, { error: opts.error });
    if (opts.withRetry) {
      actionsEl.style.removeProperty("display");
      this.retryBtn = actionsEl.createEl("button", {
        text: "Retry",
        cls: "molbio-strategy-retry-btn",
        attr: { type: "button", "aria-label": "Retry strategy canvas generation" },
      }) as HTMLButtonElement;
      this.retryBtn.addEventListener("click", () => {
        // Close + re-open. The factory function reads the persisted
        // state on open and threads it into the new modal instance.
        const path = this.targetPath;
        const basename = this.targetBasename;
        this.close();
        const restored = this.readPersistedState();
        new StrategyCanvasFormModal(this.app, path, basename, restored, null, this.additionalConstructs).open();
      });
    } else {
      actionsEl.hide();
    }
  }

  /** Read the persisted form state from localStorage (lazily wraps it). */
  private readPersistedState(): StrategyFormState | null {
    const storage = getLocalStorageHandle(this.app);
    if (!storage) return null;
    return loadStrategyFormState(storage);
  }

  /**
   * Render the chip list of additional constructs above
   * the "+ Add construct" button. Each chip shows the basename plus a
   * remove (×) button that drops the entry and re-renders. The row is
   * hidden when no additional constructs are present so the form stays
   * compact in single-plasmid mode.
   */
  private renderAdditionalConstructs(): void {
    const row = this.additionalConstructsRowEl;
    if (!row) return;
    row.empty();
    if (this.additionalConstructs.length === 0) {
      row.hide();
      return;
    }
    row.style.removeProperty("display");
    for (const c of this.additionalConstructs) {
      const chip = row.createSpan({
        cls: "molbio-strategy-construct-chip",
      });
      chip.createSpan({
        cls: "molbio-strategy-construct-chip-label",
        text: c.basename,
      });
      const removeBtn = chip.createEl("button", {
        cls: "molbio-strategy-construct-chip-remove",
        text: "×",
        attr: {
          type: "button",
          "aria-label": `Remove construct ${c.basename}`,
          "aria-description": `Remove ${c.basename}`,
          "data-full-text": `Remove ${c.basename}`,
        },
      });
      removeBtn.addEventListener("click", () => {
        this.additionalConstructs = this.additionalConstructs.filter(
          (entry) => entry.path !== c.path,
        );
        this.renderAdditionalConstructs();
        this.schedulePreview();
      });
    }
  }

  /**
   * Render the in-modal restore-suggestion banner.
   *
   * The banner:
   *   - sits ABOVE the form (so the user sees it before they edit anything),
   *   - offers three explicit actions ([Restore] [Discard] [Never show again])
   *     instead of "OK / Cancel",
   *   - is non-destructive on close (state survives the next open unless the
   *     user clicks Discard or Never show again).
   *
   * The persisted state is threaded in as `suggestion` so the banner has the
   * values it needs to fill the form on Restore without re-reading
   * localStorage.
   */
  private renderRestoreBanner(
    contentEl: HTMLElement,
    suggestion: StrategyFormState,
  ): void {
    const banner = contentEl.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous attempt",
      },
    });
    this.restoreBannerEl = banner;

    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      text: "Restore previous attempt? ",
    });
    // Show a brief summary of what's being restored so the user can
    // recognize the slot. The summary intentionally keeps the line
    // short (40-char cap on each value) so it fits the banner without
    // wrapping into a wall of text.
    const summary = [
      suggestion.insertName.trim() ? `insert "${this.clampForSummary(suggestion.insertName)}"` : null,
      suggestion.primersRaw.trim() ? `${splitListInput(suggestion.primersRaw).length} primer${splitListInput(suggestion.primersRaw).length === 1 ? "" : "s"}` : null,
      suggestion.enzymesRaw.trim() ? `${splitListInput(suggestion.enzymesRaw).length} enzyme${splitListInput(suggestion.enzymesRaw).length === 1 ? "" : "s"}` : null,
      `method: ${suggestion.assemblyMethod}`,
    ].filter(Boolean).join(", ");
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary}. ${ATTEMPT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous attempt actions",
      },
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply the persisted values to the form, then clear the slot
      // and dismiss the banner. The user explicitly chose to restore,
      // so the persisted slot is no longer needed.
      this.insertInput.value = suggestion.insertName;
      this.primerInput.value = suggestion.primersRaw;
      this.enzymeInput.value = suggestion.enzymesRaw;
      this.methodSelect.value = suggestion.assemblyMethod;
      this.outputInput.value = suggestion.outputPath;
      this.additionalConstructs = (suggestion.additionalConstructs ?? [])
        .filter((c) => c.path !== this.targetPath)
        .map((c) => ({ ...c }));
      this.renderAdditionalConstructs();
      this.syncEnzymeChips();
      const storage = getLocalStorageHandle(this.app);
      if (storage) clearStrategyFormState(storage);
      this.dismissRestoreBanner();
      // Re-fire the preview synchronously so the user sees the
      // restored shape without waiting for the debounce window.
      if (this.previewScheduler) {
        // Schedule + immediately deliver so the SR landmark updates.
        const state = this.getCurrentFormState();
        this.renderPreview(computeStrategyPreview(state));
      }
      this.focusAfterDraftChoice();
    });

    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      const storage = getLocalStorageHandle(this.app);
      if (storage) clearStrategyFormState(storage);
      this.dismissRestoreBanner();
      this.focusAfterDraftChoice();
    });

    const neverBtn = actions.createEl("button", {
      text: "Never show again",
      cls: "molbio-strategy-restore-banner-btn",
      attr: {
        type: "button",
        // The flag is per-vault, not per-device: other vaults under the same Obsidian
        // install keep their own Restore-banner preference.
        "aria-description": "Suppress this prompt for future canvases in this vault",
        "data-full-text": "Suppress this prompt for future canvases in this vault",
      },
    });
    neverBtn.addEventListener("click", () => {
      const storage = getLocalStorageHandle(this.app);
      if (storage) {
        try {
          storage.setItem(STRATEGY_CANVAS_NO_RESTORE_KEY, "1");
        } catch {
          // localStorage rejected the write — proceed anyway so the
          // user isn't blocked from dismissing the banner.
        }
        clearStrategyFormState(storage);
      }
      this.dismissRestoreBanner();
    });
  }

  /** Restore and Discard remove the button that held focus: the first field takes it. */
  private focusAfterDraftChoice(): void {
    this.focusWorkflowTransition(this.contentEl, ["#molbio-strategy-insert"]);
  }

  /** Clamp a string for the banner summary so it doesn't wrap. */
  private clampForSummary(text: string): string {
    const trimmed = text.trim();
    return trimmed.length > 40 ? `${trimmed.slice(0, 37)}…` : trimmed;
  }

  /** Remove the restore banner from the modal layout. */
  private dismissRestoreBanner(): void {
    if (this.restoreBannerEl) {
      this.restoreBannerEl.remove();
      this.restoreBannerEl = null;
    }
  }

  /**
   * Render the output-path collision prompt INLINE, using the same
   * inline-status pattern as engine errors (a Notice toast would fade after 5
   * seconds and leave no persistent signal). The user gets an [Overwrite]
   * [Cancel] action cluster next to the message. The approval applies to the
   * named path and its current revision.
   */
  private invalidateDestinationReview(message = ""): void {
    this.destinationGeneration++;
    this.reviewedDestination = null;
    if (this.collisionActionsEl) this.setInlineMessage(message);
  }

  private async setOverwritePrompt(canvasPath: string, generation: number, inputValue: string): Promise<void> {
    if (generation !== this.destinationGeneration || inputValue !== this.outputInput.value) return;
    const file = this.app.vault.getAbstractFileByPath(canvasPath);
    if (!(file instanceof TFile)) throw new Error("The canvas destination is unavailable. Choose another path or generate again.");
    const destination = this.reviewedDestination = { file, path: canvasPath };
    const isCurrent = () => generation === this.destinationGeneration && inputValue === this.outputInput.value
      && this.reviewedDestination === destination && file.path === canvasPath
      && this.app.vault.getAbstractFileByPath(canvasPath) === file;
    const revision = computeVaultRevision(await this.app.vault.read(file));
    if (!isCurrent()) return;
    const review: StrategyCanvasOverwriteReview = { path: canvasPath, revision, isCurrent };
    const wrapper = this.inlineStatusEl;
    const messageEl = this.inlineStatusMessageEl;
    const actionsEl = this.inlineStatusActionsEl;
    if (!wrapper || !messageEl || !actionsEl) return;
    // Drop any stale retry button + collision actions before re-render.
    if (this.retryBtn) {
      this.retryBtn.remove();
      this.retryBtn = null;
    }
    if (this.collisionActionsEl) {
      this.collisionActionsEl.remove();
      this.collisionActionsEl = null;
    }
    wrapper.style.removeProperty("display");
    actionsEl.style.removeProperty("display");
    // Use the non-error variant so the visual band reads as a soft
    // status rather than an alarming error. The user hasn't done
    // anything wrong — they're just being asked a confirmation
    // question.
    setInlineStatus(messageEl, `Canvas already exists at ${canvasPath}. Overwrite?`, { error: false });

    // Build the action group inside actionsEl. Each button has type=button
    // so it can't accidentally submit a parent <form> element.
    this.collisionActionsEl = actionsEl.createDiv({
      cls: "molbio-strategy-collision-actions",
      attr: {
        role: "group",
        "aria-label": "Overwrite canvas actions",
      },
    });
    // Rename is the safe default so a hasty Enter never
    // destroys an existing canvas. Matches the `confirmCollision` modal
    // pattern in modal-utils.ts where rename also takes focus.
    const renameBtn = this.collisionActionsEl.createEl("button", {
      text: "Rename",
      cls: "molbio-strategy-collision-btn molbio-strategy-collision-btn-primary",
      attr: { type: "button" },
    });
    renameBtn.addEventListener("click", () => {
      // Pick a fresh unused path (auto-suffixed), retarget the modal's
      // output field, then re-run the emit. We deliberately do NOT pass
      // overwrite:true — the new path is guaranteed empty.
      let newPath: string;
      try {
        newPath = findUnusedVaultPath(this.app, canvasPath);
      } catch {
        // Pathological 10k collisions — fall back to a timestamp.
        const dot = canvasPath.lastIndexOf(".");
        const stem = dot > 0 ? canvasPath.slice(0, dot) : canvasPath;
        const ext = dot > 0 ? canvasPath.slice(dot) : "";
        newPath = `${stem}-${Date.now()}${ext}`;
      }
      if (!review.isCurrent()) return;
      this.outputInput.value = newPath;
      this.invalidateDestinationReview();
      void this.runEmit();
    });
    const overwriteBtn = this.collisionActionsEl.createEl("button", {
      text: "Overwrite",
      cls: "molbio-strategy-collision-btn",
      attr: { type: "button" },
    });
    overwriteBtn.addEventListener("click", () => {
      if (!review.isCurrent()) {
        this.invalidateDestinationReview("The canvas destination changed. Generate again to review it.");
        return;
      }
      void this.runEmit(review);
    });
    const cancelBtn = this.collisionActionsEl.createEl("button", {
      text: "Cancel",
      cls: "molbio-strategy-collision-btn",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.invalidateDestinationReview());
    // Set focus on Rename so Enter triggers the safe action.
    // Wrapped in requestAnimationFrame so the focus is applied after
    // the actions element has been mounted into the DOM (mirrors the
    // confirmCollision pattern in modal-utils.ts).
    requestAnimationFrame(() => renameBtn.focus());
  }

  onClose(): void {
    super.onClose();
    this.invalidateDestinationReview();
    for (const event of this.destinationEvents.splice(0)) this.app.vault.offref?.(event);
    // Stop any pending preview computation so a closed modal
    // never has its onFire callback fire against a torn-down DOM.
    if (this.previewScheduler) {
      this.previewScheduler.cancel();
      this.previewScheduler = null;
    }
    this.contentEl.empty();
  }

  private async runEmit(review?: StrategyCanvasOverwriteReview): Promise<void> {
    // The footer busies its own button; this also covers Overwrite/Rename,
    // which re-run Generate without going through that button.
    if (this.emitting) return;
    this.emitting = true;
    try {
      if (!review) this.invalidateDestinationReview();
      await this.emitCanvas(review);
    } finally {
      if (review) this.invalidateDestinationReview();
      this.emitting = false;
    }
  }

  private async emitCanvas(review?: StrategyCanvasOverwriteReview): Promise<void> {
    // clear any prior error/status before starting a new run.
    this.setInlineMessage("");
    const generation = this.destinationGeneration;
    const inputValue = this.outputInput.value;

    // Multi-construct branch. When the user has added at least one additional
    // plasmid via the "+ Add construct" button, run the canvas engine once per
    // plasmid and merge the results into one canvas file. Single-plasmid mode
    // (the common case) falls through to the operation-based path below.
    if (this.additionalConstructs.length > 0) {
      try {
        const result = await this.runMultiConstructEmit(review);
        if (result.action === "skipped") {
          await this.setOverwritePrompt(result.canvasPath, generation, inputValue);
          return;
        }
        this.logStrategyCanvasReview(result);
        const storage = getLocalStorageHandle(this.app);
        if (storage) clearStrategyFormState(storage);
        this.close();
        const file = this.app.vault.getAbstractFileByPath(result.canvasPath);
        if (file instanceof TFile) {
          const leaf = this.app.workspace.getLeaf(false);
          await leaf.openFile(file);
        }
      } catch (err) {
        console.error("[MolBio] multi-construct canvas emit failed:", err);
        const message = err instanceof Error ? err.message : String(err);
        const storage = getLocalStorageHandle(this.app);
        if (storage) saveStrategyFormState(storage, this.getCurrentFormState());
        this.setInlineMessage(`Failed to generate strategy canvas: ${message}`, {
          error: true,
          withRetry: storage !== null,
        });
      }
      return;
    }

    try {
      const op = findOperation("canvas_strategy_emit");
      if (!op) {
        // Also set inline status so SR users have a persistent landmark even after
        // the toast fades.
        this.setInlineMessage(
          "Strategy canvas operation is not registered — reload the plugin.",
          { error: true },
        );
        notify.warn("Strategy canvas operation is not registered.");
        return;
      }

      // Use the unified splitListInput helper for both primer + enzyme parsing so
      // newline OR comma works for both fields.
      const primerPaths = splitListInput(this.primerInput.value);
      const digestEnzymes = splitListInput(this.enzymeInput.value);
      const outputPath = review?.path ?? inputValue.trim();

      const result = await op.execute(
        {
          targetPlasmidPath: this.targetPath,
          insertName: this.insertInput.value.trim() || "Insert",
          primerPaths,
          digestEnzymes,
          assemblyMethod: this.methodSelect.value,
          ...(outputPath ? { outputPath } : {}),
          overwrite: !!review,
          overwriteReview: review,
          reviewOutputCollision: true,
        },
        this.app,
      ) as { canvasPath: string; nodeCount: number; warnings: string[]; action: string };

      if (result.action === "skipped") {
        // Route the collision through the inline-status pattern (consistent with
        // engine-error surfacing) and offer an inline Overwrite button so the user
        // can recover without closing the modal. A transient Notice toast alone would
        // leave no signal once it faded.
        await this.setOverwritePrompt(result.canvasPath, generation, inputValue);
        return;
      }

      this.logStrategyCanvasReview(result);

      // Clear any persisted retry state on successful Generate
      // so the next modal open starts clean. (Retry state is only useful
      // until the user gets a working canvas; once they do, we don't
      // want to surprise them with stale fields on a fresh run.)
      const storage = getLocalStorageHandle(this.app);
      if (storage) clearStrategyFormState(storage);

      this.close();

      // Open the new canvas in the active leaf so the user lands inside it.
      const file = this.app.vault.getAbstractFileByPath(result.canvasPath);
      if (file instanceof TFile) {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file);
      }
    } catch (err) {
      console.error("[MolBio] canvas_strategy_emit failed:", err);
      const message = err instanceof Error ? err.message : String(err);
      // Persist the in-flight form state BEFORE surfacing the
      // error so the Retry button has a slot to read from. We persist
      // even when the underlying storage is unavailable (the helper
      // gracefully returns false in that case).
      const storage = getLocalStorageHandle(this.app);
      if (storage) saveStrategyFormState(storage, this.getCurrentFormState());
      // Surface engine failures inline above the footer so they persist past the
      // 5s Notice toast. setInlineStatus sets role="alert" + assertive aria-live.
      // withRetry attaches a Retry button so the user can re-open the modal with
      // their inputs intact.
      this.setInlineMessage(`Failed to generate strategy canvas: ${message}`, {
        error: true,
        withRetry: storage !== null,
      });
    }
  }

  private logStrategyCanvasReview(result: {
    canvasPath: string;
    nodeCount: number;
    warnings: string[];
    action: string;
  }): void {
    if (result.action === "skipped") return;
    // A library oligo is a name, not a note: its "not found in vault" line is not a warning.
    const warnings = result.warnings.filter((w) => ![...this.libraryPrimerNames].some((n) => w.endsWith(`Primer '${n}' not found in vault`)));
    const source = this.app.vault.getAbstractFileByPath(this.targetPath);
    if (!(source instanceof TFile)) return;
    void logActivity(
      this.app,
      source,
      "canvas-strategy",
      `${this.targetBasename} \u2192 ${result.canvasPath} (${result.nodeCount} node${result.nodeCount === 1 ? "" : "s"}, ${warnings.length} warning${warnings.length === 1 ? "" : "s"})`,
      "user",
      {
        operationId: "canvas_strategy_emit",
        parentNoteIds: [this.targetPath],
        outputNotePath: result.canvasPath,
        resultStatus: warnings.length > 0 ? "warning" : "succeeded",
      },
    );
  }

  /**
   * Multi-construct emit path. Runs the strategy canvas
   * engine once per plasmid (primary + additional constructs), then
   * merges the per-plasmid canvases into one JSON Canvas file by:
   *   1. Computing each construct's bounding box from its node
   *      coordinates.
   *   2. Vertically stacking constructs in the order picked: primary on
   *      top, additional constructs below. Each stripe is offset by the
   *      previous stripe's height plus a gutter so the cards never
   *      overlap.
   *   3. Prefixing node + edge ids with a per-construct prefix so the
   *      merged canvas has globally unique identifiers.
   * Edge inference between constructs (e.g. linking a destination card
   * in stripe A to a source card in stripe B) is not attempted:
   * the stripes are visually adjacent but
   * topologically independent.
   */
  private async runMultiConstructEmit(review?: StrategyCanvasOverwriteReview): Promise<{
    canvasPath: string;
    nodeCount: number;
    warnings: string[];
    action: "created" | "overwritten" | "renamed" | "skipped";
  }> {
    const primerPathsCommon = splitListInput(this.primerInput.value);
    const digestEnzymes = splitListInput(this.enzymeInput.value);
    const outputPathOverride = review?.path ?? this.outputInput.value.trim();
    const insertName = this.insertInput.value.trim() || "Insert";
    const assemblyMethod = pickAssemblyMethodForMulti(this.methodSelect.value);

    // Each picked plasmid contributes one "stripe" — its own complete
    // strategy subgraph. The primary target plasmid is the first stripe.
    const allPlasmids = [
      { path: this.targetPath, basename: this.targetBasename },
      ...this.additionalConstructs,
    ];

    const stripeCanvases: CanvasData[] = [];
    const aggregateWarnings: string[] = [];
    const sourcePaths: string[] = [];
    const constructSources = new Map<string, string>();

    for (const entry of allPlasmids) {
      const { canvas: stripe, warnings: stripeWarnings, sourcePaths: stripePaths, constructSource } = await this.buildStripeForPlasmid(
        entry.path,
        entry.basename,
        {
          primerPathsCommon,
          digestEnzymes,
          insertName,
          assemblyMethod,
        },
      );
      stripeCanvases.push(stripe);
      sourcePaths.push(...stripePaths);
      constructSources.set(entry.path, constructSource);
      // Prefix per-plasmid warnings with the construct basename so the
      // user can see which stripe each warning refers to.
      for (const w of stripeWarnings) {
        aggregateWarnings.push(`[${entry.basename}] ${w}`);
      }
    }

    // Merge the stripes vertically. Each stripe gets a unique node-id
    // prefix so identical engine ids ("backbone", "insert", …) don't
    // collide in the merged canvas.
    const STRIPE_GUTTER = 200;
    const mergedNodes: CanvasNode[] = [];
    const mergedEdges: CanvasData["edges"] = [];
    let cursorY = 0;
    for (let i = 0; i < stripeCanvases.length; i++) {
      const stripe = stripeCanvases[i];
      const prefix = `s${i}_`;
      const bounds = computeStripeBounds(stripe);
      // Offset so the top edge of this stripe lands at cursorY.
      const dy = cursorY - bounds.minY;
      for (const node of stripe.nodes) {
        mergedNodes.push({
          ...node,
          id: `${prefix}${node.id}`,
          y: node.y + dy,
        } as CanvasNode);
      }
      for (const edge of stripe.edges) {
        mergedEdges.push({
          ...edge,
          id: `${prefix}${edge.id}`,
          fromNode: `${prefix}${edge.fromNode}`,
          toNode: `${prefix}${edge.toNode}`,
        });
      }
      cursorY += (bounds.maxY - bounds.minY) + STRIPE_GUTTER;
    }

    const mergedCanvas: CanvasData = { nodes: mergedNodes, edges: mergedEdges };
    const mergedJson = JSON.stringify(mergedCanvas, null, 2);

    // Default output path mirrors the single-plasmid behavior but appends
    // "-multi" to make the filename self-describing.
    const defaultPath = (() => {
      const folder = inferParentFolder(this.targetPath);
      const base = sanitizeForFilename(this.targetBasename || "strategy");
      return folder
        ? `${folder}/${base}-multi-strategy.canvas`
        : `${base}-multi-strategy.canvas`;
    })();
    const outputPath = outputPathOverride || defaultPath;

    const { writeStrategyCanvas } = await import("../operations");
    const writeResult = await writeStrategyCanvas(this.app, outputPath, mergedJson, sourcePaths, constructSources, {
      collision: review ? "overwrite" : "skip",
      review,
    });

    return {
      canvasPath: writeResult.path,
      nodeCount: mergedNodes.length,
      warnings: aggregateWarnings,
      action: writeResult.action,
    };
  }

  /**
   * Build the per-plasmid canvas data (nodes + edges)
   * for one stripe of a multi-construct emit. Returns the parsed
   * CanvasData (NOT a JSON string) so the caller can merge stripes
   * before serialization.
   *
   * Mirrors the resolution logic the `canvas_strategy_emit` operation
   * performs (primer lookup, frontmatter fallback, operation-report
   * scan, enzyme sanitization, engine call) so each stripe has the same
   * shape as a single-plasmid run.
   */
  private async buildStripeForPlasmid(
    plasmidPath: string,
    plasmidBasename: string,
    opts: {
      primerPathsCommon: string[];
      digestEnzymes: string[];
      insertName: string;
      assemblyMethod: AssemblyMethod;
    },
  ): Promise<{ canvas: CanvasData; warnings: string[]; sourcePaths: string[]; constructSource: string }> {
    const a = this.app;
    const plasmidFile = a.vault.getAbstractFileByPath(plasmidPath);
    if (!(plasmidFile instanceof TFile)) {
      throw new Error(`Plasmid not found in vault: ${plasmidPath}`);
    }
    const body = await a.vault.read(plasmidFile);
    let blockBody: string;
    try {
      blockBody = extractPlasmidBlockBody(body);
    } catch {
      throw new Error(`No plasmid block found in ${plasmidBasename}`);
    }
    const parsed = parsePlasmidBlock(blockBody);
    if (!parsed.ok) {
      throw new Error(
        `Failed to parse plasmid block in ${plasmidBasename}: ${parsed.errors.map((e) => e.message).join("; ")}`,
      );
    }

    const plasmidFm = a.metadataCache?.getFileCache(plasmidFile)?.frontmatter ?? null;
    const primerRawList = resolvePrimerInputs(
      opts.primerPathsCommon.length > 0 ? opts.primerPathsCommon : undefined,
      plasmidFm as Record<string, unknown> | null,
    );
    const primers: PrimerSpec[] = [];
    const unresolvedPrimerNames: string[] = [];
    // Perf: fetch the markdown file list once and index it by basename, instead
    // of re-calling `getMarkdownFiles()` (a fresh vault-snapshot array) for every
    // primer that fails the two direct path lookups, plus a second full snapshot
    // for the operation-report scan below. First match wins so the basename
    // lookup keeps the exact `.find` semantics of a per-primer scan.
    const allFiles = a.vault.getMarkdownFiles?.() ?? [];
    const fileByBasename = new Map<string, TFile>();
    for (const f of allFiles) {
      if (!fileByBasename.has(f.basename)) fileByBasename.set(f.basename, f);
    }
    for (const rawPath of primerRawList) {
      const cleaned = cleanPrimerLink(rawPath);
      if (!cleaned) continue;
      let file = a.vault.getAbstractFileByPath(cleaned);
      if (!file) file = a.vault.getAbstractFileByPath(`${cleaned}.md`);
      if (!file) {
        const stem = cleaned.replace(/\.md$/i, "");
        const byName = fileByBasename.get(stem);
        if (byName) file = byName;
      }
      if (file instanceof TFile) {
        primers.push({ path: file.path, name: file.basename });
      } else {
        primers.push({ name: cleaned });
        if (!this.libraryPrimerNames.has(cleaned)) unresolvedPrimerNames.push(cleaned);
      }
    }

    // Operation-report scan, mirrored from operations.ts. Cap is enforced
    // by the engine itself so we don't replicate it here.
    const reports: ReportSpec[] = [];
    const targetBase = parsed.plasmid.name || plasmidFile.basename;
    const targetBaseLower = targetBase.toLowerCase();
    const targetPathLower = plasmidPath.toLowerCase();
    const targetBaseNoExt = targetBaseLower.replace(/\.md$/i, "");
    const targetPathNoExt = targetPathLower.replace(/\.md$/i, "");
    for (const f of allFiles) {
      if (f.path === plasmidPath) continue;
      const fm = a.metadataCache?.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
      if (!fm) continue;
      if (!isOperationReportFrontmatter(fm)) continue;
      const link = (
        (fm.target as unknown)
        ?? (fm["linked-plasmid"] as unknown)
        ?? (fm["plasmid-path"] as unknown)
        ?? (fm.plasmid as unknown)
      );
      if (typeof link !== "string") continue;
      const linkClean = link.trim()
        .replace(/^\[\[/, "").replace(/\]\]$/, "")
        .split("|")[0].trim().replace(/\.md$/i, "")
        .toLowerCase();
      if (!linkClean) continue;
      if (
        linkClean === targetPathLower
        || linkClean === targetPathNoExt
        || linkClean === targetBaseLower
        || linkClean === targetBaseNoExt
      ) {
        reports.push({
          path: f.path,
          name: f.basename,
        });
      }
    }
    reports.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const { canvas: canvasJson, warnings: engineWarnings } = buildStrategyCanvas({
      plasmid: { ...parsed.plasmid, path: plasmidPath },
      insertName: opts.insertName,
      primers,
      digestEnzymes: opts.digestEnzymes,
      assemblyMethod: opts.assemblyMethod,
      reports,
    });

    const primerWarnings = unresolvedPrimerNames.map(
      (name) => `Primer '${name}' not found in vault`,
    );

    let parsedCanvas: CanvasData;
    try {
      parsedCanvas = JSON.parse(canvasJson) as CanvasData;
    } catch (err) {
      throw new Error(
        `Engine produced invalid canvas JSON for ${plasmidBasename}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      canvas: parsedCanvas,
      constructSource: body,
      sourcePaths: [plasmidPath, ...primers.flatMap(primer => primer.path ? [primer.path] : []), ...reports.map(report => report.path)],
      warnings: [...primerWarnings, ...engineWarnings],
    };
  }
}

/**
 * Coerce an arbitrary string from the form's method
 * select to the {@link AssemblyMethod} union. Mirrors the inline check
 * in `getCurrentFormState` but used by the multi-construct emit path.
 */
function pickAssemblyMethodForMulti(value: string): AssemblyMethod {
  if (
    value === "Gibson"
    || value === "Ligation"
    || value === "PCR"
    || value === "Golden Gate"
  ) {
    return value;
  }
  return "Gibson";
}

/**
 * Compute the bounding box of a single-stripe canvas so
 * the caller can stack stripes vertically without overlap. We use the
 * raw node x/y/width/height fields; the engine's coordinate system has
 * positive y growing downward, matching Obsidian's canvas spec.
 */
function computeStripeBounds(canvas: CanvasData): {
  minY: number;
  maxY: number;
} {
  if (canvas.nodes.length === 0) {
    return { minY: 0, maxY: 0 };
  }
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of canvas.nodes) {
    minY = Math.min(minY, n.y);
    maxY = Math.max(maxY, n.y + n.height);
  }
  return { minY, maxY };
}

/**
 * Vault-path helper: return the parent folder of a
 * vault-relative path, or empty string for top-level files. Mirrors the
 * private `parentFolder` helper in operations.ts so the multi-construct
 * emit doesn't need to import the operation internals.
 */
function inferParentFolder(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

/**
 * Filesystem-safe filename. Strips characters that are
 * invalid on common filesystems and Obsidian's vault layer. Mirrors
 * `safeVaultFileName` in operations.ts.
 */
function sanitizeForFilename(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : "strategy";
}

/**
 * Read the per-vault "never show restore prompt"
 * preference. Returns true when the user has previously clicked
 * "Never show again" on the restore banner. The flag is stored under
 * the dedicated localStorage key (NOT the persisted-form key) so the
 * two concerns evolve independently.
 *
 * The StorageHandle passed in is
 * always the per-vault-namespaced wrapper from
 * `getLocalStorageHandle(app)`, so the preference is automatically
 * scoped to the active vault.
 */
function hasNoRestorePreference(storage: StorageHandle): boolean {
  try {
    return storage.getItem(STRATEGY_CANVAS_NO_RESTORE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Entry point — open the picker, then chain into the form when the user
 * picks a plasmid. Exported for main.ts to wire as a command callback.
 *
 * Restore-last-attempt prompt: if a prior Generate attempt failed and the
 * user closed the modal without clicking Retry, the persisted form state is
 * stranded. An in-modal banner (not a native confirm dialog):
 *   - sits ABOVE the form,
 *   - offers [Restore] [Discard] [Never show again],
 *   - is non-destructive on close (state survives the next open
 *     unless the user explicitly Discards or Never-shows-again).
 *
 * If the user has previously clicked "Never show again", subsequent
 * fresh opens skip the banner entirely (state is also dropped to
 * avoid clutter).
 *
 * The match is keyed on `targetPath` — switching plasmids gets
 * a fresh form with no carry-over.
 */
export function openStrategyCanvasFlow(app: App): void {
  const activeFile = resolveActivePlasmidFile(app);
  if (activeFile) {
    const kind = app.metadataCache.getFileCache(activeFile)?.frontmatter?.["molbio-kind"];
    if (kind === "plasmid") {
      openStrategyCanvasForm(app, activeFile.path, activeFile.basename);
      return;
    }
    if (!kind) {
      void app.vault.cachedRead(activeFile).then((body) => {
        if (hasPlasmidBlock(body)) openStrategyCanvasForm(app, activeFile.path, activeFile.basename);
        else openStrategyCanvasPicker(app);
      }, () => openStrategyCanvasPicker(app));
      return;
    }
  }
  openStrategyCanvasPicker(app);
}

/**
 * Open the form for one plasmid. A stranded attempt for THIS plasmid
 * (`peekRestorablePersistedState`) rides in as the restore banner's
 * suggestion; "Never show again" drops it instead.
 */
function openStrategyCanvasForm(app: App, path: string, basename: string): void {
  const storage = getLocalStorageHandle(app);
  const restorable = storage ? peekRestorablePersistedState(storage, path) : null;
  if (restorable && storage && hasNoRestorePreference(storage)) {
    clearStrategyFormState(storage);
    new StrategyCanvasFormModal(app, path, basename).open();
    return;
  }
  // The banner gates the restore; the form itself is not pre-filled.
  new StrategyCanvasFormModal(app, path, basename, null, restorable).open();
}

function openStrategyCanvasPicker(app: App): void {
  new StrategyCanvasPlasmidPickerModal(app, (item) => openStrategyCanvasForm(app, item.path, item.basename)).open();
}

/** One row of the primer picker: the text that goes into the field, and where it came from. */
export interface StrategyPrimerChoice {
  text: string;
  label: string;
  /** Set for an oligo from the Primers library rather than a note. */
  library?: true;
}

/** Primer notes and the oligos of the user's Primers library, searched together. */
export class StrategyPrimerPickerModal extends FuzzySuggestModal<StrategyPrimerChoice> {
  private notes: StrategyPrimerChoice[] = [];
  private oligos: StrategyPrimerChoice[] = [];

  constructor(app: App, private readonly onPick: (entry: StrategyPrimerChoice) => void) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder("Search primer notes and library oligos");
    const library = findPrimerLibraryFile(app);
    const userLibrary = library && !isBundledSamplePrimerPath(library.path) ? library : null;
    this.notes = app.vault.getMarkdownFiles().filter((file) => {
      if (file.path === userLibrary?.path) return false;
      const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
      return frontmatter?.["molbio-kind"] === "primer"
        || frontmatter?.type === "primer"
        || /primer/i.test(file.basename);
    }).map((file) => ({ text: file.path, label: `${file.basename} — ${file.path}` }));
    if (userLibrary) void this.loadOligos(userLibrary);
  }

  private async loadOligos(library: TFile): Promise<void> {
    try {
      const { primers } = parsePrimerLibrary(await this.app.vault.cachedRead(library));
      this.oligos = primers.map((primer) => ({
        // A name goes in a comma/newline list, so strip both.
        text: primer.name.replace(/[,\r\n]+/g, " ").trim(),
        label: `${primer.name} — ${primer.sequence.length} nt · ${library.basename}`,
        library: true as const,
      })).filter((entry) => entry.text);
      (this as unknown as { inputEl?: HTMLInputElement }).inputEl?.dispatchEvent(new Event("input"));
    } catch {
      // An unreadable library leaves the note list as it was.
    }
  }

  getItems(): StrategyPrimerChoice[] {
    return [...this.notes, ...this.oligos];
  }

  getItemText(item: StrategyPrimerChoice): string {
    return item.label;
  }

  onChooseItem(item: StrategyPrimerChoice): void {
    this.onPick(item);
  }
}
