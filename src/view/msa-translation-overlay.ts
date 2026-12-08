/**
 * msa-translation-overlay.ts — Shared translation overlay logic for MSA views.
 *
 * The rendering surface for the translation overlay in MsaModal. Its design
 * tokens and behaviors mirror the Sanger MSA view's chip strip and lane
 * builder, so the two views stay consistent. Currently consumed by
 * msa-modal.ts.
 *
 * Pure module — no Obsidian imports, no DOM globals at module load time.
 * `document`/`HTMLElement` are dereferenced at call time only.
 */

import type { TranslatedCodon } from "./sanger-msa/sanger-msa-document";
import { STANDARD_CODE } from "../plasmid/bio";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/**
 * Translation reading frame.  Mirrors the Sanger MSA TranslationFrame union.
 *
 * - `"off"` hides translation entirely
 * - `1|2|3` are the three forward-strand frames (offset 0, 1, 2)
 * - `-1|-2|-3` are the three reverse-strand frames (RC then offset 0, 1, 2)
 * - `"all"` renders all 6 strips stacked
 */
export type MsaTranslationFrame = 1 | 2 | 3 | -1 | -2 | -3 | "all" | "off";

export type MsaConcreteTranslationFrame = Exclude<
  MsaTranslationFrame,
  "all" | "off"
>;

/**
 * Consensus-wide codons shared by every visual chunk in one translation pass.
 * A 50 kbp alignment may contain hundreds of chunks, so translating inside
 * each chunk renderer turns an otherwise linear operation into repeated
 * whole-consensus work. The modal creates one cache per active frame choice
 * and passes it to every chunk row builder.
 */
export interface MsaTranslationCodonCache {
  readonly alignedConsensus: string;
  readonly codonsByFrame: Map<MsaConcreteTranslationFrame, TranslatedCodon[]>;
  readonly computeCodons: (
    alignedConsensus: string,
    frame: MsaConcreteTranslationFrame,
  ) => TranslatedCodon[];
}

/** Chip strip option order — exported so tests + MsaModal share one source. */
export const MSA_FRAME_CHIP_OPTIONS: ReadonlyArray<{
  label: string;
  value: MsaTranslationFrame;
  ariaLabel: string;
}> = [
  { label: "off", value: "off", ariaLabel: "Hide translation strip" },
  { label: "+1", value: 1,     ariaLabel: "Show +1 reading frame" },
  { label: "+2", value: 2,     ariaLabel: "Show +2 reading frame" },
  { label: "+3", value: 3,     ariaLabel: "Show +3 reading frame" },
  { label: "−1", value: -1, ariaLabel: "Show −1 reading frame" },
  { label: "−2", value: -2, ariaLabel: "Show −2 reading frame" },
  { label: "−3", value: -3, ariaLabel: "Show −3 reading frame" },
  { label: "all", value: "all", ariaLabel: "Show all 6 reading frames" },
];

/** AA group used for codon background tinting.  Matches Sanger MSA aaGroup. */
export type MsaAAGroup =
  | "hydrophobic"
  | "polar"
  | "charged-pos"
  | "charged-neg"
  | "special"
  | "stop";

export interface MsaSourceCodonSelection {
  start: number;
  end: number;
  frame: 1 | 2 | 3 | -1 | -2 | -3;
  codon: string;
  aa: string;
  sourceColumns: number[];
  highlightedBaseCount: number;
}

