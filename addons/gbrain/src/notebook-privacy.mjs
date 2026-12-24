/** Shared privacy policy for notebook exports and standalone vault projections. */
const normalizedKeys = new Map();
export const RAW_RESEARCH_PRIVACY_FRONTMATTER_KEYS = Object.freeze([
  "private", "molbio-private", "is-private", "is_private", "isPrivate",
  "molbio-is-private", "molbio_is_private", "molbioIsPrivate", "privacy",
  "privacy-status", "privacy_status", "privacyStatus", "molbio-privacy",
  "molbio-privacy-status", "molbio_privacy_status", "molbioPrivacyStatus",
  "sensitivity", "research-sensitivity", "research_sensitivity", "researchSensitivity",
  "molbio-sensitivity", "molbio_sensitivity", "molbioSensitivity", "confidential",
  "confidentiality", "visibility",
]);

/** @type {ReadonlySet<string>} */
export const RESEARCH_PRIVACY_FRONTMATTER_KEYS = new Set([
  ...RAW_RESEARCH_PRIVACY_FRONTMATTER_KEYS,
  ...RAW_RESEARCH_PRIVACY_FRONTMATTER_KEYS.map(normalizeResearchFrontmatterKey),
]);

/** @param {string} key */
export function normalizeResearchFrontmatterKey(key) {
  const raw = String(key ?? "");
  if (normalizedKeys.has(raw)) return normalizedKeys.get(raw);
  const normalized = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
  normalizedKeys.set(raw, normalized);
  return normalized;
}

/**
 * Unknown nonempty privacy labels remain private. Legacy privacy tags are
 * supported alongside the managed fields.
 * @param {Record<string, unknown> | null | undefined} frontmatter
 * @returns {boolean}
 */
export function isResearchFrontmatterPrivate(frontmatter) {
  if (!frontmatter || typeof frontmatter !== "object") return false;
  for (const [rawKey, value] of Object.entries(frontmatter)) {
    const normalizedKey = normalizeResearchFrontmatterKey(rawKey);
    if (RESEARCH_PRIVACY_FRONTMATTER_KEYS.has(normalizedKey)) {
      if (privacyValueIsPrivate(value)) return true;
      continue;
    }
    if (normalizedKey === "tags" || normalizedKey === "tag") {
      if (privacyTagsContainPrivate(value)) return true;
    }
  }
  return false;
}

/** @param {unknown} tags @returns {boolean} */
function privacyTagsContainPrivate(tags) {
  if (Array.isArray(tags)) {
    return tags.some((tag) => typeof tag === "string" && privacyTagIsPrivate(tag));
  }
  return typeof tags === "string" && tags.split(/[,\s]+/).some(privacyTagIsPrivate);
}

/**
 * A list that holds itself, as a YAML alias can make one, counts as private.
 * @param {unknown} value @param {unknown[]} [open] the lists being read @returns {boolean}
 */
function privacyValueIsPrivate(value, open = []) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    return Boolean(clean) && !["false", "0", "no", "none", "off", "public", "open", "unrestricted"].includes(clean);
  }
  if (Array.isArray(value)) return open.includes(value) || value.some((entry) => privacyValueIsPrivate(entry, [...open, value]));
  return true;
}

/** @param {string} value */
function privacyTagIsPrivate(value) {
  return ["private", "confidential", "nda", "hold"].includes(value.trim().replace(/^#/, "").toLowerCase().split("/", 1)[0]);
}

/** Check current Markdown even when the host has not indexed its tags yet.
 * @param {string} source
 */
export function hasInlinePrivateTagInMarkdown(source) {
  if (!/#(?:private|confidential|nda|hold)\b/i.test(source)) return false;
  let body = source.replace(/^\uFEFF/, "");
  const fmMatch = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(body);
  if (fmMatch) body = body.slice(fmMatch[0].length);
  let activeFence = null;
  for (const line of body.split(/\r?\n/)) {
    const fence = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (activeFence) {
      if (fence && fence[0] === activeFence[0] && fence.length >= activeFence.length) activeFence = null;
      continue;
    }
    if (fence) {
      activeFence = fence;
      continue;
    }
    const withoutInlineCode = line.replace(/`[^`]*`/g, " ");
    if (/(?:^|[\s([{>"'“‘*~])#(?:private|confidential|nda|hold)(?=\/|$|[\s.,;:!?)\]}"'”’*~])/i.test(withoutInlineCode)) {
      return true;
    }
  }
  return false;
}
