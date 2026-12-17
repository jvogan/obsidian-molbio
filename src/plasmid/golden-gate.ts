import { assertNoMultipartTransform } from "./multipart-guard";
import { fencedCodeRanges, maskFencedCode } from "../../addons/gbrain/src/genbank-archive-privacy.mjs";
import { canonicalJson, sha256HexFromString } from "../molbio-audit-ledger";
/**
 * golden-gate.ts — Pure Golden Gate / GoldenBraid design substrate.
 *
 * This module owns in-app planning data only: Type IIS overhang validation,
 * fragment and primer design, domestication diagnostics, SplitSet planning,
 * predicted constructs, and graph-ready metadata.
 */

import { clipCdsReadingFrame, gcContent, reverseComplement } from "./bio";
import { DEFAULT_SDM_GENETIC_CODE_ID, getGeneticCode, isStartCodon, translateCodon } from "./genetic-code";
import { readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { genBankPartialEnds, sanitizeRetainedGenBankTranslations, unsupportedGenBankCdsQualifier } from "./genbank-qualifiers";
import { simulateDigestFromRestrictionSites, type DigestFragment } from "./digest";
import { dnaIupacBaseMask, dnaIupacCodeMask } from "./iupac-match";
import { crossDimerThermodynamics, PRIMER_STRUCTURE_TM_LIMIT, scorePrimer, tmNearestNeighbor, type PrimerQuality } from "./primer";
import type { LibraryPrimer } from "./primer-library";
import { findRestrictionSites, resolveTypeIIsCutOffsets, TYPE_IIS_ENZYMES, type Enzyme } from "./restrict";
import type { Feature, Plasmid, Topology } from "./types";
import { repairDuplicateFeatureIds } from "./identity";
import { bindFragmentFeatureSequences, coalesceFragmentFeatures, readFragmentFeatureEvidence } from "./fragment-features";
import {
  findTypeIIsCuts,
  primerTailForTypeIIs,
  requireTypeIIsEnzyme,
  type TypeIIsCutGeometry,
  type TypeIIsInput,
} from "./type-iis";

export type GoldenGatePartLevel = "level0" | "level1" | "level2" | "alpha" | "omega" | "split" | "custom";

export type GoldenGatePartRole =
  | "promoter"
  | "promoter_only"
  | "promoter_5utr"
  | "5utr"
  | "cds"
  | "3utr"
  | "3utr_terminator"
  | "terminator"
  | "terminator_only"
  | "backbone"
  | "insert"
  | "custom";

/**
 * Fusion-site ownership contract used by every Golden Gate predictor.
 *
 * User-supplied `sequence` values are the biological core of each part and do
 * not own the sticky-end bases. Each validated upstream 3' fusion site is
 * therefore inserted exactly once between adjacent cores in the predicted
 * product. This matches the engine's primer contract: primer tails encode the
 * complete Type IIS overhang while recognition sites and spacers are removed
 * by digestion.
 */
export const GOLDEN_GATE_FUSION_SITE_OWNERSHIP = "junction" as const;
export type GoldenGateFusionSiteOwnership = "junction" | "embedded";
export type GoldenGatePredictedFusionSiteOwnership = GoldenGateFusionSiteOwnership | "mixed";

export interface GoldenGateFusionSiteContract {
  ownership: GoldenGateFusionSiteOwnership;
  fusionSite: string;
  overlapLength: number;
  overlappingCorePrefix: string;
  insertedSequence: string;
}

/**
 * Evidence that a user explicitly applied a known fusion-site/core overlap.
 *
 * The source sequence remains intact. Primer generation omits the declared
 * prefix from the annealing region because those bases are supplied by the
 * fusion-site tail. Hashing the complete source core makes later range or
 * sequence edits invalidate the repair instead of silently reusing it.
 */
export interface GoldenGateFusionSiteRepairProvenance {
  kind: "trim-core-prefix";
  fusionSite: string;
  corePrefix: string;
  trimCorePrefixBases: number;
  sourceSequenceHash: string;
}

/**
 * Sequence-bound evidence that a backbone core is an already-prepared Type IIS
 * digest fragment, rather than an intact vector or an arbitrary linear paste.
 *
 * `embedded` ownership alone is not sufficient evidence: without the hash and
 * both observed sticky ends, a caller can accidentally prepend the incoming
 * fusion site to a fragment that already owns it. The circular destination
 * validator creates this record only after proving the retained digest arc.
 * API callers may submit the same explicit contract for a previously prepared
 * linear fragment; any sequence, enzyme, or overhang drift invalidates it.
 */
export interface GoldenGatePreparedDigestProvenance {
  kind: "type-iis-retained-fragment";
  enzyme: string;
  fivePrimeOverhang: string;
  threePrimeOverhang: string;
  sourceSequenceHash: string;
}

export interface GoldenGateFusionSiteValidationIssue {
  partId: string;
  partName: string;
  code:
    | "empty-sequence"
    | "repair-required"
    | "repair-stale"
    | "repair-mismatch"
    | "backbone-digest-required"
    | "backbone-digest-stale"
    | "backbone-digest-mismatch";
  message: string;
}

export interface GoldenGatePartInput {
  multipart?: Plasmid["multipart"];
  id?: string;
  name: string;
  sequence: string;
  fivePrimeOverhang: string;
  threePrimeOverhang: string;
  /**
   * Declares whether this part's sequence already contains its incoming
   * fusion-site bases. SplitSet fragments use `embedded`: each internal
   * breakpoint is owned by the downstream fragment's 5' sequence.
   */
  fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
  /**
   * Number of bases at the start of this part that are also the suffix of its
   * incoming fusion site. `embedded` without this field means the complete
   * fusion site is present. Partial overlaps must always be stated explicitly.
   * The planner validates both sequences before using the value.
   */
  fusionSiteOverlapLength?: number;
  /** Explicit user-applied overlap repair; required by roles that declare one. */
  fusionSiteRepair?: GoldenGateFusionSiteRepairProvenance;
  /** Required for a `role: backbone` core that already owns digest sticky ends. */
  preparedDigest?: GoldenGatePreparedDigestProvenance;
  role?: string;
  level?: string;
  features?: Feature[];
  /** Full source coding context, before range clipping; used only for mutation review. */
  domesticationContext?: { plasmid: Plasmid; range?: { start?: number; end?: number; strand?: 1 | -1 } };
}

export interface GoldenBraidLevel {
  id: GoldenGatePartLevel;
  enzyme: string;
  productKind: "part" | "transcription-unit" | "multigene";
  nextLevel: GoldenGatePartLevel;
}

export const GOLDEN_BRAID_LEVELS: readonly GoldenBraidLevel[] = [
  { id: "level0", enzyme: "BsaI", productKind: "part", nextLevel: "alpha" },
  { id: "alpha", enzyme: "BsaI", productKind: "transcription-unit", nextLevel: "omega" },
  { id: "omega", enzyme: "BsmBI", productKind: "multigene", nextLevel: "alpha" },
];

export interface GoldenBraidRoleTemplate {
  fivePrime: string;
  threePrime: string;
  /** Canonical source-core prefix already represented by the incoming fusion site. */
  incomingCoreOverlap?: string;
}

export const GOLDEN_BRAID_ROLE_OVERHANGS: Record<string, GoldenBraidRoleTemplate> = {
  // Expanded MoClo / GoldenBraid grammar. Composite roles retain the calm
  // four-part transcription-unit preset while standalone UTR roles form a
  // complete, internally compatible six-part chain.
  // `promoter` / `terminator` retain the established composite shorthand for
  // operation callers; `_only` roles expose the expanded standalone slots.
  promoter: { fivePrime: "GGAG", threePrime: "AATG" },
  promoter_only: { fivePrime: "GGAG", threePrime: "TACT" },
  promoter_5utr: { fivePrime: "GGAG", threePrime: "AATG" },
  "5utr": { fivePrime: "TACT", threePrime: "AATG" },
  cds: { fivePrime: "AATG", threePrime: "GCTT", incomingCoreOverlap: "ATG" },
  "3utr": { fivePrime: "GCTT", threePrime: "GGTA" },
  "3utr_terminator": { fivePrime: "GCTT", threePrime: "CGCT" },
  terminator: { fivePrime: "GCTT", threePrime: "CGCT" },
  terminator_only: { fivePrime: "GGTA", threePrime: "CGCT" },
  backbone: { fivePrime: "CGCT", threePrime: "GGAG" },
};

export interface OverhangScore {
  sequence: string;
  length: number;
  valid: boolean;
  score: number;
  gcPercent?: number;
  reverseComplement: string;
  palindrome: boolean;
  errors: string[];
  warnings: string[];
}

export interface GoldenGateJunctionValidation {
  index: number;
  upstreamPartId: string;
  downstreamPartId: string;
  upstreamOverhang: string;
  downstreamOverhang: string;
  ok: boolean;
  reason?: string;
}

export interface ReverseComplementConflict {
  overhang: string;
  reverseComplement: string;
  firstJunction: number;
  secondJunction: number;
}

export interface GoldenGateOverhangValidation {
  ok: boolean;
  score: number;
  message: string;
  fragmentErrors: { partId: string; field: "fivePrimeOverhang" | "threePrimeOverhang"; error: string }[];
  junctions: GoldenGateJunctionValidation[];
  duplicates: string[];
  palindromes: string[];
  reverseComplementConflicts: ReverseComplementConflict[];
  overhangScores: Record<string, OverhangScore>;
  warnings: string[];
}

export interface GoldenGatePrimer {
  name: string;
  sequence: string;
  tail: string;
  anneal: string;
  declaredOverhang: string;
  primerEncodedOverhang: string;
  direction: "forward" | "reverse";
  quality: PrimerQuality;
  /** True when copy/export is safe because the oligo is resolved A/C/G/T and its annealing Tm is calculable. */
  copyAllowed: boolean;
  /** @deprecated Compatibility alias for `copyAllowed`; this is not a vendor-orderability claim. */
  orderable: boolean;
  /** Reasons copy/export is blocked pending sequence resolution. */
  blockingReasons: string[];
}

export interface GoldenGatePrimerPair {
  partId: string;
  partName: string;
  enzyme: string;
  forward: GoldenGatePrimer;
  reverse: GoldenGatePrimer;
  /** Pair-level duplex risk for the complete ordered oligos. */
  crossDimerDG: number;
  crossDimerTm?: number;
  structureWithinLimits?: boolean;
  /** Conservative pair score after cross-dimer penalty. */
  score: number;
  warnings: string[];
  /** Pair-level resolved-sequence gate; this is not a vendor-orderability claim. */
  copyAllowed: boolean;
  /** @deprecated Compatibility alias for `copyAllowed`. */
  orderable: boolean;
}

/** Ask for an explicit linear arc before treating a circular source as a part. */
export function goldenGateCircularOpeningRangePrompt(
  name: string,
  start: number,
  end: number,
  sourceLength: number,
): string | null {
  if (!Number.isSafeInteger(sourceLength) || sourceLength < 1) return null;
  if (start <= 0 || end <= 0) {
    return `“${name}” is circular. Enter Start and End to choose where to open it; the selected range becomes the linear fragment.`;
  }
  if (start === 1 && end === sourceLength) {
    return `1..${sourceLength.toLocaleString()} is all of circular “${name}”, so no part is cut out. Enter a shorter Start and End; the selected range becomes the linear fragment.`;
  }
  return null;
}

export type GoldenGateDomesticationReviewStatus = "reviewed" | "unreviewed";

/**
 * Structured, per-part evidence for a mutation applied during Golden Gate
 * setup. The hash fingerprints the exact pre-mutation core presented to the
 * proposal engine; it is deliberately retained even when the source is a
 * custom paste so later review can detect sequence drift.
 */
export interface GoldenGateDomesticationMutationProvenance {
  id: string;
  sourcePath?: string;
  sourceNoteName?: string;
  sourceSequenceHash: string;
  enzyme: string;
  siteId: string;
  recognition: string;
  sitePosition: number;
  mutationPosition: number;
  from: string;
  to: string;
  score: number;
  reviewStatus: GoldenGateDomesticationReviewStatus;
}

export interface GoldenGateDomesticationIntegrityIssue {
  mutationId: string;
  code: "invalid-position" | "invalid-base" | "current-base-drift" | "source-hash-drift";
  message: string;
}

export interface GoldenGateDomesticationIntegrity {
  ok: boolean;
  issues: GoldenGateDomesticationIntegrityIssue[];
  /** Source core reconstructed by reversing the ordered mutation records. */
  reconstructedSourceSequence: string;
}

export interface GoldenGateDesignedFragment extends GoldenGatePartInput {
  id: string;
  start?: number;
  end?: number;
  primers?: GoldenGatePrimerPair;
}

export interface GoldenGatePredictedConstruct {
  plasmid: Plasmid;
  sequence: string;
  fusionSiteOwnership: GoldenGatePredictedFusionSiteOwnership;
  partSpans: {
    index: number;
    partId: string;
    name: string;
    start: number;
    end: number;
    length: number;
  }[];
  junctions: {
    index: number;
    upstreamPartId: string;
    downstreamPartId: string;
    overhang: string;
    start: number;
    end: number;
    position: number;
    /** Bases contributed by the downstream core to this fusion site. */
    downstreamOverlapLength: number;
    /** Fusion-site prefix inserted between the two intact biological cores. */
    insertedSequence: string;
  }[];
}

export interface GoldenGateSourceRange {
  start: number;
  end: number;
  length: number;
  wrapsOrigin: boolean;
  /** Strand orientation used for the returned 5'→3' sequence. */
  strand: 1 | -1;
  sequence: string;
}

export type GoldenGateBackboneRetentionCode =
  | "ready"
  | "range-required"
  | "ambiguous-sequence"
  | "cut-count"
  | "cut-orientation"
  | "digest-geometry"
  | "retained-arc-sites"
  | "overhang-mismatch"
  | "range-mismatch";

export interface GoldenGateBackboneRetentionValidation {
  ok: boolean;
  code: GoldenGateBackboneRetentionCode;
  message: string;
  cutCount: number;
  retainedArc?: GoldenGateSourceRange;
  dropoutArc?: GoldenGateSourceRange;
  observedFivePrimeOverhang?: string;
  observedThreePrimeOverhang?: string;
  /**
   * Incoming fusion-site ownership proven by the physical digest fragment.
   * A retained Type IIS arc starts at the top-strand 5' sticky-end sequence,
   * so callers must pass this contract into product prediction instead of
   * inserting the same junction bases a second time.
   */
  retainedFusionSiteContract?: GoldenGateFusionSiteContract;
  /** Sequence-bound proof suitable for the modal and API part contract. */
  retainedPreparedDigest?: GoldenGatePreparedDigestProvenance;
  indeterminateSites: GoldenGateIndeterminateTypeIIsSite[];
}

export interface GoldenGateGraphNode {
  id: string;
  kind: "enzyme" | "part" | "junction" | "primer" | "construct" | "domestication";
  label: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface GoldenGateGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "uses" | "amplifies" | "joins" | "contributes" | "flags";
  label?: string;
}

export interface GoldenGateGraph {
  nodes: GoldenGateGraphNode[];
  edges: GoldenGateGraphEdge[];
}

export interface DomesticationSite {
  id: string;
  enzyme: string;
  recognition: string;
  position: number;
  strand: 1 | -1;
  overhangSequence: string;
  topCut: number;
  bottomCut: number;
  internal: boolean;
}

export interface GoldenGateIndeterminateTypeIIsSite {
  id: string;
  enzyme: string;
  recognition: string;
  /** 1-based start on the supplied top-strand core. */
  position: number;
  strand: 1 | -1;
  /** The unresolved source window that could become the recognition site. */
  sourceWindow: string;
  /** 1-based source positions carrying non-ACGT IUPAC symbols in the window. */
  ambiguousPositions: number[];
  /** Filled when the site was detected inside one named assembly part. */
  partId?: string;
}

export interface GoldenGateSequenceSafety {
  sequence: string;
  invalidCharacters: string[];
  ambiguousBaseCount: number;
  ambiguityCodes: string[];
  ambiguousPositions: number[];
  indeterminateSites: GoldenGateIndeterminateTypeIIsSite[];
}

export interface DomesticationProposal {
  siteId: string;
  enzyme: string;
  position: number;
  from: string;
  to: string;
  mutatedRecognitionWindow: string;
  mutatedSequence: string;
  remainingSites: number;
  score: number;
  note: string;
  /** True only when every overlapping annotated CDS has a proven synonymous change. */
  silent?: boolean;
  codingEffect?: string;
}

interface GoldenGateProductRecutContext {
  /**
   * This recognition site does not exist wholly inside any source core. It is
   * created only after the predicted product joins core and fusion-site bases.
   */
  cause: "junction-created";
  junctionIndexes: number[];
  junctionOverhangs: string[];
  partIds: string[];
}

/**
 * A definite or IUPAC-dependent Type IIS site created across a predicted
 * product boundary. `certainty` is optional on the definite branch so older
 * serialized plans remain compatible; newly generated plans always set it.
 */
export type GoldenGateProductRecutSite = GoldenGateProductRecutContext & (
  | (DomesticationSite & { certainty?: "definite" })
  | (GoldenGateIndeterminateTypeIIsSite & { certainty: "possible" })
);

export const MAX_EAGER_DOMESTICATION_PROPOSAL_BASE_SCANS = 2_000_000;

export interface DomesticationProposalGeneration {
  status: "complete" | "skipped-work-limit";
  estimatedBaseScans: number;
  baseScanLimit: number;
}

export interface DomesticationPlan {
  required: boolean;
  /** Internal sites that already exist inside a source core. */
  sites: DomesticationSite[];
  /**
   * Recognition sites that may exist for at least one resolution of an IUPAC
   * source base. These are blockers, not mutation candidates: the source must
   * be resolved before a digest can be predicted safely.
   */
  indeterminateSites?: GoldenGateIndeterminateTypeIIsSite[];
  /** Total unresolved but valid IUPAC bases observed across source cores. */
  ambiguousBaseCount?: number;
  /** Distinct unresolved IUPAC symbols observed across source cores. */
  ambiguityCodes?: string[];
  /** Symbols outside the accepted DNA/IUPAC alphabet. */
  invalidCharacters?: string[];
  /**
   * Product-level sites created across a fusion junction. These block
   * readiness but intentionally receive no automatic core-mutation proposal:
   * the fusion design or adjacent biological boundary must be reviewed.
   */
  productRecutSites?: GoldenGateProductRecutSite[];
  proposals: DomesticationProposal[];
  /**
   * Present on plans produced by the engine. Optional so older serialized
   * plans and lightweight callers that construct an empty plan remain valid.
   */
  proposalGeneration?: DomesticationProposalGeneration;
}

export interface GoldenGateAssemblyPlan {
  ok: boolean;
  enzyme: string;
  level: string;
  parts: GoldenGateDesignedFragment[];
  validation: GoldenGateOverhangValidation;
  domestication: DomesticationPlan;
  fusionSiteIssues: GoldenGateFusionSiteValidationIssue[];
  primers: GoldenGatePrimerPair[];
  predictedConstruct: GoldenGatePredictedConstruct;
  graph: GoldenGateGraph;
  warnings: string[];
}

export interface GoldenGateAssemblyOptions {
  enzyme?: TypeIIsInput;
  level?: string;
  topology?: Topology;
  circular?: boolean;
  overhangLength?: number;
  constructName?: string;
  primerAnnealLength?: number;
  /** Target nearest-neighbor annealing temperature for generated primers. Default 60 °C. */
  primerTargetTm?: number;
  primerSpacer?: string;
  detectDomestication?: boolean;
  fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
  previewCache?: GoldenGatePreviewCache;
}

/** Modal-scoped work shared by repeated previews. String Map keys hash the
 * complete sequence and compare its full contents, so a changed base cannot
 * reuse an old digest, safety scan, or primer pair. */
export class GoldenGatePreviewCache {
  private readonly entries = new Map<string, Map<string, unknown>>();
  private retainedBases = 0;
  hitCount = 0;

  clear(): void {
    this.entries.clear();
    this.retainedBases = 0;
    this.hitCount = 0;
  }

  getOrCompute<T>(sequence: string, operation: string, compute: () => T): T {
    let entry = this.entries.get(sequence);
    if (entry?.has(operation)) {
      this.hitCount++;
      this.entries.delete(sequence);
      this.entries.set(sequence, entry);
      return entry.get(operation) as T;
    }
    const value = compute();
    if (sequence.length > 4_000_000) return value;
    if (!entry) {
      entry = new Map();
      this.entries.set(sequence, entry);
      this.retainedBases += sequence.length;
    }
    entry.set(operation, value);
    while (this.entries.size > 1_024 || this.retainedBases > 4_000_000) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.retainedBases -= oldest.length;
    }
    return value;
  }
}

export interface GoldenGateOperationPart {
  multipart?: Plasmid["multipart"];
  id?: string;
  partId?: string;
  name?: string;
  sequence?: string;
  coreSequence?: string;
  sourcePath?: string;
  sourceNoteName?: string;
  sourceRevision?: string;
  sourceRange?: { start?: number; end?: number; strand?: 1 | -1 };
  fivePrime?: string;
  threePrime?: string;
  fivePrimeOverhang?: string;
  threePrimeOverhang?: string;
  fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
  fusionSiteOverlapLength?: number;
  fusionSiteRepair?: GoldenGateFusionSiteRepairProvenance;
  preparedDigest?: GoldenGatePreparedDigestProvenance;
  role?: string;
  level?: string;
  features?: Feature[];
  /** Full source coding context, before range clipping; used only for mutation review. */
  domesticationContext?: { plasmid: Plasmid; range?: { start?: number; end?: number; strand?: 1 | -1 } };
  domesticationMutations?: GoldenGateDomesticationMutationProvenance[];
}

export interface GoldenGatePreviewFragment extends GoldenGateOperationPart {
  sequence: string;
}

export interface GoldenGateAssemblyInput {
  parts?: GoldenGateOperationPart[];
  fragments?: GoldenGatePreviewFragment[];
  enzyme?: string;
  overhangLength?: number;
  level?: string;
  circular?: boolean;
  constructName?: string;
  primerAnnealLength?: number;
  primerTargetTm?: number;
  fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
  previewCache?: GoldenGatePreviewCache;
}

export interface GoldenGateDesignInput {
  parts: GoldenGateOperationPart[];
  enzyme?: string;
  mode?: "default" | "golden-braid";
  level?: string;
  circular?: boolean;
  preserveExisting?: boolean;
  includeAssemblyFragments?: boolean;
}

export interface GoldenGateDomesticateInput {
  enzyme?: string;
  enzymes?: string[];
  sequence?: string;
  features?: Feature[];
  sequences?: { name?: string; sequence: string; features?: Feature[] }[];
}

export interface GoldenGateSplitSetInput extends GoldenGateDesignInput {
  sequence?: string;
  fragmentCount?: number;
  maxFragments?: number;
}

export interface GoldenGateCatalogResult {
  enzymes: { name: string; recognition: string; overhangLength: number; cutOffset: number; topCutOffset: number; bottomCutOffset: number }[];
  levels: readonly GoldenBraidLevel[];
  goldenBraidRoles: Record<string, GoldenBraidRoleTemplate>;
  defaultOverhangs: string[];
}

export interface GoldenGateValidationResult {
  ok: boolean;
  partCount: number;
  enzyme: string;
  overhangLength: number;
  issues: string[];
  warnings: string[];
  validation: GoldenGateOverhangValidation;
  internalSites: DomesticationSite[];
  /** Possible Type IIS sites hidden behind unresolved source bases. */
  indeterminateSites: GoldenGateIndeterminateTypeIIsSite[];
  fusionSiteIssues: GoldenGateFusionSiteValidationIssue[];
  /** Recognition sites introduced only by assembling cores and fusion bases. */
  productRecutSites: GoldenGateProductRecutSite[];
}

export interface SplitSetOptions {
  enzyme?: TypeIIsInput;
  fragmentCount: number;
  maxFragments?: number;
  minFragmentLength?: number;
  searchWindow?: number;
  overhangLength?: number;
  leftOverhang?: string;
  rightOverhang?: string;
  reservedOverhangs?: readonly string[];
  namePrefix?: string;
  level?: string;
}

export interface SplitSetBreakpoint {
  index: number;
  position: number;
  overhang: string;
  score: number;
  distanceFromIdeal: number;
}

export interface SplitSetPlan {
  ok: boolean;
  error?: string;
  sequenceLength: number;
  fragmentCount: number;
  breakpoints: SplitSetBreakpoint[];
  fragments: GoldenGateDesignedFragment[];
  /** SplitSet breakpoint bases live at the start of downstream fragments. */
  fusionSiteOwnership: "embedded";
  validation?: GoldenGateOverhangValidation;
  graph?: GoldenGateGraph;
  score: number;
  warnings: string[];
}

export type GoldenGatePlannerMode = "golden-gate" | "golden-braid" | "splitset";
export type GoldenGatePlannerReadinessStatus = "ready" | "warning" | "needs-domestication" | "blocked";
export type GoldenGatePlannerChecklistStatus = "done" | "warning" | "blocked" | "todo";

export type GoldenGatePlannerIssueKind =
  | "part"
  | "overhang"
  | "junction"
  | "duplicate"
  | "reverse-complement"
  | "domestication"
  | "indeterminate-site"
  | "product-recut"
  | "splitset"
  | "warning";

export interface GoldenGatePlannerIssue {
  kind: GoldenGatePlannerIssueKind;
  message: string;
  partId?: string;
  index?: number;
}

export type GoldenGatePlannerNextActionKind =
  | "add-parts"
  | "fix-overhangs"
  | "domesticate"
  | "resolve-ambiguity"
  | "review-warnings"
  | "adjust-splitset"
  | "review-graph"
  | "ready";

export interface GoldenGatePlannerNextAction {
  id: string;
  kind: GoldenGatePlannerNextActionKind;
  label: string;
  message: string;
  status: GoldenGatePlannerChecklistStatus;
  targetId?: string;
  partId?: string;
  compactId?: string;
}

export interface GoldenGatePlannerReadinessSection {
  ok: boolean;
  status: GoldenGatePlannerReadinessStatus;
  score: number;
  message: string;
  issueCount: number;
  warningCount: number;
  omittedIssueCount: number;
  issues: GoldenGatePlannerIssue[];
  nextAction?: GoldenGatePlannerNextAction;
}

export interface GoldenGatePlannerLevelItem {
  level: string;
  count: number;
  totalBp: number;
  roles: Record<string, number>;
  partIds: string[];
  partCompactIds?: string[];
  enzyme?: string;
  productKind?: GoldenBraidLevel["productKind"];
  nextLevel?: GoldenGatePartLevel;
}

export interface GoldenGatePlannerLevelSection {
  items: GoldenGatePlannerLevelItem[];
  goldenBraidPath: GoldenBraidLevel[];
}

