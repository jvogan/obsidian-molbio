/**
 * sanger-msa.ts — Core types + YAML parser for the molbio-sanger-msa codeblock.
 *
 * Zero Obsidian imports — DOM-free, unit-testable in Node, importable by the
 * bridge / MCP later. All vault lookups live in the view layer.
 */

// @ts-expect-error TS5097 -- native test imports use explicit TypeScript paths.
import { hasSupportedPlacement, type SangerPlacementAssessment } from "./sanger-alignment-policy.ts";
export { hasSupportedPlacement, type SangerPlacementAssessment };
import type { SangerSourceRevision } from "./sanger-source-revision";
// Node's native TypeScript coverage test needs the runtime extension; the
// production esbuild pipeline resolves it directly.
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "../vault-revision.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Public types (data model)
// ─────────────────────────────────────────────────────────────────────────────

export interface SangerMSADocument {
  blockId?: string;
  multipleBlocks?: boolean;
  blockRevision?: VaultRevision;
  reviewExportWarning?: string;
  reviewSnapshot?: SangerMsaReviewEvidence & { evidenceHash?: string };
  /** Host note bytes that supplied this rendered alignment block. */
  sourceRevision?: SangerSourceRevision & { reviewBlockId?: string };
  template: SangerTemplate;
  reads: SangerRead[];
  options: SangerMSAOptions;
  /** Saved review decisions, revalidated against the current visible reads for consensus. */
  differenceDecisions?: readonly import("./identity").SangerDifferenceDecision[];
  /** Reads that could not be resolved or parsed; surviving reads remain usable. */
  missingReadNames?: string[];
  /** Unresolved file dependencies, retained so the open view can recover. */
  missingReadPaths?: string[];
  /** Non-fatal warnings collected during build. */
  warnings: string[];
}

export interface SangerTemplate {
  templateSource?: "vault" | "inline" | "synthesized" | "read";
  sourceReadIds?: string[];
  sourcePaths?: string[];
  sourceSignalFingerprints?: string[];
  sourceRevisions?: string[];
  name: string;
  /** Forward DNA sequence, uppercase DNA IUPAC symbols. */
  sequence: string;
  topology: "linear" | "circular";
  features: SangerTemplateFeature[];
  /** Vault path to the source plasmid note. */
  sourcePath?: string;
  /** Exact vault sequence selector, independent of its current content revision. */
  sourceReference?: SangerTemplateReference;
  sourceRevision?: SangerSourceRevision;
  signalFingerprint?: string;
}

export type SangerTemplateSource =
  | "frontmatter" | "plasmid-codeblock" | "fasta-codeblock"
  | "genbank-codeblock" | "msa-reads" | "sanger-codeblock" | "ab1";

export interface SangerTemplateReference {
  path: string;
  source: SangerTemplateSource;
  /** Stable source label/id; never a line number or a sequence-content hash. */
  blockId: string;
  /** Record within the selected block (zero-based). */
  recordIndex: number;
}

export interface SangerTemplateFeature {
  id?: string;
  name: string;
  start: number;   // 1-based, inclusive
  end: number;     // 1-based, inclusive
  strand: 1 | -1 | 0;
  kind: string;
  /** Imported CDS qualifiers and their bound partial-location context. */
  notes?: string;
}

export interface SangerSourceIdentity {
  id?: string;
  sourcePath?: string;
  signalFingerprint?: string;
  untrusted?: boolean;
  sourceRevision?: Pick<NonNullable<SangerRead["sourceRevision"]>, "path" | "revision" | "signalFingerprint" | "untrusted">;
  trace?: Pick<NonNullable<SangerRead["trace"]>, "signalFingerprint" | "untrusted" | "synthesized"> | null;
}

export function sangerSignalKeys(source: SangerSourceIdentity): string[] {
  if (source.trace?.synthesized) return [];
  const keys = [source.trace?.signalFingerprint, source.signalFingerprint, source.sourceRevision?.signalFingerprint];
  return [...new Set(keys.filter((key): key is string => !!key?.trim()))];
}

export function isUntrustedSangerRead(read: Pick<SangerRead, "trace" | "sourceRevision">): boolean {
  return !!(read.trace?.untrusted || read.sourceRevision?.untrusted);
}

export interface SangerRead {
  id: string;
  /** Unambiguous old layout key to migrate on the next layout write. */
  legacyLayoutId?: string;
  name: string;
  /** Called base sequence, uppercase, may include 'N'. */
  sequence: string;
  /** Phred score per base. -1 = no quality data. */
  quality: number[];
  /** Raw trace data; null until shown or if sequence-only. */
  trace: import("./ab1").Ab1ParseResult | null;
  sourcePath?: string;
  sourceRevision?: SangerSourceRevision;
  signalFingerprint?: string;
  /** 1 = forward, -1 = reverse-complemented to align. */
  strand: 1 | -1;
  /**
   * Explicit operator-selected orientation. `null`/undefined means the
   * aligner may auto-orient the immutable called-base sequence.
   */
  manualStrand?: 1 | -1 | null;
  /** Manual offset overriding aligner; null = use aligner. */
  manualOffset: number | null;
  alignment: SangerAlignmentResult;
  /** Bases quality-trimmed from the left of the raw .ab1 basecalls.
   *  Enables mapping from aligned-read base index → raw trace basecall index.
   *  0 for inline/FASTA reads or when autoTrim is off. */
  traceLeftTrim: number;
  /**
   * Immutable pre-interactive-trim state. It is created on the first Apply
   * and retained until Reset so repeated Apply operations are absolute (and
   * therefore idempotent) instead of progressively slicing an already-trimmed
   * read.
   */
  trimSource?: SangerReadTrimSource;
  viewState: {
    showTrace: boolean;
    /** Unset: a read that does not align starts collapsed; any other read starts open. */
    collapsed?: boolean;
    hidden: boolean;
    /** Per-read interactive trim state. null = no trim applied. */
    trim: SangerReadTrimSpec | null;
  };
}

/**
 * Operator-selected trim relative to the called bases after any automatic AB1
 * quality trim. This is persisted in the owning MSA block's layout entry.
 */
export interface SangerReadTrimSpec {
  offset5p: number;
  offset3p: number;
  phredMin: number;
  /** Exact backing file bytes, or the inline called sequence when no file exists. */
  sourceRevision: VaultRevision;
  /** Exact called bases after automatic quality trim and before operator trim. */
  sequenceRevision: VaultRevision;
  /** Explicit length makes accidental hash/source mismatches easier to diagnose. */
  sourceLength: number;
}

/** Input accepted by Apply/Auto before source identity is attached. */
export type SangerReadTrimRequest = Pick<SangerReadTrimSpec, "offset5p" | "offset3p" | "phredMin">;

export interface SangerReadTrimSource {
  /** A placement captured before an interactive trim is valid only on exact reset. */
  originalPlacement?: { offset: number; manualStrand?: 1 | -1 | null };
  sequence: string;
  quality: number[];
  traceLeftTrim: number;
  sourceRevision: VaultRevision;
  sequenceRevision: VaultRevision;
}

export type SangerAlignmentConfidence = "accepted" | "weak" | "unaligned";