interface MsaSourceCodonApplyResult {
  highlightedBaseCount: number;
  selectedAaCount: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

/**
 * The six concrete frames represented by `"all"`. Exported for tests so the
 * "all renders 6 strips" assertion does not depend on the chip-options order.
 */
export const ALL_FRAMES_FOR_ALL_MODE: ReadonlyArray<1 | 2 | 3 | -1 | -2 | -3> =
  [1, 2, 3, -1, -2, -3];

/** Three-letter AA code lookup for tooltips. Mirrors sanger-msa/index.ts. */
export const AA_THREE_LETTER: Readonly<Record<string, string>> = {
  A: "Ala", R: "Arg", N: "Asn", D: "Asp", C: "Cys",
  E: "Glu", Q: "Gln", G: "Gly", H: "His", I: "Ile",
  L: "Leu", K: "Lys", M: "Met", F: "Phe", P: "Pro",
  S: "Ser", T: "Thr", W: "Trp", Y: "Tyr", V: "Val",
  X: "Xaa", "*": "Stop",
};

function setPassiveSourceCodonLabel(el: HTMLElement, label: string): void {
  el.dataset.sourceCodonLabel = label;
  el.removeAttribute("aria-label");
  el.removeAttribute("title");
  el.setAttribute("aria-description", label);
}

function complementBase(base: string): string {
  switch (base) {
    case "A": return "T";
    case "T": return "A";
    case "C": return "G";
    case "G": return "C";
    default: return "N";
  }
}

function translateMsaCodon(codon: string): string {
  return STANDARD_CODE[codon] ?? "X";
}

// ────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Classify a 1-letter amino-acid code into an AA group for color tinting.
 * Mirrors the `aaGroup()` function in sanger-msa/index.ts verbatim.
 */
export function aaGroup(aa: string): MsaAAGroup {
  if (aa === "*") return "stop";
  if ("AVLIMFWP".includes(aa)) return "hydrophobic";
  if ("STNQYC".includes(aa))   return "polar";
  if ("KRH".includes(aa))      return "charged-pos";
  if ("DE".includes(aa))       return "charged-neg";
  return "special"; // G + X (ambiguous)
}

/**
 * Strip gap glyphs from an aligned sequence so the result can be translated
 * codon-by-codon. MSA consensus rows may carry `-` (gap), `?`, or `N` glyphs;
 * we replace anything outside ACGTN with N so the standard translator emits X
 * for that codon rather than crashing.
 *
 * Returns a same-length object: keep the original index → ungapped index map
 * so callers can paint AA letters back at the original alignment column.
 */
export interface GapStrippedSequence {
  /** Ungapped, uppercase, ACGTN-only sequence ready for translateTemplate. */
  ungapped: string;
  /**
   * For each ungapped position i, the original alignment column (0-based).
   * `ungappedToAligned[i] = col` means ungapped base i lived at column `col`
   * in the aligned input. Used to re-map codon coordinates back to columns.
   */
  ungappedToAligned: number[];
}

interface CachedGapStrippedSequence {
  ungapped: string;
  ungappedToAligned: number[];
}

let lastGapStrippedSequence:
  | { aligned: string; stripped: CachedGapStrippedSequence }
  | null = null;

function getGapStrippedForTranslation(aligned: string): CachedGapStrippedSequence {
  if (lastGapStrippedSequence?.aligned === aligned) {
    return lastGapStrippedSequence.stripped;
  }

  const ungappedChars: string[] = [];
  const ungappedToAligned: number[] = [];
  for (let i = 0; i < aligned.length; i++) {
    switch (aligned.charCodeAt(i)) {
      case 45: // -
      case 46: // .
        continue;
      case 65: // A
      case 97: // a
        ungappedChars.push("A");
        break;
      case 67: // C
      case 99: // c
        ungappedChars.push("C");
        break;
      case 71: // G
      case 103: // g
        ungappedChars.push("G");
        break;
      case 84: // T
      case 116: // t
      case 85: // U
      case 117: // u
        ungappedChars.push("T");
        break;
      default:
        ungappedChars.push("N");
        break;
    }
    ungappedToAligned.push(i);
  }

  const stripped = {
    ungapped: ungappedChars.join(""),
    ungappedToAligned,
  };
  lastGapStrippedSequence = { aligned, stripped };
  return stripped;
}

/**
 * Strip gap/non-ACGT glyphs and remember each surviving base's original column.
 * Anything outside ACGTU is treated as ambiguous N (so the translator emits X).
 * Uracil U is normalized to T (RNA → DNA) so the standard codon table works.
 */
export function stripGapsForTranslation(aligned: string): GapStrippedSequence {
  const stripped = getGapStrippedForTranslation(aligned);
  return {
    ungapped: stripped.ungapped,
    ungappedToAligned: stripped.ungappedToAligned.slice(),
  };
}

/**
 * Compute the set of codons for a given (aligned) consensus sequence and frame.
 * Returns codons in **aligned column coordinates** (1-based, like Sanger uses
 * 1-based template coords). For "all" mode, callers should call this 6× with
 * each concrete frame in `ALL_FRAMES_FOR_ALL_MODE`.
 *
 * For each codon, `start`/`end` are the 1-based aligned-column positions of
 * the codon's first and third bases respectively. Because gaps were stripped
 * before translation, a forward-frame codon may span more than 3 alignment
 * columns when the underlying ungapped bases were separated by gaps; that is
 * expected.
 */
export function computeMsaCodons(
  aligned: string,
  frame: MsaConcreteTranslationFrame,
): TranslatedCodon[] {
  const { ungapped: bases, ungappedToAligned } = getGapStrippedForTranslation(aligned);

  const len = bases.length;
  if (len < 3) return [];

  const out: TranslatedCodon[] = [];

  if (frame > 0) {
    const offset = frame - 1;
    for (let i = offset; i + 2 < len; i += 3) {
      const codon = bases[i] + bases[i + 1] + bases[i + 2];
      const aa = translateMsaCodon(codon);
      const sourceColumns = [
        ungappedToAligned[i] + 1,
        ungappedToAligned[i + 1] + 1,
        ungappedToAligned[i + 2] + 1,
      ];
      out.push({
        start: sourceColumns[0],
        end: sourceColumns[2],
        aa,
        codon,
        isStop: aa === "*",
        sourceColumns,
      });
    }
    return out;
  }

  const offset = Math.abs(frame) - 1;
  for (let i = offset; i + 2 < len; i += 3) {
    const rc0 = len - 1 - i;
    const rc1 = len - 2 - i;
    const rc2 = len - 3 - i;
    const codon = complementBase(bases[rc0]) + complementBase(bases[rc1]) + complementBase(bases[rc2]);
    const aa = translateMsaCodon(codon);
    const sourceColumns = [
      ungappedToAligned[rc2] + 1,
      ungappedToAligned[rc1] + 1,
      ungappedToAligned[rc0] + 1,
    ];
    out.push({
      start: sourceColumns[0],
      end: sourceColumns[2],
      aa,
      codon,
      isStop: aa === "*",
      sourceColumns,
    });
  }

  return out;
}

/**
 * Resolve the set of frames implied by `frame`. Returns `[]` for `"off"` and
 * the full 6-frame array for `"all"`. Single concrete frames return `[frame]`.
 */
export function resolveActiveFrames(
  frame: MsaTranslationFrame,
): ReadonlyArray<MsaConcreteTranslationFrame> {
  if (frame === "off") return [];
  if (frame === "all") return ALL_FRAMES_FOR_ALL_MODE;
  return [frame];
}

/** Create an empty, consensus-scoped cache for chunked translation renders. */
export function createMsaTranslationCodonCache(
  alignedConsensus: string,
  computeCodons: MsaTranslationCodonCache["computeCodons"] = computeMsaCodons,
): MsaTranslationCodonCache {
  return {
    alignedConsensus,
    codonsByFrame: new Map<MsaConcreteTranslationFrame, TranslatedCodon[]>(),
    computeCodons,
  };
}

/**
 * Populate the concrete frames needed by `frame`, at most once per cache.
 * Returning the cache makes it convenient to prepare inline before a render.
 */
export function prepareMsaTranslationCodonCache(
  cache: MsaTranslationCodonCache,
  frame: MsaTranslationFrame,
): MsaTranslationCodonCache {
  for (const concreteFrame of resolveActiveFrames(frame)) {
    if (!cache.codonsByFrame.has(concreteFrame)) {
      cache.codonsByFrame.set(
        concreteFrame,
        cache.computeCodons(cache.alignedConsensus, concreteFrame),
      );
    }
  }
  return cache;
}

// ────────────────────────────────────────────────────────────────────────────
// DOM rendering
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the chip-strip element. Click on a chip swaps the active frame and
 * fires `onChange(value)`. The currently-active chip carries `is-active`.
 *
 * CSS classes mirror Sanger's `molbio-smsa-frame-*` namespace so design tokens
 * (border, hover, accent) port without duplication. Plus a `molbio-msa-` namespaced
 * outer class so MSA-only tweaks (sticky / inline placement) can target it.
 */
export function buildMsaFrameChipStrip(
  doc: Document,
  current: MsaTranslationFrame,
  onChange: (frame: MsaTranslationFrame) => void,
): HTMLElement {
  const selector = doc.createElement("div");
  selector.className = "molbio-msa-translation-frame-selector molbio-smsa-frame-selector";
  selector.setAttribute("role", "group");
  selector.setAttribute("aria-label", "MSA translation reading frame");

  // Label cell so the chip strip aligns with other row labels (helps visual
  // scanability when the chip strip floats above the alignment grid).
  const labelEl = doc.createElement("span");
  labelEl.className = "molbio-msa-translation-frame-label";
  labelEl.textContent = "Translate:";
  selector.appendChild(labelEl);

  for (const opt of MSA_FRAME_CHIP_OPTIONS) {
    const chip = doc.createElement("button");
    chip.type = "button";
    chip.className = `molbio-smsa-frame-chip${current === opt.value ? " is-active" : ""}`;
    chip.textContent = opt.label;
    chip.dataset.frame = String(opt.value);
    chip.setAttribute("aria-label", opt.ariaLabel);
    chip.setAttribute("aria-pressed", String(current === opt.value));

    chip.addEventListener("click", () => {
      // Update active state on all chips (in-place — no full strip rebuild).
      const chips = selector.querySelectorAll<HTMLButtonElement>(
        ".molbio-smsa-frame-chip",
      );
      for (const c of Array.from(chips)) {
        const isActive = c.dataset.frame === String(opt.value);
        c.classList.toggle("is-active", isActive);
        c.setAttribute("aria-pressed", String(isActive));
      }
      onChange(opt.value);
    });

    selector.appendChild(chip);
  }

  return selector;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-chunk translation row rendering (char-grid layout)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render a single translation row's character-grid for one frame, spanning
 * columns `[colStart, colEnd)` (0-based, half-open) of the aligned consensus.
 * Each codon emits 3 character spans: leading "<", center AA letter, trailing
 * ">" — so the layout aligns to the existing char-grid columns at 1ch each.
 *
 * This is the MSA-modal equivalent of Sanger's `buildTranslationLane()`. The
 * MSA char-grid is character-based (not pixel-based), so we emit character
 * spans with AA letters in the center column of each codon instead of pixel-
 * positioned codon boxes.
 *
 * @param doc      DOM document (for createElement)
 * @param codons   Pre-computed codons (in 1-based aligned-column coords)
 * @param colStart First column of the chunk (0-based, inclusive)
 * @param colEnd   Last+1 column of the chunk (0-based, exclusive)
 * @param frame    Frame number (for tooltip text)
 */
export function buildMsaTranslationCharFragment(
  doc: Document,
  codons: TranslatedCodon[],
  colStart: number,
  colEnd: number,
  frame: 1 | 2 | 3 | -1 | -2 | -3,
): DocumentFragment {
  const frag = doc.createDocumentFragment();

  // For each column in [colStart, colEnd), figure out which codon (if any)
  // covers it, and what role this column plays in the codon (start / middle /
  // end). Build a per-column glyph + tint class.
  //
  // We use a Map<col, codon> for O(1) lookup. Codons can span multiple
  // alignment columns when the underlying ungapped bases were gap-separated,
  // so an exhaustive per-column walk is required (cannot just stride by 3).

  // Build a lookup: column index → { codon, role: 'start' | 'middle' | 'end' }
  // role determines what glyph to render in this column.
  type ColRole = { codon: TranslatedCodon; role: "start" | "middle" | "end" };
  const colMap = new Map<number, ColRole>();
  for (const c of codonsOverlappingChunk(codons, colStart, colEnd)) {
    const sourceColumns = codonSourceColumns(c);
    for (let idx = 0; idx < sourceColumns.length; idx++) {
      const col0 = sourceColumns[idx] - 1;
      if (col0 < colStart || col0 >= colEnd) continue;
      const role = idx === 0
        ? "start"
        : idx === sourceColumns.length - 1
          ? "end"
          : "middle";
      colMap.set(col0, { codon: c, role });
    }
  }

  const isReverse = frame < 0;

  for (let col = colStart; col < colEnd; col++) {
    const span = doc.createElement("span");
    const entry = colMap.get(col);

    if (!entry) {
      // Column outside any codon → blank cell so column widths line up.
      span.className = "molbio-msa-char molbio-msa-translation-char molbio-msa-translation-empty";
      span.textContent = " ";
      frag.appendChild(span);
      continue;
    }

    const { codon, role } = entry;
    const groupCls = `molbio-msa-translation-${aaGroup(codon.aa)}`;
    const reverseCls = isReverse ? " molbio-msa-translation-reverse" : "";
    span.className =
      `molbio-msa-char molbio-msa-translation-char ${groupCls}${reverseCls}` +
      ` molbio-msa-translation-role-${role}` +
      (codon.isStop ? " molbio-msa-translation-stop" : "");
    span.dataset.codonStart = String(codon.start);
    span.dataset.codonEnd = String(codon.end);
    span.dataset.frame = String(frame);
    span.dataset.codon = codon.codon;
    span.dataset.aa = codon.aa;
    const sourceColumns = codonSourceColumns(codon);
    span.dataset.sourceColumns = sourceColumns.join(",");
    span.setAttribute("role", "button");
    span.tabIndex = 0;

    // Glyph pattern: start column = arrow ("▶" forward, "◀" reverse),
    // middle column = AA letter, end column = AA letter again so the
    // codon-box is always readable even when only its middle/end column is
    // visible at the chunk boundary. For stop codons render "*" everywhere.
    if (codon.isStop) {
      span.textContent = "*";
    } else if (role === "start") {
      span.textContent = isReverse ? "◀" : codon.aa;
    } else if (role === "middle") {
      span.textContent = codon.aa;
    } else {
      // end
      span.textContent = isReverse ? codon.aa : "▶";
    }

    // Passive detail: full triplet, AA, three-letter code, span coords,
    // frame label, and action. Keep this off title/aria-label because
    // Obsidian promotes those attributes into floating hover tooltips.
    const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
    const frameLabel = frame > 0 ? `+${frame}` : String(frame);
    const columnLabel = sourceColumnsLabel(sourceColumns, codon.start, codon.end);
    setPassiveSourceCodonLabel(
      span,
      `Highlight source codon ${codon.codon} to ${codon.aa} (${aaFull}) at columns ${columnLabel}, frame ${frameLabel}`,
    );

    frag.appendChild(span);
  }

  return frag;
}

/**
 * Build the per-chunk translation row(s) for one frame setting. For "off"
 * returns null. For a single concrete frame returns 1 row element; for "all"
 * returns 6 stacked rows (one per frame).
 *
 * Caller decides where to insert the row(s) (typically between the consensus
 * row and the conservation bar inside each `molbio-msa-block`).
 */
export function buildMsaTranslationRows(
  doc: Document,
  alignedConsensus: string,
  frame: MsaTranslationFrame,
  colStart: number,
  colEnd: number,
  preparedCache?: MsaTranslationCodonCache,
  /** The translated row, named on the lane: "consensus" or a sequence's name. */
  rowName = "consensus",
): HTMLElement[] {
  if (frame === "off") return [];
  const activeFrames = resolveActiveFrames(frame);
  if (activeFrames.length === 0) return [];

  // A mismatched cache is ignored rather than risking rows translated from a
  // prior alignment. Callers that render multiple chunks should create and
  // pass one cache; the no-cache path remains API-compatible for one-off use.
  const cache = prepareMsaTranslationCodonCache(
    preparedCache?.alignedConsensus === alignedConsensus
      ? preparedCache
      : createMsaTranslationCodonCache(alignedConsensus),
    frame,
  );

  const rows: HTMLElement[] = [];
  for (const f of activeFrames) {
    const codons = cache.codonsByFrame.get(f) ?? [];
    const rowEl = doc.createElement("div");
    rowEl.className =
      "molbio-msa-seq-row molbio-msa-translation-row " +
      (f < 0
        ? "molbio-msa-translation-row-reverse"
        : "molbio-msa-translation-row-forward");
    rowEl.dataset.frame = String(f);

    const labelEl = doc.createElement("span");
    labelEl.className = "molbio-msa-seq-label molbio-msa-translation-label";
    const frameLabel = f > 0 ? `+${f}` : String(f);
    labelEl.textContent = `Frame ${frameLabel} · ${rowName}`;
    labelEl.setAttribute("aria-label", `Reading frame ${frameLabel}, ${rowName} translation, gaps skipped`);
    rowEl.appendChild(labelEl);

    const charsEl = doc.createElement("span");
    charsEl.className = "molbio-msa-seq-chars molbio-msa-translation-chars";
    charsEl.appendChild(
      buildMsaTranslationCharFragment(doc, codons, colStart, colEnd, f),
    );
    rowEl.appendChild(charsEl);

    rows.push(rowEl);
  }
  return rows;
}

type CodonOrder = "ascending" | "descending" | "unsorted";

/** Cache monotonic-order detection once for codon arrays reused by chunks. */
const codonOrderCache = new WeakMap<TranslatedCodon[], CodonOrder>();

function getCodonOrder(codons: TranslatedCodon[]): CodonOrder {
  const cached = codonOrderCache.get(codons);
  if (cached) return cached;

  let ascending = true;
  let descending = true;
  for (let i = 1; i < codons.length; i++) {
    if (
      codons[i].start < codons[i - 1].start
      || codons[i].end < codons[i - 1].end
    ) {
      ascending = false;
    }
    if (
      codons[i].start > codons[i - 1].start
      || codons[i].end > codons[i - 1].end
    ) {
      descending = false;
    }
    if (!ascending && !descending) break;
  }
  const order: CodonOrder = ascending
    ? "ascending"
    : descending
      ? "descending"
      : "unsorted";
  codonOrderCache.set(codons, order);
  return order;
}

/**
 * Return only codons that can contribute cells to this visual chunk.
 * `computeMsaCodons` emits forward frames in ascending coordinate order and
 * reverse frames in descending order, allowing an O(log N) seek followed by
 * an O(chunk-width) scan. The unsorted fallback preserves the public helper's
 * behavior for hand-built codon arrays.
 */
function codonsOverlappingChunk(
  codons: TranslatedCodon[],
  colStart: number,
  colEnd: number,
): TranslatedCodon[] {
  if (codons.length === 0 || colEnd <= colStart) return [];

  const chunkStart1 = colStart + 1;
  const chunkEnd1 = colEnd;
  const order = getCodonOrder(codons);
  if (order === "unsorted") {
    return codons.filter((codon) => codon.end >= chunkStart1 && codon.start <= chunkEnd1);
  }

  let low = 0;
  let high = codons.length;
  if (order === "ascending") {
    // Seek the first codon whose right edge reaches this chunk.
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (codons[mid].end < chunkStart1) low = mid + 1;
      else high = mid;
    }
    const out: TranslatedCodon[] = [];
    for (let i = low; i < codons.length; i++) {
      const codon = codons[i];
      if (codon.start > chunkEnd1) break;
      out.push(codon);
    }
    return out;
  }

  // Reverse-frame codons are ordered from the alignment's right edge toward
  // its left edge. Seek past codons wholly to the right of this chunk.
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (codons[mid].start > chunkEnd1) low = mid + 1;
    else high = mid;
  }
  const out: TranslatedCodon[] = [];
  for (let i = low; i < codons.length; i++) {
    const codon = codons[i];
    if (codon.end < chunkStart1) break;
    out.push(codon);
  }
  return out;
}

