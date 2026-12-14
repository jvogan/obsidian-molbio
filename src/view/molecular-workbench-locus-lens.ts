/**
 * Optional, session-only locus inspection for the Molecular Workbench.
 *
 * This module deliberately owns its DOM, interaction state, observers, and
 * animation frames. It does not import either canonical sequence/map renderer,
 * mutate the source plasmid, or persist its open/window/orientation state.
 * Removing this file and the guarded Workbench hook leaves the rest of the
 * Workbench unchanged, with no state migration.
 */

import { setIcon, setTooltip } from "obsidian";
import { colorVarForFeature } from "../plasmid/colors";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import {
  clampLocusSpan,
  createLocusWindow,
  locusAnnularSectorPath,
  locusBpToAngle,
  locusCircularDistanceForward,
  locusRangeLength,
  normalizeLocusBp,
  shortestAngularDelta,
  visibleLocusBases,
  type LocusLensOrientation,
  type LocusLensRange,
  type LocusLensWindow,
} from "../plasmid/locus-lens";
import { recognitionOnlySiteDescription, type RestrictionSite } from "../plasmid/restrict";
import type { Feature, Plasmid } from "../plasmid/types";
import type { WorkbenchSelectedRange } from "./molecular-workbench-state";

const SVG_NS = "http://www.w3.org/2000/svg";
const TAU = Math.PI * 2;
const DEFAULT_MIN_SPAN_BP = 60;
const DEFAULT_MAX_SPAN_BP = 180;
const FEATURE_LANE_LIMIT = 4;
const FEATURE_LABEL_MAX_CHARACTERS = 24;
const FEATURE_LABEL_PADDING_PX = 4;
const FEATURE_LABEL_GAP_PX = 4;
const RIBBON_REPAINT_DELAY_MS = 64;
// A 132 px ring drawn at 1:1, so the endpoint, arc and grip targets keep their pixel sizes.
const OVERVIEW_SIZE = 132;
const OVERVIEW_CX = 66;
const OVERVIEW_CY = 66;
const OVERVIEW_BACKBONE_RADIUS = 44;
const OVERVIEW_FEATURE_RADIUS = 37;
const OVERVIEW_LENS_RADIUS = 50;
const OVERVIEW_GRIP_RADIUS = 22;
// An end dot is 11 px across plus its 2 px stroke; two of them clear a short arc once it is this long.
const END_DOT_CLEAR_PX = 15;
const END_DOT_LIFT_MAX_PX = 8;

export interface MountWorkbenchLocusLensOptions {
  parent: HTMLElement;
  plasmid: Plasmid;
  initialRange: WorkbenchSelectedRange;
  selection: WorkbenchSelectedRange | null;
  opener: HTMLElement;
  restrictionSites?: readonly RestrictionSite[];
  onCommitRange?: (range: WorkbenchSelectedRange) => void;
  onCopySequence?: (sequence: string, orientation: LocusLensOrientation) => void;
  onRequestClose: () => void;
  resolveFocusFallback?: () => HTMLElement | null;
}

export interface WorkbenchLocusLensHandle {
  readonly root: HTMLElement;
  updateSelection: (range: WorkbenchSelectedRange | null) => void;
  reframe: (range: WorkbenchSelectedRange) => void;
  focus: () => void;
  destroy: (options?: { restoreFocus?: boolean }) => void;
}

interface FeatureRun {
  feature: Feature;
  featureIndex: number;
  startOffset: number;
  endOffset: number;
  /** Where the name sits: in the bar, or whole beside it when the bar is too short. */
  labelSide: "inside" | "after" | "before";
  /** Bases the bar and an outside name take, for lane packing. */
  occupiedStart: number;
  occupiedEnd: number;
  lane: number;
}

interface DragSession {
  mode: "center" | "start" | "end";
  pointerId: number;
  target: Element;
  startWindow: LocusLensWindow;
  fixedStartBp: number;
  fixedEndBp: number;
  lastAngle: number | null;
  lastClientX: number;
  continuousCenterBp: number;
  pixelsPerBp: number;
  latestClientX: number;
  latestClientY: number;
  boundaryDeltaBp: number;
}

let locusLensIdCounter = 0;

