/**
 * Shared UI utilities.
 */
import { graphemes } from "../util/graphemes";
import { setIcon, setTooltip } from "obsidian";
import { syncDisabledReasonLine } from "./disabled-reason-line";
export { clearObsidianTooltips } from "./tooltip-utils";

interface OverflowLabel {
  text: string;
  middle: boolean;
  width: number;
  clipped: boolean;
}

interface OverflowScheduler {
  add: (el: HTMLElement, text: string, middle: boolean) => void;
}

const overflowSchedulers = new WeakMap<Document, OverflowScheduler>();

function overflowScheduler(doc: Document): OverflowScheduler {
  const existing = overflowSchedulers.get(doc);
  if (existing) return existing;

  const labels = new WeakMap<HTMLElement, OverflowLabel>();
  const pending = new Set<HTMLElement>();
  const view = doc.defaultView;
  const context = doc.createElement("canvas").getContext("2d");
  let scheduled = false;
  const queue = (el: HTMLElement): void => {
    pending.add(el);
    if (scheduled) return;
    scheduled = true;
    const frame = view?.requestAnimationFrame?.bind(view);
    if (frame) frame(flush);
    else view?.setTimeout(flush, 0);
  };
  const ResizeObserverClass = (view as Window & { ResizeObserver?: typeof ResizeObserver } | null)?.ResizeObserver;
  const observer = ResizeObserverClass ? new ResizeObserverClass((entries) => {
    for (const entry of entries) queue(entry.target as HTMLElement);
  }) : null;

  const flush = (): void => {
    scheduled = false;
    const elements = Array.from(pending);
    pending.clear();
    // Complete all layout reads before setTooltip or textContent can dirty layout.
    const widths = elements.map((el) => el.clientWidth);
    const fonts = new Map<string, string>();
    const measured = new Map<string, Map<string, number>>();
    const updates: Array<{ el: HTMLElement; label: OverflowLabel; clipped: boolean; display: string }> = [];
    elements.forEach((el, index) => {
      const label = labels.get(el);
      if (!label || widths[index] === label.width) return;
      label.width = widths[index];
      const width = label.width;
      if (!width) return;
      // One font read per tag and class: elements with no class (a bold title and a
      // monospace value) must not share the font of whichever came first.
      const fontKey = `${el.tagName}:${el.className}`;
      let font = fonts.get(fontKey);
      if (font === undefined) {
        const style = view?.getComputedStyle(el);
        font = style?.font || `${style?.fontStyle ?? "normal"} ${style?.fontWeight ?? "normal"} ${style?.fontSize ?? "10px"} ${style?.fontFamily ?? "sans-serif"}`;
        fonts.set(fontKey, font);
      }
      let cache = measured.get(font);
      if (!cache) {
        cache = new Map();
        measured.set(font, cache);
      }
      const fits = (value: string): boolean => {
        let measuredWidth = cache.get(value);
        if (measuredWidth === undefined) {
          if (context) context.font = font;
          measuredWidth = context ? context.measureText(value).width : value.length * 8;
          cache.set(value, measuredWidth);
        }
        return measuredWidth <= width + 1;
      };
      const clipped = !fits(label.text);
      let display = label.text;
      if (clipped && label.middle) {
        const chars = graphemes(label.text);
        const candidate = (count: number): string => {
          const tail = Math.min(Math.floor(count / 2), 16);
          return `${chars.slice(0, count - tail).join("")}…${tail ? chars.slice(-tail).join("") : ""}`;
        };
        let low = 0;
        let high = chars.length - 1;
        while (low < high) {
          const count = Math.ceil((low + high) / 2);
          if (fits(candidate(count))) low = count;
          else high = count - 1;
        }
        display = candidate(low);
      }
      updates.push({ el, label, clipped, display });
    });
    for (const { el, label, clipped, display } of updates) {
      if (label.middle && el.textContent !== display) el.textContent = display;
      if (clipped !== label.clipped) {
        setTooltip(el, clipped ? label.text : "");
        label.clipped = clipped;
      }
    }
  };

  const scheduler = {
    add(el: HTMLElement, text: string, middle: boolean): void {
      labels.set(el, { text, middle, width: -1, clipped: false });
      observer?.observe(el);
      queue(el);
    },
  };
  overflowSchedulers.set(doc, scheduler);
  return scheduler;
}

