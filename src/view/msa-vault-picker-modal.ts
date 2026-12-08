/**
 * msa-vault-picker-modal.ts — Vault sequence picker for the MSA Builder.
 *
 * Opens from MSA Builder's [Search vault] button. Lazily builds a
 * VaultSequenceIndex, then lets the user fuzzy-search and multi-select
 * sequences from across the vault.
 *
 * Layout:
 *   1. Search box (debounced, 150ms)
 *   2. Filter chips: [All] [Plasmid] [FASTA] [GenBank] [MSA reads] [.ab1] [Note properties]
 *   3. Indexing progress bar (large vaults only)
 *   4. Result list — checkboxes, name, length, source badge, note title
 *   5. Footer: [Cancel] [Add {N} to builder]
 *
 * Keyboard:
 *   ↑/↓  navigate rows
 *   Space toggle selection on focused row
 *   Enter select the focused row (a single-pick reference is then chosen); with the row selected, add + close
 *   Esc   cancel
 *
 * Sources:
 *   - Loose .ab1 / .abi files are indexed and surfaced as first-class
 *     sources via the ".ab1" chip.
 *   - Callers can pass `defaultFilter` to pre-select a sensible chip
 *     based on context (e.g. read chooser opens scoped to ab1 + msa-reads).
 */

import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import {
  VaultSequenceIndex,
  fuzzyMatchSequences,
  filterBySource,
  LARGE_VAULT_THRESHOLD,
  type IndexedSequence,
  type SequenceSource,
} from "../plasmid/vault-sequence-index";

// ─────────────────────────────────────────────────────────────────────────────
// Per-App index cache. The module is shared by plugin instances in one
// renderer; a single session-global index would stay bound to whichever vault
// opened the picker first and leak same-path sequences into later vaults.
// ─────────────────────────────────────────────────────────────────────────────
const indexesByApp = new WeakMap<object, VaultSequenceIndex>();

function getOrCreateIndex(app: App): VaultSequenceIndex {
  const key = app as unknown as object;
  let index = indexesByApp.get(key);
  if (!index) {
    index = new VaultSequenceIndex(app);
    index.watch();
    indexesByApp.set(key, index);
  }
  return index;
}

/** Explicit teardown hook for plugin unload/tests. The WeakMap itself does
 * not expose keys, so callers that still hold the App should invoke this to
 * detach the vault listener immediately; otherwise the entry is collectible
 * with its App. */
