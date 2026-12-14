/**
 * Convert an unexpected error into bounded, single-line text suitable for a
 * local HTTP response or provenance event. Error messages can contain command
 * paths, request URLs, or copied credentials even when the surrounding code
 * did not intend to expose them.
 */
export function safeErrorMessage(error: unknown, maxLength = 512): string {
  const raw = error instanceof Error ? error.message : String(error);
  let value = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // URL user-info is a credential-bearing surface even when no query string
  // is present (for example https://user:password@example.invalid/path).
  value = value.replace(
    /\b((?:https?|ftp):\/\/)(?:[^/\s:@]+(?::[^/\s@]*)?@)/gi,
    "$1[credentials]@",
  );

  // Cover query parameters, authorization headers, and common secret labels.
  value = value.replace(
    /\b(authorization|proxy-authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth(?:entication)?[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|password|passwd|secret|private[_-]?key|cookie|set-cookie)\s*([:=])\s*(?:(?:bearer|basic)\s+)?[^\s,;&]+/gi,
    "$1$2[redacted]",
  );
  value = value.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    "$1 [redacted]",
  );
  value = value.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+|sk-[A-Za-z0-9_-]{8,})\b/g,
    "[redacted]",
  );

  // Do not return local home, temporary, or application paths from command
  // failures. Keep this deliberately scoped to filesystem roots so ordinary
  // endpoint paths and user-facing operation names remain readable.
  value = value.replace(
    /(?:file:\/\/)?\/(?:Users|home|private\/var|Volumes|tmp|var|opt|etc|Applications)\/[^\s"'<>),;]+/gi,
    "[path]",
  );
  value = value.replace(
    /\b[A-Za-z]:\\(?:[^\\\s"'<>),;]+\\)*[^\\\s"'<>),;]*/g,
    "[path]",
  );
  value = value.replace(
    /(?<![A-Za-z0-9_:/])\/(?:[^\s"'<>),;]+\/)+[^\s"'<>),;]+/g,
    "[path]",
  );

  if (!value) return "Unknown error.";
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}
