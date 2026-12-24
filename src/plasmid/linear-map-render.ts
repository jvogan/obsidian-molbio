/**
 * linear-map-render.ts — Linear horizontal restriction map renderer.
 *
 * Produces a DOM tree (or SVG string) showing:
 *   1. Top track:    enzyme tick marks as vertical lines with rotated names.
 *   2. Middle track: feature boxes colored by type.
 *   3. Bottom track: fragment-length labels between ticks, plus a bp scale ruler.
 *
 * Zero imports from Obsidian — unit-testable in plain Node.
 */

import { applyInlineMapInk, wireInlineMapInkListeners } from "../view/svg-export-style";
import type { Feature, Plasmid } from "./types";
import type { RestrictionSite, Enzyme } from "./restrict";
import { recognitionOnlySiteDescription } from "./restrict";
import { enzymeTextWidth, fitMapText, mapTextWidth, graphemes, wrapGraphemes, wrapGraphemeWords } from "../util/graphemes";
import { colorVarForFeature, featureClassForType } from "./colors";
import {
  relativeRestrictionTypeIIsCutOffset,
  restrictionCutGeometry,
  restrictionCutId,
  type RestrictionCutGeometry,
} from "./digest";
import { resolveFeatureShape } from "./feature-shapes";
import { formatBpRange, formatGenBankNumber } from "./format-range";
import { featureRangesOverlap, featureSpanLength, type LaneAssignment } from "./feature-stack";
import { isWholeRecordSourceFeature } from "./display-features";
import { canonicalizeSvgExportIds, setSvgAccessibleLabel } from "../util/svg-accessible-label";
import type { MapPrimerSite } from "./primer-binding-scan";
import { wirePrimerArrow } from "./primer-arrow-interaction";
import { isMapZoomWheel, mapWheelZoomFactor, rangeCoveringFeature, setMapSelectionAside } from "./map-input";

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

export interface LinearMapRenderOptions {
  plasmid: Plasmid;
  /** Selected enzymes to show tick marks for. */
  enzymes: Enzyme[];
  /** Pre-computed restriction sites for the selected enzymes. */
  sites: RestrictionSite[];
  /** Share one overflow list for cut and feature names in the Workbench. */
  combineHiddenNames?: boolean;
  /** Width of the SVG in px. Default: 900. */
  width?: number;
  /** Soft feature-lane budget. Default: 8; protected annotations may exceed it. */
  maxFeatureLanes?: number;
  /** Let name rows grow so a zoomable map retains every Fit name. */
  preserveFeatureNames?: boolean;
  /** Selection/caret ranges keep every intersecting annotation visible. */
  selectedRange?: { startBp: number; endBp: number } | null;
  selectedFeatureId?: string | null;
  /** Whether to show feature boxes in the middle track. Default: true. */
  showFeatures?: boolean;
  /** Whether to show fragment-length labels between tick marks. Default: true. */
  showFragmentLengths?: boolean;
  /** Include cut names and their overflow list in portable output. Default: true. */
  includeRestrictionLabels?: boolean;
  /** Draw a whole-record GenBank `source` as a feature bar. Default: false. */
  showSourceFeature?: boolean;
  /** Library primer binding sites, drawn as named arrows under the features. */
  primerSites?: readonly MapPrimerSite[];
  /** Optional click handler for enzyme tick marks. */
  onTickClick?: (site: RestrictionSite, target: LinearMapRestrictionTarget) => void;
  /** Optional stable feature id generator for host apps that sync selection. */
  featureIdForIndex?: (feature: Feature, index: number) => string;
  /** Optional click handler for feature boxes. */
  onFeatureClick?: (feature: Feature, featureId?: string) => void;
  /** Inclusive 1-based range selected by dragging on the linear rail. */
  onSelectRange?: (startBp: number, endBp: number) => void;
  /** Told the range a drag covers as it changes, and `null` when the drag ends, so the host can show it live. */
  onRangePreview?: (range: { startBp: number; endBp: number } | null) => void;
  /**
   * The current selection, which Shift + click or drag extends. A wrapped
   * (origin-spanning) selection is not extended on the linear rail.
   */
  selectionRange?: () => { startBp: number; endBp: number } | null;
  /** Modifier-wheel zoom; the host owns zoom state and persistence. */
  onZoomWheel?: (factor: number, anchorFraction: number) => void;
  /**
   * Open the list of cuts whose names did not fit. With this and onTickClick,
   * the "+N names" note is a keyboard-reachable button; the host lists each
   * hidden enzyme with its cut position, and choosing one should call the
   * same selection path as onTickClick.
   */
  onHiddenNamesOpen?: (
    hidden: Array<{ site: RestrictionSite; target: LinearMapRestrictionTarget }>,
    anchor: SVGElement,
    features?: Array<{ feature: Feature; featureId?: string }>,
  ) => void;
  /** The owning view will resolve in-band label ink after finishing its own SVG updates. */
  deferInlineMapInk?: boolean;
  /**
   * Open the list of features past the lane cap. With this and
   * onFeatureClick, the "+N more" note is a keyboard-reachable button; the
   * host lists each hidden feature, and choosing one should call the same
   * selection path as onFeatureClick.
   */
  onHiddenFeaturesOpen?: (
    hidden: Array<{ feature: Feature; featureId?: string }>,
    anchor: SVGElement,
  ) => void;
}

export interface LinearMapRestrictionTarget {
  restrictId: string;
  enzymeName: string;
  cutPosition: number;
  recognitionStart: number;
  recognitionEnd: number;
  topCutPosition: number;
  bottomCutPosition: number;
  overhangKind: RestrictionCutGeometry["overhangKind"];
  overhangLength: number;
  typeIIs: boolean;
  typeIIsTopOffset: number | null;
  typeIIsBottomOffset: number | null;
}

export interface LinearMapDigestFragmentSpan {
  /** First drawn coordinate on the linearized map. */
  leftBp: number;
  /** Last drawn coordinate on the linearized map. */
  rightBp: number;
  /** Biological fragment length; this is not inferred from pixel span. */
  lengthBp: number;
  /** Circular origin-spanning fragment represented on one end of the rail. */
  isWrap: boolean;
}

export interface LinearMapIdentityLabel {
  /** Visible label, shortened with a Unicode ellipsis when needed. */
  displayName: string;
  /** Whether the visible label differs from the complete construct name. */
  truncated: boolean;
  /** Conservative rendered-width estimate used by the SVG layout. */
  estimatedWidth: number;
}

/** Maximum restriction markers emitted into one linear-map SVG. */
export const LINEAR_RESTRICTION_MARKER_HARD_CAP = 512;

/**
 * Fit a construct identity into the map header without relying on DOM layout
 * reads. The estimate is intentionally conservative for wide glyphs so a
 * narrow Workbench never clips an unbroken user-supplied construct name.
 */
export function fitLinearMapIdentityName(
  name: string,
  maxWidth: number,
): LinearMapIdentityLabel {
  const fullName = String(name ?? "");
  const availableWidth = Math.max(1, Number.isFinite(maxWidth) ? maxWidth : 1);
  const displayName = fitMapText(fullName, availableWidth, 12);
  return { displayName, truncated: displayName !== fullName, estimatedWidth: mapTextWidth(displayName, 12) };
}

/**
 * Marker budget derived from the rendered width. Dense maps aggregate sites
 * that cannot be distinguished at the current pixel scale rather than
 * creating thousands of overlapping SVG nodes and tab stops.
 */
export function linearRestrictionMarkerBudget(width: number): number {
  const usableWidth = Math.max(1, Number.isFinite(width) ? width - 2 * 40 : 1);
  return Math.max(
    24,
    Math.min(LINEAR_RESTRICTION_MARKER_HARD_CAP, Math.floor(usableWidth / 12)),
  );
}

/**
 * Compute fragment labels from top-strand nick positions.
 *
 * Linear cut positions mean "after this base", so the first fragment has
 * length `cut1`, not `cut1 - 1`; the final fragment has `length - lastCut`.
 * Keeping this arithmetic in one pure helper makes the map agree with
 * `simulateDigest` and guarantees that fragment lengths tile the molecule.
 */
export function computeLinearMapDigestFragmentSpans(
  sequenceLength: number,
  topology: Plasmid["topology"],
  cutPositions: readonly number[],
): LinearMapDigestFragmentSpan[] {
  const length = Math.max(0, Math.floor(sequenceLength));
  if (length === 0) return [];
  const cuts = [...new Set(
    cutPositions
      .filter((position) => Number.isFinite(position))
      .map((position) => Math.max(1, Math.min(length, Math.round(position)))),
  )].sort((a, b) => a - b);
  if (cuts.length === 0) return [];

  if (topology === "circular") {
    const spans: LinearMapDigestFragmentSpan[] = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      spans.push({
        leftBp: cuts[i],
        rightBp: cuts[i + 1],
        lengthBp: cuts[i + 1] - cuts[i],
        isWrap: false,
      });
    }
    const firstCut = cuts[0];
    const lastCut = cuts[cuts.length - 1];
    const wrapLength = (length - lastCut) + firstCut;
    const rightDrawSpan = length - lastCut;
    const leftDrawSpan = firstCut - 1;
    spans.push(rightDrawSpan >= leftDrawSpan
      ? { leftBp: lastCut, rightBp: length, lengthBp: wrapLength, isWrap: true }
      : { leftBp: 1, rightBp: firstCut, lengthBp: wrapLength, isWrap: true });
    return spans;
  }

  const spans: LinearMapDigestFragmentSpan[] = [];
  let priorCut = 0;
  for (const cut of cuts) {
    spans.push({
      leftBp: priorCut === 0 ? 1 : priorCut,
      rightBp: cut,
      lengthBp: cut - priorCut,
      isWrap: false,
    });
    priorCut = cut;
  }
  spans.push({
    leftBp: priorCut,
    rightBp: length,
    lengthBp: length - priorCut,
    isWrap: false,
  });
  return spans.filter((span) => span.lengthBp > 0);
}

/**
 * Render the linear restriction map into `container`, replacing any
 * previous content.
 */
export function renderLinearRestrictionMap(
  container: HTMLElement,
  options: LinearMapRenderOptions,
): void {
  // Clear previous render.
  while (container.firstChild) container.removeChild(container.firstChild);

  const svg = buildSvgElement(options);
  container.appendChild(svg);
  if (!options.deferInlineMapInk) applyInlineMapInk(svg);
  wireInlineMapInkListeners(svg);
}

/**
 * Serialize the linear restriction map to an SVG string (for copy-to-clipboard
 * or file export). Generates a self-contained SVG with inline style attributes.
 */
export function serializeLinearRestrictionMapToSvg(
  options: LinearMapRenderOptions,
): string {
  const serializer = new XMLSerializer();
  const svg = buildPortableLinearRestrictionMapSvg(options);
  canonicalizeSvgExportIds(svg);
  return serializer.serializeToString(svg);
}

/**
 * The element `serializeLinearRestrictionMapToSvg` serializes, for callers
 * that rasterize it (the linear PNG export) without a string round trip.
 */
export function buildPortableLinearRestrictionMapSvg(
  options: LinearMapRenderOptions,
): SVGSVGElement {
  const svg = buildSvgElement(options, true);
  // Inline basic CSS so the SVG is portable outside the Obsidian context.
  inlineStyles(svg);
  // Detached SVGs have no computed paint: attach invisibly while resolving
  // named colors and alpha, then return the same portable element.
  const probe = svg.ownerDocument.createElement("div");
  probe.classList.add("molbio-measure-probe");
  probe.appendChild(svg);
  svg.ownerDocument.body.appendChild(probe);
  try { applyInlineMapInk(svg, "#ffffff"); } finally { svg.remove(); probe.remove(); }
  return svg;
}

// ─────────────────────────────────────────────────────────────────────────────
// Layout constants
// ─────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

// Vertical positions (top of each track region).
const PADDING_H = 40;       // left+right horizontal margin
const TICK_LABEL_HEIGHT = 86; // construct identity + rotated enzyme names above the rail
const RAIL_Y_TOP = TICK_LABEL_HEIGHT + 4; // y of the rail line
const TICK_HEIGHT = 18;     // tick extends this many px above the rail
const RAIL_THICKNESS = 3;   // rail line stroke-width
const FEATURE_TRACK_TOP = RAIL_Y_TOP + RAIL_THICKNESS + 8;
const FEATURE_TRACK_HEIGHT = 18;
// A stranded bar points with a head 0.62 of its height, the ratio the circular
// map and the sequence bars use. A bar shorter than the head is all head; one
// of FEATURE_ARROW_MIN_WIDTH px or less has no room to point and stays a block.
const FEATURE_ARROW_HEAD_RATIO = 0.62;
const FEATURE_ARROW_MIN_WIDTH = 3;
// A name inside a headed bar keeps its tip-side end where the head's slanted
// sides are at least this far from the middle line: half a 12 px line of text.
const FEATURE_LABEL_HALF_HEIGHT = 5;
// Space a name keeps from the flat end of its bar, and from a square tip.
const FEATURE_LABEL_INSIDE_PAD = 3;

/** Head length of a stranded bar `width` px long; 0 for a bar drawn as a block. */
function linearFeatureHeadLength(
  shape: ReturnType<typeof resolveFeatureShape>,
  strand: Feature["strand"],
  width: number,
): number {
  if (strand === 0 || (shape !== "arrow" && shape !== "promoter" && shape !== "primer")) return 0;
  return width > FEATURE_ARROW_MIN_WIDTH ? Math.min(FEATURE_TRACK_HEIGHT * FEATURE_ARROW_HEAD_RATIO, width) : 0;
}

/**
 * Whether a name of `nameWidth` px fits inside a bar `barWidth` px long, and how
 * far toward the tail it moves to stay clear of the head. The name keeps
 * FEATURE_LABEL_INSIDE_PAD from the flat end, and its tip-side end sits where
 * the head is as tall as the text. A bar without a head centres the name with
 * the same pad on both ends.
 */
function insideNameShift(barWidth: number, nameWidth: number, head: number): number | null {
  const tipClear = Math.max(
    FEATURE_LABEL_INSIDE_PAD,
    head * FEATURE_LABEL_HALF_HEIGHT / (FEATURE_TRACK_HEIGHT / 2),
  );
  if (nameWidth > barWidth - FEATURE_LABEL_INSIDE_PAD - tipClear) return null;
  return Math.max(0, tipClear - (barWidth - nameWidth) / 2);
}
// Vertical gap between stacked feature lanes when multiple features
// overlap. 4 px is calm-UI (matches --molbio-sp-2) yet enough to read a
// dividing line between adjacent lane rows.
const FEATURE_LANE_GAP = 4;
// This soft bar budget keeps dense annotation sets compact; genes, coding
// regions, origins and the selection always draw. Zoomable maps can also
// allow names to grow the track.
const DEFAULT_FEATURE_LANES = 8;
// Feature-name metrics, for row packing and text placement.
const FEATURE_LABEL_PAD = 5;
const FEATURE_LABEL_MIN_GAP = 4;
// A shortened name keeps at least this many letters, or the "+N names" note lists it.
const FEATURE_LABEL_MIN_LETTERS = 3;
// Reserve a conservative floor for narrow glyphs across desktop fonts, including
// names expanded from GenBank qualifiers (such as T7 promoter).
const estimateFeatureLabelWidth = (name: string): number =>
  Math.max(10, mapTextWidth(name, 12) + 4, graphemes(name).length * 6.4 + 4);
const fitFeatureLabel = (name: string, maxWidth: number): string => fitMapText(name, maxWidth - 4, 12);
const estimateRulerLabelWidth = (label: string): number =>
  Math.max(8, mapTextWidth(label, 12) + 2);
// Rotated enzyme labels become unreadable in dense MCS clusters. Keep isolated
// names on their cuts; dense groups use an ordered fan above the tick tops.
function enzymeLabelScreenBoxWithWidth(x: number, y: number, textWidth: number) {
  const reach = textWidth / Math.SQRT2;
  return { left: x - 9, top: y - reach - 9, right: x + reach + 9, bottom: y + 5 };
}

export function linearEnzymeLabelScreenBox(x: number, y: number, name: string) {
  return enzymeLabelScreenBoxWithWidth(x, y, enzymeTextWidth(name, 12));
}

// Rotated names run up and to the right, so a name one lane up and a little to
// the right continues the same diagonal. Compare names in their own rotated
// frame instead of by x-gap: `u` runs along the text, `v` across it.
const TICK_LABEL_LANE_STEP = 17;
const TICK_LABEL_LANES = [0, 1, 2];
const TICK_LABEL_ASCENT = 9;
const TICK_LABEL_DESCENT = 3;
const TICK_LABEL_CLEARANCE = 2;
// A second 64 px fan band also needs 36 px below the construct header.
const FAN_TIER_STEP = 64;
const FAN_EXTRA_HEIGHT = FAN_TIER_STEP + 36;
const FAN_LEADER_BEND_GAP = 32;
const HIDDEN_NAMES_ROW_HEIGHT = 18;
// An interactive "+N names" is a button, so its row holds a 24 px target.
const HIDDEN_NAMES_BUTTON_ROW_HEIGHT = 24;

function enzymeLabelStripWithWidth(x: number, y: number, textWidth: number) {
  const u = (x - y) / Math.SQRT2;
  const v = (x + y) / Math.SQRT2;
  return { u0: u, u1: u + textWidth, v0: v - TICK_LABEL_ASCENT, v1: v + TICK_LABEL_DESCENT };
}

/** A −45° enzyme name anchored at (x, y), as a strip in its rotated frame. */
export function linearEnzymeLabelStrip(x: number, y: number, name: string) {
  return enzymeLabelStripWithWidth(x, y, enzymeTextWidth(name, 12));
}

export function linearEnzymeLabelsCollide(
  a: ReturnType<typeof linearEnzymeLabelStrip>,
  b: ReturnType<typeof linearEnzymeLabelStrip>,
): boolean {
  const gap = TICK_LABEL_CLEARANCE;
  return a.u0 < b.u1 + gap && b.u0 < a.u1 + gap && a.v0 < b.v1 + gap && b.v0 < a.v1 + gap;
}

type LabelPoint = { x: number; y: number };
type LabelLeader = { from: LabelPoint; via?: LabelPoint; to: LabelPoint };
const enzymeLeaderSegments = (leader: LabelLeader): LabelLeader[] => leader.via
  ? [{ from: leader.from, to: leader.via }, { from: leader.via, to: leader.to }]
  : [leader];

function enzymeLeaderHitsLabel(leader: LabelLeader, strip: ReturnType<typeof linearEnzymeLabelStrip>): boolean {
  return enzymeLeaderSegments(leader).some((segment) => enzymeLeaderSegmentHitsLabel(segment, strip));
}

/** Clip a leader against the padded rotated text rectangle (Liang–Barsky). */
function enzymeLeaderSegmentHitsLabel(leader: LabelLeader, strip: ReturnType<typeof linearEnzymeLabelStrip>): boolean {
  const rotate = ({ x, y }: LabelPoint) => [(x - y) / Math.SQRT2, (x + y) / Math.SQRT2];
  const start = rotate(leader.from);
  const end = rotate(leader.to);
  let enter = 0, leave = 1;
  for (const [axis, min, max] of [[0, strip.u0 - 1, strip.u1 + 1], [1, strip.v0 - 1, strip.v1 + 1]]) {
    const delta = end[axis] - start[axis];
    if (Math.abs(delta) < 1e-9) {
      if (start[axis] < min || start[axis] > max) return false;
    } else {
      const a = (min - start[axis]) / delta, b = (max - start[axis]) / delta;
      enter = Math.max(enter, Math.min(a, b));
      leave = Math.min(leave, Math.max(a, b));
      if (enter > leave) return false;
    }
  }
  return true;
}

// Check every segment when an upper-tier leader bends above nearby names.
function enzymeLeadersCross(a: LabelLeader, b: LabelLeader): boolean {
  const cross = (p: LabelPoint, q: LabelPoint, r: LabelPoint) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return enzymeLeaderSegments(a).some((first) => enzymeLeaderSegments(b).some((second) => {
    const aa = cross(first.from, first.to, second.from), ab = cross(first.from, first.to, second.to);
    const ba = cross(second.from, second.to, first.from), bb = cross(second.from, second.to, first.to);
    // Only a common cut origin may be shared; bends and interiors stay clear.
    if (first.from === a.from && second.from === b.from
      && a.from.x === b.from.x && a.from.y === b.from.y && Math.abs(ab) > 1e-9) return false;
    return aa * ab <= 0 && ba * bb <= 0
      && Math.max(Math.min(first.from.x, first.to.x), Math.min(second.from.x, second.to.x)) <= Math.min(Math.max(first.from.x, first.to.x), Math.max(second.from.x, second.to.x))
      && Math.max(Math.min(first.from.y, first.to.y), Math.min(second.from.y, second.to.y)) <= Math.min(Math.max(first.from.y, first.to.y), Math.max(second.from.y, second.to.y));
  }));
}

