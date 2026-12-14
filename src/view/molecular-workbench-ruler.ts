import { mapTextWidth } from "../util/graphemes";
const DEFAULT_RULER_WIDTH_PX = 280;
const TARGET_RULER_LABEL_SPACING_PX = 72;
const RULER_LABEL_MIN_GAP_PX = 8;
// The end label sits this far inside the row end (styles.css `.is-last`).
const RULER_END_INSET_PX = 4;

export interface WorkbenchSequenceRulerTick {
  bp: number;
  label: string;
  leftPercent: number;
  edge: "first" | "middle" | "last";
}

function formatRulerBp(bp: number): string {
  return Math.round(bp).toLocaleString();
}

function estimateRulerLabelWidth(label: string): number {
  return Math.max(8, mapTextWidth(label, 12));
}

function niceCeilingStep(rawStep: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
  const normalized = rawStep / magnitude;
  const multiplier = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return Math.max(1, Math.round(multiplier * magnitude));
}

/**
 * Choose and collision-pack coordinate labels from the rendered width.
 *
 * A 1/2/5 × 10ⁿ step keeps ticks within a readable pixel budget across
 * sequence lengths and pane widths; explicit label-box packing then protects
 * the endpoints from wide formatted numbers.
 */
export function workbenchSequenceRulerTicks(
  sequenceLength: number,
  rulerWidthPx: number,
): { step: number; ticks: WorkbenchSequenceRulerTick[] } {
  const length = Math.max(1, Math.floor(
    Number.isFinite(sequenceLength) ? sequenceLength : 1,
  ));
  const width = Math.max(
    1,
    Number.isFinite(rulerWidthPx) && rulerWidthPx > 0
      ? rulerWidthPx
      : DEFAULT_RULER_WIDTH_PX,
  );
  const widestLabelWidth = estimateRulerLabelWidth(formatRulerBp(length));
  const targetSpacing = Math.max(
    TARGET_RULER_LABEL_SPACING_PX,
    widestLabelWidth + RULER_LABEL_MIN_GAP_PX + 8,
  );
  const intervalBudget = Math.max(1, Math.floor(width / targetSpacing));
  const step = niceCeilingStep(length / intervalBudget);

  const positions = [1];
  for (let bp = step; bp < length; bp += step) positions.push(bp);
  if (length > 1) positions.push(length);

  const candidates = positions.map((bp): WorkbenchSequenceRulerTick & {
    box: { left: number; right: number };
  } => {
    const leftPercent = length <= 1 ? 0 : ((bp - 1) / (length - 1)) * 100;
    const x = (leftPercent / 100) * width;
    const label = formatRulerBp(bp);
    const labelWidth = estimateRulerLabelWidth(label);
    const edge = bp === 1 ? "first" : bp === length ? "last" : "middle";
    const box = edge === "first"
      ? { left: x, right: x + labelWidth }
      : edge === "last"
        ? { left: x - labelWidth - RULER_END_INSET_PX, right: x - RULER_END_INSET_PX }
        : { left: x - labelWidth / 2, right: x + labelWidth / 2 };
    return { bp, label, leftPercent, edge, box };
  });

  const endpoints = candidates.filter((candidate) => candidate.edge !== "middle");
  const placedBoxes = endpoints.map((candidate) => candidate.box);
  const visible = [...endpoints];
  for (const candidate of candidates.filter((entry) => entry.edge === "middle")) {
    const collides = placedBoxes.some((placed) =>
      candidate.box.left < placed.right + RULER_LABEL_MIN_GAP_PX
      && candidate.box.right > placed.left - RULER_LABEL_MIN_GAP_PX,
    );
    if (collides) continue;
    placedBoxes.push(candidate.box);
    visible.push(candidate);
  }

  return {
    step,
    ticks: visible
      .sort((a, b) => a.bp - b.bp)
      .map(({ box: _box, ...tick }) => tick),
  };
}

function measuredRulerWidth(parent: HTMLElement): number {
  return parent.clientWidth
    || parent.getBoundingClientRect().width
    || DEFAULT_RULER_WIDTH_PX;
}

/**
 * Replace only decorative coordinate ticks, preserving the interactive
 * feature and selection layers that share the overview ruler.
 */
