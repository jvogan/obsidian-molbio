/**
 * identity.ts — Stable plasmid / feature identity and verification helpers.
 *
 * Pure helpers only: no Obsidian imports. This keeps ID generation,
 * verification-summary shaping, and lazy feature-ID upgrades reusable across
 * renderers, note serializers, the HTTP bridge, and tests.
 */

// @ts-expect-error TS5097 -- native tests need the runtime extension.
import { computeVaultRevision } from "../vault-revision.ts";
import type { AlignmentResult } from "./align";
// @ts-expect-error TS5097 -- native consensus tests need the runtime extension.
import { circularReferencePosition } from "./sanger-circular-alignment.ts";
import type {
  ProteinConsequenceReport,
  ProteinConsequenceStatus,
} from "./protein-consequence";
import type { Feature, Plasmid } from "./types";
// @ts-expect-error TS5097 -- native consensus tests need the runtime extension.
import { alignmentPlacement, classifySangerAlignmentConfidence, projectAlignmentEvidence, sangerReferenceCoverableReadLength, type SangerPlacementAssessment } from "./sanger-alignment-policy.ts";
// @ts-expect-error TS5097 -- native tests need the runtime extension.
import { SANGER_VERIFICATION_EVIDENCE_VERSION, type SangerAlignmentConfidence } from "./sanger-msa.ts";
import type { SangerSourceRevision } from "./sanger-source-revision";

export type { ProteinConsequenceStatus } from "./protein-consequence";

export type MolBioVerificationStatus = "unverified" | "verified" | "warning";

export interface SangerReviewedScope {
  /** 1-based inclusive coordinates; start > end wraps only on a circular reference. */
  referenceTopology?: "circular";
  referenceStart: number;
  referenceEnd: number;
  referenceLength: number;
  /** Coordinates within the read input; readOffset locates it in the raw trace. */
  readStart: number;
  readEnd: number;
  readLength: number;
  readOffset: number;
  searchedReadLength: number;
  searchedReferenceLength: number;
  informativeAlignedBases: number;
  readCoverage: number;
  referenceCoverage: number;
  evidenceSummary?: string;
  confidence: SangerAlignmentConfidence;
  searchTruncated: boolean;
  placementStatus?: SangerPlacementAssessment["status"];
  placementAmbiguous?: boolean;
  rawReadLength?: number;
}

/** Number of distinct reference bases in a saved, at-most-one-turn scope. */
export function sangerReviewedReferenceLength(scope: SangerReviewedScope): number {
  const { referenceStart: start, referenceEnd: end, referenceLength: length } = scope;
  if (start < 1 || end < 1 || start > length || end > length) return 0;
  return end >= start ? end - start + 1
    : scope.referenceTopology === "circular" ? length - start + 1 + end : 0;
}

/** Shared saved-note and review wording, preserving legacy non-wrapped copy. */
export function sangerReviewedReferenceRange(scope: SangerReviewedScope): string {
  if (scope.referenceTopology === "circular" && scope.referenceStart > scope.referenceEnd) {
    const bp = (n: number) => n.toLocaleString("en-US");
    return `${bp(scope.referenceStart)}–${bp(scope.referenceLength)} and 1–${bp(scope.referenceEnd)} of ${bp(scope.referenceLength)} bp`;
  }
  return `${scope.referenceStart}–${scope.referenceEnd} of ${scope.referenceLength} bp`;
}

/** Q20 coverage as every review shows it, rounded down: 330 of 815 bp is 40.4%, and 99.96% never reads 100.0%. */
export function sangerCoveragePercent(fraction: number): string {
  return `${(Math.floor(fraction * 1000) / 10).toFixed(1)}%`;
}

/** Keep saved notes' rounding (330 of 815 bp is 40.5%) and reserve 100.0% for complete coverage. */
const savedCoveragePercent = (fraction: number): string => {
  const rounded = (fraction * 100).toFixed(1);
  return fraction < 1 && rounded === "100.0" ? "99.9%" : `${rounded}%`;
};

/**
 * Scope copy used before a decision as well as in saved evidence. A view
 * passes `sangerCoveragePercent` so it shows the figure every review shows;
 * saved evidence keeps its own rounding.
 */
export function sangerVerificationScopeSummary(scope: SangerReviewedScope, percent: (fraction: number) => string = savedCoveragePercent): string {
  const parts = [scope.confidence === "accepted"
    ? (scope.evidenceSummary ?? `Reference ${sangerReviewedReferenceRange(scope)}`)
      + (scope.referenceCoverage > 0 ? ` (${percent(scope.referenceCoverage)} informative coverage)` : "")
    : scope.readLength <= 0 || scope.referenceLength <= 0
      ? "Complete input lengths unavailable; verification has not been assessed"
      : `Alignment ${scope.confidence}; no accepted verification evidence`];
  if (scope.searchTruncated) {
    parts.push(scope.readLength > 0 && scope.referenceLength > 0
      ? `Search covered reference 1–${scope.searchedReferenceLength} of ${scope.referenceLength} bp and ${scope.searchedReadLength} of ${scope.readLength} selected read bases; remaining bases were not searched`
      : "Search was truncated; complete search extents were not supplied");
  }
  return parts.join(". ");
}

export interface MolBioVerificationRecord {
  status: MolBioVerificationStatus;
  evidenceHash?: string;
  evidenceVersion?: number;
  needsReview?: boolean;
  verifiedAt?: string;
  traceFile?: string;
  traceSample?: string;
  referenceName?: string;
  referenceId?: string;
  alignmentIdentity?: number;
  alignedLength?: number;
  reviewedScope?: SangerReviewedScope;
  reviewedSources?: SangerSourceRevision[];
  /** Versioned fingerprint of the reference's bases and topology as reviewed; absent in reviews saved before it existed. */
  referenceFingerprint?: string;
  /** Substitutions between two unambiguous ACGT bases. */
  mismatches?: number;
  /** Aligned non-ACGT calls, including equal N/N columns. Absent in old records. */
  ambiguousCalls?: number;
  insertions?: number;
  deletions?: number;
  /** Altered sequence length minus reference length, in bases. */
  netLengthChange?: number;
  /**
   * Coding consequence status. The legacy `not-evaluated` value remains the
   * default when no explicit CDS-aware report was supplied; callers must not
   * infer a biological consequence from the sequence-level counters alone.
   */
  proteinConsequence?: ProteinConsequenceStatus;
  /** @deprecated Legacy unvalidated field. Retained only for reading old notes. */
  silentMutations?: number;
  /** @deprecated Legacy unvalidated field. Retained only for reading old notes. */
  nonsilentMutations?: number;
  /** @deprecated Legacy net-indel heuristic. Retained only for reading old notes. */
  frameshift?: boolean;
  summary?: string;
  /** All observed difference sites, keyed as `SangerDifferenceDecision.key`. */
  differences?: string[];
  outsideReviewedSpan?: string[];
  reviewedSpanLabel?: string;
  acceptedDifferences?: number;
  readErrors?: number;
  unresolvedDifferences?: number;
  differenceDecisions?: SangerDifferenceDecision[];
  reviewedSpan?: SangerReviewedSpan;
  reviewedFeature?: SangerReviewedFeature;
  /** "Verified, 1 accepted difference", "Differences found", … */
  verdict?: string;
}

