// Dependency-free rendered-text projection for privacy indexing AND matching.
// Offsets are UTF-16 source offsets (the same units as String.slice / review columns).
import { htmlTextEntity } from "./html-entity-table.mjs";
const escape = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/u;
const referenceKey = (value) => value.replace(/\\([\s\S])/gu, "$1").replace(/\s+/gu, " ").trim().toLowerCase();

function wikiLabelRange(inside) {
  const pipe = inside.indexOf("|");
  if (pipe >= 0) return [pipe + 1, inside.length];
  if (inside.includes("#")) {
    // Obsidian retains the note, heading path and block ID in the label.
    // Empty hash-separated components add no displayed separator.
    const start = inside.search(/[^#]/u);
    return start < 0 ? [inside.length, inside.length] : [start, inside.replace(/#+$/u, "").length];
  }
  const anchor = inside.search(/[?#^]/u);
  let end = anchor < 0 ? inside.length : anchor;
  const start = inside.lastIndexOf("/", end - 1) + 1;
  if (/\.md$/iu.test(inside.slice(start, end))) end -= 3;
  return [start, end];
}

/** Shared with link remapping so a projected link keeps its rendered label. */
export function markdownWikilinkLabel(inside) {
  const [start, end] = wikiLabelRange(inside);
  const label = inside.slice(start, end);
  return inside.includes("#") && !inside.includes("|") ? label.split("#").filter(Boolean).join(" > ").trim() : label;
}

// A reference definition is a label, a destination, an optional title and
// nothing else. Any other `[label]:` line (`[Update]: The clone failed.`) is text.
const definitionTail = String.raw`[ \t]*(<[^<>\r\n]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?[ \t\r]*$`;
const referenceDefinitionLine = new RegExp(String.raw`^ {0,3}\[([^\]\r\n]+)\]:${definitionTail}`, "u");
const definitionTitle = /^\s*\[[^\]\r\n]+\]:[ \t]*(?:<[^<>\r\n]*>|[^\s<]\S*)[ \t]+(?:"([^"\r\n]*)"|'([^'\r\n]*)'|\(([^()\r\n]*)\))[ \t\r]*$/u;

// Keep list indentation after each quote marker (which consumes at most one space).
const quotePrefix = /^ {0,3}>[ \t]?(?: {0,3}>[ \t]?)*/u;
const containerPrefix = /^[ \t]*(?:(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+)[ \t]*)*/u;

// CommonMark: at most three spaces, no backtick in a backtick info
// string, and a closing fence has no text after its marker. The spaces count
// from the content column of the list item that holds the fence, and the
// fence ends with that item. Read lines in order with their quote markers
// removed; `paragraph` says the line above is text, so a line indented less than its
// item may be that text's lazy line. Returns a fence's opening or closing
// marker; `read.fence` is the open fence and `read.content` is item-relative text.
function fenceReader() {
  let containers = [];
  const read = (line, quoteDepth, paragraph, prefix = "") => {
    read.newContainer = false;
    // Quote removal changes the tab origin. Keep the two most recent
    // container widths, as CommonMark does, rather than counting marker bytes.
    const raw = prefix + line;
    const lead = raw.match(containerPrefix)[0];
    let column = 0, local = 0, previousQuote = 0, text = "";
    for (let at = 0; at < lead.length; at++) {
      const char = lead[at];
      if (char !== " " && char !== "\t") column = previousQuote + local;
      if (char === ">") {
        text += char; column++; local++;
        let remaining = 0;
        if (/[ \t]/u.test(lead[at + 1] ?? "")) {
          remaining = lead[++at] === "\t" ? 3 - column % 4 : 0;
          text += " "; local++;
        }
        column = previousQuote + local;
        previousQuote = local; local = remaining;
        text += " ".repeat(remaining); column += remaining;
      } else {
        const width = char === "\t" ? 4 - column % 4 : 1;
        text += char === "\t" ? " ".repeat(width) : char;
        column += width; local += width;
      }
    }
    text += raw.slice(lead.length);
    let kept = 0;
    for (const container of containers) {
      if (container.quote) {
        const quote = /^ {0,3}> ?/u.exec(text);
        if (!quote) break;
        text = text.slice(quote[0].length);
      } else {
        const indent = text.length - text.trimStart().length;
        if (indent < container.indent && text.trim()) {
          if (!read.fence && paragraph && !/^ *(?:`{3,}|~{3,}|>|[-*+](?: |$)|\d{1,9}[.)](?: |$)|#{1,6}(?: |$))/u.test(text)) {
            read.content = text; return;
          }
          break;
        }
        text = text.slice(Math.min(indent, container.indent));
      }
      kept++;
    }
    if (read.fence && kept === containers.length) {
      read.content = text;
      const marker = text.match(/^ {0,3}(`{3,}|~{3,})([ \t]*)$/u);
      if (marker && marker[1][0] === read.fence.marker[0] && marker[1].length >= read.fence.marker.length) {
        read.fence = undefined; return marker;
      }
      return;
    }
    read.fence = undefined;
    let interrupt = paragraph && kept === containers.length;
    containers = containers.slice(0, kept);
    for (;;) {
      const quote = /^ {0,3}> ?/u.exec(text);
      if (quote) { containers.push({ quote: true }); read.newContainer = true; text = text.slice(quote[0].length); interrupt = false; continue; }
      const item = /^( {0,3})([-*+]|\d{1,9}[.)])( *)(.*)$/u.exec(text);
      if (!item || (!item[3] && item[4]) || /^ *([-*_])(?: *\1){2,} *$/u.test(text)) break;
      if (interrupt && /^\d/u.test(item[2]) && !/^0*1[.)]$/u.test(item[2])) break;
      interrupt = false;
      const width = item[3].length && item[3].length <= 4 && item[4] ? item[3].length : 1;
      containers.push({ indent: item[1].length + item[2].length + width });
      read.newContainer = true;
      text = item[4] ? " ".repeat(item[3].length - width) + item[4] : "";
    }
    read.content = text;
    const marker = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return;
    read.fence = { marker: marker[1], quoteDepth };
    return marker;
  };
  return read;
}

// Only block-level definitions register references or disappear from prose.
// In particular a definition cannot interrupt a paragraph or occur in code
// (CommonMark 0.31.2, examples 211–213). Collect before reading forward links.
function referencesIn(lines) {
  const references = new Map(), definitions = new Set();
  const fences = fenceReader();
  let paragraph = false, previousDepth = 0;
  for (const { 0: raw, index } of lines) {
    const quote = raw.match(quotePrefix)?.[0] ?? "";
    // Quotes may open after list markers ("- >"). Their continuation must
    // keep the paragraph, so a definition-shaped line remains visible text.
    const line = raw.slice(quote.length), quoteDepth = (raw.match(containerPrefix)[0].match(/>/gu) ?? []).length;
    // A line with fewer ">" than the paragraph above is its lazy line.
    if (quoteDepth > previousDepth) paragraph = false;
    previousDepth = quoteDepth;
    if (fences(line, quoteDepth, paragraph, quote)) { paragraph = false; continue; }
    if (fences.fence) continue;
    // A new list item or quote starts its own paragraph, even if its quote
    // depth equals the previous item's. Lazy continuations open no container.
    if (fences.newContainer) paragraph = false;
    const content = fences.content;
    const definition = !paragraph && referenceDefinitionLine.exec(content);
    if (definition && !definition[1].startsWith("^")) {
      definitions.add(index);
      const key = referenceKey(definition[1]);
      if (!references.has(key)) references.set(key, linkDestination(definition[2]));
      continue;
    }
    if (!paragraph && /^(?: {4}|\t)/u.test(content)) continue;
    // An item's heading ("- # Summary") is a heading too.
    paragraph = !!content.trim() && !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|[-*_](?:[ \t]*[-*_]){2,}[ \t]*$|(?:=+|-+)[ \t]*$)/u.test(content);
  }
  return { references, definitions };
}

function linkDestination(value) {
  const text = value.trim(), close = text.indexOf(">");
  return (text.startsWith("<") && close > 0 ? text.slice(1, close) : text.split(/\s/u)[0]).trim();
}

function bracketPairs(source) {
  const pairs = new Map(), stack = [];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\\") { index++; continue; }
    const char = source[index];
    if (char === "`") {
      const run = source.slice(index).match(/^`+/u)[0], close = codeEnd(source, index, run);
      if (close >= 0) { index = close + run.length - 1; continue; }
    }
    if (char === "[") stack.push(index);
    else if (char === "]") {
      const opening = stack.at(-1);
      if (opening !== undefined) {
        stack.pop(); pairs.set(opening, index);
      }
    }
  }
  return pairs;
}

function codeEnd(source, start, run, limit = source.length) {
  let close = source.indexOf(run, start + run.length);
  while (close >= 0 && close < limit && (source[close - 1] === "`" || source[close + run.length] === "`")) close = source.indexOf(run, close + run.length);
  return close < limit ? close : -1;
}

// Hidden-comment scanning reads the whole document, but an inline code span
// belongs to one paragraph. Read block boundaries with the same container and
// fence rules as the projection; otherwise a stray tick can swallow a later
// fence opener and turn its literal comments into hidden Markdown comments.
function inlineBlockBoundaries(source) {
  const boundaries = [], fences = fenceReader();
  let paragraph = false, previousDepth = 0;
  for (const match of source.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) {
    const raw = match[1], quote = raw.match(quotePrefix)?.[0] ?? "";
    const depth = (raw.match(containerPrefix)[0].match(/>/gu) ?? []).length;
    const line = raw.slice(quote.length);
    const marker = fences(line, depth, paragraph, quote);
    const content = fences.content;
    const heading = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|[-*_](?:[ \t]*[-*_]){2,}[ \t]*$|(?:=+|-+)[ \t]*$)/u.test(content);
    const item = /^ {0,3}(?:[-*+]|1[.)])(?:[ \t]+|$)/u.test(line);
    // An unmarked soft continuation keeps its quote. Repeating that quote's
    // marker on the next line does not begin another inline block.
    const effectiveDepth = depth || (paragraph && !marker && !heading && !item && content.trim() ? previousDepth : 0);
    if (marker || fences.fence || !content.trim() || heading || item || effectiveDepth > previousDepth) boundaries.push(match.index);
    if (heading) boundaries.push(match.index + match[0].length);
    paragraph = !marker && !fences.fence && !!content.trim() && !heading;
    previousDepth = effectiveDepth;
  }
  return boundaries;
}

function destinationEnd(source, start, limit) {
  let depth = 1;
  for (let index = start + 1; index < limit; index++) {
    const char = source[index];
    if (char === "\\") { index++; continue; }
    if (char === "<") {
      const close = source.indexOf(">", index + 1);
      if (close >= 0 && close < limit) { index = close; continue; }
    }
    if ((char === '"' || char === "'" || (char === "(" && depth === 1)) && /\s/u.test(source[index - 1])) {
      const delimiter = char === "(" ? ")" : char;
      let close = index + 1;
      for (; close < limit; close++) {
        if (source[close] === "\\") close++;
        else if (char === "(" && source[close] === "(") return;
        else if (source[close] === delimiter) break;
      }
      if (close < limit) { index = close; continue; }
    }
    if (char === "(") depth++;
    if (char === ")" && --depth === 0) return index + 1;
  }
  return undefined;
}

// Inline HTML is parsed inside a Markdown block. An opener with no closer
// in that block is literal text; only a line-leading HTML block may continue
// through blank lines. Container markers are not part of the block's text.
function inlineHtmlCommentLimit(source, at) {
  const containers = /^(?: {0,3}(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))*/u;
  const start = Math.max(source.lastIndexOf("\n", at - 1), source.lastIndexOf("\r", at - 1)) + 1;
  if (/^ {0,3}$/u.test(source.slice(start, at).replace(containers, ""))) return;
  const lines = /[^\r\n]*(?:\r\n?|\n|$)/gu;
  lines.lastIndex = start;
  const first = lines.exec(source)[0], raw = first.replace(/[\r\n]+$/u, "");
  const content = raw.replace(containers, ""), prefix = raw.slice(0, raw.length - content.length);
  const depth = (prefix.match(/>/gu) ?? []).length;
  let end = start + raw.length;
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(content)) return end;
  const divider = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/u;
  const next = source.slice(start + first.length).match(/^[^\r\n]*/u)[0].replace(containers, "");
  let table = divider.test(next);
  // Tables without outer pipes still give every cell its own inline scope.
  for (let previous = start; !table && previous > 0;) {
    let to = previous - 1;
    if (source[to] === "\n" && source[to - 1] === "\r") to--;
    const from = Math.max(source.lastIndexOf("\n", to - 1), source.lastIndexOf("\r", to - 1)) + 1;
    const above = source.slice(from, to).replace(containers, "");
    if (!above.trim() || /^ {0,3}(?:`{3,}|~{3,}|#{1,6}(?:[ \t]|$))/u.test(above)) break;
    table = divider.test(above); previous = from;
  }
  if (table) {
    const cell = markdownTableCells(raw).find(([a, b]) => a <= at - start && at - start < b);
    return cell ? start + cell[1] : end;
  }
  const inList = /(?:[-*+]|\d{1,9}[.)])[ \t]+/u.test(prefix);
  for (let row; (row = lines.exec(source)) && row[0];) {
    const text = row[0].replace(/[\r\n]+$/u, ""), lead = text.match(containers)[0];
    const body = text.replace(quotePrefix, "");
    if (!text.slice(lead.length).trim() || (lead.match(/>/gu) ?? []).length > depth
      || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|[-*+][ \t]+\S|1[.)][ \t]+\S)/u.test(body)
      || (inList && /^ {0,3}\d{1,9}[.)][ \t]+\S/u.test(body))
      || /^ {0,3}(?:`{3,}[^`]*|~{3,}.*)$/u.test(body)
      || /^ {0,3}(?:<!--|<\?|<![A-Z]|<!\[CDATA\[)/u.test(body)
      || /^ {0,3}<(?:script|pre|style|textarea)(?=[\s>]|$)/iu.test(body)
      || /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$)/iu.test(body)) break;
    end = row.index + text.length;
  }
  return end;
}