export function mountWorkbenchLocusLens(
  options: MountWorkbenchLocusLensOptions,
): WorkbenchLocusLensHandle {
  const { parent, plasmid } = options;
  if (plasmid.topology !== "circular") {
    throw new RangeError("Locus Lens is available for circular molecules only.");
  }
  if (!plasmid.sequence || plasmid.sequence.length !== plasmid.length) {
    throw new RangeError("Locus Lens requires a stored, length-matched sequence.");
  }

  const length = plasmid.length;
  const parentScrollTopBeforeOpen = parent.scrollTop;
  const id = `molbio-locus-lens-${++locusLensIdCounter}`;
  let fitWindow = initialWindowForRange(options.initialRange, length);
  let currentWindow = fitWindow;
  let contextRange: WorkbenchSelectedRange = { ...options.initialRange };
  let externalSelection = options.selection ? { ...options.selection } : null;
  let orientation: LocusLensOrientation = "forward";
  let destroyed = false;
  let overviewPaintRaf = 0;
  let ribbonPaintTimer = 0;
  let lastRibbonPaintAt = 0;
  let currentBasePitch = 10;
  let dragPaintRaf = 0;
  let edgeLabelPaintRaf = 0;
  let drag: DragSession | null = null;
  let resizeObserver: ResizeObserver | null = null;

  const root = document.createElement("section");
  root.id = id;
  root.className = "molbio-locus-lens";
  root.dataset.locusLens = "open";
  root.dataset.wheelZoom = "disabled";
  root.dataset.orientation = orientation;
  root.setAttribute("role", "region");
  root.setAttribute("aria-labelledby", `${id}-title`);
  root.setAttribute("tabindex", "-1");
  parent.appendChild(root);
  parent.classList.add("has-locus-lens");

  // The header names the window, then the features in it: a feature's name
  // never stands before the window's range, so it cannot read as its range.
  const header = div("molbio-locus-lens-header");
  const heading = div("molbio-locus-lens-heading");
  const title = document.createElement("h3");
  title.id = `${id}-title`;
  const readout = span("molbio-locus-lens-readout");
  title.append(span("molbio-locus-lens-eyebrow", "Lens"), " ", readout);
  const inView = span("molbio-locus-lens-in-view");
  let measureInView: ((text: string) => number) | null = null;
  let lastInViewNames: string[] = [];
  let lastInViewWidth = -1;
  // Names cut to "+N" stay readable by keyboard: the list is a focus stop with its label only while it is cut.
  const syncInViewAccess = (): void => {
    const cut = lastInViewNames.length > 0 && /\+\d+$/.test(inView.textContent ?? "");
    if (cut) {
      inView.setAttribute("role", "group");
      inView.tabIndex = 0;
    } else {
      inView.removeAttribute("role");
      inView.removeAttribute("tabindex");
    }
  };
  heading.append(title, inView);

  const ribbonSummary = span("molbio-locus-lens-ribbon-summary");
  heading.append(ribbonSummary);

  const controls = div("molbio-locus-lens-controls");
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "Locus Lens controls");
  const orientationGroup = div("molbio-locus-lens-orientation");
  orientationGroup.setAttribute("role", "group");
  orientationGroup.setAttribute("aria-label", "Sequence orientation");
  const forwardButton = segmentButton("Forward", "Forward strand", true);
  const reverseButton = segmentButton("Reverse", "Reverse-complement strand", false);
  orientationGroup.append(forwardButton, reverseButton);
  const zoomOut = iconButton("minus", "Show more bases");
  const fit = textButton("Fit", "Return to the selected locus frame");
  const zoomIn = iconButton("plus", "Show fewer bases");
  const close = iconButton("x", "Close Locus Lens");
  zoomOut.setAttribute("aria-keyshortcuts", "-");
  fit.setAttribute("aria-keyshortcuts", "0");
  zoomIn.setAttribute("aria-keyshortcuts", "+");
  close.setAttribute("aria-keyshortcuts", "Escape");
  close.classList.add("molbio-locus-lens-close");
  // One bar. Zoom is one outlined group, as on the map; Copy and Select in Sequence sit with the tools.
  const zoomGroup = div("molbio-locus-lens-zoom");
  zoomGroup.setAttribute("role", "group");
  zoomGroup.setAttribute("aria-label", "Zoom");
  zoomGroup.append(zoomOut, fit, zoomIn);
  const ribbonActions = div("molbio-locus-lens-ribbon-actions");
  const copyButton = iconTextButton("copy", "Copy", "Copy the visible strand");
  copyButton.classList.add("molbio-locus-lens-copy");
  const selectButton = iconTextButton("scan-line", "Select in Sequence", "Use this locus as the Workbench sequence selection");
  ribbonActions.append(copyButton, selectButton);
  controls.append(orientationGroup, zoomGroup, ribbonActions, close);
  header.append(heading, controls);
  root.appendChild(header);

  const body = div("molbio-locus-lens-body");

  const overview = div("molbio-locus-lens-overview");
  const overviewSvg = svgEl("svg", "molbio-locus-lens-overview-svg");
  overviewSvg.setAttribute("viewBox", `0 0 ${OVERVIEW_SIZE} ${OVERVIEW_SIZE}`);
  overviewSvg.setAttribute("role", "group");
  // SVG nodes are named through referenced <desc> elements: an SVG aria-label
  // crashes Obsidian's hover tooltip ("isShown is not a function").
  setSvgAccessibleLabel(overviewSvg, `${plasmid.name} overview. Drag the blue locus arc to move the inspection window.`, overviewSvg);
  const overviewBackbone = svgEl("circle", "molbio-locus-lens-backbone");
  overviewBackbone.setAttribute("cx", String(OVERVIEW_CX));
  overviewBackbone.setAttribute("cy", String(OVERVIEW_CY));
  overviewBackbone.setAttribute("r", String(OVERVIEW_BACKBONE_RADIUS));
  overviewSvg.appendChild(overviewBackbone);
  const featureLayer = svgEl("g", "molbio-locus-lens-feature-arcs");
  featureLayer.setAttribute("aria-hidden", "true");
  renderOverviewFeatures(featureLayer, plasmid);
  overviewSvg.appendChild(featureLayer);

  const locusArcHit = svgEl("path", "molbio-locus-lens-window-hit");
  locusArcHit.setAttribute("role", "slider");
  locusArcHit.setAttribute("tabindex", "0");
  setSvgAccessibleLabel(locusArcHit, "Move locus window around plasmid", overviewSvg);
  configurePositionSlider(locusArcHit, length);
  const locusArc = svgEl("path", "molbio-locus-lens-window-arc");
  locusArc.setAttribute("aria-hidden", "true");
  const startHandleHit = svgEl("circle", "molbio-locus-lens-endpoint-hit molbio-locus-lens-endpoint-hit--start");
  startHandleHit.setAttribute("r", "12");
  startHandleHit.setAttribute("role", "slider");
  startHandleHit.setAttribute("tabindex", "0");
  setSvgAccessibleLabel(startHandleHit, "Locus start", overviewSvg);
  configurePositionSlider(startHandleHit, length);
  const startHandle = svgEl("circle", "molbio-locus-lens-endpoint molbio-locus-lens-endpoint--start");
  startHandle.setAttribute("r", "5.5");
  startHandle.setAttribute("aria-hidden", "true");
  const endHandleHit = svgEl("circle", "molbio-locus-lens-endpoint-hit molbio-locus-lens-endpoint-hit--end");
  endHandleHit.setAttribute("r", "12");
  endHandleHit.setAttribute("role", "slider");
  endHandleHit.setAttribute("tabindex", "0");
  setSvgAccessibleLabel(endHandleHit, "Locus end", overviewSvg);
  configurePositionSlider(endHandleHit, length);
  const endHandle = svgEl("circle", "molbio-locus-lens-endpoint molbio-locus-lens-endpoint--end");
  endHandle.setAttribute("r", "5.5");
  endHandle.setAttribute("aria-hidden", "true");
  const centerGrip = svgEl("g", "molbio-locus-lens-center-grip");
  centerGrip.setAttribute("role", "slider");
  centerGrip.setAttribute("tabindex", "0");
  setSvgAccessibleLabel(centerGrip, "Drag handle: moves the lens window around the plasmid", overviewSvg);
  configurePositionSlider(centerGrip, length);
  const centerGripHit = svgEl("circle", "molbio-locus-lens-center-grip-hit");
  centerGripHit.setAttribute("r", "12");
  const centerGripCircle = svgEl("circle");
  centerGripCircle.setAttribute("r", "8");
  // Three grip bars across the direction of travel (turned with the window in paintOverview).
  const centerGripDots = svgEl("path");
  centerGripDots.setAttribute("d", "M -3 -2.5 h 6 M -3 0 h 6 M -3 2.5 h 6");
  centerGrip.append(centerGripHit, centerGripCircle, centerGripDots);
  // On the smaller ring the end handles' padding would cover the whole arc, so the order is: the painted
  // end dots first, then the arc and the grip, then the handles' padding under them.
  overviewSvg.append(
    startHandleHit,
    endHandleHit,
    locusArcHit,
    locusArc,
    startHandle,
    endHandle,
    centerGrip,
  );

  overview.appendChild(overviewSvg);
  body.appendChild(overview);

  const detail = div("molbio-locus-lens-detail");
  const contextNotice = div("molbio-locus-lens-context-notice");
  contextNotice.setAttribute("role", "status");
  const contextNoticeText = span("molbio-locus-lens-context-notice-text");
  const reframeButton = textButton("Reframe", "Reframe the lens to the current selection");
  contextNotice.append(contextNoticeText, reframeButton);
  detail.appendChild(contextNotice);

  const ribbonScroller = div("molbio-locus-lens-ribbon-scroll");
  ribbonScroller.setAttribute("tabindex", "0");
  ribbonScroller.setAttribute("aria-label", "Visible locus sequence");
  const ribbonCanvas = div("molbio-locus-lens-ribbon-canvas");
  const coordinateTrack = div("molbio-locus-lens-coordinate-track");
  const restrictionTrack = div("molbio-locus-lens-restriction-track");
  const featureTrack = div("molbio-locus-lens-feature-track");
  const forwardRow = sequenceRow("5′", "3′", "molbio-locus-lens-forward-row");
  const complementRow = sequenceRow("3′", "5′", "molbio-locus-lens-complement-row");
  ribbonCanvas.append(
    coordinateTrack,
    restrictionTrack,
    featureTrack,
    forwardRow.row,
    complementRow.row,
  );
  ribbonScroller.appendChild(ribbonCanvas);
  // One scrub control, the overview's arc (it has the keyboard too); the ribbon scrolls on its own.
  detail.append(ribbonScroller);
  body.appendChild(detail);
  root.appendChild(body);

  const srStatus = div("molbio-sr-only");
  srStatus.setAttribute("role", "status");
  srStatus.setAttribute("aria-live", "polite");
  root.appendChild(srStatus);

  function setWindow(next: LocusLensWindow, settled = false): void {
    if (destroyed) return;
    currentWindow = next;
    scheduleOverviewPaint();
    if (settled) {
      flushRibbonPaint();
      srStatus.textContent = `Locus ${formatWindowCoordinates(currentWindow)}; ${currentWindow.spanBp} base pairs.`;
    } else {
      scheduleRibbonPaint();
    }
  }

  function setSpan(nextSpan: number): void {
    setWindow(createLocusWindow(
      currentWindow.centerBp,
      clampLocusSpan(nextSpan, length),
      length,
    ), true);
  }

  function moveCenter(deltaBp: number): void {
    setWindow(createLocusWindow(
      normalizeLocusBp(currentWindow.centerBp + deltaBp, length),
      currentWindow.spanBp,
      length,
    ), true);
  }

  function resizeBoundary(boundary: "start" | "end", deltaBp: number): void {
    if (boundary === "start") {
      const candidate = normalizeLocusBp(currentWindow.startBp + deltaBp, length);
      const spanBp = clampLocusSpan(
        locusCircularDistanceForward(candidate, currentWindow.endBp, length) + 1,
        length,
      );
      const actualStart = normalizeLocusBp(currentWindow.endBp - spanBp + 1, length);
      setWindow(windowFromStartAndSpan(actualStart, spanBp, length), true);
      return;
    }
    const candidate = normalizeLocusBp(currentWindow.endBp + deltaBp, length);
    const spanBp = clampLocusSpan(
      locusCircularDistanceForward(currentWindow.startBp, candidate, length) + 1,
      length,
    );
    setWindow(windowFromStartAndSpan(currentWindow.startBp, spanBp, length), true);
  }

  function updateOrientation(next: LocusLensOrientation): void {
    if (orientation === next || destroyed) return;
    orientation = next;
    forwardButton.classList.toggle("is-active", orientation === "forward");
    reverseButton.classList.toggle("is-active", orientation === "reverse-complement");
    forwardButton.setAttribute("aria-pressed", String(orientation === "forward"));
    reverseButton.setAttribute("aria-pressed", String(orientation === "reverse-complement"));
    root.dataset.orientation = orientation;
    scheduleOverviewPaint();
    flushRibbonPaint();
    srStatus.textContent = orientation === "forward"
      ? "Showing the forward strand."
      : "Showing the reverse-complement strand.";
  }

  function scheduleOverviewPaint(): void {
    if (destroyed || overviewPaintRaf !== 0) return;
    overviewPaintRaf = window.requestAnimationFrame(() => {
      overviewPaintRaf = 0;
      paintOverview();
    });
  }

  function paintOverview(): void {
    if (destroyed) return;
    const windowPath = locusAnnularSectorPath(
      OVERVIEW_CX,
      OVERVIEW_CY,
      OVERVIEW_LENS_RADIUS - 3.5,
      OVERVIEW_LENS_RADIUS + 3.5,
      locusBpToAngle(currentWindow.startBp, length),
      locusBpToAngle(currentWindow.endBp + 1, length),
    );
    locusArc.setAttribute("d", windowPath);
    locusArcHit.setAttribute("d", windowPath);
    // On a short window the two end dots would cover the whole arc; they stand out from the ring by the
    // overlap, so the arc stays a drag target. At 130 bp and over on a 2.7 kb circle they sit on the arc as before.
    const dotRadius = OVERVIEW_LENS_RADIUS + endDotLift(currentWindow.spanBp, length);
    const startPoint = pointOnCircle(
      OVERVIEW_CX,
      OVERVIEW_CY,
      dotRadius,
      locusBpToAngle(currentWindow.startBp, length),
    );
    const endPoint = pointOnCircle(
      OVERVIEW_CX,
      OVERVIEW_CY,
      dotRadius,
      locusBpToAngle(currentWindow.endBp + 1, length),
    );
    const centerPoint = pointOnCircle(
      OVERVIEW_CX,
      OVERVIEW_CY,
      OVERVIEW_GRIP_RADIUS,
      locusBpToAngle(currentWindow.centerBp, length),
    );
    setCirclePosition(startHandleHit, startPoint);
    setCirclePosition(endHandleHit, endPoint);
    setCirclePosition(startHandle, startPoint);
    setCirclePosition(endHandle, endPoint);
    centerGrip.setAttribute("transform", `translate(${formatSvg(centerPoint.x)} ${formatSvg(centerPoint.y)})`);
    centerGripDots.setAttribute(
      "transform",
      `rotate(${formatSvg((locusBpToAngle(currentWindow.centerBp, length) * 180) / Math.PI)})`,
    );
    const coordinateText = formatWindowCoordinates(currentWindow);
    readout.textContent = `${coordinateText} · ${currentWindow.spanBp.toLocaleString()} bp`;
    // The readout's width sets the names' column; fit the names again when it changed.
    const inViewWidth = inView.clientWidth;
    if (inViewWidth !== lastInViewWidth && lastInViewWidth >= 0) {
      inView.textContent = inViewText(lastInViewNames, inViewWidth, (measureInView ??= textWidthMeasurer(inView, "", 2)));
      lastInViewWidth = inViewWidth;
      syncInViewAccess();
    }
    const contextTruncated = locusRangeLength(contextRange, length, "circular") > fitWindow.spanBp;
    // The header says the range; the summary says only what it adds. The strand toggle says the
    // strand, so the summary's line under the range says only where the window sits in a longer selection.
    const summaryText = selectionNote(contextRange, currentWindow, length);
    ribbonSummary.textContent = summaryText;
    ribbonSummary.setAttribute("aria-label", summaryText);
    root.dataset.contextTruncated = String(contextTruncated);
    root.dataset.startBp = String(currentWindow.startBp);
    root.dataset.endBp = String(currentWindow.endBp);
    root.dataset.spanBp = String(currentWindow.spanBp);
    locusArcHit.setAttribute("aria-valuenow", String(currentWindow.centerBp));
    locusArcHit.setAttribute("aria-valuetext", `Center ${currentWindow.centerBp}; ${coordinateText}`);
    centerGrip.setAttribute("aria-valuenow", String(currentWindow.centerBp));
    centerGrip.setAttribute("aria-valuetext", `Center ${currentWindow.centerBp}`);
    startHandleHit.setAttribute("aria-valuenow", String(currentWindow.startBp));
    startHandleHit.setAttribute("aria-valuetext", `Start ${currentWindow.startBp}`);
    endHandleHit.setAttribute("aria-valuenow", String(currentWindow.endBp));
    endHandleHit.setAttribute("aria-valuetext", `End ${currentWindow.endBp}`);
    syncContextNotice();
  }

  function scheduleRibbonPaint(): void {
    if (destroyed || ribbonPaintTimer !== 0) return;
    const elapsed = window.performance.now() - lastRibbonPaintAt;
    if (elapsed >= RIBBON_REPAINT_DELAY_MS) {
      paintRibbon();
      return;
    }
    ribbonPaintTimer = window.setTimeout(() => {
      ribbonPaintTimer = 0;
      paintRibbon();
    }, Math.max(0, RIBBON_REPAINT_DELAY_MS - elapsed));
  }

  function flushRibbonPaint(): void {
    window.clearTimeout(ribbonPaintTimer);
    ribbonPaintTimer = 0;
    paintRibbon();
  }

  function paintRibbon(): void {
    if (destroyed) return;
    lastRibbonPaintAt = window.performance.now();
    const projection = visibleLocusBases(
      plasmid.sequence!,
      currentWindow,
      orientation,
      "circular",
    );
    ribbonScroller.style.removeProperty("max-width");
    const availableWidth = Math.max(320, ribbonScroller.clientWidth || 720);
    const pitch = Math.max(8, Math.min(14, (availableWidth - 70) / Math.max(1, projection.positions.length)));
    currentBasePitch = pitch;
    const sequenceWidth = pitch * projection.positions.length;
    // When the bases scroll, the view is a whole number of bases wide and scrolling snaps to a base, so the
    // letter at either edge is drawn whole or not at all.
    const cut = ribbonScroller.clientWidth % pitch;
    if (sequenceWidth + 64 > ribbonScroller.clientWidth && cut > 0) ribbonScroller.style.maxWidth = `${ribbonScroller.offsetWidth - cut}px`;
    ribbonCanvas.style.setProperty("--molbio-locus-base-pitch", `${pitch.toFixed(2)}px`);
    ribbonCanvas.style.width = `${(sequenceWidth + 64).toFixed(2)}px`;

    renderCoordinateTrack(coordinateTrack, projection.positions);
    renderRestrictionTrack(
      restrictionTrack,
      projection.positions,
      options.restrictionSites ?? [],
      pitch,
      plasmid.length,
    );
    const inViewWidth = inView.clientWidth;
    const names = renderFeatureTrack(featureTrack, projection.positions, plasmid.features, orientation, pitch);
    const measure = (measureInView ??= textWidthMeasurer(inView, "", 2));
    inView.textContent = inViewText(names, inViewWidth, measure);
    lastInViewNames = names;
    lastInViewWidth = inViewWidth;
    inView.setAttribute("aria-label", names.length ? `In view: ${names.join(", ")}` : "No features in view");
    syncInViewAccess();
    renderSequenceCells(forwardRow.cells, projection.topSequence);
    renderSequenceCells(complementRow.cells, projection.bottomSequence);
    scheduleEdgeLabelPaint();
  }

  function syncContextNotice(): void {
    const selectionChanged = externalSelection !== null
      && !sameRange(externalSelection, contextRange);
    contextNotice.hidden = !selectionChanged;
    if (selectionChanged) {
      contextNoticeText.textContent = `Selection changed to ${contextLabel(externalSelection!)}.`;
    }
  }

  function scheduleEdgeLabelPaint(): void {
    if (destroyed || edgeLabelPaintRaf !== 0) return;
    edgeLabelPaintRaf = window.requestAnimationFrame(() => {
      edgeLabelPaintRaf = 0;
      const viewport = ribbonScroller.getBoundingClientRect();
      ribbonCanvas
        .querySelectorAll<HTMLElement>(
          ".molbio-locus-lens-coordinate-label, .molbio-locus-lens-restriction-label",
        )
        .forEach((label) => {
          const rect = label.getBoundingClientRect();
          label.classList.toggle(
            "is-viewport-clipped",
            rect.left < viewport.left + 2 || rect.right > viewport.right - 2,
          );
        });
    });
  }

  function pointerOverviewPoint(
    ev: Pick<PointerEvent, "clientX" | "clientY">,
  ): { x: number; y: number; angle: number; radius: number } | null {
    const ctm = overviewSvg.getScreenCTM();
    if (!ctm) return null;
    const point = overviewSvg.createSVGPoint();
    point.x = ev.clientX;
    point.y = ev.clientY;
    const local = point.matrixTransform(ctm.inverse());
    const x = local.x - OVERVIEW_CX;
    const y = local.y - OVERVIEW_CY;
    return {
      x: local.x,
      y: local.y,
      angle: Math.atan2(y, x),
      radius: Math.hypot(x, y),
    };
  }

  function pointerAngle(ev: Pick<PointerEvent, "clientX" | "clientY">): number | null {
    return pointerOverviewPoint(ev)?.angle ?? null;
  }

  function onOverviewEndpointPointerDown(ev: PointerEvent): void {
    if (destroyed || drag || ev.button !== 0) return;
    // On the smaller ring the endpoint reach covers the grip and most of the arc; a press on either keeps
    // its own move. A press on an end handle's own circle still resizes (its listener runs next).
    const pressed = ev.target instanceof Element ? ev.target : null;
    if (pressed && (pressed === locusArcHit || centerGrip.contains(pressed))) return;
    const point = pointerOverviewPoint(ev);
    if (!point) return;
    const coarsePointer = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    const targetRadius = coarsePointer ? 28 : 18;
    if (Math.abs(point.radius - OVERVIEW_LENS_RADIUS) > targetRadius) return;
    const startAngle = locusBpToAngle(currentWindow.startBp, length);
    const endAngle = locusBpToAngle(currentWindow.endBp + 1, length);
    const startDistance = Math.abs(shortestAngularDelta(startAngle, point.angle));
    const endDistance = Math.abs(shortestAngularDelta(endAngle, point.angle));
    const angularTarget = targetRadius / OVERVIEW_LENS_RADIUS;
    if (Math.min(startDistance, endDistance) > angularTarget) return;
    beginDrag(
      startDistance <= endDistance ? "start" : "end",
      ev,
      overviewSvg,
    );
  }

  function beginDrag(
    mode: DragSession["mode"],
    ev: PointerEvent,
    target: Element,
  ): void {
    if (destroyed || ev.button !== 0 || ev.isPrimary === false || drag) return;
    ev.preventDefault();
    ev.stopPropagation();
    const currentAngle = pointerAngle(ev);
    drag = {
      mode,
      pointerId: ev.pointerId,
      target,
      startWindow: currentWindow,
      fixedStartBp: currentWindow.startBp,
      fixedEndBp: currentWindow.endBp,
      lastAngle: currentAngle,
      lastClientX: ev.clientX,
      continuousCenterBp: currentWindow.centerBp,
      pixelsPerBp: Math.max(1, currentBasePitch),
      latestClientX: ev.clientX,
      latestClientY: ev.clientY,
      boundaryDeltaBp: 0,
    };
    try {
      (target as Element & { setPointerCapture?: (pointerId: number) => void })
        .setPointerCapture?.(ev.pointerId);
    } catch {
      // Window listeners below retain drag ownership when capture is unavailable.
    }
    root.classList.add("is-dragging");
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onWindowBlur);
  }

  function onPointerMove(ev: PointerEvent): void {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    ev.preventDefault();
    drag.latestClientX = ev.clientX;
    drag.latestClientY = ev.clientY;
    if (dragPaintRaf !== 0) return;
    dragPaintRaf = window.requestAnimationFrame(() => {
      dragPaintRaf = 0;
      paintDragFrame();
    });
  }

  function paintDragFrame(): void {
    const active = drag;
    if (!active || destroyed) return;
    const nextAngle = pointerAngle({
      clientX: active.latestClientX,
      clientY: active.latestClientY,
    } as PointerEvent);
    if (nextAngle === null) return;
    if (active.mode === "center") {
      if (active.lastAngle === null) active.lastAngle = nextAngle;
      const deltaAngle = shortestAngularDelta(active.lastAngle, nextAngle);
      active.lastAngle = nextAngle;
      active.continuousCenterBp += (deltaAngle / TAU) * length;
      setWindow(createLocusWindow(
        active.continuousCenterBp,
        active.startWindow.spanBp,
        length,
      ));
      return;
    }

    if (active.lastAngle === null) active.lastAngle = nextAngle;
    const boundaryDeltaAngle = shortestAngularDelta(active.lastAngle, nextAngle);
    active.lastAngle = nextAngle;
    active.boundaryDeltaBp += (boundaryDeltaAngle / TAU) * length;
    if (active.mode === "start") {
      const spanBp = clampLocusSpan(
        active.startWindow.spanBp - Math.round(active.boundaryDeltaBp),
        length,
      );
      const startBp = normalizeLocusBp(active.fixedEndBp - spanBp + 1, length);
      setWindow(windowFromStartAndSpan(startBp, spanBp, length));
      return;
    }

    const spanBp = clampLocusSpan(
      active.startWindow.spanBp + Math.round(active.boundaryDeltaBp),
      length,
    );
    setWindow(windowFromStartAndSpan(active.fixedStartBp, spanBp, length));
  }

  function finishDrag(ev: PointerEvent | null, cancelled: boolean): void {
    const active = drag;
    if (!active || (ev && ev.pointerId !== active.pointerId)) return;
    if (!cancelled && ev) {
      active.latestClientX = ev.clientX;
      active.latestClientY = ev.clientY;
      paintDragFrame();
    }
    if (dragPaintRaf !== 0) {
      window.cancelAnimationFrame(dragPaintRaf);
      dragPaintRaf = 0;
    }
    drag = null;
    root.classList.remove("is-dragging");
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    window.removeEventListener("blur", onWindowBlur);
    const captureTarget = active.target as Element & {
      hasPointerCapture?: (pointerId: number) => boolean;
      releasePointerCapture?: (pointerId: number) => void;
    };
    if (captureTarget.hasPointerCapture?.(active.pointerId)) {
      captureTarget.releasePointerCapture?.(active.pointerId);
    }
    if (cancelled) {
      setWindow(active.startWindow, true);
      srStatus.textContent = "Locus movement cancelled.";
    } else {
      setWindow(currentWindow, true);
    }
  }

  function onPointerUp(ev: PointerEvent): void {
    finishDrag(ev, false);
  }

  function onPointerCancel(ev: PointerEvent): void {
    finishDrag(ev, true);
  }

  function onLostPointerCapture(ev: PointerEvent): void {
    if (drag && ev.pointerId === drag.pointerId) {
      finishDrag(null, true);
    }
  }

  function onWindowBlur(): void {
    if (drag) finishDrag(null, true);
  }

  function handleCenterKeydown(ev: KeyboardEvent): void {
    const step = ev.shiftKey ? 10 : 1;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      moveCenter(-step);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      moveCenter(step);
    }
  }

  function handleBoundaryKeydown(boundary: "start" | "end", ev: KeyboardEvent): void {
    const step = ev.shiftKey ? 10 : 1;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      resizeBoundary(boundary, -step);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      resizeBoundary(boundary, step);
    }
  }

  function handleRootKeydown(ev: KeyboardEvent): void {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      options.onRequestClose();
      return;
    }
    if (isEditableTarget(ev.target)) return;
    if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      setSpan(currentWindow.spanBp - spanStep(currentWindow.spanBp));
    } else if (ev.key === "-") {
      ev.preventDefault();
      setSpan(currentWindow.spanBp + spanStep(currentWindow.spanBp));
    } else if (ev.key === "0") {
      ev.preventDefault();
      setWindow(fitWindow, true);
    }
  }

  locusArcHit.addEventListener("pointerdown", (ev) => beginDrag("center", ev, locusArcHit));
  overviewSvg.addEventListener("pointerdown", onOverviewEndpointPointerDown, { capture: true });
  centerGrip.addEventListener("pointerdown", (ev) => beginDrag("center", ev, centerGrip));
  startHandleHit.addEventListener("pointerdown", (ev) => beginDrag("start", ev, startHandleHit));
  endHandleHit.addEventListener("pointerdown", (ev) => beginDrag("end", ev, endHandleHit));
  startHandle.addEventListener("pointerdown", (ev) => beginDrag("start", ev, startHandle));
  endHandle.addEventListener("pointerdown", (ev) => beginDrag("end", ev, endHandle));
  startHandle.addEventListener("lostpointercapture", onLostPointerCapture);
  endHandle.addEventListener("lostpointercapture", onLostPointerCapture);
  locusArcHit.addEventListener("lostpointercapture", onLostPointerCapture);
  overviewSvg.addEventListener("lostpointercapture", onLostPointerCapture);
  centerGrip.addEventListener("lostpointercapture", onLostPointerCapture);
  startHandleHit.addEventListener("lostpointercapture", onLostPointerCapture);
  endHandleHit.addEventListener("lostpointercapture", onLostPointerCapture);
  locusArcHit.addEventListener("keydown", handleCenterKeydown);
  centerGrip.addEventListener("keydown", handleCenterKeydown);
  ribbonScroller.addEventListener("scroll", scheduleEdgeLabelPaint, { passive: true });
  startHandleHit.addEventListener("keydown", (ev) => handleBoundaryKeydown("start", ev));
  endHandleHit.addEventListener("keydown", (ev) => handleBoundaryKeydown("end", ev));
  root.addEventListener("keydown", handleRootKeydown);
  forwardButton.addEventListener("click", () => updateOrientation("forward"));
  reverseButton.addEventListener("click", () => updateOrientation("reverse-complement"));
  zoomOut.addEventListener("click", () => setSpan(currentWindow.spanBp + spanStep(currentWindow.spanBp)));
  zoomIn.addEventListener("click", () => setSpan(currentWindow.spanBp - spanStep(currentWindow.spanBp)));
  fit.addEventListener("click", () => setWindow(fitWindow, true));
  close.addEventListener("click", options.onRequestClose);
  reframeButton.addEventListener("click", () => {
    if (!externalSelection) return;
    contextRange = { ...externalSelection };
    fitWindow = initialWindowForRange(contextRange, length);
    setWindow(fitWindow, true);
  });
  copyButton.addEventListener("click", () => {
    const projection = visibleLocusBases(plasmid.sequence!, currentWindow, orientation, "circular");
    options.onCopySequence?.(projection.topSequence, orientation);
  });
  selectButton.addEventListener("click", () => {
    const committedRange: WorkbenchSelectedRange = {
      startBp: currentWindow.startBp,
      endBp: currentWindow.endBp,
      strand: orientation === "forward" ? "+" : "-",
      source: "external",
      kind: "range",
      label: "Locus Lens",
    };
    contextRange = { ...committedRange };
    externalSelection = { ...committedRange };
    syncContextNotice();
    scheduleOverviewPaint();
    options.onCommitRange?.(committedRange);
  });

  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (destroyed) return;
      scheduleRibbonPaint();
    });
    resizeObserver.observe(body);
    resizeObserver.observe(ribbonScroller);
  }

  function updateSelection(range: WorkbenchSelectedRange | null): void {
    externalSelection = range ? { ...range } : null;
    syncContextNotice();
  }

  function reframe(range: WorkbenchSelectedRange): void {
    contextRange = { ...range };
    externalSelection = { ...range };
    fitWindow = initialWindowForRange(contextRange, length);
    setWindow(fitWindow, true);
  }

  function focus(): void {
    if (!destroyed) root.focus({ preventScroll: true });
  }

  function destroy(destroyOptions: { restoreFocus?: boolean } = {}): void {
    if (destroyed) return;
    destroyed = true;
    if (drag) finishDrag(null, true);
    if (overviewPaintRaf !== 0) window.cancelAnimationFrame(overviewPaintRaf);
    if (dragPaintRaf !== 0) window.cancelAnimationFrame(dragPaintRaf);
    if (edgeLabelPaintRaf !== 0) window.cancelAnimationFrame(edgeLabelPaintRaf);
    window.clearTimeout(ribbonPaintTimer);
    resizeObserver?.disconnect();
    resizeObserver = null;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
    window.removeEventListener("blur", onWindowBlur);
    ribbonScroller.removeEventListener("scroll", scheduleEdgeLabelPaint);
    root.remove();
    if (!parent.querySelector(".molbio-locus-lens")) {
      parent.classList.remove("has-locus-lens");
    }
    if (parent.isConnected) {
      parent.scrollTop = Math.min(
        parentScrollTopBeforeOpen,
        Math.max(0, parent.scrollHeight - parent.clientHeight),
      );
    }
    if (destroyOptions.restoreFocus) {
      const target = options.opener.isConnected
        ? options.opener
        : options.resolveFocusFallback?.();
      target?.focus({ preventScroll: true });
    }
  }

  paintOverview();
  paintRibbon();
  updateSelection(externalSelection);
  window.requestAnimationFrame(() => {
    if (!destroyed) {
      const parentRect = parent.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      const rootTop = parent.scrollTop + rootRect.top - parentRect.top;
      const rootBottom = rootTop + rootRect.height;
      const visibleTop = parent.scrollTop;
      const visibleBottom = visibleTop + parent.clientHeight;
      if (rootTop < visibleTop || rootBottom > visibleBottom) {
        parent.scrollTop = Math.max(0, rootTop - 4);
      }
      focus();
    }
  });

  return {
    root,
    updateSelection,
    reframe,
    focus,
    destroy,
  };
}

