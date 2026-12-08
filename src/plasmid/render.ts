import { fitMapText, graphemes, mapTextWidth, nameInkCentreDyEm } from "../util/graphemes";
/**
 * render.ts — turn a `LayoutResult` into an SVG DOM tree.
 *
 * This module knows nothing about bio or math. It receives fully-computed
 * path strings, tick positions, and label coordinates, and paints them into
 * SVG elements using the CSS classes defined in `styles.css`.
 *
 * The only JS-side color decision is resolving `colorOverride` (an explicit
 * per-feature color from the YAML) over `colorVar` (a CSS custom-property
 * name). Everything else — light/dark mode, font sizes, hover state — lives
 * in CSS.
 *
 * Element order in the SVG (back → front) matters for z-index:
 *   1. backbone circle
 *   2. tick lines + tick labels
 *   3. feature arcs
 *   4. restriction site ticks (with accessible labels)
 *   4a. enzyme-label leaders
 *   4c. heatmap ring (optional, behind labels)
 *   5. label leaders
 *   6. feature labels
 *   7. center name / length / topology
 *   8. zoom indicator overlay (top-right corner)
 *
 * Selection and navigation:
 *   - The SVG viewBox is recomputed from the Viewport on every render.
 *   - Pinch and Command/Control/Option-wheel zoom toward the cursor. A plain
 *     wheel pans a zoomed map and scrolls the pane at Fit (see map-input.ts).
 *   - Left-button drag selects a base range when the caller supplies a range
 *     callback; Shift extends the current selection. Space or middle-button
 *     drag pans.
 *   - Double-click on empty area zooms in one step at the pointer (Option/Alt:
 *     out). Command/Control + = / - / 0 zoom a focused map.
 *   - Feature arc and restriction tick clicks still bubble to the existing
 *     click handlers; a drag suppresses their synthetic click.
 *   - Click vs. drag distinction: a mousedown that moves more than 3 px
 *     before mouseup is a drag; less than 3 px is a click.
 */

import type { LayoutResult, MeasuredNameInk, RenderedLabel, RenderedTick, Viewport } from "./types";
import { bpToAngle, formatCenterName, centerNameLines, centerNameMaxWidth, isPointFeature, labelBoxClearsRing, labelLeaderAttachPoint } from "./layout";
import {
  DEFAULT_VIEWPORT,
  clampInteractiveMapScale,
  clampScale,
} from "./types";
import { renderHeatmapRing } from "./heatmap-render";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { featureClassForType } from "./colors";
import { applyInlineMapInk, wireInlineMapInkListeners } from "../view/svg-export-style";
import { unnamedMapNames } from "../view/export-unnamed-names";
import { escapeClosedMenu } from "../view/workbench-menu-escape";
import { wirePrimerArrow } from "./primer-arrow-interaction";
import {
  MAP_GRAB_CLASS,
  MAP_PANNING_CLASS,
  isMapZoomWheel,
  mapWheelPanDelta,
  mapWheelZoomFactor,
  mapZoomKeyAction,
  rangeCoveringFeature,
  setMapSelectionAside,
  trackSpacePan,
} from "./map-input";

// ── Public render options ───────────────────────────────────────────────────

export interface RenderOptions {
  /**
   * Current viewport. When provided, the SVG viewBox is adjusted so the user
   * sees the zoomed + panned view. Defaults to DEFAULT_VIEWPORT.
   */
  viewport?: Viewport;
  /**
   * Called whenever the user pans or zooms. The caller should store the new
   * viewport, recompute the layout with it, and call renderPlasmid again.
   */
  onViewportChange?: (next: Viewport) => void;
  /** Inclusive 1-based range selected by dragging around the circular map. */
  onRangeSelect?: (startBp: number, endBp: number) => void;
  /** Clear the current map selection when Escape is pressed on the map. */
  onClearSelection?: () => void;
  /** The base at the middle of the selection, which + and − keep in place. */
  zoomFocusBp?: () => number | null;
  /** The current selection (inclusive, 1-based; may wrap), which Shift + click or drag extends. */
  selectionRange?: () => { startBp: number; endBp: number } | null;
  /**
   * Draws a range (inclusive, 1-based; may wrap) as the host's committed
   * selection looks, placed in the SVG or returned unattached to go on top.
   * A select drag previews with it, so
   * the selection looks the same while dragging and after release;
   * without it the drag draws a band on the backbone.
   */
  drawRangeSelection?: (svg: SVGSVGElement, startBp: number, endBp: number) => SVGElement;
  /**
   * Told the range a select drag covers as it changes, and `null` when the
   * drag ends (released or cancelled), so the host can show it live.
   */
  onRangePreview?: (range: { startBp: number; endBp: number } | null) => void;
  /**
   * The currently-selected feature id, used to pre-apply selection CSS
   * classes so re-renders after pan/zoom preserve selection state.
   */
  selectedFeatureId?: string | null;
  /**
   * The currently-highlighted restriction site id.
   */
  highlightedRestrictId?: string | null;
  /**
   * When true, render a feature-density heatmap ring outside the feature ring.
   * Default: false (ring is not drawn).
   */
  showHeatmap?: boolean;
  /** The owning view will cull labels with its own post-layout geometry. */
  deferControlCollisionCulling?: boolean;
  /** The owning view will resolve in-band label ink after finishing its own SVG updates. */
  deferInlineMapInk?: boolean;
  /**
   * The text of a map people read on screen: the centre name wraps to a second line before anything is cut.
   * Where every name goes is the layout's, unchanged. Exports leave this off, so an exported figure keeps its bytes.
   */
  screenText?: boolean;
}

interface MapNavigationControls {
  root: HTMLDivElement;
  zoomOut: HTMLButtonElement;
  reset: HTMLButtonElement;
  scaleReadout: HTMLSpanElement;
  zoomIn: HTMLButtonElement;
}

// ── SVG helpers ─────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
let featureLabelPathId = 0;

/** Create an SVG element of the given tag in the SVG namespace. */
function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  ownerDocument: Document = document,
): SVGElementTagNameMap[K] {
  return ownerDocument.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
}

/** Set multiple attributes in one call. */
function setAttrs(
  el: Element,
  attrs: Record<string, string | number | null | undefined>,
): void {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    el.setAttribute(k, String(v));
  }
}

/**
 * Empty a host element. We don't use `host.empty()` because that's an
 * Obsidian augmentation and this module is importable outside Obsidian.
 */
function clearHost(host: HTMLElement): void {
  while (host.firstChild) host.removeChild(host.firstChild);
}

// ── Wheel zoom guardrails ───────────────────────────────────────────────────
// Shared with the linear map; see map-input.ts.
export {
  WHEEL_ZOOM_MAX_DELTA,
  WHEEL_ZOOM_EXPONENT,
  WHEEL_ZOOM_PINCH_EXPONENT,
  WHEEL_ZOOM_MIN_FACTOR,
  WHEEL_ZOOM_MAX_FACTOR,
  WHEEL_ZOOM_PINCH_MAX_DELTA,
  WHEEL_ZOOM_PINCH_MIN_FACTOR,
  WHEEL_ZOOM_PINCH_MAX_FACTOR,
  wheelZoomFactor,
} from "./map-input";

// ── ViewBox calculation ─────────────────────────────────────────────────────

/**
 * Compute the SVG viewBox string for the given layout extents + viewport.
 *
 * Zoom shrinks the viewBox (smaller viewBox = zoomed in). Pan offsets the
 * viewBox origin. The result keeps the layout centered at scale=1, pan=0.
 *
 *   vbW = extents.width  / scale        — zoomed window width
 *   vbH = extents.height / scale        — zoomed window height
 *   vbX = extents.minX + (extents.width  - vbW) / 2 + panX
 *   vbY = extents.minY + (extents.height - vbH) / 2 + panY
 *
 * panX/panY are in SVG user units; positive panX shifts window right
 * (i.e., the visible area moves to the right → content shifts left).
 */
export function computeViewBox(
  extents: { minX: number; minY: number; width: number; height: number },
  viewport: Viewport,
): string {
  const scale = clampScale(viewport.scale);
  const vbW = extents.width / scale;
  const vbH = extents.height / scale;
  const vbX = extents.minX + (extents.width - vbW) / 2 + viewport.panX;
  const vbY = extents.minY + (extents.height - vbH) / 2 + viewport.panY;
  return `${vbX} ${vbY} ${vbW} ${vbH}`;
}

/**
 * Clamp pan offsets while still allowing users to traverse the whole rendered
 * layout at high zoom. The pan offset is relative to the centered viewBox; the
 * fully-contained edge limit is `(layoutSize - viewBoxSize) / 2`. A 25% viewBox
 * gutter lets labels at the layout edge move inward enough to read while keeping
 * most of the viewport on the map.
 */
export function clampViewportPan(
  extents: { width: number; height: number },
  viewport: Pick<Viewport, "scale">,
  panX: number,
  panY: number,
): { panX: number; panY: number } {
  const scale = clampScale(viewport.scale);
  const vbW = extents.width / scale;
  const vbH = extents.height / scale;
  const maxPanX = Math.max(0, (extents.width - vbW) / 2) + vbW * 0.25;
  const maxPanY = Math.max(0, (extents.height - vbH) / 2) + vbH * 0.25;
  return {
    panX: Math.max(-maxPanX, Math.min(maxPanX, panX)),
    panY: Math.max(-maxPanY, Math.min(maxPanY, panY)),
  };
}

/**
 * Fast path: update only the SVG viewBox attribute without touching the DOM.
 *
 * Used when the viewport changes by pan only (same scale as last full render).
 * The zoom overlay text is also updated because its scale readout is visible
 * during pan when the scale is non-default.
 *
 * Returns true if the update was applied; false if the svg reference is stale
 * (i.e. no longer connected to the DOM), signalling that the caller should
 * fall through to a full re-render.
 */
export function updateViewBox(
  svg: SVGSVGElement,
  extents: { minX: number; minY: number; width: number; height: number },
  viewport: Viewport,
): boolean {
  if (!svg.isConnected) return false;
  const nextViewBox = computeViewBox(extents, viewport);
  if (svg.getAttribute("viewBox") !== nextViewBox) {
    svg.setAttribute("viewBox", nextViewBox);
    renderedMapPannedSvgs.add(svg);
  }
  return true;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

interface RenderedPlasmidLifecycle {
  host: HTMLElement;
  renderedNode: Node;
  cleanup: () => void;
  ownerDocument: Document;
}

const renderedPlasmidLifecycles = new Map<HTMLElement, RenderedPlasmidLifecycle>();

function unregisterRenderedPlasmidLifecycle(entry: RenderedPlasmidLifecycle): void {
  if (renderedPlasmidLifecycles.get(entry.host) === entry) {
    renderedPlasmidLifecycles.delete(entry.host);
  }
}

/**
 * Clean up any tracked interactive maps whose rendered DOM has been detached
 * without an explicit `disposeRenderedPlasmid` call.
 */
function pruneDisconnectedRenderedPlasmids(): void {
  for (const candidate of [...renderedPlasmidLifecycles.values()]) {
    if (candidate.renderedNode.isConnected) continue;
    unregisterRenderedPlasmidLifecycle(candidate);
    candidate.cleanup();
  }
}

/**
 * Explicitly release an interactive map's document listeners and animation
 * frames. Callers that own a long-lived host call this before removing it;
 * disconnected entries are also pruned lazily on registration and interaction.
 */
export function disposeRenderedPlasmid(host: HTMLElement): void {
  const entry = renderedPlasmidLifecycles.get(host);
  if (!entry) return;
  unregisterRenderedPlasmidLifecycle(entry);
  entry.cleanup();
}

/** Read-only lifecycle counters for diagnostics and lifecycle tests. */
export function renderedPlasmidLifecycleStats(): {
  activeMaps: number;
  observedDocuments: number;
} {
  pruneDisconnectedRenderedPlasmids();
  return {
    activeMaps: renderedPlasmidLifecycles.size,
    observedDocuments: 0,
  };
}

function registerRenderedPlasmidLifecycle(
  host: HTMLElement,
  renderedNode: Node,
  cleanup: () => void,
): void {
  pruneDisconnectedRenderedPlasmids();
  disposeRenderedPlasmid(host);
  const ownerDocument = host.ownerDocument;
  const entry: RenderedPlasmidLifecycle = {
    host,
    renderedNode,
    cleanup,
    ownerDocument,
  };
  renderedPlasmidLifecycles.set(host, entry);
}

// ── Main entry ──────────────────────────────────────────────────────────────

/**
 * Render a laid-out plasmid map into the given host element. Empties the
 * host first, then appends a container div + SVG. Returns the SVG element.
 *
 * When `options.onViewportChange` is provided, the SVG gains interactive
 * pan/zoom behavior. The caller must store the emitted viewport and call
 * renderPlasmid again (with a freshly-computed layout) to update the map.
 */
export function renderPlasmid(
  host: HTMLElement,
  layout: LayoutResult,
  options: RenderOptions = {},
): SVGSVGElement {
  const steps = renderPlasmidSteps(host, layout, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** The same SVG renderer with work units for a covered, live Digest map. */
export function* renderPlasmidSteps(
  host: HTMLElement, layout: LayoutResult, options: RenderOptions = {},
): Generator<void, SVGSVGElement> {
  const requestedViewport = options.viewport ?? DEFAULT_VIEWPORT;
  const viewport = options.onViewportChange
    ? {
      ...requestedViewport,
      scale: clampInteractiveMapScale(requestedViewport.scale),
    }
    : requestedViewport;

  const ownerDocument = host.ownerDocument;
  const container = ownerDocument.createElement("div");
  container.className = "molbio-plasmid-container";

  const svg = svgEl("svg", ownerDocument);
  svg.classList.add("molbio-plasmid-svg");
  if (options.onViewportChange) svg.classList.add("is-interactive");

  // Apply the viewport-adjusted viewBox.
  const viewBoxStr = computeViewBox(layout.extents, viewport);
  setAttrs(svg, {
    viewBox: viewBoxStr,
    // Don't set fixed width/height — let CSS size the SVG responsively so it
    // scales down to fit narrow containers (like the side panel) while keeping
    // its square aspect ratio via viewBox + preserveAspectRatio.
    preserveAspectRatio: "xMidYMid meet",
    role: options.onViewportChange ? "group" : "img",
    "aria-roledescription": options.onViewportChange ? "interactive plasmid map" : undefined,
  });
  setSvgAccessibleLabel(svg, `${layout.plasmid.name} plasmid map`, svg);
  // Workbench maps solve labels for one painted text size; CSS sizes the
  // label text by the same factor (see the circular-map label rules).
  if (layout.labelScale !== undefined) {
    svg.style.setProperty("--molbio-circular-label-scale", String(layout.labelPaintScale ?? layout.labelScale));
  }
  const help = svgEl("desc", ownerDocument);
  help.textContent = options.onViewportChange
    ? options.onRangeSelect
      ? "Interactive circular map. Drag to select bases; Shift extends the selection. Space or middle-button drag to pan. Command or Control plus wheel, or pinch, to zoom; double-click zooms in. Use Fit or press 0 to restore the complete map."
      : "Interactive circular map. Drag to pan. Command or Control plus wheel, or pinch, to zoom; double-click zooms in. Use Fit or press 0 to restore the complete map."
    : "Circular plasmid map with feature and restriction-site annotations.";
  svg.appendChild(help);
  container.appendChild(svg);

  // 1. Coordinate ruler ring — the map's single full structural circle.
  renderRulerRing(svg, layout);

  // 2. Ticks — minor + major, with numeric labels on majors.
  renderTicks(svg, layout, viewport);

  // 2b. Cardinal-position bp labels at 12/3/6/9 o'clock — a soft orientation
  //     aid that fills the visual void on plasmids whose features cluster in
  //     one hemisphere. Rendered behind feature labels (z-order) and outside
  //     the standard tick-label ring so they never replace a tick label.
  renderCardinalLabels(svg, layout);
  yield;

  // 2c. Primer hit areas, under the features so a feature keeps its own clicks.
  const primerHits = renderPrimerHits(svg, layout, !!options.onRangeSelect);

  // 3. Features — filled arcs with custom hover-card affordances.
  yield* renderFeatures(svg, layout, options.selectedFeatureId ?? null);

  // 3b. Library primers — arrows inside the backbone.
  renderPrimers(svg, layout, primerHits, options.onRangeSelect);

  // 4. Restriction sites — small radial ticks with accessible enzyme metadata.
  yield* renderRestrictionSites(svg, layout, options.highlightedRestrictId ?? null);

  // 4a. Enzyme label leaders — drawn before enzyme text.
  renderEnzymeLabelLeaders(svg, layout);

  // 4b. Enzyme labels — names next to restriction ticks (de-crowded).
  renderEnzymeLabels(svg, layout);
  // A "+N" line ends a cut-name column whose names do not all fit.
  for (const more of layout.enzymeLabelOverflow ?? []) {
    const el = svgEl("text", svg.ownerDocument);
    el.setAttribute("class", "molbio-cut-name-more");
    setAttrs(el, { x: more.x, y: more.y, "text-anchor": more.anchor, "dominant-baseline": "middle",
      "data-restriction-name-overflow": more.memberRestrictIds.length, "data-restriction-overflow-ids": more.memberRestrictIds.join(" ") });
    el.appendChild(svg.ownerDocument.createTextNode(more.text));
    svg.appendChild(el);
  }
  yield;

  // 4c. Heatmap ring — drawn between restriction ticks and label leaders so it
  //     sits behind labels. Only rendered when the caller opts in.
  if (options.showHeatmap) {
    renderHeatmapRing(svg, layout.plasmid, layout.geometry);
  }

  // 5. Label leaders — thin guide lines for pushed-out labels (drawn BEFORE labels).
  const labelLayout = projectZoomedMapLabels(layout, viewport);
  renderLabelLeaders(svg, labelLayout);

  // 6. Feature labels — on top of everything.
  renderLabels(svg, labelLayout, options.selectedFeatureId ?? null);
  yield;

  // 6b. Primer names, placed by the layout around every other name.
  renderPrimerLabels(svg, layout);

  // 7. Center name / length / topology.
  renderCenter(svg, layout, options.screenText === true);

  const scale0 = clampScale(viewport.scale);
  let zoomOverlay: HTMLElement;
  let navigationControls: MapNavigationControls | undefined;
  if (options.onViewportChange) {
    navigationControls = createMapNavigationControls(scale0, ownerDocument);
    zoomOverlay = navigationControls.reset;
    container.appendChild(navigationControls.root);
  } else {
    // Static previews keep a quiet readout but do not pretend to be operable.
    zoomOverlay = ownerDocument.createElement("div");
    zoomOverlay.className = "molbio-zoom-indicator-overlay";
    zoomOverlay.textContent = formatZoomScale(scale0);
    if (Math.abs(scale0 - 1) < 0.05) zoomOverlay.classList.add("is-default");
    container.appendChild(zoomOverlay);
  }

  // Adopt the complete render into its destination document before wiring any
  // document-level interaction. Obsidian popout windows otherwise leave drag
  // listeners attached to the main workspace document.
  // Build off-DOM so a cancelled sliced render leaves the previous map intact.
  disposeRenderedPlasmid(host);
  // Inserting the new map and removing the old one each visit every node, so
  // they take a task each. The old map is hidden meanwhile; if this render is
  // cancelled between them, the next render removes every child.
  const previous = Array.from(host.childNodes);
  for (const node of previous) if (node.nodeType === 1) (node as HTMLElement).hide();
  host.insertBefore(container, host.firstChild);
  if (!options.deferInlineMapInk) applyInlineMapInk(svg);
  wireInlineMapInkListeners(svg);
  yield;
  for (const node of previous) if (node.parentNode === host) host.removeChild(node);
  // In-note maps have no Features rail or exported hidden-name appendix.
  // Keep the count outside the flex map container so it cannot shrink the
  // SVG or collide with its labels. Other hosts (including export previews)
  // own their flex layout and overflow disclosure.
  if (host.classList.contains("molbio-plasmid-codeblock-map") && layout.labelScale === undefined) {
    appendInlineMapDisclosure(host, layout);
  }

  yield;
  if (!options.deferControlCollisionCulling) cullRenderedMapControlCollisions(container, svg);

  // Wire pan/zoom interaction if a callback was provided.
  let interactionCleanup: (() => void) | null = null;
  if (options.onViewportChange) {
    interactionCleanup = attachPanZoom(
      svg,
      layout,
      viewport,
      options.onViewportChange,
      zoomOverlay,
      navigationControls,
      host,
      options.onRangeSelect,
      options.onClearSelection,
      options.zoomFocusBp,
      options.selectionRange,
      options.drawRangeSelection,
      options.onRangePreview,
    );
  } else {
    delete host.dataset.molbioWheelZoomActive;
  }

  if (interactionCleanup) {
    registerRenderedPlasmidLifecycle(host, container, interactionCleanup);
  }
  return svg;
}

let inlineDisclosureSerial = 0;

/** The list is positioned over the map; opening it never changes the SVG or
 * adds flow height that would trigger a responsive relayout. */
function appendInlineMapDisclosure(host: HTMLElement, layout: LayoutResult): void {
  const names = unnamedMapNames(layout, true);
  const siteNoun = layout.restrictionSites.some((site) => site.digestUnavailableReason) ? "site" : "cutter";
  const counts = names.cutterCount ? [
    ...(names.featureCount ? [`+${names.featureCount} feature ${names.featureCount === 1 ? "name" : "names"}`] : []),
    `+${names.cutterCount} ${siteNoun} ${names.cutterCount === 1 ? "name" : "names"}`,
  ] : names.featureCount ? [`+${names.featureCount} ${names.featureCount === 1 ? "name" : "names"}`] : [];
  if (names.primerCount) counts.push(`+${names.primerCount} primer ${names.primerCount === 1 ? "name" : "names"}`);
  if (names.primerOverflowCount) counts.push(`+${names.primerOverflowCount} primer ${names.primerOverflowCount === 1 ? "arrow" : "arrows"}`);
  if (!counts.length) return;
  const doc = host.ownerDocument;
  host.classList.add("molbio-has-inline-disclosure");
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "molbio-hidden-name-count";
  button.textContent = `${counts.join(" · ")} not shown`;
  const details = doc.createElement("div");
  details.className = "molbio-inline-hidden-name-details";
  details.id = `molbio-inline-hidden-name-details-${++inlineDisclosureSerial}`;
  details.tabIndex = 0;
  details.setAttribute("role", "region");
  details.setAttribute("aria-label", "Hidden map items");
  for (const [title, items] of [
    [siteNoun === "site" ? "Sites not named" : "Cutters not named", names.cutters],
    ["Features not labelled", names.features],
    ["Primers not named", names.primers],
    ["Primer arrows not shown", names.primerOverflow],
  ] as const) {
    if (!items.length) continue;
    const line = doc.createElement("div");
    line.textContent = `${title}: ${items.join(" · ")}`;
    details.appendChild(line);
  }
  details.hidden = true;
  button.setAttribute("aria-controls", details.id);
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", () => {
    details.hidden = !details.hidden;
    button.setAttribute("aria-expanded", String(!details.hidden));
  });
  const close = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    details.hidden = true;
    button.setAttribute("aria-expanded", "false");
    button.focus();
    event.stopPropagation();
  };
  button.addEventListener("keydown", close);
  details.addEventListener("keydown", close);
  host.append(button, details);
}

