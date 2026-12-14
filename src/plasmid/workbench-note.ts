// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * workbench-note.ts - User-facing plasmid note helpers.
 *
 * The HTTP/MCP serializers intentionally keep their existing wire semantics.
 * These helpers are for UI create/import flows where notes should open as a
 * complete workbench: a linear sequence view plus a readable plasmid block.
 * Sequence-backed notes include a literal `sequence:` scalar; length-only
 * notes intentionally omit it until bases are known.
 */

import { parseDocument, isScalar } from "./yaml-browser";
import { serializePlasmidBody } from "./feature-yaml";
import { createMolBioId, ensurePlasmidFeatureIds } from "./identity";
import { plasmidFeatureCount } from "./display-features";
import type { Plasmid } from "./types";
import { appendGenBankArchive, isMultipartImportWarning, type GenBankArchive } from "./genbank-archive";
import { migrateMachineNoteProperties } from "../cloning-note-metadata";

const SUPPORTED_DNA_BASES = new Set([
  "A", "C", "G", "T", "N",
  "R", "Y", "S", "W", "K", "M", "B", "D", "H", "V",
]);

export interface SequenceCanonicalizationResult {
  /** Sequence after whitespace/digit stripping and upper-casing. */
  sequence: string;
  /**
   * @deprecated Valid IUPAC ambiguity bases are preserved, so this is always
   * zero. Retained for compatibility with callers compiled against the older
   * lossy canonicalizer.
   */
  replacementCount: number;
  /**
   * @deprecated Valid IUPAC ambiguity bases are preserved, so this is always
   * empty. Retained for compatibility with older callers.
   */
  replacementCounts: Record<string, number>;
  /** Non-IUPAC characters that still make the input invalid. */
  invalidChars: string[];
  /** Human-readable warning, or null when canonicalization is lossless. */
  warning: string | null;
}

export interface PlasmidCanonicalizationResult {
  plasmid: Plasmid;
  warnings: string[];
  errors: string[];
  sequence: SequenceCanonicalizationResult | null;
}

export interface WorkbenchNoteOptions {
  archive?: GenBankArchive;
  source?: string;
  timestamp?: string;
  mode?: "created" | "imported";
  sourceNoteName?: string;
  parentNoteNames?: string[];
  sequenceWarnings?: string[];
  /** Parser diagnostics retained as escaped prose, never as exportable annotations. */
  importWarnings?: string[];
  /**
   * Informational, non-alarming notes about the plasmid (e.g. sample/onboarding
   * descriptions). Rendered as plain intro prose under the title — NOT under the
   * "Sequence warning:" header, which is reserved for genuine caveats.
   */
  aboutNotes?: string[];
  metadataMode?: "minimal" | "rich";
  extraFrontmatter?: Record<string, unknown>;
}

/**
 * Canonicalize DNA for user-facing note creation.
 *
 * The canonical storage alphabet is the full DNA IUPAC alphabet:
 * A/C/G/T/N/R/Y/S/W/K/M/B/D/H/V. Ambiguity codes are biological data, so
 * canonicalization preserves them exactly. Operations that require concrete
 * bases must reject or warn at their own boundary instead of weakening the
 * source sequence here.
 *
 * Non-IUPAC characters are reported as errors and left for the caller to
 * reject without mutating the user's original input field.
 */
export function canonicalizeWorkbenchSequence(raw: string): SequenceCanonicalizationResult {
  const cleaned = raw.replace(/[\s\d]/g, "").toUpperCase();
  const invalid = new Set<string>();
  let sequence = "";

  for (const ch of cleaned) {
    if (SUPPORTED_DNA_BASES.has(ch)) {
      sequence += ch;
    } else {
      sequence += ch;
      invalid.add(ch);
    }
  }

  return {
    sequence,
    replacementCount: 0,
    replacementCounts: {},
    invalidChars: [...invalid].sort(),
    warning: null,
  };
}

/**
 * Canonicalize the sequence on a parsed plasmid while preserving all other
 * fields. Returns errors instead of throwing so import modals can leave the
 * user's pasted/file input untouched on failure.
 */