/** Keep both ends visible when the rendered name exceeds its available width. */
export function appendMiddleTruncatedName(parent: HTMLElement, name: string): HTMLElement {
  const el = parent.ownerDocument.createElement("span");
  el.className = "molbio-middle-name molbio-dense-label-block";
  el.textContent = name;
  parent.appendChild(el);
  overflowScheduler(el.ownerDocument).add(el, name, true);
  return el;
}

/** Reveal a clipped table value without adding hover chrome to visible text. */
export function addTooltipOnOverflow(el: HTMLElement, text: string): void {
  overflowScheduler(el.ownerDocument).add(el, text, false);
}

/** Add a compact, screen-reader-labelled privacy marker to a row. */
export function appendPrivateNoteBadge(parent: HTMLElement): HTMLElement {
  const badge = parent.ownerDocument.createElement("span");
  badge.className = "molbio-private-badge";
  badge.setAttribute("aria-label", "Private note");
  const icon = parent.ownerDocument.createElement("span");
  icon.className = "molbio-private-badge-icon";
  icon.setAttribute("aria-hidden", "true");
  setIcon(icon, "lock");
  badge.appendChild(icon);
  const label = parent.ownerDocument.createElement("span");
  label.className = "molbio-private-badge-label";
  label.textContent = "Private";
  badge.appendChild(label);
  parent.appendChild(badge);
  return badge;
}

/**
 * Coalesce rapid calls to `fn` into a single invocation per animation frame.
 * Use for `input` handlers that trigger expensive rebuilds — multiple keystrokes
 * within the same frame produce exactly one render.
 */
export function rafDebounce<Args extends unknown[]>(
  fn: (...args: Args) => void,
): (...args: Args) => void {
  let scheduled = false;
  let lastArgs: Args | null = null;
  let fallbackId: number | null = null;
  const flush = () => {
    if (!scheduled) return;
    scheduled = false;
    if (fallbackId !== null) {
      window.clearTimeout(fallbackId);
      fallbackId = null;
    }
    const a = lastArgs;
    lastArgs = null;
    if (a) fn(...a);
  };
  return (...args: Args) => {
    lastArgs = args;
    if (scheduled) return;
    scheduled = true;
    fallbackId = window.setTimeout(flush, 120);
    requestAnimationFrame(flush);
  };
}

export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

export function scrollIntoViewRespectingMotion(
  el: Element | null | undefined,
  options: ScrollIntoViewOptions,
): void {
  if (!el) return;
  el.scrollIntoView({
    ...options,
    behavior: prefersReducedMotion() ? "auto" : options.behavior,
  });
}

let disabledReasonIdSeq = 0;
let tablistIdSeq = 0;
let fieldRowIdSeq = 0;
const listboxNavigationByElement = new WeakMap<HTMLElement, { sync: () => void }>();

export interface AccessibleTab<T extends string> {
  id: T;
  button: HTMLButtonElement;
  panel?: HTMLElement;
}

export interface AccessibleTablistController<T extends string> {
  setActive: (id: T) => void;
}