function initialWindowForRange(
  range: LocusLensRange,
  sequenceLength: number,
): LocusLensWindow {
  const selectedLength = locusRangeLength(range, sequenceLength, "circular");
  const spanBp = clampLocusSpan(
    Math.min(
      DEFAULT_MAX_SPAN_BP,
      Math.max(DEFAULT_MIN_SPAN_BP, selectedLength + 24),
    ),
    sequenceLength,
  );
  const flank = selectedLength < spanBp
    ? Math.min(12, Math.floor((spanBp - selectedLength) / 2))
    : selectedLength > spanBp
      ? 12
      : 0;
  const startBp = normalizeLocusBp(range.startBp - flank, sequenceLength);
  return windowFromStartAndSpan(startBp, spanBp, sequenceLength);
}

function windowFromStartAndSpan(
  startBp: number,
  spanBp: number,
  sequenceLength: number,
): LocusLensWindow {
  const span = clampLocusSpan(spanBp, sequenceLength);
  const normalizedStart = normalizeLocusBp(startBp, sequenceLength);
  const centerBp = normalizeLocusBp(
    normalizedStart + Math.floor((span - 1) / 2),
    sequenceLength,
  );
  return createLocusWindow(centerBp, span, sequenceLength, "circular");
}

function spanStep(spanBp: number): number {
  if (spanBp <= 80) return 10;
  if (spanBp <= 200) return 20;
  return 50;
}

