import { formatBp } from "./format-range";
/**
 * layout.ts — pure math for the circular plasmid map.
 *
 * No DOM. No bio. No side effects. Given a validated `Plasmid` and some layout
 * options, returns a `LayoutResult` that render.ts can turn directly into SVG.
 *
 * # Angle convention
 * Base pair 1 sits at the 12 o'clock position and angles increase clockwise
 * in the rendered SVG. In math this is:
 *
 *     θ(bp) = (bp - 1) / length * 2π  -  π/2
 *
 * A point on a circle of radius r centered at (cx, cy) at angle θ is:
 *
 *     (cx + r·cos(θ), cy + r·sin(θ))
 *
 * This works correctly despite SVG's flipped y axis: at θ = -π/2 (the "top"),
 * sin = -1, so y = cy - r (smaller y = higher on screen). Going θ = -π/2 →
 * 0 → π/2 → π traces clockwise in the rendered view.
 *
 * # Feature arc shape
 * Each feature is a filled polygon shaped like a thick ring segment with an
 * arrow head at the leading end:
 *
 *   - Strand +1: arrow points in the direction of increasing bp (at θ_end).
 *   - Strand -1: arrow points in the direction of decreasing bp (at θ_start).
 *   - Strand  0: no arrow, plain ring segment.
 *
 * The body of the arc is shortened by `arrowAngle` on the leading side to
 * make room for the triangular tip. If the feature's angular span is too
 * small to fit an arrow, we fall back to a plain segment.
 *
 * Origin-wrapping features (circular plasmids, `end < start`) are split into
 * two sub-segments: [start, length] and [1, end]. Only the leading sub-segment
 * (per strand) carries the arrow.
 *
 * # Label de-crowding
 * Three passes:
 *   A) place each label at the midpoint angle of its feature, radius = labelBaseRadius,
 *      with anchor / baseline chosen per quadrant.
 *   B) walk labels by angle; if a label's bounding box overlaps its neighbor,
 *      push it radially outward by `labelPushStep`. Up to `labelMaxRings` push-outs.
 *      Two walks (forward then backward) to catch late-breaking collisions.
 *   C) any label whose final radius exceeds its baseline radius gets a leader
 *      line drawn from the outer ring to the label anchor.
 */

import type {
  ArcSegment,
  FeatureArc,
  Feature,
  LabelSolverMeta,
  LabelSolverOptions,
  LayoutOptions,
  LayoutResult,
  MapGeometry,
  MeasuredNameInk,
  Plasmid,
  RenderedCenter,
  RenderedEnzymeLabel,
  RenderedEnzymeOverflow,
  RenderedFeature,
  RenderedLabel,
  RenderedPrimer,
  RenderedPrimerLabel,
  RenderedRestrictionSite,
  RenderedTick,
  Strand,
  Viewport,
} from "./types";
import type { MapPrimerSite } from "./primer-binding-scan";
import { DEFAULT_VIEWPORT, FEATURE_ARC, clampScale } from "./types";
import { isWholeRecordSourceFeature } from "./display-features";
import { enzymeTextWidth, fitMapText, mapTextWidth, graphemes, NAME_BAND_CLEARANCE_PX, nameFitsBand, wrapGraphemeWords } from "../util/graphemes";
import { colorVarForFeature, strokeVarForType } from "./colors";
import { resolveFeatureShape } from "./feature-shapes";
import {
  enzymeSetFingerprint,
  resolveEnzymeSelection,
  recognitionOnlySiteDescription,
  restrictionRecognitionSpan,
  uniqueCutters,
  type Enzyme,
  type RestrictionSite,
} from "./restrict";
import {
  clearRestrictionSiteCache,
  getCachedRestrictionSites,
} from "./restriction-site-cache";
import {
  cutMoreText,
  layoutCutterColumns,
  layoutEnzymeLeaderLabels,
  type CutterColumnResult,
  type EnzymeLeaderLabelCandidate,
} from "./enzyme-label-layout";
import {
  relativeRestrictionTypeIIsCutOffset,
  restrictionCutGeometry,
  restrictionCutId,
  type RestrictionCutGeometry,
} from "./digest";
import {
  assignFeatureLanes,
  countLanes,
  type LaneSpan,
} from "./feature-stack";

// ────────────────────────────────────────────────────────────────────────────
// Option defaults
// ────────────────────────────────────────────────────────────────────────────

/** Ring radius fraction used by the workbench full Map AND its PNG/SVG export.
 *  Below the 0.40 default so a cloning-site cluster near 12 or 6 o'clock can
 *  stack its cut names in rows above or below the ring on short leaders.
 *  Shared so the exported image matches the on-screen full Map. */
export const WORKBENCH_FULL_MAP_RING_FRACTION = 0.34;
/** The full map's ring where the cutter columns cannot run. */
const UNFRAMED_FULL_MAP_RING_FRACTION = 0.46;

const DEFAULTS: Required<LayoutOptions> = {
  drawingSize: Number.POSITIVE_INFINITY,
  showSourceFeature: false,
  width: 640,
  height: 640,
  ringThickness: 16,
  ringRadiusFraction: 0.4,
  arrowAngleDeg: 4,
  arrowRise: 5,
  labelGap: 22,
  labelPushStep: 20,
  labelMaxRings: 6,
  labelCharWidth: 6.0,
  featureLabelWidths: Object.freeze({}),
  featureLabelInk: Object.freeze({}),
  circularLabelPriorityIds: Object.freeze([]),
  circularLabelSelectedId: null,
  circularLabelExclusions: Object.freeze([]),
  circularTitleClearance: 0,
  labelHeight: 14,
  squareExtents: true,
  rotationDeg: 0,
  tickStepBp: 0, // 0 = auto
  majorEvery: 5,
  restrictionMode: "unique",
  restrictionEnzymes: undefined as unknown as readonly (Enzyme | string)[],
  precomputedRestrictionSites: undefined as unknown as RestrictionSite[],
  showAllEnzymeLabels: false,
  labelRestrictionEnzymes: undefined as unknown as readonly (Enzyme | string)[],
  viewport: DEFAULT_VIEWPORT,
  useForceDirectedLabels: "auto",
  labelSolver: {},
  enzymeLabels: true,
  enzymeLabelLimit: Number.POSITIVE_INFINITY,
  labelFrame: null,
  fitExtents: null,
  completeCircularLabels: false,
  cutMoreSites: false,
  labelScale: 1,
  primerSites: Object.freeze([]) as readonly MapPrimerSite[],
};

// ── Viewport-adaptive tick density ──────────────────────────────────────────
//
// At 1× zoom, baseTickEvery is the normal value (500 or 1000 bp).
// At higher zoom, effective step = baseTickEvery / scale, rounded to the
// nearest "nice" step: 100, 200, 500, 1000, 2000, 5000.
const NICE_STEPS = [100, 200, 500, 1000, 2000, 5000, 10000];

/**
 * Round `raw` bp to the nearest "nice" tick step from NICE_STEPS.
 * Clamps to the range [NICE_STEPS[0], NICE_STEPS[last]].
 */
export function niceTickStep(raw: number): number {
  if (raw <= NICE_STEPS[0]) return NICE_STEPS[0];
  if (raw >= NICE_STEPS[NICE_STEPS.length - 1]) return NICE_STEPS[NICE_STEPS.length - 1];
  // Find the step whose midpoint is closest to raw.
  let best = NICE_STEPS[0];
  let bestDiff = Math.abs(Math.log(raw) - Math.log(best));
  for (const s of NICE_STEPS) {
    const diff = Math.abs(Math.log(raw) - Math.log(s));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = s;
    }
  }
  return best;
}

/**
 * Compute the minimum feature angular span (in degrees) below which a
 * label is suppressed. Formula: 2 / scale, bounded to [0.25, 8].
 * At scale=1 → 2°, scale=2 → 1°, scale=0.5 → 4°.
 */
export function minLabelAngleDeg(scale: number): number {
  return Math.max(0.25, Math.min(8, 2 / scale));
}

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const FEATURE_ARROW_CAP_MIN_PX = 4.5;
const FEATURE_ARROW_CAP_THICKNESS_MIN = 0.62;
const FEATURE_ARROW_CAP_THICKNESS_MAX = 0.7;
const FEATURE_ARROW_CAP_MAX_SPAN_FRACTION = 0.24;
const FEATURE_LANE_GAP = 3;
const FEATURE_LANE_MIN_THICKNESS = 6;
const FEATURE_LANE_MIN_INNER_FRACTION = 0.54;
/** Clear space between in-band text and each feature cap/arrowhead. */
const IN_BAND_LABEL_END_INSET_PX = 11;
/** Extra path length around the glyph run so centered text never kisses a cap. */
const IN_BAND_LABEL_PATH_PAD_PX = 8;
/** 10 px compact label plus its 1.25 px contrast edge. */
const IN_BAND_LABEL_VISUAL_HEIGHT_PX = 11.5;
/** Painted size of a name on its arc: 11 px on the Workbench's complete-label map (styles.css), 12 px elsewhere. */
const IN_BAND_LABEL_FONT_PX = 12;
const IN_BAND_LABEL_FONT_PX_COMPLETE = 11;
/** Curved text spanning more than this becomes hard to scan; use a leader. */
const IN_BAND_LABEL_MAX_PATH_SPAN = Math.PI * 0.9;
// Staggered arcs need enough lanes to separate dense annotations,
// but an unbounded stack collapses toward the center and reads as clutter.
const CIRCULAR_FEATURE_MAX_LANES = 6;

// Small coordinate formatter — keeps SVG d strings compact.
function fmt(n: number): string {
  // Guard -0 and NaN
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 1000) / 1000;
  return rounded === 0 ? "0" : rounded.toString();
}

// ────────────────────────────────────────────────────────────────────────────
// Label solver LRU cache
// ────────────────────────────────────────────────────────────────────────────
// The force-directed solver is O(N^2 * iterations) and dominates pan/zoom
// cost for plasmids with many features. We memoize its output using an
// LRU cache keyed by feature identity, viewport scale bucket, label geometry,
// and solver tuning knobs.

const LABEL_SOLVER_CACHE_MAX = 16;
const LABEL_TEXT_ELLIPSIS = "…";
const FEATURE_LABEL_CULL_PADDING = 1.5;

/** Cached solver result: the final RenderedLabel array and optional meta. */
interface LabelSolverCacheValue {
  labels: RenderedLabel[];
  labelSolverMeta: LabelSolverMeta | undefined;
}

/** Module-level LRU cache shared across all PlasmidView instances. */
const labelSolverCache = new Map<string, LabelSolverCacheValue>();

/**
 * Compute the cache key for the label solver.
 *
 * The scale bucket intentionally groups tiny zoom deltas together, but all
 * layout-affecting label and solver options must stay part of the key. Reusing
 * a 10-iteration solve for a later 120-iteration call leaves stale metadata and
 * visibly different label positions.
 */
function labelSolverCacheKey(
  features: RenderedFeature[],
  scale: number,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): string {
  // Robust 53-bit hash: combine feature count + per-feature (start, end,
  // strand, type-first-char, name length) with distinct primes. Collisions
  // between fixtures that happen to share a feature count are unlikely.
  let hashHi = features.length & 0xffffffff;
  let hashLo = 0;
  for (const f of features) {
    const s = f.source;
    const typeCode = s.type.length > 0 ? s.type.charCodeAt(0) : 0;
    const idHash = stableStringHash(s.id ?? "");
    const nameHash = stableStringHash(s.name);
    hashHi = (hashHi * 31 + s.start) | 0;
    hashHi = (hashHi * 37 + s.end) | 0;
    hashHi = (hashHi * 39 + idHash) | 0;
    hashLo = (hashLo * 41 + (s.strand + 2)) | 0;
    hashLo = (hashLo * 43 + typeCode) | 0;
    hashLo = (hashLo * 47 + nameHash) | 0;
    if (opts.featureLabelWidths) {
      hashLo = (hashLo * 53 + stableStringHash(String(opts.featureLabelWidths[s.name] ?? ""))) | 0;
    }
    // Measured ink decides which names fit their band, and so which are shortened; absent, the key is unchanged.
    const ink = opts.featureLabelInk && Object.prototype.hasOwnProperty.call(opts.featureLabelInk, s.name)
      ? opts.featureLabelInk[s.name] : undefined;
    if (ink) hashLo = (hashLo * 59 + stableStringHash(`${ink.width},${ink.ascent},${ink.descent},${ink.fontPx}`)) | 0;
  }
  const bucket = Math.floor(Math.log2(Math.max(scale, 1e-9)));
  // Options + geometry matter too: different widths, solver modes, or
  // useForceDirectedLabels flags must not share cached results.
  const fd = opts.useForceDirectedLabels === false
    ? "no"
    : opts.useForceDirectedLabels === true
      ? "on"
      : "au";
  const solver = opts.labelSolver ?? {};
  const solverKey = [
    solver.iterations ?? 120,
    solver.anchorSpringK ?? 0.08,
    solver.repulsionStrength ?? 1.2,
    solver.outwardBias ?? 0.04,
    solver.convergenceThreshold ?? 0.5,
  ].join(",");
  const labelKey = [
    opts.labelGap,
    opts.labelPushStep,
    opts.labelMaxRings,
    opts.labelCharWidth,
    opts.labelHeight,
  ].join(",");
  const geoKey = [
    geo.width,
    geo.height,
    geo.cx,
    geo.cy,
    geo.ringOuter,
    geo.labelBaseRadius,
    geo.rotationDeg ?? 0,
  ].join(",");
  return `${hashHi}|${hashLo}|${bucket}|${fd}|${geoKey}|${labelKey}|${solverKey}`;
}

function stableStringHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function getLabelSolverCache(key: string): LabelSolverCacheValue | undefined {
  if (!labelSolverCache.has(key)) return undefined;
  // Move to end (most recently used).
  const value = labelSolverCache.get(key)!;
  labelSolverCache.delete(key);
  labelSolverCache.set(key, value);
  return value;
}

function setLabelSolverCache(key: string, value: LabelSolverCacheValue): void {
  if (labelSolverCache.size >= LABEL_SOLVER_CACHE_MAX) {
    // Evict the oldest (first) entry.
    const oldest = labelSolverCache.keys().next().value;
    if (oldest !== undefined) labelSolverCache.delete(oldest);
  }
  labelSolverCache.set(key, value);
}

/**
 * Clear the label solver LRU cache. Call on plugin unload or in tests.
 */
export function clearLabelSolverCache(): void {
  labelSolverCache.clear();
}

/** Feature count above which the force-directed solver is skipped. */
const FORCE_SOLVER_FEATURE_CAP = 30;

// ────────────────────────────────────────────────────────────────────────────
// Geometry cache
// ────────────────────────────────────────────────────────────────────────────
// Feature shapes and restriction sites are viewport-independent — they
// depend only on the plasmid data and restriction mode. Caching them
// avoids recomputing O(N) arc paths on every pan/zoom event.
interface GeometryCacheEntry {
  /** Exact biological inputs that defend the bounded cache-key hashes. */
  sequence: string | undefined;
  featureSignature: string;
  precomputedRestrictionSignature: string;
  geometry: MapGeometry;
  rendered: RenderedFeature[];
  restrictionSites: RenderedRestrictionSite[];
}
const geometryCache = new Map<string, GeometryCacheEntry>();
const GEOMETRY_CACHE_MAX = 10;

interface SequenceFingerprintEntry {
  sequence: string;
  fingerprint: string;
}
const sequenceFingerprintCache: SequenceFingerprintEntry[] = [];
const SEQUENCE_FINGERPRINT_CACHE_MAX = 8;

function sequenceFingerprint(sequence: string | undefined): string {
  if (!sequence) return "no-sequence";
  for (let i = 0; i < sequenceFingerprintCache.length; i++) {
    const entry = sequenceFingerprintCache[i];
    if (entry.sequence === sequence) return entry.fingerprint;
  }
  let hash = 5381;
  for (let i = 0; i < sequence.length; i++) {
    hash = ((hash << 5) + hash + sequence.charCodeAt(i)) | 0;
  }
  const fingerprint = `${sequence.length}:${(hash >>> 0).toString(16)}`;
  if (sequenceFingerprintCache.length >= SEQUENCE_FINGERPRINT_CACHE_MAX) {
    sequenceFingerprintCache.shift();
  }
  sequenceFingerprintCache.push({ sequence, fingerprint });
  return fingerprint;
}

interface CachedFeatureSummary {
  length: number;
  items: Feature[];
  ids: Array<string | undefined>;
  names: string[];
  starts: Int32Array;
  ends: Int32Array;
  strands: Int8Array;
  types: string[];
  colors: Array<string | undefined>;
  shapes: Array<string | undefined>;
  uniprots: Array<string | undefined>;
  sources: Array<string | undefined>;
  notes: Array<string | undefined>;
  signature: string;
  fingerprint: string;
}

const featureSummaryCache = new WeakMap<readonly Feature[], CachedFeatureSummary>();

/**
 * Length-safe, canonical serialization of every field in the Feature model,
 * memoized on array identity while validating scalar fields against in-place
 * mutations.
 *
 * Keep the exact signature on the cache entry as a collision check: the map
 * key uses only a bounded fingerprint so large feature tables do not become
 * equally large Map keys. Tuple positions make delimiters inside user-authored
 * ids, names, notes, or accessions unambiguous.
 */
function featureSignatureSummary(features: readonly Feature[]): { signature: string; fingerprint: string } {
  const cached = featureSummaryCache.get(features);
  const len = features.length;
  if (cached && cached.length === len) {
    let unchanged = true;
    for (let i = 0; i < len; i++) {
      const f = features[i];
      if (
        f !== cached.items[i]
        || f.id !== cached.ids[i]
        || f.name !== cached.names[i]
        || f.start !== cached.starts[i]
        || f.end !== cached.ends[i]
        || f.strand !== cached.strands[i]
        || f.type !== cached.types[i]
        || f.color !== cached.colors[i]
        || f.shape !== cached.shapes[i]
        || f.uniprot !== cached.uniprots[i]
        || f.source !== cached.sources[i]
        || f.notes !== cached.notes[i]
      ) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) {
      return { signature: cached.signature, fingerprint: cached.fingerprint };
    }
  }

  const items = new Array<Feature>(len);
  const ids = new Array<string | undefined>(len);
  const names = new Array<string>(len);
  const starts = new Int32Array(len);
  const ends = new Int32Array(len);
  const strands = new Int8Array(len);
  const types = new Array<string>(len);
  const colors = new Array<string | undefined>(len);
  const shapes = new Array<string | undefined>(len);
  const uniprots = new Array<string | undefined>(len);
  const sources = new Array<string | undefined>(len);
  const notes = new Array<string | undefined>(len);
  const tuples = new Array<unknown[]>(len);

  for (let i = 0; i < len; i++) {
    const f = features[i];
    items[i] = f;
    ids[i] = f.id;
    names[i] = f.name;
    starts[i] = f.start;
    ends[i] = f.end;
    strands[i] = f.strand;
    types[i] = f.type;
    colors[i] = f.color;
    shapes[i] = f.shape;
    uniprots[i] = f.uniprot;
    sources[i] = f.source;
    notes[i] = f.notes;
    tuples[i] = [
      f.id,
      f.name,
      f.start,
      f.end,
      f.strand,
      f.type,
      f.color,
      f.shape,
      f.uniprot,
      f.source,
      f.notes,
    ];
  }

  const signature = JSON.stringify(tuples);
  const fingerprint = `${signature.length}:${stableStringHash(signature).toString(16)}`;
  featureSummaryCache.set(features, {
    length: len,
    items,
    ids,
    names,
    starts,
    ends,
    strands,
    types,
    colors,
    shapes,
    uniprots,
    sources,
    notes,
    signature,
    fingerprint,
  });
  return { signature, fingerprint };
}

function geometryCacheKey(
  plasmid: Plasmid,
  opts: Required<LayoutOptions>,
  featureFp: string,
  precomputedFp: string,
): string {
  return `${plasmid.length}|${plasmid.topology}|${featureFp}|${sequenceFingerprint(plasmid.sequence)}|${opts.width}x${opts.height}x${opts.ringThickness}x${opts.ringRadiusFraction}x${opts.labelGap}|${opts.arrowAngleDeg}|rot:${opts.rotationDeg}|source:${opts.showSourceFeature}|${opts.restrictionMode}|${restrictionEnzymeFingerprint(opts)}|${precomputedFp}`;
}

function restrictionEnzymeFingerprint(opts: Required<LayoutOptions>): string {
  if (opts.restrictionEnzymes === undefined) return "common";
  return enzymeSetFingerprint(resolveEnzymeSelection(opts.restrictionEnzymes, []));
}

interface CachedRestrictionSummary {
  length: number;
  positions: Int32Array;
  strands: Int8Array;
  siteEnzymes: Enzyme[];
  uniqueEnzymes: Array<{ enzyme: Enzyme; definition: string }>;
  signature: string;
  fingerprint: string;
}

const precomputedRestrictionSummaryCache = new WeakMap<readonly RestrictionSite[], CachedRestrictionSummary>();

function precomputedRestrictionSummary(
  sites: readonly RestrictionSite[] | undefined,
): { signature: string; fingerprint: string } {
  if (!sites) return { signature: "scan", fingerprint: "scan" };
  const len = sites.length;
  if (len === 0) return { signature: "", fingerprint: "empty-sites" };

  const cached = precomputedRestrictionSummaryCache.get(sites);
  if (cached && cached.length === len) {
    let unchanged = true;
    for (let i = 0; i < cached.uniqueEnzymes.length; i++) {
      const entry = cached.uniqueEnzymes[i];
      if (enzymeSetFingerprint([entry.enzyme]) !== entry.definition) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) {
      for (let i = 0; i < len; i++) {
        const s = sites[i];
        if (
          s.position !== cached.positions[i]
          || s.strand !== cached.strands[i]
          || s.enzyme !== cached.siteEnzymes[i]
        ) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) {
      return { signature: cached.signature, fingerprint: cached.fingerprint };
    }
  }

  const enzymes = new Map<Enzyme, string>();
  const uniqueEnzymes: Array<{ enzyme: Enzyme; definition: string }> = [];
  const positions = new Int32Array(len);
  const strands = new Int8Array(len);
  const siteEnzymes = new Array<Enzyme>(len);
  const parts = new Array<string>(len);

  for (let i = 0; i < len; i++) {
    const site = sites[i];
    positions[i] = site.position;
    strands[i] = site.strand;
    siteEnzymes[i] = site.enzyme;
    let definition = enzymes.get(site.enzyme);
    if (definition === undefined) {
      definition = enzymeSetFingerprint([site.enzyme]);
      enzymes.set(site.enzyme, definition);
      uniqueEnzymes.push({ enzyme: site.enzyme, definition });
    }
    parts[i] = `${definition}:${site.position}:${site.strand}`;
  }

  parts.sort();
  const signature = parts.join("|");
  let hash = 5381;
  for (let i = 0; i < signature.length; i++) {
    hash = ((hash << 5) + hash + signature.charCodeAt(i)) | 0;
  }
  const fingerprint = `${len}:${(hash >>> 0).toString(16)}`;
  precomputedRestrictionSummaryCache.set(sites, {
    length: len,
    positions,
    strands,
    siteEnzymes,
    uniqueEnzymes,
    signature,
    fingerprint,
  });
  return { signature, fingerprint };
}

function getGeometryCache(
  key: string,
  sequence: string | undefined,
  exactFeatureSignature: string,
  precomputedSignature: string,
): GeometryCacheEntry | undefined {
  const entry = geometryCache.get(key);
  if (
    !entry
    || entry.sequence !== sequence
    || entry.featureSignature !== exactFeatureSignature
    || entry.precomputedRestrictionSignature !== precomputedSignature
  ) return undefined;
  // Move to end (most recently used).
  geometryCache.delete(key);
  geometryCache.set(key, entry);
  return entry;
}

function setGeometryCache(key: string, entry: GeometryCacheEntry): void {
  if (geometryCache.has(key)) {
    geometryCache.delete(key);
  } else if (geometryCache.size >= GEOMETRY_CACHE_MAX) {
    // Evict the oldest (first) entry.
    const oldest = geometryCache.keys().next().value;
    if (oldest !== undefined) geometryCache.delete(oldest);
  }
  geometryCache.set(key, entry);
}

/**
 * Clear the viewport-independent geometry cache (for example, on plugin
 * unload or in tests).
 */
export function clearGeometryCache(): void {
  geometryCache.clear();
  sequenceFingerprintCache.length = 0;
  clearRestrictionSiteCache();
}

/** Clear only the sequence/enzyme restriction scan cache. */
export function clearRestrictionScanCache(): void {
  clearRestrictionSiteCache();
}

// ────────────────────────────────────────────────────────────────────────────
// Main entry
// ────────────────────────────────────────────────────────────────────────────

export function computeLayout(
  plasmid: Plasmid,
  userOpts: LayoutOptions = {},
): LayoutResult {
  const steps = computeLayoutSteps(plasmid, userOpts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Identical geometry, with yield points for large live Digest overlays. */
export function* computeLayoutSteps(
  plasmid: Plasmid, userOpts: LayoutOptions = {},
): Generator<void, LayoutResult> {
  const opts = resolveOptions(userOpts, plasmid);
  const { signature: exactFeatureSignature, fingerprint: exactFeatureFingerprint } =
    featureSignatureSummary(plasmid.features);
  yield;
  const { signature: precomputedSignature, fingerprint: precomputedFingerprint } =
    precomputedRestrictionSummary(opts.precomputedRestrictionSites);
  yield;
  const cacheKey = geometryCacheKey(
    plasmid,
    opts,
    exactFeatureFingerprint,
    precomputedFingerprint,
  );
  yield;
  const cached = getGeometryCache(
    cacheKey,
    plasmid.sequence,
    exactFeatureSignature,
    precomputedSignature,
  );

  let geometry: MapGeometry;
  let rendered: RenderedFeature[];
  let restrictionSites: RenderedRestrictionSite[];

  if (cached) {
    geometry = cached.geometry;
    // Geometry is reusable, but callers should still observe the Feature
    // objects from the current plasmid input rather than references retained
    // by a previous equal-valued input.
    rendered = cached.rendered.map((feature) => ({
      ...feature,
      source: plasmid.features[feature.yamlIndex] ?? feature.source,
    }));
    restrictionSites = cached.restrictionSites;
  } else {
    geometry = computeGeometry(opts);
    const featureLanePlan = computeCircularFeatureLanePlan(plasmid, opts.showSourceFeature);
    // IMPORTANT: we capture the YAML index at map time (BEFORE filtering) so
    // edit/delete can target the right line in the source even if some features
    // are dropped for zero-span reasons.
    rendered = plasmid.features
      .map((feature, idx) => !opts.showSourceFeature && isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology)
        ? null
        : renderFeatureShape(feature, idx, plasmid, geometry, opts, featureLanePlan))
      .filter((f): f is RenderedFeature => f !== null);
    rendered = disambiguateRenderedFeatureIds(rendered);
    yield;
    restrictionSites = yield* computeRestrictionSiteLayout(plasmid, geometry, opts);
    setGeometryCache(cacheKey, {
      sequence: plasmid.sequence,
      featureSignature: exactFeatureSignature,
      precomputedRestrictionSignature: precomputedSignature,
      geometry,
      rendered,
      restrictionSites,
    });
  }

  // Library primers ride a thin lane just inside the feature lanes. They are
  // cheap to lay out and change with the library, so they skip the cache.
  const { primers, primerOverflow } = computePrimerArrows(opts.primerSites, plasmid, geometry, rendered);
  // One binding site, one glyph and one name: a primer_bind feature that a
  // drawn library primer matches (same strand, each end within 2 bp) leaves
  // the map to the primer. The Features table and sequence keep it.
  if (primers.length) rendered = rendered.filter(feature => feature.source.type !== "primer_bind" || !primers.some(primer =>
    primer.strand === feature.source.strand && Math.abs(primer.start - feature.source.start) <= 2
      && Math.abs(primer.end - feature.source.end) <= 2));
  yield;

  const vp: Viewport = opts.viewport ?? DEFAULT_VIEWPORT;
  const scale = clampScale(vp.scale);
  const renderedForLabels = selectLabelCandidates(
    rendered,
    plasmid,
    scale,
    geometry.rotationDeg,
  );

  // Workbench Fit: one bounded frame holds feature and cutter names. Its label
  // text keeps one painted size at every zoom (`labelScale`), so every label
  // metric below is scaled into layout units, and names are placed only in
  // the part of the frame the viewport shows.
  const completeFrame = !!(opts.completeCircularLabels && opts.labelFrame);
  const labelScale = completeFrame ? sanitizeLabelScale(opts.labelScale) : 1;
  const labelOpts = labelScale === 1 ? opts : scaleLabelMetrics(opts, labelScale);
  const completeExtents = completeFrame ? completeFrameExtents(geometry, opts) : null;

  // Viewport-based ring count: more rings when zoomed in (more real estate).
  const ringCount = scale >= 4 ? 4 : scale >= 2 ? 3 : 2;
  const adaptedOpts: Required<LayoutOptions> = {
    ...labelOpts,
    labelMaxRings: Math.max(opts.labelMaxRings, ringCount),
  };

  // Compute feature labels BEFORE ticks so we can suppress tick labels that
  // would overlap with a feature label — tick labels are lowest priority.
  // Complete-frame maps place every non-in-band name through
  // `placeCompleteCircularLabels` below, so skip the external cascade and
  // force-directed solver and construct only the initial arc-label inputs.
  let solvedLabels: RenderedLabel[];
  let labelSolverMeta: LabelSolverMeta | undefined;
  if (completeFrame) {
    solvedLabels = buildCompleteFrameInitialLabels(
      renderedForLabels,
      plasmid,
      geometry,
      adaptedOpts,
    );
    labelSolverMeta = undefined;
  } else {
    const solved = computeLabelsWithSolver(
      renderedForLabels,
      plasmid,
      geometry,
      adaptedOpts,
    );
    solvedLabels = solved.labels;
    labelSolverMeta = solved.labelSolverMeta;
  }
  yield;
  const mixedHierarchyLabels = placeEligibleLabelsInBand(
    solvedLabels,
    renderedForLabels,
    plasmid,
    geometry,
    adaptedOpts,
  );
  let labels = completeFrame
    ? mixedHierarchyLabels
    : fitLabelsToFrame(expandLabelsIntoFreeSpace(cullOverlappingFeatureLabels(
      mixedHierarchyLabels,
      renderedForLabels,
      plasmid,
      adaptedOpts,
    ), renderedForLabels, adaptedOpts), geometry, adaptedOpts);

  if (completeFrame) {
    const labelled = new Set(labels.map((label) => label.featureId));
    for (const feature of rendered) {
      if (labelled.has(feature.id)) continue;
      const theta = bpToAngle(featureMidpointBp(feature.source, plasmid.length), plasmid.length, geometry.rotationDeg);
      const [x, y] = pointOnCircle(geometry.cx, geometry.cy, geometry.labelBaseRadius, theta);
      labels.push({ featureId: feature.id, text: feature.source.name, x, y,
        ...anchorForAngle(theta), placement: "external", leaderPathD: null,
        leaderStartRadius: feature.featureOuterRadius ?? geometry.ringOuter });
    }
  }

  // The bounded Workbench has its own joint feature/cutter placement below.
  let marginEnzymeLabels: RenderedEnzymeLabel[] | undefined;
  if (!opts.labelFrame && (Math.min(opts.width, opts.height) >= DEFAULTS.width || Number.isFinite(opts.drawingSize)) && scale === 1) {
    // Reserve cutter clusters before recovering second-tier feature
    // names. Single cutters use the remaining margin after feature placement.
    const inBand = labels.filter((label) => label.placement === "in-band");
    const groups = opts.enzymeLabels === false || opts.enzymeLabelLimit <= 0 ? [] : computeEnzymeLabelLayout(
      restrictionSites, inBand, geometry, opts, [], opts.drawingSize >= 1000).filter((label) => (label.memberCount ?? 1) >= 3);
    if (labels.length === rendered.length && opts.drawingSize >= 1000) marginEnzymeLabels = opts.enzymeLabels === false
      ? [] : computeEnzymeLabelLayout(restrictionSites, labels, geometry, opts);
    // A complete feature layout may have crowded every MCS name out. Reserve
    // those groups first and let the secondary feature names use other rows.
    if (groups.length && !marginEnzymeLabels?.some((label) => (label.memberCount ?? 1) >= 3)) {
      marginEnzymeLabels = clearMarginEnzymeLeaders(groups, inBand, geometry, opts, []);
    }
    labels = recoverMarginFeatureLabels(labels, rendered, plasmid, geometry, opts, marginEnzymeLabels ?? []);
    if (groups.length && labels.length < rendered.length) {
      const forward = recoverMarginFeatureLabels(labels, rendered, plasmid, geometry, opts, marginEnzymeLabels ?? [], true);
      if (forward.length > labels.length) labels = forward;
    }
    if (labels.length < rendered.length && (rendered.length <= 30 || groups.length > 0)) {
      for (const radialRoute of [true, false]) {
        const stacked = stackMarginFeatureLabels(labels, rendered, plasmid, geometry, opts, marginEnzymeLabels ?? [], radialRoute);
        if (stacked.labels.length > labels.length && stacked.enzymeLabels.length === (marginEnzymeLabels?.length ?? 0)) {
          labels = stacked.labels;
          if (marginEnzymeLabels !== undefined) marginEnzymeLabels = stacked.enzymeLabels;
        }
        if (labels.length === rendered.length) break;
      }
    }
  }

  // A zoomed map keeps its Fit frame, so a name admitted (or culled) by the
  // zoomed solve never resizes the frame and the map. A name a pan cannot
  // reach (a quarter view past the frame's edge) is hidden.
  const fit = completeFrame || scale === 1 ? null : opts.fitExtents;
  const inFit = (b: LabelBox) => {
    const gx = fit!.width / scale / 4, gy = fit!.height / scale / 4;
    return b.x >= fit!.minX - gx && b.y >= fit!.minY - gy && b.x + b.w <= fit!.minX + fit!.width + gx && b.y + b.h <= fit!.minY + fit!.height + gy;
  };
  // A name on its band that the view cuts slides along the band into the view, where the band allows.
  const view = fit && visibleLabelWindow(fit, vp);
  if (fit) labels = labels.filter((label) => inFit(estimateLabelBox(label, labelOpts))).map((label) => {
    const feature = label.placement === "in-band" && rendered.find((f) => f.id === label.featureId);
    return feature && inBandLabelInWindow(label, feature, plasmid, geometry, opts, view!) || label;
  });
  // Ring numbers go inside the lanes; one that has to go outside keeps clear
  // of the feature names and their leaders.
  let labelBoxes = labels.map((l) => estimateLabelBox(l, labelOpts));
  let finalLabelSolverMeta = labelSolverMeta
    ? { ...labelSolverMeta, finalOverlapPairs: countOverlapPairs(labelBoxes) }
    : undefined;

  let ticks = completeFrame
    ? [] : computeTicks(plasmid, geometry, opts, rendered, { labelBoxes, labels, primers });
  const tickLabelBoxes = ticks
    .map((tick) => tickNumberBox(tick, 1))
    .filter((box): box is LabelBox => box !== null);

  // Enzyme labels are laid out AFTER the geometry cache lookup on every call,
  // so this flag never participates in `geometryCacheKey` (the cache stores
  // geometry, features, and restriction sites only). Restriction sites — and
  // therefore `precomputedRestrictionSignature` — are computed above and stay
  // identical either way; only the name labels and the extents they reserve
  // are dropped.
  let enzymeLabels = opts.enzymeLabels === false || completeFrame
    ? []
    : marginEnzymeLabels ?? computeEnzymeLabelLayout(
      restrictionSites,
      labels,
      geometry,
      opts,
      tickLabelBoxes,
    );
  if (marginEnzymeLabels?.length) {
    const reserved = new Set(marginEnzymeLabels.flatMap((label) => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])));
    const remaining = computeEnzymeLabelLayout(restrictionSites, labels, geometry, opts, tickLabelBoxes)
      .filter((label) => !(label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])).some((id) => reserved.has(id)));
    enzymeLabels = [...marginEnzymeLabels, ...clearMarginEnzymeLeaders(remaining, labels, geometry, opts, tickLabelBoxes, marginEnzymeLabels)];
  }
  if (!opts.labelFrame && marginEnzymeLabels === undefined
    && (Math.min(opts.width, opts.height) >= DEFAULTS.width || Number.isFinite(opts.drawingSize)) && scale === 1) {
    enzymeLabels = clearMarginEnzymeLeaders(enzymeLabels, labels, geometry, opts, tickLabelBoxes);
  }
  if (Number.isFinite(opts.enzymeLabelLimit) && enzymeLabels.length > opts.enzymeLabelLimit) {
    const keep = new Set(enzymeLabels
      .map((label, index) => ({ label, index }))
      .sort((a, b) => Number(b.label.unique) - Number(a.label.unique) || a.index - b.index)
      .slice(0, Math.max(0, opts.enzymeLabelLimit))
      .map(({ index }) => index));
    enzymeLabels = enzymeLabels.filter((_, index) => keep.has(index));
  }

  if (fit) enzymeLabels = enzymeLabels.filter((label) => inFit(enzymeLabelBox(label)));
  let hiddenLabelCount: number | undefined = completeFrame ? undefined : rendered.length - labels.length;
  let labelOutOfViewIds: string[] | undefined;
  let primerLabels: RenderedPrimerLabel[] = [];
  let enzymeLabelOverflow: RenderedEnzymeOverflow[] = [];
  let offViewNames: LayoutResult["offViewNames"];
  yield;
  if (completeFrame && completeExtents) {
    const initialLabels = labels;
    const solve = function* (window: LabelFrameBounds) {
      // Numbers first: names are then placed around them, never over them.
      const windowTicks = computeTicks(plasmid, geometry, labelOpts, rendered, {
        frame: { left: window.left + 4 * labelScale, right: window.right - 4 * labelScale,
          top: window.top + 4 * labelScale, bottom: window.bottom - 4 * labelScale },
        primers,
      });
      const placed = yield* placeCompleteCircularLabels(initialLabels, rendered, restrictionSites, plasmid, geometry, labelOpts,
        window, [
          ...windowTicks.map((tick) => tickNumberBox(tick, labelScale)).filter((box): box is LabelBox => box !== null),
          ...centerTitleBoxes(plasmid, geometry, labelScale),
        ], primers);
      return { ticks: windowTicks, placed };
    };
    const viewWindow = visibleLabelWindow(completeExtents, opts.viewport);
    const view = yield* solve(viewWindow);
    const placed = view.placed;
    ticks = view.ticks;
    labels = placed.labels;
    primerLabels = placed.primerLabels;
    enzymeLabels = placed.enzymeLabels;
    enzymeLabelOverflow = placed.enzymeLabelOverflow;
    hiddenLabelCount = placed.hiddenCount;
    labelOutOfViewIds = placed.outOfViewIds;
    // A zoomed or panned map also names the rest of the ring, so a pan shows
    // names already placed and needs no new layout. Those names and numbers
    // come from a whole-frame solve and lie wholly outside the view, leaders
    // too, so the map at rest is drawn as before.
    const rest = new Set(placed.outOfViewIds);
    // Zoomed, the ring's numbers outside the view need it too, even with every name in view.
    if (rest.size || scale > 1) {
      const ring = yield* solve(visibleLabelWindow(completeExtents, DEFAULT_VIEWPORT));
      const cutBox = (label: { x: number; y: number; text?: string; enzyme?: string; anchor: "start" | "middle" | "end";
        baseline?: "auto" | "middle" | "hanging"; lines?: readonly string[] }) => estimateEnzymeLabelBox(label.x, label.y,
        label.text ?? label.enzyme ?? "", label.anchor, label.baseline ?? "middle", labelScale, label.lines);
      const taken: LabelBox[] = [
        ...labels.map((label) => estimateLabelBox(label, labelOpts)), ...enzymeLabels.map(cutBox),
        ...enzymeLabelOverflow.map(cutBox), ...primerLabels.map((label) => label.bounds),
        ...ticks.map((tick) => tickNumberBox(tick, labelScale)).filter((box): box is LabelBox => box !== null),
      ];
      const clear = (box: LabelBox | null): box is LabelBox =>
        !!box && !taken.some((other) => boxesOverlapWithPadding(box, other, LABEL_FRAME_GAP * labelScale));
      const numbered = new Map(ring.ticks.map((tick) => [tick.bp, tick]));
      // A box widened to the line and arc ends of a leader.
      const extent = (box: LabelBox, leader?: string | null): LabelBox => {
        let { x: left, y: top } = box, right = left + box.w, bottom = top + box.h;
        const parts = leader?.match(/[A-Za-z]|-?[\d.]+(?:e-?\d+)?/g) ?? [];
        for (let i = 0, arc = false; i < parts.length; i++) {
          if (/[A-Za-z]/.test(parts[i])) { arc = parts[i] === "A"; continue; }
          if (arc) i += 5;
          const px = Number(parts[i]), py = Number(parts[++i]);
          left = Math.min(left, px); right = Math.max(right, px); top = Math.min(top, py); bottom = Math.max(bottom, py);
        }
        return { x: left, y: top, w: right - left, h: bottom - top };
      };
      // The view, widened by the leaders of the names in it.
      let edge: LabelBox = { x: viewWindow.left, y: viewWindow.top,
        w: viewWindow.right - viewWindow.left, h: viewWindow.bottom - viewWindow.top };
      for (const { leaderPathD } of [...labels, ...enzymeLabels, ...primerLabels]) edge = extent(edge, leaderPathD);
      const fits = (box: LabelBox | null, leader?: string | null): box is LabelBox => {
        const e = box && extent(box, leader);
        return clear(box) && !!e && (e.x >= edge.x + edge.w || e.x + e.w <= edge.x || e.y >= edge.y + edge.h || e.y + e.h <= edge.y);
      };
      const off: NonNullable<LayoutResult["offViewNames"]> = {
        labels: [], enzymeLabels: [], enzymeLabelOverflow: [], primerLabels: [],
        ticks: ticks.map((tick) => {
          const other = numbered.get(tick.bp);
          const box = other && tick.labelX == null ? tickNumberBox(other, labelScale) : null;
          return fits(box) ? (taken.push(box), other!) : tick;
        }),
      };
      const add = <T>(into: T[], from: readonly T[], ids: (item: T) => readonly string[], box: (item: T) => LabelBox) => {
        for (const item of from) {
          const itemIds = ids(item), itemBox = box(item);
          if (itemIds.length && itemIds.every((id) => rest.has(id))
            && fits(itemBox, (item as { leaderPathD?: string | null }).leaderPathD)) {
            into.push(item);
            taken.push(itemBox);
          }
        }
      };
      add(off.labels, ring.placed.labels, (label) => [label.featureId], (label) => estimateLabelBox(label, labelOpts));
      add(off.enzymeLabels, ring.placed.enzymeLabels,
        (label) => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : []), cutBox);
      add(off.enzymeLabelOverflow, ring.placed.enzymeLabelOverflow, (more) => more.memberRestrictIds, cutBox);
      add(off.primerLabels, ring.placed.primerLabels, (label) => [label.primerId], (label) => label.bounds);
      offViewNames = off;
    }
    labelBoxes = labels.map((label) => estimateLabelBox(label, labelOpts));
    if (finalLabelSolverMeta) {
      finalLabelSolverMeta = { ...finalLabelSolverMeta, finalOverlapPairs: countOverlapPairs(labelBoxes) };
    }
  }

  const center = computeCenter(plasmid, geometry);

  // A complete frame keeps the Fit viewBox equal to the frame whatever the
  // names do, so zooming and panning address a stable window and the text
  // scale the caller derived from the frame stays exact. A zoomed map is drawn
  // in the frame its names were placed for, whatever names its window holds,
  // so a pan or a new pane box addresses the same window.
  const extents = completeExtents
    ? scale > 1 ? completeExtents : matchLabelFrameAspect(unionExtents(completeExtents,
      computeExtents(geometry, labelBoxes, enzymeLabels, opts.squareExtents)), opts.labelFrame)
    : fit ?? matchLabelFrameAspect(
      computeExtents(geometry, labelBoxes, enzymeLabels, opts.squareExtents),
      opts.labelFrame,
    );

  return {
    geometry,
    features: rendered,
    ticks,
    labels,
    restrictionSites,
    enzymeLabels,
    ...(enzymeLabelOverflow.length > 0 ? { enzymeLabelOverflow } : {}),
    ...(primers.length > 0 ? { primers, primerLabels } : {}),
    ...(primerOverflow.length > 0 ? { primerOverflow } : {}),
    hiddenLabelCount,
    ...(labelOutOfViewIds ? { labelOutOfViewIds } : {}),
    ...(offViewNames ? { offViewNames } : {}),
    ...(completeFrame ? { labelScale } : {}),
    ...(completeFrame && extents.width > opts.labelFrame!.width * (1 + 1e-9)
      ? { labelPaintScale: labelScale * (extents.width / opts.labelFrame!.width) } : {}),
    center,
    plasmid,
    extents,
    labelSolverMeta: finalLabelSolverMeta,
  };
}