export function renderWorkbenchSequenceOverviewRulerTicks(
  parent: HTMLElement,
  sequenceLength: number,
  rulerWidthPx?: number,
): void {
  const width = typeof rulerWidthPx === "number" && Number.isFinite(rulerWidthPx) && rulerWidthPx > 0
    ? rulerWidthPx
    : measuredRulerWidth(parent);

  const { step, ticks } = workbenchSequenceRulerTicks(sequenceLength, width);
  const fingerprint = `${sequenceLength}:${step}:${ticks.map((t) => t.bp).join(",")}`;
  if (
    parent.dataset.rulerTicksFingerprint === fingerprint
    && parent.querySelector(":scope > .molbio-molecular-workbench-ruler-tick") !== null
  ) {
    parent.dataset.rulerMeasuredWidth = String(Math.round(width));
    return;
  }

  parent.querySelectorAll<HTMLElement>(":scope > .molbio-molecular-workbench-ruler-tick")
    .forEach((tick) => tick.remove());

  const featureLayer = parent.querySelector<HTMLElement>(
    ":scope > .molbio-molecular-workbench-ruler-features",
  );
  for (const descriptor of ticks) {
    const tick = parent.ownerDocument.createElement("div");
    tick.className = "molbio-molecular-workbench-ruler-tick";
    tick.setAttribute("aria-hidden", "true");
    tick.dataset.bp = String(descriptor.bp);
    if (descriptor.edge !== "middle") tick.classList.add(`is-${descriptor.edge}`);
    tick.style.left = `${descriptor.leftPercent}%`;
    const label = parent.ownerDocument.createElement("span");
    label.textContent = descriptor.label;
    tick.appendChild(label);
    parent.insertBefore(tick, featureLayer);
  }
  parent.dataset.rulerTickStep = String(step);
  parent.dataset.rulerLabelCount = String(ticks.length);
  parent.dataset.rulerMeasuredWidth = String(Math.round(width));
  parent.dataset.rulerTicksFingerprint = fingerprint;
}

const RULER_FEATURE_SELECTOR = ":scope > .molbio-molecular-workbench-ruler-feature";

/**
 * The overview ruler is one keyboard stop, not one stop per feature bar.
 * Tab lands on the first bar and the arrow keys, Home and End move between
 * bars, so the sequence is one Tab away instead of fifteen. A gene and its CDS
 * that share a name and span draw as one bar; the later bar is the one a
 * pointer hits, so it is the one the keyboard reaches, and the covered copy
 * leaves the tab order and the accessibility tree.
 */
function rulerBarsInPositionOrder(layer: HTMLElement): HTMLElement[] {
  return Array.from(layer.querySelectorAll<HTMLElement>(RULER_FEATURE_SELECTOR))
    .map((bar, index) => ({ bar, index, left: Number.parseFloat(bar.style.left) || 0 }))
    .sort((a, b) => a.left - b.left || a.index - b.index)
    .map((entry) => entry.bar);
}

export function syncWorkbenchRulerFeatureKeyboard(layer: HTMLElement): void {
  const bars = Array.from(layer.querySelectorAll<HTMLElement>(RULER_FEATURE_SELECTOR));
  const lastByKey = new Map<string, HTMLElement>();
  for (const bar of bars) {
    lastByKey.set(`${bar.dataset.featureLabel ?? ""}|${bar.style.left}|${bar.style.width}`, bar);
  }
  const stops = new Set(lastByKey.values());
  let first = true;
  for (const bar of rulerBarsInPositionOrder(layer)) {
    if (!stops.has(bar)) {
      bar.tabIndex = -1;
      bar.setAttribute("aria-hidden", "true");
      bar.dataset.rulerCovered = "true";
      continue;
    }
    bar.removeAttribute("aria-hidden");
    delete bar.dataset.rulerCovered;
    bar.tabIndex = first ? 0 : -1;
    first = false;
  }
  if (layer.dataset.rulerKeyboard === "true") return;
  layer.dataset.rulerKeyboard = "true";
  layer.setAttribute("role", "toolbar");
  layer.setAttribute("aria-label", "Features on the sequence overview");
  layer.addEventListener("keydown", (event: KeyboardEvent) => {
    const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const items = rulerBarsInPositionOrder(layer).filter((bar) => bar.dataset.rulerCovered !== "true");
    if (items.length === 0) return;
    const current = items.indexOf(event.target as HTMLElement);
    const last = items.length - 1;
    const next = event.key === "Home" ? 0
      : event.key === "End" ? last
        : event.key === "ArrowRight" || event.key === "ArrowDown"
          ? (current < 0 ? 0 : Math.min(last, current + 1))
          : (current < 0 ? 0 : Math.max(0, current - 1));
    event.preventDefault();
    event.stopPropagation();
    items.forEach((bar, index) => { bar.tabIndex = index === next ? 0 : -1; });
    items[next]?.focus();
  });
}