export function destroyMsaVaultSequenceIndex(app: App): void {
  const key = app as unknown as object;
  const index = indexesByApp.get(key);
  if (!index) return;
  index.destroy();
  indexesByApp.delete(key);
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type FilterSource = SequenceSource | null; // null = All

interface FilterChip {
  label: string;
  source: FilterSource;
}

/**
 * The .ab1 chip surfaces loose Sanger trace files
 * the indexer scans. Ordering puts it after MSA reads so the
 * Sanger-related chips cluster together; "Frontmatter" stays last as the
 * least-frequently-relevant filter.
 */
const FILTER_CHIPS: FilterChip[] = [
  { label: "All",          source: null },
  { label: "Plasmid",      source: "plasmid-codeblock" },
  { label: "FASTA",        source: "fasta-codeblock" },
  { label: "GenBank",      source: "genbank-codeblock" },
  { label: "MSA reads",    source: "msa-reads" },
  { label: ".ab1",         source: "ab1" },
  { label: "Note properties", source: "frontmatter" },
];

const SEARCH_DEBOUNCE_MS = 150;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function entryKey(e: IndexedSequence): string {
  // Visible names and sequence lengths can repeat. The parser assigns a
  // stable block/record locator so selecting one duplicate never toggles its
  // sibling in the same note.
  return `${e.notePath}::${e.source}::${e.blockId ?? ""}::${e.recordIndex ?? 0}::${e.sourceLineNo}`;
}

function sourceBadgeLabel(source: SequenceSource): string {
  switch (source) {
    case "plasmid-codeblock": return "Plasmid";
    case "fasta-codeblock":   return "FASTA";
    case "genbank-codeblock": return "GenBank";
    case "msa-reads":         return "MSA";
    case "sanger-codeblock":  return "Sanger";
    case "frontmatter":       return "Prop";
    case "ab1":               return "AB1";
  }
}

/** Spoken in full: the badge is a shorthand for the eye. */
function sourceSpokenLabel(source: SequenceSource): string {
  switch (source) {
    case "frontmatter": return "Note properties";
    case "msa-reads":   return "MSA reads";
    case "ab1":         return "AB1 trace";
    default:            return sourceBadgeLabel(source);
  }
}

function sourceBadgeCls(source: SequenceSource): string {
  switch (source) {
    case "plasmid-codeblock": return "is-plasmid";
    case "fasta-codeblock":   return "is-fasta";
    case "genbank-codeblock": return "is-gb";
    case "msa-reads":         return "is-msa";
    case "sanger-codeblock":  return "is-sanger";
    case "frontmatter":       return "is-fm";
    case "ab1":               return "is-ab1";
  }
}

function optionAriaLabel(entry: IndexedSequence, noteSequenceCount: number): string {
  const parts = [
    entry.name,
    `${entry.length.toLocaleString()} base pairs`,
    sourceSpokenLabel(entry.source),
    entry.notePath,
  ];
  if (noteSequenceCount > 1) {
    parts.push(
      `record ${(entry.recordIndex ?? 0) + 1}`,
      `source line ${entry.sourceLineNo}`,
    );
  }
  return parts.join(", ");
}

// ─────────────────────────────────────────────────────────────────────────────
// Modal
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Optional picker construction options.
 *
 * - `defaultFilter` — single SequenceSource to pre-select when the modal
 *   opens. If the value is not one of the FILTER_CHIPS sources, no chip is
 *   pre-selected (graceful fallback to "All"). Callers pass a context-aware
 *   default: the read chooser prefers "ab1" so loose Sanger traces lead;
 *   the template chooser prefers "plasmid-codeblock" so annotations and
 *   topology have an exact durable source. Users can always click
 *   another chip or "All" to escape.
 * - `singleSelect` — choose one reference with radio controls.
 * - `acceptLabel` — the commit button's wording, e.g. "Add reads" (shown as
 *   "Add 3" once rows are chosen, so the button never grows). Ignored by
 *   `singleSelect`, which keeps "Use reference".
 * `defaultFilter: null` is the explicit "All" chip, so callers can pass a
 * computed value without branching.
 */
export interface MsaVaultPickerOptions {
  defaultFilter?: SequenceSource | null;
  singleSelect?: boolean;
  acceptLabel?: string;
}

export class MsaVaultPickerModal extends MolBioModal {
  private readonly onAdd: (sequences: IndexedSequence[]) => void;
  private readonly index: VaultSequenceIndex;
  private readonly singleSelect: boolean;
  private readonly acceptLabel: string;

  // Search/filter state
  private query = "";
  private activeSource: FilterSource = null;
  private selected = new Set<string>();
  private displayedEntries: IndexedSequence[] = [];
  private focusedIdx = -1;
  /** True while the last key in the search box moved the row focus. */
  private arrowed = false;
  private searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  // UI refs
  private searchEl!: HTMLInputElement;
  private progressWrapEl!: HTMLElement;
  private progressBarEl!: HTMLElement;
  private progressLabelEl!: HTMLElement;
  private chipEls: HTMLButtonElement[] = [];
  private resultListEl!: HTMLElement;
  private emptyStateEl!: HTMLElement;
  private footerCountEl!: HTMLElement;
  private addBtn!: HTMLButtonElement;

