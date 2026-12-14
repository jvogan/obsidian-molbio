/**
 * Shared types for the plasmid renderer.
 *
 * The two halves of the renderer (layout.ts and render.ts) communicate through
 * the `LayoutResult` type. layout.ts is pure math (no DOM); render.ts is pure
 * DOM (no bio knowledge). Anything that crosses that boundary lives here.
 */

import type { Enzyme, RestrictionSite } from "./restrict";
import type { MapPrimerSite } from "./primer-binding-scan";

// ────────────────────────────────────────────────────────────────────────────
// Input model: what the user writes in the code block
// ────────────────────────────────────────────────────────────────────────────

export type Topology = "circular" | "linear";

export type Strand = 1 | -1 | 0;

/** Shared by the validated parser and source-preserving coding checks.
 * Missing values default to forward; invalid supplied values fail closed.
 */
export function parseStrand(v: unknown): Strand | null {
  if (v == null) return 1;
  if (typeof v === "number") {
    if (v === 1) return 1;
    if (v === -1) return -1;
    if (v === 0) return 0;
    return null;
  }
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "+" || s === "+1" || s === "1" || s === "forward" || s === "fwd" || s === "f") return 1;
    if (s === "-" || s === "-1" || s === "reverse" || s === "rev" || s === "r") return -1;
    if (s === "0" || s === "." || s === "none" || s === "unknown" || s === "unstranded" || s === "u") return 0;
  }
  return null;
}

export const FEATURE_SOURCE_VALUES = [
  "built-in",
  "custom",
  "manual",
  "imported",
  "http-bridge",
  "agent",
] as const;

export type FeatureSource = typeof FEATURE_SOURCE_VALUES[number];

const FEATURE_SOURCE_ALIASES: Record<string, FeatureSource> = {
  "built-in": "built-in",
  builtin: "built-in",
  built_in: "built-in",
  builtIn: "built-in",
  "built in": "built-in",
  custom: "custom",
  "custom-library": "custom",
  custom_library: "custom",
  "custom library": "custom",
  manual: "manual",
  user: "manual",
  imported: "imported",
  import: "imported",
  genbank: "imported",
  snapgene: "imported",
  "http-bridge": "http-bridge",
  http_bridge: "http-bridge",
  bridge: "http-bridge",
  agent: "agent",
  ai: "agent",
  codex: "agent",
  claude: "agent",
};

export function normalizeFeatureSource(value: unknown): FeatureSource | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim();
  if (!key) return undefined;
  return FEATURE_SOURCE_ALIASES[key] ?? FEATURE_SOURCE_ALIASES[key.toLowerCase()];
}

export function formatFeatureSourceLabel(source: FeatureSource | undefined): string {
  if (source === "built-in") return "Built-in";
  if (source === "custom") return "Custom";
  if (source === "manual") return "Manual";
  if (source === "imported") return "Imported";
  if (source === "http-bridge") return "Agent via bridge";
  if (source === "agent") return "Agent";
  return "Untracked";
}

export type FeatureShape =
  | "auto"
  | "block"
  | "arrow"
  | "promoter"
  | "terminator"
  | "primer"
  | "origin";

/**
 * A canonical feature type. Anything not in this list is treated as
 * `misc_feature` for color purposes, but the original string is preserved on
 * the feature so it can still be shown in tooltips.
 */
export type FeatureType =
  | "CDS"
  | "promoter"
  | "terminator"
  | "RBS"
  | "rep_origin"
  | "primer_bind"
  | "protein_bind"
  | "misc_feature"
  | "source"
  | "gene"
  | "regulatory"
  | "polyA_signal"
  | "enhancer";

export interface Feature {
  /** PCR template bases from the 5' feature boundary along its coding strand, excluding added tails. */
  codingSourceLength?: number;
  /** Stable feature id, generated lazily on first write/import. */
  id?: string;
  /** Display name shown in the label and tooltip. */
  name: string;
  /** 1-based inclusive start. May be greater than `end` for origin-wrapping features (circular only). */
  start: number;
  /** 1-based inclusive end. */
  end: number;
  /** +1 forward, -1 reverse, 0 unstranded. Defaults to +1 in parser. */
  strand: Strand;
  /** Canonical feature type, used for color lookup. */
  type: FeatureType | string;
  /** Optional explicit color override (any valid CSS color). */
  color?: string;
  /** Optional visual glyph override. Omitted or "auto" lets type/name infer the shape. */
  shape?: FeatureShape;
  /** Optional UniProt accession for CDS features (e.g., "P42212"). Used by the protein structure viewer. */
  uniprot?: string;
  /** Optional bounded provenance/source for feature inventory clarity. */
  source?: FeatureSource;
  /** Optional free-text notes from the /note qualifier (GenBank, SnapGene .dna, etc.). */
  notes?: string;
}

