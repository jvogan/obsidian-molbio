import { stripPublicFragmentEvidence } from "./fragment-evidence-privacy.mjs";
import { parseGenBankOrigin } from "./genbank-origin.mjs";
import { decodedPrivacyText } from "./markdown-plain-text.mjs";

// Literal IUPAC evidence is shared by Share, GBrain and public-reference indexes.
// Ambiguity codes are never expanded into possible oligos.
export const PRIVATE_DNA_ALPHABET = "ACGTURYSWKMBDHVN";
export const PRIVATE_DNA_WIDTH = 15;
export const PRIVATE_DNA_POSSIBLE_RUN = new RegExp(`[${PRIVATE_DNA_ALPHABET}\\d\\s\\u200b\\u00ad\\u2010-\\u2015#>*_|=-]{${PRIVATE_DNA_WIDTH}}`, "i");

const commonProteinWords = new Set(["characteristically", "consecutively", "interestingly", "statistically"]);
// These biological names also spell residues. A list of names alone supplies
// no sequence evidence; a protein label or fence still gives it that role.
const biologicalNames = new Set([
  "crispr", "dnaseq", "rnaseq", "chipseq", "nfkbia", "nfkbib", "nfkbie",
  "gapdh", "actb", "egfr", "kras", "hras", "nras", "rela", "relb", "smad", "stat",
  "pcr", "qpcr", "facs", "elisa", "myc", "cdk",
  "gfp", "rfp", "yfp", "cfp", "bfp", "egfp", "eyfp", "ecfp", "ebfp", "dsred",
  "mcherry", "mscarlet", "mvenus", "mneongreen", "mturquoise", "mtagbfp", "tdtomato",
  "luc", "fluc", "rluc", "nluc", "lacz", "gus", "uida", "lux",
]);

/** Whether private residue tokens read as a sequence rather than words. A
 * sequence is one token, or blocks of one width whose first and last may be
 * shorter. English words carry more vowels (O and U are rare residues, so
 * they count twice). A single word also has no cluster of five consonants
 * and at most one K, V or Q, common residues but rare English letters.
 * A labelled single token needs no shape. Labels and table cells delimit blocks
 * without requiring a shared width; their combined letters still need residue shape.
 * @param {string[]} blocks residues per token
 * @param {boolean} [labelled]
 * @param {boolean | "header"} [tableCells]
 */
export function sequenceShaped(blocks, labelled = false, tableCells = false) {
  // A single-letter row label ("Panel A") beside a list of known names
  // is still panel metadata. Explicit protein context keeps its usual rule.
  if (!labelled && blocks.every((block, index) => biologicalNames.has(block.toLowerCase())
    || (tableCells && index === 0 && block.length === 1 && blocks.length > 1))) return false;
  if (labelled && blocks.length === 1) return true;
  const letters = blocks.join("").replace(/[^A-Z]/gi, "");
  const ratio = (letters.match(/[AEI]/gi)?.length ?? 0) / letters.length + 2 * (letters.match(/[OU]/gi)?.length ?? 0) / letters.length;
  if (ratio >= 0.3) return false;
  if (blocks.length === 1) return letters.length > 20 || ratio < 0.2 || /[^AEIOUY]{5}/i.test(letters) || /[KVQ].*[KVQ]/i.test(letters);
  // Header cells may hold one to three residues (optionally numbered), or
  // wider equal blocks. Unequal cells need one longer than a gene symbol
  // (eight residues) with its own residue shape, so a qPCR header naming
  // MTHFR or PTPRC does not become a sequence.
  if (tableCells === "header" && blocks.every(block => block.length <= 3)) return true;
  if (labelled || (tableCells && (tableCells !== "header" || blocks.some(block => block.length >= 8 && sequenceShaped([block]))))) return true;
  const width = blocks[blocks.length > 2 ? 1 : 0].length;
  return width >= (tableCells === "header" ? 1 : 5)
    && blocks.every((block, index) => index === 0 || index === blocks.length - 1 ? block.length <= width : block.length === width);
}

