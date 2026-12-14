/**
 * digest-report.ts - Pure builder for the saved restriction digest report.
 *
 * Reading order follows the bench: what was cut with what, the fragment table
 * (sizes, coordinates, ends), the gel, then the files. Machine evidence (the
 * structured JSON record) stays in the note but inside an Obsidian comment
 * block, and Properties keep only the canonical keys graph and review readers
 * use. No Obsidian dependency.
 */

import {
  frontmatterEntryValue,
  serializeFrontmatterEntries,
  type MolBioNotebookFrontmatterEntry,
} from "../notebook-schema";
import { migrateMachineNoteProperties } from "../cloning-note-metadata";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
import { buildOperationReportNotebook } from "./operation-report";
import type { ResultSourceRevision } from "../result-source-revision";

export interface DigestReportEndDetail {
  enzyme: string;
  overhangKind: "5prime" | "3prime" | "blunt";
  overhangLength: number;
  overhangSequence?: string;
  typeIIs: boolean;
  coincidentDetails?: DigestReportEndDetail[];
}

export interface DigestReportFragment {
  start: number;
  end: number;
  length: number;
  topology?: "linear" | "circular";
  endEnzymes?: { fivePrime: string | null; threePrime: string | null };
  endDetails?: { fivePrime: DigestReportEndDetail | null; threePrime: DigestReportEndDetail | null };
}

export interface DigestReportEnzyme {
  name: string;
  recognition?: string;
  siteCount?: number;
}

export interface DigestReportArtifact {
  path: string;
  label: string;
  kind: string;
  mime: string;
  /** Hex SHA-256 of the exact bytes written to `path`. */
  sha256?: string;
}

export interface DigestExportReportInput {
  /** Actor recorded by the save path; UI saves default to user. */
  by?: string;
  sourceRevision?: ResultSourceRevision;
  sourceName: string;
  sourceNotePath: string;
  sourceTopology?: "circular" | "linear";
  sourceLength?: number;
  enzymeNames: readonly string[];
  enzymes?: readonly DigestReportEnzyme[];
  methylationContext?: string;
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  methylationMode?: "sequence-only" | "substrate";
  methylationLabel?: string;
  fragments: readonly DigestReportFragment[];
  warnings?: readonly string[];
  /** Enzymes whose site holds an ambiguous template base (see the digest warning). */
  uncertainEnzymes?: readonly string[];
  /** Gel image generated for exactly these enzymes and this source revision. */
  gelImagePath?: string;
  gelImageDescription?: string;
  /** Legacy single-artifact form, used when `sessionArtifacts` is absent. */
  artifactPath?: string;
  artifactLabel?: string;
  artifactKind?: string;
  artifactMime?: string;
  sessionArtifacts?: readonly DigestReportArtifact[];
  isPrivate?: boolean;
  createdAt?: string;
  molbioId?: string;
}

/**
 * Keys a digest report does not write. Each is either a duplicate of a
 * canonical key that readers already accept (`operation`, `source_note`,
 * `source_plasmid`, `molbio-operation-inputs`), derivable from other values
 * (`molbio-artifact-kinds`, `molbio-evidence-count`), plain-notebook noise
 * (`molbio-notebook-schema`, `by`), or a false graph edge: `source` and
 * `molbio-derived-from` are relation keys, and their operation-name values
 * resolve to no note ("Missing:" nodes).
 */
const DIGEST_REPORT_OMITTED_KEYS = new Set([
  "source",
  "operation",
  "molbio-derived-from",
  "molbio-artifact-kinds",
  "molbio-notebook-schema",
  "molbio-evidence-count",
  "by",
  "source_plasmid",
  "source_note",
  "molbio-operation-inputs",
]);

const DIGEST_REPORT_KEY_ORDER = [
  "type",
  "molbio-kind",
  "molbio-operation",
  "molbio-operation-status",
  "created",
  "molbio_id",
  "molbio-source-note",
  "molbio-parent-notes",
  "molbio-parent-ids",
  "molbio-digest-enzymes",
  "artifacts",
  "private",
  "molbio-node-state",
  "molbio-review-badges",
  "cssclasses",
  "tags",
];

export const DIGEST_REPORT_METADATA_START = "<!-- molbio:digest-report-record:start -->";
export const DIGEST_REPORT_METADATA_END = "<!-- molbio:digest-report-record:end -->";

