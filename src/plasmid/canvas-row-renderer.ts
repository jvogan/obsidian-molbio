/**
 * canvas-row-renderer.ts — Pure canvas painter for a single linear sequence row.
 *
 * Paints: position-number prefix, base characters (top strand), complement strand.
 * Does NOT paint features, restriction sites, ORF boxes, GC cells, or overlays —
 * all of those remain DOM elements.
 *
 * The function is side-effect free beyond drawing to the canvas. No event
 * listeners are attached. The canvas element itself must be created by the caller.
 *
 * Hi-DPI handling: sets canvas physical dimensions to css * dpr and calls
 * ctx.scale(dpr, dpr) once so all drawing coordinates use CSS pixels.
 *
 * charWidth contract: after a successful paint, the measured character width (CSS
 * pixels) is stored on the canvas as `canvas.dataset.charWidth`.  Overlay div
 * builders (feature tracks, restriction ticks) must read this value and use pixel
 * math rather than `ch` units so that their positions are pixel-perfect relative
 * to the canvas text.  This is the critical alignment seam.
 */

import type { LinearRow } from "./linear-layout";
import { complement as complementSeq } from "./bio";
// Memoize per-row complement strings. `paintCanvasRow` runs on
// every selection change, scroll-triggered repaint, search highlight update,
// etc. Without the cache, each repaint would re-allocate the complement string (one Uint8Array
// + TextDecoder pass per 60bp row × N rows × every paint). The PerRowCache
// helper holds entries in a WeakMap keyed by LinearRow identity — rows GC
// freely the moment their layout is dropped.
import { PerRowCache } from "../util/per-row-cache";

const COMPLEMENT_CACHE = new PerRowCache<LinearRow, string>();
function getRowComplement(row: LinearRow): string {
  return COMPLEMENT_CACHE.getOrCompute(row, () => complementSeq(row.bases));
}