export interface SangerAlignmentResult {
  placement?: SangerPlacementAssessment;
  /** 1-based start in template coordinates. */
  templateStart: number;
  /**
   * 1-based inclusive traversal end; may exceed N on a circular template.
   * Keep columns continuous for trace/read indexing; map positions modulo N
   * with sangerReferencePosition when counting or reporting reference bases.
   */
  templateEnd: number;
  /** Present only for a circular alignment; original, unduplicated template length. */
  circularReferenceLength?: number;
  /** Aligned read sequence with gaps ('-'). Same length as alignedTemplate. */
  alignedRead: string;
  /** Aligned template slice with gaps. Same length as alignedRead. */
  alignedTemplate: string;
  /**
   * Template-coord positions (1-based) where read disagrees with template.
   * Canonical producers store these in ascending order. Consumers normalize
   * legacy/external unsorted arrays before using binary-search cursors.
   */
  mismatchPositions: number[];
  insertions: number;
  deletions: number;
  /**
   * Identical bases divided by all pairwise alignment columns, including
   * insertion and deletion columns. In [0, 1].
   */
  pairwiseIdentity: number;
  /** 1-based inclusive span in the oriented read used by the aligner. */
  readStart: number;
  readEnd: number;
  /** Number of non-gap read bases included in the local alignment. */
  alignedReadBases: number;
  /**
   * Number of aligned positions where both template and read are informative
   * canonical A/C/G/T bases. Ambiguous N/N columns never count as evidence.
   */
  informativeAlignedBases?: number;
  /** Basecall count before automatic or interactive trimming, when known. */
  coverageReadLength?: number;
  /** Oriented retained-window offset within the raw calls. */
  coverageReadOffset?: number;
  /** Calls the reference can cover, used by the confirmation coverage gate. */
  coverageEligibleBases?: number;
  /** Retained coverage is permitted only with accepted untrimmed evidence. */
  coverageUsesRetained?: boolean;
  /** Untrimmed support authorizes retained coverage only at this placement. */
  coverageSupportedStart?: number;
  /** Fraction of the untrimmed read included in the local alignment. In [0, 1]. */
  readCoverage: number;
  /**
   * False when a high-identity local match covers too little of the read to be
   * treated as sequence confirmation.
   */
  coverageSufficient: boolean;
  /**
   * Alignment confidence used by consensus and verification. Optional only
   * for compatibility with older in-memory/persisted results; new alignments
   * always set it explicitly.
   */
  confidence?: SangerAlignmentConfidence;
  /** Smith-Waterman score normalized to the best possible score for its span. */
  normalizedScore?: number;
  /** True when alignedRead is the reverse complement of SangerRead.sequence. */
  readReversed: boolean;
  /** S-W score. */
  score: number;
  leftTrim: number;
  rightTrim: number;
}

/** True when aligned columns continue from the reference tail into its head. */
export function isOriginSpanningAlignment(alignment: SangerAlignmentResult): boolean {
  return (alignment.circularReferenceLength ?? 0) > 0
    && alignment.templateEnd > alignment.circularReferenceLength!;
}

/** Unique reference span, independent of the duplicated search prefix. */
export function sangerAlignedReferenceLength(alignment: SangerAlignmentResult, referenceLength: number): number {
  if (alignment.templateStart <= 0 || referenceLength <= 0) return 0;
  return alignment.circularReferenceLength
    ? Math.min(referenceLength, Math.max(0, alignment.templateEnd - alignment.templateStart + 1))
    : Math.max(0, Math.min(referenceLength, alignment.templateEnd) - Math.max(0, alignment.templateStart - 1));
}

/** Map an alignment traversal coordinate back to the original reference. */
export function sangerReferencePosition(alignment: SangerAlignmentResult, position: number): number {
  const length = alignment.circularReferenceLength ?? 0;
  return length > 0 && position > 0 ? ((position - 1) % length) + 1 : position;
}

/** Bounded, inclusive display segments on the current reference, in read traversal order.
 * Circular search coordinates are meaningful only for the matching circular
 * template; a linear template clips at its end even with stale circular metadata.
 */
export function sangerReferenceSegments(
  alignment: SangerAlignmentResult,
  template: Pick<SangerTemplate, "sequence" | "topology">,
): { start: number; end: number }[] {
  const length = template.sequence.length;
  const start = Math.max(1, alignment.templateStart);
  if (alignment.templateStart <= 0 || start > length || alignment.templateEnd < start) return [];
  if (template.topology === "circular"
    && alignment.circularReferenceLength === length
    && isOriginSpanningAlignment(alignment)) {
    return [{ start, end: length }, { start: 1, end: sangerReferencePosition(alignment, alignment.templateEnd) }];
  }
  return [{ start, end: Math.min(length, alignment.templateEnd) }];
}

export type TranslationFrame = 1 | 2 | 3 | -1 | -2 | -3 | "all" | "off";

// ─────────────────────────────────────────────────────────────────────────────
// Custom translation lanes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A user-defined custom translation lane.
 *
 * Coordinates (`startBp`/`endBp`) are 1-based, inclusive, and refer to the
 * MSA viewer's coordinate system — i.e. **template positions**. The bases
 * translated come from the chosen source kind at those template positions:
 * - `template`  : `doc.template.sequence[startBp-1..endBp-1]`
 * - `consensus` : majority-vote consensus bases at those template positions
 * - `read`      : `doc.reads[sourceIndex]`'s aligned bases at those template positions
 */
export interface CustomTranslationLane {
  /** Stable identifier for this lane (used by close-button / dedup). */
  id: string;
  /** Where the bases come from. */
  sourceKind: "template" | "consensus" | "read";
  /** Index into `doc.reads` (0-based) when `sourceKind === "read"`. Ignored otherwise. */
  sourceIndex?: number;
  sourceReadId?: string;
  /** 1-based, inclusive, template-coord start. */
  startBp: number;
  /** 1-based, inclusive, template-coord end. */
  endBp: number;
  /** Reading frame within the region; negative frames use its reverse complement. Default 1. */
  frame?: 1 | 2 | 3 | -1 | -2 | -3;
  /** Optional display label. Falls back to a generated label in the viewer. */
  label?: string;
}

export type SortBy =
  | "position"
  | "name"
  | "length-desc"
  | "length-asc"
  | "mismatches-asc"
  | "mismatches-desc"
  | "identity-desc";

export interface SangerMSAOptions {
  showTraces: boolean;
  showFeatures: boolean;
  showTranslation: boolean;
  qualityThreshold: number;
  autoTrim: boolean;
  autoOrient: boolean;
  /**
   * Explicit opt-in for idealized traces on FASTA/inline reads. Default false:
   * sequence-only evidence must not look like measured chromatogram data.
   */
  synthesizeSequenceTraces: boolean;
  /** When true, template field is optional; viewer computes consensus from reads. */
  consensusOnly: boolean;
  /** Translation reading frame to display. Default off; saved choices are preserved. */
  translationFrame: TranslationFrame;
  /** Read sort order. Default "position" (templateStart ascending). */
  sortBy: SortBy;
  /** Show the bottom assembly minimap with draggable scrub bar (default true). */
  showAssembly: boolean;
  /** Height in px of the bottom assembly view. Range [60, 200]. Default 80. */
  assemblyHeight: number;
  /** Show the consensus sequence row across all reads. Default true. */
  showConsensus: boolean;
  /** Consensus computation method. Default "majority". */
  consensusMode: "majority" | "phred-weighted";
  /**
   * User-defined custom translation lanes.
   * Defaults to `[]` (no extra lanes; existing global lane is unaffected).
   */
  customTranslations: CustomTranslationLane[];
}