export function setupAccessibleTablist<T extends string>(
  tablist: HTMLElement,
  tabs: AccessibleTab<T>[],
  opts: {
    activeId: T;
    ariaLabel?: string;
    ariaLabelledBy?: string;
    hiddenClass?: string;
    isNavigable?: (tab: AccessibleTab<T>) => boolean;
    onSelect: (id: T) => void;
  },
): AccessibleTablistController<T> {
  const instanceId = `molbio-tablist-${++tablistIdSeq}`;
  tablist.setAttribute("role", "tablist");
  if (opts.ariaLabelledBy) {
    tablist.removeAttribute("aria-label");
    tablist.setAttribute("aria-labelledby", opts.ariaLabelledBy);
  } else if (opts.ariaLabel) {
    tablist.setAttribute("aria-label", opts.ariaLabel);
  }

  const setActive = (activeId: T): void => {
    const activeTab = tabs.find((tab) => tab.id === activeId);

    // Write the tab controls before changing panel visibility. Hiding a panel
    // can invalidate layout for its whole subtree; changing a later button
    // after that invalidation makes Chromium resolve the layout mid-click.
    for (const tab of tabs) {
      const active = tab.id === activeId;
      if (tab.button.classList.contains("is-active") !== active) {
        tab.button.classList.toggle("is-active", active);
      }
      const selected = active ? "true" : "false";
      if (tab.button.getAttribute("aria-selected") !== selected) {
        tab.button.setAttribute("aria-selected", selected);
      }
      const tabIndex = active ? "0" : "-1";
      if (tab.button.getAttribute("tabindex") !== tabIndex) {
        tab.button.setAttribute("tabindex", tabIndex);
      }
    }

    const hiddenClass = opts.hiddenClass ?? "is-hidden";
    const panels = new Set(tabs.flatMap((tab) => tab.panel ? [tab.panel] : []));
    for (const panel of panels) {
      const panelActive = panel === activeTab?.panel;
      if (panel.classList.contains(hiddenClass) === panelActive) {
        panel.classList.toggle(hiddenClass, !panelActive);
      }
      if (panel.hidden === panelActive) {
        panel.hidden = !panelActive;
      }
    }
    const activePanel = activeTab?.panel;
    if (activePanel && activeTab && activePanel.getAttribute("aria-labelledby") !== activeTab.button.id) {
      activePanel.setAttribute("aria-labelledby", activeTab.button.id);
    }
  };

  const getNavigableTabs = (): AccessibleTab<T>[] => {
    const tabsByButton = new Map(tabs.map((tab) => [tab.button, tab]));
    return Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .flatMap((button) => {
        const tab = tabsByButton.get(button);
        if (!tab || button.hidden || button.style.display === "none") return [];
        if (opts.isNavigable?.(tab) === false) return [];
        return [tab];
      });
  };

  tabs.forEach((tab, idx) => {
    const tabId = tab.button.id || `${instanceId}-tab-${idx + 1}`;
    tab.button.id = tabId;
    tab.button.type = "button";
    tab.button.setAttribute("role", "tab");
    if (tab.panel) {
      const panelId = tab.panel.id || `${instanceId}-panel-${idx + 1}`;
      tab.panel.id = panelId;
      tab.panel.setAttribute("role", "tabpanel");
      tab.panel.setAttribute("aria-labelledby", tabId);
      tab.button.setAttribute("aria-controls", panelId);
    }
    tab.button.addEventListener("click", () => opts.onSelect(tab.id));
    tab.button.addEventListener("keydown", (ev: KeyboardEvent) => {
      const key = ev.key;
      if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(key)) return;
      ev.preventDefault();
      const navigableTabs = getNavigableTabs();
      if (navigableTabs.length === 0) return;
      const currentIdx = navigableTabs.findIndex((entry) => entry.button === ev.currentTarget);
      if (currentIdx < 0) return;
      const nextIdx = key === "Home"
        ? 0
        : key === "End"
          ? navigableTabs.length - 1
          : key === "ArrowRight" || key === "ArrowDown"
            ? (currentIdx + 1) % navigableTabs.length
            : (currentIdx - 1 + navigableTabs.length) % navigableTabs.length;
      const next = navigableTabs[nextIdx];
      next.button.focus();
      setActive(next.id);
      opts.onSelect(next.id);
    });
  });

  setActive(opts.activeId);
  return { setActive };
}

// ────────────────────────────────────────────────────────────────────────────
// Wizard step strip (manual-activation tab pattern)
// ────────────────────────────────────────────────────────────────────────────

export interface WizardStepStripController {
  update: (activeIndex: number, unlockedThrough?: number) => void;
}

/**
 * Wire up ARIA and keyboard navigation for a linear wizard step indicator bar.
 *
 * Container gets role="tablist". Each button gets role="tab", aria-selected,
 * and a roving tabindex. Arrow keys move focus between steps; Enter/Space
 * activates any step reached so far by calling onNavigate.
 */