// A live map stands a dense cluster's names in a ladder: one level name per
// row, in cut order, each tied to its cut by a right-angled leader (up from
// the cut, across to its own exit stem, up to its row). Jogs and exit stems
// sit 3 px apart, so no two leaders share a segment or cross and none runs
// under a name. Cuts past the rows fold into one "+N names" chip, in the row
// after the last name shown. Exports keep the fan.
const LADDER_STEP = 3;
// A name's box (12 px monospace) is 14.5 px tall: rows 15 px apart never touch.
const LADDER_ROW_PITCH = 15;
// The chip keeps the 24 px pointer band of "+N names"; it clears the rows beside it.
const LADDER_CHIP_PITCH = 20;
const LADDER_NAME_GAP = 4;
// A 12 px monospace glyph is 7.43 px wide as the Workbench draws it (measured live).
const LADDER_CHAR_PX = 7.5;
export type LinearLadderBox = { left: number; top: number; right: number; bottom: number };
export type LinearLadderPlan = {
  /** Item indexes named in rows, top row first; the rest fold into the chip. */
  shown: number[];
  /** A name stands at its stem: a rightward row starts at `textX`, a leftward one ends there. */
  rows: Array<{ item: number; box: LinearLadderBox; baseline: number; points: LabelPoint[]; textX: number; anchor: "start" | "end" }>;
  chip: (LinearLadderBox & { baseline: number }) | null;
};

/**
 * Plan a ladder for `items` (distinct cut x, ascending). Folds the fewest
 * names; `keep` items at the far end (single cuts the ladder took in) stay
 * named after the chip. `blocked` vetoes a name, chip or leader box.
 */
export function planLinearEnzymeLadder(
  items: ReadonlyArray<{ x: number; width: number; keep?: boolean }>,
  tickTop: number,
  width: number,
  chipWidth: (folded: number[]) => number,
  blocked: (box: LinearLadderBox) => boolean,
): LinearLadderPlan | null {
  const n = items.length;
  const segmentBox = (p: LabelPoint, q: LabelPoint): LinearLadderBox => ({
    left: Math.min(p.x, q.x), top: Math.min(p.y, q.y), right: Math.max(p.x, q.x), bottom: Math.max(p.y, q.y),
  });
  for (let folded = 0; folded < n; folded++) {
    for (const direction of [1, -1] as const) {
      const order = Array.from({ length: n }, (_, i) => direction === 1 ? i : n - 1 - i);
      let tail = 0;
      while (tail < n && items[order[n - 1 - tail]].keep) tail++;
      if (folded > n - tail) continue;
      const head = order.slice(0, n - tail - folded);
      // Row slots, top first: the head, the chip, then the kept tail.
      const slots: Array<number | null> = [...head, ...(folded > 0 ? [null] : []), ...order.slice(n - tail)];
      const orient = (x: number) => direction === 1 ? x : width - x;
      const a = slots.map((item) => item === null ? -Infinity : orient(items[item].x));
      const b0 = LADDER_STEP + Math.max(...a.map((ax, slot) => ax - LADDER_STEP * slot));
      // Cuts under a pixel apart rise along one stem until their rows part, so
      // their strokes never overlap into a dark bar.
      const rise = a.map((ax) => ax);
      for (let slot = 1; slot < slots.length; slot++) {
        if (slots[slot] !== null && slots[slot - 1] !== null && a[slot] - rise[slot - 1] < 1) rise[slot] = rise[slot - 1];
      }
      const baselines: number[] = [];
      let y = tickTop - LADDER_STEP * slots.length - 6.5;
      for (let slot = slots.length - 1; slot >= 0; slot--) {
        baselines[slot] = y;
        y -= slots[slot] === null || slots[slot - 1] === null ? LADDER_CHIP_PITCH : LADDER_ROW_PITCH;
      }
      const rows: LinearLadderPlan["rows"] = [];
      let chip: LinearLadderPlan["chip"] = null;
      let fits = true;
      for (let slot = 0; slot < slots.length && fits; slot++) {
        const item = slots[slot];
        const baseline = baselines[slot];
        const stem = b0 + LADDER_STEP * slot;
        const boxWidth = item === null ? chipWidth(order.slice(n - tail - folded, n - tail)) : items[item].width;
        const near = stem + (item === null ? 1 : LADDER_NAME_GAP);
        const left = direction === 1 ? near : width - near - boxWidth;
        const box = item === null
          ? { left, top: baseline - 15.75, right: left + boxWidth, bottom: baseline + 8.25 }
          : { left, top: baseline - 11, right: left + boxWidth, bottom: baseline + 3.5 };
        const boxes = [box];
        let points: LabelPoint[] = [];
        if (item !== null) {
          const jogY = tickTop - LADDER_STEP * (slots.length - slot);
          const mid = baseline - 4;
          const shared = slot > 0 && slots[slot - 1] !== null && rise[slot] === rise[slot - 1];
          points = [...(shared ? [] : [[a[slot], tickTop]]), [rise[slot], jogY], [stem, jogY], [stem, mid], [stem + 2, mid]]
            .map(([px, py]) => ({ x: orient(px), y: py }));
          for (let s = 1; s < points.length; s++) boxes.push(segmentBox(points[s - 1], points[s]));
        }
        fits = box.left >= 2 && box.right <= width - 2 && box.top >= 2 && !boxes.some(blocked);
        if (item === null) chip = { ...box, baseline };
        else rows.push({ item, box, baseline, points, textX: direction === 1 ? box.left : box.right, anchor: direction === 1 ? "start" : "end" });
      }
      if (fits) return { shown: rows.map(({ item }) => item), rows, chip };
    }
  }
  return null;
}

/** Baseline y of an enzyme name in `lane` (0 sits just above the cut tick). */
export function linearEnzymeLabelY(lane: number): number {
  return RAIL_Y_TOP - TICK_HEIGHT - 2 - lane * TICK_LABEL_LANE_STEP;
}

export function linearMapTitleBox(width: number, nameWidth: number, metaWidth: number) {
  const halfWidth = Math.max(nameWidth, metaWidth) / 2 + 5;
  return { left: width / 2 - halfWidth, top: 2, right: width / 2 + halfWidth, bottom: 35 };
}

const screenBoxesOverlap = (a: ReturnType<typeof linearEnzymeLabelScreenBox>, b: ReturnType<typeof linearMapTitleBox>) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const FRAG_LABEL_MIN_GAP = 30;
const RULER_LABEL_MIN_GAP = 6;
const RULER_TARGET_LABEL_SPACING_PX = 56;
const FRAG_LABEL_TOP = FEATURE_TRACK_TOP + FEATURE_TRACK_HEIGHT + 20;
const FRAG_TRACK_LABEL_HEIGHT = 12;
const FRAG_LABEL_HEIGHT = 14;
const RULER_TOP = FRAG_LABEL_TOP + FRAG_TRACK_LABEL_HEIGHT + FRAG_LABEL_HEIGHT + 10;
const RULER_TICK_HEIGHT = 6;
const RULER_LABEL_Y_OFFSET = 16;
const SVG_BOTTOM_PAD = 12;
// Library primer band under the feature track.
const PRIMER_BAND_GAP = 6;
const PRIMER_ROW_HEIGHT = 16;
const PRIMER_ARROW_HEIGHT = 4;
const PRIMER_ARROW_HEAD_PX = 7;
const PRIMER_ARROW_HEAD_RISE = 2;
/** Shortest arrow drawn; a 20-mer on a 7 kb map spans 3 px at 1,600 px. */
const PRIMER_ARROW_MIN_PX = 14;
/** Each arrow's transparent pointer target: 24 px tall, and 5 px past each end. */
const PRIMER_HIT_HEIGHT = 24;
const PRIMER_HIT_PAD = 5;
const PRIMER_LABEL_PAD = 4;
const PRIMER_ROW_GAP = 6;
// Bound the widest 11px sans-serif glyph, including fallback full-width text.
const primerNameWidth = (name: string): number => mapTextWidth(name, 12) + 2;

/**
 * Pick a round scale step from both molecule length and rendered rail width.
 *
 * A fixed 10 kb step would pack labels every 20–40 px in a narrow
 * Workbench pane for long molecules. Choosing a 1/2/5 × 10ⁿ step from a
 * minimum pixel spacing keeps the ruler readable at fit-to-pane while still
 * adding detail as the user widens or zooms the linear map.
 */
export function linearRulerTickStep(sequenceLength: number, railWidth: number): number {
  const length = Math.max(1, Math.floor(
    Number.isFinite(sequenceLength) ? sequenceLength : 1,
  ));
  const width = Math.max(1, Number.isFinite(railWidth) ? railWidth : 1);
  const widestLabel = estimateRulerLabelWidth(rulerLabelText(length, length));
  const targetSpacing = Math.max(
    RULER_TARGET_LABEL_SPACING_PX,
    widestLabel + RULER_LABEL_MIN_GAP + 12,
  );
  const intervalBudget = Math.max(1, Math.floor(width / targetSpacing));
  const rawStep = length / intervalBudget;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
  const normalized = rawStep / magnitude;
  const multiplier = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return Math.max(1, Math.round(multiplier * magnitude));
}

// Enzyme ticks + rotated name labels render in ONE calm neutral token in every
// theme (the cut MARK via --text-muted, the NAME via --text-normal — both theme-
// adaptive), echoing the circular map's neutral restriction treatment in render.ts.
// Colour is applied via CSS
// (live DOM, theme-adaptive) and the inlineStyles STYLE_MAP (standalone export), so
// no per-enzyme hex palette is needed here. Enzyme names render near-black
// and colour is reserved for gene/feature annotations; a per-enzyme
// rainbow would compete with the semantic feature hues and break the calm-monochrome
// posture. (Uniqueness is already surfaced by the modal's per-enzyme count chips, so
// it is deliberately not re-encoded as tick colour here.)

// ─────────────────────────────────────────────────────────────────────────────
// Core builder
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The rail of a map drawn `width` px wide. It spans from the side bearing to
 * width minus it; a narrow split pane cannot spare 80px of bearings, so they
 * shrink with width. End ruler labels anchor inward, leaving room to spread
 * the last two labels apart.
 */
export function linearMapRail(width: number): { railLeft: number; railRight: number } {
  const paddingH = Math.min(PADDING_H, Math.max(16, Math.round(width * 0.05)));
  return { railLeft: paddingH, railRight: width - paddingH };
}

/** x (SVG px) of 1-based base `pos` on a map `width` px wide; clamped to the molecule. */
export function linearMapBpToX(width: number, seqLen: number, pos: number): number {
  const { railLeft, railRight } = linearMapRail(width);
  const clamped = Math.max(1, Math.min(seqLen, pos));
  return railLeft + ((clamped - 1) / Math.max(seqLen - 1, 1)) * (railRight - railLeft);
}

/** The (fractional, unclamped) base at x on a map `width` px wide. */
export function linearMapXToBp(width: number, seqLen: number, x: number): number {
  const { railLeft, railRight } = linearMapRail(width);
  return ((x - railLeft) / Math.max(railRight - railLeft, 1)) * Math.max(seqLen - 1, 1) + 1;
}

/**
 * Draws a selection on a drawn linear map, the linear form of the circular
 * map's wedge: a light band from 4 px above the rail, as the wedge runs
 * 4 px past its ring, down to the ruler line, clear of the ruler's numbers,
 * with a pixel-snapped hairline at each end. The band paints behind the rail;
 * the lines cross the rail but paint behind the bars and break around names.
 * `segments` are the parts of a range that wraps the origin. A drag's preview
 * and the committed selection both come from here, so nothing moves on
 * release. Returns the groups it added: none without a rail.
 */
interface LinearSelectionMetrics {
  rail: SVGRectElement;
  railX: number;
  railWidth: number;
  top: number;
  bottom: number;
}

function readLinearSelectionMetrics(svg: SVGSVGElement, seqLen: number): LinearSelectionMetrics | null {
  const rail = svg.querySelector<SVGRectElement>(".molbio-linear-rmap-rail");
  const railX = Number.parseFloat(rail?.getAttribute("x") ?? "");
  const railY = Number.parseFloat(rail?.getAttribute("y") ?? "");
  const railWidth = Number.parseFloat(rail?.getAttribute("width") ?? "");
  if (!rail || seqLen <= 0 || ![railX, railY, railWidth].every(Number.isFinite)) return null;
  const rulerY = Number.parseFloat(svg.querySelector(".molbio-linear-rmap-ruler")?.getAttribute("y1") ?? "");
  const top = railY - 4;
  const bottom = Number.isFinite(rulerY) ? rulerY : railY + 34;
  return { rail, railX, railWidth, top, bottom };
}

interface LinearNameBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const linearMapNameBoxes = new WeakMap<SVGSVGElement, readonly LinearNameBox[]>();

function svgSupportsTextBBox(svg: SVGSVGElement): boolean {
  if (typeof (svg as SVGElement & { getBBox?: unknown }).getBBox === "function") return true;
  const textProto = (svg.ownerDocument.defaultView as {
    SVGTextElement?: { prototype?: { getBBox?: unknown } };
  } | null)?.SVGTextElement?.prototype;
  return typeof textProto?.getBBox === "function";
}

function collectLinearSelectionNameBoxes(
  svg: SVGSVGElement,
  top: number,
  bottom: number,
): LinearNameBox[] {
  const precomputed = linearMapNameBoxes.get(svg);
  if (precomputed && svgSupportsTextBBox(svg)) {
    const boxes: LinearNameBox[] = [];
    for (const box of precomputed) {
      if (box.width > 0 && box.height > 0 && box.y < bottom && box.y + box.height > top) {
        boxes.push(box);
      }
    }
    return boxes;
  }
  return Array.from(svg.querySelectorAll<SVGTextElement>("text")).flatMap((text) => {
    if (typeof text.getBBox !== "function") return [];
    try {
      const box = text.getBBox();
      return box.width > 0 && box.height > 0 && box.y < bottom && box.y + box.height > top ? [box] : [];
    } catch { return []; }
  });
}

function syncLinearSelectionEdgeLines(
  edges: SVGGElement,
  doc: Document,
  startBp: number,
  endBp: number,
  bpToX: (bp: number) => number,
  top: number,
  bottom: number,
  names: readonly LinearNameBox[],
): void {
  const segments: Array<[number, number, number]> = [];
  for (const bp of [startBp, endBp]) {
    // On a pixel's centre, so both 1 px ends are equally crisp.
    const x = Math.round(bpToX(bp) - 0.5) + 0.5;
    // The line breaks around any name it would cross, 3 px clear.
    const gaps = names.filter((box) => x > box.x - 3 && x < box.x + box.width + 3)
      .map((box) => [box.y - 3, box.y + box.height + 3]).sort((a, b) => a[0] - b[0]);
    let from = top;
    for (const [gapFrom, gapTo] of [...gaps, [bottom, bottom]]) {
      const to = Math.min(gapFrom, bottom);
      if (to - from >= 3) {
        segments.push([x, from, to]);
      }
      from = Math.max(from, gapTo);
    }
  }
  const existing = edges.children;
  for (let i = 0; i < segments.length; i++) {
    const [x, y1, y2] = segments[i];
    let line = existing[i] as SVGLineElement | undefined;
    if (!line) {
      line = doc.createElementNS(SVG_NS, "line");
      line.setAttribute("class", "molbio-linear-rmap-selection-edge");
      edges.appendChild(line);
    }
    line.setAttribute("x1", String(x));
    line.setAttribute("y1", String(y1));
    line.setAttribute("x2", String(x));
    line.setAttribute("y2", String(y2));
  }
  while (edges.children.length > segments.length) {
    edges.lastElementChild?.remove();
  }
}

export function drawLinearMapSelection(
  svg: SVGSVGElement,
  seqLen: number,
  range: { startBp: number; endBp: number },
  segments: ReadonlyArray<{ startBp: number; endBp: number }> = [range],
  kind = "range",
): SVGGElement[] {
  const metrics = readLinearSelectionMetrics(svg, seqLen);
  if (!metrics || !segments.length) return [];
  const { rail, railX, railWidth, top, bottom } = metrics;
  const bpToX = (bp: number): number =>
    railX + ((Math.max(1, Math.min(seqLen, bp)) - 1) / Math.max(1, seqLen - 1)) * railWidth;
  const doc = svg.ownerDocument;
  const group = (cls: string): SVGGElement => {
    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute("class", cls);
    g.setAttribute("aria-hidden", "true");
    return g;
  };
  const band = group("molbio-linear-rmap-selection-overlay");
  band.setAttribute("data-selection-kind", kind);
  for (const segment of segments) {
    const startX = bpToX(segment.startBp);
    const endX = bpToX(segment.endBp);
    const rect = doc.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", "molbio-linear-rmap-selection-band");
    rect.setAttribute("x", String(Math.min(startX, endX)));
    rect.setAttribute("y", String(top));
    rect.setAttribute("width", String(Math.max(2, Math.abs(endX - startX))));
    rect.setAttribute("height", String(bottom - top));
    rect.setAttribute("data-selection-start-bp", String(segment.startBp));
    rect.setAttribute("data-selection-end-bp", String(segment.endBp));
    band.appendChild(rect);
  }
  // Collect label boxes before any DOM insertion so fallback SVG measurements
  // never trigger a write-then-read forced layout.
  const names = kind === "restriction-site" ? [] : collectLinearSelectionNameBoxes(svg, top, bottom);
  svg.insertBefore(band, rail);
  // A selected cut is its tick, as on the circular map: two lines a few bases
  // apart would read as one hard stroke.
  if (kind === "restriction-site") return [band];
  const edges = group("molbio-linear-rmap-selection-overlay molbio-linear-rmap-selection-edges");
  syncLinearSelectionEdgeLines(edges, doc, range.startBp, range.endBp, bpToX, top, bottom, names);
  // Over the rail, under the bars and names.
  svg.insertBefore(edges, rail.nextSibling);
  return [band, edges];
}