/** Add portable primer names without changing the readable map's frame or
 * displacing feature/cutter names. Unplaceable primers remain in the legend. */
export function withPortablePrimerLabels(layout: LayoutResult): LayoutResult {
  return withPortableMapLabels(layout);
}

/** Keep portable placements fixed; try additional Fit names in the free margin. */
export function withPortableMapLabels(layout: LayoutResult, fit?: LayoutResult): LayoutResult {
  if (!layout.primers?.length && !fit) return layout;
  const { geometry, plasmid, extents } = layout;
  const opts = resolveOptions({
    labelFrame: { width: extents.width, height: extents.height },
    drawingSize: Math.max(extents.width, extents.height),
  }, plasmid);
  const fixed = [
    ...layout.labels.map((label) => estimateLabelBox(label, opts)),
    ...layout.enzymeLabels.map((label) => enzymeLabelBox(label)),
    ...layout.ticks.map((tick) => tickNumberBox(tick, 1)).filter((box): box is LabelBox => box !== null),
    ...centerTitleBoxes(plasmid, geometry, 1),
  ];
  const leaders = [...layout.labels, ...layout.enzymeLabels].flatMap(marginLeaderSegments);
  const namedFeatures = new Set(layout.labels.map(label => label.featureId));
  const namedSites = new Set(layout.enzymeLabels.flatMap(label => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])));
  const wantedSites = new Set(fit?.enzymeLabels.flatMap(label => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])));
  const additional = (fit?.labels ?? []).filter(label => !namedFeatures.has(label.featureId))
    .map(label => ({ ...label, placement: "external" as const, bounds: undefined, textPathD: undefined, rotationDeg: undefined }));
  const steps = placeCompleteCircularLabels(additional, layout.features,
    layout.restrictionSites.filter(site => wantedSites.has(site.id) && !namedSites.has(site.id)), plasmid, geometry, opts,
    null, fixed, layout.primers, leaders);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return { ...layout, labels: [...layout.labels, ...step.value.labels],
    enzymeLabels: [...layout.enzymeLabels, ...step.value.enzymeLabels], primerLabels: step.value.primerLabels,
    ...(step.value.enzymeLabelOverflow.length ? { enzymeLabelOverflow: step.value.enzymeLabelOverflow } : {}) };
}

// Matches computeExtents' viewBoxPad, so a label that fits the inset frame
// never widens the extents past the frame.
const LABEL_FRAME_PAD = 20;
const LABEL_FRAME_RING_CLEARANCE = 6;
const LABEL_FRAME_GAP = 2;
/** The ruler ring's offset outside the feature ring, in map units at every zoom. */
const RULER_RING_OFFSET = 8;
const LABEL_FRAME_MAX_STEPS = 96;
/** How far (radians) a name may sit from its site's bearing: about one clock hour. */
const LABEL_BEARING_REACH = 14 * 0.045;
/** The longest stretch of the route ring one leader may follow (18 degrees). */
const LEADER_RUN_MAX = Math.PI / 10;
/**
 * How far (radians) a name's box may sit beyond its own object, seen from the
 * ring centre: 5°, one text line in a 520 px pane at Fit. The map test allows
 * 6°, so estimated and painted text widths can differ a little.
 */
const NAME_REACH = 5 * Math.PI / 180;
/**
 * Cut names that may search the frame after another cut name found no room.
 * The search is bounded by bearing, so one crowded cut says nothing about a
 * cut elsewhere on the ring; past this many, dense maps skip the search.
 */
const CUT_NAME_SEARCHES_AFTER_NO_ROOM = 4;
// The cloning region: an annotated MCS (multiple cloning site, polylinker)
// with the short elements fused to it (tags, protease sites, primer sites),
// each at most this long and this close to the region's edge.
const CLONING_FUSED_LENGTH = 60;
const CLONING_FUSED_GAP = 12;
/** @internal The span a scientist clones into, or null with no annotated MCS. */
export function cloningRegion(features: readonly Feature[]): { start: number; end: number } | null {
  const mcs = features.filter(feature => feature.start <= feature.end
    && /\b(?:mcs|multiple[ _-]cloning[ _-]site|polylinker)\b/i.test(`${feature.name} ${feature.type}`));
  if (!mcs.length) return null;
  let start = Math.min(...mcs.map(feature => feature.start)), end = Math.max(...mcs.map(feature => feature.end));
  for (let grew = true; grew;) {
    grew = false;
    for (const feature of features) {
      if (feature.start > feature.end || feature.end - feature.start + 1 > CLONING_FUSED_LENGTH
        || feature.start > end + CLONING_FUSED_GAP || feature.end < start - CLONING_FUSED_GAP) continue;
      if (feature.start < start) { start = feature.start; grew = true; }
      if (feature.end > end) { end = feature.end; grew = true; }
    }
  }
  return { start, end };
}
/**
 * @internal The cloning region's unique cutters in the order a Fit map names
 * them: the two anchors, the cutter nearest each end of the
 * region (the pair an insert spans), then the common set's order.
 */
export function cloningOrder<T extends { id: string; enzyme: string; position: number; unique: boolean }>(
  features: readonly Feature[], sites: readonly T[], rankOf: (enzyme: string) => number,
): { order: T[]; anchors: Set<string> } {
  const region = cloningRegion(features);
  const inRegion = region ? sites.filter(site => site.unique && site.position >= region.start && site.position <= region.end) : [];
  const anchors = new Set(inRegion.length > 1 ? [inRegion.reduce((a, b) => a.position <= b.position ? a : b).id,
    inRegion.reduce((a, b) => a.position >= b.position ? a : b).id] : []);
  return { order: inRegion.sort((a, b) => Number(anchors.has(b.id)) - Number(anchors.has(a.id)) || rankOf(a.enzyme) - rankOf(b.enzyme)), anchors };
}
/** Past this many cut names with no room near their cut, the map is dense. */
const DENSE_CUT_NAME_FAILURES = 32;
/**
 * Leader runs keep off the radials of cuts still to be named only when there
 * are at most this many cuts. A genome-wide digest has thousands, which would
 * leave no run for a feature's name.
 */
const RESERVED_CUT_RADIALS = 256;

interface LeaderSegment { x1: number; y1: number; x2: number; y2: number }

/** @internal Broad phase only; candidates still get the exact geometry test. */
export class LabelCollisionIndex<T> {
  private cells = new Map<number, Array<{ item: T; visit: number; left: number; top: number; right: number; bottom: number }>>();
  private visit = 0;
  constructor(private cellSize: number) {}
  private key(x: number, y: number): number { return (x + 2048) * 4096 + y + 2048; }
  add(item: T, box: LabelBox): void {
    const entry = { item, visit: 0, left: box.x, top: box.y, right: box.x + box.w, bottom: box.y + box.h };
    for (let x = Math.floor(box.x / this.cellSize); x <= Math.floor((box.x + box.w) / this.cellSize); x++) {
      for (let y = Math.floor(box.y / this.cellSize); y <= Math.floor((box.y + box.h) / this.cellSize); y++) {
        const key = this.key(x, y);
        const cell = this.cells.get(key);
        if (cell) cell.push(entry);
        else this.cells.set(key, [entry]);
      }
    }
  }
  // A long diagonal leader visits only the cells it traverses, rather than
  // every cell in its bounding rectangle. Boxes are indexed with padding.
  private hitCell(x: number, y: number, visit: number, segment: LeaderSegment, bounds: LabelBox,
    test: (item: T, segment: LeaderSegment, pad: number) => boolean, pad: number): boolean {
    const cell = this.cells.get(this.key(x, y));
    if (!cell) return false;
    for (const entry of cell) {
      if (entry.visit === visit) continue;
      entry.visit = visit;
      if (entry.left > bounds.x + bounds.w || entry.right < bounds.x
        || entry.top > bounds.y + bounds.h || entry.bottom < bounds.y) continue;
      if (test(entry.item, segment, pad)) return true;
    }
    return false;
  }
  someSegment(segment: LeaderSegment,
    test: (item: T, segment: LeaderSegment, pad: number) => boolean, pad = 0): boolean {
    const visit = ++this.visit;
    const bounds = segmentBounds(segment);
    let x = Math.floor(segment.x1 / this.cellSize);
    let y = Math.floor(segment.y1 / this.cellSize);
    const endX = Math.floor(segment.x2 / this.cellSize);
    const endY = Math.floor(segment.y2 / this.cellSize);
    const dx = segment.x2 - segment.x1;
    const dy = segment.y2 - segment.y1;
    const sx = Math.sign(dx);
    const sy = Math.sign(dy);
    const stepX = dx === 0 ? Infinity : this.cellSize / Math.abs(dx);
    const stepY = dy === 0 ? Infinity : this.cellSize / Math.abs(dy);
    let nextX = dx === 0 ? Infinity : ((x + (sx > 0 ? 1 : 0)) * this.cellSize - segment.x1) / dx;
    let nextY = dy === 0 ? Infinity : ((y + (sy > 0 ? 1 : 0)) * this.cellSize - segment.y1) / dy;
    for (;;) {
      if (this.hitCell(x, y, visit, segment, bounds, test, pad)) return true;
      if (x === endX && y === endY) return false;
      if (x === endX) nextX = Infinity;
      if (y === endY) nextY = Infinity;
      if (nextX < nextY) { x += sx; nextX += stepX; }
      else if (nextY < nextX) { y += sy; nextY += stepY; }
      else {
        // Include both side cells at an exact grid corner.
        if (this.hitCell(x + sx, y, visit, segment, bounds, test, pad) || this.hitCell(x, y + sy, visit, segment, bounds, test, pad)) return true;
        x += sx; y += sy; nextX += stepX; nextY += stepY;
      }
    }
  }
  some(box: LabelBox, test: (item: T) => boolean): boolean {
    const visit = ++this.visit;
    for (let x = Math.floor(box.x / this.cellSize); x <= Math.floor((box.x + box.w) / this.cellSize); x++) {
      for (let y = Math.floor(box.y / this.cellSize); y <= Math.floor((box.y + box.h) / this.cellSize); y++) {
        const cell = this.cells.get(this.key(x, y));
        if (!cell) continue;
        for (const entry of cell) {
          if (entry.visit === visit) continue;
          entry.visit = visit;
          if (entry.left > box.x + box.w || entry.right < box.x
            || entry.top > box.y + box.h || entry.bottom < box.y) continue;
          if (test(entry.item)) return true;
        }
      }
    }
    return false;
  }
}

function segmentBounds(segment: LeaderSegment, pad = 0): LabelBox {
  return { x: Math.min(segment.x1, segment.x2) - pad, y: Math.min(segment.y1, segment.y2) - pad,
    w: Math.abs(segment.x2 - segment.x1) + 2 * pad, h: Math.abs(segment.y2 - segment.y1) + 2 * pad };
}

/** True when the segment passes within `pad` of the box (touching the padded edge does not count). */
export function segmentCrossesBox(segment: LeaderSegment, box: LabelBox, pad = 0): boolean {
  const { x1, y1, x2, y2 } = segment;
  const inset = 0.5 - pad;
  const left = box.x + inset;
  const right = box.x + box.w - inset;
  const top = box.y + inset;
  const bottom = box.y + box.h - inset;
  if (left >= right || top >= bottom) return false;
  if (Math.max(x1, x2) <= left || Math.min(x1, x2) >= right
    || Math.max(y1, y2) <= top || Math.min(y1, y2) >= bottom) return false;
  // Liang-Barsky clip of the segment against the box.
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  for (let edge = 0; edge < 4; edge++) {
    const p = edge === 0 ? -dx : edge === 1 ? dx : edge === 2 ? -dy : dy;
    const q = edge === 0 ? x1 - left : edge === 1 ? right - x1 : edge === 2 ? y1 - top : bottom - y1;
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
  }
  return t0 < t1;
}

/** Clamp a caller's label scale to a sane, finite range (default 1). */
function sanitizeLabelScale(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 1;
  return Math.max(0.05, Math.min(20, value));
}

/** Label metrics in layout units for text painted at `scale` units per px. */
function scaleLabelMetrics(opts: Required<LayoutOptions>, scale: number): Required<LayoutOptions> {
  const widths: Record<string, number> = Object.create(null);
  for (const [name, width] of Object.entries(opts.featureLabelWidths ?? {})) {
    if (typeof width === "number" && Number.isFinite(width)) widths[name] = width * scale;
  }
  return {
    ...opts,
    labelCharWidth: opts.labelCharWidth * scale,
    labelHeight: opts.labelHeight * scale,
    labelPushStep: opts.labelPushStep * scale,
    featureLabelWidths: widths,
    labelScale: scale,
  };
}

interface LayoutExtents { minX: number; minY: number; width: number; height: number }

function unionExtents(a: LayoutExtents, b: LayoutExtents): LayoutExtents {
  const minX = Math.min(a.minX, b.minX);
  const minY = Math.min(a.minY, b.minY);
  return {
    minX,
    minY,
    width: Math.max(a.minX + a.width, b.minX + b.width) - minX,
    height: Math.max(a.minY + a.height, b.minY + b.height) - minY,
  };
}

/**
 * Fit extents of a complete-label map, known before any name is placed: the
 * frame centred on the ring, grown to the ring's own padded box if the frame
 * is smaller, at the frame's aspect. Names stay inside the inset frame, so the
 * final extents equal these.
 */
function completeFrameExtents(geometry: MapGeometry, opts: Required<LayoutOptions>): LayoutExtents {
  const frame = opts.labelFrame!;
  const frameExtents = {
    minX: geometry.cx - frame.width / 2,
    minY: geometry.cy - frame.height / 2,
    width: frame.width,
    height: frame.height,
  };
  return matchLabelFrameAspect(
    unionExtents(frameExtents, computeExtents(geometry, [], [], opts.squareExtents)),
    frame,
  );
}

/** The viewBox a viewport shows of `extents` (mirrors render.ts computeViewBox). */
function visibleLabelWindow(extents: LayoutExtents, viewport: Viewport): LabelFrameBounds {
  const scale = clampScale(viewport.scale);
  const width = extents.width / scale;
  const height = extents.height / scale;
  const left = extents.minX + (extents.width - width) / 2 + (Number.isFinite(viewport.panX) ? viewport.panX : 0);
  const top = extents.minY + (extents.height - height) / 2 + (Number.isFinite(viewport.panY) ? viewport.panY : 0);
  return { left, top, right: left + width, bottom: top + height };
}

interface LabelFrameBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function labelFrameBounds(
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
): LabelFrameBounds | null {
  const frame = opts.labelFrame;
  if (!frame || !(frame.width > 0) || !(frame.height > 0)) return null;
  return {
    left: geometry.cx - frame.width / 2 + LABEL_FRAME_PAD,
    right: geometry.cx + frame.width / 2 - LABEL_FRAME_PAD,
    top: geometry.cy - frame.height / 2 + LABEL_FRAME_PAD,
    bottom: geometry.cy + frame.height / 2 - LABEL_FRAME_PAD,
  };
}

function boxInsideFrame(box: LabelBox, frame: LabelFrameBounds): boolean {
  return box.x >= frame.left
    && box.x + box.w <= frame.right
    && box.y >= frame.top
    && box.y + box.h <= frame.bottom;
}

/** True when no part of the box reaches into the ring disk (or its hole). */
export function labelBoxClearsRing(
  box: LabelBox,
  geometry: Pick<MapGeometry, "cx" | "cy">,
  clearRadius: number,
): boolean {
  const dx = Math.max(box.x - geometry.cx, 0, geometry.cx - (box.x + box.w));
  const dy = Math.max(box.y - geometry.cy, 0, geometry.cy - (box.y + box.h));
  return Math.hypot(dx, dy) >= clearRadius;
}

/** Where a label's leader leaves its feature: the leader's own start, else the ring at the label's bearing. */
export function labelLeaderAttachPoint(
  label: Pick<RenderedLabel, "x" | "y" | "leaderPathD">,
  geometry: Pick<MapGeometry, "cx" | "cy" | "ringOuter">,
): { x: number; y: number } {
  const match = label.leaderPathD?.match(/^\s*M\s*(-?[\d.]+)[\s,]+(-?[\d.]+)/);
  if (match) return { x: Number(match[1]), y: Number(match[2]) };
  const theta = Math.atan2(label.y - geometry.cy, label.x - geometry.cx);
  return {
    x: geometry.cx + geometry.ringOuter * Math.cos(theta),
    y: geometry.cy + geometry.ringOuter * Math.sin(theta),
  };
}

/**
 * Keep external labels inside `opts.labelFrame`.
 *
 * A label already inside the frame stays put. One that overflows slides
 * inward to the frame edge, then steps away from the centre line along y until
 * it clears the ring and every placed label, so a tall narrow pane stacks side
 * labels above and below the ring. A label with no free row is dropped: the
 * feature arc, its hover card, and the Features rail still name it.
 */
function fitLabelsToFrame(
  labels: RenderedLabel[],
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  const frame = labelFrameBounds(geometry, opts);
  if (!frame) return labels;
  const placed: LabelBox[] = [];
  const overflow: RenderedLabel[] = [];
  for (const label of labels) {
    const box = estimateLabelBox(label, opts);
    if (label.placement === "in-band" || boxInsideFrame(box, frame)) placed.push(box);
    else overflow.push(label);
  }
  if (overflow.length === 0) return labels;

  const clearRadius = geometry.ringOuter + LABEL_FRAME_RING_CLEARANCE;
  const relocated = new Map<RenderedLabel, RenderedLabel>();
  // Labels farthest from the centre line claim the rows nearest them first.
  const ordered = [...overflow].sort((a, b) => Math.abs(b.y - geometry.cy) - Math.abs(a.y - geometry.cy));
  for (const label of ordered) {
    const natural = estimateLabelBox(label, opts);
    const { w, h } = natural;
    if (w > frame.right - frame.left) continue;
    // Step along the frame's long axis, where the free space beside the ring is.
    const stepY = frame.bottom - frame.top >= frame.right - frame.left;
    let x = Math.max(frame.left, Math.min(frame.right - w, natural.x));
    let y = Math.max(frame.top, Math.min(frame.bottom - h, natural.y));
    const stepX = stepY ? 0 : (label.x < geometry.cx ? -1 : 1) * (h / 2);
    const stepYBy = stepY ? (label.y < geometry.cy ? -1 : 1) * (h / 2) : 0;
    let spot: LabelBox | null = null;
    for (let step = 0; step < LABEL_FRAME_MAX_STEPS; step++) {
      const box = { x, y, w, h };
      if (!boxInsideFrame(box, frame)) break;
      if (
        labelBoxClearsRing(box, geometry, clearRadius)
        && !placed.some((other) => boxesOverlapWithPadding(box, other, LABEL_FRAME_GAP))
      ) {
        spot = box;
        break;
      }
      x += stepX;
      y += stepYBy;
    }
    if (!spot) continue;
    placed.push(spot);
    const attach = labelLeaderAttachPoint(label, geometry);
    const endX = Math.max(spot.x, Math.min(spot.x + spot.w, attach.x));
    const endY = Math.max(spot.y, Math.min(spot.y + spot.h, attach.y));
    relocated.set(label, {
      ...label,
      x: spot.x,
      y: spot.y + h / 2,
      anchor: "start",
      baseline: "middle",
      bounds: label.bounds ? spot : undefined,
      leaderPathD: `M ${fmt(attach.x)} ${fmt(attach.y)} L ${fmt(endX)} ${fmt(endY)}`,
    });
  }
  return labels.flatMap((label) => {
    if (!overflow.includes(label)) return [label];
    const moved = relocated.get(label);
    return moved ? [moved] : [];
  });
}

/**
 * Workbench Fit places feature names and cutter names in one box budget.
 * `fixed` boxes (ring numbers, the centre title) are already drawn: names and
 * leaders go around them.
 *
 * Text is sized in screen pixels: `opts` carries metrics already scaled by
 * `opts.labelScale`, and every gap, tier and leader offset here scales with
 * it. Names go only where the viewport shows (`window`); a feature or cut
 * whose map position is outside it is reported in `outOfViewIds` rather than
 * counted hidden. Every cutter is a candidate, including sites whose tick is
 * thinned inside a dense cluster: a reader must be able to find each name,
 * here or in the hidden-name list.
 */