// Obsidian's app.css expands --font-monospace from two optional overrides,
// both named "??" until configured, followed by the platform defaults.
export function sequenceCanvasFontFamily(family: string): string {
  return family.split(/,(?=(?:[^"']|"[^"]*"|'[^']*')*$)/)
    .map(part => part.trim())
    .filter(part => part && !/^["']?\?\?["']?$/.test(part))
    .join(", ") || "monospace";
}

const contextFonts = new WeakMap<CanvasRenderingContext2D, { requested: string; resolved: string }>();
function setRowFont(ctx: CanvasRenderingContext2D, font: string): void {
  const cached = contextFonts.get(ctx);
  // Checking the actual context also detects backing-store resets/context loss.
  if (cached?.requested === font && cached.resolved === ctx.font) return;
  ctx.font = font;
  contextFonts.set(ctx, { requested: font, resolved: ctx.font });
}

const documentMetrics = new WeakMap<Document, { ctx: CanvasRenderingContext2D | null; widths: Map<string, number> }>();
function measureRowPitch(canvas: HTMLCanvasElement, font: string): number {
  const doc = canvas.ownerDocument;
  let metrics = documentMetrics.get(doc);
  if (!metrics) {
    metrics = { ctx: doc.createElement("canvas").getContext("2d"), widths: new Map() };
    documentMetrics.set(doc, metrics);
    // A downloaded font can change pitch without changing its descriptor.
    doc.fonts?.addEventListener("loadingdone", () => metrics!.widths.clear());
  }
  const cached = metrics.widths.get(font);
  if (cached !== undefined) return cached;
  if (!metrics.ctx) return 8;
  setRowFont(metrics.ctx, font);
  const measured = metrics.ctx.measureText("A").width;
  const width = Number.isFinite(measured) && measured > 0 ? measured : 8;
  if (metrics.widths.size >= 64) metrics.widths.delete(metrics.widths.keys().next().value!);
  metrics.widths.set(font, width);
  return width;
}

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/**
 * Row-level search highlight, mirroring the internal RowSearchHighlight in
 * linear-render.ts but exported here for use in the options type.
 */
export interface CanvasRowSearchHighlight {
  /** 0-based column within the row (matches base index). */
  startCol: number;
  endCol: number;
  /** If true, this is the "active" (primary) match. */
  active: boolean;
}

/**
 * Resolved per-row CSS custom properties shared across a canvas paint frame.
 */
export interface CanvasRowPalette {
  baseColors: Record<string, string>;
  textColor: string;
  selectionColor: string;
  searchMatchColor: string;
  searchActiveColor: string;
  gcHigh: string;
  gcMid: string;
  gcLow: string;
}

/**
 * Options for `paintCanvasRow`. The caller is responsible for providing all
 * metrics — the function does not read DOM geometry.
 */
export interface CanvasRowPaintOptions {
  /** Measured CSS width of the row, supplied by its ResizeObserver entry. */
  cssWidth: number;

  /**
   * Measured width of one monospace character, in CSS pixels.
   * Use 0 to let the renderer measure it from the font (measureText("A")),
   * and then read back `canvas.dataset.charWidth` after the call.
   */
  charWidth: number;

  /**
   * Total CSS pixel height of the row canvas.  Should match the CSS height of
   * the `.molbio-seq-bases-line` element so overlays sit flush.
   */
  lineHeight: number;

  /**
   * Full font descriptor string, e.g. `"12px var(--font-monospace)"`.
   * Must be set before calling so `measureText` reflects the actual render font.
   */
  font: string;

  /**
   * When true the complement strand is drawn below the top-strand bases.
   * The complement row is placed at `lineHeight` offset from the top.
   */
  complementVisible: boolean;

  /**
   * Theme variant — controls which CSS variables are resolved for base colors.
   * Currently only affects which fallback hex values are used when
   * getComputedStyle is unavailable (headless / test contexts).
   */
  theme?: "default" | "mono" | "freshtech";

  // ── Selection state (can be -1 to indicate "no selection") ─────────────

  /** range-offset of selection lo bound inclusive, or -1. */
  selLo: number;
  /** range-offset of selection hi bound inclusive, or -1. */
  selHi: number;
  /**
   * Optional SECONDARY (wrap-tail) selection segment for an
   * origin-spanning feature whose two halves are disjoint in offset space.
   * range-offset bounds inclusive, or -1/omitted for every other selection.
   */
  selTailLo?: number;
  selTailHi?: number;

  // ── Search highlight state ──────────────────────────────────────────────

  /** Search highlights to overlay on each displayed strand. */
  searchHighlights: CanvasRowSearchHighlight[];

  // ── Feature-hover band state ─────────────────────────────

  /**
   * Pale neutral wash painted BEHIND selection + search over the bases of the
   * currently-hovered feature (top strand only).  One rect per row-segment;
   * empty/omitted means nothing is hovered.  Reuses the search-highlight shape
   * for convenience (the `active` flag is ignored).
   */
  hoverBands?: CanvasRowSearchHighlight[];

  /** When true, A/T/G/C glyphs use text color instead of per-base colors. */
  neutralBaseGlyphs?: boolean;

  /**
   * Pre-resolved palette for batched row paints so CSS custom properties are
   * read once per frame instead of once per row.
   */
  palette?: CanvasRowPalette;

  // ── GC rail ──────────────────────────────────────────────────

  /**
   * When true, paint the GC rail below the base/complement lines.
   * Requires `gcCellValues` and `gcTrackY` to be set.
   */
  showGcTrack?: boolean;

  /**
   * Per-base GC fraction values (0..1), one per column.
   * Mirrors the DOM `buildGcTrackLine` input — values outside 0..1 are clamped.
   */
  gcCellValues?: number[];

  /**
   * CSS-pixel Y offset (from canvas top) where the GC band should start.
   * Typically = singleLineHeight * totalLines (below bases + optional complement).
   */
  gcTrackY?: number;

  /**
   * CSS-pixel height of the GC band. Mirrors the DOM `.molbio-seq-gc-track`
   * height. Defaults to a quiet 6px rail if omitted.
   */
  gcTrackHeight?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal constants
// ────────────────────────────────────────────────────────────────────────────

/** Number of characters in the position-number prefix: 5 digit gutter + 1 space. */
const PREFIX_CHARS = 6;
/** Position labels use the first 5 columns; column 6 is a real gutter before bases. */
const POSITION_NUMBER_CHARS = PREFIX_CHARS - 1;

/**
 * Alpha for the feature-hover base band.  Calm and clearly weaker
 * than the selection rect (≈0.35) so a transient hover never competes with a
 * committed selection.  Painted from --text-normal, so it stays neutral (and
 * mono-safe) in every theme.
 */
const HOVER_BAND_ALPHA = 0.18;

/**
 * Fallback base colors per theme for headless/test contexts where
 * getComputedStyle is unavailable. Mirrors the CSS `[data-base]` color rules.
 */
const FALLBACK_COLORS: Record<string, Record<string, string>> = {
  default: { A: "#1a7a38", T: "#c42020", G: "#9a7a10", C: "#1e6abf", N: "#888888" },
  mono:    { A: "#171717", T: "#383838", G: "#555555", C: "#707070", N: "#777777" },
  freshtech: { A: "#56c46e", T: "#e84848", G: "#4d9ef7", C: "#f5a623", N: "#888888" },
};

/**
 * CSS variable names that map to per-base colors.
 * Mirrors the `styles.css` variables.
 */
const BASE_CSS_VARS: Record<string, string> = {
  A: "--molbio-base-a",
  T: "--molbio-base-t",
  G: "--molbio-base-g",
  C: "--molbio-base-c",
  N: "--molbio-base-n",
};

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Resolve all canvas row CSS custom properties once for a paint scope and theme.
 * Prefers element-scoped values over body and :root defaults so theme overrides
 * on `.molbio-seq-root` resolve accurately while performing at most three
 * `getComputedStyle` calls.
 */
export function resolveCanvasRowPalette(
  scope: Element | null,
  theme: "default" | "mono" | "freshtech" = "default",
): CanvasRowPalette {
  let bodyStyle: CSSStyleDeclaration | null = null;
  let rootStyle: CSSStyleDeclaration | null | undefined;
  let scopeStyle: CSSStyleDeclaration | null = null;
  try {
    if (typeof document !== "undefined" && document.body) {
      bodyStyle = getComputedStyle(document.body);
    }
  } catch { /* headless/test fallback */ }
  const getRootStyle = (): CSSStyleDeclaration | null => {
    if (rootStyle !== undefined) return rootStyle;
    try {
      rootStyle = typeof document !== "undefined" && document.documentElement
        ? getComputedStyle(document.documentElement)
        : null;
    } catch {
      rootStyle = null;
    }
    return rootStyle;
  };
  if (scope) {
    try {
      scopeStyle = getComputedStyle(scope);
    } catch { /* fall through to body/root resolution */ }
  }
  const readVar = (varName: string, fallback: string): string => {
    const bodyVal = bodyStyle?.getPropertyValue(varName).trim();
    if (bodyVal) return bodyVal;
    const rootVal = getRootStyle()?.getPropertyValue(varName).trim();
    return rootVal || fallback;
  };
  const readScopedVar = (varName: string, fallback: string): string => {
    const scopedVal = scopeStyle?.getPropertyValue(varName).trim();
    if (scopedVal) return scopedVal;
    return readVar(varName, fallback);
  };

  const fallback = FALLBACK_COLORS[theme] ?? FALLBACK_COLORS["default"];
  const baseColors: Record<string, string> = {};
  for (const [base, varName] of Object.entries(BASE_CSS_VARS)) {
    baseColors[base] = readScopedVar(varName, fallback[base] || "#888888");
  }
  return {
    baseColors,
    textColor: readScopedVar("--text-normal", "#cccccc"),
    selectionColor: readScopedVar("--molbio-selection-bg", "rgba(100,149,237,0.35)"),
    searchMatchColor: readScopedVar("--molbio-search-match-bg", "rgba(255,200,0,0.35)"),
    searchActiveColor: readScopedVar("--molbio-search-active-bg", "rgba(255,120,0,0.55)"),
    gcHigh: readScopedVar("--molbio-gc-high", "#6f7680"),
    gcMid: readScopedVar("--molbio-gc-mid", "#a8afb8"),
    gcLow: readScopedVar("--molbio-gc-low", "#d7dbe0"),
  };
}

/**
 * Map a GC fraction (0..1) to its pre-resolved bucket color.
 */
function gcBucketColor(frac: number, palette: CanvasRowPalette): string {
  if (frac > 0.6) return palette.gcHigh;
  if (frac >= 0.4) return palette.gcMid;
  return palette.gcLow;
}

// ────────────────────────────────────────────────────────────────────────────
// Main export
// ────────────────────────────────────────────────────────────────────────────

export interface PreparedCanvasRow {
  allocate(): void;
  setFont(): void;
  /** The row's DOM writes; returns the character width. */
  size(): number;
  paint(): number;
}

/**
 * Read row colors and font metrics without writing row styles. For a frame,
 * prepare all rows, allocate all backing stores, set all fonts, size all
 * rows, then paint. Sizing writes the canvas's CSS size and publishes
 * dataset.charWidth for the DOM annotation overlays; painting (which sizes
 * first if it has not) clears the previous pixels and draws, returning the
 * character width in CSS pixels. Chromium lays the page out for fillText
 * after any style write, so a frame that sizes every row first lays out once.
 */
export function prepareCanvasRow(
  canvas: HTMLCanvasElement,
  row: LinearRow,
  opts: CanvasRowPaintOptions,
): PreparedCanvasRow {
  const dpr = window.devicePixelRatio || 1;
  const theme = opts.theme ?? "default";

  // ── 1. Resolve colors ──────────────────────────────────────────────────────
  const palette = opts.palette ?? resolveCanvasRowPalette(canvas, theme);
  const {
    baseColors,
    textColor,
    selectionColor,
    searchMatchColor,
    searchActiveColor,
  } = palette;

  // ── 2. Acquire canvas context ───────────────────────────────────────────────
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    // Null context (headless / GPU lost) — caller should fall back to DOM path.
    return { allocate() {}, setFont() {}, size: () => opts.charWidth || 8, paint: () => opts.charWidth || 8 };
  }

  // ── 3. Determine row height ─────────────────────────────────────────────────
  // lineHeight = height for ONE strand line.  Canvas may need to hold two.
  // When GC track is painted on canvas, extend the canvas height to
  // include the GC rail plus its top margin (2px).
  const singleLineHeight = opts.lineHeight;
  const totalLines = opts.complementVisible ? 2 : 1;
  const gcBandHeight = (opts.showGcTrack && opts.gcCellValues && opts.gcTrackY != null)
    ? (opts.gcTrackHeight ?? 6) + 2
    : 0;
  const cssHeight = singleLineHeight * totalLines + gcBandHeight;

  // ── 4. Set canvas physical size (DPR-aware) ─────────────────────────────────
  const availableCssWidth = opts.cssWidth;

  // Early-out when the canvas (or its parent) has not laid out yet — a 0-width
  // canvas would silently produce a blank paint and starve overlay builders of
  // a valid charWidth. Caller should reschedule when layout completes.
  if (!Number.isFinite(availableCssWidth) || availableCssWidth <= 0) {
    return { allocate() {}, setFont() {}, size: () => opts.charWidth || 8, paint: () => opts.charWidth || 8 };
  }

  // Measure before allocating the backing store. Size the backing store to the
  // rendered prefix and bases rather than the full lane width so horizontal
  // pane resizes do not reallocate transparent right-side whitespace.
  let charWidth = opts.charWidth;
  if (charWidth <= 0) charWidth = measureRowPitch(canvas, opts.font);
  if (!Number.isFinite(charWidth) || charWidth <= 0) charWidth = 8;
  const contentCssWidth = Math.ceil((PREFIX_CHARS + row.bases.length) * charWidth);
  const cssWidth = contentCssWidth > 0 ? contentCssWidth : availableCssWidth;

  const physW = Math.round(cssWidth * dpr);
  const physH = Math.round(cssHeight * dpr);
  // Preparation only reads. Allocate every row's backing store together,
  // then set every font, then size every row, then paint with no write between.
  let sized = false;
  const prepared: PreparedCanvasRow = {
    allocate() {
      if (canvas.width !== physW || canvas.height !== physH) {
        canvas.width = physW;
        canvas.height = physH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    setFont() {
      setRowFont(ctx, opts.font);
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
    },
    size() {
      if (sized) return charWidth;
      sized = true;
      const cssWidthValue = `${cssWidth}px`;
      const cssHeightValue = `${cssHeight}px`;
      if (canvas.style.width !== cssWidthValue) canvas.style.width = cssWidthValue;
      if (canvas.style.height !== cssHeightValue) canvas.style.height = cssHeightValue;

      const charWidthStr = String(charWidth);
      const lineHeightStr = String(singleLineHeight);
      const complementVisibleStr = opts.complementVisible ? "true" : "false";
      const metricsChanged =
        canvas.dataset.charWidth !== charWidthStr
        || canvas.dataset.lineHeight !== lineHeightStr
        || canvas.dataset.complementVisible !== complementVisibleStr
        || canvas.dataset.topStrandTop !== "0";

      if (metricsChanged) {
        // Store on the element so overlay builders can pick it up.
        canvas.dataset.charWidth = charWidthStr;
        canvas.dataset.lineHeight = lineHeightStr;
        canvas.dataset.topStrandTop = "0";
        canvas.dataset.topStrandBottom = lineHeightStr;
        canvas.dataset.complementVisible = complementVisibleStr;
        if (opts.complementVisible) {
          canvas.dataset.bottomStrandTop = lineHeightStr;
          canvas.dataset.bottomStrandBottom = String(singleLineHeight * 2);
        } else {
          delete canvas.dataset.bottomStrandTop;
          delete canvas.dataset.bottomStrandBottom;
        }

        // Notify overlay builders when canvas pitch, line height, or strand count changes.
        try {
          canvas.dispatchEvent(
            new CustomEvent("molbio:charwidth-ready", {
              detail: {
                charWidth,
                lineHeight: singleLineHeight,
                complementVisible: opts.complementVisible,
              },
              bubbles: true,
            }),
          );
        } catch { /* non-DOM / test context — ignore */ }
      }
      return charWidth;
    },
    paint() {
      prepared.size();

      // ── 7. Clear ─────────────────────────────────────────────────────────────────
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      // ── 8. Paint helper (used for both strands) ─────────────────────────────────
      const paintStrand = (
        seq: string,
        rowRangeOffset: number,   // range-offset of seq[0] in the full sequence
        yLine: number,            // top CSS-pixel of this line
        isComplement: boolean,
      ): void => {
        const lineY = yLine + singleLineHeight / 2;  // vertical midpoint for text

        // ── 8·0. Draw feature-hover band (bottom layer, top strand only) ─────────
        // A pale neutral wash over the hovered feature's bases. Drawn
        // first so the selection rect, search highlights and glyphs all sit on top.
        // Color = --text-normal at low alpha → neutral (no chroma) in every theme,
        // including Monotone, so it needs no per-theme branch.
        if (!isComplement && opts.hoverBands && opts.hoverBands.length > 0) {
          const prevAlpha = ctx.globalAlpha;
          ctx.globalAlpha = HOVER_BAND_ALPHA;
          ctx.fillStyle = textColor;
          for (const band of opts.hoverBands) {
            const bandX = (PREFIX_CHARS + band.startCol) * charWidth;
            const bandW = (band.endCol - band.startCol + 1) * charWidth;
            ctx.fillRect(bandX, yLine, bandW, singleLineHeight);
          }
          ctx.globalAlpha = prevAlpha;
        }

        // ── 8a. Draw selection rect (behind text) ────────────────────────────────
        const drawSelRect = (lo: number, hi: number): void => {
          if (lo < 0 || hi < 0) return;
          const rowEnd = rowRangeOffset + seq.length - 1;
          if (rowRangeOffset > hi || rowEnd < lo) return;
          const selStart = Math.max(rowRangeOffset, lo) - rowRangeOffset;
          const selEnd   = Math.min(rowEnd, hi)        - rowRangeOffset;
          const selX = (PREFIX_CHARS + selStart) * charWidth;
          const selW = (selEnd - selStart + 1) * charWidth;
          ctx.fillStyle = selectionColor;
          ctx.fillRect(selX, yLine, selW, singleLineHeight);
        };
        // ── 8b. Draw search-highlight rects behind either displayed strand ──────
        if (opts.searchHighlights.length > 0) {
          for (const hl of opts.searchHighlights) {
            const hlX = (PREFIX_CHARS + hl.startCol) * charWidth;
            const hlW = (hl.endCol - hl.startCol + 1) * charWidth;
            ctx.fillStyle = hl.active ? searchActiveColor : searchMatchColor;
            ctx.fillRect(hlX, yLine, hlW, singleLineHeight);
          }
        }
        drawSelRect(opts.selLo, opts.selHi);
        // Secondary wrap-tail segment of an origin-spanning selection.
        drawSelRect(opts.selTailLo ?? -1, opts.selTailHi ?? -1);

        // ── 8c. Draw position-number prefix ─────────────────────────────────────
        let lastFillStyle = "";
        if (!isComplement) {
          ctx.fillStyle = textColor;
          lastFillStyle = textColor;
          ctx.textAlign = "right";
          ctx.fillText(String(row.startBase), POSITION_NUMBER_CHARS * charWidth, lineY);
          ctx.textAlign = "left";
        }

        // ── 8d. Draw base characters ─────────────────────────────────────────────
        // Minimize ctx.fillStyle changes while keeping exact per-column x coordinates.
        if (opts.neutralBaseGlyphs) {
          for (let col = 0; col < seq.length; col++) {
            const code = seq.charCodeAt(col);
            const isCanonical =
              code === 65 || code === 97
              || code === 84 || code === 116
              || code === 71 || code === 103
              || code === 67 || code === 99;
            const color = isCanonical ? textColor : (baseColors[seq[col].toUpperCase()] ?? textColor);
            if (color !== lastFillStyle) {
              ctx.fillStyle = color;
              lastFillStyle = color;
            }
            ctx.fillText(seq[col], (PREFIX_CHARS + col) * charWidth, lineY);
          }
        } else {
          let drawn = 0;
          const drawCanonicalBucket = (upperCode: number, lowerCode: number, color: string): void => {
            let active = false;
            for (let col = 0; col < seq.length; col++) {
              const code = seq.charCodeAt(col);
              if (code !== upperCode && code !== lowerCode) continue;
              if (!active) {
                if (color !== lastFillStyle) {
                  ctx.fillStyle = color;
                  lastFillStyle = color;
                }
                active = true;
              }
              ctx.fillText(seq[col], (PREFIX_CHARS + col) * charWidth, lineY);
              drawn++;
            }
          };
          drawCanonicalBucket(65, 97, baseColors["A"] ?? textColor);
          drawCanonicalBucket(84, 116, baseColors["T"] ?? textColor);
          drawCanonicalBucket(71, 103, baseColors["G"] ?? textColor);
          drawCanonicalBucket(67, 99, baseColors["C"] ?? textColor);
          if (drawn < seq.length) {
            for (let col = 0; col < seq.length; col++) {
              const code = seq.charCodeAt(col);
              if (
                code === 65 || code === 97
                || code === 84 || code === 116
                || code === 71 || code === 103
                || code === 67 || code === 99
              ) continue;
              const color = baseColors[seq[col].toUpperCase()] ?? textColor;
              if (color !== lastFillStyle) {
                ctx.fillStyle = color;
                lastFillStyle = color;
              }
              ctx.fillText(seq[col], (PREFIX_CHARS + col) * charWidth, lineY);
            }
          }
        }
      };

      // ── 9. Paint top strand ──────────────────────────────────────────────────────
      paintStrand(row.bases, row.rangeOffset, 0, false);

      // ── 10. Paint complement strand if visible ───────────────────────────────────
      if (opts.complementVisible) {
        // Re-use the per-row cached complement string. See module
        // top — keyed by LinearRow identity through a WeakMap so eviction is free.
        const comp = getRowComplement(row);
        paintStrand(comp, row.rangeOffset, singleLineHeight, true);
      }

      // ── 11. Paint GC rail ─────────────────────────────────────────────
      // Only paints when opts.showGcTrack is true, gcCellValues is provided, and
      // gcTrackY is a valid number. The color logic mirrors gcFracToColor() in
      // linear-render.ts. Keep this as a quiet analysis rail, not a full heatmap.
      if (opts.showGcTrack && opts.gcCellValues && opts.gcTrackY != null) {
        const gcValues = opts.gcCellValues;
        const numCells = gcValues.length;
        if (numCells > 0) {
          const gcH = opts.gcTrackHeight ?? 6;
          const gcY = opts.gcTrackY + 2;  // +2px for margin-top matching DOM .molbio-seq-gc-track
          ctx.globalAlpha = 0.32;
          let runStart = 0;
          let runColor = gcBucketColor(gcValues[0], palette);
          for (let i = 1; i <= numCells; i++) {
            const nextColor = i < numCells ? gcBucketColor(gcValues[i], palette) : "";
            if (nextColor === runColor) continue;
            ctx.fillStyle = runColor;
            ctx.fillRect((PREFIX_CHARS + runStart) * charWidth, gcY, (i - runStart) * charWidth, gcH);
            runStart = i;
            runColor = nextColor;
          }
          ctx.globalAlpha = 1;
        }
      }

      return charWidth;
    },
  };
  return prepared;
}

/** Immediate single-row paint for callers without a batched frame. */
export function paintCanvasRow(canvas: HTMLCanvasElement, row: LinearRow, opts: CanvasRowPaintOptions): number {
  const prepared = prepareCanvasRow(canvas, row, opts);
  prepared.allocate();
  prepared.setFont();
  return prepared.paint();
}

// ────────────────────────────────────────────────────────────────────────────
// Availability check
// ────────────────────────────────────────────────────────────────────────────

/**
 * Returns true if canvas 2D rendering is available in the current environment.
 * Used by renderRow() to decide whether to take the canvas branch.
 */
export function canvasContextAvailable(): boolean {
  try {
    const probe = document.createElement("canvas");
    return probe.getContext("2d") !== null;
  } catch {
    return false;
  }
}
