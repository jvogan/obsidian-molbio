/**
 * sankey-modal.ts — Operation-flow Sankey diagram viewer.
 *
 * Wraps the pure `buildOperationSankey` engine + `layoutSankey` placement
 * around an SVG canvas with hover/click interaction. Data path mirrors
 * `provenance-timeline-modal.ts`:
 *
 *   1. Walk `MolBio/Provenance/operation-feed.ndjson` for success events.
 *   2. Walk activity logs for legacy operation entries (digest / ligation /
 *      pcr / clone / assembly / annotate / export / import).
 *   3. Convert both feeds into `SankeyEvent` records with input/output ids
 *      derived from event metadata + the active note's path.
 *   4. Apply filters (date range / kinds / minWeight / rootArtifactId).
 *   5. Build the Sankey view, lay it out, render the SVG.
 *
 * UI surface:
 *   - Header: title + reset chip + close
 *   - Filter row: from/to date inputs + min-weight slider + kind chips +
 *     root-artifact dropdown (active note + recents).
 *   - SVG canvas (responsive, resizes with the modal).
 *   - Detail panel (slides in from right) on node/link click.
 *   - Mod+Enter rebuilds with current filters.
 *   - Mod+L toggles a tab-traversable node-list panel.
 *   - Empty state when nothing's in the feed.
 *
 * Persistence: `PersistedModalPlugin<"sankeyViewerState", PersistedSankeyState>`
 * carries the user-curated filters across reopens. Positions are not
 * persisted — the Sankey layout is deterministic given the same view.
 *
 * Filters: date range +
 * min-weight slider + kind chips + root artifact dropdown. There is no zoom
 * control — the SVG already responds to modal resize and
 * the engine's column layering scales without manual zoom for the typical
 * 10–200 event range. Browser-native pinch/scroll on the wrap element
 * delivers the rest.
 */

