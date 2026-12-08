/**
 * fasta.ts — Minimal FASTA parser.
 *
 * Pure function, zero Obsidian imports. Handles:
 *   - Single and multi-record files (multiple > headers)
 *   - Multi-line sequences
 *   - Blank lines between records
 *   - Comment lines starting with ;
 *   - Mixed case (normalized to uppercase)
 *   - Whitespace and digit stripping (numbered FASTA style)
 *   - IUPAC extended bases (ACGTNRYSWKMBDHV)
 *
 * Never throws — errors are returned in the result object.
 */

import type { Plasmid, Topology } from "./types";
import { formatLinePointer } from "./parse-error";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface FastaRecord {
  /** Raw header line after '>'. */
  header: string;
  /** First-word identifier, or the display name from a MolBio export header. */
  name: string;
  /** Description (rest of header after first whitespace, or empty). */
  description: string;
  /** Concatenated sequence (uppercase, whitespace/digits stripped). */
  sequence: string;
}

/** Recognize the explicit display-name extension used by whole-plasmid exports. */
export function fastaMolbioDisplayName(header: string): string | undefined {
  return /^\S+ \[topology=(?:linear|circular)\] \[molbio-display-name\] (.+)$/i.exec(header)?.[1];
}

export interface FastaParseResult {
  ok: boolean;
  records: FastaRecord[];
  errors: string[];
  warnings: string[];
}

export interface FastaParseLimits {
  /** Maximum UTF-16 code units accepted before line splitting. */
  maxInputChars: number;
  /** Maximum number of records materialized from one input. */
  maxRecordCount: number;
  /** Maximum raw header length for one record. */
  maxHeaderChars: number;
}

export interface FastaParseOptions {
  limits?: Partial<FastaParseLimits>;
}

export const DEFAULT_FASTA_PARSE_LIMITS: Readonly<FastaParseLimits> = Object.freeze({
  maxInputChars: 64 * 1024 * 1024,
  maxRecordCount: 100_000,
  maxHeaderChars: 1 * 1024 * 1024,
});

// ────────────────────────────────────────────────────────────────────────────
// Parser
// ────────────────────────────────────────────────────────────────────────────

/** IUPAC nucleotide alphabet (standard + ambiguity codes). */
const IUPAC_RE = /^[ACGTNRYSWKMBDHV]+$/;
const NON_ASCII_RE = /[^\u0000-\u007F]/;

/**
 * Parse a FASTA-formatted string into records.
 * Handles: multi-record, multi-line sequences, blank lines, comment lines (;),
 * mixed case (normalizes to uppercase), whitespace/digit stripping.
 * Never throws — returns errors in the result.
 */
