import { featureDisplayKey } from "../plasmid/feature-display-identity";
import { applyInlineMapInk, invalidateInlineMapInkCache } from "./svg-export-style";
import { projectMultipartMapParts, multipartPartRecordId } from "../plasmid/multipart-display";
import { bpToAngle, WORKBENCH_FULL_MAP_RING_FRACTION } from "../plasmid/layout";
import { featureRangesOverlap } from "../plasmid/feature-stack";
import { compactRestrictionSites, workbenchCircularLayout, workbenchCircularLayoutSteps } from "./molecular-workbench-circular-layout-cache";
import type { Enzyme, RestrictionSite } from "../plasmid/restrict";
import type { MapPrimerSite } from "../plasmid/primer-binding-scan";
import {
  disposeRenderedPlasmid,
  measureCircularFeatureLabelWidths,
  measureCircularInBandNameInk,
  renderPlasmidSteps,
  screenMapName,
  updateViewBox,
} from "../plasmid/render";
import type {
  Feature,
  LayoutOptions,
  LayoutResult,
  MeasuredNameInk,
  Plasmid,
  RenderedFeature,
  RenderedRestrictionSite,
  Viewport,
} from "../plasmid/types";
import { primerSiteDescription } from "./export-unnamed-names";
import { clampInteractiveMapScale } from "../plasmid/types";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import { cullOverlappingScreenLabels, type ScreenLabelBox } from "../plasmid/enzyme-label-layout";
import { clearSvgAccessibleLabel, setSvgAccessibleLabel } from "../util/svg-accessible-label";
import {
  workbenchRangeSegments,
  type WorkbenchSelectedRange,
} from "./molecular-workbench-state";

export type WorkbenchCircularMapMode = "full" | "sync";

export interface WorkbenchCircularMapOptions {
  plasmid: Plasmid;
  showSourceFeature?: boolean;
  mode?: WorkbenchCircularMapMode;
  selectedFeatureId?: string | null;
  selectedRange?: WorkbenchSelectedRange | null;
  restrictionEnzymes?: readonly (Enzyme | string)[];
  highlightRestrictionEnzymes?: readonly (Enzyme | string)[];
  precomputedRestrictionSites?: RestrictionSite[];
  /** Library primer binding sites to draw as named arrows. */
  primerSites?: readonly MapPrimerSite[];
  /** Presentation-only clockwise orientation. Biological coordinates do not change. */
  rotationDeg?: number;
  viewport: Viewport;
  onViewportChange?: (viewport: Viewport) => void;
  onSelectFeature?: (featureId: string) => void;
  onInspectMultipart?: (id: string) => void;
  onSelectRange?: (range: WorkbenchSelectedRange) => void;
  /** The range a map drag covers as it changes, and `null` when it ends. */
  onRangePreview?: (range: { startBp: number; endBp: number } | null) => void;
  onClearSelection?: () => void;
  onFeatureHover?: (featureId: string | null) => void;
  onRestrictionHover?: (range: WorkbenchSelectedRange | null) => void;
  /** The layout the map has just drawn (its features, its primers), for rows that key to what the map shows. */
  onLayoutDrawn?: (layout: LayoutResult) => void;
}

export interface WorkbenchCircularMapHandle {
  updateSelection(selectedFeatureId: string | null, selectedRange: WorkbenchSelectedRange | null): void;
  /** Hide a superseded Digest map before its asynchronous replacement starts. */
  hideRestrictionOverlay(): void;
  updateRestrictionOverlay(
    restrictionEnzymes?: readonly (Enzyme | string)[],
    highlightRestrictionEnzymes?: readonly (Enzyme | string)[],
    precomputedRestrictionSites?: RestrictionSite[],
    options?: { yieldToMainThread?: boolean },
  ): void;
  /** Redraw with a new set of library primer sites (an empty set hides them). */
  updatePrimerSites(primerSites: readonly MapPrimerSite[]): void;
  /**
   * Show `rotationDeg` at once by rotating the drawn map, without solving
   * labels. Labels are solved once when the gesture settles, or at once by
   * `updateRotation`.
   */
  previewRotation(rotationDeg: number, options?: { settle?: boolean }): void;
  /** Commit an orientation: lay out and solve labels at `rotationDeg`. */
  updateRotation(rotationDeg: number): void;
  /** Reconcile label/control collisions after surrounding chrome moves. */
  refreshControlCollisions(): void;
  /** Re-measure host bounds synchronously after a discrete layout change such as a tab switch. */
  syncToContainerSize(): void;
  /** Apply any deferred in-band label ink refresh once the container is visible. */
  flushPendingInkRefresh(): void;
  getViewport(): Viewport;
  destroy(): void;
}

interface MutableWorkbenchCircularState {
  selectedFeatureId: string | null;
  selectedRange: WorkbenchSelectedRange | null;
  hoveredRestrictId: string | null;
  restrictionEnzymes: readonly (Enzyme | string)[] | undefined;
  highlightRestrictionEnzymes: readonly (Enzyme | string)[] | undefined;
  precomputedRestrictionSites: RestrictionSite[] | undefined;
  primerSites: readonly MapPrimerSite[];
  rotationDeg: number;
  /** Orientation shown by a rotation preview whose labels are not solved yet. */
  previewRotationDeg: number | null;
  rotationCommitTimer: ReturnType<typeof setTimeout> | null;
  viewport: Viewport;
  /**
   * Geometry size for the current render. Full maps follow the host's shorter
   * edge so one SVG user unit stays close to one screen pixel; sync thumbnails
   * intentionally retain their quieter fixed geometry.
   */
  layoutSize: number;
  /** Host box for the CURRENT render; full maps keep their labels inside it. */
  hostWidthPx: number;
  hostHeightPx: number;
  /** Extents from a layout that includes enzyme labels, even when those labels are culled. */
  enzymeLabelExtents: { width: number; height: number } | null;
  layout: LayoutResult | null;
  fitLabelIds: readonly string[];
  svg: SVGSVGElement | null;
  /** Per-render hover card and document listeners; disposed before each rebuild. */
  affordances: WorkbenchCircularAffordances | null;
  labelRecomputeTimer: ReturnType<typeof setTimeout> | null;
  resizeRecomputeTimer: ReturnType<typeof setTimeout> | null;
  destroyed: boolean;
  /** Latest overlay has not been painted because this host is hidden. */
  stale: boolean;
  restrictionOverlayKey: string;
}

interface WorkbenchCircularAffordances {
  /** Drop cached host geometry after the map box moves. */
  invalidateGeometry(): void;
  dispose(): void;
}

const FULL_MAP_SIZE = 720;
const SYNC_MAP_SIZE = 560;
const FULL_MAP_MIN_RESPONSIVE_SIZE = 180;
const FULL_MAP_MAX_RESPONSIVE_SIZE = 1200;
const FULL_MAP_FEATURE_RING_THICKNESS = 12;
const SYNC_MAP_FEATURE_RING_THICKNESS = 10;
// The full Map tab is letterboxed into a wide-and-short pane, so the ring is
// height-bound; a slightly larger radius fraction lets it command more of the
// square-capped frame without clipping 12/6-o'clock labels. The sync
// thumbnail is already small and stays at the 0.40 default to avoid crowding.
const FULL_MAP_RING_FRACTION = WORKBENCH_FULL_MAP_RING_FRACTION;
const SYNC_MAP_RING_FRACTION = 0.4;
const COMPACT_FULL_MAP_RING_THRESHOLD = 420;
const LABEL_RECOMPUTE_SETTLE_MS = 160;
// Keep the full map's label frame at 1:1 with its host; final SVG extents still
// decide whether enzyme labels clear the 10px screen-space floor.
const FULL_MAP_LABEL_FRAME_MIN_FIT_SCALE = 1;
// A long-edge change this small does not move a label row; skip the rebuild.
const FULL_MAP_LABEL_FRAME_RESIZE_PX = 12;
// ResizeObserver can fire in a tight loop while a split pane is dragged. A
// short timer coalesces that work and, unlike a sole requestAnimationFrame,
// still completes when Obsidian is backgrounded or driven by test automation.
const FULL_MAP_RESIZE_SETTLE_MS = 40;
// Vertical padding of the full map's `.molbio-plasmid-container` (40px top for
// the navigation controls, 12px bottom). Must match styles.css
// `.molbio-molecular-workbench-circular-preview--full .molbio-plasmid-container`.
const FULL_MAP_CONTAINER_PAD_TOP = 40;
const FULL_MAP_CONTAINER_PAD_BOTTOM = 12;
// computeExtents pads the ring's square box by this much on every side.
const FULL_MAP_EXTENTS_PAD = 20;
let hiddenLabelDetailsSerial = 0;

export interface WorkbenchCircularFitPlan {
  layoutSize: number;
  labelFrame: { width: number; height: number } | null;
  /** Layout units per CSS pixel at Fit. */
  unitsPerPx: number;
  /** Layout units per CSS pixel of label text at this zoom. */
  labelScale: number | undefined;
}

/**
 * Full-map geometry for the SVG's real drawing box.
 *
 * The frame is the drawing box itself in layout units, sized so the ring's
 * padded square exactly spans the short edge. Fit extents then equal the
 * frame, so one layout unit paints as `1 / unitsPerPx` pixels, and the label
 * scale `unitsPerPx / zoom` paints every name at its CSS size (12px) at any
 * pane width and zoom: zooming in enlarges the ring, not the text.
 */
export function workbenchCircularFitPlan(
  drawWidth: number,
  drawHeight: number,
  zoom = 1,
): WorkbenchCircularFitPlan {
  const layoutSize = workbenchCircularLayoutSize("full", drawWidth, drawHeight);
  const edge = Math.min(drawWidth, drawHeight);
  if (!Number.isFinite(edge) || edge <= 0) {
    return { layoutSize, labelFrame: null, unitsPerPx: 1, labelScale: undefined };
  }
  const unitsPerPx = (layoutSize + 2 * FULL_MAP_EXTENTS_PAD) / edge;
  return {
    layoutSize,
    labelFrame: { width: drawWidth * unitsPerPx, height: drawHeight * unitsPerPx },
    unitsPerPx,
    labelScale: unitsPerPx / clampInteractiveMapScale(Number.isFinite(zoom) && zoom > 0 ? zoom : 1),
  };
}

/**
 * The full map SVG's drawing box: the host minus the container's control
 * padding. The padding is the stylesheet's (`FULL_MAP_CONTAINER_PAD_*`), read
 * as constants so the first layout, made before the container exists, and
 * every later one agree.
 */
function workbenchCircularDrawBox(_mapHost: HTMLElement, hostWidth: number, hostHeight: number): { width: number; height: number } {
  return {
    width: Math.max(0, hostWidth),
    height: Math.max(0, hostHeight - FULL_MAP_CONTAINER_PAD_TOP - FULL_MAP_CONTAINER_PAD_BOTTOM),
  };
}

/**
 * Names that are in view but carry no label: feature and cutter names the
 * layout could not place. Out-of-view features and cuts are not hidden; the
 * reader reaches them by panning or zooming out.
 */
export function workbenchCircularUnlabelledNames(layout: LayoutResult): string[] {
  return workbenchCircularUnlabelled(layout).names;
}

/** The hidden names by kind: cut sites (the unit of the toolbar's "N sites"), features, primers. */
export type WorkbenchCircularHiddenCounts = { sites: number; features: number; primers: number; other?: boolean };

export function workbenchCircularUnlabelled(layout: LayoutResult): { names: string[]; counts: WorkbenchCircularHiddenCounts } {
  const outOfView = new Set(layout.labelOutOfViewIds ?? []);
  const namedFeatures = new Set(layout.labels.map((label) => label.featureId));
  const namedSites = new Set(layout.enzymeLabels.flatMap((label) =>
    label.memberRestrictIds?.length ? label.memberRestrictIds : label.restrictId ? [label.restrictId] : []));
  const namedPrimers = new Set((layout.primerLabels ?? []).map((label) => label.primerId));
  const features = layout.features
    .filter((feature) => !namedFeatures.has(feature.id) && !outOfView.has(feature.id))
    .map((feature) => feature.source.name);
  const unnamedSites = layout.restrictionSites.filter((site) => !namedSites.has(site.id) && !outOfView.has(site.id));
  const sites = unnamedSites.map((site) => site.digestUnavailableReason ? site.tooltip.replace(/\n/g, "; ") : site.enzyme);
  // A column's "+N" line already shows these cuts; the list still names them.
  const inColumns = new Set((layout.enzymeLabelOverflow ?? []).flatMap((more) => more.memberRestrictIds));
  const primers = [
    ...(layout.primers ?? [])
      .filter((primer) => !namedPrimers.has(primer.id) && !outOfView.has(primer.id))
      .map((primer) => primer.primerName),
    ...[...(layout.primerOverflow ?? [])].sort((a, b) => a.start - b.start)
      .map((primer) => `${primerSiteDescription(primer)} — arrow not shown`),
  ];
  return { names: [...features, ...sites, ...primers],
    counts: { sites: unnamedSites.filter((site) => !inColumns.has(site.id)).length, features: features.length, primers: primers.length, other: inColumns.size > 0 } };
}

/**
 * Clamp one measured host edge into the responsive circular-map layout band.
 *
 * Shared by every circular surface that sizes its layout from live geometry —
 * the workbench full Map here and the in-note side panel in plasmid-view.ts —
 * so both agree on the [180, 1200] band, the integer rounding, and the
 * "box not measurable yet" fallback to the caller's nominal size. Callers
 * decide which edge is meaningful: the workbench is letterboxed into a
 * height-bound pane and passes the shorter edge, while the in-note SVG is
 * width-driven (`width: 100%; height: auto`) and passes its host width.
 */
export function clampCircularMapLayoutSize(
  hostEdge: number,
  fallbackSize: number,
): number {
  if (!Number.isFinite(hostEdge) || hostEdge <= 0) return fallbackSize;
  return Math.max(
    FULL_MAP_MIN_RESPONSIVE_SIZE,
    Math.min(FULL_MAP_MAX_RESPONSIVE_SIZE, Math.round(hostEdge)),
  );
}

/**
 * Host edge (CSS px) below which the in-note circular map stops laying out
 * enzyme labels. The Workbench Map uses a rendered-pixel verdict
 * because its SVG scale can differ substantially from its host edge.
 *
 * Enzyme label text is measured in LAYOUT units, so every placed label box
 * also enters `computeExtents` and widens the viewBox. On pUC19 at a 359-unit
 * layout the enzyme labels add roughly 122 units of margin per side against
 * ~77 with feature labels only — the ring shrinks to buy room for text that
 * still paints at 5-6px. Below this threshold the labels are unreadable
 * either way, so dropping them is a straight win in usable ring radius.
 */
export const CIRCULAR_MAP_ENZYME_LABEL_MIN_HOST_PX = 480;
export const CIRCULAR_MAP_ENZYME_LABEL_MIN_RENDERED_PX = 11;
const WORKBENCH_ENZYME_LABEL_FONT_PX = 12;

/**
 * Host-edge enzyme-label verdict used by the in-note map.
 *
 * An unmeasurable host (hidden tab, zero box, NaN) keeps its labels, mirroring
 * `clampCircularMapLayoutSize`'s fallback: a box we cannot measure must not be
 * treated as narrow.
 */
export function circularMapEnzymeLabelsFit(hostEdgePx: number): boolean {
  if (!Number.isFinite(hostEdgePx) || hostEdgePx <= 0) return true;
  return hostEdgePx >= CIRCULAR_MAP_ENZYME_LABEL_MIN_HOST_PX;
}

/** Return whether a full-map enzyme label will remain at least 11 CSS px. */
export function workbenchCircularEnzymeLabelsMeetRenderedFloor(
  hostWidthPx: number,
  hostHeightPx: number,
  extents: { width: number; height: number },
  viewportScale = 1,
): boolean {
  if (
    !Number.isFinite(hostWidthPx) || hostWidthPx <= 0
    || !Number.isFinite(hostHeightPx) || hostHeightPx <= 0
    || !Number.isFinite(extents.width) || extents.width <= 0
    || !Number.isFinite(extents.height) || extents.height <= 0
  ) return true;
  const viewBoxScale = Math.min(hostWidthPx / extents.width, hostHeightPx / extents.height);
  return WORKBENCH_ENZYME_LABEL_FONT_PX * viewBoxScale * Math.max(0, viewportScale)
    >= CIRCULAR_MAP_ENZYME_LABEL_MIN_RENDERED_PX;
}

/**
 * Resolve circular-map layout geometry from the actual host box.
 *
 * SVG CSS pixels are transformed through the viewBox. A fixed 720-unit
 * viewBox inside a short pane shrinks 10-12-unit labels to ~4px, so the full
 * map computes at the host's screen-space scale. The small synced overview
 * stays fixed by design so its label density and thumbnail behavior do not
 * change.
 */
export function workbenchCircularLayoutSize(
  mode: WorkbenchCircularMapMode,
  hostWidth: number,
  hostHeight: number,
): number {
  if (mode === "sync") return SYNC_MAP_SIZE;
  return clampCircularMapLayoutSize(Math.min(hostWidth, hostHeight), FULL_MAP_SIZE);
}

/**
 * Pan is persisted in the normalized 720-unit workbench coordinate system.
 * Convert only at the renderer boundary so resizing preserves the user's
 * point of interest and persisted viewport state.
 */
/**
 * Label frame, in layout units, for a full map in a `hostWidth` x `hostHeight`
 * box. The short edge maps directly to the layout size at 1:1 scale;
 * the long edge keeps the same units-per-pixel, so a tall narrow pane gives
 * labels room above and below the ring rather than beside it.
 */
export function workbenchCircularLabelFrame(
  mode: WorkbenchCircularMapMode,
  layoutSize: number,
  hostWidth: number,
  hostHeight: number,
): { width: number; height: number } | null {
  const edge = Math.min(hostWidth, hostHeight);
  if (mode !== "full" || !Number.isFinite(edge) || edge <= 0) return null;
  const unitsPerPx = layoutSize / edge / FULL_MAP_LABEL_FRAME_MIN_FIT_SCALE;
  return { width: hostWidth * unitsPerPx, height: hostHeight * unitsPerPx };
}

export function workbenchCircularViewportForLayout(
  viewport: Viewport,
  mode: WorkbenchCircularMapMode,
  layoutSize: number,
): Viewport {
  if (mode !== "full" || layoutSize === FULL_MAP_SIZE) return { ...viewport };
  const factor = layoutSize / FULL_MAP_SIZE;
  return {
    scale: viewport.scale,
    panX: viewport.panX * factor,
    panY: viewport.panY * factor,
  };
}

export function workbenchCircularViewportFromLayout(
  viewport: Viewport,
  mode: WorkbenchCircularMapMode,
  layoutSize: number,
): Viewport {
  if (mode !== "full" || layoutSize === FULL_MAP_SIZE) return { ...viewport };
  const factor = FULL_MAP_SIZE / layoutSize;
  return {
    scale: viewport.scale,
    panX: viewport.panX * factor,
    panY: viewport.panY * factor,
  };
}

