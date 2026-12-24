import { formatAmbiguousPositions, msaCompareResidues, type MsaConservationAlphabet } from "./msa-conservation";
/**
 * alignment-render.ts — Pure DOM renderer for sequence alignment results.
 *
 * Zero Obsidian imports. Accepts an AlignmentResult and renders it into
 * a DOM container using structured HTML elements and CSS classes.
 *
 * CSS classes emitted (styled via styles.css or a consumer stylesheet):
 *   .molbio-align-stats      — summary bar at the top
 *   .molbio-align-row        — one block of 3 lines (A / indicators / B)
 *   .molbio-align-pos        — position number column
 *   .molbio-align-seq        — the actual sequence span inside a row line
 *   Matching bases stay plain, without a colour class.
 *   .molbio-align-mismatch   — red background on mismatched bases
 *   .molbio-align-gap        — gray background on gap characters
 *   .molbio-align-indicator  — match-indicator line (|, ·, space)
 */

import { pairwiseComparedPositions, type AlignmentResult } from "./align";
import { alignmentSourcePositionB, circularPairwiseRotationNote } from "./circular-pairwise-alignment";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface AlignmentRenderOptions {
  /** Bases per line in the alignment display. Default: 60. */
  basesPerLine?: number;
  /** Show position numbers on the sides. Default: true. */
  showPositions?: boolean;
  /** Source names for the A and B rows; omitted by Sanger consumers. */
  labels?: { a: string; b: string };
  /** B crossed the origin before its displayed endpoint was wrapped. */
  crossesOriginB?: boolean;
}

/** Keep equal source names/basenames distinct with the shortest parent suffix. */
export function alignmentRowLabels(
  a: { name: string; path?: string },
  b: { name: string; path?: string },
): { a: string; b: string } {
  if (!a.path || !b.path || a.path === b.path) return { a: a.name, b: b.name };
  const partsA = a.path.split("/");
  const partsB = b.path.split("/");
  const basenameA = partsA.pop();
  const basenameB = partsB.pop();
  if (a.name !== b.name && basenameA !== basenameB) return { a: a.name, b: b.name };
  for (let depth = 1; depth <= Math.max(partsA.length, partsB.length, 1); depth++) {
    const parentA = partsA.slice(-depth).join("/") || "Vault root";
    const parentB = partsB.slice(-depth).join("/") || "Vault root";
    if (parentA !== parentB) return { a: `${a.name} — ${parentA}`, b: `${b.name} — ${parentB}` };
  }
  // Different filenames in the same folder can still have equal record names.
  return { a: `${a.name} — ${a.path}`, b: `${b.name} — ${b.path}` };
}

export type SourceAlignmentResult = AlignmentResult & {
  circularALength?: number;
  reverseWrappedB?: boolean;
};

/** Map a running one-based coordinate into a circular source. */
export function alignmentSourcePosition(position: number, length?: number): number {
  return length && position > 0 ? ((position - 1) % length) + 1 : position;
}

/** Translate spans from extracted regions back to source coordinates. */
export function offsetAlignmentResultCoordinates(
  result: AlignmentResult,
  offsetA = 0,
  offsetB = 0,
  circular: Pick<SourceAlignmentResult, "circularALength" | "circularBLength" | "reverseWrappedB"> = {},
): SourceAlignmentResult {
  const { circularALength, circularBLength = result.circularBLength, reverseWrappedB } = circular;
  const coordinate = (value: number | undefined, offset: number, length?: number): number | undefined =>
    typeof value === "number" && value > 0 ? alignmentSourcePosition(value + offset, length) : value;
  const coordinateB = (value?: number): number | undefined =>
    reverseWrappedB && circularBLength && value && value > 0
      ? alignmentSourcePosition(offsetB + circularBLength - value, circularBLength)
      : coordinate(value, offsetB, circularBLength);
  return {
    ...result,
    ...(circularALength ? { circularALength } : {}),
    ...(circularBLength ? { circularBLength } : {}),
    ...(reverseWrappedB ? { reverseWrappedB } : {}),
    startA: coordinate(result.startA, offsetA, circularALength),
    endA: coordinate(result.endA, offsetA, circularALength),
    startB: coordinateB(result.startB),
    endB: coordinateB(result.endB),
  };
}

