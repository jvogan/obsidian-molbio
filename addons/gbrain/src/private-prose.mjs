import { PRIVATE_PROSE_BOILERPLATE, STANDARD_PROTOCOL_PHRASES } from "./private-prose-boilerplate.mjs";

import { markdownPlainText, isUrlOnlyProse, privacyYamlQuotedScalars } from "./markdown-plain-text.mjs";

/** All privacy boundaries use the same rendered-text projection. */
export function normalizePrivateProse(value) {
  return markdownPlainText(value, { mapped: false }).text;
}

export function normalizePrivateProseWithOffsets(value) {
  return markdownPlainText(value);
}

export const nonNarrativePrivateFields = new Set([
  "aliases", "bases", "end", "features", "frame", "id", "length", "molbio-id", "molbio_id",
  "name", "protein", "primer", "primers", "rna", "sequence", "start", "strand", "type",
  "status", "state", "kind", "category", "priority", "phase",
]);

// Reagent keys name a product, so two lowercase words already read as prose.
// Organism keys name a strain followed by descriptors such as "chemically
// competent", so they need three.
const reagentPrivateFieldWords = new Set([
  "buffer", "buffers", "kit", "kits", "reagent", "reagents", "polymerase", "cells", "medium",
  "antibody", "antibodies", "catalog", "vendor",
]);
const organismPrivateFieldWords = new Set(["organism", "species", "strain", "host", "vector", "backbone"]);
// Tags and aliases are shared labels and identities, never slugs of prose.
const labelPrivateFieldWords = new Set(["alias", "aliases", "tag", "tags", "cssclass", "cssclasses"]);

// Keys that hold identities, enums, dates, coordinates, references and
// reagent names. The last word decides, so custom-status, sampleDate and
// molbio_id stay structural. Any other key, in any language, holds evidence.
const structuralPrivateFieldWords = new Set([
  ...nonNarrativePrivateFields, ...reagentPrivateFieldWords, ...organismPrivateFieldWords, ...labelPrivateFieldWords,
  "dna", "ids", "date", "created", "updated", "modified", "time", "timestamp", "version", "url", "uri", "href",
  "path", "file", "filename", "doi", "pmid", "accession", "enzyme", "enzymes", "marker", "resistance",
  "antibiotic", "unit", "units",
]);

