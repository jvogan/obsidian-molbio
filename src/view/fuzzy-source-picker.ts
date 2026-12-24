/**
 * fuzzy-source-picker.ts — one searchable source picker for cloning dialogs.
 *
 * Cloning dialogs list every plasmid note in the vault as a source. A native
 * <select> with 70+ unsorted entries has no search, and duplicate names are
 * told apart only by size. `attachFuzzySourcePicker` keeps the dialog's
 * existing <select> as the value store (so its change listeners, drafts, and
 * eligibility rules keep working) and puts a button in front of it that opens
 * Obsidian's fuzzy suggester over the enabled options, sorted by name, with
 * each note's folder shown under its name.
 */
import { App, FuzzySuggestModal, renderResults, setIcon, type FuzzyMatch, type Scope } from "obsidian";
import * as Obsidian from "obsidian";
import { holdFuzzySourcePickerWatch, registerFuzzySourcePickerRelease } from "./fuzzy-source-picker-release";
export { releaseFuzzySourcePickersIn } from "./fuzzy-source-picker-release";

/** One pickable source. `value` is what the backing <select> stores (a vault path). */
export interface FuzzySourceChoice {
  value: string;
  label: string;
  /** Secondary line, such as the note's folder. Also searchable. */
  note?: string;
}

export interface FuzzySourcePickerOptions {
  /** Accessible name for the trigger button, such as "Insert source". */
  label: string;
  /** Classes for the trigger button. Defaults to the select's own classes. */
  buttonClass?: string;
  /** Search box placeholder. */
  placeholder?: string;
  /** Trigger text while nothing is chosen. */
  emptyText?: string;
  /** Runs before the suggester reads the select, so a dialog that fills its
   * options lazily can load the full list first. */
  beforeOpen?: () => void;
  /** Keep the source list in the assembly dialog beside the fragment rows. */
  inline?: boolean;
  /** Parent for the inline picker's scope, which handles Escape before the dialog. */
  scope?: Scope;
}

export interface FuzzySourcePicker {
  /** Re-read the select after code changes its value or options without a change event. */
  refresh: () => void;
  /** Rename the trigger's accessible label, for example after rows are renumbered. */
  setLabel: (label: string) => void;
  /** Stop watching the name's width and drop its mark; a dialog calls this for each picker when it closes. */
  release: () => void;
  button: HTMLButtonElement;
}

export class FuzzySourceModal extends FuzzySuggestModal<FuzzySourceChoice> {
  constructor(
    app: App,
    private readonly choices: FuzzySourceChoice[],
    private readonly choose: (choice: FuzzySourceChoice) => void,
    placeholder = "Search plasmid notes…",
  ) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    this.setPlaceholder(placeholder);
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "choose" },
      { command: "esc", purpose: "cancel" },
    ]);
  }

  getItems(): FuzzySourceChoice[] {
    return this.choices;
  }

  getItemText(item: FuzzySourceChoice): string {
    return item.note ? `${item.label} ${item.note}` : item.label;
  }

  getSuggestions(query: string): FuzzyMatch<FuzzySourceChoice>[] {
    return rankFuzzySourceMatches(super.getSuggestions(query), query);
  }

  renderSuggestion(match: FuzzyMatch<FuzzySourceChoice>, el: HTMLElement): void {
    el.addClass("mod-complex");
    const content = el.createDiv({ cls: "suggestion-content" });
    renderResults(content.createDiv({ cls: "suggestion-title" }), match.item.label, match.match);
    if (match.item.note) {
      renderResults(
        content.createDiv({ cls: "suggestion-note" }),
        match.item.note,
        match.match,
        -(match.item.label.length + 1),
      );
    }
  }

  onChooseItem(item: FuzzySourceChoice): void {
    this.choose(item);
  }
}