/** Sequence lines may wrap within a Markdown block. Inline markup is
 * transparent, but paragraphs, list items, headings and table rows are not.
 * Keep one UTF-16 source offset per residue, never for markup or numbering.
 * Dashes and invisible sequence separators are transparent too. Other
 * punctuation and Markdown block boundaries still end a run.
 * @param {string} source
 * Private evidence is read per line: "protein" (a sequence block or field),
 * "label" (a protein label line) or "plain"; label and plain runs must also
 * be sequence-shaped, else only their sequence-shaped tokens count.
 * @param {((line: string, offset: number) => "protein" | "label" | "plain") | undefined} [privateEvidence]
 * @param {number} [dnaMinimum] Only lower for matching explicitly known primers.
 * @param {boolean} [scanProtein] Skip only when the caller has no protein evidence/index.
 * @param {boolean} [mapDna] Evidence/index readers do not need per-base DNA offsets.
 * @returns {Generator<{kind: "dna" | "protein", value: string, offsets: number[]}>}
 */
export function* biologicalSequenceRuns(source, privateEvidence, dnaMinimum = PRIVATE_DNA_WIDTH, scanProtein = true, mapDna = true) {
  /** @type {{kind: "dna" | "protein", stops: boolean}[]} */
  const scans = [{ kind: "dna", stops: false }];
  if (scanProtein) scans.push({ kind: "protein", stops: false });
  // Asterisks can be Markdown emphasis or literal protein stops. Retain both
  // readings as evidence, so either presentation of a private copy is found.
  if (scanProtein && source.includes("*")) scans.push({ kind: "protein", stops: true });
  for (const { kind, stops } of scans) {
    const mapResidues = kind === "protein" || mapDna;
    const letters = kind === "dna" ? PRIVATE_DNA_ALPHABET : stops ? "A-Z*" : "A-Z";
    const residueWord = new RegExp(`^[${letters}\\d]+$`, "i");
    const residue = new RegExp(`[${letters}]`, "i");
    // Scan within fused tokens instead of discarding an entire word that has
    // a non-residue prefix/suffix. Invalid characters still break the run.
    const tokens = new RegExp(`[${letters}\\d]+|[^${letters}\\d]+`, "gi");
    const sequenceSeparator = /^[\s\u200b\u00ad\-\u2010-\u2015]+$/;
    const minimum = kind === "dna" ? dnaMinimum : 12;
    // The lookahead counts residues, not spaces/digits. It lets a plain,
    // closed line skip short fragments inside ordinary words in native regex.
    const plainDnaRuns = kind === "dna" ? new RegExp(`[${letters}](?=(?:[\\d\\s\\u200b\\u00ad\\-\\u2010-\\u2015]*[${letters}]){${minimum - 1}})[${letters}\\d]*(?:[\\s\\u200b\\u00ad\\-\\u2010-\\u2015]+[${letters}\\d]+)*`, "gi") : null;
    const dnaLetters = new RegExp(`[${letters}]`, "gi");
    const nonDnaLetters = new RegExp(`[^${letters}]`, "gi");
    // Shape levels: 0 plain, 1 label, 2 protein or an outgoing copy.
    let value = "", offsets = [], starts = [], level = 2, previousQuoteDepth = 0, splitCells = false;
    const eligible = text => text.length >= minimum && !(kind === "protein" && commonProteinWords.has(text.toLowerCase()));
    const shaped = function* (text, at, from, shape, cells = false) {
      if (!eligible(text)) return;
      // Column names remain metadata even inside a protein fence. Restrict
      // this exception to a complete semantic header, so actual residue
      // cells and labelled sequence values retain their existing evidence.
      if (privateEvidence && kind === "protein" && cells === "header" && from.length > 1
        && from.every((start, index) => /^\**(?:name|sequence|construct|residues?|protein|peptide|amino|acid|position|length|sample|description|id)\**$/i.test(text.slice(start, from[index + 1])))) return;
      // Degenerate RNA can be read by the protein scanner. Assess its shape
      // as nucleotides too, before the protein U penalty discards the run.
      const shapeText = canonicalBiologicalSequence(text, kind);
      const blocks = kind === "dna" || shape === 2 ? [] : from.map((start, index) => shapeText.slice(start, from[index + 1]));
      if (!blocks.length || sequenceShaped(blocks, shape === 1, cells)) { yield { kind, value: text, offsets: at }; return; }
      for (let index = 0; index < blocks.length; index++) {
        if (blocks.length > 1 && eligible(blocks[index]) && sequenceShaped([blocks[index]], shape === 1)) yield { kind, value: blocks[index], offsets: at.slice(from[index], from[index] + blocks[index].length) };
      }
    };
    const flush = function* () {
      yield* shaped(value, offsets, starts, level, splitCells);
      value = ""; offsets = []; starts = []; level = 2;
    };
    for (const match of source.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
      const evidence = privateEvidence?.(match[1], match.index);
      // Without a sequence label, private residues must be uppercase. Outgoing
      // copies remain permissive: only an indexed k-mer can match.
      const lineLevel = kind === "protein" && evidence === "plain" ? 0 : kind === "protein" && evidence === "label" ? 1 : 2;
      const plainProtein = lineLevel === 0;
      const wholeWord = plainProtein ? /^[A-Z*\d]+$/ : residueWord;
      const separator = plainProtein ? /^\s+$/ : sequenceSeparator;
      let line = match[1], start = match.index, quoteDepth = 0, newItem = false;
      // A repeated quote marker continues its paragraph; a list marker always
      // starts another item. Indented sequence/code continuations stay joined.
      for (;;) {
        const prefix = /^[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+)/.exec(line);
        if (!prefix) break;
        if (prefix[0].trimStart().startsWith(">")) quoteDepth++;
        else newItem = true;
        start += prefix[0].length;
        line = line.slice(prefix[0].length);
      }
      if (!line.trim() || (kind === "dna" && /^ORIGIN[ \t]*$/.test(line)) || /^\s*(?:`{3,}|~{3,})/.test(line) || /^[ \t]*(?:-[ \t]*){3,}$/.test(line)) {
        yield* flush();
        previousQuoteDepth = 0;
        continue;
      }
      const heading = /^[ \t]*#{1,6}(?:[ \t]+|$)/.exec(line);
      // Each table row is its own run; its cells may contain one split sequence.
      const tableRow = line.includes("|");
      // CommonMark permits an unmarked continuation of a quoted paragraph.
      if (!quoteDepth && previousQuoteDepth && !newItem && !heading && !tableRow) quoteDepth = previousQuoteDepth;
      if (newItem || heading || tableRow || quoteDepth !== previousQuoteDepth) yield* flush();
      const nextLine = tableRow ? source.slice(match.index + match[0].length).match(/^[^\r\n]*/)[0]
        .replace(/^(?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+))*/, "") : "";
      // Residues can occupy header cells too, alongside short column symbols.
      splitCells = tableRow && (nextLine.includes("|") && nextLine.includes("-") && /^[\t |:-]+$/.test(nextLine) ? "header" : true);
      previousQuoteDepth = quoteDepth;
      if (heading) { start += heading[0].length; line = line.slice(heading[0].length); }

      let visible = line, positions;
      if (/[<[*_`|&=~]/.test(line)) {
        visible = ""; positions = [];
        let cursor = 0;
        // Keep tag names/attributes and footnote identifiers out of this run.
        // Quoted attributes can themselves contain a > without ending the tag.
        for (const markup of line.matchAll(/<\/?[A-Za-z][^<>"']*(?:(?:"[^"\r\n]*"|'[^'\r\n]*')[^<>"']*)*>|\[\^[^\]\r\n]+\]|&shy;|==|~~|[*_`|]/g)) {
          if (stops && markup[0] === "*") continue;
          if (plainProtein && markup[0] === "&shy;") continue;
          // Markup is transparent to the visible run, but its own literal
          // values still leave the vault. Scan them separately, never joining
          // attribute/footnote text to the surrounding sequence.
          let markupValue = "", markupOffsets = [], markupStarts = [];
          for (const token of markup[0].matchAll(tokens)) {
            if (separator.test(token[0])) continue;
            if (!wholeWord.test(token[0])) {
              yield* shaped(markupValue, markupOffsets, markupStarts, lineLevel);
              markupValue = ""; markupOffsets = []; markupStarts = [];
              continue;
            }
            if (kind === "protein" && residue.test(token[0])) markupStarts.push(markupValue.length);
            for (let index = 0; index < token[0].length; index++) if (residue.test(token[0][index])) {
              markupValue += token[0][index].toUpperCase();
              if (mapResidues) markupOffsets.push(start + markup.index + token.index + index);
            }
          }
          yield* shaped(markupValue, markupOffsets, markupStarts, lineLevel);
          visible += line.slice(cursor, markup.index);
          for (let index = cursor; index < markup.index; index++) positions.push(start + index);
          cursor = markup.index + markup[0].length;
        }
        visible += line.slice(cursor);
        for (let index = cursor; index < line.length; index++) positions.push(start + index);
      }
      // A closed, unformatted line cannot carry DNA to its next line. With
      // no incoming run, only floor-sized candidates need JavaScript offsets.
      // Wrapped, marked-up and open-ended lines retain the general reader.
      const last = visible.at(-1) ?? "";
      if (plainDnaRuns && !positions && !value && last && !residue.test(last) && !/\d/.test(last) && !sequenceSeparator.test(last)) {
        for (const match of visible.matchAll(plainDnaRuns)) {
          const bases = match[0].replace(nonDnaLetters, "").toUpperCase();
          const at = mapResidues ? [...match[0].matchAll(dnaLetters)].map(base => start + match.index + base.index) : [];
          yield* shaped(bases, at, [], 2);
        }
        continue;
      }
      for (const token of visible.matchAll(tokens)) {
        if (separator.test(token[0])) continue;
        if (!wholeWord.test(token[0])) { yield* flush(); continue; }
        if (residue.test(token[0])) { if (kind === "protein") starts.push(value.length); level = Math.min(level, lineLevel); }
        if (!mapResidues) value += token[0].replace(/\d/g, "").toUpperCase();
        else for (let index = 0; index < token[0].length; index++) if (residue.test(token[0][index])) {
          value += token[0][index].toUpperCase();
          offsets.push(positions ? positions[token.index + index] : start + token.index + index);
        }
      }
      if (heading || tableRow) yield* flush();
    }
    yield* flush();
  }
}

/** Canonical nucleotide k-mers include both strands, including IUPAC-only
 * runs read by the protein scanner. Other proteins keep their order and U
 * residues. Also used for public-reference sequence indexes.
 * @param {string} value
 * @param {"dna" | "protein"} kind
 */
function canonicalBiologicalSequence(value, kind) {
  const upper = value.toUpperCase();
  return kind === "dna" || /^[ACGTURYSWKMBDHVN]+$/.test(upper) ? upper.replace(/U/g, "T") : upper;
}

export function* biologicalSequenceKmers(value, kind) {
  const normalized = canonicalBiologicalSequence(value, kind);
  const strands = kind === "dna" || /^[ACGTRYSWKMBDHVN]+$/.test(normalized) ? [normalized, Array.from(normalized, base =>
    "TGCAYRSWMKVHDBN"["ACGTRYSWKMBDHVN".indexOf(base)] ?? base).reverse().join("")] : [normalized];
  const width = kind === "dna" ? Math.min(PRIVATE_DNA_WIDTH, normalized.length) : 12;
  for (const strand of strands) for (let offset = 0; offset + width <= strand.length; offset++) {
    yield strand.slice(offset, offset + width);
  }
}

const biologicalMatchWitnesses = new WeakMap();
export function privateBiologicalSequenceMatchWitness(match) {
  return biologicalMatchWitnesses.get(match) ?? match.sequence;
}

/** Matched k-mer intervals are coalesced, then split at source line endings.
 * Each fragment retains its matching k-mer separately from the grouping key.
 * @param {string} source
 * @param {ReadonlySet<string>} dnaKmers
 * @param {ReadonlySet<string>} proteinKmers
 */
export function* privateBiologicalSequenceMatches(source, dnaKmers, proteinKmers) {
  yield* literalPrivateBiologicalSequenceMatches(source, dnaKmers, proteinKmers);
  if (!/[&%]/.test(source)) return;
  const decoded = decodedPrivacyText(source);
  if (decoded.text === source) return;
  for (const match of literalPrivateBiologicalSequenceMatches(decoded.text, dnaKmers, proteinKmers)) {
    const start = decoded.originalOffset(match.start), end = decoded.originalOffset(match.end, true);
    const mapped = { ...match, start, end, text: source.slice(start, end) };
    biologicalMatchWitnesses.set(mapped, privateBiologicalSequenceMatchWitness(match));
    yield mapped;
  }
}

function* literalPrivateBiologicalSequenceMatches(source, dnaKmers, proteinKmers) {
  if (dnaKmers.size === 0 && proteinKmers.size === 0) return;
  // Only explicitly known primer records add sub-floor widths. Ordinary DNA
  // evidence and all protein evidence keep their fixed-width readers.
  const dnaWidths = [...new Set([...dnaKmers].map(value => value.length))];
  const dnaMinimum = Math.min(PRIVATE_DNA_WIDTH, ...dnaWidths);
  for (const run of biologicalSequenceRuns(source, undefined, dnaMinimum, proteinKmers.size > 0)) {
    const index = run.kind === "dna" ? dnaKmers : proteinKmers;
    if (index.size === 0) continue;
    const value = canonicalBiologicalSequence(run.value, run.kind);
    for (const width of run.kind === "dna" ? dnaWidths : [12]) {
      let start = -1, end = 0, coveredStart = -1, coveredEnd = -1;
      const fragmentWitnesses = new Map();
      const fragments = function* () {
        const sequence = value.slice(start, start + width);
        const fragment = (from, to, first) => {
          // Only widen a match: casing cannot distinguish a word from copied
          // residues. Withhold the whole touched token, including fused words,
          // so neither a copied residue nor a stray letter hugs the marker.
          // Reuse an expanded token when it contains several disjoint hits.
          if (from < coveredEnd) { from = coveredStart; to = Math.max(to, coveredEnd); }
          while (from > 0 && /[\p{L}\p{N}]/u.test(source[from - 1])) from--;
          while (to < source.length && /[\p{L}\p{N}]/u.test(source[to])) to++;
          coveredStart = from; coveredEnd = to;
          const match = { start: from, end: to, text: source.slice(from, to), sequence };
          biologicalMatchWitnesses.set(match, fragmentWitnesses.get(first) ?? sequence);
          return match;
        };
        let first = start, fragmentStart = run.offsets[start], previous = fragmentStart;
        for (let offset = start + 1; offset < end; offset++) {
          const current = run.offsets[offset];
          if (/[\r\n]/.test(source.slice(previous + 1, current))) {
            yield fragment(fragmentStart, previous + 1, first);
            first = offset; fragmentStart = current;
          }
          previous = current;
        }
        yield fragment(fragmentStart, previous + 1, first);
      };
      for (let offset = 0; offset + width <= value.length; offset++) {
        const witness = value.slice(offset, offset + width);
        if (!index.has(witness)) continue;
        if (start >= 0 && offset > end) { yield* fragments(); start = -1; fragmentWitnesses.clear(); }
        const uncovered = start < 0 ? offset : end;
        if (start < 0) { start = offset; fragmentWitnesses.set(start, witness); }
        // Each newly covered line keeps a window that actually touches it.
        // The grouping sequence stays unchanged for wrapped-copy formatting.
        for (let at = uncovered; at < offset + width; at++) if (at > start
          && /[\r\n]/.test(source.slice(run.offsets[at - 1] + 1, run.offsets[at]))) fragmentWitnesses.set(at, witness);
        end = offset + width;
      }
      if (start >= 0) yield* fragments();
    }
  }
}

function columnWidth(text, start = 0) {
  let column = start;
  for (const char of text) column += char === "\t" ? 4 - column % 4 : 1;
  return column - start;
}

/** The rest of a line after its quote marker. A tab after ">" gives one
 * column to the optional space and keeps its other columns as indent. */
function afterQuote(line, marker, column) {
  if (!marker.endsWith("\t")) return { line: line.slice(marker.length), column: column + columnWidth(marker, column) };
  const at = column + columnWidth(marker.slice(0, -1), column);
  return { line: " ".repeat(3 - at % 4) + line.slice(marker.length), column: at + 1 };
}

/** Strip the explicit quote/list containers on a fence's opening line. */
function openingLine(line, column = 0) {
  const containers = [];
  for (;;) {
    const quote = /^ {0,3}>[ \t]?/.exec(line);
    if (quote) {
      containers.push({ quote: true });
      ({ line, column } = afterQuote(line, quote[0], column));
      continue;
    }
    const list = /^ {0,3}(?:[-+*]|\d{1,9}[.)])([ \t]+)/.exec(line);
    if (!list) break;
    const indent = columnWidth(list[0], column);
    containers.push({ indent });
    column += indent;
    line = line.slice(list[0].length);
  }
  return { line, containers };
}

function continuationLine(line, containers) {
  let column = 0;
  for (const container of containers) {
    if (container.quote) {
      const prefix = /^ {0,3}>[ \t]?/.exec(line);
      if (!prefix) return /^\s*$/.test(line) ? { line: "", column } : null;
      ({ line, column } = afterQuote(line, prefix[0], column));
    } else {
      const prefix = /^[ \t]*/.exec(line)[0];
      let width = 0, chars = 0;
      while (chars < prefix.length && width < container.indent) {
        width += prefix[chars++] === "\t" ? 4 - (column + width) % 4 : 1;
      }
      if (width < container.indent) return /^\s*$/.test(line) ? { line: "", column } : null;
      line = " ".repeat(width - container.indent) + line.slice(chars);
      column += container.indent;
    }
  }
  return { line, column };
}

/** CommonMark fences, including quote/list containers. Offsets index the source string.
 * YAML frontmatter is not Markdown. Unclosed ranges stop at their container's
 * boundary (or EOF for a top-level fence), never at an unrelated closing fence.
 * @param {string} source
 * @returns {Array<{ start: number, end: number, info: string, closed: boolean, containerDepth: number, unwrapped: string }>}
 */
export function fencedCodeRanges(source) {
  const ranges = [];
  const frontmatter = /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)[\s\S]*?(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\r|\n|$)/.exec(source);
  let open;
  let context = [];
  const finish = (end, closed) => {
    ranges.push({ start: open.start, end, info: open.info, closed, containerDepth: open.containers.length, unwrapped: open.lines.join("") });
    open = undefined;
  };
  for (const match of source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    if (frontmatter && match.index < frontmatter[0].length) continue;
    if (open) {
      const continued = continuationLine(match[1], open.containers);
      if (continued !== null) {
        const { line, column } = continued;
        const unindented = line.replace(new RegExp(`^ {0,${open.indent}}`), "");
        open.lines.push(unindented + match[2]);
        // The closer's indent in columns from the container's column, a tab to
        // the next multiple of four, as in CommonMark: "> \t```" closes.
        const lead = /^[ \t]*/.exec(line)[0];
        let width = 0;
        for (const char of lead) width += char === "\t" ? 4 - (column + width) % 4 : 1;
        if (width <= 3 && new RegExp(`^${open.marker}{${open.length},}[ \\t]*$`).test(line.slice(lead.length))) finish(match.index + match[0].length, true);
        continue;
      }
      finish(match.index, false);
    }
    // A fence can begin on a continuation of an earlier list item, rather
    // than beside its bullet. Carry only containers the current line retains.
    let continued = continuationLine(match[1], context);
    if (continued === null) { context = []; continued = { line: match[1], column: 0 }; }
    const opening = openingLine(continued.line, continued.column);
    const { line } = opening;
    const containers = [...context, ...opening.containers];
    context = containers;
    const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      open = { start: match.index, marker: fence[1][0], length: fence[1].length, info: fence[2].trim(), containers, indent: /^ */.exec(line)[0].length, lines: [line + match[2]] };
    }
  }
  if (open) finish(source.length, false);
  return ranges;
}

