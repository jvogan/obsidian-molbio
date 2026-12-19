// @ts-expect-error TS5097 -- direct Node tests use the explicit TypeScript path.
import { noteReferencePath, type NoteReferenceLookup } from "./note-references.ts";
/** Operation facts written to note frontmatter by GenBank import and report writers. */
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { localDate } from "./util/local-date.ts";

export interface NoteOperationFact {
  operation: string;
  timestamp: string;
  /** Original date-only value, when the note stores a calendar day rather than an instant. */
  dateOnly?: string;
  input: string;
  /** All resolved parent inputs when a derived construct lists multiple parent notes. */
  inputs?: string[];
  outputs: string[];
  notePath: string;
  report: boolean;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) return value.map(firstString).find(Boolean);
  return undefined;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(firstString).filter((item): item is string => !!item);
  const one = firstString(value);
  return one ? [one] : [];
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(check.getTime())
    && check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day;
}

/**
 * Parse a frontmatter `imported` or `created` date value. Accepts both YAML-1.1
 * `Date` objects (preserving `dateOnly` for UTC-midnight dates) and strings,
 * rejecting rolled-over calendar dates such as `2026-02-31`.
 */
export function parseFrontmatterDate(value: unknown): { timestamp: string; dateOnly?: string } | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = parseFrontmatterDate(item);
      if (parsed) return parsed;
    }
    return null;
  }
  if (value instanceof Date || Object.prototype.toString.call(value) === "[object Date]") {
    const date = value as Date;
    const ms = typeof date.getTime === "function" ? date.getTime() : NaN;
    if (!Number.isFinite(ms)) return null;
    const iso = date.toISOString();
    const isUtcMidnight = date.getUTCHours() === 0
      && date.getUTCMinutes() === 0
      && date.getUTCSeconds() === 0
      && date.getUTCMilliseconds() === 0;
    return isUtcMidnight ? { timestamp: iso, dateOnly: iso.slice(0, 10) } : { timestamp: iso };
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return {
      timestamp: new Date(Date.UTC(year, month - 1, day)).toISOString(),
      dateOnly: trimmed,
    };
  }
  const isoPrefix = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(trimmed);
  if (isoPrefix) {
    const year = Number(isoPrefix[1]);
    const month = Number(isoPrefix[2]);
    const day = Number(isoPrefix[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return { timestamp: new Date(ms).toISOString() };
}

export function noteOperationFromFrontmatter(
  notePath: string,
  frontmatter: Record<string, unknown> | null | undefined,
  findPath?: NoteReferenceLookup,
): NoteOperationFact | null {
  if (!frontmatter) return null;
  const operation = firstString(frontmatter["molbio-operation"])
    ?? (frontmatter.type === "molbio-operation-report" ? firstString(frontmatter.operation) : undefined);
  const parsedDate = parseFrontmatterDate(frontmatter.imported) ?? parseFrontmatterDate(frontmatter.created);
  if (!operation || !parsedDate) return null;
  const report = frontmatter.type === "molbio-operation-report"
    || frontmatter["molbio-kind"] === "operation-report";
  const parentLinks = !report ? stringList(frontmatter["molbio-parent-notes"]) : [];
  const resolvedParents = parentLinks.length > 0
    ? [...new Set(parentLinks
        .map((ref) => noteReferencePath(ref, findPath, notePath))
        .filter((resolved) => Boolean(resolved) && resolved !== notePath))]
    : [];
  const derivedCandidates = !report
    ? [
        ...stringList(frontmatter["molbio-derived-from"]),
        ...stringList(frontmatter["molbio-source-note"]),
        ...stringList(frontmatter.source_note),
        ...parentLinks,
      ]
    : [];
  const resolvedDerived = derivedCandidates
    .map((ref) => noteReferencePath(ref, findPath, notePath))
    .find((resolved) => Boolean(resolved) && resolved !== notePath);
  const importSourcePath = firstString(frontmatter.import_source_path);
  const safeImportSourcePath = importSourcePath && importSourcePath !== notePath ? importSourcePath : undefined;
  const importSource = firstString(frontmatter.import_source);
  const safeImportSource = importSource && importSource !== notePath ? importSource : undefined;
  const reportCandidates = report
    ? [
        ...stringList(frontmatter["molbio-source-note"]),
        ...stringList(frontmatter.source_note),
        ...stringList(frontmatter.source_plasmid),
      ]
    : [];
  const resolvedInput = report
    ? reportCandidates
        .map((ref) => noteReferencePath(ref, findPath, notePath))
        .find((resolved) => Boolean(resolved) && resolved !== notePath)
      ?? "Operation source"
    : safeImportSourcePath
      ?? resolvedDerived
      ?? safeImportSource
      ?? "GenBank import";
  const inputs = !report && resolvedParents.length > 1 && !safeImportSourcePath
    ? resolvedParents
    : undefined;
  const outputs = report
    ? [
        notePath,
        ...new Set(
          stringList(frontmatter.artifacts).filter((artifact) => {
            const resolvedArtifact = noteReferencePath(artifact, findPath, notePath);
            return artifact !== resolvedInput
              && resolvedArtifact !== resolvedInput
              && artifact !== notePath
              && resolvedArtifact !== notePath;
          }),
        ),
      ]
    : [notePath];
  return {
    operation,
    timestamp: parsedDate.timestamp,
    ...(parsedDate.dateOnly ? { dateOnly: parsedDate.dateOnly } : {}),
    input: resolvedInput,
    ...(inputs ? { inputs } : {}),
    outputs,
    notePath,
    report,
  };
}

/** Match a logged instant to the calendar day recorded in note frontmatter. */
export function noteOperationMatchesActivity(fact: NoteOperationFact, activityTime: string): boolean {
  const activityInstant = Date.parse(activityTime);
  if (!Number.isFinite(activityInstant)) return false;
  const noteDay = fact.dateOnly ?? localDate(fact.timestamp);
  return localDate(activityInstant) === noteDay;
}
