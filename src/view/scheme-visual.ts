/** Interactive graphical scheme for cloning workflows and saved plasmid records. */
export interface SchemeItem {
  id?: string;
  name: string;
  kind: string;
  length?: number;
  range?: string;
  strand?: 1 | -1 | 0;
  /** 1-based inclusive coordinates on the assembled or saved sequence, when known. */
  start?: number;
  end?: number;
  ends?: { fivePrime?: string; threePrime?: string };
  note?: string;
  /** CSS colour this item is drawn in; set for features so they keep the colour they have on the map. */
  color?: string;
}
export interface SchemeLink {
  from: number;
  to: number;
  status: "reported" | "warning" | "unknown";
  label?: string;
  reason?: string;
  upstreamEnd?: string;
  downstreamEnd?: string;
  kind?: "overhang" | "overlap" | "restriction" | "recombination";
}
export interface SchemePresentation {
  items: SchemeItem[];
  links: SchemeLink[];
  source: "Recorded parts" | "Feature overview" | "Current list";
  topology?: "circular" | "linear";
  summary?: string;
}
export interface SchemeVisualEditor {
  /** Reorder a real part in the underlying assembly. When set, Board drag and move buttons edit source order live. */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /** Reverse-complement / flip orientation of a real part. */
  onFlipItem?: (index: number) => void;
  /** Optional predicate restricting which items offer the Flip strand control. */
  canFlipItem?: (index: number, item: SchemeItem) => boolean;
  /** Jump to or open editing controls for a real part. */
  onEditItem?: (index: number) => void;
  /** Mount inline controls for the selected item inside the inspector. */
  renderItemControls?: (host: HTMLElement, index: number, item: SchemeItem) => void;
  /** Mount inline controls for the selected junction inside the inspector. */
  renderLinkControls?: (host: HTMLElement, index: number, link: SchemeLink) => void;
  /** Mount live workflow actions inside the diagram toolbar (e.g. Auto-link overhangs). */
  renderToolbarActions?: (host: HTMLElement) => void;
}
export type SchemeViewMode = "Stairs" | "Board" | "Map";
type Selection = { type: "item" | "link" | "position"; index: number };

function element<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, cls: string, text?: string) {
  const el = parent.ownerDocument.createElement(tag);
  el.className = "molbio-scheme-" + cls;
  if (text !== undefined) el.textContent = text;
  parent.appendChild(el);
  return el;
}
function button(parent: HTMLElement, cls: string, label: string, action: () => void, ariaLabel?: string) {
  const el = element(parent, "button", cls, label);
  el.type = "button";
  if (ariaLabel) {
    el.setAttribute("aria-label", ariaLabel);
  }
  el.addEventListener("click", action);
  return el;
}
// Obsidian shows aria-label as a hover tooltip over the entire container.
let labelId = 0;
function nameRegion(el: HTMLElement, label: string) {
  const text = element(el, "span", "accessible", label);
  text.id = "molbio-scheme-region-" + (++labelId);
  text.hidden = true;
  el.setAttribute("aria-labelledby", text.id);
}
/** Colour an element like the feature on the map when the item carries its colour; otherwise by list position. */
function tint(el: Element, index: number, item?: SchemeItem) {
  el.setAttribute("data-tint", String(index % 8));
  if (item?.color) (el as HTMLElement).style.setProperty("--scheme-color", item.color);
}

const minZoom = 80, maxZoom = 200;
const number = (n: number) => n.toLocaleString();
const strandSymbol = (strand?: 1 | -1 | 0) => strand === 1 ? "+" : strand === -1 ? "−" : "";
const measurements = (item: SchemeItem) => [
  item.kind,
  item.length && item.length > 0 ? number(item.length) + " bp" : "",
  strandSymbol(item.strand),
].filter(Boolean).join(" · ");
const degrees = (fraction: number) => fraction * Math.PI * 2 - Math.PI / 2;

function groupOutgoingLinks(links: readonly SchemeLink[]): Map<number, number[]> {
  const map = new Map<number, number[]>();
  links.forEach((link, i) => {
    const bucket = map.get(link.from);
    if (bucket) bucket.push(i);
    else map.set(link.from, [i]);
  });
  return map;
}

/** Keep small segments targetable. The diagram is a schematic, not a coordinate ruler. */
export function schemeSpans(items: readonly SchemeItem[]) {
  const lengths = items.every(item => item.length && item.length > 0 && Number.isFinite(item.length))
    ? items.map(item => item.length!) : items.map(() => 1);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const floor = Math.min(0.07, 0.5 / items.length);
  let end = 0;
  return lengths.map((length, index) => {
    const start = end;
    end = index === items.length - 1 ? 1 : end + floor + length / total * (1 - floor * items.length);
    return { start, end };
  });
}

/** Interactive Stairs / Board / Map scheme. Syncs edits when an editor callback is attached. */
export class SchemeVisual {
  readonly root: HTMLElement;
  private readonly toolbar: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly inspector: HTMLElement;
  private readonly surface: HTMLElement;
  private readonly footer: HTMLElement;
  private view: SchemeViewMode = "Stairs";
  private selection: Selection = { type: "item", index: 0 };
  private order: number[] = [];
  private zoom = 100;
  private expanded = false;
  private beforeExpansion?: { top: number; applied: number };
  private data: SchemePresentation = { source: "Current list", items: [], links: [] };
  private editor?: SchemeVisualEditor;
  private readonly targets = new Map<string, HTMLElement>();
  private cancelGesture?: () => void;
  private resizeObserver?: ResizeObserver;
  onPickItem?: (index: number) => void;
  onViewChange?: (view: SchemeViewMode) => void;
  private externalZoomHandler?: (zoom: number) => void;
  get onZoom(): ((zoom: number) => void) | undefined {
    const seq = this.sequenceZoomHandler;
    const ext = this.externalZoomHandler;
    if (!seq && !ext) return undefined;
    return (zoom: number) => {
      seq?.(zoom);
      ext?.(zoom);
    };
  }
  set onZoom(fn: ((zoom: number) => void) | undefined) {
    this.externalZoomHandler = fn;
  }
  get zoomPercent() { return this.zoom; }
  get currentSelection(): { type: "item" | "link" | "position"; index: number } {
    return { ...this.selection };
  }

  restoreSelection(selection?: { type: "item" | "link" | "position"; index: number }) {
    if (!selection) return;
    if (selection.type === "item" && this.data.items[selection.index]) {
      this.selection = { type: "item", index: selection.index };
      this.markSelection();
    } else if (selection.type === "link" && this.data.links[selection.index]) {
      this.selection = { type: "link", index: selection.index };
      this.markSelection();
    }
  }