type InsideSpot = { box: LabelBox; segment: LeaderSegment; distance: number; segments?: LeaderSegment[]; anchor?: "start" | "end" };
type PrimerSpot = { x: number; y: number; endX: number; endY: number; distance: number };
function* placeCompleteCircularLabels(
  featureLabels: RenderedLabel[],
  features: RenderedFeature[],
  sites: RenderedRestrictionSite[],
  plasmid: Plasmid,
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
  window: LabelFrameBounds | null = null,
  fixed: readonly LabelBox[] = [],
  primers: readonly RenderedPrimer[] = [],
  fixedLeaders: readonly LeaderSegment[] = [],
  urgentIds: ReadonlySet<string> | null = null,
  repairPass = 0,
  // Whether a box is near its name's object and clear of every band does not
  // change between repair passes; each pass reuses the earlier answers.
  staticClear = new Map<string, boolean>(),
  // Repair passes change obstacles, not the grids ordered by leader length. Nor do they change what the cutter
  // columns see (see layoutCutterColumns below): each pass over the same names reuses one column solve. `rescued` is
  // set once any pass names a cut inside the ring (see the end).
  spotCache = { inside: new Map<string, InsideSpot[]>(), primer: new Map<string, PrimerSpot[]>(),
    columns: new Map<RenderedLabel[], CutterColumnResult>(), rescued: false },
  // Set on the pass that names outside the measured names no leader-free stretch of arc could hold.
  inkRetry = false,
  // Set on the solve that names no cut inside the ring: the names a zoom must keep with them there (see the end).
  plain = false,
): Generator<void, {
  labels: RenderedLabel[];
  enzymeLabels: RenderedEnzymeLabel[];
  enzymeLabelOverflow: RenderedEnzymeOverflow[];
  primerLabels: RenderedPrimerLabel[];
  hiddenCount: number;
  outOfViewIds: string[];
  leaderSegments: LeaderSegment[];
}> {
  const u = sanitizeLabelScale(opts.labelScale);
  const zoom = clampScale((opts.viewport ?? DEFAULT_VIEWPORT).scale);
  const cacheSpots = repairPass > 0 && zoom === 1 && sites.length <= RESERVED_CUT_RADIALS;
  const retainFit = zoom > 1 && (opts.circularLabelPriorityIds?.length ?? 0) > 0;
  const outer = labelFrameBounds(geometry, opts)!;
  const edgeInset = 6 * u;
  const frame: LabelFrameBounds = window ? {
    left: Math.max(outer.left, window.left + edgeInset),
    right: Math.min(outer.right, window.right - edgeInset),
    top: Math.max(outer.top, window.top + edgeInset),
    bottom: Math.min(outer.bottom, window.bottom - edgeInset),
  } : outer;
  const inView = (x: number, y: number) => !window
    || (x >= window.left && x <= window.right && y >= window.top && y <= window.bottom);
  const gap = LABEL_FRAME_GAP * u;
  const occupiedCells = new Map<number, LabelBox[]>();
  const cellSize = 32 * u;
  const cellKey = (x: number, y: number) => (x + 2048) * 4096 + y + 2048;
  const collides = (box: LabelBox, skip?: readonly LabelBox[]) => {
    for (let x = Math.floor((box.x - gap) / cellSize); x <= Math.floor((box.x + box.w + gap) / cellSize); x++) {
      for (let y = Math.floor((box.y - gap) / cellSize); y <= Math.floor((box.y + box.h + gap) / cellSize); y++) {
        for (const other of occupiedCells.get(cellKey(x, y)) ?? []) {
          if (!skip?.includes(other) && boxesOverlapWithPadding(box, other, gap)) return true;
        }
      }
    }
    return false;
  };
  const reserve = (box: LabelBox) => {
    for (let x = Math.floor((box.x - gap) / cellSize); x <= Math.floor((box.x + box.w + gap) / cellSize); x++) {
      for (let y = Math.floor((box.y - gap) / cellSize); y <= Math.floor((box.y + box.h + gap) / cellSize); y++) {
        const key = cellKey(x, y);
        const cell = occupiedCells.get(key);
        if (cell) cell.push(box);
        else occupiedCells.set(key, [box]);
      }
    }
  };
  const labels: RenderedLabel[] = [];
  const enzymeLabels: RenderedEnzymeLabel[] = [];
  const primerLabels: RenderedPrimerLabel[] = [];
  const outOfViewIds: string[] = [];
  const featureById = new Map(features.map((feature) => [feature.id, feature]));
  // The ruler ring (ringOuter + 8) and cut ticks (ringOuter + 2 to + 10) keep
  // their map size when zoomed in while names shrink with u: a zoomed name
  // clears the ring, and no tick passes through it.
  const clearRadius = geometry.ringOuter + Math.max(LABEL_FRAME_RING_CLEARANCE * u, zoom > 1 ? RULER_RING_OFFSET + gap : 0);
  const tickIndex = new LabelCollisionIndex<LeaderSegment>(32 * u);
  if (zoom > 1) for (const site of sites) {
    if (site.restrictionClusterVisible === false) continue;
    const [x1, y1, x2, y2] = site.pathD.split(/[\s,ML]+/).filter(Boolean).map(Number);
    const tick = { x1, y1, x2, y2 };
    if ([x1, y1, x2, y2].every(Number.isFinite)) tickIndex.add(tick, segmentBounds(tick, gap));
  }
  const onTick = (box: LabelBox) => tickIndex.some(box, (tick) => segmentCrossesBox(tick, box, gap));
  // A leader never crosses an outside name: a spot whose box sits on a placed
  // leader, or whose own leader would cross a placed name, is not free.
  const outsideBoxes: LabelBox[] = [];
  const leaderSegments: LeaderSegment[] = [];
  const leaderIndex = new LabelCollisionIndex<LeaderSegment>(32 * u);
  const anchorChanges: Array<{ box: LabelBox; restore: () => void }> = [];
  const outsideIndex = new LabelCollisionIndex<LabelBox>(64 * u);
  const reserveOutside = (box: LabelBox, segments: readonly LeaderSegment[]) => {
    outsideBoxes.push(box);
    outsideIndex.add(box, { x: box.x - gap, y: box.y - gap, w: box.w + 2 * gap, h: box.h + 2 * gap });
    for (let segment of segments) {
      if (retainFit) segment = paintedSegment(segment);
      leaderSegments.push(segment);
      leaderIndex.add(segment, segmentBounds(segment, gap));
    }
  };
  const crossesPlacedLeader = (box: LabelBox) => leaderIndex.some(box, (segment) => segmentCrossesBox(segment, box, gap));
  // Every outside leader turns on one route ring. Each placed leader owns its
  // run along that ring, from its radial to its straight run, as an arc of
  // bearings; a later run may not share any of it or pass through its turns.
  const routeRuns: Array<{ start: number; mid: number; half: number; dir: number }> = [];
  // A name first tries spots that clear the leaders' route ring, so it blocks
  // no later leader; only a name with no such spot sits closer to the ring.
  const routeClearRadius = Math.max(clearRadius, geometry.ringOuter + 12 * u + gap);
  let ringClearance = routeClearRadius;
  const free = (box: LabelBox) => boxInsideFrame(box, frame)
    && labelBoxClearsRing(box, geometry, ringClearance)
    && !onTick(box)
    && !collides(box)
    && !crossesPlacedLeader(box);
  const nameCrossesSegment = (box: LabelBox, segment: LeaderSegment, pad: number) => segmentCrossesBox(segment, box, pad);
  const crossesOutsideName = (segment: LeaderSegment) =>
    // Keep a route between conservative text boxes instead of doubling their
    // padding and closing every narrow gap on a zoomed dense map.
    outsideIndex.someSegment(segment, nameCrossesSegment, retainFit ? gap / 2 : gap);
  const leaderCrossesName = (segments: readonly LeaderSegment[]) => segments.some(crossesOutsideName);
  // Portable maps keep three layout units between every pair of leaders,
  // including the shared solver's curved routes and interior primer leaders.
  // A zoomed Workbench map keeps every two straight runs from lying within
  // 2 px of each other for 8 px or more, and reserves interior primer leaders.
  const zoomedWorkbench = !Number.isFinite(opts.drawingSize) && zoom !== 1;
  const crowdsLeader = (segment: LeaderSegment) => Number.isFinite(opts.drawingSize)
    ? leaderIndex.some(segmentBounds(segment, 3), (other) => leadersCrowd(segment, other))
    : zoomedWorkbench && Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1) > 8 * u
      && leaderIndex.some(segmentBounds(segment, 2 * u), (other) => leadersRunTogether(segment, other, 2 * u, 8 * u));
  // No leader's straight run crosses another leader.
  // Check the coordinates SVG actually paints. Rounding a shared biological
  // attachment to three decimals can otherwise introduce a tiny crossing.
  const paintedSegment = (segment: LeaderSegment): LeaderSegment => ({
    x1: Math.round(segment.x1 * 1000) / 1000, y1: Math.round(segment.y1 * 1000) / 1000,
    x2: Math.round(segment.x2 * 1000) / 1000, y2: Math.round(segment.y2 * 1000) / 1000,
  });
  const crossesLeader = (segment: LeaderSegment) => {
    if (retainFit) segment = paintedSegment(segment);
    return leaderIndex.some(segmentBounds(segment, retainFit ? 0.002 : 0),
      (other) => leadersCross(segment, other, retainFit ? 0 : 1e-5));
  };
  for (const segment of fixedLeaders) {
    leaderSegments.push(segment);
    leaderIndex.add(segment, segmentBounds(segment, 3));
  }

  // The bearing a name points at: the arc's midpoint when it is in view,
  // otherwise the visible part of the arc nearest that midpoint. Either edge
  // of the band counts, so a sliver at the window edge is still named or listed.
  const visibleFeatureTheta = (feature: RenderedFeature): number | null => {
    const outerRadius = feature.featureOuterRadius ?? geometry.ringOuter;
    const innerRadius = feature.featureInnerRadius ?? geometry.ringInner;
    const mid = bpToAngle(featureMidpointBp(feature.source, plasmid.length), plasmid.length, geometry.rotationDeg);
    const shows = (theta: number) => inView(...pointOnCircle(geometry.cx, geometry.cy, outerRadius, theta))
      || inView(...pointOnCircle(geometry.cx, geometry.cy, innerRadius, theta));
    if (!window || shows(mid)) return mid;
    const span = featureLengthBp(feature.source, plasmid.length);
    const start = bpToAngle(feature.source.start, plasmid.length, geometry.rotationDeg);
    const sweep = (span / plasmid.length) * TAU;
    const samples = Math.max(8, Math.min(180, Math.ceil(sweep / 0.01)));
    let best: number | null = null;
    for (let i = 0; i <= samples; i++) {
      const theta = start + (sweep * i) / samples;
      if (!shows(theta)) continue;
      if (best === null || Math.abs(theta - mid) < Math.abs(best - mid)) best = theta;
    }
    return best;
  };

  // In-band names claim only their own arcs. A colliding one gets the same
  // outside search as a short feature, so it is still counted and named. In a
  // zoomed window an in-band name follows the visible part of its arc; a name
  // with no visible stretch long enough also takes the outside search.
  const outside: RenderedLabel[] = [];
  // A leader into the ring crosses bands, so it must also clear their names.
  const inBandBoxes: LabelBox[] = [];
  // A yielding name's pocket leader may pass an in-band name's box, never its text.
  const inBandText = new Map<LabelBox, RenderedLabel>();
  let besideText = false;
  for (const label of [...featureLabels].sort((a, b) => {
    const af = featureById.get(a.featureId);
    const bf = featureById.get(b.featureId);
    return (bf ? labelPriorityScore(bf, plasmid) : 0)
      - (af ? labelPriorityScore(af, plasmid) : 0);
  })) {
    const feature = featureById.get(label.featureId);
    let inBand = label.placement !== "in-band" ? null
      : window && feature ? inBandLabelInWindow(label, feature, plasmid, geometry, opts, frame)
        : label;
    // A zoomed window that shows too little of the arc for the name shows it shortened, down to three letters,
    // rather than not at all.
    for (let chars = [...label.text].length; label.placement === "in-band" && !inBand && --chars > 3;) {
      inBand = inBandLabelInWindow({ ...label, text: abbreviateLabelText(feature!.source.name, chars) }, feature!, plasmid, geometry, opts, frame);
    }
    const box = inBand ? estimateLabelBox(inBand, opts) : null;
    if (inBand && box && !collides(box)
      && !opts.circularLabelExclusions.some(other => boxesOverlapWithPadding(box, other, gap))) {
      labels.push(inBand);
      reserve(box);
      inBandBoxes.push(box);
      inBandText.set(box, inBand);
    } else {
      outside.push(label);
    }
  }
  // Ring numbers and the centre title are already placed: names and leaders
  // go around them.
  for (const box of fixed) {
    reserve(box);
    reserveOutside(box, []);
  }
  // Controls cover the map. Text must clear them; a connector can run behind
  // that chrome just like its feature arc, without crossing any label ink.
  for (const box of opts.circularLabelExclusions) reserve(box);
  const primerSectorsList = primerSectors(primers, plasmid, geometry, gap);
  const sectors = [...featureSectors(features, plasmid, geometry, gap), ...primerSectorsList];

  // A name sits beside what it names. Seen from the ring centre, its box
  // comes within NAME_REACH of its own object, and no other feature, primer
  // or cut is nearer the box by more than half a text line. A leader can bend,
  // but a name 30° along the ring reads as its neighbour's, so such a name is
  // listed as not labelled instead.
  type Arc = { mid: number; half: number };
  const arcOf = (start: number, end: number): Arc => {
    const half = ((end >= start ? end - start + 1 : plasmid.length - start + 1 + end) / plasmid.length) * Math.PI;
    return { mid: bpToAngle(start, plasmid.length, geometry.rotationDeg) + half, half };
  };
  const siteArc = (site: RenderedRestrictionSite): Arc => {
    const parts = site.pathD.split(/[\s,]+/);
    return { mid: Math.atan2(Number(parts[2]) - geometry.cy, Number(parts[1]) - geometry.cx), half: 0 };
  };
  const objectArcs: Arc[] = [...features.map(feature => arcOf(feature.source.start, feature.source.end)),
    ...sites.map(siteArc), ...primers.map(primer => arcOf(primer.start, primer.end))];
  const turn = (angle: number) => angle - TAU * Math.round(angle / TAU);
  const nearTo = (own: Arc, width: number, height: number, baseline: "auto" | "middle" = "middle") => {
    // Only an object this close to the name's own object can be nearer the box.
    const reach = 2 * NAME_REACH + (width + height) / Math.max(1, geometry.ringInner / 2);
    const others: Arc[] = [];
    let widest = 0;
    for (const other of objectArcs) {
      const rel = turn(other.mid - own.mid);
      const apart = Math.abs(rel) - other.half - own.half;
      // An object that starts on the base after this one ends is another
      // object too (AmpR after its promoter): its gap is zero, give or take
      // rounding. Only the name's own arc is left out.
      if (apart > -1e-9 && apart < reach && (rel !== 0 || other.half !== own.half)) {
        others.push({ mid: rel, half: other.half });
        widest = Math.max(widest, other.half);
      }
    }
    others.sort((a, b) => a.mid - b.mid);
    return (box: LabelBox) => {
      // Measure the painted 12px text (1.2 em tall), not the box's padding.
      const left = box.x + 2 * u, right = box.x + box.w - 2 * u;
      const top = baseline === "auto" ? box.y : box.y + box.h / 2 - 7.2 * u, bottom = top + 14.4 * u;
      // Most boxes tried are plainly far: their whole extent, seen from the
      // centre, lies beyond the reach. Reject those from the centre bearing.
      const midX = (left + right) / 2 - geometry.cx, midY = (top + bottom) / 2 - geometry.cy;
      const distance = Math.hypot(midX, midY), halfDiagonal = Math.hypot(right - left, bottom - top) / 2;
      if (distance > halfDiagonal * 1.01
        && Math.abs(turn(Math.atan2(midY, midX) - own.mid)) - own.half - Math.asin(halfDiagonal / distance) > NAME_REACH) return false;
      let lo = Number.POSITIVE_INFINITY, hi = Number.NEGATIVE_INFINITY;
      for (const [x, y] of [[left, top], [right, top], [left, bottom], [right, bottom]]) {
        const bearing = turn(Math.atan2(y - geometry.cy, x - geometry.cx) - own.mid);
        lo = Math.min(lo, bearing);
        hi = Math.max(hi, bearing);
      }
      if (hi - lo > Math.PI) return false;
      const mine = Math.max(0, lo - own.half, -own.half - hi);
      if (mine === 0) return true;
      if (mine > NAME_REACH) return false;
      const line = 7.2 * u / Math.max(1, Math.hypot(box.x + box.w / 2 - geometry.cx, box.y + box.h / 2 - geometry.cy));
      // Only an arc whose middle lies this close to the box can be nearer it.
      const from = lo - mine - widest, to = hi + mine + widest;
      let first = 0;
      for (let step = others.length; step > 0; step >>= 1) {
        while (first + step <= others.length && others[first + step - 1].mid < from) first += step;
      }
      for (let index = first; index < others.length && others[index].mid <= to; index++) {
        const { mid, half } = others[index];
        // The box interval lies within (-π, π]; an arc can reach it either way round.
        const near = Math.min(Math.max(0, lo - mid - half, mid - half - hi),
          Math.max(0, lo - mid + TAU - half, mid - TAU - half - hi),
          Math.max(0, lo - mid - TAU - half, mid + TAU - half - hi));
        if (near + line < mine) return false;
      }
      return true;
    };
  };
  let nameNear: (box: LabelBox) => boolean = () => true;
  let nameKey = "";

  // A point feature's name that fits no slot beside its mark may sit inside
  // the ring, below the mark, on a short leader from the mark's inner end to
  // the middle of the name's facing edge. The box stays within one clock hour
  // of the mark and touches no feature band; neither box nor leader touches a
  // name, number, title or leader. The live Workbench may also ask it to keep
  // a margin off the title ("pUC19 lacZ-α" read as one phrase): a preference
  // its caller keeps only when the same names are placed.
  const titleClearance = opts.circularTitleClearance * u;
  const titleRows = titleClearance > 0 ? centerTitleBoxes(plasmid, geometry, u) : [];
  const insideSpot = (feature: Pick<RenderedFeature, "id" | "featureInnerRadius">,
    theta: number, width: number, height: number, retain = false, reach = Number.POSITIVE_INFINITY, cut = false) => {
    const radius = geometry.ringOuter - gap;
    const [markX, markY] = pointOnCircle(geometry.cx, geometry.cy,
      feature.featureInnerRadius ?? geometry.ringInner, theta);
    const others = sectors.filter((sector) => sector.featureId !== feature.id);
    const sideways = Math.abs(Math.cos(theta)) >= 0.35;
    const key = `${feature.id}:${feature.featureInnerRadius}:${theta}:${width}:${height}:${retain}:${reach}`;
    let spots = cacheSpots ? spotCache.inside.get(key) : undefined;
    if (!spots) {
      spots = [];
      const interior = cut ? ringInteriorRadius(features, geometry, u) : 0;
      // The grid has a row centred on the mark and a column whose near edge
      // meets it, so the nearest box lies straight in from the mark.
      const alignedStart = (origin: number, low: number) => origin - Math.floor((origin - low) / gridStep) * gridStep;
      const top = alignedStart(markY - height / 2, Math.max(geometry.cy - radius, markY - reach - height));
      const left = alignedStart(markX >= geometry.cx ? markX - width : markX, Math.max(geometry.cx - radius, markX - reach - width));
      for (let y = top; y + height <= Math.min(geometry.cy + radius, markY + reach + height); y += gridStep) {
        for (let x = left; x + width <= Math.min(geometry.cx + radius, markX + reach + width); x += gridStep) {
          if (Math.hypot(Math.max(Math.abs(x - geometry.cx), Math.abs(x + width - geometry.cx)),
            Math.max(Math.abs(y - geometry.cy), Math.abs(y + height - geometry.cy))) > radius) continue;
          const bearing = Math.atan2(y + height / 2 - geometry.cy, x + width / 2 - geometry.cx);
          if (Math.abs(Math.atan2(Math.sin(bearing - theta), Math.cos(bearing - theta))) > LABEL_BEARING_REACH) continue;
          if (cut) {
            // A cut's name keeps a column's leader, mirrored into the ring: from the tick straight in to the
            // name's depth, then one turn to its row, three units short of the end of the name that faces the tick.
            // The turn and the run to the name lie inside the innermost band (a chord within `interior`); the run in
            // from the tick crosses every band on its way, feature bands included, along the cut's own bearing.
            const end = markX > x + width / 2, endX = end ? x + width + 3 * u : x - 3 * u, endY = y + height / 2;
            const depth = Math.hypot(endX - geometry.cx, endY - geometry.cy);
            const [turnX, turnY] = pointOnCircle(geometry.cx, geometry.cy, depth, theta);
            const segment = { x1: markX, y1: markY, x2: turnX, y2: turnY };
            if (depth < interior) spots.push({ box: { x, y, w: width, h: height }, segment, distance: (endX - markX) ** 2 + (endY - markY) ** 2,
              segments: [segment, { x1: turnX, y1: turnY, x2: endX, y2: endY }], anchor: end ? "end" : "start" });
            continue;
          }
          // A retained name can use either corner of its facing edge when a
          // neighbouring name or leader blocks the middle of that edge.
          for (const edge of retain ? [0.5, 0, 1] : [0.5]) {
            const endX = sideways ? (markX >= geometry.cx ? x + width : x) : x + width * edge;
            const endY = sideways ? y + height * edge : markY < geometry.cy ? y : y + height;
            spots.push({ box: { x, y, w: width, h: height }, segment: { x1: markX, y1: markY, x2: endX, y2: endY },
              distance: (endX - markX) ** 2 + (endY - markY) ** 2 });
          }
        }
      }
      spots.sort((a, b) => a.distance - b.distance);
      if (cacheSpots) spotCache.inside.set(key, spots);
    }
    const nearAndOffBands = (box: LabelBox) => {
      const key = `${nameKey}:${box.x}:${box.y}:${box.w}:${box.h}`;
      let clear = staticClear.get(key);
      if (clear === undefined) {
        clear = nameNear(box) && !boxTouchesFeatures(box, sectors, geometry, 3 * u);
        staticClear.set(key, clear);
      }
      return clear;
    };
    const boxClear = (box: LabelBox) => boxInsideFrame(box, frame) && !collides(box)
      && !titleRows.some((row) => boxesOverlapWithPadding(box, row, titleClearance))
      && !crossesPlacedLeader(box)
      && !insideSegments.some((other) => segmentCrossesBox(other, box, gap))
      && nearAndOffBands(box);
    const routeClear = (segments: LeaderSegment[], box: LabelBox, avoidPrimers: FeatureSector[] = primerSectorsList) => segments.every(segment =>
      !insideBoxes.some((other) => segmentCrossesBox(segment, other, gap))
      // A primer name's leader inside the ring is not in the leader index at Fit.
      && !insideSegments.some((other) => leadersCross(segment, other, 1e-5))
      && !inBandBoxes.some((other) => {
        const label = besideText ? inBandText.get(other) : undefined;
        if (!label?.textPathRadius) return segmentCrossesBox(segment, other, gap);
        const mid = Math.atan2(label.y - geometry.cy, label.x - geometry.cx);
        for (let n = 0; n <= 16; n++) {
          const x = segment.x1 + (segment.x2 - segment.x1) * n / 16 - geometry.cx, y = segment.y1 + (segment.y2 - segment.y1) * n / 16 - geometry.cy;
          if (Math.abs(Math.hypot(x, y) - label.textPathRadius) < opts.labelHeight / 2 + gap
            && Math.abs(turn(Math.atan2(y, x) - mid)) < label.textPathSpanRad! / 2) return true;
        }
        return false;
      })
      && !leaderCrossesName([segment]) && !crowdsLeader(segment)
      && (avoidPrimers.length === 0 || !segmentTouchesFeatures(segment, avoidPrimers, geometry, 2 * u))
      // At a zoom every pocket's leader keeps off the others: a cut's leader runs inside too.
      && (!(retain || retainFit) || !crossesLeader(segment))
      // A cut's leader ends short of its name, so neither of its runs may enter any of the name's box (rounded as painted).
      && (!retain || !segmentCrossesBox(segment, box, cut ? 0.501 : 0))
      && (retain || !segmentTouchesFeatures(segment, others, geometry, 2 * u)));
    const featureSector = sectors.find((sector) => sector.featureId === feature.id);
    const farPrimers = featureSector
      ? primerSectorsList.filter((primer) => {
        const pMid = primer.start + primer.sweep / 2;
        const fMid = featureSector.start + featureSector.sweep / 2;
        return Math.abs(turn(pMid - fMid)) > primer.sweep / 2 + featureSector.sweep / 2 + 0.04;
      })
      : primerSectorsList;
    const available: typeof spots = [];
    for (const spot of spots) if (boxClear(spot.box)) {
      available.push(spot);
      if (routeClear(spot.segments ?? [spot.segment], spot.box, primerSectorsList)) return { segments: [spot.segment], ...spot };
    }
    if (farPrimers.length < primerSectorsList.length) {
      for (const spot of available) {
        if (routeClear(spot.segments ?? [spot.segment], spot.box, farPrimers)) return { segments: [spot.segment], ...spot };
      }
    }
    // A short elbow gets around a neighbouring name without moving the
    // attachment off the feature or crossing another connector. Cap elbows at
    // 11 line heights so interior leaders never detour halfway across the ring,
    // and never slash distant primer arrows.
    if (retain && !cut) {
      const elbowLimit = Math.min(reach, 11 * height);
      for (const spot of available) {
        const { x1, y1, x2, y2 } = spot.segment;
        if (Math.abs(x2 - x1) + Math.abs(y2 - y1) > elbowLimit) continue;
        for (const [x, y] of [[x1, y2], [x2, y1]]) {
          const segments = [{ x1, y1, x2: x, y2: y }, { x1: x, y1: y, x2, y2 }];
          if (routeClear(segments, spot.box, farPrimers)) return { ...spot, segments };
        }
      }
    }
    return null;
  };

  // A primer's name first looks for room inside its arrow lane, nearest the
  // arrow, on a short leader to the arrow's inner edge. Ring numbers, the
  // centre title and other names are already reserved, so it lands on none.
  // Primer names and leaders inside the ring. Outside names never reach
  // them, so only inside spots check against these lists.
  const insideBoxes: LabelBox[] = [];
  const insideSegments: LeaderSegment[] = [];
  const primerInsideSpot = (primer: RenderedPrimer, theta: number, width: number, height: number) => {
    const radius = primers.reduce((min, other) => Math.min(min, other.innerRadius), primer.innerRadius)
      - PRIMER_ARROW_HEAD_RISE - gap;
    const [markX, markY] = pointOnCircle(geometry.cx, geometry.cy, primer.innerRadius - PRIMER_ARROW_HEAD_RISE, theta);
    const step = 4 * u;
    // A name more than a few lines from its arrow reads as another site's.
    const reach = PRIMER_LABEL_REACH * u;
    // Rank the open grid by leader length first, then test only until one
    // spot passes; the collision checks are the expensive part.
    const key = `${primer.id}:${theta}:${width}:${height}`;
    let spots = cacheSpots ? spotCache.primer.get(key) : undefined;
    if (!spots) {
      spots = [];
      for (let y = Math.max(geometry.cy - radius, markY - reach - height); y + height <= Math.min(geometry.cy + radius, markY + reach + height); y += step) {
        for (let x = Math.max(geometry.cx - radius, markX - reach - width); x + width <= Math.min(geometry.cx + radius, markX + reach + width); x += step) {
          const endX = Math.max(x, Math.min(x + width, markX));
          const endY = Math.max(y, Math.min(y + height, markY));
          const distance = (endX - markX) ** 2 + (endY - markY) ** 2;
          if (distance > reach ** 2) continue;
          if (Math.hypot(Math.max(Math.abs(x - geometry.cx), Math.abs(x + width - geometry.cx)),
            Math.max(Math.abs(y - geometry.cy), Math.abs(y + height - geometry.cy))) > radius) continue;
          const bearing = Math.atan2(y + height / 2 - geometry.cy, x + width / 2 - geometry.cx);
          if (Math.abs(Math.atan2(Math.sin(bearing - theta), Math.cos(bearing - theta))) > LABEL_BEARING_REACH) continue;
          spots.push({ x, y, endX, endY, distance });
        }
      }
      spots.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x);
      if (cacheSpots) spotCache.primer.set(key, spots);
    }
    for (const { x, y, endX, endY } of spots) {
      const box = { x, y, w: width, h: height };
      const segment = { x1: markX, y1: markY, x2: endX, y2: endY };
      if (!boxInsideFrame(box, frame) || collides(box) || !nameNear(box)
        || titleRows.some((row) => boxesOverlapWithPadding(box, row, titleClearance))
        || crowdsLeader(segment)
        || insideSegments.some((other) => segmentCrossesBox(other, box, gap))
        || [...outsideBoxes, ...insideBoxes].some((other) => segmentCrossesBox(segment, other, gap))) continue;
      return { box, segment };
    }
    return null;
  };

  type Candidate = { kind: "feature"; label: RenderedLabel; feature: RenderedFeature; theta: number; text: string; priority: number; point: boolean }
    | { kind: "site"; site: RenderedRestrictionSite; members: RenderedRestrictionSite[]; theta: number; text: string; priority: number }
    | { kind: "primer"; primer: RenderedPrimer; theta: number; text: string; priority: number };
  const candidates: Candidate[] = outside.flatMap((label) => {
    const feature = featureById.get(label.featureId);
    if (!feature) return [];
    const theta = visibleFeatureTheta(feature);
    if (theta === null) {
      outOfViewIds.push(feature.id);
      return [];
    }
    // A point feature has no arc to carry its name, so its name is placed
    // first, nearest its mark.
    const point = isPointFeature(feature.source, plasmid.length);
    return [{ kind: "feature" as const, label, feature, theta, point,
      text: feature.source.name, priority: labelPriorityScore(feature, plasmid) + (point ? 60 : 20) }];
  });
  if (opts.enzymeLabels && (zoom >= 0.8 || opts.circularLabelSelectedId)) {
    // Share a name only for identical double-strand cut geometry. A matching
    // top nick alone can still describe different overhangs and selections.
    const atPosition = new Map<string, RenderedRestrictionSite[]>();
    let scannedSites = 0;
    for (const site of sites) {
      if (zoom < 0.8 && site.id !== opts.circularLabelSelectedId) continue;
      if (++scannedSites % 128 === 0) yield;
      const parts = site.pathD.split(/[\s,]+/);
      if (!inView(Number(parts[1]), Number(parts[2]))) {
        outOfViewIds.push(site.id);
        continue;
      }
      const key = site.topCutPosition === undefined || site.bottomCutPosition === undefined
        ? site.id : `${site.topCutPosition}:${site.bottomCutPosition}`;
      const members = atPosition.get(key);
      if (members) members.push(site);
      else atPosition.set(key, [site]);
    }
    for (const members of atPosition.values()) {
      yield;
      members.sort((a, b) => Number(b.unique) - Number(a.unique)
        || b.recognition.length - a.recognition.length || a.enzyme.localeCompare(b.enzyme));
      const site = members[0];
      const parts = site.pathD.split(/[\s,]+/);
      candidates.push({ kind: "site", site, members,
        theta: Math.atan2(Number(parts[2]) - geometry.cy, Number(parts[1]) - geometry.cx),
        text: members.map((member) => member.enzyme).join(", "),
        priority: members.some((member) => member.unique) ? 25 : 10 });
    }
  }
  const placePrimerInside = (primer: RenderedPrimer, theta: number): boolean => {
    const width = (mapTextWidth(primer.primerName, PRIMER_LABEL_FONT_PX) + 4) * u;
    const height = PRIMER_LABEL_HEIGHT * u;
    nameNear = nearTo(arcOf(primer.start, primer.end), width, height);
    const inside = primerInsideSpot(primer, theta, width, height);
    if (!inside) return false;
    reserve(inside.box);
    insideBoxes.push(inside.box);
    insideSegments.push(inside.segment);
    if (Number.isFinite(opts.drawingSize) || zoomedWorkbench) reserveOutside(inside.box, [inside.segment]);
    const { x1, y1, x2, y2 } = inside.segment;
    const short = Math.hypot(x2 - x1, y2 - y1) < 3 * u;
    primerLabels.push({ primerId: primer.id, text: primer.primerName,
      x: inside.box.x, y: inside.box.y + height / 2, anchor: "start", baseline: "middle", bounds: inside.box,
      leaderOrigin: pointOnCircle(geometry.cx, geometry.cy, (primer.innerRadius + primer.outerRadius) / 2, theta),
      leaderPathD: short ? null : `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}` });
    return true;
  };
  for (const primer of primers) {
    const theta = bpToAngle(primer.start, plasmid.length, geometry.rotationDeg)
      + primerSweep(primer, plasmid.length) / 2;
    if (!inView(...pointOnCircle(geometry.cx, geometry.cy, primer.outerRadius, theta))) {
      outOfViewIds.push(primer.id);
      continue;
    }
    if (!placePrimerInside(primer, theta)) {
      candidates.push({ kind: "primer", primer, theta, text: primer.primerName, priority: 15 });
    }
  }
  const priorityIds = new Set(opts.circularLabelPriorityIds);
  const retained = (candidate: Candidate) => priorityIds.size > 0 && (candidate.kind === "site"
    ? candidate.members.some(site => priorityIds.has(site.id))
    : priorityIds.has(candidate.kind === "feature" ? candidate.feature.id : candidate.primer.id));
  // At every zoom that names cuts, each cut name goes outside the ring before
  // any other feature name: one column per half of the ring, rows in the cuts'
  // order, nested leaders, and a "+N" line where a cluster's names do not all
  // fit (see layoutCutterColumns). Feature names then keep out of the columns.
  // A zoom lays its window out the same way, and one that carries
  // Fit names places them first, so a name drawn at Fit stays drawn.
  let hiddenCount = (opts.enzymeLabels ? 0
    : sites.filter((site) => site.restrictionClusterVisible !== false).length);
  let placedSites = 0;
  const enzymeLabelOverflow: RenderedEnzymeOverflow[] = [];
  // "+N" lines that may take their noun, and the leaders drawn before the names that come after them.
  const worded: Array<[RenderedEnzymeOverflow, { box: LabelBox; x: number }, number]> = [];
  // The bearings each cut name and its leader cover.
  const columnSectors: Arc[] = [];
  // A finite enzymeLabelLimit caps the cut names: they then take the search below the columns.
  const cutColumns = !Number.isFinite(opts.enzymeLabelLimit);
  if (cutColumns && candidates.some(candidate => candidate.kind === "site")) {
    const enzymeRank = new Map(resolveEnzymeSelection(opts.restrictionEnzymes).map((enzyme, index) => [enzyme.name, index]));
    const rankOf = (enzyme: string) => enzymeRank.get(enzyme) ?? enzymeRank.size;
    // The cloning region's anchors, its cutters, then the common set's order;
    // repeated cutters after every unique one.
    const { order } = cloningOrder(features.map(feature => feature.source), sites, rankOf);
    const siteRank = new Map(sites.map(site => [site.id, order.length + rankOf(site.enzyme) + (site.unique ? 0 : enzymeRank.size + 1)]));
    order.forEach((site, index) => siteRank.set(site.id, index));
    const cuts = new Map<string, Candidate & { kind: "site" }>();
    for (const candidate of candidates) if (candidate.kind === "site") cuts.set(candidate.site.id, candidate);
    // Workbench names paint at 96% of 12 px at every zoom, so a zoom reserves the width Fit placed a name with.
    const nameWidth = (text: string) => enzymeTextWidth(text, 11.52 * u);
    const rankAt = (site: RenderedRestrictionSite) => siteRank.get(site.id) ?? siteRank.size;
    const joined = (members: RenderedRestrictionSite[]) => members.map(member => member.enzyme).join(", ");
    // A joined name's enzymes, highest ranked first.
    const byRank = (candidate: Candidate & { kind: "site" }) => [...candidate.members].sort((a, b) => rankAt(a) - rankAt(b));
    const moreWidth = (count: number, worded?: boolean) => enzymeTextWidth(cutMoreText(count, worded), 11.52 * u);
    // Everything placed so far depends only on the feature names (an ink retry moves some outside), never on a
    // repair's order: a repair pass reuses the solve.
    let columns = spotCache.columns.get(featureLabels);
    if (!columns) spotCache.columns.set(featureLabels, columns = layoutCutterColumns([...cuts.values()].map(candidate => {
      const ranked = byRank(candidate);
      return { key: candidate.site.id, theta: candidate.theta, width: nameWidth(candidate.text), rank: rankAt(ranked[0]),
        keep: candidate.members.some(member => member.id === opts.circularLabelSelectedId) || retained(candidate),
        ...(ranked[1] ? { short: ranked.map((_, count) => nameWidth(joined(ranked.slice(0, count + 1)))), ...(opts.cutMoreSites ? { sites: ranked.length } : {}) } : {}) };
      // Ticks keep their map length (10) when zoomed; names shrink with u.
    }), { cx: geometry.cx, cy: geometry.cy, tickOuter: geometry.ringOuter + (zoom > 1 ? Math.max(10, 10 * u) : 10 * u), frame, u,
      // An in-band name's box is its whole arc's; its text never reaches past the ring.
      blocked: box => collides(box, inBandBoxes) || crossesPlacedLeader(box),
      // A ring number that found no room inside the ring sits outside it: leaders go around it too.
      crosses: crossesOutsideName,
      // A zoomed leader that touches another is drawn apart from it (the crossing check paints at 0.001 units).
      moreWidth, touch: +(zoom > 1) / 500 }));
    for (const name of columns.names) {
      const cut = cuts.get(name.key)!, { theta } = cut;
      let { site, members, text } = cut;
      // A joined name that fits no row shows the highest ranked enzymes that fit; the chip counts the others.
      if (name.short) {
        hiddenCount += members.length - name.short;
        members = byRank(cut).slice(0, name.short);
        [site] = members;
        text = joined(members);
      }
      const rel = [[name.box.x, name.box.y], [name.box.x + name.box.w, name.box.y], [name.box.x, name.box.y + name.box.h],
        [name.box.x + name.box.w, name.box.y + name.box.h]].map(([x, y]) => turn(Math.atan2(y - geometry.cy, x - geometry.cx) - theta));
      const lo = Math.min(0, ...rel), hi = Math.max(0, ...rel);
      columnSectors.push({ mid: theta + (lo + hi) / 2, half: (hi - lo) / 2 });
      reserve(name.box);
      reserveOutside(name.box, name.segments);
      enzymeLabels.push({ enzyme: site.enzyme, position: site.position, restrictId: site.id, unique: site.unique,
        ...(members.length > 1 ? { memberRestrictIds: members.map(member => member.id), memberCount: members.length } : {}),
        // A zoom paints every name on an alphabetic baseline (see the 16px line box below).
        x: name.x, y: retainFit ? name.y + 4 * u : name.y, anchor: name.anchor, baseline: retainFit ? "auto" : "middle", text, leaderPathD: name.leaderPathD });
      placedSites++;
    }
    for (const more of columns.more) {
      reserve(more.box);
      reserveOutside(more.box, []);
      const memberRestrictIds = more.keys.flatMap(key => cuts.get(key)!.members.map(member => member.id));
      // On the Workbench the line counts sites, as the chip does: a joined name it holds counts each of its enzymes.
      const line = { text: more.text, x: more.x, y: more.y, anchor: more.anchor, memberRestrictIds };
      enzymeLabelOverflow.push(line);
      if (more.wide && opts.cutMoreSites) worded.push([line, more.wide, leaderSegments.length]);
      hiddenCount += memberRestrictIds.length;
    }
    for (const key of columns.unplaced) hiddenCount += cuts.get(key)!.members.length;
    // A zoom keeps a Fit cut name no row in its window holds: it is still counted and listed, and below it tries
    // a spot inside the ring (insideSpot), where the window often has room it lacks beside the ring.
    for (let index = candidates.length - 1; index >= 0; index--) {
      const candidate = candidates[index];
      if (candidate.kind === "site" && (plain || !retained(candidate) || columns.names.some(name => name.key === candidate.site.id))) candidates.splice(index, 1);
    }
  }
  // Gene/RNA/CDS annotations of one locus need their space together. Place
  // the inner band first so its connector is not trapped by its outer copy.
  const locusPriorities = new Map<string, number>();
  const locus = (feature: RenderedFeature) => `${feature.source.start}:${feature.source.end}:${feature.source.strand}`;
  for (const candidate of candidates) if (retained(candidate) && candidate.kind === "feature") {
    const key = locus(candidate.feature);
    locusPriorities.set(key, Math.max(candidate.priority, locusPriorities.get(key) ?? 0));
  }
  for (const candidate of candidates) if (retained(candidate) && candidate.kind === "feature") {
    candidate.priority = locusPriorities.get(locus(candidate.feature))!;
  }
  const candidateIds = (candidate: Candidate) => candidate.kind === "site" ? candidate.members.map(site => site.id)
    : [candidate.kind === "feature" ? candidate.feature.id : candidate.primer.id];
  const urgent = (candidate: Candidate) => !!urgentIds && candidateIds(candidate).some(id => urgentIds.has(id));
  const chosen = (candidate: Candidate) => candidateIds(candidate).includes(opts.circularLabelSelectedId!);
  // Any feature sharing a sector with a cut-name column (including lone cuts)
  // retains generous interior fallback if exterior placement fails.
  const cutAdjacentFeatures = new Set(candidates.flatMap(candidate => {
    if (candidate.kind !== "feature") return [];
    const arc = arcOf(candidate.feature.source.start, candidate.feature.source.end);
    return columnSectors.some(sector => Math.abs(turn(sector.mid - arc.mid)) <= sector.half + arc.half + NAME_REACH)
      ? [candidate] : [];
  }));
  // Only multi-cut enzyme columns (2+ cuts clustered within 10 degrees) yield
  // the outside up front. A lone cut (such as XhoI on pET-28a-EGFP)
  // leaves surrounding features free to claim open exterior space first.
  const columnGap = Math.PI / 18;
  const denseColumnSectors = columnSectors.filter((sector, index) =>
    columnSectors.some((other, otherIndex) => otherIndex !== index
      && Math.abs(turn(sector.mid - other.mid)) <= sector.half + other.half + columnGap));
  const yieldArcs = new Map(candidates.flatMap(candidate => {
    if (candidate.kind !== "feature") return [];
    const arc = arcOf(candidate.feature.source.start, candidate.feature.source.end);
    return denseColumnSectors.some(sector => Math.abs(turn(sector.mid - arc.mid)) <= sector.half + arc.half + NAME_REACH)
      ? [[candidate, arc.half]] : [];
  }));
  // A zoom's Fit cut name that no column row held (see layoutCutterColumns above): it goes inside the ring or stays
  // listed. It exists to name more cuts, never to cost a feature or primer name.
  const rescuable = (candidate: Candidate) => retainFit && cutColumns && candidate.kind === "site";
  // Names are placed in this order: the chosen name, the names a repair promotes, the other Fit names, then the
  // names new at this zoom. Within each, Fit feature and primer names come before a zoom's Fit cut names, which take
  // the room inside the ring that the others leave. A chosen rescued cut name is not the chosen name: Fit feature
  // and primer names place first, and it leads only the other cut names. Each weight outranks the weights after it.
  const fitName = (candidate: Candidate) => retained(candidate) && candidate.kind !== "site";
  const precedence = (candidate: Candidate) => (rescuable(candidate) ? 1 : 16) * +chosen(candidate) + 8 * +urgent(candidate)
    + 4 * +retained(candidate) + 2 * +fitName(candidate);
  candidates.sort((a, b) => precedence(b) - precedence(a)
    || b.priority - a.priority || a.theta - b.theta
    || (retained(a) && retained(b) && a.kind === "feature" && b.kind === "feature"
      ? (a.feature.featureInnerRadius ?? geometry.ringInner) - (b.feature.featureInnerRadius ?? geometry.ringInner) : 0));

  // Names that found no room near their object. A name stays near its own
  // object, so one crowded cluster says nothing about the rest of the ring;
  // but once many cuts have found none (an all-enzyme overlay on a genome),
  // a cut name at least as wide as one that failed skips the search.
  const noRoom: Array<{ theta: number; width: number; height: number }> = [];
  const noRoomWidthByHeight = new Map<number, number>();
  const noRoomAt = (spot: { theta: number; width: number; height: number }) => {
    noRoom.push(spot);
    noRoomWidthByHeight.set(spot.height, Math.min(spot.width, noRoomWidthByHeight.get(spot.height) ?? Number.POSITIVE_INFINITY));
  };
  let hiddenCuts = 0;
  // One bearing step moves a name about the same screen distance at any zoom.
  const bearingStep = 0.045 / zoom;
  const gridStep = 8 * u;
  // A run over the radial of an object still to be named would pass through
  // that name's turn, so runs keep off those radials (sorted by bearing),
  // except a genome digest's cuts (RESERVED_CUT_RADIALS): a cut whose radial a
  // run covers is named inside the ring or listed. A Fit name kept at zoom
  // yields only to other Fit names: new names come later. A rescued cut name's
  // leader runs inward from its tick and crosses no run on the route ring, so
  // its radial holds no run back.
  const pending = candidates.map((candidate, index) => ({ bearing: turn(candidate.theta), index }))
    .sort((a, b) => a.bearing - b.bearing);
  const pendingBearings = pending.map(entry => entry.bearing);
  const pendingSlot = new Int32Array(candidates.length);
  const waiting = new Uint8Array(candidates.length);
  const reserveCuts = candidates.filter(candidate => candidate.kind === "site").length <= RESERVED_CUT_RADIALS;
  pending.forEach((entry, slot) => {
    pendingSlot[entry.index] = slot;
    const candidate = candidates[entry.index];
    waiting[slot] = rescuable(candidate) || (candidate.kind === "site" && !reserveCuts) ? 0 : retained(candidate) ? 2 : 1;
  });
  const pendingWithin = (from: number, to: number, rank: number): boolean => {
    if (to - from >= TAU) return waiting.some(value => value >= rank);
    const lo = turn(from), hi = lo + (to - from);
    for (const [start, end] of hi > Math.PI ? [[lo, Math.PI], [-Math.PI, hi - TAU]] : [[lo, hi]]) {
      let first = 0;
      for (let step = pendingBearings.length; step > 0; step >>= 1) {
        while (first + step <= pendingBearings.length && pendingBearings[first + step - 1] < start) first += step;
      }
      for (let slot = first; slot < pendingBearings.length && pendingBearings[slot] <= end; slot++) {
        if (waiting[slot] >= rank) return true;
      }
    }
    return false;
  };
  let candidateIndex = -1;
  for (const candidate of candidates) {
    yield;
    waiting[pendingSlot[++candidateIndex]] = 0;
    // A shared cut hides or names all of its enzymes together.
    const names = candidate.kind === "site" ? candidate.members.length : 1;
    if (candidate.kind === "site" && placedSites >= opts.enzymeLabelLimit) {
      hiddenCount += names;
      continue;
    }
    const isFeature = candidate.kind === "feature";
    const isPrimer = candidate.kind === "primer";
    // Without the columns every cut name takes the whole search, as at Fit, and is counted where it fails.
    const rescue = rescuable(candidate);
    const text = candidate.text;
    const measuredWidth = isFeature ? opts.featureLabelWidths?.[text] : undefined;
    const width = isPrimer ? (mapTextWidth(text, PRIMER_LABEL_FONT_PX) + 4) * u
      : Math.max(typeof measuredWidth === "number" && Number.isFinite(measuredWidth) ? measuredWidth : 0,
        mapTextWidth(text, isFeature ? opts.labelCharWidth * 2 : 12 * u),
        retainFit ? graphemes(text).length * 7.2 * u : 0) + 4 * u;
    // Reserve a 16px line box for 12px text on an alphabetic baseline.
    // Shrinking only the nominal middle-baseline box can make the final DOM
    // pass hide a name that the solver considered clear of its neighbours.
    const height = retainFit && !isPrimer ? 16 * u
      : isFeature ? opts.labelHeight : isPrimer ? PRIMER_LABEL_HEIGHT * u : ENZYME_LABEL_HEIGHT * u;
    const baseline = retainFit && !isPrimer ? "auto" as const : "middle" as const;
    const inkBox = (x: number, y: number, anchor: "start" | "end" | "middle"): LabelBox => {
      const advance = Math.max(measuredWidth ?? 0, (candidate.kind === "site" ? enzymeTextWidth : mapTextWidth)(text, 12 * u));
      return { x: x - (anchor === "end" ? advance : anchor === "middle" ? advance / 2 : 0) + 0.5 * u,
        y: y - 8.5 * u, w: advance - u, h: 10.4 * u };
    };
    if (!(candidate.kind === "site" && hiddenCuts <= CUT_NAME_SEARCHES_AFTER_NO_ROOM)
      && !retained(candidate) && !(candidate.kind === "feature" && yieldArcs.has(candidate))
      && ((candidate.kind === "site" && hiddenCuts > DENSE_CUT_NAME_FAILURES
        && width >= (noRoomWidthByHeight.get(height) ?? Number.POSITIVE_INFINITY))
        || noRoom.some(spot => spot.height === height && width >= spot.width
          && Math.abs(turn(candidate.theta - spot.theta)) < NAME_REACH / 2))) {
      hiddenCount += names;
      continue;
    }
    const ownArc = isFeature ? arcOf(candidate.feature.source.start, candidate.feature.source.end)
      : isPrimer ? arcOf(candidate.primer.start, candidate.primer.end) : { mid: candidate.theta, half: 0 };
    nameNear = nearTo(ownArc, width, height, baseline);
    // Text can be narrower than the reserved box. Anchor it at the end
    // nearest its object's bearing so the unused width stays on the far side.
    const textAnchor = (box: LabelBox, previous: "start" | "end" = "start") => {
      const off = (x: number) => Math.max(0, Math.abs(turn(Math.atan2(box.y + height / 2 - geometry.cy,
        x - geometry.cx) - ownArc.mid)) - ownArc.half);
      const left = off(box.x), right = off(box.x + box.w);
      return right < left ? "end" as const : left < right ? "start" as const : previous;
    };
    nameKey = `${ownArc.mid}:${ownArc.half}:${baseline}`;
    // A box touches the bearing it is anchored on, so no box anchored farther
    // than this from the candidate's bearing can be near its object.
    const nearReach = Math.min(LABEL_BEARING_REACH,
      2 * ownArc.half + NAME_REACH + (width + height) / Math.max(1, geometry.ringOuter));
    const startRadius = isFeature
      ? candidate.feature.featureOuterRadius ?? geometry.ringOuter
      : isPrimer ? geometry.ringOuter : geometry.ringOuter + 10 * u;
    // The leader leaves the site radially, follows a route ring just outside
    // the ring (below every name), then runs straight to the name's box.
    const routeRadius = geometry.ringOuter + 12 * u;
    // Two runs touch only where both leave one radial, in opposite directions
    // or with no run at all; elsewhere they keep a gap apart.
    const runGap = gap / routeRadius;
    const rank = chosen(candidate) ? 3 : retained(candidate) ? 2 : 1;
    const runClear = (theta: number) => {
      const mid = (theta + candidate.theta) / 2, half = Math.abs(theta - candidate.theta) / 2;
      // A leader that runs more than 18 degrees round the ring reads as another object's.
      if (half > LEADER_RUN_MAX / 2) return false;
      // A radial within the gap of this one leaves room for one leader only.
      if (half > 0 && (theta > candidate.theta
        ? pendingWithin(candidate.theta + runGap, theta + runGap, rank)
        : pendingWithin(theta - runGap, candidate.theta - runGap, rank))) return false;
      return routeRuns.every(run => (Math.abs(turn(run.start - candidate.theta)) < 1e-9
        && (half === 0 || run.half === 0 || run.dir !== Math.sign(theta - candidate.theta)))
        || Math.abs(turn(run.mid - mid)) >= run.half + half + runGap);
    };
    // Routes depend on bearing, not on the candidate box or clearance pass.
    // Cache their exact sampled geometry and the invariant prefix collision.
    const routes = new Map<number, { routeEnd: [number, number]; segments: LeaderSegment[]; blocked: boolean }>();
    const routeAt = (theta: number) => {
      const cached = routes.get(theta);
      if (cached) return cached;
      const [startX, startY] = pointOnCircle(geometry.cx, geometry.cy, startRadius, candidate.theta);
      const routeEnd = pointOnCircle(geometry.cx, geometry.cy, routeRadius, theta);
      const segments: LeaderSegment[] = [];
      const arcSteps = Math.ceil(Math.abs(theta - candidate.theta) / 0.08);
      let x1 = startX;
      let y1 = startY;
      let blocked = !runClear(theta);
      for (let i = 0; i <= arcSteps && !blocked; i++) {
        const [x2, y2] = pointOnCircle(geometry.cx, geometry.cy, routeRadius,
          candidate.theta + ((theta - candidate.theta) * i) / Math.max(1, arcSteps));
        const segment = { x1, y1, x2, y2 };
        segments.push(segment);
        // The first segment is the radial run, which leaderTo tests once.
        // Workbench radials and route runs keep their spacing through runClear.
        if (crossesOutsideName(segment) || (Number.isFinite(opts.drawingSize) && crowdsLeader(segment))
          || (i > 0 && crossesLeader(segment))) {
          blocked = true;
          break;
        }
        x1 = x2;
        y1 = y2;
      }
      const route = { routeEnd, segments, blocked };
      routes.set(theta, route);
      return route;
    };
    const leaderVia = (theta: number, box: LabelBox) => {
      const route = routeAt(theta);
      const [routeEndX, routeEndY] = route.routeEnd;
      const end: [number, number] = [Math.max(box.x, Math.min(box.x + box.w, routeEndX)),
        Math.max(box.y, Math.min(box.y + box.h, routeEndY))];
      // Use the last sampled point directly: its floating-point coordinates
      // can differ slightly from the separately calculated route endpoint.
      const last = route.segments[route.segments.length - 1];
      const final = { x1: last.x2, y1: last.y2, x2: end[0], y2: end[1] };
      return { theta, end, routeEnd: route.routeEnd, segments: [...route.segments, final] };
    };
    // An outer name may take its straight run through a gap between inner
    // names, so it leaves the route ring at the nearest clear bearing. If no
    // route fits, keep the name in the existing hidden-name list.
    const leaders = new WeakMap<LabelBox, ReturnType<typeof leaderVia> | null>();
    // The radial run from the object to the route ring is the same for every
    // route, and like the final run it may cross no placed leader: the outside
    // search that calls this runs only when that run is clear (radialBlocked).
    const leaderTo = (theta: number, box: LabelBox) => {
      if (leaders.has(box)) return leaders.get(box)!;
      for (let step = 0; step <= 8; step++) {
        for (const sign of step === 0 ? [0] : [-1, 1]) {
          const bearing = theta + sign * step * bearingStep;
          // A run longer than the name's reach leads the eye past its object.
          if (Math.abs(bearing - candidate.theta) > nearReach) continue;
          const [routeX, routeY] = pointOnCircle(geometry.cx, geometry.cy, routeRadius, bearing);
          const arcSteps = Math.ceil(Math.abs(bearing - candidate.theta) / 0.08);
          const [x1, y1] = pointOnCircle(geometry.cx, geometry.cy, routeRadius,
            candidate.theta + ((bearing - candidate.theta) * arcSteps) / Math.max(1, arcSteps));
          const final = { x1, y1, x2: Math.max(box.x, Math.min(box.x + box.w, routeX)),
            y2: Math.max(box.y, Math.min(box.y + box.h, routeY)) };
          // Most rejected routes hit a name on the final straight run. Test
          // that first, before constructing their entire sampled arc.
          if (crossesOutsideName(final) || crowdsLeader(final) || routeAt(bearing).blocked) continue;
          if (crossesLeader(final)) continue;
          const leader = leaderVia(bearing, box);
          leaders.set(box, leader);
          return leader;
        }
      }
      leaders.set(box, null);
      return null;
    };
    // The first outside slot on the name's own bearing: of two open boxes, the one nearer it wins.
    const originalX = geometry.cx + (geometry.ringOuter + 23 * u) * Math.cos(candidate.theta);
    const originalY = geometry.cy + (geometry.ringOuter + 23 * u) * Math.sin(candidate.theta);
    // Iterate in row-major order with repeated-addition coordinates.
    // Clip each row to the intersection of the two bearing half-planes; the
    // exact atan2 reach check remains the final authority at the boundaries.
    let fallbackSpots: Array<{ box: LabelBox; distance: number; offset: number }> | undefined;
    const fallback = function* (): Generator<void, Array<{ box: LabelBox; distance: number; offset: number }>> {
      if (fallbackSpots) return fallbackSpots;
      fallbackSpots = [];
      const xs: number[] = [];
      for (let x = frame.left; x + width <= frame.right; x += gridStep) xs.push(x);
      const lower = candidate.theta - nearReach;
      const upper = candidate.theta + nearReach;
      for (let y = frame.top; y + height <= frame.bottom; y += gridStep) {
        const py = y + height / 2 - geometry.cy;
        let minX = Number.NEGATIVE_INFINITY;
        let maxX = Number.POSITIVE_INFINITY;
        // sin(lower)*px <= cos(lower)*py;
        // -sin(upper)*px <= -cos(upper)*py.
        for (const [a, b] of [[Math.sin(lower), Math.cos(lower) * py], [-Math.sin(upper), -Math.cos(upper) * py]]) {
          if (a > 1e-12) maxX = Math.min(maxX, b / a);
          else if (a < -1e-12) minX = Math.max(minX, b / a);
          else if (b < -1e-9) { minX = 1; maxX = 0; }
        }
        if (minX > maxX) continue;
        // Yield only for rows the bearing window reaches.
        yield;
        const left = minX + geometry.cx - width / 2;
        const right = maxX + geometry.cx - width / 2;
        // One extra cell on each edge makes clipping conservative even for
        // cardinal bearings and accumulated floating-point grid rounding.
        const first = Math.max(0, Math.floor((left - frame.left) / gridStep) - 1);
        const last = Math.min(xs.length - 1, Math.ceil((right - frame.left) / gridStep) + 1);
        for (let i = first; i <= last; i++) {
          const x = xs[i];
          const bearing = Math.atan2(y + height / 2 - geometry.cy, x + width / 2 - geometry.cx);
          const offset = Math.atan2(Math.sin(bearing - candidate.theta), Math.cos(bearing - candidate.theta));
          if (Math.abs(offset) > nearReach) continue;
          fallbackSpots.push({ box: { x, y, w: width, h: height }, offset,
            distance: (x - originalX) ** 2 + (y + height / 2 - originalY) ** 2 });
        }
      }
      return fallbackSpots;
    };
    let selected: { x: number; y: number; theta: number; box: LabelBox; anchor: "start" | "middle" | "end";
      leader: ReturnType<typeof leaderVia> } | null = null;
    const isPoint = candidate.kind === "feature" && candidate.point;
    // Check once whether this candidate's radial stub is already blocked by a
    // placed enzyme/feature leader; if so, skip the full exterior grid scan.
    // Another name's radial run at the same bearing lies along this one.
    let radialBlocked: boolean;
    {
      const cos = Math.cos(candidate.theta), sin = Math.sin(candidate.theta);
      const radial = { x1: geometry.cx + startRadius * cos, y1: geometry.cy + startRadius * sin,
        x2: geometry.cx + routeRadius * cos, y2: geometry.cy + routeRadius * sin };
      radialBlocked = leaderIndex.some(segmentBounds(radial, 0), (other) =>
        Math.abs((other.x2 - other.x1) * sin - (other.y2 - other.y1) * cos)
          > 1e-6 * Math.hypot(other.x2 - other.x1, other.y2 - other.y1)
        && leadersCross(radial, other));
    }
    const yielded = candidate.kind === "feature" && yieldArcs.has(candidate);
    // A yielding feature (behind a multi-cut enzyme column) takes a compact,
    // primer-safe interior pocket (<= 8 line heights) first so it does not
    // compete with the column; if only a deeper detour would fit inside, try
    // open exterior space before falling back to a deeper interior pocket.
    // A zoom's last repair tries outside first.
    besideText = true;
    const early = yielded && repairPass < 3
      ? insideSpot(candidate.feature, candidate.theta, width, height, true, 8 * height)
      : null;
    besideText = false;
    // Full exterior search for every feature clear of multi-cut columns (including
    // those beside lone cuts), and for yielding features whose interior pocket was full.
    const crowdedOutside = yielded && columnSectors.length >= 25;
    for (const clearance of [routeClearRadius, clearRadius]) {
      if (selected || early || radialBlocked || rescue) break;
      ringClearance = clearance;
      // Retained Fit names use finer slots as the outside margin narrows.
      // Keep the same maximum reach and the same crossing rules.
      const radialStep = retainFit ? 1 : clearance === routeClearRadius ? 15 : 5;
      const radialTiers = 135 / radialStep;
      // Sweep nearby bearings before increasing the radius. The bounded search
      // keeps dense 50 kb maps predictable and preserves a short leader.
      for (let step = 0; step <= 14 && step * bearingStep <= nearReach && !selected; step++) {
        yield;
        for (const sign of step === 0 ? [0] : [-1, 1]) {
          const theta = candidate.theta + sign * step * bearingStep;
          const cos = Math.cos(theta);
          const sin = Math.sin(theta);
          const anchor = anchorForAngle(theta).anchor;
          for (let tier = 0; tier <= radialTiers; tier++) {
            const radius = geometry.ringOuter + (23 + tier * radialStep) * u;
            const x = geometry.cx + radius * cos;
            const y = geometry.cy + radius * sin;
            const box = { x: anchor === "middle" ? x - width / 2 : anchor === "end" ? x - width : x,
              y: y - height / 2, w: width, h: height };
            if (!boxInsideFrame(box, outer)) break;
            // A zoomed window holds few of these boxes: test it first.
            if (!boxInsideFrame(box, frame) || !nameNear(box) || !free(box)) continue;
            const leader = leaderTo(theta, box);
            if (leader) { selected = { x, y, theta, box, anchor, leader }; break; }
          }
          if (selected) break;
        }
      }
      if ((!selected && !crowdedOutside) || isPoint) {
        // A long name may fit in a side pocket even when no swept bearing has
        // enough horizontal room. Search the frame for the closest open box, but
        // only within about one clock hour of the site: a name any farther away
        // reads as another site's name, so it is hidden and listed instead.
        // A point feature's name takes the closest box even when a swept
        // bearing found one, so it sits as near its mark as the frame allows.
        let bestDistance = selected
          ? (selected.box.x - originalX) ** 2 + (selected.box.y + height / 2 - originalY) ** 2
          : Number.POSITIVE_INFINITY;
        let searched = 0;
        for (const { box, distance, offset } of yield* fallback()) {
          if (++searched % 32 === 0) yield;
          if (distance >= bestDistance || !free(box) || !nameNear(box)) continue;
          const leader = leaderTo(candidate.theta + offset, box);
          if (!leader) continue;
          bestDistance = distance;
          const { x, y } = box;
          const anchor = x + width / 2 < geometry.cx ? "end" : "start";
          selected = { x: anchor === "end" ? x + width : x, y: y + height / 2,
            theta: candidate.theta + offset, box, anchor, leader };
        }
      }
    }
    const retainInside = retainFit && retained(candidate);
    if (!selected && candidate.kind !== "primer") {
      // Zoom can leave no outside margin beside a still-visible feature.
      // Retain its name in a clear interior pocket, on a leader from its own
      // band. The connector may cross annotation bands, but never another
      // name or leader; the text itself still clears every band. Any other
      // name with no room near its object outside (at 12 and 6 o'clock in a
      // wide pane) also tries a pocket: a cut's leader continues its tick
      // inward, a feature's leaves its own band and crosses no other.
      const mark = candidate.kind === "feature" ? (isPoint || !retainInside ? candidate.feature : {
        id: candidate.feature.id, featureInnerRadius: candidate.feature.featureOuterRadius ?? geometry.ringOuter,
      })
        : { id: candidate.site.id, featureInnerRadius: geometry.ringOuter + 2 };
      // A pocket lies within eight lines of its mark, so a dense map's
      // search stays small. Cut-adjacent features that could not fit outside
      // (or inside within 8 lines) may still take a deeper pocket (16 lines).
      const cutAdjacent = candidate.kind === "feature" && cutAdjacentFeatures.has(candidate);
      besideText = candidate.kind === "feature" || rescue;
      const inside = early ?? (cutAdjacent
        ? (yielded ? null : insideSpot(mark, candidate.theta, width, height, true, 8 * height))
          ?? insideSpot(mark, candidate.theta, width, height, true, 16 * height)
        : insideSpot(mark, candidate.theta, width, height,
          candidate.kind === "site" || (retainInside && !isPoint), isPoint ? undefined : 8 * height, rescue));
      besideText = false;
      if (inside) {
        reserve(inside.box);
        reserveOutside(inside.box, inside.segments);
        const { x1, y1 } = inside.segment;
        // The box is wider than the text: painted text runs down to four
        // fifths of its estimate. At Fit the text starts the box unless text
        // that narrow would then stand beyond its reach of the feature while
        // the far end of the box is beside it. The unused width is many
        // degrees near the ring centre, so there the text ends the box.
        const span = (x: number, ink: number): LabelBox => ({ ...inside.box, x: x - 2 * u, w: ink + 4 * u });
        const anchor = inside.anchor ?? (retainFit ? textAnchor(inside.box)
          : isFeature && !nameNear(span(inside.box.x, measuredWidth ?? 0.8 * (width - 4 * u)))
            && nameNear(span(inside.box.x + width, 0)) ? "end" as const : "start" as const);
        const position = { text, x: anchor === "end" ? inside.box.x + width : inside.box.x,
          y: inside.box.y + (retainFit ? 12 * u : height / 2),
          anchor, baseline, placement: "inside" as const,
          leaderPathD: `M ${fmt(x1)} ${fmt(y1)}`
            + inside.segments.map(segment => ` L ${fmt(segment.x2)} ${fmt(segment.y2)}`).join("") };
        if (candidate.kind === "feature") labels.push({ ...candidate.label, ...position,
          textPathD: undefined, bounds: inside.box, rotationDeg: undefined });
        else {
          enzymeLabels.push({ ...position, enzyme: candidate.site.enzyme, position: candidate.site.position,
            restrictId: candidate.site.id, unique: candidate.site.unique,
            ...(names > 1 ? { memberRestrictIds: candidate.members.map(site => site.id), memberCount: names } : {}) });
          placedSites++;
          if (rescue) {
            // Its cluster's "+N" line, if any, no longer counts it.
            const ids = candidateIds(candidate), at = enzymeLabelOverflow.findIndex(line => line.memberRestrictIds.includes(ids[0]));
            const rest = enzymeLabelOverflow[at]?.memberRestrictIds.filter(id => !ids.includes(id));
            if (rest?.length) Object.assign(enzymeLabelOverflow[at], { memberRestrictIds: rest, text: cutMoreText(rest.length) });
            else if (rest) enzymeLabelOverflow.splice(at, 1);
            hiddenCount -= names;
            spotCache.rescued = true;
          }
        }
        if (anchor !== "start" && !rescue) {
          const label = candidate.kind === "feature" ? labels[labels.length - 1] : enzymeLabels[enzymeLabels.length - 1];
          anchorChanges.push({ box: inkBox(label.x, label.y, label.anchor),
            restore: () => { label.anchor = "start"; label.x = inside.box.x; } });
        }
        continue;
      }
    }
    if (!selected) {
      // A rescued cut name is already counted, and its search inside the ring says nothing of the room outside it.
      if (!rescue) {
        noRoomAt({ theta: candidate.theta, width, height });
        hiddenCount += names;
      }
      if (candidate.kind === "site") hiddenCuts++;
      continue;
    }
    const previousAnchor = selected.anchor, previousX = selected.x;
    // Keep the chosen collision box and leader route; only the text's
    // alignment within that box changes.
    if (retainFit && selected.anchor !== "middle") {
      // A tie keeps the glyphs on their original side.
      selected.anchor = textAnchor(selected.box, selected.anchor);
      selected.x = selected.anchor === "end" ? selected.box.x + selected.box.w : selected.box.x;
    }
    reserve(selected.box);
    reserveOutside(selected.box, selected.leader.segments);
    routeRuns.push({ start: candidate.theta, mid: (candidate.theta + selected.leader.theta) / 2,
      half: Math.abs(selected.leader.theta - candidate.theta) / 2, dir: Math.sign(selected.leader.theta - candidate.theta) });
    const [startX, startY] = pointOnCircle(geometry.cx, geometry.cy, startRadius, candidate.theta);
    const [routeStartX, routeStartY] = pointOnCircle(geometry.cx, geometry.cy, routeRadius, candidate.theta);
    const [routeEndX, routeEndY] = selected.leader.routeEnd;
    const [endX, endY] = selected.leader.end;
    const sweep = selected.leader.theta >= candidate.theta ? 1 : 0;
    const leaderPathD = `M ${fmt(startX)} ${fmt(startY)} L ${fmt(routeStartX)} ${fmt(routeStartY)}`
      + ` A ${fmt(routeRadius)} ${fmt(routeRadius)} 0 0 ${sweep} ${fmt(routeEndX)} ${fmt(routeEndY)}`
      + ` L ${fmt(endX)} ${fmt(endY)}`;
    if (candidate.kind === "feature") {
      labels.push({ ...candidate.label, text, x: selected.x, y: retainFit ? selected.box.y + 12 * u : selected.y,
        anchor: selected.anchor, baseline, placement: "external",
        textPathD: undefined, bounds: selected.box, rotationDeg: undefined, leaderPathD });
    } else if (candidate.kind === "primer") {
      primerLabels.push({ primerId: candidate.primer.id, text, x: selected.x, y: selected.y,
        anchor: selected.anchor, baseline: "middle", bounds: selected.box, leaderPathD });
    } else {
      enzymeLabels.push({ enzyme: candidate.site.enzyme, position: candidate.site.position,
        restrictId: candidate.site.id,
        ...(names > 1 ? { memberRestrictIds: candidate.members.map((member) => member.id), memberCount: names } : {}),
        x: selected.x, y: retainFit ? selected.box.y + 12 * u : selected.y,
        anchor: selected.anchor, baseline, unique: candidate.site.unique,
        text, leaderPathD });
      placedSites++;
    }
    if (selected.anchor !== previousAnchor) {
      const label = candidate.kind === "feature" ? labels[labels.length - 1]
        : candidate.kind === "primer" ? primerLabels[primerLabels.length - 1] : enzymeLabels[enzymeLabels.length - 1];
      anchorChanges.push({ box: inkBox(label.x, label.y, label.anchor),
        restore: () => { label.anchor = previousAnchor; label.x = previousX; } });
    }
  }
  // Later routes and the name's own route must clear the newly anchored
  // glyphs too. Restore only the alignment; keep every placement and route.
  for (const change of anchorChanges) if (leaderIndex.some(change.box,
    segment => segmentCrossesBox(segment, change.box, 0.5))) change.restore();
  // A worded line keeps clear of the feature and primer names placed after it.
  for (const [more, { box, x }, from] of worded) {
    if (![...labels, ...primerLabels].some(label => label.bounds && boxesOverlapWithPadding(label.bounds, box, 0))
      && !leaderSegments.slice(from).some(segment => segmentCrossesBox(segment, box))) Object.assign(more, { text: cutMoreText(more.memberRestrictIds.length, true), x });
  }
  // A leader from an inner lane runs out through the bands beyond it. A name painted on its band by measured ink
  // keeps its text off every leader: it slides along its own arc to the nearest clear stretch, if there is one.
  // A name that finds no clear stretch goes back outside: measuring must not leave a leader through a name.
  const crossed = new Set<string>();
  for (let index = 0; index < labels.length; index++) {
    const label = labels[index];
    const feature = label.placement === "in-band" && label.inkDyEm !== undefined ? featureById.get(label.featureId) : undefined;
    if (!feature) continue;
    const clear = inBandLabelClearOfLeaders(label, feature, plasmid, geometry, opts, leaderSegments, window ? frame : null);
    if (clear) labels[index] = clear;
    else if (!inkRetry) crossed.add(label.featureId);
  }
  let result = crossed.size ? yield* placeCompleteCircularLabels(featureLabels.map((label) => {
    if (!crossed.has(label.featureId)) return label;
    const { textPathD: _d, textPathReversed: _r, textPathRadius: _radius, textPathSpanRad: _span, bounds: _bounds,
      rotationDeg: _rotation, inkDyEm: _dy, ...outside } = label;
    return { ...outside, placement: "external" as const };
  }), features, sites, plasmid, geometry, opts, window, fixed, primers, fixedLeaders, urgentIds, repairPass, staticClear,
  spotCache, true, plain) : { labels, enzymeLabels, enzymeLabelOverflow, primerLabels, hiddenCount, outOfViewIds, leaderSegments };
  // The cuts a result names, its feature and primer names, and every id it names.
  const cutIds = (placed: typeof result) => placed.enzymeLabels.flatMap(label =>
    label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : []));
  const featureIds = (placed: typeof result) => [...placed.labels.map(label => label.featureId),
    ...placed.primerLabels.map(label => label.primerId)];
  const namedIds = (placed: typeof result) => new Set([...featureIds(placed), ...cutIds(placed)]);
  // Whether the names in `ids` include every Fit feature and primer name a result places.
  const covers = (ids: Set<string>, other: typeof result) => featureIds(other).every(id => ids.has(id) || !priorityIds.has(id));
  // The Fit names among this pass's candidates that a result leaves out.
  const missing = (ids: Set<string>) => candidates.filter(candidate => retained(candidate)
    && candidateIds(candidate).some(id => !ids.has(id)));
  const omitted = missing(namedIds(result));
  const lost = omitted.filter(fitName);
  // An ink retry above repairs its own result.
  if (!crossed.size && retainFit && repairPass < 3 && omitted.length) {
    // A Fit feature or primer name outweighs every cut name: a repair names more cuts only while it names as many of the rest.
    const weight = (list: Candidate[]) => list.reduce((sum, candidate) => sum + (candidate.kind === "site" ? 1 : 1e4), 0);
    // While a Fit feature or primer name is missing, a repair promotes only those names, as the zoom did before
    // cut names went inside the ring. Once all of them are placed, a first pass may promote its missing cut names
    // ahead of them; the retry is kept only if it still places every one. Each pass is a whole solve, and a chain
    // of cut-name repairs on a dense map names few more, so later passes do not promote cut names alone.
    const loci = new Set(omitted.flatMap(candidate => candidate.kind === "feature" ? [locus(candidate.feature)] : []));
    const first = new Set(urgentIds ?? []);
    for (const id of (lost.length ? lost : omitted).flatMap(candidateIds)) first.add(id);
    // The selected cut name leads the cut names a repair promotes, as it led them in the pass it repairs.
    if (!lost.length && opts.circularLabelSelectedId) first.add(opts.circularLabelSelectedId);
    for (const candidate of candidates) if (retained(candidate) && candidate.kind === "feature"
      && loci.has(locus(candidate.feature))) first.add(candidate.feature.id);
    // Each repair protects another Fit locus. On a repeated locus, or after
    // two, a last repair tries the names outside first, so a
    // crowded genome cannot stall zoom settling: a name with no spot near
    // its object stays listed however it is ordered.
    if (lost.length || !repairPass) {
      const retry = yield* placeCompleteCircularLabels(featureLabels, features, sites, plasmid, geometry, opts,
        window, fixed, primers, fixedLeaders, first, first.size > (urgentIds?.size ?? 0) ? repairPass + 1 : 3, staticClear, spotCache,
        inkRetry, plain);
      // A retry that names more cuts, and no more Fit feature or primer names, must keep every Fit name this pass
      // names: a count could hide a swap.
      const ids = namedIds(retry), again = missing(ids);
      if (weight(again) < weight(omitted) && (again.filter(fitName).length < lost.length || covers(ids, result))) result = retry;
    }
  }
  // The guarantee, checked whole: a zoom with rescued cut names places every Fit feature and primer name that the
  // same zoom places without them (the plain solve, as before cut names went inside the ring), or it shows that solve.
  // Two cases need no check. A solve that names no cut inside the ring in any pass names what the plain solve names:
  // a cut name that finds no spot leaves no trace, and its radial holds no run back. A first pass with no ink retry
  // that leaves none of its Fit feature or primer names out names every one in view (its names on their bands and
  // inside primer names stay), and so does every result it keeps.
  if (!urgentIds && !inkRetry && !plain && spotCache.rescued && (crossed.size || lost.length)) {
    // This first pass's own inputs, solved plain.
    const base = yield* placeCompleteCircularLabels(featureLabels, features, sites, plasmid, geometry, opts, window, fixed,
      primers, fixedLeaders, urgentIds, repairPass, staticClear, spotCache, inkRetry, true);
    if (!covers(namedIds(result), base)) result = base;
  }
  return result;
}

