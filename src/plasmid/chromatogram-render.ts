/**
 * chromatogram-render.ts — DOM renderer for Sanger trace chromatograms.
 *
 * Uses Canvas2D for high-performance trace polylines and an SVG overlay for
 * base call letters (which need to be CSS-themeable for dark mode).
 *
 * No Obsidian imports — only standard DOM APIs.
 */

import type { ChromatogramLayout } from "./chromatogram-layout";

// ────────────────────────────────────────────────────────────────────────────
// Public constants
// ────────────────────────────────────────────────────────────────────────────

/**
 * Standard base colors for chromatogram display (fallback values).
 * These are used when the CSS custom properties `--molbio-chrom-base-{a,c,g,t}`
 * are not available (e.g. in unit tests or before stylesheets load).
 *
 * At runtime, `resolveBaseColors()` reads the actual colors from a DOM element's
 * computed style, so dark-mode overrides in styles.css take effect on the canvas.
 * These are the light-theme values. A is the darker green (4.1:1 on the white
 * trace lane); the dark theme restores #4caf50 for A and #e0e0e0 for G in CSS.
 */
export const BASE_COLORS: Record<string, string> = {
  A: "#388e3c",  // green
  C: "#2196f3",  // blue
  G: "#212121",  // near-black (dark mode override via CSS)
  T: "#f44336",  // red
};

/** Fallback color for unknown bases (N, degenerate, etc.). */
const DEFAULT_BASE_COLOR = "#9e9e9e";

/**
 * Resolve base colors from CSS custom properties on the given element.
 * Falls back to `BASE_COLORS` if the properties are unset or empty.
 *
 * The canvas 2D context does not inherit CSS, so we must read the vars once
 * per render and pass them as explicit stroke colors.
 *
 * A host that is not in the document yet has no theme ancestors: its vars
 * read empty (or light). Every override is
 * keyed to `body` classes, so a hidden probe host under `body` reads the
 * colours the host will have once it is attached.
 */
function resolveBaseColors(el: Element): Record<string, string> {
  const body = el.ownerDocument?.body;
  let probe: HTMLElement | null = null;
  if (!el.isConnected && body) {
    probe = body.ownerDocument.createElement("div");
    probe.className = "molbio-chrom-host";
    probe.hide();
    body.appendChild(probe);
  }
  try {
    const style = getComputedStyle(probe ?? el);
    const read = (varName: string, fallback: string): string => {
      const v = style.getPropertyValue(varName).trim();
      return v || fallback;
    };
    const colors: Record<string, string> = {
      A: read("--molbio-chrom-base-a", BASE_COLORS.A),
      C: read("--molbio-chrom-base-c", BASE_COLORS.C),
      G: read("--molbio-chrom-base-g", BASE_COLORS.G),
      T: read("--molbio-chrom-base-t", BASE_COLORS.T),
    };
    // A theme that cannot tell the four traces apart by hue (Monotone) can give one a line pattern: the dash
    // and the width are read the same way, under "dash:A" and "width:A", and only when the theme sets them.
    for (const base of ["A", "C", "G", "T"]) {
      const dash = read(`--molbio-chrom-dash-${base.toLowerCase()}`, "");
      const width = read(`--molbio-chrom-width-${base.toLowerCase()}`, "");
      if (dash) colors[`dash:${base}`] = dash;
      if (width) colors[`width:${base}`] = width;
    }
    return colors;
  } finally {
    probe?.remove();
  }
}

interface TracePaint {
  layout: ChromatogramLayout;
  canvasWidth: number;
  traceHeight: number;
  lineWidth: number;
  colors: string;
}

/** The last paint of each trace container, so a theme change can repaint it. */
const tracePaints = new WeakMap<HTMLElement, TracePaint>();
const themeWatchedDocuments = new WeakSet<Document>();

/** Repaint every painted trace in this document whose base colours changed. */
function repaintTracesForTheme(doc: Document): void {
  for (const container of Array.from(doc.querySelectorAll<HTMLElement>(".molbio-chrom-container"))) {
    const paint = tracePaints.get(container);
    if (!paint) continue;
    const colors = resolveBaseColors(container);
    if (JSON.stringify(colors) === paint.colors) continue;
    paintTraces(
      container,
      container.querySelector<SVGSVGElement>(":scope > svg.molbio-chrom-overlay"),
      paint.layout,
      paint.canvasWidth,
      paint.traceHeight,
      colors,
      paint.lineWidth,
      container.querySelector<HTMLCanvasElement>(":scope > canvas.molbio-chrom-canvas") ?? undefined,
    );
  }
}

