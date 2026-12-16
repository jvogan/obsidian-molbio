import { privacyYamlQuotedScalars } from "./markdown-plain-text.mjs";
// Internal PCR restore evidence is never recipient data. Keep record recognition
// shared with the in-vault reader so cleanup removes only complete known records.
const SOURCE_PREFIX = /\[\s*MolBio\s+fragment\s+source\s*:\s*/gi;
function validOriginal(feature, length) {
  return Number.isSafeInteger(length) && length > 0 && feature && typeof feature === "object"
    && [feature.start, feature.end].every(value => Number.isSafeInteger(value) && value >= 1 && value <= length);
}
export function parseFragmentSourceRecord(json) {
  try {
    const record = JSON.parse(json);
    const e = record?.evidence, original = e?.original;
    const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    if (!record || !hash(record.featureRevision) || !e || typeof e.key !== "string" || !e.key
      || typeof e.name !== "string" || !Number.isSafeInteger(e.offset) || e.offset < 0
      || !validOriginal(original, e.parentLength)
      || typeof original.name !== "string" || typeof original.type !== "string"
      || ![-1, 0, 1].includes(original.strand)
      || ["id", "color", "shape", "uniprot", "source", "notes"].some(key =>
        original[key] !== undefined && typeof original[key] !== "string")) return null;
    const hashed = Number.isSafeInteger(e.length) && e.length > 0 && hash(e.basesSha256);
    if (record.version === undefined) {
      // Unversioned records stored raw bases or, in later builds, a length and DNA hash.
      if (!hashed && !(typeof e.bases === "string" && /^[ACGT]+$/.test(e.bases))) return null;
    } else if (record.version !== 1 || !hashed || !hash(record.evidenceRevision)) return null;
    return record;
  } catch { return null; }
}

export function stripFragmentFeatureEvidence(notes) {
  const text = notes ?? "";
  const kept = [];
  let cursor = 0, match;
  const prefixes = new RegExp(SOURCE_PREFIX);
  while ((match = prefixes.exec(text)) !== null) {
    const start = match.index, recordStart = prefixes.lastIndex;
    // Legacy JSON can contain brackets (and nested markers) inside strings.
    // Scan the whole wrapper, including markers flattened into prose by GenBank.
    let end = recordStart, depth = 1, quoted = false, escaped = false;
    for (; end < text.length && depth; end++) {
      const char = text[end];
      if (escaped) { escaped = false; continue; }
      if (quoted && char === "\\") { escaped = true; continue; }
      if (char === '"') quoted = !quoted;
      if (!quoted && char === "[") depth++;
      if (!quoted && char === "]") depth--;
    }
    if (depth || !parseFragmentSourceRecord(text.slice(recordStart, end - 1))) continue;
    let before = text.slice(cursor, start);
    // Remove a marker-only line as before; preserve prose on either side.
    if (end === text.length) before = before.replace(/\r?\n$/, "");
    else if (start === 0 || text[start - 1] === "\n") {
      if (text.slice(end, end + 2) === "\r\n") end += 2;
      else if (text[end] === "\n") end++;
    }
    kept.push(before);
    cursor = prefixes.lastIndex = end;
  }
  return kept.join("") + text.slice(cursor) || undefined;
}


const QUOTED_SCALAR = /"(?:\\[\s\S]|[^"\\])*"|'(?:''|[^'])*'/g;
function decodedScalar(raw) {
  if (raw[0] === "'") return raw.slice(1, -1).replace(/''/g, "'");
  try { return JSON.parse(raw); }
  catch { return privacyYamlQuotedScalars(raw).next().value; }
}
// Match one complete qualifier, including wrapped values and GenBank’s doubled
// quotes. A continuation cannot consume the next qualifier or feature/header.
const QUALIFIER = /^ {21}\/([A-Za-z_][A-Za-z_0-9]*)(?:=("(?:""|[^"\r\n]|\r?\n {21}(?!\/))*"|[^\s"\r\n]+))?[ \t]*(?:\r?\n|$)/gm;
/**
 * @param {string} source
 * @param {number} [depth]
 * @returns {string}
 */
export function stripPublicFragmentEvidence(source, depth = 0) {
  let text = source.replace(QUALIFIER, (raw, key, value) => {
    if (key.toLowerCase() === "molbio_fragment_annotation") return value === undefined ? raw : "";
    if (!value?.startsWith('"')) return raw;
    const decoded = value.slice(1, -1).replace(/""/g, '"');
    const clean = stripFragmentFeatureEvidence(decoded) ?? "";
    return clean === decoded ? raw : raw.replace(value, '"' + clean.replace(/"/g, '""') + '"');
  });
  text = stripFragmentFeatureEvidence(text) ?? "";
  // Notes commonly store their marker in a JSON/YAML quoted scalar. Decode
  // only valid scalars, edit their known record, and leave all others exact.
  if (depth < 4) text = text.replace(QUOTED_SCALAR, raw => {
    try {
      const single = raw[0] === "'";
      const value = decodedScalar(raw);
      const clean = stripPublicFragmentEvidence(value, depth + 1);
      return clean === value ? raw : single ? "'" + clean.replace(/'/g, "''") + "'" : JSON.stringify(clean);
    } catch { return raw; }
  });
  return text;
}

/** Opaque transport is a structural block, even without private-text evidence. */
export function hasPublicFragmentEvidence(source, depth = 0) {
  if (/^[ \t]*\/\s*molbio\s*_\s*fragment\s*_\s*annotation(?![A-Za-z_0-9])/im.test(source)
    || /\[\s*MolBio\s+fragment\s+source\s*:\s*\{/i.test(source)
    || stripPublicFragmentEvidence(source) !== source) return true;
  if (depth < 4) for (const match of source.matchAll(QUOTED_SCALAR)) {
    const value = decodedScalar(match[0]);
    if (typeof value === "string" && hasPublicFragmentEvidence(value, depth + 1)) return true;
  }
  return false;
}