export function renderWorkbenchCircularMap(
  parent: HTMLElement,
  options: WorkbenchCircularMapOptions,
): WorkbenchCircularMapHandle {
  const mode = options.mode ?? "full";
  const mapPlasmid = projectMultipartMapParts(options.plasmid);
  const state: MutableWorkbenchCircularState = {
    selectedFeatureId: options.selectedFeatureId ?? null,
    selectedRange: options.selectedRange ?? null,
    hoveredRestrictId: null,
    restrictionEnzymes: cloneEnzymeList(options.restrictionEnzymes),
    highlightRestrictionEnzymes: cloneEnzymeList(options.highlightRestrictionEnzymes),
    precomputedRestrictionSites: options.precomputedRestrictionSites,
    primerSites: options.primerSites ?? [],
    rotationDeg: normalizeCircularRotationDeg(options.rotationDeg ?? 0),
    previewRotationDeg: null,
    rotationCommitTimer: null,
    viewport: {
      ...options.viewport,
      scale: clampInteractiveMapScale(options.viewport.scale),
    },
    layoutSize: mode === "sync" ? SYNC_MAP_SIZE : FULL_MAP_SIZE,
    hostWidthPx: 0,
    hostHeightPx: 0,
    enzymeLabelExtents: null,
    layout: null,
    fitLabelIds: [],
    svg: null,
    affordances: null,
    labelRecomputeTimer: null,
    resizeRecomputeTimer: null,
    destroyed: false,
    stale: false,
    restrictionOverlayKey: restrictionOverlayKey(options.restrictionEnzymes, options.highlightRestrictionEnzymes, options.precomputedRestrictionSites),
  };

  const ownerDocument = parent.ownerDocument;
  const wrap = ownerDocument.createElement("div");
  wrap.className = `molbio-molecular-workbench-circular-preview molbio-molecular-workbench-circular-preview--${mode}`;
  wrap.dataset.molbioWorkbenchCircularAdapter = "canonical";
  parent.appendChild(wrap);

  const mapHost = ownerDocument.createElement("div");
  mapHost.className = "molbio-molecular-workbench-circular-canonical-host";
  wrap.appendChild(mapHost);
  const hiddenLabelNotice = ownerDocument.createElement("button");
  hiddenLabelNotice.className = "molbio-circular-hidden-label-count";
  hiddenLabelNotice.type = "button";
  hiddenLabelNotice.setAttribute("aria-label", "Show hidden map labels");
  hiddenLabelNotice.hidden = true;
  wrap.appendChild(hiddenLabelNotice);
  const hiddenLabelDetails = ownerDocument.createElement("div");
  hiddenLabelDetails.className = "molbio-circular-hidden-label-details";
  hiddenLabelDetails.id = `molbio-circular-hidden-label-details-${++hiddenLabelDetailsSerial}`;
  hiddenLabelNotice.setAttribute("aria-controls", hiddenLabelDetails.id);
  hiddenLabelDetails.hidden = true;
  wrap.appendChild(hiddenLabelDetails);
  hiddenLabelNotice.setAttribute("aria-expanded", "false");
  // The list scrolls when it is long, so a keyboard user can reach it.
  hiddenLabelDetails.tabIndex = 0;
  hiddenLabelDetails.setAttribute("role", "group");
  hiddenLabelDetails.setAttribute("aria-label", "Hidden map labels");
  // One open and close for the note and for a "+N" line. Escape closes the list
  // from the note, a "+N" line or the list, and is consumed (the map keeps its
  // selection); focus goes back to what opened it.
  let hiddenLabelOpener: HTMLElement | SVGElement = hiddenLabelNotice;
  const setHiddenLabelList = (open: boolean, opener: HTMLElement | SVGElement) => {
    hiddenLabelDetails.hidden = !open;
    hiddenLabelNotice.setAttribute("aria-expanded", String(open));
    mapHost.querySelectorAll("text.molbio-cut-name-more").forEach((line) => line.setAttribute("aria-expanded", String(open)));
    if (open) hiddenLabelOpener = opener;
  };
  // Where focus goes when the list closes: the opener; a "+N" line a redraw replaced is found again by the cuts it
  // holds; failing that, the note if it is shown, else the map (a hidden or culled element cannot take focus).
  const hiddenLabelFocusTarget = (): HTMLElement | SVGElement => {
    const usable = (element: Element | null): element is HTMLElement | SVGElement =>
      element !== null && element.isConnected && !element.classList.contains("is-culled-by-control");
    if (usable(hiddenLabelOpener) && hiddenLabelOpener !== hiddenLabelNotice) return hiddenLabelOpener;
    const ids = hiddenLabelOpener.getAttribute("data-restriction-overflow-ids");
    const again = ids === null ? null : mapHost.querySelector<SVGElement>(`text.molbio-cut-name-more[data-restriction-overflow-ids="${cssEscape(ids)}"]`);
    if (usable(again)) return again;
    return hiddenLabelNotice.hidden ? mapHost.querySelector<SVGElement>("svg") ?? hiddenLabelNotice : hiddenLabelNotice;
  };
  const closeHiddenLabelListOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || hiddenLabelDetails.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    const back = hiddenLabelFocusTarget();
    setHiddenLabelList(false, hiddenLabelOpener);
    back.focus({ preventScroll: true });
  };
  hiddenLabelNotice.addEventListener("click", () => setHiddenLabelList(hiddenLabelDetails.hidden, hiddenLabelNotice));
  hiddenLabelNotice.addEventListener("keydown", (event) => {
    // A held Enter repeats the button's click: cancel the repeats so the list does not flip back and forth.
    if (event.repeat && event.key === "Enter") event.preventDefault();
    closeHiddenLabelListOnEscape(event);
  });
  hiddenLabelDetails.addEventListener("keydown", closeHiddenLabelListOnEscape);

  // Layout is synchronous after insertion in the normal visible-tab path, so
  // use the real box on the first paint when available. ResizeObserver below
  // covers hidden tabs and later split/window resizing.
  // The full map lays out in its SVG drawing box (host minus the container's
  // control padding); the synced overview keeps its fixed size.
  const layoutSizeForHost = (width: number, height: number): number => {
    if (mode !== "full") return workbenchCircularLayoutSize(mode, width, height);
    const box = workbenchCircularDrawBox(mapHost, width, height);
    return workbenchCircularLayoutSize(mode, box.width, box.height);
  };
  // Measure the host box before creating a temporary aspect-ratio container so
  // panes that already have positive flex/grid dimensions avoid an extra DOM
  // insertion and forced layout.
  let initialWidth = mapHost.clientWidth;
  let initialHeight = mapHost.clientHeight;
  if (!(initialWidth > 0 && initialHeight > 0)) {
    const initialHostRect = mapHost.getBoundingClientRect();
    initialWidth = initialHostRect.width;
    initialHeight = initialHostRect.height;
  }
  if (mode === "full" && !(initialWidth > 0 && initialHeight > 0)) {
    // In the Sequence companion column the drawing container's aspect ratio
    // gives the otherwise empty host its height. Measure with that same box
    // in place so the first SVG already uses the width-dependent geometry.
    const drawingBox = ownerDocument.createElement("div");
    drawingBox.className = "molbio-plasmid-container";
    mapHost.appendChild(drawingBox);
    const probeRect = mapHost.getBoundingClientRect();
    initialWidth = probeRect.width;
    initialHeight = probeRect.height;
  }
  state.layoutSize = layoutSizeForHost(initialWidth, initialHeight);
  state.hostWidthPx = initialWidth;
  state.hostHeightPx = initialHeight;
  mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(state.layoutSize);

  const clearScheduledLabelRecompute = () => {
    if (state.labelRecomputeTimer === null) return;
    clearTimeout(state.labelRecomputeTimer);
    state.labelRecomputeTimer = null;
  };

  const clearScheduledResizeRecompute = () => {
    if (state.resizeRecomputeTimer === null) return;
    clearTimeout(state.resizeRecomputeTimer);
    state.resizeRecomputeTimer = null;
  };

  const clearScheduledRotationCommit = () => {
    if (state.rotationCommitTimer === null) return;
    clearTimeout(state.rotationCommitTimer);
    state.rotationCommitTimer = null;
  };

  let revealObserver: MutationObserver | null = null;
  let hostHasBox = initialWidth > 0 && initialHeight > 0;
  let observedWidth = initialWidth;
  let observedHeight = initialHeight;
  let overlayHidden = false;
  const hostIsShown = (): boolean => {
    if (!mapHost.isConnected || !hostHasBox) return false;
    // Tab/leaf visibility is already represented on the ancestors. Reading
    // these flags does not flush a dirty digest table like checkVisibility,
    // computed style or getBoundingClientRect would. aria-hidden is not one:
    // Obsidian sets it (and inert) on the workspace while any modal is open,
    // and the map must keep following an open Digest dialog.
    for (let ancestor: HTMLElement | null = mapHost; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.hidden
        || ancestor.style.display === "none" || (ancestor.style.visibility === "hidden" && !(ancestor === mapHost && overlayHidden))
        || ancestor.style.visibility === "collapse") return false;
    }
    return true;
  };

  const isContainerShown = (): boolean => {
    if (!hostIsShown()) return false;
    const shownHost = wrap as HTMLElement & { isShown?: () => boolean };
    return typeof shownHost.isShown !== "function" || shownHost.isShown();
  };

  let featureLabelWidths: Readonly<Record<string, number>> | undefined;
  let featureLabelWidthsDirty = true;
  // Real ink of the names painted on their bands, at the label scale it was measured for.
  let featureLabelInk: Readonly<Record<string, MeasuredNameInk>> | undefined;
  let featureLabelInkScale = Number.NaN;
  let featureLabelInkDirty = true;
  let pendingInkRefresh = false;
  const flushPendingInkRefresh = () => {
    if (!pendingInkRefresh || state.destroyed || !state.svg) return;
    if (!hostHasBox && mapHost.isConnected) {
      const rect = mapHost.getBoundingClientRect();
      const width = rect.width > 0 ? rect.width : mapHost.clientWidth;
      const height = rect.height > 0 ? rect.height : mapHost.clientHeight;
      if (width > 0 && height > 0) {
        hostHasBox = true;
        observedWidth = width;
        observedHeight = height;
      }
    }
    if (!isContainerShown()) return;
    pendingInkRefresh = false;
    applyInlineMapInk(state.svg);
  };
  const invalidateFeatureLabelWidths = () => {
    featureLabelWidthsDirty = true;
    featureLabelInkDirty = true;
    invalidateInlineMapInkCache();
    if (!isContainerShown()) {
      pendingInkRefresh = true;
      return;
    }
    pendingInkRefresh = false;
    if (state.svg) applyInlineMapInk(state.svg);
  };
  // Font metrics survive enzyme-only changes, but never a theme/snippet swap
  // or a newly loaded font. Observe body theme classes, head stylesheets, and
  // font loads without watching the rendered SVG tree.
  const FontObserver = ownerDocument.defaultView?.MutationObserver;
  const fontObserver = FontObserver ? new FontObserver(invalidateFeatureLabelWidths) : null;
  if (fontObserver) {
    if (ownerDocument.body) {
      fontObserver.observe(ownerDocument.body, { attributes: true, attributeFilter: ["class"] });
    }
    if (ownerDocument.head) {
      fontObserver.observe(ownerDocument.head, { childList: true, subtree: true, characterData: true, attributes: true });
    }
  }
  ownerDocument.fonts?.addEventListener?.("loadingdone", invalidateFeatureLabelWidths);
  ownerDocument.fonts?.addEventListener?.("loadingerror", invalidateFeatureLabelWidths);
  let cullObserver: ResizeObserver | null = null;
  let renderGeneration = 0;
  let labelSelectionId: string | null | undefined;
  let pendingRender = false;
  let waitingForOverlay = false;
  let recoveringFromFailedStep = false;
  const revealMap = () => {
    overlayHidden = false;
    mapHost.classList.remove("is-overlay-hidden");
    mapHost.removeAttribute("aria-busy");
  };
  const render = (overlayOnly = false, yielding = false) => {
    if (state.destroyed || waitingForOverlay) return;
    yielding ||= overlayHidden;
    const generation = ++renderGeneration;
    pendingRender = false;
    // Other pending gestures/resize callbacks must not flush a hidden overlay.
    if (state.stale) {
      if (!hostIsShown()) return;
      state.hostWidthPx = observedWidth;
      state.hostHeightPx = observedHeight;
      state.layoutSize = layoutSizeForHost(observedWidth, observedHeight);
      state.stale = false;
      revealObserver?.disconnect();
      revealObserver = null;
    }
    clearScheduledLabelRecompute();
    // Any rebuild during a rotation preview lands at the previewed angle; the
    // new layout solves its labels, so the pending commit has nothing left to do.
    if (state.previewRotationDeg !== null) {
      state.rotationDeg = state.previewRotationDeg;
      state.previewRotationDeg = null;
    }
    clearScheduledRotationCommit();
    if (mode === "full" && (!overlayOnly || featureLabelWidthsDirty)) {
      featureLabelWidths = measureCircularFeatureLabelWidths(mapHost, mapPlasmid.features.map((feature) => feature.name));
      featureLabelWidthsDirty = false;
    }
    const focused = captureWorkbenchCircularFocus(mapHost, state.svg);
    const drawBox = mode === "full"
      ? workbenchCircularDrawBox(mapHost, state.hostWidthPx, state.hostHeightPx)
      : null;
    const fitPlan = drawBox ? workbenchCircularFitPlan(drawBox.width, drawBox.height, state.viewport.scale) : null;
    if (fitPlan && Math.abs(fitPlan.layoutSize - state.layoutSize) > 1 && fitPlan.labelFrame) {
      state.layoutSize = fitPlan.layoutSize;
      mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(fitPlan.layoutSize);
    }
    // Names on their bands fit by their measured ink, in the size the SVG lays them out at this scale.
    const inkScale = (fitPlan?.labelFrame && fitPlan.labelScale) || Number.NaN;
    if (!(inkScale > 0)) featureLabelInk = undefined;
    else if (!overlayOnly || featureLabelInkDirty || inkScale !== featureLabelInkScale) {
      featureLabelInk = measureCircularInBandNameInk(mapHost, mapPlasmid.features.map((feature) => feature.name), inkScale);
      featureLabelInkScale = inkScale;
      featureLabelInkDirty = false;
    }
    const size = state.layoutSize;
    const layoutViewport = workbenchCircularViewportForLayout(state.viewport, mode, size);
    const ringThickness = mode === "sync" ? SYNC_MAP_FEATURE_RING_THICKNESS : FULL_MAP_FEATURE_RING_THICKNESS;
    // A full map remains fully interactive inside the concurrent split, but at
    // compact geometry the large 0.46 ring pushes left-side feature labels
    // beyond the pane. Pull the ring inward only below the compact threshold;
    // large canvases retain the commanding full-map scale.
    const ringRadiusFraction = mode === "sync"
      || (mode === "full" && size < COMPACT_FULL_MAP_RING_THRESHOLD)
      ? SYNC_MAP_RING_FRACTION
      : FULL_MAP_RING_FRACTION;
    const explicitRestrictionEnzymes = state.restrictionEnzymes !== undefined;
    const labelRestrictionEnzymes = state.highlightRestrictionEnzymes
      ?? (explicitRestrictionEnzymes ? state.restrictionEnzymes : undefined);
    const circularLabelExclusions: Array<{ x: number; y: number; w: number; h: number }> = [];
    if (state.viewport.scale > 1 && state.svg) {
      const mapping = workbenchCircularViewBoxMapping(state.svg, state.svg.getBoundingClientRect());
      if (mapping) for (const controls of Array.from(mapHost.querySelectorAll<HTMLElement>(".molbio-map-navigation-controls, .molbio-circular-hidden-label-count"))) {
        const rect = controls.getBoundingClientRect();
        if (!isUsefulRect(rect)) continue;
        const box = workbenchCircularUserBox(rect, mapping), pad = 6 / mapping.scale;
        circularLabelExclusions.push({ x: box.left - pad, y: box.top - pad,
          w: box.right - box.left + 2 * pad, h: box.bottom - box.top + 2 * pad });
      }
    }
    const layoutOptions: LayoutOptions = {
      showSourceFeature: options.showSourceFeature === true,
      width: size,
      height: size,
      ringThickness,
      ringRadiusFraction,
      // The full workbench is a wide, height-bound inspection pane. Keep both
      // axes centered and fully fitted, but do not let a long side label force
      // an equally wide vertical viewBox. Square previews/exports retain the
      // layout engine's default square extents.
      squareExtents: mode === "sync",
      viewport: layoutViewport,
      // Full Plasmid Map shows the common-cutter ring (all sites of the curated
      // COMMON_ENZYMES set) for dense maps; the small sync thumbnail
      // stays "unique" so it doesn't clutter at thumbnail size.
      restrictionMode: options.plasmid.sequence ? (explicitRestrictionEnzymes ? "all" : mode === "sync" ? "unique" : "all") : "none",
      restrictionEnzymes: state.restrictionEnzymes,
      precomputedRestrictionSites: state.precomputedRestrictionSites,
      rotationDeg: state.rotationDeg,
      // The full map is an inspection surface, not a thumbnail: repeated
      // cutters remain named at default zoom and the layout engine groups dense
      // runs. The synced overview keeps the quieter unique/highlighted policy.
      showAllEnzymeLabels: mode === "full" || state.viewport.scale > 2,
      labelRestrictionEnzymes,
      enzymeLabels: true,
      useForceDirectedLabels: "auto",
      // The full map lays names out in its real drawing box at one painted
      // text size (see workbenchCircularFitPlan); zoom re-solves them for the
      // visible window.
      labelFrame: fitPlan ? fitPlan.labelFrame : null,
      completeCircularLabels: mode === "full" && !!fitPlan?.labelFrame,
      cutMoreSites: true,
      labelScale: fitPlan?.labelScale,
      primerSites: state.primerSites,
      featureLabelWidths,
      ...(featureLabelInk ? { featureLabelInk } : {}),
      circularLabelPriorityIds: state.viewport.scale > 1 ? state.fitLabelIds : undefined,
      circularLabelSelectedId: state.layout
        ? canonicalFeatureIdForWorkbenchSelection(state.layout, state.selectedFeatureId)
          ?? restrictionIdForSelectedRange(state.layout, state.selectedRange)
        : state.selectedFeatureId ?? state.selectedRange?.restrictId,
      circularLabelExclusions,
    };
    labelSelectionId = layoutOptions.circularLabelSelectedId;
    /** The selected feature's span, or else the selected range (read at gesture time). */
    const selectionRangeOf = (layout: LayoutResult): { startBp: number; endBp: number } | null =>
      selectedFeatureSpan(layout, state.selectedFeatureId) ?? state.selectedRange;
    const publish = function* (layout: LayoutResult): Generator<void> {
    if (state.destroyed || generation !== renderGeneration) return;
    if (mapPlasmid !== options.plasmid) layout = { ...layout, plasmid: options.plasmid,
      features: layout.features.map(f => multipartPartRecordId(f.source) ? { ...f, yamlIndex: -1 } : f) };
    state.enzymeLabelExtents = layout.extents;
    const showEnzymeLabels = layout.enzymeLabels.length > 0;
    mapHost.dataset.molbioWorkbenchCircularEnzymeLabels = showEnzymeLabels ? "shown" : "hidden";
    const { names: baseHidden, counts: baseCounts } = mode === "full" ? workbenchCircularUnlabelled(layout)
      : { names: [], counts: { sites: 0, features: 0, primers: 0 } };
    yield;
    hiddenLabelNotice.dataset.baseHiddenLabels = JSON.stringify(baseHidden);
    hiddenLabelNotice.dataset.baseHiddenCounts = JSON.stringify(baseCounts);
    syncWorkbenchCircularHiddenLabelNotice(wrap, baseHidden, baseCounts);
    state.layout = layout;
    if (layoutViewport.scale === 1 && !layoutOptions.circularLabelSelectedId) {
      state.fitLabelIds = [
        ...layout.labels.map(label => label.featureId),
        ...layout.enzymeLabels.flatMap(label => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])),
        ...(layout.primerLabels ?? []).map(label => label.primerId),
      ];
    }
    yield;

    const selectedCanonicalId = canonicalFeatureIdForWorkbenchSelection(
      layout,
      state.selectedFeatureId,
    );
    const highlightedRestrictId = restrictionIdForSelectedRange(layout, state.selectedRange);
    const svg = yield* renderPlasmidSteps(mapHost, layout, {
      // This adapter owns the full label/control collision pass below.
      deferControlCollisionCulling: true,
      deferInlineMapInk: true,
      screenText: true,
      viewport: layoutViewport,
      selectedFeatureId: selectedCanonicalId,
      highlightedRestrictId,
      onViewportChange: (next) => {
        handleViewportChange(next);
      },
      onRangeSelect: (startBp, endBp) => {
        options.onSelectRange?.({
          startBp,
          endBp,
          strand: "both",
          source: "map-circular",
          kind: "range",
        });
      },
      onClearSelection: options.onClearSelection,
      selectionRange: () => selectionRangeOf(layout),
      // A drag draws the committed wedge itself, in its place, so release changes nothing.
      drawRangeSelection: (svg, startBp, endBp) => {
        const built = workbenchRangeWedge(svg, layout, { startBp, endBp });
        const wedge = placeRangeWedge(svg, built);
        markHaloTextOnWedge(svg, wedge);
        return wedge;
      },
      onRangePreview: (range) => {
        // A drag that ends gives the halo tint back to the selection showing now, if any.
        const drawn = range ? null : mapHost.querySelector<SVGSVGElement>("svg.molbio-molecular-workbench-circular-svg");
        if (drawn) markHaloTextOnWedge(drawn, drawn.querySelector(".molbio-molecular-workbench-circular-selection-overlay:not(.molbio-map-drag-selection)"));
        options.onRangePreview?.(range);
      },
      zoomFocusBp: () => {
        const range = selectionRangeOf(layout);
        if (!range) return null;
        const length = layout.plasmid.length;
        const span = range.endBp >= range.startBp ? range.endBp - range.startBp + 1 : length - range.startBp + 1 + range.endBp;
        return ((range.startBp - 1 + span / 2) % length) + 1;
      },
    });
    // A press focuses the map for its keys, but only keyboard use rings its zoom
    // controls: Chromium counts this scripted focus as visible, so a press
    // marks it until a key is pressed or the map loses focus.
    svg.addEventListener("pointerdown", () => {
      svg.dataset.molbioPointerFocus = "";
      svg.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    });
    svg.addEventListener("keydown", () => { delete svg.dataset.molbioPointerFocus; });
    svg.addEventListener("blur", () => { delete svg.dataset.molbioPointerFocus; });
    state.svg = svg;
    // The swatches follow this layout once its SVG is the one on the page, never before (a sliced redraw yields until then).
    if (!state.destroyed && generation === renderGeneration) options.onLayoutDrawn?.(layout);
    svg.classList.add("molbio-molecular-workbench-circular-svg");
    svg.dataset.molbioWorkbenchCircularMap = mode;
    svg.dataset.molbioWorkbenchCircularLabelZoom = String(clampInteractiveMapScale(state.viewport.scale));
    svg.dataset.molbioWorkbenchCircularLayoutSize = String(size);
    state.affordances?.dispose();
    state.affordances = yield* wireWorkbenchCircularAffordances(svg, layout, state, options);
    // A "+N" line opens and closes the hidden-names list, as the chip does. Its tooltip
    // lists the enzymes it counts, and its name starts with its text.
    const enzymeOf = new Map(layout.restrictionSites.map((site) => [site.id, site.enzyme]));
    for (const more of Array.from(svg.querySelectorAll<SVGTextElement>("text.molbio-cut-name-more"))) {
      more.setAttribute("tabindex", "0");
      more.setAttribute("role", "button");
      more.setAttribute("aria-controls", hiddenLabelDetails.id);
      more.setAttribute("aria-expanded", String(!hiddenLabelDetails.hidden));
      const counts = new Map<string, number>();
      for (const id of more.getAttribute("data-restriction-overflow-ids")!.split(" ")) counts.set(enzymeOf.get(id) ?? id, (counts.get(enzymeOf.get(id) ?? id) ?? 0) + 1);
      const list = [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(", ");
      setSvgAccessibleLabel(more, `${more.textContent} not named: ${list}`, svg);
      more.appendChild(svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "title")).textContent = list;
      const toggle = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        setHiddenLabelList(hiddenLabelDetails.hidden, more);
        // The map takes focus on a press; the line takes it back, so Escape reaches the line, not the map's selection.
        more.focus({ preventScroll: true });
      };
      more.addEventListener("click", toggle);
      more.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          // A held key repeats keydown: ignore the repeats (Space still must not scroll the page).
          if (event.repeat) event.preventDefault(); else toggle(event);
        } else if (event.key === "Escape") {
          hiddenLabelOpener = more;
          closeHiddenLabelListOnEscape(event);
        }
      });
    }
    clearWorkbenchCircularNameStrokes(svg);
    yield;
    // A fresh SVG already has no selection/hover. Avoid walking every cutter
    // again to clear classes that cannot exist on this new tree.
    if (state.selectedFeatureId !== null || state.selectedRange !== null) {
      applyWorkbenchCircularSelection(svg, layout, state, undefined, true);
    }
    pendingInkRefresh = false;
    applyInlineMapInk(svg);
    yield* applyWorkbenchCircularRestrictionOverlayHighlights(svg, layout, state.highlightRestrictionEnzymes);
    yield;
    if (state.hoveredRestrictId !== null) applyWorkbenchCircularRestrictionHover(svg, state.hoveredRestrictId);
    cullObserver?.disconnect();
    cullObserver = null;
    if (overlayHidden) {
      yield* cullWorkbenchCircularControlCollisionSteps(mapHost, svg, { layout });
    } else if (overlayOnly && typeof ResizeObserver !== "undefined") {
      // The new labels need their own geometry. Measure after the browser's
      // layout, before paint, rather than forcing it in the digest input task.
      cullObserver = new ResizeObserver(() => {
        if (state.destroyed || generation !== renderGeneration || state.svg !== svg) return;
        cullObserver?.disconnect();
        cullObserver = null;
        if (!hostIsShown()) { deferHiddenOverlay(); return; }
        cullWorkbenchCircularControlCollisions(mapHost, svg, { layout });
      });
      cullObserver.observe(svg);
    } else {
      cullWorkbenchCircularControlCollisions(mapHost, svg, { layout });
    }
    pendingRender = false;
    recoveringFromFailedStep = false;
    if (overlayHidden) revealMap();
    restoreWorkbenchCircularFocus(mapHost, svg, focused);
    };
    if (!yielding) {
      for (const _ of publish(workbenchCircularLayout(mapPlasmid, layoutOptions))) { /* synchronous map */ }
      return;
    }
    const steps = (function* (): Generator<void> {
      const layout = yield* workbenchCircularLayoutSteps(mapPlasmid, layoutOptions);
      yield* publish(layout);
    })();
    pendingRender = true;
    const advance = (): void => {
      if (state.destroyed || generation !== renderGeneration) { steps.return(undefined); return; }
      const started = performance.now();
      try {
        let step = steps.next();
        while (!step.done && performance.now() - started < 8) step = steps.next();
        if (!step.done) setTimeout(advance, 0);
      } catch (error) {
        // Another set retries the failed one, so forget its key. The map itself
        // must not stay hidden behind aria-busy: redraw it without cut sites.
        console.warn("[molbio] Digest map preview failed:", error);
        pendingRender = false;
        state.restrictionOverlayKey = "";
        recoverFromFailedStep();
      }
    };
    setTimeout(advance, 0);
  };

  // Redraw once with no cut sites. If that redraw fails too, show the drawing
  // that is already on screen rather than hold the map hidden for good.
  const recoverFromFailedStep = () => {
    if (state.destroyed) return;
    waitingForOverlay = false;
    if (!recoveringFromFailedStep) {
      recoveringFromFailedStep = true;
      state.restrictionEnzymes = [];
      state.highlightRestrictionEnzymes = [];
      state.precomputedRestrictionSites = [];
      try {
        render(true, true);
        return;
      } catch (error) {
        console.warn("[molbio] Map redraw without cut sites failed:", error);
      }
    }
    recoveringFromFailedStep = false;
    revealMap();
  };

  const deferHiddenOverlay = () => {
    state.stale = true;
    clearScheduledLabelRecompute();
    clearScheduledResizeRecompute();
    if (revealObserver) return;
    // Attribute changes cover retained tab/leaf visibility even if its box
    // stays the same (visibility:hidden). Observe ancestors only while stale,
    // not the SVG subtree that every selection/hover changes. No rAF: visible
    // maps must commit even when Electron suspends frames in the background.
    const Observer = ownerDocument.defaultView?.MutationObserver;
    if (!Observer) return;
    revealObserver = new Observer(() => {
      if (!state.stale) return;
      // Reveal is outside the digest input path; resize samples own geometry.
      // Visibility-only reveals retain the previous positive box.
      if (hostIsShown()) render(true);
    });
    for (let ancestor: HTMLElement | null = mapHost; ancestor; ancestor = ancestor.parentElement) {
      revealObserver.observe(ancestor, { attributes: true, attributeFilter: ["hidden", "style", "class", "aria-hidden"] });
    }
  };

  // Zoom and pan change the visible window, so the full map re-solves its
  // names once the gesture settles: zooming in gives each name more room and
  // reveals more of them, never fewer. The synced overview only re-culls.
  const scheduleLabelRecompute = () => {
    if (state.destroyed) return;
    clearScheduledLabelRecompute();
    state.labelRecomputeTimer = setTimeout(() => {
      state.labelRecomputeTimer = null;
      if (mode === "full") {
        render();
      } else if (state.svg) {
        cullWorkbenchCircularControlCollisions(mapHost, state.svg, { remeasure: true, layout: state.layout ?? undefined });
      }
    }, LABEL_RECOMPUTE_SETTLE_MS);
  };

  const commitRotation = (rotationDeg: number) => {
    if (state.destroyed) return;
    const next = normalizeCircularRotationDeg(rotationDeg);
    clearScheduledRotationCommit();
    state.previewRotationDeg = null;
    if (Math.abs(next - state.rotationDeg) < 0.001) {
      // A preview that returned to the committed angle needs no new layout.
      if (state.svg && state.layout) applyWorkbenchCircularRotationPreview(state.svg, state.layout.geometry, 0);
      return;
    }
    state.rotationDeg = next;
    render();
  };

  const handleViewportChange = (next: Viewport) => {
    if (state.destroyed) return;
    const previousScale = state.viewport.scale;
    state.viewport = workbenchCircularViewportFromLayout(next, mode, state.layoutSize);
    options.onViewportChange?.({ ...state.viewport });

    const scaleChanged = Math.abs(previousScale - state.viewport.scale) > 0.0001;

    const layoutViewport = workbenchCircularViewportForLayout(state.viewport, mode, state.layoutSize);
    if (state.svg && state.layout && !updateViewBox(state.svg, state.layout.extents, layoutViewport)) {
      render();
      return;
    }

    if (scaleChanged) {
      // Update the viewBox at once and keep the text at its painted size
      // while the gesture runs; the settled pass re-solves the names.
      const layoutScale = state.layout?.labelPaintScale ?? state.layout?.labelScale;
      const solvedZoom = Number(state.svg?.dataset.molbioWorkbenchCircularLabelZoom);
      if (state.svg && layoutScale !== undefined && solvedZoom > 0) {
        const nextLabelScale = layoutScale * solvedZoom / clampInteractiveMapScale(state.viewport.scale);
        const prevLabelScale = Number.parseFloat(state.svg.style.getPropertyValue("--molbio-circular-label-scale"));
        if (!Number.isFinite(prevLabelScale) || Math.abs(nextLabelScale - prevLabelScale) >= 1e-4) {
          state.svg.style.setProperty("--molbio-circular-label-scale", String(nextLabelScale));
        }
      }
      scheduleLabelRecompute();
      return;
    }

    // Pan updates need immediate label culling. The settled box's label
    // geometry is reused, so this reads no layout; it only re-projects labels
    // through the new viewBox. Notice DOM and keyboard target updates run once
    // the pan settles.
    if (state.svg) {
      cullWorkbenchCircularControlCollisions(mapHost, state.svg, {
        layout: state.layout ?? undefined,
        duringPan: true,
      });
    }
    scheduleLabelRecompute();
  };

  const evaluateHostResize = (width: number, height: number): { changed: boolean; nextSize: number } => {
    const nextSize = layoutSizeForHost(width, height);
    // The layout-size clamp and host geometry can stay unchanged while the
    // labels cross their rendered-pixel floor, so compare both verdicts.
    const currentLabelGeometry = state.enzymeLabelExtents ?? state.layout?.extents;
    const enzymeLabelVerdictFlipped = currentLabelGeometry
      ? workbenchCircularEnzymeLabelsMeetRenderedFloor(
        state.hostWidthPx,
        state.hostHeightPx,
        currentLabelGeometry,
        state.viewport.scale,
      ) !== workbenchCircularEnzymeLabelsMeetRenderedFloor(
        width,
        height,
        currentLabelGeometry,
        state.viewport.scale,
      )
      : false;
    // Fractional CSS geometry can oscillate by a pixel during flex/grid
    // settling. It is not visually meaningful and should not rebuild the
    // label solver repeatedly.
    const labelFrameMoved =
      Math.abs(width - state.hostWidthPx) > FULL_MAP_LABEL_FRAME_RESIZE_PX
      || Math.abs(height - state.hostHeightPx) > FULL_MAP_LABEL_FRAME_RESIZE_PX;
    return {
      changed: Math.abs(nextSize - state.layoutSize) > 1 || enzymeLabelVerdictFlipped || labelFrameMoved,
      nextSize,
    };
  };

  let workspaceResizeTarget: HTMLElement | null = null;
  let deferredResizePending = false;
  const onWorkspacePaneResizeEnd = (): void => {
    if (state.destroyed || mode !== "full" || !deferredResizePending) return;
    deferredResizePending = false;
    clearScheduledResizeRecompute();
    let width = observedWidth;
    let height = observedHeight;
    if (mapHost.isConnected) {
      const rect = mapHost.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        width = rect.width;
        height = rect.height;
        observedWidth = width;
        observedHeight = height;
        hostHasBox = true;
      }
    }
    if (!hostHasBox) return;
    state.affordances?.invalidateGeometry();
    if (state.svg) invalidateWorkbenchCircularCullGeometry(state.svg);
    const { changed, nextSize } = evaluateHostResize(width, height);
    if (!changed) return;
    state.layoutSize = nextSize;
    state.hostWidthPx = width;
    state.hostHeightPx = height;
    mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(nextSize);
    render();
  };
  const ensureWorkspaceResizeListener = (): HTMLElement | null => {
    if (workspaceResizeTarget && workspaceResizeTarget.isConnected) return workspaceResizeTarget;
    if (workspaceResizeTarget) {
      workspaceResizeTarget.removeEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
      workspaceResizeTarget = null;
    }
    const workspace = wrap.closest<HTMLElement>(".molbio-molecular-workbench-workspace");
    if (workspace) {
      workspaceResizeTarget = workspace;
      workspace.addEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
    }
    return workspaceResizeTarget;
  };
  ensureWorkspaceResizeListener();

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      if (state.destroyed) return;
      const entry = entries.find((candidate) => candidate.target === mapHost) ?? entries[0];
      if (!entry) return;
      // A hidden tab reports a 0-wide box; the show sample carries the real
      // width, so skip rather than rebuild at the 720 fallback while hidden.
      hostHasBox = entry.contentRect.width > 0 && entry.contentRect.height > 0;
      observedWidth = entry.contentRect.width;
      observedHeight = entry.contentRect.height;
      if (!hostHasBox) return;
      // A hidden overlay can become visible at exactly its previous size.
      // Flush before the ordinary resize no-op guard, for thumbnails too.
      if (state.stale) {
        state.hostWidthPx = entry.contentRect.width;
        state.hostHeightPx = entry.contentRect.height;
        state.layoutSize = layoutSizeForHost(state.hostWidthPx, state.hostHeightPx);
        render(true);
        return;
      }
      flushPendingInkRefresh();
      if (mode !== "full") return;
      // Any box change, even one too small to rebuild for, moves the geometry
      // the hover card and label culling cached for the settled viewport.
      state.affordances?.invalidateGeometry();
      if (state.svg) invalidateWorkbenchCircularCullGeometry(state.svg);
      // A newer observer sample supersedes every pending target, including a
      // return to the already-rendered size. Without cancelling first, a stale
      // larger target can still fire after the pane has settled back.
      clearScheduledResizeRecompute();
      const workspace = ensureWorkspaceResizeListener();
      // While the user drags a split divider, let the SVG viewBox scale cleanly
      // and flush a single settled rebuild on pane-resize-end.
      if (workspace?.classList.contains("is-resizing")) {
        deferredResizePending = true;
        return;
      }
      deferredResizePending = false;
      const { changed, nextSize } = evaluateHostResize(entry.contentRect.width, entry.contentRect.height);
      if (!changed) return;
      const nextHostWidthPx = entry.contentRect.width;
      const nextHostHeightPx = entry.contentRect.height;
      state.resizeRecomputeTimer = setTimeout(() => {
        state.resizeRecomputeTimer = null;
        if (state.destroyed) return;
        const activeWorkspace = ensureWorkspaceResizeListener();
        if (activeWorkspace?.classList.contains("is-resizing")) {
          deferredResizePending = true;
          return;
        }
        state.layoutSize = nextSize;
        state.hostWidthPx = nextHostWidthPx;
        state.hostHeightPx = nextHostHeightPx;
        mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(nextSize);
        render();
      }, FULL_MAP_RESIZE_SETTLE_MS);
    });
    resizeObserver.observe(mapHost);
  }

  render();

  return {
    updateSelection(selectedFeatureId, selectedRange) {
      const previousFeatureId = state.selectedFeatureId;
      state.selectedFeatureId = selectedFeatureId;
      state.selectedRange = selectedRange;
      if (state.svg && state.layout) {
        const selectedRestrictId = selectedFeatureId === null
          ? restrictionIdForSelectedRange(state.layout, selectedRange)
          : null;
        const selectedRestrictionIsRendered = selectedRestrictId === null
          || state.svg.querySelector(`path.molbio-restrict-site[data-restrict-id="${cssEscape(selectedRestrictId)}"]`);
        applyWorkbenchCircularSelection(state.svg, state.layout, state, previousFeatureId);
        const selectedId = canonicalFeatureIdForWorkbenchSelection(state.layout, selectedFeatureId) ?? selectedRestrictId;
        const named = !selectedId || state.svg.querySelector("text.is-selected:not(.is-culled-by-control)");
        if (!selectedRestrictionIsRendered) {
          render();
          return;
        }
        if (!named || (labelSelectionId && labelSelectionId !== selectedId)) {
          // Recover a hidden selected name or cut marker; clearing a promoted
          // selection restores the ordinary layout. Visible names stay on the
          // paint-only path.
          scheduleLabelRecompute();
          return;
        }
      }
    },
    hideRestrictionOverlay() {
      if (state.destroyed) return;
      renderGeneration++;
      pendingRender = true;
      waitingForOverlay = true;
      clearScheduledLabelRecompute();
      clearScheduledResizeRecompute();
      clearScheduledRotationCommit();
      cullObserver?.disconnect();
      cullObserver = null;
      overlayHidden = true;
      mapHost.classList.add("is-overlay-hidden");
      mapHost.setAttribute("aria-busy", "true");
    },
    updateRestrictionOverlay(restrictionEnzymes, highlightRestrictionEnzymes, precomputedRestrictionSites, updateOptions) {
      if (state.destroyed) return;
      const key = restrictionOverlayKey(restrictionEnzymes, highlightRestrictionEnzymes, precomputedRestrictionSites);
      waitingForOverlay = false;
      if (state.restrictionOverlayKey === key) {
        if (state.stale || pendingRender) render(true, overlayHidden || updateOptions?.yieldToMainThread === true);
        return;
      }
      renderGeneration += 1;
      state.restrictionOverlayKey = key;
      state.restrictionEnzymes = cloneEnzymeList(restrictionEnzymes);
      state.highlightRestrictionEnzymes = cloneEnzymeList(highlightRestrictionEnzymes);
      state.precomputedRestrictionSites = precomputedRestrictionSites;
      if (!hostIsShown()) { deferHiddenOverlay(); return; }
      clearScheduledResizeRecompute();
      state.hostWidthPx = observedWidth;
      state.hostHeightPx = observedHeight;
      state.layoutSize = layoutSizeForHost(observedWidth, observedHeight);
      render(true, overlayHidden || updateOptions?.yieldToMainThread === true);
    },
    updatePrimerSites(primerSites) {
      if (state.destroyed || state.primerSites === primerSites) return;
      state.primerSites = primerSites;
      render();
    },
    previewRotation(rotationDeg, previewOptions = {}) {
      if (state.destroyed) return;
      const next = normalizeCircularRotationDeg(rotationDeg);
      if (!state.svg || !state.layout) {
        commitRotation(next);
        return;
      }
      // A slider frame rotates the drawn map as one SVG group: no layout, no
      // label solve, no rebuild. Labels are solved once the gesture settles.
      state.previewRotationDeg = next;
      invalidateWorkbenchCircularCullGeometry(state.svg);
      applyWorkbenchCircularRotationPreview(state.svg, state.layout.geometry, next - state.rotationDeg);
      clearScheduledRotationCommit();
      if (previewOptions.settle === false) return;
      state.rotationCommitTimer = setTimeout(() => {
        state.rotationCommitTimer = null;
        if (state.previewRotationDeg !== null) render();
      }, LABEL_RECOMPUTE_SETTLE_MS);
    },
    updateRotation(rotationDeg) {
      commitRotation(rotationDeg);
    },
    refreshControlCollisions() {
      if (state.svg) cullWorkbenchCircularControlCollisions(mapHost, state.svg, { remeasure: true, layout: state.layout ?? undefined });
    },
    syncToContainerSize() {
      if (state.destroyed || !mapHost.isConnected) return;
      const rect = mapHost.getBoundingClientRect();
      const width = rect.width > 0 ? rect.width : mapHost.clientWidth;
      const height = rect.height > 0 ? rect.height : mapHost.clientHeight;
      if (!(width > 0 && height > 0)) return;
      hostHasBox = true;
      observedWidth = width;
      observedHeight = height;
      deferredResizePending = false;
      clearScheduledResizeRecompute();
      if (state.stale) {
        if (!hostIsShown()) return;
        state.hostWidthPx = width;
        state.hostHeightPx = height;
        state.layoutSize = layoutSizeForHost(width, height);
        mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(state.layoutSize);
        render(true);
        return;
      }
      flushPendingInkRefresh();
      if (mode !== "full") return;
      state.affordances?.invalidateGeometry();
      if (state.svg) invalidateWorkbenchCircularCullGeometry(state.svg);
      const { changed, nextSize } = evaluateHostResize(width, height);
      if (!changed) return;
      state.layoutSize = nextSize;
      state.hostWidthPx = width;
      state.hostHeightPx = height;
      mapHost.dataset.molbioWorkbenchCircularLayoutSize = String(nextSize);
      render(true);
    },
    flushPendingInkRefresh,
    getViewport() {
      return { ...state.viewport };
    },
    destroy() {
      state.destroyed = true;
      deferredResizePending = false;
      clearScheduledLabelRecompute();
      clearScheduledResizeRecompute();
      clearScheduledRotationCommit();
      if (workspaceResizeTarget) {
        workspaceResizeTarget.removeEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
        workspaceResizeTarget = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      cullObserver?.disconnect();
      cullObserver = null;
      fontObserver?.disconnect();
      ownerDocument.fonts?.removeEventListener?.("loadingdone", invalidateFeatureLabelWidths);
      ownerDocument.fonts?.removeEventListener?.("loadingerror", invalidateFeatureLabelWidths);
      revealObserver?.disconnect();
      revealObserver = null;
      state.affordances?.dispose();
      state.affordances = null;
      disposeRenderedPlasmid(mapHost);
      wrap.remove();
      state.svg = null;
      state.layout = null;
    },
  };
}