/**
 * Widen the short side of the extents to the frame's aspect ratio. The fitted
 * scale does not change, but the viewBox then matches the host box, so the
 * zoomed viewBox is exactly what the user sees rather than a letterboxed part
 * of it, and zoomed labels can use the host's long axis.
 */
function matchLabelFrameAspect(
  extents: { minX: number; minY: number; width: number; height: number },
  frame: LayoutOptions["labelFrame"],
): { minX: number; minY: number; width: number; height: number } {
  if (!frame || !(frame.width > 0) || !(frame.height > 0)) return extents;
  const aspect = frame.width / frame.height;
  const cx = extents.minX + extents.width / 2;
  const cy = extents.minY + extents.height / 2;
  const width = Math.max(extents.width, extents.height * aspect);
  const height = Math.max(extents.height, extents.width / aspect);
  return { minX: cx - width / 2, minY: cy - height / 2, width, height };
}

/** Margin `computeExtents` keeps around every label box. */
const EXTENTS_PAD = 20;

function computeExtents(
  geometry: MapGeometry,
  labelBoxes: Array<{ x: number; y: number; w: number; h: number }>,
  enzymeLabels: RenderedEnzymeLabel[],
  squareExtents: boolean,
): { minX: number; minY: number; width: number; height: number } {
  // Compute extents for viewport-based viewBox in render.ts. The base map is
  // 640×640, but label text can extend beyond the label anchor, especially on
  // dense long-name plasmids. Include real label boxes so labels stay inside
  // the SVG viewport instead of being clipped by preserveAspectRatio scaling.
  const viewBoxPad = EXTENTS_PAD;
  let minX = -viewBoxPad;
  let minY = -viewBoxPad;
  let maxX = geometry.width + viewBoxPad;
  let maxY = geometry.height + viewBoxPad;

  const includeBox = (box: { x: number; y: number; w: number; h: number }) => {
    minX = Math.min(minX, box.x - viewBoxPad);
    minY = Math.min(minY, box.y - viewBoxPad);
    maxX = Math.max(maxX, box.x + box.w + viewBoxPad);
    maxY = Math.max(maxY, box.y + box.h + viewBoxPad);
  };

  for (const box of labelBoxes) includeBox(box);
  for (const label of enzymeLabels) {
    includeBox(enzymeLabelBox(label));
  }

  // Keep the biological ring locked to the visual centre. A single
  // long label on one side would otherwise expand only that side of the viewBox,
  // shifting the ring away from the pane centre on every label reflow. Expand each axis
  // symmetrically around the geometry centre. Portable maps keep one square
  // half-extent; wide inspection panes may retain the independent X/Y halves
  // so a long side label does not unnecessarily reduce vertical screen scale.
  const halfX = Math.max(geometry.cx - minX, maxX - geometry.cx);
  const halfY = Math.max(geometry.cy - minY, maxY - geometry.cy);
  const extentHalfX = squareExtents ? Math.max(halfX, halfY) : halfX;
  const extentHalfY = squareExtents ? Math.max(halfX, halfY) : halfY;
  return {
    minX: geometry.cx - extentHalfX,
    minY: geometry.cy - extentHalfY,
    width: extentHalfX * 2,
    height: extentHalfY * 2,
  };
}

/**
 * Put readable names directly on broad feature bands and reserve external
 * leaders for compact annotations so the map stays scannable at a glance while
 * short promoters, primers, and cut-adjacent features retain precise leaders.
 */
function inBandTextPathD(
  geometry: MapGeometry,
  radius: number,
  thetaMid: number,
  span: number,
  reversed: boolean,
): string {
  const halfSpan = span / 2;
  const thetaStart = reversed ? thetaMid + halfSpan : thetaMid - halfSpan;
  const thetaEnd = reversed ? thetaMid - halfSpan : thetaMid + halfSpan;
  const [startX, startY] = pointOnCircle(
    geometry.cx,
    geometry.cy,
    radius,
    thetaStart,
  );
  const [endX, endY] = pointOnCircle(
    geometry.cx,
    geometry.cy,
    radius,
    thetaEnd,
  );
  const largeArc = span > Math.PI ? 1 : 0;
  const sweep = reversed ? 0 : 1;
  return [
    `M ${fmt(startX)} ${fmt(startY)}`,
    `A ${fmt(radius)} ${fmt(radius)} 0 ${largeArc} ${sweep} ${fmt(endX)} ${fmt(endY)}`,
  ].join(" ");
}

/**
 * Exact axis-aligned envelope for a short annular text sector. Evaluating both
 * radii at the sector endpoints plus every cardinal angle inside the sector
 * captures the extrema without approximating curved text as a straight box.
 */