import { App, TFile, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import {
  buildOperationSankey,
  eventMatchesDateRange,
  type SankeyEvent,
  type SankeyOptions,
  type SankeyView,
  type SankeyNode,
  type SankeyLink,
} from "../notebook-sankey";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import {
  layoutSankey,
  type SankeyLayout,
  type LaidOutNode,
  type LaidOutLink,
} from "../notebook-sankey-layout";
import { readActivityAsync, provenanceSidecarPath, PROVENANCE_FOLDER, type ActivityEntry } from "./activity-log";
import { getVaultNoteIndex, type VaultNoteIndexEntry } from "../vault-note-index";
import { isLegacyProvenanceSidecarPath } from "../vault-scope";
import {
  activityEntryRecordsNoteOperation,
  activityEntryRepeatsNoteOperation,
  activityDateOnly,
  noteOperationFromFrontmatter,
  notePropertyProvenanceEventFromFact,
} from "../notebook-graph-note-events";
import {
  modKeyGlyph,
  prefersReducedMotion,
  rafDebounce,
  showLoadingOverlay,
} from "./ui-utils";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { findUnusedVaultPath } from "../vault-names";
import { notify } from "../util/notify";
import { graphemes } from "../util/graphemes";
import { inlineSvgComputedStyles } from "./svg-export-style";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";

// ────────────────────────────────────────────────────────────────────────────
// Persisted state
// ────────────────────────────────────────────────────────────────────────────

export interface PersistedSankeyState {
  fromDate?: string; // ISO date (yyyy-mm-dd)
  toDate?: string;
  kindFilter?: string[];
  minWeight?: number;
  rootArtifactId?: string;
  // Optional zoom value preserved on settings round-trip (currently unused).
  zoom?: number;
  // The date-preset chip that was active at close. Re-armed on reopen so the
  // visual preset state matches the restored from/to dates without having to
  // back-derive it. Null / undefined means "no preset is currently active"
  // (custom date range or cleared state). Optional field: no schema-version bump.
  lastDatePreset?: string | null;
  version: 1;
  savedAt: number;
}

export type SankeyModalPlugin = PersistedModalPlugin<"sankeyViewerState", PersistedSankeyState>;

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";
// Obsidian's default light-theme --text-normal on the PNG's white background.
const SANKEY_PNG_TEXT = "#222222";

// The layout always runs at NATURAL dimensions and the rendered SVG
// declares them as its viewBox. CSS sizes the SVG element to 100% of its
// container; `preserveAspectRatio="xMidYMid meet"` scales the diagram inside
// the viewBox down to fit narrower modal widths without horizontal overflow,
// up to fill wider modal widths without leaving a gutter. Laying out at
// `getBoundingClientRect().width` instead would yield a fixed pixel-width SVG
// that overflows the modal frame at default size. The natural dims pair with
// the existing `min-height: 360px` / `max-height: 70vh` rules on the canvas
// wrap so the diagram stays readable at typical viewports.
const NATURAL_CANVAS_WIDTH = 1000;
const NATURAL_CANVAS_HEIGHT = 600;
// LABEL_GAP: a name's clearance from every band and node, 8 px on screen from a scale of 0.55
const SANKEY_PAD = 24, LABEL_GAP = 15, LABEL_PX = 12, HALO_PX = 4; // on screen: label size, halo width
/** The thickest band with few events, in layout units: 48 px at 1,600 x 1,000, 34 at 1,000 x 700. */
const SANKEY_MAX_BAND = 60;
/** a node is a block that stands out of its bands: this many layout units wider each side, taller top and bottom. */
const NODE_GROW_X = 3, NODE_GROW_Y = 4;
/** a band fades along the flow, from this opacity at the first column to that at the last. */
const BAND_OPACITY_FIRST = 0.62, BAND_OPACITY_LAST = 0.26;
let sankeyGradientSequence = 0;
const NODE_HALF = 6; // half the layout's node width
/** A middle name stands this much further from its gap's edges, so a band that bends into the node above
 *  or below still passes LABEL_GAP from the name for some way either side of the column. */
const NAME_SLACK = 8;
/** The names now drawn in a gap smaller than their full room; the exported figure places them itself. */
const tightNames = new WeakSet<SVGTextElement>();

/** Room for labels outside the flow, in layout units: the widest name left of the
 *  first column and right of the last, and one line above each middle node. */
export interface SankeyLabelRoom { left: number; right: number; line: number; head?: number }
const SANKEY_LABEL_ROOM: SankeyLabelRoom = { left: 150, right: 150, line: 24, head: 20 };
/** A quiet head over each column ("Source", "Operation", "Product"), 11 px on screen. */
const HEAD_PX = 11;

/** The word over each column: the first holds the sources, the last the products, a column of
 *  operations only is "Operation", a middle column of notes only "Intermediate"; a mixed one has none. */
export function sankeyColumnHeads(view: Pick<SankeyView, "nodes" | "columnCount">): string[] {
  const last = view.columnCount - 1;
  if (last < 1) return [];
  return Array.from({ length: view.columnCount }, (_, col) => {
    const roles = new Set(view.nodes.filter((n) => Math.max(0, Math.min(last, n.column ?? 0)) === col).map((n) => n.role));
    if (roles.size === 1 && roles.has("operation")) return "Operation";
    if (roles.has("operation")) return "";
    return col === 0 ? "Source" : col === last ? "Product" : "Intermediate";
  });
}

/** Where a node's name sits: left of the first column, right of the last (outside
 *  the flow), above its node in the gap for the columns between. */
export function sankeyLabelSide(layout: SankeyLayout, node: LaidOutNode): "left" | "right" | "above" {
  const last = layout.columnX.length - 1, col = node.column ?? 0;
  return last > 0 && col === 0 ? "left" : col >= last ? "right" : "above";
}

/** Lays a view out at the natural size, the flow between the room its side
 *  columns' names need. Where there are middle columns, every column keeps the same
 *  gap above each node for their names (so the gaps line up across columns), at
 *  most what lets the fullest column's gaps take half its height: no node is pushed
 *  out of the drawing; a name with no clear line in a smaller gap is not drawn. */
export function layoutSankeyForLabels(view: SankeyView, room: SankeyLabelRoom = SANKEY_LABEL_ROOM, reference: SankeyView = view, referenceRoom: SankeyLabelRoom = room): SankeyLayout {
  const last = view.columnCount - 1;
  // A row for the column heads above the names' gaps.
  const head = Math.max(last, reference.columnCount - 1) > 0 ? room.head ?? SANKEY_LABEL_ROOM.head ?? 0 : 0;
  const counts = new Array<number>(Math.max(1, view.columnCount)).fill(0);
  for (const n of view.nodes) counts[Math.max(0, Math.min(last, n.column ?? 0))]++;
  const line = last > 1 ? Math.min(room.line, (NATURAL_CANVAS_HEIGHT - 2 * SANKEY_PAD) / 2 / Math.max(1, ...counts)) : 0;
  const side = (w: number) => Math.max(SANKEY_PAD, (w > 0 ? SANKEY_PAD / 2 + w + LABEL_GAP : 0) + NODE_HALF);
  let left = side(view.columnCount > 1 ? room.left : 0), right = side(room.right);
  // Names give up room before nodes do: columns stay at least as far apart as the
  // base layout put them (one cell of the padded width per column).
  const most = NATURAL_CANVAS_WIDTH - ((NATURAL_CANVAS_WIDTH - 2 * SANKEY_PAD) * Math.max(0, last)) / Math.max(1, view.columnCount);
  const over = left + right - most;
  if (last > 0 && over > 0) {
    const spare = left + right - 2 * SANKEY_PAD;
    left -= (over * (left - SANKEY_PAD)) / spare;
    right -= (over * (right - SANKEY_PAD)) / spare;
  }
  const options = {
    width: NATURAL_CANVAS_WIDTH,
    height: NATURAL_CANVAS_HEIGHT,
    padding: SANKEY_PAD,
    nodePadding: Math.max(8, line),
    inset: { left, right, top: SANKEY_PAD + head + line },
    maxBandHeight: SANKEY_MAX_BAND,
  };
  // The drawing is as tall as the fullest column of `reference` needs, at most the natural
  // height: no empty band above or below. `reference` (every event) is laid out with its own names'
  // room, so nothing a filter changes (columns, counts, names) changes the box.
  if (reference !== view) {
    const height = layoutSankeyForLabels(reference, referenceRoom).height;
    return layoutSankey(view, height < options.height ? { ...options, height } : options);
  }
  const full = layoutSankey(view, options);
  const height = sankeyFitHeight(full, options.inset.top);
  return height < options.height ? layoutSankey(view, { ...options, height }) : full;
}

/** where a column's head stands: centred over the column's node blocks, every head the same way, so the
 *  three words line up with what they name; moved in so a head `width` wide stays whole inside the drawing,
 *  on screen and in the exported figure. */
export function sankeyHeadX(layout: SankeyLayout, col: number, width = 0): number | null {
  const node = layout.nodes.find((n) => (n.column ?? 0) === col);
  if (!node) return null;
  const edge = SANKEY_PAD / 2;
  return Math.min(layout.width - edge - width / 2, Math.max(edge + width / 2, node.x + node.width / 2));
}

/** how far each node's block (`top`, `bottom`) and its selected ring (`ringTop`, `ringBottom`) stand out of its
 *  slice above and below: 4 units for the block and 3 more for the ring, less where the next block in its column is close
 *  (a dense column has gaps under 8 units), so two blocks never touch and the ring's stroke does not cross a gap. */
export function sankeyBlockGrowth(layout: SankeyLayout): Map<string, { top: number; bottom: number; ringTop: number; ringBottom: number }> {
  const byColumn = new Map<number, LaidOutNode[]>();
  for (const n of layout.nodes) {
    const col = n.column ?? 0;
    byColumn.set(col, [...(byColumn.get(col) ?? []), n]);
  }
  const half = (gap: number): number => Math.max(0, (gap - 1) / 2);
  const growth = new Map<string, { top: number; bottom: number; ringTop: number; ringBottom: number }>();
  for (const nodes of byColumn.values()) {
    nodes.sort((a, b) => a.y - b.y);
    nodes.forEach((n, i) => {
      const above = i > 0 ? half(n.y - (nodes[i - 1].y + nodes[i - 1].height)) : Infinity;
      const below = i < nodes.length - 1 ? half(nodes[i + 1].y - (n.y + n.height)) : Infinity;
      growth.set(n.id, {
        top: Math.min(NODE_GROW_Y, above), bottom: Math.min(NODE_GROW_Y, below),
        ringTop: Math.min(NODE_GROW_Y + 3, above), ringBottom: Math.min(NODE_GROW_Y + 3, below),
      });
    });
  }
  return growth;
}

/** The height a laid-out drawing needs: the room above its columns, its tallest column, the padding. */
export function sankeyFitHeight(layout: SankeyLayout, top: number): number {
  const spans = new Map<number, [number, number]>();
  for (const n of layout.nodes) {
    const col = n.column ?? 0, span = spans.get(col);
    spans.set(col, span ? [Math.min(span[0], n.y), Math.max(span[1], n.y + n.height)] : [n.y, n.y + n.height]);
  }
  let stack = 0;
  for (const [y0, y1] of spans.values()) stack = Math.max(stack, y1 - y0);
  return stack > 0 ? Math.min(layout.height, Math.ceil(top + stack + SANKEY_PAD)) : layout.height;
}

/** A link as a filled band: the source slice's top and bottom edges curve to the
 *  target slice's, with the layout's horizontal handles half way across. */
export function sankeyBandPath(link: LaidOutLink): string {
  const { x: sx, y: sy } = link.source0, { x: tx, y: ty } = link.target0, mx = (sx + tx) / 2;
  const s = Math.max(1, link.sourceWidth ?? link.width) / 2, t = Math.max(1, link.targetWidth ?? link.width) / 2;
  const f = (v: number) => +v.toFixed(2);
  return `M${f(sx)},${f(sy - s)}C${f(mx)},${f(sy - s)} ${f(mx)},${f(ty - t)} ${f(tx)},${f(ty - t)}`
    + `L${f(tx)},${f(ty + t)}C${f(mx)},${f(ty + t)} ${f(mx)},${f(sy + s)} ${f(sx)},${f(sy + s)}Z`;
}

/** How far along its rise the band is at `x` (0 at the source, 1 at the target).
 *  Both edges of `sankeyBandPath` share x(t), and y = start + (end - start) * k(t). */
function sankeyBandRise(link: LaidOutLink, x: number): number {
  const sx = link.source0.x, tx = link.target0.x, mx = (sx + tx) / 2;
  let lo = 0, hi = 1;
  for (let i = 0; i < 30; i++) {
    const t = (lo + hi) / 2, u = 1 - t;
    if (u * u * u * sx + 3 * u * t * (u + t) * mx + t * t * t * tx < x) lo = t; else hi = t;
  }
  const t = (lo + hi) / 2;
  return t * t * (3 - 2 * t);
}

/** The band's top and bottom edges as [start, end] pairs: y = start + (end - start) * rise. */
function sankeyBandEdges(link: LaidOutLink): [[number, number], [number, number]] {
  const sy = link.source0.y, ty = link.target0.y;
  const s = Math.max(1, link.sourceWidth ?? link.width) / 2, w = Math.max(1, link.targetWidth ?? link.width) / 2;
  return [[sy - s, ty - w], [sy + s, ty + w]];
}

/** The band's top and bottom at `x`, or null where the band does not reach `x`. */
export function sankeyBandSpanAt(link: LaidOutLink, x: number): [number, number] | null {
  const sx = link.source0.x, tx = link.target0.x;
  if (x < sx || x > tx || tx <= sx) return null;
  const k = sankeyBandRise(link, x), [[a0, a1], [b0, b1]] = sankeyBandEdges(link);
  return [a0 + (a1 - a0) * k, b0 + (b1 - b0) * k];
}

/** True when the band covers part of the box, tested over the box's whole width:
 *  both edges are straight lines in the rise k, which grows with x, so the band
 *  crosses the box where some k in the box's span has top < y1 and bottom > y0. */
export function sankeyBandCrossesBox(link: LaidOutLink, x0: number, x1: number, y0: number, y1: number): boolean {
  const a = Math.max(x0, link.source0.x), b = Math.min(x1, link.target0.x);
  if (!(a < b) || !(y0 < y1)) return false;
  let lo = sankeyBandRise(link, a), hi = sankeyBandRise(link, b);
  const [[t0, t1], [b0, b1]] = sankeyBandEdges(link);
  const keep = (start: number, slope: number, bound: number, under: boolean) => {
    if (Math.abs(slope) < 1e-12) { if (under ? start >= bound : start <= bound) hi = -1; return; }
    const k = (bound - start) / slope;
    if ((slope > 0) === under) hi = Math.min(hi, k); else lo = Math.max(lo, k);
  };
  keep(t0, t1 - t0, y1, true);
  keep(b0, b1 - b0, y0, false);
  return lo < hi;
}

/** True when no band crosses the box. */
function sankeyBoxClear(layout: SankeyLayout, x0: number, x1: number, y0: number, y1: number): boolean {
  return !layout.links.some((link) => sankeyBandCrossesBox(link, x0, x1, y0, y1));
}

/** A node label's own room in layout units. A side column's name: one `font` line
 *  beside the node, out to the drawing's edge (null when the node is too short). A
 *  middle column's name: above its node in the gap, one or two lines, reaching from
 *  the node's centre each way as far as no band crosses it, at most to the next
 *  column (all the way to a first or last column, whose names stand outside; half
 *  way to a middle one); null when the gap has no clear room two lines wide.
 *  `tight` asks for one line in a gap too small for that: it still keeps LABEL_GAP
 *  from every block, band and the column's head, and gives up NAME_SLACK. */
export function sankeyLabelBox(layout: SankeyLayout, node: LaidOutNode, font: number, tight = false) {
  const side = sankeyLabelSide(layout, node);
  if (side === "above") {
    const col = node.column ?? 0, cx = layout.columnX[col], last = layout.columnX.length - 1;
    const reach = (n: number) => {
      const d = Math.abs(cx - layout.columnX[n]);
      return (n === 0 || n === last ? d - NODE_HALF : d / 2) - LABEL_GAP;
    };
    const head = tight ? SANKEY_PAD / 2 + (1.25 * font * HEAD_PX) / LABEL_PX : 0;
    const floor = Math.max(head, ...layout.nodes.filter((n) => n.column === col && n.y < node.y).map((n) => n.y + n.height));
    // A gap with the full room was already tried: there it is a band that is in the way.
    if (tight && node.y - floor >= font + 2 * (LABEL_GAP + NAME_SLACK)) return null;
    const slack = tight ? Math.max(0, Math.min(NAME_SLACK, node.y - floor - 2 * LABEL_GAP - font)) : NAME_SLACK;
    const y1 = node.y - LABEL_GAP - slack;
    const step = Math.max(2, font / 3);
    let best: { x0: number; x1: number; y0: number; y1: number } | null = null;
    for (const y0 of tight ? [y1 - font] : [y1 - 2.2 * font, y1 - font]) {
      // The name keeps LABEL_GAP from the node above, from its own node and from every band.
      const top = y0 - LABEL_GAP, bottom = y1 + LABEL_GAP;
      if (y0 < floor + LABEL_GAP + (tight ? 0 : NAME_SLACK) - 1e-6 || !sankeyBoxClear(layout, cx - 1, cx + 1, top, bottom)) continue;
      let l = 1, r = 1;
      while (l + step <= reach(col - 1) && sankeyBoxClear(layout, cx - l - step - LABEL_GAP, cx - l, top, bottom)) l += step;
      while (r + step <= reach(col + 1) && sankeyBoxClear(layout, cx + r, cx + r + step + LABEL_GAP, top, bottom)) r += step;
      if (l + r >= 2 * font && (!tight || Math.min(l, r) > 1) && (!best || l + r > best.x1 - best.x0)) best = { x0: cx - l, x1: cx + r, y0, y1 };
    }
    return best;
  }
  if (node.height < Math.max(12, font - 8)) return null;
  const y = node.y + node.height / 2;
  return side === "left"
    ? { x0: SANKEY_PAD / 2, x1: node.x - LABEL_GAP, y0: y - font / 2, y1: y + font / 2 }
    : { x0: node.x + node.width + LABEL_GAP, x1: layout.width - SANKEY_PAD / 2, y0: y - font / 2, y1: y + font / 2 };
}

/** The dialog's count line: how many operations the vault holds. */
export function sankeyOperationCount(total: number): string {
  if (!(total > 0)) return "";
  return `${total.toLocaleString()} operation${total === 1 ? "" : "s"}`;
}

/** Where the events come from, how many of the operations come from note properties, and how to read
 *  new ones: the count line's hover label and the line behind the Filters button. */
export function sankeySourceNote(total: number, fromNotes: number): string {
  const where = "Read from note histories, note properties and the operations log.";
  const reopen = "Reopen to read new ones.";
  if (!(total > 0)) return `${where} ${reopen}`;
  const some = fromNotes <= 0 ? "None of the operations come from note properties."
    : fromNotes < total ? `${fromNotes.toLocaleString()} of the ${total.toLocaleString()} operations come from note properties.`
    : total === 1 ? "The operation comes from note properties."
    : total === 2 ? "Both operations come from note properties."
    : `All ${total.toLocaleString()} operations come from note properties.`;
  return `${where} ${some} ${reopen}`;
}

const MIN_WEIGHT_FLOOR = 1;
// 20 is the *default* ceiling; we scale it up when the
// active event corpus has heavier flows. `effectiveMinWeightCeil()` reads the
// true max link weight from the current view and grows the slider headroom
// so vaults with 5000+ events can actually filter their hottest flows.
const MIN_WEIGHT_CEIL = 20;

/** Visible upper bound on the artifact dropdown so the modal doesn't lag
 *  on huge vaults. Users can type their own id if they want one outside
 *  the listed top recents. */
const ROOT_ARTIFACT_OPTIONS_LIMIT = 50;

/**
 * Per-kind colour mapping. CSS variables resolve at paint time so theme
 * switches (light, dark, Monotone, custom themes) re-paint cleanly. The 8-colour
 * palette mirrors the provenance timeline + Excalidraw scene colouring
 * so cross-modal references stay visually consistent.
 *
 * There is no hex fallback table: `colorForKind()` falls back to a single
 * theme-neutral CSS variable (`--text-faint`) when `getComputedStyle()` is
 * briefly empty (rare; e.g. during initial paint).
 */
const KIND_VAR: Record<string, string> = {
  cloning: "--molbio-color-construct",
  ligation: "--molbio-color-construct",
  digest: "--molbio-color-analysis",
  pcr: "--molbio-color-analysis",
  analysis: "--molbio-color-analysis",
  annotate: "--molbio-color-note",
  "auto-annotate": "--molbio-color-note",
  export: "--molbio-color-artifact",
  import: "--molbio-color-source",
  verify: "--molbio-color-evidence",
  assembly: "--molbio-color-construct",
  edit: "--molbio-color-note",
  other: "--molbio-color-material",
};

const NODE_ROLE_COLOR_VAR: Record<string, string> = {
  input: "--molbio-color-source",
  operation: "--molbio-color-construct",
  output: "--molbio-color-artifact",
};

/** Single theme-neutral fallback for the rare case `getComputedStyle()`
 *  returns empty mid-paint. SVG presentation attributes (`fill=`,
 *  `stroke=`) do NOT resolve CSS `var()` literals — they render as `black`,
 *  which bleeds the wrong colour on dark theme and corrupts PNG exports.
 *  Use `currentColor` so the SVG element inherits the active text colour
 *  via the CSS cascade (text-faint via the `.molbio-sankey-svg` class). */
const COLOR_VAR_FALLBACK = "currentColor";

// ────────────────────────────────────────────────────────────────────────────
// Public collector — exposed for tests + other modal call sites
// ────────────────────────────────────────────────────────────────────────────

/**
 * Walk the vault for operation events suitable for a Sankey: the
 * `MolBio/Provenance/operation-feed.ndjson` success-hook log + the activity
 * log entries that carry input/output information. Returns a deduplicated,
 * timestamp-sorted list. Errors are swallowed so a missing/malformed file
 * never breaks the modal.
 *
 * Exported so callers and tests can collect Sankey events without mounting the modal.
 */
const RECENT_SANKEY_CACHE_BYPASS_MS = 120_000;

function shouldReadNoteForSankeyEvents(
  app: App,
  file: TFile,
  indexEntry?: VaultNoteIndexEntry,
): boolean {
  const mtime = typeof file?.stat?.mtime === "number" ? file.stat.mtime : 0;
  if (mtime > 0 && Date.now() - mtime < RECENT_SANKEY_CACHE_BYPASS_MS) return true;
  const fileCache = app.metadataCache.getFileCache(file);
  const fm = (fileCache?.frontmatter ?? indexEntry?.frontmatter) as Record<string, unknown> | undefined;
  if (fm) {
    if (Array.isArray(fm.activity) && fm.activity.length > 0) return true;
    if (typeof fm["molbio-provenance-note"] === "string" && fm["molbio-provenance-note"].trim()) return true;
    if (typeof fm["molbio-operation"] === "string" && fm["molbio-operation"].trim()) return true;
    if (fm.type === "molbio-operation-report") return true;
  }
  if (indexEntry?.sourceText !== undefined) {
    const src = indexEntry.sourceText;
    if (src.includes("molbio-event") || src.includes("MolBio Activity") || src.includes("molbio-operation")) {
      return true;
    }
  }
  if (typeof app.vault.getAbstractFileByPath === "function") {
    const sidecarPath = provenanceSidecarPath(app, file);
    if (app.vault.getAbstractFileByPath(sidecarPath) != null) return true;
  }
  if (!fileCache || !Array.isArray(fileCache.sections)) return true;
  for (const sec of fileCache.sections) {
    if (sec.type === "callout" || sec.type === "blockquote") return true;
    if (sec.type === "yaml" && !fm) return true;
  }
  return false;
}

export async function collectOperationEventsFromRegistry(
  app: App,
): Promise<SankeyEvent[]> {
  const events: SankeyEvent[] = [];
  const seenKeys = new Set<string>();

  // 1. Operation feed (NDJSON success-hook log).
  try {
    const feedPath = `${PROVENANCE_FOLDER}/operation-feed.ndjson`;
    const adapter = app.vault.adapter;
    const exists = await adapter.exists(feedPath).catch(() => false);
    if (exists) {
      const raw = await adapter.read(feedPath);
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (!obj || typeof obj !== "object") continue;
          const operationName = obj.operationName ?? obj.operation;
          const timestampMs = obj.timestamp;
          if (typeof operationName !== "string" || operationName.length === 0) continue;
          if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) continue;
          const iso = new Date(timestampMs).toISOString();
          // The hook event records artifacts (outputs); contextPath stands in
          // for the "input" when present. Lacking either, we synthesize a
          // generic "agent" input so the operation node still has at least
          // one upstream edge — otherwise it floats columnless.
          const contextPath = typeof obj.contextPath === "string" && obj.contextPath.trim().length > 0
            ? obj.contextPath.trim()
            : undefined;
          const inputs: string[] = contextPath ? [contextPath] : ["(agent)"];
          const outputs: string[] = Array.isArray(obj.artifacts)
            ? obj.artifacts
                .filter((a: unknown): a is string => typeof a === "string" && a.trim().length > 0)
                .map((a: string) => a.trim())
                .filter((a: string) => !contextPath || a !== contextPath)
            : [];
          if (outputs.length === 0) outputs.push(`${operationName}-result`);
          const key = `${iso}|${operationName}|${inputs.join(",")}|${outputs.join(",")}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          events.push({
            timestamp: iso,
            operation: normalizeOperationName(operationName),
            kind: kindForOperation(operationName),
            inputs,
            outputs,
            notePath: contextPath,
          });
        } catch {
          // Malformed line — silently skip.
        }
      }
    }
  } catch {
    // No feed yet — first-run case. Nothing to do.
  }

  // 2. Activity entries from owning notes. The reader also merges legacy
  //    frontmatter and sidecar events, including user actions outside registry.
  try {
    const noteIndex = getVaultNoteIndex(app);
    const indexedByPath = noteIndex?.readyState
      ? new Map(noteIndex.query({ includeExports: true }).map((entry) => [entry.path, entry]))
      : null;
    const files = app.vault.getMarkdownFiles();
    for (const file of files) {
      if (isLegacyProvenanceSidecarPath(file.path)) continue;
      const indexEntry = indexedByPath?.get(file.path);
      if (!shouldReadNoteForSankeyEvents(app, file, indexEntry)) continue;
      const cacheHint =
        indexEntry?.sourceText !== undefined
        && indexEntry.mtime === (file.stat?.mtime ?? indexEntry.mtime)
        && indexEntry.size === (file.stat?.size ?? indexEntry.size)
          ? { sourceText: indexEntry.sourceText, sourceFrontmatter: indexEntry.frontmatter }
          : undefined;
      const sourceText = cacheHint?.sourceText ?? (
        typeof app.vault.cachedRead === "function"
          ? await app.vault.cachedRead(file).catch(() => "")
          : (typeof app.vault.read === "function" ? await app.vault.read(file).catch(() => "") : "")
      );
      const parsedFm = parseSourceFrontmatter(sourceText);
      const frontmatter = parsedFm.present
        ? parsedFm.frontmatter
        : (cacheHint?.sourceFrontmatter ?? app.metadataCache.getFileCache(file)?.frontmatter);
      const entries = await readActivityAsync(app, file, {
        sourceText,
        sourceFrontmatter: frontmatter,
        sourceFrontmatterFromSource: parsedFm.present,
      });
      const fact = noteOperationFromFrontmatter(file.path, frontmatter, app);
      // The timeline and the graph snapshot decide with the same builder
      // whether the note's properties add an event of their own.
      // An entry this view does not draw cannot stand for the note's event.
      const notePropertyEvent = fact
        ? notePropertyProvenanceEventFromFact(file, fact, frontmatter, entries.filter(drawsSankeyEntry))
        : null;
      // Activity that repeats the note's operation draws the note's flow. When
      // only the product's own save records it (a save logs "pcr-product" for
      // a note made by "simulate-pcr"), the earliest such save draws the flow.
      const repeatsFact = (entry: ActivityEntry): boolean =>
        Boolean(fact && activityEntryRepeatsNoteOperation(entry, fact, file));
      let creationRecord: ActivityEntry | undefined;
      if (fact && !notePropertyEvent && !entries.some(entry => drawsSankeyEntry(entry) && repeatsFact(entry))) {
        for (const entry of entries) {
          if (!drawsSankeyEntry(entry) || !activityEntryRecordsNoteOperation(entry, fact, file, frontmatter)) continue;
          if (!creationRecord || parseTimestamp(entry.time) < parseTimestamp(creationRecord.time)) creationRecord = entry;
        }
      }
      for (const entry of entries) {
        if (!drawsSankeyEntry(entry)) continue;
        // Use one operation for the displayed name, filter and deduplication.
        // PCR saves already give the exact operation, while the property may include the template name.
        const action = normalizeOperationName(entry.action);
        const operation = entry === creationRecord && fact && action !== "pcr"
          ? normalizeOperationName(fact.operation) : action;
        const iso = new Date(parseTimestamp(entry.time)).toISOString();
        const md = entry.metadata;
        const outputNotePath = typeof md?.outputNotePath === "string" ? md.outputNotePath.trim() : "";
        const reportPath = typeof md?.reportPath === "string" ? md.reportPath.trim() : "";
        const fullOutputName = typeof md?.fullOutputName === "string" ? md.fullOutputName.trim() : "";
        const explicitOutput = outputNotePath || reportPath || fullOutputName;
        const conflictingReportPath = Boolean(reportPath && reportPath !== file.path);
        const matchesFact = repeatsFact(entry) || entry === creationRecord;
        const metadataParents = !matchesFact && !fact && Array.isArray(md?.parentPaths)
          ? [...new Set(
              md.parentPaths
                .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                .map((p) => p.trim())
                .filter((p) => p !== file.path),
            )]
          : [];
        const usesMetadataParents = metadataParents.length > 0
          && outputNotePath === file.path
          && !conflictingReportPath;
        const nonSelfOutput = conflictingReportPath && (!outputNotePath || outputNotePath === file.path)
          ? reportPath
          : (explicitOutput && explicitOutput !== file.path ? explicitOutput : "");
        const inputs: string[] = matchesFact && fact
          ? (fact.inputs ?? [fact.input])
          : usesMetadataParents
            ? metadataParents
            : [file.path];
        const outputs: string[] = matchesFact && fact
          ? fact.outputs
          : usesMetadataParents
            ? [file.path]
            : nonSelfOutput
              ? [nonSelfOutput]
              : [`${operation}:${file.basename}`];
        const key = `${iso}|${operation}|${inputs.join(",")}|${outputs.join(",")}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const entryDay = activityDateOnly(entry.time);
        events.push({
          timestamp: iso,
          ...(entryDay ? { dateOnly: entryDay } : {}),
          operation,
          kind: kindForOperation(operation),
          inputs,
          outputs,
          notePath: file.path,
        });
      }
      if (fact && notePropertyEvent) {
        events.push({
          timestamp: fact.timestamp,
          ...(fact.dateOnly ? { dateOnly: fact.dateOnly } : {}),
          operation: normalizeOperationName(fact.operation),
          kind: kindForOperation(fact.operation),
          inputs: fact.inputs ?? [fact.input],
          outputs: fact.outputs,
          notePath: file.path,
          source: "from note properties",
        });
      }
    }
  } catch (err) {
    console.warn("[molbio] sankey: activity-log scan failed:", err);
  }

  // Sort newest-first for the dropdown / range default; engine sorts again.
  events.sort((a, b) => (Date.parse(b.timestamp) - Date.parse(a.timestamp)) || a.operation.localeCompare(b.operation));
  return events;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class SankeyModal extends MolBioModal {
  private readonly plugin: SankeyModalPlugin | null;

  // Filter state
  private fromDate = ""; // yyyy-mm-dd
  private toDate = "";
  private kindFilter = new Set<string>(); // empty = all
  private minWeight = MIN_WEIGHT_FLOOR;
  private rootArtifactId = "";

  // Data
  private events: SankeyEvent[] = [];
  private referenceView: SankeyView | null = null;
  private allKinds: string[] = [];
  private allArtifactIds: string[] = [];
  private currentView: SankeyView | null = null;
  private currentLayout: SankeyLayout | null = null;
  private nodeLabels: Array<[SVGTextElement, LaidOutNode]> = [];
  private measureCtx: CanvasRenderingContext2D | null = null;
  private measureCtxChecked = false;
  private cachedInterfaceFont: string | null = null;
  private labelRoomScale = 0;
  /** The window's size when the names' room was measured: only a new window size lays out again. */
  private labelRoomWindow = "";
  /** True while a rebuild gives focus back: the focus moves, the detail stays. */
  private quietFocus = false;
  /** the last measured room of every event's names, for an empty result's box. */
  private referenceRoom: SankeyLabelRoom | null = null;
  /** the canvas's width when the names' room was last measured (see refitCanvas and refitEmptyBox). */
  private labelRoomWidth = 0;
  /** Each column head and its column, placed by fitNodeLabels. */
  private columnHeadEls: Array<[SVGTextElement, number]> = [];
  /** What the detail panel shows (a node's id or a band's key), so a filter can refresh it. */
  private detailShown: { node?: string; link?: string } | null = null;

  // DOM refs
  private rootEl!: HTMLDivElement;
  private filterBarEl: HTMLDivElement | null = null;
  private fromInputEl: HTMLInputElement | null = null;
  private toInputEl: HTMLInputElement | null = null;
  private minWeightSliderEl: HTMLInputElement | null = null;
  private minWeightValueEl: HTMLSpanElement | null = null;
  private kindChipsEl: HTMLDivElement | null = null;
  private rootSelectEl: HTMLSelectElement | null = null;
  private statsEl: HTMLDivElement | null = null;
  private notePropertyCountEl: HTMLSpanElement | null = null;
  /** The line behind the Filters button: where the events come from (see sankeySourceNote). */
  private sourceNoteEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private canvasWrapEl: HTMLDivElement | null = null;
  private detailEl: HTMLDivElement | null = null;
  private detailContentEl: HTMLDivElement | null = null;
  private listToggleBtnEl: HTMLButtonElement | null = null;
  private filterToggleBtnEl: HTMLButtonElement | null = null;
  private filterCountEl: HTMLSpanElement | null = null;
  private shortWindowQuery: MediaQueryList | null = null;
  private listPanelEl: HTMLDivElement | null = null;
  private listSearchInputEl: HTMLInputElement | null = null;
  private listItemsEl: HTMLUListElement | null = null;
  private srRegionEl: HTMLDivElement | null = null;
  private datePresetButtons: HTMLButtonElement[] = [];
  // Export PNG chip refs. Toggled
  // disabled/enabled per current view nodes; switched into is-loading +
  // aria-busy state during the async serialize → canvas → blob → vault
  // write pipeline.
  private exportBtnEl: HTMLButtonElement | null = null;
  private exportBtnIconEl: HTMLElement | null = null;

  // List-panel state
  private listPanelOpen = false;
  private listSearchQuery = "";

  // Per-instance unique ids so multiple modals
  // (e.g. brief overlap during transition) don't collide their
  // <label htmlFor> wiring.
  private readonly idSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  // The active date-preset key (if any). Tracks
  // the last-clicked preset chip so it can be persisted on close + re-armed
  // on reopen. Cleared whenever user types a custom date range.
  private activeDatePresetKey: string | null = null;

  // Theme-class observer for mid-modal theme switches.
  private themeObserver: MutationObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Hub-embed mode. When `hubEmbed` is true the modal mounts
  // its rendering tree into a host container provided by the Visualize hub
  // rather than `this.contentEl`. `onOpen`/`onClose` short-circuit; the
  // hub drives the lifecycle via `mountIntoHub` and `destroyEmbed`.
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubKeyEl: HTMLElement | null = null;
  private hubMounted = false;

  constructor(
    app: App,
    plugin: SankeyModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement } = {},
  ) {
    super(app, { title: "Operations Sankey", size: "lg" });
    this.plugin = plugin;
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
    this.restoreFromSettings();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private restoreFromSettings(): void {
    // `lastDatePreset` is optional; when absent, saved filters still restore with no preset chip armed.
    const saved = this.plugin?.settings?.sankeyViewerState;
    if (!saved || saved.version !== 1) return;
    if (typeof saved.fromDate === "string") this.fromDate = saved.fromDate;
    if (typeof saved.toDate === "string") this.toDate = saved.toDate;
    if (Array.isArray(saved.kindFilter)) {
      this.kindFilter = new Set(saved.kindFilter.filter((k): k is string => typeof k === "string"));
    }
    if (typeof saved.minWeight === "number" && Number.isFinite(saved.minWeight)) {
      this.minWeight = clampMinWeight(saved.minWeight);
    }
    if (typeof saved.rootArtifactId === "string") this.rootArtifactId = saved.rootArtifactId;
    if (typeof saved.lastDatePreset === "string") {
      this.activeDatePresetKey = saved.lastDatePreset;
    }
  }

  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      // Persist `lastDatePreset` alongside the core fields so the active preset chip re-arms on reopen (cast needed because `MolBioSettings.sankeyViewerState` omits it).
      plugin.settings.sankeyViewerState = {
        fromDate: this.fromDate || undefined,
        toDate: this.toDate || undefined,
        kindFilter: [...this.kindFilter].sort(),
        minWeight: this.minWeight,
        rootArtifactId: this.rootArtifactId || undefined,
        lastDatePreset: this.activeDatePresetKey,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist sankey viewer state:", err);
    }
  }

  private resetState(): void {
    this.fromDate = "";
    this.toDate = "";
    this.kindFilter.clear();
    this.minWeight = MIN_WEIGHT_FLOOR;
    this.rootArtifactId = "";
    // Clear the persisted preset key too so
    // a reopen-after-reset doesn't re-arm a stale chip.
    this.activeDatePresetKey = null;
    if (this.fromInputEl) this.fromInputEl.value = "";
    if (this.toInputEl) this.toInputEl.value = "";
    if (this.minWeightSliderEl) this.minWeightSliderEl.value = String(MIN_WEIGHT_FLOOR);
    if (this.minWeightValueEl) this.minWeightValueEl.setText(String(MIN_WEIGHT_FLOOR));
    if (this.rootSelectEl) this.rootSelectEl.value = "";
    // Clear any active preset chip state.
    for (const btn of this.datePresetButtons) {
      btn.removeClass("is-active");
      btn.setAttribute("aria-pressed", "false");
    }
    if (this.plugin?.settings) {
      this.plugin.settings.sankeyViewerState = undefined;
      void this.plugin.saveSettings().catch(() => {});
    }
    this.refreshKindChips();
    this.refreshAll();
    notify.ok("Sankey filters reset.");
  }

  /**
   * Soft reset triggered from the filtered empty
   * state. Halves the min-weight threshold (rounding to floor) and clears
   * kind filters, but preserves date range + root artifact so users keep
   * the time window they specifically asked for. If we're already at the
   * floor min-weight with no kind filter, falls back to a full reset so the
   * button never feels like a no-op.
   */
  private loosenFilters(): void {
    const noKindFilter = this.kindFilter.size === 0;
    const atFloor = this.minWeight <= MIN_WEIGHT_FLOOR;
    if (noKindFilter && atFloor) {
      this.resetState();
      return;
    }
    if (this.kindFilter.size > 0) this.kindFilter.clear();
    if (!atFloor) {
      this.minWeight = clampMinWeight(Math.floor(this.minWeight / 2));
    }
    if (this.minWeightSliderEl) this.minWeightSliderEl.value = String(this.minWeight);
    if (this.minWeightValueEl) this.minWeightValueEl.setText(String(this.minWeight));
    this.refreshKindChips();
    this.refreshAll();
    notify.ok("Filters loosened.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────────────────

  onOpen(): void {
    if (this.hubEmbed) {
      // The Visualize hub will drive mount/destroy via `mountIntoHub`.
      // Suppress the default modal-frame mount.
      return;
    }
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-sankey-modal");
    this.mountSankeyTree(contentEl);
  }

  /**
   * Mount the Sankey UI into a host container supplied by the
   * Visualize hub. Runs the same renderHeader/renderFilterBar/renderBody
   * pipeline as `onOpen` but skips the modal-frame chrome (title heading is
   * owned by the hub).
   */
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-sankey-modal");
    host.addClass("molbio-visualize-hub-tab-flow");
    this.mountSankeyTree(host);
    this.hubMounted = true;
  }

  /**
   * Build an Excalidraw-ready snapshot of the current Sankey flow so
   * the Visualize hub can dispatch the active tab's emitter through its
   * shared writer. Returns null when there's no current view or layout to
   * export (e.g. before the first filter pass resolves).
   */
  getHubExcalidrawScene(): {
    title: string;
    nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
    edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    sourceNotePath?: string;
    sourceNotePaths?: readonly string[];
  } | null {
    const view = this.currentView;
    if (!view || view.nodes.length === 0) return null;
    // Excalidraw boxes are wider than the on-screen nodes: keep the evenly
    // spread natural layout here, not the label cells of the drawing.
    const layout = this.currentLayout && layoutSankey(view, { width: NATURAL_CANVAS_WIDTH, height: NATURAL_CANVAS_HEIGHT });
    const posById = new Map<string, { x: number; y: number }>();
    if (layout) {
      for (const ln of layout.nodes) {
        posById.set(ln.id, { x: ln.x, y: ln.y });
      }
    }
    const nodes = view.nodes.map((n) => {
      const pos = posById.get(n.id);
      return {
        id: n.id,
        label: n.label,
        kind: n.role,
        x: pos?.x,
        y: pos?.y,
      };
    });
    const edges = view.links.map((l) => ({
      source: l.source,
      target: l.target,
      label: l.kind,
      weight: l.value,
    }));
    const title = view.range.from || view.range.to
      ? `Operation flow - ${view.range.from ?? ""} to ${view.range.to ?? ""}`.trim()
      : "Operation flow";
    // Include the context of every event contributing a retained edge, even
    // when its displayed operation label is a public word such as "digest".
    const links = new Set(view.links.map(link => `${link.source}\0${link.target}`));
    const sources = new Set(view.nodes.filter(node => node.role !== "operation").map(node => stripArtPrefix(node.id)));
    const inView = this.eventFilter();
    // The same edge can also come from events outside this rendered snapshot.
    // Its bounds are actual event timestamps, including for date-only records.
    const first = view.range.from ? Date.parse(view.range.from) : -Infinity;
    const last = view.range.to ? Date.parse(view.range.to) : Infinity;
    const opNodeIds = view.nodes.filter((node) => node.role === "operation").map((node) => node.id);
    for (const event of this.events) {
      const timestamp = Date.parse(event.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < first || timestamp > last || !inView(event)) continue;
      if (opNodeIds.some((op) =>
        eventMatchesOpNode(view, op, event)
        && (
          event.inputs.some(path => links.has(`art:${path.trim()}\0${op}`))
          || event.outputs.some(path => links.has(`${op}\0art:${path.trim()}`))
        ),
      )) {
        if (event.notePath) sources.add(event.notePath);
      }
    }
    return { title, nodes, edges,
      sourceNotePaths: [...sources].filter(path => /\.md$/i.test(path) && this.app.vault.getAbstractFileByPath(path)),
    };
  }

  /**
   * Mirror of `onClose` teardown so the hub can swap tabs without leaving
   * observers / timers / style nodes leaking. Idempotent.
   */
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    void this.persistToSettings();
    this.shortWindowQuery?.removeEventListener("change", this.onShortWindowChange);
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.measureCtx = null;
    this.measureCtxChecked = false;
    this.cachedInterfaceFont = null;
    this.referenceView = null;
    this.hubKeyEl?.removeEventListener("keydown", this.onHubKey);
    this.hubKeyEl = null;
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-sankey-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-flow");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  private mountSankeyTree(container: HTMLElement): void {

    this.rootEl = container.createDiv({ cls: "molbio-sankey-root" });

    // sr-only live region for SR users — announces rebuilds.
    this.srRegionEl = container.createDiv({
      cls: "molbio-sankey-sr",
      attr: { role: "status", "aria-live": "polite" },
    });

    this.renderHeader();
    this.renderFilterBar();
    this.renderBody();
    // Keep the shortcut footer in normal flow so it cannot cover the diagram
    // labels.
    this.renderShortcutFooter();

    // Mod+Enter rebuilds with current filters (also after a manual edit
    // before blur/Enter on date inputs).
    // It reads the vault again, so a new operation shows without reopening.
    this.scope.register(["Mod"], "Enter", (ev) => {
      ev.preventDefault();
      void this.runCollect();
    });

    // Mod+L toggles the node-list panel.
    this.scope.register(["Mod"], "l", (ev) => {
      ev.preventDefault();
      this.toggleListPanel();
    });

    // F focuses the kind-chip filter row so
    // keyboard users can jump straight to filtering without tabbing through
    // dates / sliders. Bare key — guarded against firing while the user is
    // typing in any text input / textarea / select / search field so we
    // don't hijack a keystroke they meant for the active control.
    this.scope.register([], "f", (ev) => this.onFilterKey(ev));
    // The Flow tab has no scope of its own: F works anywhere in the hub, as in the dialog.
    if (this.hubEmbed) {
      this.hubKeyEl = container.closest<HTMLElement>(".modal") ?? container;
      this.hubKeyEl.addEventListener("keydown", this.onHubKey);
    }
    // Crossing into a short window folds the filters: hand focus from a hidden filter to the button.
    this.shortWindowQuery = container.ownerDocument.defaultView?.matchMedia?.("(max-height: 960px)") ?? null;
    this.shortWindowQuery?.addEventListener("change", this.onShortWindowChange);

    // Theme switch observer.
    // Skip the auto-repaint for reduce-motion users.
    // The observer fires on *any* body class change (sidebar toggles,
    // command-palette open / close, etc.), and a full Sankey rebuild is
    // visually jarring when the user has asked the OS to minimize motion.
    // The next user-initiated action (filter change, resize, modal close /
    // reopen) still re-paints with the correct theme, so colours stay
    // consistent — they just don't shift mid-flow.
    if (typeof MutationObserver !== "undefined") {
      this.themeObserver = new MutationObserver(() => {
        this.cachedInterfaceFont = null;
        if (prefersReducedMotion()) return;
        this.refreshAll();
      });
      this.themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    // Resize observer — kept registered so it can be disconnected cleanly in
    // onClose / destroyEmbed; it only fits the labels to the new scale. Sankey
    // sizing rides on the SVG's viewBox + `preserveAspectRatio="xMidYMid meet"` +
    // `width="100%"` triad, so the diagram scales fluidly with the canvas wrap via
    // CSS alone. Re-laying out on every modal width tick would only thrash the DOM
    // and risk re-entering refreshAll while a filter change is in flight. Callers
    // needing a forced re-layout should call `this.refreshAll()` explicitly.
    if (typeof ResizeObserver !== "undefined" && this.canvasWrapEl) {
      const refit = rafDebounce(() => this.refitCanvas());
      this.resizeObserver = new ResizeObserver(() => {
        refit();
      });
      this.resizeObserver.observe(this.canvasWrapEl);
    }

    // Kick off the initial collect + render. Microtask schedule keeps the
    // empty layout from flashing — the loader covers the gap if collection
    // takes more than ~150 ms.
    queueMicrotask(() => {
      void this.runCollect();
    });

    // Keep initial focus on dialog chrome; date editing should be deliberate.
  }

  onClose(): void {
    if (this.hubEmbed) {
      // Hub-driven lifecycle: teardown happens via `destroyEmbed`.
      return;
    }
    super.onClose();
    void this.persistToSettings();
    this.shortWindowQuery?.removeEventListener("change", this.onShortWindowChange);
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.measureCtx = null;
    this.measureCtxChecked = false;
    this.cachedInterfaceFont = null;
    this.referenceView = null;
    this.contentEl.empty();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Header
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.rootEl.createDiv({ cls: "molbio-sankey-header" });

    const title = header.createDiv({ cls: "molbio-sankey-title" });
    // The dialog's title names it; Visualize → Flow has no title, so it gets a heading.
    if (this.hubEmbed) title.createEl("h3", { text: "Operation flow", cls: "molbio-sankey-title-text" });
    title.createSpan({
      text: "Bands run from a source note, through an operation, to its result.",
      cls: "molbio-sankey-subtitle",
    });
    this.notePropertyCountEl = title.createSpan({ cls: "molbio-sankey-subtitle" });

    const actions = header.createDiv({ cls: "molbio-sankey-header-actions" });

    // List panel toggle — also exposed via Mod+L.
    const listToggle = actions.createEl("button", {
      cls: "molbio-sankey-list-toggle",
      attr: {
        type: "button",
        "aria-label": `Toggle node list (${modKeyGlyph()}+L)`,
        "aria-description": `Toggle node list (${modKeyGlyph()}+L)`,
        "data-full-text": `Toggle node list (${modKeyGlyph()}+L)`,
        "aria-expanded": "false",
      },
    });
    const listIcon = listToggle.createSpan({ cls: "molbio-sankey-list-toggle-icon" });
    setIcon(listIcon, "list");
    listToggle.createSpan({ text: "Nodes" });
    listToggle.addEventListener("click", () => this.toggleListPanel());
    this.listToggleBtnEl = listToggle;

    // In a short window the filters fold behind this toggle so the drawing shows whole (CSS shows it there only).
    const filterToggle = actions.createEl("button", {
      cls: "molbio-sankey-filter-toggle",
      attr: { type: "button", "aria-label": `Show or hide the filters${this.hubEmbed ? "" : " (F)"}`, "aria-expanded": "false" },
    });
    setIcon(filterToggle.createSpan({ cls: "molbio-sankey-filter-toggle-icon" }), "filter");
    filterToggle.createSpan({ text: "Filters" });
    // How many filters are on, beside the label even while they are folded; its room is always kept.
    this.filterCountEl = filterToggle.createSpan({ cls: "molbio-sankey-filter-count", attr: { "aria-hidden": "true" } });
    filterToggle.addEventListener("click", () => this.setFiltersOpen(!this.rootEl.classList.contains("is-filters-open")));
    this.filterToggleBtnEl = filterToggle;

    // Reset chip — discard saved filters, show all.
    const resetBtn = actions.createEl("button", {
      cls: "molbio-sankey-reset",
      attr: {
        type: "button",
        "aria-label": "Reset Sankey filters",
        "aria-description": "Discard saved date / kind / min-weight / root filter",
        "data-full-text": "Discard saved date / kind / min-weight / root filter",
      },
    });
    const resetIcon = resetBtn.createSpan({ cls: "molbio-sankey-reset-icon" });
    setIcon(resetIcon, "rotate-ccw");
    // Cross-modal label consistency with Connections
    // Center's "Reset layout" chip — clearer than bare "Reset".
    resetBtn.createSpan({ text: "Reset filters" });
    resetBtn.addEventListener("click", () => this.resetState());

    // Export PNG chip. Disabled until the
    // current view has at least one node (otherwise there's nothing to
    // serialize). Mirrors Connections Center's Export-to-Excalidraw chip
    // pattern: `is-loading` class + `aria-busy` while the canvas → blob →
    // vault.writeBinary chain runs, then restore the icon on settle.
    const exportBtn = actions.createEl("button", {
      cls: "molbio-sankey-export",
      attr: {
        type: "button",
        "aria-label": "Export current Sankey view as PNG",
        "aria-description": "Export the current Sankey view as a PNG into the vault",
        "data-full-text": "Export the current Sankey view as a PNG into the vault",
      },
    });
    const exportIcon = exportBtn.createSpan({ cls: "molbio-sankey-export-icon" });
    setIcon(exportIcon, "image-down");
    exportBtn.createSpan({ text: "Export PNG" });
    exportBtn.disabled = true; // No view at first paint — refreshAll re-evaluates.
    exportBtn.addEventListener("click", () => {
      void this.exportCurrentViewAsPng(exportBtn, exportIcon);
    });
    this.exportBtnEl = exportBtn;
    this.exportBtnIconEl = exportIcon;

    // Cross-modal jump to the Connections Center for the same lineage. Mirrors
    // the provenance-timeline-modal pattern: piggy-backs on the command palette so
    // we don't need to import the Connections Center modal here. Plugin-id prefix
    // first, bare id fallback (Obsidian normalises both), Notice as last resort.
    const connectionsBtn = actions.createEl("button", {
      cls: "molbio-sankey-connections",
      attr: {
        type: "button",
        "aria-label": "Open Connections Center for this view",
        "aria-description": "Open the Connections Center for this view",
        "data-full-text": "Open the Connections Center for this view",
      },
    });
    const connectionsIcon = connectionsBtn.createSpan({ cls: "molbio-sankey-connections-icon" });
    setIcon(connectionsIcon, "share-2");
    connectionsBtn.createSpan({ text: "Connections Center" });
    connectionsBtn.addEventListener("click", () => {
      const commands = (this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      }).commands;
      if (commands?.executeCommandById?.("molbio:open-connections-center")) {
        this.close();
        return;
      }
      if (commands?.executeCommandById?.("open-connections-center")) {
        this.close();
        return;
      }
      notify.openFailed("the Connections Center command");
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Filter bar
  // ──────────────────────────────────────────────────────────────────────

  private renderFilterBar(): void {
    // the bar is the last child of the header, so the overlay below follows the header's bottom when it wraps.
    const bar = (this.rootEl.querySelector<HTMLElement>(".molbio-sankey-header") ?? this.rootEl).createDiv({ cls: "molbio-sankey-filter-bar" });
    this.filterBarEl = bar;

    // Date-preset chip row. The headline scenario is "what operations did I run on
    // this construct in the last 30 days?". Without presets the user has to
    // compute the from-date themselves; with chips the answer is one click.
    this.renderDatePresets(bar);

    // Every filter-group label is a real
    // <label htmlFor> linked to its input id so clicking the visible label
    // text focuses the control. We keep the existing aria-label on each
    // input as a redundancy belt for SR users since the label text is
    // visually short ("Range", "Min flow", etc.).
    const fromInputId = `molbio-sankey-from-${this.idSuffix}`;
    const toInputId = `molbio-sankey-to-${this.idSuffix}`;
    const minSliderId = `molbio-sankey-min-${this.idSuffix}`;
    const rootSelectId = `molbio-sankey-root-${this.idSuffix}`;

    // Date range. The "Range" label points at the from-input (the natural
    // first stop); the to-input gets its own aria-label since one <label>
    // can only target one input.
    const dateRow = bar.createDiv({ cls: "molbio-sankey-filter-group" });
    dateRow.createEl("label", {
      text: "Range",
      cls: "molbio-sankey-filter-label",
      attr: { for: fromInputId },
    });
    const fromInput = dateRow.createEl("input", {
      type: "date",
      cls: "molbio-sankey-date-input",
      attr: { id: fromInputId, "aria-label": "From date" },
    });
    fromInput.value = this.fromDate;
    fromInput.addEventListener("change", () => {
      this.fromDate = fromInput.value;
      // Manual date typing exits any preset
      // mode so the chip row doesn't lie about the active range.
      this.clearActiveDatePreset();
      this.refreshAll();
    });
    this.fromInputEl = fromInput;
    dateRow.createSpan({ text: "→", cls: "molbio-sankey-filter-arrow" });
    const toInput = dateRow.createEl("input", {
      type: "date",
      cls: "molbio-sankey-date-input",
      attr: { id: toInputId, "aria-label": "To date" },
    });
    toInput.value = this.toDate;
    toInput.addEventListener("change", () => {
      this.toDate = toInput.value;
      // Manual edits clear preset state.
      this.clearActiveDatePreset();
      this.refreshAll();
    });
    this.toInputEl = toInput;

    // Min weight slider.
    const wRow = bar.createDiv({ cls: "molbio-sankey-filter-group" });
    wRow.createEl("label", {
      text: "Min flow",
      cls: "molbio-sankey-filter-label",
      attr: { for: minSliderId },
    });
    const slider = wRow.createEl("input", {
      type: "range",
      cls: "molbio-sankey-min-slider",
      attr: {
        id: minSliderId,
        min: String(MIN_WEIGHT_FLOOR),
        max: String(MIN_WEIGHT_CEIL),
        step: "1",
        "aria-label": "Minimum link weight",
        // SR users hear "min weight 3" rather than bare "3".
        "aria-valuetext": `min weight ${this.minWeight}`,
        "aria-description": "Hide flows below this minimum weight",
        "data-full-text": "Hide flows below this minimum weight",
      },
    });
    slider.value = String(this.minWeight);
    const valueEl = wRow.createSpan({
      cls: "molbio-sankey-min-value",
      text: String(this.minWeight),
    });
    slider.addEventListener("input", () => {
      // Use the slider's current max attr (set by syncMinWeightSliderRange)
      // so user drags above 20 land in the bumped headroom.
      const ceil = Number(slider.max);
      this.minWeight = clampMinWeight(Number(slider.value), Number.isFinite(ceil) ? ceil : MIN_WEIGHT_CEIL);
      if (this.minWeightValueEl) this.minWeightValueEl.setText(String(this.minWeight));
      // keep aria-valuetext in sync.
      slider.setAttribute("aria-valuetext", `min weight ${this.minWeight}`);
    });
    slider.addEventListener("change", () => this.refreshAll());
    this.minWeightSliderEl = slider;
    this.minWeightValueEl = valueEl;

    // Kind chips. Populated lazily once events arrive. The "Kinds" header
    // is a plain span — the chips themselves are buttons with aria-pressed,
    // so a <label> wrapper would be misleading (no single input).
    const kindRow = bar.createDiv({ cls: "molbio-sankey-filter-group molbio-sankey-filter-group--kinds" });
    kindRow.createSpan({ text: "Kinds", cls: "molbio-sankey-filter-label" });
    this.kindChipsEl = kindRow.createDiv({
      cls: "molbio-sankey-chips",
      attr: { role: "group", "aria-label": "Operation kind filter" },
    });

    // Root artifact dropdown.
    const rootRow = bar.createDiv({ cls: "molbio-sankey-filter-group" });
    rootRow.createEl("label", {
      text: "Root",
      cls: "molbio-sankey-filter-label",
      attr: { for: rootSelectId },
    });
    const rootSelect = rootRow.createEl("select", {
      cls: "molbio-sankey-root-select",
      attr: { id: rootSelectId, "aria-label": "Restrict to artifact lineage" },
    });
    rootSelect.createEl("option", { text: "(any)", attr: { value: "" } });
    rootSelect.value = this.rootArtifactId;
    rootSelect.addEventListener("change", () => {
      this.rootArtifactId = rootSelect.value;
      this.refreshAll();
    });
    this.rootSelectEl = rootSelect;

    // Stats line under the filter bar.
    this.statsEl = bar.createDiv({ cls: "molbio-sankey-stats" });
    // where the events come from; it stays behind the Filters button so the header keeps its size.
    this.sourceNoteEl = bar.createDiv({ cls: "molbio-sankey-source-note" });

    // Re-arm the persisted preset chip so the
    // visual state matches the restored from/to dates. Runs after the chips
    // are rendered (renderDatePresets ran above as part of the filter bar
    // build).
    if (this.activeDatePresetKey) {
      this.refreshDatePresetActive(this.activeDatePresetKey);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Date-preset chip row
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Render a small chip row of common date-range presets. Sits inside the
   * filter bar above the explicit from/to date inputs so users see the
   * fast path first.
   *
   * Presets:
   *   - Today        →  fromDate = today, toDate = today
   *   - Last 7d      →  fromDate = today − 7d
   *   - Last 30d     →  fromDate = today − 30d
   *   - Last 90d     →  fromDate = today − 90d
   *   - All time     →  fromDate = "" / toDate = "" (clears both)
   */
  private renderDatePresets(parent: HTMLElement): void {
    const row = parent.createDiv({
      cls: "molbio-sankey-date-presets",
      attr: {
        role: "group",
        "aria-label": "Date range presets",
      },
    });
    this.datePresetButtons = [];
    const presets: Array<{ label: string; days: number | null; key: string }> = [
      { label: "Today", days: 0, key: "today" },
      { label: "Last 7d", days: 7, key: "7d" },
      { label: "Last 30d", days: 30, key: "30d" },
      { label: "Last 90d", days: 90, key: "90d" },
      { label: "All time", days: null, key: "all" },
    ];
    for (const preset of presets) {
      const btn = row.createEl("button", {
        cls: "molbio-sankey-date-preset-btn",
        text: preset.label,
        attr: {
          type: "button",
          "data-preset": preset.key,
          "aria-pressed": "false",
        },
      });
      btn.addEventListener("click", () => this.applyDatePreset(preset.days, preset.key));
      this.datePresetButtons.push(btn);
    }
  }

  /**
   * Apply a date preset. `days === null` means "all time" (clears both
   * dates). `days === 0` means "today only". Otherwise: fromDate = today
   * − N days at midnight, toDate = today.
   */
  private applyDatePreset(days: number | null, key: string): void {
    if (days === null) {
      this.fromDate = "";
      this.toDate = "";
    } else {
      const today = new Date();
      const to = formatDateInputValue(today);
      const from = new Date(today);
      from.setDate(from.getDate() - days);
      this.fromDate = formatDateInputValue(from);
      this.toDate = to;
    }
    if (this.fromInputEl) this.fromInputEl.value = this.fromDate;
    if (this.toInputEl) this.toInputEl.value = this.toDate;
    // Record the active preset for persistence.
    this.activeDatePresetKey = key;
    this.refreshDatePresetActive(key);
    this.refreshAll();
  }

  /**
   * Toggle the `is-active` + `aria-pressed` state on the preset chips
   * after a click. Only the clicked preset gets active styling; others
   * reset.
   */
  private refreshDatePresetActive(activeKey: string): void {
    for (const btn of this.datePresetButtons) {
      const key = btn.dataset.preset ?? "";
      const isActive = key === activeKey;
      btn.toggleClass("is-active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    }
  }

  /**
   * Clear the active preset chip state — used
   * when the user manually edits the from/to date inputs (which invalidates
   * whichever preset was active). Doesn't refresh the canvas; callers
   * already trigger a rebuild themselves.
   */
  private clearActiveDatePreset(): void {
    this.activeDatePresetKey = null;
    for (const btn of this.datePresetButtons) {
      btn.removeClass("is-active");
      btn.setAttribute("aria-pressed", "false");
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Body
  // ──────────────────────────────────────────────────────────────────────

  private renderBody(): void {
    const body = this.rootEl.createDiv({ cls: "molbio-sankey-body" });
    this.bodyEl = body;

    const canvasWrap = body.createDiv({
      cls: "molbio-sankey-canvas-wrap",
      attr: { role: "region", "aria-label": "Sankey diagram" },
    });
    this.canvasWrapEl = canvasWrap;

    // Detail panel — hidden until user interacts with a node/link.
    const detail = body.createDiv({
      cls: "molbio-sankey-detail",
      attr: { role: "complementary", "aria-label": "Selected element detail" },
    });
    this.detailEl = detail;
    detail.createDiv({
      cls: "molbio-sankey-detail-title",
      // More direct first-run copy. "Flow" is the
      // engine's term, but new users orient on nodes / links — the visible
      // SVG primitives.
      text: "Hover any node or link",
    });
    this.detailContentEl = detail.createDiv({ cls: "molbio-sankey-detail-content" });
    this.resetDetailPanel();

    // List panel (hidden by default; toggled via Mod+L or the chip).
    const listPanel = body.createDiv({
      cls: "molbio-sankey-list-panel",
      attr: {
        role: "complementary",
        "aria-label": "All Sankey nodes",
        "aria-hidden": "true",
      },
    });
    listPanel.classList.add("is-collapsed");
    const listHeader = listPanel.createDiv({ cls: "molbio-sankey-list-panel-header" });
    listHeader.createSpan({ text: "Nodes", cls: "molbio-sankey-list-panel-title" });
    // Real <label htmlFor> wired to the search input
    // so clicking "Search" focuses it. The label is visually-hidden so the
    // panel header stays compact, but it remains in the accessibility tree.
    const listSearchId = `molbio-sankey-list-search-${this.idSuffix}`;
    listPanel.createEl("label", {
      text: "Search nodes",
      cls: "molbio-sankey-sr",
      attr: { for: listSearchId },
    });
    const listSearch = listPanel.createEl("input", {
      type: "search",
      cls: "molbio-sankey-list-search",
      attr: { id: listSearchId, placeholder: "Search nodes…", "aria-label": "Search nodes" },
    });
    // Debounce the per-keystroke re-render via
    // rafDebounce so vaults with 200+ nodes don't re-flow the listbox on
    // every character typed. RAF + a 120ms fallback timer is plenty for
    // search-as-you-type.
    const onListSearchInput = rafDebounce(() => {
      this.listSearchQuery = listSearch.value;
      this.refreshListItems();
    });
    listSearch.addEventListener("input", () => onListSearchInput());
    this.listSearchInputEl = listSearch;
    this.listItemsEl = listPanel.createEl("ul", {
      cls: "molbio-sankey-list-items",
      attr: { role: "listbox", "aria-label": "Sankey nodes" },
    });
    this.listPanelEl = listPanel;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Build pipeline: collect → filter → engine → layout → SVG
  // ──────────────────────────────────────────────────────────────────────

  /** The count line and, behind it, the sources: its hover label and the filter bar's second line. */
  private showEventSources(): void {
    const fromNotes = this.events.filter((event) => event.source === "from note properties").length;
    const note = sankeySourceNote(this.events.length, fromNotes);
    this.notePropertyCountEl?.setText(sankeyOperationCount(this.events.length));
    this.notePropertyCountEl?.setAttribute("aria-label", note);
    this.notePropertyCountEl?.setAttribute("data-full-text", note);
    this.sourceNoteEl?.setText(note);
  }

  private async runCollect(): Promise<void> {
    const loading = this.canvasWrapEl
      ? showLoadingOverlay(this.canvasWrapEl, { text: "Scanning vault for events…" })
      : null;
    try {
      this.events = await collectOperationEventsFromRegistry(this.app);
      this.referenceView = buildOperationSankey(this.events, {});
      this.showEventSources();
      this.allKinds = uniqueSorted(this.events.map((e) => e.kind ?? "other"));
      const artifactSet = new Set<string>();
      for (const ev of this.events) {
        for (const id of ev.inputs) artifactSet.add(id);
        for (const id of ev.outputs) artifactSet.add(id);
      }
      this.allArtifactIds = [...artifactSet].sort((a, b) => a.localeCompare(b));
      this.refreshKindChips();
      this.refreshRootSelect();
      loading?.hide();
      this.refreshAll();
      this.announceSr(`Loaded ${this.events.length} operation event${this.events.length === 1 ? "" : "s"}.`);
    } catch (err) {
      loading?.hide();
      console.warn("[molbio] sankey collect failed:", err);
      notify.error("Load operation events", err);
    }
  }

  private refreshAll(): void {
    if (!this.canvasWrapEl) return;
    const view = this.buildView();
    this.currentView = view;
    // Re-stretch slider ceiling for vaults whose max
    // link weight exceeds the static MIN_WEIGHT_CEIL (20). Capped at 200 so
    // the slider remains usable; users with anything beyond that should
    // narrow with date range or kind filters first.
    this.syncMinWeightSliderRange(view);
    this.renderStats(view);
    this.renderCanvas(view);
    if (this.listPanelOpen) this.refreshListItems();
    this.refreshDetail();
    // Keep the Export PNG chip in step with
    // the current view. Disabled when there's nothing to serialize so the
    // chip can't fire on an empty canvas.
    if (this.exportBtnEl) {
      const exportable = view.nodes.length > 0;
      this.exportBtnEl.disabled = !exportable;
      this.exportBtnEl.toggleAttribute("aria-disabled", !exportable);
    }
  }

  /**
   * Scale the min-flow slider's `max` to fit the
   * heaviest link in the current view. Without this, a vault with 5000+
   * events whose hottest flow is 87 would only let users filter up to 20
   * — leaving them unable to scope down to that single dominant flow.
   * Capped at 200 so the slider doesn't become a thousand-step input.
   */
  private syncMinWeightSliderRange(view: SankeyView): void {
    const slider = this.minWeightSliderEl;
    if (!slider) return;
    let maxWeight = MIN_WEIGHT_CEIL;
    for (const link of view.links) {
      if (link.value > maxWeight) maxWeight = link.value;
    }
    const ceil = Math.max(MIN_WEIGHT_CEIL, Math.min(200, Math.ceil(maxWeight)));
    slider.max = String(ceil);
    // Keep the live value in range if the corpus shrank.
    this.minWeight = clampMinWeight(this.minWeight, ceil);
    if (slider.value !== String(this.minWeight)) {
      slider.value = String(this.minWeight);
    }
    if (this.minWeightValueEl) this.minWeightValueEl.setText(String(this.minWeight));
  }

  /** The open detail follows the filters at once, in place: the same node or band
   *  in the new drawing, or the placeholder when the filters removed it. */
  private refreshDetail(): void {
    const shown = this.detailShown, layout = this.currentLayout;
    if (!shown || !layout) return;
    const node = shown.node ? layout.nodes.find((n) => n.id === shown.node) : undefined;
    const link = shown.link ? layout.links.find((l) => `${l.source}\u2192${l.target}` === shown.link) : undefined;
    if (node) this.showNodeDetail(node, true);
    else if (link) this.showLinkDetail(link, true);
    else this.resetDetailPanel();
  }

  private buildView(): SankeyView {
    return buildOperationSankey(this.events, this.filterOptions());
  }

  /** The drawing's filters as the engine takes them. */
  private filterOptions(): SankeyOptions {
    const opts: SankeyOptions = {};
    if (this.fromDate) {
      const from = parseLocalDateBoundary(this.fromDate, false);
      if (from) opts.fromDate = from;
    }
    if (this.toDate) {
      // End-of-day in local time for inclusive "to".
      const to = parseLocalDateBoundary(this.toDate, true);
      if (to) opts.toDate = to;
    }
    if (this.kindFilter.size > 0) opts.kinds = [...this.kindFilter];
    if (this.minWeight > MIN_WEIGHT_FLOOR) opts.minWeight = this.minWeight;
    if (this.rootArtifactId) opts.rootArtifactId = this.rootArtifactId;
    return opts;
  }

  private renderStats(view: SankeyView): void {
    if (!this.statsEl) return;
    const totalEvents = this.events.length;
    const filtered = view.nodes.filter((n) => n.role === "operation").reduce((acc, n) => acc + (n.events ?? 0), 0);
    const summary = totalEvents === 0
      ? "No events."
      : `${filtered.toLocaleString()} of ${totalEvents.toLocaleString()} operation${totalEvents === 1 ? "" : "s"} shown`;
    this.statsEl.setText(summary);
    // No dates set is All time.
    this.refreshDatePresetActive(this.activeDatePresetKey ?? (this.fromDate || this.toDate ? "" : "all"));
    const on = [this.fromDate || this.toDate, this.kindFilter.size > 0, this.minWeight > MIN_WEIGHT_FLOOR, this.rootArtifactId].filter(Boolean).length;
    this.filterCountEl?.setText(on ? String(on) : "");
    // With nothing filtered, Reset is drawn quiet (it still works).
    this.rootEl?.querySelector(".molbio-sankey-reset")?.classList.toggle("is-idle", !on);
    for (const input of [this.fromInputEl, this.toInputEl]) input?.classList.toggle("is-empty", !input.value);
    this.filterToggleBtnEl?.setAttribute("aria-label", `Show or hide the filters${this.hubEmbed ? "" : " (F)"}${on ? `; ${on} filter${on === 1 ? "" : "s"} on` : ""}`);
  }

  private getReferenceView(): SankeyView {
    if (this.referenceView) return this.referenceView;
    const reference = buildOperationSankey(this.events, {});
    this.referenceView = reference;
    return reference;
  }

  private ensureMeasureCtx(): CanvasRenderingContext2D | null {
    if (this.measureCtxChecked) return this.measureCtx;
    this.measureCtxChecked = true;
    try {
      const canvas = document.createElement("canvas");
      this.measureCtx = canvas.getContext("2d");
    } catch {
      this.measureCtx = null;
    }
    return this.measureCtx;
  }

  private resolveInterfaceFontFamily(): string {
    if (this.cachedInterfaceFont) return this.cachedInterfaceFont;
    let family = "";
    try {
      const el = this.canvasWrapEl ?? document.body;
      const style = el.ownerDocument?.defaultView?.getComputedStyle(el);
      const customFont = style?.getPropertyValue("--font-interface").trim() ?? "";
      const computedFont = style?.fontFamily?.trim() ?? "";
      if (customFont && !customFont.includes("var(")) {
        family = customFont;
      } else if (computedFont && !computedFont.includes("var(")) {
        family = computedFont;
      }
    } catch {
      family = "";
    }
    if (!family) family = "system-ui, sans-serif";
    this.cachedInterfaceFont = family;
    return family;
  }

  private estimateWrapScale(wrap: HTMLElement | null | undefined, layout: SankeyLayout | null): number | null {
    if (!wrap || !layout || !(layout.width > 0) || !(layout.height > 0)) return null;
    const rect = wrap.getBoundingClientRect();
    if (!(rect.width > 0)) return null;
    let padX = 0;
    let borderX = 0;
    try {
      const cs = wrap.ownerDocument?.defaultView?.getComputedStyle(wrap);
      if (cs) {
        padX = (parseFloat(cs.paddingLeft || "0") || 0) + (parseFloat(cs.paddingRight || "0") || 0);
        borderX = (parseFloat(cs.borderLeftWidth || "0") || 0) + (parseFloat(cs.borderRightWidth || "0") || 0);
      }
    } catch {
      // ignore
    }
    const innerW = Math.max(0, rect.width - padX - borderX);
    if (!(innerW > 0)) return null;
    return innerW / layout.width;
  }

  private renderCanvas(view: SankeyView): void {
    const wrap = this.canvasWrapEl;
    if (!wrap) return;
    // A rebuild keeps keyboard focus on the node or band that had it.
    const active = wrap.ownerDocument.activeElement;
    const focusKey = active && wrap.contains(active) ? active.getAttribute("data-key") : null;
    wrap.empty();

    if (this.events.length === 0) {
      this.renderEmptyState(wrap, /*filtered*/ false);
      this.resetDetailPanel();
      return;
    }
    // The drawing's height comes from every event, so a filter keeps its box.
    const reference = this.getReferenceView();
    if (view.nodes.length === 0) {
      // an empty result keeps the unfiltered drawing's shape (width over height), so it
      // has that box from the first open and after a resize.
      // measure the names' room on every event's drawing each time (a first open, a resize, a rescan),
      // so the box is the one the full drawing has when the filter is cleared; no earlier measure is reused.
      this.measureReferenceRoom(wrap, reference);
      this.renderEmptyState(wrap, /*filtered*/ true, layoutSankeyForLabels(reference, this.referenceRoom ?? undefined).height);
      this.resetDetailPanel();
      return;
    }

    // Lay out at NATURAL canvas dimensions and let the SVG's viewBox
    // + `preserveAspectRatio="xMidYMid meet"` scale the rendered diagram into
    // whatever pixel size the canvas-wrap currently presents. Laying out at the
    // measured `wrap.getBoundingClientRect()` width would give a fixed pixel-width
    // SVG that overflows the modal frame at default size. Natural dims keep the
    // layout stable across resizes (no thrash), and the viewBox absorbs all
    // sizing, so the ResizeObserver does not need to re-render on every width
    // change. The flow takes the card's width less the room its side columns' names
    // need at this size: lay out, measure those names, lay out again with their
    // room.
    let layout = layoutSankeyForLabels(view, undefined, reference);
    this.currentLayout = layout;
    const measureCtx = this.ensureMeasureCtx();
    let svg: SVGSVGElement | null = null;
    if (!measureCtx) {
      svg = this.buildSvg(layout);
      wrap.appendChild(svg);
    }
    const rooms = this.measureLabelRoom(view, reference, layout, wrap);
    if (rooms) {
      this.referenceRoom = rooms.referenceRoom;
      layout = layoutSankeyForLabels(view, rooms.room, reference, rooms.referenceRoom);
      this.currentLayout = layout;
      if (svg) svg.remove();
      svg = this.buildSvg(layout);
      wrap.appendChild(svg);
    } else if (!svg) {
      svg = this.buildSvg(layout);
      wrap.appendChild(svg);
    }
    this.labelRoomScale = this.labelScale() ?? 0;
    this.labelRoomWindow = this.windowKey();
    this.labelRoomWidth = wrap.getBoundingClientRect().width;
    this.fitNodeLabels();
    // a drawing laid out again (a resize) keeps the mark of the node whose detail is open.
    this.markDetail();
    const again = focusKey ? Array.from(svg.querySelectorAll<SVGElement>("[data-key]")).find((e) => e.getAttribute("data-key") === focusKey) : null;
    if (again) {
      this.quietFocus = true;
      try { again.focus({ preventScroll: true }); } finally { this.quietFocus = false; }
    }
  }

  /** lay out and measure every event's names without showing them, for the room an empty result's
   *  box is sized from. What the drawing left behind (its layout, its names) is put back. */
  private measureReferenceRoom(wrap: HTMLElement, reference: SankeyView): void {
    const before = { layout: this.currentLayout, labels: this.nodeLabels, heads: this.columnHeadEls };
    try {
      const layout = layoutSankeyForLabels(reference);
      this.currentLayout = layout;
      const measureCtx = this.ensureMeasureCtx();
      let svg: SVGSVGElement | null = null;
      if (!measureCtx) {
        svg = this.buildSvg(layout);
        wrap.appendChild(svg);
      }
      const rooms = this.measureLabelRoom(reference, reference, layout, wrap);
      svg?.remove();
      this.referenceRoom = rooms ? rooms.referenceRoom : null;
      this.labelRoomWindow = this.windowKey();
      this.labelRoomWidth = wrap.getBoundingClientRect().width;
    } finally {
      this.currentLayout = before.layout;
      this.nodeLabels = before.labels;
      this.columnHeadEls = before.heads;
    }
  }

  /** an empty result's box follows a new canvas width or window size in place: every event's names are measured
   *  again at that size and the held aspect ratio is set on the box that is already there, so clearing the filter
   *  gives the box the full drawing has now, and a focused button keeps its focus. */
  private refitEmptyBox(): void {
    const wrap = this.canvasWrapEl;
    const empty = wrap?.querySelector<HTMLElement>(".molbio-sankey-empty.is-held");
    if (!wrap || !empty || this.events.length === 0) return;
    const measured = this.labelRoomWidth ?? 0;
    const same = Math.abs(wrap.getBoundingClientRect().width - measured) <= 0.02 * measured;
    if (same && this.windowKey() === this.labelRoomWindow) return;
    const reference = this.getReferenceView();
    // Measured as the first drawing is: with nothing else in the canvas. A button that had focus keeps it.
    const active = wrap.ownerDocument.activeElement as HTMLElement | null;
    const held = active && empty.contains(active) ? active : null;
    const shown = empty.style.display;
    empty.hide();
    try {
      this.measureReferenceRoom(wrap, reference);
    } finally {
      empty.style.display = shown;
      if (held && wrap.ownerDocument.activeElement !== held) held.focus({ preventScroll: true });
    }
    empty.style.aspectRatio = `${NATURAL_CANVAS_WIDTH} / ${layoutSankeyForLabels(reference, this.referenceRoom ?? undefined).height}`;
  }

  private windowKey(): string {
    const win = this.canvasWrapEl?.ownerDocument.defaultView;
    return win ? `${win.innerWidth}x${win.innerHeight}` : "";
  }

  /** The drawing's on-screen scale, or null before it has a size. */
  private labelScale(): number | null {
    const layout = this.currentLayout;
    const rect = this.canvasWrapEl?.querySelector("svg.molbio-sankey-svg")?.getBoundingClientRect();
    if (!layout || !rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    return Math.min(rect.width / layout.width, rect.height / layout.height);
  }

  /** The room the first and last columns' names need at this size (each side at
   *  most 0.3 of the drawing), and the gap above a middle node: one line, or two
   *  where a middle name is wider than its room; null without a size. Also
   *  the room of `reference` (every event), which alone sets the drawing's height. */
  private measureLabelRoom(
    view: SankeyView,
    reference: SankeyView = view,
    layoutArg?: SankeyLayout,
    wrapArg?: HTMLElement,
  ): { room: SankeyLabelRoom; referenceRoom: SankeyLabelRoom } | null {
    const layout = layoutArg ?? this.currentLayout;
    const measureCtx = this.ensureMeasureCtx();
    const scale = this.labelScale() ?? (measureCtx ? this.estimateWrapScale(wrapArg ?? this.canvasWrapEl, layout) : null);
    if (!layout || !scale) return null;
    const font = LABEL_PX / scale;
    const labelMeasurer = measureCtx
      ? (() => {
          measureCtx.font = `${font}px ${this.resolveInterfaceFontFamily()}`;
          const cache = new Map<string, number>();
          return (_text: SVGTextElement | null, node: LaidOutNode): number => {
            const label = labelForNode(node);
            let width = cache.get(label);
            if (width === undefined) {
              width = measureCtx.measureText(label).width;
              cache.set(label, width);
            }
            return width;
          };
        })()
      : null;
    const probe = this.nodeLabels[0]?.[0] ?? null;
    if (!labelMeasurer && !probe) return null;
    const measure = labelMeasurer ?? ((text: SVGTextElement | null, node: LaidOutNode): number => {
      if (!text) return 0;
      text.style.fontSize = `${font}px`;
      text.textContent = labelForNode(node);
      return text.getComputedTextLength?.() ?? 0;
    });
    const roomOf = (of: SankeyView, laid: SankeyLayout, names: Array<[LaidOutNode, number]>, ref: SankeyView, refRoom?: SankeyLabelRoom): SankeyLabelRoom => {
      let left = 0, right = 0;
      const middle: Array<[string, number]> = [];
      for (const [node, width] of names) {
        const side = sankeyLabelSide(laid, node);
        if (side === "above") middle.push([node.id, width]);
        else if (side === "left") left = Math.max(left, width);
        else right = Math.max(right, width);
      }
      const cap = 0.3 * laid.width;
      const room = { left: Math.min(cap, Math.ceil(left)), right: Math.min(cap, Math.ceil(right)), line: Math.ceil(font + 2 * (LABEL_GAP + NAME_SLACK)), head: Math.ceil((1.6 * HEAD_PX) / scale) };
      const one = layoutSankeyForLabels(of, room, ref, refRoom ?? room);
      const byId = new Map(one.nodes.map((n) => [n.id, n]));
      const wraps = middle.some(([id, width]) => {
        const node = byId.get(id);
        const box = node && sankeyLabelBox(one, node, font);
        return !box || box.x1 - box.x0 < width;
      });
      return wraps ? { ...room, line: Math.ceil(2.2 * font + 2 * (LABEL_GAP + NAME_SLACK)) } : room;
    };
    // Every event's names, measured on one of the drawn names (the same type) and laid out as
    // buildSvg would draw them: a side name only beside a node at least 12 tall.
    const whole = layoutSankeyForLabels(reference);
    const referenceRoom = roomOf(reference, whole, (labelMeasurer || probe)
      ? whole.nodes.filter((n) => sankeyLabelSide(whole, n) === "above" || n.height >= 12).map((n): [LaidOutNode, number] => [n, measure(probe, n)])
      : [], reference);
    const viewMeasuredNodes: Array<[LaidOutNode, number]> = labelMeasurer
      ? layout.nodes
          .filter((n) => sankeyLabelSide(layout, n) === "above" || n.height >= 12)
          .map((n): [LaidOutNode, number] => [n, measure(null, n)])
      : this.nodeLabels.map(([text, node]): [LaidOutNode, number] => [node, measure(text, node)]);
    const room = roomOf(view, layout, viewMeasuredNodes, reference, referenceRoom);
    return { room, referenceRoom };
  }

  /** After a resize: a new window size whose scale changes the names' room lays
   *  out again; a side list or the filters opening only refits the names, so no
   *  node moves within the drawing. */
  private refitCanvas(): void {
    // an empty result has no drawing to refit; its box follows the canvas's width in place.
    if (this.currentView && this.currentView.nodes.length === 0) {
      this.refitEmptyBox();
      return;
    }
    const scale = this.labelScale();
    // a dialog dragged wider or narrower (the window unchanged) lays the drawing out again at its new size, as a
    // new window size does, so the next filter click does not change the box.
    const width = this.canvasWrapEl?.getBoundingClientRect().width ?? 0, measured = this.labelRoomWidth ?? 0;
    const reshaped = this.windowKey() !== this.labelRoomWindow || Math.abs(width - measured) > 0.02 * measured;
    const resized = !this.labelRoomScale || (reshaped && Math.abs((scale ?? 0) - this.labelRoomScale) > 0.02 * this.labelRoomScale);
    if (scale && this.currentView && resized) this.renderCanvas(this.currentView);
    else this.fitNodeLabels();
  }

  /** Fits each node label to the room it owns, at a size that reads as LABEL_PX,
   *  with a halo of the card's ground so it reads over anything behind it. */
  private fitNodeLabels(): void {
    const layout = this.currentLayout;
    if (!layout) return;
    const scale = this.labelScale() ?? 0;
    const font = scale > 0 ? LABEL_PX / scale : LABEL_PX;
    const measureCtx = this.ensureMeasureCtx();
    const family = measureCtx ? this.resolveInterfaceFontFamily() : "";
    const size = scale > 0 ? HEAD_PX / scale : HEAD_PX;
    if (measureCtx) measureCtx.font = `${size}px ${family}`;
    // The column heads read at 11 px, their baseline in the head row.
    for (const [head, col] of this.columnHeadEls ?? []) {
      head.style.fontSize = `${size}px`;
      head.setAttribute("y", String(SANKEY_PAD / 2 + size));
      // Whole inside the drawing, also where short names leave less room than the word needs.
      const headWidth = measureCtx
        ? measureCtx.measureText(head.textContent ?? "").width
        : (head.getComputedTextLength?.() ?? 0);
      const x = sankeyHeadX(layout, col, headWidth);
      if (x !== null) head.setAttribute("x", String(x));
    }
    const widthMemo = measureCtx ? new Map<string, number>() : null;
    if (measureCtx) measureCtx.font = `${font}px ${family}`;
    const measureText = measureCtx
      ? (value: string): number => {
          let w = widthMemo!.get(value);
          if (w === undefined) {
            w = measureCtx.measureText(value).width;
            widthMemo!.set(value, w);
          }
          return w;
        }
      : null;

    for (const [text, node] of this.nodeLabels) {
      let box = sankeyLabelBox(layout, node, font);
      tightNames.delete(text);
      if (!box) {
        // The drawing can come out smaller than it was laid out for (a height limit), which leaves a gap a few
        // units short of a name's full room: the name is drawn there while it stays clear of everything.
        box = sankeyLabelBox(layout, node, font, true);
        if (box) tightNames.add(text);
      }
      const room = box ? box.x1 - box.x0 : 0;
      const name = labelForNode(node);
      const above = sankeyLabelSide(layout, node) === "above";
      text.style.fontSize = `${font}px`;
      text.style.strokeWidth = `${HALO_PX / (scale || 1)}px`;
      const baseX = box ? (box.x0 + box.x1) / 2 - node.x : node.width / 2;
      if (above) text.setAttribute("x", String(baseX));
      const tall = above ? !!box && box.y1 - box.y0 >= 2.2 * font - 0.01 : node.height >= 2.4 * font;

      if (measureText) {
        const single = fitTextOffscreen(name, room, font, measureText);
        if (single === name) {
          text.textContent = name;
          text.classList.remove("is-pointer-target");
          if (above) {
            text.setAttribute("y", String(box ? box.y1 - font / 2 - node.y : -LABEL_GAP));
            if (box) {
              const w = measureText(name);
              const cx = node.x + node.width / 2;
              const at = w > 0 && w <= room ? Math.min(Math.max(cx, box.x0 + w / 2), box.x1 - w / 2) : (box.x0 + box.x1) / 2;
              text.setAttribute("x", String(at - node.x));
            }
          }
          continue;
        }
        const multi = tall ? fitLinesOffscreen(name, room, measureText) : null;
        if (multi) {
          text.textContent = "";
          const xAttr = above ? String(baseX) : (text.getAttribute("x") ?? "0");
          const spans: SVGTSpanElement[] = [];
          multi.lines.forEach((line, i) => {
            const span = text.appendChild(document.createElementNS(SVG_NS, "tspan"));
            span.setAttribute("x", xAttr);
            span.setAttribute("dy", i ? "1.2em" : "-0.6em");
            span.textContent = line;
            spans.push(span);
          });
          text.classList.remove("is-pointer-target");
          if (above) {
            text.setAttribute("y", String(box ? (box.y0 + box.y1) / 2 - node.y : -LABEL_GAP));
            if (box) {
              const cx = node.x + node.width / 2;
              const at = multi.width > 0 && multi.width <= room
                ? Math.min(Math.max(cx, box.x0 + multi.width / 2), box.x1 - multi.width / 2)
                : (box.x0 + box.x1) / 2;
              const relX = String(at - node.x);
              text.setAttribute("x", relX);
              for (const span of spans) span.setAttribute("x", relX);
            }
          }
          continue;
        }
        text.textContent = single;
        text.classList.add("is-pointer-target");
        if (above) {
          text.setAttribute("y", String(box ? box.y1 - font / 2 - node.y : -LABEL_GAP));
          if (box) {
            const w = single ? measureText(single) : 0;
            const cx = node.x + node.width / 2;
            const at = w > 0 && w <= room ? Math.min(Math.max(cx, box.x0 + w / 2), box.x1 - w / 2) : (box.x0 + box.x1) / 2;
            text.setAttribute("x", String(at - node.x));
          }
        }
        continue;
      }

      fitSvgText(text, name, room, font);
      // A long name shows whole on two lines, broken at a space or hyphen, where its
      // room is two lines tall (a tall side node, a middle gap kept for two lines); a
      // name still cut takes the pointer, so hovering it shows the node's detail.
      const whole = text.textContent === name || (tall && fitSvgLines(text, name, room));
      text.classList.toggle("is-pointer-target", !whole);
      // A middle name: two lines in the middle of its room, one line just above its node.
      if (above) text.setAttribute("y", String(box ? (text.querySelector("tspan") ? (box.y0 + box.y1) / 2 : box.y1 - font / 2) - node.y : -LABEL_GAP));
      // It stands centred on its node, moved only as far as keeps it inside its clear room.
      if (above && box) {
        const lines = Array.from(text.querySelectorAll("tspan"));
        const w = Math.max(...(lines.length ? lines : [text]).map((t) => t.getComputedTextLength?.() ?? NaN));
        const cx = node.x + node.width / 2;
        const at = w > 0 && w <= room ? Math.min(Math.max(cx, box.x0 + w / 2), box.x1 - w / 2) : (box.x0 + box.x1) / 2;
        for (const t of [text, ...lines]) t.setAttribute("x", String(at - node.x));
      }
    }
  }

  /**
   * Export the currently-rendered SVG as a
   * PNG into the vault. No new dependencies — the standard pipeline is:
   *
   *   1. Find the current `<svg>` element under the canvas wrap.
   *   2. Serialize it via `XMLSerializer` → SVG Blob.
   *   3. Blob URL → `Image` → `<canvas>` → `canvas.toBlob("image/png")`.
   *   4. `vault.adapter.writeBinary(path, blob.arrayBuffer())`.
   *
   * Path: `<rootArtifactName | "All ops">-sankey.png`, written into the
   * active file's parent folder (or vault root if no file is active). The
   * chip enters `is-loading` + `aria-busy` during the async chain and is
   * restored on settle (success or failure).
   */
  private async exportCurrentViewAsPng(
    chipEl: HTMLButtonElement,
    chipIconEl: HTMLElement | null,
  ): Promise<void> {
    if (!this.canvasWrapEl) return;
    const svg = this.canvasWrapEl.querySelector<SVGSVGElement>("svg.molbio-sankey-svg");
    if (!svg) {
      notify.warn("No Sankey view to export yet.");
      return;
    }
    if (!this.currentView || this.currentView.nodes.length === 0) {
      notify.warn("Sankey is empty — nothing to export.");
      return;
    }

    // is-loading + aria-busy: mirrors Connections Center export chip.
    chipEl.disabled = true;
    chipEl.classList.add("is-loading");
    chipEl.setAttribute("aria-busy", "true");
    if (chipIconEl) setIcon(chipIconEl, "loader-2");

    let svgUrl: string | null = null;
    try {
      // Determine canvas dimensions from the SVG. viewBox is the source of
      // truth (the engine sets it from layout.width × layout.height); fall
      // back to bounding rect for the rare case viewBox is empty.
      const viewBox = svg.viewBox.baseVal;
      let width = viewBox.width;
      let height = viewBox.height;
      if (!width || !height) {
        const rect = svg.getBoundingClientRect();
        width = rect.width || NATURAL_CANVAS_WIDTH;
        height = rect.height || NATURAL_CANVAS_HEIGHT;
      }
      // Retina scale for legibility — same factor as the digest gel
      // exporter ships with.
      const scale = 2;
      const canvasWidth = Math.max(1, Math.round(width * scale));
      const canvasHeight = Math.max(1, Math.round(height * scale));

      // Clone + inline computed styles via the shared
      // helper so the exported PNG renders correctly when the SVG is read
      // outside the plugin's CSS cascade (label `paint-order: stroke fill`
      // halo, opacity, dasharray, etc.). Default to a white background +
      // portable font sanitization — Sankey PNGs are commonly shared with
      // collaborators on different themes/OSes.
      const clonedSvg = svg.cloneNode(true) as SVGSVGElement;
      const ground = "white";
      inlineSvgComputedStyles(svg, clonedSvg, {
        background: ground,
        portableFonts: true,
      });
      // The figure names every node: a name the screen leaves out for lack of a clear spot, or
      // fits into a tight gap, is drawn whole at its place (above a middle node, beside a side one).
      const forced = svg.ownerDocument.defaultView?.matchMedia?.("(forced-colors: active)").matches ?? false;
      const live = Array.from(svg.querySelectorAll<SVGTextElement>("text.molbio-sankey-node-label"));
      clonedSvg.querySelectorAll<SVGTextElement>("text.molbio-sankey-node-label").forEach((t, i) => {
        const node = this.nodeLabels.find(([text]) => text === live[i])?.[1];
        if (node && tightNames.has(live[i])) {
          t.textContent = "";
          t.setAttribute("x", String(node.width / 2));
        }
        if (node && !t.textContent) {
          t.textContent = labelForNode(node);
          const layout = this.currentLayout;
          if (layout && sankeyLabelSide(layout, node) === "above") t.setAttribute("y", String(-LABEL_GAP - (parseFloat(t.style.fontSize) || LABEL_PX) / 2));
        }
      });
      // Compare paints in the same format so a computed rgb() matches the theme's hex value.
      const paint = svg.ownerDocument.createElement("span").style;
      const activeText = resolveCssVarColor("--text-normal");
      if (activeText !== COLOR_VAR_FALLBACK) paint.color = activeText;
      const themeText = paint.color;
      clonedSvg.querySelectorAll<SVGElement>("text, [stroke], [style]").forEach((el) => {
        if (el.localName === "text") {
          el.setAttribute("fill", SANKEY_PNG_TEXT);
          el.style.removeProperty("fill");
        }
        const stroke = el.style.getPropertyValue("stroke") || el.getAttribute("stroke") || "";
        paint.color = "";
        paint.color = stroke;
        if (stroke === "var(--text-normal)" || (themeText && paint.color === themeText)) {
          el.setAttribute("stroke", SANKEY_PNG_TEXT);
          el.style.removeProperty("stroke");
        } else if (el.matches("text.molbio-sankey-node-label")) {
          el.style.setProperty("stroke", forced ? "none" : ground);
        }
      });

      const xml = new XMLSerializer().serializeToString(clonedSvg);
      const xmlPrefixed = xml.startsWith("<?xml")
        ? xml
        : `<?xml version="1.0" encoding="UTF-8"?>${xml}`;
      const svgBlob = new Blob([xmlPrefixed], { type: "image/svg+xml;charset=utf-8" });
      svgUrl = URL.createObjectURL(svgBlob);

      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          try {
            const canvas = document.createElement("canvas");
            canvas.width = canvasWidth;
            canvas.height = canvasHeight;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
              reject(new Error("Canvas 2D context unavailable in this Obsidian build."));
              return;
            }
            ctx.drawImage(img, 0, 0, canvasWidth, canvasHeight);
            canvas.toBlob((blob) => {
              if (!blob) reject(new Error("canvas.toBlob returned null"));
              else resolve(blob);
            }, "image/png");
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        };
        img.onerror = () => reject(new Error("Could not rasterize the Sankey SVG."));
        img.src = svgUrl!;
      });

      // Choose a target path. Prefer the active file's folder so the PNG
      // sits next to its lineage; fall back to vault root.
      const active = this.app.workspace.getActiveFile();
      const folder = active?.parent && active.parent.path !== "/" ? active.parent.path : "";
      const baseName = this.rootArtifactId
        ? sankeyExportBaseName(this.rootArtifactId)
        : "All ops";
      const safeBase = baseName.replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").trim() || "Sankey";
      const desired = folder ? `${folder}/${safeBase}-sankey.png` : `${safeBase}-sankey.png`;
      // Find a fresh slot via `findUnusedVaultPath` (a prior `-sankey.png` export is
      // never overwritten) and create through the vault so the file is indexed and
      // surfaced via `notify.createdNote`.
      const path = findUnusedVaultPath(this.app, desired);
      const buf = await pngBlob.arrayBuffer();
      await this.app.vault.createBinary(path, buf);
      const displayName = path.split("/").pop() ?? path;
      // Surface "(renamed from X-sankey.png)" when the export collided
      // with a prior sankey PNG so the user understands why the file got the
      // `-2` suffix instead of overwriting their last export.
      const requestedName = desired.split("/").pop() ?? desired;
      notify.createdNote(displayName, path, requestedName);
    } catch (err) {
      notify.error("Sankey PNG export", err);
    } finally {
      if (svgUrl) URL.revokeObjectURL(svgUrl);
      chipEl.disabled = false;
      chipEl.classList.remove("is-loading");
      chipEl.removeAttribute("aria-busy");
      if (chipIconEl) setIcon(chipIconEl, "image-down");
      // Re-evaluate disabled state in case the view changed during export.
      if (this.currentView && this.exportBtnEl) {
        const exportable = this.currentView.nodes.length > 0;
        this.exportBtnEl.disabled = !exportable;
        this.exportBtnEl.toggleAttribute("aria-disabled", !exportable);
      }
    }
  }

  private renderEmptyState(wrap: HTMLElement, filtered: boolean, drawingHeight = 0): void {
    const empty = wrap.createDiv({ cls: "molbio-modal-empty-state molbio-sankey-empty" });
    // A filter that matches nothing keeps the drawing's box, so the dialog does not move.
    if (filtered && drawingHeight > 0) {
      empty.classList.add("is-held");
      empty.style.aspectRatio = `${NATURAL_CANVAS_WIDTH} / ${drawingHeight}`;
    }
    const iconHost = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconHost, "git-branch");
    empty.createEl("h3", {
      cls: "molbio-modal-empty-state-title",
      text: filtered
        ? "No operations match the current filters"
        : "No operation events found",
    });
    const desc = empty.createEl("p", { cls: "molbio-modal-empty-state-desc" });
    if (filtered) {
      desc.setText(
        "Widen the date range, lower Min flow, or turn kinds back on to see more events.",
      );
      const action = empty.createDiv({ cls: "molbio-sankey-empty-actions" });
      // "Loosen filters" halves min-flow + drops kind
      // filters but preserves the date range. Useful when users have a
      // specific time window in mind and only want to soften threshold/kind
      // narrowing. "Reset all" still nukes everything for users who want a
      // clean slate.
      const loosen = action.createEl("button", {
        text: "Loosen filters",
        cls: "molbio-sankey-empty-btn",
        attr: { type: "button" },
      });
      loosen.addEventListener("click", () => this.loosenFilters());
      const widen = action.createEl("button", {
        text: "Reset all",
        cls: "molbio-sankey-empty-btn",
        attr: { type: "button" },
      });
      widen.addEventListener("click", () => this.resetState());
    } else {
      desc.setText(
        "Flows come from activity, import notes, and operation reports. Run or import an operation to add one.",
      );
    }
  }

  private buildSvg(layout: SankeyLayout): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "molbio-sankey-svg");
    svg.setAttribute("viewBox", `0 0 ${layout.width.toFixed(2)} ${layout.height.toFixed(2)}`);
    // `xMidYMid meet` centers the diagram in the available box and scales
    // uniformly to fit. Combined with `width="100%"` below, this is what makes the
    // Sankey fit-to-width at default modal size + scale gracefully on user resize
    // without overflowing the modal frame.
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("role", "application");
    // SVG nodes are named through referenced <desc> elements: an SVG
    // aria-label crashes Obsidian's hover tooltip ("isShown is not a function").
    setSvgAccessibleLabel(
      svg,
      `Operation Sankey diagram with ${layout.nodes.length} node${layout.nodes.length === 1 ? "" : "s"} and ${layout.links.length} link${layout.links.length === 1 ? "" : "s"}`,
      svg,
    );
    const diagramDescription = `Operation Sankey (${layout.nodes.length} nodes / ${layout.links.length} links)`;
    svg.setAttribute("aria-description", diagramDescription);
    svg.setAttribute("data-full-text", diagramDescription);
    // `width="100%"` lets the SVG fill its canvas-wrap container
    // rather than fixing a pixel width that overflows the modal frame at
    // default size. Height is left to CSS (the `.molbio-sankey-svg` rule sets
    // `height: 100%`) — the viewBox + preserveAspectRatio="meet" pair
    // preserve the diagram's natural aspect ratio inside that box.
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");

    // PNG export serializes this SVG into a standalone file —
    // CSS rules in the modal `<style>` block don't follow along. Resolve
    // `--text-normal` (labels) and `--background-primary` (rect stroke) on
    // the host body NOW so the serialized SVG keeps the right theme. We
    // capture both for use as `setAttribute` values below; `currentColor`
    // fallback keeps the in-modal display correct if resolution misses.
    const labelFill = resolveCssVarColor("--text-normal");
    const rectStroke = resolveCssVarColor("--background-primary");

    // Links group (drawn first so nodes draw on top).
    const linkGroup = document.createElementNS(SVG_NS, "g");
    linkGroup.setAttribute("class", "molbio-sankey-links");
    const kindColors = new Map<string, string>();
    const defs = document.createElementNS(SVG_NS, "defs");
    const lastCol = Math.max(1, layout.columnX.length - 1);
    const columnOf = new Map(layout.nodes.map((n) => [n.id, Math.max(0, Math.min(lastCol, n.column ?? 0))]));
    const fade = (col: number): number => BAND_OPACITY_FIRST + (BAND_OPACITY_LAST - BAND_OPACITY_FIRST) * (col / lastCol);
    for (const link of layout.links) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("class", "molbio-sankey-link");
      // A filled band from the source slice to the target slice: a wide stroke along one
      // curve flares past its ends where the flow turns steeply, into the gaps the names use.
      path.setAttribute("d", sankeyBandPath(link));
      // the band's colour fades along the flow (opacity falls from column to column), so it reads as a stream
      // that runs left to right, not as a bar. The gradient belongs to the drawing, so the exported figure has it too.
      const colour = colorForKind(link.kind ?? "other", kindColors);
      const gradient = document.createElementNS(SVG_NS, "linearGradient");
      const gradientId = `molbio-sankey-fade-${++sankeyGradientSequence}`;
      gradient.setAttribute("id", gradientId);
      for (const [attr, v] of [["x1", "0"], ["y1", "0"], ["x2", "1"], ["y2", "0"]] as const) gradient.setAttribute(attr, v);
      for (const [offset, col] of [["0", columnOf.get(link.source) ?? 0], ["1", columnOf.get(link.target) ?? lastCol]] as const) {
        const stop = document.createElementNS(SVG_NS, "stop");
        stop.setAttribute("offset", offset);
        stop.setAttribute("stop-color", colour);
        stop.setAttribute("stop-opacity", fade(col).toFixed(3));
        gradient.appendChild(stop);
      }
      defs.appendChild(gradient);
      path.setAttribute("fill", `url(#${gradientId})`);
      path.setAttribute("tabindex", "0");
      path.setAttribute("role", "button");
      path.setAttribute("data-key", `${link.source}\u2192${link.target}`);
      const linkDescription =
        `Link ${labelForNodeId(link.source)} → ${labelForNodeId(link.target)}, ${link.value} event${link.value === 1 ? "" : "s"}`
        + `${link.kind ? ", kind " + link.kind : ""}`;
      setSvgAccessibleLabel(path, linkDescription, svg);
      path.setAttribute("aria-description", linkDescription);
      path.setAttribute("data-full-text", linkDescription);
      path.addEventListener("mouseenter", () => this.showLinkDetail(link));
      path.addEventListener("focus", () => { if (!this.quietFocus) this.showLinkDetail(link); });
      path.addEventListener("click", () => this.showLinkDetail(link));
      path.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.showLinkDetail(link);
        }
      });
      linkGroup.appendChild(path);
    }
    svg.appendChild(defs);
    svg.appendChild(linkGroup);

    // Nodes group.
    const nodeGroup = document.createElementNS(SVG_NS, "g");
    nodeGroup.setAttribute("class", "molbio-sankey-nodes");
    const roleColors = new Map<string, string>();
    this.nodeLabels = [];
    const columnWords = sankeyColumnHeads({ nodes: layout.nodes, columnCount: layout.columnX.length });
    const growth = sankeyBlockGrowth(layout);
    for (const node of layout.nodes) {
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", `molbio-sankey-node molbio-sankey-node--${node.role}`);
      g.setAttribute("transform", `translate(${node.x.toFixed(2)} ${node.y.toFixed(2)})`);
      g.setAttribute("tabindex", "0");
      g.setAttribute("role", "button");
      g.setAttribute("data-key", node.id);
      // every node says its numbered column, with the head's word where its column has one (the heads
      // are hidden from screen readers): "input pUC19, Source column 1 of 3, 1 event".
      const lastColumn = layout.columnX.length - 1;
      const col = Math.max(0, Math.min(lastColumn, node.column ?? 0));
      const word = node.role === "operation" ? "" : columnWords[col] ?? "";
      const nodeDescription =
        `${node.role} ${labelForNode(node)}`
        + `${lastColumn > 0 ? `, ${word ? word + " column" : "column"} ${col + 1} of ${lastColumn + 1}` : ""}`
        + `${node.events ? ", " + node.events + " event" + (node.events === 1 ? "" : "s") : ""}`;
      setSvgAccessibleLabel(g, nodeDescription, svg);
      g.setAttribute("aria-description", nodeDescription);
      g.setAttribute("data-full-text", nodeDescription);

      const grow = growth.get(node.id) ?? { top: NODE_GROW_Y, bottom: NODE_GROW_Y, ringTop: NODE_GROW_Y + 3, ringBottom: NODE_GROW_Y + 3 };
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(-NODE_GROW_X));
      rect.setAttribute("y", String(-grow.top));
      rect.setAttribute("width", String(node.width + 2 * NODE_GROW_X));
      rect.setAttribute("height", String(node.height + grow.top + grow.bottom));
      rect.setAttribute("fill", colorForRole(node.role, roleColors));
      // Bake the rect stroke so PNG export keeps the
      // theme-aware divider between node fill and background. The
      // matching CSS rule still wins for live interaction (it can
      // change on hover/focus) but the attribute survives export.
      rect.setAttribute("stroke", rectStroke);
      rect.setAttribute("stroke-width", "0.5");
      rect.setAttribute("class", "molbio-sankey-node-rect");
      rect.setAttribute("rx", "3");
      rect.setAttribute("ry", "3");
      g.appendChild(rect);
      // The selected mark: a ring just outside the node, drawn only while its detail shows (CSS).
      const ring = document.createElementNS(SVG_NS, "rect");
      ring.setAttribute("class", "molbio-sankey-node-ring");
      for (const [k, v] of [["x", -NODE_GROW_X - 3], ["y", -grow.ringTop], ["width", node.width + 2 * NODE_GROW_X + 6], ["height", node.height + grow.ringTop + grow.ringBottom], ["rx", 6]] as const) ring.setAttribute(k, String(v));
      ring.setAttribute("fill", "none");
      g.appendChild(ring);

      // The node's name: outside the flow beside a side column's node, tall enough
      // (height >= 12) to keep names apart; above a middle node, in the gap.
      // fitNodeLabels fits it.
      const side = sankeyLabelSide(layout, node);
      if (side === "above" || node.height >= 12) {
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("class", "molbio-sankey-node-label");
        text.setAttribute("x", String(side === "left" ? -LABEL_GAP : side === "right" ? node.width + LABEL_GAP : node.width / 2));
        text.setAttribute("y", String(side === "above" ? -LABEL_GAP : node.height / 2));
        if (side !== "right") text.setAttribute("text-anchor", side === "left" ? "end" : "middle");
        text.setAttribute("dominant-baseline", "central");
        // Keep the live label's paint explicit for copies outside the modal's CSS.
        text.setAttribute("fill", labelFill);
        text.textContent = labelForNode(node);
        g.appendChild(text);
        this.nodeLabels.push([text, node]);
      }

      g.addEventListener("mouseenter", () => this.showNodeDetail(node));
      g.addEventListener("focus", () => { if (!this.quietFocus) this.showNodeDetail(node); });
      g.addEventListener("click", () => this.showNodeDetail(node));
      g.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.showNodeDetail(node);
        }
      });
      nodeGroup.appendChild(g);
    }
    svg.appendChild(nodeGroup);

    // A quiet head over each column says what it holds, left to right.
    const heads = sankeyColumnHeads({ nodes: layout.nodes, columnCount: layout.columnX.length });
    this.columnHeadEls = [];
    if (heads.some(Boolean)) {
      const headGroup = document.createElementNS(SVG_NS, "g");
      headGroup.setAttribute("class", "molbio-sankey-column-heads");
      headGroup.setAttribute("aria-hidden", "true");
      heads.forEach((word, col) => {
        const x = sankeyHeadX(layout, col);
        if (!word || x === null) return;
        // Centred over the column's node blocks (sankeyHeadX).
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("class", "molbio-sankey-column-head");
        text.setAttribute("x", String(x));
        text.setAttribute("y", String(SANKEY_PAD / 2 + HEAD_PX));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("fill", resolveCssVarColor("--text-muted") || labelFill);
        text.textContent = word;
        headGroup.appendChild(text);
        this.columnHeadEls.push([text, col]);
      });
      svg.appendChild(headGroup);
    }

    return svg;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Detail panel
  // ──────────────────────────────────────────────────────────────────────

  /** How a name in the detail opens its note, or null where the name is not a note in the vault. */
  private noteOpener(note: string): (() => void) | null {
    const file = this.app?.vault?.getAbstractFileByPath?.(note);
    if (!(file instanceof TFile)) return null;
    return () => {
      void this.app.workspace.openLinkText(note, "", false);
      this.close();
    };
  }

  private showNodeDetail(node: LaidOutNode | SankeyNode, quiet = false): void {
    if (!this.detailEl || !this.detailContentEl) return;
    this.detailShown = { node: node.id };
    const inView = this.eventFilter();
    const titleEl = this.detailEl.querySelector<HTMLElement>(".molbio-sankey-detail-title");
    if (titleEl) titleEl.setText(labelForNode(node));
    const c = this.detailContentEl;
    c.empty();
    const meta = c.createDiv({ cls: "molbio-sankey-detail-meta" });
    // Read-only facts are badges; the role's dot is its colour in the drawing.
    meta.createSpan({ text: kindWord(node.role), cls: `molbio-badge molbio-sankey-detail-role molbio-sankey-detail-role--${node.role}` });
    // Where the node stands is the column head over it; no "Column n of m" badge.

    if (node.role === "operation") {
      const ops = c.createDiv({ cls: "molbio-sankey-detail-block" });
      ops.createDiv({
        cls: "molbio-sankey-detail-block-title",
        text: `${node.events ?? 0} event${(node.events ?? 0) === 1 ? "" : "s"}`,
      });
      const matching = this.events.filter((e) => inView(e) && eventMatchesOpNode(this.currentView, node.id, e));
      const ul = ops.createEl("ul", { cls: "molbio-sankey-detail-events" });
      for (const ev of matching.slice(0, 25)) renderEventRow(ul, ev, (note) => this.noteOpener(note));
      if (matching.length > 25) {
        ops.createDiv({ cls: "molbio-sankey-detail-overflow", text: `… and ${matching.length - 25} more` });
      }
    } else {
      // Artifact — show events involving it.
      const artifactId = stripArtPrefix(node.id);
      const block = c.createDiv({ cls: "molbio-sankey-detail-block" });
      const inEvents = this.events.filter((e) => inView(e) && listsArtifact(e.outputs, artifactId));
      const outEvents = this.events.filter((e) => inView(e) && listsArtifact(e.inputs, artifactId));
      block.createDiv({
        cls: "molbio-sankey-detail-block-title",
        text: `${inEvents.length} produced · ${outEvents.length} consumed`,
      });
      if (inEvents.length > 0) {
        block.createEl("h5", { text: "Produced by", cls: "molbio-sankey-detail-section-title" });
        const ul = block.createEl("ul", { cls: "molbio-sankey-detail-events" });
        for (const ev of inEvents.slice(0, 10)) {
          ul.createEl("li", {
            text: `${shortDate(ev.timestamp, ev.dateOnly)} — ${ev.operation}`,
          });
        }
      }
      if (outEvents.length > 0) {
        block.createEl("h5", { text: "Consumed by", cls: "molbio-sankey-detail-section-title" });
        const ul = block.createEl("ul", { cls: "molbio-sankey-detail-events" });
        for (const ev of outEvents.slice(0, 10)) {
          ul.createEl("li", {
            text: `${shortDate(ev.timestamp, ev.dateOnly)} — ${ev.operation}`,
          });
        }
      }

      // If this artifact id is a vault path, offer to open the note.
      const file = this.app.vault.getAbstractFileByPath(artifactId);
      if (file instanceof TFile) {
        const open = c.createEl("button", {
          text: "Open note",
          cls: "molbio-sankey-detail-open-btn",
          attr: { type: "button" },
        });
        open.addEventListener("click", () => {
          void this.app.workspace.openLinkText(artifactId, "", false);
          this.close();
        });
      }
    }
    this.markDetail();
    if (!quiet) this.bringDetailIntoView();
  }

  /** The node whose detail shows is marked, in the drawing and in the Nodes list; a band's detail or none marks no node. */
  private markDetail(): void {
    const id = this.detailShown?.node ?? null;
    this.canvasWrapEl?.querySelectorAll(".molbio-sankey-node").forEach((g) => g.classList.toggle("is-detail", g.getAttribute("data-key") === id));
    this.listItemsEl?.querySelectorAll<HTMLElement>(".molbio-sankey-list-item[data-node-id]").forEach((li) => {
      const on = li.dataset.nodeId === id;
      li.classList.toggle("is-detail", on);
      li.setAttribute("aria-selected", String(on));
    });
  }

  /** Keeps an event the drawing's date and kind filters keep, tested as the engine
   *  tests them; with no date filter an event counts as it did before the filters. */
  private eventFilter(): (e: SankeyEvent) => boolean {
    const { fromDate, toDate, kinds } = this.filterOptions();
    const allow = kinds ? new Set(kinds.map((k) => k.trim())) : null;
    const from = fromDate?.getTime() ?? -Infinity, to = toDate?.getTime() ?? Infinity;
    return (e) => {
      if (allow && !allow.has((e.kind ?? "").trim())) return false;
      if (!fromDate && !toDate) return true;
      return eventMatchesDateRange(e, from, to);
    };
  }

  private showLinkDetail(link: LaidOutLink | SankeyLink, quiet = false): void {
    if (!this.detailEl || !this.detailContentEl) return;
    this.detailShown = { link: `${link.source}\u2192${link.target}` };
    this.markDetail();
    const inView = this.eventFilter();
    const titleEl = this.detailEl.querySelector<HTMLElement>(".molbio-sankey-detail-title");
    if (titleEl) titleEl.setText(`${labelForNodeId(link.source)} → ${labelForNodeId(link.target)}`);
    const c = this.detailContentEl;
    c.empty();
    // The count is the block title's, over the same filtered events as the list.
    const meta = c.createDiv({ cls: "molbio-sankey-detail-meta" });
    if (link.kind) {
      meta.createSpan({ text: kindWord(link.kind), cls: "molbio-badge molbio-sankey-detail-kind" });
    }
    // Find matching events. The link is either input → op or op → output;
    // we filter by whichever side is the operation.
    const sourceLabel = labelForNodeId(link.source);
    const targetLabel = labelForNodeId(link.target);
    const isOpSource = link.source.startsWith("op:");
    const opNodeId = isOpSource ? link.source : link.target;
    const artifactId = isOpSource ? stripArtPrefix(link.target) : stripArtPrefix(link.source);
    const matching = this.events.filter((e) => {
      if (!inView(e) || !eventMatchesOpNode(this.currentView, opNodeId, e)) return false;
      return listsArtifact(isOpSource ? e.outputs : e.inputs, artifactId);
    });
    const block = c.createDiv({ cls: "molbio-sankey-detail-block" });
    block.createDiv({
      cls: "molbio-sankey-detail-block-title",
      text: `${matching.length} event${matching.length === 1 ? "" : "s"}: ${sourceLabel} → ${targetLabel}`,
    });
    const ul = block.createEl("ul", { cls: "molbio-sankey-detail-events" });
    for (const ev of matching.slice(0, 25)) renderEventRow(ul, ev, (note) => this.noteOpener(note));
    if (matching.length > 25) {
      block.createDiv({ cls: "molbio-sankey-detail-overflow", text: `… and ${matching.length - 25} more` });
    }
    if (!quiet) this.bringDetailIntoView();
  }

  /**
   * bring the detail panel into the visible viewport when
   * the user clicks a far-off node/link. The panel uses `position: sticky`,
   * which pins it within its grid cell, but if the modal is scrolled such
   * that the panel's grid cell is offscreen, sticky degrades to flow-position
   * and the freshly-populated detail lands above (or below) the fold.
   * Calling scrollIntoView with `block: "nearest"` is a no-op when already
   * visible and a single ease-in shift when not.
   */
  private bringDetailIntoView(): void {
    const panel = this.detailEl;
    if (!panel || typeof panel.scrollIntoView !== "function") return;
    // The panel sits beside the drawing and fills its row: with its heading inside the box that scrolls
    // (the dialog's content, under the pinned header), a click scrolls nothing.
    const view = panel.ownerDocument.defaultView;
    let box = panel.parentElement;
    while (box && !/^(auto|scroll)$/.test(view?.getComputedStyle(box).overflowY ?? "")) box = box.parentElement;
    const frame = box?.getBoundingClientRect();
    const heading = (panel.querySelector(".molbio-sankey-detail-title") ?? panel).getBoundingClientRect();
    if (frame && heading.top >= frame.top && heading.bottom <= frame.bottom) return;
    panel.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }

  private resetDetailPanel(): void {
    this.detailShown = null;
    this.markDetail();
    if (!this.detailEl || !this.detailContentEl) return;
    const titleEl = this.detailEl.querySelector<HTMLElement>(".molbio-sankey-detail-title");
    // Keep reset placeholder in sync with the
    // initial-render copy.
    if (titleEl) titleEl.setText("Hover any node or link");
    this.detailContentEl.empty();
    const placeholder = this.detailContentEl.createDiv({
      cls: "molbio-sankey-detail-placeholder",
    });
    const iconHost = placeholder.createSpan({ cls: "molbio-sankey-detail-placeholder-icon" });
    setIcon(iconHost, "mouse-pointer-click");
    // The title above already reads "Hover any node or link".
    placeholder.createDiv({
      cls: "molbio-sankey-detail-empty-sub",
      text: "Its events list here; a note's detail can open the note.",
    });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Kind chips
  // ──────────────────────────────────────────────────────────────────────

  private refreshKindChips(): void {
    if (!this.kindChipsEl) return;
    this.kindChipsEl.empty();
    if (this.allKinds.length === 0) {
      this.kindChipsEl.createSpan({
        text: "no kinds yet",
        cls: "molbio-sankey-chips-empty",
      });
      return;
    }
    // "other" names the steps it groups (those with no kind of their own).
    const others = uniqueSorted(this.events.filter((e) => (e.kind ?? "other") === "other").map((e) => operationLabel(e.operation)));
    for (const kind of this.allKinds) {
      const chip = this.kindChipsEl.createEl("button", {
        cls: "molbio-sankey-chip",
        attr: {
          type: "button",
          "data-kind": kind,
          "aria-pressed": this.isKindActive(kind) ? "true" : "false",
        },
      });
      const swatch = chip.createSpan({ cls: "molbio-sankey-chip-swatch" });
      swatch.style.backgroundColor = colorForKind(kind);
      const named = kind === "other" && others.length > 0;
      // One kind in the group: the chip is that kind; several: "Other (3 kinds)".
      // A kind reads as a name ("Analysis"), not as its raw key.
      chip.createSpan({ text: kindWord(named ? (others.length === 1 ? others[0] : `Other (${others.length} kinds)`) : kind), cls: "molbio-sankey-chip-label" });
      if (named) chip.setAttribute("aria-label", `Kind other: ${others.join(", ")}`);
      chip.toggleClass("is-active", this.isKindActive(kind));
      chip.addEventListener("click", () => {
        if (this.kindFilter.size === 0) {
          this.kindFilter.add(kind);
        } else if (this.kindFilter.has(kind)) {
          this.kindFilter.delete(kind);
        } else {
          this.kindFilter.add(kind);
        }
        this.refreshKindChips();
        this.refreshAll();
      });
    }
  }

  private isKindActive(kind: string): boolean {
    return this.kindFilter.size === 0 || this.kindFilter.has(kind);
  }

  private refreshRootSelect(): void {
    const select = this.rootSelectEl;
    if (!select) return;
    const previousValue = this.rootArtifactId;
    select.empty();
    select.createEl("option", { text: "(any)", attr: { value: "" } });
    // Active note first.
    const active = this.app.workspace.getActiveFile();
    const seenValues = new Set<string>([""]);
    if (active && this.allArtifactIds.includes(active.path)) {
      select.createEl("option", {
        text: `Active: ${active.basename}`,
        attr: { value: active.path },
      });
      seenValues.add(active.path);
    }
    for (const id of this.allArtifactIds.slice(0, ROOT_ARTIFACT_OPTIONS_LIMIT)) {
      if (seenValues.has(id)) continue;
      select.createEl("option", {
        text: shortLabel(id),
        attr: {
          value: id,
          "aria-description": id,
          "data-full-text": id,
        },
      });
      seenValues.add(id);
    }
    select.value = seenValues.has(previousValue) ? previousValue : "";
    this.rootArtifactId = select.value;
  }

  // ──────────────────────────────────────────────────────────────────────
  // List panel
  // ──────────────────────────────────────────────────────────────────────

  private toggleListPanel(): void {
    this.setListPanelOpen(!this.listPanelOpen);
  }

  private setListPanelOpen(open: boolean): void {
    this.listPanelOpen = open;
    if (this.listPanelEl) {
      this.listPanelEl.classList.toggle("is-collapsed", !open);
      this.listPanelEl.setAttribute("aria-hidden", String(!open));
      if (open) {
        this.listPanelEl.removeAttribute("inert");
      } else {
        this.listPanelEl.setAttribute("inert", "");
      }
    }
    if (this.listToggleBtnEl) {
      this.listToggleBtnEl.setAttribute("aria-expanded", String(open));
    }
    if (open) {
      this.refreshListItems();
      window.setTimeout(() => this.listSearchInputEl?.focus(), 0);
    }
  }

  /** A choice in the Nodes list shows its detail. Where the open list covers the detail (a
   *  narrow dialog), the list closes so the detail shows, and focus goes to the Nodes button. */
  private chooseListNode(node: SankeyNode): void {
    this.showNodeDetail(node);
    const detail = this.detailEl;
    if (!this.listPanelOpen || !detail || detail.ownerDocument.defaultView?.getComputedStyle(detail).visibility !== "hidden") return;
    this.setListPanelOpen(false);
    this.listToggleBtnEl?.focus();
  }

  private refreshListItems(): void {
    const ul = this.listItemsEl;
    if (!ul) return;
    ul.empty();
    if (!this.currentView) return;
    const q = this.listSearchQuery.trim().toLowerCase();
    const matching = this.currentView.nodes.filter((n) => {
      if (!q) return true;
      return (n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q) || labelForNode(n).toLowerCase().includes(q));
    });
    matching.sort((a, b) => {
      // Operation > output > input rough sort, then lex.
      const order: Record<string, number> = { operation: 0, output: 1, input: 2 };
      const oa = order[a.role] ?? 99;
      const ob = order[b.role] ?? 99;
      if (oa !== ob) return oa - ob;
      return labelForNode(a).localeCompare(labelForNode(b));
    });
    const roleColors = new Map<string, string>();
    for (const node of matching) {
      const li = ul.createEl("li", {
        cls: `molbio-sankey-list-item molbio-sankey-list-item--${node.role}`,
        attr: {
          role: "option",
          tabindex: "0",
          "data-node-id": node.id,
        },
      });
      const swatch = li.createSpan({ cls: "molbio-sankey-list-item-swatch" });
      swatch.style.backgroundColor = colorForRole(node.role, roleColors);
      li.createSpan({ text: labelForNode(node), cls: "molbio-sankey-list-item-label" });
      li.createSpan({
        text: `${node.role} · ${node.value}`,
        cls: "molbio-sankey-list-item-meta",
      });
      li.addEventListener("click", () => this.chooseListNode(node));
      li.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.chooseListNode(node);
        }
      });
    }
    if (matching.length === 0) {
      ul.createEl("li", {
        cls: "molbio-sankey-list-item molbio-sankey-list-item--empty",
        text: q ? "No matches." : "No nodes.",
      });
    }
    this.markDetail();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Shortcut footer
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Render the kbd-chip footer at the bottom of the modal body. Each shortcut wraps its glyph in a real
   * <kbd> element so themes that style kbd consistently render the same
   * affordance the user sees in tooltips. Mirrors bulk-import's
   * `molbio-bulk-import-shortcut-hint` placement (last child of the modal
   * body) but uses semantic markup.
   */
  private renderShortcutFooter(): void {
    const mod = modKeyGlyph();
    const footer = this.rootEl.createDiv({
      cls: "molbio-sankey-shortcut-hint",
      attr: { role: "note", "aria-label": "Keyboard shortcuts" },
    });

    const items: Array<{ keys: string[]; label: string }> = [
      { keys: [mod, "L"], label: "for nodes" },
      { keys: ["Esc"], label: "to close" },
      { keys: ["F"], label: "for filters" },
    ];

    items.forEach((item, idx) => {
      // F's hint shows only where the Filters button does (CSS below).
      const only = item.keys[0] === "F" ? " molbio-sankey-shortcut-filter" : "";
      if (idx > 0) {
        footer.createSpan({
          cls: `molbio-sankey-shortcut-sep${only}`,
          text: "·",
          attr: { "aria-hidden": "true" },
        });
      }
      const group = footer.createSpan({ cls: `molbio-sankey-shortcut-item${only}` });
      item.keys.forEach((k, kIdx) => {
        if (kIdx > 0) {
          group.createSpan({
            cls: "molbio-sankey-shortcut-plus",
            text: "+",
            attr: { "aria-hidden": "true" },
          });
        }
        group.createEl("kbd", { cls: "molbio-sankey-shortcut-kbd", text: k });
      });
      group.createSpan({ cls: "molbio-sankey-shortcut-label", text: ` ${item.label}` });
    });
  }

  /**
   * Focus the first available kind chip so
   * the F shortcut lands keyboard users at the filter most worth tweaking.
   * Falls back to the chip container itself (focusable via tabindex when
   * there are no chips) so the focus ring still appears as feedback.
   */
  private setFiltersOpen(open: boolean): void {
    const focused = this.filterBarEl?.contains(this.filterBarEl.ownerDocument.activeElement) ?? false;
    // The open bar lies over the drawing just below the buttons, which stay uncovered (CSS: below the header).
    this.rootEl.classList.toggle("is-filters-open", open);
    this.filterToggleBtnEl?.setAttribute("aria-expanded", String(open));
    if (focused && !this.filterBarEl?.offsetParent) this.filterToggleBtnEl?.focus();
  }

  private readonly onShortWindowChange = (): void => {
    this.setFiltersOpen(this.rootEl?.classList.contains("is-filters-open") ?? false);
  };

  private readonly onHubKey = (ev: KeyboardEvent): void => {
    // Only while the Flow tab shows: a hidden tab stays mounted.
    if (ev.key.toLowerCase() === "f" && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && this.rootEl.offsetParent) this.onFilterKey(ev);
  };

  private onFilterKey(ev: KeyboardEvent): void {
    const active = this.rootEl.ownerDocument.activeElement as HTMLElement | null;
    if (active) {
      const tag = active.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (active.isContentEditable) return;
    }
    ev.preventDefault();
    if (ev.repeat) return;
    // Where the filters fold (the Filters button shows), F is the button: a second F folds them again.
    if (this.filterToggleBtnEl?.offsetParent && this.rootEl.classList.contains("is-filters-open")) this.setFiltersOpen(false);
    else this.focusFirstKindChip();
  }

  private focusFirstKindChip(): void {
    const host = this.kindChipsEl;
    if (!host) return;
    if (!this.filterBarEl?.offsetParent) this.setFiltersOpen(true);
    const firstChip = host.querySelector<HTMLButtonElement>(".molbio-sankey-chip");
    if (firstChip) {
      firstChip.focus({ preventScroll: false });
      return;
    }
    // No chips (no events). Where the filters fold, focus stays on the Filters button so a second F
    // folds them again; elsewhere land on the from-date input so F isn't a dead key on first paint.
    if (this.filterToggleBtnEl?.offsetParent) this.filterToggleBtnEl.focus({ preventScroll: false });
    else this.fromInputEl?.focus({ preventScroll: false });
  }

  // ──────────────────────────────────────────────────────────────────────
  // Misc
  // ──────────────────────────────────────────────────────────────────────

  private announceSr(message: string): void {
    if (!this.srRegionEl) return;
    this.srRegionEl.setText(message);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers (pure)
// ────────────────────────────────────────────────────────────────────────────

function clampMinWeight(value: number, ceil: number = MIN_WEIGHT_CEIL): number {
  if (!Number.isFinite(value)) return MIN_WEIGHT_FLOOR;
  // Caller can pass a higher ceiling derived from the
  // current view's max link weight so heavy vaults aren't capped at 20.
  const top = Math.max(MIN_WEIGHT_CEIL, Math.floor(ceil));
  return Math.max(MIN_WEIGHT_FLOOR, Math.min(top, Math.round(value)));
}

function uniqueSorted(values: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    seen.add(trimmed);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

function parseTimestamp(value: string | undefined): number {
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

/** Compact a raw activity-log slug (e.g. "auto-annotate" or "export-genbank")
 *  into a Sankey-friendly operation name. The provenance-timeline bootstrap
 *  uses the same family of normalisations; we keep ours intentionally similar
 *  so kinds stay consistent across modals. */
/** True when the list names the artifact, its entries trimmed as the drawing trims them. */
function listsArtifact(list: unknown, id: string): boolean {
  return Array.isArray(list) && list.some((v) => typeof v === "string" && v.trim() === id);
}

function normalizeOperationName(action: string): string {
  const s = action.toLowerCase().trim();
  if (s.startsWith("export-")) return "export";
  if (s.startsWith("import-")) return "import";
  if (s.startsWith("create-")) return "create";
  if (s.startsWith("auto-annotate")) return "annotate";
  if (s.includes("annotate")) return "annotate";
  if (s.includes("digest")) return "digest";
  if (s.includes("ligation")) return "ligation";
  if (s.includes("pcr")) return "pcr";
  if (s.includes("assembly") || s.includes("gibson") || s.includes("golden")) return "assembly";
  if (s.includes("verify") || s.includes("verification")) return "verify";
  return s || "other";
}

/** Map an operation name to its visual kind for colouring. */
function kindForOperation(operation: string): string {
  const op = normalizeOperationName(operation);
  if (op === "ligation" || op === "assembly" || op === "clone") return "cloning";
  if (op === "gateway-reaction" || op === "gateway-bp" || op === "gateway-lr") return "cloning";
  if (op === "digest" || op === "pcr") return "analysis";
  if (op === "annotate" || op === "auto-annotate") return "annotate";
  if (op === "export") return "export";
  if (op === "import") return "import";
  if (op === "verify") return "verify";
  if (op === "edit") return "edit";
  return "other";
}

/** Filter out activity-log slugs that don't carry meaningful flow info
 *  (chrome edits, renames, deletes, viewing). Keeps the Sankey tight. */
function isHousekeepingAction(operation: string): boolean {
  return operation === "rename" || operation === "delete" || operation === "edit" || operation === "other";
}

/** True when an activity entry has an action and a time, and is not housekeeping
 *  (housekeeping events don't add Sankey value). */
function drawsSankeyEntry(entry: ActivityEntry): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.action !== "string" || entry.action.length === 0) return false;
  if (!Number.isFinite(parseTimestamp(entry.time))) return false;
  return !isHousekeepingAction(normalizeOperationName(entry.action));
}

function colorForKind(kind: string, cache?: Map<string, string>): string {
  const k = (kind || "other").toLowerCase();
  if (cache) {
    const hit = cache.get(k);
    if (hit !== undefined) return hit;
  }
  const varName = KIND_VAR[k] ?? "--text-muted";
  let resolvedColor = COLOR_VAR_FALLBACK;
  try {
    const resolved = getComputedStyle(document.body).getPropertyValue(varName).trim();
    if (resolved) resolvedColor = resolved;
  } catch {
    // SSR / no-DOM fallback — drop through to neutral.
  }
  if (cache) {
    cache.set(k, resolvedColor);
  }
  return resolvedColor;
}

function colorForRole(role: string, cache?: Map<string, string>): string {
  if (cache) {
    const hit = cache.get(role);
    if (hit !== undefined) return hit;
  }
  const varName = NODE_ROLE_COLOR_VAR[role] ?? "--text-muted";
  let resolvedColor = COLOR_VAR_FALLBACK;
  try {
    const resolved = getComputedStyle(document.body).getPropertyValue(varName).trim();
    if (resolved) resolvedColor = resolved;
  } catch {
    // SSR / no-DOM fallback — drop through to neutral.
  }
  if (cache) {
    cache.set(role, resolvedColor);
  }
  return resolvedColor;
}

/**
 * Resolve a CSS variable (e.g. `--text-normal`) to a concrete colour
 * string on the active theme. Returns `currentColor` if resolution
 * fails so any caller using the result as an SVG presentation
 * attribute (`fill=`, `stroke=`) still renders in a sane theme-aware
 * colour rather than the SVG default of black.
 *
 * This is the helper that lets `buildSvg()` bake
 * theme-correct values onto labels + rect strokes so PNG exports
 * survive the loss of the document `<style>` block.
 */
function resolveCssVarColor(varName: string): string {
  try {
    const resolved = getComputedStyle(document.body).getPropertyValue(varName).trim();
    if (resolved) return resolved;
  } catch {
    // SSR / no-DOM fallback — drop through to neutral.
  }
  return COLOR_VAR_FALLBACK;
}

function labelForNode(node: { id: string; label?: string }): string {
  // Strip the prefix from labels — engine sometimes uses the id as the
  // fallback label. We want a clean filename / op name in the UI.
  const name = stripIdPrefix(node.label && node.label.trim().length > 0 ? node.label : node.id);
  return node.id.startsWith("op:") ? operationLabel(name) : shortLabel(name);
}

function labelForNodeId(id: string): string {
  return id.startsWith("op:") ? operationLabel(stripOpPrefix(id)) : shortLabel(stripIdPrefix(id));
}

/** An operation's name as the command palette words it. Only the drawing,
 *  its list and its detail use it: the data and the exports keep the id. */
const OPERATION_LABELS: Readonly<Record<string, string>> = {
  "molbio-create-plasmid": "Plasmid from sequence",
  "molbio-reverse-complement-copy": "Create whole-plasmid reverse-complement note",
  "molbio-reverse-complement-whole": "Reverse-complement whole plasmid",
  annotate: "Auto-annotate",
  digest: "Restriction digest",
  ligation: "Ligate digest fragments",
  pcr: "PCR",
};

export function operationLabel(op: string): string {
  const key = op.trim();
  const words = key.replace(/^molbio-/, "").replace(/[-_]+/g, " ").trim();
  return OPERATION_LABELS[key] ?? (words ? words[0].toUpperCase() + words.slice(1) : key);
}

function stripIdPrefix(id: string): string {
  if (id.startsWith("op:")) return stripOpPrefix(id);
  if (id.startsWith("art:")) return id.slice(4);
  return id;
}

function stripOpPrefix(id: string): string {
  const raw = id.startsWith("op:") ? id.slice(3) : id;
  return raw.replace(/#\d+$/, "");
}

function eventMatchesOpNode(
  view: SankeyView | null,
  opNodeId: string,
  ev: SankeyEvent,
): boolean {
  const baseOp = stripOpPrefix(opNodeId);
  const evOp = ev.operation.trim();
  if (evOp !== baseOp && normalizeOperationName(evOp) !== normalizeOperationName(baseOp)) {
    return false;
  }
  if (!view) return true;
  const siblingCount = view.nodes.filter(
    (n) => n.role === "operation" && stripOpPrefix(n.id) === baseOp,
  ).length;
  if (siblingCount <= 1) return true;
  const inArts = new Set<string>();
  const outArts = new Set<string>();
  for (const link of view.links) {
    if (link.target === opNodeId && link.source.startsWith("art:")) {
      inArts.add(stripArtPrefix(link.source));
    } else if (link.source === opNodeId && link.target.startsWith("art:")) {
      outArts.add(stripArtPrefix(link.target));
    }
  }
  if (inArts.size === 0 && outArts.size === 0) return true;
  const inputsMatch = inArts.size === 0 || ev.inputs.length === 0
    || ev.inputs.some((id) => typeof id === "string" && inArts.has(id.trim()));
  const outputsMatch = outArts.size === 0 || ev.outputs.length === 0
    || ev.outputs.some((id) => typeof id === "string" && outArts.has(id.trim()));
  return inputsMatch && outputsMatch;
}

function parseLocalDateBoundary(value: string, endOfDay: boolean): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const local = endOfDay
      ? new Date(year, month - 1, day, 23, 59, 59, 999)
      : new Date(year, month - 1, day, 0, 0, 0, 0);
    if (
      !Number.isFinite(local.getTime())
      || local.getFullYear() !== year
      || local.getMonth() !== month - 1
      || local.getDate() !== day
    ) {
      return null;
    }
    return local;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return endOfDay ? new Date(ms + 24 * 60 * 60 * 1000 - 1) : new Date(ms);
}

function stripArtPrefix(id: string): string {
  return id.startsWith("art:") ? id.slice(4) : id;
}

function shortLabel(value: string): string {
  // For vault paths, drop folders — the basename is what humans recognize —
  // and the common .md / .gb extension noise.
  const last = value.split("/").filter(Boolean).pop() ?? value;
  return last.replace(/\.(md|gb|gbk|fasta|json)$/i, "");
}

/** An event's notes as the panel reads them: base names, no extension; two notes that would read alike
 *  (ignoring case) each add the fewest folders that tell them apart ("Plasmids/pUC19 → Archive/pUC19"),
 *  or keep their extensions when no folder does ("pUC19.md → pUC19.gb", "pUC19.md → puc19.gb"). */
export function eventFlow(ev: { inputs: string[]; outputs: string[] }): string {
  const [from, to] = eventFlowParts(ev);
  return ` ${from} → ${to}`;
}

/** A kind or role as a person reads it ("Analysis", "PCR"), not its key. */
export function kindWord(kind: string): string {
  return kind.toLowerCase() === "pcr" ? "PCR" : kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** One event row: the date, then what went in and what came out. The two sides come
 *  from the event, not from splitting its text, and the arrow stays with what came out. */
export function renderEventRow(
  list: HTMLElement,
  ev: { timestamp: string; dateOnly?: string; inputs: string[]; outputs: string[] },
  open?: (note: string) => (() => void) | null,
): HTMLElement {
  const [from, to] = eventFlowParts(ev);
  const li = list.createEl("li", { cls: "molbio-sankey-detail-event" });
  const [fromNames, toNames] = eventFlowNames(ev);
  li.createSpan({ text: shortDate(ev.timestamp, ev.dateOnly), cls: "molbio-sankey-detail-event-time" });
  // A name that is a note in the vault is a link that opens it.
  const put = (el: HTMLElement, text: string): void => { el.appendChild(el.ownerDocument.createTextNode(text)); };
  const names = (parent: HTMLElement, items: Array<[string, string]>): void => items.forEach(([note, label], i) => {
    if (i > 0) put(parent, ", ");
    const go = open?.(note);
    if (!go) { put(parent, label); return; }
    const a = parent.createEl("a", { text: label, cls: "internal-link molbio-sankey-detail-note", attr: { href: "#", "aria-label": `Open ${label}` } });
    a.addEventListener("click", (e) => { e.preventDefault(); go(); });
  });
  const flow = li.createSpan({ cls: "molbio-sankey-detail-event-flow" });
  const fromEl = flow.createSpan({ cls: "molbio-sankey-detail-event-from" });
  names(fromEl, fromNames);
  put(fromEl, " ");
  const toEl = flow.createSpan({ text: "\u2192\u00a0", cls: "molbio-sankey-detail-event-to" });
  names(toEl, toNames);
  li.setAttribute("aria-label", `${shortDate(ev.timestamp, ev.dateOnly)}: ${from} \u2192 ${to}`);
  return li;
}

/** What went in and what came out of an event, each a list of note names told apart. */
export function eventFlowParts(ev: { inputs: string[]; outputs: string[] }): [string, string] {
  const [inputs, outputs] = eventFlowNames(ev);
  return [inputs.map(([, label]) => label).join(", "), outputs.map(([, label]) => label).join(", ")];
}

/** Each input and output of an event with the name it shows: [the note's id, its name]. */
export function eventFlowNames(ev: { inputs: string[]; outputs: string[] }): [Array<[string, string]>, Array<[string, string]>] {
  const notes = [...new Set([...ev.inputs, ...ev.outputs])];
  const bare = (note: string): string[] => [...note.split("/").filter(Boolean).slice(0, -1), shortLabel(note)];
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const name = (note: string): string => {
    const alike = notes.filter((other) => other !== note && same(shortLabel(other), shortLabel(note)));
    const parts = alike.some((other) => same(bare(other).join("/"), bare(note).join("/")))
      ? (path: string): string[] => path.split("/").filter(Boolean)
      : bare;
    const own = parts(note);
    const rivals = alike.map(parts);
    let depth = 1;
    while (depth < own.length && rivals.some((rival) => same(rival.slice(-depth).join("/"), own.slice(-depth).join("/")))) depth++;
    return own.slice(-depth).join("/");
  };
  // Labels that still read alike (ignoring case) each take one more folder of their path until they differ.
  const shown = new Map(notes.map((note) => [note, name(note)]));
  for (let more = true; more; ) {
    more = false;
    const seen = new Map<string, number>();
    for (const label of shown.values()) seen.set(label.toLowerCase(), (seen.get(label.toLowerCase()) ?? 0) + 1);
    for (const [note, label] of shown) {
      const path = note.split("/").filter(Boolean);
      const depth = label.split("/").length;
      if ((seen.get(label.toLowerCase()) ?? 0) > 1 && depth < path.length) {
        shown.set(note, path.slice(-depth - 1).join("/"));
        more = true;
      }
    }
  }
  const label = (note: string): [string, string] => [note, shown.get(note) ?? note];
  return [ev.inputs.map(label), ev.outputs.map(label)];
}

function shortDate(iso: string, dateOnly?: string): string {
  try {
    const rawDay = dateOnly?.trim() || (/^\d{4}-\d{2}-\d{2}$/.test(iso.trim()) ? iso.trim() : "");
    if (rawDay) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDay);
      if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const local = new Date(year, month - 1, day);
        if (
          !Number.isNaN(local.getTime())
          && local.getFullYear() === year
          && local.getMonth() === month - 1
          && local.getDate() === day
        ) {
          return local.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        }
      }
    }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return iso;
  }
}