export function setupWizardStepStrip(
  container: HTMLElement,
  stepEls: HTMLButtonElement[],
  opts: {
    ariaLabel: string;
    initialActiveIndex: number;
    onNavigate: (index: number) => void;
  },
): WizardStepStripController {
  container.setAttribute("role", "tablist");
  container.setAttribute("aria-label", opts.ariaLabel);

  let activeIndex = opts.initialActiveIndex;

  let maxUnlockedStep = activeIndex;
  const update = (newActiveIndex: number, unlockedThrough = Math.max(maxUnlockedStep, newActiveIndex)): void => {
    activeIndex = newActiveIndex;
    maxUnlockedStep = unlockedThrough;
    stepEls.forEach((el, i) => {
      const isActive = i === activeIndex;
      const isCompleted = i < activeIndex;
      el.toggleClass("is-active", isActive);
      el.toggleClass("is-completed", isCompleted);
      el.setAttribute("aria-selected", isActive ? "true" : "false");
      if (isActive) {
        el.setAttribute("aria-current", "step");
      } else {
        el.removeAttribute("aria-current");
      }
      el.setAttribute("tabindex", isActive ? "0" : "-1");
      if (i > maxUnlockedStep) {
        const blockedReason = "Complete the current step before opening this step.";
        el.setAttribute("aria-disabled", "true");
        el.setAttribute("aria-description", blockedReason);
        el.setAttribute("data-disabled-reason", blockedReason);
      } else {
        el.removeAttribute("aria-disabled");
        el.removeAttribute("aria-description");
        el.removeAttribute("data-disabled-reason");
      }
    });
  };

  stepEls.forEach((el, i) => {
    el.setAttribute("role", "tab");

    el.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(ev.key)) {
        ev.preventDefault();
        const focusedIdx = stepEls.findIndex((s) => s === document.activeElement);
        const safeIdx = focusedIdx >= 0 ? focusedIdx : i;
        const nextIdx =
          ev.key === "Home" ? 0
          : ev.key === "End" ? stepEls.length - 1
          : ev.key === "ArrowRight" ? (safeIdx + 1) % stepEls.length
          : (safeIdx - 1 + stepEls.length) % stepEls.length;
        stepEls[nextIdx].focus();
        return;
      }
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (i <= maxUnlockedStep) opts.onNavigate(i);
      }
    });

    el.addEventListener("click", () => {
      if (i <= maxUnlockedStep) opts.onNavigate(i);
    });
  });

  update(opts.initialActiveIndex);
  return { update };
}

export function setupRovingListboxNavigation(
  listbox: HTMLElement,
  opts: {
    optionSelector?: string;
  } = {},
): void {
  const optionSelector = opts.optionSelector ?? '[role="option"]';
  const existing = listboxNavigationByElement.get(listbox);
  if (existing) {
    existing.sync();
    return;
  }
  // Snapshot once per event, including hidden options whose tab stops
  // still need clearing. Focus may change the list, so never keep it across events.
  const readOptions = () => {
    const all = Array.from(listbox.querySelectorAll<HTMLElement>(optionSelector))
      .filter((option) => option.getAttribute("aria-disabled") !== "true");
    return { all, visible: all.filter((option) => !option.hidden && option.style.display !== "none") };
  };

  const syncTabStops = (active: HTMLElement | null = null, { all, visible: options } = readOptions()): void => {
    const focused = document.activeElement;
    const activeOption = active && options.includes(active)
      ? active
      : options.find((option) => option === focused)
        ?? options.find((option) => option.getAttribute("tabindex") === "0")
        ?? options[0];
    for (const option of all) {
      const value = option === activeOption ? "0" : "-1";
      if (option.getAttribute("tabindex") !== value) option.setAttribute("tabindex", value);
    }
  };

  syncTabStops();
  listboxNavigationByElement.set(listbox, { sync: syncTabStops });

  listbox.addEventListener("keydown", (ev: KeyboardEvent) => {
    const key = ev.key;
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(key)) return;
    const target = ev.target instanceof HTMLElement
      ? ev.target.closest<HTMLElement>(optionSelector)
      : null;
    if (!target || !listbox.contains(target) || target.getAttribute("aria-disabled") === "true") return;
    const snapshot = readOptions();
    const options = snapshot.visible;
    if (options.length === 0) return;
    const currentIdx = Math.max(0, options.indexOf(target));
    const nextIdx = key === "Home"
      ? 0
      : key === "End"
        ? options.length - 1
        : key === "ArrowRight" || key === "ArrowDown"
          ? (currentIdx + 1) % options.length
          : (currentIdx - 1 + options.length) % options.length;
    ev.preventDefault();
    ev.stopPropagation();
    const next = options[nextIdx];
    syncTabStops(next, snapshot);
    next.focus();
  });

  listbox.addEventListener("focusin", (ev: FocusEvent) => {
    const target = ev.target instanceof HTMLElement
      ? ev.target.closest<HTMLElement>(optionSelector)
      : null;
    if (target && listbox.contains(target) && target.getAttribute("aria-disabled") !== "true") {
      syncTabStops(target);
    }
  });
}