function formatBp(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

// A generated link keeps the full path with `.md`; an alias that repeats the
// target adds nothing.
function wikilink(path: string, label?: string): string {
  const target = path.replace(/[[\]|]/g, "");
  const display = label?.replace(/[[\]|]/g, "").trim();
  return display && display !== target ? `[[${target}|${display}]]` : `[[${target}]]`;
}

function fileLink(path: string, label?: string): string {
  const target = path.replace(/[[\]|]/g, "");
  const display = label?.replace(/[[\]|]/g, "").trim();
  return display ? `[[${target}|${display}]]` : `[[${target}]]`;
}

function tableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function endOptions(detail: DigestReportEndDetail | null | undefined): DigestReportEndDetail[] {
  if (!detail) return [];
  return detail.coincidentDetails?.length ? detail.coincidentDetails : [detail];
}

// Compact so the five-column fragment table fits Obsidian's 700 px readable
// line: "EcoRI · 5′ AATT". The overhang bases give its length; the length is
// written out only when the bases are unknown. A no-break space keeps the
// side with its bases, so a narrow pane wraps only after the "·".
function formatSingleEnd(detail: DigestReportEndDetail): string {
  const typeIIs = detail.typeIIs ? " (Type IIS)" : "";
  if (detail.overhangKind === "blunt" || detail.overhangLength === 0) {
    return `${detail.enzyme} · blunt${typeIIs}`;
  }
  const side = detail.overhangKind === "5prime" ? "5′" : "3′";
  const end = detail.overhangSequence ? `${side}\u00a0${detail.overhangSequence}` : `${side}, ${detail.overhangLength}\u00a0nt`;
  return `${detail.enzyme} · ${end}${typeIIs}`;
}

/** Human-readable fragment end: enzyme and the end it leaves. */
export function formatDigestReportEnd(
  detail: DigestReportEndDetail | null | undefined,
  fallbackEnzyme: string | null | undefined,
  fragment: Pick<DigestReportFragment, "topology">,
): string {
  const options = endOptions(detail);
  if (options.length === 0) {
    if (fallbackEnzyme) return fallbackEnzyme;
    return fragment.topology === "circular" ? "uncut (circular)" : "molecule end";
  }
  return options.map(formatSingleEnd).join(" / ");
}

function fragmentCoordinates(fragment: DigestReportFragment, sourceLength: number | undefined): string {
  if (fragment.topology === "circular") return sourceLength ? `1..${formatBp(sourceLength)} (uncut)` : "uncut";
  const range = `${formatBp(fragment.start)}..${formatBp(fragment.end)}`;
  return fragment.start > fragment.end ? `${range} (spans origin)` : range;
}

function shortRevision(revision: string | undefined): string | null {
  const hex = revision?.replace(/^sha256:/i, "").trim();
  return hex ? hex.slice(0, 12) : null;
}

function methylationLabel(context: string | undefined): string | null {
  if (!context || context === "unknown") return null;
  if (context === "dam-methylated") return "Dam-methylated DNA";
  if (context === "dam-unmethylated") return "Dam-free DNA";
  return context;
}

function joinHuman(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

function digestReportArtifacts(input: DigestExportReportInput): DigestReportArtifact[] {
  if (input.sessionArtifacts) return [...input.sessionArtifacts];
  if (!input.artifactPath) return [];
  return [{
    path: input.artifactPath,
    label: input.artifactLabel ?? input.artifactPath.split("/").pop() ?? input.artifactPath,
    kind: input.artifactKind ?? "file",
    mime: input.artifactMime ?? "application/octet-stream",
  }];
}

export function digestReportTitle(sourceName: string, enzymeNames: readonly string[]): string {
  return `${sourceName} · ${enzymeNames.length > 0 ? enzymeNames.join(" + ") : "no enzymes"} digest`;
}

function orderDigestFrontmatter(entries: readonly MolBioNotebookFrontmatterEntry[]): MolBioNotebookFrontmatterEntry[] {
  const kept = entries.filter((entry) => {
    if (DIGEST_REPORT_OMITTED_KEYS.has(entry.key)) return false;
    if (entry.key === "molbio-review-badges") {
      const value = frontmatterEntryValue(entry);
      return Array.isArray(value) && value.length > 0;
    }
    return true;
  });
  const rank = (key: string): number => {
    const index = DIGEST_REPORT_KEY_ORDER.indexOf(key);
    return index < 0 ? DIGEST_REPORT_KEY_ORDER.length : index;
  };
  return kept
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry.key) - rank(b.entry.key) || a.index - b.index)
    .map(({ entry }) => entry);
}

function fence(language: string, body: string): string[] {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((match) => match[0].length));
  const marker = "`".repeat(longest + 1);
  return [`${marker}${language}`, body.trimEnd(), marker];
}