export interface GoldenGatePlannerRoleItem {
  role: string;
  count: number;
  totalBp: number;
  levels: string[];
  partIds: string[];
  partCompactIds?: string[];
  expectedOverhangs?: { fivePrime: string; threePrime: string };
  matchingTemplateCount: number;
  mismatchCount: number;
}

export interface GoldenGatePlannerRoleSection {
  items: GoldenGatePlannerRoleItem[];
  unassignedCount: number;
}

export interface GoldenGatePlannerGraphSummary {
  nodeCount: number;
  edgeCount: number;
  nodeKinds: Record<GoldenGateGraphNode["kind"], number>;
  edgeKinds: Record<GoldenGateGraphEdge["kind"], number>;
}

export interface GoldenGatePlannerNavigationItem {
  id: string;
  compactId?: string;
  kind: "construct" | "part" | "junction" | "domestication" | "breakpoint";
  label: string;
  status: GoldenGatePlannerChecklistStatus;
  index?: number;
  targetId?: string;
  partId?: string;
  overhang?: string;
}

export interface GoldenGatePlannerNavigationSection {
  graph: GoldenGatePlannerGraphSummary;
  items: GoldenGatePlannerNavigationItem[];
}

export interface GoldenGatePlannerChecklistItem {
  id: string;
  label: string;
  status: GoldenGatePlannerChecklistStatus;
  message: string;
  count?: number;
  nextAction?: GoldenGatePlannerNextAction;
}

export interface GoldenGatePlannerCurationSection {
  checklist: GoldenGatePlannerChecklistItem[];
  doneCount: number;
  warningCount: number;
  blockedCount: number;
  todoCount: number;
  primaryNextAction?: GoldenGatePlannerNextAction;
  nextActions?: GoldenGatePlannerNextAction[];
}

export interface GoldenGatePlannerDomesticationSection {
  required: boolean;
  siteCount: number;
  coreSiteCount: number;
  indeterminateSiteCount: number;
  productRecutSiteCount: number;
  proposalCount: number;
  proposalGeneration?: DomesticationProposalGeneration;
  byEnzyme: Record<string, number>;
  affectedPartIds: string[];
  warnings: string[];
}

export interface GoldenGatePlannerSplitSetBreakpointSummary {
  compactId?: string;
  index: number;
  position: number;
  overhang: string;
  score: number;
  distanceFromIdeal: number;
}

export interface GoldenGatePlannerSplitSetSection {
  active: boolean;
  ok: boolean;
  fragmentCount: number;
  sequenceLength: number;
  breakpointCount: number;
  score?: number;
  error?: string;
  warnings: string[];
  breakpoints: GoldenGatePlannerSplitSetBreakpointSummary[];
}

export interface GoldenGatePlannerPartSummary {
  id: string;
  compactId?: string;
  name: string;
  index: number;
  role: string;
  level: string;
  length: number;
  fivePrimeOverhang: string;
  threePrimeOverhang: string;
  featureCount: number;
  hasSequence: boolean;
  internalSiteCount: number;
  start?: number;
  end?: number;
}

export interface GoldenGatePlannerPartRelationship {
  compactId?: string;
  index: number;
  upstreamPartId: string;
  downstreamPartId: string;
  upstreamCompactId?: string;
  downstreamCompactId?: string;
  overhang: string;
  ok: boolean;
  reason?: string;
}

export interface GoldenGatePlannerGraphRelationship {
  id: string;
  compactId: string;
  kind: GoldenGateGraphEdge["kind"];
  sourceId: string;
  targetId: string;
  sourceCompactId?: string;
  targetCompactId?: string;
  sourceKind?: GoldenGateGraphNode["kind"];
  targetKind?: GoldenGateGraphNode["kind"];
  sourceLabel?: string;
  targetLabel?: string;
  label?: string;
}

export interface GoldenGatePlannerRelationshipSection {
  parts: GoldenGatePlannerPartSummary[];
  junctions: GoldenGatePlannerPartRelationship[];
  graphEdges?: GoldenGatePlannerGraphRelationship[];
  loopClosed: boolean;
}

export interface GoldenGatePlannerCompactIdItem {
  id: string;
  compactId: string;
  kind: GoldenGateGraphNode["kind"] | "edge" | "breakpoint";
  graphId?: string;
}

export interface GoldenGatePlannerCompactIdSection {
  items: GoldenGatePlannerCompactIdItem[];
}

export interface GoldenGatePlannerOverview {
  ok: boolean;
  mode: GoldenGatePlannerMode;
  enzyme?: string;
  level?: string;
  topology?: Topology;
  partCount: number;
  sequenceLength: number;
  readiness: GoldenGatePlannerReadinessSection;
  levels: GoldenGatePlannerLevelSection;
  roles: GoldenGatePlannerRoleSection;
  navigation: GoldenGatePlannerNavigationSection;
  curation: GoldenGatePlannerCurationSection;
  domestication: GoldenGatePlannerDomesticationSection;
  splitSet: GoldenGatePlannerSplitSetSection;
  relationships: GoldenGatePlannerRelationshipSection;
  compactIds?: GoldenGatePlannerCompactIdSection;
  warnings: string[];
}

export interface GoldenGatePlannerOverviewBuildOptions extends GoldenGateAssemblyOptions {
  mode?: "default" | "golden-braid";
  preserveExisting?: boolean;
  splitSet?: SplitSetPlan;
  maxIssueDetails?: number;
}

export interface GoldenGatePlannerOverviewInput {
  plan?: GoldenGateAssemblyPlan;
  splitSet?: SplitSetPlan;
  parts?: readonly GoldenGateOperationPart[];
  options?: GoldenGatePlannerOverviewBuildOptions;
}

export type GoldenGatePlannerOverviewSource =
  | GoldenGateAssemblyPlan
  | SplitSetPlan
  | GoldenGatePlannerOverviewInput
  | readonly GoldenGateOperationPart[];

function normalizeDna(seq: string): string {
  return seq.toUpperCase().replace(/\s+/g, "");
}

function integerOptionError(
  value: number | undefined,
  label: string,
  minimum: number,
): string | null {
  if (value === undefined) return null;
  if (!Number.isFinite(value)) return `${label} must be a finite number.`;
  if (!Number.isInteger(value)) return `${label} must be an integer.`;
  if (value < minimum) return `${label} must be at least ${minimum}.`;
  return null;
}

function requireIntegerOption(
  value: number | undefined,
  label: string,
  minimum: number,
): number | undefined {
  const error = integerOptionError(value, label, minimum);
  if (error) throw new RangeError(error);
  return value;
}

/**
 * Find Type IIS recognition windows that are possible, but not definite,
 * because at least one target base is an unresolved IUPAC symbol.
 *
 * This deliberately does not alter `findRestrictionSites`: callers that need
 * definite sites retain their exact-match semantics, while safety-sensitive
 * Golden Gate paths can fail closed on this separate result.
 */
function findPossibleRestrictionSitesWithAmbiguities(
  sequence: string,
  enzymeInputs: readonly TypeIIsInput[],
  topology: Topology,
  ambiguousPositions0: readonly number[],
): GoldenGateIndeterminateTypeIIsSite[] {
  const enzymes = enzymeInputs.map(requireTypeIIsEnzyme);
  const seqLen = sequence.length;
  if (ambiguousPositions0.length === 0 || seqLen === 0 || enzymes.length === 0) return [];

  const isCircular = topology === "circular";
  const indeterminateSites: GoldenGateIndeterminateTypeIIsSite[] = [];
  const evalWindow = (
    enzyme: Enzyme,
    strand: 1 | -1,
    patMasks: Uint8Array,
    width: number,
    start0: number,
  ): void => {
    let sourceWindow = "";
    const siteAmbiguities: number[] = [];
    for (let offset = 0; offset < width; offset++) {
      const position0 = isCircular
        ? (start0 + offset) % seqLen
        : start0 + offset;
      const code = sequence.charCodeAt(position0);
      const sourceMask = dnaIupacCodeMask(code);
      if (sourceMask === 0 || (sourceMask & patMasks[offset]) === 0) return;
      sourceWindow += sequence[position0];
      if ((sourceMask & (sourceMask - 1)) !== 0) siteAmbiguities.push(position0 + 1);
    }
    if (siteAmbiguities.length === 0) return;
    const position = start0 + 1;
    indeterminateSites.push({
      id: `${enzyme.name}-possible-${position}-${strand}`,
      enzyme: enzyme.name,
      recognition: enzyme.recognition,
      position,
      strand,
      sourceWindow,
      ambiguousPositions: siteAmbiguities.length <= 1 ? siteAmbiguities : [...new Set(siteAmbiguities)],
    });
  };

  for (const enzyme of enzymes) {
    const forward = enzyme.recognition.toUpperCase();
    const width = forward.length;
    if (seqLen < width) continue;
    const fwdMasks = new Uint8Array(width);
    let fwdValid = true;
    for (let i = 0; i < width; i++) {
      const m = dnaIupacCodeMask(forward.charCodeAt(i));
      if (m === 0) {
        fwdValid = false;
        break;
      }
      fwdMasks[i] = m;
    }
    if (!fwdValid) continue;

    const revMasks = new Uint8Array(width);
    let isPalindrome = true;
    for (let i = 0; i < width; i++) {
      const m = fwdMasks[width - 1 - i];
      const rc = ((m & 1) << 3) | ((m & 2) << 1) | ((m & 4) >> 1) | ((m & 8) >> 3);
      revMasks[i] = rc;
      if (rc !== fwdMasks[i]) isPalindrome = false;
    }
    const patterns: Array<{ strand: 1 | -1; masks: Uint8Array }> = isPalindrome
      ? [{ strand: 1, masks: fwdMasks }]
      : [{ strand: 1, masks: fwdMasks }, { strand: -1, masks: revMasks }];

    if (!isCircular) {
      const maxStart = seqLen - width;
      for (const pattern of patterns) {
        let nextStart = 0;
        for (let ai = 0; ai < ambiguousPositions0.length; ai++) {
          const ambPos = ambiguousPositions0[ai];
          const winFirst = Math.max(nextStart, ambPos - width + 1);
          const winLast = Math.min(maxStart, ambPos);
          for (let start0 = winFirst; start0 <= winLast; start0++) {
            evalWindow(enzyme, pattern.strand, pattern.masks, width, start0);
          }
          if (winLast + 1 > nextStart) nextStart = winLast + 1;
          if (nextStart > maxStart) break;
        }
      }
    } else if (ambiguousPositions0.length * width >= seqLen) {
      for (const pattern of patterns) {
        for (let start0 = 0; start0 < seqLen; start0++) {
          evalWindow(enzyme, pattern.strand, pattern.masks, width, start0);
        }
      }
    } else {
      const candidateStarts = new Set<number>();
      for (let ai = 0; ai < ambiguousPositions0.length; ai++) {
        const ambPos = ambiguousPositions0[ai];
        for (let off = 0; off < width; off++) {
          let s0 = ambPos - off;
          if (s0 < 0) s0 += seqLen;
          candidateStarts.add(s0);
        }
      }
      for (const pattern of patterns) {
        for (const start0 of candidateStarts) {
          evalWindow(enzyme, pattern.strand, pattern.masks, width, start0);
        }
      }
    }
  }

  indeterminateSites.sort((a, b) =>
    a.position - b.position
    || a.enzyme.localeCompare(b.enzyme)
    || b.strand - a.strand,
  );
  return indeterminateSites;
}

export function findPossibleRestrictionSites(
  sequenceInput: string,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
  options: { topology?: Topology } = {},
): GoldenGateIndeterminateTypeIIsSite[] {
  const sequence = normalizeDna(sequenceInput);
  const topology = options.topology ?? "linear";
  const ambiguousPositions0: number[] = [];
  for (let i = 0; i < sequence.length; i++) {
    const mask = dnaIupacCodeMask(sequence.charCodeAt(i));
    if (mask !== 0 && (mask & (mask - 1)) !== 0) {
      ambiguousPositions0.push(i);
    }
  }
  return findPossibleRestrictionSitesWithAmbiguities(sequence, enzymeInputs, topology, ambiguousPositions0);
}

/** Check all unresolved DNA plus possible Type IIS recognition sites. */
export function analyzeGoldenGateSequenceSafety(
  sequenceInput: string,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
  options: { topology?: Topology } = {},
): GoldenGateSequenceSafety {
  const sequence = normalizeDna(sequenceInput);
  const invalidSet = new Set<string>();
  const ambiguousPositions0: number[] = [];
  const ambiguousPositions: number[] = [];
  const ambiguityCodes = new Set<string>();
  for (let index = 0; index < sequence.length; index++) {
    const code = sequence.charCodeAt(index);
    const mask = dnaIupacCodeMask(code);
    if (mask === 0) {
      invalidSet.add(sequence[index]);
      continue;
    }
    if ((mask & (mask - 1)) === 0) continue;
    ambiguousPositions0.push(index);
    ambiguousPositions.push(index + 1);
    ambiguityCodes.add(sequence[index]);
  }
  const invalidCharacters = [...invalidSet].sort();
  return {
    sequence,
    invalidCharacters,
    ambiguousBaseCount: ambiguousPositions.length,
    ambiguityCodes: [...ambiguityCodes].sort(),
    ambiguousPositions,
    indeterminateSites: invalidCharacters.length === 0
      ? findPossibleRestrictionSitesWithAmbiguities(
          sequence,
          enzymeInputs,
          options.topology ?? "linear",
          ambiguousPositions0,
        )
      : [],
  };
}

const GOLDEN_GATE_HASH_CACHE_MAX = 64;
const goldenGateHashCache = new Map<string, string>();

/** Stable, synchronous sequence fingerprint for saved Golden Gate provenance. */
export function goldenGateSequenceHash(sequenceInput: string): string {
  const cached = goldenGateHashCache.get(sequenceInput);
  if (cached !== undefined) {
    goldenGateHashCache.delete(sequenceInput);
    goldenGateHashCache.set(sequenceInput, cached);
    return cached;
  }
  const sequence = normalizeDna(sequenceInput);
  // 64-bit FNV-1a (offset 0xcbf29ce484222325, prime 0x100000001b3 = 0x1b3 + 2^40)
  // computed in four 16-bit limbs to avoid per-character BigInt allocations.
  let h0 = 0x2325;
  let h1 = 0x8422;
  let h2 = 0x9ce4;
  let h3 = 0xcbf2;
  for (let i = 0; i < sequence.length; i++) {
    h0 ^= sequence.charCodeAt(i);
    const t0 = h0 * 0x1b3;
    const t1 = h1 * 0x1b3 + (t0 >>> 16);
    const t2 = h2 * 0x1b3 + (t1 >>> 16) + ((h0 & 0xff) << 8);
    const t3 = h3 * 0x1b3 + (t2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8);
    h0 = t0 & 0xffff;
    h1 = t1 & 0xffff;
    h2 = t2 & 0xffff;
    h3 = t3 & 0xffff;
  }
  const result = `fnv1a64:${h3.toString(16).padStart(4, "0")}${h2.toString(16).padStart(4, "0")}${h1.toString(16).padStart(4, "0")}${h0.toString(16).padStart(4, "0")}`;
  goldenGateHashCache.set(sequenceInput, result);
  if (goldenGateHashCache.size > GOLDEN_GATE_HASH_CACHE_MAX) {
    const oldest = goldenGateHashCache.keys().next().value;
    if (oldest !== undefined) goldenGateHashCache.delete(oldest);
  }
  return result;
}

/** Build the exact prepared-digest proof carried by a validated backbone. */
export function createGoldenGatePreparedDigestProvenance(
  sequenceInput: string,
  enzymeInput: TypeIIsInput,
  overhangs: { fivePrime: string; threePrime: string },
): GoldenGatePreparedDigestProvenance {
  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  return {
    kind: "type-iis-retained-fragment",
    enzyme: enzyme.name,
    fivePrimeOverhang: normalizeOverhang(overhangs.fivePrime),
    threePrimeOverhang: normalizeOverhang(overhangs.threePrime),
    sourceSequenceHash: goldenGateSequenceHash(sequenceInput),
  };
}

/**
 * Backbones are the one GoldenBraid role whose core is normally a physical
 * digest product. Require a complete embedded incoming end plus exact,
 * sequence-bound digest provenance so an intact/custom vector cannot silently
 * inherit junction ownership and duplicate its sticky-end bases.
 */
export function validateGoldenBraidPreparedBackbone(
  part: GoldenGatePartInput,
  index = 0,
  enzymeInput: TypeIIsInput = "BsaI",
): GoldenGateFusionSiteValidationIssue | null {
  if (String(part.role ?? "").trim().toLowerCase() !== "backbone") return null;
  const partIdValue = partId(part, index);
  const issue = (
    code: GoldenGateFusionSiteValidationIssue["code"],
    message: string,
  ): GoldenGateFusionSiteValidationIssue => ({
    partId: partIdValue,
    partName: part.name,
    code,
    message,
  });
  const proof = part.preparedDigest;
  if (!proof) {
    return issue(
      "backbone-digest-required",
      `${part.name}: a GoldenBraid backbone must be a prepared Type IIS digest fragment. Provide its fusion sites and the preparedDigest record that matches its sequence; do not submit an intact vector or an unverified linear sequence.`,
    );
  }

  if (
    proof.kind !== "type-iis-retained-fragment"
    || typeof proof.enzyme !== "string"
    || typeof proof.fivePrimeOverhang !== "string"
    || typeof proof.threePrimeOverhang !== "string"
    || typeof proof.sourceSequenceHash !== "string"
  ) {
    return issue(
      "backbone-digest-mismatch",
      `${part.name}: preparedDigest is malformed. Provide kind, enzyme, both sticky ends, and the exact sourceSequenceHash before assembly.`,
    );
  }

  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  const core = normalizeDna(part.sequence);
  if (proof.sourceSequenceHash !== goldenGateSequenceHash(core)) {
    return issue(
      "backbone-digest-stale",
      `${part.name}: the prepared-backbone sequence changed after digest provenance was recorded. Re-derive the retained fragment and its sticky ends.`,
    );
  }
  const fivePrime = normalizeOverhang(part.fivePrimeOverhang);
  const threePrime = normalizeOverhang(part.threePrimeOverhang);
  if (
    proof.enzyme.trim().toLowerCase() !== enzyme.name.toLowerCase()
    || normalizeOverhang(proof.fivePrimeOverhang) !== fivePrime
    || normalizeOverhang(proof.threePrimeOverhang) !== threePrime
    || part.fusionSiteOwnership !== "embedded"
    || part.fusionSiteOverlapLength !== fivePrime.length
  ) {
    return issue(
      "backbone-digest-mismatch",
      `${part.name}: prepared-digest provenance, ${enzyme.name} sticky ends, and full embedded fusion-site ownership do not agree. Reinspect the retained digest fragment before assembly.`,
    );
  }
  try {
    const contract = resolveGoldenGateFusionSiteContract(part);
    if (contract.insertedSequence.length > 0 || contract.overlapLength !== fivePrime.length) {
      throw new Error("incoming sticky end is not fully embedded");
    }
  } catch {
    return issue(
      "backbone-digest-mismatch",
      `${part.name}: the prepared backbone core does not begin with its complete incoming ${fivePrime} sticky end. Correct the retained fragment or ownership proof.`,
    );
  }
  return null;
}

function goldenBraidExpectedCoreOverlap(part: GoldenGatePartInput): string | null {
  const role = String(part.role ?? "").trim().toLowerCase();
  const template = GOLDEN_BRAID_ROLE_OVERHANGS[role];
  const overlap = template?.incomingCoreOverlap?.toUpperCase() ?? "";
  if (!overlap) return null;
  const fusionSite = normalizeOverhang(part.fivePrimeOverhang);
  if (fusionSite !== template.fivePrime || !fusionSite.endsWith(overlap)) return null;
  return overlap;
}

/** Build the provenance record used by an explicit “trim supplied prefix” UI action. */
export function createGoldenBraidFusionSiteRepair(
  part: GoldenGatePartInput,
): GoldenGateFusionSiteRepairProvenance {
  const expectedPrefix = goldenBraidExpectedCoreOverlap(part);
  const core = normalizeDna(part.sequence);
  if (!expectedPrefix) {
    throw new Error(`Part "${part.name}" does not declare a GoldenBraid role with an incoming core overlap.`);
  }
  if (!core.startsWith(expectedPrefix)) {
    throw new Error(
      `Part "${part.name}" must start ${expectedPrefix} before that prefix can be supplied by ${normalizeOverhang(part.fivePrimeOverhang)}.`,
    );
  }
  return {
    kind: "trim-core-prefix",
    fusionSite: normalizeOverhang(part.fivePrimeOverhang),
    corePrefix: expectedPrefix,
    trimCorePrefixBases: expectedPrefix.length,
    sourceSequenceHash: goldenGateSequenceHash(core),
  };
}

/**
 * Fail-closed GoldenBraid overlap check. Generic Golden Gate parts are not
 * affected; only a templated role whose intact core begins the declared
 * overlap needs an explicit, sequence-bound repair record.
 */
export function validateGoldenBraidFusionSiteRepair(
  part: GoldenGatePartInput,
  index = 0,
): GoldenGateFusionSiteValidationIssue | null {
  const expectedPrefix = goldenBraidExpectedCoreOverlap(part);
  const core = normalizeDna(part.sequence);
  const repair = part.fusionSiteRepair;
  const partIdValue = partId(part, index);
  const issue = (
    code: GoldenGateFusionSiteValidationIssue["code"],
    message: string,
  ): GoldenGateFusionSiteValidationIssue => ({
    partId: partIdValue,
    partName: part.name,
    code,
    message,
  });

  if (!expectedPrefix || !core.startsWith(expectedPrefix)) {
    return repair
      ? issue(
          "repair-mismatch",
          `${part.name}: the saved GoldenBraid prefix repair no longer matches this role, fusion site, or core start. Remove it and review the boundary again.`,
        )
      : null;
  }
  if (!repair) {
    return issue(
      "repair-required",
      `${part.name}: ${normalizeOverhang(part.fivePrimeOverhang)} already supplies the leading ${expectedPrefix}. Explicitly trim the source-core ${expectedPrefix} from primer annealing before assembly.`,
    );
  }
  const expectedHash = goldenGateSequenceHash(core);
  if (repair.sourceSequenceHash !== expectedHash) {
    return issue(
      "repair-stale",
      `${part.name}: the source sequence or range changed after its GoldenBraid prefix repair. Remove the stale repair, then review and reapply the trim only if the current core still begins ${expectedPrefix}.`,
    );
  }
  if (
    repair.kind !== "trim-core-prefix"
    || repair.fusionSite !== normalizeOverhang(part.fivePrimeOverhang)
    || repair.corePrefix !== expectedPrefix
    || repair.trimCorePrefixBases !== expectedPrefix.length
    || part.fusionSiteOwnership !== "embedded"
    || part.fusionSiteOverlapLength !== expectedPrefix.length
  ) {
    return issue(
      "repair-mismatch",
      `${part.name}: the GoldenBraid prefix repair is incomplete or inconsistent. Remove it, then review and reapply the trim before assembly if the current boundary still requires it.`,
    );
  }
  return null;
}

/**
 * Verify that ordered domestication records still describe the supplied core.
 *
 * Records fingerprint the sequence immediately before each mutation. Walking
 * them in reverse therefore proves both that the final base is the declared
 * `to` base and that reverting it recreates the exact pre-mutation core. This
 * catches arbitrary edits anywhere in the sequence, not only edits at the
 * mutated coordinate.
 */
export function validateGoldenGateDomesticationIntegrity(
  sequenceInput: string,
  mutations: readonly GoldenGateDomesticationMutationProvenance[],
): GoldenGateDomesticationIntegrity {
  let working = normalizeDna(sequenceInput);
  const issues: GoldenGateDomesticationIntegrityIssue[] = [];

  for (let index = mutations.length - 1; index >= 0; index--) {
    const mutation = mutations[index];
    const mutationId = mutation.id || `mutation-${index + 1}`;
    const position = mutation.mutationPosition;
    if (!Number.isInteger(position) || position < 1 || position > working.length) {
      issues.push({
        mutationId,
        code: "invalid-position",
        message: `${mutationId} points to core position ${position}, outside the ${working.length} bp sequence.`,
      });
      continue;
    }

    const from = normalizeDna(mutation.from);
    const to = normalizeDna(mutation.to);
    if (!/^[ACGT]$/.test(from) || !/^[ACGT]$/.test(to) || from === to) {
      issues.push({
        mutationId,
        code: "invalid-base",
        message: `${mutationId} does not contain a valid single-base substitution.`,
      });
      continue;
    }

    const position0 = position - 1;
    const actual = working[position0] ?? "";
    if (actual !== to) {
      issues.push({
        mutationId,
        code: "current-base-drift",
        message: `${mutationId} records ${from}→${to} at core position ${position}, but the current sequence contains ${actual || "no base"}.`,
      });
    }

    const reverted = `${working.slice(0, position0)}${from}${working.slice(position0 + 1)}`;
    const revertedHash = goldenGateSequenceHash(reverted);
    if (revertedHash !== mutation.sourceSequenceHash) {
      issues.push({
        mutationId,
        code: "source-hash-drift",
        message: `${mutationId} no longer reconstructs its recorded pre-mutation sequence.`,
      });
    }
    working = reverted;
  }

  return {
    ok: issues.length === 0,
    issues,
    reconstructedSourceSequence: working,
  };
}

function normalizeOverhang(seq: string): string {
  return normalizeDna(seq);
}

/**
 * Extract an inclusive 1-based source interval for a Golden Gate part.
 *
 * Circular sources may wrap the origin (`start > end`); linear sources may
 * not. Keeping this geometry in the pure engine lets the modal, operations,
 * and tests share one range contract instead of open-coding incompatible
 * slices.
 */
export function extractGoldenGateSourceRange(
  sequenceInput: string,
  startInput: number,
  endInput: number,
  topology: Topology,
  strand: 1 | -1 = 1,
): GoldenGateSourceRange {
  const sequence = normalizeDna(sequenceInput);
  const sourceLength = sequence.length;
  if (sourceLength === 0) {
    throw new Error("Cannot extract a Golden Gate source range from an empty sequence.");
  }
  if (!Number.isFinite(startInput) || !Number.isFinite(endInput)) {
    throw new Error("Golden Gate source range coordinates must be finite numbers.");
  }
  if (!Number.isInteger(startInput) || !Number.isInteger(endInput)) {
    throw new Error("Golden Gate source range coordinates must be integers.");
  }
  // Do not use `||` defaults here: zero is an invalid coordinate and NaN must
  // not be silently converted into the first/last base of the source.
  const start = startInput;
  const end = endInput;
  if (start < 1 || end < 1 || start > sourceLength || end > sourceLength) {
    throw new Error(`Golden Gate source range must stay inside 1..${sourceLength}.`);
  }
  const wrapsOrigin = start > end;
  if (wrapsOrigin && topology !== "circular") {
    throw new Error("Origin-wrapping Golden Gate source ranges require a circular plasmid.");
  }
  if (strand !== 1 && strand !== -1) {
    throw new Error("Golden Gate source-range strand must be 1 or -1.");
  }
  const topStrand = wrapsOrigin
    ? `${sequence.slice(start - 1)}${sequence.slice(0, end)}`
    : sequence.slice(start - 1, end);
  const extracted = strand === -1 ? reverseComplement(topStrand) : topStrand;
  return {
    start,
    end,
    length: extracted.length,
    wrapsOrigin,
    strand,
    sequence: extracted,
  };
}