  private preserveInspectorFocus(run: () => void) {
    const active = this.root.ownerDocument.activeElement;
    const focusKey = active && this.inspector.contains(active) ? active.getAttribute("data-focus") : null;
    run();
    if (focusKey) {
      this.inspector.querySelector<HTMLElement>('[data-focus="' + focusKey + '"]')?.focus({ preventScroll: true });
    }
  }

  private sequenceTarget?: HTMLDetailsElement;
  private sequencePickHandler?: (index: number) => void;
  private sequenceZoomHandler?: (zoom: number) => void;
  connectSequence(
    target: HTMLDetailsElement,
    hooks?: { onPickItem?: (index: number) => void; onZoom?: (zoom: number) => void },
  ) {
    this.sequenceTarget = target;
    this.sequencePickHandler = hooks?.onPickItem;
    this.sequenceZoomHandler = hooks?.onZoom;
    if (this.data.items.length) this.preserveInspectorFocus(() => this.markSelection());
  }
  disconnectSequence(target?: HTMLDetailsElement) {
    if (target && this.sequenceTarget !== target) return;
    this.sequenceTarget = undefined;
    this.sequencePickHandler = undefined;
    this.sequenceZoomHandler = undefined;
    if (this.data.items.length) this.preserveInspectorFocus(() => this.markSelection());
  }

  setView(view: SchemeViewMode) {
    if (this.view === view) return;
    this.view = view;
    this.onViewChange?.(view);
    this.draw();
    this.frameSelection();
  }

  destroy() {
    this.cancelGesture?.();
    this.resizeObserver?.disconnect?.();
    this.resizeObserver = undefined;
  }

  focusDiagram() {
    const selected = this.targets.get(this.selection.type + this.selection.index);
    this.toolbar.scrollIntoView?.({ block: "start" });
    (selected ?? this.viewport).focus({ preventScroll: true });
    this.frameSelection();
  }

  showUnlabeledPosition(position: number) {
    if (!this.data.items.length) return;
    this.selection = { type: "position", index: position };
    this.markSelection();
  }

  showItem(index: number) {
    if (!this.data.items[index]) return;
    this.selection = { type: "item", index };
    this.markSelection();
    this.frameSelection();
  }