function buildSvgElement(opts: LinearMapRenderOptions, portable = false): SVGSVGElement {
  const {
    plasmid,
    sites,
    onTickClick,
    featureIdForIndex,
    onFeatureClick,
    onHiddenNamesOpen,
    onHiddenFeaturesOpen,
  } = opts;
  const width = opts.width ?? 900;
  const showFeatures = opts.showFeatures !== false;
  const showFragmentLengths = opts.showFragmentLengths !== false;
  const showSourceFeature = opts.showSourceFeature === true;
  const seqLen = plasmid.length;

  const { railLeft, railRight } = linearMapRail(width);
  const railWidth = railRight - railLeft;

  // Helper: convert a 1-based bp position to an x pixel coordinate.
  // Clamp `pos` to [1, seqLen] so malformed feature coords (start < 1 or
  // end > plasmid.length) don't draw glyphs off the rail.
  // Same transform as linearMapBpToX, with the rail measured once.
  const bpToX = (pos: number): number => {
    const clamped = Math.max(1, Math.min(seqLen, pos));
    return railLeft + ((clamped - 1) / Math.max(seqLen - 1, 1)) * railWidth;
  };

  // Pointer range selection uses the inverse rail transform.
  const xToBp = (x: number): number =>
    ((x - railLeft) / Math.max(railWidth, 1)) * Math.max(seqLen - 1, 1) + 1;

  const computeFeatureLabelLayout = (
    feature: Pick<Feature, "name" | "strand">,
    fx: number,
    fw: number,
    shape: ReturnType<typeof resolveFeatureShape>,
    bounds = { left: 2, right: width - 2 },
  ): {
    x: number;
    displayName: string;
    labelWidth: number;
    placement: "inside" | "right" | "left";
    textAnchor: "middle" | "start" | "end";
    box: { left: number; right: number };
  } => {
    const fullName = feature.name;
    const fullWidth = estimateFeatureLabelWidth(fullName);
    // Stroke-only origin and terminator glyphs run through their own middle;
    // text centered there crosses the biological mark even when it fits.
    const insideShift = shape === "origin" || shape === "terminator"
      ? null
      : insideNameShift(fw, fullWidth, linearFeatureHeadLength(shape, feature.strand, fw));
    if (insideShift !== null) {
      // The tail is on the left of a forward bar and on the right of a reverse one.
      const x = fx + fw / 2 + (feature.strand === -1 ? insideShift : -insideShift);
      return {
        x,
        displayName: fullName,
        labelWidth: fullWidth,
        placement: "inside",
        textAnchor: "middle",
        box: { left: x - fullWidth / 2, right: x + fullWidth / 2 },
      };
    }
    const rightX = fx + fw + FEATURE_LABEL_PAD;
    const rightRoom = bounds.right - rightX;
    const leftX = Math.min(width - 2, fx - FEATURE_LABEL_PAD);
    const leftRoom = leftX - bounds.left;
    // A name always sits beside its own feature. When neither side holds the
    // whole name, the roomier side gets a truncated name; the full name stays
    // in data-full-label and the glyph's accessible name, and an interactive
    // map shows it on hover and focus. (A left-edge fallback would draw long
    // GenBank notes kilobases away from their features.)
    const side: "right" | "left" = fullWidth <= rightRoom || (fullWidth > leftRoom && rightRoom >= leftRoom)
      ? "right"
      : "left";
    const displayName = fitFeatureLabel(fullName, Math.max(10, side === "right" ? rightRoom : leftRoom));
    const labelWidth = estimateFeatureLabelWidth(displayName);
    if (side === "right") {
      return {
        x: rightX,
        displayName,
        labelWidth,
        placement: "right",
        textAnchor: "start",
        box: { left: rightX, right: rightX + labelWidth },
      };
    }
    return {
      x: leftX,
      displayName,
      labelWidth,
      placement: "left",
      textAnchor: "end",
      box: { left: leftX - labelWidth, right: leftX },
    };
  };

  // Build the feature lane spans ONCE (shared by the lane-count pre-pass below
  // AND the feature draw loop) so the reserved track height can never desync from
  // what is actually rendered. Origin-spanning features on a CIRCULAR plasmid are
  // split into two glyph parts ([start..seqLen] + [1..end], mirrors getFeatureParts)
  // packed together on a single lane — rather than a Math.min/max
  // collapse, which would paint one giant inverted box across the whole molecule.
  type FeatureLaneSpan = {
    start: number;
    end: number;
    glyphStart: number;
    glyphEnd: number;
    feature: Feature;
    featureIndex: number;
    isLabelPart: boolean;
  };
  const barSpan = (feature: Feature, startBp: number, endBp: number) => {
    const left = bpToX(startBp);
    const right = Math.max(left + 2, bpToX(endBp));
    // A point origin includes its visible 8 px marker as well as its base span.
    const markerRadius = resolveFeatureShape(feature) === "origin" ? 4 : 0;
    const middle = (left + right) / 2;
    return { start: Math.min(left, middle - markerRadius), end: Math.max(right, middle + markerRadius) };
  };
  const buildFeatureLaneSpans = (): FeatureLaneSpan[] => {
    const circular = plasmid.topology === "circular";
    const spans: FeatureLaneSpan[] = [];
    plasmid.features.forEach((feature, featureIndex) => {
      // The whole-record source is record metadata, not an annotation.
      if (!showSourceFeature && isWholeRecordSourceFeature(feature, seqLen, plasmid.topology)) return;
      if (circular && feature.start > feature.end) {
        // Two parts; the LONGER part owns the name label, the shorter is
        // aria-hidden so the wrap feature announces once. Both share featureIndex
        // (colour/id/click) and are packed together on one lane.
        const lenRight = seqLen - feature.start + 1;
        const lenLeft = feature.end;
        const parts = [
          { glyphStart: feature.start, glyphEnd: seqLen, isLabelPart: lenRight >= lenLeft },
          { glyphStart: 1, glyphEnd: feature.end, isLabelPart: lenRight < lenLeft },
        ];
        for (const part of parts) {
          spans.push({
            ...barSpan(feature, part.glyphStart, part.glyphEnd),
            glyphStart: part.glyphStart,
            glyphEnd: part.glyphEnd,
            feature,
            featureIndex,
            isLabelPart: part.isLabelPart,
          });
        }
        return;
      }
      // Linear, or non-wrapping feature: single span (true glyph extent = min..max).
      spans.push({
        ...barSpan(feature, Math.min(feature.start, feature.end), Math.max(feature.start, feature.end)),
        glyphStart: Math.min(feature.start, feature.end),
        glyphEnd: Math.max(feature.start, feature.end),
        feature,
        featureIndex,
        isLabelPart: true,
      });
    });
    return spans;
  };

  const laneBudget = Number.isFinite(opts.maxFeatureLanes)
    ? Math.max(1, Math.floor(opts.maxFeatureLanes!))
    : DEFAULT_FEATURE_LANES;
  const protectedFeature = (feature: Feature, index: number): boolean => {
    const type = feature.type.toLowerCase();
    return type === "gene" || type === "cds" || type.includes("origin") || resolveFeatureShape(feature) === "origin"
      || (opts.selectedFeatureId != null && (featureIdForIndex?.(feature, index) ?? feature.id) === opts.selectedFeatureId)
      || (opts.selectedRange != null && featureRangesOverlap(feature, {
        start: opts.selectedRange.startBp, end: opts.selectedRange.endBp,
      }, seqLen));
  };
  let featureLaneAssignments: LaneAssignment<FeatureLaneSpan>[] = [];
  const overflowFeatureIndexes = new Set<number>();
  const featureLabelLayouts = new Map<FeatureLaneSpan, ReturnType<typeof computeFeatureLabelLayout>>();
  const unnamedFeatureIndexes: number[] = [];
  let preComputedLaneCount = 1;
  if (showFeatures && plasmid.features.length > 0) {
    // Pack complete features, reserving both halves of an origin wrap together.
    // A sweep that pins the second half later can collide with a bar already
    // placed there. Occupancy is based solely on the drawn bar (minimum 2 px).
    const grouped = new Map<number, FeatureLaneSpan[]>();
    for (const span of buildFeatureLaneSpans()) {
      const group = grouped.get(span.featureIndex) ?? [];
      group.push(span);
      grouped.set(span.featureIndex, group);
    }
    const groups = [...grouped.values()].sort((a, b) =>
      Number(protectedFeature(b[0].feature, b[0].featureIndex)) - Number(protectedFeature(a[0].feature, a[0].featureIndex))
      || featureSpanLength(b[0].feature, seqLen) - featureSpanLength(a[0].feature, seqLen)
      || a[0].featureIndex - b[0].featureIndex);
    const barLanes: FeatureLaneSpan[][] = [];
    const visibleGroups: FeatureLaneSpan[][] = [];
    for (const group of groups) {
      const { feature, featureIndex } = group[0];
      let lane = barLanes.findIndex(occupied => group.every(part => occupied.every(prior =>
        part.start > prior.end + 1 || prior.start > part.end + 1)));
      if (lane < 0) lane = barLanes.length;
      // Longer annotations win space first; only unprotected small features
      // can overflow. The soft cap yields to biological/selection visibility.
      if (lane >= Math.max(laneBudget, barLanes.length) && !protectedFeature(feature, featureIndex)) {
        overflowFeatureIndexes.add(featureIndex);
        continue;
      }
      barLanes[lane] ??= [];
      barLanes[lane].push(...group);
      visibleGroups.push(group);
    }
    // Bars alone decide which features show. Names then decide the rows: each
    // feature takes the first row where its bar and whole name both fit.
    // Zoomable maps let the soft row budget grow for names too: otherwise
    // zoom can merge bar lanes and erase a name with a clear row at Fit.
    type Interval = { start: number; end: number };
    const labelLaneLimit = Math.max(laneBudget, barLanes.length);
    const laneBars: Interval[][] = [];
    const laneNames: Interval[][] = [];
    const reservedNames = new Map<FeatureLaneSpan, Interval>();
    const clear = (occupied: Interval[], box: Interval, gap: number) => occupied.every((prior) =>
      box.start > prior.end + gap || prior.start > box.end + gap);
    const nameSides = (group: FeatureLaneSpan[]) => {
      const part = group.find((span) => span.isLabelPart) ?? group[0];
      const fx = bpToX(part.glyphStart);
      const fw = Math.max(2, bpToX(part.glyphEnd) - fx);
      const shape = resolveFeatureShape(part.feature);
      const fullWidth = estimateFeatureLabelWidth(part.feature.name);
      if (shape !== "origin" && shape !== "terminator"
        && insideNameShift(fw, fullWidth, linearFeatureHeadLength(shape, part.feature.strand, fw)) !== null) return null;
      return { fullWidth, rightX: fx + fw + FEATURE_LABEL_PAD, leftX: Math.min(width - 2, fx - FEATURE_LABEL_PAD) };
    };
    // The widest box beside the bar that this row leaves free, on either side.
    const roomInRow = (sides: NonNullable<ReturnType<typeof nameSides>>, occupied: Interval[]): Interval => {
      let rightEnd = width - 2;
      let leftStart = 2;
      for (const prior of occupied) {
        if (prior.end >= sides.rightX) rightEnd = Math.min(rightEnd, prior.start - FEATURE_LABEL_MIN_GAP - 1);
        if (prior.start <= sides.leftX) leftStart = Math.max(leftStart, prior.end + FEATURE_LABEL_MIN_GAP + 1);
      }
      const right = { start: sides.rightX, end: Math.min(rightEnd, sides.rightX + sides.fullWidth) };
      const left = { start: Math.max(leftStart, sides.leftX - sides.fullWidth), end: sides.leftX };
      return right.end - right.start + 1e-6 >= sides.fullWidth || right.end - right.start >= left.end - left.start ? right : left;
    };
    for (const group of visibleGroups) {
      const rows = Math.max(labelLaneLimit, laneBars.length);
      const barsClear = (lane: number) => group.every((part) =>
        clear(laneBars[lane] ?? [], part, 1) && clear(laneNames[lane] ?? [], part, FEATURE_LABEL_MIN_GAP));
      const sides = nameSides(group);
      let lane = -1;
      let nameBox: Interval | null = null;
      let widest = -1;
      for (let candidate = 0; candidate < rows; candidate++) {
        if (!barsClear(candidate)) continue;
        if (sides === null) { lane = candidate; break; }
        const room = roomInRow(sides, [...(laneBars[candidate] ?? []), ...(laneNames[candidate] ?? [])]);
        if (room.end - room.start > widest) { lane = candidate; nameBox = room; widest = room.end - room.start; }
        if (widest + 1e-6 >= sides.fullWidth) break;
      }
      const emptyRoom = sides ? roomInRow(sides, []) : null;
      // Bars already passed the visibility budget. Keep a whole name if an
      // empty row holds it, and never spend a previously reserved name box.
      if (lane < 0 || (opts.preserveFeatureNames && sides && widest + 1e-6 < sides.fullWidth && emptyRoom!.end - emptyRoom!.start + 1e-6 >= sides.fullWidth)) {
        lane = laneBars.length;
        nameBox = emptyRoom;
      }
      laneBars[lane] ??= [];
      laneNames[lane] ??= [];
      laneBars[lane].push(...group.map(({ start, end }) => ({ start, end })));
      if (nameBox) {
        laneNames[lane].push(nameBox);
        reservedNames.set(group.find((span) => span.isLabelPart) ?? group[0], nameBox);
      }
      for (const span of group) featureLaneAssignments.push({ span, lane, nested: false });
    }
    for (const assignment of featureLaneAssignments) {
      assignment.nested = featureLaneAssignments.some(prior => prior.lane < assignment.lane
        && prior.span.start <= assignment.span.start && prior.span.end >= assignment.span.end);
    }
    // Place each name beside its own bar, inside the room its row leaves. A
    // name that keeps fewer than three letters is not drawn ("p…" and a bare
    // "…" name nothing); the "+N names" note lists it instead.
    const placedNameBoxes: Array<{ left: number; right: number; lane: number }> = [];
    for (const assignment of featureLaneAssignments) {
      const { span, lane } = assignment;
      if (!span.isLabelPart) continue;
      if (!opts.preserveFeatureNames && lane >= labelLaneLimit) {
        unnamedFeatureIndexes.push(span.featureIndex);
        continue;
      }
      const fx = bpToX(span.glyphStart);
      const fw = Math.max(2, bpToX(span.glyphEnd) - fx);
      const bounds = { left: 2, right: width - 2 };
      for (const other of featureLaneAssignments) {
        if (other.lane !== lane || other.span === span) continue;
        if (other.span.end < span.start) bounds.left = Math.max(bounds.left, other.span.end + FEATURE_LABEL_MIN_GAP);
        if (other.span.start > span.end) bounds.right = Math.min(bounds.right, other.span.start - FEATURE_LABEL_MIN_GAP);
      }
      for (const placed of placedNameBoxes) {
        if (placed.lane !== lane) continue;
        if (placed.right <= fx) bounds.left = Math.max(bounds.left, placed.right + FEATURE_LABEL_MIN_GAP);
        if (placed.left >= fx + fw) bounds.right = Math.min(bounds.right, placed.left - FEATURE_LABEL_MIN_GAP);
      }
      // Later rows already reserved their names. Final placement must leave
      // those boxes free too, rather than spending their room on an earlier
      // name's preferred side and silently losing a Fit name after zoom.
      for (const reserved of laneNames[lane] ?? []) {
        if (reserved === reservedNames.get(span)) continue;
        if (reserved.end <= fx) bounds.left = Math.max(bounds.left, reserved.end + FEATURE_LABEL_MIN_GAP);
        if (reserved.start >= fx + fw) bounds.right = Math.min(bounds.right, reserved.start - FEATURE_LABEL_MIN_GAP);
      }
      const layout = computeFeatureLabelLayout(span.feature, fx, fw, resolveFeatureShape(span.feature), bounds);
      const keptLetters = graphemes(layout.displayName.replace(/…$/u, "").trim()).length;
      if (
        layout.box.left < bounds.left || layout.box.right > bounds.right
        || (layout.displayName !== span.feature.name && keptLetters < FEATURE_LABEL_MIN_LETTERS)
      ) {
        unnamedFeatureIndexes.push(span.featureIndex);
        continue;
      }
      featureLabelLayouts.set(span, layout);
      placedNameBoxes.push({ ...layout.box, lane });
    }
    preComputedLaneCount = Math.max(1, laneBars.length)
      + Number(overflowFeatureIndexes.size > 0 || unnamedFeatureIndexes.length > 0);
  }
  const featureTrackTotalHeight = preComputedLaneCount * FEATURE_TRACK_HEIGHT
    + (preComputedLaneCount - 1) * FEATURE_LANE_GAP;

  // Library primers: each site takes the first row where its arrow and its
  // name both fit. A site across the origin of a circular record is one arrow
  // drawn in two parts, named once beside the longer part. When no row holds
  // the name, the arrow is drawn alone and the name is listed in the map's
  // accessible name instead.
  type PrimerPart = { left: number; right: number; head: boolean };
  const primerPlacements: Array<{ site: MapPrimerSite; row: number; parts: PrimerPart[];
    label: { x: number; anchor: "start" | "end"; text: string } | null }> = [];
  const hiddenPrimerNames: string[] = [];
  const primerRows: Array<Array<{ left: number; right: number }>> = [];
  // One name per legend entry on a live map: a primer named like a feature
  // it lies on ("M13_fwd" on "M13 fwd") keeps its arrow, not a second name.
  const legendKey = (name: string) => name.toLowerCase().replace(/[\s_]+/gu, "");
  const namedFeatures = portable || !opts.onTickClick || !opts.onHiddenNamesOpen ? [] : [...featureLabelLayouts.entries()]
    .filter(([span, layout]) => layout.displayName === span.feature.name)
    .map(([span]) => span.feature);
  for (const site of opts.primerSites ?? []) {
    const ranges = site.end >= site.start
      ? [{ from: site.start, to: site.end, head: true }]
      : [{ from: site.start, to: seqLen, head: site.strand < 0 }, { from: 1, to: site.end, head: site.strand > 0 }];
    const parts = ranges.map(({ from, to, head }) => {
      let left = bpToX(from);
      let right = bpToX(to);
      if (!head) right = Math.max(left + 1, right);
      // A short arrow grows at its tail, so the head stays on the 3' end.
      if (head && right - left < PRIMER_ARROW_MIN_PX) {
        if (site.strand > 0) left = Math.max(0, right - PRIMER_ARROW_MIN_PX);
        else right = Math.min(width, left + PRIMER_ARROW_MIN_PX);
      }
      return { left, right, head };
    });
    const named = parts.reduce((best, part) => part.right - part.left > best.right - best.left ? part : best);
    const available = Math.max(width - 2 - named.right - PRIMER_LABEL_PAD, named.left - PRIMER_LABEL_PAD - 2);
    const chars = graphemes(site.primerName);
    let displayName = site.primerName;
    while (chars.length && primerNameWidth(displayName) > available) {
      chars.pop();
      displayName = chars.join("") + "…";
    }
    const shortened = displayName !== site.primerName;
    const labelWidth = primerNameWidth(displayName);
    const after = named.right + PRIMER_LABEL_PAD;
    const before = named.left - PRIMER_LABEL_PAD;
    const label = after + labelWidth <= width - 2
      ? { x: after, anchor: "start" as const, left: after, right: after + labelWidth }
      : { x: before, anchor: "end" as const, left: before - labelWidth, right: before };
    const boxes = parts.map((part) => part === named
      ? { left: Math.min(part.left, label.left), right: Math.max(part.right, label.right) }
      : { left: part.left, right: part.right });
    const clear = (row: Array<{ left: number; right: number }>, own: Array<{ left: number; right: number }>) =>
      own.every((box) => row.every((other) => box.right + PRIMER_ROW_GAP <= other.left || other.right + PRIMER_ROW_GAP <= box.left));
    // Rows stay as if named, so the map's height does not change.
    const namedByFeature = namedFeatures.some((feature) => feature.strand === site.strand
      && feature.start === site.start && feature.end === site.end && legendKey(feature.name) === legendKey(site.primerName));
    const fits =label.left >= 2 && label.right <= width - 2 && (!shortened || chars.length >= 3);
    let row = fits ? primerRows.findIndex((taken) => clear(taken, boxes)) : -1;
    if (row < 0 && fits) row = primerRows.length;
    if (row >= 0) {
      if (shortened) hiddenPrimerNames.push(`${site.primerName} at ${formatBpRange(site.start, site.end)}`);
      (primerRows[row] ??= []).push(...boxes);
      primerPlacements.push({ site, row, parts, label: namedByFeature ? null : { x: label.x, anchor: label.anchor, text: displayName } });
      continue;
    }
    // Even a name too wide for the pane must not force its arrow over another
    // arrow or name. Grow the track just as we do for named primers.
    hiddenPrimerNames.push(`${site.primerName} at ${formatBpRange(site.start, site.end)}`);
    row = primerRows.findIndex((taken) => clear(taken, parts));
    if (row < 0) row = primerRows.length;
    (primerRows[row] ??= []).push(...parts.map(({ left, right }) => ({ left, right })));
    primerPlacements.push({ site, row, parts, label: null });
  }
  const primerBandHeight = primerRows.length > 0 ? PRIMER_BAND_GAP + primerRows.length * PRIMER_ROW_HEIGHT : 0;
  const extraFeatureBleed = featureTrackTotalHeight - FEATURE_TRACK_HEIGHT + primerBandHeight;
  let fragLabelTop = FRAG_LABEL_TOP + FRAG_TRACK_LABEL_HEIGHT + extraFeatureBleed;
  // Without a fragment row the ruler moves up into its band.
  let rulerTop = (showFragmentLengths ? RULER_TOP : FRAG_LABEL_TOP) + extraFeatureBleed;

  // Compute total SVG height.
  let svgHeight = RAIL_Y_TOP + RAIL_THICKNESS;
  if (showFeatures) svgHeight = FEATURE_TRACK_TOP + featureTrackTotalHeight + primerBandHeight;
  if (showFragmentLengths) svgHeight = fragLabelTop + FRAG_LABEL_HEIGHT;
  svgHeight = rulerTop + RULER_TICK_HEIGHT + RULER_LABEL_Y_OFFSET + SVG_BOTTOM_PAD;

  const displaySites = sites.flatMap((site): Array<{
    site: RestrictionSite;
    originalSite: RestrictionSite;
    geometry: RestrictionCutGeometry;
    id: string;
  }> => {
    const geometry = restrictionCutGeometry(site, plasmid.length, plasmid.topology);
    return geometry == null
      ? []
      : [{ site: { ...site, position: geometry.topCutPosition }, originalSite: site, geometry, id: restrictionCutId(site, geometry) }];
  });

  // Deduplicate sites: for non-palindromic enzymes multiple strands may report
  // the same top cut for the same enzyme. Keep distinct chemistry/strand
  // records separate by using the shared cut-geometry identity.
  const seenSiteKeys = new Set<string>();
  const dedupedSites: Array<{
    site: RestrictionSite;
    originalSite: RestrictionSite;
    geometry: RestrictionCutGeometry;
    id: string;
  }> = [];
  for (const s of displaySites) {
    const key = s.id;
    if (!seenSiteKeys.has(key)) {
      seenSiteKeys.add(key);
      dedupedSites.push(s);
    }
  }

  // Sorted cut positions for fragment-length calculation.
  const sortedPositions = [...dedupedSites]
    .map((s) => s.site.position)
    .sort((a, b) => a - b);
  const uniquePositions = [...new Set(sortedPositions)];
  const restrictionMarkerBudget = linearRestrictionMarkerBudget(width);
  const restrictionGroups = (() => {
    if (dedupedSites.length <= restrictionMarkerBudget) {
      return dedupedSites.map((entry) => [entry]);
    }
    const buckets = new Map<number, typeof dedupedSites>();
    for (const entry of dedupedSites) {
      const fraction = (entry.site.position - 1) / Math.max(1, seqLen - 1);
      const bucket = Math.min(
        restrictionMarkerBudget - 1,
        Math.max(0, Math.floor(fraction * restrictionMarkerBudget)),
      );
      const group = buckets.get(bucket);
      if (group) group.push(entry);
      else buckets.set(bucket, [entry]);
    }
    return [...buckets.values()].sort(
      (a, b) => a[0].site.position - b[0].site.position,
    );
  })();
  const restrictionSitesAggregated = restrictionGroups.some((group) => group.length > 1);

  const identityLabel = fitLinearMapIdentityName(plasmid.name, Math.max(24, railWidth - 16));
  // A narrow map shortens the length line instead of clipping it at both ends.
  const identityMetaText = [
    `${formatBp(seqLen)} · ${plasmid.topology}`,
    formatBp(seqLen),
  ].find((text) => mapTextWidth(text, 12) <= width - 8) ?? formatBp(seqLen);
  const titleBox = linearMapTitleBox(width, identityLabel.estimatedWidth, mapTextWidth(identityMetaText, 12));
  type TickLabelPlacement = { x: number; y: number; lane: number | "fan" | "ladder"; tier?: number; cluster?: string; leader?: LabelLeader;
    text?: string; anchor?: "start" | "end"; ladderLeader?: LabelPoint[] };
  const labelClusters = new Map<string, string>();
  const entries = restrictionGroups.filter((group) => group.length === 1)
    .map((group) => group[0]).sort((a, b) => a.site.position - b.site.position || a.id.localeCompare(b.id));
  const fanGap = 20; // > (12 px text height + 2 px clearance) * sqrt(2)
  const clusters: Array<typeof entries> = [];
  for (const entry of entries) {
    const previous = clusters[clusters.length - 1];
    if (previous && bpToX(entry.site.position + 1) - bpToX(previous[previous.length - 1].site.position + 1) < fanGap) previous.push(entry);
    else clusters.push([entry]);
  }
  for (const cluster of clusters.filter((group) => group.length > 1)) {
    for (const { id } of cluster) labelClusters.set(id, cluster[0].id);
  }
  // Cache enzyme label widths per unique enzyme name once per render so nested
  // candidate searches do not repeatedly measure the same string.
  const enzymeWidthCache = new Map<string, number>();
  const cachedEnzymeTextWidth = (name: string): number => {
    let measured = enzymeWidthCache.get(name);
    if (measured === undefined) {
      measured = enzymeTextWidth(name, 12);
      enzymeWidthCache.set(name, measured);
    }
    return measured;
  };
  const layoutTickLabels = (extraHeight: number) => {
    const placements = new Map<string, TickLabelPlacement>();
    const placedLabels: Array<ReturnType<typeof linearEnzymeLabelStrip>> = [];
    const placedLeaders: LabelLeader[] = [];
    const labelFits = (
      x: number,
      y: number,
      textWidth: number,
      strip = enzymeLabelStripWithWidth(x, y, textWidth),
    ): boolean => {
      const box = enzymeLabelScreenBoxWithWidth(x, y, textWidth);
      if (box.left < 0 || box.right > width || box.top < 0 || screenBoxesOverlap(box, titleBox)) return false;
      return (strip.v0 - strip.u1) / Math.SQRT2 >= 0
        && (strip.u0 + strip.v0) / Math.SQRT2 >= 0
        && (strip.u1 + strip.v1) / Math.SQRT2 <= width;
    };
    // Isolated names keep their cut anchor. Narrow panes retain their original
    // title-aware lane layout, without allocating a second fan tier.
    for (const { site, id } of entries) {
      if (labelClusters.has(id)) continue;
      const x = bpToX(site.position + 1);
      const textWidth = cachedEnzymeTextWidth(site.enzyme.name);
      let placed = false;
      for (const lane of TICK_LABEL_LANES) {
        const y = linearEnzymeLabelY(lane) + extraHeight;
        const strip = enzymeLabelStripWithWidth(x, y, textWidth);
        if (!labelFits(x, y, textWidth, strip)) continue;
        if (placedLabels.some((other) => linearEnzymeLabelsCollide(strip, other))) continue;
        placedLabels.push(strip);
        placements.set(id, { x, y, lane });
        placed = true;
        break;
      }
      if (!placed) {
        // Right-edge singleton whose -45° label runs past the SVG edge: shift
        // slightly left onto a short leader instead of hiding it as "+1 name".
        const probeY = linearEnzymeLabelY(0) + extraHeight;
        const probeBox = enzymeLabelScreenBoxWithWidth(x, probeY, textWidth);
        if (probeBox.right > width) {
          const y = 46 + extraHeight;
          const needed = Math.ceil(probeBox.right - width) + 2;
          for (let shift = needed; shift <= needed + 48; shift += 2) {
            const sx = x - shift;
            const strip = enzymeLabelStripWithWidth(sx, y, textWidth);
            if (!labelFits(sx, y, textWidth, strip)) continue;
            const leader: LabelLeader = {
              from: { x, y: RAIL_Y_TOP + extraHeight - TICK_HEIGHT },
              to: { x: sx, y: y + 6 },
            };
            if (placedLabels.some((other) => linearEnzymeLabelsCollide(strip, other) || enzymeLeaderHitsLabel(leader, other))
              || placedLeaders.some((other) => enzymeLeaderHitsLabel(other, strip) || enzymeLeadersCross(leader, other))) continue;
            placedLabels.push(strip);
            placedLeaders.push(leader);
            placements.set(id, { x: sx, y, lane: "fan", tier: 0, leader });
            break;
          }
        }
      }
    }
    for (const cluster of clusters.filter((group) => group.length > 1)) {
      let fitted = false;
      // A contiguous prefix uses the lower tier, a suffix the upper tier.
      // Anchors retain cut order across both tiers. Check every segment against
      // all names and leaders, including other candidates in this same fan.
      for (let count = cluster.length; count >= 1 && !fitted; count--) {
        const visible = cluster.slice(0, count);
        const visibleWidths = visible.map((entry) => cachedEnzymeTextWidth(entry.site.enzyme.name));
        const visibleCutX = visible.map((entry) => bpToX(entry.site.position + 1));
        const center = (visibleCutX[0] + visibleCutX[count - 1]) / 2;
        const idealStart = center - (count - 1) * fanGap / 2;
        const splits = extraHeight > 0
          ? [...Array.from({ length: count - 1 }, (_, i) => i + 1), 0, count]
          : [count];
        const shifts = [0];
        for (let distance = 1; distance <= Math.min(width, count * fanGap); distance++) shifts.push(-distance, distance);
        for (const split of splits) {
          for (const shift of shifts) {
            let allFit = true;
            for (let index = 0; index < count; index++) {
              const tier = extraHeight > 0 && index >= split ? 1 : 0;
              const y = 46 + extraHeight - (tier === 1 ? FAN_TIER_STEP : 0);
              const x = idealStart + shift + index * fanGap;
              if (!labelFits(x, y, visibleWidths[index])) {
                allFit = false;
                break;
              }
            }
            if (!allFit) continue;
            const candidates = visible.map((entry, index) => {
              const tier = extraHeight > 0 && index >= split ? 1 : 0;
              const y = 46 + extraHeight - (tier === 1 ? FAN_TIER_STEP : 0);
              const x = idealStart + shift + index * fanGap;
              const strip = enzymeLabelStripWithWidth(x, y, visibleWidths[index]);
              const cutX = visibleCutX[index];
              const leader: LabelLeader = {
                from: { x: cutX, y: RAIL_Y_TOP + extraHeight - TICK_HEIGHT },
                // Rise above isolated names before spreading the upper fan.
                // A small ordered spread also separates coincident cut stems.
                ...(tier === 1 ? { via: { x: cutX + (x - cutX) * 0.04, y: y + FAN_LEADER_BEND_GAP } } : {}),
                to: { x, y: y + 6 },
              };
              return { entry, x, y, tier, strip, leader };
            });
            if (candidates.some(({ strip, leader }, index) =>
              placedLabels.some((other) => linearEnzymeLabelsCollide(strip, other) || enzymeLeaderHitsLabel(leader, other))
              || placedLeaders.some((other) => enzymeLeaderHitsLabel(other, strip) || enzymeLeadersCross(leader, other))
              || candidates.some((other, otherIndex) =>
                enzymeLeaderHitsLabel(leader, other.strip)
                || (otherIndex !== index && (linearEnzymeLabelsCollide(strip, other.strip) || enzymeLeadersCross(leader, other.leader)))))) continue;
            for (const { entry, x, y, tier, strip, leader } of candidates) {
              placedLabels.push(strip);
              placedLeaders.push(leader);
              placements.set(entry.id, { x, y, lane: "fan", tier, cluster: cluster[0].id, leader });
            }
            fitted = true;
            break;
          }
          if (fitted) break;
        }
      }
    }
    return placements;
  };
  let tickLabelPlacements = layoutTickLabels(0);
  let extraTickLabelHeight = 0;
  const denseCutCluster = clusters.some((group) => new Set(group.map(({ site }) => site.position)).size >= 3);
  if (tickLabelPlacements.size < entries.length || denseCutCluster) {
    const expanded = layoutTickLabels(FAN_EXTRA_HEIGHT);
    if ((expanded.size > tickLabelPlacements.size && [...expanded.values()].some((placement) => placement.tier === 1))
      || (denseCutCluster && expanded.size >= tickLabelPlacements.size)) {
      tickLabelPlacements = expanded;
      extraTickLabelHeight = FAN_EXTRA_HEIGHT;
    }
  }
  // A live map replaces each fan with a ladder in the same band (the map's
  // height is the fan's). A rotated name the ladder would cover joins it.
  const ladderChips: Array<{ box: LinearLadderBox & { baseline: number }; entries: typeof entries }> = [];
  const ladderSeeds = portable || !onTickClick || !onHiddenNamesOpen ? [] : clusters.filter((group) => group.length > 1);
  // Keep the fan's footer room, and fall back to the fan everywhere if one cluster has no ladder.
  const fanHiddenCount = dedupedSites.filter(({ id }) => !tickLabelPlacements.has(id)).length;
  const fanPlacements = new Map(tickLabelPlacements);
  let ladderFailed = false;
  const ladderTaken = new Set<(typeof entries)[number]>();
  const ladderBoxes: LinearLadderBox[] = [];
  const ladderNameWidth = (names: string[]) => names.join(", ").length * LADDER_CHAR_PX;
  const ladderChipText = (folded: number) => `+${folded} ${folded === 1 ? "name" : "names"}`;
  const ladderTickTop = RAIL_Y_TOP + extraTickLabelHeight - TICK_HEIGHT;
  for (const seed of ladderSeeds) {
    let group = [...seed];
    let accepted: { plan: LinearLadderPlan; items: Array<typeof entries> } | null = null;
    for (let attempt = 0; attempt < 4 && !accepted; attempt++) {
      const items: Array<typeof entries> = [];
      for (const entry of group) {
        const last = items[items.length - 1];
        if (last && last[0].site.position === entry.site.position) last.push(entry);
        else items.push([entry]);
      }
      const conflicts = new Set<(typeof entries)[number]>();
      const overlaps = (a: LinearLadderBox, b: LinearLadderBox) =>
        a.left < b.right + 2 && b.left < a.right + 2 && a.top < b.bottom + 2 && b.top < a.bottom + 2;
      const plan = planLinearEnzymeLadder(
        items.map((item) => ({
          x: bpToX(item[0].site.position + 1),
          width: ladderNameWidth(item.map(({ site }) => site.enzyme.name)),
          keep: item.every((entry) => !seed.includes(entry)),
        })),
        ladderTickTop,
        width,
        (folded) => mapTextWidth(ladderChipText(folded.reduce((sum, index) => sum + items[index].length, 0)), 12) + 24,
        (box) => {
          if (screenBoxesOverlap(box, titleBox) || ladderBoxes.some((other) => overlaps(box, other))) return true;
          let hit = false;
          for (const entry of entries) {
            const placed = tickLabelPlacements.get(entry.id);
            if (!placed || group.includes(entry) || ladderTaken.has(entry) || labelClusters.has(entry.id)) continue;
            if (overlaps(box, enzymeLabelScreenBoxWithWidth(placed.x, placed.y, cachedEnzymeTextWidth(entry.site.enzyme.name)))) {
              conflicts.add(entry);
              hit = true;
            }
          }
          return hit;
        },
      );
      if (plan && (plan.chip === null || conflicts.size === 0 || attempt === 3)) accepted = { plan, items };
      else if (conflicts.size > 0) {
        group = [...group, ...conflicts].sort((a, b) => a.site.position - b.site.position || a.id.localeCompare(b.id));
      } else break;
    }
    if (!accepted) { ladderFailed = true; break; }
    const { plan, items } = accepted;
    for (const entry of group) {
      ladderTaken.add(entry);
      tickLabelPlacements.delete(entry.id);
    }
    for (const row of plan.rows) {
      // Names at one cut run in a line from the stem: rightward from its left
      // end, or leftward from its right end, so a name never reaches its leader.
      const texts = items[row.item].map(({ site }, index, all) => site.enzyme.name + (index < all.length - 1 ? "," : ""));
      const advance = (list: string[]) => list.reduce((sum, text) => sum + (text.length + 1) * LADDER_CHAR_PX, 0);
      items[row.item].forEach((entry, index) => {
        tickLabelPlacements.set(entry.id, {
          x: row.anchor === "start" ? row.textX + advance(texts.slice(0, index)) : row.textX - advance(texts.slice(index + 1)),
          y: row.baseline, lane: "ladder", cluster: group[0].id, text: texts[index], anchor: row.anchor,
          ...(index === 0 ? { ladderLeader: row.points } : {}),
        });
      });
      ladderBoxes.push(row.box);
      for (let s = 1; s < row.points.length; s++) {
        const [p, q] = [row.points[s - 1], row.points[s]];
        ladderBoxes.push({ left: Math.min(p.x, q.x), top: Math.min(p.y, q.y), right: Math.max(p.x, q.x), bottom: Math.max(p.y, q.y) });
      }
    }
    if (plan.chip) {
      ladderBoxes.push(plan.chip);
      const shown = new Set(plan.shown);
      ladderChips.push({ box: plan.chip, entries: items.flatMap((item, index) => shown.has(index) ? [] : item) });
    }
  }
  // A ladder that folds names gives way to a fan that names every cut at the normal height,
  // when no fan name, at the width its letters are drawn, meets another name or its leader.
  const fanNamesClear = (): boolean => {
    const drawn = entries.map(({ site, id }) => {
      const { x, y, leader } = fanPlacements.get(id)!;
      return { strip: enzymeLabelStripWithWidth(x, y, site.enzyme.name.length * LADDER_CHAR_PX), leader };
    });
    return drawn.every((name) => drawn.every((other) => name === other
      || (!linearEnzymeLabelsCollide(name.strip, other.strip) && !(other.leader && enzymeLeaderHitsLabel(other.leader, name.strip)))));
  };
  if (ladderFailed || (ladderChips.length > 0 && fanHiddenCount === 0 && extraTickLabelHeight === 0 && fanNamesClear())) {
    tickLabelPlacements = fanPlacements;
    ladderChips.length = 0;
  }
  const ladderChipIds = new Set(ladderChips.flatMap(({ entries: folded }) => folded.map(({ id }) => id)));
  // Grouped density markers carry several cuts, none named by the singleton
  // label solver. Count and disclose every member, in biological cut order.
  const orderedCuts = [...dedupedSites]
    .sort((a, b) => a.site.position - b.site.position || a.id.localeCompare(b.id));
  const hiddenEntries = orderedCuts.filter(({ id }) => !tickLabelPlacements.has(id) && !ladderChipIds.has(id));
  const hiddenNames = hiddenEntries
    .map(({ site }) => `${site.enzyme.name} at ${formatGenBankNumber(site.position)}`);
  // One menu lists every name the map left off: the footer's "+N names" when cut
  // names are left, else the first ladder chip (its cuts, then the feature names).
  const combinedMenu = hiddenNames.length > 0 || ladderChips.length > 0;
  const railYTop = RAIL_Y_TOP + extraTickLabelHeight;
  const featureTrackTop = FEATURE_TRACK_TOP + extraTickLabelHeight;
  fragLabelTop += extraTickLabelHeight;
  rulerTop += extraTickLabelHeight;
  let hiddenFeatureNames: Array<{ feature: Feature; featureId?: string }> = [];
  const hiddenNamesButton = !!onTickClick && !!onHiddenNamesOpen;
  const hiddenNamesRowHeight = hiddenNamesButton ? HIDDEN_NAMES_BUTTON_ROW_HEIGHT : HIDDEN_NAMES_ROW_HEIGHT;
  svgHeight += extraTickLabelHeight + (Math.max(hiddenNames.length, fanHiddenCount) > 0 ? hiddenNamesRowHeight : 0);

  // SVG root.
  const svg = document.createElementNS(SVG_NS, "svg");
  const precomputedNameBoxes: LinearNameBox[] = [];
  const recordNameBox = (
    x: number,
    y: number,
    widthPx: number,
    heightPx: number,
    anchor: "start" | "middle" | "end" = "start",
    baseline: "alphabetic" | "middle" = "alphabetic",
  ): void => {
    if (!(widthPx > 0 && heightPx > 0)) return;
    const left = anchor === "end" ? x - widthPx : anchor === "middle" ? x - widthPx / 2 : x;
    const top = baseline === "middle" ? y - heightPx / 2 : y - heightPx * 0.8;
    precomputedNameBoxes.push({ x: left, y: top, width: widthPx, height: heightPx });
  };
  svg.setAttribute("xmlns", SVG_NS);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(svgHeight));
  svg.setAttribute("viewBox", `0 0 ${width} ${svgHeight}`);
  svg.setAttribute("class", "molbio-linear-rmap-svg");
  const interactive = typeof onTickClick === "function" || typeof onFeatureClick === "function";
  // An img role makes every descendant presentational. Interactive maps use a
  // named group so their restriction and feature buttons remain in the
  // accessibility tree; passive/exported maps remain a single named image.
  svg.setAttribute("role", interactive ? "group" : "img");
  svg.setAttribute("data-interactive", String(interactive));
  setSvgAccessibleLabel(
    svg,
    `${plasmid.name}, ${formatBp(seqLen)} total, ${plasmid.topology} construct shown as a linear restriction map${hiddenNames.length > 0 ? `. ${hiddenNames.length} more restriction names: ${hiddenNames.join("; ")}` : ""}${hiddenPrimerNames.length > 0 ? `. ${hiddenPrimerNames.length} more primer names: ${hiddenPrimerNames.join("; ")}` : ""}`,
    svg,
  );
  svg.setAttribute("data-construct-name", plasmid.name);
  svg.setAttribute("data-construct-length-bp", String(seqLen));
  svg.setAttribute("data-sequence-length", String(seqLen));
  svg.setAttribute("data-restriction-site-count", String(dedupedSites.length));
  svg.setAttribute("data-restriction-marker-count", String(restrictionGroups.length));
  svg.setAttribute("data-restriction-sites-aggregated", String(restrictionSitesAggregated));
  const restrictionDescription = document.createElementNS(SVG_NS, "desc");
  const restrictionSummary = restrictionSitesAggregated
    ? `${dedupedSites.length.toLocaleString()} restriction sites are summarized in ${restrictionGroups.length.toLocaleString()} density markers at this zoom. Zoom in for individual cut sites.`
    : `${dedupedSites.length.toLocaleString()} individual restriction sites are shown.`;
  restrictionDescription.textContent = [
    ...sites.filter((site) => site.enzyme.digestUnavailableReason).map((site) => recognitionOnlySiteDescription(site, seqLen)),
    `${plasmid.name} is ${formatBp(seqLen)} total.`,
    restrictionSummary,
    showFragmentLengths && uniquePositions.length > 0 && !restrictionSitesAggregated
      ? "Digest-fragment brackets report fragment lengths, not total construct length."
      : "",
  ].filter(Boolean).join(" ");
  svg.appendChild(restrictionDescription);

  // ── Construct identity ───────────────────────────────────────────────────
  // Full and concurrent linear projections share this stable name + length.
  const identityName = document.createElementNS(SVG_NS, "text");
  identityName.setAttribute("x", String(width / 2));
  identityName.setAttribute("y", "14");
  identityName.setAttribute("text-anchor", "middle");
  identityName.setAttribute("class", "molbio-linear-rmap-identity-name");
  identityName.setAttribute("aria-hidden", "true");
  identityName.setAttribute("data-full-label", plasmid.name);
  identityName.setAttribute("data-label-truncated", String(identityLabel.truncated));
  identityName.setAttribute("data-estimated-width-px", identityLabel.estimatedWidth.toFixed(1));
  identityName.textContent = identityLabel.displayName;
  svg.appendChild(identityName);
  recordNameBox(width / 2, 14, identityLabel.estimatedWidth, 14, "middle", "alphabetic");

  const identityMeta = document.createElementNS(SVG_NS, "text");
  identityMeta.setAttribute("x", String(width / 2));
  identityMeta.setAttribute("y", "28");
  identityMeta.setAttribute("text-anchor", "middle");
  identityMeta.setAttribute("class", "molbio-linear-rmap-identity-meta");
  identityMeta.setAttribute("aria-hidden", "true");
  identityMeta.textContent = identityMetaText;
  svg.appendChild(identityMeta);
  recordNameBox(width / 2, 28, mapTextWidth(identityMetaText, 12), 12, "middle", "alphabetic");

  svg.setAttribute("data-restriction-hidden-name-count", String(hiddenNames.length));
  svg.setAttribute("data-restriction-fan-extra-height", String(extraTickLabelHeight));
  // Appended last, so its keyboard stop follows the cuts and features.
  let hiddenNamesDisclosure: SVGTextElement | null = null;
  let hiddenNamesHit: SVGRectElement | null = null;
  if (hiddenNames.length > 0) {
    const disclosure = document.createElementNS(SVG_NS, "text");
    hiddenNamesDisclosure = disclosure;
    disclosure.setAttribute("x", String(width / 2));
    disclosure.setAttribute("y", String(svgHeight - (hiddenNamesButton ? 8 : 4)));
    disclosure.setAttribute("text-anchor", "middle");
    disclosure.setAttribute("class", "molbio-linear-rmap-identity-meta");
    disclosure.setAttribute("data-restriction-name-overflow", String(hiddenNames.length));
    const plural = hiddenNames.length === 1 ? "name" : "names";
    const visibleLabel = `+${hiddenNames.length} ${plural}`;
    const summary = `${visibleLabel}: ${hiddenNames.join("; ")}`;
    // Visible count plus an accessible label; the map's own accessible name
    // lists the hidden names too. No native SVG <title> hover (the linear
    // schematic bars those) and no tab stop (passive graphics have none).
    // A separate footer row preserves narrow-pane title clearance and keeps
    // the note clear of names and the ruler.
    setSvgAccessibleLabel(disclosure, summary, svg);
    disclosure.textContent = visibleLabel;
    if (hiddenNamesButton && onHiddenNamesOpen) {
      // An interactive map makes the note a button that opens the list of
      // hidden cuts; a passive or exported map keeps it a plain note.
      disclosure.setAttribute("role", "button");
      disclosure.setAttribute("tabindex", "0");
      disclosure.setAttribute("focusable", "true");
      disclosure.setAttribute("aria-haspopup", "menu");
      disclosure.setAttribute("data-restriction-name-list", "true");
      disclosure.classList.add("molbio-cursor-pointer");
      const openHiddenNames = (): void => {
        onHiddenNamesOpen(
          hiddenEntries.map((entry) => ({ site: entry.site, target: restrictionTargetForEntry(entry) })),
          disclosure,
          hiddenFeatureNames,
        );
      };
      disclosure.addEventListener("click", openHiddenNames);
      disclosure.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        openHiddenNames();
      });
      // The 12 px text is the keyboard stop; a clear 24 px band around it is
      // the pointer target, so the note is as easy to hit as a button.
      const hitWidth = Math.min(width, estimateFeatureLabelWidth(disclosure.textContent) + 24);
      const hit = document.createElementNS(SVG_NS, "rect");
      hit.setAttribute("x", String(width / 2 - hitWidth / 2));
      hit.setAttribute("y", String(svgHeight - HIDDEN_NAMES_BUTTON_ROW_HEIGHT));
      hit.setAttribute("width", String(hitWidth));
      hit.setAttribute("height", String(HIDDEN_NAMES_BUTTON_ROW_HEIGHT));
      hit.setAttribute("fill", "transparent");
      hit.setAttribute("aria-hidden", "true");
      hit.setAttribute("data-restriction-name-list-hit", "true");
      hit.classList.add("molbio-cursor-pointer");
      hit.addEventListener("click", openHiddenNames);
      hiddenNamesHit = hit;
    }
  }

  // ── Rail ────────────────────────────────────────────────────────────────
  const rail = document.createElementNS(SVG_NS, "rect");
  rail.setAttribute("x", String(railLeft));
  rail.setAttribute("y", String(railYTop));
  rail.setAttribute("width", String(railWidth));
  rail.setAttribute("height", String(RAIL_THICKNESS));
  rail.setAttribute("class", "molbio-linear-rmap-rail");
  svg.appendChild(rail);

  // Rail end caps.
  for (const x of [railLeft, railRight]) {
    const cap = document.createElementNS(SVG_NS, "line");
    cap.setAttribute("x1", String(x));
    cap.setAttribute("y1", String(railYTop - 4));
    cap.setAttribute("x2", String(x));
    cap.setAttribute("y2", String(railYTop + RAIL_THICKNESS + 4));
    cap.setAttribute("class", "molbio-linear-rmap-rail-cap");
    svg.appendChild(cap);
  }

  const syncRestrictionHover = (restrictId: string, active: boolean): void => {
    svg.querySelectorAll<SVGElement>("[data-restrict-id]").forEach((el) => {
      const matches = el.getAttribute("data-restrict-id") === restrictId;
      if (active) {
        el.classList.toggle("is-hovered", matches);
      } else if (matches) {
        el.classList.remove("is-hovered");
      }
    });
  };
  const restrictionKeyboardTargets: SVGElement[] = [];
  const attachRestrictionTargetEvents = (
    el: SVGElement,
    site: RestrictionSite,
    target: LinearMapRestrictionTarget,
    keyboardTarget: boolean,
  ): void => {
    el.addEventListener("pointerenter", () => syncRestrictionHover(target.restrictId, true));
    el.addEventListener("pointerleave", () => syncRestrictionHover(target.restrictId, false));
    if (onTickClick) {
      el.classList.add("molbio-cursor-pointer");
      el.addEventListener("click", () => onTickClick(site, target));
      if (keyboardTarget) {
        el.setAttribute("tabindex", "-1");
        el.setAttribute("focusable", "true");
        el.setAttribute("role", "button");
        el.setAttribute("aria-pressed", "false");
        el.setAttribute("aria-selected", "false");
        el.addEventListener("focus", () => syncRestrictionHover(target.restrictId, true));
        el.addEventListener("blur", () => syncRestrictionHover(target.restrictId, false));
        el.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onTickClick(site, target);
        });
        restrictionKeyboardTargets.push(el);
      }
    }
  };
  const restrictionTargetForEntry = (
    entry: (typeof dedupedSites)[number],
  ): LinearMapRestrictionTarget => {
    const { site, originalSite, geometry, id } = entry;
    return {
      restrictId: id,
      enzymeName: site.enzyme.name,
      cutPosition: site.position,
      recognitionStart: geometry.recognitionStart,
      recognitionEnd: geometry.recognitionEnd,
      topCutPosition: geometry.topCutPosition,
      bottomCutPosition: geometry.bottomCutPosition,
      overhangKind: geometry.overhangKind,
      overhangLength: geometry.overhangLength,
      typeIIs: Boolean(site.enzyme.typeIIs),
      typeIIsTopOffset: site.enzyme.typeIIs
        ? relativeRestrictionTypeIIsCutOffset(
          originalSite,
          geometry,
          geometry.topCutPosition,
          plasmid.length,
          plasmid.topology,
        )
        : null,
      typeIIsBottomOffset: site.enzyme.typeIIs
        ? relativeRestrictionTypeIIsCutOffset(
          originalSite,
          geometry,
          geometry.bottomCutPosition,
          plasmid.length,
          plasmid.topology,
        )
        : null,
    };
  };

  // ── Enzyme tick marks (top track) ───────────────────────────────────────
  for (const restrictionGroup of restrictionGroups) {
    if (restrictionGroup.length > 1) {
      const meanPosition = restrictionGroup.reduce(
        (sum, entry) => sum + entry.site.position,
        0,
      ) / restrictionGroup.length;
      const orderedGroup = [...restrictionGroup].sort(
        (a, b) => a.site.position - b.site.position
          || a.site.enzyme.name.localeCompare(b.site.enzyme.name)
          || a.id.localeCompare(b.id),
      );
      const representative = orderedGroup.reduce((best, entry) => {
        const entryDistance = Math.abs(entry.site.position - meanPosition);
        const bestDistance = Math.abs(best.site.position - meanPosition);
        if (entryDistance !== bestDistance) {
          return entryDistance < bestDistance ? entry : best;
        }
        return entry.id.localeCompare(best.id) < 0 ? entry : best;
      });
      const target = restrictionTargetForEntry(representative);
      const positionStart = orderedGroup[0].site.position;
      const positionEnd = orderedGroup[orderedGroup.length - 1].site.position;
      const x = bpToX(representative.site.position + 1);
      const marker = document.createElementNS(SVG_NS, "line");
      marker.setAttribute("x1", String(x));
      marker.setAttribute("y1", String(railYTop - TICK_HEIGHT));
      marker.setAttribute("x2", String(x));
      marker.setAttribute("y2", String(railYTop));
      marker.setAttribute(
        "class",
        "molbio-linear-rmap-tick molbio-linear-rmap-tick--aggregate",
      );
      marker.setAttribute("data-site-count", String(restrictionGroup.length));
      marker.setAttribute(
        "data-position-start",
        String(positionStart),
      );
      marker.setAttribute(
        "data-position-end",
        String(positionEnd),
      );
      marker.setAttribute("data-position", String(representative.site.position));
      marker.setAttribute("data-enzyme", representative.site.enzyme.name);
      marker.setAttribute("data-restrict-id", representative.id);
      marker.setAttribute("data-representative-position", String(representative.site.position));
      marker.setAttribute("data-recognition-start", String(representative.geometry.recognitionStart));
      marker.setAttribute("data-recognition-end", String(representative.geometry.recognitionEnd));
      if (onTickClick) {
        setSvgAccessibleLabel(
          marker,
          `${restrictionGroup.length} cut sites from ${positionStart.toLocaleString()} to ${positionEnd.toLocaleString()} bp are summarized near ${Math.round(meanPosition).toLocaleString()} bp. Activating selects the nearest represented site: ${representative.site.enzyme.name} at ${representative.site.position.toLocaleString()} bp. Zoom in for individual sites.`,
          svg,
        );
      } else {
        marker.setAttribute("aria-hidden", "true");
      }
      attachRestrictionTargetEvents(marker, representative.site, target, true);
      svg.appendChild(marker);
      continue;
    }
    const { site, geometry, id } = restrictionGroup[0];
    const x = bpToX(site.position + 1);
    const cutSpans = cutSpansForLinearMap(geometry, bpToX, seqLen);
    const target = restrictionTargetForEntry(restrictionGroup[0]);
    for (const cutSpan of cutSpans) {
      const span = document.createElementNS(SVG_NS, "rect");
      span.setAttribute("x", String(cutSpan.x));
      span.setAttribute("y", String(railYTop - 7));
      span.setAttribute("width", String(cutSpan.width));
      span.setAttribute("height", "6");
      span.setAttribute("rx", geometry.overhangKind === "blunt" ? "1" : "2");
      span.setAttribute(
        "class",
        [
          `molbio-linear-rmap-cut-span--${geometry.overhangKind}`,
          site.enzyme.typeIIs ? "molbio-linear-rmap-cut-span--type-iis" : "",
          "molbio-linear-rmap-cut-span",
        ].filter(Boolean).join(" "),
      );
      span.setAttribute("data-enzyme", site.enzyme.name);
      span.setAttribute("data-restrict-id", id);
      span.setAttribute("data-position", String(site.position));
      span.setAttribute("data-cut-span-segment", cutSpan.segment);
      span.setAttribute("data-overhang-kind", geometry.overhangKind);
      span.setAttribute("data-overhang-length", String(geometry.overhangLength));
      span.setAttribute("data-top-cut", String(geometry.topCutPosition));
      span.setAttribute("data-bottom-cut", String(geometry.bottomCutPosition));
      if (site.enzyme.typeIIs) span.setAttribute("data-type-iis", "true");
      if (target.typeIIsTopOffset != null) span.setAttribute("data-type-iis-top-offset", String(target.typeIIsTopOffset));
      if (target.typeIIsBottomOffset != null) span.setAttribute("data-type-iis-bottom-offset", String(target.typeIIsBottomOffset));
      span.setAttribute("aria-hidden", "true");
      svg.appendChild(span);
    }

    const tick = document.createElementNS(SVG_NS, "line");
    tick.setAttribute("x1", String(x));
    tick.setAttribute("y1", String(railYTop - TICK_HEIGHT));
    tick.setAttribute("x2", String(x));
    tick.setAttribute("y2", String(railYTop));
    tick.setAttribute("class", site.enzyme.typeIIs ? "molbio-linear-rmap-tick molbio-linear-rmap-tick--type-iis" : "molbio-linear-rmap-tick");
    // Stroke colour comes from CSS (live DOM, theme-adaptive) + the inlineStyles
    // STYLE_MAP (export); no per-enzyme literal is set here.
    tick.setAttribute("data-enzyme", site.enzyme.name);
    tick.setAttribute("data-restrict-id", id);
    tick.setAttribute("data-position", String(site.position));
    if (labelClusters.has(id)) tick.setAttribute("data-label-cluster", labelClusters.get(id)!);
    tick.setAttribute("data-overhang-kind", geometry.overhangKind);
    tick.setAttribute("data-overhang-length", String(geometry.overhangLength));
    tick.setAttribute("data-top-cut", String(geometry.topCutPosition));
    tick.setAttribute("data-bottom-cut", String(geometry.bottomCutPosition));
    tick.setAttribute("data-recognition-start", String(geometry.recognitionStart));
    tick.setAttribute("data-recognition-end", String(geometry.recognitionEnd));
    if (site.enzyme.typeIIs) tick.setAttribute("data-type-iis", "true");
    if (target.typeIIsTopOffset != null) tick.setAttribute("data-type-iis-top-offset", String(target.typeIIsTopOffset));
    if (target.typeIIsBottomOffset != null) tick.setAttribute("data-type-iis-bottom-offset", String(target.typeIIsBottomOffset));

    const tickSummary = [
      `${site.enzyme.name} at ${formatGenBankNumber(site.position)}`,
      formatLinearRestrictionCutSummary(geometry),
      `Recognition start: ${geometry.recognitionStart}`,
      formatLinearRestrictionTypeIIsOffsetSummary(target),
    ].filter(Boolean).join("; ");
    setSvgAccessibleLabel(tick, tickSummary, svg);
    tick.setAttribute("data-cut-summary", tickSummary);

    attachRestrictionTargetEvents(tick, site, target, true);

    svg.appendChild(tick);

    // Rotated enzyme name label.
    const placement = tickLabelPlacements.get(id);
    if (!placement) continue;
    const { x: labelX, y: labelY, lane: labelLane } = placement;
    if (placement.leader) {
      const { from, via, to } = placement.leader;
      const leader = document.createElementNS(SVG_NS, "path");
      leader.setAttribute("d", `M ${from.x} ${from.y}${via ? ` L ${via.x} ${via.y}` : ""} L ${to.x} ${to.y}`);
      leader.setAttribute("class", "molbio-linear-rmap-label-leader");
      leader.setAttribute("stroke-width", "0.8");
      leader.setAttribute("fill", "none");
      leader.setAttribute("pointer-events", "none");
      leader.setAttribute("aria-hidden", "true");
      leader.setAttribute("data-restrict-id", id);
      // Paint below the ticks and all names, including those placed earlier.
      svg.insertBefore(leader, rail);
    }
    if (placement.ladderLeader) {
      const leader = document.createElementNS(SVG_NS, "path");
      leader.setAttribute("d", placement.ladderLeader.map(({ x, y }, index) => `${index ? "L" : "M"} ${x} ${y}`).join(" "));
      leader.setAttribute("class", "molbio-linear-rmap-label-leader");
      leader.setAttribute("stroke-width", "0.8");
      leader.setAttribute("fill", "none");
      leader.setAttribute("pointer-events", "none");
      leader.setAttribute("aria-hidden", "true");
      leader.setAttribute("data-restrict-id", id);
      leader.setAttribute("data-ladder-leader", "true");
      svg.insertBefore(leader, rail);
    }
    const label = document.createElementNS(SVG_NS, "text");
    label.setAttribute("x", String(labelX));
    label.setAttribute("y", String(labelY));
    if (labelLane !== "ladder") label.setAttribute("transform", `rotate(-45, ${labelX}, ${labelY})`);
    else if (placement.anchor === "end") label.setAttribute("text-anchor", "end");
    label.setAttribute("data-label-lane", String(labelLane));
    if (placement.tier != null) label.setAttribute("data-label-tier", String(placement.tier));
    if (placement.cluster) label.setAttribute("data-label-cluster", placement.cluster);
    label.setAttribute("class", site.enzyme.typeIIs ? "molbio-linear-rmap-tick-label molbio-linear-rmap-tick-label--type-iis" : "molbio-linear-rmap-tick-label");
    // Fill colour comes from CSS (live DOM) + the inlineStyles STYLE_MAP (export).
    label.setAttribute("data-enzyme", site.enzyme.name);
    label.setAttribute("data-restrict-id", id);
    label.setAttribute("data-position", String(site.position));
    label.setAttribute("data-overhang-kind", geometry.overhangKind);
    label.setAttribute("data-overhang-length", String(geometry.overhangLength));
    label.setAttribute("data-top-cut", String(geometry.topCutPosition));
    label.setAttribute("data-bottom-cut", String(geometry.bottomCutPosition));
    label.setAttribute("data-recognition-start", String(geometry.recognitionStart));
    label.setAttribute("data-recognition-end", String(geometry.recognitionEnd));
    if (site.enzyme.typeIIs) label.setAttribute("data-type-iis", "true");
    if (target.typeIIsTopOffset != null) label.setAttribute("data-type-iis-top-offset", String(target.typeIIsTopOffset));
    if (target.typeIIsBottomOffset != null) label.setAttribute("data-type-iis-bottom-offset", String(target.typeIIsBottomOffset));
    setSvgAccessibleLabel(label, tickSummary, svg);
    label.textContent = placement.text ?? site.enzyme.name;
    attachRestrictionTargetEvents(label, site, target, false);
    svg.appendChild(label);
    if (labelLane === "ladder") {
      const textWidth = (label.textContent.length) * LADDER_CHAR_PX;
      recordNameBox(labelX, labelY, textWidth, 14, placement.anchor === "end" ? "end" : "start", "alphabetic");
    } else {
      const box = enzymeLabelScreenBoxWithWidth(labelX, labelY, cachedEnzymeTextWidth(site.enzyme.name));
      precomputedNameBoxes.push({
        x: box.left,
        y: box.top,
        width: box.right - box.left,
        height: box.bottom - box.top,
      });
    }
  }
  restrictionKeyboardTargets.forEach((target, index) => {
    target.setAttribute("aria-posinset", String(index + 1));
    target.setAttribute("aria-setsize", String(restrictionKeyboardTargets.length));
    if (index === 0) target.setAttribute("tabindex", "0");
    target.addEventListener("keydown", (event: KeyboardEvent) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        nextIndex = (index + 1) % restrictionKeyboardTargets.length;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        nextIndex = (index - 1 + restrictionKeyboardTargets.length)
          % restrictionKeyboardTargets.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = restrictionKeyboardTargets.length - 1;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      restrictionKeyboardTargets.forEach((candidate) => {
        candidate.setAttribute("tabindex", "-1");
      });
      const nextTarget = restrictionKeyboardTargets[nextIndex];
      nextTarget.setAttribute("tabindex", "0");
      (nextTarget as SVGElement & { focus?: () => void }).focus?.();
    });
  });

  // Keep primer artwork in its existing paint layer. Its keyboard targets
  // are appended after the features below, matching the bands' reading order.
  const primerTrack = primerPlacements.length > 0 || hiddenPrimerNames.length > 0
    ? svg.appendChild(document.createElementNS(SVG_NS, "g"))
    : null;

  // ── Feature boxes (middle track) ────────────────────────────────────────
  if (showFeatures && plasmid.features.length > 0) {
    for (const { span, lane, nested } of featureLaneAssignments) {
      const { feature } = span;
      const actualStart = span.glyphStart;
      const actualEnd = span.glyphEnd;
      const fx = bpToX(actualStart);
      const fw = Math.max(2, bpToX(actualEnd) - fx);
      const yOffset = lane * (FEATURE_TRACK_HEIGHT + FEATURE_LANE_GAP);

      const colorVar = colorVarForFeature(span.featureIndex);
      // In monotone, ignore the explicit /color —
      // it would paint a literal hex straight onto the SVG glyph, leaking
      // chroma into the greyscale theme. Route through the per-type token,
      // which body.molbio-theme-mono remaps to a grayscale ramp (preserving
      // type differentiation). The var() path is mono-safe; only explicit
      // colors need this guard.
      const isMono = document.body?.classList.contains("molbio-theme-mono") ?? false;
      const fill = !isMono && feature.color ? feature.color : `var(${colorVar})`;

      const shape = resolveFeatureShape(feature);
      const featureId = featureIdForIndex?.(feature, span.featureIndex);
      const glyph = createLinearFeatureGlyph(feature, shape, fx, fw, fill, yOffset + extraTickLabelHeight);
      // On screen only: the portable export keeps its classes, and its bytes.
      glyph.setAttribute("class", `molbio-linear-rmap-feature molbio-linear-rmap-feature--${shape}`
        + (portable ? "" : ` molbio-feature-class--${featureClassForType(feature.type)}`));
      if (shape === "terminator" || shape === "origin") {
        glyph.setAttribute("fill", "none");
        glyph.setAttribute("stroke", fill);
        glyph.setAttribute("stroke-width", "2");
      } else {
        glyph.setAttribute("fill", fill);
        glyph.setAttribute("stroke", "none");
        glyph.setAttribute("stroke-width", "0");
      }
      glyph.setAttribute("data-feature-name", feature.name);
      glyph.setAttribute("data-feature-key", String(span.featureIndex));
      if (featureId) {
        glyph.setAttribute("data-feature-id", featureId);
        glyph.setAttribute("data-workbench-feature-id", featureId);
      }
      glyph.setAttribute("data-feature-shape", shape);
      glyph.setAttribute("data-feature-lane", String(lane));
      if (nested) glyph.setAttribute("data-feature-nested", "true");

      const featureSummary = [
        feature.name,
        `${feature.type} | ${formatBpRange(feature.start, feature.end)}`,
        feature.strand === 1 ? "forward (+)" : feature.strand === -1 ? "reverse (-)" : "unstranded",
      ].join("\n");
      setSvgAccessibleLabel(glyph, featureSummary, svg);
      glyph.setAttribute("data-feature-summary", featureSummary);
      // Origin-wrap features render as two glyphs sharing one feature id; only the
      // longer part carries the name label + announces, so hide the shorter half
      // from assistive tech to avoid a double announce.
      if (!span.isLabelPart) glyph.setAttribute("aria-hidden", "true");

      if (onFeatureClick) {
        const capturedFeature = feature;
        const capturedFeatureId = featureId;
        glyph.classList.add("molbio-cursor-pointer");
        glyph.addEventListener("click", () => onFeatureClick(capturedFeature, capturedFeatureId));
        if (span.isLabelPart) {
          glyph.setAttribute("role", "button");
          glyph.setAttribute("tabindex", "0");
          glyph.setAttribute("focusable", "true");
          glyph.setAttribute("aria-pressed", "false");
          glyph.setAttribute("aria-selected", "false");
          glyph.addEventListener("keydown", (event: KeyboardEvent) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onFeatureClick(capturedFeature, capturedFeatureId);
          });
        }
      }

      svg.appendChild(glyph);

      // Wrap features draw two glyphs but ONE name label (on the longer part);
      // the shorter half skips the label so the name isn't printed twice.
      if (!span.isLabelPart) continue;

      // The name was placed with the rows; one without room is listed in
      // "+N names", and the bar keeps its full accessible name.
      const labelLayout = featureLabelLayouts.get(span);
      if (!labelLayout) continue;
      const labelY = featureTrackTop + yOffset + FEATURE_TRACK_HEIGHT / 2 + 1;

      const ftLabel = document.createElementNS(SVG_NS, "text");
      ftLabel.setAttribute("x", String(labelLayout.x));
      ftLabel.setAttribute("y", String(labelY));
      ftLabel.setAttribute("dominant-baseline", "middle");
      ftLabel.setAttribute("class", "molbio-linear-rmap-feature-label");
      ftLabel.setAttribute("text-anchor", labelLayout.textAnchor);
      ftLabel.setAttribute("data-label-placement", labelLayout.placement);
      ftLabel.setAttribute("data-full-label", feature.name);
      ftLabel.setAttribute("data-label-truncated", String(labelLayout.displayName !== feature.name));
      ftLabel.setAttribute("data-feature-key", String(span.featureIndex));
      if (featureId) {
        ftLabel.setAttribute("data-feature-id", featureId);
        ftLabel.setAttribute("data-workbench-feature-id", featureId);
      }
      ftLabel.textContent = labelLayout.displayName;
      if (onFeatureClick) {
        // The name is the larger target; it selects through the same path as
        // its glyph. The glyph stays the one keyboard/AT button.
        const capturedFeature = feature;
        const capturedFeatureId = featureId;
        ftLabel.setAttribute("data-feature-label-hit", "true");
        ftLabel.setAttribute("aria-hidden", "true");
        ftLabel.addEventListener("click", () => onFeatureClick(capturedFeature, capturedFeatureId));
        if (labelLayout.displayName !== feature.name) {
          attachFullFeatureNameReveal(svg, glyph, ftLabel, feature.name, labelLayout, fx, fw, width);
        }
      }
      svg.appendChild(ftLabel);
      recordNameBox(
        labelLayout.x,
        labelY,
        Math.max(labelLayout.labelWidth, labelLayout.displayName.length * 7),
        14,
        labelLayout.textAnchor,
        "middle",
      );
    }

    // Bars omitted for lack of lanes are "+N more"; drawn bars whose names
    // found no room are "+N names". Both sit at the right end of the extra row.
    const overflowTrackMiddle = featureTrackTop
      + Math.max(0, preComputedLaneCount - 1) * (FEATURE_TRACK_HEIGHT + FEATURE_LANE_GAP)
      + FEATURE_TRACK_HEIGHT / 2;
    const unnamedIndexes = [...new Set(unnamedFeatureIndexes)];
    if (opts.combineHiddenNames && combinedMenu) {
      hiddenFeatureNames = unnamedIndexes.map((i) => ({
        feature: plasmid.features[i], featureId: featureIdForIndex?.(plasmid.features[i], i),
      }));
    }
    const featureNotes = [
      { indexes: [...overflowFeatureIndexes], kind: "overflow" as const,
        text: `+${overflowFeatureIndexes.size} more`,
        noun: overflowFeatureIndexes.size === 1 ? "feature" : "features" },
      { indexes: unnamedIndexes, kind: "names" as const,
        text: `+${unnamedIndexes.length} ${unnamedIndexes.length === 1 ? "name" : "names"}`, noun: "" },
    ].filter((note) => note.indexes.length > 0 && (note.kind !== "names" || !opts.combineHiddenNames || !combinedMenu));
    let noteRight = railRight;
    for (const note of featureNotes) {
      const hiddenFeatureIndexes = note.indexes;
      const overflow = document.createElementNS(SVG_NS, "text");
      overflow.setAttribute("x", String(noteRight));
      overflow.setAttribute("y", String(overflowTrackMiddle + 1));
      overflow.setAttribute("text-anchor", "end");
      overflow.setAttribute("dominant-baseline", "middle");
      overflow.setAttribute("class", "molbio-linear-rmap-feature-label");
      if (note.kind === "overflow") overflow.setAttribute("data-feature-overflow", "true");
      else overflow.setAttribute("data-feature-name-overflow", String(hiddenFeatureIndexes.length));
      overflow.setAttribute("data-hidden-feature-indexes", hiddenFeatureIndexes.join(","));
      overflow.setAttribute("role", "note");
      overflow.setAttribute("tabindex", "0");
      overflow.setAttribute("focusable", "true");
      overflow.classList.add("molbio-pointer-events-auto");
      const hiddenNames = hiddenFeatureIndexes.map((i) => plasmid.features[i].name);
      const overflowText = note.text;
      // The accessible name starts with the visible text, then lists the names.
      setSvgAccessibleLabel(
        overflow,
        note.kind === "overflow"
          ? `${overflowText} ${note.noun}: ${hiddenNames.join(", ")}`
          : `${overflowText}: ${hiddenNames.join("; ")}`,
        svg,
      );
      overflow.textContent = overflowText;
      overflow.setAttribute("title", hiddenNames.join(", "));
      const hitWidth = Math.min(width, estimateFeatureLabelWidth(overflowText) + 24);
      if (onFeatureClick && onHiddenFeaturesOpen) {
        // An interactive map makes the note a button that lists the hidden
        // features; a passive or exported map keeps it a note.
        overflow.setAttribute("role", "button");
        overflow.setAttribute("aria-haspopup", "menu");
        overflow.setAttribute(note.kind === "overflow" ? "data-feature-overflow-list" : "data-feature-name-list", "true");
        overflow.classList.add("molbio-cursor-pointer");
        const openHiddenFeatures = (): void => {
          onHiddenFeaturesOpen(
            hiddenFeatureIndexes.map((i) => ({
              feature: plasmid.features[i],
              featureId: featureIdForIndex?.(plasmid.features[i], i),
            })),
            overflow,
          );
        };
        overflow.addEventListener("click", openHiddenFeatures);
        overflow.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          openHiddenFeatures();
        });
        // The 12 px text is the keyboard stop; a clear 24 px band around it
        // is the pointer target. The band stays inside the badge's own track
        // and the lane gaps around it.
        const hit = document.createElementNS(SVG_NS, "rect");
        hit.setAttribute("x", String(Math.max(0, Math.min(width - hitWidth, noteRight + 12 - hitWidth))));
        hit.setAttribute("y", String(overflowTrackMiddle - 12));
        hit.setAttribute("width", String(hitWidth));
        hit.setAttribute("height", "24");
        hit.setAttribute("fill", "transparent");
        hit.setAttribute("aria-hidden", "true");
        hit.setAttribute(note.kind === "overflow" ? "data-feature-overflow-hit" : "data-feature-name-list-hit", "true");
        hit.classList.add("molbio-cursor-pointer");
        hit.classList.add("molbio-pointer-events-auto");
        hit.addEventListener("click", openHiddenFeatures);
        svg.appendChild(hit);
      }
      svg.appendChild(overflow);
      recordNameBox(
        noteRight,
        overflowTrackMiddle + 1,
        Math.max(estimateFeatureLabelWidth(overflowText), overflowText.length * 7),
        14,
        "end",
        "middle",
      );
      noteRight -= hitWidth;
    }
  }

  // ── Library primers (thin arrows under the features) ────────────────────
  if (primerTrack) {
    primerTrack.setAttribute("class", "molbio-map-primer-track");
    primerTrack.setAttribute("data-primer-hidden-count", String(hiddenPrimerNames.length));
    const primerControls = opts.onSelectRange
      ? svg.appendChild(document.createElementNS(SVG_NS, "g"))
      : null;
    if (primerControls) {
      primerControls.setAttribute("class", "molbio-map-primer-controls");
      primerTrack.setAttribute("aria-hidden", "true");
    }
    const bandTop = featureTrackTop + featureTrackTotalHeight + PRIMER_BAND_GAP;
    for (const { site, row, parts, label } of primerPlacements) {
      const y = bandTop + row * PRIMER_ROW_HEIGHT + PRIMER_ROW_HEIGHT / 2;
      const top = y - PRIMER_ARROW_HEIGHT / 2;
      const bottom = y + PRIMER_ARROW_HEIGHT / 2;
      const group = document.createElementNS(SVG_NS, "g");
      group.setAttribute("class", "molbio-map-primer");
      group.setAttribute("data-primer-id", site.id);
      group.setAttribute("data-primer-name", site.primerName);
      if (label && label.text !== site.primerName) group.setAttribute("data-primer-name-truncated", "true");
      group.setAttribute("data-primer-start", String(site.start));
      group.setAttribute("data-primer-end", String(site.end));
      group.setAttribute("data-primer-strand", String(site.strand));
      // Only transparent hit rectangles are duplicated. All arrows and names
      // keep their original positions and paint order in the artwork layer.
      const control = primerControls ? group.cloneNode(false) as SVGGElement : null;
      if (control) group.setAttribute("class", "molbio-map-primer-artwork");
      for (const part of parts) {
        const head = part.head ? Math.min(PRIMER_ARROW_HEAD_PX, part.right - part.left) : 0;
        const d = !part.head
          ? `M ${part.left} ${top} H ${part.right} V ${bottom} H ${part.left} Z`
          : site.strand > 0
            ? `M ${part.left} ${top} H ${part.right - head} V ${top - PRIMER_ARROW_HEAD_RISE} L ${part.right} ${y}`
              + ` L ${part.right - head} ${bottom + PRIMER_ARROW_HEAD_RISE} V ${bottom} H ${part.left} Z`
            : `M ${part.right} ${top} H ${part.left + head} V ${top - PRIMER_ARROW_HEAD_RISE} L ${part.left} ${y}`
              + ` L ${part.left + head} ${bottom + PRIMER_ARROW_HEAD_RISE} V ${bottom} H ${part.right} Z`;
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("class", `molbio-map-primer-arrow molbio-map-primer-arrow--${site.strand > 0 ? "forward" : "reverse"}${site.preview ? " molbio-map-primer-arrow--preview" : ""}`);
        path.setAttribute("d", d);
        if (opts.onSelectRange) {
          const hit = document.createElementNS(SVG_NS, "rect");
          hit.setAttribute("class", "molbio-map-primer-hit");
          hit.setAttribute("x", String(part.left - PRIMER_HIT_PAD));
          hit.setAttribute("y", String(y - PRIMER_HIT_HEIGHT / 2));
          hit.setAttribute("width", String(part.right - part.left + 2 * PRIMER_HIT_PAD));
          hit.setAttribute("height", String(PRIMER_HIT_HEIGHT));
          hit.setAttribute("fill", "transparent");
          hit.setAttribute("data-primer-hit", "true");
          hit.setAttribute("aria-hidden", "true");
          group.appendChild(hit);
        }
        group.appendChild(path);
      }
      const arrows = Array.from(group.querySelectorAll<SVGElement>("path.molbio-map-primer-arrow"));
      if (opts.onSelectRange && control && primerControls) {
        for (const hit of Array.from(group.querySelectorAll(".molbio-map-primer-hit"))) {
          control.appendChild(hit.cloneNode(true));
        }
        const headIndex = parts.findIndex((part) => part.head);
        wirePrimerArrow(svg, site, control, [group], arrows[Math.max(0, headIndex)] ?? group, opts.onSelectRange);
        primerControls.appendChild(control);
      } else {
        group.setAttribute("role", "img");
        setSvgAccessibleLabel(group,
          `${site.primerName}, ${site.strand > 0 ? "forward" : "reverse"}, ${formatBpRange(site.start, site.end)}`, svg);
      }
      primerTrack.appendChild(group);
      if (!label) continue;
      const text = document.createElementNS(SVG_NS, "text");
      text.setAttribute("class", "molbio-map-primer-label");
      text.setAttribute("x", String(label.x));
      text.setAttribute("y", String(y + 1));
      text.setAttribute("text-anchor", label.anchor);
      text.setAttribute("dominant-baseline", "middle");
      text.setAttribute("aria-hidden", "true");
      text.textContent = label.text;
      group.appendChild(text);
      recordNameBox(
        label.x,
        y + 1,
        Math.max(primerNameWidth(label.text), label.text.length * 7),
        14,
        label.anchor,
        "middle",
      );
    }
  }

  // ── Fragment length labels (bottom track) ──────────────────────────────
  if (showFragmentLengths && uniquePositions.length > 0 && !restrictionSitesAggregated) {
    const fragmentTrack = document.createElementNS(SVG_NS, "g");
    fragmentTrack.setAttribute("class", "molbio-linear-rmap-fragment-track");
    fragmentTrack.setAttribute("data-track-label", "Digest fragments");
    setSvgAccessibleLabel(
      fragmentTrack,
      "Digest fragments; bracket labels are fragment lengths, not total construct length",
      svg,
    );
    svg.appendChild(fragmentTrack);

    const fragmentTrackLabel = document.createElementNS(SVG_NS, "text");
    fragmentTrackLabel.setAttribute("x", String(railLeft));
    fragmentTrackLabel.setAttribute("y", String(fragLabelTop - FRAG_TRACK_LABEL_HEIGHT));
    fragmentTrackLabel.setAttribute("class", "molbio-linear-rmap-frag-track-label");
    fragmentTrackLabel.setAttribute("aria-hidden", "true");
    fragmentTrackLabel.textContent = "Digest fragments";
    fragmentTrack.appendChild(fragmentTrackLabel);
    recordNameBox(
      railLeft,
      fragLabelTop - FRAG_TRACK_LABEL_HEIGHT,
      Math.max(mapTextWidth("Digest fragments", 12), "Digest fragments".length * 7),
      12,
      "start",
      "alphabetic",
    );

    const placedFragLabels: Array<{ x: number; width: number }> = [];

    // Draw ONE fragment as a bracket spanning [leftBp..rightBp] with a length
    // label. `lengthBp` is passed explicitly (not derived from the drawn span)
    // so the circular wrap fragment can carry its TRUE combined length even
    // though it is drawn on only one of its two end segments.
    const drawFragment = (leftBp: number, rightBp: number, lengthBp: number, isWrap = false) => {
      if (lengthBp <= 0) return;
      const leftX = bpToX(leftBp);
      const rightX = bpToX(rightBp);
      if (rightX - leftX <= 0) return;
      const midX = (leftX + rightX) / 2;

      // Draw a bracket line between the two boundaries.
      // BracketY follows the lane-aware fragLabelTop so it sits
      // BELOW any extra feature lanes.
      const bracketY = fragLabelTop - 4;
      for (const bx of [leftX, rightX]) {
        const vert = document.createElementNS(SVG_NS, "line");
        vert.setAttribute("x1", String(bx));
        vert.setAttribute("y1", String(bracketY - 3));
        vert.setAttribute("x2", String(bx));
        vert.setAttribute("y2", String(bracketY + 3));
        vert.setAttribute("class", "molbio-linear-rmap-frag-bracket");
        vert.setAttribute("data-fragment-length-bp", String(lengthBp));
        if (isWrap) vert.setAttribute("data-fragment-wrap", "true");
        fragmentTrack.appendChild(vert);
      }
      const horiz = document.createElementNS(SVG_NS, "line");
      horiz.setAttribute("x1", String(leftX));
      horiz.setAttribute("y1", String(bracketY));
      horiz.setAttribute("x2", String(rightX));
      horiz.setAttribute("y2", String(bracketY));
      horiz.setAttribute("class", "molbio-linear-rmap-frag-bracket");
      horiz.setAttribute("data-fragment-length-bp", String(lengthBp));
      if (isWrap) horiz.setAttribute("data-fragment-wrap", "true");
      fragmentTrack.appendChild(horiz);

      // Fragment length text.
      const labelText = formatBp(lengthBp);
      const labelWidth = Math.max(22, mapTextWidth(labelText, 12));
      const spanWidth = Math.abs(rightX - leftX);
      const collidesWithPrior = placedFragLabels.some((placed) =>
        Math.abs(midX - placed.x) < Math.max(FRAG_LABEL_MIN_GAP, (labelWidth + placed.width) * 0.5),
      );
      if (spanWidth < labelWidth + 8 || collidesWithPrior) return;
      placedFragLabels.push({ x: midX, width: labelWidth });

      const fragText = document.createElementNS(SVG_NS, "text");
      fragText.setAttribute("x", String(midX));
      fragText.setAttribute("data-fragment-anchor-x", String(midX));
      fragText.setAttribute("data-fragment-label-width", String(labelWidth));
      fragText.setAttribute("y", String(fragLabelTop + FRAG_LABEL_HEIGHT));
      fragText.setAttribute("text-anchor", "middle");
      fragText.setAttribute("class", "molbio-linear-rmap-frag-label");
      fragText.setAttribute("data-fragment-length-bp", String(lengthBp));
      fragText.setAttribute("aria-hidden", "true");
      if (isWrap) fragText.setAttribute("data-fragment-wrap", "true");
      fragText.textContent = labelText;
      fragmentTrack.appendChild(fragText);
      recordNameBox(
        midX,
        fragLabelTop + FRAG_LABEL_HEIGHT,
        Math.max(labelWidth, labelText.length * 7),
        12,
        "middle",
        "alphabetic",
      );
    };

    for (const fragment of computeLinearMapDigestFragmentSpans(
      seqLen,
      plasmid.topology,
      uniquePositions,
    )) {
      drawFragment(
        fragment.leftBp,
        fragment.rightBp,
        fragment.lengthBp,
        fragment.isWrap,
      );
    }
  }

  // ── Scale ruler ──────────────────────────────────────────────────────────
  // Shift the ruler down by the extra lane bleed so it doesn't
  // overlap stacked features.
  renderScaleRuler(svg, seqLen, bpToX, railLeft, railRight, rulerTop, recordNameBox);

  if (opts.onSelectRange) {
    svg.classList.add("molbio-cursor-crosshair");
    let startX: number | null = null;
    let lastX = 0;
    let moved = false;
    // The selection the drag draws, its range, and how to end setting the old one aside.
    let preview: SVGGElement[] = [];
    let previewBandRect: SVGRectElement | null = null;
    let previewEdgesGroup: SVGGElement | null = null;
    let previewMetrics: LinearSelectionMetrics | null = null;
    let previewNameBoxes: LinearNameBox[] | null = null;
    let previewKey = "";
    let releaseOldSelection: ((restore: boolean) => void) | null = null;
    // Cached SVG client rect for the lifetime of a drag gesture.
    let cachedDragRect: DOMRect | null = null;
    // Animation-frame coalescing state for pointer moves during drag.
    let moveRafId: number | null = null;
    let moveRafScheduled = false;
    let pendingMoveX: number | null = null;
    // Escape ended the drag: its mouseup selects nothing.
    let cancelled = false;
    let suppressClick = false;
    // Shift: the end of the current selection that stays put.
    let anchorBp: number | null = null;
    // Shift + click on a feature: the selection that covers the whole feature,
    // and whether that is the selection already (it then stays as it is).
    let featureRange: [number, number] | null = null;
    let featureInside = false;
    const doc = svg.ownerDocument;
    const toBp = (clientX: number): number => {
      const rect = cachedDragRect ?? svg.getBoundingClientRect();
      const x = rect.width > 0 ? (clientX - rect.left) * width / rect.width : railLeft;
      return Math.max(1, Math.min(seqLen, Math.round(xToBp(x))));
    };
    /** The inclusive range from the drag start (or Shift anchor) to `clientX`. */
    const rangeTo = (clientX: number): [number, number] => {
      const from = anchorBp ?? toBp(startX!);
      const to = toBp(clientX);
      return [Math.min(from, to), Math.max(from, to)];
    };
    const cancelPendingMoveFrame = (): void => {
      if (moveRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(moveRafId);
      }
      moveRafId = null;
      moveRafScheduled = false;
      pendingMoveX = null;
    };
    const resetPreviewRefs = (): void => {
      previewBandRect = null;
      previewEdgesGroup = null;
      previewMetrics = null;
      previewNameBoxes = null;
    };
    const applyDragPreview = (clientX: number): void => {
      if (startX === null || cancelled) return;
      const [startBp, endBp] = rangeTo(clientX);
      const key = `${startBp}:${endBp}`;
      if (key === previewKey && preview.length > 0 && preview.every((el) => el.isConnected)) return;
      // The old selection steps aside at the first move: never two at once.
      releaseOldSelection ??= setMapSelectionAside(svg, () => applyInlineMapInk(svg));
      if (
        preview.length === 2
        && previewBandRect?.isConnected
        && previewEdgesGroup?.isConnected
        && previewMetrics
        && previewNameBoxes
      ) {
        const { railX, railWidth, top, bottom } = previewMetrics;
        const selectionBpToX = (bp: number): number =>
          railX + ((Math.max(1, Math.min(seqLen, bp)) - 1) / Math.max(1, seqLen - 1)) * railWidth;
        const x1 = selectionBpToX(startBp);
        const x2 = selectionBpToX(endBp);
        previewBandRect.setAttribute("x", String(Math.min(x1, x2)));
        previewBandRect.setAttribute("width", String(Math.max(2, Math.abs(x2 - x1))));
        previewBandRect.setAttribute("data-selection-start-bp", String(startBp));
        previewBandRect.setAttribute("data-selection-end-bp", String(endBp));
        syncLinearSelectionEdgeLines(
          previewEdgesGroup,
          doc,
          startBp,
          endBp,
          selectionBpToX,
          top,
          bottom,
          previewNameBoxes,
        );
      } else {
        for (const el of preview) el.remove();
        resetPreviewRefs();
        // The drag draws the committed look itself, so release changes nothing.
        preview = drawLinearMapSelection(svg, seqLen, { startBp, endBp });
        for (const el of preview) el.classList.add("molbio-linear-rmap-drag-selection");
        if (preview.length === 2) {
          previewBandRect = preview[0].querySelector<SVGRectElement>("rect.molbio-linear-rmap-selection-band");
          previewEdgesGroup = preview[1];
          previewMetrics = readLinearSelectionMetrics(svg, seqLen);
          previewNameBoxes = previewMetrics
            ? collectLinearSelectionNameBoxes(svg, previewMetrics.top, previewMetrics.bottom)
            : null;
        }
      }
      previewKey = key;
      opts.onRangePreview?.({ startBp, endBp });
    };
    const flushPendingMoveFrame = (): void => {
      const pending = pendingMoveX;
      cancelPendingMoveFrame();
      if (pending !== null) applyDragPreview(pending);
    };
    const onDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      cachedDragRect = svg.getBoundingClientRect();
      startX = event.clientX;
      lastX = event.clientX;
      moved = false;
      cancelled = false;
      anchorBp = null;
      featureRange = null;
      featureInside = false;
      const selection = event.shiftKey ? opts.selectionRange?.() ?? null : null;
      if (selection && selection.startBp <= selection.endBp) {
        // Inside the selection its end moves, as in a text editor; outside,
        // the side nearer the pointer grows.
        const bp = toBp(event.clientX);
        anchorBp = bp < selection.startBp ? selection.endBp : selection.startBp;
        // On a feature a click covers all of it; a feature that wraps the
        // origin cannot be covered on the rail, so it extends to the base.
        const target = event.target as Element | null;
        const key = typeof target?.closest === "function"
          ? target.closest("[data-feature-key]")?.getAttribute("data-feature-key")
          : null;
        const feature = key ? plasmid.features[Number(key)] : undefined;
        if (feature) featureRange = rangeCoveringFeature(selection, feature, seqLen, false);
        featureInside = !!featureRange && featureRange[0] === selection.startBp && featureRange[1] === selection.endBp;
        event.preventDefault();
      }
      doc.addEventListener("mousemove", onMove);
      doc.addEventListener("keydown", onKey, true);
      doc.addEventListener("mouseup", onUp, { once: true });
    };
    /** End the drag's drawing; `restore` brings the old selection back. */
    const endPreview = (restore: boolean) => {
      cancelPendingMoveFrame();
      const previewed = previewKey !== "";
      for (const el of preview) el.remove();
      preview = [];
      resetPreviewRefs();
      previewKey = "";
      releaseOldSelection?.(restore);
      releaseOldSelection = null;
      if (previewed) opts.onRangePreview?.(null);
    };
    const onMove = (event: MouseEvent) => {
      if (startX === null || cancelled) return;
      lastX = event.clientX;
      if (Math.abs(lastX - startX) <= 3 && !moved) return;
      moved = true;
      event.preventDefault();
      pendingMoveX = lastX;
      if (typeof requestAnimationFrame !== "function") {
        const nextX = pendingMoveX;
        pendingMoveX = null;
        applyDragPreview(nextX);
        return;
      }
      if (moveRafScheduled) return;
      moveRafScheduled = true;
      moveRafId = requestAnimationFrame(() => {
        moveRafScheduled = false;
        moveRafId = null;
        const nextX = pendingMoveX;
        pendingMoveX = null;
        if (nextX !== null) applyDragPreview(nextX);
      });
    };
    // Escape mid-drag drops the new range and brings the old selection back.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !moved || cancelled) return;
      cancelled = true;
      endPreview(true);
      event.preventDefault();
      event.stopPropagation();
    };
    const onUp = () => {
      if (startX === null) return;
      doc.removeEventListener("mousemove", onMove);
      doc.removeEventListener("keydown", onKey, true);
      if (!cancelled && moved) flushPendingMoveFrame();
      else cancelPendingMoveFrame();
      // A drag selects; a Shift + click extends the selection to the clicked
      // base, or over the whole feature clicked. A cancelled drag selects nothing.
      if (moved || anchorBp !== null) {
        if (!cancelled && (moved || !featureInside)) {
          if (moved) {
            // The drawn range stays as the new selection until the host redraws
            // it in the same place, so no frame shows none or the old one.
            const kept = new Set<Element>(preview);
            for (const el of Array.from(svg.querySelectorAll(".molbio-linear-rmap-selection-overlay"))) {
              if (!kept.has(el)) el.remove();
            }
            for (const el of preview) el.classList.remove("molbio-linear-rmap-drag-selection");
            preview = [];
            resetPreviewRefs();
            releaseOldSelection?.(false);
            releaseOldSelection = null;
          }
          opts.onSelectRange?.(...(!moved && featureRange ? featureRange : rangeTo(lastX)));
        }
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 160);
      }
      cachedDragRect = null;
      anchorBp = null;
      featureRange = null;
      featureInside = false;
      startX = null;
      cancelled = false;
      endPreview(true);
    };
    svg.addEventListener("mousedown", onDown);
    svg.addEventListener("click", (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
  if (opts.onZoomWheel) {
    let wheelRafScheduled = false;
    let pendingWheelFactor = 1;
    let pendingWheelClientX = 0;
    let hasPendingWheel = false;
    const flushWheelZoom = (): void => {
      wheelRafScheduled = false;
      if (!hasPendingWheel || !svg.isConnected) {
        hasPendingWheel = false;
        pendingWheelFactor = 1;
        return;
      }
      const factor = pendingWheelFactor;
      const clientX = pendingWheelClientX;
      hasPendingWheel = false;
      pendingWheelFactor = 1;
      const rect = svg.getBoundingClientRect();
      const fraction = rect.width > 0
        ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
        : 0.5;
      opts.onZoomWheel?.(factor, fraction);
    };
    svg.addEventListener("wheel", (event: WheelEvent) => {
      if (!isMapZoomWheel(event) || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      // The circular map's per-event factor, so one notch is the same step on both.
      pendingWheelFactor *= mapWheelZoomFactor(event);
      pendingWheelClientX = event.clientX;
      hasPendingWheel = true;
      if (typeof requestAnimationFrame !== "function") {
        flushWheelZoom();
        return;
      }
      if (wheelRafScheduled) return;
      wheelRafScheduled = true;
      requestAnimationFrame(flushWheelZoom);
    }, { passive: false });
  }
  if (hiddenNamesDisclosure && hiddenFeatureNames.length) {
    const count = hiddenNames.length + hiddenFeatureNames.length;
    const label = `+${count} names`;
    hiddenNamesDisclosure.textContent = label;
    setSvgAccessibleLabel(hiddenNamesDisclosure,
      `${label}: ${[...hiddenNames, ...hiddenFeatureNames.map(({ feature }) => `${feature.name} at ${feature.start}..${feature.end}`)].join("; ")}`, svg);
    hiddenNamesDisclosure.setAttribute("data-hidden-feature-indexes", hiddenFeatureNames.map(({ feature }) => plasmid.features.indexOf(feature)).join(","));
    if (hiddenNamesHit) {
      const hitWidth = Math.min(width, estimateFeatureLabelWidth(label) + 24);
      hiddenNamesHit.setAttribute("width", String(hitWidth));
      hiddenNamesHit.setAttribute("x", String(width / 2 - hitWidth / 2));
    }
  }
  // A ladder's "+N names" chip is the footer's note in the ladder's place: it
  // lists the folded cuts, and the feature names too when no footer note does.
  // In an interactive map it opens the same menu as "+N names", over the map.
  for (const [chipIndex, { box, entries: folded }] of ladderChips.entries()) {
    const features = chipIndex === 0 && hiddenNames.length === 0 ? hiddenFeatureNames : [];
    const text = ladderChipText(folded.length + features.length);
    const summary = `${text}: ${[
      ...folded.map(({ site }) => `${site.enzyme.name} at ${formatGenBankNumber(site.position)}`),
      ...features.map(({ feature }) => `${feature.name} at ${feature.start}..${feature.end}`),
    ].join("; ")}`;
    const hit = document.createElementNS(SVG_NS, "rect");
    hit.setAttribute("x", String(box.left));
    hit.setAttribute("y", String(box.top));
    hit.setAttribute("width", String(box.right - box.left));
    hit.setAttribute("height", String(box.bottom - box.top));
    hit.setAttribute("fill", "transparent");
    hit.setAttribute("aria-hidden", "true");
    hit.setAttribute("data-restriction-name-list-hit", "true");
    hit.classList.add("molbio-cursor-pointer");
    const chip = document.createElementNS(SVG_NS, "text");
    chip.setAttribute("x", String(box.left + 12));
    chip.setAttribute("y", String(box.baseline));
    chip.setAttribute("class", "molbio-linear-rmap-identity-meta");
    chip.setAttribute("data-ladder-chip", String(folded.length));
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");
    chip.setAttribute("focusable", "true");
    chip.setAttribute("aria-haspopup", "menu");
    chip.setAttribute("data-restriction-name-list", "true");
    chip.classList.add("molbio-cursor-pointer");
    chip.textContent = text;
    setSvgAccessibleLabel(chip, summary, svg);
    const open = (): void => onHiddenNamesOpen?.(
      folded.map((entry) => ({ site: entry.site, target: restrictionTargetForEntry(entry) })), chip, features);
    for (const el of [hit, chip]) el.addEventListener("click", open);
    chip.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open();
    });
    svg.appendChild(hit);
    svg.appendChild(chip);
    recordNameBox(box.left + 12, box.baseline, Math.max(10, box.right - box.left - 24), 12, "start", "alphabetic");
  }
  if (hiddenNamesHit) svg.appendChild(hiddenNamesHit);
  if (hiddenNamesDisclosure) {
    svg.appendChild(hiddenNamesDisclosure);
    const labelText = hiddenNamesDisclosure.textContent ?? "";
    recordNameBox(
      width / 2,
      Number(hiddenNamesDisclosure.getAttribute("y")),
      Math.max(estimateFeatureLabelWidth(labelText), labelText.length * 7),
      12,
      "middle",
      "alphabetic",
    );
  }
  if (portable && opts.includeRestrictionLabels !== false && hiddenEntries.length > 0) {
    const note = document.createElementNS(SVG_NS, "g");
    note.setAttribute("data-restriction-names-note", "true");
    const heading = document.createElementNS(SVG_NS, "text");
    heading.setAttribute("x", "12");
    heading.setAttribute("y", String(svgHeight + 15));
    heading.setAttribute("fill", "#222222");
    heading.setAttribute("font-size", "11px");
    heading.setAttribute("font-family", "sans-serif");
    heading.textContent = `Restriction cuts (${orderedCuts.length})`;
    note.appendChild(heading);
    // Each cut owns its rows, in cut order. Wrap even a long custom enzyme
    // name inside the page instead of shrinking the map or clipping the list.
    // Once any name is missing, provide a complete key, including named cuts
    // and every member represented by a grouped marker.
    let baseline = svgHeight + 30;
    for (const [index, entry] of orderedCuts.entries()) {
      const item = document.createElementNS(SVG_NS, "g");
      item.setAttribute("data-restrict-id", entry.id);
      item.setAttribute("data-position", String(entry.site.position));
      const label = `${index + 1}. ${entry.site.enzyme.name} (after ${formatGenBankNumber(entry.site.position)})`;
      const lines = wrapGraphemes(label, width - 24, 12, "… [shortened]");
      for (const line of lines) {
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", "12");
        text.setAttribute("y", String(baseline));
        text.setAttribute("fill", "#222222");
        text.setAttribute("font-size", "11px");
        text.setAttribute("font-family", "sans-serif");
        text.textContent = line;
        item.appendChild(text);
        baseline += 15;
      }
      note.appendChild(item);
    }
    svgHeight = baseline + 9;
    svg.appendChild(note);
    svg.setAttribute("height", String(svgHeight));
    svg.setAttribute("viewBox", `0 0 ${width} ${svgHeight}`);
  }
  if (portable && opts.includeRestrictionLabels === false) {
    svg.querySelectorAll(".molbio-linear-rmap-tick-label, .molbio-linear-rmap-label-leader, [data-restriction-name-overflow]")
      .forEach((el) => el.remove());
  }
  // Recognition-only matches are a note, never a tick or fragment boundary.
  if (opts.includeRestrictionLabels !== false) {
    const note = document.createElementNS(SVG_NS, "g");
    note.setAttribute("data-recognition-only-note", "true");
    for (const site of sites.filter((site) => site.enzyme.digestUnavailableReason)) {
      for (const paragraph of recognitionOnlySiteDescription(site, seqLen).split("\n")) {
        for (const line of wrapGraphemes(paragraph, width - 24, 12, "… [shortened]")) {
          const text = document.createElementNS(SVG_NS, "text");
          text.setAttribute("x", "12");
          text.setAttribute("y", String(svgHeight += 15));
          text.setAttribute("fill", portable ? "#222222" : "var(--text-normal)");
          text.setAttribute("font-size", "11px");
          text.setAttribute("font-family", "sans-serif");
          text.textContent = line;
          note.appendChild(text);
        }
      }
    }
    if (note.childElementCount) {
      svg.appendChild(note);
      svg.setAttribute("height", String(svgHeight += 9));
      svg.setAttribute("viewBox", `0 0 ${width} ${svgHeight}`);
    }
  }
  linearMapNameBoxes.set(svg, precomputedNameBoxes);
  return svg;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scale ruler
// ─────────────────────────────────────────────────────────────────────────────

function renderScaleRuler(
  svg: SVGSVGElement,
  seqLen: number,
  bpToX: (pos: number) => number,
  railLeft: number,
  railRight: number,
  // Caller-supplied ruler baseline so stacked features can push the ruler
  // down without overlapping; defaults to RULER_TOP.
  rulerTop: number = RULER_TOP,
  recordNameBox?: (
    x: number,
    y: number,
    widthPx: number,
    heightPx: number,
    anchor?: "start" | "middle" | "end",
    baseline?: "alphabetic" | "middle",
  ) => void,
): void {
  const tickStep = linearRulerTickStep(seqLen, railRight - railLeft);
  svg.setAttribute("data-ruler-tick-step", String(tickStep));

  // Ruler baseline.
  const rulerLine = document.createElementNS(SVG_NS, "line");
  rulerLine.setAttribute("x1", String(railLeft));
  rulerLine.setAttribute("y1", String(rulerTop));
  rulerLine.setAttribute("x2", String(railRight));
  rulerLine.setAttribute("y2", String(rulerTop));
  rulerLine.setAttribute("class", "molbio-linear-rmap-ruler");
  svg.appendChild(rulerLine);

  // First tick at position 1, then every tickStep.
  const tickPositions: number[] = [1];
  for (let pos = tickStep; pos < seqLen; pos += tickStep) {
    tickPositions.push(pos);
  }
  tickPositions.push(seqLen);

  const rulerLabelBoxes: Array<{ left: number; right: number }> = [];
  const visibleRulerLabels = new Set<number>();
  const rulerLabelCandidates = tickPositions.map((pos) => {
    const x = bpToX(pos);
    const text = rulerLabelText(pos, seqLen, tickStep);
    const labelWidth = estimateRulerLabelWidth(text);
    const anchor: "start" | "middle" | "end" = pos === 1 ? "start" : pos === seqLen ? "end" : "middle";
    const box = anchor === "start"
      ? { left: x, right: x + labelWidth }
      : anchor === "end"
        ? { left: x - labelWidth, right: x }
        : { left: x - labelWidth / 2, right: x + labelWidth / 2 };
    return {
      pos,
      x,
      text,
      anchor,
      box,
      priority: pos === 1 || pos === seqLen ? 2 : 1,
    };
  });
  for (const candidate of [...rulerLabelCandidates].sort((a, b) => b.priority - a.priority || a.pos - b.pos)) {
    const collides = rulerLabelBoxes.some((placed) =>
      candidate.box.left < placed.right + RULER_LABEL_MIN_GAP
      && placed.left < candidate.box.right + RULER_LABEL_MIN_GAP,
    );
    if (collides) continue;
    rulerLabelBoxes.push(candidate.box);
    visibleRulerLabels.add(candidate.pos);
  }
  const visibleTicks = tickPositions.filter((pos) => visibleRulerLabels.has(pos));
  svg.setAttribute("data-ruler-label-count", String(visibleRulerLabels.size));
  svg.setAttribute("data-ruler-tick-count", String(visibleTicks.length));

  for (const pos of visibleTicks) {
    const x = bpToX(pos);

    const tick = document.createElementNS(SVG_NS, "line");
    tick.setAttribute("x1", String(x));
    tick.setAttribute("y1", String(rulerTop));
    tick.setAttribute("x2", String(x));
    tick.setAttribute("y2", String(rulerTop + RULER_TICK_HEIGHT));
    tick.setAttribute("class", "molbio-linear-rmap-ruler-tick");
    svg.appendChild(tick);

    if (!visibleRulerLabels.has(pos)) continue;

    const lbl = document.createElementNS(SVG_NS, "text");
    const anchor = pos === 1 ? "start" : pos === seqLen ? "end" : "middle";
    const text = rulerLabelText(pos, seqLen, tickStep);
    lbl.setAttribute("x", String(x));
    lbl.setAttribute("y", String(rulerTop + RULER_LABEL_Y_OFFSET));
    lbl.setAttribute("text-anchor", anchor);
    lbl.setAttribute("class", "molbio-linear-rmap-ruler-label");
    lbl.textContent = text;
    svg.appendChild(lbl);
    recordNameBox?.(x, rulerTop + RULER_LABEL_Y_OFFSET, estimateRulerLabelWidth(text), 12, anchor, "alphabetic");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function cutSpansForLinearMap(
  geometry: RestrictionCutGeometry,
  bpToX: (pos: number) => number,
  sequenceLength: number,
): Array<{ x: number; width: number; segment: "single" | "origin-end" | "origin-start" }> {
  if (geometry.overhangLength === 0 || geometry.overhangKind === "blunt") {
    const x = bpToX(geometry.topCutPosition + 1);
    return [{ x: x - 1, width: 2, segment: "single" }];
  }
  if (geometry.overhangEndPosition < geometry.overhangStartPosition) {
    const endX = bpToX(sequenceLength);
    const startX = bpToX(geometry.overhangStartPosition);
    const originX = bpToX(1);
    const wrappedEndX = bpToX(geometry.overhangEndPosition + 1);
    return [
      {
        x: Math.min(startX, endX),
        width: Math.max(2, Math.abs(endX - startX)),
        segment: "origin-end",
      },
      {
        x: Math.min(originX, wrappedEndX),
        width: Math.max(2, Math.abs(wrappedEndX - originX)),
        segment: "origin-start",
      },
    ];
  }
  const startX = bpToX(geometry.overhangStartPosition);
  const endX = bpToX(geometry.overhangEndPosition + 1);
  return [{
    x: Math.min(startX, endX),
    width: Math.max(2, Math.abs(endX - startX)),
    segment: "single",
  }];
}

function formatLinearRestrictionCutSummary(geometry: RestrictionCutGeometry): string {
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) {
    return `blunt cut after ${geometry.topCutPosition}`;
  }
  const side = geometry.overhangKind === "5prime" ? "5' overhang" : "3' overhang";
  return `${geometry.overhangLength} bp ${side}; top nick after ${geometry.topCutPosition}; bottom nick after ${geometry.bottomCutPosition}`;
}

function formatLinearRestrictionTypeIIsOffsetSummary(target: LinearMapRestrictionTarget): string | null {
  if (!target.typeIIs || target.typeIIsTopOffset == null || target.typeIIsBottomOffset == null) return null;
  return `Type IIS: cuts top ${formatLinearRestrictionSignedOffset(target.typeIIsTopOffset)} · bottom ${formatLinearRestrictionSignedOffset(target.typeIIsBottomOffset)} from site ${formatBpRange(target.recognitionStart, target.recognitionEnd)}`;
}

function formatLinearRestrictionSignedOffset(value: number): string {
  if (value === 0) return "0";
  return value > 0 ? `+${value}` : String(value);
}

/**
 * Hover or keyboard focus on a feature with a truncated name shows the whole
 * name over the map, on a background halo, at the nearest position that stays
 * inside the map; leaving restores the truncated name beside the feature.
 */
function attachFullFeatureNameReveal(
  svg: SVGSVGElement,
  glyph: SVGElement,
  label: SVGTextElement,
  fullName: string,
  layout: { x: number; displayName: string; textAnchor: "middle" | "start" | "end" },
  fx: number,
  fw: number,
  width: number,
): void {
  // A name wider than the map wraps onto lines that fit inside it, centred on
  // the label's own row, instead of running past the map's right edge.
  const height = Number(svg.getAttribute("height"));
  const originalY = label.getAttribute("y")!;
  const lineHeight = 14;
  const lines = wrapFeatureName(fullName, Math.max(40, width - 8));
  const maxLines = Math.max(1, Math.floor((height - 32) / lineHeight));
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = fitFeatureLabel(`${lines[maxLines - 1]}…`, width - 12);
  }
  const top = Math.max(16, Math.min(height - 16 - (lines.length - 1) * lineHeight,
    Number(originalY) - (lines.length - 1) * lineHeight / 2));
  const fullWidth = Math.max(...lines.map((line) => estimateFeatureLabelWidth(line.trimEnd())));
  const preferredLeft = layout.textAnchor === "end" ? fx - FEATURE_LABEL_PAD - fullWidth : fx + fw + FEATURE_LABEL_PAD;
  const left = Math.max(2, Math.min(width - 2 - fullWidth, preferredLeft));
  let pointerInside = false;
  let focused = false;
  const sync = (): void => {
    const expanded = pointerInside || focused;
    if (expanded === label.classList.contains("is-expanded")) return;
    label.classList.toggle("is-expanded", expanded);
    if (expanded) label.style.removeProperty("fill");
    else applyInlineMapInk(svg);
    label.textContent = expanded && lines.length === 1 ? lines[0] : expanded ? "" : layout.displayName;
    label.setAttribute("y", expanded ? String(top) : originalY);
    if (expanded && lines.length > 1) {
      lines.forEach((line, index) => {
        const span = document.createElementNS(SVG_NS, "tspan");
        span.setAttribute("x", String(left));
        span.setAttribute("dy", index === 0 ? "0" : String(lineHeight));
        span.textContent = line;
        label.appendChild(span);
      });
    }
    label.setAttribute("x", String(expanded ? left : layout.x));
    label.setAttribute("text-anchor", expanded ? "start" : layout.textAnchor);
    // Paint the whole name above neighbouring glyphs and names.
    if (expanded) svg.appendChild(label);
  };
  for (const target of [glyph, label]) {
    target.addEventListener("pointerenter", () => { pointerInside = true; sync(); });
    target.addEventListener("pointerleave", () => { pointerInside = false; sync(); });
  }
  glyph.addEventListener("focus", () => { focused = true; sync(); });
  glyph.addEventListener("blur", () => { focused = false; sync(); });
}

/**
 * Break a feature name into lines no wider than maxWidth, at spaces where it
 * can. A line that ends at a space keeps it, so the lines join back into the
 * name and the label's text stays the whole name.
 */
function wrapFeatureName(name: string, maxWidth: number): string[] {
  if (estimateFeatureLabelWidth(name) <= maxWidth) return [name];
  return wrapGraphemeWords(name, maxWidth - 4, 12, "…");
}

function createLinearFeatureGlyph(
  feature: Feature,
  shape: ReturnType<typeof resolveFeatureShape>,
  x: number,
  width: number,
  fill: string,
  yOffset = 0,
): SVGElement {
  // Callers pass a per-lane y offset so stacked features don't
  // overpaint each other.  Defaults to 0 (single-lane behaviour).
  const y = FEATURE_TRACK_TOP + yOffset;
  const h = FEATURE_TRACK_HEIGHT;

  if (shape === "origin") {
    // The midpoint circle accents the origin; it must not replace the
    // annotated biological span. This compound path mirrors the circular-map
    // arc + marker contract while preserving exact start..end extent.
    const path = document.createElementNS(SVG_NS, "path");
    const mid = x + width / 2;
    const cy = y + h / 2;
    const r = Math.max(4, Math.min(7, width / 2));
    const arms = width > r * 2
      ? [`M ${x} ${cy} L ${mid - r} ${cy}`, `M ${mid + r} ${cy} L ${x + width} ${cy}`]
      : [];
    path.setAttribute(
      "d",
      [
        ...arms,
        `M ${mid + r} ${cy} A ${r} ${r} 0 1 0 ${mid - r} ${cy}`,
        `A ${r} ${r} 0 1 0 ${mid + r} ${cy}`,
      ].join(" "),
    );
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", fill);
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linecap", "round");
    return path;
  }

  if (shape === "terminator") {
    const path = document.createElementNS(SVG_NS, "path");
    const mid = x + width / 2;
    const left = Math.max(x, mid - 5);
    const right = Math.min(x + width, mid + 5);
    path.setAttribute(
      "d",
      [
        `M ${x} ${y + h / 2} L ${x + width} ${y + h / 2}`,
        `M ${mid} ${y - 2} L ${mid} ${y + h + 2}`,
        `M ${left} ${y - 2} L ${right} ${y - 2}`,
      ].join(" "),
    );
    path.setAttribute("stroke", fill);
    path.setAttribute("stroke-width", "2");
    path.setAttribute("fill", "none");
    return path;
  }

  const arrow = linearFeatureHeadLength(shape, feature.strand, width);
  if (arrow > 0) {
    // The tip is the feature's end coordinate (its start on the reverse strand).
    const poly = document.createElementNS(SVG_NS, "polygon");
    const points = feature.strand === -1
      ? [
          [x + width, y],
          [x + arrow, y],
          [x, y + h / 2],
          [x + arrow, y + h],
          [x + width, y + h],
        ]
      : [
          [x, y],
          [x + width - arrow, y],
          [x + width, y + h / 2],
          [x + width - arrow, y + h],
          [x, y + h],
        ];
    poly.setAttribute("points", points.map(([px, py]) => `${px},${py}`).join(" "));
    return poly;
  }

  const rect = document.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", String(x));
  rect.setAttribute("y", String(y));
  rect.setAttribute("width", String(width));
  rect.setAttribute("height", String(h));
  rect.setAttribute("rx", "1");
  return rect;
}

function formatBp(bp: number): string {
  // Fragment lengths are shown EXACT (a digest needs precise
  // band sizes; a 1-decimal kb would collapse e.g. 1,480 and 1,523 bp to one
  // "1.5 kb", making two distinct gel bands look identical). Thousands separator
  // keeps large sizes scannable. (Interior ruler ticks use rulerLabelText's kb.)
  return `${bp.toLocaleString()} bp`;
}

/**
 * Base 1 reads "1". Interior labels use kb on molecules of 1 kb or more,
 * with enough decimals to name each tick exactly: a 50 bp step reads 0.05,
 * 0.10, 0.15 kb. The end label is exact to the base ("5.369 kb").
 * Molecules under 1 kb use base coordinates throughout.
 */
function rulerLabelText(pos: number, seqLen: number, tickStep = 1000): string {
  if (pos === 1 || seqLen < 1000) return String(pos);
  const kb = pos / 1000;
  return `${kb.toFixed(kbDecimals(pos === seqLen ? pos : tickStep))} kb`;
}

/** Decimals (1 to 3) that write a whole number of bases exactly in kb. */
function kbDecimals(bp: number): number {
  return bp % 100 === 0 ? 1 : bp % 10 === 0 ? 2 : 3;
}

// Light-theme per-feature hue palette, mirrored from styles.css :root (the
// --molbio-color-hue-* / --molbio-stroke-hue-* block). The exported SVG forces a
// white background, so white-bg (light) hues are the correct paint regardless of
// the user's live theme — a dark-theme export should NOT bake the lifted dark
// pastels (too low-contrast on white). Monotone is the one exception: it is
// resolved live (below) so a grayscale theme exports grayscale, never colour.
const EXPORT_HUE_HEX_LIGHT: Record<string, string> = {
  "--molbio-color-hue-0": "#6fa8dc",
  "--molbio-color-hue-1": "#93c47d",
  "--molbio-color-hue-2": "#e8a34a",
  "--molbio-color-hue-3": "#b07cc6",
  "--molbio-color-hue-4": "#e0808a",
  "--molbio-color-hue-5": "#4fb0a0",
  "--molbio-color-hue-6": "#d6a93f",
  "--molbio-color-hue-7": "#e290c2",
  "--molbio-color-hue-8": "#5fbfca",
  "--molbio-color-hue-9": "#a3b85f",
  "--molbio-color-hue-10": "#c47f9e",
  "--molbio-color-hue-11": "#7e9bd9",
  "--molbio-stroke-hue-0": "#3672b8",
  "--molbio-stroke-hue-1": "#5e8f30",
  "--molbio-stroke-hue-2": "#c0822f",
  "--molbio-stroke-hue-3": "#8a56a3",
  "--molbio-stroke-hue-4": "#b85862",
  "--molbio-stroke-hue-5": "#2f8a7c",
  "--molbio-stroke-hue-6": "#aa831f",
  "--molbio-stroke-hue-7": "#b86699",
  "--molbio-stroke-hue-8": "#3a96a0",
  "--molbio-stroke-hue-9": "#7c9038",
  "--molbio-stroke-hue-10": "#9c5a78",
  "--molbio-stroke-hue-11": "#5a78b5",
};

/**
 * Resolve a `var(--molbio-(color|stroke)-hue-N)` paint value to a literal hex so
 * the standalone export renders feature colours instead of falling back to black.
 * Monotone reads the live token (grayscale ramp); every other theme uses the
 * canonical light palette because the export background is white.
 */
function resolveExportHuePaint(value: string, bodyStyle: CSSStyleDeclaration | null): string {
  const m = value.match(/var\(\s*(--molbio-(?:color|stroke)-hue-\d+)\s*(?:,[^)]*)?\)/);
  if (!m) return value;
  const token = m[1];
  // Monotone: bodyStyle is the live <body> style → the grayscale ramp value.
  // Every other theme: bodyStyle is null → canonical light palette (white-bg export).
  let hex = bodyStyle ? bodyStyle.getPropertyValue(token).trim() : "";
  if (!hex) hex = EXPORT_HUE_HEX_LIGHT[token] ?? "";
  return hex ? value.replace(m[0], hex) : value;
}

