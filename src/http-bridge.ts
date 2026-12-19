import { hasInlinePrivateTagInMarkdown } from "../addons/gbrain/src/notebook-privacy.mjs";
import { TeamInventoryAccessError, isTeamInventoryProtectedWrite, assertTeamInventoryWriteAllowed } from "./team-inventory-access";
import { readExternalAlignerPreferences, writeExternalAlignerPreferences } from "./device-preferences";
import { captureStandaloneExportPrivacy } from "./standalone-export-privacy";
import { isVaultProgramPath } from "./vault-program-path";
import { findLibraryAnnotationUpdates, type LibraryAnnotationUpdate } from "./plasmid/library-annotation-updates";
import { generatedOutputFolder } from "./vault-names";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
import { beginAgentWrite, settleAgentWrite, updatePendingAgentWrite, AGENT_LEDGER_PATH, agentLedgerMonthPath, type AgentWriteRecord } from "./agent-write-ledger";
import { plasmidFeatureCount } from "./plasmid/display-features";
import { activeMultipartFeatures, multipartCounts, multipartSequence, translateMultipartFeature, assertNoMultipartTransform, MULTIPART_TRANSFORM_REFUSAL, isMultipartMutationPayload } from "./plasmid/multipart";
import { emitFasta } from "./plasmid/fasta-export";
import { assertPrimerLibraryOutsideExports, findUserPrimerLibraryFile, isBundledSamplePrimerPath, isExportedPrimerPath, userPrimerLibraryPath } from "./primer-library-file";
import { readGenBankArchive, genBankExportDisclosure } from "./plasmid/genbank-archive";
import { CreatedOutputPartialCommitError, flagStaleCloningProduct, StaleCloningProductError } from "./vault-created-output";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate, localDateTimeStamp } from "./util/local-date.ts";
/**
 * http-bridge.ts — localhost HTTP server for external agent access to the vault.
 *
 * Overview:
 *   Exposes structured vault reads, writes, and bioinformatics operations
 *   over Node's built-in http module so local CLI tools and MCP clients can
 *   work against live Obsidian vault state and trigger panel updates.
 *
 * Security model:
 *   The server binds ONLY to 127.0.0.1 — never 0.0.0.0 — and requires a
 *   per-start 256-bit bearer credential on every non-preflight request. The
 *   rotating credential is handed to standalone local clients through a
 *   mode-0600 runtime file, never through the vault or repository.
 *
 *   Browser-originated requests are accepted only from Obsidian's own
 *   `app://obsidian.md` origin. Requests with an explicit non-Obsidian Origin
 *   or real browser fetch-metadata headers (`Sec-Fetch-*`) are rejected. This
 *   blocks CSRF attempts from websites while still allowing local CLI/agent
 *   clients such as curl, Node fetch, the MCP proxy, and scripts. For
 *   body-carrying routes we also require `Content-Type: application/json`,
 *   which blocks simple `text/plain` cross-origin form posts from hostile
 *   websites.
 *
 * Path-traversal safety:
 *   The :name parameter in /plasmids/:name URLs is validated before any vault
 *   lookup. Names containing "..", "/", "\", or null bytes are rejected with 400.
 *   Vault lookup matches by file basename (no extension) case-insensitively.
 *
 * Shutdown:
 *   stop() calls server.close() which stops accepting new connections immediately,
 *   then gives in-flight requests up to 1 s to drain before forcing close via
 *   closeAllConnections() (Node 18.2+). Falls back to a simple close() if the
 *   method is unavailable (older Electron).
 */

import { alignSangerTraceSlice } from "./view/sanger-msa/sanger-msa-aligner";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "http";
import { createHash } from "crypto";
import { TFile, parseYaml, type App, type EventRef } from "obsidian";
import { dropPinsForRewrite, followPinsThroughEdits, followPinsThroughFeatureBlock } from "./view/translation-pin-sync";
import type { PinDelta } from "./plasmid/translation-pins";
import type { SavedInventoryView } from "./inventory-views";
import type { SavedInventoryImportMapping } from "./notebook-inventory-import";
import { DuplicateFeatureIdError } from "./plasmid/identity";
import { isDefaultScopePath, vaultExportRoots } from "./vault-scope";
import type { VaultScopeHost } from "./vault-scope";
import { NOTE_SIZE_LIMIT } from "./plasmid/vault-sequence-index";
import { notify } from "./util/notify";
import { safeErrorMessage } from "./util/safe-error";
import { reserveBridgeUndoOrder, type FeatureUndoStack, type UndoEntry } from "./undo-stack";
import { plasmidAliasFrontmatter } from "./view/plasmid-note-aliases";
import { AtomicVaultTextConflictError, atomicProcessVaultText, parseSourceFrontmatter } from "./util/source-frontmatter";
import { isResearchFrontmatterPrivate } from "./notebook-research";
import { parsePlasmidBlock } from "./plasmid/parse";
import {
  buildModelSequenceModuleRunRequest,
  modelSequenceModuleRequiresCodingContext,
  validateModelSequenceModuleProposalScope,
  type ModelSequenceModuleRunTarget,
} from "./plasmid/model-sequence-request";
import {
  extractPlasmidBlockBody,
  insertFeatureLine,
  replaceFeatureLine,
  removeFeatureLine,
  serializeFeatureLine,
} from "./plasmid/feature-yaml";
import { featureMatchesForMutation } from "./plasmid/feature-mutation";
import {
  previewSequenceEdit,
  type SequenceEditRequest,
  type SequenceEditPreview,
} from "./plasmid/sequence-edit";
import {
  applySequenceEditToSource,
  applyPlasmidTransformToSource,
  featureChangesForPlasmidTransform,
  patchPlasmidNameInSource,
} from "./plasmid/sequence-edit-source";
import {
  parseModelSequenceProposal,
  type NormalizedModelSequenceProposal,
} from "./plasmid/model-sequence-proposal";
import { parseMotifConstraints, type MotifConstraint, type MotifConstraintParseResult } from "./plasmid/motif-constraints";
import {
  applyModelSequenceProposal,
  previewModelSequenceProposal,
  type ModelSequenceProposalApplyResult,
} from "./plasmid/model-sequence-review";
import {
  resolveModelSequenceCodingContext,
  type ModelSequenceRange,
} from "./plasmid/model-sequence-context";
import { previewAgentPrimerDesign, saveAgentPrimerPair } from "./plasmid/agent-primer-design";
import type { PrimerPair } from "./plasmid/primer";
import { importBridgeTrace, TraceImportError } from "./bridge-trace-import";
import { parsePrimerLibrary, serializePrimerLibrary, buildLibraryPrimerFromSelection, validatePrimer, primerNameComparisonKey, PrimerLibrarySaveError } from "./plasmid/primer-library";
import { logActivity, processNoteTextWithActivity } from "./view/activity-log";
import {
  classifyModelSequenceDecisionSourcePrivacy,
  persistModelSequenceDecision,
  type ModelSequenceDecisionSourcePrivacy,
} from "./view/model-sequence-decision-report";
import { parseGenBank, plasmidToMarkdownNote, plasmidToGenBank } from "./plasmid/genbank";
import { normalizeFeatureSource, type Feature, type Plasmid } from "./plasmid/types";
import {
  buildWorkbenchPlasmidNote,
  canonicalizeWorkbenchSequence,
  canonicalizeWorkbenchPlasmidSequence,
} from "./plasmid/workbench-note";
import { normalizeFeatureShape } from "./plasmid/feature-shapes";
import {
  findRestrictionSites,
  findRestrictionSitesAsync,
  restrictionRecognitionSpan,
  COMMON_ENZYMES,
  ALL_ENZYMES,
  type DnaMethylationContext,
  type Enzyme,
} from "./plasmid/restrict";
import {
  mergeRestrictionEnzymes,
  normalizeCustomRestrictionEnzymeDefinition,
  restrictionEnzymeNameResolver,
  sanitizeCustomRestrictionEnzymes,
  type CustomRestrictionEnzymeDefinition,
  type RestrictionEnzymeNameResolver,
} from "./plasmid/custom-restriction-enzymes";
import { createDigestResult, digestResultPaths, type DigestResultSaveSnapshot } from "./view/digest-result-save";
import { captureResultSourceRevision, type ResultSourceRevision } from "./result-source-revision";
import { getGeneticCode } from "./plasmid/genetic-code";
import { simulateDigest, type DigestFragment } from "./plasmid/digest";
import { compareRestrictionMaps, batchDigest, findPlasmidsWithSite, type NamedPlasmid } from "./plasmid/batch";
import { translate, translateFeatureForAction, featureSequence, gcContent, findOrfsAsync, extractRange, DEFAULT_ORF_MIN_LENGTH_AA, defaultOrfFinderGeneticCode } from "./plasmid/bio";
import { exportMapAsPng } from "./view/export-map";
import { normalizeGenBankExportOptions } from "./view/export-options";
import { parseFasta, fastaRecordToPlasmid, resolveFastaImportTopology } from "./plasmid/fasta";
import { syncPlasmidMetadata } from "./view/dataview-sync";
import { needlemanWunschYielding, smithWatermanYielding, MAX_PAIRWISE_PLASMID_LENGTH } from "./plasmid/align";
import {
  prepareCircularPairwiseAlignment, applyCircularPairwiseEvidence, chooseCircularPairwiseResult, consolidatePairwiseResult, PAIRWISE_LOCAL_SCORING, type PairwiseSequenceSource,
} from "./plasmid/circular-pairwise-alignment";
import {
  analyzeProteinConsequences, indeterminateProteinConsequences,
  canonicalAlignmentFromPairwise,
  type ProteinConsequenceReport,
} from "./plasmid/protein-consequence";
import { searchUniProt } from "./protein/uniprot";
import { fetchAlphaFoldPrediction } from "./protein/alphafold";
import { fetchPdbText } from "./protein/pdb";
import { canonicalizeChimeraXStructureUrl, openInChimeraX, probeChimeraX } from "./protein/chimerax";
import { obsidianProteinHttp } from "./protein/obsidian-transport";
import { ligate } from "./plasmid/ligate";
import { designSdmPrimers, applySdmMutation, type SdmMode } from "./plasmid/sdm";
import { assembleFragments } from "./plasmid/gibson";
import { gibsonBackboneOrigin, type GibsonFragmentNamingProvenance } from "./view/gibson-utils";
import { clipFeaturesToDigestFragment } from "./plasmid/fragment-features";
import { reverseComplementPlasmid } from "./plasmid/rc-whole";
import { bpReaction, lrReaction } from "./plasmid/gateway";
import {
  captureVaultPlasmidSource, assertVaultPlasmidSourcesCurrent, promoteCloningProductPrivacy, cloningPrivacyOnCancellation,
  VaultPlasmidSourceChangedError, type VaultPlasmidSourceSnapshot,
} from "./view/cloning-workflow-safety";
import { buildCloningProductNote } from "./view/native-cloning-save";
import { simulatePcr, type PcrInput, type PcrResult } from "./plasmid/pcr";
import {
  listCodonOptimizers,
  codonOptimizationInput,
  checkedOptimizedFeatureBases,
  optimizeCodonCandidates,
  optimizeCodons,
  type CodonOptimizeOptions,
} from "./plasmid/codon-optimize";
import { listCodonUsageTables } from "./plasmid/codon-usage-tables";
import { OperationSourceError } from "./operation-source-error";
import { assertNotAgentLedgerPath, OperationRefusalError } from "./operation-refusal";
import { InventoryStockConflictError, InventoryStockOwnershipError } from "./inventory-stock-constraints";
import { INVENTORY_JOURNAL_FOLDER, INVENTORY_OPERATIONS_FOLDER, InventoryWriteReadbackError } from "./notebook-inventory";
import { progressiveAlign, resolveMsaConfiguration, type MsaInput, runExternalAligner, type ExternalAlignerOptions, assertMsaSequenceBudgets, msaExportRows, buildMsaResultFromAligned, extractMsaRegion, type MsaResult } from "./plasmid/msa";
import { prepareMsaInputs, applyMsaInputAdjustments, msaRowsWithReferenceFirst, type MsaSequenceInput } from "./plasmid/msa-input-preparation";
import { msaNoReferenceOrder, msaBridgeRows, msaRowsFromRunOrder, type MsaComparison } from "./view/msa-result-overview";
import { rotateOrigin } from "./plasmid/rotate";
import { buildCloningCanvas, type CanvasFileRef } from "./plasmid/cloning-canvas";
import {
  NATIVE_WORKFLOW_OPERATION_MANIFEST,
  getRegisteredOperations,
  findOperation,
  getOperationRevisionPolicy,
  OperationCommittedWithPostprocessingError,
  OperationPreviewWriteError,
  OperationRevisionConflictError,
  OperationRevisionRequiredError,
  operationRequiresWrites,
  operationWriteIntent,
  validateOperationInput,
  type OperationExecutionContext,
} from "./operation-registry";
import { NotebookExportPlanError } from "./notebook-export-package";
import { NotebookExportPrivacyError } from "./notebook-export-privacy";
import {
  inspectAb1AllocationClaims,
  parseAb1,
  trimByQuality,
  type Ab1ParseResult,
} from "./plasmid/ab1";
import { hasSupportedPlacement, sangerPlacementLabel } from "./plasmid/sanger-alignment-policy";
import { createMolBioId, sangerEvidenceBases, defaultSangerReviewedFeature, parseSangerDifferenceKey, parseSangerReviewedSpan, sangerReviewedSpanLabel, hydratePlasmidId, type SangerDifferenceDecision } from "./plasmid/identity";
import { readMolBioFrontmatterFromSource } from "./vault-metadata";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote, buildSangerVerificationReport } from "./plasmid/operation-report";
import { assertModuleSourceRevision, moduleFastaSourceDescription, moduleResultMarkdown, parseModuleTypedResult, prepareModuleSourceInput, selectedModuleSequence, type ModuleFastaSource, type ModuleSourceRange, type ModuleTypedResult } from "./modules/module-run-results";
import { assertGuideScanIndexApproved, assertGuideScanIndexSnapshotCurrent, captureGuideScanIndexSnapshot, guideScanProvenanceForResult, guideScanReferenceForConfig, parseGuideScanInput, parseGuideScanResult, prepareGuideScanInput, type GuideScanProvenance, type GuideScanIndexSnapshot, type GuideScanQuery } from "./modules/guidescan2";
import { formatGuideScanReview, serializeGuideScanReview } from "./modules/guidescan2-review";
import { completeModuleReportOutput, fenceModuleOutput, MAX_COMPLETE_MODULE_REPORT_BYTES } from "./modules/module-report-output";
import { compactModuleRunResult } from "../mcp-server/module-run-result.mjs";
import {
  DuplicateFeatureIdRepairConflictError,
  DuplicateFeatureIdRepairRevisionRequiredError,
  annotateDuplicatePlasmidIds,
  annotateFreshPlasmidAgainstCache,
  loadFreshVaultPlasmidByPath,
  loadVaultPlasmids,
  repairDuplicateFeatureIdsInVault,
  invalidatePlasmidCache,
  invalidatePlasmidFolderCache,
  type VaultPlasmid as IndexedVaultPlasmid,
  shouldReadFileForPlasmid,
  prepareImportedPlasmidIdentity,
  withImportedPlasmidWrite,
} from "./vault-utils";
import {
  authenticateBridgeRequest,
  authenticatedBridgeActor,
  bridgeVaultId,
  firstHeaderValue,
  generateBridgeBearerToken,
  isRestrictedBridgeBrowserRequest,
  removeBridgeTokenFile,
  writeBridgeTokenFile,
} from "./http-bridge-security";
import { configuredReportFolder, ensureGeneratedOutputFolder, generatedOutputName, outputIdentityName, sanitizeVaultSegment } from "./vault-names";
import {
  acquireVaultPathLocks,
  vaultPathLockKey,
} from "./vault-write-lock";
import {
  WritePreviewReceiptError,
  writePreviewReceiptRegistryFor,
} from "./write-preview-receipt";
import { getMolBioPlugin } from "./plugin-id";
import { buildAgentLaunchContext, type AgentTerminalPlugin } from "./agent-launch-context";
import {
  computeVaultRevision,
  normalizeVaultRevision,
  vaultRevisionEtag,
  type VaultRevision,
} from "./vault-revision";
import {
  deleteSavedEnzymeSet,
  inspectSavedEnzymeSets,
  normalizeSavedEnzymeSetName,
  sanitizeSavedEnzymeSets,
  upsertSavedEnzymeSet,
  type SavedEnzymeSetMutationReason,
  type SavedEnzymeSetResolutionIssue,
  type SavedRestrictionEnzymeSet,
} from "./plasmid/saved-enzyme-sets";
import {
  buildModuleHealthCheck,
  createLocalModuleRunScope,
  getLocalModuleVaultRoot,
  getLocalModuleAgentDraftReview,
  isLocalModuleAgentExposed,
  localModuleApprovalReadiness,
  localModuleConfigSecurityDigest,
  normalizeLocalModuleConfig,
  probeLocalModuleCommand,
  runLocalModuleCommand,
  stageLocalModuleAgentDraft,
  sanitizeLocalModuleDiagnostic,
  validateLocalModuleConfig,
  type LocalModuleConfig,
  type LocalModuleRunOptions,
  type LocalModuleValidationOptions,
} from "./modules/local-modules";
import {
  assertBridgeBatchDigestResultBudget,
  assertBridgeBatchRestrictionBudget,
  assertBridgeCodonOptimizeBudget,
  MAX_BRIDGE_CODON_OPTIMIZE_BASES,
  assertBridgeDigestResultBudget,
  assertBridgeDigestSiteBudget,
  assertBridgeOrfInputBudget,
  assertBridgeOrfResultBudget,
  assertBridgeRestrictionScanBudget,
  assertBridgeRestrictionSiteResultBudget,
  assertBridgeSangerBinaryBudget,
  assertBridgeSangerPreflightBudget,
  assertBridgeSangerResultBudget,
  assertBridgeTranslateBudget,
  assertBridgeVaultRestrictionBudget,
  MAX_BRIDGE_SANGER_AB1_BYTES,
  MAX_BRIDGE_SANGER_BASE_CALLS,
  MAX_BRIDGE_SANGER_DIRECTORY_ENTRIES,
  MAX_BRIDGE_SANGER_PEAK_POSITIONS,
  MAX_BRIDGE_SANGER_QUALITY_SCORES,
  MAX_BRIDGE_SANGER_SAMPLE_NAME_ELEMENTS,
  MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL,
  MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL,
  MAX_BRIDGE_ORF_RESULTS,
  MAX_BRIDGE_ORF_TOTAL_PROTEIN_AA,
  MAX_BRIDGE_ASSEMBLY_FRAGMENTS,
  MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES,
  MAX_BRIDGE_ASSEMBLY_TOTAL_BASES,
  normalizeBridgeAssemblyInput,
  normalizeBridgePcrInput,
  type BridgeDigestResponseBudget,
} from "./bridge-analysis-limits";

const MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT = "molbio-digest-saved-enzyme-sets-change";
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 256;
const IDEMPOTENCY_MAX_RESPONSE_BYTES = 64 * 1024;
// Keep ordinary JSON responses bounded even when a new route forgets to add a
// route-specific result budget. Direct text downloads use the same byte
// ceiling through sendBoundedTextResponse below.
const MAX_BRIDGE_JSON_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_BRIDGE_DIRECT_RESPONSE_BYTES = MAX_BRIDGE_JSON_RESPONSE_BYTES;

/**
 * A successful mutation must never be reported as a failed mutation merely
 * because its diagnostic/result payload is too large to serialize.  Keep the
 * request identity separate from the response body so sendJson can return a
 * small, truthful completion receipt after the vault write has committed.
 */
type BridgeResponseMutationContext = {
  listenerSession: object;
  method: string;
  path: string;
  /** Undefined until the execution path supplies guarded-write evidence. */
  didMutate?: boolean;
  clientDisconnectedAfterCommit?: boolean;
  parents?: Array<{ path: string; revision: string }>;
  changes?: unknown;
  summary?: string;
  finalize?: () => Promise<void>;
  completion?: Promise<void>;
  pending?: AgentWriteRecord;
  undo?: {
    file: TFile;
    stack: FeatureUndoStack;
    ready: Promise<void>;
    release: () => void;
    publish: () => void;
    entry?: UndoEntry & { agentEdit: NonNullable<UndoEntry["agentEdit"]> };
    interrupted?: boolean;
  };
  targets?: Array<{ path: string; revision?: string }>;
  targetByPath?: Map<string, { path: string; revision?: string }>;
  plannedTargets?: Array<{ path: string; revision?: string }>;
  plannedTargetIndexes?: Map<string, number>;
  parentPaths?: Set<string>;
  textChangePaths?: Set<string>;
  bulkPreviewFingerprint?: VaultRevision;
  bulkCompactChanges?: boolean;
  lastBulkLedgerCheckpointCount?: number;
  operation?: string;
  prepareText?: (path: string, source: string, next: string) => Promise<void>;
};

const AGENT_LEDGER_BULK_SUMMARY_THRESHOLD = 10;
const AGENT_LEDGER_BULK_CHECKPOINT_INTERVAL = 500;
const AGENT_LEDGER_BULK_SETTLE_TARGET_CAP = 500;

const responseMutationContexts = new WeakMap<ServerResponse, BridgeResponseMutationContext>();

// Routes whose last URL segment is a name the caller chose; their ledger label is the route's own word.
const CALLER_NAMED_ROUTE_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/plasmids\/[^/]+$/, "plasmid"],
  [/^\/plasmids\/[^/]+\/features\/[^/]+$/, "feature"],
  [/^\/primers\/.+$/, "primer"],
  [/^\/(?:restriction\/)?enzymes\/[^/]+$/, "enzyme"],
  [/^\/(?:restriction\/)?enzyme-sets\/[^/]+$/, "enzyme-set"],
  [/^\/modules\/drafts\/[^/]+$/, "module-draft"],
];

/** A ledger record's label names the route that wrote it, never text the caller put in the URL. */
export function bridgeLedgerOperation(path: string, registeredOperation?: string): string {
  if (path === "/ligate") return "ligation";
  if (path.startsWith("/operations/")) return registeredOperation ?? "operation";
  return CALLER_NAMED_ROUTE_LABELS.find(([route]) => route.test(path))?.[1]
    ?? path.split("/").filter(Boolean).at(-1) ?? "bridge";
}

function markResponseMutationCommitted(
  res: ServerResponse,
  path?: string,
  revision?: string,
): void {
  const mutation = responseMutationContexts.get(res);
  if (!mutation) return;
  mutation.didMutate = true;
  if (!path) return;
  mutation.targets ??= [];
  mutation.targetByPath ??= new Map(mutation.targets.map((target) => [target.path, target]));
  const existing = mutation.targetByPath.get(path);
  if (existing) {
    if (revision) existing.revision = revision;
  } else {
    const entry = { path, ...(revision ? { revision } : {}) };
    mutation.targetByPath.set(path, entry);
    mutation.targets.push(entry);
  }
}

function sendCommittedPostprocessingReceipt(
  res: ServerResponse,
  error: unknown,
): void {
  sendJson(res, 500, {
    error: error instanceof OperationCommittedWithPostprocessingError
      ? error.postprocessingError
      : error instanceof Error ? error.message : String(error),
    code: error instanceof OperationCommittedWithPostprocessingError
      ? error.code
      : "POSTPROCESSING_ERROR",
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

type BridgeEnzymeSetSource = "built-in" | "saved";

type BridgeEnzymeSetRecord = {
  name: string;
  source: BridgeEnzymeSetSource;
  enzymes: string[];
  enzymeCount: number;
};

type BridgeEnzymeSetIssue = SavedEnzymeSetResolutionIssue;

type CachedBridgeResponse = {
  status: number;
  body: unknown;
  /** Headers whose value is part of the mutation result (notably CAS revision headers). */
  headers?: Record<string, string>;
};

type BridgeIdempotencyRecord = {
  fingerprint: string;
  expiresAt: number;
  response: Promise<CachedBridgeResponse>;
  resolve: (response: CachedBridgeResponse) => void;
  settled: boolean;
};

const preReadRequestBodies = new WeakMap<IncomingMessage, string>();
const responseRecorders = new WeakMap<ServerResponse, (response: CachedBridgeResponse) => void>();
const responseActors = new WeakMap<ServerResponse, string>();
const responseExpectedRevisions = new WeakMap<ServerResponse, VaultRevision | undefined>();

function cachePreReadRequestBody(req: IncomingMessage, body: string): void {
  if (preReadRequestBodies.get(req) === undefined) {
    preReadRequestBodies.set(req, body);
  }
}

type BridgeSettingsCollections = {
  savedEnzymeSets?: SavedRestrictionEnzymeSet[];
  customRestrictionEnzymes?: CustomRestrictionEnzymeDefinition[];
  moduleConfigs?: LocalModuleConfig[];
  savedInventoryViews?: SavedInventoryView[];
  savedInventoryImportMappings?: SavedInventoryImportMapping[];
};

type BridgeSettingsPlugin = {
  featureUndoStack?: FeatureUndoStack;
  settings?: BridgeSettingsCollections;
  updateSettingsCollections?: (changes: BridgeSettingsCollections) => Promise<void>;
  manifest?: {
    dir?: string;
    id?: string;
  };
  saveSettings?: () => Promise<void>;
};

function canSaveSettingsCollections(plugin?: BridgeSettingsPlugin): plugin is BridgeSettingsPlugin & { settings: BridgeSettingsCollections } {
  return !!plugin?.settings && (typeof plugin.updateSettingsCollections === "function" || typeof plugin.saveSettings === "function");
}

type BridgeEnzymeSelection =
  | {
    ok: true;
    enzymes: Enzyme[];
    source: "explicit" | "common" | "all" | "saved";
    enzymeSet?: string;
    enzymeNames: string[];
  }
  | {
    ok: false;
    status: number;
    code: string;
    message: string;
  };

/** Summary row returned by GET /plasmids. Does NOT include sequence. */
export interface PlasmidSummary {
  id?: string;
  name: string;
  path: string;
  length: number;
  topology: string;
  featureCount: number;
  multipartStatus?: "absent" | "active" | "inactive";
  multipartCount?: number;
  multipartPartCount?: number;
  annotationCount?: number;
  multipartExplanation?: string;
  hasSequence: boolean;
  verificationStatus?: string;
  savedVerificationStatus?: string;
  verificationStanding?: string;
  verificationSummary?: string;
  /** Present when this note shares its construct id with another note. */
  identityConflict?: IndexedVaultPlasmid["identityConflict"];
  /** Present when repeated feature ids make feature targeting ambiguous. */
  featureIdentityConflict?: IndexedVaultPlasmid["featureIdentityConflict"];
}

type BridgePlasmidSelector = string | {
  path?: string;
  id?: string;
};

type BridgePlasmidIndex = {
  byPath: Map<string, IndexedVaultPlasmid>;
  byId: Map<string, IndexedVaultPlasmid[]>;
  byNameOrBasename: Map<string, IndexedVaultPlasmid[]>;
};

/** Detail body returned by GET /plasmids/:name. Does NOT include sequence. */
export interface PlasmidDetail {
  multipart?: { status: "active" | "inactive"; features: Array<Pick<NonNullable<Plasmid["multipart"]>["features"][number], "id" | "name" | "key" | "strand" | "parts">> };
  id?: string;
  path: string;
  name: string;
  length: number;
  topology: string;
  featureCount: number;
  multipartStatus?: "absent" | "active" | "inactive";
  multipartCount?: number;
  multipartPartCount?: number;
  annotationCount?: number;
  multipartExplanation?: string;
  hasSequence: boolean;
  revision: VaultRevision;
  verificationStatus?: string;
  savedVerificationStatus?: string;
  verificationStanding?: string;
  verificationSummary?: string;
  identityConflict?: IndexedVaultPlasmid["identityConflict"];
  featureIdentityConflict?: IndexedVaultPlasmid["featureIdentityConflict"];
  libraryAnnotationUpdates?: LibraryAnnotationUpdate[];
  features: Array<{
    id?: string;
    name: string;
    start: number;
    end: number;
    strand: number;
	    type: string;
	    color?: string;
	    shape?: string;
	    uniprot?: string;
    notes?: string;
  }>;
}

export interface HttpBridgeConfig {
  allowWrites: boolean;
  allowLocalModuleRuns: boolean;
  allowNetwork: boolean;
  chimeraXPort: number;
  externalAlignerEnabled: boolean;
  externalAlignerBinary: string;
  externalAlignerType: "clustalo" | "muscle";
  moduleConfigs?: LocalModuleConfig[];
  onModuleDraftSubmitted?: (draftId: string, label: string) => void;
}

/**
 * The bridge exposes a small number of collection-style mutations whose
 * backing state is not a plasmid note.  Keep the validator explicit so an
 * If-Match header can never be silently ignored by a newly added route.
 */
function supportsDirectRevision(method: string, path: string): boolean {
  // /ligate performs its own explicit scope diagnostic because it accepts
  // nested backbone/insert revisions rather than a single global validator.
  if (method === "POST" && path === "/ligate") return true;
  if (method === "POST" && /^\/plasmids\/[^/]+\/identity\/repair$/.test(path)) return true;
  if (method === "POST" && path === "/canvas/cloning-strategy") return true;
  if (method === "POST" && path === "/primers") return true;
  if (method === "DELETE" && /^\/primers\/.+$/.test(path)) return true;
  if (method === "POST" && (path === "/restriction/enzymes" || path === "/enzymes")) return true;
  if (method === "DELETE" && /^\/(?:restriction\/)?enzymes\/[^/]+$/.test(path)) return true;
  if (method === "POST" && (path === "/restriction/enzyme-sets" || path === "/enzyme-sets")) return true;
  if (method === "DELETE" && /^\/(?:restriction\/)?enzyme-sets\/[^/]+$/.test(path)) return true;
  if (method === "PUT" && /^\/plasmids\/[^/]+$/.test(path)) return true;
  if (method === "DELETE" && /^\/plasmids\/[^/]+$/.test(path)) return true;
  if (method === "POST" && /^\/plasmids\/[^/]+\/(?:features(?:\/(?:\d+|by-id)\/(?:nudge|reverse-strand|duplicate|preview))?|rotate|snapshot|sequence-edit(?:\/preview)?|model-sequence-proposal\/apply)$/.test(path)) return true;
  if ((method === "PUT" || method === "DELETE") && /^\/plasmids\/[^/]+\/features\/(?:\d+|by-id)$/.test(path)) return true;
  return false;
}

/** Direct writes to existing state require the revision the caller reviewed.
 * Sequence edits have a receipt alternative; primer creation checks existence
 * under the library lock. Ligation only creates a new output note. */
function requiresDirectWriteRevision(method: string, path: string): boolean {
  if (!supportsDirectRevision(method, path)) return false;
  if (path === "/ligate" || (method === "POST" && path === "/primers")) return false;
  if (/\/sequence-edit(?:\/preview)?$/.test(path)) return false;
  if (method !== "DELETE" && /\/features\/(?:\d+|by-id)(?:\/preview)?$/.test(path)) return false;
  return true;
}

function revisionReadHint(path: string): string {
  if (/^\/primers(?:\/|$)/.test(path)) return "GET /primers (molbio_list_primers with includeRevision:true)";
  if (/^\/(?:restriction\/)?enzyme/.test(path)) return "GET /restriction/enzymes or GET /restriction/enzyme-sets";
  return "GET /plasmids/:name (molbio_read_plasmid) for the source note";
}

function extractFirstPlasmidBlock(markdown: string): string | null {
  try {
    return extractPlasmidBlockBody(markdown);
  } catch {
    return null;
  }
}

function moduleInputText(body: Record<string, unknown>): string | null {
  if (typeof body.input === "string") return body.input;
  const sequences = body.sequences;
  if (Array.isArray(sequences)) {
    const rows: string[] = [];
    for (let i = 0; i < sequences.length; i++) {
      const rec: unknown = sequences[i];
      if (!isBridgeRecord(rec)) return null;
      if (typeof rec.name !== "string" || !rec.name.trim() || /[\u0000\r\n]/.test(rec.name)) return null;
      if (typeof rec.sequence !== "string") return null;
      const name = rec.name.trim();
      const sequence = rec.sequence.replace(/\s+/g, "");
      if (!sequence) return null;
      rows.push(`>${name}\n${sequence}`);
    }
    return rows.join("\n") + "\n";
  }
  if (typeof body.json === "object" && body.json !== null) {
    return JSON.stringify(body.json, null, 2);
  }
  return null;
}

interface ModelSequenceBridgeScope {
  target: ModelSequenceModuleRunTarget;
  editRange?: ModelSequenceRange;
  task?: "infill-sequence";
}

function modelRequestMotifConstraints(body: Record<string, unknown>, input?: Record<string, unknown>): MotifConstraintParseResult {
  let constraints: MotifConstraint[] | undefined;
  for (const declaration of [body.motifConstraints, body.constraints, input?.motifConstraints, input?.constraints]) {
    if (declaration == null) continue;
    const parsed = parseMotifConstraints(declaration);
    if (!parsed.ok) return parsed;
    if (constraints && JSON.stringify(parsed.constraints) !== JSON.stringify(constraints)) {
      return { ok: false, errors: ["Conflicting motifConstraints or constraints declarations in the model request."] };
    }
    constraints = parsed.constraints;
  }
  return { ok: true, constraints: constraints ?? [] };
}

function modelRequestRange(body: Record<string, unknown>, input: Record<string, unknown> | undefined, plasmid: Plasmid):
  { ok: true; range?: ModelSequenceModuleRunTarget["range"] } | { ok: false; message: string } {
  const selection = isBridgeRecord(input?.selection) ? input.selection : undefined;
  const target = isBridgeRecord(input?.target) ? input.target : undefined;
  const ranges = [body.range, input?.range, target?.range];
  if (selection && ["start", "end", "startBp", "endBp"].some(key => key in selection)) ranges.push(selection);
  let range: ModelSequenceRange | undefined;
  const featureIds = [body.featureId, input?.featureId, selection?.featureId];
  for (const raw of ranges) {
    if (raw == null) continue;
    if (!isBridgeRecord(raw)) return { ok: false, message: '"range" must be an object with start and end when provided.' };
    const start = Number(raw.start ?? raw.startBp);
    const end = Number(raw.end ?? raw.endBp);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1 || start > plasmid.length || end > plasmid.length) {
      return { ok: false, message: `"range.start"/"range.startBp" and "range.end"/"range.endBp" must be integers in [1..${plasmid.length}].` };
    }
    if (start > end && plasmid.topology !== "circular") return { ok: false, message: "Origin-wrapping ranges require a circular plasmid." };
    if (range && (range.start !== start || range.end !== end)) return { ok: false, message: "Conflicting ranges in the model request." };
    range = { start, end };
    featureIds.push(raw.featureId);
  }
  let featureId: string | undefined;
  for (const raw of featureIds) {
    if (raw == null) continue;
    if (typeof raw !== "string" || !raw.trim()) return { ok: false, message: '"featureId" must be a non-empty stable feature ID when provided.' };
    if (featureId && featureId !== raw.trim()) return { ok: false, message: "Conflicting feature IDs in the model request." };
    featureId = raw.trim();
  }
  return { ok: true, range: range && featureId ? { ...range, featureId } : range };
}

function moduleSourceRequest(body: Record<string, unknown>): { path: string; revision: VaultRevision; start: number; end: number } | null {
  if (body.source === undefined) return null;
  const raw = body.source;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BridgeHttpError(400, "INVALID_FIELD", "source must contain path, revision, start and end.");
  const source = raw as Record<string, unknown>;
  const revision = normalizeVaultRevision(source.revision);
  if (typeof source.path !== "string" || !source.path.endsWith(".md") || source.path.startsWith("/")
    || source.path.split("/").some((part) => !part || part === "." || part === "..")
    || !revision || !Number.isSafeInteger(source.start) || !Number.isSafeInteger(source.end)) {
    throw new BridgeHttpError(400, "INVALID_FIELD", "source needs a vault note path, strong revision, and 1-based inclusive start and end.");
  }
  return { path: source.path, revision, start: source.start as number, end: source.end as number };
}

function moduleOperationInputSchema(config: LocalModuleConfig): Record<string, unknown> {
  const reportControls = {
    source: {
      type: "object",
      description: "Source note path, strong revision, and 1-based inclusive range. MolBio reads the bases.",
      properties: {
        path: { type: "string" }, revision: { type: "string" },
        start: { type: "integer" }, end: { type: "integer" },
      },
      required: ["path", "revision", "start", "end"],
    },
    saveLocation: {
      type: "string", enum: ["beside", "inside"],
      description: "Save beside the source note or inside it; defaults to beside.",
    },
    saveReport: {
      type: "boolean",
      description: "Persist a durable module-run report. Defaults to true and requires bridge writes.",
    },
    write: {
      type: "boolean",
      description: "Alias for saveReport. Set false for a read-only module preview.",
    },
  };
  if (guideScanReferenceForConfig(config)) {
    return {
      type: "object",
      properties: {
        input: { type: "string", description: "GuideScan2 CSV input containing existing SpCas9 guide spacers." },
        saveReport: reportControls.saveReport,
        write: reportControls.write,
      },
      required: ["input"],
      additionalProperties: false,
    };
  }
  if (config.kind === "msa" || config.toolClass === "msa" || config.toolClass === "motif-scan" || config.inputFormat === "fasta") {
    return {
      type: "object",
      properties: {
        input: { type: "string", description: `Raw ${config.inputFormat} input text.` },
        sequences: {
          type: "array",
          description: "Optional sequence objects; converted to FASTA before execution.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, pattern: "\\S" },
              sequence: { type: "string", minLength: 1, pattern: "\\S" },
            },
            required: ["name", "sequence"],
          },
        },
        ...reportControls,
      },
      oneOf: [
        { required: ["input"] },
        { required: ["sequences"] },
        { required: ["source"] },
      ],
    };
  }
  return {
    type: "object",
    properties: {
      input: { type: "string", description: `Raw ${config.inputFormat} input text.` },
      json: { type: "object", description: "JSON payload converted to formatted JSON input." },
      ...reportControls,
    },
    oneOf: [
      { required: ["input"] },
      { required: ["json"] },
      { required: ["source"] },
    ],
  };
}

/**
 * Local module execution is analysis-only only when the caller explicitly
 * disables the default durable report. Keep this decision centralized so the
 * direct `/modules/:id/run` route and the dynamic `/operations/module-*`
 * route share the same write gate semantics.
 */
function moduleWriteIntent(input: unknown): "write" | "preview" {
  if (!isBridgeRecord(input)) return "write";
  const saveReport = input.saveReport;
  const write = input.write;
  // Both names control the same durable-report decision. A contradictory
  // payload must stay on the write-gated branch; otherwise `{saveReport:true,
  // write:false}` could pass the preview gate and then execute with ambiguous
  // semantics. Schema/type validation below rejects malformed aliases.
  if (saveReport !== undefined && typeof saveReport !== "boolean") return "write";
  if (write !== undefined && typeof write !== "boolean") return "write";
  if (saveReport !== undefined && write !== undefined && saveReport !== write) return "write";
  return saveReport === false || write === false ? "preview" : "write";
}

function validateModuleReportControls(body: Record<string, unknown>): string | undefined {
  for (const key of ["saveReport", "write"] as const) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") {
      return `"${key}" must be a boolean when provided.`;
    }
  }
  if (
    body.saveReport !== undefined
    && body.write !== undefined
    && body.saveReport !== body.write
  ) {
    return '"saveReport" and "write" must agree when both are provided.';
  }
  return undefined;
}

function moduleExamplePayload(config: LocalModuleConfig): Record<string, unknown> {
  if (guideScanReferenceForConfig(config)) {
    return { input: prepareGuideScanInput([{ id: "example", spacer: "ACGTACGTACGTACGTACGT" }]), saveReport: false };
  }
  if (config.inputFormat === "json") {
    return { json: { source: "MolBio example", sequence: "ATGCGTACGTAGCTAGCTAG" } };
  }
  if (config.kind === "msa" || config.toolClass === "msa" || config.toolClass === "motif-scan" || config.inputFormat === "fasta") {
    return {
      sequences: [
        { name: "sample_a", sequence: "ATGCGTACGTAGCTAGCTAG" },
        { name: "sample_b", sequence: "ATGCGTACGTACTAGCTAG" },
      ],
    };
  }
  if (config.inputFormat === "csv") return { input: "name,sequence\nsample,ATGCGTACGTAG\n" };
  if (config.inputFormat === "tsv") return { input: "name\tsequence\nsample\tATGCGTACGTAG\n" };
  return { input: "ATGCGTACGTAGCTAGCTAG\n" };
}

function moduleContract(
  config: LocalModuleConfig,
  options: LocalModuleValidationOptions = {},
): Record<string, unknown> {
  const guideScanReference = guideScanReferenceForConfig(config);
  const readiness = localModuleApprovalReadiness(config, options);
  return {
    schemaVersion: config.schemaVersion,
    toolClass: config.toolClass,
    capabilities: config.capabilities ?? [],
    acceptedArtifactTypes: config.acceptedArtifactTypes ?? [],
    outputArtifactTypes: config.outputArtifactTypes ?? [],
    permissions: config.permissions ?? [],
    requestedEnvironmentVariables: config.environmentAllowlist ?? [],
    inputFormat: config.inputFormat,
    outputFormat: config.outputFormat,
    requiredOutputHeaders: config.requiredOutputHeaders ?? [],
    inputBinding: config.inputBinding,
    outputBinding: config.outputBinding,
    reportKind: config.reportKind,
    canWrite: true,
    writeIntentPolicy: "previewable",
    writeIntentField: "saveReport",
    configSha256: localModuleConfigSecurityDigest(config),
    executableSha256: readiness.currentAttestation?.executable.sha256,
    executionManifestSha256: readiness.currentAttestation?.executionManifestSha256,
    ...(guideScanReference ? {
      guideScanReference: {
        assembly: guideScanReference.assembly,
        accession: guideScanReference.accession,
        toolVersion: guideScanReference.toolVersion,
        mismatches: guideScanReference.mismatches,
        rnaBulges: guideScanReference.rnaBulges,
        dnaBulges: guideScanReference.dnaBulges,
      },
    } : {}),
    containmentPolicyVersion: readiness.currentAttestation?.executionManifest.containmentPolicyVersion,
    configuredManifestFiles: readiness.currentAttestation?.executionManifest.closure.map((entry) => ({
      role: entry.role,
      realpath: entry.realpath,
      sha256: entry.sha256,
    })) ?? [],
    approval: {
      configured: readiness.configured,
      validated: readiness.validated,
      probed: readiness.probed,
      fixtureTested: readiness.fixtureTested,
      localApproved: readiness.localApproved,
      agentApproved: readiness.agentApproved,
    },
    examplePayload: moduleExamplePayload(config),
  };
}

function truncateForReport(value: string, max = 20_000): string {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, max)}\n\n[truncated ${text.length - max} characters]`;
}

// ────────────────────────────────────────────────────────────────────────────
// Name validation — reject path-traversal attempts
// ────────────────────────────────────────────────────────────────────────────

/**
 * Return the sanitized name, or null if the name contains characters that
 * could enable path traversal or injection. We operate on bare basenames
 * (no directory separators, no ".." sequences, no null bytes).
 */
function sanitizeName(raw: string): string | null {
  // Reject ASCII controls so route-derived names cannot inject line breaks
  // into logs, audit summaries, Markdown, or downstream process arguments.
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  // Reject any directory-separator characters.
  if (raw.includes("/") || raw.includes("\\")) return null;
  // Reject ".." anywhere in the name — even "foo..bar" is suspicious.
  if (raw.includes("..")) return null;
  // Reject empty string.
  if (raw.trim().length === 0) return null;
  return raw;
}

export type BridgeRenameNameValidation =
  | { ok: true; name: string }
  | { ok: false; message: string };

/**
 * A rename becomes both a Markdown H1 and a cross-platform filename stem.
 * Reject unsafe/ambiguous input instead of silently rewriting it, so callers
 * always know the exact identity they asked Obsidian to create.
 */
export function validateBridgeRenameName(raw: unknown): BridgeRenameNameValidation {
  if (typeof raw !== "string") {
    return { ok: false, message: '"newName" is required and must be a string.' };
  }
  const name = raw.trim();
  if (!name) return { ok: false, message: '"newName" must not be empty.' };
  if (name.length > 120) {
    return { ok: false, message: '"newName" must contain at most 120 characters.' };
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, message: '"newName" must not contain control characters.' };
  }
  if (/[\\/:*?"<>|#^[\]]/.test(name) || name.includes("..")) {
    return {
      ok: false,
      message: '"newName" contains characters that are unsafe in a vault filename or wikilink.',
    };
  }
  if (/[. ]$/.test(name)) {
    return { ok: false, message: '"newName" must not end with a dot or space.' };
  }
  if (/\.md$/i.test(name)) {
    return { ok: false, message: '"newName" must be a note name, without the .md extension.' };
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name)) {
    return { ok: false, message: '"newName" is reserved by common filesystems.' };
  }
  return { ok: true, name };
}

function bridgeActorForResponse(res: ServerResponse): string {
  const actor = responseActors.get(res) ?? "http-bridge";
  return actor === "http-bridge:mcp-server" ? "mcp" : actor;
}

// ────────────────────────────────────────────────────────────────────────────
// Response helpers
// ────────────────────────────────────────────────────────────────────────────

/** Common headers added to every response. */
function setCommonHeaders(res: ServerResponse): void {
  // No wildcard CORS. CORS is conditionally set in handleRequest based on
  // the incoming Origin header (only app://obsidian.md is allowed).
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function attachmentHeader(filename: string): string {
  const fallback = filename
    .replace(/[\u0000-\u001f\u007f"\\;/]+/g, "_")
    .replace(/[^\x20-\x7e]/g, "_") || "molbio-export";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const responseActivityWarnings = new WeakMap<ServerResponse, string[]>();

/** Post-commit Activity failures must survive response construction and idempotent replay. */
async function logBridgeActivity(res: ServerResponse, ...args: Parameters<typeof logActivity>): Promise<boolean> {
  const mutation = responseMutationContexts.get(res);
  // Registered-operation ownership checks bind the route's original summary.
  if (mutation && !mutation.path.startsWith("/operations/")) mutation.summary = args[3];
  const options = args[7] ?? {};
  const prepareText = mutation?.prepareText;
  const undo = mutation?.undo?.file === args[1] ? mutation.undo : undefined;

  args[7] = { ...options, ...(prepareText || options.beforeWrite ? { beforeWrite: async (source, next) => {
    if (undo?.entry && source !== undo.entry.agentEdit.expectedSource) undo.interrupted = true;
    if (options.beforeWrite) await options.beforeWrite(source, next);
    await prepareText?.(args[1].path, source, next);
  } } : {}), onSaved: (source) => {
    if (mutation) markResponseMutationCommitted(res, args[1].path, computeVaultRevision(source));
    if (undo?.entry && !undo.interrupted) undo.entry.agentEdit.expectedSource = source;
    options.onSaved?.(source);
  } };
  let recorded = false;
  try { recorded = await logActivity(...args); } catch { /* Report the durable write below. */ }
  if (!recorded) {
    const warnings = responseActivityWarnings.get(res) ?? [];
    const detail = `${args[2]} on ${args[1].path} was not recorded in Activity.`;
    // Golden Gate can still compensate for its write when Activity fails.
    warnings.push(mutation?.path === "/operations/golden_gate_create_construct"
      ? `Save finalization failed. ${detail}` : `Write completed, but ${detail}`);
    responseActivityWarnings.set(res, warnings);
  }
  return recorded;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  let responseStatus = status;
  let responseBody = body;
  const mutation = responseMutationContexts.get(res);
  // A partial trace import has its own exact failure receipt and settled targets.
  const partialImport = mutation?.path === "/sanger/import" && isBridgeRecord(body) && body.code === "IMPORT_PARTIAL";
  if (mutation?.didMutate === true && responseStatus >= 400 && !partialImport) {
    const headerRevision = res.getHeader("X-MolBio-Revision");
    const revision = typeof headerRevision === "string" ? headerRevision : undefined;
    const targets = (mutation.targets ?? []).map((target, index, all) => ({
      ...target,
      ...(target.revision || !revision || all.length !== 1 || index !== 0 ? {} : { revision }),
    }));
    const failure = isBridgeRecord(responseBody) ? responseBody : {};
    responseStatus = 200;
    responseBody = {
      ok: true,
      completed: true,
      retrySafe: false,
      nonRetryable: true,
      outcome: mutation.clientDisconnectedAfterCommit
        ? "COMMITTED_AFTER_CLIENT_DISCONNECT"
        : "COMMITTED_WITH_POSTPROCESSING_ERROR",
      code: "MUTATION_COMMITTED_POSTPROCESSING_FAILED",
      message: "The mutation committed, but response construction or post-processing failed. Do not retry this request without first inspecting current vault state.",
      method: mutation.method,
      path: mutation.path,
      ...(targets.length > 0 ? { targets } : {}),
      postprocessingError: sanitizeLocalModuleDiagnostic(
        typeof failure.error === "string"
          ? failure.error
          : typeof failure.message === "string"
            ? failure.message
            : "Post-processing failed after the durable commit.",
      ),
      originalFailureCode: typeof failure.code === "string" ? failure.code : undefined,
      originalStatus: status,
    };
  }
  const activityWarnings = responseActivityWarnings.get(res);
  if (activityWarnings?.length && responseStatus >= 200 && responseStatus < 300 && isBridgeRecord(responseBody)) {
    responseStatus = 200;
    responseBody = { ...responseBody, activityRecorded: false,
      outcome: responseBody.outcome ?? "COMMITTED_WITH_WARNING", retrySafe: false, nonRetryable: true,
      warnings: [...(Array.isArray(responseBody.warnings) ? responseBody.warnings : []), ...activityWarnings] };
  }
  let payload = JSON.stringify(responseBody) ?? "null";
  if (Buffer.byteLength(payload, "utf8") > MAX_BRIDGE_JSON_RESPONSE_BYTES) {
    if (mutation?.didMutate === true && responseStatus >= 200 && responseStatus < 300) {
      // The mutation is already durable at this point.  A 500 would invite a
      // retry and can duplicate auto-suffixed exports or other create flows.
      // Preserve the original success status and return a bounded receipt;
      // callers can inspect the declared output paths/current vault state.
      responseBody = {
        ok: true,
        completed: true,
        retrySafe: false,
        nonRetryable: true,
        responseOmitted: true,
        code: "MUTATION_COMPLETED_RESPONSE_TOO_LARGE",
        message:
          "The mutation completed, but its full JSON result exceeded the bridge response limit. Inspect current vault state before retrying.",
        method: mutation.method,
        path: mutation.path,
        ...(mutation.clientDisconnectedAfterCommit
          ? { outcome: "COMMITTED_AFTER_CLIENT_DISCONNECT" }
          : { outcome: "COMMITTED" }),
        maxBytes: MAX_BRIDGE_JSON_RESPONSE_BYTES,
      };
    } else if (mutation && mutation.didMutate === undefined && responseStatus >= 200 && responseStatus < 300) {
      // Direct write-capable handlers do not automatically prove that their
      // durable boundary was crossed.  Never turn request classification into
      // a false completion receipt; callers must inspect state before retrying.
      responseStatus = 500;
      responseBody = {
        ok: false,
        completed: null,
        responseOmitted: true,
        outcome: "COMMIT_STATE_UNKNOWN",
        code: "MUTATION_COMMIT_STATE_UNKNOWN",
        message:
          "The write-capable request returned an oversized result, but the bridge has no guarded-write evidence for whether it committed. Inspect current vault state before retrying.",
        method: mutation.method,
        path: mutation.path,
        maxBytes: MAX_BRIDGE_JSON_RESPONSE_BYTES,
      };
    } else {
      responseStatus = 500;
      responseBody = {
        error: "Bridge JSON response exceeded its byte limit; inspect the source or use the documented streaming export route.",
        code: "RESPONSE_TOO_LARGE",
        maxBytes: MAX_BRIDGE_JSON_RESPONSE_BYTES,
      };
    }
    payload = JSON.stringify(responseBody);
  }
  setCommonHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  // Capture revision headers after the handler has set them but before the
  // response is committed. Idempotent replays must describe the same vault
  // revision as the original response, not merely repeat its JSON body.
  const replayHeaders: Record<string, string> = {};
  for (const name of ["ETag", "X-MolBio-Revision"]) {
    const value = res.getHeader(name);
    if (typeof value === "string") replayHeaders[name] = value;
    else if (typeof value === "number" || typeof value === "boolean") replayHeaders[name] = String(value);
    else if (Array.isArray(value)) replayHeaders[name] = value.map(String).join(", ");
  }
  const finish = () => {
    responseRecorders.get(res)?.({ status: responseStatus, body: responseBody,
      ...(Object.keys(replayHeaders).length > 0 ? { headers: replayHeaders } : {}) });
    res.writeHead(responseStatus); res.end(payload);
  };
  if (mutation?.pending && mutation.finalize) {
    const finalize = mutation.finalize; mutation.finalize = undefined;
    mutation.completion = finalize().catch(() => {
      if (mutation.didMutate && !partialImport) responseStatus = 200;
      responseBody = { ...(isBridgeRecord(responseBody) ? responseBody : { result: responseBody }),
        ledgerRecorded: false,
        ...(mutation.didMutate ? {
          outcome: isBridgeRecord(responseBody) ? responseBody.outcome ?? "COMMITTED_WITH_WARNING" : "COMMITTED_WITH_WARNING",
          retrySafe: false, nonRetryable: true,
          ...(mutation.method === "DELETE" && /^\/plasmids\/[^/]+$/.test(mutation.path) ? { activityRecorded: false } : {}),
        } : {}),
        warnings: [...(isBridgeRecord(responseBody) && Array.isArray(responseBody.warnings) ? responseBody.warnings : []),
          partialImport ? "The trace changed, but its pending ledger record could not be settled. Check vault permissions and disk space."
            : mutation.didMutate ? "The write completed, but its pending ledger record could not be settled. Check vault permissions and disk space."
            : "The write did not complete, but its pending ledger record could not be settled. Check vault permissions and disk space."] };
      payload = JSON.stringify(responseBody);
    }).then(finish);
  } else finish();
}

/** Private by its front matter or stored note metadata, as Share reads them; unreadable front matter counts as private. */
function sourceIsPrivate(source: string): boolean {
  if (hasInlinePrivateTagInMarkdown(source)) return true;
  const metadata = parseSourceFrontmatter(source);
  if (metadata.present && !metadata.frontmatter) return true;
  return isResearchFrontmatterPrivate(readCloningNoteMetadata(source, metadata.frontmatter));
}

function sendError(res: ServerResponse, status: number, message: string, code: string): void {
  sendJson(res, status, { error: message, code });
}

// Errors that many routes return, each worded in one place.
function sendInvalidName(res: ServerResponse): void {
  sendError(res, 400, "Invalid plasmid name: rejected due to path-traversal characters.", "INVALID_NAME");
}

function sendInvalidJson(res: ServerResponse): void {
  sendError(res, 400, "Invalid JSON body", "INVALID_JSON");
}

function sendInvalidBody(res: ServerResponse): void {
  sendError(res, 400, "Request body must be a JSON object.", "INVALID_BODY");
}

function sendPlasmidNotFound(res: ServerResponse, name: string): void {
  sendError(res, 404, `No plasmid note found with name "${name}".`, "NOT_FOUND");
}

function sendNoPlasmidBlock(res: ServerResponse, path: string): void {
  sendError(res, 404, `File "${path}" does not contain a plasmid block.`, "NO_PLASMID_BLOCK");
}

function sendBoundedTextResponse(
  res: ServerResponse,
  status: number,
  body: string,
  contentType: string,
  headers: Readonly<Record<string, string>> = {},
): boolean {
  const byteLength = Buffer.byteLength(body, "utf8");
  if (byteLength > MAX_BRIDGE_DIRECT_RESPONSE_BYTES) {
    sendJson(res, 413, {
      error: `Direct response exceeds ${MAX_BRIDGE_DIRECT_RESPONSE_BYTES} byte limit`,
      code: "RESPONSE_TOO_LARGE",
      maxBytes: MAX_BRIDGE_DIRECT_RESPONSE_BYTES,
    });
    return false;
  }
  setCommonHeaders(res);
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", byteLength);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.writeHead(status);
  res.end(body);
  return true;
}

function parseExpectedRevisionHeader(req: IncomingMessage): VaultRevision | undefined {
  const raw = firstHeaderValue(req.headers["if-match"]);
  if (raw == null) return undefined;
  const normalized = normalizeVaultRevision(raw);
  if (!normalized) throw new InvalidVaultRevisionError();
  return normalized;
}

function setRevisionHeaders(res: ServerResponse, revision: VaultRevision): void {
  // ETag is the standards-friendly transport form; the explicit header is
  // convenient for clients that cannot access response headers (for example
  // a raw-note proxy that only forwards text).
  res.setHeader("ETag", vaultRevisionEtag(revision));
  res.setHeader("X-MolBio-Revision", revision);
}

function uniqueByName<T extends { name: string }>(items: T[]): T[] {
  return [...new Map(items.map((item) => [item.name, item])).values()];
}

function namedPlasmidSequenceStats(plasmids: NamedPlasmid[]): { totalSequenceBases: number } {
  return {
    totalSequenceBases: plasmids.reduce((sum, entry) => sum + (entry.plasmid.sequence?.length ?? 0), 0),
  };
}

function maybeOmitDigestFragmentSequences(
  fragments: DigestFragment[],
  omitSequences: boolean,
): DigestFragment[] {
  if (!omitSequences) return fragments;
  return fragments.map((fragment) => ({ ...fragment, sequence: null }));
}

function isJsonContentType(req: IncomingMessage): boolean {
  const contentType = firstHeaderValue(req.headers["content-type"]);
  if (!contentType) return false;
  return contentType.split(";")[0].trim().toLowerCase() === "application/json";
}

function isAllowedStructureUrl(raw: string): boolean {
  try {
    canonicalizeChimeraXStructureUrl(raw);
    return true;
  } catch {
    return false;
  }
}

function parseBooleanQuery(value: string | null, fallback: boolean): boolean {
  if (value == null || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return fallback;
}

/** Parse a query integer without coercing malformed prefixes or decimals. */
export function parseStrictIntegerQuery(value: string | null): number | undefined {
  if (value == null || value.trim() === "") return undefined;
  const normalized = value.trim();
  if (!/^[+-]?\d+$/.test(normalized)) return undefined;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function hasNonEmptyQueryValue(value: string | null): value is string {
  return value !== null && value.trim() !== "";
}

class BridgeHttpError extends Error {
  status: number;
  code: string;
  extras?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    extras?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.extras = extras;
  }
}

function sendBodyReadError(res: ServerResponse, error: unknown): void {
  // Size and deadline failures are part of the public HTTP contract. Preserve
  // their 413/408 status and stable codes by letting the dispatcher format
  // them. Unexpected stream failures get a generic client-safe envelope.
  if (error instanceof BridgeHttpError) throw error;
  sendError(res, 400, "Unable to read request body.", "BODY_READ_ERROR");
}

function enforceBridgeSangerInputBudget(byteLength: number): void {
  try {
    assertBridgeSangerBinaryBudget(byteLength);
  } catch (err) {
    throw new BridgeHttpError(
      413,
      "SANGER_INPUT_TOO_LARGE",
      err instanceof Error ? err.message : String(err),
      {
        sizeBytes: byteLength,
        maxBytes: MAX_BRIDGE_SANGER_AB1_BYTES,
      },
    );
  }
}

function enforceBridgeSangerPreflightBudget(buffer: ArrayBuffer): void {
  const claims = inspectAb1AllocationClaims(buffer);
  try {
    assertBridgeSangerPreflightBudget(claims);
  } catch (err) {
    throw new BridgeHttpError(
      422,
      "ANALYSIS_TOO_LARGE",
      err instanceof Error ? err.message : String(err),
      {
        directoryEntryCount: claims.directoryEntryCount,
        channelSampleCounts: claims.dataChannels.map((channel) => ({
          tagNumber: channel.tagNumber,
          sampleCount: channel.sampleCount,
        })),
        declaredBaseCalls: claims.baseCallCount,
        declaredPeakPositions: claims.peakPositionCount,
        declaredQualityScores: claims.qualityScoreCount,
        declaredSampleNameElements: claims.sampleNameElementCount,
        maxDirectoryEntries: MAX_BRIDGE_SANGER_DIRECTORY_ENTRIES,
        maxChannelSamples: MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL,
        maxTotalChannelSamples: MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL,
        maxBaseCalls: MAX_BRIDGE_SANGER_BASE_CALLS,
        maxPeakPositions: MAX_BRIDGE_SANGER_PEAK_POSITIONS,
        maxQualityScores: MAX_BRIDGE_SANGER_QUALITY_SCORES,
        maxSampleNameElements: MAX_BRIDGE_SANGER_SAMPLE_NAME_ELEMENTS,
      },
    );
  }
}

function enforceBridgeSangerResultBudget(parsed: Ab1ParseResult): void {
  const channelSampleCounts = [...parsed.channels.values()].map((channel) => channel.values.length);
  const totalChannelSamples = channelSampleCounts.reduce((sum, count) => sum + count, 0);
  try {
    assertBridgeSangerResultBudget({
      channelSampleCounts,
      baseCallCount: parsed.baseCalls.length,
      traceLength: parsed.traceLength,
    });
  } catch (err) {
    throw new BridgeHttpError(
      422,
      "RESULT_TOO_LARGE",
      err instanceof Error ? err.message : String(err),
      {
        traceLength: parsed.traceLength,
        baseCallCount: parsed.baseCalls.length,
        totalChannelSamples,
        maxTraceLength: MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL,
        maxBaseCalls: MAX_BRIDGE_SANGER_BASE_CALLS,
        maxTotalChannelSamples: MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL,
      },
    );
  }
}

/**
 * Sentinel errors thrown from inside vault.process callbacks
 * so the outer handler can translate them to the right HTTP status without
 * letting the callback's return value commit a bogus write. Each represents
 * a 404 (entity disappeared between request and atomic re-read) or a 409
 * (entity moved / was renamed between request and atomic re-read).
 */
class PrimerNotFoundError extends Error {
  constructor(public readonly primerName: string) {
    super(`Primer "${primerName}" not found.`);
    this.name = "PrimerNotFoundError";
  }
}

class PrimerValidationError extends Error {
  constructor(
    public readonly code: "DUPLICATE_PRIMER" | "INVALID_FIELD",
    message: string,
  ) {
    super(message);
    this.name = "PrimerValidationError";
  }
}

class FeatureNotFoundError extends Error {
  constructor(public readonly yamlIndex: number, public readonly featureCount: number) {
    super(`Feature index ${yamlIndex} not found (plasmid has ${featureCount} features).`);
    this.name = "FeatureNotFoundError";
  }
}

class FeatureMovedError extends Error {
  constructor(public readonly featureRef: string) {
    super(`Feature ${featureRef} was moved, duplicated, or changed by a concurrent write; retry the request.`);
    this.name = "FeatureMovedError";
  }
}

class PlasmidBlockMissingError extends Error {
  constructor(public readonly filePath: string) {
    super(`File "${filePath}" does not contain a plasmid block.`);
    this.name = "PlasmidBlockMissingError";
  }
}

class PlasmidBlockParseError extends Error {
  constructor(public readonly detail: string) {
    super(`Plasmid block parse error: ${detail}`);
    this.name = "PlasmidBlockParseError";
  }
}

class PlasmidSourceDriftError extends Error {
  constructor(public readonly detail: string) {
    super(`Plasmid source changed during atomic write: ${detail}`);
    this.name = "PlasmidSourceDriftError";
  }
}

class InvalidVaultRevisionError extends Error {
  constructor() {
    super(
      'If-Match must contain one sha256:<64 lowercase hexadecimal> revision, optionally wrapped as an HTTP ETag ("sha256:...").',
    );
    this.name = "InvalidVaultRevisionError";
  }
}

class RevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;

  constructor(
    public readonly expected: VaultRevision,
    public readonly current: VaultRevision,
    public readonly source?: "backbone" | "insert" | "source",
    public readonly target?: { id?: string; name: string; path: string },
  ) {
    super(
      source
        ? `The ${source} plasmid note changed since the supplied revision; re-read that source and retry.`
        : "The plasmid note changed since the supplied revision; re-read it and retry.",
    );
    this.name = "RevisionConflictError";
  }
}

type ModelSequenceProposalPayload =
  | { ok: true; proposalRaw: unknown; index: number }
  | { ok: false; error: string };

function extractModelSequenceProposalPayload(raw: unknown): ModelSequenceProposalPayload {
  if (!isBridgeRecord(raw)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const looksLikeRawProposal =
    raw.kind === "model-sequence-proposal" ||
    isBridgeRecord(raw.target) ||
    typeof raw.model === "string" ||
    typeof raw.intent === "string" ||
    Array.isArray(raw.warnings) ||
    ["proposals", "edits", "candidates", "suggestions"].some((key) => Array.isArray(raw[key]));
  const wrapped = !looksLikeRawProposal && isBridgeRecord(raw.proposal);
  const indexRaw = raw.index ?? raw.proposalIndex ?? raw.selectedIndex;
  const index = indexRaw == null ? 0 : Number(indexRaw);
  if (!Number.isInteger(index) || index < 0) {
    return { ok: false, error: '"index" must be a zero-based non-negative integer when provided.' };
  }
  return {
    ok: true,
    proposalRaw: wrapped ? raw.proposal : raw,
    index,
  };
}

function isBridgeRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function operationContextPath(input: unknown): string | undefined {
  if (!isBridgeRecord(input)) return undefined;
  for (const key of [
    "contextPath",
    "path",
    "notePath",
    "plasmidPath",
    "sourcePath",
    "targetPlasmidPath",
    "targetPath",
    "outputPath",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const target = input.target;
  if (isBridgeRecord(target) && typeof target.path === "string" && target.path.trim()) {
    return target.path.trim();
  }
  return undefined;
}

function operationRevisionTarget(
  input: unknown,
  policy: ReturnType<typeof getOperationRevisionPolicy>,
): string | undefined {
  if (policy.mode !== "source" || !isBridgeRecord(input)) return undefined;
  for (const key of policy.sourcePathKeys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function exactTargetUrl(
  record: Record<string, unknown>,
  pathKeys: readonly string[] = ["path"],
  idKeys: readonly string[] = ["id"],
): URL {
  const url = new URL("http://localhost/");
  const path = pathKeys
    .map((key) => record[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const id = idKeys
    .map((key) => record[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (path) url.searchParams.set("path", path.trim());
  if (id) url.searchParams.set("id", id.trim());
  return url;
}

/** Convert GET query parameters into the object shape used by operations. */
function operationQueryInput(url: URL): Record<string, string | string[]> {
  // Query keys are caller controlled. A normal object turns `__proto__`,
  // `constructor`, and friends into prototype behavior rather than ordinary
  // operation input fields.
  const input = Object.create(null) as Record<string, string | string[]>;
  for (const [key, value] of url.searchParams.entries()) {
    const prior = input[key];
    if (prior === undefined) {
      input[key] = value;
    } else if (Array.isArray(prior)) {
      prior.push(value);
    } else {
      input[key] = [prior, value];
    }
  }
  return input;
}

// ────────────────────────────────────────────────────────────────────────────
// Body reading helper
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_BRIDGE_BODY_MAX_BYTES = 2 * 1024 * 1024;
const MAX_INVENTORY_BULK_IMPORT_HTTP_BODY_BYTES = 18 * 1024 * 1024;
const DEFAULT_BRIDGE_BODY_TIMEOUT_MS = 15_000;
// Base64 expands by 4/3. Leave a small fixed allowance for the JSON wrapper so
// POST /sanger/parse can actually carry a binary at the advertised AB1 cap.
const SANGER_PARSE_BODY_MAX_BYTES =
  4 * Math.ceil(MAX_BRIDGE_SANGER_AB1_BYTES / 3) + 1_024;

function maxBridgeBodyBytesForOperation(opName: string | undefined): number {
  if (opName === "inventory_bulk_import" || opName === "inventory_bulk_import_dry_run") {
    return MAX_INVENTORY_BULK_IMPORT_HTTP_BODY_BYTES;
  }
  return DEFAULT_BRIDGE_BODY_MAX_BYTES;
}

function maxBridgeBodyBytesForPath(path: string): number {
  if (path === "/sanger/import") return SANGER_PARSE_BODY_MAX_BYTES + 8192;
  if (path === "/sanger/parse") return SANGER_PARSE_BODY_MAX_BYTES;
  if (path.startsWith("/operations/")) {
    const rawOp = path.slice("/operations/".length);
    if (!rawOp.includes("/")) {
      try {
        return maxBridgeBodyBytesForOperation(decodeURIComponent(rawOp));
      } catch {
        return DEFAULT_BRIDGE_BODY_MAX_BYTES;
      }
    }
  }
  return DEFAULT_BRIDGE_BODY_MAX_BYTES;
}

/** Read the full request body into a string under an explicit byte budget. */
async function readBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_BRIDGE_BODY_MAX_BYTES,
  timeoutMs = DEFAULT_BRIDGE_BODY_TIMEOUT_MS,
): Promise<string> {
  const preRead = preReadRequestBodies.get(req);
  if (preRead !== undefined) {
    const byteLength = Buffer.byteLength(preRead, "utf8");
    if (byteLength > maxBytes) {
      throw new BridgeHttpError(
        413,
        "BODY_TOO_LARGE",
        `Request body exceeds ${maxBytes} byte limit`,
        { maxBytes },
      );
    }
    return preRead;
  }
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalLen = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const rejectAndDrain = (error: Error): void => {
      finish(() => {
        // Do not keep an oversized/slow request paused indefinitely. Once our
        // listeners are removed, resume drains and discards any late bytes.
        req.resume();
        reject(error);
      });
    };
    const onData = (chunk: Buffer | string): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalLen += bytes.length;
      if (totalLen > maxBytes) {
        rejectAndDrain(new BridgeHttpError(
          413,
          "BODY_TOO_LARGE",
          `Request body exceeds ${maxBytes} byte limit`,
          { maxBytes },
        ));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => finish(() => resolve(Buffer.concat(chunks).toString("utf8")));
    const onError = (error: Error): void => finish(() => reject(error));
    const onAborted = (): void => finish(() => reject(new BridgeHttpError(
      400,
      "BODY_ABORTED",
      "Request body was aborted before completion",
    )));
    const timer = setTimeout(() => rejectAndDrain(new BridgeHttpError(
      408,
      "BODY_TIMEOUT",
      `Request body was not received within ${timeoutMs} ms`,
      { timeoutMs },
    )), timeoutMs);
    timer.unref?.();

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
    if (req.readableEnded) onEnd();
  });
}

/** An omitted options object uses defaults. Malformed options must never start a write. */
function parseOptionalObjectBody(text: string, res: ServerResponse): Record<string, unknown> | null {
  if (!text.trim()) return {};
  let body: unknown;
  try { body = JSON.parse(text); } catch { sendInvalidJson(res); return null; }
  if (!isBridgeRecord(body)) { sendInvalidBody(res); return null; }
  return body;
}

/**
 * Convert an HTTP client disconnect into an AbortSignal for bridge-owned
 * process work. MCP request timeouts close the fetch response socket; without
 * this link the local command would keep running until its independent module
 * timeout expired.
 */
function requestDisconnectSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    req.off("aborted", onRequestAborted);
    res.off("close", onResponseClose);
    res.off("finish", onResponseFinish);
  };
  const onRequestAborted = (): void => {
    controller.abort();
    cleanup();
  };
  const onResponseClose = (): void => {
    if (!res.writableEnded) controller.abort();
    cleanup();
  };
  const onResponseFinish = (): void => {
    // A normal keep-alive response can finish without emitting `close`.
    // Release both listeners as soon as the response is committed; any work
    // that needed cancellation has already completed before this point.
    cleanup();
  };
  if (req.aborted || res.destroyed) {
    controller.abort();
    return controller.signal;
  }
  req.once("aborted", onRequestAborted);
  res.once("close", onResponseClose);
  res.once("finish", onResponseFinish);
  return controller.signal;
}

// ────────────────────────────────────────────────────────────────────────────
// Feature YAML line builder
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a YAML flow-style feature line exactly as add-feature-modal.ts does.
 * Kept here (not imported from the view layer) to avoid coupling the bridge
 * to view code.
 */
function buildFeatureYamlLine(feature: {
  name: string;
  start: number;
  end: number;
  strand: "+" | "-" | "0";
  type: string;
}): string {
  // Always quote strand so js-yaml doesn't choke on bare '-' or '+'.
  const strandStr =
    feature.strand === "+" ? '"+"' : feature.strand === "-" ? '"-"' : "0";
  // Quote name if it contains YAML-special characters or surrounding whitespace.
  const needsQuotes =
    /[:{},[\]#&*!|>'"%@`\n]/.test(feature.name) ||
    feature.name !== feature.name.trim() ||
    feature.name.length === 0;
  const safeName = needsQuotes ? JSON.stringify(feature.name) : feature.name;
  return `  - { name: ${safeName}, start: ${feature.start}, end: ${feature.end}, strand: ${strandStr}, type: ${feature.type} }`;
}

// ────────────────────────────────────────────────────────────────────────────
// HttpBridge
// ────────────────────────────────────────────────────────────────────────────

/** A note with a plasmid block that does not parse, listed so agents see why it is missing. */
interface UnreadablePlasmidSummary {
  name: string;
  path: string;
  unreadable: true;
  code: "PARSE_ERROR";
  error: string;
}
interface BridgeCloningSource {
  role: string;
  snapshot: VaultPlasmidSourceSnapshot;
  selectedRegion?: { start: number; end: number; strand: 1 | -1 };
}
interface BridgeCloningPlan {
  operation: string;
  request: Record<string, unknown>;
  sources: BridgeCloningSource[];
  parentTargets: Record<string, unknown>[];
  outputPath: string;
  product: Plasmid;
  result: Record<string, unknown>;
  expiresAt: number;
  /** Ligation: the enzyme definitions the preview cut with. */
  enzymeFingerprint?: string;
}

/**
 * Localhost HTTP server that exposes plasmid notes to external agents, with
 * optional write endpoints for programmatic vault mutations.
 *
 * Usage:
 *   const bridge = new HttpBridge(app, "0.1.0", true);
 *   await bridge.start(7474);   // in onload
 *   await bridge.stop();        // in onunload
 */
export class HttpBridge {
  private readonly digestPreviews = new Map<string, {
    request: Record<string, unknown>; source: VaultPlasmidSourceSnapshot;
    snapshot: DigestResultSaveSnapshot; paths: { reportPath: string; gelPath: string };
    response: Record<string, unknown>; inputsFingerprint: string; expiresAt: number;
  }>();
  private readonly cloningPreviews = new Map<string, BridgeCloningPlan>();
  private readonly app: App;
  private readonly pluginVersion: string;
  private allowWrites: boolean;
  private allowLocalModuleRuns: boolean;
  private allowNetwork: boolean;
  private chimeraXPort: number;
  private moduleConfigs: LocalModuleConfig[];
  private readonly onModuleDraftSubmitted?: (draftId: string, label: string) => void;
  private server: Server | null = null;
  private running = false;
  private lastPort?: number;
  private disposed = false;
  private bearerToken: string | null = null;
  private tokenFilePath: string | null = null;
  /**
   * The last error message captured when
   * `start()` failed (e.g. EADDRINUSE because another Obsidian vault is
   * already serving the bridge on the same port). Surfaced in the settings
   * "Bridge status" row so users see the actual failure cause without
   * having to open the developer console.
   */
  lastStartError: string | null = null;

  /** Monotonic fence preventing an old async scan from republishing stale data. */
  private plasmidCacheGeneration = 0;
  private plasmidSnapshotCache: {
    generation: number;
    entries: IndexedVaultPlasmid[];
  } | null = null;
  private plasmidSnapshotLoad: {
    generation: number;
    promise: Promise<IndexedVaultPlasmid[]>;
  } | null = null;
  private plasmidProjection: Map<string, IndexedVaultPlasmid> | null = null;
  private plasmidScopeKey: string | null = null;
  private readonly changedPlasmidPaths = new Set<string>();
  private plasmidListCache: {
    generation: number;
    entries: (PlasmidSummary | UnreadablePlasmidSummary)[];
    unreadablePaths: Set<string>;
  } | null = null;
  private sangerTraceWatcherActive = false;
  private sangerTraceFiles: Map<string, TFile> | null = null;
  private readonly vaultEventHandlers: Array<{ type: string; handler: (...args: unknown[]) => void }> = [];
  private plasmidMetadataEvent: EventRef | null = null;
  private readonly idempotencyCache = new Map<string, BridgeIdempotencyRecord>();
  private readonly fileMutationTails = new WeakMap<TFile, Promise<void>>();
  /** Child-process lifecycle owned by this bridge instance. */
  private readonly moduleRunScope = createLocalModuleRunScope();
  private moduleRunsStopping = false;
  /** Serializes start/stop calls so an in-flight listen cannot outlive stop(). */
  private lifecycleTail: Promise<void> = Promise.resolve();
  private accessSuspended = false;
  private listenerSession = {};
  private permanentStop?: Promise<void>;
  constructor(app: App, pluginVersion: string, config: HttpBridgeConfig) {
    this.app = app;
    this.pluginVersion = pluginVersion;
    this.allowWrites = config.allowWrites === true;
    this.allowLocalModuleRuns = config.allowLocalModuleRuns === true;
    this.allowNetwork = config.allowNetwork === true;
    this.chimeraXPort = config.chimeraXPort;
    this.moduleConfigs = config.moduleConfigs ?? [];
    this.onModuleDraftSubmitted = config.onModuleDraftSubmitted;
  }

  get permissions() {
    return { allowWrites: this.allowWrites, allowLocalModuleRuns: this.allowLocalModuleRuns, allowNetwork: this.allowNetwork };
  }

  /** Update the allowWrites flag without restarting the server. */
  setAllowWrites(value: boolean): void {
    this.allowWrites = value === true;
  }

  setAllowLocalModuleRuns(value: boolean): void {
    this.allowLocalModuleRuns = value === true;
  }

  setAllowNetwork(value: boolean): void {
    this.allowNetwork = value === true;
  }

  setChimeraXPort(port: number): void {
    this.chimeraXPort = port;
  }

  /**
   * Serialize bridge mutations that target the same Obsidian TFile object.
   * Obsidian keeps TFile identity stable across renames, so this spans the
   * block-rewrite + rename window and prevents a competing bridge write from
   * observing the temporary half-renamed state.
   */
  private async withFileMutationLock<T>(
    file: TFile,
    operation: () => Promise<T>,
  ): Promise<T> {
    const predecessor = this.fileMutationTails.get(file) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = predecessor.catch(() => undefined).then(() => gate);
    this.fileMutationTails.set(file, tail);
    await predecessor.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.fileMutationTails.get(file) === tail) {
        this.fileMutationTails.delete(file);
      }
    }
  }

  private async withOutputPathMutationLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.withSharedVaultPathLocks([`bridge:${key}`], operation);
  }

  private async withSharedVaultPathLocks<T>(
    keys: readonly string[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const lease = await acquireVaultPathLocks(this.app.vault, keys);
    try {
      return await operation();
    } finally {
      lease.release();
    }
  }

  private withPrimerLibraryLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.withSharedVaultPathLocks([vaultPathLockKey("Primers.md")], operation);
  }

  private static parentVaultFolders(path: string): string[] {
    const slash = path.lastIndexOf("/");
    const parent = slash >= 0 ? path.slice(0, slash) : "";
    if (!parent) return [];
    const parts = parent.split("/").filter(Boolean);
    const folders: string[] = [];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      folders.push(current);
    }
    return folders;
  }

  /**
   * Resolve a collision-safe generated path while holding the same shared
   * vault path lease used by registered operations.  The lease covers the
   * selected file and its parent folders until the callback finishes, so the
   * final check and `vault.create*` call cannot race another writer.
   */
  private async withGeneratedOutputPath<T>(
    rawName: string,
    options: Parameters<typeof generatedOutputName>[2],
    operation: (naming: ReturnType<typeof generatedOutputName>) => Promise<T>,
  ): Promise<T> {
    let naming = generatedOutputName(this.app, rawName, options);
    for (;;) {
      const keys = [
        ...HttpBridge.parentVaultFolders(naming.filePath),
        naming.filePath,
      ].map(vaultPathLockKey);
      const lease = await acquireVaultPathLocks(this.app.vault, keys);
      try {
        if (!this.app.vault.getAbstractFileByPath(naming.filePath)) {
          return await operation(naming);
        }
      } finally {
        // `operation` owns the lease only for the duration of its callback;
        // returning from the callback releases it before this method returns.
        lease.release();
      }
      naming = generatedOutputName(this.app, rawName, options);
    }
  }

  private async withExactOutputPath<T>(
    outputPath: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    assertNotAgentLedgerPath(outputPath, "Output path");
    const keys = [
      ...HttpBridge.parentVaultFolders(outputPath),
      outputPath,
    ].map(vaultPathLockKey);
    return this.withSharedVaultPathLocks(keys, operation);
  }

  private async readVaultText(file: TFile): Promise<string> {
    const vault = this.app.vault as unknown as {
      read?: (target: TFile) => Promise<string>;
      cachedRead: (target: TFile) => Promise<string>;
    };
    return typeof vault.read === "function"
      ? vault.read(file)
      : vault.cachedRead(file);
  }

  /** Record the durable targets before response reads can fail or see a later edit. */
  private async confirmCommittedNote(
    res: ServerResponse, path: string, file: TFile | undefined, revision: VaultRevision | undefined,
    artifactPath?: string,
  ): Promise<VaultRevision> {
    markResponseMutationCommitted(res, path, revision);
    if (artifactPath) markResponseMutationCommitted(res, artifactPath);
    const isCurrent = () => file?.path === path && this.app.vault.getAbstractFileByPath(path) === file;
    if (!(file instanceof TFile) || !revision || !isCurrent()) {
      throw new BridgeHttpError(409, "OUTPUT_CHANGED", "The saved note is no longer available for verification.");
    }
    const source = await this.app.vault.read(file);
    if (!isCurrent() || computeVaultRevision(source) !== revision) {
      throw new BridgeHttpError(409, "OUTPUT_CHANGED", "The note changed after it was saved.");
    }
    return revision;
  }

  /** Revision of the settings collections used by bridge restriction routes. */
  private restrictionSettingsRevision(state?: { customRestrictionEnzymes?: readonly unknown[] | null; savedEnzymeSets?: readonly unknown[] | null }): VaultRevision | null {
    const settings = state ?? this.molbioSettingsPlugin()?.settings;
    if (!settings) return null;
    const custom = sanitizeCustomRestrictionEnzymes(settings.customRestrictionEnzymes);
    const resolver = restrictionEnzymeNameResolver(custom);
    const saved = sanitizeSavedEnzymeSets(settings.savedEnzymeSets, resolver);
    return computeVaultRevision(JSON.stringify({
      customRestrictionEnzymes: custom,
      savedEnzymeSets: saved,
    }));
  }

  private assertRestrictionSettingsRevision(expected: VaultRevision | undefined): void {
    if (!expected) return;
    const current = this.restrictionSettingsRevision();
    if (!current || current !== expected) {
      throw new BridgeHttpError(
        409,
        "REVISION_CONFLICT",
        "Restriction settings changed since the supplied revision; re-read the settings and retry.",
        {
          expectedRevision: expected,
          currentRevision: current,
          target: { name: "restriction-settings", path: "settings" },
        },
      );
    }
  }

  /** Persist the validated plan before crossing any route's write boundary. */
  private async prepareAgentWrite(res: ServerResponse | undefined, targets: Array<{ path: string; revision?: string }>, changes?: unknown): Promise<void> {
    const mutation = res && responseMutationContexts.get(res);
    const root = getLocalModuleVaultRoot(this.app.vault.adapter);
    if (root) {
      for (const target of targets) {
        if (!isVaultProgramPath(target.path, root, true)) {
          throw new OperationRefusalError(422, "UNSAFE_OUTPUT_PATH", `Output path "${target.path}" is not a safe vault-relative path: it or a folder in it links outside the vault.`);
        }
      }
      for (const ledgerPath of [AGENT_LEDGER_PATH, agentLedgerMonthPath()]) {
        if (!isVaultProgramPath(ledgerPath, root, true)) {
          throw new OperationRefusalError(422, "UNSAFE_OUTPUT_PATH", `Output path "${ledgerPath}" is not a safe vault-relative path: it or a folder in it links outside the vault.`);
        }
      }
    }
    if (!mutation) return;
    if (changes !== undefined) mutation.changes = changes;
    const expected = this.expectedRevisionForResponse(res);
    if (!mutation.parents?.length && expected && targets.length === 1) {
      mutation.parents = [{ path: targets[0].path, revision: expected }];
      (mutation.parentPaths ??= new Set()).add(targets[0].path);
    }
    mutation.plannedTargets ??= [];
    mutation.plannedTargetIndexes ??= new Map(mutation.plannedTargets.map((item, idx) => [item.path, idx]));
    for (const target of targets) {
      const previous = mutation.plannedTargetIndexes.get(target.path);
      if (previous === undefined) {
        mutation.plannedTargetIndexes.set(target.path, mutation.plannedTargets.length);
        mutation.plannedTargets.push(target);
      } else {
        mutation.plannedTargets[previous] = target;
      }
    }
    const isBulkBatch = mutation.operation === "inventory_bulk_import"
      && mutation.plannedTargets.length > AGENT_LEDGER_BULK_SUMMARY_THRESHOLD;
    if (isBulkBatch && mutation.pending) {
      const latestTarget = targets[targets.length - 1] ?? mutation.plannedTargets[mutation.plannedTargets.length - 1];
      const firstTarget = mutation.plannedTargets[0];
      const shouldCheckpoint = mutation.lastBulkLedgerCheckpointCount === undefined
        || mutation.plannedTargets.length - mutation.lastBulkLedgerCheckpointCount >= AGENT_LEDGER_BULK_CHECKPOINT_INTERVAL;
      if (!shouldCheckpoint) return;
      mutation.lastBulkLedgerCheckpointCount = mutation.plannedTargets.length;
      const summaryTargets = firstTarget && latestTarget && firstTarget.path !== latestTarget.path
        ? [firstTarget, latestTarget]
        : (latestTarget ? [latestTarget] : []);
      const compactChanges = {
        batchSummary: {
          compact: true,
          plannedCount: mutation.plannedTargets.length,
          plannedRevision: computeVaultRevision(JSON.stringify(mutation.plannedTargets)),
          ...(mutation.bulkPreviewFingerprint ? { previewFingerprint: mutation.bulkPreviewFingerprint } : {}),
          ...(firstTarget ? { firstPath: firstTarget.path } : {}),
          ...(latestTarget ? { lastPath: latestTarget.path, ...(latestTarget.revision ? { lastRevision: latestTarget.revision } : {}) } : {}),
        },
      };
      mutation.bulkCompactChanges = true;
      mutation.changes = compactChanges;
      const compactInput = {
        actor: bridgeActorForResponse(res),
        operation: mutation.operation!,
        summary: mutation.summary ?? `${mutation.method} ${decodeURIComponent(mutation.path)}`,
        parents: [],
        targets: summaryTargets,
        changes: compactChanges,
      };
      try {
        await updatePendingAgentWrite(this.app, mutation.pending, compactInput);
      } catch (error) {
        notify.warn("Agent write was not started because its pending ledger record could not be saved. Check vault permissions and disk space.");
        throw new BridgeHttpError(503, "AGENT_LEDGER_UNAVAILABLE", `The agent write was not started because its pending ledger record could not be saved: ${error instanceof Error ? error.message : "check vault permissions and disk space"}`);
      }
      return;
    }
    const input = { actor: bridgeActorForResponse(res), operation: mutation.operation!,
      summary: mutation.summary ?? `${mutation.method} ${decodeURIComponent(mutation.path)}`,
      parents: mutation.parents ?? [], targets: mutation.plannedTargets,
      ...(mutation.changes ? { changes: mutation.changes } : {}) };
    try {
      if (mutation.pending) await updatePendingAgentWrite(this.app, mutation.pending, input);
      else mutation.pending = await beginAgentWrite(this.app, input);
    } catch (error) {
      notify.warn("Agent write was not started because its pending ledger record could not be saved. Check vault permissions and disk space.");
      throw new BridgeHttpError(503, "AGENT_LEDGER_UNAVAILABLE", `The agent write was not started because its pending ledger record could not be saved: ${error instanceof Error ? error.message : "check vault permissions and disk space"}`);
    }
  }

  private async prepareAgentTextWrite(res: ServerResponse | undefined, path: string, source: string | undefined, next: string): Promise<void> {
    const mutation = res && responseMutationContexts.get(res);
    if (!mutation) return;
    if (!mutation.summary && /^\/plasmids\/[^/]+\/features(?:\/|$)/.test(mutation.path))
      mutation.summary = `${mutation.method} feature in ${path}`;
    const plannedIndexes = mutation.plannedTargetIndexes;
    const parentPaths = mutation.parentPaths ??= new Set((mutation.parents ?? []).map((parent) => parent.path));
    if (source !== undefined && !plannedIndexes?.has(path) && !parentPaths.has(path)) {
      parentPaths.add(path);
      (mutation.parents ??= []).push({ path, revision: computeVaultRevision(source) });
    }
    const previous = mutation.changes as Record<string, unknown> | undefined;
    const generic = !previous || Object.keys(previous).every((key) => ["textChanges", "mutations", "batchSummary"].includes(key));
    const nextRevision = computeVaultRevision(next);
    const nextPlannedCount = (mutation.plannedTargets?.length ?? 0) + (plannedIndexes?.has(path) ? 0 : 1);
    if (generic && mutation.operation === "inventory_bulk_import" && (mutation.bulkCompactChanges || nextPlannedCount > AGENT_LEDGER_BULK_SUMMARY_THRESHOLD)) {
      mutation.bulkCompactChanges = true;
      await this.prepareAgentWrite(res, [{ path, revision: nextRevision }], {
        batchSummary: {
          compact: true,
          plannedCount: nextPlannedCount,
          firstPath: mutation.plannedTargets?.[0]?.path ?? path,
          lastPath: path,
          lastRevision: nextRevision,
        },
      });
      return;
    }
    let start = 0, end = source?.length ?? 0, nextEnd = next.length;
    if (source !== undefined) {
      while (start < end && start < nextEnd && source[start] === next[start]) start++;
      while (end > start && nextEnd > start && source[end - 1] === next[nextEnd - 1]) { end--; nextEnd--; }
    }
    const redact = (text: string) => ({ length: text.length, sha256: computeVaultRevision(text) });
    // Recovery journals may contain full pre-edit notes, including private fields.
    const privateText = path.startsWith(`${INVENTORY_JOURNAL_FOLDER}/`) || path.startsWith(`${INVENTORY_OPERATIONS_FOLDER}/`)
      || (source !== undefined && sourceIsPrivate(source)) || sourceIsPrivate(next);
    const change = { path, offset: start, ...(privateText ? { private: true, removed: redact(source?.slice(start, end) ?? ""), inserted: redact(next.slice(start, nextEnd)) }
      : { removed: source?.slice(start, end) ?? "", inserted: next.slice(start, nextEnd) }) };
    // Route-specific biological changes are more useful than a Markdown splice.
    const textChanges = (previous?.textChanges ?? []) as Array<{ path: string }>;
    const textChangePaths = mutation.textChangePaths ??= new Set(textChanges.map((item) => item.path));
    let nextChanges = previous;
    if (generic) {
      if (!textChangePaths.has(path)) {
        textChangePaths.add(path);
        textChanges.push(change);
      }
      nextChanges = { ...previous, textChanges };
    }
    await this.prepareAgentWrite(res, [{ path, revision: nextRevision }], nextChanges);
  }

  private reserveAgentUndo(res: ServerResponse, file: TFile): Promise<void> | undefined {
    const mutation = responseMutationContexts.get(res);
    if (!mutation || mutation.undo) return mutation?.undo?.ready;
    const stack = this.molbioSettingsPlugin()?.featureUndoStack;
    if (!stack) return;
    // Acquire before the note locks and hold through Activity and ledger settlement.
    mutation.undo = { file, stack, ...reserveBridgeUndoOrder(file) };
    return mutation.undo.ready;
  }

  /** Give the agent's undo entry for this request the change its edit made to the note's pins. */
  private attachPinDelta(res: ServerResponse, pinDelta?: PinDelta): void {
    const entry = responseMutationContexts.get(res)?.undo?.entry;
    if (pinDelta && entry) entry.pinDelta = pinDelta;
  }

  private publishAgentUndo(res: ServerResponse, file: TFile, source: string, expectedSource: string, pinDelta?: PinDelta): void {
    const mutation = responseMutationContexts.get(res);
    const undo = mutation?.undo;
    if (!mutation?.pending || !undo || undo.file !== file || source === expectedSource) return;
    const entry = {
      description: `Agent edit (${bridgeActorForResponse(res)}): ${mutation.summary ?? mutation.operation}`,
      snapshot: extractPlasmidBlockBody(source), expectedSnapshot: extractPlasmidBlockBody(expectedSource),
      agentEdit: { source, expectedSource, writeId: mutation.pending.id },
      ...(pinDelta ? { pinDelta } : {}),
      timestamp: new Date().toISOString(),
    };
    undo.entry = entry;
    undo.stack.push(file.path, entry);
    undo.publish();
  }

  private processFileMutation(
    file: TFile,
    processor: (source: string) => string,
    expectedRevision?: VaultRevision,
    response?: ServerResponse,
    sharedPathLockHeld = false,
  ): Promise<string> {
    let committedRevision: VaultRevision | undefined;
    let sourceBefore: string | undefined;
    let sourceAfter: string | undefined;
    const mutation = response && responseMutationContexts.get(response);
    const trackUndo = mutation && /^\/plasmids\/[^/]+\/(?:features(?:\/(?:\d+|by-id)(?:\/(?:nudge|reverse-strand|duplicate))?)?|sequence-edit|rotate|model-sequence-proposal\/apply)$/.test(mutation.path);
    const undoReady = response && trackUndo ? this.reserveAgentUndo(response, file) : undefined;
    const undoPath = undoReady ? file.path : undefined;
    const mutate = () => this.withFileMutationLock(
      file,
      () => atomicProcessVaultText(this.app, file, (source) => {
        if (undoPath && this.app.vault.getAbstractFileByPath(undoPath) !== file) throw new AtomicVaultTextConflictError(undoPath);
        if (expectedRevision) this.assertVaultRevision(source, expectedRevision);
        const next = processor(source);
        // A file this request already wrote, such as a library it just created, is its output, not a parent.
        if (mutation && !mutation.targets?.some((target) => target.path === file.path)) (mutation.parents ??= []).push({ path: file.path, revision: computeVaultRevision(source) });
        if (next !== source) { committedRevision = computeVaultRevision(next); sourceBefore = source; sourceAfter = next; }
        return next;
      }, { beforeWrite: (source, next) => this.prepareAgentTextWrite(response, file.path, source, next) }),
    );
    const commitMutation = () => sharedPathLockHeld
      ? mutate()
      : this.withSharedVaultPathLocks([vaultPathLockKey(file.path)], mutate);
    return (undoReady ? undoReady.then(commitMutation) : commitMutation()).then((result) => {
      if (response && committedRevision) {
        markResponseMutationCommitted(response, file.path, committedRevision);
        if (trackUndo && sourceBefore !== undefined && sourceAfter !== undefined) {
          // A feature edit can take a pinned CDS off the sequence; Undo brings it back.
          const { pinDelta } = /\/features(?:\/|$)/.test(mutation?.path ?? "")
            ? followPinsThroughFeatureBlock(this.app, file.path, extractPlasmidBlockBody(sourceAfter), extractPlasmidBlockBody(sourceBefore))
            : {};
          this.publishAgentUndo(response, file, sourceBefore, sourceAfter, pinDelta);
        }
      }
      return result;
    });
  }

  private assertVaultRevision(source: string, expected: VaultRevision): void {
    const current = computeVaultRevision(source);
    if (current !== expected) throw new RevisionConflictError(expected, current);
  }

  private expectedRevisionForResponse(res: ServerResponse): VaultRevision | undefined {
    return responseExpectedRevisions.get(res);
  }

  private async assertOperationSourceRevision(
    sourcePath: string,
    expectedRevision: VaultRevision,
  ): Promise<void> {
    const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!sourceFile || !(sourceFile instanceof TFile)) {
      throw new BridgeHttpError(
        404,
        "OP_SOURCE_NOT_FOUND",
        `Operation source note not found: ${sourcePath}`,
        { sourcePath },
      );
    }
    const source = typeof this.app.vault.read === "function"
      ? await this.app.vault.read(sourceFile)
      : await this.app.vault.cachedRead(sourceFile);
    const currentRevision = computeVaultRevision(source);
    if (currentRevision !== expectedRevision) {
      throw new RevisionConflictError(
        expectedRevision,
        currentRevision,
        "source",
        {
          name: sourceFile.basename,
          path: sourceFile.path,
        },
      );
    }
  }

  setExternalAlignerConfig(
    enabled: boolean,
    binary: string,
    type: "clustalo" | "muscle",
  ): void {
    writeExternalAlignerPreferences(this.app, { externalAlignerEnabled: enabled, externalAlignerBinary: binary, externalAlignerType: type });
  }

  setModuleConfigs(configs: LocalModuleConfig[]): void {
    this.moduleConfigs = configs.map((config) => normalizeLocalModuleConfig(config));
  }

  private molbioSettingsPlugin(): BridgeSettingsPlugin | undefined {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, BridgeSettingsPlugin> } })
      .plugins?.plugins;
    return getMolBioPlugin(registry) as BridgeSettingsPlugin | undefined;
  }

  private async saveSettingsCollections(
    plugin: BridgeSettingsPlugin & { settings: BridgeSettingsCollections },
    changes: BridgeSettingsCollections,
    response?: ServerResponse,
  ): Promise<void> {
    // Shutdown can begin while the ledger is being prepared. Never enqueue
    // behind a reset that is waiting for this request to finish.
    const mutation = response && responseMutationContexts.get(response);
    if (this.accessSuspended || this.disposed || (mutation && mutation.listenerSession !== this.listenerSession)) {
      throw new BridgeHttpError(503, "BRIDGE_STOPPING", "Bridge is stopping.");
    }
    if (plugin.updateSettingsCollections) {
      try {
        await plugin.updateSettingsCollections(changes);
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "REVISION_CONFLICT") throw error;
        if (response && (changes.savedEnzymeSets !== undefined || changes.customRestrictionEnzymes !== undefined)) {
          this.assertRestrictionSettingsRevision(this.expectedRevisionForResponse(response));
        }
        throw new BridgeHttpError(409, "REVISION_CONFLICT", "Settings changed while the request was pending. Read the current settings and retry.");
      }
      return;
    }

    // Older hosts save live settings. Restore only arrays still owned by
    // this request, since a later editor can replace either one separately.
    const settings = plugin.settings;
    const before = { ...settings };
    Object.assign(settings, changes);
    try {
      await plugin.saveSettings!();
    } catch (error) {
      for (const key of Object.keys(changes) as Array<keyof BridgeSettingsCollections>) {
        if (settings[key] !== changes[key]) continue;
        if (Object.hasOwn(before, key)) Object.assign(settings, { [key]: before[key] });
        else delete settings[key];
      }
      throw error;
    }
  }

  private savedEnzymeSets(): SavedRestrictionEnzymeSet[] {
    const live = this.molbioSettingsPlugin()?.settings?.savedEnzymeSets;
    return sanitizeSavedEnzymeSets(live, this.restrictionEnzymeResolver());
  }

  private customRestrictionDefinitions(): CustomRestrictionEnzymeDefinition[] {
    const live = this.molbioSettingsPlugin()?.settings?.customRestrictionEnzymes;
    return sanitizeCustomRestrictionEnzymes(live);
  }

  private restrictionEnzymeResolver(): RestrictionEnzymeNameResolver {
    return restrictionEnzymeNameResolver(this.customRestrictionDefinitions());
  }

  private allRestrictionEnzymes(): Enzyme[] {
    return mergeRestrictionEnzymes(ALL_ENZYMES, this.customRestrictionDefinitions());
  }

  private listEnzymeSets(): {
    sets: BridgeEnzymeSetRecord[];
    issues: BridgeEnzymeSetIssue[];
  } {
    const builtIns: BridgeEnzymeSetRecord[] = [
      {
        name: "common",
        source: "built-in",
        enzymes: COMMON_ENZYMES.map((enzyme) => enzyme.name),
        enzymeCount: COMMON_ENZYMES.length,
      },
      {
        name: "all",
        source: "built-in",
        enzymes: this.allRestrictionEnzymes().map((enzyme) => enzyme.name),
        enzymeCount: this.allRestrictionEnzymes().length,
      },
    ];
    // Keep unresolved persisted names out of the usable set inventory, but
    // return a structured issue for every affected set.  This prevents a
    // missing custom definition from looking like a smaller, valid selection
    // to an agent calling GET /restriction/enzyme-sets.
    const inspection = inspectSavedEnzymeSets(
      this.molbioSettingsPlugin()?.settings?.savedEnzymeSets,
      this.restrictionEnzymeResolver(),
    );
    const saved = inspection.sets.map((set): BridgeEnzymeSetRecord => ({
      name: set.name,
      source: "saved",
      enzymes: set.enzymes,
      enzymeCount: set.enzymes.length,
    }));
    return { sets: [...builtIns, ...saved], issues: inspection.issues };
  }

  private resolveEnzymeNames(names: readonly unknown[], fieldName: string): BridgeEnzymeSelection {
    if (names.length === 0) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: `"${fieldName}" must be a non-empty array of enzyme names.`,
      };
    }
    const enzymeNames = names.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
      .map((name) => name.trim());
    if (enzymeNames.length !== names.length) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: `"${fieldName}" must contain only non-empty enzyme name strings.`,
      };
    }
    const resolveEnzyme = this.restrictionEnzymeResolver();
    const resolved = enzymeNames.map((name) => resolveEnzyme(name));
    const unknown = enzymeNames.filter((_, index) => resolved[index] === null);
    if (unknown.length > 0) {
      return {
        ok: false,
        status: 400,
        code: "UNKNOWN_ENZYME",
        message: `Unknown enzyme(s): ${unknown.join(", ")}`,
      };
    }
    const enzymes = uniqueByName(resolved.filter((enzyme): enzyme is Enzyme => enzyme !== null));
    return {
      ok: true,
      enzymes,
      source: "explicit",
      enzymeNames: enzymes.map((enzyme) => enzyme.name),
    };
  }

  private resolveSavedEnzymeSet(rawName: unknown): BridgeEnzymeSelection {
    if (typeof rawName !== "string" || rawName.trim().length === 0) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: '"savedEnzymeSet" must be a non-empty saved enzyme-set name.',
      };
    }
    const name = rawName.trim();
    const match = this.savedEnzymeSets().find((set) => set.name.toLowerCase() === name.toLowerCase());
    if (!match) {
      return {
        ok: false,
        status: 404,
        code: "UNKNOWN_ENZYME_SET",
        message: `Unknown saved enzyme set: ${name}`,
      };
    }
    const resolved = this.resolveEnzymeNames(match.enzymes, `savedEnzymeSet:${match.name}`);
    if (!resolved.ok) {
      return {
        ...resolved,
        message: `Saved enzyme set "${match.name}" is invalid: ${resolved.message}`,
      };
    }
    return {
      ok: true,
      enzymes: resolved.enzymes,
      source: "saved",
      enzymeSet: match.name,
      enzymeNames: resolved.enzymeNames,
    };
  }

  private resolveBuiltInEnzymeSet(rawName: unknown, defaultName: "common" | "all" = "common"): BridgeEnzymeSelection {
    const name = rawName === undefined || rawName === null || rawName === ""
      ? defaultName
      : rawName;
    if (typeof name !== "string") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: '"enzymeSet" must be "common" or "all". Use "savedEnzymeSet" for user-saved sets.',
      };
    }
    const normalized = name.trim().toLowerCase();
    if (normalized !== "common" && normalized !== "all") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: '"enzymeSet" must be "common" or "all". Use "savedEnzymeSet" for user-saved sets.',
      };
    }
    const enzymes = normalized === "all" ? this.allRestrictionEnzymes() : COMMON_ENZYMES;
    return {
      ok: true,
      enzymes,
      source: normalized,
      enzymeSet: normalized,
      enzymeNames: enzymes.map((enzyme) => enzyme.name),
    };
  }

  private resolveBridgeEnzymeSelection(opts: {
    enzymes?: readonly unknown[];
    savedEnzymeSet?: unknown;
    enzymeSet?: unknown;
    defaultBuiltIn?: "common" | "all";
    requireExplicitOrSaved?: boolean;
  }): BridgeEnzymeSelection {
    const hasExplicit = opts.enzymes !== undefined;
    const hasSaved = opts.savedEnzymeSet !== undefined && opts.savedEnzymeSet !== null && opts.savedEnzymeSet !== "";
    const hasBuiltIn = opts.enzymeSet !== undefined && opts.enzymeSet !== null && opts.enzymeSet !== "";
    if ([hasExplicit, hasSaved, hasBuiltIn].filter(Boolean).length > 1) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: 'Provide only one of "enzymes", "savedEnzymeSet", or built-in "enzymeSet".',
      };
    }
    if (hasExplicit) {
      return this.resolveEnzymeNames(opts.enzymes ?? [], "enzymes");
    }
    if (hasSaved) {
      return this.resolveSavedEnzymeSet(opts.savedEnzymeSet);
    }
    if (opts.requireExplicitOrSaved) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_FIELD",
        message: 'Provide "enzymes" or "savedEnzymeSet".',
      };
    }
    return this.resolveBuiltInEnzymeSet(opts.enzymeSet, opts.defaultBuiltIn ?? "common");
  }

  private async saveEnzymeSet(
    name: string,
    enzymes: readonly unknown[],
    expectedRevision?: VaultRevision,
    response?: ServerResponse,
  ): Promise<BridgeEnzymeSetRecord | BridgeEnzymeSelection> {
    const plugin = this.molbioSettingsPlugin();
    if (!canSaveSettingsCollections(plugin)) {
      return {
        ok: false,
        status: 500,
        code: "PLUGIN_UNAVAILABLE",
        message: "MolBio plugin settings are unavailable.",
      };
    }
    return this.withOutputPathMutationLock("settings:restriction-config", async () => {
      this.assertRestrictionSettingsRevision(expectedRevision);
      const normalizedName = normalizeSavedEnzymeSetName(name);
      if (!normalizedName.ok) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_FIELD",
          message: normalizedName.message,
        };
      }
      const resolved = this.resolveEnzymeNames(enzymes, "enzymes");
      if (!resolved.ok) return resolved;
      const existing = this.savedEnzymeSets();
      const canonical = {
        name: normalizedName.name,
        enzymes: resolved.enzymeNames,
      };
      const nextSets = upsertSavedEnzymeSet(existing, canonical, this.restrictionEnzymeResolver());
      await this.prepareAgentWrite(response, [{ path: "settings:restriction-config", revision: this.restrictionSettingsRevision({ customRestrictionEnzymes: plugin.settings.customRestrictionEnzymes, savedEnzymeSets: nextSets }) ?? undefined }], { savedEnzymeSet: canonical });
      this.assertRestrictionSettingsRevision(expectedRevision);
      await this.saveSettingsCollections(plugin, { savedEnzymeSets: nextSets }, response);
      if (response) markResponseMutationCommitted(response, "settings:restriction-config", this.restrictionSettingsRevision() ?? undefined);
      this.emitSavedEnzymeSetsChange("save-set", nextSets);
      return {
        name: canonical.name,
        source: "saved" as const,
        enzymes: canonical.enzymes,
        enzymeCount: canonical.enzymes.length,
      };
    });
  }

  private async deleteEnzymeSet(
    rawName: string,
    expectedRevision?: VaultRevision,
    response?: ServerResponse,
  ): Promise<BridgeEnzymeSetRecord | BridgeEnzymeSelection> {
    const plugin = this.molbioSettingsPlugin();
    if (!canSaveSettingsCollections(plugin)) {
      return {
        ok: false,
        status: 500,
        code: "PLUGIN_UNAVAILABLE",
        message: "MolBio plugin settings are unavailable.",
      };
    }
    return this.withOutputPathMutationLock("settings:restriction-config", async () => {
      this.assertRestrictionSettingsRevision(expectedRevision);
      const existing = this.savedEnzymeSets();
      const deleted = deleteSavedEnzymeSet(existing, rawName, this.restrictionEnzymeResolver());
      if (!deleted.ok) {
        const status = rawName.trim().length === 0 ? 400 : 404;
        return {
          ok: false,
          status,
          code: status === 400 ? "INVALID_FIELD" : "UNKNOWN_ENZYME_SET",
          message: deleted.message,
        };
      }
      const mutation = response ? responseMutationContexts.get(response) : undefined;
      if (mutation) {
        mutation.changes = { removedEnzymeSet: deleted.deleted };
        mutation.summary = `Deleted enzyme set ${deleted.deleted.name}`;
        await this.prepareAgentWrite(response, [{ path: "settings:restriction-config", revision: this.restrictionSettingsRevision({ customRestrictionEnzymes: plugin.settings.customRestrictionEnzymes, savedEnzymeSets: deleted.sets }) ?? undefined }], mutation.changes);
      }
      this.assertRestrictionSettingsRevision(expectedRevision);
      await this.saveSettingsCollections(plugin, { savedEnzymeSets: deleted.sets }, response);
      if (response) markResponseMutationCommitted(response, "settings:restriction-config", this.restrictionSettingsRevision() ?? undefined);
      this.emitSavedEnzymeSetsChange("delete-set", deleted.sets);
      const enzymes = deleted.deleted.enzymes.filter((enzyme) => enzyme.trim().length > 0);
      return {
        name: deleted.deleted.name,
        source: "saved" as const,
        enzymes,
        enzymeCount: enzymes.length,
      };
    });
  }

  private emitSavedEnzymeSetsChange(
    reason: SavedEnzymeSetMutationReason,
    sets: readonly SavedRestrictionEnzymeSet[],
  ): void {
    if (typeof document === "undefined") return;
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, { detail: { sets, reason } }));
  }

  /** True if the server is currently accepting requests. */
  isRunning(): boolean {
    return this.running && !this.disposed;
  }

  get lastListeningPort(): number | undefined {
    return this.lastPort;
  }

  /** Runtime credential location for local integrations; never exposes the token itself. */
  getAuthTokenFilePath(): string | null {
    return this.tokenFilePath;
  }

  /** Used only by trusted UI code running inside this plugin process. */
  authorizationHeaderForInternalClient(): string | null {
    return this.bearerToken ? `Bearer ${this.bearerToken}` : null;
  }

  private currentPort(): number {
    const address = this.server?.address();
    if (typeof address === "object" && address && typeof address.port === "number") {
      return address.port;
    }
    return 7474;
  }

  private buildAgentContextPlugin(): AgentTerminalPlugin {
    const plugin = this.molbioSettingsPlugin();
    return {
      settings: {
        httpBridgeEnabled: true,
        httpBridgePort: this.currentPort(),
        httpBridgeAllowWrites: this.allowWrites,
        httpBridgeAllowLocalModuleRuns: this.allowLocalModuleRuns,
        httpBridgeAllowNetwork: this.allowNetwork,
        moduleConfigs: this.moduleConfigs,
      },
      manifest: plugin?.manifest,
      httpBridge: {
        isRunning: () => this.isRunning(),
      },
    };
  }

  /**
   * Start listening on 127.0.0.1:port. Idempotent — calling start() when
   * already running is a no-op (returns immediately without error).
   *
   * On EADDRINUSE, shows an Obsidian Notice and returns without throwing.
   * The plugin continues to function normally; the HTTP bridge is simply
   * disabled for this session.
   */
  start(port: number): Promise<void> {
    const session = this.listenerSession;
    return this.enqueueLifecycle(() => {
      if (session === this.listenerSession && !this.disposed) this.accessSuspended = false;
      return this.startExclusive(port);
    });
  }

  private async startExclusive(port: number): Promise<void> {
    if (this.disposed || this.running) return;
    this.moduleRunsStopping = false;

    // A fresh start issues a fresh bearer token; do not carry replayable
    // mutation responses across that authentication boundary.
    this.resetIdempotencyCache();

    const candidateToken = generateBridgeBearerToken();
    this.bearerToken = candidateToken;

    return new Promise<void>((resolve) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          // Keep the socket-level safety net deliberately generic. Route
          // handlers provide stable public codes for expected failures; an
          // unexpected rejection may contain vault paths, adapter commands,
          // or copied credentials and must not become an HTTP error body.
          if (res.writableEnded || res.destroyed) return;
          if (!res.headersSent) {
            sendError(res, 500, "Internal server error.", "INTERNAL_ERROR");
          } else {
            res.end();
          }
        });
      });

      const onStartupError = (err: NodeJS.ErrnoException): void => {
        if (err.code === "EADDRINUSE") {
          // Explicitly call out the sibling-vault
          // case. Two Obsidian windows on the same machine share localhost,
          // so the second vault to enable the bridge will collide here.
          this.lastStartError = `Port ${port} already in use (another vault?)`;
          notify.errorAction(
            "Start MolBio HTTP bridge",
            `port ${port} in use`,
            `Another vault may already be running the bridge on this port. Disable it there, or change the port from ${port} in this vault's plugin settings.`,
          );
        } else {
          this.lastStartError = err?.message || String(err);
          notify.error("Start MolBio HTTP bridge", err);
        }
        removeBridgeTokenFile(this.tokenFilePath, this.bearerToken);
        this.bearerToken = null;
        this.tokenFilePath = null;
        this.server = null;
        this.running = false;
        resolve();
      };
      const onRuntimeError = (err: NodeJS.ErrnoException): void => {
        // Startup state is already durable at this point. Keep the bridge's
        // token/listener ownership intact if Node reports a later socket
        // error; otherwise a transient runtime error would make isRunning()
        // false while the server continued accepting requests.
        notify.error("MolBio HTTP bridge runtime error", err);
      };
      server.once("error", onStartupError);

      server.listen(port, "127.0.0.1", () => {
        // The one-shot startup listener must not remain attached after the
        // listen callback. Runtime errors have different lifecycle semantics.
        server.off("error", onStartupError);
        server.on("error", onRuntimeError);
        const address = server.address();
        const actualPort = typeof address === "object" && address
          ? address.port
          : port;
        try {
          this.tokenFilePath = writeBridgeTokenFile(actualPort, candidateToken);
        } catch (err) {
          this.lastStartError = err instanceof Error ? err.message : String(err);
          this.bearerToken = null;
          this.tokenFilePath = null;
          server.close(() => resolve());
          notify.error("Create MolBio bridge authentication token", err);
          return;
        }
        this.server = server;
        this.running = true;
        this.lastPort = actualPort;
        // Clear any stale error from a previous
        // failed start now that we have a successful listen on this port.
        this.lastStartError = null;

        this.watchPlasmidChanges();

        resolve();
      });
    });
  }

  /**
   * Stop the server. Idempotent — safe to call when already stopped.
   *
   * Stops accepting new connections immediately, then waits up to 1 s for
   * in-flight requests to drain. Uses closeAllConnections() (Node 18.2+)
   * if available; falls back to a timed force-close otherwise.
   */
  stop(): Promise<void> {
    this.accessSuspended = true;
    this.listenerSession = {};
    return this.enqueueLifecycle(() => this.permanentStop ?? this.stopExclusive());
  }

  dispose(): Promise<void> {
    this.disposed = true;
    // A live listener must release its port before a reload. Queued stops share
    // that drain, while an unfinished listen still needs its stop in queue order.
    if (this.running) this.permanentStop ??= this.stopExclusive();
    return this.stop();
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const queued = this.lifecycleTail.then(operation, operation);
    // Keep the tail usable even if a future lifecycle implementation starts
    // rejecting; the individual caller still observes its own rejection.
    this.lifecycleTail = queued.then(() => undefined, () => undefined);
    return queued;
  }

  private async stopExclusive(): Promise<void> {
    // Stop admitting new module work before cancelling accepted runs. This
    // closes the small race where an already-dispatched request reaches its
    // module handler while the bridge is being torn down.
    this.moduleRunsStopping = true;
    const cancelled = this.moduleRunScope.cancelAll();
    // Detach vault event listeners and discard the name cache.
    for (const { type, handler } of this.vaultEventHandlers) {
      this.app.vault.off(type, handler);
    }
    this.vaultEventHandlers.length = 0;
    if (this.plasmidMetadataEvent) this.app.metadataCache.offref(this.plasmidMetadataEvent);
    this.plasmidMetadataEvent = null;
    this.invalidatePlasmidCaches();
    this.plasmidProjection = null;
    this.changedPlasmidPaths.clear();
    this.plasmidSnapshotLoad = null;
    this.sangerTraceWatcherActive = false;
    this.sangerTraceFiles = null;
    this.resetIdempotencyCache();
    const tokenFilePath = this.tokenFilePath;
    const bearerToken = this.bearerToken;
    this.tokenFilePath = null;
    this.bearerToken = null;
    removeBridgeTokenFile(tokenFilePath, bearerToken);

    if (!this.running || !this.server) {
      this.running = false;
      this.server = null;
      return cancelled;
    }

    const server = this.server;
    this.running = false;
    this.server = null;

    const closed = new Promise<void>((resolve) => {
      let settled = false;
      let forceClose: ReturnType<typeof setTimeout> | undefined;
      let hardClose: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceClose);
        clearTimeout(hardClose);
        resolve();
      };
      // close() refuses new connections and frees the port at once. Open
      // connections are forced shut only after cancelled module runs have
      // answered their requests.
      server.close(finish);
      const forceAfterCancel = (): void => {
        if (settled) return;
        forceClose = setTimeout(() => {
          // closeAllConnections is Node 18.2+. Older Electron builds may not have it.
          if (typeof (server as unknown as Record<string, unknown>).closeAllConnections === "function") {
            (server as unknown as { closeAllConnections: () => void }).closeAllConnections();
          }
        }, 1000);
        hardClose = setTimeout(finish, 2000);
      };
      void cancelled.then(forceAfterCancel, forceAfterCancel);
    });
    await Promise.all([cancelled, closed]);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Request dispatch
  // ──────────────────────────────────────────────────────────────────────────

  private pruneIdempotencyCache(now = Date.now()): void {
    for (const [key, record] of this.idempotencyCache) {
      if (record.settled && record.expiresAt <= now) this.idempotencyCache.delete(key);
    }
  }

  private async prepareIdempotentRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
    isMutatingRequest: boolean,
    teamToken?: string,
  ): Promise<{ handled: boolean; cacheKey?: string; record?: BridgeIdempotencyRecord }> {
    if (!isMutatingRequest) return { handled: false };
    const key = firstHeaderValue(req.headers["idempotency-key"]);
    if (!key) return { handled: false };
    if (key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
      sendError(
        res,
        400,
        "Idempotency-Key must be 1-128 ASCII letters, digits, dots, underscores, colons, or hyphens.",
        "INVALID_IDEMPOTENCY_KEY",
      );
      return { handled: true };
    }

    let body = "";
    if (method === "POST" || method === "PUT") {
      body = await readBody(req, maxBridgeBodyBytesForPath(url.pathname));
      // The write-intent gate may already have cached this exact body.
      cachePreReadRequestBody(req, body);
    }
    const rawIfMatch = firstHeaderValue(req.headers["if-match"]);
    const normalizedIfMatch = rawIfMatch == null
      ? ""
      : (normalizeVaultRevision(rawIfMatch) ?? rawIfMatch);
    const fingerprint = createHash("sha256")
      .update(`${method}\n${url.pathname}${url.search}\nif-match:${normalizedIfMatch}\n${body}`)
      .digest("hex");
    // Separate team credentials own independent retry keys. The cache keeps
    // only a hash and this internal key cannot collide with a client key.
    const cacheKey = teamToken ? `${createHash("sha256").update(teamToken).digest("hex")}\n${key}` : key;
    this.pruneIdempotencyCache();

    const existing = this.idempotencyCache.get(cacheKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        sendError(
          res,
          409,
          "Idempotency-Key was already used for a different request.",
          "IDEMPOTENCY_KEY_REUSED",
        );
        return { handled: true };
      }
      const cached = await existing.response;
      for (const [name, value] of Object.entries(cached.headers ?? {})) {
        res.setHeader(name, value);
      }
      // Keep the response contract stable across the initial and replayed
      // deliveries. The original response advertises the accepted key too;
      // omitting it only on replay makes retries harder to correlate.
      res.setHeader("Idempotency-Key", key);
      res.setHeader("Idempotency-Replayed", "true");
      sendJson(res, cached.status, cached.body);
      return { handled: true };
    }

    if (this.idempotencyCache.size >= IDEMPOTENCY_MAX_ENTRIES) {
      // Only a new request needs space. A retry can use its existing record
      // even when that record would be the first candidate for eviction.
      const oldestSettled = [...this.idempotencyCache.entries()].find(([, record]) => record.settled);
      if (!oldestSettled) {
        sendError(
          res,
          503,
          "Too many mutating requests are currently awaiting idempotent completion; retry shortly.",
          "IDEMPOTENCY_CACHE_BUSY",
        );
        return { handled: true };
      }
      this.idempotencyCache.delete(oldestSettled[0]);
    }

    let resolveResponse!: (response: CachedBridgeResponse) => void;
    const response = new Promise<CachedBridgeResponse>((resolve) => {
      resolveResponse = resolve;
    });
    const record: BridgeIdempotencyRecord = {
      fingerprint,
      // Pending records are capacity-bounded separately and are never pruned.
      // The replay TTL starts only after the mutation has actually settled.
      expiresAt: Number.POSITIVE_INFINITY,
      response,
      resolve: resolveResponse,
      settled: false,
    };
    this.idempotencyCache.set(cacheKey, record);
    responseRecorders.set(res, (captured) => {
      if (record.settled) return;
      record.settled = true;
      record.expiresAt = Date.now() + IDEMPOTENCY_TTL_MS;
      const serializedBytes = Buffer.byteLength(JSON.stringify(captured.body), "utf8");
      if (serializedBytes <= IDEMPOTENCY_MAX_RESPONSE_BYTES) {
        record.resolve(captured);
      } else {
        const mutation = responseMutationContexts.get(res);
        const succeeded = captured.status >= 200 && captured.status < 300;
        const mutationStateKnown = mutation?.didMutate !== undefined;
        const didMutate = mutation?.didMutate === true;
        // A replay is a delivery of an already-settled request, not a new
        // conflict. A synthetic 409 would make clients treat a known
        // successful commit as a failed mutation and obscure whether retrying
        // could duplicate it. Preserve success/failure status and return a
        // bounded receipt with the strongest commit evidence we have.
        record.resolve({
          status: captured.status,
          body: succeeded
            ? {
              ok: true,
              completed: mutationStateKnown ? true : null,
              responseOmitted: true,
              retrySafe: mutationStateKnown && !didMutate,
              nonRetryable: didMutate || !mutationStateKnown,
              outcome: didMutate
                ? "COMMITTED"
                : mutationStateKnown
                  ? "COMPLETED_NO_MUTATION"
                  : "COMMIT_STATE_UNKNOWN",
              code: "IDEMPOTENCY_REPLAY_RESPONSE_OMITTED",
              message: didMutate
                ? "The original mutation committed, but its full response exceeded the idempotency replay limit. Inspect current vault state before issuing a new request."
                : mutationStateKnown
                  ? "The original request completed without a guarded mutation, but its full response exceeded the idempotency replay limit."
                  : "The original request returned success, but its full response exceeded the idempotency replay limit and its commit state is unknown. Inspect current vault state before issuing a new request.",
              originalStatus: captured.status,
              maxBytes: IDEMPOTENCY_MAX_RESPONSE_BYTES,
              ...(mutation?.targets?.length ? { targets: mutation.targets } : {}),
            }
            : {
              error: "The original request failed, but its full error response exceeded the idempotency replay limit.",
              code: "IDEMPOTENCY_REPLAY_RESPONSE_OMITTED",
              originalStatus: captured.status,
              maxBytes: IDEMPOTENCY_MAX_RESPONSE_BYTES,
            },
          headers: captured.headers,
        });
      }
      res.setHeader("Idempotency-Key", key);
    });
    return { handled: false, cacheKey, record };
  }

  private finishIdempotentRequest(
    res: ServerResponse,
    prepared: { cacheKey?: string; record?: BridgeIdempotencyRecord },
  ): void {
    responseRecorders.delete(res);
    if (!prepared.cacheKey || !prepared.record || prepared.record.settled) return;
    // A mutating handler should always terminate through sendJson. If one
    // unexpectedly returns a streaming/plain response, do not retain a
    // permanently pending key or let duplicate callers wait forever.
    this.idempotencyCache.delete(prepared.cacheKey);
    prepared.record.settled = true;
    prepared.record.resolve({
      status: 500,
      body: {
        error: "Mutating request ended without a replayable JSON response.",
        code: "IDEMPOTENCY_RESPONSE_UNAVAILABLE",
      },
    });
  }

  /**
   * Idempotency keys are scoped to one authenticated bridge session. A
   * restart/token rotation must not allow a later client to replay a response
   * produced under the previous credential or vault session.
   */
  private resetIdempotencyCache(reason = "Bridge session changed; retry the request."): void {
    for (const record of this.idempotencyCache.values()) {
      if (!record.settled) {
        record.settled = true;
        record.expiresAt = Date.now();
        record.resolve({
          status: 409,
          body: {
            error: reason,
            code: "IDEMPOTENCY_SESSION_RESET",
          },
        });
      }
    }
    this.idempotencyCache.clear();
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const listenerSession = this.listenerSession;
    if (this.accessSuspended || this.disposed) {
      sendError(res, 503, "Bridge is stopping.", "BRIDGE_STOPPING");
      return;
    }
    const origin = firstHeaderValue(req.headers["origin"]);
    if (isRestrictedBridgeBrowserRequest(req.headers)) {
      sendError(
        res,
        403,
        "Browser requests are allowed only from Obsidian.",
        "ORIGIN_NOT_ALLOWED",
      );
      return;
    }
    if (origin === "app://obsidian.md") {
      res.setHeader("Access-Control-Allow-Origin", "app://obsidian.md");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Idempotency-Key, If-Match, X-MolBio-Client",
      );
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendError(res, 400, "Request URL is malformed.", "INVALID_URL");
      return;
    }
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "OPTIONS") {
      if (origin === "app://obsidian.md") {
        setCommonHeaders(res);
        res.writeHead(204);
        res.end();
      } else {
        sendError(res, 405, "Preflight not allowed.", "METHOD_NOT_ALLOWED");
      }
      return;
    }

    const authentication = authenticateBridgeRequest(req.headers, this.bearerToken);
    if (!authentication.ok) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="obsidian-molbio"');
      sendError(
        res,
        authentication.status,
        authentication.message,
        authentication.code,
      );
      return;
    }

    const vaultName = this.app.vault.getName?.() ?? "Unnamed vault";
    res.setHeader("X-MolBio-Vault", encodeURIComponent(vaultName));
    // An agent set up for one vault must not read or write another that took its port.
    // An empty id, as a setup without one sends, names no vault.
    const expectedVaultId = firstHeaderValue(req.headers["x-molbio-vault-id"])?.trim() || null;
    if (expectedVaultId !== null && expectedVaultId !== bridgeVaultId(this.app)) {
      let expectedName = "another vault", here = `vault "${vaultName}"`;
      try { const raw = firstHeaderValue(req.headers["x-molbio-vault-name"]); if (raw) expectedName = `vault "${decodeURIComponent(raw)}"`; } catch { /* Keep the generic name. */ }
      if (expectedName === here) {
        // Two vaults share the name: tell them apart by this one's folder, or its id.
        const folder = (this.app.vault.adapter as { getBasePath?: () => string } | undefined)?.getBasePath?.();
        expectedName = `another vault also named "${vaultName}"`;
        here = `the vault "${vaultName}" ${folder ? `in ${folder}` : `with id ${bridgeVaultId(this.app)}`}`;
      }
      sendJson(res, 409, { code: "VAULT_MISMATCH", vault: vaultName,
        error: `This agent was set up for ${expectedName}, but the MolBio bridge on this port belongs to ${here}. Nothing was read or changed. Open the vault the agent was set up for, or set up agent access again from "${vaultName}".` });
      return;
    }
    let expectedRevision: VaultRevision | undefined;
    try {
      expectedRevision = parseExpectedRevisionHeader(req);
    } catch (err) {
      if (err instanceof InvalidVaultRevisionError) {
        sendError(res, 400, err.message, "INVALID_REVISION");
        return;
      }
      throw err;
    }
    responseExpectedRevisions.set(res, expectedRevision);

    const isOperationRoute = /^\/operations\/[^/]+$/.test(path);
    let operationNameForRoute: string | undefined;
    if (isOperationRoute) {
      try {
        operationNameForRoute = decodeURIComponent(path.slice("/operations/".length));
      } catch {
        sendError(res, 400, "Operation name contains malformed URL encoding.", "INVALID_OPERATION_NAME");
        return;
      }
    }
    // A generic If-Match is meaningful only for operations that explicitly
    // declare one source-note CAS target.  Reject unsupported validators here
    // instead of accepting them and silently running an unguarded operation.
    const opForGate = isOperationRoute
      ? findOperation(operationNameForRoute ?? "")
      : undefined;
    if (
      isOperationRoute
      && expectedRevision
      && (!opForGate
        || (
          getOperationRevisionPolicy(opForGate).mode !== "source"
          && opForGate.outputRevisionPolicy?.outputPathKeys?.length !== 1
        ))
    ) {
      sendError(
        res,
        400,
        `Operation "${operationNameForRoute ?? ""}" does not support a transport If-Match revision; use the operation's own revision fields.`,
        "OP_REVISION_UNSUPPORTED",
      );
      return;
    }
    if (expectedRevision && !isOperationRoute && !supportsDirectRevision(method, path)) {
      sendError(
        res,
        400,
        `If-Match is not supported for ${method} ${path}; check the route and use the endpoint's declared target revision; keep revision protection when retrying.`,
        "REVISION_SCOPE_UNSUPPORTED",
      );
      return;
    }

    // ── Write-method gating ───────────────────────────────────────────────
    // Analysis-only POSTs and cloning previews remain readable with writes
    // off. Cloning commits join the ordinary write/idempotency gate below.
    const ANALYSIS_ROUTES = new Set([
      "/align",
      "/batch/compare-maps",
      "/batch/digest",
      "/batch/find-site",
      "/gibson-assembly",
      "/ligate",
      "/simulate-pcr",
      "/site-directed-mutagenesis",
      "/gateway-reaction",
      "/optimize-codons",
      "/msa",
      "/msa/external",
      "/operations",
      "/modules",
      "/sanger/parse",
      "/sanger/import",
      "/primers/design",
      "/sanger/align",
    ]);
    const isCloningRoute = ["/sanger/import", "/simulate-pcr", "/gibson-assembly", "/gateway-reaction", "/ligate", "/site-directed-mutagenesis"].includes(path)
      || /^\/plasmids\/[^/]+\/digest$/.test(path);
    const isModuleRunRoute = /^\/modules\/[^/]+\/run$/.test(path);
    const isModuleOperationRoute = isOperationRoute && operationNameForRoute?.startsWith("module-") === true;
    const isAnalysisRoute = ANALYSIS_ROUTES.has(path) ||
      /^\/plasmids\/[^/]+\/(?:digest|translate|sequence-edit\/preview|model-sequence-proposal\/(?:preview|run-module-preview))$/.test(path) ||
      /^\/plasmids\/[^/]+\/features\/(?:\d+|by-id)\/preview$/.test(path) ||
      /^\/modules\/[^/]+\/probe$/.test(path);
    // Unknown operations default to requiring writes (safe default).
    let operationInputForGate: unknown;
    if (method === "GET" && isOperationRoute) {
      operationInputForGate = operationQueryInput(url);
    }
    if (
      method === "POST"
      && ((isOperationRoute && (opForGate?.requiresWrites || isModuleOperationRoute)) || isModuleRunRoute || isCloningRoute)
    ) {
      // We need the payload before the write gate so declared preview intent
      // (dryRun:true or write:false) remains usable with bridge writes off.
      // Keep the body in the pre-read cache; the route handler will consume it
      // again without touching the request stream a second time.
      if (!isJsonContentType(req)) {
        sendError(
          res,
          415,
          'Content-Type must be "application/json" for this endpoint.',
          "INVALID_CONTENT_TYPE",
        );
        return;
      }
      try {
        const body = await readBody(req, maxBridgeBodyBytesForPath(path));
        cachePreReadRequestBody(req, body);
        try {
          operationInputForGate = JSON.parse(body);
        } catch {
          // Let handleRunOperation return its normal INVALID_JSON response;
          // malformed input never qualifies for a preview exemption.
          operationInputForGate = undefined;
        }
      } catch (err) {
        if (err instanceof BridgeHttpError) {
          sendJson(res, err.status, {
            error: err.message,
            code: err.code,
            ...(err.extras ?? {}),
          });
        } else {
          sendError(res, 400, "Unable to read request body.", "BODY_READ_ERROR");
        }
        return;
      }
    }
    // Team actions that only read the ledger or a dry-run plan pass with bridge writes off.
    // The body is read before the gate and cached; the route reads the cached copy.
    let teamReadOnly = false;
    if (method === "POST" && path === "/team-inventory/action") {
      let body: string;
      try {
        body = await readBody(req);
      } catch (err) {
        if (err instanceof BridgeHttpError) {
          sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        } else {
          sendError(res, 400, "Unable to read request body.", "BODY_READ_ERROR");
        }
        return;
      }
      cachePreReadRequestBody(req, body);
      let action: unknown;
      try {
        action = (JSON.parse(body) as { action?: unknown } | null)?.action;
      } catch {
        // The route answers malformed JSON with 400; it never qualifies as read-only.
      }
      teamReadOnly = typeof action === "string"
        && ["list", "preview", "compare", "fork-resolutions", "accepted-snapshot", "list-join-requests"].includes(action);
    }
    const operationExempt = isOperationRoute && (
      (opForGate != null && !operationRequiresWrites(opForGate, operationInputForGate)) ||
      (isModuleOperationRoute && moduleWriteIntent(operationInputForGate) === "preview")
    );
    const moduleExempt = (isModuleRunRoute || isModuleOperationRoute)
      && moduleWriteIntent(operationInputForGate) === "preview";
    const writeCapableGet = method === "GET"
      && isOperationRoute
      && opForGate?.requiresWrites === true;
    const isCloningCommit = isCloningRoute && (operationInputForGate as { write?: unknown } | undefined)?.write === true;
    const isMutatingRequest =
      ((method === "POST" || method === "PUT" || method === "DELETE") || writeCapableGet) &&
      (!isAnalysisRoute || isCloningCommit) &&
      !operationExempt &&
      !moduleExempt &&
      !teamReadOnly;
    const requiresWriteAccess = isMutatingRequest || (method === "POST" && path === "/msa/external");
    if (requiresDirectWriteRevision(method, path) && !expectedRevision) {
      sendError(
        res,
        428,
        `This write requires a strong If-Match revision from ${revisionReadHint(path)}. Read it and retry.`,
        "REVISION_REQUIRED",
      );
      return;
    }
    // External alignment launches a configured local executable, so it keeps
    // its privileged gate even though it writes no vault note or ledger.
    if (requiresWriteAccess && this.allowWrites !== true) {
      sendError(res, 403, "Write access disabled. Enable in plugin settings.", "WRITES_DISABLED");
      return;
    }
    if (isMutatingRequest) {
      const mutation: BridgeResponseMutationContext = { method, path, listenerSession, operation: bridgeLedgerOperation(path, opForGate?.name),
        prepareText: (path, source, next) => this.prepareAgentTextWrite(res, path, source, next) };
      mutation.finalize = async () => {
        if (!mutation.pending) return;
        if (!mutation.didMutate) { await settleAgentWrite(this.app, mutation.pending, null); return; }
        if (mutation.undo?.entry) {
          mutation.undo.entry.description = `Agent edit (${bridgeActorForResponse(res)}): ${mutation.summary ?? mutation.operation}`;
        }
        const operation = bridgeLedgerOperation(path, opForGate?.name);
        const targets = mutation.targets ?? [];
        // If-Match guards the note the request names, which is not always the first file written.
        const ifMatchPath = url.searchParams.get("path") ?? targets[0]?.path;
        if (!mutation.parents?.length && expectedRevision && ifMatchPath) mutation.parents = [{ path: ifMatchPath, revision: expectedRevision }];
        const notice = (recorded: boolean) => {
          try { if (!recorded || path !== "/modules/drafts" || !this.onModuleDraftSubmitted) this.showAgentWriteNotice(targets[0]?.path, operation, method === "DELETE" && /^\/plasmids\/[^/]+$/.test(path), recorded, method === "DELETE" ? mutation.summary : undefined, method === "PUT" && /^\/plasmids\/[^/]+$/.test(path) ? mutation.summary : undefined); } catch { /* A detached UI cannot change the saved outcome. */ }
        };
        // The pending plan precedes the write; settlement retains the exact committed revisions.
        try {
          const dedupedParents: Array<{ path: string; revision: string }> = [];
          const seenParentPaths = new Set<string>();
          for (const parent of mutation.parents ?? []) {
            if (seenParentPaths.has(parent.path)) continue;
            seenParentPaths.add(parent.path);
            dedupedParents.push(parent);
          }
          const settledTargets = mutation.bulkCompactChanges && targets.length > AGENT_LEDGER_BULK_SETTLE_TARGET_CAP
            ? [...targets.slice(0, 50), ...targets.slice(-50)]
            : targets;
          const settledParents = mutation.bulkCompactChanges && dedupedParents.length > AGENT_LEDGER_BULK_SETTLE_TARGET_CAP
            ? [...dedupedParents.slice(0, 50), ...dedupedParents.slice(-50)]
            : dedupedParents;
          const finalChanges = mutation.bulkCompactChanges
            ? {
                batchSummary: {
                  compact: true,
                  targetCount: targets.length,
                  ...(mutation.bulkPreviewFingerprint ? { previewFingerprint: mutation.bulkPreviewFingerprint } : {}),
                  parentCount: dedupedParents.length,
                  ...(targets.length > settledTargets.length ? {
                    targetsTruncated: true, targetsRevision: computeVaultRevision(JSON.stringify(targets)),
                  } : {}),
                  ...(dedupedParents.length > settledParents.length ? {
                    parentsTruncated: true, parentsRevision: computeVaultRevision(JSON.stringify(dedupedParents)),
                  } : {}),
                  ...(targets[0] ? { firstPath: targets[0].path } : {}),
                  ...(targets.length > 0 ? { lastPath: targets[targets.length - 1].path } : {}),
                },
              }
            : mutation.changes;
          const completed = { actor: bridgeActorForResponse(res), operation,
            summary: mutation.summary ?? `${method} ${decodeURIComponent(path)}`,
            parents: settledParents,
            targets: settledTargets, ...(finalChanges ? { changes: finalChanges } : {}) };
          // A durable confirmation remains readable even if settlement stalls or fails.
          try { await updatePendingAgentWrite(this.app, mutation.pending, { ...completed, committed: true }); }
          catch { /* A later settlement can still succeed after a transient disk failure. */ }
          await settleAgentWrite(this.app, mutation.pending, completed);
        } catch (error) { notice(false); throw error; }
        notice(true);
      };
      responseMutationContexts.set(res, mutation);
    }

    if ((method === "POST" || method === "PUT") && !isJsonContentType(req)) {
      sendError(
        res,
        415,
        'Content-Type must be "application/json" for this endpoint.',
        "INVALID_CONTENT_TYPE",
      );
      return;
    }

    let idempotency: Awaited<ReturnType<HttpBridge["prepareIdempotentRequest"]>>;
    try {
      idempotency = await this.prepareIdempotentRequest(
        req,
        res,
        method,
        url,
        path !== "/team-inventory/action" && (requiresWriteAccess ||
          (method === "POST" && isModuleRunRoute && this.allowWrites === true)),
      );
    } catch (err) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.extras ?? {}),
        });
      } else {
        sendError(res, 400, "Unable to prepare idempotent request.", "IDEMPOTENCY_ERROR");
      }
      return;
    }
    if (idempotency.handled) return;
    responseActors.set(res, authenticatedBridgeActor(req.headers));

    // ── Route dispatch ────────────────────────────────────────────────────
    try {
      if ((path === "/team-inventory/status" && method === "GET") || (path === "/team-inventory/action" && method === "POST")) {
        const { prepareTeamInventoryAction, parseTeamInventoryActionBody, teamInventoryHttpError } = await import("./team-inventory-api");
        const teamToken = firstHeaderValue(req.headers["x-molbio-team-token"]) ?? undefined;
        const raw = method === "POST" ? await readBody(req) : undefined;
        let action = "status";
        let input: unknown;
        let execute: Awaited<ReturnType<typeof prepareTeamInventoryAction>>;
        try {
          if (raw !== undefined) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              sendError(res, 400, "The request body is not valid JSON.", "TEAM_INVENTORY_BAD_REQUEST");
              return;
            }
            ({ action, input } = parseTeamInventoryActionBody(parsed));
          }
          execute = await prepareTeamInventoryAction(this.app, teamToken, action, input);
        } catch (error) {
          const answer = teamInventoryHttpError(error);
          sendError(res, answer.status, answer.message, answer.code);
          return;
        }
        // A shared bridge bearer is insufficient to authorize a team action
        // or a replay of its result. Check the team credential on every call.
        idempotency = await this.prepareIdempotentRequest(req, res, method, url, isMutatingRequest, teamToken);
        if (idempotency.handled) return;
        try {
          sendJson(res, 200, await execute());
        } catch (error) {
          const answer = teamInventoryHttpError(error);
          sendError(res, answer.status, answer.message, answer.code);
        }
        return;
      }
      if (method === "GET") {
        if (path === "/health") {
          await this.handleHealth(res);
        } else if (path === "/agent-context") {
          await this.handleAgentContext(res);
        } else if (path === "/plasmids") {
          await this.handleListPlasmids(res);
        } else if (path === "/protein/lookup") {
          await this.handleProteinLookup(req, res, url);
        } else if (path === "/operations") {
          await this.handleListOperations(res);
        } else if (/^\/operations\/[^/]+$/.test(path)) {
          const operationName = operationNameForRoute ?? path.slice("/operations/".length);
          const operation = findOperation(operationName);
          if (operation && operation.httpMethod !== "GET") {
            sendError(
              res,
              405,
              `Operation "${operationName}" requires ${operation.httpMethod}.`,
              "METHOD_NOT_ALLOWED",
            );
          } else {
            await this.handleRunOperation(req, res, operationName, url);
          }
        } else if (/^\/modules\/drafts\/[^/]+$/.test(path)) {
          const draftMatch = path.match(/^\/modules\/drafts\/([^/]+)$/);
          await this.handleGetModuleDraft(res, decodeURIComponent(draftMatch?.[1] ?? ""));
        } else if (path === "/modules") {
          await this.handleListModules(res);
        } else if (path === "/codon-optimization") {
          await this.handleCodonOptimizationOptions(res);
        } else if (path === "/restriction/enzymes" || path === "/enzymes") {
          await this.handleListRestrictionEnzymes(res);
        } else if (path === "/restriction/enzyme-sets" || path === "/enzyme-sets") {
          await this.handleListEnzymeSets(res);
        } else if (path === "/sanger") {
          await this.handleSangerList(res);
        } else if (path === "/primers") {
          await this.handleListPrimers(res, url);
        } else {
          const detailMatch = path.match(/^\/plasmids\/([^/]+)$/);
          const rawMatch = path.match(/^\/plasmids\/([^/]+)\/raw$/);
          const restrictionSitesMatch = path.match(/^\/plasmids\/([^/]+)\/restriction-sites$/);
          const featureTranslateMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)\/(translate|fasta)$/);
          const gcMatch = path.match(/^\/plasmids\/([^/]+)\/gc$/);
          const orfsMatch = path.match(/^\/plasmids\/([^/]+)\/orfs$/);
          const genbankMatch = path.match(/^\/plasmids\/([^/]+)\/genbank$/);
          const afMatch = path.match(/^\/protein\/alphafold\/([^/]+)$/);
          const pdbMatch = path.match(/^\/protein\/pdb\/([^/]+)$/);
          const sangerDetailMatch = path.match(/^\/sanger\/([^/]+)$/);

          if (detailMatch) {
            await this.handlePlasmidDetail(res, decodeURIComponent(detailMatch[1]), url);
          } else if (rawMatch) {
            await this.handlePlasmidRaw(res, decodeURIComponent(rawMatch[1]), url);
          } else if (restrictionSitesMatch) {
            await this.handleRestrictionSites(req, res, decodeURIComponent(restrictionSitesMatch[1]), url);
          } else if (featureTranslateMatch) {
            await this.handleTranslateFeature(res, decodeURIComponent(featureTranslateMatch[1]), featureTranslateMatch[2], url, featureTranslateMatch[3] === "fasta");
          } else if (gcMatch) {
            await this.handleGcContent(req, res, decodeURIComponent(gcMatch[1]), url);
          } else if (orfsMatch) {
            await this.handleOrfs(req, res, decodeURIComponent(orfsMatch[1]), url);
          } else if (genbankMatch) {
            await this.handleGenbank(res, decodeURIComponent(genbankMatch[1]), url);
          } else if (afMatch) {
            await this.handleAlphaFold(res, decodeURIComponent(afMatch[1]));
          } else if (pdbMatch) {
            await this.handlePdbText(res, decodeURIComponent(pdbMatch[1]));
          } else if (sangerDetailMatch) {
            await this.handleSangerDetail(res, decodeURIComponent(sangerDetailMatch[1]));
          } else {
            sendError(res, 404, `No route for ${path}`, "NOT_FOUND");
          }
        }
      } else if (method === "POST" && path === "/plasmids") {
        await this.handleCreatePlasmid(req, res);
      } else if (method === "POST" && path === "/protein/open-chimerax") {
        await this.handleOpenInChimeraX(req, res);
      } else if (method === "POST" && path === "/canvas/cloning-strategy") {
        await this.handleCreateCanvas(req, res);
      } else if (method === "POST" && path === "/import/fasta") {
        await this.handleImportFasta(req, res);
      } else if (method === "POST" && path === "/import/genbank") {
        await this.handleImportGenBank(req, res);
      } else if (method === "POST" && path === "/align") {
        await this.handleAlign(req, res);
      } else if (method === "POST" && path === "/batch/compare-maps") {
        await this.handleBatchCompareMaps(req, res);
      } else if (method === "POST" && path === "/batch/digest") {
        await this.handleBatchDigest(req, res);
      } else if (method === "POST" && (path === "/restriction/enzymes" || path === "/enzymes")) {
        await this.handleSaveCustomRestrictionEnzyme(req, res);
      } else if (method === "POST" && (path === "/restriction/enzyme-sets" || path === "/enzyme-sets")) {
        await this.handleSaveEnzymeSet(req, res);
      } else if (method === "POST" && path === "/batch/find-site") {
        await this.handleBatchFindSite(req, res);
      } else if (method === "POST" && path === "/ligate") {
        await this.handleLigate(req, res);
      } else if (method === "POST" && path === "/gibson-assembly") {
        await this.handleGibsonAssembly(req, res);
      } else if (method === "POST" && path === "/gateway-reaction") {
        await this.handleGatewayReaction(req, res);
      } else if (method === "POST" && path === "/site-directed-mutagenesis") {
        await this.handleSiteDirectedMutagenesis(req, res);
      } else if (method === "POST" && path === "/simulate-pcr") {
        await this.handleSimulatePcr(req, res);
      } else if (method === "POST" && path === "/optimize-codons") {
        await this.handleOptimizeCodons(req, res);
      } else if (method === "POST" && path === "/msa") {
        await this.handleMsa(req, res);
      } else if (method === "POST" && path === "/msa/external") {
        await this.handleMsaExternal(req, res);
      } else if (method === "POST" && path === "/primers/design") {
        await this.handleDesignPrimers(req, res);
      } else if (method === "POST" && path === "/sanger/import") {
        await this.handleImportTrace(req, res);
      } else if (method === "POST" && path === "/sanger/parse") {
        await this.handleSangerParse(req, res);
      } else if (method === "POST" && path === "/sanger/align") {
        await this.handleSangerAlign(req, res);
      } else if (method === "POST") {
        if (path === "/modules/drafts") {
          await this.handleSubmitModuleDraft(req, res);
          return;
        }
        const moduleProbeMatch = path.match(/^\/modules\/([^/]+)\/probe$/);
        const moduleRunMatch = path.match(/^\/modules\/([^/]+)\/run$/);
        if (moduleProbeMatch) {
          await this.handleProbeModule(req, res, decodeURIComponent(moduleProbeMatch[1]));
          return;
        }
        if (moduleRunMatch) {
          await this.handleRunModule(req, res, decodeURIComponent(moduleRunMatch[1]), url.searchParams.get("response") === "compact");
          return;
        }
        const opMatch = path.match(/^\/operations\/([^/]+)$/);
        if (opMatch) {
          const operationName = operationNameForRoute ?? opMatch[1];
          const operation = findOperation(operationName);
          if (operation && operation.httpMethod !== method) {
            sendError(
              res,
              405,
              `Operation "${operationName}" requires ${operation.httpMethod}.`,
              "METHOD_NOT_ALLOWED",
            );
            return;
          }
          await this.handleRunOperation(req, res, operationName, url);
          return;
        }
        const rotateMatch = path.match(/^\/plasmids\/([^/]+)\/rotate$/);
        const identityRepairMatch = path.match(/^\/plasmids\/([^/]+)\/identity\/repair$/);
        // Feature action sub-routes must come BEFORE the bare /features$ match.
        const featurePreviewMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)\/preview$/);
        const nudgeMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)\/nudge$/);
        const reverseStrandMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)\/reverse-strand$/);
        const duplicateMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)\/duplicate$/);
        const addFeatureMatch = path.match(/^\/plasmids\/([^/]+)\/features$/);
        const digestMatch = path.match(/^\/plasmids\/([^/]+)\/digest$/);
        const translateMatch = path.match(/^\/plasmids\/([^/]+)\/translate$/);
        const snapshotMatch = path.match(/^\/plasmids\/([^/]+)\/snapshot$/);
        const modelProposalPreviewMatch = path.match(/^\/plasmids\/([^/]+)\/model-sequence-proposal\/preview$/);
        const modelProposalRunModulePreviewMatch = path.match(/^\/plasmids\/([^/]+)\/model-sequence-proposal\/run-module-preview$/);
        const modelProposalApplyMatch = path.match(/^\/plasmids\/([^/]+)\/model-sequence-proposal\/apply$/);
        // Whole-plasmid-body rewrite (sibling of rotate); not under /features.
        const sequenceEditMatch = path.match(/^\/plasmids\/([^/]+)\/sequence-edit$/);
        const sequenceEditPreviewMatch = path.match(/^\/plasmids\/([^/]+)\/sequence-edit\/preview$/);
        if (identityRepairMatch) {
          await this.handleRepairDuplicateFeatureIds(
            res,
            decodeURIComponent(identityRepairMatch[1]),
            url,
          );
        } else if (rotateMatch) {
          await this.handleRotateOrigin(req, res, decodeURIComponent(rotateMatch[1]), url);
        } else if (modelProposalPreviewMatch) {
          await this.handleModelSequenceProposalPreview(req, res, decodeURIComponent(modelProposalPreviewMatch[1]), url);
        } else if (modelProposalRunModulePreviewMatch) {
          await this.handleModelSequenceProposalRunModulePreview(req, res, decodeURIComponent(modelProposalRunModulePreviewMatch[1]), url);
        } else if (modelProposalApplyMatch) {
          await this.handleModelSequenceProposalApply(req, res, decodeURIComponent(modelProposalApplyMatch[1]), url);
        } else if (sequenceEditPreviewMatch) {
          await this.handleSequenceEdit(req, res, decodeURIComponent(sequenceEditPreviewMatch[1]), url, true);
        } else if (sequenceEditMatch) {
          await this.handleSequenceEdit(req, res, decodeURIComponent(sequenceEditMatch[1]), url);
        } else if (featurePreviewMatch) {
          await this.handleEditFeature(req, res, decodeURIComponent(featurePreviewMatch[1]), featurePreviewMatch[2], url, true);
        } else if (nudgeMatch) {
          await this.handleNudgeFeature(req, res, decodeURIComponent(nudgeMatch[1]), nudgeMatch[2]);
        } else if (reverseStrandMatch) {
          await this.handleReverseFeatureStrand(req, res, decodeURIComponent(reverseStrandMatch[1]), reverseStrandMatch[2]);
        } else if (duplicateMatch) {
          await this.handleDuplicateFeature(req, res, decodeURIComponent(duplicateMatch[1]), duplicateMatch[2]);
        } else if (addFeatureMatch) {
          await this.handleAddFeature(req, res, decodeURIComponent(addFeatureMatch[1]), url);
        } else if (digestMatch) {
          await this.handleDigest(req, res, decodeURIComponent(digestMatch[1]), url);
        } else if (translateMatch) {
          await this.handleTranslate(req, res, decodeURIComponent(translateMatch[1]), url);
        } else if (snapshotMatch) {
          await this.handleSnapshot(req, res, decodeURIComponent(snapshotMatch[1]), url);
        } else if (path === "/primers") {
          await this.handleAddPrimer(req, res);
        } else {
          sendError(res, 404, `No route for ${method} ${path}`, "NOT_FOUND");
        }
      } else if (method === "PUT") {
        const updatePlasmidMatch = path.match(/^\/plasmids\/([^/]+)$/);
        const editMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)$/);
        if (updatePlasmidMatch) {
          await this.handleRenamePlasmid(
            req,
            res,
            decodeURIComponent(updatePlasmidMatch[1]),
            url,
          );
        } else if (editMatch) {
          await this.handleEditFeature(
            req,
            res,
            decodeURIComponent(editMatch[1]),
            editMatch[2],
            url,
          );
        } else {
          sendError(res, 404, `No route for ${method} ${path}`, "NOT_FOUND");
        }
      } else if (method === "DELETE") {
        const deletePlasmidMatch = path.match(/^\/plasmids\/([^/]+)$/);
        const deleteMatch = path.match(/^\/plasmids\/([^/]+)\/features\/(\d+|by-id)$/);
        const deletePrimerMatch = path.match(/^\/primers\/(.+)$/);
        const deleteCustomEnzymeMatch = path.match(/^\/(?:restriction\/)?enzymes\/([^/]+)$/);
        const deleteEnzymeSetMatch = path.match(/^\/(?:restriction\/)?enzyme-sets\/([^/]+)$/);
        if (deletePlasmidMatch) {
          await this.handleDeletePlasmid(
            req,
            res,
            decodeURIComponent(deletePlasmidMatch[1]),
            url,
          );
        } else if (deleteMatch) {
          await this.handleDeleteFeature(
            res,
            decodeURIComponent(deleteMatch[1]),
            deleteMatch[2],
            url,
          );
        } else if (deletePrimerMatch) {
          await this.handleDeletePrimer(req, res, decodeURIComponent(deletePrimerMatch[1]));
        } else if (deleteCustomEnzymeMatch) {
          await this.handleDeleteCustomRestrictionEnzyme(res, decodeURIComponent(deleteCustomEnzymeMatch[1]));
        } else if (deleteEnzymeSetMatch) {
          await this.handleDeleteEnzymeSet(res, decodeURIComponent(deleteEnzymeSetMatch[1]));
        } else {
          sendError(res, 404, `No route for ${method} ${path}`, "NOT_FOUND");
        }
      } else {
        sendError(res, 405, `Method ${method} not allowed.`, "METHOD_NOT_ALLOWED");
      }
    } catch (err) {
      if (err instanceof URIError) {
        sendError(res, 400, "URL path contains malformed percent-encoding.", "INVALID_PATH_ENCODING");
        return;
      }
      if (responseMutationContexts.get(res)?.didMutate === true) {
        sendCommittedPostprocessingReceipt(res, err);
        return;
      }
      if (err instanceof RevisionConflictError || err instanceof AtomicVaultTextConflictError) {
        this.sendBridgeWriteErrorResponse(res, err);
        return;
      }
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.extras ?? {}),
        });
        return;
      }
      if (err instanceof OperationRefusalError) {
        sendError(res, err.status, err.message, err.code);
        return;
      }
      sendError(res, 500, "Internal server error.", "INTERNAL_ERROR");
    } finally {
      const mutation = responseMutationContexts.get(res);
      try { await mutation?.completion; }
      finally {
        mutation?.undo?.release();
        this.finishIdempotentRequest(res, idempotency);
        responseActors.delete(res);
        responseExpectedRevisions.delete(res);
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Route handlers
  // ──────────────────────────────────────────────────────────────────────────

  private showAgentWriteNotice(path: string | undefined, operation: string, deleted: boolean, recorded = true, removed?: string, renamed?: string): void {
    const label = path?.split("/").pop()?.replace(/\.md$/, "") ?? "vault";
    const message = renamed ? `Agent ${renamed.replace(/^Renamed /, "renamed ")} (${operation})` : removed && !deleted ? `Agent removed ${removed.replace(/^(?:Deleted|Removed) /i, "")} from ${label} (${operation})` : `Agent ${deleted ? "deleted" : "saved"} ${label} (${operation})`;
    const detail = recorded ? message : `${message}, but the agent ledger could not record it. Check that the files in MolBio/Agent ledger can be saved`;
    if (typeof document === "undefined" || !path || path.startsWith("settings:") || deleted) {
      if (recorded) notify.ok(detail); else notify.warn(detail + ".");
      return;
    }
    const fragment = document.createDocumentFragment();
    fragment.append(document.createTextNode(detail + ". "));
    const open = document.createElement("a"); open.textContent = "Open"; open.href = "#";
    open.addEventListener("click", (event) => { event.preventDefault(); void this.app.workspace.openLinkText(path, "", true); });
    fragment.append(open); notify.actionable(fragment);
  }

  /** GET /health */
  private async handleHealth(res: ServerResponse): Promise<void> {
    const vaultName = this.app.vault.getName();
    sendJson(res, 200, {
      ok: true,
      vault: vaultName,
      pluginVersion: this.pluginVersion,
      workflows: [
        { method: "POST", path: "/primers/design", tool: "molbio_design_primers", previewOnly: true },
        { method: "POST", path: "/sanger/import", tool: "molbio_import_trace", previewFirst: true },
      ],
    });
  }

  /** GET /agent-context */
  private async handleAgentContext(res: ServerResponse): Promise<void> {
    const context = await buildAgentLaunchContext(this.app, this.buildAgentContextPlugin());
    sendJson(res, 200, context);
  }

  /** GET /codon-optimization — discover optimizer and organism/table choices. */
  private async handleCodonOptimizationOptions(res: ServerResponse): Promise<void> {
    const organisms = listCodonUsageTables().map((table) => ({
      id: table.id,
      label: table.label,
      organismName: table.organismName,
      taxId: table.taxId,
      source: table.source,
      sourceVersion: table.sourceVersion,
      geneticCodeId: table.geneticCodeId,
      builtIn: table.builtIn,
    }));
    sendJson(res, 200, {
      organisms,
      optimizers: listCodonOptimizers(),
      defaults: {
        organism: "ecoli-k12",
        optimizer: "synthesis-balanced",
        candidateCount: 128,
        avoidRare: true,
      },
    });
  }

  /** GET /restriction/enzyme-sets */
  private async handleListRestrictionEnzymes(res: ServerResponse): Promise<void> {
    const customNames = new Set(this.customRestrictionDefinitions().map((definition) => definition.name.toLowerCase()));
    const enzymes = this.allRestrictionEnzymes().map((enzyme) => ({
      name: enzyme.name,
      recognition: enzyme.recognition,
      overhang: enzyme.digestUnavailableReason ? null : enzyme.overhang,
      ...(enzyme.digestUnavailableReason ? { digestUnavailableReason: enzyme.digestUnavailableReason } : {}),
      palindromic: enzyme.palindromic,
      source: customNames.has(enzyme.name.toLowerCase()) ? "custom" : "built-in",
      ...(enzyme.typeIIs ? { typeIIs: enzyme.typeIIs } : {}),
    }));
    const revision = this.restrictionSettingsRevision();
    if (revision) setRevisionHeaders(res, revision);
    sendJson(res, 200, {
      enzymes,
      count: enzymes.length,
      customCount: customNames.size,
      revision,
    });
  }

  /** POST /restriction/enzymes  body: { name, recognition, overhang, typeIIs? } */
  private async handleSaveCustomRestrictionEnzyme(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const plugin = this.molbioSettingsPlugin();
    if (!canSaveSettingsCollections(plugin)) {
      sendError(res, 500, "MolBio plugin settings are unavailable.", "PLUGIN_UNAVAILABLE");
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    try {
      const result = await this.withOutputPathMutationLock("settings:restriction-config", async () => {
        this.assertRestrictionSettingsRevision(this.expectedRevisionForResponse(res));
        const existing = this.customRestrictionDefinitions();
        const existingNames = new Set([
          ...ALL_ENZYMES.map((enzyme) => enzyme.name.toLowerCase()),
          ...existing.map((definition) => definition.name.toLowerCase()),
        ]);
        const normalized = normalizeCustomRestrictionEnzymeDefinition(body, existingNames);
        if (!normalized.ok) {
          throw new BridgeHttpError(400, "INVALID_CUSTOM_ENZYME", normalized.message);
        }

        const definitions = sanitizeCustomRestrictionEnzymes([...existing, normalized.definition]);
        const previousSets = plugin.settings.savedEnzymeSets;
        await this.prepareAgentWrite(res, [{ path: "settings:restriction-config", revision: this.restrictionSettingsRevision({ customRestrictionEnzymes: definitions, savedEnzymeSets: previousSets }) ?? undefined }], { savedEnzyme: normalized.definition });
        this.assertRestrictionSettingsRevision(this.expectedRevisionForResponse(res));
        await this.saveSettingsCollections(plugin, {
          customRestrictionEnzymes: definitions,
          savedEnzymeSets: sanitizeSavedEnzymeSets(plugin.settings.savedEnzymeSets, restrictionEnzymeNameResolver(definitions)),
        }, res);
        markResponseMutationCommitted(res, "settings:restriction-config", this.restrictionSettingsRevision() ?? undefined);
        return { normalized: normalized.definition, customCount: definitions.length };
      });
      const revision = this.restrictionSettingsRevision();
      if (revision) setRevisionHeaders(res, revision);
      sendJson(res, 200, {
        saved: true,
        enzyme: result.normalized,
        customCount: result.customCount,
      });
    } catch (err) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      throw err;
    }
  }

  /** DELETE /restriction/enzymes/:name */
  private async handleDeleteCustomRestrictionEnzyme(res: ServerResponse, rawName: string): Promise<void> {
    const plugin = this.molbioSettingsPlugin();
    if (!canSaveSettingsCollections(plugin)) {
      sendError(res, 500, "MolBio plugin settings are unavailable.", "PLUGIN_UNAVAILABLE");
      return;
    }
    try {
      const result = await this.withOutputPathMutationLock("settings:restriction-config", async () => {
        this.assertRestrictionSettingsRevision(this.expectedRevisionForResponse(res));
        const name = rawName.trim();
        if (!name) {
          throw new BridgeHttpError(400, "INVALID_FIELD", '"name" must be a non-empty custom enzyme name.');
        }
        const existing = this.customRestrictionDefinitions();
        const match = existing.find((definition) => definition.name.toLowerCase() === name.toLowerCase());
        if (!match) {
          throw new BridgeHttpError(404, "UNKNOWN_CUSTOM_ENZYME", `Unknown custom restriction enzyme: ${name}`);
        }
        const definitions = existing.filter((definition) => definition.name.toLowerCase() !== match.name.toLowerCase());
        const previousSets = plugin.settings.savedEnzymeSets;
        const mutation = responseMutationContexts.get(res);
        if (mutation) {
          mutation.changes = { removedEnzyme: match, savedEnzymeSetsBefore: previousSets };
          mutation.summary = `Deleted enzyme ${match.name}`;
          await this.prepareAgentWrite(res, [{ path: "settings:restriction-config", revision: this.restrictionSettingsRevision({ customRestrictionEnzymes: definitions, savedEnzymeSets: previousSets }) ?? undefined }], mutation.changes);
        }
        this.assertRestrictionSettingsRevision(this.expectedRevisionForResponse(res));
        await this.saveSettingsCollections(plugin, {
          customRestrictionEnzymes: definitions,
          savedEnzymeSets: sanitizeSavedEnzymeSets(plugin.settings.savedEnzymeSets, restrictionEnzymeNameResolver(definitions)),
        }, res);
        markResponseMutationCommitted(res, "settings:restriction-config", this.restrictionSettingsRevision() ?? undefined);
        return { match, customCount: definitions.length };
      });
      const revision = this.restrictionSettingsRevision();
      if (revision) setRevisionHeaders(res, revision);
      sendJson(res, 200, {
        deleted: true,
        enzyme: result.match,
        customCount: result.customCount,
      });
    } catch (err) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      throw err;
    }
  }

  /** GET /restriction/enzyme-sets */
  private async handleListEnzymeSets(res: ServerResponse): Promise<void> {
    const inventory = this.listEnzymeSets();
    const sets = inventory.sets;
    const revision = this.restrictionSettingsRevision();
    if (revision) setRevisionHeaders(res, revision);
    sendJson(res, 200, {
      sets,
      issues: inventory.issues,
      count: sets.length,
      savedCount: sets.filter((set) => set.source === "saved").length,
      issueCount: inventory.issues.length,
      builtIn: ["common", "all"],
      default: "common",
      revision,
    });
  }

  /** POST /restriction/enzyme-sets  body: { name, enzymes } */
  private async handleSaveEnzymeSet(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;
    if (typeof b["name"] !== "string") {
      sendError(res, 400, '"name" must be a non-empty enzyme-set name.', "INVALID_FIELD");
      return;
    }
    const rawEnzymes = b["enzymes"];
    if (!Array.isArray(rawEnzymes)) {
      sendError(res, 400, '"enzymes" must be a non-empty array of enzyme names.', "INVALID_FIELD");
      return;
    }
    try {
      const saved = await this.saveEnzymeSet(
        b["name"],
        rawEnzymes,
        this.expectedRevisionForResponse(res),
        res,
      );
      if ("ok" in saved && saved.ok === false) {
        sendError(res, saved.status, saved.message, saved.code);
        return;
      }
      const revision = this.restrictionSettingsRevision();
      if (revision) setRevisionHeaders(res, revision);
      sendJson(res, 200, { saved: true, set: saved });
    } catch (err) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      throw err;
    }
  }

  /** DELETE /restriction/enzyme-sets/:name */
  private async handleDeleteEnzymeSet(res: ServerResponse, name: string): Promise<void> {
    try {
      const deleted = await this.deleteEnzymeSet(name, this.expectedRevisionForResponse(res), res);
      if ("ok" in deleted && deleted.ok === false) {
        sendError(res, deleted.status, deleted.message, deleted.code);
        return;
      }
      const revision = this.restrictionSettingsRevision();
      if (revision) setRevisionHeaders(res, revision);
      sendJson(res, 200, { deleted: true, set: deleted });
    } catch (err) {
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      throw err;
    }
  }

  private buildSummary(entry: IndexedVaultPlasmid): PlasmidSummary {
    return {
      id: entry.id,
      name: entry.name,
      path: entry.path,
      length: entry.plasmid.length,
      topology: entry.plasmid.topology,
      featureCount: plasmidFeatureCount(entry.plasmid),
      ...multipartCounts(entry.plasmid),
      hasSequence: entry.hasSequence,
      verificationStatus: entry.verificationStatus,
      ...(entry.verificationStanding ? { verificationStanding: entry.verificationStanding, savedVerificationStatus: entry.savedVerificationStatus } : {}),
      ...(entry.verificationSummary ? { verificationSummary: entry.verificationSummary } : {}),
      ...(entry.identityConflict ? { identityConflict: entry.identityConflict } : {}),
      ...(entry.featureIdentityConflict ? { featureIdentityConflict: entry.featureIdentityConflict } : {}),
    };
  }

  private invalidatePlasmidCaches(): void {
    this.plasmidCacheGeneration += 1;
    this.plasmidSnapshotCache = null;
    this.plasmidListCache = null;
  }

  /** Scope settings can change without any vault event. */
  private refreshPlasmidScope(): void {
    const key = JSON.stringify([
      (this.molbioSettingsPlugin() as { settings?: { notebookTemplatesFolder?: string } } | undefined)
        ?.settings?.notebookTemplatesFolder,
      Boolean((globalThis as VaultScopeHost).__molbioIncludeUiFixtures),
    ]);
    if (key === this.plasmidScopeKey) return;
    this.plasmidScopeKey = key;
    this.plasmidProjection = null;
    this.changedPlasmidPaths.clear();
    this.invalidatePlasmidCaches();
  }

  private watchPlasmidChanges(): void {
    const updateSangerFile = (file?: { path: string }, deleted = false) => {
      if (!this.sangerTraceFiles) return;
      if (file instanceof TFile) {
        if (!deleted && /^(?:ab1|abi)$/i.test(file.extension)) {
          this.sangerTraceFiles.set(file.path, file);
        } else {
          this.sangerTraceFiles.delete(file.path);
        }
      } else if (!deleted && file && Array.isArray((file as { children?: unknown }).children) && ((file as { children?: unknown[] }).children?.length ?? -1) === 0) {
        return;
      } else if (deleted && file?.path) {
        const prefix = `${file.path}/`;
        for (const key of this.sangerTraceFiles.keys()) {
          if (key === file.path || key.startsWith(prefix)) this.sangerTraceFiles.delete(key);
        }
      } else {
        this.sangerTraceFiles = null;
      }
    };
    const changed = (file?: { path: string }) => {
      updateSangerFile(file, false);
      if (file instanceof TFile) this.notePlasmidPathChange(file.path);
      else {
        this.plasmidProjection = null;
        this.invalidatePlasmidCaches();
      }
    };
    const deleted = (file?: { path: string }) => {
      updateSangerFile(file, true);
      if (file instanceof TFile) this.notePlasmidPathChange(file.path);
      else {
        this.plasmidProjection = null;
        this.invalidatePlasmidCaches();
      }
    };
    const renamed = (file: { path: string }, oldPath: string) => {
      if (this.sangerTraceFiles) {
        this.sangerTraceFiles.delete(oldPath);
        updateSangerFile(file, false);
      }
      if (!(file instanceof TFile)) {
        invalidatePlasmidFolderCache(oldPath, this.app);
        invalidatePlasmidFolderCache(file.path, this.app);
        this.plasmidProjection = null;
        this.invalidatePlasmidCaches();
        return;
      }
      this.notePlasmidPathChange(oldPath);
      this.notePlasmidPathChange(file.path);
    };
    // Register each event type explicitly to satisfy overloaded vault.on() signatures.
    this.app.vault.on("create", changed);
    this.app.vault.on("modify", changed);
    this.app.vault.on("delete", deleted);
    this.app.vault.on("rename", renamed);
    this.plasmidMetadataEvent = this.app.metadataCache.on?.("changed", changed) ?? null;
    this.sangerTraceWatcherActive = true;
    // Track handlers for cleanup in stop().
    this.vaultEventHandlers.push(
      { type: "create", handler: changed as (...args: unknown[]) => void },
      { type: "modify", handler: changed as (...args: unknown[]) => void },
      { type: "delete", handler: deleted as (...args: unknown[]) => void },
      { type: "rename", handler: renamed as (...args: unknown[]) => void },
    );
  }

  private getSangerTraceFiles(caseInsensitive = false): TFile[] {
    const matchesExtension = (file: TFile) =>
      caseInsensitive
        ? /^(?:ab1|abi)$/i.test(file.extension)
        : file.extension === "ab1" || file.extension === "abi";
    if (!this.sangerTraceWatcherActive) {
      return this.app.vault.getFiles().filter(matchesExtension);
    }
    if (!this.sangerTraceFiles) {
      const files = new Map<string, TFile>();
      for (const file of this.app.vault.getFiles()) {
        if (/^(?:ab1|abi)$/i.test(file.extension)) {
          files.set(file.path, file);
        }
      }
      this.sangerTraceFiles = files;
    }
    const entries = [...this.sangerTraceFiles.values()];
    return caseInsensitive ? entries : entries.filter(matchesExtension);
  }

  private notePlasmidPathChange(path: string): void {
    // A RO-Crate marker changes the scope of an entire folder.
    if (path.toLowerCase().endsWith("/ro-crate-metadata.json")) {
      this.plasmidProjection = null;
      this.changedPlasmidPaths.clear();
    } else if (path.toLowerCase().endsWith(".md")) {
      invalidatePlasmidCache(path, this.app);
      if (
        this.plasmidProjection !== null
        && this.plasmidSnapshotLoad === null
        && !this.plasmidProjection.has(path)
        && !this.plasmidListCache?.unreadablePaths.has(path)
      ) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
          if (!shouldReadFileForPlasmid(this.app, file)) return;
        } else {
          return;
        }
      }
      this.changedPlasmidPaths.add(path);
    } else {
      return;
    }
    this.invalidatePlasmidCaches();
  }

  private isIndexedPlasmidPath(path: string): boolean {
    const folders = path.split("/");
    folders.pop();
    for (let depth = 1; depth <= folders.length; depth++) {
      if (this.app.vault.getAbstractFileByPath(`${folders.slice(0, depth).join("/")}/ro-crate-metadata.json`)) {
        return false;
      }
    }
    return isDefaultScopePath(path, {
      includeUiFixtures: Boolean((globalThis as VaultScopeHost).__molbioIncludeUiFixtures),
      notebookTemplatesFolder: (this.molbioSettingsPlugin() as { settings?: { notebookTemplatesFolder?: string } } | undefined)?.settings?.notebookTemplatesFolder,
    });
  }

  private async updatePlasmidProjection(): Promise<IndexedVaultPlasmid[]> {
    const projection = this.plasmidProjection;
    if (!projection) return loadVaultPlasmids(this.app);
    const next = new Map(projection);
    for (const path of this.changedPlasmidPaths) {
      next.delete(path);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || !this.isIndexedPlasmidPath(path)) continue;
      // The selected-path helper has a size guard that the full plasmid
      // loader does not. Preserve full-loader behavior for that rare case.
      if (!Number.isSafeInteger(file.stat?.size) || file.stat.size < 0 || file.stat.size > NOTE_SIZE_LIMIT) {
        return loadVaultPlasmids(this.app);
      }
      // Fresh selected-path reads detect same-mtime edits and never enumerate
      // the vault. Unchanged paths retain their parsed projection.
      const entry = await loadFreshVaultPlasmidByPath(this.app, path, projection.get(path));
      // A stable-read retry can encounter a sync that crossed the selected
      // loader's size limit. Keep the full-loader fallback in that case too.
      if (!Number.isSafeInteger(file.stat?.size) || file.stat.size < 0 || file.stat.size > NOTE_SIZE_LIMIT) {
        return loadVaultPlasmids(this.app);
      }
      if (entry) next.set(path, entry);
    }
    const entries = [...next.values()];
    entries.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    // Preserve the revision's lazy cutter accessors while updating conflicts.
    // Spreading an entry freezes readiness before evaluating its count.
    return annotateDuplicatePlasmidIds(entries);
  }

  /**
   * Re-read one note the bridge has just written. The path is marked changed
   * here rather than on the vault event, which may arrive later, so the entry
   * and its identity diagnostics come from the note as written.
   */
  private async loadPlasmidAfterWrite(path: string): Promise<IndexedVaultPlasmid | undefined> {
    this.notePlasmidPathChange(path);
    return (await this.loadPlasmidSnapshot()).find((candidate) => candidate.path === path);
  }

  /**
   * Return one internally consistent vault snapshot. An invalidation that
   * lands while a path update or full load is awaiting prevents old data from
   * being published and makes the caller retry against the new generation.
   */
  private async loadPlasmidSnapshot(): Promise<IndexedVaultPlasmid[]> {
    for (;;) {
      this.refreshPlasmidScope();
      const generation = this.plasmidCacheGeneration;
      if (this.plasmidSnapshotCache?.generation === generation) {
        return this.plasmidSnapshotCache.entries;
      }

      let pending = this.plasmidSnapshotLoad;
      if (!pending || pending.generation !== generation) {
        pending = {
          generation,
          promise: this.updatePlasmidProjection(),
        };
        this.plasmidSnapshotLoad = pending;
      }

      let entries: IndexedVaultPlasmid[];
      try {
        entries = await pending.promise;
      } finally {
        if (this.plasmidSnapshotLoad === pending) this.plasmidSnapshotLoad = null;
      }
      this.refreshPlasmidScope();
      if (generation !== this.plasmidCacheGeneration) continue;
      this.plasmidProjection = new Map(entries.map((entry) => [entry.path, entry]));
      this.changedPlasmidPaths.clear();
      this.plasmidSnapshotCache = { generation, entries };
      return entries;
    }
  }

  /**
   * Build O(1) Path/Id/Name lookup maps from a `loadVaultPlasmids`
   * snapshot so `resolveIndexedPlasmid` (and other handlers that perform multi-
   * key lookups in one request) can do `map.get(...)` instead of O(N)
   * `.find()` / `.filter()` per key. The id+name indexes are
   * `Map<string, IndexedVaultPlasmid[]>` because both keys are NON-UNIQUE — the
   * resolver still needs to detect ambiguity (AMBIGUOUS_ID, AMBIGUOUS_PLASMID).
   * The path index is `Map<string, IndexedVaultPlasmid>` because path is unique
   * per file.
   */
  private buildPlasmidIndex(plasmids: IndexedVaultPlasmid[]): BridgePlasmidIndex {
    const byPath = new Map<string, IndexedVaultPlasmid>();
    const byId = new Map<string, IndexedVaultPlasmid[]>();
    const byNameOrBasename = new Map<string, IndexedVaultPlasmid[]>();
    for (const entry of plasmids) {
      byPath.set(entry.path, entry);
      if (entry.id) {
        const existing = byId.get(entry.id);
        if (existing) existing.push(entry);
        else byId.set(entry.id, [entry]);
      }
      const lowerName = entry.name.toLowerCase();
      const basename = entry.path.split("/").pop()?.replace(/\.md$/i, "").toLowerCase() ?? "";
      // Index by both display name and file basename so single-key lookups
      // work for either alias. Same entry under multiple keys is fine.
      for (const key of new Set([lowerName, basename])) {
        if (!key) continue;
        const existing = byNameOrBasename.get(key);
        if (existing) {
          if (!existing.includes(entry)) existing.push(entry);
        } else {
          byNameOrBasename.set(key, [entry]);
        }
      }
    }
    return { byPath, byId, byNameOrBasename };
  }

  private isValidPlasmidSelectorPath(path: string): boolean {
    return path.length > 0
      && !path.includes("..")
      && !path.startsWith("/")
      && !path.includes("\\")
      && !/[\u0000-\u001f\u007f]/.test(path);
  }

  /** Resolve a selector against one immutable indexed snapshot. */
  private resolvePlasmidSelector(
    selector: BridgePlasmidSelector,
    index: BridgePlasmidIndex,
  ): IndexedVaultPlasmid | null {
    if (typeof selector === "string") {
      const name = sanitizeName(selector);
      if (!name) {
        throw new BridgeHttpError(400, "INVALID_NAME", `Invalid plasmid name: "${selector}".`);
      }
      const matches = index.byNameOrBasename.get(name.toLowerCase()) ?? [];
      if (matches.length > 1) {
        throw new BridgeHttpError(
          409,
          "AMBIGUOUS_PLASMID",
          `Multiple plasmids matched "${name}". Supply an exact path or id selector instead.`,
          {
            matches: matches.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
            candidates: matches.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
          },
        );
      }
      return matches[0] ?? null;
    }

    if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
      throw new BridgeHttpError(400, "INVALID_SELECTOR", "A plasmid selector must be a name string or an object containing path and/or id.");
    }
    const path = typeof selector.path === "string" && selector.path.length > 0
      ? selector.path
      : undefined;
    const id = typeof selector.id === "string" && selector.id.length > 0
      ? selector.id
      : undefined;
    if (!path && !id) {
      throw new BridgeHttpError(400, "INVALID_SELECTOR", "A structured plasmid selector requires a non-empty path or id.");
    }
    if (path && !this.isValidPlasmidSelectorPath(path)) {
      throw new BridgeHttpError(400, "INVALID_PATH", "Invalid plasmid path.");
    }

    const pathMatch = path ? index.byPath.get(path) ?? null : null;
    let idMatch: IndexedVaultPlasmid | null = null;
    if (id) {
      const idMatches = index.byId.get(id) ?? [];
      if (idMatches.length > 1) {
        throw new BridgeHttpError(
          409,
          "AMBIGUOUS_ID",
          `Multiple plasmids matched id "${id}".`,
          {
            matches: idMatches.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
            candidates: idMatches.map((entry) => ({ id: entry.id, name: entry.name, path: entry.path })),
          },
        );
      }
      idMatch = idMatches[0] ?? null;
    }

    if (path && id) {
      if (pathMatch && idMatch && pathMatch.path !== idMatch.path) {
        throw new BridgeHttpError(
          409,
          "TARGET_SELECTOR_MISMATCH",
          "The supplied plasmid path and id resolve to different notes.",
          {
            selectors: { path, id },
            pathTarget: { id: pathMatch.id, name: pathMatch.name, path: pathMatch.path },
            idTarget: { id: idMatch.id, name: idMatch.name, path: idMatch.path },
          },
        );
      }
      return pathMatch && idMatch ? pathMatch : null;
    }
    return path ? pathMatch : idMatch;
  }

  private async resolveIndexedPlasmid(name: string, url: URL): Promise<IndexedVaultPlasmid | null> {
    const pathParam = url.searchParams.get("path");
    const idParam = url.searchParams.get("id");
    const plasmids = await this.loadPlasmidSnapshot();
    const index = this.buildPlasmidIndex(plasmids);
    const resolved = this.resolvePlasmidSelector(
      pathParam || idParam
        ? { ...(pathParam ? { path: pathParam } : {}), ...(idParam ? { id: idParam } : {}) }
        : name,
      index,
    );
    if (resolved || idParam) return resolved;
    // A note whose plasmid block does not parse is missing from the index;
    // say why rather than answering "not found".
    const problems = await this.unreadablePlasmids(pathParam ? { path: pathParam } : name);
    if (problems.length) throw new BridgeHttpError(422, "PARSE_ERROR", problems[0].error, { path: problems[0].path });
    return null;
  }

  /** Shared diagnostics for omitted batch sources and exact-note reads. */
  private async unreadablePlasmids(selector?: BridgePlasmidSelector, indexedPaths?: ReadonlySet<string>): Promise<UnreadablePlasmidSummary[]> {
    const markdown = this.app.vault.getMarkdownFiles();
    const scope = { exportRoots: vaultExportRoots(this.app, markdown),
      notebookTemplatesFolder: (this.molbioSettingsPlugin() as { settings?: { notebookTemplatesFolder?: string } } | undefined)?.settings?.notebookTemplatesFolder };
    const candidates = typeof selector === "object" && selector.path
      ? [this.app.vault.getAbstractFileByPath(selector.path)]
      // The index's own metadata prefilter: a note it would never read cannot hold an unreadable block.
      : markdown.filter(file => !indexedPaths?.has(file.path) && isDefaultScopePath(file.path, scope) && shouldReadFileForPlasmid(this.app, file) && (
        selector === undefined
        || typeof selector === "string"
        || typeof selector === "object" && selector.id && this.app.metadataCache.getFileCache(file)?.frontmatter?.molbio_id === selector.id
      ));
    const problems: UnreadablePlasmidSummary[] = [];
    for (const file of candidates) {
      if (!(file instanceof TFile) || file.extension !== "md") continue;
      if (typeof selector === "string" && file.basename.toLowerCase() !== selector.toLowerCase()) {
        // A bad feature collection can still have a readable declared name;
        // parse that scalar alone so names work just as they do in the index.
        let declaredName: unknown;
        try {
          const source = await this.app.vault.cachedRead(file);
          const declaration = extractFirstPlasmidBlock(source)?.match(/^name:\s*(.+)$/m)?.[1];
          declaredName = declaration ? (parseYaml(`name: ${declaration}`) as { name?: unknown })?.name : undefined;
        } catch { continue; }
        if (typeof declaredName !== "string" || declaredName.toLowerCase() !== selector.toLowerCase()) continue;
      }
      const problem = await this.plasmidParseProblem(file);
      if (problem) problems.push({ name: file.basename, path: file.path, unreadable: true, code: "PARSE_ERROR",
        error: `${file.path} has a plasmid block that does not parse: ${problem}` });
    }
    return problems;
  }

  /** The parse message for a note whose plasmid block is unreadable, else null. */
  private async plasmidParseProblem(file: TFile): Promise<string | null> {
    let content: string;
    try {
      content = await this.app.vault.cachedRead(file);
    } catch {
      return null;
    }
    if (!/(`{3,}|~{3,})\s*plasmid\b/.test(content)) return null;
    const block = extractFirstPlasmidBlock(content);
    if (!block) return null;
    const parsed = parsePlasmidBlock(block);
    return parsed.ok ? null : parsed.errors.map((error) => error.message).join("; ");
  }

  /** GET /plasmids — list all notes that contain a plasmid block. */
  private async handleListPlasmids(res: ServerResponse): Promise<void> {
    for (;;) {
      this.refreshPlasmidScope();
      const generation = this.plasmidCacheGeneration;
      if (this.plasmidListCache?.generation === generation) {
        sendJson(res, 200, this.plasmidListCache.entries);
        return;
      }

      const snapshot = await this.loadPlasmidSnapshot();
      if (generation !== this.plasmidCacheGeneration) continue;
      const indexedPaths = new Set(snapshot.map((entry) => entry.path));
      const markdown = this.app.vault.getMarkdownFiles();
      // Same scope as the plasmid index, so templates and exports stay out.
      const scope = {
        exportRoots: vaultExportRoots(this.app, markdown),
        notebookTemplatesFolder: (this.molbioSettingsPlugin() as { settings?: { notebookTemplatesFolder?: string } } | undefined)
          ?.settings?.notebookTemplatesFolder,
      };
      const unreadable: UnreadablePlasmidSummary[] = [];
      for (const file of markdown) {
        if (
          indexedPaths.has(file.path)
          || !isDefaultScopePath(file.path, scope)
          || !shouldReadFileForPlasmid(this.app, file)
        ) continue;
        const problem = await this.plasmidParseProblem(file);
        if (problem) {
          unreadable.push({ name: file.basename, path: file.path, unreadable: true, code: "PARSE_ERROR", error: problem });
        }
      }
      const entries = [...snapshot.map((entry) => this.buildSummary(entry)), ...unreadable];
      const unreadablePaths = new Set(unreadable.map((entry) => entry.path));
      this.refreshPlasmidScope();
      if (generation !== this.plasmidCacheGeneration) continue;
      this.plasmidListCache = { generation, entries, unreadablePaths };
      sendJson(res, 200, entries);
      return;
    }
  }

  /** GET /plasmids/:name — parsed detail without sequence. */
  private async handlePlasmidDetail(res: ServerResponse, rawName: string, url: URL): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const entry = await this.resolveIndexedPlasmid(name, url);
    if (!entry) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(entry.path);
    if (!(file instanceof TFile)) {
      sendError(res, 404, `No plasmid note found with path "${entry.path}".`, "NOT_FOUND");
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const revision = computeVaultRevision(content);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }

    const result = parsePlasmidBlock(block);
    if (!result.ok) {
      sendError(
        res,
        422,
        `Plasmid block in "${file.path}" has parse errors: ${result.errors.map((e) => e.message).join("; ")}`,
        "PARSE_ERROR",
      );
      return;
    }

    const { plasmid } = result;
    // sequence intentionally omitted — too large for a quick scan.
    const detail: PlasmidDetail = {
      id: entry.id,
      path: entry.path,
      name: plasmid.name,
      length: plasmid.length,
      topology: plasmid.topology,
      featureCount: plasmidFeatureCount(plasmid),
      hasSequence: plasmid.sequence != null,
      revision,
      verificationStatus: entry.verificationStatus,
      ...(entry.verificationStanding ? { verificationStanding: entry.verificationStanding, savedVerificationStatus: entry.savedVerificationStatus } : {}),
      ...(entry.verificationSummary ? { verificationSummary: entry.verificationSummary } : {}),
      ...(entry.identityConflict ? { identityConflict: entry.identityConflict } : {}),
      ...(entry.featureIdentityConflict ? { featureIdentityConflict: entry.featureIdentityConflict } : {}),
      ...multipartCounts(plasmid),
      ...(plasmid.multipart ? { multipart: { status: plasmid.multipart.status, features: plasmid.multipart.features.map(({ id, name, key, strand, parts, partStrands }) => ({ id, name, key, strand, parts, ...(partStrands ? { partStrands } : {}) })) } } : {}),
      libraryAnnotationUpdates: findLibraryAnnotationUpdates(plasmid),
      features: plasmid.features.map((f) => ({
        ...(f.id != null ? { id: f.id } : {}),
        name: f.name,
        start: f.start,
        end: f.end,
	        strand: f.strand,
	        type: f.type,
	        ...(f.color != null ? { color: f.color } : {}),
	        ...(f.shape != null ? { shape: f.shape } : {}),
	        ...(f.uniprot != null ? { uniprot: f.uniprot } : {}),
        ...(f.notes != null ? { notes: f.notes } : {}),
      })),
    };

    setRevisionHeaders(res, revision);
    sendJson(res, 200, detail);
  }

  /**
   * POST /plasmids/:name/identity/repair
   *
   * Duplicate feature ids are intentionally diagnosable through normal list
   * and detail reads, but never repaired as a side effect of parsing.  This
   * endpoint is the explicit, write-gated escape hatch: it requires a strong
   * If-Match revision and changes only the affected id scalars, preserving the
   * rest of the authored note.  The MCP proxy exposes the same contract as
   * molbio_repair_duplicate_feature_ids.
   */
  private async handleRepairDuplicateFeatureIds(
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const entry = await this.resolveIndexedPlasmid(name, url);
    if (!entry) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const target = {
      ...(entry.id ? { id: entry.id } : {}),
      name: entry.name,
      path: entry.path,
    };
    const expectedRevision = this.expectedRevisionForResponse(res);
    if (!expectedRevision) {
      sendJson(res, 428, {
        error: "A strong If-Match revision is required before repairing duplicate feature ids.",
        code: "REVISION_REQUIRED",
        target,
      });
      return;
    }

    try {
      let undo: { source: string; expectedSource: string } | undefined;
      const repairFile = this.app.vault.getAbstractFileByPath(entry.path);
      if (repairFile instanceof TFile) {
        await this.reserveAgentUndo(res, repairFile);
        if (this.app.vault.getAbstractFileByPath(entry.path) !== repairFile) throw new AtomicVaultTextConflictError(entry.path);
      }
      const result = await repairDuplicateFeatureIdsInVault(this.app, entry.path, { expectedRevision, beforeWrite: async (source, next) => {
        await this.prepareAgentTextWrite(res, entry.path, source, next);
        undo = { source, expectedSource: next };
      } });
      const file = this.app.vault.getAbstractFileByPath(entry.path);

      // Keep the repair visible in the same provenance stream as other bridge
      // mutations.  Activity logging is best-effort and must never turn a
      // successful identity repair into a failed request.
      if (result.changed && file instanceof TFile) {
        markResponseMutationCommitted(res, file.path, result.revisionAfter);
        const mutation = responseMutationContexts.get(res);
        if (mutation) mutation.parents = [{ path: file.path, revision: result.revisionBefore }];
        if (undo) this.publishAgentUndo(res, file, undo.source, undo.expectedSource);
        try {
          const repairDetail = result.repairs
            .slice(0, 32)
            .map((repair) => `${repair.previousId} → ${repair.id} at feature ${repair.index}`)
            .join(", ");
          await logBridgeActivity(res,
            this.app,
            file,
            "agent-write",
            `Repaired ${result.repairs.length} duplicate feature id${result.repairs.length === 1 ? "" : "s"}`,
            bridgeActorForResponse(res),
            {
              operationId: "repair-duplicate-feature-ids",
              actorClient: bridgeActorForResponse(res),
              outputNotePath: entry.path,
              resultStatus: "succeeded",
              resultDetail: `${repairDetail}${result.repairs.length > 32 ? `, …${result.repairs.length - 32} more` : ""}`,
            },
          );
        } catch {
          // Provenance is ancillary; the source-preserving repair already
          // committed and its response must remain truthful.
        }
      }

      let revisionAfter = result.revisionAfter;
      if (file instanceof TFile) {
        revisionAfter = computeVaultRevision(await this.readVaultText(file));
      }
      setRevisionHeaders(res, revisionAfter);

      // Re-read the indexed entry so the response also confirms that the
      // duplicate diagnostic disappeared.  This is deliberately a fresh
      // index read; the vault modify event may be delivered asynchronously.
      const updated = await this.loadPlasmidAfterWrite(entry.path);
      sendJson(res, 200, {
        changed: result.changed,
        repaired: result.changed,
        path: result.path,
        repairs: result.repairs,
        revisionBefore: result.revisionBefore,
        revisionAfter,
        ...(updated ? { plasmid: this.buildSummary(updated) } : {}),
      });
    } catch (err) {
      if (err instanceof DuplicateFeatureIdRepairRevisionRequiredError) {
        sendJson(res, 428, { error: err.message, code: "REVISION_REQUIRED", target });
        return;
      }
      if (err instanceof DuplicateFeatureIdRepairConflictError) {
        sendJson(res, 409, {
          error: err.message,
          code: "REVISION_CONFLICT",
          expectedRevision: err.expectedRevision,
          currentRevision: err.actualRevision,
          target,
        });
        return;
      }
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("Could not find plasmid note") ? 404 : 422;
      sendError(
        res,
        status,
        status === 404 ? "Plasmid note not found." : "Identity repair failed.",
        status === 404 ? "NOT_FOUND" : "IDENTITY_REPAIR_FAILED",
      );
    }
  }

  /** GET /plasmids/:name/raw — full markdown content. */
  private async handlePlasmidRaw(res: ServerResponse, rawName: string, url: URL): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const entry = await this.resolveIndexedPlasmid(name, url);
    if (!entry) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(entry.path);
    if (!(file instanceof TFile)) {
      sendError(res, 404, `No plasmid note found with path "${entry.path}".`, "NOT_FOUND");
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const revision = computeVaultRevision(content);
    // Verify it actually has a plasmid block before serving the raw content.
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }

    setRevisionHeaders(res, revision);
    sendBoundedTextResponse(res, 200, content, "text/markdown; charset=utf-8");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Write handlers
  // ──────────────────────────────────────────────────────────────────────────

  /** POST /plasmids — create a new plasmid note. */
  private async handleCreatePlasmid(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;
    if (isMultipartMutationPayload(b)) { sendError(res, 422, MULTIPART_TRANSFORM_REFUSAL, "READ_ONLY_MULTIPART"); return; }


    // Validate name
    const rawName = b["name"];
    if (typeof rawName !== "string" || rawName.trim().length === 0) {
      sendError(res, 400, 'Field "name" is required and must be a non-empty string.', "INVALID_FIELD");
      return;
    }
    const safeName = sanitizeName(rawName.trim());
    if (!safeName) {
      sendError(res, 400, "Invalid plasmid name: contains path-traversal characters.", "INVALID_NAME");
      return;
    }

    // Validate length
    const rawLength = b["length"];
    const plasmidLength = typeof rawLength === "number" ? rawLength : Number(rawLength);
    if (!Number.isFinite(plasmidLength) || !Number.isInteger(plasmidLength) || plasmidLength <= 0) {
      sendError(res, 400, 'Field "length" must be a positive integer.', "INVALID_FIELD");
      return;
    }

    // Validate topology (defaults to "circular" when omitted)
    const rawTopology = b["topology"] ?? "circular";
    if (rawTopology !== "circular" && rawTopology !== "linear") {
      sendError(res, 400, 'Field "topology" must be "circular" or "linear".', "INVALID_FIELD");
      return;
    }
    const topology = rawTopology;

    // Validate features (optional)
    const rawFeatures = b["features"];
    let features: Feature[] = [];
    if (rawFeatures != null) {
      if (!Array.isArray(rawFeatures)) {
        sendError(res, 400, 'Field "features" must be an array.', "INVALID_FIELD");
        return;
      }
      // We accept the features array as-is here — the YAML serializer in
      // plasmidToMarkdownNote will handle serialisation. Validate basic shape.
      for (let i = 0; i < rawFeatures.length; i++) {
        const f = rawFeatures[i] as Record<string, unknown>;
        if (!f || typeof f !== "object") {
          sendError(res, 400, `features[${i}] must be an object.`, "INVALID_FIELD");
          return;
        }
        if (typeof f["name"] !== "string" || (f["name"]).trim().length === 0) {
          sendError(res, 400, `features[${i}].name is required.`, "INVALID_FIELD");
          return;
        }
        const fs = Number(f["start"]);
        const fe = Number(f["end"]);
        if (!Number.isInteger(fs) || fs < 1 || fs > plasmidLength) {
          sendError(res, 400, `features[${i}].start must be an integer in [1..${plasmidLength}].`, "INVALID_FIELD");
          return;
        }
        if (!Number.isInteger(fe) || fe < 1 || fe > plasmidLength) {
          sendError(res, 400, `features[${i}].end must be an integer in [1..${plasmidLength}].`, "INVALID_FIELD");
          return;
        }
        const strandRaw = f["strand"];
        let strand: 1 | -1 | 0;
        if (strandRaw === "+" || strandRaw === 1) strand = 1;
        else if (strandRaw === "-" || strandRaw === -1) strand = -1;
        else if (strandRaw === "0" || strandRaw === 0) strand = 0;
        else {
          sendError(res, 400, `features[${i}].strand must be "+", "-", or "0".`, "INVALID_FIELD");
          return;
        }
        if (topology === "linear" && fe < fs) {
          sendError(res, 400, `features[${i}]: on linear plasmids, end must be \u2265 start.`, "INVALID_FIELD");
          return;
        }
        const rawType = typeof f["type"] === "string" ? (f["type"]).trim() : "misc_feature";
        features.push({
          id: typeof f["id"] === "string" && (f["id"]).trim().length > 0
            ? (f["id"]).trim()
            : undefined,
          name: (f["name"]).trim(),
          start: fs,
          end: fe,
          strand,
          type: rawType,
          color: typeof f["color"] === "string" ? (f["color"]).trim() : undefined,
          shape: normalizeFeatureShape(f["shape"]),
          uniprot: typeof f["uniprot"] === "string" ? (f["uniprot"]).trim() : undefined,
          notes: typeof f["notes"] === "string" ? (f["notes"]) : undefined,
        });
      }
    }

    const featureIds = new Set<string>();
    for (const feature of features) {
      if (!feature.id) continue;
      if (featureIds.has(feature.id)) {
        sendError(res, 400, `Feature id "${feature.id}" is repeated; give each feature a distinct id.`, "DUPLICATE_FEATURE_ID");
        return;
      }
      featureIds.add(feature.id);
    }

    // Validate sequence (optional)
    const rawSeq = b["sequence"];
    let sequence: string | undefined;
    if (rawSeq != null && rawSeq !== "") {
      if (typeof rawSeq !== "string") {
        sendError(res, 400, 'Field "sequence" must be a string.', "INVALID_FIELD");
        return;
      }
      const canonicalized = canonicalizeWorkbenchSequence(rawSeq);
      if (canonicalized.invalidChars.length > 0) {
        sendError(
          res,
          400,
          `Field "sequence" must contain only DNA IUPAC characters (A, C, G, T, N, R, Y, S, W, K, M, B, D, H, V); found ${canonicalized.invalidChars.join(", ")}.`,
          "INVALID_FIELD",
        );
        return;
      }
      if (canonicalized.sequence.length !== plasmidLength) {
        sendError(
          res,
          400,
          `Sequence length (${canonicalized.sequence.length}) does not match plasmid length (${plasmidLength}).`,
          "INVALID_FIELD",
        );
        return;
      }
      sequence = canonicalized.sequence;
    }

    const basePlasmid: Plasmid = {
      name: safeName,
      length: plasmidLength,
      topology,
      features,
      sequence,
    };
    const created = await this.withGeneratedOutputPath(
      safeName,
      { fallback: "plasmid" },
      async (naming) => {
        const plasmid: Plasmid = { ...basePlasmid, name: outputIdentityName(naming) };
        const baseNoteBody = plasmidToMarkdownNote(plasmid, {
          source: bridgeActorForResponse(res),
          timestamp: localDate(),
        });
        const aliases = plasmidAliasFrontmatter(this.app, naming.filePath, plasmid.name).aliases;
        const noteBody = Array.isArray(aliases) && aliases.length > 0
          ? baseNoteBody.replace(/^---\n/, `---\naliases: ${JSON.stringify(aliases)}\n`)
          : baseNoteBody;
        await this.prepareAgentTextWrite(res, naming.filePath, undefined, noteBody);
        const createdFile = await this.app.vault.create(naming.filePath, noteBody);
        markResponseMutationCommitted(res, naming.filePath, computeVaultRevision(noteBody));

        // Seed the new note's activity log with a create entry.
        if (createdFile instanceof TFile) {
          await logBridgeActivity(res,
            this.app,
            createdFile,
            "create-plasmid",
            `${naming.displayName} — ${plasmidLength.toLocaleString()} bp, ${features.length} feature${features.length === 1 ? "" : "s"}${sequence != null ? ", with sequence" : ""}`,
            bridgeActorForResponse(res),
            {
              operationId: "create-plasmid",
              outputNotePath: naming.filePath,
              displayName: naming.displayName,
              fullOutputName: naming.provenanceName,
              outputFileStem: naming.fileStem,
              resultStatus: "succeeded",
            },
          );
        }

        const freshCreated = await loadFreshVaultPlasmidByPath(this.app, naming.filePath);
        const createdEntry = freshCreated
          ? annotateFreshPlasmidAgainstCache(this.app, freshCreated)
          : null;
        return { naming, plasmid, createdEntry };
      },
    );
    const { naming, plasmid, createdEntry } = created;

    sendJson(res, 201, {
      target: {
        id: createdEntry?.id,
        path: naming.filePath,
        name: outputIdentityName(naming),
        fullOutputName: naming.provenanceName,
      },
      plasmid: createdEntry ? this.buildSummary(createdEntry) : {
        path: naming.filePath,
        name: outputIdentityName(naming),
        length: plasmidLength,
        topology,
        featureCount: plasmidFeatureCount(plasmid),
        hasSequence: sequence != null,
      },
      touchedFeatureIds: createdEntry?.plasmid.features.map((feature) => feature.id).filter(Boolean) ?? [],
      provenance: {
        by: bridgeActorForResponse(res),
        action: "create-plasmid",
        displayName: naming.displayName,
        fullOutputName: naming.provenanceName,
      },
    });
  }

  /** PUT /plasmids/:name — rename a plasmid and its note through Obsidian. */
  private async handleRenamePlasmid(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const currentName = sanitizeName(rawName);
    if (!currentName) {
      sendInvalidName(res);
      return;
    }
    const file = await this.resolveFileByNameOrPath(currentName, url);
    if (!file) {
      sendPlasmidNotFound(res, currentName);
      return;
    }

    const bodyText = await readBody(req);
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }
    if (!isBridgeRecord(body)) {
      sendInvalidBody(res);
      return;
    }
    const renameValidation = validateBridgeRenameName(body.newName);
    if (!renameValidation.ok) {
      sendError(res, 400, renameValidation.message, "INVALID_NAME");
      return;
    }
    const newName = renameValidation.name;
    const actor = bridgeActorForResponse(res);

    try {
      await this.withFileMutationLock(file, async () => {
        const originalPath = file.path;
        const source = await this.app.vault.cachedRead(file);
        const block = extractFirstPlasmidBlock(source);
        if (!block) throw new PlasmidBlockMissingError(file.path);
        const parsed = parsePlasmidBlock(block);
        if (!parsed.ok) {
          throw new PlasmidBlockParseError(
            parsed.errors.map((entry) => entry.message).join("; "),
          );
        }

        const slash = originalPath.lastIndexOf("/");
        const parent = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
        const newPath = `${parent}${newName}.md`;
        assertNotAgentLedgerPath(originalPath); assertNotAgentLedgerPath(newPath, "New path");
        const collision = this.app.vault.getAbstractFileByPath(newPath);
        if (collision && collision !== file) {
          throw new BridgeHttpError(
            409,
            "CONFLICT",
            `A note already exists at "${newPath}".`,
          );
        }

        let sourceBeforeRewrite = source;
        let writtenSource = source;
        let previousDisplayName = parsed.plasmid.name;
        let rewriteIdentity = (text: string) => text;
        const prepareRename = async (before: string, next: string) => {
          const mutation = responseMutationContexts.get(res);
          if (mutation) { mutation.parents = [{ path: originalPath, revision: computeVaultRevision(before) }]; mutation.summary = `Renamed ${previousDisplayName} to ${newName}`; }
          await this.prepareAgentWrite(res, [{ path: newPath, revision: computeVaultRevision(next) }], { renamed: { from: originalPath, to: newPath, previousName: previousDisplayName, name: newName } });
        };
        await atomicProcessVaultText(this.app, file, (freshSource) => {
          const expectedRevision = this.expectedRevisionForResponse(res);
          if (expectedRevision) this.assertVaultRevision(freshSource, expectedRevision);
          const freshBlock = extractFirstPlasmidBlock(freshSource);
          if (!freshBlock) throw new PlasmidBlockMissingError(file.path);
          const freshParsed = parsePlasmidBlock(freshBlock);
          if (!freshParsed.ok) {
            throw new PlasmidBlockParseError(
              freshParsed.errors.map((entry) => entry.message).join("; "),
            );
          }
          const oldDisplayName = freshParsed.plasmid.name;
          sourceBeforeRewrite = freshSource;
          previousDisplayName = oldDisplayName;
          const escapedHeading = oldDisplayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const headingPattern = new RegExp(
            `(^|\\r?\\n)([\\t ]*)# ${escapedHeading}([\\t ]*)(?=\\r?\\n|$)`,
          );
          rewriteIdentity = (text) => patchPlasmidNameInSource(text, newName).replace(
            headingPattern,
            (_match, prefix: string, indent: string, trailing: string) => (
              `${prefix}${indent}# ${newName}${trailing}`
            ),
          );
          return writtenSource = rewriteIdentity(freshSource);
        }, { beforeWrite: prepareRename });

        try {
          if (newPath !== file.path) {
            // A path-only rename still needs a plan even if no text changed.
            if (!responseMutationContexts.get(res)?.pending) await prepareRename(sourceBeforeRewrite, writtenSource);
            this.assertVaultRevision(await this.readVaultText(file), computeVaultRevision(writtenSource));
            await this.app.fileManager.renameFile(file, newPath);
          }
          if (writtenSource !== sourceBeforeRewrite || newPath !== originalPath) {
            const mutation = responseMutationContexts.get(res);
            if (mutation) mutation.parents = [{ path: originalPath, revision: computeVaultRevision(sourceBeforeRewrite) }];
            markResponseMutationCommitted(res, newPath, computeVaultRevision(writtenSource));
          }
        } catch (err) {
          // Compare-and-swap rollback is safe because every competing bridge
          // mutation on this TFile waits behind the same lock.
          await atomicProcessVaultText(
            this.app,
            file,
            (current) => current === writtenSource ? sourceBeforeRewrite : current,
          ).catch(() => undefined);
          throw err;
        }

        this.molbioSettingsPlugin()?.featureUndoStack?.rebaseNoteIdentity(newPath, sourceBeforeRewrite, writtenSource, rewriteIdentity);

        const renamedFile = this.app.vault.getAbstractFileByPath(newPath);
        const auditFile = renamedFile instanceof TFile ? renamedFile : file;
        await logBridgeActivity(res,
          this.app,
          auditFile,
          "rename-plasmid",
          `Renamed ${previousDisplayName} to ${newName}`,
          actor,
          {
            operationId: "rename-plasmid",
            actorClient: actor,
            outputNotePath: newPath,
            resultStatus: "succeeded",
          },
        );
        const freshUpdated = await loadFreshVaultPlasmidByPath(this.app, newPath);
        const updated = freshUpdated
          ? annotateFreshPlasmidAgainstCache(this.app, freshUpdated)
          : null;
        sendJson(res, 200, {
          target: {
            id: updated?.id ?? parsed.plasmid.id,
            path: newPath,
            name: newName,
          },
          previous: {
            path: originalPath,
            name: previousDisplayName,
          },
          provenance: { by: actor, action: "rename-plasmid" },
        });
      });
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      if (err instanceof PlasmidBlockMissingError) {
        sendError(res, 404, err.message, "NO_PLASMID_BLOCK");
        return;
      }
      if (err instanceof PlasmidBlockParseError) {
        sendError(res, 422, err.message, "PARSE_ERROR");
        return;
      }
      throw err;
    }
  }

  /** DELETE /plasmids/:name — move a plasmid note to Obsidian trash. */
  private async handleDeletePlasmid(
    _req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }
    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const actor = bridgeActorForResponse(res);
    try {
      assertNotAgentLedgerPath(file.path);
      if ((this.app.vault as unknown as { getConfig?: (key: string) => unknown }).getConfig?.("trashOption") === "none") {
        throw new OperationRefusalError(409, "PERMANENT_DELETE_REFUSED",
          `This vault deletes files permanently, so "${file.path}" was not deleted. In Obsidian, open Settings, then Files and links, and set Deleted files to "Move to system trash" or "Move to Obsidian trash". Then retry.`);
      }
      await this.withFileMutationLock(file, async () => {
        const originalPath = file.path;
        const expectedRevision = this.expectedRevisionForResponse(res);
        let source = await this.app.vault.cachedRead(file);
        if (expectedRevision) {
          // A delete has no natural vault.process write callback. Run a final
          // compare-and-swap check through the vault transaction immediately
          // before trashing so the precondition is evaluated inside the same
          // per-file critical section as every other bridge mutation.
          await this.app.vault.process(file, (freshSource) => {
            this.assertVaultRevision(freshSource, expectedRevision);
            source = freshSource;
            return freshSource;
          });
        }
        const block = extractFirstPlasmidBlock(source);
        if (!block) {
          sendNoPlasmidBlock(res, file.path);
          return;
        }
        const parsed = parsePlasmidBlock(block);
        if (!parsed.ok) {
          sendError(
            res,
            422,
            `Plasmid block parse error: ${parsed.errors.map((entry) => entry.message).join("; ")}`,
            "PARSE_ERROR",
          );
          return;
        }
        const displayName = parsed.plasmid.name;
        const trashOption = (this.app.vault as unknown as { getConfig?: (key: string) => unknown }).getConfig?.("trashOption");
        const destination = trashOption === "system" ? "system trash" : trashOption === "none" ? "permanent deletion" : trashOption === "local" ? "vault trash (.trash)" : "configured trash";
        const mutation = responseMutationContexts.get(res);
        if (mutation) { mutation.parents = [{ path: originalPath, revision: computeVaultRevision(source) }]; mutation.summary = `Moved ${displayName} to ${destination}`; }
        // Keep the compare-and-swap check immediately adjacent to trashFile.
        // Logging before the destructive operation would introduce an await
        // window in which a foreign editor could change the note after the
        // precondition was verified.
        await this.prepareAgentWrite(res, [{ path: originalPath }, ...(trashOption === "local" ? [{ path: `.trash/${file.name}` }] : [])], { removedNote: { path: originalPath, destination, revision: computeVaultRevision(source) } });
        // Recheck after journaling; team refusals bypass trash error handling.
        this.assertVaultRevision(await this.readVaultText(file), computeVaultRevision(source));
        if (isTeamInventoryProtectedWrite(this.app.vault, file.path, source)) assertTeamInventoryWriteAllowed(this.app.vault);
        try {
          await this.app.fileManager.trashFile(file);
        }
        catch {
          sendError(res, 500, `Could not move "${originalPath}" to ${destination}; nothing was deleted. Check trash permissions and disk space, then retry.`, "TRASH_MOVE_FAILED");
          return;
        }
        markResponseMutationCommitted(res, originalPath);
        sendJson(res, 200, {
          deleted: true,
          recoverable: trashOption !== "none",
          destination,
          activityRecorded: true,
          target: { path: originalPath, name: displayName },
          provenance: { by: actor, action: "delete-plasmid" },
        });
      });
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }
  }

  /** POST /import/fasta — import a FASTA file as a plasmid note. */
  private async handleImportFasta(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawContent = b["content"];
    if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
      sendError(res, 400, 'Field "content" is required and must be a non-empty FASTA string.', "INVALID_FIELD");
      return;
    }

    const rawTopology = b["topology"];
    if (rawTopology !== undefined && rawTopology !== "linear" && rawTopology !== "circular") {
      sendError(res, 400, 'Field "topology" must be "linear" or "circular".', "INVALID_FIELD");
      return;
    }
    const parsed = parseFasta(rawContent);
    if (!parsed.ok || parsed.records.length === 0) {
      const msg = parsed.errors.length > 0 ? parsed.errors.join("; ") : "No valid FASTA records found.";
      sendError(res, 422, msg, "PARSE_ERROR");
      return;
    }

    let recordIndex = 0;
    if (b["recordIndex"] !== undefined) {
      const parsedIndex = typeof b["recordIndex"] === "number"
        ? b["recordIndex"]
        : typeof b["recordIndex"] === "string" && b["recordIndex"].trim() !== ""
          ? Number(b["recordIndex"])
          : NaN;
      if (!Number.isInteger(parsedIndex) || parsedIndex < 0 || parsedIndex >= parsed.records.length) {
        sendError(res, 400, `"recordIndex" must be an integer from 0 to ${parsed.records.length - 1}.`, "INVALID_RECORD_INDEX");
        return;
      }
      recordIndex = parsedIndex;
    } else if (parsed.records.length > 1) {
      sendError(
        res,
        400,
        `FASTA input contains ${parsed.records.length} records. Provide "recordIndex" to choose which record to import.`,
        "MULTI_RECORD_FASTA",
      );
      return;
    }

    const record = parsed.records[recordIndex];
    // Same precedence as the import modal: explicit request, explicit header
    // extension, then the conservative linear default.
    const topology = resolveFastaImportTopology(record, rawTopology);
    let imported: Plasmid;
    try {
      imported = fastaRecordToPlasmid(record, topology);
    } catch (err) {
      if (err instanceof RangeError) {
        sendError(res, 422, err.message, "INVALID_SEQUENCE");
        return;
      }
      throw err;
    }
    const canonicalized = canonicalizeWorkbenchPlasmidSequence(
      imported,
      `FASTA record "${record.name}"`,
    );
    if (canonicalized.errors.length > 0) {
      sendError(res, 422, canonicalized.errors.join(" "), "INVALID_SEQUENCE");
      return;
    }

    const rawFilename = typeof b["filename"] === "string" ? b["filename"].trim() : "";
    const safeName = sanitizeName(rawFilename || canonicalized.plasmid.name);
    if (!safeName) {
      sendError(res, 400, "Invalid filename: contains path-traversal characters.", "INVALID_NAME");
      return;
    }
    const sourceLabel = typeof b["source"] === "string" && b["source"].trim()
      ? b["source"].trim()
      : rawFilename || "FASTA import";
    const basePlasmid = {
      ...canonicalized.plasmid,
    };
    const created = await this.withGeneratedOutputPath(
      safeName,
      { fallback: "fasta-import" },
      async (naming) => {
        const plasmid = { ...basePlasmid, name: outputIdentityName(naming) };
        const noteBody = buildWorkbenchPlasmidNote(plasmid, {
          source: sourceLabel,
          mode: "imported",
          sequenceWarnings: canonicalized.warnings,
          extraFrontmatter: plasmidAliasFrontmatter(this.app, naming.filePath, plasmid.name),
        });

        await this.prepareAgentTextWrite(res, naming.filePath, undefined, noteBody);
        const createdFile = await this.app.vault.create(naming.filePath, noteBody);
        markResponseMutationCommitted(res, naming.filePath, computeVaultRevision(noteBody));

        if (createdFile instanceof TFile) {
          await logBridgeActivity(res,
            this.app,
            createdFile,
            "import-fasta",
            `${naming.displayName} — ${plasmid.length.toLocaleString()} bp, ${topology}`,
            bridgeActorForResponse(res),
            {
              operationId: "import-fasta",
              outputNotePath: naming.filePath,
              displayName: naming.displayName,
              fullOutputName: naming.provenanceName,
              outputFileStem: naming.fileStem,
              resultStatus: "succeeded",
            },
          );
          await syncPlasmidMetadata(this.app, createdFile, plasmid);
        }
        return { naming, plasmid };
      },
    );
    const { naming, plasmid } = created;

    sendJson(res, 201, {
      path: naming.filePath,
      name: outputIdentityName(naming),
      fullOutputName: naming.provenanceName,
      length: plasmid.length,
      topology,
      recordCount: parsed.records.length,
      recordIndex,
      warnings: canonicalized.warnings,
    });
  }

  /** POST /import/genbank — import a GenBank flat-file as a plasmid note. */
  private async handleImportGenBank(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawContent = b["content"];
    if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
      sendError(res, 400, 'Field "content" is required and must be a non-empty GenBank string.', "INVALID_FIELD");
      return;
    }

    const parsed = parseGenBank(rawContent);
    if (!parsed.ok || !parsed.plasmid) {
      const msg = parsed.errors.length > 0 ? parsed.errors.join("; ") : "No valid GenBank plasmid found.";
      sendError(res, 422, msg, "PARSE_ERROR");
      return;
    }

    const canonicalized = canonicalizeWorkbenchPlasmidSequence(parsed.plasmid, "GenBank sequence");
    if (canonicalized.errors.length > 0) {
      sendError(res, 422, canonicalized.errors.join(" "), "INVALID_SEQUENCE");
      return;
    }

    const rawFilename = typeof b["filename"] === "string" ? b["filename"].trim() : "";
    const safeName = sanitizeName(rawFilename || parsed.plasmid.name);
    if (!safeName) {
      sendError(res, 400, "Invalid filename: contains path-traversal characters.", "INVALID_NAME");
      return;
    }
    const sourceLabel = typeof b["source"] === "string" && b["source"].trim()
      ? b["source"].trim()
      : rawFilename || "GenBank import";
    const basePlasmid = {
      ...canonicalized.plasmid,
    };
    const created = await withImportedPlasmidWrite(this.app, basePlasmid, () => this.withGeneratedOutputPath(
      safeName,
      { fallback: "genbank-import" },
      async (naming) => {
        const imported = await prepareImportedPlasmidIdentity(this.app, basePlasmid, naming.filePath);
        const plasmid = { ...imported.plasmid, name: outputIdentityName(naming) };
        const noteBody = buildWorkbenchPlasmidNote(plasmid, {
          source: sourceLabel,
          mode: "imported",
          sequenceWarnings: canonicalized.warnings,
          importWarnings: parsed.warnings,
          archive: parsed.archive,
          extraFrontmatter: { ...plasmidAliasFrontmatter(this.app, naming.filePath, plasmid.name), ...imported.extraFrontmatter },
        });

        await this.prepareAgentTextWrite(res, naming.filePath, undefined, noteBody);
        const createdFile = await this.app.vault.create(naming.filePath, noteBody);
        markResponseMutationCommitted(res, naming.filePath, computeVaultRevision(noteBody));

        if (createdFile instanceof TFile) {
          const seqText = plasmid.sequence
            ? ` with ${plasmid.sequence.length.toLocaleString()} bp sequence`
            : " (no sequence)";
          await logBridgeActivity(res,
            this.app,
            createdFile,
            "import-genbank",
            `${plasmid.name} — ${plasmid.length.toLocaleString()} bp, ${plasmid.features.length} feature${plasmid.features.length === 1 ? "" : "s"}${seqText}`,
            bridgeActorForResponse(res),
            {
              operationId: "import-genbank",
              outputNotePath: naming.filePath,
              displayName: naming.displayName,
              fullOutputName: naming.provenanceName,
              outputFileStem: naming.fileStem,
              resultStatus: "succeeded",
            },
          );
          await syncPlasmidMetadata(this.app, createdFile, plasmid);
        }
        return { naming, plasmid };
      },
    ));
    const { naming, plasmid } = created;

    sendJson(res, 201, {
      path: naming.filePath,
      name: outputIdentityName(naming),
      fullOutputName: naming.provenanceName,
      originalName: parsed.plasmid.name,
      length: plasmid.length,
      topology: plasmid.topology,
      featureCount: plasmidFeatureCount(plasmid),
      ...multipartCounts(plasmid),
      ...(plasmid.multipart ? { multipart: { status: plasmid.multipart.status, features: plasmid.multipart.features.map(({ id, name, key, strand, parts, partStrands }) => ({ id, name, key, strand, parts, ...(partStrands ? { partStrands } : {}) })) } } : {}),
      hasSequence: plasmid.sequence != null,
      warnings: [...parsed.warnings, ...canonicalized.warnings],
    });
  }

  /** POST /plasmids/:name/features — append a feature. */
  private async handleAddFeature(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan so the response
    // path doesn't need a second `loadVaultPlasmids` call to fetch the id.
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;
    if (isMultipartMutationPayload(b)) { sendError(res, 422, MULTIPART_TRANSFORM_REFUSAL, "READ_ONLY_MULTIPART"); return; }


    // Validate feature fields
    const featureNameRaw = b["name"];
    if (typeof featureNameRaw !== "string" || featureNameRaw.trim().length === 0) {
      sendError(res, 400, 'Feature "name" is required.', "INVALID_FIELD");
      return;
    }
    const featureName = featureNameRaw.trim();

    // Need plasmid length for bounds check — read + parse the current content.
    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    const start = Number(b["start"]);
    const end = Number(b["end"]);
    if (!Number.isInteger(start) || start < 1 || start > plasmid.length) {
      sendError(res, 400, `"start" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (!Number.isInteger(end) || end < 1 || end > plasmid.length) {
      sendError(res, 400, `"end" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (plasmid.topology === "linear" && end < start) {
      sendError(res, 400, "On linear plasmids, end must be \u2265 start.", "INVALID_FIELD");
      return;
    }

    let strandRaw = b["strand"];
    // Accept numeric strand values (1, -1, 0) and normalize to string form.
    if (strandRaw === 1) strandRaw = "+";
    else if (strandRaw === -1) strandRaw = "-";
    else if (strandRaw === 0) strandRaw = "0";
    if (strandRaw !== "+" && strandRaw !== "-" && strandRaw !== "0") {
      sendError(res, 400, '"strand" must be "+", "-", "0", 1, -1, or 0.', "INVALID_FIELD");
      return;
    }
    const strand = strandRaw;

    const type = typeof b["type"] === "string" && (b["type"]).trim().length > 0
      ? (b["type"]).trim()
      : "misc_feature";

    const color = typeof b["color"] === "string" ? (b["color"]).trim() || undefined : undefined;
    const shape = normalizeFeatureShape(b["shape"]);
    const featureSource = normalizeFeatureSource(b["source"]) ?? "http-bridge";

    const strandNum: 1 | -1 | 0 = strand === "+" ? 1 : strand === "-" ? -1 : 0;
    const newFeatureId = createMolBioId("mbf");
    const newLine = serializeFeatureLine({
      id: newFeatureId,
      name: featureName,
      start,
      end,
      strand: strandNum,
      type,
      color,
      shape,
      source: featureSource,
    });

    let updatedContent: string;
    try {
      updatedContent = await this.processFileMutation(file, (source) => {
        const liveBlock = extractFirstPlasmidBlock(source);
        if (!liveBlock) throw new PlasmidBlockMissingError(file.path);
        const liveParse = parsePlasmidBlock(liveBlock);
        if (!liveParse.ok) {
          throw new PlasmidBlockParseError(liveParse.errors.map((e) => e.message).join("; "));
        }
        const livePlasmid = liveParse.plasmid;
        if (start > livePlasmid.length || end > livePlasmid.length) {
          throw new PlasmidSourceDriftError(
            `start/end (${start}..${end}) out of bounds for re-parsed plasmid length ${livePlasmid.length}`,
          );
        }
        if (livePlasmid.topology === "linear" && end < start) {
          throw new PlasmidSourceDriftError("On linear plasmids, end must be \u2265 start.");
        }
        return insertFeatureLine(source, newLine);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }

    // Re-parse the text the atomic writer committed to find the true
    // yamlIndex. cachedRead can still hold the pre-write text until Obsidian's
    // file watcher sees the renamed file, which reported a false INSERT_DRIFT.
    const updatedBlock = extractFirstPlasmidBlock(updatedContent);
    if (!updatedBlock) {
      sendError(res, 500, "Insert succeeded but plasmid block disappeared on re-read.", "INSERT_DRIFT");
      return;
    }
    const updatedParse = parsePlasmidBlock(updatedBlock);
    if (!updatedParse.ok) {
      sendError(res, 500, "Insert succeeded but re-parse failed.", "INSERT_DRIFT");
      return;
    }

    const yamlIndex = updatedParse.plasmid.features.findIndex((f) => f.id === newFeatureId);
    if (yamlIndex === -1) {
      sendError(res, 500, "Insert succeeded but feature not found in re-parsed file", "INSERT_DRIFT");
      return;
    }


    // Log the activity with http-bridge provenance.
    const strandGlyph = strand === "-" ? "−" : strand === "+" ? "+" : "·";
    await logBridgeActivity(res,
      this.app,
      file,
      "add-feature",
      `${featureName} at ${start}..${end} (${strandGlyph}, ${type})`,
      bridgeActorForResponse(res),
    );

    // Reuse the entry resolved at the top of this handler — the
    // id is stable across vault mutations so no re-scan is needed.

    const revision = computeVaultRevision(await this.readVaultText(file));
    setRevisionHeaders(res, revision);
    sendJson(res, 201, {
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: plasmid.name,
      },
      revision,
      yamlIndex,
      featureId: newFeatureId,
      touchedFeatureIds: [newFeatureId],
      provenance: {
        by: bridgeActorForResponse(res),
        action: "add-feature",
      },
    });
  }

  /** PUT /plasmids/:name/features/:yamlIndex — patch a feature (mode:"replace" replaces all editable fields). */
  private async handleEditFeature(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
    url: URL,
    previewOnly = false,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan (reused below).
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);

    if (yamlIndex >= plasmid.features.length) {
      sendError(res, 404, `Feature index ${yamlIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const input = body as Record<string, unknown>;
    if (isMultipartMutationPayload(input)) { sendError(res, 422, MULTIPART_TRANSFORM_REFUSAL, "READ_ONLY_MULTIPART"); return; }
    const unknown = Object.keys(input).find((key) => !["id", "mode", "name", "start", "end", "strand", "type", "color", "shape", "source", "notes", "uniprot", "codingSourceLength", "previewReceipt"].includes(key));
    if (unknown) { sendError(res, 400, `Unknown feature edit field "${unknown}".`, "INVALID_FIELD"); return; }
    for (const key of ["type", "color", "shape", "source", "notes", "uniprot"]) {
      if (input[key] !== undefined && typeof input[key] !== "string") {
        sendError(res, 400, `"${key}" must be a string.`, "INVALID_FIELD"); return;
      }
    }
    if (input.shape && !normalizeFeatureShape(input.shape) || input.source && !normalizeFeatureSource(input.source)) {
      sendError(res, 400, "Unknown feature shape or source.", "INVALID_FIELD"); return;
    }
    if (input.mode !== undefined && input.mode !== "patch" && input.mode !== "replace") {
      sendError(res, 400, '"mode" must be "patch" or "replace".', "INVALID_FIELD"); return;
    }
    const { previewReceipt: suppliedReceipt, ...changes } = input;
    const expectedRevision = this.expectedRevisionForResponse(res);
    if (!previewOnly && !expectedRevision && suppliedReceipt === undefined) {
      sendError(res, 428, "Feature edits require If-Match from GET /plasmids/:name (molbio_read_plasmid), or the receipt from a feature preview.", "REVISION_REQUIRED"); return;
    }
    const binding = (source: string) => ({ targetPath: file.path, featureId: url.searchParams.get("featureId"), rawIndex,
      changes, sourceRevision: computeVaultRevision(source) });
    let reviewedId: string | undefined;
    try {
      if (expectedRevision) this.assertVaultRevision(content, expectedRevision);
      if (!previewOnly && suppliedReceipt !== undefined) {
        const receipt = writePreviewReceiptRegistryFor(this.app.vault).check(suppliedReceipt, "feature-edit", binding(content), "Feature edit");
        reviewedId = receipt.details?.featureId as string | undefined;
      }
    } catch (err) {
      if (err instanceof WritePreviewReceiptError) { sendError(res, err.status, err.message, err.code); return; }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }
    const replace = input.mode === "replace";
    const previous = plasmid.features[yamlIndex];
    if (input.id !== undefined && input.id !== previous.id) {
      sendError(res, 400, "A feature edit cannot change its stable ID; use featureId to select the feature.", "INVALID_FIELD"); return;
    }
    if (input.codingSourceLength !== undefined && input.codingSourceLength !== previous.codingSourceLength) {
      sendError(res, 400, "A feature edit cannot change its PCR template length.", "INVALID_FIELD"); return;
    }
    const b: Record<string, unknown> = replace ? input : { ...previous, ...input };
    if (replace && ["name", "start", "end", "strand", "type"].some((key) => input[key] === undefined)) {
      sendError(res, 400, 'Replacement requires name, start, end, strand and type.', "INVALID_FIELD"); return;
    }
    if (replace && !(typeof input.type === "string" && input.type.trim())) {
      sendError(res, 400, 'Replacement requires a non-empty "type".', "INVALID_FIELD"); return;
    }


    const featureNameRaw = b["name"];
    if (typeof featureNameRaw !== "string" || featureNameRaw.trim().length === 0) {
      sendError(res, 400, 'Feature "name" is required.', "INVALID_FIELD");
      return;
    }
    const featureName = featureNameRaw.trim();

    const start = Number(b["start"]);
    const end = Number(b["end"]);
    if (!Number.isInteger(start) || start < 1 || start > plasmid.length) {
      sendError(res, 400, `"start" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (!Number.isInteger(end) || end < 1 || end > plasmid.length) {
      sendError(res, 400, `"end" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (plasmid.topology === "linear" && end < start) {
      sendError(res, 400, "On linear plasmids, end must be \u2265 start.", "INVALID_FIELD");
      return;
    }

    let strandRaw = b["strand"];
    // Accept numeric strand values (1, -1, 0) and normalize to string form.
    if (strandRaw === 1) strandRaw = "+";
    else if (strandRaw === -1) strandRaw = "-";
    else if (strandRaw === 0) strandRaw = "0";
    if (strandRaw !== "+" && strandRaw !== "-" && strandRaw !== "0") {
      sendError(res, 400, '"strand" must be "+", "-", "0", 1, -1, or 0.', "INVALID_FIELD");
      return;
    }
    const strand = strandRaw;

    // Fields the request does not name keep their current values; an empty
    // color string removes the override.
    const bodyType = typeof b["type"] === "string" && (b["type"]).trim().length > 0
      ? (b["type"]).trim()
      : undefined;
    const colorNamed = b["color"] !== undefined;
    const bodyColor = typeof b["color"] === "string" ? (b["color"]).trim() || undefined : undefined;
    const bodyShape = normalizeFeatureShape(b["shape"]);
    const bodySource = normalizeFeatureSource(b["source"]);

    const strandNum: 1 | -1 | 0 = strand === "+" ? 1 : strand === "-" ? -1 : 0;
    let type = bodyType ?? plasmid.features[yamlIndex]?.type ?? "misc_feature";

    // Capture the previous feature for the activity log diff summary.
    const expectedFeatureId = previous?.id ?? null;
    const newFeatureId = expectedFeatureId ?? reviewedId ?? createMolBioId("mbf");
    let outYamlIndex = yamlIndex;
    let outFeatureId: string | undefined = newFeatureId;
    let outPlasmidName = plasmid.name;
    let changed = false;

    // The outer parse resolved `yamlIndex` from a stale
    // cachedRead. A concurrent UI write (insert/remove/reorder feature, rotate
    // origin, find-replace) can land before vault.process runs, leaving
    // yamlIndex pointing at the wrong row. Re-resolve INSIDE the callback by
    // matching the feature's stable molbio_id (mbf_…). If the id disappeared,
    // throw FeatureMovedError → HTTP 409 outside.
    try {
      const edit = (source: string): string => {
        const { reparsed, yamlIndex: freshIdx } = this.resolveFeatureInCallback(
          source,
          file.path,
          expectedFeatureId,
          yamlIndex,
          previous,
        );
        // Re-validate bounds against the re-parsed plasmid length — a
        // concurrent rotate-origin or sequence edit may have changed it.
        if (start > reparsed.length || end > reparsed.length) {
          throw new PlasmidSourceDriftError(
            `start/end (${start}..${end}) out of bounds for re-parsed plasmid length ${reparsed.length}`,
          );
        }
        const fresh = reparsed.features[freshIdx];
        outYamlIndex = freshIdx;
        outFeatureId = newFeatureId;
        outPlasmidName = reparsed.name;
        type = bodyType ?? fresh?.type ?? "misc_feature";
        const nextFeature = {
          // Renaming a saved PCR feature must preserve its template boundary.
          codingSourceLength: fresh.codingSourceLength === undefined ? undefined
            : Math.max(0, fresh.codingSourceLength + (strandNum === -1 ? end - fresh.end : fresh.start - start)),
          id: newFeatureId,
          name: featureName,
          start,
          end,
          strand: strandNum,
          type,
          color: colorNamed ? bodyColor : replace ? undefined : fresh?.color,
          // Preserve the FRESH feature's shape/uniprot/notes (not the stale
          // ones from outer parse) so concurrent field updates aren't clobbered.
          shape: Object.hasOwn(input, "shape") ? bodyShape : replace ? undefined : fresh?.shape,
          uniprot: typeof b.uniprot === "string" ? b.uniprot.trim() || undefined : undefined,
          source: Object.hasOwn(input, "source") ? bodySource : replace ? undefined : fresh?.source,
          notes: typeof b.notes === "string" ? b.notes.trim() || undefined : undefined,
        };
        // Identical editable values must not rewrite formatting, assign an ID,
        // append Activity, or consume an Undo step.
        if (Object.entries(nextFeature).every(([key, value]) => key === "id" || value === fresh[key as keyof Feature])) {
          outFeatureId = fresh.id;
          return source;
        }
        changed = true;
        return replaceFeatureLine(source, freshIdx, serializeFeatureLine(nextFeature));
      };
      if (previewOnly) {
        const next = edit(content);
        const parsed = parsePlasmidBlock(extractFirstPlasmidBlock(next)!);
        if (!parsed.ok) throw new PlasmidBlockParseError(parsed.errors.map((e) => e.message).join("; "));
        const revision = computeVaultRevision(content);
        const previewReceipt = writePreviewReceiptRegistryFor(this.app.vault).issue("feature-edit", binding(content), { featureId: outFeatureId });
        const describe = (feature: Feature) => ({ ...feature,
          length: feature.start <= feature.end ? feature.end - feature.start + 1 : plasmid.length - feature.start + 1 + feature.end,
          wrapsOrigin: feature.start > feature.end });
        const after = describe(parsed.plasmid.features[yamlIndex]);
        setRevisionHeaders(res, revision);
        sendJson(res, 200, { target: { path: file.path, name: plasmid.name }, yamlIndex, featureId: outFeatureId,
          before: describe(previous), after, summary: `${after.name}: ${after.start}..${after.end}, ${after.length.toLocaleString("en-US")} bp${after.wrapsOrigin ? ", wraps across the origin" : ""}`,
          revision, previewReceipt });
        return;
      }
      await this.processFileMutation(file, (source) => {
        if (suppliedReceipt !== undefined) writePreviewReceiptRegistryFor(this.app.vault).consume(suppliedReceipt, "feature-edit", binding(source), "Feature edit");
        return edit(source);
      }, expectedRevision, res);
    } catch (err) {
      if (err instanceof WritePreviewReceiptError) { sendError(res, err.status, err.message, err.code); return; }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }


    // Build a concise diff summary for the activity log.
    const strandGlyph = strand === "-" ? "−" : strand === "+" ? "+" : "·";
    const prevStrandGlyph =
      previous.strand === -1 ? "−" : previous.strand === 1 ? "+" : "·";
    const diffs: string[] = [];
    if (previous.name !== featureName) diffs.push(`"${previous.name}" → "${featureName}"`);
    if (previous.start !== start || previous.end !== end) {
      diffs.push(`${previous.start}..${previous.end} → ${start}..${end}`);
    }
    if (prevStrandGlyph !== strandGlyph) {
      diffs.push(`strand ${prevStrandGlyph} → ${strandGlyph}`);
    }
    if (previous.type !== type) {
      diffs.push(`type ${previous.type} → ${type}`);
    }
    const detail = diffs.length > 0 ? diffs.join(", ") : `${featureName} at ${start}..${end}`;
    if (changed) await logBridgeActivity(res, this.app, file, "edit-feature", detail, bridgeActorForResponse(res));

    // Reuse targetEntry resolved at the top of the handler.

    sendJson(res, 200, {
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: outPlasmidName,
      },
      yamlIndex: outYamlIndex,
      featureId: outFeatureId,
      changed,
      touchedFeatureIds: changed && outFeatureId ? [outFeatureId] : [],
      provenance: {
        by: bridgeActorForResponse(res),
        action: "edit-feature",
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Feature action handlers (nudge, reverse-strand, duplicate)
  // ──────────────────────────────────────────────────────────────────────────

  /** POST /plasmids/:name/features/:idx/nudge — shift start or end by delta. */
  private async handleNudgeFeature(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan (reused at end).
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const which = b["which"];
    if (which !== "start" && which !== "end") {
      sendError(res, 400, '"which" must be "start" or "end".', "INVALID_FIELD");
      return;
    }

    const delta = Number(b["delta"]);
    if (!Number.isInteger(delta)) {
      sendError(res, 400, '"delta" must be an integer.', "INVALID_FIELD");
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);

    if (yamlIndex >= plasmid.features.length) {
      sendError(res, 404, `Feature index ${yamlIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
      return;
    }

    const feature = plasmid.features[yamlIndex];
    const expectedFeatureId = feature.id ?? null;

    // Re-resolve and recompute the nudge INSIDE the callback.
    // The outer parse's feature.start/end can be stale (e.g. a sibling endpoint
    // already nudged the same feature, or a sequence edit shifted positions).
    // Recomputing from the fresh feature ensures we apply `delta` to the
    // live coordinates, not the snapshot ones.
    let outYamlIndex = yamlIndex;
    let outFeatureId: string | undefined = feature.id;
    let outStart = feature.start;
    let outEnd = feature.end;
    let priorStart = feature.start;
    let priorEnd = feature.end;
    let outOfBounds = false;
    let outOfBoundsMsg = "";
    try {
      await this.processFileMutation(file, (src) => {
        const { reparsed, yamlIndex: freshIdx } = this.resolveFeatureInCallback(
          src,
          file.path,
          expectedFeatureId,
          yamlIndex,
          feature,
        );
        const fresh = reparsed.features[freshIdx];
        priorStart = fresh.start;
        priorEnd = fresh.end;
        const pLen = reparsed.length;
        const isCirc = reparsed.topology === "circular";

        let newStart = fresh.start;
        let newEnd = fresh.end;
        if (which === "start") newStart = fresh.start + delta;
        else newEnd = fresh.end + delta;

        if (isCirc) {
          newStart = ((newStart - 1) % pLen + pLen) % pLen + 1;
          newEnd = ((newEnd - 1) % pLen + pLen) % pLen + 1;
        } else if (newStart < 1 || newStart > pLen || newEnd < 1 || newEnd > pLen) {
          outOfBounds = true;
          outOfBoundsMsg = "Nudge out of bounds (linear plasmid).";
          // Return src unchanged — we'll surface the 400 outside the callback.
          return src;
        } else if (newStart > newEnd) {
          outOfBounds = true;
          outOfBoundsMsg = "On linear plasmids, end must be ≥ start.";
          return src;
        }

        const newLine = serializeFeatureLine({
          id: fresh.id,
          name: fresh.name,
          start: newStart,
          end: newEnd,
          strand: fresh.strand,
          type: fresh.type,
          color: fresh.color,
          shape: fresh.shape,
          uniprot: fresh.uniprot,
          source: fresh.source,
          notes: fresh.notes,
        });
        outYamlIndex = freshIdx;
        outFeatureId = fresh.id;
        outStart = newStart;
        outEnd = newEnd;
        return replaceFeatureLine(src, freshIdx, newLine);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }
    if (outOfBounds) {
      sendError(res, 400, outOfBoundsMsg, "OUT_OF_BOUNDS");
      return;
    }


    // Reuse targetEntry resolved at the top of this handler.

    await logBridgeActivity(res,
      this.app,
      file,
      "edit-feature",
      `Nudged ${feature.name} ${which} by ${delta > 0 ? "+" : ""}${delta} bp`,
      bridgeActorForResponse(res),
      {
        operationId: "nudge-feature",
        actorClient: bridgeActorForResponse(res),
        targetFeatureId: outFeatureId,
        previousCoordinates: `${priorStart}..${priorEnd}`,
        newCoordinates: `${outStart}..${outEnd}`,
        outputNotePath: file.path,
        resultStatus: "succeeded",
      },
    );
    sendJson(res, 200, {
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: plasmid.name,
      },
      yamlIndex: outYamlIndex,
      featureId: outFeatureId,
      touchedFeatureIds: outFeatureId ? [outFeatureId] : [],
      start: outStart,
      end: outEnd,
      provenance: {
        by: bridgeActorForResponse(res),
        action: "edit-feature",
      },
    });
  }

  /** POST /plasmids/:name/features/:idx/reverse-strand — flip feature strand. */
  private async handleReverseFeatureStrand(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan (reused at end).
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    let bodyText: string;
    try { bodyText = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    if (!parseOptionalObjectBody(bodyText, res)) return;

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);

    if (yamlIndex >= plasmid.features.length) {
      sendError(res, 404, `Feature index ${yamlIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
      return;
    }

    const feature = plasmid.features[yamlIndex];
    const expectedFeatureId = feature.id ?? null;

    // Re-resolve and recompute strand flip INSIDE callback.
    // Strand is a property of the FRESH feature — if a sibling endpoint
    // already flipped it, applying the flip to the stale `feature.strand`
    // would double-flip back to where we started.
    let outYamlIndex = yamlIndex;
    let outFeatureId: string | undefined = feature.id;
    let outNewStrand: 1 | -1 | 0 = 0;
    let outPriorStrand: 1 | -1 | 0 = feature.strand;
    try {
      await this.processFileMutation(file, (src) => {
        const { reparsed, yamlIndex: freshIdx } = this.resolveFeatureInCallback(
          src,
          file.path,
          expectedFeatureId,
          yamlIndex,
          feature,
        );
        const fresh = reparsed.features[freshIdx];
        outPriorStrand = fresh.strand;
        const newStrand: 1 | -1 | 0 = fresh.strand === 1 ? -1 : fresh.strand === -1 ? 1 : 0;
        const newLine = serializeFeatureLine({
          id: fresh.id,
          name: fresh.name,
          start: fresh.start,
          end: fresh.end,
          strand: newStrand,
          type: fresh.type,
          color: fresh.color,
          shape: fresh.shape,
          uniprot: fresh.uniprot,
          source: fresh.source,
          notes: fresh.notes,
        });
        outYamlIndex = freshIdx;
        outFeatureId = fresh.id;
        outNewStrand = newStrand;
        return replaceFeatureLine(src, freshIdx, newLine);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }


    // Reuse targetEntry resolved at the top of this handler.

    await logBridgeActivity(res,
      this.app,
      file,
      "edit-feature",
      `Reversed ${feature.name} strand ${outPriorStrand} → ${outNewStrand}`,
      bridgeActorForResponse(res),
      {
        operationId: "reverse-feature-strand",
        actorClient: bridgeActorForResponse(res),
        targetFeatureId: outFeatureId,
        outputNotePath: file.path,
        resultStatus: "succeeded",
      },
    );
    sendJson(res, 200, {
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: plasmid.name,
      },
      yamlIndex: outYamlIndex,
      featureId: outFeatureId,
      touchedFeatureIds: outFeatureId ? [outFeatureId] : [],
      strand: outNewStrand,
      provenance: {
        by: bridgeActorForResponse(res),
        action: "edit-feature",
      },
    });
  }

  /** POST /plasmids/:name/features/:idx/duplicate — copy a feature with optional name suffix. */
  private async handleDuplicateFeature(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan (reused at end).
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    let bodyText: string;
    try { bodyText = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    const options = parseOptionalObjectBody(bodyText, res);
    if (!options) return;
    if (options.nameSuffix !== undefined && typeof options.nameSuffix !== "string") {
      sendError(res, 400, '"nameSuffix" must be a string.', "INVALID_FIELD");
      return;
    }
    const nameSuffix = options.nameSuffix ?? " copy";

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);

    if (yamlIndex >= plasmid.features.length) {
      sendError(res, 404, `Feature index ${yamlIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
      return;
    }

    const feature = plasmid.features[yamlIndex];
    const expectedFeatureId = feature.id ?? null;
    const duplicatedFeatureId = createMolBioId("mbf");
    let duplicatedYamlIndex = plasmid.features.length;

    // Re-resolve the source feature INSIDE the callback. If a
    // concurrent write moved or deleted the source, throwing FeatureMovedError
    // (→ 409) is correct — the agent's "duplicate THIS feature" request can no
    // longer be satisfied unambiguously and the agent should retry against the
    // fresh feature list.
    let newName = feature.name + nameSuffix;
    try {
      await this.processFileMutation(file, (src) => {
        const { reparsed, yamlIndex: freshIdx } = this.resolveFeatureInCallback(
          src,
          file.path,
          expectedFeatureId,
          yamlIndex,
          feature,
        );
        const fresh = reparsed.features[freshIdx];
        duplicatedYamlIndex = reparsed.features.length;
        newName = fresh.name + nameSuffix;
        const newLine = serializeFeatureLine({
          id: duplicatedFeatureId,
          name: newName,
          start: fresh.start,
          end: fresh.end,
          strand: fresh.strand,
          type: fresh.type,
          color: fresh.color,
          shape: fresh.shape,
          uniprot: fresh.uniprot,
          source: fresh.source,
          notes: fresh.notes,
        });
        return insertFeatureLine(src, newLine);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }


    // Reuse targetEntry resolved at the top of this handler.

    await logBridgeActivity(res,
      this.app,
      file,
      "add-feature",
      `Duplicated ${feature.name} as ${newName}`,
      bridgeActorForResponse(res),
      {
        operationId: "duplicate-feature",
        actorClient: bridgeActorForResponse(res),
        targetFeatureId: duplicatedFeatureId,
        outputNotePath: file.path,
        resultStatus: "succeeded",
      },
    );
    sendJson(res, 201, {
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: plasmid.name,
      },
      featureId: duplicatedFeatureId,
      yamlIndex: duplicatedYamlIndex,
      touchedFeatureIds: [duplicatedFeatureId],
      name: newName,
      provenance: {
        by: bridgeActorForResponse(res),
        action: "add-feature",
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Primer library handlers
  // ──────────────────────────────────────────────────────────────────────────

  private async primerTarget(body: Record<string, unknown>): Promise<TFile> {
    if (typeof body.path !== "string" && typeof body.id !== "string") {
      throw new BridgeHttpError(400, "INVALID_FIELD", "Supply the plasmid path or ID.");
    }
    const url = new URL("http://localhost/primers/design");
    for (const key of ["path", "id"]) if (typeof body[key] === "string") url.searchParams.set(key, body[key]);
    const file = await this.resolveFileByNameOrPath("", url);
    if (!file) throw new BridgeHttpError(404, "NOT_FOUND", "Plasmid note not found.");
    return file;
  }

  /** Read-only pair design with the dialog's defaults and ranked engine. */
  private async handleDesignPrimers(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text: string;
    try { text = await readBody(req); } catch (error) { sendBodyReadError(res, error); return; }
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendInvalidJson(res); return; }
    if (!isBridgeRecord(body)) { sendError(res, 400, "Request body must be an object.", "INVALID_BODY"); return; }
    const file = await this.primerTarget(body);
    let snapshot: VaultPlasmidSourceSnapshot;
    try { snapshot = await captureVaultPlasmidSource(this.app, file.path); }
    catch (error) {
      if (this.sendBridgeWriteErrorResponse(res, error)) return;
      throw error;
    }
    try {
      const result = previewAgentPrimerDesign(snapshot.plasmid, body);
      setRevisionHeaders(res, snapshot.revision);
      sendJson(res, 200, { ...result, sourcePath: file.path, revision: snapshot.revision,
        saveRequests: result.pairs.map((pair) => ({ path: file.path, pair })) });
    } catch (error) {
      sendError(res, 400, error instanceof Error ? error.message : String(error), "INVALID_PRIMER_DESIGN");
    }
  }

  /** POST /primers pair form: save both binding sites against the previewed note. */
  private async handleSaveDesignedPair(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const expected = this.expectedRevisionForResponse(res);
    if (!expected) { sendError(res, 428, "Pass If-Match from the primer design preview.", "REVISION_REQUIRED"); return; }
    const file = await this.primerTarget(body);
    try {
      await this.withSharedVaultPathLocks([vaultPathLockKey(file.path)], () => this.withFileMutationLock(file, async () => {
        await processNoteTextWithActivity(this.app, file, (source) => {
          this.assertVaultRevision(source, expected);
          const block = extractFirstPlasmidBlock(source);
          const parsed = block ? parsePlasmidBlock(block) : null;
          if (!parsed?.ok) throw new BridgeHttpError(422, "INVALID_PLASMID", "The note has no valid plasmid block.");
          try { return { source: saveAgentPrimerPair(source, parsed.plasmid, body.pair as PrimerPair), value: null }; }
          catch (error) { throw new BridgeHttpError(400, "INVALID_PRIMER_PAIR", error instanceof Error ? error.message : String(error)); }
        }, { action: "add-primer", detail: "Added 2 primer_bind features", by: bridgeActorForResponse(res),
          metadata: { operationId: "primer-design", outputNotePath: file.path, resultStatus: "succeeded" } }, { beforeWrite: (source, next) => this.prepareAgentTextWrite(res, file.path, source, next) });
        markResponseMutationCommitted(res, file.path);
      }));
    } catch (error) {
      if (this.sendBridgeWriteErrorResponse(res, error)) return;
      throw error;
    }
    const revision = computeVaultRevision(await this.readVaultText(file));
    setRevisionHeaders(res, revision);
    sendJson(res, 201, { path: file.path, revision, added: 2 });
  }

  private async handleImportTrace(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text: string;
    try { text = await readBody(req, SANGER_PARSE_BODY_MAX_BYTES + 8192); }
    catch (error) { sendBodyReadError(res, error); return; }
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendInvalidJson(res); return; }
    if (!isBridgeRecord(body)) { sendError(res, 400, "Request body must be an object.", "INVALID_BODY"); return; }
    try {
      const result = await importBridgeTrace(this.app, body, bridgeActorForResponse(res), (path, revision) => markResponseMutationCommitted(res, path, revision), async (plan) => {
        const mutation = responseMutationContexts.get(res);
        if (mutation) mutation.parents = plan.parents;
        await this.prepareAgentWrite(res, plan.targets, { importTrace: { notePath: plan.notePath, tracePath: plan.tracePath } });
      });
      if (body.write === true) this.sangerTraceFiles = null;
      sendJson(res, body.write === true && !("activityRecorded" in result && result.activityRecorded === false) ? 201 : 200, result);
    } catch (error) {
      if (error instanceof TraceImportError && error.partial) {
        this.sangerTraceFiles = null;
        const { notePath, tracePath, traceAction, revision } = error.partial;
        markResponseMutationCommitted(res, tracePath, revision);
        const mutation = responseMutationContexts.get(res);
        if (mutation) {
          mutation.summary = `Partial Sanger import: ${tracePath} ${traceAction}; ${notePath} not written`;
          mutation.changes = { importTrace: { notePath, tracePath, traceAction, noteWritten: false, outcome: "IMPORT_PARTIAL" } };
        }
        sendJson(res, error.status, { error: error.message, code: error.code, outcome: "IMPORT_PARTIAL",
          completed: false, retrySafe: false, nonRetryable: true, targets: [{ path: tracePath, revision }], noteWritten: false });
        return;
      }
      if (responseMutationContexts.get(res)?.didMutate) throw error;
      if (error instanceof TraceImportError || error instanceof WritePreviewReceiptError) {
        sendError(res, error.status, error.message, error.code);
      } else if (error instanceof BridgeHttpError) throw error;
      else if (error instanceof VaultPlasmidSourceChangedError) sendError(res, 409, error.message, error.code);
      else sendError(res, 422, error instanceof Error ? error.message : String(error), "TRACE_IMPORT_FAILED");
    }
  }

  /** GET /primers — list all primers from Primers.md. */
  private async handleListPrimers(res: ServerResponse, url?: URL): Promise<void> {
    const sample = this.app.vault.getMarkdownFiles?.().find((file) =>
      file.basename === "Primers" && isBundledSamplePrimerPath(file.path) && !isExportedPrimerPath(this.app, file.path));
    const samplePrimers = sample ? parsePrimerLibrary(await this.readVaultText(sample)).primers : [];
    // Omitting the URL (in-process callers) lists the user library.
    const library = url?.searchParams.get("library") ?? null;
    if (library === "samples") {
      sendJson(res, 200, { library: "samples", readOnly: true, path: sample?.path ?? null, primers: samplePrimers, count: samplePrimers.length }); return;
    }
    if (library !== null && library !== "user") {
      sendError(res, 400, "library must be user or samples.", "INVALID_FIELD"); return;
    }
    res.setHeader("X-MolBio-Sample-Primers", String(samplePrimers.length));
    const primersFile = findUserPrimerLibraryFile(this.app);
    if (!primersFile || !(primersFile instanceof TFile)) {
      res.setHeader("X-MolBio-Primer-Library", `No user primer library; the sample library has ${samplePrimers.length} primers (read-only).`);
      sendJson(res, 200, []);
      return;
    }

    const content = await this.readVaultText(primersFile);
    const doc = parsePrimerLibrary(content);
    setRevisionHeaders(res, computeVaultRevision(content));
    sendJson(res, 200, doc.primers);
  }

  /** POST /primers — add a new primer to Primers.md. */
  private async handleAddPrimer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    if (b.pair !== undefined) {
      await this.handleSaveDesignedPair(b, res);
      return;
    }

    // Validate name
    const primerName = typeof b["name"] === "string" ? (b["name"]).trim() : "";
    if (!primerName) {
      sendError(res, 400, 'Field "name" is required and must be a non-empty string.', "INVALID_FIELD");
      return;
    }

    // Validate sequence
    const rawSeq = typeof b["sequence"] === "string" ? (b["sequence"]).trim() : "";
    if (!rawSeq) {
      sendError(res, 400, 'Field "sequence" is required.', "INVALID_FIELD");
      return;
    }
    if (!/^[ACGTRYSWKMBDHVN]+$/i.test(rawSeq)) {
      sendError(res, 400, 'Field "sequence" must contain only DNA IUPAC symbols.', "INVALID_FIELD");
      return;
    }
    if (rawSeq.length < 10 || rawSeq.length > 200) {
      sendError(res, 400, 'Field "sequence" must be between 10 and 200 bases.', "INVALID_FIELD");
      return;
    }

    const purposeRaw = typeof b["purpose"] === "string" ? (b["purpose"]).trim() : "forward";
    const validPurposes = new Set(["forward", "reverse", "sequencing", "cloning", "other"]);
    if (!validPurposes.has(purposeRaw)) {
      sendError(res, 400, '"purpose" must be one of: forward, reverse, sequencing, cloning, other.', "INVALID_FIELD");
      return;
    }
    const purpose = purposeRaw as "forward" | "reverse" | "sequencing" | "cloning" | "other";

    const note = typeof b["note"] === "string" ? (b["note"]) : undefined;

    const primer = buildLibraryPrimerFromSelection(rawSeq, primerName, purpose, note);

    const expectedRevision = this.expectedRevisionForResponse(res);
    let primersFile!: TFile;
    let resultingRevision!: VaultRevision;
    try {
      await this.withPrimerLibraryLock(async () => {
        const existing = findUserPrimerLibraryFile(this.app);
        if (existing instanceof TFile) {
          if (!expectedRevision) {
            throw new BridgeHttpError(428, "REVISION_REQUIRED",
              "Updating Primers.md requires If-Match from GET /primers (molbio_list_primers with includeRevision:true).");
          }
          primersFile = existing;
        } else {
          // The user's own library, never the bundled sample list: the UI
          // writes to the same place.
          const libraryPath = userPrimerLibraryPath(this.app);
          if (expectedRevision) {
            throw new BridgeHttpError(
              409,
              "REVISION_CONFLICT",
              "Primers.md does not exist; the supplied revision cannot match a missing primer library.",
              { expectedRevision, currentRevision: null, target: { name: "Primers", path: libraryPath } },
            );
          }
          // Create a fresh Primers.md with an empty library, then process it
          // below while still holding the shared path lease.
          await this.prepareAgentTextWrite(res, libraryPath, undefined, serializePrimerLibrary({ primers: [primer] }));
          await ensureGeneratedOutputFolder(this.app, libraryPath.split("/").slice(0, -1).join("/"));
          assertPrimerLibraryOutsideExports(this.app, libraryPath);
          primersFile = await this.app.vault.create(
            libraryPath,
            serializePrimerLibrary({ primers: [] }),
          );
          markResponseMutationCommitted(
            res,
            libraryPath,
            computeVaultRevision(serializePrimerLibrary({ primers: [] })),
          );
        }

        await this.processFileMutation(primersFile, (src) => {
          assertPrimerLibraryOutsideExports(this.app, primersFile.path);
          const doc = parsePrimerLibrary(src);
          try {
            // Validation and append share the same fresh source snapshot. Two
            // concurrent agents cannot both pass a stale duplicate check.
            validatePrimer(
              {
                name: primer.name,
                sequence: primer.sequence,
                tm: primer.tm,
                gc: primer.gc,
                purpose: primer.purpose,
                ...(primer.note !== undefined ? { note: primer.note } : {}),
              },
              { existing: doc.primers },
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new PrimerValidationError(
              message.startsWith("Primer name already exists") ? "DUPLICATE_PRIMER" : "INVALID_FIELD",
              message,
            );
          }
          doc.primers.push(primer);
          return serializePrimerLibrary(doc, src);
        }, expectedRevision, res, true);

        // The YAML list holds the records; the Activity section records who changed it.
        await logBridgeActivity(res,
          this.app,
          primersFile,
          "add-primer",
          `Added primer ${primerName} (${primer.sequence.length} nt)`,
          bridgeActorForResponse(res),
          {
            operationId: "add-primer",
            actorClient: bridgeActorForResponse(res),
            outputNotePath: primersFile.path,
            resultStatus: "succeeded",
          },
          undefined,
          { appendixOnly: true },
        );
        resultingRevision = computeVaultRevision(await this.readVaultText(primersFile));
      });
    } catch (err) {
      if (err instanceof PrimerValidationError) {
        sendError(res, err.code === "DUPLICATE_PRIMER" ? 409 : 400, err.message, err.code);
        return;
      }
      if (err instanceof PrimerLibrarySaveError) {
        sendError(res, 422, err.message, "INVALID_PRIMER_LIBRARY");
        return;
      }
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }
    setRevisionHeaders(res, resultingRevision);
    sendJson(res, 201, primer);
  }

  /** DELETE /primers/:name — remove a primer from Primers.md.
   *
   * Parse+mutate must happen INSIDE the vault.process callback
   * using its `src` argument. Computing the new content from an earlier
   * `cachedRead` and handing it to `vault.process` as a precomputed blob would
   * silently overwrite any write that landed in between (e.g. a concurrent
   * POST /primers from another agent, or the PrimerLibraryModal's saveDoc). By
   * re-parsing `src` inside the callback we derive the new content from the
   * version the vault layer is about to commit against, preserving any
   * concurrent foreign writes.
   *
   * The 404 path (primer missing) is signalled by throwing PrimerNotFoundError
   * from inside the callback and translated to HTTP 404 outside. We can't call
   * `sendError` from inside the callback because the vault layer would still
   * complete the transaction with whatever the callback returned.
   */
  private async handleDeletePrimer(req: IncomingMessage, res: ServerResponse, primerName: string): Promise<void> {
    const primersFile = findUserPrimerLibraryFile(this.app);
    if (!primersFile || !(primersFile instanceof TFile)) {
      sendError(res, 404, "Primers.md not found.", "NOT_FOUND");
      return;
    }

    const nameKey = primerNameComparisonKey(primerName);
    const expectedRevision = this.expectedRevisionForResponse(res);
    let resultingRevision!: VaultRevision;
    let removedName = primerName;
    try {
      await this.withPrimerLibraryLock(async () => {
        await this.processFileMutation(primersFile, (src) => {
          assertPrimerLibraryOutsideExports(this.app, primersFile.path);
          const doc = parsePrimerLibrary(src);
          const candidates = doc.primers.flatMap((primer, index) =>
            primerNameComparisonKey(primer.name) === nameKey ? [{ ...primer, index }] : []);
          if (candidates.length > 1) {
            throw new BridgeHttpError(409, "AMBIGUOUS_PRIMER",
              `More than one primer is named "${primerName}". Give each record a unique name in the note before deleting.`,
              { candidates });
          }
          const idx = candidates[0]?.index ?? -1;
          if (idx === -1) {
            throw new PrimerNotFoundError(primerName);
          }
          const [removed] = doc.primers.splice(idx, 1);
          removedName = removed.name;
          const mutation = responseMutationContexts.get(res);
          if (mutation) { mutation.summary = `Deleted primer ${removedName}`; mutation.changes = { removedPrimer: sourceIsPrivate(src) ? { name: removed.name, private: true, length: removed.sequence.length, sha256: computeVaultRevision(removed.sequence) } : removed }; }
          return serializePrimerLibrary(doc, src);
        }, expectedRevision, res, true);

        // The YAML list holds the records; the Activity section records who changed it.
        await logBridgeActivity(res,
          this.app,
          primersFile,
          "delete-primer",
          `Deleted primer ${removedName}`,
          bridgeActorForResponse(res),
          {
            operationId: "delete-primer",
            actorClient: bridgeActorForResponse(res),
            outputNotePath: primersFile.path,
            resultStatus: "succeeded",
          },
          undefined,
          { appendixOnly: true },
        );
        resultingRevision = computeVaultRevision(await this.readVaultText(primersFile));
      });
    } catch (err) {
      if (err instanceof PrimerNotFoundError) {
        sendError(res, 404, `Primer "${primerName}" not found.`, "NOT_FOUND");
        return;
      }
      if (err instanceof PrimerLibrarySaveError) {
        sendError(res, 422, err.message, "INVALID_PRIMER_LIBRARY");
        return;
      }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
        return;
      }
      throw err;
    }
    setRevisionHeaders(res, resultingRevision);
    sendJson(res, 200, { deleted: removedName });
  }

  /** DELETE /plasmids/:name/features/:yamlIndex — remove a feature. */
  private async handleDeleteFeature(
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    // Resolve file + entry in ONE vault scan (reused at end).
    const resolved = await this.resolveFileByNameOrPathWithEntry(name, url);
    if (!resolved) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const { file, entry: targetEntry } = resolved;

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);

    if (yamlIndex >= plasmid.features.length) {
      sendError(res, 404, `Feature index ${yamlIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
      return;
    }

    // Capture the feature being deleted for the activity log.
    const deleted = plasmid.features[yamlIndex];
    const expectedFeatureId = deleted.id ?? null;

    // Re-resolve INSIDE the callback. If a concurrent write
    // moved/removed the feature with this id, throw FeatureMovedError →
    // HTTP 409 so the agent can retry. This prevents silently deleting
    // feature #3 when it's no longer AmpR, because identity matching kicks in
    // before the line-oriented mutation.
    let outYamlIndex = yamlIndex;
    let outDeleted = deleted;
    let outPlasmidName = plasmid.name;
    try {
      await this.processFileMutation(file, (source) => {
        const { reparsed, yamlIndex: freshIdx } = this.resolveFeatureInCallback(
          source,
          file.path,
          expectedFeatureId,
          yamlIndex,
          deleted,
        );
        outYamlIndex = freshIdx;
        outDeleted = reparsed.features[freshIdx];
        outPlasmidName = reparsed.name;
        const mutation = responseMutationContexts.get(res);
        if (mutation) mutation.summary = `Deleted feature ${outDeleted.name} at ${outDeleted.start}..${outDeleted.end}`;
        return removeFeatureLine(source, freshIdx);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }


    await logBridgeActivity(res,
      this.app,
      file,
      "delete-feature",
      `Deleted feature ${outDeleted.name} at ${outDeleted.start}..${outDeleted.end}`,
      bridgeActorForResponse(res),
    );

    // Reuse targetEntry resolved at the top of this handler.

    sendJson(res, 200, {
      deleted: true,
      target: {
        id: targetEntry?.id,
        path: file.path,
        name: outPlasmidName,
      },
      yamlIndex: outYamlIndex,
      featureId: outDeleted.id,
      touchedFeatureIds: outDeleted.id ? [outDeleted.id] : [],
      provenance: {
        by: bridgeActorForResponse(res),
        action: "delete-feature",
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Bio-operation read handlers
  // ──────────────────────────────────────────────────────────────────────────

  /** GET /plasmids/:name/restriction-sites?enzymes=EcoRI,BamHI */
  private async handleRestrictionSites(
    _req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    if (!plasmid.sequence) {
      sendError(res, 400, "No sequence attached to this plasmid.", "NO_SEQUENCE");
      return;
    }

    // Resolve enzyme list from query params. Defaults to COMMON_ENZYMES.
    const enzymesParam = url.searchParams.get("enzymes");
    const enzymeSelection = this.resolveBridgeEnzymeSelection({
      enzymes: enzymesParam ? enzymesParam.split(",").map((n) => n.trim()).filter(Boolean) : undefined,
      savedEnzymeSet: url.searchParams.get("savedEnzymeSet") ?? undefined,
      enzymeSet: url.searchParams.get("enzymeSet") ?? undefined,
      defaultBuiltIn: "common",
    });
    if (!enzymeSelection.ok) {
      sendError(res, enzymeSelection.status, enzymeSelection.message, enzymeSelection.code);
      return;
    }
    const { enzymes } = enzymeSelection;

    try {
      assertBridgeRestrictionScanBudget(plasmid.sequence.length, enzymes.length);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }

    // Use the async dispatcher: delegates to WASM when useWasmRestriction is
    // enabled, falls back to TS implementation silently.
    const sites = await findRestrictionSitesAsync(plasmid.sequence, enzymes, plasmid.topology);
    try {
      assertBridgeRestrictionSiteResultBudget(sites.length);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "RESULT_TOO_LARGE");
      return;
    }
    // Serialize: strip the full Enzyme object down to a name+recognition summary.
    const result = sites.map((s) => ({
      enzyme: s.enzyme.name,
      recognition: s.enzyme.recognition,
      position: s.position,
      strand: s.strand,
      ...(s.enzyme.digestUnavailableReason ? {
        siteKind: "recognition-only",
        ...restrictionRecognitionSpan(s, plasmid.length),
        digestUnavailableReason: s.enzyme.digestUnavailableReason,
      } : {}),
      ...(s.enzyme.methylationRequirement
        ? { methylationRequirement: s.enzyme.methylationRequirement }
        : {}),
    }));
    if (url.searchParams.get("includeSelection") === "true" || url.searchParams.get("includeSelection") === "1") {
      sendJson(res, 200, {
        sites: result,
        enzymeSelection: {
          source: enzymeSelection.source,
          ...(enzymeSelection.source === "saved" && enzymeSelection.enzymeSet
            ? { savedEnzymeSet: enzymeSelection.enzymeSet }
            : {}),
          ...(enzymeSelection.source !== "saved" && enzymeSelection.enzymeSet
            ? { enzymeSet: enzymeSelection.enzymeSet }
            : {}),
          enzymes: enzymeSelection.enzymeNames,
        },
      });
      return;
    }
    sendJson(res, 200, result);
  }

  /** Map the bridge's explicit host substrate once for both scan and digest. */
  private digestMethylationOptions(body: Record<string, unknown>) {
    const context = body.methylationContext ?? "unknown";
    if (!["unknown", "dam-methylated", "dam-unmethylated"].includes(context as string)) {
      throw new BridgeHttpError(400, "INVALID_FIELD", 'methylationContext must be "unknown", "dam-methylated", or "dam-unmethylated".');
    }
    const raw = body.hostMethylation;
    if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).some((key) => key !== "dam" && key !== "dcm")
      || typeof (raw as { dam?: unknown }).dam !== "boolean" || typeof (raw as { dcm?: unknown }).dcm !== "boolean")) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "hostMethylation must contain boolean dam and dcm fields (false/false means none).");
    }
    const host = raw as { dam: boolean; dcm: boolean } | undefined;
    if (host && context !== "unknown" && host.dam !== (context === "dam-methylated")) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "hostMethylation.dam conflicts with methylationContext.");
    }
    return { methylationContext: (host ? host.dam ? "dam-methylated" : "dam-unmethylated" : context) as DnaMethylationContext,
      ...(host ? { hostMethylation: { dam: host.dam, dcm: host.dcm } } : {}) };
  }

  /** Pin resolved science inputs as well as the scientist's selector. */
  private digestInputsFingerprint(body: Record<string, unknown>): string {
    const selection = this.resolveBridgeEnzymeSelection({
      enzymes: body.enzymes as unknown[] | undefined, savedEnzymeSet: body.savedEnzymeSet, requireExplicitOrSaved: true,
    });
    if (!selection.ok) throw new BridgeHttpError(selection.status, selection.code, selection.message);
    const savedSet = selection.source === "saved"
      ? this.savedEnzymeSets().find((set) => set.name === selection.enzymeSet) : undefined;
    return createHash("sha256").update(JSON.stringify({
      enzymes: selection.enzymes, savedSet, substrate: this.digestMethylationOptions(body),
    })).digest("hex");
  }

  /** The current definitions of every enzyme a ligation request names. */
  private ligationEnzymeFingerprint(body: Record<string, unknown>): string {
    const names = (value: unknown): string[] => typeof value === "string" ? [value]
      : Array.isArray(value) ? value.flatMap(names) : value && typeof value === "object" ? Object.values(value).flatMap(names) : [];
    const resolve = this.restrictionEnzymeResolver();
    const enzymes = (["backbone", "insert"] as const).flatMap((label) => {
      const spec = body[label] as Record<string, unknown> | undefined;
      return names([spec?.enzymes, spec?.endEnzymes]).map((name) => resolve(name) ?? name);
    });
    return createHash("sha256").update(JSON.stringify(enzymes)).digest("hex");
  }

  /** POST /plasmids/:name/digest — preview → single-use receipt → saved report and gel. */
  private async handleDigest(req: IncomingMessage, res: ServerResponse, rawName: string, url: URL): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) { sendError(res, 400, "Invalid plasmid name.", "INVALID_NAME"); return; }
    let text: string;
    try { text = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendInvalidJson(res); return; }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendInvalidBody(res); return;
    }
    const b = body as Record<string, unknown>;
    try {
      const allowed = new Set(["enzymes", "savedEnzymeSet", "methylationContext", "hostMethylation", "write", "outputName", "previewReceipt"]);
      const unknown = Object.keys(b).find((key) => !allowed.has(key));
      if (unknown) throw new BridgeHttpError(400, "INVALID_FIELD", `Unknown digest field: ${unknown}.`);
      if (b.write !== undefined && typeof b.write !== "boolean") throw new BridgeHttpError(400, "INVALID_FIELD", "write must be a boolean.");
      if (b.outputName !== undefined && (typeof b.outputName !== "string" || !b.outputName.trim())) {
        throw new BridgeHttpError(400, "INVALID_FIELD", "outputName must be a non-empty string.");
      }
      if (typeof b.outputName === "string" && !validateBridgeRenameName(b.outputName).ok) throw new BridgeHttpError(400, "INVALID_NAME", "outputName must be a note name without path separators or traversal.");
      const options = this.digestMethylationOptions(b);
      // Bind the exact selector as well as the request, source bytes and artifact paths.
      const request = { ...this.cloningRequest(b), target: { name, path: url.searchParams.get("path"), id: url.searchParams.get("id") } };
      if (b.write === true) {
        const token = (b.previewReceipt as { token?: string } | undefined)?.token;
        const plan = typeof token === "string" ? this.digestPreviews.get(token) : undefined;
        if (!plan) throw new WritePreviewReceiptError(b.previewReceipt ? "PREVIEW_RECEIPT_STALE" : "PREVIEW_RECEIPT_REQUIRED", "This receipt was used, changed or expired. Preview again.");
        const paths = [plan.source.path, plan.paths.reportPath, plan.paths.gelPath];
        await this.withSharedVaultPathLocks(["bridge:settings:restriction-config", ...paths.flatMap((path) => [...HttpBridge.parentVaultFolders(path), path]).map(vaultPathLockKey)], async () => {
          let inputsFingerprint: string;
          try { inputsFingerprint = this.digestInputsFingerprint(b); }
          catch { throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", "Digest enzyme inputs changed. Preview again."); }
          if (inputsFingerprint !== plan.inputsFingerprint) throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", "Digest enzyme inputs changed. Preview again.");
          writePreviewReceiptRegistryFor(this.app.vault).consume(b.previewReceipt, "digest", { request, sourceRevision: plan.source.revision, paths: plan.paths, inputsFingerprint }, "Digest save");
          this.digestPreviews.delete(token!);
          await assertVaultPlasmidSourcesCurrent(this.app, [plan.source], true);
          for (const path of [plan.paths.reportPath, plan.paths.gelPath]) {
            if (this.app.vault.getAbstractFileByPath(path)) throw new BridgeHttpError(409, "OUTPUT_CHANGED", `Digest output path is occupied: ${path}. Preview again.`);
          }
          let reportFile: TFile | undefined;
          let reportRevision: VaultRevision | undefined;
          const saved = await createDigestResult(this.app, plan.snapshot, {
            by: bridgeActorForResponse(res),
            paths: plan.paths,
            outputPathsLocked: true,
            beforeWrite: async () => {
              await assertVaultPlasmidSourcesCurrent(this.app, [plan.source], true);
              const mutation = responseMutationContexts.get(res);
              if (mutation) mutation.parents = [{ path: plan.source.path, revision: plan.source.revision }];
              await this.prepareAgentWrite(res, [{ path: plan.paths.reportPath }, { path: plan.paths.gelPath }], { digest: { sourcePath: plan.source.path, enzymes: plan.snapshot.enzymes.map((enzyme) => enzyme.name), paths: plan.paths } });
              await assertVaultPlasmidSourcesCurrent(this.app, [plan.source], true);
              return { isPrivate: plan.source.isPrivate };
            },
            afterCreate: async (file, gel) => {
              reportFile = file;
              await assertVaultPlasmidSourcesCurrent(this.app, [plan.source], true);
              const sourceFile = this.app.vault.getAbstractFileByPath(plan.source.path);
              if (!(sourceFile instanceof TFile)) throw new VaultPlasmidSourceChangedError(plan.source.path, plan.source.revision);
              const logged = await logActivity(this.app, file, "digest", `Saved digest result ${file.name}`, bridgeActorForResponse(res), {
                operationId: "digest", actorClient: bridgeActorForResponse(res), sourceRevision: plan.snapshot.sourceRevision,
                parentNoteIds: [plan.source.id ?? plan.source.path], inputReferences: [plan.source.path],
                outputNotePath: file.path, artifactPaths: [file.path, gel.path], resultStatus: "succeeded",
                hashes: { parentRevision: plan.source.revision },
              }, undefined, { onSaved: (source) => { reportRevision = computeVaultRevision(source); } });
              if (!logged) throw new Error("Digest activity could not be saved. Preview again and retry.");
            },
          });
          const mutation = responseMutationContexts.get(res);
          if (mutation) { mutation.parents = [{ path: plan.source.path, revision: plan.source.revision }]; mutation.summary = `Saved digest result ${saved.path}`; }
          const revision = await this.confirmCommittedNote(res, saved.path, reportFile, reportRevision, saved.gel.path);
          const sourceFile = this.app.vault.getAbstractFileByPath(plan.source.path);
          const sourceRevision = sourceFile instanceof TFile ? computeVaultRevision(await this.app.vault.read(sourceFile)) : null;

          sendJson(res, 201, { ...plan.response, previewOnly: false, saved: true, path: saved.path, revision,
            reviewedSourceRevision: plan.source.revision, sourceRevision,
            output: { path: saved.path, revision }, reportPath: saved.path, gelPath: saved.gel.path, artifacts: saved.artifacts });
        });
        return;
      }
      const file = await this.resolveFileByNameOrPath(name, url);
      if (!file) throw new BridgeHttpError(404, "NOT_FOUND", `No plasmid note found with name "${name}".`);
      const source = await this.captureCloningSource(file.path);
      const plasmid = source.plasmid;
      if (!plasmid.sequence) throw new BridgeHttpError(400, "NO_SEQUENCE", "No sequence attached to this plasmid.");
      if (b.enzymes !== undefined && !Array.isArray(b.enzymes)) throw new BridgeHttpError(400, "INVALID_FIELD", "enzymes must be a non-empty array.");
      const selection = this.resolveBridgeEnzymeSelection({ enzymes: b.enzymes as unknown[] | undefined, savedEnzymeSet: b.savedEnzymeSet, requireExplicitOrSaved: true });
      if (!selection.ok) throw new BridgeHttpError(selection.status, selection.code, selection.message);
      const { enzymes } = selection;
      let sites: ReturnType<typeof findRestrictionSites>;
      try {
        assertBridgeRestrictionScanBudget(plasmid.sequence.length, enzymes.length, "Digest restriction scan");
        sites = findRestrictionSites(plasmid.sequence, enzymes, plasmid.topology, options);
        assertBridgeDigestSiteBudget(sites.length);
      } catch (err) { throw new BridgeHttpError(422, "ANALYSIS_TOO_LARGE", (err as Error).message); }
      const result = simulateDigest(plasmid, { enzymes, ...options });
      let budget: BridgeDigestResponseBudget;
      try { budget = assertBridgeDigestResultBudget(plasmid.sequence.length, result.fragments.length); }
      catch (err) { throw new BridgeHttpError(422, "RESULT_TOO_LARGE", (err as Error).message); }
      const snapshot: DigestResultSaveSnapshot = {
        sourceName: plasmid.name, sourceLength: plasmid.length, sourceTopology: plasmid.topology,
        sourceRevision: captureResultSourceRevision(source.path, plasmid, "template-bases-v1"),
        methylationContext: options.hostMethylation ? `dam ${options.hostMethylation.dam ? "+" : "−"}, dcm ${options.hostMethylation.dcm ? "+" : "−"}` : options.methylationContext,
        enzymes: enzymes.map((enzyme) => ({ ...enzyme, siteCount: sites.filter((site) => site.enzyme.name === enzyme.name).length })), digest: result,
      };
      const privacy = await captureStandaloneExportPrivacy(this.app, [source.path]);
      const paths = digestResultPaths(this.app, { ...snapshot,
        sourceName: privacy.label(b.outputName as string || snapshot.sourceName),
        enzymes: snapshot.enzymes.map(enzyme => ({ ...enzyme, name: privacy.label(enzyme.name) })),
      });
      const response = {
        ...result,
        fragments: maybeOmitDigestFragmentSequences(result.fragments, budget.omitSequences), cutCount: result.cutCount,
        plasmidLength: result.plasmidLength, warnings: result.warnings, excludedEnzymes: result.excludedEnzymes, ...options,
        sourcePath: source.path, revision: source.revision, sourceRevision: source.revision,
        parentTargets: [{ path: source.path, id: source.id, revision: source.revision }],
        enzymeSelection: { source: selection.source, ...(selection.enzymeSet ? { savedEnzymeSet: selection.enzymeSet } : {}), enzymes: selection.enzymeNames },
        sequencesOmitted: budget.omitSequences, ...(budget.sequenceOmissionReason ? { sequenceOmissionReason: budget.sequenceOmissionReason } : {}),
      };
      const inputsFingerprint = this.digestInputsFingerprint(b);
      const receipt = writePreviewReceiptRegistryFor(this.app.vault).issue("digest", { request, sourceRevision: source.revision, paths, inputsFingerprint });
      for (const [token, plan] of this.digestPreviews) if (plan.expiresAt <= Date.now()) this.digestPreviews.delete(token);
      while (this.digestPreviews.size >= 256) this.digestPreviews.delete(this.digestPreviews.keys().next().value!);
      this.digestPreviews.set(receipt.token, { request, source, snapshot, paths, response, inputsFingerprint, expiresAt: Date.parse(receipt.expiresAt) });
      sendJson(res, 200, { ...response, previewOnly: true, output: { path: paths.reportPath }, ...paths, previewReceipt: receipt });
    } catch (err) { this.sendCloningError(res, err, "DIGEST_FAILED"); }
  }

  /** GET /plasmids/:name/features/:yamlIndex/translate?featureId=... */
  private async handleTranslateFeature(
    res: ServerResponse,
    rawName: string,
    rawIndex: string,
    url: URL,
    fasta = false,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }
    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }
    const content = await this.app.vault.read(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parsed.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parsed;
    const multipart = plasmid.multipart?.features.find(f => f.id === url.searchParams.get("featureId"));
    if (multipart) {
      if (plasmid.multipart?.status !== "active") {
        sendError(res, 422, plasmid.multipart?.explanation ?? MULTIPART_TRANSFORM_REFUSAL, "INACTIVE_MULTIPART"); return;
      }
      try {
        assertBridgeTranslateBudget(multipart.parts.reduce((n, [a, b]) => n + b - a + 1, 0));
        const source = { featureId: multipart.id, parts: multipart.parts, strand: multipart.strand,
          ...(multipart.partStrands ? { partStrands: multipart.partStrands } : {}),
          multipart: true, feature: multipart, sourcePath: file.path, revision: computeVaultRevision(content) };
        if (fasta) {
          const sequence = multipartSequence(plasmid, multipart);
          sendJson(res, 200, { ...source, sequence, length: sequence.length, fasta: emitFasta(multipart.name, sequence, "spliced multipart annotation") }); return;
        }
        const result = translateMultipartFeature(plasmid, multipart);
        if (!result.ok) { sendError(res, 422, result.message, "INVALID_CDS"); return; }
        sendJson(res, 200, { ...source, protein: result.protein, length: result.protein.length, mode: result.mode,
          rules: result.rules, appliedRules: result.appliedRules });
      } catch (e) { sendError(res, 422, e instanceof Error ? e.message : String(e), "EXTRACT_ERROR"); }
      return;
    }
    const yamlIndex = this.resolveFeatureIndex(plasmid, rawIndex, url);
    const feature = plasmid.features[yamlIndex];
    if (!feature) {
      sendError(res, 404, `Feature index ${yamlIndex} not found.`, "FEATURE_NOT_FOUND");
      return;
    }
    // Bound work before the shared action helper extracts/translates bases.
    const bases = feature.start <= feature.end ? feature.end - feature.start + 1 : plasmid.length - feature.start + 1 + feature.end;
    try {
      assertBridgeTranslateBudget(bases);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }
    if (fasta) {
      const sequence = featureSequence(plasmid, feature);
      if (!sequence) { sendError(res, 400, "No sequence attached to this feature.", "NO_SEQUENCE"); return; }
      sendJson(res, 200, { sequence, length: sequence.length, fasta: emitFasta(feature.name, sequence, undefined),
        yamlIndex, featureId: feature.id ?? null, sourcePath: file.path, revision: computeVaultRevision(content) }); return;
    }
    const result = translateFeatureForAction(plasmid, feature);
    if (!result.ok) {
      sendError(res, result.reason === "invalid-cds" ? 422 : 400, result.message,
        result.reason === "invalid-cds" ? "INVALID_CDS" : result.reason === "no-sequence" ? "NO_SEQUENCE" : "EXTRACT_ERROR");
      return;
    }
    sendJson(res, 200, {
      protein: result.protein, length: result.protein.length,
      mode: result.mode, rules: result.rules, appliedRules: result.appliedRules,
      yamlIndex, featureId: feature.id ?? null, start: feature.start, end: feature.end, strand: feature.strand,
      sourcePath: file.path, revision: computeVaultRevision(content),
    });
  }

  /** POST /plasmids/:name/translate  body: { start, end, strand } */
  private async handleTranslate(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    if (!plasmid.sequence) {
      sendError(res, 400, "No sequence attached to this plasmid.", "NO_SEQUENCE");
      return;
    }

    const startRaw = Number(b["start"]);
    const endRaw = Number(b["end"]);
    if (!Number.isInteger(startRaw) || startRaw < 1 || startRaw > plasmid.length) {
      sendError(res, 400, `"start" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (!Number.isInteger(endRaw) || endRaw < 1 || endRaw > plasmid.length) {
      sendError(res, 400, `"end" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    const strandRaw = b["strand"];
    if (strandRaw !== 1 && strandRaw !== -1 && strandRaw !== undefined) {
      sendError(res, 400, '"strand" must be 1 (forward) or -1 (reverse). Defaults to 1 if omitted.', "INVALID_FIELD");
      return;
    }
    const strand: 1 | -1 = strandRaw === -1 ? -1 : 1;

    const subseq = extractRange(plasmid, startRaw, endRaw, strand);
    if (subseq === null) {
      sendError(res, 400, "Could not extract subsequence (possibly origin-wrapping on linear plasmid).", "EXTRACT_ERROR");
      return;
    }
    try {
      assertBridgeTranslateBudget(subseq.length);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }

    const protein = translate(subseq);
    sendJson(res, 200, {
      protein,
      length: protein.length,
      start: startRaw,
      end: endRaw,
      strand,
    });
  }

  /**
   * GET /plasmids/:name/gc?start=1&end=500
   *
   * Responds with `gc` as a fraction (0-1). This is a deliberate contrast
   * with the `gc-content` operation (POST /operations/gc-content, also
   * exposed via the MCP tool molbio_run_operation), which returns `gc` as a
   * percentage (0-100). Neither is being normalized — the percentage form is
   * the contract ("GC content of GCGCGCGC is 100%").
   */
  private async handleGcContent(
    _req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    if (!plasmid.sequence) {
      sendError(res, 400, "No sequence attached to this plasmid.", "NO_SEQUENCE");
      return;
    }

    const startParam = url.searchParams.get("start");
    const endParam = url.searchParams.get("end");
    const start = parseStrictIntegerQuery(startParam);
    const end = parseStrictIntegerQuery(endParam);

    if (hasNonEmptyQueryValue(startParam) && start === undefined) {
      sendError(res, 400, '"start" must be a finite integer.', "INVALID_FIELD");
      return;
    }
    if (hasNonEmptyQueryValue(endParam) && end === undefined) {
      sendError(res, 400, '"end" must be a finite integer.', "INVALID_FIELD");
      return;
    }

    if (start !== undefined && (!Number.isInteger(start) || start < 1 || start > plasmid.length)) {
      sendError(res, 400, `"start" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }
    if (end !== undefined && (!Number.isInteger(end) || end < 1 || end > plasmid.length)) {
      sendError(res, 400, `"end" must be an integer in [1..${plasmid.length}].`, "INVALID_FIELD");
      return;
    }

    const effectiveStart = start ?? 1;
    const effectiveEnd = end ?? plasmid.length;
    if (effectiveStart > effectiveEnd && plasmid.topology !== "circular") {
      sendError(res, 400, "Origin-wrapping GC ranges require a circular plasmid.", "INVALID_RANGE");
      return;
    }

    // gcContent has no topology context and deliberately rejects inverted
    // ranges. Extract a circular wrap first, then calculate against the exact
    // sequence represented by the requested range.
    let gcPct: number;
    let rangeLength: number;
    if (effectiveStart > effectiveEnd) {
      const wrappedSequence = extractRange(plasmid, effectiveStart, effectiveEnd, 1);
      if (wrappedSequence === null) {
        sendError(res, 400, "Could not extract the requested circular GC range.", "INVALID_RANGE");
        return;
      }
      gcPct = gcContent(wrappedSequence);
      rangeLength = wrappedSequence.length;
    } else {
      gcPct = gcContent(plasmid.sequence, effectiveStart, effectiveEnd);
      rangeLength = effectiveEnd - effectiveStart + 1;
    }

    // gcContent returns 0..100 (percentage); this endpoint deliberately
    // returns a fraction 0..1 instead. See the handleGcContent doc comment
    // above for the contract contrast with the gc-content operation.
    sendJson(res, 200, {
      gc: gcPct / 100,
      length: rangeLength,
      start: effectiveStart,
      end: effectiveEnd,
    });
  }

  /**
   * GET /plasmids/:name/orfs?minLength=50&geneticCode=11
   * Omitted options use the ORF finder's defaults; the response names the values used.
   */
  private async handleOrfs(
    _req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    if (!plasmid.sequence) {
      sendError(res, 400, "No sequence attached to this plasmid.", "NO_SEQUENCE");
      return;
    }

    const minLengthParam = url.searchParams.get("minLength");
    const parsedMinLengthAa = parseStrictIntegerQuery(minLengthParam);
    if (hasNonEmptyQueryValue(minLengthParam) && parsedMinLengthAa === undefined) {
      sendError(res, 400, '"minLength" must be a finite integer.', "INVALID_FIELD");
      return;
    }
    const minLengthAa = parsedMinLengthAa ?? DEFAULT_ORF_MIN_LENGTH_AA;
    if (!Number.isInteger(minLengthAa) || minLengthAa < 1) {
      sendError(res, 400, '"minLength" must be a positive integer.', "INVALID_FIELD");
      return;
    }
    try {
      assertBridgeOrfInputBudget(plasmid.sequence.length, minLengthAa);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }

    const rawCode = url.searchParams.get("geneticCode");
    let geneticCode: ReturnType<typeof getGeneticCode>["id"];
    try {
      if (rawCode !== null && !rawCode.trim()) throw new Error("geneticCode must identify a supported NCBI table.");
      geneticCode = getGeneticCode(rawCode === null ? defaultOrfFinderGeneticCode(plasmid) : rawCode).id;
    }
    catch (err) { sendError(res, 400, (err as Error).message, "INVALID_FIELD"); return; }
    const rawStarts = url.searchParams.get("allowAlternativeStarts");
    if (rawStarts !== null && rawStarts !== "true" && rawStarts !== "false") {
      sendError(res, 400, "allowAlternativeStarts must be true or false.", "INVALID_FIELD"); return;
    }
    const allowAlternativeStarts = rawStarts === "true";
    const scan = (minimum: number) => findOrfsAsync(plasmid.sequence!, {
      minLengthAa: minimum, geneticCode, allowAlternativeStarts,
      circular: plasmid.topology === "circular",
      maxResults: MAX_BRIDGE_ORF_RESULTS,
      maxTotalProteinAa: MAX_BRIDGE_ORF_TOTAL_PROTEIN_AA,
    });
    let orfs: Awaited<ReturnType<typeof findOrfsAsync>>;
    try {
      orfs = await scan(minLengthAa);
      assertBridgeOrfResultBudget(orfs);
    } catch (err) {
      const message = (err as Error).message;
      let suggestedMinLengthAa: number | undefined;
      if (/ORF scan produced too (many|much)/.test(message)) {
        // Verify the advice with the same bounded kernel and options. Doubling
        // limits retries to logarithmic work; the final minimum yields no ORFs.
        const maximum = Math.floor(plasmid.sequence.length / 3) + 1;
        for (let minimum = Math.min(minLengthAa * 2, maximum); ; minimum = Math.min(minimum * 2, maximum)) {
          try { assertBridgeOrfResultBudget(await scan(minimum)); suggestedMinLengthAa = minimum; break; }
          catch { if (minimum >= maximum) break; }
        }
      }
      sendJson(res, 422, {
        error: message + (suggestedMinLengthAa ? ` Retry with minLength=${suggestedMinLengthAa}, keeping the other options.` : ""),
        code: "RESULT_TOO_LARGE",
        ...(suggestedMinLengthAa ? { suggestedMinLengthAa } : {}),
      });
      return;
    }
    sendJson(res, 200, { minLengthAa, geneticCode, allowAlternativeStarts, orfs });
  }

  /** GET /plasmids/:name/genbank */
  private async handleGenbank(
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const content = await this.app.vault.read(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    const options = normalizeGenBankExportOptions({
      extension: url.searchParams.get("extension") === "gbk" ? "gbk" : "gb",
      includeFeatures: parseBooleanQuery(url.searchParams.get("includeFeatures"), true),
      includeSequence: parseBooleanQuery(url.searchParams.get("includeSequence"), true),
      lineWidth: parseStrictIntegerQuery(url.searchParams.get("lineWidth")),
      locusName: url.searchParams.get("locusName") ?? undefined,
      accession: url.searchParams.get("accession") ?? undefined,
      definition: url.searchParams.get("definition") ?? undefined,
      comment: url.searchParams.get("comment") ?? undefined,
    });
    const archive = readGenBankArchive(content);
    const representation = url.searchParams.get("representation") ?? "current";
    if (representation !== "current" && representation !== "original") {
      sendError(res, 400, 'Choose representation "current" or "original".', "INVALID_FIELD");
      return;
    }
    if (representation === "original" && !archive) {
      sendError(res, 404, "This note has no original GenBank import.", "NO_GENBANK_ARCHIVE");
      return;
    }
    if (representation === "current" && options.includeFeatures && plasmid.multipart?.status === "inactive") {
      sendError(res, 422, plasmid.multipart.explanation ?? MULTIPART_TRANSFORM_REFUSAL, "INACTIVE_MULTIPART"); return;
    }
    let gbText: string;
    try { gbText = representation === "original" ? archive!.originalText : plasmidToGenBank(plasmid, {
      accession: options.accession,
      comment: options.comment,
      definition: options.definition,
      locusName: options.locusName,
      includeFeatures: options.includeFeatures,
      includeSequence: options.includeSequence,
      lineWidth: options.lineWidth,
    }); }
    catch (error) { sendError(res, 422, error instanceof Error ? error.message : String(error), "GENBANK_EXPORT_ERROR"); return; }
    const stem = sanitizeVaultSegment(options.locusName ?? plasmid.name, "plasmid");
    sendBoundedTextResponse(res, 200, gbText, "text/plain; charset=utf-8", {
      "Content-Disposition": attachmentHeader(`${stem}.${options.extension}`),
      ...(archive ? { "X-Molbio-Genbank-Disclosure": genBankExportDisclosure(archive, representation === "original", options.includeFeatures ? activeMultipartFeatures(plasmid).length : 0) } : {}),
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Canvas + export write handlers
  // ──────────────────────────────────────────────────────────────────────────

  /** POST /canvas/cloning-strategy — create a cloning strategy canvas file. */
  private async handleCreateCanvas(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    // Validate source
    const rawSource = b["source"];
    const sourceUrl = exactTargetUrl(b, ["sourcePath"], ["sourceId"]);
    const hasExactSource = sourceUrl.searchParams.has("path") || sourceUrl.searchParams.has("id");
    if (
      (typeof rawSource !== "string" || rawSource.trim().length === 0) &&
      !hasExactSource
    ) {
      sendError(res, 400, 'Provide "source", "sourcePath", or "sourceId".', "INVALID_FIELD");
      return;
    }
    const sourceName =
      typeof rawSource === "string" && rawSource.trim()
        ? sanitizeName(rawSource.trim())
        : "";
    if (typeof rawSource === "string" && rawSource.trim() && !sourceName) {
      sendError(res, 400, "Invalid source name: contains path-traversal characters.", "INVALID_NAME");
      return;
    }

    const sourceFile = await this.resolveCanvasPlasmidFile(sourceName || "", sourceUrl);
    if (!sourceFile) {
      sendError(res, 404, "No plasmid note matched the supplied source name/path/id.", "NOT_FOUND");
      return;
    }
    await this.assertOperationSourceRevision(sourceFile.path, this.expectedRevisionForResponse(res)!);
    const sourceLabel = sourceName || sourceFile.basename;

    // Validate optional destination
    let destFile: TFile | null = null;
    const rawDest = b["destination"];
    const destinationUrl = exactTargetUrl(b, ["destinationPath"], ["destinationId"]);
    const hasExactDestination =
      destinationUrl.searchParams.has("path") || destinationUrl.searchParams.has("id");
    if ((rawDest != null && rawDest !== "") || hasExactDestination) {
      if (typeof rawDest !== "string") {
        if (!hasExactDestination) {
          sendError(res, 400, 'Field "destination" must be a string.', "INVALID_FIELD");
          return;
        }
      }
      const destName =
        typeof rawDest === "string" && rawDest.trim()
          ? sanitizeName(rawDest.trim())
          : "";
      if (typeof rawDest === "string" && rawDest.trim() && !destName) {
        sendError(res, 400, "Invalid destination name: contains path-traversal characters.", "INVALID_NAME");
        return;
      }
      destFile = await this.resolveCanvasPlasmidFile(destName || "", destinationUrl);
      if (!destFile) {
        sendError(res, 404, "No plasmid note matched the supplied destination name/path/id.", "NOT_FOUND");
        return;
      }
    }

    // Validate workflow
    const rawWorkflow = b["workflow"] ?? "digest";
    if (rawWorkflow !== "digest" && rawWorkflow !== "subclone" && rawWorkflow !== "overview") {
      sendError(res, 400, '"workflow" must be "digest", "subclone", or "overview".', "INVALID_FIELD");
      return;
    }
    const workflow = rawWorkflow;

    // Parse enzymes
    const rawEnzymes = b["enzymes"];
    let enzymes: string[] = [];
    if (rawEnzymes != null) {
      if (!Array.isArray(rawEnzymes)) {
        sendError(res, 400, '"enzymes" must be an array of strings.', "INVALID_FIELD");
        return;
      }
      enzymes = (rawEnzymes as unknown[]).filter((e) => typeof e === "string") as string[];
    }

    // Determine canvas name
    const rawCanvasName = b["canvasName"];
    const canvasBaseName =
      typeof rawCanvasName === "string" && rawCanvasName.trim().length > 0
        ? rawCanvasName.trim()
        : `${sourceLabel}-cloning-strategy`;
    const safeCanvasName = sanitizeName(canvasBaseName);
    if (!safeCanvasName) {
      sendError(res, 400, "Invalid canvasName: contains path-traversal characters.", "INVALID_NAME");
      return;
    }
    const canvasPath = `${safeCanvasName}.canvas`;

    const overviewPlasmids = await this.resolveCanvasOverviewPlasmids(b["overviewPlasmids"], sourceFile, destFile);
    if (overviewPlasmids === null) {
      sendError(res, 400, '"overviewPlasmids" must be an array of plasmid note names.', "INVALID_FIELD");
      return;
    }
    const privacy = await captureStandaloneExportPrivacy(this.app,
      [sourceFile.path, ...(destFile ? [destFile.path] : []), ...(overviewPlasmids ?? []).map(item => item.path)]);
    const result = buildCloningCanvas({
      workflow,
      source: { path: sourceFile.path, name: sourceFile.basename },
      destination: destFile ? { path: destFile.path, name: destFile.basename } : null,
      enzymes,
      overviewPlasmids,
    });

    const canvasContent = JSON.stringify(result.canvas, null, 2);
    if (privacy.isPrivate || privacy.matches([canvasPath, canvasContent, ...result.canvas.nodes.flatMap(node =>
      node.type === "text" ? [node.text] : node.type === "file" ? [node.file] : [])].join("\n"))) {
      throw new BridgeHttpError(422, "PRIVATE_SCENE_REQUIRES_CONSENT",
        "This scene includes private data. Use public sources and a public destination.");
    }
    await this.withExactOutputPath(canvasPath, async () => {
      if (this.app.vault.getAbstractFileByPath(canvasPath)) {
        throw new BridgeHttpError(
          409,
          "CONFLICT",
          `Canvas "${canvasPath}" already exists. Choose a different name.`,
          { outputPath: canvasPath },
        );
      }
      const mutation = responseMutationContexts.get(res);
      if (mutation) mutation.parents = [{ path: sourceFile.path, revision: this.expectedRevisionForResponse(res)! }];
      await this.prepareAgentTextWrite(res, canvasPath, undefined, canvasContent);
      await this.assertOperationSourceRevision(sourceFile.path, this.expectedRevisionForResponse(res)!);
      await privacy.assertCurrent();
      await this.app.vault.create(canvasPath, canvasContent);
      markResponseMutationCommitted(res, canvasPath, computeVaultRevision(canvasContent));

      await this.logSourceActivity(res, sourceFile, {
        action: "create-canvas",
        detail: `Created ${workflow} cloning canvas ${canvasPath}`,
        by: bridgeActorForResponse(res),
        metadata: {
          operationId: "create-cloning-canvas", actorClient: bridgeActorForResponse(res),
          outputNotePath: canvasPath, artifactPaths: [canvasPath], resultStatus: "succeeded",
        },
      });
    });
    sendJson(res, 201, {
      path: canvasPath,
      nodeCount: result.canvas.nodes.length,
      edgeCount: result.canvas.edges.length,
      summary: result.summary,
    });
  }

  private async resolveCanvasPlasmidFile(name: string, targetUrl = new URL("http://localhost/")): Promise<TFile | null> {
    const entry = await this.resolveIndexedPlasmid(name, targetUrl);
    if (!entry) return null;
    const file = this.app.vault.getAbstractFileByPath(entry.path);
    return file instanceof TFile ? file : null;
  }

  private async resolveCanvasOverviewPlasmids(
    value: unknown,
    sourceFile: TFile,
    destFile: TFile | null,
  ): Promise<CanvasFileRef[] | null> {
    if (value == null) return [];
    if (!Array.isArray(value)) return null;
    const refs: CanvasFileRef[] = [];
    const seen = new Set([sourceFile.path, destFile?.path].filter((path): path is string => !!path));
    for (const item of value) {
      const record = isBridgeRecord(item) ? item : {};
      const rawName = typeof item === "string"
        ? item
        : typeof record.name === "string"
          ? record.name
          : "";
      const targetUrl = exactTargetUrl(record);
      const hasExactTarget = targetUrl.searchParams.has("path") || targetUrl.searchParams.has("id");
      if (!rawName.trim() && !hasExactTarget) continue;
      const name = rawName.trim() ? sanitizeName(rawName.trim()) : "";
      if (rawName.trim() && !name) return null;
      const file = await this.resolveCanvasPlasmidFile(name || "", targetUrl);
      if (!file) continue;
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      refs.push({ path: file.path, name: file.basename });
    }
    return refs;
  }

  /** Activity on the If-Match note, which the ledger records as parent and changed target. */
  private async logSourceActivity(res: ServerResponse, file: TFile, activity: Parameters<typeof processNoteTextWithActivity>[3]): Promise<void> {
    const saved = await processNoteTextWithActivity(this.app, file, (source) => {
      this.assertVaultRevision(source, this.expectedRevisionForResponse(res)!);
      const mutation = responseMutationContexts.get(res);
      if (mutation) { mutation.parents = [{ path: file.path, revision: computeVaultRevision(source) }]; mutation.summary = typeof activity === "function" ? undefined : activity.detail; }
      return { source, value: null };
    }, activity, { beforeWrite: (source, next) => this.prepareAgentTextWrite(res, file.path, source, next) });
    if (saved) markResponseMutationCommitted(res, file.path, computeVaultRevision(saved.source));
  }

  /** POST /plasmids/:name/snapshot — export plasmid circular map as PNG. */
  private async handleSnapshot(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    const bodyText = await readBody(req);
    const options = parseOptionalObjectBody(bodyText, res);
    if (!options) return;
    let filename: string | undefined;
    if (options.filename !== undefined) {
      if (typeof options.filename !== "string" || !options.filename.trim()) {
        sendError(res, 400, '"filename" must be a non-empty string.', "INVALID_FIELD");
        return;
      }
      filename = options.filename.trim();
    }

    const content = await this.readVaultText(file);
    this.assertVaultRevision(content, this.expectedRevisionForResponse(res)!);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(
        res,
        422,
        `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`,
        "PARSE_ERROR",
      );
      return;
    }
    const { plasmid } = parseResult;

    const requestedSnapshotName = (filename ?? `${sanitizeVaultSegment(`${plasmid.name}-map`, "plasmid-map")}`)
      .replace(/\.png$/i, "");
    const savedPath = await this.withGeneratedOutputPath(
      requestedSnapshotName,
      { fallback: "plasmid-map", extension: "png" },
      async (naming) => {
        const mutation = responseMutationContexts.get(res);
        if (mutation) mutation.parents = [{ path: file.path, revision: computeVaultRevision(content) }];
        this.assertVaultRevision(await this.readVaultText(file), computeVaultRevision(content));
        return exportMapAsPng(this.app, plasmid, filename, {
          sourcePath: file.path,
          destinationPath: naming.filePath,
        }, undefined, async path => {
          if (path) await this.prepareAgentWrite(undefined, [{ path }]);
          await this.prepareAgentWrite(res, [{ path: naming.filePath }], { snapshot: { sourcePath: file.path, outputPath: naming.filePath } });
        });
      },
    );

    // Get the file size
    const savedFile = this.app.vault.getAbstractFileByPath(savedPath);
    let sizeBytes = 0;
    if (savedFile instanceof TFile) {
      sizeBytes = savedFile.stat.size;
    }

    markResponseMutationCommitted(res, savedPath);
    await this.logSourceActivity(res, file, {
      action: "export", detail: `Exported plasmid map snapshot to ${savedPath}`,
      by: bridgeActorForResponse(res),
      metadata: {
        operationId: "export-map-png", actorClient: bridgeActorForResponse(res),
        outputNotePath: savedPath, artifactPaths: [savedPath], resultStatus: "succeeded",
      },
    });
    sendJson(res, 201, {
      path: savedPath,
      sizeBytes,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Alignment endpoint
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /align
   * Body: { seqA: string, seqB: string, mode?: "global" | "local" }
   *
   * seqA and seqB can be unique plasmid names, exact {path,id} selectors, or
   * inline sequences. Returns the AlignmentResult JSON.
   */
  private async handleAlign(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    // Validate seqA
    if (b["seqA"] === undefined || b["seqA"] === null) {
      sendError(res, 400, '"seqA" is required.', "INVALID_FIELD");
      return;
    }
    // Validate seqB
    if (b["seqB"] === undefined || b["seqB"] === null) {
      sendError(res, 400, '"seqB" is required.', "INVALID_FIELD");
      return;
    }

    const rawA = typeof b["seqA"] === "string" ? b["seqA"].trim() : b["seqA"];
    const rawB = typeof b["seqB"] === "string" ? b["seqB"].trim() : b["seqB"];
    if ((typeof rawA === "string" && rawA.length === 0) || (typeof rawB === "string" && rawB.length === 0)) {
      sendError(res, 400, '"seqA" and "seqB" must not be empty.', "INVALID_FIELD");
      return;
    }
    const mode = typeof b["mode"] === "string" ? b["mode"].trim().toLowerCase() : "global";

    if (mode !== "global" && mode !== "local") {
      sendError(res, 400, '"mode" must be "global" or "local".', "INVALID_FIELD");
      return;
    }

    // Resolve sequences
    const plasmidIndex = this.buildPlasmidIndex(await this.loadPlasmidSnapshot());
    const sourceA = this.resolveAlignSeq(rawA, plasmidIndex);
    if (sourceA == null) {
      sendError(
        res,
        404,
        "Could not resolve seqA. No matching plasmid note was found, or the plasmid has no sequence.",
        "NOT_FOUND",
      );
      return;
    }
    const sourceB = this.resolveAlignSeq(rawB, plasmidIndex);
    if (sourceB == null) {
      sendError(
        res,
        404,
        "Could not resolve seqB. No matching plasmid note was found, or the plasmid has no sequence.",
        "NOT_FOUND",
      );
      return;
    }
    const seqA = sourceA.sequence;
    const seqB = sourceB.sequence;

    if (seqA.length === 0 || seqB.length === 0) {
      sendError(res, 422, "One or both sequences resolved to empty.", "EMPTY_SEQUENCE");
      return;
    }

    if (seqA.length > MAX_PAIRWISE_PLASMID_LENGTH || seqB.length > MAX_PAIRWISE_PLASMID_LENGTH) {
      sendError(
        res,
        422,
        "Select a region of at most 20,000 bp in each sequence to align larger plasmids.",
        "SEQUENCE_TOO_LONG",
      );
      return;
    }

    const signal = requestDisconnectSignal(req, res);
    try {
      const align = (sequenceB: string) => mode === "local"
        ? smithWatermanYielding(seqA, sequenceB, { ...PAIRWISE_LOCAL_SCORING, trackPlacement: true }, signal)
        : needlemanWunschYielding(seqA, sequenceB, undefined, signal);
      // Whole circular notes use the dialog's origin proposal and score check.
      const prepared = prepareCircularPairwiseAlignment(sourceA, sourceB);
      const unrotated = await align(seqB);
      const chosen = prepared.rotationB
        ? chooseCircularPairwiseResult(unrotated, await align(prepared.sequenceB), prepared.rotationB, seqB.length)
        : unrotated;
      const result = consolidatePairwiseResult(applyCircularPairwiseEvidence(chosen, prepared), mode);
      if (signal.aborted) return;
      sendJson(res, 200, result);
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      sendError(res, 422, `Alignment failed: ${msg}`, "ALIGN_FAILED");
    }
  }

  /**
   * Resolve DNA bases and, for vault selectors, topology the way the dialog does.
   * Inline DNA or RNA (A, C, G, T, U or N) has no implied topology.
   * Returns null if not resolvable.
   */
  private resolveAlignSeq(input: unknown, index: BridgePlasmidIndex): PairwiseSequenceSource | null {
    const clean = typeof input === "string" ? input.replace(/\s+/g, "") : "";
    // If input is a pure DNA/RNA sequence string, use it directly.
    if (/^[ACGTUN]+$/i.test(clean)) {
      return { sequence: clean.toUpperCase() };
    }

    // Otherwise look up a plasmid note by name.
    const selector = this.normalizeBridgePlasmidSelector(input);
    const entry = this.resolvePlasmidSelector(selector, index);
    return entry?.plasmid.sequence != null
      ? { sequence: entry.plasmid.sequence, topology: entry.plasmid.topology }
      : null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Protein / structural biology endpoints
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * GET /protein/lookup?gene={name}&taxId={id}
   * Searches UniProt by gene name and optional taxonomy ID.
   * Returns up to 5 UniProtEntry objects.
   */
  private async handleProteinLookup(
    _req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (this.allowNetwork !== true) {
      sendError(res, 403, "Outbound network fetches are disabled in plugin settings.", "NETWORK_DISABLED");
      return;
    }
    const gene = url.searchParams.get("gene");
    if (!gene || gene.trim().length === 0) {
      sendError(res, 400, 'Query parameter "gene" is required.', "INVALID_PARAM");
      return;
    }

    const taxIdRaw = url.searchParams.get("taxId");
    let taxId: number | undefined;
    if (hasNonEmptyQueryValue(taxIdRaw)) {
      const n = parseStrictIntegerQuery(taxIdRaw);
      if (n === undefined || n <= 0) {
        sendError(res, 400, '"taxId" must be a positive integer.', "INVALID_PARAM");
        return;
      }
      taxId = n;
    }

    try {
      const entries = await searchUniProt(gene.trim(), taxId, undefined, obsidianProteinHttp);
      sendJson(res, 200, entries);
    } catch {
      sendError(res, 502, "UniProt request failed.", "UPSTREAM_ERROR");
    }
  }

  /**
   * GET /protein/alphafold/:accession
   * Fetches the AlphaFold prediction metadata for a UniProt accession.
   * Returns an AlphaFoldPrediction object or 404 if no prediction exists.
   */
  private async handleAlphaFold(
    res: ServerResponse,
    accession: string,
  ): Promise<void> {
    if (this.allowNetwork !== true) {
      sendError(res, 403, "Outbound network fetches are disabled in plugin settings.", "NETWORK_DISABLED");
      return;
    }
    if (!accession || accession.trim().length === 0) {
      sendError(res, 400, "Accession must be non-empty.", "INVALID_PARAM");
      return;
    }

    try {
      const prediction = await fetchAlphaFoldPrediction(accession.trim(), undefined, obsidianProteinHttp);
      if (!prediction) {
        sendError(
          res,
          404,
          `No AlphaFold prediction found for accession "${accession}".`,
          "NOT_FOUND",
        );
        return;
      }
      sendJson(res, 200, prediction);
    } catch {
      sendError(res, 502, "AlphaFold request failed.", "UPSTREAM_ERROR");
    }
  }

  /**
   * GET /protein/pdb/:pdbId
   * Downloads PDB-format text for a given RCSB entry ID.
   * Returns text/plain.
   */
  private async handlePdbText(
    res: ServerResponse,
    pdbId: string,
  ): Promise<void> {
    if (this.allowNetwork !== true) {
      sendError(res, 403, "Outbound network fetches are disabled in plugin settings.", "NETWORK_DISABLED");
      return;
    }
    if (!pdbId || pdbId.trim().length === 0) {
      sendError(res, 400, "PDB ID must be non-empty.", "INVALID_PARAM");
      return;
    }

    try {
      const pdbText = await fetchPdbText(pdbId.trim(), undefined, obsidianProteinHttp);
      sendBoundedTextResponse(res, 200, pdbText, "text/plain; charset=utf-8");
    } catch {
      sendError(res, 502, "PDB request failed.", "UPSTREAM_ERROR");
    }
  }

  /**
   * POST /protein/open-chimerax
   * Body: { cifUrl: string, isAlphaFold?: boolean }
   * Opens a structure in a running ChimeraX instance using the configured
   * ChimeraX REST port from plugin settings.
   * Returns { ok: true } or an error.
   */
  private async handleOpenInChimeraX(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (this.allowNetwork !== true) {
      sendError(res, 403, "Outbound network fetches are disabled in plugin settings.", "NETWORK_DISABLED");
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const cifUrl = typeof b["cifUrl"] === "string" ? b["cifUrl"].trim() : "";
    if (!cifUrl) {
      sendError(res, 400, '"cifUrl" is required.', "INVALID_FIELD");
      return;
    }
    if (!isAllowedStructureUrl(cifUrl)) {
      sendError(
        res,
        400,
        '"cifUrl" must be an https URL hosted on alphafold.ebi.ac.uk or files.rcsb.org.',
        "INVALID_FIELD",
      );
      return;
    }

    const isAlphaFold = b["isAlphaFold"] === true;
    const port = this.chimeraXPort;

    const status = await probeChimeraX(port, obsidianProteinHttp);
    if (!status.available) {
      sendError(
        res,
        503,
        `ChimeraX not reachable on port ${port}. Start ChimeraX and enable the REST server.`,
        "CHIMERAX_UNAVAILABLE",
      );
      return;
    }

    try {
      await openInChimeraX(cifUrl, isAlphaFold, port, obsidianProteinHttp);
      sendJson(res, 200, { ok: true, cifUrl, port });
    } catch {
      sendError(res, 502, "ChimeraX request failed.", "CHIMERAX_ERROR");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Vault helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Resolve a file using either a `?path=` query parameter (bypasses name
   * lookup entirely — stable for duplicate-name scenarios) or a unique name.
   *
   * @param name     - The `:name` URL segment (used when pathParam is absent).
   * @param url      - The parsed request URL (to extract the `path` param).
   * @returns The resolved TFile, or null if not found.
   */
  private async resolveFileByNameOrPath(name: string, url: URL): Promise<TFile | null> {
    const resolved = await this.resolveIndexedPlasmid(name, url);
    if (!resolved) return null;
    const af = this.app.vault.getAbstractFileByPath(resolved.path);
    return af instanceof TFile ? af : null;
  }

  /**
   * Resolve the file AND keep the indexed entry on hand so
   * downstream handlers can read `entry.id` / `entry.plasmid` without firing
   * another `loadVaultPlasmids` pass (an O(N) full-vault scan). Handlers such
   * as add-feature, edit-feature, nudge, delete-feature, duplicate-feature and
   * set-color would otherwise hit `loadVaultPlasmids` a second time on the
   * response path.
   *
   * Returns `null` when the plasmid is unresolved (caller emits 404). When
   * `entry` is null but `file` is non-null, the file exists but isn't a
   * recognized molbio plasmid — caller may still proceed using `file.path`.
   */
  private async resolveFileByNameOrPathWithEntry(
    name: string,
    url: URL,
  ): Promise<{ file: TFile; entry: IndexedVaultPlasmid | null } | null> {
    const resolved = await this.resolveIndexedPlasmid(name, url);
    if (!resolved) return null;
    const af = this.app.vault.getAbstractFileByPath(resolved.path);
    if (!(af instanceof TFile)) return null;
    return { file: af, entry: resolved };
  }

  private resolveFeatureIndex(
    plasmid: Plasmid,
    rawIndex: string,
    url: URL,
  ): number {
    const featureId = url.searchParams.get("featureId");
    if (featureId) {
      if (plasmid.multipart?.features.some(f => f.id === featureId) || featureId.startsWith("mbj_"))
        throw new BridgeHttpError(422, "READ_ONLY_MULTIPART", MULTIPART_TRANSFORM_REFUSAL);
      const matches = plasmid.features.flatMap((feature, index) => feature.id === featureId ? [index] : []);
      if (matches.length === 0) {
        throw new BridgeHttpError(
          404,
          "FEATURE_NOT_FOUND",
          `No feature found with id "${featureId}".`,
        );
      }
      if (matches.length === 1) return matches[0];
      // A duplicated id names no single row: honor the yamlIndex when it is
      // one of them, otherwise refuse rather than change the first match.
      const requested = parseStrictIntegerQuery(rawIndex);
      if (requested !== undefined && matches.includes(requested)) return requested;
      throw new BridgeHttpError(
        409,
        "DUPLICATE_FEATURE_ID",
        `Feature id "${featureId}" is on ${matches.length} features (yamlIndex ${matches.join(", ")}). ${requested !== undefined ? `yamlIndex ${requested} does not have this id. Choose one of those rows` : "Pass the yamlIndex of the one to change"}, or repair the ids with molbio_repair_duplicate_feature_ids.`,
        { featureId, yamlIndexes: matches },
      );
    }
    const yamlIndex = parseStrictIntegerQuery(rawIndex);
    if (yamlIndex === undefined || yamlIndex < 0) {
      throw new BridgeHttpError(400, "INVALID_INDEX", rawIndex === "by-id" ? "Pass featureId or yamlIndex." : "yamlIndex must be a non-negative integer.");
    }
    return yamlIndex;
  }

  /**
   * Re-resolve a feature inside a vault.process callback by
   * re-parsing the live `src` and matching against the identity we captured
   * outside the callback.
   *
   * Unique ids resolve directly. Duplicate ids and id-less features must match
   * the captured feature tuple exactly; otherwise we fail closed with 409
   * instead of applying a stale positional `yamlIndex` to the live source.
   *
   * Throws PlasmidBlockMissingError or PlasmidBlockParseError if the live
   * `src` no longer contains a parseable plasmid block (those translate to
   * HTTP 404/422 outside).
   */
  private resolveFeatureInCallback(
    src: string,
    filePath: string,
    expectedFeatureId: string | null,
    fallbackYamlIndex: number,
    expectedFeature?: Feature | null,
  ): { reparsed: Plasmid; yamlIndex: number } {
    const block = extractFirstPlasmidBlock(src);
    if (!block) throw new PlasmidBlockMissingError(filePath);
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) {
      throw new PlasmidBlockParseError(parsed.errors.map((e) => e.message).join("; "));
    }
    const reparsed = parsed.plasmid;
    if (expectedFeatureId) {
      const matches = reparsed.features
        .map((feature, yamlIndex) => ({ feature, yamlIndex }))
        .filter(({ feature }) => feature.id === expectedFeatureId);
      if (matches.length === 0) throw new FeatureMovedError(expectedFeatureId);
      if (expectedFeature) {
        const exactMatches = matches.filter(({ feature }) => featureMatchesForMutation(feature, expectedFeature));
        if (exactMatches.length === 1) return { reparsed, yamlIndex: exactMatches[0].yamlIndex };
        if (matches.length === 1) throw new FeatureMovedError(expectedFeatureId);
      }
      if (matches.length === 1) return { reparsed, yamlIndex: matches[0].yamlIndex };
      throw new FeatureMovedError(expectedFeatureId);
    }
    if (expectedFeature) {
      const matches = reparsed.features
        .map((feature, yamlIndex) => ({ feature, yamlIndex }))
        .filter(({ feature }) => featureMatchesForMutation(feature, expectedFeature));
      if (matches.length === 1) return { reparsed, yamlIndex: matches[0].yamlIndex };
      throw new FeatureMovedError(expectedFeature.name || `index ${fallbackYamlIndex}`);
    }
    if (fallbackYamlIndex < 0 || fallbackYamlIndex >= reparsed.features.length) {
      throw new FeatureNotFoundError(fallbackYamlIndex, reparsed.features.length);
    }
    return { reparsed, yamlIndex: fallbackYamlIndex };
  }

  /**
   * Translate sentinel errors thrown from inside vault.process
   * callbacks into the appropriate HTTP responses. Returns true if the error
   * was handled (caller should return immediately); false if it should
   * propagate to the global dispatcher.
   */
  private sendBridgeWriteErrorResponse(
    res: ServerResponse,
    err: unknown,
  ): boolean {
    if (err instanceof TeamInventoryAccessError) { sendError(res, 403, err.message, err.code); return true; }
    if (err instanceof BridgeHttpError) {
      sendJson(res, err.status, { error: err.message, code: err.code, ...(err.extras ?? {}) });
      return true;
    }
    if (err instanceof AtomicVaultTextConflictError) {
      sendError(res, 409, err.message, "REVISION_CONFLICT");
      return true;
    }
    if (err instanceof RevisionConflictError) {
      sendJson(res, 409, {
        error: err.message,
        code: "REVISION_CONFLICT",
        expectedRevision: err.expected,
        currentRevision: err.current,
        ...(err.source ? { source: err.source } : {}),
        ...(err.target ? { target: err.target } : {}),
      });
      return true;
    }
    if (err instanceof OperationRevisionRequiredError) {
      sendJson(res, 428, {
        error: err.message,
        code: err.code,
        target: err.target,
      });
      return true;
    }
    if (err instanceof OperationRevisionConflictError) {
      sendJson(res, 409, {
        error: err.message,
        code: err.code,
        expectedRevision: err.expectedRevision,
        currentRevision: err.currentRevision,
        target: err.target,
        ...(err.completedOutputs.length > 0 ? { completedOutputs: err.completedOutputs } : {}),
      });
      return true;
    }
    if (err instanceof FeatureNotFoundError) {
      sendError(res, 404, err.message, "NOT_FOUND");
      return true;
    }
    if (err instanceof FeatureMovedError) {
      sendError(res, 409, err.message, "FEATURE_MOVED");
      return true;
    }
    if (err instanceof PlasmidBlockMissingError) {
      sendError(res, 404, err.message, "NO_PLASMID_BLOCK");
      return true;
    }
    if (err instanceof PlasmidBlockParseError) {
      sendError(res, 422, err.message, "PARSE_ERROR");
      return true;
    }
    if (err instanceof PlasmidSourceDriftError) {
      sendError(res, 409, err.message, "SOURCE_DRIFT");
      return true;
    }
    if (err instanceof OperationRefusalError) {
      sendError(res, err.status, err.message, err.code);
      return true;
    }
    if (err instanceof DuplicateFeatureIdError) {
      sendJson(res, 409, { error: `${err.message}. Repair the feature IDs with molbio_repair_duplicate_feature_ids, then preview again.`, code: "DUPLICATE_FEATURE_ID", groups: err.groups });
      return true;
    }
    if (err instanceof InventoryStockOwnershipError) {
      sendJson(res, 409, { error: err.message, code: "STOCK_OWNERSHIP_UNVERIFIED", unreadablePaths: err.unreadablePaths });
      return true;
    }
    if (err instanceof InventoryStockConflictError) {
      sendJson(res, 409, { error: err.message, code: "STOCK_CONFLICT", field: err.field });
      return true;
    }
    return false;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Batch operation handlers
  // ──────────────────────────────────────────────────────────────────────────

  private normalizeBridgePlasmidSelector(value: unknown): BridgePlasmidSelector {
    if (typeof value === "string") return value;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new BridgeHttpError(400, "INVALID_SELECTOR", "Each plasmid must be a name string or an object containing path and/or id.");
    }
    const record = value as Record<string, unknown>;
    if (record["path"] !== undefined && typeof record["path"] !== "string") {
      throw new BridgeHttpError(400, "INVALID_SELECTOR", "Plasmid selector path must be a string.");
    }
    if (record["id"] !== undefined && typeof record["id"] !== "string") {
      throw new BridgeHttpError(400, "INVALID_SELECTOR", "Plasmid selector id must be a string.");
    }
    return {
      ...(typeof record["path"] === "string" ? { path: record["path"] } : {}),
      ...(typeof record["id"] === "string" ? { id: record["id"] } : {}),
    };
  }

  /** Resolve a batch against one generation-fenced vault snapshot. */
  private async resolvePlasmids(
    selectors: BridgePlasmidSelector[],
  ): Promise<{ resolved: NamedPlasmid[]; errors: string[]; unreadablePaths: string[] }> {
    const resolved: NamedPlasmid[] = [];
    const errors: string[] = [];
    const unreadablePaths = new Set<string>();
    const index = this.buildPlasmidIndex(await this.loadPlasmidSnapshot());

    for (const selector of selectors) {
      const entry = this.resolvePlasmidSelector(selector, index);
      if (!entry) {
        const problems = await this.unreadablePlasmids(selector, new Set(index.byPath.keys()));
        if (problems.length) {
          for (const problem of problems) { errors.push(problem.error); unreadablePaths.add(problem.path); }
          continue;
        }
        const label = typeof selector === "string"
          ? selector
          : selector.path ?? selector.id ?? "unknown selector";
        errors.push(`Not found: "${label}"`);
        continue;
      }
      resolved.push({ name: entry.plasmid.name || entry.name, plasmid: entry.plasmid });
    }

    return { resolved, errors, unreadablePaths: [...unreadablePaths] };
  }

  /** POST /batch/compare-maps — body: { plasmids: string[], enzymeSet?: "common"|"all" } */
  private async handleBatchCompareMaps(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawNames = b["plasmids"];
    if (!Array.isArray(rawNames) || rawNames.length === 0) {
      sendError(res, 400, '"plasmids" must be a non-empty array of plasmid names.', "INVALID_FIELD");
      return;
    }
    const selectors = rawNames.map((value) => this.normalizeBridgePlasmidSelector(value));

    const enzymeSelection = this.resolveBridgeEnzymeSelection({
      savedEnzymeSet: b["savedEnzymeSet"],
      enzymeSet: b["enzymeSet"],
      defaultBuiltIn: "common",
    });
    if (!enzymeSelection.ok) {
      sendError(res, enzymeSelection.status, enzymeSelection.message, enzymeSelection.code);
      return;
    }
    const { enzymes } = enzymeSelection;

    const { resolved, errors, unreadablePaths } = await this.resolvePlasmids(selectors);
    if (resolved.length === 0) {
      sendJson(res, unreadablePaths.length ? 422 : 404, { error: `No valid plasmids resolved. Errors: ${errors.join("; ")}`, code: unreadablePaths.length ? "PARSE_ERROR" : "NOT_FOUND", complete: false, unreadablePaths, errors });
      return;
    }
    const { totalSequenceBases } = namedPlasmidSequenceStats(resolved);
    try {
      assertBridgeBatchRestrictionBudget(
        resolved.length,
        totalSequenceBases,
        enzymes.length,
        "Batch restriction-map comparison",
      );
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }

    const result = compareRestrictionMaps(resolved, enzymes);
    sendJson(res, 200, {
      ...result,
      enzymeSet: enzymeSelection.source === "common" || enzymeSelection.source === "all" ? enzymeSelection.enzymeSet : undefined,
      ...(enzymeSelection.source === "saved" ? { savedEnzymeSet: enzymeSelection.enzymeSet } : {}),
      enzymeSelection: {
        source: enzymeSelection.source,
        ...(enzymeSelection.source === "saved" ? { savedEnzymeSet: enzymeSelection.enzymeSet } : { enzymeSet: enzymeSelection.enzymeSet }),
        enzymes: enzymeSelection.enzymeNames,
      },
      resolvedCount: resolved.length,
      complete: errors.length === 0,
      unreadablePaths,
      errors,
    });
  }

  /**
   * POST /batch/digest
   * Body: { plasmids: string[], enzymes: string[], methylationContext?, hostMethylation? }
   */
  private async handleBatchDigest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawNames = b["plasmids"];
    if (!Array.isArray(rawNames) || rawNames.length === 0) {
      sendError(res, 400, '"plasmids" must be a non-empty array of plasmid names.', "INVALID_FIELD");
      return;
    }
    const selectors = rawNames.map((value) => this.normalizeBridgePlasmidSelector(value));

    const rawEnzymes = b["enzymes"];
    if (rawEnzymes !== undefined && !Array.isArray(rawEnzymes)) {
      sendError(res, 400, '"enzymes" must be a non-empty array of enzyme names.', "INVALID_FIELD");
      return;
    }
    const enzymeSelection = this.resolveBridgeEnzymeSelection({
      enzymes: Array.isArray(rawEnzymes) ? rawEnzymes : undefined,
      savedEnzymeSet: b["savedEnzymeSet"],
      requireExplicitOrSaved: true,
    });
    if (!enzymeSelection.ok) {
      sendError(res, enzymeSelection.status, enzymeSelection.message, enzymeSelection.code);
      return;
    }
    const { enzymes } = enzymeSelection;
    const options = this.digestMethylationOptions(b);

    const { resolved, errors, unreadablePaths } = await this.resolvePlasmids(selectors);
    if (resolved.length === 0) {
      sendJson(res, unreadablePaths.length ? 422 : 404, { error: `No valid plasmids resolved. Errors: ${errors.join("; ")}`, code: unreadablePaths.length ? "PARSE_ERROR" : "NOT_FOUND", complete: false, unreadablePaths, errors });
      return;
    }
    const { totalSequenceBases } = namedPlasmidSequenceStats(resolved);
    try {
      assertBridgeBatchRestrictionBudget(
        resolved.length,
        totalSequenceBases,
        enzymes.length,
        "Batch digest restriction scan",
      );
      for (const entry of resolved) {
        if (!entry.plasmid.sequence) continue;
        const sites = findRestrictionSites(
          entry.plasmid.sequence,
          enzymes,
          entry.plasmid.topology,
          options,
        );
        assertBridgeDigestSiteBudget(sites.length);
      }
    } catch (err) {
      sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
      return;
    }

    const results = batchDigest(resolved, enzymes, options);
    const totalFragments = results.reduce((sum, result) => sum + result.fragments.length, 0);
    let responseBudget: BridgeDigestResponseBudget;
    try {
      responseBudget = assertBridgeBatchDigestResultBudget(totalSequenceBases, totalFragments);
    } catch (err) {
      sendError(res, 422, (err as Error).message, "RESULT_TOO_LARGE");
      return;
    }
    const safeResults = responseBudget.omitSequences
      ? results.map((result) => ({
        ...result,
        fragments: maybeOmitDigestFragmentSequences(result.fragments, true),
      }))
      : results;
    sendJson(res, 200, {
      results: safeResults,
      enzymeSelection: {
        source: enzymeSelection.source,
        ...(enzymeSelection.enzymeSet ? { savedEnzymeSet: enzymeSelection.enzymeSet } : {}),
        enzymes: enzymeSelection.enzymeNames,
      },
      ...options,
      resolvedCount: resolved.length,
      complete: errors.length === 0,
      unreadablePaths,
      errors,
      sequencesOmitted: responseBudget.omitSequences,
      ...(responseBudget.sequenceOmissionReason ? { sequenceOmissionReason: responseBudget.sequenceOmissionReason } : {}),
    });
  }

  /** POST /batch/find-site — body: { enzyme: string } */
  private async handleBatchFindSite(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawEnzyme = b["enzyme"];
    if (typeof rawEnzyme !== "string" || rawEnzyme.trim().length === 0) {
      sendError(res, 400, '"enzyme" must be a non-empty enzyme name string.', "INVALID_FIELD");
      return;
    }

    const enzyme = this.restrictionEnzymeResolver()(rawEnzyme.trim());
    if (!enzyme) {
      sendError(res, 400, `Unknown enzyme: "${rawEnzyme}"`, "UNKNOWN_ENZYME");
      return;
    }

    // Scan all plasmid notes in the vault through the generation-fenced
    // plasmid snapshot (the same cache every sibling /batch/* handler
    // resolves through) instead of re-reading + re-parsing every markdown
    // file on each request. Entries are mapped back into vault file order so
    // the response follows vault file order, and the
    // incremental budget guard applies.
    const snapshot = await this.loadPlasmidSnapshot();
    const byPath = new Map(snapshot.map((entry) => [entry.path, entry]));
    const allPlasmids: NamedPlasmid[] = [];
    let totalSequenceBases = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      const entry = byPath.get(file.path);
      if (!entry) continue;
      allPlasmids.push({
        name: entry.plasmid.name || entry.name,
        plasmid: entry.plasmid,
      });
      totalSequenceBases += entry.plasmid.sequence?.length ?? 0;
      try {
        assertBridgeVaultRestrictionBudget(allPlasmids.length, totalSequenceBases, 1);
      } catch (err) {
        sendError(res, 422, (err as Error).message, "ANALYSIS_TOO_LARGE");
        return;
      }
    }

    const found = findPlasmidsWithSite(allPlasmids, enzyme);
    const unreadable = await this.unreadablePlasmids(undefined, new Set(byPath.keys()));
    sendJson(res, 200, {
      enzyme: enzyme.name,
      recognition: enzyme.recognition,
      ...(enzyme.digestUnavailableReason ? { digestUnavailableReason: enzyme.digestUnavailableReason } : {}),
      plasmids: found,
      totalScanned: allPlasmids.length,
      complete: unreadable.length === 0,
      unreadablePaths: unreadable.map(problem => problem.path),
      errors: unreadable.map(problem => problem.error),
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /ligate — in-silico restriction ligation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /ligate
   *
   * Request body:
   * ```json
   * {
   *   "backbone": { "path": "pUC19.md", "enzymes": ["EcoRI", "BamHI"], "fragmentIndex": 0, "expectedRevision": "sha256:…" },
   *   "insert":   { "path": "pET-28a.md", "enzymes": ["EcoRI", "BamHI"], "fragmentIndex": 1, "expectedRevision": "sha256:…" },
   *   "outputName": "pUC19-insert-ligation",
   *   "insertOrientation": "auto"
   * }
   * ```
   *
   * Like the other cloning routes, the default is a source-bound preview: it
   * digests both reviewed notes (fragments sorted by length descending, as
   * simulateDigest returns them), ligates the selected fragments and returns a
   * single-use previewReceipt. `write:true` with that receipt saves the product.
   */
  private async handleLigate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.expectedRevisionForResponse(res)) {
      sendError(
        res,
        400,
        'POST /ligate accepts revisions inside both "backbone" and "insert"; remove the global If-Match header and pass backbone.expectedRevision and insert.expectedRevision separately.',
        "INVALID_REVISION_SCOPE",
      );
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    for (const label of ["backbone", "insert"] as const) {
      const spec = b[label];
      if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
        sendError(res, 400, `Field "${label}" must be an object with "plasmid", "enzymes", and "fragmentIndex".`, "INVALID_FIELD");
        return;
      }
    }

    const rawOutputName = b["outputName"];
    if (typeof rawOutputName !== "string" || rawOutputName.trim().length === 0) {
      sendError(res, 400, 'Field "outputName" is required and must be a non-empty string.', "INVALID_FIELD");
      return;
    }
    if (!sanitizeName(rawOutputName.trim())) {
      sendError(res, 400, 'Field "outputName" contains path-traversal characters.', "INVALID_NAME");
      return;
    }

    const insertOrientation = b.insertOrientation === undefined ? "auto" : b.insertOrientation;
    if (insertOrientation !== "auto" && insertOrientation !== "forward" && insertOrientation !== "reverse") {
      sendError(res, 400, 'insertOrientation must be "auto", "forward", or "reverse".', "INVALID_FIELD");
      return;
    }
    // Bind the effective default as well as explicit choices in receipts and
    // saved parameters. Commit uses exactly the product reviewed in preview.
    b.insertOrientation = insertOrientation;

    if (b.write === true) {
      await this.commitCloningPreview("ligation", b, res);
      return;
    }

    try {
      const sources: BridgeCloningSource[] = [];
      const digested: {
        label: "backbone" | "insert";
        snapshot: VaultPlasmidSourceSnapshot;
        fragment: import("./plasmid/digest").DigestFragment;
        methylationContext: DnaMethylationContext;
        warnings: string[];
      }[] = [];
      for (const label of ["backbone", "insert"] as const) {
        const spec = b[label] as Record<string, unknown>;
        const invalid = (message: string) => new BridgeHttpError(400, "INVALID_FIELD", message);
        const rawPlasmidName = spec["plasmid"];
        const targetUrl = exactTargetUrl(spec);
        const plasmidName = typeof rawPlasmidName === "string" ? rawPlasmidName.trim() : "";
        if (!plasmidName && !targetUrl.searchParams.has("path") && !targetUrl.searchParams.has("id")) {
          throw invalid(`${label} must include plasmid, path, or id.`);
        }
        const rawEnzymes = spec["enzymes"];
        if (!Array.isArray(rawEnzymes) || rawEnzymes.length === 0) {
          throw invalid(`${label}.enzymes must be a non-empty array of enzyme names.`);
        }
        let fragIdx = typeof spec["fragmentIndex"] === "number" ? spec["fragmentIndex"] : Number(spec["fragmentIndex"]);
        if (spec["endEnzymes"] === undefined && (!Number.isInteger(fragIdx) || fragIdx < 0)) {
          throw invalid(`${label}.fragmentIndex must be a non-negative integer.`);
        }
        const rawMethylationContext = spec["methylationContext"];
        if (
          rawMethylationContext !== undefined &&
          rawMethylationContext !== "unknown" &&
          rawMethylationContext !== "dam-methylated" &&
          rawMethylationContext !== "dam-unmethylated"
        ) {
          throw invalid(`${label}.methylationContext must be "unknown", "dam-methylated", or "dam-unmethylated".`);
        }
        const methylationContext: DnaMethylationContext =
          rawMethylationContext === undefined ? "unknown" : rawMethylationContext;

        const indexed = await this.resolveIndexedPlasmid(plasmidName, targetUrl);
        if (!indexed) throw invalid(`${label}: No plasmid note matched the supplied name/path/id target.`);
        // Each source is bound to the revision the agent read, as a person
        // reviews the note they ligate from.
        if (spec["expectedRevision"] === undefined) {
          throw new BridgeHttpError(
            428,
            "REVISION_REQUIRED",
            `${label}.expectedRevision is required. Read ${indexed.path} with GET /plasmids/:name (molbio_read_plasmid) and pass its revision.`,
            { target: { role: label, path: indexed.path } },
          );
        }
        const expectedRevision = typeof spec["expectedRevision"] === "string"
          ? normalizeVaultRevision(spec["expectedRevision"])
          : null;
        if (!expectedRevision) {
          throw new BridgeHttpError(
            400,
            "INVALID_REVISION",
            `${label}.expectedRevision must be one strong sha256:<64 hexadecimal> revision (quoted ETags are accepted; weak validators and wildcards are rejected).`,
          );
        }
        const snapshot = sources.find((source) => source.snapshot.path === indexed.path)?.snapshot
          ?? await this.captureCloningSource(indexed.path);
        if (snapshot.revision !== expectedRevision) {
          throw new RevisionConflictError(expectedRevision, snapshot.revision, label, {
            ...(snapshot.id ? { id: snapshot.id } : {}),
            name: snapshot.plasmid.name,
            path: snapshot.path,
          });
        }
        if (!snapshot.plasmid.sequence) {
          throw invalid(`${label}: Plasmid "${snapshot.plasmid.name}" has no sequence — digest simulation requires a sequence.`);
        }

        const enzymes = [];
        for (const ename of rawEnzymes) {
          if (typeof ename !== "string") throw invalid(`${label}.enzymes entries must be strings.`);
          const enz = this.restrictionEnzymeResolver()(ename);
          if (!enz) throw invalid(`${label}: Unknown enzyme "${ename}".`);
          enzymes.push(enz);
        }
        const plasmid = snapshot.plasmid;
        let digestResult;
        try {
          digestResult = simulateDigest(plasmid, { enzymes, methylationContext });
        } catch (err) {
          throw invalid(`${label}: Digest failed — ${(err as Error).message}`);
        }
        if (digestResult.excludedEnzymes.length > 0) throw invalid(`${label}: ${digestResult.warnings.join(" ")}`);
        if (spec.endEnzymes !== undefined) {
          const ends = spec.endEnzymes as Record<string, unknown>;
          if (!ends || typeof ends !== "object" || Array.isArray(ends)
            || Object.keys(ends).some((key) => !["fivePrime", "threePrime"].includes(key))
            || typeof ends.fivePrime !== "string" || typeof ends.threePrime !== "string") throw invalid(`${label}.endEnzymes requires fivePrime and threePrime enzyme names.`);
          const matches = digestResult.fragments.flatMap((fragment, index) =>
            fragment.endEnzymes?.fivePrime === ends.fivePrime && fragment.endEnzymes?.threePrime === ends.threePrime ? [index] : []);
          if (matches.length !== 1) throw invalid(`${label}.endEnzymes matched ${matches.length} fragments; use fragmentIndex to choose explicitly.`);
          if (spec.fragmentIndex !== undefined && fragIdx !== matches[0]) throw invalid(`${label}.fragmentIndex and endEnzymes select different fragments.`);
          fragIdx = matches[0];
        }
        if (fragIdx >= digestResult.fragments.length) {
          throw invalid(`${label}: fragmentIndex ${fragIdx} is out of range — digest produced ${digestResult.fragments.length} fragment(s).`);
        }
        sources.push({ role: label, snapshot });
        digested.push({ label, snapshot, fragment: digestResult.fragments[fragIdx], methylationContext, warnings: digestResult.warnings });
      }

      const [backbone, insert] = digested;
      const ligResult = ligate({
        backbone: backbone.fragment,
        insert: insert.fragment,
        backbonePlasmid: backbone.snapshot.plasmid,
        insertPlasmid: insert.snapshot.plasmid,
        outputName: rawOutputName.trim(),
        insertOrientation,
      });
      if (!ligResult.ok || !ligResult.plasmid) {
        throw new BridgeHttpError(422, "LIGATION_FAILED", `Ligation failed: ${ligResult.error ?? "incompatible ends"}`);
      }
      const problems = ligResult.problems ?? [];
      const result: Record<string, unknown> = {
        length: ligResult.plasmid.length,
        topology: ligResult.plasmid.topology,
        featureCount: plasmidFeatureCount(ligResult.plasmid),
        hasSequence: ligResult.plasmid.sequence != null,
        junctions: ligResult.junctions,
        // Ligation places the insert reversed when only that orientation
        // ligates; report which way round it went in.
        insertOrientation: ligResult.insertOrientation ?? "forward",
        methylationContexts: { backbone: backbone.methylationContext, insert: insert.methylationContext },
        sourceRevisions: { backbone: backbone.snapshot.revision, insert: insert.snapshot.revision },
        problems,
        warnings: [...digested.flatMap(({ label, warnings }) => warnings.map((warning) => `${label}: ${warning}`)), ...problems.map((problem) => problem.message)],
        pureLigationProvenance: ligResult.provenance ?? {
          backbone: { name: backbone.snapshot.plasmid.name, ...(backbone.snapshot.id ? { id: backbone.snapshot.id } : {}) },
          insert: { name: insert.snapshot.plasmid.name, ...(insert.snapshot.id ? { id: insert.snapshot.id } : {}) },
        },
      };
      await this.previewCloning("ligation", b, sources, result, ligResult.plasmid, res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      this.sendCloningError(res, err, "LIGATION_FAILED");
    }
  }

  /** Capture authoritative full-note bytes with the UI's stable identity/stat guard. */
  private async captureCloningSource(path: unknown): Promise<VaultPlasmidSourceSnapshot> {
    if (typeof path !== "string" || !path.trim() || path !== path.trim()
      || path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === ".")) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "Source path must be an exact vault-relative note path.");
    }
    return captureVaultPlasmidSource(this.app, path);
  }

  private cloningRegion(raw: unknown, plasmid: Plasmid): { start: number; end: number; strand: 1 | -1 } {
    assertNoMultipartTransform(plasmid);
    if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "region must contain inclusive 1-based start/end and optional strand (1 or -1).");
    }
    const region = (raw ?? { start: 1, end: plasmid.length }) as Record<string, unknown>;
    const { start, end } = region;
    const strand = region.strand ?? 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 1 || (end as number) < 1
      || (start as number) > plasmid.length || (end as number) > plasmid.length
      || (strand !== 1 && strand !== -1) || ((start as number) > (end as number) && plasmid.topology !== "circular")) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "region is outside the source or wraps a linear source; strand must be 1 or -1.");
    }
    return { start: start as number, end: end as number, strand };
  }

  private cloningRequest(body: Record<string, unknown>): Record<string, unknown> {
    const { write: _write, previewReceipt: _receipt, ...request } = body;
    return request;
  }

  private async previewCloning(
    operation: string, body: Record<string, unknown>, sources: BridgeCloningSource[],
    result: Record<string, unknown>, product: Plasmid | undefined, res: ServerResponse,
  ): Promise<void> {
    if (body.write !== undefined && typeof body.write !== "boolean") {
      throw new BridgeHttpError(400, "INVALID_FIELD", "write must be a boolean; use false to preview and true to commit.");
    }
    await assertVaultPlasmidSourcesCurrent(this.app, sources.map(({ snapshot }) => snapshot));
    const parentTargets = sources.map(({ role, snapshot, selectedRegion }) => ({
      role, path: snapshot.path, ...(snapshot.id ? { id: snapshot.id } : {}),
      name: snapshot.plasmid.name, revision: snapshot.revision, ...(selectedRegion ? { sourceStart: selectedRegion.start, sourceEnd: selectedRegion.end, sourceStrand: selectedRegion.strand } : {}),
    }));
    const unverifiedInput = operation === "gibson-assembly" && sources.length !== (body.fragments as unknown[]).length;
    const response: Record<string, unknown> = { ...result, parentTargets, inputVerification: unverifiedInput ? "unverified-supplied-fragments" : "source-bound", unverifiedInput };
    if (!product) {
      sendJson(res, 200, response);
      return;
    }
    if (body.outputName !== undefined && (typeof body.outputName !== "string" || !body.outputName.trim())) {
      throw new BridgeHttpError(400, "INVALID_FIELD", "outputName must be a non-empty string.");
    }
    const naming = generatedOutputName(this.app, (body.outputName) ?? product.name, {
      fallback: operation, folder: generatedOutputFolder(this.app, sources[0]?.snapshot.path),
    });
    const plannedProduct: Plasmid = { ...product, id: createMolBioId("mbp"), name: outputIdentityName(naming),
      features: product.features.map((feature) => ({ ...feature, id: createMolBioId("mbf") })) };
    // Allocate product identities once for the receipt's lifetime. Responses
    // must expose these same IDs, rather than the engine's inherited parent IDs.
    if (operation === "simulate-pcr") {
      const pcr = result as unknown as PcrResult;
      response.products = pcr.products.map((candidate, index) => index === (body.productIndex ?? 0)
        ? { ...candidate, features: plannedProduct.features } : candidate);
    } else if (operation === "gibson-assembly") {
      response.plasmid = plannedProduct;
    } else if (operation === "gateway-reaction") {
      response.product = plannedProduct;
    } else if (operation === "ligation" || operation === "site-directed-mutagenesis") {
      response.plasmid = plannedProduct;
    }
    const plan: BridgeCloningPlan = {
      operation, request: this.cloningRequest(body), sources, parentTargets, outputPath: naming.filePath,
      product: plannedProduct,
      result: response, expiresAt: Date.now() + 10 * 60 * 1000,
      ...(operation === "ligation" ? { enzymeFingerprint: this.ligationEnzymeFingerprint(body) } : {}),
    };
    const receipt = writePreviewReceiptRegistryFor(this.app.vault).issue(operation, {
      request: plan.request, parentTargets, outputPath: plan.outputPath,
    });
    for (const [token, old] of this.cloningPreviews) {
      if (old.expiresAt <= Date.now()) this.cloningPreviews.delete(token);
    }
    while (this.cloningPreviews.size >= 256) this.cloningPreviews.delete(this.cloningPreviews.keys().next().value!);
    this.cloningPreviews.set(receipt.token, plan);
    sendJson(res, 200, { ...response, previewOnly: true,
      output: { path: plan.outputPath, id: plan.product.id, name: plan.product.name }, previewReceipt: receipt });
  }

  private async commitCloningPreview(operation: string, body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    try {
      if (!this.allowWrites) throw new BridgeHttpError(403, "WRITES_DISABLED", "Bridge writes are disabled.");
      const receipt = body.previewReceipt as { token?: string } | undefined;
      const plan = receipt?.token ? this.cloningPreviews.get(receipt.token) : undefined;
      if (!plan || plan.operation !== operation) {
        throw new WritePreviewReceiptError(receipt ? "PREVIEW_RECEIPT_STALE" : "PREVIEW_RECEIPT_REQUIRED", "Preview this cloning request, review its result, then commit with the returned single-use receipt.");
      }
      const keys = [...plan.sources.map(({ snapshot }) => snapshot.path),
        ...HttpBridge.parentVaultFolders(plan.outputPath), plan.outputPath].map(vaultPathLockKey);
      // As digest does, hold the settings lock and refuse a receipt whose enzymes were redefined.
      await this.withSharedVaultPathLocks(plan.enzymeFingerprint ? ["bridge:settings:restriction-config", ...keys] : keys, async () => {
        if (plan.enzymeFingerprint && this.ligationEnzymeFingerprint(plan.request) !== plan.enzymeFingerprint) {
          throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", "An enzyme in this ligation was redefined after the preview. Preview again.");
        }
        writePreviewReceiptRegistryFor(this.app.vault).consume(body.previewReceipt, operation, {
          request: this.cloningRequest(body), parentTargets: plan.parentTargets, outputPath: plan.outputPath,
        }, operation);
        this.cloningPreviews.delete(receipt!.token!);
        if (this.app.vault.getAbstractFileByPath(plan.outputPath)) {
          throw new BridgeHttpError(409, "OUTPUT_CHANGED", `Preview output path is now occupied: ${plan.outputPath}. Preview again.`, { target: { path: plan.outputPath } });
        }
        // This guard runs inside the source/output lease immediately before create.
        for (const { snapshot } of plan.sources) if (operation !== "simulate-pcr") assertNoMultipartTransform(snapshot.plasmid);
        assertNoMultipartTransform(plan.product);
        await assertVaultPlasmidSourcesCurrent(this.app, plan.sources.map(({ snapshot }) => snapshot));
        plan.parentTargets = plan.sources.map(({ role, snapshot, selectedRegion }) => ({
          role, path: snapshot.path, ...(snapshot.id ? { id: snapshot.id } : {}),
          name: snapshot.plasmid.name, revision: snapshot.revision,
          ...(selectedRegion ? { sourceStart: selectedRegion.start, sourceEnd: selectedRegion.end, sourceStrand: selectedRegion.strand } : {}),
        }));
        plan.result.parentTargets = plan.parentTargets;
        const parentPaths = [...new Set(plan.sources.map(({ snapshot }) => snapshot.path))];
        const note = buildCloningProductNote(plan.product, {
          mode: "created", source: operation, timestamp: localDate(),
          sourceNoteName: parentPaths[0], parentNoteNames: parentPaths,
          sourcePrivate: plan.sources.some(({ snapshot }) => snapshot.isPrivate),
          extraFrontmatter: {
            "molbio-parent-ids": [...new Set(plan.sources.flatMap(({ snapshot }) => snapshot.id ? [snapshot.id] : []))],
            "molbio-source-revisions": plan.parentTargets,
            "molbio-input-sources": plan.parentTargets,
            "molbio-operation-parameters": operation === "ligation"
              ? { ...plan.request, resolvedInsertOrientation: plan.result.insertOrientation } : plan.request,
            "molbio-operation-by": bridgeActorForResponse(res),
            "molbio-unverified-input": plan.result.unverifiedInput === true,
          },
          aboutNotes: plan.result.unverifiedInput ? ["Contains unverified supplied fragments; only listed source notes have revision-checked ancestry."] : [],
        });
        const pendingMutation = responseMutationContexts.get(res);
        if (pendingMutation) pendingMutation.parents = plan.sources.map(({ snapshot }) => ({ path: snapshot.path, revision: snapshot.revision }));
        await this.prepareAgentTextWrite(res, plan.outputPath, undefined, note);
        await ensureGeneratedOutputFolder(this.app, plan.outputPath.split("/").slice(0, -1).join("/"));
        await assertVaultPlasmidSourcesCurrent(this.app, plan.sources.map(({ snapshot }) => snapshot));
        const created = await this.app.vault.create(plan.outputPath, note);
        let outputRevision: VaultRevision | undefined;
        try {
          // Parent writers outside the bridge do not share our lease. Cancel
          // this exact new note if biology changed while create was awaited.
          await assertVaultPlasmidSourcesCurrent(this.app, plan.sources.map(({ snapshot }) => snapshot));
          const expectedSource = await promoteCloningProductPrivacy(this.app, created, plan.outputPath, note,
            plan.sources.some(({ snapshot }) => snapshot.isPrivate));
          await this.recordBridgeCloningActivity(created, operation, plan.parentTargets, plan.product, res, plan.request,
            plan.sources.map(({ snapshot }) => captureResultSourceRevision(snapshot.path, snapshot.plasmid)),
            (source) => { outputRevision = computeVaultRevision(source); },
            { path: plan.outputPath, source: expectedSource });
        } catch (error) {
          try { await flagStaleCloningProduct(this.app, created, plan.outputPath, note, error,
            await cloningPrivacyOnCancellation(this.app, plan.sources.map(({ snapshot }) => snapshot))); }
          finally {
            const mutation = responseMutationContexts.get(res);
            if (mutation) {
              mutation.didMutate = false;
              mutation.targets = [];
              mutation.targetByPath = undefined;
            }
          }
        }
        const mutation = responseMutationContexts.get(res);
        // Parents keep their bytes, so a pending receipt on them stays valid;
        // the product's parent links and the agent ledger carry the lineage.
        if (mutation) {
          mutation.parents = plan.sources.map(({ snapshot }) => ({ path: snapshot.path, revision: snapshot.revision }));
          if (operation === "ligation") mutation.summary = `Created ${plan.product.name} by ligation`;
        }
        const revision = await this.confirmCommittedNote(res, plan.outputPath, created, outputRevision);
        const output = { path: plan.outputPath, id: plan.product.id, name: plan.product.name, revision };
        // Ligation keeps the identity and provenance fields its direct save returned.
        const ligation = operation === "ligation" ? {
          id: output.id, name: output.name, target: output, parents: plan.parentTargets,
          touchedFeatureIds: plan.product.features.map((feature) => feature.id).filter(Boolean),
          provenance: { operation, action: operation, status: "succeeded", by: bridgeActorForResponse(res),
            inputs: plan.parentTargets, output, sourceRevisions: plan.result.sourceRevisions,
            insertOrientation: plan.result.insertOrientation, requestedInsertOrientation: plan.request.insertOrientation },
        } : {};
        sendJson(res, 201, { ...plan.result, ...ligation, previewOnly: false, saved: true, path: plan.outputPath, revision, output });
      });
    } catch (err) {
      this.sendCloningError(res, err, "CLONING_SAVE_FAILED");
    }
  }

  private async recordBridgeCloningActivity(
    file: TFile, operation: string, parents: Record<string, unknown>[], product: Plasmid, res: ServerResponse,
    request: Record<string, unknown> = {}, sourceRevisions: readonly ResultSourceRevision[] = [],
    onSaved?: (source: string) => void,
    expectedOutput?: { path: string; source: string },
  ): Promise<void> {
    const operationId = operation === "simulate-pcr" ? "pcr" : operation === "gateway-reaction" ? `gateway-${String(request.reaction).toLowerCase()}` : operation === "gibson-assembly" ? "gibson" : operation === "ligation" ? "ligation" : operation === "site-directed-mutagenesis" ? "sdm" : "golden-gate";
    const parentPaths = [...new Set(parents.map((parent) => String(parent.path)))];
    // Scientific revisions come from the exact reviewed snapshots. Whole-note
    // CAS revisions on parentTargets are not interchangeable with these hashes.
    const logged = await logBridgeActivity(res, this.app, file, operationId === "pcr" ? "pcr-product" : operationId === "ligation" ? "ligation" : operationId === "sdm" ? "create-plasmid" : "assembly",
      `${operationId} → ${product.name} (${product.length.toLocaleString()} bp)`, bridgeActorForResponse(res), {
        operationId, actorClient: bridgeActorForResponse(res), parentNoteIds: [...new Set(parents.map((parent) => String(parent.id ?? parent.path)))],
        parentPaths, sourceRevisions: [...sourceRevisions], sourceRevision: sourceRevisions[0],
        inputReferences: parentPaths, outputNotePath: file.path,
        resultStatus: "succeeded", displayName: product.name, productSize: product.length,
      }, undefined, { onSaved, ...(expectedOutput ? { beforeWrite: async (source: string) => {
        if (source !== expectedOutput.source || file.path !== expectedOutput.path
          || this.app.vault.getAbstractFileByPath(expectedOutput.path) !== file) {
          throw new Error("The output changed before Activity could be saved.");
        }
      } } : {}) });
    if (!logged) throw new Error("Cloning activity could not be saved. Preview again and retry.");
  }

  private sendPartialCloningCommit(res: ServerResponse, err: CreatedOutputPartialCommitError): void {
    for (const target of err.targets) markResponseMutationCommitted(res, target.path);
    sendJson(res, 200, { ok: false, completed: false, outcome: "PARTIAL_COMMIT",
      code: "PARTIAL_COMMIT", retrySafe: false, nonRetryable: true,
      error: err.message, targets: err.targets });
  }

  private sendCloningError(res: ServerResponse, err: unknown, fallback: string): void {
    if (err instanceof StaleCloningProductError) {
      sendJson(res, 409, { code: err.code, error: err.message, sourcePath: err.sourcePath,
        productPath: err.productPath, staleFlagged: err.flagged });
    } else if (err instanceof CreatedOutputPartialCommitError) {
      this.sendPartialCloningCommit(res, err);
    } else if (err instanceof VaultPlasmidSourceChangedError) {
      sendJson(res, 409, { code: "SOURCE_CHANGED", error: err.message, sourcePath: err.path,
        target: { path: err.path }, expectedRevision: err.expectedRevision, currentRevision: err.currentRevision });
    } else if (err instanceof BridgeHttpError) {
      sendJson(res, err.status, { code: err.code, error: err.message, ...err.extras });
    } else if (err instanceof WritePreviewReceiptError) {
      sendError(res, err.status, err.message, err.code);
    } else {
      sendError(res, 422, err instanceof Error ? err.message : String(err), fallback);
    }
  }

  private async handleGatewayReaction(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text: string;
    try { text = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendInvalidJson(res); return; }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendInvalidBody(res); return;
    }
    const b = body as Record<string, unknown>;
    if (b.write === true) { await this.commitCloningPreview("gateway-reaction", b, res); return; }
    try {
      if (b.reaction !== "BP" && b.reaction !== "LR") {
        throw new BridgeHttpError(400, "INVALID_FIELD", 'reaction must be "BP" or "LR".');
      }
      const donor = await this.captureCloningSource(b.donorPath);
      const destination = await this.captureCloningSource(b.destinationPath);
      if (donor.plasmid.length + destination.plasmid.length > MAX_BRIDGE_ASSEMBLY_TOTAL_BASES) {
        throw new BridgeHttpError(422, "GATEWAY_FAILED", `Gateway inputs exceed the ${MAX_BRIDGE_ASSEMBLY_TOTAL_BASES}-bp bridge assembly budget.`);
      }
      const result = b.reaction === "BP" ? bpReaction(donor.plasmid, destination.plasmid) : lrReaction(donor.plasmid, destination.plasmid);
      await this.previewCloning("gateway-reaction", b, [
        { role: b.reaction === "BP" ? "donor" : "entry", snapshot: donor },
        { role: b.reaction === "BP" ? "destination" : "expression", snapshot: destination },
      ], result as unknown as Record<string, unknown>, result.ok ? result.product : undefined, res);
    } catch (err) { this.sendCloningError(res, err, "GATEWAY_FAILED"); }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /gibson-assembly — Gibson / Golden Gate assembly
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /gibson-assembly
   * Body: { fragments: [{ name?, sequence, features?, reverseComplement? }], mode?: "gibson"|"goldengate",
   *         minOverlap?, maxOverlap?, overhangLength?, backboneIndex? }
   * Each fragment sequence is its top strand, 5'→3', in assembly order. In
   * "goldengate" mode a fragment's last overhangLength bases must equal the
   * next fragment's first overhangLength bases (the shared fusion site, kept
   * once in the product); the downstream site is not reverse-complemented.
   * A Gibson product is numbered from its backbone as the dialog does: the one
   * circular source (or fragments[backboneIndex]) read forward, so its base 1
   * is product base 1. With no single backbone, fragment 1 starts the product.
   * Defaults to analysis preview; write:true commits only with its receipt.
   */
  private async handleGibsonAssembly(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawFragments = b["fragments"];
    if (!Array.isArray(rawFragments) || rawFragments.length === 0) {
      sendError(res, 400, '"fragments" must be a non-empty array.', "INVALID_FIELD");
      return;
    }

    if (b.write === true) {
      await this.commitCloningPreview("gibson-assembly", b, res);
      return;
    }
    try {
      if (rawFragments.length < 2 || rawFragments.length > MAX_BRIDGE_ASSEMBLY_FRAGMENTS) {
        throw new BridgeHttpError(422, "ASSEMBLY_FAILED", `Assembly requires 2..${MAX_BRIDGE_ASSEMBLY_FRAGMENTS} fragments.`);
      }
      const backboneIndex = b.backboneIndex;
      if (backboneIndex !== undefined && (!Number.isSafeInteger(backboneIndex) || (backboneIndex as number) < 0 || (backboneIndex as number) >= rawFragments.length)) {
        throw new BridgeHttpError(400, "INVALID_FIELD", `backboneIndex must be a fragment index from 0 to ${rawFragments.length - 1}.`);
      }
      const sources: BridgeCloningSource[] = [];
      const materialized = [];
      // Per fragment, the provenance the dialog's role rule reads. A fragment
      // given as a sequence has none, and none is ever a PCR product.
      const provenance: GibsonFragmentNamingProvenance[] = [];
      for (const [index, raw] of rawFragments.entries()) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new BridgeHttpError(400, "INVALID_FIELD", `fragments[${index}] must be an object.`);
        }
        const spec = raw as Record<string, unknown>;
        const source: GibsonFragmentNamingProvenance = { isPcrProduct: false };
        if (index === backboneIndex) source.assemblyRole = "backbone";
        provenance.push(source);
        if (spec.path !== undefined) {
          if (spec.sequence !== undefined || spec.features !== undefined) {
            throw new BridgeHttpError(400, "INVALID_FIELD", "Source fragments use path + region; do not supply sequence or features as well.");
          }
          const snapshot = sources.find((source) => source.snapshot.path === spec.path)?.snapshot ?? await this.captureCloningSource(spec.path);
          const region = this.cloningRegion(spec.region, snapshot.plasmid);
          const regionLength = region.start <= region.end ? region.end - region.start + 1 : snapshot.plasmid.length - region.start + 1 + region.end;
          if (regionLength > MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES) {
            throw new BridgeHttpError(422, "ASSEMBLY_FAILED", `Source fragment exceeds ${MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES} bp: ${snapshot.path}. Select a smaller region.`);
          }
          const sequence = extractRange(snapshot.plasmid, region.start, region.end, region.strand);
          if (!sequence) throw new BridgeHttpError(422, "NO_SEQUENCE", `No sequence in ${snapshot.path}.`);
          sources.push({ role: `fragment-${index + 1}`, snapshot, selectedRegion: region });
          source.sourceTopology = snapshot.plasmid.topology;
          source.sourceSequence = snapshot.plasmid.sequence;
          source.region = spec.region === undefined ? { kind: "full-note" } : { kind: "range", start: region.start, end: region.end };
          source.orientation = region.strand === 1 && spec.reverseComplement !== true ? "forward" : "reverse-complement";
          // Remap features with the same pure extraction used by cloning tools.
          const topSequence = extractRange(snapshot.plasmid, region.start, region.end, 1)!;
          const fragment: Plasmid = { name: snapshot.plasmid.name, length: sequence.length,
            topology: "linear", sequence: topSequence, features: clipFeaturesToDigestFragment(snapshot.plasmid.features, {
              start: region.start, end: region.end, length: sequence.length, topology: "linear", sequence: topSequence,
              endEnzymes: { fivePrime: null, threePrime: null }, endDetails: { fivePrime: null, threePrime: null },
            }, snapshot.plasmid.length, `${snapshot.path}:${snapshot.revision}`) };
          if (region.strand === -1) fragment.features = reverseComplementPlasmid(fragment).features;
          materialized.push({ name: spec.name ?? snapshot.plasmid.name, sequence, features: fragment.features, reverseComplement: spec.reverseComplement });
        } else {
          materialized.push(spec);
        }
      }
      const { fragments, options } = normalizeBridgeAssemblyInput(materialized, b);
      // The dialog's numbering rule, from the same helper: backbone base 1 leads.
      const origin = options.mode === "goldengate" ? undefined : gibsonBackboneOrigin(fragments, provenance);
      const result = assembleFragments(fragments, origin ? { ...options, origin } : options);
      // Name the numbering when it moved, so an agent can tell why base 1 is not fragment 1.
      await this.previewCloning("gibson-assembly", b, sources, { ...result, ...(origin && result.ok ? { origin } : {}) } as unknown as Record<string, unknown>, result.ok ? result.plasmid : undefined, res);
    } catch (err) {
      this.sendCloningError(res, err, "ASSEMBLY_FAILED");
    }
  }

  /**
   * POST /site-directed-mutagenesis
   * Exact path/id + expectedRevision and one dialog-compatible mutation.
   * Default previews; write:true saves only the receipt's reviewed mutant.
   */
  private async handleSiteDirectedMutagenesis(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let text: string;
    try { text = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    let body: unknown;
    try { body = JSON.parse(text); } catch { sendInvalidJson(res); return; }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendInvalidBody(res); return;
    }
    const b = body as Record<string, unknown>;
    try {
      const allowed = new Set(["path", "id", "expectedRevision", "mutation", "outputName", "write", "previewReceipt"]);
      const unknown = Object.keys(b).find((key) => !allowed.has(key));
      if (unknown) throw new BridgeHttpError(400, "INVALID_FIELD", `Unknown field "${unknown}" for site-directed mutagenesis.`);
      if (b.write === true) { await this.commitCloningPreview("site-directed-mutagenesis", b, res); return; }
      const targetUrl = exactTargetUrl(b);
      if (!targetUrl.searchParams.has("path") && !targetUrl.searchParams.has("id")) {
        throw new BridgeHttpError(400, "INVALID_FIELD", "Provide the exact template path or id.");
      }
      const indexed = await this.resolveIndexedPlasmid("", targetUrl);
      if (!indexed) throw new BridgeHttpError(404, "NOT_FOUND", "No plasmid note matched the supplied template path/id.");
      if (b.expectedRevision === undefined) {
        throw new BridgeHttpError(428, "REVISION_REQUIRED", "Read the template with molbio_read_plasmid and pass its expectedRevision.");
      }
      const expected = typeof b.expectedRevision === "string" ? normalizeVaultRevision(b.expectedRevision) : null;
      if (!expected) throw new BridgeHttpError(400, "INVALID_REVISION", "expectedRevision must be one strong sha256 revision from the template read.");
      const snapshot = await this.captureCloningSource(indexed.path);
      if (snapshot.revision !== expected) {
        throw new RevisionConflictError(expected, snapshot.revision, "source", {
          path: snapshot.path, name: snapshot.plasmid.name, ...(snapshot.id ? { id: snapshot.id } : {}),
        });
      }
      assertNoMultipartTransform(snapshot.plasmid);
      const raw = b.mutation;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new BridgeHttpError(400, "INVALID_FIELD", "mutation must describe one point, replace, insert, or delete edit.");
      }
      const m = raw as Record<string, unknown>;
      const fields = m.kind === "point" ? ["kind", "position", "newBase"]
        : m.kind === "replace" ? ["kind", "position", "newCodon"]
          : m.kind === "insert" ? ["kind", "position", "insertion"]
            : m.kind === "delete" ? ["kind", "start", "end"] : [];
      if (!fields.length || fields.some((key) => m[key] === undefined) || Object.keys(m).some((key) => !fields.includes(key))
        || (m.kind === "point" && (typeof m.newBase !== "string" || !/^[ACGT]$/i.test(m.newBase)))
        || (m.kind === "replace" && (typeof m.newCodon !== "string" || !/^[ACGT]{3}$/i.test(m.newCodon)))
        || (m.kind === "insert" && (typeof m.insertion !== "string" || !/^[ACGT]{1,20}$/i.test(m.insertion)))) {
        throw new BridgeHttpError(400, "INVALID_FIELD", "Use one SDM edit with resolved A/C/G/T bases and the fields for its kind.");
      }
      // Both paths use the dialog's mutagenic-primer Tm equation, flank/clamp rules,
      // warnings and circular feature remapping; no independent SDM engine.
      const primers = designSdmPrimers(snapshot.plasmid, m as unknown as SdmMode);
      const mutation = primers.mutation;
      const product = applySdmMutation(snapshot.plasmid, mutation, `${snapshot.plasmid.name} ${primers.label}`);
      const start = mutation.kind === "delete" ? mutation.start : mutation.position;
      const sourceEnd = mutation.kind === "delete" ? mutation.end : start + (mutation.kind === "replace" ? 2 : 0);
      const changedCoordinates = {
        template: mutation.kind === "insert" ? null : { start, end: sourceEnd },
        product: mutation.kind === "delete" ? null : mutation.kind === "insert"
          ? { start: start + 1, end: start + mutation.insertion.length } : { start, end: sourceEnd },
        ...(mutation.kind === "insert" ? { afterPosition: start } : {}),
      };
      await this.previewCloning("site-directed-mutagenesis", b, [{ role: "template", snapshot }], {
        primers, mutation, changedCoordinates, warnings: primers.warnings, plasmid: product,
      }, product, res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      this.sendCloningError(res, err, "SDM_FAILED");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /simulate-pcr — PCR simulation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /simulate-pcr
   * Body: { template: string (plasmid name), forwardPrimer: string,
   *         reversePrimer: string, maxMismatches?: number }
   * Defaults to source-bound preview; write:true saves the selected product.
   */
  private async handleSimulatePcr(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    if (b.write === true) {
      await this.commitCloningPreview("simulate-pcr", b, res);
      return;
    }
    const rawTemplate = b["template"];
    const templateUrl = exactTargetUrl(b, ["templatePath", "path"], ["templateId", "id"]);
    const hasExactTemplate = templateUrl.searchParams.has("path") || templateUrl.searchParams.has("id");
    if (
      (typeof rawTemplate !== "string" || rawTemplate.trim().length === 0) &&
      !hasExactTemplate
    ) {
      sendError(res, 400, 'Provide "template", "templatePath", or "templateId".', "INVALID_FIELD");
      return;
    }
    const forwardPrimer = b["forwardPrimer"];
    if (typeof forwardPrimer !== "string" || forwardPrimer.trim().length === 0) {
      sendError(res, 400, '"forwardPrimer" must be a non-empty string.', "INVALID_FIELD");
      return;
    }
    const reversePrimer = b["reversePrimer"];
    if (typeof reversePrimer !== "string" || reversePrimer.trim().length === 0) {
      sendError(res, 400, '"reversePrimer" must be a non-empty string.', "INVALID_FIELD");
      return;
    }

    const templateName =
      typeof rawTemplate === "string" && rawTemplate.trim()
        ? sanitizeName(rawTemplate.trim())
        : "";
    if (typeof rawTemplate === "string" && rawTemplate.trim() && !templateName) {
      sendError(res, 400, "Invalid template name: contains path-traversal characters.", "INVALID_NAME");
      return;
    }

    const file = await this.resolveFileByNameOrPath(templateName || "", templateUrl);
    if (!file) {
      sendError(res, 404, "No plasmid note matched the supplied template name/path/id.", "NOT_FOUND");
      return;
    }

    let snapshot: VaultPlasmidSourceSnapshot;
    try {
      snapshot = await this.captureCloningSource(file.path);
    } catch (err) {
      this.sendCloningError(res, err, "PCR_FAILED");
      return;
    }
    const plasmid = snapshot.plasmid;
    if (!plasmid.sequence) {
      sendError(res, 400, "Plasmid has no sequence attached.", "NO_SEQUENCE");
      return;
    }

    try {
      const guarded = normalizeBridgePcrInput(plasmid, forwardPrimer, reversePrimer, b["maxMismatches"]);
      const pcrInput: PcrInput = {
        forwardPrimer: guarded.forwardPrimer,
        reversePrimer: guarded.reversePrimer,
        template: {
          ...plasmid,
          sequence: guarded.templateSequence,
          length: guarded.templateSequence.length,
        },
        maxMismatches: guarded.maxMismatches,
      };
      const result = simulatePcr(pcrInput);
      const productIndex = b.productIndex === undefined ? 0 : b.productIndex;
      if (!Number.isInteger(productIndex) || (productIndex as number) < 0) {
        throw new BridgeHttpError(400, "INVALID_FIELD", "productIndex must be a non-negative integer.");
      }
      const product = result.products[productIndex as number];
      if (result.ok && !product) throw new BridgeHttpError(400, "INVALID_FIELD", "productIndex does not identify a returned PCR product.");
      await this.previewCloning("simulate-pcr", b, [{ role: "template", snapshot }],
        result as unknown as Record<string, unknown>, product ? {
          name: "PCR product", length: product.length, topology: "linear",
          features: product.features, sequence: product.sequence,
        } : undefined, res);

    } catch (err) {
      this.sendCloningError(res, err, "PCR_FAILED");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /optimize-codons — codon optimization
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /optimize-codons
   * Body: { sequence: string, organism: string, avoidRare?: boolean,
   *         optimizer?: string, preset?: string, candidateCount?: number,
   *         seed?: string, candidates?: string[] }
   *    OR { plasmid: string, featureIndex: number, organism: string, avoidRare?: boolean,
   *         optimizer?: string, preset?: string, candidateCount?: number, seed?: string }
   * Analysis-only — does not mutate the vault.
   */
  private async handleOptimizeCodons(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawOrganism = b["organism"];
    if (typeof rawOrganism !== "string" || rawOrganism.trim().length === 0) {
      sendError(res, 400, '"organism" is required and must be a non-empty string.', "INVALID_FIELD");
      return;
    }

    const hasRawSequence = b["sequence"] !== undefined;
    const hasPlasmidSource =
      b["plasmid"] !== undefined ||
      b["path"] !== undefined ||
      b["id"] !== undefined ||
      b["featureIndex"] !== undefined;
    if (hasRawSequence && hasPlasmidSource) {
      sendError(res, 400, 'Provide either "sequence" or "plasmid"+"featureIndex", not both.', "INVALID_FIELD");
      return;
    }

    let sequence: string;
    let featureInput: ReturnType<typeof codonOptimizationInput> | undefined;

    if (hasPlasmidSource) {
      // Plasmid + feature index mode
      const rawPlasmidName = b["plasmid"];
      const targetUrl = exactTargetUrl(b);
      const hasExactTarget = targetUrl.searchParams.has("path") || targetUrl.searchParams.has("id");
      if (
        (typeof rawPlasmidName !== "string" || rawPlasmidName.trim().length === 0) &&
        !hasExactTarget
      ) {
        sendError(res, 400, 'Provide "plasmid", "path", or "id".', "INVALID_FIELD");
        return;
      }
      const featureIndex = Number(b["featureIndex"]);
      if (!Number.isInteger(featureIndex) || featureIndex < 0) {
        sendError(res, 400, '"featureIndex" must be a non-negative integer.', "INVALID_FIELD");
        return;
      }

      const plasmidName =
        typeof rawPlasmidName === "string" && rawPlasmidName.trim()
          ? sanitizeName(rawPlasmidName.trim())
          : "";
      if (typeof rawPlasmidName === "string" && rawPlasmidName.trim() && !plasmidName) {
        sendError(res, 400, "Invalid plasmid name: contains path-traversal characters.", "INVALID_NAME");
        return;
      }
      const file = await this.resolveFileByNameOrPath(plasmidName || "", targetUrl);
      if (!file) {
        sendError(res, 404, "No plasmid note matched the supplied name/path/id.", "NOT_FOUND");
        return;
      }
      const content = await this.app.vault.read(file);
      const block = extractFirstPlasmidBlock(content);
      if (!block) {
        sendNoPlasmidBlock(res, file.path);
        return;
      }
      const parseResult = parsePlasmidBlock(block);
      if (!parseResult.ok) {
        sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
        return;
      }
      const { plasmid } = parseResult;
      if (!plasmid.sequence) {
        sendError(res, 400, "Plasmid has no sequence attached.", "NO_SEQUENCE");
        return;
      }
      if (featureIndex >= plasmid.features.length) {
        sendError(res, 404, `Feature index ${featureIndex} not found (plasmid has ${plasmid.features.length} features).`, "NOT_FOUND");
        return;
      }
      const feat = plasmid.features[featureIndex];
      // Bound the full span before extracting or translating the annotation.
      const span = feat.end - feat.start + 1 + (feat.start > feat.end ? plasmid.length : 0);
      if (span > MAX_BRIDGE_CODON_OPTIMIZE_BASES) {
        sendError(res, 422, `Codon optimization failed: Codon optimization sequence is too long (${span} bp; max ${MAX_BRIDGE_CODON_OPTIMIZE_BASES} bp).`, "OPTIMIZATION_FAILED");
        return;
      }
      try {
        featureInput = codonOptimizationInput(plasmid, feat);
        assertBridgeCodonOptimizeBudget(featureInput.translation.sequence);
        sequence = featureInput.coding;
      } catch (err) {
        sendError(res, 422, (err as Error).message, "INVALID_CDS");
        return;
      }
    } else if (hasRawSequence) {
      // Raw sequence mode
      if (typeof b["sequence"] !== "string" || (b["sequence"]).trim().length === 0) {
        sendError(res, 400, '"sequence" must be a non-empty string.', "INVALID_FIELD");
        return;
      }
      sequence = (b["sequence"]).trim();
    } else {
      sendError(res, 400, 'Either "sequence" or "plasmid"+"featureIndex" is required.', "INVALID_FIELD");
      return;
    }

    try {
      sequence = assertBridgeCodonOptimizeBudget(sequence);
      const codonOptions: CodonOptimizeOptions = { organism: rawOrganism.trim() };
      if (typeof b["avoidRare"] === "boolean") codonOptions.avoidRare = b["avoidRare"];
      const optimizer = typeof b["optimizer"] === "string" ? b["optimizer"].trim() : "";
      const preset = typeof b["preset"] === "string" ? b["preset"].trim() : "";
      if (optimizer && preset && optimizer !== preset) {
        sendError(res, 400, '"optimizer" and "preset" must match when both are provided.', "INVALID_FIELD");
        return;
      }
      const seed = typeof b["seed"] === "string" ? b["seed"].trim() : "";
      const rawCandidateCount = b["candidateCount"];
      const hasCandidateCount = rawCandidateCount !== undefined;
      const rawCandidates = b["candidates"];
      let externalCandidates: string[] | undefined;
      if (rawCandidates !== undefined) {
        if (!Array.isArray(rawCandidates)) {
          sendError(res, 400, '"candidates" must be an array of CDS strings when provided.', "INVALID_FIELD");
          return;
        }
        if (rawCandidates.length > 512) {
          sendError(res, 400, '"candidates" may include at most 512 CDS strings.', "INVALID_FIELD");
          return;
        }
        externalCandidates = [];
        for (let idx = 0; idx < rawCandidates.length; idx++) {
          const candidate = rawCandidates[idx];
          if (typeof candidate !== "string" || candidate.trim().length === 0) {
            sendError(res, 400, `"candidates[${idx}]" must be a non-empty string.`, "INVALID_FIELD");
            return;
          }
          if (candidate.length > sequence.length + 4096) {
            sendError(res, 400, `"candidates[${idx}]" exceeds the input sequence size budget.`, "ANALYSIS_TOO_LARGE");
            return;
          }
          if (featureInput) {
            const normalized = candidate.replace(/\s+/g, "").toUpperCase();
            const fullLen = featureInput.translation.sequence.length;
            const prefixLen = featureInput.prefix.length;
            const suffixLen = featureInput.suffix.length;
            if ((prefixLen > 0 || suffixLen > 0) && normalized.length === fullLen) {
              if (!normalized.startsWith(featureInput.prefix) || (suffixLen > 0 && !normalized.endsWith(featureInput.suffix))) {
                sendError(res, 422, `Codon optimization failed: candidates[${idx}] changed incomplete flanking bases outside the annotated coding frame.`, "OPTIMIZATION_FAILED");
                return;
              }
              externalCandidates.push(normalized.slice(prefixLen, fullLen - suffixLen));
            } else {
              externalCandidates.push(candidate);
            }
          } else {
            externalCandidates.push(candidate);
          }
        }
      }
      if (
        rawCandidateCount !== undefined &&
        (!Number.isInteger(Number(rawCandidateCount)) || Number(rawCandidateCount) < 1)
      ) {
        sendError(res, 400, '"candidateCount" must be a positive integer when provided.', "INVALID_FIELD");
        return;
      }
      const wantsRanked =
        optimizer.length > 0 ||
        preset.length > 0 ||
        seed.length > 0 ||
        hasCandidateCount ||
        externalCandidates !== undefined;
      const result = wantsRanked
        ? optimizeCodonCandidates(sequence, {
          ...codonOptions,
          ...(optimizer ? { optimizer } : {}),
          ...(preset ? { preset } : {}),
          ...(seed ? { seed } : {}),
          ...(hasCandidateCount ? { candidateCount: Number(rawCandidateCount) } : {}),
          ...(externalCandidates ? { candidates: externalCandidates } : {}),
        })
        : optimizeCodons(sequence, codonOptions);
      if (featureInput) {
        // The bridge returns the entire feature in coding-strand order.
        // Codon metrics describe only its complete triplets.
        const input = featureInput;
        result.originalSequence = input.translation.sequence;
        result.optimizedSequence = checkedOptimizedFeatureBases(input, result.optimizedSequence);
        for (const candidate of result.candidates ?? []) {
          candidate.sequence = checkedOptimizedFeatureBases(input, candidate.sequence);
        }
        result.protein = input.translation.protein;
        result.codonDetails.forEach((detail, index) => { detail.aminoAcid = result.protein[index]; });
      }
      sendJson(res, 200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendError(res, 422, `Codon optimization failed: ${msg}`, "OPTIMIZATION_FAILED");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /msa — multiple sequence alignment
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /msa
   * Body: { sequences: [{ name: string, sequence: string, circular?: boolean,
   *                      orientation?: "auto" | "forward" | "reverse-complement" }],
   *         alphabet?: "dna" | "protein", reference?: string, noReference?: boolean,
   *         options?: { matchScore?, mismatchPenalty?, gapOpen?, gapExtend? } }
   * The reference (a sequence name; default the first input) is row 1 and
   * anchors origin/strand; inputAdjustments records each choice. `rows` gives
   * each row's substitutions, gaps, identity and coverage against row 1.
   * `noReference: true` aligns as the dialog's "No reference" does: rows come
   * back in input order, `comparedWith` is "consensus", and `rows` compares
   * each row with the consensus, so input order changes no column or number.
   * Analysis-only — does not mutate the vault.
   */
  private async handleMsa(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const rawSequences = b["sequences"];
    if (!Array.isArray(rawSequences) || rawSequences.length < 2) {
      sendError(res, 400, '"sequences" must be an array with at least 2 entries.', "INVALID_FIELD");
      return;
    }

    const msaInput: MsaInput = {
      sequences: rawSequences as MsaInput["sequences"],
      signal: requestDisconnectSignal(req, res),
    };
    if (b["options"] !== undefined) msaInput.options = b["options"] as MsaInput["options"];
    if (b["reference"] !== undefined) msaInput.reference = b["reference"] as string;
    const noReference = b["noReference"];
    if (noReference !== undefined && typeof noReference !== "boolean") {
      sendError(res, 400, '"noReference" must be true or false.', "INVALID_FIELD");
      return;
    }
    if (noReference === true && b["reference"] !== undefined) {
      sendError(res, 400, 'Give "reference" or "noReference": true, not both.', "INVALID_FIELD");
      return;
    }

    try {
      const configuration = resolveMsaConfiguration(msaInput.sequences, b["alphabet"] as MsaInput["alphabet"], msaInput.options);
      if (noReference === true) {
        sendJson(res, 200, await this.msaWithoutReference({ ...msaInput, ...configuration }));
        return;
      }
      const result = await progressiveAlign({ ...msaInput, ...configuration });
      // Per-row numbers against row 1, as the dialog's Subs, Gap and Identity columns show them.
      sendJson(res, 200, { ...result, rows: msaBridgeRows(result.aligned, result.alphabet) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendError(res, 422, `MSA failed: ${msg}`, "MSA_FAILED");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /msa/external — run external aligner binary
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * /msa with `noReference: true`, as the dialog's "No reference": the run
   * order depends only on the sequences (regions extracted, as the dialog's
   * rows are), and every row is compared with the consensus.
   */
  private async msaWithoutReference(input: MsaInput): Promise<MsaResult & MsaComparison & { rows: ReturnType<typeof msaBridgeRows> }> {
    const order = msaNoReferenceOrder(input.sequences.map((row) => {
      const sequence = typeof row?.sequence === "string" ? row.sequence : "";
      try { return { name: String(row?.name ?? ""), sequence: row?.region ? extractMsaRegion(sequence, row.region, row.circular === true) : sequence }; }
      catch { return { name: String(row?.name ?? ""), sequence }; } // progressiveAlign explains the region.
    }));
    return this.msaRowsAgainstConsensus(await progressiveAlign({ ...input, sequences: order.map((index) => input.sequences[index]) }), order);
  }

  /** A run in no-reference order, back in input order, with each row compared with the consensus. */
  private msaRowsAgainstConsensus<T extends MsaResult>(result: T, order: number[]): T & MsaComparison & { rows: ReturnType<typeof msaBridgeRows> } {
    const aligned = msaRowsFromRunOrder(result.aligned, order);
    return { ...result, comparedWith: "consensus", aligned,
      ...(result.inputAdjustments ? { inputAdjustments: msaRowsFromRunOrder(result.inputAdjustments, order) } : {}),
      rows: msaBridgeRows(aligned, result.alphabet, result.consensus) };
  }

  /**
   * POST /msa/external
   * Body: { sequences: [{ name: string, sequence: string }], alphabet?: "dna" | "protein",
   *         reference?: string, noReference?: boolean }
   * Uses the external aligner configured in plugin settings. Rows come back
   * in input order, so row 1 is the reference, with `rows` as /msa gives them.
   * Privileged route: requires write access to be enabled.
   */
  private async handleMsaExternal(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: string;
    try {
      body = await readBody(req);
    } catch (error) {
      sendBodyReadError(res, error);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sendInvalidBody(res);
      return;
    }

    const b = parsed as Record<string, unknown>;
    const sequences = b["sequences"];

    if (!Array.isArray(sequences) || sequences.length < 2) {
      sendError(res, 400, '"sequences" must be an array with at least 2 entries.', "INVALID_FIELD");
      return;
    }
    if (sequences.some((row) => row && typeof row === "object" && "region" in row)) {
      sendError(res, 400, 'Per-row "region" is unsupported for external alignment. Supply the extracted region as the row sequence.', "INVALID_FIELD");
      return;
    }
    const noReference = b["noReference"];
    if (noReference !== undefined && typeof noReference !== "boolean") {
      sendError(res, 400, '"noReference" must be true or false.', "INVALID_FIELD");
      return;
    }
    if (noReference === true && b["reference"] !== undefined) {
      sendError(res, 400, 'Give "reference" or "noReference": true, not both.', "INVALID_FIELD");
      return;
    }

    const aligner = readExternalAlignerPreferences(this.app);
    if (aligner.externalAlignerEnabled !== true) {
      sendError(
        res,
        403,
        "External aligner integration is disabled in plugin settings.",
        "ALIGNER_DISABLED",
      );
      return;
    }
    if (!aligner.externalAlignerBinary.trim()) {
      sendError(
        res,
        400,
        "External aligner binary path is not configured in plugin settings.",
        "ALIGNER_NOT_CONFIGURED",
      );
      return;
    }

    const opts: ExternalAlignerOptions = {
      binaryPath: aligner.externalAlignerBinary.trim(),
      vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter),
      type: aligner.externalAlignerType,
      signal: requestDisconnectSignal(req, res),
      scope: this.moduleRunScope,
    };

    try {
      const inputs = sequences as MsaSequenceInput[];
      assertMsaSequenceBudgets(inputs, "external");
      if (inputs.some((row) => typeof row.name !== "string" || !row.name.trim())
        || new Set(inputs.map((row) => row.name)).size !== inputs.length) {
        throw new Error("MSA sequence names must be nonempty and unique.");
      }
      const { alphabet } = resolveMsaConfiguration(inputs, b["alphabet"] as MsaInput["alphabet"]);
      const order = noReference === true ? msaNoReferenceOrder(inputs) : null;
      const prepared = prepareMsaInputs(order ? order.map((index) => inputs[index]) : msaRowsWithReferenceFirst(inputs, b["reference"]), alphabet);
      const exported = msaExportRows(prepared.sequences);
      const result = await runExternalAligner(exported, { ...opts, alphabet });
      if (opts.signal?.aborted) return;
      if (!result.ok) {
        sendJson(res, 422, { ...result, code: result.code ?? "ALIGNER_ERROR", error: result.errors[0] ?? "External aligner failed." });
        return;
      }
      // Aligners may truncate labels at whitespace and reorder rows. Use export
      // IDs in the process, then restore the dialog's input order and display names.
      const byId = new Map(result.aligned.map((row) => [row.name, row]));
      if (byId.size !== exported.length || exported.some((row) => !byId.has(row.name))) {
        throw new Error("Alignment output does not match input sequence names.");
      }
      const aligned = exported.map((row, index) => ({ ...byId.get(row.name)!, name: prepared.sequences[index].name }));
      const restored = applyMsaInputAdjustments(buildMsaResultFromAligned(aligned, { alphabet }), prepared.adjustments);
      if (order) {
        sendJson(res, 200, { ...result, ...this.msaRowsAgainstConsensus(restored, order) });
        return;
      }
      sendJson(res, 200, { ...result, ...restored, rows: msaBridgeRows(restored.aligned, alphabet) });
    } catch {
      if (opts.signal?.aborted) return;
      sendError(res, 422, "External aligner failed.", "ALIGNER_ERROR");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // POST /plasmids/:name/rotate — rotate plasmid origin
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /plasmids/:name/rotate
   * Body: { newOrigin: number }
   * Requires allowWrites — rewrites the plasmid block with the rotated sequence.
   */
  private async handleRotateOrigin(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const newOrigin = Number(b["newOrigin"]);
    if (!Number.isInteger(newOrigin) || newOrigin < 1) {
      sendError(res, 400, '"newOrigin" must be a positive integer (1-based position).', "INVALID_FIELD");
      return;
    }

    // Outer parse — used for early-rejection 400s (NO_SEQUENCE, newOrigin >
    // plasmid.length). The actual rotation happens inside the vault.process
    // callback using a fresh re-parse so concurrent sequence/feature edits
    // can't be silently rolled back to the snapshot we computed against here.
    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    const { plasmid } = parseResult;

    if (!plasmid.sequence) {
      sendError(res, 400, "Plasmid has no sequence attached. Rotate origin requires a sequence.", "NO_SEQUENCE");
      return;
    }

    if (newOrigin > plasmid.length) {
      sendError(res, 400, `"newOrigin" (${newOrigin}) exceeds plasmid length (${plasmid.length}).`, "INVALID_FIELD");
      return;
    }
    // A note that cannot rotate (linear, or with multipart annotations) is a
    // refusal, not drift: a retry would only loop.
    const outerRotate = rotateOrigin(plasmid, newOrigin);
    if (!outerRotate.ok) {
      sendError(res, 422, outerRotate.error ?? "This plasmid cannot be rotated.", "ROTATE_REFUSED");
      return;
    }

    // Recompute `rotated` from the LIVE source inside the
    // vault.process callback. Computing it from the outer cachedRead would
    // silently overwrite any concurrent sequence/feature edits that land in
    // the race window. By rotating inside the callback we either succeed with
    // the current source's coordinates or throw PlasmidSourceDriftError
    // (→ 409) when the source no longer satisfies our preconditions (length
    // shrank below newOrigin, or the sequence was removed).
    let rotatedName = plasmid.name;
    let rotatedLength = plasmid.length;
    let rotatedTopology = plasmid.topology;
    let rotatedFeatureCount = plasmidFeatureCount(plasmid);
    let rotatedHasSequence = plasmid.sequence != null;
    try {
      await this.processFileMutation(file, (source) => {
        const liveBlock = extractFirstPlasmidBlock(source);
        if (!liveBlock) throw new PlasmidBlockMissingError(file.path);
        const liveParse = parsePlasmidBlock(liveBlock);
        if (!liveParse.ok) {
          throw new PlasmidBlockParseError(liveParse.errors.map((e) => e.message).join("; "));
        }
        const live = hydratePlasmidId(
          liveParse.plasmid,
          readMolBioFrontmatterFromSource(source).molbioId,
        );
        if (!live.sequence) {
          throw new PlasmidSourceDriftError(
            "Plasmid sequence was removed by a concurrent write; cannot rotate origin.",
          );
        }
        if (newOrigin > live.length) {
          throw new PlasmidSourceDriftError(
            `newOrigin (${newOrigin}) exceeds re-parsed plasmid length (${live.length}); a concurrent write shortened the sequence.`,
          );
        }
        const liveRotate = rotateOrigin(live, newOrigin);
        if (!liveRotate.ok || !liveRotate.plasmid) {
          throw new PlasmidSourceDriftError(
            `Rotate failed against live source: ${liveRotate.error ?? "unknown error"}`,
          );
        }
        const rotated = liveRotate.plasmid;
        rotatedName = rotated.name;
        rotatedLength = rotated.length;
        rotatedTopology = rotated.topology;
        rotatedFeatureCount = plasmidFeatureCount(rotated);
        rotatedHasSequence = rotated.sequence != null;

        // Patch only sequence/length and moved feature coordinates. This keeps
        // unknown root keys, feature qualifiers/comments, ordering, and the
        // source fence style intact; unsupported YAML shapes fail closed.
        const featureChanges = featureChangesForPlasmidTransform(
          live.features,
          rotated.features,
        );
        return applyPlasmidTransformToSource(source, rotated, featureChanges);
      }, this.expectedRevisionForResponse(res), res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      throw err;
    }

    // Rotating to the same origin moves nothing, so the pins stay.
    if (newOrigin !== 1) this.attachPinDelta(res, dropPinsForRewrite(this.app, file.path));
    await logBridgeActivity(res,
      this.app,
      file,
      "rotate-origin",
      `Origin moved to position ${newOrigin}`,
      bridgeActorForResponse(res),
    );

    sendJson(res, 200, {
      name: rotatedName,
      length: rotatedLength,
      topology: rotatedTopology,
      featureCount: rotatedFeatureCount,
      hasSequence: rotatedHasSequence,
      newOrigin,
    });
  }

  private async readPlasmidForModelSequenceProposal(
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<{ file: TFile; plasmid: Plasmid; revision: VaultRevision } | null> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return null;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return null;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return null;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return null;
    }
    return {
      file,
      plasmid: parseResult.plasmid,
      revision: computeVaultRevision(content),
    };
  }

  private sendModelSequenceProposalPreview(
    res: ServerResponse,
    file: TFile,
    plasmid: Plasmid,
    proposal: NormalizedModelSequenceProposal,
    revision?: VaultRevision,
    extras?: Record<string, unknown>,
  ): void {
    let preview: ReturnType<typeof previewModelSequenceProposal>;
    try {
      preview = previewModelSequenceProposal(plasmid, proposal, { filePath: file.path });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendError(res, 409, message, message.includes("source drifted") ? "SOURCE_DRIFT" : "TARGET_MISMATCH");
      return;
    }
    const acceptedApplyPayloads = preview.previews
      .filter((entry) => entry.ok)
      .map((entry) => ({
        index: entry.index,
        label: entry.label,
        applyPayload: { proposal: preview.sourceBoundProposal, index: entry.index },
      }));
    const defaultApplyPayload = acceptedApplyPayloads[0]?.applyPayload ?? null;
    const response = {
      ...preview,
      reviewedProposal: preview.sourceBoundProposal,
      defaultApplyIndex: acceptedApplyPayloads[0]?.index ?? null,
      applyPayload: defaultApplyPayload,
      acceptedApplyPayloads,
      applyEndpoint: `/plasmids/${encodeURIComponent(file.basename)}/model-sequence-proposal/apply?path=${encodeURIComponent(file.path)}`,
      note: "Preview only. Apply one accepted model proposal through model-sequence-proposal/apply with bridge writes enabled.",
    };
    if (revision) setRevisionHeaders(res, revision);
    sendJson(res, 200, extras ? { ...response, ...extras } : response);
  }

  private buildDefaultModelSequenceModuleInput(
    body: Record<string, unknown>,
    file: TFile,
    plasmid: Plasmid,
    config: LocalModuleConfig,
    requireCodingContext: boolean,
    motifConstraints: MotifConstraint[],
    range: ModelSequenceModuleRunTarget["range"],
  ): { ok: true; value: Record<string, unknown>; scope?: ModelSequenceBridgeScope } | { ok: false; message: string } {
    const task = typeof body.task === "string" && body.task.trim()
      ? body.task.trim()
      : requireCodingContext ? "modify-protein-coding-window" : "modify-sequence";
    const instructions = typeof body.instructions === "string" && body.instructions.trim()
      ? body.instructions.trim()
      : undefined;
    const parameters = isBridgeRecord(body.parameters) ? body.parameters : undefined;
    const featureId = range?.featureId ?? null;
    const coding = range ? resolveModelSequenceCodingContext(plasmid, range, { featureId }) : null;
    if (requireCodingContext && !coding?.ok) {
      return { ok: false, message: coding?.reason ?? "Protein model proposals require a range within one validated CDS." };
    }
    const codingContext = coding?.ok ? coding.context : null;
    if (task === "infill-sequence") {
      const result = buildModelSequenceModuleRunRequest({
        moduleId: config.id, capabilities: config.capabilities, task,
        outputArtifactTypes: config.outputArtifactTypes,
        filePath: file.path, plasmid,
        selection: range ? { startBp: range.start, endBp: range.end, featureId } : null,
        codingContext, motifConstraints,
      });
      return result.ok
        ? { ok: true, value: { ...result.request, ...(parameters ? { parameters } : {}) }, scope: { target: result.target, task } }
        : { ok: false, message: result.reason };
    }
    const selection = range && plasmid.sequence
      ? {
        ...range,
        sequence: extractRange(plasmid, range.start, range.end, 1),
        ...(codingContext ? { codingContext } : {}),
      }
      : range ?? null;

    const target: ModelSequenceModuleRunTarget = {
      path: file.path,
      plasmidName: plasmid.name,
      ...(range ? { range } : {}),
    };
    return {
      ok: true,
      ...(requireCodingContext && codingContext ? {
        scope: { target, editRange: { start: codingContext.codonWindow.genomicStart, end: codingContext.codonWindow.genomicEnd } },
      } : {}),
      value: {
        kind: "model-sequence-proposal-request",
        task,
        target,
        plasmid: {
          name: plasmid.name,
          length: plasmid.length,
          topology: plasmid.topology,
          sequence: plasmid.sequence ?? null,
          features: plasmid.features,
        },
        selection,
        ...(codingContext ? { codingContext } : {}),
        ...(motifConstraints.length ? { motifConstraints } : {}),
        ...(instructions ? { instructions } : {}),
        ...(parameters ? { parameters } : {}),
      },
    };
  }

  /**
   * POST /plasmids/:name/model-sequence-proposal/preview
   * Body: local model adapter JSON with kind="model-sequence-proposal".
   * Read-only bridge route: validates ESM/Carbon/Evo-style proposals against the
   * live plasmid and returns sequence-edit previews without mutating the vault.
   */
  private async handleModelSequenceProposalPreview(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const resolved = await this.readPlasmidForModelSequenceProposal(res, rawName, url);
    if (!resolved) return;

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    const parsedProposal = parseModelSequenceProposal(body);
    if (!parsedProposal.ok) {
      sendError(res, 400, `Model sequence proposal parse error: ${parsedProposal.errors.join("; ")}`, "MODEL_PROPOSAL_PARSE_ERROR");
      return;
    }

    this.sendModelSequenceProposalPreview(
      res,
      resolved.file,
      resolved.plasmid,
      parsedProposal.proposal,
      resolved.revision,
    );
  }

  /**
   * POST /plasmids/:name/model-sequence-proposal/run-module-preview
   * Body: { moduleId, input? | sequences? | json? }.
   * Runs a reviewed local module that emits model-sequence-proposal JSON, then
   * returns the same read-only preview payload as /preview. No report is saved
   * and no plasmid note is mutated.
   */
  private async handleModelSequenceProposalRunModulePreview(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    if (this.allowLocalModuleRuns !== true) {
      sendError(
        res,
        403,
        "Local module runs are disabled. Enable in plugin settings.",
        "LOCAL_MODULE_RUNS_DISABLED",
      );
      return;
    }

    const resolved = await this.readPlasmidForModelSequenceProposal(res, rawName, url);
    if (!resolved) return;

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }
    if (!isBridgeRecord(body)) {
      sendInvalidBody(res);
      return;
    }

    const moduleIdRaw = body.moduleId ?? body.id;
    if (typeof moduleIdRaw !== "string" || moduleIdRaw.trim().length === 0) {
      sendError(res, 400, 'Field "moduleId" is required and must be a non-empty string.', "INVALID_FIELD");
      return;
    }
    const moduleId = moduleIdRaw.trim();
    const config = this.agentVisibleModules().find((moduleConfig) => moduleConfig.id === moduleId);
    if (!config) {
      sendError(res, 404, `No enabled agent-visible module named "${moduleId}".`, "MODULE_NOT_FOUND");
      return;
    }
    if (config.outputFormat !== "json") {
      sendError(res, 400, `Module "${moduleId}" must declare JSON output for model sequence proposals.`, "INVALID_MODULE_CONTRACT");
      return;
    }
    if (!config.outputArtifactTypes?.includes("model-sequence-proposal")) {
      sendError(
        res,
        400,
        `Module "${moduleId}" must declare outputArtifactTypes including "model-sequence-proposal".`,
        "INVALID_MODULE_CONTRACT",
      );
      return;
    }

    const validation = validateLocalModuleConfig(config, { vaultRoot: this.activeVaultRoot() });
    if (!validation.ok) {
      sendJson(res, 422, {
        error: `Module "${moduleId}" is not runnable: ${validation.errors.join("; ")}`,
        code: "INVALID_MODULE_CONFIG",
        errors: validation.errors,
        warnings: validation.warnings,
      });
      return;
    }

    let inputText = moduleInputText(body);
    let supplied: Record<string, unknown> | undefined;
    if (inputText?.trimStart().startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(inputText);
        if (isBridgeRecord(parsed)) supplied = parsed;
      } catch { /* Operations that need a live selection reject unstructured input below. */ }
    }
    const topTask = typeof body.task === "string" ? body.task.trim() || undefined : undefined;
    const nestedTask = typeof supplied?.task === "string" ? supplied.task.trim() || undefined : undefined;
    if (topTask && nestedTask && topTask !== nestedTask) {
      sendError(res, 400, "Conflicting task declarations in the model request.", "INVALID_FIELD");
      return;
    }
    const task = topTask ?? nestedTask;
    const protein = modelSequenceModuleRequiresCodingContext(moduleId, config)
      || task === "modify-protein-coding-window";
    const bindInput = protein || task === "infill-sequence";
    const requestedMotifConstraints = bindInput
      ? modelRequestMotifConstraints(body, supplied)
      : parseMotifConstraints(body.motifConstraints ?? body.constraints);
    if (!requestedMotifConstraints.ok) {
      sendError(res, 400, `Invalid motifConstraints: ${requestedMotifConstraints.errors.join("; ")}`, "INVALID_FIELD");
      return;
    }
    const requestRange = modelRequestRange(body, bindInput || body.range != null ? supplied : undefined, resolved.plasmid);
    if (!requestRange.ok) {
      sendError(res, 400, requestRange.message, "INVALID_FIELD");
      return;
    }
    let scope: ModelSequenceBridgeScope | undefined;
    let requestBody = body;
    if (bindInput && config.inputFormat !== "json") {
      sendError(res, 400, "The selected model operation requires a JSON request bound to the live note.", "INVALID_MODULE_CONTRACT");
      return;
    }
    if (bindInput && inputText !== null) {
      // Source sequence and coding context must come from the current note.
      if (!supplied) {
        sendError(res, 400, "Model input must identify a selection in a JSON request.", "INVALID_FIELD");
        return;
      }
      requestBody = {
        ...body,
        task,
        instructions: body.instructions ?? supplied.instructions,
        parameters: body.parameters ?? supplied.parameters,
      };
    }
    if (bindInput) inputText = null;
    if (inputText == null && config.inputFormat === "json") {
      const defaultInput = this.buildDefaultModelSequenceModuleInput(
        requestBody, resolved.file, resolved.plasmid, config, protein, requestedMotifConstraints.constraints, requestRange.range,
      );
      if (!defaultInput.ok) {
        sendError(res, 400, defaultInput.message, "INVALID_FIELD");
        return;
      }
      inputText = JSON.stringify(defaultInput.value, null, 2);
      scope = defaultInput.scope;
    }
    if (inputText == null || inputText.trim().length === 0) {
      sendError(res, 400, 'Provide "input", "sequences", or "json" for model module execution.', "INVALID_FIELD");
      return;
    }
    const result = await runLocalModuleCommand(
      config,
      {
        text: inputText,
        filename: config.inputFormat === "json" ? "input.json" : config.inputFormat === "text" ? "input.txt" : "input.fasta",
      },
      this.moduleRunOptions(requestDisconnectSignal(req, res)),
    );
    const moduleRun = {
      ok: result.ok,
      status: result.status,
      moduleId: result.moduleId,
      label: result.label,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      durationMs: result.durationMs,
      warnings: result.warnings,
      errors: result.errors,
      stdout: truncateForReport(result.stdout, 2000),
      stderr: truncateForReport(result.stderr, 2000),
    };
    const provenance = {
      actor: bridgeActorForResponse(res),
      operationId: "model-sequence-proposal-run-module-preview",
      moduleId: config.id,
      moduleLabel: config.label,
      toolClass: config.toolClass,
      reportKind: config.reportKind,
      configSha256: localModuleConfigSecurityDigest(config),
      executableSha256: result.attestation?.executable.sha256,
      executionManifestSha256: result.attestation?.executionManifestSha256,
      inputSummary: `${config.inputBinding?.mode ?? "file"} ${config.inputFormat}`,
      resultStatus: result.status,
    };

    if (!result.ok) {
      sendJson(res, 422, {
        error: result.errors.join("; ") || `Module "${moduleId}" failed.`,
        code: "MODULE_RUN_FAILED",
        moduleRun,
        provenance,
      });
      return;
    }

    let moduleOutput: unknown;
    try {
      moduleOutput = JSON.parse(result.outputText);
    } catch {
      sendJson(res, 422, {
        error: `Module "${moduleId}" did not emit valid JSON on its configured output.`,
        code: "MODEL_PROPOSAL_OUTPUT_INVALID_JSON",
        moduleRun,
        provenance,
      });
      return;
    }

    const parsedProposal = parseModelSequenceProposal(moduleOutput);
    if (!parsedProposal.ok) {
      sendJson(res, 422, {
        error: `Model sequence proposal parse error: ${parsedProposal.errors.join("; ")}`,
        code: "MODEL_PROPOSAL_PARSE_ERROR",
        errors: parsedProposal.errors,
        moduleRun,
        provenance,
      });
      return;
    }

    const previewProposal = requestedMotifConstraints.constraints.length > 0
      ? { ...parsedProposal.proposal, motifConstraints: requestedMotifConstraints.constraints }
      : parsedProposal.proposal;
    const responseProposal = requestedMotifConstraints.constraints.length > 0 && isBridgeRecord(moduleOutput)
      ? { ...moduleOutput, motifConstraints: requestedMotifConstraints.constraints }
      : moduleOutput;

    if (scope) {
      const checked = validateModelSequenceModuleProposalScope(previewProposal, scope.target, resolved.plasmid, scope.task, scope.editRange);
      if (!checked.ok) {
        sendError(res, 422, checked.reason, "MODEL_PROPOSAL_SCOPE_MISMATCH");
        return;
      }
    }

    this.sendModelSequenceProposalPreview(
      res,
      resolved.file,
      resolved.plasmid,
      previewProposal,
      resolved.revision,
      { proposal: responseProposal, moduleRun, provenance },
    );
  }

  /**
   * POST /plasmids/:name/model-sequence-proposal/apply
   * Body: local model adapter JSON, or { proposal, index } where proposal is
   * the adapter JSON. Requires allowWrites. This is the reviewed acceptance path
   * for ESM/Carbon/Evo fill/change/modify proposals: agents can preview all options,
   * then apply exactly one selected proposal atomically through the same
   * sequence-edit remapping engine used by the Workbench editor.
   */
  private async handleModelSequenceProposalApply(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    const payload = extractModelSequenceProposalPayload(body);
    if (!payload.ok) {
      sendError(res, 400, payload.error, "INVALID_BODY");
      return;
    }

    const parsedProposal = parseModelSequenceProposal(payload.proposalRaw);
    if (!parsedProposal.ok) {
      sendError(res, 400, `Model sequence proposal parse error: ${parsedProposal.errors.join("; ")}`, "MODEL_PROPOSAL_PARSE_ERROR");
      return;
    }
    const proposal = parsedProposal.proposal;
    if (payload.index >= proposal.proposals.length) {
      sendError(
        res,
        400,
        `"index" (${payload.index}) is outside the proposal range 0..${proposal.proposals.length - 1}.`,
        "INVALID_FIELD",
      );
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    let sourceBoundProposal: NormalizedModelSequenceProposal;
    try {
      // Bind the proposal to the exact target-range bases observed during
      // review. The shared apply helper rechecks that range inside the later
      // vault.process callback while preserving unrelated live-note changes.
      // A raw adapter proposal may not carry sourcePrecondition fields; using
      // the returned bound proposal below keeps that request CAS-protected
      // through the later vault.process callback.
      const preview = previewModelSequenceProposal(parseResult.plasmid, proposal, { filePath: file.path });
      sourceBoundProposal = preview.sourceBoundProposal;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendError(res, 409, message, message.includes("source drifted") ? "SOURCE_DRIFT" : "TARGET_MISMATCH");
      return;
    }

    const expectedRevision = this.expectedRevisionForResponse(res);
    // Every proposal intent names the whole note the agent reviewed, in
    // addition to its range precondition. This also prevents insert-after
    // replay, whose original source range remains unchanged after insertion.
    // An Idempotency-Key is retry protection, not a replacement for CAS.
    if (!expectedRevision) {
      sendJson(res, 428, {
        error: "A strong If-Match revision is required before applying a model proposal; read GET /plasmids/:name (molbio_read_plasmid) and retry with its revision.",
        code: "REVISION_REQUIRED",
        target: {
          path: file.path,
          name: parseResult.plasmid.name,
        },
        revision: computeVaultRevision(content),
      });
      return;
    }

    const applyResultRef: { current: {
      result: ModelSequenceProposalApplyResult;
      sourcePath: string;
      privacy: ModelSequenceDecisionSourcePrivacy;
      featureName?: string;
      pinsFollow: () => PinDelta | undefined;
    } | null } = { current: null };
    let revisionAfter: VaultRevision | undefined;
    try {
      await this.processFileMutation(file, (source) => {
        const liveBlock = extractFirstPlasmidBlock(source);
        if (!liveBlock) throw new PlasmidBlockMissingError(file.path);
        const liveParse = parsePlasmidBlock(liveBlock);
        if (!liveParse.ok) {
          throw new PlasmidBlockParseError(liveParse.errors.map((e) => e.message).join("; "));
        }
        const result = applyModelSequenceProposal(liveParse.plasmid, sourceBoundProposal, payload.index, {
          filePath: file.path,
        });
        const featureId = sourceBoundProposal.target.range?.featureId;
        applyResultRef.current = {
          result,
          sourcePath: file.path,
          privacy: classifyModelSequenceDecisionSourcePrivacy(source),
          featureName: featureId ? liveParse.plasmid.features.find((feature) => feature.id === featureId)?.name : undefined,
          pinsFollow: () => result.nextPlasmid.sequence !== liveParse.plasmid.sequence
            ? dropPinsForRewrite(this.app, file.path, liveParse.plasmid.features)
            : undefined,
        };
        if (result.entry.request) {
          const editPreview = previewSequenceEdit(liveParse.plasmid, result.entry.request);
          applyResultRef.current.pinsFollow = () => followPinsThroughEdits(this.app, file.path, [editPreview], liveParse.plasmid.features);
          const next = applySequenceEditToSource(source, editPreview);
          revisionAfter = computeVaultRevision(next);
          return next;
        }
        // set-sequence is only valid for a plasmid that had no sequence and
        // keeps feature coordinates unchanged. The source transformer adds the
        // missing sequence field without rewriting custom YAML content.
        const featureChanges = featureChangesForPlasmidTransform(
          liveParse.plasmid.features,
          result.nextPlasmid.features,
        );
        const next = applyPlasmidTransformToSource(source, result.nextPlasmid, featureChanges);
        revisionAfter = computeVaultRevision(next);
        return next;
      }, expectedRevision, res);
    } catch (err) {
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      if (err instanceof Error) {
        if (err.message.includes("does not match")) {
          sendError(res, 409, err.message, "TARGET_MISMATCH");
          return;
        }
        if (err.message.includes("source drifted")) {
          sendError(res, 409, err.message, "SOURCE_DRIFT");
          return;
        }
        sendError(res, 422, err.message, "MODEL_PROPOSAL_APPLY_ERROR");
        return;
      }
      throw err;
    }

    if (!applyResultRef.current) {
      sendError(res, 500, "Model proposal apply produced no result.", "INTERNAL_ERROR");
      return;
    }
    const { result: done, sourcePath, privacy, featureName, pinsFollow } = applyResultRef.current;
    this.attachPinDelta(res, pinsFollow());
    const selected = done.entry;
    const preview = done.preview;
    const warnings = [...proposal.warnings, ...preview.warnings];
    if (!revisionAfter) {
      // Lightweight legacy vault adapters may not return the transformed
      // source from process(); recover the committed bytes before activity
      // logging so the fallback remains available if the adapter omits it.
      revisionAfter = computeVaultRevision(await this.readVaultText(file));
    }

    const decision = await persistModelSequenceDecision(this.app, file, {
      sourcePath,
      sourceId: done.nextPlasmid.id,
      plasmidName: done.nextPlasmid.name,
      featureName,
      proposal: sourceBoundProposal,
      selectedIndex: payload.index,
      selected: preview,
      sourceRevision: expectedRevision,
      sequenceCommitRevision: revisionAfter,
      sourcePrivacy: privacy,
      completedAt: new Date().toISOString(),
      actor: bridgeActorForResponse(res),
    }, `${proposal.model ?? "model"}: ${selected.label} (${done.logSummary})${warnings.length ? ` · ${[...new Set(warnings)].join(" ")}` : ""}`,
    (...args) => logBridgeActivity(res, ...args),
    (name, options, revision, create) => this.withGeneratedOutputPath(name, options, async (naming) => {
      // The ledger records the report path and hash. Exact sequences stay in the report.
      await this.prepareAgentWrite(res, [{ path: naming.filePath, revision }]);
      const report = await create(naming.filePath);
      markResponseMutationCommitted(res, naming.filePath, revision);
      return report;
    }));

    // logActivity updates compact activity-index fields on the source note
    // after the primary mutation. Re-read after it settles so the CAS token
    // in both the body and headers describes the final bytes, not the
    // pre-provenance source. Keep the pre-activity revision as a last-resort
    // fallback for a legacy adapter whose source disappears during teardown.
    const revisionBeforeActivity = revisionAfter;
    try {
      revisionAfter = computeVaultRevision(await this.readVaultText(file));
    } catch {
      revisionAfter = revisionBeforeActivity;
    }
    setRevisionHeaders(res, revisionAfter);

    sendJson(res, 200, {
      target: { path: file.path, name: done.nextPlasmid.name },
      model: proposal.model,
      index: payload.index,
      label: selected.label,
      rationale: selected.rationale,
      confidence: selected.confidence,
      warnings,
      request: preview.request,
      intent: preview.intent,
      newLength: preview.newLength,
      delta: preview.delta,
      featuresUpdated: preview.featuresUpdated ?? [],
      featuresRemoved: preview.featuresRemoved ?? [],
      featuresUpdatedIds: preview.featuresUpdatedIds ?? [],
      featuresRemovedIds: preview.featuresRemovedIds ?? [],
      multipartChanges: preview.multipartChanges,
      postSelection: preview.postSelection,
      reportSaved: decision.reportSaved,
      ...(decision.reportPath ? { reportPath: decision.reportPath } : {}),
      ...(decision.reportError ? {
        reportError: decision.reportError,
        outcome: "COMMITTED_WITH_WARNING",
        retrySafe: false,
        nonRetryable: true,
      } : {}),
      revision: revisionAfter,
    });
  }

  /**
   * POST /plasmids/:name/sequence-edit
   * Body: { intent, absStart, absEnd, replacement? }  (absStart/absEnd 1-based).
   * Requires allowWrites. Surgical, feature-preserving sequence edit that mirrors
   * the in-app editor's exact pipeline (molecular-workbench-linear.ts
   * onApplySequenceEdit): an atomic read-modify-write via vault.process that
   * re-parses the LIVE source inside the callback (drift-safe) and
   * reuses previewSequenceEdit + applySequenceEditToSource. previewSequenceEdit does
   * all feature-coordinate remapping (downstream shift / internal contraction /
   * edge-trim / consumed-feature drop). It throws a plain Error on a bad edit
   * (out-of-range, wrapped linear selection, invalid bases, empty insert, full deletion);
   * thrown inside vault.process the write aborts atomically and the catch maps it
   * to 422 SEQUENCE_EDIT_ERROR with the engine's user-facing message.
   */
  private async handleSequenceEdit(
    req: IncomingMessage,
    res: ServerResponse,
    rawName: string,
    url: URL,
    previewOnly = false,
  ): Promise<void> {
    const name = sanitizeName(rawName);
    if (!name) {
      sendInvalidName(res);
      return;
    }

    const file = await this.resolveFileByNameOrPath(name, url);
    if (!file) {
      sendPlasmidNotFound(res, name);
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const intent = b["intent"];
    if (
      intent !== "replace" &&
      intent !== "insert-before" &&
      intent !== "insert-after" &&
      intent !== "delete"
    ) {
      sendError(res, 400, '"intent" must be one of "replace", "insert-before", "insert-after", "delete".', "INVALID_FIELD");
      return;
    }

    const absStart = Number(b["absStart"]);
    if (!Number.isInteger(absStart) || absStart < 1) {
      sendError(res, 400, '"absStart" must be a positive integer (1-based position).', "INVALID_FIELD");
      return;
    }
    const absEnd = Number(b["absEnd"]);
    if (!Number.isInteger(absEnd) || absEnd < 1) {
      sendError(res, 400, '"absEnd" must be a positive integer (1-based position).', "INVALID_FIELD");
      return;
    }

    let replacement = "";
    if (intent !== "delete") {
      const raw = b["replacement"];
      if (typeof raw !== "string") {
        sendError(res, 400, '"replacement" must be a string for replace/insert intents.', "INVALID_FIELD");
        return;
      }
      replacement = raw;
    }

    const request: SequenceEditRequest =
      intent === "delete"
        ? { intent, absStart, absEnd }
        : { intent, absStart, absEnd, replacement };

    // Outer parse — early-rejection 404/422/400 before opening a write. The edit
    // itself runs inside the vault.process callback against a fresh re-parse.
    const content = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(content);
    if (!block) {
      sendNoPlasmidBlock(res, file.path);
      return;
    }
    const parseResult = parsePlasmidBlock(block);
    if (!parseResult.ok) {
      sendError(res, 422, `Plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`, "PARSE_ERROR");
      return;
    }
    if (!parseResult.plasmid.sequence) {
      sendError(res, 400, "Plasmid has no sequence attached. Sequence edit requires a sequence.", "NO_SEQUENCE");
      return;
    }

    const sourceRevision = computeVaultRevision(content);
    const expectedRevision = this.expectedRevisionForResponse(res);
    if (expectedRevision) {
      try {
        this.assertVaultRevision(content, expectedRevision);
      } catch (err) {
        if (this.sendBridgeWriteErrorResponse(res, err)) return;
        throw err;
      }
    }
    if (previewOnly) {
      try {
        const preview = previewSequenceEdit(parseResult.plasmid, request);
        const receipt = writePreviewReceiptRegistryFor(this.app.vault).issue("sequence-edit", {
          targetPath: file.path,
          request,
          sourceRevision,
        });
        setRevisionHeaders(res, sourceRevision);
        sendJson(res, 200, {
          target: { path: file.path, name: preview.nextPlasmid.name },
          intent: request.intent,
          newLength: preview.nextPlasmid.length,
          delta: preview.delta,
          featuresUpdated: preview.affectedFeatureNames,
          featureChanges: preview.featureChanges.filter((change) => change.changed),
          featuresRemoved: preview.deletedFeatureNames,
          featuresUpdatedIds: preview.affectedFeatureIds,
          featuresRemovedIds: preview.deletedFeatureIds,
          notices: preview.notices,
          multipartChanges: preview.multipartChanges,
          postSelection: preview.postSelection,
          revision: sourceRevision,
          previewReceipt: receipt,
        });
      } catch (err) {
        if (err instanceof Error) {
          sendError(res, 422, err.message, "SEQUENCE_EDIT_ERROR");
          return;
        }
        throw err;
      }
      return;
    }

    const suppliedReceipt = b["previewReceipt"];
    if (!expectedRevision && suppliedReceipt === undefined) {
      sendError(
        res,
        428,
        "Sequence edits require If-Match from GET /plasmids/:name (molbio_read_plasmid), or the single-use receipt from POST /plasmids/:name/sequence-edit/preview.",
        "REVISION_REQUIRED",
      );
      return;
    }

    let preview: SequenceEditPreview | null = null;
    let parentRevision = sourceRevision;
    let deletedBases = "";
    let insertedBases = "";
    let revisionAfter: VaultRevision | undefined;
    try {
      await this.processFileMutation(file, (source) => {
        if (suppliedReceipt !== undefined) {
          // Consumed under the file lock: a receipt commits one edit. A
          // later failure in this callback still spends it (preview again).
          writePreviewReceiptRegistryFor(this.app.vault).consume(suppliedReceipt, "sequence-edit", {
            targetPath: file.path,
            request,
            sourceRevision: computeVaultRevision(source),
          }, "Sequence edit");
        }
        const liveBlock = extractFirstPlasmidBlock(source);
        if (!liveBlock) throw new PlasmidBlockMissingError(file.path);
        const liveParse = parsePlasmidBlock(liveBlock);
        if (!liveParse.ok) {
          throw new PlasmidBlockParseError(liveParse.errors.map((e) => e.message).join("; "));
        }
        const result = previewSequenceEdit(liveParse.plasmid, request);
        preview = result;
        parentRevision = computeVaultRevision(source);
        insertedBases = result.request.replacement ?? "";
        if (!["insert-before", "insert-after"].includes(request.intent)) {
          const dna = liveParse.plasmid.sequence!;
          deletedBases = request.absStart <= request.absEnd ? dna.slice(request.absStart - 1, request.absEnd)
            : dna.slice(request.absStart - 1) + dna.slice(0, request.absEnd);
        }
        const mutation = responseMutationContexts.get(res);
        const featureChanges = result.featureChanges.filter((c) => c.changed);
        if (mutation && sourceIsPrivate(source)) {
          // A private note's bases stay in that note: the ledger keeps their length and sha256.
          const { replacement: _bases, ...request } = result.request;
          const digest = (bases: string) => ({ length: bases.length, sha256: computeVaultRevision(bases).slice("sha256:".length) });
          mutation.changes = { ...request, private: true, insertedBases: digest(insertedBases), deletedBases: digest(deletedBases), featureChanges };
        } else if (mutation) mutation.changes = { ...result.request, insertedBases, deletedBases, featureChanges };
        // Identical write call to the workbench UI: surgically replace only the
        // plasmid block body (prose outside the fences is preserved).
        const next = applySequenceEditToSource(source, result);
        revisionAfter = computeVaultRevision(next);
        return next;
      }, expectedRevision, res);
    } catch (err) {
      if (err instanceof WritePreviewReceiptError) {
        sendError(res, err.status, err.message, err.code);
        return;
      }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      if (err instanceof Error) {
        sendError(res, 422, err.message, "SEQUENCE_EDIT_ERROR");
        return;
      }
      throw err;
    }

    if (!preview) {
      sendError(res, 500, "Sequence edit produced no preview.", "INTERNAL_ERROR");
      return;
    }
    const done: SequenceEditPreview = preview;
    // The agent's undo entry gets the pin change, so Undo brings back the pins this edit removed.
    this.attachPinDelta(res, followPinsThroughEdits(this.app, file.path, [done]));
    if (!revisionAfter) {
      // Lightweight legacy vault adapters may not return the transformed
      // source from process(); recover the committed bytes before activity
      // logging so the fallback remains available if the adapter omits it.
      revisionAfter = computeVaultRevision(await this.readVaultText(file));
    }


    await logBridgeActivity(res,
      this.app,
      file,
      "sequence-edit",
      `${request.intent === "insert-after" ? `Inserted ${insertedBases.length} bp after ${request.absStart}` : request.intent === "insert-before" ? `Inserted ${insertedBases.length} bp before ${request.absStart}` : `${request.intent} at ${request.absStart}..${request.absEnd}`}${[...(done.notices ?? []), ...(done.multipartChanges?.notices ?? [])].length ? ` · ${[...(done.notices ?? []), ...(done.multipartChanges?.notices ?? [])].join(" ")}` : ""}`,
      bridgeActorForResponse(res),
      { operationId: "sequence-edit", inputReferences: [file.path], hashes: { parentRevision },
        resultDetail: JSON.stringify({ ...done.request, insertedBases, deletedBases }) },
    );

    // Activity indexing mutates the same source note. Re-read only after the
    // awaited log write so the response revision/ETag remains authoritative.
    const revisionBeforeActivity = revisionAfter;
    try {
      revisionAfter = computeVaultRevision(await this.readVaultText(file));
    } catch {
      revisionAfter = revisionBeforeActivity;
    }
    setRevisionHeaders(res, revisionAfter);

    sendJson(res, 200, {
      target: { path: file.path, name: done.nextPlasmid.name },
      intent: request.intent,
      newLength: done.nextPlasmid.length,
      delta: done.delta,
      featuresUpdated: done.affectedFeatureNames,
      featureChanges: done.featureChanges.filter((change) => change.changed),
      featuresRemoved: done.deletedFeatureNames,
      featuresUpdatedIds: done.affectedFeatureIds,
      featuresRemovedIds: done.deletedFeatureIds,
      notices: done.notices,
      multipartChanges: done.multipartChanges,
      postSelection: done.postSelection,
      revision: revisionAfter,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Operation registry handlers
  // ──────────────────────────────────────────────────────────────────────────

  /** GET /operations — list all registered operations. */
  private async handleListOperations(res: ServerResponse): Promise<void> {
    const nativeWorkflowByName = new Map(
      NATIVE_WORKFLOW_OPERATION_MANIFEST.map((entry) => [entry.operationName, entry]),
    );
    const operations = getRegisteredOperations().map((op) => ({
      name: op.name,
      description: op.description,
      httpMethod: op.httpMethod,
      httpPath: `/operations/${op.name}`,
      mcpToolName: nativeWorkflowByName.get(op.name)?.mcpToolName,
      requiresWrites: op.requiresWrites,
      writeIntentPolicy: op.writeIntentPolicy ?? "always",
      revisionPolicy: getOperationRevisionPolicy(op),
      ...(op.outputRevisionPolicy ? { outputRevisionPolicy: op.outputRevisionPolicy } : {}),
      inputSchema: op.inputSchema,
    }));
    for (const moduleConfig of this.agentVisibleModules()) {
      operations.push({
        name: `module-${moduleConfig.id}`,
        description: `Run local MolBio module: ${moduleConfig.description}`,
        httpMethod: "POST",
        httpPath: `/operations/module-${moduleConfig.id}`,
        mcpToolName: undefined,
        // A module run persists a report by default. Advertise that effective
        // capability so clients do not mistake `/operations/module-*` for a
        // read-only analysis endpoint; callers can opt into the preview branch
        // with `{ saveReport: false }` (or the `write: false` alias).
        requiresWrites: true,
        writeIntentPolicy: "previewable",
        revisionPolicy: { mode: "none" },
        inputSchema: moduleOperationInputSchema(moduleConfig),
      });
    }
    sendJson(res, 200, operations);
  }

  /** POST /operations/:name — execute a registered operation. */
  private async handleRunOperation(
    req: IncomingMessage,
    res: ServerResponse,
    opName: string,
    url?: URL,
  ): Promise<void> {
    const op = findOperation(opName);
    if (!op) {
      const moduleId = opName.startsWith("module-") ? opName.slice("module-".length) : "";
      const moduleConfig = this.agentVisibleModules().find((config) => config.id === moduleId);
      if (moduleConfig) {
        if (req.method !== "POST") {
          sendError(res, 405, `Operation "${opName}" requires POST.`, "METHOD_NOT_ALLOWED");
          return;
        }
        await this.handleRunModule(req, res, moduleId);
        return;
      }
      sendError(res, 404, `No registered operation named "${opName}".`, "OP_NOT_FOUND");
      return;
    }

    let input: unknown = {};
    if (req.method === "POST") {
      let body: string;
      try { body = await readBody(req, maxBridgeBodyBytesForOperation(opName)); } catch (err) { sendBodyReadError(res, err); return; }
      try {
        input = JSON.parse(body);
      } catch {
        sendError(res, 400, "Invalid JSON in request body.", "INVALID_JSON");
        return;
      }
    } else if (req.method === "GET") {
      input = operationQueryInput(url ?? new URL(req.url ?? "/", "http://localhost"));
    }

    const validationIssues = validateOperationInput(
      op.inputSchema,
      input,
      "$",
      op.validationMaxNodes ? { maxNodes: op.validationMaxNodes } : undefined,
    );
    if (validationIssues.length > 0) {
      sendJson(res, 422, {
        error: `Operation "${opName}" input failed schema validation.`,
        code: "OP_INPUT_INVALID",
        issues: validationIssues.slice(0, 50),
      });
      return;
    }

    const revisionPolicy = getOperationRevisionPolicy(op);
    const sourcePath = operationRevisionTarget(input, revisionPolicy);
    const expectedRevision = this.expectedRevisionForResponse(res);
    if (operationRequiresWrites(op, input) && revisionPolicy.mode === "source" && !expectedRevision) {
      sendError(res, 428, "This operation requires If-Match from GET /plasmids/:name (molbio_read_plasmid) for its source note.", "REVISION_REQUIRED");
      return;
    }
    if (expectedRevision && revisionPolicy.mode === "source" && !sourcePath) {
      sendError(
        res,
        400,
        `Operation "${opName}" requires one of its declared source path fields when If-Match is supplied.`,
        "OP_REVISION_TARGET_REQUIRED",
      );
      return;
    }

    const sourceFile = expectedRevision && sourcePath
      ? this.app.vault.getAbstractFileByPath(sourcePath)
      : undefined;
    if (expectedRevision && sourcePath && !(sourceFile instanceof TFile)) {
      sendError(
        res,
        404,
        `Operation source note not found: ${sourcePath}`,
        "OP_SOURCE_NOT_FOUND",
      );
      return;
    }

    try {
      const writeIntent = operationWriteIntent(op, input);
      const mutation = responseMutationContexts.get(res);
      if (mutation && op.name === "inventory_bulk_import") {
        // Only the fingerprint belongs in history. The one-use token stays with the caller.
        const receipt = (input as { previewReceipt?: { fingerprint?: unknown } } | null)?.previewReceipt;
        if (typeof receipt?.fingerprint === "string") {
          mutation.bulkPreviewFingerprint = normalizeVaultRevision(receipt.fingerprint) ?? undefined;
        }
      }
      if (mutation && sourcePath && expectedRevision) {
        const parentPaths = mutation.parentPaths ??= new Set((mutation.parents ?? []).map((parent) => parent.path));
        if (!parentPaths.has(sourcePath)) {
          parentPaths.add(sourcePath);
          (mutation.parents ??= []).push({ path: sourcePath, revision: expectedRevision });
        }
      }
      const responseMutationContext = responseMutationContexts.get(res);
      let goldenGateOutput: { path: string; note: string } | undefined;
      const context: OperationExecutionContext = {
        actor: bridgeActorForResponse(res),
        contextPath: operationContextPath(input),
        requestId: firstHeaderValue(req.headers["idempotency-key"]) ?? undefined,
        expectedRevision,
        writeIntent,
        signal: requestDisconnectSignal(req, res),
        afterCloningProductWrite: async (saved) => {
          if (!(saved.file instanceof TFile)) throw new Error("Cloning output is unavailable.");
          const path = saved.file.path;
          await this.recordBridgeCloningActivity(saved.file, "golden-gate", saved.parentTargets, saved.product as Plasmid,
            res, {}, saved.sourceRevisions, (note) => { goldenGateOutput = { path, note }; }, saved.expectedOutput);
        },
        prepareMutation: async (plan: { method: string; path: string; source?: string; next?: string; revision?: string; parents?: Array<{ path: string; revision: string }> }) => {
          if (mutation && plan.parents?.length) {
            const parentPaths = mutation.parentPaths ??= new Set((mutation.parents ?? []).map((item) => item.path));
            const targetParents = mutation.parents ??= [];
            for (const parent of plan.parents) {
              if (parentPaths.has(parent.path)) continue;
              parentPaths.add(parent.path);
              targetParents.push(parent);
            }
          }
          if (plan.next !== undefined) await this.prepareAgentTextWrite(res, plan.path, plan.source, plan.next);
          else {
            const nextPlannedCount = (mutation?.plannedTargets?.length ?? 0) + (mutation?.plannedTargetIndexes?.has(plan.path) ? 0 : 1);
            if (mutation?.operation === "inventory_bulk_import" && (mutation.bulkCompactChanges || nextPlannedCount > AGENT_LEDGER_BULK_SUMMARY_THRESHOLD)) {
              mutation.bulkCompactChanges = true;
              await this.prepareAgentWrite(res, [{ path: plan.path, ...(plan.revision ? { revision: plan.revision } : {}) }], {
                batchSummary: {
                  compact: true,
                  plannedCount: nextPlannedCount,
                  firstPath: mutation.plannedTargets?.[0]?.path ?? plan.path,
                  lastPath: plan.path,
                  ...(plan.revision ? { lastRevision: plan.revision } : {}),
                },
              });
            } else {
              const previous = mutation?.changes as { mutations?: unknown[] } | undefined;
              const nextMutations = [...(previous?.mutations ?? []), { method: plan.method, path: plan.path }];
              await this.prepareAgentWrite(res, [{ path: plan.path, ...(plan.revision ? { revision: plan.revision } : {}) }], { ...previous, mutations: nextMutations });
            }
          }
        },
        reportMutationState: (state: {
          didMutate: boolean;
          clientDisconnectedAfterCommit: boolean;
          targets?: Array<{ path: string; revision?: string }>;
          parents?: Array<{ path: string; revision: string }>;
        }) => {
          if (!responseMutationContext) return;
          responseMutationContext.didMutate = state.didMutate;
          responseMutationContext.clientDisconnectedAfterCommit =
            state.clientDisconnectedAfterCommit;
          if (state.targets?.length) {
            responseMutationContext.targets = state.targets;
            // Revision updates must target the objects in the new ledger snapshot.
            responseMutationContext.targetByPath = undefined;
          }
          if (state.parents?.length) {
            const parentPaths = responseMutationContext.parentPaths ??= new Set((responseMutationContext.parents ?? []).map((item) => item.path));
            const targetParents = responseMutationContext.parents ??= [];
            for (const parent of state.parents) {
              if (parentPaths.has(parent.path)) continue;
              parentPaths.add(parent.path);
              targetParents.push(parent);
            }
          }
        },
        ...(expectedRevision && sourcePath
          ? {
            beforeWrite: () => this.assertOperationSourceRevision(sourcePath, expectedRevision),
          }
          : {}),
      };
      const execute = async () => {
        // A source-bound preview must not silently compute from stale input.
        // Write executions re-check immediately before every guarded
        // mutation; previews have no mutation hook, so validate once here.
        if (writeIntent === "preview" && expectedRevision && sourcePath) {
          await this.assertOperationSourceRevision(sourcePath, expectedRevision);
        }
        return op.execute(input, this.app, context);
      };
      const result = sourceFile instanceof TFile
        ? await this.withFileMutationLock(sourceFile, execute)
        : await execute();
      if (opName === "golden_gate_create_construct" && writeIntent !== "preview") {
        const saved = result as { path?: string; revision?: string; output?: { path: string; revision: string }; outputPath?: string; action?: string; parentTargets?: Record<string, unknown>[]; plasmid?: Plasmid; note?: string };
        if (saved.action !== "skipped" && saved.plasmid) {
          if (!goldenGateOutput || goldenGateOutput.path !== saved.outputPath) {
            throw new Error("The committed Golden Gate output is unavailable.");
          }
          const { path, note } = goldenGateOutput;
          // Keep the reviewed sources alongside the output receipt for ledger settlement.
          if (mutation) (mutation.parents ??= []).push(...(saved.parentTargets ?? []).flatMap(({ path, revision }) =>
            typeof path === "string" && typeof revision === "string" ? [{ path, revision }] : []));
          // Activity provides the bytes this save wrote while holding the output lease.
          const revision = computeVaultRevision(note);
          if (saved.note !== undefined) saved.note = note;
          saved.path = path;
          saved.revision = revision;
          saved.output = { path, revision };
          markResponseMutationCommitted(res, path, revision);
        }
      }
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof OperationCommittedWithPostprocessingError) {
        const responseMutationContext = responseMutationContexts.get(res);
        if (responseMutationContext) {
          responseMutationContext.didMutate = true;
          responseMutationContext.targets = err.targets;
          responseMutationContext.targetByPath = undefined;
        }
        sendCommittedPostprocessingReceipt(res, err);
        return;
      }
      if (err instanceof OperationSourceError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.sourcePath ? { sourcePath: err.sourcePath } : {}),
        });
        return;
      }
      if (err instanceof OperationPreviewWriteError) {
        sendError(res, 500, err.message, err.code);
        return;
      }
      if (err instanceof NotebookExportPrivacyError) {
        sendJson(res, 422, {
          error: err.message,
          code: "EXPORT_PRIVACY_REFUSED",
          reason: err.code,
          sourcePath: err.sourcePath,
          ...(err.target ? { target: err.target } : {}),
        });
        return;
      }
      if (err instanceof NotebookExportPlanError) {
        // Keep planner failures machine-readable for HTTP and MCP clients;
        // callers can distinguish a missing/private/malformed root without
        // scraping the human-facing message.
        sendJson(res, 422, {
          error: err.message,
          code: "EXPORT_PLAN_INVALID",
          failure: err.failure,
        });
        return;
      }
      if (err instanceof BridgeHttpError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.extras ?? {}),
        });
        return;
      }
      if (err instanceof WritePreviewReceiptError) {
        sendError(res, err.status, err.message, err.code);
        return;
      }
      if (err instanceof StaleCloningProductError) {
        sendJson(res, 409, { code: err.code, error: err.message, sourcePath: err.sourcePath,
          productPath: err.productPath, staleFlagged: err.flagged });
        return;
      }
      if (err instanceof CreatedOutputPartialCommitError) {
        const mutation = responseMutationContexts.get(res);
        // A failed overwrite cannot claim ownership of an edited output.
        if (opName === "golden_gate_create_construct" && mutation) {
          mutation.targets = err.targets;
          mutation.targetByPath = undefined;
        }
        this.sendPartialCloningCommit(res, err);
        return;
      }
      if (err instanceof InventoryWriteReadbackError) {
        sendJson(res, 422, { error: err.message, code: "INVENTORY_READBACK_REFUSED", field: err.field });
        return;
      }
      if (this.sendBridgeWriteErrorResponse(res, err)) return;
      sendError(res, 500, "Operation failed.", "OP_FAILED");
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Local module handlers
  // ──────────────────────────────────────────────────────────────────────────

  private activeVaultRoot(): string | undefined {
    const adapter = this.app.vault.adapter as typeof this.app.vault.adapter & { getBasePath?: () => string };
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : undefined;
  }

  private currentModuleConfigs(): LocalModuleConfig[] {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, { settings?: { moduleConfigs?: LocalModuleConfig[] } }> } })
      .plugins?.plugins;
    const live = getMolBioPlugin(registry)?.settings?.moduleConfigs;
    return (live ?? this.moduleConfigs ?? []).map((config) => normalizeLocalModuleConfig(config));
  }

  private moduleRunOptions(signal?: AbortSignal): LocalModuleRunOptions {
    if (this.moduleRunsStopping) {
      throw new BridgeHttpError(503, "LOCAL_MODULE_RUNS_STOPPING", "Local module execution is stopping with the bridge.");
    }
    return {
      scope: this.moduleRunScope,
      signal,
      requireAgentApproval: true,
      vaultRoot: this.activeVaultRoot(),
    };
  }

  private agentVisibleModules(): LocalModuleConfig[] {
    return this.currentModuleConfigs().filter((config) =>
      isLocalModuleAgentExposed(config, { vaultRoot: this.activeVaultRoot() }));
  }

  /** POST /modules/drafts — persist a disabled agent draft without running it. */
  private async handleSubmitModuleDraft(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try { bodyText = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const rawConfig = (body as Record<string, unknown>).config;
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
      sendError(res, 400, 'Provide a module config object in "config".', "INVALID_FIELD");
      return;
    }
    const plugin = this.molbioSettingsPlugin();
    if (!canSaveSettingsCollections(plugin)) {
      sendError(res, 503, "Module settings are unavailable; the draft was not saved.", "MODULE_SETTINGS_UNAVAILABLE");
      return;
    }

    const vaultRoot = this.activeVaultRoot();
    const staged = stageLocalModuleAgentDraft(rawConfig, { vaultRoot });
    const modules = this.currentModuleConfigs();
    const existing = modules.find((config) => config.id === staged.id);
    if (existing) {
      if (existing.agentDraft
        && localModuleConfigSecurityDigest(existing) === localModuleConfigSecurityDigest(staged)) {
        const review = getLocalModuleAgentDraftReview(existing, { vaultRoot });
        sendJson(res, 200, {
          draftId: existing.agentDraft.draftId,
          status: review?.status ?? existing.agentDraft.status,
          label: existing.label,
          validation: { ok: review?.validationErrors.length === 0, errors: review?.validationErrors ?? [] },
          probeResult: review?.probeResult ?? null,
          nextStep: "This config already has a draft. Ask the user to review it in MolBio Module Manager.",
        });
        return;
      }
      sendJson(res, 409, {
        error: `Module id "${staged.id}" is already in use. Choose a new id; the existing module or draft was not changed.`,
        code: "MODULE_ID_CONFLICT",
      });
      return;
    }

    const next = [...modules, staged];
    const pendingMutation = responseMutationContexts.get(res);
    if (pendingMutation) { pendingMutation.parents = [{ path: "settings:module-configs", revision: computeVaultRevision(JSON.stringify(modules)) }]; pendingMutation.summary = `Submitted module draft ${staged.label}`; }
    await this.prepareAgentWrite(res, [{ path: "settings:module-configs", revision: computeVaultRevision(JSON.stringify(next)) }], { addedModuleDraft: { id: staged.id, label: staged.label } });
    if (JSON.stringify(this.currentModuleConfigs()) !== JSON.stringify(modules)) {
      sendError(res, 409, "Module settings changed while the draft was being recorded; review the current settings and retry.", "REVISION_CONFLICT");
      return;
    }
    try {
      await this.saveSettingsCollections(plugin, { moduleConfigs: next }, res);
    } catch (error) {
      if (error instanceof BridgeHttpError) {
        sendError(res, error.status, error.message, error.code);
        return;
      }
      sendError(res, 500, "Module draft could not be saved; no draft was added.", "MODULE_DRAFT_SAVE_FAILED");
      return;
    }
    this.setModuleConfigs(plugin.settings.moduleConfigs ?? next);
    markResponseMutationCommitted(res, "settings:module-configs", computeVaultRevision(JSON.stringify(next)));
    const mutation = responseMutationContexts.get(res);
    if (mutation) {
      mutation.parents = [{ path: "settings:module-configs", revision: computeVaultRevision(JSON.stringify(modules)) }];
      mutation.summary = `Submitted module draft ${staged.label}`;
    }
    const review = getLocalModuleAgentDraftReview(staged, { vaultRoot });
    this.onModuleDraftSubmitted?.(staged.agentDraft!.draftId, staged.label);
    sendJson(res, 201, {
      draftId: staged.agentDraft!.draftId,
      status: review?.status ?? "pending",
      label: staged.label,
      validation: {
        ok: review?.validationErrors.length === 0,
        errors: review?.validationErrors ?? [],
        warnings: validateLocalModuleConfig(staged, { vaultRoot }).warnings,
      },
      probeResult: null,
      nextStep: "The draft is disabled and was not executed. Tell the user to click Review in the MolBio notice; only the user can approve it.",
    });
  }

  /** GET /modules/drafts/:draftId — return current human-review state. */
  private async handleGetModuleDraft(res: ServerResponse, draftId: string): Promise<void> {
    if (!draftId) {
      sendError(res, 400, "Draft id is required.", "INVALID_FIELD");
      return;
    }
    const config = this.currentModuleConfigs().find((moduleConfig) => moduleConfig.agentDraft?.draftId === draftId);
    if (!config) {
      sendError(res, 404, `No module draft named "${draftId}".`, "MODULE_DRAFT_NOT_FOUND");
      return;
    }
    const review = getLocalModuleAgentDraftReview(config, { vaultRoot: this.activeVaultRoot() });
    if (!review) {
      sendError(res, 404, `No module draft named "${draftId}".`, "MODULE_DRAFT_NOT_FOUND");
      return;
    }
    const { agentDraft: _privateReviewRecord, ...reviewConfig } = review.config;
    sendJson(res, 200, {
      draftId: review.draftId,
      status: review.status,
      submittedAt: review.submittedAt,
      config: reviewConfig,
      validation: {
        ok: review.validationErrors.length === 0,
        errors: review.validationErrors,
      },
      probeResult: review.probeResult ?? null,
      fixtureTestResult: review.fixtureTestResult ?? null,
      nextStep: review.status === "approved"
        ? "This exact config was approved in MolBio and can be discovered through molbio_list_modules."
        : review.status === "rejected"
          ? "A person rejected this draft in MolBio. Submit a revised config with a new module id to request another review."
          : review.status === "changed-since-approval"
            ? "The config changed after approval. It is no longer exposed to agents and needs a new human review in MolBio."
            : "The draft is disabled. Ask the user to click Review in the MolBio notice; only the user can approve it.",
    });
  }

  /** GET /modules — list enabled, agent-visible local modules. */
  private async handleListModules(res: ServerResponse): Promise<void> {
    const modules = this.agentVisibleModules().map((config) => {
      const vaultRoot = this.activeVaultRoot();
      const health = buildModuleHealthCheck(config, new Date().toISOString(), { vaultRoot });
      return {
        id: config.id,
        label: config.label,
        description: config.description,
        kind: config.kind,
        inputFormat: config.inputFormat,
        outputFormat: config.outputFormat,
        ...moduleContract(config, { vaultRoot }),
        timeoutMs: config.timeoutMs,
        agentEnabled: config.agentEnabled,
        enabled: config.enabled,
        health,
      };
    });
    sendJson(res, 200, {
      modules,
      count: modules.length,
      note: "Only enabled modules with agent exposure are listed through the bridge.",
    });
  }

  /** POST /modules/:id/probe — validate an enabled, agent-visible module. */
  private async handleProbeModule(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    if (this.allowLocalModuleRuns !== true) {
      sendError(
        res,
        403,
        "Local module runs are disabled. Enable in plugin settings.",
        "LOCAL_MODULE_RUNS_DISABLED",
      );
      return;
    }
    // Probe payloads are intentionally ignored, but they must still obey the
    // normal body-size and slow-client deadline before a child is started.
    try {
      await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }
    const config = this.agentVisibleModules().find((moduleConfig) => moduleConfig.id === id);
    if (!config) {
      sendError(res, 404, `No enabled agent-visible module named "${id}".`, "MODULE_NOT_FOUND");
      return;
    }
    const vaultRoot = this.activeVaultRoot();
    const validation = validateLocalModuleConfig(config, { vaultRoot });
    const health = await probeLocalModuleCommand(
      config,
      new Date().toISOString(),
      { ...this.moduleRunOptions(requestDisconnectSignal(req, res)), vaultRoot },
    );
    sendJson(res, 200, {
      id: config.id,
      label: config.label,
      ok: validation.ok && health.ok,
      health,
      contract: moduleContract(config, { vaultRoot }),
      errors: validation.errors,
      warnings: validation.warnings,
    });
  }

  /** POST /modules/:id/run — run an enabled, agent-visible local module. */
  private async handleRunModule(req: IncomingMessage, res: ServerResponse, id: string, compactResponse = false): Promise<void> {
    if (this.allowLocalModuleRuns !== true) {
      sendError(
        res,
        403,
        "Local module runs are disabled. Enable in plugin settings.",
        "LOCAL_MODULE_RUNS_DISABLED",
      );
      return;
    }
    const config = this.agentVisibleModules().find((moduleConfig) => moduleConfig.id === id);
    if (!config) {
      sendError(res, 404, `No enabled agent-visible module named "${id}".`, "MODULE_NOT_FOUND");
      return;
    }
    let bodyText: string;
    try { bodyText = await readBody(req); } catch (err) { sendBodyReadError(res, err); return; }
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;
    if (b.saveLocation !== undefined && b.saveLocation !== "beside" && b.saveLocation !== "inside") {
      sendError(res, 400, 'saveLocation must be "beside" or "inside".', "INVALID_FIELD");
      return;
    }
    if (b.saveLocation === "inside" && b.source === undefined) {
      sendError(res, 400, 'saveLocation "inside" requires a source note.', "INVALID_FIELD");
      return;
    }
    const reportControlError = validateModuleReportControls(b);
    if (reportControlError) {
      sendError(res, 400, reportControlError, "INVALID_FIELD");
      return;
    }
    const providedInputs = ["input", "sequences", "json", "source"].filter((key) => b[key] !== undefined);
    if (providedInputs.length > 1) {
      sendError(res, 400, 'Provide exactly one of "input", "sequences", "json", or "source".', "INVALID_FIELD");
      return;
    }
    const guideScanReference = guideScanReferenceForConfig(config);
    if (guideScanReference && typeof b.input !== "string") {
      sendError(res, 400, "GuideScan2 requires a guide batch in its CSV input format.", "INVALID_FIELD");
      return;
    }
    if (b.sequences !== undefined && !Array.isArray(b.sequences)) {
      sendError(res, 400, '"sequences" must be an array of name/sequence objects.', "INVALID_FIELD");
      return;
    }
    if (b.json !== undefined && (!b.json || typeof b.json !== "object" || Array.isArray(b.json))) {
      sendError(res, 400, '"json" must be a JSON object.', "INVALID_FIELD");
      return;
    }
    const sourceRequest = moduleSourceRequest(b);
    let sourceRange: ModuleSourceRange | undefined;
    let fastaSource: ModuleFastaSource | undefined;
    let sourceFile: TFile | undefined;
    let selectedSequence: string | undefined;
    let inputText = moduleInputText(b);
    if (sourceRequest) {
      if (inputText !== null) {
        sendError(res, 400, "Provide source or caller-supplied input, not both.", "INVALID_FIELD");
        return;
      }
      const entry = this.app.vault.getAbstractFileByPath(sourceRequest.path);
      if (!(entry instanceof TFile)) {
        sendError(res, 404, `Source note not found: ${sourceRequest.path}`, "SOURCE_NOT_FOUND");
        return;
      }
      sourceFile = entry;
      const sourceText = await this.readVaultText(entry);
      try { assertModuleSourceRevision(sourceText, sourceRequest.revision); }
      catch (error) { sendError(res, 409, (error as Error).message, "REVISION_CONFLICT"); return; }
      const block = extractFirstPlasmidBlock(sourceText);
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (!parsed?.ok || !parsed.plasmid.sequence) {
        sendError(res, 422, "The source note needs a valid plasmid block with sequence.", "SOURCE_SEQUENCE_REQUIRED");
        return;
      }
      try {
        selectedSequence = selectedModuleSequence(parsed.plasmid, sourceRequest.start, sourceRequest.end);
      } catch (error) {
        sendError(res, 400, error instanceof Error ? error.message : "Invalid source range.", "INVALID_FIELD");
        return;
      }
      sourceRange = {
        path: entry.path, revision: sourceRequest.revision,
        start: sourceRequest.start, end: sourceRequest.end,
        length: parsed.plasmid.length, selectedLength: selectedSequence.length,
        topology: parsed.plasmid.topology,
      };
      try {
        const prepared = prepareModuleSourceInput(config, parsed.plasmid.name, selectedSequence, sourceRange);
        inputText = prepared.text;
        fastaSource = prepared.fastaSource;
      } catch (error) {
        sendError(res, 422, error instanceof Error ? error.message : "Unsupported module source input.", "MODULE_SOURCE_INPUT_REFUSED");
        return;
      }
    }
    if (inputText == null || inputText.trim().length === 0) {
      sendError(res, 400, 'Provide "input" text or "sequences" for module execution.', "INVALID_FIELD");
      return;
    }
    let guideScanQueries: GuideScanQuery[] | undefined;
    if (guideScanReference) {
      try {
        guideScanQueries = parseGuideScanInput(inputText);
        inputText = prepareGuideScanInput(guideScanQueries);
      }
      catch (error) {
        sendError(res, 400, safeErrorMessage(error), "INVALID_FIELD");
        return;
      }
    }
    const signal = requestDisconnectSignal(req, res);
    let indexSnapshot: GuideScanIndexSnapshot | undefined;
    if (guideScanReference) {
      try {
        indexSnapshot = await captureGuideScanIndexSnapshot(guideScanReference, signal);
        assertGuideScanIndexApproved(config, indexSnapshot);
      } catch (error) {
        if (!signal.aborted) sendError(res, 422, safeErrorMessage(error), "GUIDESCAN_REFERENCE_UNAVAILABLE");
        return;
      }
    }
    const result = await runLocalModuleCommand(
      config,
      {
        text: inputText,
        filename: guideScanReference ? "input.csv"
          : config.inputFormat === "json" ? "input.json" : config.inputFormat === "text" ? "input.txt" : "input.fasta",
      },
      this.moduleRunOptions(signal),
    );
    if (sourceRequest) {
      const current = await this.readVaultText(sourceFile!);
      try { assertModuleSourceRevision(current, sourceRequest.revision); }
      catch (error) { sendError(res, 409, (error as Error).message, "REVISION_CONFLICT"); return; }
    }
    let typedResult: ReturnType<typeof parseModuleTypedResult> = null;
    let guideScanProvenance: GuideScanProvenance | null = null;
    let guideScanReview: string | undefined;
    let guideScanOutput: string | undefined;
    if (result.ok && indexSnapshot) {
      try {
        await assertGuideScanIndexSnapshotCurrent(indexSnapshot);
      } catch (error) {
        if (!signal.aborted) sendError(res, 422, safeErrorMessage(error), "GUIDESCAN_REFERENCE_CHANGED");
        return;
      }
      guideScanProvenance = guideScanProvenanceForResult(config, result, indexSnapshot);
    }
    if (result.ok && guideScanReference && !guideScanProvenance) {
      sendError(res, 422, "GuideScan2 did not attest the configured reference index.", "MALFORMED_MODULE_OUTPUT");
      return;
    }
    if (result.ok) {
      try {
        typedResult = parseModuleTypedResult(result.outputText, config.id, config.reportKind, sourceRange, selectedSequence);
        if (guideScanProvenance && guideScanQueries) {
          const parsedGuideScan = parseGuideScanResult(result.outputText, guideScanQueries, guideScanProvenance);
          guideScanReview = formatGuideScanReview(parsedGuideScan);
          guideScanOutput = serializeGuideScanReview(parsedGuideScan);
        }
      } catch (error) {
        sendError(res, 422, error instanceof Error ? error.message : "Malformed module output.", "MALFORMED_MODULE_OUTPUT");
        return;
      }
    }
    // On failure, the generic runner can duplicate command diagnostics in
    // outputText. GuideScan exposes only normalized, reference-bound output.
    const publishedResult = guideScanReference
      ? { ...result, outputText: guideScanOutput ?? "", stdout: "", stderr: "" }
      : result;
    const wantsReport = moduleWriteIntent(b) === "write";
    const actor = bridgeActorForResponse(res);
    const reportOutput = publishedResult.outputText || publishedResult.stdout || publishedResult.stderr || "(no output)";
    const exceedsReportCap = Buffer.byteLength(reportOutput, "utf8") > MAX_COMPLETE_MODULE_REPORT_BYTES;
    const missingGuideScanReview = guideScanReference && guideScanOutput === undefined;
    let report;
    if (wantsReport && result.status !== "cancelled" && this.allowWrites === true && !missingGuideScanReview) {
      if (exceedsReportCap) {
        const mutation = responseMutationContexts.get(res);
        if (mutation) mutation.didMutate = false;
        report = { saved: false, reason: "The output exceeds the 1 MiB complete-report cap. Use an artifact export workflow for the complete output." };
      } else {
        report = await this.saveModuleRunReport(config, publishedResult, inputText, actor, res, sourceRange, typedResult, fastaSource, b.saveLocation === "inside" ? "inside" : "beside", guideScanProvenance, guideScanReview);
      }
    } else {
      report = {
        saved: false,
        reason: result.status === "cancelled"
          ? "Bridge stopped before the module report could be persisted."
          : wantsReport && missingGuideScanReview
          ? "GuideScan2 did not produce a validated result to save."
          : wantsReport
          ? "HTTP bridge writes are disabled; enable writes to persist module run reports."
          : "saveReport was false.",
      };
    }
    // A failed run can still complete the requested write by saving its report.
    // Keep the module failure alongside the durable, non-retryable receipt.
    const failedReportSaved = !result.ok && report.saved;
    const { attestation: _internalAttestation, ...publicResult } = publishedResult;
    const response = {
      ...publicResult,
      ...(sourceRange ? { source: sourceRange } : {}),
      ...(fastaSource ? { fastaSource } : {}),
      ...(typedResult ? { typedResult } : {}),
      ...(guideScanReview ? { guideScanReview } : {}),
      report,
      ...(failedReportSaved ? {
        completed: true,
        outcome: "COMMITTED",
        retrySafe: false,
        nonRetryable: true,
      } : {}),
      provenance: {
        actor,
        operationId: "local-module",
        moduleId: config.id,
        moduleLabel: config.label,
        toolClass: config.toolClass,
        reportKind: config.reportKind,
        configSha256: localModuleConfigSecurityDigest(config),
        executableSha256: result.attestation?.executable.sha256,
        executionManifestSha256: result.attestation?.executionManifestSha256,
        ...(guideScanProvenance ? { guideScanReference: guideScanProvenance } : {}),
        inputSummary: `${config.inputBinding?.mode ?? "file"} ${config.inputFormat}`,
        resultStatus: result.status,
      },
    };
    const status = result.ok || failedReportSaved ? 200 : 422;
    if (compactResponse) {
      sendJson(res, status, compactModuleRunResult(response));
      return;
    }
    const preview = moduleResultMarkdown(typedResult, truncateForReport(reportOutput));
    const legacyResponse = {
      ...response,
      preview: fastaSource && !typedResult ? `${moduleFastaSourceDescription(fastaSource)}\n\n${preview}` : preview,
    };
    sendJson(res, status, exceedsReportCap && Buffer.byteLength(JSON.stringify(legacyResponse), "utf8") > MAX_BRIDGE_JSON_RESPONSE_BYTES
      ? compactModuleRunResult(response) : legacyResponse);
  }

  private async saveModuleRunReport(
    config: LocalModuleConfig,
    result: Awaited<ReturnType<typeof runLocalModuleCommand>>,
    inputText: string,
    actor: string,
    res: ServerResponse,
    sourceRange?: ModuleSourceRange,
    typedResult?: ModuleTypedResult | null,
    fastaSource?: ModuleFastaSource,
    saveLocation: "beside" | "inside" = "beside",
    guideScanProvenance?: GuideScanProvenance | null,
    guideScanReview?: string,
  ): Promise<{ saved: boolean; path?: string; reason?: string }> {
    const now = new Date();
    const completeOutput = completeModuleReportOutput(result.outputText || result.stdout || result.stderr || "(no output)");
    const rawOutput = fenceModuleOutput(completeOutput);
    const fastaDescription = fastaSource ? `${moduleFastaSourceDescription(fastaSource)}\n\n` : "";
    const reportOutput = (typedResult ? `${moduleResultMarkdown(typedResult, completeOutput)}\n\n` : "") + fastaDescription + rawOutput;
    if (saveLocation === "inside" && sourceRange) {
      const file = this.app.vault.getAbstractFileByPath(sourceRange.path);
      if (!(file instanceof TFile)) throw new BridgeHttpError(404, "SOURCE_NOT_FOUND", "The source note was removed.");
      await this.processFileMutation(file, (source) =>
        `${source.trimEnd()}\n\n## ${config.label} · ${now.toLocaleString()}\n\nRange: ${sourceRange.start}..${sourceRange.end} · Source revision: ${sourceRange.revision}\n\n${reportOutput}\n`, sourceRange.revision as VaultRevision, res);
      return { saved: true, path: file.path };
    }
    const folder = sourceRange ? sourceRange.path.split("/").slice(0, -1).join("/") : configuredReportFolder(this.app);
    const stamp = localDateTimeStamp(now);
    const create = () => this.withGeneratedOutputPath(
      `Module ${config.id} ${stamp}`,
      {
        folder,
        fallback: `module-${config.id}-report`,
      },
      async (naming) => {
        // Use the same authoritative bytes for freshness and classification,
        // after asynchronous folder preparation and under the source lock.
        let isPrivate = false;
        if (sourceRange) {
          const file = this.app.vault.getAbstractFileByPath(sourceRange.path);
          if (!(file instanceof TFile)) throw new BridgeHttpError(404, "SOURCE_NOT_FOUND", "The source note was removed.");
          const source = await this.readVaultText(file);
          this.assertVaultRevision(source, sourceRange.revision as VaultRevision);
          const metadata = parseSourceFrontmatter(source);
          if (metadata.present && !metadata.frontmatter) {
            throw new BridgeHttpError(422, "SOURCE_PRIVACY_UNREADABLE", "Cannot read the source frontmatter privacy classification. Repair it and run the module again before saving.");
          }
          isPrivate = hasInlinePrivateTagInMarkdown(source) || isResearchFrontmatterPrivate(metadata.frontmatter ?? {});
        }
        const note = buildOperationReportNote({
          operationName: "local-module",
          isPrivate,
          ...(sourceRange ? { subject: { name: sourceRange.path.split("/").pop()!.replace(/\.md$/i, ""), path: sourceRange.path, type: "plasmid" } } : {}),
          status: result.ok ? "succeeded" : "failed",
          title: `${config.label} module report - ${now.toLocaleString()}`,
          summary: `${config.label} agent/module run ${result.ok ? "completed" : "failed"}.`,
          source: MOLBIO_REPORT_SOURCES.httpBridge,
          by: actor,
          createdAt: now.toISOString(),
          startedAt: result.startedAt,
          completedAt: result.completedAt,
          durationMs: result.durationMs,
          inputs: [
            { label: "Adapter", value: config.id },
            { label: "Tool class", value: config.toolClass ?? config.kind },
            { label: "Input characters", value: inputText.length },
            ...(sourceRange ? [
              { label: "Source note", value: sourceRange.path },
              { label: "Selected range", value: `${sourceRange.start}..${sourceRange.end}` },
              { label: "Source revision", value: sourceRange.revision },
            ] : []),
          ],
          outputs: [
            { label: "Status", value: result.status },
            { label: "Output characters", value: result.outputText.length },
          ],
          warnings: result.warnings,
          errors: result.errors,
          review: {
            outputLength: result.outputText.length,
            provenance: `module:${config.id}`,
            nextActions: ["Review this module output, inspect the adapter health, or continue from Notebook."],
          },
          frontmatter: {
            "molbio-module-id": config.id,
            "molbio-module-tool-class": config.toolClass ?? config.kind,
            "molbio-module-report-kind": config.reportKind ?? config.toolClass ?? config.kind,
            ...(sourceRange ? { "molbio-module-source-path": sourceRange.path } : {}),
          },
          sections: [
            {
              title: "Adapter contract",
              body: [
                "```json",
                JSON.stringify({
                  id: config.id,
                  label: config.label,
                  toolClass: config.toolClass,
                  commandPath: config.commandPath,
                  args: config.args,
                  inputBinding: config.inputBinding,
                  outputBinding: config.outputBinding,
                  inputFormat: config.inputFormat,
                  outputFormat: config.outputFormat,
                  reportKind: config.reportKind,
                  configSha256: localModuleConfigSecurityDigest(config),
                  executableSha256: result.attestation?.executable.sha256,
                }, null, 2),
                "```",
              ].join("\n"),
            },
            ...(guideScanProvenance ? [{
              title: "GuideScan2 reference",
              body: ["```json", JSON.stringify(guideScanProvenance, null, 2), "```"].join("\n"),
            }] : []),
            ...(guideScanReview ? [{ title: "GuideScan2 review", body: fenceModuleOutput(guideScanReview) }] : []),
            {
              title: "Module output",
              body: reportOutput,
            },
          ],
        });
        await this.prepareAgentTextWrite(res, naming.filePath, undefined, note);
        await ensureGeneratedOutputFolder(this.app, folder);
        if (sourceRange) await this.assertOperationSourceRevision(sourceRange.path, sourceRange.revision as VaultRevision);
        const created = await this.app.vault.create(naming.filePath, note);
        markResponseMutationCommitted(res, naming.filePath, computeVaultRevision(note));
        await logBridgeActivity(res,
          this.app,
          created,
          "agent-write",
          `${config.label} module report ${result.ok ? "completed" : "failed"}`,
          actor,
          {
            operationId: "local-module",
            actorClient: actor,
            outputNotePath: naming.filePath,
            artifactPaths: [naming.filePath],
            resultStatus: result.ok ? "succeeded" : "failed",
          },
        );
        return { saved: true, path: naming.filePath };
      },
    );
    if (!sourceRange) return create();
    const file = this.app.vault.getAbstractFileByPath(sourceRange.path);
    if (!(file instanceof TFile)) throw new BridgeHttpError(404, "SOURCE_NOT_FOUND", "The source note was removed.");
    return this.withFileMutationLock(file, async () => {
      await this.assertOperationSourceRevision(sourceRange.path, sourceRange.revision as VaultRevision);
      return create();
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Sanger trace endpoints
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * POST /sanger/parse
   * Body: { ab1Base64: string }
   * Decodes base64-encoded .ab1 bytes, parses them, returns JSON.
   * Analysis-only — does not write to vault.
   */
  private async handleSangerParse(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req, SANGER_PARSE_BODY_MAX_BYTES);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const ab1Base64 = b["ab1Base64"];
    if (typeof ab1Base64 !== "string" || ab1Base64.length === 0) {
      sendError(res, 400, '"ab1Base64" must be a non-empty base64 string.', "INVALID_FIELD");
      return;
    }

    let buffer: ArrayBuffer;
    try {
      const binaryStr = Buffer.from(ab1Base64, "base64");
      enforceBridgeSangerInputBudget(binaryStr.byteLength);
      buffer = binaryStr.buffer.slice(
        binaryStr.byteOffset,
        binaryStr.byteOffset + binaryStr.byteLength,
      );
    } catch (err) {
      if (err instanceof BridgeHttpError) throw err;
      sendError(res, 400, "Failed to decode base64 data.", "BASE64_ERROR");
      return;
    }

    enforceBridgeSangerPreflightBudget(buffer);
    const parsed = parseAb1(buffer);
    enforceBridgeSangerResultBudget(parsed);
    // Serialise channels map to plain object
    const channelsObj: Record<string, { base: string; values: number[] }> = {};
    for (const [k, v] of parsed.channels) {
      channelsObj[k] = v;
    }

    sendJson(res, 200, {
      ok: parsed.ok,
      sampleName: parsed.sampleName,
      untrusted: Boolean(parsed.untrusted),
      channels: channelsObj,
      baseCalls: parsed.baseCalls,
      traceLength: parsed.traceLength,
      errors: parsed.errors,
      warnings: parsed.warnings,
    });
  }

  /**
   * GET /sanger — list all .ab1 / .abi files in the vault.
   */
  private async handleSangerList(res: ServerResponse): Promise<void> {
    const traces = this.getSangerTraceFiles(false).map((f) => ({
      name: f.basename,
      path: f.path,
      extension: f.extension,
    }));
    sendJson(res, 200, traces);
  }

  /**
   * GET /sanger/:name — use a trace name or encode an exact vault path as
   * one segment. Prefix a root path with "./" to select it.
   */
  private async handleSangerDetail(res: ServerResponse, name: string): Promise<void> {
    const exactPath = name.includes("/") ? (name.startsWith("./") ? name.slice(2) : name) : null;
    const isExactTracePath = (path: string) => !/[\\\u0000-\u001f\u007f]/.test(path)
      && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
    if (exactPath === null ? !sanitizeName(name) : !isExactTracePath(exactPath)) {
      sendError(res, 400, "Invalid trace name: rejected due to path-traversal characters.", "INVALID_NAME");
      return;
    }

    const traceFiles = this.getSangerTraceFiles(true);
    const hasLegacyExtension = (file: TFile) => file.extension === "ab1" || file.extension === "abi";
    const lookupTraceName = (selector: string) => {
      const foldedName = selector.toLowerCase();
      const basenames = traceFiles.filter((file) => file.basename.toLowerCase() === foldedName);
      if (basenames.some(hasLegacyExtension)) return basenames;
      const filenames = traceFiles.filter((file) => file.name.toLowerCase() === foldedName);
      // Exact filename matches for lowercase .ab1/.abi files take precedence over uppercase-extension basename matches.
      return basenames.length && !filenames.some(hasLegacyExtension) ? basenames : filenames;
    };
    const matches = exactPath !== null
      ? traceFiles.filter((file) => file.path === exactPath)
      : lookupTraceName(name);
    if (matches.length > 1) {
      const candidates: { path: string; selector: string }[] = [];
      const exactSelectors: string[] = [];
      const nameSelectors: string[] = [];
      const renamePaths: string[] = [];
      for (const file of [...matches].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
        const path = file.path;
        const exactSelector = isExactTracePath(path) ? (path.includes("/") ? path : `./${path}`) : undefined;
        const nameSelector = [file.basename, file.name].find((candidate) => {
          if (!sanitizeName(candidate)) return false;
          const results = lookupTraceName(candidate);
          return results.length === 1 && results[0] === file;
        });
        if (exactSelector) exactSelectors.push(exactSelector);
        if (nameSelector) nameSelectors.push(nameSelector);
        const selector = nameSelector ?? exactSelector;
        if (selector) {
          candidates.push({ path, selector });
        } else {
          renamePaths.push(path);
        }
      }
      const exactHint = exactSelectors.length
        ? ` Use an exact vault path: ${exactSelectors.join(", ")}.` : "";
      const nameHint = nameSelectors.length ? ` Use a unique trace name: ${nameSelectors.join(", ")}.` : "";
      const renameHint = renamePaths.length
        ? ` To select ${renamePaths.map((path) => JSON.stringify(path)).join(" or ")}, first rename the file or its folder in the vault.` : "";
      sendJson(res, 409, {
        error: `More than one trace matches "${name}".${exactHint}${nameHint}${renameHint}`,
        code: "AMBIGUOUS_TRACE",
        candidates,
      });
      return;
    }
    const file = matches[0];

    if (!file) {
      sendError(res, 404, `No Sanger trace file found with name "${name}".`, "NOT_FOUND");
      return;
    }

    // Reject from metadata before allocating a binary buffer. Re-check after
    // reading in case the file changed between the vault listing and read.
    enforceBridgeSangerInputBudget(file.stat.size);

    let buffer: ArrayBuffer;
    try {
      buffer = await this.app.vault.readBinary(file);
    } catch {
      sendError(res, 500, "Failed to read the requested trace file.", "READ_ERROR");
      return;
    }
    enforceBridgeSangerInputBudget(buffer.byteLength);
    enforceBridgeSangerPreflightBudget(buffer);

    const parsed = parseAb1(buffer);
    enforceBridgeSangerResultBudget(parsed);
    const channelsObj: Record<string, { base: string; values: number[] }> = {};
    for (const [k, v] of parsed.channels) {
      channelsObj[k] = v;
    }

    sendJson(res, 200, {
      ok: parsed.ok,
      path: file.path,
      sampleName: parsed.sampleName,
      untrusted: Boolean(parsed.untrusted),
      channels: channelsObj,
      baseCalls: parsed.baseCalls,
      traceLength: parsed.traceLength,
      errors: parsed.errors,
      warnings: parsed.warnings,
    });
  }

  /**
   * POST /sanger/align
   * Body: { traceName: exact path or unique basename, referencePlasmid: string, region?: string, qualityTrim?: 20,
   *         reviewedSpan?: "516..972", decisions?: [{ difference: "716:T>A" | "715:->AA", decision: "accepted" | "rejected", reason? }] }
   * A "read-error" decision is refused: it needs a second read that calls the reference base.
   * Aligns the base calls of a trace against a reference plasmid's sequence,
   * after the viewer's Q20 end trim (qualityTrim: 0 keeps every call; a region
   * is aligned as given unless qualityTrim is set); the response's qualityTrim
   * gives the threshold and the raw trace bases used.
   * The verdict uses the same reviewed span and difference decisions as the Sanger review.
   * Analysis-only — does not write to vault.
   */
  private async handleSangerAlign(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch (err) {
      sendBodyReadError(res, err);
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      sendInvalidJson(res);
      return;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendInvalidBody(res);
      return;
    }
    const b = body as Record<string, unknown>;

    const traceName = b["traceName"];
    const refName   = b["referencePlasmid"];
    const referenceUrl = exactTargetUrl(
      b,
      ["referencePath", "path"],
      ["referenceId", "id"],
    );
    const hasExactReference =
      referenceUrl.searchParams.has("path") || referenceUrl.searchParams.has("id");

    if (typeof traceName !== "string" || traceName.trim().length === 0) {
      sendError(res, 400, '"traceName" is required.', "INVALID_FIELD");
      return;
    }
    if (
      (typeof refName !== "string" || refName.trim().length === 0) &&
      !hasExactReference
    ) {
      sendError(res, 400, 'Provide "referencePlasmid", "referencePath", or "referenceId".', "INVALID_FIELD");
      return;
    }

    // Find trace file
    const traceTarget = traceName.trim();
    const traceFiles = this.getSangerTraceFiles(false);
    const exactTrace = traceFiles.find((file) => file.path === traceTarget);
    const traceMatches = exactTrace ? [exactTrace] : traceFiles.filter((file) =>
      file.basename.toLowerCase() === traceTarget.toLowerCase()
      || file.name.toLowerCase() === traceTarget.toLowerCase());
    if (traceMatches.length > 1) {
      sendJson(res, 409, {
        error: `More than one trace matches "${traceTarget}". Set traceName to an exact vault path.`,
        code: "AMBIGUOUS_TRACE",
        candidates: traceMatches.map((file) => file.path).sort(),
      });
      return;
    }
    const traceFile = traceMatches[0];
    if (!traceFile) {
      sendError(res, 404, `No Sanger trace file found with name "${traceName}".`, "NOT_FOUND");
      return;
    }

    enforceBridgeSangerInputBudget(traceFile.stat.size);

    // Read + parse trace
    let traceBuffer: ArrayBuffer;
    try {
      traceBuffer = await this.app.vault.readBinary(traceFile);
    } catch {
      sendError(res, 500, "Failed to read the requested trace file.", "READ_ERROR");
      return;
    }
    enforceBridgeSangerInputBudget(traceBuffer.byteLength);
    enforceBridgeSangerPreflightBudget(traceBuffer);

    const parsed = parseAb1(traceBuffer);
    enforceBridgeSangerResultBudget(parsed);
    if (!parsed.ok) {
      sendError(res, 422, `Trace parse failed: ${parsed.errors.join("; ")}`, "PARSE_ERROR");
      return;
    }

    if (parsed.untrusted) {
      sendJson(res, 422, {
        error: "Damaged AB1 trace. Reload the original trace before aligning.", code: "UNTRUSTED_TRACE",
        proteinConsequences: indeterminateProteinConsequences("Untrusted trace. Protein consequences cannot be determined."),
      });
      return;
    }

    // Find reference plasmid
    const refFile = await this.resolveFileByNameOrPath(
      typeof refName === "string" ? refName.trim() : "",
      referenceUrl,
    );
    if (!refFile) {
      sendError(res, 404, "No plasmid note matched the supplied reference name/path/id.", "NOT_FOUND");
      return;
    }

    const refContent = await this.app.vault.read(refFile);
    const refBlock   = extractFirstPlasmidBlock(refContent);
    if (!refBlock) {
      sendError(res, 404, `File "${refFile.path}" does not contain a plasmid block.`, "NO_PLASMID_BLOCK");
      return;
    }

    const refResult = parsePlasmidBlock(refBlock);
    if (!refResult.ok || !refResult.plasmid.sequence) {
      sendError(res, 422, `Reference plasmid has no sequence attached.`, "NO_SEQUENCE");
      return;
    }

    // Regions use 1-based inclusive raw-trace coordinates. Keep the selected
    // input's offset separate from pairwise coordinates used for evidence.
    let traceSeq = parsed.baseCalls.map((bc) => bc.base).join("");
    let readOffset = 0;
    let readEnd = traceSeq.length;
    let region: string | undefined;
    const regionRaw = b["region"];
    if (regionRaw !== undefined && typeof regionRaw !== "string") {
      sendError(res, 400, '"region" must be a 1-based inclusive range such as "20:120".', "INVALID_FIELD");
      return;
    }
    if (typeof regionRaw === "string" && regionRaw.trim()) {
      const m = regionRaw.trim().match(/^(\d+)[:-](\d+)$/);
      const start = m ? Number(m[1]) : NaN;
      const end = m ? Number(m[2]) : NaN;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || start < 1 || end < start || end > traceSeq.length) {
        sendError(res, 400, `"region" must lie within trace bases 1–${traceSeq.length}, with start ≤ end.`, "INVALID_FIELD");
        return;
      }
      readOffset = start - 1;
      readEnd = end;
      region = `${start}:${end}`;
    }
    // The Sanger viewer trims low-quality ends at Q20 before it aligns; so does this
    // route by default. An explicit region is aligned as given unless qualityTrim is set.
    const threshold = b["qualityTrim"] ?? (region ? 0 : 20);
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 99) {
      sendError(res, 400, '"qualityTrim" must be a Phred score from 0 to 99; 0 keeps every base call.', "INVALID_FIELD");
      return;
    }
    // As in the viewer, a trace without quality values, or one the trim would empty, stays untrimmed.
    let untrimmed: string | undefined;
    if (threshold > 0) {
      const quality = parsed.baseCalls.map((bc) => bc.quality);
      const trim = trimByQuality(quality, threshold);
      if (!quality.some((q) => q > 0)) untrimmed = "The trace has no quality values.";
      else if (Math.min(readEnd, trim.end) <= Math.max(readOffset, trim.start)) untrimmed = `No base call${region ? ` in region ${region}` : ""} passes the Q${threshold} trim.`;
      else { readOffset = Math.max(readOffset, trim.start); readEnd = Math.min(readEnd, trim.end); }
    }
    const qualityTrim = { threshold, start: readOffset + 1, end: readEnd, ...(untrimmed ? { untrimmed } : {}) };
    traceSeq = traceSeq.slice(readOffset, readEnd);

    const referenceSeq = refResult.plasmid.sequence;
    let reviewedSpan: { start: number; end: number } | undefined;
    if (b["reviewedSpan"] !== undefined) {
      reviewedSpan = parseSangerReviewedSpan(b["reviewedSpan"], referenceSeq.length, refResult.plasmid.topology) ?? undefined;
      if (!reviewedSpan) {
        sendError(res, 400, `"reviewedSpan" must be reference bases such as "516..972", within 1–${referenceSeq.length}. A descending span crosses the origin and requires a circular reference.`, "INVALID_FIELD");
        return;
      }
    }
    // Same default as the Sanger review: the one feature named as an insert.
    const reviewedFeature = reviewedSpan ? undefined
      : defaultSangerReviewedFeature(refResult.plasmid.features ?? [], referenceSeq.length, refResult.plasmid.topology);
    if (reviewedFeature) reviewedSpan = { start: reviewedFeature.start, end: reviewedFeature.end };
    const differenceDecisions: SangerDifferenceDecision[] = [];
    const rawDecisions = b["decisions"] ?? [];
    const decidedAt = new Date().toISOString();
    for (const raw of Array.isArray(rawDecisions) ? rawDecisions : [null]) {
      const d = raw as Record<string, unknown> | null;
      const parsedDifference = parseSangerDifferenceKey(d?.difference);
      if (!d || !parsedDifference
        || (d.decision !== "accepted" && d.decision !== "rejected" && d.decision !== "read-error")
        || (d.reason !== undefined && (typeof d.reason !== "string" || d.reason.length > 500))) {
        sendError(res, 400, '"decisions" must list { difference: "716:T>A" (or a complete insertion allele such as "715:->AA"), decision: "accepted", "rejected" or "read-error", reason? } entries.', "INVALID_FIELD");
        return;
      }
      if (d.decision === "read-error") {
        // This route has no other reads to supply the required reference-base support.
        sendError(res, 422, `Read error at ${parsedDifference.key} requires at least as many reads spanning both flanks to call the reference base as show the change; this route aligns one read. Accept or reject it here, or review it with supporting reads in a Sanger alignment.`, "READ_ERROR_UNSUPPORTED");
        return;
      }
      differenceDecisions.push({
        key: parsedDifference.key, decision: d.decision, by: bridgeActorForResponse(res), at: decidedAt,
        ...(typeof d.reason === "string" && d.reason.trim() ? { reason: d.reason.trim() } : {}),
      });
    }
    if (traceSeq.length > MAX_PAIRWISE_PLASMID_LENGTH || referenceSeq.length > MAX_PAIRWISE_PLASMID_LENGTH) {
      sendError(res, 422, "Select a region of at most 20,000 bp in each sequence to align larger plasmids.", "SEQUENCE_TOO_LONG");
      return;
    }
    const signal = requestDisconnectSignal(req, res);
    try {
      const quality = parsed.baseCalls.slice(readOffset, readEnd).map(call => call.quality);
      const { alignment: alignResult, readReversed, placement } = await alignSangerTraceSlice(
        parsed, readOffset, readEnd, referenceSeq, refResult.plasmid.topology, { signal },
      );
      if (signal.aborted) return;
      let proteinConsequences: ProteinConsequenceReport;
      try {
        // Trace/read is A and the complete reference is B, so alignment
        // coordinates and consequence projection share the reference origin.
        proteinConsequences = !hasSupportedPlacement({ placement })
          ? indeterminateProteinConsequences(sangerPlacementLabel(placement,
            refResult.plasmid.topology === "circular" ? referenceSeq.length : undefined) || "Unsupported placement")
          : analyzeProteinConsequences({
          reference: { ...refResult.plasmid, sequence: refResult.plasmid.sequence },
          alignment: canonicalAlignmentFromPairwise({
            ...alignResult, alignedA: sangerEvidenceBases(alignResult.alignedA, quality, alignResult.startA ?? 1,
              !parsed.synthesized && !parsed.untrusted, readReversed),
          }, {
            referenceSide: "B",
            referenceStart: alignResult.startB,
          }),
          maxCds: 64,
          maxCalls: 256,
          maxEvents: 256,
          maxAlignmentColumns: 2 * MAX_PAIRWISE_PLASMID_LENGTH,
        });
      } catch (err) {
        // Keep factual alignment metrics available when a malformed producer
        // coordinate prevents consequence projection. The explicit fallback
        // is indeterminate and carries the failure reason; it is never a
        // positive protein claim.
        const detail = err instanceof Error ? err.message : String(err);
        proteinConsequences = indeterminateProteinConsequences("Protein consequence analysis unavailable. " + detail);
      }
      const report = buildSangerVerificationReport({
        alignment: alignResult,
        quality, placement,
        rawReadLength: parsed.baseCalls.length,
        trimmedReadLength: traceSeq.length,
        measuredTrace: !parsed.synthesized && !parsed.untrusted,
        readLength: traceSeq.length,
        referenceLength: refResult.plasmid.sequence.length,
        referenceTopology: refResult.plasmid.topology,
        readReversed,
        searchedReadLength: traceSeq.length,
        searchedReferenceLength: referenceSeq.length,
        readOffset,
        traceFile: traceFile.path,
        traceSample: parsed.sampleName || traceFile.basename,
        referenceName: refResult.plasmid.name,
        referenceId: readMolBioFrontmatterFromSource(refContent).molbioId ?? refResult.plasmid.id,
        referencePath: refFile.path,
        isPrivate: readMolBioFrontmatterFromSource(refContent).isPrivate,
        by: bridgeActorForResponse(res),
        truncated: false,
        region,
        proteinConsequence: proteinConsequences,
        reviewedSpan,
        reviewedFeature,
        reviewedSpanLabel: reviewedSpan ? sangerReviewedSpanLabel(reviewedSpan, reviewedFeature ? [reviewedFeature] : []) : undefined,
        differenceDecisions,
      });
      const rawStartA = readReversed && alignResult.endA ? traceSeq.length - alignResult.endA + 1 : alignResult.startA;
      const rawEndA = readReversed && alignResult.startA ? traceSeq.length - alignResult.startA + 1 : alignResult.endA;
      const alt = placement.alternative;
      const alternative = alt && {
        ...alt,
        readStart: readOffset + (alt.strand === -1 ? traceSeq.length - alt.readEnd + 1 : alt.readStart),
        readEnd: readOffset + (alt.strand === -1 ? traceSeq.length - alt.readStart + 1 : alt.readEnd),
      };
      sendJson(res, 200, {
        ...alignResult,
        placement: { ...placement, alternative },
        readReversed,
        // Report scope remains relative to the selected input, with its
        // offset recorded. Public alignment positions refer to the raw trace.
        startA: rawStartA && rawStartA > 0 ? rawStartA + readOffset : rawStartA,
        endA: rawEndA && rawEndA > 0 ? rawEndA + readOffset : rawEndA,
        qualityTrim,
        verification: report.verification,
        verificationReport: {
          title: report.notebook.title,
          markdown: report.markdown,
        },
        proteinConsequences,
      });
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      sendError(res, 422, `Alignment failed: ${msg}`, "ALIGN_FAILED");
    }
  }
}