/** The gel's note on fragments under 50 bp, which a standard agarose gel may not resolve; empty when there are none. */
export function digestSmallFragmentWarning(fragments: readonly { length: number }[]): string {
  const count = fragments.filter((fragment) => fragment.length < 50).length;
  return count ? `${count.toLocaleString()} fragment${count === 1 ? "" : "s"} under 50 bp may not resolve on a standard agarose gel.` : "";
}

/** Build the Markdown digest report for a saved result or an export. */
export function buildDigestExportReportNote(input: DigestExportReportInput): string {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const enzymeNames = [...input.enzymeNames];
  const artifacts = digestReportArtifacts(input);
  const fragments = input.fragments;
  // The report keeps the warning the gel showed.
  const warnings = [...input.warnings ?? [], digestSmallFragmentWarning(fragments)].filter((warning) => warning.trim());
  const sizes = [...fragments].map((fragment) => fragment.length);
  const summary = fragments.length > 0
    ? `${fragments.length} fragment${fragments.length === 1 ? "" : "s"}: ${sizes.map((size) => `${formatBp(size)} bp`).join(", ")}.`
    : "No fragments were generated.";

  const notebook = buildOperationReportNotebook({
    operationName: "restriction-digest",
    status: "succeeded",
    title: digestReportTitle(input.sourceName, enzymeNames),
    summary: `${enzymeNames.join(" + ") || "Selected enzymes"} digest of ${input.sourceName}. ${summary}`,
    source: "Restriction digest",
    by: input.by ?? "user",
    createdAt,
    subject: { name: input.sourceName, type: "plasmid", path: input.sourceNotePath },
    sourceNotePaths: [input.sourceNotePath],
    sourceRevision: input.sourceRevision,
    isPrivate: input.isPrivate,
    inputs: [
      ...enzymeNames.map((name) => ({ label: "Restriction enzyme", value: name })),
      ...(input.methylationContext ? [{ label: "Methylation context", value: input.methylationContext }] : []),
      ...(input.methylationMode ? [{ label: "Methylation mode", value: input.methylationMode }] : []),
      ...(input.hostMethylation ? [{ label: "Host methylation", value: JSON.stringify(input.hostMethylation) }] : []),
      ...(input.sourceTopology ? [{ label: "Source topology", value: input.sourceTopology }] : []),
      ...(input.sourceLength != null ? [{ label: "Source length", value: input.sourceLength, unit: "bp" }] : []),
    ],
    outputs: [
      { label: "Fragments", value: fragments.length },
      ...sizes.map((size, index) => ({ label: `Fragment ${index + 1}`, value: size, unit: "bp" })),
    ],
    artifacts: artifacts.map((artifact) => ({ ...artifact, private: input.isPrivate })),
    warnings,
    frontmatter: {
      ...(input.molbioId ? { molbio_id: input.molbioId } : {}),
      // Styles the fragment table: Obsidian gives every column a 6ch minimum,
      // which made the one-digit "#" column 64 px wide.
      cssclasses: ["molbio-digest-report"],
      "molbio-digest-enzymes": enzymeNames,
      "molbio-digest-fragments": fragments.map((fragment) => ({
        start: fragment.start,
        end: fragment.end,
        length: fragment.length,
      })),
    },
  });
  const structured = notebook.cells.find((cell) => cell.title === "Structured report");

  const lines: string[] = [];
  lines.push("---");
  lines.push(...serializeFrontmatterEntries(orderDigestFrontmatter(notebook.frontmatter)).trimEnd().split("\n"));
  lines.push("---");
  lines.push("");
  lines.push(`# ${digestReportTitle(input.sourceName, enzymeNames)}`);
  lines.push("");

  const sourceFacts = [
    input.sourceTopology ? input.sourceTopology : null,
    input.sourceLength != null ? `${formatBp(input.sourceLength)} bp` : null,
  ].filter((part): part is string => part != null);
  // A recorded 0-site enzyme does not cut; one whose only site holds an
  // ambiguous base "may cut" (see the warning).
  const sites = (name: string) => input.enzymes?.find((enzyme) => enzyme.name === name)?.siteCount;
  const maybe = enzymeNames.filter((name) => !sites(name) && input.uncertainEnzymes?.includes(name));
  const uncut = enzymeNames.filter((name) => sites(name) === 0 && !maybe.includes(name));
  const cutters = enzymeNames.filter((name) => !uncut.includes(name) && !maybe.includes(name));
  const clauses = [
    uncut.length ? `${joinHuman(uncut)} ${uncut.length === 1 ? "does" : "do"} not cut` : "",
    maybe.length ? `${joinHuman(maybe)} may cut` : "",
  ].filter(Boolean);
  const source = `${wikilink(input.sourceNotePath, input.sourceName)}${sourceFacts.length > 0 ? ` (${sourceFacts.join(", ")})` : ""}`;
  lines.push(cutters.length || !clauses.length
    ? [`${cutters.length ? joinHuman(cutters) : "The selected enzymes"} cut ${source} into ${summary.charAt(0).toLowerCase()}${summary.slice(1)}`,
      ...clauses.map((clause) => `${clause} it.`)].join(" ")
    : [`${clauses[0]} ${source}.`, ...clauses.slice(1).map((clause) => `${clause} it.`), summary].join(" "));
  lines.push("");

  const enzymeDetail = (input.enzymes && input.enzymes.length > 0
    ? input.enzymes
    : enzymeNames.map((name) => ({ name } as DigestReportEnzyme)))
    .map((enzyme) => {
      const facts = [
        enzyme.recognition ? enzyme.recognition : null,
        enzyme.siteCount != null ? `${enzyme.siteCount} site${enzyme.siteCount === 1 ? "" : "s"}` : null,
      ].filter((part): part is string => part != null);
      return facts.length > 0 ? `${enzyme.name} (${facts.join(", ")})` : enzyme.name;
    });
  lines.push(`- Enzymes: ${enzymeDetail.join(" · ") || "none"}`);
  const methylation = methylationLabel(input.methylationContext);
  if (methylation) lines.push(`- Methylation: ${methylation}`);
  if (input.methylationLabel) lines.push(`- Simulation mode: ${input.methylationLabel}`);
  const revision = shortRevision(input.sourceRevision?.revision);
  lines.push(`- Computed: ${localDate(createdAt)}${revision ? ` from source revision \`${revision}\`` : ""}`);
  lines.push("");

  if (warnings.length) {
    lines.push("> [!warning] Review before use");
    for (const warning of warnings) lines.push(`> - ${warning.trim()}`);
    lines.push("");
  }

  lines.push("## Fragments");
  lines.push("");
  if (fragments.length === 0) {
    lines.push("No fragments were generated.");
  } else {
    lines.push("| # | Size (bp) | Coordinates | Left end | Right end |");
    lines.push("| ---: | ---: | --- | --- | --- |");
    fragments.forEach((fragment, index) => {
      lines.push(`| ${[
        String(index + 1),
        formatBp(fragment.length),
        fragmentCoordinates(fragment, input.sourceLength),
        formatDigestReportEnd(fragment.endDetails?.fivePrime, fragment.endEnzymes?.fivePrime, fragment),
        formatDigestReportEnd(fragment.endDetails?.threePrime, fragment.endEnzymes?.threePrime, fragment),
      ].map(tableCell).join(" | ")} |`);
    });
  }
  lines.push("");

  if (input.gelImagePath) {
    lines.push("## Gel");
    lines.push("");
    lines.push(`![[${input.gelImagePath.replace(/[[\]|]/g, "")}|560]]`);
    lines.push("");
  }

  if (artifacts.length > 0) {
    lines.push("## Files");
    lines.push("");
    for (const artifact of artifacts) {
      const checksum = artifact.sha256 ? ` · SHA-256 \`${artifact.sha256.slice(0, 16)}…\`` : "";
      lines.push(`- ${fileLink(artifact.path, artifact.label)}${checksum}`);
    }
    lines.push("");
  }

  if (structured) {
    // Obsidian comment: kept for agents, export review, and audits; hidden
    // from reading view.
    lines.push(DIGEST_REPORT_METADATA_START);
    lines.push("%%");
    lines.push("## Structured report");
    lines.push("");
    lines.push(...fence(structured.language || "json", structured.body));
    lines.push("%%");
    lines.push(DIGEST_REPORT_METADATA_END);
    lines.push("");
  }

  return migrateMachineNoteProperties(lines.join("\n")).source;
}

/** Stable identity of one digest result: same source input, enzymes, and methylation. */
export function digestResultKey(input: {
  sourcePath: string;
  sourceRevision: string;
  enzymeNames: readonly string[];
  methylationContext: string;
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  methylationMode?: "sequence-only" | "substrate";
}): string {
  return JSON.stringify([
    input.sourcePath,
    input.sourceRevision,
    [...input.enzymeNames].sort((a, b) => a.localeCompare(b)),
    input.methylationContext,
    input.hostMethylation?.dam ?? null,
    input.hostMethylation?.dcm ?? null,
    input.methylationMode ?? null,
  ]);
}