export function parseFasta(
  text: string,
  options: FastaParseOptions = {},
): FastaParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof text !== "string") {
    return {
      ok: false,
      records: [],
      errors: ["FASTA input must be a string."],
      warnings,
    };
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return {
      ok: false,
      records: [],
      errors: ["FASTA parse options must be a mapping."],
      warnings,
    };
  }
  if (
    options.limits !== undefined
    && (!options.limits || typeof options.limits !== "object" || Array.isArray(options.limits))
  ) {
    return {
      ok: false,
      records: [],
      errors: ["FASTA parse limits must be a mapping."],
      warnings,
    };
  }

  const limits = {
    ...DEFAULT_FASTA_PARSE_LIMITS,
    ...(options.limits ?? {}),
  };
  for (const key of ["maxInputChars", "maxRecordCount", "maxHeaderChars"] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      return {
        ok: false,
        records: [],
        errors: [`FASTA parse limit "${key}" must be a positive safe integer.`],
        warnings,
      };
    }
  }
  if (text.length > limits.maxInputChars) {
    return {
      ok: false,
      records: [],
      errors: [
        `FASTA input is ${text.length} characters; the import limit is ${limits.maxInputChars}.`,
      ],
      warnings,
    };
  }

  // Distinguish "truly empty" from "whitespace only" so the
  // user knows whether their paste arrived at all. A single "Empty input"
  // message would collapse both cases and offer no remediation hint;
  // pasted whitespace from copying out of a PDF or wrapped terminal session
  // would look identical to "I haven't pasted anything yet."
  if (!text) {
    return {
      ok: false,
      records: [],
      errors: [
        "Empty FASTA input. Paste a FASTA record (starting with '>name') " +
          "or choose a file from disk.",
      ],
      warnings,
    };
  }
  if (!text.trim()) {
    return {
      ok: false,
      records: [],
      errors: [
        "FASTA content is whitespace only — no header or sequence found. " +
          "Paste a record starting with '>name' followed by ACGT bases.",
      ],
      warnings,
    };
  }

  // Normalize line endings.
  // Text decoded from a UTF-8 file may retain U+FEFF at the beginning. It is
  // an encoding marker, not part of the first FASTA header.
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  // Check that there is at least one header line.
  const hasHeader = lines.some((l) => l.startsWith(">"));
  if (!hasHeader) {
    return {
      ok: false,
      records: [],
      errors: [
        "No FASTA header line found (expected a line starting with '>').\n" +
          formatLinePointer(lines, 1, 1),
      ],
      warnings,
    };
  }

  // ── Walk lines and group into records ─────────────────────────────────────
  interface RawRecord {
    header: string;
    seqLines: string[];
    seqLineNums: number[];
    headerLineNum: number;
  }

  const rawRecords: RawRecord[] = [];
  let current: RawRecord | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Comment lines are silently skipped.
    if (line.startsWith(";")) continue;

    if (line.startsWith(">")) {
      if (current) {
        if (rawRecords.length >= limits.maxRecordCount) {
          return {
            ok: false,
            records: [],
            errors: [
              `FASTA input contains more than ${limits.maxRecordCount} records; import was stopped before materializing the remainder.`,
            ],
            warnings,
          };
        }
        rawRecords.push(current);
      }
      current = { header: line.slice(1), seqLines: [], seqLineNums: [], headerLineNum: i + 1 };
    } else if (current) {
      // Blank lines inside a record are allowed (just skip).
      if (line.trim().length > 0) {
        current.seqLines.push(line);
        current.seqLineNums.push(i + 1);
      }
    }
    // Lines before the first header are ignored (tolerated).
  }
  if (current) {
    if (rawRecords.length >= limits.maxRecordCount) {
      return {
        ok: false,
        records: [],
        errors: [
          `FASTA input contains more than ${limits.maxRecordCount} records; import was stopped before materializing the remainder.`,
        ],
        warnings,
      };
    }
    rawRecords.push(current);
  }

  if (rawRecords.length === 0) {
    return {
      ok: false,
      records: [],
      errors: ["No valid FASTA records found."],
      warnings,
    };
  }

  // ── Convert raw records to FastaRecord objects ────────────────────────────
  const records: FastaRecord[] = [];
  for (const raw of rawRecords) {
    const header = raw.header;

    if (header.length > limits.maxHeaderChars) {
      errors.push(
        `Record at line ${raw.headerLineNum} has a ${header.length}-character header; the import limit is ${limits.maxHeaderChars}.`,
      );
      continue;
    }

    // Split header into name + description.
    const spaceIdx = header.search(/\s/);
    let name: string;
    let description: string;
    if (spaceIdx === -1) {
      name = header.trim();
      description = "";
    } else {
      name = header.slice(0, spaceIdx).trim();
      // NCBI Virus and Datasets write `>ACCESSION |Title`: the bar separates
      // fields and is not part of the description.
      description = header.slice(spaceIdx + 1).trim().replace(/^\|\s*/, "");
    }

    // Our whole-plasmid export uses an explicit extension so ordinary FASTA
    // descriptions continue to use the standard first-word identifier.
    const molbioName = fastaMolbioDisplayName(header);
    if (molbioName) {
      name = molbioName;
      description = "";
    }

    if (name.length === 0) {
      errors.push(
        `Record at line ${raw.headerLineNum} has an empty header name. `
          + "Add a non-whitespace identifier immediately after '>'.\n"
          + formatLinePointer(lines, raw.headerLineNum, 1),
      );
      continue;
    }

    const compact = raw.seqLines.join("").replace(/[\s\d]/g, "");

    if (compact.length === 0) {
      errors.push(
        `Record "${name || "(unnamed)"}" at line ${raw.headerLineNum} has an empty sequence.\n` +
          formatLinePointer(lines, raw.headerLineNum, 1),
      );
      continue;
    }

    // Unicode uppercase can turn an invalid symbol into valid ASCII residues.
    if (NON_ASCII_RE.test(compact)) {
      const position = findFirstInvalidSequenceChar(raw.seqLines, raw.seqLineNums, NON_ASCII_RE);
      errors.push(
        `Record "${name}" contains non-ASCII sequence characters.` +
          (position ? `\n${formatLinePointer(lines, position.line, position.column)}` : ""),
      );
      continue;
    }
    const sequence = compact.toUpperCase();

    // Warn on non-IUPAC characters but still include the record.
    if (!IUPAC_RE.test(sequence)) {
      const invalid = [...new Set(sequence.replace(/[ACGTNRYSWKMBDHV]/g, "").split(""))].join(", ");
      const firstInvalid = findFirstInvalidSequenceChar(raw.seqLines, raw.seqLineNums);
      warnings.push(
        `Record "${name}" contains non-IUPAC characters: ${invalid}. Sequence included as-is.` +
          (firstInvalid ? `\n${formatLinePointer(lines, firstInvalid.line, firstInvalid.column)}` : ""),
      );
    }

    records.push({ header, name, description, sequence });
  }

  // ok=true as long as at least one valid record was produced.
  // Errors/warnings for individual bad records are still reported.
  const ok = records.length > 0;

  return { ok, records, errors, warnings };
}