interface RenderedMapCullBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface RenderedMapCullItem {
  element: SVGElement;
  id: string;
  box: RenderedMapCullBox | null;
}

interface RenderedMapCullGeometry {
  host: HTMLElement;
  svgRect: RenderedMapCullBox & { width: number; height: number };
  controlRects: RenderedMapCullBox[];
  featureLabels: RenderedMapCullItem[];
  featureLeaders: SVGElement[];
  enzymeLabels: RenderedMapCullItem[];
  enzymeLeaders: SVGElement[];
  measuredViewBox: string;
  appliedKey: string | null;
}

interface RenderedMapViewBoxMapping {
  vbX: number;
  vbY: number;
  scale: number;
  originX: number;
  originY: number;
}

const renderedMapCullGeometry = new WeakMap<SVGSVGElement, RenderedMapCullGeometry>();
const renderedMapPannedSvgs = new WeakSet<SVGSVGElement>();

/** Drop cached label/control screen boxes after the map host resizes or moves. */
export function invalidateRenderedMapCullGeometry(svg: SVGSVGElement): void {
  renderedMapCullGeometry.delete(svg);
  renderedMapPannedSvgs.delete(svg);
}

function renderedMapViewBoxMapping(
  svg: SVGSVGElement,
  svgRect: { left: number; top: number; width: number; height: number },
): RenderedMapViewBoxMapping | null {
  const parts = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  const [vbX, vbY, vbW, vbH] = parts;
  if (vbW <= 0 || vbH <= 0) return null;
  const scale = Math.min(svgRect.width / vbW, svgRect.height / vbH);
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  return {
    vbX,
    vbY,
    scale,
    originX: svgRect.left + (svgRect.width - vbW * scale) / 2,
    originY: svgRect.top + (svgRect.height - vbH * scale) / 2,
  };
}

function renderedMapUserBox(
  rect: RenderedMapCullBox,
  mapping: RenderedMapViewBoxMapping,
): RenderedMapCullBox {
  return {
    left: mapping.vbX + (rect.left - mapping.originX) / mapping.scale,
    top: mapping.vbY + (rect.top - mapping.originY) / mapping.scale,
    right: mapping.vbX + (rect.right - mapping.originX) / mapping.scale,
    bottom: mapping.vbY + (rect.bottom - mapping.originY) / mapping.scale,
  };
}

function renderedMapScreenBox(
  box: RenderedMapCullBox,
  mapping: RenderedMapViewBoxMapping,
): RenderedMapCullBox {
  return {
    left: mapping.originX + (box.left - mapping.vbX) * mapping.scale,
    top: mapping.originY + (box.top - mapping.vbY) * mapping.scale,
    right: mapping.originX + (box.right - mapping.vbX) * mapping.scale,
    bottom: mapping.originY + (box.bottom - mapping.vbY) * mapping.scale,
  };
}

function applyRenderedMapCullClasses(
  featureLabels: readonly SVGElement[],
  featureLeaders: readonly SVGElement[],
  enzymeLabels: readonly SVGElement[],
  enzymeLeaders: readonly SVGElement[],
  hiddenFeatures: ReadonlySet<string>,
  hiddenEnzymes: ReadonlySet<string>,
): void {
  for (const element of featureLabels) {
    const culled = hiddenFeatures.has(element.getAttribute("data-feature-id") ?? "");
    element.classList.toggle("is-culled-by-control", culled);
    const plate = element.previousElementSibling;
    if (plate?.classList.contains("molbio-label-plate")) {
      plate.classList.toggle("is-culled-by-control", culled);
    }
  }
  for (const element of featureLeaders) {
    element.classList.toggle(
      "is-culled-by-control",
      hiddenFeatures.has(element.getAttribute("data-feature-id") ?? ""),
    );
  }
  for (const element of enzymeLabels) {
    element.classList.toggle(
      "is-culled-by-control",
      hiddenEnzymes.has(element.getAttribute("data-restrict-id") ?? ""),
    );
  }
  for (const element of enzymeLeaders) {
    element.classList.toggle(
      "is-culled-by-control",
      hiddenEnzymes.has(element.getAttribute("data-restrict-id") ?? ""),
    );
  }
}

/** Hide biological text/leader pairs that would render under map chrome.
 * Interactive callers may invoke this again after a viewBox-only pan, reusing
 * cached user-unit label boxes projected through the updated viewBox. */
export function cullRenderedMapControlCollisions(
  host: HTMLElement,
  svg: SVGSVGElement,
  opts?: { remeasure?: boolean },
): void {
  const currentViewBox = svg.getAttribute("viewBox") ?? "";
  const existing = opts?.remeasure ? undefined : renderedMapCullGeometry.get(svg);
  if (
    existing
    && existing.host === host
    && (renderedMapPannedSvgs.has(svg) || currentViewBox !== existing.measuredViewBox)
  ) {
    const mapping = renderedMapViewBoxMapping(svg, existing.svgRect);
    if (mapping) {
      const hiddenFeatures = new Set<string>();
      for (const item of existing.featureLabels) {
        if (!item.id || !item.box) continue;
        const rect = renderedMapScreenBox(item.box, mapping);
        const collides = existing.controlRects.some((controlRect) => mapRectsOverlap(rect, controlRect, 6));
        const clipped = !mapRectContainedBy(rect, existing.svgRect, 1);
        if (collides || clipped) hiddenFeatures.add(item.id);
      }
      const hiddenEnzymes = new Set<string>();
      for (const item of existing.enzymeLabels) {
        if (!item.id || !item.box) continue;
        const rect = renderedMapScreenBox(item.box, mapping);
        const collides = existing.controlRects.some((controlRect) => mapRectsOverlap(rect, controlRect, 6));
        const clipped = !mapRectContainedBy(rect, existing.svgRect, 1);
        if (collides || clipped) hiddenEnzymes.add(item.id);
      }
      const appliedKey = `${[...hiddenFeatures].sort().join("\n")}\u0000${[...hiddenEnzymes].sort().join("\n")}`;
      if (appliedKey === existing.appliedKey) return;
      existing.appliedKey = appliedKey;
      applyRenderedMapCullClasses(
        existing.featureLabels.map((item) => item.element),
        existing.featureLeaders,
        existing.enzymeLabels.map((item) => item.element),
        existing.enzymeLeaders,
        hiddenFeatures,
        hiddenEnzymes,
      );
      return;
    }
  }

  const controls = Array.from(host.querySelectorAll<HTMLElement>(".molbio-map-navigation-controls"));
  const controlEls = controls.length > 0
    ? controls
    : Array.from(host.querySelectorAll<HTMLElement>(".molbio-zoom-indicator-overlay"));
  if (controlEls.length === 0) return;

  const featureLabels = Array.from(svg.querySelectorAll<SVGElement>("text.molbio-label[data-feature-id]"));
  const featureLeaders = Array.from(svg.querySelectorAll<SVGElement>("path.molbio-label-leader[data-feature-id]"));
  const enzymeLabels = Array.from(svg.querySelectorAll<SVGElement>("text.molbio-enzyme-label[data-restrict-id]"));
  const enzymeLeaders = Array.from(svg.querySelectorAll<SVGElement>("path.molbio-enzyme-label-leader[data-restrict-id]"));

  // Write pass before every read: clearing a stale cull removes `display: none`,
  // which re-inserts that label into layout — batching all writes ahead of all
  // reads pays at most one forced layout for the measurement pass.
  for (const element of [...featureLabels, ...featureLeaders, ...enzymeLabels, ...enzymeLeaders]) {
    if (element.classList.contains("is-culled-by-control")) {
      element.classList.remove("is-culled-by-control");
    }
    const plate = element.previousElementSibling;
    if (plate?.classList.contains("molbio-label-plate") && plate.classList.contains("is-culled-by-control")) {
      plate.classList.remove("is-culled-by-control");
    }
  }

  const controlRects: RenderedMapCullBox[] = [];
  for (const element of controlEls) {
    const rect = element.getBoundingClientRect();
    if (mapRectIsUseful(rect)) {
      controlRects.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    }
  }
  if (controlRects.length === 0) return;

  const viewportRect = svg.getBoundingClientRect();
  const mapping = mapRectIsUseful(viewportRect) ? renderedMapViewBoxMapping(svg, viewportRect) : null;

  const measureLabels = (
    labels: SVGElement[],
    idFor: (label: SVGElement) => string | null,
  ): { hidden: Set<string>; items: RenderedMapCullItem[] } => {
    const hidden = new Set<string>();
    const items: RenderedMapCullItem[] = [];
    for (const label of labels) {
      const id = idFor(label) ?? "";
      const rect = label.getBoundingClientRect();
      const useful = mapRectIsUseful(rect);
      items.push({
        element: label,
        id,
        box: useful && mapping ? renderedMapUserBox(rect, mapping) : null,
      });
      if (!id || !useful) continue;
      const collides = controlRects.some((controlRect) => mapRectsOverlap(rect, controlRect, 6));
      const clipped = !mapRectContainedBy(rect, viewportRect, 1);
      if (collides || clipped) hidden.add(id);
    }
    return { hidden, items };
  };
  const measuredFeatures = measureLabels(featureLabels, (label) => label.getAttribute("data-feature-id"));
  const measuredEnzymes = measureLabels(enzymeLabels, (label) => label.getAttribute("data-restrict-id"));
  const appliedKey = `${[...measuredFeatures.hidden].sort().join("\n")}\u0000${[...measuredEnzymes.hidden].sort().join("\n")}`;

  if (mapping) {
    renderedMapCullGeometry.set(svg, {
      host,
      svgRect: {
        left: viewportRect.left,
        top: viewportRect.top,
        right: viewportRect.right,
        bottom: viewportRect.bottom,
        width: viewportRect.width,
        height: viewportRect.height,
      },
      controlRects,
      featureLabels: measuredFeatures.items,
      featureLeaders,
      enzymeLabels: measuredEnzymes.items,
      enzymeLeaders,
      measuredViewBox: currentViewBox,
      appliedKey,
    });
  } else {
    renderedMapCullGeometry.delete(svg);
  }

  applyRenderedMapCullClasses(
    featureLabels,
    featureLeaders,
    enzymeLabels,
    enzymeLeaders,
    measuredFeatures.hidden,
    measuredEnzymes.hidden,
  );
}

function mapRectIsUseful(rect: RenderedMapCullBox & { width?: number; height?: number }): boolean {
  const width = rect.width ?? (rect.right - rect.left);
  const height = rect.height ?? (rect.bottom - rect.top);
  return Number.isFinite(rect.left) && Number.isFinite(rect.top) && width > 0 && height > 0;
}

function mapRectContainedBy(inner: RenderedMapCullBox, outer: RenderedMapCullBox, padding: number): boolean {
  return inner.left >= outer.left - padding
    && inner.top >= outer.top - padding
    && inner.right <= outer.right + padding
    && inner.bottom <= outer.bottom + padding;
}

function mapRectsOverlap(a: RenderedMapCullBox, b: RenderedMapCullBox, padding: number): boolean {
  return !(a.right + padding <= b.left
    || b.right + padding <= a.left
    || a.bottom + padding <= b.top
    || b.bottom + padding <= a.top);
}

function formatZoomScale(scale: number): string {
  return `${scale.toFixed(scale === Math.round(scale) ? 0 : 1)}×`;
}

/**
 * Keep the shared map zoom indicator in sync without replacing the explicit
 * Fit label inside interactive controls. Exported for the side panel's
 * zoom-to-feature animation, which updates the viewBox between full renders.
 */
export function updateMapZoomIndicator(indicator: HTMLElement, scale: number): void {
  const formatted = formatZoomScale(scale);
  const scaleReadout = indicator.querySelector<HTMLElement>(".molbio-map-navigation-scale");
  if (scaleReadout) {
    scaleReadout.textContent = formatted;
    // The button reads its scale once zoomed, so its name (and tooltip) always says what it does.
    indicator.setAttribute("aria-label", `Fit to view (${formatted})`);
  } else {
    indicator.textContent = formatted;
  }
  indicator.classList.toggle("is-default", Math.abs(scale - 1) < 0.05);
}

function createMapNavigationControls(
  scale: number,
  ownerDocument: Document = document,
): MapNavigationControls {
  const root = ownerDocument.createElement("div");
  root.className = "molbio-map-navigation-controls";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Map navigation. Use Command or Control plus wheel to zoom.");

  const makeButton = (className: string, label: string, text: string): HTMLButtonElement => {
    const button = ownerDocument.createElement("button");
    button.type = "button";
    button.className = `molbio-map-navigation-button ${className}`;
    button.setAttribute("aria-label", label);
    button.textContent = text;
    return button;
  };

  const zoomOut = makeButton("molbio-map-navigation-zoom-out", "Zoom out", "−");
  zoomOut.dataset.mapNavigationAction = "zoom-out";
  const reset = makeButton("molbio-map-navigation-reset molbio-zoom-indicator-overlay", "Fit map to view", "");
  reset.dataset.mapNavigationAction = "reset";
  reset.setAttribute("aria-live", "polite");
  const fitLabel = ownerDocument.createElement("span");
  fitLabel.className = "molbio-map-navigation-fit-label";
  fitLabel.textContent = "Fit";
  const scaleReadout = ownerDocument.createElement("span");
  scaleReadout.className = "molbio-map-navigation-scale";
  reset.append(fitLabel, scaleReadout);
  updateMapZoomIndicator(reset, scale);
  const zoomIn = makeButton("molbio-map-navigation-zoom-in", "Zoom in", "+");
  zoomIn.dataset.mapNavigationAction = "zoom-in";
  root.append(zoomOut, reset, zoomIn);
  return { root, zoomOut, reset, scaleReadout, zoomIn };
}