/**
 * Inline a minimal set of style attributes on SVG elements so that the
 * serialized SVG is self-contained and renderable outside Obsidian's CSS.
 * Only called by `serializeLinearRestrictionMapToSvg`.
 */
function inlineStyles(svg: SVGSVGElement): void {
  // Add a white background rect as the first child.
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("x", "0");
  bg.setAttribute("y", "0");
  bg.setAttribute("width", svg.getAttribute("width") ?? "900");
  bg.setAttribute("height", svg.getAttribute("height") ?? "200");
  bg.setAttribute("fill", "#ffffff");
  bg.setAttribute("data-export-background", "true");
  svg.insertBefore(bg, svg.firstChild);

  // Map class name → SVG presentation attributes to inline.
  // Keys are kebab-case SVG attribute names; values are strings.
  const STYLE_MAP: Record<string, Record<string, string>> = {
    "molbio-linear-rmap-rail":          { fill: "#666666" },
    "molbio-linear-rmap-rail-cap":      { stroke: "#666666", "stroke-width": "1.5" },
    "molbio-linear-rmap-cut-span":      { fill: "#6d54c8", opacity: "0" },
    "molbio-linear-rmap-cut-span--5prime": { fill: "#2f7d5e", opacity: "0" },
    "molbio-linear-rmap-cut-span--3prime": { fill: "#6f62bc", opacity: "0" },
    "molbio-linear-rmap-cut-span--blunt": { fill: "#555555", opacity: "0" },
    "molbio-linear-rmap-cut-span--type-iis": { stroke: "#766ab8", "stroke-width": "0.75", "stroke-dasharray": "2 2" },
    // Enzyme ticks: calm neutral stroke, and NO opacity:0 — exported cut marks must
    // be visible (export is non-interactive, so a hover-only tick would vanish).
    "molbio-linear-rmap-tick":          { stroke: "#666666", "stroke-width": "1.5", "stroke-linecap": "round" },
    "molbio-linear-rmap-tick--type-iis": { "stroke-dasharray": "3 2" },
    "molbio-linear-rmap-tick-label":    { fill: "#333333", "font-size": "11px", "font-family": "monospace" },
    "molbio-linear-rmap-label-leader":  { stroke: "#666666", "stroke-width": "0.8", fill: "none" },
    "molbio-linear-rmap-feature":       { "fill-opacity": "0.85" },
    // Near-black literal so labels read on the forced white export bg in every
    // theme (dark-theme --text-normal is near-white → invisible on white).
    "molbio-linear-rmap-feature-label": { fill: "#222222", "font-size": "11px", "font-family": "sans-serif", "font-weight": "500", "pointer-events": "none" },
    "molbio-linear-rmap-frag-bracket":  { stroke: "#888888", "stroke-width": "1", fill: "none" },
    "molbio-linear-rmap-frag-label":    { fill: "#444444", "font-size": "11px", "font-family": "sans-serif" },
    "molbio-linear-rmap-frag-track-label": { fill: "#666666", "font-size": "11px", "font-family": "sans-serif", "font-weight": "600" },
    "molbio-linear-rmap-ruler":         { stroke: "#aaaaaa", "stroke-width": "1" },
    "molbio-linear-rmap-ruler-tick":    { stroke: "#aaaaaa", "stroke-width": "1" },
    "molbio-linear-rmap-ruler-label":   { fill: "#666666", "font-size": "11px", "font-family": "sans-serif" },
    "molbio-linear-rmap-identity-name": { fill: "#222222", "font-size": "12px", "font-family": "sans-serif", "font-weight": "600" },
    "molbio-linear-rmap-identity-meta": { fill: "#666666", "font-size": "11px", "font-family": "sans-serif" },
  };

  const allEls = svg.querySelectorAll("*");
  allEls.forEach((el) => {
    const cls = el.getAttribute("class");
    if (!cls) return;
    for (const className of cls.split(/\s+/)) {
      const styleObj = STYLE_MAP[className];
      if (!styleObj) continue;
      for (const [attrName, val] of Object.entries(styleObj)) {
        // Only set if not already present as an attribute (don't override explicit fill/stroke).
        if (val && !el.hasAttribute(attrName)) {
          el.setAttribute(attrName, val);
        }
      }
    }
  });

  // Per-feature hues are written as fill/stroke="var(--molbio-color-hue-N)" at
  // render time (theme-adaptive in the live DOM). var() does NOT resolve in a
  // detached/standalone SVG, so without this pass default-palette features export
  // as BLACK. Resolve them to literal hex (light palette, or the live grayscale
  // ramp under Monotone). Explicit-hex feature colours carry no var() and are
  // left untouched.
  // Monotone resolves live (grayscale ramp); every other theme uses the light
  // palette (white-bg export). getComputedStyle is only needed for Monotone, and
  // only exists in a real browser — guarding it keeps the Node test mock working.
  const isMono = document.body?.classList?.contains("molbio-theme-mono") ?? false;
  const bodyStyle =
    isMono && typeof getComputedStyle === "function" ? getComputedStyle(document.body) : null;
  allEls.forEach((el) => {
    for (const attr of ["fill", "stroke"]) {
      const v = el.getAttribute(attr);
      if (v && v.includes("var(--molbio-")) {
        el.setAttribute(attr, resolveExportHuePaint(v, bodyStyle));
      }
    }
  });
}