export function rankFuzzySourceMatches<T extends { item: FuzzySourceChoice }>(matches: T[], query: string): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return matches;
  // A choice ranks by the better of its displayed name and its note's file name:
  // a plasmid named "GFP coding fragment" in "04 - GFP Coding Fragment.md" is still an exact match.
  const rank = (choice: FuzzySourceChoice): number => {
    const names = [choice.label.replace(/\s*\([^)]*\)$/, "")];
    if (/^(?:vault:)?(?:.*\/)?[^/]+\.md$/i.test(choice.value)) names.push(choice.value.split("/").at(-1)!.replace(/\.[^.]+$/, ""));
    return Math.min(...names.map((name) => {
      const lower = name.toLocaleLowerCase();
      return lower === needle ? 0 : lower.startsWith(needle) ? 1 : 2;
    }));
  };
  return [...matches].sort((a, b) => rank(a.item) - rank(b.item));
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "Vault root";
}

/**
 * Enabled, non-empty options of `select`, sorted by name. An option's value is
 * read as its note path unless it sets `data-source-path` (for index or
 * `vault:`-prefixed values) or `data-source-note` (for a non-note choice such
 * as "Custom sequence"). Options marked `data-source-pinned` stay first, in
 * DOM order.
 */
export function fuzzySourceChoicesFromSelect(select: HTMLSelectElement): FuzzySourceChoice[] {
  const pinned: FuzzySourceChoice[] = [];
  const sources: FuzzySourceChoice[] = [];
  const options = Array.from(select.options).filter((option) => option.value && !option.disabled);
  // Length metadata varies between derivatives of the same named sequence.
  const nameOf = (label: string): string => label.replace(/\s*\([\d,.]+\s*(?:bp|kb)\)\s*$/i, "").trim();
  const labelCounts = new Map<string, number>();
  for (const option of options) {
    const label = option.textContent?.trim() || option.value;
    labelCounts.set(nameOf(label), (labelCounts.get(nameOf(label)) ?? 0) + 1);
  }
  for (const option of options) {
    const label = option.textContent?.trim() || option.value;
    const path = option.dataset.sourcePath ?? option.value.replace(/^vault:/, "");
    const choice = {
      value: option.value,
      label,
      note: (labelCounts.get(nameOf(label)) ?? 0) > 1 && /\.md$/i.test(path)
        ? path
        : option.dataset.sourceNote ?? folderOf(path),
    };
    (option.dataset.sourcePinned === "true" ? pinned : sources).push(choice);
  }
  sources.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base", numeric: true }));
  return [...pinned, ...sources];
}

/**
 * Put a fuzzy-search button in front of a source <select>. The select stays
 * in the DOM (hidden) as the value store; choosing a source sets its value
 * and dispatches `change`, so existing listeners run unchanged. A <label>
 * pointing at the select is retargeted to the button.
 */
const openInlinePicker = new WeakMap<Document, () => void>();

