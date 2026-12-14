/**
 * msa-report-visuals.ts — SVG renderers for the saved MSA report.
 *
 * Pure / DOM-free SVG renderers used to enrich the saved MSA Markdown report
 * with embedded visuals (tree, sequence logo, alignment grid). Each renderer
 * builds an SVG string from scratch — no `document.createElementNS`, no
 * `XMLSerializer` — so the module is safe to call from any context (Node
 * tests, web-worker pre-flight) without a DOM stub.
 *
 * The on-disk layout produced by the caller (`MsaModal.saveMsaReport`) is:
 *
 *     <report folder>/
 *       MSA Builtin 2026-05-24…/
 *       MSA Builtin 2026-05-24….md          ← Markdown body (references below)
 *       MSA Builtin 2026-05-24….aligned.fasta
 *       MSA Builtin 2026-05-24….aln
 *       MSA Builtin 2026-05-24….nwk         ← (only when guideTree present)
 *       MSA Builtin 2026-05-24….assets/     ← visual sidecars
 *         tree.svg                            ← only when guideTree parses
 *         logo.svg                            ← logo or bounded long-alignment overview
 *         alignment.svg                       ← always emitted (even single-row)
 *
 * The `.assets/` suffix (instead of e.g. `attachments/`) keeps the sidecar
 * grouped immediately next to the markdown in folder listings, while the
 * leading dot avoids cluttering the user's report list when sorted.
 *
 * Each visual is opt-out when its underlying state is missing. Short all-gap
 * logos return `null`; sampled long alignments retain a small disclosure SVG
 * so users are not led to infer that uninspected columns were also empty.
 * The caller omits null sidecars and links, so Markdown never dangles.
 *
 * Why we DON'T just XMLSerializer the live DOM SVGs from `renderCladogram`
 * and `renderLogo`:
 *   1. `XMLSerializer` requires a DOM (browser / Electron renderer / jsdom),
 *      and the report-save path may be called from contexts where the live
 *      `<svg>` elements aren't even mounted.
 *   2. The live DOM SVGs reference CSS variables (`--molbio-logo-a` etc.)
 *      that resolve via the surrounding theme; once exported the colours
 *      collapse to their `var(…, fallback)` defaults. We bake the fallback
 *      directly into `fill="…"` here so the sidecar SVGs render the same
 *      whether opened inside Obsidian or in an external viewer.
 *   3. Building strings is ~10× faster on 5 kbp × 50-seq alignments, which
 *      matters because the report-save is a foreground click and we still
 *      need to write 4 files to disk after this returns.
 */

import { parseNewick, type TreeNode } from "../plasmid/phylo-render";
import {
  computeLogoColumns,
  detectLogoAlphabet,
  PROTEIN_LOGO_COLORS,
  type LogoAlphabet,
  type LogoColumn,
} from "../plasmid/logo-render";
import type { PdfImage } from "../util/pdf-export";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface MsaReportVisualsInput {
  /** Aligned sequences in input order (gaps as `-`). */
  aligned: { name: string; sequence: string }[];
  /** Optional guide-tree Newick. When omitted/unparseable the tree SVG is dropped. */
  guideTree?: string;
  /** Known alignment alphabet. Avoids re-detecting it from a large export. */
  alphabet?: LogoAlphabet;
}

/** Coverage/provenance for the bounded sequence-logo overview. */
export interface MsaLogoCoverage {
  /** Full alignment width, including columns not drawn in a sampled overview. */
  alignmentColumns: number;
  /** Number of columns represented in the SVG. */
  renderedColumns: number;
  /** Exact 1-based alignment columns represented, in display order. */
  sourceColumns: number[];
  /** True when the SVG is an evenly spaced overview rather than every column. */
  sampled: boolean;
  /** True only if the detailed SVG hit a defensive byte/element backstop. */
  detailOmitted: boolean;
}

export interface MsaReportVisuals {
  /** SVG markup for the guide-tree cladogram, or `null` if no parseable tree. */
  treeSvg: string | null;
  /** SVG markup for the sequence logo/overview, or `null` when unavailable. */
  logoSvg: string | null;
  /** Exact coverage of `logoSvg`, used to disclose bounded sampling in reports. */
  logoCoverage?: MsaLogoCoverage;
  /** SVG markup for the alignment grid, or `null` if alignment is empty. */
  alignmentSvg: string | null;
}

