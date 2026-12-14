/**
 * map-input.ts — pointer and keyboard conventions shared by the circular and
 * linear maps, as in graphics editors:
 *
 *   - Pinch, Command/Control + wheel and Option/Alt + wheel zoom at the pointer.
 *   - A plain wheel pans a zoomed map; at Fit it scrolls the surrounding pane.
 *   - Holding Space over (or in) a map is a temporary hand tool: a grab cursor,
 *     and a drag pans instead of selecting. Releasing Space restores the tool.
 *   - With a map focused, Command/Control + = / - / 0 zoom in, out and to Fit.
 *
 * Zero imports from Obsidian — unit-testable in plain Node.
 */

// ── Wheel zoom guardrails ───────────────────────────────────────────────────

/**
 * Wheel-zoom guardrails, exported so the contract is unit-testable.
 *
 * `WHEEL_ZOOM_MAX_DELTA` bounds the raw (deltaMode-normalized) delta a single
 * event may contribute, so an OS that reports one flick as `deltaY: 4000`
 * cannot traverse the whole scale range in a single event. `WHEEL_ZOOM_EXPONENT`
 * turns that bounded delta into a multiplicative factor, which is then held
 * inside [`WHEEL_ZOOM_MIN_FACTOR`, `WHEEL_ZOOM_MAX_FACTOR`] so one mouse notch
 * is a ~10% step while a high-resolution trackpad's many small deltas stay
 * proportionally gentler instead of each counting as a full notch.
 *
 * A trackpad pinch reaches the page as Control + wheel events whose deltas sum
 * to -100 x ln(finger scale) (Chromium). `WHEEL_ZOOM_PINCH_EXPONENT` (1/100)
 * makes the map follow the fingers 1:1. A pinch-sized event (|deltaY| under
 * `WHEEL_ZOOM_PINCH_MAX_DELTA`) is held only inside the wider
 * [`WHEEL_ZOOM_PINCH_MIN_FACTOR`, `WHEEL_ZOOM_PINCH_MAX_FACTOR`] window, so a
 * fast pinch still totals the finger scale; a larger Control delta is a mouse
 * notch and keeps the 10% step.
 */
export const WHEEL_ZOOM_MAX_DELTA = 120;
export const WHEEL_ZOOM_EXPONENT = 0.0015;
export const WHEEL_ZOOM_PINCH_EXPONENT = 0.01;
export const WHEEL_ZOOM_MIN_FACTOR = 0.9;
export const WHEEL_ZOOM_MAX_FACTOR = 1.1;
export const WHEEL_ZOOM_PINCH_MAX_DELTA = 50;
export const WHEEL_ZOOM_PINCH_MIN_FACTOR = 0.67;
export const WHEEL_ZOOM_PINCH_MAX_FACTOR = 1.5;

/**
 * Convert one wheel event's delta into a bounded multiplicative zoom factor.
 *
 * `deltaMode` 1 (lines) and 2 (pages) are normalized to pixels first, because
 * Firefox reports `deltaY: 3` for the same notch Chrome reports as `deltaY:
 * 100`. A negative delta (scroll up / pinch open) zooms in, so the factor is
 * greater than 1; a positive delta zooms out.
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0, pinch = false): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
  if (pinch && deltaMode === 0 && Math.abs(deltaY) < WHEEL_ZOOM_PINCH_MAX_DELTA) {
    return Math.max(
      WHEEL_ZOOM_PINCH_MIN_FACTOR,
      Math.min(WHEEL_ZOOM_PINCH_MAX_FACTOR, Math.exp(-deltaY * WHEEL_ZOOM_PINCH_EXPONENT)),
    );
  }
  const deltaMultiplier = deltaMode === 1 ? 16 : deltaMode === 2 ? 120 : 1;
  const boundedDelta = Math.max(
    -WHEEL_ZOOM_MAX_DELTA,
    Math.min(WHEEL_ZOOM_MAX_DELTA, deltaY * deltaMultiplier),
  );
  const exponent = pinch && deltaMode === 0 ? WHEEL_ZOOM_PINCH_EXPONENT : WHEEL_ZOOM_EXPONENT;
  return Math.max(
    WHEEL_ZOOM_MIN_FACTOR,
    Math.min(WHEEL_ZOOM_MAX_FACTOR, Math.exp(-boundedDelta * exponent)),
  );
}

/** A wheel that zooms the map: pinch (Control), Command, or Option/Alt. */
export function isMapZoomWheel(ev: WheelEvent): boolean {
  return ev.ctrlKey || ev.metaKey || ev.altKey;
}