/** A theme switch changes `body` classes; the canvas does not follow CSS on its own. */
function watchThemeChanges(doc: Document): void {
  const Observer = doc.defaultView?.MutationObserver;
  if (!Observer || !doc.body || themeWatchedDocuments.has(doc)) return;
  themeWatchedDocuments.add(doc);
  new Observer(() => repaintTracesForTheme(doc))
    .observe(doc.body, { attributes: true, attributeFilter: ["class"] });
}

// ────────────────────────────────────────────────────────────────────────────
// Quality class helper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Return a CSS class for a phred quality score:
 *   Q ≥ 30  → molbio-chrom-q-high
 *   Q ≥ 20  → molbio-chrom-q-med
 *   Q < 20  → molbio-chrom-q-low
 */
export function qualityToClass(q: number): string {
  if (q >= 30) return "molbio-chrom-q-high";
  if (q >= 20) return "molbio-chrom-q-med";
  return "molbio-chrom-q-low";
}

// ────────────────────────────────────────────────────────────────────────────
// Canvas drawing
// ────────────────────────────────────────────────────────────────────────────

/** Draw all trace polylines onto the canvas using Canvas2D. */
function drawTraces(
  ctx: CanvasRenderingContext2D,
  layout: ChromatogramLayout,
  canvasWidth: number,
  traceHeight: number,
  colors: Record<string, string>,
  lineWidth: number,
  xOffset = 0,
): void {
  ctx.clearRect(0, 0, canvasWidth, traceHeight);
  // A pattern set for one trace must not outlast it (the context is kept between redraws).
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);

  for (const trace of layout.traces) {
    if (trace.points.length < 2) continue;

    ctx.beginPath();
    ctx.strokeStyle = colors[trace.base] ?? DEFAULT_BASE_COLOR;
    ctx.lineWidth = lineWidth;
    const widthOverride = traceWidthOverride(colors, trace.base);
    if (widthOverride !== null) ctx.lineWidth = widthOverride;
    const dash = traceDashPattern(colors[`dash:${trace.base}`]);
    if (dash && typeof ctx.setLineDash === "function") ctx.setLineDash(dash);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const first = trace.points[0];
    ctx.moveTo(first.x - xOffset, first.y);
    for (let i = 1; i < trace.points.length; i++) {
      ctx.lineTo(trace.points[i].x - xOffset, trace.points[i].y);
    }
    ctx.stroke();
    if (dash && typeof ctx.setLineDash === "function") ctx.setLineDash([]);
  }
}

/** A trace's dash pattern from the theme's "8 4" style text: positive lengths, or null for a solid line. */
export function traceDashPattern(text: string | undefined): number[] | null {
  if (!text) return null;
  const parts = text.trim().split(/[\s,]+/).map(Number);
  return parts.length > 0 && parts.every((n) => Number.isFinite(n) && n >= 0) && parts.some((n) => n > 0) ? parts : null;
}

/** A trace's line width when the theme sets one for that base (it replaces the render's), else null. */
function traceWidthOverride(colors: Record<string, string>, base: string): number | null {
  const width = Number(colors[`width:${base}`]);
  return Number.isFinite(width) && width > 0 ? width : null;
}