function codonSourceColumns(codon: TranslatedCodon): number[] {
  if (Array.isArray(codon.sourceColumns) && codon.sourceColumns.length > 0) {
    return codon.sourceColumns
      .map((col) => Number(col))
      .filter((col) => Number.isInteger(col) && col > 0)
      .sort((a, b) => a - b);
  }

  const out: number[] = [];
  for (let col = codon.start; col <= codon.end; col++) out.push(col);
  return out;
}

function sourceColumnsLabel(sourceColumns: number[], start: number, end: number): string {
  if (
    sourceColumns.length === 3
    && sourceColumns[0] === start
    && sourceColumns[1] === start + 1
    && sourceColumns[2] === end
  ) {
    return `${start}–${end}`;
  }
  return sourceColumns.join(", ");
}

function parseSourceColumns(target: HTMLElement, start: number, end: number): number[] {
  const parsed = (target.dataset.sourceColumns ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((col) => Number.isInteger(col) && col > 0)
    .sort((a, b) => a - b);
  if (parsed.length > 0) return parsed;

  const out: number[] = [];
  for (let col = start; col <= end; col++) out.push(col);
  return out;
}

export function selectMsaSourceCodonForTranslationChar(
  root: ParentNode,
  target: HTMLElement,
): MsaSourceCodonSelection | null {
  if (!target.classList.contains("molbio-msa-translation-char")) return null;
  const start = Number(target.dataset.codonStart ?? "");
  const end = Number(target.dataset.codonEnd ?? "");
  const frameRaw = Number(target.dataset.frame ?? "");
  const frame = ([1, 2, 3, -1, -2, -3] as const).includes(frameRaw as 1 | 2 | 3 | -1 | -2 | -3)
    ? (frameRaw as 1 | 2 | 3 | -1 | -2 | -3)
    : null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || !frame || end < start) return null;
  const sourceColumns = parseSourceColumns(target, start, end);
  const selection: MsaSourceCodonSelection = {
    start,
    end,
    frame,
    codon: target.dataset.codon ?? "",
    aa: target.dataset.aa ?? "",
    sourceColumns,
    highlightedBaseCount: 0,
  };
  const grid = target.closest<HTMLElement>(".molbio-msa-grid");
  const block = target.closest<HTMLElement>(".molbio-msa-block");
  const result = applyMsaSourceCodonSelection(grid ?? block ?? root, selection);
  if (result.selectedAaCount < 1) return null;
  return { ...selection, highlightedBaseCount: result.highlightedBaseCount };
}

