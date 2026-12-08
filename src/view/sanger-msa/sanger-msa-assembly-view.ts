/**
 * sanger-msa-assembly-view.ts — Bottom assembly minimap + draggable scrub bar.
 *
 * Assembly view sticky to the bottom of the MSA block. Shows the full template compressed into a minimap width,
 * with read coverage bars, mismatch ticks, a draggable viewport indicator, and
 * a global ruler at 1000 bp intervals.
 *
 * The scrub bar supports inertial drag and keyboard navigation.
 */

import type { SangerMSADocument, SangerRead } from "../../plasmid/sanger-msa";
import { isAcceptedAlignment, sangerReferenceSegments } from "../../plasmid/sanger-msa";
import { BASE_CELL_PX, readBarHitClip } from "./sanger-msa-layout";
import {
  buildBoundedPositionBins,
  markerBudgetPerLane,
  SANGER_ASSEMBLY_MARKER_TOTAL_BUDGET,
} from "./sanger-msa-dom-budget";

// ─────────────────────────────────────────────────────────────────────────────
// Assembly view heights
// ─────────────────────────────────────────────────────────────────────────────

const READS_ROW_HEIGHT    = 40;   // Read coverage bars (compact / default)
const VIEWPORT_ROW_HEIGHT = 24;   // Draggable viewport indicator / click track
const RULER_ROW_HEIGHT    = 16;   // Global 1000-bp ruler
const RULER_LABEL_HEIGHT  = 16;   // Space for tick labels above the rule line
const RULER_TOTAL_HEIGHT  = RULER_ROW_HEIGHT + RULER_LABEL_HEIGHT;
const FALLBACK_NAME_PANEL_WIDTH = 200;
const MIN_VIEWPORT_TARGET_WIDTH = 24;  // a 24 px pointer target even when the view is a sliver
const MIN_READ_BAR_VISUAL_HEIGHT = 4;
const MAX_READ_BAR_VISUAL_HEIGHT = 8;
const PREFERRED_READ_BAR_HIT_HEIGHT = 14;
let assemblyA11yId = 0;
function setPassiveAssemblyHint(el: HTMLElement, label: string | undefined): void {
  if (!label) return;
  el.dataset.passiveHint = label;
  el.removeAttribute("title");
}

/** Exported for tests. */
export const COMPACT_HEIGHT  = 60;   // viewport + ruler only
export const EXPANDED_HEIGHT = 200;  // read tracks + viewport + ruler

/** Reads-row height when expanded: fills space above viewport + ruler. */
const EXPANDED_READS_H = EXPANDED_HEIGHT - VIEWPORT_ROW_HEIGHT - RULER_TOTAL_HEIGHT;

// ─────────────────────────────────────────────────────────────────────────────
// Stacking algorithm for read bars
// ─────────────────────────────────────────────────────────────────────────────

interface ReadBar {
  readId:   string;
  readIdx:  number;
  startFrac: number;  // 0..1 fraction of template
  endFrac:   number;  // 0..1 fraction of template
  /** Optional pure-helper metadata; production bins the canonical positions lazily. */
  mmFracs?: readonly number[];
  segments?: readonly { startFrac: number; endFrac: number }[];
}

interface StackedBar extends ReadBar {
  row: number;  // visual stacking row (0-based)
}

export interface MismatchDensityBin {
  startFrac: number;
  endFrac: number;
  count: number;
  level: "low" | "med" | "high";
  position: number;
}

/** Assign each read bar to a stacking row (greedy left-to-right). */
export function stackReadBars(bars: ReadBar[]): StackedBar[] {
  const sorted = [...bars].sort((a, b) => a.startFrac - b.startFrac);
  const rowEnds: number[] = []; // rightmost endFrac per row

  return sorted.map(bar => {
    let assignedRow = rowEnds.findIndex(end => end < bar.startFrac - 0.001);
    if (assignedRow === -1) assignedRow = rowEnds.length;
    rowEnds[assignedRow] = bar.endFrac;
    return { ...bar, row: assignedRow };
  });
}

/** One bar per accepted read, with its reference segments as template fractions. */
function assemblyReadBars(doc: SangerMSADocument, templateLen: number): ReadBar[] {
  const bars: ReadBar[] = [];
  for (let i = 0; i < doc.reads.length; i++) {
    const read = doc.reads[i];
    const a    = read.alignment;
    if (read.viewState.hidden || !a || !isAcceptedAlignment(a)) continue;

    const segments = sangerReferenceSegments(a, doc.template).map(({ start, end }) => ({
      startFrac: (start - 1) / templateLen,
      endFrac: end / templateLen,
    }));
    if (segments.length === 0) continue;
    // Reserve one row for the whole read before drawing its segments. A
    // wrapping read occupies both ends of that row, without clipped bars.
    bars.push({
      readId: read.id,
      readIdx: i,
      startFrac: Math.min(...segments.map(segment => segment.startFrac)),
      endFrac: Math.max(...segments.map(segment => segment.endFrac)),
      segments,
    });
  }
  return bars;
}