/** Draw traces using SVG polyline elements (Canvas2D fallback). */
function drawTracesSvg(
  svg: SVGSVGElement,
  layout: ChromatogramLayout,
  canvasWidth: number,
  traceHeight: number,
  colors: Record<string, string>,
  lineWidth: number,
): void {
  // Remove old polylines
  const existing = svg.querySelectorAll("polyline.molbio-chrom-trace");
  existing.forEach((el) => el.remove());

  for (const trace of layout.traces) {
    if (trace.points.length < 2) continue;

    const polyline = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    polyline.classList.add("molbio-chrom-trace");

    const pointsAttr = trace.points
      .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(" ");
    polyline.setAttribute("points", pointsAttr);
    polyline.setAttribute("stroke", colors[trace.base] ?? DEFAULT_BASE_COLOR);
    polyline.setAttribute("fill", "none");
    polyline.setAttribute("stroke-width", String(lineWidth));
    const widthOverride = traceWidthOverride(colors, trace.base);
    if (widthOverride !== null) polyline.setAttribute("stroke-width", String(widthOverride));
    const dash = traceDashPattern(colors[`dash:${trace.base}`]);
    if (dash) polyline.setAttribute("stroke-dasharray", dash.join(" "));
    polyline.setAttribute("stroke-linecap", "round");
    polyline.setAttribute("stroke-linejoin", "round");

    svg.appendChild(polyline);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// SVG overlay (base letters + quality bars + ticks)
// ────────────────────────────────────────────────────────────────────────────

const BASE_LABEL_Y = 16;     // px from top of overlay for base letters
const BASE_LABEL_HALF_WIDTH = 4; // half a 12 px monospace letter
const TICK_LABEL_Y = 30;     // px from top for tick labels
export const BASE_LABEL_MIN_GAP_PX = 8;
export const TICK_LABEL_MIN_GAP_PX = 44;

export function selectVisibleBaseLabels(
  basePairs: ChromatogramLayout["basePairs"],
  minGapPx: number = BASE_LABEL_MIN_GAP_PX,
): ChromatogramLayout["basePairs"] {
  const visible: ChromatogramLayout["basePairs"] = [];
  let lastX = Number.NEGATIVE_INFINITY;
  for (const bp of basePairs) {
    if (!Number.isFinite(bp.x)) continue;
    if (bp.x - lastX < minGapPx) continue;
    visible.push(bp);
    lastX = bp.x;
  }
  return visible;
}

/** Letter centres in a planned row stay this far apart: a 7.4 px letter, then a 2.6 px gap. */
export const PLANNED_BASE_LABEL_PITCH_PX = 10;
/** A planned letter stays this close to its peak, nearer it than to a neighbour's. */
export const PLANNED_BASE_LABEL_MAX_SHIFT_PX = 3;

/** Least-squares positions at least `pitch` apart (pool adjacent violators). */
function spreadLabels(xs: number[], pitch: number, floor: number): number[] {
  const sums: number[] = [];
  const counts: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    let sum = xs[i] - i * pitch;
    let count = 1;
    while (sums.length && sums[sums.length - 1] / counts[counts.length - 1] > sum / count) {
      sum += sums.pop()!;
      count += counts.pop()!;
    }
    sums.push(sum);
    counts.push(count);
  }
  const out: number[] = [];
  for (let b = 0; b < sums.length; b++) {
    for (let k = 0; k < counts[b]; k++) out.push(sums[b] / counts[b] + out.length * pitch);
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.max(out[i], i ? out[i - 1] + pitch : floor);
  return out;
}

/**
 * The trace view's letter row for a whole read at one zoom: base-call index
 * to the letter's offset from its peak, for the calls that keep a letter.
 * It depends only on the zoom and the index, never on the painted slice, so
 * no letter appears or moves while scrolling. Every k-th call by index keeps
 * its letter when calls are closer than the pitch; crowded letters spread by
 * at most PLANNED_BASE_LABEL_MAX_SHIFT_PX; a call that would move further keeps
 * none. `peaksPx` are the calls' peaks in content pixels, in index order.
 */
export function planBaseLabels(peaksPx: readonly number[], pitch = PLANNED_BASE_LABEL_PITCH_PX): Map<number, number> {
  const gaps = peaksPx.slice(1).map((x, i) => x - peaksPx[i]).filter((gap) => gap > 0).sort((a, b) => a - b);
  const stride = gaps.length ? Math.max(1, Math.ceil(pitch / gaps[gaps.length >> 1] - 1e-6)) : 1;
  let kept = peaksPx.map((x, index) => ({ index, x })).filter((c) => Number.isFinite(c.x) && c.index % stride === 0);
  // The read's first letter keeps its half-width inside the left edge.
  const floor = kept[0]?.index === 0 ? Math.max(BASE_LABEL_HALF_WIDTH, kept[0].x) : Number.NEGATIVE_INFINITY;
  const target = (c: { index: number; x: number }) => (c.index === 0 ? floor : c.x);
  let xs = spreadLabels(kept.map(target), pitch, floor);
  const shift = (i: number) => Math.abs(xs[i] - target(kept[i]));
  // In each run of calls that would move too far, the one that moves furthest
  // loses its letter (the later one on a tie), then the row spreads again: of
  // two calls on one peak, the first keeps its letter.
  for (;;) {
    const drop = new Set<number>();
    for (let i = 0; i < kept.length;) {
      if (shift(i) <= PLANNED_BASE_LABEL_MAX_SHIFT_PX) { i++; continue; }
      let worst = i;
      for (; i < kept.length && shift(i) > PLANNED_BASE_LABEL_MAX_SHIFT_PX; i++) if (shift(i) >= shift(worst)) worst = i;
      drop.add(worst);
    }
    if (!drop.size) break;
    kept = kept.filter((_, i) => !drop.has(i));
    xs = spreadLabels(kept.map(target), pitch, floor);
  }
  return new Map(kept.map((c, i) => [c.index, xs[i] - c.x]));
}

/**
 * A tile's planned letters: each at its planned place, kept by that place
 * (its centre inside the tile), not by its peak.
 */
export function placePlannedBaseLabels(
  basePairs: ChromatogramLayout["basePairs"],
  plan: ReadonlyMap<number, number>,
): ChromatogramLayout["basePairs"] {
  const out: ChromatogramLayout["basePairs"] = [];
  for (const bp of basePairs) {
    const offset = plan.get(bp.index);
    if (offset !== undefined && Number.isFinite(bp.x) && bp.x + offset >= 0) out.push({ ...bp, x: bp.x + offset });
  }
  return out;
}

/**
 * Adds to a tile's layout the planned calls whose peak lies just outside the
 * tile but whose letter is drawn inside it, so a letter shifted right stays
 * while its place is on screen.
 */
export function addPlannedEdgeLabels(
  layout: ChromatogramLayout,
  baseCalls: readonly { base: string; peakPosition: number; quality: number }[],
  plan: ReadonlyMap<number, number>,
  viewStart: number,
  samplesPerPixel: number,
  canvasWidth: number,
): void {
  const bps = layout.basePairs;
  const x = (i: number) => (baseCalls[i].peakPosition - viewStart) / samplesPerPixel;
  const pair = (i: number) => ({ index: i, base: baseCalls[i].base, x: x(i), quality: baseCalls[i].quality });
  const drawnIn = (i: number) => plan.has(i) && x(i) + plan.get(i)! >= 0 && x(i) + plan.get(i)! <= canvasWidth;
  const first = bps.length ? bps[0].index : baseCalls.findIndex((c) => c.peakPosition >= viewStart);
  if (first < 0) return;
  const before: ChromatogramLayout["basePairs"] = [];
  for (let i = first - 1; i >= 0 && x(i) >= -PLANNED_BASE_LABEL_MAX_SHIFT_PX; i--) if (drawnIn(i)) before.unshift(pair(i));
  bps.unshift(...before);
  if (!bps.length) return;
  for (let i = bps[bps.length - 1].index + 1; i < baseCalls.length && x(i) <= canvasWidth + PLANNED_BASE_LABEL_MAX_SHIFT_PX; i++) if (drawnIn(i)) bps.push(pair(i));
}

const baseLabelPlans = new WeakMap<SVGSVGElement, ReadonlyMap<number, number>>();

/** Draw this overlay's letters from a plan (the trace view); without one, the greedy row below. */
export function setBaseLabelPlan(overlay: SVGSVGElement, plan: ReadonlyMap<number, number> | null): void {
  if (plan) baseLabelPlans.set(overlay, plan);
  else baseLabelPlans.delete(overlay);
}

export function selectVisibleTickLabels(
  ticks: ChromatogramLayout["ticks"],
  minGapPx: number = TICK_LABEL_MIN_GAP_PX,
): ChromatogramLayout["ticks"] {
  const visible: ChromatogramLayout["ticks"] = [];
  let lastX = Number.NEGATIVE_INFINITY;
  for (const tick of ticks) {
    if (!Number.isFinite(tick.x)) continue;
    if (tick.x - lastX < minGapPx) continue;
    visible.push(tick);
    lastX = tick.x;
  }
  return visible;
}

/** Attribute writes are the hot path on reused nodes — skip no-op sets. */
function setAttrIfChanged(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

interface CachedOverlayBaseNode {
  g: SVGGElement;
  text: SVGTextElement;
}

interface CachedOverlayTickNode {
  g: SVGGElement;
  line: SVGLineElement;
  label: SVGTextElement | null;
}

interface OverlayNodeCache {
  /** Reused <g> nodes keyed by base-call index. */
  bases: Map<number, CachedOverlayBaseNode>;
  /** Reused <g> nodes keyed by position in layout.ticks (tick index). */
  ticks: Map<number, CachedOverlayTickNode>;
}

const overlayNodeCaches = new WeakMap<SVGSVGElement, OverlayNodeCache>();

function buildSvgOverlay(
  overlay: SVGSVGElement,
  layout: ChromatogramLayout,
  traceHeight: number,
): void {
  const svgNS = "http://www.w3.org/2000/svg";

  // Node reuse: recreating hundreds of <g>/<text>/<line> nodes on every
  // scroll frame churns allocations and GC. Instead, nodes are pooled per
  // overlay keyed by base-call index / tick index and updated in place.
  // For a given parsed trace a base index's letter/quality (and a tick's
  // label) never change, but every observable value is still re-asserted on
  // reuse, so the produced DOM is identical to a full rebuild even across
  // trace swaps or hand-made layouts.
  let cache = overlayNodeCaches.get(overlay);
  if (!cache) {
    cache = { bases: new Map(), ticks: new Map() };
    overlayNodeCaches.set(overlay, cache);
  }

  // ── Base call letters ────────────────────────────────────────────────────
  const plan = baseLabelPlans.get(overlay);
  const visibleBasePairs = plan
    ? placePlannedBaseLabels(layout.basePairs, plan)
    : selectVisibleBaseLabels(layout.basePairs);
  overlay.setAttribute("data-culled-base-labels", String(layout.basePairs.length - visibleBasePairs.length));

  // Duplicated base indices cannot occur in layout produced by
  // computeChromatogramLayout; if a hand-made layout contains one, the extra
  // occurrence gets a fresh throwaway node so output still matches a rebuild.
  const frameOnlyBaseNodes: SVGGElement[] = [];
  const seenBaseIdx = new Set<number>();
  for (const bp of visibleBasePairs) {
    const duplicated = seenBaseIdx.has(bp.index);
    let node = duplicated ? undefined : cache.bases.get(bp.index);
    if (!node) {
      const g = document.createElementNS(svgNS, "g") as SVGGElement;
      const text = document.createElementNS(svgNS, "text") as SVGTextElement;
      g.classList.add("molbio-chrom-base", qualityToClass(bp.quality));
      text.setAttribute("text-anchor", "middle");
      text.setAttribute("class", `molbio-chrom-base-letter molbio-chrom-base-${bp.base}`);
      text.textContent = bp.base;
      g.appendChild(text);
      node = { g, text };
      if (!duplicated) cache.bases.set(bp.index, node);
      else frameOnlyBaseNodes.push(g);
    } else {
      const wantGClass = `molbio-chrom-base ${qualityToClass(bp.quality)}`;
      if (node.g.getAttribute("class") !== wantGClass) node.g.setAttribute("class", wantGClass);
      const wantTextClass = `molbio-chrom-base-letter molbio-chrom-base-${bp.base}`;
      if (node.text.getAttribute("class") !== wantTextClass) node.text.setAttribute("class", wantTextClass);
      if (node.text.textContent !== bp.base) node.text.textContent = bp.base;
    }
    // The read's first letter sits on the left edge: keep its half-width inside.
    const labelX = !plan && bp.index === 0 && bp.x >= 0 ? Math.max(bp.x, BASE_LABEL_HALF_WIDTH) : bp.x;
    setAttrIfChanged(node.text, "x", String(labelX.toFixed(1)));
    setAttrIfChanged(node.text, "y", String(BASE_LABEL_Y));
    seenBaseIdx.add(bp.index);
    // Append (moves the node) in iteration order — the final child sequence
    // then matches a full rebuild exactly.
    overlay.appendChild(node.g);
  }
  for (const [idx, node] of cache.bases) {
    if (!seenBaseIdx.has(idx)) {
      node.g.remove();
      cache.bases.delete(idx);
    }
  }

  // ── Tick marks and labels ─────────────────────────────────────────────────
  const visibleTickLabels = new Set(selectVisibleTickLabels(layout.ticks));
  overlay.setAttribute("data-culled-tick-labels", String(layout.ticks.length - visibleTickLabels.size));

  const seenTickIdx = new Set<number>();
  for (let i = 0; i < layout.ticks.length; i++) {
    const tick = layout.ticks[i];
    let node = cache.ticks.get(i);
    if (!node) {
      const g = document.createElementNS(svgNS, "g") as SVGGElement;
      const line = document.createElementNS(svgNS, "line") as SVGLineElement;
      line.setAttribute("y1", String(TICK_LABEL_Y));
      line.setAttribute("class", "molbio-chrom-tick");
      g.appendChild(line);
      node = { g, line, label: null };
      cache.ticks.set(i, node);
    }
    setAttrIfChanged(node.line, "x1", String(tick.x.toFixed(1)));
    setAttrIfChanged(node.line, "x2", String(tick.x.toFixed(1)));
    setAttrIfChanged(node.line, "y2", String(traceHeight));
    if (visibleTickLabels.has(tick)) {
      if (!node.label) {
        const label = document.createElementNS(svgNS, "text") as SVGTextElement;
        label.setAttribute("text-anchor", "middle");
        label.setAttribute("class", "molbio-chrom-tick-label");
        label.textContent = tick.label;
        node.g.appendChild(label); // after the line, matching rebuild order
        node.label = label;
      }
      setAttrIfChanged(node.label, "x", String(tick.x.toFixed(1)));
      setAttrIfChanged(node.label, "y", String(TICK_LABEL_Y));
      if (node.label.textContent !== tick.label) node.label.textContent = tick.label;
    } else if (node.label) {
      node.label.remove();
      node.label = null;
    }
    seenTickIdx.add(i);
    overlay.appendChild(node.g);
  }
  for (const [idx, node] of cache.ticks) {
    if (!seenTickIdx.has(idx)) {
      node.g.remove();
      cache.ticks.delete(idx);
    }
  }

  // Anything not managed above (foreign children such as trim-overlay rects
  // appended by views, or throwaway duplicate nodes) is removed, matching a
  // full rebuild.
  const managedNodes = new Set<Element>();
  for (const node of cache.bases.values()) managedNodes.add(node.g);
  for (const node of cache.ticks.values()) managedNodes.add(node.g);
  for (const g of frameOnlyBaseNodes) managedNodes.add(g);
  for (const child of Array.from(overlay.children)) {
    if (!managedNodes.has(child)) child.remove();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Public render function
// ────────────────────────────────────────────────────────────────────────────

export interface RenderChromatogramOptions {
  /** The trace view's letter row (planBaseLabels); others keep the greedy row. */
  baseLabelPlan?: ReadonlyMap<number, number> | null;
  layout: ChromatogramLayout;
  canvasWidth: number;
  traceHeight: number;
  /** CSS-pixel trace stroke width. Default: 1.25. */
  traceLineWidth?: number;
  /** Called when the user scrolls horizontally. Provides the new viewStart sample index. */
  onScroll?: (newViewStart: number) => void;
  /** Reserved for pinch-zoom; the renderer does not call it yet. */
  onZoom?: (newSamplesPerPixel: number) => void;
}

export interface RenderChromatogramResult {
  container: HTMLElement;
  /** First tile, retained for backward compatibility with update callers. */
  canvas: HTMLCanvasElement;
  /** All bounded backing-store tiles in left-to-right order. */
  canvases: HTMLCanvasElement[];
  baseOverlay: SVGSVGElement;
}

export const MAX_CHROMATOGRAM_CANVAS_PHYSICAL_PX = 16_000;

function canvasDevicePixelRatio(): number {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  return Math.max(1, Math.min(3, dpr));
}

export interface CanvasTile {
  cssLeft: number;
  cssWidth: number;
}

/** Pure tiling helper used by renderer tests and every live trace surface. */
export function computeChromatogramCanvasTiles(
  canvasWidth: number,
  dpr: number,
  maxPhysicalPx = MAX_CHROMATOGRAM_CANVAS_PHYSICAL_PX,
): CanvasTile[] {
  const width = Math.max(1, Math.ceil(Number.isFinite(canvasWidth) ? canvasWidth : 1));
  const safeDpr = Math.max(1, Math.min(3, Number.isFinite(dpr) ? dpr : 1));
  const physicalCap = Math.max(1, Math.floor(maxPhysicalPx));
  const maxCssWidth = Math.max(1, Math.floor(physicalCap / safeDpr));
  const tiles: CanvasTile[] = [];
  for (let left = 0; left < width; left += maxCssWidth) {
    tiles.push({ cssLeft: left, cssWidth: Math.min(maxCssWidth, width - left) });
  }
  return tiles;
}

function configureHiDpiCanvas(
  canvas: HTMLCanvasElement,
  canvasWidth: number,
  traceHeight: number,
  dpr = canvasDevicePixelRatio(),
): number {
  const physicalWidth = Math.max(1, Math.ceil(canvasWidth * dpr));
  const physicalHeight = Math.max(1, Math.ceil(traceHeight * dpr));
  canvas.width = physicalWidth;
  canvas.height = physicalHeight;
  canvas.style.width = `${canvasWidth}px`;
  canvas.style.height = `${traceHeight}px`;
  canvas.dataset.cssWidth = String(canvasWidth);
  canvas.dataset.cssHeight = String(traceHeight);
  canvas.dataset.devicePixelRatio = String(dpr);
  return dpr;
}

function createTraceCanvas(traceLineWidth: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.classList.add("molbio-chrom-canvas");
  canvas.dataset.traceLineWidth = String(traceLineWidth);
  return canvas;
}

function renderCanvasTiles(
  container: HTMLElement,
  layout: ChromatogramLayout,
  canvasWidth: number,
  traceHeight: number,
  colors: Record<string, string>,
  traceLineWidth: number,
  retainedFirst?: HTMLCanvasElement,
): { canvases: HTMLCanvasElement[]; canvasAvailable: boolean } {
  const dpr = canvasDevicePixelRatio();
  const tiles = computeChromatogramCanvasTiles(canvasWidth, dpr);
  const existing = Array.from(
    container.querySelectorAll<HTMLCanvasElement>(":scope > canvas.molbio-chrom-canvas"),
  );
  const canvases: HTMLCanvasElement[] = [];
  let canvasAvailable = true;

  for (let index = 0; index < tiles.length; index++) {
    const tile = tiles[index];
    const canvas = index === 0 && retainedFirst
      ? retainedFirst
      : existing[index] ?? createTraceCanvas(traceLineWidth);
    if (!canvas.parentElement) {
      // Keep every tile below the SVG base-call overlay. Appending later tiles
      // after the SVG would make them the topmost hit/paint layer even though
      // the first tile was correctly below it.
      const overlay = container.querySelector(":scope > svg.molbio-chrom-overlay");
      container.insertBefore(canvas, overlay);
    }
    canvas.dataset.traceLineWidth = String(traceLineWidth);
    canvas.dataset.tileIndex = String(index);
    canvas.dataset.tileCount = String(tiles.length);
    canvas.dataset.tileLeft = String(tile.cssLeft);
    canvas.style.left = `${tile.cssLeft}px`;
    configureHiDpiCanvas(canvas, tile.cssWidth, traceHeight, dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      canvasAvailable = false;
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawTraces(
        ctx,
        layout,
        tile.cssWidth,
        traceHeight,
        colors,
        traceLineWidth,
        tile.cssLeft,
      );
    }
    canvases.push(canvas);
  }

  for (const stale of existing.slice(tiles.length)) {
    stale.width = 0;
    stale.height = 0;
    stale.remove();
  }
  container.dataset.canvasTileCount = String(tiles.length);
  return { canvases, canvasAvailable };
}

/**
 * Render a chromatogram into `host`.
 *
 * Layout:
 *   host (overflow-x: scroll)
 *     └─ container (position: relative, fixed pixel width)
 *          ├─ canvas  (Canvas2D trace polylines)
 *          └─ svg     (base call letters, ticks)
 *
 * If Canvas2D is unavailable, falls back to SVG polylines inside the SVG overlay.
 */
export function renderChromatogram(
  host: HTMLElement,
  options: RenderChromatogramOptions,
): RenderChromatogramResult {
  const { layout, canvasWidth, traceHeight } = options;
  const traceLineWidth = Number.isFinite(options.traceLineWidth)
    ? Math.max(0.75, Math.min(3, options.traceLineWidth as number))
    : 1.25;

  // Clear host
  while (host.firstChild) host.removeChild(host.firstChild);

  // Host: horizontal scroll wrapper
  host.classList.add("molbio-chrom-host");

  // Inner container holds both canvas and SVG at fixed pixel width
  const container = document.createElement("div");
  container.classList.add("molbio-chrom-container");
  container.style.width = `${canvasWidth}px`;
  container.style.height = `${traceHeight}px`;

  // ── Canvas tiles for trace polylines ─────────────────────────────────────
  // Chromium caps a canvas backing-store dimension at 16,384 physical pixels.
  // A normal 800 bp read at 14 CSS px/base already exceeds that at DPR 2, so
  // every live surface uses bounded side-by-side tiles.
  const canvas = createTraceCanvas(traceLineWidth);

  // ── SVG overlay for base letters and ticks ───────────────────────────────
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg") as SVGSVGElement;
  svg.classList.add("molbio-chrom-overlay");
  svg.setAttribute("width",  String(canvasWidth));
  svg.setAttribute("height", String(traceHeight));

  container.appendChild(canvas);
  container.appendChild(svg);
  host.appendChild(container);

  // ── Build SVG base call overlay, then the traces in the theme's colours ──
  if (options.baseLabelPlan) baseLabelPlans.set(svg, options.baseLabelPlan);
  buildSvgOverlay(svg, layout, traceHeight);
  const canvases = paintTraces(
    container,
    svg,
    layout,
    canvasWidth,
    traceHeight,
    resolveBaseColors(host),
    traceLineWidth,
    canvas,
  );

  return { container, canvas, canvases, baseOverlay: svg };
}

/**
 * Draw the traces into the container's canvas tiles (SVG polylines when
 * Canvas2D is unavailable) and record the paint for a theme repaint.
 */
function paintTraces(
  container: HTMLElement,
  overlay: SVGSVGElement | null,
  layout: ChromatogramLayout,
  canvasWidth: number,
  traceHeight: number,
  colors: Record<string, string>,
  lineWidth: number,
  retainedFirst?: HTMLCanvasElement,
): HTMLCanvasElement[] {
  const tileResult = renderCanvasTiles(
    container,
    layout,
    canvasWidth,
    traceHeight,
    colors,
    lineWidth,
    retainedFirst,
  );
  if (!tileResult.canvasAvailable && overlay) {
    // Canvas unavailable — draw traces in SVG after the overlay has cleared.
    drawTracesSvg(overlay, layout, canvasWidth, traceHeight, colors, lineWidth);
  }
  tracePaints.set(container, { layout, canvasWidth, traceHeight, lineWidth, colors: JSON.stringify(colors) });
  watchThemeChanges(container.ownerDocument);
  return tileResult.canvases;
}

/**
 * Update (re-draw) an existing chromatogram without rebuilding the DOM tree.
 * Call this when the layout changes due to scroll or zoom.
 */
export function updateChromatogram(
  canvas: HTMLCanvasElement,
  overlay: SVGSVGElement,
  layout: ChromatogramLayout,
  canvasWidth: number,
  traceHeight: number,
  traceLineWidth?: number,
): void {
  const colors = resolveBaseColors(canvas);
  const container = canvas.parentElement as HTMLElement | null;
  if (container) {
    container.style.width = `${canvasWidth}px`;
    container.style.height = `${traceHeight}px`;
  }
  overlay.setAttribute("width", String(canvasWidth));
  overlay.setAttribute("height", String(traceHeight));
  const resolvedLineWidth = Number.isFinite(traceLineWidth)
    ? Math.max(0.75, Math.min(3, traceLineWidth as number))
    : Math.max(0.75, Math.min(3, Number(canvas.dataset.traceLineWidth) || 1.25));
  canvas.dataset.traceLineWidth = String(resolvedLineWidth);
  buildSvgOverlay(overlay, layout, traceHeight);
  if (!container) return;
  paintTraces(container, overlay, layout, canvasWidth, traceHeight, colors, resolvedLineWidth, canvas);
}
