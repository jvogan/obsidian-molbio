const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const ASCII_EM_WIDTH = new Float64Array(128);
const ASCII_INK_UP_SANS = new Float64Array(128);
const ASCII_INK_DOWN_SANS = new Float64Array(128);
const ASCII_INK_UP_MONO = new Float64Array(128);
const ASCII_INK_DOWN_MONO = new Float64Array(128);

for (let code = 0; code < 128; code++) {
  const ch = String.fromCharCode(code);
  ASCII_EM_WIDTH[code] = /[ilI1|.,'`:;!\s()[\]jtfr-]/u.test(ch) ? 0.36
    : /[MWmw@#%&]/u.test(ch) ? 1
    : /[A-Z0-9]/u.test(ch) ? 0.75 : 0.62;

  if (/\s/u.test(ch)) continue;
  const dotted = ch === "i" || ch === "j";
  const ascender = /[bdfhklt]/u.test(ch);
  const capital = /[A-Z0-9]/u.test(ch);
  const punct = /[!-/:-@[-`{-~]/u.test(ch);
  const lower = /[a-z]/u.test(ch);
  const descender = /[gjpqy,;_()[\]{}|/\\]/u.test(ch);
  const isDash = ch === "-";
  const isDot = ch === ".";

  for (const mono of [false, true]) {
    const dot = mono ? 0.82 : 0.75, tall = mono ? 0.77 : 0.75, cap = mono ? 0.76 : 0.75, xHeight = mono ? 0.56 : 0.55;
    const low = mono ? 0.23 : 0.22, round = mono ? 0.03 : 0.02;
    let up = dotted ? dot : ascender ? tall : capital || punct ? cap : lower ? xHeight : 1;
    let down = descender ? low : ch === "Q" ? 0.1 : round;
    if (isDash) { up = 0.4; down = 0; }
    if (isDot) { up = 0.2; down = round; }
    if (mono) {
      ASCII_INK_UP_MONO[code] = up;
      ASCII_INK_DOWN_MONO[code] = down;
    } else {
      ASCII_INK_UP_SANS[code] = up;
      ASCII_INK_DOWN_SANS[code] = down;
    }
  }
}

const NON_ASCII_CACHE_LIMIT = 512;
const nonAsciiEmWidthCache = new Map<string, number>();
const nonAsciiInkSansCache = new Map<string, { ascent: number; descent: number }>();
const nonAsciiInkMonoCache = new Map<string, { ascent: number; descent: number }>();

function cacheSetBounded<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= NON_ASCII_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Whole displayed characters, including combining marks and joined glyphs. */
export function graphemes(text: string): string[] {
  const len = text.length;
  if (len === 0) return [];
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 128 || code === 13) {
      return Array.from(segmenter.segment(text), ({ segment }) => segment);
    }
  }
  const out = new Array<string>(len);
  for (let i = 0; i < len; i++) out[i] = text[i];
  return out;
}

/**
 * Break only between graphemes. Exports can replace an indivisible overwide
 * cluster with a fitting disclosure, retaining the original in their description.
 */
export function wrapGraphemes(text: string, maxWidth: number, fontPx = 12, overwide?: string): string[] {
  const lines: string[] = [];
  let line = "", width = 0;
  for (const grapheme of graphemes(text)) {
    let display = grapheme;
    let nextWidth = mapTextWidth(display, fontPx);
    if (nextWidth > maxWidth && overwide !== undefined) {
      display = overwide;
      nextWidth = mapTextWidth(display, fontPx);
    }
    if (line && width + nextWidth > maxWidth) {
      lines.push(line);
      line = "";
      width = 0;
    }
    line += display;
    width += nextWidth;
  }
  if (line) lines.push(line);
  return lines;
}

/** Prefer spaces, hard-wrapping long words without breaking displayed characters. */
export function wrapGraphemeWords(text: string, maxWidth: number, fontPx = 12, overwide?: string): string[] {
  const lines: string[] = [];
  const words = [""];
  for (const grapheme of graphemes(text)) {
    words[words.length - 1] += grapheme;
    if (grapheme === " ") words.push("");
  }
  let line = "";
  for (const word of words) {
    const width = mapTextWidth((line + word).trimEnd(), fontPx);
    if (width <= maxWidth) {
      line += word;
      continue;
    }
    if (line) lines.push(line);
    const parts = wrapGraphemes(word, maxWidth, fontPx, overwide);
    lines.push(...parts.slice(0, -1));
    line = parts.at(-1) ?? "";
  }
  if (line) lines.push(line);
  return lines;
}

/** Conservative sans-serif advance shared by map fitting, boxes and exports.
 * Wide/Fullwidth and emoji get at least a full em (1.5em with fallback reserve).
 * Combining marks and join controls stay attached, without a separate advance;
 * multi-base conjuncts/Jamo reserve each base, even in an indivisible cluster.
 */
export function mapTextWidth(text: string, fontPx = 11): number {
  let em = 0;
  let ascii = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 128 || code === 13) {
      ascii = false;
      break;
    }
    em += ASCII_EM_WIDTH[code];
  }
  if (ascii) return em * fontPx;

  const cached = nonAsciiEmWidthCache.get(text);
  if (cached !== undefined) return cached * fontPx;

  em = 0;
  for (const cluster of graphemes(text)) {
    if (/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(cluster)) { em += 1.5; continue; }
    let width = 0;
    for (const char of cluster) width += /[\p{Mark}\u200c\u200d\ufe00-\ufe0f]/u.test(char) ? 0
      : char === "…" ? 1
      : char.codePointAt(0)! > 127 ? 1.5
      : ASCII_EM_WIDTH[char.charCodeAt(0)];
    em += width || 1.5;
  }
  cacheSetBounded(nonAsciiEmWidthCache, text, em);
  return em * fontPx;
}

/**
 * Clear space, in px, a name keeps from each edge of the band or bar it is painted in.
 * It is 0 because the ink estimate below is already an upper bound across
 * faces, so no glyph crosses the edge, and AmpR-like names stay on the Map tab's band at Fit.
 */
export const NAME_BAND_CLEARANCE_PX = 0;

/**
 * The ink a name paints above and below its baseline, in em: its tallest and its
 * lowest glyph, the dot of an i or j and any accent mark included. Upper bounds
 * measured live across the system sans, Inter and Helvetica (what a name on a
 * map arc is painted in: capital, ascender and dot 0.75, x-height 0.55,
 * descender 0.22, round overshoot 0.02) or, with `mono`, a monospace face (the
 * sequence pane's bars: dot 0.82, ascender 0.77, capital 0.76, descender 0.23).
 * An accented capital reaches a full em in either, so a name that fits by these
 * numbers fits in any such face a theme sets.
 */
export function mapTextInk(text: string, mono = false): { ascent: number; descent: number } {
  const upLut = mono ? ASCII_INK_UP_MONO : ASCII_INK_UP_SANS;
  const downLut = mono ? ASCII_INK_DOWN_MONO : ASCII_INK_DOWN_SANS;
  let ascent = 0, descent = 0;
  let ascii = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 128) {
      ascii = false;
      break;
    }
    const up = upLut[code];
    const down = downLut[code];
    if (up > ascent) ascent = up;
    if (down > descent) descent = down;
  }
  if (ascii) return { ascent, descent };

  const cache = mono ? nonAsciiInkMonoCache : nonAsciiInkSansCache;
  const cached = cache.get(text);
  if (cached !== undefined) return cached;

  const dot = mono ? 0.82 : 0.75, tall = mono ? 0.77 : 0.75, cap = mono ? 0.76 : 0.75, xHeight = mono ? 0.56 : 0.55;
  const low = mono ? 0.23 : 0.22, round = mono ? 0.03 : 0.02;
  ascent = 0;
  descent = 0;
  for (const cluster of graphemes(text)) {
    const [base, ...marks] = Array.from(cluster.normalize("NFD"));
    if (!base || /\s/u.test(base)) continue;
    const dotted = /[ij]/u.test(base), ascender = /[bdfhklt]/u.test(base);
    const capital = /[A-Z0-9\u0391-\u03a9]/u.test(base);
    // Dotted, ascender, capital and punctuation, x-height Latin and Greek, Greek with ascenders; else the safe upper bound.
    let up = dotted ? dot : ascender ? tall : capital || /[!-/:-@[-`{-~]/u.test(base) ? cap
      : /[a-z\u03b1\u03b5\u03b9\u03ba\u03bd\u03bf\u03c3\u03c2\u03c4\u03c5\u03c9]/u.test(base) ? xHeight
      : /[\u03b2-\u03b4\u03b6-\u03b8\u03bb\u03bc\u03be\u03c0\u03c1\u03c6-\u03c8]/u.test(base) ? tall : 1;
    let down = /[gjpqy,;_()[\]{}|/\\\u03b2\u03b3\u03b6\u03b7\u03bc\u03be\u03c1\u03c6-\u03c8]/u.test(base) ? low
      : base === "Q" ? 0.1 : base.charCodeAt(0) < 128 || /[\u0391-\u03c9]/u.test(base) ? round : 0.25;
    if (/[-\u2013\u2014]/u.test(base)) { up = 0.4; down = 0; }
    if (/[.\u2026]/u.test(base)) { up = 0.2; down = round; }
    // A cedilla or ogonek hangs below the baseline; every other mark sits above the letter.
    if (marks.some((mark) => /[\u0327\u0328]/u.test(mark))) down = Math.max(down, low);
    if (marks.some((mark) => !/[\u0327\u0328]/u.test(mark))) up = Math.max(up, capital ? 1 : ascender || dotted ? 0.95 : 0.88);
    ascent = Math.max(ascent, up);
    descent = Math.max(descent, down);
  }
  const result = { ascent, descent };
  cacheSetBounded(cache, text, result);
  return result;
}

/** Whether a name painted at `fontPx` in the UI sans and centred on its ink keeps `clearPx` from both edges of a `bandPx` band. */
export function nameFitsBand(text: string, fontPx: number, bandPx: number, clearPx = NAME_BAND_CLEARANCE_PX): boolean {
  const { ascent, descent } = mapTextInk(text);
  return (ascent + descent) * fontPx + 2 * clearPx <= bandPx + 1e-6;
}

/**
 * How far, in em, a name's baseline sits below the middle of its ink. A text
 * shifted down by this (`dy`) from a band's midline has its glyphs centred on it.
 */
export function nameInkCentreDyEm(text: string, mono = false): number {
  const { ascent, descent } = mapTextInk(text, mono);
  return (ascent - descent) / 2;
}

/** Enzyme names draw in the monospace face (0.6 em a glyph), so a capital I stays unlike a lowercase l.
 * Callers add about fontPx / 3 of halo and slack to a width; this one is never narrower than the sans-serif
 * estimate, and always wide enough that the padded box still holds the painted glyph run (HindIII is 9 px wider
 * in monospace). A name the sans-serif estimate already covers keeps that width.
 */
export function enzymeTextWidth(text: string, fontPx = 11): number {
  return Math.max(mapTextWidth(text, fontPx), (text.length * 0.6 - 1 / 3) * fontPx);
}

/** Shorten only at grapheme boundaries; the ellipsis spends the same width budget. */
export function fitMapText(text: string, maxWidth: number, fontPx = 11, middle = false, maxGraphemes = Infinity): string {
  if (text.length <= maxGraphemes && mapTextWidth(text, fontPx) <= maxWidth) return text;
  const chars = graphemes(text);
  if (chars.length <= maxGraphemes && mapTextWidth(text, fontPx) <= maxWidth) return text;
  const candidate = (count: number): string => {
    const tail = middle ? Math.min(Math.floor(count / 2), 16) : 0;
    return `${chars.slice(0, count - tail).join("").trimEnd()}…${tail ? chars.slice(-tail).join("") : ""}`;
  };
  let low = 0, high = Math.min(chars.length - 1, Math.max(0, maxGraphemes - 1));
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    if (mapTextWidth(candidate(count), fontPx) <= maxWidth) low = count;
    else high = count - 1;
  }
  return candidate(low);
}