function normalizeCircularRotationDeg(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

const ROTATION_PREVIEW_GROUP_CLASS = "molbio-molecular-workbench-circular-rotation-preview";

/**
 * Rotate the drawn map by `deltaDeg` about the ring centre as one SVG group.
 * The first preview frame moves the drawn children into that group once; the
 * centre name and length stay outside it so they remain upright. An SVG
 * transform, unlike a CSS transform on the <svg>, adds no scrollable overflow
 * to the pane. The next render replaces the whole SVG.
 */
function applyWorkbenchCircularRotationPreview(
  svg: SVGSVGElement,
  center: { cx: number; cy: number },
  deltaDeg: number,
): void {
  let group = Array.from(svg.children)
    .find((child) => child.classList.contains(ROTATION_PREVIEW_GROUP_CLASS));
  const delta = ((((deltaDeg % 360) + 540) % 360) - 180);
  if (Math.abs(delta) < 0.001) {
    group?.removeAttribute("transform");
    return;
  }
  if (!group) {
    const drawn = Array.from(svg.children).filter((child) => {
      const tag = child.tagName.toLowerCase();
      return tag !== "defs" && tag !== "desc" && tag !== "title" && tag !== "style"
        && !child.matches(".molbio-center-name, .molbio-center-length");
    });
    if (drawn.length === 0) return;
    group = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "g");
    group.setAttribute("class", ROTATION_PREVIEW_GROUP_CLASS);
    svg.insertBefore(group, drawn[0]);
    for (const child of drawn) group.appendChild(child);
  }
  group.setAttribute("transform", `rotate(${delta.toFixed(2)} ${center.cx} ${center.cy})`);
}