/**
 * Map template position (1-based) to x-pixel in the assembly content area.
 * assemblyWidth = total px width of the minimap content area.
 */
export function assemblyPosToX(pos: number, templateLen: number, assemblyWidth: number): number {
  return ((pos - 1) / Math.max(1, templateLen)) * assemblyWidth;
}

/** A ruler tick label: 1,250, never "1.25,000". */
export function assemblyRulerLabel(bp: number): string {
  return bp.toLocaleString();
}

export function buildMismatchDensityBins(
  mismatchPositions: Iterable<number>,
  templateLen: number,
  maxBins: number = 180,
): MismatchDensityBin[] {
  if (templateLen <= 0 || maxBins <= 0) return [];

  const binCount = Math.max(1, Math.min(Math.ceil(templateLen), Math.floor(maxBins)));
  const counts = Array.from({ length: binCount }, () => 0);
  const positions = new Uint32Array(binCount);

  for (const rawPos of mismatchPositions) {
    if (!Number.isFinite(rawPos)) continue;
    const pos = Math.max(1, Math.min(templateLen, Math.round(rawPos)));
    const idx = Math.min(binCount - 1, Math.floor(((pos - 1) / templateLen) * binCount));
    if (counts[idx] === 0) positions[idx] = pos;
    counts[idx]++;
  }

  const maxCount = Math.max(0, ...counts);
  if (maxCount === 0) return [];

  return counts.flatMap((count, idx): MismatchDensityBin[] => {
    if (count === 0) return [];
    const ratio = count / maxCount;
    return [{
      position: positions[idx],
      startFrac: idx / binCount,
      endFrac:   (idx + 1) / binCount,
      count,
      level: ratio >= 0.67 ? "high" : ratio >= 0.34 ? "med" : "low",
    }];
  });
}