export function createLabeledFieldRow<T extends HTMLElement>(
  parent: HTMLElement,
  opts: {
    label: string;
    rowCls: string;
    labelCls?: string;
    control: (row: HTMLElement, inputId: string) => T;
  },
): { row: HTMLElement; label: HTMLLabelElement; control: T } {
  const row = parent.createDiv({ cls: opts.rowCls });
  const inputId = `molbio-field-${++fieldRowIdSeq}`;
  const label = row.createEl("label", {
    text: opts.label,
    cls: opts.labelCls,
    attr: { for: inputId },
  });
  const control = opts.control(row, inputId);
  control.id = control.id || inputId;
  return { row, label, control };
}

/**
 * Canonical helper for primary / secondary / destructive action buttons in
 * molbio modals. Always emits the `molbio-action-btn` class so the radius +
 * focus-ring tokens land consistently across every modal footer and toolbar.
 *
 * The helper layers Obsidian's stock `mod-cta` / `mod-danger` modifiers on
 * top of `molbio-action-btn` so the button still inherits the platform's
 * accent colors.
 *
 * Don't use it when the button has truly bespoke behavior the helper
 * doesn't model — e.g. icon-only chips that already use a dedicated
 * `.molbio-*-icon-btn` style. For those, keep the existing class.
 *
 * @param opts.cta     true → primary call-to-action (Obsidian `mod-cta`).
 * @param opts.danger  true → destructive (Obsidian `mod-danger`).
 * @param opts.cls     Extra class(es) for layout / scoping (space-separated).
 * @returns the freshly created button element so callers can attach
 *          `aria-*` attributes, swap labels, or pass it to
 *          {@link setButtonDisabledReason}.
 */
export function createActionButton(
  parent: HTMLElement,
  opts: {
    text: string;
    cls?: string;
    cta?: boolean;
    danger?: boolean;
    disabled?: boolean;
    onClick: (ev: MouseEvent) => void;
  },
): HTMLButtonElement {
  const btn = parent.createEl("button", {
    text: opts.text,
    cls: `molbio-action-btn${opts.cta ? " mod-cta" : ""}${opts.danger ? " mod-danger" : ""}${opts.cls ? ` ${opts.cls}` : ""}`,
    attr: { type: "button" },
  });
  if (opts.disabled) btn.disabled = true;
  btn.addEventListener("click", opts.onClick);
  return btn;
}

/**
 * Dress up a raw `<input type="file">` with a plugin-family trigger
 * button + a muted filename readout, instead of leaving the unstyled native
 * "Choose File | No file chosen" control on screen. The input itself stays
 * in the DOM for file-picking behavior and the caller's `change` handling.
 * The visible button is the keyboard and accessibility control. It reuses
 * plain button chrome (no `.molbio-action-btn`
 * accent), matching the modal's own secondary Cancel button, and forwards
 * clicks to the hidden input.
 *
 * Shared by the GenBank / FASTA / AB1 import modals.
 *
 * @param parent     Row element to append the trigger button + filename span into.
 * @param fileInput  The already-created file input (append it to `parent` first).
 * @param opts.buttonText  Trigger button label. Defaults to "Choose file…".
 * @param opts.emptyText   Filename readout shown before a file is chosen.
 * @returns the filename span, in case a caller wants to set it explicitly
 *          (e.g. after a programmatic reset).
 */
export function renderFilePickerTrigger(
  parent: HTMLElement,
  fileInput: HTMLInputElement,
  opts: { buttonText?: string; emptyText?: string } = {},
): HTMLSpanElement {
  fileInput.classList.add("molbio-file-picker-input");
  fileInput.tabIndex = -1;
  fileInput.setAttribute("aria-hidden", "true");

  const triggerBtn = parent.createEl("button", {
    cls: "molbio-file-picker-trigger",
    text: opts.buttonText ?? "Choose file…",
    attr: { type: "button" },
  });
  triggerBtn.addEventListener("click", () => fileInput.click());
  triggerBtn.focus();

  const emptyText = opts.emptyText ?? "No file chosen";
  const filenameEl = parent.createSpan({
    cls: "molbio-file-picker-filename",
    text: emptyText,
  });
  fileInput.addEventListener("change", () => {
    filenameEl.setText(fileInput.files?.[0]?.name ?? emptyText);
  });

  return filenameEl;
}