/** Release a linear part only when two outward-facing sites define its ends. */
export function releaseGoldenGateLinearPart(
  sequenceInput: string,
  enzymeInput: TypeIIsInput,
): {
  sequence: string;
  start: number;
  end: number;
  fivePrimeOverhang: string;
  threePrimeOverhang: string;
} | null {
  const sequence = normalizeDna(sequenceInput);
  if (!sequence || /[^ACGT]/.test(sequence)) return null;
  const cuts = findTypeIIsCuts(sequence, enzymeInput, "linear");
  if (cuts.length < 2) return null;
  const left = cuts[0];
  const right = cuts[cuts.length - 1];
  // A site deep in the biological insert is not evidence of a terminal flank.
  const maxTerminalTail = 32;
  if (left.site.strand !== 1 || right.site.strand !== -1
    || left.outOfBounds || right.outOfBounds
    || left.site.position > maxTerminalTail
    || sequence.length - right.siteEnd > maxTerminalTail
    || left.topCut < left.siteEnd || right.topCut >= right.siteStart - 1
    || left.topCut >= right.topCut) return null;
  const start = left.topCut + 1;
  const end = right.topCut;
  const core = sequence.slice(start - 1, end);
  if (!core.startsWith(left.overhangSequence)) return null;
  return {
    sequence: core,
    start,
    end,
    fivePrimeOverhang: left.overhangSequence,
    // The outgoing protrusion is read on the bottom strand; the planner
    // compares both ends in the top-strand seam convention.
    threePrimeOverhang: reverseComplement(right.overhangSequence),
  };
}

/** Remap fragment-relative annotations when a selected core is reverse-complemented. */
export function orientGoldenGateSourceFeatures(
  features: readonly Feature[],
  sequenceLength: number,
  strand: 1 | -1,
): Feature[] {
  if (!Number.isSafeInteger(sequenceLength) || sequenceLength < 1) {
    throw new Error("Golden Gate source-feature sequence length must be a positive safe integer.");
  }
  for (const feature of features) assertGoldenGateFeature(feature, sequenceLength);
  if (strand === 1) return features.map((feature) => ({
    ...feature,
    strand: requireGoldenGateFeatureStrand(feature),
  }));
  if (strand !== -1) throw new Error("Golden Gate source-feature strand must be 1 or -1.");
  return features.map((feature) => ({
    ...feature,
    start: sequenceLength - feature.end + 1,
    end: sequenceLength - feature.start + 1,
    strand: requireGoldenGateFeatureStrand(feature) === 1
      ? -1
      : requireGoldenGateFeatureStrand(feature) === -1 ? 1 : 0,
  }));
}

function sourceRangeFromDigestFragment(fragment: DigestFragment): GoldenGateSourceRange | null {
  if (!fragment.sequence || fragment.length <= 0) return null;
  return {
    start: fragment.start,
    end: fragment.end,
    length: fragment.length,
    wrapsOrigin: fragment.start > fragment.end,
    strand: 1,
    sequence: fragment.sequence,
  };
}

/**
 * Validate a circular GoldenBraid destination as one explicit retained digest
 * arc. The whole plasmid is never accepted as a fallback: two opposed Type IIS
 * sites must yield a non-empty dropout and exactly one site-free retained arc,
 * and the caller's range must match that arc byte-for-byte and coordinate-for-
 * coordinate.
 */
export function validateGoldenBraidBackboneRetention(
  sequenceInput: string,
  selection: { start?: number; end?: number } | undefined,
  enzymeInput: TypeIIsInput = "BsaI",
  expectedOverhangs?: { fivePrime?: string; threePrime?: string },
): GoldenGateBackboneRetentionValidation {
  const sequence = normalizeDna(sequenceInput);
  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  const safety = analyzeGoldenGateSequenceSafety(sequence, [enzyme], { topology: "circular" });
  const baseResult = {
    cutCount: 0,
    indeterminateSites: safety.indeterminateSites,
  };
  if (safety.invalidCharacters.length > 0 || safety.ambiguousBaseCount > 0) {
    return {
      ...baseResult,
      ok: false,
      code: "ambiguous-sequence",
      message: safety.indeterminateSites.length > 0
        ? `Resolve ambiguous DNA before choosing a backbone arc; ${safety.indeterminateSites.length} possible ${enzyme.name} site(s) are indeterminate.`
        : `Resolve all ${safety.ambiguousBaseCount} IUPAC base(s) before predicting the ${enzyme.name} backbone digest.`,
    };
  }

  const cuts = findTypeIIsCuts(sequence, enzyme, "circular");
  if (cuts.length !== 2) {
    return {
      ...baseResult,
      cutCount: cuts.length,
      ok: false,
      code: "cut-count",
      message: `A destination backbone needs exactly two definite ${enzyme.name} sites; found ${cuts.length}. Inspect the release fragments or choose a validated destination vector.`,
    };
  }
  if (cuts[0].site.strand === cuts[1].site.strand) {
    return {
      ...baseResult,
      cutCount: cuts.length,
      ok: false,
      code: "cut-orientation",
      message: `The two ${enzyme.name} sites do not face one another. A GoldenBraid destination needs opposed Type IIS cuts around a removable dropout cassette.`,
    };
  }

  const digest = simulateDigestFromRestrictionSites(
    {
      name: "GoldenBraid destination",
      length: sequence.length,
      topology: "circular",
      features: [],
      sequence,
    },
    { enzymes: [enzyme] },
    cuts.map((cut) => cut.site),
  );
  const digestArcEntries = digest.fragments
    .map((fragment) => ({ fragment, range: sourceRangeFromDigestFragment(fragment) }))
    .filter((entry): entry is { fragment: DigestFragment; range: GoldenGateSourceRange } => entry.range !== null);
  const digestArcs = digestArcEntries.map((entry) => entry.range);
  if (digest.cutCount !== 2 || digestArcs.length !== 2 || digestArcs.some((arc) => arc.length <= 0)) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "digest-geometry",
      message: `The two ${enzyme.name} cuts did not produce two non-empty circular digest arcs. Inspect the release fragments and correct the destination sequence.`,
    };
  }

  const siteFreeEntries = digestArcEntries.filter((entry) =>
    findRestrictionSites(entry.range.sequence, [enzyme], "linear").length === 0,
  );
  if (siteFreeEntries.length !== 1) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "retained-arc-sites",
      message: `Could not identify exactly one ${enzyme.name}-site-free retained backbone arc. Inspect both release fragments; the retained arc must exclude the dropout cassette and both recognition sites.`,
    };
  }
  const retainedEntry = siteFreeEntries[0];
  const retainedArc = retainedEntry.range;
  const dropoutArc = digestArcs.find((arc) => arc !== retainedArc);
  if (!dropoutArc || dropoutArc.length <= 0) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "digest-geometry",
      message: "The destination digest does not leave a non-empty dropout fragment.",
    };
  }
  if (retainedArc.length <= dropoutArc.length) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "cut-orientation",
      message: `The opposed ${enzyme.name} cuts expose a ${retainedArc.length}-bp site-free arc and a ${dropoutArc.length}-bp site-bearing arc. That geometry points toward the dropout rather than the destination backbone; use an inward-facing destination-vector cassette.`,
      retainedArc,
      dropoutArc,
    };
  }
  const observedFivePrimeOverhang = retainedEntry.fragment.endDetails.fivePrime?.topStrandOverhang
    ?? retainedEntry.fragment.endDetails.fivePrime?.overhangSequence;
  const outgoingOverhang = retainedEntry.fragment.endDetails.threePrime?.overhangSequence;
  // Prefer the canonical top-strand stagger directly; fall back to reversing
  // the protruding-strand label only when legacy details omit topStrandOverhang.
  const observedThreePrimeOverhang = retainedEntry.fragment.endDetails.threePrime?.topStrandOverhang
    ?? (outgoingOverhang ? reverseComplement(outgoingOverhang) : undefined);
  if (!observedFivePrimeOverhang || !observedThreePrimeOverhang) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "digest-geometry",
      message: `The retained ${enzyme.name} digest arc does not expose two resolved sticky-end sequences, so fusion-site ownership cannot be predicted safely.`,
      retainedArc,
      dropoutArc,
    };
  }
  let retainedFusionSiteContract: GoldenGateFusionSiteContract;
  try {
    retainedFusionSiteContract = resolveGoldenGateFusionSiteContract({
      name: "Retained GoldenBraid backbone",
      sequence: retainedArc.sequence,
      fivePrimeOverhang: observedFivePrimeOverhang,
      threePrimeOverhang: observedThreePrimeOverhang,
      fusionSiteOwnership: "embedded",
      fusionSiteOverlapLength: observedFivePrimeOverhang.length,
      role: "backbone",
    });
  } catch {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "digest-geometry",
      message: `The retained ${enzyme.name} digest arc does not begin with its physical 5′ sticky end (${observedFivePrimeOverhang}), so its fusion-site ownership cannot be represented safely.`,
      retainedArc,
      dropoutArc,
      observedFivePrimeOverhang,
      observedThreePrimeOverhang,
    };
  }
  const retainedPreparedDigest = createGoldenGatePreparedDigestProvenance(
    retainedArc.sequence,
    enzyme,
    {
      fivePrime: observedFivePrimeOverhang,
      threePrime: observedThreePrimeOverhang,
    },
  );
  const expectedFivePrime = expectedOverhangs?.fivePrime
    ? normalizeOverhang(expectedOverhangs.fivePrime)
    : "";
  const expectedThreePrime = expectedOverhangs?.threePrime
    ? normalizeOverhang(expectedOverhangs.threePrime)
    : "";
  if (
    (expectedFivePrime && observedFivePrimeOverhang !== expectedFivePrime)
    || (expectedThreePrime && observedThreePrimeOverhang !== expectedThreePrime)
  ) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "overhang-mismatch",
      message: `The retained digest arc exposes ${observedFivePrimeOverhang ?? "an unresolved 5′ end"} / ${observedThreePrimeOverhang ?? "an unresolved 3′ end"}, not the declared ${expectedFivePrime || "unspecified"} / ${expectedThreePrime || "unspecified"} fusion sites. Apply the digest-derived ends or choose the correct destination vector.`,
      retainedArc,
      dropoutArc,
      retainedFusionSiteContract,
      retainedPreparedDigest,
      ...(observedFivePrimeOverhang ? { observedFivePrimeOverhang } : {}),
      ...(observedThreePrimeOverhang ? { observedThreePrimeOverhang } : {}),
    };
  }
  const start = selection?.start ?? 0;
  const end = selection?.end ?? 0;
  if (start <= 0 || end <= 0) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "range-required",
      message: `Choose the retained ${enzyme.name} digest fragment explicitly (${retainedArc.start}..${retainedArc.end}, ${retainedArc.length} bp). Use “Inspect ${enzyme.name} release fragments” to apply it.`,
      retainedArc,
      dropoutArc,
      retainedFusionSiteContract,
      retainedPreparedDigest,
      ...(observedFivePrimeOverhang ? { observedFivePrimeOverhang } : {}),
      ...(observedThreePrimeOverhang ? { observedThreePrimeOverhang } : {}),
    };
  }
  if (start !== retainedArc.start || end !== retainedArc.end) {
    return {
      ...baseResult,
      cutCount: digest.cutCount,
      ok: false,
      code: "range-mismatch",
      message: `Selected range ${start}..${end} is not the retained ${enzyme.name} digest fragment (${retainedArc.start}..${retainedArc.end}, ${retainedArc.length} bp). Inspect the release fragments and apply the site-free arc.`,
      retainedArc,
      dropoutArc,
      retainedFusionSiteContract,
      retainedPreparedDigest,
      ...(observedFivePrimeOverhang ? { observedFivePrimeOverhang } : {}),
      ...(observedThreePrimeOverhang ? { observedThreePrimeOverhang } : {}),
    };
  }
  return {
    ...baseResult,
    cutCount: digest.cutCount,
    ok: true,
    code: "ready",
    message: `Retained ${enzyme.name} backbone arc ${retainedArc.start}..${retainedArc.end} (${retainedArc.length} bp); dropout ${dropoutArc.start}..${dropoutArc.end} (${dropoutArc.length} bp).`,
    retainedArc,
    dropoutArc,
    retainedFusionSiteContract,
    retainedPreparedDigest,
    ...(observedFivePrimeOverhang ? { observedFivePrimeOverhang } : {}),
    ...(observedThreePrimeOverhang ? { observedThreePrimeOverhang } : {}),
  };
}

export function normalizeGoldenGateLevel(
  value: string | undefined,
  fallback: string = "custom",
): string {
  const raw = String(value ?? "").trim();
  if (!raw) return normalizeGoldenGateLevel(fallback, "custom");
  const key = raw
    .toLowerCase()
    .replace(/[ _-]+/g, "")
    .replace(/^goldenbraid/, "");
  if (key === "0" || key === "l0" || key === "level0") return "level0";
  if (key === "1" || key === "l1" || key === "level1") return "level1";
  if (key === "2" || key === "l2" || key === "level2") return "level2";
  if (key === "alpha" || key === "levelalpha" || key === "α" || key === "levelα") return "alpha";
  if (key === "omega" || key === "levelomega" || key === "ω" || key === "levelω") return "omega";
  if (key === "split" || key === "splitset") return "split";
  if (key === "custom" || key === "manual") return "custom";
  return raw;
}

function partId(part: GoldenGatePartInput, index: number): string {
  return part.id ?? `part-${index + 1}`;
}

function maxRunLength(seq: string): number {
  let max = 0;
  let run = 0;
  let prev = "";
  for (const ch of seq) {
    if (ch === prev) {
      run++;
    } else {
      prev = ch;
      run = 1;
    }
    max = Math.max(max, run);
  }
  return max;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function scoreGoldenGateOverhang(sequence: string, expectedLength = 4): OverhangScore {
  const upper = normalizeOverhang(sequence);
  const errors: string[] = [];
  const warnings: string[] = [];
  const rc = reverseComplement(upper);
  const palindrome = upper.length > 0 && upper === rc;

  if (upper.length !== expectedLength) {
    errors.push(`Overhang must be ${expectedLength} bp (got ${upper.length}).`);
  }
  if (!/^[ACGT]+$/.test(upper)) {
    errors.push(`Overhang must contain only A/C/G/T (got "${upper}").`);
  }

  let score = errors.length > 0 ? 0 : 100;
  let gcPercentValue: number | undefined;

  if (errors.length === 0) {
    gcPercentValue = gcContent(upper);
    if (gcPercentValue < 25 || gcPercentValue > 75) {
      score -= 15;
      warnings.push(`GC content ${gcPercentValue.toFixed(0)}% is outside the preferred 25-75% range.`);
    }
    if (palindrome) {
      score -= 25;
      warnings.push("Overhang is palindromic and can self-ligate.");
    }
    if (maxRunLength(upper) >= Math.max(3, expectedLength - 1)) {
      score -= 10;
      warnings.push("Overhang has low sequence complexity.");
    }
  }

  return {
    sequence: upper,
    length: upper.length,
    valid: errors.length === 0,
    score: Math.max(0, Math.min(100, score)),
    ...(typeof gcPercentValue === "number" ? { gcPercent: gcPercentValue } : {}),
    reverseComplement: rc,
    palindrome,
    errors,
    warnings,
  };
}

export function validateGoldenGateOverhangs(
  parts: readonly GoldenGatePartInput[],
  options: { overhangLength?: number; circular?: boolean } = {},
): GoldenGateOverhangValidation {
  const overhangLength = requireIntegerOption(options.overhangLength, "overhangLength", 1) ?? 4;
  const circular = options.circular ?? true;
  const fragmentErrors: GoldenGateOverhangValidation["fragmentErrors"] = [];
  const junctions: GoldenGateJunctionValidation[] = [];
  const overhangScores: Record<string, OverhangScore> = {};
  const warnings: string[] = [];

  if (parts.length === 0) {
    return {
      ok: false,
      score: 0,
      message: "No fragments supplied.",
      fragmentErrors,
      junctions,
      duplicates: [],
      palindromes: [],
      reverseComplementConflicts: [],
      overhangScores,
      warnings,
    };
  }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    for (const field of ["fivePrimeOverhang", "threePrimeOverhang"] as const) {
      const score = scoreGoldenGateOverhang(part[field], overhangLength);
      overhangScores[`${partId(part, i)}:${field}`] = score;
      for (const error of score.errors) {
        fragmentErrors.push({ partId: partId(part, i), field, error });
      }
      for (const warning of score.warnings) warnings.push(`${part.name} ${field}: ${warning}`);
    }
  }

  const junctionCount = circular ? parts.length : Math.max(0, parts.length - 1);
  for (let i = 0; i < junctionCount; i++) {
    const upstream = parts[i];
    const downstream = parts[(i + 1) % parts.length];
    const upstreamOverhang = normalizeOverhang(upstream.threePrimeOverhang);
    const downstreamOverhang = normalizeOverhang(downstream.fivePrimeOverhang);
    const ok = upstreamOverhang === downstreamOverhang;
    junctions.push({
      index: i,
      upstreamPartId: partId(upstream, i),
      downstreamPartId: partId(downstream, (i + 1) % parts.length),
      upstreamOverhang,
      downstreamOverhang,
      ok,
      ...(ok ? {} : { reason: `${upstreamOverhang} does not match ${downstreamOverhang}` }),
    });
  }

  const junctionOverhangs = junctions.map((j) => j.upstreamOverhang).filter((s) => s.length === overhangLength);
  // For a LINEAR assembly the two vector-facing TERMINAL overhangs (5' of the
  // first part, 3' of the last part) also participate in the one-pot reaction
  // and must be unique against every junction overhang — otherwise a terminal
  // end can mis-ligate at an internal seam. A circular assembly has no free
  // terminal overhangs (every overhang is already a junction), so it is
  // unaffected and the default path is unchanged.
  if (!circular) {
    const firstFive = normalizeOverhang(parts[0].fivePrimeOverhang);
    const lastThree = normalizeOverhang(parts[parts.length - 1].threePrimeOverhang);
    if (firstFive.length === overhangLength) junctionOverhangs.push(firstFive);
    if (lastThree.length === overhangLength) junctionOverhangs.push(lastThree);
  }
  const duplicateSet = new Set<string>();
  const seen = new Set<string>();
  for (const oh of junctionOverhangs) {
    if (seen.has(oh)) duplicateSet.add(oh);
    seen.add(oh);
  }

  const palindromes = unique(
    junctionOverhangs.filter((oh) => oh === reverseComplement(oh)),
  );

  const reverseComplementConflicts: ReverseComplementConflict[] = [];
  const positionsByOverhang = new Map<string, number[]>();
  for (let index = 0; index < junctionOverhangs.length; index++) {
    const overhang = junctionOverhangs[index];
    const positions = positionsByOverhang.get(overhang);
    if (positions) positions.push(index);
    else positionsByOverhang.set(overhang, [index]);
  }
  const reverseComplementByOverhang = new Map<string, string>();
  for (let i = 0; i < junctionOverhangs.length; i++) {
    const a = junctionOverhangs[i];
    let b = reverseComplementByOverhang.get(a);
    if (b === undefined) {
      b = reverseComplement(a);
      reverseComplementByOverhang.set(a, b);
    }
    if (a === b) continue;
    for (const j of positionsByOverhang.get(b) ?? []) {
      if (j <= i) continue;
      reverseComplementConflicts.push({
        overhang: a,
        reverseComplement: b,
        firstJunction: i,
        secondJunction: j,
      });
    }
  }

  const duplicates = [...duplicateSet];
  const junctionFailures = junctions.filter((j) => !j.ok);
  let score = 100;
  score -= fragmentErrors.length * 25;
  score -= junctionFailures.length * 30;
  score -= duplicates.length * 25;
  score -= reverseComplementConflicts.length * 20;
  score -= palindromes.length * 5;
  for (const ohScore of Object.values(overhangScores)) {
    score -= Math.max(0, 100 - ohScore.score) * 0.05;
  }
  score = Math.max(0, Math.round(score));

  if (palindromes.length > 0) {
    warnings.push(`Palindromic overhangs: ${palindromes.join(", ")}.`);
  }
  if (reverseComplementConflicts.length > 0) {
    warnings.push("Reverse-complement overhang pairs can cross-ligate.");
  }

  const ok =
    fragmentErrors.length === 0 &&
    junctionFailures.length === 0 &&
    duplicates.length === 0 &&
    reverseComplementConflicts.length === 0;

  let message = "Overhangs are valid.";
  if (fragmentErrors.length > 0) message = `${fragmentErrors.length} invalid overhang field(s).`;
  else if (junctionFailures.length > 0) message = `${junctionFailures.length} junction mismatch(es).`;
  else if (duplicates.length > 0) message = `Duplicate junction overhang(s): ${duplicates.join(", ")}.`;
  else if (reverseComplementConflicts.length > 0) message = "Reverse-complement overhang conflict detected.";
  else if (palindromes.length > 0) message = `Overhangs are usable with warnings: ${palindromes.join(", ")}.`;

  return {
    ok,
    score,
    message,
    fragmentErrors,
    junctions,
    duplicates,
    palindromes,
    reverseComplementConflicts,
    overhangScores,
    warnings,
  };
}

export function assignGoldenBraidOverhangs(
  parts: readonly Omit<GoldenGatePartInput, "fivePrimeOverhang" | "threePrimeOverhang">[],
  options: { level?: string } = {},
): GoldenGatePartInput[] {
  return parts.map((part) => {
    const roleKey = String(part.role ?? "custom").toLowerCase();
    const overhangs = GOLDEN_BRAID_ROLE_OVERHANGS[roleKey];
    if (!overhangs) {
      throw new Error(`No GoldenBraid overhang template for role "${part.role ?? "custom"}".`);
    }
    return {
      ...part,
      level: normalizeGoldenGateLevel(options.level ?? part.level, "alpha"),
      fivePrimeOverhang: overhangs.fivePrime,
      threePrimeOverhang: overhangs.threePrime,
    };
  });
}

export function generateGoldenGatePrimers(
  part: GoldenGatePartInput,
  enzymeInput: TypeIIsInput = "BsaI",
  options: {
    /** Explicit fixed arm length override; omitted arms are sized toward targetTm. */
    annealLength?: number;
    /** Target melting temperature for each annealing arm. Default 60 °C. */
    targetTm?: number;
    /** Search bounds used when annealLength is omitted. */
    minAnnealLength?: number;
    maxAnnealLength?: number;
    spacer?: string;
    /**
     * Explicit number of source-core prefix bases already represented by the
     * incoming fusion site. The exact suffix/prefix match is validated before
     * primer generation; no sequence is ever skipped on a best-effort basis.
     */
    fivePrimeFusionSiteOverlapLength?: number;
  } = {},
): GoldenGatePrimerPair {
  const enzyme = requireTypeIIsEnzyme(enzymeInput);
  const fixedAnnealLength = requireIntegerOption(options.annealLength, "annealLength", 1);
  const targetTm = options.targetTm ?? 60;
  if (!Number.isFinite(targetTm)) {
    throw new RangeError("targetTm must be a finite temperature in °C.");
  }
  const minAnnealLength = requireIntegerOption(options.minAnnealLength, "minAnnealLength", 2) ?? 18;
  const maxAnnealLength = requireIntegerOption(options.maxAnnealLength, "maxAnnealLength", minAnnealLength) ?? 40;
  if (maxAnnealLength < minAnnealLength) {
    throw new RangeError("maxAnnealLength must be greater than or equal to minAnnealLength.");
  }
  const scoringOptions = {
    targetTm,
    targetTmTolerance: 2,
    minLength: minAnnealLength,
    maxLength: maxAnnealLength,
  };
  const sequence = normalizeDna(part.sequence);
  const five = normalizeOverhang(part.fivePrimeOverhang);
  const contract = resolveGoldenGateFusionSiteContract({
    ...part,
    sequence,
    fivePrimeOverhang: five,
    ...(options.fivePrimeFusionSiteOverlapLength === undefined
      ? {}
      : {
          fusionSiteOwnership: options.fivePrimeFusionSiteOverlapLength > 0 ? "embedded" : "junction",
          fusionSiteOverlapLength: options.fivePrimeFusionSiteOverlapLength,
        }),
  });
  const maxTemplateSlice = fixedAnnealLength !== undefined
    ? fixedAnnealLength
    : Math.max(maxAnnealLength, 20);
  const forwardTemplate = sequence.slice(contract.overlapLength, contract.overlapLength + maxTemplateSlice);
  const reverseAnnealTemplate = reverseComplement(
    sequence.slice(Math.max(0, sequence.length - maxTemplateSlice)),
  );
  const chooseAnnealingArm = (template: string): string => {
    if (fixedAnnealLength !== undefined) {
      return template.slice(0, Math.min(fixedAnnealLength, template.length));
    }

    const maxLength = Math.min(maxAnnealLength, template.length);
    let bestSequence = "";
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let length = Math.min(minAnnealLength, maxLength); length <= maxLength; length++) {
      const candidate = template.slice(0, length);
      let tm: number;
      try {
        tm = tmNearestNeighbor(candidate);
      } catch {
        continue;
      }
      const distance = Math.abs(tm - targetTm);
      if (distance < bestDistance) {
        bestSequence = candidate;
        bestDistance = distance;
      }
    }

    // Preserve a visible but non-orderable primer for unresolved or very short
    // source ends; scorePrimer supplies the explicit warning.
    if (!bestSequence) {
      bestSequence = template.slice(0, Math.min(20, template.length));
    }
    return bestSequence;
  };
  const forwardAnneal = chooseAnnealingArm(forwardTemplate);
  const reverseAnneal = chooseAnnealingArm(reverseAnnealTemplate);
  const three = normalizeOverhang(part.threePrimeOverhang);
  const reverseEncodedOverhang = reverseComplement(three);

  const forwardTail = primerTailForTypeIIs(enzyme, five, { spacer: options.spacer });
  const reverseTail = primerTailForTypeIIs(enzyme, reverseEncodedOverhang, { spacer: options.spacer });

  const forwardSeq = `${forwardTail}${forwardAnneal}`;
  const reverseSeq = `${reverseTail}${reverseAnneal}`;
  const forwardQuality = scorePrimer(forwardAnneal, scoringOptions, forwardSeq);
  const reverseQuality = scorePrimer(reverseAnneal, scoringOptions, reverseSeq);
  const primerCopyReadiness = (
    primerSequence: string,
    quality: PrimerQuality,
  ): { copyAllowed: boolean; reasons: string[] } => {
    const reasons: string[] = [];
    if (!/^[ACGT]+$/.test(primerSequence)) {
      reasons.push("Contains ambiguous or non-DNA bases.");
    }
    if (!Number.isFinite(quality.tm)) {
      reasons.push("Annealing-region Tm could not be calculated.");
    }
    return { copyAllowed: reasons.length === 0, reasons };
  };
  const forwardCopyReadiness = primerCopyReadiness(forwardSeq, forwardQuality);
  const reverseCopyReadiness = primerCopyReadiness(reverseSeq, reverseQuality);
  const crossDimer = crossDimerThermodynamics(forwardSeq, reverseSeq);
  const structureWithinLimits = [forwardQuality.hairpinTm!, forwardQuality.selfDimerTm!,
    reverseQuality.hairpinTm!, reverseQuality.selfDimerTm!, crossDimer.tm]
    .every(tm => tm <= PRIMER_STRUCTURE_TM_LIMIT);
  const pairWarnings = [
    ...(crossDimer.dg < -6 ? [`Strong cross-dimer (ΔG = ${crossDimer.dg.toFixed(1)} kcal/mol).`] : []),
    ...(crossDimer.tm > PRIMER_STRUCTURE_TM_LIMIT
      ? [`Cross-dimer Tm ${crossDimer.tm.toFixed(1)} °C exceeds the ${PRIMER_STRUCTURE_TM_LIMIT} °C limit.`] : []),
  ];
  if (crossDimer.tm > PRIMER_STRUCTURE_TM_LIMIT) {
    forwardQuality.withinLimits = false;
    reverseQuality.withinLimits = false;
  }
  const pairScore = Math.max(
    0,
    Math.round((forwardQuality.score + reverseQuality.score) / 2 - (crossDimer.dg < -6 ? 15 : 0)),
  );

  return {
    partId: part.id ?? "part",
    partName: part.name,
    enzyme: enzyme.name,
    forward: {
      name: `${part.name} GoldenGate F`,
      sequence: forwardSeq,
      tail: forwardTail,
      anneal: forwardAnneal,
      declaredOverhang: five,
      primerEncodedOverhang: five,
      direction: "forward",
      quality: forwardQuality,
      copyAllowed: forwardCopyReadiness.copyAllowed,
      orderable: forwardCopyReadiness.copyAllowed,
      blockingReasons: forwardCopyReadiness.reasons,
    },
    reverse: {
      name: `${part.name} GoldenGate R`,
      sequence: reverseSeq,
      tail: reverseTail,
      anneal: reverseAnneal,
      declaredOverhang: three,
      primerEncodedOverhang: reverseEncodedOverhang,
      direction: "reverse",
      quality: reverseQuality,
      copyAllowed: reverseCopyReadiness.copyAllowed,
      orderable: reverseCopyReadiness.copyAllowed,
      blockingReasons: reverseCopyReadiness.reasons,
    },
    crossDimerDG: crossDimer.dg,
    crossDimerTm: crossDimer.tm,
    structureWithinLimits,
    score: pairScore,
    warnings: pairWarnings,
    copyAllowed: forwardCopyReadiness.copyAllowed && reverseCopyReadiness.copyAllowed,
    orderable: forwardCopyReadiness.copyAllowed && reverseCopyReadiness.copyAllowed,
  };
}