/** Indented Markdown code after accounting for list/quote containers.
 * Indentation cannot interrupt an existing paragraph; list continuation prose
 * uses its container's indentation before the four code columns are counted.
 * @param {string} source
 * @param {ReadonlyArray<{ start: number, end: number }>} [fences]
 * @returns {Array<{ start: number, end: number }>}
 */
export function indentedCodeRanges(source, fences = fencedCodeRanges(source)) {
  const ranges = [];
  let context = [], paragraph = false, fenceIndex = 0;
  for (const match of source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    let continued = continuationLine(match[1], context);
    if (continued === null) { context = []; paragraph = false; continued = { line: match[1], column: 0 }; }
    const opening = openingLine(continued.line, continued.column);
    if (opening.containers.length) paragraph = false;
    context = [...context, ...opening.containers];
    while (fenceIndex < fences.length && fences[fenceIndex].end <= match.index) fenceIndex++;
    if (fenceIndex < fences.length && fences[fenceIndex].start <= match.index) { paragraph = false; continue; }
    const line = opening.line;
    if (!line.trim()) { paragraph = false; continue; }
    if (/^(?: {4}| {0,3}\t)/.test(line)) {
      if (!paragraph) ranges.push({ start: match.index, end: match.index + match[0].length });
      continue;
    }
    paragraph = !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|(?:=+|-+)[ \t]*$)/.test(line);
  }
  return ranges;
}