export function inBandLabelArcBounds(
  geometry: Pick<MapGeometry, "cx" | "cy">,
  radius: number,
  thetaMid: number,
  span: number,
  visualHeight = IN_BAND_LABEL_VISUAL_HEIGHT_PX,
): { x: number; y: number; w: number; h: number } {
  const halfSpan = Math.max(0, span) / 2;
  const thetaStart = thetaMid - halfSpan;
  const thetaEnd = thetaMid + halfSpan;
  const halfHeight = Math.max(0, visualHeight) / 2;
  const innerRadius = Math.max(0, radius - halfHeight);
  const outerRadius = Math.max(innerRadius, radius + halfHeight);
  const angles = [thetaStart, thetaEnd];
  const cardinalStep = Math.PI / 2;
  const firstCardinal = Math.ceil(thetaStart / cardinalStep);
  const lastCardinal = Math.floor(thetaEnd / cardinalStep);
  for (let index = firstCardinal; index <= lastCardinal; index++) {
    angles.push(index * cardinalStep);
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const theta of angles) {
    for (const sampleRadius of [innerRadius, outerRadius]) {
      const [x, y] = pointOnCircle(
        geometry.cx,
        geometry.cy,
        sampleRadius,
        theta,
      );
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return {
    x: minX,
    y: minY,
    w: Math.max(0, maxX - minX),
    h: Math.max(0, maxY - minY),
  };
}

/**
 * Geometry of a candidate in-band label, plus the verdict on whether the
 * renderer can actually paint it there.
 *
 * Shared by `computeLabels` (which needs the verdict BEFORE it picks label
 * text, because an in-band label costs no viewBox margin and so is exempt from
 * the size budget) and `placeEligibleLabelsInBand` (which needs the geometry).
 */
function inBandLabelMetrics(
  feature: RenderedFeature,
  plasmid: Plasmid,
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
  text: string,
): { fits: boolean; radius: number; inset: number; textPathSpan: number; boundsSpan: number; inkDyEm?: number } {
  const outer = feature.featureOuterRadius ?? geometry.ringOuter;
  const inner = feature.featureInnerRadius ?? geometry.ringInner;
  const radius = (outer + inner) / 2;
  const bandThickness = Math.max(0, outer - inner);
  const angularSpan = labelSpanRad(feature.source, plasmid);
  const availableArcLength = angularSpan * radius;
  const paintScale = opts.completeCircularLabels ? sanitizeLabelScale(opts.labelScale) : 1;
  // Measured live on the Workbench map (`labelScale` layout units paint as one px there); else the upper-bound estimates.
  const ink = measuredNameInk(opts, text);
  // A name there keeps its screen size as the map zooms in, and so does its padding; the end inset still clears
  // the arrowhead. A shortened name, or one whose feature keeps its circle only while the name is outside, keeps
  // the Fit padding, so the full name outside wins as at Fit.
  const k = opts.completeCircularLabels && !feature.glyphCircle && text === feature.source.name ? 1 / Math.max(1, opts.viewport.scale) : 1;
  const inset = Math.max(IN_BAND_LABEL_END_INSET_PX * k, Math.min(IN_BAND_LABEL_END_INSET_PX, 0.7 * bandThickness));
  const pad = (4 + IN_BAND_LABEL_PATH_PAD_PX) * k;
  const estimate = mapTextWidth(text, opts.labelCharWidth * 2);
  const labelWidth = (ink ? ink.width * paintScale : estimate) + pad;
  const usableArcLength = Math.max(0, availableArcLength - inset * 2);
  const textPathSpan = labelWidth / radius;

  // Match the eligibility check to what the renderer actually paints:
  // a glyph run following the feature's midline arc, centred on its ink. The
  // name's own ink (dots, accents, descenders) must sit inside the band with
  // NAME_BAND_CLEARANCE_PX each side, measured in screen px: `labelScale`
  // layout units paint as one px on the complete-label map.
  // Names that cannot fit remain external labels with a precise leader.
  const bandPx = bandThickness / paintScale;
  const fits =
    (ink
      // A glyph sits on a tangent to the arc, so its outer corners rise up to (1 em)² / 8R off the band's curve.
      ? ink.ascent + ink.descent + 2 * (NAME_BAND_CLEARANCE_PX + ink.fontPx ** 2 / (8 * Math.max(1, radius / paintScale)))
        <= bandPx + 1e-6
      : nameFitsBand(
        text,
        opts.completeCircularLabels ? IN_BAND_LABEL_FONT_PX_COMPLETE : IN_BAND_LABEL_FONT_PX,
        bandPx,
      )) &&
    angularSpan >= MIN_BAND_ANGLE &&
    usableArcLength >= labelWidth &&
    textPathSpan <= IN_BAND_LABEL_MAX_PATH_SPAN;
  // A measured name draws on its measured path, but claims the estimate's envelope (with the same padding) among
  // the other names, so measuring moves names into their bands without reshuffling the ones already there.
  const boundsSpan = Math.max(textPathSpan, (estimate + pad) / radius);
  return { fits, radius, inset, textPathSpan, boundsSpan, ...(ink ? { inkDyEm: (ink.ascent - ink.descent) / 2 / ink.fontPx } : {}) };
}

/**
 * A name's measured ink, only on the complete-label map, where layout units map to screen px by `labelScale`.
 * Absent (node tests, exports, any other map), callers keep the upper-bound estimates.
 */
function measuredNameInk(opts: Required<LayoutOptions>, text: string): MeasuredNameInk | undefined {
  const all = opts.featureLabelInk;
  if (!opts.completeCircularLabels || !all || !Object.prototype.hasOwnProperty.call(all, text)) return undefined;
  const ink = all[text];
  if (!ink || typeof ink !== "object") return undefined;
  const { width, ascent, descent, fontPx } = ink;
  return [width, ascent, descent, fontPx].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)
    && width > 0 && fontPx > 0 ? ink : undefined;
}

function placeEligibleLabelsInBand(
  labels: RenderedLabel[],
  features: RenderedFeature[],
  plasmid: Plasmid,
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  const featureById = new Map(features.map((feature) => [feature.id, feature]));
  return labels.map((label) => {
    const feature = featureById.get(label.featureId);
    if (!feature) return { ...label, placement: "external" };

    const { fits: fitsBand, radius, textPathSpan, boundsSpan, inkDyEm } = inBandLabelMetrics(
      feature,
      plasmid,
      geometry,
      opts,
      label.text,
    );
    if (!fitsBand) return { ...label, placement: "external" };

    const theta = bpToAngle(
      featureMidpointBp(feature.source, plasmid.length),
      plasmid.length,
      geometry.rotationDeg,
    );
    return inBandLabelAt(label, geometry, radius, theta, textPathSpan, inkDyEm, boundsSpan);
  });
}

/** An in-band name centred at bearing `theta` on its feature's midline arc. */
function inBandLabelAt(
  label: RenderedLabel,
  geometry: MapGeometry,
  radius: number,
  theta: number,
  textPathSpan: number,
  inkDyEm?: number,
  boundsSpan = textPathSpan,
): RenderedLabel {
  const [x, y] = pointOnCircle(geometry.cx, geometry.cy, radius, theta);
  // Follow the band tangent, flipping the lower half by 180° so labels never
  // read upside down. The resulting angle always stays in [-90°, 90°].
  let rotationDeg = (theta * 180) / Math.PI + 90;
  while (rotationDeg > 90) rotationDeg -= 180;
  while (rotationDeg < -90) rotationDeg += 180;
  // Clockwise paths are naturally upright on the upper semicircle. Reverse
  // the lower half independently of biological strand; the arrowhead already
  // communicates strand while the label must remain easy to read.
  const normalizedTheta = normalizeAngle(theta);
  const textPathReversed =
    normalizedTheta > 0 && normalizedTheta <= Math.PI;
  return {
    ...label,
    x,
    y,
    anchor: "middle",
    // The path is the baseline: the renderer shifts the name by its ink's own
    // centre (`dy`), so every glyph, dots and descenders too, sits inside the band.
    baseline: "auto",
    leaderPathD: null,
    placement: "in-band",
    textPathD: inBandTextPathD(
      geometry,
      radius,
      theta,
      textPathSpan,
      textPathReversed,
    ),
    textPathReversed,
    textPathRadius: radius,
    textPathSpanRad: textPathSpan,
    bounds: inBandLabelArcBounds(
      geometry,
      radius,
      theta,
      boundsSpan,
    ),
    rotationDeg,
    // Measured ink centres the name by its real glyphs; without it the renderer centres the estimate.
    ...(inkDyEm === undefined ? {} : { inkDyEm }),
  };
}

/**
 * Keep an in-band name readable in a zoomed window. When its arc midpoint is
 * out of view, slide the name along the arc to the visible bearing nearest the
 * midpoint; null when no visible stretch of the arc holds the whole name.
 */
function inBandLabelInWindow(
  label: RenderedLabel,
  feature: RenderedFeature,
  plasmid: Plasmid,
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
  frame: LabelFrameBounds,
): RenderedLabel | null {
  if (boxInsideFrame(estimateLabelBox(label, opts), frame)) return label;
  const { radius, inset, textPathSpan, boundsSpan, inkDyEm } = inBandLabelMetrics(feature, plasmid, geometry, opts, label.text);
  const start = bpToAngle(feature.source.start, plasmid.length, geometry.rotationDeg);
  const sweep = (featureLengthBp(feature.source, plasmid.length) / plasmid.length) * TAU;
  const margin = inset / radius + textPathSpan / 2;
  const lo = start + margin;
  const hi = start + sweep - margin;
  if (!(hi >= lo)) return null;
  const mid = start + sweep / 2;
  const samples = Math.max(8, Math.min(180, Math.ceil((hi - lo) / 0.01)));
  let best: number | null = null;
  for (let i = 0; i <= samples; i++) {
    const theta = lo + ((hi - lo) * i) / samples;
    if (best !== null && Math.abs(theta - mid) >= Math.abs(best - mid)) continue;
    if (boxInsideFrame(inBandLabelArcBounds(geometry, radius, theta, boundsSpan), frame)) best = theta;
  }
  return best === null ? null : inBandLabelAt(label, geometry, radius, best, textPathSpan, inkDyEm, boundsSpan);
}

/**
 * Keep every leader off an in-band name's text: when a leader crosses the name's band within its arc, slide the
 * name along the arc to the clear bearing nearest where it was (inside `frame` when zoomed). The name's path pads
 * its glyphs by 6 units each side, so a leader outside the path clears them. Null when no stretch is clear.
 */
function inBandLabelClearOfLeaders(
  label: RenderedLabel,
  feature: RenderedFeature,
  plasmid: Plasmid,
  geometry: MapGeometry,
  opts: Required<LayoutOptions>,
  segments: readonly LeaderSegment[],
  frame: LabelFrameBounds | null,
): RenderedLabel | null {
  const radius = label.textPathRadius, span = label.textPathSpanRad;
  if (radius === undefined || span === undefined) return label;
  const { inset, boundsSpan } = inBandLabelMetrics(feature, plasmid, geometry, opts, label.text);
  const inner = feature.featureInnerRadius ?? geometry.ringInner, outer = feature.featureOuterRadius ?? geometry.ringOuter;
  // Bearings where a leader is inside the band, sampled every unit along each segment that reaches it.
  const crossings: number[] = [];
  for (const { x1, y1, x2, y2 } of segments) {
    const dx = x2 - x1, dy = y2 - y1, length = Math.hypot(dx, dy);
    const t = length > 0 ? Math.max(0, Math.min(1, ((geometry.cx - x1) * dx + (geometry.cy - y1) * dy) / length ** 2)) : 0;
    const nearest = Math.hypot(x1 + dx * t - geometry.cx, y1 + dy * t - geometry.cy);
    const farthest = Math.max(Math.hypot(x1 - geometry.cx, y1 - geometry.cy), Math.hypot(x2 - geometry.cx, y2 - geometry.cy));
    if (nearest > outer || farthest < inner) continue;
    const steps = Math.max(1, Math.ceil(length));
    for (let i = 0; i <= steps; i++) {
      const x = x1 + (dx * i) / steps - geometry.cx, y = y1 + (dy * i) / steps - geometry.cy;
      const r = Math.hypot(x, y);
      if (r >= inner && r <= outer) crossings.push(Math.atan2(y, x));
    }
  }
  const turn = (angle: number) => angle - TAU * Math.round(angle / TAU);
  const clearAt = (theta: number) => crossings.every((bearing) => Math.abs(turn(bearing - theta)) >= span / 2);
  const at = Math.atan2(label.y - geometry.cy, label.x - geometry.cx);
  if (clearAt(at)) return label;
  const start = bpToAngle(feature.source.start, plasmid.length, geometry.rotationDeg);
  const sweep = (featureLengthBp(feature.source, plasmid.length) / plasmid.length) * TAU;
  const margin = inset / radius + span / 2;
  const lo = start + margin;
  const hi = start + sweep - margin;
  if (!(hi >= lo)) return null;
  const samples = Math.max(8, Math.min(360, Math.ceil((hi - lo) / 0.005)));
  let best: number | null = null;
  for (let i = 0; i <= samples; i++) {
    const theta = lo + ((hi - lo) * i) / samples;
    if (best !== null && Math.abs(turn(theta - at)) >= Math.abs(turn(best - at))) continue;
    if (!clearAt(theta) || (frame && !boxInsideFrame(inBandLabelArcBounds(geometry, radius, theta, boundsSpan), frame))) continue;
    best = theta;
  }
  return best === null ? null : inBandLabelAt(label, geometry, radius, best, span, label.inkDyEm, boundsSpan);
}

/**
 * Bounding-box approximation for a RenderedLabel. Feature label widths are
 * based on the text length × char-width estimate used during layout.
 */
function estimateLabelBox(
  label: RenderedLabel,
  opts: Required<LayoutOptions>,
): { x: number; y: number; w: number; h: number } {
  if (label.bounds) return label.bounds;
  const w = mapTextWidth(label.text, opts.labelCharWidth * 2) + 4;
  const h = opts.labelHeight;
  if (label.placement === "in-band" && Number.isFinite(label.rotationDeg)) {
    const radians = ((label.rotationDeg ?? 0) * Math.PI) / 180;
    const rotatedWidth = Math.abs(Math.cos(radians)) * w + Math.abs(Math.sin(radians)) * h;
    const rotatedHeight = Math.abs(Math.sin(radians)) * w + Math.abs(Math.cos(radians)) * h;
    return {
      x: label.x - rotatedWidth / 2,
      y: label.y - rotatedHeight / 2,
      w: rotatedWidth,
      h: rotatedHeight,
    };
  }
  let bx = label.x;
  let by = label.y;
  if (label.anchor === "middle") bx = label.x - w / 2;
  else if (label.anchor === "end") bx = label.x - w;
  if (label.baseline === "middle") by = label.y - h / 2;
  else if (label.baseline === "auto") by = label.y - h;
  return { x: bx, y: by, w, h };
}

function resolveOptions(
  user: LayoutOptions,
  plasmid: Plasmid,
): Required<LayoutOptions> {
  const merged = { ...DEFAULTS, ...user } as Required<LayoutOptions>;
  merged.drawingSize = Number.isFinite(user.drawingSize) && user.drawingSize! > 0
    ? Math.max(160, user.drawingSize!) : Number.POSITIVE_INFINITY;
  if (Number.isFinite(merged.drawingSize) && !merged.labelFrame) {
    // Leave a real margin for 11–12px text instead of squeezing a fixed
    // 640-unit ring and all of its names into a small pane.
    merged.width = Math.min(merged.width, merged.drawingSize * 0.65);
    merged.height = Math.min(merged.height, merged.drawingSize * 0.65);
  }
  // The 0.34 ring gives the cutter columns their rows, and the columns need a
  // label frame. Without a frame, the unframed label pass drops lone cut names
  // with no "+N", so exports without a circular source and portable maps use
  // the 0.46 ring.
  if (!merged.labelFrame && merged.ringRadiusFraction === WORKBENCH_FULL_MAP_RING_FRACTION) {
    merged.ringRadiusFraction = UNFRAMED_FULL_MAP_RING_FRACTION;
  }
  // Ensure viewport is always a clamped, valid object.
  const vp: Viewport = merged.viewport ?? DEFAULT_VIEWPORT;
  const scale = clampScale(vp.scale);
  merged.viewport = { ...vp, scale };
  merged.rotationDeg = normalizeRotationDeg(merged.rotationDeg);

  // Auto tick step: scale base density by plasmid length so we never exceed
  // ~40 ticks at 1× zoom. Then adapt to zoom level: more ticks when zoomed
  // in, fewer when zoomed out.
  //   < 5 kb  → every 100 bp  (~25-50 ticks for tiny plasmids)
  //   5-20 kb → every 500 bp  (~10-40 ticks)
  //  20-100 kb → every 1000 bp (~20-40 ticks capped via niceTickStep)
  //  >100 kb  → every 5000 bp (~20+ ticks)
  if (merged.tickStepBp === 0) {
    const len = plasmid.length;
    const baseStep =
      len < 2000   ? 100  :
      len < 5000   ? 200  :
      len < 20000  ? 500  :
      len < 100000 ? 1000 :
      5000;
    merged.tickStepBp = niceTickStep(baseStep / scale);
  }
  // Bound declared-length work even beyond niceTickStep's ceiling (bp 1 is extra).
  const floor = plasmid.length / 20000;
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, floor)));
  const budgetStep = [1, 2, 5, 10].find(n => n * unit >= floor)! * unit;
  merged.tickStepBp = Math.max(1, merged.tickStepBp, budgetStep);
  return merged;
}

// ────────────────────────────────────────────────────────────────────────────
// Geometry
// ────────────────────────────────────────────────────────────────────────────

function computeGeometry(opts: Required<LayoutOptions>): MapGeometry {
  const { width, height, ringThickness, ringRadiusFraction, labelGap, rotationDeg } = opts;
  const cx = width / 2;
  const cy = height / 2;
  // Default ring radius is 0.40 of the box (~80% diameter) so the ring fills
  // its frame generously while leaving margin for outside labels. Outside
  // labels sit within the geometry box, keeping viewBox extents compact;
  // callers (e.g. the workbench full Map) may pass a different fraction.
  const ringOuter = Math.min(width, height) * ringRadiusFraction;
  const ringInner = ringOuter - ringThickness;
  const labelBaseRadius = ringOuter + labelGap;
  return { width, height, cx, cy, ringOuter, ringInner, labelBaseRadius, rotationDeg };
}

interface CircularFeatureLaneSpan extends LaneSpan {
  yamlIndex: number;
}

interface CircularFeatureLanePlan {
  laneByYamlIndex: Map<number, number>;
  laneCount: number;
}

function computeCircularFeatureLanePlan(plasmid: Plasmid, showSourceFeature: boolean): CircularFeatureLanePlan {
  const spans: CircularFeatureLaneSpan[] = [];
  const length = Math.max(1, Math.round(plasmid.length));

  plasmid.features.forEach((feature, yamlIndex) => {
    if (!showSourceFeature && isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology)) return;
    if (!Number.isFinite(feature.start) || !Number.isFinite(feature.end)) return;
    const start = Math.max(1, Math.min(length, Math.round(feature.start)));
    const end = Math.max(1, Math.min(length, Math.round(feature.end)));
    if (end >= start) {
      spans.push({ yamlIndex, start: start - 1, end: end - 1 });
      return;
    }

    const wrapId = yamlIndex;
    spans.push({ yamlIndex, start: start - 1, end: length - 1, wrapId });
    spans.push({ yamlIndex, start: 0, end: end - 1, wrapId });
  });

  const assignments = assignFeatureLanes(spans, CIRCULAR_FEATURE_MAX_LANES);
  const laneCount = Math.max(1, countLanes(assignments, CIRCULAR_FEATURE_MAX_LANES));
  const overflowLane = laneCount - 1;
  const laneByYamlIndex = new Map<number, number>();
  for (const assignment of assignments) {
    const lane = Math.min(assignment.lane, overflowLane);
    const current = laneByYamlIndex.get(assignment.span.yamlIndex);
    if (current === undefined || lane < current) {
      laneByYamlIndex.set(assignment.span.yamlIndex, lane);
    }
  }

  return {
    laneByYamlIndex,
    laneCount,
  };
}

export function featureLaneRadii(
  geo: MapGeometry,
  lane: number,
  laneCount: number,
): { ringOuter: number; ringInner: number } {
  const baseThickness = Math.max(1, geo.ringOuter - geo.ringInner);
  if (laneCount <= 1 || lane <= 0) {
    return { ringOuter: geo.ringOuter, ringInner: geo.ringInner };
  }

  const minInner = Math.max(64, geo.ringOuter * FEATURE_LANE_MIN_INNER_FRACTION);
  const available = Math.max(baseThickness, geo.ringOuter - minInner);
  const gap = Math.min(FEATURE_LANE_GAP, Math.max(1, baseThickness * 0.18));
  const fittedThickness = (available - gap * Math.max(0, laneCount - 1)) / Math.max(1, laneCount);
  const thickness = Math.max(FEATURE_LANE_MIN_THICKNESS, Math.min(baseThickness, fittedThickness));
  if (thickness >= baseThickness) {
    const ringOuter = geo.ringOuter - lane * (thickness + gap);
    return { ringOuter, ringInner: ringOuter - thickness };
  }
  // Thinner lanes, which would overlap or crowd the full-thickness lane zero,
  // share what it leaves above the inner limit. Their gaps narrow to keep the limit, to one unit at
  // least; a ring too small for that keeps the lanes' thickness and normal gap
  // below lane zero and gives up the limit, shrinking both only so the
  // innermost lane stays clear of the centre.
  const rest = laneCount - 1;
  const room = available - baseThickness;
  const inner = Math.max(FEATURE_LANE_MIN_THICKNESS, Math.min(baseThickness, (room - gap * rest) / rest));
  const spare = (room - inner * rest) / rest;
  const shrink = Math.min(1, (geo.ringInner - 1) / rest / (thickness + gap));
  const [t, g] = spare < 1 ? [thickness * shrink, gap * shrink] : [inner, Math.min(gap, spare)];
  const ringOuter = geo.ringOuter - baseThickness - lane * g - (lane - 1) * t;
  return { ringOuter, ringInner: ringOuter - t };
}

function laneGeometry(geo: MapGeometry, ringOuter: number, ringInner: number): MapGeometry {
  return {
    ...geo,
    ringOuter,
    ringInner,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Angle math
// ────────────────────────────────────────────────────────────────────────────

function normalizeRotationDeg(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

/** bp → angle in radians. At 0° rotation, bp 1 maps to -π/2 (12 o'clock). */
export function bpToAngle(bp: number, length: number, rotationDeg = 0): number {
  return ((bp - 1) / length) * TAU - HALF_PI + normalizeRotationDeg(rotationDeg) * Math.PI / 180;
}

function pointOnCircle(
  cx: number,
  cy: number,
  r: number,
  theta: number,
): [number, number] {
  return [cx + r * Math.cos(theta), cy + r * Math.sin(theta)];
}

// ────────────────────────────────────────────────────────────────────────────
// Feature arc shapes
// ────────────────────────────────────────────────────────────────────────────

/**
 * Split a feature into one or two angular segments. Handles origin-wrapping
 * features (circular plasmids where end < start) by returning two segments.
 *
 * Uses `end + 1` as the exclusive right edge of the feature so that a feature
 * at [100, 200] spans 101 bp in angular terms (matches bp-count convention).
 */
function featureSegments(
  feature: Feature,
  plasmid: Plasmid,
  rotationDeg = 0,
): ArcSegment[] {
  const { length } = plasmid;
  const { start, end } = feature;
  const wraps = end < start;

  if (!wraps) {
    const thetaStart = bpToAngle(start, length, rotationDeg);
    const thetaEnd = bpToAngle(end + 1, length, rotationDeg);
    let span = thetaEnd - thetaStart;
    if (span < 0) span += TAU;
    return [{ thetaStart, thetaEnd, span }];
  }

  // Origin-wrapping: split into [start..length] + [1..end].
  // Only valid for circular topology — linear plasmids are caught by the parser.
  const seg1Start = bpToAngle(start, length, rotationDeg);
  const seg1End = bpToAngle(length + 1, length, rotationDeg); // equivalent to origin angle + 2π
  const seg2Start = bpToAngle(1, length, rotationDeg);
  const seg2End = bpToAngle(end + 1, length, rotationDeg);

  let span1 = seg1End - seg1Start;
  if (span1 < 0) span1 += TAU;
  let span2 = seg2End - seg2Start;
  if (span2 < 0) span2 += TAU;

  return [
    { thetaStart: seg1Start, thetaEnd: seg1End, span: span1 },
    { thetaStart: seg2Start, thetaEnd: seg2End, span: span2 },
  ];
}

function featureArc(
  segments: ArcSegment[],
  strand: Strand,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): FeatureArc {
  const { ringOuter, ringInner } = geo;
  const { arrowAngleDeg } = opts;
  const configuredArrowAngle = (arrowAngleDeg * Math.PI) / 180;
  const midRadius = (ringOuter + ringInner) / 2;

  // Total angular span across all segments — used to decide whether an arrow fits.
  const totalSpan = segments.reduce((s, seg) => s + seg.span, 0);

  // ── Arrow sizing with a guaranteed minimum ─────────────────────────────────
  //
  // Any strand-bearing feature with a non-trivial span gets an arrow. Refusing
  // to draw one when the span is less than ~1.4× the configured arrow angle
  // would make small features (e.g. a 60 bp promoter on a 6 kb plasmid, ~3.6°)
  // silently lose their strand indicator, which is the most useful thing about
  // the arrow. The cap stays compact so the feature body remains the dominant shape,
  // but it must be large enough to read as a true arrowhead on the map.
  // Circular feature ends scale with the band thickness, not with
  // the whole map radius, so bound the cap by a physical pixel length.
  const minAngularSpanForArrow = (0.3 * Math.PI) / 180; // 0.3° — sub-pixel below this
  const drawArrow = strand !== 0 && totalSpan > minAngularSpanForArrow;
  const ringThickness = Math.max(0, ringOuter - ringInner);
  const physicalCapPx = Math.max(
    Math.min(
      Math.max(ringThickness * FEATURE_ARROW_CAP_THICKNESS_MIN, FEATURE_ARROW_CAP_MIN_PX),
      ringThickness * FEATURE_ARROW_CAP_THICKNESS_MAX,
    ),
    0,
  );
  const physicalArrowAngle = midRadius > 0 ? physicalCapPx / midRadius : configuredArrowAngle;
  // The cap lives on one segment (the last for +1, the first for -1). An
  // origin-wrapping feature whose arrow-bearing piece is shorter than the cap
  // (EGFP CDS 2711..12 at a figure size: 12 bp of 3,418) must not shrink that
  // piece's body below zero, or the body wraps the long way round and a 720 bp
  // CDS draws as a full ring.
  const arrowSegment = strand === -1 ? segments[0] : segments[segments.length - 1];
  const arrowAngle = drawArrow
    ? Math.min(configuredArrowAngle, physicalArrowAngle, totalSpan * FEATURE_ARROW_CAP_MAX_SPAN_FRACTION, arrowSegment.span)
    : 0;

  return { segments, geometry: geo, strand: drawArrow ? strand : 0, arrowAngle, bandArrowAngle: physicalArrowAngle };
}

/** Keep both base boundaries and the lane centre fixed. Past the largest band
 * size on screen, only the radial thickness and the taper depth shrink in map units. */
export function featureArcPath({ segments, geometry, strand, arrowAngle, bandArrowAngle }: FeatureArc, scale = 1): string {
  const { cx, cy, ringOuter, ringInner } = geometry;
  // The arrow keeps its Fit depth (span and configured angle); only the band's thickness cap shrinks with the zoom scale.
  const arrow = Math.min(arrowAngle, bandArrowAngle * scale);
  const mid = (ringOuter + ringInner) / 2;
  const inset = (ringOuter - ringInner) * (1 - scale) / 2;
  const outer = ringOuter - inset, inner = ringInner + inset;
  const point = (radius: number, theta: number) => {
    const [x, y] = pointOnCircle(cx, cy, radius, theta);
    return `${fmt(x)} ${fmt(y)}`;
  };
  // Arcs under 162 degrees: a rounded half circle's endpoints would leave its side to chance, a whole circle's coincide.
  const arc = (radius: number, from: number, to: number, sweep: number) => {
    const n = Math.ceil(Math.abs(to - from) / Math.PI / 0.9);
    let d = "";
    for (let i = 1; i <= n; i++) d += ` A ${fmt(radius)} ${fmt(radius)} 0 0 ${sweep} ${point(radius, i < n ? from + (to - from) * i / n : to)}`;
    return d;
  };
  const parts: string[] = [];
  segments.forEach(({ thetaStart, thetaEnd }, index) => {
    // Only one piece of an origin-wrapping feature carries the tip.
    const reverse = strand === -1 && index === 0;
    const forward = strand === 1 && index === segments.length - 1;
    const start = thetaStart + (reverse ? arrow : 0);
    const end = thetaEnd - (forward ? arrow : 0);
    const body = end - start > 1e-6 || !(forward || reverse);

    if (reverse) parts.push(`M ${point(mid, thetaStart)}`);
    parts.push(`${reverse ? "L" : "M"} ${point(outer, start)}`);
    if (body) parts.push(arc(outer, start, end, 1).slice(1));
    if (forward) parts.push(`L ${point(mid, thetaEnd)}`);
    // A whole ring is two closed circles, so its outline has no spoke.
    parts.push(`${end - start > TAU - 1e-6 ? "Z M" : "L"} ${point(inner, end)}`);
    if (body) parts.push(arc(inner, end, start, 0).slice(1));
    parts.push("Z");
  });
  return parts.join(" ");
}

const MIN_BAND_ANGLE = 0.16;

function renderFeatureShape(
  feature: Feature,
  yamlIndex: number,
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
  lanePlan: CircularFeatureLanePlan,
): RenderedFeature | null {
  const segments = featureSegments(feature, plasmid, geo.rotationDeg);
  if (segments.length === 0) return null;

  // Skip features whose angular span is zero (e.g. start == end).
  const totalSpan = segments.reduce((s, seg) => s + seg.span, 0);
  if (totalSpan < 1e-6) return null;

  const shape = resolveFeatureShape(feature);
  const pathStrand: Strand =
    shape === "origin" || shape === "terminator"
      ? 0
      : feature.strand;
  const featureLane = lanePlan.laneByYamlIndex.get(yamlIndex) ?? 0;
  const { ringOuter: featureOuterRadius, ringInner: featureInnerRadius } = featureLaneRadii(
    geo,
    featureLane,
    lanePlan.laneCount,
  );
  const featureGeo = laneGeometry(geo, featureOuterRadius, featureInnerRadius);
  const arc = featureArc(segments, pathStrand, featureGeo, opts);
  const midpointTheta = featureMidpointTheta(segments);

  return {
    id: featureId(feature, yamlIndex),
    yamlIndex,
    source: feature,
    [FEATURE_ARC]: arc,
    pathD: featureArcPath(arc),
    colorVar: colorVarForFeature(yamlIndex),
    colorOverride: feature.color,
    featureLane,
    featureLaneCount: lanePlan.laneCount,
    featureOuterRadius,
    featureInnerRadius,
    shape,
    // A terminator's T is lopsided at any span: it scales about the band's middle, not its box's centre.
    markerOrigin: totalSpan < MIN_BAND_ANGLE || shape === "terminator"
      ? pointOnCircle(geo.cx, geo.cy, (featureOuterRadius + featureInnerRadius) / 2, midpointTheta)
      : undefined,
    glyphPathD: shape === "terminator" ? terminatorGlyphPath(midpointTheta, featureGeo) : undefined,
    glyphCircle: shape === "origin" ? originGlyphCircle(midpointTheta, featureGeo) : undefined,
    tooltip: featureTooltip(feature, plasmid.length),
  };
}

function featureMidpointTheta(segments: ArcSegment[]): number {
  const totalSpan = segments.reduce((sum, seg) => sum + seg.span, 0);
  return segments[0].thetaStart + totalSpan / 2;
}

/** `k` sizes the stem's overhang and the crossbar; the stem always spans the band. */
export function terminatorGlyphPath(theta: number, geo: MapGeometry, k = 1): string {
  const { cx, cy, ringOuter, ringInner } = geo;
  const [x1, y1] = pointOnCircle(cx, cy, ringInner - 4 * k, theta);
  const [x2, y2] = pointOnCircle(cx, cy, ringOuter + 4 * k, theta);
  const tangentX = -Math.sin(theta);
  const tangentY = Math.cos(theta);
  const capHalf = 8 * k;
  const capX1 = x2 - tangentX * capHalf;
  const capY1 = y2 - tangentY * capHalf;
  const capX2 = x2 + tangentX * capHalf;
  const capY2 = y2 + tangentY * capHalf;
  return [
    `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}`,
    `M ${fmt(capX1)} ${fmt(capY1)} L ${fmt(capX2)} ${fmt(capY2)}`,
  ].join(" ");
}

function originGlyphCircle(theta: number, geo: MapGeometry): { cx: number; cy: number; r: number } {
  const radius = (geo.ringOuter + geo.ringInner) / 2;
  const [cx, cy] = pointOnCircle(geo.cx, geo.cy, radius, theta);
  return { cx, cy, r: Math.max(4, (geo.ringOuter - geo.ringInner) * 0.33) };
}

function featureId(feature: Feature, _yamlIndex: number): string {
  if (feature.id && feature.id.trim().length > 0) return feature.id;
  const safe = feature.name.replace(/[^\w.-]+/g, "_");
  return `${safe}@${feature.start}-${feature.end}`;
}

function disambiguateRenderedFeatureIds(features: RenderedFeature[]): RenderedFeature[] {
  const counts = new Map<string, number>();
  for (const feature of features) {
    counts.set(feature.id, (counts.get(feature.id) ?? 0) + 1);
  }
  return features.map((feature) => {
    if ((counts.get(feature.id) ?? 0) <= 1) return feature;
    return { ...feature, id: `${feature.id}#${feature.yamlIndex}` };
  });
}

function featureTooltip(feature: Feature, plasmidLength?: number): string {
  const strandSym = feature.strand === -1 ? "−" : feature.strand === 1 ? "+" : "·";
  const span = featureLengthBp(feature, plasmidLength);
  const lines = [
    feature.name,
    feature.type,
    `${feature.start}..${feature.end} (${strandSym} strand)`,
    `${span} bp`,
  ];
  return lines.join("\n");
}

function featureLengthBp(feature: Feature, plasmidLength?: number): number {
  if (feature.end >= feature.start) {
    return feature.end - feature.start + 1;
  }
  if (plasmidLength != null && plasmidLength > 0) {
    return plasmidLength - feature.start + 1 + feature.end;
  }
  return 0;
}

// ────────────────────────────────────────────────────────────────────────────
// Restriction sites
// ────────────────────────────────────────────────────────────────────────────

/**
 * Scan the plasmid's sequence (if any) for restriction sites and lay them
 * out as small radial tick marks just outside the feature ring. Ticks only,
 * no labels here — enzyme names are placed separately.
 *
 * Returns an empty array if:
 *   - the plasmid has no sequence attached
 *   - restrictionMode is "none"
 *   - there are no sites for the chosen mode
 */
function* computeRestrictionSiteLayout(
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): Generator<void, RenderedRestrictionSite[]> {
  if (!plasmid.sequence || opts.restrictionMode === "none") return [];

  const scanEnzymes = resolveEnzymeSelection(opts.restrictionEnzymes);
  if (scanEnzymes.length === 0) return [];
  let allSites: RestrictionSite[];
  if (opts.precomputedRestrictionSites) {
    allSites = opts.precomputedRestrictionSites;
  } else {
      allSites = getCachedRestrictionSites(
        plasmid.sequence,
        scanEnzymes,
        plasmid.topology,
      );
  }
  if (allSites.length === 0) return [];

  // Count per enzyme so we can tag uniques, and then filter by mode.
  const counts = new Map<string, number>();
  for (let index = 0; index < allSites.length; index++) {
    const s = allSites[index];
    counts.set(s.enzyme.name, (counts.get(s.enzyme.name) ?? 0) + 1);
    if (index % 256 === 255) yield;
  }

  const sites =
    opts.restrictionMode === "unique" ? uniqueCutters(allSites) : allSites;

  // Tick geometry: small radial mark just outside the feature ring, ~10 px.
  // We deliberately keep these INSIDE the label baseline radius so feature
  // labels continue to have the outer zone to themselves.
  const innerR = geo.ringOuter + 2;
  const outerR = geo.ringOuter + 10;
  const clusterMeta = yield* computeRestrictionClusterMeta(sites, plasmid, geo);
  yield;

  const rendered: RenderedRestrictionSite[] = [];
  for (let index = 0; index < sites.length; index++) {
    const site = toRenderedSite(sites[index], plasmid, geo, innerR, outerR, counts, clusterMeta.get(index));
    if (site) rendered.push(site);
    if (index % 32 === 31) yield;
  }
  return rendered;
}

interface RestrictionClusterMeta {
  key: string;
  size: number;
  ordinal: number;
  visible: boolean;
}

interface RestrictionClusterCandidate {
  index: number;
  angle: number;
}

const RESTRICTION_VISUAL_CLUSTER_MIN_SIZE = 5;
const RESTRICTION_VISUAL_CLUSTER_MAX_VISIBLE = 5;

function normalizeRestrictionAngle(theta: number): number {
  return ((theta % TAU) + TAU) % TAU;
}

function restrictionCircularGap(a: number, b: number): number {
  let gap = b - a;
  if (gap < 0) gap += TAU;
  return gap;
}

function restrictionVisibleOrdinals(size: number): Set<number> {
  if (size <= RESTRICTION_VISUAL_CLUSTER_MAX_VISIBLE) {
    return new Set(Array.from({ length: size }, (_, index) => index));
  }

  const visible = new Set<number>();
  for (let i = 0; i < RESTRICTION_VISUAL_CLUSTER_MAX_VISIBLE; i++) {
    visible.add(Math.round((i * (size - 1)) / (RESTRICTION_VISUAL_CLUSTER_MAX_VISIBLE - 1)));
  }
  visible.add(0);
  visible.add(size - 1);
  return visible;
}

function* computeRestrictionClusterMeta(
  sites: RestrictionSite[],
  plasmid: Plasmid,
  geo: MapGeometry,
): Generator<void, Map<number, RestrictionClusterMeta>> {
  const result = new Map<number, RestrictionClusterMeta>();
  if (sites.length < RESTRICTION_VISUAL_CLUSTER_MIN_SIZE) return result;

  const ordered: RestrictionClusterCandidate[] = [];
  for (let index = 0; index < sites.length; index++) {
    ordered.push({
      index,
      angle: normalizeRestrictionAngle(bpToAngle(
        restrictionDisplayPosition(sites[index], plasmid) + 1,
        plasmid.length,
        geo.rotationDeg,
      )),
    });
    if (index % 256 === 255) yield;
  }
  ordered.sort((a, b) => (
      a.angle - b.angle ||
      restrictionDisplayPosition(sites[a.index], plasmid) - restrictionDisplayPosition(sites[b.index], plasmid) ||
      sites[a.index].enzyme.name.localeCompare(sites[b.index].enzyme.name)
    ));
  yield;
  if (ordered.length < RESTRICTION_VISUAL_CLUSTER_MIN_SIZE) return result;

  let largestGap = -1;
  let largestGapIndex = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (i % 256 === 255) yield;
    const next = ordered[(i + 1) % ordered.length];
    const gap = restrictionCircularGap(ordered[i].angle, next.angle);
    if (gap > largestGap) {
      largestGap = gap;
      largestGapIndex = i;
    }
  }

  const start = (largestGapIndex + 1) % ordered.length;
  const unwrapped = ordered.slice(start).concat(ordered.slice(0, start));
  const angularThreshold = Math.max(0.035, 12 / Math.max(geo.ringOuter, 1));
  const clusters: RestrictionClusterCandidate[][] = [];
  let current: RestrictionClusterCandidate[] = [unwrapped[0]];
  for (let i = 1; i < unwrapped.length; i++) {
    if (i % 256 === 255) yield;
    const gap = restrictionCircularGap(unwrapped[i - 1].angle, unwrapped[i].angle);
    if (gap <= angularThreshold) {
      current.push(unwrapped[i]);
    } else {
      clusters.push(current);
      current = [unwrapped[i]];
    }
  }
  clusters.push(current);

  for (let clusterIndex = 0; clusterIndex < clusters.length; clusterIndex++) {
    const cluster = clusters[clusterIndex];
    if (cluster.length < RESTRICTION_VISUAL_CLUSTER_MIN_SIZE) continue;
    const visibleOrdinals = restrictionVisibleOrdinals(cluster.length);
    for (let ordinal = 0; ordinal < cluster.length; ordinal++) {
      const candidate = cluster[ordinal];
      result.set(candidate.index, {
        key: `restriction-cluster-${clusterIndex}`,
        size: cluster.length,
        ordinal,
        visible: visibleOrdinals.has(ordinal),
      });
      if (ordinal % 256 === 255) yield;
    }
  }

  return result;
}

function toRenderedSite(
  site: RestrictionSite,
  plasmid: Plasmid,
  geo: MapGeometry,
  innerR: number,
  outerR: number,
  counts: Map<string, number>,
  cluster?: RestrictionClusterMeta,
): RenderedRestrictionSite | null {
  const total = counts.get(site.enzyme.name) ?? 1;
  const cutGeometry = restrictionCutGeometry(site, plasmid.length, plasmid.topology);
  if (!cutGeometry && !site.enzyme.digestUnavailableReason) return null;
  const recognition = restrictionRecognitionSpan(site, plasmid.length);
  const cutPosition = cutGeometry?.topCutPosition ?? site.position;
  const theta = bpToAngle(cutPosition + 1, plasmid.length, geo.rotationDeg);
  const [x1, y1] = pointOnCircle(geo.cx, geo.cy, innerR, theta);
  const [x2, y2] = pointOnCircle(geo.cx, geo.cy, outerR, theta);
  const cutSpanPathD = cutGeometry
    ? restrictionCutSpanPathD(cutGeometry, plasmid, geo, (innerR + outerR) / 2)
    : undefined;
  const bottomCutPathD = cutGeometry && cutGeometry.bottomCutPosition !== cutGeometry.topCutPosition
    ? restrictionRadialCutPathD(cutGeometry.bottomCutPosition, plasmid, geo, innerR + 0.75, outerR - 1)
    : undefined;

  const strandSym = site.strand === -1 ? "−" : "+";
  const recognitionLine = cutPosition === site.position
    ? ""
    : `Recognition start: ${formatBp(site.position)}${strandSym}\n`;
  const cutSummary = cutGeometry ? `${formatRestrictionCutGeometry(cutGeometry)}\n` : "";
  const typeIIsTopOffset = cutGeometry && site.enzyme.typeIIs
    ? relativeRestrictionTypeIIsCutOffset(site, cutGeometry, cutGeometry.topCutPosition, plasmid.length, plasmid.topology)
    : undefined;
  const typeIIsBottomOffset = cutGeometry && site.enzyme.typeIIs
    ? relativeRestrictionTypeIIsCutOffset(site, cutGeometry, cutGeometry.bottomCutPosition, plasmid.length, plasmid.topology)
    : undefined;
  const typeIIsSummary = formatRestrictionTypeIIsOffsetSummary(
    typeIIsTopOffset,
    typeIIsBottomOffset,
    cutGeometry,
  );
  const tooltip = site.enzyme.digestUnavailableReason
    ? `${recognitionOnlySiteDescription(site, plasmid.length)}\n${total === 1 ? "Unique site" : `${total} sites total`}`
    :
    `${site.enzyme.name}  (${site.enzyme.recognition})\n` +
    `Cut: ${formatBp(cutPosition)} bp\n` +
    cutSummary +
    recognitionLine +
    (typeIIsSummary ? `${typeIIsSummary}\n` : "") +
    `${total === 1 ? "Unique cutter" : `${total} sites total`}`;

  return {
    id: cutGeometry ? restrictionCutId(site, cutGeometry) : `restrict-${site.enzyme.name}-${cutPosition}`,
    enzyme: site.enzyme.name,
    recognition: site.enzyme.recognition,
    position: cutPosition,
    digestUnavailableReason: site.enzyme.digestUnavailableReason,
    strand: site.strand,
    unique: total === 1,
    totalSites: total,
    restrictionClusterKey: cluster?.key,
    restrictionClusterSize: cluster?.size,
    restrictionClusterOrdinal: cluster?.ordinal,
    restrictionClusterVisible: cluster?.visible,
    topCutPosition: cutGeometry?.topCutPosition,
    bottomCutPosition: cutGeometry?.bottomCutPosition,
    recognitionStartPosition: recognition.recognitionStart,
    recognitionEndPosition: recognition.recognitionEnd,
    typeIIsTopOffset,
    typeIIsBottomOffset,
    overhangStartPosition: cutGeometry?.overhangStartPosition,
    overhangEndPosition: cutGeometry?.overhangEndPosition,
    overhangLength: cutGeometry?.overhangLength,
    overhangKind: cutGeometry?.overhangKind,
    typeIIs: Boolean(site.enzyme.typeIIs),
    cutSpanPathD,
    bottomCutPathD,
    pathD: site.enzyme.digestUnavailableReason
      ? restrictionArcPathD(geo, (innerR + outerR) / 2, site.position, site.position + site.enzyme.recognition.length, plasmid.length)
      : `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}`,
    tooltip,
  };
}

function restrictionDisplayPosition(site: RestrictionSite, plasmid: Plasmid): number {
  return restrictionCutGeometry(site, plasmid.length, plasmid.topology)?.topCutPosition ?? site.position;
}

function restrictionCutSpanPathD(
  geometry: RestrictionCutGeometry,
  plasmid: Plasmid,
  geo: MapGeometry,
  radius: number,
): string {
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) {
    const bpHalfWidth = Math.max(0.45, (2.4 / Math.max(radius, 1)) * plasmid.length / TAU);
    return restrictionArcPathD(
      geo,
      radius,
      geometry.topCutPosition + 1 - bpHalfWidth,
      geometry.topCutPosition + 1 + bpHalfWidth,
      plasmid.length,
    );
  }

  const start = geometry.overhangStartPosition;
  const endExclusive = geometry.overhangEndPosition + 1;
  if (geometry.overhangEndPosition >= geometry.overhangStartPosition) {
    return restrictionArcPathD(geo, radius, start, endExclusive, plasmid.length);
  }

  return [
    restrictionArcPathD(geo, radius, start, plasmid.length + 1, plasmid.length),
    restrictionArcPathD(geo, radius, 1, endExclusive, plasmid.length),
  ].join(" ");
}

function restrictionArcPathD(
  geo: MapGeometry,
  radius: number,
  startBp: number,
  endBp: number,
  length: number,
): string {
  const thetaStart = bpToAngle(startBp, length, geo.rotationDeg);
  const thetaEnd = bpToAngle(endBp, length, geo.rotationDeg);
  let span = thetaEnd - thetaStart;
  if (span < 0) span += TAU;
  const largeArc = span > Math.PI ? 1 : 0;
  const [startX, startY] = pointOnCircle(geo.cx, geo.cy, radius, thetaStart);
  const [endX, endY] = pointOnCircle(geo.cx, geo.cy, radius, thetaEnd);
  return `M ${fmt(startX)} ${fmt(startY)} A ${fmt(radius)} ${fmt(radius)} 0 ${largeArc} 1 ${fmt(endX)} ${fmt(endY)}`;
}

function restrictionRadialCutPathD(
  bp: number,
  plasmid: Plasmid,
  geo: MapGeometry,
  innerR: number,
  outerR: number,
): string {
  const theta = bpToAngle(bp + 1, plasmid.length, geo.rotationDeg);
  const [x1, y1] = pointOnCircle(geo.cx, geo.cy, innerR, theta);
  const [x2, y2] = pointOnCircle(geo.cx, geo.cy, outerR, theta);
  return `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}`;
}

function formatRestrictionCutGeometry(geometry: RestrictionCutGeometry): string {
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) {
    return `Blunt cut: top and bottom nick after bp ${formatBp(geometry.topCutPosition)}`;
  }
  const side = geometry.overhangKind === "5prime" ? "5' overhang" : "3' overhang";
  return `${geometry.overhangLength} bp ${side}: top nick after bp ${formatBp(geometry.topCutPosition)}, bottom nick after bp ${formatBp(geometry.bottomCutPosition)}`;
}

