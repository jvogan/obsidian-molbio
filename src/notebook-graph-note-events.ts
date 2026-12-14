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

export function noteOperationFromFrontmatter(
  notePath: string,
  frontmatter: Record<string, unknown> | null | undefined,
  findPath?: NoteReferenceLookup,
): NoteOperationFact | null {
  if (!frontmatter) return null;
  const operation = firstString(frontmatter["molbio-operation"])
    ?? (frontmatter.type === "molbio-operation-report" ? firstString(frontmatter.operation) : undefined);
  const date = firstString(frontmatter.imported) ?? firstString(frontmatter.created);
  if (!operation || !date || !Number.isFinite(Date.parse(date))) return null;
  const report = frontmatter.type === "molbio-operation-report"
    || frontmatter["molbio-kind"] === "operation-report";
  const input = report
    ? firstString(frontmatter["molbio-source-note"])
      ?? firstString(frontmatter.source_note)
      ?? firstString(frontmatter.source_plasmid)
      ?? notePath
    : firstString(frontmatter.import_source_path)
      ?? firstString(frontmatter.import_source)
      ?? "GenBank import";
  const outputs = report ? [notePath, ...stringList(frontmatter.artifacts)] : [notePath];
  return {
    operation,
    timestamp: new Date(date).toISOString(),
    ...( /^\d{4}-\d{2}-\d{2}$/.test(date) ? { dateOnly: date } : {}),
    input: report ? noteReferencePath(input, findPath, notePath) : input,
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