export function applyMsaSourceCodonSelection(
  root: ParentNode,
  selection: MsaSourceCodonSelection,
): MsaSourceCodonApplyResult {
  const sourceColumnSet = new Set(selection.sourceColumns);
  clearMsaSourceCodonSelection(root);

  let selectedAaCount = 0;
  root
    .querySelectorAll<HTMLElement>(".molbio-msa-translation-char[data-codon-start][data-codon-end][data-frame]")
    .forEach((el) => {
      const matches = el.dataset.codonStart === String(selection.start)
        && el.dataset.codonEnd === String(selection.end)
        && el.dataset.frame === String(selection.frame);
      if (!matches) return;
      el.classList.add("is-source-codon");
      el.setAttribute("aria-current", "true");
      selectedAaCount += 1;
    });

  const highlightedColumns = new Set<number>();
  root
    .querySelectorAll<HTMLElement>(
      ".molbio-msa-seq-row:not(.molbio-msa-translation-row) .molbio-msa-char[data-msa-column]",
    )
    .forEach((el) => {
      const col = Number(el.dataset.msaColumn ?? "");
      const selected = Number.isFinite(col) && sourceColumnSet.has(col);
      if (!selected) return;
      el.classList.add("molbio-msa-source-codon");
      el.setAttribute("aria-current", "true");
      highlightedColumns.add(col);
    });

  return {
    highlightedBaseCount: highlightedColumns.size,
    selectedAaCount,
  };
}