function cloneEnzymeList<T extends Enzyme | string>(enzymes: readonly T[] | undefined): readonly T[] | undefined {
  return enzymes ? [...enzymes] : undefined;
}

function restrictionOverlayKey(
  enzymes: readonly (Enzyme | string)[] | undefined,
  highlights: readonly (Enzyme | string)[] | undefined,
  sites: RestrictionSite[] | undefined,
): string {
  return JSON.stringify([enzymes, highlights, sites && compactRestrictionSites(sites)]);
}

type WorkbenchCircularFocus =
  | { kind: "svg" }
  | { kind: "feature"; id: string }
  | { kind: "restriction"; id: string }
  | { kind: "primer"; id: string }
  | { kind: "more"; ids: string }
  | { kind: "control"; action: string }
  | { kind: "disclosure"; list: boolean }
  | null;

function captureWorkbenchCircularFocus(host: HTMLElement, svg: SVGSVGElement | null): WorkbenchCircularFocus {
  if (!svg) return null;
  const active = host.ownerDocument?.activeElement;
  const ElementCtor = host.ownerDocument.defaultView?.Element ?? Element;
  // The hidden-names note and its list sit beside the map: a redraw that hides them hands focus on.
  if (active instanceof ElementCtor && host.parentElement?.contains(active)
    && active.closest(".molbio-circular-hidden-label-count, .molbio-circular-hidden-label-details")) {
    return { kind: "disclosure", list: !!active.closest(".molbio-circular-hidden-label-details") };
  }
  if (!(active instanceof ElementCtor) || !host.contains(active)) return null;
  const controlAction = active.closest<HTMLElement>("[data-map-navigation-action]")?.dataset.mapNavigationAction;
  if (controlAction) return { kind: "control", action: controlAction };
  if (!svg.contains(active)) return null;
  if (active === svg) return { kind: "svg" };

  const featureId = active.closest<SVGElement>("[data-workbench-feature-id]")?.dataset.workbenchFeatureId;
  if (featureId) return { kind: "feature", id: featureId };

  const restrictionEl = active.closest<SVGElement>("[data-restrict-id]");
  if (restrictionEl && !restrictionEl.classList.contains("molbio-enzyme-label-leader")) {
    const id = restrictionEl.getAttribute("data-restrict-id");
    if (id) return { kind: "restriction", id };
  }

  const primerId = active.closest<SVGElement>("path.molbio-map-primer-arrow[data-primer-id]")?.getAttribute("data-primer-id");
  if (primerId) return { kind: "primer", id: primerId };

  // A "+N" line is found again by the cuts it holds.
  const moreIds = active.closest<SVGElement>("text.molbio-cut-name-more")?.getAttribute("data-restriction-overflow-ids");
  if (moreIds) return { kind: "more", ids: moreIds };

  return null;
}

function restoreWorkbenchCircularFocus(
  host: HTMLElement,
  svg: SVGSVGElement,
  focus: WorkbenchCircularFocus,
): void {
  if (!focus) return;
  let target =
    focus.kind === "svg"
      ? svg
      : focus.kind === "disclosure"
        // The note or list keeps focus while it is shown; else as from a lost "+N" line.
        ? (() => {
          const own = host.parentElement?.querySelector<HTMLElement>(focus.list ? ".molbio-circular-hidden-label-details" : ".molbio-circular-hidden-label-count");
          return own && !own.hidden ? own : workbenchCircularMoreFocusFallback(host, svg);
        })()
      : focus.kind === "control"
        ? host.querySelector<HTMLElement>(`[data-map-navigation-action="${cssEscape(focus.action)}"]`)
      : focus.kind === "feature"
        ? svg.querySelector<SVGElement>(`[data-workbench-feature-id="${cssEscape(focus.id)}"][role="button"]`)
      : focus.kind === "primer"
        ? svg.querySelector<SVGElement>(`path.molbio-map-primer-arrow[data-primer-id="${cssEscape(focus.id)}"][role="button"]`)
      : focus.kind === "more"
        // The cull has already run on the new drawing: a line it hid cannot take focus.
        ? svg.querySelector<SVGElement>(`text.molbio-cut-name-more[data-restriction-overflow-ids="${cssEscape(focus.ids)}"]:not(.is-culled-by-control)`)
        : svg.querySelector<SVGElement>(
          `text.molbio-enzyme-label[data-restrict-id="${cssEscape(focus.id)}"][role="button"], path.molbio-restrict-site[data-restrict-id="${cssEscape(focus.id)}"][role="button"]`,
        );
  // Re-rendering at a zoom bound replaces the focused zoom button with a
  // disabled copy, which cannot receive focus. Keep keyboard focus inside the
  // navigation group by moving it to the only control that reverses that bound.
  const HTMLButtonElementCtor = host.ownerDocument.defaultView?.HTMLButtonElement ?? HTMLButtonElement;
  if (focus.kind === "control" && target instanceof HTMLButtonElementCtor && target.disabled) {
    const fallbackAction = focus.action === "zoom-in"
      ? "zoom-out"
      : focus.action === "zoom-out"
        ? "zoom-in"
        : "reset";
    target = host.querySelector<HTMLElement>(
      `[data-map-navigation-action="${cssEscape(fallbackAction)}"]:not(:disabled)`,
    );
  }
  // A "+N" line the new drawing no longer has or hides: where a pan sends it.
  if (!target && focus.kind === "more") target = workbenchCircularMoreFocusFallback(host, svg);
  target?.focus({ preventScroll: true });
}

/**
 * Where focus goes from a "+N" line that is gone or hidden: the note if it is
 * shown, else the open list (so Escape still closes it), else the map.
 */
function workbenchCircularMoreFocusFallback(host: HTMLElement, svg: SVGSVGElement): HTMLElement | SVGElement {
  const notice = host.parentElement?.querySelector<HTMLElement>(".molbio-circular-hidden-label-count");
  const details = host.parentElement?.querySelector<HTMLElement>(".molbio-circular-hidden-label-details");
  return notice && !notice.hidden ? notice : details && !details.hidden ? details : svg;
}

export const workbenchCircularFeatureId = featureDisplayKey;