/** One coordinate rail just outside the feature ring. Ticks still originate near
 *  the feature edge; an inner rail would make short maps read as multiple
 *  competing backbones. */
function renderRulerRing(svg: SVGSVGElement, layout: LayoutResult): void {
  const { cx, cy, ringOuter } = layout.geometry;
  const circle = svgEl("circle", svg.ownerDocument);
  circle.classList.add("molbio-ruler-ring", "molbio-ruler-ring--outer");
  setAttrs(circle, { cx, cy, r: ringOuter + 8 });
  svg.appendChild(circle);
}

// ── Transient base-range band ────────────────────────────────────

/** Compact SVG coordinate formatter (mirrors layout.ts's `fmt`): round to 3
 *  decimals, normalise -0/NaN to "0". Keeps band `d` strings tidy + matches the
 *  precision of feature-arc paths so band + arc geometry are directly comparable. */
function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 1000) / 1000;
  return rounded === 0 ? "0" : rounded.toString();
}

/** Local copy of layout.ts's bpToAngle so render.ts stays dependency-free of
 *  layout.ts (no import cycle). bp 1 maps to -π/2 (12 o'clock). */
function bandBpToAngle(bp: number, length: number, rotationDeg = 0): number {
  return ((bp - 1) / length) * TAU - HALF_PI + rotationDeg * Math.PI / 180;
}

function bandPointOnCircle(cx: number, cy: number, r: number, theta: number): [number, number] {
  return [cx + r * Math.cos(theta), cy + r * Math.sin(theta)];
}

/**
 * Build the SVG path `d` for a transient highlight band that
 * traces the backbone ring across an ABSOLUTE base range `[absStart..absEnd]`.
 *
 * This is a PURE geometry helper (no DOM mutation, no selection state) so the
 * band can be unit-tested directly and shares the exact angle convention used
 * by feature arcs (`bpToAngle`: bp 1 → 12 o'clock, clockwise).
 *
 * Origin-wrap: the band uses `absEnd + 1` as the exclusive right edge (matching
 * the bp-count convention `featureSegments` uses for feature arcs). On a
 * circular plasmid a wrapping selection arrives with `absStart > absEnd`; we
 * normalise its end angle by `+TAU` so the swept arc crosses the origin instead
 * of going the "long way" around. The result is a single annular sector centred
 * on the backbone radius with a small radial thickness (`bandThickness`),
 * regardless of whether the range wraps.
 *
 * @param geometry      Map geometry (cx, cy, ringOuter, ringInner) from the layout.
 * @param plasmidLength Total plasmid length in bp (for angle scaling + wrap math).
 * @param absStart      1-based absolute start position (inclusive).
 * @param absEnd        1-based absolute end position (inclusive). May be < absStart
 *                      to indicate an origin-crossing range on a circular plasmid.
 * @param bandThickness Radial half-thickness of the band in SVG user units (the
 *                      band spans backboneRadius ± bandThickness). Defaults to a
 *                      value derived from the feature-ring thickness so the band
 *                      reads as a thin highlight sitting on the backbone.
 */
export function buildBackboneBandPath(
  geometry: Pick<MapGeometryLike, "cx" | "cy" | "ringOuter" | "ringInner" | "rotationDeg">,
  plasmidLength: number,
  absStart: number,
  absEnd: number,
  bandThickness?: number,
): string {
  const { cx, cy, ringOuter, ringInner } = geometry;
  const backboneR = (ringOuter + ringInner) / 2;
  const ringSpan = Math.max(1, ringOuter - ringInner);
  // Default: a thin band ~35% of the feature-ring thickness, clamped so it is
  // always visible but never as fat as a feature arc.
  const half = Math.max(1.5, Math.min(bandThickness ?? ringSpan * 0.35, ringSpan));
  const rOuter = backboneR + half;
  const rInner = Math.max(1, backboneR - half);

  const rotationDeg = geometry.rotationDeg ?? 0;
  const thetaStart = bandBpToAngle(absStart, plasmidLength, rotationDeg);
  // Exclusive right edge: a range [100..200] spans 101 bp in angular terms.
  let thetaEnd = bandBpToAngle(absEnd + 1, plasmidLength, rotationDeg);
  let span = thetaEnd - thetaStart;
  // Normalise to a positive sweep. A wrapping selection (absStart > absEnd) or
  // any case where the exclusive end lands "before" the start (mod TAU) gets a
  // single +TAU bump so we always draw the short, correct clockwise arc.
  if (span <= 0) {
    thetaEnd += TAU;
    span = thetaEnd - thetaStart;
  }
  const largeArc = span > Math.PI ? 1 : 0;

  const [oStartX, oStartY] = bandPointOnCircle(cx, cy, rOuter, thetaStart);
  const [oEndX, oEndY] = bandPointOnCircle(cx, cy, rOuter, thetaEnd);
  const [iEndX, iEndY] = bandPointOnCircle(cx, cy, rInner, thetaEnd);
  const [iStartX, iStartY] = bandPointOnCircle(cx, cy, rInner, thetaStart);

  return [
    `M ${fmt(oStartX)} ${fmt(oStartY)}`,
    `A ${fmt(rOuter)} ${fmt(rOuter)} 0 ${largeArc} 1 ${fmt(oEndX)} ${fmt(oEndY)}`,
    `L ${fmt(iEndX)} ${fmt(iEndY)}`,
    `A ${fmt(rInner)} ${fmt(rInner)} 0 ${largeArc} 0 ${fmt(iStartX)} ${fmt(iStartY)}`,
    "Z",
  ].join(" ");
}

/** Minimal geometry shape buildBackboneBandPath needs (subset of MapGeometry).
 *  Declared locally so render.ts need not import the full type. */
interface MapGeometryLike {
  cx: number;
  cy: number;
  ringOuter: number;
  ringInner: number;
  rotationDeg?: number;
}

// ── Ticks ────────────────────────────────────────────────────────────────────

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;

function boxInsideExtents(
  box: { x: number; y: number; w: number; h: number },
  extents: LayoutResult["extents"],
  pad: number,
): boolean {
  return box.x >= extents.minX + pad && box.x + box.w <= extents.minX + extents.width - pad
    && box.y >= extents.minY + pad && box.y + box.h <= extents.minY + extents.height - pad;
}

/** The largest 1, 2 or 5 × 10ⁿ bp step no greater than `raw` (minimum 1). */
function roundCardinalStep(raw: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, raw)));
  const lead = raw / magnitude;
  return Math.max(1, (lead >= 5 ? 5 : lead >= 2 ? 2 : 1) * magnitude);
}

/** Render small bp labels near the four cardinal positions (12/3/6/9 o'clock), at round values. */
function renderCardinalLabels(svg: SVGSVGElement, layout: LayoutResult): void {
  const { cx, cy, ringOuter } = layout.geometry;
  const length = layout.plasmid.length;
  if (length < 8) return; // too short to be meaningful

  // Radius just outside the regular tick-label ring (ringOuter + 12). At
  // +24 the cardinals don't sit on top of the tick labels but stay inside
  // the leader-line zone, which keeps the SVG compact.
  // Complete-label Workbench maps paint text at a fixed screen size
  // (layout.labelScale units per px); offsets and boxes follow that size.
  const u = layout.labelScale ?? 1;
  const r = ringOuter + 24 * u;

  // bp positions near 0%, 25%, 50% and 75% of the plasmid length, rounded to
  // the numbered-tick interval (or a 1, 2 or 5 × 10ⁿ step), so a cardinal
  // reads 2,000 rather than 1,833. 1-based: the 12-o'clock cardinal reads "1".
  const majorBps = layout.ticks.filter((tick) => tick.major && tick.bp > 1).map((tick) => tick.bp);
  const step = majorBps.length > 0 ? Math.min(...majorBps) : roundCardinalStep(length / 4);
  const positions = [1, ...new Set([0.25, 0.5, 0.75]
    .map((fraction) => Math.round((length * fraction) / step) * step)
    .filter((bp) => bp > 1 && bp < length))];

  // Suppress the 12-o'clock cardinal because the regular tick system already
  // labels bp 1 with the standard ".molbio-tick-label" style — duplicating
  // it would look redundant.
  //
  // One coordinate shows per ring position, in a single weight. A
  // cardinal shares its value with a numbered tick, so it draws only
  // where that tick's number was dropped; any cardinal within ~3° of a
  // labelled major tick is suppressed so the two never double up.
  const majorTickBps = layout.ticks
    .filter((t) => t.major && t.labelX != null)
    .map((t) => t.bp);
  const cardinalCollideTolBp = Math.max(1, Math.round(length * (3 / 360)));
  const collidesWithMajorTick = (bp: number): boolean =>
    majorTickBps.some((mb) => {
      const raw = Math.abs(mb - bp);
      const circular = Math.min(raw, length - raw);
      return circular <= cardinalCollideTolBp;
    });

  const boxForAnchoredLabel = (
    text: string,
    xValue: number,
    yValue: number,
    anchorValue: "start" | "middle" | "end",
    baselineValue: "auto" | "middle" | "hanging",
    charWidth: number,
    height: number,
    extraWidth = 4,
  ): { x: number; y: number; w: number; h: number } => {
    const w = mapTextWidth(text, charWidth * 2) + extraWidth;
    const h = height;
    let x = xValue;
    let y = yValue;
    if (anchorValue === "middle") x = xValue - w / 2;
    else if (anchorValue === "end") x = xValue - w;
    if (baselineValue === "middle") y = yValue - h / 2;
    else if (baselineValue === "auto") y = yValue - h;
    return { x, y, w, h };
  };
  const labelBoxes = layout.labels.map((label) =>
    label.bounds ??
    boxForAnchoredLabel(label.text, label.x, label.y, label.anchor, label.baseline, 6 * u, 14 * u, 4 * u),
  );
  const enzymeLabelBoxes = layout.enzymeLabels.map((label) => {
    const text = label.text ?? label.enzyme;
    return boxForAnchoredLabel(text, label.x, label.y, label.anchor, label.baseline, 5.4 * u, 12 * u, 6 * u);
  });
  const cardinalBox = (
    text: string,
    x: number,
    y: number,
    anchor: "start" | "middle" | "end",
    baseline: "auto" | "middle" | "hanging",
  ) => boxForAnchoredLabel(text, x, y, anchor, baseline, 5.2 * u, 11 * u, 2 * u);
  const collidesWithBoxes = (
    box: { x: number; y: number; w: number; h: number },
    boxes: Array<{ x: number; y: number; w: number; h: number }>,
    pad: number,
  ): boolean =>
    boxes.some((labelBox) => !(
      box.x + box.w + pad <= labelBox.x ||
      labelBox.x + labelBox.w + pad <= box.x ||
      box.y + box.h + pad <= labelBox.y ||
      labelBox.y + labelBox.h + pad <= box.y
    ));
  const collidesWithFeatureLabel = (box: { x: number; y: number; w: number; h: number }): boolean => {
    // Browser-rendered SVG text is a little wider than our fast text-metric
    // estimates, especially with the label halo stroke. Keep a
    // clear gutter so arbitrary 25/50/75% coordinate labels never touch outside
    // feature names. Biological labels win over decorative orientation
    // coordinates.
    const pad = 10 * u;
    return collidesWithBoxes(box, labelBoxes, pad);
  };
  const collidesWithEnzymeLabel = (box: { x: number; y: number; w: number; h: number }): boolean => {
    // Enzyme names are smaller than feature labels, but they still represent
    // biological coordinates and should win over decorative cardinals.
    return collidesWithBoxes(box, enzymeLabelBoxes, 8 * u);
  };

  for (const bp of positions.slice(1)) {
    if (collidesWithMajorTick(bp)) continue;
    const theta = bandBpToAngle(bp, length, layout.geometry.rotationDeg ?? 0);
    const x = cx + r * Math.cos(theta);
    const y = cy + r * Math.sin(theta);
    const cosTheta = Math.cos(theta);
    const sinTheta = Math.sin(theta);
    const anchor: "start" | "middle" | "end" =
      cosTheta > 0.35 ? "start" : cosTheta < -0.35 ? "end" : "middle";
    const baseline: "auto" | "middle" | "hanging" =
      sinTheta > 0.35 ? "hanging" : sinTheta < -0.35 ? "auto" : "middle";
    const label = bp.toLocaleString();
    // A coordinate the Fit view would cut ("5,497" read as ",497") is dropped.
    const paintedBox = boxForAnchoredLabel(label, x, y, anchor, baseline, 7 * u, 14 * u, 2 * u);
    if (!boxInsideExtents(paintedBox, layout.extents, 4 * u)) continue;
    if (collidesWithFeatureLabel(cardinalBox(label, x, y, anchor, baseline))) continue;
    if (collidesWithEnzymeLabel(cardinalBox(label, x, y, anchor, baseline))) continue;
    const text = svgEl("text", svg.ownerDocument);
    text.classList.add("molbio-tick-cardinal");
    setAttrs(text, {
      x,
      y,
      "text-anchor": anchor,
      "dominant-baseline": baseline,
    });
    text.textContent = label;
    svg.appendChild(text);
  }
}

export function zoomedTickLabelFitsView(
  tick: RenderedTick,
  view: { left: number; top: number; width: number; height: number },
): boolean {
  if (tick.labelX == null || tick.labelY == null) return false;
  const labelWidth = mapTextWidth(tick.bp.toLocaleString()) + 4;
  const labelHeight = 14;
  const anchor = tick.labelAnchor ?? "middle";
  const baseline = tick.labelBaseline ?? "middle";
  const x = tick.labelX - (anchor === "middle" ? labelWidth / 2 : anchor === "end" ? labelWidth : 0);
  const y = tick.labelY - (baseline === "middle" ? labelHeight / 2 : baseline === "auto" ? labelHeight : 0);
  const pad = 3;
  return x >= view.left + pad && x + labelWidth <= view.left + view.width - pad
    && y >= view.top + pad && y + labelHeight <= view.top + view.height - pad;
}

function renderTicks(svg: SVGSVGElement, layout: LayoutResult, viewport: Viewport): void {
  const [left, top, width, height] = computeViewBox(layout.extents, viewport).split(" ").map(Number);
  const zoomed = viewport.scale > 1.05;
  for (const tick of layout.ticks) {
    const path = svgEl("path", svg.ownerDocument);
    path.classList.add("molbio-tick");
    if (tick.major) path.classList.add("molbio-tick--major");
    setAttrs(path, { d: tick.pathD });
    svg.appendChild(path);

    if (tick.major && tick.labelX != null && tick.labelY != null) {
      // Keep the layout engine's radial label band. Pulling a clipped number
      // onto the view edge can place it directly over the feature ring.
      if (zoomed && !zoomedTickLabelFitsView(tick, { left, top, width, height })) continue;
      const text = svgEl("text", svg.ownerDocument);
      text.classList.add("molbio-tick-label");
      setAttrs(text, {
        x: tick.labelX,
        y: tick.labelY,
        "text-anchor": tick.labelAnchor ?? "middle",
        "dominant-baseline": tick.labelBaseline ?? "middle",
      });
      text.textContent = tick.bp.toLocaleString();
      svg.appendChild(text);
    }
  }
}

type LabelBoxLike = { x: number; y: number; w: number; h: number };

// Feature label boxes in layout units; matches the layout engine's defaults.
const ZOOMED_LABEL_CHAR_WIDTH = 6;
const ZOOMED_LABEL_HEIGHT = 14;
const ZOOMED_LABEL_RING_CLEARANCE = 6;
const ZOOMED_LABEL_GAP = 2;

/**
 * Keep outside names readable while the map viewBox closes around the ring.
 *
 * A label still fully in view stays where the layout put it. A label pushed
 * out of view moves to the nearest free row at the view's side edge, but only
 * where that row clears the ring on the feature's side of the centre line: on
 * a narrow pane the edge column runs through the ring, and stacking names over
 * the arcs is worse than hiding them. A label whose feature is out of view, or
 * with no free row, is hidden until the user pans or zooms out.
 */