function fieldKeyWords(key) {
  return key.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export function isStructuralPrivateField(key) {
  return nonNarrativePrivateFields.has(key.toLowerCase()) || structuralPrivateFieldWords.has(fieldKeyWords(key).at(-1) ?? "");
}

/** The kind of a structural key, or undefined for a key that holds evidence. */
function structuralFieldKind(key) {
  if (!isStructuralPrivateField(key)) return undefined;
  const last = fieldKeyWords(key).at(-1) ?? "";
  return reagentPrivateFieldWords.has(last) ? "reagent" : organismPrivateFieldWords.has(last) ? "organism"
    : labelPrivateFieldWords.has(last) ? "label" : "structural";
}

// Words that join a sentence. Names in Title Case or capitals rarely hold two.
const sentenceFunctionWords = new Set([
  "a", "after", "an", "and", "are", "as", "at", "be", "because", "been", "before", "but", "by", "did",
  "do", "does", "for", "from", "had", "has", "have", "if", "in", "is", "it", "must", "no", "not", "of",
  "on", "our", "should", "so", "than", "that", "the", "then", "they", "this", "to", "until", "was",
  "we", "were", "will", "with",
]);

/** A structural key holds a name, enum, date or identifier. Its value is
 * prose all the same when it reads as a sentence. Each test fails toward
 * prose. A script without case reads as words in a run of four letters or
 * marks (Hindi vowel signs are marks); under an organism key, where a name
 * such as "大肠杆菌K-12菌株MG1655" is one run, only beside sentence or clause
 * punctuation. Otherwise count the words after the first, which names such as
 * "New England Biolabs Inc." and "Monarch Plasmid Miniprep Kit" lack. One
 * lowercase word is enough after sentence or clause punctuation. Under an
 * organism key, where the species after a genus initial ("E. coli") is part
 * of the name, three lowercase words count, and so does a second sentence
 * ("Amber backbone. Patent pending"). Under a reagent key, four content
 * words (lowercase, three letters or more, not joining words) count: "LB agar
 * with kanamycin and chloramphenicol" holds three and "HEK293T stock tested
 * positive for mycoplasma" four. Under any other key, six lowercase words of
 * three letters or more count, where "Ready for review by the whole team"
 * holds five. Under every key but an organism's, seven lowercase words of two
 * letters or more count, as in "KO is on hold as PI is ill so we wait". A word
 * in a script without case ("검증 실패") counts as a lowercase word. Text in
 * Title Case or capitals has no lowercase words, so two joining words ("Do Not
 * Share Until…") count.
 */
export function isSentenceValue(value, kind = "structural") {
  const text = value.trim();
  const punctuated = /\p{Sentence_Terminal}["'\u2019\u201d)\]]*$/u.test(text) || /[,;]\s|[\u3001\uff0c\uff1b]/u.test(text);
  if (/[\p{Lo}\p{M}]{4,}/u.test(text) && (kind !== "organism" || punctuated)) return true;
  const raw = text.split(/\s+/u);
  const tokens = raw.map(token => token.replace(/^\p{P}+|\p{P}+$/gu, ""));
  let lower = 0, words = 0, content = 0;
  for (let index = 1; index < tokens.length; index++) {
    if (kind === "organism" && /^\p{Lu}\.$/u.test(raw[index - 1])) continue;
    const caseless = /^[\p{Lo}\p{M}]{2,}$/u.test(tokens[index]);
    if (caseless || /^\p{Ll}{3,}$/u.test(tokens[index])) lower++;
    if (caseless || /^\p{Ll}{2,}$/u.test(tokens[index])) words++;
    if (caseless || (/^\p{Ll}{3,}$/u.test(tokens[index]) && !sentenceFunctionWords.has(tokens[index]))) content++;
  }
  if (!tokens.some(token => /^\p{Ll}/u.test(token)) && tokens.filter(token => sentenceFunctionWords.has(token.toLowerCase())).length >= 2) return true;
  if (kind === "organism") return lower >= 3 || /\p{Ll}{2}\p{Sentence_Terminal}["'\u2019\u201d)\]]*\s+\p{Lu}\p{Ll}/u.test(text);
  // A reagent's comma adds descriptors ("NEB 5-alpha, high efficiency"), so
  // under its key only a sentence terminal counts.
  const terminal = /\p{Sentence_Terminal}["'\u2019\u201d)\]]*$/u.test(text);
  if ((kind === "reagent" ? terminal : punctuated) && /\s\p{Ll}{3,}/u.test(text)) return true;
  return words >= 7 || (kind === "reagent" ? content >= 4 : lower >= 6);
}

// One printable ASCII token is an identifier, path, URL, date or enum value,
// unless it spells out four or more words with "-", "_", ".", ":" or case
// changes. A file extension is one more word, not a reason to trust the rest.
const identifierValue = /^[\x21-\x7e]+$/u;

function slugWords(token) {
  return token.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[-_.:\s]+/u).filter(part => /\p{L}{3}/u.test(part)).length;
}

function privateValueSpans(value, longSpans, isPublicNote, evidence = false) {
  const text = value.trim();
  if (!identifierValue.test(text)) return privateProseSpans(text, longSpans, true, isPublicNote);
  const clean = normalizePrivateProse(text);
  if (clean.length < 20) return [];
  // A path with folders keeps its identifier role, except that under a key
  // that holds evidence a folder that spells out four words is prose, as in
  // "amber-clone-failed/sanger-validation-do-not-share". A file
  // name with an extension stays a file name. A dotted slug such as
  // "amber.clone.failed.sanger.validation" is not a host name.
  if (!/[/\\]/u.test(text)) return slugWords(text) >= 4 ? [clean] : [];
  if (!evidence || /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.)/iu.test(text) || isUrlOnlyProse(clean)) return [];
  const parts = text.split(/[/\\]/u);
  if (/\.[a-z0-9]{1,5}$/iu.test(parts.at(-1))) parts.pop();
  return parts.some(part => slugWords(part) >= 4) ? [clean] : [];
}

/** A value under a key of `kind`. Any key's value is evidence. A structural
 * key's value is evidence when it reads as a sentence or, except for tags and
 * aliases, when it is a slug that spells out prose.
 */
function keyedValueSpans(kind, value, longSpans, isPublicNote) {
  const text = value.trim();
  if (kind && !isSentenceValue(text, kind) && (kind === "label" || !identifierValue.test(text))) return [];
  return privateValueSpans(text, longSpans, isPublicNote, !kind);
}

function fieldValueSpans(key, value, longSpans, isPublicNote) {
  return keyedValueSpans(structuralFieldKind(key), value.replace(/^['"]|['"]$/gu, ""), longSpans, isPublicNote);
}

/** Inspect parsed YAML values, including nested lists and folded scalars.
 * Every string is evidence except identifiers and a structural key's own
 * scalars, which count only as sentences or prose slugs. Nested objects are
 * always visited, so `vector: {comment: …}` and `primers: [{notes: …}]` are
 * evidence.
 */
const isReading = item => {
  if (typeof item === "number") return Number.isFinite(item);
  if (typeof item !== "string") return false;
  const reading = item.trim().toLowerCase().match(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*(%|°?[a-zµμ]+))?$/u);
  return !!reading && (!reading[1] || reading[1] === "%" || runUnits.has(reading[1].replace(/^°/u, "")));
};

export function privateFrontmatterProseSpans(frontmatter, longSpans = true) {
  const spans = new Set();
  // Aliased YAML objects are visited once, without following cycles forever.
  const seen = new Set();
  const visit = (value, kind) => {
    if (typeof value === "string") {
      for (const span of keyedValueSpans(kind, value, longSpans)) spans.add(span);
    } else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      // Keep a mixed readings row (including a status such as "failed") and
      // each consecutive group of readings. A status must not erase the row
      // beside it, but readings on opposite sides of it are never joined.
      if (Array.isArray(value)) {
        const reading = value.map(isReading);
        const addRow = row => {
          if (row.length > 1) for (const span of keyedValueSpans(kind, row.join(", "), longSpans)) spans.add(span);
        };
        if (reading.filter(Boolean).length * 2 >= value.length
          && value.every(item => typeof item === "string" || (typeof item === "number" && Number.isFinite(item)))) addRow(value);
        let row = [];
        for (let index = 0; index < value.length; index++) {
          if (reading[index]) row.push(value[index]);
          else { addRow(row); row = []; }
        }
        addRow(row);
      }
      // A list's scalars are its key's values; its objects have keys of their own.
      if (Array.isArray(value)) for (const item of value) visit(item, kind);
      else for (const [key, item] of Object.entries(value)) visit(item, structuralFieldKind(key));
    }
  };
  visit(frontmatter, undefined);
  return [...spans];
}

const stripLeadingPunctuation = (value) => value.replace(/^[\s\p{P}]+/u, "");
let normalizedBoilerplateCache;
function getNormalizedBoilerplate() {
  return (normalizedBoilerplateCache ??= PRIVATE_PROSE_BOILERPLATE.map(raw => ({
    isHeading: /^\s*#/u.test(raw),
    clean: normalizePrivateProse(raw),
  })));
}
let boilerplateCache;
function getBoilerplate() {
  return (boilerplateCache ??= new Set(getNormalizedBoilerplate().map(entry => entry.clean)));
}
let boilerplateKeysCache;
function getBoilerplateKeys() {
  return (boilerplateKeysCache ??= new Set([...getBoilerplate()].map(value => linkLabelKey(stripLeadingPunctuation(value)))));
}
// Spans also match without their outer punctuation, so boilerplate does too.
const isBoilerplate = (clean) => getBoilerplate().has(clean) || getBoilerplateKeys().has(linkLabelKey(stripLeadingPunctuation(clean)));

export function isPrivateProseBoilerplate(value) {
  return isBoilerplate(normalizePrivateProse(value));
}

/** Whole words, matching Share's identity/prose boundary checks. Inputs are
 * normalized. An occurrence inside a public reference range does not count.
 */
export function privateProseOccurs(text, term, references = []) {
  const word = /[\p{L}\p{N}_]/u;
  for (let start = text.indexOf(term); start >= 0; start = text.indexOf(term, start + 1)) {
    const end = start + term.length;
    if (word.test(term[0]) && start > 0 && word.test(text[start - 1])) continue;
    if (word.test(term[term.length - 1]) && end < text.length && word.test(text[end])) continue;
    if (insidePublicReference(references, start, term)) continue;
    return true;
  }
  return false;
}

/** A label that repeats its target's file name, as an unaliased wikilink does,
 * names that note. It is evidence unless the caller knows the target is a
 * public note. A name that ends a sentence is still prose.
 */
function namesDestination(label, destination) {
  if (/\p{Sentence_Terminal}$/u.test(label)) return false;
  let path = destination.replace(/^\[\[|\]\]$/gu, "").split(/[#?^]/u)[0];
  try { path = decodeURIComponent(path); } catch { /* keep the literal path */ }
  const name = path.split("/").pop().replace(/\.md$/iu, "");
  if (name && linkLabelKey(normalizePrivateProse(name)) === linkLabelKey(label)) return true;
  // A heading link shows its whole target, "Note > Heading", which still names it.
  const inside = destination.replace(/^\[\[|\]\]$/gu, "");
  return inside.includes("#") && !inside.includes("|")
    && linkLabelKey(normalizePrivateProse(inside.split("#").filter(Boolean).join(" > "))) === linkLabelKey(label);
}

/** Labels compare after trailing punctuation, so "Protocol." equals "Protocol". */
export function linkLabelKey(label) {
  return label.trim().replace(/[\s\p{P}]+$/u, "");
}

/** Destinations compare as references do: decoded, without a fragment, a
 * trailing slash or a Markdown extension, so `…/q5-pcr/` and `…/q5-pcr#steps`
 * are the same page. A link to a heading of the same note keeps its fragment,
 * and so does a web app's route, as in `…/#/entry/123`.
 * Only vault paths ignore case: web paths such as `/d/AbCdEf` keep it.
 */
export function linkDestinationKey(destination) {
  const [path, ...fragment] = destination.trim().replace(/^\[\[|\]\]$/gu, "").replace(/^<|>$/gu, "").split("#");
  const route = /^!?\//u.test(fragment.join("#")) ? `#${fragment.join("#")}` : "";
  let text = path || `#${fragment.join("#")}`;
  try { text = decodeURIComponent(text); } catch { /* keep the literal destination */ }
  text = text.replace(/\/+$/u, "");
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(text) ? text + route : text.replace(/^\.\//u, "").replace(/\.md$/iu, "").toLowerCase();
}

// A label, caption, alt text or title is public on a shared note only beside
// the same destination: a caption keeps its image file. A link
// title or image alt text that reads as a sentence is evidence beside any
// destination.
const linkPair = ({ text }, link) => link.source !== undefined && isSentenceValue(link.source) ? undefined
  : `${linkLabelKey(text.slice(link.start, link.end))}\0${linkDestinationKey(link.destination)}`;

/** Label/destination pairs of every link in private Markdown. A label or
 * caption of six words or more that reads as a sentence is evidence beside
 * any destination, as a link title is: "The amber clone failed Sanger
 * validation" holds four lowercase content words, where a page title such as
 * "New England Biolabs DNA Assembly Protocol" holds none. Case
 * decides, so the label is read from the source.
 */
export function privateReferenceLinks(source) {
  let plain = markdownPlainText(source, { mapped: false });
  const long = (link) => privateRunTokens(plain.text.slice(link.start, link.end)).length >= PRIVATE_RUN_LENGTH;
  // Only a long label needs the source map.
  if (plain.links.some(long)) plain = markdownPlainText(source);
  const prose = (link) => long(link) && isSentenceValue(source.slice(plain.originalOffset(link.start), plain.originalOffset(link.end, true)), "reagent");
  return new Set(plain.links.flatMap(link => prose(link) ? [] : linkPair(plain, link) ?? []));
}

/** Rendered ranges of a shared note (a markdownPlainText result) where it
 * links a private note's label to the same destination. Only such a link is a
 * public reference: a plain copy of the label is not.
 */
export function publicReferenceRanges(plain, privateLinks) {
  return privateLinks.size ? plain.links.filter(link => privateLinks.has(linkPair(plain, link))) : [];
}

export function insidePublicReference(references, start, term) {
  const end = start + linkLabelKey(term).length;
  return references.some(range => range.start <= start && end <= range.end);
}

let lastRendered = { body: undefined, blocks: [] };
/** Rendered blocks of a note body. Spans, run texts and headings read the
 * same body in turn, so the last one is kept.
 */
// Templater and Handlebars placeholders are template syntax. The prose around
// them in a heading, as in "## {{date}} The amber clone failed.", joins the run
// index only, so a template heading two notes share stays public under six words.
const withoutTemplates = (text) => text.replace(/\{\{[^{}]*\}\}|<%[\s\S]*?%>/gu, " ").replace(/\s+/gu, " ").trim();

function renderedBlocks(body) {
  if (lastRendered.body !== body) lastRendered = { body, blocks: markdownPlainText(body, { mapped: false }).blocks };
  return lastRendered.blocks;
}

/** Complete narrative lines/sentences; format syntax is never private prose.
 * Long spans require at least 40 characters. Short spans require both
 * four words and twenty characters, measured after whitespace normalization.
 * Decoded YAML scalar values retain Markdown prose rules, but are never
 * interpreted as a fresh YAML document or field declaration.
 */
// Lines MolBio writes under a saved record's Review heading. They describe the
// output, not the scientist's work. A property holding the same text is still
// evidence: only body lines are exempt.
const GENERATED_REPORT_LABEL = /^(?:output length: [\d,]+(?: bp| aa)?|feature carryover: [\d,]+ features?|report source: molbio [\w -]+)$/i;

export function privateProseSpans(source, longSpans = true, decodedScalar = false, isPublicNote = undefined) {
  const body = decodedScalar ? source : source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u, "");
  const spans = new Set();
  let paragraph = [];
  const addSpan = (clean) => {
    if (clean && !isUrlOnlyProse(clean) && isDistinctiveSpan(clean, longSpans)) spans.add(clean);
  };
  // A definition list or Dataview value's leading colon is not part of it.
  const add = (clean) => {
    if (!clean || isBoilerplate(clean) || (!decodedScalar && GENERATED_REPORT_LABEL.test(clean))) return;
    addSpan(clean);
    addSpan(stripLeadingPunctuation(clean));
  };
  const addText = (value) => {
    for (const sentence of value.split(/(?<=[.!?])\s+/u)) add(sentence);
    add(value);
  };
  // Link labels, link titles, HTML alt and title text and inline footnotes.
  const addLabels = ({ text, labels, asides = [] }) => {
    for (const label of labels) {
      const value = text.slice(label.start, label.end).trim();
      // A Templater or Handlebars link target is template syntax, like a heading.
      if (/<%|\{\{/u.test(value) || (isPublicNote && namesDestination(value, label.destination) && isPublicNote(label.destination))) continue;
      addText(value);
      // A heading link shows "Note > Heading"; the note's name alone stays evidence too.
      const inside = label.destination?.startsWith("[[") ? label.destination.slice(2, -2) : "";
      if (inside.includes("#") && !inside.includes("|")) {
        let path = inside.split(/[#?^]/u)[0];
        try { path = decodeURIComponent(path); } catch { /* keep the literal path */ }
        add(normalizePrivateProse(path.split("/").pop().replace(/\.md$/iu, "")));
      }
    }
    for (const aside of asides) addText(text.slice(aside.start, aside.end).trim());
  };
  const flush = () => {
    const whole = paragraph.join(" ");
    // Filter the complete paragraph before any line fragments are evidence.
    if (!isBoilerplate(whole)) {
      const narrative = paragraph.filter(text => !isBoilerplate(text));
      for (const sentence of narrative.join(" ").split(/(?<=[.!?])\s+/u)) {
        if (/[.!?]$/u.test(sentence)) add(sentence);
      }
      for (const text of narrative) {
        for (const sentence of text.split(/(?<=[.!?])\s+/u)) add(sentence);
        add(text);
      }
    }
    paragraph = [];
  };
  for (const block of renderedBlocks(body)) {
    const { text, kind, raw } = block;
    if (!text || isUrlOnlyProse(text)) { flush(); continue; }
    // Each label and image caption of a line of links is evidence. A shared
    // note keeps it only by linking the same label to the same destination.
    if (kind !== "heading" && block.referenceOnly) {
      flush();
      addLabels(block);
      continue;
    }
    if (!decodedScalar && (kind === "prose" || kind === "opaque")) {
      // `Key: value` and Dataview's `Key:: value`. A key of two to four words,
      // as in "Main finding: …", may be a sentence's opening, so the line
      // stays evidence and the value is evidence on its own as well.
      const field = raw.match(/^\s*(?:[-*+]\s+)?([\w-]+(?:[ \t]+[\w-]+){0,3})\s*::?\s*(.*?)\s*$/u);
      if (field && !isBoilerplate(text) && !/^\s*[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) {
        const spaced = /\s/u.test(field[1]);
        if (!spaced) flush();
        for (const span of fieldValueSpans(field[1], field[2], longSpans, isPublicNote)) spans.add(span);
        if (!spaced) continue;
      } else if (kind === "prose" && !isBoilerplate(text)) {
        // Any other key, as in "**Result:** …", "Outcome (A7): …", "结果: …" or
        // "Lane 3 — …": the text after the first colon or dash is evidence on
        // its own too. A bracket in the key does not decide its kind.
        const keyed = raw.match(/^\s*(?:[-*+]\s+)?(?:\*\*|__)?([^:\uff1a\u2014]+?)(?:\*\*|__)?\s*(?:::?|\uff1a|\u2014)\s*(?:\*\*|__)?\s*(\S.*?)\s*$/u);
        if (keyed) {
          const key = keyed[1].replace(/\([^()]*\)|\[[^[\]]*\]/gu, " ").trim() || keyed[1];
          for (const span of fieldValueSpans(key, keyed[2], longSpans, isPublicNote)) spans.add(span);
        }
      }
    }
    // Dataview's inline `[key:: value]` and `(key:: value)` are fields too.
    if (kind === "prose" && raw.includes("::")) {
      for (const inline of raw.matchAll(/[[(]\s*([\w-]+(?:[ \t]+[\w-]+){0,3})\s*::\s*/gu)) {
        const value = inlineFieldValue(raw, inline.index, inline.index + inline[0].length);
        for (const span of fieldValueSpans(inline[1], value, longSpans, isPublicNote)) spans.add(span);
      }
    }
    if (kind === "heading" || kind === "cell" || kind === "table-header") {
      flush();
      if (kind === "heading" && /<%|\{\{/u.test(raw)) continue;
      // A column label such as "Final reaction volume (ul)" is structure.
      if (kind === "table-header" && isColumnLabel(text)) continue;
    }
    // A label inside a sentence is evidence on its own as well.
    addLabels(block);
    if (kind === "opaque") {
      flush();
      if (longSpans && text.length >= 40) add(text);
      // A quoted string in code, such as a Dataview WHERE value, is text. A
      // quoted folder path, as in `FROM "Shared Notebook/Protocols"`, is not.
      for (const quoted of text.matchAll(/"([^"]+)"|'([^']+)'/gu)) {
        if (!isQuotedPath(quoted[1] ?? quoted[2])) addText(quoted[1] ?? quoted[2]);
      }
      continue;
    }
    // Each list item is its own span, so no sentence runs into the next item.
    if (kind === "prose" && block.item) flush();
    if (kind === "prose" || kind === "diagram") paragraph.push(text);
    else addText(text);
  }
  flush();
  return [...spans];
}

// Keys that name a thing (a reagent, strain, primer, enzyme or tag) hold a
// name however long it is, as in "NEBuilder HiFi DNA Assembly Master Mix".
const namePrivateFieldWords = new Set([
  "name", "primer", "primers", "protein", "enzyme", "enzymes", "marker", "resistance", "antibiotic", "features",
  "sequence", "dna", "rna", "accession",
]);

/** A key whose value is a name. Its value joins runs only as a sentence, as
 * its spans do; any other key's value, an enum's included, joins them whole.
 */
function holdsPrivateName(key) {
  const kind = structuralFieldKind(key);
  return kind === "reagent" || kind === "organism" || kind === "label"
    || (kind === "structural" && namePrivateFieldWords.has(fieldKeyWords(key).at(-1) ?? ""));
}

/** Every rendered string of private Markdown, for the run index: prose lines
 * and paragraphs, headings, cells, link labels, captions, titles and alt
 * text, and a `Key: value` line under any key but a name's. Spans
 * keep their shape thresholds for exact matching; runs need none, since a
 * string under six words adds no run. Code, template syntax, column labels,
 * URL-only lines and boilerplate stay out; spans still take code's quoted
 * strings and long lines.
 */
export function privateRunTexts(source, isPublicNote = undefined, decodedScalar = false) {
  const body = decodedScalar ? source : source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u, "");
  const texts = new Set();
  let paragraph = [];
  // A paragraph that is boilerplate as a whole adds none of its lines. A
  // boilerplate line adds nothing on its own, but stays in its paragraph, so
  // a sentence wrapped around it keeps its runs.
  const flush = () => {
    const whole = paragraph.join(" "), narrative = paragraph.filter(text => !isBoilerplate(text));
    if (narrative.length && !isBoilerplate(whole)) for (const text of [...narrative, whole]) texts.add(text);
    paragraph = [];
  };
  // A comment in code is prose a reader sees, however short the code. Comment
  // lines in a row are one paragraph, and a hand-wrapped comment may split a
  // word ("Fal" / "con"), so the lines join with and without a space. A
  // comment with markup is read both as written and as rendered.
  let comments = [], rendered = [], markup = false;
  const flushComments = () => {
    for (const lines of markup ? [comments, rendered] : [comments]) {
      const whole = lines.join(" ");
      if (/\p{L}/u.test(whole) && !isBoilerplate(whole)) {
        texts.add(whole);
        if (lines.length > 1) texts.add(lines.join(""));
      }
    }
    comments = []; rendered = []; markup = false;
  };
  for (const block of renderedBlocks(body)) {
    const { text, kind, raw } = block;
    if (block.comment) {
      comments.push(block.comment); rendered.push(block.renderedComment ?? block.comment);
      markup ||= block.renderedComment !== undefined;
    } else flushComments();
    if (text && kind === "prose" && !block.item && isBoilerplate(text) && !/<%|\{\{/u.test(raw)) {
      paragraph.push(text);
      continue;
    }
    if (text && kind === "heading" && /<%|\{\{/u.test(raw)) {
      flush();
      const prose = withoutTemplates(text);
      if (prose && !isBoilerplate(prose)) texts.add(prose);
      continue;
    }
    if (!text || isUrlOnlyProse(text) || isBoilerplate(text) || kind === "opaque" || /<%|\{\{/u.test(raw) || (kind === "table-header" && isColumnLabel(text))) {
      flush();
      continue;
    }
    if (!decodedScalar && kind === "prose") {
      const key = raw.match(/^\s*(?:[-*+]\s+)?(?:\*\*|__)?([\w-]+(?:[ \t]+[\w-]+){0,3})(?:\*\*|__)?\s*::?/u)?.[1];
      if (key && holdsPrivateName(key)) {
        flush();
        continue;
      }
    }
    for (const label of block.labels ?? []) {
      const value = text.slice(label.start, label.end).trim();
      if (!(isPublicNote && namesDestination(value, label.destination) && isPublicNote(label.destination))) texts.add(value);
    }
    for (const aside of block.asides ?? []) texts.add(text.slice(aside.start, aside.end).trim());
    if (block.referenceOnly && kind !== "heading") {
      flush();
      continue;
    }
    // A run never crosses from one list item to the next.
    if (kind === "prose" && block.item) flush();
    if (kind === "prose" || kind === "diagram") paragraph.push(text);
    else {
      flush();
      texts.add(text);
    }
  }
  flush();
  flushComments();
  // Tags shown as written, as in a code span, read as a copy in a code
  // comment does: outgoing text renders a comment's tags.
  for (const text of texts) if (/<\/?[a-z]/iu.test(text)) texts.add(text.replace(/<\/?[a-z][^<>]*>/giu, ""));
  return [...texts].filter(text => text && !isUrlOnlyProse(text));
}

/** Every string in parsed front matter under any key but a name's, for the
 * run index. A one-token identifier, path or URL adds no run; its slug words
 * are spans.
 */
export function privateFrontmatterRunTexts(frontmatter) {
  const texts = new Set();
  const seen = new Set();
  const visit = (value, name) => {
    if (typeof value === "string") {
      if (!name && !identifierValue.test(value.trim())) for (const text of privateRunTexts(value, undefined, true)) texts.add(text);
    } else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      if (Array.isArray(value)) for (const item of value) visit(item, name);
      else for (const [key, item] of Object.entries(value)) visit(item, holdsPrivateName(key));
    }
  };
  visit(frontmatter, false);
  return [...texts];
}

/** An inline field's value runs to the bracket that closes the field, past
 * nested pairs such as "(A7)". An unclosed field runs to the end of the line.
 */
function inlineFieldValue(raw, open, from) {
  const closers = [raw[open] === "[" ? "]" : ")"];
  for (let index = from; index < raw.length; index++) {
    const char = raw[index];
    if (char === "[") closers.push("]");
    else if (char === "(") closers.push(")");
    else if (char === closers.at(-1)) {
      closers.pop();
      if (!closers.length) return raw.slice(from, index);
    }
  }
  return raw.slice(from);
}

/** A folder path: segments of at most three words split by "/", without
 * sentence punctuation or a lowercase joining word. "amber/ochre clone failed
 * validation" and "Amber clone dead/do not share" are sentences.
 */
function isQuotedPath(value) {
  return value.includes("/") && !/[.!?,;:]\s|[.!?]$/u.test(value)
    && value.split("/").every(part => part.trim().split(/\s+/u).length <= 3)
    && !value.split(/[\s/]+/u).some(word => sentenceFunctionWords.has(word));
}

function isDistinctiveSpan(clean, longSpans = true) {
  const words = clean.match(/[\p{L}\p{N}]+/gu) ?? [];
  // Unspaced scripts count words by Unicode segmentation instead.
  return (longSpans && clean.length >= 40) || (clean.length >= 20 && (words.length >= 4 || wordCount(clean) >= 4));
}

/** The terms a private span matches: itself and, as for link labels, the
 * span without its final punctuation, so a copy that drops the period or
 * continues the sentence ("…validation, so we stopped.") still matches.
 */
export function privateProseMatchTerms(span) {
  const bare = linkLabelKey(span);
  return bare !== span && isDistinctiveSpan(bare) ? [span, bare] : [span];
}

/** Exact terms for a span under six tokens. A longer span is matched by its
 * runs instead, so a partial copy of it counts too. A span that adds no
 * run keeps its exact terms when at least half its words are numbers or units
 * (`52ng`, `16h`, `µg/mL`), the tokens a run exempts: a row
 * of readings is data, where a caption made of standard protocol phrases,
 * such as "Figure 1. Agarose gel of colony PCR products", is not.
 */
export function privateProseExactTerms(span) {
  const tokens = privateRunTokens(span);
  if (tokens.length >= PRIVATE_RUN_LENGTH && (privateSpanRuns(span).length
    || tokens.filter(token => isRunNumberOrUnit(token.key)).length * 2 < tokens.length)) return [];
  return privateProseMatchTerms(span);
}

/** Public text that repeats six consecutive words of rendered private text is
 * private. Tokens are word segments, so scripts without spaces form words too.
 */
export const PRIVATE_RUN_LENGTH = 6;

let runSegments;
const runWordParts = /(?:[^.]|\.(?!\p{L})|\.(?=(?:md|markdown|txt|pdf|png|jpe?g|gif|svg|webp|tiff?|gbk?|gbff|genbank|fas?|fasta|fna|faa|fastq|fq|ab1|scf|ape|sbd|csv|tsv|xlsx?|docx?|pptx?|json|ya?ml|html?|xml|zip|gz|pdb|cif|sdf|com|org|net|edu|gov|io)(?![\p{L}\p{N}])))+/giu;
// Hyphen forms that NFKC keeps apart from "-": hyphen, non-breaking hyphen,
// figure dash, minus sign, small and fullwidth hyphen-minus.
const runHyphens = new Set(["-", "\u2010", "\u2011", "\u2012", "\u2212", "\ufe63", "\uff0d"]);
// A Pandoc citation group: brackets around one or more "@key" citations, each
// after "[", ";" or a space, with any prefix, locator and suffix.
const citationGroup = /\[(?:[^[\]\r\n]*[\s;])?-?@[\p{L}\p{N}_][^[\]\r\n]*\]/gu;

/** Word tokens of rendered text with their offsets: NFKC, lowercase and
 * without combining marks, so "Résultat" and "resultat" are the same word.
 * Words joined by a hyphen are one token, as "5-alpha" and a slug are. Curly
 * apostrophes read as "'". A period before a letter splits a word, so
 * "construct.Then" is two words, as "construct. Then" is (rendered text is
 * lowercase, so case cannot tell a sentence from "E.coli"). A file extension
 * or web domain stays on its name, so a note path such as "Sample
 * Project.md" adds no word. A Pandoc citation key such as "@lee2024" is not
 * a word, and neither is the rest of its group: "[see @lee2024, p. 42]" adds
 * no word, so a run goes on across it. With `citationWords`, the group's
 * other words count, so private prose in its prefix or suffix is a run.
 */
export function privateRunTokens(text, citationWords = false) {
  runSegments ??= new Intl.Segmenter("und", { granularity: "word" });
  const tokens = [], citations = text.includes("@") ? [...text.matchAll(citationGroup)] : [];
  const add = (word, start) => {
    let key = word.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "").normalize("NFC");
    if (/[\u2018\u2019\u02bc]/u.test(key)) key = key.replace(/[\u2018\u2019\u02bc]/gu, "'");
    if (!key) return;
    const end = start + word.length, last = tokens.at(-1);
    if (last && last.end + 1 === start && runHyphens.has(text[last.end])) {
      last.key += `-${key}`;
      last.end = end;
    } else tokens.push({ key, start, end });
  };
  for (const { segment, index, isWordLike } of runSegments.segment(text)) {
    if (!isWordLike || text[index - 1] === "@") continue;
    // "$\text{The amber clone}$" keeps its words but not the command name.
    if (text[index - 1] === "\\" && /^(?:text|mathrm|mathbf)$/u.test(segment)) continue;
    if (!citationWords && citations.some(group => index > group.index && index < group.index + group[0].length)) continue;
    if (!segment.includes(".")) add(segment, index);
    else for (const part of segment.matchAll(runWordParts)) add(part[0], index + part.index);
  }
  return tokens;
}

const runUnits = new Set([
  "l", "ml", "ul", "µl", "μl", "nl", "g", "kg", "mg", "ug", "µg", "μg", "ng", "pg", "m", "mm", "um", "µm", "μm", "nm",
  "mol", "mmol", "umol", "µmol", "μmol", "nmol", "pmol", "bp", "kb", "kbp", "kda", "da", "rpm", "c", "h", "hr", "hrs",
  "min", "mins", "s", "sec", "x", "v", "ma", "od", "od600", "u",
]);

function phraseIndex(phrases, minTokens = 1) {
  const index = new Map();
  for (const phrase of phrases) {
    const keys = privateRunTokens(phrase).map(token => token.key);
    if (keys.length >= minTokens) {
      let bucket = index.get(keys[0]);
      if (!bucket) {
        bucket = [];
        index.set(keys[0], bucket);
      }
      bucket.push(keys);
    }
  }
  return index;
}
let protocolPhrasesCache;
function getProtocolPhrases() {
  return (protocolPhrasesCache ??= phraseIndex(STANDARD_PROTOCOL_PHRASES));
}
// Reviewed boilerplate of three or more words is exempt inside a longer
// private line, as a standard protocol phrase is: a window needs one other
// word to count. A boilerplate heading is boilerplate only as a whole
// heading, so "Golden Gate assembly failed for the Falcon construct" keeps
// all its runs.
let boilerplatePhrasesCache;
function getBoilerplatePhrases() {
  return (boilerplatePhrasesCache ??= phraseIndex(
    getNormalizedBoilerplate().filter(entry => !entry.isHeading).map(entry => entry.clean),
    3,
  ));
}

function isRunNumberOrUnit(key) {
  const number = key.match(/^\p{N}+(?:[.,\-]\p{N}+)*(\p{L}*)$/u);
  return number ? !number[1] || runUnits.has(number[1]) : runUnits.has(key);
}

/** Marks the tokens inside any occurrence of a phrase in `index`. */
function markPhrases(tokens, index, marks) {
  for (let at = 0; at < tokens.length; at++) {
    for (const phrase of index.get(tokens[at].key) ?? []) {
      if (phrase.every((key, offset) => tokens[at + offset]?.key === key)) phrase.forEach((_, offset) => { marks[at + offset] = true; });
    }
  }
  return marks;
}

const runKey = (tokens, index) => tokens.slice(index, index + PRIVATE_RUN_LENGTH).map(token => token.key).join(" ");

/** The runs of a private span. A run made only of numbers, units, standard
 * protocol phrases and reviewed boilerplate does not count.
 */
function privateSpanRuns(text) {
  const runs = [];
  for (const tokens of text.includes("@") ? [privateRunTokens(text), privateRunTokens(text, true)] : [privateRunTokens(text)]) {
    if (tokens.length < PRIVATE_RUN_LENGTH) continue;
    const exempt = markPhrases(tokens, getBoilerplatePhrases(),
      markPhrases(tokens, getProtocolPhrases(), tokens.map(token => isRunNumberOrUnit(token.key))));
    for (let index = 0; index + PRIVATE_RUN_LENGTH <= tokens.length; index++) {
      if (!exempt.slice(index, index + PRIVATE_RUN_LENGTH).every(Boolean)) runs.push(runKey(tokens, index));
    }
  }
  return runs;
}

/** Add the runs of a private span to `runs`. */
export function addPrivateRuns(text, runs) {
  for (const run of privateSpanRuns(text)) runs.add(run);
}

/** Ranges of `text` that repeat a private run, merged where runs overlap.
 * `skip(start, end)` drops a run, as one inside a public reference.
 */
export function privateRunRanges(text, runs, skip) {
  const ranges = [];
  // Windows from both token streams, in source order.
  for (const { start, end } of [...privateRunWindows(text, runs, skip)].sort((a, b) => a.start - b.start)) {
    const last = ranges.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

/** The first range of `text` that repeats a private run, for a caller that
 * only decides whether text is private. `skip` runs until one is kept.
 */
export function firstPrivateRun(text, runs, skip) {
  for (const range of privateRunWindows(text, runs, skip)) return range;
  return undefined;
}

function* privateRunWindows(text, runs, skip) {
  if (!runs.size) return;
  // A citation group's words are skipped so a run goes on across the group,
  // and counted so private prose inside its prefix or suffix is found.
  for (const tokens of text.includes("@") ? [privateRunTokens(text), privateRunTokens(text, true)] : [privateRunTokens(text)])
    for (let index = 0; index + PRIVATE_RUN_LENGTH <= tokens.length; index++) {
      if (!runs.has(runKey(tokens, index))) continue;
      const start = tokens[index].start, end = tokens[index + PRIVATE_RUN_LENGTH - 1].end;
      if (!skip?.(start, end)) yield { start, end };
    }
}

const columnUnit = /(?:^|[\s/(\[])(?:[µu]?l|[mnpµu][lgm]|k?g|mg|[mnpµu]?mol|[mnpµu]?m|bp|kb|kda|rpm|°c|min|sec|h|hrs?|v|ma|od\d+)$/u;
/** A header cell that names a column, as in "Final reaction volume (ul)",
 * "Yield (%)" or "Time min": no sentence punctuation, a closing bracket or a
 * unit, and at most four words before it. The bracket holds a unit, "%" or a
 * ratio such as "ng/ul"; "(unpublished)" or "(A7)" belongs to a sentence. A
 * "%" outside brackets, or a number before a bare unit ("died within 5 min"),
 * belongs to a sentence.
 */
function isColumnLabel(text) {
  if (/[.!?;]/u.test(text)) return false;
  const bracket = text.match(/[([]([^()[\]]*)[)\]]$/u);
  const unit = bracket ? undefined : text.match(columnUnit);
  if (!bracket && !unit) return false;
  const outside = text.slice(0, (bracket ?? unit).index).trim();
  const words = outside.split(/\s+/u).filter(Boolean);
  if (/[%°]/u.test(outside) || words.length > 4 || (unit && /^\p{N}/u.test(words.at(-1) ?? ""))) return false;
  const inside = bracket?.[1].trim().toLowerCase();
  return !bracket || inside === "%" || /^[^\s/]+\/[^\s/]+$/u.test(inside) || (columnUnit.test(inside) && inside.split(/\s+/u).length <= 2);
}

const commonShortPrivateIdentityWords = new Set([
  "a", "about", "abstract", "analysis", "and", "appendix", "article", "artifact",
  "assay", "background", "bibliography", "biology", "book", "cell", "chapter",
  "citation", "conclusion", "contents", "control", "data", "dataset", "discussion",
  "draft", "entry", "experiment", "figure", "file", "final", "general", "guide",
  "history", "index", "introduction", "lab", "material", "materials", "method", // terminology-allow: matches users' own headings
  "methods", "model", "more", "my", "new", "note", "notes", "of", "on", "or",
  "overview", "paper", "part", "plan", "plasmid", "procedure", "project", "protocol",
  "purpose", "readme", "record", "reference", "references", "result", "results",
  "review", "run", "sample", "samples", "section", "sequence", "source", "study",
  "sources", "summary", "supplement", "table", "template", "test", "the", "this", "to", "todo",
  "untitled", "update", "version", "work", "worksheet",
  // Section labels that recur across unrelated notes ("Links", "Next steps").
  "also", "attachments", "figures", "files", "ideas", "images", "links", "log",
  "next", "open", "questions", "related", "resources", "see", "steps", "tasks",
]);

const commonPrivateHeadings = new Set([
  "abstract", "appendix", "background", "conclusion", "discussion", "introduction",
  "materials and methods", "methods", "results", "references", "summary",
  "inputs", "outputs", "artifacts", "review", "structured report",
  "fragment summary", "visual summary", "data and artifacts",
]);

let wordSegments;
/** Words by Unicode segmentation, so unspaced scripts count like spaced ones. */
function wordCount(text) {
  wordSegments ??= new Intl.Segmenter("und", { granularity: "word" });
  let count = 0;
  for (const segment of wordSegments.segment(text)) if (segment.isWordLike) count++;
  return count;
}

// Section labels that recur across unrelated notes ("Day 1", "Key Findings").
const commonSectionWords = new Set(["day", "step", "raw", "key", "finding", "findings", "expected", "safety", "gel", "image"]);

function isCommonSectionHeading(value) {
  const words = value.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length > 0 && words.every(word => /^\p{N}+$/u.test(word) || commonShortPrivateIdentityWords.has(word) || commonSectionWords.has(word));
}

/** Distinctive private headings. Share withholds a matching span, so it keeps
 * one- and two-word headings ("Project Falcon"). GBrain skips a whole page on a
 * match, so it passes a larger `minWords` and also drops section labels made of
 * common words and numbers, such as "Step 1", "Raw Data" or "Gel Image".
 */
export function distinctivePrivateHeadings(source, minWords = 1) {
  const headings = new Set();
  const body = source.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u, "");
  for (const block of renderedBlocks(body)) {
    if (block.kind !== "heading" || !block.text || /<%|\{\{/u.test(block.raw) || isPrivateProseBoilerplate(block.text)) continue;
    const heading = block.text;
    const normalized = heading.toLocaleLowerCase("en-US").replace(/\s+/g, " ");
    if (!normalized || isUrlOnlyProse(normalized) || commonPrivateHeadings.has(normalized) || isCommonShortPrivateIdentity(heading)) continue;
    if (minWords > 1 && isCommonSectionHeading(heading)) continue;
    if (wordCount(heading) >= minWords) headings.add(heading);
  }
  return [...headings];
}

export function isCommonShortPrivateIdentity(value) {
  const normalized = value.toLocaleLowerCase("en-US").replace(/\.(?:md|markdown)$/i, "").trim();
  if (normalized.length >= 40) return false;
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length > 0
    && words.every((word) => /^\p{L}+$/u.test(word) && commonShortPrivateIdentityWords.has(word));
}

/** Shared format and reference names are not private source identifiers. */
export const PUBLIC_SOURCE_IDENTIFIER_LABELS = [
  // Published format identifiers describe shared structure, not note content.
  "sha256", // Public checksum algorithm label, never a private identifier.
  "molbio-activity-v1",
  "molbio-local-module-containment-v2",
  "molbio-event",
  "molbio-cloning",
  "molbio activity",
  "molbio:synthetic-demonstration-trace",
  "pUC19",
  "pET28a",
  "M13_fwd",
  "M13_rev",
];

/** Source identifiers, shared by Share and GBrain. @param {string} source */
export function distinctivePrivateIdentifiers(source, frontmatter = {}, identitiesOnly = false) {
  // Parsed fields own their values, including flow maps, aliases and blocks.
  // A catalogue entry's generic name does not name the private note.
  // A bare strain field can describe a public genotype; strain-id/name and
  // explicitly private strain labels identify the private sample.
  // Normalize field spelling, not its value: compatibility letters, separators
  // and Cyrillic/Greek a look-alikes must not change identity scope.
  const identityKey = key => /^(?!strain$)(alias(es)?|molbioid|id|(private)?(strain|sample|plasmid)(id|identifier|name)?)$/.test(
    key.normalize("NFKC").toLowerCase().replace(/[аα]/g, "a").replace(/[^\p{L}\p{N}]/gu, ""));
  const identityValues = [], bodyNames = [], seen = new Set();
  const visit = (value, identity = false, root = false) => {
    if (typeof value === "string" && identity) identityValues.push(value);
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) for (const item of value) visit(item, identity);
    else for (const [key, item] of Object.entries(value)) visit(item, identityKey(key) || (root && /^(name|title)$/i.test(key)));
  };
  visit(frontmatter, false, true);
  // Body labels retain their rendered spelling. Quoted labels share YAML's
  // escape rules; an indented continuation belongs to its preceding field.
  const bodyLines = source.replace(/^\uFEFF?---[^\n]*\n[\s\S]*?\n---[^\n]*(?:\n|$)/, "").split(/\r?\n/);
  let native = false, nativeIndent = 0, continuation = -1, flowDepth = 0;
  const quoted = /'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"/g;
  const decode = value => value.replace(quoted, token => [...privacyYamlQuotedScalars(token)][0]);
  const flowDelta = value => {
    const bare = value.replace(quoted, "").replace(/(?:^|\s)#.*/, "");
    return bare.split(/[{\[]/).length - bare.split(/[}\]]/).length;
  };
  const clean = raw => raw.replace(/^(?:[ \t]*>[ \t]?)+/, "").replace(/\*\*|__/g, "");
  // A single forward scan flattens arrays; maps reset identity scope to their keys.
  const flowValues = text => {
    const values = [], stack = [];
    for (const token of text.matchAll(/'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|#[^\n]*|[\[\]{},]|(?:[^,'"\[\]{}#]|(?<=\S)#)+/g)) {
      const part = token[0].trim(), parent = stack.at(-1);
      if (!part || part.startsWith("#")) continue;
      if (part === "[" || part === "{") stack.push([part === "[", part === "[" && (parent?.[1] ?? true)]);
      else if (part === "]" || part === "}") {
        stack.pop();
        if (!stack.length) return { values, end: token.index + 1, depth: 0 };
      } else if (parent) {
        if (part === ",") { if (!parent[0]) { parent[1] = false;  } }
        else {
          let value = part;
          if (!parent[0]) {
            const pair = /^([^:：﹕︓꞉∶ː׃]*)[:：﹕︓꞉∶ː׃]+\s*(.*)$/s.exec(part);
            if (pair) { if (pair[1].trim()) parent[1] = identityKey(decode(pair[1])); value = pair[2]; }
            else if (!parent[1]) { parent[1] = identityKey(decode(part)); continue; }
          }
          if (parent[1] && value) values.push(value);
        }
      }
    }
    return { values, end: text.length, depth: stack.length };
  };
  let index = 0;
  const readFlow = text => {
    let flow = flowValues(text), depth = flow.depth;
    while (depth > 0 && index + 1 < bodyLines.length && !/^[ \t]*(`{3,}|~{3,})/.test(clean(bodyLines[index + 1]))) {
      const next = clean(bodyLines[++index]);
      depth += flowDelta(next); text += "\n" + next;
    }
    if (flow.depth) flow = flowValues(text);
    flow.text = text;
    return flow;
  };
  for (; index < bodyLines.length; index++) {
    let line = clean(bodyLines[index]);
    const fence = /^[ \t]*(?:(?:[-*+]|\d+[.)])\s+)?(?:`{3,}|~{3,})(plasmid)?\s*$/i.exec(line);
    if (fence) { native = Boolean(fence[1]); nativeIndent = native ? Infinity : 0; continuation = -1; flowDepth = 0; continue; }
    const indent = line.match(/^\s*/)[0].length;
    // Only the native root names the molecule. Nested feature names describe
    // annotations shared by unrelated public plasmids (for example pMB1 ori).
    if (nativeIndent === Infinity && !/^[ \t]*(?:#|$)/.test(line)) nativeIndent = line.trimStart().startsWith("{") ? -1 : indent;
    let identified = false;
    const fields = /(?:^|[,{])[ \t]*(?:[-*+]\s+)?('(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|[^:：﹕︓꞉∶ː׃,'"{}#`]+?)\s*[:：﹕︓꞉∶ː׃]{1,2}\s*(\[|(?:'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|[^,{}])*)/gu;
    let field;
    while ((field = fields.exec(line))) {
      const key = decode(field[1]), explicitKey = identityKey(key);
      if (explicitKey || (/^(name|title)$/i.test(key) && (nativeIndent < 0
        ? flowDepth + flowDelta(line.slice(0, field.index + 1)) === 1
        : field.index === 0 && indent === nativeIndent && !/^[-*+]\s/.test(line)))) {
        // Generic body names can describe a public protein or catalogue item.
        // Explicit sample keys and native molecule roots identify the sample.
        let values;
        if (field[2] === "[") {
          const offset = fields.lastIndex - 1, tail = line.slice(offset), flow = readFlow(tail);
          if (flow.text !== tail) line = line.slice(0, offset) + flow.text;
          values = flow.values; fields.lastIndex = offset + flow.end;
        } else values = [field[2]];
        for (const value of values) {
          if (!explicitKey) bodyNames[identityValues.length] = native;
          identityValues.push(decode(value).trim().replace(/^[|>][+\d-]*$/, ""));
        }
        identified = true;
      }
    }
    if (identified) continuation = indent;
    else if (continuation >= 0 && indent > continuation) {
      const value = line.trim().replace(/^(?:[-*+](?:\s+|$))+/, "");
      if (value.startsWith("[")) identityValues.push(...readFlow(value).values.map(decode));
      else if (/^\s*[-*+]/.test(line)) identityValues.push(decode(value));
      else identityValues[identityValues.length - 1] += " " + decode(value);
    }
    else if (line.trim()) continuation = -1;
    if (nativeIndent < 0) flowDepth += flowDelta(line);
  }
  const explicit = new Set(identityValues.flatMap(value => value.match(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu) ?? []));
  // Complete explicit values are identities even without numbers. Never turn
  // their individual words into claims on unrelated public prose.
  const identifiers = new Set(identityValues.filter((value, index) => bodyNames[index] === undefined || bodyNames[index] && !/^(vector|protein)$/i.test(value.trim()) && !isCommonShortPrivateIdentity(value)).map(value => value.trim().replace(/^`|`$/g, ""))
    .filter(value => value.length >= 4 && /\p{L}/u.test(value) && !isUrlOnlyProse(value) && !/^<%.*%>$/.test(value)));
  const body = source.replace(/^\uFEFF/, "");
  const chunks = [];
  let cursor = 0;
  for (const block of identitiesOnly ? [] : markdownPlainText(body, { mapped: false }).blocks) {
    if (!("start" in block) || typeof block.start !== "number" || !block.text
      || (block.kind !== "table-header" && !isUrlOnlyProse(block.text))) continue;
    chunks.push(body.slice(cursor, block.start), body.slice(block.start, block.end).replace(/[^\r\n]/g, " "));
    cursor = block.end;
  }
  const lines = identitiesOnly ? identityValues : (chunks.join("") + body.slice(cursor)).split(/\r?\n/).concat(identityValues);
  for (const line of lines) {
    // URL-only scalar values are references, including paths with numeric run
    // names. They must not re-enter the prose guard as mixed alphanumeric IDs.
    const scalar = line.match(/^\s*(?:[-*+]\s+)?[\w-]+\s*:\s*(.*?)\s*$/)?.[1] ?? line.trim();
    if (isUrlOnlyProse(scalar.replace(/^["'`<]|["'`>]$/g, ""))) continue;
    // ISO dates/times are shared provenance, not sample identifiers. Remove
    // the whole timestamp before tokenizing: otherwise its hour prefix (for
    // example 2026-10-20T02) looks like a distinctive mixed alphanumeric ID.
    // Keep dates embedded in named identifiers such as batch-2026-10-20T02.
    // This generated TSV header describes the report's columns. Explicit
    // identity fields (including sample-id: SHA-256) retain their value.
    const identifyingText = line.replace(/^(Label\tKind\tMIME\tPath\t)SHA-256(?=\t)/, "$1").replace(/(?<![\p{L}\p{N}_./-])\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}(?::\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?\b/gu, " ");
    for (const match of identifyingText.matchAll(identitiesOnly
      ? /[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*\+?/gu
      : /[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
      const value = match[0];
      if (value.length < 4 || !/\p{L}/u.test(value) || !/\p{N}/u.test(value)) continue;
      if (!explicit.has(value) && (/^v\d+(?:\.\d+)+$/i.test(value)
        || /^[A-Z][a-z]{2}[A-Z]*I(?:-HF)?v\d+$/.test(value)
        || (/^[A-Z]\d{4}[SL]$/.test(value) && /\bNEB[ \t]+$/.test(identifyingText.slice(0, match.index))))) continue;
      identifiers.add(value);
    }
  }
  return [...identifiers];
}
