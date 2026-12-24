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
  // A bare "YYYY-MM-DD" time is that calendar day, not UTC midnight read locally.
  return (activityDateOnly(activityTime) ?? localDate(activityInstant)) === noteDay;
}

/**
 * Compact an operation or activity slug into the provenance kind bucket used
 * by every timeline collector, so similar actions share one filter chip
 * (export-genbank, export-fasta and export-feature-table-csv are all "export").
 */
export function normalizeProvenanceKind(action: string): string {
  const slug = action.toLowerCase().trim();
  if (slug.startsWith("export-")) return "export";
  if (slug.startsWith("import-")) return "import";
  if (slug.startsWith("create-")) return "create";
  if (slug.startsWith("review-")) return "review";
  if (slug.includes("annotate")) return "annotate";
  if (slug.includes("digest")) return "digest";
  if (slug.includes("ligation")) return "ligation";
  if (slug.includes("pcr")) return "pcr";
  if (slug.includes("assembly") || slug.includes("gibson") || slug.includes("golden")) return "assembly";
  if (slug.includes("verify") || slug.includes("verification")) return "verify";
  if (slug.includes("primer")) return "primer";
  if (slug.includes("rename")) return "rename";
  if (slug.includes("delete")) return "delete";
  if (slug.includes("edit")) return "edit";
  return slug || "other";
}

/** The calendar day an activity entry records when its time is a bare `YYYY-MM-DD`. */
export function activityDateOnly(time: unknown): string | undefined {
  return typeof time === "string" && /^\d{4}-\d{2}-\d{2}$/.test(time.trim()) ? time.trim() : undefined;
}

/** The parts of an activity entry that decide whether it already records a note's operation. */
export interface NoteOperationActivityEntry {
  action: string;
  time: string;
  metadata?: {
    operationId?: unknown;
    outputNotePath?: unknown;
    reportPath?: unknown;
    fullOutputName?: unknown;
  } | null;
}

/** A timeline event rebuilt from a note's operation properties. */
export interface NotePropertyProvenanceEvent {
  id: string;
  timestamp: number;
  /** Calendar day from a date-only `imported` or `created` property. */
  dateOnly?: string;
  kind: string;
  notePath: string;
  /** The note's `by`, else "user", the author an activity entry gets when it names none. */
  actor: string;
  summary: string;
  artifacts: string[];
  source: "from note properties";
}

function normalizeOperationSlug(value: string): string {
  return value.toLowerCase().trim().replace(/[\s_]+/g, "-");
}

function sameOperationForDedupe(entryAction: string, factOperation: string): boolean {
  const entrySlug = normalizeOperationSlug(entryAction);
  const factSlug = normalizeOperationSlug(factOperation);
  if (!entrySlug || !factSlug) return false;
  if (entrySlug === factSlug) return true;
  // Allow a coarse bucket (such as "assembly" vs "gibson-assembly" or "digest"
  // vs "simulate-digest") only when one side is the coarse bucket itself, never
  // when both sides name distinct specific operations (e.g. "import-fasta" vs "import-genbank").
  const entryKind = normalizeProvenanceKind(entrySlug);
  const factKind = normalizeProvenanceKind(factSlug);
  if (entryKind !== factKind) return false;
  return entrySlug === entryKind || factSlug === factKind;
}

function metadataString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function entryDuplicatesNoteOperation(
  entry: NoteOperationActivityEntry,
  fact: NoteOperationFact,
  file: { path: string; basename: string },
): boolean {
  if (!sameOperationForDedupe(entry.action, fact.operation)) return false;
  const outputNotePath = metadataString(entry.metadata?.outputNotePath);
  const reportPath = metadataString(entry.metadata?.reportPath);
  const fullOutputName = metadataString(entry.metadata?.fullOutputName);
  if (fact.report) {
    const factOutputs = new Set(fact.outputs);
    const matchesOutput = (candidate: string): boolean => candidate === file.path || factOutputs.has(candidate);
    // Both paths, when given, must name this report's outputs: a matching
    // report path does not hide an output path that names another note.
    if (reportPath && !matchesOutput(reportPath)) return false;
    if (outputNotePath && !matchesOutput(outputNotePath)) return false;
    if (reportPath || outputNotePath) return true;
    if (fullOutputName) {
      return fullOutputName === file.basename
        || fact.outputs.some((out) => {
          const base = out.split("/").pop() ?? out;
          return out === fullOutputName || base === fullOutputName || base.replace(/\.md$/i, "") === fullOutputName;
        });
    }
    return true;
  }
  if (reportPath && reportPath !== file.path) return false;
  if (outputNotePath) return outputNotePath === file.path;
  if (fullOutputName) return fullOutputName === file.basename;
  return true;
}

/**
 * True when a save entry's action and operation id are the ones that create a
 * note with this `molbio-operation`. Cloning saves log their own action under
 * a name the note does not use:
 * - PCR: "pcr-product" with id "pcr"; the agent bridge names the note
 *   "simulate-pcr", the PCR dialog "virtual-pcr-from-<template>".
 * - Gateway: "assembly" with id "gateway-bp" or "gateway-lr"; the bridge names
 *   the note "gateway-reaction", the Gateway dialog names it by the id itself.
 * - Site-directed mutagenesis through the bridge: "create-plasmid" with id
 *   "sdm" for a note named "site-directed-mutagenesis".
 * Gibson, Golden Gate, ligation and digest saves already repeat the note's
 * operation and need no entry here. Exports, reviews, primer design and other
 * later work on the product never count.
 */