export function projectZoomedMapLabels(layout: LayoutResult, viewport: Viewport): LayoutResult {
  // The Workbench already solved features and cutters together for this
  // viewport. A second feature-only pass can move a name onto a cutter.
  if (layout.labelScale !== undefined) return layout;
  if (viewport.scale <= 1.05) return layout;
  const [left, top, width, height] = computeViewBox(layout.extents, viewport).split(" ").map(Number);
  const { geometry } = layout;
  const clearRadius = geometry.ringOuter + ZOOMED_LABEL_RING_CLEARANCE;
  const boxOf = (label: RenderedLabel) => {
    if (label.bounds) return label.bounds;
    const w = mapTextWidth(label.text, ZOOMED_LABEL_CHAR_WIDTH * 2) + 4;
    const h = ZOOMED_LABEL_HEIGHT;
    const x = label.anchor === "middle" ? label.x - w / 2 : label.anchor === "end" ? label.x - w : label.x;
    const y = label.baseline === "middle" ? label.y - h / 2 : label.baseline === "auto" ? label.y - h : label.y;
    return { x, y, w, h };
  };
  const inView = (x: number, y: number, w = 0, h = 0) => x >= left + 4 && x + w <= left + width - 4
    && y >= top + 4 && y + h <= top + height - 4;
  const overlaps = (a: LabelBoxLike, b: LabelBoxLike) => !(
    a.x + a.w + ZOOMED_LABEL_GAP <= b.x || b.x + b.w + ZOOMED_LABEL_GAP <= a.x
    || a.y + a.h + ZOOMED_LABEL_GAP <= b.y || b.y + b.h + ZOOMED_LABEL_GAP <= a.y
  );

  const placed: LabelBoxLike[] = [];
  const sides = { left: [] as RenderedLabel[], right: [] as RenderedLabel[] };
  for (const label of layout.labels) {
    if (label.placement === "in-band") continue;
    const box = boxOf(label);
    if (inView(box.x, box.y, box.w, box.h)) placed.push(box);
    else sides[label.x < geometry.cx ? "left" : "right"].push(label);
  }

  const projected = new Map<RenderedLabel, RenderedLabel | null>();
  for (const side of ["left", "right"] as const) {
    // The right column starts below the map's zoom controls.
    const low = top + (side === "right" ? 64 : 18);
    const high = top + height - 18;
    for (const label of sides[side].sort((a, b) => a.y - b.y)) {
      const attach = labelLeaderAttachPoint(label, geometry);
      const w = label.bounds?.w ?? mapTextWidth(label.text, ZOOMED_LABEL_CHAR_WIDTH * 2) + 4;
      const h = label.bounds?.h ?? ZOOMED_LABEL_HEIGHT;
      const x = side === "left" ? left + 8 : left + width - 8;
      const boxX = side === "left" ? x : x - w;
      let best: LabelBoxLike | null = null;
      if (inView(attach.x, attach.y)) {
        const above = attach.y < geometry.cy;
        for (let rowY = low; rowY + h <= high; rowY += h / 2) {
          const box = { x: boxX, y: rowY, w, h };
          // A row across the centre line would pull the leader over the ring.
          if ((rowY + h / 2 < geometry.cy) !== above) continue;
          if (!labelBoxClearsRing(box, geometry, clearRadius)) continue;
          if (placed.some((other) => overlaps(box, other))) continue;
          if (!best || Math.abs(rowY + h / 2 - label.y) < Math.abs(best.y + h / 2 - label.y)) best = box;
        }
      }
      if (!best) {
        projected.set(label, null);
        continue;
      }
      placed.push(best);
      const y = best.y + h / 2;
      const endX = Math.max(best.x, Math.min(best.x + w, attach.x));
      projected.set(label, {
        ...label,
        x,
        y,
        anchor: side === "left" ? "start" : "end",
        baseline: "middle",
        bounds: label.bounds ? best : undefined,
        leaderPathD: `M ${attach.x} ${attach.y} L ${endX} ${y}`,
      });
    }
  }
  return {
    ...layout,
    labels: layout.labels.flatMap((label) => {
      if (!projected.has(label)) return [label];
      const next = projected.get(label);
      return next ? [next] : [];
    }),
  };
}

// ── Features ─────────────────────────────────────────────────────────────────

function* renderFeatures(
  svg: SVGSVGElement,
  layout: LayoutResult,
  selectedId: string | null,
): Generator<void> {
  const features = [...layout.features].sort((a, b) => (
    (a.featureLane ?? 0) - (b.featureLane ?? 0) ||
    (b.featureOuterRadius ?? 0) - (a.featureOuterRadius ?? 0) ||
    a.yamlIndex - b.yamlIndex
  ));
  const inBandFeatureIds = new Set(
    layout.labels.filter((label) => label.placement === "in-band").map((label) => label.featureId),
  );
  for (const feature of features) {
    yield;
    const path = svgEl("path", svg.ownerDocument);
    path.classList.add("molbio-feature");
    // Monotone styles a class by type; export clones strip classes, so files stay byte-equal.
    const typeClass = `molbio-feature-class--${featureClassForType(feature.source.type)}`;
    path.classList.add(typeClass);
    if (feature.shape) {
      path.classList.add(`molbio-feature--${feature.shape}`);
    }

    // Color resolution: explicit override beats the type-based CSS variable.
    const fill = feature.colorOverride ?? `var(${feature.colorVar})`;
    const strokeVarName = feature.colorVar.replace(
      "--molbio-color-",
      "--molbio-stroke-",
    );
    const stroke = feature.colorOverride
      ? feature.colorOverride
      : `var(${strokeVarName})`;

    setAttrs(path, {
      d: feature.pathD,
      fill,
      stroke,
      "data-feature-id": feature.id,
      "data-workbench-feature-id": feature.id,
      // Stable cross-view hover key (matches the linear feature box's
      // data-feature-key): hovering this arc emphasizes the same feature's
      // glyph in the linear pane and vice versa. yamlIndex is identical for
      // the same feature in both renderers.
      "data-feature-key": String(feature.yamlIndex),
      "data-feature-shape": feature.shape,
      "data-feature-lane": feature.featureLane,
      "data-feature-lane-count": feature.featureLaneCount,
    });
    setSvgAccessibleLabel(path, feature.tooltip, svg);
    applyRenderedFeatureSelectionState(path, feature.id, selectedId);

    svg.appendChild(path);

    const hitArea = svgEl("path", svg.ownerDocument);
    hitArea.classList.add("molbio-feature-hit-area");
    setAttrs(hitArea, {
      d: feature.pathD,
      fill: "transparent",
      stroke: "none",
      "stroke-width": "0",
      // Keep the interactive region aligned to the visible filled arc. A wide
      // transparent stroke feels offset on dense, lane-stacked maps because it
      // overlaps neighboring arcs and empty space.
      "pointer-events": "fill",
      "data-feature-id": feature.id,
      "data-workbench-feature-id": feature.id,
      "data-feature-key": String(feature.yamlIndex),
      "data-feature-hit-area": "true",
      "aria-hidden": "true",
      focusable: "false",
    });
    svg.appendChild(hitArea);

    if (feature.glyphPathD) {
      const glyph = svgEl("path", svg.ownerDocument);
      glyph.classList.add("molbio-feature-glyph", "molbio-feature-glyph--path");
      setAttrs(glyph, {
        d: feature.glyphPathD,
        stroke,
        "data-feature-id": feature.id,
        "data-workbench-feature-id": feature.id,
        "data-feature-key": String(feature.yamlIndex),
        "data-feature-shape": feature.shape,
        "data-feature-lane": feature.featureLane,
        "data-feature-lane-count": feature.featureLaneCount,
      });
      setSvgAccessibleLabel(glyph, feature.tooltip, svg);
      applyRenderedFeatureSelectionState(glyph, feature.id, selectedId);
      svg.appendChild(glyph);
    }

    if (isPointFeature(feature.source, layout.plasmid.length)) {
      // A 1 or 2 bp feature has no visible arc: a radial mark across its band
      // shows where it is, and its name's leader starts at the mark's end.
      const { start, end } = feature.source;
      const span = end >= start ? end - start + 1 : layout.plasmid.length - start + 1 + end;
      const theta = bpToAngle(start + span / 2, layout.plasmid.length, layout.geometry.rotationDeg ?? 0);
      const { cx, cy } = layout.geometry;
      const inner = feature.featureInnerRadius ?? layout.geometry.ringInner;
      const outer = feature.featureOuterRadius ?? layout.geometry.ringOuter;
      const mark = svgEl("path", svg.ownerDocument);
      mark.classList.add("molbio-feature-point-mark");
      setAttrs(mark, {
        d: `M ${(cx + inner * Math.cos(theta)).toFixed(3)} ${(cy + inner * Math.sin(theta)).toFixed(3)} `
          + `L ${(cx + outer * Math.cos(theta)).toFixed(3)} ${(cy + outer * Math.sin(theta)).toFixed(3)}`,
        stroke: fill,
        "data-feature-point": "true",
        "data-feature-id": feature.id,
        "data-workbench-feature-id": feature.id,
        "data-feature-key": String(feature.yamlIndex),
        "aria-hidden": "true",
      });
      applyRenderedFeatureSelectionState(mark, feature.id, selectedId);
      svg.appendChild(mark);
    }

    if (feature.glyphCircle && !inBandFeatureIds.has(feature.id)) {
      const circle = svgEl("circle", svg.ownerDocument);
      circle.classList.add("molbio-feature-glyph", "molbio-feature-glyph--origin", typeClass);
      setAttrs(circle, {
        cx: feature.glyphCircle.cx,
        cy: feature.glyphCircle.cy,
        r: feature.glyphCircle.r,
        fill,
        stroke,
        "data-feature-id": feature.id,
        "data-workbench-feature-id": feature.id,
        "data-feature-key": String(feature.yamlIndex),
        "data-feature-shape": feature.shape,
        "data-feature-lane": feature.featureLane,
        "data-feature-lane-count": feature.featureLaneCount,
      });
      setSvgAccessibleLabel(circle, feature.tooltip, svg);
      applyRenderedFeatureSelectionState(circle, feature.id, selectedId);
      svg.appendChild(circle);
    }
  }
}

function applyRenderedFeatureSelectionState(
  el: SVGElement,
  featureId: string,
  selectedId: string | null,
): void {
  if (selectedId == null) return;
  el.classList.add(featureId === selectedId ? "is-selected" : "is-dimmed");
}

// ── Restriction sites ─────────────────────────────────────────────────────────

export const CIRCULAR_RESTRICTION_MARKER_HARD_CAP = 256;

function* renderRestrictionSites(
  svg: SVGSVGElement,
  layout: LayoutResult,
  highlightedId: string | null,
): Generator<void> {
  // A thinned cluster tick still draws when its name is on the map, so the
  // name's leader always ends at a visible cut.
  const named = new Set(layout.enzymeLabels.flatMap((label) =>
    label.memberRestrictIds?.length ? label.memberRestrictIds : label.restrictId ? [label.restrictId] : []));
  const clusterVisible = layout.restrictionSites.filter(
    (site) => site.restrictionClusterVisible !== false || site.id === highlightedId || named.has(site.id),
  );
  let renderedSites = clusterVisible;
  if (clusterVisible.length > CIRCULAR_RESTRICTION_MARKER_HARD_CAP) {
    const sampled = new Map<string, (typeof clusterVisible)[number]>();
    for (let index = 0; index < CIRCULAR_RESTRICTION_MARKER_HARD_CAP; index++) {
      const sourceIndex = Math.round(
        (index * (clusterVisible.length - 1))
        / Math.max(1, CIRCULAR_RESTRICTION_MARKER_HARD_CAP - 1),
      );
      const site = clusterVisible[sourceIndex];
      sampled.set(site.id, site);
    }
    if (highlightedId) {
      const highlighted = clusterVisible.find((site) => site.id === highlightedId);
      if (highlighted && !sampled.has(highlighted.id)) {
        const replaceable = [...sampled.keys()].find((id) => id !== highlightedId);
        if (replaceable && sampled.size >= CIRCULAR_RESTRICTION_MARKER_HARD_CAP) {
          sampled.delete(replaceable);
        }
        sampled.set(highlighted.id, highlighted);
      }
    }
    renderedSites = [...sampled.values()]
      .sort((a, b) => a.position - b.position)
      .slice(0, CIRCULAR_RESTRICTION_MARKER_HARD_CAP);
  }
  svg.setAttribute("data-restriction-site-count", String(layout.restrictionSites.length));
  svg.setAttribute("data-restriction-marker-count", String(renderedSites.length));
  svg.setAttribute(
    "data-restriction-sites-aggregated",
    String(renderedSites.length < layout.restrictionSites.length),
  );

  for (const site of renderedSites) {
    yield;
    if (site.cutSpanPathD) {
      const cutSpan = svgEl("path", svg.ownerDocument);
      cutSpan.classList.add("molbio-restrict-cut-span");
      if (site.overhangKind) cutSpan.classList.add(`molbio-restrict-cut-span--${site.overhangKind}`);
      if (site.unique) cutSpan.classList.add("molbio-restrict-cut-span--unique");
      if (site.typeIIs) cutSpan.classList.add("molbio-restrict-cut-span--type-iis");
      if (site.id === highlightedId) cutSpan.classList.add("is-highlighted");
      setAttrs(cutSpan, {
        d: site.cutSpanPathD,
        "data-restrict-decoration-id": site.id,
        "data-enzyme": site.enzyme,
        "data-position": site.position,
        "data-overhang-kind": site.overhangKind,
        "data-overhang-length": site.overhangLength,
        "data-top-cut": site.topCutPosition,
        "data-bottom-cut": site.bottomCutPosition,
        "data-recognition-start": site.recognitionStartPosition,
        "data-recognition-end": site.recognitionEndPosition,
        "data-type-iis-top-offset": site.typeIIsTopOffset,
        "data-type-iis-bottom-offset": site.typeIIsBottomOffset,
        "data-type-iis": site.typeIIs ? "true" : undefined,
        "aria-hidden": "true",
      });
      svg.appendChild(cutSpan);
    }

    if (site.bottomCutPathD) {
      const bottomCut = svgEl("path", svg.ownerDocument);
      bottomCut.classList.add("molbio-restrict-bottom-cut");
      if (site.overhangKind) bottomCut.classList.add(`molbio-restrict-bottom-cut--${site.overhangKind}`);
      if (site.unique) bottomCut.classList.add("molbio-restrict-bottom-cut--unique");
      if (site.typeIIs) bottomCut.classList.add("molbio-restrict-bottom-cut--type-iis");
      if (site.id === highlightedId) bottomCut.classList.add("is-highlighted");
      setAttrs(bottomCut, {
        d: site.bottomCutPathD,
        "data-restrict-decoration-id": site.id,
        "data-enzyme": site.enzyme,
        "data-position": site.position,
        "data-overhang-kind": site.overhangKind,
        "data-overhang-length": site.overhangLength,
        "data-top-cut": site.topCutPosition,
        "data-bottom-cut": site.bottomCutPosition,
        "data-recognition-start": site.recognitionStartPosition,
        "data-recognition-end": site.recognitionEndPosition,
        "data-type-iis-top-offset": site.typeIIsTopOffset,
        "data-type-iis-bottom-offset": site.typeIIsBottomOffset,
        "data-type-iis": site.typeIIs ? "true" : undefined,
        "aria-hidden": "true",
      });
      svg.appendChild(bottomCut);
    }

    const path = svgEl("path", svg.ownerDocument);
    path.classList.add("molbio-restrict-site");
    if (site.digestUnavailableReason) path.classList.add("molbio-restrict-recognition-only");
    if (site.unique) path.classList.add("molbio-restrict-site--unique");
    if ((site.restrictionClusterSize ?? 0) >= 2) {
      path.classList.add("molbio-restrict-site--clustered");
      if (site.restrictionClusterVisible === false && !named.has(site.id)) {
        path.classList.add("molbio-restrict-site--cluster-hit");
      } else {
        path.classList.add("molbio-restrict-site--cluster-visible");
      }
    }
    if (site.id === highlightedId) path.classList.add("is-highlighted");
    setAttrs(path, {
      d: site.pathD,
      "data-restrict-id": site.id,
      "data-enzyme": site.enzyme,
      "data-position": site.position,
      "data-overhang-kind": site.overhangKind,
      "data-overhang-length": site.overhangLength,
      "data-top-cut": site.topCutPosition,
      "data-bottom-cut": site.bottomCutPosition,
      "data-recognition-start": site.recognitionStartPosition,
      "data-recognition-end": site.recognitionEndPosition,
      "data-digest-unavailable-reason": site.digestUnavailableReason,
      "data-type-iis-top-offset": site.typeIIsTopOffset,
      "data-type-iis-bottom-offset": site.typeIIsBottomOffset,
      "data-type-iis": site.typeIIs ? "true" : undefined,
      "data-restrict-cluster": site.restrictionClusterKey,
      "data-restrict-cluster-size": site.restrictionClusterSize,
      "data-restrict-cluster-ordinal": site.restrictionClusterOrdinal,
      "data-restrict-label": site.tooltip,
      "aria-hidden": "true",
    });
    svg.appendChild(path);
  }
}

// ── Enzyme labels ─────────────────────────────────────────────────────────────

function renderEnzymeLabelLeaders(svg: SVGSVGElement, layout: LayoutResult): void {
  for (const label of layout.enzymeLabels) {
    if (!label.leaderPathD) continue;
    const restrictId = label.restrictId ?? `restrict-${label.enzyme}-${label.position}`;
    const memberRestrictIds = label.memberRestrictIds?.length ? label.memberRestrictIds : [restrictId];
    const path = svgEl("path", svg.ownerDocument);
    // Include molbio-enzyme-label so map-export "hide enzyme labels" removes
    // the leader path with its text counterpart.
    path.classList.add("molbio-enzyme-label", "molbio-enzyme-label-leader");
    setAttrs(path, {
      d: label.leaderPathD,
      "data-restrict-id": restrictId,
      "data-restrict-member-ids": memberRestrictIds.join(" "),
      "data-enzyme": label.enzyme,
      "data-position": label.position,
      "data-restrict-member-count": label.memberCount ?? 1,
      "data-restrict-hidden-count": label.hiddenCount ?? 0,
      "aria-hidden": "true",
    });
    svg.appendChild(path);
  }
}

/** Line pitch of a wrapped enzyme label; layout.ts boxes use the same 13 units. */
const ENZYME_LABEL_LINE_HEIGHT = 13;