/** Canonical binding for a direct review, independent of YAML key order and generated prose. */
export function computeDirectVerificationEvidenceHash(record: MolBioVerificationRecord): string {
  const scope = record.reviewedScope;
  return computeVaultRevision(JSON.stringify([
    record.evidenceVersion, record.status, record.referenceFingerprint,
    record.traceFile, record.traceSample, record.referenceId, record.referenceName, record.verifiedAt,
    record.alignmentIdentity, record.alignedLength, reviewedFeatureKey(record.reviewedFeature),
    scope && Object.keys(scope).sort().filter(key => scope[key as keyof SangerReviewedScope] != null)
      .map(key => [key, scope[key as keyof SangerReviewedScope]]),
    record.reviewedSpan && [record.reviewedSpan.start, record.reviewedSpan.end], record.reviewedSpanLabel,
    record.mismatches, record.insertions, record.deletions, record.ambiguousCalls ?? 0, record.netLengthChange,
    record.proteinConsequence, record.acceptedDifferences, record.readErrors, record.unresolvedDifferences,
    record.outsideReviewedSpan ?? [],
    (record.differenceDecisions ?? []).map(d => [d.key, d.decision, d.by, d.at, d.reason?.trim() || undefined]),
    record.reviewedSources?.map(s => [s.path, s.kind, s.revision, s.mtime, s.size]),
  ]));
}

export interface FeatureMutationCounts {
  mismatches: number;
  insertions: number;
  deletions: number;
  netLengthChange: number;
}

/** A stable-id collision inside one parsed plasmid block. */
export interface DuplicateFeatureIdGroup {
  /** The exact (trimmed) id shared by the features. */
  id: string;
  /** Zero-based indices in the YAML `features:` sequence. */
  indices: number[];
}

/**
 * Machine-readable identity diagnostic for a parsed construct.  Keeping this
 * shape next to the pure duplicate detector lets vault indexes, public API
 * consumers, and UI surfaces render the same actionable warning without
 * reparsing or guessing at the failure mode.
 */
export interface DuplicateFeatureIdentityConflict {
  code: "duplicate-feature-id";
  groups: DuplicateFeatureIdGroup[];
  /** True when the explicit source-preserving repair helper may be offered. */
  repairAvailable: true;
}

/** A stable construct-id collision across notes in one vault/index snapshot. */
export interface DuplicatePlasmidIdGroup {
  /** The exact (trimmed) id shared by the notes. */
  id: string;
  /** Vault-relative paths, in deterministic lexical order. */
  paths: string[];
}

/** A source entry accepted by {@link findDuplicatePlasmidIds}. */
export interface PlasmidIdentityEntry {
  id?: string;
  path: string;
}

/**
 * Return every repeated feature id, without treating missing ids as a
 * collision.  IDs are opaque identifiers and therefore compared
 * case-sensitively; surrounding whitespace is ignored because the parser and
 * frontmatter reader both normalize it at the persistence boundary.
 */