function findFirstInvalidSequenceChar(
  seqLines: string[],
  lineNums: number[],
  invalidCharacter = /[^ACGTNRYSWKMBDHVacgtnryswkmbdhv]/,
): { line: number; column: number } | null {
  for (let i = 0; i < seqLines.length; i++) {
    const line = seqLines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (/\s|\d/.test(ch)) continue;
      if (invalidCharacter.test(ch)) {
        return { line: lineNums[i] ?? i + 1, column: j + 1 };
      }
    }
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Converter: FastaRecord → Plasmid
// ────────────────────────────────────────────────────────────────────────────

/** FASTA has no topology field: a read or amplicon must not become a circular map by default. */
export const DEFAULT_FASTA_IMPORT_TOPOLOGY = "linear" as const;

/**
 * FASTA itself has no topology field. Read the explicit extension
 * `[topology=circular]` or `[topology=linear]` from a record header.
 */
export function fastaHeaderTopology(header: string): Topology | undefined {
  if (typeof header !== "string") return undefined;
  const match = /(?:^|\s)\[\s*topology\s*=\s*(circular|linear)\s*\](?=$|[\s;,])/i.exec(header);
  return match?.[1].toLowerCase() as Topology | undefined;
}

/** Topology shown in the FASTA file preview and import dialog. */
export function fastaPreviewHeaderTopology(record: Pick<FastaRecord, "header" | "description">): Topology | undefined {
  const tagged = fastaHeaderTopology(record.header);
  if (tagged !== undefined) return tagged;
  for (const match of record.description.matchAll(/\bcircular\b/gi)) {
    const before = record.description.slice(0, match.index);
    if (!/(?:non-\s*|\b(?:non|not)\s+)$/i.test(before)) return "circular";
  }
  return undefined;
}

/** Explicit caller choice wins, then the header extension, then linear. */
export function resolveFastaImportTopology(
  record: Pick<FastaRecord, "header">,
  explicit?: Topology,
): Topology {
  if (explicit !== undefined && explicit !== "linear" && explicit !== "circular") {
    throw new RangeError("FASTA topology override must be linear or circular.");
  }
  return explicit ?? fastaHeaderTopology(record.header) ?? DEFAULT_FASTA_IMPORT_TOPOLOGY;
}

/**
 * Convert a single FASTA record to a Plasmid object.
 * FASTA has no features or topology, so features=[] and topology is a parameter.
 */
export function fastaRecordToPlasmid(
  record: FastaRecord,
  topology: "circular" | "linear",
): Plasmid {
  if (topology !== "linear" && topology !== "circular") {
    throw new RangeError("FASTA plasmid conversion requires topology to be linear or circular.");
  }
  const name = record.name.trim();
  if (!name) {
    throw new RangeError("Cannot create a plasmid from a FASTA record with an empty name.");
  }
  if ([...name].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    );
  })) {
    throw new RangeError("Cannot create a plasmid from a FASTA record with control characters in its name.");
  }
  if (!IUPAC_RE.test(record.sequence)) {
    const invalid = [...new Set(record.sequence.replace(/[ACGTNRYSWKMBDHV]/g, "").split(""))]
      .filter(Boolean)
      .join(", ");
    throw new RangeError(
      `Cannot create plasmid "${name}": sequence must contain only uppercase DNA IUPAC characters` +
        `${invalid ? ` (invalid: ${invalid})` : ""}.`,
    );
  }
  return {
    name,
    length: record.sequence.length,
    topology,
    features: [],
    sequence: record.sequence,
  };
}
