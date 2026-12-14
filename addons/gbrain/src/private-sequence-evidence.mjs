import { biologicalSequenceRuns, biologicalSequenceKmers, readGenBankArchiveEvidence, fencedCodeRanges, sequenceShaped, PRIVATE_DNA_ALPHABET, PRIVATE_DNA_WIDTH, PRIVATE_DNA_POSSIBLE_RUN } from "./genbank-archive-privacy.mjs";
import { decodedPrivacyText, markdownFenceLanguage, markdownPlainText } from "./markdown-plain-text.mjs";

/** Share and GBrain use the same private residue evidence, including ordinary
 * note bodies, protein contexts and original GenBank imports.
 * @param {string} source
 * @param {ReturnType<typeof readGenBankArchiveEvidence>} [archiveEvidence]
 * @param {boolean} [proteinNote]
 */
export function privateBiologicalSequenceRuns(source, archiveEvidence = readGenBankArchiveEvidence(source), proteinNote = false) {
  /** @type {Map<string, {kind: "dna" | "protein", value: string}>} */
  const sequences = new Map();
  // Read maximal whole-word base runs first. ORIGIN groups, numbered blocks
  // and wrapped FASTA are one long sequence, never many private short tokens.
  // Only a standalone word gets the short-token density guard.
  const decoded = /[&%]/.test(source) ? decodedPrivacyText(source).text : source;
  const readings = new Set([source, decoded]);
  if (/[<`*_\u200b\u00ad]/.test(decoded)) readings.add(markdownPlainText(decoded, { mapped: false }).text);
  for (const reading of readings) for (const match of reading.matchAll(/(?<![\p{L}\p{N}_])[ACGTURYSWKMBDHVN]+(?:[\s\d]+[ACGTURYSWKMBDHVN]+)*(?![\p{L}\p{N}_])/giu)) {
    const blocks = match[0].match(/[A-Z]+/gi) ?? [];
    if (!blocks.length) continue;
    // Grouped sequence blocks have a stable width and base-rich groups.
    // A short terminal group needs wrapping/numbering or at least three
    // groups; a sentence's "a", "at", "that" and "data" are not groups.
    const width = blocks.length > 2 ? blocks[1].length : Math.max(...blocks.map(block => block.length));
    const grouped = blocks.length > 1 && width >= 5 && blocks.every((block, index) =>
      (block.match(/[ACGTU]/gi)?.length ?? 0) >= block.length * 0.8
      && (index === 0 || index === blocks.length - 1 ? block.length <= width : block.length === width)
      && (block.length >= 5 || blocks.length >= 3 || /[\r\n\d]/.test(match[0])));
    for (const token of grouped ? [blocks.join("")] : blocks) {
      const value = token.toUpperCase().replace(/U/g, "T");
      if (value.length < PRIVATE_DNA_WIDTH && (grouped || value.length < 10
        || (value.match(/[ACGT]/g)?.length ?? 0) < value.length * 0.8)) continue;
      sequences.set(`dna:${value}`, { kind: "dna", value });
    }
  }
  // Callers read parsed frontmatter separately, preserving YAML ancestry and
  // scalar boundaries. Do not also interpret its punctuation as Markdown.
  // Parsed values omit YAML comments, so front matter that may hold one is
  // still read here as text: a sequence in a comment remains evidence.
  source = source.replace(/^\uFEFF?---[ \t]*(?:\r\n|\r|\n)[\s\S]*?(?:\r\n|\r|\n)---[ \t]*(?:\r\n|\r|\n|$)/,
    block => block.includes("#") ? block : "");
  // Plain prose with no possible 15-base or 12-residue run needs no offset
  // arrays. This is only a negative check: markup, FASTA/fence syntax and
  // protein labels always take the full reader. The character classes allow
  // every separator the reader can join, plus headings and quote containers.
  const proteinPossible = /[<`~*_=]|\[\^|&shy;|(?:protein|peptide|amino[ -]?acid|translation)(?:[ \t]+sequence)?[ \t]*(?::|\||$)/im.test(source)
    || /[A-Z\d\s\u200b\u00ad\u2010-\u2015#>*_|=-]{12}/.test(source);
  if (!archiveEvidence.sequences.length && !archiveEvidence.proteins.length
    && !proteinPossible && !PRIVATE_DNA_POSSIBLE_RUN.test(source)) return [...sequences.values()];
  const hasCarriageReturns = source.includes("\r");
  /** @type {Map<number, "protein" | "label" | "plain">} */
  const contexts = new Map();
  const explicitProteinLines = new Set();
  // Each fence's info word and quote depth; a quoted fence repeats its markers.
  const fences = fencedCodeRanges(source).map(range => ({
    ...range,
    info: markdownFenceLanguage(range.info.toLowerCase()),
    quotes: (/^(?:[ \t]*>)*/.exec(source.slice(range.start, source.indexOf("\n", range.start) >>> 0))?.[0].split(">").length ?? 1) - 1,
  }));
  /** @param {string} line @param {number} offset @returns {"protein" | "label" | "plain"} */
  const privateEvidence = (line, offset) => {
    const cached = contexts.get(offset);
    if (cached) return cached;
    const fence = fences.find(range => range.start < offset && offset < range.end);
    const info = fence?.info ?? "";
    // Strip the fence's own quote markers; a remaining > starts a FASTA line.
    const content = line.replace(new RegExp(`^(?:[ \\t]*>[ \\t]?){0,${fence?.quotes ?? 0}}`), "");
    // FASTA descriptions are prose. Table headers can contain residues, so
    // retain their protein fence or label before applying the name exception.
    const described = Boolean(fence) && /^[ \t]*>/.test(content);
    const context = described ? "plain" : proteinSequenceContext(content, info, proteinNote);
    if (context !== "plain" && proteinSequenceContext(content, info) !== "plain") explicitProteinLines.add(offset);
    contexts.set(offset, context);
    return context;
  };
  for (const value of archiveEvidence.sequences) {
    sequences.set(`dna:${value}`, { kind: "dna", value });
  }
  for (const protein of archiveEvidence.proteins) {
    for (const match of protein.matchAll(/[A-Z*]{12,}/g)) {
      sequences.set(`protein:${match[0]}`, { kind: "protein", value: match[0] });
    }
  }
  for (const { kind, value, offsets } of biologicalSequenceRuns(source, privateEvidence, PRIVATE_DNA_WIDTH, proteinPossible, false)) {
    const lineStart = kind === "protein" ? Math.max(source.lastIndexOf("\n", offsets[0] - 1), hasCarriageReturns ? source.lastIndexOf("\r", offsets[0] - 1) : -1) + 1 : 0;
    if (kind === "protein" && /^[ACGTUN]+$/.test(value) && !explicitProteinLines.has(lineStart)) continue;
    sequences.set(`${kind}:${value}`, { kind, value });
  }
  // Read each labelled container separately: a label in one table cell must
  // never lend protein context to its neighbours. These are evidence strings,
  // not outgoing offsets; withholding still uses the original public source.
  for (const text of labelledProteinBlocks(source, fences)) {
    for (const { kind, value } of biologicalSequenceRuns(text, () => "label")) {
      if (kind === "protein" && !/^[ACGTUN]+$/.test(value)) sequences.set(`protein:${value}`, { kind, value });
    }
  }
  // Preserve uppercase residue evidence inside an otherwise lowercase token,
  // without reintroducing descriptions or headers excluded above.
  for (const match of source.matchAll(/[A-Z*]{12,}/g)) {
    const offset = match.index ?? 0;
    const lineStart = Math.max(source.lastIndexOf("\n", offset - 1), hasCarriageReturns ? source.lastIndexOf("\r", offset - 1) : -1) + 1;
    if (contexts.get(lineStart) !== "plain" || /^[ACGTUN]+$/.test(match[0])) continue;
    for (const run of biologicalSequenceRuns(match[0], () => "plain")) {
      if (run.kind === "protein") sequences.set(`protein:${run.value}`, { kind: "protein", value: run.value });
    }
  }
  return [...sequences.values()];
}

/** Public long DNA also exempts contained private short tokens, on either
 * strand. Callers still require two independent sources (or curated DNA);
 * a pair of standalone short quotes never establishes long-DNA provenance.
 * @param {string} value
 * @param {"dna" | "protein"} kind
 * @param {Iterable<number>} [shortDnaWidths]
 */
export function* publicBiologicalSequenceKmers(value, kind, shortDnaWidths = []) {
  yield* biologicalSequenceKmers(value, kind);
  if (kind !== "dna" || value.length < PRIVATE_DNA_WIDTH) return;
  for (const width of shortDnaWidths) {
    if (width < 10 || width >= PRIVATE_DNA_WIDTH) continue;
    for (let offset = 0; offset + width <= value.length; offset++) {
      yield* biologicalSequenceKmers(value.slice(offset, offset + width), "dna");
    }
  }
}

/** Count the containing long window as public provenance, rather than a
 * short substring alone: two unrelated flanks must not promote a short copy.
 * @param {string} value
 * @param {"dna" | "protein"} kind
 * @param {ReadonlySet<string>} candidates
 * @param {Iterable<number>} shortDnaWidths
 */
export function* publicBiologicalSequenceWindows(value, kind, candidates, shortDnaWidths) {
  windows: for (const window of biologicalSequenceKmers(value, kind)) {
    if (candidates.has(window)) { yield window; continue; }
    if (kind !== "dna" || window.length < PRIVATE_DNA_WIDTH) continue;
    for (const width of shortDnaWidths) for (let offset = 0; offset + width <= window.length; offset++) {
      if (candidates.has(window.slice(offset, offset + width))) { yield window; continue windows; }
    }
  }
}

/** @param {string} line @param {string} info @param {boolean} [proteinNote] @returns {"protein" | "label" | "plain"} */
function proteinSequenceContext(line, info, proteinNote = false) {
  const text = line.replace(/^(?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+))*/, "");
  // A callout title, table cell or formatted label supplies the same context
  // as plain "Protein:". Only classify here; the residue reader retains the
  // original source offsets for withholding the sequence itself.
  const visible = /[<[*_`|#=~]/.test(text) ? markdownPlainText(line, { mapped: false }).text : text;
  if (proteinLabel.test(visible.trim()) && (!text.includes("|") || proteinLabel.test(visibleText(text.split("|", 1)[0]).trim()))) return "label";
  const proteinFence = /^(?:protein|peptide|amino[ -]?acid)\b/i.test(info) || (proteinNote && /^sequence\b/i.test(info));
  if (!proteinFence) return "plain";
  // Keyed sequence values inherit the fence, while descriptive YAML fields
  // still need sequence-shaped content rather than a collection of words.
  const field = /^\s*[\w-]+\s*:\s*(.*)$/.exec(text);
  if (!field) return "protein";
  return field[1].replace(/[^A-Za-z*]/g, "").length >= 12 && residueLine(field[1], true) ? "protein" : "plain";
}

const proteinLabel = /^(?:protein|peptide|amino[ -]?acid|translation)(?:[ \t]+sequence)?\s*:/i;
const proteinKey = /^(?:protein|peptide|amino[ -]?acid|translation)(?:[ \t]+sequence)?\s*:?[ \t]*$/i;
const visibleText = text => /[<[*_`#=~]/.test(text) ? markdownPlainText(text, { mapped: false }).text : text;

// Metadata can contain ordinary prose even below a protein label. Reject the
// whole prose line before scanning tokens, so a long word cannot become a
// fallback peptide and fragments across the line cannot be joined.
const residueLine = (text, labelled = false) => {
  const residues = text.replace(/[\u200b\u00ad\-\u2010-\u2015]/g, "");
  const blocks = residues.trim().split(/[ \t]+/).map(token => token.replace(/\d/g, "")).filter(Boolean);
  return /^[A-Za-z*\d \t]*$/.test(residues) && blocks.length > 0 && sequenceShaped(blocks, labelled);
};

/** Protein labels scope to their paragraph, heading section, callout or
 * table column. Fences retain their existing language/FASTA rules above.
 * @param {string} source @param {{start: number, end: number}[]} fences
 */
function* labelledProteinBlocks(source, fences) {
  if (!/(?:protein|peptide|amino[ -]?acid|translation)|[<*_`=~]/i.test(source)) return;
  let active = false, heading = false, callout = false, depth = 0, parts = [];
  let section = false, sectionDepth = 0;
  let columns = [];
  const flush = () => { const text = parts.join("\n"); parts = []; return text; };
  const lines = [...source.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index];
    if (fences.some(range => range.start <= match.index && match.index < range.end)) {
      yield flush(); active = heading = callout = section = false; columns = []; continue;
    }
    let line = match[1];
    const prefix = /^(?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+))*/.exec(line)[0];
    const quotes = (prefix.match(/>/g) ?? []).length;
    line = line.slice(prefix.length);
    const newCallout = /^\[![^\]]+\][+-]?[ \t]*/.exec(line);
    const newHeading = /^[ \t]*#{1,6}[ \t]+/.exec(line);
    if (newHeading || quotes < sectionDepth) section = false;
    if (quotes !== depth || newCallout || newHeading || /(?:[-+*]|\d+[.)])[ \t]+/.test(prefix)) {
      yield flush(); active = heading = section;
      if (quotes !== depth || newCallout) callout = Boolean(newCallout);
    }
    depth = quotes;
    if (newCallout) line = line.slice(newCallout[0].length);
    if (newHeading) line = line.slice(newHeading[0].length);
    // Markdown table pipes are delimiters except when escaped. Each cell is
    // its own scalar, even when two adjacent cells both contain residues.
    if (/(?<!\\)\|/.test(line)) {
      yield flush(); active = heading = section;
      const cells = line.replace(/^\s*\||\|\s*$/g, "").split(/(?<!\\)\|/).map(cell => visibleText(cell.trim()));
      const next = lines[index + 1]?.[1].replace(/^(?:[ \t]*>[ \t]?)*/, "") ?? "";
      const header = next.includes("|") && /^[\t |:-]+$/.test(next) && next.includes("-");
      if (header) columns = cells.map(cell => proteinKey.test(cell));
      if (!/^[\t |:-]+$/.test(line)) for (let column = 0; column < cells.length; column++) {
        const cell = cells[column];
        if (proteinLabel.test(cell)) yield cell.replace(proteinLabel, "");
        else if (columns[column] && !header && residueLine(cell, true)) yield cell;
        else if (section && !header && residueLine(cell, true)) yield cell;
      }
      continue;
    }
    columns = [];
    const visible = visibleText(line).trim();
    if (!visible) {
      if (active && (heading || (callout && quotes))) parts.push("");
      else { yield flush(); active = false; }
      continue;
    }
    if (proteinLabel.test(visible) || (newHeading && proteinKey.test(visible))) {
      if (newHeading) { section = true; sectionDepth = quotes; }
      yield flush(); active = true; heading = section;
      parts.push(visible.replace(proteinLabel, "").replace(proteinKey, ""));
    } else if (active) {
      // Inherited headings survive container boundaries, but their prose
      // and callout titles must not become residue continuations.
      if (section && (!residueLine(visible, true) || (newCallout && !residueLine(visible)))) yield flush();
      else if (/^[\w -]+\s*:/.test(visible)) { yield flush(); active = heading = false; }
      // A sentence is prose, not a labelled residue continuation. Keep its
      // boundary so fragments on either side cannot form a new sequence.
      else if (/[.!?,;](?:\s|$)/u.test(visible)) yield flush();
      else parts.push(visible);
    }
  }
  yield flush();
}

/** Parsed YAML values retain their own key and scalar boundaries. Array
 * entries never join, and a protein object's sequence inherits its label.
 * @param {unknown} value @param {boolean} [proteinNote]
 * @param {string} [key] @param {boolean} [parentProtein] @param {Set<object>} [seen]
 * @returns {{kind: "dna" | "protein", value: string}[]}
 */
export function privateFrontmatterBiologicalSequenceRuns(value, proteinNote = false, key = "", parentProtein = false, seen = new Set()) {
  const labelled = proteinKey.test(key) || parentProtein;
  // Keys are evidence for every value type and retain their parent's protein
  // context, independently of the value's own field label.
  const keyRuns = key ? privateBiologicalSequenceRuns(`${parentProtein && residueLine(key.trim()) ? "Protein: " : ""}${key}:\n\n`, undefined, proteinNote) : [];
  if (typeof value === "string") {
    const residues = labelled ? value.split(/\r\n|\r|\n/).map(line => residueLine(line, true) ? line : "").join("\n") : value;
    const runs = privateBiologicalSequenceRuns(`${labelled ? "Protein" : key}: ${residues}`, undefined, proteinNote);
    // A scalar's label survives its internal paragraph boundaries. Preserve
    // those boundaries as run breaks, while applying context to every line.
    if (labelled) for (const { kind, value: sequence } of biologicalSequenceRuns(residues, () => "label")) {
      if (kind === "protein" && !runs.some(run => run.kind === kind && run.value === sequence)) runs.push({ kind, value: sequence });
    }
    return [...keyRuns, ...runs];
  }
  if (!value || typeof value !== "object" || seen.has(value)) return keyRuns;
  seen.add(value);
  const runs = [];
  for (const [name, item] of evidenceEntries(value, key)) {
    if (typeof name !== "string") runs.push(...privateFrontmatterBiologicalSequenceRuns(name, proteinNote, "", labelled, seen));
    runs.push(...privateFrontmatterBiologicalSequenceRuns(item, proteinNote, typeof name === "string" ? name : "", labelled, seen));
  }
  seen.delete(value);
  return [...keyRuns, ...runs];
}

// YAML sets and maps have no enumerable own entries. Keep their keys and
// values as independent evidence, including complex keys and cyclic aliases.
function evidenceEntries(value, key = "") {
  return value instanceof Map ? [...value] : value instanceof Set || Array.isArray(value)
    ? [...value].map(item => [key, item]) : Object.entries(value);
}

/** Exact source intake supplements parsed scalars with YAML comments and,
 * when parsing failed, indentation-scoped protein and primer scalars. This fallback is
 * evidence only: it never declares malformed metadata public or repairs it.
 * @param {string} source
 * @param {Record<string, unknown> | null} frontmatter
 * @param {ReturnType<typeof readGenBankArchiveEvidence>} [archiveEvidence]
 * @param {boolean} [proteinNote]
 */
export function privateSourceBiologicalSequenceRuns(source, frontmatter, archiveEvidence = readGenBankArchiveEvidence(source), proteinNote = frontmatter?.["molbio-kind"] === "protein") {
  const runs = [...privateBiologicalSequenceRuns(source, archiveEvidence, proteinNote), ...privateFrontmatterBiologicalSequenceRuns(frontmatter, proteinNote)];
  runs.push(...knownPrivatePrimerRuns(source, frontmatter));
  const raw = /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)([\s\S]*?)(?:(?:\r\n|\r|\n)(?:---|\.\.\.)[ \t]*(?:\r\n|\r|\n|$)|$)/.exec(source)?.[1];
  if (!raw) return runs;
  const lines = raw.split(/\r\n|\r|\n/);
  // A comment's label belongs to its own text, including an inline comment
  // after an unrelated key. Quoted # characters remain part of their scalar.
  for (const line of lines) {
    const comment = yamlCommentStart(line);
    if (comment >= 0) runs.push(...privateBiologicalSequenceRuns(line.slice(comment + 1), undefined, proteinNote));
  }
  if (frontmatter) return runs;
  // Keep the original unparsed reading too: uppercase residues and DNA do
  // not require protein ancestry, and malformed syntax is still evidence.
  runs.push(...privateBiologicalSequenceRuns(raw, archiveEvidence, proteinNote));
  // An alias stands for its anchor's text, so an anchored value under an
  // unlabelled key is read with the alias key's protein label.
  const anchors = new Map();
  for (const original of lines) {
    const comment = yamlCommentStart(original);
    const anchored = /:[ \t]*&([^\s,[\]{}]+)[ \t]+(\S.*)$/.exec(comment < 0 ? original : original.slice(0, comment));
    if (anchored) anchors.set(anchored[1], anchored[2].trim());
  }
  const parents = [];
  const primers = [];
  let scalarIndent = -1, scalar = [];
  let scalarProtein = false, scalarPrimer = false;
  const flush = () => {
    if (scalar.length && scalarProtein) runs.push(...privateFrontmatterBiologicalSequenceRuns({ protein: scalar.join("\n") }, proteinNote));
    if (scalar.length && scalarPrimer) primers.push(scalar.join("\n"));
    scalar = []; scalarIndent = -1;
  };
  for (const original of lines) {
    const comment = yamlCommentStart(original);
    const line = comment < 0 ? original : original.slice(0, comment);
    if (!line.trim()) { if (scalarIndent >= 0) scalar.push(""); continue; }
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (scalarIndent >= 0 && indent > scalarIndent) { scalar.push(line.trim()); continue; }
    flush();
    while (parents.length && parents.at(-1).indent >= indent) parents.pop();
    const field = /^[ \t]*(?:-[ \t]+)?(?:"([^"]+)"|'([^']+)'|([^:#]+?))[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!field) continue;
    const key = field[1] ?? field[2] ?? field[3].trim();
    const parent = parents.at(-1);
    const parentProtein = parent?.protein ?? false;
    const protein = parentProtein || proteinKey.test(key);
    const collection = /^primers?$/i.test(key);
    const primer = collection || ((parent?.primer ?? false) && !primerMetadataKey.test(key));
    // Named map values are primers; record metadata still needs a sequence
    // field, just as it does in parsed lists and maps.
    const primerValue = collection || (parent?.primer && (/^(?:sequence|primer-sequence)$/i.test(key)
      || (parent.collection && !primerMetadataKey.test(key) && !/^[ \t]*-[ \t]+/.test(line))));
    parents.push({ indent, protein, primer, collection });
    if (!protein && !primerValue) continue;
    const alias = /^\*([^\s,[\]{}]+)[ \t]*$/.exec(field[4]);
    const text = alias && anchors.has(alias[1]) ? anchors.get(alias[1]) : field[4].replace(/^&[^\s,[\]{}]+[ \t]+/, "");
    if (/^[|>][\d+-]*[ \t]*$/.test(text)) {
      scalarIndent = indent; scalarProtein = protein; scalarPrimer = primerValue; continue;
    }
    // Each scalar and list item is read independently; punctuation cannot
    // turn two neighbouring values into a new peptide.
    // A one-line flow map or list contributes each of its values.
    const flow = /^[{[](.*)[}\]]$/.exec(text.trim());
    const record = flow && text.trim().startsWith("{") && /(?:^|,)[ \t]*["']?(?:sequence|primer-sequence)["']?[ \t]*:/.test(flow[1]);
    for (const item of flow ? flow[1].split(",") : [text]) {
      const part = flow ? item.replace(/^[^:]*:[ \t]*/, "").trim() : item;
      const value = part.replace(/^(["'])([\s\S]*)\1$/, "$2");
      if (protein) runs.push(...privateFrontmatterBiologicalSequenceRuns({ [key]: value }, proteinNote, "", parentProtein));
      if (primerValue && (!record || /^[ \t]*["']?(?:sequence|primer-sequence)["']?[ \t]*:/.test(item))) {
        // Resolve aliases within a flow list too. Recovery supplies evidence
        // to the same guarded reader; it never repairs or publishes metadata.
        const itemAlias = /^\*([^\s,[\]{}]+)[ \t]*$/.exec(part);
        primers.push(itemAlias && anchors.has(itemAlias[1]) ? anchors.get(itemAlias[1]) : value);
      }
    }
  }
  flush();
  if (primers.length) runs.push(...knownPrivatePrimerRuns("", { primers }));
  return runs;
}

/** @param {string} line */
function yamlCommentStart(line) {
  let quote = "";
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (quote === '"' && char === "\\") { index++; continue; }
      if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") index++;
        else quote = "";
      }
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1]))) return index;
    else if ((char === '"' || char === "'") && (index === 0 || /[\s:[{,]/.test(line[index - 1]))) quote = char;
  }
  return -1;
}


/** Known primer records retain their full literal sequence below the generic
 * DNA floor. This is evidence intake, not a primer-library mutation/parser:
 * stale tables and raw records remain private evidence too.
 * @param {string} source
 * @param {Record<string, unknown> | null} frontmatter
 * @returns {{kind: "dna", value: string}[]}
 */
const KNOWN_PRIMER_MINIMUM = 10;
const primerMetadataKey = /^(?:name|id|title|label|description|notes?|comment|source|concentration|tm|gc|length|type|status)$/i;
const primerHeading = /^(?:PCR[ \t]+)?(?:primers?|primer library|oligos?)[ \t]*:?[ \t]*$/i;
const primerSequenceColumn = /^(?:(?:primer|oligo|DNA|RNA)[ \t]+)?seq(?:uence)?(?:[ \t]*\([53\s'′’prime→←↔–—-]+\))?$/i;
function knownPrivatePrimerRuns(source, frontmatter) {
  const values = new Set();
  const bases = new RegExp(`^[${PRIVATE_DNA_ALPHABET}]+$`, "i");
  const read = value => {
    if (typeof value !== "string") return;
    const plain = markdownPlainText(value, { mapped: false }).text.trim().replace(/^(["'])([\s\S]*)\1$/, "$2")
      .replace(/^[53]\s*(?:['′’]|prime\b)[\s\-\u2010-\u2015]*/i, "")
      .replace(/[\s\-\u2010-\u2015]*[53]\s*(?:['′’]|prime\b)$/i, "")
      .replace(/[\d\s\u200b\u00ad\-\u2010-\u2015]/g, "");
    // A real primer is at least 10 bases, at least half A, C, G, T or U. Shorter
    // items, or words spelled in IUPAC letters (DNA, RNA, dsDNA), are not.
    if (plain.length >= KNOWN_PRIMER_MINIMUM && plain.length < PRIVATE_DNA_WIDTH && bases.test(plain)
      && (plain.match(/[ACGTU]/gi)?.length ?? 0) >= plain.length * 0.5) return plain.toUpperCase().replace(/U/g, "T");
  };
  const add = value => { const sequence = read(value); if (sequence) values.add(sequence); };
  const seen = new Set();
  const visit = (value, primer = false, collection = false) => {
    if (typeof value === "string") { if (primer && collection) add(value); return; }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const entries = evidenceEntries(value);
    if (primer) {
      const record = entries.some(([key]) => key === "sequence" || key === "primer-sequence");
      if (Array.isArray(value) || value instanceof Set || (collection && !record)) {
        for (const [key, item] of entries) if (typeof key !== "string" || !primerMetadataKey.test(key)) add(item);
      }
      for (const [key, item] of entries) if (key === "sequence" || key === "primer-sequence") add(item);
    }
    for (const [key, item] of entries) {
      if (typeof key !== "string") visit(key, primer, collection);
      const field = typeof key === "string" ? key : "";
      visit(item, (primer && !primerMetadataKey.test(field)) || /^primers?$/i.test(field), /^primers?$/i.test(field));
    }
    seen.delete(value);
  };
  visit(frontmatter, /^(?:primer|primer-library)$/.test(String(frontmatter?.["molbio-kind"] ?? "")));
  // A labelled single value is an explicit primer even outside YAML.
  // Named Sequence/Seq table columns are the stored record contract.
  let columns = null, primerIndent = -1, primerSection = false, sectionLevel = 0, sectionQuotes = 0, metadataIndent = -1;
  const primerNote = /^(?:primer|primer-library)$/.test(String(frontmatter?.["molbio-kind"] ?? ""));
  // Keep HTML row/cell boundaries, then use the same guarded scalar reader as
  // Markdown tables. Preserve the table's quote container on generated rows.
  const tableSource = source.replace(/(^[ \t>]*?)<table\b[^>]*>[\s\S]*?<\/table\s*>/gim, (table, prefix) =>
    [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)].map(row => prefix + "|" +
      [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi)]
        .map(cell => markdownPlainText(cell[1], { mapped: false }).text.replace(/[\r\n]/g, " ")).join("|") + "|").join("\n"));
  const tableLines = tableSource.split(/\r\n|\r|\n/);
  for (const [lineIndex, raw] of tableLines.entries()) {
    const prefix = /^(?:[ \t]*>[ \t]?)*/.exec(raw)[0];
    const quotes = (prefix.match(/>/g) ?? []).length;
    const original = raw.slice(prefix.length).replace(/^\[![^\]]+\][+-]?[ \t]*/, "");
    // Read raw list evidence too when metadata parsing failed. A malformed
    // note never makes a known primer public merely by losing its parsed list.
    const heading = /^[ \t]*(#{1,6})[ \t]+(.*)$/.exec(original);
    const callout = /^\[![^\]]+\]/.test(raw.slice(prefix.length));
    if (quotes < sectionQuotes || (heading && quotes === sectionQuotes && heading[1].length <= sectionLevel)
      || (callout && quotes === sectionQuotes && !sectionLevel)) primerSection = false;
    if ((heading || callout) && primerHeading.test(visibleText(heading?.[2] ?? original).trim())) {
      primerSection = true; sectionLevel = heading?.[1].length ?? 0; sectionQuotes = quotes;
    }
    const indent = /^[ \t]*/.exec(original)[0].length;
    if (original.trim() && indent <= metadataIndent) metadataIndent = -1;
    if (metadataIndent >= 0) continue;
    const metadata = /^[ \t]*(?:-[ \t]+)?["']?([\w-]+)["']?[ \t]*:[ \t]*(.*)$/.exec(original);
    if (metadata && primerMetadataKey.test(metadata[1])) {
      if (!metadata[2] || /^[|>][\d+-]*[ \t]*$/.test(metadata[2])) metadataIndent = indent;
      continue;
    }
    if (original.trim() && (indent < primerIndent || (indent === primerIndent && !/^[ \t]*-[ \t]+/.test(original)))) primerIndent = -1;
    const list = /^[ \t]*["']?primers["']?[ \t]*:/i.test(original);
    if (list) {
      primerIndent = indent;
      const flow = /^[ \t]*["']?primers["']?[ \t]*:[ \t]*\[([\s\S]*)\][ \t]*$/i.exec(original);
      if (flow) for (const item of flow[1].split(",")) add(item);
    }
    if (primerIndent >= 0 || primerSection || primerNote) {
      const item = /^[ \t]*[-+*][ \t]+(.+)$/.exec(original);
      if (item) add(item[1]);
    }
    if (list || primerIndent >= 0 || primerSection || primerNote) for (const field of original.matchAll(/(?:["']?sequence["']?|["']?primer-sequence["']?)[ \t]*:[ \t]*("[^"\r\n]*"|'[^'\r\n]*'|[^,}\]#\r\n]+)/gi)) add(field[1]);
    if (/^[ \t>]*(?:[-+*][ \t]+)?(?:[*_`#]+[ \t]*)?(?:primer|oligo)\b/i.test(original)
      && (original.includes(":") || original.includes("&"))) {
      const line = markdownPlainText(original, { mapped: false }).text.trim();
      const labelled = /^(?:[-+*]\s+)?(?:primer|oligo)(?:[ \t]+[^:]+)?:[ \t]*(.+)$/i.exec(line);
      if (labelled) add(labelled[1]);
    }
    if (!original.includes("|") && !original.includes("\t")) { columns = null; continue; }
    const cells = original.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\||\t/).map(cell => markdownPlainText(cell, { mapped: false }).text.trim());
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell) || !cell)) continue;
    const sequence = cells.findIndex(cell => primerSequenceColumn.test(cell));
    const name = cells.findIndex(cell => /^(?:name|primer|oligo|id)\b/i.test(cell));
    if (sequence >= 0 && (name >= 0 || cells.length === 1)) { columns = { sequence, name }; continue; }
    const next = (tableLines[lineIndex + 1] ?? "").replace(/^(?:[ \t]*>[ \t]?)*/, "").trim();
    if (next.includes("-") && /^[\t |:-]+$/.test(next)) { columns = { sequence: -1, name: -1 }; continue; }
    if (columns && columns.sequence >= 0 && (columns.name < 0 || cells[columns.name])) add(cells[columns.sequence]);
    else if (!columns && (primerNote || primerSection)) {
      for (let at = 0; at < cells.length; at++) if (cells.some((cell, index) => index !== at && cell)) add(cells[at]);
    }
  }
  return [...values].map(value => ({ kind: "dna", value }));
}