function renderEnzymeLabels(svg: SVGSVGElement, layout: LayoutResult): void {
  const recognitionOnly = new Map(layout.restrictionSites.filter((site) => site.digestUnavailableReason).map((site) => [site.id, site.tooltip]));
  for (const label of layout.enzymeLabels) {
    const text = label.text ?? label.enzyme;
    const restrictId = label.restrictId ?? `restrict-${label.enzyme}-${label.position}`;
    const memberRestrictIds = label.memberRestrictIds?.length ? label.memberRestrictIds : [restrictId];
    const el = svgEl("text", svg.ownerDocument);
    el.classList.add("molbio-enzyme-label");
    if (label.placement === "inside") el.classList.add("molbio-enzyme-label--inside");
    if (label.unique) el.classList.add("molbio-enzyme-label--unique");
    if ((label.memberCount ?? 1) > 1) el.classList.add("molbio-enzyme-label--grouped");
    if ((label.hiddenCount ?? 0) > 0) el.classList.add("molbio-enzyme-label--culled");
    setAttrs(el, {
      x: label.x,
      y: label.y,
      "text-anchor": label.anchor,
      "dominant-baseline": label.baseline,
      "data-restrict-id": restrictId,
      "data-restrict-member-ids": memberRestrictIds.join(" "),
      "data-enzyme": label.enzyme,
      "data-position": label.position,
      "data-restrict-member-count": label.memberCount ?? 1,
      "data-restrict-hidden-count": label.hiddenCount ?? 0,
      "data-restrict-label": memberRestrictIds.some((id) => recognitionOnly.has(id))
        ? memberRestrictIds.map((id) => recognitionOnly.get(id)).filter(Boolean).join("\n")
        : `${text} (${label.position.toLocaleString()} bp)`,
      "aria-hidden": "true",
    });
    if (label.lines && label.lines.length > 1) {
      // One tspan per line, the block placed as the label's baseline asks.
      const lineHeight = ENZYME_LABEL_LINE_HEIGHT;
      const first = label.baseline === "middle" ? -((label.lines.length - 1) / 2) * lineHeight
        : label.baseline === "auto" ? -(label.lines.length - 1) * lineHeight : 0;
      label.lines.forEach((line, index) => {
        const tspan = svgEl("tspan", svg.ownerDocument);
        setAttrs(tspan, { x: label.x, dy: index === 0 ? first : lineHeight });
        tspan.appendChild(svg.ownerDocument.createTextNode(line));
        el.appendChild(tspan);
      });
    } else {
      el.appendChild(svg.ownerDocument.createTextNode(text));
    }
    svg.appendChild(el);
  }
}

// ── Library primers ──────────────────────────────────────────────────────────

/** A clear band this many layout units wide around each arrow: about 24 px of target in all. */
const PRIMER_HIT_STROKE = 18;

/** One transparent copy of each interactive arrow, widened by a stroke, as its pointer target. */
function renderPrimerHits(svg: SVGSVGElement, layout: LayoutResult, interactive: boolean): Map<string, SVGPathElement> {
  const hits = new Map<string, SVGPathElement>();
  if (!interactive) return hits;
  for (const primer of layout.primers ?? []) {
    const hit = svgEl("path", svg.ownerDocument);
    hit.classList.add("molbio-map-primer-hit");
    setAttrs(hit, {
      d: primer.pathD,
      fill: "transparent",
      stroke: "transparent",
      "stroke-width": PRIMER_HIT_STROKE,
      "stroke-linejoin": "round",
      "data-primer-hit": "true",
      "data-primer-id": primer.id,
      "aria-hidden": "true",
    });
    svg.appendChild(hit);
    hits.set(primer.id, hit);
  }
  return hits;
}

function renderPrimers(
  svg: SVGSVGElement,
  layout: LayoutResult,
  hits: ReadonlyMap<string, SVGPathElement>,
  onRangeSelect: ((startBp: number, endBp: number) => void) | undefined,
): void {
  for (const primer of layout.primers ?? []) {
    const path = svgEl("path", svg.ownerDocument);
    path.classList.add("molbio-map-primer-arrow",
      primer.strand > 0 ? "molbio-map-primer-arrow--forward" : "molbio-map-primer-arrow--reverse");
    if (primer.preview) path.classList.add("molbio-map-primer-arrow--preview");
    setAttrs(path, {
      d: primer.pathD,
      "data-primer-id": primer.id,
      "data-primer-name": primer.primerName,
      "data-primer-start": primer.start,
      "data-primer-end": primer.end,
      "data-primer-strand": primer.strand,
      "data-primer-lane": primer.lane,
    });
    svg.appendChild(path);
    const hit = hits.get(primer.id);
    if (onRangeSelect && hit) {
      wirePrimerArrow(svg, primer, path, [hit, path], path, onRangeSelect);
    } else {
      path.setAttribute("role", "img");
      setSvgAccessibleLabel(path, primer.tooltip, svg);
    }
  }
}

function renderPrimerLabels(svg: SVGSVGElement, layout: LayoutResult): void {
  for (const label of layout.primerLabels ?? []) {
    if (label.leaderPathD) {
      const leader = svgEl("path", svg.ownerDocument);
      leader.classList.add("molbio-map-primer-leader");
      setAttrs(leader, { d: label.leaderPathD, "data-primer-id": label.primerId, "aria-hidden": "true" });
      svg.appendChild(leader);
    }
    const text = svgEl("text", svg.ownerDocument);
    text.classList.add("molbio-map-primer-label");
    setAttrs(text, {
      x: label.x,
      y: label.y,
      "text-anchor": label.anchor,
      "dominant-baseline": label.baseline,
      "data-primer-id": label.primerId,
      "aria-hidden": "true",
    });
    text.appendChild(svg.ownerDocument.createTextNode(label.text));
    svg.appendChild(text);
  }
}

// ── Screen text ─────────────────────────────────────────────────────────

/** The hidden-names note shows a lone name to this many characters, then an ellipsis. */
export const SCREEN_NAME_MAX_CHARS = 24;

/** The name as the hidden-names note shows it: whole to 24 characters, then the first 23 and an ellipsis. */
export function screenMapName(text: string): string {
  const chars = graphemes(text);
  return chars.length > SCREEN_NAME_MAX_CHARS ? `${chars.slice(0, SCREEN_NAME_MAX_CHARS - 1).join("").trimEnd()}…` : text;
}

// ── Label leaders ──────────────────────────────────────────────────────────────

function renderLabelLeaders(svg: SVGSVGElement, layout: LayoutResult): void {
  const featuresById = new Map(layout.features.map((feature) => [feature.id, feature]));
  const denseLabelSet = layout.labels.length > 10;
  for (const label of layout.labels) {
    if (label.leaderPathD == null) continue;
    const path = svgEl("path", svg.ownerDocument);
    path.classList.add("molbio-label-leader");
    const feature = featuresById.get(label.featureId);
    if (denseLabelSet || (feature?.featureLaneCount ?? 1) > 1) {
      path.classList.add("molbio-label-leader--dense");
    }
    // A point feature's name hangs on its leader alone, so the leader is solid ink.
    if (feature && isPointFeature(feature.source, layout.plasmid.length)) {
      path.classList.add("molbio-label-leader--point");
      path.setAttribute("data-feature-point", "true");
    }
    setAttrs(path, {
      d: label.leaderPathD,
      "data-feature-id": label.featureId,
      "data-workbench-feature-id": label.featureId,
      "data-feature-key": feature ? String(feature.yamlIndex) : undefined,
      "aria-hidden": "true",
    });
    svg.appendChild(path);
  }
}

// ── Feature labels ────────────────────────────────────────────────────────────

interface DocumentFontEpochTracker {
  epoch: number;
  headObserver: MutationObserver | null;
  rootObserver: MutationObserver | null;
}

const documentFontEpochs = new WeakMap<Document, DocumentFontEpochTracker>();
const featureWidthCaches = new WeakMap<Document, Map<string, Map<string, number>>>();
const featureWidthContextCache = new WeakMap<Document, Map<string, { epoch: number; fontKey: string }>>();
const nameInkCaches = new WeakMap<Document, Map<string, Map<string, MeasuredNameInk | null>>>();
const nameInkContextCache = new WeakMap<Document, Map<string, { epoch: number; fontKey: string; paintedSize: number }>>();
const nameInkContexts = new WeakMap<Document, CanvasRenderingContext2D | null>();

function getDocumentFontEpoch(doc: Document): number {
  let tracker = documentFontEpochs.get(doc);
  if (!tracker) {
    const bump = () => {
      if (tracker) tracker.epoch += 1;
    };
    const clearAll = () => {
      bump();
      featureWidthCaches.get(doc)?.clear();
      featureWidthContextCache.get(doc)?.clear();
      nameInkCaches.get(doc)?.clear();
      nameInkContextCache.get(doc)?.clear();
    };
    const ObserverCtor = doc.defaultView?.MutationObserver;
    let headObserver: MutationObserver | null = null;
    let rootObserver: MutationObserver | null = null;
    if (ObserverCtor) {
      if (doc.head) {
        headObserver = new ObserverCtor(bump);
        headObserver.observe(doc.head, { childList: true, subtree: true, characterData: true, attributes: true });
      }
      rootObserver = new ObserverCtor(bump);
      if (doc.documentElement) {
        rootObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
      }
      if (doc.body) {
        rootObserver.observe(doc.body, { attributes: true, attributeFilter: ["class", "style"] });
      }
    }
    doc.fonts?.addEventListener?.("loadingdone", clearAll);
    doc.fonts?.addEventListener?.("loadingerror", clearAll);
    tracker = { epoch: 1, headObserver, rootObserver };
    documentFontEpochs.set(doc, tracker);
  }
  // Synchronously drain queued style/theme mutations so immediate re-reads after
  // stylesheet edits never observe a stale epoch.
  if (
    (tracker.headObserver?.takeRecords().length ?? 0) > 0
    || (tracker.rootObserver?.takeRecords().length ?? 0) > 0
  ) {
    tracker.epoch += 1;
  }
  return tracker.epoch;
}

function hostFontContextSignature(host: HTMLElement, doc: Document): string {
  const parts: string[] = [
    doc.documentElement?.className ?? "",
    doc.documentElement?.getAttribute("style") ?? "",
    doc.body?.className ?? "",
    doc.body?.getAttribute("style") ?? "",
  ];
  for (let current: HTMLElement | null = host; current && current !== doc.body; current = current.parentElement) {
    parts.push(current.className, current.getAttribute("style") ?? "");
  }
  return parts.join("\x1f");
}

function hasSvgTextLengthSupport(doc: Document): boolean {
  return typeof svgEl("text", doc).getComputedTextLength === "function";
}

/** Measure themed feature text only when rebuilding a map, never during pan
 * or drag. All probe writes precede width reads; the temporary SVG is removed
 * even if an embedded/headless runtime cannot supply SVG text metrics. */
export function measureCircularFeatureLabelWidths(
  host: HTMLElement,
  names: readonly string[],
): Readonly<Record<string, number>> | undefined {
  if (!host.isConnected || names.length === 0) return undefined;
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win || !hasSvgTextLengthSupport(doc)) return undefined;

  const epoch = getDocumentFontEpoch(doc);
  const fontsReady = !doc.fonts || doc.fonts.status === "loaded";
  const contextSig = hostFontContextSignature(host, doc);
  const uniqueNames = Array.from(new Set(names));

  if (fontsReady) {
    const knownContext = featureWidthContextCache.get(doc)?.get(contextSig);
    const knownWidths = knownContext && knownContext.epoch === epoch
      ? featureWidthCaches.get(doc)?.get(knownContext.fontKey)
      : undefined;
    if (knownWidths) {
      let allCached = true;
      const fastResult: Record<string, number> = Object.create(null);
      for (const name of uniqueNames) {
        const width = knownWidths.get(name);
        if (width === undefined) {
          allCached = false;
          break;
        }
        fastResult[name] = width;
      }
      if (allCached) {
        return Object.keys(fastResult).length ? fastResult : undefined;
      }
    }
  }

  const probe = svgEl("svg", doc);
  probe.classList.add("molbio-plasmid-svg", "molbio-molecular-workbench-circular-svg");
  probe.dataset.molbioWorkbenchCircularMap = "full";
  probe.setAttribute("aria-hidden", "true");
  probe.classList.add("molbio-measure-probe");
  const sample = svgEl("text", doc);
  sample.classList.add("molbio-label", "molbio-label--external");
  probe.appendChild(sample);
  // Mirror the renderer's font-inheriting wrapper as well as its SVG classes.
  const wrapper = doc.createElement("div");
  wrapper.className = "molbio-plasmid-container";
  wrapper.classList.add("molbio-measure-probe");
  wrapper.appendChild(probe);
  host.appendChild(wrapper);
  try {
    if (typeof sample.getComputedTextLength !== "function") return undefined;
    const style = win.getComputedStyle(sample);
    // Explicit longhands matter: a shorthand can be empty in Electron, and
    // theme changes can adjust weight/spacing without changing the family.
    const fontKey = [style.fontFamily, style.fontSize, style.fontWeight, style.fontStyle,
      style.fontStretch, style.fontVariant, style.letterSpacing, style.wordSpacing,
      style.fontKerning, style.fontFeatureSettings, style.fontVariationSettings].join("|");
    let fonts = featureWidthCaches.get(doc);
    if (!fonts) {
      fonts = new Map(); featureWidthCaches.set(doc, fonts);
    }
    let widths = fonts.get(fontKey);
    if (!widths) {
      if (fonts.size >= 8) fonts.delete(fonts.keys().next().value!);
      widths = new Map(); fonts.set(fontKey, widths);
    }
    if (fontsReady) {
      let contextMap = featureWidthContextCache.get(doc);
      if (!contextMap) {
        contextMap = new Map(); featureWidthContextCache.set(doc, contextMap);
      }
      if (contextMap.size >= 16) contextMap.delete(contextMap.keys().next().value!);
      contextMap.set(contextSig, { epoch, fontKey });
    }
    const pending: Array<{ name: string; text: SVGTextElement }> = [];
    const result: Record<string, number> = Object.create(null);
    for (const name of uniqueNames) {
      const known = widths.get(name);
      if (known !== undefined) { result[name] = known; continue; }
      const text = sample.cloneNode(false) as SVGTextElement;
      text.textContent = name;
      probe.appendChild(text);
      pending.push({ name, text });
    }
    for (const { name, text } of pending) {
      const width = text.getComputedTextLength();
      if (!(width > 0) || !Number.isFinite(width)) continue;
      result[name] = width;
      if (widths.size >= 1024) widths.delete(widths.keys().next().value!);
      // Don't cache a fallback font while a theme's webfont is still loading.
      if (fontsReady) widths.set(name, width);
    }
    return Object.keys(result).length ? result : undefined;
  } finally {
    // Detach the SVG too: queued subtree observers can inspect a removed
    // wrapper later and must not mistake its probe for a completed map render.
    probe.remove();
    wrapper.remove();
  }
}

/**
 * The real ink of each name as the Workbench map paints it on a band: canvas `measureText` in the computed
 * font of an in-band name (its selected weight too) at the size the SVG lays it out, `labelScale` layout units
 * a px. Each figure is the largest of the plain and selected weights, the ink box and the SVG's own advance,
 * rounded up, so it never falls short of what is painted. It is measured at that size rounded down to a
 * quarter px and scaled up: a smaller size is never tighter (optical sizes only tighten as type grows), and a
 * resize reuses the cache. A name whose canvas advance disagrees with the SVG's (another face resolved) is left
 * out, and the layout estimates it.
 */
export function measureCircularInBandNameInk(
  host: HTMLElement,
  names: readonly string[],
  labelScale = 1,
): Readonly<Record<string, MeasuredNameInk>> | undefined {
  if (!host.isConnected || names.length === 0 || !(labelScale > 0) || !Number.isFinite(labelScale)) return undefined;
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win || !hasSvgTextLengthSupport(doc)) return undefined;

  const epoch = getDocumentFontEpoch(doc);
  const fontsReady = !doc.fonts || doc.fonts.status === "loaded";
  const contextSig = `${hostFontContextSignature(host, doc)}\x1fscale:${labelScale}`;
  const uniqueNames = Array.from(new Set(names));

  if (fontsReady) {
    const knownContext = nameInkContextCache.get(doc)?.get(contextSig);
    const knownPerEm = knownContext && knownContext.epoch === epoch
      ? nameInkCaches.get(doc)?.get(knownContext.fontKey)
      : undefined;
    if (knownPerEm) {
      let allCached = true;
      const toPx = knownContext!.paintedSize / labelScale;
      const up = (value: number) => Math.ceil(value * toPx * 16) / 16;
      const fastResult: Record<string, MeasuredNameInk> = Object.create(null);
      for (const name of uniqueNames) {
        if (!name.trim()) continue;
        if (!knownPerEm.has(name)) {
          allCached = false;
          break;
        }
        const em = knownPerEm.get(name);
        if (em) {
          fastResult[name] = { width: up(em.width), ascent: up(em.ascent), descent: up(em.descent), fontPx: toPx };
        }
      }
      if (allCached) {
        return Object.keys(fastResult).length ? fastResult : undefined;
      }
    }
  }

  const probe = svgEl("svg", doc);
  probe.classList.add("molbio-plasmid-svg", "molbio-molecular-workbench-circular-svg");
  probe.dataset.molbioWorkbenchCircularMap = "full";
  probe.setAttribute("aria-hidden", "true");
  probe.classList.add("molbio-measure-probe");
  probe.style.setProperty("--molbio-circular-label-scale", String(labelScale));
  const samples = [false, true].map((selected) => {
    const sample = svgEl("text", doc);
    sample.classList.add("molbio-label", "molbio-label--in-band");
    if (selected) sample.classList.add("is-selected");
    probe.appendChild(sample);
    return sample;
  });
  const wrapper = doc.createElement("div");
  wrapper.className = "molbio-plasmid-container";
  wrapper.classList.add("molbio-measure-probe");
  wrapper.appendChild(probe);
  host.appendChild(wrapper);
  try {
    // A headless DOM has no SVG text metrics: leave the layout on its estimates, before touching a canvas.
    if (typeof samples[0].getComputedTextLength !== "function") return undefined;
    const styles = samples.map((sample) => win.getComputedStyle(sample));
    const paintedSize = parseFloat(styles[0].fontSize);
    // Canvas reproduces family, size, weight and style; a stretched or small-caps face would not match.
    if (!(paintedSize > 0) || styles.some((style) => parseFloat(style.fontSize) !== paintedSize
      || !/^(normal|100%)?$/.test(style.fontStretch) || !/^(normal)?$/.test(style.fontVariantCaps ?? "normal"))) return undefined;
    let ctx = nameInkContexts.get(doc);
    if (ctx === undefined) {
      try { ctx = doc.createElement("canvas").getContext("2d"); } catch { ctx = null; }
      nameInkContexts.set(doc, ctx);
    }
    if (!ctx || typeof ctx.measureText !== "function") return undefined;
    const context = ctx;
    const size = Math.max(1, Math.floor(paintedSize * 4) / 4);
    const fonts = styles.map((style) => `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`);
    const fontKey = [size, ...styles.flatMap((style) => [style.fontFamily, style.fontWeight, style.fontStyle,
      style.letterSpacing, style.wordSpacing, style.fontKerning, style.fontFeatureSettings, style.fontVariationSettings])].join("|");
    let caches = nameInkCaches.get(doc);
    if (!caches) {
      caches = new Map(); nameInkCaches.set(doc, caches);
    }
    let perEm = caches.get(fontKey);
    if (!perEm) {
      if (caches.size >= 8) caches.delete(caches.keys().next().value!);
      perEm = new Map(); caches.set(fontKey, perEm);
    }
    if (fontsReady) {
      let contextMap = nameInkContextCache.get(doc);
      if (!contextMap) {
        contextMap = new Map(); nameInkContextCache.set(doc, contextMap);
      }
      if (contextMap.size >= 16) contextMap.delete(contextMap.keys().next().value!);
      contextMap.set(contextSig, { epoch, fontKey, paintedSize });
    }
    // Ink per em at the measuring size, scaled to the painted size and to screen px.
    const toPx = paintedSize / labelScale;
    const up = (value: number) => Math.ceil(value * toPx * 16) / 16;
    const result: Record<string, MeasuredNameInk> = Object.create(null);
    const publish = (name: string, em: MeasuredNameInk) => {
      result[name] = { width: up(em.width), ascent: up(em.ascent), descent: up(em.descent), fontPx: toPx };
    };
    const pending: Array<{ name: string; texts: SVGTextElement[] }> = [];
    for (const name of uniqueNames) {
      if (perEm.has(name)) {
        const known = perEm.get(name);
        if (known) publish(name, known);
        continue;
      }
      if (!name.trim()) continue;
      const texts = samples.map((sample) => {
        const text = sample.cloneNode(false) as SVGTextElement;
        text.style.fontSize = `${size}px`;
        text.textContent = name;
        probe.appendChild(text);
        return text;
      });
      pending.push({ name, texts });
    }
    for (const { name, texts } of pending) {
      const advances = texts.map((text) => text.getComputedTextLength());
      if (!advances.every((advance) => advance > 0 && Number.isFinite(advance))) continue;
      let width = Math.max(...advances), ascent = 0, descent = 0, agrees = true;
      fonts.forEach((font, index) => {
        context.font = font;
        const metrics = context.measureText(name);
        if (!(Math.abs(metrics.width - advances[index]) <= Math.max(0.5, advances[index] * 0.02))) agrees = false;
        width = Math.max(width, metrics.width, metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight);
        ascent = Math.max(ascent, metrics.actualBoundingBoxAscent);
        descent = Math.max(descent, metrics.actualBoundingBoxDescent);
      });
      if (!agrees || ![ascent, descent].every(Number.isFinite)) {
        if (fontsReady) {
          if (perEm.size >= 1024) perEm.delete(perEm.keys().next().value!);
          perEm.set(name, null);
        }
        continue;
      }
      const em = { width: width / size, ascent: Math.max(0, ascent) / size, descent: Math.max(0, descent) / size, fontPx: 1 };
      publish(name, em);
      if (perEm.size >= 1024) perEm.delete(perEm.keys().next().value!);
      // Don't cache a fallback font while a theme's webfont is still loading.
      if (fontsReady) perEm.set(name, em);
    }
    return Object.keys(result).length ? result : undefined;
  } finally {
    probe.remove();
    wrapper.remove();
  }
}