function formatWindowCoordinates(window: LocusLensWindow): string {
  return window.segments
    .map((segment) => `${segment.startBp.toLocaleString()}..${segment.endBp.toLocaleString()}`)
    .join(" + ");
}

function contextLabel(range: Pick<WorkbenchSelectedRange, "label" | "kind" | "startBp" | "endBp">): string {
  if (range.label?.trim()) return range.label.trim();
  if (range.kind === "restriction-site") return "Restriction locus";
  if (range.startBp === range.endBp) return `Base ${range.startBp.toLocaleString()}`;
  return `Bases ${range.startBp.toLocaleString()}..${range.endBp.toLocaleString()}`;
}

/** How far (px) the end dots stand out from the ring so two dots never cover a short arc. */
export function endDotLift(spanBp: number, sequenceLength: number): number {
  const arcPx = (spanBp / sequenceLength) * TAU * OVERVIEW_LENS_RADIUS;
  return Math.min(END_DOT_LIFT_MAX_PX, Math.max(0, END_DOT_CLEAR_PX - arcPx));
}

/** Where the window sits in the selection it was opened for; empty when it shows all of it or none. */
export function selectionNote(selection: LocusLensRange, view: LocusLensRange, sequenceLength: number): string {
  const inRange = (bp: number, range: LocusLensRange): boolean =>
    locusCircularDistanceForward(range.startBp, bp, sequenceLength)
      <= locusCircularDistanceForward(range.startBp, range.endBp, sequenceLength);
  const selectionLength = locusRangeLength(selection, sequenceLength, "circular");
  const viewLength = locusRangeLength(view, sequenceLength, "circular");
  // A view of the whole molecule holds the whole selection, wherever the molecule's start falls in it.
  if (viewLength >= sequenceLength) return "";
  const hasStart = inRange(selection.startBp, view);
  const hasEnd = inRange(selection.endBp, view);
  // Whole selection in view: from the window's start, the selection's start comes before its end.
  const offset = (bp: number): number => locusCircularDistanceForward(view.startBp, bp, sequenceLength);
  if (hasStart && hasEnd && offset(selection.startBp) <= offset(selection.endBp) && viewLength >= selectionLength) return "";
  if (hasStart && hasEnd) return `Both ends of the ${selectionLength.toLocaleString()} bp selection`;
  const what = `${selectionLength.toLocaleString()} bp selection`;
  if (hasStart) return `Start of the ${what}`;
  if (hasEnd) return `End of the ${what}`;
  if (inRange(view.startBp, selection)) return `Inside the ${what}`;
  return "";
}