function formatRestrictionTypeIIsOffsetSummary(
  topOffset: number | undefined,
  bottomOffset: number | undefined,
  geometry: RestrictionCutGeometry | null,
): string | null {
  if (topOffset == null || bottomOffset == null || !geometry) return null;
  return `Type IIS: cuts top ${formatRestrictionSignedOffset(topOffset)} · bottom ${formatRestrictionSignedOffset(bottomOffset)} from site ${formatBp(geometry.recognitionStart)}..${formatBp(geometry.recognitionEnd)}`;
}

function formatRestrictionSignedOffset(value: number): string {
  if (value === 0) return "0";
  return value > 0 ? `+${value}` : String(value);
}

// ────────────────────────────────────────────────────────────────────────────
// Enzyme label placement
// ────────────────────────────────────────────────────────────────────────────

/** Enzyme font calibration; all glyph advances use the shared width rule. */
const ENZYME_LABEL_CHAR_WIDTH = 6.4;
const ENZYME_LABEL_HEIGHT = 13;

/**
 * Compute bounding box for an enzyme label anchor point.
 * Same formula as estimateLabelBox but uses enzyme-label font metrics.
 */
export function estimateEnzymeLabelBox(
  x: number,
  y: number,
  text: string,
  anchor: "start" | "middle" | "end",
  baseline: "auto" | "middle" | "hanging",
  scale = 1,
  lines?: readonly string[],
): { x: number; y: number; w: number; h: number } {
  const w = (Math.max(...(lines ?? [text]).map(line => enzymeTextWidth(line, 12))) + 4) * scale;
  const h = ENZYME_LABEL_HEIGHT * scale * (lines?.length ?? 1);
  let bx = x;
  let by = y;
  if (anchor === "middle") bx = x - w / 2;
  else if (anchor === "end") bx = x - w;
  if (baseline === "middle") by = y - h / 2;
  else if (baseline === "auto") by = y - h;
  return { x: bx, y: by, w, h };
}

/** The box of a laid-out cutter name. */
export function enzymeLabelBox(label: RenderedEnzymeLabel): LabelBox {
  return estimateEnzymeLabelBox(label.x, label.y, label.text ?? label.enzyme, label.anchor, label.baseline, 1, label.lines);
}

/**
 * Compute enzyme label positions after restriction sites are laid out.
 *
 * Rules:
 *   - If viewport.scale < 0.8, return [] (too zoomed out to read labels).
 *   - If viewport.scale > 2, show all enzymes regardless of unique flag.
 *   - Otherwise, show only unique cutters (unless showAllEnzymeLabels is true).
 *   - Labels are placed outside the normal feature-label ring and always get
 *     a leader line back to the restriction tick radius.
 *   - Dense angular clusters are grouped into bounded labels
 *     ("EcoRI, SacI, KpnI +2") so MCS-sized packs remain readable instead of
 *     painting stacked individual names.
 *   - Sparse labels still de-crowd against feature labels and previously
 *     placed enzyme labels by pushing outward. If all deterministic retries
 *     collide, the label is culled while its restriction tick remains visible.
 */
function computeEnzymeLabelLayout(
  restrictionSites: RenderedRestrictionSite[],
  featureLabels: RenderedLabel[],
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
  tickLabelBoxes: Array<{ x: number; y: number; w: number; h: number }> = [],
  wrapGroups = true,
): RenderedEnzymeLabel[] {
  if (restrictionSites.length === 0) return [];

  const vp: Viewport = opts.viewport ?? DEFAULT_VIEWPORT;
  const scale = clampScale(vp.scale);

  // Viewport scale gate: too zoomed out = skip all enzyme labels.
  if (scale < 0.8) return [];

  // Determine which sites to label.
  const showAll = scale > 2 || opts.showAllEnzymeLabels;
  const forceLabelEnzymes = new Set(
    resolveEnzymeSelection(opts.labelRestrictionEnzymes, [])
      .map((enzyme) => enzyme.name.toLowerCase()),
  );
  const candidates = showAll
    ? restrictionSites
    : restrictionSites.filter((s) => s.unique || forceLabelEnzymes.has(s.enzyme.toLowerCase()));

  if (candidates.length === 0) return [];

  // Place enzyme labels outside feature labels. Restriction ticks end at
  // ringOuter + 10, while feature labels start around geo.labelBaseRadius.
  // The extra gap creates a clear hierarchy: tick → thin leader → enzyme text.
  const tickRadius = geo.ringOuter + 10;
  const baseRadius = Math.max(geo.ringOuter + 28, geo.labelBaseRadius + 12);
  const pushStep = 16;

  // Pre-compute feature label bounding boxes for collision checking.
  // Reuse the canonical box estimator so rotated in-band feature labels keep
  // their real footprint when enzyme labels de-crowd around them.
  const featureLabelBoxes = featureLabels.map((label) => estimateLabelBox(label, opts));

  // Derive theta from each site's pathD ("M x1 y1 L x2 y2"). The inner point
  // sits at radius = ringOuter + 2 from (cx, cy), so we do not need plasmid
  // length to recover the angle. Keep every candidate as its own object rather
  // than keying by bp position: multiple enzymes can legitimately cut at the
  // same coordinate in MCS regions.
  const labelCandidates: EnzymeLeaderLabelCandidate[] = candidates.map((site) => {
    const parts = site.pathD.split(/[\s,]+/);
    // "M x1 y1 L x2 y2" → parts = ["M", x1, y1, "L", x2, y2]
    const x1 = parseFloat(parts[1]);
    const y1 = parseFloat(parts[2]);
    const theta = Math.atan2(y1 - geo.cy, x1 - geo.cx);
    return {
      id: site.id,
      enzyme: site.enzyme,
      position: site.position,
      theta,
      unique: site.unique,
      totalSites: site.totalSites,
    };
  });

  // Two labels one label-height apart (plus 8px slack) subtend this angle at
  // baseRadius; below it they are clustered and staggered/grouped instead of
  // being painted on top of each other. The cluster window is 0.108 rad at a
  // 400px map (baseRadius 194) and 0.065 rad at 720px (baseRadius 322).
  const angularThreshold = Math.max(0.06, (ENZYME_LABEL_HEIGHT + 8) / baseRadius);
  const layoutOptions = {
    cx: geo.cx,
    cy: geo.cy,
    tickRadius,
    baseRadius,
    radiusStep: pushStep,
    angularThreshold,
    maxTier: 2,
    maxPushes: 4,
    groupMinSize: 3,
    maxNamesPerGroup: 3,
    labelCharWidth: ENZYME_LABEL_CHAR_WIDTH,
    labelHeight: ENZYME_LABEL_HEIGHT,
    featureLabelBoxes: [...featureLabelBoxes, ...tickLabelBoxes],
    collisionPadding: 4,
  };
  let labels = layoutEnzymeLeaderLabels(labelCandidates, layoutOptions);
  // A pack of cutters then names every member (three to a line) wherever the
  // block fits inside the extents the short "A, B, C +N" labels already
  // need, so naming them never shrinks the map. A group with no such spot
  // keeps its short form.
  if (wrapGroups && labels.some((label) => (label.hiddenCount ?? 0) > 0)) {
    const extents = computeExtents(geo, featureLabelBoxes, labels, opts.squareExtents);
    labels = layoutEnzymeLeaderLabels(labelCandidates, {
      ...layoutOptions,
      namesPerLine: 3,
      wrapBounds: {
        x: extents.minX + EXTENTS_PAD,
        y: extents.minY + EXTENTS_PAD,
        w: extents.width - 2 * EXTENTS_PAD,
        h: extents.height - 2 * EXTENTS_PAD,
      },
    });
  }

  return labels.map((label) => ({
    enzyme: label.enzyme,
    position: label.position,
    x: label.x,
    y: label.y,
    anchor: label.anchor,
    baseline: label.baseline,
    unique: label.unique,
    text: label.text,
    memberCount: label.memberCount,
    hiddenCount: label.hiddenCount,
    ...(label.lines ? { lines: label.lines } : {}),
    leaderPathD: label.leaderPathD,
    restrictId: label.id ?? `restrict-${label.enzyme}-${label.position}`,
    memberRestrictIds: label.memberIds,
  }));
}

// ────────────────────────────────────────────────────────────────────────────
// Ticks
// ────────────────────────────────────────────────────────────────────────────

/** How far a feature's glyphs (arrowheads, terminator caps) reach past its lane. */
// ── Library primers ──────────────────────────────────────────────────────────

/** Radial thickness of a primer arrow's shaft, in layout units. */
const PRIMER_ARROW_THICKNESS = 5;
/**
 * How far a primer arrow's head stands past each side of its shaft: 9 units
 * in all, 8.5 px on a 1,600 px window, against a 12-unit feature lane.
 */
const PRIMER_ARROW_HEAD_RISE = 2;
/** Tangential length of a primer arrow's head. */
const PRIMER_ARROW_HEAD_PX = 7;
/**
 * Shortest arrow drawn, measured along its shaft. A 20-mer on a 7 kb map
 * spans about 5 units, too small to read or hit, so its tail is lengthened.
 */
const PRIMER_ARROW_MIN_PX = 14;
/** Radial distance between stacked primer lanes. */
const PRIMER_LANE_STEP = 11;
/** Overlapping primers stack up to this many lanes; the rest are disclosed. */
const PRIMER_MAX_LANES = 3;
/** Primer names paint at 11 px (CSS `.molbio-map-primer-label`). */
const PRIMER_LABEL_FONT_PX = 11;
const PRIMER_LABEL_HEIGHT = 14;
/** Farthest a primer name sits from its arrow inside the ring, in label units. */
const PRIMER_LABEL_REACH = 40;

function primerSweep(site: Pick<MapPrimerSite, "length">, length: number): number {
  return (Math.min(site.length, length) / Math.max(1, length)) * TAU;
}

/**
 * One closed arrow for a primer site: a shaft along the lane and a head at the
 * 3' end, clockwise for a forward primer. A site across the origin stays one
 * path because its sweep simply runs past 12 o'clock.
 */
export function primerArrowPath(
  geo: MapGeometry, length: number, site: Pick<MapPrimerSite, "start" | "strand" | "length">,
  laneOuter: number, scale = 1, spanScale = scale,
): string {
  const { strand } = site;
  const { start: thetaStart, sweep } = primerArrowSpan(site, length, geo.rotationDeg, laneOuter, spanScale);
  // Keep the lane centre and the binding angles fixed. `scale` sizes the shaft
  // and head, and `spanScale` the minimum length that lengthens the tail.
  const mid = laneOuter - PRIMER_ARROW_THICKNESS / 2;
  const half = PRIMER_ARROW_THICKNESS * scale / 2;
  const inner = mid - half;
  const outer = mid + half;
  const rise = PRIMER_ARROW_HEAD_RISE * scale;
  // A short arrow keeps a shaft when its head grows faster than its length.
  const head = Math.min(sweep * 0.6, PRIMER_ARROW_HEAD_PX * scale / Math.max(1, mid));
  const pt = (r: number, theta: number) => {
    const [x, y] = pointOnCircle(geo.cx, geo.cy, r, theta);
    return `${fmt(x)} ${fmt(y)}`;
  };
  const arc = (r: number, from: number, to: number) =>
    `A ${fmt(r)} ${fmt(r)} 0 ${Math.abs(to - from) > Math.PI ? 1 : 0} ${to > from ? 1 : 0} ${pt(r, to)}`;
  const end = thetaStart + sweep;
  if (strand > 0) {
    const neck = end - head;
    return `M ${pt(outer, thetaStart)} ${arc(outer, thetaStart, neck)} L ${pt(outer + rise, neck)}`
      + ` L ${pt(mid, end)} L ${pt(inner - rise, neck)} L ${pt(inner, neck)}`
      + ` ${arc(inner, neck, thetaStart)} Z`;
  }
  const neck = thetaStart + head;
  return `M ${pt(mid, thetaStart)} L ${pt(outer + rise, neck)} L ${pt(outer, neck)}`
    + ` ${arc(outer, neck, end)} L ${pt(inner, end)} ${arc(inner, end, neck)}`
    + ` L ${pt(inner - rise, neck)} Z`;
}

/**
 * The angles an arrow covers at shaft radius `outer`: its binding site,
 * lengthened to PRIMER_ARROW_MIN_PX by extending the tail, so the head stays
 * on the 3' end.
 */
function primerArrowSpan(
  site: Pick<MapPrimerSite, "start" | "strand" | "length">,
  length: number,
  rotationDeg: number | undefined,
  outer: number,
  scale = 1,
): { start: number; sweep: number } {
  const sweep = primerSweep(site, length);
  const drawn = Math.min(TAU, Math.max(sweep, PRIMER_ARROW_MIN_PX * scale / Math.max(1, outer - PRIMER_ARROW_THICKNESS / 2)));
  const start = bpToAngle(site.start, length, rotationDeg);
  return { start: site.strand > 0 ? start + sweep - drawn : start, sweep: drawn };
}

/** True when two arcs, the second widened by `pad` radians on each side, share an angle. */
function arcsOverlap(a: { start: number; sweep: number }, b: { start: number; sweep: number }, pad = 0): boolean {
  const offset = ((b.start - pad - a.start) % TAU + TAU) % TAU;
  return offset <= a.sweep || TAU - offset <= b.sweep + 2 * pad;
}

/**
 * Lay out library primer sites as arrows inside the backbone. Where no
 * feature lies, an arrow sits in the outer feature lane; under a feature
 * it sits just inside that feature's glyphs. A site that
 * overlaps a placed arrow (head included) moves one lane inward, at most
 * PRIMER_MAX_LANES - 1 lanes. If all lanes collide, retain the site in the
 * overflow list instead of painting an indistinguishable arrow.
 */
function computePrimerArrows(
  sites: readonly MapPrimerSite[] | undefined,
  plasmid: Plasmid,
  geo: MapGeometry,
  features: readonly RenderedFeature[],
): { primers: RenderedPrimer[]; primerOverflow: MapPrimerSite[] } {
  const primers: RenderedPrimer[] = [];
  const primerOverflow: MapPrimerSite[] = [];
  const length = plasmid.length;
  if (!sites || sites.length === 0 || !(length > 0)) return { primers, primerOverflow };
  const sectors = featureSectors(features, plasmid, geo, 0);
  // Centred on the outer feature lane, the arrow's head clears both edges.
  const openOuter = (geo.ringOuter + geo.ringInner + PRIMER_ARROW_THICKNESS) / 2;
  const outerAt = (site: MapPrimerSite, outer: number) => {
    const span = primerArrowSpan(site, length, geo.rotationDeg, outer);
    const top = sectors.reduce((min, sector) => arcsOverlap(sector, span) ? Math.min(min, sector.inner - 1) : min, Infinity);
    return Math.min(outer, top - PRIMER_ARROW_HEAD_RISE);
  };
  const placed: Array<{ start: number; sweep: number; outer: number }> = [];
  for (const site of sites) {
    // A deeper arrow covers a wider angle, so the second pass checks again.
    const top = outerAt(site, outerAt(site, openOuter));
    let lane = 0;
    let outerRadius = top;
    let span = primerArrowSpan(site, length, geo.rotationDeg, outerRadius);
    for (; lane < PRIMER_MAX_LANES; lane++) {
      outerRadius = top - lane * PRIMER_LANE_STEP;
      span = primerArrowSpan(site, length, geo.rotationDeg, outerRadius);
      const pad = 2 / Math.max(1, outerRadius);
      if (!placed.some((other) => Math.abs(other.outer - outerRadius) < PRIMER_LANE_STEP && arcsOverlap(other, span, pad))) break;
    }
    if (lane === PRIMER_MAX_LANES) {
      primerOverflow.push(site);
      continue;
    }
    placed.push({ ...span, outer: outerRadius });
    const strandText = site.strand > 0 ? "forward" : "reverse";
    const tm = site.tm !== undefined && Number.isFinite(site.tm) && site.tm > 0 ? site.tm : undefined;
    primers.push({
      id: site.id,
      primerName: site.primerName,
      start: site.start,
      end: site.end,
      strand: site.strand,
      ...(tm !== undefined ? { tm } : {}),
      ...(site.preview ? { preview: true as const } : {}),
      lane,
      outerRadius,
      innerRadius: outerRadius - PRIMER_ARROW_THICKNESS,
      length: site.length,
      pathD: primerArrowPath(geo, length, site, outerRadius),
      tooltip: `${site.primerName}, ${strandText} primer, ${site.start.toLocaleString("en-US")}–${site.end.toLocaleString("en-US")}`
        + (tm !== undefined ? `, Tm ${tm.toFixed(1)} °C` : ""),
    });
  }
  return { primers, primerOverflow };
}

/** Each primer arrow, head included and widened by `pad`, as an annular sector. */
function primerSectors(primers: readonly RenderedPrimer[], plasmid: Plasmid, geo: MapGeometry, pad: number): FeatureSector[] {
  return primers.map((primer) => {
    const inner = primer.innerRadius - PRIMER_ARROW_HEAD_RISE - pad;
    const outer = primer.outerRadius + PRIMER_ARROW_HEAD_RISE + pad;
    const side = pad / Math.max(1, (inner + outer) / 2);
    const span = primerArrowSpan(primer, plasmid.length, geo.rotationDeg, primer.outerRadius);
    return { featureId: primer.id, inner, outer, start: span.start - side, sweep: Math.min(TAU, span.sweep + 2 * side) };
  });
}

const FEATURE_GLYPH_OVERHANG = 5;
/** Tangential room a feature's glyphs take past its first and last base. */
const FEATURE_GLYPH_SIDE_PAD = 8;
/** How far (radians) a ring number may slide off its tick to clear the centre title or a feature. */
const TICK_NUMBER_BEARING_REACH = 0.12;
const TICK_NUMBER_BEARING_STEP = 0.01;

/** A RefSeq accession such as NC_000932 or NZ_CP009072.1. */
const REFSEQ_ACCESSION = /^[A-Z]{2}_[A-Z]{0,4}\d{5,}(?:\.\d+)?$/;

/**
 * Format a plasmid name for the circular-map center text. The stored
 * `plasmid.name` is untouched (we still use it for exports and accessible names);
 * this is purely a display-side prettification:
 *
 *   - Strip leading underscores.
 *   - Replace remaining underscores with spaces (not in a RefSeq accession).
 *   - Fit to the ring interior and at most 32 graphemes, with a middle ellipsis
 *     so very long construct names do not overflow the center area.
 */
export function formatCenterName(name: string, maxWidth = Infinity): string {
  const trimmed = name.replace(/^_+/, "").trim();
  // A RefSeq accession ("NC_000932.1") keeps its underscore: with a space it
  // no longer matches the record it names.
  const cleaned = REFSEQ_ACCESSION.test(trimmed) ? trimmed : trimmed.replace(/_/g, " ").trim();
  const chars = graphemes(cleaned);
  let budget = Math.min(32, chars.length);
  for (;;) {
    const front = Math.max(0, Math.ceil((budget - 3) * 0.62));
    const back = Math.max(0, budget - 3 - front);
    const text = budget >= chars.length ? cleaned
      : `${chars.slice(0, front).join("")}…${back ? chars.slice(-back).join("") : ""}`;
    if (mapTextWidth(text, 15) <= maxWidth) return text;
    if (budget <= 3) return "…";
    budget--;
  }
}

/**
 * The centre name for the live maps: the whole name on one line when it fits, otherwise on two, broken at a
 * space (a word wider than the line breaks between letters), and the second line ends in an ellipsis when it still
 * does not fit. Nothing is ever cut in the middle. `formatCenterName` keeps its one-line form for exports and for
 * the boxes the label solver reserves, so no label moves.
 */
export function centerNameLines(name: string, maxWidth: number): string[] {
  const trimmed = name.replace(/^_+/, "").trim();
  const cleaned = REFSEQ_ACCESSION.test(trimmed) ? trimmed : trimmed.replace(/_/g, " ").trim();
  const lines = wrapGraphemeWords(cleaned, maxWidth, 15).map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 2) return lines.length ? lines : [cleaned];
  return [lines[0], fitMapText(lines.slice(1).join(" "), maxWidth, 15)];
}

/** Title room inside the backbone, in unscaled 15px font units. */
export function centerNameMaxWidth(geo: MapGeometry, u: number): number {
  return Math.max(30, 2 * geo.ringInner / u - 48);
}

/**
 * Boxes for the centre name (15px, semibold, baseline 6u above the centre)
 * and length (12px, baseline 10u below it).
 */
function centerTitleBoxes(plasmid: Plasmid, geo: MapGeometry, u: number): LabelBox[] {
  const nameWidth = (mapTextWidth(formatCenterName(plasmid.name, centerNameMaxWidth(geo, u)), 15) + 4) * u;
  const lengthWidth = (mapTextWidth(`${plasmid.length.toLocaleString()} bp`, 12) + 4) * u;
  return [
    { x: geo.cx - nameWidth / 2, y: geo.cy - 19 * u, w: nameWidth, h: 17 * u },
    { x: geo.cx - lengthWidth / 2, y: geo.cy + 0.5 * u, w: lengthWidth, h: 13 * u },
  ];
}

/**
 * Whether the live Workbench's `circularTitleClearance` could change a solve:
 * an inside feature name within `clearance` painted px of the centre title.
 */
export function circularTitleCrowded(layout: LayoutResult, clearance: number): boolean {
  return circularTitleCrowdedIds(layout, clearance).length > 0;
}

/**
 * The inside feature names and primer names within `clearance` painted px of
 * the centre title, by feature or primer id (the live map hides such a
 * name rather than leave it on the title when it has no clear spot).
 */
export function circularTitleCrowdedIds(layout: LayoutResult, clearance: number): string[] {
  const u = sanitizeLabelScale(layout.labelScale);
  const rows = centerTitleBoxes(layout.plasmid, layout.geometry, u);
  const near = (box: LabelBox | undefined) => !!box && rows.some((row) => boxesOverlapWithPadding(box, row, clearance * u));
  return [
    ...layout.labels.filter(({ placement, bounds }) => placement === "inside" && near(bounds)).map((label) => label.featureId),
    ...(layout.primerLabels ?? []).filter(({ bounds }) => near(bounds)).map((label) => label.primerId),
  ];
}

/** The radius inside every feature lane, glyph and in-band name. */
function ringInteriorRadius(features: readonly RenderedFeature[], geo: MapGeometry, u: number): number {
  const lanesInner = features.reduce(
    (min, feature) => Math.min(min, feature.featureInnerRadius ?? geo.ringInner),
    geo.ringOuter,
  );
  return lanesInner - FEATURE_GLYPH_OVERHANG - 2 * u;
}

interface FeatureSector { featureId: string; inner: number; outer: number; start: number; sweep: number }

/** Each feature's band, widened by its glyphs and `pad`, as an annular sector. */
function featureSectors(
  features: readonly RenderedFeature[],
  plasmid: Plasmid,
  geo: MapGeometry,
  pad: number,
): FeatureSector[] {
  return features.map((feature) => {
    const inner = (feature.featureInnerRadius ?? geo.ringInner) - FEATURE_GLYPH_OVERHANG - pad;
    const outer = (feature.featureOuterRadius ?? geo.ringOuter) + FEATURE_GLYPH_OVERHANG + pad;
    const side = (FEATURE_GLYPH_SIDE_PAD + pad) / Math.max(1, (inner + outer) / 2);
    const sweep = (featureLengthBp(feature.source, plasmid.length) / Math.max(1, plasmid.length)) * TAU;
    return { featureId: feature.id, inner, outer,
      start: bpToAngle(feature.source.start, plasmid.length, geo.rotationDeg) - side,
      sweep: Math.min(TAU, sweep + 2 * side) };
  });
}

function pointInSector(x: number, y: number, sector: FeatureSector, geo: MapGeometry): boolean {
  const r = Math.hypot(x - geo.cx, y - geo.cy);
  if (r < sector.inner || r > sector.outer) return false;
  const along = ((Math.atan2(y - geo.cy, x - geo.cx) - sector.start) % TAU + TAU) % TAU;
  return along <= sector.sweep;
}

/** True when any part of the box (sampled every `step`) lies on a feature's band. */
function boxTouchesFeatures(box: LabelBox, sectors: readonly FeatureSector[], geo: MapGeometry, step: number): boolean {
  const near = Math.hypot(Math.max(box.x - geo.cx, 0, geo.cx - (box.x + box.w)),
    Math.max(box.y - geo.cy, 0, geo.cy - (box.y + box.h)));
  const far = Math.hypot(Math.max(Math.abs(box.x - geo.cx), Math.abs(box.x + box.w - geo.cx)),
    Math.max(Math.abs(box.y - geo.cy), Math.abs(box.y + box.h - geo.cy)));
  const columns = Math.max(1, Math.ceil(box.w / step));
  const rows = Math.max(1, Math.ceil(box.h / step));
  // Bearings the box spans, seen from the centre: about its centre's, give or take `spread`.
  const bearing = Math.atan2(box.y + box.h / 2 - geo.cy, box.x + box.w / 2 - geo.cx);
  const spread = near > 0 ? Math.asin(Math.min(1, Math.hypot(box.w, box.h) / 2 / near)) : Math.PI;
  for (const sector of sectors) {
    if (sector.outer < near || sector.inner > far) continue;
    if (((bearing - sector.start + spread) % TAU + TAU) % TAU > sector.sweep + 2 * spread) continue;
    for (let i = 0; i <= columns; i++) {
      for (let j = 0; j <= rows; j++) {
        if (pointInSector(box.x + (box.w * i) / columns, box.y + (box.h * j) / rows, sector, geo)) return true;
      }
    }
  }
  return false;
}

/** True when the segment (sampled every `step`) runs over a feature's band. */
function segmentTouchesFeatures(segment: LeaderSegment, sectors: readonly FeatureSector[], geo: MapGeometry, step: number): boolean {
  const dx = segment.x2 - segment.x1, dy = segment.y2 - segment.y1;
  const samples = Math.max(1, Math.ceil(Math.hypot(dx, dy) / step));
  // Skip a sector the segment cannot reach: outside its radii, or outside
  // the bearings it sweeps (the shorter way round, unless it passes the centre).
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? Math.max(0, Math.min(1, ((geo.cx - segment.x1) * dx + (geo.cy - segment.y1) * dy) / length2)) : 0;
  const near = Math.hypot(segment.x1 + t * dx - geo.cx, segment.y1 + t * dy - geo.cy);
  const far = Math.max(Math.hypot(segment.x1 - geo.cx, segment.y1 - geo.cy), Math.hypot(segment.x2 - geo.cx, segment.y2 - geo.cy));
  const from = Math.atan2(segment.y1 - geo.cy, segment.x1 - geo.cx);
  const turn = Math.atan2(Math.sin(Math.atan2(segment.y2 - geo.cy, segment.x2 - geo.cx) - from),
    Math.cos(Math.atan2(segment.y2 - geo.cy, segment.x2 - geo.cx) - from));
  const spread = near < 1e-6 ? Math.PI : Math.abs(turn) / 2 + 1e-6;
  const bearing = from + turn / 2;
  for (const sector of sectors) {
    if (sector.outer < near || sector.inner > far) continue;
    if (((bearing - sector.start + spread) % TAU + TAU) % TAU > sector.sweep + 2 * spread) continue;
    for (let i = 0; i <= samples; i++) {
      const x = segment.x1 + ((segment.x2 - segment.x1) * i) / samples;
      const y = segment.y1 + ((segment.y2 - segment.y1) * i) / samples;
      if (pointInSector(x, y, sector, geo)) return true;
    }
  }
  return false;
}

/**
 * Centre of a w × h box at bearing `theta` whose corner farthest from the map
 * centre (`outward` false) or nearest to it (`outward` true) lies on the
 * circle of `radius`.
 */
function boxCentreOnCircle(
  geo: MapGeometry,
  w: number,
  h: number,
  radius: number,
  theta: number,
  outward: boolean,
): { x: number; y: number } | null {
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const b = Math.abs(cos) * (w / 2) + Math.abs(sin) * (h / 2);
  const c = (w / 2) ** 2 + (h / 2) ** 2 - radius ** 2;
  const root = Math.sqrt(Math.max(0, b * b - c));
  const d = outward ? b + root : root - b;
  if (!(d >= 0)) return null;
  return { x: geo.cx + d * cos, y: geo.cy + d * sin };
}

/** A ring number's box: 12px digits at the map's label scale. */
function tickNumberBox(tick: RenderedTick, u: number): LabelBox | null {
  if (tick.labelX == null || tick.labelY == null) return null;
  const w = (mapTextWidth(tick.bp.toLocaleString()) + 2) * u;
  const h = 14 * u;
  const anchor = tick.labelAnchor ?? "middle";
  const baseline = tick.labelBaseline ?? "middle";
  return {
    x: anchor === "middle" ? tick.labelX - w / 2 : anchor === "end" ? tick.labelX - w : tick.labelX,
    y: baseline === "middle" ? tick.labelY - h / 2 : baseline === "auto" ? tick.labelY - h : tick.labelY,
    w,
    h,
  };
}

/**
 * Tick marks hang inside the ruler ring, and their numbers sit inside it too,
 * where names never go, so a
 * name never pushes a number off the map. Each number takes the spot nearest
 * its tick that no feature band, glyph or the centre title covers: right
 * under the tick where the band is empty, else just inside the lanes. One
 * with no such spot on its bearing slides along the ring by up to about 7°.
 * Only when nothing inside fits (a small ring with a wide title) does it go
 * just outside the ruler ring, where the Workbench places it before any name
 * and a note map keeps it off the names and their leaders.
 */
function computeTicks(
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
  features: readonly RenderedFeature[],
  keepOut: {
    frame?: LabelFrameBounds;
    labelBoxes?: readonly LabelBox[];
    labels?: readonly RenderedLabel[];
    primers?: readonly RenderedPrimer[];
  } = {},
): RenderedTick[] {
  const { length } = plasmid;
  const { tickStepBp, majorEvery } = opts;
  const { cx, cy, ringOuter } = geo;

  const ticks: RenderedTick[] = [];
  // Complete-label maps size text in screen pixels (opts.labelScale); keep the
  // number's offset and collision box in step with its painted size.
  const u = opts.completeCircularLabels ? sanitizeLabelScale(opts.labelScale) : 1;
  const gap = 2 * u;
  // Numbers keep off primer arrows when the ring has room: the first search
  // runs down past the primer lanes. A ring too small for that searches as if
  // there were no primers, so a number never moves outside because of them.
  const primers = keepOut.primers ?? [];
  const featureOnly = { interior: ringInteriorRadius(features, geo, u), sectors: featureSectors(features, plasmid, geo, gap) };
  const searches = primers.length === 0 ? [featureOnly] : [{
    interior: primers.reduce((min, primer) => Math.min(min, primer.innerRadius - PRIMER_ARROW_HEAD_RISE - gap), featureOnly.interior),
    sectors: [...featureOnly.sectors, ...primerSectors(primers, plasmid, geo, gap)],
  }, featureOnly];
  const blocked: LabelBox[] = centerTitleBoxes(plasmid, geo, u);
  const acceptedNumbers: LabelBox[] = [];
  let leaders: LeaderSegment[] | undefined;
  const bearings = [0];
  for (let step = 1; step * TICK_NUMBER_BEARING_STEP <= TICK_NUMBER_BEARING_REACH + 1e-9; step++) {
    bearings.push(-step * TICK_NUMBER_BEARING_STEP, step * TICK_NUMBER_BEARING_STEP);
  }
  const fits = (box: LabelBox) => {
    const frame = keepOut.frame ?? (length >= 1e7 ? { left: 0, top: 0, right: opts.width, bottom: opts.height } : undefined);
    return (!frame || boxInsideFrame(box, frame))
      && !blocked.some((other) => boxesOverlapWithPadding(box, other, gap));
  };

  const placeNumber = (bp: number, theta: number): { x: number; y: number; box: LabelBox } | null => {
    const w = (mapTextWidth(bp.toLocaleString()) + 2) * u;
    const h = 14 * u;
    const at = (radius: number, bearing: number, outward: boolean) => {
      const centre = boxCentreOnCircle(geo, w, h, radius, bearing, outward);
      return centre ? { ...centre, box: { x: centre.x - w / 2, y: centre.y - h / 2, w, h } } : null;
    };
    for (const { interior, sectors } of searches) for (const offset of bearings) {
      for (let radius = ringOuter - gap; ; radius = Math.max(interior, radius - 3 * u)) {
        const spot = at(radius, theta + offset, false);
        if (spot && fits(spot.box) && (radius <= interior || !boxTouchesFeatures(spot.box, sectors, geo, 3 * u))) {
          return spot;
        }
        if (radius <= interior) break;
      }
    }
    // Only a leader blocking an otherwise clear spot warrants a second pass
    // half a line farther out, keeping one unit between the two text boxes.
    let maxExtra = 0;
    for (let extra = 0; extra <= maxExtra; extra += 6) for (const offset of bearings) {
      const outside = at(ringOuter + 8 + gap + extra, theta + offset, true);
      if (outside && fits(outside.box)
        && !keepOut.labelBoxes?.some((box) => boxesOverlapWithPadding(outside.box, box, extra ? 1 : gap))) {
        leaders ??= keepOut.labels?.flatMap(marginLeaderSegments);
        // The width already includes a unit of padding on each side.
        if (!leaders?.some((line) => segmentCrossesBox(line, outside.box, -1))) return outside;
        maxExtra = 6;
      }
    }
    return null;
  };

  const addTick = (bp: number, major: boolean) => {
    const theta = bpToAngle(bp, length, geo.rotationDeg);
    const innerR = ringOuter + 2;
    const outerR = ringOuter + (major ? 8 : 5);
    const [x1, y1] = pointOnCircle(cx, cy, innerR, theta);
    const [x2, y2] = pointOnCircle(cx, cy, outerR, theta);
    const pathD = `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x2)} ${fmt(y2)}`;

    const tick: RenderedTick = { bp, pathD, major };

    if (major) {
      const spot = placeNumber(bp, theta);
      // Keep the chosen inside-ring placement; omit a colliding number rather
      // than moving it to make room. Bp 1 is accepted first, so this also
      // catches the last number wrapping onto the origin.
      if (spot && !acceptedNumbers.some((other) => boxesOverlapWithPadding(spot.box, other, gap))) {
        acceptedNumbers.push(spot.box);
        tick.labelX = spot.x;
        tick.labelY = spot.y;
        tick.labelAnchor = "middle";
        tick.labelBaseline = "middle";
      }
    }

    ticks.push(tick);
  };

  // Always include bp 1 as a major tick.
  addTick(1, true);

  // Numbered ticks fall on round values (2,000 / 4,000 / 6,000, not 2,500).
  const majorStep = roundMajorTickStep(tickStepBp, majorEvery);
  for (let bp = tickStepBp; bp <= length; bp += tickStepBp) {
    // Skip a tick that would sit right on top of the bp-1 origin tick.
    if (bp === 1) continue;
    addTick(bp, bp % majorStep === 0);
  }

  return ticks;
}