// ─────────────────────────────────────────────────────────────────────────────
// YAML raw schema (before vault lookups)
// ─────────────────────────────────────────────────────────────────────────────

/** A single read entry as it appears in the YAML `reads:` list. */
export type RawReadEntry = { id?: string; sourceRevision?: VaultRevision } & (
  | { kind: "ab1";      file: string; name?: string }
  | { kind: "fasta";    file: string; name?: string }
  | { kind: "inline";   name: string; sequence: string });

export interface RawSangerMSAYaml {
  /** Template name or inline DNA sequence; null when options.consensusOnly is true and no template provided. */
  template: string | null;
  reads: RawReadEntry[];
  options: SangerMSAOptions;
  layout: RawLayoutEntry[];
  /** How the template was sourced: "synthesized", "read:X", "external", or absent for vault lookup. */
  templateSource?: string;
  templateOrigin?: Pick<SangerTemplate, "sourceReadIds" | "sourcePaths" | "sourceSignalFingerprints" | "sourceRevisions">;
  /** Human-readable name for the template (used with external paste). */
  templateName?: string;
  templateReference?: SangerTemplateReference;
  /** DNA/topology on which saved reference coordinates were measured. */
  referenceFingerprint?: VaultRevision;
}

export interface RawLayoutEntry {
  id: string;
  manualOffset?: number | null;
  /** Persisted explicit operator orientation; absent means auto-orient. */
  strand?: 1 | -1;
  showTrace?: boolean;
  collapsed?: boolean;
  hidden?: boolean;
  /** Optional interactive called-base trim; absence means the full read. */
  trim?: SangerReadTrimSpec;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parse result
// ─────────────────────────────────────────────────────────────────────────────

export type SangerMSAParseResult =
  | { ok: true;  yaml: RawSangerMSAYaml; warnings: string[] }
  | { ok: false; errors: string[];       warnings: string[] };

// ─────────────────────────────────────────────────────────────────────────────
// YAML parser
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_OPTIONS: SangerMSAOptions = {
  showTraces:        true,
  showFeatures:      true,
  showTranslation:   true,
  qualityThreshold:  20,
  autoTrim:          true,
  autoOrient:        true,
  synthesizeSequenceTraces: false,
  consensusOnly:     false,
  translationFrame:  "off",
  sortBy:            "position",
  showAssembly:      true,
  assemblyHeight:    100,
  showConsensus:     true,
  consensusMode:     "majority",
  customTranslations: [],
};

/** A fresh copy of the options a block gets when it sets none. */
export function defaultSangerMSAOptions(): SangerMSAOptions {
  return { ...DEFAULT_OPTIONS, customTranslations: [] };
}

const VALID_AB1_EXTENSIONS  = [".ab1", ".abi"];
const VALID_FASTA_EXTENSIONS = [".fasta", ".fa", ".fas"];
const MIN_INLINE_SEQ_LEN = 10;
/** Hard limits shared with the MSA Builder; hand-authored blocks must not bypass them. */
export const MAX_SANGER_MSA_READS = 200;
export const MAX_SANGER_MSA_INLINE_READ_BP = 50_000;
export const MAX_SANGER_MSA_INLINE_TOTAL_BP = 5_000_000;
/** Resource caps for file-backed Sanger inputs before large parser allocations. */
export const MAX_SANGER_MSA_FASTA_SOURCE_CHARS = 1_000_000;
export const MAX_SANGER_MSA_AB1_SOURCE_BYTES = 32_000_000;
export const MAX_SANGER_MSA_AB1_TRACE_SAMPLES_PER_CHANNEL = 1_000_000;

export function nextSangerMsaResolvedTotalBp(currentTotal: number, readLength: number): number {
  if (!Number.isSafeInteger(currentTotal) || currentTotal < 0) {
    throw new RangeError("Sanger MSA resolved total must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(readLength) || readLength < 1 || readLength > MAX_SANGER_MSA_INLINE_READ_BP) {
    throw new RangeError(
      `Sanger MSA resolved read length must be 1..${MAX_SANGER_MSA_INLINE_READ_BP} bp`,
    );
  }
  const nextTotal = currentTotal + readLength;
  if (!Number.isSafeInteger(nextTotal) || nextTotal > MAX_SANGER_MSA_INLINE_TOTAL_BP) {
    throw new RangeError(
      `Sanger MSA resolved reads exceed the ${MAX_SANGER_MSA_INLINE_TOTAL_BP} bp aggregate limit`,
    );
  }
  return nextTotal;
}
// Match the same DNA alphabet accepted by FASTA/AB1 ingest. Restricting this
// boundary to A/C/G/T/N made legitimate ambiguity calls (for example R/Y)
// writable by the builder but impossible to reopen from the persisted block.
const VALID_DNA_RE = /^[ACGTNRYSWKMBDHVacgtnryswkmbdhv]+$/;
const KNOWN_OPTION_KEYS = new Set(["showTraces", "showFeatures", "showTranslation",
  "qualityThreshold", "autoTrim", "autoOrient", "synthesizeSequenceTraces", "consensusOnly", "translationFrame", "sortBy",
  "showAssembly", "assemblyHeight", "showConsensus", "consensusMode", "customTranslations"]);
const KNOWN_TOP_KEYS = new Set(["blockId", "buildAttemptId", "template", "reads", "options", "layout", "templateSource", "templateOrigin", "templateName", "templateReference", "referenceFingerprint"]);
const KNOWN_LAYOUT_KEYS = new Set(["id", "manualOffset", "strand", "showTrace", "collapsed", "hidden", "trim"]);

/**
 * Parse + validate the raw YAML object for a `molbio-sanger-msa` block.
 *
 * @param raw  The result of `parseYaml(source)` — may be any JS value.
 */
export function parseSangerMSAYaml(raw: unknown): SangerMSAParseResult {
  const errors:   string[] = [];
  const warnings: string[] = [];

  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("molbio-sanger-msa block must be a YAML mapping (key: value pairs)");
    return { ok: false, errors, warnings };
  }

  const obj = raw as Record<string, unknown>;

  if (Object.hasOwn(obj, "buildRejected") || (typeof obj.buildAttemptId === "string" && obj.buildAttemptId.startsWith("pending:"))) {
    return { ok: false, errors: ["This alignment build was rejected; rebuild it from the current source files."], warnings };
  }

  // ── Unknown top-level keys → warning ────────────────────────────────────
  for (const k of Object.keys(obj)) {
    if (!KNOWN_TOP_KEYS.has(k)) {
      warnings.push(`Unknown field "${k}" in molbio-sanger-msa block`);
    }
  }

  // ── options (parsed first — consensusOnly affects template requirement) ──
  const options = parseOptionsField(obj.options, warnings);

  // ── templateSource / templateName (optional, preserved as-is) ──────────────
  // templateSource indicates how the template field was produced (inline DNA vs vault name).
  // When present, template may be a raw DNA sequence rather than a vault plasmid name.
  const templateOrigin: Pick<SangerTemplate, "sourceReadIds" | "sourcePaths" | "sourceSignalFingerprints" | "sourceRevisions"> = {};
  if (obj.templateOrigin && typeof obj.templateOrigin === "object") {
    for (const key of ["sourceReadIds", "sourcePaths", "sourceSignalFingerprints", "sourceRevisions"] as const) {
      const values = (obj.templateOrigin as Record<string, unknown>)[key];
      if (Array.isArray(values) && values.every(v => typeof v === "string" && v)) templateOrigin[key] = values;
      else if (values != null) errors.push("Invalid template origin " + key);
    }
  }
  const templateSource = typeof obj.templateSource === "string" && obj.templateSource.trim()
    ? obj.templateSource.trim()
    : undefined;
  const templateDisplayName = typeof obj.templateName === "string" && obj.templateName.trim()
    ? obj.templateName.trim()
    : undefined;
  const templateReference = parseTemplateReference(obj.templateReference, errors);
  const referenceFingerprint = isVaultRevision(obj.referenceFingerprint) ? obj.referenceFingerprint : undefined;
  if (obj.referenceFingerprint !== undefined && !referenceFingerprint) errors.push("referenceFingerprint must be a SHA-256 reference fingerprint");

  // ── template (required unless consensusOnly or templateSource provided inline) ─
  let templateRef: string | null;
  const hasInlineTemplate = templateSource !== undefined && templateSource !== "";
  if (options.consensusOnly) {
    // Template is optional in consensus-only mode; viewer derives it from reads
    templateRef = typeof obj.template === "string" && obj.template.trim() ? obj.template.trim() : null;
  } else if (hasInlineTemplate) {
    // templateSource present — template may be an inline DNA sequence, but it
    // is still required: `templateSource: external` with no
    // template must fail here rather than later during alignment.
    templateRef = coerceString(obj.template, "template", errors);
  } else {
    templateRef = coerceString(obj.template, "template", errors);
  }

  // ── reads (required) ─────────────────────────────────────────────────────
  const reads = parseReadsField(obj.reads, errors, warnings);

  // ── layout (optional) ────────────────────────────────────────────────────
  const layout = parseLayoutField(obj.layout, errors, warnings);

  if (errors.length > 0 || reads == null) {
    return { ok: false, errors, warnings };
  }

  // In non-consensusOnly and non-inline-template mode, templateRef must be non-null
  if (!options.consensusOnly && !hasInlineTemplate && templateRef == null) {
    return { ok: false, errors, warnings };
  }

  return {
    ok: true,
    yaml: { template: templateRef, reads, options, layout, templateSource, templateOrigin, templateName: templateDisplayName, templateReference, referenceFingerprint },
    warnings,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Field parsers
// ─────────────────────────────────────────────────────────────────────────────

function parseTemplateReference(value: unknown, errors: string[]): SangerTemplateReference | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push("templateReference must contain a vault path and sequence block identity");
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const sources: SangerTemplateSource[] = ["frontmatter", "plasmid-codeblock", "fasta-codeblock", "genbank-codeblock", "msa-reads", "sanger-codeblock", "ab1"];
  if (typeof obj.path !== "string" || !obj.path.trim()
    || typeof obj.blockId !== "string" || !obj.blockId.trim()
    || !sources.includes(obj.source as SangerTemplateSource)
    || !Number.isSafeInteger(obj.recordIndex) || (obj.recordIndex as number) < 0) {
    errors.push("templateReference requires path, source, blockId, and a non-negative recordIndex; choose the reference again in MSA Builder");
    return undefined;
  }
  return { path: obj.path.trim(), source: obj.source as SangerTemplateSource, blockId: obj.blockId, recordIndex: obj.recordIndex as number };
}

function coerceString(
  value: unknown,
  fieldName: string,
  errors: string[],
): string | null {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (normalized) return normalized;
    errors.push(`molbio-sanger-msa block field "${fieldName}" must not be empty`);
    return null;
  }
  if (value == null) {
    errors.push(`molbio-sanger-msa block field "${fieldName}" is required`);
    return null;
  }
  const typeName = Array.isArray(value) ? "list"
    : typeof value === "object" ? "mapping"
    : typeof value;
  errors.push(`molbio-sanger-msa block field "${fieldName}" must be a string (got ${typeName})`);
  return null;
}

function parseReadsField(
  value: unknown,
  errors: string[],
  warnings: string[],
): RawReadEntry[] | null {
  if (value == null) {
    errors.push('molbio-sanger-msa block field "reads" is required');
    return null;
  }
  if (!Array.isArray(value)) {
    const t = typeof value === "object" ? "mapping" : typeof value;
    errors.push(`molbio-sanger-msa block field "reads" must be a list (got ${t})`);
    return null;
  }
  if (value.length === 0) {
    errors.push('molbio-sanger-msa block field "reads" must have at least one entry');
    return null;
  }
  if (value.length > MAX_SANGER_MSA_READS) {
    errors.push(
      `molbio-sanger-msa block has too many reads (${value.length}); ` +
      `maximum is ${MAX_SANGER_MSA_READS}`,
    );
    return null;
  }

  const result: RawReadEntry[] = [];
  const explicitIds = new Set<string>();
  let inlineTotalBp = 0;
  for (let i = 0; i < value.length; i++) {
    const entry = parseOneReadEntry(value[i], i, errors, warnings);
    if (entry != null) {
      if (entry.id) {
        if (explicitIds.has(entry.id)) errors.push(`reads[${i}].id "${entry.id}" is repeated; give each read a different id`);
        explicitIds.add(entry.id);
      }
      result.push(entry);
      if (entry.kind === "inline") inlineTotalBp += entry.sequence.length;
    }
  }
  if (inlineTotalBp > MAX_SANGER_MSA_INLINE_TOTAL_BP) {
    errors.push(
      `molbio-sanger-msa inline reads contain ${inlineTotalBp} bp total; ` +
      `maximum is ${MAX_SANGER_MSA_INLINE_TOTAL_BP}`,
    );
    return null;
  }

  return result.length > 0 ? result : null;
}

function parseOneReadEntry(
  entry: unknown,
  idx: number,
  errors: string[],
  warnings: string[],
): RawReadEntry | null {
  if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
    errors.push(`reads[${idx}]: each read entry must be a YAML mapping`);
    return null;
  }

