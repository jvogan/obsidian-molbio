/**
 * msa-builder-parse.ts — File parsers for the MSA Builder modal.
 *
 * Pure module — no DOM, no Obsidian imports.
 * Dispatches by file extension to the appropriate parser and returns a
 * unified ParsedSequence, or throws with a descriptive "parse failed: …" message.
 */

import { parseAb1 } from "./ab1";
import type { Ab1ParseResult } from "./ab1";
import { parseFasta } from "./fasta";
import { parseGenBank } from "./genbank";
import { synthConsensus, synthConsensusAsync } from "./synth-consensus";
import { reverseComplement } from "./bio";
import { assignSangerMsaReadIds } from "./sanger-msa-read-identity";
import type { SangerSourceRevision } from "./sanger-source-revision";
import type { RawLayoutEntry, SangerMSAOptions, SangerTemplateReference } from "./sanger-msa";
import {
  MAX_SANGER_MSA_INLINE_READ_BP,
  MAX_SANGER_MSA_INLINE_TOTAL_BP,
  MAX_SANGER_MSA_READS,
} from "./sanger-msa";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type SequenceType = "AB1" | "FASTA" | "GenBank" | "SEQ" | "inventory";

export interface ParsedSequence {
  /** Stable row identity; independent of the display name and orientation. */
  id?: string;
  /** Display name (from header, sample name, or filename). */
  name: string;
  /** Called / raw DNA sequence, uppercase DNA IUPAC symbols. */
  sequence: string;
  /** Effective bases after an operator trim; used for anchor choice only. */
  effectiveSequence?: string;
  /** Phred quality scores, one per base. Empty array = no quality data. */
  quality: number[];
  /** Explicit orientation applied to the original sequence at alignment time. */
  manualStrand?: 1 | -1 | null;
  /** Existing viewer state retained when rebuilding an alignment. */
  layout?: Omit<RawLayoutEntry, "id" | "strand">;
  /** Source format badge. */
  type: SequenceType;
  /** Human-readable label for provenance display. */
  sourceLabel: string;
  /** Raw Ab1ParseResult when the file is an .ab1; undefined otherwise. */
  ab1Result?: Ab1ParseResult;
  /**
   * Raw .ab1 binary buffer for .ab1 inputs. Preserved by parseAb1File so the
   * MSA Builder can persist the file into the vault and emit a `file:` codeblock
   * entry — which lets the viewer reload the full trace channels at render time.
   *
   * Without this, .ab1 inputs would be flattened to inline `sequence:` reads and
   * the chromatogram strip beneath each row would render the "No chromatogram
   * data" placeholder.
   */
  rawBuffer?: ArrayBuffer;
  /**
   * Vault-relative path (e.g. `MSA/traces/read-01.ab1`) once the .ab1 binary has
   * been persisted to the vault. When set, the codeblock writer emits a
   * `- file: <path>` entry (kind: ab1) instead of inlining the sequence — which
   * preserves the trace channels for the chromatogram renderer.
   */
  vaultFilePath?: string;
  signalFingerprint?: string;
  untrusted?: boolean;
  sourcePath?: string;
  /** Path and exact bytes selected for an existing trace. */
  sourceRevision?: Pick<SangerSourceRevision, "path" | "revision" | "signalFingerprint" | "untrusted">;
}

// Multiple sequences parsed from a single file (FASTA with N records).
export type ParsedSequences = ParsedSequence[];

// ────────────────────────────────────────────────────────────────────────────
// Inventory picker
// ────────────────────────────────────────────────────────────────────────────

/**
 * Item picked from the Inventory modal in msa-pick mode.
 * name + id come from InventoryItem; sequence is resolved from frontmatter
 * by the picker modal before passing to the onPicked callback.
 */
export interface InventoryPickResult {
  name: string;
  id: string;
  sequence: string;
}

/**
 * Transform an inventory pick result into a ParsedSequence for the MSA
 * Builder read list. Normalises the sequence to uppercase with no whitespace.
 */