function getNamePanelWidth(source: HTMLElement): number {
  // The body and the overview resolve the panel width for the pane's width;
  // the root holds only the default.
  const root = source.closest<HTMLElement>(".molbio-smsa-body")
    ?? source.closest<HTMLElement>(".molbio-smsa-assembly-view")
    ?? source.closest<HTMLElement>(".molbio-smsa-root")
    ?? source;
  const measured = root.querySelector(".molbio-smsa-name-panel")?.getBoundingClientRect().width;
  if (measured) return measured;
  const raw = getComputedStyle(root).getPropertyValue("--molbio-smsa-panel-w").trim();
  const width = Number.parseFloat(raw);
  return Number.isFinite(width) && width > 0 ? width : FALLBACK_NAME_PANEL_WIDTH;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public entry
// ─────────────────────────────────────────────────────────────────────────────

export interface AssemblyViewOptions {
  cellPx?: number;
  /** Reads-row height when expanded; defaults to the bar rows, within EXPANDED_HEIGHT. */
  expandedReadsHeight?: number;
  /** Preferred pointer height of each read bar, within its row. */
  readBarHitHeight?: number;
  /**
   * Template positions to mark for each read. Defaults to its substitutions;
   * a trace review also marks inserted and deleted bases.
   */
  differencePositions?: (read: SangerRead) => readonly number[];
  /**
   * Differences to name for each read. Defaults to the number of marked
   * positions; an insertion beside a substitution shares one position.
   */
  differenceCount?: (read: SangerRead) => number;
}

export function renderAssemblyView(
  parent:          HTMLElement,
  doc:             SangerMSADocument,
  scrollEl:        HTMLElement,
  cleanups:        (() => void)[],
  initialExpanded: boolean = true,
  onToggle:        (expanded: boolean) => void = () => {},
  opts:            AssemblyViewOptions = {},
): { destroy: () => void } {
  const templateLen = doc.template?.sequence?.length ?? 0;
  const preferredHitHeight = opts.readBarHitHeight ?? PREFERRED_READ_BAR_HIT_HEIGHT;
  // The reads row is as tall as its bar rows (one pointer target each), set once
  // here so a click never changes the panel height.
  const barRows = Math.max(0, ...stackReadBars(templateLen > 0 ? assemblyReadBars(doc, templateLen) : []).map(bar => bar.row + 1));
  const expandedReadsH = opts.expandedReadsHeight
    ?? (barRows ? Math.min(EXPANDED_READS_H, Math.max(48, 24 + barRows * preferredHitHeight)) : 24);
  const expandedHeight = expandedReadsH + VIEWPORT_ROW_HEIGHT + RULER_TOTAL_HEIGHT;
  const differencePositions = opts.differencePositions
    ?? ((read: SangerRead): readonly number[] => read.alignment?.mismatchPositions ?? []);
  const differenceNoun = opts.differencePositions ? "difference" : "mismatch";
  const differenceNounPlural = opts.differencePositions ? "differences" : "mismatches";

  // Start with the spec-defined heights; ignore the YAML assemblyHeight option
  // because the toggle drives the two discrete states (compact / expanded).
  let isExpanded      = initialExpanded;
  let currentReadsH   = isExpanded ? expandedReadsH : READS_ROW_HEIGHT;
  const initialHeight = isExpanded ? expandedHeight : COMPACT_HEIGHT;

  // ── Container ────────────────────────────────────────────────────────────
  const root = parent.createEl("div", {
    cls:  "molbio-smsa-assembly-view",
    attr: {
      role: "group",
    },
  });
  root.dataset.assemblySummary = `${doc.reads.length} read${doc.reads.length !== 1 ? "s" : ""}; ${templateLen.toLocaleString()} bp`;
  root.style.setProperty("--assembly-height", `${initialHeight}px`);
  if (!isExpanded) root.classList.add("is-compact");

  // ── Left label panel (aligns with name-panel in main tracks) ─────────────
  // Stacked layout (title-row over length subtitle) so the total-bp
  // metadata lives alongside the assembly identity — mirrors the per-read
  // pattern ("Length: N bp") and frees the ruler's right edge of the
  // overlap-prone "BASES N" annotation.
  root.createEl("div", {
    cls:  "molbio-smsa-drag-handle is-template-spacer",
    attr: { "aria-hidden": "true" },
  });
  const labelPanel  = root.createEl("div", { cls: "molbio-smsa-assembly-label-panel" });
  const labelHeader = labelPanel.createEl("div", { cls: "molbio-smsa-assembly-label-header" });
  labelHeader.createEl("span", { cls: "molbio-smsa-assembly-label", text: "Assembly" });
  const a11yId = ++assemblyA11yId;
  const coverageLabel = labelPanel.createEl("span", {
    cls: "molbio-sr-only",
    text: "Assembly read coverage",
    attr: { id: `molbio-smsa-assembly-coverage-label-${a11yId}` },
  });
  const viewportLabel = labelPanel.createEl("span", {
    cls: "molbio-sr-only",
    text: "Assembly viewport",
    attr: { id: `molbio-smsa-assembly-viewport-label-${a11yId}` },
  });
  const viewportInstructions = labelPanel.createEl("span", {
    cls: "molbio-sr-only",
    text: "Drag to scroll. Select the track to jump. Arrow keys move; Page Up and Page Down jump by viewport width.",
    attr: { id: `molbio-smsa-assembly-viewport-help-${a11yId}` },
  });
  const scrollTargetId = scrollEl.id || `molbio-smsa-scroll-${a11yId}`;
  if (!scrollEl.id) scrollEl.id = scrollTargetId;

  // ── Expand / collapse toggle button ───────────────────────────────────────
  const toggleBtn = labelHeader.createEl("button", {
    cls:  "molbio-smsa-assembly-toggle-btn",
    attr: {
      type: "button",
      "aria-label": isExpanded ? "Collapse assembly view" : "Expand assembly view",
      "aria-expanded": String(isExpanded),
      "aria-controls": `molbio-smsa-assembly-coverage-${a11yId}`,
    },
  });
  setPassiveAssemblyHint(toggleBtn, isExpanded ? "Compact - hide read tracks" : "Expand - show read tracks");
  const toggleIcon = toggleBtn.createEl("span", {
    cls:  "molbio-smsa-assembly-toggle-icon",
    text: isExpanded ? "▲" : "▼",
    attr: { "aria-hidden": "true" },
  });

  // ── Length subtitle ─────────────────
  if (templateLen > 0) {
    labelPanel.createEl("span", {
      cls:  "molbio-smsa-assembly-length",
      text: `${templateLen.toLocaleString()} bp`,
    });
  }

  // ── Right map area ────────────────────────────────────────────────────────
  const mapArea = root.createEl("div", { cls: "molbio-smsa-assembly-map" });

  // Reads row
  const readsRow = mapArea.createEl("div", {
    cls: "molbio-smsa-assembly-reads-row",
    attr: {
      id: `molbio-smsa-assembly-coverage-${a11yId}`,
      role: "group",
      "aria-labelledby": coverageLabel.id,
    },
  });
  readsRow.style.height = `${currentReadsH}px`;
  readsRow.style.flexBasis = `${currentReadsH}px`;

  // Viewport indicator row
  const vpRow = mapArea.createEl("div", {
    cls: "molbio-smsa-assembly-viewport-row",
  });
  vpRow.style.height = `${VIEWPORT_ROW_HEIGHT}px`;

  // Viewport indicator div (draggable)
  const vpIndicator = vpRow.createEl("div", {
    cls:  "molbio-smsa-assembly-viewport",
    attr: {
      role:        "scrollbar",
      "aria-orientation": "horizontal",
      "aria-controls": scrollTargetId,
      "aria-labelledby": viewportLabel.id,
      "aria-describedby": viewportInstructions.id,
      tabindex:    "0",
    },
  });

  // Ruler row
  const rulerRow = mapArea.createEl("div", {
    cls: "molbio-smsa-assembly-ruler",
    attr: { "aria-hidden": "true" },
  });
  rulerRow.style.height = `${RULER_TOTAL_HEIGHT}px`;

  // ── Lazy state ────────────────────────────────────────────────────────────
  // We defer the actual rendering until we can measure the map area width.
  // Use ResizeObserver to handle initial layout and window-size changes.

  let lastAssemblyWidth = 0;
  let lastScrollWidth   = 0;
  let inertialRaf       = 0;   // requestAnimationFrame id for inertial drag
  let viewportUpdateRaf = 0;   // coalesce scroll-driven minimap updates
  let velocity          = 0;   // px/frame for inertial momentum
  const activeMoveCancelers = new Set<() => void>();

  function getAssemblyWidth(): number {
    // mapArea.clientWidth includes its inline padding, while the positioned
    // coverage, viewport, and ruler rows live in the content box. Measuring
    // the row itself prevents every right-edge marker from overshooting by the
    // padding width in narrow panes.
    return vpRow.clientWidth
      || readsRow.clientWidth
      || rulerRow.clientWidth
      || mapArea.clientWidth
      || mapArea.offsetWidth
      || 400;
  }

  function scheduleViewportIndicatorUpdate(): void {
    if (viewportUpdateRaf) return;
    viewportUpdateRaf = requestAnimationFrame(() => {
      viewportUpdateRaf = 0;
      updateViewportIndicator();
    });
  }

  function cancelViewportIndicatorUpdate(): void {
    if (!viewportUpdateRaf) return;
    cancelAnimationFrame(viewportUpdateRaf);
    viewportUpdateRaf = 0;
  }

  function cancelActiveMoveFrames(): void {
    for (const cancel of activeMoveCancelers) cancel();
    activeMoveCancelers.clear();
  }

  // ── Render read bars ──────────────────────────────────────────────────────
  function renderReadBars(assemblyWidth: number): void {
    readsRow.empty();
    if (templateLen === 0) return;

    const bars = assemblyReadBars(doc, templateLen);

    const allMismatchPositions = (function* (): Generator<number> {
      for (const read of doc.reads) {
        if (read.viewState.hidden || !isAcceptedAlignment(read.alignment)) continue;
        yield* differencePositions(read);
      }
    })();
    const densityBins = buildMismatchDensityBins(allMismatchPositions, templateLen);
    const rugHeight = Math.min(12, Math.max(7, Math.floor(currentReadsH * 0.16)));
    const rug = readsRow.createEl("div", {
      cls: "molbio-smsa-assembly-mismatch-rug",
      attr: { role: "group" },
    });
    setPassiveAssemblyHint(rug, densityBins.length > 0
      ? `${opts.differencePositions ? "Difference" : "Mismatch"} density across all reads`
      : `No ${differenceNounPlural} detected`);
    rug.style.width = `${assemblyWidth}px`;
    rug.style.height = `${rugHeight}px`;
    for (const bin of densityBins) {
      const seg = rug.createEl("button", {
        cls: `molbio-smsa-assembly-mismatch-bin is-${bin.level}`,
        attr: {
          type: "button", tabindex: "-1", "aria-label": `Jump to difference at ${bin.position}`,
          "data-count": String(bin.count),
        },
      });
      seg.addEventListener("click", () => {
        scrollToTemplatePos(bin.position, scrollEl, opts.cellPx);
        const win = parent.ownerDocument.defaultView;
        if (win) parent.dispatchEvent(new win.CustomEvent("molbio-smsa-select-position", { bubbles: true, detail: { pos: bin.position } }));
      });
      seg.style.left = `${bin.startFrac * assemblyWidth}px`;
      seg.style.width = `${Math.max(2, (bin.endFrac - bin.startFrac) * assemblyWidth)}px`;
    }

    const stacked = stackReadBars(bars).flatMap(bar =>
      bar.segments!.map(segment => ({ ...bar, ...segment })));
    const rowCount = Math.max(1, ...stacked.map(b => b.row + 1));
    const barTopInset = rugHeight + 5;
    const usableReadsH = Math.max(6, currentReadsH - barTopInset - 2);
    const visualBarHeight = Math.max(
      MIN_READ_BAR_VISUAL_HEIGHT,
      Math.min(MAX_READ_BAR_VISUAL_HEIGHT, Math.floor(usableReadsH / rowCount)),
    );
    const rowStep = Math.max(visualBarHeight + 1, Math.floor(usableReadsH / rowCount));
    for (let barIndex = 0; barIndex < stacked.length; barIndex++) {
      const bar = stacked[barIndex];
      const mismatchMarkerBudget = markerBudgetPerLane(
        SANGER_ASSEMBLY_MARKER_TOTAL_BUDGET,
        Math.max(1, stacked.length),
        180,
        barIndex,
      );
      const read = doc.reads[bar.readIdx];
      const readName = read?.name ?? `Read ${bar.readIdx + 1}`;
      const mismatchPositions = read ? differencePositions(read) : [];
      const mismatchCount = read && opts.differenceCount ? opts.differenceCount(read) : mismatchPositions.length;
      const countLabel = `${mismatchCount} ${mismatchCount === 1 ? differenceNoun : differenceNounPlural}`;
      const rangeLabel = sangerReferenceSegments(read.alignment, doc.template)
        .map(({ start, end }) => `${start}–${end}`).join(" and ");
      const readCoverage = Number.isFinite(read?.alignment.readCoverage)
        ? Math.max(0, Math.min(1, read.alignment.readCoverage))
        : 0;
      const coverageSufficient = read?.alignment.coverageSufficient !== false;
      const x = bar.startFrac * assemblyWidth;
      const w = Math.min(assemblyWidth - x, Math.max(2, (bar.endFrac - bar.startFrac) * assemblyWidth));
      const slotY = barTopInset + bar.row * rowStep;
      // Keep dense stacks compact while giving common 1–8 row assemblies a
      // forgiving pointer target. The visible bar remains centered inside the
      // larger semantic button, so the overview does not become visually loud.
      const hitHeight = Math.max(visualBarHeight, Math.min(preferredHitHeight, rowStep));
      // Allocate every row from the same slot origin. Clamping only the first
      // expanded target shifts it into its neighbour's slot.
      const hitPad = (hitHeight - visualBarHeight) / 2;
      // The pointer box is always the preferred height; rows closer than that
      // clip each other at the midpoint, so a click reaches the nearer read.
      const boxHeight = Math.max(visualBarHeight, preferredHitHeight);

      const barEl = readsRow.createEl("button", {
        cls:  `molbio-smsa-assembly-read-bar${mismatchCount >= 4 || !coverageSufficient ? " is-mismatch-heavy" : ""}`,
        attr: {
          type: "button",
          "data-read-id": bar.readId,
          "data-mismatch-count": String(mismatchCount),
          "data-coverage-sufficient": String(coverageSufficient),
          "aria-label": `Select ${readName}; ${countLabel}; reference ${rangeLabel}; ${(readCoverage * 100).toFixed(1)}% read coverage${coverageSufficient ? "" : "; insufficient for confirmation"}`,
        },
      });
      setPassiveAssemblyHint(
        barEl,
        `${readName} · ${rangeLabel} · ${countLabel} · ${(readCoverage * 100).toFixed(1)}% read coverage${coverageSufficient ? "" : " · insufficient"}`,
      );
      barEl.style.left   = `${x}px`;
      barEl.style.top    = `${slotY + hitPad}px`;
      barEl.style.width  = `${w}px`;
      barEl.style.height = `${visualBarHeight}px`;
      barEl.style.setProperty("--molbio-smsa-cov-hit-pad", `${(boxHeight - visualBarHeight) / 2}px`);
      if (rowCount > 1) {
        barEl.style.setProperty("--molbio-smsa-cov-hit-clip", readBarHitClip(
          bar.row > 0 ? rowStep : null,
          bar.row < rowCount - 1 ? rowStep : null,
          boxHeight,
        ));
      }
      barEl.style.setProperty("--molbio-smsa-assembly-bar-h", `${visualBarHeight}px`);
      barEl.createEl("span", { cls: "molbio-smsa-bar-hit", attr: { "aria-hidden": "true" } });

      // Mismatch ticks: preserve one exact mark per mismatch for ordinary
      // reads, then aggregate into a bounded density strip for dense inputs.
      const mismatchFractions = (function* (): Generator<number> {
        for (const position of mismatchPositions) {
          yield (position - 1) / Math.max(1, templateLen);
        }
      })();
      const mismatchBins = buildBoundedPositionBins(
        mismatchFractions,
        Math.max(0, bar.startFrac),
        Math.min(1, bar.endFrac),
        mismatchMarkerBudget,
      );
      for (const bin of mismatchBins) {
        const mmX = bin.start * assemblyWidth - x;
        const mmEndX = bin.end * assemblyWidth - x;
        if (mmEndX < 0 || mmX > w) continue;
        const tick = barEl.createEl("span", {
          cls: "molbio-smsa-assembly-mm-tick",
          attr: {
            "data-count": String(bin.count),
            "data-range-start": String(bin.start),
            "data-range-end": String(bin.end),
          },
        });
        tick.style.left   = `${Math.max(0, mmX)}px`;
        tick.style.width  = `${Math.max(1, Math.min(w, mmEndX + 1) - Math.max(0, mmX))}px`;
        tick.addEventListener("click", event => {
          event.stopPropagation();
          const pos = Math.round(bin.representative * templateLen) + 1;
          scrollToTemplatePos(pos, scrollEl, opts.cellPx);
          const win = parent.ownerDocument.defaultView;
          if (win) parent.dispatchEvent(new win.CustomEvent("molbio-smsa-select-position", { bubbles: true, detail: { pos, readId: bar.readId } }));
        });
        tick.style.height = `${visualBarHeight}px`;
        setPassiveAssemblyHint(
          tick,
          bin.exact
            ? (opts.differencePositions ? "Difference" : "Mismatch")
            : `${bin.count.toLocaleString()} ${differenceNounPlural} in this overview segment`,
        );
      }

      // Hover: highlight corresponding read track in main body
      barEl.addEventListener("mouseenter", () => {
        barEl.classList.add("is-hovered");
        const track = scrollEl.querySelector<HTMLElement>(
          `[data-read-id="${CSS.escape(bar.readId)}"]`
        );
        if (track) track.classList.add("is-hovered");
      });
      barEl.addEventListener("mouseleave", () => {
        barEl.classList.remove("is-hovered");
        const track = scrollEl.querySelector<HTMLElement>(
          `[data-read-id="${CSS.escape(bar.readId)}"]`
        );
        if (track) track.classList.remove("is-hovered");
      });

      const activateBar = (): void => {
        const a = doc.reads[bar.readIdx]?.alignment;
        if (!a || a.templateStart <= 0) return;
        scrollToTemplatePos(Math.round(bar.startFrac * templateLen) + 1, scrollEl, opts.cellPx);
      };

      // Activate: scroll main body to this read's position
      barEl.addEventListener("click", (e) => {
        e.stopPropagation();
        activateBar();
      });
    }
  }

  // ── Render ruler ──────────────────────────────────────────────────────────
  function renderRuler(assemblyWidth: number): void {
    rulerRow.empty();
    if (templateLen === 0 || assemblyWidth === 0) return;

    const minSpacingPx = 40; // minimum px between labels
    const bpPerPx = templateLen / assemblyWidth;
    // Pick smallest candidate that gives >= minSpacingPx spacing AND fits within template
    const candidates = [10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 50000];
    let tickInterval = 0;
    for (const c of candidates) {
      if (c <= templateLen && c / bpPerPx >= minSpacingPx) {
        tickInterval = c;
        break;
      }
    }
    // Fallback: divide template into 3 evenly-spaced sections
    if (tickInterval === 0 && templateLen > 0) {
      tickInterval = Math.ceil(templateLen / 3);
    }

    // Draw ticks
    let bp = tickInterval;
    while (bp <= templateLen) {
      const x = (bp / templateLen) * assemblyWidth;
      const tick = rulerRow.createEl("div", { cls: "molbio-smsa-assembly-ruler-tick" });
      tick.style.left = `${x}px`;
      if (bp === templateLen) tick.classList.add("is-endpoint");

      const label = tick.createEl("span", {
        cls:  "molbio-smsa-assembly-ruler-label",
        text: assemblyRulerLabel(bp),
      });
      void label;

      bp += tickInterval;
    }

    // The total-length ("BASES N") annotation lives in the left label panel (see
    // labelPanel setup): inside the ruler at right:2 it collided with the
    // rightmost tick number (e.g. "300" vs "BASES 309").
  }

  // ── Viewport indicator position ───────────────────────────────────────────

  function updateViewportIndicator(): void {
    const assemblyWidth = getAssemblyWidth();
    if (assemblyWidth === 0) return;

    const sw = scrollEl.scrollWidth;
    const cw = scrollEl.clientWidth;
    if (sw === 0) return;

    const sl = scrollEl.scrollLeft;

    // Indicator position as fraction of assembly width
    const widthFrac = Math.min(1, cw / sw);

    const indicatorWidth = Math.min(
      assemblyWidth,
      Math.max(MIN_VIEWPORT_TARGET_WIDTH, widthFrac * assemblyWidth),
    );
    const maxIndicatorLeft = Math.max(0, assemblyWidth - indicatorWidth);
    const maxScrollLeft = Math.max(0, sw - cw);
    const scrollProgress = maxScrollLeft > 0 ? sl / maxScrollLeft : 0;
    const indicatorLeft = Math.max(0, Math.min(maxIndicatorLeft, scrollProgress * maxIndicatorLeft));

    vpIndicator.style.left  = `${indicatorLeft}px`;
    vpIndicator.style.width = `${indicatorWidth}px`;

    // Update aria values
    vpIndicator.setAttribute("aria-valuenow", String(Math.round(sl)));
    vpIndicator.setAttribute("aria-valuemin", "0");
    vpIndicator.setAttribute("aria-valuemax", String(Math.max(0, maxScrollLeft)));
  }

  // ── Dragging the viewport indicator ──────────────────────────────────────

  function startIndicatorDrag(startX: number): void {
    const startIndicatorLeft = parseFloat(vpIndicator.style.left) || 0;
    const assemblyWidth = getAssemblyWidth();
    const sw = scrollEl.scrollWidth;

    // Cancel any in-flight inertia
    if (inertialRaf) {
      cancelAnimationFrame(inertialRaf);
      inertialRaf = 0;
    }
    velocity = 0;

    let prevX = startX;
    let lastDx = 0;
    let pendingX: number | null = null;
    let moveRaf = 0;

    document.body.style.setProperty("--assembly-drag-cursor", "grabbing");
    vpIndicator.classList.add("is-dragging");

    function applyMove(ex: number): void {
      const dx = ex - startX;
      lastDx = ex - prevX;
      prevX = ex;

      const indicatorWidth = parseFloat(vpIndicator.style.width) || MIN_VIEWPORT_TARGET_WIDTH;
      const maxIndicatorLeft = Math.max(0, assemblyWidth - indicatorWidth);
      const newLeft = Math.max(0, Math.min(maxIndicatorLeft, startIndicatorLeft + dx));
      const maxScrollLeft = Math.max(0, sw - scrollEl.clientWidth);
      const fraction = maxIndicatorLeft > 0 ? newLeft / maxIndicatorLeft : 0;
      scrollEl.scrollLeft = fraction * maxScrollLeft;
    }

    function scheduleMove(ex: number): void {
      pendingX = ex;
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        const latestX = pendingX;
        pendingX = null;
        if (latestX != null) applyMove(latestX);
      });
    }

    function flushMove(): void {
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      const latestX = pendingX;
      pendingX = null;
      if (latestX != null) applyMove(latestX);
    }

    function cancelMove(): void {
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      pendingX = null;
    }
    activeMoveCancelers.add(cancelMove);

    function onMouseMove(e: MouseEvent): void { scheduleMove(e.clientX); }
    function onTouchMove(e: TouchEvent): void {
      if (e.touches.length > 0) scheduleMove(e.touches[0].clientX);
    }

    function onEnd(): void {
      flushMove();
      activeMoveCancelers.delete(cancelMove);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("mouseup",   onEnd);
      document.removeEventListener("touchend",  onEnd);
      document.body.style.removeProperty("--assembly-drag-cursor");
      vpIndicator.classList.remove("is-dragging");

      // Inertial momentum, disabled for reduced motion.
      velocity = lastDx;
      if (!prefersReducedMotion() && Math.abs(velocity) > 0.5) {
        applyInertia();
      }
    }

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("touchmove", onTouchMove, { passive: true });
    document.addEventListener("mouseup",   onEnd);
    document.addEventListener("touchend",  onEnd);

    cleanups.push(() => {
      activeMoveCancelers.delete(cancelMove);
      cancelMove();
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("mouseup",   onEnd);
      document.removeEventListener("touchend",  onEnd);
    });
  }

  function applyInertia(): void {
    inertialRaf = requestAnimationFrame(() => {
      velocity *= 0.88; // decay factor
      if (Math.abs(velocity) < 0.3) {
        velocity = 0;
        inertialRaf = 0;
        return;
      }

      const assemblyWidth = getAssemblyWidth();
      const sw = scrollEl.scrollWidth;
      const currentLeft = parseFloat(vpIndicator.style.left) || 0;
      const indicatorWidth = parseFloat(vpIndicator.style.width) || MIN_VIEWPORT_TARGET_WIDTH;
      const maxIndicatorLeft = Math.max(0, assemblyWidth - indicatorWidth);
      const newLeft = Math.max(0, Math.min(maxIndicatorLeft, currentLeft + velocity));
      const maxScrollLeft = Math.max(0, sw - scrollEl.clientWidth);
      scrollEl.scrollLeft = maxIndicatorLeft > 0
        ? (newLeft / maxIndicatorLeft) * maxScrollLeft
        : 0;
      applyInertia();
    });
  }

  vpIndicator.addEventListener("mousedown", (e: MouseEvent) => {
    e.preventDefault();
    startIndicatorDrag(e.clientX);
  });
  vpIndicator.addEventListener("touchstart", (e: TouchEvent) => {
    if (e.touches.length > 0) {
      e.preventDefault();
      startIndicatorDrag(e.touches[0].clientX);
    }
  }, { passive: false });

  // ── Click outside indicator → snap ───────────────────────────────────────

  vpRow.addEventListener("click", (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest(".molbio-smsa-assembly-viewport")) return;
    const rect = vpRow.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const assemblyWidth = getAssemblyWidth();
    const indicatorWidth = parseFloat(vpIndicator.style.width) || 20;
    // Center the indicator on the click
    const newLeft = Math.max(0, Math.min(assemblyWidth - indicatorWidth, clickX - indicatorWidth / 2));
    const maxIndicatorLeft = Math.max(0, assemblyWidth - indicatorWidth);
    const fraction = maxIndicatorLeft > 0 ? newLeft / maxIndicatorLeft : 0;
    const maxScrollLeft = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
    scrollEl.scrollTo({
      left: fraction * maxScrollLeft,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  });

  // ── Keyboard navigation on viewport indicator ─────────────────────────────

  vpIndicator.addEventListener("keydown", (e: KeyboardEvent) => {
    const assemblyWidth = getAssemblyWidth();
    const sw = scrollEl.scrollWidth;
    const cw = scrollEl.clientWidth;
    const maxLeft = sw - cw;

    let dx = 0;
    if (e.key === "ArrowLeft")  dx = -(sw / assemblyWidth) * 8;
    if (e.key === "ArrowRight") dx =  (sw / assemblyWidth) * 8;
    if (e.key === "PageUp")     dx = -cw;
    if (e.key === "PageDown")   dx =  cw;
    if (dx !== 0) {
      e.preventDefault();
      scrollEl.scrollLeft = Math.max(0, Math.min(maxLeft, scrollEl.scrollLeft + dx));
    }
  });

  // ── Shift+drag: snap to nearest mismatch ─────────────────────────────────

  vpRow.addEventListener("click", (e: MouseEvent) => {
    if (!e.shiftKey) return;
    if (!(e.target as HTMLElement).closest(".molbio-smsa-assembly-viewport")) return;
    e.preventDefault();
    const assemblyWidth = getAssemblyWidth();
    const clickFrac = (e.clientX - vpRow.getBoundingClientRect().left) / assemblyWidth;
    const clickPos  = Math.round(clickFrac * templateLen);

    // Stream the nearest coordinate; retaining a second all-read mismatch
    // array can otherwise dominate the assembly view at the accepted envelope.
    let nearest: number | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const read of doc.reads) {
      for (const pos of differencePositions(read)) {
        const distance = Math.abs(pos - clickPos);
        if (distance >= nearestDistance) continue;
        nearest = pos;
        nearestDistance = distance;
      }
    }
    if (nearest === null) return;
    scrollToTemplatePos(nearest, scrollEl, opts.cellPx);
  });

  // ── Listen to scrollEl scroll events ─────────────────────────────────────

  const onScroll = () => scheduleViewportIndicatorUpdate();
  scrollEl.addEventListener("scroll", onScroll, { passive: true });
  cleanups.push(() => {
    cancelViewportIndicatorUpdate();
    scrollEl.removeEventListener("scroll", onScroll);
  });

  // ── Expand / collapse toggle ──────────────────────────────────────────────

  function applyExpandedState(expanded: boolean): void {
    isExpanded    = expanded;
    currentReadsH = expanded ? expandedReadsH : READS_ROW_HEIGHT;

    root.style.setProperty("--assembly-height", `${expanded ? expandedHeight : COMPACT_HEIGHT}px`);
    root.classList.toggle("is-compact", !expanded);

    readsRow.style.height = `${currentReadsH}px`;
    readsRow.style.flexBasis = `${currentReadsH}px`;

    toggleBtn.setAttribute("aria-label",   expanded ? "Collapse assembly view" : "Expand assembly view");
    toggleBtn.setAttribute("aria-expanded", String(expanded));
    setPassiveAssemblyHint(toggleBtn, expanded ? "Compact - hide read tracks" : "Expand - show read tracks");
    toggleIcon.textContent = expanded ? "▲" : "▼";

    if (expanded) {
      const w = getAssemblyWidth();
      renderReadBars(w);
    }

    onToggle(expanded);
  }

  toggleBtn.addEventListener("click", () => applyExpandedState(!isExpanded));

  // ── ResizeObserver for layout changes ────────────────────────────────────

  const ro = new ResizeObserver(() => {
    const w = getAssemblyWidth();
    const sw = scrollEl.scrollWidth;
    if (w !== lastAssemblyWidth || sw !== lastScrollWidth) {
      lastAssemblyWidth = w;
      lastScrollWidth   = sw;
      renderReadBars(w);
      renderRuler(w);
      updateViewportIndicator();
    }
  });
  ro.observe(mapArea);
  ro.observe(scrollEl);
  cleanups.push(() => ro.disconnect());

  // ── Initial render ────────────────────────────────────────────────────────
  // Use rAF so the browser has laid out the elements and we get real widths.
  requestAnimationFrame(() => {
    const w = getAssemblyWidth();
    lastAssemblyWidth = w;
    lastScrollWidth   = scrollEl.scrollWidth;
    renderReadBars(w);
    renderRuler(w);
    updateViewportIndicator();
  });

  // ── Sync mismatch highlight from main view ────────────────────────────────
  // When the user jumps to a mismatch in the main view, pulse the nearest
  // read bar tick in the assembly view.
  function highlightMismatch(pos: number): void {
    const assemblyWidth = getAssemblyWidth();
    const x = ((pos - 1) / Math.max(1, templateLen)) * assemblyWidth;
    // Flash a temporary pulse marker on the viewport indicator track
    const pulse = vpRow.createEl("div", { cls: "molbio-smsa-assembly-mm-pulse" });
    pulse.style.left = `${x}px`;
    setTimeout(() => pulse.remove(), 600);
  }
  // Expose so header mismatch nav can call it
  (scrollEl as any).__assemblyHighlightMismatch = highlightMismatch;
  cleanups.push(() => { delete (scrollEl as any).__assemblyHighlightMismatch; });

  return {
    destroy: () => {
      ro.disconnect();
      scrollEl.removeEventListener("scroll", onScroll);
      cancelActiveMoveFrames();
      cancelViewportIndicatorUpdate();
      cancelAnimationFrame(inertialRaf);
      root.remove();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function scrollToTemplatePos(
  templatePos: number,
  scrollEl:    HTMLElement,
  cellPx = BASE_CELL_PX,
): void {
  const seqViewportW = Math.max(1, scrollEl.clientWidth - getNamePanelWidth(scrollEl));
  scrollEl.scrollLeft = Math.max(0, (templatePos - 1) * cellPx - seqViewportW / 2);
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