  const obj = entry as Record<string, unknown>;

  // Unknown keys warning
  const KNOWN_READ_KEYS = new Set(["id", "file", "name", "sequence", "kind", "sourceRevision"]);
  for (const k of Object.keys(obj)) {
    if (!KNOWN_READ_KEYS.has(k)) {
      warnings.push(`reads[${idx}]: unknown key "${k}"`);
    }
  }

  const fileVal  = obj.file;
  const nameVal  = obj.name;
  const seqVal   = obj.sequence;
  if (obj.id !== undefined && (typeof obj.id !== "string" || !obj.id.trim())) {
    errors.push(`reads[${idx}].id must be a non-empty string`);
    return null;
  }
  if (obj.sourceRevision !== undefined && (!isVaultRevision(obj.sourceRevision) || typeof fileVal !== "string" || seqVal !== undefined)) {
    errors.push(`reads[${idx}].sourceRevision requires a file and its SHA-256 revision; rebuild the alignment from the current source files.`);
    return null;
  }
  const identity = {
    ...(typeof obj.id === "string" ? { id: obj.id.trim() } : {}),
    ...(isVaultRevision(obj.sourceRevision) ? { sourceRevision: obj.sourceRevision } : {}),
  };

  // ── inline sequence entry ────────────────────────────────────────────────
  if (seqVal !== undefined) {
    if (typeof seqVal !== "string") {
      errors.push(`reads[${idx}].sequence must be a string`);
      return null;
    }
    if (typeof nameVal !== "string" || nameVal.trim() === "") {
      errors.push(`reads[${idx}]: inline sequence entry requires a "name" field`);
      return null;
    }
    const seq = seqVal.trim().toUpperCase();
    if (seq.length < MIN_INLINE_SEQ_LEN) {
      errors.push(
        `reads[${idx}]: inline sequence must be ≥${MIN_INLINE_SEQ_LEN} bp ` +
        `(got ${seq.length})`
      );
      return null;
    }
    if (seq.length > MAX_SANGER_MSA_INLINE_READ_BP) {
      errors.push(
        `reads[${idx}]: inline sequence is too long (${seq.length} bp); ` +
        `maximum is ${MAX_SANGER_MSA_INLINE_READ_BP} bp`,
      );
      return null;
    }
    if (!VALID_DNA_RE.test(seq)) {
      errors.push(
        `reads[${idx}]: inline sequence must contain DNA IUPAC symbols ` +
        `(A/C/G/T/N/R/Y/S/W/K/M/B/D/H/V) only`,
      );
      return null;
    }
    return { kind: "inline", name: nameVal.trim(), sequence: seq, ...identity };
  }