/**
 * Format a Date as a yyyy-mm-dd string suitable for `<input type="date">`
 * value assignment. Avoids `toISOString()` which converts to UTC and may
 * roll the day back/forward in non-UTC timezones (e.g. PST evening rolls
 * to next day's date in UTC). Used by the date-preset chip row.
 */
function formatDateInputValue(d: Date): string {
  const yyyy = d.getFullYear().toString().padStart(4, "0");
  const mm = (d.getMonth() + 1).toString().padStart(2, "0");
  const dd = d.getDate().toString().padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function fitTextOffscreen(
  full: string,
  room: number,
  font: number,
  measure: (value: string) => number,
): string {
  const chars = Array.from(full);
  const cut = (keep: number): string => {
    const tail = Math.floor(keep / 2);
    return `${chars.slice(0, keep - tail).join("")}…${chars.slice(chars.length - tail).join("")}`;
  };
  const fits = (value: string): boolean => {
    const measured = measure(value);
    return (measured > 0 ? measured : value.length * font * 0.6) <= room;
  };
  if (fits(full)) return full;
  let lo = 0, hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cut(mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? cut(lo) : "";
}

function fitLinesOffscreen(
  full: string,
  room: number,
  measure: (value: string) => number,
): { lines: string[]; width: number } | null {
  let best: string[] | null = null;
  let bestWidth = Infinity;
  for (const lines of svgLineBreaks(full)) {
    const w = Math.max(measure(lines[0]), measure(lines[1]));
    if (w > 0 && w <= room && w < bestWidth) [best, bestWidth] = [lines, w];
  }
  return best ? { lines: best, width: bestWidth } : null;
}

/** Shows the most of `full` that fits `room`, cut in the middle so names
 *  that differ only at the end ("…-2", "…-3") stay apart; the node's
 *  description and detail panel keep the whole name. */
function fitSvgText(text: SVGTextElement, full: string, room: number, font: number): void {
  const chars = Array.from(full);
  const cut = (keep: number): string => {
    const tail = Math.floor(keep / 2);
    return `${chars.slice(0, keep - tail).join("")}…${chars.slice(chars.length - tail).join("")}`;
  };
  const fits = (value: string): boolean => {
    text.textContent = value;
    const measured = typeof text.getComputedTextLength === "function" ? text.getComputedTextLength() : 0;
    return (measured > 0 ? measured : value.length * font * 0.6) <= room;
  };
  if (fits(full)) return;
  let lo = 0, hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cut(mid))) lo = mid;
    else hi = mid - 1;
  }
  text.textContent = lo > 0 ? cut(lo) : "";
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Where `full` may break onto a second line: at a space, after a hyphen, dot or underscore, or
 *  between two CJK characters; never inside a grapheme. Each entry is the two lines. */