export function attachFuzzySourcePicker(
  app: App,
  select: HTMLSelectElement,
  options: FuzzySourcePickerOptions,
): FuzzySourcePicker {
  const doc = select.ownerDocument;
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `${options.buttonClass ?? select.className} molbio-fuzzy-source-picker`.trim();
  button.setAttribute("aria-haspopup", options.inline ? "listbox" : "dialog");
  if (options.inline) button.setAttribute("aria-expanded", "false");
  const buttonText = doc.createElement("span");
  buttonText.className = "molbio-fuzzy-source-picker-text";
  button.appendChild(buttonText);
  const buttonIcon = doc.createElement("span");
  buttonIcon.className = "molbio-fuzzy-source-picker-icon";
  buttonIcon.setAttribute("aria-hidden", "true");
  setIcon(buttonIcon, "chevrons-up-down");
  button.appendChild(buttonIcon);

  // The select keeps its value and listeners but leaves layout, focus order,
  // and class-based lookups (focus targets, CSS) to the button.
  select.hidden = true;
  select.tabIndex = -1;
  select.className = "molbio-fuzzy-source-native";
  if (select.id) {
    button.id = `${select.id}-picker`;
    const root = select.getRootNode() as ParentNode;
    for (const label of Array.from(root.querySelectorAll<HTMLLabelElement>("label[for]"))) {
      if (label.htmlFor === select.id) label.htmlFor = button.id;
    }
  }
  const describedBy = select.getAttribute("aria-describedby");
  if (describedBy) button.setAttribute("aria-describedby", describedBy);
  select.insertAdjacentElement("afterend", button);

  let label = options.label;
  const refresh = (): void => {
    const chosen = select.selectedOptions[0];
    const hasValue = Boolean(chosen?.value);
    // An empty option may explain why nothing is chosen (a missing handoff
    // source, say) through `data-source-placeholder`.
    buttonText.textContent = hasValue
      ? chosen.textContent?.trim() || chosen.value
      : chosen?.dataset.sourcePlaceholder ?? options.emptyText ?? "Choose a plasmid note…";
    button.classList.toggle("is-empty", !hasValue);
    button.setAttribute("aria-label", hasValue ? `${label}: ${buttonText.textContent}` : label);
    if (hasValue) button.dataset.fullText = chosen?.dataset.sourcePath ?? buttonText.textContent ?? "";
    else delete button.dataset.fullText;
    button.disabled = select.disabled || fuzzySourceChoicesFromSelect(select).length === 0;
    // A new value under the pointer or focus is measured again; otherwise the mark waits.
    if (hovered || focused) markWholeText();
    else unmarkWholeText();
  };
  select.addEventListener("change", refresh);
  // The full name shows over the button only when it adds something: the
  // visible text is cut short, or the full text (a note path) differs from it.
  // Otherwise the tooltip would repeat the button and cover the label above it.
  // One layout read when the pointer arrives, the button takes focus, or its value
  // changes while it has either; the mark is dropped when it has neither.
  let hovered = false;
  let focused = false;
  let wholeWatch: ResizeObserver | null = null;
  let dropWatchHold: (() => void) | null = null;
  const unmarkWholeText = (): void => {
    wholeWatch?.disconnect();
    wholeWatch = null;
    dropWatchHold?.();
    dropWatchHold = null;
    button.classList.remove("is-text-whole");
  };
  const markWholeText = (): void => {
    unmarkWholeText();
    const cut = buttonText.scrollWidth > buttonText.clientWidth + 1;
    if (cut || button.dataset.fullText !== buttonText.textContent) return;
    button.classList.add("is-text-whole");
    // A dialog that narrows while the mark is on may cut the name: its first
    // narrower size drops the mark (no layout read) and stops watching.
    const Observer = doc.defaultView?.ResizeObserver;
    if (!Observer) return;
    let shownWidth = -1;
    wholeWatch = new Observer((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width ?? 0;
      // A name that has left the document (its dialog closed) or has no width has
      // nothing left to measure: stop at once instead of waiting for a narrower size.
      if (!buttonText.isConnected || width === 0) { unmarkWholeText(); return; }
      if (shownWidth < 0) shownWidth = width;
      else if (width < shownWidth - 0.5) unmarkWholeText();
    });
    wholeWatch.observe(buttonText);
    // The dialog holding this picker stops the watch when it closes, even if it has emptied its content by then.
    dropWatchHold = holdFuzzySourcePickerWatch(button, release);
  };
  const release = (): void => {
    hovered = false;
    focused = false;
    unmarkWholeText();
  };
  registerFuzzySourcePickerRelease(button, release);
  button.addEventListener("pointerenter", () => { hovered = true; markWholeText(); });
  button.addEventListener("pointerleave", () => { hovered = false; if (!focused) unmarkWholeText(); });
  button.addEventListener("focus", () => { focused = true; markWholeText(); });
  button.addEventListener("blur", () => { focused = false; if (!hovered) unmarkWholeText(); });
  const choose = (choice: FuzzySourceChoice): void => {
    if (select.value !== choice.value) {
      select.value = choice.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    button.focus();
  };
  let inlinePanel: HTMLElement | null = null;
  let inlineScope: Scope | undefined;
  let removalObserver: MutationObserver | undefined;
  const dismissOutside = (event: Event): void => {
    const path = event.composedPath();
    if (!path.includes(button) && inlinePanel && !path.includes(inlinePanel)) closeInline();
  };
  const closeInline = (): void => {
    doc.removeEventListener("pointerdown", dismissOutside, true);
    doc.removeEventListener("focusin", dismissOutside, true);
    if (openInlinePicker.get(doc) === closeInline) openInlinePicker.delete(doc);
    if (inlineScope) app.keymap.popScope(inlineScope);
    inlineScope = undefined;
    removalObserver?.disconnect();
    removalObserver = undefined;
    inlinePanel?.remove();
    inlinePanel = null;
    button.setAttribute("aria-expanded", "false");
  };
  button.addEventListener("click", () => {
    if (inlinePanel) { closeInline(); return; }
    options.beforeOpen?.();
    const choices = fuzzySourceChoicesFromSelect(select);
    if (!options.inline) {
      new FuzzySourceModal(app, choices, choose, options.placeholder).open();
      return;
    }
    openInlinePicker.get(doc)?.();
    openInlinePicker.set(doc, closeInline);
    doc.addEventListener("pointerdown", dismissOutside, true);
    doc.addEventListener("focusin", dismissOutside, true);
    const panel = doc.createElement("div");
    panel.className = "molbio-source-picker-inline";
    button.parentElement?.classList.add("molbio-source-picker-row");
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", label);
    inlinePanel = panel;
    button.insertAdjacentElement("afterend", panel);
    button.setAttribute("aria-expanded", "true");
    if (options.scope) {
      // Modal's Escape was registered first; a child scope gets the key first
      // and forwards other keys to the dialog through its parent.
      inlineScope = new Obsidian.Scope(options.scope);
      inlineScope.register([], "Escape", (event) => {
        if (!panel.isConnected || !button.isConnected) { closeInline(); return; }
        // True stops the parent binding without cancelling the IME's key.
        if (event.isComposing || event.keyCode === 229) return true;
        event.preventDefault();
        event.stopPropagation();
        closeInline();
        button.focus();
        return false;
      });
      inlineScope.register(null, null, (event) => {
        if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) return true;
      });
      app.keymap.pushScope(inlineScope);
    }
    // Rebuilding a wizard step or closing its dialog must release its binding.
    removalObserver = new doc.defaultView!.MutationObserver(() => {
      if (!panel.isConnected || !button.isConnected || button.closest("[hidden], .is-hidden")) closeInline();
    });
    removalObserver.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
    const search = doc.createElement("input");
    search.type = "search";
    search.placeholder = options.placeholder ?? "Search plasmid notes…";
    search.setAttribute("aria-label", `Search ${label.toLocaleLowerCase()}`);
    search.className = "molbio-source-picker-search";
    panel.appendChild(search);
    const results = doc.createElement("div");
    results.setAttribute("role", "listbox");
    results.setAttribute("aria-label", label);
    results.className = "molbio-source-picker-results";
    panel.appendChild(results);
    const sourceSearch = new FuzzySourceModal(app, choices, choose, options.placeholder);
    const render = (): void => {
      results.replaceChildren();
      const matches = sourceSearch.getSuggestions(search.value);
      for (const choice of matches) {
        const option = doc.createElement("button");
        option.type = "button";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(choice.item.value === select.value));
        option.className = "molbio-fuzzy-source-picker molbio-source-picker-result";
        option.textContent = `${choice.item.label}${choice.item.note ? ` · ${choice.item.note}` : ""}`;
        option.addEventListener("click", () => { closeInline(); choose(choice.item); });
        results.appendChild(option);
      }
      if (!matches.length) results.textContent = "No matching plasmid notes.";
    };
    search.addEventListener("input", render);
    panel.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) {
        event.stopPropagation();
        return;
      }
      const buttons = Array.from(results.querySelectorAll<HTMLButtonElement>("button"));
      const index = buttons.indexOf(doc.activeElement as HTMLButtonElement);
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation(); closeInline(); button.focus();
      } else if (event.key === "Enter" && event.target === search) {
        event.preventDefault(); event.stopPropagation(); buttons[0]?.click();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault(); event.stopPropagation();
        const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? buttons.length - 1 : index - 1;
        buttons[(next + buttons.length) % buttons.length]?.focus();
      }
    });
    render();
    search.focus();
  });
  refresh();
  const setLabel = (next: string): void => {
    label = next;
    refresh();
  };
  return { refresh, setLabel, release, button };
}