/** A note or Workbench map without bases offers its own Add sequence action. */
export function drawPlasmidSetupCard(el: HTMLElement, onAdd: () => void, mode: "no-map" | "length-only" = "no-map"): void {
  el.empty();
  const card = el.createDiv({ cls: "molbio-plasmid-setup-card", attr: { role: "group", "aria-label": "Plasmid map" } });
  card.createSpan({
    cls: "molbio-plasmid-setup-card-text",
    text: mode === "length-only"
      ? "This map has no stored bases. Add a sequence to enable the sequence view."
      : "This plasmid has no sequence yet. Add it to draw the map here.",
  });
  const button = card.createEl("button", { cls: "mod-cta", text: "Add sequence…", attr: { type: "button" } });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onAdd();
  });
}

/**
 * Canonical empty-state block shared across modals, panels, and views.
 *
 * Emits the established `molbio-modal-empty-state` quartet
 * (`-title` / `-desc` / `-actions`) so every "nothing here" surface gets the
 * same centered layout, spacing, and muted-title hierarchy instead of each call
 * site hand-rolling the four elements.
 *
 * Wording convention: sentence case, terminal period, lead
 * with the absent noun, no "yet" / exclamations. Keep `title` short and let
 * `desc` carry the next action.
 *
 * @param opts.icon     Optional lucide icon name rendered above the title.
 * @param opts.iconCls  Class for the icon well — defaults to the canonical
 *                      `molbio-modal-empty-state-icon`. Pass a bespoke class to
 *                      preserve an existing site's scoped icon styling.
 * @param opts.title    Required headline (e.g. "No primers.").
 * @param opts.desc     Optional supporting line / next action.
 * @param opts.cls      Extra class(es) for the container (layout / scoping).
 * @param opts.actions  Optional builder for the CTA row; the row is only created
 *                      when this is provided.
 * @returns the container plus the actions row (null when no `actions` given).
 */
