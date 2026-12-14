import { Buffer } from 'node:buffer';

const TEXT_LIMITS = { outputText: 32 * 1024, stdout: 4 * 1024, stderr: 4 * 1024 };
const JSON_LIMITS = { typedResult: 8 * 1024, warnings: 2 * 1024, errors: 2 * 1024 };

// Count bytes as encoded inside a JSON string so even control-heavy output
// fits the response budget. Keep complete Unicode code points at the boundary.
function jsonStringPrefix(text, byteLimit) {
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end);
    let size;
    if (cp === 34 || cp === 92 || [8, 9, 10, 12, 13].includes(cp)) size = 2;
    else if (cp < 32 || (cp >= 0xd800 && cp <= 0xdfff)) size = 6;
    else if (cp <= 0x7f) size = 1;
    else if (cp <= 0x7ff) size = 2;
    else size = cp <= 0xffff ? 3 : 4;
    if (bytes + size > byteLimit) break;
    bytes += size;
    end += cp <= 0xffff ? 1 : 2;
  }
  return text.slice(0, end);
}

function fitsJsonLimit(value, limit) {
  // Abort before building a large serialized copy of an expanded typed result.
  const exceeded = Symbol();
  let minimumBytes = 0;
  try {
    const json = JSON.stringify(value, (_key, item) => {
      minimumBytes += typeof item === 'string' ? Buffer.byteLength(item, 'utf8') + 2 : 1;
      if (minimumBytes > limit || (Array.isArray(item) && item.length > limit)) throw exceeded;
      return item;
    });
    return Buffer.byteLength(json, 'utf8') <= limit;
  } catch (error) {
    if (error !== exceeded) throw error;
    return false;
  }
}

/** @param {Record<string, unknown>} result A bridge module execution result. */
export function compactModuleRunResult(result) {
  if (!result || typeof result.outputText !== 'string' || result.outputPreview) return result;
  const { preview: _markdownPreview, ...compact } = result;
  const outputPreview = {};
  const seen = new Map();
  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    const original = result[field];
    if (typeof original !== 'string') continue;
    // Retain empty fields for compatibility. Reuse the canonical text field
    // when a nonempty stream is identical, including a truncated prefix.
    const existing = original ? seen.get(original) : undefined;
    if (existing) {
      delete compact[field];
      outputPreview[field] = { ...existing.metadata, sameAs: existing.field };
      continue;
    }
    const prefix = jsonStringPrefix(original, limit);
    const metadata = {
      complete: prefix.length === original.length,
      originalCharacters: original.length,
      originalBytes: Buffer.byteLength(original, 'utf8'),
    };
    compact[field] = prefix;
    outputPreview[field] = metadata;
    if (original) seen.set(original, { field, metadata });
  }

  const omittedFields = [];
  for (const [field, limit] of Object.entries(JSON_LIMITS)) {
    if (compact[field] === undefined || fitsJsonLimit(compact[field], limit)) continue;
    delete compact[field];
    omittedFields.push(field);
  }
  return { ...compact, outputPreview, ...(omittedFields.length > 0 ? { omittedFields } : {}) };
}
