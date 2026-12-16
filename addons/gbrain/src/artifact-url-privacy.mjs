import { htmlReference } from "./html-entity-table.mjs";

function decodeHTMLAttribute(value, onReference = () => {}) {
  return value.replace(/&(#(?:x[0-9a-f]+|[0-9]+);?|[a-z][a-z0-9]*;?)/gi, (reference, name, offset) => {
    const decoded = decodeHTMLReference(value, reference, name, offset);
    onReference(offset, reference.length, decoded.length);
    return decoded;
  });
}

function decodeHTMLReference(value, reference, name, offset) {
  if (name[0] !== "#") {
    // Legacy names without a semicolon cannot consume an attribute's '='
    // or the beginning of a longer name.
    if (!name.endsWith(";") && /[=a-z0-9]/i.test(value[offset + reference.length] ?? "")) return reference;
    return htmlReference(name) ?? reference;
  }
  let code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd;
  // HTML numeric references use the Windows-1252 compatibility mapping.
  const controls = { 128: 8364, 130: 8218, 131: 402, 132: 8222, 133: 8230, 134: 8224, 135: 8225, 136: 710, 137: 8240, 138: 352, 139: 8249, 140: 338, 142: 381, 145: 8216, 146: 8217, 147: 8220, 148: 8221, 149: 8226, 150: 8211, 151: 8212, 152: 732, 153: 8482, 154: 353, 155: 8250, 156: 339, 158: 382, 159: 376 };
  return String.fromCodePoint(controls[code] ?? code);
}

function decodePercentEscapes(text) {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try { return decodeURIComponent(run); }
    catch { return run.replace(/%([0-7][0-9a-f])/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16))); }
  });
}

/** Decode recipient-visible percent escapes, with a fixed work/depth limit.
 * Malformed UTF-8 must not hide adjacent ASCII URL syntax.
 * @param {string} text
 * @returns {string}
 */
export function decodeCredentialUrlText(text) {
  for (let round = 0; round < 3; round++) {
    const decoded = decodePercentEscapes(text);
    if (decoded === text) break;
    text = decoded;
  }
  return text;
}

// Locate encoded schemes without changing clean source bytes. Only ASCII can
// form a scheme/delimiter; retain offsets through each bounded decoding round.
function urlStartView(text) {
  const rounds = [];
  for (let round = 0; round < 3; round++) {
    const offsets = [];
    const decoded = text.replace(/%([0-7][0-9a-f])/gi, (_, byte, index) => {
      offsets.push(index - 2 * offsets.length);
      return String.fromCharCode(parseInt(byte, 16));
    });
    if (decoded === text) break;
    rounds.push(offsets);
    text = decoded;
  }
  // URL readers join wrapped schemes too, before we can discover their start.
  // Map the joined view back through both whitespace and percent decoding.
  const breaks = [];
  let removed = 0;
  text = text.replace(/[ \t]*(?:\r\n|[\r\n])[ \t]*/g, (raw, index, source) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|[#>*`]|[-+]\s|\d+\.\s)/i.test(source.slice(index + raw.length))) return raw;
    removed += raw.length;
    breaks.push({ position: index - removed + raw.length, removed });
    return "";
  });
  const rawOffset = (position) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (breaks[middle].position <= position) low = middle + 1;
      else high = middle;
    }
    if (low) position += breaks[low - 1].removed;
    for (let round = rounds.length - 1; round >= 0; round--) {
      const offsets = rounds[round];
      let low = 0;
      let high = offsets.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (offsets[middle] < position) low = middle + 1;
        else high = middle;
      }
      position += 2 * low;
    }
    return position;
  };
  return { text, rawOffset };
}

/** A decoded structured value has no prose quote boundaries inside its URL.
 * @param {string} value
 * @param {() => void} [onRedaction]
 * @returns {string}
 */