export function renderEmptyState(
  parent: HTMLElement,
  opts: {
    icon?: string;
    iconCls?: string;
    title: string;
    desc?: string;
    cls?: string;
    actions?: (row: HTMLElement) => void;
  },
): { container: HTMLElement; actionsRow: HTMLElement | null } {
  const container = parent.createDiv({
    cls: `molbio-modal-empty-state${opts.cls ? ` ${opts.cls}` : ""}`,
  });
  if (opts.icon) {
    const iconEl = container.createDiv({
      cls: opts.iconCls ?? "molbio-modal-empty-state-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconEl, opts.icon);
  }
  container.createEl("p", { text: opts.title, cls: "molbio-modal-empty-state-title" });
  if (opts.desc) {
    container.createEl("p", { text: opts.desc, cls: "molbio-modal-empty-state-desc" });
  }
  let actionsRow: HTMLElement | null = null;
  if (opts.actions) {
    actionsRow = container.createDiv({ cls: "molbio-modal-empty-state-actions" });
    opts.actions(actionsRow);
  }
  return { container, actionsRow };
}

/**
 * Toggle a workflow action while keeping the disabled state explainable.
 * The inline status remains visible and `aria-describedby` links AT users to
 * the same message without creating native hover popups.
 */
export function setButtonDisabledReason(
  btn: HTMLButtonElement | null | undefined,
  disabled: boolean,
  reason: string,
  describedByEl?: HTMLElement | null,
): void {
  if (!btn) return;
  btn.disabled = disabled;
  if (disabled) {
    btn.setAttribute("aria-disabled", "true");
    btn.setAttribute("aria-description", reason);
    btn.setAttribute("data-disabled-reason", reason);
    if (describedByEl) {
      if (!describedByEl.id) {
        disabledReasonIdSeq += 1;
        describedByEl.id = `molbio-disabled-reason-${disabledReasonIdSeq}`;
      }
      btn.setAttribute("aria-describedby", describedByEl.id);
    }
  } else {
    btn.removeAttribute("aria-disabled");
    btn.removeAttribute("aria-description");
    btn.removeAttribute("data-disabled-reason");
    btn.removeAttribute("aria-describedby");
  }
  syncDisabledReasonLine(btn);
}

export function setInlineStatus(
  el: HTMLElement | null | undefined,
  message: string,
  opts: {
    error?: boolean;
    assertive?: boolean;
  } = {},
): void {
  if (!el) return;
  el.setText(message);
  el.toggleClass("molbio-inline-error", opts.error === true);
  el.toggleClass("molbio-inline-status", opts.error !== true);
  el.setAttribute("role", opts.error ? "alert" : "status");
  el.setAttribute("aria-live", opts.assertive || opts.error ? "assertive" : "polite");
}

/**
 * Controller returned by {@link showLoadingOverlay}. The interface is
 * intentionally narrow — modals only ever need to swap the progress text
 * mid-pipeline and dismiss the overlay when work completes.
 */
export interface LoadingController {
  /**
   * Update the displayed progress text. Safe to call before the debounce
   * timer expires — the eventual DOM render will pick up the latest text
   * without flashing intermediate values.
   */
  update(text: string): void;
  /**
   * Hide the spinner. Cancels the show timer if it has not yet fired so
   * sub-debounce operations never insert any DOM at all.
   */
  hide(): void;
}

export interface ShowLoadingOverlayOptions {
  /** Initial label. Defaults to "Loading…". */
  text?: string;
  /**
   * Debounce window before the spinner is inserted. Sub-debounce operations
   * never insert DOM, eliminating one-frame spinner flashes on cached or
   * local data. Defaults to 150.
   */
  debounceMs?: number;
}

/**
 * Canonical loading overlay used by every async modal pipeline.
 *
 * Returns a {@link LoadingController} so the same overlay element can have
 * its label updated as the pipeline progresses (e.g. "Resolving taxa…" →
 * "Fetching N lineages…" → "Building tree…") without removing and
 * reinserting DOM, which would visibly flicker.
 *
 * The spinner respects `prefers-reduced-motion`: the global rule in
 * styles.css clamps `animation-duration` to 0.01ms for any element under a
 * `molbio-*` ancestor, so the spinner falls back to a static ring when the
 * user has reduced motion enabled.
 */
export function showLoadingOverlay(
  parent: HTMLElement,
  opts: ShowLoadingOverlayOptions = {},
): LoadingController {
  const debounceMs = opts.debounceMs ?? 150;
  let currentText = opts.text ?? "Loading…";
  let element: HTMLElement | null = null;
  let textEl: HTMLElement | null = null;
  let cancelled = false;

  const insert = (): void => {
    if (cancelled || element) return;
    const el = parent.createDiv({
      cls: "molbio-loading-indicator",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });
    el.createSpan({ cls: "molbio-loading-spinner" });
    textEl = el.createSpan({ text: currentText, cls: "molbio-loading-text" });
    element = el;
  };

  const timer = window.setTimeout(insert, Math.max(0, debounceMs));

  return {
    update(text: string): void {
      currentText = text;
      // If the spinner has already rendered, swap the label in-place — no
      // DOM removal so screen readers and the visual layout stay stable.
      if (textEl) textEl.setText(text);
    },
    hide(): void {
      cancelled = true;
      window.clearTimeout(timer);
      if (element) {
        element.remove();
        element = null;
        textEl = null;
      }
    },
  };
}

/**
 * Show a loading indicator inside a container.
 * Returns a cleanup function that removes the indicator.
 *
 * Thin wrapper around {@link showLoadingOverlay} for callers that only need
 * a cleanup function. Callers that need progress updates should use
 * `showLoadingOverlay()` directly so they can call `.update(text)` without
 * tearing the spinner down.
 *
 * The spinner is debounced by 150ms so sub-150ms operations don't flash a
 * one-frame spinner that immediately disappears (visible flicker on cached
 * or local data). If the cleanup is called before the debounce fires, no
 * DOM is ever inserted.
 */
export function showLoading(
  parent: HTMLElement,
  message = "Loading…",
): () => void {
  const controller = showLoadingOverlay(parent, { text: message });
  return () => controller.hide();
}

/**
 * Show an inline error message.
 * Returns a cleanup function that removes the error.
 */
export function showError(
  parent: HTMLElement,
  message: string,
): () => void {
  const el = parent.createDiv({
    cls: "molbio-inline-error",
    attr: { role: "alert", "aria-live": "assertive" },
  });
  el.createSpan({ text: message });
  return () => el.remove();
}

/**
 * Best-effort detection of macOS for keyboard-shortcut display. Used only
 * to render "⌘" vs "Ctrl" in passive UI hints — the registered Obsidian
 * scope shortcut (or `Mod` modifier) handles the actual cross-platform
 * binding under the hood.
 */
export function isMacPlatform(): boolean {
  try {
    const nav = (typeof navigator !== "undefined" ? navigator : null) as
      | { platform?: string; userAgent?: string }
      | null;
    if (!nav) return false;
    const platform = (nav.platform ?? "").toLowerCase();
    if (platform.includes("mac")) return true;
    const ua = (nav.userAgent ?? "").toLowerCase();
    return /mac|iphone|ipad|ipod/.test(ua);
  } catch {
    return false;
  }
}

/**
 * Returns the platform-appropriate glyph for the primary modifier key —
 * "⌘" on macOS / iOS, "Ctrl" elsewhere. Use in passive UI hints (kbd chips,
 * tooltips, help text) where you want to mirror what the user actually sees
 * on their keyboard.
 */
export function modKeyGlyph(): string {
  return isMacPlatform() ? "⌘" : "Ctrl";
}

/**
 * Options for {@link attachLongPressHandler}.
 *
 * - `delayMs`        — how long the touch must remain stationary before the
 *                      handler fires. Defaults to 500ms, which matches the
 *                      iOS / Android system long-press threshold so the
 *                      gesture feels native.
 * - `moveThresholdPx`— if the pointer drifts more than this many pixels
 *                      from its starting position the long-press is
 *                      cancelled, deferring to the page's scroll / drag
 *                      gestures. Defaults to 8px, matching the platform
 *                      tap-slop conventions.
 */
export interface LongPressOptions {
  delayMs?: number;
  moveThresholdPx?: number;
}

/**
 * Attach a touch-only long-press handler to `el`. Provides a fingertip
 * equivalent of the `contextmenu` event for views that rely on right-click
 * to expose secondary actions (feature menus, plasmid context menus,
 * etc.).
 *
 * The handler only fires for `pointerType === "touch"`. Mouse / pen long-
 * holds are intentionally ignored so the existing `contextmenu` listener
 * still owns desktop right-click without competing with this fallback.
 *
 * Cancellation rules:
 *   - the pointer drifts more than `moveThresholdPx` (treated as a scroll)
 *   - the pointer lifts before `delayMs` (treated as a tap)
 *   - the pointer is cancelled by the system (e.g. gesture interruption)
 *
 * The returned function detaches every listener and clears any pending
 * timer — call it from your view's teardown / `onunload` so the long-press
 * doesn't fire against a detached element.
 *
 * Example wiring (callers attach this alongside their existing
 * `contextmenu` listener so the same right-click menu is reachable on
 * touch):
 *
 * ```ts
 * const detach = attachLongPressHandler(rowEl, (ev) => {
 *   openContextMenu(ev.clientX, ev.clientY, item);
 * });
 * this.register(detach);
 * ```
 */
export function attachLongPressHandler(
  el: HTMLElement,
  handler: (ev: PointerEvent) => void,
  options: LongPressOptions = {},
): () => void {
  const delay = options.delayMs ?? 500;
  const moveThreshold = options.moveThresholdPx ?? 8;
  let timer: number | null = null;
  let startX = 0;
  let startY = 0;

  const clearTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const onPointerDown = (ev: PointerEvent): void => {
    if (ev.pointerType !== "touch") return;
    startX = ev.clientX;
    startY = ev.clientY;
    clearTimer();
    timer = window.setTimeout(() => {
      timer = null;
      handler(ev);
    }, delay);
  };

  const onPointerMove = (ev: PointerEvent): void => {
    if (timer === null) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (Math.hypot(dx, dy) > moveThreshold) {
      clearTimer();
    }
  };

  const onPointerUp = (): void => {
    clearTimer();
  };

  el.addEventListener("pointerdown", onPointerDown);
  el.addEventListener("pointermove", onPointerMove);
  el.addEventListener("pointerup", onPointerUp);
  el.addEventListener("pointercancel", onPointerUp);

  return () => {
    el.removeEventListener("pointerdown", onPointerDown);
    el.removeEventListener("pointermove", onPointerMove);
    el.removeEventListener("pointerup", onPointerUp);
    el.removeEventListener("pointercancel", onPointerUp);
    clearTimer();
  };
}
