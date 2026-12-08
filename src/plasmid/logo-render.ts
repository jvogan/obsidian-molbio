/**
 * logo-render.ts — Sequence logo computation and SVG renderer.
 *
 * Zero Obsidian imports. Pure functions testable in Node.
 *
 * Information-content formula:
 *   Let H = -sum(p * log2(p)) for each non-gap letter frequency p
 *   Let gapPenalty = 1 - (gap fraction in column)
 *   informationContent = (log2(|alphabet|) - H) * gapPenalty
 *
 * Color scheme:
 *   A: #4caf50  C: #2196f3  G: #9e9e9e  T: #f44336
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/** Per-column data for a sequence logo. */
export interface LogoColumn {
  /** The aligned column index (0-based). */
  column: number;
  /** Frequency of each letter in this column. */
  frequencies: Record<string, number>;
  /** Shannon information content in bits (0-2 for DNA). */
  informationContent: number;
  /** Alphabet-specific maximum (DNA/RNA 2 bits; protein log2(20)). */
  maxInformationContent: number;
  alphabet: LogoAlphabet;
  /** Letters sorted by frequency desc, each annotated with its height share. */
  stack: { letter: string; share: number }[];
}

export interface LogoOptions {
  columnWidth?: number; // default 14
  height?: number;      // default 60
}

export type LogoAlphabet = "dna" | "rna" | "protein";

export interface ComputeLogoOptions {
  /** Auto-detected when omitted. */
  alphabet?: LogoAlphabet | "auto";
}

// ────────────────────────────────────────────────────────────────────────────
// Base colors
// ────────────────────────────────────────────────────────────────────────────

const BASE_COLORS: Record<string, string> = {
  A: "#4caf50",
  C: "#2196f3",
  G: "#9e9e9e",
  T: "#f44336",
  U: "#f44336",
};

const DNA_LETTERS = ["A", "C", "G", "T"];
const RNA_LETTERS = ["A", "C", "G", "U"];
const PROTEIN_LETTERS = [
  "A", "R", "N", "D", "C", "Q", "E", "G", "H", "I",
  "L", "K", "M", "F", "P", "S", "T", "W", "Y", "V",
];
export const PROTEIN_LOGO_COLORS: Readonly<Record<string, string>> = {
  A: "#80a0f0", V: "#80a0f0", I: "#80a0f0", L: "#80a0f0", M: "#80a0f0",
  F: "#80a0f0", W: "#80a0f0", Y: "#80a0f0",
  K: "#f01505", R: "#f01505", H: "#f01505",
  D: "#c048c0", E: "#c048c0",
  S: "#15a4a4", T: "#15a4a4", N: "#15a4a4", Q: "#15a4a4",
  C: "#f08080", G: "#f09048", P: "#c0c000",
};
const PROTEIN_COLORS = PROTEIN_LOGO_COLORS;

export function detectLogoAlphabet(alignment: string[]): LogoAlphabet {
  const symbols = new Set(
    alignment.join("").toUpperCase().replace(/[-.\s]/g, "").split(""),
  );
  const nucleotideSymbols = new Set("ACGTUNRYSWKMBDHV");
  if ([...symbols].some((symbol) => !nucleotideSymbols.has(symbol))) return "protein";
  return symbols.has("U") && !symbols.has("T") ? "rna" : "dna";
}

// ────────────────────────────────────────────────────────────────────────────
// Logo computation
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute per-column frequencies and information content for a DNA alignment.
 * Gap characters ("-") are excluded from frequency computation but reduce IC.
 */
export function computeLogoColumns(
  alignment: string[],
  options: ComputeLogoOptions = {},
): LogoColumn[] {
  if (alignment.length === 0) return [];

  const alphabet = options.alphabet && options.alphabet !== "auto"
    ? options.alphabet
    : detectLogoAlphabet(alignment);
  const letters = alphabet === "protein"
    ? PROTEIN_LETTERS
    : alphabet === "rna"
      ? RNA_LETTERS
      : DNA_LETTERS;
  const maxInformationContent = Math.log2(letters.length);
  const alignLen = alignment[0].length;
  const nSeqs = alignment.length;
  const columns: LogoColumn[] = [];

  for (let col = 0; col < alignLen; col++) {
    // Count occurrences of each character
    const counts: Record<string, number> = {};
    for (const seq of alignment) {
      const raw = (seq[col] ?? "-").toUpperCase();
      // T and U are the same biological state in a nucleotide alignment.
      // Auto-detection chooses DNA for a mixed T/U set, so normalize the
      // alternate spelling before computing entropy or evidence penalties.
      const ch = alphabet === "dna" && raw === "U"
        ? "T"
        : alphabet === "rna" && raw === "T"
          ? "U"
          : raw;
      counts[ch] = (counts[ch] ?? 0) + 1;
    }

    // Gap fraction
    const gapCount = counts["-"] ?? 0;
    const gapFraction = gapCount / nSeqs;
    const nonGapTotal = nSeqs - gapCount;

    // Frequencies over the selected biological alphabet (normalized over
    // canonical non-gap residues). Ambiguous calls remain visible as reduced
    // evidence through the gap/unknown penalty rather than being mislabelled.
    const frequencies: Record<string, number> = {};
    const canonicalTotal = letters.reduce((sum, letter) => sum + (counts[letter] ?? 0), 0);
    if (canonicalTotal > 0) {
      for (const letter of letters) {
        const cnt = counts[letter] ?? 0;
        if (cnt > 0) {
          frequencies[letter] = cnt / canonicalTotal;
        }
      }
    }

    // Shannon entropy H = -sum(p * log2(p))
    let H = 0;
    for (const letter of letters) {
      const p = frequencies[letter] ?? 0;
      if (p > 0) {
        H -= p * Math.log2(p);
      }
    }

    // IC = (maxH - H) * gapPenalty
    const unknownFraction = nonGapTotal > 0
      ? Math.max(0, nonGapTotal - canonicalTotal) / nSeqs
      : 0;
    const evidencePenalty = Math.max(0, 1 - gapFraction - unknownFraction);
    const informationContent = (maxInformationContent - H) * evidencePenalty;

    // Stack: letters sorted by frequency desc
    const stack = Object.entries(frequencies)
      .filter(([, p]) => p > 0)
      .sort(([, a], [, b]) => b - a)
      .map(([letter, p]) => ({ letter, share: p }));

    columns.push({
      column: col,
      frequencies,
      informationContent,
      maxInformationContent,
      alphabet,
      stack,
    });
  }

  return columns;
}