export const GOLDEN_GATE_SUGGESTED_PRIMERS_NOTE = "These primers are suggestions and may differ from those used to make the parts.";

export interface GoldenGateSourcePrimers {
  partName: string;
  sourcePath: string;
  forward: string;
  reverse: string;
}

/** Read verified PCR inputs for this note's complete, unchanged product only. */
export function readGoldenGatePcrPrimers(
  source: string,
  sequence: string,
  output?: { path: string; id?: string },
): Pick<GoldenGateSourcePrimers, "forward" | "reverse"> | undefined {
  if (!output?.path || !output.id) return undefined;
  const product = normalizeDna(sequence);
  const hash = (value: unknown): string => `sha256:${sha256HexFromString(canonicalJson(value))}`;
  const matchesEnd = (oligo: string, forward: boolean): boolean => {
    const expected = forward ? oligo.toUpperCase() : reverseComplement(oligo.toUpperCase());
    if (!expected.length || expected.length > product.length) return false;
    const end = forward ? product.slice(0, expected.length) : product.slice(-expected.length);
    // PCR resolves compatible degenerate annealing positions to template bases.
    // Every product possibility must still be allowed by the recorded oligo.
    return [...expected].every((base, index) => {
      const primerMask = dnaIupacBaseMask(base), productMask = dnaIupacBaseMask(end[index]);
      return primerMask !== null && productMask !== null && (primerMask & productMask) === productMask;
    });
  };
  for (const range of fencedCodeRanges(source)) {
    if (range.info !== "json" || !range.closed || range.containerDepth !== 0) continue;
    try {
      const lines = range.unwrapped.trimEnd().split(/\r?\n/);
      const record = JSON.parse(lines.slice(1, -1).join("\n"));
      if (record?.kind !== "native-cloning-operation" || record.operation !== "pcr" || record.state !== "saved"
        || record.schemaVersion !== 2 || record.engineVersion !== "molbio.native-pcr.v1"
        || !record.runId || record.output?.filePath !== output.path || record.output?.plasmidId !== output.id
        || !Array.isArray(record.reviewedSources ?? record.sources)
        || typeof record.result?.sequence !== "string"
        || record.result.length !== product.length
        || normalizeDna(record.result.sequence) !== product) continue;
      // Match the native PCR save's exact fingerprint and run-witness format.
      // A save may rebind source paths while retaining its reviewed bindings.
      const { schemaVersion, kind, operation, engineVersion, runId, contentFingerprint } = record;
      if (contentFingerprint !== hash({ schemaVersion, operation, engineVersion,
        sources: record.reviewedSources ?? record.sources, parameters: record.parameters, result: record.result })
        || record.runWitness !== hash({ schemaVersion, kind, operation, engineVersion, runId,
          outputPlasmidId: record.output.plasmidId, contentFingerprint })) continue;
      const forward = record.parameters?.forwardPrimer;
      const reverse = record.parameters?.reversePrimer;
      if (typeof forward === "string" && typeof reverse === "string"
        && /^[ACGTRYSWKMBDHVN]+$/i.test(forward) && /^[ACGTRYSWKMBDHVN]+$/i.test(reverse)
        && matchesEnd(forward, true) && matchesEnd(reverse, false)) {
        return { forward, reverse };
      }
    } catch { /* Unrelated or incomplete evidence does not establish primer use. */ }
  }
  return undefined;
}

/** Format suggested oligos, recorded source primers and acknowledged warnings. */
export function buildGoldenGateReviewMarkdown(
  primers: readonly GoldenGatePrimerPair[],
  qcWarnings: readonly string[],
  acknowledged: boolean,
  sourcePrimers: readonly GoldenGateSourcePrimers[] = [],
): { primers: string; review: string } {
  const cell = (value: string): string => value.replace(/[|\r\n]+/g, " ").trim();
  const primerRows = primers.flatMap((pair, index) => [pair.forward, pair.reverse].map((primer) => {
    const tm = Number.isFinite(primer.quality.tm) ? `${primer.quality.tm.toFixed(1)} °C` : "Unavailable";
    return `| Fragment ${index + 1} · ${cell(pair.partName)} | ${cell(primer.name)} | ${primer.direction} | ${tm} (${primer.anneal.length} nt) | \`${primer.anneal}\` | \`${primer.sequence}\` |`;
  }));
  const warnings = [...new Set(qcWarnings.map((warning) => warning.trim()).filter(Boolean))];
  const reviewLines = warnings.length > 0
    ? [
        acknowledged
          ? "Design QC warnings were acknowledged before the construct was created."
        : "Design QC warnings were present during preview.",
        ...warnings.map((warning) => `- ${cell(warning)}`),
      ]
    : ["No Design QC warnings were recorded."];
  return {
    primers: [
      ...(sourcePrimers.length > 0 ? [
        "## Primers used",
        "",
        "Recorded in the source PCR notes.",
        "",
        "| Part | Source note | Direction | Full oligo (5′→3′) |",
        "| --- | --- | --- | --- |",
        ...sourcePrimers.flatMap((part) => (["forward", "reverse"] as const).map((direction) =>
          `| ${cell(part.partName)} | ${cell(part.sourcePath)} | ${direction} | \`${part[direction]}\` |`)),
        "",
      ] : []),
      "## Suggested primers",
      "",
      GOLDEN_GATE_SUGGESTED_PRIMERS_NOTE,
      "",
      "| Fragment | Name | Direction | Annealing Tm | Annealing region | Full oligo (5′→3′) |",
      "| --- | --- | --- | --- | --- | --- |",
      ...(primerRows.length > 0 ? primerRows : ["| No suggested primers | — | — | — | — | — |"]),
    ].join("\n"),
    review: ["### Design QC", "", ...reviewLines].join("\n"),
  };
}

/** Put primer details before the existing Review section and QC notes inside it. */
export function appendGoldenGateReviewMarkdown(
  note: string,
  sections: { primers: string; review: string },
): string {
  const reviewHeading = "\n## Review\n";
  const reviewIndex = maskFencedCode(note).lastIndexOf(reviewHeading);
  const withPrimers = reviewIndex >= 0
    ? `${note.slice(0, reviewIndex).trimEnd()}\n\n${sections.primers}\n\n${note.slice(reviewIndex + 1)}`
    : `${note.trimEnd()}\n\n${sections.primers}\n\n## Review\n`;
  const provenanceMarker = "\n<!-- molbio:cloning-provenance:start -->";
  const provenanceIndex = maskFencedCode(withPrimers).lastIndexOf(provenanceMarker);
  const reviewBody = provenanceIndex >= 0
    ? withPrimers.slice(0, provenanceIndex).trimEnd()
    : withPrimers.trimEnd();
  const provenance = provenanceIndex >= 0 ? withPrimers.slice(provenanceIndex + 1) : "";
  return `${reviewBody}\n\n${sections.review}${provenance ? `\n\n${provenance}` : ""}\n`;
}

/** Build source-readable records for an explicit Save primers to library action. */
export function buildGoldenGatePrimerLibraryBatch(
  primers: readonly GoldenGatePrimerPair[],
  createdAt = new Date().toISOString(),
): LibraryPrimer[] {
  const blocked = primers.find((pair) => !pair.copyAllowed);
  if (blocked) {
    throw new Error(`Cannot save primers for ${blocked.partName} until both sequences and annealing Tm are resolved.`);
  }
  return primers.flatMap((pair, index) => [pair.forward, pair.reverse].map((primer) => ({
    name: primer.name,
    sequence: primer.sequence,
    tm: Math.round(primer.quality.tm * 10) / 10,
    gc: Math.round(primer.quality.gc * 1000) / 10,
    purpose: primer.direction,
    createdAt,
    note: `Golden Gate ${pair.enzyme}; fragment ${index + 1}; annealing region ${primer.anneal.length} nt: ${primer.anneal}`,
    templateName: pair.partName,
  })));
}

function wrappedFeatureSegmentId(feature: Feature, partIdValue: string, featureIndex: number, segment: "tail" | "head"): string {
  const rawBase = typeof feature.id === "string" && feature.id.trim()
    ? feature.id.trim()
    : `${partIdValue}:feature-${featureIndex + 1}`;
  const base = rawBase.replace(/:origin-(?:tail|head)$/, "");
  return `${base}:origin-${segment}`;
}

function wrappedFeatureSegmentName(name: string, segment: "tail" | "head"): string {
  const suffix = segment === "tail" ? "origin tail" : "origin head";
  const base = name.replace(/\s+\(origin (?:tail|head)\)$/, "");
  return `${base} (${suffix})`;
}

function remapGoldenGatePartFeature(
  feature: Feature,
  featureIndex: number,
  partIdValue: string,
  partLength: number,
  offset: number,
  partSequence?: string,
): Feature[] {
  assertGoldenGateFeature(feature, partLength);
  const strand = requireGoldenGateFeatureStrand(feature);
  if (feature.start <= feature.end) {
    return [{
      ...feature,
      start: feature.start + offset,
      end: feature.end + offset,
      strand,
    }];
  }

  const tailLength = partLength - feature.start + 1;
  const headLength = feature.end;
  const sourceLength = tailLength + headLength;
  const normalizedFeature: Feature = { ...feature, strand };
  const tailRaw: Feature = {
    ...normalizedFeature,
    id: wrappedFeatureSegmentId(feature, partIdValue, featureIndex, "tail"),
    name: wrappedFeatureSegmentName(feature.name, "tail"),
    start: feature.start + offset,
    end: partLength + offset,
    strand,
  };
  const headRaw: Feature = {
    ...normalizedFeature,
    id: wrappedFeatureSegmentId(feature, partIdValue, featureIndex, "head"),
    name: wrappedFeatureSegmentName(feature.name, "head"),
    start: offset + 1,
    end: feature.end + offset,
    strand,
  };
  const tailBases = partSequence ? partSequence.slice(feature.start - 1) : undefined;
  const headBases = partSequence ? partSequence.slice(0, feature.end) : undefined;
  return [
    clipCdsReadingFrame(normalizedFeature, tailRaw, 0, sourceLength, tailLength, tailBases),
    clipCdsReadingFrame(normalizedFeature, headRaw, tailLength, sourceLength, headLength, headBases),
  ];
}

function assertGoldenGateFeature(feature: Feature, sequenceLength: number): void {
  if (!feature || typeof feature !== "object") {
    throw new Error("Golden Gate part features must be objects.");
  }
  if (!Number.isSafeInteger(sequenceLength) || sequenceLength < 1) {
    throw new Error("Golden Gate part features require a non-empty source sequence.");
  }
  if (
    !Number.isSafeInteger(feature.start)
    || !Number.isSafeInteger(feature.end)
    || feature.start < 1
    || feature.end < 1
    || feature.start > sequenceLength
    || feature.end > sequenceLength
  ) {
    throw new Error(
      `Golden Gate feature "${String(feature.name || "unnamed feature").slice(0, 80)}" ` +
      `must stay inside 1..${sequenceLength}.`,
    );
  }
  if (normalizedGoldenGateFeatureStrand(feature) === null) {
    throw new Error(
      `Golden Gate feature "${String(feature.name || "unnamed feature").slice(0, 80)}" has invalid strand.`,
    );
  }
}

function normalizedGoldenGateFeatureStrand(feature: Feature): 1 | -1 | 0 | null {
  const value = feature.strand as unknown;
  if (value === 1 || value === "+" || value === "+1") return 1;
  if (value === -1 || value === "-" || value === "-1") return -1;
  // Match the canonical parser contract: omitted strands default forward.
  if (value === undefined) return 1;
  if (value === 0 || value === "." || value === "0") return 0;
  return null;
}

function requireGoldenGateFeatureStrand(feature: Feature): 1 | -1 | 0 {
  const strand = normalizedGoldenGateFeatureStrand(feature);
  if (strand === null) throw new Error("Golden Gate feature has invalid strand.");
  return strand;
}

export function predictGoldenGateConstruct(
  parts: readonly GoldenGatePartInput[],
  options: {
    name?: string;
    topology?: Topology;
    circular?: boolean;
    fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
  } = {},
): GoldenGatePredictedConstruct {
  if (!Array.isArray(parts)) throw new Error("Golden Gate parts must be an array.");
  for (const part of parts) assertNoMultipartTransform(part);
  const topology = options.topology ?? (options.circular === false ? "linear" : "circular");
  if (topology !== "linear" && topology !== "circular") {
    throw new Error("Golden Gate construct topology must be linear or circular.");
  }
  const contracts = parts.map((part) =>
    resolveGoldenGateFusionSiteContract(part, options.fusionSiteOwnership),
  );
  const junctionCount = topology === "circular" ? parts.length : Math.max(0, parts.length - 1);
  const sequenceSegments: string[] = [];
  const features: Feature[] = [];
  const partSpans: GoldenGatePredictedConstruct["partSpans"] = [];
  const junctions: GoldenGatePredictedConstruct["junctions"] = [];
  let offset = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const partSequence = normalizeDna(part.sequence);
    const partLength = partSequence.length;
    const id = partId(part, i);
    const partStart = offset + 1;
    sequenceSegments.push(partSequence);
    if (part.features !== undefined && !Array.isArray(part.features)) {
      throw new Error(`Golden Gate part "${String(part.name || `Part ${i + 1}`)}" features must be an array.`);
    }
    const partFeatures = bindFragmentFeatureSequences(part.features ?? [], partSequence);
    for (let featureIndex = 0; featureIndex < partFeatures.length; featureIndex++) {
      const feature = partFeatures[featureIndex];
      features.push(...remapGoldenGatePartFeature(feature, featureIndex, id, partLength, offset, partSequence));
    }
    offset += partLength;
    partSpans.push({
      index: i,
      partId: id,
      name: part.name,
      start: partStart,
      end: offset,
      length: partLength,
    });

    if (i < junctionCount) {
      const overhang = normalizeOverhang(part.threePrimeOverhang);
      const downstreamIndex = (i + 1) % parts.length;
      const contract = contracts[downstreamIndex];
      const closesCircle = topology === "circular" && downstreamIndex === 0;
      const junctionStart = closesCircle && contract.insertedSequence.length === 0
        ? 1
        : offset + 1;
      sequenceSegments.push(contract.insertedSequence);
      offset += contract.insertedSequence.length;
      junctions.push({
        index: i,
        upstreamPartId: id,
        downstreamPartId: partId(parts[downstreamIndex], downstreamIndex),
        overhang,
        start: junctionStart,
        end: junctionStart + Math.max(0, overhang.length - 1),
        position: junctionStart,
        downstreamOverlapLength: contract.overlapLength,
        insertedSequence: contract.insertedSequence,
      });
    }
  }

  const sequence = sequenceSegments.join("");
  if (topology === "circular" && sequence.length > 0) {
    for (const junction of junctions) {
      junction.start = ((junction.start - 1) % sequence.length) + 1;
      junction.end = ((junction.end - 1) % sequence.length) + 1;
      junction.position = junction.start;
    }
  }
  const contributingContracts = topology === "circular" ? contracts : contracts.slice(1);
  const fusionSiteOwnership = contributingContracts.length > 0
    ? summarizeFusionSiteOwnership(contributingContracts)
    : "junction";
  const plasmid = repairDuplicateFeatureIds<Plasmid>({
    name: options.name ?? "Golden Gate construct",
    length: sequence.length,
    topology,
    features: coalesceFragmentFeatures(features, sequence, topology),
    sequence,
  });

  return {
    plasmid: sanitizeRetainedGenBankTranslations(plasmid),
    sequence,
    fusionSiteOwnership,
    partSpans,
    junctions,
  };
}

export function detectDomesticationSites(
  sequence: string,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
  options: { topology?: Topology; ignoreWithinBpOfEnds?: number } = {},
): DomesticationSite[] {
  const topology = options.topology ?? "linear";
  const margin = requireIntegerOption(options.ignoreWithinBpOfEnds, "ignoreWithinBpOfEnds", 0) ?? 0;
  const upper = normalizeDna(sequence);
  const sites: DomesticationSite[] = [];

  for (const enzymeInput of enzymeInputs) {
    const enzyme = requireTypeIIsEnzyme(enzymeInput);
    const cuts = findTypeIIsCuts(upper, enzyme, topology);
    for (const cut of cuts) {
      const recoEnd = cut.site.position + enzyme.recognition.length - 1;
      const internal = topology === "circular"
        ? true
        : cut.site.position > margin && recoEnd <= upper.length - margin;
      if (!internal) continue;
      sites.push({
        id: `${enzyme.name}-${cut.site.position}-${cut.site.strand}`,
        enzyme: enzyme.name,
        recognition: enzyme.recognition,
        position: cut.site.position,
        strand: cut.site.strand,
        overhangSequence: cut.overhangSequence,
        topCut: cut.topCut,
        bottomCut: cut.bottomCut,
        internal,
      });
    }
  }

  sites.sort((a, b) => a.position - b.position || a.enzyme.localeCompare(b.enzyme));
  return sites;
}

function recognitionPositions(
  site: Pick<DomesticationSite, "position" | "recognition">,
  sequenceLength: number,
  topology: Topology,
): number[] {
  if (sequenceLength <= 0) return [];
  const positions: number[] = [];
  for (let offset = 0; offset < site.recognition.length; offset++) {
    const raw = site.position + offset;
    if (topology === "circular") {
      positions.push(((raw - 1) % sequenceLength) + 1);
    } else if (raw <= sequenceLength) {
      positions.push(raw);
    }
  }
  return positions;
}

function positionFallsWithinProductInterval(
  position: number,
  start: number,
  end: number,
  topology: Topology,
): boolean {
  if (topology !== "circular" || start <= end) {
    return position >= start && position <= end;
  }
  // Circular closing junctions can own bases at both the sequence tail and
  // the origin (for example start=L-1, end=2). Treat that as one interval,
  // not an impossible linear range.
  return position >= start || position <= end;
}

/**
 * Find definite and IUPAC-dependent Type IIS recognition sites that appear
 * only after the product is assembled. A product site wholly contained by one
 * core span is already handled by normal source safety checks; any other site
 * crosses fusion/boundary bases and must be repaired by redesigning that
 * junction rather than by offering an unscoped source-core mutation.
 */
export function findGoldenGateProductRecutSites(
  predicted: GoldenGatePredictedConstruct,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
): GoldenGateProductRecutSite[] {
  const sequenceLength = predicted.sequence.length;
  if (sequenceLength === 0) return [];
  const topology = predicted.plasmid.topology;
  const productSites: Array<
    | (DomesticationSite & { certainty: "definite" })
    | (GoldenGateIndeterminateTypeIIsSite & { certainty: "possible" })
  > = [
    ...detectDomesticationSites(predicted.sequence, enzymeInputs, { topology })
      .map((site) => ({ ...site, certainty: "definite" as const })),
    ...findPossibleRestrictionSites(predicted.sequence, enzymeInputs, { topology })
      .map((site) => ({ ...site, certainty: "possible" as const })),
  ];

  return productSites.flatMap((site) => {
    const positions = recognitionPositions(site, sequenceLength, topology);
    const whollyInsideCore = predicted.partSpans.some((span) =>
      positions.length === site.recognition.length
      && positions.every((position) => position >= span.start && position <= span.end),
    );
    if (whollyInsideCore) return [];

    const junctions = predicted.junctions.filter((junction) =>
      positions.some((position) => positionFallsWithinProductInterval(
        position,
        junction.start,
        junction.end,
        topology,
      )),
    );
    const partIds = predicted.partSpans
      .filter((span) =>
        positions.some((position) => position >= span.start && position <= span.end),
      )
      .map((span) => span.partId);
    return [{
      ...site,
      id: `product:${site.id}`,
      cause: "junction-created" as const,
      junctionIndexes: junctions.map((junction) => junction.index),
      junctionOverhangs: junctions.map((junction) => junction.overhang),
      partIds,
    }];
  });
}

function mutateAt(sequence: string, index0: number, base: string): string {
  return `${sequence.slice(0, index0)}${base}${sequence.slice(index0 + 1)}`;
}

type DomesticationOptions = {
  topology?: Topology;
  ignoreWithinBpOfEnds?: number;
  features?: Feature[];
  codingContext?: GoldenGatePartInput["domesticationContext"];
};

const AMINO_ACID_NAMES: Record<string, string> = {
  A: "Ala", R: "Arg", N: "Asn", D: "Asp", C: "Cys", Q: "Gln", E: "Glu", G: "Gly",
  H: "His", I: "Ile", L: "Leu", K: "Lys", M: "Met", F: "Phe", P: "Pro", S: "Ser",
  T: "Thr", W: "Trp", Y: "Tyr", V: "Val", "*": "Stop",
};

/** Map one core base back to the selected parent, including reverse/wrapped ranges. */
export function goldenGateSourcePosition(position: number, range: GoldenGateOperationPart["sourceRange"], length: number): number {
  const raw = range?.strand === -1 ? (range.end ?? length) - position + 1 : (range?.start ?? 1) + position - 1;
  return ((raw - 1) % length + length) % length + 1;
}

