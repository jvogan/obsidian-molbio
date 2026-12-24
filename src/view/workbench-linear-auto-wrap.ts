/**
 * Geometry model for Workbench sequence row wrapping.
 *
 * A rendered base row contains more than its bases: the shared linear renderer
 * reserves a 6ch coordinate gutter on the left, and one space and the end
 * number's digits on the right. The surrounding Workbench root, wrapper, and
 * scroll viewport also consume a small fixed pixel allowance. Keeping this
 * model pure makes responsive wrapping testable without mounting Obsidian.
 */

export const WORKBENCH_LINEAR_AUTO_WRAP_OPTIONS = [40, 60, 90, 120, 150, 180] as const;
// Ten bases keep a zoomed-in row inside a ~360px side-by-side pane (2x+ zoom
// on a Map-tab split). A 20-base floor forced a horizontal scroll there.
export const WORKBENCH_LINEAR_AUTO_WRAP_MIN = 10;
export const WORKBENCH_LINEAR_AUTO_WRAP_MAX = 180;
export const WORKBENCH_LINEAR_AUTO_WRAP_QUANTUM = 10;

export type WorkbenchLinearAutoWrap = number;

export interface WorkbenchLinearAutoWrapMetrics {
  viewportWidthPx: number;
  zoom: number;
  /** Measured width of one sequence character after zoom, when available. */
  basePitchPx?: number;
  /** Nominal unzoomed sequence font size. Defaults to the Workbench's 12px. */
  baseFontSizePx?: number;
  /** Width/`font-size` estimate for the configured monospace font. */
  monospacePitchRatio?: number;
  /** Root padding, borders, and rounding safety outside the fixed columns. */
  horizontalChromePx?: number;
  /** Fixed coordinate columns outside the bases (6ch left, and a space and the end number's digits right). */
  fixedColumns?: number;
  /** Smallest performance-safe responsive row. */
  minWrap?: number;
  /** Largest DOM-safe responsive row. */
  maxWrap?: number;
  /** Width step used to avoid rerendering for every few resized pixels. */
  quantum?: number;
  fallback?: number;
}

const DEFAULT_SEQUENCE_FONT_SIZE_PX = 12;
const DEFAULT_MONOSPACE_PITCH_RATIO = 0.62;
// `.molbio-seq-root--workbench` contributes 20px of horizontal padding and
// `.molbio-seq-container` contributes 2px. The coordinate gutters themselves
// are already represented by `fixedColumns`; counting them here again makes
// medium panes drop an otherwise fitting tier. A measured letter width needs
// only half a pixel more, because the viewport's width is read in whole pixels;
// an estimated one keeps 2px of rounding safety.
const MEASURED_HORIZONTAL_CHROME_PX = 22.5;
const ESTIMATED_HORIZONTAL_CHROME_PX = 24;
const DEFAULT_FIXED_COLUMNS = 12;

/**
 * Columns a text row needs beside its bases: six before them, then one space
 * and the digits of the longest end number. Its box is five digits wide: a
 * shorter number leaves empty columns that need no room of their own, and a
 * longer one runs past the box and would be cut at the row's edge without it.
 */
export function workbenchTextRowFixedColumns(sequenceLength: number | null | undefined): number {
  const length = finitePositive(sequenceLength ?? undefined);
  if (length === null) return DEFAULT_FIXED_COLUMNS;
  return 7 + String(Math.trunc(length)).length;
}

/**
 * Choose the largest quantized row width whose complete visual row fits.
 *
 * Manual wrapping deliberately keeps a short preset list. Auto-fit instead
 * uses the pane's actual capacity in 10 bp steps: this avoids the conspicuous
 * empty space between presets without turning every resize pixel into a new
 * worker layout/render request.
 */
export function resolveWorkbenchLinearAutoWrap(
  metrics: WorkbenchLinearAutoWrapMetrics,
): number {
  const minWrap = finitePositive(metrics.minWrap) ?? WORKBENCH_LINEAR_AUTO_WRAP_MIN;
  const maxWrap = Math.max(
    minWrap,
    finitePositive(metrics.maxWrap) ?? WORKBENCH_LINEAR_AUTO_WRAP_MAX,
  );
  const quantum = finitePositive(metrics.quantum) ?? WORKBENCH_LINEAR_AUTO_WRAP_QUANTUM;
  const fallback = normalizeFallback(metrics.fallback);

  const viewportWidth = finitePositive(metrics.viewportWidthPx);
  if (viewportWidth === null) return fallback;

  const zoom = finitePositive(metrics.zoom) ?? 1;
  const measuredPitch = finitePositive(metrics.basePitchPx);
  const baseFontSize = finitePositive(metrics.baseFontSizePx) ?? DEFAULT_SEQUENCE_FONT_SIZE_PX;
  const pitchRatio = finitePositive(metrics.monospacePitchRatio) ?? DEFAULT_MONOSPACE_PITCH_RATIO;
  const basePitch = measuredPitch ?? baseFontSize * zoom * pitchRatio;
  const horizontalChrome = finiteNonNegative(metrics.horizontalChromePx)
    ?? (measuredPitch === null ? ESTIMATED_HORIZONTAL_CHROME_PX : MEASURED_HORIZONTAL_CHROME_PX);
  const fixedColumns = finiteNonNegative(metrics.fixedColumns) ?? DEFAULT_FIXED_COLUMNS;
  const availableBaseColumns = Math.floor((viewportWidth - horizontalChrome) / basePitch - fixedColumns);
  const bounded = Math.max(minWrap, Math.min(maxWrap, availableBaseColumns));
  const quantized = Math.floor(bounded / quantum) * quantum;
  return Math.max(minWrap, Math.min(maxWrap, quantized));
}

export interface WorkbenchLinearAutoWrapSelectState {
  autoValue: string;
  resolvedWrap: number;
  mode: "auto" | "manual";
  pendingWrap?: number | null;
}

/**
 * Keep the native Wrap select honest while an async worker swaps layouts.
 * The visible option remains width-stable so a brief worker transition cannot
 * clip the control or move adjacent chrome; aria-busy and the accessible name
 * announce the pending layout until the callback confirms mounted rows.
 */
export function syncWorkbenchLinearAutoWrapSelect(
  select: HTMLSelectElement,
  state: WorkbenchLinearAutoWrapSelectState,
): void {
  const autoOption = Array.from(select.options).find((option) => option.value === state.autoValue);
  const pending = Number.isFinite(state.pendingWrap) ? Math.round(state.pendingWrap as number) : null;
  if (autoOption) {
    autoOption.textContent = `Auto-fit (${pending ?? Math.round(state.resolvedWrap)} bp)`;
  }

  select.dataset.wrapMode = state.mode;
  if (state.mode === "auto") select.value = state.autoValue;
  if (pending === null) {
    delete select.dataset.wrapPending;
    select.removeAttribute("aria-busy");
    select.setAttribute("aria-label", "Linear map row wrapping");
  } else {
    select.dataset.wrapPending = String(pending);
    select.setAttribute("aria-busy", "true");
    select.setAttribute("aria-label", `Linear map row wrapping, updating to ${pending} bp`);
  }
}

function normalizeFallback(raw: number | undefined): number {
  if (Number.isFinite(raw) && (raw as number) > 0) return Math.round(raw as number);
  return WORKBENCH_LINEAR_AUTO_WRAP_OPTIONS[0];
}

function finitePositive(value: number | undefined): number | null {
  return Number.isFinite(value) && (value as number) > 0 ? value as number : null;
}

function finiteNonNegative(value: number | undefined): number | null {
  return Number.isFinite(value) && (value as number) >= 0 ? value as number : null;
}