  /** Keep focus and page scroll where the user acted. On narrow screens
   * the map key sits below the ring, so revealing that key hides the map. */
  private frameSelection() {
    const el = this.targets.get(this.selection.type + this.selection.index);
    if (!el) return;
    const key = el.closest<HTMLElement>(".molbio-scheme-key");
    if (key && key.scrollHeight > key.clientHeight) {
      const child = el.getBoundingClientRect(), list = key.getBoundingClientRect();
      if (child.top < list.top || child.bottom > list.bottom) key.scrollTop += child.top - list.top;
    }
    const bounds = this.viewport.getBoundingClientRect();
    const ring = this.surface.querySelector<HTMLElement>(".molbio-scheme-ring, .molbio-scheme-linear");
    if (ring) {
      const circle = ring.getBoundingClientRect();
      // Center the map where it fits. When zoomed, also keep the selected
      // segment and its number inside the visible area.
      const selected = ring.querySelector(".molbio-scheme-arc-number.is-selected, .molbio-scheme-linear-number.is-selected, circle.is-selected")
        ?? ring.querySelector("path.is-selected, rect.is-selected");
      const focus = selected?.getBoundingClientRect() ?? circle;
      const offset = (start: number, length: number, size: number, target: number) => {
        const center = start + (length - size) / 2;
        if (length <= size) return center;
        const margin = Math.min(size / 3, length * 0.14);
        return Math.max(target - size + margin, Math.min(center, target - margin));
      };
      this.viewport.scrollLeft += offset(circle.left, circle.width, bounds.width, focus.left + focus.width / 2) - bounds.left;
      this.viewport.scrollTop += offset(circle.top, circle.height, bounds.height, focus.top + focus.height / 2) - bounds.top;
      return;
    }
    const rect = el.getBoundingClientRect();
    const bar = el.querySelector(".molbio-scheme-bar")?.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
      this.viewport.scrollTop += rect.top - bounds.top - (bounds.height - rect.height) / 2;
    }
    if (bar && this.zoom > 100) {
      if (bar.left < bounds.left || bar.right > bounds.right) {
        this.viewport.scrollLeft += bar.left - bounds.left - (bounds.width - bar.width) / 2;
      }
    } else if (rect.left < bounds.left || rect.right > bounds.right) {
      this.viewport.scrollLeft += rect.left - bounds.left;
    }
  }

  constructor(parent: HTMLElement, data: SchemePresentation, editor?: SchemeVisualEditor) {
    this.editor = editor;
    this.root = element(parent, "div", "visual");
    this.toolbar = element(this.root, "div", "toolbar");
    const body = element(this.root, "div", "body");
    this.viewport = element(body, "div", "viewport");
    this.viewport.id = "molbio-scheme-viewport-" + (++labelId);
    this.viewport.tabIndex = 0;
    this.viewport.setAttribute("role", "region");
    nameRegion(this.viewport, "Scheme diagram");
    this.surface = element(this.viewport, "div", "surface");
    this.inspector = element(body, "aside", "inspector");
    this.inspector.setAttribute("role", "region");
    this.footer = element(this.root, "div", "footer");
    this.root.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !this.expanded || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      this.setExpanded(false);
    });
    this.viewport.addEventListener("keydown", event => this.navigate(event));
    this.viewport.addEventListener("pointerdown", event => this.startGesture(event));
    // Resizing at high zoom should keep the same region in the middle.
    const Observer = parent.ownerDocument.defaultView?.ResizeObserver;
    let width = 0, height = 0;
    if (Observer) {
      this.resizeObserver = new Observer(() => {
        const next = this.viewport.clientWidth;
        if (!next) return;
        if (width && width !== next && this.zoom > 100) {
          this.viewport.scrollLeft = ((this.viewport.scrollLeft + width / 2) / width - 0.5) * next;
        }
        if (width && (next !== width || height > this.viewport.clientHeight)) {
          this.frameSelection();
        }
        width = next;
        height = this.viewport.clientHeight;
      });
      this.resizeObserver.observe(this.viewport);
    }
    this.viewport.addEventListener("wheel", event => {
      if (!this.data.items.length || !event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      // A trackpad pinch sends many fractional pixel events per gesture.
      const delta = event.deltaMode === 0 ? Math.max(1, Math.min(10, Math.round(Math.abs(event.deltaY)))) : 10;
      this.setZoom(this.zoom - Math.sign(event.deltaY) * delta, event);
    }, { passive: false });
    this.update(data);
  }

  update(data: SchemePresentation) {
    const previous = this.data;
    const active = this.root.ownerDocument.activeElement;
    let focus = active && this.root.contains(active) ? active.getAttribute("data-focus") : null;
    const sameSource = previous.source === data.source && previous.items.length === data.items.length;
    // Names can be repeated or edited. Keep board slots, selection and keyboard
    // focus attached to the original record when its list refreshes.
    const positions = new Map(data.items.map((item, index) => [item.id, index]));
    const stableIds = sameSource && positions.size === data.items.length &&
      new Set(previous.items.map(item => item.id)).size === previous.items.length &&
      previous.items.every(item => item.id && positions.has(item.id));
    const unchanged = sameSource && data.items.every((item, i) => {
      const old = previous.items[i];
      return item.id === old.id && item.name === old.name && item.kind === old.kind;
    });
    if (this.editor?.onReorder) {
      // Live-synced mode: Board always mirrors true assembly order.
      this.order = data.items.map((_, i) => i);
      if (stableIds) {
        const position = (i: number) => positions.get(previous.items[i].id)!;
        const remap = (selection: Selection): Selection => {
          if (selection.type === "position") return selection;
          if (selection.type === "item") return { type: "item", index: position(selection.index) };
          const old = previous.links[selection.index];
          if (!old) return { type: "item", index: 0 };
          const from = position(old.from), to = position(old.to);
          const index = data.links.findIndex(link => link.from === from && link.to === to);
          return index < 0 ? { type: "item", index: from } : { type: "link", index };
        };
        if (data.items.length) this.selection = remap(this.selection);
        const match = focus?.match(/^(item|link)(\d+)$/);
        if (match) {
          const next = remap({ type: match[1] === "item" ? "item" : "link", index: Number(match[2]) });
          focus = next.type + next.index;
        }
      } else if (!unchanged) {
        this.selection = { type: "item", index: Math.min(this.selection.index, Math.max(0, data.items.length - 1)) };
        if (focus?.match(/^(item|link)\d+$/)) focus = "item" + this.selection.index;
      } else if (this.selection.type === "link") {
        const old = previous.links[this.selection.index];
        const index = old ? data.links.findIndex(link => link.from === old.from && link.to === old.to) : -1;
        this.selection = index < 0 ? { type: "item", index: Math.min(old?.from ?? 0, Math.max(0, data.items.length - 1)) } : { type: "link", index };
      }
    } else if (!stableIds && !unchanged) {
      this.order = data.items.map((_, i) => i);
      this.selection = { type: "item", index: 0 };
      if (focus?.match(/^(item|link)\d+$/)) focus = "item0";
    } else {
      const position = (i: number) => stableIds ? positions.get(previous.items[i].id)! : i;
      const remap = (selection: Selection): Selection => {
        if (selection.type === "position") return selection;
        if (selection.type === "item") return { type: "item", index: position(selection.index) };
        const old = previous.links[selection.index];
        if (!old) return { type: "item", index: 0 };
        const from = position(old.from), to = position(old.to);
        const index = data.links.findIndex(link => link.from === from && link.to === to);
        return index < 0 ? { type: "item", index: from } : { type: "link", index };
      };
      if (this.order.some((v, i) => v !== i)) this.order = this.order.map(position);
      if (data.items.length) this.selection = remap(this.selection);
      const match = focus?.match(/^(item|link)(\d+)$/);
      if (match) {
        const next = remap({ type: match[1] === "item" ? "item" : "link", index: Number(match[2]) });
        focus = next.type + next.index;
      }
    }
    this.data = data;
    this.draw(focus);
  }

  private drawing = false;
  private pendingDraw?: { focus?: string | null };

  private draw(restoreFocus?: string | null) {
    if (this.drawing) {
      this.pendingDraw = { focus: restoreFocus ?? this.pendingDraw?.focus };
      return;
    }
    this.drawing = true;
    let nextFocus = restoreFocus;
    try {
      for (;;) {
        this.pendingDraw = undefined;
        this.drawOnce(nextFocus);
        const queued = this.pendingDraw as { focus?: string | null } | undefined;
        if (!queued) break;
        nextFocus = queued.focus;
      }
    } finally {
      this.drawing = false;
    }
  }

  private drawOnce(restoreFocus?: string | null) {
    this.cancelGesture?.();
    const active = this.root.ownerDocument.activeElement;
    const focusKey = restoreFocus ?? (active && this.root.contains(active) ? active.getAttribute("data-focus") : null);
    this.inspector.replaceChildren();
    this.toolbar.replaceChildren();
    this.surface.replaceChildren();
    this.footer.replaceChildren();
    this.inspector.removeAttribute("aria-labelledby");
    this.inspector.hidden = this.data.items.length === 0;
    this.targets.clear();
    this.root.dataset.view = this.view;
    this.root.dataset.topology = this.data.topology ?? "circular";
    const { items, links, source } = this.data;
    if (this.expanded && (!items.length || source === "Current list")) this.setExpanded(false);
    const tabs = element(this.toolbar, "div", "tabs");
    tabs.setAttribute("role", "group");
    nameRegion(tabs, "Diagram layout");
    for (const view of ["Stairs", "Board", "Map"] as const) {
      const tab = button(tabs, "tab", view, () => {
        if (this.view === view) return;
        this.view = view;
        this.onViewChange?.(view);
        this.draw();
        this.frameSelection();
      });
      tab.dataset.focus = view;
      tab.setAttribute("aria-pressed", String(this.view === view));
    }
    if (!items.length) {
      element(this.surface, "p", "empty", "This note has no recorded parts or features to display.");
      return;
    }
    const warnings = links.flatMap((link, i) => link.status === "warning" ? [i] : []);
    if (warnings.length) {
      const next = button(this.toolbar, "warnings", "⚠ " + warnings.length + (warnings.length === 1 ? " warning" : " warnings"), () => {
        const current = this.selection.type === "link" ? warnings.indexOf(this.selection.index) : -1;
        this.select({ type: "link", index: warnings[(current + 1) % warnings.length] }, true);
      }, "Show next junction warning");
      next.dataset.focus = "warnings";
    }
    if (this.editor?.renderToolbarActions) {
      const extra = element(this.toolbar, "div", "toolbar-actions");
      this.editor.renderToolbarActions(extra);
      if (!extra.childElementCount) extra.remove();
    }
    const zoom = element(this.toolbar, "div", "zoom");
    button(zoom, "less", "−", () => this.setZoom(this.zoom - 10), "Zoom out").dataset.focus = "less";
    if (source !== "Current list") {
      const slider = element(zoom, "input", "slider");
      slider.type = "range";
      slider.min = String(minZoom);
      slider.max = String(maxZoom);
      slider.dataset.focus = "slider";
      slider.setAttribute("aria-label", "Diagram zoom");
      slider.addEventListener("input", () => this.setZoom(slider.valueAsNumber));
    }
    button(zoom, "percent", "", () => this.setZoom(100), "Reset zoom").dataset.focus = "reset";
    button(zoom, "more", "+", () => this.setZoom(this.zoom + 10), "Zoom in").dataset.focus = "more";
    if (source !== "Current list") {
      const expand = button(zoom, "expand", "", () => this.setExpanded(!this.expanded));
      expand.dataset.focus = "expand";
      expand.setAttribute("aria-controls", this.viewport.id);
      this.setExpanded(this.expanded);
    }
    this.paintZoom();
    const spans = schemeSpans(items);
    if (this.view === "Map") this.map(spans);
    else if (this.view === "Stairs") this.stairs(spans);
    else this.board();
    this.markSelection();
    const captionBase = source + " · " + items.length + (source === "Feature overview"
      ? items.length === 1 ? " feature" : " features" : items.length === 1 ? " part" : " parts");
    element(this.footer, "span", "caption", this.data.summary ? `${captionBase} · ${this.data.summary}` : captionBase);
    if (this.view === "Board" && items.length > 1) {
      if (this.editor?.onReorder) {
        element(this.footer, "span", "hint", "Drag cards to reorder assembly · Synced with sequence");
      } else {
        const moved = this.order.some((v, i) => i !== v);
        element(this.footer, "span", "hint", moved ? "Custom layout · Source order unchanged" : "View only · Drag cards to arrange layout");
        const reset = button(this.footer, "reset", "Reset layout", () => {
          this.order = items.map((_, i) => i);
          this.draw();
          this.reveal(true);
        });
        reset.disabled = !moved;
      }
    } else {
      const topoLabel = this.data.topology === "linear" ? "Linear · " : "";
      element(this.footer, "span", "hint", topoLabel + "Schematic · " + (source === "Feature overview" ? "Sorted by start position" : "Source order"));
    }
    if (focusKey) this.root.querySelector<HTMLElement>('[data-focus="' + focusKey + '"]')?.focus({ preventScroll: true });
  }

  private target(el: HTMLElement, selection: Selection) {
    const key = selection.type + selection.index;
    el.dataset.focus = key;
    this.targets.set(key, el);
    el.addEventListener("click", () => this.select(selection));
  }

  private card(parent: HTMLElement, index: number, cls: string) {
    const item = this.data.items[index];
    const el = element(parent, "button", cls);
    el.type = "button";
    el.dataset.item = String(index);
    if (item.strand === -1) el.dataset.strand = "reverse";
    else if (item.strand === 1) el.dataset.strand = "forward";
    el.setAttribute("aria-description", measurements(item));
    tint(el, index, item);
    this.target(el, { type: "item", index });
    const label = cls === "tread" ? element(el, "span", "step-label") : el;
    element(label, "span", "index", String(index + 1));
    const nameRow = element(label, "span", "name-row");
    element(nameRow, "span", "name", item.name);
    if (item.strand === 1 || item.strand === -1) {
      const dir = element(nameRow, "span", "strand", item.strand === 1 ? "▶" : "◀");
      dir.setAttribute("aria-hidden", "true");
    }
    return el;
  }

  private link(parent: HTMLElement, index: number) {
    const link = this.data.links[index];
    const baseLabel = "Junction " + (link.from + 1) + " → " + (link.to + 1);
    const title = [baseLabel, link.label, this.status(link)].filter(Boolean).join(" · ");
    const el = element(parent, "button", "join");
    el.type = "button";
    el.dataset.status = link.status;
    el.setAttribute("aria-label", title);
    const prefix = link.status === "warning" ? "!  " : link.status === "unknown" ? "?  " : "✓  ";
    const pair = (link.from + 1) + " → " + (link.to + 1);
    el.textContent = link.label ? `${prefix}${pair} · ${link.label}` : `${prefix}${pair}`;
    if (link.reason) el.setAttribute("aria-description", link.reason);
    this.target(el, { type: "link", index });
    return el;
  }

  private status(link: SchemeLink) {
    if (link.status === "warning") return "Warning in source";
    if (link.status === "reported") return "Match reported";
    return "No check recorded";
  }

  private stairs(spans: ReturnType<typeof schemeSpans>) {
    const stairs = element(this.surface, "div", "stairs");
    const after = groupOutgoingLinks(this.data.links);
    this.data.items.forEach((item, index) => {
      const { start, end } = spans[index];
      const row = element(stairs, "div", "step");
      const card = this.card(row, index, "tread");
      if (item.length && item.length > 0) element(card.firstElementChild as HTMLElement, "span", "measure", number(item.length) + " bp");
      const track = element(card, "span", "track");
      const bar = element(track, "span", "bar");
      if (item.strand === -1) bar.classList.add("is-reverse");
      else if (item.strand === 1) bar.classList.add("is-forward");
      bar.style.left = start * 100 + "%";
      bar.style.width = (end - start) * 100 + "%";
      const outgoing = after.get(index);
      if (outgoing?.length) {
        const holder = element(row, "div", "step-link");
        if (outgoing.length > 1) holder.classList.add("is-multi");
        for (const linkIndex of outgoing) {
          this.link(holder, linkIndex).style.setProperty("--scheme-end", end * 100 + "%");
        }
      }
    });
  }

  private board() {
    const board = element(this.surface, "div", "board");
    const after = groupOutgoingLinks(this.data.links);
    for (const index of this.order) {
      const item = this.data.items[index];
      const cell = element(board, "div", "tile");
      const card = this.card(cell, index, "card");
      element(card, "span", "meta", measurements(item));
      if (item.ends && (item.ends.fivePrime || item.ends.threePrime)) {
        const ends = element(card, "span", "ends");
        ends.textContent = `5′ ${item.ends.fivePrime || "?"} → 3′ ${item.ends.threePrime || "?"}`;
      }
      if (this.order.length > 1) {
        const grip = element(card, "span", "grip", "⠿");
        grip.setAttribute("aria-hidden", "true");
      }
      const outgoing = after.get(index);
      if (outgoing?.length) {
        for (const linkIndex of outgoing) this.link(cell, linkIndex);
      }
    }
  }

  private map(spans: ReturnType<typeof schemeSpans>) {
    if (this.data.topology === "linear") {
      this.linearMap(spans);
      return;
    }
    const wrap = element(this.surface, "div", "map");
    const ring = element(wrap, "div", "ring");
    const doc = ring.ownerDocument;
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "-120 -120 240 240");
    svg.setAttribute("aria-hidden", "true");
    ring.appendChild(svg);
    const { items, links, source } = this.data;
    const legend = element(wrap, "div", "key");
    const after = groupOutgoingLinks(links);
    const markers = doc.createDocumentFragment();
    const point = (angle: number) => [Math.cos(angle) * 88, Math.sin(angle) * 88].join(" ");
    // A narrow segment must still have a selectable key even when its
    // boundary markers would overlap. Leave the ring clear in that case.
    const markerRadius = Math.min(7, ...spans.map(({ start, end }) =>
      88 * Math.sin(Math.PI * Math.min(0.5, end - start)) - 2.5));
    const pick = (selection: Selection) => {
      this.select(selection);
      const target = this.targets.get(selection.type + selection.index);
      target?.focus({ preventScroll: true });
      if (!target || legend.scrollHeight <= legend.clientHeight) return;
      const rect = target.getBoundingClientRect(), list = legend.getBoundingClientRect();
      if (rect.top < list.top || rect.bottom > list.bottom) legend.scrollTop += rect.top - list.top;
    };
    spans.forEach(({ start, end }, index) => {
      const arc = doc.createElementNS(ns, "path");
      // Keep gap in radians, capped safely below half the segment's angular sweep.
      const sweepRad = (end - start) * Math.PI * 2;
      const gap = Math.min(0.018, sweepRad * 0.25);
      const a = degrees(start) + gap, b = degrees(end) - gap;
      arc.setAttribute("d", "M" + point(a) + " A88 88 0 " + (b - a > Math.PI ? 1 : 0) + " 1 " + point(b));
      arc.dataset.arc = String(index);
      tint(arc, index, items[index]);
      const title = doc.createElementNS(ns, "title");
      title.textContent = items[index].name;
      arc.appendChild(title);
      svg.appendChild(arc);
      const select = () => pick({ type: "item", index });
      arc.addEventListener("click", select);
      if (end - start > 0.054) {
        const marker = element(ring, "span", "arc-number", String(index + 1));
        marker.setAttribute("aria-hidden", "true");
        marker.dataset.number = String(index);
        const mid = (a + b) / 2;
        marker.style.left = (50 + 45 * Math.cos(mid)) + "%";
        marker.style.top = (50 + 45 * Math.sin(mid)) + "%";
        marker.addEventListener("click", select);
      }
      const entry = element(legend, "div", "key-row");
      this.card(entry, index, "key-item");
      const outgoing = after.get(index);
      if (outgoing?.length) {
        for (const linkIndex of outgoing) {
          this.link(entry, linkIndex);
          if (markerRadius < 3) continue;
          const node = doc.createElementNS(ns, "circle");
          node.setAttribute("cx", String(Math.cos(degrees(end)) * 88));
          node.setAttribute("cy", String(Math.sin(degrees(end)) * 88));
          node.setAttribute("r", String(markerRadius));
          node.dataset.link = String(linkIndex);
          node.dataset.status = links[linkIndex].status;
          const hint = doc.createElementNS(ns, "title");
          hint.textContent = links[linkIndex].reason ?? links[linkIndex].label ?? this.status(links[linkIndex]);
          node.appendChild(hint);
          node.addEventListener("click", () => pick({ type: "link", index: linkIndex }));
          markers.appendChild(node);
        }
      }
    });
    svg.appendChild(markers);
    const label = element(ring, "div", "center");
    element(label, "strong", "count", number(items.length));
    element(label, "span", "unit", (source === "Feature overview" ? "feature" : "part") + (items.length === 1 ? "" : "s"));
  }

  /** Open 5′→3′ linear schematic for linear fragments and PCR products. */
  private linearMap(spans: ReturnType<typeof schemeSpans>) {
    const wrap = element(this.surface, "div", "map is-linear");
    const strip = element(wrap, "div", "linear");
    const doc = strip.ownerDocument;
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 400 110");
    svg.setAttribute("aria-hidden", "true");
    strip.appendChild(svg);
    const { items, links, source } = this.data;
    const legend = element(wrap, "div", "key");
    const after = groupOutgoingLinks(links);
    const markers = doc.createDocumentFragment();
    const x0 = 26, trackWidth = 348, y = 55;

    const endFive = doc.createElementNS(ns, "text");
    endFive.setAttribute("x", "8");
    endFive.setAttribute("y", String(y + 4));
    endFive.setAttribute("class", "molbio-scheme-linear-end");
    endFive.textContent = "5′";
    svg.appendChild(endFive);

    const endThree = doc.createElementNS(ns, "text");
    endThree.setAttribute("x", "380");
    endThree.setAttribute("y", String(y + 4));
    endThree.setAttribute("class", "molbio-scheme-linear-end");
    endThree.textContent = "3′";
    svg.appendChild(endThree);

    const pick = (selection: Selection) => {
      this.select(selection);
      const target = this.targets.get(selection.type + selection.index);
      target?.focus({ preventScroll: true });
      if (!target || legend.scrollHeight <= legend.clientHeight) return;
      const rect = target.getBoundingClientRect(), list = legend.getBoundingClientRect();
      if (rect.top < list.top || rect.bottom > list.bottom) legend.scrollTop += rect.top - list.top;
    };

    spans.forEach(({ start, end }, index) => {
      const sx = x0 + start * trackWidth + 1.5;
      const ex = Math.max(sx + 2, x0 + end * trackWidth - 1.5);
      const seg = doc.createElementNS(ns, "path");
      seg.setAttribute("d", `M ${sx} ${y} L ${ex} ${y}`);
      seg.dataset.arc = String(index);
      tint(seg, index, items[index]);
      const title = doc.createElementNS(ns, "title");
      title.textContent = items[index].name;
      seg.appendChild(title);
      const select = () => pick({ type: "item", index });
      seg.addEventListener("click", select);
      svg.appendChild(seg);

      if (ex - sx >= 16) {
        const num = doc.createElementNS(ns, "text");
        num.setAttribute("x", String((sx + ex) / 2));
        num.setAttribute("y", String(y - 18));
        num.setAttribute("text-anchor", "middle");
        num.setAttribute("class", "molbio-scheme-linear-number");
        num.dataset.number = String(index);
        num.textContent = String(index + 1);
        num.addEventListener("click", select);
        svg.appendChild(num);
      }

      const entry = element(legend, "div", "key-row");
      this.card(entry, index, "key-item");
      const outgoing = after.get(index);
      if (outgoing?.length) {
        for (const linkIndex of outgoing) {
          this.link(entry, linkIndex);
          const node = doc.createElementNS(ns, "circle");
          node.setAttribute("cx", String(x0 + end * trackWidth));
          node.setAttribute("cy", String(y));
          node.setAttribute("r", "6");
          node.dataset.link = String(linkIndex);
          node.dataset.status = links[linkIndex].status;
          const hint = doc.createElementNS(ns, "title");
          hint.textContent = links[linkIndex].reason ?? links[linkIndex].label ?? this.status(links[linkIndex]);
          node.appendChild(hint);
          node.addEventListener("click", () => pick({ type: "link", index: linkIndex }));
          markers.appendChild(node);
        }
      }
    });
    svg.appendChild(markers);
    const caption = element(strip, "div", "linear-caption");
    caption.textContent = `${number(items.length)} ${source === "Feature overview" ? "feature" : "part"}${items.length === 1 ? "" : "s"} · linear`;
  }

  private markSelection() {
    const { type, index } = this.selection;
    for (const [key, el] of this.targets) el.setAttribute("aria-pressed", String(key === type + index));
    this.surface.querySelectorAll<HTMLElement>(".molbio-scheme-arc-number").forEach(el =>
      el.classList.toggle("is-selected", type === "item" && el.dataset.number === String(index)));
    this.surface.querySelectorAll<SVGElement>("[data-arc],[data-link],[data-number]").forEach(el =>
      el.classList.toggle("is-selected", type !== "position" && (type === "item" ? (el.dataset.arc ?? el.dataset.number) : el.dataset.link) === String(index)));
    this.inspector.replaceChildren();
    const { items, links, source } = this.data;
    const part = source === "Feature overview" ? "Feature" : "Part";
    const caption = (text: string) => element(this.inspector, "div", "label", text);
    const detail = (label: string, value?: string) => {
      if (!value) return;
      const row = element(this.inspector, "div", "row");
      element(row, "span", "field", label);
      element(row, "span", "value", value);
    };
    const jump = (i: number) => {
      button(this.inspector, "jump", (i + 1) + "  " + items[i].name, () => this.select({ type: "item", index: i }, true));
    };
    const head = element(this.inspector, "div", "inspector-head");
    const label = type === "position" ? "Sequence position" : type === "link" ? "Junction"
      : part + " " + (index + 1) + " of " + items.length;
    const heading = element(head, "div", "label", label);
    const sequence = this.sequenceTarget;
    if (sequence) {
      button(head, "jump-sequence", "Sequence ↓", () => {
        sequence.open = true;
        sequence.scrollIntoView?.({ block: "start" });
        sequence.querySelector<HTMLElement>(".molbio-scheme-seq-pane")?.focus({ preventScroll: true });
      });
    }
    heading.id = "molbio-scheme-region-" + (++labelId);
    this.inspector.setAttribute("aria-labelledby", heading.id);
    heading.setAttribute("aria-live", "polite");
    if (type === "position") {
      element(this.inspector, "h3", "title", "Base " + number(index));
      caption("No feature at this position");
      return;
    }
    if (type === "link") {
      const link = links[index];
      element(this.inspector, "h3", "title", (link.from + 1) + " → " + (link.to + 1));
      detail("Status", this.status(link));
      if (link.upstreamEnd || link.downstreamEnd) {
        detail("Ends", `${link.upstreamEnd || "?"} → ${link.downstreamEnd || "?"}`);
      } else if (link.label) {
        detail("Match", link.label);
      }
      if (link.reason) {
        const note = element(this.inspector, "div", "reason", link.reason);
        note.dataset.status = link.status;
      }
      if (this.editor?.renderLinkControls) {
        const slot = element(this.inspector, "div", "editor-slot");
        this.editor.renderLinkControls(slot, index, link);
        if (!slot.childElementCount) slot.remove();
      }
      caption("Connected parts");
      jump(link.from);
      jump(link.to);
      return;
    }
    const item = items[index];
    element(this.inspector, "h3", "title", item.name);
    detail("Type", item.kind);
    detail("Length", item.length && item.length > 0 ? number(item.length) + " bp" : undefined);
    detail("Range", item.range);
    if (item.strand === 1 || item.strand === -1) {
      detail("Strand", item.strand === 1 ? "Forward (+)" : "Reverse (−)");
    }
    if (item.ends && (item.ends.fivePrime || item.ends.threePrime)) {
      detail("Ends", `5′ ${item.ends.fivePrime || "?"} · 3′ ${item.ends.threePrime || "?"}`);
    }
    if (item.note) {
      element(this.inspector, "div", "reason", item.note);
    }
    const canFlip = Boolean(this.editor?.onFlipItem && (!this.editor.canFlipItem || this.editor.canFlipItem(index, item)));
    if (canFlip || this.editor?.onEditItem) {
      const actions = element(this.inspector, "div", "moves");
      if (canFlip) {
        const flip = button(actions, "move", "Flip strand", () => this.editor?.onFlipItem?.(index), "Flip strand (reverse complement)");
        flip.dataset.focus = "flip-strand";
      }
      if (this.editor?.onEditItem) {
        const edit = button(actions, "move", "Edit part", () => this.editor?.onEditItem?.(index), "Edit part controls");
        edit.dataset.focus = "edit-part";
      }
    }
    if (this.editor?.renderItemControls) {
      const slot = element(this.inspector, "div", "editor-slot");
      this.editor.renderItemControls(slot, index, item);
      if (!slot.childElementCount) slot.remove();
    }
    if (this.view === "Board" && items.length > 1) {
      const slot = this.order.indexOf(index);
      const synced = Boolean(this.editor?.onReorder);
      detail(synced ? "Assembly order" : "Board position", (slot + 1) + " of " + items.length);
      const move = element(this.inspector, "div", "moves");
      button(move, "move", "Earlier", () => this.move(index, slot - 1),
        synced ? "Move earlier in assembly" : "Move earlier on board").disabled = slot === 0;
      button(move, "move", "Later", () => this.move(index, slot + 1),
        synced ? "Move later in assembly" : "Move later on board").disabled = slot === items.length - 1;
    }
    const adjacent = links.flatMap((link, i) => link.from === index || link.to === index ? [i] : []);
    if (adjacent.length) caption("Junctions");
    for (const i of adjacent) {
      const link = links[i];
      const summary = [
        (link.from + 1) + " → " + (link.to + 1),
        link.label,
        this.status(link),
      ].filter(Boolean).join(" · ");
      const show = button(this.inspector, "jump", summary,
        () => this.select({ type: "link", index: i }, true));
      show.dataset.status = link.status;
    }
  }

  private select(selection: Selection, focus = false) {
    this.selection = selection;
    this.markSelection();
    if (selection.type === "item") {
      this.sequencePickHandler?.(selection.index);
      this.onPickItem?.(selection.index);
    }
    if (focus) this.reveal(true);
    else if (this.view === "Stairs" && this.zoom > 100) this.frameSelection();
  }

  private reveal(focus = false) {
    const target = this.targets.get(this.selection.type + this.selection.index);
    if (!target) return;
    if (focus) target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (this.view === "Stairs" && this.zoom > 100) this.frameSelection();
  }

  private move(index: number, slot: number) {
    const currentSlot = this.order.indexOf(index);
    if (slot < 0 || slot >= this.order.length || slot === currentSlot) return;
    if (this.editor?.onReorder) {
      this.editor.onReorder(currentSlot, slot);
      if (slot < this.data.items.length) {
        this.selection = { type: "item", index: slot };
        this.markSelection();
        this.sequencePickHandler?.(slot);
        this.onPickItem?.(slot);
        this.reveal(true);
      }
      return;
    }
    this.order.splice(currentSlot, 1);
    this.order.splice(slot, 0, index);
    this.selection = { type: "item", index };
    this.draw();
    this.sequencePickHandler?.(index);
    this.onPickItem?.(index);
    this.reveal(true);
  }

  private navigate(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.isComposing) return;
    if (!event.altKey && ["+", "=", "-", "0"].includes(event.key) && this.data.items.length) {
      event.preventDefault();
      event.stopPropagation();
      this.setZoom(event.key === "0" ? 100 : this.zoom + (event.key === "-" ? -10 : 10));
      return;
    }
    const direction = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1
      : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
    const target = event.target as HTMLElement;
    if (!direction || !target.dataset.focus) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.altKey) {
      const index = Number(target.dataset.item);
      if (this.view === "Board" && Number.isInteger(index)) this.move(index, this.order.indexOf(index) + direction);
      return;
    }
    const entries = [...this.targets.values()];
    const next = entries[entries.indexOf(target) + direction];
    if (!next) return;
    next.click();
    this.reveal(true);
  }

  /** Resize in place so the reader and the focused control remain mounted. */
  private setExpanded(expanded: boolean) {
    const changed = expanded !== this.expanded;
    const scroller = this.root.closest<HTMLElement>(".molbio-workbench-cloning");
    const top = scroller?.scrollTop ?? 0;
    this.expanded = expanded;
    this.root.classList.toggle("is-expanded", expanded);
    if (scroller && changed) {
      if (expanded) {
        // Reveal the additional height within this pane. Leave the outer
        // workspace and other tabs at their original scroll positions.
        scroller.scrollTop += this.toolbar.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        this.beforeExpansion = { top, applied: scroller.scrollTop };
      } else {
        if (this.beforeExpansion?.applied === top) scroller.scrollTop = this.beforeExpansion.top;
        this.beforeExpansion = undefined;
      }
    }
    const toggle = this.toolbar.querySelector<HTMLButtonElement>(".molbio-scheme-expand");
    if (!toggle) return;
    toggle.textContent = expanded ? "Restore" : "Expand";
    toggle.setAttribute("aria-label", toggle.textContent + " diagram");
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-description", expanded ? "Restore diagram (Esc)" : "Expand diagram in this pane");
  }

  private paintZoom() {
    const slider = this.toolbar.querySelector<HTMLInputElement>(".molbio-scheme-slider");
    if (slider) {
      slider.value = String(this.zoom);
      slider.setAttribute("aria-valuetext", this.zoom + "%");
      slider.style.setProperty("--scheme-slider-fill", (this.zoom - minZoom) * 100 / (maxZoom - minZoom) + "%");
    }
    this.surface.classList.toggle("is-magnified", this.zoom > 100);
    this.surface.style.setProperty("--scheme-zoom", String(this.zoom / 100));
    this.toolbar.querySelector<HTMLButtonElement>(".molbio-scheme-percent")!.textContent = this.zoom + "%";
    this.toolbar.querySelector<HTMLButtonElement>(".molbio-scheme-less")!.disabled = this.zoom <= minZoom;
    this.toolbar.querySelector<HTMLButtonElement>(".molbio-scheme-more")!.disabled = this.zoom >= maxZoom;
  }

  setZoom(value: number, pointer?: WheelEvent) {
    if (!this.data.items.length) return;
    const previous = this.zoom;
    this.zoom = Math.min(maxZoom, Math.max(minZoom, value));
    const viewport = this.viewport;
    const rect = viewport.getBoundingClientRect();
    const x = pointer ? pointer.clientX - rect.left : viewport.clientWidth / 2;
    const y = pointer ? pointer.clientY - rect.top : viewport.clientHeight / 2;
    const left = viewport.scrollLeft, top = viewport.scrollTop;
    this.paintZoom();
    this.sequenceZoomHandler?.(this.zoom);
    this.externalZoomHandler?.(this.zoom);
    if (pointer) {
      viewport.scrollLeft = (left + x) * this.zoom / previous - x;
      viewport.scrollTop = (top + y) * this.zoom / previous - y;
    } else {
      // Button zoom keeps the current card or the ring in view. The
      // beginning of a wide stair row contains its name and length.
      if (this.view === "Stairs") viewport.scrollLeft = 0;
      viewport.scrollTop = top * this.zoom / previous;
      this.frameSelection();
    }
  }

  /** Resolve a drop tile even when the pointer releases inside the grid gap between cards. */
  private dropTileAt(doc: Document, clientX: number, clientY: number): HTMLElement | null {
    const direct = doc.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(".molbio-scheme-tile") ?? null;
    if (direct && this.surface.contains(direct)) return direct;
    let best: HTMLElement | null = null;
    let bestDist = 36;
    for (const tile of Array.from(this.surface.querySelectorAll<HTMLElement>(".molbio-scheme-tile"))) {
      const r = tile.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
      const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
      const d = Math.hypot(dx, dy);
      if (d < bestDist) {
        bestDist = d;
        best = tile;
      }
    }
    return best;
  }

  private startGesture(event: PointerEvent) {
    if (event.button !== 0 || event.isPrimary === false || this.cancelGesture) return;
    const target = event.target as Element;
    const card = this.order.length > 1 ? target.closest<HTMLButtonElement>(".molbio-scheme-card") : null;
    const viewport = this.viewport, doc = viewport.ownerDocument;
    const canPan = viewport.scrollWidth > viewport.clientWidth || viewport.scrollHeight > viewport.clientHeight;
    if (!canPan && !card) return;
    if (event.pointerType === "touch" && !target.closest(".molbio-scheme-grip")) return;
    const left = viewport.scrollLeft, top = viewport.scrollTop;
    let moving = false, drop: HTMLElement | null = null;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== event.pointerId) return;
      const x = e.clientX - event.clientX, y = e.clientY - event.clientY;
      if (!moving && Math.hypot(x, y) < 5) return;
      moving = true;
      e.preventDefault();
      viewport.classList.add("is-moving");
      if (!card) {
        viewport.scrollLeft = left - x;
        viewport.scrollTop = top - y;
        return;
      }
      card.classList.add("is-moving");
      const bounds = viewport.getBoundingClientRect();
      if (e.clientY > bounds.bottom - 28) viewport.scrollTop += 14;
      else if (e.clientY < bounds.top + 28) viewport.scrollTop -= 14;
      if (e.clientX > bounds.right - 28) viewport.scrollLeft += 14;
      else if (e.clientX < bounds.left + 28) viewport.scrollLeft -= 14;
      const scale = this.zoom / 100;
      card.style.transform = "translate(" + ((x + viewport.scrollLeft - left) / scale) + "px," +
        ((y + viewport.scrollTop - top) / scale) + "px)";
      drop?.classList.remove("is-drop");
      drop = this.dropTileAt(doc, e.clientX, e.clientY);
      drop?.classList.add("is-drop");
    };
    const cancel = () => {
      doc.removeEventListener("pointermove", move, true);
      doc.removeEventListener("pointerup", end, true);
      doc.removeEventListener("pointercancel", end, true);
      doc.removeEventListener("keydown", escape, true);
      doc.defaultView?.removeEventListener("blur", cancel);
      this.cancelGesture = undefined;
      viewport.classList.remove("is-moving");
      card?.classList.remove("is-moving");
      card?.style.removeProperty("transform");
      drop?.classList.remove("is-drop");
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== event.pointerId) return;
      cancel();
      if (e.type === "pointerup" && moving) {
        // A drag can start and finish on a single wide button. Consume the
        // trailing click without affecting the next mouse or keyboard action.
        const ignore = (click: MouseEvent) => {
          if (click.detail === 0) return;
          click.preventDefault();
          click.stopImmediatePropagation();
        };
        viewport.addEventListener("click", ignore, { capture: true, once: true });
        doc.defaultView?.setTimeout(() => viewport.removeEventListener("click", ignore, true), 0);
      }
      if (e.type === "pointerup" && moving && card && drop) {
        const slot = Number(drop.querySelector<HTMLElement>("[data-item]")?.dataset.item);
        this.move(Number(card.dataset.item), this.order.indexOf(slot));
      }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    this.cancelGesture = cancel;
    doc.addEventListener("pointermove", move, true);
    doc.addEventListener("pointerup", end, true);
    doc.addEventListener("pointercancel", end, true);
    doc.addEventListener("keydown", escape, true);
    doc.defaultView?.addEventListener("blur", cancel);
  }
}