/** Sidecar artifact emitted by the report-save path. */
export interface MsaReportSidecar {
  /** Filename inside the `.assets/` folder (e.g. `"tree.svg"`). */
  filename: string;
  /** UTF-8 SVG content to write. */
  content: string;
  /** Markdown alt text for the embedded image link. */
  alt: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants — tuned for legibility in both Obsidian and external SVG viewers
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

/** Logo glyph fallback palette (matches `src/plasmid/logo-render.ts`). */
const LOGO_BASE_COLORS: Record<string, string> = {
  A: "#4caf50",
  C: "#2196f3",
  G: "#9e9e9e",
  T: "#f44336",
  U: "#f44336",
};
const LOGO_PROTEIN_COLORS = PROTEIN_LOGO_COLORS;
const LOGO_MAX_IC = 2; // log2(4) for DNA; each column carries its own alphabet's maximum (protein log2(20))

/** Alignment grid colours (matches `buildMsaSnapshotSvg` in sanger-msa). */
const ALIGNMENT_BASE_COLORS: Record<string, string> = {
  A: "#27ae60",
  C: "#2980b9",
  G: "#f39c12",
  T: "#c0392b",
  U: "#c0392b",
  N: "#666666",
};

/** ClustalX protein palette tuned for legible white residue glyphs on coloured cells. */
const ALIGNMENT_PROTEIN_COLORS: Record<string, string> = {
  A: "#3b6fd8", V: "#3b6fd8", I: "#3b6fd8", L: "#3b6fd8", M: "#3b6fd8",
  F: "#3b6fd8", W: "#3b6fd8", Y: "#3b6fd8",
  K: "#d62828", R: "#d62828", H: "#d62828",
  D: "#a333a3", E: "#a333a3",
  S: "#138a8a", T: "#138a8a", N: "#138a8a", Q: "#138a8a",
  C: "#c95d75",
  G: "#d97724",
  P: "#9a8b00",
  X: "#666666",
  "*": "#444444",
};

/** Per-cell pixel width in the alignment grid. */
const ALIGN_CELL_W = 14;
/** Per-row pixel height in the alignment grid. */
const ALIGN_ROW_H = 22;
/** Left name-panel width in the alignment grid. */
const ALIGN_NAME_W = 160;
/** Ruler height above the grid. */
const ALIGN_RULER_H = 20;
/**
 * Safety cap on alignment SVG width (px) and tiled SVG height/rows.
 * Long alignments tile into 60-column rows (~1,000 px wide), so bounding
 * tiled SVG height and tile count prevents premature pre-tile clamping while
 * keeping SVGs well within Chromium's 16,384 px raster limit.
 */
export const MSA_REPORT_ALIGNMENT_MAX_WIDTH = 16_000;
export const MSA_REPORT_ALIGNMENT_MAX_HEIGHT = 16_000;
export const MSA_REPORT_ALIGNMENT_MAX_ROWS = 80;
/**
 * Columns per row when the logo or grid is tiled. A note scales an image to the page, so one wide
 * strip shrinks to a sliver; 60 columns keep a tile about 1,000 px wide, which stays readable at 700 px.
 * An alignment of this many columns or fewer is one strip, as before.
 */
export const MSA_REPORT_WINDOW_COLUMNS = 60;
/** Band above each logo row that holds its column range. */
const LOGO_RANGE_H = 16;
/** Band explaining that a long logo is a sampled overview, not the full artifact. */
const LOGO_OVERVIEW_H = 32;
/**
 * Hard cap for report-logo columns. The full aligned FASTA and Clustal files
 * remain exact; this only bounds a portable visual summary generated on the
 * renderer thread during Save report.
 */
export const MSA_REPORT_LOGO_MAX_COLUMNS = 180;
/** Defensive portable-sidecar budgets, enforced against encoded UTF-8 bytes. */
export const MSA_REPORT_LOGO_MAX_SVG_BYTES = 1_000_000;
export const MSA_REPORT_LOGO_MAX_SVG_ELEMENTS = 5_000;
/** Three 60-column rows at the largest supported glyph height plus disclosure. */
export const MSA_REPORT_LOGO_MAX_SVG_HEIGHT = 800;
const LOGO_MAX_COLUMN_WIDTH = 64;
const LOGO_MAX_GLYPH_HEIGHT = 240;

// ────────────────────────────────────────────────────────────────────────────
// XML-safe escaping (SVG is XML; raw `&`, `<`, `>`, `"`, `'` would corrupt)
// ────────────────────────────────────────────────────────────────────────────

function xml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ────────────────────────────────────────────────────────────────────────────
// Tree SVG — depth-first cladogram, leaves on the right
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build an SVG cladogram string from a Newick tree. Mirrors the layout of
 * `renderCladogram` in `phylo-render.ts` but emits strings so the result is
 * portable to disk and renders consistently outside Obsidian. Returns `null`
 * when the tree is unparseable, has zero leaves, or is empty.
 */
export function buildMsaTreeSvg(newick: string | undefined): string | null {
  if (!newick || !newick.trim()) return null;

  let root: TreeNode;
  try {
    root = parseNewick(newick);
  } catch {
    return null;
  }

  // Collect leaves in DFS order so we can assign sequential Y positions.
  const leaves: TreeNode[] = [];
  function collectLeaves(node: TreeNode): void {
    if (node.children.length === 0) leaves.push(node);
    else for (const c of node.children) collectLeaves(c);
  }
  collectLeaves(root);
  if (leaves.length === 0) return null;

  // Layout constants
  const LEAF_HEIGHT = 28;
  const LEFT_PAD = 12;
  const longestLabel = leaves.reduce((m, leaf) => Math.max(m, leaf.name.length), 0);
  const RIGHT_PAD = Math.max(120, Math.min(360, longestLabel * 7 + 24));
  const WIDTH = 720;
  const HEIGHT = leaves.length * LEAF_HEIGHT + LEAF_HEIGHT;

  // Use branch lengths if any are non-zero; otherwise fall back to depth.
  let hasBranchLengths = false;
  function checkBranches(node: TreeNode): void {
    if (node.branchLength > 0) hasBranchLengths = true;
    for (const c of node.children) checkBranches(c);
  }
  checkBranches(root);

  interface LayoutNode {
    node: TreeNode;
    x: number;
    y: number;
    children: LayoutNode[];
  }

  let leafIndex = 0;
  function buildLayout(node: TreeNode, parentX: number, depth: number): LayoutNode {
    const nodeX = hasBranchLengths ? parentX + node.branchLength : depth;
    const layoutChildren = node.children.map((c) => buildLayout(c, nodeX, depth + 1));
    let y: number;
    if (node.children.length === 0) {
      y = LEAF_HEIGHT / 2 + leafIndex * LEAF_HEIGHT;
      leafIndex++;
    } else {
      const ys = layoutChildren.map((lc) => lc.y);
      y = ys.reduce((a, b) => a + b, 0) / ys.length;
    }
    return { node, x: nodeX, y, children: layoutChildren };
  }
  const layout = buildLayout(root, 0, 0);

  // Find maxX so we can scale to the available width.
  let maxX = 0;
  function findMaxX(ln: LayoutNode): void {
    if (ln.x > maxX) maxX = ln.x;
    for (const c of ln.children) findMaxX(c);
  }
  findMaxX(layout);
  const drawWidth = Math.max(0, WIDTH - LEFT_PAD - RIGHT_PAD);
  const xScale = maxX > 0 ? drawWidth / maxX : drawWidth;
  function scaledX(x: number): number {
    return LEFT_PAD + x * xScale;
  }

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="${SVG_NS}" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="Phylogenetic tree with ${leaves.length} sequence${leaves.length === 1 ? "" : "s"}">`,
  );
  parts.push(
    `<title>Phylogenetic tree with ${leaves.length} sequence${leaves.length === 1 ? "" : "s"}</title>`,
  );
  // White background so the SVG renders the same regardless of host theme.
  parts.push(`<rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`);

  // Draw root stub if needed
  if (layout.children.length > 0) {
    parts.push(
      `<line x1="${LEFT_PAD}" y1="${layout.y}" x2="${scaledX(layout.x)}" y2="${layout.y}" stroke="#555" stroke-width="1.2"/>`,
    );
  }

  function drawNode(ln: LayoutNode): void {
    const nx = scaledX(ln.x);
    const ny = ln.y;
    if (ln.children.length > 0) {
      const childYs = ln.children.map((c) => c.y);
      const minY = Math.min(...childYs);
      const maxY = Math.max(...childYs);
      // Vertical spine through the children
      parts.push(
        `<line x1="${nx}" y1="${minY}" x2="${nx}" y2="${maxY}" stroke="#555" stroke-width="1.2"/>`,
      );
      // Horizontal limb to each child
      for (const child of ln.children) {
        const cx = scaledX(child.x);
        const cy = child.y;
        parts.push(
          `<line x1="${nx}" y1="${cy}" x2="${cx}" y2="${cy}" stroke="#555" stroke-width="1.2"/>`,
        );
        if (child.node.branchLength > 0) {
          const blLabel = branchLabel(child.node.branchLength);
          parts.push(
            `<text x="${(nx + cx) / 2}" y="${cy - 4}" font-family="sans-serif" font-size="9" fill="#666" text-anchor="middle">${xml(blLabel)}</text>`,
          );
        }
        drawNode(child);
      }
    } else {
      // Leaf label, anchored just to the right of the node.
      parts.push(
        `<text x="${nx + 4}" y="${ny + 4}" font-family="sans-serif" font-size="11" fill="#222" dominant-baseline="middle">${xml(ln.node.name)}</text>`,
      );
    }
  }
  drawNode(layout);
  parts.push(`</svg>`);
  return parts.join("");
}

function branchLabel(value: number): string {
  if (value >= 1) return value.toFixed(2);
  if (value >= 0.01) return value.toFixed(3);
  return value.toExponential(1);
}

/** The label of a tile: 0-based columns `from` up to (not including) `to`, counted from 1. */
function columnRange(from: number, to: number): string {
  return `Columns ${from + 1}–${to}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Logo SVG — sequence logo with information-content scaling
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a sequence-logo SVG from the aligned rows. A fully inspected short
 * alignment with no information returns `null`; a sampled long alignment
 * still returns its coverage/disclosure overview even if sampled columns have
 * no positive information content.
 */
export function buildMsaLogoSvg(
  aligned: readonly { name: string; sequence: string }[],
  opts?: { columnWidth?: number; height?: number; maxColumns?: number; alphabet?: LogoAlphabet },
): string | null {
  return buildMsaLogoVisual(aligned, opts).svg;
}

export interface MsaLogoVisual {
  svg: string | null;
  coverage: MsaLogoCoverage;
}

/** Evenly spaced, endpoint-preserving 0-based positions across a full width. */
function logoSourceColumns(alignmentColumns: number, limit: number): number[] {
  if (alignmentColumns <= 0 || limit <= 0) return [];
  if (alignmentColumns <= limit) return Array.from({ length: alignmentColumns }, (_, index) => index);
  if (limit === 1) return [0];
  return Array.from({ length: limit }, (_, index) =>
    Math.floor(index * (alignmentColumns - 1) / (limit - 1)));
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value!)));
}

