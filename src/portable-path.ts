/**
 * Portable path-component helpers shared by notebook exports and repair
 * planners.
 *
 * Vault paths are POSIX-like, but exported packages may be materialized on
 * Windows.  Keep this policy in one place so a research note, repair stub,
 * and package entry cannot disagree about what is a safe filename.
 */

export const MAX_PORTABLE_PATH_SEGMENT_LENGTH = 180;
const MAX_PORTABLE_PATH_SEGMENT_UTF8_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();

const WINDOWS_RESERVED_BASENAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface PortablePathSegmentOptions {
  /** Value returned when sanitization would otherwise produce an empty name. */
  fallback?: string;
  /** Maximum UTF-16 code-unit length of the returned component. */
  maxLength?: number;
}

/**
 * Sanitize one path component for package/research-note materialization.
 *
 * This does not accept path separators as structure: callers that are
 * handling a path should split it first and call this for each component.
 */
export function sanitizePortablePathSegment(
  value: unknown,
  options: PortablePathSegmentOptions = {},
): string {
  const maxLength = Number.isSafeInteger(options.maxLength) && (options.maxLength ?? 0) > 0
    ? options.maxLength as number
    : MAX_PORTABLE_PATH_SEGMENT_LENGTH;
  const fallback = sanitizeComponent(options.fallback ?? "", maxLength, "");
  const clean = sanitizeComponent(value, maxLength, fallback);
  return clean || fallback;
}

/** Canonical key for IDs that must survive package/path normalization. */
export function portableIdentityKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._~-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    || "entity";
}

/**
 * Validate a source path before it is treated as a vault-relative path.
 *
 * This is intentionally stricter than `sanitizePortablePathSegment`: a
 * source path is an identity-bearing input, so silently stripping a leading
 * slash, drive letter, URI scheme, or encoded traversal would risk resolving
 * a machine-local path as though it lived in the vault.  Callers that permit
 * an omitted path may pass `undefined`; an empty string is handled by their
 * required-field policy.
 */
export function portableSourcePathReason(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  if (/[\u0000-\u001F\u007F]/.test(value)) return "control character";
  if (!value.trim()) return undefined;
  const raw = value.trim().replace(/\\/g, "/");

  const decoded = decodePortablePath(raw);
  if (decoded === null) return "invalid percent-encoding";
  const candidates = decoded === raw ? [raw] : [raw, decoded];
  for (const encodedCandidate of candidates) {
    // A percent-decoded backslash is a path separator on Windows just as a
    // literal backslash is. Normalize after decoding as well as before it so
    // `%2e%2e%5csecret` and encoded UNC paths cannot cross the package root.
    const normalized = encodedCandidate.replace(/\\/g, "/");
    if (/[\u0000-\u001F\u007F]/.test(normalized)) return "control character";
    const candidate = normalized.trim();
    if (!candidate) return "empty path segment";
    if (
      candidate.startsWith("/")
      || candidate.startsWith("~/")
      || candidate.startsWith("//")
      || /^[A-Za-z]:/.test(candidate)
      || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)
    ) {
      return /^[A-Za-z]:/.test(candidate) ? "drive-relative or absolute path" : "URI or absolute path";
    }
    const segments = candidate.split("/");
    if (segments.some((segment) => segment.trim() === "..")) {
      return "parent traversal";
    }
    if (segments.some((segment) => segment.trim() === ".")) {
      return "current-directory segment";
    }
    if (segments.some((segment) => segment.trim().length === 0)) {
      return "empty path segment";
    }
  }
  return undefined;
}

function decodePortablePath(value: string): string | null {
  try {
    // Decode valid percent-escape runs to a fixed point so no depth of nested
    // encoding can survive as `%2e%2e` when a downstream path library performs
    // one more decode. Literal `%` characters not followed by two hex digits
    // stay intact, while malformed UTF-8 escapes and excessive nesting still
    // fail closed.
    let current = value;
    for (let pass = 0; pass < 32; pass++) {
      const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => decodeURIComponent(run));
      if (next === current) return current;
      current = next;
    }
    return null;
  } catch {
    return null;
  }
}

function guardWindowsReservedBasename(value: string): string {
  const firstDot = value.indexOf(".");
  // Windows trims trailing dots/spaces before the first dot while resolving
  // reserved device names, so `CON.foo.txt`, `CON .txt`, and `AUX..csv` must
  // all be guarded just like their canonical spellings.
  const basename = (firstDot > 0 ? value.slice(0, firstDot) : value).replace(/[. ]+$/g, "");
  return WINDOWS_RESERVED_BASENAME.test(basename) ? `_${value}` : value;
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function fitsSegmentLimits(value: string, maxLength: number, maxBytes: number): boolean {
  return value.length <= maxLength && utf8ByteLength(value) <= maxBytes;
}

function sliceSafeSegment(value: string, maxLength: number, maxBytes: number): string {
  if (maxLength <= 0 || maxBytes <= 0) return "";
  if (fitsSegmentLimits(value, maxLength, maxBytes)) return value;
  let out = "";
  let codeUnits = 0;
  let bytes = 0;
  for (const cp of value) {
    const cpUnits = cp.length;
    const cpBytes = utf8ByteLength(cp);
    if (codeUnits + cpUnits > maxLength || bytes + cpBytes > maxBytes) break;
    out += cp;
    codeUnits += cpUnits;
    bytes += cpBytes;
  }
  return out;
}

function sanitizeComponent(value: unknown, maxLength: number, fallback: string): string {
  let clean = String(value ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F\u0080-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "")
    .replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!clean) return fallback;

  clean = guardWindowsReservedBasename(clean);
  const truncated = truncatePathComponent(clean, maxLength, MAX_PORTABLE_PATH_SEGMENT_UTF8_BYTES);
  return truncated || fallback;
}

function truncatePathComponent(value: string, maxLength: number, maxBytes: number): string {
  let result = value;
  if (!fitsSegmentLimits(result, maxLength, maxBytes)) {
    const dot = result.lastIndexOf(".");
    const extension = dot > 0 && dot < result.length - 1 ? result.slice(dot) : "";
    const extBytes = extension ? utf8ByteLength(extension) : 0;
    if (extension && extension.length < maxLength && extBytes < maxBytes) {
      const stem = sliceSafeSegment(result.slice(0, dot), maxLength - extension.length, maxBytes - extBytes)
        .replace(/[. ]+$/g, "")
        .trim();
      result = stem ? `${stem}${extension}` : sliceSafeSegment(result, maxLength, maxBytes);
    } else {
      result = sliceSafeSegment(result, maxLength, maxBytes);
    }
  }
  result = result.replace(/[. ]+$/g, "").trim();
  if (!result) return "";
  const guarded = guardWindowsReservedBasename(result);
  if (fitsSegmentLimits(guarded, maxLength, maxBytes)) return guarded;
  const dot = result.lastIndexOf(".");
  const extension = dot > 0 && dot < result.length - 1 ? result.slice(dot) : "";
  const extBytes = extension ? utf8ByteLength(extension) : 0;
  if (extension && extension.length + 1 < maxLength && extBytes + 1 < maxBytes) {
    const stem = sliceSafeSegment(result.slice(0, dot), maxLength - 1 - extension.length, maxBytes - 1 - extBytes)
      .replace(/[. ]+$/g, "")
      .trim();
    if (stem) return `_${stem}${extension}`;
  }
  return `_${sliceSafeSegment(result, maxLength - 1, maxBytes - 1)}`.replace(/[. ]+$/g, "").trim();
}