/** The zoom factor of a zooming wheel event; a bare Control wheel is a pinch. */
export function mapWheelZoomFactor(ev: WheelEvent): number {
  return wheelZoomFactor(ev.deltaY, ev.deltaMode, ev.ctrlKey && !ev.metaKey && !ev.altKey);
}

/**
 * A plain wheel's pan in CSS pixels. Shift + vertical wheel pans sideways
 * (macOS already reports it as deltaX); line and page deltas are scaled.
 */
export function mapWheelPanDelta(ev: WheelEvent, pagePx: number): { dx: number; dy: number } {
  const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? pagePx : 1;
  let dx = (ev.deltaX || 0) * unit;
  let dy = (ev.deltaY || 0) * unit;
  if (ev.shiftKey && dx === 0) {
    dx = dy;
    dy = 0;
  }
  return { dx, dy };
}

// ── Shift + click on a feature ──────────────────────────────────────────────

/**
 * The selection a Shift + click on a feature makes: the shortest stretch that
 * holds both the current selection and the whole feature, as inclusive 1-based
 * start and end bases. On a circular molecule either range may wrap the
 * origin (start > end), and so may the result; when the two together cover
 * the molecule the result is all of it. On a linear molecule, or a linear
 * rail, neither may wrap, and a wrapped one gives null (the caller extends to
 * the clicked base instead).
 */
export function rangeCoveringFeature(
  selection: { startBp: number; endBp: number },
  feature: { start: number; end: number },
  length: number,
  circular: boolean,
): [number, number] | null {
  if (!circular) {
    if (selection.startBp > selection.endBp || feature.start > feature.end) return null;
    return [Math.min(selection.startBp, feature.start), Math.max(selection.endBp, feature.end)];
  }
  if (!(length > 0)) return null;
  const base = (bp: number) => ((Math.round(bp) - 1) % length + length) % length + 1;
  const span = (from: number, to: number) => ((to - from + length) % length) + 1;
  const ranges: Array<[number, number]> = [[base(selection.startBp), base(selection.endBp)], [base(feature.start), base(feature.end)]];
  /** Whether `[start, end]` (clockwise) holds `[from, to]`. */
  const holds = ([start, end]: [number, number], [from, to]: [number, number]) =>
    ((from - start + length) % length) + span(from, to) <= span(start, end);
  const [[selStart, selEnd], [featStart, featEnd]] = ranges;
  // The end moves before the start, as for a Shift + click on a base.
  let best: [number, number] | null = null;
  for (const candidate of [[selStart, selEnd], [selStart, featEnd], [featStart, selEnd], [featStart, featEnd]] as Array<[number, number]>) {
    if (!ranges.every((range) => holds(candidate, range))) continue;
    if (!best || span(...candidate) < span(...best)) best = candidate;
  }
  return best ?? [1, length];
}

// ── Keyboard zoom ───────────────────────────────────────────────────────────

/**
 * The zoom a key asks of a focused map: + / = zoom in, - zoom out, 0 Fit,
 * with or without Command/Control. Option/Alt combinations are left alone.
 */