  // ── file entry ──────────────────────────────────────────────────────────
  if (fileVal !== undefined) {
    if (typeof fileVal !== "string") {
      errors.push(`reads[${idx}].file must be a string (path to .ab1 or .fasta)`);
      return null;
    }
    const filePath = fileVal.trim();
    const lower = filePath.toLowerCase();
    const nameOverride = typeof nameVal === "string" ? nameVal.trim() : undefined;

    if (VALID_AB1_EXTENSIONS.some(ext => lower.endsWith(ext))) {
      return { kind: "ab1", file: filePath, name: nameOverride, ...identity };
    }
    if (VALID_FASTA_EXTENSIONS.some(ext => lower.endsWith(ext))) {
      return { kind: "fasta", file: filePath, name: nameOverride, ...identity };
    }
    errors.push(
      `reads[${idx}]: file "${filePath}" must end in ` +
      `.ab1/.abi (trace) or .fasta/.fa/.fas (sequence-only)`
    );
    return null;
  }

  errors.push(
    `reads[${idx}]: each read entry must have a "file" (path) or "sequence" (inline) field`
  );
  return null;
}

function parseOptionsField(
  value: unknown,
  warnings: string[],
): SangerMSAOptions {
  const opts = { ...DEFAULT_OPTIONS };
  if (value == null) return opts;

  if (typeof value !== "object" || Array.isArray(value)) {
    warnings.push("molbio-sanger-msa block field \"options\" must be a mapping — using defaults");
    return opts;
  }

  const obj = value as Record<string, unknown>;

  // Unknown keys
  for (const k of Object.keys(obj)) {
    if (!KNOWN_OPTION_KEYS.has(k)) {
      warnings.push(`options: unknown key "${k}"`);
    }
  }

  if (typeof obj.showTraces === "boolean") opts.showTraces = obj.showTraces;
  if (typeof obj.showFeatures === "boolean") opts.showFeatures = obj.showFeatures;
  if (typeof obj.showTranslation === "boolean") opts.showTranslation = obj.showTranslation;
  if (typeof obj.autoTrim === "boolean") opts.autoTrim = obj.autoTrim;
  if (typeof obj.autoOrient === "boolean") opts.autoOrient = obj.autoOrient;
  if (typeof obj.synthesizeSequenceTraces === "boolean") {
    opts.synthesizeSequenceTraces = obj.synthesizeSequenceTraces;
  }
  if (typeof obj.consensusOnly === "boolean") opts.consensusOnly = obj.consensusOnly;
  if (typeof obj.showAssembly === "boolean") opts.showAssembly = obj.showAssembly;
  if (typeof obj.assemblyHeight === "number" && Number.isFinite(obj.assemblyHeight)) {
    if (obj.assemblyHeight < 80 || obj.assemblyHeight > 240) {
      warnings.push(
        `options.assemblyHeight ${obj.assemblyHeight} is outside [80, 240]; clamped`
      );
      opts.assemblyHeight = Math.max(80, Math.min(240, obj.assemblyHeight));
    } else {
      opts.assemblyHeight = obj.assemblyHeight;
    }
  } else if (obj.assemblyHeight !== undefined) {
    warnings.push("options.assemblyHeight must be a finite number — using default 100");
  }

  if (typeof obj.qualityThreshold === "number" && Number.isFinite(obj.qualityThreshold)) {
    if (obj.qualityThreshold < 0 || obj.qualityThreshold > 60) {
      warnings.push(
        `options.qualityThreshold ${obj.qualityThreshold} is outside [0, 60]; clamped`
      );
      opts.qualityThreshold = Math.max(0, Math.min(60, obj.qualityThreshold));
    } else {
      opts.qualityThreshold = obj.qualityThreshold;
    }
  } else if (obj.qualityThreshold !== undefined) {
    warnings.push("options.qualityThreshold must be a finite number — using default 20");
  }

  const VALID_FRAMES = new Set<unknown>([1, 2, 3, -1, -2, -3, "all", "off"]);
  if (obj.translationFrame !== undefined) {
    if (VALID_FRAMES.has(obj.translationFrame)) {
      opts.translationFrame = obj.translationFrame as TranslationFrame;
    } else {
      warnings.push(
        `options.translationFrame "${obj.translationFrame}" is not valid; ` +
        `must be 1/2/3/-1/-2/-3/"all"/"off" — using default 1`
      );
    }
  }

  const VALID_SORT_BY = new Set<unknown>([
    "position", "name", "length-desc", "length-asc",
    "mismatches-asc", "mismatches-desc", "identity-desc",
  ]);
  if (obj.sortBy !== undefined) {
    if (VALID_SORT_BY.has(obj.sortBy)) {
      opts.sortBy = obj.sortBy as SortBy;
    } else {
      warnings.push(
        `options.sortBy "${obj.sortBy}" is not valid; ` +
        `must be one of position/name/length-desc/length-asc/mismatches-asc/mismatches-desc/identity-desc — using "position"`
      );
    }
  }

  if (typeof obj.showConsensus === "boolean") opts.showConsensus = obj.showConsensus;

  if (obj.consensusMode !== undefined) {
    if (obj.consensusMode === "majority" || obj.consensusMode === "phred-weighted") {
      opts.consensusMode = obj.consensusMode;
    } else {
      warnings.push(`options.consensusMode "${obj.consensusMode}" is not valid; using "majority"`);
    }
  }

  // ── customTranslations ────────────────────────────────
  if (obj.customTranslations !== undefined) {
    opts.customTranslations = parseCustomTranslationsField(obj.customTranslations, warnings);
  }

  return opts;
}

// ─────────────────────────────────────────────────────────────────────────────
// Custom translation lanes parser
// ─────────────────────────────────────────────────────────────────────────────