function sameRange(a: LocusLensRange, b: LocusLensRange): boolean {
  return a.startBp === b.startBp && a.endBp === b.endBp;
}

function renderOverviewFeatures(parent: SVGGElement, plasmid: Plasmid): void {
  for (const [index, feature] of plasmid.features.entries()) {
    const path = svgEl("path", "molbio-locus-lens-feature-arc");
    path.dataset.featureKey = String(index);
    path.setAttribute(
      "d",
      locusAnnularSectorPath(
        OVERVIEW_CX,
        OVERVIEW_CY,
        OVERVIEW_FEATURE_RADIUS - 4.5,
        OVERVIEW_FEATURE_RADIUS + 4.5,
        locusBpToAngle(feature.start, plasmid.length),
        locusBpToAngle(feature.end + 1, plasmid.length),
      ),
    );
    path.style.fill = feature.color ?? `var(${colorVarForFeature(index)})`;
    parent.appendChild(path);
  }
}

function renderCoordinateTrack(parent: HTMLElement, positions: readonly number[]): void {
  parent.replaceChildren();
  if (positions.length === 0) return;
  const tickCount = Math.min(5, positions.length);
  for (let index = 0; index < tickCount; index += 1) {
    const offset = tickCount === 1
      ? 0
      : Math.round((index / (tickCount - 1)) * (positions.length - 1));
    const tick = div("molbio-locus-lens-coordinate-tick");
    tick.style.left = `${percentageForBaseCenter(offset, positions.length)}%`;
    tick.appendChild(span("molbio-locus-lens-coordinate-label", positions[offset].toLocaleString()));
    parent.appendChild(tick);
  }
}