/** Keep the ordinary list mounted, including unsaved fields and focus targets. */
export function schemeSwitch(
  host: HTMLElement,
  standard: string,
  show: (graphical: boolean) => void,
  initialGraphical = false,
) {
  const group = element(host, "div", "tabs");
  group.setAttribute("role", "group");
  nameRegion(group, "Scheme display");
  const change = (graphical: boolean) => {
    list.setAttribute("aria-pressed", String(!graphical));
    diagram.setAttribute("aria-pressed", String(graphical));
    show(graphical);
  };
  const list = button(group, "tab", standard, () => change(false));
  const diagram = button(group, "tab", "Graphical", () => change(true));
  list.setAttribute("aria-pressed", String(!initialGraphical));
  diagram.setAttribute("aria-pressed", String(initialGraphical));
  if (initialGraphical) show(true);
  return group;
}

export interface StripReviewRecord {
  parts: readonly {
    id: string;
    name: string;
    role: string;
    length?: number;
    range?: string;
    strand?: 1 | -1 | 0;
    start?: number;
    end?: number;
    fivePrimeOverhang?: string;
    threePrimeOverhang?: string;
    note?: string;
  }[];
  junctions: readonly {
    upstreamPartId: string;
    downstreamPartId: string;
    ok?: boolean;
    label?: string;
    reason?: string;
    upstreamEnd?: string;
    downstreamEnd?: string;
    kind?: SchemeLink["kind"];
  }[];
  topology?: "circular" | "linear";
  summary?: string;
}

