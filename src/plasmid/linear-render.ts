/**
 * linear-render.ts — turn a `LinearLayout` into a DOM tree.
 *
 * This module knows nothing about bio or math. It receives a fully-computed
 * `LinearLayout` and builds an HTML + inline-SVG representation of the linear
 * sequence view.
 *
 * Layout hierarchy (per row):
 *   .molbio-seq-row-container        ← virtualization wrapper (always in DOM)
 *     .molbio-seq-row-placeholder    ← skeleton div when row is virtualized
 *     — or —
 *     .molbio-seq-row                ← full row content when materialized
 *       .molbio-seq-feature-track   ← feature boxes (if any in row)
 *       .molbio-seq-primer-track    ← library primer bars (if any in row)
 *       .molbio-seq-ruler           ← position ticks
 *       .molbio-seq-restrict-track  ← enzyme labels on the top strand (if any in row)
 *       .molbio-seq-bases-line      ← position number + bases
 *       .molbio-seq-translation     ← amino acid track (if translation requested)
 *       .molbio-seq-gc-track        ← GC content rail (if gc: true)
 *
 * All non-dynamic styles live in styles.css under the "Linear sequence view"
 * section. Truly dynamic properties (computed position/width/color
 * per element) remain as inline styles.
 *
 * Interactivity:
 *   - Click and drag on base characters to select a range. Selected bases are
 *     highlighted with a .molbio-seq-selected CSS class.
 *   - Click on a feature box to select the feature's entire range.
 *   - A floating info bar shows "{N} bp selected · {start}..{end} · GC {gc}%"
 *     plus Copy and Copy RC buttons.
 *   - Selection is stored in the render closure (no globals). Clicking outside
 *     the selected range clears the selection.
 *
 * Virtualization:
 *   - IntersectionObserver with rootMargin "600px 0px" watches every container.
 *   - On intersect: materialize the row (replace placeholder with full content).
 *   - On leave: virtualize (replace content with placeholder), unless sticky.
 *   - Sticky rows (selection, search matches, keyboard focus) always stay
 *     materialized regardless of intersection state.
 */

import { observeAction } from "../view/observe-action";
import { safeErrorMessage } from "../util/safe-error";
import { isMacOS } from "../util/platform";
import { featureDisplayKey, resolveDisplayedFeatureIndex } from "./feature-display-identity";
import type { LinearLayout, LinearRow, FeatureSegment, LinearRestrictionSite, OrfSegment, RowPrimerBindingSite, RowBookmark } from "./linear-layout";
import { layoutFeatureSegments } from "./linear-layout";
import { previewFeatureResize } from "./feature-direct-manipulation";
import { formatBp, formatBpRange } from "./format-range";
import { describeFrameTrackLabel, displayFrameLabel, displayFrameText, translationModeOptions } from "./translation-labels";
import { truncateName } from "./linear-legend";
import { nameInkCentreDyEm } from "../util/graphemes";
import {
  gcContent,
  reverseComplement,
  complement as complementSeq,
  translate,
  translateCds,
  featureSequence,
  plainTranslationRules,
  translatedResidueCount,
  translateFeatureForAction,
  type FeatureTranslation,
} from "./bio";
import { emitFasta } from "./fasta-export";
import { tmNearestNeighbor } from "./primer";
import type { Feature } from "./types";
import { colorVarForFeature, colorVarForType, ownColorAsStrongAsType } from "./colors";
import { hashPinnedDna, MAX_PINS_PER_FILE, resolvePinnedCds, type StoredFileTranslationPins, type StoredTranslationPin } from "./translation-pins";

/**
 * Minimum sequence length for the Workbench's canvas row renderer. Below this
 * size the DOM renderer avoids canvas setup overhead; at and above it, canvas
 * keeps the materialized sequence rows substantially lighter.
 */
export const CANVAS_MIN_PLASMID_LENGTH = 500;

export function shouldUseCanvasRendererForLength(length: number, enabled: boolean): boolean {
  return enabled && Number.isFinite(length) && length >= CANVAS_MIN_PLASMID_LENGTH;
}
import type { SequenceEditIntent, SequenceEditRequest } from "./sequence-edit";
import { normalizeSequenceEditInput, previewSequenceEdit, typedReplaceRequest } from "./sequence-edit";
import { resolveFeatureShape } from "./feature-shapes";
import { formatFeatureTypeLabel } from "./feature-types";
import {
  assignFeatureLanes,
  featureDisplayId,
  featureStackAriaLabel,
  sortFeatureStackMembers,
  type FeatureStackMember,
  type LaneAssignment,
} from "./feature-stack";
import * as Obsidian from "obsidian";
import type { App } from "obsidian";
import { openFeatureStackPicker, type FeatureStackPickerAction, type FeatureStackPickerHandle } from "../view/feature-stack-picker";
import { confirmDialog, featureDeleteMessage } from "../view/modal-utils";
import { escapeClosedMenu, keepMenuAboveBar, trackWorkbenchMenu } from "../view/workbench-menu-escape";
import { queueAlignmentPrefill } from "../view/alignment-prefill";
import { resolveMolBioCommandId } from "../plugin-id";
import {
  getSequenceSelectionDescriptor,
  type SequenceSelectionActionId,
} from "../view/workbench-action-vocabulary";
import {
  prepareCanvasRow,
  resolveCanvasRowPalette,
  sequenceCanvasFontFamily,
  canvasContextAvailable,
  type CanvasRowPaintOptions,
  type CanvasRowPalette,
  canvasRowCssWidth,
  type CanvasRowSearchHighlight,
  isSearchHitSelected,
} from "./canvas-row-renderer";
import { rowSelectionPaintSignature } from "./selection-paint";

export { rowSelectionPaintSignature } from "./selection-paint";

// ────────────────────────────────────────────────────────────────────────────
// Canvas-hybrid helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Read the canvas-measured charWidth (px) for a row container.
 * Used by hit-test + resize-handle code paths that need this width but
 * cannot query a `.molbio-seq-base-char` span (canvas rows have no such span).
 * Returns NaN if the canvas hasn't painted yet or the row is a DOM path.
 */
function getCanvasCharWidth(rowContainer: HTMLElement): number {
  const canvas = rowContainer.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");
  const raw = canvas?.dataset.charWidth;
  if (!raw) return NaN;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

const SEQUENCE_BASE_PREFIX_CHARS = 6;
const CANVAS_BASE_PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;

export function canvasBaseStripGeometry(
  lineLeft: number,
  lineWidth: number,
  baseCount: number,
  charWidth: number,
): { left: number; width: number } {
  if (Number.isFinite(charWidth) && charWidth > 0) {
    return {
      left: lineLeft + CANVAS_BASE_PREFIX_CHARS * charWidth,
      width: Math.max(baseCount, 1) * charWidth,
    };
  }
  return {
    left: lineLeft,
    width: lineWidth,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Canvas overlay alignment helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Apply pixel-accurate left/width positioning to an overlay element.
 *
 * When canvas is active (cw > 0), uses pixel math derived from the canvas-
 * measured charWidth so overlay divs align exactly with canvas characters.
 * Falls back to `ch` units when cw is NaN/0 (DOM path or canvas not yet painted).
 *
 * @param el       - The overlay element to position.
 * @param leftCols - Column count from the left edge (PREFIX_CHARS + startCol).
 * @param widthCols - Number of columns wide (0 to skip setting width).
 * @param cw       - Canvas charWidth in CSS pixels, or NaN to use ch units.
 * @param charEm   - The CHAR_EM multiplier used for the ch fallback.
 */
function applyOverlayPosition(
  el: HTMLElement,
  leftCols: number,
  widthCols: number,
  cw: number,
  charEm: number,
): void {
  if (Number.isFinite(cw) && cw > 0) {
    el.style.left = `${leftCols * cw}px`;
    if (widthCols > 0) el.style.width = `${widthCols * cw}px`;
  } else {
    el.style.left = `${leftCols * charEm}ch`;
    if (widthCols > 0) el.style.width = `${widthCols * charEm}ch`;
  }
}

function clearCanvasOverlayPositionPending(el: HTMLElement): void {
  delete el.dataset.canvasPositionPending;
  delete el.dataset.canvasLeftCols;
  delete el.dataset.canvasWidthCols;
}

function rememberCanvasOverlayAnchor(el: HTMLElement, leftCols: number, widthCols: number): void {
  el.dataset.canvasAnchorLeftCols = String(leftCols);
  el.dataset.canvasAnchorWidthCols = String(widthCols);
}

function markCanvasOverlayPositionPending(el: HTMLElement, leftCols: number, widthCols: number): void {
  el.dataset.canvasPositionPending = "true";
  el.dataset.canvasLeftCols = String(leftCols);
  el.dataset.canvasWidthCols = String(widthCols);
  rememberCanvasOverlayAnchor(el, leftCols, widthCols);
}

function applyCanvasRestrictionOverlayLane(
  el: HTMLElement,
  canvas: HTMLCanvasElement,
  strand: "top" | "bottom",
): void {
  const lineHeight = Number.parseFloat(canvas.dataset.lineHeight ?? "NaN");
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    el.dataset.canvasLanePending = "true";
    el.dataset.canvasLaneStrand = strand;
    return;
  }

  const complementVisible = canvas.dataset.complementVisible === "true";
  if (strand === "bottom" && !complementVisible) {
    el.hide();
    el.dataset.restrictCanvasStrandHidden = "true";
    el.dataset.canvasLaneStrand = strand;
    delete el.dataset.canvasLanePending;
    return;
  }

  const top = strand === "bottom"
    ? Number.parseFloat(canvas.dataset.bottomStrandTop ?? String(lineHeight))
    : Number.parseFloat(canvas.dataset.topStrandTop ?? "0");
  el.style.removeProperty("display");
  el.style.top = `${Number.isFinite(top) ? top : 0}px`;
  el.style.height = `${lineHeight}px`;
  el.classList.add("molbio-seq-canvas-lane-placed");
  el.dataset.canvasLaneStrand = strand;
  delete el.dataset.canvasLanePending;
  delete el.dataset.restrictCanvasStrandHidden;
}

function realignCanvasRestrictionCutLanes(
  canvas: HTMLCanvasElement,
  rowOverride?: HTMLElement,
): void {
  const rowEl = rowOverride ?? canvas.closest<HTMLElement>(".molbio-seq-row");
  if (!rowEl) return;
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-restrict-cut-region--canvas").forEach((el) => {
    const strand = el.dataset.restrictCutSide === "bottom" ? "bottom" : "top";
    applyCanvasRestrictionOverlayLane(el, canvas, strand);
  });
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-restrict-recognition-region--canvas").forEach((el) => {
    const strand = el.dataset.restrictCutSide === "bottom" ? "bottom" : "top";
    applyCanvasRestrictionOverlayLane(el, canvas, strand);
  });
}

function realignPendingCanvasOverlays(
  canvas: HTMLCanvasElement,
  charWidth: number,
  rowOverride?: HTMLElement,
): void {
  if (!Number.isFinite(charWidth) || charWidth <= 0) return;
  const rowEl = rowOverride ?? canvas.closest<HTMLElement>(".molbio-seq-row");
  if (!rowEl) return;
  rowEl.querySelectorAll<HTMLElement>("[data-canvas-anchor-left-cols]").forEach((el) => {
    const leftCols = Number.parseFloat(el.dataset.canvasAnchorLeftCols ?? el.dataset.canvasLeftCols ?? "NaN");
    const widthCols = Number.parseFloat(el.dataset.canvasAnchorWidthCols ?? el.dataset.canvasWidthCols ?? "0");
    if (!Number.isFinite(leftCols)) return;
    applyOverlayPosition(el, leftCols, Number.isFinite(widthCols) ? widthCols : 0, charWidth, CHAR_EM);
    if (el.dataset.canvasPositionPending === "true") {
      clearCanvasOverlayPositionPending(el);
    }
  });
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-canvas-caret[data-canvas-caret-col]").forEach((caretEl) => {
    const col = Number.parseFloat(caretEl.dataset.canvasCaretCol ?? "NaN");
    if (!Number.isFinite(col)) return;
    caretEl.style.left = `${col * charWidth}px`;
    caretEl.classList.add("is-visible");
  });
  realignCanvasRestrictionCutLanes(canvas, rowEl);
}

function requestOverlayAnimationFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === "function") return requestAnimationFrame(callback);
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return window.requestAnimationFrame(callback);
  }
  return globalThis.setTimeout(() => callback(globalThis.performance?.now?.() ?? Date.now()), 0) as unknown as number;
}

function cancelOverlayAnimationFrame(id: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(id);
    return;
  }
  if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(id);
    return;
  }
  globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
}

/**
 * Every canvas row owns observers, animation frames, and event listeners that
 * close over that row's layout.  Virtualization recycles the canvas element,
 * so those resources must be disposed before the element enters the pool.
 * A WeakMap keeps the ownership private to the element and also lets the
 * renderer dispose resources created by overlay builders without threading a
 * large lifecycle object through every helper.
 */
const canvasLifecycleDisposers = new WeakMap<HTMLCanvasElement, Set<() => void>>();

function registerCanvasLifecycleDisposer(
  canvas: HTMLCanvasElement,
  cleanup: () => void,
): () => void {
  let disposers = canvasLifecycleDisposers.get(canvas);
  if (!disposers) {
    disposers = new Set();
    canvasLifecycleDisposers.set(canvas, disposers);
  }
  let active = true;
  const dispose = (): void => {
    if (!active) return;
    active = false;
    disposers?.delete(dispose);
    cleanup();
  };
  disposers.add(dispose);
  return dispose;
}

function disposeCanvasLifecycle(canvas: HTMLCanvasElement): void {
  const disposers = canvasLifecycleDisposers.get(canvas);
  if (!disposers) return;
  canvasLifecycleDisposers.delete(canvas);
  for (const dispose of Array.from(disposers)) dispose();
}

const activeRestrictionHoverRoots = new WeakSet<HTMLElement>();

export function hasActiveRestrictionHoverRoot(root: HTMLElement): boolean {
  return activeRestrictionHoverRoots.has(root);
}

function scheduleCanvasOverlayRealignment(
  canvas: HTMLCanvasElement,
  rowOverride?: HTMLElement,
): () => void {
  let disposed = false;
  let followUpRaf = 0;
  const apply = (charWidth: number): void => {
    if (disposed) return;
    realignPendingCanvasOverlays(canvas, charWidth, rowOverride);
  };
  const charWidthReadyDispose = onCanvasCharWidthReady(canvas, apply);
  const existingRaw = canvas.dataset.charWidth;
  const existingCw = existingRaw ? Number.parseFloat(existingRaw) : NaN;
  if (!Number.isFinite(existingCw) || existingCw <= 0) {
    // Queue at most one follow-up frame for overlays still awaiting metrics.
    let id = 0;
    id = requestOverlayAnimationFrame(() => {
      if (id === followUpRaf) followUpRaf = 0;
      if (disposed) return;
      const raw = canvas.dataset.charWidth;
      const charWidth = raw ? Number.parseFloat(raw) : NaN;
      if (!Number.isFinite(charWidth) || charWidth <= 0) return;
      const rowEl = rowOverride ?? canvas.closest<HTMLElement>(".molbio-seq-row");
      if (rowEl?.querySelector("[data-canvas-position-pending='true'], [data-canvas-lane-pending='true']")) {
        apply(charWidth);
      }
    });
    followUpRaf = id;
  }
  return registerCanvasLifecycleDisposer(canvas, () => {
    disposed = true;
    charWidthReadyDispose();
    if (followUpRaf !== 0) {
      cancelOverlayAnimationFrame(followUpRaf);
      followUpRaf = 0;
    }
  });
}

function applyCanvasOverlayPosition(
  el: HTMLElement,
  leftCols: number,
  widthCols: number,
  canvas: HTMLCanvasElement,
): boolean {
  const raw = canvas.dataset.charWidth;
  const cw = raw ? Number.parseFloat(raw) : NaN;
  rememberCanvasOverlayAnchor(el, leftCols, widthCols);
  if (!Number.isFinite(cw) || cw <= 0) {
    applyOverlayPosition(el, leftCols, widthCols, NaN, CHAR_EM);
    markCanvasOverlayPositionPending(el, leftCols, widthCols);
    return false;
  }
  applyOverlayPosition(el, leftCols, widthCols, cw, CHAR_EM);
  clearCanvasOverlayPositionPending(el);
  return true;
}

function addSrOnlyText(parent: HTMLElement, text: string): void {
  const sr = document.createElement("span");
  sr.className = "molbio-sr-only molbio-seq-sr-label";
  sr.textContent = text;
  parent.appendChild(sr);
}

function setPassiveSequenceLabel(el: HTMLElement, label: string, opts: { srOnly?: boolean } = {}): void {
  if (opts.srOnly) {
    delete el.dataset.sequenceLabel;
  } else {
    el.dataset.sequenceLabel = label;
  }
  el.removeAttribute("title");
  el.removeAttribute("aria-label");
  if (opts.srOnly) addSrOnlyText(el, label);
}

function removeObsidianTooltipText(text: string): void {
  const needle = text.trim();
  if (!needle) return;
  const matches = Array.from(document.querySelectorAll<HTMLElement>(".tooltip")).filter(
    (el) => (el.textContent ?? "").trim() === needle,
  );
  if (matches.length === 0) return;
  matches.forEach((el) => el.remove());
  document.querySelectorAll<HTMLElement>(".tooltip-arrow").forEach((el) => el.remove());
}

function removeVisibleObsidianTooltips(): void {
  document.querySelectorAll<HTMLElement>(".tooltip, .tooltip-arrow, [role='tooltip']").forEach((el) => {
    el.remove();
  });
}

/**
 * Register a callback on a canvas element that fires once the first canvas
 * paint completes and a valid charWidth is available.
 *
 * If the canvas hasn't painted yet (charWidth NaN), attaches a one-shot
 * "molbio:charwidth-ready" listener.  If charWidth is already valid, the
 * callback is invoked synchronously (zero-latency path for re-builds after
 * the first paint, e.g. restriction refresh with canvas already measured).
 *
 * @param canvas   - The canvas element (`.molbio-seq-canvas`).
 * @param callback - Called with the measured charWidth in CSS pixels.
 */
function onCanvasCharWidthReady(
  canvas: HTMLCanvasElement,
  callback: (cw: number) => void,
): () => void {
  const raw = canvas.dataset.charWidth;
  const existing = raw ? Number.parseFloat(raw) : NaN;
  if (Number.isFinite(existing) && existing > 0) {
    // charWidth already known — fire synchronously.
    callback(existing);
    return () => {};
  }

  // Deferred: wait for the canvas's first paint event.
  const onReady = (ev: Event): void => {
    const detail = (ev as CustomEvent<{ charWidth: number }>).detail;
    if (Number.isFinite(detail.charWidth) && detail.charWidth > 0) {
      callback(detail.charWidth);
    }
  };
  canvas.addEventListener("molbio:charwidth-ready", onReady, { once: true });
  return registerCanvasLifecycleDisposer(canvas, () => {
    canvas.removeEventListener("molbio:charwidth-ready", onReady);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for testability)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute the drag delta in base-pairs from a pointer drag.
 * Rounds to the nearest integer bp.
 *
 * @param startX   - clientX at pointerdown
 * @param currentX - clientX at current pointermove/pointerup
 * @param charWidth - width of one character (one base) in CSS pixels
 */
export function computeResizeDelta(startX: number, currentX: number, charWidth: number): number {
  return Math.round((currentX - startX) / charWidth);
}

/**
 * Clamp or wrap a new absolute 1-based position within a plasmid.
 *
 * - Circular: values < 1 wrap to `pLen + pos`, values > pLen wrap to `pos - pLen`.
 * - Linear: clamp to [1, pLen].
 *
 * @param pos        - proposed new position (may be out of range)
 * @param pLen       - total plasmid length in bp
 * @param isCircular - true if the plasmid topology is circular
 */
export function clampResizePos(pos: number, pLen: number, isCircular: boolean): number {
  if (isCircular) {
    return ((pos - 1) % pLen + pLen) % pLen + 1;
  }
  return Math.max(1, Math.min(pLen, pos));
}

/**
 * Clamp `wrap + delta` to the valid range [10, 200], stepping by 10.
 * The step is additive — clampWrap(55, +10) === 65, not snapped to a grid.
 */
export function clampWrap(wrap: number, delta: number): number {
  const next = wrap + delta;
  if (next < 10) return 10;
  if (next > 200) return 200;
  return next;
}

export function initialMaterializedRowCount(rowCount: number, plasmidLength: number): number {
  if (rowCount <= 0) return 0;
  if (plasmidLength >= 100_000 || rowCount >= 900) return Math.min(8, rowCount);
  if (plasmidLength >= 50_000 || rowCount >= 450) return Math.min(14, rowCount);
  return Math.min(20, rowCount);
}

/**
 * Return the 1-based absolute position of the last base in a row.
 * Equivalent to `row.endBase` but expressed as a pure function for testing.
 */
export function rightPositionForRow(startBase: number, basesLen: number): number {
  return startBase + basesLen - 1;
}

export type SelectionTranslationDirection = "forward" | "reverse";
/** Reading frame of a selection translation: 1, 2 or 3 bases in from the strand's 5' end. */
export type SelectionTranslationFrame = 1 | 2 | 3;
export type SelectionTranslationFrameLabel = "+1" | "+2" | "+3" | "-1" | "-2" | "-3";
export const SELECTION_TRANSLATION_FRAME_LABELS: readonly SelectionTranslationFrameLabel[] = ["+1", "+2", "+3", "-1", "-2", "-3"];

export interface SelectionTranslationPreview {
  direction: SelectionTranslationDirection;
  frameLabel: SelectionTranslationFrameLabel;
  protein: string;
  aaLength: number;
  stops: number;
  /** Rules label shown with the preview. */
  rules: string;
  /** Relative phase of an annotated CDS, for placing its selected residues. */
  codonStart?: number;
  feature?: Feature;
  error?: string;
  /** Genetic code and initiator handling a range pinned from a CDS keeps. */
  code?: { table: 1 | 2 | 4 | 11; initiator: boolean };
}

/** A selection is not an annotated CDS, so it gets a plain translation in the
 * chosen reading frame (+1..+3 on the top strand, -1..-3 on the reverse
 * complement) with the standard code and no initiator Met, labelled as such.
 * Frame 2 or 3 skips one or two bases at the strand's 5' end; `codonStart`
 * then places each residue under its own codon. */
export function buildSelectionTranslationPreview(
  sequence: string,
  direction: SelectionTranslationDirection,
  frame: SelectionTranslationFrame = 1,
  code?: SelectionTranslationPreview["code"],
): SelectionTranslationPreview {
  const translatedInput = direction === "reverse"
    ? reverseComplement(sequence)
    : sequence;
  const protein = code
    ? translateCds(translatedInput, { codonStart: frame, translTable: code.table, partialStart: !code.initiator, includeTerminalStop: true })
    : translate(translatedInput.slice(frame - 1), { frame: 0 });
  const frameLabel = `${direction === "reverse" ? "-" : "+"}${frame}` as SelectionTranslationFrameLabel;
  return {
    direction,
    frameLabel,
    protein,
    aaLength: translatedResidueCount(protein),
    stops: (protein.match(/\*/g) || []).length,
    rules: code
      ? `CDS range, transl_table ${code.table}${code.initiator ? ", initiator Met" : ""}, frame ${frameLabel}`
      : plainTranslationRules(frameLabel),
    ...(frame > 1 ? { codonStart: frame } : {}),
    ...(code ? { code } : {}),
  };
}

/** Notice text after a feature translation is copied to the clipboard. */
export function featureTranslationCopiedText(name: string, result: FeatureTranslation): string {
  if (!result.ok) return result.message;
  return `Copied ${name} translation (${translatedResidueCount(result.protein)} aa; ${result.rules}).`;
}

export function formatGroupedText(text: string, groupEvery = 10, groupsPerLine = 6): string {
  if (groupEvery <= 0 || text.length <= groupEvery) return text;
  const groups: string[] = [];
  for (let i = 0; i < text.length; i += groupEvery) {
    groups.push(text.slice(i, i + groupEvery));
  }
  const lines: string[] = [];
  for (let i = 0; i < groups.length; i += groupsPerLine) {
    lines.push(groups.slice(i, i + groupsPerLine).join(" "));
  }
  return lines.join("\n");
}

/** What a translation lane needs from a live selection preview or a pin. */
export interface TranslationRowSource {
  lo: number;
  hi: number;
  count: number;
  wrapTail?: { lo: number; hi: number } | null;
  direction: SelectionTranslationDirection;
  codonStart?: number;
  protein: string;
}

/**
 * Residues for one sequence row. Each residue sits on the first base of its
 * codon along the top strand, so its glyph covers the codon's own bases on
 * either strand. Only the residues whose first base falls in the row are
 * visited, so the cost follows the row, not the peptide. `codonOffsetsByCol`
 * lists the exact bases of every reverse codon and of each codon that crosses
 * the origin, for click and keyboard selection.
 */
function decodeCodonSpan(
  offsets: number[],
  totalBases: number,
  wrapStart?: number,
): { start: number; end: number; wrapTail?: { lo: number; hi: number } } {
  const lo = offsets[0], hi = offsets[2];
  const split = wrapStart !== undefined && wrapStart > lo
    ? wrapStart
    : (hi - lo > 2 ? offsets.find((o) => o >= totalBases - 2) : undefined);
  return split === undefined || split <= lo
    ? { start: lo, end: hi }
    : { start: split, end: hi, wrapTail: { lo, hi: Math.max(...offsets.filter((o) => o < split)) } };
}

export function buildTranslationRowData(
  row: Pick<LinearRow, "bases" | "rangeOffset">,
  source: TranslationRowSource,
): { lineText: string; codonOffsetsByCol?: Record<number, number[]>; wrapByCol?: Record<number, number> } | null {
  const { count, protein } = source;
  if (count < 3 || !protein) return null;
  const rowStart = row.rangeOffset;
  const rowEnd = rowStart + row.bases.length - 1;
  const tail = source.wrapTail ?? null;
  const overlapsLead = source.lo <= rowEnd && source.hi >= rowStart;
  const overlapsTail = tail != null && tail.lo <= rowEnd && tail.hi >= rowStart;
  if (!overlapsLead && !overlapsTail) return null;

  const leadLen = source.hi - source.lo + 1;
  const phase = (source.codonStart ?? 1) - 1;
  const isRev = source.direction === "reverse";
  const maxAa = protein.length - 1;
  // Positions along the selection (lead bases, then the wrapped tail) that this row shows.
  const intervals: Array<[number, number]> = [];
  if (overlapsLead) {
    intervals.push([
      Math.max(0, rowStart - source.lo),
      Math.min(leadLen - 1, rowEnd - source.lo),
    ]);
  }
  if (overlapsTail && tail) {
    const tailLen = tail.hi - tail.lo + 1;
    intervals.push([
      leadLen + Math.max(0, rowStart - tail.lo),
      leadLen + Math.min(tailLen - 1, rowEnd - tail.lo),
    ]);
  }
  const offsetAt = (idx: number): number =>
    tail && idx >= leadLen ? tail.lo + (idx - leadLen) : source.lo + idx;
  // Reverse residue n spans selection positions count - 3 - 3n - phase through count - 1 - 3n - phase.
  const firstIdxOf = (aaIdx: number): number => isRev ? count - 3 - phase - aaIdx * 3 : phase + aaIdx * 3;
  let chars: string[] | null = null;
  let codonOffsetsByCol: Record<number, number[]> | undefined;
  let wrapByCol: Record<number, number> | undefined;
  for (const [sLo, sHi] of intervals) {
    const aaLo = isRev
      ? Math.max(0, Math.ceil((count - 3 - phase - sHi) / 3))
      : Math.max(0, Math.ceil((sLo - phase) / 3));
    const aaHi = isRev
      ? Math.min(maxAa, Math.floor((count - 3 - phase - sLo) / 3))
      : Math.min(maxAa, Math.floor((sHi - phase) / 3));
    for (let aaIdx = aaLo; aaIdx <= aaHi; aaIdx++) {
      const firstIdx = firstIdxOf(aaIdx);
      if (firstIdx < 0 || firstIdx + 2 >= count) continue;
      const aaChar = protein[aaIdx];
      if (!aaChar || aaChar === " ") continue;
      if (!chars) chars = new Array<string>(row.bases.length).fill(" ");
      const anchor = offsetAt(firstIdx);
      const col = anchor - rowStart;
      chars[col] = aaChar;
      const o1 = offsetAt(firstIdx + 1), o2 = offsetAt(firstIdx + 2);
      const wraps = anchor > o2;
      if (isRev || wraps) {
        (codonOffsetsByCol ??= {})[col] = [anchor, o1, o2].sort((a, b) => a - b);
        if (wraps) (wrapByCol ??= {})[col] = anchor;
      }
    }
  }
  return chars ? { lineText: chars.join(""), codonOffsetsByCol, wrapByCol } : null;
}

export function buildSelectedTranslationRowString(
  row: LinearRow,
  selection: SelectionSnapshot,
  direction: SelectionTranslationDirection,
  preview = buildSelectionTranslationPreview(selection.subseq, direction),
): string | null {
  return buildTranslationRowData(row, {
    lo: selection.lo,
    hi: selection.hi,
    count: selection.count,
    wrapTail: selection.wrapTail,
    direction: preview.direction,
    codonStart: preview.codonStart,
    protein: preview.protein,
  })?.lineText ?? null;
}

// ────────────────────────────────────────────────────────────────────────────
// Virtualization — pure state machine (exported for testing)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Pure (DOM-free) state machine that tracks which rows are materialized and
 * which are sticky (must stay materialized regardless of visibility).
 *
 * Exported so it can be exercised without a DOM.
 */
export class VirtualRowManager {
  private readonly _materialized = new Set<number>();
  private readonly _sticky = new Set<number>();

  /** Mark row `idx` as materialized. */
  materialize(idx: number): void {
    this._materialized.add(idx);
  }

  /** Remove row `idx` from the materialized set if it is not sticky. */
  virtualize(idx: number): void {
    if (!this._sticky.has(idx)) {
      this._materialized.delete(idx);
    }
  }

  /** Return true if row `idx` is currently in the materialized set. */
  isMaterialized(idx: number): boolean {
    return this._materialized.has(idx);
  }

  /** Return true if row `idx` is sticky. */
  isSticky(idx: number): boolean {
    return this._sticky.has(idx);
  }

  /** Pin row `idx` as sticky and also ensure it is materialized. */
  setSticky(idx: number): void {
    this._sticky.add(idx);
    this._materialized.add(idx);
  }

  /** Unpin row `idx` from sticky. Does NOT virtualize it immediately. */
  unsetSticky(idx: number): void {
    this._sticky.delete(idx);
  }

  /** Clear all sticky pins. */
  clearSticky(): void {
    this._sticky.clear();
  }

  /** Number of currently materialized rows. */
  get materializedCount(): number {
    return this._materialized.size;
  }

  /** Iterate materialized row indices without allocating or sorting. */
  forEachMaterialized(cb: (idx: number) => void): void {
    for (const idx of this._materialized) {
      cb(idx);
    }
  }

  /** Return a snapshot of the current materialized set as a sorted array. */
  getMaterialized(): number[] {
    return Array.from(this._materialized).sort((a, b) => a - b);
  }

  /** Return a snapshot of the current sticky set as a sorted array. */
  getSticky(): number[] {
    return Array.from(this._sticky).sort((a, b) => a - b);
  }
}

/**
 * Pure helper: given a total row count and viewport row budget, return the
 * initial set of row indices that should be pre-materialized on first paint.
 *
 * If `focusRowIdx` is provided and is within [0, totalRows), rows around that
 * index are also included (within budget). This is used by keyboard navigation
 * and jump-to-position to ensure the target row is in the initial materialized
 * set before the IntersectionObserver fires.
 *
 * @param totalRows     - Total number of rows in the layout.
 * @param viewportRows  - How many rows to pre-fill (≤ totalRows).
 * @param focusRowIdx   - Optional center row for a focused pre-fill window.
 */
export function selectInitialMaterializedRows(
  totalRows: number,
  viewportRows: number,
  focusRowIdx?: number,
): number[] {
  if (totalRows <= 0 || viewportRows <= 0) return [];

  const budget = Math.min(viewportRows, totalRows);
  const indices = new Set<number>();

  // Always include the first `budget` rows.
  for (let i = 0; i < budget; i++) {
    indices.add(i);
  }

  // If a focus row was requested, also include rows within a window around it.
  if (focusRowIdx !== undefined && focusRowIdx >= 0 && focusRowIdx < totalRows) {
    const half = Math.floor(budget / 2);
    const lo = Math.max(0, focusRowIdx - half);
    const hi = Math.min(totalRows - 1, focusRowIdx + half);
    for (let i = lo; i <= hi; i++) {
      indices.add(i);
    }
  }

  return Array.from(indices).sort((a, b) => a - b);
}

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Convert a selection in range-offset space to absolute 1-based plasmid
 * positions. Returns null if no selection is active (either offset is
 * negative).
 *
 * @param selState  - The current selection state object (startOffset /
 *                    endOffset are 0-based indices into the displayed range
 *                    sequence).
 * @param rangeStart - The 1-based absolute plasmid position at which the
 *                     displayed range begins (i.e. layout.rangeStart).
 */
export function selectionToAbsRange(
  selState: { startOffset: number; endOffset: number },
  rangeStart: number,
  plasmidLength?: number,
  isWrappingRange = false,
): { absStart: number; absEnd: number } | null {
  if (selState.startOffset < 0 || selState.endOffset < 0) return null;
  const start = rangeOffsetToAbsolutePosition(
    selState.startOffset,
    rangeStart,
    plasmidLength,
    isWrappingRange,
  );
  const end = rangeOffsetToAbsolutePosition(
    selState.endOffset,
    rangeStart,
    plasmidLength,
    isWrappingRange,
  );
  return {
    absStart: start,
    absEnd: end,
  };
}

export function rangeOffsetToAbsolutePosition(
  offset: number,
  rangeStart: number,
  plasmidLength?: number,
  isWrappingRange = false,
): number {
  if (!isWrappingRange || !plasmidLength) {
    return rangeStart + offset;
  }
  const tailLen = plasmidLength - rangeStart + 1;
  if (offset < tailLen) {
    return rangeStart + offset;
  }
  return offset - tailLen + 1;
}

export interface InclusivePositionSegment {
  start: number;
  end: number;
}

/** Split an inclusive circular span into one or two non-wrapping segments. */
export function splitCircularInclusiveRange(
  start: number,
  end: number,
  plasmidLength: number,
): InclusivePositionSegment[] {
  if (start <= end) return [{ start, end }];
  return [
    { start, end: plasmidLength },
    { start: 1, end },
  ];
}

export function inclusivePositionSegmentsOverlap(
  left: readonly InclusivePositionSegment[],
  right: readonly InclusivePositionSegment[],
): boolean {
  return left.some((a) => right.some((b) => a.start <= b.end && b.start <= a.end));
}

export function absoluteToRangeOffsetPosition(
  absPos: number,
  rangeStart: number,
  plasmidLength: number,
  isWrappingRange: boolean,
): number | null {
  if (!isWrappingRange) {
    if (absPos < rangeStart) return null;
    return absPos - rangeStart;
  }
  const tailLen = plasmidLength - rangeStart + 1;
  if (absPos >= rangeStart) {
    return absPos - rangeStart;
  }
  return tailLen + absPos - 1;
}

export interface SelectionArmSpan {
  fullTop: number;
  fullBottom: number;
  revealTop: number;
  revealBottom: number;
  revealRowIdx: number | null;
}

/**
 * Measure a selection arm's full bounds and reveal target against the viewport.
 * Full bounds drive visibility checks; when an arm is taller than the clear
 * area above a floating sheet, reveal picks the nearest visible row instead of
 * collapsing the arm to its first row.
 */
export function measureSelectionArmSpan(
  startIdx: number,
  endIdx: number,
  rowBounds: (idx: number) => [number, number] | null,
  paneTop: number,
  paneBottom: number,
  clearBottom: number,
): SelectionArmSpan | null {
  if (startIdx > endIdx) [startIdx, endIdx] = [endIdx, startIdx];
  const sr = rowBounds(startIdx);
  if (!sr || sr[1] <= sr[0]) return null;
  const er = endIdx !== startIdx ? rowBounds(endIdx) : sr;
  const fullTop = sr[0];
  const fullBottom = er && er[1] > er[0] ? Math.max(sr[1], er[1]) : sr[1];
  const clearH = Math.max(1, clearBottom - paneTop);
  if (fullBottom - fullTop <= clearH) {
    return { fullTop, fullBottom, revealTop: fullTop, revealBottom: fullBottom, revealRowIdx: null };
  }
  let revealTop = sr[0];
  let revealBottom = sr[1];
  let revealRowIdx = startIdx;
  if (fullBottom > paneTop && fullTop < paneBottom) {
    let lo = startIdx;
    let hi = endIdx;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const mr = rowBounds(mid);
      if (mr && mr[1] > mr[0] && mr[1] <= paneTop) lo = mid + 1;
      else hi = mid;
    }
    let bestDist = Infinity;
    for (let i = lo; i <= endIdx; i++) {
      const r = rowBounds(i);
      if (!r || r[1] <= r[0]) continue;
      if (r[0] >= paneBottom) break;
      if (r[1] <= paneTop) continue;
      const dist = r[0] < paneTop
        ? paneTop - r[0]
        : r[1] > clearBottom
          ? r[1] - clearBottom
          : 0;
      if (dist < bestDist) {
        bestDist = dist;
        revealTop = r[0];
        revealBottom = r[1];
        revealRowIdx = i;
        if (dist === 0) break;
      }
    }
  }
  return { fullTop, fullBottom, revealTop, revealBottom, revealRowIdx };
}

export interface AbsoluteSelectionState {
  start: number;
  end: number;
  anchor: number;
}

export function absoluteSelectionToRangeOffsets(
  selection: AbsoluteSelectionState,
  rangeStart: number,
  plasmidLength: number,
  isWrappingRange: boolean,
): { start: number; end: number; anchor: number } | null {
  const start = absoluteToRangeOffsetPosition(
    selection.start,
    rangeStart,
    plasmidLength,
    isWrappingRange,
  );
  const end = absoluteToRangeOffsetPosition(
    selection.end,
    rangeStart,
    plasmidLength,
    isWrappingRange,
  );
  const anchor = absoluteToRangeOffsetPosition(
    selection.anchor,
    rangeStart,
    plasmidLength,
    isWrappingRange,
  );
  if (start == null || end == null || anchor == null) return null;
  return { start, end, anchor };
}

export type SelectionActionMode = "idle" | "dragging" | "single" | "range";

export function deriveSelectionActionMode(
  selection: { count: number; isCaret?: boolean } | null,
  dragging: boolean,
): SelectionActionMode {
  if (!selection) return "idle";
  if (dragging) return "dragging";
  return (selection.isCaret ?? selection.count <= 1) ? "single" : "range";
}

/**
 * Return the median of non-zero entries in a row-height cache.
 * Used as a seed value for un-measured rows.
 */
export function medianRowHeight(cache: number[]): number {
  const nonZero = cache.filter(h => h > 0);
  if (nonZero.length === 0) return 0;
  const sorted = [...nonZero].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Return a fixed ruler tick interval in bases.
 * Coarser ticks for wide wraps, finer ticks for narrow wraps.
 */
export function computeRulerInterval(wrap: number): number {
  if (wrap >= 100) return 20;
  if (wrap >= 40) return 10;
  return 5;
}

/**
 * Find the next feature (by start position) after `currentStart`.
 * Features are sorted by start position. If circular and no next feature
 * exists past `currentStart`, wraps to the first feature.
 * Returns null if `features` is empty or no next exists on a linear plasmid.
 */
export function nextFeatureAfter(
  features: import("./types").Feature[],
  currentStart: number,
  totalLength: number,
  isCircular: boolean,
): import("./types").Feature | null {
  void totalLength; // unused
  if (features.length === 0) return null;
  const sorted = [...features].sort((a, b) => a.start - b.start);
  const next = sorted.find((f) => f.start > currentStart);
  if (next) return next;
  if (isCircular) return sorted[0];
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for testing)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Find the row index in `rows` that contains `rangeOffset`.
 * Returns -1 if not found.
 * Pure function — no DOM, exported for unit tests.
 */
export function rowIndexForOffsetPure(
  rows: Array<{ rangeOffset: number; bases: string }>,
  off: number,
): number {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (off >= r.rangeOffset && off < r.rangeOffset + r.bases.length) {
      return i;
    }
  }
  return -1;
}

/**
 * Estimate the nearest range offset within a rendered row from a clientX
 * coordinate and the actual base-strip bounds for that row.
 */
export function estimateOffsetFromClientX(
  clientX: number,
  left: number,
  width: number,
  rangeOffset: number,
  basesLen: number,
): number {
  if (basesLen <= 1) return rangeOffset;
  const safeWidth = Math.max(width, 1);
  const fraction = Math.max(0, Math.min(1, (clientX - left) / safeWidth));
  const estimatedCol = Math.round(fraction * (basesLen - 1));
  return rangeOffset + Math.min(Math.max(estimatedCol, 0), basesLen - 1);
}

function sameSearchRange(a: SearchRange | null, b: SearchRange | null): boolean {
  return a?.start === b?.start && a?.end === b?.end;
}

function sameRowSearchHighlights(a: RowSearchHighlight[], b: RowSearchHighlight[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].startCol !== b[i].startCol
      || a[i].endCol !== b[i].endCol
      || a[i].active !== b[i].active
      || !a[i].continuesBefore !== !b[i].continuesBefore
      || !a[i].continuesAfter !== !b[i].continuesAfter
      || a[i].hitStart !== b[i].hitStart
      || a[i].hitEnd !== b[i].hitEnd
    ) {
      return false;
    }
  }
  return true;
}

function offsetsToRanges(offsets: number[]): SearchRange[] {
  if (offsets.length === 0) return [];
  const ordered = [...offsets]
    .filter((offset) => Number.isFinite(offset))
    .sort((a, b) => a - b);
  if (ordered.length === 0) return [];
  const ranges: SearchRange[] = [];
  let start = ordered[0];
  let prev = ordered[0];
  for (let i = 1; i < ordered.length; i++) {
    const current = ordered[i];
    if (current <= prev + 1) {
      prev = current;
      continue;
    }
    ranges.push({ start, end: prev });
    start = current;
    prev = current;
  }
  ranges.push({ start, end: prev });
  return ranges;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/** Width of one monospace character in em units (for feature box sizing). */
const CHAR_EM = 1;

/** Height of the feature track above bases, in em.
 *
 * Keep feature bars tall enough for the 24px hotspot/button target used by
 * `.molbio-seq-feature-hotspot`; otherwise labels overflow the absolute track
 * box and collide with the ruler/base rows in narrow panes. */
const FEATURE_TRACK_HEIGHT_EM = 2.0;

const WORKBENCH_FEATURE_TRACK_HEIGHT_EM = 1.22;

const FEATURE_LANE_GAP_EM = 0.32;

const WORKBENCH_FEATURE_LANE_GAP_EM = 0.18;

/** Match the feature hotspot's CSS minimum without changing ORF line metrics. */
const FEATURE_TRACK_MIN_TARGET_PX = 24;

/**
 * Workbench feature bars are 16 px at its 12 px font. The bar is the whole
 * click target and holds its 12 px label;
 * workbench hotspots in styles.css use the same minimum height.
 */
const WORKBENCH_FEATURE_TRACK_MIN_PX = 16;

/**
 * Height of the one-lane restriction track that sits on the top strand, in em:
 * the 1em name over its 0.58em cut marker, lifted 0.2em off the strand, plus
 * a little air below the ruler.
 */
const RESTRICT_TRACK_HEIGHT_EM = 1.9;

const WORKBENCH_RESTRICT_TRACK_HEIGHT_EM = 1.9;

/** Name plus marker plus a 2px gap, so an upper label's marker clears the name below. */
const RESTRICT_LABEL_LANE_STEP_EM = 1.76;

const WORKBENCH_RESTRICT_LABEL_LANE_STEP_EM = 1.76;

/** Lifts the name so its cut marker ends 0.2em above the top strand. */
const RESTRICT_LABEL_BASE_BOTTOM_EM = 0.78;

const WORKBENCH_RESTRICT_LABEL_BASE_BOTTOM_EM = 0.78;

const RESTRICT_STACK_LABEL_STEP_EM = 1.62;

const PROGRAMMATIC_SELECTION_ROW_PIN_LIMIT = 96;

// The enzyme NAME anchors over its cut tick (linear-layout), so the lane packer
// must reserve the name's TRUE footprint or clustered names (e.g. SacI/EcoRI
// 2 bp apart) overprint instead of stacking onto tiers. Measured: name glyphs
// are ~0.73 col wide per char against the sequence pitch. Use the measured
// width and a small positive gap so overlapping names tier cleanly.
const RESTRICT_LABEL_WIDTH_CH_PER_CHAR = 0.74;

const RESTRICT_LABEL_WIDTH_PAD_CH = 0.10;

const RESTRICT_LABEL_CARET_WIDTH_CH = 0.46;

const RESTRICT_LABEL_LANE_GAP_CH = 1.5;

const RESTRICT_TYPE_IIS_OFFSET_LEADER_MIN_COLS = 6;

/**
 * Workbench enzyme names are set in the rows' monospace face at the interface's small
 * size and never smaller, however far the row is zoomed out: the floor is the 11 px
 * feature names use (styles.css gives `.molbio-seq-restrict-name` the same clamp). In one face a name
 * letter is exactly `namePx / rowPx` base columns wide, so the packer reserves that
 * and keeps a fixed clearance between names in one lane. The constants above stay
 * for the codeblock, whose names are not in the monospace face.
 */
export const WORKBENCH_RESTRICT_NAME_MIN_PX = 11;
export const WORKBENCH_RESTRICT_NAME_MAX_PX = 11;
export const WORKBENCH_RESTRICT_NAME_ROW_RATIO = 0.92;
const WORKBENCH_RESTRICT_LABEL_CLEARANCE_CH = 0.75;
/** Advance of one monospace letter, in em: the base cell and the enzyme name share the face. */
const WORKBENCH_MONO_CELL_EM = 0.62;
const SEQUENCE_MONO_FALLBACK_FAMILY = '"SF Mono", Menlo, monospace';
let monospaceCellMeasure: { family: string; em: number } | null = null;

/**
 * Advance of one base cell as a share of the sequence font size, measured in the
 * face the rows use (`--font-monospace`) once per family. Faces differ (about 0.55 em
 * to 0.62 em), and names are fitted to bars in pixels, so a guessed pitch lets a
 * name that "fits" spill into the CSS ellipsis. Falls back to 0.62 em without a canvas.
 */
export function monospaceCellEm(): number {
  if (typeof document === "undefined" || !document.body || typeof getComputedStyle !== "function") return WORKBENCH_MONO_CELL_EM;
  const family = getComputedStyle(document.body).getPropertyValue("--font-monospace").trim() || SEQUENCE_MONO_FALLBACK_FAMILY;
  if (!monospaceCellMeasure || monospaceCellMeasure.family !== family) {
    let em = WORKBENCH_MONO_CELL_EM;
    let context: CanvasRenderingContext2D | null = null;
    try { context = document.createElement("canvas").getContext("2d"); } catch { context = null; }
    if (context) {
      context.font = `100px ${family}, ${SEQUENCE_MONO_FALLBACK_FAMILY}`;
      const measured = context.measureText("ACGT".repeat(25)).width / 100 / 100;
      if (Number.isFinite(measured) && measured >= 0.4 && measured <= 0.9) em = measured;
    }
    monospaceCellMeasure = { family, em };
  }
  return monospaceCellMeasure.em;
}

/**
 * Width of one Workbench enzyme-name letter in base columns for a base cell
 * `cellPx` wide: the name size over the row size, since both share the face.
 * Without a cell width the rows are at the default 12 px.
 */
export function workbenchRestrictLabelColsPerChar(cellPx: number | undefined): number {
  const rowPx = typeof cellPx === "number" && Number.isFinite(cellPx) && cellPx > 0 ? cellPx / monospaceCellEm() : 12;
  const namePx = Math.min(WORKBENCH_RESTRICT_NAME_MAX_PX, Math.max(WORKBENCH_RESTRICT_NAME_MIN_PX, rowPx * WORKBENCH_RESTRICT_NAME_ROW_RATIO));
  return namePx / rowPx;
}

function estimateRestrictionLabelWidthCh(enzymeName: string, colsPerChar: number): number {
  // The small cut caret may visually overhang neighboring
  // labels; lane packing should primarily reserve the enzyme-name footprint.
  return Math.max(
    RESTRICT_LABEL_CARET_WIDTH_CH,
    enzymeName.length * colsPerChar + RESTRICT_LABEL_WIDTH_PAD_CH,
  );
}

function setRestrictionTickOffset(
  label: HTMLElement,
  tickOffsetCols: number,
  charWidth?: number,
): void {
  void charWidth;
  const offset = Number.isFinite(tickOffsetCols) ? tickOffsetCols : 0;
  // Keep this in the same stable CSS column pitch as the enzyme label. Canvas
  // rows may report a paint-time charWidth that drifts from DOM text metrics,
  // which moves the caret while the name stays correctly anchored.
  const value = `${offset * CHAR_EM}ch`;
  label.style.setProperty("--molbio-restrict-tick-offset", value);
  const leaderStartCols = Math.min(0, offset) * CHAR_EM;
  const leaderWidthCols = Math.abs(offset) * CHAR_EM;
  label.style.setProperty("--molbio-restrict-offset-leader-left", `calc(50% + ${leaderStartCols}ch)`);
  label.style.setProperty("--molbio-restrict-offset-leader-width", `${leaderWidthCols}ch`);
}

const ROW_PLACEHOLDER_SEED_PX = 140;

const WORKBENCH_ROW_PLACEHOLDER_SEED_PX = 104;

/** How long a reveal keeps its row in view while the rows around it materialize. */
const REVEAL_SETTLE_MS = 600;

/** Space a revealed row keeps from the pane's top and bottom edges. */
const REVEAL_EDGE_MARGIN_PX = 16;

/** Minimum columns a feature segment must span to display its name inside. */
const MIN_COLS_FOR_LABEL = 5;

/**
 * Columns of bar a single row-boundary continuation chevron needs before it
 * reads as a continuation rather than as a stray glyph parked next to the
 * sequence. A segment that continues on BOTH edges needs twice that; below the
 * threshold the marker is omitted and the bar's own colour carries the feature
 * across the seam.
 */
const MIN_COLS_PER_CONTINUATION_MARKER = 2;

/** Row-continuation glyph: the feature's direction, not the edge it crosses. */
export function continuationGlyph(strand: number | undefined): string {
  return strand === -1 ? "‹" : strand === 1 ? "›" : "…";
}

/** Monotonically-increasing counter so each render gets a unique sr-region id. */
let _srRegionCounter = 0;

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// Selection state (per render closure)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Hooks passed from the `renderLinearSequence` closure to row-level builders
 * so that drag-selection can cross virtualized row boundaries.
 *
 * All fields are optional — absent when the caller doesn't need the fallback
 * (e.g., during initial construction before the IntersectionObserver is set
 * up, or in standalone callers).
 */
interface VirtualizationHooks {
  /** The root element that owns all `.molbio-seq-row-container` elements. */
  root: HTMLElement;
  /** The layout for this render, used to estimate offsets within rows. */
  layout: LinearLayout;
  /**
   * Force a virtualized row to materialize so subsequent mouse events hit
   * real `.molbio-seq-base-char` spans.
   */
  forceMaterialize: (idx: number) => void;
  /** Release all sticky rows so the IntersectionObserver can re-virtualize them. */
  clearSticky: () => void;
  /** Keep the row receiving a selection gesture materialized while it updates. */
  protectSelectionRow?: (rowEl: HTMLElement) => void;
  /** Release a row protected for an in-flight selection gesture. */
  releaseSelectionRow?: (rowEl: HTMLElement) => void;
  /**
   * Collect drag hit-test geometry for the current render without forcing a
   * full DOM measurement pass on pointerdown.
   */
  collectDragMetrics?: (
    scrollEl: HTMLElement,
    baseLeft: number,
    charWidth: number,
    fallbackLaneOffsetTop: number,
    fallbackLaneHeight: number,
    laneKind?: SequenceSelectionLaneKind,
  ) => {
    scrollRectTop: number;
    rows: Array<{
      idx: number;
      top: number;
      height: number;
      baseTop: number;
      baseHeight: number;
      baseLeft: number;
      baseWidth: number;
    }>;
  } | null;
  /** Shared ResizeObserver / IntersectionObserver hub for canvas rows in this render. */
  canvasObservers?: CanvasRowObserverHub;
  /** Outer sequence container hosting data-active-tracks for this render. */
  seqContainer?: HTMLElement;
  /** Per-root index of rendered restriction cut and recognition region marks. */
  restrictionCutIndex?: RestrictionCutRegionIndex;
  /** Root-level click-scroll snapshot controller shared across rows. */
  clickScrollRestorer?: ClickScrollRestoreController;
}

interface ClickScrollSnapshotItem {
  el: Element;
  top: number;
  left: number;
}

interface ClickScrollRestoreController {
  schedule(snapshot: ClickScrollSnapshotItem[] | null, shouldRestore: () => boolean, owner?: object): void;
  cancel(owner?: object): void;
}

function restoreClickScrollSnapshotItems(snapshot: ClickScrollSnapshotItem[] | null): void {
  if (!snapshot) return;
  for (const item of snapshot) {
    if (!item.el.isConnected) continue;
    item.el.scrollTop = item.top;
    item.el.scrollLeft = item.left;
  }
}

function createClickScrollRestoreController(ownerDocument: Document | null): ClickScrollRestoreController {
  let generation = 0;
  let activeOwner: object | null = null;
  const pendingRafs = new Set<number>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const cancelDisposers = new Set<() => void>();

  const clearCancelListeners = (): void => {
    for (const dispose of cancelDisposers) dispose();
    cancelDisposers.clear();
  };

  const cancel = (owner?: object): void => {
    if (owner && activeOwner !== owner) return;
    generation++;
    activeOwner = null;
    for (const raf of pendingRafs) cancelOverlayAnimationFrame(raf);
    pendingRafs.clear();
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    clearCancelListeners();
  };

  const schedule = (
    snapshot: ClickScrollSnapshotItem[] | null,
    shouldRestore: () => boolean,
    owner?: object,
  ): void => {
    if (!snapshot) return;
    cancel();
    const currentGeneration = generation;
    activeOwner = owner ?? null;
    const onUserScrollIntent = (): void => {
      cancel();
    };
    const cancelEvents = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const item of snapshot) {
      if (!item.el.isConnected) continue;
      for (const type of cancelEvents) {
        item.el.addEventListener(type, onUserScrollIntent, { once: true, passive: true, capture: true });
        cancelDisposers.add(() => {
          item.el.removeEventListener(type, onUserScrollIntent, { capture: true });
        });
      }
    }
    const gestureDocument = snapshot[0]?.el.ownerDocument ?? ownerDocument;
    if (gestureDocument) {
      gestureDocument.addEventListener("pointerdown", onUserScrollIntent, { once: true, passive: true, capture: true });
      cancelDisposers.add(() => {
        gestureDocument.removeEventListener("pointerdown", onUserScrollIntent, { capture: true });
      });
    }
    const maybeCleanupCancelListeners = (): void => {
      if (
        currentGeneration === generation
        && pendingTimers.size === 0
        && pendingRafs.size === 0
      ) {
        activeOwner = null;
        clearCancelListeners();
      }
    };
    const restore = (): void => {
      if (currentGeneration !== generation || !shouldRestore()) return;
      restoreClickScrollSnapshotItems(snapshot);
    };
    queueMicrotask(restore);
    let raf = 0;
    raf = requestOverlayAnimationFrame(() => {
      pendingRafs.delete(raf);
      restore();
      maybeCleanupCancelListeners();
    });
    pendingRafs.add(raf);
    for (const delay of [0, 90, 220, 480]) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        restore();
        maybeCleanupCancelListeners();
      }, delay);
      pendingTimers.add(timer);
    }
  };

  return { schedule, cancel };
}

interface CanvasRowObserverHub {
  observeResize(baseLine: HTMLElement, onWidth: (width: number) => void): () => void;
  observeIntersect(canvas: HTMLCanvasElement, onVisible: () => void): () => void;
  getLastKnownWidth(): number;
  disconnect(): void;
}

function createCanvasRowObserverHub(scrollContainer?: HTMLElement): CanvasRowObserverHub {
  const scrollRoot = scrollContainer?.classList.contains("molbio-seq-container")
    ? scrollContainer
    : null;
  const resizeHandlers = new WeakMap<Element, (width: number) => void>();
  const pendingResizeHandlers = new Map<Element, (width: number) => void>();
  const intersectHandlers = new WeakMap<Element, () => void>();
  let resizeObserver: ResizeObserver | null = null;
  let intersectObserver: IntersectionObserver | null = null;
  let lastKnownWidth = 0;
  let disconnected = false;

  const ensureResizeObserver = (): ResizeObserver | null => {
    if (disconnected || typeof ResizeObserver === "undefined") return null;
    if (!resizeObserver) {
      resizeObserver = new ResizeObserver((entries) => {
        if (disconnected) return;
        const hadWidth = lastKnownWidth > 0;
        for (const entry of entries) {
          if (entry.contentRect.width > 0) {
            lastKnownWidth = entry.contentRect.width;
            pendingResizeHandlers.delete(entry.target);
            resizeHandlers.get(entry.target)?.(entry.contentRect.width);
          }
        }
        // Broadcast the first measured row width to any waiting initial overscan
        // rows so they paint immediately rather than staying blank until scrolled.
        if (!hadWidth && lastKnownWidth > 0 && pendingResizeHandlers.size > 0) {
          const width = lastKnownWidth;
          const waiting = Array.from(pendingResizeHandlers.values());
          pendingResizeHandlers.clear();
          for (const handler of waiting) {
            handler(width);
          }
        }
      });
    }
    return resizeObserver;
  };

  const ensureIntersectObserver = (): IntersectionObserver | null => {
    if (disconnected || typeof IntersectionObserver === "undefined") return null;
    if (!intersectObserver) {
      intersectObserver = new IntersectionObserver((entries) => {
        if (disconnected) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            intersectHandlers.get(entry.target)?.();
          }
        }
      }, { root: scrollRoot, rootMargin: "1200px 0px", threshold: 0 });
    }
    return intersectObserver;
  };

  return {
    observeResize(baseLine, onWidth) {
      const ro = ensureResizeObserver();
      if (!ro) return () => {};
      resizeHandlers.set(baseLine, onWidth);
      if (lastKnownWidth <= 0) {
        pendingResizeHandlers.set(baseLine, onWidth);
      }
      ro.observe(baseLine);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (resizeHandlers.get(baseLine) === onWidth) resizeHandlers.delete(baseLine);
        if (pendingResizeHandlers.get(baseLine) === onWidth) pendingResizeHandlers.delete(baseLine);
        resizeObserver?.unobserve(baseLine);
      };
    },
    observeIntersect(canvas, onVisible) {
      const io = ensureIntersectObserver();
      if (!io) return () => {};
      intersectHandlers.set(canvas, onVisible);
      io.observe(canvas);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (intersectHandlers.get(canvas) === onVisible) intersectHandlers.delete(canvas);
        intersectObserver?.unobserve(canvas);
      };
    },
    getLastKnownWidth() {
      return lastKnownWidth;
    },
    disconnect() {
      disconnected = true;
      pendingResizeHandlers.clear();
      resizeObserver?.disconnect();
      resizeObserver = null;
      intersectObserver?.disconnect();
      intersectObserver = null;
    },
  };
}

interface RestrictionCutRegionIndex {
  byId: Map<string, Set<HTMLElement>>;
  byTopCut: Map<number, Set<HTMLElement>>;
  byBottomCut: Map<number, Set<HTMLElement>>;
  activeHovered: Set<HTMLElement>;
  activeStackLabels: Set<HTMLElement>;
  add(mark: HTMLElement): void;
  remove(mark: HTMLElement): void;
  clearActiveHover(): void;
}

const restrictionCutRegionIndices = new WeakMap<HTMLElement, RestrictionCutRegionIndex>();

function addToIndexedSet<K>(map: Map<K, Set<HTMLElement>>, key: K, el: HTMLElement): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(el);
}

function removeFromIndexedSet<K>(map: Map<K, Set<HTMLElement>>, key: K, el: HTMLElement): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(el);
  if (set.size === 0) map.delete(key);
}

function createRestrictionCutRegionIndex(): RestrictionCutRegionIndex {
  const byId = new Map<string, Set<HTMLElement>>();
  const byTopCut = new Map<number, Set<HTMLElement>>();
  const byBottomCut = new Map<number, Set<HTMLElement>>();
  const activeHovered = new Set<HTMLElement>();
  const activeStackLabels = new Set<HTMLElement>();
  return {
    byId,
    byTopCut,
    byBottomCut,
    activeHovered,
    activeStackLabels,
    add(mark: HTMLElement) {
      const id = mark.dataset.restrictId;
      if (id) addToIndexedSet(byId, id, mark);
      if (mark.classList.contains("molbio-seq-restrict-cut-region")) {
        if (mark.dataset.restrictCutSide === "top") {
          const top = Number(mark.dataset.topCut);
          if (Number.isFinite(top)) addToIndexedSet(byTopCut, top, mark);
        } else if (mark.dataset.restrictCutSide === "bottom") {
          const bottom = Number(mark.dataset.bottomCut);
          if (Number.isFinite(bottom)) addToIndexedSet(byBottomCut, bottom, mark);
        }
      }
    },
    remove(mark: HTMLElement) {
      const id = mark.dataset.restrictId;
      if (id) removeFromIndexedSet(byId, id, mark);
      if (mark.classList.contains("molbio-seq-restrict-cut-region")) {
        if (mark.dataset.restrictCutSide === "top") {
          const top = Number(mark.dataset.topCut);
          if (Number.isFinite(top)) removeFromIndexedSet(byTopCut, top, mark);
        } else if (mark.dataset.restrictCutSide === "bottom") {
          const bottom = Number(mark.dataset.bottomCut);
          if (Number.isFinite(bottom)) removeFromIndexedSet(byBottomCut, bottom, mark);
        }
      }
      activeHovered.delete(mark);
    },
    clearActiveHover() {
      for (const el of activeHovered) {
        el.classList.remove("is-hovered", "is-cut-hovered", "is-bridge-hovered");
      }
      activeHovered.clear();
      for (const label of activeStackLabels) {
        label.classList.remove("is-stack-hovered");
      }
      activeStackLabels.clear();
    },
  };
}

/** Represents the current click-drag base selection. */
interface SelectionState {
  kind: "cursor" | "range";
  /** Coding orientation from a feature handoff or explicit strand action. */
  strand?: 1 | -1;
  /** 0-based start offset into the full range sequence (inclusive). */
  startOffset: number;
  /** 0-based end offset into the full range sequence (inclusive). */
  endOffset: number;
  /** Whether a drag is currently in progress. */
  dragging: boolean;
  /** Real browser drags emit a trailing click; consume it so it cannot clear the just-created range. */
  suppressNextPassiveClearClick: boolean;
  passiveClearSuppressionTimer: number | null;
  passiveClearSuppressionToken: number;
  /** The initial offset where mousedown was recorded. */
  anchorOffset: number;
  /**
   * Optional SECONDARY selection segment for feature-driven or keyboard selections
   * whose visible bases are disjoint in range-offset space. This is primarily an
   * origin-spanning circular feature (`feat.start > feat.end`) in a non-wrapping
   * full view, and can also occur when a partial display window wraps the origin
   * but clips a non-wrapping feature into two visible chunks. `null` for ordinary
   * drag / jump / click selections and keyboard ranges within the displayed span.
   */
  wrapTail: { lo: number; hi: number } | null;
}

interface ProgrammaticRangeSelectionDetail {
  /** Equal endpoints select one base unless explicitly restoring a caret. */
  kind?: "cursor" | "range";
  strand?: 1 | -1;
  /** 0-based inclusive offsets; equal endpoints select exactly one base. */
  start: number;
  end: number;
  anchor?: number;
  /**
   * Optional secondary segment for origin-wrapping circular ranges rendered in
   * a non-wrapping linear view.
   */
  wrapTail?: { lo: number; hi: number } | null;
  /** Default true. Keeps externally-driven selections in view without rerendering. */
  reveal?: boolean;
  /** When true, treat as an in-flight preview and defer action-bar rebuilds and row pinning. */
  transient?: boolean;
}

function disarmPassiveClearClickSuppression(selState: SelectionState): void {
  selState.passiveClearSuppressionToken++;
  selState.suppressNextPassiveClearClick = false;
  if (selState.passiveClearSuppressionTimer !== null) {
    window.clearTimeout(selState.passiveClearSuppressionTimer);
    selState.passiveClearSuppressionTimer = null;
  }
}

function armPassiveClearClickSuppression(selState: SelectionState): void {
  selState.passiveClearSuppressionToken++;
  selState.suppressNextPassiveClearClick = true;
  if (selState.passiveClearSuppressionTimer !== null) {
    window.clearTimeout(selState.passiveClearSuppressionTimer);
    selState.passiveClearSuppressionTimer = null;
  }
}

function expirePassiveClearClickSuppression(selState: SelectionState, delayMs = 400): void {
  if (!selState.suppressNextPassiveClearClick) return;
  if (selState.passiveClearSuppressionTimer !== null) {
    window.clearTimeout(selState.passiveClearSuppressionTimer);
  }
  const token = selState.passiveClearSuppressionToken;
  selState.passiveClearSuppressionTimer = window.setTimeout(() => {
    if (token !== selState.passiveClearSuppressionToken) return;
    disarmPassiveClearClickSuppression(selState);
  }, delayMs);
}

interface SelectionSnapshot {
  lo: number;
  hi: number;
  count: number;
  absStart: number;
  absEnd: number;
  wrapsOrigin: boolean;
  wrapTail?: { lo: number; hi: number } | null;
  subseq: string;
  gc: number;
  tmText: string;
  /** Why tmText is a dash ("Tm —"); empty when a value is shown. */
  tmNote: string;
  isCaret: boolean;
}

let nextPinnedTranslationCounter = 0;

export interface PinnedSequenceTranslation {
  id: string;
  key: string;
  source: "cds" | "plain";
  rules: string;
  dna: string;
  topology: import("./types").Plasmid["topology"];
  lo: number;
  hi: number;
  absStart: number;
  absEnd: number;
  count: number;
  wrapsOrigin: boolean;
  wrapTail: { lo: number; hi: number } | null;
  direction: SelectionTranslationDirection;
  frameLabel: SelectionTranslationFrameLabel;
  codonStart: number;
  protein: string;
  aaLength: number;
  featureName?: string;
  featureId?: string;
  featureKey?: string;
  /** Checksum of `dna`, kept so saving the pin never rehashes it. */
  dnaHash?: string;
  /** Genetic code and initiator handling of a CDS pinned as a plain range. */
  table?: 1 | 2 | 4 | 11;
  initiator?: boolean;
}

/** What a pane changed about its pins: one added, one removed, or all cleared. */
export interface PinnedSequenceChange {
  add?: PinnedSequenceTranslation;
  remove?: PinnedSequenceTranslation;
  clear?: boolean;
}

export interface LinearActionPanelState {
  translationIntent: SelectionTranslationDirection | null;
  translationFrame: SelectionTranslationFrame;
  translationFrameChosen: boolean;
  editIntent: SequenceEditIntent | null;
  editSelectionKey: string;
  editDraft: string;
  pinnedTranslations?: PinnedSequenceTranslation[];
  selectedFeatureKey?: string | null;
  restoreFocusToTrackSelect?: boolean;
}

export interface SearchRange {
  start: number;
  end: number;
}

interface SearchHighlightPayload {
  matchRanges: SearchRange[];
  activeRange: SearchRange | null;
  /** Optional full hit list + active index for incremental active-hit stepping. */
  allRanges?: readonly SearchRange[];
  activeIndex?: number;
}

interface RowSearchHighlight {
  startCol: number;
  endCol: number;
  active: boolean;
  /** The hit began on an earlier row, or goes on to a later one. */
  continuesBefore?: boolean;
  continuesAfter?: boolean;
  /** The whole hit's first and last base, for a hit that covers more than this row. */
  hitStart?: number;
  hitEnd?: number;
}

export type ContextTarget =
  | {
    kind: "selection";
    startOffset: number;
    endOffset: number;
    featureSegment?: FeatureSegment;
  }
  | {
    kind: "base";
    offset: number;
    absPos?: number;
  }
  | {
    kind: "feature";
    offset: number;
    featureSegment: FeatureSegment;
  };

export function resolveContextTarget(
  selection: { startOffset: number; endOffset: number; kind?: string; wrapTail?: { lo: number; hi: number } | null },
  clickedOffset: number | null,
  clickedFeature: FeatureSegment | null,
  featureTrackHit: boolean = clickedFeature != null,
): ContextTarget | null {
  const hasSelection = selection.startOffset >= 0 && selection.endOffset >= selection.startOffset;
  const tail = selection.wrapTail;
  const inside = clickedOffset != null && (
    (clickedOffset >= selection.startOffset && clickedOffset <= selection.endOffset)
    || (tail != null && clickedOffset >= tail.lo && clickedOffset <= tail.hi)
  );
  // A bar over selected bases has both annotation and range actions. Elsewhere
  // an explicit bar hit keeps its own menu, and a base hit keeps the range.
  if (hasSelection && (inside || (!featureTrackHit && selection.kind === "range"))) {
    return {
      kind: "selection",
      startOffset: selection.startOffset,
      endOffset: selection.endOffset,
      ...(featureTrackHit && clickedFeature ? { featureSegment: clickedFeature } : {}),
    };
  }
  if (clickedFeature && clickedOffset != null) {
    return {
      kind: "feature",
      offset: clickedOffset,
      featureSegment: clickedFeature,
    };
  }
  if (clickedOffset != null) {
    return {
      kind: "base",
      offset: clickedOffset,
    };
  }
  return null;
}

interface RowInteractionCache {
  baseSpans: HTMLElement[];
  endCaretEl?: HTMLElement;
  complementSpans: HTMLElement[];
  baseLineEl: HTMLElement | null;
  complementLineEl: HTMLElement | null;
  baseStripEl: HTMLElement | null;
  complementStripEl: HTMLElement | null;
  baseSelectionOverlayEl: HTMLElement | null;
  complementSelectionOverlayEl: HTMLElement | null;
  searchHighlights: RowSearchHighlight[];
  /** Feature-hover bands last applied to this row (canvas only). */
  hoverBands?: RowSearchHighlight[];
  rowEl: HTMLElement;
  /**
   * present only on canvas-rendered rows.
   * The canvas element that paints base chars + complement.
   */
  canvasEl?: HTMLCanvasElement;
  /**
   * triggers a full repaint of the canvas row with
   * updated selection and search-highlight state.  Only set on canvas rows.
   */
  repaintRow?: (patch: CanvasRowRepaintPatch) => void;
  /** Canvas rows only: paint a pending state now instead of on the next frame. */
  paintNow?: (cssWidth: number) => { allocate(): void; setFont(): void; size(): void; paint(): void } | undefined;
  /**
   * caret overlay div for canvas rows.
   * Positioned via left px on zero-length (click) selections.
   */
  canvasCaretEl?: HTMLDivElement;
  /** Dispose row-owned drag listeners and canvas observers before recycling. */
  dispose?: () => void;
  /** Active feature-resize disposers, including handles rebuilt by partial refresh. */
  featureDisposers?: Set<() => void>;
  /** Current restriction label track element for direct disposal on virtualization. */
  restrictTrackEl?: HTMLElement | null;
  /** Restriction cut and recognition mark elements owned by this row. */
  restrictionMarks?: HTMLElement[];
}

/**
 * Patch argument for `repaintRow` — carries updated overlay state without
 * requiring a full row rebuild.
 */
export interface CanvasRowRepaintPatch {
  selLo: number;
  selHi: number;
  /** optional secondary wrap-tail segment (origin-spanning feature). */
  selTailLo?: number;
  selTailHi?: number;
  searchHighlights: RowSearchHighlight[];
  /** Feature-hover bands for this repaint (omitted = none). */
  hoverBands?: RowSearchHighlight[];
  /** Canvas rows must repaint the lower strand when the complement chip changes. */
  complementVisible?: boolean;
}

interface RenderedRowResult {
  rowEl: HTMLElement;
  cache: RowInteractionCache;
}

interface CanvasRowBuildResult {
  baseLine: HTMLElement;
  complementLine: HTMLElement;
  canvasEl: HTMLCanvasElement;
  repaintRow: (patch: CanvasRowRepaintPatch) => void;
  paintNow: (cssWidth: number) => { allocate(): void; setFont(): void; size(): void; paint(): void } | undefined;
  /** Selection overlay elements (null: canvas handles selection visually). */
  baseSelectionOverlayEl: null;
  complementSelectionOverlayEl: null;
  baseStripEl: null;
  complementStripEl: null;
  /** caret overlay div for zero-length (click) selections. */
  canvasCaretEl: HTMLDivElement;
  dispose: () => void;
}

interface SequenceLineBuildResult {
  line: HTMLElement;
  spans: HTMLElement[];
  stripEl: HTMLElement | null;
  selectionOverlayEl: HTMLElement | null;
}

interface SequenceSelectionLane {
  laneEl: HTMLElement;
  stripEl: HTMLElement;
  complementLaneEl?: HTMLElement | null;
  complementStripEl?: HTMLElement | null;
}

type SequenceSelectionLaneKind = "top" | "bottom";

interface SequenceSelectionStrip {
  kind: SequenceSelectionLaneKind;
  lineEl: HTMLElement;
  stripEl: HTMLElement;
}

interface ResolvedRowSelectionTarget {
  rangeOffset: number;
  laneKind: SequenceSelectionLaneKind;
  lineEl: HTMLElement;
  stripEl: HTMLElement;
}

interface LinearRenderMetrics {
  featureTrackHeightEm: number;
  featureTrackMinPx: number;
  featureLaneGapEm: number;
  restrictTrackHeightEm: number;
  restrictLabelLaneStepEm: number;
  restrictLabelBaseBottomEm: number;
  /** Width of one enzyme-name letter in base columns, which the lane packer reserves per letter. */
  restrictLabelColsPerChar: number;
  /** Clear columns the lane packer keeps between two names that share a lane. */
  restrictLabelLaneGapCh: number;
  /** Width of one base cell in CSS px, when feature names are fitted to bars by width. */
  featureNameCellPx: number | null;
  /** Font feature names are measured in, resolved once per render pass; null counts characters instead. */
  featureNameFont: string | null;
  rowPlaceholderSeedPx: number;
}

interface RowDragMetric {
  idx: number;
  top: number;
  height: number;
  baseTop: number;
  baseHeight: number;
  baseLeft: number;
  baseWidth: number;
}

/**
 * Options for `renderLinearSequence` that extend rendering behaviour beyond the layout.
 */
export interface RenderLinearOptions<EditResult extends void | Promise<void> = void | Promise<void>> {
  /**
   * Obsidian `App` reference. Right-click
   * delete needs a themed confirm dialog (replacing the native browser
   * confirm prompt), and Obsidian's `Modal` constructor requires an `App`.
   * Optional for backward compatibility — when missing, the delete is
   * dispatched without a confirm step (the caller's Cmd-Z chain remains
   * the safety net).
   */
  app?: App;
  /** Exact vault path of the displayed record, resolved by the owning view. */
  recordPath?: string | null;
  /**
   * Optional stable host outside the virtualized root for the selection
   * action bar. When provided, the renderer appends the action bar there
   * instead of inside `.molbio-seq-root`.
   */
  actionBarHost?: HTMLElement;
  /**
   * Called when the user selects "Bookmark this position" in the context menu.
   * Receives the 1-based absolute position.
   */
  onBookmark?: (pos: number) => void;
  /**
   * Called when the user selects "BLAST Search (in-plugin)" from the context menu.
   * Receives the selected subsequence and its 1-based absolute start/end positions.
   * If not provided, the context menu item is not shown.
   */
  onBlastSearch?: (sequence: string, absStart: number, absEnd: number) => void;
  /**
   * If provided, a mini-map strip is prepended above the row list.
   * The value is the scroll container element (used for the viewport rect).
   */
  miniMapScrollContainer?: HTMLElement;
  /**
   * Called when the user chooses "Create feature from selection" via the
   * context menu or the `i` keyboard shortcut. Receives the 1-based absolute
   * start and end positions of the current selection.
   *
   * If not provided, the context menu item is disabled and the shortcut is
   * a no-op.
   */
  onCreateFeatureFromSelection?: (absStart: number, absEnd: number) => void;
  /**
   * Called when the user chooses "Create primer from selection" via the
   * context menu or the `p` keyboard shortcut. Receives the selected
   * subsequence (uppercase) plus 1-based absolute start and end positions.
   *
   * Only fired when selection length is 10–60 bp. If not provided, the
   * context menu item is disabled and the shortcut is a no-op.
   */
  onCreatePrimerFromSelection?: (sequence: string, absStart: number, absEnd: number) => void;
  /**
   * Selection bar "Design primers": open primer design on the selected feature
   * or range (1-based absolute bounds). The button is hidden when omitted.
   */
  onDesignPrimersFromSelection?: (absStart: number, absEnd: number) => void;
  /**
   * Selection bar "PCR": open virtual PCR with its primer designer on the
   * selected feature or range. The button is hidden when omitted.
   */
  onPcrFromSelection?: (absStart: number, absEnd: number) => void;
  /**
   * Called when the user chooses to create a durable reverse-complement note
   * from the selected range.
   */
  onCreateReverseComplementSelection?: (sequence: string, absStart: number, absEnd: number) => EditResult;
  /**
   * Show a forward (+1 from the selected 5'→3' sequence) translation for the current selection.
   */
  onTranslateSelection?: (sequence: string, absStart: number, absEnd: number) => void;
  /**
   * Show a reverse-strand (-1 from the selected range's reverse complement) translation.
   */
  onReverseTranslateSelection?: (sequence: string, absStart: number, absEnd: number) => void;

  // ── Feature mutation callbacks ───────────────────────────────────

  /** Open an edit-feature modal for the right-clicked feature. */
  onEditFeature?: (feature: import("./types").Feature, yamlIndex: number) => void;
  /** Delete the right-clicked feature (after two-click confirmation). */
  onDeleteFeature?: (feature: import("./types").Feature, yamlIndex: number) => EditResult;
  /** Duplicate the right-clicked feature (append _copy). */
  onDuplicateFeature?: (feature: import("./types").Feature, yamlIndex: number) => EditResult;
  /** Change the color of the right-clicked feature to `newColor`. */
  onChangeFeatureColor?: (feature: import("./types").Feature, yamlIndex: number, newColor: string) => EditResult;
  /** Nudge the start or end of the right-clicked feature by `delta` bases. */
  onNudgeFeatureLinear?: (feature: import("./types").Feature, yamlIndex: number, which: "start" | "end", delta: number) => EditResult;
  /** Reverse the strand of the right-clicked feature (1→−1, −1→1, 0→0). */
  onReverseFeatureStrand?: (feature: import("./types").Feature, yamlIndex: number) => EditResult;
  /** Translate a feature and show the caller-owned result UI. */
  onTranslateFeature?: (feature: import("./types").Feature, yamlIndex: number) => void;
  /** Create a primer from a feature's sequence when supported by the caller. */
  onCreatePrimerFromFeature?: (feature: import("./types").Feature, yamlIndex: number) => void;
  /**
   * Called when the user drags a resize handle to a new position.
   * Receives the feature, its YAML index, which end was dragged, and the
   * new proposed 1-based absolute plasmid position. The caller is responsible
   * for clamping/wrapping and persisting the change.
   */
  onResizeFeature?: (feature: import("./types").Feature, yamlIndex: number, which: "start" | "end", newAbsPos: number) => EditResult;
  /**
   * Show a transient toast message to the user.
   * Caller provides the implementation (e.g. `new Notice(msg)`).
   */
  onNotice?: (msg: string) => void;

  /**
   * How feature boxes are laid out relative to the base sequence.
   *
   * - `"track"` (default): feature boxes render in a
   *   separate track div above the bases line — opaque, traditional layout.
   * - `"inline"`: feature boxes are overlaid directly on top of the bases
   *   line using absolute positioning with semi-transparent backgrounds,
   *   so the nucleotide letters are visible through the color.
   */
  featureLayout?: "track" | "inline";

  /**
   * When true (track layout only), the per-row annotation tracks (translation /
   * ORF) are placed ABOVE the bases instead of below — so a row reads
   * features → translation → ruler → bases. Implemented as
   * a DOM-order change in normal block flow (NOT a flex reorder), so row-height
   * measurement and selection-wash virtualization are unaffected. Inline layout
   * is unchanged (the feature overlay already sits on the bases).
   */
  annotationsAbove?: boolean;

  /**
   * Row height cache from a previous render of the same layout.
   * When provided, placeholder heights are seeded from these values
   * instead of PLACEHOLDER_SEED_PX, preventing scroll drift on rerender.
   */
  prevRowHeightCache?: number[];
  /** Pending caret/keys across renders; replaying delivers already-captured keys without moving focus. */
  keyboardEdit?: { queue: Promise<void>; cursor: number | null; generation?: number; pendingLength?: number; replaying?: boolean; invalidNoticeAt?: number };

  /**
   * Called after a row height is measured, with the full current cache.
   * Used by the view layer to persist heights across rerenders.
   */
  onRowHeightCacheUpdate?: (cache: number[]) => void;
  /**
   * A row's enzyme names and cut marks were built or rebuilt (the row came into
   * view, the enzyme set changed, or a settled zoom repacked the names). They are
   * new elements, so a host that marks the selected site marks them again here.
   */
  onRestrictionRowBuilt?: (rowEl: HTMLElement) => void;
  /**
   * The id of the selected cut site, if any. A row built as it scrolls into view
   * gives that site's name a lane before the rest, as a rebuilt row does.
   */
  selectedRestrictionSiteId?: () => string | null | undefined;
  /** When the selection is a cut site, its enzyme and the digest that starts from it. */
  selectedSiteDigest?: () => { enzyme: string; open: () => void } | null;

  /**
   * Selection state from a previous render. When provided, the selection
   * is restored after the DOM is rebuilt (offsets are 0-based into rangeSeq).
   */
  initialSelection?: { kind?: "cursor" | "range"; start: number; end: number; anchor: number; strand?: 1 | -1; wrapTail?: { lo: number; hi: number } | null };
  /**
   * Optional pane-owned mutable state that survives same-record re-wraps,
   * resizes, and renderer swaps (open Translate sheet/frame + Edit draft).
   */
  actionPanelState?: LinearActionPanelState;
  /**
   * Optional bridge to the host's persistent whole-sequence translation track
   * (View -> Translation / Frame) so the translation sheet can control it
   * directly in sync with the toolbar menu.
   */
  sequenceTranslationTrack?: {
    getValue: () => string;
    setValue: (mode: string) => void;
    supportsCds: boolean;
  };
  /** Compact file-scoped pins to validate and hydrate on mount. */
  initialPins?: StoredFileTranslationPins | null;
  /** Called whenever pinned translations are added, removed, or cleared. */
  onPinsChange?: (pins: readonly PinnedSequenceTranslation[], change: PinnedSequenceChange) => void;

  /**
   * Called whenever the selection changes (or is cleared → null).
   * Used by the view layer to persist selection across rerenders.
   *
   * `sel` carries 0-based offsets into the displayed range (rangeSeq), NOT
   * absolute plasmid positions — convert via rangeOffsetToAbsolutePosition.
   *
   * `meta.featureDriven` distinguishes a feature-driven selection
   * (echo from a MAP→SEQ feature handoff routed through applyFeatureSelection,
   * which passes `suppressRangeTranslation: true`) from a GENUINE user drag /
   * click / keyboard selection. The base-range→map band must fire ONLY on
   * genuine user drags, so consumers gate on `meta.featureDriven === false`.
   * `meta.transient` is true while a pointer drag is still moving. Consumers
   * can keep the base-level paint live while deferring persistence, molecular
   * metrics, and cross-surface synchronization until the settled callback that
   * follows pointer-up. The second argument is optional and additive: existing
   * consumers that only read `sel` are unaffected.
   */
  onSelectionChange?: (
    sel: { kind?: "cursor" | "range"; start: number; end: number; anchor: number; strand?: 1 | -1; wrapTail?: { lo: number; hi: number } | null } | null,
    meta?: { featureDriven: boolean; transient: boolean },
  ) => void;
  /**
   * invoked when the user explicitly clears the selection via Escape. The
   * view layer dispatches a `kind:"clear"` selection handoff so the synced map
   * deselects too. Distinct from `onSelectionChange(null)` (which also fires on
   * programmatic / feature-driven clears that must NOT propagate a deselect).
   */
  onUserClearSelection?: () => void;
  /** Focus the sequence search input. */
  onFocusSearch?: () => void;
  /** Focus the jump-to-position / annotation input. */
  onFocusJump?: () => void;
  /** Workbench selection at key arrival, retained across slow writes/renders. */
  getSelectionGeneration?: () => number;
  /**
   * Apply a selection-driven sequence edit in the owning view layer.
   * The renderer handles the inline editor and preview; the view owns writes.
   */
  onApplySequenceEdit?: (request: SequenceEditRequest, selectionGeneration?: number, ordered?: boolean) => Promise<void> | void;
  /** Standalone blocks order keyboard edits and history on the same file queue. */
  queueKeyboardEdit?: (edit: () => Promise<void>) => Promise<void>;

  /**
   * partial chip-track refresh callbacks.
   *
   * Called once after `renderLinearSequence` finishes building the DOM.
   * The provided callbacks let the chip layer update only the affected DOM
   * elements in materialized rows — avoiding a full DOM teardown and rebuild
   * on each toggle.
   *
   * Each callback accepts a fresh `LinearLayout` (computed cheaply by
   * `computeLinearLayout` with updated options) and patches every currently-
   * materialized row in place.
   */
  onChipPartialRefreshReady?: (callbacks: ChipPartialRefreshCallbacks) => void;

  /**
   * when true, base characters and the complement strand
   * are painted onto a `<canvas>` element instead of individual `<span>` elements.
   * All overlays (features, restriction, ORF, GC, translation, caret) remain DOM.
   * Defaults to false.  Silently falls back to the DOM path if
   * `canvas.getContext("2d")` returns null (headless/test environments).
   */
  useCanvasRenderer?: boolean;
  /** Workbench-owned canvases retained across row rerenders and tab mounts. */
  canvasPool?: HTMLCanvasElement[];

  /**
   * Host surface using the shared linear renderer.
   *
   * The markdown codeblock keeps the default styling. Workbench callers use
   * this to opt into tighter leaf-owned chrome without changing layout math.
   */
  surface?: "codeblock" | "workbench";
  /**
   * Width of one base cell in CSS px. When set, a feature name is fitted to its
   * bar by its measured width in the interface face (see `featureNameWidthPx`)
   * instead of by character count, so a name is shortened only when it would
   * not fit.
   */
  featureNameCellPx?: number;

  /**
   * Visual density preset for row-local chrome.
   *
   * Workbench mode keeps the same fixed-width biological coordinate math while
   * using smaller deterministic track heights for the split-pane product
   * surface. Codeblocks keep the default density.
   */
  density?: "default" | "workbench";

  /** Accessible label for the sequence region. */
  ariaLabel?: string;
}

/**
 * Per-track partial DOM refresh callbacks exposed by `renderLinearSequence`.
 * The chip layer calls the appropriate function instead of triggering a full
 * rerender when a track is toggled on/off.
 */
export interface ChipPartialRefreshCallbacks {
  /** Re-render the translation / multi-frame / ORF-container sections. */
  refreshTranslation: (newLayout: LinearLayout) => void;
  /** Re-render the restriction site track. Returns false if the row geometry changed. */
  refreshRestriction: (newLayout: LinearLayout) => boolean;
  /** Re-render the independent ORF row. Returns false if the row geometry changed. */
  refreshOrfs: (newLayout: LinearLayout) => boolean;
  /**
   * Swap the feature-track section between "inline" overlay and "track" mode.
   * Accepts the new featureLayout value and the layout whose feature data to render.
   */
  refreshInlineLayout: (featureLayout: "inline" | "track", newLayout: LinearLayout) => void;
  /**
   * Repaint all canvas rows after CSS-only track chips change. DOM rows use
   * data-active-tracks directly, but painted canvas strands/rails need a redraw.
   */
  refreshGcCanvasRows: (options?: { visibleOnly?: boolean }) => void;
  /**
   * Fit feature names and pack enzyme names again for a new base-cell width (after
   * a zoom settles or the font size changes) or after fonts finish loading. Rows
   * built later use the same metrics. Returns whether enzyme tracks were rebuilt.
   */
  refreshFeatureNameMetrics: (featureNameCellPx?: number) => boolean;
  /**
   * Rebuild the enzyme track of the built row that holds `el`, so a site selected
   * while folded into "+N more" gets its own lane at once. Returns whether a row
   * was rebuilt.
   */
  rebuildRestrictionRowOf?: (el: Element) => boolean;
}

function validFeatureNameCellPx(cellPx: number | undefined): number | null {
  return typeof cellPx === "number" && Number.isFinite(cellPx) && cellPx > 0 ? cellPx : null;
}

function resolveLinearRenderMetrics(renderOpts: RenderLinearOptions): LinearRenderMetrics {
  if (renderOpts.density === "workbench" || renderOpts.surface === "workbench") {
    return {
      featureTrackHeightEm: WORKBENCH_FEATURE_TRACK_HEIGHT_EM,
      featureTrackMinPx: WORKBENCH_FEATURE_TRACK_MIN_PX,
      featureLaneGapEm: WORKBENCH_FEATURE_LANE_GAP_EM,
      restrictTrackHeightEm: WORKBENCH_RESTRICT_TRACK_HEIGHT_EM,
      restrictLabelLaneStepEm: WORKBENCH_RESTRICT_LABEL_LANE_STEP_EM,
      restrictLabelBaseBottomEm: WORKBENCH_RESTRICT_LABEL_BASE_BOTTOM_EM,
      restrictLabelColsPerChar: workbenchRestrictLabelColsPerChar(renderOpts.featureNameCellPx),
      restrictLabelLaneGapCh: WORKBENCH_RESTRICT_LABEL_CLEARANCE_CH,
      featureNameCellPx: validFeatureNameCellPx(renderOpts.featureNameCellPx),
      featureNameFont: null,
      rowPlaceholderSeedPx: WORKBENCH_ROW_PLACEHOLDER_SEED_PX,
    };
  }
  return {
    featureTrackHeightEm: FEATURE_TRACK_HEIGHT_EM,
    featureTrackMinPx: FEATURE_TRACK_MIN_TARGET_PX,
    featureLaneGapEm: FEATURE_LANE_GAP_EM,
    restrictTrackHeightEm: RESTRICT_TRACK_HEIGHT_EM,
    restrictLabelLaneStepEm: RESTRICT_LABEL_LANE_STEP_EM,
    restrictLabelBaseBottomEm: RESTRICT_LABEL_BASE_BOTTOM_EM,
    restrictLabelColsPerChar: RESTRICT_LABEL_WIDTH_CH_PER_CHAR,
    restrictLabelLaneGapCh: RESTRICT_LABEL_LANE_GAP_CH,
    featureNameCellPx: validFeatureNameCellPx(renderOpts.featureNameCellPx),
    featureNameFont: null,
    rowPlaceholderSeedPx: ROW_PLACEHOLDER_SEED_PX,
  };
}

const linearRenderDisposers = new WeakMap<HTMLElement, () => void>();

/**
 * Render a `LinearLayout` into `container`. Empties the container first,
 * then builds and appends all child elements.
 */
export function renderLinearSequence(
  container: HTMLElement,
  layout: LinearLayout,
  options: RenderLinearOptions = {},
): (() => void) {
  linearRenderDisposers.get(container)?.();

  function sequenceAction<Args extends unknown[]>(
    label: string,
    action: (...args: Args) => void | Promise<unknown>,
  ): (...args: Args) => void {
    return observeAction(action, error => {
      const message = `${label} failed: ${safeErrorMessage(error)}`;
      if (!renderDisposed && options.onNotice) options.onNotice(message);
      else console.warn("[molbio]", message);
    });
  }

  // Menus, keyboard shortcuts and drag handles share these callbacks. Observe
  // their promises once here without changing options reused by another mount.
  const renderOpts: RenderLinearOptions<void> = {
    ...options,
    onCreateReverseComplementSelection: options.onCreateReverseComplementSelection && sequenceAction("Create reverse-complement note", options.onCreateReverseComplementSelection),
    onNudgeFeatureLinear: options.onNudgeFeatureLinear && sequenceAction("Nudge feature", options.onNudgeFeatureLinear),
    onReverseFeatureStrand: options.onReverseFeatureStrand && sequenceAction("Reverse feature strand", options.onReverseFeatureStrand),
    onDuplicateFeature: options.onDuplicateFeature && sequenceAction("Duplicate feature", options.onDuplicateFeature),
    onChangeFeatureColor: options.onChangeFeatureColor && sequenceAction("Change feature color", options.onChangeFeatureColor),
    onDeleteFeature: options.onDeleteFeature && sequenceAction("Delete feature", options.onDeleteFeature),
    onResizeFeature: options.onResizeFeature && sequenceAction("Resize feature", options.onResizeFeature),
  };

  // Read styles before the old rows go: a style read while the pane is empty lays
  // it out with no height, and the browser then moves the reader back to base 1.
  const metrics = resolveLinearRenderMetrics(renderOpts);
  // Names are measured in the face the look gives them here; resolved once for this pass.
  if (metrics.featureNameCellPx !== null) metrics.featureNameFont = resolveFeatureNameFont(container);
  // A menu that loses the keyboard lays the pane out too, so this pane's old Sequence
  // track picker lets go of it here; the new one takes it once it is in the sheet.
  // Another pane's picker keeps the keyboard.
  let releasedTrackSelect: HTMLElement | null = null;
  if (renderOpts.actionPanelState?.restoreFocusToTrackSelect) {
    const active = container.ownerDocument.activeElement as HTMLElement | null;
    if (active?.matches(".molbio-seq-translation-track-select") && (renderOpts.actionBarHost ?? container).contains(active)) {
      active.blur();
      releasedTrackSelect = active;
    }
  }

  // Clear previous content.
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }

  // ── prefers-reduced-motion fallback ─────────────────────────────
  // Users who have opted in to reduced motion get the DOM path unconditionally.
  // This is the conservative a11y fallback.
  // Keep the caller's options immutable: Workbench rerenders can reuse the same
  // object, and a transient media-query result must not permanently disable the
  // canvas path for a later render.
  const reducedMotionRequested =
    renderOpts.useCanvasRenderer &&
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let effectiveRenderOpts = reducedMotionRequested
    ? { ...renderOpts, useCanvasRenderer: false }
    : renderOpts;
  if (reducedMotionRequested) {
    console.debug(
      "[molbio] prefers-reduced-motion is set — forcing DOM renderer (canvas disabled).",
    );
  }

  const root = document.createElement("div");
  root.className = renderOpts.surface === "workbench"
    ? "molbio-seq-root molbio-seq-root--workbench"
    : "molbio-seq-root";
  container.appendChild(root);
  const sequenceScrollEl = container.closest<HTMLElement>(".molbio-seq-container") ?? container;
  const canvasObserverHub = createCanvasRowObserverHub(sequenceScrollEl);
  const restrictionCutIndex = createRestrictionCutRegionIndex();
  restrictionCutRegionIndices.set(root, restrictionCutIndex);
  const clickScrollRestorer = createClickScrollRestoreController(root.ownerDocument);

  // ── Root region role / label / aria-live ────────────────────────────────
  // role="region" and aria-label are applied in the keyboard setup block below.
  // Set aria-live="off" here so only the inner sr-region announces changes.
  root.setAttribute("aria-live", "off");

  // ── Hidden sr-only aria-live region ─────────────────────────────────────
  const srRegionId = `molbio-seq-sr-region-${++_srRegionCounter}`;
  const srLabelId = `molbio-seq-label-${_srRegionCounter}`;
  const srHelpId = `molbio-seq-help-${_srRegionCounter}`;
  const srLabel = document.createElement("div");
  srLabel.className = "molbio-seq-sr-region";
  srLabel.id = srLabelId;
  srLabel.textContent = renderOpts.ariaLabel ?? "Sequence view";
  root.appendChild(srLabel);
  removeObsidianTooltipText(srLabel.textContent);

  const srHelp = document.createElement("div");
  srHelp.className = "molbio-seq-sr-region";
  srHelp.id = srHelpId;
  srHelp.textContent =
    "Use arrow keys to navigate the sequence view. Hold Shift while using arrow keys to extend a selection.";
  root.appendChild(srHelp);

  const srRegion = document.createElement("div");
  srRegion.className = "molbio-seq-sr-region";
  srRegion.setAttribute("aria-live", "polite");
  srRegion.setAttribute("aria-atomic", "true");
  srRegion.id = srRegionId;
  root.appendChild(srRegion);
  let _srLastText = "";

  /**
   * Announce text to screen readers via the polite aria-live region.
   * Skips announcement if the text is identical to the previous one.
   */
  function announceToSR(text: string): void {
    if (text === _srLastText) return;
    _srLastText = text;
    srRegion.textContent = text;
  }

  // Warnings banner.
  if (layout.warnings.length > 0) {
    const banner = document.createElement("div");
    banner.className = "molbio-seq-warnings";
    for (const w of layout.warnings) {
      const p = document.createElement("p");
      p.textContent = w;
      banner.appendChild(p);
    }
    root.appendChild(banner);
  }

  // Empty state.
  if (layout.rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "molbio-seq-empty";
    empty.textContent = "No sequence to display.";
    root.appendChild(empty);
    // No new picker follows: a picker its host kept has the keyboard again.
    if (releasedTrackSelect?.isConnected) releasedTrackSelect.focus({ preventScroll: true });
    return () => {};
  }

  // ── Selection state (closure-local, not global) ──────────────────────────
  const selState: SelectionState = {
    kind: "cursor",
    startOffset: -1,
    endOffset: -1,
    dragging: false,
    suppressNextPassiveClearClick: false,
    passiveClearSuppressionTimer: null,
    passiveClearSuppressionToken: 0,
    anchorOffset: -1,
    wrapTail: null,
  };

  // Restore selection from a previous render (e.g. after chip toggle / CRUD).
  if (renderOpts.initialSelection) {
    const s = renderOpts.initialSelection;
    selState.kind = s.kind ?? (s.start === s.end ? "cursor" : "range");
    selState.startOffset = s.start;
    selState.endOffset = s.end;
    selState.anchorOffset = s.anchor;
    selState.strand = s.strand;
    // restore the origin-wrap tail segment too. Without this, an
    // origin-spanning feature selection loses its post-origin [1..end] half on
    // any rerender (chip toggle / CRUD reload) and renders half-highlighted.
    selState.wrapTail = s.wrapTail ?? null;
  }

  // Build rangeSeq with a single topology-aware slice of
  // the underlying plasmid sequence instead of joining row.bases (which
  // would allocate ~833 intermediate strings for a 50 kbp plasmid at wrap=60).
  // This mirrors the formula used by computeLinearLayout itself:
  // non-wrapping → single slice; origin-wrapping
  // circular → tail || head. layout.rangeStart/rangeEnd are post-clamp, so
  // linear-with-wrap fallback (which rewrites them to 1..length) is already
  // handled by the simple branch below. plasmid.sequence is technically
  // optional but if it were missing layout.rows would be empty and the
  // empty-state early return above would have fired.
  const isWrappingRange = layout.plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
  const plasmidSeq = layout.plasmid.sequence ?? "";
  const rangeSeq = isWrappingRange
    ? (
        plasmidSeq.slice(layout.rangeStart - 1) +
        plasmidSeq.slice(0, layout.rangeEnd)
      ).toUpperCase()
    : plasmidSeq.slice(layout.rangeStart - 1, layout.rangeEnd).toUpperCase();
  const rowInteractionCache: Array<RowInteractionCache | null> = new Array(layout.rows.length).fill(null);
  const protectedSelectionRows = new Set<HTMLElement>();
  const protectSelectionRow = (rowEl: HTMLElement): void => {
    protectedSelectionRows.add(rowEl);
  };
  const releaseSelectionRow = (rowEl: HTMLElement): void => {
    protectedSelectionRows.delete(rowEl);
  };

  // Off-DOM canvas pool.
  // When a canvas row is virtualized the <canvas> element is detached from the
  // DOM. Rather than discarding it (which forces a new GPU texture allocation on
  // rematerialisation), we push it onto this LIFO stack (max 48 items) and pop
  // it the next time buildCanvasRow needs a canvas element.
  // Only used when useCanvasRenderer is true; harmless (empty) otherwise.
  const CANVAS_POOL_MAX = 48;
  const canvasPool: HTMLCanvasElement[] = renderOpts.canvasPool ?? [];
  let paintedSelLo = -1;
  let paintedSelHi = -1;
  let paintedTail: { lo: number; hi: number } | null = null; // last-painted wrap-tail
  let lastPaintWasDrag = false;
  let selectionPaintRaf = 0;
  let actionBarUpdateRaf = 0;
  // The renderer can be torn down while a selection/action-bar frame is still
  // queued.  Cancellation is best-effort in browsers (and deliberately a
  // no-op in a few host/test schedulers), so callbacks also check this flag
  // before touching the old row cache or action-bar DOM.
  let renderDisposed = false;
  type RendererRaf = { id: number; cancelled: boolean };
  type RendererTimer = { id: ReturnType<typeof setTimeout> | null; cancelled: boolean };
  const rendererRafs = new Set<RendererRaf>();
  const rendererTimers = new Set<RendererTimer>();
  const queueRendererRaf = (callback: FrameRequestCallback): number => {
    const record: RendererRaf = { id: 0, cancelled: false };
    let firedSynchronously = false;
    record.id = requestOverlayAnimationFrame((timestamp) => {
      firedSynchronously = true;
      rendererRafs.delete(record);
      if (record.cancelled || renderDisposed) return;
      callback(timestamp);
    });
    // A few deterministic hosts invoke rAF synchronously. Do not retain a
    // record that has already run, otherwise cleanup would hold a stale id.
    if (!firedSynchronously) rendererRafs.add(record);
    return record.id;
  };
  const queueRendererTimeout = (callback: () => void, delay: number): ReturnType<typeof setTimeout> => {
    const record: RendererTimer = { id: null, cancelled: false };
    const timer = setTimeout(() => {
      rendererTimers.delete(record);
      if (record.cancelled || renderDisposed) return;
      callback();
    }, delay);
    record.id = timer;
    rendererTimers.add(record);
    return timer;
  };
  const cancelRendererTimeout = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer === null) return;
    for (const record of rendererTimers) {
      if (record.id !== timer) continue;
      record.cancelled = true;
      rendererTimers.delete(record);
      break;
    }
    clearTimeout(timer);
  };
  const cancelRendererTasks = (): void => {
    for (const record of rendererRafs) {
      record.cancelled = true;
      cancelOverlayAnimationFrame(record.id);
    }
    rendererRafs.clear();
    for (const record of rendererTimers) {
      record.cancelled = true;
      if (record.id !== null) clearTimeout(record.id);
    }
    rendererTimers.clear();
  };
  const sharedActionPanelState = renderOpts.actionPanelState;
  let activeEditIntent: SequenceEditIntent | null = sharedActionPanelState?.editIntent ?? null;
  // Translate is a live toggle: once on it follows the selection until it is
  // turned off. The frame chips pick the reading frame;
  // until one is picked, a selection on the bottom strand reads as -1.
  let activeTranslationIntent: SelectionTranslationDirection | null = sharedActionPanelState?.translationIntent ?? null;
  let activeTranslationFrame: SelectionTranslationFrame = sharedActionPanelState?.translationFrame ?? 1;
  let translationFrameChosen = sharedActionPanelState?.translationFrameChosen ?? false;
  let applyEditBusy = false;
  let activeEditSelectionKey = sharedActionPanelState?.editSelectionKey ?? "";
  let activeTranslationSelectionKey = "";
  let copyFallbackSelectionKey = "";
  const keyboardEdit = renderOpts.keyboardEdit ?? { queue: Promise.resolve(), cursor: null };
  let featureHandoffSelectionKey = "";
  let selectedFeatureForBoxes: Feature | null = null;
  let selectedFeatureYamlIndex: number | null = null;
  const vrm = new VirtualRowManager();
  let paintedTranslationTrackKey = "";
  let committedTranslationTrack: {
    key: string;
    selection: SelectionSnapshot;
    preview: SelectionTranslationPreview;
  } | null = null;
  function buildPinnedTranslationKey(
    source: "cds" | "plain",
    lo: number,
    hi: number,
    wrapTail: { lo: number; hi: number } | null | undefined,
    direction: SelectionTranslationDirection,
    frameLabel: SelectionTranslationFrameLabel,
    codonStart: number,
    rules: string,
    featureId?: string,
  ): string {
    const tailKey = wrapTail ? `${wrapTail.lo}:${wrapTail.hi}` : "";
    const identity = source === "cds" ? `:id=${featureId}` : "";
    return `${source}${identity}:${lo}:${hi}:${tailKey}:${direction}:${frameLabel}:${codonStart}:${rules}`;
  }

  const pinnedTranslations: PinnedSequenceTranslation[] = (() => {
    const valid: PinnedSequenceTranslation[] = [];
    const seen = new Set<string>();
    const stored = renderOpts.initialPins;
    const { features, length: pLen, topology: topo } = layout.plasmid;
    const rLen = rangeSeq.length;
    // Initial pins, even none, are the note's own; without them the pane's list is checked again.
    const items = stored !== undefined
      ? (stored && stored.length === pLen && stored.topology === topo && rLen > 0 ? stored.pins : [])
      : (sharedActionPanelState?.pinnedTranslations ?? []);
    for (const raw of items) {
      if (valid.length >= MAX_PINS_PER_FILE) break;
      const prev = stored !== undefined ? null : raw as PinnedSequenceTranslation;
      const sp = stored !== undefined ? raw as StoredTranslationPin : null;
      if (prev?.topology && prev.topology !== topo) continue;
      const absStart = sp ? sp.start : prev!.absStart;
      const absEnd = sp ? sp.end : prev!.absEnd;
      const wrapsOrigin = sp ? absStart > absEnd : Boolean(prev!.wrapsOrigin || prev!.wrapTail || absStart > absEnd);
      if (wrapsOrigin && topo !== "circular") continue;
      let lo: number;
      let hi: number;
      let wrapTail: { lo: number; hi: number } | null;
      let count: number;
      if (sp) {
        if (absStart < 1 || absEnd < 1 || absStart > pLen || absEnd > pLen) continue;
        if (wrapsOrigin) {
          if (layout.rangeStart !== 1 || rLen !== pLen) continue;
          lo = absStart - 1;
          hi = rLen - 1;
          wrapTail = { lo: 0, hi: absEnd - 1 };
          count = hi - lo + 1 + absEnd;
        } else {
          lo = absStart - layout.rangeStart;
          hi = absEnd - layout.rangeStart;
          wrapTail = null;
          count = hi - lo + 1;
        }
        if (count < 3) continue;
      } else {
        ({ lo, hi, wrapTail, count } = prev!);
      }
      if (lo < 0 || hi >= rLen || lo > hi || (wrapTail && (wrapTail.lo < 0 || wrapTail.hi >= rLen || wrapTail.lo > wrapTail.hi))) {
        continue;
      }
      const actualDna = rangeSeq.slice(lo, hi + 1) + (wrapTail ? rangeSeq.slice(wrapTail.lo, wrapTail.hi + 1) : "");
      if (sp ? (sp.dnaHash && hashPinnedDna(actualDna) !== sp.dnaHash) : (prev!.dna && actualDna !== prev!.dna)) continue;
      const direction: SelectionTranslationDirection = sp ? (sp.strand === "-" ? "reverse" : "forward") : prev!.direction;
      let frameLabel: SelectionTranslationFrameLabel;
      let codonStart: number;
      let rules: string;
      let protein: string;
      let aaLength: number;
      let key: string;
      let featureName: string | undefined;
      let featureId: string | undefined;
      let featureKey: string | undefined;
      if (raw.source === "cds") {
        const matched = resolvePinnedCds(features, absStart, absEnd, direction, raw.featureId);
        if (!matched) continue;
        const re = translateFeatureForAction(layout.plasmid, matched.feature);
        if (!re.ok || !re.protein) continue;
        frameLabel = prev ? prev.frameLabel : (direction === "reverse" ? "-1" : "+1");
        codonStart = re.appliedRules.codonStart;
        rules = re.rules;
        protein = re.protein;
        aaLength = translatedResidueCount(protein);
        featureName = matched.feature.name;
        featureId = matched.feature.id;
        featureKey = featureDisplayKey(matched.feature, matched.index, features);
        key = buildPinnedTranslationKey("cds", lo, hi, wrapTail, direction, frameLabel, codonStart, rules, featureId);
      } else {
        const pr = sp ? buildSelectionTranslationPreview(actualDna, direction, sp.frame, sp.table ? { table: sp.table, initiator: Boolean(sp.initiator) } : undefined) : null;
        if (pr && !pr.protein) continue;
        frameLabel = pr ? pr.frameLabel : prev!.frameLabel;
        codonStart = pr ? (pr.codonStart ?? 1) : prev!.codonStart;
        rules = pr ? pr.rules : prev!.rules;
        protein = pr ? pr.protein : prev!.protein;
        aaLength = pr ? pr.aaLength : (Number.isFinite(prev!.aaLength) ? prev!.aaLength : translatedResidueCount(protein));
        key = pr ? buildPinnedTranslationKey("plain", lo, hi, wrapTail, direction, frameLabel, codonStart, rules) : prev!.key;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      const nextPin: PinnedSequenceTranslation = {
        id: prev ? prev.id : `pin-${++nextPinnedTranslationCounter}-${absStart}-${absEnd}-${frameLabel}`,
        key, source: raw.source, rules, dna: actualDna, topology: topo,
        lo, hi, absStart, absEnd, count, wrapsOrigin, wrapTail, direction, frameLabel, codonStart, protein, aaLength,
      };
      const carried = sp ?? prev!;
      if (carried.dnaHash) nextPin.dnaHash = carried.dnaHash;
      if (raw.source === "plain" && carried.table) {
        nextPin.table = carried.table;
        if (carried.initiator) nextPin.initiator = true;
      }
      if (featureName !== undefined) nextPin.featureName = featureName;
      if (featureId) nextPin.featureId = featureId;
      if (featureKey) nextPin.featureKey = featureKey;
      valid.push(nextPin);
    }
    if (sharedActionPanelState) sharedActionPanelState.pinnedTranslations = valid;
    return valid;
  })();
  // Saved pins this sequence no longer matches are not drawn but still count; Clear removes them.
  let hiddenPins = Math.max(0, (renderOpts.initialPins?.pins.length ?? 0) - pinnedTranslations.length);
  const EMPTY_HOVER_BANDS: RowSearchHighlight[] = [];
  let hoveredFeatureYamlIndex: number | null = null;
  function computeHoverBandsForRow(idx: number, yamlIndex: number | null): RowSearchHighlight[] {
    if (yamlIndex == null) return EMPTY_HOVER_BANDS;
    const segs = layout.rows[idx]?.featureSegments;
    if (!segs || segs.length === 0) return EMPTY_HOVER_BANDS;
    let bands: RowSearchHighlight[] | null = null;
    for (const seg of segs) {
      if (seg.yamlIndex !== yamlIndex) continue;
      if (!bands) bands = [];
      bands.push({ startCol: seg.rowStartCol, endCol: seg.rowEndCol, active: false });
    }
    return bands ?? EMPTY_HOVER_BANDS;
  }

  const actionBarNodes = buildSequenceActionBar();
  if (sharedActionPanelState?.editIntent && sharedActionPanelState.editDraft) {
    actionBarNodes.editInput.value = sharedActionPanelState.editDraft;
  }
  const syncSharedActionPanelState = (): void => {
    if (!sharedActionPanelState) return;
    sharedActionPanelState.translationIntent = activeTranslationIntent;
    sharedActionPanelState.translationFrame = activeTranslationFrame;
    sharedActionPanelState.translationFrameChosen = translationFrameChosen;
    sharedActionPanelState.editIntent = activeEditIntent;
    sharedActionPanelState.editSelectionKey = activeEditSelectionKey;
    sharedActionPanelState.editDraft = activeEditIntent ? actionBarNodes.editInput.value : "";
    sharedActionPanelState.pinnedTranslations = pinnedTranslations;
    sharedActionPanelState.selectedFeatureKey = selectedFeatureForBoxes && selectedFeatureYamlIndex !== null
      ? featureDisplayKey(selectedFeatureForBoxes, selectedFeatureYamlIndex, layout.plasmid.features)
      : null;
  };
  const populateSequenceTranslationTrackOptions = (): void => {
    const bridge = renderOpts.sequenceTranslationTrack;
    actionBarNodes.translationTrackWrap.hidden = !bridge;
    if (!bridge) return;
    const select = actionBarNodes.translationTrackSelect;
    select.innerHTML = "";
    const options = translationModeOptions(bridge.supportsCds);
    for (const [value, text] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = text;
      select.appendChild(option);
    }
    select.value = bridge.getValue() || "none";
  };
  populateSequenceTranslationTrackOptions();
  const actionBar = actionBarNodes.bar;
  const actionBarHost = renderOpts.actionBarHost ?? root;
  if (renderOpts.actionBarHost) {
    renderOpts.actionBarHost.empty();
  }
  actionBarHost.appendChild(actionBar);

  // Reserve room at the bottom of the sequence scroller while a floating sheet
  // overlays it. Observer callbacks defer CSS custom property writes to one
  // animation frame so layout changes never re-enter the ResizeObserver pass.
  const SHEET_ROOM_VAR = "--molbio-seq-sheet-room";
  const SHEET_MAX_HEIGHT_VAR = "--molbio-seq-sheet-max-height";
  const usesFloatingSheet = renderOpts.surface === "workbench"
    || Boolean(actionBarHost.closest(".molbio-molecular-workbench-linear-action-host"));
  const floatingSheets: HTMLElement[] = usesFloatingSheet
    ? [actionBarNodes.translationSheet, actionBarNodes.editSheet, actionBarNodes.copyFallback]
    : [];
  const floatingSheetHeights = new Map<HTMLElement, number>();
  const isFloatingSheetOpen = (sheet: HTMLElement): boolean =>
    !sheet.hidden
    && !(sheet === actionBarNodes.editSheet && actionBar.classList.contains("is-confirming-delete"));
  let preservedSheetInset = usesFloatingSheet
    ? Math.max(0, Math.ceil(parseFloat(sequenceScrollEl.style.getPropertyValue(SHEET_ROOM_VAR)) || 0))
    : 0;
  let openSheetInsetPx = 0;
  let appliedSheetMaxHeightPx: number | null = null;
  let pendingSheetMaxHeightPx: number | null = null;
  let hadOpenFloatingSheet = false;
  let pendingSheetSelectionCheck = false;
  let pendingSheetScrollportResized = false;
  let pendingScrollportMaterialize = false;
  let sheetLayoutRaf = 0;
  let sheetRevealRaf = 0;
  let onScrollportMaterialize: (() => void) | null = null;
  let onSheetLayoutReady: (() => void) | null = null;
  const applyOpenSheetInset = (nextInset: number): boolean => {
    const clamped = Math.max(0, Math.ceil(nextInset));
    const nextValue = clamped > 0 ? `${clamped}px` : "";
    const currentValue = sequenceScrollEl.style.getPropertyValue(SHEET_ROOM_VAR).trim();
    const changed = clamped !== openSheetInsetPx || currentValue !== nextValue;
    openSheetInsetPx = clamped;
    if (currentValue === nextValue) return changed;
    if (clamped > 0) sequenceScrollEl.style.setProperty(SHEET_ROOM_VAR, nextValue);
    else sequenceScrollEl.style.removeProperty(SHEET_ROOM_VAR);
    return true;
  };
  const applySheetMaxHeight = (nextMaxHeight: number): void => {
    const nextValue = `${nextMaxHeight}px`;
    if (appliedSheetMaxHeightPx === nextMaxHeight && actionBar.style.getPropertyValue(SHEET_MAX_HEIGHT_VAR).trim() === nextValue) {
      return;
    }
    appliedSheetMaxHeightPx = nextMaxHeight;
    actionBar.style.setProperty(SHEET_MAX_HEIGHT_VAR, nextValue);
  };
  const syncFloatingSheetInset = (): boolean => {
    if (!usesFloatingSheet) return false;
    let maxHeight = 0;
    let anyOpen = false;
    for (const sheet of floatingSheets) {
      if (!isFloatingSheetOpen(sheet)) {
        floatingSheetHeights.set(sheet, 0);
      } else {
        anyOpen = true;
        const h = floatingSheetHeights.get(sheet) ?? 0;
        if (h > maxHeight) maxHeight = h;
      }
    }
    if (!hadOpenFloatingSheet && anyOpen) pendingSheetSelectionCheck = true;
    hadOpenFloatingSheet = anyOpen;
    if (!anyOpen) {
      preservedSheetInset = 0;
      pendingSheetSelectionCheck = false;
      return applyOpenSheetInset(0);
    }
    if (maxHeight > 0) {
      preservedSheetInset = 0;
      return applyOpenSheetInset(maxHeight);
    }
    return preservedSheetInset > 0 ? applyOpenSheetInset(preservedSheetInset) : false;
  };
  const flushFloatingSheetLayout = (): void => {
    sheetLayoutRaf = 0;
    if (renderDisposed) return;
    if (pendingScrollportMaterialize) {
      pendingScrollportMaterialize = false;
      onScrollportMaterialize?.();
    }
    if (!usesFloatingSheet) return;
    if (pendingSheetMaxHeightPx !== null) {
      applySheetMaxHeight(pendingSheetMaxHeightPx);
    }
    const prevInset = openSheetInsetPx;
    const insetChanged = syncFloatingSheetInset();
    const resized = pendingSheetScrollportResized;
    pendingSheetScrollportResized = false;
    if (openSheetInsetPx > 0) {
      const shouldReveal = selState.startOffset >= 0
        && selState.endOffset >= 0
        && ((insetChanged && openSheetInsetPx > prevInset) || resized || pendingSheetSelectionCheck);
      pendingSheetSelectionCheck = false;
      if (shouldReveal) onSheetLayoutReady?.();
    }
  };
  const scheduleFloatingSheetLayout = (): void => {
    if (renderDisposed || sheetLayoutRaf !== 0) return;
    sheetLayoutRaf = requestOverlayAnimationFrame(flushFloatingSheetLayout);
  };
  if (usesFloatingSheet) {
    actionBarNodes.copyFallbackCloseBtn.addEventListener("click", () => {
      syncFloatingSheetInset();
    });
  }

  // Selection-snapshot memo: refreshSelectionTranslationTrackRow and other
  // per-row callers read getSelectionSnapshot repeatedly during a dispatch,
  // so memoize the subsequence slice and GC/Tm calculation. Key on selState
  // (start/end/wrapTail), includeDerived, and range geometry with two slots
  // (one per includeDerived) so alternating action-bar and SR reads do not
  // evict each other. Callers only read the returned object.
  const selectionSnapshotMemos: Array<{
    key: string;
    seq: string;
    value: SelectionSnapshot | null;
  } | null> = [null, null];

  function getSelectionSnapshot(includeDerived = !selState.dragging): SelectionSnapshot | null {
    const memoTail = selState.wrapTail;
    const memoKey = [
      selState.startOffset,
      selState.endOffset,
      selState.kind,
      memoTail ? memoTail.lo : -1,
      memoTail ? memoTail.hi : -1,
      layout.rangeStart,
      rangeSeq.length,
    ].join(":");
    const memoSlot = includeDerived ? 1 : 0;
    const memo = selectionSnapshotMemos[memoSlot];
    if (memo !== null && memo.key === memoKey && memo.seq === rangeSeq) {
      return memo.value;
    }
    const memoResult = computeSelectionSnapshot(includeDerived);
    selectionSnapshotMemos[memoSlot] = { key: memoKey, seq: rangeSeq, value: memoResult };
    return memoResult;
  }

  function computeSelectionSnapshot(includeDerived: boolean): SelectionSnapshot | null {
    if (selState.startOffset < 0 || selState.endOffset < 0) return null;
    const lo = Math.min(selState.startOffset, selState.endOffset);
    const hi = Math.max(selState.startOffset, selState.endOffset);
    const abs = selectionToAbsRange(selState, layout.rangeStart, layout.plasmid.length, isWrappingRange);
    if (!abs) return null;
    // an origin-spanning feature selection carries a second segment
    // (the wrap-tail [1..feat.end], offset-space `wrapTail`). The biological
    // 5'→3' read is leading-segment + trailing-segment concatenated in order,
    // so copy/GC/Tm derive from that concatenation, the reported end is the
    // trailing segment's end (= feat.end, < absStart → the wrap signal the
    // action bar reads), and the count is the spliced length. When `wrapTail`
    // is null, only the single primary segment is used.
    const tail = selState.wrapTail;
    let subseq = includeDerived ? rangeSeq.slice(lo, hi + 1) : "";
    let count = hi - lo + 1;
    let absEnd = abs.absEnd;
    let wrapsOrigin = layout.plasmid.topology === "circular" && abs.absStart > abs.absEnd;
    if (tail) {
      if (includeDerived) subseq = rangeSeq.slice(lo, hi + 1) + rangeSeq.slice(tail.lo, tail.hi + 1);
      count = (hi - lo + 1) + (tail.hi - tail.lo + 1);
      const tailAbsEnd = rangeOffsetToAbsolutePosition(tail.hi, layout.rangeStart, layout.plasmid.length, isWrappingRange);
      if (tailAbsEnd != null) absEnd = tailAbsEnd;
      wrapsOrigin = true;
    }
    const gc = includeDerived ? gcContent(subseq) : 0;
    // Nearest-neighbour Tm is only meaningful for oligo-length stretches: the
    // same 10..60 bp window as the "Compute Tm" menu item. A 3 bp selection
    // evaluates to about −110 °C, so below the window, or when the result is
    // not finite (an N or other non-ACGT base), show a dash and the reason.
    const tmMinBases = 10;
    let tmText = "";
    let tmNote = "";
    if (includeDerived && subseq.length <= 60) {
      let tm = Number.NaN;
      if (subseq.length >= tmMinBases) {
        try {
          tm = tmNearestNeighbor(subseq);
        } catch {
          tm = Number.NaN;
        }
      }
      if (Number.isFinite(tm)) {
        tmText = `Tm ${tm.toFixed(1)} °C`;
      } else {
        tmText = "Tm —";
        tmNote = subseq.length < tmMinBases
          ? `Select at least ${tmMinBases} bases to estimate Tm`
          : "Tm needs a selection of only A, C, G, and T";
      }
    }
    return {
      lo,
      hi,
      count,
      absStart: abs.absStart,
      absEnd,
      wrapsOrigin,
      wrapTail: tail ? { lo: tail.lo, hi: tail.hi } : null,
      subseq,
      gc,
      tmText,
      tmNote,
      isCaret: selState.kind === "cursor" && lo === hi && !tail,
    };
  }

  function selectionKey(snapshot: SelectionSnapshot | null): string {
    if (!snapshot) return "";
    return `${snapshot.absStart}:${snapshot.absEnd}:${snapshot.count}:${snapshot.isCaret}`;
  }

  function translationSelectionKey(snapshot: SelectionSnapshot | null): string {
    if (!snapshot) return "";
    const feature = selectedFeatureForBoxes;
    return JSON.stringify([selectionKey(snapshot), selState.strand ?? 1,
      feature?.name, feature?.type, feature?.start, feature?.end, feature?.strand, feature?.notes]);
  }

  function buildSelectionEditRequest(
    intent: SequenceEditIntent,
    snapshot: SelectionSnapshot,
  ): SequenceEditRequest {
    const replacement = intent === "delete" ? "" : actionBarNodes.editInput.value;
    return {
      intent,
      absStart: snapshot.absStart,
      absEnd: snapshot.absEnd,
      replacement,
    };
  }

  function currentSelectionClipboard(selection: SelectionSnapshot | null): {
    text: string;
    reverseComplementText: string;
    fasta: string;
    fastaRc: string;
  } | null {
    if (!selection) return null;
    const name = `${layout.plasmid.name}_${selection.absStart}-${selection.absEnd}`;
    // emitFasta appends a trailing newline; trim it so the clipboard text has none.
    const fasta = emitFasta(name, selection.subseq, undefined).replace(/\n$/, "");
    const fastaRc = emitFasta(
      `${name}_RC`,
      reverseComplement(selection.subseq),
      undefined,
    ).replace(/\n$/, "");
    return {
      text: selection.subseq,
      reverseComplementText: reverseComplement(selection.subseq),
      fasta,
      fastaRc,
    };
  }

  function currentTranslationTrackKey(selection: SelectionSnapshot | null): string {
    if (!selection || !activeTranslationIntent || selection.count < 3) return "";
    return `${activeTranslationIntent}:${activeTranslationFrame}:${translationFrameChosen}:${translationSelectionKey(selection)}`;
  }

  function selectionTranslationPreview(selection: SelectionSnapshot, intent: SelectionTranslationDirection): SelectionTranslationPreview {
    const feature = selectedFeatureForBoxes;
    if (intent === "forward" && activeTranslationFrame === 1 && !translationFrameChosen && feature?.type.toLowerCase() === "cds"
      && feature.start === selection.absStart && feature.end === selection.absEnd
      && selection.count === (feature.end >= feature.start
        ? feature.end - feature.start + 1
        : layout.plasmid.length - feature.start + 1 + feature.end)) {
      const result = translateFeatureForAction(layout.plasmid, feature);
      const direction = feature.strand === -1 ? "reverse" : "forward";
      return {
        direction, frameLabel: direction === "reverse" ? "-1" : "+1", feature,
        protein: result.ok ? result.protein : "",
        aaLength: result.ok ? translatedResidueCount(result.protein) : 0,
        stops: result.ok ? (result.protein.match(/\*/g) ?? []).length : 0,
        rules: result.ok ? result.rules : result.message,
        codonStart: result.ok ? result.appliedRules.codonStart : 1,
        ...(!result.ok ? { error: result.message } : {}),
      };
    }
    const direction = translationFrameChosen ? intent
      : intent === "reverse" || selState.strand === -1 ? "reverse" : "forward";
    return buildSelectionTranslationPreview(selection.subseq, direction, activeTranslationFrame);
  }

  // A CDS is pinned by its feature id, decided now. One without an id is
  // pinned as the plain range it covers, so no other feature can take its place.
  // The range keeps the genetic code and initiator handling the sheet showed.
  const pinPreview = (selection: SelectionSnapshot, preview: SelectionTranslationPreview): SelectionTranslationPreview => {
    if (!preview.feature || preview.feature.id) return preview;
    const applied = translateFeatureForAction(layout.plasmid, preview.feature);
    const table = applied.ok ? applied.appliedRules.translTable : 0;
    return buildSelectionTranslationPreview(
      selection.subseq, preview.direction, (preview.codonStart ?? 1) as SelectionTranslationFrame,
      table === 1 || table === 2 || table === 4 || table === 11
        ? { table, initiator: applied.ok && applied.appliedRules.initiatorApplied }
        : undefined,
    );
  };

  function pinnedTranslationKey(
    selection: SelectionSnapshot,
    shown: SelectionTranslationPreview,
  ): string {
    const preview = pinPreview(selection, shown);
    return buildPinnedTranslationKey(
      preview.feature ? "cds" : "plain",
      selection.lo,
      selection.hi,
      selection.wrapTail,
      preview.direction,
      preview.frameLabel,
      preview.codonStart ?? 1,
      preview.rules,
      preview.feature?.id,
    );
  }

  function makePinnedTranslation(
    selection: SelectionSnapshot,
    shown: SelectionTranslationPreview,
  ): PinnedSequenceTranslation {
    const preview = pinPreview(selection, shown);
    nextPinnedTranslationCounter += 1;
    const leadDna = rangeSeq.slice(selection.lo, selection.hi + 1);
    const dna = selection.wrapTail
      ? leadDna + rangeSeq.slice(selection.wrapTail.lo, selection.wrapTail.hi + 1)
      : leadDna;
    const featureKey = preview.feature && selectedFeatureYamlIndex !== null
      ? featureDisplayKey(preview.feature, selectedFeatureYamlIndex, layout.plasmid.features)
      : undefined;
    return {
      id: `pin-${nextPinnedTranslationCounter}-${selection.absStart}-${selection.absEnd}-${preview.frameLabel}`,
      key: pinnedTranslationKey(selection, shown),
      source: preview.feature ? "cds" : "plain",
      rules: preview.rules,
      dna,
      topology: layout.plasmid.topology,
      lo: selection.lo,
      hi: selection.hi,
      absStart: selection.absStart,
      absEnd: selection.absEnd,
      count: selection.count,
      wrapsOrigin: selection.wrapsOrigin,
      wrapTail: selection.wrapTail ? { lo: selection.wrapTail.lo, hi: selection.wrapTail.hi } : null,
      direction: preview.direction,
      frameLabel: preview.frameLabel,
      codonStart: preview.codonStart ?? 1,
      protein: preview.protein,
      aaLength: preview.aaLength,
      ...(preview.feature?.name ? { featureName: preview.feature.name } : {}),
      ...(preview.feature?.id ? { featureId: preview.feature.id } : {}),
      ...(featureKey ? { featureKey } : {}),
      ...(preview.code ? { table: preview.code.table, ...(preview.code.initiator ? { initiator: true } : {}) } : {}),
    };
  }

  function removePinnedTranslationById(id: string, triggerBtn?: HTMLButtonElement): void {
    const index = pinnedTranslations.findIndex((pin) => pin.id === id);
    if (index < 0) return;
    let nextPinId: string | undefined;
    let nextRowStart: string | null = null;
    if (triggerBtn) {
      const lines = Array.from(root.querySelectorAll<HTMLElement>(".molbio-seq-pinned-translation-line"));
      const triggerLine = triggerBtn.closest<HTMLElement>(".molbio-seq-pinned-translation-line");
      const at = triggerLine ? lines.indexOf(triggerLine) : -1;
      const pick = (line: HTMLElement | undefined): boolean => {
        const pinId = line?.dataset.pinnedTranslationId;
        if (!pinId || pinId === id) return false;
        nextPinId = pinId;
        nextRowStart = line.closest<HTMLElement>(".molbio-seq-row-container")?.dataset.rowRangeStart ?? null;
        return true;
      };
      if (at >= 0) {
        let found = false;
        for (let i = at + 1; i < lines.length && !found; i++) found = pick(lines[i]);
        for (let i = at - 1; i >= 0 && !found; i--) found = pick(lines[i]);
      }
    }
    const [gone] = pinnedTranslations.splice(index, 1);
    syncSharedActionPanelState();
    renderOpts.onPinsChange?.(pinnedTranslations, { remove: gone });
    refreshSelectionTranslationTracks(true);
    invalidateRowHeights();
    updateActionBar();
    if (triggerBtn) {
      let focusEl: HTMLElement | null = null;
      if (nextPinId) {
        for (const line of Array.from(root.querySelectorAll<HTMLElement>(".molbio-seq-pinned-translation-line"))) {
          if (line.dataset.pinnedTranslationId !== nextPinId) continue;
          const btn = line.querySelector<HTMLButtonElement>(".molbio-seq-pinned-unpin-btn");
          if (!btn) continue;
          const rowStart = line.closest<HTMLElement>(".molbio-seq-row-container")?.dataset.rowRangeStart ?? null;
          if (!focusEl || rowStart === nextRowStart) {
            focusEl = btn;
            if (rowStart === nextRowStart) break;
          }
        }
      }
      (focusEl ?? root).focus({ preventScroll: true });
    }
  }

  function refreshSelectionTranslationTrackRow(idx: number): void {
    const cache = rowInteractionCache[idx];
    if (!cache) return;
    const existingLines = cache.rowEl.querySelectorAll(".molbio-seq-selected-translation-line");
    const prevCount = existingLines.length;
    existingLines.forEach((el) => el.remove());
    let addedCount = 0;
    const row = layout.rows[idx];
    const gcTrack = cache.rowEl.querySelector(".molbio-seq-gc-track");
    const appendLine = (lineEl: HTMLElement): void => {
      if (gcTrack) cache.rowEl.insertBefore(lineEl, gcTrack);
      else cache.rowEl.appendChild(lineEl);
      addedCount += 1;
    };

    const committed = committedTranslationTrack;
    const committedValid = Boolean(committed && committed.selection.count >= 3 && committed.preview.protein);
    const committedPinKey = committedValid && committed
      ? pinnedTranslationKey(committed.selection, committed.preview)
      : "";
    const committedAlreadyPinned = Boolean(
      committedPinKey && pinnedTranslations.some((pin) => pin.key === committedPinKey),
    );

    if (committedValid && committed && !committedAlreadyPinned) {
      const rowData = buildTranslationRowData(row, {
        lo: committed.selection.lo,
        hi: committed.selection.hi,
        count: committed.selection.count,
        wrapTail: committed.selection.wrapTail,
        direction: committed.preview.direction,
        codonStart: committed.preview.codonStart,
        protein: committed.preview.protein,
      });
      if (rowData) {
        const frameLabel = `S${committed.preview.frameLabel}`;
        const lineEl = buildTranslationLine(
          rowData.lineText,
          row.bases.length,
          frameLabel,
          row.rangeOffset,
          undefined,
          layout,
          rowData.codonOffsetsByCol,
          rowData.wrapByCol,
        );
        lineEl.classList.add("molbio-seq-selected-translation-line");
        appendLine(lineEl);
      }
    }

    for (const pin of pinnedTranslations) {
      const rowData = buildTranslationRowData(row, pin);
      if (!rowData) continue;
      const frameLabel = `P${pin.frameLabel}`;
      const lineEl = buildTranslationLine(
        rowData.lineText,
        row.bases.length,
        frameLabel,
        row.rangeOffset,
        undefined,
        layout,
        rowData.codonOffsetsByCol,
        rowData.wrapByCol,
      );
      lineEl.classList.add("molbio-seq-selected-translation-line", "molbio-seq-pinned-translation-line");
      if (committedPinKey && pin.key === committedPinKey) {
        lineEl.classList.add("is-active-selection");
      }
      lineEl.dataset.pinnedTranslationId = pin.id;
      const rangeDesc = pin.wrapsOrigin ? `${pin.absStart}..${pin.absEnd} (wrap)` : `${pin.absStart}..${pin.absEnd}`;
      const pinTitle = pin.featureName
        ? `Pinned translation: ${pin.featureName} (${rangeDesc}, frame ${displayFrameLabel(pin.frameLabel)}, ${pin.aaLength} aa)`
        : `Pinned translation: ${rangeDesc} (frame ${displayFrameLabel(pin.frameLabel)}, ${pin.aaLength} aa)`;
      const prefixWrap = lineEl.querySelector<HTMLElement>(".molbio-seq-prefix-spacer");
      const markerEl = prefixWrap?.querySelector<HTMLElement>(".molbio-seq-frame-label");
      if (markerEl) {
        markerEl.title = `${pinTitle} — click \u00d7 to remove`;
        markerEl.setAttribute("aria-label", pinTitle);
      }
      if (prefixWrap) {
        const unpinBtn = document.createElement("button");
        unpinBtn.type = "button";
        unpinBtn.className = "molbio-seq-pinned-unpin-btn";
        unpinBtn.textContent = "\u00d7";
        // Only the leading word changes case: the feature's name keeps its own.
        const removeTitle = `Remove pinned${pinTitle.slice("Pinned".length)}`;
        unpinBtn.title = removeTitle;
        unpinBtn.setAttribute("aria-label", removeTitle);
        const stopRowSelection = (e: Event): void => {
          e.preventDefault();
          e.stopPropagation();
        };
        unpinBtn.addEventListener("pointerdown", stopRowSelection);
        unpinBtn.addEventListener("mousedown", stopRowSelection);
        unpinBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          removePinnedTranslationById(pin.id, unpinBtn);
        });
        prefixWrap.appendChild(unpinBtn);
      }
      appendLine(lineEl);
    }

    if (prevCount !== addedCount && rowContainers[idx]) {
      recordRowHeight(idx, rowContainers[idx]);
    }
  }

  function refreshSelectionTranslationTracks(force = false): void {
    const pinsSig = pinnedTranslations.map((pin) => pin.id).join(",");
    const nextKey = `${committedTranslationTrack?.key ?? ""}|${pinsSig}`;
    if (!force && nextKey === paintedTranslationTrackKey) return;
    vrm.forEachMaterialized((idx) => {
      refreshSelectionTranslationTrackRow(idx);
    });
    paintedTranslationTrackKey = nextKey;
  }

  function syncTranslationFrameChips(active: SelectionTranslationFrameLabel | string | null): void {
    for (const chip of actionBarNodes.translationFrameChips) {
      const on = chip.dataset.frame === active;
      chip.classList.toggle("is-active", on);
      chip.setAttribute("aria-checked", String(on));
    }
  }

  function updateActionBar(): void {
    const selection = getSelectionSnapshot(!selState.dragging);
    const mode = deriveSelectionActionMode(selection, selState.dragging);
    if (!selection || mode === "dragging") {
      activeEditIntent = null;
    }
    if (activeEditIntent && selectionKey(selection) !== activeEditSelectionKey) {
      activeEditIntent = null;
    }
    // The copy panel holds the text of the selection it failed on; a different
    // selection makes it stale. Clearing the selection leaves it to be dismissed.
    if (copyFallbackSelectionKey && selection && selectionKey(selection) !== copyFallbackSelectionKey) {
      copyFallbackSelectionKey = "";
      actionBarNodes.hideCopyFallback();
    }

    const selectionText = (() => {
      if (!selection) {
        return {
          title: "Select bases",
          meta: "",
        };
      }
      if (mode === "dragging") {
        return {
          title: `Selecting ${selection.count} bp`,
          meta: selection.wrapsOrigin
            ? `${selection.absStart}..${selection.absEnd} (wrap)`
            : `${selection.absStart}..${selection.absEnd}`,
        };
      }
      if (selection.isCaret) {
        return {
          title: renderOpts.surface === "workbench"
            ? ""
            : `Cursor ${selection.absStart.toLocaleString("en-US")} · ${selection.subseq || rangeSeq.slice(selection.lo, selection.hi + 1)}`,
          meta: "",
        };
      }
      const metricParts = [
        selection.wrapsOrigin
          ? `${selection.absStart}..${selection.absEnd} (wrap)`
          : `${selection.absStart}..${selection.absEnd}`,
        `GC ${selection.gc.toFixed(1)}%`,
      ];
      if (selection.tmText) metricParts.push(selection.tmText);
      return {
        title: `${selection.count} bp selected`,
        // Workbench mirrors Start/End/Length/GC/Tm in the bottom status strip
        // (selection metrics live in the status bar, not stacked above
        // the bases), so this echo is pure duplication. Drop it on that surface;
        // the standalone inline view has no status strip, so it keeps the metrics.
        meta: renderOpts.surface === "workbench" ? "" : metricParts.join(" · "),
        metaNote: renderOpts.surface === "workbench" ? "" : selection.tmNote,
      };
    })();

    actionBarNodes.titleEl.textContent = selectionText.title;
    actionBarNodes.metaEl.textContent = selectionText.meta;
    if (selectionText.metaNote) actionBarNodes.metaEl.setAttribute("title", selectionText.metaNote);
    else actionBarNodes.metaEl.removeAttribute("title");
    // Keep the bar's geometry stable as selection appears/disappears; CSS only
    // changes paint and pointer affordances in the idle state.
    actionBarNodes.bar.classList.toggle("is-idle", !selection);

    const showSearchJump = false;
    const showSingleBaseActions = !!selection && mode === "single";
    const showRangeActions = !!selection && (mode === "range" || mode === "dragging");
    setButtonVisible(actionBarNodes.searchBtn, showSearchJump);
    setButtonVisible(actionBarNodes.jumpBtn, showSearchJump);
    setButtonVisible(actionBarNodes.copyBtn, showSingleBaseActions || showRangeActions);
    setButtonVisible(actionBarNodes.bookmarkBtn, showSingleBaseActions);
    setButtonVisible(actionBarNodes.featureBtn, showSingleBaseActions || showRangeActions);
    setButtonVisible(actionBarNodes.copyRcBtn, showSingleBaseActions || showRangeActions);
    setButtonVisible(actionBarNodes.fastaBtn, showRangeActions);
    setButtonVisible(actionBarNodes.rcNoteBtn, showRangeActions);
    setButtonVisible(actionBarNodes.reverseComplementBtn, showRangeActions);
    setButtonVisible(actionBarNodes.translateBtn, showRangeActions);
    setButtonVisible(actionBarNodes.reverseTranslateBtn, showRangeActions);
    setButtonVisible(actionBarNodes.primerBtn, showRangeActions);
    // A surface that cannot open these dialogs never shows the buttons, so
    // the row's width is fixed per surface and selection never moves it.
    actionBarNodes.designPrimersBtn.hidden = !renderOpts.onDesignPrimersFromSelection;
    actionBarNodes.designPrimersMenuBtn.hidden = !renderOpts.onDesignPrimersFromSelection;
    actionBarNodes.pcrBtn.hidden = !renderOpts.onPcrFromSelection;
    actionBarNodes.pcrMenuBtn.hidden = !renderOpts.onPcrFromSelection;
    setButtonVisible(actionBarNodes.replaceBtn, showRangeActions);
    setButtonVisible(actionBarNodes.insertBeforeBtn, showRangeActions);
    setButtonVisible(actionBarNodes.insertAfterBtn, showRangeActions);
    setButtonVisible(actionBarNodes.deleteBtn, showRangeActions);
    setButtonVisible(actionBarNodes.deleteMenuBtn, showRangeActions);
    setButtonVisible(actionBarNodes.blastBtn, showRangeActions);
    // Align to… takes the whole record without a range, so it stays listed
    // wherever the dialog can open.
    actionBarNodes.alignBtn.hidden = !renderOpts.app;
    actionBarNodes.translateBtn.classList.toggle("is-active", activeTranslationIntent !== null);
    actionBarNodes.translateBtn.setAttribute("aria-pressed", String(activeTranslationIntent !== null));
    actionBarNodes.reverseTranslateBtn.classList.toggle("is-active", activeTranslationIntent === "reverse");

    // Stable-height layout: the primary row is always visible.
    // moreBtn is enabled only when there is any selection (at least some overflow actions apply).
    const hasSelection = mode === "single" || mode === "range" || mode === "dragging";
    setButtonEnabled(
      actionBarNodes.moreBtn,
      hasSelection,
      "Select a base or range to see sequence actions",
    );
    if (actionBarNodes.moreBtn.disabled) {
      actionBarNodes.closeOverflowPopover();
    }
    // primaryRow is never hidden — its constant presence is what prevents layout shift.
    actionBarNodes.primaryRow.hidden = false;

    setButtonEnabled(actionBarNodes.copyBtn, mode === "single" || mode === "range");
    setButtonEnabled(
      actionBarNodes.bookmarkBtn,
      mode === "single" && !!renderOpts.onBookmark,
      "Bookmark requires a single-base cursor — collapse the selection first",
    );
    setButtonEnabled(
      actionBarNodes.featureBtn,
      (mode === "single" || mode === "range") && !!renderOpts.onCreateFeatureFromSelection,
    );
    setButtonEnabled(actionBarNodes.copyRcBtn, mode === "single" || mode === "range");
    setButtonEnabled(actionBarNodes.copyRcMenuBtn, mode === "single" || mode === "range");
    setButtonEnabled(actionBarNodes.fastaBtn, mode === "range");
    setButtonEnabled(
      actionBarNodes.rcNoteBtn,
      mode === "range" && !!renderOpts.onCreateReverseComplementSelection,
    );
    setButtonEnabled(
      actionBarNodes.reverseComplementBtn,
      mode === "range" && !!selection && !!renderOpts.app && !!renderOpts.onApplySequenceEdit,
    );
    setButtonEnabled(
      actionBarNodes.translateBtn,
      (mode === "range" && !!selection && selection.count >= 3) || activeTranslationIntent !== null,
    );
    setButtonEnabled(
      actionBarNodes.designPrimersBtn,
      mode === "range" && !!selection && !!renderOpts.onDesignPrimersFromSelection,
    );
    setButtonEnabled(
      actionBarNodes.designPrimersMenuBtn,
      mode === "range" && !!selection && !!renderOpts.onDesignPrimersFromSelection,
    );
    setButtonEnabled(
      actionBarNodes.pcrBtn,
      mode === "range" && !!selection && !!renderOpts.onPcrFromSelection,
    );
    setButtonEnabled(
      actionBarNodes.pcrMenuBtn,
      mode === "range" && !!selection && !!renderOpts.onPcrFromSelection,
    );
    setButtonEnabled(
      actionBarNodes.reverseTranslateBtn,
      mode === "range" && !!selection && selection.count >= 3,
    );
    const primerEnabled = mode === "range"
      && !!renderOpts.onCreatePrimerFromSelection
      && !!selection
      && selection.count >= 10
      && selection.count <= 60;
    setButtonEnabled(
      actionBarNodes.primerBtn,
      primerEnabled,
      !primerEnabled && mode === "range" && selection
        ? selection.count < 10 || selection.count > 60
          ? `Primer length must be 10–60 bp (currently ${selection.count})`
          : "Primer creation is unavailable in this view"
        : undefined,
    );
    const canEditRange = mode === "range" && !!selection;
    const canInsertAtCursor = mode === "single" && !!selection && !selection.wrapsOrigin;
    setButtonEnabled(actionBarNodes.replaceBtn, canEditRange);
    setButtonEnabled(actionBarNodes.insertBeforeBtn, canEditRange || canInsertAtCursor);
    setButtonEnabled(actionBarNodes.insertAfterBtn, canEditRange || canInsertAtCursor);
    setButtonEnabled(actionBarNodes.deleteBtn, canEditRange);
    setButtonEnabled(actionBarNodes.deleteMenuBtn, canEditRange);
    setButtonEnabled(actionBarNodes.blastBtn, mode === "range" && !!renderOpts.onBlastSearch);
    setButtonEnabled(
      actionBarNodes.alignBtn,
      !(mode === "range" && selection?.wrapsOrigin),
      "Select a range that does not cross the origin to align it",
    );
    actionBarNodes.bar.classList.toggle("is-confirming-delete", activeEditIntent === "delete" && !!selection);
    actionBarNodes.editSheet.hidden = true;
    if (activeEditIntent && selection) {
      const request = buildSelectionEditRequest(activeEditIntent, selection);
      const { sanitized, invalidChars } = normalizeSequenceEditInput(request.replacement ?? "");
      if (actionBarNodes.editInput.value !== sanitized && activeEditIntent !== "delete") {
        actionBarNodes.editInput.value = sanitized;
        request.replacement = sanitized;
      }
      let previewError = "";
      let previewText = "";
      let canApply = !applyEditBusy;
      if (invalidChars.length > 0) {
        previewError = `Invalid bases: ${invalidChars.join(", ")}`;
        canApply = false;
      } else if (
        (activeEditIntent === "insert-before" || activeEditIntent === "insert-after")
        && (request.replacement?.length ?? 0) === 0
      ) {
        previewText = "Enter bases to preview.";
        canApply = false;
      } else {
        try {
          const preview = previewSequenceEdit(layout.plasmid, request);
          const deltaText = preview.delta === 0 ? "No length change" : `${preview.delta > 0 ? "+" : ""}${preview.delta} bp`;
          const updatedChanges = preview.featureChanges.filter((change) => change.changed && change.nextFeature !== null);
          const removedCount = preview.featureChanges.filter((change) => change.changed && change.nextFeature === null).length;
          const affectedText = `${updatedChanges.length} feature${updatedChanges.length === 1 ? "" : "s"} updated`;
          const deletedText = removedCount > 0
            ? ` · ${removedCount} removed`
            : "";
          const extentChanges = updatedChanges.flatMap(({ originalFeature, nextFeature }) => {
            if (!nextFeature) return [];
            const lengthOf = (start: number, end: number, length: number): number =>
              end >= start ? end - start + 1 : length - start + 1 + end;
            const before = lengthOf(originalFeature.start, originalFeature.end, layout.plasmid.length);
            const after = lengthOf(nextFeature.start, nextFeature.end, preview.nextPlasmid.length);
            return before === after ? [] : [`${originalFeature.name} ${before} → ${after} bp`];
          });
          previewText = activeEditIntent === "replace"
            ? `${selection.count} bp → ${request.replacement?.length ?? 0} bp · ${affectedText}${deletedText}`
            : `${deltaText} · ${affectedText}${deletedText}`;
          if (extentChanges.length) previewText += ` · ${extentChanges.join("; ")}`;
          if (preview.notices?.length) previewText += ` · ${preview.notices.join(" ")}`;
          if (preview.multipartChanges?.notices.length) previewText += ` · ${preview.multipartChanges.notices.join(" ")}`;
        } catch (err) {
          previewError = err instanceof Error ? err.message : String(err);
          canApply = false;
        }
      }

      actionBarNodes.editSheet.hidden = false;
      const caretInsertion = selection.isCaret && activeEditIntent === "insert-before";
      actionBarNodes.editTitle.textContent = caretInsertion
        ? `Insert before base ${selection.absStart}`
        : sequenceEditIntentLabel(activeEditIntent);
      actionBarNodes.editSelection.textContent = caretInsertion
        ? `Before base ${selection.absStart}`
        : selection.wrapsOrigin
          ? `${selection.absStart}..${selection.absEnd} (wrap)`
          : `${selection.absStart}..${selection.absEnd} · ${selection.count} bp`;
      actionBarNodes.editInputWrap.toggleAttribute("hidden", activeEditIntent === "delete");
      actionBarNodes.editInput.placeholder =
        activeEditIntent === "replace"
          ? "Paste replacement bases (IUPAC)…"
          : "Paste inserted bases (IUPAC)…";
      actionBarNodes.editError.textContent = previewError;
      actionBarNodes.editError.hidden = !previewError;
      actionBarNodes.editPreview.textContent = previewError ? "" : previewText;
      actionBarNodes.editPreview.hidden = !previewError && !previewText;
      actionBarNodes.editApplyBtn.disabled = !canApply;
      const isDeleteIntent = activeEditIntent === "delete";
      const applyLabel = isDeleteIntent ? "Delete bases" : "Apply";
      actionBarNodes.editApplyBtn.textContent = applyEditBusy
        ? (isDeleteIntent ? "Deleting…" : "Applying…")
        : applyLabel;
      const visibleApplyLabel = applyEditBusy ? (isDeleteIntent ? "Deleting…" : "Applying…") : applyLabel;
      actionBarNodes.editApplyBtn.setAttribute(
        "aria-label",
        isDeleteIntent
          ? `${visibleApplyLabel}, ${selection.count} bp`
          : caretInsertion
            ? `${visibleApplyLabel} before base ${selection.absStart}`
            : `${visibleApplyLabel} ${sequenceEditIntentLabel(activeEditIntent)} to selected ${selection.count} bp`,
      );
      actionBarNodes.editApplyBtn.classList.toggle("molbio-action-btn-primary", !isDeleteIntent);
      actionBarNodes.editApplyBtn.classList.toggle("molbio-action-btn-danger", isDeleteIntent);
    }

    // Live: the sheet and inline track share one committed translation preview.
    // While dragging, retain the last committed preview untouched so an empty
    // drag snapshot never wipes or poisons the painted row track.
    if (!activeTranslationIntent) {
      committedTranslationTrack = null;
      actionBarNodes.translationSheet.hidden = true;
    } else if (mode !== "dragging" && !(selection && mode === "range" && selection.count >= 3)) {
      committedTranslationTrack = null;
      const label = `${activeTranslationIntent === "reverse" ? "-" : "+"}${activeTranslationFrame}`;
      actionBarNodes.translationSheet.hidden = false;
      actionBarNodes.translationTitle.textContent = "Translation";
      actionBarNodes.translationMeta.textContent = "Select 3 or more bases";
      actionBarNodes.translationMeta.removeAttribute("aria-description");
      actionBarNodes.translationMeta.removeAttribute("title");
      delete actionBarNodes.translationMeta.dataset.fullText;
      actionBarNodes.translationBody.textContent = "";
      actionBarNodes.translationCopyBtn.disabled = true;
      actionBarNodes.translationDetailsBtn.disabled = true;
      syncTranslationFrameChips(label);
    }
    if (activeTranslationIntent && selection && mode === "range" && selection.count >= 3) {
      const preview = selectionTranslationPreview(selection, activeTranslationIntent);
      committedTranslationTrack = {
        key: currentTranslationTrackKey(selection),
        selection,
        preview,
      };
      const coordText = selection.wrapsOrigin
        ? `${selection.absStart}..${selection.absEnd} (wrap)`
        : `${selection.absStart}..${selection.absEnd}`;
      const stopsText = preview.stops === 0 ? "no stop"
        : preview.stops === 1 && preview.protein.endsWith("*") ? "terminal stop"
        : `${preview.stops} ${preview.stops === 1 ? "stop" : "stops"}`;
      const untranslated = preview.error ? 0 : selection.count - 3 * preview.protein.length;
      // The frame chips carry frame and strand; the rules sentence and base
      // counts live in the tooltip (too much text otherwise). An
      // annotated CDS keeps its untranslated bases visible: its codon_start
      // explains them, no chip does.
      const visibleParts = [coordText, `${preview.aaLength} aa`, stopsText];
      if (preview.feature && untranslated > 0) visibleParts.push(`${untranslated} bp not translated`);
      const detail = [
        coordText,
        `${selection.count} bp`,
        preview.direction === "reverse" ? "reverse strand" : "forward strand",
        displayFrameText(preview.rules),
        `${preview.aaLength} aa`,
        stopsText,
        ...(untranslated > 0 ? [`${untranslated} bp not translated`] : []),
      ].join(" · ");
      actionBarNodes.translationSheet.hidden = false;
      actionBarNodes.translationTitle.textContent = preview.feature ? `${preview.feature.name} CDS` : "Translation";
      actionBarNodes.translationMeta.textContent = visibleParts.join(" · ");
      actionBarNodes.translationMeta.setAttribute("aria-description", detail);
      actionBarNodes.translationMeta.setAttribute("title", detail);
      actionBarNodes.translationMeta.dataset.fullText = detail;
      actionBarNodes.translationBody.textContent =
        preview.protein.length > 0
          ? preview.protein
          : preview.error ?? "No complete codon in selection.";
      actionBarNodes.translationCopyBtn.disabled = !!preview.error;
      actionBarNodes.translationDetailsBtn.disabled = !!preview.error || (!!preview.feature && !renderOpts.onTranslateFeature);
      syncTranslationFrameChips(preview.feature ? null : preview.frameLabel);
    }
    const canPinCurrent = Boolean(
      committedTranslationTrack
      && committedTranslationTrack.selection.count >= 3
      && committedTranslationTrack.preview.protein.length > 0
      && !committedTranslationTrack.preview.error,
    );
    const currentPinKey = canPinCurrent && committedTranslationTrack
      ? pinnedTranslationKey(committedTranslationTrack.selection, committedTranslationTrack.preview)
      : "";
    const isCurrentPinned = Boolean(
      currentPinKey && pinnedTranslations.some((pin) => pin.key === currentPinKey),
    );
    const pinsFull = !isCurrentPinned && pinnedTranslations.length >= MAX_PINS_PER_FILE;
    actionBarNodes.translationPinBtn.disabled = !canPinCurrent || pinsFull;
    actionBarNodes.translationPinBtn.classList.toggle("is-active", isCurrentPinned);
    actionBarNodes.translationPinBtn.setAttribute("aria-pressed", String(isCurrentPinned));
    actionBarNodes.translationPinBtn.textContent = isCurrentPinned ? "Pinned on sequence \u2713" : "Keep on sequence";
    actionBarNodes.translationPinBtn.title = isCurrentPinned
      ? "Click to remove this pinned translation from the sequence"
      : pinsFull
        ? actionBarNodes.translationPinLimit.textContent ?? ""
        : "Leave this translation visible on the sequence even after closing";
    actionBarNodes.translationPinLimit.hidden = !pinsFull;
    if (pinsFull) actionBarNodes.translationPinBtn.setAttribute("aria-describedby", actionBarNodes.translationPinLimit.id);
    else actionBarNodes.translationPinBtn.removeAttribute("aria-describedby");
    const pinCount = pinnedTranslations.length + hiddenPins;
    actionBarNodes.translationClearPinsBtn.hidden = pinCount === 0;
    actionBarNodes.translationClearPinsBtn.textContent = `Clear pinned (${pinCount})`;
    if (renderOpts.sequenceTranslationTrack) {
      const trackValue = renderOpts.sequenceTranslationTrack.getValue() || "none";
      if (actionBarNodes.translationTrackSelect.value !== trackValue) {
        actionBarNodes.translationTrackSelect.value = trackValue;
      }
    }
    syncSharedActionPanelState();
    refreshSelectionTranslationTracks();
    syncFloatingSheetInset();
    if (!selState.dragging) actionBarNodes.scheduleRowOverflowFit();
  }

  function paintSelectionOnRow(
    idx: number,
    prevLo: number,
    prevHi: number,
    nextLo: number,
    nextHi: number,
    prevTail: { lo: number; hi: number } | null = null,
    nextTail: { lo: number; hi: number } | null = null,
    forceBasePaint = false,
  ): void {
    const row = layout.rows[idx];
    if (!row) return;
    const cache = rowInteractionCache[idx];
    // DOM rows need a caret boundary after their final character, too.
    if (cache?.baseStripEl && layout.rangeEnd === layout.plasmid.length && idx === layout.rows.length - 1) {
      const atEnd = selState.kind === "cursor" && !nextTail && nextLo === layout.totalBases && nextLo === nextHi;
      if (atEnd && !cache.endCaretEl) {
        cache.endCaretEl = document.createElement("span");
        cache.endCaretEl.className = "molbio-seq-base-char molbio-seq-caret";
        cache.endCaretEl.textContent = "\u200b";
        cache.endCaretEl.setAttribute("aria-hidden", "true");
        cache.baseStripEl.appendChild(cache.endCaretEl);
      } else if (!atEnd) {
        cache.endCaretEl?.remove();
        cache.endCaretEl = undefined;
      }
    }
    const prevSignature = rowSelectionPaintSignature(
      row.rangeOffset,
      row.bases.length,
      prevLo,
      prevHi,
      prevTail?.lo ?? -1,
      prevTail?.hi ?? -1,
    );
    const nextSignature = rowSelectionPaintSignature(
      row.rangeOffset,
      row.bases.length,
      nextLo,
      nextHi,
      nextTail?.lo ?? -1,
      nextTail?.hi ?? -1,
    );
    if (prevSignature === nextSignature && !forceBasePaint) {
      // The columns covered here stay the same, but a hit that goes on to another row shows its wash again (or
      // drops it) when the selection stops (or starts) being exactly that hit.
      const hits = cache?.repaintRow ? cache.searchHighlights ?? [] : [];
      const selectedHit = (selLo: number, selHi: number, tail: typeof nextTail): number =>
        hits.findIndex((hit) => hit.hitStart !== undefined
          && isSearchHitSelected(hit, row.rangeOffset, { selLo, selHi, selTailLo: tail?.lo, selTailHi: tail?.hi }));
      if (hits.length === 0
        || selectedHit(prevLo, prevHi, prevTail) === selectedHit(nextLo, nextHi, nextTail)) return;
    }

    // delegate to repaintRow if this is a canvas row.
    if (cache?.repaintRow) {
      cache.repaintRow({
        selLo: nextLo,
        selHi: nextHi,
        // secondary wrap-tail segment (origin-spanning feature).
        selTailLo: nextTail ? nextTail.lo : -1,
        selTailHi: nextTail ? nextTail.hi : -1,
        searchHighlights: cache.searchHighlights,
        hoverBands: cache.hoverBands ?? [], // Preserve hover band
      });
      // position or hide the caret overlay div on canvas rows.
      if (cache.canvasCaretEl && cache.canvasEl) {
        // A two-segment (wrap) selection is never a zero-length caret.
        const isZeroLength = selState.kind === "cursor" && !nextTail && nextLo >= 0 && nextLo === nextHi;
        if (isZeroLength && nextLo >= row.rangeOffset && nextLo <= row.rangeOffset + row.bases.length) {
          const caretCol = CANVAS_BASE_PREFIX_CHARS + (nextLo - row.rangeOffset);
          cache.canvasCaretEl.dataset.canvasCaretCol = String(caretCol);
          const cw = Number.parseFloat(cache.canvasEl.dataset.charWidth ?? "0");
          if (cw > 0) {
            cache.canvasCaretEl.style.left = `${caretCol * cw}px`;
            cache.canvasCaretEl.classList.toggle("is-visible", true);
          } else {
            cache.canvasCaretEl.classList.toggle("is-visible", false);
          }
        } else {
          delete cache.canvasCaretEl.dataset.canvasCaretCol;
          cache.canvasCaretEl.classList.toggle("is-visible", false);
        }
      }
      return;
    }

    const spanGroups = cache ? [cache.baseSpans, cache.complementSpans] : [];
    const spanCount = spanGroups[0]?.length ?? 0;
    if (spanCount === 0) return;
    const rowStart = row.rangeOffset;
    const rowEnd = rowStart + spanCount - 1;
    // a selection may have up to TWO disjoint segments — the primary
    // range [nextLo,nextHi] plus an optional wrap-tail (origin-spanning feature
    // whose halves are disjoint in offset space). The painted set is their
    // UNION. The two segments sit far apart, so a row intersects at most one of
    // them; the overlay veil + triangles operate on whichever segment hits the
    // row. When nextTail is null, `nextSegs` holds only the single primary segment.
    const segHits = (lo: number, hi: number): boolean => lo >= 0 && rowStart <= hi && rowEnd >= lo;
    const prevSegs: Array<[number, number]> = [];
    if (prevLo >= 0) prevSegs.push([prevLo, prevHi]);
    if (prevTail) prevSegs.push([prevTail.lo, prevTail.hi]);
    const nextSegs: Array<[number, number]> = [];
    if (nextLo >= 0) nextSegs.push([nextLo, nextHi]);
    if (nextTail) nextSegs.push([nextTail.lo, nextTail.hi]);

    const prevActive = prevSegs.some(([lo, hi]) => segHits(lo, hi));
    const nextActive = nextSegs.some(([lo, hi]) => segHits(lo, hi));
    if (!prevActive && !nextActive && !forceBasePaint) return;

    // Diff window: clamp the union of every prev/next segment touching this row.
    const touching = [...prevSegs, ...nextSegs].filter(([lo, hi]) => segHits(lo, hi));
    const minBp = forceBasePaint ? rowStart : Math.max(rowStart, Math.min(...touching.map(([lo]) => lo)));
    const maxBp = forceBasePaint ? rowEnd : Math.min(rowEnd, Math.max(...touching.map(([, hi]) => hi)));

    const inNext = (bp: number): boolean => nextSegs.some(([lo, hi]) => bp >= lo && bp <= hi);

    // Overlay veil + triangles use the NEXT segment that hits this row.
    const rowSeg = nextSegs.find(([lo, hi]) => segHits(lo, hi)) ?? null;
    const rowSelectionStart = rowSeg ? Math.max(rowStart, rowSeg[0]) - rowStart : -1;
    const rowSelectionEnd = rowSeg ? Math.min(rowEnd, rowSeg[1]) - rowStart : -1;
    // True selection endpoints (the origin seam between two segments gets NO
    // triangle): start = primary lo (segA.lo for a wrap); end = wrap-tail hi
    // when present (feat.end), else primary hi.
    const globalStart = nextLo;
    const globalEnd = nextTail ? nextTail.hi : nextHi;
    for (const overlay of [cache?.baseSelectionOverlayEl, cache?.complementSelectionOverlayEl]) {
      if (!overlay) continue;
      const isVisible = rowSelectionStart >= 0 && rowSelectionEnd >= rowSelectionStart;
      overlay.hidden = !isVisible;
      overlay.parentElement?.classList.toggle("has-lane-selection-overlay", isVisible);
      if (!isVisible) {
        // clear any leftover triangle markers when the
        // overlay hides — otherwise stale ▼ markers can ghost between rows
        // on rapid range changes.
        const stale = overlay.querySelectorAll(".molbio-seq-selection-triangle");
        stale.forEach((t) => t.remove());
        continue;
      }
      overlay.style.left = `${rowSelectionStart}ch`;
      overlay.style.width = `${rowSelectionEnd - rowSelectionStart + 1}ch`;
      // Switch the overlay to the gray veil style when this row holds the
      // active selection. The attribute flips the CSS rule; the accent style
      // applies when it is absent.
      overlay.dataset.selectionStyle = "veil";
      // ── Triangle endpoint markers ───────────────────────────────
      // Append two ▼ triangle elements at the overlay's edges, but ONLY at
      // the row that actually contains the selection start / end (other rows
      // get no triangles even if the range spans through them).
      const stale = overlay.querySelectorAll(".molbio-seq-selection-triangle");
      stale.forEach((t) => t.remove());
      const startsOnRow = nextActive && globalStart >= 0 && globalStart >= rowStart && globalStart <= rowEnd;
      const endsOnRow = nextActive && globalEnd >= 0 && globalEnd >= rowStart && globalEnd <= rowEnd;
      if (startsOnRow) {
        const tri = document.createElement("span");
        tri.className = "molbio-seq-selection-triangle molbio-seq-selection-triangle--start";
        overlay.appendChild(tri);
      }
      if (endsOnRow) {
        const tri = document.createElement("span");
        tri.className = "molbio-seq-selection-triangle molbio-seq-selection-triangle--end";
        overlay.appendChild(tri);
      }
    }

    // The veil is the drag preview. Per-base class mutations can touch both
    // strands across many rows; commit them once when pointer-up settles.
    if (selState.dragging) return;
    for (let bp = minBp; bp <= maxBp; bp++) {
      const idxInRow = bp - rowStart;
      const shouldSelect = inNext(bp);
      for (const spans of spanGroups) {
        const span = spans[idxInRow];
        if (!span) continue;
        span.classList.toggle("molbio-seq-selected", shouldSelect);
      }
    }

    // Caret: show on the single clicked base when nextLo === nextHi (zero-length
    // selection). A two-segment (wrap) selection is never a zero-length caret.
    // Only applies to base spans (index 0), not complement spans.
    const baseSpans = spanGroups[0];
    if (baseSpans) {
      const isZeroLength = selState.kind === "cursor" && !nextTail && nextLo >= 0 && nextLo === nextHi;
      const caretIdxInRow = isZeroLength ? nextLo - rowStart : -1;
      for (let i = 0; i < baseSpans.length; i++) {
        const span = baseSpans[i];
        if (!span) continue;
        span.classList.toggle("molbio-seq-caret", i === caretIdxInRow);
      }
    }
  }

  // ref to the live minimap element (assigned when the minimap is built
  // below). Selection-paint flushes push the selection position to it so the
  // overview shows WHERE an off-screen selection sits.
  let minimapEl: HTMLElement | null = null;

  let paintedSelectionKind: SelectionState["kind"] = "cursor";
  function flushSelectionPaint(): void {
    if (renderDisposed) {
      selectionPaintRaf = 0;
      return;
    }
    selectionPaintRaf = 0;
    const nextLo = selState.startOffset >= 0 ? Math.min(selState.startOffset, selState.endOffset) : -1;
    const nextHi = selState.startOffset >= 0 ? Math.max(selState.startOffset, selState.endOffset) : -1;
    const nextTail = selState.wrapTail; // optional secondary segment
    // Selection paint is a viewport operation. A 200 kb construct can have
    // thousands of virtual rows, but only the materialized rows own paintable
    // DOM/canvas state. Iterate that bounded set instead of rescanning the full
    // sparse row cache on every animation frame of a drag.
    vrm.forEachMaterialized((i) => {
      if (!rowInteractionCache[i]) return;
      paintSelectionOnRow(i, paintedSelLo, paintedSelHi, nextLo, nextHi, paintedTail, nextTail, !selState.dragging && (lastPaintWasDrag || paintedSelectionKind !== selState.kind));
    });
    paintedSelectionKind = selState.kind;
    paintedSelLo = nextLo;
    paintedSelHi = nextHi;
    paintedTail = nextTail;
    lastPaintWasDrag = selState.dragging;
    // mirror the selection position onto the minimap overview marker
    // (null when cleared). Calm feedback for selections that are scrolled out
    // of the virtualized viewport — no auto-scroll. For a wrap selection the
    // marker tracks the leading segment (primary range).
    minimapEl?.dispatchEvent(new CustomEvent("molbio-minimap-selection", {
      detail: nextLo >= 0 ? { lo: nextLo, hi: nextHi } : null,
    }));
  }

  function scheduleSelectionPaint(force = false): void {
    if (force) {
      if (selectionPaintRaf !== 0) {
        cancelAnimationFrame(selectionPaintRaf);
        selectionPaintRaf = 0;
      }
      flushSelectionPaint();
      return;
    }
    if (selectionPaintRaf !== 0) return;
    selectionPaintRaf = requestAnimationFrame(() => flushSelectionPaint());
  }

  function scheduleActionBarUpdate(force = false): void {
    if (renderDisposed) return;
    if (force) {
      if (actionBarUpdateRaf !== 0) {
        cancelAnimationFrame(actionBarUpdateRaf);
        actionBarUpdateRaf = 0;
      }
      updateActionBar();
      return;
    }
    if (actionBarUpdateRaf !== 0) return;
    actionBarUpdateRaf = requestAnimationFrame(() => {
      actionBarUpdateRaf = 0;
      if (renderDisposed) return;
      updateActionBar();
    });
  }

  let shiftAnchorBoundary: number | null = null;
  let shiftHeadBoundary: number | null = null;
  function applySelection(
    startOff: number,
    endOff: number,
    opts: {
      kind?: "cursor" | "range";
      keyboardExtension?: boolean;
      preserveFeatureBoxes?: boolean;
      suppressRangeTranslation?: boolean;
      transient?: boolean;
      wrapTail?: { lo: number; hi: number } | null;
    } = {},
  ): void {
    keyboardEdit.cursor = null;
    if (!opts.keyboardExtension) shiftAnchorBoundary = shiftHeadBoundary = null;
    selState.kind = opts.kind ?? "range";
    // Any programmatic selection update invalidates the action disclosure's
    // enabled item set. Close it synchronously so no stale menu remains open
    // while the new selection is painted.
    actionBarNodes.closeOverflowPopover();
    releaseSelectionPins();
    if (!opts.preserveFeatureBoxes && selectedFeatureForBoxes) {
      selectedFeatureForBoxes = null;
      selectedFeatureYamlIndex = null;
      syncSelectedFeatureBoxes();
    }
    const lo = Math.min(startOff, endOff);
    const hi = Math.max(startOff, endOff);
    selState.startOffset = lo;
    selState.endOffset = hi;
    // Clear or set the optional wrap-tail segment for origin-spanning selections.
    selState.wrapTail = opts.wrapTail ?? null;
    const isTransient = selState.dragging || opts.transient === true;
    featureHandoffSelectionKey = opts.suppressRangeTranslation
      ? selectionKey(getSelectionSnapshot(!isTransient))
      : "";
    renderOpts.onSelectionChange?.(
      {
        start: selState.startOffset,
        end: selState.endOffset,
        anchor: selState.anchorOffset,
        ...(selState.startOffset === selState.endOffset ? { kind: selState.kind } : {}),
        ...(selState.wrapTail ? { wrapTail: selState.wrapTail } : {}),
        ...(selState.strand === -1 ? { strand: -1 as const } : {}),
      },
      {
        featureDriven: !!opts.suppressRangeTranslation,
        transient: isTransient,
      },
    );
    if (!opts.transient) {
      if (selState.dragging) scheduleActionBarUpdate();
      else scheduleActionBarUpdate(true);
    }
    if (isTransient) scheduleSelectionPaint();
    else scheduleSelectionPaint(true);

    // Announce committed selection and caret movement to screen readers.
    if (!isTransient) {
      const snap = getSelectionSnapshot(false);
      if (snap) {
        if (snap.wrapsOrigin) {
          announceToSR(
            `Selection: origin-spanning, positions ${snap.absStart} to ${layout.plasmid.length} and 1 to ${snap.absEnd} (${snap.count} bp total).`,
          );
        } else if (snap.isCaret) {
          // Single-base caret position.
          const base = lo >= 0 && lo < rangeSeq.length ? rangeSeq[lo].toUpperCase() : "";
          announceToSR(`Caret at position ${snap.absStart}. Base ${base}.`);
        } else {
          // Range selection.
          announceToSR(`Selection: positions ${snap.absStart} to ${snap.absEnd} (${snap.count} bp).`);
        }
      }
    }
  }

  function queueKeyboardSequenceEdit(request: SequenceEditRequest): void {
    // Requests are queued before slow writes repaint the layout. Keep their
    // resulting length so the next key can address the after-end boundary.
    const length = keyboardEdit.pendingLength ?? layout.plasmid.length;
    const removed = request.intent === "replace" || request.intent === "delete"
      ? (request.absEnd - request.absStart + length) % length + 1 : 0;
    keyboardEdit.pendingLength = length - removed + (request.replacement?.length ?? 0);
    const generation = keyboardEdit.generation ??= 0;
    const selectionGeneration = renderOpts.getSelectionGeneration?.();
    const apply = async () => {
      if (generation !== keyboardEdit.generation) return;
      try {
        await renderOpts.onApplySequenceEdit?.(request, selectionGeneration, !!renderOpts.queueKeyboardEdit);
      } catch (err) {
        keyboardEdit.cursor = null;
        keyboardEdit.pendingLength = undefined;
        // Later requests were addressed as though this edit succeeded.
        keyboardEdit.generation = generation + 1;
        renderOpts.onNotice?.(`${err instanceof Error ? err.message : String(err)} Remaining queued edits were cancelled; select a position and type again.`);
      }
    };
    const queued: Promise<void> = keyboardEdit.queue = (renderOpts.queueKeyboardEdit
      ? renderOpts.queueKeyboardEdit(apply)
      : keyboardEdit.queue.then(apply))
      // The repainted caret is also the boundary for the next typed or pasted base.
      .then(() => {
        if (keyboardEdit.queue === queued) {
          keyboardEdit.cursor = null;
          keyboardEdit.pendingLength = undefined;
        }
      });
  }

  function clearSelection(): void {
    keyboardEdit.cursor = null;
    shiftAnchorBoundary = shiftHeadBoundary = null;
    releaseSelectionPins();
    selState.startOffset = -1;
    selState.endOffset = -1;
    selState.anchorOffset = -1;
    selState.strand = undefined;
    selState.dragging = false;
    disarmPassiveClearClickSuppression(selState);
    selState.wrapTail = null; 
    activeEditIntent = null;
    featureHandoffSelectionKey = "";
    selectedFeatureForBoxes = null;
    selectedFeatureYamlIndex = null;
    syncSelectedFeatureBoxes();
    // Selection clearing must close the disclosure synchronously; waiting for
    // the scheduled action-bar paint leaves a hidden menu focused for a frame.
    actionBarNodes.closeOverflowPopover();
    // a cleared selection is not feature-driven; consumers treat a
    // null sel as "dismiss any transient band".
    renderOpts.onSelectionChange?.(null, { featureDriven: false, transient: false });
    scheduleActionBarUpdate(true);
    scheduleSelectionPaint(true);
  }

  function clearSelectionFromUserGesture(): void {
    clearSelection();
    renderOpts.onUserClearSelection?.();
  }

  function isFeatureDrivenSelectionActive(): boolean {
    return featureHandoffSelectionKey !== "";
  }

  actionBarNodes.searchBtn.addEventListener("click", () => renderOpts.onFocusSearch?.());
  actionBarNodes.jumpBtn.addEventListener("click", () => renderOpts.onFocusJump?.());

  // "Copied" only after the clipboard accepts the text. A refused write says
  // so and opens the text to copy by hand; focus returns to `opener` after.
  // Cmd/Ctrl+C passes the root as opener and stays silent on success. A later
  // success, or a different selection, closes that panel. A copy that passes a
  // `notice` says what it copied, in a toast, whether or not its button shows.
  const writeClipboard = (btn: HTMLButtonElement, text: string, opener: HTMLElement = btn, notice = ""): void => {
    const failed = (): void => {
      flashButton(btn, "Copy failed");
      copyFallbackSelectionKey = selectionKey(getSelectionSnapshot());
      actionBarNodes.showCopyFallback(text, opener);
    };
    try {
      navigator.clipboard.writeText(text).then(() => {
        copyFallbackSelectionKey = "";
        actionBarNodes.hideCopyFallback();
        syncFloatingSheetInset();
        if (notice) showTransientToast(notice);
        if (opener === btn && !(notice && window.getComputedStyle(btn).display === "none")) flashButton(btn, "Copied");
      }, failed);
    } catch {
      failed();
    }
  };
  const copiedRcNotice = (absStart: number, absEnd: number, length: number): string =>
    `Copied reverse complement of ${formatBpRange(absStart, absEnd)} (${formatBp(length)} bp)`;
  const copiedNotice = (absStart: number, absEnd: number, length: number, asFasta = false): string =>
    `Copied ${formatBpRange(absStart, absEnd)}${asFasta ? " as FASTA" : ""} (${formatBp(length)} bp)`;
  actionBarNodes.copyBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    const payload = currentSelectionClipboard(selection);
    if (!selection || !payload) return;
    writeClipboard(actionBarNodes.copyBtn, payload.text, actionBarNodes.copyBtn,
      copiedNotice(selection.absStart, selection.absEnd, payload.text.length));
  });
  actionBarNodes.copyRcBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    const payload = currentSelectionClipboard(selection);
    if (!selection || !payload) return;
    const rc = payload.reverseComplementText;
    writeClipboard(actionBarNodes.copyRcBtn, rc, actionBarNodes.copyRcBtn,
      copiedRcNotice(selection.absStart, selection.absEnd, rc.length));
  });
  actionBarNodes.fastaBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    const payload = currentSelectionClipboard(selection);
    if (!payload) return;
    writeClipboard(actionBarNodes.fastaBtn, payload.fasta);
  });
  actionBarNodes.rcNoteBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !renderOpts.onCreateReverseComplementSelection) return;
    renderOpts.onCreateReverseComplementSelection(selection.subseq, selection.absStart, selection.absEnd);
  });
  actionBarNodes.reverseComplementBtn.addEventListener("click", sequenceAction("Reverse-complement selection", async () => {
    const selection = getSelectionSnapshot();
    if (!selection || !renderOpts.app || !renderOpts.onApplySequenceEdit) return;
    const accepted = await confirmDialog(renderOpts.app, {
      title: "Reverse-complement selection in place?",
      message: `Replace ${selection.count} selected bases with their reverse complement. Contained feature coordinates and strands will be remapped.`,
      confirmText: "Reverse-complement",
      cancelText: "Cancel",
    });
    if (accepted && !renderDisposed && root.isConnected) await renderOpts.onApplySequenceEdit({
      intent: "reverse-complement-range",
      absStart: selection.absStart,
      absEnd: selection.absEnd,
    });
  }));
  actionBarNodes.translateBtn.addEventListener("click", () => {
    if (activeTranslationIntent) {
      activeTranslationIntent = null;
      updateActionBar();
      return;
    }
    const selection = getSelectionSnapshot();
    if (!selection || selection.count < 3) return;
    activeEditIntent = null;
    activeTranslationIntent = "forward";
    activeTranslationFrame = 1;
    translationFrameChosen = false;
    activeTranslationSelectionKey = translationSelectionKey(selection);
    updateActionBar();
  });
  for (const chip of actionBarNodes.translationFrameChips) {
    chip.addEventListener("click", () => {
      const label = chip.dataset.frame ?? "+1";
      activeTranslationIntent = label.startsWith("-") ? "reverse" : "forward";
      activeTranslationFrame = Number(label.slice(1)) as SelectionTranslationFrame;
      translationFrameChosen = true;
      updateActionBar();
    });
  }
  actionBarNodes.reverseTranslateBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || selection.count < 3) return;
    activeEditIntent = null;
    if (activeTranslationIntent === "reverse") {
      activeTranslationIntent = null;
      activeTranslationSelectionKey = "";
    } else {
      activeTranslationIntent = "reverse";
      activeTranslationFrame = 1;
      translationFrameChosen = true;
      activeTranslationSelectionKey = translationSelectionKey(selection);
    }
    updateActionBar();
  });
  actionBarNodes.bookmarkBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !selection.isCaret || !renderOpts.onBookmark) return;
    renderOpts.onBookmark(selection.absStart);
  });
  actionBarNodes.featureBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !renderOpts.onCreateFeatureFromSelection) return;
    renderOpts.onCreateFeatureFromSelection(selection.absStart, selection.absEnd);
  });
  actionBarNodes.primerBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (
      !selection
      || selection.count < 10
      || selection.count > 60
      || !renderOpts.onCreatePrimerFromSelection
    ) return;
    renderOpts.onCreatePrimerFromSelection(selection.subseq, selection.absStart, selection.absEnd);
  });
  actionBarNodes.designPrimersBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || selection.isCaret || !renderOpts.onDesignPrimersFromSelection) return;
    renderOpts.onDesignPrimersFromSelection(selection.absStart, selection.absEnd);
  });
  actionBarNodes.pcrBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || selection.isCaret || !renderOpts.onPcrFromSelection) return;
    renderOpts.onPcrFromSelection(selection.absStart, selection.absEnd);
  });
  // The folded More-menu copies run the row buttons' own handlers.
  actionBarNodes.copyRcMenuBtn.addEventListener("click", () => actionBarNodes.copyRcBtn.click());
  actionBarNodes.designPrimersMenuBtn.addEventListener("click", () => actionBarNodes.designPrimersBtn.click());
  actionBarNodes.deleteMenuBtn.addEventListener("click", () => actionBarNodes.deleteBtn.click());
  actionBarNodes.pcrMenuBtn.addEventListener("click", () => actionBarNodes.pcrBtn.click());
  actionBarNodes.blastBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !renderOpts.onBlastSearch) return;
    renderOpts.onBlastSearch(selection.subseq, selection.absStart, selection.absEnd);
  });
  actionBarNodes.alignBtn.addEventListener("click", () => {
    const app = renderOpts.app;
    if (!app) return;
    const selection = getSelectionSnapshot();
    if (selection?.wrapsOrigin && !selection.isCaret) return;
    // A caret is not a region: without a range, align the whole record.
    const region = selection && !selection.isCaret ? `${selection.absStart}-${selection.absEnd}` : "";
    queueAlignmentPrefill({ path: renderOpts.recordPath ?? null, name: layout.plasmid.name, region });
    const commands = (app as App & {
      commands?: { commands?: Record<string, unknown>; executeCommandById?: (id: string) => boolean };
    }).commands;
    const opened = commands?.executeCommandById?.(resolveMolBioCommandId(commands.commands, "align-sequences"));
    if (!opened) renderOpts.onNotice?.("Could not open Pairwise alignment. Run it from the command palette.");
  });

  const openSequenceEditor = (intent: SequenceEditIntent) => {
    const selection = getSelectionSnapshot();
    if (!selection) return;
    activeTranslationIntent = null;
    if (selection.isCaret && (intent === "insert-before" || intent === "insert-after")) intent = "insert-before";
    activeEditIntent = intent;
    activeEditSelectionKey = selectionKey(selection);
    actionBarNodes.editInput.value = intent === "replace" ? selection.subseq : "";
    updateActionBar();
    if (intent !== "delete") {
      requestAnimationFrame(() => {
        actionBarNodes.editInput.focus();
        if (intent === "replace") actionBarNodes.editInput.select();
      });
    } else {
      requestAnimationFrame(() => actionBarNodes.editApplyBtn.focus());
    }
  };
  actionBarNodes.replaceBtn.addEventListener("click", () => openSequenceEditor("replace"));
  actionBarNodes.insertBeforeBtn.addEventListener("click", () => openSequenceEditor("insert-before"));
  actionBarNodes.insertAfterBtn.addEventListener("click", () => openSequenceEditor("insert-after"));
  actionBarNodes.deleteBtn.addEventListener("click", () => openSequenceEditor("delete"));
  let nativeSequenceMenu: Obsidian.Menu | null = null;
  const showNativeSequenceMenu = (x: number, y: number, target: ContextTarget | null): boolean => {
    const NativeMenu = Obsidian.Menu;
    if (!NativeMenu || (NativeMenu as typeof NativeMenu & { available?: boolean }).available === false) return false;
    nativeSequenceMenu?.hide?.();
    const menu = new NativeMenu();
    nativeSequenceMenu = menu;
    // More, or a right-click inside the selection, acts on the bar's selection,
    // including one that crosses the origin (2601..100 reads 2601..2686 + 1..100).
    const current = target === null || target.kind === "selection" ? getSelectionSnapshot(true) : null;
    const featureSegment = target?.kind === "base" ? undefined : target?.featureSegment;
    const selected = current
      ? { absStart: current.absStart, absEnd: current.absEnd, sequence: current.subseq }
      : null;
    const isCaret = current?.isCaret === true;
    const isWrappingRange = layout.plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
    const add = (section: string, label: string, enabled: boolean, action: () => void | Promise<void>): void => {
      menu.addItem((item) => item.setSection(section).setTitle(label).setDisabled(!enabled).onClick(() => {
        if (!renderDisposed && root.isConnected) sequenceAction(label, action)();
      }));
    };
    for (const section of ["Edit", "Copy", "Create"] as const) {
      menu.addItem((item) => item.setSection(section).setTitle(section).setIsLabel(true));
      if (section === "Edit") {
        const canEdit = !!selected && !!renderOpts.onApplySequenceEdit;
        const canEditRange = canEdit && !isCaret;
        const canInsert = canEdit && !(isCaret && current?.wrapsOrigin);
        add(section, "Replace", canEditRange, () => openSequenceEditor("replace"));
        if (selected && isCaret) {
          add(section, `Insert before base ${selected.absStart}`, canInsert, () => openSequenceEditor("insert-before"));
        } else {
          add(section, "Insert before selection", canInsert, () => openSequenceEditor("insert-before"));
          add(section, "Insert after selection", canInsert, () => openSequenceEditor("insert-after"));
        }
        add(section, "Delete bases", canEditRange, () => openSequenceEditor("delete"));
        // The current selection may cross the circular origin; this edit handles that.
        add(section, "Reverse-complement selection in place", canEditRange && !!selected?.sequence && !!renderOpts.app, async () => {
          if (!selected || !renderOpts.app || !renderOpts.onApplySequenceEdit) return;
          const accepted = await confirmDialog(renderOpts.app, {
            title: "Reverse-complement selection in place?",
            message: `Replace the selected ${selected.sequence.length} bp with its reverse complement. Contained feature coordinates and strands will be remapped.`,
            confirmText: "Reverse-complement",
            cancelText: "Cancel",
          });
          if (accepted && !renderDisposed && root.isConnected) await renderOpts.onApplySequenceEdit({
            intent: "reverse-complement-range",
            absStart: selected.absStart,
            absEnd: selected.absEnd,
          });
        });
      } else if (section === "Copy") {
        // A refused write opens the copy panel; focus then returns to where the menu opened.
        const opener = target === null ? actionBarNodes.moreBtn : root;
        // From More a toast confirms each copy; a right-click stays silent.
        add(section, "Copy bases", !!selected, () => {
          if (selected) writeClipboard(actionBarNodes.copyBtn, selected.sequence, opener,
            target === null ? copiedNotice(selected.absStart, selected.absEnd, selected.sequence.length) : "");
        });
        add(section, "Copy reverse complement", !!selected, () => {
          if (selected) writeClipboard(actionBarNodes.copyRcBtn, reverseComplement(selected.sequence), opener,
            target === null ? copiedRcNotice(selected.absStart, selected.absEnd, selected.sequence.length) : "");
        });
        add(section, "Copy selection as FASTA", !!selected, () => {
          if (!selected) return;
          writeClipboard(actionBarNodes.fastaBtn, emitFasta(`${layout.plasmid.name}_${selected.absStart}-${selected.absEnd}`, selected.sequence, undefined).trimEnd(), opener,
            target === null ? copiedNotice(selected.absStart, selected.absEnd, selected.sequence.length, true) : "");
        });
      } else {
        add(section, "Create feature from selection", !!selected && !!renderOpts.onCreateFeatureFromSelection, () => {
          if (selected) renderOpts.onCreateFeatureFromSelection?.(selected.absStart, selected.absEnd);
        });
        add(section, "Create primer from selection", !!selected && selected.sequence.length >= 10 && selected.sequence.length <= 60 && !!renderOpts.onCreatePrimerFromSelection, () => {
          if (selected) renderOpts.onCreatePrimerFromSelection?.(selected.sequence, selected.absStart, selected.absEnd);
        });
        add(section, "Create reverse-complement note", !!selected && !!renderOpts.onCreateReverseComplementSelection, () => {
          if (selected) renderOpts.onCreateReverseComplementSelection?.(selected.sequence, selected.absStart, selected.absEnd);
        });
        if (renderOpts.onBookmark) {
          const baseAbsPos = target?.kind === "base"
            ? (target.absPos ?? rangeOffsetToAbsolutePosition(
              target.offset,
              layout.rangeStart,
              layout.plasmid.length,
              isWrappingRange,
            ))
            : null;
          const bookmarkPos = isCaret ? (selected?.absStart ?? null) : baseAbsPos;
          add(section, "Bookmark this position", bookmarkPos !== null, () => {
            if (bookmarkPos !== null) renderOpts.onBookmark?.(bookmarkPos);
          });
        }
      }
    }
    // Analyze acts on the current selection,
    // and keeps Translate reachable when a narrow pane folds its row button.
    // Each item runs its selection-bar button, so labels and gates match.
    const addBarAction = (label: string, button: HTMLButtonElement): void => {
      if (button.hidden) return;
      add("Analyze", label, !button.disabled, () => button.click());
    };
    menu.addItem((item) => item.setSection("Analyze").setTitle("Analyze").setIsLabel(true));
    if (featureSegment) {
      const { feature, yamlIndex } = featureSegment;
      add("Analyze", "Translate feature", !!renderOpts.onTranslateFeature, () => renderOpts.onTranslateFeature?.(feature, yamlIndex));
    }
    if (!featureSegment || selected) {
      const subseq = selected?.sequence.toUpperCase() ?? "";
      const selLen = subseq.length;
      addBarAction("Translate", actionBarNodes.translateBtn);
      addBarAction("Translate reverse strand", actionBarNodes.reverseTranslateBtn);
      const tmAllowed = !!selected && !isCaret && selLen >= 10 && selLen <= 60 && /^[ACGT]+$/.test(subseq);
      add("Analyze", "Compute Tm (nearest-neighbor)", tmAllowed, () => {
        if (subseq) showTransientToast(formatNearestNeighborTmToast(subseq));
      });
      const sixFrameAllowed = !!selected && !isCaret && selLen >= 3;
      add("Analyze", "Translate in 6 frames (copy)", sixFrameAllowed, () => {
        if (!subseq) return;
        const opener = target === null ? actionBarNodes.moreBtn : root;
        writeClipboard(
          actionBarNodes.copyBtn,
          formatSixFrameTranslationFasta(subseq),
          opener,
          `6-frame translation copied (${selLen} bp)`,
        );
      });
      addBarAction("Design primers", actionBarNodes.designPrimersBtn);
      addBarAction("PCR", actionBarNodes.pcrBtn);
      addBarAction("Align to…", actionBarNodes.alignBtn);
      addBarAction("BLAST", actionBarNodes.blastBtn);
    }
    menu.addItem((item) => item.setSection("Select").setTitle("Select").setIsLabel(true));
    add("Select", "Select all", true, () => applySelection(0, rangeSeq.length - 1));
    if (featureSegment) {
      const { feature, yamlIndex } = featureSegment;
      menu.addItem((item) => item.setSection("Feature").setTitle(`${feature.name} [${feature.type}]`).setIsLabel(true));
      add("Feature", "Edit feature", !!renderOpts.onEditFeature, () => renderOpts.onEditFeature?.(feature, yamlIndex));
      add("Feature", "Duplicate feature", !!renderOpts.onDuplicateFeature, () => renderOpts.onDuplicateFeature?.(feature, yamlIndex));
      add("Feature", "Delete feature", !!renderOpts.onDeleteFeature, async () => {
        if (!renderOpts.onDeleteFeature || !renderOpts.app) return;
        const accepted = await confirmDialog(renderOpts.app, {
          title: "Delete feature?", message: featureDeleteMessage(feature),
          confirmText: "Delete", cancelText: "Cancel", destructive: true,
        });
        if (renderDisposed || !root.isConnected) return;
        root.focus({ preventScroll: true });
        if (accepted) renderOpts.onDeleteFeature(feature, yamlIndex);
      });
    }
    // Last, so that a selected cut site leaves every other item in its place.
    const siteDigest = selected ? renderOpts.selectedSiteDigest?.() : null;
    if (siteDigest) {
      menu.addItem((item) => item.setSection("Cut site").setTitle("Cut site").setIsLabel(true));
      add("Cut site", `Digest with ${siteDigest.enzyme}…`, true, siteDigest.open);
    }
    // In the Workbench, Escape closes this menu only, and the menu never covers the status bar.
    const inWorkbench = renderOpts.surface === "workbench";
    if (inWorkbench) trackWorkbenchMenu(menu, target === null ? actionBarNodes.moreBtn : root.ownerDocument.activeElement);
    menu.showAtPosition({ x, y }, root.ownerDocument);
    if (inWorkbench) {
      const bar = root.closest(".molbio-molecular-workbench")?.querySelector(":scope > .molbio-molecular-workbench-status");
      keepMenuAboveBar(menu, bar, target === null ? { x, y: actionBarNodes.moreBtn.getBoundingClientRect().top } : { x, y });
    }
    return true;
  };
  // Obsidian owns menu focus, keyboard navigation and viewport placement.
  actionBarNodes.bar.addEventListener("click", (event) => {
    if (!actionBarNodes.moreBtn.contains(event.target as Node)
      || !Obsidian.Menu || (Obsidian.Menu as typeof Obsidian.Menu & { available?: boolean }).available === false
      || actionBarNodes.moreBtn.disabled) return;
    event.stopImmediatePropagation();
    actionBarNodes.closeOverflowPopover();
    const rect = actionBarNodes.moreBtn.getBoundingClientRect();
    showNativeSequenceMenu(rect.left, rect.bottom, null);
  }, true);
  actionBarNodes.editCancelBtn.addEventListener("click", () => {
    activeEditIntent = null;
    updateActionBar();
  });
  actionBarNodes.translationCopyBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !activeTranslationIntent) return;
    const preview = selectionTranslationPreview(selection, activeTranslationIntent);
    if (preview.error) return;
    writeClipboard(actionBarNodes.translationCopyBtn, preview.protein);
  });
  actionBarNodes.translationDetailsBtn.addEventListener("click", () => {
    const selection = getSelectionSnapshot();
    if (!selection || !activeTranslationIntent || selection.count < 3) return;
    const preview = selectionTranslationPreview(selection, activeTranslationIntent);
    if (preview.error) return;
    if (preview.feature) {
      if (selectedFeatureYamlIndex !== null) renderOpts.onTranslateFeature?.(preview.feature, selectedFeatureYamlIndex);
      return;
    }
    const handler = preview.direction === "reverse"
      ? renderOpts.onReverseTranslateSelection
      : renderOpts.onTranslateSelection;
    // Frame 2 or 3 drops one or two bases at the translated strand's 5' end.
    const skip = (preview.codonStart ?? 1) - 1;
    const length = layout.plasmid.length;
    const shift = (bp: number, by: number) => ((bp - 1 + by + length) % length) + 1;
    if (preview.direction === "reverse") {
      handler?.(selection.subseq.slice(0, selection.subseq.length - skip), selection.absStart, shift(selection.absEnd, -skip));
    } else {
      handler?.(selection.subseq.slice(skip), shift(selection.absStart, skip), selection.absEnd);
    }
  });
  actionBarNodes.translationCloseBtn.addEventListener("click", () => {
    activeTranslationIntent = null;
    activeTranslationSelectionKey = "";
    updateActionBar();
  });
  actionBarNodes.translationPinBtn.addEventListener("click", () => {
    const committed = committedTranslationTrack;
    if (!committed || committed.selection.count < 3 || !committed.preview.protein || committed.preview.error) return;
    const key = pinnedTranslationKey(committed.selection, committed.preview);
    const existingIdx = pinnedTranslations.findIndex((pin) => pin.key === key);
    const removed = existingIdx >= 0;
    let change: PinnedSequenceChange;
    if (removed) {
      change = { remove: pinnedTranslations.splice(existingIdx, 1)[0] };
    } else if (pinnedTranslations.length >= MAX_PINS_PER_FILE) {
      return;
    } else {
      const pin = makePinnedTranslation(committed.selection, committed.preview);
      pinnedTranslations.push(pin);
      change = { add: pin };
    }
    syncSharedActionPanelState();
    renderOpts.onPinsChange?.(pinnedTranslations, change);
    refreshSelectionTranslationTracks(true);
    if (removed) invalidateRowHeights();
    updateActionBar();
  });
  actionBarNodes.translationClearPinsBtn.addEventListener("click", () => {
    if (pinnedTranslations.length + hiddenPins === 0) return;
    const btn = actionBarNodes.translationClearPinsBtn;
    const hadFocus = btn.ownerDocument.activeElement === btn;
    pinnedTranslations.length = 0;
    hiddenPins = 0;
    syncSharedActionPanelState();
    renderOpts.onPinsChange?.(pinnedTranslations, { clear: true });
    refreshSelectionTranslationTracks(true);
    invalidateRowHeights();
    updateActionBar();
    if (hadFocus && !actionBarNodes.translationSheet.hidden) {
      const chips = actionBarNodes.translationFrameChips;
      (chips.find((c) => c.getAttribute("aria-checked") === "true" && !c.disabled)
        ?? chips.find((c) => !c.disabled)
        ?? actionBarNodes.translationCloseBtn).focus({ preventScroll: true });
    }
  });
  actionBarNodes.translationTrackSelect.addEventListener("change", () => {
    renderOpts.sequenceTranslationTrack?.setValue(actionBarNodes.translationTrackSelect.value);
  });
  actionBarNodes.editInput.addEventListener("input", () => {
    if (sharedActionPanelState && activeEditIntent) {
      sharedActionPanelState.editDraft = actionBarNodes.editInput.value;
    }
    scheduleActionBarUpdate();
  });
  // Enter is Apply, never a newline in the bases; an IME's Enter is left alone.
  actionBarNodes.editInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    actionBarNodes.editApplyBtn.click();
  });
  actionBarNodes.editApplyBtn.addEventListener("click", sequenceAction("Apply sequence edit", async () => {
    if (actionBarUpdateRaf !== 0) {
      // A keystroke may still be waiting on its frame: flush it so the commit
      // never uses a stale preview/intent.
      cancelAnimationFrame(actionBarUpdateRaf);
      actionBarUpdateRaf = 0;
      updateActionBar();
    }
    if (!activeEditIntent || applyEditBusy || !renderOpts.onApplySequenceEdit) return;
    const selection = getSelectionSnapshot();
    if (!selection) return;
    const request = buildSelectionEditRequest(activeEditIntent, selection);
    const editSelectionKey = activeEditSelectionKey;
    try {
      applyEditBusy = true;
      updateActionBar();
      await renderOpts.onApplySequenceEdit(request);
      if (
        renderDisposed
        || activeEditSelectionKey !== editSelectionKey
        || activeEditIntent !== request.intent
      ) return;
      showTransientToast("Sequence updated");
      activeEditIntent = null;
    } catch (err) {
      if (renderDisposed) return;
      renderOpts.onNotice?.(
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      applyEditBusy = false;
      if (!renderDisposed) updateActionBar();
    }
  }));

  if (renderOpts.initialSelection && sharedActionPanelState?.selectedFeatureKey) {
    const restoredSnap = getSelectionSnapshot(false);
    if (restoredSnap) {
      for (let i = 0; i < layout.plasmid.features.length; i++) {
        const candidate = layout.plasmid.features[i];
        if (featureDisplayKey(candidate, i, layout.plasmid.features) !== sharedActionPanelState.selectedFeatureKey) {
          continue;
        }
        const expectedLen = candidate.end >= candidate.start
          ? candidate.end - candidate.start + 1
          : layout.plasmid.length - candidate.start + 1 + candidate.end;
        if (candidate.start === restoredSnap.absStart && candidate.end === restoredSnap.absEnd && restoredSnap.count === expectedLen) {
          selectedFeatureForBoxes = candidate;
          selectedFeatureYamlIndex = i;
        }
        break;
      }
    }
  }

  updateActionBar();

  // ── Forward declarations for virtualization helpers ───────────────────────
  // These are assigned once the virtualization block runs below. Event handlers
  // reference them via closure, so they only need to be set before any handler
  // fires (i.e., before user interaction), which is guaranteed.
  let _forceMaterialize: ((idx: number) => void) | null = null;
  let _rowIndexForOffset: ((off: number) => number) | null = null;

  // Statistics header.
  const statsBar = document.createElement("div");
  statsBar.className = "molbio-seq-stats-bar";
  const gc = gcContent(rangeSeq);
  const statsItems = [
    // Match the bp/topology convention used everywhere else (header
    // chip "2,686 bp · circular dsDNA", status bar, HTTP bridge): thousands
    // separator on the count, lowercase topology.
    `${layout.totalBases.toLocaleString()} bp`,
    `GC ${gc.toFixed(1)}%`,
    layout.plasmid.topology,
  ];
  // Show range only if it's a subset of the full sequence.
  if (layout.rangeStart !== 1 || layout.rangeEnd !== layout.plasmid.length) {
    statsItems.push(`${layout.rangeStart}..${layout.rangeEnd}`);
  }
  statsBar.textContent = statsItems.join(" · ");
  root.appendChild(statsBar);

  // ── Virtualization setup ─────────────────────────────────────────────────

  // Per-row containers (always in DOM; only their content is toggled).
  const rowContainers: HTMLDivElement[] = [];

  // Per-row height cache: rowHeightCache[i] holds the measured height of row i
  // (0 means not yet measured).
  const rowHeightCache: number[] = renderOpts.prevRowHeightCache?.length === layout.rows.length
    ? [...renderOpts.prevRowHeightCache]
    : new Array(layout.rows.length).fill(0);
  const rowTopCache: number[] = new Array(layout.rows.length).fill(0);
  const baseLaneOffsetTopCache: number[] = new Array(layout.rows.length).fill(0);
  const baseLaneHeightCache: number[] = new Array(layout.rows.length).fill(0);

  /** Seed height used when no rows have been measured yet (prevents collapse). */
  const PLACEHOLDER_SEED_PX = metrics.rowPlaceholderSeedPx;
  let maxCachedRowHeight = PLACEHOLDER_SEED_PX;
  let rowHeightFlushTimer: ReturnType<typeof setTimeout> | null = null;

  // Scrollport geometry shadows for materializeRowsNearScrollport (avoids
  // cold-start layout thrash). The viewport height / scroll offset never change
  // while the user is not scrolling or resizing, so the repeated cold-start
  // passes read these shadows instead of forcing a synchronous layout with
  // live clientHeight/scrollTop reads on a dirty layout.
  let scrollportViewportHeightKnown: number | null = null;
  let scrollportScrollTopKnown = 0;
  // scrollTop value written by the last cached reveal that has not yet been
  // confirmed by a scroll event (null once the listener syncs the real value).
  let pendingRevealScrollTop: number | null = null;
  // Repeat-pass dedupe: (scrollTop, viewportHeight, row count, materialized
  // count) of the last full pass. A later pass with the same key cannot change
  // the visible set and returns before touching the row caches.
  let lastScrollportPassScrollTop = NaN;
  let lastScrollportPassViewportHeight = NaN;
  let lastScrollportPassRowCount = -1;
  let lastScrollportPassMaterialized = -1;

  function rebuildRowPositionCache(): void {
    const fallbackHeight = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
    let cursor = 0;
    let maxHeight = fallbackHeight;
    for (let i = 0; i < layout.rows.length; i++) {
      rowTopCache[i] = cursor;
      const h = rowHeightCache[i] > 0 ? rowHeightCache[i] : fallbackHeight;
      if (h > maxHeight) maxHeight = h;
      cursor += h;
    }
    maxCachedRowHeight = maxHeight;
    // Row tops moved: the next scrollport pass must re-evaluate the visible
    // set instead of hitting the repeat-pass early return.
    lastScrollportPassMaterialized = -1;
  }

  rebuildRowPositionCache();
  root.style.setProperty(
    "--molbio-seq-row-placeholder-height",
    `${medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX}px`,
  );

  function flushRowHeightCacheUpdate(): void {
    if (renderDisposed) return;
    rowHeightFlushTimer = null;
    rebuildRowPositionCache();
    renderOpts.onRowHeightCacheUpdate?.([...rowHeightCache]);
    const median = medianRowHeight(rowHeightCache);
    if (median <= 0) return;
    root.style.setProperty("--molbio-seq-row-placeholder-height", `${median}px`);
  }

  function scheduleRowHeightCacheUpdate(): void {
    if (renderDisposed || rowHeightFlushTimer !== null) return;
    // recordRowHeight already measures inside requestAnimationFrame. Queue one
    // task after that frame so all row measurements batch together without
    // imposing a second-frame delay on scroll geometry and restriction tracks.
    rowHeightFlushTimer = queueRendererTimeout(flushRowHeightCacheUpdate, 0);
  }

  function invalidateRowHeights(): void {
    if (renderDisposed) return;
    for (let idx = 0; idx < rowHeightCache.length; idx++) {
      if (!vrm.isMaterialized(idx)) {
        rowHeightCache[idx] = 0;
        baseLaneOffsetTopCache[idx] = 0;
        baseLaneHeightCache[idx] = 0;
        const placeholder = rowContainers[idx]?.querySelector<HTMLElement>(".molbio-seq-row-placeholder");
        if (placeholder) placeholder.style.removeProperty("min-height");
      }
    }
    vrm.forEachMaterialized((idx) => {
      const row = rowContainers[idx];
      if (row) recordRowHeight(idx, row);
    });
    rebuildRowPositionCache();
    root.style.setProperty(
      "--molbio-seq-row-placeholder-height",
      `${medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX}px`,
    );
  }

  function collectDragMetrics(
    scrollEl: HTMLElement,
    baseLeft: number,
    charWidth: number,
    fallbackLaneOffsetTop: number,
    fallbackLaneHeight: number,
    laneKind: SequenceSelectionLaneKind = "top",
  ): {
    scrollRectTop: number;
    rows: RowDragMetric[];
  } | null {
    const scrollRect = scrollEl.getBoundingClientRect();
    if (!Number.isFinite(baseLeft) || !Number.isFinite(charWidth) || charWidth <= 0) return null;
    const fallbackHeight = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
    const laneOffsetTop = Number.isFinite(fallbackLaneOffsetTop) ? fallbackLaneOffsetTop : 0;
    const laneHeight = Number.isFinite(fallbackLaneHeight) && fallbackLaneHeight > 0
      ? fallbackLaneHeight
      : 0;

    const rows = layout.rows.map((row, idx) => {
      const measuredHeight = rowHeightCache[idx] || fallbackHeight;
      const interactionCache = rowInteractionCache[idx];
      const liveRowEl = interactionCache?.rowEl ?? null;
      const liveLineEl = (laneKind === "bottom"
        ? interactionCache?.complementLineEl
        : interactionCache?.baseLineEl) ?? null;
      const liveStripEl = (laneKind === "bottom"
        ? interactionCache?.complementStripEl
        : interactionCache?.baseStripEl) ?? null;
      let measuredLaneOffsetTop = laneKind === "top" && baseLaneOffsetTopCache[idx] > 0
        ? baseLaneOffsetTopCache[idx]
        : laneOffsetTop;
      let measuredLaneHeight = laneKind === "top" && baseLaneHeightCache[idx] > 0
        ? baseLaneHeightCache[idx]
        : laneHeight;
      let measuredBaseLeft = baseLeft;
      let measuredBaseWidth = Math.max(charWidth * Math.max(row.bases.length, 1), charWidth);
      let measuredRowTop = rowTopCache[idx];
      let measuredRowHeight = measuredHeight;

      if (liveRowEl && liveLineEl) {
        const rowRect = liveRowEl.getBoundingClientRect();
        const baseRect = liveLineEl.getBoundingClientRect();
        if (rowRect.height > 0 && baseRect.height > 0) {
          measuredRowTop = scrollEl.scrollTop + (rowRect.top - scrollRect.top);
          measuredRowHeight = rowRect.height;
          measuredLaneOffsetTop = Math.max(0, baseRect.top - rowRect.top);
          measuredLaneHeight = baseRect.height;
        }
      }
      if (liveStripEl) {
        const stripRect = liveStripEl.getBoundingClientRect();
        if (stripRect.width > 0) {
          measuredBaseLeft = stripRect.left;
          measuredBaseWidth = stripRect.width;
        }
      } else if (liveRowEl) {
        // Canvas path: no stripEl — read charWidth from the canvas element and
        // derive strip geometry from the .molbio-seq-bases-line bounding rect.
        const canvasCw = getCanvasCharWidth(rowContainers[idx] ?? liveRowEl);
        const basesLineEl = liveRowEl.querySelector<HTMLElement>(".molbio-seq-bases-line");
        if (basesLineEl) {
          const bRect = basesLineEl.getBoundingClientRect();
          if (bRect.width > 0) {
            const cw = Number.isFinite(canvasCw) && canvasCw > 0 ? canvasCw : charWidth;
            const geom = canvasBaseStripGeometry(
              bRect.left,
              bRect.width,
              row.bases.length,
              cw,
            );
            measuredBaseLeft = geom.left;
            measuredBaseWidth = geom.width;
          }
        }
      }
      return {
        idx,
        top: measuredRowTop,
        height: measuredRowHeight,
        baseTop: measuredRowTop + measuredLaneOffsetTop,
        baseHeight: measuredLaneHeight,
        baseLeft: measuredBaseLeft,
        baseWidth: measuredBaseWidth,
      };
    });

    return {
      scrollRectTop: scrollRect.top,
      rows,
    };
  }

  /**
   * Build a placeholder skeleton div that holds the row's vertical space.
   * Height is set from rowHeightCache[idx] if known, else from the current
   * median of measured rows, else falls back to PLACEHOLDER_SEED_PX.
   */
  function buildPlaceholder(idx?: number): HTMLDivElement {
    const ph = document.createElement("div");
    ph.className = "molbio-seq-row-placeholder";
    const measured = idx !== undefined ? rowHeightCache[idx] : 0;
    if (measured > 0) {
      ph.style.minHeight = `${measured}px`;
    }
    return ph;
  }

  /**
   * Record the rendered height of row `idx` into rowHeightCache, then schedule
   * one batched cache/placeholder refresh for this frame.
   * Lane geometry is refreshed whenever the row is materialized so drag hit
   * testing can stay aligned with the visible top-strand bases.
   *
   * IntersectionObserver supplies a pre-layout row estimate without reading
   * geometry here. ResizeObserver refreshes it after layout has completed, so
   * reveal and materialization paths never need a synchronous measurement.
   */
  const rowResizeObserverIndices = new Map<Element, number>();
  const rowResizeObserver: ResizeObserver | null = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver((entries) => {
        if (renderDisposed) return;
        for (const entry of entries) {
          const targetEl = entry.target as HTMLElement;
          rowResizeObserver?.unobserve(targetEl);
          const idx = rowResizeObserverIndices.get(targetEl);
          rowResizeObserverIndices.delete(targetEl);
          if (idx === undefined) continue;
          if (renderDisposed) continue;
          if (targetEl.isConnected === false) continue;
          const rowContainer = rowContainers[idx] ?? (targetEl.classList?.contains("molbio-seq-row") ? (targetEl.parentElement) : targetEl);
          if (rowContainer && rowContainer.isConnected === false) continue;

          const rowEl = rowInteractionCache[idx]?.rowEl
            ?? (targetEl.classList?.contains("molbio-seq-row") ? targetEl : targetEl.querySelector<HTMLElement>(".molbio-seq-row"))
            ?? rowContainer?.querySelector<HTMLElement>(".molbio-seq-row");
          const rowRect = rowEl?.getBoundingClientRect();
          const h = (rowRect && rowRect.height > 0 ? rowRect.height : 0)
            || rowContainer?.getBoundingClientRect().height
            || entry.contentRect?.height
            || 0;
          if (h > 0) {
            rowHeightCache[idx] = h;
            if (h > maxCachedRowHeight) maxCachedRowHeight = h;
            const baseLineEl = rowInteractionCache[idx]?.baseLineEl ?? rowContainer?.querySelector<HTMLElement>(".molbio-seq-bases-line");
            if (rowEl && baseLineEl) {
              const rRect = rowRect && rowRect.height > 0 ? rowRect : rowEl.getBoundingClientRect();
              const baseRect = baseLineEl.getBoundingClientRect();
              if (rRect.height > 0 && baseRect.height > 0) {
                baseLaneOffsetTopCache[idx] = Math.max(0, baseRect.top - rRect.top);
                baseLaneHeightCache[idx] = baseRect.height;
              }
            }
            scheduleRowHeightCacheUpdate();
          }
        }
      })
    : null;

  function recordRowHeight(
    idx: number,
    rowContainer: HTMLElement,
    preMeasured?: DOMRectReadOnly,
  ): void {
    if (preMeasured) {
      const h = preMeasured.height;
      if (h > 0) {
        rowHeightCache[idx] = h;
        if (h > maxCachedRowHeight) maxCachedRowHeight = h;
        scheduleRowHeightCacheUpdate();
      }
      if (rowResizeObserver) {
        const targetEl = rowInteractionCache[idx]?.rowEl
          ?? rowContainer.querySelector<HTMLElement>(".molbio-seq-row")
          ?? rowContainer;
        rowResizeObserverIndices.set(targetEl, idx);
        rowResizeObserver.observe(targetEl);
      }
      return;
    }

    if (rowResizeObserver) {
      const targetEl = rowInteractionCache[idx]?.rowEl ?? rowContainer.querySelector<HTMLElement>(".molbio-seq-row") ?? rowContainer;
      rowResizeObserverIndices.set(targetEl, idx);
      rowResizeObserver.observe(targetEl);
      return;
    }

    // Obsidian's Chromium has ResizeObserver. If it is unavailable, keep the
    // row's intrinsic-size estimate instead of forcing layout from a reveal or
    // materialization frame just to refresh this optional cache.
    void rowContainer;
  }

  /**
   * Materialize row `idx`: replace placeholder with full row DOM.
   * No-op if already materialized.
   * `preMeasured` is the IO entry's boundingClientRect when this is invoked
   * from the IntersectionObserver callback.
   */
  function materializeRow(idx: number, preMeasured?: DOMRectReadOnly): void {
    if (vrm.isMaterialized(idx)) return;
    const container = rowContainers[idx];
    if (!container) return;
    vrm.materialize(idx);
    // Clear existing placeholder.
    while (container.firstChild) container.removeChild(container.firstChild);
    const rendered = renderRow(
      layout.rows[idx],
      layout,
      selState,
      applySelection,
      clearSelection,
      clearSelectionFromUserGesture,
      isFeatureDrivenSelectionActive,
      idx === 0,
      effectiveRenderOpts,
      {
        root,
        layout,
        forceMaterialize,
        clearSticky: () => vrm.clearSticky(),
        protectSelectionRow,
        releaseSelectionRow,
        collectDragMetrics,
        canvasObservers: canvasObserverHub,
        seqContainer: sequenceScrollEl,
        restrictionCutIndex,
        clickScrollRestorer,
      },
      canvasPool,  // pass pool for canvas element reuse
      metrics,
    );
    container.appendChild(rendered.rowEl);
    container.classList.add("is-laid-out");
    rowInteractionCache[idx] = rendered.cache;
    // Re-apply active search highlights to the newly rendered row.
    reapplySearchHighlights(idx);
    reapplySelectionHighlights(idx);
    syncSelectedFeatureBoxes(rendered.rowEl);
    if (layout.options.restriction !== undefined) renderOpts.onRestrictionRowBuilt?.(rendered.rowEl);
    if (hoveredFeatureYamlIndex != null) {
      const hoverBands = computeHoverBandsForRow(idx, hoveredFeatureYamlIndex);
      if (hoverBands.length > 0) applyHoverBandsToRow(idx, hoverBands);
    }
    refreshSelectionTranslationTrackRow(idx);
    // Seed row height from the IO entry or let ResizeObserver measure after layout.
    recordRowHeight(idx, container, preMeasured);
  }

  /**
   * Virtualize row `idx`: replace full content with placeholder.
   * No-op if already virtualized or row is sticky.
   */
  function virtualizeRow(idx: number): void {
    if (!vrm.isMaterialized(idx)) return;
    const protectedRow = rowContainers[idx]?.querySelector<HTMLElement>(".molbio-seq-row");
    if (protectedRow && protectedSelectionRows.has(protectedRow)) return;
    vrm.virtualize(idx); // will be no-op if sticky
    if (vrm.isMaterialized(idx)) return; // still materialized → it was sticky
    const container = rowContainers[idx];
    if (!container) return;
    const cache = rowInteractionCache[idx];
    if (cache?.restrictTrackEl) {
      disposeRestrictionTrack(cache.restrictTrackEl);
      cache.restrictTrackEl = null;
    }
    if (cache?.restrictionMarks && cache.restrictionMarks.length > 0) {
      for (const mark of cache.restrictionMarks) restrictionCutIndex.remove(mark);
      cache.restrictionMarks.length = 0;
    }
    // Dispose row-owned drag listeners and canvas observers before detaching
    // the row.  The cache is the owner even when the canvas itself is pooled.
    cache?.dispose?.();
    rowInteractionCache[idx] = null;
    // harvest canvas element before clearing children so it can be
    // recycled by the next materializeRow call instead of being GC'd.
    if (effectiveRenderOpts.useCanvasRenderer && canvasPool.length < CANVAS_POOL_MAX) {
      const existingCanvas = container.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");
      if (existingCanvas) {
        existingCanvas.remove();   // detach from DOM but keep alive in pool
        canvasPool.push(existingCanvas);
      }
    }
    while (container.firstChild) container.removeChild(container.firstChild);
    container.appendChild(buildPlaceholder(idx));
    container.classList.remove("is-laid-out");
  }

  // ── Search highlight re-application state ───────────────────────────────
  // Keep only the range index for offscreen rows. A live row owns its
  // painted highlights for diffing; materialization reads the latest index.
  function applySearchHighlightsToRow(
    idx: number,
    highlights: RowSearchHighlight[],
    prevHighlights: RowSearchHighlight[] = [],
  ): void {
    const cache = rowInteractionCache[idx];
    if (!cache) return;

    cache.searchHighlights = highlights;
    if (cache.repaintRow) {
      const lo = selState.startOffset >= 0 ? Math.min(selState.startOffset, selState.endOffset) : -1;
      const hi = selState.startOffset >= 0 ? Math.max(selState.startOffset, selState.endOffset) : -1;
      cache.repaintRow({
        selLo: lo,
        selHi: hi,
        selTailLo: selState.wrapTail ? selState.wrapTail.lo : -1, 
        selTailHi: selState.wrapTail ? selState.wrapTail.hi : -1,
        searchHighlights: highlights,
        hoverBands: cache.hoverBands ?? [], // Preserve hover band
      });
      return;
    }

    const spanGroups = [cache.baseSpans, cache.complementSpans];
    for (const spans of spanGroups) {
      if (!spans) continue;
      for (const prev of prevHighlights) {
        for (let col = prev.startCol; col <= prev.endCol; col++) {
          const span = spans[col];
          if (!span) continue;
          span.classList.remove("molbio-seq-search-match", "molbio-seq-search-active");
        }
      }
      for (const highlight of highlights) {
        for (let col = highlight.startCol; col <= highlight.endCol; col++) {
          const span = spans[col];
          if (!span) continue;
          span.classList.add(highlight.active ? "molbio-seq-search-active" : "molbio-seq-search-match");
        }
      }
    }
  }

  /**
   * Re-apply stored search highlights to a materialized row.
   */
  function reapplySearchHighlights(idx: number): void {
    applySearchHighlightsToRow(idx, buildHighlightsForRowFromIndex(idx, indexedSearchActiveIndex));
  }

  /**
   * Apply feature-hover bands to a materialized canvas row.
   * Canvas-only — DOM-path rows have no `repaintRow`, so this is a graceful
   * no-op there (the workbench always uses the canvas renderer). Re-passes the
   * row's current selection + search state so a band repaint never wipes them.
   */
  function applyHoverBandsToRow(idx: number, bands: RowSearchHighlight[]): void {
    const cache = rowInteractionCache[idx];
    if (!cache) return;
    cache.hoverBands = bands;
    // Canvas path: repaint the row with the band layer, re-passing selection +
    // search so they survive the repaint.
    if (cache.repaintRow) {
      const lo = selState.startOffset >= 0 ? Math.min(selState.startOffset, selState.endOffset) : -1;
      const hi = selState.startOffset >= 0 ? Math.max(selState.startOffset, selState.endOffset) : -1;
      cache.repaintRow({
        selLo: lo,
        selHi: hi,
        selTailLo: selState.wrapTail ? selState.wrapTail.lo : -1, 
        selTailHi: selState.wrapTail ? selState.wrapTail.hi : -1,
        searchHighlights: cache.searchHighlights ?? [],
        hoverBands: bands,
      });
      return;
    }
    // DOM path (the default renderer — canvas is opt-in): toggle
    // .molbio-seq-hover-band on the base spans in each band's column range.
    // Mirrors the search DOM fallback — clear the row first, then mark the
    // hovered feature's columns on both strands so the band reads as a solid
    // block over the feature.
    const spanGroups = [cache.baseSpans, cache.complementSpans];
    for (const spans of spanGroups) {
      for (const span of spans) span.classList.remove("molbio-seq-hover-band");
      for (const band of bands) {
        for (let col = band.startCol; col <= band.endCol; col++) {
          spans[col]?.classList.add("molbio-seq-hover-band");
        }
      }
    }
  }

  /**
   * Re-apply current selection highlights to all base spans within `container`.
   */
  function reapplySelectionHighlights(idx: number): void {
    const spans = rowInteractionCache[idx]?.baseSpans ?? null;
    if (!spans) return;
    const lo = selState.startOffset < 0 ? -1 : Math.min(selState.startOffset, selState.endOffset);
    const hi = selState.startOffset < 0 ? -1 : Math.max(selState.startOffset, selState.endOffset);
    // re-materialization must restore BOTH segments of a wrap selection
    // (paint-order-independent → read the tail straight from selState).
    paintSelectionOnRow(idx, -1, -1, lo, hi, null, selState.wrapTail);
  }

  function syncSelectedFeatureBoxes(scope: ParentNode = root): void {
    const selectedIndex = selectedFeatureYamlIndex;
    scope
      .querySelectorAll<HTMLElement>(".molbio-seq-feature-box--track, .molbio-seq-feature-hotspot")
      .forEach((el) => {
        const selected = selectedIndex !== null && el.dataset.featureKey === String(selectedIndex);
        if (el.classList.contains("molbio-seq-feature-hotspot")) {
          el.classList.remove("is-selected");
          el.removeAttribute("aria-selected");
          if (selected) {
            el.dataset.featureSelected = "true";
          } else {
            delete el.dataset.featureSelected;
          }
          return;
        }
        el.classList.toggle("is-selected", selected);
        el.setAttribute("aria-selected", String(selected));
      });
  }

  /**
   * Expose a hook so the search bar can update stored highlight state. After
   * calling this, newly materialized rows pick up the latest highlights.
   */
  interface IndexedRowSearchHit extends Omit<RowSearchHighlight, "active"> {
    hitIndex: number;
  }
  let indexedSearchAllRanges: readonly SearchRange[] | null = null;
  let indexedSearchActiveIndex = -1;
  let indexedSearchByRow = new Map<number, IndexedRowSearchHit[]>();

  const collectSearchRangeRowIndices = (range: SearchRange | null | undefined, out: Set<number>): void => {
    if (!range || layout.totalBases <= 0) return;
    const boundedStart = Math.max(0, Math.min(layout.totalBases - 1, range.start));
    const boundedEnd = Math.max(0, Math.min(layout.totalBases - 1, range.end));
    if (boundedEnd < boundedStart) {
      collectSearchRangeRowIndices({ start: boundedStart, end: layout.totalBases - 1 }, out);
      collectSearchRangeRowIndices({ start: 0, end: boundedEnd }, out);
      return;
    }
    const startRowIdx = rowIndexForOffset(boundedStart);
    const endRowIdx = rowIndexForOffset(boundedEnd);
    if (startRowIdx < 0 || endRowIdx < 0) return;
    for (let i = startRowIdx; i <= endRowIdx; i++) out.add(i);
  };

  const buildHighlightsForRowFromIndex = (
    rowIdx: number,
    activeIndex: number,
  ): RowSearchHighlight[] => {
    const entries = indexedSearchByRow.get(rowIdx);
    if (!entries || entries.length === 0) return [];
    const inactive: RowSearchHighlight[] = [];
    const active: RowSearchHighlight[] = [];
    for (const entry of entries) {
      const { hitIndex, ...hit } = entry;
      const isActive = hitIndex === activeIndex;
      (isActive ? active : inactive).push({ ...hit, active: isActive });
    }
    return active.length > 0 ? [...inactive, ...active] : inactive;
  };

  const commitRowSearchHighlights = (rowIdx: number): void => {
    const cache = rowInteractionCache[rowIdx];
    if (!cache) return;
    const next = buildHighlightsForRowFromIndex(rowIdx, indexedSearchActiveIndex);
    if (!sameRowSearchHighlights(cache.searchHighlights, next)) {
      applySearchHighlightsToRow(rowIdx, next, cache.searchHighlights);
    }
  };

  root.addEventListener("molbio-search-highlights-changed", ((e: Event) => {
    const custom = e as CustomEvent<
      SearchHighlightPayload & { matchOffsets?: number[]; activeOffsets?: number[] }
    >;
    const detail = custom.detail ?? { matchRanges: [], activeRange: null };

    const nextIndex = new Map<number, IndexedRowSearchHit[]>();
    const addIndexedRange = (
      range: SearchRange, hitIndex: number, afterOrigin = false, beforeOrigin = false, whole?: SearchRange,
    ): void => {
      if (layout.totalBases <= 0) return;
      const boundedStart = Math.max(0, Math.min(layout.totalBases - 1, range.start));
      const boundedEnd = Math.max(0, Math.min(layout.totalBases - 1, range.end));
      const hit = whole ?? { start: boundedStart, end: boundedEnd };
      if (boundedEnd < boundedStart) {
        addIndexedRange({ start: boundedStart, end: layout.totalBases - 1 }, hitIndex, false, true, hit);
        addIndexedRange({ start: 0, end: boundedEnd }, hitIndex, true, false, hit);
        return;
      }
      const startRowIdx = rowIndexForOffset(boundedStart);
      const endRowIdx = rowIndexForOffset(boundedEnd);
      if (startRowIdx < 0 || endRowIdx < 0) return;
      for (let i = startRowIdx; i <= endRowIdx; i++) {
        const row = layout.rows[i];
        const rowStart = row.rangeOffset;
        let bucket = nextIndex.get(i);
        if (!bucket) {
          bucket = [];
          nextIndex.set(i, bucket);
        }
        const continuesBefore = afterOrigin || boundedStart < rowStart;
        const continuesAfter = beforeOrigin || boundedEnd > rowStart + row.bases.length - 1;
        bucket.push({
          startCol: Math.max(0, boundedStart - rowStart),
          endCol: Math.min(row.bases.length - 1, boundedEnd - rowStart),
          hitIndex,
          continuesBefore,
          continuesAfter,
          ...(continuesBefore || continuesAfter ? { hitStart: hit.start, hitEnd: hit.end } : {}),
        });
      }
    };

    if (Array.isArray(detail.allRanges)) {
      const allRanges = detail.allRanges;
      const nextActiveIndex = typeof detail.activeIndex === "number" ? detail.activeIndex : -1;
      if (allRanges === indexedSearchAllRanges) {
        if (nextActiveIndex === indexedSearchActiveIndex) return;
        const touchedRows = new Set<number>();
        if (indexedSearchActiveIndex >= 0 && indexedSearchActiveIndex < allRanges.length) {
          collectSearchRangeRowIndices(allRanges[indexedSearchActiveIndex], touchedRows);
        }
        if (nextActiveIndex >= 0 && nextActiveIndex < allRanges.length) {
          collectSearchRangeRowIndices(allRanges[nextActiveIndex], touchedRows);
        }
        indexedSearchActiveIndex = nextActiveIndex;
        for (const rowIdx of touchedRows) {
          commitRowSearchHighlights(rowIdx);
        }
        return;
      }
      for (let hitIndex = 0; hitIndex < allRanges.length; hitIndex++) {
        addIndexedRange(allRanges[hitIndex], hitIndex);
      }

      indexedSearchAllRanges = allRanges;
      indexedSearchActiveIndex = nextActiveIndex;
    } else {
      const matchRanges = Array.isArray(detail.matchRanges)
        ? detail.matchRanges
        : offsetsToRanges(detail.matchOffsets ?? []);
      const activeRange = detail.activeRange
        ?? offsetsToRanges(detail.activeOffsets ?? [])[0]
        ?? null;
      indexedSearchAllRanges = null;
      indexedSearchActiveIndex = matchRanges.length;
      matchRanges.forEach((range, index) => addIndexedRange(range, index));
      if (activeRange) addIndexedRange(activeRange, indexedSearchActiveIndex);
    }
    indexedSearchByRow = nextIndex;
    vrm.forEachMaterialized(commitRowSearchHighlights);
  }) as EventListener);

  /**
   * Feature-hover band channel. The workbench view dispatches
   * `molbio-feature-hover-changed` (detail.yamlIndex | null) whenever the hovered
   * feature changes. We compute that feature's per-row base bands from the
   * pre-segmented layout (FeatureSegment.rowStartCol/rowEndCol are already
   * origin-wrap-safe — one segment per row) and repaint only the rows whose band
   * actually changed (diffing like search), so a calm hover never repaints the
   * whole view. Materialized rows repaint immediately; off-screen rows pick the
   * band up via reapplyHoverBands on re-materialize.
   */
  root.addEventListener("molbio-feature-hover-changed", ((e: Event) => {
    const custom = e as CustomEvent<{ yamlIndex: number | null }>;
    const yamlIndex = custom.detail?.yamlIndex ?? null;
    if (yamlIndex === hoveredFeatureYamlIndex) return;
    hoveredFeatureYamlIndex = yamlIndex;
    vrm.forEachMaterialized((i) => {
      const prevBands = rowInteractionCache[i]?.hoverBands ?? EMPTY_HOVER_BANDS;
      const nextBands = computeHoverBandsForRow(i, yamlIndex);
      if (sameRowSearchHighlights(prevBands, nextBands)) return;
      applyHoverBandsToRow(i, nextBands);
    });
  }) as EventListener);

  // ── Mini-map ─────────────────────────────────────────────────────────────
  // Shared set updated by the IntersectionObserver below; read by buildMiniMap.
  const visibleRowIndices = new Set<number>();

  if (renderOpts.miniMapScrollContainer) {
    const miniMap = buildMiniMap(layout, {
      scrollContainer: renderOpts.miniMapScrollContainer,
      totalBases: layout.totalBases,
      visibleRowIndices,
      onJump: (offset) => {
        // Find the row containing this offset and scroll it into view.
        if (_forceMaterialize && _rowIndexForOffset) {
          const rowIdx = _rowIndexForOffset(offset);
          if (rowIdx >= 0) {
            _forceMaterialize(rowIdx);
            revealOffsetFromCaches(rowIdx);
          }
        }
      },
    });
    root.appendChild(miniMap);
    minimapEl = miniMap;
    // reflect any already-active selection (e.g. restored across a rerender)
    // onto the freshly built marker, since the minimap's selection state resets
    // to null on each rebuild.
    if (selState.startOffset >= 0) {
      miniMap.dispatchEvent(new CustomEvent("molbio-minimap-selection", {
        detail: {
          lo: Math.min(selState.startOffset, selState.endOffset),
          hi: Math.max(selState.startOffset, selState.endOffset),
        },
      }));
    }
  }

  // ── Build all row containers ──────────────────────────────────

  // Number of rows to pre-fill with full content on first paint. Large
  // plasmid note switches only need the visible rows to become interactive;
  // the rest are already represented by stable placeholders and hydrate via
  // IntersectionObserver as the user scrolls.
  const initialRows = initialMaterializedRowCount(
    layout.rows.length,
    layout.plasmid.length,
  );
  const initialMaterializedRows = new Set<number>();
  let initialRowsReleased = false;

  for (let rowIdx = 0; rowIdx < layout.rows.length; rowIdx++) {
    const container = document.createElement("div");
    container.className = "molbio-seq-row-container";
    // These nodes are new and most stay placeholders. Write the same data
    // attributes directly rather than materializing a DOMStringMap per row.
    const { rangeOffset, bases } = layout.rows[rowIdx];
    container.setAttribute("data-row-idx", String(rowIdx));
    container.setAttribute("data-sequence-label", `Sequence row ${rangeOffset + 1}..${rangeOffset + bases.length}`);
    container.setAttribute("data-row-range-start", String(rangeOffset));
    container.setAttribute("data-row-bases-count", String(bases.length));
    rowContainers.push(container);

    if (rowIdx < initialRows) {
      // Immediately materialize the initial visible rows.
      initialMaterializedRows.add(rowIdx);
      vrm.setSticky(rowIdx);
      const rendered = renderRow(
        layout.rows[rowIdx],
        layout,
        selState,
        applySelection,
        clearSelection,
        clearSelectionFromUserGesture,
        isFeatureDrivenSelectionActive,
        rowIdx === 0,
        effectiveRenderOpts,
        {
          root,
          layout,
          forceMaterialize,
          clearSticky: () => vrm.clearSticky(),
          protectSelectionRow,
          releaseSelectionRow,
          collectDragMetrics,
          canvasObservers: canvasObserverHub,
          seqContainer: sequenceScrollEl,
          restrictionCutIndex,
          clickScrollRestorer,
        },
        canvasPool,  // pass pool (empty on first render; populated by virtualizeRow later)
        metrics,
      );
      container.appendChild(rendered.rowEl);
      container.classList.add("is-laid-out");
      rowInteractionCache[rowIdx] = rendered.cache;
      if (layout.options.restriction !== undefined) renderOpts.onRestrictionRowBuilt?.(rendered.rowEl);
      refreshSelectionTranslationTrackRow(rowIdx);
      // Kick off per-row height measurement for each initially-materialized row.
      recordRowHeight(rowIdx, container);
    } else {
      // Placeholder: height will be filled in once rows start being measured.
      container.appendChild(buildPlaceholder(rowIdx));
    }
    root.appendChild(container);
  }

  // Only now that the rows are in: moving the focus lays the page out, and a pane
  // still without rows would be scrolled back to base 1.
  if (sharedActionPanelState?.restoreFocusToTrackSelect) {
    sharedActionPanelState.restoreFocusToTrackSelect = false;
    const ownerDoc = actionBar.ownerDocument;
    const active = ownerDoc.activeElement;
    if (
      !actionBarNodes.translationSheet.hidden
      && !actionBarNodes.translationTrackWrap.hidden
      && (!active || active === ownerDoc.body || active === ownerDoc.documentElement || actionBar.contains(active))
    ) {
      actionBarNodes.translationTrackSelect.focus({ preventScroll: true });
    }
  }

  if (selState.startOffset >= 0 && selState.endOffset >= 0) {
    scheduleSelectionPaint(true);
  }

  // ── IntersectionObserver ──────────────────────────────────────

  // Rows currently inside the expanded observer buffer stay materialized even
  // when outside the immediate viewport or when selection pins are released.
  const intersectingRowIndices = new Set<number>();
  const ROW_IO_ROOT_MARGIN_PX = 2000;
  const rowObserverRoot = sequenceScrollEl.classList.contains("molbio-seq-container")
    ? sequenceScrollEl
    : null;

  const observer = new IntersectionObserver(
    (entries) => {
      if (!initialRowsReleased && entries.some((entry) => entry.isIntersecting)) {
        initialRowsReleased = true;
        for (const idx of initialMaterializedRows) {
          vrm.unsetSticky(idx);
        }
      }
      let materializedAny = false;
      for (const entry of entries) {
        const container = entry.target as HTMLDivElement;
        const idx = parseInt(container.dataset.rowIdx ?? "", 10);
        if (isNaN(idx)) continue;
        if (entry.isIntersecting) {
          intersectingRowIndices.add(idx);
          if (entry.rootBounds && entry.rootBounds.height > 0) {
            // Chromium includes rootMargin in rootBounds; shrink back to the
            // unexpanded scrollport so visibleRowIndices reflects the real viewport.
            const expanded = entry.rootBounds.height > ROW_IO_ROOT_MARGIN_PX * 2;
            const viewportTop = expanded
              ? entry.rootBounds.top + ROW_IO_ROOT_MARGIN_PX
              : entry.rootBounds.top;
            const viewportBottom = expanded
              ? entry.rootBounds.bottom - ROW_IO_ROOT_MARGIN_PX
              : entry.rootBounds.bottom;
            const rect = entry.boundingClientRect;
            if (rect.bottom > viewportTop && rect.top < viewportBottom) {
              visibleRowIndices.add(idx);
            } else {
              visibleRowIndices.delete(idx);
            }
          } else {
            visibleRowIndices.add(idx);
          }
          if (!vrm.isMaterialized(idx)) {
            materializeRow(idx, entry.boundingClientRect);
            materializedAny = true;
          }
        } else {
          // Ignore leave notifications caused by a hidden or collapsed tab.
          if (entry.rootBounds && (entry.rootBounds.width <= 0 || entry.rootBounds.height <= 0)) {
            continue;
          }
          intersectingRowIndices.delete(idx);
          visibleRowIndices.delete(idx);
          virtualizeRow(idx);
        }
      }
      if (materializedAny && pendingCanvasPaints.size > 0) {
        flushCanvasPaints();
      }
    },
    {
      root: rowObserverRoot,
      threshold: 0,
      rootMargin: `${ROW_IO_ROOT_MARGIN_PX}px 0px`,
    },
  );

  // Observe all containers except the initial batch (they are already full).
  // Observe the initial batch too so de-virtualization fires when they leave.
  for (const container of rowContainers) {
    observer.observe(container);
  }

  let visibleFallbackRaf = 0;
  let visibleFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  function materializeRowsNearScrollport(): void {
    if (renderDisposed) return;
    // Cold-start layout thrash: the scrollport shadows replace live
    // `clientHeight || getBoundingClientRect().height` and `scrollTop` reads.
    // If ResizeObserver has not supplied the scrollport
    // height yet, wait for it rather than forcing layout after row writes.
    const viewportHeight = scrollportViewportHeightKnown;
    if (viewportHeight === null) return;
    const scrollTop = scrollportScrollTopKnown;
    // Repeat passes with identical inputs cannot change the visible set, so
    // return before touching the row caches or rescheduling the SR summary.
    const materializedCount = vrm.materializedCount;
    if (
      scrollTop === lastScrollportPassScrollTop
      && viewportHeight === lastScrollportPassViewportHeight
      && rowContainers.length === lastScrollportPassRowCount
      && materializedCount === lastScrollportPassMaterialized
    ) {
      return;
    }
    const margin = 600;
    const fallbackHeight = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
    const minTop = scrollTop - margin;
    const maxBottom = scrollTop + viewportHeight + margin;
    const rowCount = rowContainers.length;
    const effectiveMaxHeight = Math.max(maxCachedRowHeight, fallbackHeight);
    const searchTopThreshold = minTop - effectiveMaxHeight;
    let startIdx = 0;
    if (searchTopThreshold > 0 && rowCount > 0) {
      let lo = 0;
      let hi = rowCount;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midTop = rowTopCache[mid] ?? mid * fallbackHeight;
        if (midTop < searchTopThreshold) lo = mid + 1;
        else hi = mid;
      }
      startIdx = lo;
    }
    const viewportTop = scrollTop;
    const viewportBottom = scrollTop + viewportHeight;
    let materializedAny = false;
    const nextVisible: number[] = [];
    for (let idx = startIdx; idx < rowCount; idx++) {
      const top = rowTopCache[idx] ?? idx * fallbackHeight;
      if (top > maxBottom) break;
      const height = rowHeightCache[idx] || fallbackHeight;
      if (top + height < minTop) continue;
      if (top + height > viewportTop && top < viewportBottom) {
        nextVisible.push(idx);
      }
      if (!vrm.isMaterialized(idx)) {
        materializeRow(idx);
        materializedAny = true;
      }
    }
    if (nextVisible.length > 0) {
      visibleRowIndices.clear();
      for (const idx of nextVisible) visibleRowIndices.add(idx);
    }
    if (materializedAny && pendingCanvasPaints.size > 0) {
      flushCanvasPaints();
    }
    scheduleScrollSRUpdate();
    lastScrollportPassScrollTop = scrollTop;
    lastScrollportPassViewportHeight = viewportHeight;
    lastScrollportPassRowCount = rowCount;
    lastScrollportPassMaterialized = vrm.materializedCount;
  }

  // Cold-start guard: when Obsidian activates a previously
  // hidden workbench leaf, IntersectionObserver can leave every row as a blank
  // placeholder until the user scrolls. A couple of cheap scrollport-based
  // passes ensure the first visible rows are real data, not empty gutters.
  visibleFallbackRaf = queueRendererRaf(() => {
    visibleFallbackRaf = 0;
    if (renderDisposed) return;
    materializeRowsNearScrollport();
    visibleFallbackRaf = queueRendererRaf(() => {
      visibleFallbackRaf = 0;
      if (renderDisposed) return;
      materializeRowsNearScrollport();
    });
  });
  visibleFallbackTimer = queueRendererTimeout(() => {
    visibleFallbackTimer = null;
    if (renderDisposed) return;
    materializeRowsNearScrollport();
  }, 250);
  /**
   * Materialize and paint the rows inside the scrollport before the next
   * frame paints so rebuilds do not flash blank placeholders. Returns true
   * when any row materialized (shifting rows below it) so the caller can
   * restore its anchor and ask again; when nothing remains to materialize,
   * paints canvases still awaiting a frame. Each pass reads layout once
   * before writing.
   */
  function materializeRowsInViewNow(): boolean {
    if (renderDisposed || rowContainers.length === 0) return false;
    const pane = sequenceScrollEl.getBoundingClientRect();
    if (pane.height <= 0) return false;
    // Rows stack in order: find the first one whose bottom is below the pane top.
    let lo = 0;
    let hi = rowContainers.length - 1;
    let first = rowContainers.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rowContainers[mid].getBoundingClientRect().bottom > pane.top) {
        first = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    const inView: number[] = [];
    for (let idx = first; idx < rowContainers.length; idx++) {
      if (rowContainers[idx].getBoundingClientRect().top >= pane.bottom) break;
      inView.push(idx);
    }
    const fresh = inView.filter((idx) => !vrm.isMaterialized(idx));
    if (fresh.length > 0) {
      for (const idx of fresh) {
        materializeRow(idx);
        visibleRowIndices.add(idx);
        // content-visibility keeps a new row at the placeholder height until
        // the next frame; lay it out at its real height now. virtualizeRow
        // gives the row back to content-visibility.
        rowContainers[idx].classList.add("is-laid-out");
        // The reader was already reading here, so the row does not fade in.
        rowInteractionCache[idx]?.rowEl.classList.toggle("is-settled", true);
      }
      scheduleScrollSRUpdate();
      return true;
    }
    const caches = inView.map((idx) => rowInteractionCache[idx]);
    const widths = caches.map((cache) => (cache?.paintNow ? contentBoxWidth(cache.baseLineEl) : 0));
    const paints = withCanvasPaintBatch(() => caches.map((cache, i) => cache?.paintNow?.(widths[i])));
    for (const paint of paints) paint?.allocate();
    for (const paint of paints) paint?.setFont();
    caches.forEach((cache) => cache?.rowEl.classList.toggle("is-settled", true));
    for (const paint of paints) paint?.size();
    for (const paint of paints) paint?.paint();
    return false;
  }
  const materializeVisibleRowsListener = (event: Event): void => {
    // `detail.now` asks for the rows in view before this frame paints, and
    // reports back whether any row changed.
    const detail = (event as CustomEvent<{ now?: boolean; changed?: boolean } | null>).detail;
    if (detail?.now) {
      if (materializeRowsInViewNow()) detail.changed = true;
      return;
    }
    materializeRowsNearScrollport();
  };
  root.addEventListener("molbio:materialize-visible-rows", materializeVisibleRowsListener);
  const readActiveTrackFlag = (track: string, fallback: boolean): boolean => {
    const raw = container.dataset.activeTracks;
    if (raw == null) return fallback;
    return raw.split(/\s+/).includes(track);
  };
  let lastTrackComplementVisible = readActiveTrackFlag("complement", layout.options.complement);
  let lastTrackGcVisible = readActiveTrackFlag("gc", layout.options.gc);

  function repaintMaterializedCanvasRows(filter?: (idx: number) => boolean): void {
    const lo = selState.startOffset >= 0
      ? Math.min(selState.startOffset, selState.endOffset)
      : -1;
    const hi = selState.startOffset >= 0
      ? Math.max(selState.startOffset, selState.endOffset)
      : -1;
    const complementVisible = readActiveTrackFlag("complement", layout.options.complement);
    vrm.forEachMaterialized((idx) => {
      if (filter && !filter(idx)) return;
      const cache = rowInteractionCache[idx];
      if (!cache?.repaintRow) return;
      cache.repaintRow({
        selLo: lo,
        selHi: hi,
        selTailLo: selState.wrapTail ? selState.wrapTail.lo : -1,
        selTailHi: selState.wrapTail ? selState.wrapTail.hi : -1,
        searchHighlights: cache.searchHighlights ?? [],
        hoverBands: cache.hoverBands ?? [],
        complementVisible,
      });
    });
  }

  let zoomOffscreenRepaintRaf = 0;
  const sequenceZoomListener = (event: Event): void => {
    const ratio = (event as CustomEvent<{ ratio: number }>).detail?.ratio;
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    const previousPlaceholderHeight = Number.parseFloat(
      root.style.getPropertyValue("--molbio-seq-row-placeholder-height"),
    ) || PLACEHOLDER_SEED_PX;
    // Manual wrap keeps the same row count, so zoom normally leaves the old
    // measured heights on virtual placeholders. Scale those immediately, then
    // replace estimates with measurements from the materialized rows.
    for (let idx = 0; idx < rowHeightCache.length; idx++) {
      if (rowHeightCache[idx] > 0) rowHeightCache[idx] *= ratio;
      if (baseLaneOffsetTopCache[idx] > 0) baseLaneOffsetTopCache[idx] *= ratio;
      if (baseLaneHeightCache[idx] > 0) baseLaneHeightCache[idx] *= ratio;
      const placeholder = rowContainers[idx]?.querySelector<HTMLElement>(".molbio-seq-row-placeholder");
      if (placeholder?.style.minHeight) placeholder.style.minHeight = `${rowHeightCache[idx]}px`;
    }
    rebuildRowPositionCache();
    root.style.setProperty(
      "--molbio-seq-row-placeholder-height",
      `${medianRowHeight(rowHeightCache) || previousPlaceholderHeight * ratio}px`,
    );
    vrm.forEachMaterialized((idx) => {
      const row = rowContainers[idx];
      if (row) recordRowHeight(idx, row);
    });
    // Schedule offscreen materialized canvas rows to repaint at the new zoom
    // pitch so scrolling into them never reveals stale font size or height.
    if (effectiveRenderOpts.useCanvasRenderer) {
      if (zoomOffscreenRepaintRaf !== 0) {
        cancelOverlayAnimationFrame(zoomOffscreenRepaintRaf);
        zoomOffscreenRepaintRaf = 0;
      }
      zoomOffscreenRepaintRaf = queueRendererRaf(() => {
        zoomOffscreenRepaintRaf = 0;
        if (renderDisposed) return;
        repaintMaterializedCanvasRows((idx) => !visibleRowIndices.has(idx));
      });
    }
  };
  container.addEventListener("molbio:sequence-zoom", sequenceZoomListener);

  let disposeDprListener: (() => void) | null = null;
  const subscribeDprChange = (): void => {
    disposeDprListener?.();
    disposeDprListener = null;
    if (
      renderDisposed
      || !effectiveRenderOpts.useCanvasRenderer
      || typeof window === "undefined"
      || typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    } catch {
      return;
    }
    if (!mql || typeof mql.addEventListener !== "function") return;
    const onDprChange = (): void => {
      if (renderDisposed) return;
      subscribeDprChange();
      repaintMaterializedCanvasRows();
    };
    mql.addEventListener("change", onDprChange, { once: true });
    disposeDprListener = () => {
      mql?.removeEventListener("change", onDprChange);
    };
  };
  subscribeDprChange();

  // Scrollport geometry shadows (they avoid cold-start layout thrash): reading
  // scrollTop inside a scroll handler is free (layout is clean when scroll
  // events dispatch), and the ResizeObserver callback runs after layout so
  // entry.contentRect.height is free too — arriving exactly when the element
  // first gets a size, including the hidden-leaf-activation case above. The
  // observer's initial notification triggers one materialize pass itself.
  const syncScrollportScrollTop = (): void => {
    scrollportScrollTopKnown = Math.max(0, sequenceScrollEl.scrollTop);
    pendingRevealScrollTop = null;
    materializeRowsNearScrollport();
  };
  sequenceScrollEl.addEventListener("scroll", syncScrollportScrollTop, { passive: true });
  onScrollportMaterialize = materializeRowsNearScrollport;
  let scrollportResizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    const entryBlockHeight = (entry: ResizeObserverEntry): number => {
      const box: unknown = entry.borderBoxSize;
      const first = Array.isArray(box)
        ? (box as readonly ResizeObserverSize[])[0]
        : (box as ResizeObserverSize | undefined);
      const block = first?.blockSize;
      return typeof block === "number" && Number.isFinite(block) && block > 0 ? block : entry.contentRect.height;
    };
    const observeBox = (ro: ResizeObserver, el: Element): void => {
      try { ro.observe(el, { box: "border-box" }); } catch { ro.observe(el); }
    };
    scrollportResizeObserver = new ResizeObserver((entries) => {
      if (renderDisposed) return;
      let scrollportResized = false;
      let sheetResized = false;
      let maxHeightChanged = false;
      for (const entry of entries) {
        if (entry.target === sequenceScrollEl) {
          const height = entryBlockHeight(entry);
          if (!Number.isFinite(height) || height <= 0) continue;
          if (scrollportViewportHeightKnown !== null && Math.abs(height - scrollportViewportHeightKnown) < 0.5) continue;
          scrollportViewportHeightKnown = height;
          scrollportScrollTopKnown = Math.max(0, sequenceScrollEl.scrollTop);
          scrollportResized = true;
          if (usesFloatingSheet) {
            const nextMaxHeight = Math.min(260, Math.max(96, Math.floor(height * 0.52)));
            if (nextMaxHeight !== pendingSheetMaxHeightPx) {
              pendingSheetMaxHeightPx = nextMaxHeight;
              maxHeightChanged = true;
            }
          }
        } else if (usesFloatingSheet && floatingSheets.includes(entry.target as HTMLElement)) {
          const sheet = entry.target as HTMLElement;
          const nextHeight = isFloatingSheetOpen(sheet) ? Math.ceil(Math.max(0, entryBlockHeight(entry))) : 0;
          if ((floatingSheetHeights.get(sheet) ?? 0) !== nextHeight) {
            floatingSheetHeights.set(sheet, nextHeight);
            sheetResized = true;
          }
        }
      }
      if (scrollportResized) {
        pendingScrollportMaterialize = true;
        if (usesFloatingSheet) pendingSheetScrollportResized = true;
        scheduleFloatingSheetLayout();
      } else if (usesFloatingSheet && (maxHeightChanged || sheetResized || pendingSheetSelectionCheck)) {
        scheduleFloatingSheetLayout();
      }
    });
    observeBox(scrollportResizeObserver, sequenceScrollEl);
    for (const sheet of floatingSheets) observeBox(scrollportResizeObserver, sheet);
  }

  // ── Scroll-debounced sr-region summary populator ────────────────────────
  // 300 ms after the last visibility change, build a plain-text summary of
  // the visible rows and push it to the aria-live region. Truncated to
  // ~200 chars so screen readers don't flood the user with detail.
  let _srScrollDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  function populateSRSummary(): void {
    if (renderDisposed) return;
    if (visibleRowIndices.size === 0) return;

    const sortedVisible = Array.from(visibleRowIndices).sort((a, b) => a - b);
    const firstRowIdx = sortedVisible[0];
    const lastRowIdx = sortedVisible[sortedVisible.length - 1];
    const firstRow = layout.rows[firstRowIdx];
    const lastRow = layout.rows[lastRowIdx];
    if (!firstRow || !lastRow) return;

    const firstOffset = firstRow.rangeOffset;
    const lastOffset = lastRow.rangeOffset + lastRow.bases.length - 1;
    const firstAbs = rangeOffsetToAbsolutePosition(
      firstOffset,
      layout.rangeStart,
      layout.plasmid.length,
      isWrappingRange,
    );
    const lastAbs = rangeOffsetToAbsolutePosition(
      lastOffset,
      layout.rangeStart,
      layout.plasmid.length,
      isWrappingRange,
    );
    const visibleWrapsOrigin = isWrappingRange && firstAbs > lastAbs;
    const visibleSegments = visibleWrapsOrigin
      ? splitCircularInclusiveRange(firstAbs, lastAbs, layout.plasmid.length)
      : [{ start: firstAbs, end: lastAbs }];

    // Collect features whose range overlaps the visible window (1-based abs coords).
    const features = layout.plasmid.features ?? [];
    const visibleFeatures = features.filter((feature) => {
      const featureSegments = layout.plasmid.topology === "circular"
        ? splitCircularInclusiveRange(feature.start, feature.end, layout.plasmid.length)
        : [{ start: feature.start, end: feature.end }];
      return inclusivePositionSegmentsOverlap(featureSegments, visibleSegments);
    });

    let text = visibleWrapsOrigin
      ? `Positions ${firstAbs}–${layout.plasmid.length} and 1–${lastAbs} (spans origin).`
      : `Positions ${firstAbs}–${lastAbs}.`;

    if (visibleFeatures.length > 0) {
      const maxFeatureList = 5;
      const listed = visibleFeatures.slice(0, maxFeatureList);
      const featureSummary = listed
        .map((f) => `${f.name} ${f.start}–${f.end}`)
        .join(", ");
      text += ` ${visibleFeatures.length} feature${visibleFeatures.length === 1 ? "" : "s"}: ${featureSummary}`;
      if (visibleFeatures.length > maxFeatureList) {
        text += ` (+${visibleFeatures.length - maxFeatureList} more)`;
      }
      text += ".";
    }

    if (selState.startOffset >= 0 && selState.endOffset >= 0) {
      const snap = getSelectionSnapshot(false);
      if (snap) {
        if (snap.wrapsOrigin) {
          text += ` Selection: ${snap.absStart}–${layout.plasmid.length} and 1–${snap.absEnd} (${snap.count} bp, spans origin).`;
        } else {
          text += ` Selection: ${snap.absStart}–${snap.absEnd} (${snap.count} bp).`;
        }
      }
    }

    // Truncate to ~200 chars to avoid overwhelming announcements.
    if (text.length > 200) {
      text = truncateName(text, 198);
    }

    announceToSR(text);
  }

  function scheduleScrollSRUpdate(): void {
    if (renderDisposed) return;
    if (_srScrollDebounceTimer !== null) {
      cancelRendererTimeout(_srScrollDebounceTimer);
    }
    _srScrollDebounceTimer = queueRendererTimeout(() => {
      _srScrollDebounceTimer = null;
      populateSRSummary();
    }, 300);
  }

  const clearRestrictionHoverDecorations = (): void => {
    if (!activeRestrictionHoverRoots.has(root)) return;
    activeRestrictionHoverRoots.delete(root);
    restrictionCutIndex.clearActiveHover();
  };

  // Hook into the IntersectionObserver so every visibility change reschedules.
  // We override the observer with a wrapper that also calls the scheduler.
  // Since the observer is already defined above, we add a separate scroll
  // listener on the sequenceScrollEl which is the most reliable scroll target.
  sequenceScrollEl.addEventListener("scroll", scheduleScrollSRUpdate, { passive: true });
  sequenceScrollEl.addEventListener("scroll", clearRestrictionHoverDecorations, { passive: true });

  // Fire once on first paint so screen readers get an initial summary.
  queueRendererTimeout(populateSRSummary, 400);

  // ── Helper: ensure a row is materialized (used by keyboard nav + jump) ──
  /**
   * Force row `idx` to materialize immediately (bypassing intersection state),
   * then pin it sticky so the observer won't virtualize it again until
   * explicitly cleared.
   *
   * ORDER MATTERS — materializeRow() MUST run before setSticky(). setSticky()
   * adds the row to the manager's *materialized* set as well as the sticky set
   * (so the initial paint loop, which renders rows directly without calling
   * materializeRow, still tracks them). If setSticky() ran first, the
   * `if (vrm.isMaterialized(idx)) return` guard at the top of materializeRow()
   * would bail before swapping the placeholder DOM for real content — leaving a
   * permanent blank grey placeholder row exactly where a revealed feature/offset
   * lands (the map→linear reveal path). Materialize first (the DOM swap runs
   * while the row is still un-materialized), then pin sticky.
   */
  function forceMaterialize(idx: number): void {
    materializeRow(idx);
    vrm.setSticky(idx);
  }

  // Reveal/nav pins are TRANSIENT. Drag pins many rows via vHooks.forceMaterialize
  // and clears them all on pointer-up (clearSticky) — a bounded gesture. But the
  // feature-reveal / jump-to-offset / minimap / keyboard-nav paths have no
  // natural release event, so a persistent setSticky there would pin every
  // revealed or arrow-key-crossed row FOREVER: the materialized set grows
  // monotonically and the IntersectionObserver can never reclaim rows (a
  // perf/memory leak on large plasmids, worst when holding an arrow key). We keep
  // only the MOST RECENT reveal pinned: release the prior reveal pin, then
  // materialize + pin the new row so it still survives its scroll-to animation.
  // Once a newer reveal (or a drag's clearSticky) supersedes it, the IO resumes
  // normal virtualization of the abandoned row. (clearSticky may drop a tracked
  // pin out from under this set; the stale index only yields a harmless no-op
  // unsetSticky on the next reveal.)
  const revealPins = new Set<number>();
  function forceMaterializeReveal(idx: number): void {
    for (const prev of revealPins) {
      if (prev !== idx) vrm.unsetSticky(prev);
    }
    revealPins.clear();
    forceMaterialize(idx);
    revealPins.add(idx);
  }
  _forceMaterialize = forceMaterializeReveal;
  const selectionPins = new Set<number>();

  function releaseSelectionPins(): void {
    const released = Array.from(selectionPins);
    selectionPins.clear();
    for (const idx of released) {
      vrm.unsetSticky(idx);
    }
    for (const idx of released) {
      if (!visibleRowIndices.has(idx) && !intersectingRowIndices.has(idx)) {
        virtualizeRow(idx);
      }
    }
  }

  /**
   * Find the row index that contains a given rangeOffset.
   */
  function rowIndexForOffset(off: number): number {
    // Wrapped rows have a common stride except for the last one. Check the
    // candidate before falling back for irregular layouts.
    const guess = Math.floor(off / layout.rows[0]?.bases.length);
    const candidate = layout.rows[guess];
    if (candidate && off >= candidate.rangeOffset && off < candidate.rangeOffset + candidate.bases.length) return guess;
    let lo = 0;
    let hi = layout.rows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const row = layout.rows[mid];
      if (off < row.rangeOffset) {
        hi = mid - 1;
      } else if (off >= row.rangeOffset + row.bases.length) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return -1;
  }
  _rowIndexForOffset = rowIndexForOffset;

  function materializeProgrammaticSelectionRows(
    start: number,
    end: number,
    wrapTail: { lo: number; hi: number } | null = null,
  ): void {
    releaseSelectionPins();
    const segments: Array<{ lo: number; hi: number }> = [
      { lo: Math.min(start, end), hi: Math.max(start, end) },
    ];
    if (wrapTail) segments.push({ lo: Math.min(wrapTail.lo, wrapTail.hi), hi: Math.max(wrapTail.lo, wrapTail.hi) });
    let pinned = 0;
    for (const segment of segments) {
      if (pinned >= PROGRAMMATIC_SELECTION_ROW_PIN_LIMIT) break;
      const startRow = rowIndexForOffset(Math.max(0, Math.min(layout.totalBases - 1, segment.lo)));
      const endRow = rowIndexForOffset(Math.max(0, Math.min(layout.totalBases - 1, segment.hi)));
      if (startRow < 0 || endRow < 0) continue;
      for (let rowIdx = Math.min(startRow, endRow); rowIdx <= Math.max(startRow, endRow); rowIdx++) {
        if (pinned >= PROGRAMMATIC_SELECTION_ROW_PIN_LIMIT) break;
        forceMaterialize(rowIdx);
        selectionPins.add(rowIdx);
        pinned++;
      }
    }
  }

  if (selState.startOffset >= 0 && selState.endOffset >= 0) {
    materializeProgrammaticSelectionRows(selState.startOffset, selState.endOffset, selState.wrapTail);
    scheduleSelectionPaint(true);
  }

  /** Center a row using cached or estimated metrics, without DOM geometry reads. */
  function revealOffsetFromCaches(rowIdx: number): boolean {
    if (rowIdx < 0 || rowIdx >= layout.rows.length) return false;
    const fallbackHeight = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
    const rowHeight = rowHeightCache[rowIdx] > 0 ? rowHeightCache[rowIdx] : fallbackHeight;
    const rowTop = rowTopCache[rowIdx] ?? rowIdx * fallbackHeight;
    if (!Number.isFinite(rowTop) || !Number.isFinite(rowHeight) || rowHeight <= 0) return false;
    // ResizeObserver supplies the real scrollport size after activation. A
    // viewport estimate keeps keyboard/jump reveals usable before that first
    // notification without asking the browser to synchronously resolve layout.
    const viewportHeight = Math.max(
      48,
      (scrollportViewportHeightKnown
        ?? Math.max(240, Math.min(720, (window.innerHeight || 800) * 0.55))) - openSheetInsetPx,
    );
    const laneHeight = baseLaneHeightCache[rowIdx] > 0 ? baseLaneHeightCache[rowIdx] : rowHeight;
    const laneOffsetTop = baseLaneHeightCache[rowIdx] > 0 ? baseLaneOffsetTopCache[rowIdx] : 0;
    const laneCenter = rowTop + laneOffsetTop + laneHeight / 2;
    const target = Math.max(0, laneCenter - viewportHeight / 2);
    // Idempotent: a repeat reveal to the same position (the view mirrors the
    // pane's own feature reveal with a molbio-scroll-to-offset) should not
    // write scrollTop again. Compare against this task's write or the last
    // scroll-event value; neither requires a geometry getter.
    const current = pendingRevealScrollTop ?? scrollportScrollTopKnown;
    if (Math.abs(current - target) < 0.5) return true;
    pendingRevealScrollTop = target;
    sequenceScrollEl.scrollTop = target;
    return true;
  }

  // A newer reveal, or the reader's own wheel, pointer or key, ends the
  // previous reveal's settling. Capture phase, so a gesture that starts a new
  // reveal stops the old one first.
  let revealSettleToken = 0;
  const stopRevealSettle = (): void => {
    revealSettleToken++;
    if (sheetRevealRaf !== 0) {
      cancelOverlayAnimationFrame(sheetRevealRaf);
      sheetRevealRaf = 0;
    }
  };
  const revealSettleStopEvents = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
  for (const type of revealSettleStopEvents) {
    sequenceScrollEl.addEventListener(type, stopRevealSettle, { capture: true, passive: true });
  }

  function revealOffset(offset: number): void {
    clickScrollRestorer.cancel();
    const rowIdx = _rowIndexForOffset ? _rowIndexForOffset(offset) : -1;
    if (rowIdx < 0) return;
    if (_forceMaterialize) _forceMaterialize(rowIdx);
    revealOffsetFromCaches(rowIdx);
    if (pendingRevealScrollTop !== null) {
      scrollportScrollTopKnown = Math.max(0, pendingRevealScrollTop);
    }
    materializeRowsNearScrollport();
    if (pendingCanvasPaints.size > 0) {
      flushCanvasPaints();
    }
    // Cached placeholder heights can drift on feature-rich rows while nearby
    // rows materialize over several frames after a jump. Re-correct against
    // the actual row on each settling frame so it stays in view with a margin.
    const token = ++revealSettleToken;
    const settleUntil = performance.now() + REVEAL_SETTLE_MS;
    const settle = (): void => {
      if (renderDisposed || token !== revealSettleToken) return;
      const rowEl = rowContainers[rowIdx]?.querySelector<HTMLElement>(".molbio-seq-row");
      const rowRect = rowEl?.getBoundingClientRect();
      const paneRect = sequenceScrollEl.getBoundingClientRect();
      if (rowRect?.height && paneRect.height) {
        const effHeight = Math.max(1, paneRect.height - openSheetInsetPx);
        const effBottom = paneRect.top + effHeight;
        const rowCenter = rowRect.top + rowRect.height / 2;
        const paneCenter = paneRect.top + effHeight / 2;
        const margin = Math.min(REVEAL_EDGE_MARGIN_PX, effHeight / 6);
        const clipped = rowRect.height <= effHeight - 2 * margin
          && (rowRect.top < paneRect.top + margin || rowRect.bottom > effBottom - margin);
        if (clipped
          || rowCenter < paneRect.top + effHeight / 3
          || rowCenter > effBottom - effHeight / 3) {
          sequenceScrollEl.scrollTop += rowCenter - paneCenter;
        }
      }
      if (performance.now() < settleUntil) requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
  }

  const minimalEdgeScrollRect = (targetRect: DOMRect, paneRect: DOMRect): boolean => {
    if (targetRect.height <= 0 || paneRect.height <= 0) return false;
    const effHeight = Math.max(1, paneRect.height - openSheetInsetPx);
    const effBottom = paneRect.top + effHeight;
    if (targetRect.top >= paneRect.top && targetRect.bottom <= effBottom) return true;
    const margin = Math.min(16, Math.max(0, (effHeight - targetRect.height) / 2));
    let delta = 0;
    if (targetRect.top < paneRect.top) {
      delta = targetRect.top - (paneRect.top + margin);
    } else if (targetRect.bottom > effBottom) {
      delta = targetRect.bottom - (effBottom - margin);
    }
    if (Math.abs(delta) >= 0.5) {
      clickScrollRestorer.cancel();
      stopRevealSettle();
      const currentTop = sequenceScrollEl.scrollTop;
      const nextTop = Math.max(0, currentTop + delta);
      if (Math.abs(nextTop - currentTop) >= 0.5) {
        pendingRevealScrollTop = nextTop;
        scrollportScrollTopKnown = nextTop;
        sequenceScrollEl.scrollTop = nextTop;
        materializeRowsNearScrollport();
        if (pendingCanvasPaints.size > 0) flushCanvasPaints();
      }
    }
    return true;
  };

  const ensureSelectionAboveSheet = (): void => {
    if (renderDisposed || openSheetInsetPx <= 0 || selState.startOffset < 0 || selState.endOffset < 0 || !_rowIndexForOffset) return;
    const paneRect = sequenceScrollEl.getBoundingClientRect();
    if (paneRect.height <= 0) return;
    const effHeight = Math.max(1, paneRect.height - openSheetInsetPx);
    const effBottom = paneRect.top + effHeight;
    const rowBounds = (i: number, mat: boolean): [number, number] | null => {
      if (mat && i >= 0 && !vrm.isMaterialized(i) && _forceMaterialize) _forceMaterialize(i);
      const el = rowContainers[i]?.querySelector<HTMLElement>(".molbio-seq-row") ?? rowContainers[i];
      const r = el?.getBoundingClientRect();
      return r && r.height > 0 ? [r.top, r.bottom] : null;
    };
    const armOf = (sIdx: number, eIdx: number, mat: boolean): SelectionArmSpan | null =>
      measureSelectionArmSpan(sIdx, eIdx, (i) => rowBounds(i, mat), paneRect.top, paneRect.bottom, effBottom);
    const leadLo = Math.min(selState.startOffset, selState.endOffset);
    const leadHi = Math.max(selState.startOffset, selState.endOffset);
    let startIdx = _rowIndexForOffset(leadLo);
    if (startIdx < 0) return;
    let endIdx = _rowIndexForOffset(leadHi);
    let chosenArm = armOf(startIdx, endIdx, false);
    const tail = selState.wrapTail;
    if (tail) {
      const tStart = _rowIndexForOffset(tail.lo);
      if (tStart >= 0) {
        const tEnd = _rowIndexForOffset(tail.hi);
        const tArm = armOf(tStart, tEnd, false);
        const inView = (a: SelectionArmSpan | null) => Boolean(a && a.fullBottom > paneRect.top && a.fullTop < paneRect.bottom);
        const clearAbove = (a: SelectionArmSpan | null) => Boolean(a && a.revealTop >= paneRect.top && a.revealBottom <= effBottom);
        const lIn = inView(chosenArm), tIn = inView(tArm);
        const activeOff = shiftHeadBoundary === null ? -1
          : ((((shiftAnchorBoundary !== null && shiftHeadBoundary > shiftAnchorBoundary ? shiftHeadBoundary - 1 : shiftHeadBoundary) % layout.totalBases) + layout.totalBases) % layout.totalBases);
        const tAct = activeOff >= tail.lo && activeOff <= tail.hi;
        const lAct = activeOff >= leadLo && activeOff <= leadHi;
        let useTail = tIn !== lIn ? tIn
          : tIn ? (tAct || (!lAct && clearAbove(tArm) && !clearAbove(chosenArm)))
          : tAct;
        if (!useTail && !chosenArm && !tArm) {
          const cur = pendingRevealScrollTop ?? scrollportScrollTopKnown;
          const fh = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
          const vp = scrollportViewportHeightKnown ?? 400;
          const cacheIn = (s: number, e: number): boolean => {
            const top = rowTopCache[s] ?? s * fh;
            const bot = (rowTopCache[e] ?? e * fh) + (rowHeightCache[e] || fh);
            return bot > cur && top < cur + vp;
          };
          useTail = cacheIn(tStart, tEnd) && !cacheIn(startIdx, endIdx);
        }
        if (useTail) { startIdx = tStart; endIdx = tEnd; chosenArm = tArm; }
      }
    }
    let rect: [number, number] | null = null;
    if (chosenArm?.revealRowIdx != null) {
      rect = rowBounds(chosenArm.revealRowIdx, true);
    } else {
      const matArm = armOf(startIdx, endIdx, true);
      if (matArm) rect = [matArm.revealTop, matArm.revealBottom];
    }
    if (rect) minimalEdgeScrollRect({ top: rect[0], bottom: rect[1], height: rect[1] - rect[0] } as DOMRect, paneRect);
    else revealOffsetFromCaches(chosenArm?.revealRowIdx ?? startIdx);
  };
  onSheetLayoutReady = () => {
    if (renderDisposed || sheetRevealRaf !== 0) return;
    sheetRevealRaf = requestOverlayAnimationFrame(() => {
      sheetRevealRaf = 0;
      ensureSelectionAboveSheet();
    });
  };

  // Custom-event listeners are bound on the persistent container and removed
  // in the cleanup closure below so rerenders never accumulate duplicate handlers.
  const onScrollToOffset = ((e: Event) => {
    const offset = (e as CustomEvent<number>).detail;
    if (typeof offset !== "number" || isNaN(offset)) return;
    // Clicking an in-pane restriction or primer label whose target bases are
    // already visible keeps the viewport still; clipped edges nudge minimally.
    const clickedRow = siteClickRows.get(root);
    if (clickedRow) {
      const pane = sequenceScrollEl.getBoundingClientRect();
      const targetRowIdx = rowIndexForOffset(offset);
      const targetRow = targetRowIdx >= 0 ? rowContainers[targetRowIdx] : null;
      if (targetRow && targetRow !== clickedRow) {
        const targetBasesEl = targetRow.querySelector<HTMLElement>(".molbio-seq-bases-line");
        if (targetBasesEl && minimalEdgeScrollRect(targetBasesEl.getBoundingClientRect(), pane)) return;
      } else {
        const bases = (clickedRow.querySelector<HTMLElement>(".molbio-seq-bases-line") ?? clickedRow).getBoundingClientRect();
        if (minimalEdgeScrollRect(bases, pane)) return;
      }
    }
    clickScrollRestorer.cancel();
    revealOffset(offset);
  }) as EventListener;
  container.addEventListener("molbio-scroll-to-offset", onScrollToOffset);

  // Jump-to-offset event: dispatched by the jump input in the view layer.
  // We handle it here because _forceMaterialize / scrollOffset are closure-local.
  const onJumpToOffset = ((e: Event) => {
    const offset = (e as CustomEvent<number>).detail;
    if (typeof offset !== "number" || isNaN(offset)) return;
    // Guard against out-of-range jumps (e.g. a position past the sequence end):
    // a bogus offset would leave a phantom selection pointing at a base that
    // does not exist. Clamp/reject anything outside the displayed range so the
    // caret lands on a real base (or the dispatch is a safe no-op).
    if (offset < 0 || offset >= layout.totalBases) return;
    clickScrollRestorer.cancel();
    // Apply single-base selection directly — do NOT simulate mousedown, which
    // would trigger the drag-select handler and leave an orphaned mousemove listener.
    selState.anchorOffset = offset;
    selState.strand = undefined;
    applySelection(offset, offset, { kind: "cursor" });
    revealOffset(offset);
    root.focus({ preventScroll: true });
  }) as EventListener;
  container.addEventListener("molbio-jump-to-offset", onJumpToOffset);

  const onSelectRange = ((e: Event) => {
    const detail = (e as CustomEvent<ProgrammaticRangeSelectionDetail>).detail;
    if (!detail) return;
    const start = Number(detail.start);
    const end = Number(detail.end);
    const anchor = detail.anchor === undefined ? start : Number(detail.anchor);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(anchor)) return;
    const afterEnd = detail.kind === "cursor" && start === end
      && layout.rangeEnd === layout.plasmid.length;
    const clampOffset = (value: number): number =>
      Math.max(0, Math.min(layout.totalBases - (afterEnd ? 0 : 1), Math.round(value)));
    const startOffset = clampOffset(start);
    const endOffset = clampOffset(end);
    const wrapTail = detail.wrapTail
      ? {
          lo: clampOffset(detail.wrapTail.lo),
          hi: clampOffset(detail.wrapTail.hi),
        }
      : null;
    const isTransient = detail.transient === true;
    const shouldReveal = detail.reveal !== false && !isTransient;
    const targetOffset = Math.min(startOffset, endOffset);
    const targetRowIdx = rowIndexForOffset(targetOffset);
    if (shouldReveal) clickScrollRestorer.cancel();
    const revealedEarly = shouldReveal && targetRowIdx >= 0 && revealOffsetFromCaches(targetRowIdx);
    selState.dragging = false;
    selState.anchorOffset = clampOffset(anchor);
    selState.strand = detail.strand === -1 ? -1 : 1;
    applySelection(startOffset, endOffset, {
      wrapTail,
      kind: detail.kind ?? "range",
      transient: isTransient,
    });
    if (shouldReveal) {
      materializeProgrammaticSelectionRows(startOffset, endOffset, wrapTail);
    }
    if (!isTransient) {
      scheduleSelectionPaint(true);
    }
    if (shouldReveal) {
      if (!revealedEarly) {
        revealOffset(targetOffset);
      } else if (_forceMaterialize && targetRowIdx >= 0) {
        _forceMaterialize(targetRowIdx);
      }
    }
  }) as EventListener;
  container.addEventListener("molbio-select-range", onSelectRange);

  const resolveFeatureSelectionOffsets = (
    feat: import("./types").Feature,
  ): { start: number; end: number; wrapTail?: { lo: number; hi: number } | null } | null => {
    const plasmidLength = layout.plasmid.length;
    // ── Origin-wrapping feature (circular, feat.start > feat.end) ─────────────
    // such a feature covers two segments — leading [feat.start..length]
    // and trailing [1..feat.end]. In a NON-wrapping (full / partial linear) view
    // these are DISJOINT in offset space, so a single [lo,hi] range cannot hold
    // them (a naive subtraction yields start > end, which applySelection
    // normalises into the ENTIRE INVERSE region). Instead, we
    // return the leading segment as the PRIMARY range plus the trailing segment
    // as `wrapTail`, so both halves highlight. In a WRAPPING-range view the
    // displayed sequence is already the tail|head concatenation, so the two
    // halves are CONTIGUOUS in offset space and collapse into a single range.
    if (layout.plasmid.topology === "circular" && feat.start > feat.end) {
      const segments: Array<{ lo: number; hi: number; label: "leading" | "trailing" }> = [];
      const addVisibleSegment = (
        partStart: number,
        partEnd: number,
        visibleStart: number,
        visibleEnd: number,
        offsetFor: (pos: number) => number,
        label: "leading" | "trailing",
      ): void => {
        const start = Math.max(partStart, visibleStart);
        const end = Math.min(partEnd, visibleEnd);
        if (start > end) return;
        segments.push({ lo: offsetFor(start), hi: offsetFor(end), label });
      };

      if (isWrappingRange) {
        const tailLen = plasmidLength - layout.rangeStart + 1;
        addVisibleSegment(
          feat.start,
          plasmidLength,
          layout.rangeStart,
          plasmidLength,
          (pos) => pos - layout.rangeStart,
          "leading",
        );
        addVisibleSegment(
          1,
          feat.end,
          1,
          layout.rangeEnd,
          (pos) => tailLen + pos - 1,
          "trailing",
        );
      } else {
        addVisibleSegment(
          feat.start,
          plasmidLength,
          layout.rangeStart,
          layout.rangeEnd,
          (pos) => pos - layout.rangeStart,
          "leading",
        );
        addVisibleSegment(
          1,
          feat.end,
          layout.rangeStart,
          layout.rangeEnd,
          (pos) => pos - layout.rangeStart,
          "trailing",
        );
      }

      if (segments.length === 0) {
        renderOpts.onNotice?.(
          `Feature "${feat.name}" is outside the displayed range`,
        );
        return null;
      }

      const [primary, secondary] = segments;
      // Wrapping-range view: tail|head are already stitched. When both visible
      // parts touch at the origin seam, collapse them so row overlays, endpoint
      // triangles, and action-bar state all see one contiguous selection.
      if (
        isWrappingRange
        && secondary
        && primary.hi + 1 >= secondary.lo
      ) {
        return {
          start: Math.max(0, primary.lo),
          end: Math.min(layout.totalBases - 1, Math.max(primary.hi, secondary.hi)),
        };
      }

      if (secondary) {
        renderOpts.onNotice?.(
          `Feature "${feat.name}" spans the origin (${feat.start}-${plasmidLength} + 1-${feat.end}); both segments highlighted.`,
        );
        return {
          start: Math.max(0, primary.lo),
          end: Math.min(layout.totalBases - 1, primary.hi),
          wrapTail: {
            lo: Math.max(0, secondary.lo),
            hi: Math.min(layout.totalBases - 1, secondary.hi),
          },
        };
      }
      // Partial view showing only one half — select whichever segment is in view.
      if (primary.label === "leading") {
        renderOpts.onNotice?.(
          `Feature "${feat.name}" spans the origin; only its leading segment (${feat.start}-${plasmidLength}) is in view.`,
        );
      } else {
        renderOpts.onNotice?.(
          `Feature "${feat.name}" spans the origin; only its trailing segment (1-${feat.end}) is in view.`,
        );
      }
      return { start: Math.max(0, primary.lo), end: Math.min(layout.totalBases - 1, primary.hi) };
    }

    if (isWrappingRange) {
      const segments: Array<{ lo: number; hi: number }> = [];
      const tailVisibleStart = Math.max(feat.start, layout.rangeStart);
      const tailVisibleEnd = Math.min(feat.end, plasmidLength);
      if (tailVisibleStart <= tailVisibleEnd) {
        segments.push({
          lo: tailVisibleStart - layout.rangeStart,
          hi: tailVisibleEnd - layout.rangeStart,
        });
      }

      const headVisibleStart = Math.max(feat.start, 1);
      const headVisibleEnd = Math.min(feat.end, layout.rangeEnd);
      if (headVisibleStart <= headVisibleEnd) {
        const tailLen = plasmidLength - layout.rangeStart + 1;
        segments.push({
          lo: tailLen + headVisibleStart - 1,
          hi: tailLen + headVisibleEnd - 1,
        });
      }

      if (segments.length === 0) {
        renderOpts.onNotice?.(
          `Feature "${feat.name}" is outside the displayed range (${layout.rangeStart}-${layout.rangeEnd})`,
        );
        return null;
      }
      const [primary, secondary] = segments;
      if (
        secondary
        && primary.hi + 1 >= secondary.lo
      ) {
        return {
          start: Math.max(0, primary.lo),
          end: Math.min(layout.totalBases - 1, Math.max(primary.hi, secondary.hi)),
        };
      }
      return {
        start: Math.max(0, primary.lo),
        end: Math.min(layout.totalBases - 1, primary.hi),
        ...(secondary
          ? {
              wrapTail: {
                lo: Math.max(0, secondary.lo),
                hi: Math.min(layout.totalBases - 1, secondary.hi),
              },
            }
          : {}),
      };
    }

    const startOffset = feat.start - layout.rangeStart;
    const endOffset = feat.end - layout.rangeStart;
    if (endOffset < 0 || startOffset >= layout.totalBases) {
      const rangeEnd = layout.rangeStart + layout.totalBases - 1;
      renderOpts.onNotice?.(
        `Feature "${feat.name}" is outside the displayed range (${layout.rangeStart}-${rangeEnd})`,
      );
      return null;
    }
    return {
      start: Math.max(0, startOffset),
      end: Math.min(layout.totalBases - 1, endOffset),
    };
  };

  const applyFeatureSelection = (
    feat: import("./types").Feature,
    opts: { reveal?: boolean; smooth?: boolean; suppressRangeTranslation?: boolean; yamlIndex?: number } = {},
  ): void => {
    const yamlIndex = resolveDisplayedFeatureIndex(layout.plasmid.features, feat, opts.yamlIndex);
    // A handoff may describe a range that has no annotation in this rendering.
    // Its coordinates are still usable without an editable feature selection.
    const renderedFeature = yamlIndex === null ? null : layout.plasmid.features[yamlIndex];
    feat = renderedFeature ?? feat;
    const offsets = resolveFeatureSelectionOffsets(feat);
    if (!offsets) return;
    const targetRowIdx = opts.reveal ? rowIndexForOffset(offsets.start) : -1;
    if (opts.reveal) clickScrollRestorer.cancel();
    const revealedEarly = Boolean(opts.reveal && targetRowIdx >= 0 && revealOffsetFromCaches(targetRowIdx));
    selectedFeatureForBoxes = renderedFeature;
    selectedFeatureYamlIndex = yamlIndex;
    selState.strand = feat.strand === -1 ? -1 : 1;
    selState.anchorOffset = offsets.start;
    applySelection(offsets.start, offsets.end, {
      preserveFeatureBoxes: true,
      suppressRangeTranslation: opts.suppressRangeTranslation,
      wrapTail: offsets.wrapTail ?? null,
    });
    if (opts.reveal) {
      materializeProgrammaticSelectionRows(offsets.start, offsets.end, offsets.wrapTail ?? null);
    }
    scheduleSelectionPaint(true);
    syncSelectedFeatureBoxes();
    if (!opts.reveal || !_forceMaterialize) return;
    const rowIdx = targetRowIdx >= 0 ? targetRowIdx : rowIndexForOffset(offsets.start);
    if (rowIdx < 0) return;
    _forceMaterialize(rowIdx);
    if (revealedEarly) return;
    revealOffsetFromCaches(rowIdx);
  };

  // Passive feature selection: update the range selection, but do not auto-scroll
  // or zoom the linear view. Explicit reveal uses a separate event below.
  // named const + removed in cleanup to prevent per-rerender accumulation.
  const onSelectFeature = ((e: Event) => {
    const detail = (e as CustomEvent<{ feature?: import("./types").Feature; source?: string; yamlIndex?: number }>).detail;
    const feat = detail?.feature ?? (detail as import("./types").Feature | undefined);
    if (!feat) return;
    applyFeatureSelection(feat, {
      reveal: false,
      yamlIndex: detail?.yamlIndex,
      suppressRangeTranslation: true,
    });
  }) as EventListener;
  container.addEventListener("molbio-select-feature", onSelectFeature);

  const onRevealFeature = ((e: Event) => {
    const detail = (e as CustomEvent<{ feature?: import("./types").Feature; smooth?: boolean; yamlIndex?: number }>).detail;
    const feat = detail?.feature ?? (detail as import("./types").Feature | undefined);
    if (!feat) return;
    applyFeatureSelection(feat, {
      reveal: true,
      smooth: detail?.smooth,
      yamlIndex: detail?.yamlIndex,
      suppressRangeTranslation: true,
    });
  }) as EventListener;
  container.addEventListener("molbio-reveal-feature", onRevealFeature);

  // MAP→SEQ deselect. A map-background click re-dispatches as this container
  // event (via resolveHandoff). clearSelection() drops the local selection and
  // fires onSelectionChange(null), which the view gates out of the range→map
  // band path (sel == null), so clearing here never echoes a handoff back.
  // named const + removed in cleanup to prevent per-rerender accumulation.
  const onClearSelectionEvent = (() => {
    clearSelection();
  }) as EventListener;
  container.addEventListener("molbio-clear-selection", onClearSelectionEvent);

  function isPassiveClearClickTarget(target: HTMLElement | null): boolean {
    if (!target || !root.contains(target)) return false;
    if (target.closest("button, input, select, textarea, a, [contenteditable='true']")) return false;
    if (target.closest(SEQUENCE_SELECTION_HOTSPOT_SELECTOR)) return false;
    if (target.closest(".molbio-seq-feature-box, .molbio-seq-aa-char, .molbio-seq-pinned-unpin-btn, .molbio-seq-base-char, .molbio-seq-bases, .molbio-seq-complement-bases, .molbio-seq-bases-line, .molbio-seq-complement-line, .molbio-seq-hit-lane")) return false;
    if (target.closest(".molbio-seq-action-bar, .molbio-seq-info-bar, .molbio-seq-context-menu")) return false;
    return !!target.closest(".molbio-seq-root, .molbio-seq-row-container, .molbio-seq-row, .molbio-seq-feature-track");
  }

  root.addEventListener("click", (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null;
    const shouldClearSelection = isPassiveClearClickTarget(target);
    const suppressPassiveClear = selState.suppressNextPassiveClearClick;
    if (suppressPassiveClear && !shouldClearSelection) {
      disarmPassiveClearClickSuppression(selState);
    }
    if (selState.startOffset < 0 && selState.endOffset < 0) {
      if (suppressPassiveClear && selState.suppressNextPassiveClearClick) {
        disarmPassiveClearClickSuppression(selState);
      }
      return;
    }
    if (!shouldClearSelection) return;
    if (suppressPassiveClear) {
      disarmPassiveClearClickSuppression(selState);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    clearSelectionFromUserGesture();
  });

  // Pointerup at document level finalizes drag (covers touch devices too).
  const onRootPointerUp = (): void => {
    selState.dragging = false;
  };
  root.addEventListener("pointerup", onRootPointerUp);

  const selectAminoAcidCodon = (aaEl: HTMLElement): boolean => {
    const strand = aaEl.dataset.codonDir === "rev" ? -1 as const : 1 as const;
    if (aaEl.dataset.codonOffsets) {
      const offsets = aaEl.dataset.codonOffsets.split(",").map(Number);
      const wrapStart = aaEl.dataset.codonWrap ? Number(aaEl.dataset.codonWrap) : undefined;
      const span = decodeCodonSpan(offsets, layout.totalBases, wrapStart);
      container.dispatchEvent(new CustomEvent("molbio-select-range", { detail: { ...span, strand, reveal: false } }));
      return true;
    }
    const off = Number(aaEl.dataset.rangeOffset);
    const span = Number(aaEl.dataset.aaSpan);
    if (!Number.isFinite(off) || !Number.isFinite(span) || span < 1) return false;
    // Every translation lane anchors each residue on its codon's leftmost top-strand base.
    // aaSpan is only the glyph's visible width at a row edge, never codon size.
    selState.strand = strand;
    selState.anchorOffset = off;
    applySelection(off, off + 2);
    return true;
  };

  // Amino-acid → codon selection. Clicking a residue in any translation frame
  // selects its 3-base codon starting at data-range-offset (or data-codon-offsets
  // when a codon wraps the origin), with data-codon-dir setting the strand.
  // Reuses applySelection, so the codon highlights in the sequence AND
  // propagates to the circular map + status bar via onSelectionChange — and
  // inherits the mono-safe .molbio-seq-selected styling. (ORF boxes and other
  // translation chrome remain passive: only .molbio-seq-aa-char is actionable.)
  root.addEventListener("click", (e) => {
    const aaEl = (e.target as HTMLElement).closest?.<HTMLElement>(
      ".molbio-seq-aa-char",
    );
    if (!aaEl) return;
    selectAminoAcidCodon(aaEl);
  });

  // Keyboard access for the translation lane. Each line uses roving tabindex:
  // Tab enters once, Arrow keys move residue-by-residue, and Enter/Space selects
  // the same codon range as a pointer click.
  root.addEventListener("keydown", (e: KeyboardEvent) => {
    const aaEl = (e.target as HTMLElement).closest?.<HTMLElement>(
      ".molbio-seq-aa-char",
    );
    if (!aaEl) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      selectAminoAcidCodon(aaEl);
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const lane = aaEl.closest<HTMLElement>(".molbio-seq-aa");
    const residues = lane
      ? Array.from(lane.querySelectorAll<HTMLElement>(".molbio-seq-aa-char"))
      : [];
    if (residues.length === 0) return;
    const current = Math.max(0, residues.indexOf(aaEl));
    const next = e.key === "Home"
      ? 0
      : e.key === "End"
        ? residues.length - 1
        : e.key === "ArrowLeft"
          ? Math.max(0, current - 1)
          : Math.min(residues.length - 1, current + 1);
    e.preventDefault();
    e.stopPropagation();
    residues.forEach((residue, index) => { residue.tabIndex = index === next ? 0 : -1; });
    const targetResidue = residues[next];
    if (targetResidue) {
      targetResidue.focus({ preventScroll: true });
      // Keep already-visible moves still, but reveal residues that fall outside
      // the viewport on wider translated rows.
      const scrollHost = container;
      if (scrollHost.clientWidth > 0 && scrollHost.clientHeight > 0) {
        const hostRect = scrollHost.getBoundingClientRect();
        const resRect = targetResidue.getBoundingClientRect();
        if (resRect.width > 0 && resRect.height > 0) {
          if (resRect.left < hostRect.left) {
            scrollHost.scrollLeft = Math.max(0, scrollHost.scrollLeft - (hostRect.left - resRect.left) - 12);
          } else if (resRect.right > hostRect.right) {
            scrollHost.scrollLeft += (resRect.right - hostRect.right) + 12;
          }
          const effBottom = hostRect.bottom - openSheetInsetPx;
          if (resRect.top < hostRect.top) {
            scrollHost.scrollTop = Math.max(0, scrollHost.scrollTop - (hostRect.top - resRect.top) - 12);
          } else if (resRect.bottom > effBottom) {
            scrollHost.scrollTop += (resRect.bottom - effBottom) + 12;
          }
        }
      }
    }
  });

  // Prevent browser native focus-scrolling on primary-button clicks of
  // interactive annotation hotspots while preserving focus state and clicks.
  const onRootHotspotMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0 || isMacContextMenuPress(event) || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const hotspot = target?.closest<HTMLElement>(
      ".molbio-seq-feature-hotspot, .molbio-seq-primer-hotspot, .molbio-seq-restrict-label",
    );
    if (!hotspot || !root.contains(hotspot)) return;
    event.preventDefault();
    if (hotspot.classList.contains("molbio-seq-restrict-label")) {
      hotspot.dataset.restrictPointerFocus = "true";
    } else {
      // Focus given by a press draws no ring (the selection shows it); focus moved by the keyboard does.
      hotspot.dataset.pointerFocus = "true";
    }
    hotspot.focus({ preventScroll: true });
  };
  root.addEventListener("mousedown", onRootHotspotMouseDown);

  // Right-click context menu. Preserve the existing selection and treat the
  // click target as an ephemeral context target instead of mutating state.
  root.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement;
    if (
      !target.closest(".molbio-seq-row-container") &&
      !target.closest(".molbio-seq-row") &&
      !target.closest(".molbio-seq-bases") &&
      !target.closest(".molbio-seq-complement-bases") &&
      !target.closest(".molbio-seq-bases-line") &&
      !target.closest(".molbio-seq-complement-line") &&
      !target.closest(".molbio-seq-info-bar") &&
      !target.closest(".molbio-seq-feature-box") &&
      !target.closest(".molbio-seq-feature-hotspot") &&
      !target.closest(".molbio-seq-feature-track")
    ) return;
    e.preventDefault();

    let clickedOffset: number | null = null;
    const baseChar = target.closest<HTMLElement>(".molbio-seq-base-char");
    if (baseChar?.dataset.rangeOffset) {
      const parsed = Number(baseChar.dataset.rangeOffset);
      if (!isNaN(parsed)) clickedOffset = parsed;
    }

    const featureTarget = target.closest<HTMLElement>(".molbio-seq-feature-hotspot, .molbio-seq-feature-box");
    const rowContainer = target.closest<HTMLElement>(".molbio-seq-row-container");
    const rowIdx = rowContainer ? Number(rowContainer.dataset.rowIdx) : Number.NaN;
    const row = Number.isFinite(rowIdx) ? layout.rows[rowIdx] : null;
    const clickedFeatureOnTrack = featureTarget ? featureSegmentsByElement.get(featureTarget) ?? null : null;
    const offsetAt = (left: number, width: number, row: LinearRow): number | null => {
      if (clickedFeatureOnTrack) {
        if (width <= 0) return null;
        return row.rangeOffset + Math.floor((e.clientX - left) * row.bases.length / width);
      }
      return estimateOffsetFromClientX(e.clientX, left, width, row.rangeOffset, row.bases.length);
    };
    if (clickedOffset == null) {
      const laneStrip = target.closest<HTMLElement>(".molbio-seq-bases, .molbio-seq-complement-bases");
      const stripEl = laneStrip ?? (Number.isFinite(rowIdx) ? rowInteractionCache[rowIdx]?.baseStripEl ?? null : null);
      if (stripEl && row) {
        const rect = stripEl.getBoundingClientRect();
        clickedOffset = offsetAt(rect.left, rect.width, row);
      } else if (rowContainer && row) {
        // Canvas path: no stripEl — use .molbio-seq-bases-line rect + canvas charWidth.
        const basesLineEl = rowContainer.querySelector<HTMLElement>(".molbio-seq-bases-line");
        if (basesLineEl) {
          const bRect = basesLineEl.getBoundingClientRect();
          const cw = getCanvasCharWidth(rowContainer);
          const geom = canvasBaseStripGeometry(
            bRect.left,
            bRect.width,
            row.bases.length,
            cw,
          );
          clickedOffset = offsetAt(geom.left, geom.width, row);
        }
      }
    }

    if (clickedFeatureOnTrack && row) {
      const first = row.rangeOffset + clickedFeatureOnTrack.rowStartCol;
      const last = row.rangeOffset + clickedFeatureOnTrack.rowEndCol;
      clickedOffset = Math.max(first, Math.min(last, clickedOffset ?? first));
    }

    let clickedFeature = clickedFeatureOnTrack;
    const featureTrackHit = clickedFeature != null;
    if (!clickedFeature && clickedOffset != null && !featureTarget && row) {
      const col = clickedOffset - row.rangeOffset;
      for (const segment of row.featureSegments) {
        if (col < segment.rowStartCol || col > segment.rowEndCol) continue;
        if (clickedFeature && clickedFeature.yamlIndex !== segment.yamlIndex) {
          clickedFeature = null;
          break;
        }
        clickedFeature = segment;
      }
    }

    let contextTarget = resolveContextTarget(selState, clickedOffset, clickedFeature, featureTrackHit);
    if (contextTarget?.kind === "base") {
      contextTarget = {
        ...contextTarget,
        absPos: rangeOffsetToAbsolutePosition(
          contextTarget.offset,
          layout.rangeStart,
          layout.plasmid.length,
          layout.plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd,
        ),
      };
    }
    if (
      !contextTarget
      && target.closest(".molbio-seq-info-bar")
      && selState.startOffset >= 0
      && selState.endOffset >= selState.startOffset
    ) {
      contextTarget = {
        kind: "selection",
        startOffset: selState.startOffset,
        endOffset: selState.endOffset,
      };
    }

    if (showNativeSequenceMenu(e.clientX, e.clientY, contextTarget)) return;
    showContextMenu(
      e.clientX,
      e.clientY,
      contextTarget,
      contextTarget?.kind === "selection" ? getSelectionSnapshot(true) : null,
      rangeSeq,
      layout,
      applySelection,
      renderOpts.onBookmark,
      renderOpts.onBlastSearch,
      renderOpts.onCreateFeatureFromSelection,
      renderOpts.onCreatePrimerFromSelection,
      renderOpts.onCreateReverseComplementSelection,
      renderOpts.onTranslateSelection,
      renderOpts.onReverseTranslateSelection,
      renderOpts.onEditFeature,
      renderOpts.onDeleteFeature,
      renderOpts.onDuplicateFeature,
      renderOpts.onChangeFeatureColor,
      renderOpts.onNudgeFeatureLinear,
      renderOpts.onReverseFeatureStrand,
      renderOpts.onApplySequenceEdit ? () => openSequenceEditor("replace") : undefined,
      root,
    );
  });

  // ── Keyboard selection extension ────────────────────────────────────────
  // Make the root focusable so it can receive keyboard events.
  root.setAttribute("tabindex", "0");
  root.setAttribute("role", "region");
  root.setAttribute("aria-describedby", srHelpId);

  let rootPointerInside = false;
  // A press on the bases focuses the root from script, which the browser reports as
  // :focus-visible. Focus that a press brings draws no ring; the next plain key press does.
  let rootFocusFromPointer = false;

  function setRootKeyboardLabel(): void {
    if (rootPointerInside) {
      clearRootHoverLabel();
      return;
    }
    root.setAttribute("aria-labelledby", srLabelId);
    removeObsidianTooltipText(srLabel.textContent ?? "");
  }

  function clearRootHoverLabel(): void {
    root.removeAttribute("aria-labelledby");
    removeObsidianTooltipText(srLabel.textContent ?? "");
  }

  const resolveRootFocusContainer = (): HTMLElement | null => {
    if (root.parentElement?.classList.contains("molbio-seq-container")) {
      return root.parentElement;
    }
    return sequenceScrollEl.classList.contains("molbio-seq-container") ? sequenceScrollEl : null;
  };
  const isRootFocusVisible = (): boolean => {
    if (!root.classList.contains("molbio-seq-root--workbench")) return false;
    // High contrast keeps every focus ring, press or not.
    if (rootFocusFromPointer && !root.ownerDocument.body?.classList.contains("molbio-high-contrast")) return false;
    try {
      return root.ownerDocument.activeElement === root && root.matches(":focus-visible");
    } catch {
      return false;
    }
  };
  const syncRootFocusVisibleClass = (forceOff = false): void => {
    const focusContainer = resolveRootFocusContainer();
    if (!focusContainer) return;
    focusContainer.classList.toggle("has-root-focus-visible", !forceOff && isRootFocusVisible());
  };
  const onRootFocusIn = (event: FocusEvent): void => {
    if (renderDisposed) return;
    syncRootFocusVisibleClass(event.target !== root);
  };
  const onRootFocusOut = (event: FocusEvent): void => {
    if (event.target instanceof HTMLElement && event.target.dataset.pointerFocus) delete event.target.dataset.pointerFocus;
    if (renderDisposed) return;
    // Focus leaving the sequence ends the press that brought it; focus that comes back
    // later from the keyboard shows its ring.
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    if (!next || !root.contains(next)) endPointerFocus();
    if (event.target === root) syncRootFocusVisibleClass(true);
  };
  root.addEventListener("focusin", onRootFocusIn);
  root.addEventListener("focusout", onRootFocusOut);
  // A press that never moved focus into the sequence (a resize handle, a press that
  // ends outside) leaves no blur to end it; the next plain key anywhere does, so Tab
  // into the sequence shows its ring. The document listener lives only while a press
  // is pending.
  let pointerFocusKeyDocument: Document | null = null;
  const endPointerFocus = (): void => {
    rootFocusFromPointer = false;
    pointerFocusKeyDocument?.removeEventListener("keydown", onDocumentFocusKeyDown, true);
    pointerFocusKeyDocument = null;
  };
  const onDocumentFocusKeyDown = (event: KeyboardEvent): void => {
    if (event.target instanceof Node && root.contains(event.target)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Shift" || event.key === "Meta" || event.key === "Control" || event.key === "Alt") return;
    endPointerFocus();
  };
  const onRootFocusPointerDown = (): void => {
    rootFocusFromPointer = true;
    if (!pointerFocusKeyDocument && !renderDisposed) {
      pointerFocusKeyDocument = root.ownerDocument;
      pointerFocusKeyDocument.addEventListener("keydown", onDocumentFocusKeyDown, true);
    }
    // A press on an already focused root brings no new focus event, so the ring a key
    // press drew earlier goes now.
    if (!renderDisposed) syncRootFocusVisibleClass();
  };
  const onRootFocusKeyDown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Shift" || event.key === "Meta" || event.key === "Control" || event.key === "Alt") return;
    if (event.target instanceof HTMLElement) {
      if (event.target.dataset.pointerFocus) delete event.target.dataset.pointerFocus;
      if (event.target.dataset.restrictPointerFocus) delete event.target.dataset.restrictPointerFocus;
    }
    if (!rootFocusFromPointer) return;
    endPointerFocus();
    if (!renderDisposed) syncRootFocusVisibleClass();
  };
  root.addEventListener("pointerdown", onRootFocusPointerDown, true);
  root.addEventListener("keydown", onRootFocusKeyDown, true);

  root.addEventListener("focus", () => {
    requestAnimationFrame(() => {
      if (renderDisposed || root.ownerDocument.activeElement !== root) return;
      syncRootFocusVisibleClass();
      if (root.matches(":focus-visible")) {
        setRootKeyboardLabel();
      } else {
        clearRootHoverLabel();
      }
    });
  });
  const onRootBlur = (): void => {
    endPointerFocus();
    clearRootHoverLabel();
    syncRootFocusVisibleClass(true);
  };
  root.addEventListener("blur", onRootBlur);
  root.addEventListener("pointerenter", () => {
    rootPointerInside = true;
    clearRootHoverLabel();
  });
  root.addEventListener("pointermove", clearRootHoverLabel);
  root.addEventListener("pointerleave", () => {
    rootPointerInside = false;
    if (root.ownerDocument.activeElement === root && root.matches(":focus-visible")) setRootKeyboardLabel();
  });

  const sequenceRootOwnsFocus = (event: Event): boolean => {
    // Live Preview puts the whole rendered block inside .cm-content. Only
    // this exact focused surface owns sequence keys; its editable host and
    // nested controls retain their normal input behaviour. The host may also
    // replay keys it captured earlier, after focus has moved elsewhere.
    return event.target === root && (root.ownerDocument.activeElement === root || keyboardEdit.replaying === true);
  };

  const handleSequenceFind = (event: KeyboardEvent): boolean => {
    if (renderDisposed || event.target !== root || root.ownerDocument.activeElement !== root
      || !renderOpts.onFocusSearch || event.isComposing || event.altKey || event.shiftKey
      || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return false;
    event.preventDefault();
    event.stopPropagation();
    renderOpts.onFocusSearch();
    return true;
  };

  // Obsidian resolves Mod+F before the key reaches the sequence DOM. Activate
  // a child keymap only while the base grid owns focus.
  const keymap = renderOpts.app?.keymap;
  const appScope = renderOpts.app?.scope;
  const findScope = keymap && appScope && Obsidian.Scope && renderOpts.onFocusSearch
    ? new Obsidian.Scope(appScope)
    : null;
  let findScopeActive = false;
  const releaseFindScope = (): void => {
    if (!findScope || !findScopeActive) return;
    keymap?.popScope(findScope);
    findScopeActive = false;
  };
  if (findScope && keymap) {
    findScope.register(["Mod"], "f", (event) => {
      if (handleSequenceFind(event)) return false;
    });
    root.addEventListener("focus", () => {
      if (findScopeActive || renderDisposed) return;
      keymap.pushScope(findScope);
      findScopeActive = true;
    });
    root.addEventListener("blur", releaseFindScope);
  }

  root.addEventListener("keydown", (e: KeyboardEvent) => {
    setRootKeyboardLabel();
    if (e.key === "Escape") {
      e.preventDefault();
      // An Escape that closed a menu is the menu's: the selection and any open edit stay.
      if (escapeClosedMenu(e)) return;
      if (activeEditIntent) {
        activeEditIntent = null;
        updateActionBar();
      } else if (activeTranslationIntent) {
        activeTranslationIntent = null;
        updateActionBar();
      } else {
        clearSelectionFromUserGesture();
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && actionBarUpdateRaf !== 0) {
      cancelAnimationFrame(actionBarUpdateRaf);
      actionBarUpdateRaf = 0;
      updateActionBar();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && activeEditIntent && !actionBarNodes.editApplyBtn.disabled) {
      e.preventDefault();
      actionBarNodes.editApplyBtn.click();
      return;
    }

    // Sequence hotkeys belong to the focusable sequence surface itself. The
    // edit sheet and any nested control keep their normal text-editing keys.
    if (!sequenceRootOwnsFocus(e)) return;

    // 'i' → create feature from selection (no modifier keys).
    if (e.key === "i" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const selection = getSelectionSnapshot();
      if (selection && renderOpts.onCreateFeatureFromSelection) {
        e.preventDefault();
        renderOpts.onCreateFeatureFromSelection(selection.absStart, selection.absEnd);
      }
      return;
    }

    // 'p' → create primer from selection (no modifier keys).
    if (e.key === "p" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const selection = getSelectionSnapshot();
      if (
        selection
        && selection.count >= 10
        && selection.count <= 60
        && renderOpts.onCreatePrimerFromSelection
      ) {
        e.preventDefault();
        renderOpts.onCreatePrimerFromSelection(
          selection.subseq,
          selection.absStart,
          selection.absEnd,
        );
      }
      return;
    }

    const cursorSelection = getSelectionSnapshot();
    const canEditSelection = Boolean(cursorSelection && !selState.dragging && renderOpts.onApplySequenceEdit);
    if (canEditSelection && !e.ctrlKey && !e.metaKey && !e.altKey
      && /^[a-z]$/i.test(e.key) && !/^[ACGTNRYSWKMBDHV]$/i.test(e.key)) {
      e.preventDefault();
      const now = Date.now();
      if (keyboardEdit.invalidNoticeAt === undefined || now - keyboardEdit.invalidNoticeAt > 2000) {
        renderOpts.onNotice?.(`${e.key.toUpperCase()} is not a DNA base; use A, C, G, T or an IUPAC code.`);
      }
      keyboardEdit.invalidNoticeAt = now;
      return;
    }
    if (
      canEditSelection
      && cursorSelection
      && !e.ctrlKey
      && !e.metaKey
      && !e.altKey
      && /^[ACGTNRYSWKMBDHV]$/i.test(e.key)
    ) {
      e.preventDefault();
      // A pending caret outranks the selection a write in flight has not yet replaced.
      if (cursorSelection.isCaret || keyboardEdit.cursor !== null) {
        const position = keyboardEdit.cursor ?? cursorSelection.absStart;
        keyboardEdit.cursor = position + 1;
        const afterEnd = position > (keyboardEdit.pendingLength ?? layout.plasmid.length);
        queueKeyboardSequenceEdit({
          intent: afterEnd ? "insert-after" : "insert-before",
          absStart: afterEnd ? position - 1 : position,
          absEnd: afterEnd ? position - 1 : position,
          replacement: e.key.toUpperCase(),
          cursorEdit: true,
          cursorAfter: position + 1,
        });
      } else {
        const request = typedReplaceRequest({ topology: layout.plasmid.topology, length: keyboardEdit.pendingLength ?? layout.plasmid.length }, cursorSelection.absStart, cursorSelection.absEnd, e.key.toUpperCase());
        keyboardEdit.cursor = request.cursorAfter;
        queueKeyboardSequenceEdit(request);
      }
      return;
    }
    if (
      canEditSelection
      && cursorSelection
      && !e.ctrlKey
      && !e.metaKey
      && !e.altKey
      && (e.key === "Backspace" || e.key === "Delete")
    ) {
      e.preventDefault();
      if (!cursorSelection.isCaret && keyboardEdit.cursor === null) {
        keyboardEdit.cursor = cursorSelection.wrapsOrigin ? 1 : cursorSelection.absStart;
        queueKeyboardSequenceEdit({
          intent: "delete",
          absStart: cursorSelection.absStart,
          absEnd: cursorSelection.absEnd,
          cursorEdit: true,
          cursorAfter: keyboardEdit.cursor,
        });
        return;
      }
      const cursorPosition = keyboardEdit.cursor ?? cursorSelection.absStart;
      const length = keyboardEdit.pendingLength ?? layout.plasmid.length;
      const deletePosition = e.key === "Backspace"
        ? cursorPosition === 1 && layout.plasmid.topology === "circular"
          ? length
          : cursorPosition - 1
        : cursorPosition;
      if (deletePosition >= 1 && deletePosition <= length) {
        keyboardEdit.cursor = e.key === "Backspace"
          ? cursorPosition === 1 ? 1 : deletePosition
          : cursorPosition;
        queueKeyboardSequenceEdit({
          intent: "delete",
          absStart: deletePosition,
          absEnd: deletePosition,
          cursorEdit: true,
          cursorAfter: keyboardEdit.cursor,
        });
      } else if (e.key === "Backspace") {
        renderOpts.onNotice?.("Base 1 has no preceding base in a linear sequence.");
      }
      return;
    }

    // Ctrl/Cmd+C → copy selected sequence to clipboard.
    if ((e.ctrlKey || e.metaKey) && e.key === "c" && !e.shiftKey) {
      const selection = getSelectionSnapshot();
      const payload = currentSelectionClipboard(selection);
      if (payload) {
        e.preventDefault();
        writeClipboard(actionBarNodes.copyBtn, payload.text, root);
      }
      return;
    }

    if (handleSequenceFind(e)) return;

    // Only handle arrow/home/end keys and Ctrl+A.
    const isArrow = e.key === "ArrowLeft" || e.key === "ArrowRight";
    const isHomeEnd = e.key === "Home" || e.key === "End";
    const isCtrlA = (e.ctrlKey || e.metaKey) && e.key === "a";
    const isCtrlHome = (e.ctrlKey || e.metaKey) && e.key === "Home";
    const isCtrlEnd = (e.ctrlKey || e.metaKey) && e.key === "End";

    if (!isArrow && !isHomeEnd && !isCtrlA && !isCtrlHome && !isCtrlEnd) return;

    e.preventDefault();
    e.stopPropagation();

    const total = layout.totalBases;
    const isCircular = layout.plasmid.topology === "circular";

    // Current selection endpoints.
    const hasSel = selState.startOffset >= 0 && selState.endOffset >= 0;
    const curStart = hasSel ? selState.startOffset : 0;
    const curEnd = hasSel ? selState.endOffset : 0;
    const anchor = hasSel ? selState.anchorOffset : 0;

    /** Clamp or wrap a position to [0, total-1]. */
    function clampOrWrap(pos: number): number {
      if (isCircular) {
        return ((pos % total) + total) % total;
      }
      return Math.max(0, Math.min(total - 1, pos));
    }

    /** Find the row that contains the given offset. */
    function rowForOffset(off: number): LinearRow | undefined {
      return layout.rows.find(
        (r) => off >= r.rangeOffset && off < r.rangeOffset + r.bases.length,
      );
    }

    /** Keep a caret row in view without yanking rows that are already visible. */
    function scrollOffset(off: number): void {
      const rowIdx = _rowIndexForOffset ? _rowIndexForOffset(off) : -1;
      if (rowIdx < 0) return;
      if (!vrm.isMaterialized(rowIdx) && _forceMaterialize) _forceMaterialize(rowIdx);
      const rowContainer = rowContainers[rowIdx];
      const targetEl = rowContainer?.querySelector<HTMLElement>(".molbio-seq-bases-line")
        ?? rowContainer?.querySelector<HTMLElement>(".molbio-seq-row")
        ?? rowContainer;
      const paneRect = sequenceScrollEl.getBoundingClientRect();
      const targetRect = targetEl?.getBoundingClientRect();
      if (targetRect && targetRect.height > 0 && paneRect.height > 0) {
        const effHeight = Math.max(1, paneRect.height - openSheetInsetPx);
        const effBottom = paneRect.top + effHeight;
        if (targetRect.top >= paneRect.top && targetRect.bottom <= effBottom) return;
        const offBy = targetRect.top < paneRect.top
          ? paneRect.top - targetRect.top
          : targetRect.bottom - effBottom;
        if (offBy <= effHeight) {
          minimalEdgeScrollRect(targetRect, paneRect);
          return;
        }
      } else if (scrollportViewportHeightKnown !== null) {
        const fallbackHeight = medianRowHeight(rowHeightCache) || PLACEHOLDER_SEED_PX;
        const rowHeight = rowHeightCache[rowIdx] > 0 ? rowHeightCache[rowIdx] : fallbackHeight;
        const rowTop = rowTopCache[rowIdx] ?? rowIdx * fallbackHeight;
        const current = pendingRevealScrollTop ?? scrollportScrollTopKnown;
        const effHeight = Math.max(1, scrollportViewportHeightKnown - openSheetInsetPx);
        if (
          Number.isFinite(rowTop)
          && rowHeight > 0
          && rowTop >= current
          && rowTop + rowHeight <= current + effHeight
        ) {
          return;
        }
      }
      clickScrollRestorer.cancel();
      revealOffsetFromCaches(rowIdx);
    }

    if (isCtrlA) {
      selState.anchorOffset = 0;
      applySelection(0, total - 1);
      return;
    }

    if (isCtrlHome) {
      selState.anchorOffset = 0;
      applySelection(0, 0, { kind: "cursor" });
      scrollOffset(0);
      return;
    }

    if (isCtrlEnd) {
      selState.anchorOffset = total - 1;
      applySelection(total - 1, total - 1, { kind: "cursor" });
      scrollOffset(total - 1);
      return;
    }

    const ensureShiftSelectionBoundaries = (): void => {
      // A caret is a boundary before a base; ranges contain bases inclusively.
      // Keep the keyboard endpoints as boundaries so the first step selects
      // one base and stepping back to the anchor restores a caret.
      if (shiftAnchorBoundary !== null && shiftHeadBoundary !== null) return;
      const tail = selState.wrapTail;
      const anchorIsBoundary = selState.kind === "cursor" || anchor === curStart
        || (tail ? anchor > tail.hi && anchor < curStart : anchor > curEnd);
      shiftAnchorBoundary = anchorIsBoundary ? anchor : anchor + 1;
      shiftHeadBoundary = selState.kind === "cursor" ? anchor : tail
        ? anchor === curStart ? tail.hi + total + 1 : curStart - total
        : anchor === curStart ? curEnd + 1 : curStart;
    };

    const applyShiftBoundarySelection = (nextHeadBoundary: number): void => {
      shiftHeadBoundary = isCircular
        ? Math.max(shiftAnchorBoundary! - total, Math.min(shiftAnchorBoundary! + total, nextHeadBoundary))
        : Math.max(0, Math.min(total, nextHeadBoundary));
      const lo = Math.min(shiftAnchorBoundary!, shiftHeadBoundary);
      const hi = Math.max(shiftAnchorBoundary!, shiftHeadBoundary) - 1;
      const options = { keyboardExtension: true };
      if (shiftHeadBoundary === shiftAnchorBoundary) {
        const caret = clampOrWrap(shiftAnchorBoundary);
        applySelection(caret, caret, { ...options, kind: "cursor" });
      } else if (hi >= total) {
        applySelection(lo, total - 1, { ...options, wrapTail: { lo: 0, hi: hi % total } });
      } else if (hi < 0) {
        applySelection(lo + total, hi + total, options);
      } else if (lo < 0) {
        applySelection(clampOrWrap(lo), total - 1, { ...options, wrapTail: { lo: 0, hi } });
      } else {
        applySelection(lo, hi, options);
      }
      scrollOffset(clampOrWrap(shiftHeadBoundary));
    };

    const activeShiftRowOffset = (): number => {
      if (shiftHeadBoundary === null) return hasSel ? curEnd : 0;
      const headBase = shiftAnchorBoundary !== null && shiftHeadBoundary > shiftAnchorBoundary
        ? shiftHeadBoundary - 1
        : shiftHeadBoundary;
      return clampOrWrap(headBase);
    };

    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const delta = e.key === "ArrowLeft" ? -1 : 1;
      if (e.shiftKey && hasSel) {
        ensureShiftSelectionBoundaries();
        applyShiftBoundarySelection(shiftHeadBoundary! + delta);
      } else {
        // Move cursor (single-base selection).
        const base = hasSel ? clampOrWrap(curEnd + delta) : 0;
        selState.anchorOffset = base;
        applySelection(base, base, { kind: "cursor" });
        scrollOffset(base);
      }
      return;
    }

    if (e.key === "Home" || e.key === "End") {
      if (e.shiftKey && hasSel) {
        ensureShiftSelectionBoundaries();
        const refOffset = activeShiftRowOffset();
        const row = rowForOffset(refOffset);
        const rowFirst = row ? row.rangeOffset : 0;
        const rowLast = row ? row.rangeOffset + row.bases.length - 1 : 0;
        const lapOffset = isCircular
          ? (shiftHeadBoundary! < 0 ? -total : shiftHeadBoundary! > total ? total : 0)
          : 0;
        const targetBoundary = lapOffset + (e.key === "Home" ? rowFirst : rowLast + 1);
        applyShiftBoundarySelection(targetBoundary);
      } else {
        const refOffset = shiftHeadBoundary !== null ? activeShiftRowOffset() : (hasSel ? curEnd : 0);
        const row = rowForOffset(refOffset);
        const rowFirst = row ? row.rangeOffset : 0;
        const rowLast = row ? row.rangeOffset + row.bases.length - 1 : 0;
        const target = e.key === "Home" ? rowFirst : rowLast;
        selState.anchorOffset = target;
        applySelection(target, target, { kind: "cursor" });
        scrollOffset(target);
      }
    }
  });

  root.addEventListener("paste", (event: ClipboardEvent) => {
    if (!sequenceRootOwnsFocus(event) || !renderOpts.onApplySequenceEdit) return;
    const raw = event.clipboardData?.getData("text/plain") ?? "";
    if (!raw) return;
    event.preventDefault();
    const { sanitized, invalidChars } = normalizeSequenceEditInput(raw);
    if (invalidChars.length > 0) {
      renderOpts.onNotice?.(`Paste contains invalid DNA characters: ${invalidChars.join(", ")}.`);
      return;
    }
    if (sanitized.length === 0) {
      renderOpts.onNotice?.("Paste does not contain any DNA bases.");
      return;
    }
    const selection = getSelectionSnapshot();
    if (!selection || selState.dragging) return;
    const position = keyboardEdit.cursor ?? selection.absStart;
    if (selection.isCaret || keyboardEdit.cursor !== null) {
      const afterEnd = position > (keyboardEdit.pendingLength ?? layout.plasmid.length);
      keyboardEdit.cursor = position + sanitized.length;
      queueKeyboardSequenceEdit({
        intent: afterEnd ? "insert-after" : "insert-before",
        absStart: afterEnd ? position - 1 : position,
        absEnd: afterEnd ? position - 1 : position,
        replacement: sanitized,
        cursorEdit: true,
        cursorAfter: keyboardEdit.cursor,
      });
    } else {
      const request = typedReplaceRequest({ topology: layout.plasmid.topology, length: keyboardEdit.pendingLength ?? layout.plasmid.length }, selection.absStart, selection.absEnd, sanitized);
      // The typing helper advances one base; paste advances the full input.
      request.cursorAfter += sanitized.length - 1;
      keyboardEdit.cursor = request.cursorAfter;
      queueKeyboardSequenceEdit(request);
    }
  });

  // ── partial chip-track refresh callbacks ──────────────────────
  // Exposed to the chip layer so individual track toggles can update only the
  // affected DOM elements in materialized rows, avoiding full DOM teardown.

  if (renderOpts.onChipPartialRefreshReady) {
    /**
     * Helper: find the insertion point BEFORE the GC track/legend in a row,
     * after the complement line. Translation/ORF elements live in this gap.
     */
    function insertBeforeGc(rowEl: HTMLElement, newEl: HTMLElement): void {
      const gcLegend = rowEl.querySelector(".molbio-seq-gc-legend");
      const gcTrack = rowEl.querySelector(".molbio-seq-gc-track");
      const anchor = gcLegend ?? gcTrack ?? null;
      rowEl.insertBefore(newEl, anchor);
    }

    function hasMatchingRowGeometry(newLayout: LinearLayout): boolean {
      return newLayout.rows.length === layout.rows.length
        && newLayout.options.wrap === layout.options.wrap
        && newLayout.rangeStart === layout.rangeStart
        && newLayout.rangeEnd === layout.rangeEnd
        && newLayout.plasmid.topology === layout.plasmid.topology
        && newLayout.plasmid.sequence === layout.plasmid.sequence;
    }

    /**
     * The translation toggle is CSS-only: translation DOM is always built in
     * renderRow(), and visibility follows data-active-tracks~="translation" on
     * seqContainer, which the caller sets through updateTrackVisibility().
     * A frame change still re-renders the rows, because the amino acids change.
     */
    function refreshTranslation(): void {
      // CSS data-active-tracks handles show/hide; the row heights are measured again.
      invalidateRowHeights();
    }

    /** Re-render the restriction site track in all materialized rows. */
    function refreshRestriction(newLayout: LinearLayout): boolean {
      if (!hasMatchingRowGeometry(newLayout)) return false;
      // Future virtual rows read the mounted layout. Merge only cutter data
      // because a separately computed track may have arrived in the meantime.
      const { restriction, precomputedRestrictionSites, reserveRestrictionTrack } = newLayout.options;
      layout.options = { ...layout.options, restriction, precomputedRestrictionSites, reserveRestrictionTrack };
      for (let i = 0; i < layout.rows.length; i++) {
        layout.rows[i].restrictionSites = newLayout.rows[i].restrictionSites;
      }

      vrm.forEachMaterialized(rebuildMaterializedRestrictionTrack);
      return true;
    }

    /** Rebuild one built row's enzyme track from the mounted layout and metrics. */
    function rebuildMaterializedRestrictionTrack(idx: number): void {
      const { restriction, reserveRestrictionTrack } = layout.options;
      const cache = rowInteractionCache[idx];
      if (!cache) return;
      const rowEl = cache.rowEl;
      const rowContainer = rowContainers[idx] ?? rowEl.parentElement ?? rowEl;
      // The host's selection counts as a fresh row's does, so a site selected
      // while its name was not drawn is not folded when the names arrive.
      const prioritySiteIds = restrictPrioritySiteIds(rowEl, renderOpts.selectedRestrictionSiteId?.());
      // Remove old restriction track.
      rowEl.querySelectorAll<HTMLElement>(".molbio-seq-restrict-track").forEach((el) => {
        disposeRestrictionTrack(el);
        el.remove();
      });
      cache.restrictTrackEl = null;

      const row = layout.rows[idx];
      if (!row) {
        recordRowHeight(idx, rowContainer);
        return;
      }
      const numCols = row.bases.length;
      const existingCanvas = rowEl.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");

      const isActive = restriction !== undefined &&
        (Array.isArray(restriction)
          ? restriction.length > 0
          : true);
      if (!isActive) {
        removeRestrictionCutMarks(rowEl, restrictionCutIndex);
        if (cache.restrictionMarks) cache.restrictionMarks.length = 0;
        recordRowHeight(idx, rowContainer);
        return;
      }

      const rowMarks: HTMLElement[] = [];
      refreshRestrictionCutMarks(rowEl, row, existingCanvas ?? undefined, restrictionCutIndex, rowMarks);
      cache.restrictionMarks = rowMarks;
      const restrictTrack = buildRestrictTrack(row.restrictionSites, numCols, metrics, existingCanvas ?? undefined, reserveRestrictionTrack, prioritySiteIds);
      cache.restrictTrackEl = restrictTrack;
      if (!restrictTrack) {
        if (rowMarks.length) renderOpts.onRestrictionRowBuilt?.(rowEl);
        recordRowHeight(idx, rowContainer);
        return;
      }

      // Insert directly above the bases, as a full row build does, so enzyme
      // labels stay on the top strand after partial chip refreshes.
      const anchor = rowEl.querySelector(":scope > .molbio-seq-bases-wrapper")
        ?? rowEl.querySelector(":scope > .molbio-seq-bases-line");
      rowEl.insertBefore(restrictTrack, anchor);
      renderOpts.onRestrictionRowBuilt?.(rowEl);
      if (existingCanvas) scheduleCanvasOverlayRealignment(existingCanvas, rowEl);
      recordRowHeight(idx, rowContainer);
    }

    /** Re-render the independent ORF row (translation off, or CDS mode). */
    function refreshOrfs(newLayout: LinearLayout): boolean {
      if (!hasMatchingRowGeometry(newLayout)) return false;
      const { showOrfs, precomputedOrfs } = newLayout.options;
      layout.options = { ...layout.options, showOrfs, precomputedOrfs };
      for (let i = 0; i < layout.rows.length; i++) {
        layout.rows[i].orfSegments = newLayout.rows[i].orfSegments;
      }
      vrm.forEachMaterialized((idx) => {
        const cache = rowInteractionCache[idx];
        if (!cache) return;
        const rowEl = cache.rowEl;
        // Remove old standalone ORF rows.
        rowEl.querySelectorAll(".molbio-seq-orf-standalone").forEach((el) => el.remove());

        const row = layout.rows[idx];
        if (!row) return;

        if (row.orfSegments && row.orfSegments.length > 0 &&
            (newLayout.options.translation == null || newLayout.options.cdsTranslation)) {
          const PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;
          const orfStandaloneRow = document.createElement("div");
          orfStandaloneRow.className = "molbio-seq-orf-standalone";
          for (const seg of row.orfSegments) {
            const box = document.createElement("div");
            box.className = "molbio-seq-orf-box " +
              (seg.strand === 1 ? "molbio-seq-orf-box--forward" : "molbio-seq-orf-box--reverse");
            const cols = seg.rowEndCol - seg.rowStartCol + 1;
            box.style.cssText = [
              `left: ${(PREFIX_CHARS + seg.rowStartCol) * CHAR_EM}ch`,
              `width: ${cols * CHAR_EM}ch`,
              "top: 0",
            ].join(";");
            const previewProtein = seg.protein.length > 20
              ? seg.protein.slice(0, 20) + "…"
              : seg.protein;
            const orfSummary = `ORF: ${seg.lengthAa} aa, frame ${displayFrameLabel(seg.frameLabel)}, ${previewProtein}`;
            box.dataset.orfSummary = orfSummary;
            box.setAttribute("aria-label", orfSummary);
            orfStandaloneRow.appendChild(box);
          }
          // Insert after complement line, before GC track.
          insertBeforeGc(rowEl, orfStandaloneRow);
        }
      });
      invalidateRowHeights();
      return true;
    }

    /**
     * Swap the feature-track section between "inline" overlay and "track" mode.
     * Removes the existing feature-track / bases-wrapper structure and re-builds
     * it with the new layout mode in every materialized row.
     */
    function refreshInlineLayout(
      featureLayout: "inline" | "track",
      newLayout: LinearLayout,
    ): void {
      if (!hasMatchingRowGeometry(newLayout)) return;
      // Rows materialized later also need the selected display mode.
      effectiveRenderOpts = { ...effectiveRenderOpts, featureLayout };
      layout.options = { ...layout.options, showFeatures: newLayout.options.showFeatures };
      for (let i = 0; i < layout.rows.length; i++) {
        layout.rows[i].featureSegments = newLayout.rows[i].featureSegments;
      }
      const isInline = featureLayout === "inline";
      vrm.forEachMaterialized((idx) => {
        const cache = rowInteractionCache[idx];
        if (!cache) return;
        const rowEl = cache.rowEl;

        const row = newLayout.rows[idx];
        if (!row) return;
        const numCols = row.bases.length;

        // Feature tracks own resize-handle pointer listeners and capture. Tear
        // those down before removing the old track, then reuse the same set for
        // any handles rebuilt below so row recycling still has one owner.
        cache.featureDisposers?.forEach((dispose) => dispose());
        cache.featureDisposers?.clear();

        // Remove existing feature track and/or bases wrapper.
        rowEl.querySelectorAll(
          ".molbio-seq-feature-track, .molbio-seq-bases-wrapper"
        ).forEach((el) => el.remove());
        // Also remove the bare bases-line if it's a direct child (track mode).
        const bareBasesLine = rowEl.querySelector(
          ":scope > .molbio-seq-bases-line"
        );
        if (bareBasesLine) bareBasesLine.remove();

        // The bases-line element is stored in the interaction cache.
        const basesLine = cache.baseLineEl;
        if (!basesLine) return;

        // The ruler separates feature annotations from strand rows. Feature
        // tracks insert before it; bases/wrappers insert after it and before
        // the complement line.
        const ruler = rowEl.querySelector(".molbio-seq-ruler") as Node | null;
        const complementLine = rowEl.querySelector(".molbio-seq-complement-line") as Node | null;

        const existingCanvasInline = cache.canvasEl ?? basesLine.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");
        if (isInline && newLayout.options.showFeatures && row.featureSegments.length > 0) {
          const seqWrapper = document.createElement("div");
          seqWrapper.className = "molbio-seq-bases-wrapper";
          seqWrapper.appendChild(basesLine);
          const featureOverlay = buildFeatureTrack(
            row.featureSegments, numCols, row, newLayout, applySelection,
            { ...renderOpts, featureLayout: "inline" },
            metrics,
            existingCanvasInline ?? undefined,
            cache.featureDisposers,
          );
          seqWrapper.appendChild(featureOverlay);
          rowEl.insertBefore(seqWrapper, complementLine);
        } else {
          // Track mode (or inline with no features).
          if (newLayout.options.showFeatures && row.featureSegments.length > 0) {
            const featureTrack = buildFeatureTrack(
              row.featureSegments, numCols, row, newLayout, applySelection,
              { ...renderOpts, featureLayout: "track" },
              metrics,
              existingCanvasInline ?? undefined,
              cache.featureDisposers,
            );
            rowEl.insertBefore(featureTrack, ruler ?? complementLine);
          }
          rowEl.insertBefore(basesLine, complementLine);
        }
        syncSelectedFeatureBoxes(rowEl);
      });
      invalidateRowHeights();
    }

    /**
     * Repaint all materialized canvas rows after CSS-only strand/rail chips
     * change. Canvas pixels do not respond to data-active-tracks until redrawn,
     * so carry the lower-strand visibility into every repaint patch.
     */
    function refreshGcCanvasRows(options: { visibleOnly?: boolean } = {}): void {
      const complementVisible = readActiveTrackFlag("complement", layout.options.complement);
      const gcVisible = readActiveTrackFlag("gc", layout.options.gc);
      const trackHeightChanged =
        complementVisible !== lastTrackComplementVisible
        || gcVisible !== lastTrackGcVisible;
      if (trackHeightChanged) {
        lastTrackComplementVisible = complementVisible;
        lastTrackGcVisible = gcVisible;
        invalidateRowHeights();
      }
      repaintMaterializedCanvasRows(
        options.visibleOnly ? (idx) => visibleRowIndices.has(idx) : undefined,
      );
      if (trackHeightChanged && effectiveRenderOpts.useCanvasRenderer) {
        queueRendererRaf(() => {
          if (renderDisposed) return;
          vrm.forEachMaterialized((idx) => {
            const row = rowContainers[idx];
            if (row) recordRowHeight(idx, row);
          });
        });
      }
    }

    /**
     * New base-cell width or fonts: fit feature names again in place, and repack
     * enzyme names only when the width reserved for them no longer suits the new
     * letter size: too narrow (names would touch), or wider than the default
     * letter size needs (extra lanes). Zooming in above the default size never
     * repacks. Runs once per settled zoom, never per zoom step. Returns whether
     * enzyme tracks were rebuilt, so the host can mark its selected site again.
     */
    function refreshFeatureNameMetrics(featureNameCellPx?: number): boolean {
      if (renderDisposed) return false;
      const cellPx = featureNameCellPx === undefined ? metrics.featureNameCellPx : validFeatureNameCellPx(featureNameCellPx);
      const font = cellPx === null ? null : resolveFeatureNameFont(container);
      const isWorkbench = renderOpts.density === "workbench" || renderOpts.surface === "workbench";
      const packed = metrics.restrictLabelColsPerChar;
      let colsPerChar = packed;
      if (isWorkbench) {
        const needed = workbenchRestrictLabelColsPerChar(cellPx ?? undefined);
        const roomiest = Math.max(needed, workbenchRestrictLabelColsPerChar(undefined));
        colsPerChar = Math.min(Math.max(packed, needed), roomiest);
      }
      const lanesChanged = Math.abs(colsPerChar - packed) > 1e-9;
      metrics.featureNameCellPx = cellPx;
      metrics.featureNameFont = font;
      metrics.restrictLabelColsPerChar = colsPerChar;
      let rebuilt = false;
      vrm.forEachMaterialized((idx) => {
        const cache = rowInteractionCache[idx];
        if (!cache) return;
        refitFeatureLabels(cache.rowEl, metrics);
        if (!lanesChanged) return;
        rebuildRestrictionTrackKeepingFocus(idx);
        rebuilt = true;
      });
      return rebuilt;
    }

    /**
     * Rebuild one row's enzyme track. A focused enzyme name keeps focus; a name that
     * now sits in the row's "+N more" chip hands focus to that chip. Focus on the
     * chip or in its open list stays on the rebuilt chip, or on the row's first name
     * when nothing is folded any more.
     */
    function rebuildRestrictionTrackKeepingFocus(idx: number): void {
      const cache = rowInteractionCache[idx];
      if (!cache) return;
      const active = cache.rowEl.ownerDocument.activeElement;
      const focusInRow = active instanceof HTMLElement && cache.rowEl.contains(active);
      const focusedSiteId = focusInRow
        ? active.closest<HTMLElement>(".molbio-seq-restrict-label, .molbio-seq-restrict-overflow-option")?.dataset.restrictId
        : undefined;
      const focusInOverflow = focusInRow
        && active.closest(".molbio-seq-restrict-overflow, .molbio-seq-restrict-overflow-popover") !== null;
      rebuildMaterializedRestrictionTrack(idx);
      if (focusedSiteId || focusInOverflow) {
        const track = rowInteractionCache[idx]?.restrictTrackEl;
        const target = focusedSiteId
          ? track?.querySelector<HTMLElement>(`.molbio-seq-restrict-label[data-restrict-id="${cssEscape(focusedSiteId)}"]`)
          : undefined;
        const chip = track?.querySelector<HTMLElement>(":scope > .molbio-seq-restrict-overflow");
        const shown = target && target.style.display !== "none"
          ? target
          : chip ?? (focusInOverflow
            ? Array.from(track?.querySelectorAll<HTMLElement>(".molbio-seq-restrict-label[data-restrict-id]") ?? []).find((label) => label.style.display !== "none")
            : undefined);
        shown?.focus({ preventScroll: true });
      }
    }

    /**
     * Rebuild the enzyme track of the built row that holds `el`, so a site just
     * selected from the row's "+N more" list gets its own lane. Returns whether a
     * row was rebuilt.
     */
    function rebuildRestrictionRowOf(el: Element): boolean {
      if (renderDisposed) return false;
      const rowContainer = el.closest<HTMLElement>(".molbio-seq-row-container");
      const idx = rowContainer ? Number(rowContainer.dataset.rowIdx) : Number.NaN;
      if (!Number.isInteger(idx) || !rowInteractionCache[idx]?.rowEl.contains(el)) return false;
      rebuildRestrictionTrackKeepingFocus(idx);
      return true;
    }

    renderOpts.onChipPartialRefreshReady({
      refreshFeatureNameMetrics,
      rebuildRestrictionRowOf,
      refreshTranslation,
      refreshRestriction,
      refreshOrfs,
      refreshInlineLayout,
      refreshGcCanvasRows,
    });
  }

  // Return cleanup function so callers can disconnect the IntersectionObserver
  // and any other resources before tearing down the DOM for a rerender.
  const dispose = () => {
    if (renderDisposed) return;
    renderDisposed = true;
    // A host that swaps renderers, at once or after a debounce, removes the
    // picker the keyboard is on. Hand the focus to the replacement picker.
    if (sharedActionPanelState && actionBarNodes.translationTrackSelect.ownerDocument.activeElement === actionBarNodes.translationTrackSelect) {
      sharedActionPanelState.restoreFocusToTrackSelect = true;
    }
    linearRenderDisposers.delete(container);
    releaseFindScope();
    // Cancellation is best-effort in browsers and intentionally a no-op in a
    // few deterministic hosts, so the queued callbacks also check
    // renderDisposed before touching this renderer's state.
    cancelRendererTasks();
    // Cancel both state-paint frames before disposing their DOM.  The
    // renderDisposed guard above protects us if a host invokes a callback
    // after cancellation (or if cancellation races the frame dispatcher).
    if (selectionPaintRaf !== 0) {
      cancelAnimationFrame(selectionPaintRaf);
      selectionPaintRaf = 0;
    }
    if (actionBarUpdateRaf !== 0) {
      cancelAnimationFrame(actionBarUpdateRaf);
      actionBarUpdateRaf = 0;
    }
    pendingScrollportMaterialize = false;
    if (sheetLayoutRaf !== 0) {
      cancelOverlayAnimationFrame(sheetLayoutRaf);
      sheetLayoutRaf = 0;
    }
    if (sheetRevealRaf !== 0) {
      cancelOverlayAnimationFrame(sheetRevealRaf);
      sheetRevealRaf = 0;
    }
    const keepingFloatingSheet = Boolean(
      sharedActionPanelState
      && (sharedActionPanelState.translationIntent
        || (sharedActionPanelState.editIntent && sharedActionPanelState.editIntent !== "delete")),
    );
    if (usesFloatingSheet && !keepingFloatingSheet) {
      sequenceScrollEl.style.removeProperty(SHEET_ROOM_VAR);
    }
    // The host may remove the entire workbench leaf without going through a
    // subsequent render.  Dispose minimap observers/listeners directly rather
    // than relying on the DOM-removal custom event (which is not automatic).
    if (minimapEl) disposeMiniMapElement(minimapEl);
    actionBarNodes.disposeOverflowPopover();
    nativeSequenceMenu?.hide?.();
    nativeSequenceMenu = null;
    sequenceStackPickers.get(root)?.close();
    // Context menus are intentionally body-mounted so they can escape pane
    // clipping. Their document capture listeners therefore outlive `root`
    // unless the owning renderer explicitly closes them here.
    if (_activeContextMenuOwner === root) {
      _activeContextMenuCleanup?.();
    }
    root.removeEventListener("molbio:materialize-visible-rows", materializeVisibleRowsListener);
    container.removeEventListener("molbio:sequence-zoom", sequenceZoomListener);
    disposeDprListener?.();
    disposeDprListener = null;
    if (zoomOffscreenRepaintRaf !== 0) {
      cancelOverlayAnimationFrame(zoomOffscreenRepaintRaf);
      zoomOffscreenRepaintRaf = 0;
    }
    observer.disconnect();
    scrollportResizeObserver?.disconnect();
    scrollportResizeObserver = undefined;
    rowResizeObserver?.disconnect();
    rowResizeObserverIndices.clear();
    canvasObserverHub.disconnect();
    if (visibleFallbackRaf !== 0) {
      cancelOverlayAnimationFrame(visibleFallbackRaf);
      visibleFallbackRaf = 0;
    }
    if (visibleFallbackTimer !== null) {
      cancelRendererTimeout(visibleFallbackTimer);
      visibleFallbackTimer = null;
    }
    if (rowHeightFlushTimer !== null) {
      cancelRendererTimeout(rowHeightFlushTimer);
      rowHeightFlushTimer = null;
    }
    if (_srScrollDebounceTimer !== null) {
      cancelRendererTimeout(_srScrollDebounceTimer);
      _srScrollDebounceTimer = null;
    }
    sequenceScrollEl.removeEventListener("scroll", scheduleScrollSRUpdate);
    sequenceScrollEl.removeEventListener("scroll", clearRestrictionHoverDecorations);
    sequenceScrollEl.removeEventListener("scroll", syncScrollportScrollTop);
    revealSettleToken++;
    for (const type of revealSettleStopEvents) {
      sequenceScrollEl.removeEventListener(type, stopRevealSettle, { capture: true });
    }
    // remove the custom-event listeners bound on the PERSISTENT
    // container. The container survives rerenders (only its children are
    // cleared), so without this every rerender would leave another live set
    // bound to a stale closure → N× duplicate fires for jump / feature-select /
    // reveal / scroll-to-offset dispatches. cleanupRender?.() runs at the start
    // of each rerender (and on teardown), so removing them here keeps exactly
    // one live listener per type at steady state and zero after teardown.
    container.removeEventListener("molbio-scroll-to-offset", onScrollToOffset);
    container.removeEventListener("molbio-jump-to-offset", onJumpToOffset);
    container.removeEventListener("molbio-select-range", onSelectRange);
    container.removeEventListener("molbio-select-feature", onSelectFeature);
    container.removeEventListener("molbio-reveal-feature", onRevealFeature);
    container.removeEventListener("molbio-clear-selection", onClearSelectionEvent);
    clickScrollRestorer.cancel();
    root.removeEventListener("mousedown", onRootHotspotMouseDown);
    root.removeEventListener("focusin", onRootFocusIn);
    root.removeEventListener("focusout", onRootFocusOut);
    root.removeEventListener("pointerdown", onRootFocusPointerDown, true);
    root.removeEventListener("keydown", onRootFocusKeyDown, true);
    endPointerFocus();
    root.removeEventListener("blur", onRootBlur);
    syncRootFocusVisibleClass(true);
    root.removeEventListener("pointermove", clearRootHoverLabel);
    root.removeEventListener("pointerup", onRootPointerUp);
    disarmPassiveClearClickSuppression(selState);
    // Dispose every live row before releasing the pool.  This removes document
    // drag listeners, per-canvas observers, queued paint frames, and context
    // listeners whose closures otherwise retain a detached workspace.
    vrm.forEachMaterialized((idx) => {
      const cache = rowInteractionCache[idx];
      const row = cache?.rowEl;
      if (cache?.restrictTrackEl) {
        disposeRestrictionTrack(cache.restrictTrackEl);
        cache.restrictTrackEl = null;
      }
      if (cache?.restrictionMarks && cache.restrictionMarks.length > 0) {
        for (const mark of cache.restrictionMarks) restrictionCutIndex.remove(mark);
        cache.restrictionMarks.length = 0;
      }
      cache?.dispose?.();
      if (!row) return;
      for (const track of Array.from(row.querySelectorAll<HTMLElement>(".molbio-seq-restrict-track"))) {
        disposeRestrictionTrack(track);
      }
      for (const canvas of Array.from(row.querySelectorAll<HTMLCanvasElement>(".molbio-seq-canvas"))) {
        disposeCanvasLifecycle(canvas);
        if (renderOpts.canvasPool && canvasPool.length < CANVAS_POOL_MAX) {
          canvas.remove();
          canvasPool.push(canvas);
        }
      }
    });
    for (const canvas of canvasPool) disposeCanvasLifecycle(canvas);
    protectedSelectionRows.clear();
    if (!renderOpts.canvasPool) canvasPool.length = 0;
  };
  linearRenderDisposers.set(container, dispose);
  return dispose;
}

// ────────────────────────────────────────────────────────────────────────────
// Canvas row builder (hybrid)
// ────────────────────────────────────────────────────────────────────────────

/** An element's content-box width, as its ResizeObserver would report it. */
function contentBoxWidth(el: HTMLElement | null): number {
  if (!el?.isConnected) return 0;
  const style = getComputedStyle(el);
  return el.getBoundingClientRect().width
    - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0)
    - (Number.parseFloat(style.borderLeftWidth) || 0) - (Number.parseFloat(style.borderRightWidth) || 0);
}

interface CanvasPaintBatchEntry {
  lineHeight: number;
  font: string;
  activeTracksValue: string | null;
  activeTracks: string[];
  palette: CanvasRowPalette;
}

const resolveCanvasFont = (style: CSSStyleDeclaration | null): string => {
  if (!style) return "12px monospace";
  try {
    const fontSize = style.getPropertyValue("--molbio-seq-font-size").trim()
      || style.fontSize
      || "12px";
    const fontFamily = style.getPropertyValue("--font-monospace").trim()
      || style.fontFamily
      || "monospace";
    const fontWeight = style.fontWeight && style.fontWeight !== "400" ? `${style.fontWeight} ` : "";
    return `${fontWeight}${fontSize} ${sequenceCanvasFontFamily(fontFamily)}`;
  } catch {
    return "12px monospace";
  }
};

const resolveCanvasLineHeight = (style: CSSStyleDeclaration | null): number => {
  if (!style) return 20;
  try {
    const lineHeight = Number.parseFloat(style.lineHeight);
    if (Number.isFinite(lineHeight) && lineHeight > 0) return Math.ceil(lineHeight);
    const height = Number.parseFloat(style.height);
    if (Number.isFinite(height) && height > 0) return Math.ceil(height);
  } catch { /* fallback below */ }
  return 20;
};

let activeCanvasPaintBatch: Map<Element | null, Map<string, CanvasPaintBatchEntry>> | null = null;

function withCanvasPaintBatch<T>(fn: () => T): T {
  const previous = activeCanvasPaintBatch;
  activeCanvasPaintBatch = new Map();
  try {
    return fn();
  } finally {
    activeCanvasPaintBatch = previous;
  }
}

function resolveCanvasPaintBatch(
  baseLine: HTMLElement,
  canvas: HTMLCanvasElement,
  seqContainerHint: HTMLElement | undefined,
  theme: "default" | "mono" | "freshtech",
): CanvasPaintBatchEntry | null {
  if (!activeCanvasPaintBatch) return null;
  const seqContainer = (seqContainerHint && seqContainerHint.contains(canvas))
    ? seqContainerHint
    : canvas.closest<HTMLElement>(".molbio-seq-container");
  const scopeKey: Element | null = seqContainer ?? baseLine.closest(".molbio-seq-root");
  let byTheme = activeCanvasPaintBatch.get(scopeKey);
  if (!byTheme) {
    byTheme = new Map();
    activeCanvasPaintBatch.set(scopeKey, byTheme);
  }
  const existing = byTheme.get(theme);
  if (existing) return existing;

  let baseLineStyle: CSSStyleDeclaration | null;
  try {
    baseLineStyle = getComputedStyle(baseLine);
  } catch {
    baseLineStyle = null;
  }
  const activeTracksValue = seqContainer?.getAttribute("data-active-tracks") ?? null;
  const entry: CanvasPaintBatchEntry = {
    lineHeight: resolveCanvasLineHeight(baseLineStyle),
    font: resolveCanvasFont(baseLineStyle),
    activeTracksValue,
    activeTracks: activeTracksValue?.split(/\s+/).filter(Boolean) ?? [],
    palette: resolveCanvasRowPalette(canvas, theme),
  };
  byTheme.set(theme, entry);
  return entry;
}

// Batch reads/backing-store allocation, font assignments, DOM writes, then
// drawing. Interleaving size writes with font assignments forces per-row
// style recalculation, and interleaving them with fillText forces per-row layout.
const pendingCanvasPaints = new Map<HTMLCanvasElement, () => { allocate(): void; setFont(): void; size(): void; paint(): void } | undefined>();
let canvasPaintFrame = 0;
function flushCanvasPaints(): void {
  if (canvasPaintFrame !== 0) {
    cancelOverlayAnimationFrame(canvasPaintFrame);
    canvasPaintFrame = 0;
  }
  const pending = [...pendingCanvasPaints.values()];
  pendingCanvasPaints.clear();
  const paints = withCanvasPaintBatch(() => pending.map(prepare => prepare()));
  for (const paint of paints) paint?.allocate();
  for (const paint of paints) paint?.setFont();
  for (const paint of paints) paint?.size();
  for (const paint of paints) paint?.paint();
}

/**
 * Build the canvas-rendered substitute for `buildBasesLine` + `buildComplementLine`.
 *
 * Creates a `<div class="molbio-seq-bases-line">` container that holds a single
 * `<canvas>` element.  Painting waits for a measured width and the batched row frame.
 * A `repaintRow` closure is returned so that selection/search changes can trigger
 * incremental repaints without a full row rebuild.
 *
 * @returns An object with the container div, a dummy SequenceLineBuildResult-
 *   compatible shape (empty span arrays), and the repaintRow closure + canvasEl.
 */
function buildCanvasRow(
  row: LinearRow,
  selState: SelectionState,
  renderOpts: RenderLinearOptions,
  complementVisible: boolean,
  currentSearchHighlights: RowSearchHighlight[],
  /** off-DOM canvas pool for recycling canvas elements. Pop to reuse, clear before use. */
  canvasPool?: HTMLCanvasElement[],
  vHooks?: VirtualizationHooks,
  rowMarks?: HTMLElement[],
  /** Print the last base's number after it (the last row, when no ruler number marks that base). */
  endNumber = false,
): CanvasRowBuildResult {
  // Base line container — same class as the DOM renderer so CSS rules apply.
  const baseLine = document.createElement("div");
  baseLine.className = "molbio-seq-bases-line molbio-seq-hit-lane molbio-seq-canvas-row";
  const rowLabel = `Top strand ${row.startBase}..${row.endBase}: ${row.bases}`;
  setPassiveSequenceLabel(baseLine, rowLabel, { srOnly: true });

  // attempt to reuse a pooled canvas element to avoid repeated GPU texture allocations.
  // Pooled canvases are detached (removed from DOM) by virtualizeRow; we only reuse the element,
  // not any wrapper div structure (overlay positioning must be fresh each time).
  let canvas: HTMLCanvasElement;
  if (canvasPool && canvasPool.length > 0) {
    // Reused canvases retain dataset values. Clear charWidth before overlays read it.
    canvas = canvasPool.pop()!;
    delete canvas.dataset.charWidth;
    // A pooled canvas may still have observers/listeners whose callbacks close
    // over the previous row. Dispose those before assigning it to a new row.
    disposeCanvasLifecycle(canvas);
    for (const attribute of Array.from(canvas.attributes)) {
      if (attribute.name.startsWith("data-")) canvas.removeAttribute(attribute.name);
    }
    // The previous row's pixel size does not carry over.
    canvas.removeAttribute("style");
    // Detach any stale parent reference and clear residual paint.
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  } else {
    canvas = document.createElement("canvas");
  }
  canvas.className = "molbio-seq-canvas";
  canvas.style.height = complementVisible ? "2.92em" : "1.46em";
  baseLine.appendChild(canvas);

  // caret overlay for zero-length (click) selection.
  // Absolutely positioned thin vertical line; hidden until selection places it.
  const caretOverlay = document.createElement("div");
  caretOverlay.className = "molbio-seq-canvas-caret";
  baseLine.appendChild(caretOverlay);
  appendCanvasRestrictionCutMarks(baseLine, row, canvas, vHooks?.restrictionCutIndex, rowMarks);

  // The complement line is kept as a zero-height placeholder so the DOM
  // structure expected by renderRow (which always appends complementResult.line)
  // is preserved.  In canvas mode the complement is painted onto the same canvas.
  const complementLine = document.createElement("div");
  complementLine.className = "molbio-seq-complement-line molbio-seq-canvas-complement-placeholder";
  const compRowLabel = `Complement strand ${row.startBase}..${row.endBase}: ${complementSeq(row.bases)}`;
  const complementSrLabel = document.createElement("span");
  complementSrLabel.className = "molbio-sr-only molbio-seq-sr-label molbio-seq-canvas-complement-label";
  complementSrLabel.textContent = compRowLabel;
  baseLine.appendChild(complementSrLabel);

  const theme = renderOpts.featureLayout === "inline"
    ? (renderOpts as { theme?: "default" | "mono" | "freshtech" }).theme ?? "default"
    : "default";

  // Supplied by the base line's ResizeObserver. Painting and repainting rows
  // uses this cached size so a click or reveal frame never has to measure DOM.
  let measuredCanvasCssWidth = 0;
  let liveRepaintPatch: CanvasRowRepaintPatch = {
    selLo: selState.startOffset >= 0 ? Math.min(selState.startOffset, selState.endOffset) : -1,
    selHi: selState.startOffset >= 0 ? Math.max(selState.startOffset, selState.endOffset) : -1,
    selTailLo: selState.wrapTail?.lo ?? -1,
    selTailHi: selState.wrapTail?.hi ?? -1,
    searchHighlights: currentSearchHighlights,
    hoverBands: [],
    complementVisible,
  };

  const rememberRepaintPatch = (patch: CanvasRowRepaintPatch): void => {
    liveRepaintPatch = {
      ...liveRepaintPatch,
      ...patch,
      searchHighlights: patch.searchHighlights ?? liveRepaintPatch.searchHighlights,
      hoverBands: patch.hoverBands ?? [],
    };
  };

  // Build every paint from the latest state, including updates received before
  // layout has supplied a positive width.
  const buildOpts = (): CanvasRowPaintOptions => {
    const highlights: CanvasRowSearchHighlight[] = liveRepaintPatch.searchHighlights.map(h => ({
      startCol: h.startCol,
      endCol: h.endCol,
      active: h.active,
      continuesBefore: h.continuesBefore,
      continuesAfter: h.continuesAfter,
      hitStart: h.hitStart,
      hitEnd: h.hitEnd,
    }));
    const hoverBands: CanvasRowSearchHighlight[] = (liveRepaintPatch.hoverBands ?? []).map(h => ({
      startCol: h.startCol,
      endCol: h.endCol,
      active: h.active,
    }));

    const batch = resolveCanvasPaintBatch(baseLine, canvas, vHooks?.seqContainer, theme);
    let lineHeight: number;
    let font: string;
    let activeTracksValue: string | null | undefined;
    let activeTracks: string[];
    let palette: CanvasRowPalette | undefined;
    if (batch) {
      lineHeight = batch.lineHeight;
      font = batch.font;
      activeTracksValue = batch.activeTracksValue;
      activeTracks = batch.activeTracks;
      palette = batch.palette;
    } else {
      let baseLineStyle: CSSStyleDeclaration | null;
      try {
        baseLineStyle = getComputedStyle(baseLine);
      } catch {
        baseLineStyle = null;
      }
      lineHeight = resolveCanvasLineHeight(baseLineStyle);
      font = resolveCanvasFont(baseLineStyle);
      const seqContainer = vHooks?.seqContainer && vHooks.seqContainer.contains(canvas)
        ? vHooks.seqContainer
        : canvas.closest<HTMLElement>(".molbio-seq-container");
      activeTracksValue = seqContainer?.getAttribute("data-active-tracks");
      activeTracks = activeTracksValue?.split(/\s+/).filter(Boolean) ?? [];
      palette = undefined;
    }

    const complementIsVisible = activeTracksValue == null
      ? liveRepaintPatch.complementVisible ?? false
      : activeTracks.includes("complement");
    const showGcTrack = activeTracks.includes("gc");

    // GC track Y starts immediately below the base/complement strand lines.
    const totalLines = complementIsVisible ? 2 : 1;
    const gcTrackY = lineHeight * totalLines;
    const gcTrackHeight = 6;

    return {
      cssWidth: measuredCanvasCssWidth,
      charWidth: 0,      // 0 = measure from font
      endNumber,
      lineHeight,
      font,
      complementVisible: complementIsVisible,
      theme,
      selLo: liveRepaintPatch.selLo,
      selHi: liveRepaintPatch.selHi,
      selTailLo: liveRepaintPatch.selTailLo,
      selTailHi: liveRepaintPatch.selTailHi,
      searchHighlights: highlights,
      hoverBands,
      neutralBaseGlyphs: renderOpts.surface === "workbench",
      palette,
      showGcTrack,
      gcCellValues: row.gcTrack,
      gcTrackY,
      gcTrackHeight,
    };
  };

  // Initial paint waits for the base line's ResizeObserver entry. The observer
  // supplies the row width directly, avoiding a synchronous clientWidth read.
  let painted = false;
  let disposed = false;
  let stopResize: (() => void) | null = null;
  let stopIntersect: (() => void) | null = null;
  let paintScheduled = false;
  let repaintPending = true;
  let lastAlignedCharWidth = NaN;
  let lastAlignedLineHeight = NaN;
  let lastAlignedComplementVisible: boolean | null = null;
  let lastPaintedCssWidth = 0;
  let lastPaintedDpr = 0;
  const pendingRafs = new Set<number>();
  const queueCanvasRaf = (callback: () => void): number => {
    let id = 0;
    id = requestOverlayAnimationFrame(() => {
      pendingRafs.delete(id);
      if (disposed) return;
      callback();
    });
    pendingRafs.add(id);
    return id;
  };
  const preparePaint = (): { allocate(): void; setFont(): void; size(): void; paint(): void } | undefined => {
    if (disposed || measuredCanvasCssWidth <= 0 || !repaintPending) return;
    try {
      const opts = buildOpts();
      const prepared = prepareCanvasRow(canvas, row, opts);
      return {
        allocate: () => { if (!disposed) prepared.allocate(); },
        setFont: () => { if (!disposed) prepared.setFont(); },
        // The row's DOM writes, overlays included, go before any row draws.
        size: () => {
          if (disposed) return;
          const charWidth = prepared.size();
          const metricsChanged =
            charWidth !== lastAlignedCharWidth
            || opts.lineHeight !== lastAlignedLineHeight
            || opts.complementVisible !== lastAlignedComplementVisible;
          if (metricsChanged) {
            lastAlignedCharWidth = charWidth;
            lastAlignedLineHeight = opts.lineHeight;
            lastAlignedComplementVisible = opts.complementVisible;
            realignPendingCanvasOverlays(canvas, charWidth);
          }
        },
        paint: () => {
          if (disposed) return;
          try {
            prepared.paint();
            painted = true;
            repaintPending = false;
            lastPaintedCssWidth = Number.isFinite(lastAlignedCharWidth) && lastAlignedCharWidth > 0
              ? canvasRowCssWidth(row, lastAlignedCharWidth, opts.cssWidth, endNumber)
              : (Number.parseFloat(canvas.style.width) || 0);
            lastPaintedDpr = window.devicePixelRatio || 1;
            stopIntersect?.();
            stopIntersect = null;
          } catch (error) {
            painted = false;
            repaintPending = true;
            console.warn("[molbio] canvas row paint failed:", error);
          }
        },
      };
    } catch (err) {
      painted = false;
      repaintPending = true;
      console.warn("[molbio] canvas row paint failed:", err);
    }
  };
  const schedulePaint = (): void => {
    if (disposed || measuredCanvasCssWidth <= 0 || paintScheduled || !repaintPending) return;
    paintScheduled = true;
    pendingCanvasPaints.set(canvas, () => {
      paintScheduled = false;
      return preparePaint();
    });
    if (!canvasPaintFrame) {
      let fired = false;
      const id = requestOverlayAnimationFrame(() => {
        fired = true;
        canvasPaintFrame = 0;
        flushCanvasPaints();
      });
      if (!fired) canvasPaintFrame = id;
    }
  };

  const measure = (cssWidth: number): void => {
    measuredCanvasCssWidth = cssWidth;
    const requiredContentWidth = Number.isFinite(lastAlignedCharWidth) && lastAlignedCharWidth > 0
      ? canvasRowCssWidth(row, lastAlignedCharWidth, cssWidth, endNumber)
      : 0;
    const currentDpr = window.devicePixelRatio || 1;
    if (
      !painted
      || requiredContentWidth <= 0
      || Math.abs(requiredContentWidth - lastPaintedCssWidth) > 0.5
      || currentDpr !== lastPaintedDpr
    ) {
      repaintPending = true;
    }
  };

  const doPaint = (cssWidth = measuredCanvasCssWidth): void => {
    if (disposed || !Number.isFinite(cssWidth) || cssWidth <= 0) return;
    measure(cssWidth);
    schedulePaint();
  };

  /**
   * Paint now instead of a frame after the observers report, so a row the
   * reader is looking at never shows an empty canvas. `cssWidth` is the base
   * line's content width, for a row the observer has not measured yet.
   */
  const paintNow = (cssWidth: number): ReturnType<typeof preparePaint> => {
    if (disposed || !repaintPending) return;
    if (measuredCanvasCssWidth <= 0) {
      if (!Number.isFinite(cssWidth) || cssWidth <= 0) return;
      measure(cssWidth);
    }
    pendingCanvasPaints.delete(canvas);
    paintScheduled = false;
    return preparePaint();
  };

  const observerHub = vHooks?.canvasObservers;
  if (observerHub) {
    stopResize = observerHub.observeResize(baseLine, (width) => {
      if (!disposed) doPaint(width);
    });
    stopIntersect = observerHub.observeIntersect(canvas, () => {
      if (!disposed) doPaint();
    });
    const knownWidth = observerHub.getLastKnownWidth();
    if (knownWidth > 0) {
      doPaint(knownWidth);
    }
  } else {
    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      for (const entry of entries) {
        if (entry.target === baseLine && entry.contentRect.width > 0) {
          doPaint(entry.contentRect.width);
          break;
        }
      }
    });
    ro.observe(baseLine);
    stopResize = () => ro.disconnect();

    if (typeof IntersectionObserver !== "undefined") {
      const io = new IntersectionObserver((entries) => {
        if (disposed) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            doPaint();
            break;
          }
        }
      }, { threshold: 0 });
      io.observe(canvas);
      stopIntersect = () => io.disconnect();
    }
  }

  // Additional rAF fallback for environments where the observers have already
  // delivered a width but their paint was deferred to a later frame.
  queueCanvasRaf(() => {
    if (!painted) schedulePaint();
  });

  const repaintRow = (patch: CanvasRowRepaintPatch): void => {
    if (disposed) return;
    rememberRepaintPatch(patch);
    repaintPending = true;
    schedulePaint();
  };

  // Context loss recovery: re-acquire by resetting `painted` and triggering a fresh paint cycle.
  const onContextLost = (e: Event): void => {
    if (disposed) return;
    e.preventDefault();  // Required to allow context restoration.
    painted = false;
    repaintPending = true;
  };
  const onContextRestored = (): void => {
    if (disposed || measuredCanvasCssWidth <= 0) return;
    // Context has been re-acquired by the browser — repaint current state.
    painted = false;
    repaintPending = true;
    schedulePaint();
  };
  canvas.addEventListener("contextlost", onContextLost);
  canvas.addEventListener("contextrestored", onContextRestored);

  const dispose = registerCanvasLifecycleDisposer(canvas, () => {
    disposed = true;
    pendingCanvasPaints.delete(canvas);
    if (pendingCanvasPaints.size === 0 && canvasPaintFrame) {
      cancelOverlayAnimationFrame(canvasPaintFrame);
      canvasPaintFrame = 0;
    }
    stopResize?.();
    stopIntersect?.();
    stopResize = null;
    stopIntersect = null;
    for (const raf of Array.from(pendingRafs)) cancelOverlayAnimationFrame(raf);
    pendingRafs.clear();
    canvas.removeEventListener("contextlost", onContextLost);
    canvas.removeEventListener("contextrestored", onContextRestored);
  });

  return {
    baseLine,
    complementLine,
    canvasEl: canvas,
    repaintRow,
    paintNow,
    baseSelectionOverlayEl: null,
    complementSelectionOverlayEl: null,
    baseStripEl: null,
    complementStripEl: null,
    canvasCaretEl: caretOverlay,
    dispose,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Row renderer
// ────────────────────────────────────────────────────────────────────────────

function renderRow(
  row: LinearRow,
  layout: LinearLayout,
  selState: SelectionState,
  applySelection: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  clearSelection: () => void,
  clearSelectionFromUserGesture: () => void,
  isFeatureDrivenSelectionActive: () => boolean,
  isFirstRow = false,
  renderOpts: RenderLinearOptions<void> = {},
  vHooks?: VirtualizationHooks,
  /** off-DOM canvas pool for recycling canvas elements across virtualize/materialize cycles. */
  canvasPool?: HTMLCanvasElement[],
  metrics: LinearRenderMetrics = resolveLinearRenderMetrics(renderOpts),
): RenderedRowResult {
  const rowEl = document.createElement("div");
  rowEl.className = "molbio-seq-row";
  const rowStart = row.rangeOffset + 1;
  const rowEnd = row.rangeOffset + row.bases.length;
  setPassiveSequenceLabel(rowEl, `Sequence row ${rowStart}..${rowEnd}`);

  // Decide lane presence before measuring the row, identically in DOM and
  // canvas modes. Virtualization then retains this row's measured height.
  const translationRows = row.translationRows.filter(tr =>
    tr.frame !== "CDS" || Object.keys(tr.cdsResidues ?? {}).length > 0);
  const numCols = row.bases.length;
  const featureDisposers = new Set<() => void>();
  const disposeFeatureDisposers = (): void => {
    for (const dispose of Array.from(featureDisposers)) dispose();
    featureDisposers.clear();
  };

  // ── Canvas hybrid branch ──────────────────────────────────────────
  // When useCanvasRenderer is true and canvas 2D is available, replace the
  // per-<span>-per-base buildBasesLine/buildComplementLine calls with a single
  // canvas element.  All overlays (features, restriction, ORF, GC, translation)
  // remain DOM elements and are appended to rowEl as usual.
  if (renderOpts.useCanvasRenderer && canvasContextAvailable()) {
    let canvasResult: CanvasRowBuildResult | null = null;
    let disposeSelection: () => void = () => {};
    let restrictTrack: HTMLElement | null = null;
    const rowMarks: HTMLElement[] = [];
    try {
      // Initial paint follows layout.options.complement. CSS-only chip toggles
      // later call repaintRow with complementVisible from data-active-tracks.
      const complementVisible = layout.options.complement;

      canvasResult = buildCanvasRow(
        row,
        selState,
        renderOpts,
        complementVisible,
        [],  // No search highlights at initial build; applied via repaintRow.
        canvasPool,
        vHooks,
        rowMarks,
        row === layout.rows[layout.rows.length - 1]
          && (row.startBase + row.bases.length - 1) % computeRulerInterval(layout.options.wrap) !== 0,
      );

      // synthetic SequenceSelectionLane for canvas rows.
      // The baseLine div acts as laneEl, stripEl, and hit-target (canvas inside
      // has pointer-events:none so pointer events fire on baseLine directly).
      const selectionLane: SequenceSelectionLane = {
        laneEl: canvasResult.baseLine,
        stripEl: canvasResult.baseLine,
      };

      // Track order is deliberate: feature bars, primers, ruler, enzyme
      // labels, base rows. Primers sit below the features,
      // and enzyme labels sit directly on the top strand so the eye goes
      // from name to site without crossing a feature bar.
      const isInlineLayout = renderOpts.featureLayout === "inline";
      let annotationAnchorEl: HTMLElement | null = null;
      restrictTrack = layout.options.restriction !== undefined &&
          (Array.isArray(layout.options.restriction)
            ? layout.options.restriction.length > 0
            : true)
        ? buildRestrictTrack(row.restrictionSites, numCols, metrics, canvasResult.canvasEl, layout.options.reserveRestrictionTrack, selectedRestrictionPriority(renderOpts))
        : null;

      const primerTrack = row.primerBindingSites && row.primerBindingSites.length > 0
        ? buildPrimerBindingTrack(row.primerBindingSites, numCols, row, layout.plasmid.length, canvasResult.canvasEl)
        : null;

      if (isInlineLayout && layout.options.showFeatures && row.featureSegments.length > 0) {
        if (primerTrack) rowEl.appendChild(primerTrack);
        const seqWrapper = document.createElement("div");
        seqWrapper.className = "molbio-seq-bases-wrapper";
        seqWrapper.appendChild(canvasResult.baseLine);
        const featureOverlay = buildFeatureTrack(
          row.featureSegments,
          numCols,
          row,
          layout,
          applySelection,
          renderOpts,
          metrics,
          canvasResult.canvasEl,
          featureDisposers,
        );
        seqWrapper.appendChild(featureOverlay);
        rowEl.appendChild(buildRulerRow(row, layout.plasmid.length, layout.options.wrap, applySelection, CANVAS_BASE_PREFIX_CHARS, canvasResult.canvasEl));
        if (restrictTrack) rowEl.appendChild(restrictTrack);
        rowEl.appendChild(seqWrapper);
      } else {
        if (layout.options.showFeatures && row.featureSegments.length > 0) {
          rowEl.appendChild(buildFeatureTrack(
            row.featureSegments,
            numCols,
            row,
            layout,
            applySelection,
            renderOpts,
            metrics,
            canvasResult.canvasEl,
            featureDisposers,
          ));
        }
        if (primerTrack) rowEl.appendChild(primerTrack);
        const rulerEl = buildRulerRow(row, layout.plasmid.length, layout.options.wrap, applySelection, CANVAS_BASE_PREFIX_CHARS, canvasResult.canvasEl);
        rowEl.appendChild(rulerEl);
        if (restrictTrack) rowEl.appendChild(restrictTrack);
        rowEl.appendChild(canvasResult.baseLine);
        if (renderOpts.annotationsAbove) annotationAnchorEl = primerTrack ?? rulerEl;
      }
      // Canvas complement placeholder (zero-height, hidden) — keeps renderRow
      // structure expectations intact without adding DOM cost.
      rowEl.appendChild(canvasResult.complementLine);
      scheduleCanvasOverlayRealignment(canvasResult.canvasEl, rowEl);

      // wire selection (click, drag, shift-click) onto canvas rows.
      disposeSelection = attachRowSelection(
        rowEl,
        selectionLane,
        row,
        selState,
        applySelection,
        clearSelectionFromUserGesture,
        isFeatureDrivenSelectionActive,
        () => vHooks?.root.focus({ preventScroll: true }),
        vHooks,
      );

      // Standalone ORF overlay
      if (row.orfSegments && row.orfSegments.length > 0 &&
          (layout.options.translation == null || layout.options.cdsTranslation)) {
        const PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;
        const orfStandaloneRow = document.createElement("div");
        orfStandaloneRow.className = "molbio-seq-orf-standalone";
        for (const seg of row.orfSegments) {
          const box = document.createElement("div");
          box.className = "molbio-seq-orf-box " +
            (seg.strand === 1 ? "molbio-seq-orf-box--forward" : "molbio-seq-orf-box--reverse");
          const cols = seg.rowEndCol - seg.rowStartCol + 1;
          box.style.cssText = [
            `left: ${(PREFIX_CHARS + seg.rowStartCol) * CHAR_EM}ch`,
            `width: ${cols * CHAR_EM}ch`,
            "top: 0",
          ].join(";");
          const previewProtein = seg.protein.length > 20
            ? seg.protein.slice(0, 20) + "…"
            : seg.protein;
          const orfSummary = `ORF: ${seg.lengthAa} aa, frame ${displayFrameLabel(seg.frameLabel)}, ${previewProtein}`;
          box.dataset.orfSummary = orfSummary;
          box.setAttribute("aria-label", orfSummary);
          orfStandaloneRow.appendChild(box);
        }
        rowEl.appendChild(orfStandaloneRow);
      }

      // Translation line(s)
      {
        const hasOrfs = row.orfSegments && row.orfSegments.length > 0;
        const isMultiFrame = translationRows.length > 1;
        if ((hasOrfs || isMultiFrame) && translationRows.length > 0) {
          const orfContainer = document.createElement("div");
          orfContainer.className = "molbio-seq-orf-container";
          const frameElMap = new Map<string, HTMLElement>();
          for (const tr of translationRows) {
            const lineEl = buildTranslationLine(tr.row, numCols, tr.frame, row.rangeOffset, tr.cdsResidues, layout);
            frameElMap.set(tr.frame, lineEl);
            orfContainer.appendChild(lineEl);
          }
          if (hasOrfs) {
            for (const orfSeg of row.orfSegments!) {
              const parentLine = frameElMap.get(orfSeg.frameLabel);
              if (!parentLine) continue;
              buildOrfBox(orfSeg, 0, layout.totalBases - 1, applySelection, parentLine, metrics);
            }
          }
          if (annotationAnchorEl) rowEl.insertBefore(orfContainer, annotationAnchorEl);
          else rowEl.appendChild(orfContainer);
        } else {
          for (const tr of translationRows) {
            const lineEl = buildTranslationLine(tr.row, numCols, tr.frame, row.rangeOffset, tr.cdsResidues, layout);
            if (annotationAnchorEl) rowEl.insertBefore(lineEl, annotationAnchorEl);
            else rowEl.appendChild(lineEl);
          }
        }
      }

      // GC track — canvas mode passes canvasMode=true so no DOM spans are
      // created.  The canvas painter reads data-active-tracks at paint time to
      // decide whether to draw the GC band.
      if (isFirstRow) rowEl.appendChild(buildGcLegend());
      rowEl.appendChild(buildGcTrackLine(row.gcTrack, numCols, /* canvasMode= */ true));

      return {
        rowEl,
        cache: {
          baseSpans: [],           // no per-span DOM in canvas path
          complementSpans: [],
          baseLineEl: canvasResult.baseLine,
          complementLineEl: canvasResult.complementLine,
          baseStripEl: canvasResult.baseStripEl,
          complementStripEl: canvasResult.complementStripEl,
          baseSelectionOverlayEl: canvasResult.baseSelectionOverlayEl,
          complementSelectionOverlayEl: canvasResult.complementSelectionOverlayEl,
          searchHighlights: [],
          rowEl,
          canvasEl: canvasResult.canvasEl,
          repaintRow: canvasResult.repaintRow,
          paintNow: canvasResult.paintNow,
          canvasCaretEl: canvasResult.canvasCaretEl,
          dispose: () => {
            disposeSelection();
            disposeFeatureDisposers();
            if (restrictTrack) disposeRestrictionTrack(restrictTrack);
            canvasResult?.dispose();
          },
          featureDisposers,
          restrictTrackEl: restrictTrack,
          restrictionMarks: rowMarks,
        },
      };
    } catch (err) {
      disposeFeatureDisposers();
      disposeSelection();
      if (restrictTrack) disposeRestrictionTrack(restrictTrack);
      for (const mark of rowMarks) vHooks?.restrictionCutIndex?.remove(mark);
      rowMarks.length = 0;
      canvasResult?.dispose();
      // Safety net: fall through to the DOM path on any canvas failure.
      console.warn("[molbio] canvas row build failed, falling back to DOM:", err);
    }
  }

  // ── DOM path (default) ───────────────────────────────────────────────────
  const domRowMarks: HTMLElement[] = [];
  const baseResult = buildBasesLine(row, vHooks, domRowMarks);
  // always build the complement line so the DOM element is present in
  // every row. Visibility is controlled via CSS data-active-tracks on the
  // container, enabling zero-cost show/hide without a full rerender.
  const complementResult = buildComplementLine(row, vHooks, domRowMarks);

  // ── Restriction track ────────────────────────────────────────────────────
  // Built here, placed between the ruler and the bases below, so each enzyme
  // label sits directly on the top strand.
  const restrictTrack = layout.options.restriction !== undefined &&
      (Array.isArray(layout.options.restriction)
        ? layout.options.restriction.length > 0
        : true)
    ? buildRestrictTrack(row.restrictionSites, numCols, metrics, undefined, layout.options.reserveRestrictionTrack, selectedRestrictionPriority(renderOpts))
    : null;

  // ── Primer binding site track ────────────────────────────────────────────
  // Placed below the feature track in track layout.
  const primerTrack = row.primerBindingSites && row.primerBindingSites.length > 0
    ? buildPrimerBindingTrack(row.primerBindingSites, numCols, row, layout.plasmid.length)
    : null;

  // ── Feature track + Ruler + Bases line ───────────────────────────────────
  // In "inline" layout mode the feature track is an absolute overlay on top of
  // the bases line, so both are wrapped in a single `position: relative`
  // container. In "track" mode the feature track sits above the bases line in
  // normal flow. The ruler sits above the enzyme labels and bases so tick
  // labels do not share vertical space with either feature bars or base rows.
  const isInlineLayout = renderOpts.featureLayout === "inline";
  // annotationsAbove (track layout only): the translation/ORF block below inserts
  // itself before the primers, or the ruler, so the row reads features →
  // translation → primers → ruler → bases. Captured here; null means "append
  // below" (default).
  let annotationAnchorEl: HTMLElement | null = null;

  if (isInlineLayout && layout.options.showFeatures && row.featureSegments.length > 0) {
    if (primerTrack) rowEl.appendChild(primerTrack);
    // Inline: wrap bases + feature overlay in a relative container.
    const seqWrapper = document.createElement("div");
    seqWrapper.className = "molbio-seq-bases-wrapper";
    seqWrapper.appendChild(baseResult.line);
    const featureOverlay = buildFeatureTrack(
      row.featureSegments,
      numCols,
      row,
      layout,
      applySelection,
      renderOpts,
      metrics,
      undefined,
      featureDisposers,
    );
    seqWrapper.appendChild(featureOverlay);
    rowEl.appendChild(buildRulerRow(row, layout.plasmid.length, layout.options.wrap, applySelection));
    if (restrictTrack) rowEl.appendChild(restrictTrack);
    rowEl.appendChild(seqWrapper);
  } else {
    // Track (traditional) or inline with no features: feature track above, bases below.
    if (layout.options.showFeatures && row.featureSegments.length > 0) {
      rowEl.appendChild(buildFeatureTrack(
        row.featureSegments,
        numCols,
        row,
        layout,
        applySelection,
        renderOpts,
        metrics,
        undefined,
        featureDisposers,
      ));
    }
    if (primerTrack) rowEl.appendChild(primerTrack);
    const rulerEl = buildRulerRow(row, layout.plasmid.length, layout.options.wrap, applySelection);
    rowEl.appendChild(rulerEl);
    if (restrictTrack) rowEl.appendChild(restrictTrack);
    rowEl.appendChild(baseResult.line);
    if (renderOpts.annotationsAbove) annotationAnchorEl = primerTrack ?? rulerEl;
  }

  // ── Complement strand line ───────────────────────────────────────────────
  // always append; CSS data-active-tracks controls visibility.
  rowEl.appendChild(complementResult.line);

  const selectionLane = baseResult.stripEl
    ? {
        laneEl: baseResult.line,
        stripEl: baseResult.stripEl,
        complementLaneEl: complementResult.line,
        complementStripEl: complementResult.stripEl,
      }
    : null;
  let disposeSelection: () => void = () => {};
  if (selectionLane) {
    disposeSelection = attachRowSelection(
      rowEl,
      selectionLane,
      row,
      selState,
      applySelection,
      clearSelectionFromUserGesture,
      isFeatureDrivenSelectionActive,
      () => vHooks?.root.focus({ preventScroll: true }),
      vHooks,
    );
  }

  // ── Independent ORF row ───────────────────────────────────────────────
  // CDS lanes have no numeric frame for ORF overlays. Keep ORFs independent
  // of CDS translation, just as when translation is off.
  if (row.orfSegments && row.orfSegments.length > 0 &&
      (layout.options.translation == null || layout.options.cdsTranslation)) {
    const PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;
    const orfStandaloneRow = document.createElement("div");
    orfStandaloneRow.className = "molbio-seq-orf-standalone";
    for (const seg of row.orfSegments) {
      const box = document.createElement("div");
      box.className = "molbio-seq-orf-box " +
        (seg.strand === 1 ? "molbio-seq-orf-box--forward" : "molbio-seq-orf-box--reverse");
      const cols = seg.rowEndCol - seg.rowStartCol + 1;
      box.style.cssText = [
        `left: ${(PREFIX_CHARS + seg.rowStartCol) * CHAR_EM}ch`,
        `width: ${cols * CHAR_EM}ch`,
        "top: 0",
      ].join(";");
      const previewProtein = seg.protein.length > 20
        ? seg.protein.slice(0, 20) + "…"
        : seg.protein;
      const orfSummary = `ORF: ${seg.lengthAa} aa, frame ${displayFrameLabel(seg.frameLabel)}, ${previewProtein}`;
      box.dataset.orfSummary = orfSummary;
      box.setAttribute("aria-label", orfSummary);
      orfStandaloneRow.appendChild(box);
    }
    rowEl.appendChild(orfStandaloneRow);
  }

  // ── Translation line(s) + ORF overlay ───────────────────────────────────
  // always build translation DOM (translationRows is always
  // populated from the layout). CSS data-active-tracks~="translation" on
  // seqContainer controls visibility — chip toggle is a free attribute write.
  {
    // Wrap multi-frame translation tracks in an ORF container so ORF boxes
    // can be positioned absolutely over them.
    const hasOrfs = row.orfSegments && row.orfSegments.length > 0;
    const isMultiFrame = translationRows.length > 1;
    if ((hasOrfs || isMultiFrame) && translationRows.length > 0) {
      const orfContainer = document.createElement("div");
      orfContainer.className = "molbio-seq-orf-container";

      // Build frame → translation element map so ORF boxes are children of
      // their corresponding translation line (position: relative in CSS).
      const frameElMap = new Map<string, HTMLElement>();
      for (const tr of translationRows) {
        const lineEl = buildTranslationLine(tr.row, numCols, tr.frame, row.rangeOffset, tr.cdsResidues, layout);
        frameElMap.set(tr.frame, lineEl);
        orfContainer.appendChild(lineEl);
      }

      // ORF overlay boxes — appended to their frame's translation line.
      if (hasOrfs) {
        for (const orfSeg of row.orfSegments!) {
          const parentLine = frameElMap.get(orfSeg.frameLabel);
          if (!parentLine) continue;
          buildOrfBox(orfSeg, 0, layout.totalBases - 1, applySelection, parentLine, metrics);
        }
      }

      if (annotationAnchorEl) rowEl.insertBefore(orfContainer, annotationAnchorEl);
      else rowEl.appendChild(orfContainer);
    } else {
      // Single frame (most common case).
      for (const tr of translationRows) {
        const lineEl = buildTranslationLine(tr.row, numCols, tr.frame, row.rangeOffset, tr.cdsResidues, layout);
        if (annotationAnchorEl) rowEl.insertBefore(lineEl, annotationAnchorEl);
        else rowEl.appendChild(lineEl);
      }
    }
  }

  // ── GC track ─────────────────────────────────────────────────────────────
  // always render GC track (gcTrack is always populated); CSS
  // data-active-tracks controls visibility, avoiding full rerender on toggle.
  // Legend goes above the track on the first row (not inside it — the track
  // has a fixed height that would clip the legend).
  if (isFirstRow) rowEl.appendChild(buildGcLegend());
  rowEl.appendChild(buildGcTrackLine(row.gcTrack, numCols));

  return {
    rowEl,
    cache: {
      baseSpans: baseResult.spans,
      complementSpans: complementResult.spans,
      baseLineEl: baseResult.line,
      complementLineEl: complementResult.line,
      baseStripEl: baseResult.stripEl,
      complementStripEl: complementResult.stripEl,
      baseSelectionOverlayEl: baseResult.selectionOverlayEl,
      complementSelectionOverlayEl: complementResult.selectionOverlayEl,
      searchHighlights: [],
      rowEl,
      dispose: () => {
        disposeSelection();
        disposeFeatureDisposers();
        if (restrictTrack) disposeRestrictionTrack(restrictTrack);
      },
      featureDisposers,
      restrictTrackEl: restrictTrack,
      restrictionMarks: domRowMarks,
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Restriction tick track
// ────────────────────────────────────────────────────────────────────────────

interface RestrictionHoverRegistration {
  track: HTMLElement;
  syncAtPoint: (clientX: number, clientY: number, hit?: Element | null) => void;
  clear: () => void;
}

interface RestrictionHoverRegistrationHandle {
  markActive: () => void;
  unregister: () => void;
}

interface RestrictionHoverDocumentManager {
  registrations: Map<HTMLElement, RestrictionHoverRegistration>;
  active: RestrictionHoverRegistration | null;
  observer: MutationObserver | null;
  point: { x: number; y: number } | null;
  raf: number;
  onPointerMove: (event: Event) => void;
  register: (registration: RestrictionHoverRegistration) => RestrictionHoverRegistrationHandle;
  pruneDisconnected: () => void;
  shutdown: () => void;
}

/**
 * One delegated pointer listener and one lifecycle observer per document.
 *
 * A linear sequence can materialize hundreds of virtual rows; per-track
 * global listeners would make pointer work O(rows) and retain detached rows.
 * This manager keeps document-level work O(1); the MutationObserver
 * unregisters virtualized tracks as soon as their DOM nodes leave the document.
 */
const restrictionHoverDocumentManagers = new WeakMap<Document, RestrictionHoverDocumentManager>();
const restrictionTrackDisposers = new WeakMap<HTMLElement, () => void>();

function disposeRestrictionTrack(track: HTMLElement): void {
  restrictionTrackDisposers.get(track)?.();
}

function createRestrictionHoverDocumentManager(doc: Document): RestrictionHoverDocumentManager {
  const registrations = new Map<HTMLElement, RestrictionHoverRegistration>();
  const view = doc.defaultView;
  const requestFrame = (callback: FrameRequestCallback): number => {
    if (view?.requestAnimationFrame) return view.requestAnimationFrame(callback);
    return view?.setTimeout(() => callback(Date.now()), 16) ?? 0;
  };
  const cancelFrame = (id: number): void => {
    if (view?.cancelAnimationFrame) view.cancelAnimationFrame(id);
    else view?.clearTimeout(id);
  };

  const manager: RestrictionHoverDocumentManager = {
    registrations,
    active: null,
    observer: null,
    point: null,
    raf: 0,
    onPointerMove: () => {},
    register: () => ({ markActive: () => {}, unregister: () => {} }),
    pruneDisconnected: () => {},
    shutdown: () => {},
  };

  manager.shutdown = (): void => {
    doc.removeEventListener("pointermove", manager.onPointerMove, true);
    if (manager.raf !== 0) {
      cancelFrame(manager.raf);
      manager.raf = 0;
    }
    manager.observer?.disconnect();
    manager.observer = null;
    manager.point = null;
    manager.active?.clear();
    manager.active = null;
    registrations.clear();
    restrictionHoverDocumentManagers.delete(doc);
  };

  manager.pruneDisconnected = (): void => {
    for (const [track, registration] of registrations) {
      if (track.isConnected) continue;
      if (manager.active === registration) {
        registration.clear();
        manager.active = null;
      }
      registrations.delete(track);
    }
    if (registrations.size === 0) manager.shutdown();
  };

  manager.onPointerMove = (event: Event): void => {
    const pointer = event as MouseEvent;
    if (!Number.isFinite(pointer.clientX) || !Number.isFinite(pointer.clientY)) return;
    // Skip scheduling frames or hit-testing unrelated UI when no restriction hover is active.
    if (manager.active === null) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!target.closest(".molbio-seq-restrict-track, .molbio-seq-root")) return;
    }
    manager.point = { x: pointer.clientX, y: pointer.clientY };
    if (manager.raf !== 0) return;
    manager.raf = requestFrame(() => {
      manager.raf = 0;
      const point = manager.point;
      if (!point) return;
      manager.pruneDisconnected();
      if (registrations.size === 0) return;
      const hit = doc.elementFromPoint(point.x, point.y);
      const track = hit instanceof Element
        ? hit.closest<HTMLElement>(".molbio-seq-restrict-track")
        : null;
      const registration = track ? registrations.get(track) ?? null : null;
      if (!registration) {
        // Clear the previous track so document-level moves skip its label scan.
        manager.active?.clear();
        manager.active = null;
        return;
      }
      if (manager.active && manager.active !== registration) manager.active.clear();
      manager.active = registration;
      registration.syncAtPoint(point.x, point.y, hit);
    });
  };

  manager.register = (
    registration: RestrictionHoverRegistration,
  ): RestrictionHoverRegistrationHandle => {
    registrations.set(registration.track, registration);
    let registered = true;
    return {
      markActive: () => {
        if (!registered) return;
        if (manager.active && manager.active !== registration) manager.active.clear();
        manager.active = registration;
      },
      unregister: () => {
        if (!registered) return;
        registered = false;
        registrations.delete(registration.track);
        if (manager.active === registration) {
          registration.clear();
          manager.active = null;
        }
        if (registrations.size === 0) manager.shutdown();
      },
    };
  };

  doc.addEventListener("pointermove", manager.onPointerMove, true);
  return manager;
}

function registerDocumentRestrictionHover(
  registration: RestrictionHoverRegistration,
): RestrictionHoverRegistrationHandle {
  const doc = registration.track.ownerDocument;
  let manager = restrictionHoverDocumentManagers.get(doc);
  if (!manager) {
    manager = createRestrictionHoverDocumentManager(doc);
    restrictionHoverDocumentManagers.set(doc, manager);
  }
  return manager.register(registration);
}

/** Test seam for proving bounded listener state and detach cleanup. */
export function restrictionHoverManagerRegistrationCount(doc: Document): number {
  const manager = restrictionHoverDocumentManagers.get(doc);
  if (!manager) return 0;
  manager.pruneDisconnected();
  return restrictionHoverDocumentManagers.get(doc)?.registrations.size ?? 0;
}

/** The row of a cutter-name click while its selection event runs; the pane keeps its place if that row's bases are in view. */
const siteClickRows = new WeakMap<Element, HTMLElement>();

/** A control-click on macOS: the system opens the context menu for it, as for a secondary press. */
function isMacContextMenuPress(event: MouseEvent): boolean {
  return event.ctrlKey && isMacOS();
}

/**
 * Mark each entry of a "+N more" list whose site is selected (`is-selected`,
 * `aria-current`, as the entries are menu items), and each chip whose list holds
 * one (`holds-selected-site`, and a description a screen reader reads).
 * Returns the entries that have just become selected.
 */
export function markFoldedRestrictionSelection(
  host: ParentNode,
  isSelected: (entry: HTMLElement) => boolean,
): HTMLElement[] {
  const newlySelected: HTMLElement[] = [];
  host.querySelectorAll<HTMLElement>(".molbio-seq-restrict-overflow-option").forEach((entry) => {
    const selected = isSelected(entry);
    if (selected && !entry.classList.contains("is-selected")) newlySelected.push(entry);
    entry.classList.toggle("is-selected", selected);
    if (selected) entry.setAttribute("aria-current", "true");
    else entry.removeAttribute("aria-current");
  });
  host.querySelectorAll<HTMLElement>(".molbio-seq-restrict-overflow").forEach((chip) => {
    const holds = chip.parentElement?.querySelector(".molbio-seq-restrict-overflow-option.is-selected") != null;
    chip.classList.toggle("holds-selected-site", holds);
    if (holds) chip.setAttribute("aria-description", "Contains the selected site");
    else chip.removeAttribute("aria-description");
  });
  return newlySelected;
}

/** The host's selected cut site, for a row built fresh. */
function selectedRestrictionPriority(renderOpts: RenderLinearOptions<void>): Set<string> | undefined {
  const id = renderOpts.selectedRestrictionSiteId?.();
  return id ? new Set([id]) : undefined;
}

/** The sites in a row's enzyme track that are selected or hold focus, by id, plus the host's selected site. */
function restrictPrioritySiteIds(rowEl: HTMLElement, selectedSiteId?: string | null): Set<string> | undefined {
  const ids = new Set<string>();
  if (selectedSiteId) ids.add(selectedSiteId);
  rowEl.querySelectorAll<HTMLElement>(
    ".molbio-seq-restrict-label.is-selected[data-restrict-id], .molbio-seq-restrict-overflow-option.is-selected[data-restrict-id]",
  ).forEach((el) => ids.add(el.dataset.restrictId!));
  const active = rowEl.ownerDocument.activeElement;
  if (active instanceof HTMLElement && rowEl.contains(active)) {
    const id = active.closest<HTMLElement>(".molbio-seq-restrict-label[data-restrict-id], .molbio-seq-restrict-overflow-option[data-restrict-id]")?.dataset.restrictId;
    if (id) ids.add(id);
  }
  return ids.size > 0 ? ids : undefined;
}

function buildRestrictTrack(
  sites: LinearRestrictionSite[],
  numCols: number,
  metrics: LinearRenderMetrics = resolveLinearRenderMetrics({}),
  canvasEl?: HTMLCanvasElement,
  reserveEmpty = false,
  prioritySiteIds?: ReadonlySet<string>,
): HTMLElement | null {
  const labelSites = sites.filter((site) => site.showLabel);
  if (labelSites.length === 0 && !reserveEmpty) return null;

  const track = document.createElement("div");
  track.className = "molbio-seq-restrict-track";
  // DOM and canvas rows share the same 5-digit position gutter plus one space.
  const PREFIX_CHARS = canvasEl ? CANVAS_BASE_PREFIX_CHARS : SEQUENCE_BASE_PREFIX_CHARS;
  // Dynamic geometry: height and width depend on computed constants/numCols.
  track.style.cssText = [
    "position: relative",
    `height: ${metrics.restrictTrackHeightEm}em`,
    "overflow: visible",
    `width: ${numCols + PREFIX_CHARS}ch`,
  ].join(";");
  if (labelSites.length === 0) return track;

  const MAX_RESTRICT_LANES = 4;

  // Canvas charWidth for pixel-accurate positioning.
  const cwRaw = canvasEl?.dataset.charWidth;
  const initialCw = cwRaw ? Number.parseFloat(cwRaw) : NaN;

  // Build all labels first, then apply collision-avoidance stagger.
  const labelInfos: Array<{
    label: HTMLElement;
    stalk: HTMLElement;
    leftCols: number;
    widthCh: number;
    site: LinearRestrictionSite;
    siteLabel: string;
    dispatchSite: () => void;
  }> = [];
  // Collect labels that need deferred repositioning.
  const deferredLabels: Array<{ label: HTMLElement; leftCols: number; tickOffsetCols: number }> = [];
  let deferredCharWidthDispose: (() => void) | null = null;
  const sitesById = new Map(labelSites.map((site) => [site.id, site]));
  let delegatedHoverLabel: HTMLElement | null = null;
  let documentHoverHandle: RestrictionHoverRegistrationHandle | null = null;
  const resolveRestrictionHoverLabel = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element)) return null;
    const direct = target.closest<HTMLElement>(".molbio-seq-restrict-label[data-restrict-id]");
    if (direct && track.contains(direct)) return direct;
    const tagged = target.closest<HTMLElement>("[data-restrict-id]");
    const restrictId = tagged?.dataset.restrictId;
    if (!restrictId) return null;
    const byId = track.querySelector<HTMLElement>(
      `.molbio-seq-restrict-label[data-restrict-id="${cssEscape(restrictId)}"]`,
    );
    return byId && track.contains(byId) ? byId : null;
  };
  const resolveRestrictionHoverLabelAtPoint = (clientX: number, clientY: number): HTMLElement | null => {
    let best: HTMLElement | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const hitSlopX = 8;
    const hitSlopY = 6;
    track
      .querySelectorAll<HTMLElement>(".molbio-seq-restrict-label[data-restrict-id]:not(.molbio-seq-restrict-overflow)")
      .forEach((label) => {
        const labelRect = label.getBoundingClientRect();
        // A hidden label (the only mechanism is `.molbio-seq-restrict-track`
        // going display:none as a whole when the "restriction" chip is off —
        // see styles.css) already yields a zero-size rect here; no rule or call
        // site ever sets display/visibility/opacity on an individual label while
        // its track stays visible, so a getComputedStyle() check on every label
        // in this loop would be redundant with this rect guard. Skipping it
        // avoids a forced style recalc per label in this hover-fallback scan.
        if (labelRect.width <= 0 || labelRect.height <= 0) return;
        // The ▼ tick paints below the label's own box; union it into the hit
        // area so resting on the arrow still resolves to this site.
        const tick = label.querySelector<HTMLElement>(".molbio-seq-restrict-tick");
        const tickRect = tick ? tick.getBoundingClientRect() : null;
        const left = tickRect ? Math.min(labelRect.left, tickRect.left) : labelRect.left;
        const right = tickRect ? Math.max(labelRect.right, tickRect.right) : labelRect.right;
        const top = tickRect ? Math.min(labelRect.top, tickRect.top) : labelRect.top;
        const bottom = tickRect ? Math.max(labelRect.bottom, tickRect.bottom) : labelRect.bottom;
        if (
          clientX < left - hitSlopX
          || clientX > right + hitSlopX
          || clientY < top - hitSlopY
          || clientY > bottom + hitSlopY
        ) {
          return;
        }
        const centerX = (left + right) / 2;
        const centerY = (top + bottom) / 2;
        const distance = (clientX - centerX) ** 2 + (clientY - centerY) ** 2;
        if (distance >= bestDistance) return;
        best = label;
        bestDistance = distance;
      });
    return best;
  };
  const clearDelegatedRestrictionHover = (): void => {
    if (!delegatedHoverLabel) return;
    const site = delegatedHoverLabel.dataset.restrictId
      ? sitesById.get(delegatedHoverLabel.dataset.restrictId)
      : undefined;
    setRestrictionStackHoverState(track, delegatedHoverLabel.dataset.restrictStackKey, false);
    delegatedHoverLabel.classList.remove("is-restrict-hovered");
    if (site) setRestrictionCutRegionState(track, site, "is-hovered", false);
    delegatedHoverLabel = null;
    const root = track.closest<HTMLElement>(".molbio-seq-root") ?? track.closest<HTMLElement>(".molbio-seq-container");
    if (root) activeRestrictionHoverRoots.delete(root);
  };
  const activateDelegatedRestrictionHover = (target: EventTarget | null): void => {
    const label = resolveRestrictionHoverLabel(target);
    if (!label) return;
    const site = label.dataset.restrictId ? sitesById.get(label.dataset.restrictId) : undefined;
    if (!site) return;
    if (delegatedHoverLabel === label) {
      documentHoverHandle?.markActive();
      return;
    }
    if (delegatedHoverLabel) clearDelegatedRestrictionHover();
    delegatedHoverLabel = label;
    documentHoverHandle?.markActive();
    label.classList.add("is-restrict-hovered");
    removeVisibleObsidianTooltips();
    setRestrictionStackHoverState(track, label.dataset.restrictStackKey, true);
    setRestrictionCutRegionState(track, site, "is-hovered", true);
  };
  const maybeClearDelegatedRestrictionHover = (ev: Event): void => {
    if (!delegatedHoverLabel) return;
    const related = ev instanceof MouseEvent && ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
    if (related && delegatedHoverLabel.contains(related)) return;
    if (ev.target instanceof Node && delegatedHoverLabel.contains(ev.target)) clearDelegatedRestrictionHover();
  };
  const syncRestrictionHoverAtPoint = (clientX: number, clientY: number, preHit?: Element | null): void => {
    if (!track.isConnected) {
      documentHoverHandle?.unregister();
      return;
    }
    const hit = preHit !== undefined ? preHit : track.ownerDocument.elementFromPoint(clientX, clientY);
    const label = resolveRestrictionHoverLabel(hit) ?? resolveRestrictionHoverLabelAtPoint(clientX, clientY);
    if (label) {
      activateDelegatedRestrictionHover(label);
    } else {
      clearDelegatedRestrictionHover();
    }
  };
  track.addEventListener("pointerover", (ev) => activateDelegatedRestrictionHover(ev.target), true);
  track.addEventListener("mouseover", (ev) => activateDelegatedRestrictionHover(ev.target), true);
  track.addEventListener("mousemove", (ev) => activateDelegatedRestrictionHover(ev.target), true);
  track.addEventListener("pointerout", maybeClearDelegatedRestrictionHover, true);
  track.addEventListener("mouseout", maybeClearDelegatedRestrictionHover, true);
  track.addEventListener("pointerleave", clearDelegatedRestrictionHover);
  track.addEventListener("mouseleave", clearDelegatedRestrictionHover);
  documentHoverHandle = registerDocumentRestrictionHover({
    track,
    syncAtPoint: syncRestrictionHoverAtPoint,
    clear: clearDelegatedRestrictionHover,
  });
  /** Document listeners of a press on a name that has not ended yet; dropped with the track. */
  const pendingPressListeners = new Set<() => void>();
  restrictionTrackDisposers.set(track, () => {
    deferredCharWidthDispose?.();
    deferredCharWidthDispose = null;
    documentHoverHandle?.unregister();
    documentHoverHandle = null;
    for (const stopListening of [...pendingPressListeners]) stopListening();
    restrictionTrackDisposers.delete(track);
  });

  // restriction-site stacking.  Group sites by column so
  // we can stamp data-restrict-stacked + data-restrict-stack-position on every
  // label that shares a cut position with at least one other.  Placement uses
  // deterministic bottom offsets instead of vertical transforms so hover,
  // selection, and reduced-motion clamps cannot make labels jump.
  const sitesByColumn = new Map<number, number>(); // label-anchor col → count
  for (const site of labelSites) {
    sitesByColumn.set(site.labelAnchorColumn, (sitesByColumn.get(site.labelAnchorColumn) ?? 0) + 1);
  }
  // Per-column running index so each label gets a unique position within the
  // group (0 = bottom of the stack, n−1 = top).  Reset per render.
  const stackIndexByColumn = new Map<number, number>();
  // Cut column of each stack's bottom label. Labels above it that cut at the
  // same column share its marker instead of pointing into the name below.
  const stackBaseTickColumn = new Map<number, number>();

  for (const site of labelSites) {
    const label = document.createElement("span");
    label.className = [
      "molbio-seq-restrict-label",
      site.typeIIs ? "molbio-seq-restrict-label--type-iis" : "",
    ].filter(Boolean).join(" ");
    const siteLabel = `${site.enzyme} (${site.recognition}) at position ${site.position}; ${formatRestrictionCutSummary(site)}`;
    label.dataset.restrictId = site.id;
    label.dataset.restrictEnzyme = site.enzyme;
    label.dataset.restrictPosition = String(site.position);
    label.dataset.restrictRecognition = site.recognition;
    label.dataset.restrictOverhangKind = site.overhangKind;
    label.dataset.restrictOverhangLength = String(site.overhangLength);
    label.dataset.restrictLabelAnchorColumn = String(site.labelAnchorColumn);
    label.dataset.restrictTickAnchorColumn = String(site.tickAnchorColumn);
    if (site.typeIIs) label.dataset.restrictTypeIIs = "true";
    label.setAttribute("role", "button");
    label.setAttribute("tabindex", "0");
    setPassiveSequenceLabel(label, siteLabel, { srOnly: true });
    const labelLeftCols = PREFIX_CHARS + site.labelAnchorColumn;
    const tickOffsetCols = site.tickAnchorColumn - site.labelAnchorColumn;
    setRestrictionTickOffset(label, tickOffsetCols, initialCw);
    if (site.typeIIs && Math.abs(tickOffsetCols) >= RESTRICT_TYPE_IIS_OFFSET_LEADER_MIN_COLS) {
      label.dataset.restrictFarCut = tickOffsetCols < 0 ? "left" : "right";
      label.dataset.restrictFarCutCols = Math.abs(tickOffsetCols).toFixed(2).replace(/\.?0+$/, "");
    }
    if (canvasEl) {
      if (!applyCanvasOverlayPosition(label, labelLeftCols, 0, canvasEl)) {
        deferredLabels.push({ label, leftCols: labelLeftCols, tickOffsetCols });
      }
    } else {
      applyOverlayPosition(label, labelLeftCols, 0, initialCw, CHAR_EM);
    }
    label.style.bottom = `${metrics.restrictLabelBaseBottomEm.toFixed(2)}em`;

    const stalk = document.createElement("span");
    stalk.className = [
      "molbio-seq-restrict-stalk",
      `molbio-seq-restrict-stalk--${site.overhangKind}`,
      site.typeIIs ? "molbio-seq-restrict-stalk--type-iis" : "",
    ].filter(Boolean).join(" ");
    stalk.dataset.restrictId = site.id;
    stalk.dataset.restrictEnzyme = site.enzyme;
    stalk.dataset.restrictPosition = String(site.position);
    stalk.dataset.restrictOverhangKind = site.overhangKind;
    stalk.dataset.restrictOverhangLength = String(site.overhangLength);
    if (site.typeIIs) stalk.dataset.restrictTypeIIs = "true";
    stalk.setAttribute("aria-hidden", "true");
    label.appendChild(stalk);

    // stamp stacking attrs when ≥ 2 sites share this column.
    // The CSS rule keys off data-restrict-stacked + data-restrict-stack-position;
    // JS owns the vertical offset to keep the stack layout stable under hover.
    const siteCountAtColumn = sitesByColumn.get(site.labelAnchorColumn) ?? 1;
    let sharesStackMarker = false;
    if (siteCountAtColumn > 1) {
      const stackPos = stackIndexByColumn.get(site.labelAnchorColumn) ?? 0;
      if (stackPos === 0) stackBaseTickColumn.set(site.labelAnchorColumn, site.tickAnchorColumn);
      sharesStackMarker = stackPos > 0 && stackBaseTickColumn.get(site.labelAnchorColumn) === site.tickAnchorColumn;
      label.dataset.restrictStacked = "true";
      label.dataset.restrictStackPosition = String(stackPos);
      label.dataset.restrictStackKey = String(site.labelAnchorColumn);
      label.style.bottom = `${(metrics.restrictLabelBaseBottomEm + stackPos * RESTRICT_STACK_LABEL_STEP_EM).toFixed(2)}em`;
      if (stackPos > 0) stalk.hide();
      // Cap the stack at 4. CSS rules only define positions 0..3; deeper stacks would render at
      // position 3 which is acceptable as a graceful overflow.
      stackIndexByColumn.set(site.labelAnchorColumn, stackPos + 1);
    }

    // Tick mark character.
    const tick = document.createElement("span");
    tick.className = "molbio-seq-restrict-tick";
    tick.dataset.restrictId = site.id;
    tick.dataset.restrictTickAnchorColumn = String(site.tickAnchorColumn);
    tick.setAttribute("aria-hidden", "true");
    if (sharesStackMarker) tick.hide();

    const name = document.createElement("span");
    name.className = "molbio-seq-restrict-name";
    name.dataset.restrictId = site.id;
    name.textContent = site.enzyme;

    label.appendChild(name);
    label.appendChild(tick);
    const dispatchSite = (): void => {
      const siteRoot = track.closest(".molbio-seq-root");
      // The pane's reveal skips scrolling when the target bases are already in view.
      const siteRow = track.closest<HTMLElement>(".molbio-seq-row-container");
      if (siteRoot && siteRow) siteClickRows.set(siteRoot, siteRow);
      try {
        siteRoot?.dispatchEvent(
          new CustomEvent("molbio-select-restriction-site", {
            detail: {
              restrictId: site.id,
              enzyme: site.enzyme,
              position: site.position,
              recognition: site.recognition,
              recognitionStart: site.recognitionStart,
              recognitionEnd: site.recognitionEnd,
              topCutPosition: site.topCutPosition,
              bottomCutPosition: site.bottomCutPosition,
              overhangKind: site.overhangKind,
            },
            bubbles: true,
          }),
        );
      } finally {
        if (siteRoot) siteClickRows.delete(siteRoot);
      }
    };
    label.addEventListener("click", (ev) => {
      ev.stopPropagation();
      dispatchSite();
    });
    label.addEventListener("pointerdown", (event) => {
      // Only a primary press marks the name: a context-menu press can swallow
      // the pointerup that would clear the mark and its document listeners. A
      // synthetic press that carries no button counts as primary. On macOS a
      // control-click opens the context menu too.
      if ((typeof event.button === "number" && event.button !== 0) || isMacContextMenuPress(event)) return;
      label.dataset.restrictPointerFocus = "true";
      // A press that ends without focusing the name (a cancelled press) must not
      // leave the mark, or a later Tab onto it draws no ring.
      const doc = label.ownerDocument;
      const stopListening = (): void => {
        doc.removeEventListener("pointerup", settle, true);
        doc.removeEventListener("pointercancel", settle, true);
        pendingPressListeners.delete(stopListening);
      };
      const settle = (): void => {
        stopListening();
        if (doc.activeElement !== label) delete label.dataset.restrictPointerFocus;
      };
      doc.addEventListener("pointerup", settle, true);
      doc.addEventListener("pointercancel", settle, true);
      pendingPressListeners.add(stopListening);
    });
    // Keep one enter/leave pair on the label itself for non-bubbling synthetic
    // events and assistive test drivers. Descendant pointer traffic is handled
    // by the delegated track listeners above.
    label.addEventListener("pointerenter", () => activateDelegatedRestrictionHover(label));
    label.addEventListener("pointerleave", () => {
      if (delegatedHoverLabel === label) clearDelegatedRestrictionHover();
    });
    label.addEventListener("focus", () => {
      if (!restrictionLabelHasKeyboardFocus(label)) return;
      setRestrictionStackHoverState(track, label.dataset.restrictStackKey, true);
      setRestrictionCutRegionState(track, site, "is-hovered", true);
    });
    label.addEventListener("blur", () => {
      delete label.dataset.restrictPointerFocus;
      setRestrictionStackHoverState(track, label.dataset.restrictStackKey, false);
      setRestrictionCutRegionState(track, site, "is-hovered", false);
      const root = track.closest<HTMLElement>(".molbio-seq-root") ?? track.closest<HTMLElement>(".molbio-seq-container");
      if (root) activeRestrictionHoverRoots.delete(root);
    });
    label.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        dispatchSite();
      }
    });
    track.appendChild(label);

    const widthCh = estimateRestrictionLabelWidthCh(site.enzyme, metrics.restrictLabelColsPerChar);
    // leftCols is the column-based sort key for collision avoidance (in ch units).
    labelInfos.push({
      label,
      stalk,
      leftCols: PREFIX_CHARS + site.labelAnchorColumn,
      widthCh,
      site,
      siteLabel,
      dispatchSite,
    });
  }

  // Sort by left position and assign stagger lanes to avoid overlaps.
  const labelLeftEdge = (info: { leftCols: number; widthCh: number }): number => info.leftCols - info.widthCh / 2;
  const labelRightEdge = (info: { leftCols: number; widthCh: number }): number => info.leftCols + info.widthCh / 2;
  labelInfos.sort((a, b) => labelLeftEdge(a) - labelLeftEdge(b) || a.leftCols - b.leftCols);
  // Each entry: [leftEdge, rightEdge] in ch units, one per lane.
  const laneRight: number[] = [];
  const stackedIntervalsByLane: Array<Array<{ left: number; right: number }>> = [];
  const normalizedStackLane = (label: HTMLElement): number => {
    const raw = Number(label.dataset.restrictStackPosition ?? "0");
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.min(MAX_RESTRICT_LANES - 1, Math.floor(raw)));
  };
  const laneOverlapsReservedStack = (lane: number, left: number, right: number): boolean =>
    (stackedIntervalsByLane[lane] ?? []).some((reserved) =>
      left < reserved.right + metrics.restrictLabelLaneGapCh
      && right + metrics.restrictLabelLaneGapCh > reserved.left,
    );
  const reserveStackLane = (lane: number, left: number, right: number): void => {
    while (stackedIntervalsByLane.length <= lane) stackedIntervalsByLane.push([]);
    stackedIntervalsByLane[lane].push({ left, right });
  };

  for (const info of labelInfos) {
    if (info.label.dataset.restrictStacked !== "true") continue;
    reserveStackLane(normalizedStackLane(info.label), labelLeftEdge(info), labelRightEdge(info));
  }

  // The selected site and the focused one get a lane before the rest are packed, so a
  // dense set folds other names into "+N more" rather than the one in use. Their boxes
  // are reserved like a stack's, which the left-to-right pass below steps around.
  const prePlaced = new Set<typeof labelInfos[number]>();
  let prePlacedLanes = 0;
  if (prioritySiteIds && prioritySiteIds.size > 0) {
    for (const info of labelInfos) {
      if (!prioritySiteIds.has(info.site.id) || info.label.dataset.restrictStacked === "true") continue;
      const left = labelLeftEdge(info);
      const right = labelRightEdge(info);
      for (let lane = 0; lane < MAX_RESTRICT_LANES; lane++) {
        if (laneOverlapsReservedStack(lane, left, right)) continue;
        reserveStackLane(lane, left, right);
        prePlaced.add(info);
        prePlacedLanes = Math.max(prePlacedLanes, lane + 1);
        if (lane > 0) {
          info.label.style.bottom = `${(metrics.restrictLabelBaseBottomEm + lane * metrics.restrictLabelLaneStepEm).toFixed(2)}em`;
        }
        break;
      }
    }
  }

  let collapsedCount = 0;
  const collapsedInfos: typeof labelInfos = [];
  for (const info of labelInfos) {
    if (prePlaced.has(info)) continue;
    // stacked labels (same column) skip the lane-stagger —
    // they're stacked vertically by the fixed bottom offset written above.
    // Letting the lane logic touch them would clobber that stable placement.
    const isStacked = info.label.dataset.restrictStacked === "true";
    if (isStacked) {
      // Every stack member reserves its own stable lane.  A nearby enzyme label
      // can sit below/above the stack only when its text box does not overlap
      // the pre-reserved interval for that lane.
      const lane = normalizedStackLane(info.label);
      while (laneRight.length <= lane) laneRight.push(Number.NEGATIVE_INFINITY);
      laneRight[lane] = Math.max(laneRight[lane], labelRightEdge(info));
      continue;
    }
    const labelLeft = labelLeftEdge(info);
    const labelRight = labelRightEdge(info);
    // Find the first lane whose right edge doesn't overlap this label.
    let lane = -1;
    const laneSearchLimit = Math.max(laneRight.length + 1, stackedIntervalsByLane.length + 1, MAX_RESTRICT_LANES + 1);
    for (let candidate = 0; candidate < laneSearchLimit; candidate++) {
      const clearsPreviousLabels = laneRight[candidate] === undefined ||
        laneRight[candidate] + metrics.restrictLabelLaneGapCh <= labelLeft;
      if (clearsPreviousLabels && !laneOverlapsReservedStack(candidate, labelLeft, labelRight)) {
        lane = candidate;
        break;
      }
    }
    // Cap lanes: hide labels that would overflow the max lane count.
    if (lane >= MAX_RESTRICT_LANES) {
      collapsedCount++;
      collapsedInfos.push(info);
      info.label.hide();
      info.stalk.hide();
      continue;
    }
    while (laneRight.length <= lane) laneRight.push(Number.NEGATIVE_INFINITY);
    laneRight[lane] = labelRight;
    if (lane > 0) {
      // Bump up by one deterministic compact lane height per extra lane.
      info.label.style.bottom = `${(metrics.restrictLabelBaseBottomEm + lane * metrics.restrictLabelLaneStepEm).toFixed(2)}em`;
    }
  }

  // If any labels were hidden, show an overflow indicator.
  if (collapsedCount > 0) {
    const overflow = document.createElement("button");
    overflow.type = "button";
    overflow.className = "molbio-seq-restrict-label molbio-seq-restrict-overflow";
    overflow.textContent = `+${collapsedCount} more`;
    overflow.setAttribute("aria-expanded", "false");
    setPassiveSequenceLabel(
      overflow,
      `+${collapsedCount} more restriction sites: ${collapsedInfos.map((info) => info.site.enzyme).join(", ")}`,
      { srOnly: true },
    );
    overflow.style.bottom = `${(metrics.restrictLabelBaseBottomEm + MAX_RESTRICT_LANES * metrics.restrictLabelLaneStepEm).toFixed(2)}em`;
    overflow.style.left = `${PREFIX_CHARS}ch`;

    const popover = document.createElement("div");
    const popoverId = `molbio-restriction-overflow-${Math.random().toString(36).slice(2)}`;
    popover.id = popoverId;
    popover.className = "molbio-seq-restrict-overflow-popover";
    popover.hidden = true;
    popover.setAttribute("role", "menu");
    popover.setAttribute("aria-label", "Hidden restriction sites");
    popover.style.left = `${PREFIX_CHARS}ch`;
    overflow.setAttribute("aria-controls", popoverId);

    const closePopover = (restoreFocus = false): void => {
      if (popover.hidden) return;
      popover.hidden = true;
      overflow.setAttribute("aria-expanded", "false");
      if (restoreFocus) overflow.focus({ preventScroll: true });
    };
    const openPopover = (focusFirst = false): void => {
      popover.hidden = false;
      overflow.setAttribute("aria-expanded", "true");
      if (focusFirst) popover.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    };

    for (const info of collapsedInfos) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "molbio-seq-restrict-overflow-option";
      option.setAttribute("role", "menuitem");
      option.dataset.restrictId = info.site.id;
      option.dataset.restrictEnzyme = info.site.enzyme;
      option.dataset.restrictPosition = String(info.site.position);
      option.textContent = `${info.site.enzyme} · ${info.site.position} bp`;
      setPassiveSequenceLabel(option, info.siteLabel, { srOnly: true });
      option.addEventListener("click", (ev) => {
        ev.stopPropagation();
        info.dispatchSite();
        closePopover(true);
      });
      popover.appendChild(option);
    }

    overflow.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (popover.hidden) openPopover(false);
      else closePopover(false);
    });
    overflow.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        openPopover(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closePopover(false);
      }
    });
    popover.addEventListener("keydown", (ev: KeyboardEvent) => {
      const options = Array.from(popover.querySelectorAll<HTMLButtonElement>("button"));
      const current = options.indexOf(popover.ownerDocument.activeElement as HTMLButtonElement);
      let next = current;
      if (ev.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % options.length;
      else if (ev.key === "ArrowUp") next = current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = options.length - 1;
      else if (ev.key === "Escape") {
        ev.preventDefault();
        closePopover(true);
        return;
      } else {
        return;
      }
      ev.preventDefault();
      options[next]?.focus({ preventScroll: true });
    });
    track.addEventListener("focusout", (ev: FocusEvent) => {
      const related = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
      if (related && (overflow.contains(related) || popover.contains(related))) return;
      closePopover(false);
    });
    track.appendChild(overflow);
    track.appendChild(popover);
  }

  // Adjust track height to fit only the visible lanes (plus overflow row if needed).
  // Names placed ahead of the rest count too, so the track is tall enough for their lanes.
  const visibleLanes = Math.min(Math.max(laneRight.length, prePlacedLanes), MAX_RESTRICT_LANES) + (collapsedCount > 0 ? 1 : 0);
  // if any column has stacked labels, reserve enough vertical
  // space for the tallest fixed-offset stack.
  let maxStackDepth = 0;
  for (const count of sitesByColumn.values()) {
    if (count > maxStackDepth) maxStackDepth = count;
  }
  const stackedExtraLanes = Math.max(0, maxStackDepth - 1);
  const effectiveLanes = Math.max(visibleLanes, 1 + stackedExtraLanes);
  if (effectiveLanes > 1) {
    track.style.height = `${metrics.restrictTrackHeightEm + (effectiveLanes - 1) * metrics.restrictLabelLaneStepEm}em`;
  }

  // Deferred pixel repositioning when canvas charWidth was NaN at build time.
  if (canvasEl && deferredLabels.length > 0) {
    deferredCharWidthDispose = onCanvasCharWidthReady(canvasEl, (cw) => {
      for (const { label, leftCols, tickOffsetCols } of deferredLabels) {
        applyOverlayPosition(label, leftCols, 0, cw, CHAR_EM);
        setRestrictionTickOffset(label, tickOffsetCols, cw);
        clearCanvasOverlayPositionPending(label);
      }
    });
  }

  return track;
}

function restrictionLabelHasKeyboardFocus(label: HTMLElement): boolean {
  return label.dataset.restrictPointerFocus !== "true";
}

function setRestrictionStackHoverState(
  track: HTMLElement,
  stackKey: string | undefined,
  enabled: boolean,
): void {
  if (!stackKey) return;
  const root = track.closest<HTMLElement>(".molbio-seq-root") ?? track.closest<HTMLElement>(".molbio-seq-container");
  if (root && enabled) {
    activeRestrictionHoverRoots.add(root);
  }
  const index = root ? restrictionCutRegionIndices.get(root) : undefined;
  track.querySelectorAll<HTMLElement>(
    `.molbio-seq-restrict-label[data-restrict-stacked="true"][data-restrict-stack-key="${cssEscape(stackKey)}"]`,
  ).forEach((label) => {
    label.classList.toggle("is-stack-hovered", enabled);
    if (index) {
      if (enabled) index.activeStackLabels.add(label);
      else index.activeStackLabels.delete(label);
    }
  });
}

function cssEscape(value: string): string {
  return globalThis.CSS?.escape
    ? globalThis.CSS.escape(value)
    : value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function setRestrictionCutRegionState(
  track: HTMLElement,
  site: LinearRestrictionSite,
  className: "is-hovered" | "is-selected",
  enabled: boolean,
): void {
  const root = track.closest<HTMLElement>(".molbio-seq-root") ?? track.closest<HTMLElement>(".molbio-seq-container");
  if (!root) return;
  if (className === "is-hovered" && enabled) {
    activeRestrictionHoverRoots.add(root);
  }
  const index = restrictionCutRegionIndices.get(root);
  if (index) {
    if (className === "is-hovered") {
      if (enabled) {
        for (const prev of index.activeHovered) {
          prev.classList.remove("is-hovered", "is-cut-hovered", "is-bridge-hovered");
        }
        index.activeHovered.clear();

        const candidates = new Set<HTMLElement>();
        index.byId.get(site.id)?.forEach((el) => candidates.add(el));
        index.byTopCut.get(site.topCutPosition)?.forEach((el) => candidates.add(el));
        index.byBottomCut.get(site.bottomCutPosition)?.forEach((el) => candidates.add(el));

        for (const region of candidates) {
          const matches = restrictionCutRegionMatchesSite(region, site);
          let highlighted = matches;
          if (region.classList.contains("molbio-seq-restrict-cut-region")) {
            const top = Number(region.dataset.topCut);
            const bottom = Number(region.dataset.bottomCut);
            const sameNick = region.dataset.restrictCutSide === "top"
              ? top === site.topCutPosition : bottom === site.bottomCutPosition;
            const sameBridge = top === site.topCutPosition && bottom === site.bottomCutPosition;
            if (sameNick) {
              region.classList.add("is-cut-hovered");
              highlighted = true;
            }
            if (sameBridge) {
              region.classList.add("is-bridge-hovered");
              highlighted = true;
            }
          }
          if (matches) region.classList.add("is-hovered");
          if (highlighted) index.activeHovered.add(region);
        }
      } else {
        for (const region of Array.from(index.activeHovered)) {
          const matches = restrictionCutRegionMatchesSite(region, site);
          if (region.classList.contains("molbio-seq-restrict-cut-region")) {
            const top = Number(region.dataset.topCut);
            const bottom = Number(region.dataset.bottomCut);
            const sameNick = region.dataset.restrictCutSide === "top"
              ? top === site.topCutPosition : bottom === site.bottomCutPosition;
            const sameBridge = top === site.topCutPosition && bottom === site.bottomCutPosition;
            if (sameNick) region.classList.remove("is-cut-hovered");
            if (sameBridge) region.classList.remove("is-bridge-hovered");
          }
          if (matches) region.classList.remove("is-hovered");
          if (
            !region.classList.contains("is-hovered")
            && !region.classList.contains("is-cut-hovered")
            && !region.classList.contains("is-bridge-hovered")
          ) {
            index.activeHovered.delete(region);
          }
        }
      }
      return;
    }

    index.byId.get(site.id)?.forEach((region) => {
      if (restrictionCutRegionMatchesSite(region, site)) {
        region.classList.toggle(className, enabled);
      }
    });
    return;
  }

  root.querySelectorAll<HTMLElement>(
    ".molbio-seq-restrict-cut-region, .molbio-seq-restrict-recognition-region",
  ).forEach((region) => {
    const matches = restrictionCutRegionMatchesSite(region, site);
    // Per-enzyme recognition fills keep their identity. The physical nick
    // and step may belong to several enzymes, so either label lights them.
    if (className === "is-hovered" && region.classList.contains("molbio-seq-restrict-cut-region")) {
      const top = Number(region.dataset.topCut);
      const bottom = Number(region.dataset.bottomCut);
      const sameNick = region.dataset.restrictCutSide === "top"
        ? top === site.topCutPosition : bottom === site.bottomCutPosition;
      const sameBridge = top === site.topCutPosition && bottom === site.bottomCutPosition;
      for (const [name, shared] of [["is-cut-hovered", sameNick], ["is-bridge-hovered", sameBridge]] as const) {
        if (enabled) region.classList.toggle(name, shared);
        else if (shared) region.classList.remove(name);
      }
    }
    if (className === "is-hovered" && enabled) {
      region.classList.toggle(className, matches);
    } else if (matches) {
      region.classList.toggle(className, enabled);
    }
  });
}

function restrictionCutRegionMatchesSite(region: HTMLElement, site: LinearRestrictionSite): boolean {
  if (region.dataset.restrictId) return region.dataset.restrictId === site.id;
  const position = Number(region.dataset.restrictPosition);
  return Number.isFinite(position)
    && position === site.position
    && region.dataset.restrictEnzyme === site.enzyme
    && region.dataset.restrictRecognition === site.recognition;
}

function removeRestrictionCutMarks(
  rowEl: HTMLElement,
  cutIndex?: RestrictionCutRegionIndex,
): void {
  const resolvedIndex = cutIndex ?? (() => {
    const root = rowEl.closest<HTMLElement>(".molbio-seq-root") ?? rowEl.closest<HTMLElement>(".molbio-seq-container");
    return root ? restrictionCutRegionIndices.get(root) : undefined;
  })();
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-restrict-cut-region").forEach((el) => {
    resolvedIndex?.remove(el);
    el.remove();
  });
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-restrict-recognition-region").forEach((el) => {
    resolvedIndex?.remove(el);
    el.remove();
  });
}

function refreshRestrictionCutMarks(
  rowEl: HTMLElement,
  row: LinearRow,
  canvasEl?: HTMLCanvasElement,
  cutIndex?: RestrictionCutRegionIndex,
  outMarks?: HTMLElement[],
): void {
  const resolvedIndex = cutIndex ?? (() => {
    const root = rowEl.closest<HTMLElement>(".molbio-seq-root") ?? rowEl.closest<HTMLElement>(".molbio-seq-container");
    return root ? restrictionCutRegionIndices.get(root) : undefined;
  })();
  removeRestrictionCutMarks(rowEl, resolvedIndex);
  if (row.restrictionSites.length === 0) return;

  if (canvasEl) {
    const baseLine = canvasEl.closest<HTMLElement>(".molbio-seq-bases-line");
    if (baseLine) appendCanvasRestrictionCutMarks(baseLine, row, canvasEl, resolvedIndex, outMarks);
    return;
  }

  const topBases = rowEl.querySelector<HTMLElement>(".molbio-seq-bases");
  const bottomBases = rowEl.querySelector<HTMLElement>(".molbio-seq-complement-bases");
  if (topBases) appendRestrictionCutMarks(topBases, row, "top", resolvedIndex, outMarks);
  if (bottomBases) appendRestrictionCutMarks(bottomBases, row, "bottom", resolvedIndex, outMarks);
}

function appendCanvasRestrictionCutMarks(
  baseLine: HTMLElement,
  row: LinearRow,
  canvasEl: HTMLCanvasElement,
  cutIndex?: RestrictionCutRegionIndex,
  outMarks?: HTMLElement[],
): void {
  const paintedNicks = new Set<string>();
  const paintedBridges = new Set<string>();
  for (const site of row.restrictionSites) {
    const visualSpan = restrictionVisualSpan(site);
    appendCanvasTypeIIsRecognitionMark(baseLine, site, canvasEl, cutIndex, outMarks);
    if (!visualSpan) continue;
    const spanCols = visualSpan.endCol - visualSpan.startCol + 1;
    for (const strand of ["top", "bottom"] as const) {
      const cutColumn = strand === "top" ? site.topCutColumn : site.bottomCutColumn;
      if (cutColumn == null) continue;
      const mark = document.createElement("span");
      mark.className = [
        "molbio-seq-restrict-cut-region",
        `molbio-seq-restrict-cut-region--${strand}`,
        "molbio-seq-restrict-cut-region--canvas",
        `molbio-seq-restrict-cut-region--${site.overhangKind}`,
        site.typeIIs ? "molbio-seq-restrict-cut-region--type-iis" : "",
      ].filter(Boolean).join(" ");
      stampRestrictionCutRegion(mark, site, cutColumn, strand, visualSpan);
      deduplicateRestrictionCutStrokes(mark, paintedNicks, paintedBridges);
      mark.dataset.restrictCanvasStrand = strand;
      mark.setAttribute("aria-hidden", "true");

      if (spanCols <= 1) mark.dataset.restrictNarrowCut = "true";
      const leftCols = CANVAS_BASE_PREFIX_CHARS + visualSpan.startCol;
      const widthCols = Math.max(1, spanCols);
      const applyPosition = (cw: number): void => {
        applyOverlayPosition(
          mark,
          leftCols,
          widthCols,
          cw,
          CHAR_EM,
        );
        applyCanvasRestrictionOverlayLane(mark, canvasEl, strand);
        clearCanvasOverlayPositionPending(mark);
      };
      if (applyCanvasOverlayPosition(mark, leftCols, widthCols, canvasEl)) {
        applyCanvasRestrictionOverlayLane(mark, canvasEl, strand);
      } else {
        onCanvasCharWidthReady(canvasEl, applyPosition);
      }
      baseLine.appendChild(mark);
      cutIndex?.add(mark);
      outMarks?.push(mark);
    }
  }
}

function appendRestrictionCutMarks(
  basesContainer: HTMLElement,
  row: LinearRow,
  strand: "top" | "bottom",
  cutIndex?: RestrictionCutRegionIndex,
  outMarks?: HTMLElement[],
): void {
  const paintedNicks = new Set<string>();
  const paintedBridges = new Set<string>();
  for (const site of row.restrictionSites) {
    const visualSpan = restrictionVisualSpan(site);
    appendTypeIIsRecognitionMark(basesContainer, site, strand, cutIndex, outMarks);
    if (!visualSpan) continue;
    const cutColumn = strand === "top" ? site.topCutColumn : site.bottomCutColumn;
    if (cutColumn == null) continue;
    const mark = document.createElement("span");
    mark.className = [
      "molbio-seq-restrict-cut-region",
      `molbio-seq-restrict-cut-region--${strand}`,
      `molbio-seq-restrict-cut-region--${site.overhangKind}`,
      site.typeIIs ? "molbio-seq-restrict-cut-region--type-iis" : "",
    ].filter(Boolean).join(" ");
    stampRestrictionCutRegion(mark, site, cutColumn, strand, visualSpan);
    deduplicateRestrictionCutStrokes(mark, paintedNicks, paintedBridges);
    mark.setAttribute("aria-hidden", "true");
    mark.style.left = `${visualSpan.startCol}ch`;
    const spanCols = visualSpan.endCol - visualSpan.startCol + 1;
    mark.style.width = `${Math.max(1, spanCols)}ch`;
    if (spanCols <= 1) mark.dataset.restrictNarrowCut = "true";
    basesContainer.appendChild(mark);
    cutIndex?.add(mark);
    outMarks?.push(mark);
  }
}

/** Keep per-site overlays for recognition/selection, but paint physical cuts once per row. */
function deduplicateRestrictionCutStrokes(
  mark: HTMLElement,
  paintedNicks: Set<string>,
  paintedBridges: Set<string>,
): void {
  const nickKey = `${mark.dataset.restrictCutSide}:${mark.dataset.restrictCutColumn}`;
  mark.dataset.restrictCutLine = String(!paintedNicks.has(nickKey));
  paintedNicks.add(nickKey);
  if (mark.dataset.restrictBridgeLine === "true") {
    const bridgeKey = `${mark.dataset.topCut}:${mark.dataset.bottomCut}`;
    if (paintedBridges.has(bridgeKey)) mark.dataset.restrictBridgeLine = "false";
    paintedBridges.add(bridgeKey);
  }
}

function appendCanvasTypeIIsRecognitionMark(
  baseLine: HTMLElement,
  site: LinearRestrictionSite,
  canvasEl: HTMLCanvasElement,
  cutIndex?: RestrictionCutRegionIndex,
  outMarks?: HTMLElement[],
): void {
  const recognitionSpan = typeIIsRecognitionVisualSpan(site);
  if (!recognitionSpan) return;
  const spanCols = recognitionSpan.endCol - recognitionSpan.startCol + 1;
  const leftCols = CANVAS_BASE_PREFIX_CHARS + recognitionSpan.startCol;
  const widthCols = Math.max(1, spanCols);
  for (const strand of ["top", "bottom"] as const) {
    const mark = document.createElement("span");
    mark.className = [
      "molbio-seq-restrict-recognition-region",
      `molbio-seq-restrict-recognition-region--${strand}`,
      "molbio-seq-restrict-recognition-region--canvas",
      "molbio-seq-restrict-recognition-region--type-iis",
    ].join(" ");
    stampRestrictionRecognitionRegion(mark, site, strand, recognitionSpan);
    mark.dataset.restrictCanvasStrand = strand;
    mark.setAttribute("aria-hidden", "true");
    const applyPosition = (cw: number): void => {
      applyOverlayPosition(mark, leftCols, widthCols, cw, CHAR_EM);
      applyCanvasRestrictionOverlayLane(mark, canvasEl, strand);
      clearCanvasOverlayPositionPending(mark);
    };
    if (applyCanvasOverlayPosition(mark, leftCols, widthCols, canvasEl)) {
      applyCanvasRestrictionOverlayLane(mark, canvasEl, strand);
    } else {
      onCanvasCharWidthReady(canvasEl, applyPosition);
    }
    baseLine.appendChild(mark);
    cutIndex?.add(mark);
    outMarks?.push(mark);
  }
}

function appendTypeIIsRecognitionMark(
  basesContainer: HTMLElement,
  site: LinearRestrictionSite,
  strand: "top" | "bottom",
  cutIndex?: RestrictionCutRegionIndex,
  outMarks?: HTMLElement[],
): void {
  const recognitionSpan = typeIIsRecognitionVisualSpan(site);
  if (!recognitionSpan) return;
  const mark = document.createElement("span");
  mark.className = [
    "molbio-seq-restrict-recognition-region",
    `molbio-seq-restrict-recognition-region--${strand}`,
    "molbio-seq-restrict-recognition-region--type-iis",
  ].join(" ");
  stampRestrictionRecognitionRegion(mark, site, strand, recognitionSpan);
  mark.setAttribute("aria-hidden", "true");
  mark.style.left = `${recognitionSpan.startCol}ch`;
  mark.style.width = `${Math.max(1, recognitionSpan.endCol - recognitionSpan.startCol + 1)}ch`;
  basesContainer.appendChild(mark);
  cutIndex?.add(mark);
  outMarks?.push(mark);
}

type RestrictionVisualSpan = {
  startCol: number;
  endCol: number;
  source: "recognition" | "cut";
};

function validSpan(startCol: number | null, endCol: number | null): startCol is number {
  return startCol != null && endCol != null && endCol >= startCol;
}

function restrictionVisualSpan(site: LinearRestrictionSite): RestrictionVisualSpan | null {
  if (
    !site.typeIIs &&
    validSpan(site.recognitionStartCol, site.recognitionEndCol)
  ) {
    return {
      startCol: site.recognitionStartCol,
      endCol: site.recognitionEndCol!,
      source: "recognition",
    };
  }
  if (validSpan(site.cutSpanStartCol, site.cutSpanEndCol)) {
    return {
      startCol: site.cutSpanStartCol,
      endCol: site.cutSpanEndCol!,
      source: "cut",
    };
  }
  return null;
}

function typeIIsRecognitionVisualSpan(site: LinearRestrictionSite): RestrictionVisualSpan | null {
  if (
    site.typeIIs &&
    validSpan(site.recognitionStartCol, site.recognitionEndCol)
  ) {
    return {
      startCol: site.recognitionStartCol,
      endCol: site.recognitionEndCol!,
      source: "recognition",
    };
  }
  return null;
}

function stampRestrictionRecognitionRegion(
  mark: HTMLElement,
  site: LinearRestrictionSite,
  strand: "top" | "bottom",
  visualSpan: RestrictionVisualSpan,
): void {
  mark.dataset.restrictEnzyme = site.enzyme;
  mark.dataset.restrictId = site.id;
  mark.dataset.restrictPosition = String(site.position);
  mark.dataset.restrictRecognition = site.recognition;
  mark.dataset.restrictRecognitionStart = String(site.recognitionStart);
  mark.dataset.restrictRecognitionEnd = String(site.recognitionEnd);
  mark.dataset.restrictRecognitionStartCol = String(visualSpan.startCol);
  mark.dataset.restrictRecognitionEndCol = String(visualSpan.endCol);
  mark.dataset.restrictCutSide = strand;
  mark.dataset.restrictVisualSpan = visualSpan.source;
  mark.dataset.restrictVisualSpanStartCol = String(visualSpan.startCol);
  mark.dataset.restrictVisualSpanEndCol = String(visualSpan.endCol);
  mark.dataset.topCut = String(site.topCutPosition);
  mark.dataset.bottomCut = String(site.bottomCutPosition);
  mark.dataset.restrictTypeIIs = "true";
}

function stampRestrictionCutRegion(
  mark: HTMLElement,
  site: LinearRestrictionSite,
  cutColumn: number,
  strand: "top" | "bottom",
  visualSpan: RestrictionVisualSpan,
): void {
  mark.dataset.restrictEnzyme = site.enzyme;
  mark.dataset.restrictId = site.id;
  mark.dataset.restrictPosition = String(site.position);
  mark.dataset.restrictRecognition = site.recognition;
  mark.dataset.restrictRecognitionStart = String(site.recognitionStart);
  mark.dataset.restrictRecognitionEnd = String(site.recognitionEnd);
  if (site.recognitionStartCol != null) {
    mark.dataset.restrictRecognitionStartCol = String(site.recognitionStartCol);
  }
  if (site.recognitionEndCol != null) {
    mark.dataset.restrictRecognitionEndCol = String(site.recognitionEndCol);
  }
  mark.dataset.restrictOverhangKind = site.overhangKind;
  mark.dataset.restrictOverhangLength = String(site.overhangLength);
  mark.dataset.restrictOverhangStart = String(site.overhangStartPosition);
  mark.dataset.restrictOverhangEnd = String(site.overhangEndPosition);
  mark.dataset.restrictCutColumn = String(cutColumn);
  mark.dataset.restrictCutSide = strand;
  mark.dataset.restrictVisualSpan = visualSpan.source;
  mark.dataset.restrictVisualSpanStartCol = String(visualSpan.startCol);
  mark.dataset.restrictVisualSpanEndCol = String(visualSpan.endCol);
  mark.dataset.topCut = String(site.topCutPosition);
  mark.dataset.bottomCut = String(site.bottomCutPosition);
  mark.style.setProperty("--molbio-restrict-cut-frac", restrictionCutFraction(site, cutColumn, visualSpan));
  stampRestrictionCutBridge(mark, site, strand, visualSpan);
  if (site.typeIIs) mark.dataset.restrictTypeIIs = "true";
}

function stampRestrictionCutBridge(
  mark: HTMLElement,
  site: LinearRestrictionSite,
  strand: "top" | "bottom",
  visualSpan: RestrictionVisualSpan,
): void {
  const topColumn = site.topCutColumn;
  const bottomColumn = site.bottomCutColumn;
  const onlyColumn = topColumn == null ? bottomColumn : bottomColumn == null ? topColumn : null;
  if (onlyColumn != null && site.overhangKind !== "blunt" && site.topCutPosition !== site.bottomCutPosition) {
    // The row ends inside the step: the line runs from this cut to the row end where the step goes on.
    const fraction = restrictionCutFractionNumber(site, onlyColumn, visualSpan);
    const runsRight = (site.overhangKind === "5prime") === (strand === "top");
    const width = runsRight ? 100 - fraction : fraction;
    mark.dataset.restrictBridgeLine = width > 0 ? "true" : "false";
    mark.style.setProperty("--molbio-restrict-cut-bridge-left", `${formatPercentNumber(runsRight ? fraction : 0)}%`);
    mark.style.setProperty("--molbio-restrict-cut-bridge-width", `${formatPercentNumber(width)}%`);
    return;
  }
  if (strand !== "top" || topColumn == null || bottomColumn == null) {
    mark.dataset.restrictBridgeLine = "false";
    mark.style.removeProperty("--molbio-restrict-cut-bridge-left");
    mark.style.removeProperty("--molbio-restrict-cut-bridge-width");
    return;
  }

  const topFraction = restrictionCutFractionNumber(site, topColumn, visualSpan);
  const bottomFraction = restrictionCutFractionNumber(site, bottomColumn, visualSpan);
  const bridgeLeft = Math.min(topFraction, bottomFraction);
  const bridgeWidth = Math.abs(topFraction - bottomFraction);
  mark.dataset.restrictBridgeLine = bridgeWidth > 0 ? "true" : "false";
  mark.style.setProperty("--molbio-restrict-cut-bridge-left", `${formatPercentNumber(bridgeLeft)}%`);
  mark.style.setProperty("--molbio-restrict-cut-bridge-width", `${formatPercentNumber(bridgeWidth)}%`);
}

function restrictionCutFraction(
  site: LinearRestrictionSite,
  cutColumn: number,
  visualSpan = restrictionVisualSpan(site),
): string {
  return `${formatPercentNumber(restrictionCutFractionNumber(site, cutColumn, visualSpan))}%`;
}

function restrictionCutFractionNumber(
  _site: LinearRestrictionSite,
  cutColumn: number,
  visualSpan: RestrictionVisualSpan | null = null,
): number {
  if (!visualSpan) return 50;
  const spanCols = Math.max(1, visualSpan.endCol - visualSpan.startCol + 1);
  // Cut columns identify the base immediately before the nick boundary. Convert
  // to the boundary coordinate so sticky ends mark the outside edges of the
  // highlighted overhang.
  const boundaryCol = cutColumn + 1;
  const clamped = Math.max(visualSpan.startCol, Math.min(visualSpan.endCol + 1, boundaryCol));
  const fraction = ((clamped - visualSpan.startCol) / spanCols) * 100;
  return Math.max(0, Math.min(100, fraction));
}

function formatPercentNumber(value: number): string {
  return Math.max(0, Math.min(100, value)).toFixed(3).replace(/\.?0+$/, "");
}

function formatRestrictionCutSummary(site: LinearRestrictionSite): string {
  const typeIIsSummary = formatRestrictionTypeIIsOffsetSummary(site);
  if (site.overhangKind === "blunt" || site.overhangLength === 0) {
    return [
      `blunt cut at bp ${site.topCutPosition}`,
      typeIIsSummary,
    ].filter(Boolean).join("; ");
  }
  const side = site.overhangKind === "5prime" ? "5' overhang" : "3' overhang";
  return [
    `${site.overhangLength}-base ${side}`,
    `top nick after bp ${site.topCutPosition}, bottom nick after bp ${site.bottomCutPosition}`,
    typeIIsSummary,
  ].filter(Boolean).join("; ");
}

function formatRestrictionTypeIIsOffsetSummary(site: LinearRestrictionSite): string | null {
  if (!site.typeIIs || site.typeIIsTopOffset == null || site.typeIIsBottomOffset == null) return null;
  return `Type IIS: cuts top ${formatRestrictionSignedOffset(site.typeIIsTopOffset)} · bottom ${formatRestrictionSignedOffset(site.typeIIsBottomOffset)} from site ${site.recognitionStart}..${site.recognitionEnd}`;
}

function formatRestrictionSignedOffset(value: number): string {
  if (value === 0) return "0";
  return value > 0 ? `+${value}` : String(value);
}

// ────────────────────────────────────────────────────────────────────────────
// Primer binding site track
// ────────────────────────────────────────────────────────────────────────────

/** Each primer lane is one 24 px target; lanes abut, so targets never overlap. */
const PRIMER_LANE_PX = 24;
/** On a touch screen the target is 44 px each way (styles.css, pointer: coarse). */
const PRIMER_TOUCH_LANE_PX = 44;

/**
 * Build the primer binding site track: one named bar per site.
 * Each bar spans the site's columns, carries a 3′ arrowhead in the row
 * that holds the site's 3′ end, and sits in its own 24 px lane when sites
 * overlap. The track is exactly as tall as the lanes it needs.
 */
function buildPrimerBindingTrack(
  sites: RowPrimerBindingSite[],
  numCols: number,
  row: Pick<LinearRow, "startBase">,
  plasmidLength: number,
  canvasEl?: HTMLCanvasElement,
): HTMLElement {
  const track = document.createElement("div");
  track.className = "molbio-seq-primer-track";

  const PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;

  // Canvas charWidth for pixel-accurate positioning.
  const cwRawP = canvasEl?.dataset.charWidth;
  const initialCwP = cwRawP ? Number.parseFloat(cwRawP) : NaN;
  const cwValidP = Number.isFinite(initialCwP) && initialCwP > 0;
  const deferredSites: Array<{ primerSite: HTMLElement; leftCols: number; widthCols: number }> = [];

  // Lane packing widens a short fragment to the columns its button covers,
  // which is as wide as its lane is tall.
  const lanePx = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)")?.matches
    ? PRIMER_TOUCH_LANE_PX : PRIMER_LANE_PX;
  const minTargetCols = Math.ceil(lanePx / (cwValidP ? initialCwP : 6));
  const bpAtCol = (col: number): number => {
    const length = Math.max(1, plasmidLength);
    return ((((row.startBase - 1 + col) % length) + length) % length) + 1;
  };
  // A candidate's 5′ tail overhangs its 5′ end in the row that holds it,
  // within the row; its lane keeps the overhang clear of other sites.
  const tailColsOf = (site: RowPrimerBindingSite): number => !site.tailLength ? 0
    : site.strand === 1
      ? (bpAtCol(site.startCol) === site.startBp ? Math.min(site.tailLength, site.startCol) : 0)
      : (bpAtCol(site.endCol) === site.endBp ? Math.min(site.tailLength, numCols - 1 - site.endCol) : 0);
  const lanes = assignFeatureLanes(sites.map((site) => {
    const pad = Math.max(0, Math.ceil((minTargetCols - (site.endCol - site.startCol + 1)) / 2)) + tailColsOf(site);
    return { start: site.startCol - pad, end: site.endCol + pad, site };
  }));
  const laneOf = new Map(lanes.map(({ span, lane }) => [span.site, lane]));
  const laneCount = lanes.reduce((max, { lane }) => Math.max(max, lane + 1), 1);
  track.dataset.primerLanes = String(laneCount);
  track.style.cssText = [
    "position: relative",
    "overflow: visible",
    `width: ${numCols + SEQUENCE_BASE_PREFIX_CHARS}ch`,
    `height: ${laneCount * lanePx}px`,
  ].join(";");

  for (const site of sites) {
    const lane = laneOf.get(site) ?? 0;
    const primerSite = document.createElement("span");
    primerSite.className = site.preview ? "molbio-seq-primer-site is-preview" : "molbio-seq-primer-site";
    primerSite.dataset.primerLane = String(lane);
    primerSite.style.top = `${lane * lanePx}px`;
    const cols = site.endCol - site.startCol + 1;
    const leftCols = PREFIX_CHARS + site.startCol;
    if (canvasEl) {
      if (!applyCanvasOverlayPosition(primerSite, leftCols, cols, canvasEl)) {
        deferredSites.push({ primerSite, leftCols, widthCols: cols });
      }
    } else {
      applyOverlayPosition(primerSite, leftCols, cols, initialCwP, CHAR_EM);
    }
    const primerTitle = `${site.primerName} (${site.strand === 1 ? "+" : "-"} strand, ${site.startBp.toLocaleString("en-US")}–${site.endBp.toLocaleString("en-US")} bp)`;
    primerSite.dataset.primerSummary = primerTitle;
    const dispatchPrimer = (): void => {
      const siteRoot = track.closest(".molbio-seq-root");
      const siteRow = track.closest<HTMLElement>(".molbio-seq-row-container");
      if (siteRoot && siteRow) siteClickRows.set(siteRoot, siteRow);
      try {
        siteRoot?.dispatchEvent(
          new CustomEvent("molbio-select-primer-binding", {
            detail: {
              primerName: site.primerName,
              strand: site.strand,
              startBp: site.startBp,
              endBp: site.endBp,
            },
            bubbles: true,
          }),
        );
      } finally {
        if (siteRoot) siteClickRows.delete(siteRoot);
      }
    };
    const hotspot = document.createElement("button");
    hotspot.type = "button";
    hotspot.className = `molbio-seq-primer-hotspot ${site.strand === 1 ? "is-forward" : "is-reverse"}`;
    hotspot.setAttribute("aria-label", primerTitle);
    hotspot.addEventListener("click", (ev) => {
      ev.stopPropagation();
      dispatchPrimer();
    });
    hotspot.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        dispatchPrimer();
      }
    });
    // The bar spans the site's columns; the 3′ end gets the arrowhead only in
    // the row that holds it, and a flat edge where the site continues.
    const bar = document.createElement("span");
    bar.className = "molbio-seq-primer-bar";
    const threePrimeHere = site.strand === 1
      ? bpAtCol(site.endCol) === site.endBp
      : bpAtCol(site.startCol) === site.startBp;
    if (threePrimeHere) bar.classList.add(site.strand === 1 ? "has-head-end" : "has-head-start");
    const name = document.createElement("span");
    name.className = "molbio-seq-primer-name";
    name.setAttribute("aria-hidden", "true");
    name.textContent = site.primerName;
    bar.appendChild(name);
    hotspot.appendChild(bar);
    primerSite.appendChild(hotspot);
    track.appendChild(primerSite);
    const tail = tailColsOf(site);
    if (tail > 0) {
      // A raised band off the 5′ end: the overhang that does not pair.
      const flap = document.createElement("span");
      flap.className = "molbio-seq-primer-tail";
      flap.setAttribute("aria-hidden", "true");
      flap.style.cssText = `position:absolute;top:${lane * lanePx + 4}px;height:4px;background:var(--interactive-accent)`;
      const flapLeft = site.strand === 1 ? leftCols - tail : leftCols + cols;
      if (canvasEl) {
        if (!applyCanvasOverlayPosition(flap, flapLeft, tail, canvasEl)) {
          deferredSites.push({ primerSite: flap, leftCols: flapLeft, widthCols: tail });
        }
      } else {
        applyOverlayPosition(flap, flapLeft, tail, initialCwP, CHAR_EM);
      }
      track.appendChild(flap);
    }
  }

  // Deferred pixel repositioning when canvas charWidth was NaN at build time.
  if (canvasEl && deferredSites.length > 0) {
    onCanvasCharWidthReady(canvasEl, (cw) => {
      for (const { primerSite, leftCols, widthCols } of deferredSites) {
        if (primerSite.dataset.canvasPositionPending !== "true") continue;
        applyOverlayPosition(primerSite, leftCols, widthCols, cw, CHAR_EM);
        clearCanvasOverlayPositionPending(primerSite);
      }
    });
  }

  return track;
}

// ────────────────────────────────────────────────────────────────────────────
// Ruler tick row
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a thin numeric ruler row below the feature track and above the bases.
 * Tick positions are at regular intervals aligned with base columns.
 * ~5 ticks per row: interval = Math.ceil(totalBases / wrap / 5) * 5.
 * Bookmarks are rendered as flags above the ruler.
 */
function buildRulerRow(
  row: LinearRow,
  recordLength: number,
  wrap: number,
  applySelection?: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  prefixChars = 6,
  canvasEl?: HTMLCanvasElement,
): HTMLElement {
  const ruler = document.createElement("div");
  ruler.className = "molbio-seq-ruler";

  // Prefix spacer to align with position-number prefix (5-char + 1 space = 6ch).
  const PREFIX_CHARS = prefixChars;

  // Compute tick interval using wrap-based fixed steps.
  const interval = computeRulerInterval(wrap);

  // Determine the first tick position that lands within this row.
  // Ticks are at absolute positions that are multiples of `interval`.
  const rowStartAbs = row.startBase;

  // Find first tick at or after this row start that is a multiple of interval.
  const firstTickAbs = Math.ceil(rowStartAbs / interval) * interval;

  for (let tickAbs = firstTickAbs; ; tickAbs += interval) {
    // Convert absolute position to 0-based column within this row.
    const col = tickAbs - rowStartAbs;
    if (col >= row.bases.length) break;

    const tick = document.createElement("span");
    tick.className = "molbio-seq-ruler-tick";
    tick.textContent = String(((tickAbs - 1) % recordLength) + 1);
    // Marks the tick over a DOM row's last base, whose position the row's end number prints too.
    // A canvas row paints no end number for that base.
    if (!canvasEl && col === row.bases.length - 1) tick.dataset.rowEnd = "true";
    const tickLeftCols = PREFIX_CHARS + col;
    if (canvasEl) {
      applyCanvasOverlayPosition(tick, tickLeftCols, 0, canvasEl);
    } else {
      // left = PREFIX_CHARS * 1ch + col * 1ch = (PREFIX_CHARS + col)ch
      tick.style.left = `${tickLeftCols * CHAR_EM}ch`;
    }
    ruler.appendChild(tick);
  }

  // ── Bookmarks ─────────────────────────────────────────────────────────────
  if (row.rowBookmarks) {
    for (const bm of row.rowBookmarks) {
      const flag = document.createElement("div");
      flag.className = "molbio-seq-bookmark";
      const flagLeftCols = PREFIX_CHARS + bm.column;
      if (canvasEl) {
        applyCanvasOverlayPosition(flag, flagLeftCols, 0, canvasEl);
      } else {
        flag.style.left = `${flagLeftCols * CHAR_EM}ch`;
      }
      flag.dataset.bookmarkPos = String(bm.pos);
      flag.dataset.bookmarkName = bm.name;
      flag.setAttribute("tabindex", "0");
      flag.setAttribute("role", "button");
      flag.setAttribute("aria-label", `Jump to bookmark: ${bm.name}`);

      // Clicking the flag scrolls to + selects that base.
      if (applySelection) {
        flag.addEventListener("click", (e) => {
          e.stopPropagation();
          applySelection(row.rangeOffset + bm.column, row.rangeOffset + bm.column, { kind: "cursor" });
        });
        flag.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            flag.click();
          }
        });
      }

      // Small × remove button (visible on hover via CSS).
      const removeBtn = document.createElement("span");
      removeBtn.className = "molbio-seq-bookmark-remove";
      removeBtn.textContent = "\u00D7"; // ×
      removeBtn.setAttribute("tabindex", "0");
      removeBtn.setAttribute("role", "button");
      removeBtn.setAttribute("aria-label", `Remove bookmark: ${bm.name}`);
      // The actual removal is handled by the view layer via a custom event.
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        flag.dispatchEvent(new CustomEvent("molbio-bookmark-remove", {
          bubbles: true,
          detail: { pos: bm.pos, name: bm.name },
        }));
      });
      removeBtn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          removeBtn.click();
        }
      });
      flag.appendChild(removeBtn);

      ruler.appendChild(flag);
    }
  }

  return ruler;
}

// ────────────────────────────────────────────────────────────────────────────
// Color utilities
// ────────────────────────────────────────────────────────────────────────────

/** Share of a feature's colour on its bars in the rows. */
const FEATURE_BAND_FILL_ALPHA = 0.45;

/**
 * Convert a `#RRGGBB` or `#RGB` hex color string to an `rgba(R,G,B,alpha)` string.
 * If `hex` is a CSS variable reference (`var(--...)`) or otherwise unparseable,
 * returns a fallback semi-transparent color so callers never receive an invalid value.
 */
function hexToRgba(hex: string, alpha: number): string {
  const fallback = `rgba(150,150,150,${alpha})`;
  if (!hex || hex.startsWith("var(")) return fallback;
  // Normalize: strip whitespace, ensure leading '#'.
  const cleaned = hex.trim().replace(/^#?/, "#");
  let r: number, g: number, b: number;
  if (/^#[0-9a-f]{6}$/i.test(cleaned)) {
    r = parseInt(cleaned.slice(1, 3), 16);
    g = parseInt(cleaned.slice(3, 5), 16);
    b = parseInt(cleaned.slice(5, 7), 16);
  } else if (/^#[0-9a-f]{3}$/i.test(cleaned)) {
    r = parseInt(cleaned[1] + cleaned[1], 16);
    g = parseInt(cleaned[2] + cleaned[2], 16);
    b = parseInt(cleaned[3] + cleaned[3], 16);
  } else {
    return fallback;
  }
  return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * Return a text color (dark or light) that contrasts well with the given
 * background hex color. Uses relative luminance (ITU-R BT.601).
 * Falls back to undefined (caller should not set inline color) when the
 * hex string is a CSS variable reference or otherwise unparseable.
 *
 * It also returns the classification ("dark" | "light")
 * so callers can stamp a `data-feature-text-color` attribute on the bar.
 * That attribute lets the CSS swap the halo direction (white halo for
 * dark text, black halo for light text) — important for pastel custom
 * colors like `#ffe6cc`, where white text with a white halo would disappear
 * into the background.
 *
 * The luminance threshold is 0.6 so that mid-range pastels are correctly
 * classified as "needs dark text" (e.g. #ffe6cc with lum=0.84, #d9efe6 with
 * lum=0.91, #b3d4a6 with lum=0.74). It handles the borderline cases without
 * affecting clearly-saturated colors.
 */
function textColorForBg(color: string): {
  color: string;
  classification: "dark" | "light";
} | undefined {
  if (!color || color.startsWith("var(")) return undefined;
  let r: number, g: number, b: number;
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color.trim());
  if (rgbMatch) {
    r = parseInt(rgbMatch[1], 10);
    g = parseInt(rgbMatch[2], 10);
    b = parseInt(rgbMatch[3], 10);
  } else {
    const cleaned = color.trim().replace(/^#?/, "#");
    if (/^#[0-9a-f]{6}$/i.test(cleaned)) {
      r = parseInt(cleaned.slice(1, 3), 16);
      g = parseInt(cleaned.slice(3, 5), 16);
      b = parseInt(cleaned.slice(5, 7), 16);
    } else if (/^#[0-9a-f]{3}$/i.test(cleaned)) {
      r = parseInt(cleaned[1] + cleaned[1], 16);
      g = parseInt(cleaned[2] + cleaned[2], 16);
      b = parseInt(cleaned[3] + cleaned[3], 16);
    } else {
      return undefined;
    }
  }
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  // Threshold 0.6 — see helper doc above.
  if (lum > 0.6) {
    return { color: "rgba(0,0,0,0.85)", classification: "dark" };
  }
  return { color: "rgba(255,255,255,0.95)", classification: "light" };
}

/**
 * Word-boundary truncation for feature bar labels.
 *
 * CSS `text-overflow: ellipsis` clips mid-CHARACTER and produces ugly
 * artifacts like `"tacked wraparound circular feature ze…"`.  Truncation
 * here happens at WORD boundaries, dropping trailing words until the result
 * fits in the available column width — much more readable.
 *
 * Strategy: budget = segCols minus a small interior pad (the bar reserves
 * ~1-2ch on each side for chevron + arrow + breathing room).  If the full
 * name fits, return as-is.  Otherwise iteratively drop the last word from
 * the visible prefix, appending an ellipsis, until the prefix + ellipsis
 * fits in the budget.  If even the first word is too long, fall back to
 * letting CSS do mid-word ellipsis (we can't usefully shorten one word).
 *
 * Returns `{ display, isTruncated }` so callers can stamp a data attribute
 * for screen readers / hover-to-reveal behaviour.  The full name is always
 * preserved on `data-feature-full-name` separately by the caller.
 */
function truncateFeatureLabel(
  name: string,
  segCols: number,
  fitsBar?: (text: string) => boolean,
  fitsClip?: (text: string) => boolean,
): { display: string; isTruncated: boolean; suggestHide: boolean } {
  // Interior pad: chevron eats ~0.5ch, arrow/border ~1ch, breathing room ~1ch.
  // Net usable budget ≈ segCols - 2.  When the bar is very small (segCols < 5)
  // CSS already hides the label, so this helper is invoked only when there's
  // meaningful room to render at least a word.
  const budget = Math.max(3, segCols - 2);
  // A caller that knows the name's real width passes `fitsBar`; otherwise one
  // character is taken to be one base cell wide.
  const fits = fitsBar ?? ((text: string) => text.length <= budget);
  if (fits(name)) return { display: name, isTruncated: false, suggestHide: false };
  // A name that ends in a parenthesis keeps its first letter, so "6xHis (N-terminal)"
  // and "6xHis (C-terminal)" read "6xHis…(N)" and "6xHis…(C)" instead of both "6xHis…".
  const paren = /^(.*\S)\s+\(\s*([^\s)])[^)]*\)$/.exec(name);
  if (paren) {
    const head = paren[1].split(/\s+/);
    for (let n = head.length; n >= 1; n--) {
      const candidate = `${head.slice(0, n).join(" ")}…(${paren[2]})`;
      if (fits(candidate)) return { display: candidate, isTruncated: true, suggestHide: false };
    }
  }
  const words = name.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return { display: "", isTruncated: true, suggestHide: true };
  if (words.length === 1) {
    // Single-word name longer than budget — return the full name and let
    // CSS ellipsis handle mid-char clipping.  Mid-word clipping is the
    // best we can do without hyphenation rules.  Suggest hiding when the
    // word is so much longer than the budget that the visible prefix
    // ("Stack…") reads as broken UI noise rather than informative.
    // A word the bar's clip box is known to hold (`fitsClip`) shows whole, so it
    // is neither hidden nor marked as shortened.
    if (fitsClip?.(name)) return { display: name, isTruncated: false, suggestHide: false };
    return { display: name, isTruncated: true, suggestHide: words[0].length > budget + 2 };
  }
  // Try progressively shorter word-prefixes (n=words.length-1, …, 1).
  // Append "…" and check if the result fits in the budget.  The ellipsis
  // character counts as 1 character (rendered ~1ch wide).
  for (let n = words.length - 1; n >= 1; n--) {
    const candidate = words.slice(0, n).join(" ") + "…";
    if (fits(candidate)) return { display: candidate, isTruncated: true, suggestHide: false };
  }
  // Even the first word + "…" overflows — hiding is cleaner than letting
  // CSS mid-clip the first word into noise ("Stack..."). The colored bar
  // still communicates "feature present"; the tooltip carries the name.
  // A measured first word that misses by a few pixels only ("lac…" on a bar with
  // cells for all four characters) still shows, and CSS cuts what is over.
  return { display: words[0] + "…", isTruncated: true, suggestHide: words[0].length + 1 > budget };
}

/** The label for a bar `segCols` wide; hidden when fewer than three characters fit (a lone "M<" is noise; the name stays in the tooltip). */
export function truncateFeatureLabelAtWordBoundary(
  name: string,
  segCols: number,
  fitsBar?: (text: string) => boolean,
  fitsClip?: (text: string) => boolean,
): { display: string; isTruncated: boolean; suggestHide: boolean } {
  const label = truncateFeatureLabel(name, segCols, fitsBar, fitsClip);
  return segCols - 2 < 3 ? { ...label, suggestHide: true } : label;
}

/** The face feature names are set in on a Workbench bar (styles.css gives `.molbio-seq-feature-label-text` the same). */
const FEATURE_NAME_FONT_PX = 11;
const FEATURE_NAME_FONT_WEIGHT = 600;
/** Space a bar keeps clear of its name: the arrow head or chevron on one side and a little air on the other. */
const FEATURE_NAME_BAR_PAD_PX = 16;

/**
 * Text whose width is the sum of its letters' widths: Latin, Greek and Cyrillic
 * letters without combining marks, with common punctuation and symbols. Anything
 * else (combining marks, joined scripts, emoji sequences) is measured whole.
 */
const FEATURE_NAME_PER_LETTER_TEXT = /^[\u0020-\u024F\u0370-\u03FF\u0400-\u0482\u048A-\u04FF\u2010-\u205E\u2070-\u209F\u20A0-\u20C0\u2190-\u21FF]*$/;
const FEATURE_NAME_WHOLE_WIDTH_LIMIT = 4096;

interface FeatureNameMeasureCache {
  context: CanvasRenderingContext2D | null;
  advances: Map<string, number>;
  wholeWidths: Map<string, number>;
}

/** Measured widths per document and per font: fonts load per document, and one face can be measured only in its own. */
const featureNameMeasureCaches = new WeakMap<Document, Map<string, FeatureNameMeasureCache>>();
const fontLoadWatchedDocuments = new WeakSet<Document>();

type DocumentWithFonts = Document & { fonts?: FontFaceSet };

/** Forgets measurements made in `doc` whenever one of its fonts finishes loading, so a fallback face's widths do not outlive it. */
function watchDocumentFontLoads(doc: Document): void {
  if (fontLoadWatchedDocuments.has(doc)) return;
  fontLoadWatchedDocuments.add(doc);
  const fonts = (doc as DocumentWithFonts).fonts;
  if (!fonts || typeof fonts.addEventListener !== "function") return;
  fonts.addEventListener("loadingdone", () => {
    featureNameMeasureCaches.delete(doc);
    monospaceCellMeasure = null;
  });
}

/**
 * The font a Workbench feature name is drawn in under `host`, read from the look's
 * tokens once per render pass (styles.css gives `.molbio-seq-feature-label-text`
 * the same face, size and weight, with no letter spacing). Null when names cannot
 * be measured exactly: no computed style, or the face has not finished loading.
 */
export function resolveFeatureNameFont(host: Element | null | undefined): string | null {
  const doc = host?.ownerDocument;
  const view = doc?.defaultView;
  if (!host || !doc || !view || typeof view.getComputedStyle !== "function") return null;
  let style: CSSStyleDeclaration;
  try { style = view.getComputedStyle(host); } catch { return null; }
  const family = style.getPropertyValue("--molbio-look-font").trim()
    || style.getPropertyValue("--font-interface").trim()
    || "sans-serif";
  const sizePx = Number.parseFloat(style.getPropertyValue("--molbio-look-text-small"));
  const weight = style.getPropertyValue("--molbio-look-weight-strong").trim();
  const font = `${weight || FEATURE_NAME_FONT_WEIGHT} ${Number.isFinite(sizePx) && sizePx > 0 ? sizePx : FEATURE_NAME_FONT_PX}px ${family}`;
  watchDocumentFontLoads(doc);
  const fonts = (doc as DocumentWithFonts).fonts;
  try {
    if (fonts && typeof fonts.check === "function" && !fonts.check(font)) return null;
  } catch {
    return null;
  }
  return font;
}

function featureNameMeasureCache(doc: Document, font: string): FeatureNameMeasureCache {
  let byFont = featureNameMeasureCaches.get(doc);
  if (!byFont) {
    byFont = new Map();
    featureNameMeasureCaches.set(doc, byFont);
  }
  let cache = byFont.get(font);
  if (!cache) {
    let context: CanvasRenderingContext2D | null = null;
    try { context = doc.createElement("canvas").getContext("2d"); } catch { context = null; }
    if (context) context.font = font;
    cache = { context, advances: new Map(), wholeWidths: new Map() };
    byFont.set(font, cache);
  }
  return cache;
}

/**
 * Width of `text` in px when drawn in `font` (from `resolveFeatureNameFont`) in
 * `doc`, or null when it cannot be measured (no canvas). Plain Latin, Greek and
 * Cyrillic names add per-letter advances measured once per font (no kerning, so a
 * little wide, never narrow), which keeps typing free of text measurement; other
 * text is measured as a whole shaped string and cached.
 */
export function featureNameWidthPx(text: string, font: string, doc: Document): number | null {
  const cache = featureNameMeasureCache(doc, font);
  const context = cache.context;
  if (!context) return null;
  if (FEATURE_NAME_PER_LETTER_TEXT.test(text)) {
    let width = 0;
    for (const ch of text) {
      let advance = cache.advances.get(ch);
      if (advance === undefined) {
        const measured = context.measureText(ch).width;
        if (typeof measured !== "number" || !Number.isFinite(measured) || measured < 0) return null;
        advance = measured;
        cache.advances.set(ch, advance);
      }
      width += advance;
    }
    return width;
  }
  let width = cache.wholeWidths.get(text);
  if (width === undefined) {
    const measured = context.measureText(text).width;
    if (typeof measured !== "number" || !Number.isFinite(measured) || measured < 0) return null;
    if (cache.wholeWidths.size >= FEATURE_NAME_WHOLE_WIDTH_LIMIT) cache.wholeWidths.clear();
    width = measured;
    cache.wholeWidths.set(text, width);
  }
  return width;
}

/**
 * The fitting test for a name on a bar `nameCols` base cells wide, or undefined
 * to count one character per cell (the estimate used whenever a name cannot be
 * measured exactly, which can only shorten a name more than needed).
 */
function featureNameFitTest(
  nameCols: number,
  metrics: LinearRenderMetrics,
  doc: Document,
): ((text: string) => boolean) | undefined {
  const cellPx = metrics.featureNameCellPx;
  const font = metrics.featureNameFont;
  if (typeof cellPx !== "number" || !(cellPx > 0) || !font) return undefined;
  const roomPx = nameCols * cellPx - FEATURE_NAME_BAR_PAD_PX;
  if (featureNameWidthPx("", font, doc) === null) return undefined;
  return (text) => {
    const width = featureNameWidthPx(text, font, doc);
    return width === null ? text.length <= Math.max(3, nameCols - 2) : width <= roomPx;
  };
}

/** What sits at one end of a Workbench feature bar; it decides how far the bar keeps its name from that end. */
export type FeatureNameBarEnd = "plain" | "marker" | "arrows" | "head";

/** The bar's own font size (styles.css sets the bar at `max(12px, var(--molbio-fs-2xs))`); a pentagon head is 0.83 em of it. */
const FEATURE_BAR_EM_PX = 12;
/** styles.css keeps a Workbench bar's name box at least this wide. */
const FEATURE_BAR_MIN_WIDTH_PX = 24;

/** styles.css pads a plain end of a Workbench bar 4 px, and 5 px on a bar with its own colour. */
export const FEATURE_BAR_PLAIN_PAD_PX = 4;
export const FEATURE_BAR_CUSTOM_COLOR_PLAIN_PAD_PX = 5;

/**
 * The width of the box a Workbench bar clips its name to, from the bar's padding
 * in styles.css: `plainPadPx` at a plain end, 9 px beside a row-seam marker, 8 px
 * left of a reverse arrow cluster, and at a pentagon end the head, the smaller of
 * 0.83 em and 30% of the bar. The name box is at least 24 px wide, but a head at
 * the right end is cut at the bar's own width, so a narrower bar ends its room
 * there. The font size is the smallest the bar is given, so a larger font can
 * only leave less room than this, never more.
 */
export function featureNameClipRoomPx(
  segCols: number,
  cellPx: number,
  left: FeatureNameBarEnd,
  right: FeatureNameBarEnd,
  plainPadPx: number = FEATURE_BAR_PLAIN_PAD_PX,
): number {
  const barPx = segCols * cellPx;
  const head = Math.min(0.83 * FEATURE_BAR_EM_PX, 0.3 * barPx);
  const pad = (end: FeatureNameBarEnd): number =>
    end === "head" ? head : end === "marker" ? 9 : end === "arrows" ? 8 : plainPadPx;
  const boxPx = right === "head" ? barPx : Math.max(barPx, FEATURE_BAR_MIN_WIDTH_PX);
  return boxPx - pad(left) - pad(right);
}

/**
 * Whether a name shows whole in its bar's clip box, or undefined when the name
 * cannot be measured. A one-word name that fails it is cut with an ellipsis.
 */
function featureNameClipTest(
  fit: FeatureLabelFit,
  metrics: LinearRenderMetrics,
  doc: Document,
): ((text: string) => boolean) | undefined {
  const cellPx = metrics.featureNameCellPx;
  const font = metrics.featureNameFont;
  if (typeof cellPx !== "number" || !(cellPx > 0) || !font || !fit.ends) return undefined;
  const roomPx = featureNameClipRoomPx(fit.segCols, cellPx, fit.ends[0], fit.ends[1], fit.plainPadPx);
  return (text) => {
    const width = featureNameWidthPx(text, font, doc);
    return width === null ? text.length <= Math.max(3, fit.nameCols - 2) + 2 : width <= roomPx;
  };
}

/** What a feature bar's name is fitted to, kept so the name can be fitted again when the zoom or fonts change. */
interface FeatureLabelFit {
  name: string;
  nameCols: number;
  segCols: number;
  /** What sits at the bar's left and right ends (Workbench bars only). */
  ends?: [FeatureNameBarEnd, FeatureNameBarEnd];
  /** The padding styles.css gives the bar's plain ends. */
  plainPadPx?: number;
  /** The range chip's text when the bar is wide enough for one beside a visible name. */
  rangeText?: string;
}

const featureLabelFits = new WeakMap<HTMLElement, FeatureLabelFit>();

/**
 * Shortens a bar's name at word boundaries until it fits and marks the bar when
 * the name is shortened or hidden. Hidden when the segment is below ~3 columns,
 * where no glyph reads, or when the visible result would be a mangled "Stack…";
 * the coloured bar still says "feature present" and the tooltip and annotations
 * recover the full name. Returns whether the name is hidden.
 */
function applyFeatureLabelFit(
  hotspot: HTMLElement,
  box: HTMLElement,
  labelSpan: HTMLElement,
  fit: FeatureLabelFit,
  metrics: LinearRenderMetrics,
): boolean {
  const fitsBar = featureNameFitTest(fit.nameCols, metrics, hotspot.ownerDocument);
  const { display, isTruncated, suggestHide } = truncateFeatureLabelAtWordBoundary(
    fit.name,
    fit.nameCols,
    fitsBar,
    fitsBar && featureNameClipTest(fit, metrics, hotspot.ownerDocument),
  );
  if (labelSpan.textContent !== display) labelSpan.textContent = display;
  // The span's box runs from cap height to baseline (styles.css), so lowering it by the ink's middle less half a
  // cap height (0.36 em) centres the name's glyphs, dots and descenders included, on the bar.
  labelSpan.style.translate = `0 ${+(nameInkCentreDyEm(display, true) - 0.36).toFixed(3)}em`;
  if (isTruncated) hotspot.dataset.featureLabelTruncated = "word";
  else delete hotspot.dataset.featureLabelTruncated;
  const labelHidden = fit.segCols < 3 || suggestHide;
  if (labelHidden) {
    hotspot.dataset.featureLabelHidden = "true";
    box.dataset.featureLabelHidden = "true";
  } else {
    delete hotspot.dataset.featureLabelHidden;
    delete box.dataset.featureLabelHidden;
  }
  return labelHidden;
}

/** Fits every bar name in a built row again with the current metrics (after a zoom, font size or font load). */
function refitFeatureLabels(rowEl: HTMLElement, metrics: LinearRenderMetrics): void {
  rowEl.querySelectorAll<HTMLElement>(".molbio-seq-feature-hotspot").forEach((hotspot) => {
    const fit = featureLabelFits.get(hotspot);
    const labelSpan = hotspot.querySelector<HTMLElement>(":scope > .molbio-seq-feature-label-text");
    const box = hotspot.parentElement;
    if (!fit || !labelSpan || !box) return;
    const labelHidden = applyFeatureLabelFit(hotspot, box, labelSpan, fit, metrics);
    const chip = hotspot.querySelector<HTMLElement>(":scope > .molbio-seq-feature-range-chip");
    if (labelHidden) {
      chip?.remove();
    } else if (fit.rangeText && !chip) {
      const rangeChip = hotspot.ownerDocument.createElement("span");
      rangeChip.className = "molbio-seq-feature-range-chip";
      rangeChip.textContent = fit.rangeText;
      rangeChip.setAttribute("aria-hidden", "true");
      hotspot.appendChild(rangeChip);
    }
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Feature box track
// ────────────────────────────────────────────────────────────────────────────

/**
 * Hit band for the Workbench's 16 px bars. A press on the track itself (its
 * padding, a lane gap or a chevron's clipped corner) resolves to the bar whose
 * x-span holds the pointer, in the vertically nearest lane. Each lane's band
 * reaches the track edge on the outside of the stack and half the lane gap
 * between lanes, so an unstacked bar gets a 24 px target and no band crosses
 * another lane. The band adds no horizontal tolerance. The row's selection
 * gesture (`attachRowSelection`) is the only caller: it selects the bar on a
 * stationary release and keeps every drag a base selection.
 */
const FEATURE_TRACK_PAD_TOP = "var(--molbio-feature-track-pad-top, 0px)";

type FeatureBandResolver = (clientX: number, clientY: number) => (() => void) | null;
const featureBandResolvers = new WeakMap<HTMLElement, FeatureBandResolver>();

function featureBandSelectionAt(target: HTMLElement, evt: MouseEvent): (() => void) | null {
  if (evt.shiftKey || evt.metaKey || evt.ctrlKey || evt.altKey) return null;
  return featureBandResolvers.get(target)?.(evt.clientX, evt.clientY) ?? null;
}

const sequenceStackPickers = new WeakMap<Element, FeatureStackPickerHandle>();
const featureSegmentsByElement = new WeakMap<HTMLElement, FeatureSegment>();

function buildFeatureTrack(
  segments: FeatureSegment[],
  numCols: number,
  row: LinearRow,
  layout: LinearLayout,
  applySelection: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  renderOpts: RenderLinearOptions<void> = {},
  metrics: LinearRenderMetrics = resolveLinearRenderMetrics(renderOpts),
  canvasEl?: HTMLCanvasElement,
  featureDisposers?: Set<() => void>,
): HTMLElement {
  const isInline = renderOpts.featureLayout === "inline";
  const PREFIX_CHARS = canvasEl ? CANVAS_BASE_PREFIX_CHARS : SEQUENCE_BASE_PREFIX_CHARS;
  // A compact 1.22em bar would reserve ~15px while its button occupies
  // 24px, letting the next feature's target cover its label. Size every
  // lane and the containing track from the same minimum, at any font size.
  const featureHeight = `max(${metrics.featureTrackMinPx}px, ${metrics.featureTrackHeightEm}em)`;
  const featureLaneHeight = "var(--molbio-feature-lane-height)";
  const featureLaneStep = `(${featureLaneHeight} + ${metrics.featureLaneGapEm}em)`;

  const track = document.createElement("div");
  track.className = "molbio-seq-feature-track";
  if (segments.length > 0) {
    const names = Array.from(new Set(segments.map((seg) => seg.feature.name))).slice(0, 8);
    const extra = segments.length > names.length ? ` and ${segments.length - names.length} more segment${segments.length - names.length === 1 ? "" : "s"}` : "";
    setPassiveSequenceLabel(track, `Feature track for row ${row.rangeOffset + 1}..${row.rangeOffset + row.bases.length}: ${names.join(", ")}${extra}`);
  } else {
    setPassiveSequenceLabel(track, `Feature track for row ${row.rangeOffset + 1}..${row.rangeOffset + row.bases.length}`);
  }
  if (isInline) {
    // In inline mode the track is absolutely positioned over the bases line;
    // its height is set to 100% of the parent container in CSS.
    track.classList.add("molbio-seq-feature-track--inline");
    track.style.width = `${numCols + PREFIX_CHARS}ch`;
  } else {
    // Traditional track layout: fixed height, sits above the bases line.
    track.style.cssText = [
      `height: ${featureLaneHeight}`,
      `width: ${numCols + PREFIX_CHARS}ch`,
    ].join(";");
  }
  track.style.setProperty("--molbio-feature-lane-height", featureHeight);

  // Determine canvas charWidth for pixel-accurate overlay alignment.
  // At build time this may be NaN (canvas not yet painted); applyCanvasOverlayPosition
  // keeps ch fallback coordinates and stamps anchors for pixel realignment.
  const cwRaw = canvasEl?.dataset.charWidth;
  const initialCw = cwRaw ? Number.parseFloat(cwRaw) : NaN;

  // Layer segments with multiple "lanes" to avoid overlap.
  // Sort by start column so we assign lanes greedily — the assignFeatureLanes
  // helper implements a stable sweep-line algorithm and also flags
  // nested segments (fully contained inside a parent on a lower lane).
  //
  // Tag each segment with `wrapId = yamlIndex` so origin-
  // wrapping features (split into two halves by `getFeatureParts` before
  // lane assignment) keep both halves on the same lane. Without the tag,
  // the two halves could land on different lanes and render the single
  // feature in two vertical stripes within the same row.
  const sortedRaw = [...segments].sort((a, b) => a.rowStartCol - b.rowStartCol);
  const MAX_FEATURE_LANES = 4;
  const laneAssignments: LaneAssignment<FeatureSegment & { start: number; end: number; wrapId: number }>[] =
    assignFeatureLanes(
      sortedRaw.map((seg) =>
        Object.assign(seg, {
          start: seg.rowStartCol,
          end: seg.rowEndCol,
          wrapId: seg.yamlIndex,
        }),
      ),
      MAX_FEATURE_LANES,
    );
  // Order assignments by start position (matches the sort key inside
  // assignFeatureLanes) so the lane-stripe alternation and z-stacking are
  // visually predictable.
  const sorted = laneAssignments.map((a) => a.span);
  const laneByYamlIndex = new Map<number, number>();
  const nestedSet = new Set<number>();
  // The parent set — yamlIndices of bars that contain at
  // least one nested child on a higher lane.  Marking each container
  // explicitly (rather than with a CSS `:has()` selector, which would pull
  // ALL lane-0 bars into the desaturated parent veil, including ones with
  // no children) means the veil only paints when it's accurate.
  const parentSet = new Set<number>();
  let usedLanes = 0;
  for (const a of laneAssignments) {
    if (a.lane < MAX_FEATURE_LANES) {
      laneByYamlIndex.set(a.span.yamlIndex, a.lane);
      if (a.lane + 1 > usedLanes) usedLanes = a.lane + 1;
      if (a.nested) nestedSet.add(a.span.yamlIndex);
    }
  }
  // Second pass to identify true parents: a nested child's parent is the
  // *lowest-lane* prior span that fully contains it.  We replay the test the
  // sweep-line algorithm did internally so the result matches its `nested`
  // verdict exactly.
  for (const child of laneAssignments) {
    if (!child.nested) continue;
    if (child.lane >= MAX_FEATURE_LANES) continue;
    for (const prior of laneAssignments) {
      if (prior.lane >= child.lane) continue;
      if (prior.lane >= MAX_FEATURE_LANES) continue;
      if (
        prior.span.start <= child.span.start
        && prior.span.end >= child.span.end
      ) {
        parentSet.add(prior.span.yamlIndex);
      }
    }
  }
  // Surface the actual lane count on the track via a CSS-readable data attribute.
  // The CSS uses this to apply lane-stripe alternation when usedLanes >= 2.
  if (usedLanes > 0) track.dataset.featureLaneCount = String(usedLanes);
  let collapsedFeatureCount = 0;
  const collapsedFeatureNames: string[] = [];
  const bandTargets: Array<{ box: HTMLElement; lane: number; select: () => void }> = [];

  // Keep a reposition map: box element → [leftCols, widthCols] for deferred update.
  const deferredBoxes: Array<{ box: HTMLElement; leftCols: number; widthCols: number }> = [];

  const segmentsOverlap = (a: FeatureSegment, b: FeatureSegment): boolean =>
    a.rowStartCol <= b.rowEndCol && b.rowStartCol <= a.rowEndCol;

  const segmentToStackMember = (
    seg: FeatureSegment,
    source: "sequence" = "sequence",
  ): FeatureStackMember => ({
    id: featureDisplayKey(seg.feature, seg.yamlIndex, layout.plasmid.features),
    feature: seg.feature,
    yamlIndex: seg.yamlIndex,
    color: seg.colorOverride ?? `var(${seg.colorVar})`,
    shape: resolveFeatureShape(seg.feature),
    source,
  });

  const stackForSegment = (seg: FeatureSegment): FeatureStackMember[] =>
    sortFeatureStackMembers(
      sorted.filter((candidate) => segmentsOverlap(candidate, seg)).map((candidate) => segmentToStackMember(candidate)),
      layout.plasmid.length,
    );

  const selectFeatureMember = (
    member: FeatureStackMember,
    sequenceRoot = track.closest(".molbio-seq-root"),
  ): void => {
    sequenceRoot?.dispatchEvent(
      new CustomEvent("molbio-select-feature", {
        detail: {
          feature: member.feature,
          yamlIndex: member.yamlIndex,
          source: "sequence-stack",
        },
        bubbles: true,
      }),
    );
  };

  const copyFeatureSequence = (feature: Feature): string | null => {
    const seq = featureSequence(layout.plasmid, feature);
    if (!seq) return null;
    return seq;
  };

  const openFeatureColorInput = (feature: Feature, yamlIndex: number): void => {
    if (!renderOpts.onChangeFeatureColor || yamlIndex < 0) return;
    const inp = document.createElement("input");
    inp.type = "color";
    inp.value = feature.color ?? "#4f8cff";
    inp.classList.add("molbio-offscreen-color-input");
    document.body.appendChild(inp);
    inp.addEventListener("change", () => {
      renderOpts.onChangeFeatureColor?.(feature, yamlIndex, inp.value);
      inp.remove();
    }, { once: true });
    inp.addEventListener("blur", () => setTimeout(() => inp.remove(), 250), { once: true });
    inp.click();
  };

  const pickerActionsFor = (member: FeatureStackMember): FeatureStackPickerAction[] => {
    const feature = member.feature;
    const yamlIndex = member.yamlIndex ?? -1;
    const seq = copyFeatureSequence(feature);
    const actions: FeatureStackPickerAction[] = [
      {
        id: "edit",
        label: "Edit",
        disabled: !renderOpts.onEditFeature || yamlIndex < 0,
        onClick: () => renderOpts.onEditFeature?.(feature, yamlIndex),
      },
      {
        id: "copy-seq",
        label: "Copy Seq",
        disabled: !seq,
        title: seq ? "Copy feature sequence" : "No sequence attached to this plasmid.",
        onClick: () => {
          if (seq) navigator.clipboard.writeText(seq).catch(() => {});
        },
      },
      {
        id: "translate",
        label: "Translate",
        disabled: (!renderOpts.onTranslateFeature && !seq) || yamlIndex < 0,
        title: "Translate this feature",
        onClick: () => {
          if (renderOpts.onTranslateFeature && yamlIndex >= 0) {
            renderOpts.onTranslateFeature(feature, yamlIndex);
          } else if (seq) {
            // Same rules as the Translate modal: CDS rules for a CDS, plain
            // frame +1 for anything else, and the notice names which.
            const result = translateFeatureForAction(layout.plasmid, feature);
            if (result.ok) navigator.clipboard.writeText(result.protein).catch(() => {});
            showTransientToast(featureTranslationCopiedText(feature.name, result));
          }
        },
      },
      {
        id: "primer",
        label: "Primer",
        disabled: !renderOpts.onCreatePrimerFromFeature || yamlIndex < 0,
        title: "Create a primer from this feature",
        onClick: () => renderOpts.onCreatePrimerFromFeature?.(feature, yamlIndex),
      },
      {
        id: "color",
        label: "Color",
        disabled: !renderOpts.onChangeFeatureColor || yamlIndex < 0,
        title: "Choose a custom display color for this feature",
        onClick: () => openFeatureColorInput(feature, yamlIndex),
      },
      {
        id: "start-minus",
        label: "S−1",
        disabled: !renderOpts.onNudgeFeatureLinear || yamlIndex < 0,
        title: "Nudge start −1 bp",
        onClick: () => renderOpts.onNudgeFeatureLinear?.(feature, yamlIndex, "start", -1),
      },
      {
        id: "start-plus",
        label: "S+1",
        disabled: !renderOpts.onNudgeFeatureLinear || yamlIndex < 0,
        title: "Nudge start +1 bp",
        onClick: () => renderOpts.onNudgeFeatureLinear?.(feature, yamlIndex, "start", 1),
      },
      {
        id: "end-minus",
        label: "E−1",
        disabled: !renderOpts.onNudgeFeatureLinear || yamlIndex < 0,
        title: "Nudge end −1 bp",
        onClick: () => renderOpts.onNudgeFeatureLinear?.(feature, yamlIndex, "end", -1),
      },
      {
        id: "end-plus",
        label: "E+1",
        disabled: !renderOpts.onNudgeFeatureLinear || yamlIndex < 0,
        title: "Nudge end +1 bp",
        onClick: () => renderOpts.onNudgeFeatureLinear?.(feature, yamlIndex, "end", 1),
      },
      {
        id: "reverse",
        label: "Reverse",
        disabled: !renderOpts.onReverseFeatureStrand || yamlIndex < 0,
        onClick: () => renderOpts.onReverseFeatureStrand?.(feature, yamlIndex),
      },
      {
        id: "delete",
        label: "Delete feature",
        danger: true,
        disabled: !renderOpts.onDeleteFeature || yamlIndex < 0,
        onClick: () => {
          // Use a themed confirm dialog when `renderOpts.app` is provided; otherwise
          // dispatch directly (Cmd-Z still recovers the deletion via the snapshot ring).
          const dispatch = (): void => {
            renderOpts.onDeleteFeature?.(feature, yamlIndex);
          };
          if (!renderOpts.app) {
            dispatch();
            return;
          }
          void (async () => {
            const accepted = await confirmDialog(renderOpts.app!, {
              title: "Delete feature?",
              message: featureDeleteMessage(feature),
              confirmText: "Delete",
              cancelText: "Cancel",
              destructive: true,
            });
            track.closest<HTMLElement>(".molbio-seq-root")?.focus({ preventScroll: true });
            if (accepted) dispatch();
          })();
        },
      },
    ];
    return actions;
  };

  const openStackPicker = (
    members: FeatureStackMember[],
    selectedId: string | null,
    anchor: HTMLElement | { x: number; y: number },
    sequenceRoot = track.closest(".molbio-seq-root"),
  ): void => {
    if (members.length === 0 || !sequenceRoot?.isConnected) return;
    sequenceStackPickers.get(sequenceRoot)?.close();
    const picker = openFeatureStackPicker({
      items: members,
      selectedId,
      anchor,
      title: members.length > 1 ? "Overlapping Features" : "Feature",
      onSelect: (member) => selectFeatureMember(member, sequenceRoot),
      getActions: pickerActionsFor,
      onClose: () => sequenceStackPickers.delete(sequenceRoot),
    });
    sequenceStackPickers.set(sequenceRoot, picker);
  };

  for (const seg of sorted) {
    const assigned = laneByYamlIndex.get(seg.yamlIndex);
    if (assigned === undefined) {
      // Span fell into the overflow bucket (lane >= MAX_FEATURE_LANES).
      collapsedFeatureCount++;
      collapsedFeatureNames.push(seg.feature.name);
      continue;
    }
    const lane = assigned;
    const isNested = nestedSet.has(seg.yamlIndex);
    // is this bar a parent of a nested child?  Used by the
    // CSS to apply the desaturation veil ONLY to actual containers — not
    // every lane-0 bar in a track that happens to contain nested children.
    const isNestedParent = parentSet.has(seg.yamlIndex);

    const segCols = seg.rowEndCol - seg.rowStartCol + 1;
    const leftCols = PREFIX_CHARS + seg.rowStartCol;
    // Absolute tops start at the padding edge; the Workbench pads the track
    // for the hit band, so lanes start below that padding.
    const featureTop = `calc(${FEATURE_TRACK_PAD_TOP} + ${lane} * ${featureLaneStep})`;

    const box = document.createElement("div");
    box.className = "molbio-seq-feature-box";
    // expose lane + nested state on the DOM for theme-friendly CSS
    // styling (lane-stripe alternation, nested-feature dashed outline on hover).
    box.dataset.featureLane = String(lane);
    // Cross-view hover key (matches the circular arc's data-feature-key): the
    // workbench's delegated hover listener emphasizes every glyph/arc sharing
    // this yamlIndex, so hovering a linear feature box also lights up the same
    // feature's arc in the circular pane and vice versa.
    featureSegmentsByElement.set(box, seg);
    box.dataset.featureKey = String(seg.yamlIndex);
    box.dataset.featureId = featureDisplayId(seg.feature, seg.yamlIndex);
    box.dataset.workbenchFeatureId = featureDisplayKey(seg.feature, seg.yamlIndex, layout.plasmid.features);
    if (isNested) box.dataset.featureNested = "true";
    // Only mark bars that ACTUALLY contain a nested child.
    // CSS keys the parent-veil desaturation off this attr rather than an
    // overly broad `:has()` selector.
    if (isNestedParent) box.dataset.isNestedParent = "true";

    // Color: use CSS variable or override.
    const fill = seg.colorOverride ?? `var(${seg.colorVar}, #aaa)`;

    if (isInline) {
      // Inline mode: semi-transparent background so bases are readable through
      // the feature color. Boxes stretch to cover the full row height.
      box.classList.add("molbio-seq-feature-box--inline");
      // For hex colors: convert to rgba(r,g,b,0.25) so browsers without
      // color-mix support still render correctly.  For CSS variable references
      // (type-based colors), use color-mix which handles vars natively.
      let bgColor: string;
      if (seg.colorOverride) {
        bgColor = hexToRgba(seg.colorOverride, 0.25);
      } else {
        // colorVar is something like "--molbio-color-CDS"
        bgColor = `color-mix(in srgb, var(${seg.colorVar}, #aaa) 25%, transparent)`;
      }
      box.style.cssText = [
        `top: 0`,
        `bottom: 0`,
        `background: ${bgColor}`,
        // Anchor line at the bottom using full-opacity color.
        `border-bottom: 2px solid ${fill}`,
        `pointer-events: none`,
      ].join(";");
      if (canvasEl) {
        if (!applyCanvasOverlayPosition(box, leftCols, segCols, canvasEl)) {
          deferredBoxes.push({ box, leftCols, widthCols: segCols });
        }
      } else {
        applyOverlayPosition(box, leftCols, segCols, initialCw, CHAR_EM);
      }
    } else {
      // Traditional mode: per-type/per-feature TRANSLUCENT color band at the
      // computed lane height.  The lanes read as colored bands rather than
      // solid blocks.  The fill is a mid-translucency (~45%): a paler wash
      // would let the centered label, the directional chevron silhouette and
      // the >>> / <<< arrow cluster recede against the bases behind them.  The
      // band EDGES are soft (a ~55% border and a 1px hairline bottom anchor at
      // the soft border alpha), because heavy borders stacked under every
      // wrapped row create distracting horizontal striping across the bases.
      // The band stays a legible object while a multi-row stack reads calm (the base
      // chars stay legible plain monospace).  Color comes
      // from the type token (mono-safe, since `--molbio-color-*` collapses to
      // grayscale in the Monotone theme) or the explicit per-feature override —
      // never a one-off literal here.  The body.molbio-theme-mono
      // `background ... !important` override (see styles.css) still neutralizes
      // both for mono purity.
      box.classList.add("molbio-seq-feature-box--track");
      let bandFill: string;
      if (seg.colorOverride) {
        bandFill = hexToRgba(seg.colorOverride, FEATURE_BAND_FILL_ALPHA);
      } else {
        bandFill = `color-mix(in srgb, var(${seg.colorVar}, #aaa) 45%, transparent)`;
      }
      box.style.cssText = [
        `top: ${featureTop}`,
        `height: ${featureLaneHeight}`,
        `background: ${bandFill}`,
        `border: none`,
        `pointer-events: auto`,
      ].join(";");
      if (canvasEl) {
        if (!applyCanvasOverlayPosition(box, leftCols, segCols, canvasEl)) {
          deferredBoxes.push({ box, leftCols, widthCols: segCols });
        }
      } else {
        applyOverlayPosition(box, leftCols, segCols, initialCw, CHAR_EM);
      }
    }
    // surface the feature's row-extent in columns so the label can
    // be ellipsis-clipped when it exceeds the available width.  Must be set
    // AFTER cssText (which would otherwise wipe custom properties).
    box.style.setProperty("--molbio-feature-cols", String(segCols));
    // expose the strand on the box so CSS can place
    // direction arrows (> / >>> for + ; < / <<< for −) at the correct end.
    // Strand 0 = unstranded → no arrows.
    if (!isInline) {
      const featureStrand = seg.feature.strand;
      const strandAttr = featureStrand === 1 ? "+" : featureStrand === -1 ? "-" : "0";
      box.dataset.featureStrand = strandAttr;
      // Arrow density attribute.  CSS uses this to render
      // `>>>` clusters that compress at narrow widths:
      //   cols >= 6  → "3" (>>>)
      //   cols 4..5  → "2" (>>)
      //   cols 2..3  → "1" (>)
      //   cols < 2   → "0" (no arrow)
      // The CSS rule keys directly off data-feature-arrow-density so we don't
      // need any container queries.
      let density: "0" | "1" | "2" | "3" = "0";
      if (segCols >= 6) density = "3";
      else if (segCols >= 4) density = "2";
      else if (segCols >= 2) density = "1";
      box.dataset.featureArrowDensity = density;
      // chevron clip-path opt-in.  Apply only on bars that
      // are wide enough (>= 4 cols) and have a clear strand. We compute it
      // here because shape isn't yet resolved at this point — defer the actual
      // write until after shape is known further down.
    }

    // Strand arrow indicators at edges (only in track mode — inline uses bottom border).
    const { feature } = seg;
    const shape = resolveFeatureShape(feature);
    box.classList.add(`molbio-seq-feature-box--${shape}`);
    box.dataset.featureShape = shape;
    if (!isInline) {
      // Chevron pentagon end.  Apply only
      // when the bar is wide enough (≥ 4 cols) AND it actually has a leading
      // / trailing strand-end on this row.  Arrow, block, promoter, and primer
      // bars get the polygon edge; origin and terminator keep their own marker
      // semantics.
      const chevronCandidate = shape === "arrow" || shape === "block" || shape === "promoter" || shape === "primer";
      const wideEnoughForChevron = segCols >= 4;
      if (chevronCandidate && wideEnoughForChevron) {
        // Forward (+) with isEnd: house-pentagon pointing RIGHT.
        // Reverse (−) with isStart: house-pentagon pointing LEFT.
        // Otherwise we leave the bar rectangular — the in-row arrow cluster
        // still tells the user which way the feature reads.
        if (feature.strand === 1 && seg.isEnd) {
          box.dataset.featureShapeChevron = "right";
          box.classList.add("molbio-feature-shape-chevron");
        } else if (feature.strand === -1 && seg.isStart) {
          box.dataset.featureShapeChevron = "left";
          box.classList.add("molbio-feature-shape-chevron");
        }
      }
    }

    // Arrow indicator text inside the box (< or >).
    let arrowChar = "";
    if (shape === "origin") arrowChar = "ori";
    else if (shape === "terminator") arrowChar = "T";
    else if (feature.strand === 1 && seg.isEnd) arrowChar = ">";
    else if (feature.strand === -1 && seg.isStart) arrowChar = "<";

    // Accessible label only. Native title tooltips are intentionally avoided:
    // feature inspection happens on click/keyboard, not hover.
    const strandStr = feature.strand === 1 ? "+" : feature.strand === -1 ? "−" : ".";
    const featureLabel = `${feature.name} · ${formatFeatureTypeLabel(feature.type)} · ${feature.start}..${feature.end} (${strandStr})`;
    box.dataset.featureLabel = featureLabel;
    box.setAttribute("aria-label", featureLabel);

    // Data attributes for context menu feature lookup (right-click doesn't fire click handler).
    box.dataset.featureStart = String(feature.start);
    box.dataset.featureEnd = String(feature.end);
    box.dataset.featureType = feature.type;
    box.dataset.featureShape = shape;

    const selectFeature = (e?: MouseEvent | KeyboardEvent): void => {
      e?.preventDefault();
      e?.stopPropagation();
      box.closest(".molbio-seq-root")?.dispatchEvent(
        new CustomEvent("molbio-select-feature", {
          detail: { feature, yamlIndex: seg.yamlIndex, source: "sequence" },
          bubbles: true,
        }),
      );
    };
    const maybeOpenFeatureInspector = (e: MouseEvent | KeyboardEvent, anchor: HTMLElement): boolean => {
      const stack = stackForSegment(seg);
      const hasSelectionModifier = "metaKey" in e && (e.metaKey || e.ctrlKey || e.shiftKey);
      if (hasSelectionModifier) return false;
      e.preventDefault();
      e.stopPropagation();
      const sequenceRoot = track.closest(".molbio-seq-root");
      selectFeature();
      openStackPicker(stack, featureDisplayKey(feature, seg.yamlIndex, layout.plasmid.features), anchor, sequenceRoot);
      return true;
    };
    const cycleStackFeature = (direction: 1 | -1, e: KeyboardEvent): boolean => {
      const stack = stackForSegment(seg);
      if (stack.length <= 1) return false;
      e.preventDefault();
      e.stopPropagation();
      const currentId = featureDisplayKey(feature, seg.yamlIndex, layout.plasmid.features);
      const currentIdx = stack.findIndex((member) => member.id === currentId);
      const next = stack[((currentIdx + direction) % stack.length + stack.length) % stack.length] ?? stack[0];
      if (next) selectFeatureMember(next);
      return true;
    };
    if (!isInline) {
      box.addEventListener("click", (e) => {
        if ((e.target as HTMLElement | null)?.closest(".molbio-seq-resize-handle, .molbio-seq-feature-hotspot")) {
          return;
        }
        // Single click selects only; the overlapping-feature inspector popover
        // opens on double-click (right-click is the feature context menu). A
        // popover on every click read as chaotic + doubled the highlight.
        selectFeature(e);
      });
      box.addEventListener("dblclick", (e) => {
        if ((e.target as HTMLElement | null)?.closest(".molbio-seq-resize-handle, .molbio-seq-feature-hotspot")) {
          return;
        }
        maybeOpenFeatureInspector(e, box);
      });
      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          if (maybeOpenFeatureInspector(e, box)) return;
          selectFeature(e);
        } else if (e.key === "]") {
          cycleStackFeature(1, e);
        } else if (e.key === "[") {
          cycleStackFeature(-1, e);
        }
      });
    }
    const isSplitSegment = !seg.isStart || !seg.isEnd;
    const isShortSegment = segCols < MIN_COLS_FOR_LABEL;
    const segmentRole = seg.isStart && seg.isEnd
      ? "complete"
      : seg.isStart
        ? "starts here"
        : seg.isEnd
          ? "ends here"
          : "continues";
    // Mirror the segment role onto the box (not just the hotspot) so
    // .molbio-seq-feature-box--track direction-arrow CSS rules render the
    // `<<<`/`>>>` cluster only on the true strand-end segment.
    box.dataset.featureSegment = segmentRole;
    // Row-boundary continuation. `seg.isStart` / `seg.isEnd` mark the segment
    // that holds the feature's own first / last base, so a segment missing one
    // of them carries on into the adjacent row. Rows read left-to-right then
    // top-to-bottom, so a missing start always continues off the LEFT edge and
    // a missing end off the RIGHT edge, on either strand.
    const continuesLeft = !seg.isStart;
    const continuesRight = !seg.isEnd;
    if (!isInline && (continuesLeft || continuesRight)) {
      box.dataset.featureContinuation =
        continuesLeft && continuesRight ? "both" : continuesLeft ? "left" : "right";
    }
    // Decide the continuation markers before the label is built: each marked
    // edge takes one column from the label's budget, and CSS pads the hotspot
    // 9 px on that edge (1 px offset, at most 6 px of glyph, 2 px gap), so the
    // label never runs under a marker.
    const continuationMarkerEdges: ("left" | "right")[] = [];
    if (!isInline) {
      if (continuesLeft) continuationMarkerEdges.push("left");
      if (continuesRight) continuationMarkerEdges.push("right");
      if (segCols < MIN_COLS_PER_CONTINUATION_MARKER * continuationMarkerEdges.length) {
        continuationMarkerEdges.length = 0;
      }
    }
    if (continuationMarkerEdges.length > 0) {
      box.dataset.featureContinuationMarker =
        continuationMarkerEdges.length === 2 ? "both" : continuationMarkerEdges[0];
    }
    if (isSplitSegment) box.classList.add("molbio-seq-feature-box--split");
    if (isShortSegment) box.classList.add("molbio-seq-feature-box--short");
    if (seg.colorOverride) {
      box.dataset.featureCustomColor = "true";
      box.style.setProperty("--molbio-feature-custom-color", seg.colorOverride);
    }

    const hotspot = document.createElement("button");
    hotspot.type = "button";
    hotspot.className = "molbio-seq-feature-hotspot";
    hotspot.tabIndex = seg.isStart ? 0 : -1;
    if (isSplitSegment) hotspot.classList.add("molbio-seq-feature-hotspot--split");
    if (isShortSegment) hotspot.classList.add("molbio-seq-feature-hotspot--short");
    hotspot.dataset.featureLabel = featureLabel;
    hotspot.setAttribute("aria-label", featureLabel);
    hotspot.dataset.featureStart = String(feature.start);
    hotspot.dataset.featureEnd = String(feature.end);
    hotspot.dataset.featureType = feature.type;
    hotspot.dataset.featureShape = shape;
    hotspot.dataset.featureSegment = segmentRole;
    featureSegmentsByElement.set(hotspot, seg);
    hotspot.dataset.featureKey = String(seg.yamlIndex);
    hotspot.dataset.featureId = featureDisplayId(feature, seg.yamlIndex);
    hotspot.dataset.workbenchFeatureId = featureDisplayKey(feature, seg.yamlIndex, layout.plasmid.features);
    // mirror lane + nested data attrs so CSS can clip overflowing
    // labels and apply per-lane styling consistently across box + hotspot.
    hotspot.dataset.featureLane = String(lane);
    if (isNested) hotspot.dataset.featureNested = "true";
    // mirror strand so the hotspot's pseudo-element arrows
    // know which direction to render.  Strand 0 = unstranded, no arrows.
    if (!isInline) {
      const featureStrand = feature.strand;
      hotspot.dataset.featureStrand =
        featureStrand === 1 ? "+" : featureStrand === -1 ? "-" : "0";
    }
    hotspot.setAttribute("aria-haspopup", "dialog");
    if (seg.colorOverride) {
      hotspot.dataset.featureCustomColor = "true";
      hotspot.style.setProperty("--molbio-feature-custom-color", seg.colorOverride);
    }
    // The bar shows the bare feature name
    // (no inline arrow prefix); direction is drawn separately via CSS arrows
    // (::before / ::after on the box). In inline mode, include the inline arrow
    // prefix because the overlay is text-only.
    if (isInline) {
      hotspot.textContent = isShortSegment
        ? [arrowChar, feature.name].filter(Boolean).join(" ")
        : (arrowChar ? `${arrowChar} ${feature.name}` : feature.name);
    } else {
      // Pre-compute a WORD-BOUNDARY truncation of the
      // feature name so we never show artifacts like "tacked wraparound
      // circular feature ze…" with a mid-word break.  Instead we
      // drop trailing words and append "…" until the result fits.  CSS
      // text-overflow:ellipsis still acts as a final safety net for
      // single-word names that overflow.
      // Wrap the label in its own span so we can append a
      // sibling range-chip ("start..end") shown on each
      // feature bar.  Without the wrapper the chip would steal the
      // ellipsis fall-through from text-overflow on the hotspot.
      const labelSpan = document.createElement("span");
      labelSpan.className = "molbio-seq-feature-label-text";
      hotspot.appendChild(labelSpan);
      // The full name lives on `data-feature-full-name` so the CSS-truncation
      // never loses the original text — JS callers can read it back for
      // tooltips, copy-to-clipboard, etc., even when CSS clipped the visible
      // characters.  Mirrored on the box for the same reason.
      hotspot.dataset.featureFullName = feature.name;
      box.dataset.featureFullName = feature.name;
      // The ends decide the bar's padding in styles.css, and so the box its name is clipped to.
      const chevronEnd = box.dataset.featureShapeChevron;
      const reverseArrowsLeft = feature.strand === -1 && box.dataset.featureArrowDensity !== "0"
        && (segmentRole === "complete" || segmentRole === "starts here");
      const ends: [FeatureNameBarEnd, FeatureNameBarEnd] = [
        chevronEnd === "left" ? "head" : continuationMarkerEdges.includes("left") ? "marker" : reverseArrowsLeft ? "arrows" : "plain",
        chevronEnd === "right" ? "head" : continuationMarkerEdges.includes("right") ? "marker" : "plain",
      ];
      // A bar with its own colour gets a text colour from it below, and with it wider plain ends.
      const plainPadPx = seg.colorOverride && textColorForBg(seg.colorOverride)
        ? FEATURE_BAR_CUSTOM_COLOR_PLAIN_PAD_PX
        : FEATURE_BAR_PLAIN_PAD_PX;
      const fit: FeatureLabelFit = { name: feature.name, nameCols: segCols - continuationMarkerEdges.length, segCols, ends, plainPadPx };
      featureLabelFits.set(hotspot, fit);
      const labelHidden = applyFeatureLabelFit(hotspot, box, labelSpan, fit, metrics);
      // Inline coord range chip.  Show the
      // feature's "start..end" coordinates on the bar itself so users can
      // read positions at a glance without expanding the annotations panel.
      // The chip is right-anchored INSIDE the hotspot via flex auto-margins
      // in CSS (.molbio-seq-feature-range-chip).  We only render when the
      // bar has enough room for both label + chip (segCols >= 14 ≈ 4ch
      // label + 9ch chip + padding).  For split segments we still show
      // the FULL feature range (start..end), not the segment range, so
      // both halves of a wraparound feature read the same coords.
      const rangeChipMinCols = 14;
      if (segCols >= rangeChipMinCols && seg.isStart) fit.rangeText = `${feature.start}..${feature.end}`;
      // Show the in-band coordinate chip only on the feature's start row
      // (seg.isStart) so multi-row wrapped features do not repeat coordinates on
      // every row; single-row features have isStart=true and keep their chip.
      if (segCols >= rangeChipMinCols && !labelHidden && seg.isStart) {
        const rangeChip = document.createElement("span");
        rangeChip.className = "molbio-seq-feature-range-chip";
        rangeChip.textContent = `${feature.start}..${feature.end}`;
        // aria-hidden because the same range is already in the feature aria
        // label — the chip is purely a visual at-a-glance shortcut.
        rangeChip.setAttribute("aria-hidden", "true");
        hotspot.appendChild(rangeChip);
      }
    }
    if (isSplitSegment) {
      hotspot.setAttribute("aria-description", `Feature ${segmentRole} on this row.`);
    }
    // Preserve the explicit-color metadata; theme palette labels get their
    // light/dark foreground directly from the stylesheet.
    const applyAdaptiveFeatureTextColor = (bgColor: string | null): void => {
      if (!bgColor) return;
      const adaptive = textColorForBg(bgColor);
      if (!adaptive) return;
      hotspot.style.color = adaptive.color;
      box.dataset.featureTextColor = adaptive.classification;
      hotspot.dataset.featureTextColor = adaptive.classification;
    };
    if (!isInline) {
      applyAdaptiveFeatureTextColor(seg.colorOverride ?? null);
    }
    const stackHint = stackForSegment(seg);
    if (stackHint.length > 1) {
      box.dataset.featureStackCount = String(stackHint.length);
      hotspot.dataset.featureStackCount = String(stackHint.length);
      // Keep the hover label short; screen readers still hear the stack and its keys.
      const stackDescription = `${featureStackAriaLabel(stackHint)}. Press Enter to choose a feature; press [ or ] to cycle.`;
      const rowDescription = hotspot.getAttribute("aria-description");
      hotspot.setAttribute("aria-description", rowDescription ? `${rowDescription} ${stackDescription}` : stackDescription);
    }
    hotspot.addEventListener("click", (e) => {
      // Single click selects only; double-click opens the inspector popover.
      selectFeature(e);
    });
    hotspot.addEventListener("dblclick", (e) => {
      maybeOpenFeatureInspector(e, hotspot);
    });
    hotspot.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (maybeOpenFeatureInspector(e, hotspot)) return;
        selectFeature(e);
      } else if (e.key === "]") {
        cycleStackFeature(1, e);
      } else if (e.key === "[") {
        cycleStackFeature(-1, e);
      }
    });
    box.appendChild(hotspot);
    if (!isInline) {
      bandTargets.push({
        box,
        lane,
        // The same path as a click on the bar's button.
        select: () => {
          hotspot.focus({ preventScroll: true });
          selectFeature();
        },
      });
    }

    // Row-boundary continuation chevrons. A wrapped feature that ended every
    // row with the same flat edge a complete feature has would read as several
    // unrelated ones, and the seam would look like a rendering fault.
    // These markers are DECORATIVE: absolutely positioned so they never take
    // flex space from the label, `pointer-events: none` so they cannot steal a
    // click from the bar, aria-hidden because the hotspot's aria-description already
    // says whether the feature starts, continues, or ends on this row, and
    // never focusable — the hotspot remains the only tab stop on the bar.
    // Appended AFTER the hotspot (so they paint above the bar surface) and
    // BEFORE the resize handles (which must stay on top of them).
    for (const edge of continuationMarkerEdges) {
      const marker = document.createElement("span");
      marker.className =
        `molbio-seq-feature-continuation molbio-seq-feature-continuation--${edge}`;
      marker.dataset.continuationEdge = edge;
      marker.setAttribute("aria-hidden", "true");
      // Single-glyph chevrons (‹ ›), not the ``<<<`` / ``>>>`` strand
      // cluster, so a continuation reads quieter than the strand end.
      // Both edges point the way the feature runs (‹ on a
      // reverse feature, › on a forward one); an unstranded feature gets
      // a direction-free ellipsis.
      marker.textContent = continuationGlyph(seg.feature.strand);
      // Match the bar's own adaptive label colour when one was resolved, so
      // the chevron belongs to the feature rather than to the page text.
      if (hotspot.style.color) marker.style.color = hotspot.style.color;
      box.appendChild(marker);
    }

    // Resize handles — only at segment boundaries.
    if (renderOpts.onResizeFeature && seg.isStart) {
      const startHandle = document.createElement("div");
      startHandle.className = "molbio-seq-resize-handle molbio-seq-resize-handle-start";
      startHandle.dataset.handle = "start";
      startHandle.setAttribute("aria-label", `Resize start of ${feature.name}`);
      startHandle.setAttribute("tabindex", "-1");
      startHandle.setAttribute("role", "slider");
      setResizeHandleAriaValue(startHandle, feature.start, layout.plasmid.length, "start");
      box.appendChild(startHandle);
      featureDisposers?.add(
        wireResizeHandle(startHandle, feature, seg.yamlIndex, "start", layout, renderOpts),
      );
    }
    if (renderOpts.onResizeFeature && seg.isEnd) {
      const endHandle = document.createElement("div");
      endHandle.className = "molbio-seq-resize-handle molbio-seq-resize-handle-end";
      endHandle.dataset.handle = "end";
      endHandle.setAttribute("aria-label", `Resize end of ${feature.name}`);
      endHandle.setAttribute("tabindex", "-1");
      endHandle.setAttribute("role", "slider");
      setResizeHandleAriaValue(endHandle, feature.end, layout.plasmid.length, "end");
      box.appendChild(endHandle);
      featureDisposers?.add(
        wireResizeHandle(endHandle, feature, seg.yamlIndex, "end", layout, renderOpts),
      );
    }

    track.appendChild(box);
    // The stylesheet supplies theme-aware label colors for every track box.
    // Reading computed style on each detached box only forces style work as
    // rows materialize; explicit feature colors were handled above.
  }

  if (collapsedFeatureCount > 0) {
    const overflowStack = sortFeatureStackMembers(
      sorted.map((seg) => segmentToStackMember(seg)),
      layout.plasmid.length,
    );
    const overflow = document.createElement("button");
    overflow.type = "button";
    overflow.className = "molbio-seq-feature-overflow";
    // Compact "+N" badge that avoids truncation on narrow panes. The full
    // feature list lives in sr-only text and the picker dialog.
    overflow.textContent = `+${collapsedFeatureCount}`;
    const collapsedLabel = collapsedFeatureCount === 1 ? "1 more feature" : `${collapsedFeatureCount} more features`;
    setPassiveSequenceLabel(
      overflow,
      `${collapsedLabel}: ${collapsedFeatureNames.join(", ")}. ${collapsedFeatureCount} collapsed features. ${featureStackAriaLabel(overflowStack)}. Open feature stack picker.`,
      { srOnly: true },
    );
    overflow.setAttribute("aria-label", overflow.dataset.sequenceLabel ?? collapsedLabel);
    overflow.dataset.featureStackCount = String(overflowStack.length);
    overflow.dataset.featureStackNames = overflowStack.map((member) => member.feature.name).join(", ");
    overflow.setAttribute("aria-haspopup", "dialog");
    // Position the chip INSIDE the track row, right-aligned
    // at the end of the visible base span (numCols * CHAR_EM ch).  A left-edge
    // placement would dangle outside the linear view's content area and
    // read as a stray label.  The overflow chip sits at the right edge of
    // the last visible bar lane, dropped down by half a lane so it
    // sits cleanly below the bars rather than overlapping them — see the
    // visibleRows formula below.
    overflow.dataset.featureOverflowAnchor = "right";
    overflow.style.right = `${CHAR_EM}ch`;
    overflow.style.top = `calc(${FEATURE_TRACK_PAD_TOP} + ${usedLanes} * ${featureLaneStep})`;
    overflow.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openStackPicker(overflowStack, null, overflow);
    });
    overflow.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        openStackPicker(overflowStack, null, overflow);
      }
    });
    track.appendChild(overflow);
  }

  // In track mode: if we have multiple lanes, expand the track height.
  // In inline mode the track is absolutely positioned and height is 100% of
  // the parent container, so no height adjustment is needed.
  // Use the same minimum target height and gap as the feature/overflow tops.
  if (!isInline && (usedLanes > 1 || collapsedFeatureCount > 0)) {
    const visibleRows = Math.min(usedLanes, MAX_FEATURE_LANES) + (collapsedFeatureCount > 0 ? 1 : 0);
    track.style.height = `calc(${visibleRows} * ${featureLaneStep})`;
  }

  if (!isInline && bandTargets.length > 0) {
    const lastBandLane = collapsedFeatureCount > 0 ? -1 : usedLanes - 1;
    const resolveBand: FeatureBandResolver = (clientX, clientY) => {
      const trackRect = track.getBoundingClientRect();
      if (clientY < trackRect.top || clientY > trackRect.bottom) return null;
      const fontPx = Number.parseFloat(getComputedStyle(track).fontSize);
      const halfGap = (metrics.featureLaneGapEm * (Number.isFinite(fontPx) && fontPx > 0 ? fontPx : 12)) / 2;
      let best: (() => void) | null = null;
      let bestDistance = Infinity;
      for (const target of bandTargets) {
        const rect = target.box.getBoundingClientRect();
        if (clientX < rect.left || clientX > rect.right) continue;
        const bandTop = target.lane === 0 ? trackRect.top : rect.top - halfGap;
        const bandBottom = target.lane === lastBandLane ? trackRect.bottom : rect.bottom + halfGap;
        if (clientY < bandTop || clientY > bandBottom) continue;
        const distance = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = target.select;
        }
      }
      return best;
    };
    featureBandResolvers.set(track, resolveBand);
    const clearBandHover = (): void => {
      delete track.dataset.featureBandHover;
    };
    const onBandHover = (e: PointerEvent): void => {
      if (e.buttons === 0 && e.target === track && resolveBand(e.clientX, e.clientY)) {
        track.dataset.featureBandHover = "true";
      } else {
        clearBandHover();
      }
    };
    track.addEventListener("pointermove", onBandHover);
    track.addEventListener("pointerleave", clearBandHover);
    featureDisposers?.add(() => {
      track.removeEventListener("pointermove", onBandHover);
      track.removeEventListener("pointerleave", clearBandHover);
      featureBandResolvers.delete(track);
    });
  }

  // Deferred pixel repositioning: if canvas charWidth was NaN at build time,
  // re-apply pixel-accurate positions once the canvas finishes its first paint.
  if (canvasEl && deferredBoxes.length > 0) {
    onCanvasCharWidthReady(canvasEl, (cw) => {
      for (const { box, leftCols, widthCols } of deferredBoxes) {
        if (box.dataset.canvasPositionPending !== "true") continue;
        applyOverlayPosition(box, leftCols, widthCols, cw, CHAR_EM);
        clearCanvasOverlayPositionPending(box);
      }
    });
  }

  return track;
}

// ────────────────────────────────────────────────────────────────────────────
// Resize handle drag logic
// ────────────────────────────────────────────────────────────────────────────

/**
 * Wrap (circular) or clamp (linear) a boundary into the handle's [min, max]
 * range. A circular boundary that passes base 1 or the last base continues on
 * the other side of the origin.
 */
function boundResizePosition(pos: number, minimum: number, maximum: number, circular: boolean): number {
  if (!circular) return Math.max(minimum, Math.min(maximum, pos));
  const span = Math.max(1, maximum - minimum + 1);
  return ((pos - minimum) % span + span) % span + minimum;
}

function sameFeatureSegments(a: FeatureSegment[], b: FeatureSegment[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((seg, i) =>
    seg.rowStartCol === b[i].rowStartCol
    && seg.rowEndCol === b[i].rowEndCol
    && seg.isStart === b[i].isStart
    && seg.isEnd === b[i].isEnd);
}

/** Identity attributes a resize preview copy must not carry: hover, selection and lookups key on them. */
const RESIZE_GHOST_STRIPPED_ATTRIBUTES = [
  "aria-label",
  "data-feature-key",
  "data-feature-id",
  "data-workbench-feature-id",
  "data-feature-label",
  "data-feature-full-name",
  "data-feature-start",
  "data-feature-end",
  "data-feature-stack-count",
];

/**
 * Wire pointer and keyboard input on a resize handle so the user can drag or
 * step the start or end boundary of a feature.
 *
 * During a drag:
 *  - The proposed interval is computed in bases (pointer delta / base width),
 *    through the same path as the write, so the preview and the saved interval
 *    cannot differ. Pane width changes only how many rows it spans.
 *  - Every row whose segments change shows the proposed segments: the dragged
 *    box takes its own row's segment, and other rows (including the sequence's
 *    last row when the interval crosses the origin) get preview copies.
 *  - A label next to the box states the interval and its length.
 * On release:
 *  - The preview is removed and `opts.onResizeFeature` is called with the
 *    resolved 1-based boundary. The caller persists it.
 */
function wireResizeHandle(
  handle: HTMLElement,
  feature: import("./types").Feature,
  yamlIndex: number,
  which: "start" | "end",
  layout: LinearLayout,
  opts: RenderLinearOptions<void>,
): () => void {
  const isCircular = layout.plasmid.topology === "circular";
  const resizeContext = { length: layout.plasmid.length, topology: layout.plasmid.topology };
  let activePointerId: number | null = null;
  let keyboardPosition = which === "start" ? feature.start : feature.end;
  let disposed = false;
  let activeDragCleanup: (() => void) | null = null;

  const onPointerDown = (e: PointerEvent): void => {
    if (disposed || !e.isPrimary || e.button !== 0 || activePointerId !== null) return;

    e.stopPropagation(); // Don't trigger feature box click
    e.preventDefault();

    const featureBox = handle.closest<HTMLElement>(".molbio-seq-feature-box");
    if (!featureBox) return;

    const startX = e.clientX;

    // Measure char width — canvas rows first, then DOM span, then 8px fallback.
    const rowContainer = handle.closest<HTMLElement>(".molbio-seq-row-container");
    let charWidth = rowContainer ? getCanvasCharWidth(rowContainer) : NaN;
    if (isNaN(charWidth)) {
      const baseSpan = rowContainer?.querySelector(".molbio-seq-base-char") as HTMLElement | null;
      charWidth = baseSpan ? baseSpan.getBoundingClientRect().width : 8;
    }
    if (!Number.isFinite(charWidth) || charWidth <= 0) charWidth = 8;

    const originalLeftStyle = featureBox.style.left;
    const originalWidthStyle = featureBox.style.width;
    const originalOpacityStyle = featureBox.style.opacity;
    const origLeft = Number.parseFloat(originalLeftStyle);
    const origWidth = Number.parseFloat(originalWidthStyle);
    if (!Number.isFinite(origLeft) || !Number.isFinite(origWidth)) return;

    // Canvas-backed rows are positioned in px; DOM-backed rows use ch. Keep
    // the preview in the box's existing coordinate system so a one-base
    // drag never becomes a many-character jump on canvas rows.
    const unit = originalLeftStyle.endsWith("px") && originalWidthStyle.endsWith("px")
      ? "px"
      : "ch";

    activePointerId = e.pointerId;
    handle.focus({ preventScroll: true });

    const doc = handle.ownerDocument;
    const startPosition = keyboardPosition;
    const root = featureBox.closest<HTMLElement>(".molbio-seq-root");
    const isInlineLayout = featureBox.classList.contains("molbio-seq-feature-box--inline");
    const dragRowIdx = Number.parseInt(rowContainer?.dataset.rowIdx ?? "", 10);
    const sourceSegments = layoutFeatureSegments(layout, feature, yamlIndex);
    let rowContainersByIdx: Map<number, HTMLElement> | null = null;
    const rowContainerFor = (idx: number): HTMLElement | null => {
      if (idx === dragRowIdx && rowContainer) return rowContainer;
      if (!rowContainersByIdx) {
        rowContainersByIdx = new Map();
        for (const child of Array.from(root?.children ?? []) as HTMLElement[]) {
          const n = Number.parseInt(child.dataset?.rowIdx ?? "", 10);
          if (Number.isFinite(n)) rowContainersByIdx.set(n, child);
        }
      }
      return rowContainersByIdx.get(idx) ?? null;
    };

    let latestClientX = startX;
    let animationFrame: number | null = null;
    let paintedDelta: number | null = null;
    let rowObserver: MutationObserver | null = null;
    const ghosts: HTMLElement[] = [];
    const hiddenSiblings = new Set<HTMLElement>();
    let label: HTMLElement | null = null;

    const placeSegment = (el: HTMLElement, seg: FeatureSegment, container: HTMLElement | null): void => {
      const cols = seg.rowEndCol - seg.rowStartCol + 1;
      const rowCw = container ? getCanvasCharWidth(container) : NaN;
      const cw = unit === "px" ? (Number.isFinite(rowCw) ? rowCw : charWidth) : NaN;
      applyOverlayPosition(el, SEQUENCE_BASE_PREFIX_CHARS + seg.rowStartCol, cols, cw, CHAR_EM);
      el.style.setProperty("--molbio-feature-cols", String(cols));
    };

    const restoreBoxGeometry = (): void => {
      featureBox.style.left = originalLeftStyle;
      featureBox.style.width = originalWidthStyle;
    };

    const clearPreview = (): void => {
      for (const ghost of ghosts) ghost.remove();
      ghosts.length = 0;
      for (const sibling of hiddenSiblings) sibling.classList.remove("is-resize-hidden");
      hiddenSiblings.clear();
      label?.remove();
      label = null;
      paintedDelta = null;
      rowObserver?.disconnect();
      rowObserver = null;
    };

    const restoreGhost = (): void => {
      restoreBoxGeometry();
      featureBox.style.opacity = originalOpacityStyle;
      featureBox.classList.remove("is-resize-preview");
      clearPreview();
    };

    const addGhost = (seg: FeatureSegment, container: HTMLElement | null): void => {
      const rowEl = container?.querySelector(".molbio-seq-row") as HTMLElement | null;
      if (!rowEl) return;
      const track = rowEl.querySelector<HTMLElement>(".molbio-seq-feature-track");
      // A row with no features has no track. Inline layout has no free strip
      // to borrow there, so that row shows no copy.
      if (!track && isInlineLayout) return;
      const ghost = featureBox.cloneNode(false) as HTMLElement;
      // The copy's opacity and top come from the ghost classes, not from the source box's inline values.
      ghost.style.removeProperty("opacity");
      if (!isInlineLayout) ghost.style.removeProperty("top");
      for (const name of RESIZE_GHOST_STRIPPED_ATTRIBUTES) ghost.removeAttribute(name);
      ghost.classList.add("molbio-seq-feature-box--resize-ghost");
      ghost.dataset.resizeGhost = "true";
      ghost.setAttribute("aria-hidden", "true");
      const role = seg.isStart && seg.isEnd ? "complete" : seg.isStart ? "starts here" : seg.isEnd ? "ends here" : "continues";
      ghost.dataset.featureSegment = role;
      if (!isInlineLayout) {
        ghost.classList.add("is-top-aligned");
        if (!track) {
          // No track to borrow: sit on the row's ruler strip, which is empty
          // of bases, so the copy never covers a base letter.
          const ruler = rowEl.querySelector<HTMLElement>(".molbio-seq-ruler");
          const strip = ruler && ruler.offsetHeight > 0 ? ruler.offsetHeight : 0;
          const barHeight = Math.round(featureBox.getBoundingClientRect().height) || FEATURE_TRACK_MIN_TARGET_PX;
          ghost.style.top = `${ruler?.offsetTop ?? 2}px`;
          ghost.style.height = `${strip > 0 ? Math.min(barHeight, strip) : barHeight}px`;
        }
      }
      placeSegment(ghost, seg, container);
      (track ?? rowEl).appendChild(ghost);
      ghosts.push(ghost);
    };

    const hideSiblings = (container: HTMLElement | null): void => {
      if (!container) return;
      const siblings = container.querySelectorAll(`.molbio-seq-feature-box[data-feature-key="${yamlIndex}"]`);
      for (const sibling of Array.from(siblings) as HTMLElement[]) {
        if (sibling === featureBox || sibling.dataset.resizeGhost === "true") continue;
        hiddenSiblings.add(sibling);
        sibling.classList.add("is-resize-hidden");
      }
    };

    const showLabel = (text: string, invalid: boolean): void => {
      if (!label) {
        label = doc.createElement("div");
        label.className = "molbio-seq-resize-label";
        label.setAttribute("aria-hidden", "true");
        doc.body.appendChild(label);
      }
      label.textContent = text;
      label.classList.toggle("is-invalid", invalid);
      // Above the box and clear of the 24 px handle, which reaches 4 px past
      // the box's top edge; below the box when there is no room above.
      const boxRect = featureBox.getBoundingClientRect();
      const view = doc.defaultView;
      const labelWidth = label.offsetWidth;
      const labelHeight = label.offsetHeight;
      const viewportWidth = view?.innerWidth ?? 0;
      const edge = which === "start" ? boxRect.left : boxRect.right;
      const left = viewportWidth > 0
        ? Math.max(8, Math.min(edge - labelWidth / 2, viewportWidth - labelWidth - 8))
        : edge;
      const above = boxRect.top - labelHeight - 8;
      label.style.left = `${Math.round(left)}px`;
      label.style.top = `${Math.round(above >= 8 ? above : boxRect.bottom + 8)}px`;
    };

    const paintPreview = (deltaBp: number): void => {
      if (disposed || paintedDelta === deltaBp) return;
      paintedDelta = deltaBp;
      for (const ghost of ghosts) ghost.remove();
      ghosts.length = 0;
      for (const sibling of hiddenSiblings) sibling.classList.remove("is-resize-hidden");
      hiddenSiblings.clear();

      const result = previewFeatureResize(feature, resizeContext, which, startPosition + deltaBp);
      if (!result.ok) {
        restoreBoxGeometry();
        featureBox.style.removeProperty("opacity");
        featureBox.classList.add("is-resize-preview");
        showLabel(which === "start" ? "Start cannot pass the end" : "End cannot pass the start", true);
        return;
      }

      const { preview } = result;
      const nextSegments = layoutFeatureSegments(
        layout,
        { ...feature, start: preview.start, end: preview.end },
        yamlIndex,
      );
      const ownAfter = nextSegments.get(dragRowIdx) ?? [];
      const ownChanged = !sameFeatureSegments(sourceSegments.get(dragRowIdx) ?? [], ownAfter);
      const ownSegment = ownChanged
        ? ownAfter.find((seg) => (which === "start" ? seg.isStart : seg.isEnd)) ?? ownAfter[0]
        : undefined;
      const hideOwnBox = ownChanged && !ownSegment;
      featureBox.style.opacity = hideOwnBox ? "0" : "";
      featureBox.classList.toggle("is-resize-preview", !hideOwnBox);
      if (ownSegment) placeSegment(featureBox, ownSegment, rowContainer);
      else restoreBoxGeometry();

      for (const rowIdx of new Set([...sourceSegments.keys(), ...nextSegments.keys()])) {
        const after = nextSegments.get(rowIdx) ?? [];
        if (sameFeatureSegments(sourceSegments.get(rowIdx) ?? [], after)) continue;
        const container = rowContainerFor(rowIdx);
        hideSiblings(container);
        for (const seg of after) {
          if (seg !== ownSegment) addGhost(seg, container);
        }
      }

      showLabel(`${formatBpRange(preview.start, preview.end)} (${formatBp(preview.length)} bp)`, false);
    };

    const schedulePaint = (force = false): void => {
      if (force) paintedDelta = null;
      if (animationFrame !== null) return;
      animationFrame = requestAnimationFrame(() => {
        animationFrame = null;
        if (activePointerId === null || !handle.isConnected) return;
        paintPreview(computeResizeDelta(startX, latestClientX, charWidth));
      });
    };

    const onMove = (me: PointerEvent): void => {
      if (disposed || me.pointerId !== activePointerId) return;
      me.preventDefault();
      latestClientX = me.clientX;
      schedulePaint();
    };

    // A row scrolled into view mid-drag is built after the last paint. It
    // replaces its placeholder inside its row container, so repaint then; the
    // copies this code adds sit deeper (in a track), never as a direct child.
    const ObserverCtor = doc.defaultView?.MutationObserver;
    if (root && ObserverCtor) {
      rowObserver = new ObserverCtor((records) => {
        if (records.some((record) => (record.target as HTMLElement).classList?.contains("molbio-seq-row-container"))) {
          schedulePaint(true);
        }
      });
      rowObserver.observe(root, { childList: true, subtree: true });
    }

    const finishDrag = (event: PointerEvent, commit: boolean): void => {
      if (event.pointerId !== activePointerId) return;

      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
      handle.removeEventListener("lostpointercapture", onLostPointerCapture);
      handle.ownerDocument.removeEventListener("keydown", onDragKeyDown, true);
      handle.ownerDocument.defaultView?.removeEventListener("blur", onWindowBlur);

      if (animationFrame !== null) {
        cancelAnimationFrame(animationFrame);
        animationFrame = null;
      }

      const pointerId = activePointerId;
      activePointerId = null;
      activeDragCleanup = null;
      restoreGhost();

      if (pointerId !== null && handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }

      if (!commit) return;

      const deltaBp = computeResizeDelta(startX, event.clientX, charWidth);
      if (deltaBp === 0) return;

      // The boundary comes from the same bases-only computation the preview
      // used. Keep pointer and keyboard input on the same optimistic
      // coordinate: a vault mutation is asynchronous, so the DOM may remain
      // mounted long enough for a user to release the pointer and immediately
      // press an arrow key. Without updating this local value, that arrow key
      // starts from the pre-drag feature boundary and silently loses the drag.
      const minimum = Number.parseInt(handle.getAttribute("aria-valuemin") ?? "1", 10);
      const maximum = Number.parseInt(handle.getAttribute("aria-valuemax") ?? String(keyboardPosition), 10);
      const result = previewFeatureResize(feature, resizeContext, which, startPosition + deltaBp);
      const committedPosition = result.ok
        ? result.position
        : boundResizePosition(startPosition + deltaBp, minimum, maximum, isCircular);
      if (result.ok) {
        keyboardPosition = committedPosition;
        handle.setAttribute("aria-valuenow", String(committedPosition));
        handle.setAttribute("aria-valuetext", `${which} at ${committedPosition} bp`);
      }
      opts.onResizeFeature?.(feature, yamlIndex, which, committedPosition);
    };

    const onUp = (ue: PointerEvent): void => {
      ue.preventDefault();
      finishDrag(ue, true);
    };

    const onCancel = (ce: PointerEvent): void => finishDrag(ce, false);
    const onLostPointerCapture = (le: PointerEvent): void => finishDrag(le, false);
    const onWindowBlur = (): void => { activeDragCleanup?.(); };
    const onDragKeyDown = (ke: KeyboardEvent): void => {
      if (ke.key !== "Escape") return;
      ke.preventDefault();
      ke.stopPropagation();
      activeDragCleanup?.();
    };

    activeDragCleanup = (): void => {
      const pointerId = activePointerId;
      if (pointerId === null) return;
      finishDrag({ pointerId, clientX: startX } as PointerEvent, false);
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", onLostPointerCapture);
    // Pointer capture does not capture keys. Listen outside the handle so
    // Escape also works when focus remains elsewhere in the sequence pane.
    handle.ownerDocument.addEventListener("keydown", onDragKeyDown, true);
    handle.ownerDocument.defaultView?.addEventListener("blur", onWindowBlur);
    handle.setPointerCapture(e.pointerId);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (disposed) return;

    // Keep a local optimistic slider value until the async vault write causes
    // a rerender. Without this, rapid key-repeat emits the same stale +1/-1
    // absolute position several times instead of accumulating each step.
    const currentPos = keyboardPosition;
    const minimum = Number.parseInt(handle.getAttribute("aria-valuemin") ?? "1", 10);
    const maximum = Number.parseInt(handle.getAttribute("aria-valuemax") ?? String(currentPos), 10);
    const step = e.shiftKey ? 10 : 1;
    let nextPos: number | null = null;

    if (e.key === "ArrowLeft" || e.key === "ArrowDown") nextPos = currentPos - step;
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") nextPos = currentPos + step;
    else if (e.key === "PageDown") nextPos = currentPos - 10;
    else if (e.key === "PageUp") nextPos = currentPos + 10;
    else if (e.key === "Home") nextPos = minimum;
    else if (e.key === "End") nextPos = maximum;
    else return;

    e.preventDefault();
    e.stopPropagation();
    // A circular boundary continues across the origin (Left at base 1 moves to
    // the last base); a linear one stops at its ends.
    const boundedPos = boundResizePosition(nextPos, minimum, maximum, isCircular);
    if (boundedPos !== currentPos) {
      keyboardPosition = boundedPos;
      handle.setAttribute("aria-valuenow", String(boundedPos));
      handle.setAttribute("aria-valuetext", `${which} at ${boundedPos} bp`);
      opts.onResizeFeature?.(feature, yamlIndex, which, boundedPos);
    }
  };

  handle.addEventListener("pointerdown", onPointerDown);
  handle.addEventListener("keydown", onKeyDown);
  return (): void => {
    if (disposed) return;
    disposed = true;
    activeDragCleanup?.();
    activeDragCleanup = null;
    handle.removeEventListener("pointerdown", onPointerDown);
    handle.removeEventListener("keydown", onKeyDown);
  };
}

function setResizeHandleAriaValue(
  handle: HTMLElement,
  bp: number,
  plasmidLength: number,
  boundary: "start" | "end",
): void {
  const boundedLength = Number.isFinite(plasmidLength) && plasmidLength > 0
    ? Math.round(plasmidLength)
    : Math.max(1, Math.round(bp));
  const value = Math.max(1, Math.min(boundedLength, Math.round(bp)));
  handle.setAttribute("aria-orientation", "horizontal");
  handle.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Home End PageUp PageDown");
  handle.setAttribute("aria-valuemin", "1");
  handle.setAttribute("aria-valuemax", String(boundedLength));
  handle.setAttribute("aria-valuenow", String(value));
  handle.setAttribute("aria-valuetext", `${boundary} at ${value} bp`);
}

// ────────────────────────────────────────────────────────────────────────────
// Bases line
// ────────────────────────────────────────────────────────────────────────────

const SEQUENCE_SELECTION_HOTSPOT_SELECTOR = [
  ".molbio-seq-feature-hotspot",
  ".molbio-seq-resize-handle",
  ".molbio-seq-restrict-label",
  ".molbio-seq-primer-hotspot",
  ".molbio-seq-bookmark",
  ".molbio-seq-bookmark-remove",
  ".molbio-seq-pinned-unpin-btn",
].join(", ");

function isSequenceSelectionHotspot(target: HTMLElement | null): boolean {
  return !!target?.closest(SEQUENCE_SELECTION_HOTSPOT_SELECTOR);
}

const SELECTION_DRAG_THRESHOLD_PX = 5;
const TOP_STRAND_SELECTION_HIT_PAD_PX = 22;
const STRAND_SELECTION_HIT_PAD_PX = 4;

function pointWithinVerticalBand(rect: DOMRect, clientY: number): boolean {
  return clientY >= rect.top && clientY <= rect.bottom;
}

function selectionHitPadForLane(laneKind: SequenceSelectionLaneKind, laneHeight: number): { top: number; bottom: number } {
  const boundedHeight = Number.isFinite(laneHeight) && laneHeight > 0 ? laneHeight : 0;
  if (laneKind === "top") {
    return {
      top: Math.min(TOP_STRAND_SELECTION_HIT_PAD_PX, Math.max(12, boundedHeight * 0.9)),
      bottom: STRAND_SELECTION_HIT_PAD_PX,
    };
  }
  return {
    top: STRAND_SELECTION_HIT_PAD_PX,
    bottom: STRAND_SELECTION_HIT_PAD_PX,
  };
}

function pointWithinSelectionHitBand(
  rect: DOMRect,
  clientY: number,
  laneKind: SequenceSelectionLaneKind,
): boolean {
  const pad = selectionHitPadForLane(laneKind, rect.height);
  return clientY >= rect.top - pad.top && clientY <= rect.bottom + pad.bottom;
}

function selectionStrips(lane: SequenceSelectionLane): SequenceSelectionStrip[] {
  const strips: SequenceSelectionStrip[] = [{
    kind: "top",
    lineEl: lane.laneEl,
    stripEl: lane.stripEl,
  }];
  if (lane.complementLaneEl && lane.complementStripEl) {
    strips.push({
      kind: "bottom",
      lineEl: lane.complementLaneEl,
      stripEl: lane.complementStripEl,
    });
  }
  return strips;
}

function resolveRowSelectionTarget(
  lane: SequenceSelectionLane,
  row: LinearRow,
  target: HTMLElement,
  clientX: number,
  clientY: number,
): ResolvedRowSelectionTarget | null {
  const strips = selectionStrips(lane);
  const baseChar = target.closest<HTMLElement>(".molbio-seq-base-char");
  if (baseChar?.dataset.rangeOffset) {
    const parsed = Number(baseChar.dataset.rangeOffset);
    const strip = strips.find((candidate) => candidate.stripEl.contains(baseChar));
    if (Number.isFinite(parsed) && strip) {
      return {
        rangeOffset: parsed,
        laneKind: strip.kind,
        lineEl: strip.lineEl,
        stripEl: strip.stripEl,
      };
    }
  }

  const strip = strips.find((candidate) =>
    candidate.stripEl === target || candidate.stripEl.contains(target),
  ) ?? strips.find((candidate) =>
    candidate.lineEl === target || candidate.lineEl.contains(target),
  ) ?? strips.find((candidate) =>
    pointWithinSelectionHitBand(candidate.lineEl.getBoundingClientRect(), clientY, candidate.kind),
  );
  if (!strip) return null;
  const stripRect = strip.stripEl.getBoundingClientRect();

  // Canvas path: stripEl is the baseLine div (full row width including prefix).
  // Use canvas-measured charWidth to compute bases-only left/width so offset
  // estimation skips the prefix columns.
  const canvas = strip.stripEl.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");
  if (canvas) {
    const cw = getCanvasCharWidth(strip.stripEl.closest(".molbio-seq-row-container") as HTMLElement ?? strip.stripEl);
    if (Number.isFinite(cw) && cw > 0) {
      const geom = canvasBaseStripGeometry(
        stripRect.left,
        stripRect.width,
        row.bases.length,
        cw,
      );
      return {
        rangeOffset: estimateOffsetFromClientX(
          clientX,
          geom.left,
          geom.width,
          row.rangeOffset,
          row.bases.length,
        ),
        laneKind: strip.kind,
        lineEl: strip.lineEl,
        stripEl: strip.stripEl,
      };
    }
  }

  return {
    rangeOffset: estimateOffsetFromClientX(
      clientX,
      stripRect.left,
      stripRect.width,
      row.rangeOffset,
      row.bases.length,
    ),
    laneKind: strip.kind,
    lineEl: strip.lineEl,
    stripEl: strip.stripEl,
  };
}

function rowLineForSelectionLane(rowContainer: HTMLElement, laneKind: SequenceSelectionLaneKind): HTMLElement | null {
  return rowContainer.querySelector<HTMLElement>(
    laneKind === "bottom" ? ".molbio-seq-complement-line" : ".molbio-seq-bases-line",
  );
}

function rowStripForSelectionLane(rowContainer: HTMLElement, laneKind: SequenceSelectionLaneKind): HTMLElement | null {
  return rowContainer.querySelector<HTMLElement>(
    laneKind === "bottom" ? ".molbio-seq-complement-bases" : ".molbio-seq-bases",
  );
}

function baseStripGeometryForSelectionLane(
  rowContainer: HTMLElement,
  lineEl: HTMLElement,
  stripEl: HTMLElement | null,
  row: LinearRow,
): { left: number; width: number } {
  if (stripEl) {
    const stripRect = stripEl.getBoundingClientRect();
    if (stripRect.width > 0) {
      return { left: stripRect.left, width: stripRect.width };
    }
  }
  const canvasEl = rowContainer.querySelector<HTMLCanvasElement>(".molbio-seq-canvas");
  const lineRect = (canvasEl ?? lineEl).getBoundingClientRect();
  const canvasCw = canvasEl?.dataset.charWidth ? Number(canvasEl.dataset.charWidth) : NaN;
  return canvasBaseStripGeometry(
    lineRect.left,
    lineRect.width,
    row.bases.length,
    canvasCw,
  );
}

function attachRowSelection(
  rowEl: HTMLElement,
  lane: SequenceSelectionLane,
  row: LinearRow,
  selState: SelectionState,
  applySelection: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  clearSelectionFromUserGesture: () => void,
  isFeatureDrivenSelectionActive: () => boolean,
  focusKeyboardTarget: () => void,
  vHooks?: VirtualizationHooks,
): () => void {
  const topSelectionLane: SequenceSelectionStrip = {
    kind: "top",
    lineEl: lane.laneEl,
    stripEl: lane.stripEl,
  };
  let activeSelectionLane: SequenceSelectionStrip = topSelectionLane;
  let dragScrollEl: HTMLElement | null = null;
  let dragMetrics: {
    scrollRectTop: number;
    rows: RowDragMetric[];
    scrollContainerRect: DOMRect;
    primaryLineRect: DOMRect;
    primaryStripRect: DOMRect;
    primaryBaseLeft: number;
    primaryBaseWidth: number;
  } | null = null;
  let dragMoveRaf = 0;
  let pendingMovePoint: { clientX: number; clientY: number } | null = null;
  let lastPointerDownTs = -Infinity;
  let dragStartPoint: { clientX: number; clientY: number } | null = null;
  let dragActivated = false;
  // A press in a feature bar's hit band: it selects the bar on a stationary
  // release. `rangeOffset` is the base it anchors if it becomes a drag instead
  // (NaN when the press is outside the base-selection band).
  let pendingBandPress: { select: () => void; rangeOffset: number; void: boolean } | null = null;
  let activePointerId: number | null = null;
  let dragDocument: Document | null = null;
  let stopDragMigration: (() => void) | undefined;
  let selectionDisposed = false;
  let dragEdgeScrollReady = false;
  let clickScrollSnapshot: ClickScrollSnapshotItem[] | null = null;
  const clickScrollRestorer = vHooks?.clickScrollRestorer
    ?? createClickScrollRestoreController(rowEl.ownerDocument);

  const cancelClickScrollRestores = (ownerOnly = false): void => {
    clickScrollRestorer.cancel(ownerOnly ? rowEl : undefined);
  };

  function captureClickScrollSnapshot(target: HTMLElement): ClickScrollSnapshotItem[] {
    const document = target.ownerDocument;
    const snapshot: ClickScrollSnapshotItem[] = [];
    const seen = new Set<Element>();
    const push = (el: Element): void => {
      if (seen.has(el)) return;
      seen.add(el);
      snapshot.push({ el, top: el.scrollTop, left: el.scrollLeft });
    };
    for (
      let el: HTMLElement | null = target;
      el && el !== document.body && el !== document.documentElement;
      el = el.parentElement
    ) {
      const shouldTrack = el.matches(".molbio-seq-container, .cm-scroller, .markdown-preview-view, .view-content")
        || el.scrollHeight > el.clientHeight + 1
        || el.scrollWidth > el.clientWidth + 1;
      if (!shouldTrack || seen.has(el)) continue;
      push(el);
    }
    const sourceView = target.closest(".markdown-source-view");
    const previewView = target.closest(".markdown-preview-view");
    const viewContent = target.closest(".view-content");
    if (sourceView) push(sourceView);
    if (previewView) push(previewView);
    if (viewContent) push(viewContent);
    const docScroller = document.scrollingElement;
    if (docScroller) push(docScroller);
    return snapshot;
  }

  function restoreClickScrollSnapshotWhileStillClick(snapshot: ClickScrollSnapshotItem[] | null): void {
    clickScrollRestorer.schedule(
      snapshot,
      () => !selectionDisposed && !dragActivated && !selState.dragging,
      rowEl,
    );
  }

  function buildDragMetrics(scrollEl: HTMLElement, activeLane: SequenceSelectionStrip): typeof dragMetrics {
    const lineRect = activeLane.lineEl.getBoundingClientRect();
    const stripRect = activeLane.stripEl.getBoundingClientRect();
    const scrollContainerRect = scrollEl.getBoundingClientRect();
    const canvasCw = getCanvasCharWidth(activeLane.stripEl.closest(".molbio-seq-row-container") as HTMLElement ?? activeLane.stripEl);
    const primaryGeom = canvasBaseStripGeometry(
      stripRect.left,
      stripRect.width,
      row.bases.length,
      canvasCw,
    );
    const charWidth = Number.isFinite(canvasCw) && canvasCw > 0
      ? canvasCw
      : primaryGeom.width / Math.max(row.bases.length, 1);
    const collected = vHooks?.collectDragMetrics?.(
      scrollEl,
      primaryGeom.left,
      charWidth,
      Math.max(0, lineRect.top - rowEl.getBoundingClientRect().top),
      lineRect.height,
      activeLane.kind,
    ) ?? null;
    if (!collected) return null;
    return {
      ...collected,
      scrollContainerRect,
      primaryLineRect: lineRect,
      primaryStripRect: stripRect,
      primaryBaseLeft: primaryGeom.left,
      primaryBaseWidth: primaryGeom.width,
    };
  }

  function findDragMetricByClientY(clientY: number): RowDragMetric | null {
    if (!dragMetrics || dragMetrics.rows.length === 0 || !dragScrollEl) return null;
    const contentY = dragScrollEl.scrollTop + (clientY - dragMetrics.scrollRectTop);
    let lo = 0;
    let hi = dragMetrics.rows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const metric = dragMetrics.rows[mid];
      const pad = selectionHitPadForLane(activeSelectionLane.kind, metric.baseHeight);
      if (contentY < metric.baseTop - pad.top) hi = mid - 1;
      else if (contentY > metric.baseTop + metric.baseHeight + pad.bottom) lo = mid + 1;
      else return metric;
    }
    return null;
  }

  function resolveCrossRowMetricFromPoint(clientX: number, clientY: number): RowDragMetric | null {
    const cachedMetric = findDragMetricByClientY(clientY);
    if (cachedMetric) return cachedMetric;
    if (!vHooks || !dragScrollEl || !dragMetrics) return null;
    const hit = rowEl.ownerDocument.elementFromPoint(clientX, clientY);
    const rowContainer = hit?.closest<HTMLElement>(".molbio-seq-row-container");
    if (!rowContainer || !vHooks.root.contains(rowContainer)) return null;
    const idx = Number(rowContainer.dataset.rowIdx);
    if (!Number.isFinite(idx) || idx < 0 || idx >= vHooks.layout.rows.length) return null;
    const baseLineEl = rowLineForSelectionLane(rowContainer, activeSelectionLane.kind);
    if (!baseLineEl) return null;
    const baseLineRect = baseLineEl.getBoundingClientRect();
    if (!pointWithinSelectionHitBand(baseLineRect, clientY, activeSelectionLane.kind)) return null;
    const rowRect = rowContainer.getBoundingClientRect();
    const row = vHooks.layout.rows[idx];
    const baseStripEl = rowStripForSelectionLane(rowContainer, activeSelectionLane.kind);
    const { left: baseLeft, width: baseWidth } = baseStripGeometryForSelectionLane(
      rowContainer,
      baseLineEl,
      baseStripEl,
      row,
    );

    return {
      idx,
      top: dragScrollEl.scrollTop + (rowRect.top - dragMetrics.scrollRectTop),
      height: rowRect.height,
      baseTop: dragScrollEl.scrollTop + (baseLineRect.top - dragMetrics.scrollRectTop),
      baseHeight: baseLineRect.height,
      baseLeft,
      baseWidth,
    };
  }

  function isPastDragThreshold(moveEvt: { clientX: number; clientY: number }): boolean {
    if (dragActivated) return true;
    if (!dragStartPoint) return false;
    const dx = moveEvt.clientX - dragStartPoint.clientX;
    const dy = moveEvt.clientY - dragStartPoint.clientY;
    // Base cells can be narrower than the generic drag threshold. A short
    // sweep inside one cell must still select that base; feature-band clicks
    // retain their existing threshold.
    const threshold = pendingBandPress ? SELECTION_DRAG_THRESHOLD_PX : 2;
    return Math.hypot(dx, dy) >= threshold;
  }

  function maybeActivateDrag(moveEvt: { clientX: number; clientY: number }): boolean {
    if (dragActivated) return true;
    if (!isPastDragThreshold(moveEvt)) return false;
    dragActivated = true;
    if (pendingBandPress) {
      // A drag from the band is a base selection, anchored where it began.
      const { rangeOffset } = pendingBandPress;
      pendingBandPress = null;
      anchorSelectionAt(rangeOffset);
    }
    selState.dragging = true;
    armPassiveClearClickSuppression(selState);
    return true;
  }

  function extendDragTo(boundary: number): void {
    const anchor = selState.anchorOffset;
    const start = Math.min(anchor, boundary);
    const end = boundary === anchor ? anchor : Math.max(anchor, boundary) - 1;
    if (start !== anchor || end !== anchor) {
      dragEdgeScrollReady = true;
    }
    if (start !== selState.startOffset || end !== selState.endOffset || selState.kind === "cursor") {
      applySelection(start, end);
    }
  }

  const processDragMove = (moveEvt: { clientX: number; clientY: number }): void => {
    if (!isPastDragThreshold(moveEvt)) return;
    if (!dragEdgeScrollReady && dragStartPoint) {
      const movedPx = Math.hypot(
        moveEvt.clientX - dragStartPoint.clientX,
        moveEvt.clientY - dragStartPoint.clientY,
      );
      if (movedPx >= 6) dragEdgeScrollReady = true;
    }
    dragScrollEl ??= activeSelectionLane.stripEl.closest<HTMLElement>(".molbio-seq-container")
      ?? activeSelectionLane.stripEl.closest<HTMLElement>(".cm-scroller")
      ?? activeSelectionLane.stripEl.parentElement;
    const scrollEl = dragScrollEl;
    // Lazily collect row drag metrics only once the pointer actually crosses the drag threshold.
    if (!dragMetrics && scrollEl) {
      dragMetrics = buildDragMetrics(scrollEl, activeSelectionLane);
    }
    // Require a genuine drag before edge auto-scroll so micro-jitter on clicks
    // near the top or bottom border never drifts the viewport.
    if (scrollEl && !dragStartedOnSelectedBar && dragEdgeScrollReady) {
      const sr = dragMetrics?.scrollContainerRect ?? scrollEl.getBoundingClientRect();
      const EDGE = 40;
      const MAX_SPEED = 8;
      if (moveEvt.clientY < sr.top + EDGE) {
        scrollEl.scrollTop -= Math.min(MAX_SPEED, (sr.top + EDGE - moveEvt.clientY) / EDGE * MAX_SPEED);
      } else if (moveEvt.clientY > sr.bottom - EDGE) {
        scrollEl.scrollTop += Math.min(MAX_SPEED, (moveEvt.clientY - (sr.bottom - EDGE)) / EDGE * MAX_SPEED);
      }
    }

    const primaryLineRect = dragMetrics?.primaryLineRect ?? activeSelectionLane.lineEl.getBoundingClientRect();
    if (pointWithinSelectionHitBand(primaryLineRect, moveEvt.clientY, activeSelectionLane.kind)) {
      if (!maybeActivateDrag(moveEvt)) return;
      const primaryStripRect = dragMetrics?.primaryStripRect ?? activeSelectionLane.stripEl.getBoundingClientRect();
      const fallbackGeom = dragMetrics ? null : canvasBaseStripGeometry(
        primaryStripRect.left,
        primaryStripRect.width,
        row.bases.length,
        getCanvasCharWidth(activeSelectionLane.stripEl.closest(".molbio-seq-row-container") as HTMLElement ?? activeSelectionLane.stripEl),
      );
      const baseLeft = dragMetrics?.primaryBaseLeft ?? fallbackGeom!.left;
      const baseWidth = dragMetrics?.primaryBaseWidth ?? fallbackGeom!.width;
      const resolvedOffset = moveEvt.clientX >= baseLeft + baseWidth
        ? row.rangeOffset + row.bases.length
        : estimateOffsetFromClientX(moveEvt.clientX, baseLeft, baseWidth, row.rangeOffset, row.bases.length);
      extendDragTo(resolvedOffset);
      return;
    }

    if (!vHooks) return;
    const rowMetric = resolveCrossRowMetricFromPoint(moveEvt.clientX, moveEvt.clientY);
    if (!rowMetric) return;
    if (!maybeActivateDrag(moveEvt)) return;
    const idx = rowMetric.idx;
    if (idx < 0 || idx >= vHooks.layout.rows.length) return;

    const vRow = vHooks.layout.rows[idx];
    const estimatedOffset = moveEvt.clientX >= rowMetric.baseLeft + rowMetric.baseWidth
      ? vRow.rangeOffset + vRow.bases.length
      : estimateOffsetFromClientX(moveEvt.clientX, rowMetric.baseLeft, rowMetric.baseWidth, vRow.rangeOffset, vRow.bases.length);
    // A stationary pointer can produce repeated document events while the
    // scroll container or browser compositor settles. Do not rebroadcast an
    // identical biological endpoint; pointer-up still emits the explicit
    // non-transient commit callback.
    extendDragTo(estimatedOffset);
    vHooks.forceMaterialize(idx);
  };

  const flushPendingDragMove = (): void => {
    dragMoveRaf = 0;
    if (!pendingMovePoint) return;
    processDragMove({
      clientX: pendingMovePoint.clientX,
      clientY: pendingMovePoint.clientY,
    } as PointerEvent);
  };

  const scheduleDragMove = (moveEvt: { clientX: number; clientY: number }): void => {
    pendingMovePoint = { clientX: moveEvt.clientX, clientY: moveEvt.clientY };
    if (dragMoveRaf !== 0) return;
    const view = dragDocument?.defaultView;
    dragMoveRaf = view && view !== window && typeof view.requestAnimationFrame === "function"
      ? view.requestAnimationFrame(flushPendingDragMove)
      : requestAnimationFrame(flushPendingDragMove);
  };

  const voidBandPressPastThreshold = (moveEvt: { clientX: number; clientY: number }): void => {
    if (!pendingBandPress || !dragStartPoint) return;
    const dx = moveEvt.clientX - dragStartPoint.clientX;
    const dy = moveEvt.clientY - dragStartPoint.clientY;
    if (Math.hypot(dx, dy) >= SELECTION_DRAG_THRESHOLD_PX) pendingBandPress.void = true;
  };

  const onDocMove = (moveEvt: PointerEvent | MouseEvent): void => {
    moveEvt.preventDefault();
    voidBandPressPastThreshold(moveEvt);
    scheduleDragMove(moveEvt);
  };

  const onDocMoveMouse = (moveEvt: MouseEvent): void => {
    onDocMove(moveEvt);
  };

  const onBandPressMove = (moveEvt: PointerEvent | MouseEvent): void => {
    voidBandPressPastThreshold(moveEvt);
  };

  const cleanupDocumentDragListeners = (): void => {
    const document = dragDocument;
    if (!document) return;
    dragDocument = null;
    const view = document.defaultView;
    if (dragMoveRaf !== 0) {
      if (view && view !== window && typeof view.cancelAnimationFrame === "function") view.cancelAnimationFrame(dragMoveRaf);
      else cancelAnimationFrame(dragMoveRaf);
      dragMoveRaf = 0;
    }
    stopDragMigration?.();
    stopDragMigration = undefined;
    view?.removeEventListener("blur", onDocCancel);
    view?.removeEventListener("pagehide", onDocCancel);
    rowEl.removeEventListener("lostpointercapture", onCaptureLost);
    document.removeEventListener("pointermove", onDocMove);
    document.removeEventListener("pointerup", onDocUp);
    document.removeEventListener("pointercancel", onDocCancel);
    document.removeEventListener("mousemove", onDocMoveMouse);
    document.removeEventListener("mouseup", onDocUp);
    document.removeEventListener("pointermove", onBandPressMove);
    document.removeEventListener("mousemove", onBandPressMove);
    document.removeEventListener("keydown", onDocKeyDown, true);
  };

  const releasePointerCapture = (): void => {
    if (activePointerId === null) return;
    try {
      if (typeof rowEl.hasPointerCapture === "function" && !rowEl.hasPointerCapture(activePointerId)) {
        activePointerId = null;
        return;
      }
      rowEl.releasePointerCapture(activePointerId);
    } catch {
      // Pointer capture is optional and synthetic DOMs may not implement it.
    }
    activePointerId = null;
  };

  const onDocUp = (upEvt?: PointerEvent | MouseEvent): void => {
    if (!dragDocument) return;
    if (upEvt && "pointerId" in upEvt && activePointerId !== null && upEvt.pointerId !== activePointerId) return;
    const wasDragActivated = dragActivated;
    if (upEvt) voidBandPressPastThreshold(upEvt);
    cleanupDocumentDragListeners();
    releasePointerCapture();
    if (pendingMovePoint) {
      // May still turn a band press into a drag, which anchors it.
      processDragMove({
        clientX: pendingMovePoint.clientX,
        clientY: pendingMovePoint.clientY,
      } as PointerEvent);
      pendingMovePoint = null;
    }
    const bandPress = pendingBandPress;
    pendingBandPress = null;
    // A press outside the base band never protected a row or pinned a reveal.
    const bandPressOnly = bandPress !== null && !Number.isFinite(bandPress.rangeOffset);
    selState.dragging = false;
    dragActivated = false;
    dragEdgeScrollReady = false;
    dragStartPoint = null;
    dragMetrics = null;
    dragScrollEl = null;
    dragStartedOnSelectedBar = false;
    if (!bandPressOnly) {
      vHooks?.releaseSelectionRow?.(rowEl);
      vHooks?.clearSticky?.();
    }
    if (bandPress) {
      // Only a stationary release selects the bar. Its trailing click must
      // not reach the passive-clear path or select a second time.
      if (!bandPress.void) {
        bandPress.select();
        suppressSelectedBarClick = true;
      }
    } else if (selState.startOffset >= 0 && selState.endOffset >= 0) {
      applySelection(selState.startOffset, selState.endOffset, { kind: selState.kind });
    }
    if (!wasDragActivated) {
      restoreClickScrollSnapshotWhileStillClick(clickScrollSnapshot);
    }
    clickScrollSnapshot = null;
    expirePassiveClearClickSuppression(selState);
    if (suppressSelectedBarClick) window.setTimeout(() => { suppressSelectedBarClick = false; }, 250);
  };

  const onDocCancel = (): void => {
    if (!dragDocument) return;
    if (pendingBandPress) pendingBandPress.void = true;
    cancelClickScrollRestores(true);
    clickScrollSnapshot = null;
    pendingMovePoint = null;
    onDocUp();
  };

  const onCaptureLost = (evt: PointerEvent): void => {
    if (activePointerId === evt.pointerId) onDocCancel();
  };

  const onDocKeyDown = (keyEvt: KeyboardEvent): void => {
    if (keyEvt.key === "Escape" && pendingBandPress) pendingBandPress.void = true;
  };

  const disposeSelectionDrag = (): void => {
    if (selectionDisposed) return;
    selectionDisposed = true;
    cancelClickScrollRestores(true);
    dragEdgeScrollReady = false;
    const hadActiveGesture = dragStartPoint !== null
      || dragActivated
      || dragDocument !== null
      || activePointerId !== null;
    cleanupDocumentDragListeners();
    pendingMovePoint = null;
    pendingBandPress = null;
    dragStartPoint = null;
    dragActivated = false;
    dragMetrics = null;
    dragScrollEl = null;
    dragStartedOnSelectedBar = false;
    clickScrollSnapshot = null;
    selState.dragging = false;
    vHooks?.releaseSelectionRow?.(rowEl);
    releasePointerCapture();
    // Recycling an idle row must not clear a newer reveal/navigation pin on
    // another row. Only an interrupted active gesture owns the drag pins.
    if (hadActiveGesture) vHooks?.clearSticky?.();
    expirePassiveClearClickSuppression(selState);
    rowEl.removeEventListener("pointerdown", onRowPointerDown);
    rowEl.removeEventListener("mousedown", onRowMouseDown);
    rowEl.removeEventListener("click", onSelectedBarClick, true);
  };

  const beginSelection = (
    evt: PointerEvent | MouseEvent,
    mode: "pointer" | "mouse",
  ): void => {
    if (selectionDisposed || dragDocument) return;
    if (evt.button !== 0) return;
    const target = evt.target as HTMLElement;
    const selectedBar = target.closest<HTMLElement>(".molbio-seq-feature-box--track.is-selected");
    if (isSequenceSelectionHotspot(target) && !selectedBar) return;
    // Unmodified presses on a feature track's own padding or lane gaps may be
    // aimed at a 16 px bar; modified presses keep their base-selection meaning.
    const bandSelect = featureBandSelectionAt(target, evt);
    const directBase = target.closest<HTMLElement>(".molbio-seq-base-char[data-range-offset]");
    const directOffset = directBase && rowEl.contains(directBase)
      ? Number(directBase.dataset.rangeOffset)
      : NaN;
    const directLine = directBase?.closest<HTMLElement>(".molbio-seq-bases-line, .molbio-seq-complement-line");
    const directStrip = directBase?.parentElement;
    const selectionTarget = Number.isFinite(directOffset) && directLine && directStrip
      ? {
        rangeOffset: directOffset,
        laneKind: directBase.classList.contains("molbio-seq-complement-char") ? "bottom" as const : "top" as const,
        lineEl: directLine,
        stripEl: directStrip,
      }
      : (() => {
        const baseRect = selectedBar ? lane.laneEl.getBoundingClientRect() : null;
        return resolveRowSelectionTarget(
          lane,
          row,
          selectedBar ? lane.stripEl : target,
          evt.clientX,
          baseRect ? baseRect.top + baseRect.height / 2 : evt.clientY,
        );
      })();
    if (!selectionTarget || !Number.isFinite(selectionTarget.rangeOffset)) {
      // Outside the base-selection band a band press can only select its bar.
      if (bandSelect) beginBandPress(evt, mode, bandSelect);
      return;
    }
    if (selectedBar) {
      suppressSelectedBarClick = true;
      dragStartedOnSelectedBar = true;
    }
    // Pointer selection suppresses the browser default, so transfer focus from
    // controls such as the jump input to the root that owns selection keys.
    focusKeyboardTarget();
    const rangeOffset = selectionTarget.rangeOffset;
    // Both base lanes select the same unstranded range. A fresh pointer range
    // also discards any orientation inherited from the previously selected CDS.
    selState.strand = undefined;
    cancelClickScrollRestores();
    activeSelectionLane = {
      kind: selectionTarget.laneKind,
      lineEl: selectionTarget.lineEl,
      stripEl: selectionTarget.stripEl,
    };
    clickScrollSnapshot = captureClickScrollSnapshot(selectionTarget.stripEl);

    evt.preventDefault();
    evt.stopPropagation();
    if (evt.shiftKey && selState.anchorOffset >= 0) {
      vHooks?.protectSelectionRow?.(rowEl);
      applySelection(selState.anchorOffset, rangeOffset);
      // A synchronized Workbench repaint can replace the base span between
      // pointerdown and the browser's trailing click, retargeting that click to
      // the row background. Consume only that trailing click so the range does
      // not immediately clear; a later intentional background click still
      // follows the normal clear-selection path.
      armPassiveClearClickSuppression(selState);
      expirePassiveClearClickSuppression(selState);
      restoreClickScrollSnapshotWhileStillClick(clickScrollSnapshot);
      vHooks?.releaseSelectionRow?.(rowEl);
      return;
    }

    vHooks?.protectSelectionRow?.(rowEl);
    selState.dragging = false;
    // A band press defers its caret: a stationary release selects the bar
    // instead, and a drag anchors here once it passes the threshold.
    pendingBandPress = bandSelect ? { select: bandSelect, rangeOffset, void: false } : null;
    if (!pendingBandPress) anchorSelectionAt(rangeOffset);
    armPassiveClearClickSuppression(selState);
    restoreClickScrollSnapshotWhileStillClick(clickScrollSnapshot);
    pendingMovePoint = null;
    dragStartPoint = { clientX: evt.clientX, clientY: evt.clientY };
    dragActivated = false;
    dragEdgeScrollReady = false;
    dragMetrics = null;
    if (mode === "pointer") {
      const pointerId = Number((evt as PointerEvent).pointerId);
      activePointerId = Number.isFinite(pointerId) ? pointerId : null;
      if (activePointerId !== null) {
        try { rowEl.setPointerCapture(activePointerId); } catch { /* synthetic events may not register pointer ids */ }
      }
    }
    attachDocumentDragListeners(mode, false);
  };

  function attachDocumentDragListeners(mode: "pointer" | "mouse", bandOnly: boolean): void {
    // A row may move to a different document between gestures. Keep the
    // original owner for cleanup even after the host has adopted the row.
    const document = rowEl.ownerDocument;
    dragDocument = document;
    stopDragMigration = rowEl.onWindowMigrated?.(onDocCancel);
    document.defaultView?.addEventListener("blur", onDocCancel);
    document.defaultView?.addEventListener("pagehide", onDocCancel);
    if (mode === "pointer") {
      rowEl.addEventListener("lostpointercapture", onCaptureLost);
      document.addEventListener("pointermove", bandOnly ? onBandPressMove : onDocMove);
      document.addEventListener("pointerup", onDocUp);
      document.addEventListener("pointercancel", onDocCancel);
    } else {
      document.addEventListener("mousemove", bandOnly ? onBandPressMove : onDocMoveMouse);
      document.addEventListener("mouseup", onDocUp);
    }
    if (pendingBandPress) document.addEventListener("keydown", onDocKeyDown, true);
  }

  function anchorSelectionAt(rangeOffset: number): void {
    selState.anchorOffset = rangeOffset;
    if (isFeatureDrivenSelectionActive()) {
      clearSelectionFromUserGesture();
      selState.anchorOffset = rangeOffset;
    }
    applySelection(rangeOffset, rangeOffset, { kind: "cursor" });
  }

  /**
   * A band press outside the base-selection band: no caret and no drag, only
   * the bar on a stationary release. It shares the threshold, the trailing
   * click suppression and the cancel rules of the selection gesture.
   */
  function beginBandPress(
    evt: PointerEvent | MouseEvent,
    mode: "pointer" | "mouse",
    select: () => void,
  ): void {
    pendingBandPress = { select, rangeOffset: Number.NaN, void: false };
    dragStartPoint = { clientX: evt.clientX, clientY: evt.clientY };
    dragActivated = false;
    armPassiveClearClickSuppression(selState);
    attachDocumentDragListeners(mode, true);
  }

  const onRowPointerDown = (e: PointerEvent): void => {
    lastPointerDownTs = e.timeStamp;
    beginSelection(e, "pointer");
  };

  const onRowMouseDown = (e: MouseEvent): void => {
    if (e.timeStamp - lastPointerDownTs < 40) return;
    beginSelection(e, "mouse");
  };
  let suppressSelectedBarClick = false;
  let dragStartedOnSelectedBar = false;
  const onSelectedBarClick = (event: MouseEvent): void => {
    if (!suppressSelectedBarClick) return;
    suppressSelectedBarClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  rowEl.addEventListener("pointerdown", onRowPointerDown);
  rowEl.addEventListener("mousedown", onRowMouseDown);
  rowEl.addEventListener("click", onSelectedBarClick, true);
  return disposeSelectionDrag;
}

/** Both strands use the same offsets; leave fresh spans free of dataset wrappers. */
function buildBaseStrip(
  row: LinearRow,
  bases: string,
  bottom: boolean,
  vHooks?: VirtualizationHooks,
  rowMarks?: HTMLElement[],
) {
  const stripEl = document.createElement("span");
  stripEl.className = bottom ? "molbio-seq-complement-bases" : "molbio-seq-bases";
  const selectionOverlayEl = document.createElement("span");
  selectionOverlayEl.className = "molbio-seq-lane-selection-overlay";
  selectionOverlayEl.hidden = true;
  stripEl.appendChild(selectionOverlayEl);
  appendRestrictionCutMarks(stripEl, row, bottom ? "bottom" : "top", vHooks?.restrictionCutIndex, rowMarks);
  const spans: HTMLElement[] = [];
  for (let col = 0; col < bases.length; col++) {
    const char = bases[col];
    const offset = String(row.rangeOffset + col);
    const span = document.createElement("span");
    span.className = bottom ? "molbio-seq-base-char molbio-seq-complement-char" : "molbio-seq-base-char";
    // Preserve the original attribute order on each strand.
    if (!bottom) span.setAttribute("data-range-offset", offset);
    span.setAttribute("data-base", char.toUpperCase());
    if (bottom) span.setAttribute("data-range-offset", offset);
    span.textContent = char;
    spans.push(span);
    stripEl.appendChild(span);
  }
  return { spans, stripEl, selectionOverlayEl };
}

function buildBasesLine(
  row: LinearRow,
  vHooks?: VirtualizationHooks,
  rowMarks?: HTMLElement[],
): SequenceLineBuildResult {
  const line = document.createElement("div");
  line.className = "molbio-seq-bases-line molbio-seq-hit-lane";
  const rowLabel = `Top strand ${row.startBase}..${row.endBase}: ${row.bases}`;
  setPassiveSequenceLabel(line, rowLabel);

  const posNum = document.createElement("span");
  posNum.className = "molbio-seq-pos-num";
  posNum.textContent = String(row.startBase).padStart(5);
  line.appendChild(posNum);

  const strip = buildBaseStrip(row, row.bases, false, vHooks, rowMarks);
  line.appendChild(strip.stripEl);

  const rightPos = document.createElement("span");
  rightPos.className = "molbio-seq-pos-num molbio-seq-pos-num-right";
  rightPos.textContent = String(row.endBase);
  line.appendChild(rightPos);

  return { line, ...strip };
}

// ────────────────────────────────────────────────────────────────────────────
// Complement strand line
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the complementary strand line below the top strand.
 * Each base is individually colored using the same [data-base] system.
 * Selection starts from either the top strand or the complement strand and maps
 * to the same underlying range offsets.
 */
function buildComplementLine(
  row: LinearRow,
  vHooks?: VirtualizationHooks,
  rowMarks?: HTMLElement[],
): SequenceLineBuildResult {
  const line = document.createElement("div");
  line.className = "molbio-seq-complement-line";
  const compSeq = complementSeq(row.bases);
  const rowLabel = `Complement strand ${row.startBase}..${row.endBase}: ${compSeq}`;
  setPassiveSequenceLabel(line, rowLabel);

  // Spacer mirrors the top-strand position gutter without repeating obvious
  // 3'/5' direction marks on every row.
  const dirLabel = document.createElement("span");
  dirLabel.className = "molbio-seq-complement-dir-left molbio-seq-complement-dir-spacer";
  dirLabel.setAttribute("aria-hidden", "true");
  line.appendChild(dirLabel);

  // Complement bases — one span per base.
  const strip = buildBaseStrip(row, compSeq, true, vHooks, rowMarks);
  line.appendChild(strip.stripEl);

  return { line, ...strip };
}

// ────────────────────────────────────────────────────────────────────────────
// Translation line
// ────────────────────────────────────────────────────────────────────────────

function buildTranslationLine(
  translationRow: string,
  _numCols: number,
  frameLabel?: string,
  rowRangeOffset?: number,
  cdsResidues?: Record<number, import("./linear-cds-translation").LinearCdsResidue>,
  layout?: LinearLayout,
  codonOffsetsByCol?: Record<number, number[]>,
  codonWrapByCol?: Record<number, number>,
): HTMLElement {
  const line = document.createElement("div");
  line.className = "molbio-seq-translation";
  const residues = Object.values(cdsResidues ?? {});
  const cdsNames = [...new Set(residues.map(r => r.featureName))];
  const frameText = cdsNames.length ? `${cdsNames.join(" / ")} CDS translation`
    : frameLabel === "CDS" ? "CDS translation"
    : frameLabel ? describeFrameTrackLabel(frameLabel) : "Translation";
  // Label the codons actually present, using absolute record coordinates.
  // Wrapped codons are split into ranges rather than claiming the whole record.
  const coveredOffsets = [...new Set(residues.flatMap(r => r.codonOffsets))].sort((a, b) => a - b);
  const absolute = (offset: number): number => rangeOffsetToAbsolutePosition(
    offset, layout?.rangeStart ?? 1, layout?.plasmid.length,
    layout != null && layout.rangeStart > layout.rangeEnd,
  );
  const ranges: Array<[number, number]> = [];
  for (const offset of coveredOffsets) {
    const bp = absolute(offset);
    const last = ranges[ranges.length - 1];
    if (last && bp === last[1] + 1) last[1] = bp;
    else ranges.push([bp, bp]);
  }
  const rowStart = rowRangeOffset == null ? null : rowRangeOffset + 1;
  const rowEnd = rowRangeOffset == null ? null : rowRangeOffset + translationRow.length;
  const rangeText = cdsNames.length
    ? ` ${ranges.map(([start, end]) => `${start}..${end}`).join(", ")}`
    : frameLabel === "CDS" || rowStart == null || rowEnd == null ? "" : ` ${rowStart}..${rowEnd}`;
  const lineLabel = `${frameText}${rangeText}: ${translationRow.trim()}`;
  setPassiveSequenceLabel(line, lineLabel);

  // Frame label or spacer matching the shared 6-column sequence prefix.
  if (frameLabel) {
    // The wrapper preserves the prefix column while the visible marker stays
    // quiet text. Do not pad the marker itself; CSS owns the row alignment.
    const wrap = document.createElement("span");
    wrap.className = "molbio-seq-prefix-spacer";
    const marker = document.createElement("span");
    marker.className = "molbio-seq-frame-label";
    const firstCds = Object.values(cdsResidues ?? {})[0];
    marker.textContent = firstCds ? String(firstCds.index) : displayFrameLabel(frameLabel);
    if (firstCds) {
      marker.title = `${firstCds.featureName} · amino acid ${firstCds.index} · frame ${displayFrameLabel(firstCds.frame)}`;
      marker.setAttribute("aria-label", marker.title);
      line.dataset.cds = firstCds.featureName;
    } else if (/^[SP][+-]\d$/.test(frameLabel)) {
      // "S+1" and "P+1" are too short to read alone: spell them out.
      marker.title = frameText;
      marker.setAttribute("role", "img");
      marker.setAttribute("aria-label", frameText);
    }
    wrap.appendChild(marker);
    line.appendChild(wrap);
  } else {
    const spacer = document.createElement("span");
    spacer.className = "molbio-seq-prefix-spacer";
    line.appendChild(spacer);
  }

  // The amino acid track — one span per CODON (3 base columns wide), so adjacent
  // AAs stay aligned to base columns without rendering three disconnected glyphs.
  //
  // Why one span per codon instead of one per BASE column?
  //   Codons have AAs only at the codon-start column and " " at the two
  //   trailing positions, so one 1ch span per char would give three
  //   disconnected 1ch cells per codon row with two transparent gaps.
  //   Emitting one 3ch span per codon (and SKIPPING the two trailing chars)
  //   preserves alignment while CSS decides whether the row is quiet text or an
  //   explicit selected translation preview.
  const aaContainer = document.createElement("span");
  aaContainer.className = "molbio-seq-aa";
  aaContainer.setAttribute("role", "group");
  aaContainer.setAttribute("aria-label", `${frameText} amino acid residues`);
  // mark the strand direction at the CONTAINER level so the
  // translation styling can read it via attr selectors. This single dataset
  // write is cheaper than per-char writes.
  const isReverseFrame = frameLabel != null && (frameLabel.startsWith("-") || frameLabel.startsWith("S-") || frameLabel.startsWith("P-"));
  aaContainer.dataset.aaDir = isReverseFrame ? "rev" : "fwd";

  let colIdx = 0;
  let hasFirstAa = false;
  while (colIdx < translationRow.length) {
    const ch = translationRow[colIdx];

    // Leading / orphan space columns (frame-shift padding at row start, or
    // gaps). Emit a 1ch invisible spacer so subsequent residues stay aligned
    // with their base columns.
    if (ch === " " || ch === "-") {
      const spacer = document.createElement("span");
      spacer.className = "molbio-seq-aa-spacer";
      spacer.dataset.aa = ch;
      // textContent " " preserves the 1ch width via white-space:pre on the parent.
      spacer.textContent = " ";
      aaContainer.appendChild(spacer);
      colIdx++;
      continue;
    }

    // AA character — emit one span spanning the full codon. If the
    // codon is truncated at the row boundary (fewer than 3 chars remaining),
    // shrink to the available width so we never overflow the row.
    const remaining = translationRow.length - colIdx;
    const cds = cdsResidues?.[colIdx];
    const contiguousSpan = cds
      ? cds.codonOffsets.filter((o, i, offsets) => o === offsets[0] + i && (cds.wrapStart === undefined || o < cds.wrapStart)).length
      : 3;
    const codonSpan = Math.min(contiguousSpan, remaining);
    const s = document.createElement("span");
    s.className = "molbio-seq-aa-char";
    s.setAttribute("role", "button");
    s.tabIndex = hasFirstAa ? -1 : 0;
    hasFirstAa = true;
    s.dataset.aa = ch;
    // Width is encoded as a data attribute so CSS can pick the right rule
    // ("3" = full codon pentagon; "1" / "2" = trailing fragment).
    s.dataset.aaSpan = String(codonSpan);
    // Every translation lane anchors a residue on its codon's leftmost top-strand base;
    // annotated CDSs, selection previews and pins pass explicit sorted codonOffsets
    // for reverse and origin-spanning codons.
    const explicitCodonOffsets = cds?.codonOffsets ?? codonOffsetsByCol?.[colIdx];
    const wrapStart = cds?.wrapStart ?? codonWrapByCol?.[colIdx];
    if (rowRangeOffset !== undefined) {
      s.dataset.rangeOffset = String(rowRangeOffset + colIdx);
      s.dataset.codonDir = isReverseFrame ? "rev" : "fwd";
      const anchor = rowRangeOffset + colIdx;
      const offsets = explicitCodonOffsets ?? [anchor, anchor + 1, anchor + 2];
      const decoded = decodeCodonSpan(offsets, layout?.totalBases ?? 0, wrapStart);
      const startOffset = decoded.start;
      const endOffset = decoded.wrapTail ? decoded.wrapTail.hi : decoded.end;
      const absolute = (offset: number): number => rangeOffsetToAbsolutePosition(
        offset, layout?.rangeStart ?? 1, layout?.plasmid.length,
        layout != null && layout.rangeStart > layout.rangeEnd,
      );
      const codonStart = absolute(startOffset);
      const codonEnd = absolute(endOffset);
      s.setAttribute(
        "aria-description",
        `${frameText}, residue ${ch}, codon bases ${codonStart} to ${codonEnd}. Press Enter to select this codon.`,
      );
    }
    if (wrapStart !== undefined) {
      s.dataset.codonWrap = String(wrapStart);
    }
    if (cds) {
      s.dataset.cds = cds.featureName;
      s.dataset.aaIndex = String(cds.index);
      s.dataset.codonOffsets = cds.codonOffsets.join(",");
      s.dataset.codonDir = cds.strand === -1 ? "rev" : "fwd";
      s.dataset.aaDir = s.dataset.codonDir;
      s.title = `${cds.featureName} · ${ch}${cds.index} · frame ${displayFrameLabel(cds.frame)}`;
      s.setAttribute("aria-description", `${s.title}. ${s.getAttribute("aria-description") ?? ""}`);
    } else {
      if (explicitCodonOffsets) {
        s.dataset.codonOffsets = explicitCodonOffsets.join(",");
      }
      s.dataset.aaDir = isReverseFrame ? "rev" : "fwd";
    }
    if (ch === "M") {
      s.classList.add("molbio-seq-aa-start");
      s.dataset.aaSemantic = "methionine";
    } else if (ch === "*") {
      s.classList.add("molbio-seq-aa-stop");
      s.dataset.aaSemantic = "stop-codon";
    }
    s.textContent = ch;
    aaContainer.appendChild(s);

    // Skip over the two trailing codon positions ("  ") so we don't double-render.
    colIdx += codonSpan;
  }
  line.appendChild(aaContainer);

  return line;
}

// ────────────────────────────────────────────────────────────────────────────
// ORF overlay box
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build and append an ORF overlay box to `container`.
 * The box is absolutely positioned over the translation track line
 * identified by `trackIdx` (0-based line index within the container).
 */
function buildOrfBox(
  orfSeg: OrfSegment,
  trackIdx: number,
  maxOffset: number,
  applySelection: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  container: HTMLElement,
  metrics: LinearRenderMetrics = resolveLinearRenderMetrics({}),
): void {
  const PREFIX_CHARS = SEQUENCE_BASE_PREFIX_CHARS;
  const cols = orfSeg.rowEndCol - orfSeg.rowStartCol + 1;

  const box = document.createElement("div");
  box.className =
    "molbio-seq-orf-box " +
    (orfSeg.strand === 1 ? "molbio-seq-orf-box--forward" : "molbio-seq-orf-box--reverse");

  // Vertical position: each translation line renders at 0.9em font-size × 1.4 line-height = 1.26em.
  const TRANSLATION_LINE_EM = Math.max(1, metrics.featureTrackHeightEm);
  const topEm = trackIdx * TRANSLATION_LINE_EM;

  box.style.cssText = [
    `left: ${(PREFIX_CHARS + orfSeg.rowStartCol) * CHAR_EM}ch`,
    `width: ${cols * CHAR_EM}ch`,
    `top: ${topEm}em`,
  ].join(";");

  const previewProtein = orfSeg.protein.length > 20
    ? orfSeg.protein.slice(0, 20) + "…"
    : orfSeg.protein;
  const orfSummary = `ORF: ${orfSeg.lengthAa} aa, frame ${displayFrameLabel(orfSeg.frameLabel)}, ${previewProtein}`;
  box.dataset.orfSummary = orfSummary;
  box.setAttribute("aria-label", orfSummary);

  container.appendChild(box);
}

// ────────────────────────────────────────────────────────────────────────────
// GC content rail
// ────────────────────────────────────────────────────────────────────────────

/** Builds the DOM-mode GC rail row (exported for unit tests). */
export function buildGcTrackLineForTest(
  gcTrack: number[],
  numCols: number,
  canvasMode = false,
): HTMLElement {
  return buildGcTrackLine(gcTrack, numCols, canvasMode);
}

/** Build a compact GC legend element (placed above the track, not inside it). */
function buildGcLegend(): HTMLElement {
  const legend = document.createElement("div");
  legend.className = "molbio-seq-gc-legend";

  const legendItems: { color: string; label: string }[] = [
    { color: "var(--molbio-gc-high, #6f7680)", label: ">60%" },
    { color: "var(--molbio-gc-mid, #a8afb8)", label: "40–60%" },
    { color: "var(--molbio-gc-low, #d7dbe0)", label: "<40%" },
  ];

  for (const item of legendItems) {
    const li = document.createElement("span");
    li.className = "molbio-seq-gc-legend-item";

    const swatch = document.createElement("span");
    swatch.className = "molbio-seq-gc-legend-swatch";
    swatch.style.backgroundColor = item.color;
    li.appendChild(swatch);

    const label = document.createElement("span");
    label.textContent = item.label;
    li.appendChild(label);

    legend.appendChild(li);
  }

  return legend;
}

/**
 * Build the GC content sliding-window rail.
 * Each base gets a neutral cell by GC fraction; the rail stays secondary.
 *
 * when `canvasMode` is true the GC cells are painted on the row canvas
 * rather than created as DOM spans.  A zero-height hidden placeholder div is
 * returned so the DOM structure expected by callers (insertion before GC track,
 * data-active-tracks CSS toggle) remains intact without the per-span DOM cost.
 */
function buildGcTrackLine(gcTrack: number[], numCols: number, canvasMode = false): HTMLElement {
  const line = document.createElement("div");
  line.className = "molbio-seq-gc-track";

  // Canvas mode: return hidden placeholder — canvas handles the visual band.
  // The element keeps the molbio-seq-gc-track class so the data-active-tracks
  // CSS rule can still show/hide it (here it acts as a zero-height spacer that
  // triggers the canvas repaint via buildOpts which checks data-active-tracks).
  if (canvasMode) {
    line.dataset.gcCanvasMode = "1";
    return line;
  }

  // Spacer mirrors the position prefix. The GC chip already names the track,
  // so rows stay calmer without repeating a "GC" label on every line.
  const spacer = document.createElement("span");
  spacer.className = "molbio-seq-prefix-spacer molbio-seq-gc-prefix-label";
  spacer.setAttribute("aria-hidden", "true");
  line.appendChild(spacer);

  // One colored cell per base.
  const track = document.createElement("span");
  track.className = "molbio-seq-gc-inner";

  for (let col = 0; col < numCols; col++) {
    const gcFrac = col < gcTrack.length ? gcTrack[col] : 0;
    const color = gcFracToColor(gcFrac);

    const cell = document.createElement("span");
    cell.className = "molbio-seq-gc-cell";
    // background-color is dynamic (per-cell, based on GC fraction).
    cell.style.backgroundColor = color;
    track.appendChild(cell);
  }

  line.appendChild(track);
  return line;
}

/** Map a GC fraction (0..1) to a CSS custom property reference with fallback. */
function gcFracToColor(frac: number): string {
  if (frac > 0.6) return "var(--molbio-gc-high, #6f7680)";
  if (frac >= 0.4) return "var(--molbio-gc-mid, #a8afb8)";
  return "var(--molbio-gc-low, #d7dbe0)";
}

// ────────────────────────────────────────────────────────────────────────────
// Mini-map overview
// ────────────────────────────────────────────────────────────────────────────

export interface MiniMapOptions {
  /** The scroll container element (used to compute the viewport rectangle). */
  scrollContainer: HTMLElement;
  /** Total sequence length in bases. */
  totalBases: number;
  /** Called when user clicks the mini-map; argument is 0-based offset. */
  onJump: (offset: number) => void;
  /**
   * Shared set of currently-visible row indices, maintained by the
   * IntersectionObserver in `renderLinearSequence`.  The mini-map reads this
   * to determine which bases are on-screen rather than using DOM pixel scroll
   * heights (which conflate layout pixels with sequence positions).
   */
  visibleRowIndices: Set<number>;
}

// Keep the imperative disposer alongside the DOM node so renderer teardown can
// release the mini-map resources even when the host removes the node without
// first dispatching the custom destroy event.  The WeakMap does not
// retain detached maps; each disposer is idempotent so both paths are safe.
const miniMapDisposers = new WeakMap<HTMLElement, () => void>();

function disposeMiniMapElement(element: HTMLElement): void {
  miniMapDisposers.get(element)?.();
}

/**
 * Build a mini-map overview strip showing the full sequence compressed
 * horizontally with feature boxes at proportional positions and a viewport
 * rectangle that reflects the scroll position.
 *
 * The mini-map is `position: sticky; top: 0` so it stays visible while
 * scrolling through the sequence rows.
 */
export function buildMiniMap(layout: LinearLayout, opts: MiniMapOptions): HTMLElement {
  const { scrollContainer, totalBases, onJump, visibleRowIndices } = opts;

  const minimap = document.createElement("div");
  minimap.className = "molbio-seq-minimap";
  minimap.setAttribute("tabindex", "0");
  minimap.setAttribute("role", "slider");
  minimap.setAttribute("aria-label", "Sequence overview position");
  minimap.setAttribute("aria-valuemin", "1");
  minimap.setAttribute("aria-valuemax", String(Math.max(1, totalBases)));
  minimap.setAttribute("aria-valuenow", "1");
  minimap.setAttribute("aria-valuetext", totalBases > 0 ? `Position 1 of ${totalBases}` : "No sequence positions");

  const canvas = document.createElement("canvas");
  canvas.className = "molbio-seq-minimap-canvas";
  // Height set via CSS; width is set dynamically after layout.
  minimap.appendChild(canvas);

  // Viewport indicator overlay (absolutely positioned div inside the minimap).
  const viewport = document.createElement("div");
  viewport.className = "molbio-seq-minimap-viewport";
  minimap.appendChild(viewport);

  // selection-position marker. Shows WHERE the active sequence selection
  // sits on the full-sequence overview, even when it is scrolled out of the
  // virtualized viewport (a map→sequence feature select is passive — it never
  // auto-scrolls — so without this an off-screen selection gives no sequence-
  // pane feedback at all). CSS-positioned like the viewport rect (no canvas
  // color-baking → mono-safe). Hidden until a selection arrives via the
  // `molbio-minimap-selection` event. `currentSelection` is in rangeSeq-offset
  // space [lo,hi] (same basis as the viewport rect's rangeOffset positions).
  const selectionMarker = document.createElement("div");
  selectionMarker.className = "molbio-seq-minimap-selection";
  selectionMarker.hide();
  minimap.appendChild(selectionMarker);
  let currentSelection: { lo: number; hi: number } | null = null;
  let miniMapDisposed = false;

  function clampOffset(offset: number): number {
    if (totalBases <= 0) return 0;
    return Math.max(0, Math.min(totalBases - 1, Math.round(offset)));
  }

  function updateValueAttributes(offset: number): void {
    const clamped = clampOffset(offset);
    const bp = clamped + 1;
    minimap.setAttribute("aria-valuenow", String(bp));
    minimap.setAttribute("aria-valuetext", totalBases > 0 ? `Position ${bp} of ${totalBases}` : "No sequence positions");
  }

  function visibleCenterOffset(): number {
    if (visibleRowIndices.size === 0 || totalBases <= 0) return Math.floor(totalBases / 2);
    let minIdx = Infinity, maxIdx = -1;
    for (const idx of visibleRowIndices) {
      if (idx < minIdx) minIdx = idx;
      if (idx > maxIdx) maxIdx = idx;
    }
    const firstRow = layout.rows[minIdx];
    const lastRow = layout.rows[maxIdx];
    if (!firstRow || !lastRow) return Math.floor(totalBases / 2);
    return clampOffset((firstRow.rangeOffset + lastRow.rangeOffset + lastRow.bases.length) / 2);
  }

  function jumpToOffset(offset: number): void {
    const clamped = clampOffset(offset);
    updateValueAttributes(clamped);
    onJump(clamped);
  }

  minimap.addEventListener("keydown", (ev) => {
    const smallStep = Math.max(1, Math.round(totalBases / 100));
    const largeStep = Math.max(1, Math.round(totalBases / 10));
    const current = visibleCenterOffset();
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      jumpToOffset(current - smallStep);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      jumpToOffset(current + smallStep);
    } else if (ev.key === "PageUp") {
      ev.preventDefault();
      jumpToOffset(current - largeStep);
    } else if (ev.key === "PageDown") {
      ev.preventDefault();
      jumpToOffset(current + largeStep);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      jumpToOffset(0);
    } else if (ev.key === "End") {
      ev.preventDefault();
      jumpToOffset(Math.max(0, totalBases - 1));
    } else if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      jumpToOffset(current);
    }
  });

  // Minimap width shadow: the selection-flush hot path
  // (flushSelectionPaint -> molbio-minimap-selection, on every drag frame)
  // reads the width cached by ResizeObserver instead of forcing a synchronous
  // layout with clientWidth. Only the no-ResizeObserver fallback (tests)
  // reads clientWidth live.
  let minimapWidthKnown: number | null = null;
  let minimapHeightKnown: number | null = null;

  function updateSelectionMarker(canvasW?: number): void {
    if (miniMapDisposed) return;
    // No selection (the common mount/clear path via the null
    // molbio-minimap-selection event): hide before any clientWidth read, which
    // would otherwise force a synchronous layout on every selection flush.
    if (!currentSelection || totalBases <= 0) {
      selectionMarker.hide();
      return;
    }
    const w = canvasW ?? minimapWidthKnown
      ?? (typeof ResizeObserver === "undefined" ? minimap.clientWidth : NaN);
    if (!Number.isFinite(w) || w <= 0) {
      // Known-zero width (the minimap has no size) hides. Unknown width (NaN: the observer has not fired yet)
      // leaves the marker as is — it starts hidden — and the observer
      // callback below places it once the width is known.
      if (Number.isFinite(w)) selectionMarker.hide();
      return;
    }
    const lo = Math.max(0, Math.min(currentSelection.lo, currentSelection.hi));
    const hi = Math.min(totalBases - 1, Math.max(currentSelection.lo, currentSelection.hi));
    const left = Math.round((lo / totalBases) * w);
    const right = Math.round(((hi + 1) / totalBases) * w);
    const mw = Math.max(3, right - left); // keep a single-base selection visible
    selectionMarker.style.left = `${left}px`;
    selectionMarker.style.width = `${mw}px`;
    selectionMarker.show();
  }

  // Selection changes are pushed from the renderer's selection-paint flush.
  minimap.addEventListener("molbio-minimap-selection", ((ev: Event) => {
    const detail = (ev as CustomEvent<{ lo: number; hi: number } | null>).detail;
    currentSelection = detail && detail.lo >= 0 ? detail : null;
    updateSelectionMarker();
  }) as EventListener);

  // Draw the mini-map onto the canvas. Returns true when canvas + overlays were updated.
  function drawMinimap(): boolean {
    if (miniMapDisposed) return false;
    // Consume the observer-fed width shadow instead of forcing a synchronous
    // layout with a live clientWidth read. Only the no-ResizeObserver fallback
    // reads clientWidth live.
    const w = minimapWidthKnown
      ?? (typeof ResizeObserver === "undefined" ? minimap.clientWidth : 0);
    const h = minimapHeightKnown
      ?? (typeof ResizeObserver === "undefined" ? minimap.clientHeight : 0);
    if (w <= 0 || h <= 0 || totalBases <= 0) return false;

    // Scale canvas backing store for Retina/HiDPI displays.
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.scale(dpr, dpr);

    // Clear.
    ctx.clearRect(0, 0, w, h);

    // Background.
    const style = getComputedStyle(minimap);
    ctx.fillStyle = style.getPropertyValue("--background-primary").trim() || "#fff";

    // Baseline.
    const midY = Math.round(h * 0.5);
    ctx.strokeStyle = style.getPropertyValue("--background-modifier-border").trim() || "#ccc";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Feature boxes: each feature in its own colour (one colour per feature in every view), solid. They are a
    // few pixels tall and carry no name, so the bars' light wash would leave them too pale to find.
    const featureH = Math.max(4, Math.floor(h * 0.3));
    const featureY = midY - Math.floor(featureH / 2);
    const isMono = document.body?.classList.contains("molbio-theme-mono") ?? false;
    const isDark = document.body?.classList.contains("theme-dark") ?? false;
    layout.plasmid.features.forEach((feature, yamlIndex) => {
      if (!layout.plasmid.sequence) return;
      const intervals = minimapFeatureOffsetIntervals(feature, layout);
      if (intervals.length === 0) return;

      const typeFill = style.getPropertyValue(colorVarForType(feature.type)).trim();
      const fill = isMono
        ? typeFill
        : feature.color
          || ownColorAsStrongAsType(style.getPropertyValue(colorVarForFeature(yamlIndex)).trim(), typeFill, isDark);
      ctx.fillStyle = fill || style.getPropertyValue("--text-muted").trim() || "#888";
      for (const [lo, hi] of intervals) {
        const x1 = Math.round((lo / totalBases) * w);
        const x2 = Math.round(((hi + 1) / totalBases) * w);
        const fw = Math.max(1, x2 - x1);
        ctx.fillRect(x1, featureY, fw, featureH);
      }
    });

    // Update viewport rectangle + selection marker (both are fraction-based
    // overlays that must reposition when the canvas width changes on resize).
    updateViewportRect(w);
    updateSelectionMarker(w);
    return true;
  }

  function updateViewportRect(canvasW?: number): void {
    if (miniMapDisposed) return;
    const w = canvasW ?? minimapWidthKnown
      ?? (typeof ResizeObserver === "undefined" ? minimap.clientWidth : 0);
    if (w <= 0 || totalBases <= 0) return;

    if (visibleRowIndices.size === 0) {
      // No tracked rows yet — hide the rect rather than show a stale position.
      viewport.style.removeProperty("left");
      viewport.style.removeProperty("width");
      viewport.classList.toggle("is-collapsed", true);
      return;
    }

    let minIdx = Infinity, maxIdx = -1;
    for (const idx of visibleRowIndices) {
      if (idx < minIdx) minIdx = idx;
      if (idx > maxIdx) maxIdx = idx;
    }

    const firstRow = layout.rows[minIdx];
    const lastRow = layout.rows[maxIdx];
    if (!firstRow || !lastRow) return;

    const leftFrac = firstRow.rangeOffset / totalBases;
    const rightFrac = (lastRow.rangeOffset + lastRow.bases.length) / totalBases;
    const left = Math.round(leftFrac * w);
    const right = Math.round(rightFrac * w);
    const vw = Math.max(4, right - left);

    viewport.classList.toggle("is-collapsed", false);
    viewport.style.left = `${left}px`;
    viewport.style.width = `${vw}px`;
    updateValueAttributes((firstRow.rangeOffset + lastRow.rangeOffset + lastRow.bases.length) / 2);
  }

  // Click to jump.
  minimap.addEventListener("click", (e) => {
    const rect = minimap.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    const offset = Math.round(frac * Math.max(0, totalBases - 1));
    jumpToOffset(offset);
  });

  // Scroll listener (rAF-debounced).
  let rafId = 0;
  const onScroll = () => {
    if (miniMapDisposed) return;
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (miniMapDisposed) return;
      updateViewportRect();
    });
  };
  scrollContainer.addEventListener("scroll", onScroll, { passive: true });

  // First draw via the ResizeObserver's initial notification: it runs after
  // layout, so the clientWidth/clientHeight reads in drawMinimap are free. An
  // eager rAF draw would run before style/layout and force a synchronous
  // layout of the freshly materialized rows, then draw a second time when the
  // observer fires. Keep the rAF draw only where ResizeObserver is
  // unavailable (test environments).
  let ro: ResizeObserver | undefined;
  let resizeRaf = 0;
  let hasCompletedInitialResize = false;
  let pendingResizeDraw = false;
  let resizeWorkspaceEl: HTMLElement | null = null;
  const flushMinimapResize = (): void => {
    if (miniMapDisposed) return;
    hasCompletedInitialResize = true;
    if (!drawMinimap()) updateSelectionMarker();
  };
  const onWorkspacePaneResizeEnd = (): void => {
    if (miniMapDisposed || !pendingResizeDraw) return;
    pendingResizeDraw = false;
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    flushMinimapResize();
  };
  const attachWorkspaceResizeEnd = (workspace: HTMLElement): void => {
    if (resizeWorkspaceEl === workspace) return;
    if (resizeWorkspaceEl) {
      resizeWorkspaceEl.removeEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
    }
    resizeWorkspaceEl = workspace;
    workspace.addEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
  };
  if (typeof ResizeObserver === "undefined") {
    // Fallback: draw after first paint so dimensions are known.
    requestAnimationFrame(() => {
      if (miniMapDisposed) return;
      drawMinimap();
    });
  } else {
    // Redraw on container resize while skipping hidden minimaps, subpixel noise,
    // and intermediate pane-drag frames.
    ro = new ResizeObserver((entries) => {
      if (miniMapDisposed) return;
      const seqHost = minimap.closest<HTMLElement>(".molbio-seq-container");
      const activeTracks = seqHost?.getAttribute("data-active-tracks");
      if (activeTracks !== null && activeTracks !== undefined && !activeTracks.split(/\s+/).includes("minimap")) {
        return;
      }
      const rect = entries?.[0]?.contentRect;
      const rawW = rect && Number.isFinite(rect.width) ? rect.width : minimap.clientWidth;
      const rawH = rect && Number.isFinite(rect.height) ? rect.height : minimap.clientHeight;
      const nextW = Math.round(rawW);
      const nextH = Math.round(rawH);
      if (minimapWidthKnown === nextW && minimapHeightKnown === nextH) return;
      minimapWidthKnown = nextW;
      minimapHeightKnown = nextH;

      const workspace = minimap.closest<HTMLElement>(".molbio-molecular-workbench-workspace");
      if (workspace?.classList.contains("is-resizing")) {
        pendingResizeDraw = true;
        attachWorkspaceResizeEnd(workspace);
        return;
      }
      pendingResizeDraw = false;

      if (!hasCompletedInitialResize || nextH <= 0) {
        if (resizeRaf) {
          cancelAnimationFrame(resizeRaf);
          resizeRaf = 0;
        }
        flushMinimapResize();
        return;
      }
      if (!resizeRaf) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          flushMinimapResize();
        });
      }
    });
    ro.observe(minimap);
  }

  // The canvas bakes its resolved theme colors, so a theme switch while the
  // minimap is mounted would otherwise leave stale (e.g. chromatic) feature
  // boxes under monotone. Repaint when the theme class set on <body> toggles. rAF-coalesced so a burst of class mutations
  // (Obsidian flips several at once) triggers at most one redraw per frame.
  let themeRaf = 0;
  const themeObserver = new MutationObserver((records) => {
    if (!records.some((record) => record.target === document.body)) return;
    if (miniMapDisposed) return;
    if (themeRaf) return;
    themeRaf = requestAnimationFrame(() => {
      themeRaf = 0;
      if (miniMapDisposed) return;
      drawMinimap();
    });
  });
  if (typeof document !== "undefined" && document.body) {
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  // Cleanup: disconnect when minimap leaves the DOM.  This remains exposed via
  // the custom event for existing callers, while renderLinearSequence also
  // invokes the same disposer directly during renderer teardown.
  const disposeMiniMap = (): void => {
    if (miniMapDisposed) return;
    miniMapDisposed = true;
    scrollContainer.removeEventListener("scroll", onScroll);
    ro?.disconnect();
    themeObserver.disconnect();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = 0;
    }
    if (resizeWorkspaceEl) {
      resizeWorkspaceEl.removeEventListener("molbio:pane-resize-end", onWorkspacePaneResizeEnd);
      resizeWorkspaceEl = null;
    }
    if (themeRaf) {
      cancelAnimationFrame(themeRaf);
      themeRaf = 0;
    }
  };
  miniMapDisposers.set(minimap, disposeMiniMap);
  minimap.addEventListener("molbio-minimap-destroy", disposeMiniMap);

  return minimap;
}

// ────────────────────────────────────────────────────────────────────────────
// Selection info bar
// ────────────────────────────────────────────────────────────────────────────

/**
 * The stable DOM skeleton for the info bar.  All child nodes are created once
 * and stored here so `updateInfoBar` can mutate them in-place without ever
 * adding or removing children.  Keeping a fixed DOM structure means the bar
 * height never changes between the "Selecting …" drag phase and the committed
 * "N bp selected" phase, preventing layout shifts.
 *
 * A single-row layout with an overflow popover. Primary buttons are always rendered; unavailable buttons
 * get `is-disabled` + `aria-disabled` instead of `hidden`, so the row height
 * never changes. Secondary actions live in a `⋯ More` popover that opens on
 * click and closes on outside-click or Escape.
 */
interface SequenceActionBarNodes {
  bar: HTMLElement;
  titleEl: HTMLSpanElement;
  metaEl: HTMLSpanElement;
  primaryRow: HTMLDivElement;
  /** Alias for primaryRow kept for caller compatibility. */
  secondaryRow: HTMLDivElement;
  searchBtn: HTMLButtonElement;
  jumpBtn: HTMLButtonElement;
  copyBtn: HTMLButtonElement;
  copyRcBtn: HTMLButtonElement;
  fastaBtn: HTMLButtonElement;
  rcNoteBtn: HTMLButtonElement;
  reverseComplementBtn: HTMLButtonElement;
  translateBtn: HTMLButtonElement;
  reverseTranslateBtn: HTMLButtonElement;
  bookmarkBtn: HTMLButtonElement;
  featureBtn: HTMLButtonElement;
  primerBtn: HTMLButtonElement;
  designPrimersBtn: HTMLButtonElement;
  pcrBtn: HTMLButtonElement;
  /** More-menu copies of Copy RC and Design primers, shown only when a narrow pane folds those two away. */
  copyRcMenuBtn: HTMLButtonElement;
  designPrimersMenuBtn: HTMLButtonElement;
  /** More-menu copy of Delete, shown only when a narrower pane folds Delete away too. */
  deleteMenuBtn: HTMLButtonElement;
  /** More-menu copy of PCR, shown only when the narrowest pane folds PCR away as well. */
  pcrMenuBtn: HTMLButtonElement;
  replaceBtn: HTMLButtonElement;
  insertBeforeBtn: HTMLButtonElement;
  insertAfterBtn: HTMLButtonElement;
  deleteBtn: HTMLButtonElement;
  blastBtn: HTMLButtonElement;
  /** More-menu "Align to…": opens Pairwise alignment on this record and selection. */
  alignBtn: HTMLButtonElement;
  moreBtn: HTMLButtonElement;
  overflowPopover: HTMLDivElement;
  /** Close the overflow disclosure and release its transient listeners. */
  closeOverflowPopover: (restoreFocus?: boolean) => void;
  /** Tear down the disclosure lifecycle before the renderer's DOM is replaced. */
  disposeOverflowPopover: () => void;
  scheduleRowOverflowFit: () => void;
  editSheet: HTMLDivElement;
  editTitle: HTMLSpanElement;
  editSelection: HTMLSpanElement;
  editInputWrap: HTMLDivElement;
  editInput: HTMLTextAreaElement;
  editError: HTMLDivElement;
  editPreview: HTMLDivElement;
  editApplyBtn: HTMLButtonElement;
  editCancelBtn: HTMLButtonElement;
  translationSheet: HTMLDivElement;
  translationTitle: HTMLSpanElement;
  translationMeta: HTMLSpanElement;
  translationBody: HTMLPreElement;
  translationDetailsBtn: HTMLButtonElement;
  translationCopyBtn: HTMLButtonElement;
  translationCloseBtn: HTMLButtonElement;
  /** Pin/keep the current selection translation on the sequence after closing. */
  translationPinBtn: HTMLButtonElement;
  /** Clear all pinned selection translations on this sequence. */
  translationClearPinsBtn: HTMLButtonElement;
  /** Names the pin limit in text while the note holds the most pins it keeps. */
  translationPinLimit: HTMLSpanElement;
  /** Wrapper and select controlling the host's whole-sequence translation track. */
  translationTrackWrap: HTMLDivElement;
  translationTrackSelect: HTMLSelectElement;
  /** Reading-frame chips (+1..+3, -1..-3) in the live translation sheet. */
  translationFrameChips: HTMLButtonElement[];
  copyFallback: HTMLDivElement;
  copyFallbackCloseBtn: HTMLButtonElement;
  /** Show text the clipboard refused, selected for a manual copy. */
  showCopyFallback: (text: string, opener: HTMLElement) => void;
  hideCopyFallback: () => void;
}

interface PopoverRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface PopoverClipState {
  rect: PopoverRect;
  /** Ancestors whose scroll/resize can move or clip the disclosure. */
  ancestors: HTMLElement[];
}

function rectEdges(rect: DOMRect | DOMRectReadOnly): PopoverRect {
  const left = Number.isFinite(rect.left) ? rect.left : 0;
  const top = Number.isFinite(rect.top) ? rect.top : 0;
  const width = Number.isFinite(rect.width) ? Math.max(0, rect.width) : 0;
  const height = Number.isFinite(rect.height) ? Math.max(0, rect.height) : 0;
  const right = Number.isFinite(rect.right) ? rect.right : left + width;
  const bottom = Number.isFinite(rect.bottom) ? rect.bottom : top + height;
  return {
    left,
    top,
    right: Math.max(left, right),
    bottom: Math.max(top, bottom),
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function clippingOverflowValue(value: string | undefined): boolean {
  if (!value) return false;
  return value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .some((token) => /^(?:auto|overlay|scroll|hidden|clip)$/.test(token));
}

function viewportPopoverRect(ownerDocument: Document): PopoverRect {
  const ownerWindow = ownerDocument.defaultView ?? window;
  const visualViewport = ownerWindow.visualViewport;
  const widthCandidates = [
    visualViewport?.width,
    ownerWindow.innerWidth,
    ownerDocument.documentElement?.clientWidth,
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  const heightCandidates = [
    visualViewport?.height,
    ownerWindow.innerHeight,
    ownerDocument.documentElement?.clientHeight,
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  const left = Number.isFinite(visualViewport?.offsetLeft) ? visualViewport!.offsetLeft : 0;
  const top = Number.isFinite(visualViewport?.offsetTop) ? visualViewport!.offsetTop : 0;
  const width = widthCandidates[0] ?? 0;
  const height = heightCandidates[0] ?? 0;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

/**
 * Return the visible rectangle for an absolutely positioned disclosure.
 * Each clipping ancestor contributes only on the axis it clips; this matters
 * for Workbench panes that scroll vertically while allowing horizontal bleed.
 */
export function computePopoverClipState(element: HTMLElement): PopoverClipState {
  const clip = viewportPopoverRect(element.ownerDocument);
  const ownerWindow = element.ownerDocument.defaultView ?? window;
  const rect: PopoverRect = { ...clip };
  const ancestors: HTMLElement[] = [];
  let ancestor = element.parentElement;
  while (ancestor) {
    const style = ownerWindow.getComputedStyle(ancestor);
    const overflow = style.overflow;
    const clipsX = clippingOverflowValue(style.overflowX) || clippingOverflowValue(overflow);
    const clipsY = clippingOverflowValue(style.overflowY) || clippingOverflowValue(overflow);
    const containedPaint = /(?:paint|strict|content)/.test(style.contain ?? "");
    const clippedPath = style.clipPath && style.clipPath !== "none";
    if (clipsX || clipsY || containedPaint || clippedPath) {
      const ancestorRect = rectEdges(ancestor.getBoundingClientRect());
      ancestors.push(ancestor);
      if (clipsX || containedPaint || clippedPath) {
        rect.left = Math.max(rect.left, ancestorRect.left);
        rect.right = Math.min(rect.right, ancestorRect.right);
      }
      if (clipsY || containedPaint || clippedPath) {
        rect.top = Math.max(rect.top, ancestorRect.top);
        rect.bottom = Math.min(rect.bottom, ancestorRect.bottom);
      }
    }
    ancestor = ancestor.parentElement;
  }
  rect.width = Math.max(0, rect.right - rect.left);
  rect.height = Math.max(0, rect.bottom - rect.top);
  return { rect, ancestors };
}

function buildSequenceActionBar(): SequenceActionBarNodes {
  const bar = document.createElement("div");
  bar.className = "molbio-seq-info-bar molbio-seq-action-bar molbio-action-bar";

  const summary = document.createElement("div");
  summary.className = "molbio-seq-action-summary";
  const titleEl = document.createElement("span");
  titleEl.className = "molbio-seq-action-title";
  const metaEl = document.createElement("span");
  metaEl.className = "molbio-seq-action-meta";
  summary.appendChild(titleEl);
  summary.appendChild(metaEl);
  bar.appendChild(summary);

  // Single stable row — height is fixed regardless of selection size.
  const primaryRow = document.createElement("div");
  primaryRow.className = "molbio-action-buttons molbio-seq-action-row";
  bar.appendChild(primaryRow);

  // secondaryRow alias kept for callers that reference it. It points at
  // primaryRow so the hidden-check logic in updateActionBar never hides the
  // row entirely.
  const secondaryRow = primaryRow;

  const makeBtn = (
    parent: HTMLElement,
    actionId: SequenceSelectionActionId,
    extraClass = "",
  ): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `molbio-action-btn molbio-seq-action-btn${extraClass ? " " + extraClass : ""}`;
    btn.dataset.molbioAction = actionId;
    btn.textContent = getSequenceSelectionDescriptor(actionId)?.label ?? actionId;
    parent.appendChild(btn);
    return btn;
  };

  // Search and Jump controls remain hidden in the selection bar.
  const searchBtn = makeBtn(primaryRow, "sequence-search");
  const jumpBtn = makeBtn(primaryRow, "sequence-jump");
  searchBtn.hidden = true;
  jumpBtn.hidden = true;

  // ── Primary (always-visible) buttons ──────────────────────────────────────
  const copyBtn = makeBtn(primaryRow, "copy-selection", "molbio-action-btn-primary");
  const featureBtn = makeBtn(primaryRow, "create-feature-from-selection");
  // Translate always stays in the row (it matters more than
  // the cloning starts). Copy RC and Design primers fold into More when the
  // pane is too narrow for the whole row (a container query in styles.css).
  const translateBtn = makeBtn(primaryRow, "translate-selection");
  const copyRcBtn = makeBtn(primaryRow, "copy-selection-rc", "molbio-seq-action-btn--foldable");
  const designPrimersBtn = makeBtn(primaryRow, "design-primers-from-selection", "molbio-seq-action-btn--foldable");
  const pcrBtn = makeBtn(primaryRow, "pcr-from-selection", "molbio-seq-action-btn--fold-tight");

  // ── Overflow popover ───────────────────────────────────────────────────────
  // The popover is appended to the bar and positioned absolutely so it doesn't
  // participate in normal flow (no layout shift).
  const overflowPopover = document.createElement("div");
  overflowPopover.className = "molbio-seq-overflow-popover";
  overflowPopover.id = `molbio-seq-overflow-${Math.random().toString(36).slice(2)}`;
  overflowPopover.hidden = true;
  overflowPopover.setAttribute("role", "menu");
  overflowPopover.setAttribute("aria-label", "More sequence actions");

  const makePop = (
    actionId: SequenceSelectionActionId,
    extraClass = "",
  ): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `molbio-action-btn molbio-seq-action-btn molbio-seq-overflow-item${extraClass ? " " + extraClass : ""}`;
    btn.setAttribute("role", "menuitem");
    btn.tabIndex = -1;
    btn.dataset.molbioAction = actionId;
    btn.textContent = getSequenceSelectionDescriptor(actionId)?.label ?? actionId;
    overflowPopover.appendChild(btn);
    return btn;
  };

  const copyRcMenuBtn = makePop("copy-selection-rc", "molbio-seq-overflow-item--folded");
  const designPrimersMenuBtn = makePop("design-primers-from-selection", "molbio-seq-overflow-item--folded");
  const pcrMenuBtn = makePop("pcr-from-selection", "molbio-seq-overflow-item--folded-tight");
  const bookmarkBtn = makePop("bookmark-selection");
  const fastaBtn = makePop("copy-selection-fasta");
  const rcNoteBtn = makePop("create-rc-note-from-selection");
  const reverseComplementBtn = makePop("reverse-complement-selection");
  const reverseTranslateBtn = makePop("reverse-translate-selection");
  const primerBtn = makePop("create-primer-from-selection");
  const replaceBtn = makePop("replace-selection");
  const insertBeforeBtn = makePop("insert-before-selection");
  const insertAfterBtn = makePop("insert-after-selection");
  const blastBtn = makePop("blast-selection");
  const alignBtn = makePop("align-selection");
  const deleteMenuBtn = makePop(
    "delete-selection",
    "molbio-seq-overflow-item--folded-narrow molbio-action-btn-danger",
  );

  // The ⋯ More button that opens the popover.
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "molbio-action-btn molbio-seq-action-btn molbio-seq-more-btn";
  moreBtn.textContent = "⋯ More";
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-controls", overflowPopover.id);
  moreBtn.setAttribute("aria-expanded", "false");
  primaryRow.appendChild(moreBtn);

  // The one destructive action sits apart, after More and a divider, so a
  // reach for Copy or Translate never lands on Delete. A pane narrower still
  // folds it into the end of More, so the row keeps one line.
  const deleteBtn = makeBtn(
    primaryRow,
    "delete-selection",
    "molbio-action-btn-danger molbio-seq-action-btn--destructive molbio-seq-action-btn--fold-narrow",
  );

  // Wrap popover in a position-container so it floats outside the row flow.
  const overflowAnchor = document.createElement("div");
  overflowAnchor.className = "molbio-seq-overflow-anchor";
  overflowAnchor.appendChild(overflowPopover);
  bar.appendChild(overflowAnchor);

  const OVERFLOW_EDGE_PX = 8;
  const OVERFLOW_GAP_PX = 4;
  const OVERFLOW_MIN_CLIP_PX = 2;
  let outsideOverflowPointerDown: ((ev: Event) => void) | null = null;
  let overflowEscapeKey: ((ev: KeyboardEvent) => void) | null = null;
  let overflowGeometryRaf = 0;
  let overflowGeometryResizeObserver: ResizeObserver | null = null;
  let overflowGeometryScrollAncestors: HTMLElement[] = [];
  let overflowGeometryOpen = false;
  // Idempotence guard for closeOverflowPopover. A scrollTop WRITE forces a
  // full synchronous layout of the dirty sequence pane, so redundant closes
  // (every action-bar update with a disabled More button, every selection
  // clear) must not reach resetOverflowGeometryStyles(true) while hidden.
  // The constructed DOM already equals the closed state (hidden, tabIndex -1,
  // aria-expanded false), so skipping a redundant close changes nothing
  // observable. Set false on open, true after a full close.
  let overflowPopoverClosed = true;
  let overflowDocument = bar.ownerDocument;
  let overflowWindow = overflowDocument.defaultView ?? window;
  let overflowGeometryGlobalListenersAttached = false;
  let overflowDisposed = false;
  let overflowObserver: MutationObserver | null = null;
  // A folded or hidden copy is not a menu stop.
  const enabledOverflowItems = (): HTMLButtonElement[] => Array.from(
    overflowPopover.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled):not([hidden])'),
  ).filter((item) => !item.matches(".molbio-seq-overflow-item--folded, .molbio-seq-overflow-item--folded-narrow, .molbio-seq-overflow-item--folded-tight")
    || item.getClientRects().length > 0);
  const focusOverflowItem = (index: number): void => {
    const items = enabledOverflowItems();
    if (items.length === 0) return;
    const normalized = ((index % items.length) + items.length) % items.length;
    items.forEach((item, itemIndex) => {
      item.tabIndex = itemIndex === normalized ? 0 : -1;
    });
    items[normalized]?.focus();
  };
  const isOverflowClusterTarget = (target: EventTarget | null): boolean =>
    !!target && typeof (target as Node).nodeType === "number"
      && (moreBtn.contains(target as Node) || overflowAnchor.contains(target as Node));

  // The bar may live in a popout window; the frame functions come from that
  // window when it has them and from the global scope otherwise.
  const requestOverflowFrame = (callback: FrameRequestCallback): number =>
    overflowWindow !== window && typeof overflowWindow.requestAnimationFrame === "function"
      ? overflowWindow.requestAnimationFrame(callback)
      : requestAnimationFrame(callback);
  const cancelOverflowFrame = (handle: number): void => {
    if (overflowWindow !== window && typeof overflowWindow.cancelAnimationFrame === "function") {
      overflowWindow.cancelAnimationFrame(handle);
    } else {
      cancelAnimationFrame(handle);
    }
  };
  const cancelOverflowGeometryFrame = (): void => {
    if (overflowGeometryRaf !== 0) {
      cancelOverflowFrame(overflowGeometryRaf);
      overflowGeometryRaf = 0;
    }
  };
  const removeOverflowGeometryListeners = (): void => {
    cancelOverflowGeometryFrame();
    for (const ancestor of overflowGeometryScrollAncestors) {
      ancestor.removeEventListener("scroll", onOverflowGeometryScroll, true);
    }
    overflowGeometryScrollAncestors = [];
    if (overflowGeometryGlobalListenersAttached) {
      overflowWindow.removeEventListener("scroll", onOverflowGeometryScroll, true);
      overflowWindow.removeEventListener("resize", scheduleOverflowGeometry);
      overflowWindow.visualViewport?.removeEventListener("scroll", onOverflowGeometryScroll);
      overflowWindow.visualViewport?.removeEventListener("resize", scheduleOverflowGeometry);
      overflowGeometryGlobalListenersAttached = false;
    }
    overflowGeometryResizeObserver?.disconnect();
    overflowGeometryResizeObserver = null;
  };
  const syncOverflowGeometryListeners = (ancestors: HTMLElement[]): void => {
    const nextAncestors = Array.from(new Set(ancestors));
    for (const ancestor of overflowGeometryScrollAncestors) {
      if (!nextAncestors.includes(ancestor)) {
        ancestor.removeEventListener("scroll", onOverflowGeometryScroll, true);
        try {
          overflowGeometryResizeObserver?.unobserve(ancestor);
        } catch {
          // The observer may already have been disconnected during pane teardown.
        }
      }
    }
    for (const ancestor of nextAncestors) {
      if (!overflowGeometryScrollAncestors.includes(ancestor)) {
        ancestor.addEventListener("scroll", onOverflowGeometryScroll, { capture: true, passive: true });
      }
    }
    overflowGeometryScrollAncestors = nextAncestors;
    const GeometryObserver = overflowWindow.ResizeObserver ?? globalThis.ResizeObserver;
    if (!overflowGeometryResizeObserver && GeometryObserver) {
      try {
        overflowGeometryResizeObserver = new GeometryObserver(() => scheduleOverflowGeometry());
        overflowGeometryResizeObserver.observe(bar);
        overflowGeometryResizeObserver.observe(moreBtn);
        overflowGeometryResizeObserver.observe(overflowAnchor);
      } catch {
        overflowGeometryResizeObserver?.disconnect();
        overflowGeometryResizeObserver = null;
      }
    }
    if (overflowGeometryResizeObserver) {
      for (const ancestor of nextAncestors) {
        try {
          overflowGeometryResizeObserver.observe(ancestor);
        } catch {
          // Detached ancestors can race a pane teardown; the next open retries.
        }
      }
    }
    if (!overflowGeometryGlobalListenersAttached) {
      overflowWindow.addEventListener("scroll", onOverflowGeometryScroll, { capture: true, passive: true });
      overflowWindow.addEventListener("resize", scheduleOverflowGeometry);
      overflowWindow.visualViewport?.addEventListener("scroll", onOverflowGeometryScroll, { passive: true });
      overflowWindow.visualViewport?.addEventListener("resize", scheduleOverflowGeometry);
      overflowGeometryGlobalListenersAttached = true;
    }
  };
  const resetOverflowGeometryStyles = (resetScrollTop = false): void => {
    overflowPopover.classList.remove("molbio-seq-overflow-popover--above");
    overflowPopover.style.removeProperty("left");
    overflowPopover.classList.remove("is-clamped", "is-scrollable", "is-placed");
    overflowPopover.style.removeProperty("width");
    overflowPopover.style.removeProperty("max-width");
    overflowPopover.style.removeProperty("max-height");
    if (resetScrollTop) overflowPopover.scrollTop = 0;
  };
  const resetOverflowAnchorStyles = (): void => {
    overflowAnchor.style.removeProperty("left");
    overflowAnchor.style.removeProperty("top");
    overflowAnchor.classList.remove("is-placed");
    overflowAnchor.style.removeProperty("width");
    overflowAnchor.style.removeProperty("height");
  };
  const updateOverflowGeometry = (): void => {
    if (!overflowGeometryOpen || overflowPopover.hidden || !bar.isConnected) return;
    const previousScrollTop = overflowPopover.scrollTop;
    // Geometry follows the real trigger. The zero-sized anchor is only the
    // containing block for the popover; using its synthetic bottom-right rect
    // lets a scrolled More button leave a detached menu behind.
    const anchorClipState = computePopoverClipState(moreBtn);
    // The menu is a sibling of the scrolling action row. That row can clip
    // More without limiting the space in which the menu itself can open.
    const clipState = computePopoverClipState(overflowPopover);
    const anchorRect = rectEdges(moreBtn.getBoundingClientRect());
    const barRect = rectEdges(bar.getBoundingClientRect());
    if (anchorRect.width > 0 && anchorRect.height > 0 && barRect.width > 0 && barRect.height > 0) {
      // Keep the containing block itself over the real trigger. The CSS
      // fallback remains bottom-right for the first pre-layout frame, while
      // this inline geometry is authoritative once both rects exist.
      overflowAnchor.style.left = `${anchorRect.left - barRect.left}px`;
      overflowAnchor.style.top = `${anchorRect.top - barRect.top}px`;
      overflowAnchor.classList.add("is-placed");
      overflowAnchor.style.width = `${anchorRect.width}px`;
      overflowAnchor.style.height = `${anchorRect.height}px`;
    }
    const anchorHostRect = rectEdges(overflowAnchor.getBoundingClientRect());
    const anchorVisible = anchorRect.width > 0 && anchorRect.height > 0
      ? anchorRect.right > anchorClipState.rect.left
        && anchorRect.left < anchorClipState.rect.right
        && anchorRect.bottom > anchorClipState.rect.top
        && anchorRect.top < anchorClipState.rect.bottom
      : anchorRect.left >= anchorClipState.rect.left
        && anchorRect.left <= anchorClipState.rect.right
        && anchorRect.top >= anchorClipState.rect.top
        && anchorRect.top <= anchorClipState.rect.bottom;
    if (
      clipState.rect.width < OVERFLOW_MIN_CLIP_PX
      || clipState.rect.height < OVERFLOW_MIN_CLIP_PX
      || anchorClipState.rect.width < OVERFLOW_MIN_CLIP_PX
      || anchorClipState.rect.height < OVERFLOW_MIN_CLIP_PX
      || !anchorVisible
    ) {
      // A scrolled-out trigger or empty intersection cannot produce a usable
      // menu; passive geometry dismissal must not move focus to More.
      closeOverflowPopover();
      return;
    }
    syncOverflowGeometryListeners([...anchorClipState.ancestors, ...clipState.ancestors]);
    resetOverflowGeometryStyles();

    const measuredRect = rectEdges(overflowPopover.getBoundingClientRect());
    const naturalWidth = Math.max(
      measuredRect.width,
      overflowPopover.offsetWidth,
      overflowPopover.scrollWidth,
      160,
    );
    const naturalHeight = Math.max(
      measuredRect.height,
      overflowPopover.offsetHeight,
      overflowPopover.scrollHeight,
      Math.max(32, enabledOverflowItems().length * 34 + 10),
    );

    const clipWidth = Math.max(0, clipState.rect.right - clipState.rect.left);
    const horizontalInset = Math.min(OVERFLOW_EDGE_PX, Math.max(0, clipWidth / 2 - 0.5));
    const availableWidth = Math.max(1, Math.floor(clipWidth - horizontalInset * 2));
    const popoverWidth = Math.min(naturalWidth, availableWidth);
    overflowPopover.style.maxWidth = `${availableWidth}px`;
    if (naturalWidth > availableWidth) {
      overflowPopover.classList.add("is-clamped");
      overflowPopover.style.width = `${popoverWidth}px`;
    }

    const spaceBelow = Math.max(0, clipState.rect.bottom - anchorRect.bottom - OVERFLOW_GAP_PX);
    const spaceAbove = Math.max(0, anchorRect.top - clipState.rect.top - OVERFLOW_GAP_PX);
    const opensAbove = spaceBelow < naturalHeight && spaceAbove > spaceBelow;
    if (opensAbove) overflowPopover.classList.add("molbio-seq-overflow-popover--above");
    const availableHeight = Math.max(1, Math.floor(opensAbove ? spaceAbove : spaceBelow));
    if (naturalHeight > availableHeight || naturalWidth > availableWidth) {
      overflowPopover.style.maxHeight = `${availableHeight}px`;
      overflowPopover.classList.add("is-scrollable");
    }
    if (Number.isFinite(previousScrollTop) && previousScrollTop > 0) {
      const scrollHeight = overflowPopover.scrollHeight;
      const clientHeight = overflowPopover.clientHeight;
      if (scrollHeight > 0 && clientHeight > 0) {
        const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
        overflowPopover.scrollTop = Math.min(previousScrollTop, maxScrollTop);
      } else {
        // Headless layout shims report zero dimensions; retain the logical
        // position until a real layout supplies a clamp range.
        overflowPopover.scrollTop = previousScrollTop;
      }
    }

    // Translate the clamped viewport coordinate into the actual containing
    // block used by the popover. This remains correct when the More button is
    // moved by an ancestor scroll or resize.
    const minLeft = clipState.rect.left + horizontalInset;
    const maxLeft = Math.max(minLeft, clipState.rect.right - horizontalInset - popoverWidth);
    const desiredLeft = Math.min(maxLeft, Math.max(minLeft, anchorRect.right - popoverWidth));
    overflowPopover.style.left = `${Math.round(desiredLeft - anchorHostRect.left)}px`;
    overflowPopover.classList.add("is-placed");
  };
  const scheduleOverflowGeometry = (): void => {
    if (!overflowGeometryOpen || overflowDisposed || overflowGeometryRaf !== 0) return;
    const update = (): void => {
      overflowGeometryRaf = 0;
      updateOverflowGeometry();
    };
    overflowGeometryRaf = requestOverflowFrame(update);
  };
  const onOverflowGeometryScroll = (ev: Event): void => {
    if (ev.target === overflowPopover) return;
    scheduleOverflowGeometry();
  };
  const removeOverflowListeners = (): void => {
    if (outsideOverflowPointerDown) {
      overflowDocument.removeEventListener("pointerdown", outsideOverflowPointerDown, true);
      overflowDocument.removeEventListener("mousedown", outsideOverflowPointerDown, true);
      overflowDocument.removeEventListener("contextmenu", outsideOverflowPointerDown, true);
      outsideOverflowPointerDown = null;
    }
    if (overflowEscapeKey) {
      overflowDocument.removeEventListener("keydown", overflowEscapeKey, true);
      overflowWindow.removeEventListener("keydown", overflowEscapeKey, true);
      overflowEscapeKey = null;
    }
  };
  const closeOverflowPopover = (restoreFocus = false): void => {
    // Already closed: every caller that passes restoreFocus=true only does so
    // while open (Escape/toggle/item-activation guards), so returning here
    // preserves focus behaviour while avoiding the scrollTop-forced layout.
    if (overflowPopoverClosed) return;
    overflowPopoverClosed = true;
    overflowGeometryOpen = false;
    overflowObserver?.disconnect();
    overflowObserver = null;
    removeOverflowGeometryListeners();
    overflowPopover.hidden = true;
    enabledOverflowItems().forEach((item) => { item.tabIndex = -1; });
    moreBtn.setAttribute("aria-expanded", "false");
    removeOverflowListeners();
    resetOverflowGeometryStyles(true);
    resetOverflowAnchorStyles();
    if (restoreFocus && !moreBtn.disabled && moreBtn.isConnected) {
      moreBtn.focus({ preventScroll: true });
    }
  };
  const openOverflowPopover = (focusFirst: boolean): void => {
    if (overflowDisposed || moreBtn.disabled || enabledOverflowItems().length === 0) return;
    const document = bar.ownerDocument;
    overflowDocument = document;
    overflowWindow = document.defaultView ?? window;
    overflowGeometryOpen = true;
    overflowPopoverClosed = false;
    overflowPopover.hidden = false;
    moreBtn.setAttribute("aria-expanded", "true");
    const items = enabledOverflowItems();
    items.forEach((item, index) => { item.tabIndex = index === 0 ? 0 : -1; });
    removeOverflowListeners();
    updateOverflowGeometry();
    if (overflowPopover.hidden || !overflowGeometryOpen) return;
    // Only an open menu has outside listeners to release if the bar vanishes.
    const Observer = overflowWindow !== window ? overflowWindow.MutationObserver : MutationObserver;
    const observer = new Observer((records) => {
      if (overflowObserver !== observer) return;
      const ownerRemoved = records.some((record) => Array.from(record.removedNodes ?? []).some((node) =>
        node === bar || node.contains(bar)
      ));
      if (ownerRemoved || !bar.isConnected) closeOverflowPopover();
    });
    overflowObserver = observer;
    overflowObserver.observe(document.body, { childList: true, subtree: true });
    const isOverflowTarget = (target: EventTarget | null): boolean => isOverflowClusterTarget(target);
    outsideOverflowPointerDown = (ev: Event) => {
      if (!isOverflowTarget(ev.target)) closeOverflowPopover();
    };
    overflowDocument.addEventListener("pointerdown", outsideOverflowPointerDown, true);
    overflowDocument.addEventListener("mousedown", outsideOverflowPointerDown, true);
    overflowDocument.addEventListener("contextmenu", outsideOverflowPointerDown, true);
    overflowEscapeKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !overflowPopover.hidden) {
        ev.preventDefault();
        ev.stopPropagation();
        closeOverflowPopover(true);
      }
    };
    overflowDocument.addEventListener("keydown", overflowEscapeKey, true);
    overflowWindow.addEventListener("keydown", overflowEscapeKey, true);
    if (focusFirst) focusOverflowItem(0);
  };
  const onBarFocusOut = (ev: FocusEvent): void => {
    if (overflowPopover.hidden) return;
    if (!isOverflowClusterTarget(ev.relatedTarget)) closeOverflowPopover();
  };
  bar.addEventListener("focusout", onBarFocusOut);

  // Toggle logic — open/close the popover on moreBtn click.
  moreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = overflowPopover.hidden;
    if (!willOpen) {
      closeOverflowPopover(true);
      return;
    }
    openOverflowPopover(e.detail === 0);
  });
  moreBtn.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    e.stopPropagation();
    if (overflowPopover.hidden) moreBtn.click();
    focusOverflowItem(e.key === "ArrowDown" ? 0 : -1);
  });
  overflowPopover.addEventListener("keydown", (e: KeyboardEvent) => {
    const items = enabledOverflowItems();
    if (items.length === 0) return;
    const current = items.indexOf(overflowDocument.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusOverflowItem(current + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusOverflowItem(current < 0 ? -1 : current - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusOverflowItem(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusOverflowItem(-1);
    }
  });
  overflowPopover.addEventListener("focusout", (e: FocusEvent) => {
    if (isOverflowClusterTarget(e.relatedTarget)) return;
    closeOverflowPopover();
  });
  overflowPopover.addEventListener("click", (e) => {
    const actionButton = (e.target as Element | null)?.closest?.<HTMLButtonElement>("button");
    if (!actionButton || actionButton.disabled) return;
    // Establish a stable opener before the action callback runs.  Obsidian
    // modals capture overflowDocument.activeElement during open; the soon-hidden menu
    // item is not a safe opener for Cancel/Escape restoration.
    moreBtn.focus();
    queueMicrotask(() => {
      if (!overflowGeometryOpen) return;
      closeOverflowPopover(isOverflowClusterTarget(overflowDocument.activeElement));
    });
  }, true);

  const editSheet = document.createElement("div");
  editSheet.className = "molbio-seq-edit-sheet";
  editSheet.hidden = true;
  const editIdSuffix = Math.random().toString(36).slice(2);
  const editHeader = document.createElement("div");
  editHeader.className = "molbio-seq-edit-header";
  const editTitle = document.createElement("span");
  editTitle.className = "molbio-seq-edit-title";
  editTitle.id = `molbio-seq-edit-title-${editIdSuffix}`;
  const editSelection = document.createElement("span");
  editSelection.className = "molbio-seq-edit-selection";
  editSelection.id = `molbio-seq-edit-selection-${editIdSuffix}`;
  editHeader.appendChild(editTitle);
  editHeader.appendChild(editSelection);
  editSheet.appendChild(editHeader);
  editSheet.setAttribute("role", "group");
  editSheet.setAttribute("aria-labelledby", editTitle.id);

  const editInputWrap = document.createElement("div");
  editInputWrap.className = "molbio-seq-edit-input-wrap";
  const editInput = document.createElement("textarea");
  editInput.className = "molbio-seq-edit-input";
  editInput.rows = 1;
  editInput.name = "sequence-edit-bases";
  editInput.autocomplete = "off";
  editInput.spellcheck = false;
  editInput.setAttribute("aria-labelledby", editTitle.id);
  editInputWrap.appendChild(editInput);
  editSheet.appendChild(editInputWrap);

  const editError = document.createElement("div");
  editError.className = "molbio-seq-edit-error";
  editError.id = `molbio-seq-edit-error-${editIdSuffix}`;
  editError.setAttribute("aria-live", "polite");
  editSheet.appendChild(editError);

  const editPreview = document.createElement("div");
  editPreview.className = "molbio-seq-edit-preview";
  editPreview.id = `molbio-seq-edit-preview-${editIdSuffix}`;
  editSheet.appendChild(editPreview);
  editInput.setAttribute(
    "aria-describedby",
    `${editSelection.id} ${editError.id} ${editPreview.id}`,
  );

  const editActions = document.createElement("div");
  editActions.className = "molbio-action-buttons molbio-seq-action-row molbio-seq-edit-actions";
  const editCancelBtn = document.createElement("button");
  editCancelBtn.type = "button";
  editCancelBtn.className = "molbio-action-btn molbio-seq-action-btn";
  editCancelBtn.textContent = "Cancel";
  editActions.appendChild(editCancelBtn);
  const editApplyBtn = document.createElement("button");
  editApplyBtn.type = "button";
  editApplyBtn.className = "molbio-action-btn molbio-seq-action-btn molbio-action-btn-primary";
  editApplyBtn.textContent = "Apply";
  editActions.appendChild(editApplyBtn);
  editSheet.appendChild(editActions);
  bar.appendChild(editSheet);

  const translationSheet = document.createElement("div");
  translationSheet.className = "molbio-seq-translation-sheet";
  translationSheet.hidden = true;
  const translationHeader = document.createElement("div");
  translationHeader.className = "molbio-seq-translation-header";
  const translationTitle = document.createElement("span");
  translationTitle.className = "molbio-seq-translation-title";
  const translationMeta = document.createElement("span");
  translationMeta.className = "molbio-seq-translation-meta";
  translationHeader.appendChild(translationTitle);
  translationHeader.appendChild(translationMeta);
  translationSheet.appendChild(translationHeader);
  const translationControls = document.createElement("div");
  translationControls.className = "molbio-seq-translation-controls";
  const translationFrames = document.createElement("div");
  translationFrames.className = "molbio-seq-translation-frames";
  translationFrames.setAttribute("role", "radiogroup");
  translationFrames.setAttribute("aria-label", "Reading frame");
  const translationFrameChips = SELECTION_TRANSLATION_FRAME_LABELS.map((label) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "molbio-seq-translation-frame";
    chip.dataset.frame = label;
    chip.setAttribute("role", "radio");
    chip.setAttribute("aria-checked", "false");
    chip.setAttribute("aria-label", `Frame ${displayFrameLabel(label)}, ${label.startsWith("-") ? "antisense" : "sense"}`);
    chip.textContent = label.replace("-", "\u2212");
    translationFrames.appendChild(chip);
    return chip;
  });
  translationControls.appendChild(translationFrames);
  const translationPersist = document.createElement("div");
  translationPersist.className = "molbio-seq-translation-persist";
  const translationPinBtn = document.createElement("button");
  translationPinBtn.type = "button";
  translationPinBtn.className = "molbio-action-btn molbio-seq-action-btn molbio-seq-translation-pin-btn";
  translationPinBtn.dataset.translationAction = "pin";
  translationPinBtn.textContent = "Keep on sequence";
  translationPinBtn.setAttribute("aria-pressed", "false");
  translationPinBtn.title = "Leave this translation visible on the sequence even after closing";
  translationPersist.appendChild(translationPinBtn);
  const translationClearPinsBtn = document.createElement("button");
  translationClearPinsBtn.type = "button";
  translationClearPinsBtn.className = "molbio-action-btn molbio-seq-action-btn molbio-seq-translation-clear-pins-btn";
  translationClearPinsBtn.dataset.translationAction = "clear-pins";
  translationClearPinsBtn.textContent = "Clear pinned (0)";
  translationClearPinsBtn.hidden = true;
  translationPersist.appendChild(translationClearPinsBtn);
  const translationPinLimit = document.createElement("span");
  translationPinLimit.className = "molbio-seq-translation-pin-limit";
  translationPinLimit.id = `molbio-seq-translation-pin-limit-${editIdSuffix}`;
  translationPinLimit.textContent = `A note keeps up to ${MAX_PINS_PER_FILE} pinned translations. Unpin one to add another.`;
  translationPinLimit.hidden = true;
  translationPersist.appendChild(translationPinLimit);
  const translationTrackWrap = document.createElement("div");
  translationTrackWrap.className = "molbio-seq-translation-track-wrap";
  translationTrackWrap.hidden = true;
  const translationTrackSelectId = `molbio-seq-translation-track-${editIdSuffix}`;
  const translationTrackLabel = document.createElement("label");
  translationTrackLabel.className = "molbio-seq-translation-track-label";
  translationTrackLabel.htmlFor = translationTrackSelectId;
  translationTrackLabel.textContent = "Sequence track";
  const translationTrackSelect = document.createElement("select");
  translationTrackSelect.id = translationTrackSelectId;
  translationTrackSelect.className = "molbio-seq-translation-track-select";
  translationTrackSelect.title = "Show a persistent translation track across the whole sequence";
  translationTrackWrap.appendChild(translationTrackLabel);
  translationTrackWrap.appendChild(translationTrackSelect);
  translationPersist.appendChild(translationTrackWrap);
  translationControls.appendChild(translationPersist);
  translationSheet.appendChild(translationControls);
  const translationBody = document.createElement("pre");
  translationBody.className = "molbio-seq-translation-body";
  translationSheet.appendChild(translationBody);
  const translationActions = document.createElement("div");
  translationActions.className = "molbio-action-buttons molbio-seq-action-row molbio-seq-translation-actions";
  const translationDetailsBtn = document.createElement("button");
  translationDetailsBtn.type = "button";
  translationDetailsBtn.className = "molbio-action-btn molbio-seq-action-btn";
  translationDetailsBtn.textContent = "Details / note";
  translationDetailsBtn.setAttribute("aria-description", "Open translation details and create a protein note");
  translationDetailsBtn.dataset.fullText = "Open translation details and create a protein note";
  translationActions.appendChild(translationDetailsBtn);
  const translationCopyBtn = document.createElement("button");
  translationCopyBtn.type = "button";
  translationCopyBtn.className = "molbio-action-btn molbio-seq-action-btn mod-cta";
  translationCopyBtn.textContent = "Copy protein";
  translationActions.appendChild(translationCopyBtn);
  const translationCloseBtn = document.createElement("button");
  translationCloseBtn.type = "button";
  translationCloseBtn.className = "molbio-action-btn molbio-seq-action-btn";
  translationCloseBtn.textContent = "Close";
  translationActions.appendChild(translationCloseBtn);
  translationSheet.appendChild(translationActions);
  bar.appendChild(translationSheet);
  translationTitle.id = `molbio-seq-translation-title-${editIdSuffix}`;
  translationSheet.setAttribute("role", "group");
  translationSheet.setAttribute("aria-labelledby", translationTitle.id);

  // A refused clipboard write leaves its text here to copy by hand. The panel
  // reuses the translation sheet's layout and the edit field's text style.
  const copyFallback = document.createElement("div");
  copyFallback.className = "molbio-seq-translation-sheet molbio-seq-copy-fallback";
  copyFallback.hidden = true;
  copyFallback.setAttribute("role", "group");
  const copyFallbackHeader = document.createElement("div");
  copyFallbackHeader.className = "molbio-seq-translation-header";
  const copyFallbackTitle = document.createElement("span");
  copyFallbackTitle.className = "molbio-seq-translation-title";
  copyFallbackTitle.id = `molbio-seq-copy-fallback-title-${editIdSuffix}`;
  copyFallbackTitle.textContent = "Copy failed";
  const copyFallbackHint = document.createElement("span");
  copyFallbackHint.className = "molbio-seq-translation-meta";
  copyFallbackHint.id = `${copyFallbackTitle.id}-hint`;
  copyFallbackHint.textContent = "The text below is selected. Press Cmd/Ctrl+C to copy it.";
  copyFallbackHeader.append(copyFallbackTitle, copyFallbackHint);
  const copyFallbackText = document.createElement("textarea");
  copyFallbackText.className = "molbio-seq-edit-input";
  copyFallbackText.readOnly = true;
  copyFallbackText.rows = 3;
  copyFallbackText.spellcheck = false;
  copyFallbackText.setAttribute("aria-labelledby", copyFallbackTitle.id);
  copyFallbackText.setAttribute("aria-describedby", copyFallbackHint.id);
  // Not a .molbio-seq-action-row: an idle in-note bar hides those, and Close
  // must stay visible after the selection clears.
  const copyFallbackActions = document.createElement("div");
  copyFallbackActions.className = "molbio-action-buttons";
  const copyFallbackCloseBtn = document.createElement("button");
  copyFallbackCloseBtn.type = "button";
  copyFallbackCloseBtn.className = "molbio-action-btn molbio-seq-action-btn";
  copyFallbackCloseBtn.textContent = "Close";
  copyFallbackActions.appendChild(copyFallbackCloseBtn);
  copyFallback.append(copyFallbackHeader, copyFallbackText, copyFallbackActions);
  copyFallback.setAttribute("aria-labelledby", copyFallbackTitle.id);
  bar.appendChild(copyFallback);

  // Workbench hoists this bar outside the sequence root, so its panels own
  // dismissal and focus restoration rather than relying on the root's keys.
  let sheetOpener: HTMLButtonElement | null = null;
  const sheetActions = new Set([
    "translate-selection", "reverse-translate-selection", "delete-selection",
    "replace-selection", "insert-before-selection", "insert-after-selection",
  ]);
  bar.addEventListener("click", (event) => {
    const button = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>("button[data-molbio-action]")
      : null;
    if (!button || button.disabled || !sheetActions.has(button.dataset.molbioAction ?? "")) return;
    // A folded row button or a soon-hidden menu item cannot receive focus.
    sheetOpener = overflowPopover.contains(button) || window.getComputedStyle(button).display === "none"
      ? moreBtn : button;
    queueMicrotask(() => {
      if (!translationSheet.hidden && bar.isConnected) {
        const focusTarget = translationFrameChips.find((chip) => chip.getAttribute("aria-checked") === "true" && !chip.disabled)
          ?? translationFrameChips.find((chip) => !chip.disabled)
          ?? translationCloseBtn;
        focusTarget.focus({ preventScroll: true });
      }
    });
  }, true);
  const restoreSheetFocus = (): void => {
    if (sheetOpener?.isConnected) sheetOpener.focus({ preventScroll: true });
  };
  editCancelBtn.addEventListener("click", restoreSheetFocus);
  translationCloseBtn.addEventListener("click", restoreSheetFocus);
  let copyFallbackOpener: HTMLElement | null = null;
  const showCopyFallback = (text: string, opener: HTMLElement): void => {
    copyFallbackOpener = overflowPopover.contains(opener) || window.getComputedStyle(opener).display === "none"
      ? moreBtn : opener;
    copyFallbackText.value = text;
    copyFallback.hidden = false;
    copyFallbackText.focus({ preventScroll: true });
    copyFallbackText.select();
  };
  copyFallbackCloseBtn.addEventListener("click", () => {
    copyFallback.hidden = true;
    if (copyFallbackOpener?.isConnected) copyFallbackOpener.focus({ preventScroll: true });
  });
  bar.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const close = !copyFallback.hidden ? copyFallbackCloseBtn
      : !editSheet.hidden ? editCancelBtn
      : !translationSheet.hidden ? translationCloseBtn : null;
    if (!close) return;
    event.preventDefault();
    event.stopPropagation();
    close.click();
  });

  // Dynamic overflow fallback for user font scaling: step progressive fold
  // levels if the primary row still exceeds its container width.
  let rowFitObserver: ResizeObserver | null = null;
  let rowFitRaf = 0;
  let lastRowFitSig = "";
  const syncRowOverflowFit = (): void => {
    if (overflowDisposed || !bar.isConnected) return;
    const available = primaryRow.clientWidth;
    if (available <= 0) return;
    let visMask = 0;
    const rowChildren = primaryRow.children;
    for (let i = 0; i < rowChildren.length; i++) {
      if (!(rowChildren[i] as HTMLElement).hidden) visMask |= (1 << i);
    }
    const sig = `${available}:${visMask}`;
    if (sig === lastRowFitSig && primaryRow.scrollWidth <= available + 1) return;
    lastRowFitSig = sig;
    const levels = ["", "foldable", "narrow", "tight"] as const;
    delete bar.dataset.actionOverflow;
    for (let i = 0; i < levels.length; i++) {
      const level = levels[i];
      if (level) bar.dataset.actionOverflow = level;
      else delete bar.dataset.actionOverflow;
      if (primaryRow.scrollWidth <= primaryRow.clientWidth + 1) break;
    }
  };
  const scheduleRowOverflowFit = (): void => {
    if (overflowDisposed || rowFitRaf !== 0) return;
    rowFitRaf = requestOverflowFrame(() => {
      rowFitRaf = 0;
      syncRowOverflowFit();
    });
  };
  if (typeof ResizeObserver !== "undefined") {
    rowFitObserver = new ResizeObserver(() => scheduleRowOverflowFit());
    rowFitObserver.observe(bar);
  }

  const disposeOverflowPopover = (): void => {
    if (overflowDisposed) return;
    overflowDisposed = true;
    if (rowFitRaf !== 0) {
      cancelOverflowFrame(rowFitRaf);
      rowFitRaf = 0;
    }
    rowFitObserver?.disconnect();
    rowFitObserver = null;
    closeOverflowPopover(false);
    bar.removeEventListener("focusout", onBarFocusOut);
  };

  return {
    bar,
    titleEl,
    metaEl,
    primaryRow,
    secondaryRow,
    searchBtn,
    jumpBtn,
    copyBtn,
    copyRcBtn,
    fastaBtn,
    rcNoteBtn,
    reverseComplementBtn,
    translateBtn,
    reverseTranslateBtn,
    bookmarkBtn,
    featureBtn,
    primerBtn,
    designPrimersBtn,
    pcrBtn,
    copyRcMenuBtn,
    designPrimersMenuBtn,
    deleteMenuBtn,
    pcrMenuBtn,
    replaceBtn,
    insertBeforeBtn,
    insertAfterBtn,
    deleteBtn,
    blastBtn,
    alignBtn,
    moreBtn,
    overflowPopover,
    closeOverflowPopover,
    disposeOverflowPopover,
    scheduleRowOverflowFit,
    editSheet,
    editTitle,
    editSelection,
    editInputWrap,
    editInput,
    editError,
    editPreview,
    editApplyBtn,
    editCancelBtn,
    translationSheet,
    translationTitle,
    translationMeta,
    translationBody,
    translationDetailsBtn,
    translationCopyBtn,
    translationCloseBtn,
    translationPinBtn,
    translationClearPinsBtn,
    translationPinLimit,
    translationTrackWrap,
    translationTrackSelect,
    translationFrameChips,
    copyFallback,
    copyFallbackCloseBtn,
    showCopyFallback,
    hideCopyFallback: () => { copyFallback.hidden = true; },
  };
}

/**
 * Mark a button as visually/functionally disabled without hiding it.
 * This preserves the row height regardless of selection state.
 */
function setButtonVisible(btn: HTMLButtonElement, _visible: boolean): void {
  // No-op in the stable-height layout: buttons stay in DOM at all times.
  // Visibility is controlled entirely by setButtonEnabled (enabled/disabled).
  void btn;
}

function ensureButtonDescriptionEl(btn: HTMLButtonElement): HTMLSpanElement {
  const existingId = btn.dataset.molbioDescriptionId;
  if (existingId) {
    const existing = btn.querySelector<HTMLSpanElement>(`#${existingId}`);
    if (existing) return existing;
  }
  const desc = document.createElement("span");
  desc.className = "molbio-sr-only molbio-seq-action-description";
  desc.id = `molbio-seq-action-desc-${Math.random().toString(36).slice(2)}`;
  btn.dataset.molbioDescriptionId = desc.id;
  btn.appendChild(desc);
  return desc;
}

function announceActionBarStatus(btn: HTMLButtonElement, text: string): void {
  const bar = btn.closest<HTMLElement>(".molbio-seq-action-bar");
  if (!bar) return;
  let status = bar.querySelector<HTMLElement>(".molbio-seq-action-status");
  if (!status) {
    status = document.createElement("div");
    status.className = "molbio-sr-only molbio-seq-action-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    bar.appendChild(status);
  }
  status.textContent = "";
  requestAnimationFrame(() => {
    if (status?.isConnected) status.textContent = text;
  });
}

function setButtonEnabled(btn: HTMLButtonElement, enabled: boolean, reason?: string): void {
  btn.disabled = !enabled;
  btn.classList.toggle("is-disabled", !enabled);
  btn.removeAttribute("title");
  btn.removeAttribute("aria-label");
  if (!enabled && reason) {
    const desc = ensureButtonDescriptionEl(btn);
    desc.textContent = `Unavailable: ${reason}`;
    btn.title = reason;
    btn.setAttribute("aria-describedby", desc.id);
    btn.dataset.molbioDisabledReason = reason;
    btn.dataset.molbioDisableReason = "1";
  } else if (btn.dataset.molbioDisableReason) {
    const descId = btn.dataset.molbioDescriptionId;
    if (descId) {
      const desc = btn.querySelector<HTMLElement>(`#${descId}`);
      if (desc) desc.textContent = "";
    }
    btn.removeAttribute("aria-describedby");
    delete btn.dataset.molbioDisabledReason;
    delete btn.dataset.molbioDisableReason;
  }
}

function sequenceEditIntentLabel(intent: SequenceEditIntent): string {
  switch (intent) {
    case "reverse-complement-range":
      return "Reverse-complement selection in place";
    case "replace":
      return "Replace selection";
    case "insert-before":
      return "Insert before selection";
    case "insert-after":
      return "Insert after selection";
    case "delete":
      return "Delete bases";
  }
}

function flashButton(btn: HTMLButtonElement, text: string): void {
  btn.classList.add("is-active");
  btn.dataset.molbioFlash = text;
  announceActionBarStatus(btn, text);
  setTimeout(() => {
    btn.classList.remove("is-active");
    delete btn.dataset.molbioFlash;
  }, 1200);
}

/**
 * Show a transient bottom-of-viewport toast with the given text. Disappears
 * after ~2.5 seconds. Used by context-menu actions that need to report a
 * result (Tm, 6-frame translate) without opening a modal.
 */
function showTransientToast(text: string): void {
  // One notice at a time: toasts share a spot, so a second copy replaces the first.
  document.querySelectorAll(".molbio-seq-toast").forEach((old) => old.remove());
  const toast = document.createElement("div");
  toast.className = "molbio-seq-toast";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.textContent = text;
  document.body.appendChild(toast);
  // Fade in/out via CSS transition.
  requestAnimationFrame(() => toast.classList.add("is-visible"));
  setTimeout(() => {
    toast.classList.remove("is-visible");
    setTimeout(() => toast.remove(), 300);
  }, 2500);
}

// ────────────────────────────────────────────────────────────────────────────
// Context menu
// ────────────────────────────────────────────────────────────────────────────

/**
 * Module-level reference to the currently active context menu's cleanup
 * function. Called before creating a new menu to prevent document-level
 * capture listeners from accumulating on rapid right-clicks.
 */
let _activeContextMenuCleanup: (() => void) | null = null;
let _activeContextMenuOwner: HTMLElement | null = null;

/**
 * Show a simple DOM context menu at (x, y) with sequence actions.
 * Dismisses on any outside click or Escape.
 */
function showContextMenu(
  x: number,
  y: number,
  contextTarget: ContextTarget | null,
  absSelection: SelectionSnapshot | null,
  rangeSeq: string,
  layout: LinearLayout,
  applySelection: (start: number, end: number, opts?: { kind?: "cursor" | "range" }) => void,
  onBookmark?: (pos: number) => void,
  onBlastSearch?: (sequence: string, absStart: number, absEnd: number) => void,
  onCreateFeatureFromSelection?: (absStart: number, absEnd: number) => void,
  onCreatePrimerFromSelection?: (sequence: string, absStart: number, absEnd: number) => void,
  onCreateReverseComplementSelection?: (sequence: string, absStart: number, absEnd: number) => void,
  onTranslateSelection?: (sequence: string, absStart: number, absEnd: number) => void,
  onReverseTranslateSelection?: (sequence: string, absStart: number, absEnd: number) => void,
  onEditFeature?: (feature: import("./types").Feature, yamlIndex: number) => void,
  onDeleteFeature?: (feature: import("./types").Feature, yamlIndex: number) => void,
  onDuplicateFeature?: (feature: import("./types").Feature, yamlIndex: number) => void,
  onChangeFeatureColor?: (feature: import("./types").Feature, yamlIndex: number, newColor: string) => void,
  onNudgeFeatureLinear?: (feature: import("./types").Feature, yamlIndex: number, which: "start" | "end", delta: number) => void,
  onReverseFeatureStrand?: (feature: import("./types").Feature, yamlIndex: number) => void,
  onReplaceSelection?: () => void,
  ownerRoot?: HTMLElement,
): void {
  const ownerDocument = ownerRoot?.ownerDocument ?? document;
  // Remove any existing context menu, cleaning up its document-level listeners first.
  if (_activeContextMenuCleanup) {
    _activeContextMenuCleanup();
    _activeContextMenuCleanup = null;
    _activeContextMenuOwner = null;
  }
  ownerDocument.querySelectorAll(".molbio-seq-context-menu").forEach((el) => el.remove());

  const hasSelection = absSelection !== null;
  const subseq = absSelection?.subseq ?? "";
  const selLen = absSelection?.count ?? 0;
  const clickedOffset = contextTarget?.kind === "selection"
    ? contextTarget.startOffset
    : contextTarget?.offset ?? -1;
  const clickedFeature = contextTarget?.kind === "base" ? undefined : contextTarget?.featureSegment;
  const clickedAbsPos = clickedOffset >= 0
    ? rangeOffsetToAbsolutePosition(
      clickedOffset,
      layout.rangeStart,
      layout.plasmid.length,
      layout.plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd,
    )
    : -1;

  const menu = ownerDocument.createElement("div");
  menu.className = "molbio-seq-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Sequence actions");
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  /** Helper: create one menu item button. */
  function makeItem(label: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
    const btn = ownerDocument.createElement("button");
    btn.className = "molbio-seq-context-menu-item";
    btn.setAttribute("role", "menuitem");
    btn.textContent = label;
    btn.disabled = disabled;
    if (disabled) btn.setAttribute("aria-disabled", "true");
    if (!disabled) {
      btn.addEventListener("click", () => {
        onClick();
        menu.remove();
        cleanup();
      });
    }
    return btn;
  }

  /** Helper: create a visual separator. */
  function makeSeparator(): HTMLDivElement {
    const sep = ownerDocument.createElement("div");
    sep.className = "molbio-seq-context-menu-separator";
    sep.setAttribute("role", "separator");
    return sep;
  }

  // Delete-confirmation state lives in the menu closure.
  let contextDeleteArmed = false;
  let deleteBtn: HTMLButtonElement | null = null;

  // ── Pending-separator pattern ──────────────────────────────────────────────
  // A separator only materialises when a real item follows it. This eliminates
  // leading separators, double separators between empty conditional sections,
  // and trailing separators — all without tracking which sections rendered.
  let _pendingSep = false;
  let _menuHasContent = false;

  function pushSep(): void {
    if (_menuHasContent) _pendingSep = true;
  }

  function pushEl(el: HTMLElement): void {
    if (_pendingSep) {
      menu.appendChild(makeSeparator());
      _pendingSep = false;
    }
    menu.appendChild(el);
    _menuHasContent = true;
  }

  // Append a menu-item button, optionally hiding it when disabled.
  // Pass hideWhenDisabled=true for items that only make sense in a specific
  // context (e.g. a selection exists): no value in advertising them as grey
  // when the prerequisite is absent.
  function pushItem(
    label: string,
    disabled: boolean,
    onClick: () => void,
    hideWhenDisabled = false,
  ): void {
    if (hideWhenDisabled && disabled) return;
    pushEl(makeItem(label, disabled, onClick));
  }

  // ── Feature-specific items (only when click is within a feature) ────────────
  if (clickedFeature) {
    const { feature, yamlIndex: clickedYamlIdx } = clickedFeature;

    // Bold header (non-clickable).
    const header = ownerDocument.createElement("div");
    header.className = "molbio-seq-context-menu-header";
    header.textContent = `${feature.name} [${feature.type}]`;
    pushEl(header);

    // ── Edit / Duplicate / Color ──────────────────────────────────────────────────────
    pushItem("Edit feature\u2026", !onEditFeature, () => {
      onEditFeature!(feature, clickedYamlIdx);
    });

    pushItem("Duplicate feature", !onDuplicateFeature, () => {
      onDuplicateFeature!(feature, clickedYamlIdx);
    });

    // Change color — open a temporary hidden color input.
    const changeColorBtn = makeItem("Change color\u2026", !onChangeFeatureColor, () => {
      const inp = ownerDocument.createElement("input");
      inp.type = "color";
      inp.value = feature.color ?? "#2ecc71";
      inp.classList.add("molbio-invisible-color-input");
      ownerDocument.body.appendChild(inp);
      inp.addEventListener("change", () => {
        onChangeFeatureColor!(feature, clickedYamlIdx, inp.value);
        inp.remove();
      });
      inp.addEventListener("blur", () => inp.remove());
      inp.click();
    });
    pushEl(changeColorBtn);

    pushSep();

    // ── Nudge items ──────────────────────────────────────────────────────────────────
    pushItem("Nudge start \u22121", !onNudgeFeatureLinear, () => {
      onNudgeFeatureLinear!(feature, clickedYamlIdx, "start", -1);
    });
    pushItem("Nudge start +1", !onNudgeFeatureLinear, () => {
      onNudgeFeatureLinear!(feature, clickedYamlIdx, "start", +1);
    });
    pushItem("Nudge end \u22121", !onNudgeFeatureLinear, () => {
      onNudgeFeatureLinear!(feature, clickedYamlIdx, "end", -1);
    });
    pushItem("Nudge end +1", !onNudgeFeatureLinear, () => {
      onNudgeFeatureLinear!(feature, clickedYamlIdx, "end", +1);
    });

    pushSep();

    // ── Reverse strand ──────────────────────────────────────────────────────────────
    pushItem("Reverse strand", !onReverseFeatureStrand, () => {
      onReverseFeatureStrand!(feature, clickedYamlIdx);
    });

    pushSep();

    // ── Delete (two-click confirmation) ────────────────────────────────────────────
    deleteBtn = ownerDocument.createElement("button");
    deleteBtn.className = "molbio-seq-context-menu-item molbio-seq-context-menu-danger";
    deleteBtn.setAttribute("role", "menuitem");
    deleteBtn.textContent = "Delete feature";
    deleteBtn.disabled = !onDeleteFeature;
    if (onDeleteFeature) {
      deleteBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!contextDeleteArmed) {
          contextDeleteArmed = true;
          deleteBtn!.textContent = "Confirm delete";
          deleteBtn!.classList.add("molbio-seq-context-menu-armed");
        } else {
          onDeleteFeature(feature, clickedYamlIdx);
          menu.remove();
          cleanup();
        }
      });
    }
    pushEl(deleteBtn);

    pushSep();

    // ── Feature sequence operations ────────────────────────────────────────────────────
    // Check if the feature is fully within the displayed range — if partially
    // outside (e.g. origin-wrapping feature), disable sequence operations.
    const featStartOff = feature.start - layout.rangeStart;
    const featEndOff = feature.end - layout.rangeStart;
    const fullyInRange = featStartOff >= 0 && featEndOff < rangeSeq.length;
    const clampedStart = Math.max(0, featStartOff);
    const clampedEnd = Math.min(rangeSeq.length - 1, featEndOff);
    const featSeq = fullyInRange ? rangeSeq.slice(clampedStart, clampedEnd + 1) : "";
    const featSeqForOps = featSeq && feature.strand === -1 ? reverseComplement(featSeq) : featSeq;
    const partialLabel = fullyInRange ? "" : " (partial \u2014 extends outside range)";

    pushItem(`Copy Feature Sequence${partialLabel}`, !fullyInRange, () => {
      navigator.clipboard.writeText(featSeqForOps).catch(() => {/* ignore */});
    });

    pushItem(`Translate Feature${partialLabel}`, !fullyInRange || featSeq.length < 3, () => {
      // CDS rules (/codon_start, /transl_table, initiator Met) for a CDS,
      // plain frame +1 for any other feature; the notice names which.
      const result = translateFeatureForAction(layout.plasmid, feature);
      if (result.ok) navigator.clipboard.writeText(result.protein).catch(() => {/* ignore */});
      showTransientToast(featureTranslationCopiedText(feature.name, result));
    });

    pushItem(`Copy as FASTA${partialLabel}`, !fullyInRange, () => {
      const fasta = `>${feature.name}\n${featSeqForOps}`;
      navigator.clipboard.writeText(fasta).catch(() => {/* ignore */});
    });

    pushSep();
  }

  pushItem("Replace", !hasSelection || !onReplaceSelection, () => onReplaceSelection?.(), true);

  // ── Selection-copy items (hidden entirely when no selection) ───────────────────────
  pushItem("Copy", !hasSelection, () => {
    navigator.clipboard.writeText(subseq).catch(() => {/* ignore */});
  }, !hasSelection);

  pushItem("Copy Reverse Complement", !hasSelection, () => {
    const rc = reverseComplement(subseq);
    navigator.clipboard.writeText(rc).catch(() => {/* ignore */});
  }, !hasSelection);

  pushItem("Copy selection as FASTA", !hasSelection, () => {
    const absStart = absSelection?.absStart ?? 0;
    const absEnd = absSelection?.absEnd ?? 0;
    const name = `${layout.plasmid.name}_${absStart}-${absEnd}`;
    const fasta = emitFasta(name, subseq, undefined).replace(/\n$/, "");
    navigator.clipboard.writeText(fasta).catch(() => {/* ignore */});
    showTransientToast(`FASTA copied (${selLen} bp)`);
  }, !hasSelection);

  pushItem("Copy selection as FASTA (RC)", !hasSelection, () => {
    const absStart = absSelection?.absStart ?? 0;
    const absEnd = absSelection?.absEnd ?? 0;
    const rc = reverseComplement(subseq);
    const name = `${layout.plasmid.name}_${absStart}-${absEnd}_RC`;
    const fasta = emitFasta(name, rc, undefined).replace(/\n$/, "");
    navigator.clipboard.writeText(fasta).catch(() => {/* ignore */});
    showTransientToast(`FASTA RC copied (${selLen} bp)`);
  }, !hasSelection);

  // ── Create-from-selection items (hidden when no selection) ───────────────────────────
  pushItem(
    "Create feature from selection",
    !hasSelection || !onCreateFeatureFromSelection,
    () => {
      if (absSelection && onCreateFeatureFromSelection) {
        onCreateFeatureFromSelection(absSelection.absStart, absSelection.absEnd);
      }
    },
    !hasSelection,
  );

  const primerOk = hasSelection && selLen >= 10 && selLen <= 60 && !!onCreatePrimerFromSelection;
  pushItem(
    "Create primer from selection",
    !primerOk,
    () => {
      if (absSelection && onCreatePrimerFromSelection) {
        onCreatePrimerFromSelection(subseq, absSelection.absStart, absSelection.absEnd);
      }
    },
    !hasSelection,
  );

  pushItem(
    "Create reverse-complement note",
    !hasSelection || !onCreateReverseComplementSelection,
    () => {
      if (absSelection && onCreateReverseComplementSelection) {
        onCreateReverseComplementSelection(subseq, absSelection.absStart, absSelection.absEnd);
      }
    },
    !hasSelection,
  );

  pushSep();

  // ── Analysis items: hidden when no selection; shown-disabled when selection
  //    exists but fails specific constraints (educates user about requirements)
  // tmNearestNeighbor throws on non-ACGT chars and sequences <2 bp; we bound
  // to 10..60 for biologically useful values (primer-design range).
  const tmAllowed = hasSelection && selLen >= 10 && selLen <= 60 && /^[ACGT]+$/.test(subseq);
  pushItem("Compute Tm (nearest-neighbor)", !tmAllowed, () => {
    showTransientToast(formatNearestNeighborTmToast(subseq));
  }, !hasSelection);

  const translateAllowed = hasSelection && selLen >= 3;
  pushItem("Translate selection", !translateAllowed || !onTranslateSelection, () => {
    if (absSelection && onTranslateSelection) {
      onTranslateSelection(subseq, absSelection.absStart, absSelection.absEnd);
    }
  }, !hasSelection);

  pushItem("Translate reverse strand", !translateAllowed || !onReverseTranslateSelection, () => {
    if (absSelection && onReverseTranslateSelection) {
      onReverseTranslateSelection(subseq, absSelection.absStart, absSelection.absEnd);
    }
  }, !hasSelection);

  const sixFrameAllowed = hasSelection && selLen >= 3;
  pushItem("Translate in 6 frames (copy)", !sixFrameAllowed, () => {
    navigator.clipboard.writeText(formatSixFrameTranslationFasta(subseq)).catch(() => {/* ignore */});
    showTransientToast(`6-frame translation copied (${selLen} bp)`);
  }, !hasSelection);

  pushSep();

  // ── Utility items — always visible ───────────────────────────────────────────────────────
  // Bookmark is position-dependent (not selection-dependent), so always shown.
  const clickedPos = hasSelection
    ? (absSelection?.absStart ?? -1)
    : clickedAbsPos;
  pushItem("Bookmark this position", clickedPos < 0 || !onBookmark, () => {
    if (onBookmark && clickedPos >= 0) {
      onBookmark(clickedPos);
    }
  });

  pushSep();

  pushItem("Select All", false, () => {
    applySelection(0, rangeSeq.length - 1);
  });

  pushSep();

  // BLAST Search — in-plugin flow only (hidden when no selection).
  // Avoid leaking raw sequence data into browser URLs, history, and intermediary logs.
  if (onBlastSearch) {
    const absStart = absSelection?.absStart ?? 0;
    const absEnd = absSelection?.absEnd ?? 0;
    pushItem("BLAST Search (in-plugin)", !hasSelection, () => {
      onBlastSearch(subseq, absStart, absEnd);
    }, !hasSelection);
  }

  ownerDocument.body.appendChild(menu);

  // Adjust position so menu stays within viewport. The menu can be tall when
  // a feature is under the cursor, so clamp both edges after any flip.
  const rect = menu.getBoundingClientRect();
  const margin = 8;
  let nextLeft = x;
  let nextTop = y;
  const viewport = viewportPopoverRect(ownerDocument);
  if (rect.right > viewport.right) {
    nextLeft = x - rect.width;
  }
  if (rect.bottom > viewport.bottom) {
    nextTop = y - rect.height;
  }
  nextLeft = Math.max(viewport.left + margin, Math.min(nextLeft, viewport.right - rect.width - margin));
  nextTop = Math.max(viewport.top + margin, Math.min(nextTop, viewport.bottom - rect.height - margin));
  menu.style.left = `${nextLeft}px`;
  menu.style.top = `${nextTop}px`;

  // Focus the first enabled menu item.
  const firstEnabled = menu.querySelector<HTMLButtonElement>(
    'button[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
  );

  // Capture the element that had focus before the menu opened — must be BEFORE focus().
  const priorFocus = ownerDocument.activeElement as HTMLElement | null;
  firstEnabled?.focus();

  /** Dismiss on outside click or Escape. */
  let cleaned = false;
  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    const ownsActiveMenu = _activeContextMenuCleanup === cleanup;
    ownerDocument.removeEventListener("mousedown", onOutsideClick, true);
    ownerDocument.removeEventListener("keydown", onMenuKeydown, true);
    menu.remove();
    // Drop menu-item nodes as well as the body attachment so action callbacks
    // cannot remain reachable through a detached menu reference.
    menu.replaceChildren();
    if (ownsActiveMenu) {
      _activeContextMenuCleanup = null;
      _activeContextMenuOwner = null;
    }
    // Restore focus to the element that had it before the menu opened.
    if (ownsActiveMenu && priorFocus?.isConnected && !ownerDocument.querySelector(".modal")) {
      priorFocus.focus({ preventScroll: true });
    }
  }

  function onOutsideClick(e: MouseEvent): void {
    if (!menu.contains(e.target as Node)) {
      menu.remove();
      cleanup();
    } else if (contextDeleteArmed && e.target !== deleteBtn) {
      // Clicking any other menu item resets the delete-armed state.
      contextDeleteArmed = false;
      if (deleteBtn) {
        deleteBtn.textContent = "Delete feature";
        deleteBtn.classList.remove("molbio-seq-context-menu-armed");
      }
    }
  }

  function onMenuKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      const items = Array.from(menu.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
      ));
      if (items.length === 0) return;
      const cur = items.indexOf(ownerDocument.activeElement as HTMLButtonElement);
      let next = 0;
      if (e.key === "End") next = items.length - 1;
      if (e.key === "ArrowDown") next = (cur + 1) % items.length;
      if (e.key === "ArrowUp") next = (cur - 1 + items.length) % items.length;
      items[next]?.focus();
    }
  }

  // Use capture so we intercept before Obsidian's own handlers.
  ownerDocument.addEventListener("mousedown", onOutsideClick, true);
  ownerDocument.addEventListener("keydown", onMenuKeydown, true);

  // Register this menu's cleanup so a subsequent showContextMenu call can invoke it.
  _activeContextMenuCleanup = cleanup;
  _activeContextMenuOwner = ownerRoot ?? null;

  void layout; // suppress unused-variable warning
}

function formatNearestNeighborTmToast(subseq: string): string {
  try {
    const tm = tmNearestNeighbor(subseq);
    const gc = gcContent(subseq, 1, subseq.length);
    return `Tm: ${tm.toFixed(1)} °C · GC ${gc.toFixed(1)}% · ${subseq.length} bp`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Tm error: ${msg}`;
  }
}

function formatSixFrameTranslationFasta(subseq: string): string {
  const len = subseq.length;
  const fwd0 = translate(subseq, { frame: 0 });
  const fwd1 = len > 3 ? translate(subseq, { frame: 1 }) : "";
  const fwd2 = len > 4 ? translate(subseq, { frame: 2 }) : "";
  const rcSel = reverseComplement(subseq);
  const rev0 = translate(rcSel, { frame: 0 });
  const rev1 = len > 3 ? translate(rcSel, { frame: 1 }) : "";
  const rev2 = len > 4 ? translate(rcSel, { frame: 2 }) : "";
  return (
    `> Frame +1\n${fwd0}\n` +
    `> Frame +2\n${fwd1}\n` +
    `> Frame +3\n${fwd2}\n` +
    `> Frame -1\n${rev0}\n` +
    `> Frame -2\n${rev1}\n` +
    `> Frame -3\n${rev2}\n`
  );
}

/**
 * Project a feature onto 0-based inclusive minimap offset intervals within
 * `layout.rangeStart..layout.rangeEnd` (splitting circular origin wraps).
 */
export function minimapFeatureOffsetIntervals(
  feature: Pick<Feature, "start" | "end">,
  layout: Pick<LinearLayout, "rangeStart" | "rangeEnd" | "totalBases"> & { plasmid: Pick<LinearLayout["plasmid"], "length" | "topology"> },
): Array<[number, number]> {
  const plasmidLen = layout.plasmid.length;
  const totalBases = layout.totalBases;
  if (plasmidLen <= 0 || totalBases <= 0) return [];
  const parts = splitCircularInclusiveRange(feature.start, feature.end, plasmidLen);
  const isWrappingRange = layout.plasmid.topology === "circular" && layout.rangeStart > layout.rangeEnd;
  const intervals: Array<[number, number]> = [];
  if (!isWrappingRange) {
    const visStart = layout.rangeStart;
    const visEnd = layout.rangeStart + totalBases - 1;
    for (const part of parts) {
      const s = Math.max(part.start, visStart);
      const e = Math.min(part.end, visEnd);
      if (s <= e) intervals.push([s - layout.rangeStart, e - layout.rangeStart]);
    }
    return intervals;
  }
  const tailLen = plasmidLen - layout.rangeStart + 1;
  for (const part of parts) {
    const ts = Math.max(part.start, layout.rangeStart);
    const te = Math.min(part.end, plasmidLen);
    if (ts <= te) intervals.push([ts - layout.rangeStart, te - layout.rangeStart]);
    const hs = Math.max(part.start, 1);
    const he = Math.min(part.end, layout.rangeEnd);
    if (hs <= he) intervals.push([tailLen + hs - 1, tailLen + he - 1]);
  }
  return intervals;
}