function saveCreatesNoteOperation(action: string, operationId: string, noteOperation: string): boolean {
  const savedAction = normalizeOperationSlug(action);
  const id = normalizeOperationSlug(operationId);
  const operation = normalizeOperationSlug(noteOperation);
  if (savedAction === "pcr-product" && id === "pcr") {
    return operation === "simulate-pcr" || operation === "pcr"
      || operation === "virtual-pcr" || operation.startsWith("virtual-pcr-");
  }
  if (savedAction === "assembly" && (id === "gateway-bp" || id === "gateway-lr")) {
    return operation === "gateway-reaction" || operation === id;
  }
  if (savedAction === "create-plasmid" && id === "sdm") return operation === "site-directed-mutagenesis";
  return false;
}

/**
 * True when an activity entry is the save record of the operation that created
 * this note: its action and operation id are a save of the note's own
 * `molbio-operation` (see {@link saveCreatesNoteOperation}), and it names no
 * other output.
 */
function entryRecordsNoteCreation(
  entry: NoteOperationActivityEntry,
  fact: NoteOperationFact,
  file: { path: string; basename: string },
): boolean {
  const operationId = metadataString(entry.metadata?.operationId);
  if (!operationId || !saveCreatesNoteOperation(entry.action, operationId, fact.operation)) return false;
  const outputNotePath = metadataString(entry.metadata?.outputNotePath);
  const reportPath = metadataString(entry.metadata?.reportPath);
  const fullOutputName = metadataString(entry.metadata?.fullOutputName);
  if (reportPath && reportPath !== file.path) return false;
  // An exact output path decides; after a name collision the note is saved as
  // "PCR result-2.md" while the requested name stays "PCR result".
  if (outputNotePath) return outputNotePath === file.path;
  if (fullOutputName) return fullOutputName === file.basename;
  return true;
}

/**
 * True when the note-property event of this note depends on other notes: an
 * operation report lists its artifacts after resolving its source and
 * artifact links, so creating, deleting or renaming a linked note can change it.
 */
export function notePropertyEventResolvesLinks(frontmatter: Record<string, unknown> | null | undefined): boolean {
  return frontmatter?.type === "molbio-operation-report" || frontmatter?.["molbio-kind"] === "operation-report";
}

/**
 * True when an activity entry logs the same operation that the note's
 * properties name, for this note, on the note's day.
 */
export function activityEntryRepeatsNoteOperation(
  entry: NoteOperationActivityEntry,
  fact: NoteOperationFact,
  file: { path: string; basename: string },
): boolean {
  return entryDuplicatesNoteOperation(entry, fact, file) && noteOperationMatchesActivity(fact, entry.time);
}

/**
 * True when an activity entry already records the operation that the note's
 * properties describe: it repeats that operation, or, for a note dated by
 * `created` (not `imported`) that is not a report, it is the same-day save
 * of that operation's product.
 */
export function activityEntryRecordsNoteOperation(
  entry: NoteOperationActivityEntry,
  fact: NoteOperationFact,
  file: { path: string; basename: string },
  frontmatter: Record<string, unknown> | null | undefined,
): boolean {
  if (activityEntryRepeatsNoteOperation(entry, fact, file)) return true;
  const createdByOperation = !fact.report && parseFrontmatterDate(frontmatter?.imported) === null;
  return createdByOperation && entryRecordsNoteCreation(entry, fact, file) && noteOperationMatchesActivity(fact, entry.time);
}

/**
 * Build the timeline event that a note's operation properties describe
 * (`molbio-operation` with `imported` or `created`, or an operation report),
 * unless one of the note's activity entries already records that operation on
 * the same day. The standalone timeline, the Operations Sankey, the graph
 * snapshot and its per-file deltas all call this, so a person and an agent see
 * the same events.
 */
export function notePropertyProvenanceEvent(
  file: { path: string; basename: string },
  frontmatter: Record<string, unknown> | null | undefined,
  entries: readonly NoteOperationActivityEntry[],
  findPath?: NoteReferenceLookup,
): NotePropertyProvenanceEvent | null {
  const fact = noteOperationFromFrontmatter(file.path, frontmatter, findPath);
  return fact ? notePropertyProvenanceEventFromFact(file, fact, frontmatter, entries) : null;
}

/** {@link notePropertyProvenanceEvent} for a caller that already read the note's operation fact. */
export function notePropertyProvenanceEventFromFact(
  file: { path: string; basename: string },
  fact: NoteOperationFact,
  frontmatter: Record<string, unknown> | null | undefined,
  entries: readonly NoteOperationActivityEntry[],
): NotePropertyProvenanceEvent | null {
  if (entries.some((entry) => activityEntryRecordsNoteOperation(entry, fact, file, frontmatter))) return null;
  return {
    id: `note-property:${file.path}:${fact.operation}`,
    timestamp: Date.parse(fact.timestamp),
    ...(fact.dateOnly ? { dateOnly: fact.dateOnly } : {}),
    kind: normalizeProvenanceKind(fact.operation),
    notePath: file.path,
    actor: typeof frontmatter?.by === "string" && frontmatter.by.trim()
      ? frontmatter.by
      : "user",
    summary: `${fact.report ? "Operation report" : "Imported note"}: ${fact.operation}`,
    artifacts: fact.outputs,
    source: "from note properties",
  };
}