export interface StripReviewOptions {
  standardLabel?: string;
  editor?: SchemeVisualEditor;
  onToggle?: (graphical: boolean) => void;
  onVisualMount?: (visual: SchemeVisual) => void;
  onAfterUpdate?: (visual: SchemeVisual, record: StripReviewRecord) => void;
}

/** Mount a Strip | Graphical switcher backed by a live, optionally editable SchemeVisual. */
export function mountStripReview(header: HTMLElement, strip: HTMLElement, options?: StripReviewOptions) {
  const host = element(strip.parentElement!, "div", "mount");
  host.hidden = true;
  let data: SchemePresentation | undefined;
  let latestRecord: StripReviewRecord | undefined;
  let visual: SchemeVisual | undefined;
  const display = () => {
    if (!data || host.hidden) return;
    if (!visual) {
      visual = new SchemeVisual(host, data, options?.editor);
      options?.onVisualMount?.(visual);
    } else {
      visual.update(data);
    }
    if (latestRecord) options?.onAfterUpdate?.(visual, latestRecord);
  };
  schemeSwitch(header, options?.standardLabel ?? "Strip", graphical => {
    strip.hidden = graphical;
    host.hidden = !graphical;
    options?.onToggle?.(graphical);
    display();
  });
  return (record: StripReviewRecord) => {
    latestRecord = record;
    const positions = new Map(record.parts.map((part, i) => [part.id, i]));
    const links: SchemeLink[] = [];
    for (const junction of record.junctions) {
      const from = positions.get(junction.upstreamPartId);
      const to = positions.get(junction.downstreamPartId);
      if (from === undefined || to === undefined) continue;
      const status = junction.ok === true ? "reported" : junction.ok === false ? "warning" : "unknown";
      links.push({
        from,
        to,
        status,
        ...(junction.label ? { label: junction.label } : {}),
        ...(junction.reason ? { reason: junction.reason } : {}),
        ...(junction.upstreamEnd ? { upstreamEnd: junction.upstreamEnd } : {}),
        ...(junction.downstreamEnd ? { downstreamEnd: junction.downstreamEnd } : {}),
        ...(junction.kind ? { kind: junction.kind } : {}),
      });
    }
    data = {
      source: "Current list",
      topology: record.topology,
      summary: record.summary,
      items: record.parts.map(part => ({
        id: part.id,
        name: part.name,
        kind: part.role,
        ...(part.length && part.length > 0 ? { length: part.length } : {}),
        ...(part.range ? { range: part.range } : {}),
        ...(part.strand !== undefined ? { strand: part.strand } : {}),
        ...(part.start !== undefined ? { start: part.start } : {}),
        ...(part.end !== undefined ? { end: part.end } : {}),
        ...((part.fivePrimeOverhang || part.threePrimeOverhang)
          ? { ends: { fivePrime: part.fivePrimeOverhang, threePrime: part.threePrimeOverhang } }
          : {}),
        ...(part.note ? { note: part.note } : {}),
      })),
      links,
    };
    display();
  };
}