function renderLabels(
  svg: SVGSVGElement,
  layout: LayoutResult,
  selectedId: string | null,
): void {
  const featuresById = new Map(layout.features.map((feature) => [feature.id, feature]));
  for (const label of layout.labels) {
    const feature = featuresById.get(label.featureId);
    const fullLabel = feature?.source.name ?? label.text;
    const text = svgEl("text", svg.ownerDocument);
    text.classList.add("molbio-label");
    text.classList.add(label.placement === "in-band" ? "molbio-label--in-band"
      : label.placement === "inside" ? "molbio-label--inside" : "molbio-label--external");
    const curved = label.placement === "in-band" && label.textPathD != null;
    setAttrs(text, {
      x: curved ? undefined : label.x,
      y: curved ? undefined : label.y,
      "text-anchor": label.anchor,
      "dominant-baseline": label.baseline,
      // A name on its band sits on its alphabetic baseline, lowered by the middle of its own ink (the dot of an i
      // included): its glyphs are centred on the band's midline and stay inside it.
      // Measured ink (the Workbench map) carries its own centre; otherwise the upper-bound estimate's.
      dy: label.placement === "in-band" ? `${+(label.inkDyEm ?? nameInkCentreDyEm(label.text)).toFixed(3)}em` : undefined,
      transform: !curved && label.placement === "in-band" && Number.isFinite(label.rotationDeg)
        ? `rotate(${label.rotationDeg} ${label.x} ${label.y})`
        : undefined,
      "data-feature-id": label.featureId,
      "data-workbench-feature-id": label.featureId,
      "data-feature-key": feature ? String(feature.yamlIndex) : undefined,
      "data-full-label": fullLabel,
      "data-label-path-direction": curved
        ? label.textPathReversed
          ? "counter-clockwise"
          : "clockwise"
        : undefined,
    });
    setSvgAccessibleLabel(text, fullLabel, svg);

    // Apply selection state to re-renders after pan/zoom.
    if (selectedId != null) {
      if (label.featureId === selectedId) {
        text.classList.add("is-selected");
      } else {
        text.classList.add("is-dimmed");
      }
    }

    if (curved) {
      const pathId = `molbio-feature-label-path-${++featureLabelPathId}`;
      const path = svgEl("path", svg.ownerDocument);
      path.classList.add("molbio-label-path");
      setAttrs(path, {
        id: pathId,
        d: label.textPathD,
        fill: "none",
        stroke: "none",
        "pointer-events": "none",
        "aria-hidden": "true",
        focusable: "false",
      });
      svg.appendChild(path);

      const textPath = svgEl("textPath", svg.ownerDocument);
      setAttrs(textPath, {
        href: `#${pathId}`,
        startOffset: "50%",
        "text-anchor": "middle",
        "aria-hidden": "true",
      });
      // SVG2 `href` is supported by Obsidian's Chromium runtime. Keep the
      // namespaced form too so exported SVGs remain compatible with older
      // image pipelines.
      textPath.setAttributeNS(XLINK_NS, "xlink:href", `#${pathId}`);
      textPath.appendChild(svg.ownerDocument.createTextNode(label.text));
      text.appendChild(textPath);
    } else {
      text.appendChild(svg.ownerDocument.createTextNode(label.text));
    }
    svg.appendChild(text);
  }
}

// ── Center label ─────────────────────────────────────────────────────────────

// The name is formatted by layout.ts `formatCenterName`, which also sizes the
// title's box so ring numbers keep clear of it.
type TitleBox = { x: number; y: number; w: number; h: number };

/** Text of 12 px type drawn at (x, y) with its anchor and baseline, as a box in layout units. */
function drawnTextBox(text: string, x: number, y: number, anchor: string | undefined, baseline: string | undefined, u: number): TitleBox {
  const w = mapTextWidth(text, 12) * u + 4 * u;
  const h = 14 * u;
  // "auto" is the alphabetic baseline: about 11 above it and 3 below; "hanging" hangs from y; "middle" is centred on it.
  const top = baseline === "hanging" ? y : baseline === "middle" ? y - h / 2 : y - 11 * u;
  return { x: anchor === "end" ? x - w : anchor === "start" ? x : x - w / 2, y: top, w, h };
}

/** What the ring draws inside the backbone near its centre: ring numbers, and names and cuts the layout put inside. */
function insideRingBoxes(layout: LayoutResult, u: number): TitleBox[] {
  const boxes: TitleBox[] = [];
  for (const tick of layout.ticks) {
    if (tick.major && tick.labelX != null && tick.labelY != null) boxes.push(drawnTextBox(tick.bp.toLocaleString(), tick.labelX, tick.labelY, tick.labelAnchor, tick.labelBaseline, u));
  }
  for (const label of layout.labels) if (label.placement === "inside") boxes.push(drawnTextBox(label.text, label.x, label.y, label.anchor, label.baseline, u));
  for (const label of layout.enzymeLabels) if (label.placement === "inside") boxes.push(drawnTextBox(label.text ?? label.enzyme, label.x, label.y, label.anchor, label.baseline, u));
  for (const label of layout.primerLabels ?? []) boxes.push(drawnTextBox(label.text, label.x, label.y, label.anchor, label.baseline, u));
  return boxes;
}

/**
 * The centre name for a screen map: whole on one line, or two lines when the first line above the solver's one
 * reserved line is clear of the ring numbers and names drawn inside the ring (it narrows its lines to find room).
 * When no two-line form is clear, one line ends in an ellipsis at its end, the width the layout reserved: never a
 * cut in the middle, and never a name over a number.
 */
function screenCenterRows(layout: LayoutResult, u: number): string[] {
  const { name, cx, cy } = layout.center;
  // The solver reserves the width of the single-line title (`formatCenterName`, at most 32 characters), so no row
  // exceeds it and cleared numbers/names stay clear of every row. If a row cannot fit that width, fall back to the
  // single-line form.
  const room = centerNameMaxWidth(layout.geometry, u);
  const oldTitle = formatCenterName(name, room);
  const reserved = Math.min(room, mapTextWidth(oldTitle, 15));
  const within = (candidate: string[]): boolean => candidate.every((row) => mapTextWidth(row, 15) <= reserved);
  const rows = centerNameLines(name, reserved);
  if (!within(rows)) return [oldTitle];
  if (rows.length === 1) return rows;
  const others = insideRingBoxes(layout, u);
  const clear = (candidate: string[]): boolean => candidate.every((row, index) => {
    const w = mapTextWidth(row, 15) * u + 4 * u;
    // Row baselines: the last on cy - 6u, each earlier one 17u higher; type 15 px, so 11u above and 4u below.
    const baseline = cy - 6 * u - 17 * u * (candidate.length - 1 - index);
    const box = { x: cx - w / 2 - 2 * u, y: baseline - 11 * u - 2 * u, w: w + 4 * u, h: 17 * u + 4 * u };
    return !others.some((o) => box.x < o.x + o.w && o.x < box.x + box.w && box.y < o.y + o.h && o.y < box.y + box.h);
  });
  for (const share of [1, 0.85, 0.7]) {
    const narrower = share === 1 ? rows : centerNameLines(name, reserved * share);
    if (narrower.length === 2 && within(narrower) && clear(narrower)) return narrower;
  }
  return [fitMapText(centerNameLines(name, Infinity)[0], reserved, 15)];
}

function renderCenter(svg: SVGSVGElement, layout: LayoutResult, screenText: boolean): void {
  const { name, lengthText, cx, cy } = layout.center;

  const nameEl = svgEl("text", svg.ownerDocument);
  nameEl.classList.add("molbio-center-name");
  const u = layout.labelScale ?? 1;
  setAttrs(nameEl, { x: cx, y: cy - 6 * u });
  if (screenText) {
    // A name that does not fit one line takes a second above the length; the last line keeps the single-line baseline.
    const lines = screenCenterRows(layout, u);
    if (lines.length === 1) nameEl.textContent = lines[0];
    else lines.forEach((line, index) => {
      const row = svgEl("tspan", svg.ownerDocument);
      setAttrs(row, { x: cx, dy: index === 0 ? -17 * u * (lines.length - 1) : 17 * u });
      row.textContent = line;
      nameEl.appendChild(row);
    });
  } else {
    nameEl.textContent = formatCenterName(name, centerNameMaxWidth(layout.geometry, u));
  }
  const nameTitle = svgEl("title", svg.ownerDocument);
  nameTitle.textContent = name;
  nameEl.appendChild(nameTitle);
  svg.appendChild(nameEl);

  const lengthEl = svgEl("text", svg.ownerDocument);
  lengthEl.classList.add("molbio-center-length");
  setAttrs(lengthEl, { x: cx, y: cy + 10 * u });
  lengthEl.textContent = lengthText;
  svg.appendChild(lengthEl);

  // The circular-map center is just name + length (2 lines). The topology word
  // ("CIRCULAR") is redundant on a visibly-circular map, so it is not drawn.
}

// ── Pan/Zoom interaction ──────────────────────────────────────────────────────

/**
 * Attach modifier-wheel zoom, drag selection, and explicit pan listeners.
 *
 * Zoom-toward-cursor math:
 *   Let P_svg be the SVG-user-unit coordinates of the cursor before zoom.
 *   After changing scale from s to s', we want P_svg to remain at the same
 *   screen position. The viewBox origin changes from vbX to vbX', satisfying:
 *
 *     P_svg = vbX + (cursor_clientX / svgW) * vbW
 *           = vbX' + (cursor_clientX / svgW) * vbW'
 *
 *   Solving for the required panX shift (in user units):
 *
 *     deltaX = (1/s - 1/s') * (cursor_svgX - cx)
 *
 *   Where cursor_svgX is the cursor position in UNSCALED user units from the
 *   layout center. We compute this using the client-to-SVG mapping.
 *
 * Click vs. drag:
 *   mousedown records start position. If the total displacement at mouseup
 *   is less than 3 px (client space), it's treated as a click.
 */