export function inventoryPickToMsaRead(result: InventoryPickResult): ParsedSequence {
  const displayName = result.name.trim() || result.id;
  return {
    name: displayName,
    // Inventory frontmatter is user-editable and does not necessarily pass
    // through the FASTA/AB1 parser. Apply the same alphabet boundary here so
    // the builder cannot persist a read that its own Sanger parser rejects.
    sequence: normalizeSequence(result.sequence, `inventory item ${displayName}`),
    quality: [],
    type: "inventory",
    sourceLabel: `inventory: ${displayName}`,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Per-file size limits (capacity guard)
// ────────────────────────────────────────────────────────────────────────────

export const MAX_FILE_BYTES = 1_000_000; // 1 MB hard cap

/** Thrown (as a message string) when a file exceeds the per-file byte limit. */
export class FileTooLargeError extends Error {
  constructor(filename: string, bytes: number) {
    super(
      `File too large (max 1 MB per sequence at the assembly stage): ${filename} is ${(bytes / 1024).toFixed(0)} KB`,
    );
    this.name = "FileTooLargeError";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/** Strip any directory path and return just the base filename. */
function basename(filename: string): string {
  return filename.replace(/.*[/\\]/, "");
}

/** Return the lowercase extension including the dot, or "" if none. */
function ext(filename: string): string {
  const base = basename(filename);
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot).toLowerCase();
}

/** Strip the extension from a filename to get a clean name. */
function stem(filename: string): string {
  const base = basename(filename);
  const dot = base.lastIndexOf(".");
  return dot === -1 ? base : base.slice(0, dot);
}

/** Normalize DNA to uppercase; reject non-IUPAC chars. */
function normalizeSequence(seq: string, context: string): string {
  const upper = seq.toUpperCase().replace(/\s/g, "");
  if (!/^[ACGTNRYSWKMBDHV]*$/.test(upper)) {
    const bad = upper.match(/[^ACGTNRYSWKMBDHV]/)?.[0] ?? "?";
    throw new Error(
      `parse failed: sequence contains invalid character '${bad}' in ${context}`,
    );
  }
  return upper;
}

// ────────────────────────────────────────────────────────────────────────────
// Format-specific parsers
// ────────────────────────────────────────────────────────────────────────────

function parseAb1File(
  filename: string,
  buffer: ArrayBuffer,
): ParsedSequences {
  const result = parseAb1(buffer);
  if (!result.ok || result.baseCalls.length === 0) {
    const reason = result.errors.length > 0 ? result.errors[0] : "no base calls";
    throw new Error(`parse failed: ${reason}`);
  }
  const seq = normalizeSequence(
    result.baseCalls.map((bc) => bc.base).join(""),
    filename,
  );
  const quality = result.baseCalls.map((bc) => bc.quality);
  const name = result.sampleName.trim() || stem(filename);
  return [
    {
      name,
      sequence: seq,
      quality,
      type: "AB1",
      sourceLabel: basename(filename),
      ab1Result: result,
      // Keep the raw binary so the modal can persist it into the
      // vault before writing the codeblock. The viewer reloads traces from
      // this file at render time.
      rawBuffer: buffer,
    },
  ];
}

function parseFastaFile(filename: string, text: string): ParsedSequences {
  const result = parseFasta(text);
  if (!result.ok || result.records.length === 0) {
    const reason = result.errors.length > 0 ? result.errors[0] : "no records";
    throw new Error(`parse failed: ${reason}`);
  }
  return result.records.map((rec) => ({
    name: rec.name || stem(filename),
    sequence: normalizeSequence(rec.sequence, filename),
    quality: [],
    type: "FASTA",
    sourceLabel: basename(filename),
  }));
}

function parseSeqFile(filename: string, text: string): ParsedSequences {
  // .seq files are raw sequence with no header — filename becomes the name.
  const cleaned = text.replace(/\s/g, "").toUpperCase();
  if (!cleaned) {
    throw new Error("parse failed: empty .seq file");
  }
  const seq = normalizeSequence(cleaned, filename);
  return [
    {
      name: stem(filename),
      sequence: seq,
      quality: [],
      type: "SEQ",
      sourceLabel: basename(filename),
    },
  ];
}

function parseGenBankFile(filename: string, text: string): ParsedSequences {
  const result = parseGenBank(text);
  if (!result.ok || !result.plasmid) {
    const reason = result.errors.length > 0 ? result.errors[0] : "invalid GenBank";
    throw new Error(`parse failed: ${reason}`);
  }
  const seq = result.plasmid.sequence;
  if (!seq) {
    throw new Error("parse failed: GenBank file has no ORIGIN sequence");
  }
  const normalized = normalizeSequence(seq, filename);
  return [
    {
      name: result.plasmid.name || stem(filename),
      sequence: normalized,
      quality: [],
      type: "GenBank",
      sourceLabel: basename(filename),
    },
  ];
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse a dropped File object into one or more ParsedSequences.
 *
 * Dispatches by extension:
 *   .ab1 / .abi  → binary AB1 parser
 *   .fasta / .fa / .fas / .fna → multi-record FASTA parser (may return N sequences)
 *   .seq         → raw sequence parser (single sequence, name from filename)
 *   .gb / .gbk / .genbank → GenBank ORIGIN extractor
 *
 * Throws with a descriptive "parse failed: …" message on any error.
 * Throws FileTooLargeError when the file exceeds MAX_FILE_BYTES.
 */
export async function parseDroppedFile(file: File): Promise<ParsedSequences> {
  if (file.size > MAX_FILE_BYTES) {
    throw new FileTooLargeError(file.name, file.size);
  }

  const extension = ext(file.name);

  switch (extension) {
    case ".ab1":
    case ".abi": {
      const buffer = await file.arrayBuffer();
      return parseAb1File(file.name, buffer);
    }

    case ".fasta":
    case ".fa":
    case ".fna":
    case ".fas": {
      const text = await file.text();
      return parseFastaFile(file.name, text);
    }

    case ".seq": {
      const text = await file.text();
      return parseSeqFile(file.name, text);
    }

    case ".gb":
    case ".gbk":
    case ".genbank": {
      const text = await file.text();
      return parseGenBankFile(file.name, text);
    }

    default:
      throw new Error(
        `parse failed: unsupported file type '${extension || "(no extension)"}'. ` +
          "Expected an AB1, nucleotide FASTA, SEQ, or GenBank file.",
      );
  }
}

/**
 * Parse a File from a raw ArrayBuffer (for .ab1) or string (text formats).
 * Used in tests where a real File object is not available.
 */
export function parseBufferAsAb1(
  filename: string,
  buffer: ArrayBuffer,
): ParsedSequences {
  return parseAb1File(filename, buffer);
}

export function parseTextAsFasta(
  filename: string,
  text: string,
): ParsedSequences {
  return parseFastaFile(filename, text);
}

export function parseTextAsSeq(
  filename: string,
  text: string,
): ParsedSequences {
  return parseSeqFile(filename, text);
}

export function parseTextAsGenBank(
  filename: string,
  text: string,
): ParsedSequences {
  return parseGenBankFile(filename, text);
}

// ────────────────────────────────────────────────────────────────────────────
// Codeblock writer
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the YAML content for a `molbio-sanger-msa` codeblock from a list of
 * ParsedSequences.  Produces `reads:` with inline entries (no vault paths
 * needed — the sequences are embedded directly).
 */
export function buildMsaCodeblock(sequences: ParsedSequence[]): string {
  if (sequences.length === 0) return "reads: []\n";

  const lines: string[] = ["reads:"];
  const ids = assignSangerMsaReadIds(sequences.map((seq) => ({ ...seq, file: seq.vaultFilePath })));
  for (const [index, seq] of sequences.entries()) {
    // JSON string literals are valid YAML quoted scalars. Always quote names
    // and paths: plain scalars such as `true`, `null`, `001`, `#read`, or a
    // path containing `: ` otherwise change type or truncate on round-trip.
    const safeName = JSON.stringify(seq.name);

    if (seq.vaultFilePath) {
      // Persisted .ab1 file — emit a vault-path reference so the
      // viewer reloads trace channels at render time (otherwise chromatograms
      // would be lost when an .ab1 is inlined as bare sequence).
      lines.push(`  - file: ${JSON.stringify(seq.vaultFilePath)}`);
      lines.push(`    name: ${safeName}`);
    } else {
      lines.push(`  - kind: inline`);
      lines.push(`    name: ${safeName}`);
      lines.push(`    sequence: ${seq.sequence}`);
    }
    lines.push(`    id: ${JSON.stringify(ids[index])}`);
  }
  appendReadLayout(lines, sequences, ids);
  return lines.join("\n") + "\n";
}

function appendReadLayout(lines: string[], sequences: ParsedSequence[], ids: string[]): void {
  const entries = sequences.flatMap((seq, index) => {
    const entry = { ...seq.layout, ...(seq.manualStrand === 1 || seq.manualStrand === -1 ? { strand: seq.manualStrand } : {}) };
    return Object.keys(entry).length ? [{ id: ids[index], ...entry }] : [];
  });
  if (!entries.length) return;
  lines.push("layout:");
  for (const entry of entries) {
    lines.push(`  - id: ${JSON.stringify(entry.id)}`);
    for (const [key, value] of Object.entries(entry)) {
      if (key !== "id" && value !== undefined) lines.push(`    ${key}: ${JSON.stringify(value)}`);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Capacity guard helpers
// ────────────────────────────────────────────────────────────────────────────

export const BULK_DROP_WARN_THRESHOLD = 50;   // files in a single drop
export const TOTAL_BP_SOFT_CAP = 500_000;    // 500 kbp (legacy build-time soft cap)

/** Read count soft cap: show warning at this threshold. */
export const READ_SOFT_CAP = 50;
/** Read count hard cap: block Build beyond this. */
export const READ_HARD_CAP = MAX_SANGER_MSA_READS;
/** Per-read sequence length hard cap (50 kbp). Block add at source level. */
export const PER_READ_BP_HARD_CAP = MAX_SANGER_MSA_INLINE_READ_BP;
/** Total bp build-time soft cap (1 Mbp): warn but allow. */
export const TOTAL_BP_SOFT_CAP_BUILD = 1_000_000;
/** Total bp hard cap (5 Mbp): block Build. */
export const TOTAL_BP_HARD_CAP = MAX_SANGER_MSA_INLINE_TOTAL_BP;
/** Reduced read cap applied on low-memory devices (< 4 GB or in iframe). */
export const DEVICE_MEMORY_READ_CAP = 100;

/** True if the number of files exceeds the bulk-drop warning threshold. */
export function exceedsBulkDropThreshold(count: number): boolean {
  return count > BULK_DROP_WARN_THRESHOLD;
}

/** True if total base pairs across all sequences exceeds the soft cap. */
export function exceedsBpCap(sequences: ParsedSequence[]): boolean {
  const total = sequences.reduce((sum, s) => sum + s.sequence.length, 0);
  return total > TOTAL_BP_SOFT_CAP;
}

/** Compute total bp for a list of sequences. */
export function totalBp(sequences: ParsedSequence[]): number {
  return sequences.reduce((sum, s) => sum + s.sequence.length, 0);
}

/** True if any sequence exceeds the per-read bp hard cap. Returns the first offender or null. */
export function findOversizedRead(sequences: ParsedSequence[]): ParsedSequence | null {
  return sequences.find(s => s.sequence.length > PER_READ_BP_HARD_CAP) ?? null;
}

/** True if total bp exceeds the build-time soft cap. */
export function exceedsTotalBpSoftCap(sequences: ParsedSequence[]): boolean {
  return totalBp(sequences) > TOTAL_BP_SOFT_CAP_BUILD;
}

/** True if total bp exceeds the build-time hard cap. */
export function exceedsTotalBpHardCap(sequences: ParsedSequence[]): boolean {
  return totalBp(sequences) > TOTAL_BP_HARD_CAP;
}

/**
 * Return the effective read count cap, taking device memory into account.
 * Falls back to READ_HARD_CAP if navigator.deviceMemory is unavailable.
 */
export function effectiveReadHardCap(): number {
  try {
    const mem = (navigator as unknown as Record<string, unknown>).deviceMemory as number | undefined;
    const inIframe = window.self !== window.top;
    if ((typeof mem === "number" && mem < 4) || inIframe) {
      return DEVICE_MEMORY_READ_CAP;
    }
  } catch {
    // Non-browser context (tests)
  }
  return READ_HARD_CAP;
}

// ────────────────────────────────────────────────────────────────────────────
// Anchor chooser types
// ────────────────────────────────────────────────────────────────────────────

/** How the MSA template is sourced. */
export type AnchorType = "none" | "read" | "synthesize" | "external";

export interface AnchorConfig {
  type: AnchorType;
  /** For type="read": the selected row, independent of its display name. */
  readId?: string;
  /** For type="read": name of the read to use as template anchor. */
  readName?: string;
  /** For type="external": the raw FASTA/sequence text (header lines will be stripped). */
  externalSeq?: string;
  /** For type="external": optional human-readable name for the template. */
  externalName?: string;
  /**
   * Vault path of the source note when the anchor came from the
   * Pick-from-vault flow. Populated by `MsaVaultPickerModal` from the
   * picked `IndexedSequence.notePath`. Used at MSA-note construction time
   * to forward-fill `built_against: <plasmidPath>` so the link exists from
   * the moment the MSA exists (rather than only after the user clicks
   * Mark Verified). Empty / undefined for anchor types that don't have a
   * vault source (read / synthesize / external-paste / none).
   */
  externalNotePath?: string;
  /** Exact source selected in the vault picker. */
  templateReference?: SangerTemplateReference;
  referenceFingerprint?: import("../vault-revision").VaultRevision;
}

// ────────────────────────────────────────────────────────────────────────────
// Synthesize template (majority-call from reads)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a majority-call consensus sequence from a set of reads.
 *
 * Algorithm:
 *  1. Longest read is the anchor.
 *  2. Each other read is aligned to the anchor via sliding-window offset.
 *  3. Majority-call is taken at each position; ties prefer anchor base.
 *  4. Uncovered positions emit 'N'.
 */
export function synthesizeTemplate(sequences: ParsedSequence[]): string {
  return synthConsensus(sequences.map(seq => synthesisRead(seq, seq.sequence)));
}

function synthesisRead(seq: ParsedSequence, sequence: string) {
  return { sequence: seq.manualStrand === -1 ? reverseComplement(sequence) : sequence,
    id: seq.id, sourceRevision: seq.sourceRevision, sourcePath: seq.vaultFilePath ?? seq.sourcePath, trace: seq.ab1Result,
    signalFingerprint: seq.signalFingerprint ?? seq.ab1Result?.signalFingerprint,
    untrusted: seq.untrusted || seq.ab1Result?.untrusted || seq.sourceRevision?.untrusted };
}

// ────────────────────────────────────────────────────────────────────────────
// Anchor-aware codeblock writer
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the YAML content for a `molbio-sanger-msa` codeblock with a chosen anchor.
 *
 * Output formats:
 *   none       → options.consensusOnly: true + reads
 *   read:X     → template: <seq>, templateSource: read:X, reads (excl. X)
 *   synthesize → template: <majority-call>, templateSource: synthesized, reads
 *   external   → template: <pasted seq>, templateSource: external, templateName?, reads
 * Existing options are preserved; the chosen anchor determines consensusOnly.
 * The caller clears coordinate-dependent state when choosing another anchor.
 */
/** Yield during the expensive synthesized-reference stage of an interactive build. */
export async function buildMsaCodeblockWithAnchorAsync(
  sequences: ParsedSequence[], anchor: AnchorConfig,
  initialOptions?: Partial<SangerMSAOptions>, signal?: AbortSignal,
): Promise<string> {
  let synthesized: string | undefined;
  if (anchor.type === "synthesize") {
    const reads = sequences.map((seq) => {
      const sequence = seq.effectiveSequence ?? seq.sequence;
      return synthesisRead(seq, sequence);
    }).filter((read) => read.sequence.length > 0);
    if (reads.length > 0) synthesized = await synthConsensusAsync(reads, signal);
  }
  if (signal?.aborted) throw new DOMException("Alignment build aborted", "AbortError");
  return buildMsaCodeblockWithAnchor(sequences, anchor, initialOptions, synthesized);
}

export function buildMsaCodeblockWithAnchor(
  sequences: ParsedSequence[],
  anchor: AnchorConfig,
  initialOptions?: Partial<SangerMSAOptions>,
  synthesizedTemplate?: string,
): string {
  const lines: string[] = [];

  const yamlString = (value: string) => JSON.stringify(value);
  const vaultReference = anchor.type === "external" ? anchor.templateReference : undefined;
  const ids = assignSangerMsaReadIds(sequences.map((seq) => ({ ...seq, file: seq.vaultFilePath })));
  // Keep the caller's rows and trace bytes untouched while retaining IDs
  // assigned to legacy inputs across the anchor-removal step.
  sequences = sequences.map((seq, index) => ({ ...seq, id: ids[index] }));

  let templateSeq: string | null = null;
  let templateSource: string | null = null;
  let templateOrigin: Record<string, string[]> | undefined;
  let templateDisplayName: string | null = null;
  let readsToInclude = sequences;
  const anchorSequence = (seq: ParsedSequence): string => seq.effectiveSequence ?? seq.sequence;

  switch (anchor.type) {
    case "none":
      break;

    case "read": {
      const candidates = sequences.filter((seq) => anchor.readId ? seq.id === anchor.readId : seq.name === anchor.readName);
      if (candidates.length > 1) throw new Error("More than one read has this name. Choose the reference read again.");
      const picked = candidates[0];
      if (picked) {
        const effective = anchorSequence(picked);
        if (effective.length === 0) {
          throw new Error(`Read "${picked.name}" has no bases after trim. Reset or reduce its trim before using it as the alignment reference.`);
        }
        templateSeq = picked.manualStrand === -1 ? reverseComplement(effective) : effective;
        templateSource = `read:${picked.name}`;
        const origin = synthesisRead(picked, effective);
        templateOrigin = {
          sourceReadIds: [picked.id ?? picked.name], sourcePaths: origin.sourcePath ? [origin.sourcePath] : [],
          sourceSignalFingerprints: origin.signalFingerprint ? [origin.signalFingerprint] : [],
          sourceRevisions: origin.sourceRevision ? [origin.sourceRevision.revision] : [],
        };
        readsToInclude = sequences.filter(s => s.id !== picked.id);
      } else throw new Error("The reference read is no longer in the builder. Choose another read.");
      break;
    }

    case "synthesize": {
      const effectiveReads = sequences.filter((seq) => anchorSequence(seq).length > 0);
      if (effectiveReads.length === 0) {
        throw new Error("No reads have bases after trim. Reset or reduce at least one trim before synthesizing an alignment reference.");
      }
      templateSeq = synthesizedTemplate ?? synthesizeTemplate(effectiveReads.map((seq) => ({
        ...seq,
        sequence: anchorSequence(seq),
      })));
      if (!templateSeq) throw new Error("No trusted reads are available to synthesize a reference.");
      templateSource = "synthesized";
      break;
    }

    case "external": {
      if (vaultReference) {
        templateSeq = vaultReference.path;
        templateSource = "vault";
        templateDisplayName = anchor.externalName?.trim() || null;
        break;
      }
      const raw = anchor.externalSeq ?? "";
      let normalized: string;
      if (raw.split(/\r?\n/).some((line) => line.startsWith(">"))) {
        const parsed = parseFasta(raw);
        if (!parsed.ok || parsed.records.length === 0) {
          const reason = parsed.errors[0] ?? "no valid FASTA record";
          throw new Error(`Could not parse alignment reference sequence FASTA: ${reason}`);
        }
        if (parsed.records.length !== 1) {
          throw new Error(
            `Alignment reference FASTA must contain exactly one record; found ${parsed.records.length}.`,
          );
        }
        normalized = normalizeSequence(parsed.records[0].sequence, "external alignment reference");
      } else {
        const sequenceOnly = raw
          .split(/\r?\n/)
          .filter((line) => !line.startsWith(";"))
          .join("");
        normalized = normalizeSequence(sequenceOnly, "external alignment reference");
      }
      if (!normalized) {
        throw new Error("Paste or select an alignment reference sequence before building.");
      }
      templateSeq = normalized;
      templateSource = "external";
      templateDisplayName = anchor.externalName?.trim() || null;
      break;
    }
  }

  if (templateSeq !== null && templateSource !== null) {
    lines.push(`template: ${vaultReference ? yamlString(templateSeq) : templateSeq}`);
    lines.push(`templateSource: ${yamlString(templateSource)}`);
    if (templateOrigin) lines.push("templateOrigin: " + JSON.stringify(templateOrigin));
    if (templateDisplayName) lines.push(`templateName: ${yamlString(templateDisplayName)}`);
    if (vaultReference) {
      if (anchor.referenceFingerprint) lines.push(`referenceFingerprint: ${yamlString(anchor.referenceFingerprint)}`);
      lines.push("templateReference:");
      for (const [key, value] of Object.entries(vaultReference)) lines.push(`  ${key}: ${JSON.stringify(value)}`);
    }
  }

  if (initialOptions || anchor.type === "none") {
    const options = { ...initialOptions, consensusOnly: anchor.type === "none" };
    lines.push("options:");
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) lines.push(`  ${key}: ${JSON.stringify(value)}`);
    }
  }

  if (readsToInclude.length === 0) {
    lines.push("reads: []");
  } else {
    lines.push("reads:");
    for (const seq of readsToInclude) {
      if (seq.vaultFilePath) {
        // Persisted .ab1 file — emit a vault-path reference (kind: ab1)
        // so the viewer reloads trace channels at render time.
        lines.push(`  - file: ${yamlString(seq.vaultFilePath)}`);
        lines.push(`    name: ${yamlString(seq.name)}`);
        if (seq.sourceRevision) lines.push(`    sourceRevision: ${yamlString(seq.sourceRevision.revision)}`);
      } else {
        lines.push(`  - name: ${yamlString(seq.name)}`);
        lines.push(`    sequence: ${seq.sequence}`);
      }
      lines.push(`    id: ${yamlString(seq.id!)}`);
    }
  }
  appendReadLayout(lines, readsToInclude, readsToInclude.map((seq) => seq.id!));

  return lines.join("\n") + "\n";
}