/** A feature too short to draw as an arc (1 or 2 bp): it shows as a mark. */
export function isPointFeature(feature: Feature, plasmidLength: number): boolean {
  return featureLengthBp(feature, plasmidLength) <= 2;
}

/**
 * The numbered-tick interval: the 1, 2 or 5 × 10ⁿ bp multiple of the minor
 * step nearest `tickStepBp × majorEvery`. A minor step with no such multiple
 * keeps `tickStepBp × majorEvery`.
 */
export function roundMajorTickStep(tickStepBp: number, majorEvery: number): number {
  const step = Math.max(1, Math.round(tickStepBp));
  const target = step * Math.max(1, Math.round(majorEvery));
  let best = target;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let exponent = 0; exponent <= 9; exponent++) {
    for (const lead of [1, 2, 5]) {
      const candidate = lead * 10 ** exponent;
      if (candidate < step || candidate % step !== 0) continue;
      const distance = Math.abs(Math.log(candidate / target));
      if (distance < bestDistance - 1e-9) {
        best = candidate;
        bestDistance = distance;
      }
    }
  }
  return best;
}

// ────────────────────────────────────────────────────────────────────────────
// Label placement (with de-crowding)
// ────────────────────────────────────────────────────────────────────────────

type Anchor = "start" | "middle" | "end";
type Baseline = "auto" | "middle" | "hanging";

interface LabelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface WorkingLabel {
  feature: RenderedFeature;
  text: string;
  /** Angle the label has been fanned out to (radians, layout convention). */
  thetaMid: number;
  /** Original feature-midpoint angle — needed to draw the leader line. */
  originalTheta: number;
  radius: number;
  anchor: Anchor;
  baseline: Baseline;
  width: number;
  height: number;
  /**
   * True if the label's radius was assigned by `staggerDenseClusters`. Locked
   * labels skip the angular fan-out so their leader lines remain short straight
   * radial segments — crucial for dense clusters where angular drift causes
   * leader crossings.
   */
  locked: boolean;
}

function anchorForAngle(theta: number): { anchor: Anchor; baseline: Baseline } {
  // Normalize to [0, 2π) relative to 12 o'clock.
  const t = ((theta + HALF_PI) % TAU + TAU) % TAU; // 0 = top, increases clockwise
  // Within 10° of top / bottom → centered text with vertical offset.
  const topCenterBand = (10 * Math.PI) / 180;
  if (t < topCenterBand || t > TAU - topCenterBand) {
    return { anchor: "middle", baseline: "auto" };
  }
  if (Math.abs(t - Math.PI) < topCenterBand) {
    return { anchor: "middle", baseline: "hanging" };
  }
  // Right half (t in (0, π)): text extends rightward, centered vertically.
  if (t > 0 && t < Math.PI) {
    return { anchor: "start", baseline: "middle" };
  }
  // Left half (t in (π, 2π)): text extends leftward.
  return { anchor: "end", baseline: "middle" };
}

function computeLabelBox(wl: WorkingLabel, geo: MapGeometry): LabelBox {
  const [x, y] = pointOnCircle(geo.cx, geo.cy, wl.radius, wl.thetaMid);
  let bx = x;
  let by = y;
  if (wl.anchor === "middle") bx = x - wl.width / 2;
  else if (wl.anchor === "end") bx = x - wl.width;
  // anchor === "start" leaves bx = x

  if (wl.baseline === "middle") by = y - wl.height / 2;
  else if (wl.baseline === "auto") by = y - wl.height; // text sits above y
  // baseline === "hanging" leaves by = y (text sits below y)

  return { x: bx, y: by, w: wl.width, h: wl.height };
}

function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return !(
    a.x + a.w <= b.x ||
    b.x + b.w <= a.x ||
    a.y + a.h <= b.y ||
    b.y + b.h <= a.y
  );
}

/** @internal Exported for testing. */
export function boxesOverlapWithPadding(a: LabelBox, b: LabelBox, pad: number): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

/**
 * For an origin-wrapping feature, compute the midpoint bp (in plasmid
 * coordinates) — this becomes the label anchor's angle.
 */
export function featureMidpointBp(feature: Feature, length: number): number {
  // bpToAngle accepts fractional and wrapping coordinates.
  return feature.start + featureLengthBp(feature, length) / 2;
}

function labelSpanRad(feature: Feature, plasmid: Plasmid): number {
  const segs = featureSegments(feature, plasmid);
  return segs.reduce((sum, seg) => sum + seg.span, 0);
}

function labelCandidateLimit(candidates: RenderedFeature[], scale: number): number {
  const maxNameLength = candidates.reduce((max, feature) => Math.max(max, feature.source.name.length), 0);

  if (scale >= 4) return maxNameLength > 36 ? 42 : 64;
  if (scale >= 2) return maxNameLength > 36 ? 30 : 44;

  // Short, evenly spaced feature names remain useful at 1x. Dense long-name
  // maps are where users need graceful culling instead of an unreadable pile.
  if (maxNameLength <= 16) return 34;
  if (maxNameLength <= 28) return 28;
  return scale >= 1.25 ? 22 : 18;
}

function labelPriorityScore(feature: RenderedFeature, plasmid: Plasmid): number {
  const type = feature.source.type;
  const typePriority =
    type === "CDS" ? 8 :
    type === "rep_origin" ? 7 :
    type === "promoter" ? 6 :
    type === "terminator" ? 5 :
    type === "RBS" ? 4 :
    type === "primer_bind" ? 3 :
    1;
  const spanBp = featureLengthBp(feature.source, plasmid.length);
  const namePenalty = Math.min(2.5, feature.source.name.length / 48);
  return Math.log2(spanBp + 1) * 4 + typePriority - namePenalty;
}

function selectLabelCandidates(
  rendered: RenderedFeature[],
  plasmid: Plasmid,
  scale: number,
  rotationDeg = 0,
): RenderedFeature[] {
  if (rendered.length === 0) return [];

  // Viewport-based label culling: at lower zoom levels, suppress labels for
  // features whose angular span is smaller than the threshold. Feature arcs are
  // still drawn for everything; labels are culled.
  const labelMinAngleDeg = minLabelAngleDeg(scale);
  const labelMinAngleRad = (labelMinAngleDeg * Math.PI) / 180;
  const candidates = rendered.filter((feature) => labelSpanRad(feature.source, plasmid) >= labelMinAngleRad);
  if (candidates.length === 0) return [];

  const limit = labelCandidateLimit(candidates, scale);
  if (candidates.length <= limit) return candidates;

  const byAngle = candidates
    .map((feature) => ({
      feature,
      theta: bpToAngle(
        featureMidpointBp(feature.source, plasmid.length),
        plasmid.length,
        rotationDeg,
      ),
      score: labelPriorityScore(feature, plasmid),
    }))
    .sort((a, b) => normalizeAngle(a.theta) - normalizeAngle(b.theta));

  const selected = new Set<RenderedFeature>();
  const bucketSize = byAngle.length / limit;
  for (let i = 0; i < limit; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    const bucket = byAngle.slice(start, Math.min(byAngle.length, end));
    const best = bucket.reduce((winner, candidate) => (
      candidate.score > winner.score ? candidate : winner
    ), bucket[0]);
    selected.add(best.feature);
  }

  return candidates.filter((feature) => selected.has(feature));
}

function cullOverlappingFeatureLabels(
  labels: RenderedLabel[],
  features: RenderedFeature[],
  plasmid: Plasmid,
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  if (labels.length < 2) return labels;

  const exactBoxes = labels.map((label) => estimateLabelBox(label, opts));
  if (countOverlapPairs(exactBoxes) === 0) return labels;

  const featureMeta = new Map<string, { feature: RenderedFeature; sourceIndex: number }>();
  features.forEach((feature, sourceIndex) => {
    featureMeta.set(feature.id, { feature, sourceIndex });
  });

  const candidates = labels.map((label, index) => {
    const meta = featureMeta.get(label.featureId);
    return {
      label,
      index,
      sourceIndex: meta?.sourceIndex ?? index,
      priority: meta ? labelPriorityScore(meta.feature, plasmid) : 0,
      box: estimateLabelBox(label, opts),
      angle: normalizeAngle(Math.atan2(label.y - opts.height / 2, label.x - opts.width / 2)),
    };
  });

  candidates.sort((a, b) => (
    b.priority - a.priority ||
    a.angle - b.angle ||
    a.sourceIndex - b.sourceIndex ||
    a.label.featureId.localeCompare(b.label.featureId) ||
    a.index - b.index
  ));

  const acceptedIndexes = new Set<number>();
  const acceptedBoxes: LabelBox[] = [];
  for (const candidate of candidates) {
    const collides = acceptedBoxes.some((box) =>
      boxesOverlapWithPadding(candidate.box, box, FEATURE_LABEL_CULL_PADDING),
    );
    if (collides) continue;
    acceptedIndexes.add(candidate.index);
    acceptedBoxes.push(candidate.box);
  }

  return labels.filter((_, index) => acceptedIndexes.has(index));
}

function expandLabelsIntoFreeSpace(
  labels: RenderedLabel[],
  features: RenderedFeature[],
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  const byId = new Map(features.map((feature) => [feature.id, feature]));
  const result = [...labels];
  for (let index = 0; index < result.length; index++) {
    const label = result[index];
    const name = byId.get(label.featureId)?.source.name;
    if (!name || name === label.text || label.placement === "in-band" || label.anchor === "middle") continue;
    const extraWidth = mapTextWidth(name, opts.labelCharWidth * 2) - mapTextWidth(label.text, opts.labelCharWidth * 2);
    if (extraWidth <= 0 || extraWidth > 24) continue;
    // Keep the outer edge fixed and use vacant space toward the ring. The
    // compact label budget still controls extents; only a collision-free name
    // can consume the small gap between the anchor and the feature ring.
    const candidate: RenderedLabel = {
      ...label,
      text: name,
      x: label.x + (label.anchor === "start" ? -extraWidth : extraWidth),
      bounds: undefined,
    };
    const box = estimateLabelBox(candidate, opts);
    const overlaps = result.some((other, otherIndex) => otherIndex !== index
      && boxesOverlapWithPadding(box, estimateLabelBox(other, opts), FEATURE_LABEL_CULL_PADDING));
    if (!overlaps) result[index] = candidate;
  }
  return result;
}

/** Strict segment intersection, including collinear overlap but not a shared endpoint. */
function leadersCross(a: LeaderSegment, b: LeaderSegment, endpointTolerance = 1e-5): boolean {
  const cross = (x: number, y: number, dx: number, dy: number) => x * dy - y * dx;
  const ax = a.x2 - a.x1, ay = a.y2 - a.y1;
  const bx = b.x2 - b.x1, by = b.y2 - b.y1;
  const dx = b.x1 - a.x1, dy = b.y1 - a.y1;
  const denominator = cross(ax, ay, bx, by);
  if (Math.abs(denominator) < 1e-7) {
    if (Math.abs(cross(dx, dy, ax, ay)) > 1e-4) return false;
    const length2 = ax * ax + ay * ay;
    if (length2 < 1e-7) return false;
    const t0 = (dx * ax + dy * ay) / length2;
    const t1 = t0 + (bx * ax + by * ay) / length2;
    return Math.min(1, Math.max(t0, t1)) - Math.max(0, Math.min(t0, t1)) > endpointTolerance;
  }
  const t = cross(dx, dy, bx, by) / denominator;
  const u = cross(dx, dy, ax, ay) / denominator;
  return t > endpointTolerance && t < 1 - endpointTolerance && u > endpointTolerance && u < 1 - endpointTolerance;
}

/** Three layout units are at least three pixels in the bounded portable
 * frame. Include endpoint proximity: parallel routes can be ambiguous without
 * ever intersecting, and two different names must not share a leader stem. */
/** @internal Exported for testing. */
export function leadersCrowd(a: LeaderSegment, b: LeaderSegment): boolean {
  const near = (x: number, y: number, line: LeaderSegment): boolean => {
    const dx = line.x2 - line.x1, dy = line.y2 - line.y1;
    const t = Math.max(0, Math.min(1, ((x - line.x1) * dx + (y - line.y1) * dy) / (dx * dx + dy * dy || 1)));
    return (x - line.x1 - t * dx) ** 2 + (y - line.y1 - t * dy) ** 2 < 9;
  };
  return leadersCross(a, b) || near(a.x1, a.y1, b) || near(a.x2, a.y2, b)
    || near(b.x1, b.y1, a) || near(b.x2, b.y2, a);
}

/** Two straight leader runs, nearly parallel and closer than `spacing`, that
 * overlap along more than `overlap` read as one line. */
function leadersRunTogether(a: LeaderSegment, b: LeaderSegment, spacing: number, overlap: number): boolean {
  const ax = a.x2 - a.x1, ay = a.y2 - a.y1, la = Math.hypot(ax, ay);
  const bx = b.x2 - b.x1, by = b.y2 - b.y1, lb = Math.hypot(bx, by);
  if (la < overlap || lb < overlap) return false;
  const ux = ax / la, uy = ay / la;
  if (Math.abs(ux * by - uy * bx) / lb > 0.05) return false;
  const offset = (x: number, y: number) => Math.abs((x - a.x1) * uy - (y - a.y1) * ux);
  if (Math.min(offset(b.x1, b.y1), offset(b.x2, b.y2)) >= spacing) return false;
  const t1 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy, t2 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
  return Math.min(la, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2)) > overlap;
}

/** Keep room for the export's overflow count without making the ring smaller. */
function portableMarginHalf(opts: Required<LayoutOptions>): number {
  return Math.max(60, (opts.drawingSize - 88) / 2);
}

/** One candidate position for a margin name and its squared leader distance. */
export interface MarginLabelSpot { box: LabelBox; distance: number }

/**
 * Candidate boxes for one margin feature name, nearest first: smaller
 * `distance`, then smaller `y`, then smaller `x`. Every grid position the
 * name could take is tested: clear of the ring, within 60
 * degrees of the feature's bearing, and with a leader that heads away from the
 * ring. The bearing test compares a dot product to the
 * same bound instead of calling four trigonometric functions per position,
 * and the ring test compares squared distances. A position within one part in
 * 10^9 of either bound is decided by the exact trigonometric expression, so
 * the accepted set and its order match the exact tests. Most names are placed by one of the first
 * few candidates, so the candidates sit in a binary heap and are taken in
 * order on demand instead of sorting thousands of them first. The order is
 * total (grid positions are unique), which makes this equal to a full sort.
 */
export function marginLabelSpotQueue(
  frame: { left: number; right: number; top: number; bottom: number },
  w: number, h: number, geo: Pick<MapGeometry, "cx" | "cy">,
  theta: number, rx: number, ry: number, clearRadius: number,
): { readonly size: number; next(): MarginLabelSpot | null } {
  const { cx, cy } = geo;
  const cosTheta = Math.cos(theta), sinTheta = Math.sin(theta);
  const radiusSquared = clearRadius * clearRadius;
  const radiusHigh = radiusSquared * (1 + 1e-9), radiusLow = radiusSquared * (1 - 1e-9);
  const outsideCone = (vx: number, vy: number): boolean => {
    const bearing = Math.atan2(vy, vx);
    return Math.abs(Math.atan2(Math.sin(bearing - theta), Math.cos(bearing - theta))) > Math.PI / 3;
  };
  const xs: number[] = [], ys: number[] = [], distances: number[] = [];
  for (let y = frame.top; y + h <= frame.bottom; y += (h + 4) / 2) {
    const dy = Math.max(y - cy, 0, cy - (y + h));
    const vy = y + h / 2 - cy;
    for (let x = frame.left; x + w <= frame.right; x += 12) {
      const dx = Math.max(x - cx, 0, cx - (x + w));
      const reach = dx * dx + dy * dy;
      if (reach < radiusLow) continue;
      if (!(reach > radiusHigh) && !(Math.hypot(dx, dy) >= clearRadius)) continue;
      const vx = x + w / 2 - cx;
      const lengthSquared = vx * vx + vy * vy;
      const along = vx * cosTheta + vy * sinTheta;
      if (lengthSquared > 0 && Number.isFinite(lengthSquared) && Number.isFinite(along)) {
        if (along <= 0) continue;
        const margin = along * along - 0.25 * lengthSquared;
        const tolerance = 1e-9 * lengthSquared;
        if (margin < -tolerance) continue;
        if (margin <= tolerance && outsideCone(vx, vy)) continue;
      } else if (outsideCone(vx, vy)) continue;
      const ex = Math.max(x, Math.min(x + w, rx));
      const ey = Math.max(y, Math.min(y + h, ry));
      // The leader must head away from the ring at its radial exit.
      if ((ex - rx) * cosTheta + (ey - ry) * sinTheta < 0) continue;
      xs.push(x);
      ys.push(y);
      distances.push((ex - rx) ** 2 + (ey - ry) ** 2);
    }
  }
  const count = xs.length;
  if (distances.some((distance) => Number.isNaN(distance))) {
    // A comparator that can return NaN is not an order; keep the sort's result.
    const sorted = distances.map((distance, i) => ({ box: { x: xs[i], y: ys[i], w, h }, distance }))
      .sort((a, b) => a.distance - b.distance || a.box.y - b.box.y || a.box.x - b.box.x);
    let at = 0;
    return { get size() { return sorted.length - at; }, next: () => sorted[at++] ?? null };
  }
  const heap = new Int32Array(count);
  for (let i = 0; i < count; i++) heap[i] = i;
  const before = (a: number, b: number): boolean =>
    (distances[a] - distances[b] || ys[a] - ys[b] || xs[a] - xs[b]) < 0;
  const siftDown = (start: number, size: number): void => {
    const item = heap[start];
    let hole = start;
    for (;;) {
      let child = 2 * hole + 1;
      if (child >= size) break;
      if (child + 1 < size && before(heap[child + 1], heap[child])) child++;
      if (!before(heap[child], item)) break;
      heap[hole] = heap[child];
      hole = child;
    }
    heap[hole] = item;
  };
  for (let i = (count >> 1) - 1; i >= 0; i--) siftDown(i, count);
  let size = count;
  return {
    get size() { return size; },
    next() {
      if (size === 0) return null;
      const top = heap[0];
      size--;
      if (size > 0) {
        heap[0] = heap[size];
        siftDown(0, size);
      }
      return { box: { x: xs[top], y: ys[top], w, h }, distance: distances[top] };
    },
  };
}

/**
 * Names and leaders already placed in the margin, with the four questions the
 * margin search asks of them. Each answer equals a scan of every item with the
 * same exact test. Once enough items exist, a grid only narrows which items
 * get that test: boxes are indexed 4.5 units wider than the largest padding
 * asked of them (4), and leaders 3.5 wider (a crowd test reaches 3 units, a
 * box test 1.5), so every item that could answer yes is still examined. A
 * non-finite coordinate cannot be indexed and keeps the plain scan.
 */
/** @internal Exported for testing. */
export class MarginObstacles {
  static readonly INDEX_FROM = 24;
  private readonly boxes: LabelBox[] = [];
  private readonly leaders: LeaderSegment[] = [];
  private readonly boxIndex = new LabelCollisionIndex<LabelBox>(64);
  private readonly leaderIndex = new LabelCollisionIndex<LeaderSegment>(64);
  private scanOnly = false;
  private indexed = 0;
  private indexedLeaders = 0;

  addBox(box: LabelBox): void {
    this.boxes.push(box);
    if (!Number.isFinite(box.x + box.y + box.w + box.h)) this.scanOnly = true;
  }
  addLeader(segment: LeaderSegment): void {
    this.leaders.push(segment);
    if (!Number.isFinite(segment.x1 + segment.y1 + segment.x2 + segment.y2)) this.scanOnly = true;
  }
  private useIndex(): boolean {
    if (this.scanOnly || this.boxes.length + this.leaders.length < MarginObstacles.INDEX_FROM) return false;
    for (; this.indexed < this.boxes.length; this.indexed++) {
      const box = this.boxes[this.indexed];
      this.boxIndex.add(box, { x: box.x - 4.5, y: box.y - 4.5, w: box.w + 9, h: box.h + 9 });
    }
    for (; this.indexedLeaders < this.leaders.length; this.indexedLeaders++) {
      const leader = this.leaders[this.indexedLeaders];
      this.leaderIndex.add(leader, segmentBounds(leader, 3.5));
    }
    return true;
  }
  /** Some placed name overlaps `box` once both are padded by 4. */
  boxOverlaps(box: LabelBox): boolean {
    if (this.useIndex()) return this.boxIndex.some(box, (other) => boxesOverlapWithPadding(box, other, 4));
    return this.boxes.some((other) => boxesOverlapWithPadding(box, other, 4));
  }
  /** `segment` passes within `pad` of some placed name. */
  segmentHitsBox(segment: LeaderSegment, pad: number): boolean {
    if (Number.isFinite(segment.x1 + segment.y1 + segment.x2 + segment.y2) && this.useIndex()) {
      return this.boxIndex.someSegment(segment, (other, line, padding) => segmentCrossesBox(line, other, padding), pad);
    }
    return this.boxes.some((other) => segmentCrossesBox(segment, other, pad));
  }
  /** Some placed leader passes within `pad` of `box`. */
  leaderHitsBox(box: LabelBox, pad: number): boolean {
    if (this.useIndex()) return this.leaderIndex.some(box, (line) => segmentCrossesBox(line, box, pad));
    return this.leaders.some((line) => segmentCrossesBox(line, box, pad));
  }
  /** `segment` crosses, or sits within 3 units of, some placed leader. */
  leaderCrowds(segment: LeaderSegment): boolean {
    if (Number.isFinite(segment.x1 + segment.y1 + segment.x2 + segment.y2) && this.useIndex()) {
      return this.leaderIndex.someSegment(segment, (other, line) => leadersCrowd(line, other));
    }
    return this.leaders.some((other) => leadersCrowd(segment, other));
  }
}

/**
 * Use the empty margin before hiding a short feature. Keep in-band names and
 * any reserved cutter groups; place full names in nearby rows, with leaders
 * that cross neither text nor another leader. The finite margin and search
 * preserve readable text on dense records instead of growing an unlimited map.
 */
function recoverMarginFeatureLabels(
  labels: RenderedLabel[], features: RenderedFeature[], plasmid: Plasmid,
  geo: MapGeometry, opts: Required<LayoutOptions>, enzymes: RenderedEnzymeLabel[], ascending = false,
): RenderedLabel[] {
  const maxHalf = portableMarginHalf(opts);
  const insideMargin = (box: LabelBox) => box.x >= geo.cx - maxHalf && box.x + box.w <= geo.cx + maxHalf
    && box.y >= geo.cy - maxHalf && box.y + box.h <= geo.cy + maxHalf;
  // Do not disturb a complete, already clear layout (including point marks).
  const currentBoxes = labels.map((label) => estimateLabelBox(label, opts));
  const currentLeaders = labels.map(marginLeaderSegments);
  const enzymeBoxes = enzymes.map((label) => enzymeLabelBox(label));
  const enzymeLeaders = enzymes.flatMap(marginLeaderSegments);
  if (labels.length === features.length && currentBoxes.every(insideMargin) && labels.every((label, i) =>
    label.text === features.find((feature) => feature.id === label.featureId)?.source.name
    && enzymeBoxes.every((box) => !boxesOverlapWithPadding(currentBoxes[i], box, 4))
    && enzymeLeaders.every((line) => !segmentCrossesBox(line, currentBoxes[i], 2))
    && currentLeaders[i].every((line) => currentBoxes.every((box, j) => i === j || !segmentCrossesBox(line, box, 2))
      && enzymeBoxes.every((box) => !segmentCrossesBox(line, box, 2))
      && enzymeLeaders.every((other) => !leadersCrowd(line, other))
      && currentLeaders.every((other, j) => i === j || other.every((segment) => !leadersCrowd(line, segment)))))) return labels;
  const result = labels.filter((label) => label.placement === "in-band");
  const named = new Set(result.map((label) => label.featureId));
  const obstacles = new MarginObstacles();
  for (const box of [...result.map((label) => estimateLabelBox(label, opts)), ...enzymeBoxes]) obstacles.addBox(box);
  for (const leader of enzymeLeaders) obstacles.addLeader(leader);
  const base = computeExtents(geo, labels.map((label) => estimateLabelBox(label, opts)), [], opts.squareExtents);
  const half = Math.min(maxHalf, Math.max(geo.ringOuter + 150, Math.min(650, Math.max(base.width, base.height) / 2 + 150)));
  const frame = { left: geo.cx - half, right: geo.cx + half, top: geo.cy - half, bottom: geo.cy + half };
  const missing = features.filter((feature) => !named.has(feature.id))
    .sort((a, b) => (ascending ? -1 : 1) * (featureMidpointBp(b.source, plasmid.length) - featureMidpointBp(a.source, plasmid.length)));
  // Only after trying every full name, retain an existing abbreviation when
  // the full text cannot fit. A dense map must not lose a useful short name
  // merely because its complete annotation needs more space than the margin.
  for (const abbreviated of [false, true]) {
    for (const feature of missing) {
      if (named.has(feature.id)) continue;
      const previous = labels.find((label) => label.featureId === feature.id);
      if (abbreviated && (!previous || previous.text === feature.source.name)) continue;
      const text = abbreviated ? previous!.text : feature.source.name;
      const w = Math.max(mapTextWidth(text, Math.max(12, opts.labelCharWidth * 2)), opts.featureLabelWidths?.[text] ?? 0) + 4;
      const h = opts.labelHeight;
      if (w > half) continue;
      const theta = bpToAngle(featureMidpointBp(feature.source, plasmid.length), plasmid.length, geo.rotationDeg);
      const [sx, sy] = pointOnCircle(geo.cx, geo.cy, feature.featureOuterRadius ?? geo.ringOuter, theta);
      const [rx, ry] = pointOnCircle(geo.cx, geo.cy, geo.ringOuter + 12, theta);
      const stem = { x1: sx, y1: sy, x2: rx, y2: ry };
      if (obstacles.segmentHitsBox(stem, 1) || obstacles.leaderCrowds(stem)) continue;
      // Half-row spacing lets names use both narrow gaps and aligned stacks.
      const spots = marginLabelSpotQueue(
        frame, w, h, geo, theta, rx, ry,
        geo.ringOuter + Math.min(64, Math.max(18, opts.drawingSize * 0.06)),
      );
      for (let spot = spots.next(); spot; spot = spots.next()) {
        const { box } = spot;
        if (obstacles.boxOverlaps(box) || obstacles.leaderHitsBox(box, 2)) continue;
        const ex = Math.max(box.x, Math.min(box.x + w, rx));
        const ey = Math.max(box.y, Math.min(box.y + h, ry));
        const line = { x1: rx, y1: ry, x2: ex, y2: ey };
        if (obstacles.segmentHitsBox(line, 2) || obstacles.leaderCrowds(line)) continue;
        result.push({ featureId: feature.id, text, x: box.x, y: box.y + h / 2,
          anchor: "start", baseline: "middle", placement: "external", bounds: box,
          leaderStartRadius: feature.featureOuterRadius ?? geo.ringOuter,
          leaderPathD: `M ${fmt(sx)} ${fmt(sy)} L ${fmt(rx)} ${fmt(ry)} L ${fmt(ex)} ${fmt(ey)}` });
        obstacles.addBox(box);
        obstacles.addLeader(stem);
        obstacles.addLeader(line);
        named.add(feature.id);
        break;
      }
    }
  }
  return result;
}

/** Straight/polyline leaders used by the portable map (never SVG curves). */
export function marginLeaderSegments({ leaderPathD: path }: RenderedLabel | RenderedEnzymeLabel): LeaderSegment[] {
  if (!path || /[ACQ]/i.test(path)) return [];
  const values = path.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const segments: LeaderSegment[] = [];
  for (let i = 0; i + 3 < values.length; i += 2) {
    segments.push({ x1: values[i], y1: values[i + 1], x2: values[i + 2], y2: values[i + 3] });
  }
  return segments;
}

/** Cutter labels use the same free margin without crossing the feature leaders. */
function clearMarginEnzymeLeaders(
  enzymes: RenderedEnzymeLabel[], features: RenderedLabel[], geo: MapGeometry,
  opts: Required<LayoutOptions>, fixed: LabelBox[], reserved: RenderedEnzymeLabel[] = [],
): RenderedEnzymeLabel[] {
  const boxes = [...features.map((label) => estimateLabelBox(label, opts)), ...fixed,
    ...reserved.map((label) => enzymeLabelBox(label))];
  const leaders = [...features, ...reserved].flatMap(marginLeaderSegments);
  const result: RenderedEnzymeLabel[] = [];
  const extents = computeExtents(geo, boxes, enzymes, opts.squareExtents);
  const half = Math.min(portableMarginHalf(opts), Math.max(geo.ringOuter + 150, Math.min(650, Math.max(extents.width, extents.height) / 2)));
  for (const label of enzymes) {
    const original = enzymeLabelBox(label);
    const start = marginLeaderSegments(label)[0];
    if (!start) continue;
    const theta = Math.atan2(start.y1 - geo.cy, start.x1 - geo.cx);
    const { w, h } = original;
    const spots = [{ box: original, distance: -1 }];
    for (let y = geo.cy - half; y + h <= geo.cy + half; y += 9) {
      for (let x = geo.cx - half; x + w <= geo.cx + half; x += 12) {
        const bearing = Math.atan2(y + h / 2 - geo.cy, x + w / 2 - geo.cx);
        if (Math.abs(Math.atan2(Math.sin(bearing - theta), Math.cos(bearing - theta))) > Math.PI / 3) continue;
        spots.push({ box: { x, y, w, h }, distance: (x - original.x) ** 2 + (y - original.y) ** 2 });
      }
    }
    spots.sort((a, b) => a.distance - b.distance);
    for (const { box } of spots) {
      if (box.x < geo.cx - half || box.x + box.w > geo.cx + half
        || box.y < geo.cy - half || box.y + box.h > geo.cy + half
        || !labelBoxClearsRing(box, geo, geo.ringOuter + 18)
        || boxes.some((other) => boxesOverlapWithPadding(box, other, 4))
        || leaders.some((line) => segmentCrossesBox(line, box, 2))) continue;
      const line = { x1: start.x1, y1: start.y1,
        x2: Math.max(box.x, Math.min(box.x + w, start.x1)), y2: Math.max(box.y, Math.min(box.y + h, start.y1)) };
      if (boxes.some((other) => segmentCrossesBox(line, other, 2)) || leaders.some((other) => leadersCrowd(line, other))) continue;
      boxes.push(box);
      leaders.push(line);
      result.push({ ...label, x: box.x, y: box.y + h / 2, anchor: "start", baseline: "middle",
        leaderPathD: `M ${fmt(line.x1)} ${fmt(line.y1)} L ${fmt(line.x2)} ${fmt(line.y2)}` });
      break;
    }
  }
  return result;
}

/**
 * A compact cluster can block the next name's path even with free rows beyond
 * it. Move the whole side into ordered rows before conceding any names.
 */
function stackMarginFeatureLabels(
  labels: RenderedLabel[], features: RenderedFeature[], plasmid: Plasmid,
  geo: MapGeometry, opts: Required<LayoutOptions>, enzymes: RenderedEnzymeLabel[], radialRoute = true,
): { labels: RenderedLabel[]; enzymeLabels: RenderedEnzymeLabel[] } {
  const result = labels.filter((label) => label.placement === "in-band");
  const named = new Set(result.map((label) => label.featureId));
  const boxes = result.map((label) => estimateLabelBox(label, opts));
  const leaders: LeaderSegment[] = [];
  const enzymeLabels: RenderedEnzymeLabel[] = [];
  const candidates: Array<{ feature?: RenderedFeature; enzyme?: RenderedEnzymeLabel; theta: number; x: number; y: number }> = features.filter((feature) => !named.has(feature.id)).map((feature) => {
    const theta = bpToAngle(featureMidpointBp(feature.source, plasmid.length), plasmid.length, geo.rotationDeg);
    const [x, y] = pointOnCircle(geo.cx, geo.cy, feature.featureOuterRadius ?? geo.ringOuter, theta);
    return { feature, theta, x, y };
  });
  for (const enzyme of enzymes) {
    const start = marginLeaderSegments(enzyme)[0];
    if (!start) continue;
    candidates.push({ enzyme, x: start.x1, y: start.y1, theta: Math.atan2(start.y1 - geo.cy, start.x1 - geo.cx) });
  }
  for (const side of [-1, 1]) {
    const group = candidates.filter((item) => (Math.cos(item.theta) < 0 ? -1 : 1) === side)
      // Sort on one common radius: cutter ticks start outside feature arcs,
      // and sorting their raw y would reverse adjacent anchors near 12/6 o'clock.
      .sort((a, b) => radialRoute
        ? Math.sin(a.theta) - Math.sin(b.theta) || side * (Math.cos(a.theta) - Math.cos(b.theta))
        : a.y - b.y || side * (a.x - b.x));
    const gap = opts.labelHeight + 6;
    const rowY = (item: typeof candidates[number]) => radialRoute ? geo.cy + geo.ringOuter * Math.sin(item.theta) : item.y;
    const ys = group.map(rowY);
    for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1] + gap);
    // Centre each displaced stack on its original vertical span.
    const shift = ys.length ? (ys[ys.length - 1] - rowY(group[group.length - 1])) / 2 : 0;
    // Determine row order together, then give cutter groups first claim.
    const order = group.map((_, i) => i).sort((a, b) => Number(!!group[b].enzyme) - Number(!!group[a].enzyme) || a - b);
    for (const i of order) {
      const { feature, enzyme, x, y, theta } = group[i];
      const text = feature ? feature.source.name : enzyme!.text ?? enzyme!.enzyme;
      const textWidth = Math.max(...(enzyme?.lines ?? [text]).map((line) => (enzyme ? enzymeTextWidth : mapTextWidth)(line, Math.max(12, opts.labelCharWidth * 2))));
      const w = Math.max(textWidth, opts.featureLabelWidths?.[text] ?? 0) + 4;
      const endX = geo.cx + side * (geo.ringOuter + 36);
      const endY = ys[i] - shift;
      const h = Math.max(opts.labelHeight, ENZYME_LABEL_HEIGHT * (enzyme?.lines?.length ?? 1));
      const box = { x: side < 0 ? endX - w - 4 : endX + 4, y: endY - h / 2, w, h };
      const half = portableMarginHalf(opts);
      if (box.x < geo.cx - half || box.x + box.w > geo.cx + half
        || box.y < geo.cy - half || box.y + box.h > geo.cy + half
        || w > 420 || boxes.some((other) => boxesOverlapWithPadding(box, other, 4))
        || leaders.some((line) => segmentCrossesBox(line, box, 2))) continue;
      let segment: LeaderSegment | undefined;
      let stem: LeaderSegment | undefined;
      const sweep = feature ? featureLengthBp(feature.source, plasmid.length) / plasmid.length * TAU : 0;
      for (const offset of feature ? [0, -0.2, 0.2, -0.4, 0.4] : [0]) {
        const [ax, ay] = offset === 0 ? [x, y] : pointOnCircle(geo.cx, geo.cy,
          feature?.featureOuterRadius ?? geo.ringOuter, theta + sweep * offset);
        const [rx, ry] = enzymes.length && radialRoute ? pointOnCircle(geo.cx, geo.cy, geo.ringOuter + 20, theta + sweep * offset) : [ax, ay];
        const radial = { x1: ax, y1: ay, x2: rx, y2: ry };
        const candidate = { x1: rx, y1: ry, x2: endX, y2: endY };
        if (boxes.some((other) => segmentCrossesBox(candidate, other, 2) || segmentCrossesBox(radial, other, 2))
          || leaders.some((line) => leadersCrowd(line, candidate) || leadersCrowd(line, radial))) continue;
        segment = candidate;
        stem = radial;
        break;
      }
      if (!segment) continue;
      boxes.push(box);
      leaders.push(stem!, segment);
      const path = `M ${fmt(stem!.x1)} ${fmt(stem!.y1)} L ${fmt(segment.x1)} ${fmt(segment.y1)} L ${fmt(endX)} ${fmt(endY)}`;
      if (enzyme) {
        enzymeLabels.push({ ...enzyme, x: box.x, y: endY, anchor: "start", baseline: "middle",
          leaderPathD: path });
        continue;
      }
      result.push({ featureId: feature!.id, text, x: box.x, y: endY, anchor: "start", baseline: "middle",
        placement: "external", bounds: box,
        leaderStartRadius: feature!.featureOuterRadius ?? geo.ringOuter,
        leaderPathD: path });
    }
  }
  return { labels: result, enzymeLabels };
}

/**
 * Layout size (units, the shorter axis) at or below which feature labels take
 * the compact character budget. Matches the workbench's own compact-ring
 * threshold, so the tighter budget arrives with the tighter ring.
 */
export const FEATURE_LABEL_COMPACT_MAX_LAYOUT_SIZE = 420;
/** Layout size above which the size budget lifts entirely. */
export const FEATURE_LABEL_MEDIUM_MAX_LAYOUT_SIZE = 560;
/** Character budget at or below `FEATURE_LABEL_COMPACT_MAX_LAYOUT_SIZE`. */
export const FEATURE_LABEL_COMPACT_MAX_CHARS = 10;
/** Character budget between the compact and medium thresholds. */
export const FEATURE_LABEL_MEDIUM_MAX_CHARS = 12;
/**
 * Hard floor for any size-derived budget: six readable characters plus the
 * ellipsis. Below this a label stops naming its feature and becomes noise, so
 * no future tightening of the table may cross it.
 */
export const FEATURE_LABEL_MIN_CHARS = 7;

/**
 * Size-keyed feature-label budget.
 *
 * Label text is measured in LAYOUT units (`labelCharWidth`), and every placed
 * label box enters `computeExtents`, which is made symmetric about the ring
 * centre. One long outside label therefore widens the viewBox on BOTH sides
 * and `preserveAspectRatio` shrinks the whole ring — the narrower the host, the
 * bigger the share of the frame the label margin takes (on pUC19: ~21% of the
 * box at 359 units against ~6% at 900). Capping label text at small sizes hands
 * that margin back to the ring.
 *
 * The table is stepped rather than continuous so a drifting resize cannot
 * flicker label text through a run of intermediate truncations, and it is
 * monotone in size (a bigger map never abbreviates more).
 *
 * An unmeasurable size keeps its labels intact, mirroring how the host width check treats an
 * unmeasurable host: a box we cannot measure must not be treated as narrow.
 */