export function canonicalizeWorkbenchPlasmidSequence(
  plasmid: Plasmid,
  label = "Sequence",
): PlasmidCanonicalizationResult {
  if (!plasmid.sequence) {
    return { plasmid, warnings: [], errors: [], sequence: null };
  }

  const seq = canonicalizeWorkbenchSequence(plasmid.sequence);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (seq.invalidChars.length > 0) {
    errors.push(
      `${label} contains unsupported non-IUPAC character${seq.invalidChars.length === 1 ? "" : "s"}: ${seq.invalidChars.join(", ")}.`,
    );
  }
  if (seq.sequence.length !== plasmid.length) {
    errors.push(
      `${label} length (${seq.sequence.length.toLocaleString()} bp) does not match plasmid length (${plasmid.length.toLocaleString()} bp).`,
    );
  }
  if (seq.warning) warnings.push(`${label}: ${seq.warning}`);

  if (errors.length > 0) {
    return { plasmid, warnings, errors, sequence: seq };
  }

  return {
    plasmid: { ...plasmid, sequence: seq.sequence },
    warnings,
    errors,
    sequence: seq,
  };
}

/**
 * Build a complete workbench note: frontmatter, the canonical `plasmid`
 * block, a `sequence` view block, and a compact provenance section.
 */
export function buildWorkbenchPlasmidNote(
  plasmid: Plasmid,
  opts: WorkbenchNoteOptions = {},
): string {
  const normalized = ensurePlasmidFeatureIds({
    ...plasmid,
    id: plasmid.id ?? createMolBioId("mbp"),
  });
  const now = opts.timestamp ?? localDate();
  const source = opts.source ?? (opts.mode === "created" ? "MolBio create plasmid" : "MolBio import");
  const mode = opts.mode ?? "imported";
  const opKey = operationKey(source, mode);
  const summaryPrefix = mode === "created"
    ? `Created via ${source}`
    : `Imported from ${source}`;
  const dateKey = mode === "created" ? "created" : "imported";
  const parentNotes = uniqueStrings([
    ...(opts.sourceNoteName ? [opts.sourceNoteName] : []),
    ...(opts.parentNoteNames ?? []),
  ]);
  const richMetadata = opts.metadataMode === "rich";
  const frontmatter = [
    "---",
    // Put the few properties people use ahead of machine identity and provenance.
    `name: ${yamlQuote(normalized.name)}`,
    `${dateKey}: ${now}`,
    "molbio-kind: plasmid",
    `molbio-length: ${normalized.length}`,
    `molbio-topology: ${normalized.topology}`,
    `molbio-has-sequence: ${Boolean(normalized.sequence)}`,
    // Emit canonical PARENT/DERIVED keys regardless of metadata
    // mode, so writers that never set rich mode (such as plasmid-view's
    // drag/drop importers) still record plasmid lineage on creation. The keys below are the
    // canonical write keys defined in src/molbio-relation-keys.ts.
    ...(parentNotes.length > 0 ? [yamlList("molbio-parent-notes", parentNotes.map(noteLink))] : []),
    ...(opts.sourceNoteName ? [`molbio-derived-from: ${yamlQuote(noteLink(opts.sourceNoteName))}`] : []),
    `molbio_id: ${yamlQuote(normalized.id ?? createMolBioId("mbp"))}`,
    ...(richMetadata ? [`molbio-operation: ${yamlQuote(opKey)}`] : []),
    ...frontmatterLines(opts.extraFrontmatter ?? {}),
    "cssclasses:",
    "  - molbio-workbench-note",
    "---",
  ].join("\n");

  // No body summary: a one-line "N features"
  // snapshot built at create-time would go stale after feature
  // edits (Find ORFs → Add all still showing "0 features"). Properties
  // panel + frontmatter are the source of truth.
  // Note: the "## Review" section below (Feature carryover line) is left
  // intact — it is a create-time provenance record, not a live snapshot.

  const aboutLines = (opts.aboutNotes ?? []).filter((w) => w.trim().length > 0);
  const warningLines = (opts.sequenceWarnings ?? []).filter((w) => w.trim().length > 0);
  const warnings = warningLines.length > 0
    ? ["Sequence warning:", ...warningLines.map((w) => `- ${w}`)]
    : [];
  // The first line contains the original location and reason; omit parser
  // source/caret excerpts to keep this durable disclosure compact.
  const importWarningLines = (opts.importWarnings ?? [])
    .filter((warning) => !opts.archive || !isMultipartImportWarning(warning))
    .map((warning) => warning.split(/\r?\n/)[0].trim())
    .filter(Boolean);
  const importNotes = importWarningLines.length > 0
    ? [
      "## Import notes",
      "",
      ...importWarningLines.map((warning) => `- ${escapeImportDiagnostic(warning)}`),
      ...(importWarningLines.some((warning) => /^Skipped (?:feature|malformed FEATURES line)|^FEATURES .*not imported/.test(warning))
        ? ["", "Unsupported annotations were omitted, so a GenBank export of this note is incomplete."]
        : []),
    ]
    : [];

  const derivedFrom = parentNotes.length > 0
    ? [`Derived from ${parentNotes.map(noteLink).join(", ")}.`]
    : [];
  const featureCount = plasmidFeatureCount(normalized);
  const review = [
    "## Review",
    "",
    ...(source === opKey ? [] : [`- Source: ${source}`]),
    `- Operation: ${opKey}`,
    `- Output length: ${normalized.length.toLocaleString()} bp`,
    `- Feature carryover: ${featureCount} feature${featureCount === 1 ? "" : "s"}`,
    ...(normalized.multipart?.features.length ? [`- Multipart annotations: ${normalized.multipart.features.length}`] : []),
    `- Provenance: ${mode}`,
    ...(!normalized.sequence
      ? ["- Next: no sequence yet; add bases before sequence-level operations."]
      : []),
  ];

  const note = [
    frontmatter,
    "",
    `# ${normalized.name}`,
    "",
    ...derivedFrom,
    ...(aboutLines.length > 0 ? ["", aboutLines.join("\n\n")] : []),
    ...(warnings.length > 0 ? ["", ...warnings] : []),
    "",
    plasmidCodeBlock(normalized),
    "",
    sequenceViewBlock(normalized),
    "",
    ...(importNotes.length > 0 ? [...importNotes, ""] : []),
    ...review,
    "",
  ].join("\n");
  return appendGenBankArchive(migrateMachineNoteProperties(note).source, opts.archive);
}