/** Read-only exact local join; deliberately has no bounding interval. */
export interface MultipartFeature {
  id: string;
  name: string;
  key: string;
  strand: 1 | -1;
  /** Original join order, preserved even for trans-spliced records. */
  parts: [number, number][];
  /** Per-part complements inside the join, before the outer strand is applied. */
  partStrands?: (1 | -1)[];
  qualifiers: import("./genbank-qualifiers").GenBankQualifiers;
}
export interface MultipartCollection {
  version: 1;
  binding: { dnaSha256: string; topology: Topology; annotationsSha256: string };
  features: MultipartFeature[];
  /** Derived on read; never serialized or silently rebound. */
  status: "active" | "inactive";
  explanation?: string;
}

export interface GenBankIdentity {
  locus: string;
  division?: string;
  date?: string;
  dnaSha256?: string;
  accession?: string;
  version?: string;
  definition?: string;
  source?: string;
  organism?: string;
  taxonomy?: string;
}

export interface Plasmid {
  /** Imported GenBank identity, separate from the internal construct id. */
  genbank?: GenBankIdentity;
  multipart?: MultipartCollection;
  /** Stable construct id; canonical blocks may carry it, with note frontmatter authoritative. */
  id?: string;
  name: string;
  length: number;
  topology: Topology;
  features: Feature[];
  /**
   * Optional raw DNA sequence, 5' to 3', uppercase full DNA IUPAC alphabet:
   * A/C/G/T/N/R/Y/S/W/K/M/B/D/H/V.
   * When present, `sequence.length` must equal `length`. Enables
   * restriction-site scanning, subsequence extraction, translation, etc.
   *
   * Users can provide this inline in the YAML block:
   *     sequence: "ATCGATCG..."
   * Or reference an external `.fa` / `.gb` file via `sequence_ref`.
   */
  sequence?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Layout result: the contract between layout.ts and render.ts
// ────────────────────────────────────────────────────────────────────────────

/**
 * Geometry of the rendered map. layout.ts computes this from the configured
 * SVG size; render.ts uses it to set viewBox / size.
 */
export interface MapGeometry {
  width: number;
  height: number;
  cx: number;
  cy: number;
  /** Outer feature-ring radius. */
  ringOuter: number;
  /** Inner feature-ring radius. */
  ringInner: number;
  /** Baseline radius for label anchors (before push-out). */
  labelBaseRadius: number;
  /** Presentation-only clockwise orientation; biological coordinates are unchanged. */
  rotationDeg?: number;
}

// Spread copies in the geometry cache need the zoom data, but serialized
// layouts already carry the complete path and should not duplicate it.
export const FEATURE_ARC = Symbol("feature-arc");

export interface ArcSegment {
  thetaStart: number;
  thetaEnd: number;
  /** Angular span (θEnd - θStart) — always positive. */
  span: number;
}

/** Fixed bearings and Fit geometry for redrawing a band at any zoom. */
export interface FeatureArc {
  segments: ArcSegment[];
  geometry: MapGeometry;
  strand: Strand;
  arrowAngle: number;
  /** The arrow angle the band thickness allows, before the configured angle. Only this cap shrinks with the zoom scale. */
  bandArrowAngle: number;
}

/**
 * One feature, fully laid out in 2D space and ready to be drawn by render.ts.
 *
 * `pathD` is a complete SVG path `d` attribute including the arrow head.
 * `colorVar` is a CSS variable name (e.g. `--molbio-color-CDS`) so render.ts
 * never has to know about feature types.
 */
export interface RenderedFeature {
  /** Stable id (currently `name + start`). Used for hover correlation. */
  id: string;
  /**
   * The feature's 0-based position in the original YAML `features:` list.
   * This is the authoritative index used by edit/delete helpers to locate
   * the right line in the source. Survives the `.filter(null)` pass because
   * it's captured at map time from the original `plasmid.features` array.
   */
  yamlIndex: number;
  /** Original feature, retained for tooltip text. */
  source: Feature;
  /** SVG path `d` for the filled arc + arrow head. */
  pathD: string;
  /** CSS custom property name for the fill color. */
  colorVar: string;
  /** Optional explicit color (overrides colorVar if set). */
  colorOverride?: string;
  /** 0-based concentric lane for circular map overlaps. Lane 0 is the outermost feature ring. */
  featureLane?: number;
  /** Number of circular feature lanes in the current layout. */
  featureLaneCount?: number;
  /** Outer radius used to draw this feature arc. */
  featureOuterRadius?: number;
  /** Inner radius used to draw this feature arc. */
  featureInnerRadius?: number;
  /** Resolved effective glyph shape used by circular/linear renderers. */
  shape?: Exclude<FeatureShape, "auto">;
  [FEATURE_ARC]?: FeatureArc;
  /** Lane midpoint for an overlay such as a terminator cap. */
  markerOrigin?: [number, number];
  /** Optional overlay glyph path, e.g. terminator crossbar. */
  glyphPathD?: string;
  /** Optional overlay glyph circle, e.g. origin marker. */
  glyphCircle?: { cx: number; cy: number; r: number };
  /** Tooltip text (multi-line). */
  tooltip: string;
}

export interface RenderedTick {
  /** Position in bp (1-based). */
  bp: number;
  /** Path `d` for the radial tick line. */
  pathD: string;
  /** Whether this is a major tick (gets a numeric label). */
  major: boolean;
  /** If major: x position of the label text. */
  labelX?: number;
  /** If major: y position of the label text. */
  labelY?: number;
  /** If major: text-anchor value ("start" | "middle" | "end") for the label. */
  labelAnchor?: "start" | "middle" | "end";
  /** If major: dominant-baseline value for the label. */
  labelBaseline?: "auto" | "middle" | "hanging";
}

/**
 * A restriction enzyme site laid out on the map. Renderers use these fields
 * for small radial tick marks, accessible labels, and optional on-map enzyme
 * labels without native hover tooltip popups.
 */
export interface RenderedRestrictionSite {
  /** Stable id, e.g. "restrict-EcoRI-1234". */
  id: string;
  /** Enzyme name (e.g. "EcoRI"). */
  enzyme: string;
  /** Recognition sequence, 5'→3'. */
  recognition: string;
  /** 1-based top cut position, or recognition start when cleavage is unsupported. */
  position: number;
  /** Present only for recognition sites without supported cleavage geometry. */
  digestUnavailableReason?: string;
  /** +1 top strand, -1 bottom strand (for non-palindromic enzymes). */
  strand: 1 | -1;
  /** Whether this enzyme has exactly one recognition site on the plasmid. */
  unique: boolean;
  /** Total number of sites this enzyme has on this plasmid. */
  totalSites: number;
  /** Dense angular cluster key when nearby cutter ticks have been visually grouped. */
  restrictionClusterKey?: string;
  /** Number of cutter ticks in the dense angular cluster. */
  restrictionClusterSize?: number;
  /** 0-based order within the dense angular cluster. */
  restrictionClusterOrdinal?: number;
  /**
   * False means the individual tick is kept as an invisible hit target because
   * the cluster already has enough visible ticks to mark the region.
   */
  restrictionClusterVisible?: boolean;
  /** 1-based base before the top-strand nick. */
  topCutPosition?: number;
  /** 1-based base before the bottom-strand nick, projected onto top-strand coordinates. */
  bottomCutPosition?: number;
  /** 1-based recognition start on the displayed/top strand. */
  recognitionStartPosition?: number;
  /** 1-based recognition end on the displayed/top strand. */
  recognitionEndPosition?: number;
  /** Type IIS top-nick offset relative to the recognition-site edge. */
  typeIIsTopOffset?: number;
  /** Type IIS bottom-nick offset relative to the recognition-site edge. */
  typeIIsBottomOffset?: number;
  /** First 1-based base in the sticky/blunt visual span. */
  overhangStartPosition?: number;
  /** Last 1-based base in the sticky/blunt visual span. */
  overhangEndPosition?: number;
  /** Sticky-end length in bp, or 0 for blunt cuts. */
  overhangLength?: number;
  /** Cut chemistry rendered on the circular map. */
  overhangKind?: "5prime" | "3prime" | "blunt";
  /** Whether the enzyme cuts outside the recognition site. */
  typeIIs?: boolean;
  /** SVG path `d` for the passive sticky/blunt cut-span glyph. */
  cutSpanPathD?: string;
  /** SVG path `d` for the passive bottom-strand nick marker. */
  bottomCutPathD?: string;
  /** SVG path `d` for the radial tick line. */
  pathD: string;
  /** Tooltip text for the native `<title>` element. */
  tooltip: string;
}

/**
 * An enzyme name label placed near a restriction tick on the circular map.
 * Computed by layout.ts after restriction sites are laid out.
 */
export interface RenderedEnzymeLabel {
  /** A retained zoomed name may use a clear pocket inside the ring. */
  placement?: "inside";
  /** Enzyme name, e.g. "EcoRI". */
  enzyme: string;
  /** Optional stable restriction-site id for hover/click correlation. */
  restrictId?: string;
  /** Stable restriction-site ids represented by a grouped label, including restrictId. */
  memberRestrictIds?: readonly string[];
  /** 1-based bp position on the plasmid. */
  position: number;
  /** Rendered label text. May group multiple enzymes, e.g. "EcoRI, SacI +2". */
  text?: string;
  /** SVG text x coordinate. */
  x: number;
  /** SVG text y coordinate. */
  y: number;
  /** SVG text-anchor value. */
  anchor: "start" | "middle" | "end";
  /** SVG dominant-baseline value. */
  baseline: "auto" | "middle" | "hanging";
  /** Whether this enzyme cuts the plasmid exactly once. */
  unique: boolean;
  /** Number of restriction sites represented by this label. Defaults to 1. */
  memberCount?: number;
  /** Number of represented sites hidden behind a "+N" suffix. Defaults to 0. */
  hiddenCount?: number;
  /** A grouped label that names every member, wrapped: one entry per drawn line. */
  lines?: readonly string[];
  /** SVG path for the outside leader line, when rendered. */
  leaderPathD?: string | null;
}

/** The "+N" line that ends a column of cut names; the hidden-names list names its cuts. */
export interface RenderedEnzymeOverflow {
  text: string;
  x: number;
  y: number;
  anchor: "start" | "end";
  memberRestrictIds: readonly string[];
}

export interface RenderedLabel {
  /** Stable id matching its RenderedFeature. */
  featureId: string;
  /** Display text. */
  text: string;
  /** Anchor x position (where the text is placed). */
  x: number;
  /** Anchor y position. */
  y: number;
  /** SVG text-anchor value. */
  anchor: "start" | "middle" | "end";
  /** SVG dominant-baseline value. */
  baseline: "auto" | "middle" | "hanging";
  /**
   * Leader line path, if the label was pushed out from its baseline radius.
   * `null` means no leader is needed (label is close enough to the arc).
   */
  leaderPathD: string | null;
  /** Radius where this label's leader should emerge from the feature arc. */
  leaderStartRadius?: number;
  /**
   * Visual hierarchy for circular-map labels. Broad features can carry their
   * name inside the colored band; short features stay outside with a leader.
   * A 1–2 bp feature with no room outside may sit inside the ring.
   */
  placement?: "in-band" | "external" | "inside";
  /**
   * SVG centerline arc used by an in-band label. When present, renderers must
   * attach the text with a centered `<textPath>` instead of rotating a straight
   * text run at the feature midpoint.
   */
  textPathD?: string;
  /** Whether the centerline path runs counter-clockwise to keep text upright. */
  textPathReversed?: boolean;
  /** Radius of the centerline path, retained for deterministic bounds/tests. */
  textPathRadius?: number;
  /** Angular span of the centerline path in radians. */
  textPathSpanRad?: number;
  /**
   * Canonical visual bounds for a curved label's annular text envelope.
   * Consumers should prefer this over treating curved glyphs as an unrotated
   * Cartesian text box.
   */
  bounds?: { x: number; y: number; w: number; h: number };
  /**
   * Readable tangent at the label midpoint. This is geometry metadata used for
   * conservative collision bounds; curved labels are not rendered with it.
   */
  rotationDeg?: number;
  /** An in-band name with measured ink: its baseline's offset below the band's midline, in em, that centres it. */
  inkDyEm?: number;
}

/**
 * A name's ink in CSS px at `fontPx`, never less than what is painted: `width` is its advance
 * (or its ink, if wider), `ascent` and `descent` its glyphs above and below the alphabetic baseline.
 */
export interface MeasuredNameInk {
  width: number;
  ascent: number;
  descent: number;
  fontPx: number;
}

/** A library primer's binding site, drawn as an arrow inside the backbone. */
export interface RenderedPrimer {
  id: string;
  primerName: string;
  /** 1-based first base; greater than `end` when the site spans the origin. */
  start: number;
  end: number;
  /** +1 points clockwise, -1 counter-clockwise. */
  strand: 1 | -1;
  /** The library's Tm in °C, when it gives one. */
  tm?: number;
  /** A Primer Design candidate, drawn apart from saved primers. */
  preview?: true;
  /** 0-based lane inside the feature ring; overlapping sites stack inward. */
  lane: number;
  /** Binding span, including sites across the origin. */
  length: number;
  /** Outer and inner radius of the arrow's shaft. */
  outerRadius: number;
  innerRadius: number;
  /** SVG path `d` for the arrow (one shape, also across the origin). */
  pathD: string;
  tooltip: string;
}

/** A primer name placed by the same collision rules as feature and cutter names. */
export interface RenderedPrimerLabel {
  /** Lane midpoint for the leader from an inside name. */
  leaderOrigin?: [number, number];
  primerId: string;
  text: string;
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  baseline: "auto" | "middle" | "hanging";
  leaderPathD: string | null;
  bounds: { x: number; y: number; w: number; h: number };
}

export interface RenderedCenter {
  name: string;
  /** Length string, e.g. "5369 bp". */
  lengthText: string;
  /** Topology label, e.g. "circular". */
  topologyText: string;
  cx: number;
  cy: number;
}

/**
 * Diagnostics emitted by the force-directed label solver when it runs.
 * Attached to LayoutResult as an optional field so render.ts doesn't need to
 * know about it — it is purely informational for debugging / tests.
 */
export interface LabelSolverMeta {
  /** Whether the solver ran at all. */
  ran: boolean;
  /** Number of iterations actually executed (may be fewer than max due to early-stop). */
  iterations: number;
  /** Total movement in the final iteration (px). Low value = converged. */
  finalMovement: number;
  /** Number of residual overlapping label pairs before the solver ran. */
  initialOverlapPairs: number;
  /** Number of overlapping label pairs remaining after the solver. */
  finalOverlapPairs: number;
}

/**
 * Complete laid-out map. This is what render.ts consumes.
 */
export interface LayoutResult {
  geometry: MapGeometry;
  features: RenderedFeature[];
  ticks: RenderedTick[];
  labels: RenderedLabel[];
  /**
   * Restriction sites, one per tick. Empty array if no sequence is provided
   * on the plasmid (restriction-site scanning requires DNA).
   */
  restrictionSites: RenderedRestrictionSite[];
  /**
   * Enzyme name labels placed near restriction ticks. Subset of restriction
   * sites that passed de-crowding and viewport scale checks.
   * Empty array when viewport scale < 0.8 or no restriction sites are present.
   */
  enzymeLabels: RenderedEnzymeLabel[];
  /** "+N" lines ending cut-name columns at Fit, when a column's names do not all fit. */
  enzymeLabelOverflow?: RenderedEnzymeOverflow[];
  /** Drawn library primer binding sites (empty unless `LayoutOptions.primerSites` was given). */
  primers?: RenderedPrimer[];
  /** Binding sites whose arrows do not fit in the bounded primer lanes. */
  primerOverflow?: MapPrimerSite[];
  /** Primer names that found a collision-free spot. */
  primerLabels?: RenderedPrimerLabel[];
  /** Names omitted because the bounded frame had no collision-free position. */
  hiddenLabelCount?: number;
  /**
   * Feature ids and restriction-site ids whose map position lies outside the
   * visible window at the current zoom and pan. They are neither labelled nor
   * counted as hidden: panning or zooming out brings them back into view.
   */
  labelOutOfViewIds?: string[];
  /**
   * Names and ring numbers for the ring outside the view of a zoomed or panned
   * map, clear of everything in view, so a pan can show them without a new
   * layout. `ticks` replaces `ticks` when drawn.
   */
  offViewNames?: {
    labels: RenderedLabel[];
    enzymeLabels: RenderedEnzymeLabel[];
    enzymeLabelOverflow: RenderedEnzymeOverflow[];
    primerLabels: RenderedPrimerLabel[];
    ticks: RenderedTick[];
  };
  /** Label text scale the layout solved for (see `LayoutOptions.labelScale`). */
  labelScale?: number;
  /**
   * Label text scale to paint with, set only when a name outside the frame
   * widened the Fit viewBox past the frame. The wider viewBox paints every
   * unit smaller, so this is `labelScale` times that widening: text still
   * paints at its CSS size. Label positions keep `labelScale`.
   */
  labelPaintScale?: number;
  center: RenderedCenter;
  /** Source plasmid, kept for downstream tools (e.g. exports). */
  plasmid: Plasmid;
  /**
   * Bounding box of the entire layout in SVG user units. Used by render.ts
   * to compute the viewport-aware viewBox so pan/zoom works correctly.
   */
  extents: { minX: number; minY: number; width: number; height: number };
  /**
   * Optional metadata emitted by the force-directed label solver.
   * Present only when the solver ran (useForceDirectedLabels ≠ false).
   */
  labelSolverMeta?: LabelSolverMeta;
}

// ────────────────────────────────────────────────────────────────────────────
// Viewport — pan / zoom state for interactive maps
// ────────────────────────────────────────────────────────────────────────────

/**
 * Describes the current pan + zoom state of a plasmid map. Stored by the
 * caller (plasmid-view.ts, main.ts code-block closure) and passed into both
 * `computeLayout` (so layout decisions are zoom-aware) and `renderPlasmid`
 * (so the SVG viewBox follows the viewport).
 *
 * Coordinate convention:
 *   - scale=1 means the full layout exactly fills the container.
 *   - scale=2 means the user has zoomed in 2×; the viewBox is half as wide.
 *   - panX/panY are in SVG user-unit space (same units as layout coordinates).
 *     Positive panX shifts the visible window to the right (reveals the left).
 */
export interface Viewport {
  /**
   * Zoom scale factor. 1.0 = fit-to-box (default). Clamped to [0.25, 10].
   */
  scale: number;
  /**
   * Horizontal pan offset in SVG user units, relative to the unzoomed center.
   * 0 = centered horizontally.
   */
  panX: number;
  /**
   * Vertical pan offset in SVG user units, relative to the unzoomed center.
   * 0 = centered vertically.
   */
  panY: number;
}

export const DEFAULT_VIEWPORT: Viewport = { scale: 1, panX: 0, panY: 0 };

/** Clamp viewport scale to safe range [0.25, 10]. */
export function clampScale(scale: number): number {
  return Math.max(0.25, Math.min(10, scale));
}

/**
 * Human-operated circular maps use a deliberately narrower zoom envelope than
 * the layout engine. The wider `clampScale()` range remains available to
 * exports, previews, and layout tests, while live maps cannot be reduced to a
 * dot or enlarged beyond a useful inspection scale.
 */
export const INTERACTIVE_MAP_SCALE_MIN = 0.8;
export const INTERACTIVE_MAP_SCALE_MAX = 5;

/** Clamp a user-controlled circular map to the product zoom envelope. */
export function clampInteractiveMapScale(scale: number): number {
  const clamped = Math.max(
    INTERACTIVE_MAP_SCALE_MIN,
    Math.min(INTERACTIVE_MAP_SCALE_MAX, scale),
  );
  // A zoom that comes back to Fit by steps that do not cancel exactly is Fit.
  return Math.abs(clamped - 1) < 1e-6 ? 1 : clamped;
}

// ────────────────────────────────────────────────────────────────────────────
// Layout configuration
// ────────────────────────────────────────────────────────────────────────────

/**
 * Tuning knobs for the force-directed label solver (pass E in computeLabels).
 * All fields are optional; the defaults work well for typical plasmid densities.
 */
export interface LabelSolverOptions {
  /** Number of simulation iterations. Default 120. */
  iterations?: number;
  /**
   * Spring constant pulling each label back toward its cascade-output
   * "home" position. Lower = more freedom to move; higher = tighter to home.
   * Default 0.08.
   */
  anchorSpringK?: number;
  /**
   * Scale factor for label-overlap repulsion force. Default 1.2.
   * Increase for more aggressive separation; decrease to be gentler.
   */
  repulsionStrength?: number;
  /**
   * Small constant outward bias added every iteration (in px/iter).
   * Keeps labels from drifting toward the center during force settling.
   * Default 0.04.
   */
  outwardBias?: number;
  /**
   * Stop iterating early when the total movement in a step (px) is below
   * this threshold. Default 0.5.
   */
  convergenceThreshold?: number;
}

export interface LayoutOptions {
  /** Drawn size of a portable square map, in CSS/output pixels. Bounds its
   * label margin so a narrow note or export keeps readable type. */
  drawingSize?: number;
  /** Include a whole-record GenBank source annotation. Default false. */
  showSourceFeature?: boolean;
  /** SVG width in px. Default 520. */
  width?: number;
  /** SVG height in px. Default 520. */
  height?: number;
  /** Feature ring thickness in px. Default 14. */
  ringThickness?: number;
  /** Outer ring radius as a fraction of min(width, height). Default 0.40. The
   *  workbench full Map passes a larger fraction so the ring commands more of
   *  the (height-bound) frame; the sync thumbnail keeps the 0.40 default. */
  ringRadiusFraction?: number;
  /** Upper bound on the arrow head's angular extent, in degrees. Default 4, so on
   *  ordinary maps the head length follows the band thickness (0.62 of it). */
  arrowAngleDeg?: number;
  /** Arrow head radial rise in px (how far past the ring it sticks out). Default 4. */
  arrowRise?: number;
  /** Baseline gap from outer ring to label baseline radius. Default 18. */
  labelGap?: number;
  /** Push-out step in px when resolving label collisions. Default 14. */
  labelPushStep?: number;
  /** Maximum push-out rings before giving up. Default 4. */
  labelMaxRings?: number;
  /** Approximate character width in px for label measurement. Default 6.2. */
  labelCharWidth?: number;
  /** Actual external feature-label glyph widths in SVG units, when a live
   * renderer can measure its themed font. Pure/server layouts use estimates. */
  featureLabelWidths?: Readonly<Record<string, number>>;
  /** The real ink of each name as painted on its band, measured live in the map's in-band font
   * (`measureCircularInBandNameInk`). Used only on the complete-label Workbench map; without it the
   * layout keeps its upper-bound width and ink estimates. */
  featureLabelInk?: Readonly<Record<string, MeasuredNameInk>>;
  /** Names placed at Fit get first choice of space when the Workbench zooms in. */
  circularLabelPriorityIds?: readonly string[];
  /** The selected map item takes precedence over other names. */
  circularLabelSelectedId?: string | null;
  /** Navigation chrome in current SVG units, excluded from zoomed name placement. */
  circularLabelExclusions?: readonly { x: number; y: number; w: number; h: number }[];
  /**
   * Live Workbench map only: an inside name keeps this many painted px off
   * the centre title. The Workbench keeps such a solve only when it places
   * the same names (never in exports).
   */
  circularTitleClearance?: number;
  /** Label height (collision-box) in px. Default 14 — text glyph is ~11px,
   * so the extra ~3px gives the cascade solver and force-directed pass enough
   * vertical breathing room that two stacked labels don't touch at the pixel
   * boundary (visually reads as cramped even when boxes technically don't
   * overlap). */
  labelHeight?: number;
  /**
   * Expand final viewBox extents to a square around the map center. Default
   * true for portable square maps. Wide, height-bound inspection surfaces may
   * disable this so long left/right labels do not unnecessarily shrink the
   * map's vertical screen scale; each axis remains symmetric and fully fitted.
   */
  squareExtents?: boolean;
  /**
   * Presentation-only clockwise circular-map orientation in degrees.
   * Coordinates, sequence, and topology remain unchanged. Default: 0.
   */
  rotationDeg?: number;
  /** Tick spacing in bp. Default: auto (500 if length ≤ 10000, else 1000). */
  tickStepBp?: number;
  /** Major-tick interval (every Nth minor). Default 5. */
  majorEvery?: number;
  /**
   * Restriction site rendering mode:
   *   - "none"   → don't scan or render
   *   - "unique" → only enzymes that cut exactly once (cloning-useful)
   *   - "all"    → every site for every enzyme in the scan set
   * Default: "unique" when a sequence is present, "none" otherwise.
   */
  restrictionMode?: "none" | "unique" | "all";
  /**
   * Optional enzyme scan set for restriction rendering. Defaults to the
   * renderer's common enzyme set. Saved digest lists pass an explicit set here
   * so the circular map can show the same cut overlay the Digest modal is using.
   */
  restrictionEnzymes?: readonly (Enzyme | string)[];
  /**
   * Optional precomputed restriction scan results for the same plasmid sequence
   * and restriction enzyme set used by the map renderer. Async callers can
   * populate this via the default-on WASM scanner while keeping computeLayout
   * synchronous.
   */
  precomputedRestrictionSites?: RestrictionSite[];
  /**
   * Current viewport (zoom + pan). When provided, layout adapts:
   *   - Label culling threshold scales with zoom (fewer labels at zoom-out).
   *   - Tick density scales inversely with zoom (more ticks when zoomed in).
   *   - Label stagger ring count increases at higher zoom levels.
   * Default: DEFAULT_VIEWPORT (scale=1, panX=0, panY=0).
   */
  viewport?: Viewport;
  /**
   * Show enzyme name labels for all restriction sites, not just unique cutters.
   * Default `false` (only unique cutters are labeled).
   * Automatically set to `true` when `viewport.scale > 2`.
   */
  showAllEnzymeLabels?: boolean;
  /**
   * Optional enzyme names that should receive circular map labels even when
   * they are not unique cutters. Used by Workbench Digest overlays so the
   * selected Digest enzymes are readable while the common-cutter scaffold can
   * remain mostly tick-only.
   */
  labelRestrictionEnzymes?: readonly (Enzyme | string)[];
  /**
   * Controls whether the force-directed label solver runs after the
   * cascade/fan-out pass:
   *   - `false`  → never run (cascade only, original behaviour)
   *   - `true`   → always run, even if no residual overlaps
   *   - `'auto'` → run only when the cascade leaves residual bounding-box
   *                overlaps (default)
   */
  useForceDirectedLabels?: boolean | "auto";
  /**
   * Tuning parameters for the force-directed solver.
   * Only relevant when `useForceDirectedLabels` is `true` or `'auto'`.
   */
  labelSolver?: LabelSolverOptions;
  /**
   * Lay out restriction-enzyme name labels at all. Default `true`.
   *
   * When `false` the layout produces NO enzyme labels (restriction ticks and
   * `restrictionSites` are untouched), so `computeExtents` stops reserving
   * their boxes. Narrow hosts pass `false`: enzyme label text is sized in
   * layout units, so below roughly a 480px host it paints under 9px — noise
   * rather than information — while the reserved margin still shrinks the
   * ring that the reader can actually use.
   */
  enzymeLabels?: boolean;
  /** Maximum enzyme names after placement; unique cutters keep first claim. */
  enzymeLabelLimit?: number;
  /**
   * Host frame, in layout units, that feature labels must stay inside.
   * Default `null` (no frame).
   *
   * An external label that would push the extents past the frame slides
   * inward, then steps along the frame's long axis into free space beside the
   * ring; one that still cannot fit is dropped. A narrow workbench pane passes
   * its box so the ring fills the short edge instead of shrinking to buy side
   * margin for text. `completeCircularLabels` also fits cutter names here.
   */
  labelFrame?: { width: number; height: number } | null;
  /** The Fit frame a zoomed map keeps: a name outside it is hidden rather than shrinking the map. */
  fitExtents?: { minX: number; minY: number; width: number; height: number } | null;
  /** Place feature and visible cutter names together in the bounded Workbench frame. */
  completeCircularLabels?: boolean;
  /** The Workbench: a "+N" line counts sites and takes the noun where it fits. Exports keep the count of names. */
  cutMoreSites?: boolean;
  /**
   * Layout units per screen CSS pixel of label text (default 1). Only read
   * with `completeCircularLabels` and a `labelFrame`. The Workbench map passes
   * `unitsPerPx / zoom`, so names keep one painted size at every zoom while
   * the ring grows: zooming in gives the same text more room. Every label
   * metric, gap and leader offset scales with it, and the renderer sizes
   * label text by the same factor (`LayoutResult.labelScale`).
   */
  labelScale?: number;
  /**
   * Library primer binding sites to draw as thin arrows inside the feature
   * ring (see `scanRecordPrimerSites`). Default: none.
   */
  primerSites?: readonly MapPrimerSite[];
}

// ────────────────────────────────────────────────────────────────────────────
// Parse result
// ────────────────────────────────────────────────────────────────────────────

export interface ParseError {
  message: string;
  /** If known, the line number in the source block (1-based). */
  line?: number;
}

export type ParseResult =
  | { ok: true; plasmid: Plasmid }
  | { ok: false; errors: ParseError[] };