export function maxLabelTextCharsForLayoutSize(layoutSize: number): number {
  if (!Number.isFinite(layoutSize) || layoutSize <= 0) return Number.POSITIVE_INFINITY;
  if (layoutSize <= FEATURE_LABEL_COMPACT_MAX_LAYOUT_SIZE) {
    return Math.max(FEATURE_LABEL_MIN_CHARS, FEATURE_LABEL_COMPACT_MAX_CHARS);
  }
  if (layoutSize <= FEATURE_LABEL_MEDIUM_MAX_LAYOUT_SIZE) {
    return Math.max(FEATURE_LABEL_MIN_CHARS, FEATURE_LABEL_MEDIUM_MAX_CHARS);
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Crowding budget: how much text the label ring can carry given how many
 * features compete for it and how far the viewport is zoomed in. The size
 * budget is applied on top as a separate minimum.
 */
function crowdingLabelTextChars(features: RenderedFeature[], scale: number): number {
  const maxNameLength = features.reduce((max, feature) => Math.max(max, feature.source.name.length), 0);
  if (maxNameLength <= 28) return Number.POSITIVE_INFINITY;
  if (scale >= 4) return 42;
  if (scale >= 2) return features.length > 28 ? 34 : 38;
  if (features.length > 24) return 24;
  return 30;
}

/**
 * Effective character budget for one feature label: the tighter of the
 * crowding budget and the layout-size budget.
 */
export function maxLabelTextChars(
  features: RenderedFeature[],
  scale: number,
  layoutSize: number,
): number {
  return Math.min(
    crowdingLabelTextChars(features, scale),
    maxLabelTextCharsForLayoutSize(layoutSize),
  );
}

/**
 * Trim a label to its budget with a trailing ellipsis. Only the DRAWN text is
 * shortened: `renderLabels` reads the untouched `feature.source.name` for
 * `data-full-label`/`aria-label`, and exports read the same source, so hover
 * cards, accessibility and exported SVG keep the real name.
 */
function abbreviateLabelText(text: string, maxChars: number): string {
  return Number.isFinite(maxChars) ? fitMapText(text, maxChars * 12, 12, false, maxChars) : text;
}

/**
 * Label de-crowding via **angular fanning**.
 *
 * The naive approach — just push labels radially outward when they overlap —
 * produces a vertical column at the top of the circle for densely-packed
 * feature clusters because each pushed label still sits at the same angle as
 * its neighbors. Fanning sidesteps this by moving labels ANGULARLY along the
 * label ring, with leader lines connecting each label back to its feature.
 *
 * Algorithm:
 *   1. Place each label at its feature's midpoint angle on `labelBaseRadius`.
 *   2. Sort by angle.
 *   3. Forward pass (walk circle clockwise): if two consecutive labels are
 *      angularly closer than `minGap`, push the later label clockwise.
 *   4. Backward pass (walk counter-clockwise): repeat, pushing the earlier
 *      label counter-clockwise. Together these average out drift.
 *   5. Forward pass again, cap total iterations.
 *   6. If any label has drifted more than a small threshold from its original
 *      angle, AND its box still collides with a neighbor at the label ring,
 *      push it radially out by one ring and re-run. (Escape valve for very
 *      dense plasmids.)
 *   7. Every label that drifted gets a leader line from feature → label.
 */
/**
 * Build initial feature label entries for complete-frame circular maps without
 * running the external cascade or force-directed solver. `placeEligibleLabelsInBand`
 * consumes only each feature's id, text budget, and arc outer radius, and
 * `placeCompleteCircularLabels` lays out all remaining external names.
 */
function buildCompleteFrameInitialLabels(
  features: RenderedFeature[],
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  if (features.length === 0) return [];
  const scale = clampScale((opts.viewport ?? DEFAULT_VIEWPORT).scale);
  const crowdingLimit = crowdingLabelTextChars(features, scale);
  const sizeLimit = maxLabelTextCharsForLayoutSize(Math.min(opts.width, opts.height));
  return features.map((f) => {
    const midBp = featureMidpointBp(f.source, plasmid.length);
    const thetaMid = bpToAngle(midBp, plasmid.length, geo.rotationDeg);
    const { anchor, baseline } = anchorForAngle(thetaMid);
    const [x, y] = pointOnCircle(geo.cx, geo.cy, geo.labelBaseRadius, thetaMid);
    const longNameLimit = f.source.name.length > 40 ? 22 : Number.POSITIVE_INFINITY;
    const crowdedText = abbreviateLabelText(f.source.name, Math.min(crowdingLimit, longNameLimit));
    const text = inBandLabelMetrics(f, plasmid, geo, opts, crowdedText).fits
      ? crowdedText
      : abbreviateLabelText(crowdedText, sizeLimit);
    return {
      featureId: f.id,
      text,
      x,
      y,
      anchor,
      baseline,
      leaderPathD: null,
      leaderStartRadius: f.featureOuterRadius ?? geo.ringOuter,
    };
  });
}

function computeLabels(
  features: RenderedFeature[],
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): RenderedLabel[] {
  if (features.length === 0) return [];

  const scale = clampScale((opts.viewport ?? DEFAULT_VIEWPORT).scale);
  // Two budgets: the crowding budget applies to every label, while the size
  // budget applies only to labels that sit OUTSIDE the ring, because those
  // boxes enter `computeExtents` and buy their text a viewBox margin at the
  // ring's expense. A name that fits inside its own feature band is drawn on
  // an arc within the ring and costs the frame nothing, so it keeps its full
  // text. The shorter axis drives the size budget: the ring is sized from
  // `Math.min(width, height)`, so that is the axis labels compete against.
  const crowdingLimit = crowdingLabelTextChars(features, scale);
  const sizeLimit = maxLabelTextCharsForLayoutSize(Math.min(opts.width, opts.height));

  // Pass A — initial placement.
  const working: WorkingLabel[] = features.map((f) => {
    const midBp = featureMidpointBp(f.source, plasmid.length);
    const thetaMid = bpToAngle(midBp, plasmid.length, geo.rotationDeg);
    const { anchor, baseline } = anchorForAngle(thetaMid);
    // A long primer instruction can satisfy its own arc-width check while
    // spanning neighboring feature lanes. Keep the full name on the SVG
    // accessible label and hover card; bound only the painted glyph run.
    const longNameLimit = f.source.name.length > 40 ? 22 : Number.POSITIVE_INFINITY;
    const crowdedText = abbreviateLabelText(f.source.name, Math.min(crowdingLimit, longNameLimit));
    const text = inBandLabelMetrics(f, plasmid, geo, opts, crowdedText).fits
      ? crowdedText
      : abbreviateLabelText(crowdedText, sizeLimit);
    const width = mapTextWidth(text, opts.labelCharWidth * 2) + 4;
    const height = opts.labelHeight;
    return {
      feature: f,
      text,
      thetaMid,
      originalTheta: thetaMid,
      radius: geo.labelBaseRadius,
      anchor,
      baseline,
      width,
      height,
      locked: false,
    };
  });

  // Pass A.5 — detect dense clusters and pre-stagger labels across two radii.
  // A "dense cluster" is any run of 3+ labels whose combined natural angular
  // width exceeds the angular space they actually occupy. For each such cluster,
  // we alternate inner/outer ring assignments, halving the angular budget per ring.
  staggerDenseClusters(working, geo, opts);

  // Pass B — angular fan-out (operates per-ring implicitly since the
  // angular-width estimate uses each label's radius).
  fanOutAngular(working, geo, opts);

  // Pass C — residual radial push for labels whose boxes still collide after fanning
  // (happens on ultra-dense clusters where angular fan-out can't fully resolve).
  resolveResidualCollisions(working, geo, opts);

  // Pass D — finalize anchor/baseline from the FINAL angle (since fan-out may
  // have moved a label across the top/bottom boundary), emit RenderedLabel.
  return working.map((wl) => {
    const { anchor, baseline } = anchorForAngle(wl.thetaMid);
    wl.anchor = anchor;
    wl.baseline = baseline;

    const [x, y] = pointOnCircle(geo.cx, geo.cy, wl.radius, wl.thetaMid);

    // Leader is needed if the label drifted angularly OR radially from its
    // original feature-midpoint position.
    const angularDrift = angularDistance(wl.thetaMid, wl.originalTheta);
    const radialDrift = wl.radius - geo.labelBaseRadius;
    const needsLeader = angularDrift > 0.005 || radialDrift > 0.5;

    // Locked labels (cascaded dense-cluster stagger) get a simple straight
    // line — no Bezier curve — because they sit directly above their feature.
    // Drifted labels get a smooth curve.
    const leaderPathD = needsLeader
      ? wl.locked
        ? buildStraightLeader(geo, wl.originalTheta, wl.feature.featureOuterRadius ?? geo.ringOuter, x, y, anchor)
        : buildLeader(geo, wl.originalTheta, wl.feature.featureOuterRadius ?? geo.ringOuter, wl.radius, x, y, anchor, wl.width)
      : null;

    return {
      featureId: wl.feature.id,
      text: wl.text,
      x,
      y,
      anchor,
      baseline,
      leaderPathD,
      leaderStartRadius: wl.feature.featureOuterRadius ?? geo.ringOuter,
    };
  });
}

/**
 * Detect dense label clusters and assign them cascading radii across
 * dedicated rings so many nearby labels stay separated.
 *
 * For each run of N+ labels within a 40° window whose combined angular width
 * would exceed the available space, we cascade them across up to 4 rings:
 *   label 0 → ring 0 (baseline)
 *   label 1 → ring 1 (+ step)
 *   label 2 → ring 2 (+ 2·step)
 *   label 3 → ring 3 (+ 3·step)
 *   label 4 → ring 0 (wraps)
 *
 * This keeps each label near its own feature's angle (less drift) while
 * resolving overlap via radius diversity. Leader lines then become short,
 * mostly-radial curves that read clearly.
 */
function staggerDenseClusters(
  working: WorkingLabel[],
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): void {
  const n = working.length;
  if (n < 3) return;

  const sorted = working
    .map((wl, idx) => ({ wl, idx }))
    .sort((a, b) => normalizeAngle(a.wl.thetaMid) - normalizeAngle(b.wl.thetaMid));

  const step = opts.labelPushStep;
  // Cascade over 4 distinct rings (0, 1, 2, 3).
  const NUM_RINGS = 4;

  // A tighter density window so we only stagger truly-dense clusters.
  const DENSITY_WINDOW = Math.PI / 4.5; // ~40°
  const MIN_DENSE_LABELS = 3;

  let i = 0;
  while (i < sorted.length) {
    let j = i;
    const startAngle = normalizeAngle(sorted[i].wl.thetaMid);
    while (j < sorted.length) {
      let a = normalizeAngle(sorted[j].wl.thetaMid) - startAngle;
      if (a < 0) a += TAU;
      if (a > DENSITY_WINDOW) break;
      j++;
    }

    const runLength = j - i;
    if (runLength >= MIN_DENSE_LABELS) {
      // Measure how much angular space the labels want vs. how much they have.
      let needed = 0;
      for (let k = i; k < j; k++) needed += angularWidthFor(sorted[k].wl);

      // Only cascade if the cluster is genuinely too tight for a single ring.
      if (needed > DENSITY_WINDOW * 0.85) {
        // Interleave ring indexes so consecutive labels are never on adjacent
        // rings (reduces visual stacking of similar-width labels). For 4
        // rings, the interleave order is [0, 2, 1, 3].
        const interleave = [0, 2, 1, 3];
        for (let k = i; k < j; k++) {
          const ringIdx = interleave[(k - i) % NUM_RINGS];
          sorted[k].wl.radius = geo.labelBaseRadius + ringIdx * step;
          sorted[k].wl.locked = true;
          // For cluster labels, force text-anchor to START if the feature is
          // in the right half of the cluster (angle > cluster center) and END
          // if left half. This makes labels extend OUTWARD from the cluster
          // center horizontally, avoiding the "stacked centered text" clutter.
          // Computed below after the whole cluster is classified.
        }
        // Compute cluster center angle and reassign anchors to extend outward.
        const centerAngle =
          (normalizeAngle(sorted[i].wl.thetaMid) +
            normalizeAngle(sorted[j - 1].wl.thetaMid)) /
          2;
        for (let k = i; k < j; k++) {
          const a = normalizeAngle(sorted[k].wl.thetaMid);
          // If label angle is clockwise of cluster center (right side), anchor=start
          // (text extends rightward). Otherwise anchor=end.
          if (a > centerAngle) {
            sorted[k].wl.anchor = "start";
          } else {
            sorted[k].wl.anchor = "end";
          }
          sorted[k].wl.baseline = "middle";
        }
      }
    }

    i = j > i ? j : i + 1;
  }
}

/**
 * Shortest angular distance between two angles (always in [0, π]).
 */
function angularDistance(a: number, b: number): number {
  const diff = normalizeAngle(a - b);
  return Math.min(diff, TAU - diff);
}

/**
 * Compute the angular width a label needs at its current radius.
 *
 * For side labels (left/right half), the width dimension dominates.
 * For top/bottom labels, the height dimension dominates. We pick the
 * "perpendicular-to-radial" dimension based on the label's current angle.
 */
function angularWidthFor(wl: WorkingLabel): number {
  const norm = ((wl.thetaMid + HALF_PI) % TAU + TAU) % TAU;
  // At top (0) and bottom (π), labels extend horizontally — width is tangent.
  // At left (3π/2) and right (π/2), labels extend horizontally — width is radial.
  const topness = Math.min(Math.abs(norm), Math.abs(norm - TAU));
  const bottomness = Math.abs(norm - Math.PI);
  const isTopOrBottom = Math.min(topness, bottomness) < Math.PI / 3;
  const dim = isTopOrBottom ? wl.width : wl.height;
  // Small padding between labels (4 px gap projected to angle at current radius).
  return (dim + 4) / Math.max(wl.radius, 1);
}

/**
 * Push labels apart angularly. Implements a conservative two-pass forward +
 * backward sweep. Labels that would otherwise collide slide along the label
 * ring away from each other.
 *
 * Labels marked `locked` (by staggerDenseClusters) are skipped entirely so
 * their leader lines stay as short straight radial segments rather than
 * curving across other labels.
 */
function fanOutAngular(
  working: WorkingLabel[],
  _geo: MapGeometry,
  _opts: Required<LayoutOptions>,
): void {
  const n = working.length;
  if (n < 2) return;

  // Sort by current angle (stable indices via a helper list).
  const sortByAngle = () =>
    working
      .map((wl, idx) => ({ wl, idx }))
      .sort((a, b) => normalizeAngle(a.wl.thetaMid) - normalizeAngle(b.wl.thetaMid));

  // Allow two full passes — forward then backward — which tends to average the drift.
  for (let pass = 0; pass < 3; pass++) {
    const sorted = sortByAngle();

    // Forward pass: push later labels clockwise.
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1].wl;
      const cur = sorted[i].wl;
      if (cur.locked) continue;
      const minGap = (angularWidthFor(prev) + angularWidthFor(cur)) / 2;
      const prevA = normalizeAngle(prev.thetaMid);
      const curA = normalizeAngle(cur.thetaMid);
      let gap = curA - prevA;
      if (gap < 0) gap += TAU;
      if (gap < minGap) {
        cur.thetaMid += minGap - gap;
      }
    }

    // Backward pass: push earlier labels counter-clockwise.
    const sortedBwd = sortByAngle();
    for (let i = sortedBwd.length - 2; i >= 0; i--) {
      const next = sortedBwd[i + 1].wl;
      const cur = sortedBwd[i].wl;
      if (cur.locked) continue;
      const minGap = (angularWidthFor(cur) + angularWidthFor(next)) / 2;
      const nextA = normalizeAngle(next.thetaMid);
      const curA = normalizeAngle(cur.thetaMid);
      let gap = nextA - curA;
      if (gap < 0) gap += TAU;
      if (gap < minGap) {
        cur.thetaMid -= minGap - gap;
      }
    }
  }
}

/**
 * If the angular fan-out couldn't fully resolve overlaps (typically when
 * label bounding boxes still overlap because the labels are nearly tangent),
 * push the offender radially outward and recompute.
 */
function resolveResidualCollisions(
  working: WorkingLabel[],
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): void {
  const sorted = working
    .map((wl, idx) => ({ wl, idx }))
    .sort((a, b) => normalizeAngle(a.wl.thetaMid) - normalizeAngle(b.wl.thetaMid));

  const boxes = sorted.map((s) => computeLabelBox(s.wl, geo));

  for (let i = 0; i < sorted.length; i++) {
    // Locked labels (cascaded by stagger) keep their assigned radius.
    if (sorted[i].wl.locked) continue;
    for (let j = 0; j < sorted.length; j++) {
      if (i === j) continue;
      let rings = 0;
      while (
        rings < opts.labelMaxRings &&
        boxesOverlap(boxes[i], boxes[j])
      ) {
        sorted[i].wl.radius += opts.labelPushStep;
        boxes[i] = computeLabelBox(sorted[i].wl, geo);
        rings++;
      }
    }
  }
}

function normalizeAngle(theta: number): number {
  return ((theta % TAU) + TAU) % TAU;
}

/**
 * Straight radial leader line for locked (cascaded) cluster labels.
 * Goes from the feature's outer ring point to a nudged label anchor with
 * no curves — since locked labels sit at their feature's exact angle, this
 * is always a short non-crossing line.
 */
function buildStraightLeader(
  geo: MapGeometry,
  thetaMid: number,
  startRadius: number,
  labelX: number,
  labelY: number,
  anchor: Anchor,
): string {
  const [startX, startY] = pointOnCircle(
    geo.cx,
    geo.cy,
    startRadius,
    thetaMid,
  );
  let endX = labelX;
  let endY = labelY;
  if (anchor === "start") endX = labelX - 3;
  else if (anchor === "end") endX = labelX + 3;
  return `M ${fmt(startX)} ${fmt(startY)} L ${fmt(endX)} ${fmt(endY)}`;
}

/**
 * Straight leader line from a feature's arc midpoint to the label anchor.
 * Crowded circular maps already solve label positions; keeping connectors
 * straight avoids parabolic swoops that can imply a second feature relationship.
 */
function buildLeader(
  geo: MapGeometry,
  thetaMid: number,
  startRadius: number,
  _labelRadius: number,
  labelX: number,
  labelY: number,
  anchor: Anchor,
  _width: number,
): string {
  const [startX, startY] = pointOnCircle(
    geo.cx,
    geo.cy,
    startRadius,
    thetaMid,
  );

  let endX = labelX;
  let endY = labelY;
  if (anchor === "start") endX = labelX - 3;
  else if (anchor === "end") endX = labelX + 3;

  return `M ${fmt(startX)} ${fmt(startY)} L ${fmt(endX)} ${fmt(endY)}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Force-directed label solver (pass E)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Thin wrapper that runs the cascade/fan-out label placement and then
 * optionally applies the force-directed solver pass.
 *
 * Returns both the final `RenderedLabel[]` (unchanged contract with render.ts)
 * and an optional `LabelSolverMeta` diagnostic object.
 *
 * Two performance optimizations are applied before running the solver:
 *
 * 1. LRU-16 memoization: results are cached by (featureCountHash,
 *    viewportScaleBucket). Pan/zoom events that stay in the same log2 bucket
 *    reuse the cached layout without re-solving.
 *
 * 2. Feature-count cap: when features.length > FORCE_SOLVER_FEATURE_CAP (30),
 *    the expensive force-directed pass is skipped entirely. The cascade output
 *    is used directly, keeping pan/zoom responsive for dense plasmids.
 */
function computeLabelsWithSolver(
  features: RenderedFeature[],
  plasmid: Plasmid,
  geo: MapGeometry,
  opts: Required<LayoutOptions>,
): { labels: RenderedLabel[]; labelSolverMeta: LabelSolverMeta | undefined } {
  const scale = clampScale((opts.viewport ?? DEFAULT_VIEWPORT).scale);
  const cacheKey = labelSolverCacheKey(features, scale, geo, opts);
  const cached = getLabelSolverCache(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  // Run the existing cascade/fan-out pipeline first.
  const cascadeLabels = computeLabels(features, plasmid, geo, opts);

  const useFD = opts.useForceDirectedLabels;

  // If explicitly disabled, return cascade result unchanged.
  if (useFD === false) {
    const result = { labels: cascadeLabels, labelSolverMeta: undefined };
    setLabelSolverCache(cacheKey, result);
    return result;
  }

  // Feature-count cap: skip the force-directed solver for dense plasmids.
  // The cascade layout is returned as-is; leader lines are already drawn by
  // the cascade pass so the map is still readable.
  if (features.length > FORCE_SOLVER_FEATURE_CAP) {
    const result = { labels: cascadeLabels, labelSolverMeta: undefined };
    setLabelSolverCache(cacheKey, result);
    return result;
  }

  // Count residual bounding-box overlaps after the cascade.
  const cascadeBoxes = cascadeLabels.map((l) => estimateLabelBox(l, opts));
  const initialOverlapPairs = countOverlapPairs(cascadeBoxes);

  // In 'auto' mode, skip the solver if the cascade already achieved zero overlaps.
  if (useFD === "auto" && initialOverlapPairs === 0) {
    const result = { labels: cascadeLabels, labelSolverMeta: undefined };
    setLabelSolverCache(cacheKey, result);
    return result;
  }

  // Run the force-directed solver.
  const solverOpts = opts.labelSolver ?? {};
  const { finalLabels, meta } = runForceDirectedSolver(
    cascadeLabels,
    geo,
    opts,
    solverOpts,
    initialOverlapPairs,
  );

  const result = { labels: finalLabels, labelSolverMeta: meta };
  setLabelSolverCache(cacheKey, result);
  return result;
}

/**
 * Count the number of overlapping pairs among a set of bounding boxes.
 * Returns 0 if all boxes are non-overlapping.
 */
function countOverlapPairs(boxes: LabelBox[]): number {
  let count = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (boxesOverlap(boxes[i], boxes[j])) count++;
    }
  }
  return count;
}

/**
 * Particle state for one label inside the force-directed solver.
 * We work in (x, y) SVG user-unit space directly.
 */
interface FDParticle {
  /** Current SVG position (anchor point, same convention as RenderedLabel.x/y). */
  x: number;
  y: number;
  /** "Home" position — the cascade output. Anchor spring pulls toward this. */
  homeX: number;
  homeY: number;
  /** Bounding box width (for repulsion calculation). */
  width: number;
  /** Bounding box height. */
  height: number;
  /** Index into the cascadeLabels array so we can write results back. */
  idx: number;
  /** The text-anchor value (unchanged by the solver). */
  anchor: "start" | "middle" | "end";
  /** The dominant-baseline value — used to compute the correct bounding box. */
  baseline: "auto" | "middle" | "hanging";
}

/**
 * Build the bounding box top-left corner (bx, by) from a particle's anchor
 * position (x, y). Mirrors `estimateLabelBox` / `computeLabelBox` logic exactly.
 */
/**
 * Run the force-directed solver on the output of the cascade pass.
 *
 * The solver operates purely in Cartesian (x, y) space. Each label is treated
 * as a rectangular particle. Three forces act each iteration:
 *
 *   1. Overlap repulsion: pairs whose bounding boxes intersect are pushed apart
 *      along the vector connecting their centres, proportional to the overlap.
 *   2. Anchor spring: each label is pulled back toward its cascade home position
 *      with a weak spring (prevents unbounded drift).
 *   3. Outward bias: a small constant force pushes each label radially outward
 *      from the map centre (prevents inward collapse).
 *
 * After settling, a minimum-radius constraint bounces labels that drifted
 * inside the feature ring back to the ring edge.
 *
 * Leader lines are rebuilt for every label after the final positions are set.
 */
function runForceDirectedSolver(
  cascadeLabels: RenderedLabel[],
  geo: MapGeometry,
  layoutOpts: Required<LayoutOptions>,
  solverOpts: LabelSolverOptions,
  initialOverlapPairs: number,
): { finalLabels: RenderedLabel[]; meta: LabelSolverMeta } {
  const baseIterations = solverOpts.iterations ?? 120;
  const anchorSpringK = solverOpts.anchorSpringK ?? 0.08;
  const repulsionStrength = solverOpts.repulsionStrength ?? 1.2;
  const outwardBias = solverOpts.outwardBias ?? 0.04;
  const convergenceThreshold = solverOpts.convergenceThreshold ?? 0.5;

  // Auto-shorten iterations for very large plasmids to keep solver wall-time
  // bounded. The grid broad-phase below makes each iteration roughly O(N)
  // instead of O(N²), but we also cap the iteration count so a 2000-label
  // map can't exceed a single ~100ms budget. The convergence early-exit
  // (below) still wins out when motion settles, so simple maps aren't
  // penalised.
  const N = cascadeLabels.length;
  let iterations = baseIterations;
  if (N > 200) {
    // Scale: at N=200 keep full iterations, at N=1000 drop to ~60% of baseline,
    // at N=2000+ cap to ~40%. Floor at 40 iters so we still converge.
    const scale = Math.min(1, 200 / Math.max(1, N - 100));
    iterations = Math.max(40, Math.round(baseIterations * (0.4 + 0.6 * scale)));
  }

  // minRadius: labels must stay outside the feature ring + label gap.
  const minRadius = geo.ringOuter + layoutOpts.labelGap * 0.6;

  const { cx, cy } = geo;

  // Build particles from cascade output.
  const particles: FDParticle[] = cascadeLabels.map((l, idx) => {
    const w = mapTextWidth(l.text, layoutOpts.labelCharWidth * 2) + 4;
    const h = layoutOpts.labelHeight;
    return {
      x: l.x,
      y: l.y,
      homeX: l.x,
      homeY: l.y,
      width: w,
      height: h,
      idx,
      anchor: l.anchor,
      baseline: l.baseline,
    };
  });

  let finalMovement = 0;
  let itersRun = 0;

  // Damping factor: starts at 1.0 and decays toward 0.2 over the full run.
  // This prevents oscillation late in the simulation and ensures convergence.
  const dampingStart = 1.0;
  const dampingEnd = 0.15;

  // ── Spatial-grid setup (broad-phase for repulsion pairs) ────────────────
  // Above this label count, the O(N²) inner pair scan dominates wall-time.
  // We bucket label centers into a uniform grid so the inner loop only
  // visits the 3×3 neighbourhood of each cell. Cell size must be ≥ the
  // largest label box so any overlapping pair lands in adjacent cells.
  const USE_GRID = particles.length > 50;
  let maxLabelDim = 0;
  if (USE_GRID) {
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (p.width > maxLabelDim) maxLabelDim = p.width;
      if (p.height > maxLabelDim) maxLabelDim = p.height;
    }
  }
  // Add ~25% margin so labels jiggling between iterations don't pop in/out of
  // the neighbourhood. Floor at 24 to keep cell counts sane on tiny widths.
  const cellSize = Math.max(24, maxLabelDim * 1.25);
  const GRID_CELL_OFFSET = 131072;
  const GRID_CELL_STRIDE = 262144;
  // Reusable scratch buffers: allocated once and cleared (not reallocated)
  // each iteration to avoid O(iterations) GC churn from fresh Map + arrays.
  const particleCount = particles.length;
  const fx = new Float64Array(particleCount);
  const fy = new Float64Array(particleCount);
  const boxXs = new Float64Array(particleCount);
  const boxYs = new Float64Array(particleCount);
  const boxWs = new Float64Array(particleCount);
  const boxHs = new Float64Array(particleCount);
  const offXs = new Float64Array(particleCount);
  const offYs = new Float64Array(particleCount);
  for (let i = 0; i < particleCount; i++) {
    const p = particles[i];
    boxWs[i] = p.width;
    boxHs[i] = p.height;
    offXs[i] = p.anchor === "middle" ? -p.width / 2 : p.anchor === "end" ? -p.width : 0;
    offYs[i] = p.baseline === "middle" ? -p.height / 2 : p.baseline === "auto" ? -p.height : 0;
  }
  const grid: Map<number, number[]> | null = USE_GRID ? new Map() : null;
  const cellXs = USE_GRID ? new Int32Array(particleCount) : null;
  const cellYs = USE_GRID ? new Int32Array(particleCount) : null;

  for (let iter = 0; iter < iterations; iter++) {
    itersRun++;
    const t = iter / Math.max(1, iterations - 1);
    const damping = dampingStart + t * (dampingEnd - dampingStart);

    fx.fill(0);
    fy.fill(0);

    // Precompute every particle's axis-aligned box once per iteration.
    for (let i = 0; i < particleCount; i++) {
      const pi = particles[i];
      boxXs[i] = pi.x + offXs[i];
      boxYs[i] = pi.y + offYs[i];
    }

    // ── Force 1: label-label repulsion ──────────────────────────────────────
    if (USE_GRID && grid && cellXs && cellYs) {
      // Empty existing buckets (keep their arrays alive) and bin
      // labels by center-cell. Drop empty cells so the Map doesn't grow
      // unboundedly as labels drift between regions over many iterations.
      for (const [key, bucket] of grid) {
        if (bucket.length > 0) bucket.length = 0;
        else grid.delete(key);
      }
      for (let i = 0; i < particleCount; i++) {
        const ccx = Math.floor((boxXs[i] + boxWs[i] / 2) / cellSize);
        const ccy = Math.floor((boxYs[i] + boxHs[i] / 2) / cellSize);
        cellXs[i] = ccx;
        cellYs[i] = ccy;
        const key = (ccx + GRID_CELL_OFFSET) * GRID_CELL_STRIDE + (ccy + GRID_CELL_OFFSET);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }

      // Pair-wise scan over 3×3 neighbourhood. The `j > i` filter
      // ensures each unordered pair is visited exactly once even when both
      // endpoints share the 3×3 window (proof: for pair (a,b) with a<b,
      // scanning i=a finds b once and processes it; scanning i=b finds j=a
      // but the j<=i guard skips). Since cellSize ≥ max label dim × 1.25,
      // any two overlapping boxes lie in cells within ±1 of each other — so
      // no overlapping pair is missed.
      for (let i = 0; i < particleCount; i++) {
        const pi = particles[i];
        const bix = boxXs[i];
        const biy = boxYs[i];
        const biw = boxWs[i];
        const bih = boxHs[i];
        const ccx = cellXs[i];
        const ccy = cellYs[i];
        for (let dxCell = -1; dxCell <= 1; dxCell++) {
          const rowKey = (ccx + dxCell + GRID_CELL_OFFSET) * GRID_CELL_STRIDE;
          for (let dyCell = -1; dyCell <= 1; dyCell++) {
            const bucket = grid.get(rowKey + (ccy + dyCell + GRID_CELL_OFFSET));
            if (!bucket) continue;
            for (let bi2 = 0; bi2 < bucket.length; bi2++) {
              const j = bucket[bi2];
              if (j <= i) continue;
              const pj = particles[j];
              const bjx = boxXs[j];
              const bjy = boxYs[j];
              const bjw = boxWs[j];
              const bjh = boxHs[j];
              // AABB overlap test (inlined for hot loop — equivalent to
              // boxesOverlap but avoids the object-property reads).
              if (bix + biw <= bjx) continue;
              if (bjx + bjw <= bix) continue;
              if (biy + bih <= bjy) continue;
              if (bjy + bjh <= biy) continue;

              const dx = pi.x - pj.x;
              const dy = pi.y - pj.y;
              const dist = Math.sqrt(dx * dx + dy * dy);

              const overlapX = Math.max(
                0,
                (biw + bjw) / 2 - Math.abs(bix + biw / 2 - (bjx + bjw / 2)),
              );
              const overlapY = Math.max(
                0,
                (bih + bjh) / 2 - Math.abs(biy + bih / 2 - (bjy + bjh / 2)),
              );
              const overlap = overlapX + overlapY;

              let nx: number;
              let ny: number;
              if (dist < 1e-6) {
                const angle = (i / particleCount) * Math.PI * 2;
                nx = Math.cos(angle);
                ny = Math.sin(angle);
              } else {
                nx = dx / dist;
                ny = dy / dist;
              }

              const force = overlap * repulsionStrength;
              fx[i] += nx * force;
              fy[i] += ny * force;
              fx[j] -= nx * force;
              fy[j] -= ny * force;
            }
          }
        }
      }
    } else {
      // Dense O(N²) path for small N using precomputed per-iteration boxes.
      for (let i = 0; i < particleCount; i++) {
        const pi = particles[i];
        const bix = boxXs[i];
        const biy = boxYs[i];
        const biw = boxWs[i];
        const bih = boxHs[i];
        const biRight = bix + biw;
        const biBottom = biy + bih;
        const biMidX = bix + biw / 2;
        const biMidY = biy + bih / 2;

        for (let j = i + 1; j < particleCount; j++) {
          const bjx = boxXs[j];
          const bjw = boxWs[j];
          if (biRight <= bjx) continue;
          if (bjx + bjw <= bix) continue;
          const bjy = boxYs[j];
          const bjh = boxHs[j];
          if (biBottom <= bjy) continue;
          if (bjy + bjh <= biy) continue;

          const pj = particles[j];
          // Vector from j to i (push i away from j).
          const dx = pi.x - pj.x;
          const dy = pi.y - pj.y;
          const dist = Math.sqrt(dx * dx + dy * dy);

          // Overlap magnitude: use the smaller of x-overlap and y-overlap as
          // the minimum axis to resolve along, plus a bonus for the other axis
          // so strongly-overlapping boxes are pushed further apart.
          const overlapX = Math.max(
            0,
            (biw + bjw) / 2 - Math.abs(biMidX - (bjx + bjw / 2)),
          );
          const overlapY = Math.max(
            0,
            (bih + bjh) / 2 - Math.abs(biMidY - (bjy + bjh / 2)),
          );
          const overlap = overlapX + overlapY;

          let nx: number;
          let ny: number;
          if (dist < 1e-6) {
            // Degenerate: labels on top of each other — push in a deterministic direction.
            const angle = (i / particleCount) * Math.PI * 2;
            nx = Math.cos(angle);
            ny = Math.sin(angle);
          } else {
            nx = dx / dist;
            ny = dy / dist;
          }

          const force = overlap * repulsionStrength;
          fx[i] += nx * force;
          fy[i] += ny * force;
          fx[j] -= nx * force;
          fy[j] -= ny * force;
        }
      }
    }

    // ── Force 2: anchor spring ───────────────────────────────────────────────
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      fx[i] += (p.homeX - p.x) * anchorSpringK;
      fy[i] += (p.homeY - p.y) * anchorSpringK;
    }

    // ── Force 3: outward bias ────────────────────────────────────────────────
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      const dx = p.x - cx;
      const dy = p.y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > 1e-6) {
        fx[i] += (dx / dist) * outwardBias;
        fy[i] += (dy / dist) * outwardBias;
      }
    }

    // ── Integrate ────────────────────────────────────────────────────────────
    let totalMovement = 0;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.x += fx[i] * damping;
      p.y += fy[i] * damping;

      // Sanitize: guard against NaN / Infinity that can arise from pathological inputs.
      if (!Number.isFinite(p.x)) p.x = p.homeX;
      if (!Number.isFinite(p.y)) p.y = p.homeY;

      // ── Minimum radius constraint ────────────────────────────────────────
      const rdx = p.x - cx;
      const rdy = p.y - cy;
      const r = Math.sqrt(rdx * rdx + rdy * rdy);
      if (r < minRadius && r > 1e-6) {
        p.x = cx + (rdx / r) * minRadius;
        p.y = cy + (rdy / r) * minRadius;
      }

      totalMovement += Math.sqrt(fx[i] * fx[i] + fy[i] * fy[i]);
    }

    finalMovement = totalMovement;

    if (totalMovement < convergenceThreshold) break;
  }

  // ── Rebuild RenderedLabel list ──────────────────────────────────────────
  const finalLabels: RenderedLabel[] = cascadeLabels.map((orig, idx) => {
    const p = particles[idx];

    // Re-derive anchor and baseline from the new (x, y) position so text
    // reads correctly after force-induced drift.
    const theta = Math.atan2(p.y - cy, p.x - cx);
    const { anchor, baseline } = anchorForAngle(theta);

    // Rebuild leader line: start at the feature arc edge at the *original*
    // feature midpoint angle, end at the new label position.
    // We detect whether the label has drifted enough to need a leader.
    const angDrift = Math.abs(
      Math.min(
        Math.abs(normalizeAngle(theta) - normalizeAngle(Math.atan2(p.homeY - cy, p.homeX - cx))),
        TAU - Math.abs(normalizeAngle(theta) - normalizeAngle(Math.atan2(p.homeY - cy, p.homeX - cx))),
      ),
    );
    const radDrift = Math.sqrt((p.x - p.homeX) ** 2 + (p.y - p.homeY) ** 2);

    // If the label has moved significantly, or if the cascade already had a
    // leader (non-null leaderPathD), rebuild the leader from the original
    // feature midpoint to the new position.
    let leaderPathD: string | null = orig.leaderPathD;
    const needsLeader = radDrift > 1.5 || angDrift > 0.01 || orig.leaderPathD !== null;
    if (needsLeader) {
      // We need the original feature-midpoint angle to draw the leader start.
      // That angle is recoverable from the original home position.
      const origTheta = Math.atan2(p.homeY - cy, p.homeX - cx);
      const labelRadius = Math.sqrt((p.x - cx) ** 2 + (p.y - cy) ** 2);
      leaderPathD = buildLeader(
        geo,
        origTheta,
        orig.leaderStartRadius ?? geo.ringOuter,
        labelRadius,
        p.x,
        p.y,
        anchor,
        p.width,
      );
    }

    return {
      featureId: orig.featureId,
      text: orig.text,
      x: p.x,
      y: p.y,
      anchor,
      baseline,
      leaderPathD,
      leaderStartRadius: orig.leaderStartRadius,
    };
  });

  // Count overlaps on the labels we actually return. The solver particles keep
  // their cascade anchors while the final labels re-derive anchors by position.
  const finalOverlapPairs = countOverlapPairs(finalLabels.map((l) => estimateLabelBox(l, layoutOpts)));

  const meta: LabelSolverMeta = {
    ran: true,
    iterations: itersRun,
    finalMovement,
    initialOverlapPairs,
    finalOverlapPairs,
  };

  return { finalLabels, meta };
}

// ────────────────────────────────────────────────────────────────────────────
// Center label
// ────────────────────────────────────────────────────────────────────────────

function computeCenter(plasmid: Plasmid, geo: MapGeometry): RenderedCenter {
  return {
    name: plasmid.name,
    lengthText: `${plasmid.length.toLocaleString()} bp`,
    topologyText: plasmid.topology,
    cx: geo.cx,
    cy: geo.cy,
  };
}
