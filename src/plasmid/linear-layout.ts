/**
 * linear-layout.ts — pure layout function for the linear sequence view.
 *
 * No DOM. No Obsidian imports. Given a validated `Plasmid` and some options,
 * returns a `LinearLayout` that linear-render.ts turns into a DOM tree.
 *
 * Design invariants:
 *   - All positions are 1-based inclusive, matching feature/restriction conventions.
 *   - Rows are 0-indexed (rowIndex 0 is the first row).
 *   - Column positions within a row are 0-indexed (column 0 is the first base).
 *   - For origin-wrapping ranges on circular plasmids, we concatenate the two
 *     parts into a flat string; `startBase` and `endBase` in each row refer to
 *     positions in this *flattened* range (i.e. still 1-based relative to the
 *     full plasmid, but positions beyond `plasmid.length` can appear for the
 *     "wrapped" part — callers should display them mod length).
 *   - Restriction sites from `findRestrictionSites` are displayed at the
 *     top-strand cut coordinate from the digest engine, then filtered to
 *     [rangeStart, rangeEnd] (handling wrap).
 */

import type { Feature, Plasmid } from "./types";
import { buildLinearCdsTracks, type LinearCdsResidue } from "./linear-cds-translation";
import { isWholeRecordSourceFeature } from "./display-features";
import {
  COMMON_ENZYMES,
  resolveEnzymeSelection,
  recognitionOnlySiteDescription,
  type Enzyme,
  type RestrictionSite,
} from "./restrict";
import { getCachedRestrictionSites } from "./restriction-site-cache";
import { translate, reverseComplement, findOrfs, type Orf } from "./bio";
import { colorVarForFeature } from "./colors";
import {
  relativeRestrictionTypeIIsCutOffset,
  restrictionCutGeometry,
  restrictionCutId,
  topStrandCutPos,
  type RestrictionOverhangKind,
} from "./digest";
import type { PrimerBindingSite } from "./primer-binding-scan";
import { isFiniteInteger } from "./coordinates";
import { sequenceFingerprint } from "./primer-cache-utils";

// ── Translation track LRU cache ──────────────────────────────────────────────
// buildTranslationTrack is O(seqLen) and the rangeSeq / frame rarely change
// between chip rerenders. Cache the result keyed by (seqHash, frame) so that
// the always-build translation pattern doesn't add O(n)
// cost to every chip toggle that calls computeLinearLayout.

const TRANSLATION_CACHE_MAX = 6; // 3 frames × 2 sequences (range variants)
const _translationCache: Array<{ key: string; track: string[] }> = [];

function translationCacheKey(seq: string, frame: number): string {
  return `${sequenceFingerprint(seq)}|${frame}`;
}

function cachedBuildTranslationTrack(
  seq: string,
  frame: 1 | 2 | 3 | -1 | -2 | -3,
): string[] {
  const key = translationCacheKey(seq, frame);
  const hit = _translationCache.find((e) => e.key === key);
  if (hit) return hit.track;
  const track = buildTranslationTrack(seq, frame);
  _translationCache.push({ key, track });
  if (_translationCache.length > TRANSLATION_CACHE_MAX) _translationCache.shift();
  return track;
}

// ────────────────────────────────────────────────────────────────────────────
// MCS enzyme shorthand
// ────────────────────────────────────────────────────────────────────────────

/**
 * Standard MCS enzyme set (used when restriction: 'MCS' is specified).
 * These are the 10 enzymes in the canonical pUC19 MCS.
 */
export const MCS_ENZYMES = [
  "EcoRI", "SacI", "KpnI", "SmaI", "BamHI",
  "XbaI", "SalI", "PstI", "SphI", "HindIII",
] as const;

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// Primer binding site types (3A)
// ────────────────────────────────────────────────────────────────────────────

// The scan lives in primer-binding-scan.ts, shared with the maps.
export type { PrimerBindingSite } from "./primer-binding-scan";
export { scanPrimerBindings } from "./primer-binding-scan";

// ────────────────────────────────────────────────────────────────────────────
// Bookmark types (3B)
// ────────────────────────────────────────────────────────────────────────────

/** A named position bookmark stored in the plasmid note's frontmatter. */
export interface LayoutBookmark {
  pos: number;
  name: string;
}

