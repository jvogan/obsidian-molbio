import type { Feature } from "../plasmid/types";
import type { SchemeVisual } from "./scheme-visual";

interface Interval { index: number; start: number; end: number; spanLength: number }
export interface SchemeSequenceOptions {
  /** Keep input array order so indices match assembly parts (skip start-coordinate sorting). */
  preserveOrder?: boolean;
  /** Custom informational note shown above labels when unlinked or contextualized. */
  note?: string;
  /** Whether the collapsible sequence drawer starts open (default true). */
  initiallyOpen?: boolean;
}
export interface MountedSchemeSequence {
  root: HTMLDetailsElement;
  destroy: () => void;
}
let headingId = 0;
const fmt = (n: number) => n.toLocaleString();

/** A small window on the saved or live-assembled string. Use only coordinates
 * on this sequence, never source-note ranges or schematic display widths. */
export function mountSchemeSequence(
  visual: SchemeVisual,
  name: string,
  sequence: string,
  features: readonly (Pick<Feature, "name" | "start" | "end"> & { color?: string })[],
  linked: boolean,
  options?: SchemeSequenceOptions,
): MountedSchemeSequence | undefined {
  if (!sequence.length) return undefined;
  const doc = visual.root.ownerDocument;
  const create = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, suffix: string, text?: string) => {
    const el = doc.createElement(tag);
    el.className = "molbio-scheme-" + suffix;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  const sorted = options?.preserveOrder ? [...features] : [...features].sort((a, b) => a.start - b.start);
  // Features keep the colour they carry (the one they have on the map), not one chosen by position in this sorted list.
  const colorize = (el: HTMLElement, sortedIndex: number) => {
    const color = options?.preserveOrder ? undefined : sorted[sortedIndex].color;
    if (color) el.style.setProperty("--scheme-color", color);
  };
  const spans: Interval[] = [];
  const names = new Set<string>(), repeated = new Set<string>();
  for (const feature of sorted) {
    if (names.has(feature.name)) repeated.add(feature.name);
    names.add(feature.name);
  }
  sorted.forEach(({ start, end }, index) => {
    if (![start, end].every(n => Number.isInteger(n) && n >= 1 && n <= sequence.length)) return;
    const spanLength = start <= end ? (end - start + 1) : (sequence.length - start + 1 + end);
    if (start <= end) spans.push({ start: start - 1, end, index, spanLength });
    else spans.push({ start: start - 1, end: sequence.length, index, spanLength }, { start: 0, end, index, spanLength });
  });
  const root = create(visual.root, "details", "sequence");
  root.open = options?.initiallyOpen ?? true;
  const heading = create(root, "summary", "seq-heading");
  create(heading, "span", "seq-name", "Sequence");
  const range = create(heading, "span", "seq-range", fmt(sequence.length) + " bp");
  const head = create(root, "div", "seq-header");
  create(head, "span", "seq-id", ">" + name);
  const go = create(head, "div", "seq-go");
  const diagram = create(go, "button", "jump-diagram", "Diagram ↑");
  diagram.type = "button";
  diagram.addEventListener("click", () => visual.focusDiagram());
  const label = create(go, "label", "seq-field", "Go to");
  const input = create(label, "input", "seq-position");
  input.type = "text";
  input.inputMode = "numeric";
  input.placeholder = "Base";
  input.autocomplete = "off";
  const jump = create(go, "button", "seq-submit", "Go");
  jump.type = "button";
  if (options?.note) create(root, "div", "seq-note", options.note);
  else if (!linked) create(root, "div", "seq-note", "Labels use the saved features. Part positions aren’t recorded on this sequence.");
  const labels = create(root, "div", "seq-labels");
  const pane = create(root, "div", "seq-pane");
  pane.tabIndex = 0;
  pane.setAttribute("role", "region");
  heading.id = "molbio-sequence-" + (++headingId);
  pane.setAttribute("aria-labelledby", heading.id);
  const measure = create(pane, "span", "seq-measure", "0000000000");
  measure.setAttribute("aria-hidden", "true");
  const sheet = create(pane, "div", "seq-sheet");
  const lines = create(sheet, "div", "seq-lines");
  const initialSel = linked ? visual.currentSelection : undefined;
  const initialIndex = initialSel?.type === "item" && spans.some(s => s.index === initialSel.index)
    ? initialSel.index
    : (linked && sorted.length ? 0 : -1);
  let columns = 60, height = 24, selected = initialIndex;
  const initialSpan = initialIndex >= 0 ? spans.find(s => s.index === initialIndex) : undefined;
  let anchor = initialSpan ? initialSpan.start : 0, marker = -1, lastKey = "", labelKey = "", rowKey = "";
  const digits = Math.max(4, String(sequence.length).length);
  root.style.setProperty("--scheme-digits", digits + "ch");
  const rowOf = (offset: number) => Math.floor(offset / columns);
  let expectedScroll: number | undefined;
  function scrollToAnchor() {
    pane.scrollTop = rowOf(anchor) * height;
    // Browser clamping at the final row must not replace the user's anchor.
    expectedScroll = pane.scrollTop;
  }

  /** Deduplicated overlapping intervals at a base, ordered narrowest-first so nested annotations are directly targetable. */
  function orderedMatches(candidates: readonly Interval[]): Interval[] {
    const unique = new Map<number, Interval>();
    for (const s of candidates) {
      if (!unique.has(s.index)) unique.set(s.index, s);
    }
    return [...unique.values()].sort((a, b) => a.spanLength - b.spanLength || a.index - b.index);
  }

  function choose(index: number, scroll: boolean) {
    selected = index;
    marker = -1;
    if (scroll) {
      const feature = sorted[index];
      if (feature) {
        anchor = Math.max(0, Math.min(sequence.length - 1, feature.start - 1));
        if (!root.open) range.textContent = feature.name + " · " + fmt(feature.start) + "–" + fmt(feature.end);
        else scrollToAnchor();
      }
    }
    paint();
  }
  function paint() {
    if (!root.open) return;
    // A half-pixel line height can leave a sliver of a neighboring row
    // after scrollTop rounds to a whole pixel. Exclude it from the range.
    const first = Math.max(0, Math.floor((pane.scrollTop + 1) / height));
    const limit = Math.ceil((pane.scrollTop + (pane.clientHeight || height * 6) - 1) / height);
    const key = [first, limit, columns, height, selected, marker].join("/");
    if (key === lastKey) return;
    lastKey = key;
    const start = Math.max(0, first - 2) * columns;
    const end = Math.min(sequence.length, (limit + 2) * columns);
    const visibleStart = Math.min(sequence.length, first * columns + 1);
    const visibleEnd = Math.min(sequence.length, limit * columns);
    range.textContent = fmt(visibleStart) + "–" + fmt(visibleEnd) + " of " + fmt(sequence.length) + " bp";
    const relevant = spans.filter(s => s.start < end && s.end > start);
    const shown = new Set<number>();
    if (selected >= 0 && sorted[selected]) shown.add(selected);
    for (const s of relevant) if (s.end > first * columns && s.start < visibleEnd) shown.add(s.index);
    const nextKey = selected + "/" + [...shown].join(",");
    if (labelKey !== nextKey) {
      const focused = labels.contains(doc.activeElement) ? (doc.activeElement as HTMLElement).dataset.feature : null;
      labelKey = nextKey;
      labels.replaceChildren();
      for (const i of shown) {
        const feature = sorted[i];
        const description = feature.name + " · " + fmt(feature.start) + "–" + fmt(feature.end);
        const el = create(labels, "button", "seq-tag", repeated.has(feature.name) ? description : feature.name);
        el.setAttribute("aria-label", description);
        el.type = "button";
        el.dataset.feature = String(i);
        el.dataset.tint = String(i % 8);
        colorize(el, i);
        el.setAttribute("aria-pressed", String(i === selected));
        el.addEventListener("click", () => {
          choose(i, true);
          if (linked) visual.showItem(i);
        });
        if (focused === String(i)) el.focus({ preventScroll: true });
      }
      labels.hidden = shown.size === 0;
    }

    // Keep selected text nodes mounted while scrolling. Replacing the whole
    // window would collapse the browser selection even on a one-row scroll.
    const layout = [columns, height, selected, marker].join("/");
    if (rowKey !== layout) {
      lines.replaceChildren();
      rowKey = layout;
    }
    const selection = doc.getSelection();
    const activeRange = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    for (const row of Array.from(lines.children)) {
      const offset = Number((row as HTMLElement).dataset.offset);
      if (offset >= start && offset < end) continue;
      if (activeRange?.intersectsNode(row)) continue;
      row.remove();
    }
    let nextRow = lines.firstElementChild as HTMLElement | null;
    while (nextRow && Number(nextRow.dataset.offset) < start) nextRow = nextRow.nextElementSibling as HTMLElement | null;
    const cuts = [start, end, ...relevant.flatMap(s => [s.start, s.end])];
    if (marker >= start && marker < end) cuts.push(marker, marker + 1);
    const boundaries = [...new Set(cuts.filter(n => n >= start && n <= end))].sort((a, b) => a - b);
    let next = 1;
    for (let pos = start; pos < end; pos += columns) {
      if (nextRow && Number(nextRow.dataset.offset) === pos) {
        nextRow = nextRow.nextElementSibling as HTMLElement | null;
        continue;
      }
      const row = doc.createElement("div");
      row.className = "molbio-scheme-seq-line";
      row.dataset.offset = String(pos);
      row.style.top = rowOf(pos) * height + "px";
      lines.insertBefore(row, nextRow);
      const address = create(row, "span", "seq-address", String(pos + 1));
      address.setAttribute("aria-hidden", "true");
      const text = create(row, "span", "seq-text");
      const rowEnd = Math.min(end, pos + columns);
      for (let i = pos; i < rowEnd;) {
        while (boundaries[next] <= i) next++;
        const stop = Math.min(rowEnd, boundaries[next]);
        const part = create(text, "span", "seq-run", sequence.slice(i, stop));
        const matches = orderedMatches(relevant.filter(s => s.start <= i && i < s.end));
        const hit = matches.find(s => s.index === selected) ?? matches[0];
        if (hit) {
          part.dataset.tint = String(hit.index % 8);
          colorize(part, hit.index);
          part.classList.toggle("is-current", hit.index === selected);
          part.addEventListener("click", () => {
            if (doc.getSelection()?.isCollapsed === false) return;
            const currentPos = matches.findIndex(s => s.index === selected);
            const target = currentPos >= 0 && matches.length > 1
              ? matches[(currentPos + 1) % matches.length]
              : matches[0];
            choose(target.index, false);
            if (linked) visual.showItem(target.index);
          });
        }
        if (marker === i) part.classList.add("is-position");
        i = stop;
      }
    }
  }

  function size() {
    if (!root.open || !pane.clientWidth) return;
    const rect = measure.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const width = Math.max(1, Math.floor((pane.clientWidth - 34) / (rect.width / 10)) - digits);
    const count = width < 10 ? width : Math.floor(width / 10) * 10;
    const nextHeight = rect.height;
    if (columns !== count || height !== nextHeight || !sheet.style.height) {
      columns = count;
      height = nextHeight;
      sheet.style.height = Math.ceil(sequence.length / columns) * height + "px";
      scrollToAnchor();
    }
    paint();
  }
  const goTo = () => {
    const value = input.value.trim();
    const target = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value) ? Number(value.replaceAll(",", "")) : NaN;
    if (!Number.isInteger(target) || target < 1 || target > sequence.length) {
      input.setCustomValidity("Enter a base from 1 to " + fmt(sequence.length) + ".");
      input.reportValidity();
      return;
    }
    input.setCustomValidity("");
    input.value = "";
    anchor = marker = target - 1;
    const matches = orderedMatches(spans.filter(s => s.start <= anchor && anchor < s.end));
    const hit = matches.find(s => s.index === selected) ?? matches[0];
    selected = hit?.index ?? -1;
    if (linked) {
      if (hit) visual.showItem(selected);
      else visual.showUnlabeledPosition(target);
    }
    scrollToAnchor();
    paint();
  };
  jump.addEventListener("click", goTo);
  input.addEventListener("input", () => input.setCustomValidity(""));
  input.addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    goTo();
  });
  pane.addEventListener("scroll", () => {
    if (expectedScroll !== pane.scrollTop) anchor = Math.max(0, Math.floor((pane.scrollTop + 1) / height)) * columns;
    expectedScroll = undefined;
    paint();
  });
  root.addEventListener("toggle", () => {
    if (!root.open) {
      const i = selected >= 0 ? sorted[selected] : undefined;
      range.textContent = marker >= 0 ? "Base " + fmt(marker + 1) + " · " + (i?.name ?? "No feature")
        : i ? i.name + " · " + fmt(i.start) + "–" + fmt(i.end) : fmt(sequence.length) + " bp";
      return;
    }
    size();
    scrollToAnchor();
    lastKey = "";
    paint();
  });
  const Observer = doc.defaultView?.ResizeObserver;
  let resizeObserver: ResizeObserver | undefined;
  if (Observer) {
    resizeObserver = new Observer(size);
    resizeObserver.observe(pane);
  }
  const onZoom = (percent: number) => {
    root.style.setProperty("--scheme-text-size", Math.max(12, Math.round(14 * percent / 100)) + "px");
    size();
  };
  if (selected >= 0 && sorted[selected]) {
    anchor = Math.max(0, Math.min(sequence.length - 1, sorted[selected].start - 1));
  }
  visual.connectSequence(root, {
    onPickItem: linked ? index => choose(index, true) : undefined,
    onZoom,
  });
  onZoom(visual.zoomPercent);
  paint();
  return {
    root,
    destroy() {
      resizeObserver?.disconnect?.();
      resizeObserver = undefined;
      visual.disconnectSequence(root);
      root.remove();
    },
  };
}