export function reverseWrappedAlignmentPosition(start: number, position: number, length: number): number {
  return alignmentSourcePosition(start + length + 1 - position, length);
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a single <span> for one aligned character, carrying the
 * appropriate CSS class.
 */
function charSpan(doc: Document, ch: string, cls: string): HTMLElement {
  const span = doc.createElement("span");
  span.className = cls;
  span.textContent = ch;
  return span;
}

/**
 * Build the match-indicator character for a position:
 *   '|'  — identical
 *   '·'  — mismatch
 *   ' '  — gap in either sequence
 */
function indicatorChar(a: string, b: string, alphabet: MsaConservationAlphabet): string {
  if (a === "-" || b === "-") return " ";
  const comparison = msaCompareResidues(a, b, alphabet);
  return comparison === null ? " " : comparison ? "|" : "·";
}

/** Remove all children from a DOM element (safe alternative to innerHTML = ""). */
function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Per-container result cache (for live chunk-size reflow)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Stores the last-rendered AlignmentResult + options for each container so
 * reapplyAlignmentContainers() can re-render live when the chunk-size setting
 * changes without re-running the O(N²) alignment.
 */
const alignmentCache = new WeakMap<
  HTMLElement,
  { result: SourceAlignmentResult; opts: AlignmentRenderOptions }
>();

/**
 * Re-render all currently-mounted alignment containers (those with the
 * `.molbio-alignment` class that are present in the document) using a new
 * basesPerLine value. Safe to call on every slider tick.
 */
export function reapplyAlignmentContainers(basesPerLine: number): void {
  document.querySelectorAll<HTMLElement>(".molbio-alignment").forEach((el) => {
    const cached = alignmentCache.get(el);
    if (cached) {
      renderAlignment(el, cached.result, { ...cached.opts, basesPerLine });
    }
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render an alignment result into a DOM container.
 *
 * Creates:
 *   1. A stats bar (score, identity %, gaps).
 *   2. Multi-line block display: seq A / indicators / seq B, with
 *      position numbers on the left and right of each line.
 *   3. Color coding via CSS classes (no inline styles).
 */
export function renderAlignment(
  container: HTMLElement,
  result: SourceAlignmentResult,
  opts?: AlignmentRenderOptions,
): void {
  const requestedBasesPerLine = opts?.basesPerLine ?? 60;
  const basesPerLine = Number.isFinite(requestedBasesPerLine)
    ? Math.max(1, Math.trunc(requestedBasesPerLine))
    : 60;
  const showPositions = opts?.showPositions ?? true;
  const labels = opts?.labels;
  const nameWidth = labels ? Math.min(16, Math.max([...labels.a].length, [...labels.b].length)) : 0;

  // Obtain the owning document from the container
  const doc = container.ownerDocument;

  // Clear any previous content using safe DOM removal
  clearElement(container);
  container.classList.add("molbio-alignment");

  // ── Stats bar ─────────────────────────────────────────────────────────────
  const stats = doc.createElement("div");
  stats.className = "molbio-align-stats";

  const comparedPositions = pairwiseComparedPositions(result);
  const identPct = comparedPositions > 0 ? (result.identity * 100).toFixed(1) : null;
  const matchCount = Math.round(result.identity * comparedPositions);
  const gapPercent = result.alignmentLength > 0
    ? ` (${((result.gaps / result.alignmentLength) * 100).toFixed(1)}%)`
    : "";

  // Identity bar
  if (identPct !== null) {
    const bar = doc.createElement("div");
    bar.className = "molbio-align-identity-bar";
    const fill = doc.createElement("div");
    fill.className = "molbio-align-identity-fill";
    fill.style.width = identPct + "%";
    bar.appendChild(fill);
    stats.appendChild(bar);
  }

  const chipRow = doc.createElement("div");
  const addStatChip = (label: string, strongValue: string, suffix = "") => {
    const chip = doc.createElement("span");
    chip.className = "molbio-align-stat-chip";
    chip.appendChild(doc.createTextNode(`${label} `));
    const strong = doc.createElement("strong");
    strong.textContent = strongValue;
    chip.appendChild(strong);
    if (suffix) chip.appendChild(doc.createTextNode(suffix));
    if (chipRow.childNodes.length > 0) chipRow.appendChild(doc.createTextNode(" · "));
    chipRow.appendChild(chip);
  };
  const count = (value: number): string => value.toLocaleString("en-US");
  addStatChip("Score", count(result.score));
  const compareCount = identPct === null ? "" : ` (${count(matchCount)}/${count(comparedPositions)})`;
  addStatChip("Identity", identPct === null ? "—" : `${identPct}%`, compareCount + formatAmbiguousPositions(result.ambiguousPositions));
  addStatChip("Gaps", count(result.gaps), gapPercent);
  if (
    typeof result.startA === "number"
    && result.startA > 0
    && typeof result.endA === "number"
    && (result.endA >= result.startA || result.circularALength)
  ) {
    addStatChip("A span", `${count(result.startA)}\u2013${count(result.endA)}`, result.endA < result.startA ? " (wraps)" : "");
  }
  if (
    typeof result.startB === "number"
    && result.startB > 0
    && typeof result.endB === "number"
    && (result.endB >= result.startB || result.circularBLength)
  ) {
    const wraps = opts?.crossesOriginB || (result.circularBLength
      && (result.reverseWrappedB ? result.endB > result.startB : result.endB < result.startB));
    addStatChip("B span", `${count(result.startB)}\u2013${count(result.endB)}`, wraps ? " (wraps)" : "");
  }
  stats.appendChild(chipRow);

  container.appendChild(stats);
  const rotationNote = circularPairwiseRotationNote(result);
  if (rotationNote) {
    const note = doc.createElement("p");
    note.className = "molbio-align-rotation-note";
    note.textContent = rotationNote;
    container.appendChild(note);
  }

  if (result.alignmentLength === 0) return;  // nothing more to render

  // ── Line-by-line blocks ───────────────────────────────────────────────────
  const { alignedA, alignedB } = result;
  const len = alignedA.length;

  // Running non-gap counters — advance once per character, total O(L) instead
  // of the previous O(L²) prefix-rescan via nonGapCount().
  let nonGapA = typeof result.startA === "number" && result.startA > 0
    ? result.startA - 1
    : 0;
  let nonGapB = !result.reverseWrappedB && result.startB && result.startB > 0 ? result.startB - 1 : 0;
  const positionB = (position: number) => result.reverseWrappedB && result.startB && result.circularBLength
    ? reverseWrappedAlignmentPosition(result.startB, position, result.circularBLength)
    : alignmentSourcePositionB(result, position);

  for (let lineStart = 0; lineStart < len; lineStart += basesPerLine) {
    const lineEnd = Math.min(lineStart + basesPerLine, len);

    // Positions (1-based, counting non-gap characters) at line start
    const posAStart = alignmentSourcePosition(nonGapA + 1, result.circularALength);
    const posBStart = positionB(nonGapB + 1);

    const row = doc.createElement("div");
    row.className = "molbio-align-row";

    // Helper: build a line (one of the three sub-rows)
    function makeLine(lineClass: string): HTMLElement {
      const line = doc.createElement("div");
      line.className = lineClass;
      return line;
    }

    const lineA   = makeLine("molbio-align-line molbio-align-line-a");
    const lineInd = makeLine("molbio-align-line molbio-align-indicator");
    const lineB   = makeLine("molbio-align-line molbio-align-line-b");

    if (labels) {
      for (const [line, name] of [[lineA, labels.a], [lineInd, ""], [lineB, labels.b]] as const) {
        const label = doc.createElement("span");
        label.className = "molbio-alignment-row-name";
        label.style.width = `${nameWidth}ch`;
        label.textContent = name;
        if (line === lineInd) {
          label.setAttribute("aria-hidden", "true");
        } else {
          label.title = name;
          line.setAttribute("role", "group");
          line.setAttribute("aria-label", name);
        }
        line.appendChild(label);
      }
    }

    // Position prefix
    if (showPositions) {
      const posA = doc.createElement("span");
      posA.className = "molbio-align-pos molbio-align-pos-start";
      posA.textContent = String(posAStart).padStart(6) + " ";
      lineA.appendChild(posA);

      // Spacer for indicator line (same width)
      const indSpacer = doc.createElement("span");
      indSpacer.className = "molbio-align-pos";
      indSpacer.textContent = " ".repeat(7);
      lineInd.appendChild(indSpacer);

      const posB = doc.createElement("span");
      posB.className = "molbio-align-pos molbio-align-pos-start";
      posB.textContent = String(posBStart).padStart(6) + " ";
      lineB.appendChild(posB);
    }

    // Sequence characters with colour classes
    const seqSpanA   = doc.createElement("span");
    seqSpanA.className = "molbio-align-seq";
    const seqSpanInd = doc.createElement("span");
    seqSpanInd.className = "molbio-align-seq";
    const seqSpanB   = doc.createElement("span");
    seqSpanB.className = "molbio-align-seq";

    // Batch the ~basesPerLine × 3 span inserts via DocumentFragment so the
    // browser performs three appends per line instead of ~3 × basesPerLine.
    const fragA   = doc.createDocumentFragment();
    const fragInd = doc.createDocumentFragment();
    const fragB   = doc.createDocumentFragment();

    for (let i = lineStart; i < lineEnd; i++) {
      const ca = alignedA[i];
      const cb = alignedB[i];

      let cls: string;
      if (ca === "-" || cb === "-") {
        cls = "molbio-align-gap";
      } else cls = msaCompareResidues(ca, cb, result.alphabet ?? "dna") === false ? "molbio-align-mismatch" : "";

      fragA.appendChild(charSpan(doc, ca, cls));
      fragB.appendChild(charSpan(doc, cb, cls));

      const indCh = indicatorChar(ca, cb, result.alphabet ?? "dna");
      const indSpan = doc.createElement("span");
      indSpan.textContent = indCh;
      if (indCh === "|") indSpan.className = "molbio-align-tick";
      fragInd.appendChild(indSpan);

      // Advance non-gap counters as we paint, single linear pass.
      if (ca !== "-") nonGapA++;
      if (cb !== "-") nonGapB++;
    }

    seqSpanA.appendChild(fragA);
    seqSpanInd.appendChild(fragInd);
    seqSpanB.appendChild(fragB);

    lineA.appendChild(seqSpanA);
    lineInd.appendChild(seqSpanInd);
    lineB.appendChild(seqSpanB);

    // Position suffix — non-gap count at the END of this line
    const posAEnd = alignmentSourcePosition(nonGapA, result.circularALength);
    const posBEnd = positionB(nonGapB);

    if (showPositions) {
      const posAEnd_span = doc.createElement("span");
      posAEnd_span.className = "molbio-align-pos molbio-align-pos-end";
      posAEnd_span.textContent = " " + String(posAEnd);
      lineA.appendChild(posAEnd_span);

      const indSpacer2 = doc.createElement("span");
      indSpacer2.className = "molbio-align-pos";
      indSpacer2.textContent = "";
      lineInd.appendChild(indSpacer2);

      const posBEnd_span = doc.createElement("span");
      posBEnd_span.className = "molbio-align-pos molbio-align-pos-end";
      posBEnd_span.textContent = " " + String(posBEnd);
      lineB.appendChild(posBEnd_span);
    }

    row.appendChild(lineA);
    row.appendChild(lineInd);
    row.appendChild(lineB);
    container.appendChild(row);
  }

  // Cache result so reapplyAlignmentContainers() can re-render without
  // re-running the alignment algorithm.
  alignmentCache.set(container, { result, opts: { basesPerLine, showPositions, labels } });
}