function attachPanZoom(
  svg: SVGSVGElement,
  layout: LayoutResult,
  initialViewport: Viewport,
  onViewportChange: (next: Viewport) => void,
  zoomOverlay?: HTMLElement,
  navigationControls?: MapNavigationControls,
  interactionHost?: HTMLElement,
  onRangeSelect?: (startBp: number, endBp: number) => void,
  onClearSelection?: () => void,
  zoomFocusBp?: () => number | null,
  selectionRange?: () => { startBp: number; endBp: number } | null,
  drawRangeSelection?: (svg: SVGSVGElement, startBp: number, endBp: number) => SVGElement,
  onRangePreview?: (range: { startBp: number; endBp: number } | null) => void,
): () => void {
  const interactionDocument = svg.ownerDocument;
  const InteractionNode = interactionDocument.defaultView?.Node ?? Node;
  const InteractionElement = interactionDocument.defaultView?.Element ?? Element;
  // Local mutable viewport state — updated on every wheel/drag event.
  // The caller owns the canonical copy; we shadow it here for smooth drag.
  let vp: Viewport = {
    ...initialViewport,
    scale: clampInteractiveMapScale(initialViewport.scale),
  };
  vp = {
    ...vp,
    ...clampViewportPan(layout.extents, vp, vp.panX, vp.panY),
  };

  // Helper: update the HTML zoom overlay text and is-default class.
  const updateZoomOverlay = (viewport: Viewport) => {
    const s = clampInteractiveMapScale(viewport.scale);
    if (zoomOverlay) {
      updateMapZoomIndicator(zoomOverlay, s);
    }
    if (navigationControls) {
      const zoomOutDisabled = clampInteractiveMapScale(s / 1.25) === s;
      const zoomInDisabled = clampInteractiveMapScale(s * 1.25) === s;
      const active = interactionDocument.activeElement;
      // Chromium and current DOM implementations blur a focused button as soon
      // as it becomes disabled. Move focus to the control that reverses the
      // bound before the delayed label redraw tries to capture it.
      const focusFallback = active === navigationControls.zoomIn && zoomInDisabled
        ? navigationControls.zoomOut
        : active === navigationControls.zoomOut && zoomOutDisabled
          ? navigationControls.zoomIn
          : null;
      navigationControls.zoomOut.disabled = zoomOutDisabled;
      navigationControls.zoomIn.disabled = zoomInDisabled;
      if (focusFallback && !focusFallback.disabled) focusFallback.focus({ preventScroll: true });
    }
  };
  updateZoomOverlay(vp);

  const commitViewport = (next: Viewport) => {
    const normalized = {
      ...next,
      scale: clampInteractiveMapScale(next.scale),
    };
    const pan = clampViewportPan(layout.extents, normalized, normalized.panX, normalized.panY);
    vp = { ...normalized, ...pan };
    svg.setAttribute("viewBox", computeViewBox(layout.extents, vp));
    updateZoomOverlay(vp);
    onViewportChange({ ...vp });
  };

  // + and − keep what you are looking at in view: the selection, or else the
  // point of the ring nearest the view's centre (the top of the ring at Fit).
  // That point stays where it is on screen, as under the pointer for
  // Ctrl+wheel; zooming about the circle's centre would leave only its middle.
  const zoomAboutFocus = (factor: number) => {
    const nextScale = clampInteractiveMapScale(vp.scale * factor);
    if (nextScale === vp.scale) return;
    const { cx, cy, ringOuter, ringInner } = layout.geometry;
    const { minX, minY, width, height } = layout.extents;
    const viewX = minX + width / 2 + vp.panX, viewY = minY + height / 2 + vp.panY;
    const radius = (ringOuter + ringInner) / 2;
    const bp = zoomFocusBp?.();
    const theta = bp != null && Number.isFinite(bp)
      ? ((bp - 1) / layout.plasmid.length) * Math.PI * 2 - Math.PI / 2 + (layout.geometry.rotationDeg ?? 0) * Math.PI / 180
      : Math.hypot(viewX - cx, viewY - cy) < radius / 20 ? -Math.PI / 2 : Math.atan2(viewY - cy, viewX - cx);
    const focusX = cx + radius * Math.cos(theta), focusY = cy + radius * Math.sin(theta);
    // At Fit or wider the whole map shows, centred.
    const keep = nextScale <= 1 ? 0 : vp.scale / nextScale;
    commitViewport({ scale: nextScale,
      panX: nextScale <= 1 ? 0 : focusX + (viewX - focusX) * keep - minX - width / 2,
      panY: nextScale <= 1 ? 0 : focusY + (viewY - focusY) * keep - minY - height / 2 });
  };

  const onZoomOutClick = () => zoomAboutFocus(1 / 1.25);
  const onZoomInClick = () => zoomAboutFocus(1.25);
  const onResetClick = () => commitViewport({ ...DEFAULT_VIEWPORT });
  navigationControls?.zoomOut.addEventListener("click", onZoomOutClick);
  navigationControls?.zoomIn.addEventListener("click", onZoomInClick);
  navigationControls?.reset.addEventListener("click", onResetClick);

  // Drag state.
  let dragging = false;
  let dragStartClientX = 0;
  let dragStartClientY = 0;
  let dragStartPanX = 0;
  let dragStartPanY = 0;
  let dragMoved = false; // true if mouse moved more than threshold during drag
  let dragMode: "select" | "pan" = "pan";
  // Space is the hand tool; its state outlives this SVG's re-renders.
  const spacePan = trackSpacePan(svg, (held) => svg.classList.toggle(MAP_GRAB_CLASS, held));
  // Shift + drag/click moves the selection end nearer the pointer; the other end stays.
  let extendFrom: { startBp: number; endBp: number } | null = null;
  let extendMovesEnd = true;
  // Shift + click on a feature covers the whole feature: its span.
  let extendFeature: { start: number; end: number } | null = null;
  let selectionStartBp = 1;
  let selectionEndBp = 1;
  let selectionLastAngle = 0;
  let selectionAngleTravel = 0;
  let selectionStarted = false;
  // The range a select drag draws, its key, and how to end setting the old selection aside.
  let dragSelectionPreview: SVGElement | null = null;
  let dragSelectionKey = "";
  let releaseOldSelection: ((restore: boolean) => void) | null = null;
  // Escape ended a select drag: its mouseup selects nothing and its click is swallowed.
  let dragCancelled = false;
  // SVG rect cached at drag-start; avoids forced layout on every mousemove.
  let cachedSvgRect: DOMRect | null = null;
  let activeTouchId: number | null = null;

  const pointerAngle = (clientX: number, clientY: number): number | null => {
    const rect = cachedSvgRect ??= svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const viewBox = computeViewBox(layout.extents, vp).split(/\s+/).map(Number);
    const x = viewBox[0] + (clientX - rect.left) / rect.width * viewBox[2];
    const y = viewBox[1] + (clientY - rect.top) / rect.height * viewBox[3];
    return Math.atan2(y - layout.geometry.cy, x - layout.geometry.cx);
  };
  const angleToBp = (angle: number): number => {
    const theta = ((angle + Math.PI / 2 - (layout.geometry.rotationDeg ?? 0) * Math.PI / 180)
      % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    return Math.max(1, Math.min(layout.plasmid.length,
      Math.floor(theta / (2 * Math.PI) * layout.plasmid.length) + 1));
  };

  /** The selection Shift extends to `bp`, as start and end bases (may wrap). */
  const extendedRange = (bp: number): [number, number] => {
    const { startBp, endBp } = extendFrom!;
    return extendMovesEnd ? [startBp, bp] : [bp, endBp];
  };
  /** Inside the selection its end moves, as in a text editor; outside, the nearer side grows. */
  const chooseExtendedEnd = (bp: number) => {
    const { startBp, endBp } = extendFrom!;
    const length = layout.plasmid.length;
    const span = (from: number, to: number) => ((to - from + length) % length) + 1;
    extendMovesEnd = span(startBp, bp) <= span(startBp, endBp) || span(startBp, bp) <= span(bp, endBp);
  };
  /** The span of the feature (arc, name or mark) under a press, if any. */
  const featureSpanAt = (target: EventTarget | null): { start: number; end: number } | null => {
    if (!(target instanceof InteractionElement)) return null;
    const id = target.closest("[data-feature-id]")?.getAttribute("data-feature-id");
    const feature = id ? layout.features.find((candidate) => candidate.id === id) : undefined;
    return feature ? { start: feature.source.start, end: feature.source.end } : null;
  };

  // A plain wheel belongs to the surrounding note or sequence pane at Fit.
  if (interactionHost) delete interactionHost.dataset.molbioWheelZoomActive;

  // Velocity tracking for pan momentum (last few samples).
  // Each sample: { panX, panY, t } where t is performance.now() in ms.
  const velSamples: Array<{ panX: number; panY: number; t: number }> = [];
  const VEL_SAMPLE_WINDOW = 3; // keep last N samples

  // Momentum animation state.
  let momentumRafId: number | null = null;
  let momentumVx = 0; // velocity in viewBox user-units per ms
  let momentumVy = 0;

  // ── Post-pan click suppression ─────────────────────────
  // A background pan-drag is immediately followed by a synthetic `click`
  // event: the browser fires `click` whenever mousedown + mouseup resolve to
  // the same element, regardless of how far the pointer travelled in between.
  // The map's background-click handler treats `ev.target === svg` as "clicked
  // empty space → clear selection", so without suppression every pan silently
  // deselects the active feature. We arm a one-shot capture-phase guard on the
  // document: capture runs before the svg's own bubble-phase click listener,
  // so a single stopPropagation() there prevents the phantom click from ever
  // reaching the map handler. Only armed after a *real* pan (dragMoved), so a
  // plain click (no drag) is never affected.
  let panClickGuardActive = false;
  let panClickGuardTimer: ReturnType<typeof setTimeout> | null = null;
  const disarmPanClickTimer = () => {
    if (panClickGuardTimer !== null) {
      clearTimeout(panClickGuardTimer);
      panClickGuardTimer = null;
    }
  };
  const armPanClickGuard = () => {
    panClickGuardActive = true;
    disarmPanClickTimer();
    // Failsafe: some browsers suppress the click after a large drag. If no
    // click arrives, drop the guard shortly after the browser's normal post-
    // mouseup click window so a later genuine click is never swallowed.
    panClickGuardTimer = setTimeout(() => {
      panClickGuardActive = false;
      panClickGuardTimer = null;
    }, 160);
  };
  const disposeIfDisconnected = (): boolean => {
    if (svg.isConnected) return false;
    if (interactionHost) disposeRenderedPlasmid(interactionHost);
    else cleanup();
    return true;
  };
  const onDocumentClickCapture = (ev: Event) => {
    if (disposeIfDisconnected()) return;
    if (!panClickGuardActive) return;
    const target = ev.target;
    if (!(target instanceof InteractionNode) || (target !== svg && !svg.contains(target))) {
      return;
    }
    panClickGuardActive = false;
    disarmPanClickTimer();
    if (ev.cancelable) ev.preventDefault();
    ev.stopPropagation();
  };

  /** Clamp pan so high-zoom maps can reach every rendered label. */
  const clampPan = (panX: number, panY: number): { panX: number; panY: number } => {
    return clampViewportPan(layout.extents, vp, panX, panY);
  };

  /** Cancel any running momentum animation. */
  const cancelMomentum = () => {
    if (momentumRafId !== null) {
      cancelAnimationFrame(momentumRafId);
      momentumRafId = null;
    }
    momentumVx = 0;
    momentumVy = 0;
  };

  /** Start the momentum coast loop using the current momentumVx/Vy. */
  const startMomentum = () => {
    if (prefersReducedMotion()) {
      momentumVx = 0;
      momentumVy = 0;
      momentumRafId = null;
      return;
    }

    const FRICTION = 0.92;        // velocity multiplier per frame
    const STOP_THRESHOLD = 0.01;  // viewBox units/ms — stop below this speed

    let lastT = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(now - lastT, 64); // cap dt at ~2 frames to avoid big jumps
      lastT = now;

      momentumVx *= FRICTION;
      momentumVy *= FRICTION;

      const speed = Math.sqrt(momentumVx * momentumVx + momentumVy * momentumVy);
      if (speed < STOP_THRESHOLD) {
        momentumVx = 0;
        momentumVy = 0;
        momentumRafId = null;
        onViewportChange({ ...vp });
        return;
      }

      const clamped = clampPan(vp.panX + momentumVx * dt, vp.panY + momentumVy * dt);

      // If boundary clamping stopped us in a direction, kill that velocity component.
      if (clamped.panX === vp.panX) momentumVx = 0;
      if (clamped.panY === vp.panY) momentumVy = 0;

      vp = { scale: vp.scale, panX: clamped.panX, panY: clamped.panY };
      svg.setAttribute("viewBox", computeViewBox(layout.extents, vp));

      momentumRafId = requestAnimationFrame(tick);
    };

    momentumRafId = requestAnimationFrame(tick);
  };

  // ── Wheel zoom (throttled to animation frame) ──────────────────────────
  let pendingWheelFrame: number | null = null;
  // Guard for "a frame is already scheduled". Tracked separately from the
  // frame id because synchronous rAF stubs (unit tests) invoke the callback
  // inline before requestAnimationFrame returns — the callback clears this
  // flag itself, so a second event still schedules a fresh frame instead of
  // mistaking the stub's return value for a pending frame.
  let wheelFrameScheduled = false;
  interface PendingWheelInput {
    factor: number;
    clientX: number;
    clientY: number;
  }
  let pendingWheelInputs: PendingWheelInput[] = [];

  /** Zoom by `factor` keeping the SVG point at fraction (fx, fy) of the element fixed on screen. */
  const zoomAtFraction = (factor: number, fx: number, fy: number): boolean => {
    const baseScale = clampInteractiveMapScale(vp.scale);
    const targetScale = clampInteractiveMapScale(baseScale * factor);
    if (targetScale === baseScale) return false;

    // Current viewBox dimensions.
    const vbW = layout.extents.width / baseScale;
    const vbH = layout.extents.height / baseScale;
    const vbX = layout.extents.minX + (layout.extents.width - vbW) / 2 + vp.panX;
    const vbY = layout.extents.minY + (layout.extents.height - vbH) / 2 + vp.panY;

    // Cursor in SVG user units.
    const cursorSvgX = vbX + fx * vbW;
    const cursorSvgY = vbY + fy * vbH;

    // New viewBox dimensions after zoom.
    const vbWNew = layout.extents.width / targetScale;
    const vbHNew = layout.extents.height / targetScale;

    // Compute new pan so the cursor point stays fixed.
    const newVbX = cursorSvgX - fx * vbWNew;
    const newVbY = cursorSvgY - fy * vbHNew;
    const newPanX = newVbX - layout.extents.minX - (layout.extents.width - vbWNew) / 2;
    const newPanY = newVbY - layout.extents.minY - (layout.extents.height - vbHNew) / 2;

    const clampedPan = clampViewportPan(layout.extents, { scale: targetScale }, newPanX, newPanY);
    vp = { scale: targetScale, ...clampedPan };
    return true;
  };

  // A plain wheel pans a zoomed map. The SVG box does not change during a
  // gesture, so one measurement serves it; the viewport is published once a frame.
  let wheelPanRect: DOMRect | null = null;
  let wheelPanRectTimer: ReturnType<typeof setTimeout> | null = null;
  let wheelPanFrame: number | null = null;
  const onWheelPan = (ev: WheelEvent) => {
    // At Fit (or wider) the whole map shows: the wheel scrolls the pane.
    if (clampInteractiveMapScale(vp.scale) <= 1 + 1e-6) return;
    // Zoomed in, the map owns the wheel even at its pan limit; handing it to
    // the pane there would make the page jump mid-gesture. Fit gives it back.
    ev.preventDefault();
    ev.stopPropagation();
    const rect = wheelPanRect ??= svg.getBoundingClientRect();
    if (wheelPanRectTimer !== null) clearTimeout(wheelPanRectTimer);
    wheelPanRectTimer = setTimeout(() => { wheelPanRect = null; wheelPanRectTimer = null; }, 200);
    if (rect.width === 0 || rect.height === 0) return;
    const { dx, dy } = mapWheelPanDelta(ev, rect.height);
    if (dx === 0 && dy === 0) return;
    const scale = clampInteractiveMapScale(vp.scale);
    const next = clampPan(
      vp.panX + dx * (layout.extents.width / scale) / rect.width,
      vp.panY + dy * (layout.extents.height / scale) / rect.height,
    );
    if (Math.abs(next.panX - vp.panX) < 1e-9 && Math.abs(next.panY - vp.panY) < 1e-9) return;
    cancelMomentum();
    vp = { scale: vp.scale, panX: next.panX, panY: next.panY };
    svg.setAttribute("viewBox", computeViewBox(layout.extents, vp));
    if (wheelPanFrame !== null) return;
    wheelPanFrame = requestAnimationFrame(() => {
      wheelPanFrame = null;
      onViewportChange({ ...vp });
    });
  };

  const onWheel = (ev: WheelEvent) => {
    // macOS trackpad pinch arrives as ctrl+wheel. Modifier-wheel zoom needs
    // no focus or arming click and never changes the current selection.
    if (!isMapZoomWheel(ev)) {
      onWheelPan(ev);
      return;
    }
    if (ev.deltaY === 0) return;
    const oldScale = clampInteractiveMapScale(vp.scale);
    // Trackpads emit many small deltas while mouse wheels emit a few large
    // ones. Convert both into a bounded exponential factor so a single gesture
    // cannot jump through most of the useful zoom range.
    const zoomFactor = mapWheelZoomFactor(ev);
    const newScale = clampInteractiveMapScale(oldScale * zoomFactor);
    // At a zoom clamp limit this wheel can't change anything — don't trap it, so
    // the surrounding pane (e.g. the scrollable Sequence-tab right pane that
    // embeds the synced thumbnail) can scroll past the map instead of stalling.
    if (newScale === oldScale) return;
    ev.preventDefault();
    ev.stopPropagation();

    // Queue the cursor-anchored zoom for the next frame. The SVG's client rect
    // cannot change between wheel events in the same frame — only our own
    // viewBox writes land in between, and those never resize the element — so
    // one measurement serves the whole burst and every queued delta still
    // compounds in order with the identical per-event math below.
    pendingWheelInputs.push({
      factor: zoomFactor,
      clientX: ev.clientX,
      clientY: ev.clientY,
    });
    if (!wheelFrameScheduled) {
      wheelFrameScheduled = true;
      pendingWheelFrame = requestAnimationFrame(() => {
        wheelFrameScheduled = false;
        pendingWheelFrame = null;
        const inputs = pendingWheelInputs;
        pendingWheelInputs = [];
        if (inputs.length === 0) return;
        // Convert cursor client position to SVG user units — once per frame.
        const rect = svg.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        for (const input of inputs) {
          // Fraction of the SVG element where the cursor sits.
          zoomAtFraction(
            input.factor,
            (input.clientX - rect.left) / rect.width,
            (input.clientY - rect.top) / rect.height,
          );
        }
        svg.setAttribute("viewBox", computeViewBox(layout.extents, vp));
        updateZoomOverlay(vp);

        // Throttle the expensive onViewportChange (layout recompute + label reflow)
        // to one call per animation frame.
        onViewportChange({ ...vp });
      });
    }
  };

  // ── Drag selection and explicit pan ──────────────────────────────────────

  /**
   * Check whether the event target owns click/double-click semantics. Single
   * clicks on these targets must keep selecting features/restriction sites, but
   * dense maps also need to pan when a drag starts on an arc or label.
   */
  const isInteractiveTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof InteractionElement)) return false;
    return (
      target.closest("[data-feature-id]") !== null ||
      target.closest("[data-restrict-id]") !== null ||
      target.closest("[data-primer-id]") !== null ||
      target.classList.contains("molbio-feature") ||
      target.classList.contains("molbio-restrict-site") ||
      target.classList.contains("molbio-enzyme-label") ||
      (target.classList.contains("molbio-label") && target.hasAttribute("data-feature-id"))
    );
  };

  const beginDrag = (
    clientX: number,
    clientY: number,
    target: EventTarget | null,
    suppressDefault: () => void,
    mode: "select" | "pan" = "pan",
  ) => {
    const startedOnInteractiveTarget = isInteractiveTarget(target);
    // Cancel any running momentum so the new drag takes over cleanly.
    cancelMomentum();
    velSamples.length = 0;

    dragging = true;
    dragMode = mode;
    dragMoved = false;
    dragCancelled = false;
    extendFrom = null;
    extendFeature = null;
    dragStartClientX = clientX;
    dragStartClientY = clientY;
    dragStartPanX = vp.panX;
    dragStartPanY = vp.panY;
    // Cache the SVG rect on first actual move (applyPanMove in rAF) so clicks
    // and mousedown never force synchronous layout.
    cachedSvgRect = null;
    svg.classList.toggle(MAP_PANNING_CLASS, mode === "pan");
    selectionStarted = false;
    // Background drags can suppress default behavior immediately. Feature and
    // label clicks should keep their normal focus/click behavior unless the
    // gesture becomes a real pan in applyPanMove().
    if (mode === "select" || !startedOnInteractiveTarget) suppressDefault();
  };

  const onMouseDown = (ev: MouseEvent) => {
    pruneDisconnectedRenderedPlasmids();
    if (ev.button !== 0 && ev.button !== 1) return;
    if (ev.button === 1) ev.preventDefault();
    const mode = ev.button === 1 || spacePan.held() || !onRangeSelect ? "pan" : "select";
    beginDrag(ev.clientX, ev.clientY, ev.target, () => ev.preventDefault(), mode);
    extendFrom = mode === "select" && ev.shiftKey ? selectionRange?.() ?? null : null;
    extendFeature = extendFrom ? featureSpanAt(ev.target) : null;
  };

  interface PanMovePoint {
    clientX: number;
    clientY: number;
    preventDefault(): void;
  }
  let pendingPanMove: PanMovePoint | null = null;
  let panMoveFrame: number | null = null;

  /** The range a select drag covers now, as start and end bases (may wrap). */
  const dragSelectionRange = (): [number, number] => {
    if (extendFrom) return extendedRange(selectionEndBp);
    // Once the pointer has gone all the way round, the whole molecule is
    // selected from the base the drag began on; going back takes it back.
    if (Math.abs(selectionAngleTravel) >= 2 * Math.PI) {
      const length = layout.plasmid.length;
      if (layout.plasmid.topology === "linear") return [1, length];
      return selectionAngleTravel > 0
        ? [selectionStartBp, selectionStartBp === 1 ? length : selectionStartBp - 1]
        : [selectionStartBp === length ? 1 : selectionStartBp + 1, selectionStartBp];
    }
    return selectionAngleTravel >= 0
      ? [selectionStartBp, selectionEndBp]
      : [selectionEndBp, selectionStartBp];
  };

  /** Draw the range the drag covers, in the host's committed look when it has one. */
  const drawDragSelection = (start: number, end: number) => {
    const key = `${start}:${end}`;
    if (dragSelectionPreview?.isConnected && key === dragSelectionKey) return;
    dragSelectionKey = key;
    // The old selection steps aside at the first move: never two at once.
    releaseOldSelection ??= setMapSelectionAside(svg, () => applyInlineMapInk(svg));
    let preview: SVGElement;
    if (drawRangeSelection) {
      preview = drawRangeSelection(svg, start, end);
    } else {
      preview = svgEl("path", svg.ownerDocument);
      preview.classList.add("molbio-range-band");
      preview.setAttribute("d", buildBackboneBandPath(layout.geometry, layout.plasmid.length, start, end));
    }
    preview.classList.add("molbio-map-drag-selection");
    preview.setAttribute("aria-hidden", "true");
    // Rebuilt each time: a host redraw may have swept the last one away.
    dragSelectionPreview?.remove();
    if (!preview.parentNode) svg.appendChild(preview);
    dragSelectionPreview = preview;
    onRangePreview?.({ startBp: start, endBp: end });
  };

  /** End a select drag's drawing; `restore` brings the old selection back. */
  const endDragSelection = (restore: boolean) => {
    const previewed = dragSelectionKey !== "";
    dragSelectionPreview?.remove();
    dragSelectionPreview = null;
    dragSelectionKey = "";
    releaseOldSelection?.(restore);
    releaseOldSelection = null;
    if (previewed) onRangePreview?.(null);
  };

  const applyPanMove = (ev: PanMovePoint) => {
    if (!dragging || dragCancelled) return;
    const dx = ev.clientX - dragStartClientX;
    const dy = ev.clientY - dragStartClientY;

    // Mark as "moved" if displacement exceeds 3 client px.
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragMoved = true;
    }

    if (!dragMoved) return;
    ev.preventDefault();

    if (dragMode === "select") {
      if (!selectionStarted) {
        const startAngle = pointerAngle(dragStartClientX, dragStartClientY);
        if (startAngle === null) return;
        selectionStartBp = angleToBp(startAngle);
        selectionEndBp = selectionStartBp;
        selectionLastAngle = startAngle;
        selectionAngleTravel = 0;
        selectionStarted = true;
        if (extendFrom) chooseExtendedEnd(selectionStartBp);
      }
      const angle = pointerAngle(ev.clientX, ev.clientY);
      if (angle === null) return;
      let step = angle - selectionLastAngle;
      if (step > Math.PI) step -= 2 * Math.PI;
      if (step < -Math.PI) step += 2 * Math.PI;
      selectionAngleTravel += step;
      selectionLastAngle = angle;
      selectionEndBp = angleToBp(angle);
      drawDragSelection(...dragSelectionRange());
      return;
    }

    // Convert client-pixel delta to SVG user-unit delta.
    // Cache the SVG rect on first actual move (SVG doesn't resize during a drag).
    if (!cachedSvgRect) {
      cachedSvgRect = svg.getBoundingClientRect();
    }
    const rect = cachedSvgRect;
    if (rect.width === 0 || rect.height === 0) return;

    const scale = clampScale(vp.scale);
    // 1 client px = SVG user units — use separate X/Y factors for non-square panels.
    const pxToUUx = (layout.extents.width / scale) / rect.width;
    const pxToUUy = (layout.extents.height / scale) / rect.height;
    // Pan direction: dragging right moves the window left (negative panX).
    const rawPanX = dragStartPanX - dx * pxToUUx;
    const rawPanY = dragStartPanY - dy * pxToUUy;

    // Clamp to keep at least 25% of map visible.
    const clamped = clampPan(rawPanX, rawPanY);
    vp = { scale: vp.scale, panX: clamped.panX, panY: clamped.panY };

    // Track recent pan positions + timestamps for momentum calculation.
    const now = performance.now();
    velSamples.push({ panX: vp.panX, panY: vp.panY, t: now });
    if (velSamples.length > VEL_SAMPLE_WINDOW) velSamples.shift();

    // Update the SVG viewBox directly for smooth visual feedback (no full re-render).
    svg.setAttribute("viewBox", computeViewBox(layout.extents, vp));
  };

  const flushPanMove = () => {
    if (panMoveFrame !== null) {
      cancelAnimationFrame(panMoveFrame);
      panMoveFrame = null;
    }
    const ev = pendingPanMove;
    pendingPanMove = null;
    if (ev) applyPanMove(ev);
  };

  const onMouseMove = (ev: MouseEvent) => {
    if (disposeIfDisconnected()) return;
    if (!dragging) return;
    pendingPanMove = ev;
    if (panMoveFrame !== null) return;
    panMoveFrame = requestAnimationFrame(() => {
      panMoveFrame = null;
      const latest = pendingPanMove;
      pendingPanMove = null;
      if (latest) applyPanMove(latest);
    });
  };

  const endDrag = () => {
    if (disposeIfDisconnected()) return;
    if (!dragging) return;
    flushPanMove();
    dragging = false;
    cachedSvgRect = null; // allow fresh measurement on next drag
    svg.classList.remove(MAP_PANNING_CLASS);
    if (dragCancelled) {
      // Escape already put the old selection back; this release selects nothing.
      dragCancelled = false;
      extendFrom = null;
      extendFeature = null;
      armPanClickGuard();
      return;
    }
    if (!dragMoved && extendFrom && dragMode === "select") {
      // Shift + click on a feature extends the selection over the whole
      // feature; elsewhere it extends to the clicked base. The click that
      // follows must not select the feature underneath instead.
      const covering = extendFeature && rangeCoveringFeature(
        extendFrom, extendFeature, layout.plasmid.length, layout.plasmid.topology !== "linear");
      extendFeature = null;
      if (covering) {
        // A feature already inside the selection changes nothing: a selected
        // feature stays a feature selection.
        const unchanged = covering[0] === extendFrom.startBp && covering[1] === extendFrom.endBp;
        extendFrom = null;
        if (!unchanged) onRangeSelect?.(covering[0], covering[1]);
        armPanClickGuard();
        return;
      }
      const angle = pointerAngle(dragStartClientX, dragStartClientY);
      cachedSvgRect = null;
      if (angle !== null) {
        const bp = angleToBp(angle);
        chooseExtendedEnd(bp);
        const [start, end] = extendedRange(bp);
        extendFrom = null;
        onRangeSelect?.(start, end);
        armPanClickGuard();
        return;
      }
      extendFrom = null;
    }
    // With the hand tool a click is not a selection either.
    if (!dragMoved && dragMode === "pan" && spacePan.held()) armPanClickGuard();
    if (dragMoved) {
      if (dragMode === "select" && selectionStarted) {
        const [start, end] = dragSelectionRange();
        extendFrom = null;
        // The host draws the new selection in the same look, in this task.
        endDragSelection(false);
        onRangeSelect?.(start, end);
        armPanClickGuard();
        return;
      }
      // Compute release velocity from the recent sample window.
      const START_THRESHOLD = 0.05; // viewBox units/ms — minimum speed to start momentum
      if (velSamples.length >= 2) {
        const oldest = velSamples[0];
        const newest = velSamples[velSamples.length - 1];
        const dt = newest.t - oldest.t;
        if (dt > 0) {
          momentumVx = (newest.panX - oldest.panX) / dt;
          momentumVy = (newest.panY - oldest.panY) / dt;
          const speed = Math.sqrt(momentumVx * momentumVx + momentumVy * momentumVy);
          if (speed > START_THRESHOLD) {
            startMomentum();
          } else {
            momentumVx = 0;
            momentumVy = 0;
          }
        }
      }
      velSamples.length = 0;

      // Emit the final pan position so the caller can recompute layout.
      onViewportChange({ ...vp });

      // Swallow the phantom click the browser fires after this pan so it
      // doesn't reach the map's background-click handler and clear selection.
      armPanClickGuard();
    }
    endDragSelection(true);
    // If not moved, let the click event bubble through naturally.
  };

  // ── One-finger touch pan ────────────────────────────────────────────────
  // A single finger mirrors mouse drag. Multi-touch remains untouched so the
  // host/browser can keep its native accessibility gestures.
  const touchById = (touches: TouchList, id: number): Touch | null => {
    for (let i = 0; i < touches.length; i++) {
      const touch = touches.item(i);
      if (touch?.identifier === id) return touch;
    }
    return null;
  };

  const onTouchStart = (ev: TouchEvent) => {
    pruneDisconnectedRenderedPlasmids();
    if (activeTouchId !== null || ev.touches.length !== 1) return;
    const touch = ev.touches.item(0);
    if (!touch) return;
    activeTouchId = touch.identifier;
    // Do not cancel touchstart, including on the map background. This preserves
    // the browser's synthetic click for tap-to-select and tap-to-clear. Once the
    // gesture crosses the drag threshold, touchmove is prevented and the
    // existing post-pan click guard suppresses that synthetic click instead.
    beginDrag(touch.clientX, touch.clientY, ev.target, () => {});
  };

  const cancelTouchDrag = () => {
    if (dragging) {
      flushPanMove();
      dragging = false;
      cachedSvgRect = null;
      svg.classList.remove(MAP_PANNING_CLASS);
      cancelMomentum();
      velSamples.length = 0;
      if (dragMoved) onViewportChange({ ...vp });
    }
    pendingPanMove = null;
    dragMoved = false;
    activeTouchId = null;
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (disposeIfDisconnected()) return;
    if (!dragging || activeTouchId === null) return;
    // `touch-action: pinch-zoom` reserves multi-touch for the host/browser.
    // Stop the custom one-finger drag as soon as another contact joins.
    if (ev.touches.length !== 1) {
      cancelTouchDrag();
      return;
    }
    const touch = touchById(ev.touches, activeTouchId);
    if (!touch) return;
    const dx = touch.clientX - dragStartClientX;
    const dy = touch.clientY - dragStartClientY;
    // Small finger jitter should remain a tap. Preventing any touchmove — even
    // a 1 px wobble — cancels the synthetic click in Chromium.
    if (!dragMoved && Math.abs(dx) <= 3 && Math.abs(dy) <= 3) return;
    if (ev.cancelable) ev.preventDefault();
    pendingPanMove = {
      clientX: touch.clientX,
      clientY: touch.clientY,
      preventDefault() {},
    };
    if (panMoveFrame !== null) return;
    panMoveFrame = requestAnimationFrame(() => {
      panMoveFrame = null;
      const latest = pendingPanMove;
      pendingPanMove = null;
      if (latest) applyPanMove(latest);
    });
  };

  const onTouchEnd = (ev: TouchEvent) => {
    if (disposeIfDisconnected()) return;
    if (activeTouchId === null) return;
    const ended = touchById(ev.changedTouches, activeTouchId);
    if (!ended && ev.type !== "touchcancel") return;
    if (ev.type === "touchcancel") {
      cancelTouchDrag();
      return;
    }
    if (dragMoved) ev.preventDefault();
    endDrag();
    activeTouchId = null;
  };

  // ── Double-click to zoom ──────────────────────────────────────────────────

  const onDblClick = (ev: MouseEvent) => {
    // Only on the map background: features and cut sites keep their own clicks.
    if (isInteractiveTarget(ev.target)) return;
    // A "+N" line is a disclosure button: two quick clicks open and close its list, they do not zoom the map.
    if (ev.target instanceof InteractionElement && ev.target.closest(".molbio-cut-name-more")) return;
    // One step in at the pointer, as the + control does; Option/Alt steps out.
    // Fit stays one press away (the Fit control, 0, or Command/Control + 0).
    const factor = ev.altKey ? 1 / 1.25 : 1.25;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      zoomAboutFocus(factor);
      return;
    }
    if (zoomAtFraction(factor, (ev.clientX - rect.left) / rect.width, (ev.clientY - rect.top) / rect.height)) {
      commitViewport(vp);
    }
  };

  // ── Keyboard shortcuts (when SVG has focus) ──────────────────────────────
  // + / = zoom in, - zoom out, 0 Fit (also with Command/Control, as in design
  // apps), arrows pan, Escape clears the selection. They act only on a focused
  // map, so the app's own Command shortcuts work everywhere else.
  const onKeyDown = (ev: KeyboardEvent) => {
    // Escape during a select drag drops the new range and brings the old
    // selection back; it does not clear the selection.
    if (ev.key === "Escape" && dragging && releaseOldSelection) {
      dragCancelled = true;
      endDragSelection(true);
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    const zoomKey = mapZoomKeyAction(ev);
    if (zoomKey) {
      if (zoomKey === "fit") commitViewport({ ...DEFAULT_VIEWPORT });
      else zoomAboutFocus(zoomKey === "in" ? 1.25 : 1 / 1.25);
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    // Other modified keys belong to the app.
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    let handled = true;
    switch (ev.key) {
      case "Escape": {
        if (!onClearSelection) { handled = false; break; }
        // An Escape that closed a menu is the menu's: the selection stays.
        if (!escapeClosedMenu(ev)) onClearSelection();
        break;
      }
      case "ArrowUp":
      case "ArrowDown":
      case "ArrowLeft":
      case "ArrowRight": {
        const step = (layout.extents.width / vp.scale) * 0.1;
        const dx = ev.key === "ArrowLeft" ? -step : ev.key === "ArrowRight" ? step : 0;
        const dy = ev.key === "ArrowUp" ? -step : ev.key === "ArrowDown" ? step : 0;
        commitViewport({ scale: vp.scale, panX: vp.panX + dx, panY: vp.panY + dy });
        break;
      }
      default:
        handled = false;
    }
    if (handled) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  };

  // Make the SVG focusable so it can receive keyboard events.
  if (svg.getAttribute("tabindex") === null) {
    svg.setAttribute("tabindex", "0");
  }
  svg.setAttribute("aria-keyshortcuts", `+ - 0 ArrowUp ArrowDown ArrowLeft ArrowRight${onClearSelection ? " Escape" : ""}`);
  // ── Event listener registration ───────────────────────────────────────────
  // Modifier wheels zoom; a plain wheel pans only a zoomed map.
  svg.addEventListener("wheel", onWheel, { passive: false });
  svg.addEventListener("mousedown", onMouseDown);
  svg.addEventListener("touchstart", onTouchStart, { passive: false });
  // mousemove + mouseup on the document so drag works even if cursor leaves the SVG.
  interactionDocument.addEventListener("mousemove", onMouseMove);
  interactionDocument.addEventListener("mouseup", endDrag);
  interactionDocument.addEventListener("touchmove", onTouchMove, { passive: false });
  interactionDocument.addEventListener("touchend", onTouchEnd, { passive: false });
  interactionDocument.addEventListener("touchcancel", onTouchEnd, { passive: false });
  svg.addEventListener("dblclick", onDblClick);
  svg.addEventListener("keydown", onKeyDown);
  // Capture-phase so it runs before the svg's own click listener.
  interactionDocument.addEventListener("click", onDocumentClickCapture, true);

  // Clean up on SVG removal (MutationObserver watching for disconnect).
  // This prevents memory leaks when the host element is emptied.
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    cancelMomentum();
    disarmPanClickTimer();
    panClickGuardActive = false;
    if (pendingWheelFrame !== null) {
      cancelAnimationFrame(pendingWheelFrame);
      pendingWheelFrame = null;
    }
    wheelFrameScheduled = false;
    pendingWheelInputs = [];
    if (wheelPanFrame !== null) {
      cancelAnimationFrame(wheelPanFrame);
      wheelPanFrame = null;
    }
    if (wheelPanRectTimer !== null) {
      clearTimeout(wheelPanRectTimer);
      wheelPanRectTimer = null;
    }
    spacePan.release();
    svg.classList.remove(MAP_GRAB_CLASS);
    if (panMoveFrame !== null) {
      cancelAnimationFrame(panMoveFrame);
      panMoveFrame = null;
    }
    pendingPanMove = null;
    svg.removeEventListener("wheel", onWheel);
    svg.removeEventListener("mousedown", onMouseDown);
    endDragSelection(true);
    svg.removeEventListener("touchstart", onTouchStart);
    interactionDocument.removeEventListener("mousemove", onMouseMove);
    interactionDocument.removeEventListener("mouseup", endDrag);
    interactionDocument.removeEventListener("touchmove", onTouchMove);
    interactionDocument.removeEventListener("touchend", onTouchEnd);
    interactionDocument.removeEventListener("touchcancel", onTouchEnd);
    svg.removeEventListener("dblclick", onDblClick);
    svg.removeEventListener("keydown", onKeyDown);
    navigationControls?.zoomOut.removeEventListener("click", onZoomOutClick);
    navigationControls?.zoomIn.removeEventListener("click", onZoomInClick);
    navigationControls?.reset.removeEventListener("click", onResetClick);
    interactionDocument.removeEventListener("click", onDocumentClickCapture, true);
  };
  return cleanup;
}