function renderRestrictionTrack(
  parent: HTMLElement,
  positions: readonly number[],
  sites: readonly RestrictionSite[],
  pitch: number,
  plasmidLength: number,
): void {
  parent.replaceChildren();
  if (positions.length === 0 || sites.length === 0) {
    parent.hidden = true;
    return;
  }
  const positionToOffset = new Map<number, number>();
  positions.forEach((bp, offset) => {
    if (!positionToOffset.has(bp)) positionToOffset.set(bp, offset);
  });
  const visible = sites
    .map((site) => ({ site, offset: positionToOffset.get(site.position) }))
    .filter((entry): entry is { site: RestrictionSite; offset: number } => entry.offset !== undefined)
    .sort((a, b) => a.offset - b.offset);
  parent.hidden = visible.length === 0;
  if (visible.length === 0) return;
  // One row of names: a name shows when it clears the last one. A site left
  // unnamed keeps a tick and is counted in "+N more", whose tooltip names it.
  const basePx = Math.max(1, pitch);
  const placeNames = (reserveBases: number): Map<number, "start" | "end"> => {
    const placed = new Map<number, "start" | "end">();
    const end = positions.length - reserveBases;
    let lastLabelEnd = Number.NEGATIVE_INFINITY;
    visible.forEach(({ site, offset }, index) => {
      const labelBases = Math.ceil((site.enzyme.name.length * 7 + 8) / basePx);
      const alignEnd = offset + labelBases >= end;
      const labelStart = alignEnd ? offset - labelBases : offset;
      if (labelStart > lastLabelEnd && offset < end) {
        placed.set(index, alignEnd ? "end" : "start");
        lastLabelEnd = alignEnd ? offset : offset + labelBases;
      }
    });
    return placed;
  };
  let placed = placeNames(0);
  if (placed.size < visible.length) {
    placed = placeNames(Math.ceil((`+${visible.length} more`.length * 7 + 8) / basePx));
  }
  const unnamed: string[] = [];
  visible.forEach(({ site, offset }, index) => {
    const tick = div("molbio-locus-lens-restriction-site");
    tick.style.left = `${percentageForBaseCenter(offset, positions.length)}%`;
    tick.title = site.enzyme.digestUnavailableReason
      ? recognitionOnlySiteDescription(site, plasmidLength)
      : `${site.enzyme.name} · ${site.enzyme.recognition} · bp ${site.position}`;
    const align = placed.get(index);
    // A cut site has a cut mark; a recognition-only site has no cut, so it gets a muted tick when its name is left out.
    if (!site.enzyme.digestUnavailableReason) tick.appendChild(span("molbio-locus-lens-restriction-mark"));
    else if (align === undefined) tick.appendChild(span("molbio-locus-lens-restriction-recognition"));
    if (align === undefined) {
      if (!unnamed.includes(site.enzyme.name)) unnamed.push(site.enzyme.name);
    } else {
      const label = span("molbio-locus-lens-restriction-label", site.enzyme.name);
      label.dataset.align = align;
      tick.appendChild(label);
    }
    parent.appendChild(tick);
  });
  const unnamedCount = visible.length - placed.size;
  if (unnamedCount > 0) {
    const more = span("molbio-locus-lens-restriction-more", `+${unnamedCount} more`);
    setTooltip(more, `${unnamedCount} site${unnamedCount === 1 ? "" : "s"} not named here: ${unnamed.join(", ")}`);
    parent.appendChild(more);
  }
}