function hiddenRanges(source) {
  if (!source.includes("<!--") && !source.includes("%%")) return [];
  const ranges = [], fences = fenceReader(), linkTails = new Map();
  let boundaries, pairs, wrapped, boundary = 0;
  let paragraph = false;
  for (let index = 0; index < source.length; index++) {
    if (index === 0 || source[index - 1] === "\n" || (source[index - 1] === "\r" && source[index] !== "\n")) {
      let end = index;
      while (end < source.length && !/[\r\n]/u.test(source[end])) end++;
      const nextLine = end + (source[end] === "\r" && source[end + 1] === "\n" ? 2 : end < source.length ? 1 : 0);
      const raw = source.slice(index, end);
      const quote = raw.match(quotePrefix)?.[0] ?? "";
      const quoteDepth = (quote.match(/>/gu) ?? []).length;
      const line = raw.slice(quote.length);
      if (fences(line, quoteDepth, paragraph, quote) || fences.fence) {
        index = nextLine - 1; paragraph = false; continue;
      }
      // Like the definition reader, start a paragraph for each new item or
      // quote. A preceding container cannot turn its title into a comment.
      if (fences.newContainer) paragraph = false;
      // Indented code cannot interrupt a paragraph. Blank lines leave a code
      // block open; the next indented line is still literal.
      if (!paragraph && /^(?: {4}|\t)/u.test(fences.content)) {
        index = nextLine - 1; continue;
      }
      // A complete reference definition's title is an attribute value too.
      // It is projected separately; comment markers inside it are literal.
      if (!paragraph && referenceDefinitionLine.test(fences.content)) { index = nextLine - 1; continue; }
      paragraph = !!line.trim() && !/^ {0,3}(?:#{1,6}\s|[-*_](?:\s*[-*_]){2,}\s*$)/u.test(line);
    }
    if (source[index] === "\\") { index++; continue; }
    // Read complete tags before their quoted attributes can open a comment
    // or code span. The same CommonMark grammar drives the text projection.
    if (source[index] === "<") {
      // Reuse the wrapped-tag reader so quote/list markers inside a wrapped
      // attribute list cannot be mistaken for the tag's closing ">".
      if (!wrapped) {
        wrapped = new Map();
        joinWrappedTags(source, (start, end) => wrapped.set(start, end));
      }
      const tag = source.slice(index).match(inlineTag);
      const end = wrapped.get(index) ?? (tag && index + tag[0].length);
      if (end) {
        boundaries ??= inlineBlockBoundaries(source);
        while (boundary < boundaries.length && boundaries[boundary] <= index) boundary++;
        // A tag cannot swallow a later block's fence or HTML comment.
        if (end <= (boundaries[boundary] ?? source.length)) { index = end - 1; continue; }
      }
    }
    // Labels still contain Markdown comments. Only the destination/title
    // after the label is opaque; skipping the whole link would expose copies
    // of genuinely hidden label comments as private evidence.
    if (source[index] === "[") {
      pairs ??= bracketPairs(source);
      boundaries ??= inlineBlockBoundaries(source);
      while (boundary < boundaries.length && boundaries[boundary] <= index) boundary++;
      const link = renderedLinkAt(source, index, boundaries[boundary] ?? source.length, new Map(), pairs);
      if (link?.labelEnd !== undefined && source[link.labelEnd + 1] === "(") linkTails.set(link.labelEnd, link.end);
    }
    if (linkTails.has(index)) { index = linkTails.get(index) - 1; continue; }
    if (source[index] === "`") {
      const run = source.slice(index).match(/^`+/u)[0];
      boundaries ??= inlineBlockBoundaries(source);
      while (boundary < boundaries.length && boundaries[boundary] <= index) boundary++;
      const close = codeEnd(source, index, run, boundaries[boundary] ?? source.length);
      if (close >= 0) { index = close + run.length - 1; continue; }
    }
    const marker = source.startsWith("%%", index) ? "%%" : source.startsWith("<!--", index) ? "-->" : "";
    if (!marker) continue;
    const end = source.indexOf(marker, index + (marker === "%%" ? 2 : 4));
    if (marker === "-->") {
      const limit = inlineHtmlCommentLimit(source, index);
      if (limit !== undefined && (end < 0 || end + marker.length > limit)) continue;
    }
    if (end >= 0) { ranges.push([index, end + marker.length]); index = end + marker.length - 1; }
    else if (marker === "-->") { ranges.push([index, source.length]); break; }
  }
  return ranges;
}

// A single structural link reader supplies both visible labels and reference
// roles. Emphasis inside a label cannot pair with delimiters outside the link.
function renderedLinkAt(source, index, limit, references, pairs) {
  const wikiAt = source.startsWith("![[", index) ? index + 1 : index;
  if (source.startsWith("[[", wikiAt)) {
    const close = source.indexOf("]]", wikiAt + 2);
    if (close >= 0 && close < limit) {
      // An embed's caption reads like an image's alt text; a size such as
      // "|300" is not text.
      if (wikiAt !== index) {
        const inside = source.slice(wikiAt + 2, close), pipe = inside.indexOf("|");
        const caption = pipe >= 0 && !/^\s*\d+(?:\s*x\s*\d+)?\s*$/iu.test(inside.slice(pipe + 1));
        const heading = pipe < 0 && inside.includes("#")
          && !/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|pdf|mp[34]|wav|ogg|webm)$/iu.test(inside.split("#")[0]);
        const [start, end] = wikiLabelRange(inside);
        return caption ? { end: close + 2, image: true, captionStart: wikiAt + 3 + pipe, captionEnd: close, destination: `[[${inside.slice(0, pipe).trim()}]]` }
          : heading ? { end: close + 2, image: true, captionStart: wikiAt + 2 + start, captionEnd: wikiAt + 2 + end, wikiHeading: true, destination: `[[${inside.trim()}]]` }
          : { end: close + 2, image: true };
      }
      const inside = source.slice(index + 2, close), [start, end] = wikiLabelRange(inside);
      return { end: close + 2, labelStart: index + 2 + start, labelEnd: index + 2 + end, image: false,
        wikiHeading: inside.includes("#") && !inside.includes("|"),
        destination: `[[${inside.split("|")[0].trim()}]]` };
    }
  }
  const open = source[index] === "!" && source[index + 1] === "[" ? index + 1 : index;
  if (source[open] !== "[" || !pairs.has(open)) return;
  const close = pairs.get(open), label = source.slice(open + 1, close);
  if (close >= limit) return;
  if (label.startsWith("^")) return { end: close + 1, footnote: true };
  let end, destination;
  if (source[close + 1] === "(") {
    end = destinationEnd(source, close + 1, limit);
    if (end !== undefined) destination = linkDestination(source.slice(close + 2, end - 1));
  } else if (source[close + 1] === "[" && pairs.has(close + 1)) {
    const refEnd = pairs.get(close + 1), key = referenceKey(source.slice(close + 2, refEnd) || label);
    if (references.has(key)) { end = refEnd + 1; destination = references.get(key); }
  } else if (references.has(referenceKey(label))) { end = close + 1; destination = references.get(referenceKey(label)); }
  if (end !== undefined && end <= limit) return { end, labelStart: open + 1, labelEnd: close, image: open !== index, destination };
}

// CommonMark left/right-flanking rules, including the intraword underscore
// restriction and the multiple-of-three rule. Unmatched runs remain literal.
function emphasisDelimiters(source, from, to, references, pairs) {
  const removed = new Set(), work = [[from, to]];
  const whitespace = char => !char || /\s/u.test(char);
  const punctuation = char => !!char && /[\p{P}\p{S}]/u.test(char);
  while (work.length) {
    const [from, to] = work.pop(), stacks = { "*": [], "_": [] };
    for (let index = from; index < to; index++) {
      if (source[index] === "\\") { index++; continue; }
      if (source[index] === "`") {
        const run = source.slice(index).match(/^`+/u)[0], end = codeEnd(source, index, run);
        if (end >= 0 && end < to) { index = end + run.length - 1; continue; }
      }
      const link = renderedLinkAt(source, index, to, references, pairs);
      if (link) {
        if (link.labelStart !== undefined) work.push([link.labelStart, link.labelEnd]);
        index = link.end - 1; continue;
      }
      if (source[index] === "<") {
        const tag = source.slice(index, to).match(/^<(?:\/?[a-z][^<>]*|[^<>\s]+@[^<>\s]+)>/iu);
        if (tag) { index += tag[0].length - 1; continue; }
      }
      const char = source[index];
      if (char !== "*" && char !== "_") continue;
      let end = index + 1;
      while (end < to && source[end] === char) end++;
      const before = [...source.slice(Math.max(0, index - 2), index)].at(-1) ?? "";
      const after = [...source.slice(end, end + 2)][0] ?? "";
      const left = !whitespace(after) && (!punctuation(after) || whitespace(before) || punctuation(before));
      const right = !whitespace(before) && (!punctuation(before) || whitespace(after) || punctuation(after));
      const open = left && (char !== "_" || !right || punctuation(before));
      const close = right && (char !== "_" || !left || punctuation(after));
      const run = { start: index, end, length: end - index, open, close }, stack = stacks[char];
      if (close) {
        for (let cursor = stack.length - 1; cursor >= 0 && run.start < run.end; cursor--) {
          const prior = stack[cursor];
          if ((prior.close || open) && (prior.length + run.length) % 3 === 0
            && (prior.length % 3 !== 0 || run.length % 3 !== 0)) continue;
          const count = Math.min(prior.end - prior.start, run.end - run.start);
          for (let unit = 0; unit < count; unit++) { removed.add(--prior.end); removed.add(run.start++); }
          stack.splice(cursor + (prior.start === prior.end ? 0 : 1));
        }
      }
      if (open && run.start < run.end) stack.push(run);
      index = end - 1;
    }
  }
  return removed;
}

// NFC can merge several source code points (or decoded entities) into one.
// Map each changed grapheme to its complete original range, never an offset in
// the normalized string. Ordinary ASCII takes the allocation-free fast path.
let graphemes;
function canonicalText(text, offsets, ends, mapped) {
  const normalized = text.normalize("NFC");
  if (normalized === text) return { text, offsets, ends };
  if (!mapped) return { text: normalized, offsets, ends };
  graphemes ??= new Intl.Segmenter("und", { granularity: "grapheme" });
  const starts = [], finishes = [];
  for (const { segment, index } of graphemes.segment(text)) {
    const value = segment.normalize("NFC");
    for (let unit = 0; unit < value.length; unit++) {
      starts.push(offsets[index + (value === segment ? unit : 0)]);
      finishes.push(ends[index + (value === segment ? unit : segment.length - 1)]);
    }
  }
  return { text: normalized, offsets: starts, ends: finishes };
}

// YAML discards decimal trailing zeros. Compare comma-separated readings in
// that same form, while mapping each shortened number to its complete source.
// Separators and units stay intact; an isolated number is not a readings row.
// A row may hold a status word, as in "0.40, failed, 0.60".
const readingValue = String.raw`[+-]?[0-9]+(?:\.[0-9]+)?(?:\s*(?:%|[a-zµμ]+))?`, readingItem = String.raw`(?:${readingValue}|\p{L}+)`;
const readingRow = new RegExp(String.raw`(?<![\p{L}\p{N}_.+\-])${readingItem}(?:,\s*${readingItem})+(?![\p{L}\p{N}_+\-]|\.[0-9])`, "gu");
function canonicalReadingText(text, offsets, ends, mapped) {
  if (!text.includes(",") || !/\.[0-9]*0(?:\D|$)/u.test(text)) return { text, offsets, ends };
  const chunks = [], starts = [], finishes = [], removed = [];
  let cursor = 0;
  const copy = end => {
    chunks.push(text.slice(cursor, end));
    if (mapped) for (let i = cursor; i < end; i++) { starts.push(offsets[i]); finishes.push(ends[i]); }
    cursor = end;
  };
  for (const row of text.matchAll(readingRow)) {
    for (const number of row[0].matchAll(/[0-9]+\.[0-9]+/gu)) {
      const clean = number[0].replace(/0+$/u, "").replace(/\.$/u, "");
      if (clean === number[0]) continue;
      const start = row.index + number.index, end = start + number[0].length;
      copy(start + clean.length);
      removed.push([start + clean.length, end]);
      if (mapped) finishes[finishes.length - 1] = ends[end - 1];
      cursor = end;
    }
  }
  if (!cursor) return { text, offsets, ends };
  copy(text.length);
  return { text: chunks.join(""), offsets: mapped ? starts : offsets, ends: mapped ? finishes : ends,
    mapIndex: index => index - removed.reduce((count, [start, end]) => count + Math.max(0, Math.min(index, end) - start), 0) };
}

// A link title: the quoted or parenthesized text after the destination.
function linkTitleRange(source, open, close) {
  const title = source.slice(open, close).match(/\s(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))\s*$/u);
  if (!title) return;
  const start = open + title.index + title[0].search(/\S/u) + 1;
  return [start, open + title.index + title[0].trimEnd().length - 1];
}

// The legacy names (WHATWG / html.entities.html5), which may omit ";": the
// text names, and these symbols.
const legacySymbols = { COPY: "\u00a9", copy: "\u00a9", REG: "\u00ae", reg: "\u00ae", GT: ">", LT: "<", acute: "\u00b4", brvbar: "\u00a6", cedil: "\u00b8", cent: "\u00a2",
  curren: "\u00a4", deg: "\u00b0", divide: "\u00f7", frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", macr: "\u00af", not: "\u00ac", plusmn: "\u00b1", pound: "\u00a3",
  sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3", times: "\u00d7", uml: "\u00a8", yen: "\u00a5" };
const legacyEntity = /^&(Aacute|Agrave|Atilde|Ccedil|Eacute|Egrave|Iacute|Igrave|Ntilde|Oacute|Ograve|Oslash|Otilde|Uacute|Ugrave|Yacute|aacute|agrave|atilde|brvbar|ccedil|curren|divide|eacute|egrave|frac12|frac14|frac34|iacute|igrave|iquest|middot|ntilde|oacute|ograve|oslash|otilde|plusmn|uacute|ugrave|yacute|AElig|Acirc|Aring|Ecirc|Icirc|Ocirc|THORN|Ucirc|acirc|acute|aelig|aring|cedil|ecirc|icirc|iexcl|laquo|micro|ocirc|pound|raquo|szlig|thorn|times|ucirc|Auml|COPY|Euml|Iuml|Ouml|QUOT|Uuml|auml|cent|copy|euml|iuml|macr|nbsp|ordf|ordm|ouml|para|quot|sect|sup1|sup2|sup3|uuml|yuml|AMP|ETH|REG|amp|deg|eth|not|reg|shy|uml|yen|GT|LT|gt|lt)/u;

// The symbol names that start with a legacy name. Any other name that does,
// as in "&nbspline;", is unknown, and a browser reads its legacy prefix.
const symbolWithLegacyPrefix = /^(?:copysr|divideontimes|gt(?:cc|cir|dot|quest|r(?:approx|arr|dot|eqq?less|less|sim))|lt(?:cc|cir|dot|hree|imes|larr|quest|ri[ef]?)|notin(?:E|dot|v[abc])?|notni(?:v[abc])?|parallel|times(?:bar|[bd]))$/u;

// WHATWG numeric-reference end state: C1 references use Windows-1252's
// printable characters; the five unmapped controls keep their code points.
const numericC1 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

// Numeric references may omit ";". Named references may do so only for legacy
// names, and never before an alphanumeric or "=" inside an HTML attribute. A
// listed symbol ends a word as "\ufffd" does; any other name outside the
// tables stays literal, as an unknown name does in a browser.
function entityAt(source, index, end, attribute = false) {
  const rest = source.slice(index, end);
  const numeric = rest.match(/^&#(x[0-9a-f]+|\d+);?/iu);
  if (numeric) {
    const hex = /^x/iu.test(numeric[1]);
    const point = Number.parseInt(numeric[1].slice(hex ? 1 : 0), hex ? 16 : 10);
    const value = point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? numericC1[point - 0x80] ?? String.fromCodePoint(point) : "\ufffd";
    return { value, length: numeric[0].length };
  }
  const named = rest.match(/^&([a-z][a-z0-9]*);/iu);
  if (named) {
    const name = named[1], length = named[0].length;
    const text = htmlTextEntity(name);
    if (text !== undefined) return { value: text, length };
    if (Object.hasOwn(legacySymbols, name)) return { value: legacySymbols[name], length };
    if (symbolWithLegacyPrefix.test(name)) return { value: "\ufffd", length };
  }
  const legacy = rest.match(legacyEntity);
  if (!legacy || (attribute && /[=A-Za-z0-9]/u.test(rest[legacy[0].length] ?? ""))) return;
  return { value: htmlTextEntity(legacy[1]) ?? legacySymbols[legacy[1]], length: legacy[0].length };
}

function inlineText(source, from, to, references, pairs, mapped, delimiterMask, htmlComments = false) {
  // Labels are rendered-text ranges of link labels, with their destinations.
  // Asides are text read apart from the sentence: link titles, HTML alt and
  // title values, embed captions and inline footnotes. They render after the
  // line's text, so the sentence around them still reads as one. An aside
  // with a destination (a link title, or alt text beside its src) is a label
  // of that destination too, like a Markdown image caption. A link title or
  // image alt keeps its source text, so a sentence is not tied.
  const chars = [], offsets = [], ends = [], links = [], labels = [], anchors = [], asides = [], deferred = [];
  const emphasis = delimiterMask ?? emphasisDelimiters(source, from, to, references, pairs);
  const emit = (value, start, end) => {
    for (const char of value.toLowerCase()) {
      if (/\p{Cf}/u.test(char)) continue;
      if (/\s/u.test(char)) {
        if (!chars.length || chars.at(-1) === " ") {
          if (chars.length && mapped) ends[ends.length - 1] = end;
          continue;
        }
        chars.push(" ");
      } else chars.push(char);
      if (mapped) for (let unit = 0; unit < (chars.at(-1)?.length ?? 1); unit++) { offsets.push(start); ends.push(end); }
    }
  };
  const literal = (start, end, tablePipe = false, html = false) => {
    for (let index = start; index < end; index++) {
      if (tablePipe && source[index] === "\\" && source[index + 1] === "|") index++;
      // An HTML attribute value decodes its character references.
      const entity = html && source[index] === "&" ? entityAt(source, index, end, true) : undefined;
      if (entity) { emit(entity.value, index, index + entity.length); index += entity.length - 1; continue; }
      const char = String.fromCodePoint(source.codePointAt(index));
      emit(char, index, index + char.length); index += char.length - 1;
    }
  };
  // Heading links render literal components joined by " > ". Map each
  // displayed separator to its hashes, leaving the heading's offsets exact.
  const wikiLiteral = (start, end) => {
    let cursor = start;
    for (let at = start; at < end; at++) {
      if (source[at] !== "#") continue;
      literal(cursor, at);
      const from = at;
      while (at + 1 < end && source[at + 1] === "#") at++;
      emit(" > ", from, at + 1); cursor = at + 1;
    }
    literal(cursor, end);
  };
  // Explicit work stack avoids a call-stack limit for nested link labels.
  const work = [[from, to]];
  for (;;) {
    if (!work.length) {
      if (!deferred.length) break;
      const [start, end, attribute, destination, image, untied, html, wiki] = deferred.shift(), aside = { start: chars.length, end: chars.length };
      if (destination) labels.push(Object.assign(aside, { destination, image: !!image }, untied ? { source: source.slice(start, end) } : {}));
      else asides.push(aside);
      emit(" ", start, start);
      aside.start = chars.length;
      if (attribute) { if (wiki) wikiLiteral(start, end); else literal(start, end, false, html); aside.end = chars.length; continue; }
      work.push([start, end, aside]);
    }
    let [index, limit, label] = work.pop();
    while (index < limit) {
      const rest = source.slice(index, limit), char = source[index];
      // An unescaped backslash before a newline is a hard break, including
      // inside a link label projected over the complete paragraph.
      if (char === "\\" && /[\r\n]/u.test(source[index + 1] ?? "")) { index++; continue; }
      if (char === "\\" && escape.test(source[index + 1] ?? "")) {
        emit(source[index + 1], index, index + 2); index += 2; continue;
      }
      if (char === "`") {
        const run = rest.match(/^`+/u)[0];
        const close = codeEnd(source, index, run);
        if (close >= 0 && close < limit) { literal(index + run.length, close, true); index = close + run.length; continue; }
      }
      // An inline footnote ^[…] is an aside.
      if (char === "^" && source[index + 1] === "[" && (pairs.get(index + 1) ?? limit) < limit) {
        const close = pairs.get(index + 1);
        deferred.push([index + 2, close]); index = close + 1; continue;
      }
      const link = renderedLinkAt(source, index, limit, references, pairs);
      if (link) {
        if (!link.footnote) links.push([index, link.end, link.image]);
        if (link.labelStart !== undefined) {
          const inner = { start: chars.length, end: chars.length, destination: link.destination, image: link.image };
          labels.push(inner);
          if (link.wikiHeading) { wikiLiteral(link.labelStart, link.labelEnd); inner.end = chars.length; index = link.end; continue; }
          work.push([link.end, limit, label]);
          const title = source[link.labelEnd + 1] === "(" ? linkTitleRange(source, link.labelEnd + 2, link.end - 1) : undefined;
          if (title) deferred.push([...title, false, link.destination, link.image, true]);
          work.push([link.labelStart, link.labelEnd, inner]); break;
        }
        if (link.captionStart !== undefined) deferred.push([link.captionStart, link.captionEnd, true, link.destination, true, false, false, link.wikiHeading]);
        index = link.end; continue;
      }
      if (char === "<") {
        // Mermaid joins visible label text around HTML comments. Their source
        // still ships, so keep each comment as separate evidence.
        if (htmlComments && rest.startsWith("<!--")) {
          const close = source.indexOf("-->", index + 4);
          if (close >= 0 && close + 3 <= limit) { deferred.push([index + 4, close]); index = close + 3; continue; }
        }
        const auto = rest.match(/^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\x00-\x20<>]*|[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/u);
        if (auto) { literal(index + 1, index + auto[0].length - 1); index += auto[0].length; continue; }
        // Declarations, processing instructions and CDATA retain their raw
        // evidence; skipping them here could publish a copied private value.
        const tag = rest.match(inlineTag);
        const href = tag?.[0].match(/^<a\s(?:[^<>"']|"[^"]*"|'[^']*')*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/iu);
        if (href) {
          const label = { start: chars.length, end: chars.length, destination: linkDestination(href[1] ?? href[2] ?? href[3]) };
          labels.push(label); anchors.push({ label, start: index });
        } else if (tag && /^<\/a\s*>/iu.test(tag[0]) && anchors.length) {
          const anchor = anchors.pop(); anchor.label.end = chars.length;
          links.push([anchor.start, index + tag[0].length, false]);
        }
        // HTML alt and title values are text a reader can see.
        const src = tag?.[0].match(/^<img\s(?:[^<>"']|"[^"]*"|'[^']*')*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/iu);
        const target = href ? linkDestination(href[1] ?? href[2] ?? href[3]) : src ? linkDestination(src[1] ?? src[2] ?? src[3]) : undefined;
        for (const attribute of tag?.[0].matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/gu) ?? []) {
          if (!/^(?:alt|title)$/iu.test(attribute[1])) continue;
          const value = attribute[2] ?? attribute[3] ?? attribute[4];
          if (value === undefined) continue;
          const start = index + attribute.index + attribute[0].length - value.length - (attribute[4] === undefined ? 1 : 0);
          if (/[\p{L}\p{N}]/u.test(value)) deferred.push([start, start + value.length, true, target || undefined, !!src, !!src, true]);
        }
        if (tag) { if (/^<\/?(?:address|article|aside|blockquote|br|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)\b/iu.test(tag[0])) emit(" ", index, index + tag[0].length); index += tag[0].length; continue; }
      }
      if (char === "&") {
        const entity = entityAt(source, index, limit);
        if (entity) { emit(entity.value, index, index + entity.length); index += entity.length; continue; }
      }
      // Only paired, flanking emphasis delimiters are formatting.
      if (emphasis.has(index)) { index++; continue; }
      if (rest.startsWith("~~") || rest.startsWith("==")) { index += 2; continue; }
      const point = String.fromCodePoint(source.codePointAt(index));
      emit(point, index, index + point.length); index += point.length;
    }
    if (label) label.end = chars.length;
  }
  if (chars.at(-1) === " ") { chars.pop(); if (mapped) { offsets.pop(); ends.pop(); } }
  // Record the role structurally using the same link parser as projection.
  // Outer links own nested labels; reference destinations never become prose.
  let cursor = from, referenceOnly = links.length > 0, imageOnly = true;
  for (const [start, end, image] of links.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (start < cursor) continue;
    if (source.slice(cursor, start).trim()) referenceOnly = false;
    imageOnly &&= image;
    cursor = end;
  }
  if (source.slice(cursor, to).trim()) referenceOnly = false;
  const text = chars.join(""), readings = canonicalReadingText(text, offsets, ends, mapped);
  const canonical = canonicalText(readings.text, readings.offsets, readings.ends, mapped);
  // Composition can move rendered offsets; such labels are never reference text.
  const renderedIndex = index => readings.mapIndex?.(index) ?? index;
  const ranges = canonical.text === readings.text ? labels.filter(item => item.destination && item.end > item.start)
    .map(item => ({ ...item, start: renderedIndex(item.start), end: renderedIndex(Math.min(item.end, text.length)) })) : [];
  // Asides are evidence on their own; composition re-renders them whole.
  const asideRanges = (canonical.text === readings.text ? asides : []).filter(item => item.end > item.start)
    .map(({ start, end }) => ({ start: renderedIndex(start), end: renderedIndex(Math.min(end, text.length)) }));
  return { ...canonical, referenceOnly, imageOnly, labels: ranges, asides: asideRanges };
}

/** Pipes split cells only when unescaped and outside code spans. */
export function markdownTableCells(line) {
  const cells = []; let start = 0, code = "";
  for (let index = 0; index < line.length; index++) {
    if (line[index] === "\\") { index++; continue; }
    if (!code && line.startsWith("[[", index)) {
      const close = line.indexOf("]]", index + 2);
      if (close >= 0) { index = close + 1; continue; }
    }
    if (line[index] === "`") {
      const run = line.slice(index).match(/^`+/u)[0];
      if (!code) code = run; else if (run === code) code = "";
      index += run.length - 1; continue;
    }
    if (line[index] === "|" && !code) { cells.push([start, index]); start = index + 1; }
  }
  if (!cells.length) return [];
  cells.push([start, line.length]);
  return cells.filter(([a, b]) => line.slice(a, b).trim());
}

// An HTML tag may wrap its attributes, or a closing tag its ">", over lines
// (not over a blank line). In a quote or callout, a line's leading ">" markers
// up to the tag's own depth are the quote's. A browser reads it as one tag, so
// its line breaks and those markers become spaces of the same length and the
// line projection sees the whole tag.
// CommonMark's attribute grammar is shared by inline and wrapped tags. In
// particular, punctuation or a digit-led attribute makes the whole angle
// expression visible text; a closing tag cannot have attributes.
const htmlTagSource = space => String.raw`<(?:[a-zA-Z][a-zA-Z0-9-]*(?:${space}+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:${space}*=${space}*(?:"[^"]*"|'[^']*'|[^\x00-\x20"'=<>\x60]+))?)*${space}*\/?|\/[a-zA-Z][a-zA-Z0-9-]*${space}*)>`;
const inlineTag = new RegExp(`^${htmlTagSource(String.raw`\s`)}`, "u");
const wrappedTags = [];
function wrappedTagAt(depth) {
  const gap = String.raw`(?:\r\n?|\n)(?:[ \t]*>){0,${depth}}`, space = String.raw`(?:[^\S\r\n]|${gap})`;
  return wrappedTags[depth] ??= {
    tag: new RegExp(htmlTagSource(space), "uy"),
    gap: new RegExp(gap, "gu"),
  };
}
function joinWrappedTags(source, onTag = undefined) {
  if (!/<\/?[a-z][^>]*[\r\n]/iu.test(source)) return source;
  // A quote may open inside a list item, as in "- > note" or "1. > note".
  const chunks = [], breaks = /\r\n?|\n/gu, quote = /(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*/uy;
  const depthAt = start => { quote.lastIndex = start; const prefix = quote.exec(source)[0]; return [prefix.split(">").length - 1, start + prefix.length]; };
  // `lazy` is the depth of the quote whose paragraph the line above continues.
  let cursor = 0, lineStart = 0, lazy = 0, next = breaks.exec(source);
  for (const open of source.matchAll(/<\/?[a-z]/giu)) {
    if (open.index < cursor) continue;
    for (; next && next.index < open.index; next = breaks.exec(source)) {
      const [above, text] = depthAt(lineStart);
      lazy = !source.slice(text, next.index).trim() ? 0 : above || lazy;
      lineStart = next.index + next[0].length;
    }
    let [depth] = depthAt(lineStart);
    // A line without ">" under a quote's text is a lazy line of that quote.
    if (!depth) depth = lazy;
    const pattern = wrappedTagAt(depth);
    pattern.tag.lastIndex = open.index;
    const tag = pattern.tag.exec(source)?.[0];
    if (!tag || !/[\r\n]/u.test(tag) || /\n[ \t>]*\r?\n/u.test(tag)) continue;
    onTag?.(open.index, open.index + tag.length);
    chunks.push(source.slice(cursor, open.index), tag.slice(0, -1).replace(pattern.gap, gap => " ".repeat(gap.length)), ">");
    cursor = open.index + tag.length;
  }
  return cursor ? chunks.join("") + source.slice(cursor) : source;
}

// `#` opens a comment in code, except where it is a directive, an attribute, a
// selector or a tag, as in C's `#include`, Rust's `#[derive]`, CSS's `#id` or
// a Dataview query's `FROM #project`.
const hashCode = new Set(["c", "h", "cpp", "c++", "cc", "cxx", "hpp", "hxx", "hh", "objc", "objective-c", "cs", "csharp", "c#", "cuda", "glsl", "rust", "rs", "swift", "css", "scss", "sass", "less", "dataview", "dataviewjs", "query", "tasks"]);
// In SQL, Lua, Haskell and their kin `--` opens a comment straight after
// code too. A shell has no `--` comment, so a flag such as `--threads` stays
// code.
const dashCode = new Set(["sql", "mysql", "psql", "pgsql", "plsql", "plpgsql", "postgres", "postgresql", "sqlite", "tsql", "mssql", "hive", "mariadb", "spark", "sparksql", "bigquery", "t-sql", "oracle", "snowflake", "lua", "haskell", "hs", "elm", "ada", "vhdl", "purescript", "idris", "agda", "applescript"]);
// `#` opens a comment straight after code in Python, R and their kin, as in
// `x=1#note`; `//` (not in `https://`) and `/*` do in C, JavaScript
// and theirs. String masking keeps quoted globs such as "src/*.ts" code; `%`
// does in MATLAB and TeX. A shell's only comment is a `#` that starts a word,
// so `ls /*` and `x=1#2` stay code.
const hashAnywhere = new Set(["python", "py", "python3", "ipython", "r", "rscript", "ruby", "rb", "perl", "pl", "julia", "jl", "nim", "elixir", "crystal", "coffeescript", "coffee", "make", "makefile", "cmake", "toml", "snakemake", "smk"]);
const slashAnywhere = new Set(["c", "h", "cpp", "c++", "cc", "cxx", "hpp", "hxx", "hh", "objc", "objective-c", "cs", "csharp", "c#", "cuda", "glsl", "rust", "rs", "swift", "js", "javascript", "jsx", "mjs", "cjs", "ts", "typescript", "tsx", "java", "kotlin", "kt", "scala", "go", "golang", "dart", "groovy", "nextflow", "nf", "php", "jsonc", "json5", "dataviewjs"]);
const percentAnywhere = new Set(["matlab", "octave", "tex", "latex", "erlang", "prolog"]);
const shellCode = new Set(["sh", "bash", "zsh", "shell", "console", "shellsession", "fish", "ksh", "powershell", "ps1", "pwsh", "dockerfile"]);
// Julia's `#= =#` and PowerShell's `<# #>` are block comments; Fortran's `!`
// opens one anywhere. A batch file's `REM` and `::` open a line's comment, as
// Visual Basic's `'` and `REM` do, and Stata's and SAS's `*`. Julia, Rust,
// Swift, Scala and Kotlin nest block comments. A docstring reads as a comment.
const blockHash = { julia: "#=", jl: "#=", powershell: "<#", ps1: "<#", pwsh: "<#" };
const fortranCode = new Set(["fortran", "f90", "f95", "f03", "f08"]);
const batchCode = new Set(["bat", "batch", "cmd", "dos", "dosbatch", "winbatch"]);
const basicCode = new Set(["vb", "vbnet", "vb.net", "vba", "vbscript", "vbs", "basic", "qbasic", "freebasic"]);
const starCode = new Set(["stata", "sas"]);
const nestedComments = new Set(["julia", "jl", "rust", "rs", "swift", "scala", "kotlin", "kt", "tsql", "mssql", "sql", "psql", "pgsql", "plpgsql", "postgres", "postgresql"]);
const docstrings = { python: `"""|'''`, py: `"""|'''`, python3: `"""|'''`, ipython: `"""|'''`, elixir: '"""', julia: '"""', jl: '"""' };
// Perl's POD runs from a POD command word to `=cut`; Ruby's from
// `=begin` to `=end`.
const pod = [/^\s*=(?:pod|head[1-4]|over|item|begin|for|encoding|cut)(?=\s|$)/u, /^\s*=cut(?=\s|$)/u], rubyBlock = [/^\s*=begin(?=\s|$)/u, /^\s*=end(?=\s|$)/u];
const lineBlocks = { perl: pod, pl: pod, ruby: rubyBlock, rb: rubyBlock, octave: [/^\s*#\{\s*$/u, /^\s*#\}\s*$/u] };
// Quarto's `{python}`, Pandoc's `{.python}` and `{r, echo=FALSE}` name the
// language in braces.
export const markdownFenceLanguage = (fenceLang) => {
  if (!fenceLang.startsWith("{")) return fenceLang.split(/\s/u)[0];
  // Quoted attribute values are single tokens, so `.ruby` inside a title
  // cannot steal the language from the first actual class.
  const attributes = fenceLang.slice(1, fenceLang.lastIndexOf("}") < 0 ? undefined : fenceLang.lastIndexOf("}"));
  const tokens = attributes.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/gu) ?? [];
  return tokens.find(token => token.startsWith("."))?.slice(1) ?? tokens[0]?.split(",")[0] ?? "";
};
// A comment opens a line, or follows code after a space or ";"; a mark in
// `anywhere` follows code directly. MATLAB's `%{` opens a block only alone on
// its line. `--` opens a line unless it starts `---`, and after code needs a
// space after it.
const commentOpeners = (hash, dash, anywhere = "") => [
  new RegExp(String.raw`^\s*(%\{(?=\s*$)|\/\*+|<!--|\/\/+!?|${hash}${dash ?? "--(?!-)"}|;+|%+)`, "u"),
  new RegExp(String.raw`((?<=[\s;])(?:\/\*+|<!--|\/\/+!?|${hash}${dash ?? String.raw`--(?=\s)`}|%(?=\s))${anywhere && `|${anywhere}`})`, "u"),
];
const rareBlockOpeners = {
  mathematica: String.raw`\(\*`, wolfram: String.raw`\(\*`, wl: String.raw`\(\*`,
  ocaml: String.raw`\(\*`, fsharp: String.raw`\(\*`, fs: String.raw`\(\*`, "f#": String.raw`\(\*`, coq: String.raw`\(\*`,
  pascal: String.raw`\(\*|\{`, delphi: String.raw`\(\*|\{`,
  lisp: String.raw`#\|`, commonlisp: String.raw`#\|`, "common-lisp": String.raw`#\|`, scheme: String.raw`#\|`, racket: String.raw`#\|`,
  nim: String.raw`#\[`, d: String.raw`/\+`, dlang: String.raw`/\+`,
};
const rareNestedBlocks = { mathematica: "(*", wolfram: "(*", wl: "(*", ocaml: "(*", fsharp: "(*", fs: "(*", "f#": "(*", coq: "(*",
  lisp: "#|", commonlisp: "#|", "common-lisp": "#|", scheme: "#|", racket: "#|", nim: "#[", d: "/+", dlang: "/+" };
const cssCode = new Set(["css", "scss", "sass", "less"]);
const templateCode = new Set(["js", "javascript", "jsx", "mjs", "cjs", "ts", "typescript", "tsx", "go", "golang"]);
const vimCode = new Set(["vim", "vimscript"]);
const cppCode = new Set(["cpp", "c++", "cc", "cxx", "hpp", "hxx", "hh"]);
const regexCode = new Set([...templateCode].filter(lang => lang !== "go" && lang !== "golang"));
// In these languages an apostrophe can be a type variable, a quoted symbol,
// a derivative or a numeric suffix. Only a complete character literal masks it.
const apostropheCode = new Set([...cppCode, "rust", "rs", "mathematica", "wolfram", "wl", "ocaml", "fsharp", "fs", "f#", "coq", "lisp", "commonlisp", "common-lisp", "scheme", "racket", "nim"]);
const openersByLanguage = new Map();
function commentOpenersOf(fenceLang) {
  const lang = markdownFenceLanguage(fenceLang);
  let openers = openersByLanguage.get(lang);
  if (!openers) {
    const block = blockHash[lang] ? `${blockHash[lang]}|` : "";
    const special = rareBlockOpeners[lang];
    const anywhere = [special, docstrings[lang], dashCode.has(lang) && "--",
      (multilineQuotes.has(lang) || slashAnywhere.has(lang) || cssCode.has(lang)) && String.raw`\/\*+`,
      hashAnywhere.has(lang) && String.raw`${block}#+'?`, slashAnywhere.has(lang) && String.raw`(?<![:/])\/\/+!?`,
      (lang === "matlab" || lang === "octave") && String.raw`\.\.\.`,
      percentAnywhere.has(lang) && String.raw`(?<!\\)%+`].filter(Boolean).join("|");
    openers = vimCode.has(lang) ? [/^\s*(")/u, /(?<=\s)(")/u]
      : fortranCode.has(lang) ? [/^\s*(!+)/u, /(!+)/u]
      : lang === "lua" ? [/^\s*(--\[=*\[|--)/u, /(--\[=*\[|--)/u]
      : batchCode.has(lang) ? [/^\s*@?(rem(?=\s|$)|::)/iu, /(?!)/u]
      : basicCode.has(lang) ? [/^\s*('|rem(?=\s|$))/iu, /(')/u]
      : starCode.has(lang) ? [new RegExp(String.raw`^\s*(${lang === "sas" ? String.raw`%\*|` : ""}\/\*+|\/\/+|\*+)`, "u"), new RegExp(String.raw`(${lang === "sas" ? String.raw`%\*|\/\*+|(?<=;[ \t]*)\*+|` : ""}(?<=[\s;])(?:\/\*+|\/\/+))`, "u")]
      : shellCode.has(lang) ? [new RegExp(`^\\s*(${block}#+)`, "u"), new RegExp(`((?<=[\\s;|&(])(?:${block}#+))`, "u")]
      : commentOpeners((special ? `${special}|` : "") + (hashCode.has(lang) ? "" : String.raw`${block}#+'?|`), dashCode.has(lang) ? "--" : undefined, anywhere);
    openersByLanguage.set(lang, openers);
  }
  return openers;
}
const commentCloser = { "(*": "*)", "{": "}", "#|": "|#", "#[": "]#", "/+": "+/", "/*": "*/", "<!": "-->", "%{": "%}", "#=": "=#", "<#": "#>", '""': '"""', "''": "'''" };

// Lua long strings share bracket levels with long comments. Mask strings
// across lines, but stop at a real comment so brackets inside that comment
// cannot open a string. Retain source offsets for the comment reader.
function luaCodeOutsideStrings(line, fence) {
  let code = "", at = 0;
  while (at < line.length) {
    if (fence.luaStringClose) {
      const close = line.indexOf(fence.luaStringClose, at);
      const end = close < 0 ? line.length : close + fence.luaStringClose.length;
      code += " ".repeat(end - at); at = end;
      if (close < 0) break;
      fence.luaStringClose = undefined;
      continue;
    }
    const token = /--|\[(=*)\[|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/u.exec(line.slice(at));
    if (!token) { code += line.slice(at); break; }
    code += line.slice(at, at + token.index); at += token.index;
    if (token[0] === "--") { code += line.slice(at); break; }
    code += " ".repeat(token[0].length); at += token[0].length;
    if (token[1] !== undefined) fence.luaStringClose = `]${token[1]}]`;
  }
  return code;
}

const backtickIdentifiers = new Set(["sql", "mysql", "mariadb", "sqlite", "hive", "spark", "sparksql", "bigquery"]);
const bracketIdentifiers = new Set(["tsql", "t-sql", "mssql", "sqlite"]);
const multilineQuotes = new Set([...backtickIdentifiers, "psql", "pgsql", "plsql", "plpgsql", "postgres", "postgresql", "tsql", "mssql", "t-sql", "oracle", "snowflake", "sas"]);
// These dialects escape a quote by doubling it, never with a backslash.
const doubledQuotesOnly = new Set(["tsql", "mssql", "t-sql", "sas", "plsql", "oracle", "sqlite"]);
const dollarQuotes = new Set(["sql", "psql", "pgsql", "plpgsql", "postgres", "postgresql"]);
const oracleQuotes = new Set(["sql", "oracle", "plsql"]);
function maskCodeStrings(line, quote, { backslash, backticks, brackets = false, apostrophes = true, multiline = true, regex = false, dollar = false, oracle = false }) {
  const chunks = [];
  let cursor = 0;
  for (let at = 0; at < line.length;) {
    // Alternate SQL literals contain ordinary apostrophes and comment marks.
    // Read the exact closer before the ordinary quote scanner, and retain it
    // across physical lines. Dollar tags are case-sensitive identifiers.
    const boundary = !/[\p{L}\p{N}_$]/u.test(line[at - 1] ?? "");
    const alternate = !quote && boundary && (dollar && /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(line.slice(at))
      || oracle && /^(?:n?q)'([^\s])/iu.exec(line.slice(at)));
    if (alternate) {
      const delimiter = alternate[1];
      quote = { close: delimiter ? `${({ "[": "]", "{": "}", "(": ")", "<": ">" })[delimiter] ?? delimiter}'` : alternate[0] };
    }
    if (quote && typeof quote === "object") {
      const close = line.indexOf(quote.close, at + (alternate ? alternate[0].length : 0));
      const end = close < 0 ? line.length : close + quote.close.length;
      chunks.push(line.slice(cursor, at), "\0".repeat(end - at));
      at = cursor = end;
      if (close >= 0) quote = undefined;
      continue;
    }
    // JavaScript regex literals can contain quote and comment characters.
    // Read them only where an expression can begin, never as division or as
    // an actual comment. Character classes may themselves contain slashes.
    if (!quote && regex && line[at] === "/") {
      const prefix = line.slice(0, at).trimEnd();
      const expression = !prefix || /[=(:,\[!&|?{};]$/u.test(prefix) || /\b(?:return|throw|case|yield|await)\s*$/u.test(prefix);
      const literal = expression && /^\/(?![/*])(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\[\\\r\n])+\/[dgimsuvy]*(?![\w/*])/u.exec(line.slice(at));
      if (literal) {
        chunks.push(line.slice(cursor, at), "\0".repeat(literal[0].length));
        at += literal[0].length; cursor = at; continue;
      }
    }
    // Quoted identifiers share the scanner with literals: an apostrophe in
    // `O'Brien` is identifier text, including when that identifier wraps.
    if (!quote && !(apostrophes && line[at] === "'") && line[at] !== '"' && !(backticks && line[at] === "`") && !(brackets && line[at] === "[")) { at++; continue; }
    const start = at;
    if (!quote) { quote = line[at] === "[" ? "]" : line[at]; at++; }
    for (; at < line.length; at++) {
      if (backslash && quote !== "]" && line[at] === "\\") { at++; continue; }
      if (line[at] !== quote) continue;
      if (line[at + 1] === quote) { at++; continue; }
      at++; quote = undefined; break;
    }
    at = Math.min(at, line.length);
    // Ordinary C/JS quotes cannot continue over an unescaped line ending.
    // In particular an unmatched apostrophe in code is not a carried string.
    if (quote && !multiline && quote !== "`" && !/\\$/u.test(line)) { quote = undefined; continue; }
    // Keep a non-whitespace placeholder: a literal before `;` must not make
    // that semicolon look like a line-leading comment marker.
    chunks.push(line.slice(cursor, start), "\0".repeat(at - start)); cursor = at;
  }
  return { code: chunks.length ? chunks.join("") + line.slice(cursor) : line, quote };
}

/** The ranges of a line of code's comment text, by its fence's language. A
 * block comment runs over lines until it closes, a continuation line's
 * leading `*` is not text, and code after a closed comment may open another.
 */
function codeCommentRanges(line, fence) {
  const lang = markdownFenceLanguage(fence.lang), block = lineBlocks[lang];
  if (block && fence.pod) {
    const nested = lang === "octave" && block[0].test(line);
    if (nested) fence.pod++;
    else if (block[1].test(line)) fence.pod--;
    return fence.pod && !nested ? [[0, line.length]] : undefined;
  }
  const open = block && !block[1].test(line) && line.match(block[0]);
  if (open) { fence.pod = 1; return [[open[0].length, line.length]]; }
  const ranges = [], [lead, tail] = commentOpenersOf(fence.lang);
  for (let at = 0; at < line.length;) {
    const rest = line.slice(at);
    let from, close = fence.close, opened = at;
    if (close) from = at + rest.match(/^\s*(?:\*+(?!\/))?/u)[0].length;
    else {
      // DELIMITER identifies a MySQL script in a generic SQL fence. Its later
      // procedure terminators are not PostgreSQL string openers either.
      if (lang === "sql" && !fence.quote && /^\s*delimiter[ \t]+\S+/iu.test(rest)) fence.mysqlDelimiter = true;
      // Ordinary quoted strings cannot open a docstring or a comment. Mask
      // them only while looking for openers; keep original text and offsets.
      const stringCode = multilineQuotes.has(lang) || slashAnywhere.has(lang) || cssCode.has(lang) || rareBlockOpeners[lang];
      const literals = cppCode.has(lang) ? rest.replace(/(?<![\p{L}\p{N}_])(?:u8|u|U|L)?'(?:\\[^\r\n]|[^'\\\r\n])*'/gu, token => "\0".repeat(token.length))
        : apostropheCode.has(lang) ? rest.replace(/'(?:\\[\s\S]|[^'\\])'/gu, token => "\0".repeat(token.length)) : rest;
      const strings = stringCode ? maskCodeStrings(literals, fence.quote, {
        backslash: !doubledQuotesOnly.has(lang), backticks: backtickIdentifiers.has(lang) || templateCode.has(lang),
        brackets: bracketIdentifiers.has(lang),
        apostrophes: !apostropheCode.has(lang), multiline: multilineQuotes.has(lang) || !!rareBlockOpeners[lang], regex: regexCode.has(lang),
        dollar: dollarQuotes.has(lang) && !fence.mysqlDelimiter, oracle: oracleQuotes.has(lang),
      }) : undefined;
      const code = strings ? strings.code : lang === "lua" ? luaCodeOutsideStrings(rest, fence)
        : lang === "matlab" || lang === "octave" ? rest.replace(/"(?:""|[^"\\]|\\[\s\S])*"|'(?:''|[^'])*'/gu, token => " ".repeat(token.length))
        : vimCode.has(lang) && /^\s*(?:let|const|echo\w*|execute|call|return|throw|if|elseif|while|for)\b/u.test(rest)
          ? rest.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*'/gu, token => " ".repeat(token.length))
        : basicCode.has(lang) ? rest.replace(/"(?:""|[^"])*"?/gu, token => " ".repeat(token.length))
        : docstrings[lang] ? rest.replace(/\\[\s\S]|"""|'''|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/gu,
        token => token === '"""' || token === "'''" ? token : " ".repeat(token.length))
        : rest;
      const open = lead.exec(code) ?? tail.exec(code);
      // Only carry a literal through code, not quotes read past a comment
      // opener. A following comment closes before its suffix is scanned again.
      fence.quote = open ? undefined : strings?.quote;
      if (!open) break;
      from = at + open.index + open[0].length;
      opened = from - open[1].length + Math.min(2, open[1].length);
      // SAS statement comments run to the semicolon, including across lines.
      close = lang === "sas" && /^(?:\*|%\*)/u.test(open[1]) ? ";" : commentCloser[open[1].slice(0, 2)];
      if (lang === "lua" && open[1].startsWith("--[")) close = `]${open[1].slice(3, -1)}]`;
      if (close === ";") opened = from;
      if (!close) { ranges.push([from, line.length]); break; }
    }
    // A nested opener needs its own closer first.
    const percentBlock = (lang === "matlab" || lang === "octave") && close === "%}";
    const inner = percentBlock ? (/^\s*%\{\s*$/u.test(line) ? "%{" : undefined)
      : (nestedComments.has(lang) && { "*/": "/*", "=#": "#=" }[close])
        || (commentCloser[rareNestedBlocks[lang]] === close && rareNestedBlocks[lang]);
    let end, depth = fence.close ? fence.depth ?? 0 : 0;
    for (let scan = opened; end === undefined;) {
      let shut = line.indexOf(close, scan);
      // MATLAB block markers count only alone on their line, even in a block.
      if (percentBlock && !/^\s*%\}\s*$/u.test(line)) shut = -1;
      if (close === '"""' || close === "'''") {
        // Raw strings too: an odd backslash run escapes the first quote.
        while (shut >= 0) {
          let back = shut;
          while (line[back - 1] === "\\") back--;
          if ((shut - back) % 2 === 0) break;
          shut = line.indexOf(close, shut + 1);
        }
      }
      const again = inner ? line.indexOf(inner, scan) : -1;
      if (again >= 0 && (shut < 0 || again < shut)) { depth++; scan = again + inner.length; }
      else if (shut >= 0 && depth) { depth--; scan = shut + close.length; }
      else end = shut;
    }
    fence.close = end < 0 ? close : undefined;
    fence.depth = depth;
    ranges.push([from, end < 0 ? line.length : Math.max(from, end)]);
    if (end < 0) break;
    at = end + close.length;
  }
  return ranges.length ? ranges : undefined;
}

// Markup that outgoing text renders in a comment: a tag, a reference, an
// escape, code, a link, a format character, or a run that may open emphasis
// (`_` only at the start of a word). `set_value` and `a < b` render as written.
const commentMarkup = /<[a-z/]|&[#a-z]|[\\`[\p{Cf}]|~~|==|\*+[^\s*]|(?:^|[\s\p{P}])_+[^\s_]/iu;

// Diagram fences render their labels, not their grammar. Keep ranges in source
// order so both private indexing and outgoing review see the same prose, and
// an outgoing match still maps to the original label. Comments retain the
// existing code-comment privacy treatment.
// DOT is read as a complete fence: quoted IDs can concatenate or continue on
// another physical line, and later declarations replace earlier node labels.
// Keep each decoded character's original range, including across '+' gaps.
function dotLabels(source, lines, mapped) {
  const base = lines[0]?.start ?? 0, chunks = [];
  let end = base;
  for (const row of lines) {
    chunks.push(source.slice(end, row.start).replace(/[^\r\n]/gu, "\0"), row.line);
    end = row.start + row.line.length;
  }
  const code = chunks.join(""), tokens = [], comments = [];
  const token = (a, b, quoted = false, html = false) => {
    const chars = [], offsets = [], ends = [];
    for (let at = a; at < b; at++) {
      if (code[at] === "\0") continue; // Markdown container prefixes are not DOT bytes.
      if (quoted && code[at] === "\\" && at + 1 < b) {
        // Read escaped backslashes as a pair, so the second one cannot
        // consume the closing quote or invent a line continuation.
        if (code[at + 1] === "\\") {
          chars.push("\\", "\\"); offsets.push(base + at, base + at + 1); ends.push(base + at + 1, base + at + 2); at++; continue;
        }
        if (code[at + 1] === "\n") { at++; continue; }
        if (code[at + 1] === "\r" && code[at + 2] === "\n") { at += 2; continue; }
        if (code[at + 1] === '"') {
          chars.push('"'); offsets.push(base + at); ends.push(base + at + 2); at++; continue;
        }
      }
      chars.push(code[at]); offsets.push(base + at); ends.push(base + at + 1);
    }
    return { value: chars.join(""), offsets, ends, start: base + a, end: base + b, quoted, html };
  };
  for (let at = 0; at < code.length;) {
    if (/[\s\0]/u.test(code[at])) { at++; continue; }
    if (code.startsWith("/*", at) || code.startsWith("//", at) || code[at] === "#") {
      const block = code.startsWith("/*", at), a = at + (code[at] === "#" ? 1 : 2);
      const close = code.indexOf(block ? "*/" : "\n", a), b = close < 0 ? code.length : close;
      comments.push({ start: base + a, end: base + b });
      at = b + (block ? 2 : 1); continue;
    }
    if (code[at] === '"') {
      const a = ++at;
      while (at < code.length) {
        if (code[at] === "\\") { at += code[at + 1] === "\r" && code[at + 2] === "\n" ? 3 : 2; continue; }
        if (code[at] === '"') break;
        at++;
      }
      const part = token(a, Math.min(at, code.length), true);
      if (tokens.at(-1)?.raw === "+" && tokens.at(-2)?.quoted) {
        tokens.pop(); const previous = tokens.at(-1);
        previous.value += part.value; previous.offsets.push(...part.offsets); previous.ends.push(...part.ends); previous.end = part.end;
      } else tokens.push(part);
      at++; continue;
    }
    if (code[at] === "<") {
      const a = ++at;
      let depth = 1, quote;
      for (; at < code.length; at++) {
        if (quote) { if (code[at] === quote) quote = undefined; continue; }
        if (depth > 1 && (code[at] === '"' || code[at] === "'")) { quote = code[at]; continue; }
        if (code[at] === "<") depth++;
        else if (code[at] === ">" && !--depth) break;
      }
      tokens.push(token(a, Math.min(at, code.length), false, true)); at++; continue;
    }
    const word = /^(?:[a-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*|-?(?:\d+(?:\.\d*)?|\.\d+))/iu.exec(code.slice(at));
    if (word) { tokens.push(token(at, at + word[0].length)); at += word[0].length; continue; }
    const raw = /^(?:->|--)/u.exec(code.slice(at))?.[0] ?? code[at];
    tokens.push({ raw }); at += raw.length;
  }
  const nodes = new Map(), edges = [], graphs = [], labels = [];
  const visible = new Set(["label", "xlabel", "headlabel", "taillabel"]);
  let cursor = 0;
  const is = raw => tokens[cursor]?.raw === raw;
  const keyword = word => tokens[cursor]?.value?.toLowerCase() === word && !tokens[cursor].quoted && !tokens[cursor].html;
  const attributes = () => {
    const values = {};
    while (is("[")) {
      cursor++;
      while (cursor < tokens.length && !is("]")) {
        const key = tokens[cursor++];
        if (is("=")) {
          cursor++; const value = tokens[cursor++];
          if (visible.has(key.value) && value?.value !== undefined) values[key.value] = value;
        }
      }
      if (is("]")) cursor++;
    }
    return values;
  };
  const root = { name: undefined, node: {}, edge: {}, attrs: {}, members: new Set() };
  graphs.push(root);
  const nodeList = scope => {
    const result = [];
    while (tokens[cursor]?.value !== undefined) {
      const id = tokens[cursor++], key = JSON.stringify([id.html, id.value]);
      let node = nodes.get(key);
      if (!node) { node = { id, scope, attrs: { ...scope.node }, occurrences: [] }; nodes.set(key, node); }
      node.occurrences.push(id); scope.members.add(node); result.push(node);
      while (is(":")) { cursor++; if (tokens[cursor]?.value !== undefined) cursor++; }
      if (!is(",")) break;
      cursor++;
    }
    return result;
  };
  const endpoint = scope => {
    if (keyword("subgraph") || is("{")) {
      if (keyword("subgraph")) cursor++;
      const name = tokens[cursor]?.value !== undefined ? tokens[cursor++] : undefined;
      const child = { name: name ?? scope.name, node: { ...scope.node }, edge: { ...scope.edge }, attrs: {}, members: new Set() };
      graphs.push(child);
      if (is("{")) { cursor++; statements(child); }
      for (const node of child.members) scope.members.add(node);
      return [...child.members];
    }
    return nodeList(scope);
  };
  const statements = scope => {
    while (cursor < tokens.length && !is("}")) {
      const before = cursor;
      if (keyword("strict")) cursor++;
      if ((keyword("graph") || keyword("digraph")) && tokens[cursor + 1]?.raw !== "[") {
        cursor++;
        if (tokens[cursor]?.value !== undefined) scope.name = tokens[cursor++];
        if (is("{")) { cursor++; statements(scope); }
      } else if ((keyword("node") || keyword("edge") || keyword("graph")) && tokens[cursor + 1]?.raw === "[") {
        const kind = tokens[cursor++].value.toLowerCase(), values = attributes();
        Object.assign(kind === "graph" ? scope.attrs : scope[kind], values);
      } else if (tokens[cursor]?.value !== undefined && tokens[cursor + 1]?.raw === "=") {
        const key = tokens[cursor++].value; cursor++;
        const value = tokens[cursor++];
        if (visible.has(key) && value?.value !== undefined) scope.attrs[key] = value;
      } else if (tokens[cursor]?.value !== undefined || is("{")) {
        let owners = endpoint(scope);
        const statementEdges = [];
        while (is("->") || is("--")) {
          const operator = tokens[cursor++].raw, heads = endpoint(scope);
          for (const tail of owners) for (const head of heads) {
            const edge = { tail, head, operator, scope, attrs: { ...scope.edge } };
            edges.push(edge); statementEdges.push(edge);
          }
          owners = heads;
        }
        const values = attributes();
        for (const owner of statementEdges.length ? statementEdges : owners) Object.assign(owner.attrs, values);
      }
      if (cursor === before) cursor++;
    }
    if (is("}")) cursor++;
  };
  statements(root);
  // Expansion bytes point to the escape which displays them. Removing that
  // escape hides the copy without changing graph identity or edge endpoints.
  const display = (label, context) => {
    const chars = [], starts = [], ends = [];
    for (let at = 0; at < label.value.length; at++) {
      let value = label.value[at], last = at;
      if (value === "\\" && at + 1 < label.value.length) {
        const escaped = label.value[++last];
        const substitutions = { N: context.id?.value, G: context.scope?.name?.value,
          T: context.tail?.id.value, H: context.head?.id.value,
          E: context.tail && `${context.tail.id.value}${context.operator}${context.head.id.value}` };
        value = /[nlr]/u.test(escaped) ? " " : substitutions[escaped] ?? escaped;
      }
      chars.push(value);
      for (let unit = 0; unit < value.length; unit++) { starts.push(label.offsets[at]); ends.push(label.ends[last]); }
      at = last;
    }
    const raw = chars.join(""), projected = inlineText(raw, 0, raw.length, new Map(), bracketPairs(raw), mapped);
    if (mapped) {
      projected.offsets = projected.offsets.map(at => starts[at]);
      projected.ends = projected.ends.map(at => ends[at - 1]);
    }
    labels.push({ start: label.start, end: label.end, projected });
  };
  for (const node of nodes.values()) {
    for (const occurrence of node.occurrences) {
      display(node.attrs.label ?? occurrence, { ...node, id: occurrence });
    }
    for (const key of visible) if (key !== "label" && node.attrs[key]) display(node.attrs[key], node);
  }
  for (const edge of edges) for (const key of visible) if (edge.attrs[key]) display(edge.attrs[key], edge);
  for (const graph of graphs) for (const key of visible) if (graph.attrs[key]) display(graph.attrs[key], { scope: graph });
  // A default label can display different text on several nodes, but owns
  // one source range. Keep that range once: link remapping consumes diagram
  // blocks in source order and must never duplicate overlapping bytes.
  const byRange = new Map();
  for (const label of labels.sort((a, b) => a.start - b.start)) {
    const key = `${label.start}:${label.end}`, previous = byRange.get(key);
    if (!previous) { byRange.set(key, label); continue; }
    const a = previous.projected, b = label.projected;
    if (a.text === b.text || !b.text) continue;
    a.text += ` ${b.text}`;
    if (mapped) {
      a.offsets.push(label.start, ...b.offsets); a.ends.push(label.start, ...b.ends);
    }
  }
  return { labels: [...byRange.values()], comments };
}

const diagramLanguages = new Set(["mermaid", "plantuml", "puml", "dot", "graphviz"]);
function diagramLabelRanges(line, fence) {
  const plantuml = /^(?:plantuml|puml)$/u.test(fence.lang);
  if (plantuml && !fence.diagramPumlComment) {
    const start = /^\s*@start([a-z][a-z0-9]*)\b/iu.exec(line);
    if (start) { fence.diagramKind = start[1].toLowerCase() === "uml" ? "uml" : "other"; return []; }
    if (/^\s*@end[a-z][a-z0-9]*\b/iu.test(line)) {
      fence.diagramKind = undefined; fence.diagramActivity = false; fence.diagramConfigDepth = 0; return [];
    }
  }
  if (/^\s*(?:gantt|journey)\b/iu.test(line)) fence.diagramTasks = true;
  let header = !fence.diagramKind && /^\s*(stateDiagram(?:-v2)?|flowchart|graph|sequenceDiagram|classDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|quadrantChart)\b/iu.exec(line);
  if (header) fence.diagramKind = ({ graph: "flow", flowchart: "flow", statediagram: "state", "statediagram-v2": "state", sequencediagram: "sequence", classdiagram: "class", "classdiagram-v2": "class", erdiagram: "er", quadrantchart: "quadrant" })[header[1].toLowerCase()] ?? header[1].toLowerCase();
  if (header && fence.diagramKind === "flow") {
    // The first statement may follow the orientation on the same line.
    line = line.replace(/^\s*(?:graph|flowchart)\s+(?:TB|TD|BT|RL|LR)\b[;\s]*/iu, value => " ".repeat(value.length));
    header = undefined;
  }
  if (header && line.trim().toLowerCase() === header[1].toLowerCase()) return [];
  // Mermaid kinds without a reader here (kanban, sankey, architecture, block
  // and unknown kinds) display text in shapes this reader does not parse.
  // Their first line after any front matter names the kind; every later line
  // is label text.
  if (fence.lang === "mermaid" && !fence.diagramKind && line.trim() && !/^\s*%%/u.test(line)) {
    if (/^\s*---\s*$/u.test(line)) { fence.diagramFront = !fence.diagramFront; return []; }
    if (!fence.diagramFront) { fence.diagramKind = "other"; line = line.replace(/^\s*\S+/u, value => " ".repeat(value.length)); }
  }
  const ranges = [], mermaid = fence.lang === "mermaid";
  const add = (a, b, shape = false, comment = false) => {
    while (a < b && /\s/u.test(line[a])) a++;
    while (b > a && /\s/u.test(line[b - 1])) b--;
    if (shape) {
      // Every legacy Mermaid shape is a wrapper around the same label.
      // Its quoted Markdown form adds a pair of backticks inside the quotes.
      const pairs = { "[": "]", "(": ")", "{": "}", '"': '"', "`": "`" };
      while (b > a + 1 && pairs[line[a]] === line[b - 1]) { a++; b--; }
      if (/[/\\]/u.test(line[a] ?? "") && /[/\\]/u.test(line[b - 1] ?? "")) { a++; b--; }
    } else if (line[a] === '"' && line[b - 1] === '"') { a++; b--; }
    if (a < b) ranges.push([a, b, comment]);
  };
  const named = id => (fence.diagramNamed ??= new Set()).add(id.trim());
  const name = (a, b, separate = false) => { if (b > a) ranges.push([a, b, false, line.slice(a, b).trim(), undefined, undefined, separate]); };
  const shapeEnd = (a, state) => {
    const close = { "[": "]", "(": ")", "{": "}", ">": "]" };
    for (let b = a; b < line.length; b++) {
      const char = line[b];
      if (char === "\\" && state.quote) { b++; continue; }
      if (char === '"') { state.quote = !state.quote; continue; }
      if (state.quote) continue;
      if (char === state.stack.at(-1)) { state.stack.pop(); if (!state.stack.length) return b; }
      else if (close[char] && char !== ">") state.stack.push(close[char]);
    }
    return line.length;
  };
  if (plantuml && fence.diagramKind !== "other" && !fence.diagramActivity && !fence.diagramBlock && !fence.diagramNode && !fence.diagramQuote) {
    // Comments can precede any statement, span lines, or occur repeatedly.
    // Mask their prefix so suffix labels keep their original source offsets.
    let at = 0;
    for (;;) {
      const open = /^\s*\/'/u.exec(line.slice(at));
      if (!fence.diagramPumlComment && !open) break;
      const end = line.indexOf("'/", fence.diagramPumlComment ? at : at + open[0].length);
      fence.diagramPumlComment = end < 0;
      if (end < 0) return ranges;
      at = end + 2;
      line = " ".repeat(at) + line.slice(at);
    }
    // Configuration braces are structural, including inside package groups.
    const grammar = line.replace(/"(?:\\[\s\S]|[^"\\])*"|\/'[\s\S]*?'\/|'[^\r\n]*/gu, "");
    const braces = (grammar.match(/\{/g)?.length ?? 0) - (grammar.match(/\}/g)?.length ?? 0);
    if (fence.diagramConfigDepth || /^\s*skinparam\b/iu.test(line)) {
      fence.diagramConfigDepth = Math.max(0, (fence.diagramConfigDepth ?? 0) + braces);
      return ranges;
    }
  }
  let consumed = 0;
  if (fence.diagramNode) {
    consumed = shapeEnd(0, fence.diagramNode);
    add(0, consumed, true);
    if (fence.diagramNode.stack.length) return ranges;
    fence.diagramNode = undefined; consumed++;
  }
  const quotedEnd = start => {
    for (let at = start; at < line.length; at++) {
      if (line[at] === "\\") at++;
      else if (line[at] === '"') return at;
    }
    return line.length;
  };
  // A quoted label or DOT HTML label can wrap across physical lines.
  if (fence.diagramQuote) {
    const end = quotedEnd(0);
    add(0, end);
    fence.diagramQuote = end === line.length;
    if (fence.diagramQuote) return ranges;
    consumed = end + 1;
  }
  if (fence.diagramBlock) {
    if (new RegExp(`^\\s*end\\s*${fence.diagramBlock}\\s*$`, "iu").test(line)) fence.diagramBlock = undefined;
    else add(0, line.length);
    return ranges;
  }
  const comment = mermaid ? /^\s*%%(?!\{)/u.exec(line) : /^\s*'/u.exec(line);
  // An activity's entire body is label text, even when a continuation looks
  // like a comment or another statement. Only its semicolon closes it.
  const activity = plantuml && /^\s*(?:(?:#\w+[ \t]*)?:|-(?:\[[^\]]*\])?-?>[ \t]*)/u.exec(line);
  if (plantuml && fence.diagramKind !== "other" && (fence.diagramActivity || activity)) {
    const from = fence.diagramActivity ? 0 : activity[0].length, end = line.indexOf(";", from);
    add(from, end < 0 ? line.length : end);
    fence.diagramActivity = end < 0;
    return ranges;
  }
  if (comment && !fence.diagramCComment) { add(comment[0].length, line.length, false, true); return ranges; }
  if (fence.diagramKind === "other") {
    // PlantUML also has mindmap, WBS, Gantt and other kinds without a
    // dedicated grammar here. Their bodies are text; @ directives are not.
    if (!(plantuml ? /^\s*@/u : /^\s*%%\{/u).test(line)) add(0, line.length);
    return ranges;
  }
  const star = plantuml && /^\s*\*+\s*/u.exec(line);
  if (star) { add(star[0].length, line.length, true); return ranges; }
  if (plantuml) {
    // Arrow labels, swimlanes, fragment captions, dividers and delays.
    const caption = /^\s*(?:-(?:\[[^\]]*\])?-?>\s*(.+?);?|\|(?:#\w+\|)?([^|]+)\|\s*(.*?)|(?:group|alt|else|loop|opt|par|break|critical|return)\s+(.+?)|==+\s*(.+?)\s*==+|\.{3}\s*(.+?)\s*\.{3})\s*$/diu.exec(line);
    if (caption) {
      for (const range of caption.indices.slice(1)) if (range) add(...range);
      return ranges;
    }
  }
  {
    // Class declarations display labels, while flowchart/state `class`
    // statements assign styles. Configuration and links remain grammar.
    if (/^\s*(?:classDef|style |linkStyle|click |direction |skinparam|!|@|%%\{)/iu.test(line)
      || (mermaid && fence.diagramKind !== "class" && /^\s*class\s/iu.test(line))) return ranges;
    // Grammar-specific labels cannot be inferred from brackets alone. A
    // state description, sequence fragment caption or class member may be
    // entirely unquoted. Keep default names until the whole fence is read:
    // a later declaration can replace an ID with an explicit display label.
    const kind = fence.diagramKind;
    if (mermaid) {
      const description = /^\s*([^\s:]+)\s*:\s*(.+)$/u.exec(line);
      if (kind === "state" && description) {
        named(description[1]); add(line.length - description[2].length, line.length);
      }
      if (kind === "sequence") {
        const caption = /^\s*(?:loop|alt|else|opt|par|par_over|and|critical|option|break)\s+(.+)$/iu.exec(line);
        if (caption) add(line.length - caption[1].length, line.length);
        const box = /^\s*box\s+(?:(?:transparent|rgba?\([^)]*\)|#[\da-f]+|red|green|blue|yellow|white|black)\s+)?(.+)$/iu.exec(line);
        if (box) add(line.length - box[1].length, line.length);
        const participant = /^\s*(?:create\s+)?(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?\s*$/iu.exec(line);
        if (participant) {
          const at = line.indexOf(participant[1]);
          if (participant[2]) { named(participant[1]); add(line.lastIndexOf(participant[2]), line.length); }
          else name(at, at + participant[1].length, true);
        }
        const message = /^\s*(.+?)\s*(?:<<-+>>|-+>>?|-+[x)])\s*[-+]?(.+?)\s*:/u.exec(line);
        if (message) {
          const a = line.indexOf(message[1]), b = line.indexOf(message[2], a + message[1].length);
          name(a, a + message[1].length, true); name(b, b + message[2].length, true);
        }
      }
      if (kind === "class" || kind === "er") {
        if (fence.diagramMembers) {
          const end = line.indexOf("}");
          add(0, end < 0 ? line.length : end);
          if (end >= 0) fence.diagramMembers = false;
          return ranges;
        }
        const member = kind === "class" && /^\s*[^:]+?\s*:\s*(.+)$/u.exec(line);
        if (member) add(line.length - member[1].length, line.length);
        const relationship = kind === "er" && /^\s*.+?(?:--|\.\.).+?\s*:\s*(.+)$/u.exec(line);
        if (relationship) add(line.length - relationship[1].length, line.length);
        const declaration = (kind === "class" ? /^\s*(?:class|namespace)\s+(`[^`]+`|[^\s[{]+)(?:\s*\[([^\]]*)\])?\s*(\{)?/u
          : /^\s*([^\s[{]+)(?:\s*\[([^\]]*)\])?\s*(\{)?\s*$/u).exec(line);
        if (declaration) {
          const at = line.indexOf(declaration[1]);
          if (declaration[2] !== undefined) { named(declaration[1]); add(line.indexOf("[", at) + 1, line.indexOf("]", at), true); }
          else name(at, at + declaration[1].length, kind === "er");
          if (declaration[3] && !/^\s*namespace\b/u.test(line)) {
            const open = line.indexOf("{"), close = line.indexOf("}", open);
            add(open + 1, close < 0 ? line.length : close);
            fence.diagramMembers = close < 0;
          }
        }
        if (!declaration && !header) {
          const relation = (kind === "class"
            ? /^\s*(`[^`]+`|[\p{L}\p{N}_.]+)\s*(?:"[^"]*"\s*)?[<|>*o+.-]*[-.][<|>*o+.-]*\s*(?:"[^"]*"\s*)?(`[^`]+`|[\p{L}\p{N}_.]+)(?:\s*:.*)?\s*$/u
            : /^\s*("[^"]+"|[\p{L}\p{N}_.-]+)\s*[|o}{]+(?:--|\.\.)[|o}{]+\s*("[^"]+"|[\p{L}\p{N}_.-]+)\s*:/u).exec(line);
          if (relation) {
            const a = line.indexOf(relation[1]), b = line.indexOf(relation[2], a + relation[1].length);
            const separate = kind === "er" || line.includes(":");
            name(a, a + relation[1].length, separate); name(b, b + relation[2].length, separate);
          } else if (kind === "class") {
            const single = /^\s*(`[^`]+`|[\p{L}\p{N}_.]+)\s*$/u.exec(line);
            if (single) { const at = line.indexOf(single[1]); name(at, at + single[1].length); }
          }
        }
      }
      if (kind === "gantt") {
        const task = /^\s*([^:]+?)\s*:\s*(.+)$/u.exec(line);
        if (task && !/^(?:title|accTitle|accDescr|dateFormat|axisFormat|tickInterval|excludes|includes|todayMarker)$/iu.test(task[1].trim())) {
          const at = line.indexOf(task[1]); add(at, at + task[1].length);
        }
      }
      if (kind === "mindmap" && !header) {
        // One node per line: an optional ID against its shape ([ ], ( ),
        // (( )), ) (, )) ((, {{ }}), or bare text.
        const node = /^(\s*[^\s[({)]*[[({)]+)(.*?)[\])}(]*\s*$/u.exec(line);
        if (node) add(node[1].length, node[1].length + node[2].length, true);
        else add(0, line.length);
        return ranges;
      }
      if (kind === "timeline") {
        const colon = line.indexOf(":");
        if (colon >= 0) { add(0, colon); add(colon + 1, line.length); }
        else if (!/^\s*(?:timeline|title|section)\b/iu.test(line)) add(0, line.length);
      }
      if (kind === "quadrant") {
        const label = /^\s*(?:quadrant-[1-4]|[xy]-axis)\s+(.+)$/iu.exec(line);
        if (label) {
          const at = line.length - label[1].length, arrow = line.indexOf("-->", at);
          add(at, arrow < 0 ? line.length : arrow);
          if (arrow >= 0) add(arrow + 3, line.length);
        }
        const point = /^\s*(.+?)\s*:\s*\[/u.exec(line);
        if (point) { const at = line.indexOf(point[1]); add(at, at + point[1].length); }
      }
    } else {
      const description = /^\s*[^\s:]+\s*:\s*(.+)$/u.exec(line);
      if (description) add(line.length - description[1].length, line.length);
      const partition = /^\s*partition\s+(.+?)\s*\{\s*$/iu.exec(line);
      if (partition) { const at = line.indexOf(partition[1]); add(at, at + partition[1].length); }
    }
    const title = /(?:^|\s)(?:title|accTitle|accDescr|section|caption|header|footer)\s*:?\s+(.+)$/iu.exec(line);
    if (title) add(title.index + title[0].length - title[1].length, line.length);
    const subgraph = /^\s*subgraph\s+(.+?)\s*$/iu.exec(line);
    if (subgraph && !subgraph[1].includes("[")) add(subgraph.index + subgraph[0].indexOf(subgraph[1]), line.length);
    const alias = /^\s*(?:participant|actor)\s+\S+\s+as\s+(.+)$/iu.exec(line);
    if (alias) add(line.length - alias[1].length, line.length);
    // Sequence messages and notes expose the text after ':'. Activity nodes
    // in PlantUML expose their ':text;' too.
    const colon = line.indexOf(":");
    if (colon >= 0 && (/^\s*(?:(?:floating\s+)?[hr]?note|ref\s+over|state)\b/iu.test(line) || /[-=][->>.)x|]*\s*\S+\s*$/u.test(line.slice(0, colon)) || (!mermaid && !line.slice(0, colon).trim()))) {
      add(colon + 1, !mermaid && line.endsWith(";") ? line.length - 1 : line.length);
    }
    if (!mermaid || fence.diagramKind === "state") {
      const block = /^\s*((?:floating\s+)?[hr]?note|ref|legend|title|header|footer|caption)\b([^:]*)$/iu.exec(line);
      if (block && !line.includes('"') && (/note$/iu.test(block[1]) || /^ref$/iu.test(block[1]) && /^\s+over\b/iu.test(block[2]) || !block[2].trim() || /^legend$/iu.test(block[1]) && /^\s*(?:(?:top|bottom)\s*)?(?:left|right|center)?\s*$/iu.test(block[2]))) {
        fence.diagramBlock = /note$/iu.test(block[1]) ? "(?:[hr]?note)" : block[1].toLowerCase();
      }
    }
    // Shapes: [], (), (()), ([]) , [[]], [()], >], {}, {{}}, [/ /],
    // [\\ \\], [/ \\], [\\ /], and ((())). Find the balanced outer wrapper;
    // parentheses inside a quoted label remain literal label characters.
    const nodes = mermaid ? /([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)\s*(\[|\(|\{|>)/gu
      : /([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)\s*(\[|\(|\{|>)|\[|\(/gu;
    nodes.lastIndex = consumed;
    for (let node; (node = nodes.exec(line));) {
      const a = nodes.lastIndex - 1;
      if (line[a - 1] === "@" || (line[a] === ">" && line[a - 1] === "-")) continue;
      if (plantuml && line[a] === "{" && /^\s*(?:package|together|node|cloud|database|folder|frame)\b/iu.test(line)) continue;
      if (mermaid && line[a] === "{" && ["state", "class", "er"].includes(fence.diagramKind)) continue;
      if (mermaid) named(node[1]);
      const state = { stack: [{ "[": "]", "(": ")", "{": "}", ">": "]" }[line[a]]], quote: false };
      const b = shapeEnd(a + 1, state);
      add(a + 1, b, true); nodes.lastIndex = Math.min(b + 1, line.length);
      if (state.stack.length) fence.diagramNode = state;
    }
    if (mermaid) {
      for (const edge of line.matchAll(/\|([^|]+)\|/gu)) add(edge.index + 1, edge.index + edge[0].length - 1, true);
      for (const edge of line.matchAll(/(?:--|==|-\.)\s+(.+?)\s+(?:-->|---|==>|===|\.->|-\.->)/gu)) add(edge.index + edge[0].indexOf(edge[1]), edge.index + edge[0].indexOf(edge[1]) + edge[1].length, true);
      if (line.includes("@{")) for (const label of line.matchAll(/[,{]\s*label\s*:\s*("(?:\\[\s\S]|[^"\\])*"|[^,}]+)/gu)) {
        const a = label.index + label[0].length - label[1].length;
        add(a, a + label[1].length, true);
        const id = line.slice(0, line.indexOf("@{")).match(/[\p{L}\p{N}_.-]+$/u)?.[0];
        if (id) named(id);
      }
      // Gantt/journey task labels precede a colon; their dates, IDs and scores
      // follow it. New flowchart shape declarations can use label: "text".
      const task = /^\s*([^:]+?)\s*:\s*(?:[a-z\d_-]+\s*,|\d)/iu.exec(line);
      if (task && fence.diagramTasks && !/^(?:title|accTitle|accDescr)$/iu.test(task[1].trim())) add(task[0].indexOf(task[1]), task[0].indexOf(task[1]) + task[1].length);
    }
    if (mermaid && ["flow", "state"].includes(fence.diagramKind) && !header
      && !/^\s*(?:title|accTitle|accDescr|subgraph|end|note|state\s+")\b/iu.test(line)
      && !(fence.diagramKind === "state" && line.includes(":"))) {
      let grammar = line;
      for (const [a, b] of ranges) grammar = grammar.slice(0, a) + " ".repeat(b - a) + grammar.slice(b);
      grammar = grammar.replace(/:::[\w-]+|[\w-]+@(?=[-=.])|@\{[^}]*\}|<?[-=.]{2,}[>ox]?|<<[^>]*>>|\[\*\]/gu, token => " ".repeat(token.length));
      if (fence.diagramKind === "state") grammar = grammar.replace(/^\s*state\s/u, token => " ".repeat(token.length));
      // An edge's endpoint names are a separate reading from its captions.
      // They must not split prose distributed over successive edge labels.
      const edgeCaption = /\|[^|]+\||(?:--|==|-\.)\s+.+?\s+(?:-->|==>|\.->)/u.test(line);
      for (const id of grammar.matchAll(/[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu)) name(id.index, id.index + id[0].length, edgeCaption);
    }
    if (mermaid && fence.diagramKind === "state") {
      const alias = /^\s*state\s+"[^"\n]*"\s+as\s+(\S+)/u.exec(line);
      if (alias) named(alias[1]);
    }
    // Quoted diagram strings are visible names (pie slices, state names,
    // PlantUML declarations and Mermaid's new shape label property).
    const quotes = /"(?:\\[\s\S]|[^"\\])*"?/gu;
    quotes.lastIndex = consumed;
    for (const quoted of line.matchAll(quotes)) {
      const closed = quoted[0].length > 1 && quoted[0].endsWith('"') && !quoted[0].endsWith('\\"');
      add(quoted.index + 1, quoted.index + quoted[0].length - (closed ? 1 : 0), true);
      if (!closed && !fence.diagramNode) fence.diagramQuote = true;
    }
  }
  // A larger label owns its nested quotes and bracket syntax.
  let end = -1;
  return ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]).filter(range => {
    if (range[0] < end) return false;
    end = range[1]; return true;
  });
}

// Diagram string escapes and Mermaid's #name;/#number; entities have their own
// spelling. Convert to inline Markdown input while composing the source map;
// the inserted ampersand makes an entity literal text rather than tag syntax.
function diagramLabelText(source, from, to, language, mapped, parts) {
  const positions = [], limits = [], chunks = [];
  if (parts) for (const [a, b, continuation] of parts) {
    if (continuation && chunks.length) {
      chunks.push("\n");
      if (mapped) { positions.push(limits.at(-1)); limits.push(a); }
    }
    chunks.push(source.slice(a, b));
    if (mapped) for (let at = a; at < b; at++) { positions.push(at); limits.push(at + 1); }
  }
  const raw = parts ? chunks.join("") : source.slice(from, to), chars = [], starts = [], ends = [];
  for (let at = 0; at < raw.length;) {
    let value = raw[at], size = 1;
    if (language !== "mermaid" && raw[at] === "\\" && /[nrl]/u.test(raw[at + 1] ?? "")) { value = " "; size = 2; }
    if (language === "mermaid" && raw[at] === "#") {
      const entity = raw.slice(at).match(/^#(\d+|[a-z][a-z0-9]*);/iu);
      const html = entity && (/^\d/u.test(entity[1]) ? `&#${entity[1]};` : `&${entity[1]};`);
      if (html && entityAt(html, 0, html.length)) { value = html; size = entity[0].length; }
    }
    chars.push(value);
    if (mapped) for (let unit = 0; unit < value.length; unit++) {
      starts.push(parts ? positions[at] : from + at);
      ends.push(parts ? limits[at + size - 1] : from + at + size);
    }
    at += size;
  }
  const text = chars.join("");
  const projected = inlineText(text, 0, text.length, new Map(), bracketPairs(text), mapped, undefined, language === "mermaid");
  if (mapped) {
    projected.offsets = projected.offsets.map(offset => starts[offset]);
    projected.ends = projected.ends.map(offset => ends[offset - 1]);
  }
  return projected;
}

/** Block roles are shared with private indexing; text/offsets remain in source order. */
function projectMarkdownPlainText(source, mapped) {
  source = joinWrappedTags(source);
  const lines = [...source.matchAll(/[^\r\n]+|(?<=\n)(?=\r?\n)/gu)];
  const { references, definitions } = referencesIn(lines), pairs = bracketPairs(source), blocks = [], rows = [];
  const fences = fenceReader();
  let fence, inTable = false, paragraph = [];
  // Hidden diagram comments remain a separate code-comment evidence stream.
  // They must not interrupt the labels that the diagram displays together.
  const flushDiagram = current => {
    if (current?.dotLines) {
      const dot = dotLabels(source, current.dotLines, mapped);
      current.diagramLabels = dot.labels;
      current.diagramComments = dot.comments.map(({ start, end }) => {
        const projected = diagramLabelText(source, start, end, current.lang, mapped);
        return { ...projected, kind: "opaque", raw: source.slice(start, end), start, end,
          comment: source.slice(start, end), renderedComment: projected.text };
      });
      current.dotLines = undefined;
    }
    const seen = new Set();
    const labels = [];
    let htmlComment = false;
    for (const item of current?.diagramLabels ?? []) {
      const previous = labels.at(-1);
      // Join physical lines inside one Mermaid HTML comment before reading
      // visible text, retaining its hidden text and original source mapping.
      if (current.lang === "mermaid" && htmlComment && previous) {
        previous.parts ??= [[previous.start, previous.end]];
        previous.parts.push(...(item.parts ?? [[item.start, item.end, true]]));
        previous.end = item.end;
      } else labels.push(item);
      if (current.lang === "mermaid") for (const [a, b] of item.parts ?? [[item.start, item.end]]) {
        for (const token of source.slice(a, b).matchAll(/<!--|-->/gu)) htmlComment = token[0] === "<!--";
      }
    }
    let separate = false;
    for (const item of [...labels.filter(item => !item.separate), ...labels.filter(item => item.separate)]) {
      if (item.id && (current.diagramNamed?.has(item.id) || seen.has(item.id))) continue;
      if (item.id) seen.add(item.id);
      if (item.separate && !separate) { blocks.push({ kind: "break", text: "", raw: "" }); separate = true; }
      const { start, end, parts } = item;
      const projected = item.projected ?? diagramLabelText(source, start, end, current.lang, mapped, parts);
      const block = { ...projected, kind: "diagram", raw: source.slice(start, end), start, end };
      rows.push(projected); blocks.push(block);
    }
    if (current) current.diagramLabels = [];
    if (!current?.diagramComments?.length) return;
    blocks.push({ kind: "break", text: "", raw: "" });
    for (const block of current.diagramComments) { rows.push(block); blocks.push(block); }
    current.diagramComments = [];
  };
  const flushParagraph = () => {
    // A soft line break does not end CommonMark emphasis. Revisit only wrapped
    // paragraphs containing delimiters; single-line and sequence rows keep the
    // existing fast path. Block boundaries never pair independent runs.
    if (paragraph.length > 1) {
      const from = paragraph[0].start, to = paragraph.at(-1).end;
      let wrappedLink = false;
      // A code comment's opener can resemble a wrapped Markdown link, e.g.
      // Mathematica's f[x](* ... *). Re-parsing the paragraph would turn the
      // comment into a destination and discard its comment evidence.
      if (source.slice(from, to).includes("[") && !paragraph.some(row => blocks[row.block].comment !== undefined)) {
        // Parse wrapped links before indexing labels. Blank out quote/list
        // continuation prefixes without changing UTF-16 positions, so ranges
        // still point into the original Markdown and links stay in one block.
        const chunks = [];
        let cursor = from;
        for (const row of paragraph) {
          chunks.push(source.slice(cursor, row.start).replace(/[^\r\n]/gu, " "), source.slice(row.start, row.end));
          cursor = row.end;
        }
        const raw = chunks.join("");
        const localPairs = bracketPairs(raw);
        for (let index = raw.indexOf("["); index >= 0; index = raw.indexOf("[", index + 1)) {
          const link = renderedLinkAt(raw, index, raw.length, references, localPairs);
          if (link && /[\r\n]/u.test(raw.slice(index, link.end))) { wrappedLink = true; break; }
        }
        if (wrappedLink) {
          const projected = inlineText(raw, 0, raw.length, references, localPairs, mapped);
          if (mapped) {
            projected.offsets = projected.offsets.map(offset => offset + from);
            projected.ends = projected.ends.map(offset => offset + from);
          }
          const first = paragraph[0], { kind, item } = blocks[first.block];
          rows.splice(first.row, paragraph.length, projected);
          blocks.splice(first.block, paragraph.length, { ...projected, kind, raw, start: from, end: to, ...(item ? { item } : {}) });
        }
      }
      if (!wrappedLink && /[*_]/u.test(source.slice(from, to))) {
        const mask = emphasisDelimiters(source, from, to, references, pairs);
        for (const row of paragraph) {
          if (!/[*_]/u.test(source.slice(row.start, row.end))) continue;
          const projected = inlineText(source, row.start, row.end, references, pairs, mapped, mask);
          rows[row.row] = projected;
          Object.assign(blocks[row.block], projected);
        }
      }
    }
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index], raw = match[0], base = match.index;
    let line = raw.replace(quotePrefix, ""), start = base + raw.length - line.length;
    const callout = /^\s*>/u.test(raw) ? line.match(/^\[![^\]\r\n]+\][+-]?(?:[ \t]+|$)/u) : undefined;
    const quoteDepth = (raw.match(quotePrefix)?.[0].match(/>/gu) ?? []).length;
    // A fence opened inside a quote or callout ends where the quote ends.
    const previousFence = fence;
    const marker = fences(line, quoteDepth, paragraph.length > 0, raw.match(quotePrefix)?.[0]);
    fence = fences.fence;
    if (previousFence !== fence) flushDiagram(previousFence);
    if (marker) {
      flushParagraph();
      inTable = false;
      blocks.push({ kind: "break", text: "", raw: "" });
      // An Admonition fence (```ad-warning) renders as a callout: its body is prose.
      const lang = markdownFenceLanguage(marker[2].trim().toLowerCase());
      if (fence) Object.assign(fence, { lang, prose: ["", "text", "txt", "plain", "plaintext", "none", "markdown", "md", "quote", "log"].includes(lang) || /^ad-/iu.test(lang) });
      continue;
    }
    if (fence && diagramLanguages.has(fence.lang)) {
      flushParagraph();
      if (fence.lang === "dot" || fence.lang === "graphviz") {
        // Remove the fence's Markdown container indentation while keeping
        // absolute offsets. Gaps between these rows contain wrapper bytes.
        const content = fences.content;
        if (line.endsWith(content)) { start += line.length - content.length; line = content; }
        (fence.dotLines ??= []).push({ line, start });
        continue;
      }
      for (const [a, b, comment, id, group, continuation, separate] of diagramLabelRanges(line, fence)) {
        if (comment) {
          const projected = diagramLabelText(source, start + a, start + b, fence.lang, mapped);
          const block = { ...projected, kind: "opaque", raw: line.slice(a, b), start: start + a, end: start + b };
          (fence.diagramComments ??= []).push({ ...block, comment: block.raw, renderedComment: projected.text });
        } else {
          const part = [start + a, start + b, continuation];
          if (group?.item) { group.item.parts.push(part); group.item.end = start + b; }
          else {
            const item = { start: start + a, end: start + b, id, separate, ...(group ? { parts: [part] } : {}) };
            (fence.diagramLabels ??= []).push(item);
            if (group) group.item = item;
          }
        }
      }
      continue;
    }
    // The title belongs to the callout line; fence syntax there is literal.
    // Read containers before removing the title marker so it cannot open code.
    if (callout && !fence) { start += callout[0].length; line = line.slice(callout[0].length); }
    const footnote = line.match(/^\s{0,3}\[\^[^\]]+\]:[ \t]*/u);
    if (footnote) { flushParagraph(); start += footnote[0].length; line = line.slice(footnote[0].length); }
    else if (definitions.has(base)) {
      flushParagraph(); blocks.push({ kind: "break", text: "", raw: "" });
      // A definition's title shows where its links are hovered. Keep it in
      // both the private index and outgoing text, with its own source range.
      const title = fences.content.match(definitionTitle), value = title?.[1] ?? title?.[2] ?? title?.[3];
      if (value && /[\p{L}\p{N}]/u.test(value)) {
        const end = start + line.search(/[ \t\r]*$/u) - 1;
        const projected = inlineText(source, end - value.length, end, references, pairs, mapped);
        rows.push(projected);
        blocks.push({ ...projected, kind: "prose", raw: value, start: end - value.length, end });
        blocks.push({ kind: "break", text: "", raw: "" });
      }
      continue;
    }
    let kind = fence && !fence.prose ? "opaque" : "prose";
    // A comment in code is text a reader sees, as written. Outgoing text
    // renders the line's markup, so a comment that holds some is also kept as
    // rendered, and the same line on both sides meets itself. Its line is
    // never a break.
    const spans = kind === "opaque" ? codeCommentRanges(line, fence) : undefined;
    const written = spans?.map(([a, b]) => line.slice(a, b).trim()).filter(Boolean).join(" ");
    const comment = spans && { comment: written, ...(commentMarkup.test(written)
      ? { renderedComment: spans.map(([a, b]) => inlineText(source, start + a, start + b, references, pairs, false).text).filter(Boolean).join(" ") } : {}) };
    const atx = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
    const setext = /^\s*(?:=+|-+)\s*$/u.test(lines[index + 1]?.[0] ?? "");
    if (atx) { start += line.indexOf(atx[1]); line = atx[1]; kind = "heading"; }
    else if (setext && line.trim()) { kind = "heading"; index++; }
    // Indented four spaces, a `#` line is text, not a heading.
    else if (!comment && /^(?: {0,3}#{1,6}(?:\s|$)|\s*(?:[-*_](?:\s*[-*_]){2,}\s*$|[=~-]{3,}\s*$|\|?[\s:|-]+\|\s*$))/u.test(line)) { flushParagraph(); blocks.push({ kind: "break", text: "", raw: "" }); continue; }
    const prefix = line.match(/^\s*(?:[-*+]|\d+[.)])(?:[ \t]+|$)(?:\[[ xX]\]\s*)?/u)?.[0] ?? "";
    start += prefix.length; line = line.slice(prefix.length);
    const candidates = !fence && kind !== "heading" ? markdownTableCells(line) : [];
    const header = candidates.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/u.test(lines[index + 1]?.[0] ?? "");
    const cells = candidates.length && (header || inTable || /^\s*\|/u.test(line) || /(?<!\\)\|\s*$/u.test(line)) ? candidates : [];
    inTable = cells.length > 0;
    if (cells.length || kind === "heading" || prefix || !line.trim()
      || (paragraph.length && paragraph.at(-1).quoteDepth !== quoteDepth)) flushParagraph();
    const rowIndex = rows.length, blockIndex = blocks.length;
    rows.push(inlineText(source, start, start + line.length, references, pairs, mapped));
    const ranges = cells.length ? cells : [[0, line.length]];
    for (const [a, b] of ranges) {
      const projected = cells.length ? inlineText(source, start + a, start + b, references, pairs, false) : rows.at(-1);
      blocks.push({ ...projected, kind: header ? "table-header" : cells.length ? "cell" : kind, raw: line.slice(a, b), start: start + a, end: start + b, ...(prefix ? { item: true } : {}), ...comment });
    }
    if (!cells.length && kind !== "heading" && line.trim()) {
      paragraph.push({ start, end: start + line.length, row: rowIndex, block: blockIndex, quoteDepth });
    }
  }
  flushParagraph();
  flushDiagram(fence);
  // Full outgoing projection keeps literal pipes, while private indexing consumes
  // individual data-cell blocks. Heading/rule/definition syntax is never prose.
  const chars = [], offsets = [], ends = [],
    /** @type {Array<{ start: number, end: number, destination: string, image?: boolean, source?: string }>} */
    links = [];
  let length = 0;
  for (const block of rows) {
    if (!block.text) continue;
    if (chars.length) {
      chars.push(" "); length++;
      if (mapped) {
        const gapStart = ends.at(-1), nextStart = block.offsets[0];
        const whitespace = source.slice(gapStart, nextStart).search(/\s/u);
        offsets.push(gapStart + (whitespace < 0 ? 0 : whitespace)); ends.push(nextStart);
      }
    }
    for (const label of block.labels ?? []) links.push({ start: length + label.start, end: length + label.end, destination: label.destination, image: label.image, source: label.source });
    chars.push(block.text); length += block.text.length;
    if (mapped) { for (let i = 0; i < block.offsets.length; i++) { offsets.push(block.offsets[i]); ends.push(block.ends[i]); } }
  }
  const text = chars.join("");
  const originalOffset = (offset, end = false) => end ? (ends[offset - 1] ?? 0) : (offsets[offset] ?? source.length);
  return { text, offsets, endOffsets: ends, originalOffset, blocks, links };
}

/** True only for an HTML comment whose hidden range runs to the unclosed tail. */
export function hasUnclosedMarkdownHtmlComment(source) {
  return hiddenRanges(source).some(([start, end]) => end === source.length
    && source.startsWith("<!--", start) && source.indexOf("-->", start + 4) < 0);
}

/** Hidden comments are never outgoing payload. Code spans remain literal. */
export function stripMarkdownComments(source) {
  const chunks = []; let cursor = 0;
  for (const [start, end] of hiddenRanges(source)) {
    chunks.push(source.slice(cursor, start)); cursor = end;
  }
  chunks.push(source.slice(cursor));
  return chunks.join("");
}

/** Literal outgoing text, including syntax a renderer hides. Decode ordinary
 * HTML/URL spellings without losing the emitted ranges used for withholding.
 * Comments are removed by the copy transform, not by this byte boundary.
 * @param {string} source
 * @returns {{ text: string, originalOffset: (at: number, end?: boolean) => number }}
 */
export function decodedPrivacyText(source) {
  let text = source, offsets, ends;
  for (let round = 0; round < 3 && /&|%[0-9a-f]{2}/i.test(text); round++) {
    const chars = [], starts = [], finishes = [];
    let changed = false;
    for (let at = 0; at < text.length;) {
      const entity = text[at] === "&" ? entityAt(text, at, text.length) : undefined;
      const percent = text[at] === "%" ? /^(?:%[0-9a-f]{2})+/i.exec(text.slice(at))?.[0] : undefined;
      let value = entity?.value ?? text[at], width = entity?.length ?? 1;
      if (percent) {
        try { value = decodeURIComponent(percent); }
        catch { value = percent.replace(/%([0-7][0-9a-f])/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16))); }
        width = percent.length;
      }
      changed ||= value !== text.slice(at, at + width);
      chars.push(value);
      for (let unit = 0; unit < value.length; unit++) {
        starts.push(offsets?.[at] ?? at); finishes.push(ends?.[at + width - 1] ?? at + width);
      }
      at += width;
    }
    if (!changed) break;
    text = chars.join(""); offsets = starts; ends = finishes;
  }
  return { text, originalOffset: (at, end = false) => end ? (ends?.[at - 1] ?? at) : (offsets?.[at] ?? at) };
}

/** Every byte written is published text, irrespective of CommonMark visibility. */
export function publishedPrivacyText(source, { mapped = true } = {}) {
  const hidden = hiddenRanges(source);
  // Ordinary ASCII needs only sparse whitespace edits, not a per-character
  // map. Large prose copies otherwise pay for two full source maps.
  if (!hidden.length && !/[&%\u0080-\uffff]/.test(source)) {
    const edits = [];
    let removed = 0;
    const text = source.toLowerCase().replace(/\s+/g, (space, at) => {
      if (space !== " ") {
        if (mapped) edits.push({ at: at - removed, removed: removed + space.length - 1 });
        removed += space.length - 1;
      }
      return " ";
    });
    const originalOffset = at => {
      let low = 0, high = edits.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (edits[middle].at < at) low = middle + 1; else high = middle;
      }
      return at + (low ? edits[low - 1].removed : 0);
    };
    return { text, links: [], originalOffset };
  }
  const decoded = decodedPrivacyText(source), chars = [], offsets = [], ends = [];
  let hiddenIndex = 0;
  for (let at = 0; at < decoded.text.length;) {
    const char = String.fromCodePoint(decoded.text.codePointAt(at));
    const sourceAt = decoded.originalOffset(at);
    while (hiddenIndex < hidden.length && hidden[hiddenIndex][1] <= sourceAt) hiddenIndex++;
    if (hidden[hiddenIndex]?.[0] <= sourceAt) { at += char.length; continue; }
    const value = /\p{Cf}/u.test(char) ? "" : /\s/u.test(char) ? " " : char.toLowerCase();
    if (value && (value !== " " || chars.at(-1) !== " ")) {
      chars.push(value);
      if (mapped) for (let unit = 0; unit < value.length; unit++) {
        offsets.push(decoded.originalOffset(at)); ends.push(decoded.originalOffset(at + char.length, true));
      }
    } else if (value && mapped && ends.length) ends[ends.length - 1] = decoded.originalOffset(at + char.length, true);
    at += char.length;
  }
  const result = canonicalText(chars.join(""), offsets, ends, mapped);
  return { text: result.text, links: [], originalOffset: (at, end = false) => end ? (result.ends[at - 1] ?? 0) : (result.offsets[at] ?? source.length) };
}

/** Remove hidden comments before identifying lines: a comment may split a word,
 * heading or reference definition across source lines without adding a space.
 * Sparse deletion edits compose with the rendered-character source map.
 */
export function markdownPlainText(source, { mapped = true } = {}) {
  const hidden = hiddenRanges(source);
  if (!hidden.length) return projectMarkdownPlainText(source, mapped);
  const chunks = [], edits = [];
  let cursor = 0, removed = 0;
  for (const [start, end] of hidden) {
    chunks.push(source.slice(cursor, start));
    const at = start - removed;
    removed += end - start;
    edits.push({ at, removed });
    cursor = end;
  }
  chunks.push(source.slice(cursor));
  const result = projectMarkdownPlainText(chunks.join(""), mapped);
  const map = (offset, end = false) => {
    let low = 0, high = edits.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle].at < offset || (!end && edits[middle].at === offset)) low = middle + 1;
      else high = middle;
    }
    return offset + (low ? edits[low - 1].removed : 0);
  };
  const blocks = result.blocks.map(block => typeof block.start === "number" ? {
    ...block, start: map(block.start), end: map(block.end, true),
    offsets: block.offsets.map(offset => map(offset)), ends: block.ends.map(offset => map(offset, true)),
  } : block);
  if (!mapped) return { ...result, blocks };
  const offsets = result.offsets.map(offset => map(offset));
  const endOffsets = result.endOffsets.map(offset => map(offset, true));
  const originalOffset = (offset, end = false) => end ? (endOffsets[offset - 1] ?? 0) : (offsets[offset] ?? source.length);
  return { ...result, offsets, endOffsets, originalOffset, blocks };
}

export function isUrlOnlyProse(value) {
  return /^(?:(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.)\S+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?)$/iu.test(value.trim());
}
/** Retained YAML, with quote prefixes removed and offsets into the exact source.
 * Callouts may contain YAML without a fence; fenced YAML also works in quotes.
 */
export function* privacyYamlBodies(source, { mapped = true } = {}) {
  if (!/^\uFEFF?---[ \t]*\r?\n|`{3,}|~{3,}|^[ \t]*>/m.test(source)) return;
  const lines = [...source.matchAll(/[^\n]*(?:\n|$)/g)].filter(line => line[0]);
  const content = line => line[0].replace(/^(?:[ \t]*>[ \t]?)+/, "");
  const body = (from, to, indent = 0, kind = "yaml") => {
    let text = "";
    const offsets = [];
    for (let index = from; index < to; index++) {
      const line = lines[index], unquoted = content(line);
      // Remove only the fence's container indentation; YAML's own nested
      // indentation stays intact. Map each retained code unit to the original note.
      const value = unquoted.replace(new RegExp(`^[ \\t]{0,${indent}}`), ""), prefix = line[0].length - value.length;
      if (mapped) for (let at = 0; at < value.length; at++) offsets.push(line.index + prefix + at);
      text += /^\[![^\]]+\]/.test(value) ? value.replace(/[^\r\n]/g, " ") : value;
    }
    return { text, kind, originalOffset: (at, end = false) => end
      ? (offsets[Math.max(0, at - 1)] ?? source.length) + 1 : offsets[at] ?? source.length };
  };
  for (let index = 0; index < lines.length; index++) {
    const line = content(lines[index]).trimEnd();
    const fenceLine = line.replace(/^(?:[ \t]*(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))+/, "");
    if (index === 0 && /^\uFEFF?---[ \t]*$/.test(line)) {
      let end = index + 1;
      while (end < lines.length && !/^(?:---|\.\.\.)[ \t]*$/.test(content(lines[end]).trimEnd())) end++;
      yield body(index + 1, end); index = end; continue;
    }
    const fence = /^[ \t]*(`{3,}|~{3,})[ \t]*(ya?ml|\{\.ya?ml\}|plasmid|sequence|alignment|sanger|molbio-(?:primers|msa|sanger-msa))(?=$|[ \t])([^\r\n]*)$/i.exec(fenceLine);
    if (fence && (!fence[1].startsWith("`") || !fence[3].includes("`"))) {
      let end = index + 1;
      const close = new RegExp(`^[ \\t]*${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
      while (end < lines.length && !close.test(content(lines[end]).trimEnd())) end++;
      const prefix = line.slice(0, line.indexOf(fence[1]));
      // Quote prefixes are already removed from body lines. Only list/space
      // indentation after the final quote belongs to the retained container.
      const indent = prefix.includes(">") ? prefix.slice(prefix.lastIndexOf(">") + 1).replace(/^[ \t]?/, "").length : prefix.length;
      yield body(index + 1, end, indent, fence[2].toLowerCase() === "plasmid" ? "plasmid" : "yaml"); index = end; continue;
    }
    if (/^(?:[ \t]*>[ \t]?)+/.test(lines[index][0]) && /^\[![^\]]+\]/.test(line)) {
      let end = index + 1;
      while (end < lines.length && /^(?:[ \t]*>[ \t]?)+/.test(lines[end][0])) end++;
      yield body(index + 1, end, 0, "callout");
      // Continue through the callout so its fenced bodies are read too.
    }
  }
}

/** Decode YAML's quoted scalar grammar without adding a parser to GBrain's
 * browser bundle. Plain and block scalars are already read as published text.
 * Keys and values use the same quoting rules; whitespace folds before escapes.
 */
export function* privacyYamlQuotedScalars(body) {
  const escapes = { "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029" };
  for (const match of body.matchAll(/'(?:''|[^'])*'|"(?:\\[\s\S]|[^"\\])*"/g)) {
    if (match[0][0] === "'") { yield match[0].slice(1, -1).replace(/''/g, "'").replace(/[ \t]*\r?\n[ \t]*/g, " "); continue; }
    yield match[0].slice(1, -1).replace(/\\\r?\n[ \t]*/g, "").replace(/[ \t]*\r?\n[ \t]*/g, " ")
      .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|U[\da-f]{8}|[0abtnvfre "/\\N_LP])/gi, (raw, code) => {
        if (code in escapes) return escapes[code];
        const point = Number.parseInt(code.slice(1), 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
      });
  }
}