export function svgLineBreaks(full: string): string[][] {
  const g = graphemes(full);
  const out: string[][] = [];
  for (let i = 1; i < g.length; i++) {
    const space = g[i] === " ";
    if (space ? i < g.length - 1 : /^[-._]$/.test(g[i - 1]) || (CJK.test(g[i - 1]) && CJK.test(g[i]))) {
      out.push([g.slice(0, i).join(""), g.slice(space ? i + 1 : i).join("")]);
    }
  }
  return out;
}

/** Sets `full` on two lines, split at the break (see `svgLineBreaks`) that keeps the longer
 *  line shortest; leaves the text as it was and returns false when no split fits `room`. */
function fitSvgLines(text: SVGTextElement, full: string, room: number): boolean {
  const before = text.textContent ?? "";
  const width = (value: string): number => {
    text.textContent = value;
    return text.getComputedTextLength?.() ?? 0;
  };
  let best: string[] | null = null;
  let bestWidth = Infinity;
  for (const lines of svgLineBreaks(full)) {
    const w = Math.max(width(lines[0]), width(lines[1]));
    if (w > 0 && w <= room && w < bestWidth) [best, bestWidth] = [lines, w];
  }
  text.textContent = best ? "" : before;
  best?.forEach((line, i) => {
    const span = text.appendChild(document.createElementNS(SVG_NS, "tspan"));
    span.setAttribute("x", text.getAttribute("x") ?? "0");
    span.setAttribute("dy", i ? "1.2em" : "-0.6em");
    span.textContent = line;
  });
  return best !== null;
}

/**
 * Pick a friendly basename for the exported
 * PNG. If the root-artifact filter looks like a vault path, use its
 * basename without extension. Otherwise return the raw id (already a
 * compact string like an artifact slug).
 */
function sankeyExportBaseName(rootArtifactId: string): string {
  const trimmed = rootArtifactId.trim();
  if (!trimmed) return "All ops";
  if (trimmed.includes("/")) {
    const last = trimmed.split("/").filter(Boolean).pop() ?? trimmed;
    return last.replace(/\.(md|gb|gbk|fasta|json)$/i, "");
  }
  return trimmed.replace(/\.(md|gb|gbk|fasta|json)$/i, "");
}