export function mapZoomKeyAction(ev: KeyboardEvent): "in" | "out" | "fit" | null {
  if (ev.altKey || ev.isComposing) return null;
  switch (ev.key) {
    case "+":
    case "=":
      return "in";
    case "-":
    case "_":
      return "out";
    case "0":
      return "fit";
  }
  if (!ev.ctrlKey && !ev.metaKey) return null;
  // Layouts that report another character for these keys under a modifier.
  if (ev.code === "Equal" || ev.code === "NumpadAdd") return "in";
  if (ev.code === "Minus" || ev.code === "NumpadSubtract") return "out";
  if (ev.code === "Digit0" || ev.code === "Numpad0") return "fit";
  return null;
}

// ── Space: the temporary hand tool ──────────────────────────────────────────

interface SpacePanSurface {
  el: Element;
  hovered: boolean;
  seenConnected: boolean;
  onChange: (held: boolean) => void;
  release: () => void;
}

interface SpacePanDocument {
  held: boolean;
  surfaces: Set<SpacePanSurface>;
  off: () => void;
}

const spacePanDocuments = new WeakMap<Document, SpacePanDocument>();
// Which map zoom button a document's last press, since any Tab, was on (by its role, so the copy a redraw puts in
// its place counts too): that button does not keep Space. It outlives the document's listeners, which a map
// redrawn by that press drops and adds again.
const zoomPressed = new WeakMap<Document, string | false>();
const zoomRole = (el: Element | null | undefined): string | false => {
  const button = el?.closest(".molbio-map-navigation-button");
  return button ? button.classList[1] ?? "" : false;
};

export interface SpacePan {
  /** Whether Space is held as the hand tool now. */
  held(): boolean;
  /** Stop tracking this surface; the last one removes the document listeners. */
  release(): void;
}

/** Focused elements that give Space a meaning of their own (press, toggle, type). */
const SPACE_OWNING_CONTROLS = [
  "a[href]", "button", "input", "select", "textarea", "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='button']", "[role='checkbox']", "[role='link']", "[role='menuitem']",
  "[role='option']", "[role='radio']", "[role='switch']", "[role='tab']",
].join(", ");

/**
 * Track Space as the hand tool for one map surface. The state lives with the
 * document, so a map that re-renders while Space is held stays in hand mode.
 * Space engages when focus is in a map, or when the pointer is over one and
 * focus rests elsewhere in that map's own view (or nowhere). A focused
 * control keeps Space. Engaged, it cancels the key's default (page scroll).
 * Losing window focus releases it, so it cannot stick.
 */