const KNOWN_CUSTOM_TRANSLATION_KEYS = new Set([
  "id", "sourceKind", "sourceIndex", "sourceReadId", "startBp", "endBp", "frame", "label",
]);
const VALID_SOURCE_KINDS = new Set(["template", "consensus", "read"]);
const VALID_CUSTOM_FRAMES = new Set([1, 2, 3, -1, -2, -3]);

/** Resolve persisted lane identity with the same defaults used by the loader. */
export function resolveCustomTranslationId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const { sourceKind, startBp, endBp } = obj;
  if (typeof sourceKind !== "string" || !VALID_SOURCE_KINDS.has(sourceKind)
    || typeof startBp !== "number" || !Number.isSafeInteger(startBp) || startBp < 1
    || typeof endBp !== "number" || !Number.isSafeInteger(endBp) || endBp < startBp) return undefined;
  const sourceIndex = sourceKind === "read" ? obj.sourceIndex : 0;
  const readId = sourceKind === "read" && typeof obj.sourceReadId === "string" ? obj.sourceReadId.trim() : "";
  if (!readId && (typeof sourceIndex !== "number" || !Number.isSafeInteger(sourceIndex) || sourceIndex < 0)) return undefined;
  if (typeof obj.id === "string" && obj.id.length > 0) return obj.id;
  const frame = VALID_CUSTOM_FRAMES.has(obj.frame as number) ? obj.frame : 1;
  return `${sourceKind}-${readId ? "id-" + encodeURIComponent(readId) : sourceIndex}-${startBp}-${endBp}-${frame}`;
}

/**
 * Parse + validate `options.customTranslations`. Skips malformed entries with a
 * warning so a single bad lane doesn't break the whole block.
 */
export function parseCustomTranslationsField(
  value: unknown,
  warnings: string[],
): CustomTranslationLane[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    warnings.push('options.customTranslations must be a list — ignoring');
    return [];
  }

  const result: CustomTranslationLane[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      warnings.push(`customTranslations[${i}]: must be a mapping — skipping`);
      continue;
    }
    const obj = entry as Record<string, unknown>;

    // Unknown keys
    for (const k of Object.keys(obj)) {
      if (!KNOWN_CUSTOM_TRANSLATION_KEYS.has(k)) {
        warnings.push(`customTranslations[${i}]: unknown key "${k}"`);
      }
    }

    const sourceKind = obj.sourceKind;
    if (typeof sourceKind !== "string" || !VALID_SOURCE_KINDS.has(sourceKind)) {
      warnings.push(
        `customTranslations[${i}]: sourceKind must be "template"/"consensus"/"read" ` +
        `(got ${JSON.stringify(sourceKind)}) — skipping`,
      );
      continue;
    }

    const startBp = obj.startBp;
    const endBp   = obj.endBp;
    if (typeof startBp !== "number" || !Number.isSafeInteger(startBp) || startBp < 1) {
      warnings.push(
        `customTranslations[${i}]: startBp must be a positive safe integer ` +
        `(got ${JSON.stringify(startBp)}) — skipping`,
      );
      continue;
    }
    if (typeof endBp !== "number" || !Number.isSafeInteger(endBp) || endBp < 1) {
      warnings.push(
        `customTranslations[${i}]: endBp must be a positive safe integer ` +
        `(got ${JSON.stringify(endBp)}) — skipping`,
      );
      continue;
    }
    if (endBp < startBp) {
      warnings.push(
        `customTranslations[${i}]: endBp (${endBp}) < startBp (${startBp}) — skipping`,
      );
      continue;
    }

    const readId = sourceKind === "read" && typeof obj.sourceReadId === "string" ? obj.sourceReadId.trim() : "";
    if (sourceKind === "read" && obj.sourceReadId !== undefined && !readId) {
      warnings.push(`customTranslations[${i}]: invalid sourceReadId — skipping`);
      continue;
    }
    let sourceIndex: number | undefined;
    if (sourceKind === "read") {
      if (!readId && (typeof obj.sourceIndex !== "number" || !Number.isSafeInteger(obj.sourceIndex) || obj.sourceIndex < 0)) {
        warnings.push(
          `customTranslations[${i}]: sourceKind "read" requires sourceIndex (non-negative safe integer) — skipping`,
        );
        continue;
      }
      if (typeof obj.sourceIndex === "number" && Number.isSafeInteger(obj.sourceIndex) && obj.sourceIndex >= 0) sourceIndex = obj.sourceIndex;
    } else if (obj.sourceIndex !== undefined) {
      // Non-read source with sourceIndex: warn but accept
      warnings.push(
        `customTranslations[${i}]: sourceIndex ignored for sourceKind "${sourceKind}"`,
      );
    }

    // frame: optional, defaults to 1
    let frame: CustomTranslationLane["frame"];
    if (obj.frame !== undefined) {
      if (VALID_CUSTOM_FRAMES.has(obj.frame as number)) {
        frame = obj.frame as CustomTranslationLane["frame"];
      } else {
        warnings.push(
          `customTranslations[${i}]: frame must be 1/2/3 or -1/-2/-3 (got ${JSON.stringify(obj.frame)}) — using 1`,
        );
      }
    }

    const id = resolveCustomTranslationId(obj)!;
    if (seenIds.has(id)) {
      warnings.push(`customTranslations[${i}]: duplicate id "${id}" — skipping`);
      continue;
    }
    seenIds.add(id);

    const label = typeof obj.label === "string" ? obj.label : undefined;

    const lane: CustomTranslationLane = {
      id,
      sourceKind: sourceKind as "template" | "consensus" | "read",
      startBp,
      endBp,
    };
    if (readId) lane.sourceReadId = readId;
    if (sourceIndex !== undefined) lane.sourceIndex = sourceIndex;
    if (frame !== undefined)       lane.frame       = frame;
    if (label !== undefined)       lane.label       = label;

    result.push(lane);
  }

  return result;
}

function parseLayoutField(
  value: unknown,
  errors: string[],
  warnings: string[],
): RawLayoutEntry[] {
  if (value == null) return [];

  if (!Array.isArray(value)) {
    warnings.push('molbio-sanger-msa block field "layout" must be a list — ignoring');
    return [];
  }

  const result: RawLayoutEntry[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item == null || typeof item !== "object" || Array.isArray(item)) {
      warnings.push(`layout[${i}]: must be a mapping — skipping`);
      continue;
    }
    const obj = item as Record<string, unknown>;

    for (const k of Object.keys(obj)) {
      if (!KNOWN_LAYOUT_KEYS.has(k)) warnings.push(`layout[${i}]: unknown key "${k}"`);
    }

    if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
      warnings.push(`layout[${i}]: missing "id" field or id is empty — skipping`);
      continue;
    }
    const id = obj.id.trim();
    if (seenIds.has(id)) {
      warnings.push(`layout[${i}]: duplicate id "${id}" — skipping`);
      continue;
    }
    seenIds.add(id);
    let manualOffset: number | null = null;
    if (obj.manualOffset !== undefined && obj.manualOffset !== null) {
      if (typeof obj.manualOffset === "number" && Number.isSafeInteger(obj.manualOffset)) {
        manualOffset = obj.manualOffset;
      } else {
        warnings.push(`layout[${i}].manualOffset must be a safe integer or null — ignoring`);
      }
    }
    const trim = parseLayoutTrim(obj.trim, i, errors);
    result.push({
      id,
      manualOffset,
      strand:       obj.strand === 1 || obj.strand === -1 ? obj.strand : undefined,
      showTrace:    typeof obj.showTrace    === "boolean" ? obj.showTrace    : undefined,
      collapsed:    typeof obj.collapsed    === "boolean" ? obj.collapsed    : undefined,
      hidden:       typeof obj.hidden       === "boolean" ? obj.hidden       : undefined,
      ...(trim ? { trim } : {}),
    });
  }

  return result;
}