/** A bookmark bucketed into a specific row, with its column offset. */
export interface RowBookmark {
  pos: number;
  name: string;
  /** 0-based column within the row. */
  column: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-row primer binding site (after bucketing into rows)
// ────────────────────────────────────────────────────────────────────────────

/** A primer binding site bucketed into a single row. */
export interface RowPrimerBindingSite {
  primerName: string;
  /** 0-based column of the leftmost base of this site in the row. */
  startCol: number;
  /** 0-based column of the rightmost base of this site in the row (inclusive). */
  endCol: number;
  strand: 1 | -1;
  /** 1-based first base of the whole site; greater than `endBp` across the origin. */
  startBp: number;
  /** 1-based last base of the whole site. */
  endBp: number;
  /** A Primer Design candidate, drawn apart from saved primers. */
  preview?: true;
  /** A candidate's 5′ tail length in nt, drawn as an overhang at its 5′ end. */
  tailLength?: number;
}

/**
 * Options for computing a linear layout. All fields optional; defaults
 * match the code-block YAML format described in the plugin spec.
 */
export interface LinearLayoutOptions {
  /** 1-based inclusive start of the displayed range. Default 1. */
  rangeStart?: number;
  /** 1-based inclusive end of the displayed range. Default plasmid.length. */
  rangeEnd?: number;
  /** Number of bases per row. Default 60. */
  wrap?: number;
  /** Whether to include feature annotation segments. Default true. */
  showFeatures?: boolean;
  /** Include a whole-record GenBank source annotation. Default false. */
  showSourceFeature?: boolean;
  /**
   * Which restriction enzymes to show. Three forms:
   *   - An array of enzyme names or Enzyme objects: `["EcoRI", "BamHI"]`
   *   - The string "MCS": shorthand for the 10 MCS enzymes
   *   - The string "all": every COMMON_ENZYME with ≥1 site in the range
   *   - Empty array `[]` or omitted: none
   */
  restriction?: readonly (Enzyme | string)[] | "MCS" | "all";
  /**
   * Optional precomputed restriction scan results for the resolved enzyme list.
   * Async callers can populate this via the WASM scanner before calling the
   * synchronous layout function.
   */
  precomputedRestrictionSites?: RestrictionSite[];
  /** Keep the cut-site lane at a stable height while an async scan fills it. */
  reserveRestrictionTrack?: boolean;
  /**
   * Translation reading frame. Positive = top strand (+1/+2/+3),
   * negative = bottom strand (-1/-2/-3). `undefined` = no translation.
   * "3forward" = show all 3 forward frames (+1, +2, +3) simultaneously.
   * "6frame" = show all 6 frames (+1, +2, +3, -1, -2, -3).
   */
  translation?: 1 | 2 | 3 | -1 | -2 | -3 | "3forward" | "6frame";
  /** Translate only annotated CDSs in their own frames and strands. */
  cdsTranslation?: boolean;
  /**
   * Whether to render the GC content sliding-window rail below each row of
   * bases. Default false.
   */
  gc?: boolean;
  /**
   * Sliding window size in bp for GC content computation. Default 10.
   * Clamped to [3, 50].
   */
  gcWindow?: number;
  /**
   * Whether to render the complementary (3'→5') strand below the top strand.
   * Default false.
   */
  complement?: boolean;
  /**
   * Flat list of primer binding sites (keyed by 0-based offset in the range
   * sequence). Produced by `scanPrimerBindings` in the view layer and passed
   * in here so the layout can bucket them per-row.
   */
  primerBindings?: PrimerBindingSite[];
  /**
   * Named position bookmarks from the plasmid note's frontmatter.
   * Each bookmark is bucketed into the row that contains its `pos`.
   */
  bookmarks?: LayoutBookmark[];
  /**
   * Render ORF overlay boxes even when translation tracks are off.
   * When true, orfSegments are populated and rendered as a standalone overlay
   * between the ruler and the bases line. Default false.
   */
  showOrfs?: boolean;
  /**
   * Optional precomputed ORFs for the full plasmid sequence, with absolute
   * 1-based coordinates. Used by async callers to route ORF-heavy layouts
   * through the WASM scanner; the layout filters/projects them to the visible
   * range without rescanning a partial range as circular.
   */
  precomputedOrfs?: Orf[];
}

/** A feature segment as it appears in one row (clipped to row bounds). */
export interface FeatureSegment {
  feature: Feature;
  /**
   * 0-based index of this feature in the plasmid's `features` array.
   * Equals the YAML line index used by replaceFeatureLine / removeFeatureLine.
   */
  yamlIndex: number;
  /** 0-based column of the first base of this segment in this row. */
  rowStartCol: number;
  /** 0-based column of the last base of this segment in this row (inclusive). */
  rowEndCol: number;
  /**
   * Is this segment the very start of the feature (i.e. the feature's
   * 5' end is at or within this row)? Used to draw arrow heads.
   */
  isStart: boolean;
  /**
   * Is this segment the very end of the feature? Used to draw arrow heads.
   */
  isEnd: boolean;
  /** CSS variable name for fill color, e.g. `--molbio-color-hue-0`. */
  colorVar: string;
  /** Optional explicit color override. */
  colorOverride?: string;
}

/** A restriction site as it appears in one row. */
export interface LinearRestrictionSite {
  /** Stable cross-surface id for this cut geometry. */
  id: string;
  enzyme: string;
  recognition: string;
  /** Absolute 1-based position in the plasmid. */
  position: number;
  /** 0-based column within the row. */
  column: number;
  /**
   * 0-based boundary column used to center the visible enzyme label.
   *
   * Renderers keep this independent from `topCutColumn` / `bottomCutColumn`.
   * The resting enzyme name should read as belonging to the full recognition
   * span, while hover/focus cut guides show the exact nick boundaries.
   */
  labelAnchorColumn: number;
  /**
   * 0-based boundary column used to place the visible caret/triangle below the
   * enzyme name.  This can differ from `labelAnchorColumn` for off-center
   * cutters and Type IIS sites: the label can stay centered on the recognition
   * span while the caret points at the actual top-strand nick boundary.
   */
  tickAnchorColumn: number;
  /** True only on the row that owns the visible enzyme label/stalk. */
  showLabel: boolean;
  recognitionStart: number;
  recognitionEnd: number;
  recognitionStartCol: number | null;
  recognitionEndCol: number | null;
  topCutPosition: number;
  bottomCutPosition: number;
  overhangStartPosition: number;
  overhangEndPosition: number;
  overhangLength: number;
  overhangKind: RestrictionOverhangKind;
  typeIIs: boolean;
  typeIIsTopOffset: number | null;
  typeIIsBottomOffset: number | null;
  topCutColumn: number | null;
  bottomCutColumn: number | null;
  cutSpanStartCol: number | null;
  cutSpanEndCol: number | null;
}

/** An ORF segment clipped to one row, for rendering overlay boxes. */
export interface OrfSegment {
  /** The source ORF's 1-based absolute start (ATG). */
  start: number;
  /** The source ORF's 1-based absolute end (last base of stop codon). */
  end: number;
  strand: 1 | -1;
  frame: 0 | 1 | 2;
  lengthAa: number;
  protein: string;
  /** 0-based column of this segment's start within the row. */
  rowStartCol: number;
  /** 0-based column of this segment's end within the row (inclusive). */
  rowEndCol: number;
  /** Frame label like "+1", "-2" for matching to the correct translation track. */
  frameLabel: string;
  /** Is this the start (ATG end) of the ORF? */
  isStart: boolean;
  /** Is this the end (stop codon) of the ORF? */
  isEnd: boolean;
}

export interface LinearTranslationRow {
  frame: string;
  row: string;
  /** Residues keyed by their first displayed column in this row. */
  cdsResidues?: Record<number, LinearCdsResidue>;
}

/** One row of the linear sequence view. */
export interface LinearRow {
  /** 0-indexed row number. */
  rowIndex: number;
  /** 1-based inclusive first base in this row (plasmid coordinate). */
  startBase: number;
  /** 1-based inclusive last base in this row (plasmid coordinate). */
  endBase: number;
  /** The sequence string for this row (uppercase). */
  bases: string;
  /** Feature annotations overlapping this row, clipped to row bounds. */
  featureSegments: FeatureSegment[];
  /** Restriction sites that fall within this row. */
  restrictionSites: LinearRestrictionSite[];
  /**
   * Translation row string for this row, if translation was requested.
   * One character per codon (every 3 bases), aligned to the codon's first
   * base column. Spaces used as padding between letters.
   * Has the same length as `bases`, with non-codon positions filled with ' '.
   */
  translationRow?: string;
  /**
   * Multiple translation rows when "3forward" or "6frame" is used.
   * Each entry has a frame label (e.g. "+1", "-2") and the translated string
   * (same format as `translationRow`).
   * Always present (visibility controlled via CSS
   * data-active-tracks, enabling CSS-only chip toggle without DOM mutation).
   * When no explicit translation option is set, a single frame "+1" row is
   * always included so the DOM elements can be pre-built and hidden via CSS.
   */
  translationRows: LinearTranslationRow[];
  /**
   * GC content sliding-window track for this row, if gc: true was requested.
   * One value per base in the row (same length as `bases`), representing
   * the GC fraction (0..1) in a sliding window centered on that base.
   * Values are clamped to the range boundaries at the edges.
   * Always present (visibility controlled via CSS data-active-tracks).
   */
  gcTrack: number[];
  /**
   * The 0-based offset into the full `rangeSeq` where this row starts.
   * Used by the renderer for selection absolute-position calculations.
   */
  rangeOffset: number;
  /**
   * ORF segments overlapping this row, clipped to row bounds.
   * Only populated when `translation` is "3forward" or "6frame".
   */
  orfSegments?: OrfSegment[];
  /**
   * Primer binding sites that overlap this row (3A).
   * Only populated when `options.primerBindings` was provided.
   */
  primerBindingSites?: RowPrimerBindingSite[];
  /**
   * Named position bookmarks that fall within this row (3B).
   * Only populated when `options.bookmarks` was provided.
   */
  rowBookmarks?: RowBookmark[];
}

/** Top-level output of computeLinearLayout. */
export interface LinearLayout {
  plasmid: Plasmid;
  rangeStart: number;
  rangeEnd: number;
  /** Total number of bases in the displayed range. */
  totalBases: number;
  rows: LinearRow[];
  warnings: string[];
  options: Required<LinearLayoutOptions>;
}

// ────────────────────────────────────────────────────────────────────────────
// Default options
// ────────────────────────────────────────────────────────────────────────────

const OPTION_DEFAULTS: Required<LinearLayoutOptions> = {
  rangeStart: 1,
  rangeEnd: 0, // 0 = use plasmid.length (resolved in computeLinearLayout)
  wrap: 60,
  showFeatures: true,
  showSourceFeature: false,
  restriction: [],
  precomputedRestrictionSites: undefined as unknown as RestrictionSite[],
  reserveRestrictionTrack: false,
  translation: undefined as unknown as Required<LinearLayoutOptions>["translation"], // no translation by default
  cdsTranslation: false,
  gc: false,
  gcWindow: 10,
  complement: false,
  primerBindings: [],
  bookmarks: [],
  showOrfs: false,
  precomputedOrfs: undefined as unknown as Orf[],
};

/**
 * The resolved range shared by the synchronous and precomputed layout paths.
 * `rangeSeq` is always the exact sequence represented by the visible range;
 * its coordinates are 0-based offsets from `rangeStart` (with the second
 * segment appended for an origin-wrapping circular range).
 */
export interface ResolvedLinearRange {
  rangeStart: number;
  rangeEnd: number;
  isWrapping: boolean;
  rangeSeq: string;
}

/**
 * Resolve and validate a linear-view range.
 *
 * The code-block format uses `rangeEnd: 0` as a deliberate sentinel for the
 * sequence end.  That sentinel must be consumed before any validation so a
 * negative/fractional/out-of-range end can never reach String.slice (which
 * silently truncates/coerces it).  Invalid values are reported through the
 * optional warning sink and replaced with a bounded, deterministic value.
 */
export function resolveLinearRange(
  plasmid: Plasmid,
  options: Pick<LinearLayoutOptions, "rangeStart" | "rangeEnd"> = {},
  warnings: string[] = [],
): ResolvedLinearRange {
  const sequence = (plasmid.sequence ?? "").toUpperCase();
  // A parsed plasmid normally has equal values here.  Prefer the actual
  // sequence length when the model is incomplete so no row can advertise
  // bases that do not exist.
  const declaredLength = isFiniteInteger(plasmid.length) && plasmid.length > 0
    ? plasmid.length
    : sequence.length;
  const length = sequence.length > 0 && declaredLength !== sequence.length
    ? Math.min(declaredLength, sequence.length)
    : declaredLength;
  const boundedLength = Math.max(0, length);
  const boundedSequence = sequence.slice(0, boundedLength);

  const rawStart = options.rangeStart;
  const rawEnd = options.rangeEnd;

  let rangeStart = resolveRangeCoordinate(
    rawStart,
    1,
    boundedLength,
    "start",
    warnings,
  );
  // `0` is a documented end sentinel.  Consume it before strict integer
  // validation and do not give the start coordinate the same special case.
  const endFallback = boundedLength > 0 ? boundedLength : 1;
  const rawEndAfterSentinel = rawEnd === 0 ? endFallback : rawEnd;
  let rangeEnd = resolveRangeCoordinate(
    rawEndAfterSentinel,
    endFallback,
    boundedLength,
    "end",
    warnings,
  );

  if (boundedLength === 0) {
    rangeStart = 1;
    rangeEnd = 0;
    return { rangeStart, rangeEnd, isWrapping: false, rangeSeq: "" };
  }

  let isWrapping = false;
  let rangeSeq: string;
  if (rangeStart <= rangeEnd) {
    rangeSeq = boundedSequence.slice(rangeStart - 1, rangeEnd);
  } else if (plasmid.topology === "circular") {
    isWrapping = true;
    rangeSeq = boundedSequence.slice(rangeStart - 1) + boundedSequence.slice(0, rangeEnd);
  } else {
    warnings.push(
      `Range ${rangeStart}..${rangeEnd} wraps origin but plasmid is linear; using full sequence.`,
    );
    rangeStart = 1;
    rangeEnd = boundedLength;
    rangeSeq = boundedSequence;
  }

  return { rangeStart, rangeEnd, isWrapping, rangeSeq };
}

function resolveRangeCoordinate(
  raw: number | undefined,
  fallback: number,
  length: number,
  label: "start" | "end",
  warnings: string[],
): number {
  if (length <= 0) return fallback;
  if (raw === undefined) return Math.min(Math.max(fallback, 1), length);
  if (!isFiniteInteger(raw)) {
    warnings.push(`Invalid range ${label} ${String(raw)}; using ${fallback}.`);
    return Math.min(Math.max(fallback, 1), length);
  }
  if (raw < 1) {
    warnings.push(`Range ${label} ${raw} is below 1; clamped to 1.`);
    return 1;
  }
  if (raw > length) {
    const bounded = label === "start" ? 1 : length;
    warnings.push(`Range ${label} ${raw} exceeds sequence length ${length}; clamped to ${bounded}.`);
    return bounded;
  }
  return raw;
}

/**
 * Select ORFs that are wholly contained in the visible range.
 *
 * ORF scanners return absolute coordinates when given the full plasmid.  A
 * partial range must not scan its own sequence as circular: that invents an
 * ORF across the *view* boundary.  Filtering full-sequence results here keeps
 * frame/strand semantics tied to the plasmid and makes the synchronous and
 * async/precomputed paths identical.
 */
export function projectOrfsToLinearRange(
  orfs: readonly Orf[],
  range: Pick<ResolvedLinearRange, "rangeStart" | "rangeEnd" | "isWrapping" | "rangeSeq">,
  plasmidLength: number,
): Orf[] {
  if (orfs.length === 0 || range.rangeSeq.length === 0 || plasmidLength <= 0) return [];
  const coversWholePlasmid = range.rangeSeq.length === plasmidLength;
  return orfs.filter((orf) => {
    if (!isFiniteInteger(orf.start) || !isFiniteInteger(orf.end)) return false;
    if (orf.start < 1 || orf.end < 1 || orf.start > plasmidLength || orf.end > plasmidLength) return false;
    // A full sequence (including a rotated full circular sequence) legitimately
    // contains ORFs that cross its display boundary.
    if (coversWholePlasmid) return true;

    if (!range.isWrapping) {
      // A wrapped biological ORF cannot fit inside a non-wrapping partial view.
      return orf.start <= orf.end
        && orf.start >= range.rangeStart
        && orf.end <= range.rangeEnd;
    }

    // The selected path is [rangeStart..length] followed by [1..rangeEnd].
    if (orf.start <= orf.end) {
      return (
        (orf.start >= range.rangeStart && orf.end <= plasmidLength)
        || (orf.start >= 1 && orf.end <= range.rangeEnd)
      );
    }
    // An origin-spanning ORF is wholly visible only when both pieces fit in
    // the two visible pieces of the wrapping range.
    return orf.start >= range.rangeStart && orf.end <= range.rangeEnd;
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Main entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute a pure data layout for the linear sequence view.
 *
 * Returns a `LinearLayout` even in error conditions (e.g. no sequence
 * attached). Callers check `layout.warnings` and `layout.rows.length`.
 */
export function computeLinearLayout(
  plasmid: Plasmid,
  options: LinearLayoutOptions = {},
): LinearLayout {
  const warnings: string[] = [];

  // ── Resolve options ──────────────────────────────────────────────────────
  const wrap = options.wrap ?? 60;
  if (!Number.isInteger(wrap) || wrap < 1) {
    warnings.push(`Invalid wrap value (${wrap}); using 60.`);
  }
  const effectiveWrap = (Number.isInteger(wrap) && wrap >= 1) ? wrap : 60;

  const resolvedRange = resolveLinearRange(plasmid, options, warnings);
  let rangeStart = resolvedRange.rangeStart;
  let rangeEnd = resolvedRange.rangeEnd;

  // Clamp gcWindow to [3, 50].
  const rawGcWindow = options.gcWindow ?? 10;
  const effectiveGcWindow = Math.max(3, Math.min(50, Number.isInteger(rawGcWindow) && rawGcWindow > 0 ? rawGcWindow : 10));

  const resolvedOpts: Required<LinearLayoutOptions> = {
    rangeStart,
    rangeEnd,
    wrap: effectiveWrap,
    showFeatures: options.showFeatures ?? true,
    showSourceFeature: options.showSourceFeature === true,
    restriction: options.restriction ?? [],
    precomputedRestrictionSites: options.precomputedRestrictionSites ?? OPTION_DEFAULTS.precomputedRestrictionSites,
    reserveRestrictionTrack: options.reserveRestrictionTrack ?? false,
    translation: options.translation as Required<LinearLayoutOptions>["translation"],
    cdsTranslation: options.cdsTranslation ?? false,
    gc: options.gc ?? false,
    gcWindow: effectiveGcWindow,
    complement: options.complement ?? false,
    primerBindings: options.primerBindings ?? [],
    bookmarks: options.bookmarks ?? [],
    showOrfs: options.showOrfs ?? false,
    precomputedOrfs: options.precomputedOrfs ?? OPTION_DEFAULTS.precomputedOrfs,
  };

  // ── No sequence → empty layout with warning ──────────────────────────────
  if (!plasmid.sequence) {
    warnings.push("No sequence attached to this plasmid.");
    return {
      plasmid,
      rangeStart,
      rangeEnd,
      totalBases: 0,
      rows: [],
      warnings,
      options: resolvedOpts,
    };
  }

  // ── Extract the range sequence ───────────────────────────────────────────
  // This is resolved once above and shared with the async precompute path so
  // a sentinel, invalid coordinate, or linear wrap cannot diverge between
  // callers.
  let rangeSeq = resolvedRange.rangeSeq;
  let isWrapping = resolvedRange.isWrapping;
  // A linear wrap may have been converted to the full range by the resolver.
  // Keep the public options object in sync with the actual layout.
  if (rangeStart !== resolvedOpts.rangeStart || rangeEnd !== resolvedOpts.rangeEnd) {
    resolvedOpts.rangeStart = rangeStart;
    resolvedOpts.rangeEnd = rangeEnd;
  }

  const totalBases = rangeSeq.length;

  // ── Compute restriction sites (if requested) ─────────────────────────────
  let enzymesToShow: Enzyme[] = [];
  const restrictionOpt = options.restriction ?? [];

  if (restrictionOpt === "all") {
    enzymesToShow = COMMON_ENZYMES;
  } else if (restrictionOpt === "MCS") {
    enzymesToShow = resolveEnzymeSelection(MCS_ENZYMES, []);
  } else if (Array.isArray(restrictionOpt) && restrictionOpt.length > 0) {
    enzymesToShow = resolveEnzymeSelection(restrictionOpt, []);
  }

  // We scan the full plasmid sequence to get positions, then filter to range.
  // Uses the projection-independent restriction cache shared with circular
  // maps, linear overview maps, toolbar counts, and inspector readouts.
  const allSites: RestrictionSite[] = enzymesToShow.length > 0
    ? (options.precomputedRestrictionSites ?? getCachedRestrictionSites(plasmid.sequence, enzymesToShow, plasmid.topology))
    : [];

  // Filter sites to those whose displayed top-strand cut coordinate falls
  // within the range. For Type IIS enzymes this differs from the recognition
  // sequence start and matches the digest fragment boundary.
  // For "all" mode, after filtering, further restrict to enzymes with ≥1 site
  // inside the range.
  const sitesInRange = allSites.filter((s) => {
    const cutPosition = restrictionDisplayPosition(s, plasmid);
    return positionInRange(cutPosition, rangeStart, rangeEnd, plasmid.length, isWrapping);
  });

  // For restriction: 'all', re-filter to only enzymes with ≥1 site in range.
  let filteredSites = sitesInRange;
  if (restrictionOpt === "all") {
    const enzymesWithSites = new Set(sitesInRange.map((s) => s.enzyme.name));
    filteredSites = sitesInRange.filter((s) => enzymesWithSites.has(s.enzyme.name));
  }

  // ── Compute translation (always computed for CSS toggle) ──
  // For single frames: compute one flat array.
  // For "3forward" / "6frame": compute one flat array per frame.
  // When options.translation is null/undefined, always compute frame +1 so
  // the DOM elements can be pre-built and hidden via CSS data-active-tracks.
  // This enables chip ON/OFF to be a free CSS attribute write rather than
  // per-row DOM creation/destruction (33 ms → <1 ms on 10k plasmid).
  const MULTI_FRAMES_3FWD: Array<{ frame: 1 | 2 | 3 | -1 | -2 | -3; label: string }> = [
    { frame: 1, label: "+1" }, { frame: 2, label: "+2" }, { frame: 3, label: "+3" },
  ];
  const MULTI_FRAMES_6: Array<{ frame: 1 | 2 | 3 | -1 | -2 | -3; label: string }> = [
    { frame: 1, label: "+1" }, { frame: 2, label: "+2" }, { frame: 3, label: "+3" },
    { frame: -1, label: "-1" }, { frame: -2, label: "-2" }, { frame: -3, label: "-3" },
  ];

  let translationAas: string[] | null = null;
  let multiTranslationTracks: Array<{ frame: string; track: string[] }> | null = null;

  {
    const t = options.translation;
    if (t === "3forward" || t === "6frame") {
      const frameDefs = t === "3forward" ? MULTI_FRAMES_3FWD : MULTI_FRAMES_6;
      multiTranslationTracks = frameDefs.map(({ frame, label }) => ({
        frame: label,
        track: cachedBuildTranslationTrack(rangeSeq, frame),
      }));
      // Also set translationAas to the first frame for backwards compat.
      translationAas = multiTranslationTracks[0].track;
    } else {
      // Single frame or no frame requested: always compute frame +1 as default.
      // When t is null/undefined the default frame +1 is used for pre-building
      // the translation DOM; the CSS data-active-tracks attribute hides it.
      // Uses LRU cache — rangeSeq rarely changes between chip rerenders.
      const activeFrame: 1 | 2 | 3 | -1 | -2 | -3 = (t != null) ? t : 1;
      translationAas = cachedBuildTranslationTrack(rangeSeq, activeFrame);
    }
  }

  const cdsTracks = options.cdsTranslation
    ? buildLinearCdsTracks(plasmid, rangeStart, totalBases, isWrapping) : [];

  // ── Compute ORFs (if 3forward / 6frame translation, or showOrfs flag) ──────
  // Scan the full plasmid so ORF coordinates and frames remain absolute even
  // when the view starts at bp > 1.  A partial range is then filtered to ORFs
  // wholly inside the selected path; in particular, it must not be treated as
  // a new circular molecule and invent an ORF across the view boundary.
  let allOrfs: ReturnType<typeof findOrfs> | null = null;
  const wantOrfs = options.showOrfs || options.translation === "3forward" || options.translation === "6frame";
  if (wantOrfs) {
    const fullOrfs = options.precomputedOrfs ?? findOrfs(plasmid.sequence, {
      minLengthAa: 10,
      circular: plasmid.topology === "circular",
    });
    allOrfs = projectOrfsToLinearRange(
      fullOrfs,
      { rangeStart, rangeEnd, isWrapping, rangeSeq },
      plasmid.sequence.length,
    );
  }

  // ── Build rows ───────────────────────────────────────────────────────────
  const rows: LinearRow[] = [];
  const numRows = Math.ceil(totalBases / effectiveWrap);
  const cdsResiduesByRow = cdsTracks.map(track => {
    const bucket = new Map<number, Array<[number, LinearCdsResidue]>>();
    for (const entry of track.residues) {
      const row = Math.floor(entry[0] / effectiveWrap);
      const residues = bucket.get(row) ?? [];
      residues.push(entry);
      bucket.set(row, residues);
    }
    return bucket;
  });
  const featureList: Feature[] = plasmid.features ?? [];
  const gcPrefix = buildGcPrefix(rangeSeq);

  const rowIndexForOffset = (offset: number): number =>
    Math.max(0, Math.min(numRows - 1, Math.floor(offset / effectiveWrap)));

  const visitRowsForOffsetRange = (
    startOffset: number,
    endOffset: number,
    visit: (rowIdx: number, rowStart: number, rowEndInclusive: number, rowLen: number) => void,
  ): void => {
    const first = rowIndexForOffset(Math.max(0, Math.min(totalBases - 1, startOffset)));
    const last = rowIndexForOffset(Math.max(0, Math.min(totalBases - 1, endOffset)));
    for (let rowIdx = first; rowIdx <= last; rowIdx++) {
      const rowStart = rowIdx * effectiveWrap;
      const rowEndExclusive = Math.min(rowStart + effectiveWrap, totalBases);
      visit(rowIdx, rowStart, rowEndExclusive - 1, rowEndExclusive - rowStart);
    }
  };

  // Pre-bucket row annotations so row construction does not repeatedly scan
  // every feature/site/ORF/primer/bookmark for every row.
  const featureSegmentsByRow: FeatureSegment[][] = Array.from({ length: numRows }, () => []);
  if (resolvedOpts.showFeatures) {
    for (let fi = 0; fi < featureList.length; fi++) {
      const feature = featureList[fi];
      if (!resolvedOpts.showSourceFeature && isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology)) continue;
      const candidateRows = new Set<number>();
      for (const part of visibleFeaturePartOffsets(
        feature,
        rangeStart,
        rangeEnd,
        plasmid.length,
        plasmid.topology === "circular",
        isWrapping,
      )) {
        const { startOffset, endOffset } = part;
        const first = rowIndexForOffset(Math.min(startOffset, endOffset));
        const last = rowIndexForOffset(Math.max(startOffset, endOffset));
        for (let rowIdx = first; rowIdx <= last; rowIdx++) {
          candidateRows.add(rowIdx);
        }
      }
      for (const rowIdx of candidateRows) {
        const rowStart = rowIdx * effectiveWrap;
        const rowEndExclusive = Math.min(rowStart + effectiveWrap, totalBases);
        featureSegmentsByRow[rowIdx].push(...clipFeatureToRow(
          feature,
          fi,
          rangeStart,
          rangeEnd,
          rowStart,
          rowEndExclusive - rowStart,
          plasmid.length,
          plasmid.topology === "circular",
          isWrapping,
        ));
      }
    }
  }

  const restrictionSitesByRow: LinearRestrictionSite[][] = Array.from({ length: numRows }, () => []);
  for (const site of filteredSites) {
    const geometry = restrictionCutGeometry(site, plasmid.length, plasmid.topology);
    if (!geometry) {
      if (site.enzyme.digestUnavailableReason) warnings.push(recognitionOnlySiteDescription(site, plasmid.length));
      continue;
    }
    const cutPosition = geometry?.topCutPosition ?? restrictionDisplayPosition(site, plasmid);
    const rangeOffset = absoluteToRangeOffset(cutPosition, rangeStart, plasmid.length, isWrapping);
    if (rangeOffset == null || rangeOffset < 0 || rangeOffset >= totalBases) continue;
    const labelRowIdx = rowIndexForOffset(rangeOffset);
    const touchedRows = new Set<number>([labelRowIdx]);
    const addPositionRow = (pos: number): void => {
      const offset = absoluteToRangeOffset(pos, rangeStart, plasmid.length, isWrapping);
      if (offset == null || offset < 0 || offset >= totalBases) return;
      touchedRows.add(rowIndexForOffset(offset));
    };
    const addRangeRows = (startOffset: number, endOffset: number): void => {
      const startRow = rowIndexForOffset(Math.max(0, Math.min(totalBases - 1, startOffset)));
      const endRow = rowIndexForOffset(Math.max(0, Math.min(totalBases - 1, endOffset)));
      for (let idx = Math.min(startRow, endRow); idx <= Math.max(startRow, endRow); idx++) {
        touchedRows.add(idx);
      }
    };
    const addSpanRows = (startPosition: number, endPosition: number): void => {
      const startOffset = absoluteToRangeOffset(startPosition, rangeStart, plasmid.length, isWrapping);
      const endOffset = absoluteToRangeOffset(endPosition, rangeStart, plasmid.length, isWrapping);
      if (startOffset == null || endOffset == null) return;
      if (endOffset >= startOffset) {
        addRangeRows(startOffset, endOffset);
      } else {
        addRangeRows(startOffset, totalBases - 1);
        addRangeRows(0, endOffset);
      }
    };

    if (geometry) {
      addPositionRow(geometry.topCutPosition);
      addPositionRow(geometry.bottomCutPosition);
      addSpanRows(geometry.overhangStartPosition, geometry.overhangEndPosition);
      addSpanRows(geometry.recognitionStart, geometry.recognitionEnd);
    } else {
      addSpanRows(site.position, site.position + site.enzyme.recognition.length - 1);
    }

    for (const rowIdx of [...touchedRows].sort((a, b) => a - b)) {
      const rowStartOffset = rowIdx * effectiveWrap;
      const rowEndOffset = Math.min(rowStartOffset + effectiveWrap, totalBases) - 1;
      const columnForPosition = (pos: number): number | null => {
        const offset = absoluteToRangeOffset(pos, rangeStart, plasmid.length, isWrapping);
        if (offset == null || offset < rowStartOffset || offset > rowEndOffset) return null;
        return offset - rowStartOffset;
      };
      const clipSpanToRow = (startPosition: number, endPosition: number): { start: number; end: number } | null => {
        const startOffset = absoluteToRangeOffset(startPosition, rangeStart, plasmid.length, isWrapping);
        const endOffset = absoluteToRangeOffset(endPosition, rangeStart, plasmid.length, isWrapping);
        if (startOffset == null || endOffset == null) return null;

        let spanStart = startOffset;
        let spanEnd = endOffset;
        if (spanEnd < spanStart) {
          const rowTouchesTail = rowEndOffset >= spanStart;
          const rowTouchesHead = rowStartOffset <= spanEnd;
          if (rowTouchesTail) {
            spanEnd = totalBases - 1;
          } else if (rowTouchesHead) {
            spanStart = 0;
          } else {
            return null;
          }
        }

        const clipped = {
          start: Math.max(spanStart, rowStartOffset),
          end: Math.min(spanEnd, rowEndOffset),
        };
        return clipped.start <= clipped.end ? clipped : null;
      };
      const topCutColumn = geometry ? columnForPosition(geometry.topCutPosition) : rangeOffset - rowStartOffset;
      const bottomCutColumn = geometry ? columnForPosition(geometry.bottomCutPosition) : null;
      const clippedCutSpan = geometry
        ? clipSpanToRow(geometry.overhangStartPosition, geometry.overhangEndPosition)
        : null;
      const cutSpanStartCol = clippedCutSpan && clippedCutSpan.start <= clippedCutSpan.end
        ? clippedCutSpan.start - rowStartOffset
        : null;
      const cutSpanEndCol = clippedCutSpan && clippedCutSpan.start <= clippedCutSpan.end
        ? clippedCutSpan.end - rowStartOffset
        : null;
      const recognitionStart = geometry?.recognitionStart ?? site.position;
      const recognitionEnd = geometry?.recognitionEnd ?? site.position + site.enzyme.recognition.length - 1;
      const clippedRecognitionSpan = clipSpanToRow(recognitionStart, recognitionEnd);
      const recognitionStartCol = clippedRecognitionSpan
        ? clippedRecognitionSpan.start - rowStartOffset
        : null;
      const recognitionEndCol = clippedRecognitionSpan
        ? clippedRecognitionSpan.end - rowStartOffset
        : null;
      const typeIIsTopOffset = geometry && site.enzyme.typeIIs
        ? relativeRestrictionTypeIIsCutOffset(site, geometry, geometry.topCutPosition, plasmid.length, plasmid.topology)
        : null;
      const typeIIsBottomOffset = geometry && site.enzyme.typeIIs
        ? relativeRestrictionTypeIIsCutOffset(site, geometry, geometry.bottomCutPosition, plasmid.length, plasmid.topology)
        : null;
      const rowOwnsLabel = rowIdx === labelRowIdx;
      const cutBoundaryAnchorColumn = (topCutColumn ?? (rangeOffset - rowStartOffset)) + 1;
      const recognitionAnchorColumn = recognitionStartCol != null && recognitionEndCol != null
        ? (recognitionStartCol + recognitionEndCol + 1) / 2
        : null;
      const firstVisibleColumn = cutSpanStartCol ?? recognitionStartCol ?? topCutColumn ?? bottomCutColumn ?? 0;
      restrictionSitesByRow[rowIdx].push({
        id: geometry ? restrictionCutId(site, geometry) : `restrict-${site.enzyme.name}-${cutPosition}`,
        enzyme: site.enzyme.name,
        recognition: site.enzyme.recognition,
        position: cutPosition,
        column: rowOwnsLabel ? rangeOffset - rowStartOffset : firstVisibleColumn,
        // Anchor the enzyme NAME over its CUT tick
        // (cutBoundaryAnchorColumn) so the name and its ▼ marker line up — the
        // alignment the user sees. (Centring the name on the recognition span would
        // leave it a couple of bases off its triangle for almost every enzyme.)
        // Type IIS enzymes cut far
        // DOWNSTREAM of their recognition site, so keep their name over the
        // recognition span (their distant cut is handled separately).
        labelAnchorColumn: rowOwnsLabel
          ? (site.enzyme.typeIIs
              ? (recognitionAnchorColumn ?? cutBoundaryAnchorColumn)
              : cutBoundaryAnchorColumn)
          : firstVisibleColumn,
        tickAnchorColumn: rowOwnsLabel ? cutBoundaryAnchorColumn : firstVisibleColumn,
        showLabel: rowOwnsLabel,
        recognitionStart,
        recognitionEnd,
        recognitionStartCol,
        recognitionEndCol,
        topCutPosition: geometry?.topCutPosition ?? cutPosition,
        bottomCutPosition: geometry?.bottomCutPosition ?? cutPosition,
        overhangStartPosition: geometry?.overhangStartPosition ?? cutPosition,
        overhangEndPosition: geometry?.overhangEndPosition ?? cutPosition,
        overhangLength: geometry?.overhangLength ?? Math.abs(site.enzyme.overhang),
        overhangKind: geometry?.overhangKind ?? (site.enzyme.overhang > 0 ? "5prime" : site.enzyme.overhang < 0 ? "3prime" : "blunt"),
        typeIIs: Boolean(site.enzyme.typeIIs),
        typeIIsTopOffset,
        typeIIsBottomOffset,
        topCutColumn,
        bottomCutColumn,
        cutSpanStartCol,
        cutSpanEndCol,
      });
    }
  }

  const orfSegmentsByRow: Array<OrfSegment[] | undefined> = new Array(numRows);
  if (allOrfs != null && allOrfs.length > 0) {
    const include3fwd = options.translation === "3forward";
    const include6frame = options.translation === "6frame";
    const includeAll = !!options.showOrfs;
    for (const orf of allOrfs) {
      if (include3fwd && !includeAll && orf.strand !== 1) continue;
      if (!include3fwd && !include6frame && !includeAll) continue;
      const frameLabel = orf.strand === 1 ? `+${orf.frame + 1}` : `-${orf.frame + 1}`;
      const startOffset = absoluteToRangeOffset(orf.start, rangeStart, plasmid.sequence.length, isWrapping);
      const endOffset = absoluteToRangeOffset(orf.end, rangeStart, plasmid.sequence.length, isWrapping);
      if (startOffset == null || endOffset == null) continue;

      // An ORF whose top-strand coordinates cross the sequence boundary is
      // represented by two rendered spans.  Treating min(start,end)..max(...)
      // as one interval would paint the entire unrelated middle of the
      // plasmid on rotated or full circular views.
      const relativeParts = startOffset <= endOffset
        ? [{ startOffset, endOffset, isStart: true, isEnd: true }]
        : [
            { startOffset, endOffset: totalBases - 1, isStart: true, isEnd: false },
            { startOffset: 0, endOffset, isStart: false, isEnd: true },
          ];
      for (const part of relativeParts) {
        if (part.endOffset < 0 || part.startOffset >= totalBases) continue;
        visitRowsForOffsetRange(part.startOffset, part.endOffset, (rowIdx, rowStart, rowEndInclusive) => {
          const segStartOffset = Math.max(part.startOffset, rowStart);
          const segEndOffset = Math.min(part.endOffset, rowEndInclusive);
          if (segStartOffset > segEndOffset) return;
          const bucket = orfSegmentsByRow[rowIdx] ?? (orfSegmentsByRow[rowIdx] = []);
          bucket.push({
            start: orf.start,
            end: orf.end,
            strand: orf.strand,
            frame: orf.frame,
            lengthAa: orf.lengthAa,
            protein: orf.protein,
            rowStartCol: segStartOffset - rowStart,
            rowEndCol: segEndOffset - rowStart,
            frameLabel,
            isStart: part.isStart && segStartOffset === part.startOffset,
            isEnd: part.isEnd && segEndOffset === part.endOffset,
          });
        });
      }
    }
  }

  const primerBindingSitesByRow: Array<RowPrimerBindingSite[] | undefined> = new Array(numRows);
  if (options.primerBindings && options.primerBindings.length > 0) {
    for (const pb of options.primerBindings) {
      if (pb.endCol < 0 || pb.startCol >= totalBases) continue;
      const startBp = pb.siteStartBp ?? rangeOffsetToAbsolute(pb.startCol, rangeStart, plasmid.length, isWrapping);
      const endBp = pb.siteEndBp ?? rangeOffsetToAbsolute(pb.endCol, rangeStart, plasmid.length, isWrapping);
      visitRowsForOffsetRange(pb.startCol, pb.endCol, (rowIdx, rowStart, rowEndInclusive) => {
        const clampedStart = Math.max(pb.startCol, rowStart);
        const clampedEnd = Math.min(pb.endCol, rowEndInclusive);
        if (clampedStart > clampedEnd) return;
        const bucket = primerBindingSitesByRow[rowIdx] ?? (primerBindingSitesByRow[rowIdx] = []);
        bucket.push({
          primerName: pb.primerName,
          startCol: clampedStart - rowStart,
          endCol: clampedEnd - rowStart,
          strand: pb.strand,
          startBp,
          endBp,
          ...(pb.preview ? { preview: true as const } : {}),
          ...(pb.tailLength ? { tailLength: pb.tailLength } : {}),
        });
      });
    }
  }

  const bookmarksByRow: Array<RowBookmark[] | undefined> = new Array(numRows);
  if (options.bookmarks && options.bookmarks.length > 0) {
    for (const bm of options.bookmarks) {
      const bmOffset = absoluteToRangeOffset(bm.pos, rangeStart, plasmid.length, isWrapping);
      if (bmOffset == null || bmOffset < 0 || bmOffset >= totalBases) continue;
      const rowIdx = rowIndexForOffset(bmOffset);
      const bucket = bookmarksByRow[rowIdx] ?? (bookmarksByRow[rowIdx] = []);
      bucket.push({
        pos: bm.pos,
        name: bm.name,
        column: bmOffset - rowIdx * effectiveWrap,
      });
    }
  }

  for (let rowIdx = 0; rowIdx < numRows; rowIdx++) {
    const rowStart = rowIdx * effectiveWrap; // 0-based offset into rangeSeq
    const rowEnd = Math.min(rowStart + effectiveWrap, totalBases); // exclusive
    const rowLen = rowEnd - rowStart;
    const bases = rangeSeq.slice(rowStart, rowEnd);

    // Convert row's range-relative offsets back to absolute plasmid positions.
    const rowStartBase = rangeOffsetToAbsolute(rowStart, rangeStart, plasmid.length, isWrapping);
    const rowEndBase = rangeOffsetToAbsolute(rowEnd - 1, rangeStart, plasmid.length, isWrapping);

    // ── Translation row ──────────────────────────────────────────────────────
    // Always populate translationRow and translationRows so
    // DOM elements are always pre-built. CSS data-active-tracks hides them when
    // translation is off, enabling O(1) chip toggle without DOM mutation.
    let translationRow: string | undefined;
    let translationRows: LinearTranslationRow[];
    if (multiTranslationTracks != null) {
      translationRows = multiTranslationTracks.map(({ frame, track }) => ({
        frame,
        row: buildRowTranslationString(track, rowStart, rowLen),
      }));
      translationRow = translationRows[0].row;
    } else {
      // translationAas is always non-null now (see computation above).
      translationRow = buildRowTranslationString(translationAas!, rowStart, rowLen);
      const label = options.translation != null
        ? ((options.translation as number) > 0
            ? `+${options.translation}`
            : `${options.translation}`)
        : "+1";
      translationRows = [{ frame: label, row: translationRow }];
    }

    if (options.cdsTranslation) {
      // CDS mode has no fallback reading frame, even in unannotated rows or
      // when every CDS is invalid. Overlapping CDSs keep independent lanes.
      translationRows = [{ frame: "CDS", row: " ".repeat(rowLen) }];
      cdsResiduesByRow.forEach((bucket, lane) => {
        const residues = bucket.get(rowIdx) ?? [];
        if (!residues.length) return;
        while (translationRows.length <= lane) translationRows.push({frame: "CDS", row: " ".repeat(rowLen)});
        const target = translationRows[lane];
        const chars = [...target.row];
        target.cdsResidues = {};
        for (const [offset, residue] of residues) {
          const col = offset - rowStart;
          chars[col] = residue.aminoAcid;
          target.cdsResidues[col] = residue;
        }
        target.row = chars.join("");
      });
      translationRow = translationRows[0].row;
    }

    // ── GC track ─────────────────────────────────────────────────────────────
    // Always compute gcTrack so the DOM element is present in every rendered
    // row. Visibility is controlled by the data-active-tracks CSS attribute on
    // the sequence container, avoiding a full rerender on chip toggle.
    const gcTrack: number[] = buildGcTrackFromPrefix(gcPrefix, totalBases, rowStart, rowLen, effectiveGcWindow);

    rows.push({
      rowIndex: rowIdx,
      startBase: rowStartBase,
      endBase: rowEndBase,
      bases,
      featureSegments: featureSegmentsByRow[rowIdx],
      restrictionSites: restrictionSitesByRow[rowIdx],
      translationRow,
      translationRows,
      gcTrack,
      orfSegments: orfSegmentsByRow[rowIdx],
      primerBindingSites: primerBindingSitesByRow[rowIdx],
      rowBookmarks: bookmarksByRow[rowIdx],
      rangeOffset: rowStart,
    });
  }

  return {
    plasmid,
    rangeStart,
    rangeEnd,
    totalBases,
    rows,
    warnings,
    options: resolvedOpts,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: position within range check
// ────────────────────────────────────────────────────────────────────────────

function restrictionDisplayPosition(site: RestrictionSite, plasmid: Plasmid): number {
  return topStrandCutPos(site, plasmid.length, plasmid.topology) ?? site.position;
}

/**
 * Returns true if `pos` (1-based, absolute) falls within the display range
 * [rangeStart, rangeEnd] (1-based inclusive). Handles wrap-around ranges
 * (rangeStart > rangeEnd on circular plasmids).
 */
function positionInRange(
  pos: number,
  rangeStart: number,
  rangeEnd: number,
  _plasmidLength: number,
  isWrapping: boolean,
): boolean {
  if (!isWrapping) {
    return pos >= rangeStart && pos <= rangeEnd;
  }
  // Wrapping range: [rangeStart, plasmidLength] ∪ [1, rangeEnd]
  return pos >= rangeStart || pos <= rangeEnd;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: coordinate conversions
// ────────────────────────────────────────────────────────────────────────────

/**
 * Convert a 0-based offset into the range sequence back to an absolute
 * 1-based plasmid position.
 */
function rangeOffsetToAbsolute(
  offset: number,
  rangeStart: number,
  plasmidLength: number,
  isWrapping: boolean,
): number {
  if (!isWrapping) {
    return rangeStart + offset;
  }
  // In a wrapping range, positions < (plasmidLength - rangeStart + 1) map to
  // the tail part [rangeStart..plasmidLength]; the rest map to [1..rangeEnd].
  const tailLen = plasmidLength - rangeStart + 1;
  if (offset < tailLen) {
    return rangeStart + offset;
  }
  return offset - tailLen + 1;
}

/**
 * Convert an absolute 1-based plasmid position to a 0-based offset into
 * the range sequence. Returns null if the position is outside the range.
 */
function absoluteToRangeOffset(
  pos: number,
  rangeStart: number,
  plasmidLength: number,
  isWrapping: boolean,
): number | null {
  if (!isWrapping) {
    if (pos < rangeStart) return null;
    return pos - rangeStart;
  }
  // Wrapping range.
  const tailLen = plasmidLength - rangeStart + 1;
  if (pos >= rangeStart) {
    return pos - rangeStart; // in the tail part
  }
  // In the head part [1..rangeEnd].
  return tailLen + pos - 1;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: feature clipping
// ────────────────────────────────────────────────────────────────────────────

interface VisibleFeaturePart {
  startOffset: number;
  endOffset: number;
  isPartStartVisible: boolean;
  isPartEndVisible: boolean;
}

function visibleFeaturePartOffsets(
  feature: Feature,
  rangeStart: number,
  rangeEnd: number,
  plasmidLength: number,
  circular: boolean,
  isWrapping: boolean,
): VisibleFeaturePart[] {
  const parts = getFeatureParts(feature, plasmidLength, circular);
  if (parts.length === 0) return [];

  const visibleParts: VisibleFeaturePart[] = [];
  const addVisiblePart = (
    part: FeaturePart,
    visibleStart: number,
    visibleEnd: number,
    offsetFor: (pos: number) => number,
  ): void => {
    const start = Math.max(part.start, visibleStart);
    const end = Math.min(part.end, visibleEnd);
    if (start > end) return;
    visibleParts.push({
      startOffset: offsetFor(start),
      endOffset: offsetFor(end),
      isPartStartVisible: start === part.start,
      isPartEndVisible: end === part.end,
    });
  };

  if (!isWrapping) {
    for (const part of parts) {
      addVisiblePart(part, rangeStart, rangeEnd, (pos) => pos - rangeStart);
    }
    return visibleParts;
  }

  const tailLen = plasmidLength - rangeStart + 1;
  for (const part of parts) {
    addVisiblePart(part, rangeStart, plasmidLength, (pos) => pos - rangeStart);
    addVisiblePart(part, 1, rangeEnd, (pos) => tailLen + pos - 1);
  }

  return visibleParts;
}

/**
 * Clip a feature to the row's columns. Handles:
 *   - Normal features (start ≤ end)
 *   - Origin-wrapping features (start > end) on circular plasmids
 *   - Origin-wrapping display ranges
 *
 * Returns 0, 1, or 2 FeatureSegment entries (2 if an origin-wrapping feature
 * is split by the origin).
 */
function clipFeatureToRow(
  feature: Feature,
  yamlIndex: number,
  rangeStart: number,
  rangeEnd: number,
  rowStart: number,   // 0-based offset within rangeSeq
  rowLen: number,
  plasmidLength: number,
  circular: boolean,
  isWrapping: boolean,
): FeatureSegment[] {
  // Normalise feature coordinates into "range-relative" 0-based offsets.
  // We do this by listing all "parts" of the feature (1 for normal, 2 for
  // origin-wrapping) and converting each part's [start, end] to range offsets.

  const parts = visibleFeaturePartOffsets(
    feature,
    rangeStart,
    rangeEnd,
    plasmidLength,
    circular,
    isWrapping,
  );
  if (parts.length === 0) return [];

  const result: FeatureSegment[] = [];

  for (const part of parts) {
    // Clip to this row's [rowStart, rowStart + rowLen - 1] in range offsets.
    const segStart = Math.max(part.startOffset, rowStart);
    const segEnd = Math.min(part.endOffset, rowStart + rowLen - 1);
    if (segStart > segEnd) continue;

    result.push({
      feature,
      yamlIndex,
      rowStartCol: segStart - rowStart,
      rowEndCol: segEnd - rowStart,
      isStart: part.isPartStartVisible && segStart === part.startOffset,
      isEnd: part.isPartEndVisible && segEnd === part.endOffset,
      colorVar: colorVarForFeature(yamlIndex),
      colorOverride: feature.color,
    });
  }

  return result;
}

/**
 * The segments one feature draws in `layout`, keyed by row index. This is the
 * clipping `computeLinearLayout` runs for each feature, exposed so a preview of
 * a changed interval (a resize drag) lands on exactly the rows and columns the
 * committed interval will render on, including both sides of the origin.
 */
export function layoutFeatureSegments(
  layout: LinearLayout,
  feature: Feature,
  yamlIndex: number,
): Map<number, FeatureSegment[]> {
  const byRow = new Map<number, FeatureSegment[]>();
  const rows = layout.rows;
  if (rows.length === 0) return byRow;
  const { plasmid, rangeStart, rangeEnd } = layout;
  const circular = plasmid.topology === "circular";
  const isWrapping = circular && rangeStart > rangeEnd;
  // Every row but the last holds `wrap` bases; with one row all offsets land in it.
  const wrap = rows.length > 1 ? rows[0].bases.length : Number.MAX_SAFE_INTEGER;
  const candidateRows = new Set<number>();
  for (const part of visibleFeaturePartOffsets(
    feature,
    rangeStart,
    rangeEnd,
    plasmid.length,
    circular,
    isWrapping,
  )) {
    const first = Math.floor(Math.min(part.startOffset, part.endOffset) / wrap);
    const last = Math.floor(Math.max(part.startOffset, part.endOffset) / wrap);
    for (let rowIdx = Math.max(0, first); rowIdx <= Math.min(rows.length - 1, last); rowIdx++) {
      candidateRows.add(rowIdx);
    }
  }
  for (const rowIdx of candidateRows) {
    const row = rows[rowIdx];
    const segments = clipFeatureToRow(
      feature,
      yamlIndex,
      rangeStart,
      rangeEnd,
      row.rangeOffset,
      row.bases.length,
      plasmid.length,
      circular,
      isWrapping,
    );
    if (segments.length > 0) byRow.set(rowIdx, segments);
  }
  return byRow;
}

/**
 * Decompose a feature into 1 or 2 "parts" (absolute start/end intervals).
 *
 * For normal features: one part [feature.start, feature.end].
 * For origin-wrapping features (feature.start > feature.end): two parts,
 *   [feature.start, plasmidLength] and [1, feature.end].
 *
 * Each part also carries which is the "leading" end (for arrow rendering):
 *   - Strand +1: leading end is the feature.end side
 *   - Strand -1: leading end is the feature.start side
 *   - Strand  0: no leading end
 */
interface FeaturePart {
  start: number; // 1-based absolute
  end: number;   // 1-based absolute
}

function getFeatureParts(feature: Feature, plasmidLength: number, circular: boolean): FeaturePart[] {
  if (feature.start <= feature.end) {
    return [{ start: feature.start, end: feature.end }];
  }
  // Origin-wrapping feature.
  if (!circular) return []; // shouldn't happen after parse validation
  return [
    { start: feature.start, end: plasmidLength },
    { start: 1, end: feature.end },
  ];
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: translation track
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a flat amino-acid array indexed by position in rangeSeq (0-based).
 * Non-first codon positions are ' '. Positions where a codon *starts* get
 * the amino acid character.
 *
 * Frames:
 *   +1 → codon starts at offset 0, 3, 6, ...
 *   +2 → codon starts at offset 1, 4, 7, ...
 *   +3 → codon starts at offset 2, 5, 8, ...
 *   -1 → translate RC, codon starts at last-2, last-5, ... (mapped back)
 *   -2 → translate RC, codon starts at last-3, last-6, ...
 *   -3 → translate RC, codon starts at last-4, last-7, ...
 */
function buildTranslationTrack(rangeSeq: string, frame: 1 | 2 | 3 | -1 | -2 | -3): string[] {
  const track = new Array<string>(rangeSeq.length).fill(" ");
  const len = rangeSeq.length;

  if (frame > 0) {
    // Top strand. Frame 1 = frame 0, Frame 2 = frame 1, Frame 3 = frame 2 (0-based).
    const f0 = frame - 1; // convert to 0-based offset
    const aas = translate(rangeSeq, { frame: f0 as 0 | 1 | 2 });
    for (let i = 0; i < aas.length; i++) {
      track[f0 + i * 3] = aas[i];
    }
  } else {
    // Bottom strand. RC the range, translate, then map positions back.
    // Frame -1 = frame 0 of RC (last base first codon), -2 = frame 1, -3 = frame 2.
    const f0 = (-frame) - 1; // convert to 0-based offset into RC string
    const rc = reverseComplement(rangeSeq);
    const aas = translate(rc, { frame: f0 as 0 | 1 | 2 });
    for (let i = 0; i < aas.length; i++) {
      // Position in RC string where this codon starts.
      const rcCodonStart = f0 + i * 3;
      // Map back to position in rangeSeq: last base of the codon on RC maps to
      // the first base of the codon on the top strand.
      const rangePos = len - rcCodonStart - 1;
      if (rangePos >= 0 && rangePos < len) {
        track[rangePos] = aas[i];
      }
    }
  }

  return track;
}

/**
 * Slice the flat translation track for a single row.
 * Returns a string of length `rowLen` with amino acids at codon-start columns
 * and spaces elsewhere.
 */
function buildRowTranslationString(
  track: string[],
  rowStart: number,
  rowLen: number,
): string {
  return track.slice(rowStart, rowStart + rowLen).join("");
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: GC content sliding-window track
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute a GC fraction sliding-window track for a row.
 *
 * For each base at row offset i (0-based within rangeSeq), compute the GC
 * fraction in a window of size `windowSize` centered on that base. The window
 * is clamped to the boundaries of the full rangeSeq (not just the row), so
 * edge positions naturally use smaller windows.
 *
 * Returns an array of `rowLen` values in [0, 1].
 */
export function buildGcTrack(
  rangeSeq: string,
  rowStart: number,
  rowLen: number,
  windowSize: number,
): number[] {
  return buildGcTrackFromPrefix(
    buildGcPrefix(rangeSeq),
    rangeSeq.length,
    rowStart,
    rowLen,
    windowSize,
  );
}

function buildGcPrefix(rangeSeq: string): Uint32Array {
  const prefix = new Uint32Array(rangeSeq.length + 1);
  for (let i = 0; i < rangeSeq.length; i++) {
    const code = rangeSeq.charCodeAt(i) & ~32;
    prefix[i + 1] = prefix[i] + (code === 71 || code === 67 || code === 83 ? 1 : 0);
  }
  return prefix;
}

function buildGcTrackFromPrefix(
  gcPrefix: Uint32Array,
  seqLen: number,
  rowStart: number,
  rowLen: number,
  windowSize: number,
): number[] {
  const halfW = Math.floor(windowSize / 2);
  const track: number[] = new Array(rowLen);

  for (let col = 0; col < rowLen; col++) {
    const absI = rowStart + col;
    const winStart = Math.max(0, absI - halfW);
    const winEnd = Math.min(seqLen - 1, absI + halfW);
    const gc = gcPrefix[winEnd + 1] - gcPrefix[winStart];
    const total = winEnd - winStart + 1;
    track[col] = total > 0 ? gc / total : 0;
  }

  return track;
}