  constructor(
    app: App,
    onAdd: (sequences: IndexedSequence[]) => void,
    options?: MsaVaultPickerOptions,
  ) {
    super(app, {
      title: "Vault sequences",
      description: "Select sequences to add.",
    });
    this.onAdd = onAdd;
    this.singleSelect = options?.singleSelect ?? false;
    this.acceptLabel = options?.acceptLabel?.trim() || "Add";
    this.index = getOrCreateIndex(app);
    this.modalEl.addClass("molbio-vault-picker-modal");

    // Pre-select a chip when the caller requests
    // a context-aware default. Only honour values that match a defined chip
    // source (preserves the existing "no defaultFilter → null = All" path).
    if (options?.defaultFilter) {
      const match = FILTER_CHIPS.find((c) => c.source === options.defaultFilter);
      if (match) {
        this.activeSource = match.source;
      }
    }
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-vault-picker-content");

    this.buildSearch(contentEl);
    this.buildChips(contentEl);
    this.buildProgress(contentEl);
    this.buildResultList(contentEl);
    this.buildFooter(contentEl);

    // Register keyboard shortcuts for the modal scope
    const onListKey = (event: KeyboardEvent, action: () => void): boolean => {
      if (event.isComposing || this.isButtonTarget(event)) return true;
      event.preventDefault();
      action();
      return false;
    };
    this.scope.register([], "ArrowDown", (e) => onListKey(e, () => this.moveFocus(1)));
    this.scope.register([], "ArrowUp", (e) => onListKey(e, () => this.moveFocus(-1)));
    this.scope.register([], " ",          (e) => this.onSpace(e));
    this.scope.register([], "Enter", (e) => onListKey(e, () => this.onEnter()));

    // Build the index if not yet built
    if (!this.index.isBuilt) {
      await this.buildIndex(session);
    } else {
      this.renderResults();
    }

    if (!this.isModalSessionCurrent(session)) return;
    this.searchEl.focus();
  }