export function trackSpacePan(el: Element, onChange: (held: boolean) => void): SpacePan {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  let state = spacePanDocuments.get(doc);
  if (!state && win) {
    const created: SpacePanDocument = { held: false, surfaces: new Set(), off: () => {} };
    const NodeCtor = win.Node;
    const ElementCtor = win.Element;
    const set = (held: boolean) => {
      if (created.held === held) return;
      created.held = held;
      for (const surface of [...created.surfaces]) {
        if (!surface.el.isConnected) {
          surface.hovered = false;
          if (surface.seenConnected) surface.release();
          continue;
        }
        surface.seenConnected = true;
        surface.onChange(held);
      }
      if (!held && created.surfaces.size === 0) created.off();
    };
    const engages = (target: EventTarget | null): boolean => {
      const focused = target instanceof ElementCtor ? target : null;
      // A map zoom button the pointer pressed does not keep Space: Space+drag still pans the map under the
      // pointer. One reached by the keyboard keeps Space, which presses it.
      if (focused?.closest(SPACE_OWNING_CONTROLS) && !(zoomPressed.get(doc) !== false && zoomPressed.get(doc) === zoomRole(focused))) return false;
      const unfocused = !focused || focused === doc.body || focused === doc.documentElement;
      for (const surface of [...created.surfaces]) {
        if (!surface.el.isConnected) {
          surface.hovered = false;
          if (surface.seenConnected) surface.release();
          continue;
        }
        surface.seenConnected = true;
        if (target instanceof NodeCtor && surface.el.contains(target)) return true;
        // A map redrawn under a still pointer has had no pointerenter yet.
        if (!surface.hovered && !surface.el.matches(":hover")) continue;
        const view = surface.el.closest(".workspace-leaf-content, .modal") ?? doc.body;
        if (unfocused || view.contains(focused)) return true;
      }
      return false;
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Tab") zoomPressed.set(doc, false);
      if (ev.code !== "Space" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (!created.held && (ev.repeat || !engages(ev.target))) return;
      ev.preventDefault();
      set(true);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.code !== "Space" || !created.held) return;
      ev.preventDefault();
      set(false);
    };
    const release = () => set(false);
    const pressed = (ev: Event) => { zoomPressed.set(doc, zoomRole(ev.target instanceof ElementCtor ? ev.target : null)); };
    win.addEventListener("pointerdown", pressed, true);
    win.addEventListener("keydown", onKeyDown, true);
    win.addEventListener("keyup", onKeyUp, true);
    win.addEventListener("blur", release);
    doc.addEventListener("visibilitychange", release);
    created.off = () => {
      spacePanDocuments.delete(doc);
      win.removeEventListener("pointerdown", pressed, true);
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("keyup", onKeyUp, true);
      win.removeEventListener("blur", release);
      doc.removeEventListener("visibilitychange", release);
    };
    spacePanDocuments.set(doc, created);
    state = created;
  }
  if (!state) return { held: () => false, release: () => {} };
  const owner = state;
  let released = false;
  const enter = () => {
    if (el.isConnected) surface.seenConnected = true;
    surface.hovered = true;
  };
  const leave = () => { surface.hovered = false; };
  const releaseSurface = () => {
    if (released) return;
    released = true;
    el.removeEventListener("pointerenter", enter);
    el.removeEventListener("pointerleave", leave);
    owner.surfaces.delete(surface);
    // A map that re-renders under a held Space drops its old surface before
    // the new one registers: keep listening until Space is released.
    if (owner.surfaces.size === 0 && !owner.held) owner.off();
  };
  const surface: SpacePanSurface = {
    el,
    hovered: false,
    seenConnected: el.isConnected,
    onChange,
    release: releaseSurface,
  };
  el.addEventListener("pointerenter", enter);
  el.addEventListener("pointerleave", leave);
  owner.surfaces.add(surface);
  onChange(owner.held);
  return {
    held: () => owner.held,
    release: releaseSurface,
  };
}

/** Class for a surface while Space is held (grab cursor). */
export const MAP_GRAB_CLASS = "molbio-map-grab";
/** Class for a surface while a pan drag runs (grabbing cursor). */
export const MAP_PANNING_CLASS = "molbio-panning";
/** Class for a map while a drag draws a new selection: the committed one hides. */
export const MAP_RANGE_DRAG_CLASS = "is-range-dragging";

/**
 * Sets a map's committed selection aside while a drag draws a new one:
 * its overlay hides (by MAP_RANGE_DRAG_CLASS) and the selected feature, name
 * or cut loses its marks, so the two selections never show at once. The
 * returned function ends this. With `restore` (a cancelled drag) the old
 * selection comes back as it was; otherwise the host draws the new one.
 * `repaint` runs after marks change (names inside bars take their ink from the bar).
 */
export function setMapSelectionAside(svg: SVGSVGElement, repaint?: () => void): (restore: boolean) => void {
  svg.classList.add(MAP_RANGE_DRAG_CLASS);
  const marks = ["is-selected", "is-dimmed", "is-highlighted"];
  const stripped = Array.from(svg.querySelectorAll(".is-selected, .is-dimmed"), (el) => {
    const had = marks.filter((mark) => el.classList.contains(mark));
    el.classList.remove(...had);
    return { el, had };
  });
  if (stripped.length) repaint?.();
  return (restore) => {
    svg.classList.remove(MAP_RANGE_DRAG_CLASS);
    if (!restore || !stripped.length) return;
    for (const { el, had } of stripped) el.classList.add(...had);
    repaint?.();
  };
}