/** Hide code from marker scans while preserving line endings and offsets.
 * @param {string} source
 * @returns {string}
 */
export function maskFencedCode(source) {
  let output = source;
  for (const range of fencedCodeRanges(source).reverse()) {
    output = output.slice(0, range.start) + source.slice(range.start, range.end).replace(/[^\r\n]/g, " ") + output.slice(range.end);
  }
  return output;
}

/** An info string on an archive-like opening line, not an ordinary mention.
 * Include unsupported indentation/table containers for the fail-closed backstop.
 */
function archiveEnvelope(source) {
  return /^[ \t>|+*.()\d-]*(?:`{3,}|~{3,})molbio-genbank-original(?=[ \t|\r\n]|$)[^`\r\n]*\r?$/m.exec(source);
}

/** Archives never leave the vault, even if malformed or explicitly shared. */
export function projectGenBankArchives(source) {
  let output = stripPublicFragmentEvidence(source);
  for (const range of fencedCodeRanges(output).reverse()) {
    if (range.info !== "molbio-genbank-original") continue;
    output = output.slice(0, range.start) + "Original GenBank import withheld from this package.\n" + output.slice(range.end);
  }
  // A surviving archive-like opening means its envelope was not understood.
  const envelope = archiveEnvelope(output);
  if (envelope) {
    const start = envelope.index;
    return { text: output.slice(0, start) + "Original GenBank import withheld from this package.\n", needsReview: true };
  }
  return { text: output, needsReview: false };
}