function logoBudgetFallback(coverage: MsaLogoCoverage): string {
  const width = 840;
  const height = 96;
  const summary = `Logo detail omitted after reaching the portable SVG budget. ` +
    `The exact ${coverage.alignmentColumns} alignment columns remain in the aligned FASTA and Clustal artifacts.`;
  return [
    `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${xml(summary)}">`,
    `<title>${xml(summary)}</title>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="16" y="38" font-family="sans-serif" font-size="14" fill="#333333">Sequence-logo overview omitted to keep this report responsive.</text>`,
    `<text x="16" y="66" font-family="sans-serif" font-size="12" fill="#555555">Exact full alignment: aligned FASTA and Clustal artifacts (${coverage.alignmentColumns} columns).</text>`,
    `</svg>`,
  ].join("");
}

/**
 * Build the bounded sequence-logo visual plus exact coverage metadata.
 * Alignments wider than `MSA_REPORT_LOGO_MAX_COLUMNS` are sampled at evenly
 * spaced, endpoint-preserving source columns. Each sampled column retains its
 * original 1-based coordinate in the SVG; no aligned sequence artifact is
 * truncated or rewritten by this visual-only path.
 */
export function buildMsaLogoVisual(
  aligned: readonly { name: string; sequence: string }[],
  opts?: { columnWidth?: number; height?: number; maxColumns?: number; alphabet?: LogoAlphabet },
): MsaLogoVisual {
  const alignmentColumns = aligned[0]?.sequence.length ?? 0;
  const maxColumns = boundedInteger(opts?.maxColumns, MSA_REPORT_LOGO_MAX_COLUMNS, 1, MSA_REPORT_LOGO_MAX_COLUMNS);
  const sourceColumns = logoSourceColumns(alignmentColumns, maxColumns);
  const sampled = alignmentColumns > sourceColumns.length;
  const coverage: MsaLogoCoverage = {
    alignmentColumns,
    renderedColumns: sourceColumns.length,
    sourceColumns: sourceColumns.map((column) => column + 1),
    sampled,
    detailOmitted: false,
  };
  if (aligned.length === 0 || alignmentColumns === 0) return { svg: null, coverage };

  const sequences = aligned.map((row) => row.sequence);
  // Auto-detection scans the full alignment so a sparse overview cannot
  // accidentally classify a protein as DNA. Save-report callers pass the
  // already resolved alphabet and skip this scan.
  const alphabet = opts?.alphabet ?? detectLogoAlphabet(sequences);
  const logoInput = sampled
    ? sequences.map((sequence) => sourceColumns.map((column) => sequence[column] ?? "-").join(""))
    : sequences;
  const computed = computeLogoColumns(logoInput, { alphabet });
  const columns: LogoColumn[] = sampled
    ? computed.map((column, index) => ({ ...column, column: sourceColumns[index] }))
    : computed;
  // If every column has zero information (all gaps or perfectly even), the
  // logo would be empty — don't emit a sidecar so the markdown doesn't
  // dangle an empty image link. A sampled overview remains useful even when
  // its sampled positions have no signal because its disclosure points to the
  // exact full artifacts rather than implying the whole alignment was empty.
  const anySignal = columns.some((c) => c.informationContent > 0 && c.stack.length > 0);
  if (!anySignal && !sampled) return { svg: null, coverage };

  const colWidth = boundedInteger(opts?.columnWidth, 14, 4, LOGO_MAX_COLUMN_WIDTH);
  const height = boundedInteger(opts?.height, 60, 16, LOGO_MAX_GLYPH_HEIGHT);
  // A long alignment is tiled in rows of MSA_REPORT_WINDOW_COLUMNS columns, each labelled with its range.
  const tiled = columns.length > MSA_REPORT_WINDOW_COLUMNS;
  const perRow = tiled ? MSA_REPORT_WINDOW_COLUMNS : columns.length;
  const rangeBand = tiled || sampled ? LOGO_RANGE_H : 0;
  const overviewBand = sampled ? LOGO_OVERVIEW_H : 0;
  const rowH = height + rangeBand;
  const totalWidth = Math.max(colWidth, perRow * colWidth);
  const totalHeight = overviewBand + (tiled || sampled ? Math.ceil(columns.length / perRow) * rowH : height);

  const parts: string[] = [];
  const accessibleLabel = sampled
    ? `Sequence logo overview showing ${columns.length} evenly spaced alignment columns of ${alignmentColumns}`
    : `Sequence logo for ${columns.length} alignment column${columns.length === 1 ? "" : "s"}`;
  parts.push(
    `<svg xmlns="${SVG_NS}" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}" role="img" aria-label="${accessibleLabel}">`,
  );
  parts.push(
    `<title>${sampled ? "Sampled sequence-logo overview" : "Sequence logo"} · ${columns.length}${sampled ? ` of ${alignmentColumns}` : ""} columns · ${aligned.length} sequences</title>`,
  );
  parts.push(`<rect x="0" y="0" width="${totalWidth}" height="${totalHeight}" fill="#ffffff"/>`);
  if (sampled) {
    parts.push(
      `<text x="2" y="13" font-family="sans-serif" font-size="11" fill="#333333">Deterministic overview: ${columns.length} evenly spaced columns of ${alignmentColumns}.</text>`,
      `<text x="2" y="27" font-family="sans-serif" font-size="10" fill="#555555">Exact full alignment: aligned FASTA and Clustal artifacts.</text>`,
    );
  }
  if (tiled || sampled) {
    for (let first = 0; first < columns.length; first += perRow) {
      const last = Math.min(columns.length, first + perRow) - 1;
      const label = sampled
        ? `Sampled columns ${columns[first].column + 1}–${columns[last].column + 1}`
        : columnRange(first, last + 1);
      parts.push(
        `<text x="2" y="${overviewBand + (first / perRow) * rowH + 12}" font-family="sans-serif" font-size="12" fill="#555555">${label}</text>`,
      );
    }
  }

  for (let displayColumn = 0; displayColumn < columns.length; displayColumn++) {
    const col = columns[displayColumn];
    const row = tiled || sampled ? Math.floor(displayColumn / perRow) : 0;
    const xBase = (displayColumn - row * perRow) * colWidth;
    const top = overviewBand + row * rowH + rangeBand;
    if (sampled) {
      parts.push(`<g data-alignment-column="${col.column + 1}" aria-label="Alignment column ${col.column + 1}"><title>Alignment column ${col.column + 1}</title>`);
    }
    const icFraction = Math.max(0, Math.min(1, col.informationContent / (col.maxInformationContent || LOGO_MAX_IC)));
    const totalColHeight = icFraction * height;
    if (totalColHeight < 2) {
      if (sampled) parts.push(`</g>`);
      continue;
    }

    let yBottom = top + height;
    for (const { letter, share } of col.stack) {
      const letterHeight = share * totalColHeight;
      if (letterHeight < 2) continue;

      const yTop = yBottom - letterHeight;
      const fontSize = Math.max(4, letterHeight);
      const xCenter = xBase + colWidth / 2;
      const yCenter = yTop + letterHeight / 2;
      const fill = col.alphabet === "protein"
        ? (LOGO_PROTEIN_COLORS[letter] ?? "#888888")
        : (LOGO_BASE_COLORS[letter] ?? "#888888");

      // Bake the fill colour directly (no CSS-variable indirection) so the
      // SVG renders the same in Obsidian and in standalone viewers.
      const scaleX = (colWidth / fontSize).toFixed(3);
      const scaleY = (letterHeight / fontSize).toFixed(3);
      const transform =
        `translate(${xCenter}, ${yCenter}) ` +
        `scale(${scaleX}, ${scaleY}) ` +
        `translate(${(-xCenter).toFixed(3)}, ${(-yCenter).toFixed(3)})`;

      parts.push(
        `<text x="${xCenter}" y="${yCenter}" text-anchor="middle" dominant-baseline="central" font-family="monospace" font-size="${fontSize}" font-weight="700" fill="${fill}" transform="${xml(transform)}">${xml(letter)}</text>`,
      );

      yBottom = yTop;
    }
    if (sampled) parts.push(`</g>`);
  }

  parts.push(`</svg>`);
  const svg = parts.join("");
  const svgBytes = new TextEncoder().encode(svg).byteLength;
  const elementCount = (svg.match(/<(?:svg|title|rect|text|g)\b/g) ?? []).length;
  if (svgBytes > MSA_REPORT_LOGO_MAX_SVG_BYTES ||
      elementCount > MSA_REPORT_LOGO_MAX_SVG_ELEMENTS ||
      totalHeight > MSA_REPORT_LOGO_MAX_SVG_HEIGHT) {
    coverage.detailOmitted = true;
    return { svg: logoBudgetFallback(coverage), coverage };
  }
  return { svg, coverage };
}

