/**
 * trace-note.ts - Durable notebook note builder for imported Sanger traces.
 *
 * These notes are intentionally lightweight: they preserve the raw trace path,
 * optional reference metadata, a short review summary, and clear next actions
 * so Notebook Home can treat trace evidence as a first-class record.
 */

import { createMolBioId } from "./identity";
import { cleanVaultPathReference } from "../note-references";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate, localDateTime } from "../util/local-date.ts";

/** The `source` label every Sanger import writes; Knowledge and Lineage read it as MolBio's own. */
export const TRACE_IMPORT_SOURCE = "MolBio trace import";

export interface TraceNotebookNoteInput {
  title: string;
  tracePath: string;
  sourceFilename: string;
  sampleName?: string;
  baseCallCount: number;
  meanQuality: number;
  channelCount: number;
  warnings?: string[];
  createdAt?: string;
  referenceName?: string;
  referenceId?: string;
  referencePath?: string;
}

export function buildTraceNotebookNote(input: TraceNotebookNoteInput): string {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const createdDate = localDate(createdAt);
  const molbioId = createMolBioId("mbp");
  const reviewLines = [
    `- Trace file: [[${input.tracePath}]]`,
    `- Reference: ${referenceLabel(input)}`,
    `- Base calls: ${input.baseCallCount.toLocaleString()}`,
    `- Mean Q: ${input.meanQuality.toFixed(1)}`,
    `- Channels: ${input.channelCount}`,
    `- Warnings: ${input.warnings?.length ? `${input.warnings.length} warning${input.warnings.length === 1 ? "" : "s"}` : "None"}`,
    "- Next: open the trace, confirm the reference plasmid, create a verification report, and review it in Notebook.",
  ];

  const lines: string[] = [
    "---",
    "type: trace",
    `source: ${JSON.stringify(TRACE_IMPORT_SOURCE)}`,
    `created: ${createdDate}`,
    `molbio_id: ${JSON.stringify(molbioId)}`,
    "molbio-kind: trace",
    "molbio-verification-status: unverified",
    `molbio-verification-trace: ${JSON.stringify(input.tracePath)}`,
    `molbio-verification-sample: ${JSON.stringify(input.sampleName?.trim() || input.title)}`,
    ...(input.referencePath || input.referenceName ? [`molbio-verification-reference: ${JSON.stringify(input.referencePath || input.referenceName)}`] : []),
    ...(input.referenceId ? [`molbio-verification-reference-id: ${JSON.stringify(input.referenceId)}`] : []),
    ...(input.referencePath ? [`sanger_compared_to: ${JSON.stringify(input.referencePath)}`] : []),
    ...(input.referencePath ? ["molbio-parent-notes:", `  - ${JSON.stringify(input.referencePath)}`] : []),
    ...(input.referenceId ? ["molbio-parent-ids:", `  - ${JSON.stringify(input.referenceId)}`] : []),
    "tags:",
    "  - molbio",
    "  - trace",
    "  - imported",
    "---",
    "",
    `# ${input.title}`,
    "",
    `Imported from \`${input.sourceFilename}\` on ${createdDate}.`,
    "",
    "## Review",
    "",
    ...reviewLines,
    "",
    "## Trace Summary",
    "",
    `- Trace sample: ${input.sampleName?.trim() || input.title}`,
    `- Trace file path: ${input.tracePath}`,
    "",
  ];

  if (input.warnings && input.warnings.length > 0) {
    lines.push("## Import Warnings", "");
    for (const warning of input.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }

  lines.push(
    "## Provenance",
    "",
    "- Source: MolBio trace import",
    "- Operation: import-ab1",
    `- Created at: ${localDateTime(new Date(createdAt))}`,
    `- Trace record id: ${molbioId}`,
    "",
  );

  return lines.join("\n");
}

/** Refresh only importer-owned fields, preserving the note's ID and user text. */
export function updateTraceNotebookNote(
  source: string,
  input: TraceNotebookNoteInput,
  options: { clearReference?: boolean } = {},
): string {
  const fresh = buildTraceNotebookNote(input);
  const [sourceHead, ...sourceBody] = source.split("\n---\n");
  const [freshHead] = fresh.split("\n---\n");
  if (!sourceBody.length || !sourceHead.startsWith("---\n")
    || !/^source: "MolBio trace import"$/m.test(sourceHead)) {
    throw new Error("This note was not created by Sanger import. Choose Keep both.");
  }
  let head = sourceHead;
  const fieldValue = (key: string): string | undefined => {
    const raw = sourceHead.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim();
    if (!raw) return undefined;
    try { return JSON.parse(raw) as string; } catch { return raw; }
  };
  // An explicit historical path owns only that exact parent. Fall back to a
  // unique name match only when no path was recorded; list order is not ownership.
  const parentLines = sourceHead.match(/^molbio-parent-notes:[ \t]*\n((?:[ \t]+-.*\n?)*)/m)?.[1] ?? "";
  const parents = parentLines.trim().split("\n").filter(Boolean).map((line) => {
    const raw = line.trim().replace(/^-\s*/, "");
    try { return JSON.parse(raw) as string; } catch { return raw; }
  });
  const review = sourceBody.join("\n---\n").split("## Review\n")[1]?.split(/\n## /)[0];
  const reviewPath = review?.match(/^- Reference: \[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/m)?.[1];
  const name = fieldValue("molbio-verification-reference");
  const referenceKey = (value: string): string => cleanVaultPathReference(value).replace(/\.md$/i, "");
  const matching = parents.filter((path) => referenceKey(path) === referenceKey(name ?? "") || referenceKey(path).split("/").pop() === name);
  const previousPath = fieldValue("sanger_compared_to")
    ?? reviewPath
    ?? (matching.length === 1 ? matching[0] : undefined);
  const previousId = fieldValue("molbio-verification-reference-id");
  const keys = [
    "molbio-verification-trace", "molbio-verification-sample",
    "molbio-verification-reference", "molbio-verification-reference-id",
    "molbio-parent-notes", "molbio-parent-ids",
  ];
  for (const key of keys) {
    const pattern = new RegExp(`^${key}:.*(?:\\n[ \\t]+-.*)*\\n?`, "m");
    let replacement = freshHead.match(pattern)?.[0] ?? "";
    if (!replacement && !options.clearReference) continue;
    if (key === "molbio-parent-notes" || key === "molbio-parent-ids") {
      const current = head.match(pattern)?.[0];
      if (current) {
        if (!new RegExp(`^${key}:\\s*\\n`).test(current)) {
          throw new Error("Trace note links use a custom format. Choose Keep both.");
        }
        const generatedValue = key === "molbio-parent-notes" ? previousPath : previousId;
        const newItem = replacement.trimEnd().split("\n")[1];
        const newReference = key === "molbio-parent-notes" && input.referencePath ? referenceKey(input.referencePath) : undefined;
        const extras = current.trimEnd().split("\n").slice(1).filter((line) => {
          const raw = line.trim().replace(/^-\s*/, "");
          let value = raw;
          try { value = JSON.parse(raw) as string; } catch { /* keep the original form */ }
          if (key === "molbio-parent-notes") {
            const target = referenceKey(value);
            return target !== (generatedValue ? referenceKey(generatedValue) : undefined) && target !== newReference;
          }
          return value !== generatedValue && line !== newItem;
        });
        const items = [...(newItem ? [newItem] : []), ...extras];
        replacement = items.length ? `${key}:\n${items.join("\n")}\n` : "";
      }
    }
    head = head.replace(pattern, "");
    if (replacement) head = `${head.trimEnd()}\n${replacement.trimEnd()}`;
  }
  if (input.referencePath || options.clearReference) {
    head = head.replace(/^sanger_compared_to:.*\n?/gm, "");
    if (input.referencePath) head = `${head.trimEnd()}\nsanger_compared_to: ${JSON.stringify(input.referencePath)}`;
  }
  let body = sourceBody.join("\n---\n");
  const freshBody = fresh.split("\n---\n").slice(1).join("\n---\n");
  for (const [section, prefix] of [
    ["", "Imported from "], ["## Review", "- Trace file: "],
    ["## Review", "- Reference: "], ["## Review", "- Base calls: "],
    ["## Review", "- Mean Q: "], ["## Review", "- Channels: "],
    ["## Review", "- Warnings: "], ["## Trace Summary", "- Trace sample: "],
    ["## Trace Summary", "- Trace file path: "],
  ]) {
    const next = freshBody.split("\n").find((line) => line.startsWith(prefix));
    if (!next) continue;
    const lines = body.split("\n");
    const start = section ? lines.indexOf(section) : 0;
    if (start < 0) continue;
    const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
    const index = lines.findIndex((line, offset) => offset > start && (end < 0 || offset < end) && line.startsWith(prefix));
    if (index >= 0) lines[index] = next;
    body = lines.join("\n");
  }
  return `${head.trimEnd()}\n---\n${body}`;
}

function referenceLabel(input: TraceNotebookNoteInput): string {
  if (input.referencePath) return `[[${input.referencePath}]]`;
  if (input.referenceName) return input.referenceName;
  return "Not linked yet";
}