// ────────────────────────────────────────────────────────────────────────────
// SVG helpers
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

// ────────────────────────────────────────────────────────────────────────────
// Logo renderer
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render a sequence logo SVG.
 * Each column stacks letters bottom-to-top by frequency,
 * with total column height proportional to informationContent / log2(4).
 */
export function renderLogo(columns: LogoColumn[], opts?: LogoOptions): SVGSVGElement {
  const colWidth = opts?.columnWidth ?? 14;
  const height = opts?.height ?? 60;

  const totalWidth = columns.length * colWidth;

  const svg = svgEl("svg", {
    width: totalWidth,
    height,
    xmlns: SVG_NS,
  }) as unknown as SVGSVGElement;
  svg.setAttribute("class", "molbio-logo-svg");

  for (const col of columns) {
    const xBase = col.column * colWidth;
    const maxIc = Number.isFinite(col.maxInformationContent)
      ? Math.max(1, col.maxInformationContent)
      : 2;
    const icFraction = Math.max(0, Math.min(1, col.informationContent / maxIc));
    const totalColHeight = icFraction * height;

    // Stack letters from bottom to top
    let yBottom = height; // start at bottom

    for (const { letter, share } of col.stack) {
      const letterHeight = share * totalColHeight;
      if (letterHeight < 2) continue; // skip tiny letters

      const yTop = yBottom - letterHeight;

      // Font size scales with letter height
      const fontSize = Math.max(4, letterHeight);

      // Center horizontally within column
      const xCenter = xBase + colWidth / 2;

      const isProtein = col.alphabet === "protein";
      const colorToken = isProtein
        ? `--molbio-logo-aa-${letter.toLowerCase()}`
        : `--molbio-logo-${letter.toLowerCase()}`;
      const fallbackColor = isProtein
        ? (PROTEIN_COLORS[letter] ?? "#888")
        : (BASE_COLORS[letter] ?? "#888");
      const text = svgEl("text", {
        x: xCenter,
        // Position text in the middle of its allotted vertical band
        y: yTop + letterHeight / 2,
        "text-anchor": "middle",
        "dominant-baseline": "central",
        "font-family": "monospace",
        "font-size": fontSize,
        "font-weight": "700",
        // Letter color is controlled by CSS via the data-letter attribute so
        // dark mode can override it. Branch strictly on alphabet so DNA
        // tokens never override A/C/G/T in protein logos.
        "data-letter": letter,
        "data-alphabet": col.alphabet,
        fill: `var(${colorToken}, ${fallbackColor})`,
        class: `molbio-logo-letter molbio-logo-letter-${letter}`,
      });
      text.textContent = letter;

      // Scale text to fit within column width and letterHeight
      // Use transform to squash/stretch as needed
      const scaleX = colWidth / fontSize;
      const scaleY = letterHeight / fontSize;

      text.setAttribute(
        "transform",
        `translate(${xCenter}, ${yTop + letterHeight / 2}) scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)}) translate(${(-xCenter).toFixed(3)}, ${(-(yTop + letterHeight / 2)).toFixed(3)})`,
      );

      // Native SVG <title> tooltip so hovering a letter shows the
      // column position (1-based) and the letter's frequency share. Helps
      // operators read off conservation without an external hover card.
      const titleEl = svgEl("title", {});
      const pct = (share * 100).toFixed(0);
      titleEl.textContent = `${letter} · position ${col.column + 1} · ${pct}%`;
      text.appendChild(titleEl);

      svg.appendChild(text);
      yBottom = yTop;
    }
  }

  return svg;
}