/**
 * A malformed stored trim must never be coerced into an untrimmed read: it is
 * evidence-bearing state. Fail the block closed with a recoverable source-edit
 * message so an unrelated placement save cannot erase the invalid value.
 */
function parseLayoutTrim(
  value: unknown,
  layoutIndex: number,
  errors: string[],
): SangerReadTrimSpec | undefined {
  if (value == null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    errors.push(`layout[${layoutIndex}].trim is invalid. Restore a mapping with offsets and source identity, or remove it explicitly to reset this read.`);
    return undefined;
  }
  const trim = value as Record<string, unknown>;
  const keys = new Set(["offset5p", "offset3p", "phredMin", "sourceRevision", "sequenceRevision", "sourceLength"]);
  const unexpected = Object.keys(trim).filter((key) => !keys.has(key));
  if (unexpected.length > 0) {
    errors.push(`layout[${layoutIndex}].trim has unknown key${unexpected.length === 1 ? "" : "s"} ${unexpected.map((key) => `"${key}"`).join(", ")}. Remove the invalid key or explicitly reset the trim.`);
    return undefined;
  }
  const { offset5p, offset3p, phredMin, sourceRevision, sequenceRevision, sourceLength } = trim;
  if (
    typeof offset5p !== "number" || !Number.isSafeInteger(offset5p) || offset5p < 0
    || typeof offset3p !== "number" || !Number.isSafeInteger(offset3p) || offset3p < 0
    || typeof phredMin !== "number" || !Number.isSafeInteger(phredMin) || phredMin < 0 || phredMin > 40
  ) {
    errors.push(`layout[${layoutIndex}].trim requires non-negative safe-integer offsets and phredMin from 0 to 40. Correct it or remove the trim explicitly to reset this read.`);
    return undefined;
  }
  if (!isVaultRevision(sourceRevision) || !isVaultRevision(sequenceRevision)
    || typeof sourceLength !== "number" || !Number.isSafeInteger(sourceLength) || sourceLength < 1) {
    errors.push(`layout[${layoutIndex}].trim is missing valid sourceRevision, sequenceRevision, or sourceLength identity. Reapply the trim from the original source, or remove it explicitly to reset this read.`);
    return undefined;
  }
  // Zero/zero is semantically the absence of a trim. Normalizing here keeps
  // reload, evidence hashes, and persistence idempotent.
  if (offset5p === 0 && offset3p === 0) return undefined;
  return { offset5p, offset3p, phredMin, sourceRevision, sequenceRevision, sourceLength };
}

// ─────────────────────────────────────────────────────────────────────────────
// Empty / sentinel alignment (used before alignment is run)
// ─────────────────────────────────────────────────────────────────────────────

export function emptyAlignment(): SangerAlignmentResult {
  return {
    templateStart:     0,
    templateEnd:       0,
    alignedRead:       "",
    alignedTemplate:   "",
    mismatchPositions: [],
    insertions:        0,
    deletions:         0,
    pairwiseIdentity:  0,
    readStart:         0,
    readEnd:           0,
    alignedReadBases:  0,
    informativeAlignedBases: 0,
    readCoverage:      0,
    coverageSufficient: false,
    confidence:        "unaligned",
    normalizedScore:   0,
    readReversed:      false,
    score:             0,
    leftTrim:          0,
    rightTrim:         0,
  };
}

/**
 * Compatibility-safe confidence lookup. New alignments persist the explicit
 * field; older fixtures/results are classified conservatively.
 */
export function alignmentConfidence(
  alignment: SangerAlignmentResult,
): SangerAlignmentConfidence {
  if (!hasSupportedPlacement(alignment)) return alignment.confidence === "unaligned" ? "unaligned" : "weak";
  if (
    alignment.confidence === "accepted"
    || alignment.confidence === "weak"
    || alignment.confidence === "unaligned"
  ) {
    return alignment.confidence;
  }
  if (alignment.templateStart <= 0 || alignment.templateEnd <= 0 || alignment.score <= 0) {
    return "unaligned";
  }
  return alignment.coverageSufficient !== false && alignment.pairwiseIdentity >= 0.9
    ? "accepted"
    : "weak";
}

export function isAcceptedAlignment(alignment: SangerAlignmentResult): boolean {
  return alignmentConfidence(alignment) === "accepted";
}

/** Versioned material contract for persisted verification freshness checks. */
export const SANGER_VERIFICATION_EVIDENCE_VERSION = 7;
export const SANGER_MSA_REVIEW_EVIDENCE_VERSION = 10;

/** Persisted verdict fields, independent of note timestamps and generated prose. */
export interface SangerMsaReviewEvidence {
  blockId?: string;
  evidenceVersion?: number;
  status?: import("./identity").MolBioVerificationStatus;
  totalReads: number;
  reviewedSpan?: { start: number; end: number };
  reviewedSpanLabel?: string;
  reviewedFeature?: import("./identity").SangerReviewedFeature;
  reviewedReferenceLength?: number;
  reviewedReferenceFingerprint?: string;
  reviewedReferenceSpans?: Array<{ start: number; end: number }>;
  variantCalls?: number;
  ambiguousCalls?: number;
  acceptedDifferences?: number;
  readErrors?: number;
  unresolvedDifferences?: number;
  outsideSpanDifferences?: number;
  differenceDecisions?: readonly import("./identity").SangerDifferenceDecision[];
  reviewedSources?: readonly SangerSourceRevision[];
}

/** Bind saved claims to a resolved scientific hash. Missing fields remain missing:
 * removing a scoped span must never turn its pass into whole-reference verification. */
export function computeSavedSangerReviewEvidenceHash(evidenceHash: string, review: SangerMsaReviewEvidence): string {
  const binding = sangerEvidenceHash(JSON.stringify([
    evidenceHash, review.blockId ?? null, review.evidenceVersion ?? null, review.status ?? null, review.totalReads,
    review.reviewedSpan ? [review.reviewedSpan.start, review.reviewedSpan.end] : null,
    review.reviewedSpanLabel ?? null, reviewedFeatureFields(review.reviewedFeature),
    review.reviewedReferenceLength ?? null, review.reviewedReferenceFingerprint ?? null,
    review.reviewedReferenceSpans?.map(span => [span.start, span.end]) ?? null,
    review.variantCalls ?? null, review.ambiguousCalls ?? null, review.acceptedDifferences ?? null,
    review.readErrors ?? null, review.unresolvedDifferences ?? null, review.outsideSpanDifferences ?? null,
    (review.differenceDecisions ?? []).map(d => [d.key, d.decision, d.by, d.at, d.reason?.trim() || null]),
    review.reviewedSources?.map(s => [s.path, s.kind, s.revision, s.mtime, s.size, s.participation, s.alignedIdentity, s.coverage, s.placementLabel]) ?? null,
  ]));
  // Retain the scientific digest so synchronous callers can check the saved
  // claims before resolving reads. Resolved callers also compare that digest.
  return `${evidenceHash}:${binding.slice(8)}`;
}