// ────────────────────────────────────────────────────────────────────────────
// Alignment grid SVG — ruler + per-row colour-coded base cells
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the alignment-grid SVG (ruler + per-row coloured base cells).
 *
 * Bp may be clamped to `MSA_REPORT_ALIGNMENT_MAX_WIDTH` to avoid producing
 * a sidecar that Obsidian / external viewers can't render. The truncation
 * is announced in a small footer text inside the SVG so the reader knows
 * the alignment was cropped.
 *
 * Returns `null` when `aligned` is empty.
 */
export function buildMsaAlignmentSvg(
  aligned: readonly { name: string; sequence: string }[],
  opts?: { maxWidth?: number; maxHeight?: number; maxRows?: number; alphabet?: LogoAlphabet },
): string | null {
  if (aligned.length === 0) return null;
  const alignLen = aligned[0]?.sequence.length ?? 0;
  if (alignLen === 0) return null;

  const alphabet = opts?.alphabet ?? detectLogoAlphabet(aligned.map((row) => row.sequence));
  const maxWidth = opts?.maxWidth ?? MSA_REPORT_ALIGNMENT_MAX_WIDTH;
  const maxHeight = opts?.maxHeight ?? MSA_REPORT_ALIGNMENT_MAX_HEIGHT;
  const maxRowsCap = opts?.maxRows ?? MSA_REPORT_ALIGNMENT_MAX_ROWS;
  const FOOTER_RESERVED_H = 16;

  // Long alignments tile into rows of MSA_REPORT_WINDOW_COLUMNS columns, so
  // width stays bounded (~1,000 px). Bound total columns by tiled height and
  // row count rather than pre-tiled single-strip width.
  const maxColsPerRowByWidth = Math.max(0, Math.floor((maxWidth - ALIGN_NAME_W) / ALIGN_CELL_W));
  const perRow = Math.min(alignLen, MSA_REPORT_WINDOW_COLUMNS, maxColsPerRowByWidth);
  const tileH = ALIGN_RULER_H + aligned.length * ALIGN_ROW_H + 8;
  const maxTilesByHeight = Math.max(1, Math.floor((maxHeight - FOOTER_RESERVED_H) / tileH));
  const maxTiles = Math.max(1, Math.min(maxRowsCap, maxTilesByHeight));
  const maxCols = perRow * maxTiles;
  const clamped = alignLen > maxCols;
  const usableCols = clamped ? maxCols : alignLen;
  const tiled = perRow > 0 && usableCols > perRow;
  const tileCount = perRow === 0 ? 1 : (tiled ? Math.ceil(usableCols / perRow) : 1);
  const width = ALIGN_NAME_W + perRow * ALIGN_CELL_W;
  const FOOTER_H = clamped ? FOOTER_RESERVED_H : 0;
  const height = tileCount * tileH + FOOTER_H;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Multiple sequence alignment grid (${aligned.length} sequences × ${alignLen} columns)">`,
  );
  parts.push(
    `<title>Alignment · ${aligned.length} sequences · ${alignLen} columns${clamped ? ` (truncated to ${usableCols})` : ""}</title>`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);

  for (let tile = 0; tile < tileCount; tile++) {
    const first = tile * perRow; // first column (0-based) of this tile
    const end = Math.min(usableCols, first + perRow);
    const top = tile * tileH;
    if (tiled) {
      parts.push(
        `<text x="4" y="${top + ALIGN_RULER_H - 3}" font-family="sans-serif" font-size="10" font-weight="bold" fill="#444">${columnRange(first, end)}</text>`,
      );
    }
    // Position ruler: tick every 10 cols, label every 10.
    for (let p = Math.ceil((first + 1) / 10) * 10; p <= end; p += 10) {
      const x = ALIGN_NAME_W + (p - 1 - first) * ALIGN_CELL_W;
      parts.push(`<rect x="${x}" y="${top}" width="1" height="${ALIGN_RULER_H - 8}" fill="#aaaaaa"/>`);
      parts.push(
        `<text x="${x}" y="${top + ALIGN_RULER_H - 3}" font-family="monospace" font-size="8" fill="#666">${p}</text>`,
      );
    }

    let rowY = top + ALIGN_RULER_H;
    for (const row of aligned) {
      // Row name (truncated to 18 chars to fit the panel)
      parts.push(
        `<text x="4" y="${rowY + ALIGN_ROW_H / 2 + 3}" font-family="sans-serif" font-size="10" fill="#333"><title>${xml(row.name)}</title>${xml(row.name.slice(0, 18))}</text>`,
      );
      const seq = row.sequence;
      const drawEnd = Math.min(seq.length, end);
      for (let i = first; i < drawEnd; i++) {
        const b = seq[i] ?? "-";
        drawBase(parts, b, i - first, rowY, alphabet);
      }
      rowY += ALIGN_ROW_H;
    }
  }

  if (clamped) {
    parts.push(
      `<text x="4" y="${tileCount * tileH - 8 + 12}" font-family="sans-serif" font-size="9" fill="#999" font-style="italic">Showing first ${usableCols} of ${alignLen} columns — open the FASTA sidecar for the full alignment.</text>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}

function drawBase(parts: string[], b: string, col: number, rowY: number, alphabet: LogoAlphabet = "dna"): void {
  const upper = b.toUpperCase();
  const x = ALIGN_NAME_W + col * ALIGN_CELL_W;
  const cx = x + ALIGN_CELL_W / 2;
  const cy = rowY + ALIGN_ROW_H / 2 + 3;
  if (upper === "-") {
    // Light grey rule for gap cells — easier to see column structure.
    parts.push(
      `<rect x="${x + 1}" y="${rowY + 2}" width="${ALIGN_CELL_W - 2}" height="${ALIGN_ROW_H - 4}" fill="#eeeeee"/>`,
    );
    parts.push(
      `<text x="${cx}" y="${cy}" fill="#999" font-family="monospace" font-size="9" font-weight="bold" text-anchor="middle">-</text>`,
    );
    return;
  }
  const fill = alphabet === "protein"
    ? (ALIGNMENT_PROTEIN_COLORS[upper] ?? "#888888")
    : (ALIGNMENT_BASE_COLORS[upper] ?? "#888888");
  parts.push(
    `<rect x="${x + 1}" y="${rowY + 2}" width="${ALIGN_CELL_W - 2}" height="${ALIGN_ROW_H - 4}" fill="${fill}"/>`,
  );
  parts.push(
    `<text x="${cx}" y="${cy}" fill="#ffffff" font-family="monospace" font-size="9" font-weight="bold" text-anchor="middle">${xml(upper)}</text>`,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Top-level convenience: build all three visuals + flatten to sidecar list
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the three visuals (tree / logo / alignment) for the given MSA. Each
 * is `null` when the underlying state is unavailable, so the caller can
 * skip writing the corresponding sidecar.
 */
export function buildMsaReportVisuals(input: MsaReportVisualsInput): MsaReportVisuals {
  const logo = buildMsaLogoVisual(input.aligned, { alphabet: input.alphabet });
  return {
    treeSvg: buildMsaTreeSvg(input.guideTree),
    logoSvg: logo.svg,
    logoCoverage: logo.coverage,
    alignmentSvg: buildMsaAlignmentSvg(input.aligned, { alphabet: input.alphabet }),
  };
}

/**
 * Rasterize a standalone SVG string to a PNG PdfImage for native PDF embedding.
 * Returns `undefined` cleanly in headless/Node environments without Canvas 2D
 * or Image decoding so PDF export falls back without throwing.
 */
export async function rasterizeSvgToPdfImage(
  svg: string | null | undefined,
  caption?: string,
  scale = 1.5,
): Promise<PdfImage | undefined> {
  if (!svg || typeof document === "undefined" || typeof Image === "undefined" || typeof URL === "undefined") {
    return undefined;
  }
  const wMatch = svg.match(/<svg[^>]*\bwidth="(\d+(?:\.\d+)?)"/);
  const hMatch = svg.match(/<svg[^>]*\bheight="(\d+(?:\.\d+)?)"/);
  const naturalW = wMatch ? Math.ceil(Number(wMatch[1])) : 0;
  const naturalH = hMatch ? Math.ceil(Number(hMatch[1])) : 0;
  if (!Number.isFinite(naturalW) || !Number.isFinite(naturalH) || naturalW <= 0 || naturalH <= 0) {
    return undefined;
  }
  // Keep rasterized bitmap well within Chromium canvas limits.
  const maxEdge = 4096;
  const boundedScale = Math.min(scale, maxEdge / Math.max(naturalW, naturalH));
  const width = Math.max(1, Math.round(naturalW * boundedScale));
  const height = Math.max(1, Math.round(naturalH * boundedScale));
  const canvas = document.createElement("canvas");
  if (typeof canvas.getContext !== "function") return undefined;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
  if (!url) return undefined;
  try {
    const loaded = await new Promise<boolean>((resolve) => {
      const img = new Image();
      const timer = setTimeout(() => resolve(false), 3000);
      img.onload = () => {
        clearTimeout(timer);
        try {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          resolve(true);
        } catch {
          resolve(false);
        }
      };
      img.onerror = () => { clearTimeout(timer); resolve(false); };
      img.src = url;
    });
    if (!loaded) return undefined;
    // Prefer an opaque 8-bit RGB PNG so strict PDF viewers render /DeviceRGB without alpha mismatch.
    const rgbPng = await encodeCanvasRgbPng(ctx, width, height);
    if (rgbPng) return { data: rgbPng, width, height, ...(caption ? { caption } : {}) };
    if (typeof canvas.toBlob !== "function") return undefined;
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), "image/png"));
    if (!pngBlob) return undefined;
    const bytes = new Uint8Array(await pngBlob.arrayBuffer());
    return bytes.length > 8 ? { data: bytes, width, height, ...(caption ? { caption } : {}) } : undefined;
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL?.(url);
  }
}

async function encodeCanvasRgbPng(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined" || typeof ctx.getImageData !== "function") return null;
  try {
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const stride = width * 3 + 1;
    const raw = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      const dstRow = y * stride;
      raw[dstRow] = 0; // PNG filter type 0 (None)
      const srcRow = y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 4;
        const d = dstRow + 1 + x * 3;
        raw[d] = rgba[s];
        raw[d + 1] = rgba[s + 1];
        raw[d + 2] = rgba[s + 2];
      }
    }
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
    const idat = new Uint8Array(await new Response(stream).arrayBuffer());
    return buildRgbPngBytes(width, height, idat);
  } catch {
    return null;
  }
}

function buildRgbPngBytes(width: number, height: number, idat: Uint8Array): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) c = crcTable[(c ^ out[i]) & 0xff] ^ (c >>> 8);
    view.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * Render visual PNG figures (alignment grid, guide tree, sequence logo) for
 * native MSA PDF export. Bounds alignment grid to 12 tiled rows so PDF figures
 * stay crisp and fit comfortably on pages.
 */
export async function renderMsaPdfVisuals(input: MsaReportVisualsInput): Promise<{
  gridPng?: PdfImage;
  treePng?: PdfImage;
  logoPng?: PdfImage;
}> {
  if (input.aligned.length === 0) return {};
  const logo = buildMsaLogoVisual(input.aligned, { alphabet: input.alphabet });
  const alignmentSvg = buildMsaAlignmentSvg(input.aligned, {
    alphabet: input.alphabet,
    maxRows: 12,
    maxHeight: 2400,
  });
  const treeSvg = buildMsaTreeSvg(input.guideTree);
  const [gridPng, treePng, logoPng] = await Promise.all([
    rasterizeSvgToPdfImage(alignmentSvg, "Alignment grid"),
    rasterizeSvgToPdfImage(treeSvg, "Guide tree"),
    rasterizeSvgToPdfImage(logo.svg, "Sequence logo"),
  ]);
  return {
    ...(gridPng ? { gridPng } : {}),
    ...(treePng ? { treePng } : {}),
    ...(logoPng ? { logoPng } : {}),
  };
}

/** Human-readable disclosure for a sampled or defensively omitted logo. */
export function formatMsaLogoCoverageNotice(coverage: MsaLogoCoverage | undefined): string | null {
  if (!coverage?.sampled && !coverage?.detailOmitted) return null;
  if (coverage.detailOmitted) {
    return `Sequence-logo detail was omitted to keep the saved report responsive. ` +
      `The aligned FASTA and Clustal artifacts retain all ${coverage.alignmentColumns.toLocaleString()} columns exactly.`;
  }
  return `Sequence logo is a deterministic overview of ${coverage.renderedColumns.toLocaleString()} evenly spaced ` +
    `alignment columns across columns 1–${coverage.alignmentColumns.toLocaleString()}. ` +
    `The aligned FASTA and Clustal artifacts retain all ${coverage.alignmentColumns.toLocaleString()} columns exactly.`;
}

/** Add the saved-report callout that makes sampled visual coverage explicit. */
export function renderMsaReportVisualSummary(
  embeds: string,
  coverage: MsaLogoCoverage | undefined,
): string {
  if (!embeds) return "";
  const notice = formatMsaLogoCoverageNotice(coverage);
  return [
    embeds,
    ...(notice ? [`> [!info] Sequence-logo coverage\n> ${notice}`] : []),
  ].join("\n\n");
}

/**
 * Flatten `buildMsaReportVisuals` output into the sidecar artifact list the
 * report-save path writes to disk. Skips any visual that returned `null`,
 * so the resulting list never contains a broken-link reference.
 */
export function collectMsaReportSidecars(visuals: MsaReportVisuals): MsaReportSidecar[] {
  const sidecars: MsaReportSidecar[] = [];
  if (visuals.treeSvg) {
    sidecars.push({ filename: "tree.svg", content: visuals.treeSvg, alt: "Guide tree" });
  }
  if (visuals.logoSvg) {
    sidecars.push({ filename: "logo.svg", content: visuals.logoSvg, alt: "Sequence logo" });
  }
  if (visuals.alignmentSvg) {
    sidecars.push({
      filename: "alignment.svg",
      content: visuals.alignmentSvg,
      alt: "Alignment grid",
    });
  }
  return sidecars;
}

/**
 * Render the Markdown image embeds for a sidecar list. Paths are produced
 * as relative `<assetsFolder>/<filename>` so the embeds resolve regardless
 * of where the report .md ends up in the vault.
 */
export function renderMsaReportSidecarEmbeds(
  sidecars: readonly MsaReportSidecar[],
  assetsFolder: string,
): string {
  if (sidecars.length === 0) return "";
  const lines: string[] = [];
  for (const sc of sidecars) {
    const path = `${assetsFolder}/${sc.filename}`.replace(/%/g, "%25");
    // Angle destinations keep spaces and punctuation portable in Obsidian
    // and Pandoc. Preserve the existing links for plain filenames.
    const destination = /[\s()'<>]/.test(path)
      ? `<${path.replace(/</g, "%3C").replace(/>/g, "%3E")}>` : path;
    lines.push(`![${sc.alt}](${destination})`);
  }
  return lines.join("\n\n");
}