function renderFeatureTrack(
  parent: HTMLElement,
  positions: readonly number[],
  features: readonly Feature[],
  orientation: LocusLensOrientation,
  pitch: number,
): string[] {
  parent.replaceChildren();
  const measure = featureLabelMeasurer(parent);
  const runs = buildFeatureRuns(positions, features, pitch, measure, orientation === "reverse-complement");
  const visibleRuns = runs.filter((run) => run.lane < FEATURE_LANE_LIMIT);
  const hiddenCount = runs.length - visibleRuns.length;
  const laneCount = Math.max(1, Math.min(
    FEATURE_LANE_LIMIT,
    visibleRuns.reduce((max, run) => Math.max(max, run.lane + 1), 0),
  ));
  parent.style.setProperty("--molbio-locus-feature-lanes", String(laneCount));
  const names: string[] = [];
  for (const run of runs) {
    const name = run.feature.name || "Unnamed feature";
    if (!names.includes(name)) names.push(name);
  }
  for (const run of visibleRuns) {
    const bar = div("molbio-locus-lens-feature");
    const displayStrand = orientation === "reverse-complement" && run.feature.strand !== 0
      ? run.feature.strand * -1
      : run.feature.strand;
    bar.dataset.strand = String(displayStrand);
    bar.dataset.featureKey = String(run.featureIndex);
    bar.style.left = `${percentageForBoundary(run.startOffset, positions.length)}%`;
    bar.style.width = `${percentageForLength(
      run.endOffset - run.startOffset + 1,
      positions.length,
    )}%`;
    const top = `calc(${run.lane} * var(--molbio-locus-feature-lane-height, 20px))`;
    bar.style.top = top;
    bar.style.setProperty(
      "--molbio-locus-feature-color",
      run.feature.color ?? `var(${colorVarForFeature(run.featureIndex)})`,
    );
    // Only a palette hue has a known fill, so only its name takes the dark theme's lighter fill and page-ground ink.
    if (!run.feature.color) bar.classList.add("is-palette");
    const name = run.feature.name || "Unnamed feature";
    bar.setAttribute("aria-label", `${run.feature.name || "Unnamed feature"} · ${run.feature.start}..${run.feature.end}`);
    const label = span("molbio-locus-lens-feature-label", featureLabelText(name));
    parent.appendChild(bar);
    if (run.labelSide === "inside") {
      bar.appendChild(label);
      continue;
    }
    // A name wider than its bar sits whole beside it, in the room the lanes kept for it.
    label.classList.add("is-outside");
    label.dataset.side = run.labelSide;
    label.setAttribute("aria-hidden", "true");
    label.style.top = top;
    const edge = run.labelSide === "after"
      ? percentageForBoundary(run.endOffset + 1, positions.length)
      : percentageForBoundary(run.startOffset, positions.length);
    label.style.left = `calc(${edge}% ${run.labelSide === "after" ? "+" : "-"} ${FEATURE_LABEL_GAP_PX}px)`;
    parent.appendChild(label);
  }
  if (hiddenCount > 0) {
    const more = span("molbio-locus-lens-feature-more", `+${hiddenCount} more`);
    const hiddenNames = [...new Set(runs.filter((run) => run.lane >= FEATURE_LANE_LIMIT).map((run) => run.feature.name || "Unnamed feature"))];
    setTooltip(
      more,
      `${hiddenCount} overlapping feature segment${hiddenCount === 1 ? "" : "s"} not shown here: ${hiddenNames.join(", ")}`,
    );
    parent.appendChild(more);
  }
  return names;
}

/** A name over 24 characters ends in an ellipsis; the bar's aria-label keeps it whole. Counts and cuts whole characters. */
export function featureLabelText(name: string): string {
  const characters = Array.from(name);
  return characters.length > FEATURE_LABEL_MAX_CHARACTERS
    ? `${characters.slice(0, FEATURE_LABEL_MAX_CHARACTERS - 1).join("").trimEnd()}…`
    : name;
}

/** Whole names, as many as fit in `width`, then "+N" for the rest; all of them when the width is unknown. */
export function inViewText(names: readonly string[], width: number, measure: (text: string) => number): string {
  const text = (shown: number): string => {
    const rest = names.length - shown;
    return [names.slice(0, shown).join(", "), rest > 0 ? `+${rest}` : ""].filter(Boolean).join(" ");
  };
  if (!(width > 0)) return text(names.length);
  let shown = names.length;
  while (shown > 0 && measure(text(shown)) > width) shown -= 1;
  return text(shown);
}