export function withholdGenBankArchives(source) {
  return projectGenBankArchives(source).text;
}

/** Evidence recovery is deliberately broader than Markdown rendering or exact
 * Original import export. Never use these recovered bytes to export an import.
 */
export function readGenBankArchiveEvidence(source) {
  const marker = "molbio-genbank-original";
  if (!source.includes(marker)) return { archives: [], sequences: [], proteins: [], spans: [], needsReview: false };
  const ranges = fencedCodeRanges(source).filter(range => range.info === marker);
  // Recover literal indentation and single table cells without changing the
  // normal fence scanner: archive-like envelopes keep the end-of-file backstop.
  const lines = [...source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i][1];
    const start = lines[i].index;
    if (!line.includes(marker) || ranges.some(range => start >= range.start && start < range.end)) continue;
    const indent = /^([ \t]{4,})(?:`{3,}|~{3,})molbio-genbank-original[ \t]*$/.exec(line);
    const table = /^\s*\| ((?:`{3,}|~{3,})molbio-genbank-original)[ \t]*\|\s*$/.exec(line);
    if (!indent && !table) continue;
    const unwrap = value => indent
      ? (value.startsWith(indent[1]) ? value.slice(indent[1].length) : null)
      : /^\s*\| ([\s\S]*) \|\s*$/.exec(value)?.[1] ?? null;
    const opening = unwrap(line);
    const fence = /^(`{3,}|~{3,})/.exec(opening)[1];
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
    const recovered = [opening + lines[i][2]];
    for (let j = i + 1; j < lines.length; j++) {
      const value = unwrap(lines[j][1]);
      if (value === null) break;
      recovered.push(value + lines[j][2]);
      if (!closing.test(value)) continue;
      ranges.push({ start, end: lines[j].index + lines[j][0].length, closed: true, unwrapped: recovered.join("") });
      i = j;
      break;
    }
  }
  const archives = [], sequences = [], proteins = [], spans = [];
  let needsReview = false;
  let remaining = source;
  for (const range of ranges.sort((a, b) => b.start - a.start)) {
    remaining = remaining.slice(0, range.start) + remaining.slice(range.end);
    if (!range.closed) { needsReview = true; continue; }
    const normalized = range.unwrapped.replace(/\r\n?/g, "\n");
    const rows = normalized.split("\n");
    try {
      const header = JSON.parse(rows[1]);
      if (header.version !== 1 || !Number.isSafeInteger(header.unrenderedCount) || header.unrenderedCount < 1) throw new Error("header");
      if (rows.at(-1) === "") rows.pop();
      rows.pop(); // The scanner bounded this payload with a matching fence.
      let originalText = rows.slice(2).join("\n");
      // Preserve exact captured bytes when the length header is still valid.
      const headerEnd = range.unwrapped.indexOf("\n") + 1;
      const payloadStart = range.unwrapped.indexOf("\n", headerEnd) + 1;
      const exact = range.unwrapped.slice(payloadStart, payloadStart + header.originalLength);
      if (Number.isSafeInteger(header.originalLength) && header.originalLength >= 0
        && /^\r?\n(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$)/.test(range.unwrapped.slice(payloadStart + header.originalLength))) originalText = exact;
      archives.push({ version: 1, unrenderedCount: header.unrenderedCount, originalText });
      const recordLines = originalText.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
      const locus = recordLines.find(line => line.startsWith("LOCUS"))?.match(/^LOCUS\s+\S+\s+(\d+)\s+bp\b/i);
      const origin = recordLines.findIndex(line => line.startsWith("ORIGIN"));
      const end = recordLines.findIndex(line => line.startsWith("//"));
      if (!locus || origin < 0 || end <= origin) throw new Error("record");
      const parsed = parseGenBankOrigin(recordLines.slice(origin + 1, end));
      if (parsed.invalidCharacters.length || parsed.sequence.length !== Number(locus[1])) throw new Error("sequence");
      sequences.push(parsed.sequence);
      // Qualifiers wrap across GenBank lines; index the contiguous translation,
      // including k-mers crossing those line boundaries, as Share does.
      const features = recordLines.slice(0, origin).join("\n");
      for (const match of features.matchAll(/\/translation="([^"]+)"/g)) {
        proteins.push(match[1].replace(/\s/g, "").toUpperCase());
      }
      for (const line of recordLines.slice(0, origin)) {
        const span = line.replace(/^[A-Z][A-Z_ ]{0,11}\s+|^ {12}/, "").trim();
        if (span.length >= 40) {
          spans.push(span);
          for (const sentence of span.split(/(?<=[.!?])\s+/)) if (sentence.length >= 40) spans.push(sentence);
        }
      }
    } catch { needsReview = true; }
  }
  return { archives, sequences, proteins, spans, needsReview: needsReview || archiveEnvelope(remaining) !== null };
}

export function privateGenBankArchiveReviewReason(note) {
  return `Public export blocked: ${note} has an original GenBank archive that needs review before sharing.`;
}