function domesticationCodingEffect(
  sequence: string,
  position: number,
  to: string,
  options: DomesticationOptions,
  preUpperSourceDna?: string,
) {
  const context = options.codingContext;
  const source = context?.plasmid ?? {
    name: "sequence", sequence, length: sequence.length,
    topology: options.topology ?? "linear", features: options.features ?? [],
  };
  const range = context?.range;
  const reverse = range?.strand === -1;
  const parentPosition = goldenGateSourcePosition(position, range, source.length);
  const genomicTo = reverse ? reverseComplement(to) : to;
  const effects: string[] = [];
  let allSilent = true;
  let dna: string | undefined = preUpperSourceDna;
  for (const feature of source.features) {
    if (String(feature.type).toUpperCase() !== "CDS") continue;
    const span = feature.start <= feature.end ? feature.end - feature.start + 1 : source.length - feature.start + feature.end + 1;
    const offset = (parentPosition - feature.start + source.length) % source.length;
    if (offset >= span) continue;
    try {
      if (!context && (/\(clipped\)$/.test(feature.name) || /Partial digest-fragment annotation/.test(feature.notes ?? ""))) {
        throw new Error("Parent coding frame unavailable");
      }
      if (dna === undefined) dna = source.sequence!.toUpperCase();
      if (!dna || dna.length !== source.length) throw new Error("A complete template sequence is required.");
      const expectedBase = reverse ? reverseComplement(sequence[position - 1]) : sequence[position - 1];
      if (dna[parentPosition - 1] !== expectedBase) throw new Error("Source bases changed");
      if (feature.strand !== 1 && feature.strand !== -1) throw new Error("Choose a stranded CDS feature.");
      const partial = genBankPartialEnds(source, feature);
      if (partial.unknown) throw new Error("The original CDS boundaries cannot be mapped.");
      const qualifiers = readCdsFrameQualifiers(feature.notes);
      const frame = Number(qualifiers.get("codon_start") ?? 1);
      const codingOffset = (feature.strand === -1 ? span - offset - 1 : offset) - (frame - 1);
      if (codingOffset < 0 || ![1, 2, 3].includes(frame)) throw new Error("Incomplete codon");
      if (unsupportedGenBankCdsQualifier(feature.notes)) throw new Error("Unsupported CDS qualifier");
      if (/\[GenBank (?:multipart )?location:\s*(?:join|order)\s*\(/i.test(feature.notes ?? "")) {
        throw new Error("Multipart CDS locations are not supported for codon mutation.");
      }
      const geneticCode = getGeneticCode(qualifiers.get("transl_table") ?? DEFAULT_SDM_GENETIC_CODE_ID);
      const residue = Math.floor(codingOffset / 3) + 1;
      if (!Number.isSafeInteger(residue) || residue < 1 || span < frame - 1 + residue * 3) {
        throw new Error("Incomplete codon");
      }
      const codonStart = feature.strand === -1 ? span - (frame - 1) - residue * 3 : frame - 1 + (residue - 1) * 3;
      if (codonStart < 0 || codonStart + 3 > span) throw new Error("Incomplete codon");
      const dnaLen = dna.length;
      const baseStart = feature.start - 1 + codonStart;
      const b0 = dna[baseStart % dnaLen];
      const b1 = dna[(baseStart + 1) % dnaLen];
      const b2 = dna[(baseStart + 2) % dnaLen];
      const genomicCodon = b0 + b1 + b2;
      const oldCodon = feature.strand === 1 ? genomicCodon : reverseComplement(genomicCodon);
      if (!/^[ACGT]{3}$/.test(oldCodon)) throw new Error("This codon has unresolved bases.");
      const codonSlot = offset - codonStart;
      const mutGenomic = (codonSlot === 0 ? genomicTo : b0)
        + (codonSlot === 1 ? genomicTo : b1)
        + (codonSlot === 2 ? genomicTo : b2);
      const newCodon = feature.strand === -1 ? reverseComplement(mutGenomic) : mutGenomic;
      if (!/^[ACGT]{3}$/.test(newCodon) || newCodon === oldCodon) throw new Error("Invalid codon edit.");
      const initiator = residue === 1 && frame === 1 && !partial.partial5;
      const oldAminoAcid = initiator && isStartCodon(oldCodon, geneticCode.id)
        ? "M"
        : translateCodon(oldCodon, geneticCode.id);
      if (initiator && oldAminoAcid === "M" && !isStartCodon(newCodon, geneticCode.id)) {
        throw new Error("Start-disrupting edit");
      }
      const newAminoAcid = initiator && isStartCodon(newCodon, geneticCode.id)
        ? "M"
        : translateCodon(newCodon, geneticCode.id);

      const evidence = readFragmentFeatureEvidence(feature, dna);
      let labelledResidue = residue;
      if (evidence) {
        const original = evidence.original;
        const originalLength = original.start <= original.end ? original.end - original.start + 1
          : evidence.parentLength - original.start + original.end + 1;
        const originalFrame = Number(readCdsFrameQualifiers(original.notes).get("codon_start") ?? 1);
        const sourceOffset = original.strand === -1 ? originalLength - evidence.offset - span : evidence.offset;
        if (![1, 2, 3].includes(originalFrame)) throw new Error("Parent coding frame unavailable");
        labelledResidue = Math.floor((codingOffset + frame - originalFrame + sourceOffset) / 3) + 1;
      }
      // Mutating an initiator codon (such as ATG -> ATA/ATC/ATT/GTG/TTG)
      // alters translation initiation efficiency and is non-functional in
      // eukaryotes; never rank it as a silent swap over internal wobble edits.
      const altersStartCodon = initiator && oldCodon !== newCodon;
      const silent = !altersStartCodon && oldAminoAcid === newAminoAcid;
      allSilent &&= silent;
      const oldAa = AMINO_ACID_NAMES[oldAminoAcid] ?? oldAminoAcid;
      const newAa = AMINO_ACID_NAMES[newAminoAcid] ?? newAminoAcid;
      const localPiece = !evidence && /Partial PCR-derived annotation/.test(feature.notes ?? "");
      const label = altersStartCodon
        ? (localPiece
          ? `start-codon change at codon ${residue} of this part's ${feature.name} piece`
          : `start-codon change at ${oldAa}${labelledResidue} in ${feature.name}`)
        : localPiece
          ? `${silent ? `silent, ${oldAa}` : `${oldAa}→${newAa}`} at codon ${residue} of this part's ${feature.name} piece`
          : `${silent ? `silent, ${oldAa}${labelledResidue}` : `${oldAa}${labelledResidue}${newAa}`} in ${feature.name}`;
      effects.push(`${label} (${oldCodon}→${newCodon})`);
    } catch {
      allSilent = false;
      effects.push(`coding effect unresolved in ${feature.name}`);
    }
  }
  return { silent: effects.length > 0 && allSilent, codingEffect: effects.join("; ") || "outside annotated CDS" };
}

export function compareDomesticationProposals(a: DomesticationProposal, b: DomesticationProposal): number {
  return Number(b.silent === true) - Number(a.silent === true) || b.score - a.score || a.position - b.position;
}

export function proposeDomesticationMutations(
  sequence: string,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
  options: DomesticationOptions = {},
): DomesticationProposal[] {
  const upper = normalizeDna(sequence);
  const upperLen = upper.length;
  const topology = options.topology ?? "linear";
  const sites = detectDomesticationSites(upper, enzymeInputs, options);
  const enzymes = enzymeInputs.map(requireTypeIIsEnzyme);
  if (sites.length === 0) return [];
  const siteKey = (site: { enzyme: Enzyme; position: number; strand: 1 | -1 }) =>
    `${site.enzyme.name}-${site.position}-${site.strand}`;
  // Scan the whole sequence, including ignored terminal sites, so a proposal
  // cannot trade its target for a new selected-enzyme site in either strand.
  const originalSites = new Set(findRestrictionSites(upper, enzymes, topology).map(siteKey));
  const maxReco = enzymes.reduce((m, e) => Math.max(m, e.recognition.length), 0);
  const canUseLocalWindow = topology === "linear" || upperLen >= 2 * maxReco - 1;
  const preUpperSourceDna = options.codingContext?.plasmid.sequence?.toUpperCase() ?? upper;
  const proposals: DomesticationProposal[] = [];

  const scanLocalOverlapKeys = (
    localSeq: string,
    winStart: number,
    localPos: number,
  ): Set<string> => {
    const localHits = findRestrictionSites(localSeq, enzymes, "linear");
    const keys = new Set<string>();
    for (let i = 0; i < localHits.length; i++) {
      const hit = localHits[i];
      const hitStart0 = hit.position - 1;
      if (hitStart0 <= localPos && hitStart0 + hit.enzyme.recognition.length - 1 >= localPos) {
        const globalPos1 = topology === "circular"
          ? ((winStart + hitStart0) % upperLen) + 1
          : winStart + hit.position;
        keys.add(`${hit.enzyme.name}-${globalPos1}-${hit.strand}`);
      }
    }
    return keys;
  };

  for (const site of sites) {
    const enzyme = enzymes.find(candidate => candidate.name === site.enzyme)!;
    const start0 = site.position - 1;
    const recoLen = enzyme.recognition.length;
    const candidates: Array<{ proposal: DomesticationProposal; pos0: number; to: string }> = [];

    for (let offset = 0; offset < recoLen; offset++) {
      const rawPos0 = start0 + offset;
      const pos0 = topology === "circular"
        ? rawPos0 % upperLen
        : rawPos0;
      const from = upper[pos0];
      if (!from || (from !== "A" && from !== "C" && from !== "G" && from !== "T")) continue;

      let localWin = "";
      let winStart = 0;
      let localPos = 0;
      let origLocalCount = 0;
      if (canUseLocalWindow) {
        if (topology === "linear") {
          winStart = Math.max(0, pos0 - (maxReco - 1));
          const winEnd = Math.min(upperLen, pos0 + maxReco);
          localWin = upper.slice(winStart, winEnd);
          localPos = pos0 - winStart;
        } else {
          const pad = maxReco - 1;
          winStart = (pos0 - pad + upperLen) % upperLen;
          const winLen = 2 * maxReco - 1;
          if (winStart + winLen <= upperLen) {
            localWin = upper.slice(winStart, winStart + winLen);
          } else {
            localWin = upper.slice(winStart) + upper.slice(0, winStart + winLen - upperLen);
          }
          localPos = pad;
        }
        origLocalCount = scanLocalOverlapKeys(localWin, winStart, localPos).size;
      }

      for (const to of ["A", "C", "G", "T"]) {
        if (to === from) continue;
        let remainingSites: number;
        let precomputedMutatedSequence: string | undefined;

        if (canUseLocalWindow) {
          const mutWin = `${localWin.slice(0, localPos)}${to}${localWin.slice(localPos + 1)}`;
          const mutLocal = scanLocalOverlapKeys(mutWin, winStart, localPos);
          remainingSites = originalSites.size - origLocalCount + mutLocal.size;
          if (remainingSites >= originalSites.size || mutLocal.has(site.id)) continue;
          let createdNew = false;
          for (const key of mutLocal) {
            if (!originalSites.has(key)) {
              createdNew = true;
              break;
            }
          }
          if (createdNew) continue;
        } else {
          precomputedMutatedSequence = mutateAt(upper, pos0, to);
          const mutatedSites = findRestrictionSites(precomputedMutatedSequence, enzymes, topology);
          remainingSites = mutatedSites.length;
          if (remainingSites >= originalSites.size
            || mutatedSites.some((remaining) => siteKey(remaining) === site.id || !originalSites.has(siteKey(remaining)))) continue;
        }

        const mutatedWindow = topology === "circular"
          ? Array.from(
            { length: recoLen },
            (_, windowOffset) => windowOffset === offset ? to : upper[(start0 + windowOffset) % upperLen],
          ).join("")
          : `${upper.slice(start0, pos0)}${to}${upper.slice(pos0 + 1, start0 + recoLen)}`;

        const proposal: DomesticationProposal = {
          siteId: site.id,
          enzyme: enzyme.name,
          position: pos0 + 1,
          from,
          to,
          mutatedRecognitionWindow: mutatedWindow,
          mutatedSequence: precomputedMutatedSequence ?? "",
          remainingSites,
          score: 100 - remainingSites * 10 - offset,
          note: `Disrupts internal ${enzyme.name} site at ${site.position}.`,
          ...domesticationCodingEffect(upper, pos0 + 1, to, options, preUpperSourceDna),
        };
        candidates.push({ proposal, pos0, to });
      }
    }

    candidates.sort((a, b) => compareDomesticationProposals(a.proposal, b.proposal));
    const topTwo = candidates.slice(0, 2);
    for (const entry of topTwo) {
      if (!entry.proposal.mutatedSequence) {
        entry.proposal.mutatedSequence = mutateAt(upper, entry.pos0, entry.to);
      }
      proposals.push(entry.proposal);
    }
  }

  proposals.sort(compareDomesticationProposals);
  return proposals;
}

function estimateDomesticationProposalBaseScans(
  sequenceLength: number,
  sites: readonly DomesticationSite[],
  detectionScanCount = new Set(sites.map((site) => site.enzyme)).size,
): number {
  // Detection and one shared baseline scan cover every selected enzyme.
  let fullSequenceScans = detectionScanCount * 2;
  for (const site of sites) {
    // Every alternate base is checked against the full selected-enzyme set.
    fullSequenceScans += site.recognition.length * 3 * detectionScanCount;
  }
  const estimate = sequenceLength * fullSequenceScans;
  return Number.isSafeInteger(estimate) ? estimate : Number.MAX_SAFE_INTEGER;
}

function domesticationProposalGeneration(
  sequenceLength: number,
  sites: readonly DomesticationSite[],
  detectionScanCount?: number,
): DomesticationProposalGeneration {
  const estimatedBaseScans = estimateDomesticationProposalBaseScans(sequenceLength, sites, detectionScanCount);
  return {
    status: estimatedBaseScans <= MAX_EAGER_DOMESTICATION_PROPOSAL_BASE_SCANS
      ? "complete"
      : "skipped-work-limit",
    estimatedBaseScans,
    baseScanLimit: MAX_EAGER_DOMESTICATION_PROPOSAL_BASE_SCANS,
  };
}

function domesticationProposalLimitWarning(plan: DomesticationPlan): string | undefined {
  const generation = plan.proposalGeneration;
  if (generation?.status !== "skipped-work-limit") return undefined;
  return `Mutation proposals were not generated because estimated scan work (${generation.estimatedBaseScans} base-scans) exceeds the ${generation.baseScanLimit} base-scan safety limit. All internal Type IIS sites are still reported and block assembly.`;
}

export function buildDomesticationPlan(
  sequence: string,
  enzymeInputs: readonly TypeIIsInput[] = ["BsaI"],
  options: DomesticationOptions = {},
): DomesticationPlan {
  const normalized = normalizeDna(sequence);
  const sites = detectDomesticationSites(normalized, enzymeInputs, options);
  const safety = analyzeGoldenGateSequenceSafety(normalized, enzymeInputs, options);
  const proposalGeneration = domesticationProposalGeneration(normalized.length, sites, enzymeInputs.length);
  const proposals = proposalGeneration.status === "complete"
    ? proposeDomesticationMutations(normalized, enzymeInputs, options)
    : [];
  return {
    required: sites.length > 0 || safety.indeterminateSites.length > 0 || safety.invalidCharacters.length > 0,
    sites,
    indeterminateSites: safety.indeterminateSites,
    ambiguousBaseCount: safety.ambiguousBaseCount,
    ambiguityCodes: safety.ambiguityCodes,
    invalidCharacters: safety.invalidCharacters,
    proposals,
    proposalGeneration,
  };
}

/**
 * Resolve and validate one part's incoming fusion-site ownership.
 *
 * The core sequence is never modified here. An embedded overlap is accepted
 * only when the declared number of leading core bases exactly equals the same
 * length suffix of the fusion site. This makes the canonical AATG/ATG CDS
 * boundary explicit (`overlapLength: 3`) and rejects every mismatch instead
 * of silently trimming biological sequence.
 */
export function resolveGoldenGateFusionSiteContract(
  part: GoldenGatePartInput,
  defaultOwnership: GoldenGateFusionSiteOwnership = GOLDEN_GATE_FUSION_SITE_OWNERSHIP,
): GoldenGateFusionSiteContract {
  const ownership = part.fusionSiteOwnership ?? defaultOwnership;
  if (ownership !== "junction" && ownership !== "embedded") {
    throw new Error(
      `Part "${part.name}" has unknown Golden Gate fusion-site ownership "${String(ownership)}".`,
    );
  }
  const fusionSite = normalizeOverhang(part.fivePrimeOverhang);
  const core = normalizeDna(part.sequence);
  const rawOverlap = part.fusionSiteOverlapLength;
  if (rawOverlap !== undefined && (!Number.isInteger(rawOverlap) || rawOverlap < 0)) {
    throw new Error(`Part "${part.name}" fusion-site overlap length must be a non-negative integer.`);
  }
  if (ownership === "junction") {
    if ((rawOverlap ?? 0) !== 0) {
      throw new Error(
        `Part "${part.name}" declares junction-owned fusion bases but also requests a ${rawOverlap}-bp core overlap.`,
      );
    }
    return {
      ownership,
      fusionSite,
      overlapLength: 0,
      overlappingCorePrefix: "",
      insertedSequence: fusionSite,
    };
  }

  const overlapLength = rawOverlap ?? fusionSite.length;
  if (overlapLength < 1 || overlapLength > fusionSite.length) {
    throw new Error(
      `Part "${part.name}" embedded fusion-site overlap must be between 1 and ${fusionSite.length} bp.`,
    );
  }
  if (core.length < overlapLength) {
    throw new Error(
      `Part "${part.name}" is only ${core.length} bp and cannot own a ${overlapLength}-bp incoming fusion-site overlap.`,
    );
  }
  const expectedPrefix = fusionSite.slice(fusionSite.length - overlapLength);
  const actualPrefix = core.slice(0, overlapLength);
  if (actualPrefix !== expectedPrefix) {
    throw new Error(
      `Part "${part.name}" declares a ${overlapLength}-bp embedded ${fusionSite} fusion-site overlap, but its core starts ${actualPrefix || "with no bases"} instead of ${expectedPrefix}. No source bases were trimmed; correct the range or ownership contract.`,
    );
  }
  return {
    ownership,
    fusionSite,
    overlapLength,
    overlappingCorePrefix: actualPrefix,
    insertedSequence: fusionSite.slice(0, fusionSite.length - overlapLength),
  };
}

function summarizeFusionSiteOwnership(
  contracts: readonly GoldenGateFusionSiteContract[],
): GoldenGatePredictedFusionSiteOwnership {
  if (contracts.every((contract) => contract.overlapLength === 0)) return "junction";
  if (contracts.every((contract) => contract.insertedSequence.length === 0)) return "embedded";
  return "mixed";
}

function validateGoldenGateSourceSequence(part: GoldenGatePartInput, index: number): GoldenGateFusionSiteValidationIssue | null {
  return normalizeDna(part.sequence).length > 0 ? null : {
    partId: partId(part, index), partName: part.name, code: "empty-sequence",
    message: `${part.name}: source sequence is empty. Add a sequence before assembling.`,
  };
}

export function planGoldenGateAssembly(
  inputParts: readonly GoldenGatePartInput[],
  options: GoldenGateAssemblyOptions = {},
): GoldenGateAssemblyPlan {
  for (const part of inputParts) assertNoMultipartTransform(part);
  const enzyme = requireTypeIIsEnzyme(options.enzyme ?? "BsaI");
  const circular = options.circular ?? true;
  const level = normalizeGoldenGateLevel(options.level, "custom");
  const overhangLengthIssue = overhangLengthOverrideIssue(enzyme, options.overhangLength);
  // Keep the validation pass deterministic even when an API caller supplied a
  // malformed override. The returned plan carries the actionable issue while
  // the checker still receives a safe integer length instead of NaN/decimal.
  const overhangLength = overhangLengthIssue
    ? enzymeOverhangLength(enzyme)
    : options.overhangLength ?? enzymeOverhangLength(enzyme);
  const parts: GoldenGateDesignedFragment[] = inputParts.map((part, index) => {
    const id = partId(part, index);
    return {
      ...part,
      id,
      sequence: normalizeDna(part.sequence),
      fivePrimeOverhang: normalizeOverhang(part.fivePrimeOverhang),
      threePrimeOverhang: normalizeOverhang(part.threePrimeOverhang),
      fusionSiteOwnership: part.fusionSiteOwnership ?? options.fusionSiteOwnership,
      level: normalizeGoldenGateLevel(part.level, level),
    };
  });
  const fusionSiteIssues = parts.flatMap((part, index) => [
    validateGoldenGateSourceSequence(part, index),
    validateGoldenBraidFusionSiteRepair(part, index),
    validateGoldenBraidPreparedBackbone(part, index, enzyme),
  ].filter((issue): issue is GoldenGateFusionSiteValidationIssue => issue !== null));

  const validation = validateGoldenGateOverhangs(parts, {
    overhangLength,
    circular,
  });

  const canGeneratePrimers = validation.fragmentErrors.length === 0
    && fusionSiteIssues.length === 0
    && !overhangLengthIssue;
  const primers = canGeneratePrimers
    ? parts.map((part, index) => {
      const generate = () => {
        const pair = generateGoldenGatePrimers(part, enzyme, {
          annealLength: options.primerAnnealLength,
          targetTm: options.primerTargetTm,
          spacer: options.primerSpacer,
        });
        // A positional part identity survives draft reopen and disambiguates
        // repeated aliases. Keep it in one FASTA token for ordering tools.
        const prefix = `F${index + 1}_${part.name.trim().replace(/[\s>|`]+/g, "_")}`;
        pair.forward.name = `${prefix}_F`;
        pair.reverse.name = `${prefix}_R`;
        return pair;
      };
      if (!options.previewCache) return generate();
      const key = JSON.stringify([
        "primers", index, enzyme.name, part.id, part.name, part.fivePrimeOverhang,
        part.threePrimeOverhang, part.fusionSiteOwnership,
        part.fusionSiteOverlapLength, options.primerAnnealLength, options.primerTargetTm,
        options.primerSpacer,
      ]);
      return structuredClone(options.previewCache.getOrCompute(part.sequence, key, generate));
    })
    : [];
  for (let i = 0; i < parts.length; i++) parts[i].primers = primers[i];

  const predictedConstruct = predictGoldenGateConstruct(parts, {
    name: options.constructName,
    topology: options.topology ?? (circular ? "circular" : "linear"),
    fusionSiteOwnership: options.fusionSiteOwnership,
  });

  const domesticationSites: DomesticationPlan = options.detectDomestication === false
    ? { required: false, sites: [], productRecutSites: [], proposals: [] }
    : (() => {
      const detectedByPart = parts.map((part) => ({
        part,
        sites: options.previewCache?.getOrCompute(part.sequence, `sites:${enzyme.name}:linear`, () =>
          detectDomesticationSites(part.sequence, [enzyme], { topology: "linear" }))
          ?? detectDomesticationSites(part.sequence, [enzyme], { topology: "linear" }),
        safety: options.previewCache?.getOrCompute(part.sequence, `safety:${enzyme.name}:linear`, () =>
          analyzeGoldenGateSequenceSafety(part.sequence, [enzyme], { topology: "linear" }))
          ?? analyzeGoldenGateSequenceSafety(part.sequence, [enzyme], { topology: "linear" }),
      }));
      const estimatedBaseScans = detectedByPart.reduce((total, entry) => {
        const next = estimateDomesticationProposalBaseScans(entry.part.sequence.length, entry.sites, 1);
        return next >= Number.MAX_SAFE_INTEGER - total ? Number.MAX_SAFE_INTEGER : total + next;
      }, 0);
      const proposalGeneration: DomesticationProposalGeneration = {
        status: estimatedBaseScans <= MAX_EAGER_DOMESTICATION_PROPOSAL_BASE_SCANS
          ? "complete"
          : "skipped-work-limit",
        estimatedBaseScans,
        baseScanLimit: MAX_EAGER_DOMESTICATION_PROPOSAL_BASE_SCANS,
      };
      const sites = detectedByPart.flatMap(({ part, sites: partSites }) =>
        partSites.map((site) => ({ ...site, id: `${part.id}:${site.id}` })),
      );
      const indeterminateSites = detectedByPart.flatMap(({ part, safety }) =>
        safety.indeterminateSites.map((site) => ({
          ...site,
          id: `${part.id}:${site.id}`,
          partId: part.id,
        })),
      );
      const ambiguousBaseCount = detectedByPart.reduce(
        (total, entry) => total + entry.safety.ambiguousBaseCount,
        0,
      );
      const ambiguityCodes = [...new Set(detectedByPart.flatMap((entry) => entry.safety.ambiguityCodes))].sort();
      const invalidCharacters = [...new Set(detectedByPart.flatMap((entry) => entry.safety.invalidCharacters))].sort();
      const proposals = proposalGeneration.status === "complete"
        ? parts.flatMap((part) =>
          proposeDomesticationMutations(part.sequence, [enzyme], {
            topology: "linear", features: part.features, codingContext: part.domesticationContext,
          })
            .map((proposal) => ({ ...proposal, siteId: `${part.id}:${proposal.siteId}` })),
        )
        : [];
      const productRecutSites = findGoldenGateProductRecutSites(
        predictedConstruct,
        [enzyme],
      );
      return {
        required: sites.length > 0
          || indeterminateSites.length > 0
          || productRecutSites.length > 0
          || invalidCharacters.length > 0,
        sites,
        indeterminateSites,
        ambiguousBaseCount,
        ambiguityCodes,
        invalidCharacters,
        productRecutSites,
        proposals,
        proposalGeneration,
      };
    })();

  const graph = buildGoldenGateGraph({
    enzyme,
    parts,
    primers,
    predictedConstruct,
    domestication: domesticationSites,
  });

  const warnings = [...validation.warnings];
  if (overhangLengthIssue) warnings.push(overhangLengthIssue);
  if (!canGeneratePrimers) {
    warnings.push("Primer generation skipped until Golden Gate overhangs are valid.");
  }
  if (domesticationSites.sites.length > 0) {
    warnings.push(`${domesticationSites.sites.length} internal ${enzyme.name} site(s) require domestication.`);
  }
  if ((domesticationSites.indeterminateSites?.length ?? 0) > 0) {
    warnings.push(
      `${domesticationSites.indeterminateSites!.length} possible ${enzyme.name} recognition site(s) depend on unresolved IUPAC bases; resolve the source sequence before assembly.`,
    );
  }
  if ((domesticationSites.ambiguousBaseCount ?? 0) > 0) {
    warnings.push(
      `${domesticationSites.ambiguousBaseCount} unresolved IUPAC base(s) (${domesticationSites.ambiguityCodes?.join(", ") || "unknown"}) require design QC.`,
    );
  }
  if ((domesticationSites.invalidCharacters?.length ?? 0) > 0) {
    warnings.push(`Invalid DNA character(s): ${domesticationSites.invalidCharacters!.join(", ")}.`);
  }
  if ((domesticationSites.productRecutSites?.length ?? 0) > 0) {
    const possibleCount = domesticationSites.productRecutSites!
      .filter((site) => site.certainty === "possible").length;
    warnings.push(
      possibleCount > 0
        ? `${domesticationSites.productRecutSites!.length} definite or possible ${enzyme.name} recognition site(s) cross predicted fusion junctions (${possibleCount} depend on unresolved IUPAC bases); resolve the sequence or redesign the boundary.`
        : `${domesticationSites.productRecutSites!.length} ${enzyme.name} recognition site(s) are created across predicted fusion junctions; redesign the fusion site or adjacent core boundary.`,
    );
  }
  const proposalLimitWarning = domesticationProposalLimitWarning(domesticationSites);
  if (proposalLimitWarning) warnings.push(proposalLimitWarning);
  for (const issue of fusionSiteIssues) warnings.push(issue.message);

  return {
    ok: validation.ok
      && !domesticationSites.required
      && fusionSiteIssues.length === 0
      && !overhangLengthIssue,
    enzyme: enzyme.name,
    level,
    parts,
    validation,
    domestication: domesticationSites,
    fusionSiteIssues,
    primers,
    predictedConstruct,
    graph,
    warnings,
  };
}

export function buildGoldenGateGraph(input: {
  enzyme: Enzyme;
  parts: readonly GoldenGateDesignedFragment[];
  primers?: readonly GoldenGatePrimerPair[];
  predictedConstruct: GoldenGatePredictedConstruct;
  domestication?: DomesticationPlan;
}): GoldenGateGraph {
  const nodes: GoldenGateGraphNode[] = [
    {
      id: `enzyme:${input.enzyme.name}`,
      kind: "enzyme",
      label: input.enzyme.name,
      metadata: {
        recognition: input.enzyme.recognition,
        overhangLength: input.enzyme.typeIIs?.overhangLength ?? null,
      },
    },
    {
      id: "construct:predicted",
      kind: "construct",
      label: input.predictedConstruct.plasmid.name,
      metadata: {
        length: input.predictedConstruct.sequence.length,
        topology: input.predictedConstruct.plasmid.topology,
      },
    },
  ];
  const edges: GoldenGateGraphEdge[] = [
    {
      id: `edge:enzyme:${input.enzyme.name}:construct`,
      source: `enzyme:${input.enzyme.name}`,
      target: "construct:predicted",
      kind: "uses",
    },
  ];

  for (const part of input.parts) {
    nodes.push({
      id: `part:${part.id}`,
      kind: "part",
      label: part.name,
      metadata: {
        length: normalizeDna(part.sequence).length,
        fivePrimeOverhang: normalizeOverhang(part.fivePrimeOverhang),
        threePrimeOverhang: normalizeOverhang(part.threePrimeOverhang),
        level: String(part.level ?? "custom"),
        role: String(part.role ?? "custom"),
      },
    });
    edges.push({
      id: `edge:part:${part.id}:construct`,
      source: `part:${part.id}`,
      target: "construct:predicted",
      kind: "contributes",
    });
  }

  for (const junction of input.predictedConstruct.junctions) {
    const id = `junction:${junction.index}`;
    nodes.push({
      id,
      kind: "junction",
      label: junction.overhang,
      metadata: { position: junction.position, overhang: junction.overhang },
    });
    edges.push({
      id: `edge:${junction.upstreamPartId}:junction:${junction.index}`,
      source: `part:${junction.upstreamPartId}`,
      target: id,
      kind: "joins",
    });
    edges.push({
      id: `edge:junction:${junction.index}:${junction.downstreamPartId}`,
      source: id,
      target: `part:${junction.downstreamPartId}`,
      kind: "joins",
    });
  }

  for (const pair of input.primers ?? []) {
    for (const primer of [pair.forward, pair.reverse]) {
      const id = `primer:${pair.partId}:${primer.direction}`;
      nodes.push({
        id,
        kind: "primer",
        label: primer.name,
        metadata: {
          length: primer.sequence.length,
          tailLength: primer.tail.length,
          declaredOverhang: primer.declaredOverhang,
        },
      });
      edges.push({
        id: `edge:${id}:part:${pair.partId}`,
        source: id,
        target: `part:${pair.partId}`,
        kind: "amplifies",
      });
    }
  }

  const flaggedSites: Array<{
    site: DomesticationSite | GoldenGateProductRecutSite;
    origin: "source-core" | "junction-created";
  }> = [
    ...(input.domestication?.sites ?? []).map((site) => ({
      site,
      origin: "source-core" as const,
    })),
    ...(input.domestication?.productRecutSites ?? []).map((site) => ({
      site,
      origin: "junction-created" as const,
    })),
  ];
  for (const { site, origin } of flaggedSites) {
    const id = `domestication:${site.id}`;
    nodes.push({
      id,
      kind: "domestication",
      label: `${site.enzyme} @ ${site.position}`,
      metadata: {
        enzyme: site.enzyme,
        position: site.position,
        strand: site.strand,
        origin,
        ...(origin === "junction-created"
          ? { certainty: (site as GoldenGateProductRecutSite).certainty ?? "definite" }
          : {}),
        ...(origin === "junction-created"
          ? {
            junctionIndexes: (site as GoldenGateProductRecutSite).junctionIndexes.join(","),
            junctionOverhangs: (site as GoldenGateProductRecutSite).junctionOverhangs.join(","),
            partIds: (site as GoldenGateProductRecutSite).partIds.join(","),
          }
          : {}),
      },
    });
    edges.push({
      id: `edge:${id}:construct`,
      source: id,
      target: "construct:predicted",
      kind: "flags",
    });
  }

  return { nodes, edges };
}

function candidateOverhangAt(sequence: string, position: number, length: number): string {
  return sequence.slice(position, position + length);
}

function scoreBreakpointCandidate(
  overhang: string,
  expectedLength: number,
  distanceFromIdeal: number,
  selected: readonly string[],
  reserved: readonly string[],
): number {
  const score = scoreGoldenGateOverhang(overhang, expectedLength);
  if (!score.valid) return -Infinity;
  let value = score.score - distanceFromIdeal * 0.75;
  const all = [...selected, ...reserved].map(normalizeOverhang);
  if (all.includes(score.sequence)) value -= 45;
  if (all.includes(score.reverseComplement) && score.reverseComplement !== score.sequence) value -= 30;
  return value;
}

export function planSplitSet(sequence: string, options: SplitSetOptions): SplitSetPlan {
  const upper = normalizeDna(sequence);
  const sequenceLength = upper.length;
  const maxFragments = options.maxFragments ?? 20;
  const fragmentCount = options.fragmentCount;
  const enzyme = requireTypeIIsEnzyme(options.enzyme ?? "BsaI");
  const overhangLength = options.overhangLength ?? enzyme.typeIIs!.overhangLength;
  const minFragmentLength = options.minFragmentLength ?? Math.max(20, overhangLength + 4);
  const searchWindow = options.searchWindow ?? 24;
  const warnings: string[] = [];
  const fusionSiteOwnership = "embedded" as const;

  const optionError = [
    integerOptionError(maxFragments, "maxFragments", 1),
    integerOptionError(overhangLength, "overhangLength", 1),
    integerOptionError(minFragmentLength, "minFragmentLength", 1),
    integerOptionError(searchWindow, "searchWindow", 0),
  ].find((error): error is string => error !== null);
  if (optionError) {
    return {
      ok: false,
      error: optionError,
      sequenceLength,
      fragmentCount,
      breakpoints: [],
      fragments: [],
      fusionSiteOwnership,
      score: 0,
      warnings,
    };
  }

  if (fragmentCount < 1 || !Number.isInteger(fragmentCount)) {
    return { ok: false, error: "fragmentCount must be a positive integer.", sequenceLength, fragmentCount, breakpoints: [], fragments: [], fusionSiteOwnership, score: 0, warnings };
  }
  if (fragmentCount > maxFragments) {
    return {
      ok: false,
      error: `SplitSet supports at most ${maxFragments} fragments by default (got ${fragmentCount}).`,
      sequenceLength,
      fragmentCount,
      breakpoints: [],
      fragments: [],
      fusionSiteOwnership,
      score: 0,
      warnings,
    };
  }
  if (sequenceLength === 0) {
    return { ok: false, error: "Cannot split an empty sequence.", sequenceLength, fragmentCount, breakpoints: [], fragments: [], fusionSiteOwnership, score: 0, warnings };
  }
  if (fragmentCount > 1 && sequenceLength < fragmentCount * minFragmentLength) {
    return {
      ok: false,
      error: `Sequence is too short for ${fragmentCount} fragments with minimum ${minFragmentLength} bp each.`,
      sequenceLength,
      fragmentCount,
      breakpoints: [],
      fragments: [],
      fusionSiteOwnership,
      score: 0,
      warnings,
    };
  }

  const leftOverhang = normalizeOverhang(options.leftOverhang ?? "GGAG");
  const rightOverhang = normalizeOverhang(options.rightOverhang ?? "CGCT");
  const reserved = [...(options.reservedOverhangs ?? []), leftOverhang, rightOverhang].map(normalizeOverhang);
  const breakpoints: SplitSetBreakpoint[] = [];
  const selectedOverhangs: string[] = [];
  let previous = 0;

  for (let i = 1; i < fragmentCount; i++) {
    const ideal = Math.round((sequenceLength * i) / fragmentCount);
    const minPos = Math.max(previous + minFragmentLength, ideal - searchWindow);
    const maxRemaining = (fragmentCount - i) * minFragmentLength;
    const maxPos = Math.min(sequenceLength - maxRemaining, ideal + searchWindow, sequenceLength - overhangLength);
    let best: SplitSetBreakpoint | null = null;

    for (let pos = minPos; pos <= maxPos; pos++) {
      const overhang = candidateOverhangAt(upper, pos, overhangLength);
      const value = scoreBreakpointCandidate(overhang, overhangLength, Math.abs(pos - ideal), selectedOverhangs, reserved);
      if (!Number.isFinite(value)) continue;
      if (!best || value > best.score) {
        best = {
          index: i,
          position: pos,
          overhang,
          score: Math.round(value),
          distanceFromIdeal: Math.abs(pos - ideal),
        };
      }
    }

    if (!best) {
      return {
        ok: false,
        error: `No valid ${overhangLength}-bp overhang found near breakpoint ${i}.`,
        sequenceLength,
        fragmentCount,
        breakpoints,
        fragments: [],
        fusionSiteOwnership,
        score: 0,
        warnings,
      };
    }

    breakpoints.push(best);
    selectedOverhangs.push(best.overhang);
    previous = best.position;
  }

  const fragments: GoldenGateDesignedFragment[] = [];
  const cuts = [0, ...breakpoints.map((b) => b.position), sequenceLength];
  const namePrefix = options.namePrefix ?? "SplitSet";
  for (let i = 0; i < fragmentCount; i++) {
    const start = cuts[i];
    const end = cuts[i + 1];
    fragments.push({
      id: `split-${i + 1}`,
      name: `${namePrefix} ${i + 1}`,
      sequence: upper.slice(start, end),
      start: start + 1,
      end,
      fivePrimeOverhang: i === 0 ? leftOverhang : breakpoints[i - 1].overhang,
      threePrimeOverhang: i === fragmentCount - 1 ? rightOverhang : breakpoints[i].overhang,
      fusionSiteOwnership: i === 0 ? "junction" : "embedded",
      ...(i === 0 ? {} : { fusionSiteOverlapLength: overhangLength }),
      role: "insert",
      level: normalizeGoldenGateLevel(options.level, "split"),
    });
  }

  const validation = validateGoldenGateOverhangs(fragments, {
    overhangLength,
    circular: false,
  });
  if (!validation.ok) warnings.push(validation.message);

  const predictedConstruct = predictGoldenGateConstruct(fragments, {
    name: `${namePrefix} predicted construct`,
    topology: "linear",
  });
  const graph = buildGoldenGateGraph({
    enzyme,
    parts: fragments,
    predictedConstruct,
  });

  const score = breakpoints.length > 0
    ? Math.round(breakpoints.reduce((sum, bp) => sum + bp.score, 0) / breakpoints.length)
    : 100;

  return {
    ok: validation.ok,
    sequenceLength,
    fragmentCount,
    breakpoints,
    fragments,
    fusionSiteOwnership,
    validation,
    graph,
    score,
    warnings,
  };
}

export function designGoldenBraidTranscriptionUnit(
  parts: readonly Omit<GoldenGatePartInput, "fivePrimeOverhang" | "threePrimeOverhang">[],
  options: Omit<GoldenGateAssemblyOptions, "enzyme" | "level"> = {},
): GoldenGateAssemblyPlan {
  const assigned = assignGoldenBraidOverhangs(parts, { level: "alpha" });
  return planGoldenGateAssembly(assigned, {
    ...options,
    enzyme: "BsaI",
    level: "alpha",
    circular: options.circular ?? false,
  });
}

const DEFAULT_OVERHANG_POOL = [
  "GGAG",
  "AATG",
  "AGGT",
  "GCTT",
  "CGCT",
  "TGCC",
  "ACTA",
  "CAGA",
  "TCCA",
  "GCAA",
  "ATCC",
  "CCAT",
  "TACG",
  "GTGA",
  "CACT",
  "AGCA",
  "TCAG",
  "GATG",
  "CTAC",
  "ACGA",
  "TGTA",
  "CCTG",
  "ATGC",
  "GACT",
];

function enzymeForOperation(input?: TypeIIsInput): Enzyme {
  const enzyme = requireTypeIIsEnzyme(input ?? "BsaI");
  if (!supportsGoldenGatePrimerTail(enzyme)) {
    throw new Error(
      `${enzyme.name} is available for digest analysis but is not supported by the Golden Gate primer-tail model; ` +
      "choose a downstream-cutting enzyme that produces a 5′ overhang.",
    );
  }
  return enzyme;
}

function enzymeOverhangLength(enzyme: Enzyme): number {
  return enzyme.typeIIs?.overhangLength ?? Math.abs(enzyme.overhang);
}

function supportsGoldenGatePrimerTail(enzyme: Enzyme): boolean {
  if (!enzyme.typeIIs || enzyme.typeIIs.overhangSide !== "5prime") return false;
  return resolveTypeIIsCutOffsets(enzyme.typeIIs).topCutOffset >= 0;
}

function overhangLengthOverrideIssue(enzyme: Enzyme, requested?: number): string | null {
  const expected = enzymeOverhangLength(enzyme);
  if (requested === undefined) return null;
  const optionError = integerOptionError(requested, "overhangLength", 1);
  if (optionError) return optionError;
  if (requested === expected) return null;
  return `${enzyme.name} produces ${expected}-bp overhangs; overhangLength ${requested} is not compatible with this enzyme.`;
}

function explicitFive(part: GoldenGateOperationPart): string | undefined {
  return part.fivePrimeOverhang ?? part.fivePrime;
}

function explicitThree(part: GoldenGateOperationPart): string | undefined {
  return part.threePrimeOverhang ?? part.threePrime;
}

function operationPartSequence(part: GoldenGateOperationPart): string {
  return part.sequence ?? part.coreSequence ?? "";
}

function operationPartId(part: GoldenGateOperationPart, fallback: string): string {
  return part.id ?? part.partId ?? fallback;
}

function coerceOperationParts(
  parts: readonly GoldenGateOperationPart[],
  options: {
    mode?: "default" | "golden-braid";
    circular?: boolean;
    preserveExisting?: boolean;
    level?: string;
  } = {},
): GoldenGatePartInput[] {
  const circular = options.circular ?? true;
  const preserveExisting = options.preserveExisting ?? true;

  if (options.mode === "golden-braid") {
    return parts.map((part, index) => {
      const roleKey = String(part.role ?? "custom").toLowerCase();
      const templated = GOLDEN_BRAID_ROLE_OVERHANGS[roleKey];
      const five = preserveExisting && explicitFive(part) ? explicitFive(part)! : templated?.fivePrime;
      const three = preserveExisting && explicitThree(part) ? explicitThree(part)! : templated?.threePrime;
      if (!five || !three) {
        throw new Error(`No GoldenBraid overhang template for part ${index + 1} (${part.role ?? "custom"}).`);
      }
      return {
        id: operationPartId(part, `part-${index + 1}`),
        name: part.name ?? `Part ${index + 1}`,
        sequence: operationPartSequence(part),
        sourcePath: part.sourcePath,
        sourceNoteName: part.sourceNoteName,
        sourceRange: part.sourceRange,
        domesticationContext: part.domesticationContext,
        fivePrimeOverhang: five,
        threePrimeOverhang: three,
        fusionSiteOwnership: part.fusionSiteOwnership,
        fusionSiteOverlapLength: part.fusionSiteOverlapLength,
        fusionSiteRepair: part.fusionSiteRepair,
        preparedDigest: part.preparedDigest,
        role: part.role,
        level: normalizeGoldenGateLevel(options.level ?? part.level, "alpha"),
        features: part.features,
      };
    });
  }

  return parts.map((part, index) => {
    const next = DEFAULT_OVERHANG_POOL[index + 1] ?? DEFAULT_OVERHANG_POOL[(index + 1) % DEFAULT_OVERHANG_POOL.length];
    const fiveDefault = index === 0
      ? DEFAULT_OVERHANG_POOL[0]
      : DEFAULT_OVERHANG_POOL[index] ?? DEFAULT_OVERHANG_POOL[index % DEFAULT_OVERHANG_POOL.length];
    const threeDefault = index === parts.length - 1 && circular
      ? DEFAULT_OVERHANG_POOL[0]
      : next;
    return {
      id: operationPartId(part, `part-${index + 1}`),
      name: part.name ?? `Part ${index + 1}`,
      sequence: operationPartSequence(part),
      sourcePath: part.sourcePath,
      sourceNoteName: part.sourceNoteName,
      sourceRange: part.sourceRange,
      domesticationContext: part.domesticationContext,
      fivePrimeOverhang: preserveExisting && explicitFive(part) ? explicitFive(part)! : fiveDefault,
      threePrimeOverhang: preserveExisting && explicitThree(part) ? explicitThree(part)! : threeDefault,
      fusionSiteOwnership: part.fusionSiteOwnership,
      fusionSiteOverlapLength: part.fusionSiteOverlapLength,
      fusionSiteRepair: part.fusionSiteRepair,
      preparedDigest: part.preparedDigest,
      role: part.role,
      level: normalizeGoldenGateLevel(part.level ?? options.level, "custom"),
      features: part.features,
    };
  });
}

function productRecutIssue(site: GoldenGateProductRecutSite): string {
  const boundary = site.junctionIndexes.length > 0
    ? site.junctionIndexes.map((index) => `junction ${index + 1}`).join(", ")
    : "a product boundary";
  if (site.certainty === "possible") {
    return `Predicted product may create ${site.enzyme} site ${site.sourceWindow} at ${site.position} across ${boundary} after resolving IUPAC base(s); resolve the sequence or redesign the fusion boundary.`;
  }
  return `Predicted product creates ${site.enzyme} site ${site.recognition} at ${site.position} across ${boundary}; redesign the fusion site or adjacent core boundary.`;
}

function validationIssues(
  result: GoldenGateOverhangValidation,
  internalSites: readonly DomesticationSite[],
  productRecutSites: readonly GoldenGateProductRecutSite[] = [],
  indeterminateSites: readonly GoldenGateIndeterminateTypeIIsSite[] = [],
  fusionSiteIssues: readonly GoldenGateFusionSiteValidationIssue[] = [],
): string[] {
  const issues: string[] = [];
  for (const error of result.fragmentErrors) {
    issues.push(`${error.partId} ${error.field}: ${error.error}`);
  }
  for (const junction of result.junctions) {
    if (!junction.ok) {
      issues.push(`Junction ${junction.index + 1}: ${junction.reason ?? "overhang mismatch"}.`);
    }
  }
  for (const dup of result.duplicates) issues.push(`Duplicate junction overhang: ${dup}.`);
  for (const conflict of result.reverseComplementConflicts) {
    issues.push(`Reverse-complement overhang conflict: ${conflict.overhang}/${conflict.reverseComplement}.`);
  }
  for (const site of internalSites) {
    issues.push(`Internal ${site.enzyme} site at ${site.position}.`);
  }
  for (const site of indeterminateSites) {
    issues.push(
      `Possible ${site.enzyme} site ${site.sourceWindow} at ${site.position} depends on unresolved IUPAC base(s); resolve the source sequence.`,
    );
  }
  for (const site of productRecutSites) issues.push(productRecutIssue(site));
  for (const issue of fusionSiteIssues) issues.push(issue.message);
  return issues;
}

interface ResolvedGoldenGatePlannerSource {
  plan?: GoldenGateAssemblyPlan;
  splitSet?: SplitSetPlan;
  parts: readonly GoldenGatePartInput[];
  validation?: GoldenGateOverhangValidation;
  graph?: GoldenGateGraph;
  domestication?: DomesticationPlan;
  enzyme?: string;
  level?: string;
  topology?: Topology;
  ok: boolean;
  refusal?: string;
  warnings: string[];
  sequenceLength: number;
  mode: GoldenGatePlannerMode;
}

function isPlannerPartsArray(value: GoldenGatePlannerOverviewSource): value is readonly GoldenGateOperationPart[] {
  return Array.isArray(value);
}

function isGoldenGateAssemblyPlan(value: GoldenGatePlannerOverviewSource): value is GoldenGateAssemblyPlan {
  return !Array.isArray(value) &&
    typeof value === "object" &&
    value !== null &&
    "predictedConstruct" in value &&
    "validation" in value &&
    "domestication" in value &&
    "parts" in value;
}

function isSplitSetPlan(value: GoldenGatePlannerOverviewSource): value is SplitSetPlan {
  return !Array.isArray(value) &&
    typeof value === "object" &&
    value !== null &&
    "breakpoints" in value &&
    "fragmentCount" in value &&
    "sequenceLength" in value &&
    "fragments" in value;
}

function plannerModeFromHint(mode?: "default" | "golden-braid"): GoldenGatePlannerMode | undefined {
  if (mode === "golden-braid") return "golden-braid";
  if (mode === "default") return "golden-gate";
  return undefined;
}

function matchesGoldenBraidTemplate(part: GoldenGatePartInput): boolean {
  const role = String(part.role ?? "").toLowerCase();
  const expected = GOLDEN_BRAID_ROLE_OVERHANGS[role];
  return !!expected &&
    normalizeOverhang(part.fivePrimeOverhang) === expected.fivePrime &&
    normalizeOverhang(part.threePrimeOverhang) === expected.threePrime;
}

function inferPlannerMode(
  parts: readonly GoldenGatePartInput[],
  level: string | undefined,
  hint?: "default" | "golden-braid",
): GoldenGatePlannerMode {
  const hinted = plannerModeFromHint(hint);
  if (hinted) return hinted;

  const levelKey = String(level ?? "").toLowerCase();
  const goldenBraidLevels = new Set(GOLDEN_BRAID_LEVELS.map((entry) => entry.id));
  if (goldenBraidLevels.has(levelKey as GoldenGatePartLevel)) return "golden-braid";
  if (parts.some((part) => goldenBraidLevels.has(String(part.level ?? "").toLowerCase() as GoldenGatePartLevel))) {
    return "golden-braid";
  }
  if (parts.length > 0 && parts.every(matchesGoldenBraidTemplate)) return "golden-braid";
  return "golden-gate";
}

function planFromOverviewParts(
  parts: readonly GoldenGateOperationPart[],
  options: GoldenGatePlannerOverviewBuildOptions,
): GoldenGateAssemblyPlan {
  const enzyme = requireTypeIIsEnzyme(options.enzyme ?? "BsaI");
  const circular = options.circular ?? true;
  const level = options.level ?? (options.mode === "golden-braid" ? "alpha" : "custom");
  const coerced = coerceOperationParts(parts, {
    mode: options.mode,
    circular,
    preserveExisting: options.preserveExisting,
    level,
  });
  const designed: GoldenGateDesignedFragment[] = coerced.map((part, index) => ({
    ...part,
    id: partId(part, index),
    sequence: normalizeDna(part.sequence),
    fivePrimeOverhang: normalizeOverhang(part.fivePrimeOverhang),
    threePrimeOverhang: normalizeOverhang(part.threePrimeOverhang),
    level: part.level ?? level,
  }));
  const validation = validateGoldenGateOverhangs(designed, {
    overhangLength: enzyme.typeIIs!.overhangLength,
    circular,
  });

  if (validation.fragmentErrors.length > 0) {
    const fusionSiteIssues = designed
      .map((part, index) => validateGoldenBraidFusionSiteRepair(part, index))
      .filter((issue): issue is GoldenGateFusionSiteValidationIssue => issue !== null);
    const domestication = options.detectDomestication === false
      ? { required: false, sites: [], proposals: [] }
      : buildDomesticationPlan(designed.map((part) => part.sequence).join(""), [enzyme], { topology: "linear" });
    const predictedConstruct = predictGoldenGateConstruct(designed, {
      name: options.constructName,
      topology: options.topology ?? (circular ? "circular" : "linear"),
    });
    const graph = buildGoldenGateGraph({
      enzyme,
      parts: designed,
      predictedConstruct,
      domestication,
    });
    const warnings = [...validation.warnings];
    if (domestication.required) {
      warnings.push(`${domestication.sites.length} internal ${enzyme.name} site(s) require domestication.`);
    }
    const proposalLimitWarning = domesticationProposalLimitWarning(domestication);
    if (proposalLimitWarning) warnings.push(proposalLimitWarning);
    return {
      ok: false,
      enzyme: enzyme.name,
      level,
      parts: designed,
      validation,
      domestication,
      fusionSiteIssues,
      primers: [],
      predictedConstruct,
      graph,
      warnings,
    };
  }

  return planGoldenGateAssembly(coerced, {
    enzyme,
    level,
    topology: options.topology,
    circular,
    constructName: options.constructName,
    primerAnnealLength: options.primerAnnealLength,
    primerSpacer: options.primerSpacer,
    detectDomestication: options.detectDomestication,
  });
}

function enzymeNameFromInput(input: TypeIIsInput | undefined): string | undefined {
  if (!input) return undefined;
  return requireTypeIIsEnzyme(input).name;
}

function inferGraphEnzymeName(graph: GoldenGateGraph | undefined): string | undefined {
  const enzymeNode = graph?.nodes.find((node) => node.kind === "enzyme");
  return enzymeNode?.label;
}

function resolveFromAssemblyPlan(
  plan: GoldenGateAssemblyPlan,
  options: GoldenGatePlannerOverviewBuildOptions,
): ResolvedGoldenGatePlannerSource {
  return {
    plan,
    splitSet: options.splitSet,
    parts: plan.parts,
    validation: plan.validation,
    graph: plan.graph,
    domestication: plan.domestication,
    enzyme: plan.enzyme,
    level: String(plan.level),
    topology: plan.predictedConstruct.plasmid.topology,
    ok: plan.ok,
    refusal: plan.fusionSiteIssues?.[0]?.message
      ?? (!plan.ok && plan.validation.ok && !plan.domestication.required
        ? plan.warnings[0] ?? "Assembly plan is blocked."
        : undefined),
    warnings: plan.warnings,
    sequenceLength: plan.predictedConstruct.sequence.length,
    mode: inferPlannerMode(plan.parts, plan.level, options.mode),
  };
}

function resolveFromSplitSet(
  splitSet: SplitSetPlan,
  options: GoldenGatePlannerOverviewBuildOptions,
): ResolvedGoldenGatePlannerSource {
  const parts = splitSet.fragments;
  const validation = splitSet.validation;
  const graph = splitSet.graph;
  return {
    splitSet,
    parts,
    validation,
    graph,
    domestication: { required: false, sites: [], proposals: [] },
    enzyme: enzymeNameFromInput(options.enzyme) ?? inferGraphEnzymeName(graph),
    level: parts[0] ? String(parts[0].level ?? "split") : "split",
    topology: "linear",
    ok: splitSet.ok,
    warnings: splitSet.warnings,
    sequenceLength: splitSet.sequenceLength,
    mode: "splitset",
  };
}

function resolvePlannerOverviewSource(
  source: GoldenGatePlannerOverviewSource,
  options: GoldenGatePlannerOverviewBuildOptions,
): ResolvedGoldenGatePlannerSource {
  if (isPlannerPartsArray(source)) {
    return resolveFromAssemblyPlan(planFromOverviewParts(source, options), options);
  }
  if (isGoldenGateAssemblyPlan(source)) {
    return resolveFromAssemblyPlan(source, options);
  }
  if (isSplitSetPlan(source)) {
    return resolveFromSplitSet(source, options);
  }

  const mergedOptions: GoldenGatePlannerOverviewBuildOptions = {
    ...(source.options ?? {}),
    ...options,
    splitSet: options.splitSet ?? source.splitSet ?? source.options?.splitSet,
  };
  if (source.plan) {
    return resolveFromAssemblyPlan(source.plan, mergedOptions);
  }
  if (source.parts) {
    return resolveFromAssemblyPlan(planFromOverviewParts(source.parts, mergedOptions), mergedOptions);
  }
  if (source.splitSet) {
    return resolveFromSplitSet(source.splitSet, mergedOptions);
  }
  return resolveFromAssemblyPlan(planFromOverviewParts([], mergedOptions), mergedOptions);
}

function initialGraphNodeKindCounts(): Record<GoldenGateGraphNode["kind"], number> {
  return { enzyme: 0, part: 0, junction: 0, primer: 0, construct: 0, domestication: 0 };
}

function initialGraphEdgeKindCounts(): Record<GoldenGateGraphEdge["kind"], number> {
  return { uses: 0, amplifies: 0, joins: 0, contributes: 0, flags: 0 };
}

function summarizeGraph(graph: GoldenGateGraph | undefined): GoldenGatePlannerGraphSummary {
  const nodeKinds = initialGraphNodeKindCounts();
  const edgeKinds = initialGraphEdgeKindCounts();
  if (!graph) {
    return { nodeCount: 0, edgeCount: 0, nodeKinds, edgeKinds };
  }
  for (const node of graph.nodes) nodeKinds[node.kind]++;
  for (const edge of graph.edges) edgeKinds[edge.kind]++;
  return {
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    nodeKinds,
    edgeKinds,
  };
}

function domesticationPartId(siteId: string): string | undefined {
  const colon = siteId.indexOf(":");
  return colon > 0 ? siteId.slice(0, colon) : undefined;
}

function buildDomesticationSection(domestication: DomesticationPlan | undefined): GoldenGatePlannerDomesticationSection {
  const byEnzyme: Record<string, number> = {};
  const affected = new Set<string>();
  for (const site of domestication?.sites ?? []) {
    byEnzyme[site.enzyme] = (byEnzyme[site.enzyme] ?? 0) + 1;
    const part = domesticationPartId(site.id);
    if (part) affected.add(part);
  }
  for (const site of domestication?.productRecutSites ?? []) {
    byEnzyme[site.enzyme] = (byEnzyme[site.enzyme] ?? 0) + 1;
    for (const partId of site.partIds) affected.add(partId);
  }
  for (const site of domestication?.indeterminateSites ?? []) {
    byEnzyme[site.enzyme] = (byEnzyme[site.enzyme] ?? 0) + 1;
    if (site.partId) affected.add(site.partId);
  }
  const coreSiteCount = domestication?.sites.length ?? 0;
  const indeterminateSiteCount = domestication?.indeterminateSites?.length ?? 0;
  const productRecutSiteCount = domestication?.productRecutSites?.length ?? 0;
  const siteCount = coreSiteCount + indeterminateSiteCount + productRecutSiteCount;
  const required = domestication?.required ?? false;
  const warnings: string[] = [];
  if (coreSiteCount > 0) {
    warnings.push(`${coreSiteCount} source-core Type IIS site${coreSiteCount === 1 ? "" : "s"} need domestication review.`);
  }
  if (productRecutSiteCount > 0) {
    const possibleCount = domestication?.productRecutSites
      ?.filter((site) => site.certainty === "possible").length ?? 0;
    warnings.push(possibleCount > 0
      ? `${productRecutSiteCount} definite or possible Type IIS site${productRecutSiteCount === 1 ? "" : "s"} cross predicted fusion junctions; ${possibleCount} depend on unresolved IUPAC bases.`
      : `${productRecutSiteCount} Type IIS site${productRecutSiteCount === 1 ? "" : "s"} are created across predicted fusion junctions and require junction redesign.`);
  }
  if (indeterminateSiteCount > 0) {
    warnings.push(`${indeterminateSiteCount} possible Type IIS site${indeterminateSiteCount === 1 ? "" : "s"} depend on unresolved IUPAC bases and block readiness.`);
  }
  if (domestication) {
    const proposalLimitWarning = domesticationProposalLimitWarning(domestication);
    if (proposalLimitWarning) warnings.push(proposalLimitWarning);
  }
  return {
    required,
    siteCount,
    coreSiteCount,
    indeterminateSiteCount,
    productRecutSiteCount,
    proposalCount: domestication?.proposals.length ?? 0,
    proposalGeneration: domestication?.proposalGeneration,
    byEnzyme,
    affectedPartIds: [...affected],
    warnings,
  };
}

interface PlannerCompactIdIndex {
  section: GoldenGatePlannerCompactIdSection;
  graphIds: Map<string, string>;
  partIds: Map<string, string>;
  junctionIds: Map<number, string>;
  domesticationIds: Map<string, string>;
  breakpointIds: Map<number, string>;
  edgeIds: Map<string, string>;
}

function compactPartId(index: number): string {
  return `p${index + 1}`;
}

function compactJunctionId(index: number): string {
  return `j${index + 1}`;
}

function parseNumericGraphSuffix(id: string, prefix: string): number | undefined {
  if (!id.startsWith(prefix)) return undefined;
  const value = Number(id.slice(prefix.length));
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function graphNodePrefix(kind: GoldenGateGraphNode["kind"]): string {
  if (kind === "construct") return "c";
  if (kind === "enzyme") return "ez";
  if (kind === "primer") return "pr";
  if (kind === "domestication") return "d";
  if (kind === "junction") return "j";
  return "p";
}

function addCompactIdItem(
  items: GoldenGatePlannerCompactIdItem[],
  seen: Set<string>,
  item: GoldenGatePlannerCompactIdItem,
): void {
  const key = item.graphId ?? `${item.kind}:${item.id}`;
  if (seen.has(key)) return;
  seen.add(key);
  items.push(item);
}

function buildCompactIdIndex(input: {
  parts: readonly GoldenGatePlannerPartSummary[];
  validation?: GoldenGateOverhangValidation;
  graph?: GoldenGateGraph;
  domestication?: DomesticationPlan;
  splitSet?: SplitSetPlan;
}): PlannerCompactIdIndex {
  const items: GoldenGatePlannerCompactIdItem[] = [];
  const seen = new Set<string>();
  const graphIds = new Map<string, string>();
  const partIds = new Map<string, string>();
  const junctionIds = new Map<number, string>();
  const domesticationIds = new Map<string, string>();
  const breakpointIds = new Map<number, string>();
  const edgeIds = new Map<string, string>();
  const nodeCounts = initialGraphNodeKindCounts();

  for (const part of input.parts) {
    const compactId = part.compactId ?? compactPartId(part.index);
    const graphId = `part:${part.id}`;
    partIds.set(part.id, compactId);
    graphIds.set(graphId, compactId);
    addCompactIdItem(items, seen, { id: part.id, graphId, compactId, kind: "part" });
  }

  for (const junction of input.validation?.junctions ?? []) {
    const compactId = compactJunctionId(junction.index);
    const graphId = `junction:${junction.index}`;
    junctionIds.set(junction.index, compactId);
    graphIds.set(graphId, compactId);
    addCompactIdItem(items, seen, { id: graphId, graphId, compactId, kind: "junction" });
  }

  for (const site of [
    ...(input.domestication?.sites ?? []),
    ...(input.domestication?.productRecutSites ?? []),
  ]) {
    const compactId = `d${domesticationIds.size + 1}`;
    const graphId = `domestication:${site.id}`;
    domesticationIds.set(site.id, compactId);
    graphIds.set(graphId, compactId);
    addCompactIdItem(items, seen, { id: site.id, graphId, compactId, kind: "domestication" });
  }

  for (const breakpoint of input.splitSet?.breakpoints ?? []) {
    const compactId = `b${breakpoint.index}`;
    const graphId = `breakpoint:${breakpoint.index}`;
    breakpointIds.set(breakpoint.index, compactId);
    addCompactIdItem(items, seen, { id: graphId, graphId, compactId, kind: "breakpoint" });
  }

  for (const node of input.graph?.nodes ?? []) {
    if (graphIds.has(node.id)) continue;

    let compactId: string;
    if (node.kind === "part" && node.id.startsWith("part:")) {
      const id = node.id.slice("part:".length);
      compactId = partIds.get(id) ?? compactPartId(partIds.size);
      partIds.set(id, compactId);
    } else if (node.kind === "junction") {
      const index = parseNumericGraphSuffix(node.id, "junction:");
      if (typeof index === "number") {
        compactId = junctionIds.get(index) ?? compactJunctionId(index);
        junctionIds.set(index, compactId);
      } else {
        nodeCounts.junction++;
        compactId = `j${nodeCounts.junction}`;
      }
    } else if (node.kind === "domestication" && node.id.startsWith("domestication:")) {
      const id = node.id.slice("domestication:".length);
      compactId = domesticationIds.get(id) ?? `d${domesticationIds.size + 1}`;
      domesticationIds.set(id, compactId);
    } else {
      nodeCounts[node.kind]++;
      compactId = `${graphNodePrefix(node.kind)}${nodeCounts[node.kind]}`;
    }

    graphIds.set(node.id, compactId);
    addCompactIdItem(items, seen, { id: node.id, graphId: node.id, compactId, kind: node.kind });
  }

  let edgeIndex = 1;
  for (const edge of input.graph?.edges ?? []) {
    const compactId = `r${edgeIndex++}`;
    edgeIds.set(edge.id, compactId);
    addCompactIdItem(items, seen, { id: edge.id, compactId, kind: "edge" });
  }

  return {
    section: { items },
    graphIds,
    partIds,
    junctionIds,
    domesticationIds,
    breakpointIds,
    edgeIds,
  };
}

function buildPartSummaries(
  parts: readonly GoldenGatePartInput[],
  domestication: DomesticationPlan | undefined,
): GoldenGatePlannerPartSummary[] {
  const siteCounts = new Map<string, number>();
  for (const site of domestication?.sites ?? []) {
    const id = domesticationPartId(site.id);
    if (id) siteCounts.set(id, (siteCounts.get(id) ?? 0) + 1);
  }

  return parts.map((part, index) => {
    const id = partId(part, index);
    const sequenceLength = normalizeDna(part.sequence).length;
    const located = part as GoldenGateDesignedFragment;
    const summary: GoldenGatePlannerPartSummary = {
      id,
      compactId: compactPartId(index),
      name: part.name,
      index,
      role: String(part.role ?? "custom").toLowerCase(),
      level: String(part.level ?? "custom"),
      length: sequenceLength,
      fivePrimeOverhang: normalizeOverhang(part.fivePrimeOverhang),
      threePrimeOverhang: normalizeOverhang(part.threePrimeOverhang),
      featureCount: part.features?.length ?? 0,
      hasSequence: sequenceLength > 0,
      internalSiteCount: siteCounts.get(id) ?? 0,
    };
    if (typeof located.start === "number") summary.start = located.start;
    if (typeof located.end === "number") summary.end = located.end;
    return summary;
  });
}

function buildLevelAndRoleSections(partSummaries: readonly GoldenGatePlannerPartSummary[]): {
  levels: GoldenGatePlannerLevelSection;
  roles: GoldenGatePlannerRoleSection;
} {
  const levelMap = new Map<string, GoldenGatePlannerLevelItem>();
  const roleMap = new Map<string, GoldenGatePlannerRoleItem>();
  const roleLevelSets = new Map<string, Set<string>>();
  let unassignedCount = 0;

  for (const part of partSummaries) {
    const levelMeta = GOLDEN_BRAID_LEVELS.find((entry) => entry.id === part.level);
    let levelItem = levelMap.get(part.level);
    if (!levelItem) {
      levelItem = {
        level: part.level,
        count: 0,
        totalBp: 0,
        roles: {},
        partIds: [],
        partCompactIds: [],
      };
      if (levelMeta) {
        levelItem.enzyme = levelMeta.enzyme;
        levelItem.productKind = levelMeta.productKind;
        levelItem.nextLevel = levelMeta.nextLevel;
      }
      levelMap.set(part.level, levelItem);
    }
    levelItem.count++;
    levelItem.totalBp += part.length;
    levelItem.roles[part.role] = (levelItem.roles[part.role] ?? 0) + 1;
    levelItem.partIds.push(part.id);
    if (part.compactId) levelItem.partCompactIds?.push(part.compactId);

    if (part.role === "custom") unassignedCount++;
    let roleItem = roleMap.get(part.role);
    if (!roleItem) {
      roleItem = {
        role: part.role,
        count: 0,
        totalBp: 0,
        levels: [],
        partIds: [],
        partCompactIds: [],
        matchingTemplateCount: 0,
        mismatchCount: 0,
      };
      const expected = GOLDEN_BRAID_ROLE_OVERHANGS[part.role];
      if (expected) roleItem.expectedOverhangs = expected;
      roleMap.set(part.role, roleItem);
      roleLevelSets.set(part.role, new Set());
    }
    roleItem.count++;
    roleItem.totalBp += part.length;
    roleItem.partIds.push(part.id);
    if (part.compactId) roleItem.partCompactIds?.push(part.compactId);
    const levelSet = roleLevelSets.get(part.role)!;
    if (!levelSet.has(part.level)) {
      levelSet.add(part.level);
      roleItem.levels.push(part.level);
    }
    const expected = GOLDEN_BRAID_ROLE_OVERHANGS[part.role];
    if (expected) {
      if (part.fivePrimeOverhang === expected.fivePrime && part.threePrimeOverhang === expected.threePrime) {
        roleItem.matchingTemplateCount++;
      } else {
        roleItem.mismatchCount++;
      }
    }
  }

  return {
    levels: {
      items: [...levelMap.values()],
      goldenBraidPath: [...GOLDEN_BRAID_LEVELS],
    },
    roles: {
      items: [...roleMap.values()],
      unassignedCount,
    },
  };
}

function collectPlannerIssues(
  validation: GoldenGateOverhangValidation | undefined,
  domestication: DomesticationPlan | undefined,
  splitSet: SplitSetPlan | undefined,
  warnings: readonly string[],
  maxIssueDetails: number,
): { issues: GoldenGatePlannerIssue[]; issueCount: number; warningCount: number; blockerCount: number } {
  const issues: GoldenGatePlannerIssue[] = [];
  let issueCount = 0;
  let blockerCount = 0;

  const add = (issue: GoldenGatePlannerIssue, blocks: boolean) => {
    issueCount++;
    if (blocks) blockerCount++;
    if (issues.length < maxIssueDetails) issues.push(issue);
  };

  if (splitSet?.error) add({ kind: "splitset", message: splitSet.error }, true);

  for (const error of validation?.fragmentErrors ?? []) {
    add({
      kind: "overhang",
      partId: error.partId,
      message: `${error.partId} ${error.field}: ${error.error}`,
    }, true);
  }
  for (const junction of validation?.junctions ?? []) {
    if (!junction.ok) {
      add({
        kind: "junction",
        index: junction.index,
        message: `Junction ${junction.index + 1}: ${junction.reason ?? "overhang mismatch"}.`,
      }, true);
    }
  }
  for (const duplicate of validation?.duplicates ?? []) {
    add({ kind: "duplicate", message: `Duplicate junction overhang: ${duplicate}.` }, true);
  }
  for (const conflict of validation?.reverseComplementConflicts ?? []) {
    add({
      kind: "reverse-complement",
      index: conflict.firstJunction,
      message: `Reverse-complement overhang conflict: ${conflict.overhang}/${conflict.reverseComplement}.`,
    }, true);
  }
  for (const site of domestication?.sites ?? []) {
    add({
      kind: "domestication",
      partId: domesticationPartId(site.id),
      message: `Internal ${site.enzyme} site at ${site.position}.`,
    }, false);
  }
  for (const site of domestication?.indeterminateSites ?? []) {
    add({
      kind: "indeterminate-site",
      partId: site.partId ?? domesticationPartId(site.id),
      message: `Possible ${site.enzyme} site ${site.sourceWindow} at ${site.position} depends on unresolved IUPAC base(s).`,
    }, true);
  }
  for (const site of domestication?.productRecutSites ?? []) {
    const junctionLabel = site.junctionIndexes.length > 0
      ? site.junctionIndexes.map((index) => `junction ${index + 1}`).join(", ")
      : "a product boundary";
    add({
      kind: "product-recut",
      index: site.junctionIndexes[0],
      message: site.certainty === "possible"
        ? `Predicted product may create ${site.enzyme} site ${site.sourceWindow} at ${site.position} across ${junctionLabel} after resolving IUPAC base(s).`
        : `Predicted product creates ${site.enzyme} site ${site.recognition} at ${site.position} across ${junctionLabel}; redesign the fusion site or adjacent core boundary.`,
    }, true);
  }
  for (const warning of warnings) {
    add({ kind: "warning", message: warning }, false);
  }

  return { issues, issueCount, warningCount: warnings.length, blockerCount };
}

function plannerNextAction(input: {
  kind: GoldenGatePlannerNextActionKind;
  label: string;
  message: string;
  status: GoldenGatePlannerChecklistStatus;
  targetId?: string;
  partId?: string;
  compactId?: string;
}): GoldenGatePlannerNextAction {
  return {
    id: `next:${input.kind}`,
    kind: input.kind,
    label: input.label,
    message: input.message,
    status: input.status,
    ...(input.targetId ? { targetId: input.targetId } : {}),
    ...(input.partId ? { partId: input.partId } : {}),
    ...(input.compactId ? { compactId: input.compactId } : {}),
  };
}

function buildReadinessNextAction(input: {
  partCount: number;
  validation?: GoldenGateOverhangValidation;
  domestication?: DomesticationPlan;
  splitSet?: SplitSetPlan;
  warnings: readonly string[];
  status: GoldenGatePlannerReadinessStatus;
  partCompactIds: ReadonlyMap<string, string>;
  junctionCompactIds: ReadonlyMap<number, string>;
}): GoldenGatePlannerNextAction {
  if (input.partCount === 0) {
    return plannerNextAction({
      kind: "add-parts",
      label: "Add parts",
      message: "Add at least one fragment before reviewing assembly readiness.",
      status: "blocked",
    });
  }

  const firstOverhangError = input.validation?.fragmentErrors[0];
  if (firstOverhangError) {
    return plannerNextAction({
      kind: "fix-overhangs",
      label: "Fix overhangs",
      message: firstOverhangError.error,
      status: "blocked",
      targetId: `part:${firstOverhangError.partId}`,
      partId: firstOverhangError.partId,
      compactId: input.partCompactIds.get(firstOverhangError.partId),
    });
  }

  const firstBadJunction = input.validation?.junctions.find((junction) => !junction.ok);
  if (firstBadJunction) {
    return plannerNextAction({
      kind: "fix-overhangs",
      label: "Fix junction",
      message: firstBadJunction.reason ?? "Resolve the mismatched junction overhang.",
      status: "blocked",
      targetId: `junction:${firstBadJunction.index}`,
      compactId: input.junctionCompactIds.get(firstBadJunction.index),
    });
  }

  if (input.validation?.duplicates[0]) {
    return plannerNextAction({
      kind: "fix-overhangs",
      label: "Resolve duplicate overhang",
      message: `Choose a unique junction overhang instead of ${input.validation.duplicates[0]}.`,
      status: "blocked",
    });
  }

  const firstConflict = input.validation?.reverseComplementConflicts[0];
  if (firstConflict) {
    return plannerNextAction({
      kind: "fix-overhangs",
      label: "Resolve overhang conflict",
      message: `Replace ${firstConflict.overhang} or ${firstConflict.reverseComplement}.`,
      status: "blocked",
      targetId: `junction:${firstConflict.firstJunction}`,
      compactId: input.junctionCompactIds.get(firstConflict.firstJunction),
    });
  }

  if (input.splitSet?.error) {
    return plannerNextAction({
      kind: "adjust-splitset",
      label: "Adjust SplitSet",
      message: input.splitSet.error,
      status: "blocked",
    });
  }

  const firstProductRecut = input.domestication?.productRecutSites?.[0];
  if (firstProductRecut) {
    const junctionIndex = firstProductRecut.junctionIndexes[0];
    const junctionLabel = junctionIndex === undefined
      ? "the affected fusion boundary"
      : `junction ${junctionIndex + 1}`;
    return plannerNextAction({
      kind: "fix-overhangs",
      label: "Redesign fusion junction",
      message: firstProductRecut.certainty === "possible"
        ? `The predicted product may create a ${firstProductRecut.enzyme} recognition site across ${junctionLabel} after resolving IUPAC base(s); resolve the sequence or change the boundary.`
        : `The predicted product creates a ${firstProductRecut.enzyme} recognition site across ${junctionLabel}; change the fusion site or adjacent core boundary.`,
      status: "blocked",
      ...(junctionIndex === undefined ? {} : {
        targetId: `junction:${junctionIndex}`,
        compactId: input.junctionCompactIds.get(junctionIndex),
      }),
    });
  }

  const firstIndeterminate = input.domestication?.indeterminateSites?.[0];
  if (firstIndeterminate) {
    const part = firstIndeterminate.partId ?? domesticationPartId(firstIndeterminate.id);
    return plannerNextAction({
      kind: "resolve-ambiguity",
      label: "Resolve ambiguous sequence",
      message: `Resolve ${firstIndeterminate.sourceWindow} at ${firstIndeterminate.position}; it may form a ${firstIndeterminate.enzyme} recognition site.`,
      status: "blocked",
      ...(part ? {
        targetId: `part:${part}`,
        partId: part,
        compactId: input.partCompactIds.get(part),
      } : {}),
    });
  }

  const firstSite = input.domestication?.sites[0];
  if (firstSite) {
    const part = domesticationPartId(firstSite.id);
    return plannerNextAction({
      kind: "domesticate",
      label: "Review domestication",
      message: `Review internal ${firstSite.enzyme} site at ${firstSite.position}.`,
      status: "warning",
      targetId: `domestication:${firstSite.id}`,
      partId: part,
      compactId: part ? input.partCompactIds.get(part) : undefined,
    });
  }

  if (input.warnings[0] || input.status === "warning") {
    return plannerNextAction({
      kind: "review-warnings",
      label: "Review warnings",
      message: input.warnings[0] ?? "Review non-blocking planner warnings.",
      status: "warning",
    });
  }

  return plannerNextAction({
    kind: "ready",
    label: "Ready",
    message: "Plan is ready for in-app assembly review.",
    status: "done",
  });
}

function buildReadinessSection(input: {
  ok: boolean;
  refusal?: string;
  partCount: number;
  validation?: GoldenGateOverhangValidation;
  domestication?: DomesticationPlan;
  splitSet?: SplitSetPlan;
  warnings: readonly string[];
  maxIssueDetails: number;
  partCompactIds: ReadonlyMap<string, string>;
  junctionCompactIds: ReadonlyMap<number, string>;
}): GoldenGatePlannerReadinessSection {
  const collected = collectPlannerIssues(
    input.validation,
    input.domestication,
    input.splitSet,
    input.warnings,
    input.maxIssueDetails,
  );
  const validationOk = input.validation?.ok ?? input.ok;
  const domesticationRequired = input.domestication?.required ?? false;
  const splitSetBlocked = input.splitSet ? !input.splitSet.ok : false;
  let status: GoldenGatePlannerReadinessStatus = "ready";
  if (!validationOk || splitSetBlocked || collected.blockerCount > 0 || input.refusal || (!input.ok && !domesticationRequired)) status = "blocked";
  else if (domesticationRequired) status = "needs-domestication";
  else if (input.warnings.length > 0) status = "warning";

  const score = input.validation?.score ?? (input.ok ? 100 : 0);
  let message = input.validation?.message ?? (input.ok ? "Planner overview is ready." : "Planner overview is blocked.");
  const productRecutSiteCount = input.domestication?.productRecutSites?.length ?? 0;
  if (productRecutSiteCount > 0) {
    const possibleCount = input.domestication?.productRecutSites
      ?.filter((site) => site.certainty === "possible").length ?? 0;
    message = possibleCount > 0
      ? `${productRecutSiteCount} definite or possible Type IIS recognition site${productRecutSiteCount === 1 ? "" : "s"} cross predicted product junctions; ${possibleCount} depend on unresolved IUPAC bases.`
      : `${productRecutSiteCount} Type IIS recognition site${productRecutSiteCount === 1 ? "" : "s"} would be created across predicted product junctions and re-cut the assembly.`;
  } else if (status === "needs-domestication") {
    message = `${input.domestication?.sites.length ?? 0} internal Type IIS site(s) need domestication.`;
  } else if (input.splitSet?.error) {
    message = input.splitSet.error;
  } else if (!input.ok && input.refusal) {
    message = input.refusal;
  }
  const nextAction = buildReadinessNextAction({
    partCount: input.partCount,
    validation: input.validation,
    domestication: input.domestication,
    splitSet: input.splitSet,
    warnings: input.warnings,
    status,
    partCompactIds: input.partCompactIds,
    junctionCompactIds: input.junctionCompactIds,
  });
  if (status === "blocked" && (input.refusal || nextAction.kind === "ready")) {
    nextAction.kind = "review-warnings";
    nextAction.label = "Review assembly";
    nextAction.message = message;
    nextAction.status = "blocked";
  }

  return {
    ok: status === "ready" || status === "warning",
    status,
    score,
    message,
    issueCount: collected.issueCount,
    warningCount: collected.warningCount,
    omittedIssueCount: Math.max(0, collected.issueCount - collected.issues.length),
    issues: collected.issues,
    nextAction,
  };
}

function buildSplitSetSection(
  splitSet: SplitSetPlan | undefined,
  breakpointCompactIds: ReadonlyMap<number, string>,
): GoldenGatePlannerSplitSetSection {
  if (!splitSet) {
    return {
      active: false,
      ok: true,
      fragmentCount: 0,
      sequenceLength: 0,
      breakpointCount: 0,
      warnings: [],
      breakpoints: [],
    };
  }
  return {
    active: true,
    ok: splitSet.ok,
    fragmentCount: splitSet.fragmentCount,
    sequenceLength: splitSet.sequenceLength,
    breakpointCount: splitSet.breakpoints.length,
    score: splitSet.score,
    error: splitSet.error,
    warnings: splitSet.warnings,
    breakpoints: splitSet.breakpoints.map((breakpoint) => ({
      compactId: breakpointCompactIds.get(breakpoint.index),
      index: breakpoint.index,
      position: breakpoint.position,
      overhang: breakpoint.overhang,
      score: breakpoint.score,
      distanceFromIdeal: breakpoint.distanceFromIdeal,
    })),
  };
}

function buildRelationships(
  parts: readonly GoldenGatePlannerPartSummary[],
  validation: GoldenGateOverhangValidation | undefined,
  predictedConstruct: GoldenGatePredictedConstruct | undefined,
  graph: GoldenGateGraph | undefined,
  compactIds: PlannerCompactIdIndex,
): GoldenGatePlannerRelationshipSection {
  const junctions: GoldenGatePlannerPartRelationship[] = [];
  if (validation?.junctions.length) {
    for (const junction of validation.junctions) {
      junctions.push({
        compactId: compactIds.junctionIds.get(junction.index),
        index: junction.index,
        upstreamPartId: junction.upstreamPartId,
        downstreamPartId: junction.downstreamPartId,
        upstreamCompactId: compactIds.partIds.get(junction.upstreamPartId),
        downstreamCompactId: compactIds.partIds.get(junction.downstreamPartId),
        overhang: junction.upstreamOverhang,
        ok: junction.ok,
        reason: junction.reason,
      });
    }
  } else {
    for (const junction of predictedConstruct?.junctions ?? []) {
      junctions.push({
        compactId: compactIds.junctionIds.get(junction.index),
        index: junction.index,
        upstreamPartId: junction.upstreamPartId,
        downstreamPartId: junction.downstreamPartId,
        upstreamCompactId: compactIds.partIds.get(junction.upstreamPartId),
        downstreamCompactId: compactIds.partIds.get(junction.downstreamPartId),
        overhang: junction.overhang,
        ok: true,
      });
    }
  }
  return {
    parts: [...parts],
    junctions,
    graphEdges: buildGraphRelationships(graph, compactIds),
    loopClosed: parts.length > 1 && junctions.some((junction) => junction.downstreamPartId === parts[0]?.id),
  };
}

function buildGraphRelationships(
  graph: GoldenGateGraph | undefined,
  compactIds: PlannerCompactIdIndex,
): GoldenGatePlannerGraphRelationship[] {
  if (!graph) return [];
  const nodesById = new Map<string, GoldenGateGraphNode>();
  for (const node of graph.nodes) nodesById.set(node.id, node);

  return graph.edges.map((edge, index) => {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    return {
      id: edge.id,
      compactId: compactIds.edgeIds.get(edge.id) ?? `r${index + 1}`,
      kind: edge.kind,
      sourceId: edge.source,
      targetId: edge.target,
      sourceCompactId: compactIds.graphIds.get(edge.source),
      targetCompactId: compactIds.graphIds.get(edge.target),
      ...(source ? { sourceKind: source.kind, sourceLabel: source.label } : {}),
      ...(target ? { targetKind: target.kind, targetLabel: target.label } : {}),
      ...(edge.label ? { label: edge.label } : {}),
    };
  });
}

function checklistStatusCounts(items: readonly GoldenGatePlannerChecklistItem[]): Pick<GoldenGatePlannerCurationSection, "doneCount" | "warningCount" | "blockedCount" | "todoCount"> {
  let doneCount = 0;
  let warningCount = 0;
  let blockedCount = 0;
  let todoCount = 0;
  for (const item of items) {
    if (item.status === "done") doneCount++;
    else if (item.status === "warning") warningCount++;
    else if (item.status === "blocked") blockedCount++;
    else todoCount++;
  }
  return { doneCount, warningCount, blockedCount, todoCount };
}

function buildCurationSection(input: {
  partCount: number;
  validation?: GoldenGateOverhangValidation;
  domestication: GoldenGatePlannerDomesticationSection;
  graph: GoldenGatePlannerGraphSummary;
  splitSet: GoldenGatePlannerSplitSetSection;
  readiness: GoldenGatePlannerReadinessSection;
}): GoldenGatePlannerCurationSection {
  const partsAction = plannerNextAction({
    kind: "add-parts",
    label: "Add parts",
    message: "Add at least one fragment.",
    status: "blocked",
  });
  const overhangAction = input.readiness.nextAction?.kind === "fix-overhangs"
    ? input.readiness.nextAction
    : plannerNextAction({
      kind: "fix-overhangs",
      label: "Fix overhangs",
      message: input.validation?.message ?? "Review invalid overhangs.",
      status: "blocked",
    });
  const productRecutBlocked = input.domestication.productRecutSiteCount > 0;
  const domesticationAction = productRecutBlocked
    ? (input.readiness.nextAction?.kind === "fix-overhangs"
      ? input.readiness.nextAction
      : plannerNextAction({
        kind: "fix-overhangs",
        label: "Redesign fusion junction",
        message: `${input.domestication.productRecutSiteCount} product junction site(s) would be re-cut.`,
        status: "blocked",
      }))
    : plannerNextAction({
      kind: "domesticate",
      label: "Review domestication",
      message: `${input.domestication.coreSiteCount} source-core site(s) need review.`,
      status: "warning",
    });
  const graphAction = plannerNextAction({
    kind: "review-graph",
    label: "Review graph",
    message: "Regenerate graph metadata for planner navigation.",
    status: "todo",
  });
  const splitSetAction = plannerNextAction({
    kind: "adjust-splitset",
    label: "Adjust SplitSet",
    message: input.splitSet.error ?? "Review SplitSet fragment choices.",
    status: input.splitSet.ok ? "done" : "blocked",
  });
  const checklist: GoldenGatePlannerChecklistItem[] = [
    {
      id: "parts",
      label: "Parts",
      status: input.partCount > 0 ? "done" : "blocked",
      message: input.partCount > 0 ? `${input.partCount} part(s) summarized.` : "Add at least one part.",
      count: input.partCount,
      ...(input.partCount > 0 ? {} : { nextAction: partsAction }),
    },
    {
      id: "overhangs",
      label: "Overhangs",
      status: input.validation?.ok === false ? "blocked" : "done",
      message: input.validation?.message ?? "Overhang validation has not been run.",
      count: input.validation?.junctions.length ?? 0,
      ...(input.validation?.ok === false ? { nextAction: overhangAction } : {}),
    },
    {
      id: "domestication",
      label: "Domestication",
      status: productRecutBlocked ? "blocked" : input.domestication.required ? "warning" : "done",
      message: productRecutBlocked
        ? `${input.domestication.productRecutSiteCount} Type IIS site(s) are created across product junctions and require fusion-site redesign.`
        : input.domestication.required
          ? `${input.domestication.coreSiteCount} source-core site(s) need review.`
        : "No internal Type IIS sites flagged.",
      count: input.domestication.siteCount,
      ...(input.domestication.required ? { nextAction: domesticationAction } : {}),
    },
    {
      id: "graph",
      label: "Graph",
      status: input.graph.nodeCount > 0 ? "done" : "todo",
      message: input.graph.nodeCount > 0
        ? `${input.graph.nodeCount} node(s), ${input.graph.edgeCount} edge(s).`
        : "No graph metadata available.",
      count: input.graph.nodeCount,
      ...(input.graph.nodeCount > 0 ? {} : { nextAction: graphAction }),
    },
    {
      id: "splitset",
      label: "SplitSet",
      status: input.splitSet.active ? (input.splitSet.ok ? "done" : "blocked") : "todo",
      message: input.splitSet.active
        ? `${input.splitSet.fragmentCount} fragment(s), ${input.splitSet.breakpointCount} breakpoint(s).`
        : "No SplitSet plan attached.",
      count: input.splitSet.active ? input.splitSet.fragmentCount : 0,
      ...(input.splitSet.active && !input.splitSet.ok ? { nextAction: splitSetAction } : {}),
    },
  ];
  const nextActions = checklist
    .map((item) => item.nextAction)
    .filter((action): action is GoldenGatePlannerNextAction => !!action);
  const readinessAction = input.readiness.nextAction;
  if (readinessAction && !nextActions.some((action) => action.id === readinessAction.id)) {
    nextActions.unshift(readinessAction);
  }
  const primaryNextAction = nextActions.find((action) => action.status === "blocked") ??
    nextActions.find((action) => action.status === "warning") ??
    nextActions.find((action) => action.status === "todo") ??
    readinessAction;
  return {
    checklist,
    ...checklistStatusCounts(checklist),
    primaryNextAction,
    nextActions: primaryNextAction ? nextActions : [],
  };
}

function buildNavigationItems(input: {
  graph: GoldenGateGraph | undefined;
  parts: readonly GoldenGatePlannerPartSummary[];
  validation?: GoldenGateOverhangValidation;
  domestication?: DomesticationPlan;
  splitSet?: SplitSetPlan;
  constructName?: string;
  compactIds: PlannerCompactIdIndex;
}): GoldenGatePlannerNavigationItem[] {
  const items: GoldenGatePlannerNavigationItem[] = [];
  if (input.constructName) {
    items.push({
      id: "nav:construct",
      compactId: input.compactIds.graphIds.get("construct:predicted"),
      kind: "construct",
      label: input.constructName,
      status: "done",
      targetId: "construct:predicted",
    });
  }
  for (const part of input.parts) {
    items.push({
      id: `nav:part:${part.id}`,
      compactId: part.compactId,
      kind: "part",
      label: part.name,
      status: part.internalSiteCount > 0 ? "warning" : "done",
      index: part.index,
      targetId: `part:${part.id}`,
      partId: part.id,
    });
  }
  for (const junction of input.validation?.junctions ?? []) {
    items.push({
      id: `nav:junction:${junction.index}`,
      compactId: input.compactIds.junctionIds.get(junction.index),
      kind: "junction",
      label: junction.upstreamOverhang,
      status: junction.ok ? "done" : "blocked",
      index: junction.index,
      targetId: `junction:${junction.index}`,
      overhang: junction.upstreamOverhang,
    });
  }
  for (const site of input.domestication?.sites ?? []) {
    items.push({
      id: `nav:domestication:${site.id}`,
      compactId: input.compactIds.domesticationIds.get(site.id),
      kind: "domestication",
      label: `${site.enzyme} @ ${site.position}`,
      status: "warning",
      targetId: `domestication:${site.id}`,
      partId: domesticationPartId(site.id),
    });
  }
  for (const site of input.domestication?.productRecutSites ?? []) {
    const junctionIndex = site.junctionIndexes[0];
    items.push({
      id: `nav:domestication:${site.id}`,
      compactId: input.compactIds.domesticationIds.get(site.id),
      kind: "domestication",
      label: `${site.enzyme} ${site.certainty === "possible" ? "possible " : ""}product recut @ ${site.position}`,
      status: "blocked",
      targetId: junctionIndex === undefined
        ? `domestication:${site.id}`
        : `junction:${junctionIndex}`,
      index: junctionIndex,
    });
  }
  for (const breakpoint of input.splitSet?.breakpoints ?? []) {
    items.push({
      id: `nav:breakpoint:${breakpoint.index}`,
      compactId: input.compactIds.breakpointIds.get(breakpoint.index),
      kind: "breakpoint",
      label: breakpoint.overhang,
      status: "done",
      index: breakpoint.index,
      overhang: breakpoint.overhang,
    });
  }

  if (items.length === 0) {
    for (const node of input.graph?.nodes ?? []) {
      if (node.kind === "construct" || node.kind === "part" || node.kind === "junction" || node.kind === "domestication") {
        items.push({
          id: `nav:${node.id}`,
          compactId: input.compactIds.graphIds.get(node.id),
          kind: node.kind,
          label: node.label,
          status: node.kind === "domestication" ? "warning" : "done",
          targetId: node.id,
        });
      }
    }
  }
  return items;
}

/**
 * Build a compact, UI-ready view-model for Golden Gate / GoldenBraid planning.
 *
 * The function summarizes existing plans without copying sequences or primers.
 * Passing raw parts is supported for convenience and delegates to the existing
 * pure planner when overhangs are primer-designable; malformed overhangs return
 * a blocked overview instead of throwing during primer tail generation.
 */
export function buildGoldenGatePlannerOverview(
  source: GoldenGatePlannerOverviewSource,
  options: GoldenGatePlannerOverviewBuildOptions = {},
): GoldenGatePlannerOverview {
  const resolved = resolvePlannerOverviewSource(source, options);
  const maxIssueDetails = Math.max(0, options.maxIssueDetails ?? 20);
  const graph = summarizeGraph(resolved.graph);
  const domestication = buildDomesticationSection(resolved.domestication);
  const partSummaries = buildPartSummaries(resolved.parts, resolved.domestication);
  const compactIds = buildCompactIdIndex({
    parts: partSummaries,
    validation: resolved.validation,
    graph: resolved.graph,
    domestication: resolved.domestication,
    splitSet: resolved.splitSet,
  });
  const { levels, roles } = buildLevelAndRoleSections(partSummaries);
  const splitSet = buildSplitSetSection(resolved.splitSet, compactIds.breakpointIds);
  const readiness = buildReadinessSection({
    ok: resolved.ok,
    refusal: resolved.refusal,
    partCount: partSummaries.length,
    validation: resolved.validation,
    domestication: resolved.domestication,
    splitSet: resolved.splitSet,
    warnings: resolved.warnings,
    maxIssueDetails,
    partCompactIds: compactIds.partIds,
    junctionCompactIds: compactIds.junctionIds,
  });
  const relationships = buildRelationships(
    partSummaries,
    resolved.validation,
    resolved.plan?.predictedConstruct,
    resolved.graph,
    compactIds,
  );
  const navigation: GoldenGatePlannerNavigationSection = {
    graph,
    items: buildNavigationItems({
      graph: resolved.graph,
      parts: partSummaries,
      validation: resolved.validation,
      domestication: resolved.domestication,
      splitSet: resolved.splitSet,
      constructName: resolved.plan?.predictedConstruct.plasmid.name,
      compactIds,
    }),
  };
  const curation = buildCurationSection({
    partCount: partSummaries.length,
    validation: resolved.validation,
    domestication,
    graph,
    splitSet,
    readiness,
  });

  return {
    ok: readiness.ok,
    mode: resolved.mode,
    enzyme: resolved.enzyme,
    level: resolved.level,
    topology: resolved.topology,
    partCount: partSummaries.length,
    sequenceLength: resolved.sequenceLength,
    readiness,
    levels,
    roles,
    navigation,
    curation,
    domestication,
    splitSet,
    relationships,
    compactIds: compactIds.section,
    warnings: unique([...resolved.warnings, ...domestication.warnings]),
  };
}

export function goldenGateCatalog(): GoldenGateCatalogResult {
  return {
    enzymes: TYPE_IIS_ENZYMES.filter(supportsGoldenGatePrimerTail).map((enzyme) => {
      const offsets = enzyme.typeIIs ? resolveTypeIIsCutOffsets(enzyme.typeIIs) : { topCutOffset: 0, bottomCutOffset: 0 };
      return {
        name: enzyme.name,
        recognition: enzyme.recognition,
        overhangLength: enzyme.typeIIs?.overhangLength ?? Math.abs(enzyme.overhang),
        cutOffset: enzyme.typeIIs?.cutOffset ?? offsets.topCutOffset,
        topCutOffset: offsets.topCutOffset,
        bottomCutOffset: offsets.bottomCutOffset,
      };
    }),
    levels: GOLDEN_BRAID_LEVELS,
    goldenBraidRoles: GOLDEN_BRAID_ROLE_OVERHANGS,
    defaultOverhangs: DEFAULT_OVERHANG_POOL,
  };
}

export function validateGoldenGateParts(
  parts: readonly GoldenGateOperationPart[],
  options: {
    enzyme?: TypeIIsInput;
    overhangLength?: number;
    circular?: boolean;
    fusionSiteOwnership?: GoldenGateFusionSiteOwnership;
    previewCache?: GoldenGatePreviewCache;
  } = {},
): GoldenGateValidationResult {
  const enzyme = enzymeForOperation(options.enzyme);
  const overhangLength = enzymeOverhangLength(enzyme);
  const overhangLengthIssue = overhangLengthOverrideIssue(enzyme, options.overhangLength);
  const coerced = coerceOperationParts(parts, {
    circular: options.circular,
    preserveExisting: true,
  });
  const validation = validateGoldenGateOverhangs(coerced, {
    overhangLength,
    circular: options.circular ?? true,
  });
  const internalSites = coerced.flatMap((part) => (
    options.previewCache?.getOrCompute(part.sequence, `sites:${enzyme.name}:linear`, () =>
      detectDomesticationSites(part.sequence, [enzyme], { topology: "linear" }))
    ?? detectDomesticationSites(part.sequence, [enzyme], { topology: "linear" })
  ).map((site) => ({ ...site })));
  const safetyByPart = coerced.map((part) =>
    options.previewCache?.getOrCompute(part.sequence, `safety:${enzyme.name}:linear`, () =>
      analyzeGoldenGateSequenceSafety(part.sequence, [enzyme], { topology: "linear" }))
    ?? analyzeGoldenGateSequenceSafety(part.sequence, [enzyme], { topology: "linear" }),
  );
  const indeterminateSites = coerced.flatMap((part, index) =>
    safetyByPart[index].indeterminateSites.map((site) => ({
      ...site,
      id: `${partId(part, index)}:${site.id}`,
      partId: partId(part, index),
    })),
  );
  const fusionSiteIssues = coerced.flatMap((part, index) => [
    validateGoldenGateSourceSequence(part, index),
    validateGoldenBraidFusionSiteRepair(part, index),
    validateGoldenBraidPreparedBackbone(part, index, enzyme),
  ].filter((issue): issue is GoldenGateFusionSiteValidationIssue => issue !== null));
  const productRecutSites = validation.ok && coerced.length > 0 && fusionSiteIssues.length === 0
    ? findGoldenGateProductRecutSites(
      predictGoldenGateConstruct(coerced, {
        topology: options.circular === false ? "linear" : "circular",
        fusionSiteOwnership: options.fusionSiteOwnership,
      }),
      [enzyme],
    )
    : [];
  const issues = [
    ...(overhangLengthIssue ? [overhangLengthIssue] : []),
    ...validationIssues(validation, internalSites, productRecutSites, indeterminateSites, fusionSiteIssues),
    ...safetyByPart.flatMap((safety, index) => safety.invalidCharacters.length > 0
      ? [`${partId(coerced[index], index)} has invalid DNA character(s): ${safety.invalidCharacters.join(", ")}.`]
      : []),
  ];
  const ambiguousBaseCount = safetyByPart.reduce(
    (total, safety) => total + safety.ambiguousBaseCount,
    0,
  );
  const invalidCharacterCount = safetyByPart.reduce(
    (total, safety) => total + safety.invalidCharacters.length,
    0,
  );
  const warnings = [...validation.warnings];
  if (ambiguousBaseCount > 0) {
    warnings.push(`${ambiguousBaseCount} unresolved IUPAC base(s) require source review.`);
  }
  return {
    ok: validation.ok
      && internalSites.length === 0
      && indeterminateSites.length === 0
      && productRecutSites.length === 0
      && fusionSiteIssues.length === 0
      && invalidCharacterCount === 0
      && !overhangLengthIssue,
    partCount: coerced.length,
    enzyme: enzyme.name,
    overhangLength,
    issues,
    warnings,
    validation,
    internalSites,
    indeterminateSites,
    fusionSiteIssues,
    productRecutSites,
  };
}

export function assembleGoldenGate(input: GoldenGateAssemblyInput, localEnzyme?: Enzyme) {
  for (const part of input.parts ?? input.fragments ?? []) assertNoMultipartTransform(part);
  const enzyme = enzymeForOperation(localEnzyme ?? input.enzyme);
  const overhangLength = enzymeOverhangLength(enzyme);
  const overhangLengthIssue = overhangLengthOverrideIssue(enzyme, input.overhangLength);
  const circular = input.circular ?? true;

  if (overhangLengthIssue) {
    const emptyValidation = validateGoldenGateOverhangs([], { overhangLength, circular });
    const validation: GoldenGateValidationResult = {
      ok: false,
      partCount: input.parts?.length ?? input.fragments?.length ?? 0,
      enzyme: enzyme.name,
      overhangLength,
      issues: [overhangLengthIssue],
      warnings: [],
      validation: { ...emptyValidation, message: overhangLengthIssue },
      internalSites: [],
      indeterminateSites: [],
      fusionSiteIssues: [],
      productRecutSites: [],
    };
    return {
      ok: false,
      error: overhangLengthIssue,
      plasmid: undefined,
      junctions: [],
      order: [],
      enzyme,
      overhangLength,
      validation,
    };
  }

  if ((!input.parts || input.parts.length === 0) && input.fragments && input.fragments.length > 0) {
    const fragmentParts = input.fragments.map((fragment, index): GoldenGatePartInput => ({
      id: operationPartId(fragment, `fragment-${index + 1}`),
      name: fragment.name ?? `Fragment ${index + 1}`,
      sequence: operationPartSequence(fragment),
      fivePrimeOverhang: explicitFive(fragment) ?? "",
      threePrimeOverhang: explicitThree(fragment) ?? "",
      fusionSiteOwnership: fragment.fusionSiteOwnership,
      fusionSiteOverlapLength: fragment.fusionSiteOverlapLength,
      fusionSiteRepair: fragment.fusionSiteRepair,
      preparedDigest: fragment.preparedDigest,
      role: fragment.role,
      level: normalizeGoldenGateLevel(fragment.level ?? input.level, "custom"),
      features: fragment.features,
    }));
    const validationDetail = validateGoldenGateOverhangs(fragmentParts, { overhangLength, circular });
    const internalSites = fragmentParts.flatMap((part) =>
      detectDomesticationSites(part.sequence, [enzyme], { topology: "linear" }),
    );
    const plan = planGoldenGateAssembly(fragmentParts, {
      enzyme,
      circular,
      constructName: input.constructName ?? "Golden Gate assembly",
      overhangLength,
      primerAnnealLength: input.primerAnnealLength,
      primerTargetTm: input.primerTargetTm,
      fusionSiteOwnership: input.fusionSiteOwnership,
    });
    const productRecutSites = plan.domestication.productRecutSites ?? [];
    const indeterminateSites = plan.domestication.indeterminateSites ?? [];
    const fusionSiteIssues = plan.fusionSiteIssues;
    const validation: GoldenGateValidationResult = {
      ok: validationDetail.ok
        && internalSites.length === 0
        && indeterminateSites.length === 0
        && productRecutSites.length === 0
        && fusionSiteIssues.length === 0,
      partCount: input.fragments.length,
      enzyme: enzyme.name,
      overhangLength,
      issues: validationIssues(
        validationDetail,
        internalSites,
        productRecutSites,
        indeterminateSites,
        fusionSiteIssues,
      ),
      warnings: validationDetail.warnings,
      validation: validationDetail,
      internalSites,
      indeterminateSites,
      fusionSiteIssues,
      productRecutSites,
    };
    return {
      ok: plan.ok,
      ...(plan.ok ? {} : { error: validation.issues[0] ?? plan.warnings[0] ?? plan.validation.message }),
      plasmid: plan.predictedConstruct.plasmid,
      junctions: plan.predictedConstruct.junctions,
      order: input.fragments.map((_, index) => index),
      enzyme,
      overhangLength,
      validation,
      graph: plan.graph,
      primers: plan.primers,
      domestication: plan.domestication,
      predictedConstruct: plan.predictedConstruct,
      warnings: plan.warnings,
    };
  }

  const parts = coerceOperationParts(input.parts ?? [], { circular, preserveExisting: true, level: input.level });
  if (parts.length === 0) {
    return {
      ok: false,
      error: "At least one Golden Gate part or preview fragment is required.",
      plasmid: undefined,
      junctions: [],
      order: [],
      enzyme,
      overhangLength,
      validation: validateGoldenGateParts([], { enzyme, overhangLength, circular }),
    };
  }

  const plan = planGoldenGateAssembly(parts, {
    enzyme,
    circular,
    constructName: input.constructName ?? "Golden Gate assembly",
    overhangLength,
    primerAnnealLength: input.primerAnnealLength,
    primerTargetTm: input.primerTargetTm,
    fusionSiteOwnership: input.fusionSiteOwnership,
    previewCache: input.previewCache,
  });
  const validation = validateGoldenGateParts(parts, {
    enzyme,
    circular,
    fusionSiteOwnership: input.fusionSiteOwnership,
    previewCache: input.previewCache,
  });
  return {
    ok: plan.ok,
    ...(plan.ok ? {} : { error: validation.issues[0] ?? plan.warnings[0] ?? plan.validation.message }),
    plasmid: plan.predictedConstruct.plasmid,
    junctions: plan.predictedConstruct.junctions,
    order: parts.map((_, index) => index),
    enzyme,
    overhangLength,
    validation,
    graph: plan.graph,
    primers: plan.primers,
    domestication: plan.domestication,
    predictedConstruct: plan.predictedConstruct,
    warnings: plan.warnings,
  };
}

export function designGoldenGate(input: GoldenGateDesignInput) {
  const enzyme = enzymeForOperation(input.enzyme);
  const parts = coerceOperationParts(input.parts ?? [], {
    mode: input.mode,
    circular: input.circular,
    preserveExisting: input.preserveExisting,
    level: input.mode === "golden-braid" ? "alpha" : input.level ?? "custom",
  });
  const validation = validateGoldenGateParts(parts, {
    enzyme: enzyme.name,
    circular: input.circular,
  });
  const assemblyFragments = input.includeAssemblyFragments
    ? parts.map((part) => ({
      name: part.name,
      sequence: normalizeDna(part.sequence),
      features: part.features ?? [],
      fivePrimeOverhang: normalizeOverhang(part.fivePrimeOverhang),
      threePrimeOverhang: normalizeOverhang(part.threePrimeOverhang),
      fusionSiteOwnership: part.fusionSiteOwnership,
      fusionSiteOverlapLength: part.fusionSiteOverlapLength,
      fusionSiteRepair: part.fusionSiteRepair,
      preparedDigest: part.preparedDigest,
    }))
    : undefined;
  return {
    ok: validation.ok,
    mode: input.mode ?? "default",
    enzyme: enzyme.name,
    overhangLength: enzyme.typeIIs!.overhangLength,
    parts,
    validation,
    ...(assemblyFragments ? { assemblyFragments } : {}),
  };
}

export function domesticateGoldenGate(input: GoldenGateDomesticateInput) {
  const enzymes = (input.enzymes && input.enzymes.length > 0 ? input.enzymes : [input.enzyme ?? "BsaI"])
    .map((name) => enzymeForOperation(name));
  const sequences = input.sequences && input.sequences.length > 0
    ? input.sequences
    : [{ name: "sequence", sequence: input.sequence ?? "", features: input.features }];

  const results = sequences.map((entry, index) => {
    const plan = buildDomesticationPlan(entry.sequence, enzymes, { features: entry.features });
    return {
      name: entry.name ?? `Sequence ${index + 1}`,
      length: normalizeDna(entry.sequence).length,
      sites: plan.sites,
      indeterminateSites: plan.indeterminateSites ?? [],
      ambiguousBaseCount: plan.ambiguousBaseCount ?? 0,
      ambiguityCodes: plan.ambiguityCodes ?? [],
      proposals: plan.proposals,
      required: plan.required,
      proposalGeneration: plan.proposalGeneration,
    };
  });
  const totalSites = results.reduce((sum, result) => sum + result.sites.length, 0);
  const totalIndeterminateSites = results.reduce(
    (sum, result) => sum + result.indeterminateSites.length,
    0,
  );
  return {
    ok: totalSites === 0 && totalIndeterminateSites === 0,
    enzymes: enzymes.map((enzyme) => enzyme.name),
    totalSites,
    totalIndeterminateSites,
    results,
  };
}

export function buildGoldenGateSplitSet(input: GoldenGateSplitSetInput) {
  if (input.sequence && input.fragmentCount) {
    const split = planSplitSet(input.sequence, {
      enzyme: input.enzyme,
      fragmentCount: input.fragmentCount,
      maxFragments: input.maxFragments,
      level: input.level,
    });
    return {
      mode: "sequence",
      ...split,
      parts: split.fragments,
    };
  }

  const design = designGoldenGate({
    parts: input.parts ?? [],
    enzyme: input.enzyme,
    mode: input.mode,
    level: input.level,
    circular: input.circular,
    preserveExisting: input.preserveExisting,
    includeAssemblyFragments: true,
  });
  return {
    ok: design.ok,
    mode: input.mode ?? "default",
    enzyme: design.enzyme,
    parts: design.parts,
    validation: design.validation,
    assemblyFragments: design.assemblyFragments ?? [],
  };
}

export {
  findTypeIIsCuts,
  primerTailForTypeIIs,
  type TypeIIsCutGeometry,
};