// ── Error rendering ───────────────────────────────────────────────────────────

/**
 * Render a formatted error block inside the host when parsing/layout fails.
 * Used by main.ts's code block processor.
 */
export function renderError(
  host: HTMLElement,
  title: string,
  body: string,
): void {
  clearHost(host);
  const ownerDocument = host.ownerDocument;
  const wrap = ownerDocument.createElement("div");
  wrap.className = "molbio-error";
  const titleEl = ownerDocument.createElement("div");
  titleEl.className = "molbio-error-title";
  titleEl.textContent = title;
  wrap.appendChild(titleEl);
  wrap.appendChild(ownerDocument.createTextNode(body));
  host.appendChild(wrap);
}

/**
 * Unified error renderer for all codeblock processors (sequence, alignment,
 * sanger, molbio-msa). Renders a calm, left-bordered error panel with a ⚠
 * glyph and the block kind in the title — consistent across all block types.
 */
export function renderCodeblockError(
  host: HTMLElement,
  blockKind: string,
  message: string,
): void {
  clearHost(host);
  const ownerDocument = host.ownerDocument;
  const wrap = ownerDocument.createElement("div");
  wrap.className = "molbio-codeblock-error";
  const titleEl = ownerDocument.createElement("div");
  titleEl.className = "molbio-codeblock-error-title";
  const glyph = ownerDocument.createElement("span");
  glyph.className = "molbio-codeblock-error-glyph";
  glyph.textContent = "⚠";
  titleEl.appendChild(glyph);
  titleEl.appendChild(ownerDocument.createTextNode(` ${blockKind} block error`));
  wrap.appendChild(titleEl);
  wrap.appendChild(ownerDocument.createTextNode(message));
  host.appendChild(wrap);
}