  onClose(): void {
    super.onClose();
    if (this.searchDebounceTimer !== null) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Build UI
  // ──────────────────────────────────────────────────────────────────────────

  private buildSearch(parent: HTMLElement): void {
    const searchWrap = parent.createDiv({ cls: "molbio-vault-picker-search-wrap" });

    const iconEl = searchWrap.createDiv({ cls: "molbio-vault-picker-search-icon" });
    setIcon(iconEl, "search");

    const input = searchWrap.createEl("input", {
      cls: "molbio-vault-picker-search-input",
      attr: {
        type: "text",
        placeholder: "Search sequences…",
        "aria-label": "Search sequences",
        role: "combobox",
        "aria-controls": `${this.titleEl.id}-results`,
        "aria-expanded": "false",
        "aria-autocomplete": "list",
        "aria-haspopup": "listbox",
      },
    }) as HTMLInputElement;
    // Query state is retained when a controller is reopened; keep the visible
    // control in sync with the filter that renderResults will apply.
    input.value = this.query;

    input.addEventListener("input", () => {
      this.arrowed = false;
      this.focusedIdx = -1;
      this.query = input.value;
      input.removeAttribute("aria-activedescendant");
      if (this.searchDebounceTimer !== null) clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = setTimeout(() => this.renderResults(), SEARCH_DEBOUNCE_MS);
    });

    const resumeTyping = () => {
      this.arrowed = false;
      input.removeAttribute("aria-activedescendant");
    };
    input.addEventListener("pointerdown", resumeTyping);
    input.addEventListener("focus", resumeTyping);
    input.addEventListener("keydown", event => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) resumeTyping();
    });
    this.searchEl = input;
  }

  private buildChips(parent: HTMLElement): void {
    const chipRow = parent.createDiv({ cls: "molbio-vault-picker-chips" });
    chipRow.setAttribute("role", "group");
    chipRow.setAttribute("aria-label", "Filter by sequence source");

    this.chipEls = FILTER_CHIPS.map((chip) => {
      const btn = chipRow.createEl("button", {
        cls: [
          "molbio-vault-picker-chip",
          chip.source === this.activeSource ? "is-active" : "",
        ].filter(Boolean).join(" "),
        text: chip.label,
        attr: {
          type: "button",
          "aria-pressed": String(chip.source === this.activeSource),
          "data-source": chip.source ?? "all",
        },
      });
      btn.addEventListener("click", () => {
        this.activeSource = chip.source;
        this.updateChipState();
        this.focusedIdx = -1;
        this.renderResults();
      });
      return btn;
    });
  }

  private buildProgress(parent: HTMLElement): void {
    const wrap = parent.createDiv({
      cls: "molbio-vault-picker-progress-wrap is-hidden",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.progressWrapEl = wrap;

    this.progressLabelEl = wrap.createEl("span", {
      cls: "molbio-vault-picker-progress-label",
      text: "Indexing vault…",
    });

    const trackEl = wrap.createDiv({
      cls: "molbio-vault-picker-progress-track",
      attr: {
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": "0",
        "aria-label": "Vault indexing progress",
      },
    });
    this.progressBarEl = trackEl.createDiv({ cls: "molbio-vault-picker-progress-bar" });
  }

  private buildResultList(parent: HTMLElement): void {
    const wrap = parent.createDiv({ cls: "molbio-vault-picker-list-wrap" });

    // Empty state is dynamic: its title +
    // hint are repainted by renderEmptyState() on every renderResults() call
    // so the message accurately names the current filter chip + query when
    // a filtered set returns zero matches. The initial paint (below) is the
    // un-filtered "no sequences at all in this vault" baseline.
    this.emptyStateEl = wrap.createDiv({ cls: "molbio-vault-picker-empty-state" });
    this.renderEmptyState();

    this.resultListEl = wrap.createDiv({
      cls: "molbio-vault-picker-list",
      attr: {
        role: "listbox",
        id: `${this.titleEl.id}-results`,
        ...(this.singleSelect ? {} : { "aria-multiselectable": "true" }),
        // Obsidian turns aria-label into a visual hover tooltip. Naming this
        // listbox from the visible modal heading preserves the accessible
        // name without covering the selection footer after pointer dwell.
        "aria-labelledby": this.titleEl.id,
        tabindex: "0",
      },
    });
  }

  /**
   * Paint the empty state honestly.
   *
   * Three rendering modes:
   *   1. No query, no filter (or default "All") + no matches → vault is empty.
   *   2. Filter active, no query → name the filter.
   *   3. Query (with or without filter) → keep the recovery action visible.
   *
   * The "Clear filter" CTA resets both the query and the active source so
   * the user gets a one-click escape from a too-restrictive search. The
   * search input value is also reset so the chip's clear state is
   * reflected immediately.
   */
  private renderEmptyState(): void {
    this.emptyStateEl.empty();
    const emptyIconEl = this.emptyStateEl.createDiv({ cls: "molbio-vault-picker-empty-icon" });
    setIcon(emptyIconEl, "search");

    const trimmedQuery = this.query.trim();
    const hasQuery  = trimmedQuery.length > 0;
    const hasFilter = this.activeSource !== null;

    const filterLabel = (() => {
      if (!this.activeSource) return null;
      const chip = FILTER_CHIPS.find((c) => c.source === this.activeSource);
      return chip ? chip.label : null;
    })();

    let title: string;
    let hint: string;

    if (hasQuery && hasFilter && filterLabel) {
      title = `No ${filterLabel} matches.`;
      hint  = "Change search or clear filter.";
    } else if (hasQuery) {
      title = "No matches.";
      hint  = "Change search.";
    } else if (hasFilter && filterLabel) {
      title = `No ${filterLabel} sequences.`;
      hint  = "Try another filter.";
    } else {
      title = "No sequences found.";
      hint  = "Add plasmids, FASTA or GenBank sequences, or Sanger .ab1 traces to the vault.";
    }

    this.emptyStateEl.createEl("p", {
      cls: "molbio-vault-picker-empty-title",
      text: title,
    });
    this.emptyStateEl.createEl("p", {
      cls: "molbio-vault-picker-empty-hint",
      text: hint,
    });

    if (hasQuery || hasFilter) {
      const clearBtn = this.emptyStateEl.createEl("button", {
        cls: "molbio-vault-picker-empty-clear-btn",
        text: "Clear filter",
        attr: { type: "button" },
      });
      clearBtn.addEventListener("click", () => {
        this.query = "";
        this.activeSource = null;
        if (this.searchEl) this.searchEl.value = "";
        this.updateChipState();
        this.focusedIdx = -1;
        this.renderResults();
      });
    }
  }

  private buildFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "molbio-vault-picker-footer" });

    this.footerCountEl = footer.createDiv({
      cls: "molbio-vault-picker-footer-count",
      text: "0 selected",
    });
    if (!this.singleSelect) {
      const bulk = footer.createDiv({ cls: "molbio-vault-picker-bulk-actions" });
      bulk.createEl("button", {
        cls: "molbio-vault-picker-select-all-btn",
        text: "Select all shown",
        attr: { type: "button" },
      }).addEventListener("click", () => {
        for (const entry of this.displayedEntries) this.selected.add(entryKey(entry));
        this.syncSelectionState();
      });
      bulk.createEl("button", {
        cls: "molbio-vault-picker-clear-btn",
        text: "Clear",
        attr: { type: "button" },
      }).addEventListener("click", () => {
        this.selected.clear();
        this.syncSelectionState();
      });
    }

    const actions = footer.createDiv({ cls: "molbio-vault-picker-footer-actions" });

    actions.createEl("button", {
      cls: "molbio-vault-picker-cancel-btn",
      text: "Cancel",
      attr: { type: "button" },
    }).addEventListener("click", () => this.close());

    this.addBtn = actions.createEl("button", {
      cls: "molbio-vault-picker-add-btn mod-cta",
      text: this.singleSelect ? "Use reference" : this.acceptLabel,
      attr: { type: "button", disabled: "" },
    });
    this.addBtn.addEventListener("click", () => this.commitAdd());
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Index building
  // ──────────────────────────────────────────────────────────────────────────

  private async buildIndex(session = this.captureModalSession()): Promise<void> {
    const files = this.app.vault.getMarkdownFiles();
    const isLarge = files.length > LARGE_VAULT_THRESHOLD;

    if (isLarge) {
      this.progressWrapEl.removeClass("is-hidden");
    }

    await this.index.build((indexed, total) => {
      if (!this.isModalSessionCurrent(session)) return;
      const pct = total > 0 ? Math.round((indexed / total) * 100) : 0;
      this.progressBarEl.style.width = `${pct}%`;
      this.progressBarEl.parentElement?.setAttribute("aria-valuenow", String(pct));
      this.progressBarEl.parentElement?.setAttribute("aria-valuetext", `${indexed} of ${total} files indexed`);
      this.progressLabelEl.setText(`Indexing ${indexed}/${total}…`);
    });

    if (!this.isModalSessionCurrent(session)) return;
    if (isLarge) {
      this.progressWrapEl.addClass("is-hidden");
    }

    this.renderResults();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Render
  // ──────────────────────────────────────────────────────────────────────────

  private computeFiltered(): IndexedSequence[] {
    let entries = this.index.entries;
    if (this.activeSource !== null) {
      entries = filterBySource(entries, new Set([this.activeSource]));
    }
    entries = fuzzyMatchSequences(entries, this.query);
    return entries;
  }

  private renderResults(): void {
    if (this.searchDebounceTimer != null) {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = null;
    }
    this.displayedEntries = this.computeFiltered();
    const list = this.resultListEl;
    list.empty();

    const sequenceCountByNotePath = new Map<string, number>();
    for (const entry of this.index.entries) {
      sequenceCountByNotePath.set(
        entry.notePath,
        (sequenceCountByNotePath.get(entry.notePath) ?? 0) + 1,
      );
    }

    const isEmpty = this.displayedEntries.length === 0;
    this.searchEl.setAttribute("aria-expanded", String(!isEmpty));
    this.emptyStateEl.toggleClass("is-hidden", !isEmpty);
    list.toggleClass("is-hidden", isEmpty);

    // Repaint the empty state every time we render
    // results so the title + hint match the *current* filter + query state.
    // Cheap (only fires when the result list is empty) and lets the message
    // honestly name what's missing instead of returning a stale generic.
    if (isEmpty) {
      this.renderEmptyState();
      list.removeAttribute("aria-activedescendant");
    }

    for (let i = 0; i < this.displayedEntries.length; i++) {
      const entry = this.displayedEntries[i];
      const key = entryKey(entry);
      const isSelected = this.selected.has(key);
      const isFocused = this.focusedIdx === i;
      const optionId = `${list.id}-option-${i}`;
      const optionLabel = optionAriaLabel(
        entry,
        sequenceCountByNotePath.get(entry.notePath) ?? 1,
      );

      const rowEl = list.createDiv({
        cls: [
          "molbio-vault-picker-row",
          isSelected ? "is-selected" : "",
          isFocused  ? "is-focused"  : "",
        ].filter(Boolean).join(" "),
        attr: {
          role: "option",
          id: optionId,
          "aria-selected": String(isSelected),
          "aria-label": optionLabel,
          "data-key": key,
          tabindex: "-1",
        },
      });

      // Selection control
      const checkboxWrap = rowEl.createDiv({ cls: "molbio-vault-picker-row-check" });
      const checkboxAttr: Record<string, string | number | boolean | null> = {
        type: this.singleSelect ? "radio" : "checkbox",
        "aria-label": `Select ${optionLabel}`,
      };
      if (isSelected) checkboxAttr["checked"] = "true";
      const checkbox = checkboxWrap.createEl("input", { attr: checkboxAttr }) as HTMLInputElement;
      checkbox.checked = isSelected;

      // Info
      const infoEl = rowEl.createDiv({ cls: "molbio-vault-picker-row-info" });
      infoEl.createEl("span", { cls: "molbio-vault-picker-row-name", text: entry.name });

      const metaEl = infoEl.createEl("span", { cls: "molbio-vault-picker-row-meta" });
      metaEl.createSpan({
        cls: "molbio-vault-picker-row-length",
        text: `${entry.length.toLocaleString()} bp`,
      });
      metaEl.createSpan({ cls: "molbio-vault-picker-row-sep", text: " · " });
      metaEl.createSpan({
        cls: `molbio-vault-picker-source-badge ${sourceBadgeCls(entry.source)}`,
        text: sourceBadgeLabel(entry.source),
      });
      infoEl.createSpan({
        cls: "molbio-vault-picker-row-notetitle molbio-vault-picker-row-path",
        text: (sequenceCountByNotePath.get(entry.notePath) ?? 1) > 1
          ? `${entry.notePath} · line ${entry.sourceLineNo} · record ${(entry.recordIndex ?? 0) + 1}`
          : entry.notePath,
      });

      // Click anywhere on row to toggle
      rowEl.addEventListener("click", (e) => {
        e.preventDefault();
        this.flushPendingSearch();
        const currentIndex = this.displayedEntries.indexOf(entry);
        if (currentIndex < 0) return;
        this.toggleEntry(key);
        this.focusedIdx = currentIndex;
        // Update the rows where they stand: repainting the list would reset its scroll position.
        this.syncSelectionState();
        this.syncFocusedClass();
      });

      // Mouse hover → update focusedIdx for keyboard continuity
      rowEl.addEventListener("mouseenter", () => {
        this.focusedIdx = i;
        this.syncFocusedClass();
      });
    }

    this.syncFocusedClass();
    this.updateFooter();
  }

  private updateChipState(): void {
    for (let i = 0; i < this.chipEls.length; i++) {
      const chip = FILTER_CHIPS[i];
      const isActive = chip.source === this.activeSource;
      this.chipEls[i].toggleClass("is-active", isActive);
      this.chipEls[i].setAttribute("aria-pressed", String(isActive));
    }
  }

  private updateFooter(): void {
    const n = this.selected.size;
    this.footerCountEl.setText(
      n === 0 ? "0 selected" : `${n} selected`,
    );
    this.addBtn.textContent = this.singleSelect ? "Use reference" : n === 0 ? this.acceptLabel : `${this.acceptLabel.split(" ")[0]} ${n}`;
    if (n === 0) {
      this.addBtn.setAttribute("disabled", "");
    } else {
      this.addBtn.removeAttribute("disabled");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Selection helpers
  // ──────────────────────────────────────────────────────────────────────────

  private toggleEntry(key: string): void {
    if (this.selected.has(key)) {
      this.selected.delete(key);
    } else {
      if (this.singleSelect) this.selected.clear();
      this.selected.add(key);
    }
  }

  private isButtonTarget(event: KeyboardEvent): boolean {
    return event.target instanceof HTMLElement && !!event.target.closest("button");
  }

  // Arrow navigation selects a row. Moving the caret resumes ordinary typing.
  private onSpace(e: KeyboardEvent): boolean {
    if (e.isComposing || this.isButtonTarget(e) || (e.target === this.searchEl && !this.arrowed)) return true;
    e.preventDefault();
    this.flushPendingSearch();
    this.toggleFocused();
    return false;
  }

  private toggleFocused(): void {
    if (this.focusedIdx < 0 || this.focusedIdx >= this.displayedEntries.length) return;
    const key = entryKey(this.displayedEntries[this.focusedIdx]);
    this.toggleEntry(key);
    this.syncSelectionState();
  }

  /**
   * Enter on a row the arrow keys reached selects it, as Space does. A single-pick reference is
   * then chosen at once. With the row already selected, Enter adds the selection.
   */
  private onEnter(): void {
    this.flushPendingSearch();
    const focused = this.arrowed ? this.displayedEntries[this.focusedIdx] : undefined;
    if (focused && !this.selected.has(entryKey(focused))) {
      this.toggleEntry(entryKey(focused));
      this.syncSelectionState();
      if (!this.singleSelect) return;
    }
    this.commitAdd();
  }

  /** Paint the selection onto the rows already in the list. */
  private syncSelectionState(): void {
    const rows = this.resultListEl.querySelectorAll<HTMLElement>(".molbio-vault-picker-row");
    rows.forEach((row) => {
      const selected = this.selected.has(row.getAttribute("data-key") ?? "");
      row.toggleClass("is-selected", selected);
      row.setAttribute("aria-selected", String(selected));
      const box = row.querySelector<HTMLInputElement>("input");
      if (box) box.checked = selected;
    });
    this.updateFooter();
  }

  private flushPendingSearch(): void {
    if (this.searchDebounceTimer != null) this.renderResults();
  }

  private moveFocus(delta: number): void {
    this.flushPendingSearch();
    const len = this.displayedEntries.length;
    if (len === 0) return;
    this.arrowed = true;
    this.focusedIdx = Math.max(0, Math.min(len - 1, this.focusedIdx + delta));
    this.syncFocusedClass();
    this.scrollFocusedIntoView();
  }

  private syncFocusedClass(): void {
    const rows = Array.from(this.resultListEl.querySelectorAll<HTMLElement>(".molbio-vault-picker-row"));
    let activeId: string | null = null;
    rows.forEach((r, i) => {
      const focused = i === this.focusedIdx;
      r.toggleClass("is-focused", focused);
      if (focused) activeId = r.id;
    });
    if (activeId && this.arrowed) this.searchEl.setAttribute("aria-activedescendant", activeId);
    else this.searchEl.removeAttribute("aria-activedescendant");
    if (activeId) {
      this.resultListEl.setAttribute("aria-activedescendant", activeId);
    } else {
      this.resultListEl.removeAttribute("aria-activedescendant");
    }
  }

  private scrollFocusedIntoView(): void {
    const rows = this.resultListEl.querySelectorAll<HTMLElement>(".molbio-vault-picker-row");
    const el = rows[this.focusedIdx];
    el?.scrollIntoView({ block: "nearest" });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Commit
  // ──────────────────────────────────────────────────────────────────────────

  private commitAdd(): void {
    if (this.selected.size === 0) return;

    // Collect selected entries across all index entries (not just displayed)
    const all = this.index.entries;
    const chosen = all.filter((e) => this.selected.has(entryKey(e)));

    this.onAdd(chosen);
    this.close();
  }
}