export function findDuplicateFeatureIds(
  features: readonly Pick<Feature, "id">[],
): DuplicateFeatureIdGroup[] {
  const buckets = new Map<string, number[]>();
  features.forEach((feature, index) => {
    const id = normalizeStableId(feature.id);
    if (!id) return;
    const indices = buckets.get(id);
    if (indices) indices.push(index);
    else buckets.set(id, [index]);
  });
  return [...buckets.entries()]
    .filter(([, indices]) => indices.length > 1)
    .map(([id, indices]) => ({ id, indices: [...indices] }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** True when a construct contains an ambiguous feature identity. */
export function hasDuplicateFeatureIds(
  features: readonly Pick<Feature, "id">[],
): boolean {
  return findDuplicateFeatureIds(features).length > 0;
}

/**
 * Return every repeated construct id in a vault snapshot.  This is an
 * identity diagnostic, not a resolver: callers must not pick the first path
 * from a returned group.
 */
export function findDuplicatePlasmidIds(
  entries: readonly PlasmidIdentityEntry[],
): DuplicatePlasmidIdGroup[] {
  const buckets = new Map<string, string[]>();
  for (const entry of entries) {
    const id = normalizeStableId(entry.id);
    if (!id) continue;
    const paths = buckets.get(id);
    if (paths) paths.push(entry.path);
    else buckets.set(id, [entry.path]);
  }
  return [...buckets.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([id, paths]) => ({
      id,
      paths: [...new Set(paths)].sort((a, b) => a.localeCompare(b)),
    }))
    .filter((group) => group.paths.length > 1)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Resolve a construct by id only when the id is unique in the supplied
 * snapshot.  Returning `null` for both "not found" and "ambiguous" is
 * deliberate: an id-only caller must ask for an explicit path after a
 * collision instead of silently mutating an arbitrary copied note.
 */
export function resolveUniquePlasmidById<T extends PlasmidIdentityEntry>(
  entries: readonly T[],
  id: string,
): T | null {
  const wanted = normalizeStableId(id);
  if (!wanted) return null;
  const matches = entries.filter((entry) => normalizeStableId(entry.id) === wanted);
  return matches.length === 1 ? matches[0] : null;
}

/** Raised when a caller asks a persistence boundary to serialize ambiguous ids. */
export class DuplicateFeatureIdError extends Error {
  readonly groups: DuplicateFeatureIdGroup[];

  constructor(groups: DuplicateFeatureIdGroup[]) {
    const detail = groups
      .map((group) => `${group.id} at feature indices ${group.indices.join(", ")}`)
      .join("; ");
    super(`Duplicate feature id${groups.length === 1 ? "" : "s"}: ${detail}`);
    this.name = "DuplicateFeatureIdError";
    this.groups = groups.map((group) => ({ id: group.id, indices: [...group.indices] }));
  }
}

/** Build a serializable diagnostic from a duplicate-feature error/group list. */
export function duplicateFeatureIdentityConflict(
  groups: readonly DuplicateFeatureIdGroup[],
): DuplicateFeatureIdentityConflict {
  return {
    code: "duplicate-feature-id",
    groups: groups.map((group) => ({ id: group.id, indices: [...group.indices] })),
    repairAvailable: true,
  };
}

/**
 * Make the existing lazy feature-id helper optionally strict.  The default
 * remains backwards-compatible for legacy/id-less notes; strict callers at a
 * read or write boundary fail closed instead of allowing an ambiguous id to
 * enter a resolver or serializer.
 */
export interface EnsureFeatureIdsOptions {
  rejectDuplicates?: boolean;
}

function randomSuffix(length: number): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, length);
  }
  const seed = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return seed.slice(0, length);
}

export function createMolBioId(prefix: "mbp" | "mbf" = "mbp"): string {
  return `${prefix}_${randomSuffix(12)}`;
}

function normalizeStableId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

export function ensureFeatureId<T extends Feature>(feature: T): T {
  if (typeof feature.id === "string" && feature.id.trim().length > 0) return feature;
  return { ...feature, id: createMolBioId("mbf") };
}

export function ensureFeatureIds<T extends Feature>(
  features: T[],
  options: EnsureFeatureIdsOptions = {},
): T[] {
  let changed = false;
  const next = features.map((feature) => {
    const ensured = ensureFeatureId(feature);
    if (ensured !== feature) changed = true;
    return ensured;
  });
  if (options.rejectDuplicates) {
    const duplicates = findDuplicateFeatureIds(next);
    if (duplicates.length > 0) throw new DuplicateFeatureIdError(duplicates);
  }
  return changed ? next : features;
}

export function ensurePlasmidFeatureIds<T extends Plasmid>(
  plasmid: T,
  options: EnsureFeatureIdsOptions = {},
): T {
  const nextFeatures = ensureFeatureIds(plasmid.features, options);
  if (nextFeatures === plasmid.features) return plasmid;
  return { ...plasmid, features: nextFeatures };
}

export interface FeatureIdRepair {
  index: number;
  previousId: string;
  id: string;
}

export interface DuplicateFeatureIdRepairResult<T extends Plasmid> {
  plasmid: T;
  repairs: FeatureIdRepair[];
}

/**
 * Deterministically repair repeated feature ids while preserving the first
 * occurrence and every already-unique id.  The function is intentionally
 * pure and does not run from a parser/read path: callers should invoke it
 * only immediately before an explicitly authorized persistence operation.
 *
 * The generated id includes a stable hash of the original id, feature tuple,
 * and occurrence index.  A bounded suffix handles the unlikely case where a
 * hand-authored id already occupies that generated value.  Running the
 * function on its own output is therefore a no-op (one-time/idempotent).
 */
export function repairDuplicateFeatureIdsWithReport<T extends Plasmid>(
  plasmid: T,
): DuplicateFeatureIdRepairResult<T> {
  const duplicateGroups = findDuplicateFeatureIds(plasmid.features);
  if (duplicateGroups.length === 0) return { plasmid, repairs: [] };

  const duplicateIndices = new Set<number>();
  for (const group of duplicateGroups) {
    // Keep the first row's stable id. Every later row is ambiguous and gets a
    // new deterministic id at the explicit repair boundary.
    for (const index of group.indices.slice(1)) duplicateIndices.add(index);
  }
  const usedIds = new Set<string>();
  for (const feature of plasmid.features) {
    const id = normalizeStableId(feature.id);
    if (id) usedIds.add(id);
  }

  const repairs: FeatureIdRepair[] = [];
  const features = plasmid.features.map((feature, index) => {
    const previousId = normalizeStableId(feature.id);
    if (!previousId || !duplicateIndices.has(index)) return feature;

    const seed = [
      previousId,
      index,
      feature.name,
      feature.start,
      feature.end,
      feature.strand,
      feature.type,
      feature.color ?? "",
      feature.shape ?? "",
      feature.uniprot ?? "",
      feature.source ?? "",
      feature.notes ?? "",
    ].join("\u001f");
    const base = `mbf_repair_${stableIdentityHash(seed)}`;
    let nextId = base;
    let suffix = 2;
    while (usedIds.has(nextId)) nextId = `${base}_${suffix++}`;
    usedIds.add(nextId);
    repairs.push({ index, previousId, id: nextId });
    return { ...feature, id: nextId };
  });

  return {
    plasmid: { ...plasmid, features },
    repairs,
  };
}

/** Convenience form for callers that only need the repaired plasmid. */
export function repairDuplicateFeatureIds<T extends Plasmid>(plasmid: T): T {
  return repairDuplicateFeatureIdsWithReport(plasmid).plasmid;
}

/** Small deterministic non-cryptographic hash for repair IDs. */
function stableIdentityHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Attach the stable ID from a complete vault note to its parsed plasmid.
 * Frontmatter is authoritative for full-note reads because it is the vault's
 * indexed identity surface. The block-level ID remains the portable fallback
 * for copied/exported standalone plasmid blocks and legacy callers.
 */
export function hydratePlasmidId<T extends Plasmid>(
  plasmid: T,
  frontmatterId: string | undefined,
): T {
  const authoritativeId = frontmatterId?.trim() || plasmid.id;
  if (!authoritativeId || authoritativeId === plasmid.id) return plasmid;
  return { ...plasmid, id: authoritativeId };
}

export function countAlignmentMutations(result: AlignmentResult): FeatureMutationCounts {
  // Verification aligns the observed/altered sample as A and the reference as
  // B. A gap in A is therefore a deletion from the sample; a gap in B is an
  // insertion in the sample. Keep this direction explicit so the factual net
  // length change has the same sign as alteredLength - referenceLength.
  let mismatches = 0;
  let insertions = 0;
  let deletions = 0;
  for (let i = 0; i < result.alignedA.length; i++) {
    const a = result.alignedA[i];
    const b = result.alignedB[i];
    if (a === "-" && b !== "-") {
      deletions++;
    } else if (a !== "-" && b === "-") {
      insertions++;
    } else if (a !== b) {
      mismatches++;
    }
  }
  return {
    mismatches,
    insertions,
    deletions,
    netLengthChange: insertions - deletions,
  };
}

/** Verification-only column classes; ambiguous read calls cannot establish insertions. */
export function classifyVerificationColumn(readBase: string, referenceBase: string):
  "match" | "substitution" | "ambiguous" | "insertion" | "deletion" {
  if (readBase === "-" && referenceBase === "-") return "match";
  if (readBase === "-") return "deletion";
  if (!/^[ACGT]$/i.test(readBase)) return "ambiguous";
  if (referenceBase === "-") return "insertion";
  if (!/^[ACGT]$/i.test(referenceBase)) return "ambiguous";
  return readBase.toUpperCase() === referenceBase.toUpperCase() ? "match" : "substitution";
}

/** A scientist's call on one difference site. The review and the bridge share the key. */
export interface SangerDifferenceDecision {
  /** `716:T>A` substitution, `716:T>-` deletion, `715:->G`/`715:->AA` insertion allele after base 715. */
  key: string;
  decision: "accepted" | "rejected" | "read-error";
  by: string;
  at: string;
  reason?: string;
}

/** Inclusive 1-based reference interval a verdict covers; absent means the whole reference.
 * On a circular reference, start > end crosses the origin (2600..100). */
export interface SangerReviewedSpan { start: number; end: number }
export interface SangerReviewedFeature extends SangerReviewedSpan {
  id?: string;
  name: string;
  strand?: 1 | -1 | 0;
}

export function reviewedFeature({ id, name, start, end, strand }: SangerReviewedFeature): SangerReviewedFeature {
  return { ...(id ? { id } : {}), name, start, end, ...(strand != null ? { strand } : {}) };
}

export function reviewedFeatureKey(feature?: SangerReviewedFeature): string | undefined {
  return feature && JSON.stringify(reviewedFeature(feature));
}

/** True when a reference base lies in the span, including a span across the origin. */
export function sangerPositionInSpan(position: number, span?: SangerReviewedSpan | null): boolean {
  return !span || (span.start <= span.end
    ? position >= span.start && position <= span.end
    : position >= span.start || position <= span.end);
}

/**
 * Default reviewed span: the one feature named as an insert ("Insert",
 * "GFP insert"). Without exactly one, the verdict covers the whole reference.
 */
export function defaultSangerReviewedSpan(
  features: ReadonlyArray<{ name?: string; start: number; end: number }>, referenceLength: number,
  topology: "linear" | "circular" = "linear",
): SangerReviewedSpan | null {
  const insert = defaultSangerReviewedFeature(features, referenceLength, topology);
  return insert ? { start: insert.start, end: insert.end } : null;
}

export function defaultSangerReviewedFeature(
  features: ReadonlyArray<SangerReviewedSpan & Partial<SangerReviewedFeature>>, referenceLength: number,
  topology: "linear" | "circular" = "linear",
): SangerReviewedFeature | undefined {
  const inserts = features.filter((feature) => /\binsert\b/i.test(feature.name ?? "")
    && parseSangerReviewedSpan(`${feature.start}..${feature.end}`, referenceLength, topology));
  return inserts.length === 1 ? reviewedFeature(inserts[0] as SangerReviewedFeature) : undefined;
}

/** Shared UI/bridge validation for an inclusive reference interval. */
export function parseSangerReviewedSpan(value: unknown, referenceLength: number, topology: "linear" | "circular" = "linear"): SangerReviewedSpan | null {
  const match = typeof value === "string" ? /^\s*(\d+)\s*(?:\.\.|-|:)\s*(\d+)\s*$/.exec(value) : null;
  if (!match) return null;
  const start = Number(match[1]), end = Number(match[2]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && start <= referenceLength && end >= 1 && end <= referenceLength && (start <= end || topology === "circular")
    ? { start, end } : null;
}

/** Name the exact interval, retaining the feature name when available. */
export function sangerReviewedSpanLabel(
  span: SangerReviewedSpan, features: ReadonlyArray<{ name?: string; start: number; end: number }> = [],
): string {
  const name = features.find((f) => f.start === span.start && f.end === span.end)?.name;
  return `${name || "reference"} ${span.start}..${span.end}`;
}

/**
 * A verdict summarised away from its review names the span it covers:
 * "Verified over 96–161 (66 of 815 bp)". A whole-reference verdict reads as given.
 */
export function sangerScopedVerdict(verdict: string, span?: SangerReviewedSpan | null, referenceLength?: number): string {
  if (!span) return verdict;
  const of = referenceLength
    ? ` (${((span.end - span.start + referenceLength) % referenceLength + 1).toLocaleString()} of ${referenceLength.toLocaleString()} bp)` : "";
  return `${verdict} over ${span.start}–${span.end}${of}`;
}

export function sangerDifferenceInSpan(key: string, span?: SangerReviewedSpan | null): boolean {
  return sangerPositionInSpan(Number(key.split(":")[0]), span);
}

export function sangerDifferenceKey(position: number, referenceBase: string, readBase: string): string {
  return `${position}:${referenceBase.toUpperCase()}>${readBase.toUpperCase()}`;
}

export interface ParsedSangerDifferenceKey {
  position: number;
  referenceAllele: string;
  readAllele: string;
  key: string;
  kind: "substitution" | "insertion" | "deletion";
}

/** Parse the canonical decision identity shared by reviews and the bridge.
 * Insertions are one event with the complete inserted allele, not one key per
 * alignment column: `715:->A` and `715:->AA` are deliberately different.
 */
export function parseSangerDifferenceKey(value: unknown): ParsedSangerDifferenceKey | null {
  const match = typeof value === "string"
    ? /^([1-9]\d*):([ACGT-])>([ACGT]+|-)$/i.exec(value.trim()) : null;
  if (!match) return null;
  const position = Number(match[1]);
  if (!Number.isSafeInteger(position)) return null;
  const referenceAllele = match[2].toUpperCase();
  const readAllele = match[3].toUpperCase();
  const kind = referenceAllele === "-" ? "insertion"
    : readAllele === "-" ? "deletion" : "substitution";
  if ((kind === "insertion" && readAllele === "-")
    || (kind !== "insertion" && readAllele.length !== 1)
    || (kind === "substitution" && referenceAllele === readAllele)) return null;
  return {
    position, referenceAllele, readAllele, kind,
    key: sangerDifferenceKey(position, referenceAllele, readAllele),
  };
}

/**
 * Walk one read's alignment against the reference. Insertions take the
 * preceding reference base's position. Only columns inside the span count.
 */
export function sangerReviewedColumns(
  read: string, reference: string, referenceStart: number, referenceLength: number,
  span?: SangerReviewedSpan | null,
): {
  keys: string[];
  ambiguous: number;
  covered: number;
  matched: number[];
  insertionAnchors: number[];
  /** Anchors followed by another reference column in this traversal. */
  transitions: number[];
  findings: Array<{ position: number; column: number; kind: string; key?: string }>;
} {
  const out: ReturnType<typeof sangerReviewedColumns> = {
    keys: [], ambiguous: 0, covered: 0, matched: [], insertionAnchors: [], transitions: [], findings: [],
  };
  let referencePosition = referenceStart - 1;
  let previous: number | undefined;
  for (let i = 0; i < reference.length; i++) {
    if (reference[i] === "-") {
      const position = referenceLength > 0
        ? ((referencePosition - 1) % referenceLength + referenceLength) % referenceLength + 1 : referencePosition;
      const first = i;
      while (i + 1 < reference.length && reference[i + 1] === "-") i++;
      if (!sangerPositionInSpan(position, span)) continue;
      const calls = read.slice(first, i + 1).split("");
      const allele = calls.filter((base) => base !== "-").join("").toUpperCase();
      if (allele.length) out.insertionAnchors.push(position);
      const canonicalAllele = allele.length > 0 && /^[ACGT]+$/.test(allele) ? allele : null;
      const key = canonicalAllele ? sangerDifferenceKey(position, "-", canonicalAllele) : undefined;
      for (let column = first; column <= i; column++) {
        const kind = classifyVerificationColumn(read[column] ?? "-", "-");
        if (kind === "match") continue;
        out.findings.push({ position, column, kind, ...(key ? { key } : {}) });
        if (kind === "ambiguous") out.ambiguous++;
      }
      // A partly ambiguous run cannot be accepted one base at a time. It stays
      // ambiguous until the complete inserted allele is measured.
      if (key) out.keys.push(key);
      continue;
    }
    if (reference[i] !== "-") referencePosition++;
    const position = referenceLength > 0
      ? ((referencePosition - 1) % referenceLength + referenceLength) % referenceLength + 1 : referencePosition;
    if (previous !== undefined) out.transitions.push(previous);
    previous = position;
    if (!sangerPositionInSpan(position, span)) continue;
    if (reference[i] !== "-") out.covered++;
    const kind = classifyVerificationColumn(read[i] ?? "-", reference[i]);
    if (kind === "match") { if (reference[i] !== "-") out.matched.push(position); continue; }
    const key = kind === "ambiguous" ? undefined
      : sangerDifferenceKey(position, reference[i], read[i] ?? "-");
    out.findings.push({ position, column: i, kind, ...(key ? { key } : {}) });
    if (kind === "ambiguous") out.ambiguous++;
    else out.keys.push(key!);
  }
  return out;
}

export interface SangerReadErrorSupport {
  transitions?: ReadonlySet<number>;
  variantPositions?: ReadonlySet<number>;
  keys: ReadonlySet<string>;
  matched: ReadonlySet<number>;
  covered: ReadonlySet<number>;
  insertionAnchors: ReadonlySet<number>;
}

/**
 * A read error is a read disagreeing with the others: it counts only where
 * the reads that call the reference base, spanning both flanks of the site,
 * are at least as many as the reads that show the difference. Other
 * read-error decisions are dropped, so the site stays a difference.
 */
export function sangerReadErrorAllowed(
  key: string, reads: readonly SangerReadErrorSupport[],
  reference?: { topology: "linear" | "circular"; length: number },
): boolean {
  return sangerReadErrorEvidence(key, reads, reference).allowed;
}

/** The same flank-spanning counts drive eligibility and the review's tie notice. */
export function sangerReadErrorEvidence(
  key: string, reads: readonly SangerReadErrorSupport[],
  reference?: { topology: "linear" | "circular"; length: number },
): { showing: number; calling: number; allowed: boolean } {
  const parsed = parseSangerDifferenceKey(key);
  const position = parsed?.position ?? Number(key.split(":")[0]);
  // An insertion after base p sits between p and p + 1.
  const flank = (at: number): number => reference?.topology === "circular" && reference.length > 0
    ? ((at - 1) % reference.length + reference.length) % reference.length + 1 : at;
  const left = flank(key.includes(":->") ? position : position - 1);
  const right = flank(position + 1);
  if (!parsed) return { showing: 0, calling: 0, allowed: false };
  const insertion = parsed.kind === "insertion";
  let showing = 0, calling = 0;
  let observed = false;
  for (const read of reads) {
    // Substitutions and deletions compete at the base. Insertions compete
    // at the following slot, independently of the base at the anchor.
    if (read.keys.has(key)) observed = true;
    const variant = insertion ? read.insertionAnchors.has(position)
      : read.variantPositions?.has(position)
        ?? [...read.keys].some(k => k.startsWith(`${position}:`) && !k.includes(":->"));
    if (variant) { showing++; continue; }
    if (insertion && !read.transitions?.has(position)) continue;
    if (read.matched.has(position) && read.covered.has(left) && read.covered.has(right)) calling++;
  }
  return { showing, calling, allowed: observed && showing > 0 && calling >= showing };
}

/** Accepted changes and recorded read errors are resolved; rejected sites remain differences. */
export function resolveSangerDifferences(
  keys: readonly string[], decisions: readonly SangerDifferenceDecision[] = [],
): { unresolved: number; accepted: number; rejected: number; readErrors: number; decisions: SangerDifferenceDecision[] } {
  const present = new Set(keys);
  const applied = new Map<string, SangerDifferenceDecision>();
  for (const decision of decisions) if (present.has(decision.key)) applied.set(decision.key, decision);
  const accepted = new Set([...applied.values()].filter((d) => d.decision === "accepted").map((d) => d.key));
  const readErrors = new Set([...applied.values()].filter((d) => d.decision === "read-error").map((d) => d.key));
  return {
    unresolved: keys.filter((key) => !accepted.has(key) && !readErrors.has(key)).length,
    readErrors: readErrors.size,
    accepted: accepted.size,
    rejected: [...applied.values()].filter((d) => d.decision === "rejected").length,
    decisions: [...applied.values()],
  };
}

export const MIN_SANGER_VERIFICATION_MEAN_QUALITY = 20;
export const MIN_SANGER_VERIFICATION_INFORMATIVE_BASES = 20;

/** Mask calls without measured Q20 support; gaps have no measured basecall. */
export function sangerEvidenceBases(
  read: string, quality: readonly number[], start: number, measured: boolean, reversed = false,
): string {
  let index = Math.max(0, (start ?? 1) - 1);
  return Array.from(read, (base) => {
    if (base === "-") return base;
    const q = quality[reversed ? quality.length - 1 - index : index];
    index++;
    return measured && Number.isFinite(q) && q >= MIN_SANGER_VERIFICATION_MEAN_QUALITY ? base : "?";
  }).join("");
}

/** Walk the actual Q20-masked traversal, including a crossed circular origin.
 * A read end never supplies a flank for the opposite end. */
export function sangerHasMeasuredFlank(masked: string, column: number, step: 1 | -1): boolean {
  while (masked[column] === "-") column += step;
  return /^[ACGT]$/i.test(masked[column] ?? "");
}

export function sangerHasMeasuredDeletion(masked: string, column: number): boolean {
  return masked[column] === "-" && sangerHasMeasuredFlank(masked, column, -1)
    && sangerHasMeasuredFlank(masked, column, 1);
}

export function sangerCoverageSpans(coverage: readonly number[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  coverage.forEach((depth, index) => {
    if (depth <= 0) return;
    const previous = spans[spans.length - 1];
    if (previous?.end === index) previous.end = index + 1;
    else spans.push({ start: index + 1, end: index + 1 });
  });
  return spans;
}

/** Bounded measured scope for the review, trace view and saved reports. */
export function sangerCoverageSummary(spans: Array<{ start: number; end: number }>, length: number): string {
  if (!spans.length) return `No measured coverage of the ${length} bp reference`;
  if (spans.length === 1) {
    const { start, end } = spans[0];
    return `Covered ${start}${start === end ? "" : `–${end}`} of ${length} bp`;
  }
  const sizes = spans.map(({ start, end }) => end - start + 1);
  return `${sizes.reduce((a, b) => a + b, 0)} of ${length} bp at Q20+ (${spans.length} stretches, longest ${sizes.reduce((a, b) => Math.max(a, b), 0)} bp)`;
}

/** Shared verdict for single-trace and multi-read reviews; saving is not acceptance. */
export function sangerVerificationVerdict(evidence: {
  accepted: boolean;
  completeReference: boolean;
  /** Differences the scientist has not accepted. */
  differences: number;
  ambiguousCalls: number;
  /** Positions where accepted reads call different bases. */
  conflicts?: number;
}): MolBioVerificationStatus {
  if (!evidence.accepted) return "unverified";
  return evidence.completeReference && evidence.differences === 0 && evidence.ambiguousCalls === 0 && !evidence.conflicts
    ? "verified" : "warning";
}

/** The verdict as the review, the saved note and the bridge show it. */
export function sangerVerdictLabel(
  status: MolBioVerificationStatus, unresolvedDifferences: number, acceptedDifferences: number,
  scope: { reviewedSpan?: SangerReviewedSpan | null; reviewedSpanLabel?: string; outsideSpanDifferences?: number; readErrors?: number;
    /** Where accepted reads disagree: "at 251", "after 250". */
    conflicts?: readonly string[];
    /** Accepted alleles that lack the measured evidence needed for verification. */
    evidenceGaps?: readonly string[] } = {},
): string {
  const conflicts = scope.conflicts ?? [];
  const evidenceGaps = scope.evidenceGaps ?? [];
  let label = status === "verified" ? "Verified"
    : unresolvedDifferences > 0 ? "Differences found"
    : status === "warning" && evidenceGaps.length > 0
      ? `Insufficient Q20 evidence ${evidenceGaps.slice(0, 3).join(", ")}${evidenceGaps.length > 3 ? ` and ${evidenceGaps.length - 3} more` : ""}`
        + (conflicts.length > 0 ? `; reads disagree ${conflicts.slice(0, 3).join(", ")}${conflicts.length > 3 ? ` and ${conflicts.length - 3} more` : ""}` : "")
    : status === "warning" && conflicts.length > 0
      ? `Reads disagree ${conflicts.slice(0, 3).join(", ")}${conflicts.length > 3 ? ` and ${conflicts.length - 3} more` : ""}`
    : status === "warning" ? "Warning" : "Unverified";
  if (status === "verified") {
    if (scope.reviewedSpan) label += ` over ${scope.reviewedSpanLabel || sangerReviewedSpanLabel(scope.reviewedSpan)}`;
    if (acceptedDifferences > 0) label += `, ${acceptedDifferences} accepted difference${acceptedDifferences === 1 ? "" : "s"}`;
  }
  const readErrors = scope.readErrors ?? 0;
  if (readErrors > 0) label += `; ${readErrors} read error${readErrors === 1 ? "" : "s"} recorded`;
  const outside = scope.outsideSpanDifferences ?? 0;
  if (outside > 0) label += `; ${outside} difference${outside === 1 ? "" : "s"} outside the span`;
  return label;
}

export function summarizeVerification(
  result: AlignmentResult,
  opts: {
    traceFile?: string;
    traceSample?: string;
    referenceName?: string;
    referenceId?: string;
    forceStatus?: MolBioVerificationStatus;
    /** Complete input lengths before a bounded alignment search. */
    readLength?: number;
    /** Full call count before slicing. readOffset is in original trace order. */
    rawReadLength?: number;
    trimmedReadLength?: number;
    placement?: SangerPlacementAssessment;
    referenceLength?: number;
    referenceTopology?: "linear" | "circular";
    quality?: readonly number[];
    measuredTrace?: boolean;
    readReversed?: boolean;
    readOffset?: number;
    searchedReadLength?: number;
    searchedReferenceLength?: number;
    searchTruncated?: boolean;
    reviewedSources?: readonly SangerSourceRevision[];
    /** Optional CDS-aware report. Only its bounded status is retained here. */
    proteinConsequence?: ProteinConsequenceReport | null;
    /** Reference interval the verdict covers. Default: the whole reference. */
    reviewedSpan?: SangerReviewedSpan | null;
    reviewedFeature?: SangerReviewedFeature;
    reviewedSpanLabel?: string;
    differenceDecisions?: readonly SangerDifferenceDecision[];
  } = {},
): MolBioVerificationRecord {
  const proteinStatus = normalizeProteinConsequenceStatus(opts.proteinConsequence?.status)
    ?? "not-evaluated";
  const readLength = Math.max(0, Math.trunc(opts.trimmedReadLength ?? opts.readLength ?? 0));
  const referenceLength = Math.max(0, Math.trunc(opts.referenceLength ?? 0));
  const rawLength = opts.rawReadLength ?? readLength;
  const offset = opts.readOffset ?? 0;
  const searchedReadLength = Math.min(readLength, opts.searchedReadLength ?? readLength);
  const searchedReferenceLength = Math.min(referenceLength, opts.searchedReferenceLength ?? referenceLength);
  const circular = opts.referenceTopology === "circular";
  const traversalStart = result.startB ?? 0;
  const traversalEnd = result.endB ?? 0;
  const referenceStart = circular ? circularReferencePosition(traversalStart, referenceLength) : traversalStart;
  const referenceEnd = circular ? circularReferencePosition(traversalEnd, referenceLength) : traversalEnd;
  const referenceSpan = circular && traversalEnd > 0 && traversalEnd < traversalStart
    ? referenceLength - traversalStart + 1 + traversalEnd
    : traversalEnd - traversalStart + 1;
  const readStart = result.startA ?? 0;
  const readEnd = result.endA ?? 0;
  const evidence = projectAlignmentEvidence(result.alignedB, result.alignedA, referenceStart, rawLength);
  const placement = alignmentPlacement(result, opts.placement);
  const retained = placement.status === "resolved-by-raw";
  const shift = retained || opts.rawReadLength === undefined ? 0 : opts.readReversed ? rawLength - offset - readLength : offset;
  const templateEnd = referenceStart + referenceSpan - 1;
  const eligible = sangerReferenceCoverableReadLength({
    templateStart: referenceStart, templateEnd, alignedReadBases: evidence.alignedReadBases,
    readStart: readStart + shift, readEnd: readEnd + shift,
    circularReferenceLength: circular ? referenceLength : undefined,
  }, retained ? readLength : rawLength, referenceLength);
  const coordinatesValid = Number.isSafeInteger(rawLength) && Number.isSafeInteger(offset) && offset >= 0
    && (opts.rawReadLength === undefined || offset + readLength <= rawLength)
    && readStart > 0 && readEnd >= readStart && readEnd <= searchedReadLength
    && referenceStart > 0 && referenceSpan > 0
    && (circular && (traversalEnd > referenceLength || traversalEnd < traversalStart)
      ? searchedReferenceLength === referenceLength && referenceSpan <= referenceLength
      : referenceEnd >= referenceStart && referenceEnd <= searchedReferenceLength)
    && result.alignedA.length === result.alignedB.length
    && result.alignedA.replace(/-/g, "").length === readEnd - readStart + 1
    && result.alignedB.replace(/-/g, "").length === referenceSpan;
  const confidence = coordinatesValid
    ? classifySangerAlignmentConfidence({ ...evidence, placement,
      readCoverage: eligible > 0 ? evidence.alignedReadBases / eligible : 0,
      templateStart: referenceStart, templateEnd })
    : "unaligned";
  const searchTruncated = opts.searchTruncated === true
    || searchedReadLength < readLength || searchedReferenceLength < referenceLength;
  const quality = opts.quality ?? [];
  const selectedQuality = opts.rawReadLength !== undefined && quality.length === rawLength
    ? quality.slice(offset, offset + readLength) : quality;
  const measuredBases = sangerEvidenceBases(result.alignedA, selectedQuality, readStart,
    opts.measuredTrace === true, opts.readReversed);
  const measuredColumns = sangerReviewedColumns(measuredBases, result.alignedB, traversalStart, referenceLength);
  const coverage = new Array<number>(referenceLength).fill(0);
  if (confidence === "accepted") {
    for (const position of [...measuredColumns.matched, ...measuredColumns.findings
      .filter((f) => f.kind === "substitution").map((f) => f.position)]) coverage[position - 1] = 1;
  }
  const informativeBases = coverage.filter(Boolean).length;
  const all = sangerReviewedColumns(result.alignedA, result.alignedB, traversalStart, referenceLength);
  // One read cannot supply independent support for a read-error dismissal.
  const decisions = opts.differenceDecisions?.filter((d) => d.decision !== "read-error");
  const allResolved = resolveSangerDifferences(all.keys, decisions);
  if (confidence === "accepted" && allResolved.accepted) {
    const accepted = new Set(allResolved.decisions.filter(d => d.decision === "accepted").map(d => d.key));
    for (const { kind, key, column, position } of measuredColumns.findings) {
      if (kind === "deletion" && key && accepted.has(key) && sangerHasMeasuredDeletion(measuredBases, column)) {
        coverage[position - 1] = 1;
      }
    }
  }
  const coveredPositions = coverage.filter(Boolean).length;
  const referenceCoverage = referenceLength > 0 ? coveredPositions / referenceLength : 0;
  const evidenceSummary = coveredPositions === referenceSpan ? undefined
    : sangerCoverageSummary(sangerCoverageSpans(coverage), referenceLength);
  const reviewedScope: SangerReviewedScope = {
    ...(circular ? { referenceTopology: "circular" as const } : {}),
    referenceStart, referenceEnd, referenceLength, readStart, readEnd, readLength,
    readOffset: opts.readOffset ?? 0,
    searchedReadLength, searchedReferenceLength,
    informativeAlignedBases: informativeBases,
    readCoverage: evidence.readCoverage,
    ...(opts.rawReadLength !== undefined ? { rawReadLength: rawLength } : {}),
    ...(placement ? { placementStatus: placement.status, placementAmbiguous: placement.status === "ambiguous" } : {}),
    referenceCoverage, evidenceSummary, confidence, searchTruncated,
  };
  // A local match can support its reviewed span. Only complete informative
  // reference coverage can support the note's whole-reference status.
  const span = opts.reviewedSpan ? parseSangerReviewedSpan(
    `${opts.reviewedSpan.start}..${opts.reviewedSpan.end}`, referenceLength, opts.referenceTopology,
  ) : null;
  const reviewed = sangerReviewedColumns(result.alignedA, result.alignedB, traversalStart, referenceLength, span);
  // Decision keys identify allele events, while these report fields retain
  // per-base mutation semantics. They also preserve a
  // deletion opposite an ambiguous reference symbol, whose key is not a valid
  // scientist-decision identity.
  const insertions = countAlignmentMutations(result).insertions;
  const deletions = all.findings.filter((finding) => finding.kind === "deletion").length;
  const counts = { mismatches: all.findings.filter((finding) => finding.kind === "substitution").length,
    ambiguousCalls: all.ambiguous, insertions, deletions, netLengthChange: insertions - deletions };
  const resolved = resolveSangerDifferences(reviewed.keys, decisions);
  const measuredReviewed = span
    ? sangerReviewedColumns(measuredBases, result.alignedB, traversalStart, referenceLength, span)
    : measuredColumns;
  const measuredKeys = new Set(measuredReviewed.keys);
  const insertionEvidenceGaps = resolved.decisions
    .filter((decision) => decision.decision === "accepted")
    .map((decision) => parseSangerDifferenceKey(decision.key))
    .filter((difference) => difference?.kind === "insertion" && !measuredKeys.has(difference.key))
    .map((difference) => `after ${difference!.position}: accepted ${difference!.readAllele} insertion has no Q20 support`);
  const readErrorKeys = new Set(allResolved.decisions.filter((d) => d.decision === "read-error").map((d) => d.key));
  const outsideReviewedSpan = [...new Set(all.keys.filter((key) => !sangerDifferenceInSpan(key, span) && !readErrorKeys.has(key)))];
  const reviewedSpanLabel = span ? opts.reviewedSpanLabel || sangerReviewedSpanLabel(span) : undefined;
  // With a reviewed span, every base in it must lie inside the aligned read.
  const completeReference = !searchTruncated && (!opts.reviewedSpan || !!span)
    && informativeBases >= MIN_SANGER_VERIFICATION_INFORMATIVE_BASES
    && coverage.every((depth, index) => depth > 0 || !sangerPositionInSpan(index + 1, span));
  const assessedStatus = sangerVerificationVerdict({
    accepted: confidence === "accepted",
    completeReference,
    differences: resolved.unresolved,
    ambiguousCalls: reviewed.ambiguous,
    conflicts: insertionEvidenceGaps.length,
  });
  // Report a wholly low-quality trace as a quality warning. Its placement
  // stays unsupported, with no accepted calls or reference coverage.
  const qualityWarning = coordinatesValid && confidence === "weak" && opts.measuredTrace
    && placement?.reason === "insufficient-discriminating-quality"
    && selectedQuality.length > 0 && !selectedQuality.some(q => q >= 20);
  const status = opts.forceStatus === "warning" || opts.forceStatus === "unverified"
    ? opts.forceStatus : qualityWarning ? "warning" : assessedStatus;
  const alignmentIdentity = evidence.informativeAlignedBases > 0 ? evidence.pairwiseIdentity : undefined;
  const summaryParts = [
    sangerVerificationScopeSummary(reviewedScope),
    ...(placement && placement.status !== "unique" && placement.status !== "resolved-by-raw"
      ? [`Placement ${placement.status} (${placement.reason})`] : []),
    ...(informativeBases < MIN_SANGER_VERIFICATION_INFORMATIVE_BASES
      ? [`Verification needs ${MIN_SANGER_VERIFICATION_INFORMATIVE_BASES} measured Q20 aligned bases`] : []),
    ...(!opts.measuredTrace && measuredBases.includes("?") ? ["No trace: not evidence"] : []),
    alignmentIdentity === undefined ? "Informative identity unavailable"
      : `${Math.round(alignmentIdentity * 1000) / 10}% informative identity`,
    `Substitutions: ${counts.mismatches}`,
    ...(counts.ambiguousCalls > 0 ? [`N calls: ${counts.ambiguousCalls}`] : []),
    `Inserted bases: ${counts.insertions}`,
    `Deleted bases: ${counts.deletions}`,
    `Net length change: ${counts.netLengthChange > 0 ? "+" : ""}${counts.netLengthChange} bp`,
    `Protein consequence: ${proteinConsequenceLabel(proteinStatus)}`,
    ...(span ? [`Reviewed span: ${span.start}–${span.end}`] : []),
    ...(resolved.accepted > 0 ? [`Accepted differences: ${resolved.accepted}`] : []),
    ...insertionEvidenceGaps.map((gap) => `Insufficient Q20 evidence ${gap}`),
  ];
  return {
    status,
    evidenceVersion: SANGER_VERIFICATION_EVIDENCE_VERSION,
    verifiedAt: new Date().toISOString(),
    traceFile: opts.traceFile,
    traceSample: opts.traceSample,
    referenceName: opts.referenceName,
    referenceId: opts.referenceId,
    ...(alignmentIdentity === undefined ? {} : { alignmentIdentity }),
    alignedLength: result.alignmentLength,
    reviewedScope,
    ...(opts.reviewedSources ? { reviewedSources: opts.reviewedSources.map((source) => ({ ...source })) } : {}),
    mismatches: counts.mismatches,
    ambiguousCalls: counts.ambiguousCalls,
    insertions: counts.insertions,
    deletions: counts.deletions,
    netLengthChange: counts.netLengthChange,
    proteinConsequence: proteinStatus,
    summary: summaryParts.join(" | "),
    differences: [...new Set(all.keys)],
    outsideReviewedSpan,
    ...(reviewedSpanLabel ? { reviewedSpanLabel } : {}),
    acceptedDifferences: resolved.accepted,
    readErrors: allResolved.readErrors,
    unresolvedDifferences: resolved.unresolved,
    ...(allResolved.decisions.length ? { differenceDecisions: allResolved.decisions } : {}),
    ...(span ? { reviewedSpan: span, reviewedFeature: opts.reviewedFeature } : {}),
    verdict: sangerVerdictLabel(status, resolved.unresolved, resolved.accepted, {
      reviewedSpan: span, reviewedSpanLabel, outsideSpanDifferences: outsideReviewedSpan.length,
      readErrors: allResolved.readErrors, evidenceGaps: insertionEvidenceGaps,
    }),
  };
}

/**
 * Runtime-safe parser for the persisted protein consequence status.
 *
 * This deliberately returns `undefined` for old/untrusted values instead of
 * guessing a biological interpretation. Callers can then fall back to the
 * honest `not-evaluated` state.
 */
export function normalizeProteinConsequenceStatus(
  value: unknown,
): ProteinConsequenceStatus | undefined {
  return value === "not-evaluated" || value === "indeterminate" || value === "evaluated"
    ? value
    : undefined;
}

function proteinConsequenceLabel(status: ProteinConsequenceStatus): string {
  switch (status) {
    case "evaluated":
      return "evaluated";
    case "indeterminate":
      return "indeterminate";
    case "not-evaluated":
      return "not evaluated";
  }
}

export function verificationLabel(
  record: MolBioVerificationRecord | null | undefined,
): string {
  if (!record) return "unverified";
  return record.needsReview ? "Review again" : record.status;
}

export function verificationIdentityPercent(
  record: MolBioVerificationRecord | null | undefined,
): number | null {
  if (record?.alignmentIdentity == null || record.alignedLength === 0) return null;
  return Math.round(record.alignmentIdentity * 1000) / 10;
}