export function redactCredentialUrlValue(value, onRedaction = () => {}) {
  const decoded = decodeHTMLAttribute(value);
  const normalized = decodeCredentialUrlText(decoded).replace(/[ \t]*(?:\r\n|[\r\n])[ \t]*/g, "").trim();
  if (!/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/(?=[^/\s<>"'`\\{}]))/i.test(normalized)) return redactCredentialUrls(value, onRedaction);
  const clean = redactUrl(decoded, onRedaction);
  return clean === decoded ? value : clean;
}

/** Shared by the standalone projection and notebook exports. Never serialize
 * URL userinfo or signing/authentication parameters into a recipient copy.
 * @param {string} text
 * @param {() => void} [onRedaction]
 * @returns {string}
 */
export function redactCredentialUrls(text, onRedaction = () => {}) {
  let result = "";
  let copiedThrough = 0;
  for (const { name, start, end, quoted } of htmlAttributeValues(text)) {
    result += redactProseCredentialUrls(text.slice(copiedThrough, start), onRedaction);
    const raw = text.slice(start, end);
    if (name === "srcset" || name === "imagesrcset" || name === "ping") {
      const references = [];
      const decoded = decodeHTMLAttribute(raw, (offset, rawLength, decodedLength) => references.push({ offset, rawLength, decodedLength }));
      // Tokenize after entity decoding, but replace only each dirty URL's raw
      // span so clean candidates, descriptors and separators keep their bytes.
      const rawOffset = (position) => {
        let mapped = position;
        for (const ref of references) {
          if (ref.offset >= mapped) break;
          mapped += ref.rawLength - ref.decodedLength;
        }
        return mapped;
      };
      const ranges = name === "ping" ? spaceSeparatedUrls(decoded) : imageCandidateUrls(decoded);
      let clean = "";
      let through = 0;
      for (const [from, to] of ranges) {
        const candidate = decoded.slice(from, to);
        const redacted = redactAttributeUrl(candidate, onRedaction);
        if (candidate === redacted) continue;
        clean += raw.slice(through, rawOffset(from)) + escapeHTMLAttribute(redacted, quoted);
        through = rawOffset(to);
      }
      result += clean + raw.slice(through);
      copiedThrough = end;
      continue;
    }
    // HTML tokenizes first, then resolves references. WHATWG URL parsing
    // removes ASCII tab/LF/CR anywhere and trims leading/trailing C0/space.
    const normalized = decodeHTMLAttribute(raw).replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
    if (SINGLE_URL_ATTRIBUTES.has(name) && /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(decodeCredentialUrlText(normalized))) {
      const clean = redactUrl(normalized, onRedaction);
      result += clean === normalized ? raw : escapeHTMLAttribute(clean, quoted);
    } else {
      result += redactProseCredentialUrls(raw, onRedaction);
    }
    copiedThrough = end;
  }
  return result + redactProseCredentialUrls(text.slice(copiedThrough), onRedaction);
}

const SINGLE_URL_ATTRIBUTES = new Set([
  "href", "src", "action", "formaction", "poster", "cite", "data", "background",
  "xlink:href", "longdesc", "usemap", "profile", "manifest", "codebase", "classid", "icon",
  "itemid", "xml:base", "dynsrc", "lowsrc",
]);

function redactAttributeUrl(value, onRedaction) {
  const normalized = value.replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
  if (!/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(decodeCredentialUrlText(normalized))) return value;
  const clean = redactUrl(normalized, onRedaction);
  return clean === normalized ? value : clean;
}

function* spaceSeparatedUrls(value) {
  for (const match of value.matchAll(/[^\t\n\f\r ]+/g)) yield [match.index, match.index + match[0].length];
}

// WHATWG "parse a srcset attribute": collect the URL up to ASCII whitespace,
// removing trailing separator commas. Commas inside a URL (including data:)
// are URL data. Descriptor commas terminate a candidate except in parentheses.
function* imageCandidateUrls(value) {
  let cursor = 0;
  while (cursor < value.length) {
    while (cursor < value.length && /[\t\n\f\r ,]/.test(value[cursor])) cursor++;
    const start = cursor;
    while (cursor < value.length && !/[\t\n\f\r ]/.test(value[cursor])) cursor++;
    let end = cursor;
    while (end > start && value[end - 1] === ",") end--;
    if (end > start) yield [start, end];
    if (end < cursor) continue;
    let inParentheses = false;
    while (cursor < value.length) {
      const char = value[cursor++];
      if (char === ")") inParentheses = false;
      else if (!inParentheses && char === "(") inParentheses = true;
      else if (!inParentheses && char === ",") break;
    }
  }
}

// Attribute boundaries cannot be inferred from the character before a URL:
// quoted values may start with spaces and contain whitespace or the other quote.
// Only tag syntax enters this tokenizer; Markdown autolinks remain prose.
function* htmlAttributeValues(text) {
  const tags = /<[a-z][a-z0-9:-]*(?=[\t\n\f\r >]|\/>)/gi;
  let tag;
  while ((tag = tags.exec(text))) {
    let cursor = tags.lastIndex;
    while (cursor < text.length && text[cursor] !== ">") {
      if (/[\t\n\f\r /]/.test(text[cursor])) { cursor++; continue; }
      const nameStart = cursor;
      while (cursor < text.length && !/[\t\n\f\r />=]/.test(text[cursor])) cursor++;
      if (cursor === nameStart) { cursor++; continue; }
      const name = text.slice(nameStart, cursor).toLowerCase();
      while (cursor < text.length && /[\t\n\f\r ]/.test(text[cursor])) cursor++;
      if (text[cursor] !== "=") continue;
      cursor++;
      while (cursor < text.length && /[\t\n\f\r ]/.test(text[cursor])) cursor++;
      const quote = text[cursor] === '"' || text[cursor] === "'" ? text[cursor++] : null;
      const start = cursor;
      while (cursor < text.length && (quote ? text[cursor] !== quote : !/[\t\n\f\r >]/.test(text[cursor]))) cursor++;
      yield { name, start, end: cursor, quoted: quote !== null };
      if (quote && cursor < text.length) cursor++;
    }
    tags.lastIndex = cursor < text.length ? cursor + 1 : cursor;
  }
}

function escapeHTMLAttribute(value, quoted) {
  const escaped = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return quoted ? escaped : escaped.replace(/[\t\n\f\r =`]/g, (char) => `&#${char.charCodeAt(0)};`);
}

// Markdown destinations are single values; titles contain prose with separate
// URLs. Both supply the enclosing delimiter, allowing the other quote in URLs.
function* markdownUrlValues(text) {
  const links = /\]\([ \t]*|^[ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*/gm;
  for (const match of text.matchAll(links)) {
    let cursor = match.index + match[0].length;
    while (/\s/.test(text[cursor] ?? "") && cursor < text.length) cursor++;
    const angled = text[cursor] === "<";
    if (angled) cursor++;
    const start = cursor;
    let depth = 0;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === "\\") { cursor += 2; continue; }
      if (angled && char === ">") break;
      if (!angled) {
        if (char === "(") depth++;
        else if (char === ")") { if (!depth) break; depth--; }
        if (/\s/.test(char)) {
          const continuation = /^[ \t]*(?:\r\n|[\r\n])[ \t]*(?=\S)/.exec(text.slice(cursor));
          if (!continuation) break;
          cursor += continuation[0].length;
          continue;
        }
      }
      cursor++;
    }
    yield { start, end: cursor, delimiter: angled ? ">" : null };
    if (angled) cursor++;
    const beforeSpace = cursor;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (cursor === beforeSpace || !/["'(]/.test(text[cursor] ?? "")) continue;
    const opener = text[cursor++];
    const delimiter = opener === "(" ? ")" : opener;
    const titleStart = cursor;
    depth = 0;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === "\\") { cursor += 2; continue; }
      if (opener === "(" && char === "(") depth++;
      else if (char === delimiter) { if (!depth) break; depth--; }
      cursor++;
    }
    if (cursor < text.length) yield { start: titleStart, end: cursor, delimiter, title: true };
  }
}

function redactProseCredentialUrls(text, onRedaction) {
  // Parentheses belong to URLs too (paths, userinfo and query values). Only
  // an unmatched closing parenthesis ends an unquoted Markdown destination.
  // Quoted/angle-delimited URLs may contain even unmatched parentheses.
  const starts = /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/(?=[^/\s<>"'`\\{}]))/gi;
  let result = "";
  let copiedThrough = 0;
  const view = urlStartView(text);
  const values = [...markdownUrlValues(text)];
  let valueIndex = 0;
  for (const match of view.text.matchAll(starts)) {
    const start = view.rawOffset(match.index);
    if (start < copiedThrough) continue;
    while (valueIndex < values.length && values[valueIndex].end <= start) valueIndex++;
    const value = values[valueIndex]?.start <= start ? values[valueIndex] : undefined;
    const opener = text[start - 1] ?? "";
    const delimiter = value ? value.delimiter : opener === "<" ? ">" : /["'`]/.test(opener) ? opener : null;
    const destination = value && !value.title;
    let end = destination ? value.end : start;
    const limit = value ? value.end : text.length;
    let parentheses = 0;
    // Readers remove URL line breaks, including indentation on continuation
    // lines. Spaces on a single line still separate URLs from ordinary prose.
    while (!destination && end < limit) {
      const char = text[end];
      if (delimiter ? !value && char === delimiter : /[<>"`\\{}]/.test(char)) break;
      // A bare URL can contain an apostrophe between URL characters. A quote
      // enclosing the URL still wins through the delimiter check above.
      if (!delimiter && char === "'" && (!/[^\s<>"'`\\{}]/.test(text[end - 1] ?? "") || !/[^\s<>"'`\\{}]/.test(text[end + 1] ?? ""))) break;
      if (/\s/.test(text[end])) {
        const continuation = /^[ \t]*(?:\r\n|[\r\n])[ \t]*(?=\S)/.exec(text.slice(end));
        if (!continuation) break;
        // A fresh URL or Markdown block starts a new item, not a wrapped URL.
        const next = text.slice(end + continuation[0].length);
        if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|[#>*`]|[-+]\s|\d+\.\s)/i.test(next)) break;
        end += continuation[0].length;
        continue;
      }
      if (text[end] === "(") parentheses++;
      else if (text[end] === ")") {
        if (parentheses === 0 && !delimiter) break;
        if (parentheses > 0) parentheses--;
      }
      end++;
    }
    const raw = text.slice(start, end);
    // HTML resolves references after tokenizing the attribute, so an encoded
    // quote is URL data, and the other literal quote cannot end this URL.
    const decoded = decodeHTMLAttribute(raw);
    const clean = redactUrl(decoded, onRedaction);
    // Preserve every byte of clean URLs. Escape replacements in HTML contexts
    // so retained query separators or quotes cannot become markup/references.
    const replacement = clean === decoded ? raw : delimiter && delimiter !== "`"
      ? clean.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      : clean;
    result += text.slice(copiedThrough, start) + replacement;
    copiedThrough = end;
  }
  return result + text.slice(copiedThrough);
}

function redactUrl(raw, onRedaction) {
  const normalize = (text) => text.replace(/[ \t]*(?:\r\n|[\r\n])[ \t]*/g, "").replace(/\t/g, "").trim();
  const credentialKey = (key) => {
    const normalized = decodeCredentialUrlText(key).toLowerCase().replace(/[^a-z0-9]/g, "");
    return /^(?:xamz|xgoog)/.test(normalized)
      || /(?:token|key|secret|password|passwd|signature|credential)$/.test(normalized)
      || /^(?:sig|pwd|auth|authorization|bearer|jwt|awsaccesskeyid|googleaccessid)$/.test(normalized);
  };
  let candidate = normalize(raw);
  let changed = false;
  let url;
  let protocolRelative;
  // Strip credentials at each reader-visible layer before decoding the next.
  // Otherwise an encoded '&' in a token value could expose its tail as a
  // seemingly innocent parameter, or an encoded '/' could hide URL userinfo.
  for (let round = 0; round <= 3; round++) {
    protocolRelative = candidate.startsWith("//");
    try { url = new URL(protocolRelative ? `https:${candidate}` : candidate); }
    catch { url = undefined; }
    if (url) {
      let dirty = Boolean(url.username || url.password);
      url.username = "";
      url.password = "";
      for (const key of [...url.searchParams.keys()]) {
        if (credentialKey(key)) { url.searchParams.delete(key); dirty = true; }
      }
      // Fragments are sometimes used to carry access tokens as well.
      if ([...new URLSearchParams(url.hash.slice(1)).keys()].some(credentialKey)) {
        url.hash = "";
        dirty = true;
      }
      if (dirty) {
        changed = true;
        candidate = protocolRelative ? url.href.slice("https:".length) : url.href;
      }
    }
    if (round === 3) break;
    const decoded = normalize(decodePercentEscapes(candidate));
    if (decoded === candidate) break;
    candidate = decoded;
  }
  if (!url) {
    onRedaction();
    return "[artifact URL redacted]";
  }
  if (!changed) return raw;
  onRedaction();
  return protocolRelative ? url.href.slice("https:".length) : url.href;
}