function* wireWorkbenchCircularAffordances(
  svg: SVGSVGElement,
  layout: LayoutResult,
  state: MutableWorkbenchCircularState,
  options: WorkbenchCircularMapOptions,
): Generator<void, WorkbenchCircularAffordances> {
  const ElementCtor = svg.ownerDocument.defaultView?.Element ?? Element;
  const card = svg.ownerDocument.createElement("div");
  card.className = "molbio-map-feature-hover-card";
  card.setAttribute("role", "tooltip");
  card.hidden = true;
  const cardName = svg.ownerDocument.createElement("strong");
  const cardDetail = svg.ownerDocument.createElement("span");
  card.append(cardName, cardDetail);
  svg.parentElement?.appendChild(card);
  let cardFeatureId: string | null = null;
  // The card's host box is read once when a hover starts and again only after
  // a scroll or resize moves it; mousemoves then write the position at most
  // once per animation frame. Reading the box on every mousemove would force a
  // layout per pointer event.
  const view = svg.ownerDocument.defaultView;
  let cardHostRect: DOMRect | null = null;
  let cardPointer: { clientX: number; clientY: number } | null = null;
  let cardFrame: number | null = null;
  const invalidateCardHostRect = () => {
    cardHostRect = null;
  };
  const placeFeatureCard = () => {
    const host = svg.parentElement;
    if (!cardPointer || !host || card.hidden) return;
    cardHostRect ??= host.getBoundingClientRect();
    const rect = cardHostRect;
    card.style.left = `${Math.min(Math.max(8, cardPointer.clientX - rect.left + 12), Math.max(8, rect.width - 210))}px`;
    card.style.top = `${Math.min(Math.max(8, cardPointer.clientY - rect.top + 12), Math.max(8, rect.height - 64))}px`;
  };
  const cancelCardFrame = () => {
    if (cardFrame === null) return;
    view?.cancelAnimationFrame(cardFrame);
    cardFrame = null;
  };
  const moveFeatureCard = (clientX: number, clientY: number) => {
    cardPointer = { clientX, clientY };
    if (cardFrame !== null) return;
    if (!view?.requestAnimationFrame) {
      placeFeatureCard();
      return;
    }
    cardFrame = view.requestAnimationFrame(() => {
      cardFrame = null;
      placeFeatureCard();
    });
  };
  const hideFeatureCard = () => {
    cancelCardFrame();
    card.hidden = true;
    cardFeatureId = null;
    cardPointer = null;
  };
  const showFeatureCard = (featureId: string, clientX: number, clientY: number) => {
    const rendered = featureByWorkbenchId.get(featureId);
    if (!rendered) return;
    const host = svg.parentElement;
    // Read the host rect before mutating card contents or visibility so
    // starting a hover never forces a write-then-read layout.
    if (host && (card.hidden || cardHostRect === null)) {
      cardHostRect = host.getBoundingClientRect();
    }
    if (cardFeatureId !== featureId) {
      const feature = rendered.source;
      cardName.textContent = feature.name || "Unnamed feature";
      cardDetail.textContent = `${formatFeatureTypeLabel(feature.type)} · ${feature.start.toLocaleString()}..${feature.end.toLocaleString()}`;
      cardFeatureId = featureId;
    }
    card.hidden = false;
    cancelCardFrame();
    cardPointer = { clientX, clientY };
    placeFeatureCard();
  };
  const featureByWorkbenchId = new Map<string, RenderedFeature>();
  const elementsByFeatureId = new Map<string, SVGElement[]>();
  svg.querySelectorAll<SVGElement>("[data-feature-id]").forEach((el) => {
    const id = el.getAttribute("data-feature-id")!;
    const elements = elementsByFeatureId.get(id) ?? [];
    elements.push(el);
    elementsByFeatureId.set(id, elements);
  });
  for (const rendered of layout.features) {
    yield;
    const workbenchId = workbenchCircularFeatureId(rendered.source, rendered.yamlIndex, layout.plasmid.features);
    featureByWorkbenchId.set(workbenchId, rendered);
    const featureEls = elementsByFeatureId.get(rendered.id) ?? [];
    const keyboardTarget =
      featureEls.find((el) => el.matches("text.molbio-label"))
      ?? featureEls.find((el) => el.matches("path.molbio-feature, circle.molbio-feature-glyph, path.molbio-feature-glyph"))
      ?? null;
    featureEls.forEach((el) => {
      el.dataset.workbenchFeatureId = workbenchId;
      el.dataset.workbenchFeatureLabel = rendered.tooltip;
      const groupId = multipartPartRecordId(rendered.source);
      if (groupId) { el.removeAttribute("data-feature-key"); el.removeAttribute("data-yaml-index"); el.dataset.multipartId = groupId; el.dataset.readOnly = "true"; }
      if (el !== keyboardTarget || el.classList.contains("molbio-feature-hit-area") || el.classList.contains("molbio-label-leader")) {
        el.setAttribute("aria-hidden", "true");
        el.setAttribute("focusable", "false");
        el.removeAttribute("role");
        el.removeAttribute("tabindex");
        clearSvgAccessibleLabel(el);
        el.removeAttribute("aria-pressed");
        return;
      }
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.removeAttribute("aria-hidden");
      el.setAttribute("focusable", "true");
      setSvgAccessibleLabel(el, rendered.tooltip, svg);
      el.setAttribute("aria-pressed", String(workbenchId === state.selectedFeatureId));
      el.setAttribute("aria-selected", String(workbenchId === state.selectedFeatureId));
    });
  }

  const restrictionById = new Map<string, RenderedRestrictionSite>();
  for (const site of layout.restrictionSites) {
    restrictionById.set(site.id, site);
  }
  let wiredSites = 0;
  for (const el of Array.from(svg
    .querySelectorAll<SVGElement>("path.molbio-restrict-site[data-restrict-id], text.molbio-enzyme-label[data-restrict-id]"))) {
    const restrictId = el.getAttribute("data-restrict-id");
    const restriction = restrictId ? restrictionById.get(restrictId) : null;
    if (restriction) el.dataset.restrictLabel = restriction.tooltip;
    if (++wiredSites % 32 === 0) yield;
  }
  yield* syncWorkbenchCircularRestrictionKeyboardTargetSteps(svg);

  const featureFromTarget = (target: EventTarget | null): string | null => {
    if (!(target instanceof ElementCtor)) return null;
    return target.closest<SVGElement>("[data-workbench-feature-id]")?.dataset.workbenchFeatureId ?? null;
  };
  const restrictionFromTarget = (target: EventTarget | null): RenderedRestrictionSite | null => {
    if (!(target instanceof ElementCtor)) return null;
    const el = target.closest<SVGElement>("[data-restrict-id]");
    if (!el || el.classList.contains("molbio-enzyme-label-leader")) return null;
    const id = el.getAttribute("data-restrict-id");
    return id ? restrictionById.get(id) ?? null : null;
  };
  // A "background" click is the bare SVG OR any non-interactive map decoration
  // that sits in the visually-empty middle/ring (center label, ruler ring, ticks,
  // cardinal labels), so clicking the empty middle deselects. Feature/restriction
  // clicks have already returned above; a post-pan phantom click is suppressed at
  // document capture (render.ts pan guard), so this stays safe for pan-then-click.
  const isBackgroundTarget = (target: EventTarget | null): boolean => {
    if (target === svg) return true;
    if (!(target instanceof ElementCtor)) return false;
    return target.closest(
      ".molbio-center-name, .molbio-center-length, .molbio-ruler-ring, .molbio-tick, .molbio-tick-label, .molbio-tick-cardinal",
    ) !== null;
  };

  svg.addEventListener("click", (event) => {
    const featureId = featureFromTarget(event.target);
    if (featureId && featureByWorkbenchId.has(featureId)) {
      event.stopPropagation();
      const groupId = multipartPartRecordId(featureByWorkbenchId.get(featureId)!.source);
      if (groupId) options.onInspectMultipart?.(groupId);
      else options.onSelectFeature?.(featureId);
      return;
    }

    const restriction = restrictionFromTarget(event.target);
    if (restriction) {
      event.stopPropagation();
      options.onSelectRange?.(rangeForRestrictionSite(restriction));
      return;
    }

    if (isBackgroundTarget(event.target) && (state.selectedFeatureId !== null || state.selectedRange !== null)) {
      options.onClearSelection?.();
    }
  });

  // Capture feature/site navigation before the SVG's generic map-navigation
  // listener handles Arrow keys as pan commands. When focus is on an
  // annotation, arrows move between annotations; when focus is on the map
  // itself, its existing keyboard pan behavior remains unchanged.
  svg.addEventListener("keydown", (event) => {
    const navigationFeatureId = featureFromTarget(event.target);
    if (
      navigationFeatureId
      && featureByWorkbenchId.has(navigationFeatureId)
      && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
    ) {
      const targets = Array.from(svg.querySelectorAll<SVGElement>(
        '[data-workbench-feature-id][role="button"]',
      ));
      const current = event.target instanceof ElementCtor
        ? event.target.closest<SVGElement>('[data-workbench-feature-id][role="button"]')
        : null;
      const currentIndex = current ? targets.indexOf(current) : -1;
      let nextIndex = 0;
      if (event.key === "End") {
        nextIndex = Math.max(0, targets.length - 1);
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (Math.max(0, currentIndex) - 1 + targets.length) % targets.length;
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (Math.max(0, currentIndex) + 1) % targets.length;
      }
      const next = targets[nextIndex];
      if (next) {
        targets.forEach((target) => target.setAttribute("tabindex", "-1"));
        next.setAttribute("tabindex", "0");
        next.focus({ preventScroll: true });
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const restriction = restrictionFromTarget(event.target);
    if (
      restriction
      && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
    ) {
      const targets = Array.from(svg.querySelectorAll<SVGElement>(
        'path.molbio-restrict-site[role="button"], text.molbio-enzyme-label[role="button"]',
      ));
      const current = (event.target instanceof ElementCtor
        ? event.target.closest<SVGElement>('[data-restrict-id][role="button"]')
        : null);
      const currentIndex = current ? targets.indexOf(current) : -1;
      let nextIndex = 0;
      if (event.key === "End") {
        nextIndex = Math.max(0, targets.length - 1);
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (Math.max(0, currentIndex) - 1 + targets.length) % targets.length;
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (Math.max(0, currentIndex) + 1) % targets.length;
      }
      const next = targets[nextIndex];
      if (next) {
        targets.forEach((target) => target.setAttribute("tabindex", "-1"));
        next.setAttribute("tabindex", "0");
        next.focus({ preventScroll: true });
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    const featureId = featureFromTarget(event.target);
    if (featureId && featureByWorkbenchId.has(featureId)) {
      event.preventDefault();
      event.stopPropagation();
      const groupId = multipartPartRecordId(featureByWorkbenchId.get(featureId)!.source);
      if (groupId) options.onInspectMultipart?.(groupId);
      else options.onSelectFeature?.(featureId);
      return;
    }
    const selectedRestriction = restrictionFromTarget(event.target);
    if (selectedRestriction) {
      event.preventDefault();
      event.stopPropagation();
      options.onSelectRange?.(rangeForRestrictionSite(selectedRestriction));
    }
  }, true);

  svg.addEventListener("mouseover", (event) => {
    const featureId = featureFromTarget(event.target);
    const previousFeatureId = featureFromTarget(event.relatedTarget);
    if (featureId && featureId !== previousFeatureId && featureByWorkbenchId.has(featureId)) {
      options.onFeatureHover?.(featureId);
      showFeatureCard(featureId, event.clientX, event.clientY);
      return;
    }
    const restriction = restrictionFromTarget(event.target);
    const previousRestriction = restrictionFromTarget(event.relatedTarget);
    if (restriction && restriction.id !== previousRestriction?.id) {
      setWorkbenchCircularRestrictionHover(svg, state, restriction.id);
      options.onRestrictionHover?.(rangeForRestrictionSite(restriction));
    }
  });

  svg.addEventListener("mouseout", (event) => {
    const nextFeatureId = featureFromTarget(event.relatedTarget);
    const featureId = featureFromTarget(event.target);
    if (featureId && featureId !== nextFeatureId) {
      options.onFeatureHover?.(null);
      hideFeatureCard();
    }
    const nextRestriction = restrictionFromTarget(event.relatedTarget);
    const restriction = restrictionFromTarget(event.target);
    if (restriction && restriction.id !== nextRestriction?.id) {
      setWorkbenchCircularRestrictionHover(svg, state, null);
      options.onRestrictionHover?.(null);
    }
  });

  svg.addEventListener("mousemove", (event) => {
    const featureId = featureFromTarget(event.target);
    if (!featureId || card.hidden) return;
    if (featureId !== cardFeatureId) showFeatureCard(featureId, event.clientX, event.clientY);
    else moveFeatureCard(event.clientX, event.clientY);
  });

  svg.addEventListener("contextmenu", () => {
    cancelCardFrame();
    card.hidden = true;
  });

  svg.addEventListener("focusin", (event) => {
    const restriction = restrictionFromTarget(event.target);
    if (!restriction) return;
    setWorkbenchCircularRestrictionHover(svg, state, restriction.id);
    options.onRestrictionHover?.(rangeForRestrictionSite(restriction));
  });

  svg.addEventListener("focusout", (event) => {
    const nextRestriction = restrictionFromTarget(event.relatedTarget);
    const restriction = restrictionFromTarget(event.target);
    if (restriction && restriction.id !== nextRestriction?.id) {
      setWorkbenchCircularRestrictionHover(svg, state, null);
      options.onRestrictionHover?.(null);
    }
  });

  // No document listeners until the generator completes: a superseding close
  // can discard a partially wired SVG without leaving a listener behind.
  svg.ownerDocument.addEventListener("scroll", invalidateCardHostRect, { capture: true, passive: true });
  view?.addEventListener("resize", invalidateCardHostRect);
  return {
    invalidateGeometry: invalidateCardHostRect,
    dispose() {
      cancelCardFrame();
      svg.ownerDocument.removeEventListener("scroll", invalidateCardHostRect, { capture: true });
      view?.removeEventListener("resize", invalidateCardHostRect);
    },
  };
}

const restrictionKeyboardLabels = new WeakMap<SVGElement, string>();

function* syncWorkbenchCircularRestrictionKeyboardTargetSteps(svg: SVGSVGElement): Generator<void> {
  const ElementCtor = svg.ownerDocument.defaultView?.Element ?? Element;
  const candidatesById = new Map<string, { labels: SVGElement[]; paths: SVGElement[] }>();
  const candidates = svg.querySelectorAll<SVGElement>(
    "path.molbio-restrict-site[data-restrict-id], text.molbio-enzyme-label[data-restrict-id]",
  );
  candidates.forEach((candidate) => {
    const id = candidate.getAttribute("data-restrict-id");
    if (!id) return;
    const group = candidatesById.get(id) ?? { labels: [], paths: [] };
    if (candidate.tagName.toLowerCase() === "text") group.labels.push(candidate);
    else group.paths.push(candidate);
    candidatesById.set(id, group);
  });

  const active = svg.ownerDocument.activeElement;
  const activeRestrictionId = active instanceof ElementCtor
    ? active.closest<SVGElement>("[data-restrict-id]")?.dataset.restrictId ?? null
    : null;
  const priorRovingTarget = Array.from(candidates)
    .find((candidate) => candidate.getAttribute("tabindex") === "0");
  const priorRovingRestrictionId = priorRovingTarget?.dataset.restrictId ?? null;
  const keyboardTargets: SVGElement[] = [];
  for (const group of candidatesById.values()) {
    yield;
    const visibleLabel = group.labels.find((label) => !label.classList.contains("is-culled-by-control"));
    const keyboardTarget = visibleLabel ?? group.paths[0] ?? null;
    const groupCandidates = [...group.labels, ...group.paths];
    for (const candidate of groupCandidates) {
      if (candidate === keyboardTarget) {
        const selected = candidate.classList.contains("is-selected");
        candidate.removeAttribute("aria-hidden");
        candidate.setAttribute("role", "button");
        candidate.setAttribute("tabindex", "-1");
        candidate.setAttribute("focusable", "true");
        const label = candidate.dataset.restrictLabel ?? "Restriction site";
        if (restrictionKeyboardLabels.get(candidate) !== label || !candidate.hasAttribute("aria-labelledby")) {
          setSvgAccessibleLabel(candidate, candidate.dataset.restrictLabel ?? "Restriction site", svg);
          restrictionKeyboardLabels.set(candidate, label);
        }
        candidate.setAttribute("aria-pressed", String(selected));
        candidate.setAttribute("aria-selected", String(selected));
        keyboardTargets.push(candidate);
      } else {
        candidate.setAttribute("aria-hidden", "true");
        candidate.setAttribute("focusable", "false");
        candidate.removeAttribute("role");
        candidate.removeAttribute("tabindex");
        clearSvgAccessibleLabel(candidate);
        candidate.removeAttribute("aria-pressed");
        candidate.removeAttribute("aria-selected");
      }
    }
    if (
      keyboardTarget
      && active instanceof ElementCtor
      && groupCandidates.includes(active as SVGElement)
      && active !== keyboardTarget
    ) {
      keyboardTarget.focus({ preventScroll: true });
    }
  }
  const rovingRestrictionId = activeRestrictionId ?? priorRovingRestrictionId;
  const rovingTarget = keyboardTargets.find(
    (candidate) => candidate.dataset.restrictId === rovingRestrictionId,
  ) ?? keyboardTargets[0] ?? null;
  keyboardTargets.forEach((candidate, index) => {
    candidate.setAttribute("tabindex", candidate === rovingTarget ? "0" : "-1");
    candidate.setAttribute("aria-posinset", String(index + 1));
    candidate.setAttribute("aria-setsize", String(keyboardTargets.length));
  });
}

function applyWorkbenchCircularSelection(
  svg: SVGSVGElement,
  layout: LayoutResult,
  state: MutableWorkbenchCircularState,
  previousFeatureId?: string | null,
  skipInlineMapInk = false,
): void {
  const selectedFeatureId = state.selectedFeatureId;
  const hasFeatureSelection = selectedFeatureId !== null;
  // Pre-warm cached text boxes before mutating feature selection classes so
  // drawing the range wedge never triggers a write-then-read forced layout.
  const selectedRestrictId = hasFeatureSelection ? null : restrictionIdForSelectedRange(layout, state.selectedRange);
  if (state.selectedRange && !selectedRestrictId && layout.plasmid.length > 0) {
    wedgeTextBoxes(svg, layout.geometry.cx, layout.geometry.cy, layout.geometry.ringOuter + 12);
  }
  // Once the map is in feature-selection mode every other glyph is already
  // dimmed. A second feature selection only changes the old and new glyphs.
  if (previousFeatureId && selectedFeatureId) {
    if (previousFeatureId === selectedFeatureId) return;
    for (const id of [previousFeatureId, selectedFeatureId]) {
      svg.querySelectorAll<SVGElement>(`[data-workbench-feature-id="${cssEscape(id)}"]`).forEach((el) => {
        const selected = id === selectedFeatureId;
        el.classList.toggle("is-selected", selected);
        el.classList.toggle("is-dimmed", !selected);
        if (el.getAttribute("role") === "button") {
          el.setAttribute("aria-pressed", String(selected));
          el.setAttribute("aria-selected", String(selected));
        }
      });
    }
    redrawWorkbenchCircularSelectionOverlay(svg, layout, state, null);
    if (!skipInlineMapInk) applyInlineMapInk(svg);
    return;
  }
  svg.querySelectorAll<SVGElement>("[data-workbench-feature-id]").forEach((el) => {
    const selected = selectedFeatureId !== null && el.dataset.workbenchFeatureId === selectedFeatureId;
    el.classList.toggle("is-selected", selected);
    el.classList.toggle("is-dimmed", hasFeatureSelection && !selected);
    if (el.getAttribute("role") === "button") {
      el.setAttribute("aria-pressed", String(selected));
      el.setAttribute("aria-selected", String(selected));
    }
  });

  svg
    .querySelectorAll<SVGElement>("path.molbio-restrict-site[data-restrict-id], path.molbio-restrict-cut-span[data-restrict-decoration-id], path.molbio-restrict-bottom-cut[data-restrict-decoration-id], text.molbio-enzyme-label[data-restrict-id], path.molbio-enzyme-label-leader[data-restrict-id]")
    .forEach((el) => {
      const selected = selectedRestrictId !== null && circularRestrictionElementMatchesId(el, selectedRestrictId);
      const isCutDetail = el.classList.contains("molbio-restrict-cut-span")
        || el.classList.contains("molbio-restrict-bottom-cut");
      el.classList.toggle("is-selected", selected);
      if (isCutDetail) {
        el.classList.remove("is-highlighted");
      } else {
        el.classList.toggle("is-highlighted", selected);
      }
      if (el.getAttribute("role") === "button") {
        el.setAttribute("aria-pressed", String(selected));
        el.setAttribute("aria-selected", String(selected));
      }
    });

  svg.querySelectorAll(".molbio-molecular-workbench-circular-feature-selection-overlay").forEach((el) => el.remove());

  redrawWorkbenchCircularSelectionOverlay(svg, layout, state, selectedRestrictId);
  if (!skipInlineMapInk) applyInlineMapInk(svg);
}

/** A selected feature or range shows as the light wedge over its span; a selected cut as its tick. */
function redrawWorkbenchCircularSelectionOverlay(
  svg: SVGSVGElement,
  layout: LayoutResult,
  state: MutableWorkbenchCircularState,
  selectedRestrictId: string | null,
): void {
  const range = state.selectedFeatureId !== null
    ? selectedFeatureSpan(layout, state.selectedFeatureId)
    : state.selectedRange;
  const cutSite = range && selectedRestrictId
    ? layout.restrictionSites.find((candidate) => candidate.id === selectedRestrictId && !candidate.digestUnavailableReason)
    : undefined;
  // Build the wedge (which reads label text boxes) before removing old overlays
  // so no selection update triggers a write-then-read forced layout.
  const nextWedge = range && !cutSite && Number.isFinite(layout.plasmid.length) && layout.plasmid.length > 0
    ? workbenchRangeWedge(svg, layout, range)
    : null;
  svg.querySelectorAll(".molbio-molecular-workbench-circular-selection-overlay").forEach((el) => el.remove());
  markHaloTextOnWedge(svg, null);
  if (nextWedge) {
    markHaloTextOnWedge(svg, placeRangeWedge(svg, nextWedge));
  } else if (range) {
    renderSelectedRangeOverlay(svg, layout, range, selectedRestrictId);
  }
}

const WEDGE_HALO_TEXT = "text.molbio-tick-label, text.molbio-enzyme-label, text.molbio-map-primer-label";

interface WedgeHaloTextEntry {
  el: SVGTextElement;
  r: number;
  angle: number;
}

interface CachedWedgeHaloText {
  cx: number;
  cy: number;
  entries: WedgeHaloTextEntry[];
  marked: Set<SVGTextElement>;
}

const wedgeHaloTextCache = new WeakMap<SVGSVGElement, CachedWedgeHaloText>();

function cacheWedgeHaloTextGeometry(
  svg: SVGSVGElement,
  cx: number,
  cy: number,
): CachedWedgeHaloText | null {
  const texts = Array.from(svg.querySelectorAll<SVGTextElement>(WEDGE_HALO_TEXT));
  const rawLabelScale = Number.parseFloat(svg.style.getPropertyValue("--molbio-circular-label-scale"));
  const u = Number.isFinite(rawLabelScale) && rawLabelScale > 0 ? rawLabelScale : 1;
  const entries: WedgeHaloTextEntry[] = [];
  for (const text of texts) {
    const rawX = Number.parseFloat(text.getAttribute("x") ?? "");
    const rawY = Number.parseFloat(text.getAttribute("y") ?? "");
    let x: number;
    let y: number;
    if (Number.isFinite(rawX) && Number.isFinite(rawY)) {
      const length = (text.textContent ?? "").trim().length;
      if (length === 0) continue;
      const estimatedWidth = length * 6.5 * u;
      const estimatedHeight = 12 * u;
      const anchor = text.getAttribute("text-anchor");
      const baseline = text.getAttribute("dominant-baseline");
      x = anchor === "start" ? rawX + estimatedWidth / 2 : anchor === "end" ? rawX - estimatedWidth / 2 : rawX;
      y = baseline === "hanging" ? rawY + estimatedHeight / 2 : baseline === "auto" ? rawY - estimatedHeight / 2 : rawY;
    } else {
      let box: DOMRect;
      try { box = text.getBBox(); } catch { continue; }
      if (!(box.width > 0 && box.height > 0)) continue;
      x = box.x + box.width / 2;
      y = box.y + box.height / 2;
    }
    entries.push({
      el: text,
      r: Math.hypot(x - cx, y - cy),
      angle: Math.atan2(y - cy, x - cx),
    });
  }
  if (entries.length === 0 && texts.length > 0) return null;
  const cached: CachedWedgeHaloText = { cx, cy, entries, marked: new Set() };
  wedgeHaloTextCache.set(svg, cached);
  return cached;
}

/**
 * Ruler numbers, cut names and primer names keep a halo in the page's colour.
 * On the selection wedge that halo would cut a pale hole in the fill, so the
 * ones on the wedge showing now take its tint instead; `null` clears them.
 */
function markHaloTextOnWedge(svg: SVGSVGElement, group: Element | null): void {
  const existing = wedgeHaloTextCache.get(svg);
  if (existing) {
    if (existing.marked.size > 0) {
      for (const el of existing.marked) el.classList.remove("is-on-selection");
      existing.marked.clear();
    }
  } else {
    svg.querySelectorAll(".is-on-selection").forEach((el) => el.classList.remove("is-on-selection"));
  }
  const wedge = group instanceof SVGElement && group.dataset.wedge ? JSON.parse(group.dataset.wedge) as {
    cx: number; cy: number; hub: number; rim: number; spans: Array<{ start: number; end: number }>;
  } : null;
  if (!wedge) return;
  const cached = existing && existing.cx === wedge.cx && existing.cy === wedge.cy
    ? existing
    : cacheWedgeHaloTextGeometry(svg, wedge.cx, wedge.cy);
  if (!cached) return;
  const turn = Math.PI * 2;
  for (const { el, r, angle } of cached.entries) {
    if (r < wedge.hub || r > wedge.rim) continue;
    if (wedge.spans.some(({ start, end }) => (((angle - start) % turn) + turn) % turn <= end - start)) {
      el.classList.add("is-on-selection");
      cached.marked.add(el);
    }
  }
}

function setWorkbenchCircularRestrictionHover(
  svg: SVGSVGElement,
  state: MutableWorkbenchCircularState,
  restrictId: string | null,
): void {
  if (state.hoveredRestrictId === restrictId) return;
  state.hoveredRestrictId = restrictId;
  applyWorkbenchCircularRestrictionHover(svg, restrictId);
}

function applyWorkbenchCircularRestrictionHover(svg: SVGSVGElement, restrictId: string | null): void {
  svg
    .querySelectorAll<SVGElement>(
      "path.molbio-restrict-site[data-restrict-id], path.molbio-restrict-cut-span[data-restrict-decoration-id], path.molbio-restrict-bottom-cut[data-restrict-decoration-id], text.molbio-enzyme-label[data-restrict-id], path.molbio-enzyme-label-leader[data-restrict-id]",
    )
    .forEach((el) => {
      el.classList.toggle("is-hovered", restrictId !== null && circularRestrictionElementMatchesId(el, restrictId));
    });
}

function* applyWorkbenchCircularRestrictionOverlayHighlights(
  svg: SVGSVGElement,
  layout: LayoutResult,
  enzymes: readonly (Enzyme | string)[] | undefined,
): Generator<void> {
  const names = new Set(
    (enzymes ?? [])
      .map((item) => typeof item === "string" ? item : item.name)
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  const highlightedIds = new Set(
    layout.restrictionSites
      .filter((site) => names.has(site.enzyme.toLowerCase()))
      .map((site) => site.id),
  );

  let highlightedSites = 0;
  for (const el of Array.from(svg
    .querySelectorAll<SVGElement>("path.molbio-restrict-site[data-restrict-id], path.molbio-restrict-cut-span[data-restrict-decoration-id], path.molbio-restrict-bottom-cut[data-restrict-decoration-id], text.molbio-enzyme-label[data-restrict-id], path.molbio-enzyme-label-leader[data-restrict-id]"))) {
    const directId = el.getAttribute("data-restrict-id") ?? el.getAttribute("data-restrict-decoration-id");
    const memberIds = el.getAttribute("data-restrict-member-ids");
    el.classList.toggle(
      "is-overlay-highlighted",
      (directId !== null && highlightedIds.has(directId))
        || (memberIds !== null && memberIds.split(/\s+/).some((id) => highlightedIds.has(id))),
    );
    if (++highlightedSites % 32 === 0) yield;
  }
}

function circularRestrictionElementMatchesId(el: Element, restrictId: string): boolean {
  const directId = el.getAttribute("data-restrict-id") ?? el.getAttribute("data-restrict-decoration-id");
  if (directId === restrictId) return true;
  const memberIds = el.getAttribute("data-restrict-member-ids");
  return memberIds != null && memberIds.split(/\s+/).includes(restrictId);
}

function renderSelectedRangeOverlay(
  svg: SVGSVGElement,
  layout: LayoutResult,
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  restrictId: string | null,
): void {
  const plasmidLength = layout.plasmid.length;
  if (!Number.isFinite(plasmidLength) || plasmidLength <= 0) return;
  // A selected cut is its tick drawn in the selection colour: a line across
  // the backbone that ends where its leader starts, not a band that tints the
  // features beside it.
  const site = layout.restrictionSites.find((candidate) => candidate.id === restrictId && !candidate.digestUnavailableReason);
  if (site) {
    const group = svg.appendChild(selectionOverlayGroup(svg));
    const path = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "molbio-range-band molbio-molecular-workbench-circular-selection-band is-cut");
    path.setAttribute("d", site.pathD);
    group.appendChild(path);
    return;
  }
  markHaloTextOnWedge(svg, placeRangeWedge(svg, workbenchRangeWedge(svg, layout, range)));
}

/**
 * The wedge lies under everything the map draws, its ruler ring included
 * features, names and ruler numbers keep their own colours and paint
 * over its edge lines, which show in the gaps between them.
 */
function placeRangeWedge(svg: SVGSVGElement, group: SVGGElement): SVGGElement {
  const ring = Array.from(svg.children).find((child) => child.classList.contains("molbio-ruler-ring"));
  return svg.insertBefore(group, ring ?? null);
}

function selectionOverlayGroup(svg: SVGSVGElement): SVGGElement {
  const group = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "g");
  group.setAttribute("class", "molbio-molecular-workbench-circular-selection-overlay");
  group.setAttribute("aria-hidden", "true");
  return group;
}

/** A name or number inside the ring, in user units: its box, its distance from the centre, and whether it rides a bar. */
interface WedgeTextBox { x: number; y: number; w: number; h: number; minR: number; maxR: number; center: boolean; onBar: boolean }
const wedgeTextBoxCache = new WeakMap<SVGSVGElement, { key: string; boxes: WedgeTextBox[] }>();

/** Analytic arc boxes along a curved in-band label path, avoiding per-character SVG shaping reads. */
function appendCurvedLabelArcBoxes(
  svg: SVGSVGElement,
  text: SVGTextElement,
  cx: number,
  cy: number,
  rim: number,
  u: number,
  out: WedgeTextBox[],
): boolean {
  const textPath = text.querySelector("textPath");
  const href = textPath?.getAttribute("href") ?? textPath?.getAttribute("xlink:href") ?? "";
  if (!href.startsWith("#")) return false;
  const path = svg.ownerDocument.getElementById(href.slice(1));
  const d = path?.getAttribute("d") ?? "";
  const match = /^M\s*(-?[\d.]+)[,\s]+(-?[\d.]+)\s*A\s*(-?[\d.]+)[,\s]+(-?[\d.]+)\s+(-?[\d.]+)\s+([01])[,\s]+([01])[,\s]+(-?[\d.]+)[,\s]+(-?[\d.]+)\s*$/i.exec(d);
  if (!match) return false;
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const sweep = Number(match[7]);
  const x2 = Number(match[8]);
  const y2 = Number(match[9]);
  const r = Math.hypot(x1 - cx, y1 - cy);
  if (!(r > 0) || !Number.isFinite(r)) return false;
  const a1 = Math.atan2(y1 - cy, x1 - cx);
  const a2 = Math.atan2(y2 - cy, x2 - cx);
  const turn = Math.PI * 2;
  let delta = sweep === 1
    ? ((a2 - a1) % turn + turn) % turn
    : -(((a1 - a2) % turn + turn) % turn);
  if (delta === 0) delta = sweep === 1 ? turn : -turn;
  const fontH = 11 * u;
  const labelLen = (text.textContent ?? "").length;
  if (labelLen === 0) return true;
  const arcSpan = Math.min(Math.abs(delta), (labelLen * 6.5 * u) / r);
  const aMid = a1 + delta / 2;
  const steps = Math.max(1, Math.min(8, Math.ceil((arcSpan * r) / Math.max(fontH, 1))));
  const stepAngle = arcSpan / steps;
  const chord = Math.max(fontH, stepAngle * r);
  const half = Math.max(fontH, chord) / 2;
  for (let i = 0; i < steps; i++) {
    const theta = aMid - arcSpan / 2 + (i + 0.5) * stepAngle;
    const bx = cx + r * Math.cos(theta) - half;
    const by = cy + r * Math.sin(theta) - half;
    const size = half * 2;
    const nx = Math.max(bx, Math.min(cx, bx + size));
    const ny = Math.max(by, Math.min(cy, by + size));
    const minR = Math.hypot(nx - cx, ny - cy);
    if (minR >= rim) continue;
    const maxR = Math.max(
      Math.hypot(bx - cx, by - cy),
      Math.hypot(bx + size - cx, by - cy),
      Math.hypot(bx - cx, by + size - cy),
      Math.hypot(bx + size - cx, by + size - cy),
    );
    out.push({ x: bx, y: by, w: size, h: size, minR, maxR, center: false, onBar: true });
  }
  return true;
}

/** The map's names and numbers inside the wedge's reach. */
function wedgeTextBoxes(svg: SVGSVGElement, cx: number, cy: number, rim: number): WedgeTextBox[] {
  const texts = Array.from(svg.querySelectorAll<SVGTextElement>("text"));
  // Keyed on where the names sit, not only how many there are: names placed again keep their count.
  const key = `${svg.getAttribute("viewBox")}|${texts.map((text) => `${text.getAttribute("x")},${text.getAttribute("y")},${text.textContent?.length ?? 0}`).join(";")}`;
  const cached = wedgeTextBoxCache.get(svg);
  if (cached?.key === key) return cached.boxes;
  // A map drawn while hidden measures every name as empty: measure it, but keep nothing until it is shown.
  const rendered = typeof svg.getClientRects !== "function" || svg.getClientRects().length > 0;
  const rawLabelScale = Number.parseFloat(svg.style.getPropertyValue("--molbio-circular-label-scale"));
  const labelScale = Number.isFinite(rawLabelScale) && rawLabelScale > 0 ? rawLabelScale : 1;
  const boxes: WedgeTextBox[] = [];
  const add = (box: DOMRect, center: boolean, onBar: boolean) => {
    if (!(box.width > 0 && box.height > 0)) return;
    const nx = Math.max(box.x, Math.min(cx, box.x + box.width)), ny = Math.max(box.y, Math.min(cy, box.y + box.height));
    const minR = Math.hypot(nx - cx, ny - cy);
    if (minR >= rim) return;
    const maxR = Math.max(...[[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]]
      .map(([x, y]) => Math.hypot(x - cx, y - cy)));
    boxes.push({ x: box.x, y: box.y, w: box.width, h: box.height, minR, maxR, center, onBar });
  };
  for (const text of texts) {
    if (typeof text.getBBox !== "function") continue;
    try {
      if (text.querySelector("textPath")) {
        if (!appendCurvedLabelArcBoxes(svg, text, cx, cy, rim, labelScale, boxes)) {
          add(text.getBBox(), false, true);
        }
      } else {
        add(text.getBBox(), text.classList.contains("molbio-center-name") || text.classList.contains("molbio-center-length"), false);
      }
    } catch { continue; }
  }
  if (rendered) wedgeTextBoxCache.set(svg, { key, boxes });
  return boxes;
}

/**
 * A selected range: a light wedge across the feature lanes to just past the
 * ruler ring, with a line at each end. The two lines mark the exact first base
 * and the boundary after the last one, and end where the fill ends. The wedge covers every
 * feature and primer in the range and points in toward the centre to the same
 * depth whatever its span holds; a ruler number or name inside the ring that it
 * reaches lies wholly inside it, never cut by its inner edge, and
 * the end lines break around every name they would cross. A drag on the map previews with this
 * same group, so nothing moves when the button is released. Returned unattached.
 */
function workbenchRangeWedge(
  svg: SVGSVGElement,
  layout: LayoutResult,
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
): SVGGElement {
  const plasmidLength = layout.plasmid.length;
  const group = selectionOverlayGroup(svg);
  if (!Number.isFinite(plasmidLength) || plasmidLength <= 0) return group;
  const { cx, cy, ringOuter, ringInner, rotationDeg = 0 } = layout.geometry;
  group.dataset.backboneRadius = String((ringOuter + ringInner) / 2);
  // The ruler ring is at ringOuter + 8; the wedge and its lines end 4 past it.
  const rim = ringOuter + 12;
  const segments = rangeSegments(range, plasmidLength, layout.plasmid.topology);
  const covers = (span: { start: number; end: number }) => segments.some((segment) =>
    featureRangesOverlap(span, { start: segment.startBp, end: segment.endBp }, plasmidLength));
  const laneInner = (feature: LayoutResult["features"][number]) => feature.featureInnerRadius ?? ringInner;
  const deepest = Math.min(Infinity,
    ...layout.features.filter((feature) => covers(feature.source)).map(laneInner),
    ...(layout.primers ?? []).filter(covers).map((primer) => primer.innerRadius));
  // The wedge must reach just inside the deepest feature it covers.
  const ceiling = Math.min(deepest, ringOuter) - 4;
  // Angles of the drawn span, clockwise from its start.
  const spans = segments.map((segment) => {
    const start = bpToAngle(segment.startBp, plasmidLength, rotationDeg);
    let end = bpToAngle(segment.endBp + 1, plasmidLength, rotationDeg);
    if (end <= start) end += Math.PI * 2;
    return { start, end };
  });
  const boxes = wedgeTextBoxes(svg, cx, cy, rim);
  const inBox = (box: WedgeTextBox, x: number, y: number) => x >= box.x - 1 && x <= box.x + box.w + 1 && y >= box.y - 1 && y <= box.y + box.h + 1;
  /** Whether the ray at `theta` meets the box between radii r0 and r1. */
  const rayMeets = (box: WedgeTextBox, theta: number, r0: number, r1: number) => {
    for (let r = Math.max(r0, box.minR - 1); r <= Math.min(r1, box.maxR + 1); r += 1) {
      if (inBox(box, cx + r * Math.cos(theta), cy + r * Math.sin(theta))) return true;
    }
    return false;
  };
  const inSpan = (x: number, y: number) => spans.some(({ start, end }) => {
    const rel = ((Math.atan2(y - cy, x - cx) - start) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    return rel <= end - start;
  });
  // A name on a bar is covered with its bar.
  const within = boxes.filter((box) => !box.center && !box.onBar && (
    [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]].some(([fx, fy]) => inSpan(box.x + fx * box.w, box.y + fy * box.h))
    || spans.some(({ start, end }) => rayMeets(box, start, 0, rim) || rayMeets(box, end, 0, rim))));
  // It points in toward the centre, as a compass, to the same depth whatever
  // lies in its span: a span over a ruler number or a name inside the ring
  // stays a wedge, not a band at the ring. A name or number
  // it reaches lies wholly inside it, never cut by its inner edge, and it stops
  // short of the centre name. Its inner edge is the radius that cuts the fewest
  // names (none, wherever the map leaves room), from inside and nearest that
  // depth first. It steps out at most a tenth of the ring to clear a name, so
  // a crowded map keeps a wedge: a name the edge must pass lies on the light fill.
  const floor = Math.max(12, ...boxes.filter((box) => box.center).map((box) => box.maxR + 6));
  const compass = Math.min(ceiling, Math.max(ringInner * 0.55, floor));
  const reach = Math.min(ceiling, compass + ringInner * 0.1);
  const cuts = (r: number) => within.filter((box) => box.minR - 2 < r && r < box.maxR + 2).length;
  const radii = [compass, ...within.flatMap((box) => [box.minR - 3, box.maxR + 3])]
    .filter((r) => r >= floor && r <= reach)
    .map((r) => ({ r, cut: cuts(r), outside: r > compass ? 1 : 0, off: Math.abs(r - compass) }))
    .sort((a, b) => a.cut - b.cut || a.outside - b.outside || a.off - b.off);
  const hub = radii[0]?.r ?? compass;
  group.dataset.wedge = JSON.stringify({ cx, cy, hub, rim, spans });
  const point = (r: number, theta: number) => `${(cx + r * Math.cos(theta)).toFixed(3)} ${(cy + r * Math.sin(theta)).toFixed(3)}`;
  for (const { start, end } of spans) {
    const path = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "molbio-range-band molbio-molecular-workbench-circular-selection-band");
    const d = end - start >= Math.PI * 2 - 1e-9
      ? `M ${point(rim, start)} A ${rim} ${rim} 0 1 1 ${point(rim, start + Math.PI)} A ${rim} ${rim} 0 1 1 ${point(rim, start)} Z`
        + ` M ${point(hub, start)} A ${hub} ${hub} 0 1 0 ${point(hub, start + Math.PI)} A ${hub} ${hub} 0 1 0 ${point(hub, start)} Z`
      : `M ${point(hub, start)} L ${point(rim, start)} A ${rim} ${rim} 0 ${end - start > Math.PI ? 1 : 0} 1 ${point(rim, end)} L ${point(hub, end)} A ${hub} ${hub} 0 ${end - start > Math.PI ? 1 : 0} 0 ${point(hub, start)} Z`;
    path.setAttribute("d", d);
    group.appendChild(path);
  }
  for (const bp of [range.startBp, range.endBp + 1]) {
    const theta = bpToAngle(bp, plasmidLength, rotationDeg);
    // The line breaks around any name it would cross, as a leader does.
    const gaps: Array<[number, number]> = [];
    for (const box of boxes) {
      if (box.center) continue;
      let from = Infinity, to = -Infinity;
      for (let r = Math.max(hub, box.minR - 1); r <= Math.min(rim, box.maxR + 1); r += 0.5) {
        if (inBox(box, cx + r * Math.cos(theta), cy + r * Math.sin(theta))) { from = Math.min(from, r); to = r; }
      }
      if (to >= from) gaps.push([from - 2, to + 2]);
    }
    gaps.sort((a, b) => a[0] - b[0]);
    let from = hub;
    for (const [gapFrom, gapTo] of [...gaps, [rim, rim] as [number, number]]) {
      if (gapFrom - from >= 3) {
        const line = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("class", "molbio-molecular-workbench-circular-selection-edge");
        const [x1, y1] = point(from, theta).split(" ");
        const [x2, y2] = point(Math.min(gapFrom, rim), theta).split(" ");
        line.setAttribute("x1", x1);
        line.setAttribute("y1", y1);
        line.setAttribute("x2", x2);
        line.setAttribute("y2", y2);
        group.appendChild(line);
      }
      from = Math.max(from, gapTo);
    }
  }
  return group;
}

/** The span of the selected feature as the map draws it, or null when no drawn feature is selected. */
function selectedFeatureSpan(
  layout: LayoutResult,
  selectedFeatureId: string | null | undefined,
): { startBp: number; endBp: number } | null {
  if (!selectedFeatureId) return null;
  const feature = layout.features.find((rendered) =>
    workbenchCircularFeatureId(rendered.source, rendered.yamlIndex, layout.plasmid.features) === selectedFeatureId);
  return feature ? { startBp: feature.source.start, endBp: feature.source.end } : null;
}

function canonicalFeatureIdForWorkbenchSelection(
  layout: LayoutResult,
  selectedFeatureId: string | null | undefined,
): string | null {
  if (!selectedFeatureId) return null;
  for (const rendered of layout.features) {
    if (workbenchCircularFeatureId(rendered.source, rendered.yamlIndex, layout.plasmid.features) === selectedFeatureId) {
      return rendered.id;
    }
  }
  return null;
}

function restrictionIdForSelectedRange(
  layout: LayoutResult,
  range: WorkbenchSelectedRange | null | undefined,
): string | null {
  if (!range || range.kind !== "restriction-site") return null;
  if (range.restrictId && layout.restrictionSites.some((site) => site.id === range.restrictId)) {
    return range.restrictId;
  }
  const match = layout.restrictionSites.find((site) =>
    site.position === range.startBp && (range.label == null || site.enzyme === range.label),
  );
  return match?.id ?? (range.label ? `restrict-${range.label}-${range.startBp}` : null);
}

function rangeForRestrictionSite(site: RenderedRestrictionSite): WorkbenchSelectedRange {
  return {
    startBp: site.recognitionStartPosition ?? site.position,
    endBp: site.recognitionEndPosition ?? site.position,
    strand: "both",
    source: "map-circular",
    kind: "restriction-site",
    label: site.enzyme,
    restrictId: site.id,
  };
}

function rangeSegments(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): Array<{ startBp: number; endBp: number }> {
  return workbenchRangeSegments(range, plasmidLength, topology);
}

interface WorkbenchCircularCullBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface WorkbenchCircularCullItem {
  element: SVGElement;
  /** Box in SVG user units, or null when the element had no measurable box. */
  box: WorkbenchCircularCullBox | null;
}

/**
 * Label and control geometry for one settled map box. Label boxes are kept in
 * SVG user units, which a pan does not change, so a pan re-projects them
 * through the new viewBox instead of reading every label rectangle again.
 */
interface WorkbenchCircularCullGeometry {
  svgRect: WorkbenchCircularCullBox & { width: number; height: number };
  controlRects: WorkbenchCircularCullBox[];
  featureLabels: WorkbenchCircularCullItem[];
  featureLeaders: SVGElement[];
  enzymeLabels: WorkbenchCircularCullItem[];
  enzymeLeaders: WorkbenchCircularCullItem[];
  titleLabels: WorkbenchCircularCullItem[];
  /** The "+N" lines that end cut-name columns. */
  moreLines: WorkbenchCircularCullItem[];
  /** Hidden feature and restriction ids last written to the DOM. */
  appliedKey: string | null;
  /** True when a mid-pan cull skipped notice/keyboard target updates. */
  deferredDomSync: boolean;
}

const workbenchCircularCullGeometry = new WeakMap<SVGSVGElement, WorkbenchCircularCullGeometry>();

function invalidateWorkbenchCircularCullGeometry(svg: SVGSVGElement): void {
  workbenchCircularCullGeometry.delete(svg);
}

interface WorkbenchCircularViewBoxMapping {
  vbX: number;
  vbY: number;
  scale: number;
  originX: number;
  originY: number;
}

/** Screen mapping for render.ts's `preserveAspectRatio="xMidYMid meet"` viewBox. */
function workbenchCircularViewBoxMapping(
  svg: SVGSVGElement,
  svgRect: { left: number; top: number; width: number; height: number },
): WorkbenchCircularViewBoxMapping | null {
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

function workbenchCircularUserBox(
  rect: WorkbenchCircularCullBox,
  mapping: WorkbenchCircularViewBoxMapping,
): WorkbenchCircularCullBox {
  return {
    left: mapping.vbX + (rect.left - mapping.originX) / mapping.scale,
    top: mapping.vbY + (rect.top - mapping.originY) / mapping.scale,
    right: mapping.vbX + (rect.right - mapping.originX) / mapping.scale,
    bottom: mapping.vbY + (rect.bottom - mapping.originY) / mapping.scale,
  };
}

function workbenchCircularScreenBox(
  box: WorkbenchCircularCullBox,
  mapping: WorkbenchCircularViewBoxMapping,
): WorkbenchCircularCullBox {
  return {
    left: mapping.originX + (box.left - mapping.vbX) * mapping.scale,
    top: mapping.originY + (box.top - mapping.vbY) * mapping.scale,
    right: mapping.originX + (box.right - mapping.vbX) * mapping.scale,
    bottom: mapping.originY + (box.bottom - mapping.vbY) * mapping.scale,
  };
}

/**
 * A feature name's leader ends at its painted text, 1.5 px off it, never
 * short of it or past its end: the solver ends a leader on the name's
 * estimated box, which is wider than most painted names (short names such as
 * "MCS" otherwise leave a visible gap). The leader gains a short last run to
 * the text; the text never moves, so no name moves between Fit and zoom.
 * Writes only, after the reads.
 */
export function snapWorkbenchCircularLeaderEnds(
  labels: readonly SVGElement[],
  leaders: readonly SVGElement[],
  screen: ReadonlyMap<SVGElement, DOMRect>,
  mapping: WorkbenchCircularViewBoxMapping,
): void {
  const byFeature = new Map(labels.map((label) => [label.getAttribute("data-workbench-feature-id"), label]));
  const gap = 1.5 / mapping.scale;
  const round = (value: number) => Math.round(value * 100) / 100;
  // Every leader's straight runs (an arc's end starts the next run), so a new
  // last run that would cross another leader is not drawn.
  const runs: Array<[number, number, number, number, Element]> = [];
  for (const path of Array.from(leaders[0]?.closest("svg")?.querySelectorAll('path[class*="leader"]') ?? [])) {
    const d = path.getAttribute("d") ?? "";
    const numbers = (d.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number);
    let index = 0, previous: number[] | null = null;
    for (const command of d.match(/[MLA]/g) ?? []) {
      const point = command === "A" ? [numbers[index + 5], numbers[index + 6]] : [numbers[index], numbers[index + 1]];
      index += command === "A" ? 7 : 2;
      if (previous && command === "L") runs.push([previous[0], previous[1], point[0], point[1], path]);
      previous = point;
    }
  }
  const side = (ax: number, ay: number, bx: number, by: number, px: number, py: number) => Math.sign((bx - ax) * (py - ay) - (by - ay) * (px - ax));
  const crosses = (ax: number, ay: number, bx: number, by: number, [cx, cy, dx, dy]: readonly [number, number, number, number, unknown]) =>
    side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 && side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0;
  for (const leader of leaders) {
    const label = byFeature.get(leader.getAttribute("data-workbench-feature-id"));
    const rect = label && !label.getAttribute("transform") ? screen.get(label) : undefined;
    const d = leader.getAttribute("d") ?? "";
    const end = /^(.*[ML])\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*$/.exec(d);
    if (!rect || !isUsefulRect(rect) || !end) continue;
    const box = workbenchCircularUserBox(rect, mapping);
    const x = Number(end[2]), y = Number(end[3]);
    const nx = Math.min(Math.max(x, box.left - gap), box.right + gap);
    const ny = Math.min(Math.max(y, box.top - gap), box.bottom + gap);
    if (Math.abs(nx - x) <= 0.01 && Math.abs(ny - y) <= 0.01) continue;
    // On a single straight leader (M x0 y0 L x1 y1), re-target the endpoint
    // directly to the painted text edge instead of appending a barbed hook.
    const single = /^(M\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s+L)\s*-?[\d.]+[\s,]+-?[\d.]+\s*$/.exec(d);
    if (single) {
      const px = Number(single[2]), py = Number(single[3]);
      if (!runs.some((run) => run[4] !== leader && crosses(px, py, nx, ny, run))) {
        leader.setAttribute("d", `${single[1]} ${round(nx)} ${round(ny)}`);
        continue;
      }
    }
    if (runs.some((run) => run[4] !== leader && crosses(x, y, nx, ny, run))) continue;
    leader.setAttribute("d", `${end[0]} L ${round(nx)} ${round(ny)}`);
  }
}

/**
 * Measure every cullable label once for the current box: one batch of writes
 * (show all labels, since culled ones are display:none), then one batch of
 * reads, so layout is forced once rather than once per label.
 */
function measureWorkbenchCircularCullGeometry(
  host: HTMLElement,
  svg: SVGSVGElement,
): { geometry: WorkbenchCircularCullGeometry; mapping: WorkbenchCircularViewBoxMapping | null; screen: Map<SVGElement, DOMRect> } {
  const featureLabels = Array.from(svg.querySelectorAll<SVGElement>("text.molbio-label[data-workbench-feature-id]"));
  const featureLeaders = Array.from(svg.querySelectorAll<SVGElement>("path.molbio-label-leader[data-workbench-feature-id]"));
  const enzymeLabels = Array.from(svg.querySelectorAll<SVGElement>("text.molbio-enzyme-label[data-restrict-id]"));
  const enzymeLeaders = Array.from(svg.querySelectorAll<SVGElement>("path.molbio-enzyme-label-leader[data-restrict-id]"));
  // A two-line centre name is measured a row at a time, so a name beside the shorter row is not culled.
  const titleLabels = Array.from(svg.querySelectorAll<SVGElement>(".molbio-center-name, .molbio-center-length")).flatMap((el) => {
    const rows = Array.from(el.querySelectorAll<SVGElement>(":scope > tspan"));
    return rows.length > 0 ? rows : [el];
  });
  const moreLines = Array.from(svg.querySelectorAll<SVGElement>("text.molbio-cut-name-more"));
  for (const element of [...featureLabels, ...featureLeaders, ...enzymeLabels, ...enzymeLeaders, ...moreLines]) {
    if (element.classList.contains("is-culled-by-control")) element.classList.remove("is-culled-by-control");
    const plate = element.previousElementSibling;
    if (plate?.classList.contains("molbio-label-plate") && plate.classList.contains("is-culled-by-control")) {
      plate.classList.remove("is-culled-by-control");
    }
  }

  const viewportRect = svg.getBoundingClientRect();
  const navigationControls = Array.from(host.querySelectorAll<HTMLElement>(".molbio-map-navigation-controls"));
  const controlRects = (navigationControls.length > 0
    ? navigationControls
    : Array.from(host.querySelectorAll<HTMLElement>(".molbio-zoom-indicator-overlay")))
    .map((el) => el.getBoundingClientRect())
    .filter(isUsefulRect);
  const screen = new Map<SVGElement, DOMRect>();
  for (const element of [...featureLabels, ...enzymeLabels, ...enzymeLeaders, ...titleLabels, ...moreLines]) {
    screen.set(element, element.getBoundingClientRect());
  }

  const mapping = isUsefulRect(viewportRect) ? workbenchCircularViewBoxMapping(svg, viewportRect) : null;
  if (mapping) snapWorkbenchCircularLeaderEnds(featureLabels, featureLeaders, screen, mapping);
  const item = (element: SVGElement): WorkbenchCircularCullItem => {
    const rect = screen.get(element);
    return {
      element,
      box: rect && mapping && isUsefulRect(rect) ? workbenchCircularUserBox(rect, mapping) : null,
    };
  };
  const geometry: WorkbenchCircularCullGeometry = {
    svgRect: {
      left: viewportRect.left,
      top: viewportRect.top,
      right: viewportRect.right,
      bottom: viewportRect.bottom,
      width: viewportRect.width,
      height: viewportRect.height,
    },
    controlRects,
    featureLabels: featureLabels.map(item),
    featureLeaders,
    enzymeLabels: enzymeLabels.map(item),
    enzymeLeaders: enzymeLeaders.map(item),
    titleLabels: titleLabels.map(item),
    moreLines: moreLines.map(item),
    appliedKey: null,
    deferredDomSync: false,
  };
  return { geometry, mapping, screen };
}

/**
 * One source of truth for the "+N more" disclosure: its count, accessible
 * name, tooltip and the expandable list all come from `names`. No names hides
 * the button and closes the list (never a "+0 more").
 */
/** Clear space, in screen pixels, between a name on its arc and any drawn stroke. */
export const WORKBENCH_CIRCULAR_NAME_STROKE_CLEARANCE = 3;

/**
 * Live map only: a name on its arc keeps 3 px clear of the ring's ticks (a
 * tick that would come closer is not drawn), and gets a ground-coloured plate
 * behind it. The stylesheet shows the plate where the band is drawn as an
 * outline (Monotone), so the plate interrupts the dotted and outlined strokes
 * around the name. Names do not move; exports never call this.
 */
export function clearWorkbenchCircularNameStrokes(svg: SVGSVGElement): void {
  const existingPlates = Array.from(svg.querySelectorAll(".molbio-label-plate"));
  const previouslyClearedTicks = Array.from(svg.querySelectorAll("path.molbio-tick.is-name-cleared"));
  const inBandTexts = Array.from(svg.querySelectorAll<SVGTextElement>("text.molbio-label--in-band"));
  if (inBandTexts.length === 0) {
    for (const el of existingPlates) el.remove();
    for (const el of previouslyClearedTicks) el.classList.remove("is-name-cleared");
    return;
  }

  // Read phase: finish all SVG geometry and font-size queries before removing
  // old plates, mutating tick classes, or inserting replacement plates.
  const ring = svg.querySelector<SVGCircleElement>("circle.molbio-ruler-ring");
  const ringCtm = ring?.getCTM?.();
  if (!ring || !ringCtm) {
    for (const el of existingPlates) el.remove();
    for (const el of previouslyClearedTicks) el.classList.remove("is-name-cleared");
    return;
  }
  const toView = (m: DOMMatrix, x: number, y: number) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
  const [cx, cy] = toView(ringCtm, Number(ring.getAttribute("cx")), Number(ring.getAttribute("cy")));
  const straightSegmentPattern = /^M\s*(-?[\d.]+)[,\s]+(-?[\d.]+)\s*L\s*(-?[\d.]+)[,\s]+(-?[\d.]+)\s*$/;
  const ticks = Array.from(svg.querySelectorAll<SVGPathElement>("path.molbio-tick")).flatMap((tick) => {
    const m = tick.hasAttribute("transform") ? tick.getCTM?.() : ringCtm;
    if (!m) return [];
    const d = tick.getAttribute("d") ?? "";
    const straight = straightSegmentPattern.exec(d);
    let ends: number[][];
    if (straight) {
      ends = [
        toView(m, Number(straight[1]), Number(straight[2])),
        toView(m, Number(straight[3]), Number(straight[4])),
      ];
    } else {
      const length = tick.getTotalLength?.();
      if (!(length > 0)) return [];
      ends = [tick.getPointAtLength(0), tick.getPointAtLength(length)].map((p) => toView(m, p.x, p.y));
    }
    const radii = ends.map(([x, y]) => Math.hypot(x - cx, y - cy));
    return [{ tick, angle: Math.atan2(ends[0][1] - cy, ends[0][0] - cx), inner: Math.min(...radii), outer: Math.max(...radii) }];
  });

  const rawLabelScale = Number.parseFloat(svg.style.getPropertyValue("--molbio-circular-label-scale"));
  const scaledInBandFontSize = svg.dataset.molbioWorkbenchCircularMap === "full"
    && Number.isFinite(rawLabelScale)
    && rawLabelScale > 0
    ? 11 * rawLabelScale
    : null;
  let sharedComputedFontSize: number | null = null;
  const resolveInBandFontSize = (text: SVGTextElement): number => {
    const inlineSize = Number.parseFloat(text.style.fontSize);
    if (inlineSize > 0) return inlineSize;
    if (scaledInBandFontSize !== null) return scaledInBandFontSize;
    if (sharedComputedFontSize === null) {
      const computedSize = Number.parseFloat(getComputedStyle(text).fontSize);
      sharedComputedFontSize = computedSize > 0 ? computedSize : 11;
    }
    return sharedComputedFontSize;
  };

  const clear = WORKBENCH_CIRCULAR_NAME_STROKE_CLEARANCE;
  const clearedTicks = new Set<SVGPathElement>();
  const platesToInsert: Array<{ text: SVGTextElement; pathD: string; strokeWidth: number; width: number; length: number }> = [];
  for (const text of inBandTexts) {
    const id = text.querySelector("textPath")?.getAttribute("href")?.slice(1);
    const path = id ? svg.ownerDocument.getElementById(id) as SVGPathElement | null : null;
    const m = text.hasAttribute("transform") ? text.getCTM?.() : ringCtm;
    const length = path?.getTotalLength?.();
    if (!path || !m || !(length && length > 0)) continue;
    const width = text.getComputedTextLength();
    const fontSize = resolveInBandFontSize(text);
    if (!(width > 0) || !(fontSize > 0)) continue;
    const scale = Math.hypot(m.a, m.b) || 1;
    const middle = path.getPointAtLength(length / 2);
    const [mx, my] = toView(m, middle.x, middle.y);
    const radius = Math.hypot(mx - cx, my - cy), angle = Math.atan2(my - cy, mx - cx);
    const halfWidth = width * scale / 2, halfHeight = fontSize * scale / 2;
    for (const t of ticks) {
      let turn = Math.abs(t.angle - angle) % (2 * Math.PI);
      if (turn > Math.PI) turn = 2 * Math.PI - turn;
      const along = Math.max(0, turn * radius - halfWidth);
      const across = Math.max(0, t.inner - (radius + halfHeight), radius - halfHeight - t.outer);
      if (Math.hypot(along, across) < clear) clearedTicks.add(t.tick);
    }
    platesToInsert.push({
      text,
      pathD: path.getAttribute("d") ?? "",
      strokeWidth: fontSize + 2 * clear / scale,
      width,
      length,
    });
  }

  // Write phase: remove stale plates, reconcile cleared tick classes, and
  // insert replacement ground plates in a single batched pass.
  for (const el of existingPlates) el.remove();
  for (const tick of previouslyClearedTicks) {
    if (!clearedTicks.has(tick as SVGPathElement)) tick.classList.remove("is-name-cleared");
  }
  for (const tick of clearedTicks) {
    if (!tick.classList.contains("is-name-cleared")) tick.classList.add("is-name-cleared");
  }
  for (const entry of platesToInsert) {
    const plate = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "path");
    plate.setAttribute("class", "molbio-label-plate");
    if (entry.text.classList.contains("is-culled-by-control")) {
      plate.classList.add("is-culled-by-control");
    }
    plate.setAttribute("d", entry.pathD);
    plate.setAttribute("aria-hidden", "true");
    plate.setAttribute("pointer-events", "none");
    plate.setAttribute("stroke-width", String(entry.strokeWidth));
    plate.setAttribute("stroke-dasharray", `${entry.width} ${entry.length + entry.width}`);
    plate.setAttribute("stroke-dashoffset", String(-(entry.length - entry.width) / 2));
    entry.text.parentNode?.insertBefore(plate, entry.text);
  }
}

export function syncWorkbenchCircularHiddenLabelNotice(
  wrap: HTMLElement,
  names: readonly string[],
  kinds?: WorkbenchCircularHiddenCounts,
): void {
  const notice = wrap.querySelector<HTMLButtonElement>(".molbio-circular-hidden-label-count");
  if (!notice) return;
  const details = wrap.querySelector<HTMLElement>(".molbio-circular-hidden-label-details");
  const active = wrap.ownerDocument.activeElement;
  // The disclosure is a text summary, not a list of selectable sites. Keep
  // the count site-based while collapsing repeated cutters in first-seen order.
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const groupedNames = [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name);
  // Cuts a column's "+N" line holds are listed but not counted on the chip.
  notice.hidden = kinds ? kinds.sites + kinds.features + kinds.primers === 0 : names.length === 0;
  // A chip that hides one name shows it ("+ MCS"; a long one is cut by the
  // chip's ellipsis); one that hides more counts them ("+2 names"), listed in
  // its label and on click. Cuts a "+N" line holds are listed but not
  // counted; beside such a line the counted names are "other" names.
  // The label starts with the chip's words, so a voice user can say them.
  const count = kinds ? kinds.sites + kinds.features + kinds.primers : names.length;
  // A lone name is shown only while the list holds that name alone: beside a "+N" line the list also holds the line's
  // cuts, so the chip counts and says "other".
  const lone = kinds && count === 1 && groupedNames.length === 1 && !kinds.other ? groupedNames[0] : null;
  // The note says what is missing and that it is hidden: "MCS hidden", "3 labels hidden".
  // What is hidden is underlined, in the text colour, so the note is not taken for a label; the word "hidden"
  // follows it, so a narrow chip's ellipsis never takes the word.
  if (!kinds) {
    notice.textContent = `+${count} more`;
  } else {
    const missing = notice.ownerDocument.createElement("span");
    missing.className = "molbio-circular-hidden-label-name";
    // Beside a "+N" line on the map the count leaves that line's cuts out, though the list holds them: "other".
    missing.textContent = lone ? screenMapName(lone) : `${count} ${kinds.other ? "other " : ""}label${count === 1 ? "" : "s"}`;
    notice.textContent = "";
    notice.appendChild(missing);
    notice.append(" hidden");
  }
  notice.removeAttribute("title");
  notice.setAttribute("aria-label", names.length === 0
    ? "No hidden map labels"
    : lone ? `${lone} hidden on the map` : `${notice.textContent}: ${groupedNames.join(", ")}`);
  if (details) {
    details.textContent = groupedNames.join(" · ");
    if (names.length === 0) {
      details.hidden = true;
      notice.setAttribute("aria-expanded", "false");
      wrap.querySelectorAll("text.molbio-cut-name-more").forEach((line) => line.setAttribute("aria-expanded", "false"));
    }
  }
  // A note or list that held focus and is hidden now hands it to the map, not to the page.
  if (active && ((active === notice && notice.hidden) || (details?.contains(active) && details.hidden))) {
    wrap.querySelector<SVGElement>("svg.molbio-molecular-workbench-circular-svg")?.focus({ preventScroll: true });
  }
}

function cullWorkbenchCircularControlCollisions(
  host: HTMLElement,
  svg: SVGSVGElement,
  opts: { remeasure?: boolean; layout?: LayoutResult; duringPan?: boolean } = {},
): void {
  for (const _ of cullWorkbenchCircularControlCollisionSteps(host, svg, opts)) { /* synchronous gesture */ }
}

function* cullWorkbenchCircularControlCollisionSteps(
  host: HTMLElement,
  svg: SVGSVGElement,
  opts: { remeasure?: boolean; layout?: LayoutResult; duringPan?: boolean } = {},
): Generator<void> {
  // A pan keeps the settled box, so reuse its label geometry and only project
  // it through the new viewBox: no layout reads at all. A new render, a box
  // change, or moved chrome (`remeasure`) measures again.
  let geometry = opts.remeasure ? undefined : workbenchCircularCullGeometry.get(svg);
  let rectFor: (item: WorkbenchCircularCullItem) => WorkbenchCircularCullBox | null;
  let cached = false;
  if (geometry) {
    const mapping = workbenchCircularViewBoxMapping(svg, geometry.svgRect);
    if (!mapping) {
      geometry = undefined;
    } else {
      cached = true;
      rectFor = (item) => item.box ? workbenchCircularScreenBox(item.box, mapping) : null;
    }
  }
  if (!geometry) {
    const measured = measureWorkbenchCircularCullGeometry(host, svg);
    geometry = measured.geometry;
    rectFor = (item) => {
      const rect = measured.screen.get(item.element);
      return rect && isUsefulRect(rect) ? rect : null;
    };
    if (measured.mapping) workbenchCircularCullGeometry.set(svg, geometry);
    else workbenchCircularCullGeometry.delete(svg);
  }
  const { svgRect, controlRects } = geometry;
  yield;
  const hiddenIds = new Set<string>();
  const hiddenFeatureIds = new Set<string>();
  // Labels a pan carried wholly out of the map are out of view, not hidden:
  // they do not join the "+N more" list (the settled re-layout re-places them).
  const offscreenIds = new Set<string>();
  const whollyOutside = (rect: WorkbenchCircularCullBox) =>
    rect.right <= svgRect.left || rect.left >= svgRect.right || rect.bottom <= svgRect.top || rect.top >= svgRect.bottom;

  for (const item of geometry.featureLabels) {
    const rect = rectFor!(item);
    const id = item.element.dataset.workbenchFeatureId;
    if (!rect || !id) continue;
    const collidesWithControls = controlRects.some((controlRect) => rectsOverlap(rect, controlRect, 6));
    const clippedByViewport = !rectContainedBy(rect, svgRect, 1);
    if (collidesWithControls || clippedByViewport) hiddenFeatureIds.add(id);
    if (whollyOutside(rect)) offscreenIds.add(id);
  }

  for (const item of geometry.enzymeLabels) {
    const rect = rectFor!(item);
    const id = item.element.getAttribute("data-restrict-id");
    if (!rect || !id) continue;
    const collidesWithControls = controlRects.some((controlRect) => rectsOverlap(rect, controlRect, 6));
    const clippedByViewport = !rectContainedBy(rect, svgRect, 1);
    if (collidesWithControls || clippedByViewport) hiddenIds.add(id);
    if (whollyOutside(rect)) offscreenIds.add(id);
  }

  for (const item of geometry.enzymeLeaders) {
    const rect = rectFor!(item);
    const id = item.element.getAttribute("data-restrict-id");
    if (rect && id && !rectContainedBy(rect, svgRect, 1)) hiddenIds.add(id);
  }

  // A "+N" line is culled like a name: clipped by the pane or under the zoom bar it is hidden, and the
  // cuts it held join the note's count; carried wholly out of view it is hidden but out of view, not counted.
  const hiddenMore = new Set<SVGElement>();
  const countedMore = new Set<SVGElement>();
  for (const line of geometry.moreLines) {
    const rect = rectFor!(line);
    if (!rect) continue;
    if (controlRects.some((controlRect) => rectsOverlap(rect, controlRect, 6)) || !rectContainedBy(rect, svgRect, 1)) {
      hiddenMore.add(line.element);
      if (!whollyOutside(rect)) countedMore.add(line.element);
    }
  }

  // The layout solver works in SVG units. Recheck the painted rectangles after
  // the viewBox, font metrics and host size have all been applied.
  const screenLabels: ScreenLabelBox[] = [];
  const titleBoxes = geometry.titleLabels.map((item) => rectFor!(item)).filter(
    (box): box is WorkbenchCircularCullBox => box !== null,
  );
  const mapping = workbenchCircularViewBoxMapping(svg, geometry.svgRect);
  const ring = opts.layout && mapping ? {
    x: mapping.originX + (opts.layout.geometry.cx - mapping.vbX) * mapping.scale,
    y: mapping.originY + (opts.layout.geometry.cy - mapping.vbY) * mapping.scale,
    radius: opts.layout.geometry.ringOuter * mapping.scale,
  } : null;
  const hitsRing = (box: WorkbenchCircularCullBox) => {
    if (!ring) return false;
    const dx = Math.max(box.left - ring.x, 0, ring.x - box.right);
    const dy = Math.max(box.top - ring.y, 0, ring.y - box.bottom);
    return dx * dx + dy * dy < (ring.radius + 3) ** 2;
  };
  for (const item of geometry.featureLabels) {
    const id = item.element.dataset.workbenchFeatureId;
    const box = rectFor!(item);
    if (!id || !box || hiddenFeatureIds.has(id)) continue;
    if (item.element.classList.contains("molbio-label--external") && hitsRing(box)) {
      hiddenFeatureIds.add(id);
      continue;
    }
    screenLabels.push({ id, kind: "feature", box, selected: item.element.classList.contains("is-selected") });
  }
  for (const item of geometry.enzymeLabels) {
    const id = item.element.getAttribute("data-restrict-id");
    const box = rectFor!(item);
    if (!id || !box || hiddenIds.has(id)) continue;
    if (!item.element.classList.contains("molbio-enzyme-label--inside") && hitsRing(box)) { hiddenIds.add(id); continue; }
    screenLabels.push({ id, kind: "enzyme", box, selected: item.element.classList.contains("is-selected") });
  }
  const crowded = cullOverlappingScreenLabels(screenLabels, titleBoxes);
  yield;
  for (const item of screenLabels) if (crowded.has(item.id)) {
    (item.kind === "feature" ? hiddenFeatureIds : hiddenIds).add(item.id);
  }

  const moreKey = (set: Set<SVGElement>) => geometry.moreLines.flatMap((line, index) => set.has(line.element) ? [index] : []).join(",");
  const appliedKey = `${[...hiddenFeatureIds].sort().join("\n")}\u0000${[...hiddenIds].sort().join("\n")}\u0000${moreKey(hiddenMore)}/${moreKey(countedMore)}`;
  // Nothing moved across a viewport or control edge: the DOM already shows
  // this culling, so a pan writes nothing.
  if (cached && appliedKey === geometry.appliedKey && (opts.duringPan || !geometry.deferredDomSync)) return;
  geometry.appliedKey = appliedKey;

  if (!opts.duringPan) {
    const notice = host.parentElement?.querySelector<HTMLButtonElement>(".molbio-circular-hidden-label-count");
    if (notice && host.parentElement) {
      const baseLabels: string[] = JSON.parse(notice.dataset.baseHiddenLabels ?? "[]");
      const counts: WorkbenchCircularHiddenCounts | undefined = notice.dataset.baseHiddenCounts
        ? JSON.parse(notice.dataset.baseHiddenCounts) : undefined;
      // The list holds the whole name, not the 24 characters a screen map draws of it.
      const culledFeatures = geometry.featureLabels.filter((item) => {
        const id = item.element.dataset.workbenchFeatureId ?? "";
        return hiddenFeatureIds.has(id) && !offscreenIds.has(id);
      }).map((item) => item.element.getAttribute("data-full-label") ?? item.element.textContent ?? "").filter(Boolean);
      const culledCuts = geometry.enzymeLabels.filter((item) => {
        const id = item.element.getAttribute("data-restrict-id") ?? "";
        return hiddenIds.has(id) && !offscreenIds.has(id);
      }).map((item) => item.element.textContent ?? "").filter(Boolean);
      if (counts) {
        counts.features += culledFeatures.length;
        // A shared cut's name lists each of its enzymes: one site each.
        for (const text of culledCuts) counts.sites += text.split(", ").length;
        // The cuts of a hidden "+N" line are on the list already (the full map lists them; the overview has no list);
        // the map no longer shows them, so they are counted. "Other" names are names the count leaves out: true while
        // some line's cuts are still left out of it.
        if (countedMore.size > 0 && host.parentElement.classList.contains("molbio-molecular-workbench-circular-preview--full")) {
          for (const line of countedMore) counts.sites += Number(line.getAttribute("data-restriction-name-overflow"));
          counts.other = geometry.moreLines.some((line) => !countedMore.has(line.element));
        }
      }
      syncWorkbenchCircularHiddenLabelNotice(host.parentElement, [...baseLabels, ...culledFeatures, ...culledCuts], counts);
    }
  }

  for (const { element } of geometry.featureLabels) {
    yield;
    const culled = hiddenFeatureIds.has(element.dataset.workbenchFeatureId ?? "");
    element.classList.toggle("is-culled-by-control", culled);
    const plate = element.previousElementSibling;
    if (plate?.classList.contains("molbio-label-plate")) {
      plate.classList.toggle("is-culled-by-control", culled);
    }
  }
  for (const leader of geometry.featureLeaders) {
    leader.classList.toggle("is-culled-by-control", hiddenFeatureIds.has(leader.dataset.workbenchFeatureId ?? ""));
  }
  for (const { element } of [...geometry.enzymeLabels, ...geometry.enzymeLeaders]) {
    yield;
    const hidden = hiddenIds.has(element.getAttribute("data-restrict-id") ?? "");
    element.classList.toggle("is-culled-by-control", hidden);
    if (hidden) {
      if (element.getAttribute("aria-hidden") !== "true") element.setAttribute("aria-hidden", "true");
    } else if (element.hasAttribute("aria-hidden")) {
      element.removeAttribute("aria-hidden");
    }
  }

  // A hidden "+N" line is no tab stop and is not announced; one that held focus hands it to the note.
  const focusedElement = host.ownerDocument.activeElement;
  for (const { element } of geometry.moreLines) {
    const hidden = hiddenMore.has(element);
    element.classList.toggle("is-culled-by-control", hidden);
    if (hidden) element.setAttribute("aria-hidden", "true"); else element.removeAttribute("aria-hidden");
    element.setAttribute("tabindex", hidden ? "-1" : "0");
  }
  if (focusedElement && hiddenMore.has(focusedElement as SVGElement)) workbenchCircularMoreFocusFallback(host, svg).focus({ preventScroll: true });

  if (opts.duringPan) {
    geometry.deferredDomSync = true;
    return;
  }
  geometry.deferredDomSync = false;

  // Culled text labels must not erase the feature/site keyboard path. Promote
  // the visible feature arc or restriction tick until its label is restored.
  syncWorkbenchCircularFeatureKeyboardTargets(svg);
  yield;
  // A culled or absent restriction label must not erase the site's keyboard
  // path. Keep exactly one focus target per restriction id.
  // Promote its visible tick path while keeping exactly one focus target per
  // restriction id; restore the text target automatically when it is visible.
  yield* syncWorkbenchCircularRestrictionKeyboardTargetSteps(svg);
}

function syncWorkbenchCircularFeatureKeyboardTargets(svg: SVGSVGElement): void {
  const ElementCtor = svg.ownerDocument.defaultView?.Element ?? Element;
  const candidatesById = new Map<string, { labels: SVGElement[]; graphics: SVGElement[] }>();
  const candidates = svg.querySelectorAll<SVGElement>(
    "text.molbio-label[data-workbench-feature-id], path.molbio-feature[data-workbench-feature-id], path.molbio-feature-glyph[data-workbench-feature-id], circle.molbio-feature-glyph[data-workbench-feature-id]",
  );
  candidates.forEach((candidate) => {
    const id = candidate.dataset.workbenchFeatureId;
    if (!id) return;
    const group = candidatesById.get(id) ?? { labels: [], graphics: [] };
    if (candidate.matches("text.molbio-label")) group.labels.push(candidate);
    else group.graphics.push(candidate);
    candidatesById.set(id, group);
  });

  const active = svg.ownerDocument.activeElement;
  const activeFeatureId = active instanceof ElementCtor
    ? active.closest<SVGElement>("[data-workbench-feature-id]")?.dataset.workbenchFeatureId ?? null
    : null;
  const priorRovingTarget = Array.from(candidates)
    .find((candidate) => candidate.getAttribute("tabindex") === "0");
  const priorRovingFeatureId = priorRovingTarget?.dataset.workbenchFeatureId ?? null;
  const keyboardTargets: SVGElement[] = [];
  for (const group of candidatesById.values()) {
    const visibleLabel = group.labels.find((label) => !label.classList.contains("is-culled-by-control"));
    const keyboardTarget = visibleLabel ?? group.graphics[0] ?? null;
    const groupCandidates = [...group.labels, ...group.graphics];
    const accessibleLabel = groupCandidates
      .map((candidate) => candidate.dataset.workbenchFeatureLabel)
      .find((label) => Boolean(label)) ?? "Feature";
    for (const candidate of groupCandidates) {
      if (candidate === keyboardTarget) {
        candidate.removeAttribute("aria-hidden");
        candidate.setAttribute("role", "button");
        candidate.setAttribute("tabindex", "-1");
        candidate.setAttribute("focusable", "true");
        setSvgAccessibleLabel(candidate, accessibleLabel, svg);
        candidate.setAttribute("aria-pressed", String(candidate.classList.contains("is-selected")));
        keyboardTargets.push(candidate);
      } else {
        candidate.setAttribute("aria-hidden", "true");
        candidate.setAttribute("focusable", "false");
        candidate.removeAttribute("role");
        candidate.removeAttribute("tabindex");
        clearSvgAccessibleLabel(candidate);
        candidate.removeAttribute("aria-pressed");
      }
    }
    if (
      keyboardTarget
      && active instanceof ElementCtor
      && groupCandidates.includes(active as SVGElement)
      && active !== keyboardTarget
    ) {
      keyboardTarget.focus({ preventScroll: true });
    }
  }
  const rovingFeatureId = activeFeatureId ?? priorRovingFeatureId;
  const rovingTarget = keyboardTargets.find(
    (candidate) => candidate.dataset.workbenchFeatureId === rovingFeatureId,
  ) ?? keyboardTargets[0] ?? null;
  keyboardTargets.forEach((candidate, index) => {
    candidate.setAttribute("tabindex", candidate === rovingTarget ? "0" : "-1");
    candidate.setAttribute("aria-posinset", String(index + 1));
    candidate.setAttribute("aria-setsize", String(keyboardTargets.length));
  });
}

function isUsefulRect(rect: DOMRect): boolean {
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function rectContainedBy(
  inner: WorkbenchCircularCullBox,
  outer: WorkbenchCircularCullBox,
  padding: number,
): boolean {
  return (
    inner.left >= outer.left - padding &&
    inner.top >= outer.top - padding &&
    inner.right <= outer.right + padding &&
    inner.bottom <= outer.bottom + padding
  );
}

function rectsOverlap(a: WorkbenchCircularCullBox, b: WorkbenchCircularCullBox, padding: number): boolean {
  return !(
    a.right + padding <= b.left ||
    b.right + padding <= a.left ||
    a.bottom + padding <= b.top ||
    b.bottom + padding <= a.top
  );
}


function cssEscape(value: string): string {
  return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