/** Width in px of text drawn in `el`'s font, plus `extraPx`; a rough per-character width without a canvas. */
function textWidthMeasurer(el: HTMLElement, weight: string, extraPx = 0): (text: string) => number {
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  const context = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(1, 1).getContext("2d")
    : null;
  if (context) context.font = `${weight || style?.fontWeight || "400"} ${style?.fontSize || "12px"} ${style?.fontFamily || "sans-serif"}`;
  return (text) => Math.ceil(context ? context.measureText(text).width : Array.from(text).length * 7) + extraPx;
}

/** Width in px of a feature name as the bar draws it (11 px semibold), padding included. */
function featureLabelMeasurer(parent: HTMLElement): (text: string) => number {
  const style = parent.ownerDocument.defaultView?.getComputedStyle(parent);
  const size = style?.getPropertyValue("--molbio-fs-2xs").trim() || "11px";
  const context = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(1, 1).getContext("2d")
    : null;
  if (context) context.font = `600 ${size} ${style?.fontFamily || "sans-serif"}`;
  return (text) => Math.ceil(context ? context.measureText(text).width : Array.from(text).length * 7) + 2 * FEATURE_LABEL_PADDING_PX;
}

export function buildFeatureRuns(
  positions: readonly number[],
  features: readonly Feature[],
  pitch: number,
  measure: (text: string) => number,
  reversed = false,
): FeatureRun[] {
  const raw: Omit<FeatureRun, "lane">[] = [];
  const count = positions.length;
  const basePx = Math.max(1, pitch);
  for (const [featureIndex, feature] of features.entries()) {
    let runStart: number | null = null;
    for (let offset = 0; offset <= count; offset += 1) {
      const inside = offset < count && featureContainsBp(feature, positions[offset]);
      if (inside && runStart === null) runStart = offset;
      if (!inside && runStart !== null) {
        const endOffset = offset - 1;
        const labelPx = measure(featureLabelText(feature.name || "Unnamed feature"));
        const labelBases = Math.ceil((labelPx + FEATURE_LABEL_GAP_PX) / basePx);
        let labelSide: FeatureRun["labelSide"] = "inside";
        let occupiedStart = runStart;
        let occupiedEnd = endOffset;
        // The name goes on the bar's 3' side, so Reverse mirrors the packing and keeps the lane count.
        if (labelPx > (endOffset - runStart + 1) * basePx - 2) { // the bar's two border pixels
          const after = reversed ? runStart - labelBases < 0 : endOffset + labelBases < count;
          if (after) {
            labelSide = "after";
            occupiedEnd = endOffset + labelBases;
          } else {
            labelSide = "before";
            occupiedStart = runStart - labelBases;
          }
        }
        raw.push({ feature, featureIndex, startOffset: runStart, endOffset, labelSide, occupiedStart, occupiedEnd });
        runStart = null;
      }
    }
  }
  // Names beside their bars may take room in a lane, but never hide a bar: if
  // that packing would push any bar past the lane limit, every bar packs by its
  // own extent and keeps its name inside, as before (so "+N more" counts only
  // segments that overlap).
  const withNames = packFeatureRuns(raw, (run) => [run.occupiedStart, run.occupiedEnd]);
  if (withNames.every((run) => run.lane < FEATURE_LANE_LIMIT)) return withNames;
  return packFeatureRuns(
    raw.map((run) => ({ ...run, labelSide: "inside" as const, occupiedStart: run.startOffset, occupiedEnd: run.endOffset })),
    (run) => [run.startOffset, run.endOffset],
  );
}

function packFeatureRuns(
  raw: Omit<FeatureRun, "lane">[],
  extent: (run: Omit<FeatureRun, "lane">) => [number, number],
): FeatureRun[] {
  const sorted = [...raw].sort((a, b) =>
    extent(a)[0] - extent(b)[0]
    || (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset),
  );
  const laneEnds: number[] = [];
  return sorted.map((run) => {
    const [start, end] = extent(run);
    let lane = laneEnds.findIndex((endOffset) => endOffset < start);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = end;
    return { ...run, lane };
  });
}

function featureContainsBp(feature: Feature, bp: number): boolean {
  return feature.start <= feature.end
    ? bp >= feature.start && bp <= feature.end
    : bp >= feature.start || bp <= feature.end;
}

function renderSequenceCells(parent: HTMLElement, sequence: string): void {
  const fragment = document.createDocumentFragment();
  for (const base of sequence) {
    const cell = span(`molbio-locus-lens-base molbio-locus-lens-base--${base.toLowerCase()}`, base);
    fragment.appendChild(cell);
  }
  parent.replaceChildren(fragment);
}

function sequenceRow(
  leftLabel: string,
  rightLabel: string,
  className: string,
): { row: HTMLElement; cells: HTMLElement } {
  const row = div(`molbio-locus-lens-sequence-row ${className}`);
  const left = span("molbio-locus-lens-strand-end", leftLabel);
  const cells = div("molbio-locus-lens-sequence-cells");
  const right = span("molbio-locus-lens-strand-end", rightLabel);
  row.append(left, cells, right);
  return { row, cells };
}

function segmentButton(
  text: string,
  ariaLabel: string,
  active: boolean,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "molbio-locus-lens-segment-button";
  button.textContent = text;
  button.setAttribute("aria-label", ariaLabel);
  button.setAttribute("aria-pressed", String(active));
  button.classList.toggle("is-active", active);
  return button;
}

function textButton(text: string, ariaLabel: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "molbio-locus-lens-button";
  button.textContent = text;
  button.setAttribute("aria-label", ariaLabel);
  return button;
}

function configurePositionSlider(element: Element, sequenceLength: number): void {
  element.setAttribute("aria-valuemin", "1");
  element.setAttribute("aria-valuemax", String(sequenceLength));
  element.setAttribute("aria-orientation", "horizontal");
  element.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight");
}

function iconButton(icon: string, ariaLabel: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "molbio-locus-lens-button molbio-locus-lens-button--icon";
  button.setAttribute("aria-label", ariaLabel);
  setIcon(button, icon);
  return button;
}

function iconTextButton(icon: string, text: string, ariaLabel: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "molbio-locus-lens-button molbio-locus-lens-button--text";
  button.setAttribute("aria-label", ariaLabel);
  const iconEl = span("molbio-locus-lens-button-icon");
  setIcon(iconEl, icon);
  button.append(iconEl, span("molbio-locus-lens-button-label", text));
  return button;
}

function div(className: string): HTMLDivElement {
  const element = document.createElement("div");
  element.className = className;
  return element;
}

function span(className: string, text?: string): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  className?: string,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag);
  if (className) element.setAttribute("class", className);
  return element;
}

function pointOnCircle(
  cx: number,
  cy: number,
  radius: number,
  angle: number,
): { x: number; y: number } {
  return {
    x: cx + radius * Math.cos(angle),
    y: cy + radius * Math.sin(angle),
  };
}

function setCirclePosition(
  circle: SVGCircleElement,
  point: { x: number; y: number },
): void {
  circle.setAttribute("cx", formatSvg(point.x));
  circle.setAttribute("cy", formatSvg(point.y));
}

function formatSvg(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : "0";
}

function percentageForBoundary(offset: number, count: number): number {
  if (count <= 0) return 0;
  return (Math.max(0, Math.min(count, offset)) / count) * 100;
}

function percentageForBaseCenter(offset: number, count: number): number {
  if (count <= 0) return 0;
  return ((Math.max(0, Math.min(count - 1, offset)) + 0.5) / count) * 100;
}

function percentageForLength(length: number, count: number): number {
  if (count <= 0) return 0;
  return (Math.max(0, Math.min(count, length)) / count) * 100;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : null;
  return Boolean(element?.closest("input, textarea, select, [contenteditable='true']"));
}