function escapeImportDiagnostic(text: string): string {
  // Entities prevent source locations from becoming Markdown, wikilinks,
  // HTML, or code fences when an imported record contains hostile text.
  return text.replace(/[&<>"'\\`*_{}\[\]~|$=%]/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function formatSequenceImportWarnings(warnings: string[]): string {
  const filtered = warnings.filter((w) => w.trim().length > 0);
  if (filtered.length === 0) return "";
  if (filtered.length === 1) return filtered[0];
  return `${filtered.length} sequence warnings: ${filtered.join(" ")}`;
}

/**
 * Keep the identity fields of a generated plasmid note with its file name.
 * Only fields that still equal the old file name follow the rename: a block
 * name the user set to something else is theirs and stays as written.
 */
export function renameWorkbenchPlasmidIdentity(source: string, oldName: string, newName: string): string {
  if (!source.includes("```plasmid")) return source;
  const lines = source.split("\n");
  let inFrontmatter = lines[0] === "---";
  let fence: "plasmid" | "sequence" | null = null;
  let archiveFence: RegExp | null = null;
  let changed = false;
  const scalar = (line: string, key: string): unknown => {
    const doc = parseDocument(line.slice(key.length + 1).trim());
    return doc.errors.length === 0 && isScalar(doc.contents) ? doc.contents.value : undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFrontmatter) {
      if (i > 0 && /^(---|\.\.\.)\s*$/.test(line)) inFrontmatter = false;
      else if (/^name:\s*/.test(line) && scalar(line, "name") === oldName) {
        lines[i] = `name: ${yamlQuote(newName)}`;
        changed = true;
      }
      continue;
    }
    if (archiveFence) {
      if (archiveFence.test(line)) archiveFence = null;
      continue;
    }
    const archiveOpening = /^(`{3,}|~{3,})molbio-genbank-original[ \t]*\r?$/.exec(line);
    if (archiveOpening) {
      archiveFence = new RegExp(`^${archiveOpening[1][0]}{${archiveOpening[1].length},}[ \\t]*\\r?$`);
      continue;
    }
    if (line.startsWith("```plasmid")) { fence = "plasmid"; continue; }
    if (line.startsWith("```sequence")) { fence = "sequence"; continue; }
    if (line.startsWith("```") && fence) { fence = null; continue; }
    if (fence === "plasmid" && /^name:\s*/.test(line) && scalar(line, "name") === oldName) {
      lines[i] = `name: ${yamlQuote(newName)}`;
      changed = true;
    } else if (fence === "sequence" && /^plasmid:\s*/.test(line) && scalar(line, "plasmid") === oldName) {
      lines[i] = `plasmid: ${yamlQuote(newName)}`;
      changed = true;
    } else if (!fence && line === `# ${oldName}`) {
      lines[i] = `# ${newName}`;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : source;
}

function sequenceViewBlock(plasmid: Plasmid): string {
  return [
    "```sequence",
    `plasmid: ${yamlQuote(plasmid.name)}`,
    // The sequence block is embedded in the plasmid note it renders. Resolve
    // that note by identity, not by display name: biological names are not
    // unique and generated filenames may be sanitized independently.
    'source: "."',
    "wrap: 60",
    "complement: true",
    "```",
  ].join("\n");
}

/**
 * The `plasmid` block alone, as a new note writes it, for a note that has
 * none yet (a hand-written construct note). Front matter is left to the note.
 */
export function buildPlasmidBlockForNote(plasmid: Plasmid): string {
  return plasmidCodeBlock(ensurePlasmidFeatureIds(plasmid));
}

function plasmidCodeBlock(plasmid: Plasmid): string {
  const body = serializePlasmidBody(plasmid)
    .trimEnd()
    .replace(/^name: .*$/m, () => `name: ${yamlQuote(plasmid.name)}`);
  return [
    "```plasmid",
    body,
    "```",
  ].join("\n");
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function noteLink(path: string): string {
  return path.startsWith("[[") && path.endsWith("]]") ? path : `[[${path}]]`;
}

function yamlList(key: string, values: string[]): string {
  if (values.length === 0) return `${key}: []`;
  return [
    `${key}:`,
    ...values.map((value) => `  - ${yamlQuote(value)}`),
  ].join("\n");
}

function frontmatterLines(values: Record<string, unknown>): string[] {
  return Object.entries(values).flatMap(([key, value]) => yamlValueLines(key, value));
}

function yamlValueLines(key: string, value: unknown): string[] {
  if (Array.isArray(value)) {
    if (value.every(isPlainRecord)) return yamlRecordList(key, value);
    return yamlList(key, value.map((entry) => String(entry))).split("\n");
  }
  if (typeof value === "string") return [`${key}: ${yamlQuote(value)}`];
  if (typeof value === "number" || typeof value === "boolean") return [`${key}: ${value}`];
  if (value == null) return [`${key}: null`];
  return [`${key}: ${yamlQuote(JSON.stringify(value))}`];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function yamlRecordList(key: string, values: Record<string, unknown>[]): string[] {
  if (values.length === 0) return [`${key}: []`];
  const lines = [`${key}:`];
  for (const value of values) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    if (entries.length === 0) {
      lines.push("  - {}");
      continue;
    }
    const [firstKey, firstValue] = entries[0];
    lines.push(`  - ${firstKey}: ${yamlInlineValue(firstValue)}`);
    for (const [entryKey, entryValue] of entries.slice(1)) {
      lines.push(`    ${entryKey}: ${yamlInlineValue(entryValue)}`);
    }
  }
  return lines;
}

function yamlInlineValue(value: unknown): string {
  if (typeof value === "string") return yamlQuote(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value == null) return "null";
  return yamlQuote(JSON.stringify(value));
}

function operationKey(source: string, mode: WorkbenchNoteOptions["mode"]): string {
  const normalized = source
    .trim()
    .replace(/\s*\(.*/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || (mode === "created" ? "create-plasmid" : "import");
}