function placementEvidence(placement?: SangerPlacementAssessment) {
  if (!placement) return null;
  const { status, reason, bestScore, alternative } = placement;
  return [status, reason, bestScore, alternative ? [
    alternative.referenceStart, alternative.referenceSpan, alternative.readStart, alternative.readEnd, alternative.strand,
  ] : null];
}

/**
 * Stable synchronous fingerprint of the exact evidence currently under
 * review. The hash covers template/read sequences, qualities, visibility,
 * orientation/manual placement, and projected alignment statistics.
 * Pass the saved review to bind its verdict and scope as well. Without it,
 * this remains the scientific hash used for live source comparisons and traces.
 *
 * FNV-1a 64 is used as a drift detector rather than an authenticity proof;
 * frontmatter writes remain protected separately by mtime conflict checks.
 */
export function computeSangerVerificationEvidenceHash(
  doc: SangerMSADocument,
  review?: SangerMsaReviewEvidence,
): string {
  const evidenceHash = sangerScientificHash(doc, review);
  return review ? computeSavedSangerReviewEvidenceHash(evidenceHash, review) : evidenceHash;
}

function reviewedFeatureFields(feature?: import("./identity").SangerReviewedFeature) {
  return feature && [feature.id, feature.name, feature.start, feature.end, feature.strand];
}

export function sangerReviewedFeatureMaterial(template: SangerTemplate, review?: SangerMsaReviewEvidence) {
  const span = review?.reviewedSpan;
  const target = review?.reviewedFeature;
  if (target) return template.features.filter(f => target.id ? f.id === target.id : f.name === target.name)
    .map(reviewedFeatureFields);
  const label = review?.reviewedSpanLabel;
  return span && label && label !== `reference ${span.start}..${span.end}` && label.endsWith(` ${span.start}..${span.end}`)
    ? template.features.filter(f => `${f.name} ${span.start}..${span.end}` === label)
      .map(f => [f.name, f.start, f.end]) : undefined;
}

/** Exact source revisions detect changed samples. The scientific hash tracks
 * which observations share an acquisition, including the reference. */
function sharedAcquisitions(doc: SangerMSADocument): string[] | undefined {
  const groups = new Map<string, string[]>();
  for (const signal of sangerSignalKeys(doc.template)) groups.set(signal, ["reference"]);
  for (const read of doc.reads) {
    for (const signal of sangerSignalKeys(read)) {
      const group = groups.get(signal) ?? [];
      group.push(`read:${read.id}`);
      groups.set(signal, group);
    }
  }
  const shared = [...groups.values()].filter(group => group.length > 1);
  return shared.length ? shared.map(group => JSON.stringify(group.sort())).sort() : undefined;
}

export function sangerScientificHash(doc: SangerMSADocument, review?: SangerMsaReviewEvidence): string {
  const named = sangerReviewedFeatureMaterial(doc.template, review);
  const material = JSON.stringify({
    version: SANGER_VERIFICATION_EVIDENCE_VERSION,
    named,
    origin: doc.template.templateSource === "read" || doc.template.templateSource === "synthesized"
      ? [doc.template.templateSource, doc.template.sourceReadIds, doc.template.sourcePaths,
        doc.template.sourceSignalFingerprints, doc.template.sourceRevisions] : undefined,
    consensusOnly: doc.options.consensusOnly || undefined,
    sharedAcquisitions: sharedAcquisitions(doc),
    binaryReference: doc.template.sourceRevision?.kind === "binary" ? doc.template.sourceRevision.revision : undefined,
    template: sangerEvidenceTemplate(doc.template),
    options: {
      consensusMode: doc.options.consensusMode,
      qualityThreshold: doc.options.qualityThreshold,
    },
    // UI sorting must not make otherwise identical scientific evidence stale.
    reads: doc.reads
      .map((read) => ({
        id: read.id,
        name: read.name,
        sourcePath: read.sourcePath ?? "",
        sequence: read.sequence.toUpperCase(),
        quality: read.quality,
        traceLeftTrim: read.traceLeftTrim,
        traceKind: isUntrustedSangerRead(read) ? "untrusted" : read.trace ? (read.trace.synthesized ? "synthesized" : "measured") : "none",
        strand: read.strand,
        manualStrand: read.manualStrand ?? null,
        manualOffset: read.manualOffset,
        hidden: read.viewState.hidden,
        trim: read.viewState.trim,
        alignment: {
          placement: placementEvidence(read.alignment.placement),
          templateStart: read.alignment.templateStart,
          templateEnd: read.alignment.templateEnd,
          // Omit on legacy/linear evidence so its existing fingerprint is stable.
          ...(read.alignment.circularReferenceLength ? { circularReferenceLength: read.alignment.circularReferenceLength } : {}),
          alignedRead: read.alignment.alignedRead,
          alignedTemplate: read.alignment.alignedTemplate,
          mismatchPositions: read.alignment.mismatchPositions,
          insertions: read.alignment.insertions,
          deletions: read.alignment.deletions,
          pairwiseIdentity: read.alignment.pairwiseIdentity,
          readStart: read.alignment.readStart,
          readEnd: read.alignment.readEnd,
          alignedReadBases: read.alignment.alignedReadBases,
          informativeAlignedBases: read.alignment.informativeAlignedBases ?? 0,
          confidence: alignmentConfidence(read.alignment),
          normalizedScore: read.alignment.normalizedScore ?? 0,
          readReversed: read.alignment.readReversed,
        },
      }))
      .sort((left, right) => (
        left.id.localeCompare(right.id)
        || left.sourcePath.localeCompare(right.sourcePath)
        || left.name.localeCompare(right.name)
      )),
  });

  return sangerEvidenceHash(material);
}

function sangerEvidenceHash(material: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < material.length; i++) {
    hash ^= BigInt(material.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

type SangerEvidenceTemplate = Pick<SangerTemplate, "name" | "sourcePath" | "sourceReference" | "topology" | "sequence">;

/** The reference half of the evidence material: which block was reviewed, and its bases. */
function sangerEvidenceTemplate(template: SangerEvidenceTemplate) {
  return {
    name: template.name,
    sourcePath: template.sourcePath ?? "",
    sourceReference: template.sourceReference ? {
      path: template.sourceReference.path,
      source: template.sourceReference.source,
      blockId: template.sourceReference.blockId,
      recordIndex: template.sourceReference.recordIndex,
    } : null,
    topology: template.topology,
    sequence: template.sequence.toUpperCase(),
  };
}

/**
 * A saved review records this, so a surface without the reads can tell when
 * the evidence hash would change because of the reference alone.
 */
export function computeSangerReviewedReferenceFingerprint(template: SangerEvidenceTemplate): VaultRevision {
  return computeVaultRevision(JSON.stringify(sangerEvidenceTemplate(template)));
}

/** Bind reference coordinates to biology, independent of note formatting or annotations. */
export function computeSangerReferenceFingerprint(template: Pick<SangerTemplate, "sequence" | "topology">): VaultRevision {
  return computeVaultRevision(JSON.stringify([template.topology, template.sequence.toUpperCase()]));
}