export function clearMsaSourceCodonSelection(root: ParentNode): void {
  root
    .querySelectorAll<HTMLElement>(".molbio-msa-source-codon, .molbio-msa-translation-char.is-source-codon")
    .forEach((el) => {
      el.classList.remove("molbio-msa-source-codon");
      el.classList.remove("is-source-codon");
      el.removeAttribute("aria-current");
    });
}

function clearMsaTooltipChrome(doc: Document): void {
  doc.querySelectorAll<HTMLElement>("[role='tooltip'], .tooltip").forEach((el) => el.remove());
}

export function handleMsaTranslationCodonActivation(
  root: ParentNode,
  event: MouseEvent | KeyboardEvent,
): MsaSourceCodonSelection | null {
  const key = (event as KeyboardEvent).key;
  if (typeof key === "string" && key.length > 0 && key !== "Enter" && key !== " ") {
    return null;
  }

  const targetNode = event.target;
  const target = targetNode && typeof (targetNode as Element).closest === "function"
    ? (targetNode as Element).closest<HTMLElement>(".molbio-msa-translation-char[data-codon-start][data-codon-end]")
    : null;
  if (!target) return null;

  clearMsaTooltipChrome(target.ownerDocument);
  const selected = selectMsaSourceCodonForTranslationChar(root, target);
  if (!selected) return null;
  event.preventDefault();
  event.stopPropagation();
  return selected;
}
