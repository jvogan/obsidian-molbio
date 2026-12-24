import { hasInlinePrivateTagInMarkdown } from "../addons/gbrain/src/notebook-privacy.mjs";
import { PrivateTraceDigests, PRIVATE_TRACE_COPY_OMISSION } from "./private-trace-digests";
import { captureStandaloneExportPrivacy, StandaloneExportPrivacy } from "./standalone-export-privacy";
import { isRepairStubFrontmatter } from "./notebook-repair-policy";
import { assertNonInventoryOutputTarget, assertInventoryStockAvailable, describeSkippedStockNotes, InventoryStockIndex, withInventoryStockWrite } from "./inventory-stock-constraints";
import { assertNoMultipartTransform } from "./plasmid/multipart-guard";
import { canonicalizeWorkbenchSequence } from "./plasmid/workbench-note";
import { captureResultSourceRevision } from "./result-source-revision";
import { buildVaultPathResolver } from "./vault-path-resolver";
import { assertVaultOutputPath, OperationRefusalError } from "./operation-refusal";
import { agentLedgerHistoryProblem, isAgentLedgerPath, readAgentWrites, routeWroteUnchanged, type AgentWriteRecord } from "./agent-write-ledger";
import { CreatedOutputPartialCommitError, flagStaleCloningProduct, StaleCloningProductError } from "./vault-created-output";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "./util/local-date.ts";
/**
 * operations.ts — Built-in registered operations.
 *
 * These operations are automatically exposed via GET /operations and
 * POST /operations/:name, and via the MCP tools molbio_list_operations
 * and molbio_run_operation.
 *
 * To add a new operation, call registerOperation() with a BioOperation
 * object. The operation will be instantly accessible via HTTP and MCP
 * without touching http-bridge.ts or molbio-mcp.js.
 */

import {
  NATIVE_WORKFLOW_OPERATION_NAMES,
  isOperationRevisionError,
  OperationPreviewWriteError,
  OperationRevisionConflictError,
  OperationRevisionRequiredError,
  type OperationExecutionContext,
} from "./operation-registry";
import type { RegisterableOperation } from "./operation-registry";
import { OperationSourceError } from "./operation-source-error";
import "./operation-builtins";
import { reverseComplement, translate, gcContent } from "./plasmid/bio";
import { needlemanWunschYielding, MAX_PAIRWISE_PLASMID_LENGTH, PAIRWISE_LENGTH_LIMIT_MESSAGE } from "./plasmid/align";
import { consolidatePairwiseResult } from "./plasmid/circular-pairwise-alignment";
import { findRestrictionSites, COMMON_ENZYMES } from "./plasmid/restrict";
import { findCrisprGuides, makeCustomCas9Profile } from "./plasmid/crispr";
import { safeErrorMessage } from "./util/safe-error";
import {
  buildElabftwCsv,
  buildResearchObjectNote,
  buildRoCrateJsonLd,
  classifyArtifact,
  isResearchArtifactPrivate,
  isResearchFrontmatterPrivate,
  isResearchObjectPrivate,
  normalizeDoi,
  type ResearchArtifact,
  type ResearchObject,
} from "./notebook-research";
import {
  assertArtifactSourcePathDiffersFromRecordPath,
  artifactSourcePathReason,
  buildArtifactInbox,
  MAX_AUTHORITATIVE_ARTIFACT_BYTES,
  prepareNotebookExportArtifactTransfer,
  scanAuthoritativeArtifactBytes,
  secretArtifactReason,
  type ArtifactFileFact,
} from "./notebook-artifact-inbox";
import { buildArticleNoteDraft, buildCrossrefWorkUrl, crossrefWorkToResearchObject, extractDoiCandidates, type CrossrefWorkResponse } from "./notebook-literature";
import { applyNeutralNotebookExportNames, bindNotebookExportRootFolderName, buildNotebookExportPlan, primersWithheldWarnings, notebookExportEntryPackageName, neutralNotebookExportContent, neutralNotebookExportLinks, notebookExportIdMoves, notebookExportPrivateNames, shippedPublicDna, type NotebookExportFileFact, type NotebookExportNoteFact, type NotebookExportManifestEntry, type NotebookExportPlan } from "./notebook-export-plan";
import { isManagedExportPath, resolveExportActivityAnchorPath } from "./notebook-export-root";
import {
  assertNotebookExportPackageSelfVerified,
  buildNotebookExportPackagePlan,
  safePackageFolderName,
  type CslJsonEntry,
  type NotebookExportPackageEntry,
} from "./notebook-export-package";
import { MOLBIO_ID_FIELDS, molbioIdValue, readMolBioId } from "../addons/gbrain/src/molbio-identity.mjs";
import { privateArtifactReferences, buildArtifactReferenceIndex, embeddedArtifactLinkpaths, resolveEmbeddedArtifactPath, recordNotebookExportArtifactOmissions, privateEmbeddedArtifactReferences } from "./notebook-export-linked-artifacts";
import { extractLightweightExportFrontmatter } from "./notebook-export-discovery";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
import { sha256HexFromBytes } from "./notebook-checksum";
import {
  BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
  BUILT_IN_PUBLIC_REFERENCE_NAMES,
  releaseSharedNotebookExportId,
  withholdOmittedPrivateSequences,
  buildNotebookExportPublicSequenceWhitelistAsync,
  assertPublicNotebookExportArtifact,
  collectNotebookExportPrivateReferences,
  findNotebookExportPlainTextOccurrences,
  isNotebookExportMarkdownArtifact,
  notebookExportLinkpathResolver,
  notebookExportPrivateReferencesHaveSequences,
  notebookExportSharedTitleLineageTargets,
  omitNotebookExportPrivateReferenceFromContent,
  omitNotebookExportPrivateReferenceFromValue,
  projectPublicNotebookExportNote,
  type NotebookExportReferenceOmission,
} from "./notebook-export-privacy";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { NOTE_SIZE_LIMIT } from "./plasmid/vault-sequence-index";
import { buildNotebookExportProfilePlan, type BioComputeRunInput, type NotebookExportProfile } from "./notebook-export-profiles";
import { buildNotebookEvidenceMatrix } from "./notebook-evidence-matrix";
import { buildMolBioTypedNotebookCell, type MolBioFrontmatterInputValue, type MolBioNotebookCellKind } from "./notebook-schema";
import { buildNotebookGraphCanvas, type NotebookNoteFact } from "./notebook-graph";
import { buildNotebookGraphRepairPlan, type GraphRelationDrift, type MissingGraphLink } from "./notebook-graph-repair";
import { buildStarterBaseFiles } from "./notebook-bases";
import { buildElnConnectorDryRun, type ElnConnectorMode, type ElnConnectorProvider } from "./eln-connector-plans";
import { buildLineageCanvas, type LineageCanvasNote } from "./plasmid/lineage-canvas";
import { buildOperationReport, type OperationReportInput } from "./plasmid/operation-report";
import {
  buildStringNetworkUrl,
  parseStringNetworkResponse,
  type PpiNetwork,
  type PpiQueryInput,
} from "./protein/ppi";
import {
  parseGoAncestorResponse,
  parseGoTermResponse,
  type GoTerm,
} from "./protein/go";
import {
  buildEfetchUrl,
  buildEsearchUrl,
  parseEfetchTaxonomyXml,
  parseEsearchXml,
  type TaxonRecord,
} from "./taxonomy";
import {
  buildTaxonomyTree,
  compactTaxonomyTree,
  type CompactTaxonomyTreeOptions,
  type TaxonomyTree,
} from "./taxonomy-tree";
import {
  buildConstructDepGraph,
  type ConstructDepGraph,
  type ConstructDepNote,
} from "./construct-deps";
import {
  buildSimilarityGraph,
  type SimilarityGraph,
  type SimilarityGraphInput,
} from "./plasmid/similarity-graph";
import {
  clusterByCodonUsage,
  type CodonClusteringInput,
  type CodonClusteringResult,
} from "./plasmid/codon-usage-clustering";
import {
  buildRestrictionHeatmap,
  type RestrictionHeatmapInput,
  type RestrictionHeatmapResult,
} from "./plasmid/restriction-heatmap";
import {
  buildProvenanceTimeline,
  type BuildProvenanceTimelineInput,
  type ProvenanceTimeline,
} from "./notebook-provenance-timeline";
import {
  buildFeatureInventory,
  type FeatureInventoryInput,
  type FeatureInventoryResult,
} from "./notebook-features";
import {
  buildNotebookConnections,
  type ConnectionsEdge,
  type NotebookConnectionsInput,
  type NotebookConnectionsView,
} from "./notebook-connections";
import {
  collectVaultFacts,
  buildConnectionsViewFromVaultFacts,
  buildSimilaritySliceFromMatrix,
  type ConnectionsVaultFacts,
} from "./connections-vault-facts";
import { graphIndex } from "./molbio-graph-index";
import type { FindConflictsResult } from "./conflicts-compute";
import { conflictsIndex } from "./conflicts-index";
import { similarityIndex } from "./similarity-index";
import { buildGraphRagLite, type GraphRagLiteInput } from "./graph-rag-lite";
import { TFile, type App, type TAbstractFile, type TFolder } from "obsidian";
// Every excalidraw_emit_* op logs an Activity entry against the emitted
// scene so it shows up in the per-note Activity panel + note appendix.
import { logActivity, processNoteTextWithActivity } from "./view/activity-log";

const contextPackPrivacy = new WeakMap<App, {
  key: string;
  referenceKey: string;
  hasSequences: boolean;
  references: import("./notebook-export-privacy").NotebookExportPrivateReference[];
  matches: Map<string, boolean>;
  cleaned: Map<string, string | undefined>;
}>();

// vault-facts fetch routes through the MolBio Graph Index
// so the four vault-backed MCP tools (and the modal bootstrap) share
// a single cached snapshot. Falls back to a fresh `collectVaultFacts`
// if the index hasn't been initialized (e.g. tests, agents that
// instantiate the registry without going through plugin onload).
async function getVaultFacts(app: App): Promise<ConnectionsVaultFacts> {
  try {
    return await graphIndex.getOrInit(app);
  } catch {
    return collectVaultFacts(app);
  }
}

// pull the structural similarity slice for a given
// target path. The Connections Center modal already threads this in
// (modal:loadSimilaritySlice). Mirroring the same call inside the MCP
// / HTTP operations means agents see the same Similarity-lens content
// the UI sees. `includeSimilarity=false` is the latency escape hatch
// for agents that only need the structural edges (lineage/deps/notebook
// /provenance) and can skip the K-nearest pass.
async function loadSimilaritySliceForOp(
  app: App,
  targetPath: string,
): Promise<SimilarityGraph | undefined> {
  if (!targetPath) return undefined;
  try {
    const matrix = await similarityIndex.getOrInit(app);
    const neighbors = matrix.neighbors.get(targetPath);
    if (!neighbors || neighbors.length === 0) return undefined;
    return buildSimilaritySliceFromMatrix(neighbors, targetPath) ?? undefined;
  } catch {
    // Similarity index not initialized (test driver, agent bootstrap
    // path), or compute failure — fall through so the operation still
    // returns the structural lenses. The Similarity lens stays empty.
    return undefined;
  }
}

// Resolve the per-vault forensic envelope for audit ledger
// emits. Returns the `{ id, name }` pair the ledger schema expects when
// an Obsidian App is in scope (HTTP bridge / MCP server / plugin
// commands), and `undefined` when the operation is being driven by a
// pure test rig that passes `{}` or null. Keeping this branchless at
// the call site means every emit site below stays a one-liner.
function resolveAuditVault(app: unknown): MolBioAuditVault | undefined {
  if (!app || typeof app !== "object") return undefined;
  const a = app as App;
  if (!a.vault || typeof a.vault.getName !== "function") return undefined;
  try {
    return { id: vaultId(a), name: a.vault.getName() };
  } catch {
    return undefined;
  }
}

// The shared helper `buildConnectionsViewFromVaultFacts`
// lives in connections-vault-facts.ts so the modal AND the four
// vault-backed MCP tools call one code path, which avoids drift between them.
import {
  ALLOWED_INVENTORY_MUTATION_PATCH_KEYS,
  buildInventoryIndex,
  buildInventoryItemMarkdown,
  extractCustomInventoryProperties,
  getInventoryIndexFrontmatter,
  isReadableCustomInventoryPropertyKey,
  mutateInventoryItemMarkdown,
  InventoryRevisionConflictError,
  parseInventoryFrontmatterMarkdown,
  parseInventoryItemMarkdown,
  buildInventoryTransaction,
  findInventoryItems,
  isInventoryReservedNamespacePath,
  updateInventoryIndexPaths,
  validateInventoryCustomPropertyKey,
  validateInventoryItem,
  inventoryAmountUnitError,
  inventoryWellError,
  type InventoryCustomPropertiesPatch,
  type InventoryCustomPropertyValue,
  type InventoryIndexInput,
  type InventoryIndexResult,
  type InventoryItem,
  type InventoryItemKind,
  type InventoryLocation,
  type InventoryLookupQuery,
  type InventoryStatus,
  type InventoryTransaction,
  type InventoryTransactionKind,
} from "./notebook-inventory";
import { captureStockListingHeader, collectInventoryIndexAsync, getInventoryIndexUnverifiedPaths } from "./inventory-index-collector";
import {
  discoverInventorySchemaAndCoverage,
  isValidInventoryFilterFieldId,
  type InventorySchemaFieldSummary,
} from "./inventory-property-store";
import {
  executeInventoryQuery,
  INVENTORY_FILTER_OPERATORS,
  sanitizeInventoryFilters,
  validateInventoryFilterValue,
  type InventoryFilterOperator,
  type InventoryFilterPill,
  type InventoryQueryInput,
} from "./inventory-filters";
import {
  deleteSavedInventoryView,
  MAX_SAVED_INVENTORY_VIEWS,
  renameSavedInventoryView,
  sanitizeSavedInventoryViews,
  upsertSavedInventoryView,
  type SavedInventoryView,
} from "./inventory-views";
import {
  buildInventoryCsvExport,
  DEFAULT_TOGGLEABLE_COLUMNS,
  OPTIONAL_BUILTIN_COLUMNS,
  type InventoryColumnScopeKey,
  type InventoryKindColumnConfig,
  type InventoryTableSortKey,
} from "./view/inventory-columns";
import { getMolBioPlugin } from "./plugin-id";
import {
  MOLBIO_SCHEMA_REGISTRY_VERSION,
  buildMolBioSchemaProjection,
  buildMolBioSchemaRepairReport,
  listMolBioSchemas,
  type MolBioProjectionProfile,
  type MolBioSchemaNoteFact,
} from "./molbio-schema-registry";
import {
  auditEventToProvenanceEvent,
  buildMolBioAuditLedgerAppend,
  createMolBioAuditEvent,
  serializeMolBioAuditEvent,
  type MolBioAuditEventInput,
  type MolBioAuditVault,
} from "./molbio-audit-ledger";
import { vaultId } from "./util/vault-namespace";
import { configuredReportFolder, generatedOutputName, outputIdentityName, sanitizeVaultSegment } from "./vault-names";
import { generatedFolder } from "./molbio-folders";
import {
  computeVaultRevision,
  normalizeVaultRevision,
  type VaultRevision,
} from "./vault-revision";
import {
  WritePreviewReceiptError,
  writePreviewReceiptRegistryForApp,
  type WritePreviewReceipt,
} from "./write-preview-receipt";
import {
  acquireVaultPathLocks,
  vaultPathLockIdentity,
  vaultPathLockKey,
  type VaultPathLockLease,
} from "./vault-write-lock";
import {
  buildProtocolRecord,
  buildProtocolRunRecord,
  type ProtocolRecordInput,
  type ProtocolRunRecordInput,
} from "./molbio-protocol-runs";
import {
  buildInventoryDriftReport,
  buildPlasmidStockLinks,
  type InventoryDriftReport,
  type PlasmidStockLink,
} from "./plasmid-inventory-link";
import {
  applySavedImportMapping,
  bulkImport as bulkImportInventory,
  collectInventoryItemRevisions,
  scanImportPlasmids,
  autoDetectAndParse,
  detectColumnMapping,
  mergeImportColumnMapping,
  normalizeInventoryFolder,
  sanitizeSavedInventoryImportMappings,
  MAX_CUSTOM_COLUMNS_PER_IMPORT,
  MAX_IMPORT_MAPPING_NAME_LENGTH,
  MAX_SAVED_IMPORT_MAPPINGS,
  type BulkImportOptions,
  type BulkImportReport,
  type CustomImportColumnSpec,
  type CustomImportValueType,
  type ImportColumnMapping,
  type SavedInventoryImportMapping,
} from "./notebook-inventory-import";
import {
  plasmidToExcalidraw,
  graphToExcalidraw,
  connectionsToExcalidraw,
  inventoryGraphToExcalidraw,
  wrapForObsidian,
  toRawJson,
  type ExScene,
} from "./notebook-excalidraw";
import {
  buildStrategyCanvas,
  strategyCanvasPrivacyText,
  resolvePrimerInputs,
  cleanPrimerLink,
  isOperationReportFrontmatter,
  type AssemblyMethod,
  type PrimerSpec,
  type ReportSpec,
} from "./notebook-canvas-strategy";
import {
  captureVaultPlasmidSource, assertVaultPlasmidSourcesCurrent, promoteCloningProductPrivacy, cloningPrivacyOnCancellation,
  VaultPlasmidSourceChangedError, type VaultPlasmidSourceSnapshot,
} from "./view/cloning-workflow-safety";
import { canonicalJson } from "./molbio-audit-ledger";
import { createMolBioId } from "./plasmid/identity";
import type { Plasmid } from "./plasmid/types";
import { clipFeaturesToDigestFragment } from "./plasmid/fragment-features";
import { reverseComplementPlasmid } from "./plasmid/rc-whole";
import { parsePlasmidBlock } from "./plasmid/parse";
import { extractPlasmidBlockBody, hasPlasmidBlock } from "./plasmid/feature-yaml";
import {
  buildOperationSankey,
  type SankeyEvent,
  type SankeyOptions,
  type SankeyView,
} from "./notebook-sankey";
import {
  assembleGoldenGate,
  buildGoldenGatePlannerOverview,
  buildGoldenGateSplitSet,
  designGoldenGate,
  domesticateGoldenGate,
  extractGoldenGateSourceRange,
  goldenGateCatalog,
  normalizeGoldenGateLevel,
  planGoldenGateAssembly,
  validateGoldenGateParts,
  type GoldenGateAssemblyInput,
  type GoldenGateAssemblyPlan,
  type GoldenGateCatalogResult,
  type GoldenGateDesignInput,
  type GoldenGateDomesticateInput,
  type GoldenGateOperationPart,
  type GoldenGatePlannerOverview,
  type GoldenGateSplitSetInput,
  type GoldenGateValidationResult,
} from "./plasmid/golden-gate";
import { buildCloningProductNote } from "./view/native-cloning-save";
import { buildWorkbenchPlasmidNote } from "./plasmid/workbench-note";
import { writeCloningNoteMetadata, readStoredCloningNoteMetadata } from "./cloning-note-metadata";
import { plasmidAliasFrontmatter } from "./view/plasmid-note-aliases";

const MAX_QUICK_ALIGN_SEQUENCE_LENGTH = MAX_PAIRWISE_PLASMID_LENGTH;
const MAX_QUICK_ALIGN_CELLS = (MAX_QUICK_ALIGN_SEQUENCE_LENGTH + 1) ** 2;
const MAX_OPERATION_SEQUENCE_LENGTH = 250_000;
const MAX_OPERATION_TRANSLATE_SEQUENCE_LENGTH = 60_000;
const MAX_OPERATION_RESTRICTION_SCAN_WORK = 8_000_000;
const MAX_OPERATION_RESTRICTION_SITE_RESULTS = 20_000;
const MAX_GOLDEN_GATE_OPERATION_PARTS = 100;
const MAX_GOLDEN_GATE_OPERATION_PART_BASES = 50_000;
const MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES = 200_000;
const MAX_GOLDEN_GATE_OPERATION_FEATURES = 1_000;
const MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES = 16;
const MAX_OPERATION_CRISPR_GUIDE_RESULTS = 1_000;
const MAX_RESEARCH_OPERATION_JSON_BYTES = 2_000_000;
const MAX_RESEARCH_OPERATION_OBJECTS = 200;
const MAX_RESEARCH_OPERATION_ARTIFACTS = 2_000;
const [
  OP_NOTEBOOK_RELATIONSHIP_CANVAS,
  OP_LINEAGE_CANVAS,
  OP_BASES_CREATE_OR_UPDATE,
  OP_ARTIFACT_REGISTER,
  OP_OPERATION_REPORT_CREATE,
  OP_EXPORT_PACKAGE_MATERIALIZE,
  OP_PPI_NETWORK,
  OP_GO_DAG_SLICE,
  OP_TAXONOMY_TREE,
  OP_CONSTRUCT_DEPS_GRAPH,
  OP_SIMILARITY_GRAPH,
  OP_CODON_CLUSTER_BUILD,
  OP_RESTRICTION_HEATMAP_BUILD,
  OP_PROVENANCE_TIMELINE_BUILD,
  OP_FEATURE_INVENTORY_BUILD,
  OP_NOTEBOOK_CONNECTIONS_BUILD,
  OP_CONNECTIONS_CENTER_BUILD,
  OP_GRAPH_NEIGHBORS,
  OP_SHORTEST_PATH,
  OP_CONTEXT_PACK,
  OP_FIND_CONFLICTS,
  OP_INVENTORY_INDEX_BUILD,
  OP_INVENTORY_ITEM_REGISTER,
  OP_INVENTORY_ITEM_UPDATE,
  OP_INVENTORY_ITEM_LOOKUP,
  OP_INVENTORY_PLASMID_LINKS_BUILD,
  OP_INVENTORY_DRIFT_REPORT_BUILD,
  OP_INVENTORY_BULK_IMPORT,
  OP_INVENTORY_BULK_IMPORT_DRY_RUN,
  OP_SCHEMA_REGISTRY_LIST,
  OP_SCHEMA_PROJECTION_BUILD,
  OP_SCHEMA_REPAIR_REPORT,
  OP_AUDIT_EVENT_BUILD,
  OP_AUDIT_LEDGER_APPEND_PLAN,
  OP_INVENTORY_TRANSACTION_BUILD,
  OP_PROTOCOL_RUN_RECORD_BUILD,
  OP_NOTEBOOK_CELL_BUILD,
  OP_NOTEBOOK_EXPORT_PROFILE_PLAN,
  OP_ELN_CONNECTOR_DRY_RUN,
  OP_GRAPH_REPAIR_PLAN,
  OP_EXCALIDRAW_EMIT_PLASMID,
  OP_EXCALIDRAW_EMIT_GRAPH,
  OP_EXCALIDRAW_EMIT_CONNECTIONS,
  OP_EXCALIDRAW_EMIT_INVENTORY,
  OP_SANKEY_OPERATIONS_BUILD,
  OP_CANVAS_STRATEGY_EMIT,
  OP_GRAPH_RAG_LITE,
  OP_GOLDEN_GATE_CATALOG,
  OP_GOLDEN_GATE_VALIDATE,
  OP_GOLDEN_GATE_ASSEMBLE,
  OP_GOLDEN_GATE_PLAN_OVERVIEW,
  OP_GOLDEN_GATE_CREATE_CONSTRUCT,
  OP_GOLDEN_GATE_DESIGN,
  OP_GOLDEN_GATE_DOMESTICATE,
  OP_GOLDEN_GATE_SPLITSET,
  OP_INVENTORY_QUERY,
  OP_INVENTORY_PROPERTIES_DISCOVER,
  OP_INVENTORY_VIEWS_LIST,
  OP_INVENTORY_VIEW_SAVE,
  OP_INVENTORY_VIEW_DELETE,
] = NATIVE_WORKFLOW_OPERATION_NAMES;
const MAX_GRAPH_OPERATION_NODES = 5_000;
const MAX_GRAPH_OPERATION_SEQUENCES = 1_000;
const MAX_GRAPH_OPERATION_RAW_BYTES = 8_000_000;
const MAX_CODON_CLUSTER_SEQUENCES = 1_000;
const MAX_RESTRICTION_HEATMAP_PLASMIDS = 500;
const MAX_RESTRICTION_HEATMAP_ENZYMES = 100;
const MAX_PROVENANCE_TIMELINE_EVENTS = 10_000;
const MAX_FEATURE_INVENTORY_PLASMIDS = 5_000;
const MAX_NOTEBOOK_CONNECTIONS_NODES = 5_000;
const MAX_INVENTORY_CANDIDATES = 50_000;
const MAX_INVENTORY_LOOKUP_ITEMS = 50_000;
const MAX_INVENTORY_LINK_ITEMS = 50_000;
const MAX_INVENTORY_LINK_PLASMID_NOTES = 25_000;
const MAX_INVENTORY_BULK_IMPORT_BYTES = 16_000_000;
const MAX_EXCALIDRAW_GRAPH_NODES = 2_000;
const MAX_EXCALIDRAW_GRAPH_EDGES = 4_000;
const MAX_EXCALIDRAW_PLASMID_FEATURES = 2_000;
const MAX_EXCALIDRAW_INVENTORY_ITEMS = 2_000;
const MAX_SANKEY_OPERATION_EVENTS = 10_000;

/**
 * Resolve the CAS token for a generated output.  Bridge/MCP callers receive
 * the transport If-Match value in `context.expectedRevision`; source-bound
 * operations reserve that token for their source note and use the explicit
 * `expectedOutputRevision` field instead.  Direct in-plugin calls predate
 * the transport contract and remain trusted when no context is supplied.
 */
function operationOutputRevision(
  context: OperationExecutionContext | undefined,
  input: Record<string, unknown> | undefined,
  sourceBound = false,
): VaultRevision | undefined {
  const raw = sourceBound
    ? input?.expectedOutputRevision
    : context?.expectedRevision ?? input?.expectedOutputRevision;
  if (raw === undefined) return undefined;
  const revision = normalizeVaultRevision(raw);
  if (!revision) {
    const targetPath = [input?.outputPath, input?.notePath, input?.path]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    throw new OperationRevisionRequiredError({
      path: targetPath
        ? targetPath.trim()
        : "the requested output",
    });
  }
  return revision;
}

function operationOutputRevisionMap(
  input: Record<string, unknown> | undefined,
): Record<string, VaultRevision> | undefined {
  const raw = input?.expectedRevisions;
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new OperationRevisionRequiredError({ path: "generated outputs" });
  }
  const normalized: Record<string, VaultRevision> = {};
  for (const [path, value] of Object.entries(raw)) {
    const revision = normalizeVaultRevision(value);
    if (!revision) throw new OperationRevisionRequiredError({ path });
    const cleanPath = normalizeVaultPath(path);
    if (!cleanPath) throw new OperationRevisionRequiredError({ path });
    Object.defineProperty(normalized, cleanPath, {
      value: revision,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return normalized;
}

function operationRequiresOutputRevision(context: OperationExecutionContext | undefined): boolean {
  // The operation registry always supplies a context for bridge/MCP calls.
  // Legacy direct calls from the UI/tests have no context and retain their
  // pre-CAS trusted-user semantics.
  return context !== undefined;
}

/**
 * "preview-default" operations: bridge and MCP calls follow the gated intent
 * (a write only on `write: true`); direct in-plugin calls keep writing unless
 * they pass `write: false`.
 */
function operationWriteRequested(
  input: { write?: unknown } | undefined,
  context: OperationExecutionContext | undefined,
): boolean {
  return context?.writeIntent ? context.writeIntent === "write" : input?.write !== false;
}

function requiresBridgePreviewReceipt(context: OperationExecutionContext | undefined): boolean {
  // The in-plugin UI already gates these writes with its own reviewed modal
  // state. Only the authenticated HTTP/MCP bridge needs the portable receipt.
  return context?.actor === "mcp" || context?.actor === "http-bridge" || context?.actor?.startsWith("http-bridge:") === true;
}

/** Direct UI calls predate structured bridge context and remain user-owned. */
function operationActor(context?: OperationExecutionContext): string {
  const actor = context?.actor?.trim();
  return actor || "user";
}

/**
 * Best-effort activity attribution for a registered operation's materialized
 * note. The write result is still authoritative; a missing TFile or an
 * activity append failure must never turn a successful operation into an error.
 */
async function logOperationOutputActivity(
  app: unknown,
  action: string,
  result: VaultWriteResult,
  detail: string,
  context?: OperationExecutionContext,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  if (result.action === "skipped") return;
  try {
    const obsidianApp = app as App | undefined;
    const file = obsidianApp?.vault?.getAbstractFileByPath?.(result.path);
    if (!(file instanceof TFile)) return;
    const actor = operationActor(context);
    await logActivity(obsidianApp as App, file, action, detail, actor, {
      ...metadata,
      outputNotePath: result.path,
      actorClient: actor,
      ...(result.action === "renamed"
        ? { outputCollision: { requested: result.requested, resolved: result.path } }
        : {}),
      resultStatus: "succeeded",
    });
  } catch {
    // Activity/provenance is intentionally secondary to the primary write.
  }
}

/**
 * Best-effort provenance for a vault-backed operation whose generated output
 * is not itself a markdown note (for example a strategy `.canvas`). The
 * source note remains the activity anchor used by the in-plugin modal, while
 * bridge/MCP calls carry their structured actor into the same note appendix.
 */
async function logOperationSourceActivity(
  app: unknown,
  sourcePath: string,
  action: string,
  detail: string,
  context?: OperationExecutionContext,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  try {
    const obsidianApp = app as App | undefined;
    const file = obsidianApp?.vault?.getAbstractFileByPath?.(sourcePath);
    if (!(file instanceof TFile)) return;
    const actor = operationActor(context);
    if (action === "canvas-strategy" && context?.expectedRevision) {
      await processNoteTextWithActivity(obsidianApp as App, file, (source) => {
        const current = computeVaultRevision(source);
        if (current !== context.expectedRevision) {
          throw new OperationRevisionConflictError({ path: sourcePath }, context.expectedRevision!, current);
        }
        return { source, value: null };
      }, { action, detail, by: actor, metadata: { ...metadata, actorClient: actor } });
      return;
    }
    await logActivity(obsidianApp as App, file, action, detail, actor, {
      ...metadata,
      actorClient: actor,
    });
  } catch {
    // Activity/provenance is intentionally secondary to the primary write.
  }
}

type GoldenGateDomesticateOperationInput = GoldenGateDomesticateInput & {
  includeMutatedSequences?: boolean;
};

function cleanOperationDna(
  raw: unknown,
  label: string,
  options: { allowIupac?: boolean } = {},
): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new OperationRefusalError(422, "INVALID_SEQUENCE", `${label} is required`);
  }
  const canonicalized = options.allowIupac ? canonicalizeWorkbenchSequence(raw) : null;
  const sequence = canonicalized?.sequence ?? raw.replace(/\s+/g, "").toUpperCase();
  if (!sequence || (canonicalized ? canonicalized.invalidChars.length > 0 : !/^[ACGTN]+$/.test(sequence))) {
    throw new OperationRefusalError(422, "INVALID_SEQUENCE",
      `${label} may contain only ${options.allowIupac
        ? "DNA IUPAC symbols (A, C, G, T, N, R, Y, S, W, K, M, B, D, H, or V)"
        : "A, C, G, T, or N"}`,
    );
  }
  return sequence;
}

function cleanOperationCrisprSequence(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new OperationRefusalError(422, "INVALID_SEQUENCE", `${label} is required`);
  }
  const sequence = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[ACGTUN]+$/.test(sequence)) {
    throw new OperationRefusalError(422, "INVALID_SEQUENCE", `${label} may contain only A, C, G, T, U, or N`);
  }
  return sequence;
}

function assertOperationSequenceLength(sequence: string, maxLength: number, label: string): void {
  if (sequence.length > maxLength) {
    throw new Error(`${label} is too long (${sequence.length} bp; max ${maxLength} bp).`);
  }
}

function normalizePositiveOperationInteger(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return raw;
}

function assertGoldenGateFeaturePayload(features: unknown, label: string, sequenceLength?: number): void {
  if (features === undefined) return;
  if (!Array.isArray(features)) throw new Error(`${label} features must be an array when provided.`);
  if (features.length > MAX_GOLDEN_GATE_OPERATION_FEATURES) {
    throw new Error(`${label} has too many features (${features.length}; max ${MAX_GOLDEN_GATE_OPERATION_FEATURES}).`);
  }
  features.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${label} features[${index}] must be an object.`);
    }
    const feature = entry as Record<string, unknown>;
    const name = feature.name;
    if ((typeof name !== "string" && typeof name !== "number") || String(name).trim().length === 0) {
      throw new Error(`${label} features[${index}] must include a non-empty name.`);
    }
    const start = feature.start;
    const end = feature.end;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new Error(`${label} features[${index}] start and end must be integer coordinates.`);
    }
    const startCoord = start as number;
    const endCoord = end as number;
    if (startCoord < 1 || endCoord < 1) {
      throw new Error(`${label} features[${index}] coordinates must be positive.`);
    }
    if (sequenceLength !== undefined && (startCoord > sequenceLength || endCoord > sequenceLength)) {
      throw new Error(`${label} features[${index}] coordinates must fall within the part sequence length (${sequenceLength} bp).`);
    }
  });
}

function normalizeGoldenGateSourceMetadata(
  part: GoldenGateOperationPart & Record<string, unknown>,
  label: string,
): Pick<GoldenGateOperationPart, "sourcePath" | "sourceRange"> {
  const out: Pick<GoldenGateOperationPart, "sourcePath" | "sourceRange"> = {};
  if (part.sourcePath !== undefined) {
    if (typeof part.sourcePath !== "string" || part.sourcePath.trim().length === 0) {
      throw new Error(`${label} sourcePath must be a non-empty vault-relative path when provided.`);
    }
    out.sourcePath = normalizeVaultPath(part.sourcePath);
  }
  if (part.sourceRange !== undefined) {
    if (typeof part.sourceRange !== "object" || part.sourceRange === null || Array.isArray(part.sourceRange)) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `${label} sourceRange must be an object when provided.`, out.sourcePath);
    }
    const { start, end, strand } = part.sourceRange as { start?: unknown; end?: unknown; strand?: unknown };
    if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1
      || typeof end !== "number" || !Number.isSafeInteger(end) || end < 1) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `${label} sourceRange start and end must be positive integers.`, out.sourcePath);
    }
    if (strand !== undefined && strand !== 1 && strand !== -1) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `${label} sourceRange strand must be 1 or -1 when provided.`, out.sourcePath);
    }
    out.sourceRange = {
      start,
      end,
      ...(strand === 1 || strand === -1 ? { strand } : {}),
    };
  }
  return out;
}

function normalizeGoldenGateMarkdownOutputPath(path: string): string {
  const cleanPath = normalizeVaultPath(assertVaultOutputPath(path));
  if (!/\.md$/i.test(cleanPath)) {
    throw new OperationRefusalError(422, "UNSAFE_OUTPUT_PATH", "Golden Gate create_construct outputPath must be a markdown note path ending in .md.");
  }
  return cleanPath;
}

function normalizeGoldenGateOperationParts(
  rawParts: unknown,
  label = "parts",
  options: { required?: boolean } = {},
): GoldenGateOperationPart[] {
  if (!Array.isArray(rawParts)) {
    if (options.required) throw new Error(`${label} must be an array.`);
    return [];
  }
  if (rawParts.length > MAX_GOLDEN_GATE_OPERATION_PARTS) {
    throw new Error(`Golden Gate accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} parts per request.`);
  }

  let totalBases = 0;
  return rawParts.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${label}[${index}] must be an object.`);
    }
    const part = entry as GoldenGateOperationPart & Record<string, unknown>;
    if ("multipart" in part) throw new Error("Multipart annotations are read-only; export the original or remove the multipart annotations first.");
    const rawSequence = part.sequence ?? part.coreSequence;
    const sequence = cleanOperationDna(rawSequence, `Part ${index + 1} sequence`, { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_PART_BASES, `Part ${index + 1} sequence`);
    totalBases += sequence.length;
    if (totalBases > MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES) {
      throw new Error(
        `Golden Gate input is too large (${totalBases} total bp; max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp).`,
      );
    }
    assertGoldenGateFeaturePayload(part.features, `Part ${index + 1}`, sequence.length);
    const sourceMetadata = normalizeGoldenGateSourceMetadata(part, `Part ${index + 1}`);
    return { ...part, ...sourceMetadata, sequence };
  });
}

function normalizeGoldenGatePlanOverviewOperationParts(
  rawParts: unknown,
): GoldenGatePlanOverviewPartInput[] {
  if (!Array.isArray(rawParts)) throw new Error("parts must be an array.");
  if (rawParts.length > MAX_GOLDEN_GATE_OPERATION_PARTS) {
    throw new Error(`Golden Gate accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} parts per request.`);
  }

  let totalBases = 0;
  return rawParts.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`parts[${index}] must be an object.`);
    }
    const part = entry as GoldenGatePlanOverviewPartInput & Record<string, unknown>;
    const rawSequence = part.sequence ?? part.coreSequence;
    if (rawSequence === undefined || (typeof rawSequence === "string" && rawSequence.trim().length === 0)) {
      assertGoldenGateFeaturePayload(part.features, `Part ${index + 1}`);
      const sourceMetadata = normalizeGoldenGateSourceMetadata(part, `Part ${index + 1}`);
      return { ...part, ...sourceMetadata };
    }
    const sequence = cleanOperationDna(rawSequence, `Part ${index + 1} sequence`, { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_PART_BASES, `Part ${index + 1} sequence`);
    totalBases += sequence.length;
    if (totalBases > MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES) {
      throw new Error(
        `Golden Gate input is too large (${totalBases} total bp; max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp).`,
      );
    }
    assertGoldenGateFeaturePayload(part.features, `Part ${index + 1}`, sequence.length);
    const sourceMetadata = normalizeGoldenGateSourceMetadata(part, `Part ${index + 1}`);
    return { ...part, ...sourceMetadata, sequence };
  });
}

function normalizeGoldenGatePreviewFragments(
  rawFragments: unknown,
): NonNullable<GoldenGateAssemblyInput["fragments"]> {
  if (!Array.isArray(rawFragments)) return [];
  if (rawFragments.length > MAX_GOLDEN_GATE_OPERATION_PARTS) {
    throw new Error(`Golden Gate accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} preview fragments per request.`);
  }

  let totalBases = 0;
  return rawFragments.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`fragments[${index}] must be an object.`);
    }
    const fragment = entry as NonNullable<GoldenGateAssemblyInput["fragments"]>[number] & Record<string, unknown>;
    const sequence = cleanOperationDna(fragment.sequence, `Fragment ${index + 1} sequence`, { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_PART_BASES, `Fragment ${index + 1} sequence`);
    totalBases += sequence.length;
    if (totalBases > MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES) {
      throw new Error(
        `Golden Gate input is too large (${totalBases} total bp; max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp).`,
      );
    }
    assertGoldenGateFeaturePayload(fragment.features, `Fragment ${index + 1}`, sequence.length);
    return { ...fragment, sequence };
  });
}

function normalizeGoldenGateAssemblyOperationInput<T extends GoldenGateAssemblyInput>(input: T): T {
  return {
    ...input,
    parts: normalizeGoldenGateOperationParts(input.parts),
    fragments: normalizeGoldenGatePreviewFragments(input.fragments),
  };
}

const CUSTOM_IMPORT_VALUE_TYPE_SET: ReadonlySet<string> = new Set([
  "text",
  "number",
  "boolean",
  "date",
  "list",
]);

const INVENTORY_FILTER_OPERATOR_SET: ReadonlySet<string> = new Set(INVENTORY_FILTER_OPERATORS);
const INVENTORY_BUILTIN_SORT_KEYS: ReadonlySet<string> = new Set<string>([
  "name",
  ...DEFAULT_TOGGLEABLE_COLUMNS.map((col) => col.key),
  ...OPTIONAL_BUILTIN_COLUMNS.map((col) => col.key),
]);
const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

type InventorySettingsPluginHost = {
  settings?: {
    savedInventoryViews?: SavedInventoryView[];
    savedInventoryImportMappings?: SavedInventoryImportMapping[];
  };
  updateSettingsCollections?: (changes: {
    savedInventoryViews?: SavedInventoryView[];
    savedInventoryImportMappings?: SavedInventoryImportMapping[];
  }) => Promise<void>;
  saveSettings?: () => Promise<void>;
};

function readInventorySettingsPlugin(app: unknown): InventorySettingsPluginHost | undefined {
  const registry = (app as { plugins?: { plugins?: Record<string, InventorySettingsPluginHost> } } | undefined)
    ?.plugins?.plugins;
  return getMolBioPlugin(registry);
}

function computeInventoryViewsSettingsRevision(
  views: readonly SavedInventoryView[],
  importMappings: readonly SavedInventoryImportMapping[],
): VaultRevision {
  return computeVaultRevision(JSON.stringify({
    savedInventoryViews: views,
    savedInventoryImportMappings: importMappings,
  }));
}

function assertInventoryViewsSettingsRevision(
  expectedRaw: unknown,
  currentRevision: VaultRevision,
): VaultRevision {
  const expected = normalizeVaultRevision(expectedRaw);
  if (!expected) {
    throw new OperationRevisionRequiredError({ path: "MolBio settings (inventory views)" });
  }
  if (expected !== currentRevision) {
    throw new OperationRevisionConflictError(
      { path: "MolBio settings (inventory views)" },
      expected,
      currentRevision,
    );
  }
  return expected;
}

const inventorySettingsPersistQueues = new WeakMap<object, Promise<void>>();

async function persistInventorySettingsCollection(
  app: unknown,
  plugin: InventorySettingsPluginHost,
  changes: {
    savedInventoryViews?: SavedInventoryView[];
    savedInventoryImportMappings?: SavedInventoryImportMapping[];
  },
  expectedRevision: VaultRevision,
): Promise<VaultRevision> {
  const queueKey = plugin as object;
  const prior = inventorySettingsPersistQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.catch(() => undefined).then(() => gate);
  inventorySettingsPersistQueues.set(queueKey, tail);
  await prior.catch(() => undefined);
  try {
    const latestViewsBefore = sanitizeSavedInventoryViews(plugin.settings?.savedInventoryViews);
    const latestMappingsBefore = sanitizeSavedInventoryImportMappings(plugin.settings?.savedInventoryImportMappings);
    const latestRevisionBefore = computeInventoryViewsSettingsRevision(latestViewsBefore, latestMappingsBefore);
    if (latestRevisionBefore !== expectedRevision) {
      throw new OperationRevisionConflictError(
        { path: "MolBio settings (inventory views)" },
        expectedRevision,
        latestRevisionBefore,
      );
    }

    if (typeof plugin.updateSettingsCollections === "function") {
      try {
        await plugin.updateSettingsCollections(changes);
      } catch (error) {
        if ((error as { code?: string } | null)?.code === "REVISION_CONFLICT") {
          const latestViews = sanitizeSavedInventoryViews(plugin.settings?.savedInventoryViews);
          const latestMappings = sanitizeSavedInventoryImportMappings(plugin.settings?.savedInventoryImportMappings);
          throw new OperationRevisionConflictError(
            { path: "MolBio settings (inventory views)" },
            expectedRevision,
            computeInventoryViewsSettingsRevision(latestViews, latestMappings),
          );
        }
        throw error;
      }
    } else if (plugin.settings && typeof plugin.saveSettings === "function") {
      const before = { ...plugin.settings };
      Object.assign(plugin.settings, changes);
      try {
        await plugin.saveSettings();
      } catch (error) {
        for (const key of Object.keys(changes) as Array<keyof typeof changes>) {
          if (Object.prototype.hasOwnProperty.call(before, key)) {
            plugin.settings[key] = before[key] as never;
          } else {
            delete plugin.settings[key];
          }
        }
        throw error;
      }
    } else {
      throw new OperationRefusalError(503, "SETTINGS_UNAVAILABLE", "MolBio settings persistence is not available.");
    }

    const committedViews = sanitizeSavedInventoryViews(
      plugin.settings?.savedInventoryViews ?? changes.savedInventoryViews ?? latestViewsBefore,
    );
    const committedMappings = sanitizeSavedInventoryImportMappings(
      plugin.settings?.savedInventoryImportMappings ?? changes.savedInventoryImportMappings ?? latestMappingsBefore,
    );
    (app as { workspace?: { trigger?: (...args: unknown[]) => void } } | undefined)
      ?.workspace?.trigger?.("molbio:inventory-views-changed");
    return computeInventoryViewsSettingsRevision(committedViews, committedMappings);
  } finally {
    release();
    if (inventorySettingsPersistQueues.get(queueKey) === tail) {
      inventorySettingsPersistQueues.delete(queueKey);
    }
  }
}

/** `open` holds the lists being read: one that holds itself, as a YAML alias can make one, counts as private. */
function isInventoryPrivacyValuePrivate(value: unknown, open: readonly unknown[] = []): boolean {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    return Boolean(clean) && !["false", "0", "no", "none", "off", "public", "open", "unrestricted", "team", "shared"].includes(clean);
  }
  if (Array.isArray(value)) return open.includes(value) || value.some((entry) => isInventoryPrivacyValuePrivate(entry, [...open, value]));
  return true;
}

function isPrivateTagString(raw: string): boolean {
  return isResearchFrontmatterPrivate({ tags: [raw] });
}

function frontmatterTagsContainPrivate(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && isPrivateTagString(entry));
  }
  if (typeof value === "string") {
    return value.split(/[,\s]+/).some((entry) => isPrivateTagString(entry));
  }
  return false;
}

/**
 * Determine whether an inventory note's frontmatter marks it private or
 * unreadable. Fails closed when frontmatter is absent so agent discovery and
 * query endpoints never count or return private stock records.
 */
function isInventoryNotePrivateFrontmatter(
  fm: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) return true;
  if (isResearchFrontmatterPrivate(fm)) return true;
  for (const [rawKey, value] of Object.entries(fm)) {
    const lower = rawKey.trim().toLowerCase();
    if (lower === "visibility" || lower === "molbio_private" || lower === "molbio-private" || lower === "molbioprivate") {
      if (isInventoryPrivacyValuePrivate(value)) return true;
    } else if (lower === "tag" || lower === "tags") {
      if (frontmatterTagsContainPrivate(value)) return true;
    }
  }
  return false;
}

/**
 * Read explicit privacy markers from frontmatter that YAML could not parse.
 * Every `key: value` line, at any indent, inside a flow mapping or after a
 * list dash, becomes a one-field mapping (list items and flow lists become its
 * values) and goes through `isInventoryNotePrivateFrontmatter`, so both paths
 * accept the same markers. Any line that reads as private counts, even when
 * another line says otherwise. The lines are read as written, with trailing
 * comments removed, and with flow lists joined across lines; a private
 * reading under any of the three counts. Then each privacy key is read where
 * it sits, with its value on the same or the following lines; a private value,
 * or one that cannot be read with confidence, counts as private.
 *
 * Three readers run and any one of them saying private wins: the first reader
 * this check shipped with, kept as it was so the result can never be public
 * where it used to be private; the key reader above; and a word scan that
 * needs no parsing at all.
 */
export function isUnparsedInventoryFrontmatterPrivate(source: string): boolean {
  const raw = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)(?:\r?\n---[ \t]*(?:\r?\n|$)|$)/.exec(source)?.[1] ?? source;
  if (unparsedFrontmatterFirstReaderIsPrivate(source)) return true;
  // The first reader already read these lines as written, and read them
  // without comments wherever both ways of finding a comment agree.
  const lines = raw.split(/\r\n?|\n/);
  const uncommented = lines.map(stripUnparsedYamlComment);
  const sameAsFirst = uncommented.every((line, i) => line === stripUnparsedYamlCommentAtFirstQuote(lines[i]));
  return (!sameAsFirst && (unparsedFrontmatterLinesArePrivate(uncommented)
      || unparsedFrontmatterLinesArePrivate(joinUnparsedFlowLists(uncommented))))
    || unparsedFrontmatterPrivacyValuesArePrivate(uncommented)
    || unparsedFrontmatterNamesPrivacyWord(raw);
}

/**
 * The first reader of malformed frontmatter, unchanged: explicit marker lines,
 * read as written, without comments and with flow lists joined, plus tag
 * values whose shape it does not handle.
 */
function unparsedFrontmatterFirstReaderIsPrivate(source: string): boolean {
  const raw = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)(?:\r?\n---[ \t]*(?:\r?\n|$)|$)/.exec(source)?.[1] ?? source;
  const lines = raw.split(/\r\n?|\n/);
  const uncommented = lines.map(stripUnparsedYamlCommentAtFirstQuote);
  return unparsedFrontmatterLinesArePrivate(lines)
    || unparsedFrontmatterLinesArePrivate(uncommented)
    || unparsedFrontmatterLinesArePrivate(joinUnparsedFlowLists(uncommented))
    || unparsedFrontmatterTagsAreUnreadable(uncommented);
}

/** Drop a YAML comment: a `#` at the start or after a space, outside quotes. */
function stripUnparsedYamlCommentAtFirstQuote(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/**
 * Whether any `tags` or `tag` value in unparsed, uncommented frontmatter lines
 * has a shape this reader does not handle: an unclosed or nested flow list, a
 * block scalar, an anchor or YAML tag, a nested structure under a list item, or
 * a plain value continued on the next line.
 */
function unparsedFrontmatterTagsAreUnreadable(lines: string[]): boolean {
  // One scalar: quoted with no escapes, or plain with no indicator in front,
  // no quote, bracket or brace anywhere, and no `: ` inside.
  const plain = (text: string): boolean => {
    const clean = text.trim();
    const quoted = /^"([^"\\]*)"$|^'([^']*)'$/.exec(clean);
    if (quoted) return !/[[\]{}]/.test(quoted[1] ?? quoted[2] ?? "");
    return !/^[&*!|>%@`?]|[[\]{}"']|:(\s|$)/.test(clean);
  };
  const flowList = (text: string): boolean => {
    const clean = text.trim();
    if (!clean.startsWith("[") || !clean.endsWith("]")) return false;
    return clean.slice(1, -1).split(",").every(plain);
  };
  const indent = (text: string): number => /^\s*/.exec(text)?.[0].length ?? 0;
  const keyPattern = /(^|[\s{,])(["']?)tags?\2\s*:(?=\s|$)/gi;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const match of line.matchAll(keyPattern)) {
      const keyColumn = (match.index ?? 0) + match[1].length;
      const head = line.slice(0, keyColumn);
      let rest = line.slice((match.index ?? 0) + match[0].length).trim();
      if (!/^\s*(?:-\s+)*$/.test(head)) {
        // Inside a flow mapping: the value runs to the next `,` or `}` at depth 0.
        let depth = 0;
        let end = rest.length;
        for (let k = 0; k < rest.length; k++) {
          if (rest[k] === "[" || rest[k] === "{") depth++;
          else if (rest[k] === "]" || rest[k] === "}") {
            if (depth === 0) { end = k; break; }
            depth--;
          } else if (rest[k] === "," && depth === 0) { end = k; break; }
        }
        const inner = rest.slice(0, end);
        if (depth !== 0 || !(inner.trim().startsWith("[") ? flowList(inner) : plain(inner))) return true;
        continue;
      }
      if (rest.startsWith("[")) {
        let depth = unparsedBracketDepth(rest);
        for (let j = i + 1; depth > 0 && j < lines.length; j++) {
          rest += ` ${lines[j].trim()}`;
          depth += unparsedBracketDepth(lines[j]);
        }
        if (!flowList(rest)) return true;
        continue;
      }
      if (rest && !plain(rest)) return true;
      // A list under an empty value, or a plain value, ends at the first line
      // back at the key's indent; anything else nested deeper is unreadable.
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        if (!next.trim()) continue;
        const item = /^(\s*)-\s+(.*)$/.exec(next);
        if (!rest && item && item[1].length >= keyColumn) {
          if (!plain(item[2])) return true;
          continue;
        }
        if (indent(next) <= keyColumn && !(item && item[1].length >= keyColumn)) break;
        return true;
      }
    }
  }
  return false;
}

/**
 * Words that name privacy in frontmatter: every privacy key, joined or split
 * at its separators, and every tag or value word that marks a note private.
 * `tags` and `visibility` are left out because public notes use them too.
 */
const UNPARSED_FRONTMATTER_PRIVACY_WORDS: ReadonlySet<string> = new Set([
  "private", "privacy", "confidential", "confidentiality", "sensitivity", "sensitive",
  "nda", "hold", "secret", "restricted", "internal",
  "isprivate", "molbioprivate", "molbioisprivate", "molbioprivacy", "privacystatus",
  "molbioprivacystatus", "researchsensitivity", "molbiosensitivity",
]);

/**
 * The last check, with no parsing: after escapes are decoded and line
 * continuations joined, any privacy word anywhere in the frontmatter, as a
 * whole word in any letter case, keeps the note private.
 */
function unparsedFrontmatterNamesPrivacyWord(raw: string): boolean {
  const decoded = raw
    .replace(/\\\r?\n[ \t]*/g, "")
    .replace(/\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/g, (_match, x?: string, u?: string, long?: string) => {
      const code = Number.parseInt(x ?? u ?? long ?? "", 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return decoded.split(/[^a-z0-9]+/).some((word) => UNPARSED_FRONTMATTER_PRIVACY_WORDS.has(word));
}

function unparsedFrontmatterLinesArePrivate(lines: string[]): boolean {
  const unquote = (text: string): string => text.trim().replace(/^["']+|(?<!["'])["']+$/g, "").trim();
  const value = (text: string): unknown => {
    const clean = text.trim();
    if (/^\[/.test(clean)) {
      return clean.replace(/^\[|\][^\]]*$/g, "").split(",").map(unquote).filter(Boolean);
    }
    return clean ? unquote(clean) : null;
  };
  const fields: Array<{ key: string; inline: unknown; items: string[] }> = [];
  let current: { key: string; inline: unknown; items: string[] } | null = null;
  for (const line of lines) {
    const item = /^\s*-\s+(?!\s)(.*)$/.exec(line)?.[1];
    if (item !== undefined && current && current.inline === null) current.items.push(unquote(item));
    const candidates = [line, ...(item !== undefined ? [item] : []), ...line.split(/[{},]/)];
    let lineField: { key: string; inline: unknown; items: string[] } | null = null;
    for (const candidate of candidates) {
      // `unquote` and `value` trim, so the pattern need not: trimming here
      // makes one long run of blanks take seconds.
      const match = /^\s*(?:-\s+)?([^:#\s][^:]*):([^]*)$/.exec(candidate);
      if (!match || /[\u2028\u2029]/.test(match[2].trim())) continue;
      const field = { key: unquote(match[1]), inline: value(match[2]), items: [] as string[] };
      fields.push(field);
      lineField ??= field;
    }
    if (lineField && item === undefined) current = lineField;
  }
  return fields.some((field) => isInventoryNotePrivateFrontmatter({
    [field.key]: field.items.length ? field.items : field.inline,
  }));
}

/**
 * Whether a quote at `index` opens a quoted scalar: only at the start of a
 * node, that is at the start of a line or after `[`, `{` or `,` with optional
 * blanks, or after a `:`, `?` or `-` indicator and a blank (or right after the
 * `:` of a quoted key, as JSON writes it). An apostrophe inside a plain value,
 * even after a space (`in '26`) or a colon (`1:'26`), does not.
 */
const unparsedQuoteOpensAt = (text: string, index: number): boolean => {
  let k = index - 1;
  while (k >= 0 && (text[k] === " " || text[k] === "\t")) k--;
  if (k < 0 || text[k] === "\n" || "[{,".includes(text[k])) return true;
  if (!":?-".includes(text[k])) return false;
  return k < index - 1 || (text[k] === ":" && (text[k - 1] === "\"" || text[k - 1] === "'"));
};

/**
 * Drop a YAML comment: a `#` at the start or after a space, outside quotes.
 * Inside double quotes a backslash escapes the next character; inside single
 * quotes a doubled quote stands for one.
 */
function stripUnparsedYamlComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === "\"" && ch === "\\") i++;
      else if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") i++;
        else quote = "";
      }
    } else if ((ch === "\"" || ch === "'") && unparsedQuoteOpensAt(line, i)) {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

const unparsedBracketDepth = (text: string): number => (text.match(/\[/g)?.length ?? 0) - (text.match(/\]/g)?.length ?? 0);

/** Join a line that opens more `[` than it closes with the lines that close them. */
function joinUnparsedFlowLists(lines: string[]): string[] {
  const joined: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let depth = unparsedBracketDepth(line);
    while (depth > 0 && i + 1 < lines.length) {
      i++;
      line += ` ${lines[i].trim()}`;
      depth += unparsedBracketDepth(lines[i]);
    }
    joined.push(line);
  }
  return joined;
}

/**
 * Whether unparsed, uncommented frontmatter lines give a privacy key a private
 * value, or a value this reader does not handle. A privacy key is `tags`,
 * `tag`, or any key `isInventoryNotePrivateFrontmatter` reads as a privacy
 * setting. A key counts wherever YAML could read one: at the start of a line
 * (after list dashes), or after `{`, `[` or `,` inside a flow collection, even
 * one opened on an earlier line; a quoted key may have no space after its
 * colon, as JSON writes it. Its value may continue on later lines: a flow
 * collection until it closes, a block list, or a plain value on deeper lines.
 * Any complex key (`? key`) counts as private, and so does an unclosed or
 * nested flow collection, a block scalar, an anchor or YAML tag, an escaped or
 * unclosed quote, or a nested structure under a privacy key.
 */
function unparsedFrontmatterPrivacyValuesArePrivate(lines: string[]): boolean {
  if (lines.some((line) => /^\s*(?:-\s+)*\?(?:\s|$)/.test(line))) return true;
  // One scalar: quoted with no escapes, or plain with no indicator in front,
  // no quote, bracket or brace anywhere, and no `: ` inside.
  const plain = (text: string): boolean => {
    const clean = text.trim();
    const quoted = /^"([^"\\]*)"$|^'([^']*)'$/.exec(clean);
    if (quoted) return !/[[\]{}]/.test(quoted[1] ?? quoted[2] ?? "");
    return !/^[&*!|>%@`?]|[[\]{}"']|:(\s|$)/.test(clean);
  };
  const unquote = (text: string): string => text.trim().replace(/^["']+|["']+$/g, "").trim();
  const unreadable = Symbol("unreadable");
  const scalar = (text: string): unknown => {
    const clean = text.trim();
    if (!clean) return null;
    if (clean.startsWith("[") && clean.endsWith("]")) {
      const entries = clean.slice(1, -1).split(",");
      return entries.every(plain) ? entries.map(unquote).filter(Boolean) : unreadable;
    }
    return plain(clean) ? unquote(clean) : unreadable;
  };
  const isPrivacyKey = (key: string): boolean => /^tags?$/i.test(key.trim()) || isInventoryNotePrivateFrontmatter({ [key]: true });

  // Find every privacy key, carrying open flow collections from line to line.
  // A key whose quoted name cannot be read is kept with a null name.
  const keys: Array<{ line: number; column: number; key: string | null; at: number; inFlow: boolean }> = [];
  const lineOffsets: number[] = [];
  const stack: string[] = [];
  let offset = 0;
  // A complex key or an alias in key position anywhere, or a double-quoted
  // scalar continued on the next line with a backslash, cannot be read.
  let unreadableKey = false;
  for (const [index, line] of lines.entries()) {
    lineOffsets.push(offset);
    const readKey = (from: number, inFlow: boolean): void => {
      const rest = line.slice(from);
      if (/^[ \t]*\?(?:[ \t]|$)/.test(rest) || /^[ \t]*\*[^\s,[\]{}]+[ \t]*:/.test(rest)) {
        unreadableKey = true;
        return;
      }
      // A YAML tag or an anchor in front of a key leaves the key as it is. A
      // verbatim tag (`!<tag:yaml.org,2002:str>`) may hold commas and colons.
      const properties = /^[ \t]*(?:(?:!<[^>\r\n]*>|[!&][^\s,[\]{}]*)[ \t]+)*/.exec(rest)?.[0].length ?? 0;
      const named = rest.slice(properties);
      const quoted = /^[ \t]*(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')[ \t]*:/.exec(named);
      const bare = quoted ? null : /^[ \t]*([^\s"'{}[\],:#&*!|>%@`?-](?:[^{}[\],:#]*?[^\s{}[\],:#])?)[ \t]*:(?=[\s,\]}]|$)/.exec(named);
      const found = quoted ?? bare;
      if (!found) return;
      const keyEnd = properties + found[0].length;
      let key: string | null = bare ? bare[1] : quoted?.[2]?.replace(/''/g, "'") ?? null;
      if (quoted?.[1] !== undefined) {
        try {
          key = JSON.parse(`"${quoted[1]}"`) as string;
        } catch {
          key = null;
        }
      }
      if (key !== null && !isPrivacyKey(key)) return;
      const column = from + (/^[ \t]*/.exec(rest)?.[0].length ?? 0);
      keys.push({ line: index, column, key, at: offset + from + keyEnd, inFlow });
    };
    const start = /^\s*(?:-\s+)*/.exec(line)?.[0].length ?? 0;
    readKey(start, false);
    if (stack.length) readKey(start, true);
    let quote = "";
    for (let k = start; k < line.length; k++) {
      const ch = line[k];
      if (quote) {
        if (quote === "\"" && ch === "\\") k++;
        else if (ch === quote) {
          if (quote === "'" && line[k + 1] === "'") k++;
          else quote = "";
        }
      } else if ((ch === "\"" || ch === "'") && unparsedQuoteOpensAt(line, k)) {
        quote = ch;
      } else if ((ch === "\"" || ch === "'") && stack.length && /(?:^|[\s,[{:])(?:!<[^>\r\n]*>|[!&][^\s,[\]{}]*)[ \t]+$/.test(line.slice(0, k))) {
        // A tag or an anchor in front of a quoted value inside a flow
        // collection: where that value ends is not read here.
        unreadableKey = true;
      } else if (ch === "[" || ch === "{") {
        stack.push(ch);
        readKey(k + 1, true);
      } else if (ch === "]" || ch === "}") {
        stack.pop();
      } else if (ch === "," && stack.length) {
        readKey(k + 1, true);
      }
    }
    if (quote === "\"" && line.endsWith("\\")) unreadableKey = true;
    // A quoted value left open at the end of a line inside a flow collection
    // would carry on to the next line, which this reader does not follow.
    if (quote && stack.length) unreadableKey = true;
    offset += line.length + 1;
  }
  if (unreadableKey) return true;

  const text = lines.join("\n");
  // The end of a value in a flow collection (the next `,`, `]` or `}` outside
  // quotes and nested collections), or just past the collection that starts
  // at `from`; -1 when the text ends first.
  const flowEnd = (from: number, entry: boolean): number => {
    let depth = 0;
    let quote = "";
    for (let k = from; k < text.length; k++) {
      const ch = text[k];
      if (ch === "\n") {
        quote = "";
      } else if (quote) {
        if (quote === "\"" && ch === "\\") k++;
        else if (ch === quote) {
          if (quote === "'" && text[k + 1] === "'") k++;
          else quote = "";
        }
      } else if ((ch === "\"" || ch === "'") && unparsedQuoteOpensAt(text, k)) {
        quote = ch;
      } else if (ch === "[" || ch === "{") {
        depth++;
      } else if (ch === "]" || ch === "}") {
        if (depth === 0) return entry ? k : -1;
        depth--;
        if (depth === 0 && !entry) return k + 1;
      } else if (ch === "," && depth === 0 && entry) {
        return k;
      }
    }
    return -1;
  };
  const indent = (text: string): number => /^\s*/.exec(text)?.[0].length ?? 0;
  // A block value: a plain value on the key's line, a list under an empty
  // value, or a plain value on deeper lines under an empty value. It ends at
  // the first line back at the key's indent; anything else is unreadable.
  const blockValue = (index: number, column: number, rest: string): unknown => {
    if (rest && !plain(rest)) return unreadable;
    const items: string[] = [];
    const continued: string[] = [];
    for (let j = index + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim()) continue;
      const item = /^(\s*)-\s+(.*)$/.exec(next);
      if (!rest && !continued.length && item && item[1].length >= column) {
        if (!plain(item[2])) return unreadable;
        items.push(unquote(item[2]));
        continue;
      }
      if (indent(next) <= column && !(item && item[1].length >= column)) break;
      if (rest || items.length || !plain(next)) return unreadable;
      continued.push(next.trim());
    }
    if (items.length) return items;
    if (continued.length) return unquote(continued.join(" "));
    return rest ? unquote(rest) : null;
  };

  for (const { line, column, key, at, inFlow } of keys) {
    if (key === null) return true;
    let value: unknown;
    const rest = text.slice(at, lineOffsets[line] + lines[line].length).trim();
    if (inFlow) {
      const end = flowEnd(at, true);
      value = end < 0 ? unreadable : scalar(text.slice(at, end).replace(/\s*\n\s*/g, " "));
    } else if (/^[[{]/.test(rest)) {
      const open = text.indexOf(rest[0], at);
      const end = flowEnd(open, false);
      const lineEnd = end < 0 ? -1 : text.indexOf("\n", end);
      const after = end < 0 ? "" : text.slice(end, lineEnd < 0 ? text.length : lineEnd);
      value = end < 0 || after.trim() ? unreadable : scalar(text.slice(open, end).replace(/\s*\n\s*/g, " "));
    } else {
      value = blockValue(line, column, rest);
    }
    if (value === unreadable || isInventoryNotePrivateFrontmatter({ [key]: value })) return true;
  }
  return false;
}

function hasPrivateCachedInlineTags(app: App | undefined, file: TFile | null | undefined): boolean {
  if (!app || !file) return false;
  const cachedTags = app.metadataCache?.getFileCache?.(file)?.tags;
  if (!Array.isArray(cachedTags) || cachedTags.length === 0) return false;
  for (const entry of cachedTags) {
    const raw = typeof entry === "string"
      ? entry
      : entry && typeof entry === "object" && typeof (entry as { tag?: unknown }).tag === "string"
        ? (entry as { tag: string }).tag
        : "";
    if (raw && isPrivateTagString(raw)) return true;
  }
  return false;
}

/**
 * Whether a stock note's owner must be withheld. With `protectUnverified`, as
 * bridge and MCP calls pass it, a note whose privacy cannot be verified
 * (unreadable bytes, malformed frontmatter, or a failing metadata cache)
 * counts as private. Direct in-plugin calls may name such a note so it can be
 * repaired, unless a privacy marker can still be read: parsed or cached
 * frontmatter, an inline private tag in the current text, or an explicit
 * marker line in frontmatter that YAML could not parse.
 */
function isStockPathPrivateInIndex(
  app: App | undefined,
  stockIndex: InventoryStockIndex | undefined,
  path: string,
  currentSource?: string,
  protectUnverified = true,
): boolean {
  const entry = stockIndex?.get(path);
  const source = currentSource ?? entry?.source;
  if (typeof source === "string") {
    const captured = parseSourceFrontmatter(source);
    if (captured.present && !captured.frontmatter) {
      if (protectUnverified || isUnparsedInventoryFrontmatterPrivate(source)) return true;
    }
    if (captured.frontmatter && isInventoryNotePrivateFrontmatter(captured.frontmatter)) return true;
    if (hasInlinePrivateTagInMarkdown(source)) return true;
  } else if (protectUnverified && entry?.unreadable) {
    return true;
  }
  const file = app?.vault?.getAbstractFileByPath?.(path);
  if (!file) return false;
  try {
    const cachedFm = app?.metadataCache?.getFileCache?.(file as TFile)?.frontmatter;
    if (cachedFm && isInventoryNotePrivateFrontmatter(cachedFm)) return true;
    return hasPrivateCachedInlineTags(app, file as TFile);
  } catch {
    // Local repair diagnostics can name an unreadable note. Remote callers
    // cannot establish its disclosure status when the host cache also fails.
    return protectUnverified;
  }
}

interface InventoryPrivacyContext {
  sourceByPath: Map<string, string>;
  privatePaths: Set<string>;
  unreadablePaths: Set<string>;
  privacy: StandaloneExportPrivacy;
  hasPrivateMaterial: boolean;
  matchesPrivateLinkTarget: (rawTarget: string, sourcePath?: string) => boolean;
  matchesPrivateText: (value: string, sourcePath?: string) => boolean;
  matchesPrivateQueryTerm: (value: string) => boolean;
}

function normalizeLinkTargetCandidate(raw: string): string {
  let target = raw.trim();
  if (!target) return "";
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
  target = target.replace(/\s+(?:"[^"]*"|'[^']*')$/, "").trim();
  try { target = decodeURIComponent(target); } catch { /* keep raw text */ }
  target = target.split("|")[0].split("#")[0].trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  return target.toLowerCase();
}

function extractLinkTargetsFromText(text: string): string[] {
  const targets: string[] = [];
  if (text.includes("[[")) {
    for (const match of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
      if (match[1]) targets.push(match[1]);
    }
  }
  if (text.includes("](")) {
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (match[1]) targets.push(match[1]);
    }
  }
  return targets;
}

function collectFrontmatterStrings(value: unknown, sink: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.trim()) sink.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectFrontmatterStrings(value[i], sink, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.trim()) sink.push(key);
      collectFrontmatterStrings(entry, sink, depth + 1);
    }
  }
}

async function captureInventoryPrivacyContext(app: App, prepareListing = false): Promise<InventoryPrivacyContext> {
  const files = (app.vault?.getMarkdownFiles?.() ?? []).filter((file) => /\.md$/i.test(file.path));
  const sourceByPath = new Map<string, string>();
  const privatePaths = new Set<string>();
  const unreadablePaths = new Set<string>();
  const privatePathsLower = new Set<string>();
  const privateBasenamesLower = new Set<string>();
  const privateIdsLower = new Set<string>();

  const registerPrivateIdentity = (path: string, fm?: Record<string, unknown> | null): void => {
    const clean = path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const lower = clean.toLowerCase();
    privatePaths.add(path);
    privatePathsLower.add(lower);
    if (lower.endsWith(".md")) privatePathsLower.add(lower.slice(0, -3));
    const base = lower.slice(lower.lastIndexOf("/") + 1).replace(/\.md$/, "");
    if (base) privateBasenamesLower.add(base);
    if (fm) {
      for (const idKey of ["id", "molbio_id", "molbio-id", "inventoryId", "uid"]) {
        const rawId = fm[idKey];
        if (typeof rawId === "string" && rawId.trim()) {
          privateIdsLower.add(rawId.trim().toLowerCase());
        } else if (typeof rawId === "number" && Number.isFinite(rawId)) {
          privateIdsLower.add(String(rawId).toLowerCase());
        }
      }
      const molbioId = readMolBioId(fm);
      if (molbioId?.trim()) privateIdsLower.add(molbioId.trim().toLowerCase());
    }
  };

  const canRead = typeof app.vault?.read === "function";
  const READ_CONCURRENCY = 64;
  for (let offset = 0; offset < files.length; offset += READ_CONCURRENCY) {
    const batch = files.slice(offset, offset + READ_CONCURRENCY);
    const readResults = await Promise.all(batch.map(async (file) => {
      if (isAgentLedgerPath(file.path, "ledger")) return { file, ledger: true as const, source: null as string | null };
      if (!canRead) return { file, ledger: false as const, source: null as string | null, failed: true as const };
      try {
        const text = await app.vault.read(file);
        if (typeof text !== "string") return { file, ledger: false as const, source: null as string | null, failed: true as const };
        return { file, ledger: false as const, source: text, failed: false as const };
      } catch {
        return { file, ledger: false as const, source: null as string | null, failed: true as const };
      }
    }));

    for (const entry of readResults) {
      const { file } = entry;
      if (entry.ledger) {
        registerPrivateIdentity(file.path);
        continue;
      }
      if (entry.failed || entry.source === null) {
        unreadablePaths.add(file.path);
        registerPrivateIdentity(file.path);
        continue;
      }
      sourceByPath.set(file.path, entry.source);
      const stockHeader = prepareListing ? captureStockListingHeader(app, entry.source, file.path) : null;
      const captured = stockHeader ? { present: true, frontmatter: stockHeader } : parseSourceFrontmatter(entry.source);
      if (captured.present && !captured.frontmatter) {
        unreadablePaths.add(file.path);
        registerPrivateIdentity(file.path);
        continue;
      }
      const fm = captured.frontmatter;
      const cachedFm = app.metadataCache?.getFileCache?.(file)?.frontmatter as Record<string, unknown> | undefined;
      const isPrivate = (fm ? isInventoryNotePrivateFrontmatter(fm) : false)
        || (cachedFm && cachedFm !== fm ? isInventoryNotePrivateFrontmatter(cachedFm) : false)
        || hasPrivateCachedInlineTags(app, file)
        || hasInlinePrivateTagInMarkdown(entry.source);
      if (isPrivate) {
        registerPrivateIdentity(file.path, fm ?? cachedFm);
      }
    }
  }

  let privacy: StandaloneExportPrivacy;
  const hasPrivateMaterial = privatePaths.size > 0 || unreadablePaths.size > 0;
  if (hasPrivateMaterial) {
    const virtualVault = {
      ...app.vault,
      getMarkdownFiles: () => files,
      getFiles: () => app.vault.getFiles?.() ?? files,
      getAbstractFileByPath: (p: string) => app.vault.getAbstractFileByPath?.(p) ?? null,
      read: async (file: TFile) => {
        if (unreadablePaths.has(file.path)) return "---\nprivate: true\n---\n";
        const cached = sourceByPath.get(file.path);
        if (cached !== undefined) return cached;
        return "---\nprivate: true\n---\n";
      },
      readBinary: app.vault.readBinary?.bind(app.vault),
    };
    const virtualApp = {
      ...app,
      vault: virtualVault,
    } as App;
    privacy = await captureStandaloneExportPrivacy(virtualApp);
    for (const ref of privacy.references) {
      if (ref.path) registerPrivateIdentity(ref.path);
      if (ref.id?.trim()) privateIdsLower.add(ref.id.trim().toLowerCase());
    }
  } else {
    privacy = new StandaloneExportPrivacy([]);
  }

  const matchesPrivateLinkTarget = (rawTarget: string, sourcePath = ""): boolean => {
    if (!hasPrivateMaterial) return false;
    const normalized = normalizeLinkTargetCandidate(rawTarget);
    if (!normalized) return false;
    if (privatePathsLower.has(normalized) || privateIdsLower.has(normalized)) return true;
    if (!normalized.includes("/") && privateBasenamesLower.has(normalized.replace(/\.md$/, ""))) return true;
    try {
      const dest = app.metadataCache?.getFirstLinkpathDest?.(rawTarget.split("|")[0].split("#")[0].trim(), sourcePath);
      if (dest && privatePathsLower.has(dest.path.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase())) {
        return true;
      }
    } catch {
      /* ignore metadata resolver errors */
    }
    return false;
  };

  const matchesPrivateText = (value: string, sourcePath = ""): boolean => {
    if (!hasPrivateMaterial || !value) return false;
    if (privacy.matches(value)) return true;
    for (const target of extractLinkTargetsFromText(value)) {
      if (matchesPrivateLinkTarget(target, sourcePath)) return true;
    }
    return false;
  };

  const matchesPrivateQueryTerm = (value: string): boolean => {
    if (!hasPrivateMaterial || !value.trim()) return false;
    if (matchesPrivateText(value)) return true;
    const normalized = normalizeLinkTargetCandidate(value);
    if (normalized && (privatePathsLower.has(normalized) || privateIdsLower.has(normalized))) return true;
    const lower = value.toLowerCase();
    for (const privatePath of privatePathsLower) {
      if (privatePath.length >= 4 && lower.includes(privatePath)) return true;
    }
    for (const privateId of privateIdsLower) {
      if (privateId.length >= 3 && lower.includes(privateId)) return true;
    }
    return false;
  };

  return {
    sourceByPath,
    privatePaths,
    unreadablePaths,
    privacy,
    hasPrivateMaterial,
    matchesPrivateLinkTarget,
    matchesPrivateText,
    matchesPrivateQueryTerm,
  };
}

function savedInventoryViewReferencesPrivate(
  view: SavedInventoryView,
  ctx: InventoryPrivacyContext,
): boolean {
  if (!ctx.hasPrivateMaterial) return false;
  const candidates: string[] = [view.id, view.name, view.search, view.location, view.sortKey];
  for (const pill of view.filters ?? []) {
    if (pill.field) candidates.push(pill.field);
    if (typeof pill.value === "string") candidates.push(pill.value);
  }
  if (view.columnConfig?.visibleCustomKeys) {
    candidates.push(...view.columnConfig.visibleCustomKeys);
  }
  if (view.columnConfig) {
    candidates.push(...(view.columnConfig.columnOrder ?? []), ...(view.columnConfig.pinnedColumns ?? []));
    candidates.push(...Object.keys(view.columnConfig.columnWidths ?? {}));
  }
  if (view.columnConfig?.customLabels) {
    for (const [k, label] of Object.entries(view.columnConfig.customLabels)) {
      candidates.push(k, label);
    }
  }
  return candidates.some((entry) => typeof entry === "string" && entry.trim().length > 0 && ctx.matchesPrivateQueryTerm(entry));
}

function savedImportMappingReferencesPrivate(
  preset: SavedInventoryImportMapping,
  ctx: InventoryPrivacyContext,
): boolean {
  if (!ctx.hasPrivateMaterial) return false;
  const candidates: string[] = [preset.id, preset.name];
  for (const val of Object.values(preset.mapping ?? {})) {
    if (typeof val === "string") candidates.push(val);
  }
  for (const spec of preset.customColumns ?? []) {
    candidates.push(spec.header, spec.propertyKey);
  }
  return candidates.some((entry) => typeof entry === "string" && entry.trim().length > 0 && ctx.matchesPrivateQueryTerm(entry));
}

async function inventorySettingsPrivacy(app: unknown) {
  const host = app as App | undefined;
  if (!host?.vault?.getMarkdownFiles) {
    throw new OperationRefusalError(503, "SETTINGS_UNAVAILABLE", "Unable to check saved inventory entries against this vault.");
  }
  const ctx = await captureInventoryPrivacyContext(host);
  return {
    visibleView: (view: SavedInventoryView) => !savedInventoryViewReferencesPrivate(view, ctx),
    visibleMapping: (mapping: SavedInventoryImportMapping) => !savedImportMappingReferencesPrivate(mapping, ctx),
  };
}

async function collectPublicInventoryIndexAsync(app: App): Promise<{
  index: InventoryIndexResult;
  sourceByPath: Map<string, string>;
  privacyContext: InventoryPrivacyContext;
}> {
  const privacyContext = await captureInventoryPrivacyContext(app, true);
  let index = await collectInventoryIndexAsync(app, privacyContext.sourceByPath, { failClosedOnReadError: true });
  const unverifiedPaths = getInventoryIndexUnverifiedPaths(index);
  const removals = new Map<string, null>();

  for (let i = 0; i < index.items.length; i++) {
    const item = index.items[i];
    if (
      unverifiedPaths.has(item.path)
      || privacyContext.unreadablePaths.has(item.path)
      || privacyContext.privatePaths.has(item.path)
      || !privacyContext.sourceByPath.has(item.path)
    ) {
      removals.set(item.path, null);
      continue;
    }
    const fm = getInventoryIndexFrontmatter(index, item.path);
    if (isInventoryNotePrivateFrontmatter(fm)) {
      removals.set(item.path, null);
      continue;
    }
    if (privacyContext.hasPrivateMaterial) {
      let referencesPrivate = false;
      if (item.plasmidPath && (privacyContext.matchesPrivateLinkTarget(item.plasmidPath, item.path) || privacyContext.matchesPrivateText(item.plasmidPath, item.path))) {
        referencesPrivate = true;
      }
      if (!referencesPrivate && item.derivativeOf && (privacyContext.matchesPrivateLinkTarget(item.derivativeOf, item.path) || privacyContext.matchesPrivateText(item.derivativeOf, item.path))) {
        referencesPrivate = true;
      }
      if (!referencesPrivate && item.tags?.length) {
        for (const tag of item.tags) {
          if (isPrivateTagString(tag)) {
            referencesPrivate = true;
            break;
          }
          if (tag.startsWith("link:")) {
            const linkTarget = tag.slice(5);
            if (privacyContext.matchesPrivateLinkTarget(linkTarget, item.path) || privacyContext.matchesPrivateText(linkTarget, item.path)) {
              referencesPrivate = true;
              break;
            }
          } else if (privacyContext.matchesPrivateText(tag, item.path)) {
            referencesPrivate = true;
            break;
          }
        }
      }
      if (!referencesPrivate) {
        const evidenceStrings: string[] = [];
        collectFrontmatterStrings(fm, evidenceStrings);
        for (const str of evidenceStrings) {
          if (privacyContext.matchesPrivateText(str, item.path)) {
            referencesPrivate = true;
            break;
          }
        }
        if (!referencesPrivate && privacyContext.privacy.records([item], () => evidenceStrings.join("\n")).length === 0) {
          referencesPrivate = true;
        }
      }
      if (referencesPrivate) {
        removals.set(item.path, null);
      }
    }
  }
  for (const record of index.quarantined) {
    if (
      unverifiedPaths.has(record.path)
      || privacyContext.unreadablePaths.has(record.path)
      || privacyContext.privatePaths.has(record.path)
    ) {
      removals.set(record.path, null);
    }
  }
  if (removals.size > 0) {
    index = updateInventoryIndexPaths(index, removals);
  }
  return { index, sourceByPath: privacyContext.sourceByPath, privacyContext };
}

function validateOperationCustomProperties(
  raw: unknown,
  allowNull: true,
): InventoryCustomPropertiesPatch | undefined;
function validateOperationCustomProperties(
  raw: unknown,
  allowNull: false,
): Record<string, InventoryCustomPropertyValue> | undefined;
function validateOperationCustomProperties(
  raw: unknown,
  allowNull: boolean,
): Record<string, InventoryCustomPropertyValue | null> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "customProperties must be an object.");
  }
  const source = raw as Record<string, unknown>;
  const out: Record<string, InventoryCustomPropertyValue | null> = {};
  let count = 0;
  for (const rawKey of Object.keys(source)) {
    const value = source[rawKey];
    if (value === undefined) continue;
    const keyCheck = validateInventoryCustomPropertyKey(rawKey);
    if (!keyCheck.ok) {
      throw new OperationRefusalError(422, "INVALID_INPUT", keyCheck.reason);
    }
    let cleanValue: InventoryCustomPropertyValue | null;
    if (value === null) {
      if (!allowNull) {
        throw new OperationRefusalError(
          422,
          "INVALID_INPUT",
          `customProperties.${keyCheck.key} cannot be null when registering a new inventory item.`,
        );
      }
      cleanValue = null;
    } else if (typeof value === "string" || typeof value === "boolean") {
      cleanValue = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new OperationRefusalError(
          422,
          "INVALID_INPUT",
          `customProperties.${keyCheck.key} must be a finite number.`,
        );
      }
      cleanValue = Object.is(value, -0) ? 0 : value;
    } else if (Array.isArray(value)) {
      if (value.some((entry) => typeof entry !== "string")) {
        throw new OperationRefusalError(
          422,
          "INVALID_INPUT",
          `customProperties.${keyCheck.key} list entries must be strings.`,
        );
      }
      cleanValue = [...value];
    } else {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `customProperties.${keyCheck.key} must be a string, number, boolean, or array of strings.`,
      );
    }
    Object.defineProperty(out, keyCheck.key, {
      value: cleanValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count++;
  }
  return count > 0 ? out : undefined;
}

function optionalInventoryCustomColumns(raw: unknown): CustomImportColumnSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "customColumns must be an array.");
  }
  if (raw.length > MAX_CUSTOM_COLUMNS_PER_IMPORT) {
    throw new OperationRefusalError(
      422,
      "INVALID_INPUT",
      `customColumns has too many entries (${raw.length}; max ${MAX_CUSTOM_COLUMNS_PER_IMPORT}).`,
    );
  }
  const out: CustomImportColumnSpec[] = [];
  const seenHeaders = new Set<string>();
  const seenKeysLower = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new OperationRefusalError(422, "INVALID_INPUT", `customColumns[${i}] must be an object.`);
    }
    const spec = entry as Record<string, unknown>;
    if (typeof spec.header !== "string" || !spec.header.trim()) {
      throw new OperationRefusalError(422, "INVALID_INPUT", `customColumns[${i}].header must be a non-empty string.`);
    }
    const header = spec.header;
    if (seenHeaders.has(header)) {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `customColumns maps header "${header}" more than once.`,
      );
    }
    const keyCheck = validateInventoryCustomPropertyKey(spec.propertyKey);
    if (!keyCheck.ok) {
      throw new OperationRefusalError(422, "INVALID_INPUT", keyCheck.reason);
    }
    const lowerKey = keyCheck.key.toLowerCase();
    if (seenKeysLower.has(lowerKey)) {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `customColumns maps property key "${keyCheck.key}" more than once.`,
      );
    }
    let valueType: CustomImportValueType | undefined;
    if (spec.type !== undefined) {
      if (typeof spec.type !== "string" || !CUSTOM_IMPORT_VALUE_TYPE_SET.has(spec.type)) {
        throw new OperationRefusalError(
          422,
          "INVALID_INPUT",
          `customColumns[${i}].type must be one of text, number, boolean, date, or list.`,
        );
      }
      valueType = spec.type as CustomImportValueType;
    }
    seenHeaders.add(header);
    seenKeysLower.add(lowerKey);
    out.push({
      header,
      propertyKey: keyCheck.key,
      ...(valueType ? { type: valueType } : {}),
    });
  }
  return out;
}

function optionalInventorySavedMappingId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "savedMappingId must be a non-empty string.");
  }
  return raw.trim();
}

function validateExplicitOperationFilters(raw: unknown): InventoryFilterPill[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "filters must be an array.");
  }
  if (raw.length > 32) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "At most 32 filters are supported per query.");
  }
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new OperationRefusalError(422, "INVALID_INPUT", `filters[${i}] must be an object.`);
    }
    const pill = entry as Record<string, unknown>;
    if (!isValidInventoryFilterFieldId(pill.field)) {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `Filter field "${String(pill.field ?? "")}" is invalid or reserved.`,
      );
    }
    if (typeof pill.operator !== "string" || !INVENTORY_FILTER_OPERATOR_SET.has(pill.operator)) {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `Filter operator "${String(pill.operator ?? "")}" is not supported.`,
      );
    }
    const valueCheck = validateInventoryFilterValue(pill.operator as InventoryFilterOperator, pill.value, undefined, pill.field);
    if (!valueCheck.ok) {
      throw new OperationRefusalError(422, "INVALID_INPUT", `filters[${i}]: ${valueCheck.reason}`);
    }
  }
  return sanitizeInventoryFilters(raw);
}

function validateOperationSortKey(raw: unknown): InventoryTableSortKey | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "sortKey must be a non-empty string.");
  }
  if (INVENTORY_BUILTIN_SORT_KEYS.has(raw)) return raw as InventoryTableSortKey;
  if (raw.startsWith("prop:")) {
    const propKey = raw.slice(5);
    if (propKey.length > 0 && propKey === propKey.trim() && isReadableCustomInventoryPropertyKey(propKey)) {
      return raw as `prop:${string}`;
    }
  }
  throw new OperationRefusalError(422, "INVALID_INPUT", `sortKey "${raw}" is invalid or reserved.`);
}

/**
 * Put a saved view or import mapping, already checked against the entries the
 * caller can see, back into the full stored list. Entries the caller cannot
 * see keep their place and count toward the cap. Names and ids stay unique
 * across every entry, so a save that would take a hidden entry's name or id is
 * refused with the same answer as a save whose own contents reference private
 * material. The refusal never says that a hidden entry exists or what it holds,
 * and a hidden entry is never overwritten.
 */
function mergeVisibleSavedSettingsEntry<T extends { id: string; name: string }>(
  stored: readonly T[],
  isVisible: (entry: T) => boolean,
  saved: T,
  maxEntries: number,
  capMessage: string,
  hiddenRefusal: () => OperationRefusalError,
): { entries: T[]; created: boolean } {
  const hidden = stored.filter((entry) => !isVisible(entry));
  const created = !stored.some((entry) => entry.id === saved.id && isVisible(entry));
  if (created && stored.length >= maxEntries) {
    throw new OperationRefusalError(422, "INVALID_INPUT", capMessage);
  }
  const nameKey = saved.name.toLowerCase();
  if (!isVisible(saved) || hidden.some((entry) => entry.id === saved.id || entry.name.toLowerCase() === nameKey)) {
    throw hiddenRefusal();
  }
  return {
    entries: created ? [...stored, saved] : stored.map((entry) => (entry.id === saved.id ? saved : entry)),
    created,
  };
}

function upsertSavedInventoryImportMapping(
  existing: readonly SavedInventoryImportMapping[],
  rawInput: Record<string, unknown>,
  now: number = Date.now(),
): { mappings: SavedInventoryImportMapping[]; importMapping: SavedInventoryImportMapping; created: boolean } {
  const clean = sanitizeSavedInventoryImportMappings(existing);
  const name = typeof rawInput.name === "string"
    ? rawInput.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, MAX_IMPORT_MAPPING_NAME_LENGTH).trim()
    : "";
  if (!name) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "Import mapping name is required.");
  }
  const requestedId = rawInput.id !== undefined ? String(rawInput.id).trim() : undefined;
  if (requestedId !== undefined) {
    if (!requestedId || requestedId.length > 80 || PROTOTYPE_KEY_SET.has(requestedId) || /[\u0000-\u001f\u007f-\u009f]/.test(requestedId)) {
      throw new OperationRefusalError(422, "INVALID_INPUT", "Import mapping id is invalid.");
    }
  }
  const mappingObj = rawInput.mapping !== undefined ? optionalInventoryImportMapping(rawInput.mapping) ?? {} : {};
  const customColumns = optionalInventoryCustomColumns(rawInput.customColumns);
  const unknownKindsAsOther = rawInput.unknownKindsAsOther !== undefined
    ? optionalOperationBoolean(rawInput.unknownKindsAsOther, "importMapping.unknownKindsAsOther")
    : undefined;

  const nameLower = name.toLowerCase();
  let existingIndex = requestedId !== undefined
    ? clean.findIndex((entry) => entry.id === requestedId)
    : -1;
  if (existingIndex < 0 && requestedId === undefined) {
    existingIndex = clean.findIndex((entry) => entry.name.toLowerCase() === nameLower);
  }
  const nameConflict = clean.findIndex(
    (entry, idx) => idx !== existingIndex && entry.name.toLowerCase() === nameLower,
  );
  if (nameConflict >= 0) {
    throw new OperationRefusalError(422, "INVALID_INPUT", `A saved import mapping named "${name}" already exists.`);
  }

  const safeNow = Number.isFinite(now) ? now : Date.now();
  let id: string;
  let createdAt: number;
  let created: boolean;
  if (existingIndex >= 0) {
    id = clean[existingIndex].id;
    createdAt = clean[existingIndex].createdAt;
    created = false;
  } else {
    if (clean.length >= MAX_SAVED_IMPORT_MAPPINGS) {
      throw new OperationRefusalError(
        422,
        "INVALID_INPUT",
        `You can save at most ${MAX_SAVED_IMPORT_MAPPINGS} inventory import mappings.`,
      );
    }
    const existingIds = new Set(clean.map((entry) => entry.id));
    if (requestedId) {
      id = requestedId;
    } else {
      const slug = name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "mapping";
      const base = `mapping-${slug}-${Math.max(0, Math.floor(safeNow)).toString(36)}`;
      id = base;
      for (let seq = 2; existingIds.has(id) && seq < 10_000; seq++) {
        id = `${base}-${seq}`;
      }
    }
    createdAt = safeNow;
    created = true;
  }

  const candidate: SavedInventoryImportMapping = {
    id,
    name,
    mapping: mappingObj,
    ...(customColumns && customColumns.length > 0 ? { customColumns } : {}),
    ...(unknownKindsAsOther !== undefined ? { unknownKindsAsOther } : {}),
    version: 1,
    createdAt,
    updatedAt: existingIndex >= 0 ? Math.max(clean[existingIndex].updatedAt, safeNow) : safeNow,
  };
  const sanitizedCandidate = sanitizeSavedInventoryImportMappings([candidate])[0];
  if (!sanitizedCandidate) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "Saved import mapping definition is invalid.");
  }
  const next = clean.slice();
  if (existingIndex >= 0) next[existingIndex] = sanitizedCandidate;
  else next.push(sanitizedCandidate);
  return { mappings: next, importMapping: sanitizedCandidate, created };
}

function inventoryBulkImportOperationOptions(
  input: {
    mapping?: unknown;
    customColumns?: unknown;
    dryRun?: unknown;
    overwrite?: unknown;
    folder?: unknown;
    now?: unknown;
    csvLoadedAt?: unknown;
    onConflict?: unknown;
    expectedRevisions?: unknown;
    expectedRevision?: unknown;
    approvedInputSha256?: unknown;
    previewReceipt?: unknown;
    commitMode?: unknown;
    clearFieldsByRow?: unknown;
    transactionsByRow?: unknown;
  },
  forceDryRun = false,
): BulkImportOptions {
  return {
    dryRun: forceDryRun || optionalOperationBoolean(input.dryRun, "dryRun") === true,
    mapping: optionalInventoryImportMapping(input.mapping),
    customColumns: optionalInventoryCustomColumns(input.customColumns),
    overwrite: optionalOperationBoolean(input.overwrite, "overwrite") === true,
    folder: optionalInventoryImportFolder(input.folder),
    now: optionalFiniteOperationNumber(input.now, "now"),
    csvLoadedAt: optionalFiniteOperationNumber(input.csvLoadedAt, "csvLoadedAt"),
    onConflict: optionalInventoryConflictPolicy(input.onConflict),
    expectedRevisions: optionalOperationRevisionMap(input.expectedRevisions),
    expectedRevision: optionalOperationRevision(input.expectedRevision, "expectedRevision"),
    approvedInputSha256: optionalOperationRevision(input.approvedInputSha256, "approvedInputSha256"),
    commitMode: optionalInventoryCommitMode(input.commitMode),
    clearFieldsByRow: optionalInventoryClearFieldsByRow(input.clearFieldsByRow),
    transactionsByRow: optionalInventoryTransactionsByRow(input.transactionsByRow),
  };
}

function inventoryImportReceiptBinding(
  text: string,
  options: BulkImportOptions,
  sourceRevisions: Readonly<Record<string, string>>,
  savedMappingId?: string,
): Record<string, unknown> {
  return {
    text,
    options: {
      mapping: options.mapping ?? {},
      customColumns: (options.customColumns ?? []).map((spec) => ({
        header: spec.header,
        propertyKey: spec.propertyKey,
        type: spec.type ?? "text",
      })),
      savedMappingId: savedMappingId ?? null,
      overwrite: options.overwrite === true,
      folder: normalizeInventoryFolder(options.folder),
      now: options.now,
      csvLoadedAt: options.csvLoadedAt ?? null,
      onConflict: options.onConflict ?? "skip",
      expectedRevisions: options.expectedRevisions ?? {},
      expectedRevision: options.expectedRevision ?? null,
      approvedInputSha256: options.approvedInputSha256 ?? null,
      commitMode: options.commitMode ?? "best-effort",
      clearFieldsByRow: options.clearFieldsByRow ?? {},
      transactionsByRow: options.transactionsByRow ?? {},
      historyActor: options.historyActor,
      unknownKindsAsOther: options.unknownKindsAsOther === true,
    },
    sourceRevisions,
    reviewedPlan: options.reviewedPlan,
  };
}

function receiptEffectiveNow(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const details = (value as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const now = (details as { now?: unknown }).now;
  return Number.isSafeInteger(now) && (now as number) >= 0 ? now as number : undefined;
}

const COMPACT_BULK_DRY_RUN_ROW_THRESHOLD = 500;
const COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT = 200;
const COMPACT_BULK_DRY_RUN_MAX_ESTIMATED_BYTES = 2 * 1024 * 1024;

function compactLargeBulkDryRunReport(
  report: BulkImportReport,
  previewReceipt: WritePreviewReceipt,
): BulkImportReport & { previewReceipt: WritePreviewReceipt } & Record<string, unknown> {
  const estimatedBytes =
    report.created.length * 320
    + report.errors.length * 200
    + report.skipped.length * 160
    + report.conflicts.length * 200
    + report.warnings.length * 160;
  const shouldCompact =
    report.created.length > COMPACT_BULK_DRY_RUN_ROW_THRESHOLD
    || report.errors.length > COMPACT_BULK_DRY_RUN_ROW_THRESHOLD
    || report.skipped.length > COMPACT_BULK_DRY_RUN_ROW_THRESHOLD
    || report.conflicts.length > COMPACT_BULK_DRY_RUN_ROW_THRESHOLD
    || report.warnings.length > COMPACT_BULK_DRY_RUN_ROW_THRESHOLD
    || estimatedBytes > COMPACT_BULK_DRY_RUN_MAX_ESTIMATED_BYTES;
  if (!shouldCompact) {
    return { ...report, previewReceipt };
  }
  const collisionSkips = report.skipped.filter((entry) => entry.reason.startsWith("id-collision"));
  const allCollisions = [...report.conflicts, ...collisionSkips];
  const { reviewedPlan, ...rest } = report;
  return {
    ...rest,
    previewReceipt,
    compact: true,
    validCount: report.created.length,
    createdCount: report.created.length,
    skippedCount: report.skipped.length,
    errorCount: report.errors.length,
    conflictCount: report.conflicts.length,
    collisionCount: allCollisions.length,
    warningCount: report.warnings.length,
    created: report.created.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    createdTruncated: report.created.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    skipped: report.skipped.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    skippedTruncated: report.skipped.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    errors: report.errors.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    errorsTruncated: report.errors.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    conflicts: report.conflicts.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    conflictsTruncated: report.conflicts.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    collisions: allCollisions.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    collisionsTruncated: allCollisions.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    warnings: report.warnings.slice(0, COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT),
    warningsTruncated: report.warnings.length > COMPACT_BULK_DRY_RUN_SAMPLE_LIMIT,
    ...(reviewedPlan ? {
      reviewedPlanSummary: {
        rowCount: reviewedPlan.rows.length,
        constructCount: reviewedPlan.constructs.length,
      },
    } : {}),
  };
}

async function executeInventoryBulkImportOperation(
  input: Record<string, unknown>,
  app: unknown,
  context: OperationExecutionContext | undefined,
  forceDryRun = false,
): Promise<BulkImportReport & { previewReceipt?: WritePreviewReceipt }> {
  if (typeof input.text !== "string") throw new Error("text is required");
  if (input.text.length > MAX_INVENTORY_BULK_IMPORT_BYTES) {
    throw new Error(`text is too large (${input.text.length} bytes; max ${MAX_INVENTORY_BULK_IMPORT_BYTES}).`);
  }
  const options = inventoryBulkImportOperationOptions(input, forceDryRun);
  const savedMappingId = optionalInventorySavedMappingId(input.savedMappingId);
  const parsedHeaders = autoDetectAndParse(input.text).headers;
  if (savedMappingId) {
    const savedMappings = sanitizeSavedInventoryImportMappings(
      readInventorySettingsPlugin(app)?.settings?.savedInventoryImportMappings,
    );
    const preset = savedMappings.find((entry) => entry.id === savedMappingId);
    if (!preset || !(await inventorySettingsPrivacy(app)).visibleMapping(preset)) {
      throw new OperationRefusalError(
        404,
        "IMPORT_MAPPING_NOT_FOUND",
        "Saved import mapping was not found.",
      );
    }
    const applied = applySavedImportMapping(preset, parsedHeaders);
    const explicitMapping = options.mapping ?? {};
    const mergedMapping: Partial<ImportColumnMapping> = {
      ...applied.mappingOverride,
      ...explicitMapping,
    };
    const explicitBuiltInHeaders = new Set(
      Object.values(explicitMapping).filter((value): value is string => typeof value === "string" && value.length > 0),
    );
    const explicitCustom = options.customColumns ?? [];
    const explicitCustomHeaders = new Set(explicitCustom.map((spec) => spec.header));
    const explicitCustomKeysLower = new Set(explicitCustom.map((spec) => spec.propertyKey.toLowerCase()));
    const mergedCustomColumns: CustomImportColumnSpec[] = [
      ...applied.customColumns.filter((spec) =>
        !explicitBuiltInHeaders.has(spec.header)
        && !explicitCustomHeaders.has(spec.header)
        && !explicitCustomKeysLower.has(spec.propertyKey.toLowerCase()),
      ),
      ...explicitCustom,
    ];
    options.mapping = mergedMapping;
    options.customColumns = mergedCustomColumns.length > 0 ? mergedCustomColumns : undefined;
    if (typeof preset.unknownKindsAsOther === "boolean" && options.unknownKindsAsOther === undefined) {
      options.unknownKindsAsOther = preset.unknownKindsAsOther;
    }
  }
  const dryRun = forceDryRun || options.dryRun === true;
  options.dryRun = dryRun;
  options.now = options.now ?? receiptEffectiveNow(input.previewReceipt) ?? Date.now();
  options.requireRevision = !forceDryRun && operationRequiresOutputRevision(context);
  // Both preview entry points enforce the same overwrite preconditions.
  if (forceDryRun) options.requireRevision = operationRequiresOutputRevision(context);
  options.historyActor = operationActor(context);
  options.signal = context?.signal;
  const rollbackVault = context?.inventoryRollbackVault;
  const stockIndex = new InventoryStockIndex((app as App | undefined)?.metadataCache);
  options.redactPrivateOwners = (path, source) => isStockPathPrivateInIndex(app as App | undefined, stockIndex, path, source, operationRequiresOutputRevision(context));
  // A local save without a receipt still gets the import's final ownership scan.
  // Receipt bytes also seed this call's planning index; do not read the same stock twice for planning.
  if (!dryRun && !requiresBridgePreviewReceipt(context)) {
    return bulkImportInventory(input.text, app, options, { stockIndex, rollbackVault });
  }
  const sourceRevisions = await collectInventoryItemRevisions(app, stockIndex, { redactPrivateOwners: options.redactPrivateOwners });
  const mapping = mergeImportColumnMapping(detectColumnMapping(parsedHeaders), options.mapping);
  const plasmidReferences = mapping.plasmidPath ? await scanImportPlasmids(app, undefined, options.redactPrivateOwners) : [];
  const batch = { stockIndex, plasmidReferences, rollbackVault };
  const preview = await bulkImportInventory(input.text, app, { ...options, dryRun: true }, batch);
  options.reviewedPlan = preview.reviewedPlan ?? { rows: [], constructs: [] };
  const binding = inventoryImportReceiptBinding(input.text, options, sourceRevisions, savedMappingId);
  const receipts = writePreviewReceiptRegistryForApp(app);
  if (!dryRun && requiresBridgePreviewReceipt(context)) {
    // The import takes per-target locks, not one batch lock, so the receipt
    // is consumed synchronously against the revisions just read and before
    // the first write; the import's own target revision checks cover the
    // rest. A failed import still spends the receipt.
    receipts.consume(input.previewReceipt, "inventory-bulk-import", binding, "Inventory import");
  }
  const report = dryRun ? preview : await bulkImportInventory(input.text, app, options, batch);
  if (!dryRun) return report;
  const previewReceipt = receipts.issue("inventory-bulk-import", binding, { now: options.now });
  return compactLargeBulkDryRunReport(report, previewReceipt);
}

function optionalInventoryTransactionsByRow(raw: unknown): Record<number, InventoryTransaction> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OperationRefusalError(422, "INVALID_INPUT", "transactionsByRow must be an object keyed by CSV row number.");
  const result: Record<number, InventoryTransaction> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[1-9]\d*$/.test(key) || Number(key) < 2 || !value || typeof value !== "object" || Array.isArray(value)) {
      throw new OperationRefusalError(422, "INVALID_INPUT", "transactionsByRow entries must be transaction objects keyed by CSV row number starting at 2.");
    }
    result[Number(key)] = value as InventoryTransaction;
  }
  return result;
}

function optionalOperationRevision(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !normalizeVaultRevision(raw)) {
    throw new Error(`${label} must be a strong sha256 revision.`);
  }
  return raw;
}

function optionalInventoryClearFieldsByRow(raw: unknown): Record<number, string[]> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("clearFieldsByRow must map CSV row numbers to lists of fields to clear.");
  const result: Record<number, string[]> = {};
  for (const [row, fields] of Object.entries(raw)) {
    if (!/^[1-9]\d*$/.test(row) || !Number.isSafeInteger(Number(row)) || Number(row) < 2
      || !Array.isArray(fields) || fields.some(field => typeof field !== "string" || !field.trim())) {
      throw new Error("clearFieldsByRow must map CSV row numbers starting at 2 to lists of field names, for example {2: [tags]}.");
    }
    const cleanFields = [...new Set(fields as string[])];
    for (const field of cleanFields) {
      if (field.startsWith("prop:")) {
        const keyCheck = validateInventoryCustomPropertyKey(field.slice(5));
        if (!keyCheck.ok) {
          throw new OperationRefusalError(422, "INVALID_INPUT", keyCheck.reason);
        }
      }
    }
    result[Number(row)] = cleanFields.sort();
  }
  return result;
}

function optionalInventoryCommitMode(raw: unknown): "atomic" | "best-effort" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "atomic" || raw === "best-effort") return raw;
  throw new Error('commitMode must be "atomic" or "best-effort".');
}

function optionalOperationRevisionMap(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("expectedRevisions must be an object when provided.");
  }
  const out: Record<string, string> = {};
  for (const [path, value] of Object.entries(raw)) {
    if (typeof value !== "string" || !normalizeVaultRevision(value)) {
      throw new Error(`expectedRevisions.${path} must be a strong sha256 revision.`);
    }
    const cleanPath = normalizeVaultPath(path);
    if (!cleanPath) throw new Error(`expectedRevisions.${path} must be a safe vault-relative path.`);
    Object.defineProperty(out, cleanPath, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function optionalOperationBoolean(raw: unknown, label: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") throw new Error(`${label} must be a boolean.`);
  return raw;
}

function optionalFiniteOperationNumber(raw: unknown, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isSafeInteger(raw) || (raw as number) < 0) {
    throw new Error(`${label} must be a non-negative safe-integer epoch in milliseconds.`);
  }
  return raw as number;
}

function optionalInventoryImportMapping(raw: unknown): Partial<ImportColumnMapping> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("mapping must be an object when provided.");
  }
  return raw;
}

function optionalInventoryImportFolder(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Error("folder must be a string when provided.");
  // Any folder outside Inventory, the agent ledger's among them, is a refusal the caller can act on.
  try { return normalizeInventoryFolder(raw); } catch (error) {
    throw new OperationRefusalError(422, "INVALID_INPUT", error instanceof Error ? error.message : String(error));
  }
}

function optionalInventoryConflictPolicy(raw: unknown): "skip" | "overwrite" | "merge" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "skip" || raw === "overwrite" || raw === "merge") return raw;
  throw new Error('onConflict must be one of "skip", "overwrite", or "merge".');
}

function normalizeGoldenGateDesignOperationInput<T extends GoldenGateDesignInput>(input: T): T {
  return {
    ...input,
    parts: normalizeGoldenGateOperationParts(input.parts),
  };
}

function normalizeGoldenGateSplitSetOperationInput(input: GoldenGateSplitSetInput): GoldenGateSplitSetInput {
  const hasSequencePath = input.sequence !== undefined || input.fragmentCount !== undefined;
  if (hasSequencePath) {
    if (input.sequence === undefined || input.fragmentCount === undefined) {
      throw new Error("Golden Gate SplitSet requires both sequence and fragmentCount, or an ordered parts array.");
    }
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, "sequence");
    const fragmentCount = normalizePositiveOperationInteger(input.fragmentCount, "fragmentCount");
    if (fragmentCount > MAX_GOLDEN_GATE_OPERATION_PARTS) {
      throw new Error(`Golden Gate SplitSet accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} fragments per request.`);
    }
    const maxFragments = input.maxFragments === undefined
      ? undefined
      : normalizePositiveOperationInteger(input.maxFragments, "maxFragments");
    if (maxFragments !== undefined && maxFragments > MAX_GOLDEN_GATE_OPERATION_PARTS) {
      throw new Error(`Golden Gate SplitSet maxFragments cannot exceed ${MAX_GOLDEN_GATE_OPERATION_PARTS}.`);
    }
    return { ...input, sequence, fragmentCount, maxFragments, parts: [] };
  }
  return normalizeGoldenGateDesignOperationInput(input);
}

function normalizeGoldenGateDomesticateOperationInput(
  input: GoldenGateDomesticateOperationInput,
): GoldenGateDomesticateOperationInput {
  const out: GoldenGateDomesticateOperationInput = { ...input };
  let hasSequenceInput = false;
  if (input.enzyme !== undefined) {
    const enzyme = String(input.enzyme).trim();
    if (enzyme) out.enzyme = enzyme;
    else delete out.enzyme;
  }
  if (input.enzymes !== undefined) {
    if (!Array.isArray(input.enzymes)) throw new Error("Golden Gate domestication enzymes must be an array.");
    const enzymes = input.enzymes.map((enzyme) => String(enzyme).trim()).filter(Boolean);
    if (enzymes.length > MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES) {
      throw new Error(
        `Golden Gate domestication accepts at most ${MAX_GOLDEN_GATE_DOMESTICATE_ENZYMES} enzymes per request.`,
      );
    }
    out.enzymes = enzymes;
  }
  if (input.sequence !== undefined) {
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES, "sequence");
    assertGoldenGateFeaturePayload(input.features, "sequence", sequence.length);
    out.sequence = sequence;
    hasSequenceInput = true;
  }
  if (input.sequences !== undefined) {
    if (!Array.isArray(input.sequences)) throw new Error("Golden Gate domestication sequences must be an array.");
    if (input.sequences.length > MAX_GOLDEN_GATE_OPERATION_PARTS) {
      throw new Error(`Golden Gate domestication accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} sequences per request.`);
    }
    let totalBases = 0;
    out.sequences = input.sequences.map((entry, index) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`sequences[${index}] must be an object.`);
      }
      const sequence = cleanOperationDna(
        (entry as { sequence?: unknown }).sequence,
        `Sequence ${index + 1}`,
        { allowIupac: true },
      );
      assertOperationSequenceLength(sequence, MAX_GOLDEN_GATE_OPERATION_PART_BASES, `Sequence ${index + 1}`);
      totalBases += sequence.length;
      if (totalBases > MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES) {
        throw new Error(
          `Golden Gate domestication input is too large (${totalBases} total bp; max ${MAX_GOLDEN_GATE_OPERATION_TOTAL_BASES} bp).`,
        );
      }
      assertGoldenGateFeaturePayload(entry.features, `Sequence ${index + 1}`, sequence.length);
      return {
        ...(entry as Record<string, unknown>),
        name: typeof (entry as { name?: unknown }).name === "string" ? (entry as { name: string }).name : undefined,
        sequence,
      };
    });
    hasSequenceInput = hasSequenceInput || out.sequences.length > 0;
  }
  if (!hasSequenceInput) {
    throw new Error("Golden Gate domestication requires sequence or sequences.");
  }
  if (input.includeMutatedSequences !== undefined) {
    out.includeMutatedSequences = Boolean(input.includeMutatedSequences);
  }
  return out;
}

function assertOperationRestrictionBudget(sequenceLength: number): void {
  if (sequenceLength > MAX_OPERATION_SEQUENCE_LENGTH) {
    throw new Error(`sequence is too long (${sequenceLength} bp; max ${MAX_OPERATION_SEQUENCE_LENGTH} bp).`);
  }
  const work = sequenceLength * COMMON_ENZYMES.length;
  if (work > MAX_OPERATION_RESTRICTION_SCAN_WORK) {
    throw new Error(
      `restriction-scan input is too large (${work} base-enzyme scans; max ${MAX_OPERATION_RESTRICTION_SCAN_WORK}).`,
    );
  }
}

function assertQuickAlignBudget(seqA: string, seqB: string): void {
  if (seqA.length > MAX_QUICK_ALIGN_SEQUENCE_LENGTH || seqB.length > MAX_QUICK_ALIGN_SEQUENCE_LENGTH) {
    throw new Error(
      PAIRWISE_LENGTH_LIMIT_MESSAGE,
    );
  }
  const cells = (seqA.length + 1) * (seqB.length + 1);
  if (cells > MAX_QUICK_ALIGN_CELLS) {
    throw new Error(
      `Sequences too large for quick-align (${cells} DP cells; max ${MAX_QUICK_ALIGN_CELLS}).`,
    );
  }
}

function assertResearchOperationBudget(input: unknown, label: string): void {
  const json = JSON.stringify(input);
  if (json.length > MAX_RESEARCH_OPERATION_JSON_BYTES) {
    throw new Error(`${label} payload is too large (${json.length} bytes; max ${MAX_RESEARCH_OPERATION_JSON_BYTES}).`);
  }
}

function researchObjectArray(value: unknown, label: string): ResearchObject[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length > MAX_RESEARCH_OPERATION_OBJECTS) {
    throw new Error(`${label} has too many objects (${value.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
  }
  return value as ResearchObject[];
}

function assertGraphOperationBudget(input: unknown, label: string): void {
  // We only roughly cost the JSON shell — engines themselves further bound
  // expensive structures (k-mer sets, BFS frontiers) so this guard mostly
  // exists to stop pathological multi-megabyte payloads from reaching them.
  let json: string;
  try {
    json = JSON.stringify(input);
  } catch {
    throw new Error(`${label} payload is not JSON-serializable`);
  }
  if (typeof json !== "string") {
    throw new Error(`${label} payload is not JSON-serializable`);
  }
  if (json.length > MAX_GRAPH_OPERATION_RAW_BYTES) {
    throw new Error(`${label} payload is too large (${json.length} bytes; max ${MAX_GRAPH_OPERATION_RAW_BYTES}).`);
  }
}

function isOperationRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Array.isArray narrows a readonly collection to a mutable array and loses its element type.
function isOperationArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function goIdArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of GO term IDs`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const raw: unknown = value[index];
    if (typeof raw !== "string") {
      throw new Error(`${label}[${index}] must be a GO term ID`);
    }
    const trimmed = raw.trim();
    const match = /^(?:GO:)?(\d{7})$/iu.exec(trimmed);
    if (!match) {
      throw new Error(`${label}[${index}] must be a canonical GO term ID such as GO:0006468`);
    }
    const normalized = `GO:${match[1]}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function numberArray(value: unknown, label: string): number[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of numbers`);
  const out: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const raw: unknown = value[index];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
      throw new Error(`${label}[${index}] must be a positive safe integer`);
    }
    out.push(raw);
  }
  return out;
}

function optionalBoundedOperationInteger(
  raw: unknown,
  label: string,
  minimum: number,
  maximum?: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isSafeInteger(raw) || (raw as number) < minimum) {
    throw new Error(`${label} must be an integer${minimum === 0 ? "" : ` >= ${minimum}`}.`);
  }
  if (maximum !== undefined && (raw as number) > maximum) {
    throw new Error(`${label} must be an integer <= ${maximum}.`);
  }
  return raw as number;
}

function normalizePpiOperationQuery(query: PpiQueryInput): PpiQueryInput {
  if (typeof query.identifier !== "string" || !query.identifier.trim()) {
    throw new Error("query.identifier must be a non-empty string");
  }
  if (
    query.networkType !== undefined
    && query.networkType !== "functional"
    && query.networkType !== "physical"
  ) {
    throw new Error('query.networkType must be "functional" or "physical"');
  }
  const species = optionalBoundedOperationInteger(query.species, "query.species", 1);
  const requiredScore = optionalBoundedOperationInteger(query.requiredScore, "query.requiredScore", 0, 1_000);
  const limit = optionalBoundedOperationInteger(query.limit, "query.limit", 0);
  return {
    ...query,
    identifier: query.identifier.trim(),
    ...(species === undefined ? {} : { species }),
    ...(requiredScore === undefined ? {} : { requiredScore }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function researchArtifactArray(value: unknown, label: string): ResearchArtifact[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length > MAX_RESEARCH_OPERATION_ARTIFACTS) {
    throw new Error(`${label} has too many artifacts (${value.length}; max ${MAX_RESEARCH_OPERATION_ARTIFACTS}).`);
  }
  return value as ResearchArtifact[];
}

function stripPrivateResearchArtifacts(object: ResearchObject, includePrivate: boolean): ResearchObject {
  if (includePrivate || !object.artifacts?.some((artifact) => isResearchArtifactPrivate(artifact))) return object;
  return {
    ...object,
    artifacts: object.artifacts.filter((artifact) => !isResearchArtifactPrivate(artifact)),
  };
}

// ── Template for contributors ──────────────────────────────────────────────
//
// To add a new analysis operation, copy this block and fill in the details.
// Your operation will automatically appear in:
//   - GET /operations (listing)
//   - POST /operations/:name (execution)
//   - MCP tools: molbio_list_operations / molbio_run_operation
//
// registerOperation<{ sequence: string }, { result: unknown }>({
//   name: "my-analysis",          // kebab-case, unique
//   description: "What it does.", // shown in API listing
//   httpMethod: "POST",
//   requiresWrites: false,        // true only if modifying vault files
//   inputSchema: {
//     type: "object",
//     properties: { sequence: { type: "string", description: "DNA sequence" } },
//     required: ["sequence"],
//   },
//   execute: (input) => {
//     return { result: input.sequence.length };
//   },
// });

// ── reverse-complement ──────────────────────────────────────────────────



// ── translate ───────────────────────────────────────────────────────────



// ── gc-content ──────────────────────────────────────────────────────────



// ── restriction-scan ────────────────────────────────────────────────────



// ── crispr-guide-scan ─────────────────────────────────────────────────



// ── quick-align ─────────────────────────────────────────────────────────



// ── research-object helpers ─────────────────────────────────────────────























// ── native notebook/provenance workflow operations ──────────────────────















// ── ppi_network ─────────────────────────────────────────────────────────
//
// The underlying engine (src/protein/ppi.ts) makes a STRING-DB network call.
// Operations run inside the bridged context where transport injection is not
// tractable, so this op exposes the engine's two pure halves via a `mode`
// discriminator: "url" builds the canonical STRING /api/json/network URL,
// "parse" turns a pre-fetched JSON payload into a typed PpiNetwork (nodes,
// edges, score breakdowns, warnings). Agents fetch the URL externally and
// pipe the JSON back through "parse".



// ── go_dag_slice ────────────────────────────────────────────────────────
//
// QuickGO ancestor walks require multiple network round-trips, which the
// bridged context cannot inject cleanly. This op exposes the engine's pure
// URL builders + JSON parsers behind a `mode` discriminator so agents can
// orchestrate the walk externally and feed parsed data forward.
//
//   mode="terms-url"      → URL for /ontology/go/terms/{ids}
//   mode="ancestors-url"  → URL for /ontology/go/terms/{ids}/ancestors
//   mode="parse-terms"    → parse /terms response into GoTerm[]
//   mode="parse-ancestors"→ parse /ancestors response into id → ancestor[] map



// ── taxonomy_tree ───────────────────────────────────────────────────────
//
// NCBI E-utilities returns XML and the engine layers a builder on top of
// the parsed lineages. This op exposes URL builders, XML parsers, and the
// pure tree builder + compactor behind a `mode` discriminator so callers
// can drive the pipeline incrementally without injecting transports.
//
//   mode="esearch-url" → URL for /entrez/eutils/esearch.fcgi by name
//   mode="efetch-url"  → URL for /entrez/eutils/efetch.fcgi by tax IDs
//   mode="parse-esearch" → parse esearch XML → number[] of tax IDs
//   mode="parse-efetch"  → parse efetch XML → TaxonRecord[]
//   mode="build-tree"    → build TaxonomyTree from records, optionally compact



// ── construct_deps_graph ────────────────────────────────────────────────
//
// Pure construct dependency DAG. Caller supplies the target note path and
// a flat array of ConstructDepNote facts (path, kind, parents, primersUsed,
// operationKind/inputs/output, sources). Engine walks backwards through
// parent/operation/primer/source edges with cycle detection and depth cap.



// ── similarity_graph ────────────────────────────────────────────────────
//
// Pure k-mer Jaccard similarity engine for clustering many DNA or protein
// sequences. Single-shot: caller supplies sequences + alphabet + threshold,
// engine returns nodes, edges, and warnings. No network, no DOM.



// ── codon_cluster_build ────────────────────────────────────────────────
//
// Pure codon-bias clustering engine. Caller supplies a list of CDS
// sequences; engine returns a UPGMA dendrogram, pairwise cosine distance
// matrix, per-sequence 64-d codon frequency vectors, and warnings. No
// network, no DOM. Single-shot — no mode switch.



// ── restriction_heatmap_build ──────────────────────────────────────────
//
// Pure restriction-enzyme × plasmid cut-count heatmap. Caller supplies a
// list of plasmids and enzyme names; engine returns the matrix, per-enzyme
// summary statistics, unique-cutter list, and warnings. No network, no DOM.



// ── provenance_timeline_build ──────────────────────────────────────────
//
// Pure notebook provenance/audit timeline. Caller supplies a flat list of
// ProvenanceEvent records (and optionally a target note path); engine
// builds a temporal DAG with parent/child links, lane assignment, and
// per-kind histograms. No network, no DOM, no fs.



// ── feature_inventory_build ────────────────────────────────────────────
//
// Pure feature inventory: walk every plasmid note's parsed feature list and
// emit a flat queryable `FeatureInventoryEntry[]` plus aggregate counts.
// Bases-first: validates demand for promoting features to first-class graph
// nodes via the "MolBio Bases/Features.base" starter.
// No network, no DOM, no fs.



// ── notebook_connections_build ─────────────────────────────────────────
//
// Pure unified connections engine. Caller supplies a target construct path
// plus pre-built outputs from up to five typed-graph engines (notebook,
// lineage, construct deps, similarity, provenance). Engine merges them
// into one deduplicated `NotebookConnectionsView` with per-lens slices and
// BFS depth from the target. No network, no DOM, no fs.



// ── connections_center_build (vault-backed) ────────────────────────────
//
// Vault-backed companion to `notebook_connections_build`. Where the pure
// version asks the caller to assemble every sub-graph, this one runs all
// four collectors against the live vault (notebook graph, lineage,
// construct deps, provenance) and feeds the result through the same
// builder. External agents that only have a target path can call this
// directly without re-implementing vault scanning.



// ── graph_neighbors (agent context pack tool) ────────────────
//
// Local-neighborhood query for an external agent. Returns the unified
// connections view filtered to nodes within `depth` BFS hops of `path`,
// plus a flat `citations` array (one per edge with evidence). JSON-only,
// designed for LLM consumption.



// ── shortest_path ───────────────────────────────────────────
//
// Unweighted BFS over the unified graph. Useful for "how is X connected
// to Y?" queries. Returns the shortest sequence of nodes + the edges that
// chain them, with each edge's evidence. Returns empty `path` when no
// route exists.



// ── context_pack ────────────────────────────────────────────
//
// Consolidated JSON pack designed to be the input to an external LLM that
// wants to ground answers about a specific construct. Includes neighbors
// at depth 2, the focal note's frontmatter, every evidence citation, and
// inventory linkages.



// ── find_conflicts (cached) ─────────────────
//
// Vault-wide conflict scan. The actual scan logic lives in
// `src/conflicts-compute.ts` and the result is cached by `ConflictsIndex`
// so context_pack's adjacentConflicts slice gets a
// sub-5ms 2nd-call. Detects:
//   (a) parent references in molbio-parent-notes that don't resolve
//   (b) inventory-stocks on plasmid notes referencing missing inventory
//   (c) primer notes whose sequence does NOT bind on the linked plasmid
//       (checks both strands, allowing wildcards via N)
//   (d) feature start/end outside [1, length] on plasmid notes
//       (surfaces stale features after sequence edits)



// ── graph_rag_lite ─────────────────────────────────────────────
//
// One operation, five retrieval modes (local / lineage / workflow /
// global / conflicts). Implementation lives in `src/graph-rag-lite.ts`.
// Designed as the input/context to a calling agent's own LLM — no model
// is bundled here, just structured facts + concrete citation paths.



// ── Golden Gate operations ──────────────────────────────────────────────
//
// These are the API/MCP mirrors of the in-app Golden Gate workflow. The
// legacy molbio_gibson_assembly tool still supports `mode: "goldengate"`;
// these operations expose the dedicated Golden Gate mental model directly.







type GoldenGatePlanOverviewPartInput = Omit<GoldenGateDesignInput["parts"][number], "sequence"> & {
  sequence?: string;
  coreSequence?: string;
  partId?: string;
};

type GoldenGatePlanOverviewInput = Omit<GoldenGateDesignInput, "parts"> & {
  parts?: GoldenGatePlanOverviewPartInput[];
  constructName?: string;
  level?: string;
  topology?: "circular" | "linear";
  detectDomestication?: boolean;
  primerAnnealLength?: number;
  primerSpacer?: string;
};

type GoldenGatePlanOverviewResult = GoldenGatePlannerOverview & {
  junctionCount: number;
  primerPairCount: number;
  warningCount: number;
  construct: {
    name: string;
    length: number;
    topology?: "circular" | "linear";
    featureCount: number;
  };
  parts: Array<GoldenGatePlannerOverview["relationships"]["parts"][number] & {
    primerPair?: {
      forward: { name: string; length: number; quality: unknown };
      reverse: { name: string; length: number; quality: unknown };
    };
  }>;
  validation: {
    ok: boolean;
    score: number;
    message: string;
    fragmentErrorCount: number;
    duplicateCount: number;
    palindromeCount: number;
    reverseComplementConflictCount: number;
    junctions: GoldenGateAssemblyPlan["validation"]["junctions"];
    warnings: string[];
  };
  domestication: GoldenGatePlannerOverview["domestication"] & {
    sites: GoldenGateAssemblyPlan["domestication"]["sites"];
    proposals: GoldenGateDomesticationProposalSummary[];
  };
  junctions: GoldenGateAssemblyPlan["predictedConstruct"]["junctions"];
  graph: GoldenGateAssemblyPlan["graph"];
};

type GoldenGateAssemblyPreview = ReturnType<typeof assembleGoldenGate> | Omit<ReturnType<typeof assembleGoldenGate>,
  "plasmid" | "predictedConstruct" | "graph">;

type GoldenGatePlanOverviewPreview = GoldenGatePlanOverviewResult | Omit<GoldenGatePlanOverviewResult,
  "construct" | "graph" | "navigation" | "sequenceLength" | "curation" | "compactIds"> & { error: string };

type GoldenGateDomesticationProposalSummary =
  Omit<GoldenGateAssemblyPlan["domestication"]["proposals"][number], "mutatedSequence"> & {
    mutatedSequenceLength: number;
  };

function normalizeGoldenGatePlanOverviewParts(
  parts: readonly GoldenGatePlanOverviewPartInput[] = [],
): GoldenGateDesignInput["parts"] {
  return parts.map((part, index) => {
    const { coreSequence, partId, ...rest } = part;
    return {
      ...rest,
      id: rest.id ?? partId,
      name: rest.name ?? `Part ${index + 1}`,
      sequence: rest.sequence ?? coreSequence ?? "",
    };
  });
}

function buildGoldenGatePlanForOverview(
  input: GoldenGatePlanOverviewInput,
  parts: GoldenGateDesignInput["parts"],
): GoldenGateAssemblyPlan {
  const mode = input.mode ?? "default";
  const sharedLevel = mode === "golden-braid" ? "alpha" : input.level;
  const level = normalizeGoldenGateLevel(sharedLevel, mode === "golden-braid" ? "alpha" : "custom");
  const designed = designGoldenGate({
    parts,
    enzyme: input.enzyme,
    mode: input.mode,
    level: sharedLevel,
    circular: input.circular,
    preserveExisting: input.preserveExisting,
  });
  const plannedParts = designed.parts.map((part) => ({
    ...part,
    level: normalizeGoldenGateLevel(part.level, level),
  }));
  const plan = planGoldenGateAssembly(plannedParts, {
    enzyme: input.enzyme,
    circular: input.circular,
    level,
    topology: input.topology,
    constructName: input.constructName ?? "Golden Gate assembly",
    primerAnnealLength: input.primerAnnealLength,
    primerSpacer: input.primerSpacer,
    // A public construct preview must include the digest safety checks.
    detectDomestication: true,
  });
  return plan;
}

function addGoldenGatePlanOverviewCompatibilityFields(
  overview: GoldenGatePlannerOverview,
  plan: GoldenGateAssemblyPlan,
): GoldenGatePlanOverviewResult {
  const plasmid = plan.predictedConstruct.plasmid;
  return {
    ...overview,
    junctionCount: plan.predictedConstruct.junctions.length,
    primerPairCount: plan.primers.length,
    warningCount: overview.warnings.length,
    construct: {
      name: plasmid.name,
      length: plasmid.length,
      topology: plasmid.topology,
      featureCount: plasmid.features?.length ?? 0,
    },
    parts: overview.relationships.parts.map((part, index) => {
      const plannedPart = plan.parts[index];
      return {
        ...part,
        primerPair: plannedPart?.primers ? {
          forward: {
            name: plannedPart.primers.forward.name,
            length: plannedPart.primers.forward.sequence.length,
            quality: plannedPart.primers.forward.quality,
          },
          reverse: {
            name: plannedPart.primers.reverse.name,
            length: plannedPart.primers.reverse.sequence.length,
            quality: plannedPart.primers.reverse.quality,
          },
        } : undefined,
      };
    }),
    validation: {
      ok: plan.validation.ok,
      score: plan.validation.score,
      message: plan.validation.message,
      fragmentErrorCount: plan.validation.fragmentErrors.length,
      duplicateCount: plan.validation.duplicates.length,
      palindromeCount: plan.validation.palindromes.length,
      reverseComplementConflictCount: plan.validation.reverseComplementConflicts.length,
      junctions: plan.validation.junctions,
      warnings: plan.validation.warnings,
    },
    domestication: {
      ...overview.domestication,
      sites: plan.domestication.sites,
      proposals: summarizeGoldenGateDomesticationProposals(plan.domestication.proposals),
    },
    junctions: plan.predictedConstruct.junctions,
    graph: plan.graph,
  };
}

function summarizeGoldenGateDomesticationProposals(
  proposals: GoldenGateAssemblyPlan["domestication"]["proposals"],
): GoldenGateDomesticationProposalSummary[] {
  return proposals.map(({ mutatedSequence, ...proposal }) => ({
    ...proposal,
    mutatedSequenceLength: mutatedSequence.length,
  }));
}

function summarizeGoldenGateDomesticateResult(
  result: ReturnType<typeof domesticateGoldenGate>,
  includeMutatedSequences = false,
) {
  if (includeMutatedSequences) {
    return {
      ...result,
      payloadMode: "full" as const,
    };
  }
  return {
    ...result,
    payloadMode: "summary" as const,
    results: result.results.map((entry) => ({
      ...entry,
      proposals: summarizeGoldenGateDomesticationProposals(entry.proposals),
    })),
  };
}

function addFallbackGoldenGatePlanOverviewCompatibilityFields(
  overview: GoldenGatePlannerOverview,
  input: GoldenGatePlanOverviewInput,
): GoldenGatePlanOverviewResult {
  const graph = {
    nodes: overview.navigation.items.map((item) => ({
      id: item.targetId ?? item.id,
      kind: item.kind === "breakpoint" ? "junction" as const : item.kind,
      label: item.label,
      metadata: item.partId ? { partId: item.partId } : undefined,
    })),
    edges: [] as GoldenGateAssemblyPlan["graph"]["edges"],
  };

  return {
    ...overview,
    junctionCount: overview.relationships.junctions.length,
    primerPairCount: 0,
    warningCount: overview.warnings.length,
    construct: {
      name: input.constructName ?? "Golden Gate assembly",
      length: overview.sequenceLength,
      topology: overview.topology,
      featureCount: overview.relationships.parts.reduce((count, part) => count + part.featureCount, 0),
    },
    parts: overview.relationships.parts,
    validation: {
      ok: overview.readiness.status !== "blocked",
      score: overview.readiness.score,
      message: overview.readiness.message,
      fragmentErrorCount: overview.readiness.issues.filter((issue) => issue.kind === "overhang").length,
      duplicateCount: overview.readiness.issues.filter((issue) => issue.kind === "duplicate").length,
      palindromeCount: overview.readiness.issues.filter((issue) => issue.kind === "overhang" && issue.message.includes("palindrome")).length,
      reverseComplementConflictCount: overview.readiness.issues.filter((issue) => issue.kind === "reverse-complement").length,
      junctions: [],
      warnings: overview.warnings,
    },
    domestication: {
      ...overview.domestication,
      sites: [],
      proposals: [],
    },
    junctions: [],
    graph,
  };
}

function buildGoldenGatePlanOverview(input: GoldenGatePlanOverviewInput): GoldenGatePlanOverviewResult {
  const parts = normalizeGoldenGatePlanOverviewParts(input.parts);
  const plannerOptions = {
    enzyme: input.enzyme,
    mode: input.mode,
    circular: input.circular,
    preserveExisting: input.preserveExisting,
    level: input.level,
    topology: input.topology,
    constructName: input.constructName ?? "Golden Gate assembly",
    primerAnnealLength: input.primerAnnealLength,
    primerSpacer: input.primerSpacer,
    detectDomestication: true,
  };

  try {
    const plan = buildGoldenGatePlanForOverview(input, parts);
    return addGoldenGatePlanOverviewCompatibilityFields(
      buildGoldenGatePlannerOverview(plan, plannerOptions),
      plan,
    );
  } catch {
    const overview = buildGoldenGatePlannerOverview({ parts, options: plannerOptions });
    return addFallbackGoldenGatePlanOverviewCompatibilityFields(overview, input);
  }
}









type GoldenGateCreateConstructInput = GoldenGateAssemblyInput & {
  outputName?: string;
  outputPath?: string;
  folder?: string;
  overwrite?: boolean;
  collision?: "skip" | "overwrite" | "auto-suffix";
  expectedOutputRevision?: string;
  returnNote?: boolean;
  write?: boolean;
  previewReceipt?: unknown;
  acknowledgedWarnings?: boolean;
};









// ── inventory_index_build ───────────────────────────────────────────────
//
// Pure inventory & registry index. Caller supplies a flat list of vault
// candidates (path + frontmatter object) filtered to molbio-kind: inventory;
// engine returns indexed `InventoryItem[]` plus aggregate counts and
// expiry / restock alerts. No network, no DOM, no fs.



/** Agent-supplied location values must be text before serialization or stock locking. */
function assertOperationInventoryLocation(location: unknown, allowClear = false): void {
  if (location === undefined) return;
  if (!location || typeof location !== "object" || Array.isArray(location)) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "location must be an object containing text fields.");
  }
  for (const [field, value] of Object.entries(location)) {
    if (value !== undefined && !(allowClear && value === null) && typeof value !== "string") {
      throw new OperationRefusalError(422, "INVALID_INPUT", `location.${field} must be text; use a string such as "A1" or omit the field.`);
    }
  }
}

// Inventory drafts read current vault ownership; saving still uses the checked import/UI path.
async function inventoryDraftStockWarnings(app: unknown, context: OperationExecutionContext | undefined, desired: InventoryItem, previous?: InventoryItem, expectedSource?: string): Promise<string[]> {
  const vault = (app as App | undefined)?.vault;
  if (!vault?.getMarkdownFiles || !(vault.read ?? vault.cachedRead)) {
    throw new Error("Inventory stock checks need a readable open vault; open the vault and draft again.");
  }
  return withInventoryStockWrite(vault, desired, async () => {
    const stockIndex = new InventoryStockIndex((app as App).metadataCache);
    const redactPrivateOwners = (path: string) => isStockPathPrivateInIndex(app as App, stockIndex, path, undefined, operationRequiresOutputRevision(context));
    if (!previous && vault.getAbstractFileByPath?.(desired.path)) {
      const existingFile = vault.getAbstractFileByPath(desired.path);
      let isExistingPrivate = redactPrivateOwners(desired.path);
      if (!isExistingPrivate && existingFile) {
        try {
          const existingSource = await (vault.read ?? vault.cachedRead).call(vault, existingFile as TFile);
          if (typeof existingSource === "string") {
            const parsedFm = parseSourceFrontmatter(existingSource);
            isExistingPrivate = (parsedFm.present && !parsedFm.frontmatter)
              || (parsedFm.frontmatter ? isInventoryNotePrivateFrontmatter(parsedFm.frontmatter) : false)
              || hasInlinePrivateTagInMarkdown(existingSource);
          }
        } catch {
          isExistingPrivate = true;
        }
      }
      throw new Error(isExistingPrivate
        ? `${desired.path} is already claimed by another stock (private); choose another path.`
        : `${desired.path} already exists; choose another path for the new stock.`);
    }
    let livePrevious: InventoryItem | undefined;
    if (previous) {
      const file = vault.getAbstractFileByPath(previous.path);
      if (!isOperationFile(file)) throw new Error(`${previous.path} no longer exists; read the stock and draft again.`);
      const source = await (vault.read ?? vault.cachedRead).call(vault, file);
      if (expectedSource !== undefined && source !== expectedSource) {
        throw new OperationRevisionConflictError({ path: previous.path }, computeVaultRevision(expectedSource), computeVaultRevision(source));
      }
      // The update builder already parsed these exact bytes, including an explicitly reviewed repair activation.
      livePrevious = parseInventoryItemMarkdown(source, previous.path, { allowRepairStub: expectedSource !== undefined });
      if (expectedSource !== undefined && isRepairStubFrontmatter(parseInventoryFrontmatterMarkdown(source, previous.path))) livePrevious.repairStub = true;
      if (livePrevious.id !== previous.id) throw new Error(`${previous.path} changed inventory identity; read the stock and draft again.`);
    }
    const skipped = await assertInventoryStockAvailable(vault, desired, stockIndex, livePrevious, { redactPrivateOwners });
    const warning = describeSkippedStockNotes(skipped, { redactPrivateOwners });
    return warning ? [warning] : [];
  });
}

// ── inventory_item_lookup ───────────────────────────────────────────────
//
// Pure search wrapper around `findInventoryItems`. Caller supplies the
// previously-built items array (from inventory_index_build) plus a query.



// ── inventory_plasmid_links_build ───────────────────────────────────────
//
// Pure plasmid ↔ inventory linkage helper. Caller supplies the previously
// indexed `InventoryItem[]` (typically from inventory_index_build) and the
// engine groups them by `plasmidPath`, surfacing per-plasmid stock lists
// plus drift warnings (e.g., a non-plasmid-stock kind that references a
// plasmidPath). Read-only.



// ── inventory_drift_report_build ───────────────────────────────────────
//
// Pure three-way drift report between inventory items and plasmid notes.
// Surfaces broken plasmidPath references, orphaned plasmid-stocks (kind
// is plasmid-stock but plasmidPath missing), and plasmid notes whose
// `inventory-stocks` frontmatter references unknown ids. Read-only.



// ── inventory_bulk_import ───────────────────────────────────────────────
//
// Vault-aware bulk import of inventory items from CSV / TSV text. Pure
// parser + validator stages on top of `notebook-inventory-import.ts`,
// then writes one note per accepted row through the standard vault
// upsert helper. When `dryRun: true`, no writes occur and the report's
// `created[]` entries describe what *would* be written.
//
// This is the only inventory operation that materialises notes
// directly (analogous to `export_package_materialize`); `inventory_item_register`
// only produces markdown for the caller to write. We bundle the dual
// surface here so a single MCP/HTTP call can move 50 items at once
// rather than 50 round-trips.



// ── inventory_bulk_import_dry_run ───────────────────────────────────────
//
// Read-only convenience wrapper around `inventory_bulk_import` that
// always sets dryRun=true. Useful for UI preview tables and test
// scenarios where the agent shouldn't mutate the vault.

























// ── Excalidraw scene emitters ────────────────────────────────
//
// Four write operations that wrap the pure
// `src/notebook-excalidraw.ts` engine and materialise the resulting
// Excalidraw scene as a vault file. Output format is selectable:
//
//   - `output: "obsidian"` (default) — wraps the JSON in the Obsidian-
//     Excalidraw-Plugin's `.excalidraw.md` shape so the file participates
//     in the graph view, search, and link resolution; opens directly in
//     the dedicated Excalidraw view when the plugin is installed.
//   - `output: "raw"` — emits a plain `.excalidraw` file with bare JSON,
//     suitable for excalidraw.com or any vanilla Excalidraw client.
//
// The emitter never depends on the Excalidraw plugin being installed —
// the file is valid JSON either way. The companion
// `src/excalidraw-plugin-bridge.ts` handles plugin detection + open.

type ExcalidrawOutputFormat = "obsidian" | "raw";

interface ExcalidrawEmitResult {
  /** Vault-relative path of the file we wrote (or would have written). */
  written: string;
  /** Number of elements in the scene — useful for callers showing a summary. */
  sceneSize: number;
  /** Output format chosen — echoes the input for round-trippable tooling. */
  output: ExcalidrawOutputFormat;
  /**
   * The action the vault upsert took. The verb space:
   * "created" — fresh file written
   * "overwritten" — caller passed collision:"overwrite" and we replaced it
   * "renamed" — caller hit a collision and we auto-suffixed (default)
   * "skipped" — caller explicitly opted in to silent-skip
   * The legacy "updated" verb is kept for back-compat callers.
   * "preview" — a bridge or MCP call without write:true; nothing was written
   */
  action: "created" | "updated" | "overwritten" | "renamed" | "skipped" | "preview";
  /** True when nothing was written; repeat the call with write:true to save. */
  previewOnly?: boolean;
  /**
   * When `action === "renamed"`, this is the path the caller asked for
   * before the auto-suffix loop picked a free slot. Omitted otherwise so
   * existing JSON shape stays minimal for the common path.
   */
  requested?: string;
}

function pickExcalidrawOutput(value: unknown, fallback: ExcalidrawOutputFormat): ExcalidrawOutputFormat {
  if (value === "obsidian" || value === "raw") return value;
  return fallback;
}

function defaultExcalidrawPath(basename: string, output: ExcalidrawOutputFormat, folder?: string): string {
  const safeBasename = safeVaultFileName(basename);
  const ext = output === "obsidian" ? "excalidraw.md" : "excalidraw";
  const dir = folder && typeof folder === "string" ? folder.trim() : "";
  return dir ? `${dir.replace(/^\/+|\/+$/g, "")}/${safeBasename}.${ext}` : `${safeBasename}.${ext}`;
}

async function writeExcalidrawScene(
  scene: ExScene,
  path: string,
  output: ExcalidrawOutputFormat,
  app: unknown,
  options: {
    overwrite?: boolean;
    collision?: VaultCollisionStrategy;
    expectedRevision?: VaultRevision;
    requireRevision?: boolean;
    owner?: string;
    /** Return the planned scene without writing it. */
    preview?: boolean;
  } = {},
): Promise<ExcalidrawEmitResult> {
  const body = output === "obsidian" ? wrapForObsidian(scene) : toRawJson(scene);
  if (options.preview) {
    return { written: normalizeVaultPath(assertVaultOutputPath(path)), sceneSize: scene.elements.length, output, action: "preview", previewOnly: true };
  }
  const privacy = await captureStandaloneExportPrivacy(app as App);
  const assertPublicScene = (evidence: string) => {
    if (privacy.matches(evidence)) throw new OperationRefusalError(422, "PRIVATE_SCENE_REQUIRES_CONSENT",
      "This scene includes private data. Export it from Connections Center or Visualize and choose Save as private, or remove the private labels and choose a public destination.");
  };
  assertPublicScene([path, body, ...scene.elements.flatMap(element => element.type === "text" ? [element.text] : [])].join("\n"));
  // Default to auto-suffix so "regenerate the scene" produces a fresh
  // file instead of silently no-op'ing. Callers can still opt in to
  // overwrite via `options.overwrite: true` (legacy) or
  // `options.collision: "overwrite"` (preferred).
  const collision: VaultCollisionStrategy = options.collision
    ?? (options.overwrite === true ? "overwrite" : "auto-suffix");
  const result = await upsertVaultText(app, path, body, {
    collision,
    expectedRevision: options.expectedRevision,
    requireRevision: options.requireRevision,
    owner: options.owner,
    beforeWrite: async (planned) => {
      assertPublicScene(planned.map(item => item.path).join("\n"));
      await privacy.assertCurrent();
    },
  });
  return {
    written: result.path,
    sceneSize: scene.elements.length,
    output,
    action: result.action,
    ...(result.action === "renamed" ? { requested: result.requested } : {}),
  };
}

/**
 * Emit an Activity log entry against an excalidraw scene we
 * just wrote, so the Activity panel + note appendix surface the
 * scene's lineage. The Activity log requires a TFile pin, so we resolve
 * the just-written path back to its TFile via the vault. Silent on any
 * shape mismatch — this is best-effort provenance, not a primary action.
 */
async function logExcalidrawEmitActivity(
  app: unknown,
  action: "excalidraw-emit-plasmid" | "excalidraw-emit-graph" | "excalidraw-emit-connections" | "excalidraw-emit-inventory",
  result: ExcalidrawEmitResult,
  detail: string,
  context?: OperationExecutionContext,
): Promise<void> {
  if (result.action === "skipped" || result.action === "preview") return;
  try {
    const obsidianApp = app as App | undefined;
    const file = obsidianApp?.vault?.getAbstractFileByPath?.(result.written);
    if (!(file instanceof TFile)) return;
    const actor = operationActor(context);
    await logActivity(obsidianApp as App, file, action, detail, actor, {
      outputNotePath: result.written,
      actorClient: actor,
      ...(result.action === "renamed" && result.requested
        ? { outputCollision: { requested: result.requested, resolved: result.written } }
        : {}),
      resultStatus: "succeeded",
    });
  } catch {
    // Best-effort — never block the primary write on a log failure.
  }
}

// ── excalidraw_emit_plasmid ─────────────────────────────────────────────
//
// Caller supplies the parsed plasmid input directly (name + length +
// topology + features) so the operation stays pure with respect to the
// vault — vault reading is the integration layer's job. The optional
// `outputPath` overrides the default `<name>.excalidraw.md` placement.



// ── excalidraw_emit_graph ───────────────────────────────────────────────
//
// Generic node-link graph emitter. Caller supplies the graph shape
// (nodes/edges) and a destination path; engine lays out the nodes on a
// circle (or honours pre-baked x/y coords) and emits arrows for each
// edge. Use this for ad-hoc agent-driven scenes where neither the
// plasmid nor the connections nor the inventory shape fits.



// ── excalidraw_emit_connections ─────────────────────────────────────────
//
// Connections-Center scene emitter. Caller supplies the precomputed
// `NotebookConnectionsView` shape (or its `nodes` + `edges` slice); the
// engine renders a center node ringed by per-lens sectors. Lens-aware
// colouring matches the in-modal palette so an exported scene matches
// what the user sees on-screen.



// ── excalidraw_emit_inventory ───────────────────────────────────────────
//
// Inventory ↔ plasmid linkage scene. Caller supplies inventory items
// (each with optional `linkedPlasmids` ids) and the matching plasmid
// list; engine produces a two-column layout (items left, plasmids right)
// with arrows connecting the linkage. Mirrors the structure used by
// `inventory_plasmid_links_build` so a single agent call can compute the
// links and another can render them.



// ── sankey_operations_build ─────────────────────────────────────────────
//
// Pure operation-flow Sankey builder. Caller supplies a flat list of
// SankeyEvent records (timestamp / operation / inputs / outputs / kind);
// engine emits a layered DAG of input → operation → output nodes plus
// frequency-weighted links. Mirrors the provenance_timeline_build shape
// but produces the column-aware Sankey view used by the Sankey modal.
// No network, no DOM, no fs.



// ── canvas_strategy_emit ───────────────────────────────────────────────────
//
// Canvas Strategy Generator. Resolves a target plasmid (and
// optional primer notes) from the vault, then runs the pure
// `buildStrategyCanvas` engine to emit an Obsidian JSON Canvas
// (`.canvas`) representing the full cloning workflow: backbone + insert
// + primers → digest/PCR → assembly → QC + final plasmid.
//
// The op is HTTP-callable (POST /operations/canvas_strategy_emit) and
// MCP-exposed (molbio_canvas_strategy_emit) so an agent can ask for a
// strategy diagram without opening the modal. Write side-effects are
// scoped to a single `.canvas` file under the plasmid's folder (or a
// caller-specified outputPath).

interface CanvasStrategyEmitResult {
  /** Vault-relative path of the `.canvas` file we wrote (or would have written). */
  canvasPath: string;
  /** Total node count in the emitted canvas. */
  nodeCount: number;
  /** Non-fatal advisories surfaced by the engine. */
  warnings: string[];
  /**
   * Action verb space mirrors VaultWriteResult. Default behaviour is
   * `auto-suffix`, so a re-run that hits a collision returns "renamed" with
   * `requestedPath` set to the original target.
   */
  action: "created" | "updated" | "overwritten" | "renamed" | "skipped";
  /** Original path the caller asked for, when we had to auto-suffix. */
  requestedPath?: string;
}



// ---------------------------------------------------------------------------
// Registered operations default to `collision: "auto-suffix"` instead of
// `silent-skip`. Agents (Claude Code, Codex over the HTTP bridge) look at
// HTTP success vs failure, not at `action`, so with a silent skip "regenerate
// the scene" would no-op when overwrite was false and the target existed.
// Behaviour:
//   - `collision: "auto-suffix"` (default) — writes to `findUnusedVaultPath(...)`
//     and returns `{ action: "renamed", path, requested }` so callers can
//     surface "we wrote to pUC19-2.md because pUC19.md exists".
//   - `collision: "overwrite"` — replace the existing file in place. Callers
//     wanting idempotent semantics should pass this explicitly.
//   - `collision: "skip"` — historical behaviour; returns `action: "skipped"`
//     when the target exists. Reserved for callers that genuinely want a
//     no-op on collision (e.g. bulk imports that report skipped rows).
// The legacy `overwrite: true|false` option is still honoured for back-compat
// and shadowed by `collision` when both are present. Bridge response payloads
// inherit the action verb from the operation result, so `action: "renamed"`
// reaches the agent transparently.
// ---------------------------------------------------------------------------
type VaultCollisionStrategy = "skip" | "overwrite" | "auto-suffix" | "error";

type VaultWriteResult =
  | { action: "created"; path: string }
  | { action: "overwritten"; path: string }
  | { action: "renamed"; path: string; requested: string }
  | { action: "skipped"; path: string };

interface VaultWriteOptions {
  /** Legacy gate — when true and no `collision` is supplied, overwrites. */
  overwrite?: boolean;
  /** Preferred knob. Defaults to "auto-suffix" for new registered ops. */
  collision?: VaultCollisionStrategy;
  /** Strong revision for a single overwrite target. */
  expectedRevision?: VaultRevision;
  /** Strong revisions keyed by normalized output path for batch writes. */
  expectedRevisions?: Readonly<Record<string, VaultRevision>>;
  /** Bridge/MCP calls must provide CAS before overwriting an existing file. */
  requireRevision?: boolean;
  /** Internal export rollback ledger for folders created by this write. */
  createdFolders?: string[];
  /** Additional source paths held while the write is planned and committed. */
  additionalLockPaths?: readonly string[];
  /** The operation whose own unchanged output a bridge/MCP overwrite may replace; without it, none. */
  owner?: string;
  /** Final source checks performed while all requested path locks are held. */
  beforeWrite?: (
    planned: readonly PlannedVaultWrite[],
    vault: NonNullable<VaultLike["vault"]>,
  ) => Promise<void>;
  /** Synchronous guard for a native confirmation inside the overwrite transaction. */
  beforeOverwrite?: () => void;
  /** Post-write attestation/rollback hook used by source-backed records. */
  afterWrite?: (
    item: PlannedVaultWrite,
    result: VaultWriteResult,
    vault: NonNullable<VaultLike["vault"]>,
    file: TFile,
    previousText?: string,
  ) => Promise<void>;
}

interface VaultLike {
  vault?: {
    getAbstractFileByPath?: (path: string) => TFile | TFolder | null;
    getMarkdownFiles?: () => Array<{ path: string }>;
    getFiles?: () => Array<{ path: string; name?: string; basename?: string }>;
    read?: (file: unknown) => Promise<string>;
    readBinary?: (
      file: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<ArrayBuffer | Uint8Array>;
    cachedRead?: (file: unknown) => Promise<string>;
    process?: (file: unknown, processor: (source: string) => string | Promise<string>) => Promise<unknown>;
    create?: (path: string, content: string) => Promise<TFile>;
    createBinary?: (path: string, bytes: ArrayBuffer | Uint8Array) => Promise<TFile>;
    modify?: (file: unknown, content: string) => Promise<unknown>;
    modifyBinary?: (file: unknown, bytes: ArrayBuffer | Uint8Array) => Promise<unknown>;
    /** Optional adapter extension providing an atomic binary CAS write. */
    modifyBinaryIfRevision?: (
      file: unknown,
      bytes: ArrayBuffer | Uint8Array,
      expectedRevision: VaultRevision,
    ) => Promise<boolean | void>;
    delete?: (file: unknown, force?: boolean) => Promise<unknown>;
    trash?: (file: unknown, system?: boolean) => Promise<unknown>;
    createFolder?: (path: string) => Promise<unknown>;
  };
}

/**
 * Resolve and scan a vault artifact from one authoritative binary snapshot.
 * Public operation callers can submit a display hint, but the source file's
 * bytes and derived revision are the only values allowed into the persisted
 * artifact record.
 */
async function readAndScanArtifactSource(
  app: unknown,
  sourcePath: string,
  hints: { name?: string; filename?: string; mimeType?: string } = {},
): Promise<ReturnType<typeof scanAuthoritativeArtifactBytes>> {
  const normalizedPath = normalizeVaultPath(sourcePath);
  if (isManagedExportPath(normalizedPath)) {
    throw new Error(`Cannot export an artifact from a managed export path: ${normalizedPath}`);
  }
  const vault = (app as VaultLike | undefined)?.vault;
  if (!vault || typeof vault.getAbstractFileByPath !== "function") {
    throw new Error("Cannot register artifact: vault resolution APIs are unavailable.");
  }
  const file = vault.getAbstractFileByPath(normalizedPath);
  if (!file || isVaultFolderLike(file)) {
    throw new OperationRefusalError(422, "INVALID_INPUT", `Cannot register artifact: source file was not found in the vault: ${normalizedPath}.`);
  }
  const fileStatSize = file && typeof file === "object"
    ? (file as { stat?: { size?: unknown } }).stat?.size
    : undefined;
  // Do not ask the renderer to allocate an unbounded binary snapshot for an
  // artifact registration request. The authoritative scanner applies the
  // same bounded complete-content policy after the read; this outer cap
  // rejects an oversized source before allocation.
  if (typeof fileStatSize === "number" && Number.isFinite(fileStatSize) && fileStatSize > MAX_AUTHORITATIVE_ARTIFACT_BYTES) {
    throw new Error(
      `Cannot register artifact: source exceeds the ${MAX_AUTHORITATIVE_ARTIFACT_BYTES}-byte authoritative scan budget; use a bounded streaming scan path.`,
    );
  }
  if (typeof vault.readBinary !== "function") {
    throw new Error("Cannot register artifact: authoritative binary reads are unavailable.");
  }
  const bytes = await readVaultBinaryWithTimeout(
    (target, options) => vault.readBinary!(target, options),
    file,
    normalizedPath,
  );
  if (!(bytes instanceof ArrayBuffer) && !(bytes instanceof Uint8Array)) {
    throw new Error(`Cannot register artifact: vault returned invalid bytes for ${normalizedPath}.`);
  }
  const fileRecord = file as { name?: unknown; extension?: unknown };
  return scanAuthoritativeArtifactBytes({
    path: normalizedPath,
    bytes,
    // The scanner derives and verifies this revision from the same bytes.
    revision: undefined,
    name: hints.name || (typeof fileRecord.name === "string" ? fileRecord.name : undefined),
    extension: typeof fileRecord.extension === "string" ? fileRecord.extension : undefined,
    mimeType: hints.mimeType,
  });
}

/**
 * Refuse to materialize a registration when the source changed after its
 * initial scan.  The evidence object is generated from the complete source
 * bytes, so comparing its exact JSON representation also covers any future
 * scan fields in addition to the explicit checksum/revision/size fields.
 */
function assertArtifactSourceSnapshotUnchanged(
  before: ReturnType<typeof scanAuthoritativeArtifactBytes>,
  after: ReturnType<typeof scanAuthoritativeArtifactBytes>,
  sourcePath: string,
): void {
  const beforeEvidence = before.evidence as unknown as Record<string, unknown>;
  const afterEvidence = after.evidence as unknown as Record<string, unknown>;
  const beforeRevision = beforeEvidence.revision;
  const afterRevision = afterEvidence.revision;
  const beforeSize = before.artifact.sizeBytes;
  const afterSize = after.artifact.sizeBytes;
  const evidenceEqual = JSON.stringify(beforeEvidence) === JSON.stringify(afterEvidence);
  if (
    before.artifact.checksum !== after.artifact.checksum
    || beforeRevision !== afterRevision
    || beforeSize !== afterSize
    || !evidenceEqual
  ) {
    throw new Error(
      `Cannot register artifact: source changed before durable note write for ${sourcePath}. Re-read and retry.`,
    );
  }
}

const AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS = 10_000;

/** Prevent a stalled vault adapter read from pinning the bridge request. */
export async function readVaultBinaryWithTimeout(
  readBinary: NonNullable<NonNullable<VaultLike["vault"]>["readBinary"]>,
  file: unknown,
  path: string,
  timeoutMs = AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS,
): Promise<ArrayBuffer | Uint8Array> {
  const timers = typeof window !== "undefined" && typeof window.setTimeout === "function" ? window : { setTimeout, clearTimeout };
  let timeoutId: number | ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    return await Promise.race([
      readBinary(file, { signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timeoutId = timers.setTimeout(() => {
          reject(new Error(`Cannot register artifact: authoritative read timed out for ${path}.`));
          // Settle the public timeout branch before notifying the adapter.
          // Some adapters reject synchronously from their abort listener; the
          // caller should still receive the stable timeout contract rather
          // than an implementation-specific adapter error.
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) timers.clearTimeout(timeoutId);
  }
}

function normalizeArtifactChecksum(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : undefined;
}

/** Report destination collisions in the preview, and bind them into its receipt. */
function addExportPackageCollisionWarnings(
  app: unknown,
  packagePlan: ReturnType<typeof buildNotebookExportPackagePlan>,
  overwrite: boolean,
): void {
  const vault = (app as VaultLike).vault;
  for (const entry of packagePlan.entries) {
    if (!vault?.getAbstractFileByPath?.(entry.packagePath)) continue;
    packagePlan.warnings.push({
      code: "existing-package-file",
      target: entry.packagePath,
      message: overwrite
        ? `Existing file "${entry.packagePath}" will be replaced only if this route wrote it and nobody changed it; otherwise the write is refused with OVERWRITE_REFUSED.`
        : `Existing file "${entry.packagePath}" blocks this package; choose another package folder.`,
    });
  }
}

function exportPackageReceiptBinding(
  input: Record<string, unknown>,
  notes: readonly NotebookExportNoteFact[],
  files: readonly NotebookExportFileFact[],
  plan: NotebookExportPlan,
  packagePlan: ReturnType<typeof buildNotebookExportPackagePlan>,
  privacyRevisions: Record<string, string>,
): Record<string, unknown> {
  const sourceRevisions: Record<string, string> = {};
  for (const entry of packagePlan.entries) {
    if (entry.sourcePath && entry.revision) sourceRevisions[entry.sourcePath] = entry.revision;
  }
  const privatePaths = new Set<string>();
  const markPrivatePath = (raw: unknown): void => {
    if (typeof raw !== "string" || !raw.trim()) return;
    try {
      privatePaths.add(normalizeVaultPath(raw));
    } catch {
      // The export planner reports unsafe paths. Do not let one become a
      // different receipt identity through best-effort normalization.
    }
  };
  for (const note of notes) {
    if (note.private === true || isResearchObjectPrivate(note.object)) markPrivatePath(note.path);
    for (const artifact of [...(note.object.artifacts ?? []), ...(note.operationReport?.artifacts ?? [])]) {
      if (!isResearchArtifactPrivate(artifact)) continue;
      const pathFields = artifact as unknown as { path?: unknown; href?: unknown; filename?: unknown };
      markPrivatePath(pathFields.path ?? pathFields.href ?? pathFields.filename);
    }
  }
  for (const file of files) {
    if (file.private || (file.artifact && isResearchArtifactPrivate(file.artifact))) markPrivatePath(file.path);
  }
  const includedSourcePaths = new Set(packagePlan.entries.map((entry) => entry.sourcePath).filter(Boolean));
  const notesForReceipt = notes.map(({ content: _content, bytes: _bytes, checksum: _checksum, revision: _revision, frontmatterRevision: _frontmatterRevision, ...note }) => note);
  const filesForReceipt = files.map(({ content: _content, bytes: _bytes, checksum: _checksum, revision: _revision, sizeBytes: _sizeBytes, ...file }) => file);
  return {
    root: input.root,
    notes: notesForReceipt,
    files: filesForReceipt,
    options: {
      baseId: input.baseId,
      datePublished: input.datePublished,
      metadataPath: input.metadataPath,
      includePrivate: input.includePrivate === true,
      packageFolder: packagePlan.packageFolder,
      overwrite: input.overwrite === true,
      pandocFriendly: input.pandocFriendly === true,
      cslLibrary: input.cslLibrary,
      pandocDefaults: input.pandocDefaults,
      noteContents: input.noteContents,
    },
    entries: packagePlan.entries.map((entry) => ({
      kind: entry.kind,
      sourcePath: entry.sourcePath,
      packagePath: entry.packagePath,
    })),
    // The package's warnings already hold the plan's, as Share shows them.
    warnings: packagePlan.warnings,
    sourceRevisions,
    privacyRevisions,
    privatePaths: [...privatePaths].filter((path) => includedSourcePaths.has(path)).sort(),
  };
}

/** Capture the same private text and public-sequence floor used by Share,
 * including notes outside the caller's selected research-object graph. */
async function collectExportVaultPrivacy(
  app: unknown,
  plan: NotebookExportPlan,
  notes: NotebookExportNoteFact[],
  files: NotebookExportFileFact[],
  allowDetached: boolean,
  previousRevisions?: Record<string, string>,
) {
  const vault = (app as VaultLike).vault;
  const noteByPath = new Map(notes.map(note => [note.path, note]));
  const sources = new Map(notes.map(note => [note.path, { path: note.path }]));
  for (const file of vault?.getMarkdownFiles?.() ?? vault?.getFiles?.() ?? []) {
    if (/\.md$/i.test(file.path)) sources.set(file.path, file);
  }
  const references = new Map(collectNotebookExportPrivateReferences(notes, files).map(ref => [ref.path, ref]));
  const traceReferences: import("./notebook-export-privacy").NotebookExportPrivateReference[] = [];
  const artifacts: import("./notebook-export-plan").NotebookExportPrivateArtifactReference[] = [];
  const publicNotes: Array<{ path: string; content: string }> = [];
  const revisions: Record<string, string> = {};
  const included = new Set(plan.manifestEntries.map(entry => entry.sourcePath));
  const resolveLinkpath = notebookExportLinkpathResolver((app as Record<string, unknown> | null)?.metadataCache);
  const vaultFiles = vault?.getFiles?.() ?? files;
  const lineage: Array<{ path: string; content: string; object: { id?: string; title?: string } }> = [];
  for (const path of [...sources.keys()].sort()) {
    if (isManagedExportPath(path)) {
      const file = vault?.getAbstractFileByPath?.(path);
      if (file) {
        const bytes = await readVaultBinaryForExport(app, file, path);
        const content = new TextDecoder().decode(new Uint8Array(bytes));
        if (isResearchFrontmatterPrivate(parseSourceFrontmatter(content).frontmatter ?? {})) {
          traceReferences.push({ path, privateText: content });
          revisions[path] = `sha256:${sha256HexFromBytes(bytes)}`;
        }
      }
      continue;
    }
    // Ledger appends are bookkeeping, not source evidence or a preview revision.
    // Retain the destination so explicit links still refuse publication.
    if (isAgentLedgerPath(path, "ledger")) {
      references.set(path, { path, privateText: "" });
      continue;
    }
    const note = noteByPath.get(path);
    const file = vault?.getAbstractFileByPath?.(path);
    const bytes = file && !isVaultFolderLike(file)
      ? await readVaultBinaryForExport(app, file, path)
      : allowDetached ? note?.bytes ?? (note?.content == null ? undefined : new TextEncoder().encode(note.content)) : undefined;
    if (bytes == null) continue;
    const content = new TextDecoder().decode(new Uint8Array(bytes));
    revisions[path] = `sha256:${sha256HexFromBytes(bytes)}`;
    const captured = parseSourceFrontmatter(content);
    const fm = readCloningNoteMetadata(content, captured.frontmatter ?? extractLightweightExportFrontmatter(content) ?? {});
    const isPrivate = isResearchFrontmatterPrivate(fm) || isResearchFrontmatterPrivate(extractLightweightExportFrontmatter(content))
      || note?.private === true || (note && isResearchObjectPrivate(note.object));
    const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : undefined;
    // A note outside the package has no object; its title still names it, as in Share.
    lineage.push({ path, content, object: { id: readMolBioId(fm) ?? note?.object.id, title: note?.object.title ?? title } });
    if (isPrivate) {
      if (note) { note.content = content; note.private = true; }
      references.set(path, {
        path, privateText: content,
        id: readMolBioId(fm) ?? note?.object.id,
        title: title ?? note?.object.title,
        aliases: Array.isArray(fm.aliases) ? fm.aliases.filter((alias): alias is string => typeof alias === "string" && Boolean(alias.trim()))
          : typeof fm.aliases === "string" ? fm.aliases.split(/[,;\n]+/).map(alias => alias.trim()).filter(Boolean) : note?.aliases,
      });
      artifacts.push(...privateArtifactReferences(fm, path), ...privateEmbeddedArtifactReferences(path, content, resolveLinkpath, vaultFiles));
    } else if (!included.has(path)) publicNotes.push({ path, content });
  }
  const capturedReferences = collectNotebookExportPrivateReferences([], [], [...references.values()], undefined, artifacts);
  const traces = await new PrivateTraceDigests([...capturedReferences, ...traceReferences], artifacts, vaultFiles, resolveLinkpath)
    .build(file => readVaultBinaryForExport(app, file, file.path), previousRevisions);
  Object.assign(revisions, traces.revisions);
  traces.revisions = revisions;
  const whitelist = await buildNotebookExportPublicSequenceWhitelistAsync(
    BUILT_IN_PUBLIC_SEQUENCE_CORPUS, publicNotes,
    capturedReferences.flatMap(ref => ref.privateText ? [ref.privateText] : []),
  );
  // As in Share: an ID that a public note carries is not private.
  const publicIds = new Set([...plan.manifestEntries.flatMap(entry => entry.id && entry.sourcePath && !references.has(entry.sourcePath) ? [entry.id] : []),
    ...notes.flatMap(note => note.object.id && !references.has(note.path) ? [note.object.id] : [])]);
  for (const ref of capturedReferences) {
    ref.publicSequenceWhitelist = whitelist;
    ref.publicIdentityWhitelist = BUILT_IN_PUBLIC_REFERENCE_NAMES;
    releaseSharedNotebookExportId(ref, publicIds);
  }
  // As in Share: lineage through notes outside the package.
  withholdOmittedPrivateSequences(capturedReferences, [], (path) => [path], resolveLinkpath, lineage)
    .forEach(({ withheldFrom, sharedTitleFrom, sharedTitleThrough, withheldNames }, index) => Object.assign(capturedReferences[index], { withheldFrom, sharedTitleFrom, sharedTitleThrough, withheldNames }));
  // A lineage title a private and a shared note both carry. This
  // route drops that link itself, as Share's "Export without this link" does.
  const omissions: NotebookExportReferenceOmission[] = lineage.filter(({ path }) => included.has(path)).flatMap(({ path, content }) => capturedReferences
    .flatMap(reference => notebookExportSharedTitleLineageTargets(content, path, reference, resolveLinkpath).map(target => ({ sourcePath: path, target }))));
  return { references: capturedReferences, artifacts, revisions, omissions, traces };
}

async function materializeNotebookExportPackage(
  input: {
    root: ResearchObject | string;
    notes: NotebookExportNoteFact[];
    files?: NotebookExportFileFact[];
    baseId?: string;
    datePublished?: string;
    metadataPath?: string;
    includePrivate?: boolean;
    packageFolder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedRevisions?: Record<string, string>;
    previewReceipt?: unknown;
    pandocFriendly?: boolean;
    cslLibrary?: Record<string, unknown>;
    pandocDefaults?: Record<string, unknown>;
    noteContents?: Record<string, string>;
  },
  app: unknown,
  context?: OperationExecutionContext,
) {
  if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
  if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) {
    throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
  }
  if (input.files && !Array.isArray(input.files)) throw new Error("files must be an array");
  if ((input.files?.length ?? 0) > MAX_RESEARCH_OPERATION_ARTIFACTS) {
    throw new Error(`files has too many entries (${input.files?.length}; max ${MAX_RESEARCH_OPERATION_ARTIFACTS}).`);
  }
  const resolveLinkpath = notebookExportLinkpathResolver((app as Record<string, unknown> | null)?.metadataCache);
  // The caller's note facts are only a discovery snapshot. Keep a private
  // working copy so an authoritative source read can tighten privacy without
  // mutating an object that a UI preview or a retry may still hold.
  const materializationNotes = input.notes.map((note) => ({
    ...note,
    // Privacy hydration tightens nested artifact edges from the exact source
    // frontmatter. Clone those records before doing so: preview/retry callers
    // may retain the discovery snapshot and must not observe a partial,
    // materializer-owned mutation.
    object: {
      ...note.object,
      artifacts: note.object.artifacts?.map((artifact) => ({ ...artifact })),
    },
    operationReport: note.operationReport
      ? {
          ...note.operationReport,
          artifacts: note.operationReport.artifacts?.map((artifact) => ({ ...artifact })),
        }
      : note.operationReport,
  }));
  const write = operationWriteRequested(input, context);
  const receipts = writePreviewReceiptRegistryForApp(app);
  if (write && requiresBridgePreviewReceipt(context) && input.previewReceipt === undefined) {
    receipts.check(undefined, "export-package-materialize", {}, "Export package");
  }
  const receiptBackedBridgeWrite = write && requiresBridgePreviewReceipt(context);
  const materializationFiles = (input.files ?? []).map((file) => ({
    ...file,
    ...(receiptBackedBridgeWrite
      ? { content: undefined, bytes: undefined, checksum: undefined, revision: undefined }
      : {}),
  }));
  if (receiptBackedBridgeWrite) {
    for (const note of materializationNotes) {
      note.content = undefined;
      note.bytes = undefined;
      note.checksum = undefined;
      note.revision = undefined;
    }
  }
  // When writing, source bytes are the authority. Do not let a stale captured
  // `content`/`bytes` snapshot filter a note out before the vault read that
  // decides its current privacy. The original snapshot remains on
  // `materializationNotes` for detached in-process sources and CAS checks.
  const discoveryNotes = write
    ? materializationNotes.map((note) => ({ ...note, content: undefined, bytes: undefined }))
    : materializationNotes;
  let plan = buildNotebookExportPlan({
    root: input.root,
    notes: discoveryNotes,
    files: materializationFiles,
    baseId: input.baseId,
    datePublished: input.datePublished,
    metadataPath: input.metadataPath,
    includePrivate: input.includePrivate,
    resolveLinkpath,
  });
  const resolvedPackageFolder = resolvePackageFolder(app, plan.root.title, input.packageFolder, input.overwrite);
  // The folder is part of RO-Crate identity. Rebuild the plan after resolving
  // a collision so the root entity and every manifest path agree with the
  // folder that will actually be written.
  plan = buildNotebookExportPlan({
    root: input.root,
    notes: discoveryNotes,
    files: materializationFiles,
    baseId: input.baseId,
    datePublished: input.datePublished,
    metadataPath: input.metadataPath,
    includePrivate: input.includePrivate,
    resolveLinkpath,
    rootFolderName: basenameVaultPath(resolvedPackageFolder),
  });
  // Materialization is a snapshot operation.  Before constructing package
  // paths, manifests, Pandoc rewrites, or emitted checksums, replace every
  // caller-provided source hint with bytes read from the current vault file.
  // This keeps the manifest, RO-Crate metadata, and noteContents map on one
  // authoritative revision rather than allowing a stale planner snapshot to
  // leak into the package.
  const resolvedNoteContents: Record<string, string> = { ...(input.noteContents ?? {}) };
  // Privacy is a property of the bytes that will be copied, not of the
  // caller's discovery hints. Re-read reachable note sources first and
  // rebuild the graph so a note whose frontmatter changed to private cannot
  // remain in an includePrivate:false plan. A write:false preview may use a
  // complete detached snapshot when no current vault file exists; a durable
  // write never does.
  await hydrateExportPlanNotePrivacy(app, plan, materializationNotes, !write);
  let privacy = await collectExportVaultPrivacy(app, plan, materializationNotes, materializationFiles, !write);
  plan = buildNotebookExportPlan({
    root: input.root,
    notes: materializationNotes,
    files: materializationFiles,
    knownPrivateReferences: privacy.references,
    knownPrivateArtifacts: privacy.artifacts,
    privateTraceDigests: privacy.traces.digests,
    omitPrivateReferences: input.includePrivate === true ? undefined : privacy.omissions,
    baseId: input.baseId,
    datePublished: input.datePublished,
    metadataPath: input.metadataPath,
    includePrivate: input.includePrivate,
    resolveLinkpath,
    rootFolderName: basenameVaultPath(resolvedPackageFolder),
  });
  await hydrateExportPlanSources(app, plan, resolvedNoteContents, input.includePrivate === true, !write, materializationNotes, materializationFiles, privacy.references, privacy.omissions, privacy.traces);
  let packagePlan = buildNotebookExportPackagePlan(plan, {
    packageFolder: resolvedPackageFolder,
    pandocFriendly: input.pandocFriendly,
    cslLibrary: input.cslLibrary as Record<string, CslJsonEntry> | undefined,
    pandocDefaults: input.pandocDefaults,
    noteContents: resolvedNoteContents,
    includePrivate: input.includePrivate === true,
    knownPrivateReferences: privacy.references,
    resolveLinkpath,
  });
  addExportPackageCollisionWarnings(app, packagePlan, input.overwrite === true);
  const exportReceiptBinding = exportPackageReceiptBinding(
    input,
    materializationNotes,
    materializationFiles,
    plan,
    packagePlan,
    privacy.revisions,
  );
  // Only a preview issues a receipt; a write spends one.
  const previewReceipt = write
    ? undefined
    : receipts.issue("export-package-materialize", exportReceiptBinding);
  if (receiptBackedBridgeWrite) {
    receipts.check(input.previewReceipt, "export-package-materialize", exportReceiptBinding, "Export package");
  }
  // Resolve the package folder as one unit. Re-materialization gets a fresh
  // folder by default; callers needing idempotent semantics pass overwrite.
  // The package folder has already been resolved as one unit.  Per-file
  // auto-suffixing would make the manifest and RO-Crate paths lie if another
  // writer races us after resolution, so a race fails the whole package and
  // can be retried with a new folder instead.
  const collision: VaultCollisionStrategy = input.overwrite === true ? "overwrite" : "error";
  const materialized: VaultWriteResult[] = [];
  const createdFolders: string[] = [];
  const beforeImages = new Map<string, ArrayBuffer | Uint8Array>();
  if (write) {
    // The initial package plan supplies stable output paths for lock
    // acquisition. The final plan and payloads are rebuilt inside those
    // source/output leases immediately before the first write.
    let entriesToWrite = packagePlan.entries;
    // Keep the output paths fixed before acquiring the leases; writeVaultBatch
    // reserves those paths and source paths together, then the callback below
    // refreshes the final payloads while every lease is held.
    const requests = packageWriteRequests(entriesToWrite, input.pandocFriendly === true);
    const expectedRevisions = operationOutputRevisionMap(input);
    const sourceLockPaths = [...Object.keys(privacy.revisions), ...entriesToWrite
      .map((entry) => entry.sourcePath)
      .filter((path): path is string => typeof path === "string" && path.trim().length > 0)];
    try {
      const batch = await writeVaultBatch(app, requests, collision, {
        expectedRevisions,
        requireRevision: operationRequiresOutputRevision(context),
        owner: OP_EXPORT_PACKAGE_MATERIALIZE,
        createdFolders,
        // Keep source hydration and the first output write in one shared
        // in-process lease. A preflight read followed by an unlocked write
        // could otherwise publish a manifest for one source revision while
        // the package payload came from another.
        additionalLockPaths: sourceLockPaths,
        beforeWrite: async (planned) => {
          if (receiptBackedBridgeWrite) {
            await hydrateExportPlanNotePrivacy(app, plan, materializationNotes, false);
            privacy = await collectExportVaultPrivacy(app, plan, materializationNotes, materializationFiles, false);
            plan = buildNotebookExportPlan({
              root: input.root,
              notes: materializationNotes,
              files: materializationFiles,
              knownPrivateReferences: privacy.references,
              knownPrivateArtifacts: privacy.artifacts,
              privateTraceDigests: privacy.traces.digests,
              omitPrivateReferences: input.includePrivate === true ? undefined : privacy.omissions,
              baseId: input.baseId,
              datePublished: input.datePublished,
              metadataPath: input.metadataPath,
              includePrivate: input.includePrivate,
              resolveLinkpath,
              rootFolderName: basenameVaultPath(resolvedPackageFolder),
            });
            await hydrateExportPlanSources(app, plan, resolvedNoteContents, input.includePrivate === true, false, materializationNotes, materializationFiles, privacy.references, privacy.omissions, privacy.traces);
          } else {
            const refreshedPrivacy = await collectExportVaultPrivacy(app, plan, materializationNotes, materializationFiles, false, privacy.revisions);
            const previousRevisions = JSON.stringify(privacy.revisions);
            privacy = refreshedPrivacy;
            // Preserve the UI's pre-existing source-snapshot CAS behavior;
            // bridge writes additionally rebuild against current privacy so
            // their portable receipt can be rechecked under these locks.
            await hydrateExportPlanSources(app, plan, resolvedNoteContents, input.includePrivate === true, false, materializationNotes, materializationFiles, privacy.references, privacy.omissions, privacy.traces);
            if (JSON.stringify(privacy.revisions) !== previousRevisions) {
              throw new Error("Export privacy sources changed. Refresh the package preview before writing.");
            }
          }
          const refreshedPackagePlan = buildNotebookExportPackagePlan(plan, {
            packageFolder: resolvedPackageFolder,
            pandocFriendly: input.pandocFriendly,
            cslLibrary: input.cslLibrary as Record<string, CslJsonEntry> | undefined,
            pandocDefaults: input.pandocDefaults,
            noteContents: resolvedNoteContents,
            includePrivate: input.includePrivate === true,
            knownPrivateReferences: privacy.references,
            resolveLinkpath,
          });
          addExportPackageCollisionWarnings(app, refreshedPackagePlan, input.overwrite === true);
          if (receiptBackedBridgeWrite) {
            // Consumed under every source and output lease: one receipt
            // writes one package. A later write failure still spends it.
            receipts.consume(
              input.previewReceipt,
              "export-package-materialize",
              exportPackageReceiptBinding(
                input,
                materializationNotes,
                materializationFiles,
                plan,
                refreshedPackagePlan,
                privacy.revisions,
              ),
              "Export package",
            );
          }
          const refreshedRequests = packageWriteRequests(refreshedPackagePlan.entries, input.pandocFriendly === true);
          if (refreshedRequests.length !== planned.length) {
            throw new Error("Export package entry count changed during the locked source refresh.");
          }
          for (let index = 0; index < planned.length; index++) {
            const refreshedEntry = refreshedPackagePlan.entries[index];
            const refreshedRequest = refreshedRequests[index];
            if (!refreshedEntry || !refreshedRequest || normalizeVaultPath(refreshedEntry.packagePath) !== planned[index].path) {
              throw new Error("Export package paths changed during the locked source refresh.");
            }
            requests[index].content = refreshedRequest.content;
            requests[index].bytes = refreshedRequest.bytes;
            planned[index].content = refreshedRequest.content;
            planned[index].bytes = refreshedRequest.bytes;
          }
          packagePlan = refreshedPackagePlan;
          entriesToWrite = refreshedPackagePlan.entries;
          if (input.overwrite === true && beforeImages.size === 0) {
            // The writer has already validated overwrite revisions and still
            // holds every output lease here. Capture rollback bytes only now;
            // a pre-lock image could belong to a different writer's edit.
            const captured = await capturePackageBeforeImages(app, entriesToWrite);
            for (const [path, bytes] of captured) beforeImages.set(path, bytes);
          }
        },
      });
      materialized.push(...batch);
      const materializedBytes = new Map<string, ArrayBuffer | Uint8Array>();
      for (const entry of entriesToWrite) {
        const file = (app as VaultLike).vault?.getAbstractFileByPath?.(entry.packagePath);
        if (!file || isVaultFolderLike(file)) {
          throw new Error(`Materialized export entry is unavailable for verification: ${entry.packagePath}`);
        }
        const bytes = await readVaultBinaryForExport(app, file, entry.packagePath);
        materializedBytes.set(entry.packagePath, bytes);
      }
      assertNotebookExportPackageSelfVerified(packagePlan, materializedBytes);
    } catch (err) {
      if (err instanceof VaultBatchWriteError) materialized.push(...err.completed);
      if (err instanceof OperationRevisionConflictError && err.completedOutputs.length > 0) {
        for (const completed of err.completedOutputs) {
          if (materialized.some((result) => result.path === completed.path)) continue;
          materialized.push({
            action: beforeImages.has(completed.path) ? "overwritten" : "created",
            path: completed.path,
          });
        }
      }
      const rollbackFailures = await rollbackPackageWrites(
        app,
        materialized,
        beforeImages,
        expectedVaultWritePayloads(requests, materialized),
      );
      const folderRollbackFailures = await deleteCreatedFoldersIfEmpty(app, createdFolders);
      if (rollbackFailures.length === 0 && folderRollbackFailures.length === 0) {
        context?.confirmRollbackComplete?.();
      }
      if (isOperationRevisionError(err) || err instanceof OperationRefusalError) throw err;
      if (err instanceof VaultBatchWriteError && err.cause instanceof OperationRefusalError
        && rollbackFailures.length === 0 && folderRollbackFailures.length === 0) throw err.cause;
      // No entry was written because the pending ledger record was not saved; keep the bridge's 503 and reason.
      if (materialized.length === 0 && folderRollbackFailures.length === 0
        && (err as { code?: unknown } | null)?.code === "AGENT_LEDGER_UNAVAILABLE") throw err;
      const cause = err instanceof Error ? err.message : String(err);
      const writtenPaths = materialized.map((result) => result.path).join(", ") || "none";
      const failedPath = err instanceof VaultBatchWriteError
        ? err.failedPath
        : entriesToWrite[materialized.length]?.packagePath ?? "unknown";
      throw new Error(
        `export_package_materialize failed writing ${failedPath} after writing `
        + `${materialized.length}/${entriesToWrite.length} package entries. `
        + `Written paths: ${writtenPaths}. Cause: ${cause}`,
      );
    }
  }
  return {
    plan,
    packagePlan,
    materialized,
    ...(previewReceipt ? { previewReceipt } : {}),
    // Source copies are materialized as part of this operation; there is no
    // second-stage pending queue that could leave a manifest unverifiable.
    pendingCopyEntries: [],
  };
}

async function readAgentLedger(app: unknown): Promise<AgentWriteRecord[]> {
  return (app as VaultLike | undefined)?.vault ? readAgentWrites(app as import("obsidian").App) : [];
}

/**
 * An agent overwrite replaces only a note this same operation route wrote and nobody has changed
 * since. The bridge labels each record by its route, and only that route's own summary counts.
 */
function assertOwnRouteOutput(records: readonly AgentWriteRecord[], operation: string | undefined, path: string, revision: string | null): void {
  if (operation && revision && routeWroteUnchanged(records, operation, `POST /operations/${operation}`, path, revision)) return;
  throw new OperationRefusalError(409, "OVERWRITE_REFUSED",
    `"${path}" was not replaced: overwrite replaces only a note this route wrote and nobody has changed since. Choose another path, or leave out overwrite to save beside it.`);
}

function operationReportPayload(
  input: { report?: OperationReportInput; path?: string; write?: boolean; overwrite?: boolean } & Partial<OperationReportInput>,
): OperationReportInput {
  const raw = input.report ?? input;
  if (typeof raw.operationName !== "string" || raw.operationName.trim().length === 0) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "operationName is required");
  }
  if (raw.status !== "succeeded" && raw.status !== "warning" && raw.status !== "failed") {
    throw new OperationRefusalError(422, "INVALID_INPUT", 'status must be "succeeded", "warning", or "failed"');
  }
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
    throw new OperationRefusalError(422, "INVALID_INPUT", "summary is required");
  }
  return raw as OperationReportInput;
}

type MaterializationArtifactRef = Partial<Record<
  "path" | "href" | "filename" | "name" | "label" | "id",
  unknown
>>;

/**
 * Read nested artifact privacy from the same note bytes used for the export.
 *
 * The operation input is a discovery snapshot and may deliberately contain a
 * public-looking copy of an artifact edge. A nested `private`/`sensitivity`
 * field in the source note is policy, however, so it can only tighten the
 * working copy. This helper intentionally records only restricted entries;
 * an authoritative public label must never erase a stricter caller or file
 * fact that was already discovered.
 */
function sourceRestrictedArtifactKeys(
  frontmatter: Record<string, unknown> | null,
): Set<string> {
  const restricted = new Set<string>();
  if (!frontmatter) return restricted;
  for (const value of [frontmatter.artifacts, frontmatter["molbio-artifacts"]]) {
    // The canonical schema uses an array, but legacy operation reports have
    // also emitted one artifact object directly. Treat that singleton as one
    // edge instead of silently dropping its restrictive metadata.
    const entries = Array.isArray(value)
      ? value
      : value && typeof value === "object"
        ? [value]
        : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const raw = entry as Record<string, unknown>;
      // Reuse the complete shared privacy vocabulary (including legacy
      // aliases/tags) for nested artifact records, not just the two canonical
      // fields. Unknown non-public labels remain restricted by that helper.
      if (!isResearchFrontmatterPrivate(raw)) continue;
      const keys = materializationArtifactKeys(raw);
      for (const key of keys) restricted.add(key);
    }
  }
  return restricted;
}

function materializationArtifactPathKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    // The planner's portable path policy accepts legacy `./` spellings, so
    // discard only benign current-directory segments before applying the
    // stricter vault-path validator. Parent traversal and absolute paths
    // remain non-matches.
    const lexical = value.trim().replace(/\\/g, "/").split("/").filter((segment) => segment !== ".").join("/");
    return `path:${normalizeVaultPath(lexical).normalize("NFC").toLocaleLowerCase("en-US")}`;
  } catch {
    // An invalid source path is rejected by the planner. Do not let its raw
    // spelling become an alias that could match an unrelated vault file.
    return "";
  }
}

function materializationArtifactAliasKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = value.trim().replace(/\\/g, "/").normalize("NFC").toLocaleLowerCase("en-US");
  return clean ? `alias:${clean}` : "";
}

function materializationArtifactKeys(artifact: MaterializationArtifactRef): Set<string> {
  const keys = new Set<string>();
  for (const path of [artifact.path, artifact.href]) {
    const key = materializationArtifactPathKey(path);
    if (key) keys.add(key);
  }
  const addAlias = (alias: unknown, treatAsPath = false): void => {
    const key = materializationArtifactAliasKey(alias);
    if (key) keys.add(key);
    if (treatAsPath || typeof alias === "string" && /[\\/]/.test(alias)) {
      const pathKey = materializationArtifactPathKey(alias);
      if (pathKey) keys.add(pathKey);
    }
  };
  addAlias(artifact.filename, true);
  addAlias(artifact.name);
  addAlias(artifact.label);
  addAlias(artifact.id);
  return keys;
}

function tightenMaterializationArtifactPrivacy(
  note: NotebookExportNoteFact,
  frontmatter: Record<string, unknown> | null,
): void {
  const restricted = sourceRestrictedArtifactKeys(frontmatter);
  if (restricted.size === 0) return;
  for (const artifacts of [note.object.artifacts, note.operationReport?.artifacts]) {
    for (const artifact of artifacts ?? []) {
      if (!isMaterializationArtifactRestricted(artifact, restricted)) continue;
      artifact.private = true;
      if (artifact.sensitivity === undefined || artifact.sensitivity === "public") artifact.sensitivity = "private";
    }
  }
}

function isMaterializationArtifactRestricted(
  artifact: MaterializationArtifactRef,
  restricted: ReadonlySet<string>,
): boolean {
  for (const key of materializationArtifactKeys(artifact)) {
    if (restricted.has(key)) return true;
  }
  return false;
}

/**
 * Tighten note privacy from the exact source bytes that are about to be
 * exported. The planner intentionally accepts lightweight caller facts, but
 * those facts are not an authority for a durable package write: a caller that
 * labels a restricted note public must not downgrade the vault's policy.
 *
 * Only reachable note entries are read here. Artifact bytes are deferred until
 * after the graph is rebuilt, so an authoritative-private note cannot even
 * contribute an artifact copy to the final package plan.
 */
async function hydrateExportPlanNotePrivacy(
  app: unknown,
  plan: NotebookExportPlan,
  notes: NotebookExportNoteFact[],
  allowDetached = false,
): Promise<void> {
  const noteByPath = new Map<string, NotebookExportNoteFact>();
  for (const note of notes) {
    try {
      const path = normalizeVaultPath(note.path);
      if (path) noteByPath.set(path, note);
    } catch {
      // The planner will reject an unsafe reachable source path below. Ignore
      // unrelated candidate facts here so a malformed, unreachable hint does
      // not change which reachable notes are authoritatively checked.
    }
  }

  for (const entry of plan.manifestEntries) {
    if (!isNoteManifestEntry(entry)) continue;
    const sourcePath = typeof entry.sourcePath === "string" && entry.sourcePath.trim()
      ? normalizeVaultPath(entry.sourcePath)
      : "";
    if (!sourcePath) throw new Error(`Package note source is missing a vault-relative path: ${entry.name}`);
    const note = noteByPath.get(sourcePath);
    const source = (app as VaultLike).vault?.getAbstractFileByPath?.(sourcePath);
    let currentBytes: ArrayBuffer | Uint8Array;
    if (source && !isVaultFolderLike(source)) {
      currentBytes = await readVaultBinaryForExport(app, source, sourcePath);
    } else if (allowDetached && note?.bytes != null) {
      currentBytes = note.bytes instanceof Uint8Array
        ? new Uint8Array(note.bytes)
        : new Uint8Array(note.bytes);
    } else if (allowDetached && typeof note?.content === "string") {
      currentBytes = new TextEncoder().encode(note.content);
    } else if (note?.bytes != null) {
      // A detached snapshot is not authoritative for a durable package write:
      // its path may have been deleted or replaced after capture. Require the
      // current vault file so privacy and the emitted bytes share one source
      // of truth. Dry-run planning remains able to consume captured bytes.
      throw new Error(`Cannot materialize detached note source without an authoritative vault file: ${sourcePath}`);
    } else {
      throw new Error(`Package note source file was not found in the vault: ${sourcePath}`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(currentBytes));
    } catch (error) {
      throw new Error(
        `Cannot determine note privacy: source is not valid UTF-8 (${sourcePath}; ${error instanceof Error ? error.message : String(error)}).`,
      );
    }
    const captured = parseSourceFrontmatter(text);
    if (captured.present && !captured.frontmatter) {
      // An unreadable frontmatter block cannot be proven public. Refuse the
      // export even when includePrivate is true rather than guessing its
      // privacy from stale caller metadata.
      throw new Error(`Cannot determine note privacy from malformed frontmatter: ${sourcePath}`);
    }
    const authoritativePrivate = captured.frontmatter
      ? isResearchFrontmatterPrivate(captured.frontmatter)
      : false;
    if (note) {
      tightenMaterializationArtifactPrivacy(note, captured.frontmatter);
      // Preserve any stricter caller/object privacy declaration while ensuring
      // a source-private note can never be downgraded to public by the caller.
      note.private = note.private === true || authoritativePrivate;
      // Replace any stale captured source text in the working copy so the
      // subsequent plan rebuild sees the same bytes whose privacy was just
      // evaluated. Caller checksums/revisions are intentionally left intact;
      // the normal source hydrator still validates those assertions.
      note.bytes = currentBytes instanceof Uint8Array ? new Uint8Array(currentBytes) : new Uint8Array(currentBytes);
      note.content = text;
    }
  }
}

async function hydrateExportPlanSources(
  app: unknown,
  plan: NotebookExportPlan,
  noteContents: Record<string, string>,
  includePrivate = true,
  allowDetached = false,
  privacyNotes: readonly NotebookExportNoteFact[] = [],
  privacyFiles: readonly NotebookExportFileFact[] = [],
  excludedPrivateReferences = collectNotebookExportPrivateReferences(privacyNotes, privacyFiles),
  omissions: readonly NotebookExportReferenceOmission[] = [],
  traces?: PrivateTraceDigests,
): Promise<void> {
  const resolveLinkpath = notebookExportLinkpathResolver((app as Record<string, unknown> | null)?.metadataCache);
  const references = buildArtifactReferenceIndex(privacyNotes);
  const embeddedPaths = new Set<string>(references.exactPaths);
  const vaultFiles = (app as VaultLike).vault?.getFiles?.() ?? privacyFiles;
  for (const file of vaultFiles) {
    if ([file.path.split("/").at(-1), file.path.split("/").at(-1)?.replace(/\.[^.]+$/, "")]
      .some(alias => alias && references.aliases.has(alias.toLowerCase()))) embeddedPaths.add(file.path);
  }
  // A link to a shipped copy under another name points at that copy, as in Share.
  const moves = { moved: new Map(plan.manifestEntries.flatMap(entry => entry.kind !== "metadata" && entry.kind !== "artifact" && entry.sourcePath
    && entry.manifestPath !== entry.sourcePath && /\.md$/i.test(entry.manifestPath) ? [[entry.sourcePath, entry.manifestPath] as const] : [])), names: notebookExportPrivateNames(excludedPrivateReferences), ids: new Map<string, string>(), leftOut: new Map<string, string>() };
  // An ID that carries a private name ships withheld, as the plan's RO-Crate names it.
  const entryBySource = new Map(plan.manifestEntries.flatMap(entry => entry.kind !== "metadata" && entry.kind !== "artifact" && entry.sourcePath ? [[entry.sourcePath, entry] as const] : []));
  if (!includePrivate) moves.ids = notebookExportIdMoves(privacyNotes.flatMap(note => entryBySource.has(note.path) ? [{ ...note, packageName: notebookExportEntryPackageName(entryBySource.get(note.path)!) }] : []), moves.names);
  // A link to a neutral-named note left out ships as that name, as in Share.
  if (!includePrivate) moves.leftOut = new Map(applyNeutralNotebookExportNames(privacyNotes, excludedPrivateReferences).flatMap(note => note.packageName && !entryBySource.has(note.path) ? [[note.path, note.packageName.neutral] as const] : []));
  // As the plan, a listed primer that holds a private note's other bases leaves.
  const sources = new Set(plan.manifestEntries.map(entry => entry.sourcePath));
  const shippedDna = shippedPublicDna(privacyNotes.filter(note => sources.has(note.path)), excludedPrivateReferences);
  for (const entry of plan.manifestEntries) {
    if (entry.kind === "metadata") continue;
    const sourcePath = typeof entry.sourcePath === "string" && entry.sourcePath.trim()
      ? normalizeVaultPath(entry.sourcePath)
      : "";
    if (!sourcePath) throw new Error(`Package source file is missing a vault-relative path: ${entry.name}`);
    if (isManagedExportPath(sourcePath)) {
      const noun = entry.kind === "artifact" ? "artifact" : "source";
      throw new Error(`Managed export ${noun} cannot be included in another export: ${sourcePath}`);
    }
    const source = (app as VaultLike).vault?.getAbstractFileByPath?.(sourcePath);
    let currentBytes: ArrayBuffer | Uint8Array;
    if (source && !isVaultFolderLike(source)) {
      currentBytes = await readVaultBinaryForExport(app, source, sourcePath);
    } else if (allowDetached && entry.bytes != null) {
      currentBytes = entry.bytes instanceof Uint8Array
        ? new Uint8Array(entry.bytes)
        : new Uint8Array(entry.bytes);
    } else if (allowDetached && typeof entry.content === "string") {
      currentBytes = new TextEncoder().encode(entry.content);
    } else if (entry.bytes != null) {
      // A detached entry is still caller-controlled data, even when its
      // checksum is self-consistent. In write mode only a current vault read
      // is authoritative for the source that is about to be copied.
      throw new Error(`Cannot materialize detached package source without an authoritative vault file: ${sourcePath}`);
    } else {
      throw new Error(`Package source file was not found in the vault: ${sourcePath}`);
    }
    const currentChecksum = sha256HexFromBytes(currentBytes);
    const expectedChecksum = normalizeArtifactChecksum(entry.checksum);
    if (entry.checksum !== undefined && !expectedChecksum) {
      throw new Error(`Package source checksum is not a strong SHA-256 for ${sourcePath}.`);
    }
    if (expectedChecksum && currentChecksum !== expectedChecksum) {
      throw new Error(`Package source changed before materialization: ${sourcePath}. Refresh the export snapshot and retry.`);
    }
    const expectedRevision = normalizeArtifactRevision(entry.revision);
    if (entry.revision !== undefined && !expectedRevision) {
      throw new Error(`Package source revision is not a strong SHA-256 for ${sourcePath}.`);
    }
    if (expectedRevision && expectedRevision !== `sha256:${currentChecksum}`) {
      throw new Error(`Package source revision changed before materialization: ${sourcePath}. Refresh the export snapshot and retry.`);
    }
    if (entry.kind === "artifact" && !includePrivate && await traces?.matchesCurrent(sourcePath, currentBytes)) {
      plan.manifestEntries = plan.manifestEntries.filter(candidate => candidate !== entry);
      plan.filesLeftOut = [...(plan.filesLeftOut ?? []), { path: sourcePath, reason: PRIVATE_TRACE_COPY_OMISSION, private: true }];
      plan.warnings.push({ code: "embedded-artifact-omitted", target: sourcePath, message: `Left out: ${PRIVATE_TRACE_COPY_OMISSION} (${sourcePath}).` });
      continue;
    }
    if (entry.kind === "artifact") {
      // Re-run the complete source-byte security scan at the materialization
      // boundary; planner samples and caller-provided hints are not evidence.
      const transfer = prepareNotebookExportArtifactTransfer({
        path: sourcePath,
        bytes: currentBytes,
        revision: `sha256:${currentChecksum}`,
        name: entry.name,
      });
      currentBytes = transfer.bytes;
      const registration = transfer.registration;
      if (!includePrivate && !isNotebookExportMarkdownArtifact(sourcePath, entry.mimeType)) {
        assertPublicNotebookExportArtifact({
          sourcePath,
          bytes: currentBytes,
          excludedPrivateReferences,
          resolveLinkpath,
        });
      }
      // `plan.artifacts` feed RO-Crate metadata, so they carry the projected
      // (withheld) name. Match on that name and keep it; only an artifact
      // whose name was not projected adopts the vault spelling.
      const emittedPath = entry.emittedSourcePath?.trim() ? normalizeVaultPath(entry.emittedSourcePath) : sourcePath;
      const artifact = plan.artifacts.find((candidate) => (
        (entry.id && candidate.id === entry.id)
        || normalizeVaultPath(candidate.path ?? candidate.filename ?? "") === emittedPath
      ));
      if (artifact) {
        if (emittedPath === sourcePath) {
          artifact.path = sourcePath;
          artifact.filename = registration.artifact.filename;
        }
        artifact.sizeBytes = registration.artifact.sizeBytes;
        artifact.checksum = registration.artifact.checksum;
        artifact.scanEvidence = registration.evidence as unknown as Record<string, unknown>;
      }
    }
    entry.sourcePath = sourcePath;
    entry.checksum = currentChecksum;
    // Keep the source hash separate from any public redaction performed below.
    // Package manifests use this field for `source_checksum`, while the
    // ordinary `checksum`/package checksum describes the emitted bytes.
    entry.sourceChecksum = currentChecksum;
    entry.revision = `sha256:${currentChecksum}`;
    if (isNoteManifestEntry(entry)) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(currentBytes));
      } catch (error) {
        throw new Error(
          `Cannot determine note privacy: source is not valid UTF-8 (${sourcePath}; ${error instanceof Error ? error.message : String(error)}).`,
        );
      }
      for (const target of embeddedArtifactLinkpaths(text)) {
        const resolved = resolveEmbeddedArtifactPath(target, sourcePath, resolveLinkpath, (app as VaultLike).vault?.getFiles?.() ?? privacyFiles);
        for (const path of resolved.paths.length ? resolved.paths : [target]) embeddedPaths.add(path);
      }
      const captured = parseSourceFrontmatter(text);
      for (const artifact of privateArtifactReferences(captured.frontmatter ?? {}, sourcePath)) {
        const target = artifact.path ?? artifact.filename ?? artifact.name;
        if (!target) continue;
        const resolved = resolveEmbeddedArtifactPath(target, sourcePath, resolveLinkpath, vaultFiles);
        for (const path of resolved.paths.length ? resolved.paths : [target]) embeddedPaths.add(path);
      }
      if (captured.present && !captured.frontmatter) {
        throw new Error(`Cannot determine note privacy from malformed frontmatter: ${sourcePath}`);
      }
      if (!includePrivate && captured.frontmatter && isResearchFrontmatterPrivate(captured.frontmatter)) {
        throw new Error(`Cannot export private note with includePrivate=false: ${sourcePath}`);
      }
      if (captured.frontmatter) {
        const restrictedKeys = sourceRestrictedArtifactKeys(captured.frontmatter);
        const restrictedArtifacts = plan.artifacts.filter((artifact) => (
          isMaterializationArtifactRestricted(artifact, restrictedKeys)
        ));
        if (!includePrivate && restrictedArtifacts.length > 0) {
          const restrictedPath = normalizeVaultPath(
            restrictedArtifacts[0]?.path ?? restrictedArtifacts[0]?.filename ?? restrictedArtifacts[0]?.name ?? sourcePath,
          );
          throw new Error(`Cannot export private artifact with includePrivate=false: ${restrictedPath}`);
        }
        // Include-private exports still carry the authoritative restriction
        // into RO-Crate metadata; a public caller hint must not relabel it.
        for (const artifact of restrictedArtifacts) {
          artifact.private = true;
          if (artifact.sensitivity === undefined || artifact.sensitivity === "public") artifact.sensitivity = "private";
        }
      }
      // The plan dropped these links; drop them from the bytes too.
      const omitted = includePrivate ? text : omissions.filter(omission => omission.sourcePath === sourcePath).reduce((source, { target }) => omitNotebookExportPrivateReferenceFromContent(source, sourcePath, target, resolveLinkpath,
        excludedPrivateReferences.find(reference => reference.path === (resolveLinkpath?.(target, sourcePath) ?? target))), text);
      const project = (kept: string) => projectPublicNotebookExportNote({
        sourcePath,
        bytes: kept === text ? currentBytes : new TextEncoder().encode(kept),
        excludedPrivateReferences,
        resolveLinkpath,
        shippedDna,
      });
      // The plan gave this copy a neutral name, as Share does. Check the note's
      // own bytes first, then give the copy that name.
      const packageName = includePrivate ? undefined : notebookExportEntryPackageName(entry);
      if (packageName) project(omitted);
      const emitted = !includePrivate
        ? project(neutralNotebookExportLinks(packageName ? neutralNotebookExportContent(omitted, packageName) : omitted, moves, linkpath => resolveLinkpath?.(linkpath, sourcePath)))
        : {
            content: text,
            bytes: currentBytes instanceof Uint8Array ? new Uint8Array(currentBytes) : new Uint8Array(currentBytes),
          };
      // `checksum`/`revision` remain the authoritative source validator. The
      // emitted payload may be a privacy-redacted public copy, whose package
      // checksum is derived later from these exact bytes.
      entry.bytes = emitted.bytes;
      entry.content = emitted.content;
      // README counts these bases, as the plan does.
      if ("maskedBases" in emitted && emitted.maskedBases) entry.maskedBases = emitted.maskedBases;
      else delete entry.maskedBases;
      // The plan already says it for these primers: once is enough.
      for (const warning of primersWithheldWarnings("primersWithheld" in emitted ? emitted : undefined, sourcePath)) {
        if (!plan.warnings.some(({ code, message, target }) => code === warning.code && message === warning.message && target === warning.target)) plan.warnings.push(warning);
      }
      // Populate every lookup spelling used by the Pandoc note resolver from
      // the same authoritative text. A caller's stale noteContents hint is
      // intentionally replaced rather than allowed to diverge from bytes.
      for (const key of [sourcePath, entry.manifestPath, entry.name]) {
        if (key) noteContents[key] = emitted.content ?? text;
      }
    } else {
      entry.bytes = currentBytes instanceof Uint8Array ? new Uint8Array(currentBytes) : new Uint8Array(currentBytes);
    }
  }
  recordNotebookExportArtifactOmissions(plan, embeddedPaths, privacyFiles, includePrivate, undefined,
    new Set(excludedPrivateReferences.map(reference => reference.path)));
  refreshPlanArtifactMetadata(plan);
}

/** Refresh File-node attestation fields after authoritative artifact reads. */
function refreshPlanArtifactMetadata(plan: NotebookExportPlan): void {
  if (!plan.artifacts.length) return;
  // Hydration supplies missing discovery checksums. Keeping their stale
  // warnings would make receipt bindings depend on caller byte hints.
  plan.warnings = plan.warnings.filter(warning => warning.code !== "missing-checksum"
    || !plan.artifacts.some(artifact => artifact.checksum && (artifact.path === warning.target || artifact.filename === warning.target)));
  try {
    const metadata = JSON.parse(plan.roCrateMetadataJson) as { "@graph"?: unknown };
    if (!Array.isArray(metadata["@graph"])) return;
    const graph = metadata["@graph"] as Record<string, unknown>[];
    for (const artifact of plan.artifacts) {
      const source = normalizeVaultPath(artifact.path ?? artifact.filename ?? "");
      if (!source) continue;
      for (const node of graph) {
        if (node["@type"] !== "File") continue;
        const id = typeof node["@id"] === "string" ? normalizeVaultPath(node["@id"]) : "";
        const name = typeof node.name === "string" ? node.name : "";
        if (id !== source && !id.endsWith(`/${source}`) && name !== artifact.name) continue;
        if (artifact.checksum) node.sha256 = artifact.checksum;
        if (artifact.sizeBytes !== undefined) node.contentSize = artifact.sizeBytes;
        if (artifact.mimeType) node.encodingFormat = artifact.mimeType;
      }
    }
    plan.roCrateMetadataJson = JSON.stringify(metadata, null, 2);
  } catch {
    // The package planner validates malformed metadata and will surface the
    // structured failure. Do not hide that error behind a refresh helper.
  }
}

function isNoteManifestEntry(entry: NotebookExportManifestEntry): boolean {
  return entry.kind === "research-object" || entry.kind === "operation-report";
}

function isNotePackageEntry(entry: NotebookExportPackageEntry): boolean {
  return entry.kind === "research-object" || entry.kind === "operation-report";
}

function normalizeArtifactRevision(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? `sha256:${clean}` : undefined;
}

function isGeneratedPackageEntry(entry: NotebookExportPackageEntry): boolean {
  return entry.kind === "metadata"
    || entry.kind === "manifest"
    || entry.kind === "readme"
    || entry.kind === "csl-references"
    || entry.kind === "pandoc-defaults"
    || entry.kind === "pandoc-filter";
}

function packageWriteRequests(
  entries: readonly NotebookExportPackageEntry[],
  pandocFriendly: boolean,
): VaultWriteRequest[] {
  return entries.map((entry) => {
    // A Pandoc note is transformed text. All other source copies are
    // binary-preserving and generated entries are text payloads.
    const transformedNote = pandocFriendly
      && isNotePackageEntry(entry)
      && typeof entry.content === "string";
    return {
      path: entry.packagePath,
      content: transformedNote || isGeneratedPackageEntry(entry) ? entry.content : undefined,
      bytes: transformedNote || isGeneratedPackageEntry(entry) ? undefined : entry.bytes,
    };
  });
}

async function readVaultBinaryForExport(
  app: unknown,
  file: unknown,
  path: string,
): Promise<ArrayBuffer | Uint8Array> {
  const vault = (app as VaultLike).vault;
  if (typeof vault?.readBinary !== "function") {
    throw new Error(`Vault binary read API is unavailable for ${path}; refusing an unverified binary export.`);
  }
  const bytes = await vault.readBinary(file);
  if (!(bytes instanceof ArrayBuffer) && !(bytes instanceof Uint8Array)) {
    throw new Error(`Vault binary read API is unavailable for ${path}.`);
  }
  return bytes;
}

function resolvePackageFolder(app: unknown, title: string, requested?: string, overwrite?: boolean): string {
  const normalized = normalizeVaultPath(assertVaultOutputPath(requested ?? "", "packageFolder")
    || `${generatedFolder(app as App, "Exports")}/${safePackageFolderName(title)}`);
  if (overwrite === true) return normalized;
  const vault = (app as VaultLike)?.vault;
  const existingRoot = vault?.getAbstractFileByPath?.(normalized);
  if (!existingRoot) return normalized;
  if (!isVaultFolderLike(existingRoot)) {
    throw new Error(`${normalized} exists but is not a folder`);
  }
  const slash = normalized.lastIndexOf("/");
  const parent = slash > 0 ? normalized.slice(0, slash) : "";
  const stem = slash > 0 ? normalized.slice(slash + 1) : normalized;
  for (let index = 2; index < 10_000; index++) {
    const candidate = `${parent ? `${parent}/` : ""}${stem}-${index}`;
    if (!vault?.getAbstractFileByPath?.(candidate)) return candidate;
  }
  throw new Error(`Unable to find an unused export package folder for ${normalized}`);
}

function basenameVaultPath(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

async function capturePackageBeforeImages(
  app: unknown,
  entries: readonly NotebookExportPackageEntry[],
): Promise<Map<string, ArrayBuffer | Uint8Array>> {
  return captureVaultBeforeImages(app, entries.map((entry) => entry.packagePath));
}

async function captureVaultBeforeImages(
  app: unknown,
  paths: readonly string[],
): Promise<Map<string, ArrayBuffer | Uint8Array>> {
  const before = new Map<string, ArrayBuffer | Uint8Array>();
  const vault = (app as VaultLike).vault;
  if (!vault?.getAbstractFileByPath) return before;
  for (const path of paths) {
    const file = vault.getAbstractFileByPath(path);
    if (!file || isVaultFolderLike(file)) continue;
    before.set(path, await readVaultBinaryForExport(app, file, path));
  }
  return before;
}

async function rollbackPackageWrites(
  app: unknown,
  writes: readonly VaultWriteResult[],
  beforeImages: ReadonlyMap<string, ArrayBuffer | Uint8Array> = new Map(),
  expectedAfterImages: ReadonlyMap<string, ArrayBuffer | Uint8Array> = new Map(),
): Promise<string[]> {
  const vault = (app as VaultLike).vault;
  if (!vault) return writes.map((write) => write.path);
  const failures: string[] = [];
  const rollbackLease = await acquireVaultPathLocks(
    vault,
    writes.map((write) => fileLockKey(write.path)),
  );
  try {
    for (const result of [...writes].reverse()) {
      try {
        const file = vault.getAbstractFileByPath?.(result.path);
        if (!file || isVaultFolderLike(file)) {
          // A completed output disappearing or changing type is not a
          // successful rollback.  Do not delete a replacement folder; report
          // the exact path so recovery tooling can surface the conflict while
          // preserving the externally changed target.
          failures.push(result.path);
          continue;
        }
        if (result.action === "skipped") continue;
        const expectedAfter = expectedAfterImages.get(result.path);
        if (!expectedAfter) {
          failures.push(result.path);
          continue;
        }
        const currentBytes = await readVaultBinaryForExport(app, file, result.path);
        if (!vaultWriteBytesEqual(currentBytes, expectedAfter)) {
          // A user or another process changed the completed output after the
          // batch write. Never delete or restore that newer content during
          // compensation; leave it in place and surface the path to health/
          // recovery tooling instead.
          failures.push(result.path);
          continue;
        }
        if (result.action === "overwritten") {
          const previous = beforeImages.get(result.path);
          if (previous == null) {
            failures.push(result.path);
            continue;
          }
          await restoreVaultWriteWithCas(vault, file, result.path, previous, expectedAfter);
        } else if (result.action === "created" || result.action === "renamed") {
          if (typeof vault.delete === "function") {
            // Compensation removes only this batch's unchanged new output.
            await vault.delete(file, true);
          } else {
            failures.push(result.path);
          }
        }
      } catch {
        // Preserve the original materialization/verification error. A health
        // check can surface any file that could not be rolled back.
        failures.push(result.path);
      }
    }
  } finally {
    rollbackLease.release();
  }
  return failures;
}

/**
 * Derive the exact bytes a completed vault write was supposed to contain.
 * Results preserve request order, including skipped entries, so the mapping
 * remains correct when auto-suffixing resolves a requested path differently.
 */
function expectedVaultWritePayloads(
  requests: readonly VaultWriteRequest[],
  writes: readonly VaultWriteResult[],
): Map<string, Uint8Array> {
  const expected = new Map<string, Uint8Array>();
  for (let index = 0; index < writes.length; index++) {
    const request = requests[index];
    const result = writes[index];
    if (!request || !result || result.action === "skipped") continue;
    const bytes = request.bytes != null
      ? request.bytes instanceof Uint8Array
        ? new Uint8Array(request.bytes)
        : new Uint8Array(request.bytes)
      : new TextEncoder().encode(request.content ?? "");
    expected.set(result.path, bytes);
  }
  return expected;
}

function vaultWriteBytesEqual(
  left: ArrayBuffer | Uint8Array,
  right: ArrayBuffer | Uint8Array,
): boolean {
  const leftBytes = left instanceof Uint8Array ? left : new Uint8Array(left);
  const rightBytes = right instanceof Uint8Array ? right : new Uint8Array(right);
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  for (let index = 0; index < leftBytes.byteLength; index++) {
    if (leftBytes[index] !== rightBytes[index]) return false;
  }
  return true;
}

/** Restore an overwritten output only when its exact post-write bytes still match. */
async function restoreVaultWriteWithCas(
  vault: NonNullable<VaultLike["vault"]>,
  file: unknown,
  path: string,
  previous: ArrayBuffer | Uint8Array,
  expectedAfter: ArrayBuffer | Uint8Array,
): Promise<void> {
  const previousText = exactUtf8VaultWriteText(previous);
  const expectedAfterText = exactUtf8VaultWriteText(expectedAfter);
  if (typeof vault.process === "function" && previousText !== null && expectedAfterText !== null) {
    await vault.process(file, (currentSource) => {
      const currentBytes = new TextEncoder().encode(currentSource);
      if (!vaultWriteBytesEqual(currentBytes, expectedAfter)) {
        throw new Error(`rollback target changed during compensation: ${path}`);
      }
      return previousText;
    });
    return;
  }
  if (typeof vault.modifyBinaryIfRevision === "function") {
    const expectedRevision: VaultRevision = `sha256:${sha256HexFromBytes(expectedAfter)}`;
    const applied = await vault.modifyBinaryIfRevision(file, previous, expectedRevision);
    if (applied === false) {
      throw new Error(`rollback target changed during compensation: ${path}`);
    }
    return;
  }
  if (typeof vault.modifyBinary === "function") {
    // There is no atomic binary compare-and-swap in the stock Obsidian Vault
    // API. A read followed by modifyBinary could clobber a newer edit during
    // rollback, so refuse the unsafe compensation and leave the target for
    // recovery tooling instead.
    throw new Error(`rollback target cannot be restored because this vault does not support safe binary file updates: ${path}`);
  }
  if (typeof vault.modify === "function" && previousText !== null) {
    const currentBytes = await readVaultBinaryForExport({ vault }, file, path);
    if (!vaultWriteBytesEqual(currentBytes, expectedAfter)) {
      throw new Error(`rollback target changed during compensation: ${path}`);
    }
    await vault.modify(file, previousText);
    return;
  }
  throw new Error(`rollback target cannot be restored losslessly: ${path}`);
}

/** Decode UTF-8 only when re-encoding reproduces the exact original bytes. */
function exactUtf8VaultWriteText(bytes: ArrayBuffer | Uint8Array): string | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return null;
  }
  // TextDecoder strips a leading UTF-8 BOM; restore it before the round trip
  // check so BOM-bearing Markdown remains eligible for an atomic text CAS.
  if (view.length >= 3 && view[0] === 0xef && view[1] === 0xbb && view[2] === 0xbf && !text.startsWith("\uFEFF")) {
    text = `\uFEFF${text}`;
  }
  return vaultWriteBytesEqual(new TextEncoder().encode(text), view) ? text : null;
}

/** Remove only empty folders created by this materialization attempt. */
async function deleteCreatedFoldersIfEmpty(app: unknown, createdFolders: readonly string[]): Promise<string[]> {
  const vault = (app as VaultLike).vault;
  if (!vault || typeof vault.delete !== "function") return [...createdFolders];
  const failures: string[] = [];
  const folders = [...new Set(createdFolders)].sort((a, b) => {
    const depth = (value: string) => value.split("/").filter(Boolean).length;
    return depth(b) - depth(a) || b.localeCompare(a);
  });
  for (const path of folders) {
    try {
      const folder = vault.getAbstractFileByPath?.(path);
      if (!folder || !isVaultFolderLike(folder)) continue;
      const children = (folder as { children: unknown[] }).children;
      if (children.length !== 0) {
        failures.push(path);
        continue;
      }
      // This empty folder was created by this materialization attempt.
      await vault.delete(folder, false);
    } catch {
      // Preserve the original export failure. Health/recovery tooling can
      // report a folder that could not be removed after file rollback.
      failures.push(path);
    }
  }
  return failures;
}

function goldenGatePartSourceLabel(part: GoldenGateOperationPart): string | undefined {
  const sourcePath = typeof part.sourcePath === "string" ? part.sourcePath.trim() : "";
  if (sourcePath) return sourcePath;
  const noteName = typeof part.sourceNoteName === "string" ? part.sourceNoteName.trim() : "";
  return noteName || undefined;
}

function goldenGateParentNoteNames(parts: readonly GoldenGateOperationPart[]): string[] {
  return [...new Set(parts.map(goldenGatePartSourceLabel).filter((value): value is string => Boolean(value)))];
}

function goldenGateAssemblyPartRecords(parts: readonly GoldenGateOperationPart[]): Record<string, unknown>[] {
  return parts.map((part, index) => {
    const sequence = part.sequence ?? part.coreSequence ?? "";
    return {
      id: part.id ?? part.partId ?? `part-${index + 1}`,
      name: part.name ?? `Part ${index + 1}`,
      sourcePath: part.sourcePath,
      sourceNoteName: part.sourceNoteName,
      sourceStart: part.sourceRange?.start,
      sourceEnd: part.sourceRange?.end,
      sourceStrand: part.sourceRange?.strand ?? 1,
      role: part.role,
      level: part.level,
      fivePrime: part.fivePrime ?? part.fivePrimeOverhang,
      threePrime: part.threePrime ?? part.threePrimeOverhang,
      fusionSiteOwnership: part.fusionSiteOwnership ?? "junction",
      fusionSiteOverlapLength: part.fusionSiteOverlapLength ?? 0,
      fusionSiteRepair: part.fusionSiteRepair ? { ...part.fusionSiteRepair } : undefined,
      preparedDigest: part.preparedDigest ? { ...part.preparedDigest } : undefined,
      length: sequence.length,
    };
  });
}

/** Keep the source orientation until annotations have been clipped to the selected interval. */
function goldenGateSourceInterval(plasmid: Plasmid, path: string, range: GoldenGateOperationPart["sourceRange"]) {
  if (!plasmid.sequence) {
    throw new OperationSourceError("OP_SOURCE_INVALID", `No sequence at Golden Gate source ${path}.`, path);
  }
  const { start, end } = range ?? { start: 1, end: plasmid.sequence.length };
  if (start === undefined || end === undefined) {
    throw new OperationSourceError("OP_SOURCE_INVALID", `Golden Gate sourceRange needs start and end: ${path}.`, path);
  }
  try {
    return extractGoldenGateSourceRange(plasmid.sequence, start, end, plasmid.topology);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Invalid source coordinates.";
    throw new OperationSourceError("OP_SOURCE_INVALID", `Invalid sourceRange ${start}..${end}. ${reason} (${path})`, path);
  }
}

/** Explicit source paths claim vault ancestry; display names do not identify files. */
async function goldenGateSourcesPrivate(
  app: unknown,
  parts: readonly GoldenGateOperationPart[],
): Promise<boolean> {
  const paths = [...new Set(parts.flatMap((part) => part.sourcePath ? [normalizeVaultPath(part.sourcePath)] : []))];
  if (paths.length === 0) return false;
  const vault = (app as VaultLike | null)?.vault;
  if (!vault?.getAbstractFileByPath || !vault.read) {
    throw new OperationSourceError("OP_SOURCE_UNREADABLE", "Cannot determine Golden Gate source privacy: authoritative vault reads are unavailable.");
  }
  let sourcePrivate = false;
  for (const path of paths) {
    const file = vault.getAbstractFileByPath(path);
    if (!file || isVaultFolderLike(file)) {
      throw new OperationSourceError("OP_SOURCE_NOT_FOUND", `Golden Gate source note was not found in the vault: ${path}. Supply an existing sourcePath or omit it for a detached part.`, path);
    }
    const size = (file as { stat?: { size?: number } }).stat?.size;
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > NOTE_SIZE_LIMIT)) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `Cannot determine Golden Gate source privacy: ${path} exceeds the readable note-size limit.`, path);
    }
    let text: string;
    try {
      text = await vault.read(file);
    } catch {
      // Do not expose underlying filesystem errors or unrelated local paths.
      throw new OperationSourceError("OP_SOURCE_UNREADABLE", `Cannot read Golden Gate source note: ${path}. Check the note is available and retry.`, path);
    }
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > NOTE_SIZE_LIMIT) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `Cannot determine Golden Gate source privacy: invalid or oversized note content at ${path}.`, path);
    }
    if (vault.getAbstractFileByPath(path) !== file || (file as { path?: string }).path !== path) {
      throw new OperationSourceError("OP_SOURCE_CHANGED", `Golden Gate source note changed while reading privacy: ${path}. Retry with the current source.`, path);
    }
    if (hasPlasmidBlock(text)) {
      const parsed = parsePlasmidBlock(extractPlasmidBlockBody(text));
      if (!parsed.ok) throw new OperationSourceError("OP_SOURCE_INVALID", `Cannot parse Golden Gate source: ${path}.`, path);
      assertNoMultipartTransform(parsed.plasmid);
      for (const part of parts) {
        if (part.sourcePath !== path) continue;
        const { sequence: topSequence } = goldenGateSourceInterval(parsed.plasmid, path, part.sourceRange);
        const strand = part.sourceRange?.strand ?? 1;
        const expected = strand === -1 ? reverseComplement(topSequence) : topSequence;
        const supplied = part.sequence ?? part.coreSequence;
        if (supplied !== undefined && supplied.replace(/\s/g, "").toUpperCase() !== expected) {
          throw new OperationSourceError("OP_SOURCE_INVALID", `Golden Gate supplied sequence does not match ${path} and its sourceRange. Select the exact region, or omit sourcePath for unverified supplied input.`, path);
        }
      }
    }
    const captured = parseSourceFrontmatter(text);
    if (captured.present && !captured.frontmatter) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `Cannot determine Golden Gate source privacy from malformed frontmatter: ${path}.`, path);
    }
    sourcePrivate = sourcePrivate || isResearchFrontmatterPrivate(captured.frontmatter ?? {});
  }
  return sourcePrivate;
}

function goldenGateReviewWarnings(assembly: ReturnType<typeof assembleGoldenGate>): string[] {
  const { validation } = assembly;
  const warnings = new Set<string>();
  for (const list of [validation.warnings, "warnings" in assembly ? assembly.warnings : undefined]) {
    if (!Array.isArray(list)) continue;
    for (const warning of list) if (typeof warning === "string" && warning.trim()) warnings.add(warning.trim());
  }
  if (isOperationArray(validation.issues)) {
    for (const issue of validation.issues) {
      if (!isOperationRecord(issue)) continue;
      if (issue.kind !== "warning" && issue.kind !== "domestication") continue;
      if (typeof issue.message === "string" && issue.message.trim()) warnings.add(issue.message.trim());
    }
  }
  if ("domestication" in assembly && assembly.domestication?.required === true && warnings.size === 0) {
    warnings.add("The assembled product requires domestication review before use.");
  }
  return [...warnings];
}

function goldenGateCreateReceiptBinding(
  input: GoldenGateCreateConstructInput,
  assembly: ReturnType<typeof assembleGoldenGate>,
  targetPath: string,
  warnings: readonly string[],
  parentTargets: readonly Record<string, unknown>[],
): Record<string, unknown> {
  const {
    write: _write,
    previewReceipt: _previewReceipt,
    acknowledgedWarnings: _acknowledgedWarnings,
    ...options
  } = input;
  return {
    options,
    targetPath,
    assembly,
    warnings,
    parentTargets,
  };
}

// Retain the exact preview's file identities, so a rename cannot adopt a
// same-ID copy and prose edits need not invalidate an otherwise valid receipt.
const goldenGateSourcePreviews = new WeakMap<object, Map<string, {
  request: string; binding: Record<string, unknown>; snapshots: VaultPlasmidSourceSnapshot[];
  originalPaths: string[]; assembly: ReturnType<typeof assembleGoldenGate>; expiresAt: number;
}>>();

async function restoreOverwrittenCloningOutput(
  rawVault: NonNullable<VaultLike["vault"]>,
  file: TFile,
  itemPath: string,
  writtenText: string,
  previousText: string | undefined,
): Promise<void> {
  if (previousText === undefined || typeof rawVault.process !== "function") {
    throw new Error("The previous output could not be restored.");
  }
  await rawVault.process(file, (current) => {
    if (file.path !== itemPath || rawVault.getAbstractFileByPath?.(itemPath) !== file || current !== writtenText) {
      throw new Error("The output changed before it could be restored.");
    }
    return previousText;
  });
}

async function createGoldenGateConstruct(
  input: GoldenGateCreateConstructInput,
  app: unknown,
  context?: OperationExecutionContext,
) {
  if (!input.parts || input.parts.length === 0) {
    throw new Error("Golden Gate create_construct requires validated ordered parts; preview-only fragments cannot be written.");
  }
  if (input.parts.length > MAX_GOLDEN_GATE_OPERATION_PARTS) throw new Error(`Golden Gate accepts at most ${MAX_GOLDEN_GATE_OPERATION_PARTS} parts per request.`);
  input = { ...input, parts: input.parts.map((part, index) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) throw new Error(`parts[${index}] must be an object.`);
    return { ...part, ...normalizeGoldenGateSourceMetadata(part as GoldenGateOperationPart & Record<string, unknown>, `parts[${index}]`) };
  }) };
  const receiptBackedBridgeWrite = requiresBridgePreviewReceipt(context);
  const sourceBound = receiptBackedBridgeWrite || input.write === false;
  if (receiptBackedBridgeWrite && input.write !== false && input.previewReceipt === undefined) {
    throw new WritePreviewReceiptError("PREVIEW_RECEIPT_REQUIRED", "Golden Gate construct requires a preview receipt. Call write:false, review, and retry with its receipt.");
  }
  const receipts = writePreviewReceiptRegistryForApp(app);
  const { write: _write, previewReceipt: _receipt, acknowledgedWarnings: _ack, ...requestedOptions } = input;
  const request = canonicalJson(requestedOptions);
  let previews = goldenGateSourcePreviews.get(receipts);
  if (!previews) { previews = new Map(); goldenGateSourcePreviews.set(receipts, previews); }
  for (const [token, preview] of previews) if (preview.expiresAt <= Date.now()) previews.delete(token);
  const token = (input.previewReceipt as { token?: string } | undefined)?.token;
  const reviewedPreview = input.write !== false && token ? previews.get(token) : undefined;
  if (reviewedPreview) {
    receipts.check(input.previewReceipt, "golden-gate-create-construct", reviewedPreview.binding, "Golden Gate construct");
    if (request !== reviewedPreview.request) throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", "Golden Gate inputs changed after preview. Preview again.");
    try { await assertVaultPlasmidSourcesCurrent(app as App, reviewedPreview.snapshots); }
    catch (err) {
      if (err instanceof VaultPlasmidSourceChangedError) throw new OperationSourceError("OP_SOURCE_CHANGED", err.message, err.path);
      throw err;
    }
    input = { ...input, parts: input.parts!.map((part) => {
      const index = reviewedPreview.originalPaths.indexOf(part.sourcePath ?? "");
      return index < 0 ? part : { ...part, sourcePath: reviewedPreview.snapshots[index].path };
    }) };
  }
  const snapshots: VaultPlasmidSourceSnapshot[] = reviewedPreview ? [...reviewedPreview.snapshots] : [];
  const parentTargets: Record<string, unknown>[] = [];
  if (sourceBound) {
    // A disappeared/renamed reviewed parent is a stale preview, not a fresh lookup miss.
    const reviewed = (input.previewReceipt as { details?: { parentTargets?: unknown } } | undefined)?.details?.parentTargets;
    if (!reviewedPreview && input.write !== false && isOperationArray(reviewed)) {
      if (reviewed.length > MAX_GOLDEN_GATE_OPERATION_PARTS) throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", "Invalid Golden Gate source receipt. Preview again.");
      for (const parent of reviewed) {
        if (!isOperationRecord(parent) || typeof parent.path !== "string" || !normalizeVaultRevision(parent.revision)) continue;
        let current: VaultPlasmidSourceSnapshot;
        try { current = await captureVaultPlasmidSource(app as App, parent.path); }
        catch { throw new OperationSourceError("OP_SOURCE_CHANGED", `Golden Gate source changed or was removed: ${parent.path}. Preview again.`, parent.path); }
        if (current.revision !== parent.revision) {
          throw new OperationSourceError("OP_SOURCE_CHANGED", `Golden Gate source changed after preview: ${parent.path}. Preview again.`, parent.path);
        }
      }
    }
    for (const part of input.parts!) {
      if (!part.sourcePath) continue; // Supplied detached parts remain explicitly unverified.
      let snapshot = snapshots.find((source) => source.path === part.sourcePath);
      if (!snapshot) {
        try { snapshot = await captureVaultPlasmidSource(app as App, part.sourcePath); }
        catch (err) {
          throw new OperationSourceError(err instanceof VaultPlasmidSourceChangedError ? "OP_SOURCE_CHANGED" : "OP_SOURCE_INVALID",
            `Cannot capture Golden Gate source ${part.sourcePath}: ${err instanceof Error ? err.message : String(err)}`, part.sourcePath);
        }
        snapshots.push(snapshot);
      }
    }
  }
  input = normalizeGoldenGateAssemblyOperationInput({ ...input, parts: input.parts!.map((part, index) => {
    const snapshot = snapshots.find((source) => source.path === part.sourcePath);
    if (!snapshot) return part;
    const plasmid = snapshot.plasmid;
    assertNoMultipartTransform(plasmid);
    const { start, end, sequence: topSequence } = goldenGateSourceInterval(plasmid, snapshot.path, part.sourceRange);
    const strand = part.sourceRange?.strand ?? 1;
    // Snapshot hydration supplies ephemeral ids for legacy features. Use the
    // original parsed annotations here so repeated receipt validation hashes
    // the same biology, even when those parents have never stored feature ids.
    const original = parsePlasmidBlock(extractPlasmidBlockBody(snapshot.source));
    if (!original.ok) throw new OperationSourceError("OP_SOURCE_INVALID", `Invalid source: ${snapshot.path}.`, snapshot.path);
    const fragment: Plasmid = { name: plasmid.name, sequence: topSequence, length: topSequence.length, topology: "linear",
      features: clipFeaturesToDigestFragment(original.plasmid.features, {
        start, end, length: topSequence.length, topology: "linear", sequence: topSequence,
        endEnzymes: { fivePrime: null, threePrime: null }, endDetails: { fivePrime: null, threePrime: null },
      }, plasmid.length, `${snapshot.path}:${snapshot.revision}`),
    };
    const { sequence, features } = strand === -1 ? reverseComplementPlasmid(fragment) : fragment;
    const supplied = part.sequence ?? part.coreSequence;
    if (supplied !== undefined && supplied.replace(/\s/g, "").toUpperCase() !== sequence) {
      throw new OperationSourceError("OP_SOURCE_INVALID", `Golden Gate supplied sequence does not match ${snapshot.path} and its sourceRange. Select the exact region, or omit sourcePath for unverified supplied input.`, snapshot.path);
    }
    parentTargets.push({ role: `part-${index + 1}`, path: snapshot.path,
      ...(snapshot.id ? { id: snapshot.id } : {}), revision: snapshot.revision,
      ...(part.sourceRange ? { sourceStart: start, sourceEnd: end, sourceStrand: strand } : {}),
    });
    return { ...part, sequence, features };
  }) });
  const unverifiedInput = input.parts!.some((part) => !part.sourcePath);
  const assembly = reviewedPreview?.assembly ?? assembleGoldenGate(input);
  if (!assembly.ok || !assembly.plasmid) {
    throw new OperationRefusalError(422, "ASSEMBLY_FAILED", assembly.error ?? "Golden Gate assembly failed.");
  }

  const rawName = input.outputName?.trim() || assembly.plasmid.name || "Golden Gate assembly";
  const naming = input.outputPath
    ? null
    : generatedOutputName(app as App, rawName, {
      fallback: "golden-gate-assembly",
      folder: input.folder,
    });
  const plasmid = {
    ...assembly.plasmid,
    ...(sourceBound ? { id: input.write === false ? createMolBioId("mbp")
      : (input.previewReceipt as { details?: { outputPlasmidId?: string } } | undefined)?.details?.outputPlasmidId ?? createMolBioId("mbp") } : {}),
    name: naming ? outputIdentityName(naming) : rawName,
  };
  const uniqueLabels = (values: readonly (string | undefined)[]) => [...new Set(
    values
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
  )];
  const fusionSites = uniqueLabels((input.parts ?? []).flatMap((part) => [
    part.fivePrime ?? part.fivePrimeOverhang,
    part.threePrime ?? part.threePrimeOverhang,
  ])).map((site) => site.toUpperCase());
  const fallbackLevel = input.level !== undefined ? String(normalizeGoldenGateLevel(input.level, "custom")) : undefined;
  const partsForMetadata = (input.parts ?? []).map((part) => {
    const level = part.level !== undefined
      ? String(normalizeGoldenGateLevel(part.level, "custom"))
      : fallbackLevel;
    return level ? { ...part, level } : part;
  });
  const partRoles = uniqueLabels(partsForMetadata.map((part) => part.role));
  const assemblyLevels = uniqueLabels(partsForMetadata.map((part) => part.level));
  const parentNoteNames = sourceBound ? snapshots.map((snapshot) => snapshot.path) : goldenGateParentNoteNames(partsForMetadata);
  const assemblyParts = goldenGateAssemblyPartRecords(partsForMetadata);
  const domesticationRequired = (assembly as { domestication?: { required?: boolean } }).domestication?.required === true;
  const targetPath = input.outputPath === undefined
    ? naming?.filePath
    : normalizeGoldenGateMarkdownOutputPath(input.outputPath);
  if (!targetPath) throw new Error("outputPath or outputName is required.");
  let sourcePrivate = sourceBound ? snapshots.some((snapshot) => snapshot.isPrivate) : await goldenGateSourcesPrivate(app, partsForMetadata);
  const warnings = goldenGateReviewWarnings(assembly);
  const receiptBinding = reviewedPreview?.binding ?? goldenGateCreateReceiptBinding(input, assembly, targetPath, warnings, parentTargets);
  if (input.write === false) {
    try { await assertVaultPlasmidSourcesCurrent(app as App, snapshots); }
    catch (err) {
      if (err instanceof VaultPlasmidSourceChangedError) throw new OperationSourceError("OP_SOURCE_CHANGED", err.message, err.path);
      throw err;
    }
    const previewReceipt = receipts.issue("golden-gate-create-construct", receiptBinding, { parentTargets, outputPlasmidId: plasmid.id });
    while (previews.size >= 256) previews.delete(previews.keys().next().value!);
    previews.set(previewReceipt.token, { request, binding: receiptBinding, snapshots,
      originalPaths: snapshots.map((snapshot) => snapshot.path), assembly, expiresAt: Date.parse(previewReceipt.expiresAt) });
    return {
      ok: true,
      previewOnly: true,
      targetPath,
      plasmid,
      junctions: assembly.junctions,
      order: assembly.order,
      enzyme: assembly.enzyme,
      overhangLength: assembly.overhangLength,
      validation: assembly.validation,
      warnings,
      parentTargets,
      inputVerification: unverifiedInput ? "unverified-supplied-parts" : "source-bound",
      previewReceipt,
    };
  }
  if (receiptBackedBridgeWrite) {
    // Early refusal only; the receipt stays valid for an acknowledged retry.
    receipts.check(input.previewReceipt, "golden-gate-create-construct", receiptBinding, "Golden Gate construct");
    if (warnings.length > 0 && input.acknowledgedWarnings !== true) {
      throw new WritePreviewReceiptError(
        "PREVIEW_ACK_REQUIRED",
        "Golden Gate preview includes review warnings. Acknowledge them after review, then retry with the same preview receipt.",
      );
    }
  }
  const buildNoteWithoutParts = (path: string) => (sourceBound ? buildCloningProductNote : buildWorkbenchPlasmidNote)(plasmid, {
    mode: "created",
    source: "golden-gate-assembly",
    timestamp: localDate(),
    metadataMode: "rich",
    parentNoteNames,
    extraFrontmatter: plasmidAliasFrontmatter(app as App, path, plasmid.name, {
      ...(sourcePrivate ? { private: true } : {}),
      "molbio-parent-ids": snapshots.flatMap((snapshot) => snapshot.id ? [snapshot.id] : []),
      "molbio-source-revisions": parentTargets,
      "molbio-input-sources": parentTargets,
      "molbio-unverified-input": unverifiedInput,
      "assembly-system": "Golden Gate",
      "assembly-enzyme": assembly.enzyme.name,
      "assembly-part-count": assembly.validation.partCount,
      "assembly-fusion-sites": fusionSites,
      "assembly-roles": partRoles,
      "assembly-levels": assemblyLevels,
      "domestication-status": domesticationRequired ? "needs-domestication" : "clean",
    }),
    aboutNotes: [
      `Golden Gate assembly of ${assembly.validation.partCount} part${assembly.validation.partCount === 1 ? "" : "s"} using ${assembly.enzyme.name}.`,
    ],
  });
  // Part records are lists of objects, which Properties shows as raw JSON;
  // they go to the body's cloning provenance block, as in the modal.
  const buildNote = (path: string) => {
    const body = buildNoteWithoutParts(path);
    return writeCloningNoteMetadata(body, { ...readStoredCloningNoteMetadata(body), "assembly-parts": assemblyParts });
  };
  let note = buildNote(targetPath);
  if (receiptBackedBridgeWrite && input.collision !== "overwrite" && input.overwrite !== true
    && (app as App).vault.getAbstractFileByPath(targetPath)) {
    throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", `Golden Gate output path is occupied: ${targetPath}. Preview again.`);
  }
  const createdFolders: string[] = [];
  let productWriteAuthorized = false;
  let written: VaultWriteResult;
  try {
    written = await upsertVaultText(app, targetPath, note, {
      collision: input.collision,
      overwrite: input.overwrite,
      expectedRevision: operationOutputRevision(context, input as Record<string, unknown>),
      requireRevision: operationRequiresOutputRevision(context),
      owner: OP_GOLDEN_GATE_CREATE_CONSTRUCT,
      createdFolders,
      additionalLockPaths: snapshots.map((snapshot) => snapshot.path),
      afterWrite: async (item, result, vault, file, previousText) => {
        let writtenText = item.content ?? "";
        try {
          try { await assertVaultPlasmidSourcesCurrent(app as App, snapshots); }
          catch (err) {
            if (err instanceof VaultPlasmidSourceChangedError) throw new OperationSourceError("OP_SOURCE_CHANGED", err.message, err.path);
            throw err;
          }
          writtenText = await promoteCloningProductPrivacy(app as App, file, item.path, writtenText,
            snapshots.some((snapshot) => snapshot.isPrivate));
          await context?.afterCloningProductWrite?.({ file, product: plasmid, parentTargets,
            sourceRevisions: snapshots.map((snapshot) => captureResultSourceRevision(snapshot.path, snapshot.plasmid)),
            ...(result.action === "overwritten" ? { expectedOutput: { path: item.path, source: writtenText } } : {}) });
        } catch (error) {
          if (result.action === "overwritten") {
            // Compensation uses the original lease and CAS. It must still be
            // possible after a disconnect or a failure recording Activity.
            const rawVault = vaultPathLockIdentity(vault) as typeof vault;
            try {
              await restoreOverwrittenCloningOutput(rawVault, file, item.path, writtenText, previousText);
            } catch {
              throw new CreatedOutputPartialCommitError([file.path || item.path]);
            }
            context?.confirmRollbackComplete?.();
          }
          if (result.action === "created" || result.action === "renamed") {
            try { await flagStaleCloningProduct(app as App, file, item.path, item.content ?? "", error,
              await cloningPrivacyOnCancellation(app as App, snapshots)); }
            finally { context?.confirmRollbackComplete?.(); }
          }
          throw error;
        }
      },
      beforeWrite: async (planned) => {
        // Consumed under the output lease, so a replay of the same receipt
        // cannot create an auto-suffixed second construct.
        if (receiptBackedBridgeWrite) {
          receipts.consume(input.previewReceipt, "golden-gate-create-construct", receiptBinding, "Golden Gate construct");
          if (token) previews.delete(token);
        }
        const item = planned[0];
        if (receiptBackedBridgeWrite && item && item.path !== targetPath) {
          throw new WritePreviewReceiptError("PREVIEW_RECEIPT_STALE", `Golden Gate output path changed after preview: ${targetPath}. Preview again.`);
        }
        if (item && item.action !== "skipped") {
          // Folder creation and collision planning may await other work. Tighten
          // privacy from current parent bytes immediately before the write.
          const currentSourcePrivate = sourceBound ? snapshots.some((snapshot) => snapshot.isPrivate) : await goldenGateSourcesPrivate(app, partsForMetadata);
          sourcePrivate = sourcePrivate || currentSourcePrivate;
          note = buildNote(item.path);
          item.content = note;
        }
        try { await assertVaultPlasmidSourcesCurrent(app as App, snapshots); }
        catch (err) {
          if (err instanceof VaultPlasmidSourceChangedError) {
            throw new OperationSourceError("OP_SOURCE_CHANGED", err.message, err.path);
          }
          throw err;
        }
        if (context?.prepareMutation && item && item.action !== "skipped") {
          // Recovery needs the reviewed ancestry before the product exists.
          // An overwrite also keeps the replaced output's revision first.
          const source = item.action === "overwritten"
            ? await readVaultTextForRevision((app as VaultLike).vault!, item.existing) ?? undefined : undefined;
          await context.prepareMutation({ method: item.action === "overwritten" ? "process" : "create", path: item.path, source, next: item.content,
            parents: [...(source !== undefined ? [{ path: item.path, revision: computeVaultRevision(source) }] : []),
              ...snapshots.map(({ path, revision }) => ({ path, revision }))] });
        }
        productWriteAuthorized = true;
      },
    });
  } catch (err) {
    // No product API ran when the final source/receipt guard refused. Undo
    // only our still-empty new folders before reporting the typed refusal.
    if (!productWriteAuthorized) {
      const failures = await deleteCreatedFoldersIfEmpty(app, createdFolders);
      if (failures.length === 0) context?.confirmRollbackComplete?.();
    }
    throw err;
  }
  return {
    ok: true,
    action: written.action,
    outputPath: written.path,
    parentTargets,
    inputVerification: sourceBound && !unverifiedInput ? "source-bound" : "unverified-supplied-parts",
    ...(written.action === "renamed" ? { requestedPath: written.requested } : {}),
    plasmid,
    junctions: assembly.junctions,
    order: assembly.order,
    enzyme: assembly.enzyme,
    overhangLength: assembly.overhangLength,
    validation: assembly.validation,
    ...(input.returnNote ? { note } : {}),
  };
}

async function upsertVaultText(
  app: unknown,
  path: string,
  content: string,
  options: VaultWriteOptions = {},
): Promise<VaultWriteResult> {
  // Resolve the effective collision strategy. Explicit `collision` wins;
  // otherwise honour the legacy `overwrite` flag so existing callers keep
  // their semantics. Callers passing neither get the new default
  // `auto-suffix` — see the top-of-section comment.
  const collision: VaultCollisionStrategy = options.collision
    ?? (options.overwrite === true ? "overwrite" : "auto-suffix");
  const result = await writeVaultBatch(
    app,
    [{ path, content }],
    collision,
    {
      expectedRevision: options.expectedRevision,
      expectedRevisions: options.expectedRevisions,
      requireRevision: options.requireRevision,
      createdFolders: options.createdFolders,
      additionalLockPaths: options.additionalLockPaths,
      owner: options.owner,
      beforeWrite: options.beforeWrite,
      beforeOverwrite: options.beforeOverwrite,
      afterWrite: options.afterWrite,
    },
  );
  return result[0] ?? { action: "skipped", path: normalizeVaultPath(path) };
}

export interface StrategyCanvasOverwriteReview {
  path: string;
  revision: VaultRevision;
  isCurrent: () => boolean;
}

export async function writeStrategyCanvas(
  app: App,
  outputPath: string,
  canvas: string,
  sourcePaths: readonly string[],
  constructSources: ReadonlyMap<string, string>,
  options: {
    collision: VaultCollisionStrategy;
    expectedRevision?: VaultRevision;
    requireRevision?: boolean;
    review?: StrategyCanvasOverwriteReview;
  },
): Promise<VaultWriteResult> {
  const path = normalizeVaultPath(assertVaultOutputPath(outputPath));
  const review = options.review;
  const assertReviewCurrent = () => {
    if (review && (path !== review.path || !review.isCurrent())) {
      throw new Error("The canvas destination changed. Generate again to review it.");
    }
  };
  assertReviewCurrent();
  const privacy = await captureStandaloneExportPrivacy(app, sourcePaths);
  const assertPublicCanvas = (paths: readonly string[]) => {
    if (privacy.isPrivate || privacy.matches(strategyCanvasPrivacyText(canvas, paths))) {
      throw new OperationRefusalError(422, "PRIVATE_SCENE_REQUIRES_CONSENT",
        "This scene includes private data. Use public sources and a public destination.");
    }
  };
  assertPublicCanvas([outputPath, path]);
  return upsertVaultText(app, path, canvas, {
    collision: options.collision,
    expectedRevision: review?.revision ?? options.expectedRevision,
    requireRevision: options.requireRevision,
    owner: OP_CANVAS_STRATEGY_EMIT,
    beforeWrite: async (planned) => {
      assertPublicCanvas(planned.map(item => item.path));
      await privacy.assertCurrent();
      for (const [sourcePath, source] of constructSources) {
        const file = app.vault.getAbstractFileByPath(sourcePath);
        if (!isOperationFile(file) || await app.vault.read(file) !== source) {
          throw new Error("A construct changed while generating the canvas. Generate again.");
        }
      }
      assertReviewCurrent();
      if (review && planned[0]?.action !== "overwritten") {
        throw new Error("The reviewed canvas is no longer at that destination. Generate again to review it.");
      }
    },
    beforeOverwrite: review ? assertReviewCurrent : undefined,
  });
}

function fileLockKey(path: string): string {
  // Files and folders share a namespace deliberately: a write to `a` must
  // not race a sibling write that is creating `a/b` as a folder.
  return vaultPathLockKey(path);
}

function folderLockKey(path: string): string {
  return vaultPathLockKey(path);
}

async function ensureVaultFoldersForWrites(
  vault: NonNullable<VaultLike["vault"]>,
  paths: readonly string[],
  createdFolders?: string[],
): Promise<void> {
  // A file that already exists has its folders, so a refused overwrite makes none.
  const folders = [...new Set(
    paths.filter((path) => !vault.getAbstractFileByPath?.(path)).flatMap((path) => folderAncestors(parentFolder(path))),
  )].sort((a, b) => {
    const depth = (value: string) => value.split("/").length;
    return depth(a) - depth(b) || a.localeCompare(b);
  });
  const missing = folders.filter((folder) => vaultFolderNeedsPreparation(vault, folder));
  if (missing.length === 0) return;
  const lease = await acquireVaultPathLocks(vault, missing.map(folderLockKey));
  try {
    for (const folder of missing) await ensureVaultFolder(vault, folder, createdFolders);
  } finally {
    lease.release();
  }
}

function folderAncestors(folder: string): string[] {
  if (!folder) return [];
  const parts = folder.split("/").filter(Boolean);
  const ancestors: string[] = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    ancestors.push(current);
  }
  return ancestors;
}

function vaultFolderNeedsPreparation(
  vault: NonNullable<VaultLike["vault"]>,
  folder: string,
): boolean {
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = vault.getAbstractFileByPath?.(current);
    if (!existing || !isVaultFolderLike(existing)) return true;
  }
  return false;
}

interface VaultWriteRequest {
  path: string;
  content?: string;
  bytes?: ArrayBuffer | Uint8Array;
}

interface PlannedVaultWrite {
  requestedPath: string;
  path: string;
  content?: string;
  bytes?: ArrayBuffer | Uint8Array;
  action: VaultWriteResult["action"];
  existing?: unknown;
}

class VaultBatchWriteError extends Error {
  readonly completed: VaultWriteResult[];
  readonly failedPath: string;

  constructor(readonly cause: unknown, completed: VaultWriteResult[], failedPath: string) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(message);
    this.name = "VaultBatchWriteError";
    this.completed = completed;
    this.failedPath = failedPath;
  }
}

/**
 * Resolve every requested path while holding its file lease, and keep any
 * dynamically selected suffix leases until the callback completes.  The
 * callback therefore performs the actual creates/modifies against a stable
 * plan.  Existing requested paths are reserved while planning so an early
 * auto-suffix entry cannot consume another entry's requested output path.
 */
async function withVaultFileWritePlan<T>(
  app: unknown,
  requests: readonly VaultWriteRequest[],
  collision: VaultCollisionStrategy,
  options: Pick<
    VaultWriteOptions,
    | "expectedRevision"
    | "expectedRevisions"
    | "requireRevision"
    | "createdFolders"
    | "additionalLockPaths"
  > = {},
  callback: (
    planned: readonly PlannedVaultWrite[],
    vault: NonNullable<VaultLike["vault"]>,
  ) => Promise<T>,
): Promise<T> {
  const vault = (app as VaultLike).vault;
  if (!vault || typeof vault !== "object") {
    throw new Error("Vault write APIs are unavailable for this operation");
  }

  const normalized = requests.map((request) => ({
    path: normalizeVaultPath(assertVaultOutputPath(request.path)),
    content: request.content,
    bytes: request.bytes,
  }));
  const additionalLockPaths = (options.additionalLockPaths ?? [])
    .map((path) => normalizeVaultPath(path))
    .filter(Boolean);
  if (normalized.some((request) => !request.path)) throw new Error("path is required");
  const requestedPaths = new Set<string>();
  for (const request of normalized) {
    if (requestedPaths.has(request.path)) {
      throw new Error(`Duplicate vault output path in batch: ${request.path}`);
    }
    requestedPaths.add(request.path);
  }

  // Folder creation is intentionally a short, separate phase.  This avoids
  // a deadlock where a package holds a missing-directory lease while another
  // writer holds a candidate file lease and is waiting to create that same
  // directory.  Once this returns, all file operations can use only file
  // leases, so unrelated files in an existing folder progress independently.
  await ensureVaultFoldersForWrites(vault, normalized.map((request) => request.path), options.createdFolders);

  const requestedLease = await acquireVaultPathLocks(
    vault,
    [
      ...normalized.map((request) => fileLockKey(request.path)),
      ...additionalLockPaths.map(fileLockKey),
    ],
  );
  const leases: VaultPathLockLease[] = [requestedLease];
  // Source/snapshot paths are held by the same lease as the requested
  // outputs. Keep them in both bookkeeping sets: attempting to acquire one
  // of those keys again would wait on our own lease forever, and a source
  // that disappears after its initial scan must never become an available
  // auto-suffix destination.
  const heldKeys = new Set([
    ...normalized.map((request) => fileLockKey(request.path)),
    ...additionalLockPaths.map(fileLockKey),
  ]);
  const reservedPaths = new Set(additionalLockPaths);
  const plannedTargets = new Set<string>();
  try {
    const planned: PlannedVaultWrite[] = [];
    for (const request of normalized) {
      const existing = vault.getAbstractFileByPath?.(request.path);
      if (!existing) {
        planned.push({
          requestedPath: request.path,
          path: request.path,
          content: request.content,
          bytes: request.bytes,
          action: "created",
        });
        plannedTargets.add(request.path);
        continue;
      }

      if (collision === "error") {
        throw new OperationRefusalError(409, "PATH_COLLISION",
          `"${request.path}" already exists and was not replaced. Choose another folder, or remove that file first.`);
      }

      if (collision === "skip") {
        planned.push({
          requestedPath: request.path,
          path: request.path,
          content: request.content,
          bytes: request.bytes,
          action: "skipped",
          existing,
        });
        continue;
      }

      if (collision === "overwrite") {
        if (isVaultFolderLike(existing)) {
          throw new Error(`Cannot overwrite folder at vault path: ${request.path}`);
        }
        planned.push({
          requestedPath: request.path,
          path: request.path,
          content: request.content,
          bytes: request.bytes,
          action: "overwritten",
          existing,
        });
        plannedTargets.add(request.path);
        continue;
      }

      const unavailable = new Set<string>([
        ...requestedPaths,
        ...plannedTargets,
        ...reservedPaths,
      ]);
      let candidate = findUnusedVaultPathExcluding(app, request.path, unavailable);
      while (true) {
        const candidateKey = fileLockKey(candidate);
        const alreadyHeld = heldKeys.has(candidateKey);
        let candidateLease: VaultPathLockLease | undefined;
        if (!alreadyHeld) {
          candidateLease = await acquireVaultPathLocks(vault, [candidateKey]);
          leases.push(candidateLease);
          heldKeys.add(candidateKey);
        }
        const latest = vault.getAbstractFileByPath?.(candidate);
        if (!latest && !requestedPaths.has(candidate) && !plannedTargets.has(candidate)) {
            planned.push({
              requestedPath: request.path,
              path: candidate,
              content: request.content,
              bytes: request.bytes,
              action: "renamed",
          });
          plannedTargets.add(candidate);
          break;
        }
        // A writer that held this candidate may have created it while we
        // waited. Release our temporary lease and move to the next slot.
        candidateLease?.release();
        if (candidateLease) heldKeys.delete(candidateKey);
        unavailable.add(candidate);
        candidate = findUnusedVaultPathExcluding(app, request.path, unavailable);
      }
    }

    return await callback(planned, vault);
  } finally {
    // Releasing in reverse order is not required by the queue, but makes the
    // lifetime of dynamically acquired suffix leases easy to reason about.
    for (let i = leases.length - 1; i >= 0; i--) leases[i].release();
  }
}

async function writeVaultBatch(
  app: unknown,
  requests: readonly VaultWriteRequest[],
  collision: VaultCollisionStrategy,
  options: Pick<
    VaultWriteOptions,
    | "expectedRevision"
    | "expectedRevisions"
    | "requireRevision"
    | "createdFolders"
    | "additionalLockPaths"
    | "owner"
    | "beforeWrite"
    | "beforeOverwrite"
    | "afterWrite"
  > = {},
): Promise<VaultWriteResult[]> {
  return withVaultFileWritePlan(app, requests, collision, options, async (planned, vault) => {
    const overwriteItems = planned.filter((item) => item.action === "overwritten");
    if (
      overwriteItems.length > 0
      && typeof vault.modify !== "function"
      && typeof vault.modifyBinary !== "function"
      && typeof vault.modifyBinaryIfRevision !== "function"
      && typeof vault.process !== "function"
    ) {
      throw new Error("Vault modify API is unavailable for this operation");
    }

    // Validate every overwrite before committing the first member of a
    // multi-file batch. The per-file process() callback below checks again
    // atomically, but this preflight prevents ordinary missing/stale tokens
    // on a later item from leaving an avoidable partial package.
    for (const item of overwriteItems) {
      const expected = expectedRevisionForPath(item.path, options);
      if (options.requireRevision && !expected) {
        throw new OperationRevisionRequiredError({ path: item.path });
      }
      const latest = vault.getAbstractFileByPath?.(item.path);
      if (!latest || isVaultFolderLike(latest)) {
        throw new OperationRevisionConflictError({ path: item.path }, expected ?? "", null);
      }
      item.existing = latest;
      let currentBytes: ArrayBuffer | Uint8Array | undefined;
      if (item.bytes != null) {
        currentBytes = await readVaultBinaryForWrite(vault, latest, item.path);
      }
      const currentSource = currentBytes != null
        ? new TextDecoder().decode(currentBytes)
        : await readVaultTextForRevision(vault, latest);
      const currentRevision = currentBytes != null
        ? `sha256:${sha256HexFromBytes(currentBytes)}`
        : currentSource == null ? null : computeVaultRevision(currentSource);
      if (expected && currentRevision !== expected) {
        throw new OperationRevisionConflictError({ path: item.path }, expected, currentRevision);
      }
      assertNonInventoryOutputTarget(vault, item.path, currentSource);
      if (item.bytes != null ? typeof vault.modifyBinaryIfRevision !== "function" : typeof vault.process !== "function") {
        throw new OperationRefusalError(409, "SAFE_OVERWRITE_UNAVAILABLE", item.bytes != null
          ? `This vault does not support safe binary file updates; refusing an unguarded binary overwrite of ${item.path}.`
          : `Cannot safely overwrite ${item.path}: vault.process is unavailable; choose another output path.`);
      }
    }
    // An agent overwrite replaces only what this same route wrote; the CAS below replaces exactly the bytes checked.
    if (options.requireRevision && overwriteItems.length > 0) {
      const records = await readAgentLedger(app);
      for (const item of overwriteItems) {
        try { assertOwnRouteOutput(records, options.owner, item.path, expectedRevisionForPath(item.path, options) ?? null); }
        catch (error) {
          // Missing history, not another writer, can be why the route's own record is absent.
          const missing = await agentLedgerHistoryProblem(app as import("obsidian").App);
          if (missing) throw new OperationRefusalError(503, "AGENT_LEDGER_UNAVAILABLE", `The agent write was not started because the agent ledger is incomplete: ${missing}`);
          throw error;
        }
      }
    }

    await options.beforeWrite?.(planned, vault);

    const completed: VaultWriteResult[] = [];
    for (const item of planned) {
      try {
        if (item.action === "skipped") {
          completed.push({ action: "skipped", path: item.path });
        } else if (item.action === "overwritten") {
          const expected = expectedRevisionForPath(item.path, options);
          if (options.requireRevision && !expected) {
            throw new OperationRevisionRequiredError({ path: item.path });
          }
          const latest = vault.getAbstractFileByPath?.(item.path);
          if (!latest || isVaultFolderLike(latest)) {
            throw new OperationRevisionConflictError({ path: item.path }, expected ?? "", null);
          }
          item.existing = latest;
          let previousText: string | undefined;
          if (item.bytes != null) {
            // Bind the ownership check to the exact bytes the atomic CAS replaces,
            // including native writes that do not require a caller revision.
            const currentBytes = await readVaultBinaryForWrite(vault, latest, item.path);
            const currentRevision: VaultRevision = `sha256:${sha256HexFromBytes(currentBytes)}`;
            if (expected && currentRevision !== expected) {
              throw new OperationRevisionConflictError({ path: item.path }, expected, currentRevision);
            }
            assertNonInventoryOutputTarget(vault, item.path, new TextDecoder().decode(currentBytes));
            const applied = await vault.modifyBinaryIfRevision!(latest, item.bytes, expected ?? currentRevision);
            if (applied === false) {
              const actual = `sha256:${sha256HexFromBytes(await readVaultBinaryForWrite(vault, latest, item.path))}`;
              throw new OperationRevisionConflictError({ path: item.path }, expected ?? currentRevision, actual);
            }
          } else if (typeof vault.process === "function") {
            // Obsidian's process() obtains the latest source and commits the
            // callback result as one vault transaction.  Checking inside the
            // callback closes the external-edit gap that a read() followed by
            // modify() cannot close, while the path lease still serializes
            // in-process writers.
            await vault.process(latest, (currentSource) => {
              options.beforeOverwrite?.();
              const currentRevision = computeVaultRevision(currentSource);
              if (expected && currentRevision !== expected) {
                throw new OperationRevisionConflictError({ path: item.path }, expected, currentRevision);
              }
              assertNonInventoryOutputTarget(vault, item.path, currentSource);
              previousText = currentSource;
              return item.content ?? "";
            });
          } else {
            throw new OperationRefusalError(409, "SAFE_OVERWRITE_UNAVAILABLE", `Cannot safely overwrite ${item.path}: vault.process is unavailable; choose another output path.`);
          }
          const result: VaultWriteResult = { action: "overwritten", path: item.path };
          await options.afterWrite?.(item, result, vault, latest, previousText);
          completed.push(result);
        } else {
          let createdFile: TFile;
          if (item.bytes != null) {
            if (typeof vault.createBinary !== "function") {
              throw new Error(`Vault binary create API is unavailable for ${item.path}`);
            }
            createdFile = await vault.createBinary(item.path, item.bytes);
          } else {
            createdFile = await vault.create!(item.path, item.content ?? "");
          }
          const result: VaultWriteResult = item.action === "renamed"
            ? { action: "renamed", path: item.path, requested: item.requestedPath }
            : { action: "created", path: item.path };
          await options.afterWrite?.(item, result, vault, createdFile);
          completed.push(
            result,
          );
        }
      } catch (error) {
        if (error instanceof OperationRevisionConflictError && completed.length > 0) {
          throw new OperationRevisionConflictError(
            error.target,
            error.expectedRevision,
            error.currentRevision,
            completed.map((result) => ({ path: result.path })),
          );
        }
        if (error instanceof OperationRefusalError && completed.length > 0) {
          throw new VaultBatchWriteError(error, completed, item.requestedPath);
        }
        if (
          isOperationRevisionError(error)
          || error instanceof OperationSourceError
          || error instanceof OperationRefusalError
          || error instanceof CreatedOutputPartialCommitError
          || error instanceof StaleCloningProductError
          || error instanceof OperationPreviewWriteError
          || (error instanceof Error && (error as Error & { code?: unknown }).code === "REVISION_CONFLICT")
          // The bridge refused before the first write because its pending ledger record was not saved; keep its 503 and reason.
          || (completed.length === 0 && error instanceof Error && (error as Error & { code?: unknown }).code === "AGENT_LEDGER_UNAVAILABLE")
        ) {
          throw error;
        }
        throw new VaultBatchWriteError(error, completed, item.requestedPath);
      }
    }
    return completed;
  });
}

function expectedRevisionForPath(
  path: string,
  options: Pick<VaultWriteOptions, "expectedRevision" | "expectedRevisions">,
): VaultRevision | undefined {
  return options.expectedRevisions?.[path] ?? options.expectedRevision;
}

/** Read the complete target note without weakening CAS for test doubles. */
async function readVaultTextForRevision(
  vault: NonNullable<VaultLike["vault"]>,
  file: unknown,
): Promise<string | null> {
  if (typeof vault.read === "function") return vault.read(file);
  if (typeof vault.cachedRead === "function") return vault.cachedRead(file);
  const body = file && typeof file === "object" ? (file as { body?: unknown }).body : undefined;
  return typeof body === "string" ? body : null;
}

/** Read the exact bytes whose ownership the binary CAS must preserve. */
async function readVaultBinaryForWrite(
  vault: NonNullable<VaultLike["vault"]>,
  file: unknown,
  path: string,
): Promise<ArrayBuffer | Uint8Array> {
  if (typeof vault.readBinary !== "function") {
    throw new Error(`Vault binary read API is unavailable for ${path}; refusing an unverified binary overwrite.`);
  }
  const bytes = await vault.readBinary(file);
  if (!(bytes instanceof ArrayBuffer) && !(bytes instanceof Uint8Array)) {
    throw new Error(`Vault returned invalid binary data for ${path}; refusing an unverified binary overwrite.`);
  }
  return bytes;
}

function findUnusedVaultPathExcluding(
  app: unknown,
  desiredPath: string,
  unavailable: ReadonlySet<string>,
): string {
  const vault = (app as VaultLike).vault;
  const occupied = (path: string): boolean => unavailable.has(path) || Boolean(vault?.getAbstractFileByPath?.(path));
  if (!occupied(desiredPath)) return desiredPath;
  const dot = desiredPath.lastIndexOf(".");
  const slash = desiredPath.lastIndexOf("/");
  const hasExtension = dot > slash;
  const stem = hasExtension ? desiredPath.slice(0, dot) : desiredPath;
  const extension = hasExtension ? desiredPath.slice(dot) : "";
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem}-${i}${extension}`;
    if (!occupied(candidate)) return candidate;
  }
  throw new Error(`Unable to find an unused vault path for ${desiredPath}`);
}

function isOperationFile(file: TAbstractFile | null): file is TFile {
  return !!file && "extension" in file && typeof file.extension === "string";
}

function isVaultFolderLike(value: TFile | TFolder): value is TFolder {
  return !!value && typeof value === "object" && "children" in value && Array.isArray(value.children);
}

async function ensureVaultFolder(
  vault: NonNullable<VaultLike["vault"]>,
  folder: string,
  createdFolders?: string[],
): Promise<void> {
  if (!folder || typeof vault.createFolder !== "function") return;
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = vault.getAbstractFileByPath?.(current);
    if (!existing) {
      await vault.createFolder(current);
      if (createdFolders && !createdFolders.includes(current)) createdFolders.push(current);
    } else if (!isVaultFolderLike(existing)) {
      throw new Error(`${current} exists but is not a folder`);
    }
  }
}

function hasAsciiControl(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function normalizeVaultPath(path: string): string {
  const raw = path.trim().replace(/\\/g, "/");
  if (!raw) return "";
  if (
    raw.startsWith("/")
    || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw)
    || hasAsciiControl(raw)
  ) {
    throw new Error("path must be a safe vault-relative path");
  }
  const clean = raw.replace(/\/{2,}/g, "/");
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("path must not contain empty, . or .. segments");
  }
  return clean;
}

function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
}

function safeVaultFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").replace(/\s+/g, " ").trim() || "Operation report";
}

// Summaries can read optional fields across variants. Only the chosen variant can supply its fields.
type ResultKeys<T> = T extends unknown ? keyof T : never;
type ExclusiveResult<T, Keys extends PropertyKey = ResultKeys<T>> =
  T extends unknown ? T & Partial<Record<Exclude<Keys, keyof T>, never>> : never;

/** Construct a built-in implementation only when its descriptor is executed. */
export function getBuiltInOperationImplementation(name: string): Pick<RegisterableOperation<any, any>, "execute" | "summarize"> {
  switch (name) {
    case "reverse-complement":
      return {
      execute: (input) => {
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_OPERATION_SEQUENCE_LENGTH, "sequence");
    return { result: reverseComplement(sequence) };
  }
      } satisfies Pick<RegisterableOperation<{ sequence: string }, { result: string }>, "execute" | "summarize">;
    case "translate-sequence":
      return {
      execute: (input) => {
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_OPERATION_TRANSLATE_SEQUENCE_LENGTH, "sequence");
    const frame1 = input.frame ?? 1;
    if (!Number.isInteger(frame1) || frame1 < 1 || frame1 > 3) {
      throw new Error("frame must be 1, 2, or 3");
    }
    const frame0 = (frame1 - 1) as 0 | 1 | 2;
    const protein = translate(sequence, { frame: frame0 });
    const stopPositions: number[] = [];
    for (let i = 0; i < protein.length; i++) {
      if (protein[i] === "*") stopPositions.push(i);
    }
    return { protein, stopPositions };
  }
      } satisfies Pick<RegisterableOperation<{ sequence: string; frame?: number }, { protein: string; stopPositions: number[] }>, "execute" | "summarize">;
    case "gc-content":
      return {
      execute: (input) => {
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationSequenceLength(sequence, MAX_OPERATION_SEQUENCE_LENGTH, "sequence");
    return {
      gc: gcContent(sequence),
      length: sequence.length,
    };
  }
      } satisfies Pick<RegisterableOperation<{ sequence: string }, { gc: number; length: number }>, "execute" | "summarize">;
    case "restriction-scan":
      return {
      execute: (input) => {
    const sequence = cleanOperationDna(input.sequence, "sequence", { allowIupac: true });
    assertOperationRestrictionBudget(sequence.length);
    const topology = input.topology === "circular" ? "circular" : "linear";
    const sites = findRestrictionSites(sequence, COMMON_ENZYMES, topology);
    if (sites.length > MAX_OPERATION_RESTRICTION_SITE_RESULTS) {
      throw new Error(
        `restriction-scan produced too many sites (${sites.length}; max ${MAX_OPERATION_RESTRICTION_SITE_RESULTS}).`,
      );
    }
    return {
      sites: sites.map((s) => ({
        enzyme: s.enzyme.name,
        position: s.position,
        strand: s.strand,
      })),
    };
  }
      } satisfies Pick<RegisterableOperation<{ sequence: string; topology?: string }, { sites: Array<{ enzyme: string; position: number; strand: number }> }>, "execute" | "summarize">;
    case "crispr-guide-scan":
      return {
        execute: (input) => {
          const sequence = cleanOperationCrisprSequence(input.sequence, "sequence");
          const topology = input.topology === undefined ? "linear" : input.topology;
          try {
            assertOperationSequenceLength(sequence, MAX_OPERATION_SEQUENCE_LENGTH, "sequence");
            const maxResults = optionalBoundedOperationInteger(input.maxResults, "maxResults", 1, MAX_OPERATION_CRISPR_GUIDE_RESULTS) ?? 50;
            const guideLength = optionalBoundedOperationInteger(input.guideLength, "guideLength", 10, 40) ?? 20;
            const profile = input.customPam === undefined ? undefined : makeCustomCas9Profile(input.customPam, guideLength);
            return {
              ...findCrisprGuides(sequence, {
                topology, maxResults, profile, scoringMethod: input.scoringMethod,
                profileId: profile ? undefined : input.profileId,
              }),
              topology,
            };
          } catch (error) {
            throw new OperationRefusalError(422, "CRISPR_GUIDE_INPUT_INVALID", safeErrorMessage(error));
          }
        },
      } satisfies Pick<RegisterableOperation<{
        sequence: string;
        topology?: "linear" | "circular";
        profileId?: string;
        customPam?: string;
        guideLength?: number;
        maxResults?: number;
        scoringMethod?: "local" | "crisprater";
      }, ReturnType<typeof findCrisprGuides> & { topology: "linear" | "circular" }>, "execute" | "summarize">;
    case "quick-align":
      return {
      execute: async (input, _app, context) => {
    if (typeof input.seqA !== "string" || typeof input.seqB !== "string" || !input.seqA || !input.seqB) {
      throw new Error("seqA and seqB are required");
    }
    assertQuickAlignBudget(input.seqA, input.seqB);
    const result = consolidatePairwiseResult(await needlemanWunschYielding(input.seqA, input.seqB, undefined, context?.signal), "global");
    return {
      alignedA: result.alignedA,
      alignedB: result.alignedB,
      identity: result.identity,
      ...(result.ambiguousPositions ? { ambiguousPositions: result.ambiguousPositions } : {}),
      score: result.score,
    };
  }
      } satisfies Pick<RegisterableOperation<{ seqA: string; seqB: string }, { alignedA: string; alignedB: string; identity: number; score: number }>, "execute" | "summarize">;
    case "normalize-doi":
      return {
      execute: (input) => {
    if (typeof input.doi !== "string" || !input.doi.trim()) throw new Error("doi is required");
    return { doi: normalizeDoi(input.doi) };
  }
      } satisfies Pick<RegisterableOperation<{ doi: string }, { doi: string }>, "execute" | "summarize">;
    case "classify-artifact":
      return {
      execute: (input) => {
    if (typeof input.filename !== "string" || !input.filename.trim()) throw new Error("filename is required");
    return classifyArtifact(input.filename, typeof input.mimeType === "string" ? input.mimeType : "");
  }
      } satisfies Pick<RegisterableOperation<{ filename: string; mimeType?: string }, ReturnType<typeof classifyArtifact>>, "execute" | "summarize">;
    case "build-artifact-inbox":
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, "build-artifact-inbox");
    if (!Array.isArray(input.files)) throw new Error("files must be an array");
    if (input.files.length > MAX_RESEARCH_OPERATION_ARTIFACTS) {
      throw new Error(`files has too many entries (${input.files.length}; max ${MAX_RESEARCH_OPERATION_ARTIFACTS}).`);
    }
    const items = buildArtifactInbox(input.files, {
      existingArtifacts: researchArtifactArray(input.existingArtifacts, "existingArtifacts"),
      existingPaths: input.existingPaths,
      existingChecksums: input.existingChecksums,
      includeIgnored: input.includeIgnored,
    });
    return {
      items,
      count: items.length,
      newCount: items.filter((item) => item.status === "new").length,
      registeredCount: items.filter((item) => item.status === "registered").length,
    };
  }
      } satisfies Pick<RegisterableOperation<{ files: ArtifactFileFact[]; existingArtifacts?: ResearchArtifact[]; existingPaths?: string[]; existingChecksums?: string[]; includeIgnored?: boolean }, { items: ReturnType<typeof buildArtifactInbox>; count: number; newCount: number; registeredCount: number }>, "execute" | "summarize">;
    case "build-crossref-work-url":
      return {
      execute: (input) => {
    if (typeof input.doi !== "string" || !input.doi.trim()) throw new Error("doi is required");
    const doi = normalizeDoi(input.doi);
    return { doi, url: buildCrossrefWorkUrl(doi) };
  }
      } satisfies Pick<RegisterableOperation<{ doi: string }, { url: string; doi: string }>, "execute" | "summarize">;
    case "extract-doi-candidates":
      return {
      execute: (input) => {
    if (typeof input.text !== "string" || !input.text.trim()) throw new Error("text is required");
    const dois = extractDoiCandidates(input.text);
    return { dois, first: dois[0] };
  }
      } satisfies Pick<RegisterableOperation<{ text: string }, { dois: string[]; first?: string }>, "execute" | "summarize">;
    case "crossref-work-to-article-note":
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, "crossref-work-to-article-note");
    if (typeof input.work !== "object" || input.work === null || Array.isArray(input.work)) throw new Error("work is required");
    const options = {
      pdfArtifactPath: input.pdfArtifactPath,
      pdfName: input.pdfName,
      createdAt: input.createdAt,
      folder: generatedFolder(app as App, "Research"),
    };
    return {
      object: crossrefWorkToResearchObject(input.work, options),
      note: buildArticleNoteDraft(input.work, options),
    };
  }
      } satisfies Pick<RegisterableOperation<{ work: CrossrefWorkResponse; pdfArtifactPath?: string; pdfName?: string; createdAt?: string }, { object: ReturnType<typeof crossrefWorkToResearchObject>; note: ReturnType<typeof buildArticleNoteDraft> }>, "execute" | "summarize">;
    case "build-research-object-note":
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, "build-research-object-note");
    if (typeof input.object !== "object" || input.object === null || Array.isArray(input.object)) {
      throw new Error("object is required");
    }
    const vault = (app as App | undefined)?.vault;
    const paths = buildVaultPathResolver((vault?.getFiles?.() ?? vault?.getMarkdownFiles?.() ?? []).map(file => file.path));
    return buildResearchObjectNote(input.object, { folder: generatedFolder(app as App, "Research"), resolveReference: value => {
      const path = paths.resolve(value);
      return path === "unresolved" || path === "ambiguous" ? null : path;
    } });
  }
      } satisfies Pick<RegisterableOperation<{ object: ResearchObject }, ReturnType<typeof buildResearchObjectNote>>, "execute" | "summarize">;
    case "build-ro-crate-metadata":
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, "build-ro-crate-metadata");
    if (typeof input.root !== "object" || input.root === null || Array.isArray(input.root)) {
      throw new Error("root is required");
    }
    const includePrivate = input.includePrivate === true;
    if (!includePrivate && isResearchObjectPrivate(input.root)) {
      throw new Error("Root research object is private and excluded. Set includePrivate=true to export it.");
    }
    const objects = researchObjectArray(input.objects ?? [], "objects")
      .filter((object) => includePrivate || !isResearchObjectPrivate(object))
      .map((object) => stripPrivateResearchArtifacts(object, includePrivate));
    const artifacts = researchArtifactArray(input.artifacts, "artifacts")
      .filter((artifact) => includePrivate || !isResearchArtifactPrivate(artifact));
    return {
      roCrate: buildRoCrateJsonLd({
        root: stripPrivateResearchArtifacts(input.root, includePrivate),
        objects,
        artifacts,
        baseId: input.baseId,
        datePublished: input.datePublished,
        // Forward the optional plugin version so caller-issued
        // crates carry the same provenance stamp as the modal-driven path.
        pluginVersion: input.pluginVersion,
        includePrivate,
      }),
    };
  }
      } satisfies Pick<RegisterableOperation<{ root: ResearchObject; objects?: ResearchObject[]; artifacts?: ResearchArtifact[]; baseId?: string; datePublished?: string; pluginVersion?: string; includePrivate?: boolean }, { roCrate: ReturnType<typeof buildRoCrateJsonLd> }>, "execute" | "summarize">;
    case "build-elabftw-csv":
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, "build-elabftw-csv");
    const objects = researchObjectArray(input.objects, "objects");
    return { csv: buildElabftwCsv(objects), count: objects.length };
  }
      } satisfies Pick<RegisterableOperation<{ objects: ResearchObject[] }, { csv: string; count: number }>, "execute" | "summarize">;
    case "build-notebook-export-plan":
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, "build-notebook-export-plan");
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) {
      throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
    }
    if (input.files && !Array.isArray(input.files)) throw new Error("files must be an array");
    if ((input.files?.length ?? 0) > MAX_RESEARCH_OPERATION_ARTIFACTS) {
      throw new Error(`files has too many entries (${input.files?.length}; max ${MAX_RESEARCH_OPERATION_ARTIFACTS}).`);
    }
    const resolveLinkpath = notebookExportLinkpathResolver((app as Record<string, unknown> | null)?.metadataCache);
    return buildNotebookExportPlan({
      root: input.root,
      notes: input.notes,
      files: input.files,
      baseId: input.baseId,
      datePublished: input.datePublished,
      metadataPath: input.metadataPath,
      includePrivate: input.includePrivate,
      resolveLinkpath,
    });
  }
      } satisfies Pick<RegisterableOperation<{ root: ResearchObject | string; notes: NotebookExportNoteFact[]; files?: NotebookExportFileFact[]; baseId?: string; datePublished?: string; metadataPath?: string; includePrivate?: boolean }, ReturnType<typeof buildNotebookExportPlan>>, "execute" | "summarize">;
    case "build-notebook-export-package-plan":
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, "build-notebook-export-package-plan");
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) {
      throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
    }
    if (input.files && !Array.isArray(input.files)) throw new Error("files must be an array");
    if ((input.files?.length ?? 0) > MAX_RESEARCH_OPERATION_ARTIFACTS) {
      throw new Error(`files has too many entries (${input.files?.length}; max ${MAX_RESEARCH_OPERATION_ARTIFACTS}).`);
    }
    const resolveLinkpath = notebookExportLinkpathResolver((app as Record<string, unknown> | null)?.metadataCache);
    const plan = buildNotebookExportPlan({
      root: input.root,
      notes: input.notes,
      files: input.files,
      baseId: input.baseId,
      datePublished: input.datePublished,
      metadataPath: input.metadataPath,
      includePrivate: input.includePrivate,
      resolveLinkpath,
    });
    const packageFolder = input.packageFolder || resolvePackageFolder(app, plan.root.title);
    const bound = input.packageFolder ? plan : bindNotebookExportRootFolderName(plan, { rootFolderName: basenameVaultPath(packageFolder) });
    return buildNotebookExportPackagePlan(bound, {
      packageFolder,
      pandocFriendly: input.pandocFriendly,
      cslLibrary: input.cslLibrary as Record<string, CslJsonEntry> | undefined,
      pandocDefaults: input.pandocDefaults,
      noteContents: input.noteContents,
      includePrivate: input.includePrivate === true,
      knownPrivateReferences: collectNotebookExportPrivateReferences(input.notes, input.files ?? []),
      resolveLinkpath,
    });
  }
      } satisfies Pick<RegisterableOperation<{
    root: ResearchObject | string;
    notes: NotebookExportNoteFact[];
    files?: NotebookExportFileFact[];
    baseId?: string;
    datePublished?: string;
    metadataPath?: string;
    includePrivate?: boolean;
    packageFolder?: string;
    pandocFriendly?: boolean;
    cslLibrary?: Record<string, unknown>;
    pandocDefaults?: Record<string, unknown>;
    noteContents?: Record<string, string>;
  }, ReturnType<typeof buildNotebookExportPackagePlan>>, "execute" | "summarize">;
    case OP_NOTEBOOK_RELATIONSHIP_CANVAS:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_NOTEBOOK_RELATIONSHIP_CANVAS);
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) {
      throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
    }
    return buildNotebookGraphCanvas({
      notes: input.notes,
      selectedPath: input.selectedPath,
      scope: input.scope,
      includeGroupHeaders: input.includeGroupHeaders,
    });
  },
      summarize: ({ result }) => {
    const nodes = result?.summary?.nodeCount ?? 0;
    const edges = result?.summary?.edgeCount ?? 0;
    return `Built notebook relationship Canvas (${nodes} nodes, ${edges} edges)`;
  }
      } satisfies Pick<RegisterableOperation<{ notes: NotebookNoteFact[]; selectedPath?: string; scope?: "all" | "connected-component"; includeGroupHeaders?: boolean }, ReturnType<typeof buildNotebookGraphCanvas>>, "execute" | "summarize">;
    case OP_LINEAGE_CANVAS:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_LINEAGE_CANVAS);
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) {
      throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
    }
    return buildLineageCanvas({
      notes: input.notes,
      includeOrphans: input.includeOrphans,
    });
  },
      summarize: ({ result }) => {
    const nodes = result?.summary?.nodeCount ?? 0;
    const edges = result?.summary?.edgeCount ?? 0;
    return `Built lineage Canvas (${nodes} plasmids, ${edges} edges)`;
  }
      } satisfies Pick<RegisterableOperation<{ notes: LineageCanvasNote[]; includeOrphans?: boolean }, ReturnType<typeof buildLineageCanvas>>, "execute" | "summarize">;
    case OP_BASES_CREATE_OR_UPDATE:
      return {
      execute: async (input, app, context) => {
    assertVaultOutputPath(input.folder ?? "", "folder");
    const files = buildStarterBaseFiles(input.folder);
    const write = operationWriteRequested(input, context);
    // Keep starter views collision-safe just like every other generated
    // output. A caller that explicitly wants to refresh the canonical Base
    // path can still pass overwrite=true.
    const collision: VaultCollisionStrategy = input.overwrite === true ? "overwrite" : "auto-suffix";
    const expectedRevisions = operationOutputRevisionMap(input);
    let written: VaultWriteResult[] = [];
    if (write) {
      const createdFolders: string[] = [];
      const beforeImages = new Map<string, ArrayBuffer | Uint8Array>();
      const requests = files.map((file) => ({ path: file.path, content: file.content }));
      try {
        written = await writeVaultBatch(
          app,
          requests,
          collision,
          {
            expectedRevisions,
            requireRevision: operationRequiresOutputRevision(context),
            owner: OP_BASES_CREATE_OR_UPDATE,
            createdFolders,
            beforeWrite: async (planned) => {
              if (input.overwrite !== true || beforeImages.size > 0) return;
              // writeVaultBatch holds every output lease and has completed
              // revision validation at this point. Capture rollback images
              // here—not before lock acquisition—so compensation can never
              // restore bytes belonging to an intervening writer.
              const overwritePaths = planned
                .filter((item) => item.action === "overwritten")
                .map((item) => item.path);
              const captured = await captureVaultBeforeImages(app, overwritePaths);
              for (const [path, bytes] of captured) beforeImages.set(path, bytes);
            },
          },
        );
      } catch (error) {
        const completed = error instanceof VaultBatchWriteError
          ? error.completed
          : error instanceof OperationRevisionConflictError
            ? error.completedOutputs.map(({ path }) => ({
              action: beforeImages.has(path) ? "overwritten" as const : "created" as const,
              path,
            }))
            : [];
        const rollbackFailures = await rollbackPackageWrites(
          app,
          completed,
          beforeImages,
          expectedVaultWritePayloads(requests, completed),
        );
        const folderRollbackFailures = await deleteCreatedFoldersIfEmpty(app, createdFolders);
        // Nothing the agent asked for is left in the vault, so answer with the refusal, not "committed".
        if (rollbackFailures.length === 0 && folderRollbackFailures.length === 0) context?.confirmRollbackComplete?.();
        if (completed.length === 0) throw error;
        if (error instanceof VaultBatchWriteError && error.cause instanceof OperationRefusalError
          && rollbackFailures.length === 0) throw error.cause;
        const cause = error instanceof Error ? error.message : String(error);
        const rollback = rollbackFailures.length === 0
          ? `Rolled back ${completed.length} completed write${completed.length === 1 ? "" : "s"}.`
          : `Rollback could not restore: ${rollbackFailures.join(", ")}.`;
        throw new Error(`bases_create_or_update failed after a partial batch. ${rollback} Cause: ${cause}`);
      }
    }
    return { files, written };
  },
      summarize: ({ result }) => {
    const planned = result?.files?.length ?? 0;
    const writtenCount = result?.written?.length ?? 0;
    return `Refreshed ${writtenCount}/${planned} starter MolBio Bases view files`;
  }
      } satisfies Pick<RegisterableOperation<{ folder?: string; write?: boolean; overwrite?: boolean; expectedRevisions?: Record<string, string> }, { files: ReturnType<typeof buildStarterBaseFiles>; written: VaultWriteResult[] }>, "execute" | "summarize">;
    case OP_ARTIFACT_REGISTER:
      return {
      execute: async (input, app, context) => {
    assertResearchOperationBudget(input, OP_ARTIFACT_REGISTER);
    if (typeof input.artifact !== "object" || input.artifact === null || Array.isArray(input.artifact)) {
      throw new Error("artifact is required");
    }
    const rawArtifact = input.artifact as ResearchArtifact & {
      /** Optional bounded scan-only sample; never persisted to a note. */
      content?: unknown;
      contentSample?: unknown;
      /** Caller-supplied evidence is never trusted or persisted. */
      scanEvidence?: unknown;
    };
    // `normalizeArtifact()` intentionally preserves known metadata by
    // spreading its input. Strip scan-only payloads before passing the
    // artifact into the research object so a secret sample cannot be echoed
    // into frontmatter, operation output, or activity logs.
    const artifact = { ...rawArtifact } as ResearchArtifact;
    delete (artifact as ResearchArtifact & { content?: unknown }).content;
    delete (artifact as ResearchArtifact & { contentSample?: unknown }).contentSample;
    delete (artifact as ResearchArtifact & { scanEvidence?: unknown }).scanEvidence;
    const sourceCandidates = [artifact.path, artifact.filename]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    for (const candidate of sourceCandidates) {
      const sourcePathReason = artifactSourcePathReason(candidate);
      if (sourcePathReason) {
        throw new Error(`Cannot register artifact: ${sourcePathReason}.`);
      }
    }
    const rawSourcePath = typeof artifact.path === "string"
      ? artifact.path.trim()
      : typeof artifact.filename === "string"
        ? artifact.filename.trim()
        : "";
    if (!rawSourcePath) throw new Error("Cannot register artifact: a vault-relative source path is required.");
    const sourcePath = normalizeVaultPath(rawSourcePath);
    // Validate the destination before resolving the source so malformed
    // absolute/traversal note paths fail deterministically without exposing
    // whether a source file exists.
    const requestedOutputPath = typeof input.notePath === "string"
      ? normalizeVaultPath(assertVaultOutputPath(input.notePath, "notePath"))
      : "";
    const metadataSecretReason = secretArtifactReason({
      path: sourcePath,
      name: typeof artifact.name === "string" ? artifact.name : undefined,
      filename: typeof artifact.filename === "string" ? artifact.filename : undefined,
    });
    if (metadataSecretReason) {
      throw new Error(`Cannot register secret-like artifact: ${metadataSecretReason}.`);
    }
    // The operation is public through the HTTP bridge and MCP.  A caller may
    // provide `content`/`contentSample` as a cheap preflight hint, but those
    // values are never evidence: resolve the vault file and scan the exact
    // bytes that will be represented by the durable artifact record.
    const authoritative = await readAndScanArtifactSource(app, sourcePath, {
      name: typeof artifact.name === "string" ? artifact.name : undefined,
      filename: typeof artifact.filename === "string" ? artifact.filename : undefined,
      mimeType: typeof artifact.mimeType === "string" ? artifact.mimeType : undefined,
    });
    if (artifact.checksum !== undefined) {
      const supplied = normalizeArtifactChecksum(artifact.checksum);
      if (!supplied) {
        throw new Error("Cannot register artifact: supplied checksum must be a SHA-256 checksum.");
      }
      if (supplied !== authoritative.artifact.checksum) {
        throw new Error(
          `Cannot register artifact: supplied checksum does not match authoritative source bytes for ${sourcePath}.`,
        );
      }
    }
    const persistedArtifact: ResearchArtifact = {
      ...artifact,
      ...authoritative.artifact,
      // A caller-facing display name is allowed, but path, filename, kind,
      // MIME type, size, and checksum come from the resolved vault bytes.
      name: typeof artifact.name === "string" && artifact.name.trim()
        ? artifact.name.trim()
        : authoritative.artifact.name,
      path: sourcePath,
      scanEvidence: authoritative.evidence as unknown as Record<string, unknown>,
    };
    const actor = operationActor(context);
    const object: ResearchObject = {
      kind: "artifact",
      title: persistedArtifact.name || sourcePath || "Registered artifact",
      summary: input.summary ?? `Registered artifact ${sourcePath}.`,
      createdAt: input.createdAt,
      source: input.source ?? sourcePath,
      tags: ["artifact", persistedArtifact.kind ?? "data"],
      artifacts: [persistedArtifact],
      metadata: { by: actor },
    };
    const note = buildResearchObjectNote(object, { folder: generatedFolder(app as App, "Research") });
    const destinationPath = note.suggestedPath = requestedOutputPath || normalizeVaultPath(note.suggestedPath);
    assertArtifactSourcePathDiffersFromRecordPath(sourcePath, destinationPath);
    const write = operationWriteRequested(input, context);
    const outputPath = destinationPath;
    // Default to auto-suffix when overwrite isn't explicitly true so
    // re-registering an artifact whose note already exists writes a
    // suffixed variant instead of silently no-op'ing.
    const collision: VaultCollisionStrategy = input.overwrite === true ? "overwrite" : "auto-suffix";
    const expectedRevision = operationOutputRevision(context, input);
    // Agent registration has no private-export consent UI; use the scene refusal contract.
    const privacy = write ? await captureStandaloneExportPrivacy(app as App, [sourcePath]) : null;
    const assertPublicRecord = (path: string) => {
      if (privacy?.isPrivate || privacy?.matches(`${path}\n${note.markdown}`)) {
        throw new OperationRefusalError(422, "PRIVATE_SCENE_REQUIRES_CONSENT",
          "Private artifact registration requires user consent.");
      }
    };
    assertPublicRecord(outputPath);
    let previousOutputBody: string | null = null;
    const written = write
      ? [await upsertVaultText(app, outputPath, note.markdown, {
        collision,
        expectedRevision,
        requireRevision: operationRequiresOutputRevision(context),
        owner: OP_ARTIFACT_REGISTER,
        additionalLockPaths: [sourcePath],
        beforeWrite: async (planned, vault) => {
          // The source and the eventual destination are locked together by
          // the write planner. Re-scan inside that lease so the note cannot
          // be planned from a stale source snapshot.
          const latest = await readAndScanArtifactSource(app, sourcePath, {
            name: typeof artifact.name === "string" ? artifact.name : undefined,
            filename: typeof artifact.filename === "string" ? artifact.filename : undefined,
            mimeType: typeof artifact.mimeType === "string" ? artifact.mimeType : undefined,
          });
          assertArtifactSourceSnapshotUnchanged(authoritative, latest, sourcePath);
          assertPublicRecord(planned.map(item => item.path).join("\n"));
          const target = planned.find((item) => item.action === "overwritten")?.existing;
          const readOutput = vault.read ?? vault.cachedRead;
          if (target && typeof readOutput === "function") {
            previousOutputBody = await readOutput.call(vault, target);
          }
          await privacy?.assertCurrent();
        },
        afterWrite: async (item, _result, vault) => {
          try {
            const latest = await readAndScanArtifactSource(app, sourcePath, {
              name: typeof artifact.name === "string" ? artifact.name : undefined,
              filename: typeof artifact.filename === "string" ? artifact.filename : undefined,
              mimeType: typeof artifact.mimeType === "string" ? artifact.mimeType : undefined,
            });
            assertArtifactSourceSnapshotUnchanged(authoritative, latest, sourcePath);
          } catch (error) {
            try {
              const target = vault.getAbstractFileByPath?.(item.path);
              if (item.action === "overwritten") {
                if (previousOutputBody === null || !target || typeof vault.process !== "function") {
                  throw new Error("destination rollback API is unavailable");
                }
                const writtenRevision = computeVaultRevision(item.content ?? "");
                await vault.process(target, (current) => {
                  if (computeVaultRevision(current) !== writtenRevision) {
                    throw new Error("destination changed during rollback; refusing to overwrite a newer edit");
                  }
                  return previousOutputBody!;
                });
              } else {
                const read = vault.read ?? vault.cachedRead;
                if (!target || typeof vault.delete !== "function" || typeof read !== "function") {
                  throw new Error("destination cleanup API is unavailable");
                }
                const current = await read.call(vault, target);
                if (current !== (item.content ?? "")) {
                  throw new Error("destination changed during cleanup; refusing to delete a newer edit");
                }
                // Roll back only the unchanged destination this operation just created.
                await vault.delete(target);
              }
            } catch (rollbackError) {
              const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
              throw new Error(`${error instanceof Error ? error.message : String(error)} Destination rollback failed: ${rollbackMessage}`);
            }
            // The guarded vault call above already marked this operation as
            // mutated. Once the destination has been restored/deleted under
            // its CAS check, there is no durable mutation left to report to
            // the bridge. Clear that evidence so a successful compensation
            // is returned as an ordinary retry-safe failure rather than a
            // misleading committed-after-postprocessing receipt.
            context?.confirmRollbackComplete?.();
            throw error;
          }
        },
      })]
      : [];
    for (const result of written) {
      await logOperationOutputActivity(
        app,
        "artifact-register",
        result,
        `Registered artifact ${object.title}`,
        context,
        { operationId: OP_ARTIFACT_REGISTER },
      );
    }
    return { object, note, written };
  },
      summarize: ({ result }) => {
    const path = result?.written?.[0]?.path ?? result?.note?.suggestedPath ?? result?.object?.title ?? "artifact";
    return `Registered artifact note (${path})`;
  }
      } satisfies Pick<RegisterableOperation<{ artifact: ResearchArtifact; notePath?: string; write?: boolean; overwrite?: boolean; expectedOutputRevision?: string; createdAt?: string; source?: string; summary?: string }, { object: ResearchObject; note: ReturnType<typeof buildResearchObjectNote>; written: VaultWriteResult[] }>, "execute" | "summarize">;
    case OP_OPERATION_REPORT_CREATE:
      return {
      execute: async (input, app, context) => {
    assertResearchOperationBudget(input, OP_OPERATION_REPORT_CREATE);
    const reportInput = operationReportPayload(input);
    const report = buildOperationReport({
      ...reportInput,
      // Preserve an explicit report-level actor, while bridge/MCP callers
      // inherit the registered execution actor in the durable note.
      by: reportInput.by ?? operationActor(context),
    });
    const path = assertVaultOutputPath(input.path ?? "", "path")
      || `${configuredReportFolder(app as App)}/${safeVaultFileName(report.notebook.title)}.md`;
    const write = operationWriteRequested(input, context);
    // Default to auto-suffix on collision so a re-run produces a new
    // report file (foo-2.md, foo-3.md, …) instead of silently skipping.
    const collision: VaultCollisionStrategy = input.overwrite === true ? "overwrite" : "auto-suffix";
    const expectedRevision = operationOutputRevision(context, input);
    const written = write
      ? [await upsertVaultText(app, path, report.markdown, {
        collision,
        expectedRevision,
        requireRevision: operationRequiresOutputRevision(context),
        owner: OP_OPERATION_REPORT_CREATE,
      })]
      : [];
    for (const result of written) {
      await logOperationOutputActivity(
        app,
        "operation-report-create",
        result,
        `Wrote operation report for ${reportInput.operationName}`,
        context,
        { operationId: OP_OPERATION_REPORT_CREATE },
      );
    }
    return { report, written };
  },
      summarize: ({ input, result }) => {
    const opName = input?.report?.operationName ?? input?.operationName ?? "operation";
    const status = input?.report?.status ?? input?.status ?? "succeeded";
    const artifactCount = Array.isArray(input?.report?.artifacts)
      ? input.report.artifacts.length
      : Array.isArray(input?.artifacts)
      ? input.artifacts.length
      : 0;
    void result;
    return `Wrote operation report for ${opName} (${status}, ${artifactCount} artifacts)`;
  }
      } satisfies Pick<RegisterableOperation<({ report?: OperationReportInput; path?: string; write?: boolean; overwrite?: boolean; expectedOutputRevision?: string } & Partial<OperationReportInput>), { report: ReturnType<typeof buildOperationReport>; written: VaultWriteResult[] }>, "execute" | "summarize">;
    case OP_EXPORT_PACKAGE_MATERIALIZE:
      return {
      execute: async (input, app, context) => {
    assertResearchOperationBudget(input, OP_EXPORT_PACKAGE_MATERIALIZE);
    const result = await materializeNotebookExportPackage(input, app, context);
    // A package is immutable evidence: appending activity metadata to copied
    // Markdown after self-verification invalidates its manifest checksums.
    // Anchor one provenance event on the original root note instead.
    if (result.materialized.length > 0) {
      const rootNeedle = typeof input.root === "string" ? input.root.trim() : "";
      const rootId = result.plan.root.id?.trim() ?? "";
      const rootTitle = result.plan.root.title.trim();
      const rootNote = input.notes.find((note) => (
        (rootNeedle.length > 0 && (
          note.path === rootNeedle
          || note.object.id === rootNeedle
          || note.object.title === rootNeedle
        ))
        || (rootId.length > 0 && note.object.id === rootId)
        || note.object.title === rootTitle
      ));
      const activityAnchorPath = rootNote
        ? resolveExportActivityAnchorPath(rootNote.path, result.packagePlan.packageFolder)
        : null;
      if (activityAnchorPath) {
        await logOperationSourceActivity(
          app,
          activityAnchorPath,
          "export-package",
          `Materialized export package at ${result.packagePlan.packageFolder}`,
          context,
          {
            operationId: OP_EXPORT_PACKAGE_MATERIALIZE,
            packageFolder: result.packagePlan.packageFolder,
            packageEntries: result.packagePlan.entries.length,
          },
        );
      }
    }
    return result;
  },
      summarize: ({ result }) => {
    const entries = result?.packagePlan?.entries?.length ?? 0;
    const written = result?.materialized?.length ?? 0;
    return `Materialized notebook export package (${written}/${entries} entries written)`;
  }
      } satisfies Pick<RegisterableOperation<{
    root: ResearchObject | string;
    notes: NotebookExportNoteFact[];
    files?: NotebookExportFileFact[];
    baseId?: string;
    datePublished?: string;
    metadataPath?: string;
    includePrivate?: boolean;
    packageFolder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedRevisions?: Record<string, string>;
    pandocFriendly?: boolean;
    cslLibrary?: Record<string, unknown>;
    pandocDefaults?: Record<string, unknown>;
    noteContents?: Record<string, string>;
  }, Awaited<ReturnType<typeof materializeNotebookExportPackage>>>, "execute" | "summarize">;
    case "build-notebook-evidence-matrix":
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, "build-notebook-evidence-matrix");
    return buildNotebookEvidenceMatrix(researchObjectArray(input.objects, "objects"));
  }
      } satisfies Pick<RegisterableOperation<{ objects: ResearchObject[] }, ReturnType<typeof buildNotebookEvidenceMatrix>>, "execute" | "summarize">;
    case OP_PPI_NETWORK:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_PPI_NETWORK);
    if (typeof input.query !== "object" || input.query === null || Array.isArray(input.query)) {
      throw new Error("query is required");
    }
    const query = normalizePpiOperationQuery(input.query);
    const mode = input.mode ?? (input.json !== undefined ? "parse" : "url");
    if (mode === "url") {
      return { url: buildStringNetworkUrl(query) };
    }
    if (mode === "parse") {
      if (input.json === undefined) {
        throw new Error("json is required when mode='parse'");
      }
      return parseStringNetworkResponse(input.json, query);
    }
    throw new Error(`mode must be 'url' or 'parse', got ${String(mode)}`);
  },
      summarize: ({ input, result }) => {
    const id = input?.query?.identifier ?? "?";
    if (result?.url) return `Built STRING-DB URL for ${id}`;
    const nodes = result?.nodes?.length ?? 0;
    const edges = result?.edges?.length ?? 0;
    return `Parsed STRING-DB network for ${id} (${nodes} nodes, ${edges} edges)`;
  }
      } satisfies Pick<RegisterableOperation<{ mode?: "url" | "parse"; query: PpiQueryInput; json?: unknown }, ExclusiveResult<{ url: string } | PpiNetwork>>, "execute" | "summarize">;
    case OP_GO_DAG_SLICE:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_GO_DAG_SLICE);
    if (input.mode === "terms-url" || input.mode === "ancestors-url") {
      const ids = goIdArray(input.ids, "ids");
      if (ids.length === 0) throw new Error("ids must contain at least one GO term");
      const segment = encodeURIComponent(ids.join(","));
      const base = "https://www.ebi.ac.uk/QuickGO/services/ontology/go/terms";
      return {
        url: input.mode === "ancestors-url" ? `${base}/${segment}/ancestors` : `${base}/${segment}`,
      };
    }
    if (input.mode === "parse-terms") {
      if (input.json === undefined) throw new Error("json is required when mode='parse-terms'");
      return { terms: parseGoTermResponse(input.json) };
    }
    if (input.mode === "parse-ancestors") {
      if (input.json === undefined) throw new Error("json is required when mode='parse-ancestors'");
      const map = parseGoAncestorResponse(input.json);
      const ancestors: Record<string, string[]> = {};
      for (const [id, anc] of map.entries()) ancestors[id] = anc.slice();
      return { ancestors };
    }
    throw new Error(`mode must be one of terms-url|ancestors-url|parse-terms|parse-ancestors, got ${String(input.mode)}`);
  },
      summarize: ({ input, result }) => {
    const idCount = Array.isArray(input?.ids) ? input.ids.length : 0;
    if (result?.url) return `Built QuickGO URL for ${idCount} GO term${idCount === 1 ? "" : "s"} (${input?.mode})`;
    if (result?.terms) return `Parsed ${result.terms.length} GO terms`;
    if (result?.ancestors) {
      const count = Object.keys(result.ancestors).length;
      return `Parsed ancestors for ${count} GO term${count === 1 ? "" : "s"}`;
    }
    return undefined;
  }
      } satisfies Pick<RegisterableOperation<{
    mode: "terms-url" | "ancestors-url" | "parse-terms" | "parse-ancestors";
    ids?: string[];
    json?: unknown;
  }, ExclusiveResult<{ url: string } | { terms: GoTerm[] } | { ancestors: Record<string, string[]> }>>, "execute" | "summarize">;
    case OP_TAXONOMY_TREE:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_TAXONOMY_TREE);
    if (input.mode === "esearch-url") {
      if (typeof input.name !== "string" || !input.name.trim()) {
        throw new Error("name is required for mode='esearch-url'");
      }
      return { url: buildEsearchUrl(input.name.trim()) };
    }
    if (input.mode === "efetch-url") {
      const ids = numberArray(input.ids, "ids");
      if (ids.length === 0) throw new Error("ids must contain at least one tax id");
      return { url: buildEfetchUrl(ids) };
    }
    if (input.mode === "parse-esearch") {
      if (typeof input.xml !== "string") throw new Error("xml is required for mode='parse-esearch'");
      return { ids: parseEsearchXml(input.xml) };
    }
    if (input.mode === "parse-efetch") {
      if (typeof input.xml !== "string") throw new Error("xml is required for mode='parse-efetch'");
      return { records: parseEfetchTaxonomyXml(input.xml) };
    }
    if (input.mode === "build-tree") {
      if (!Array.isArray(input.records)) throw new Error("records must be an array for mode='build-tree'");
      if (input.records.length > MAX_GRAPH_OPERATION_NODES) {
        throw new Error(`records has too many entries (${input.records.length}; max ${MAX_GRAPH_OPERATION_NODES}).`);
      }
      const baseTree = buildTaxonomyTree(input.records);
      const tree = input.compact === true ? compactTaxonomyTree(baseTree, input.compactOptions ?? {}) : baseTree;
      return { tree };
    }
    throw new Error(`mode must be one of esearch-url|efetch-url|parse-esearch|parse-efetch|build-tree, got ${String(input.mode)}`);
  },
      summarize: ({ input, result }) => {
    if (result?.url) return `Built NCBI taxonomy URL (${input?.mode})`;
    if (result?.ids) return `Parsed ${result.ids.length} NCBI tax IDs`;
    if (result?.records) return `Parsed ${result.records.length} NCBI taxon records`;
    if (result?.tree) {
      const records = Array.isArray(input?.records) ? input.records.length : 0;
      return `Built NCBI taxonomy tree (${records} input records)`;
    }
    return undefined;
  }
      } satisfies Pick<RegisterableOperation<{
    mode: "esearch-url" | "efetch-url" | "parse-esearch" | "parse-efetch" | "build-tree";
    name?: string;
    ids?: number[];
    xml?: string;
    records?: TaxonRecord[];
    compact?: boolean;
    compactOptions?: CompactTaxonomyTreeOptions;
  }, ExclusiveResult<{ url: string } | { ids: number[] } | { records: TaxonRecord[] } | { tree: TaxonomyTree }>>, "execute" | "summarize">;
    case OP_CONSTRUCT_DEPS_GRAPH:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_CONSTRUCT_DEPS_GRAPH);
    if (typeof input.targetPath !== "string" || !input.targetPath.trim()) {
      throw new Error("targetPath is required");
    }
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_GRAPH_OPERATION_NODES) {
      throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_GRAPH_OPERATION_NODES}).`);
    }
    return buildConstructDepGraph({
      targetPath: input.targetPath,
      notes: input.notes,
      maxDepth: input.maxDepth,
    });
  },
      summarize: ({ input, result }) => {
    const nodes = result?.nodes?.length ?? 0;
    const edges = result?.edges?.length ?? 0;
    return `Built construct deps for ${input.targetPath} (${nodes} nodes, ${edges} edges)`;
  }
      } satisfies Pick<RegisterableOperation<{ targetPath: string; notes: ConstructDepNote[]; maxDepth?: number }, ConstructDepGraph>, "execute" | "summarize">;
    case OP_SIMILARITY_GRAPH:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_SIMILARITY_GRAPH);
    if (!Array.isArray(input?.sequences)) throw new Error("sequences must be an array");
    if (input.sequences.length > MAX_GRAPH_OPERATION_SEQUENCES) {
      throw new Error(`sequences has too many entries (${input.sequences.length}; max ${MAX_GRAPH_OPERATION_SEQUENCES}).`);
    }
    if (input.type !== "dna" && input.type !== "protein") {
      throw new Error("type must be 'dna' or 'protein'");
    }
    if (typeof input.threshold !== "number" || !Number.isFinite(input.threshold)) {
      throw new Error("threshold must be a finite number");
    }
    return buildSimilarityGraph(input);
  },
      summarize: ({ input, result }) => {
    const nodes = result?.nodes?.length ?? 0;
    const edges = result?.edges?.length ?? 0;
    const threshold = typeof input?.threshold === "number" ? input.threshold.toFixed(2) : "?";
    return `Computed similarity graph (${nodes} ${input?.type ?? "?"} sequences, ${edges} edges ≥ ${threshold})`;
  }
      } satisfies Pick<RegisterableOperation<SimilarityGraphInput, SimilarityGraph>, "execute" | "summarize">;
    case OP_CODON_CLUSTER_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_CODON_CLUSTER_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.sequences)) throw new Error("sequences must be an array");
    if (input.sequences.length > MAX_CODON_CLUSTER_SEQUENCES) {
      throw new Error(
        `sequences has too many entries (${input.sequences.length}; max ${MAX_CODON_CLUSTER_SEQUENCES}).`,
      );
    }
    if (input.pseudocount !== undefined) {
      if (typeof input.pseudocount !== "number" || !Number.isFinite(input.pseudocount) || input.pseudocount < 0) {
        throw new Error("pseudocount must be a non-negative finite number");
      }
    }
    return clusterByCodonUsage(input);
  },
      summarize: ({ input }) => {
    const seqs = Array.isArray(input?.sequences) ? input.sequences.length : 0;
    return `Built codon-bias dendrogram (${seqs} CDS)`;
  }
      } satisfies Pick<RegisterableOperation<CodonClusteringInput, CodonClusteringResult>, "execute" | "summarize">;
    case OP_RESTRICTION_HEATMAP_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_RESTRICTION_HEATMAP_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.plasmids)) throw new Error("plasmids must be an array");
    if (!Array.isArray(input.enzymes)) throw new Error("enzymes must be an array");
    if (input.plasmids.length > MAX_RESTRICTION_HEATMAP_PLASMIDS) {
      throw new Error(
        `plasmids has too many entries (${input.plasmids.length}; max ${MAX_RESTRICTION_HEATMAP_PLASMIDS}).`,
      );
    }
    if (input.enzymes.length > MAX_RESTRICTION_HEATMAP_ENZYMES) {
      throw new Error(
        `enzymes has too many entries (${input.enzymes.length}; max ${MAX_RESTRICTION_HEATMAP_ENZYMES}).`,
      );
    }
    return buildRestrictionHeatmap(input);
  },
      summarize: ({ input, result }) => {
    const enzymes = result?.enzymes?.length ?? (Array.isArray(input?.enzymes) ? input.enzymes.length : 0);
    const plasmids = result?.plasmids?.length ?? (Array.isArray(input?.plasmids) ? input.plasmids.length : 0);
    return `Built restriction heatmap (${plasmids} plasmids x ${enzymes} enzymes)`;
  }
      } satisfies Pick<RegisterableOperation<RestrictionHeatmapInput, RestrictionHeatmapResult>, "execute" | "summarize">;
    case OP_PROVENANCE_TIMELINE_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_PROVENANCE_TIMELINE_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.events)) throw new Error("events must be an array");
    if (input.events.length > MAX_PROVENANCE_TIMELINE_EVENTS) {
      throw new Error(
        `events has too many entries (${input.events.length}; max ${MAX_PROVENANCE_TIMELINE_EVENTS}).`,
      );
    }
    if (input.targetPath !== undefined && typeof input.targetPath !== "string") {
      throw new Error("targetPath must be a string when provided");
    }
    return buildProvenanceTimeline(input);
  },
      summarize: ({ input, result }) => {
    const events = Array.isArray(input?.events) ? input.events.length : 0;
    const lanes = result?.laneCount ?? 0;
    return `Built provenance timeline (${events} events, ${lanes} lanes)`;
  }
      } satisfies Pick<RegisterableOperation<BuildProvenanceTimelineInput, ProvenanceTimeline>, "execute" | "summarize">;
    case OP_FEATURE_INVENTORY_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_FEATURE_INVENTORY_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.plasmids)) throw new Error("plasmids must be an array");
    if (input.plasmids.length > MAX_FEATURE_INVENTORY_PLASMIDS) {
      throw new Error(
        `plasmids has too many entries (${input.plasmids.length}; max ${MAX_FEATURE_INVENTORY_PLASMIDS}).`,
      );
    }
    return buildFeatureInventory(input);
  },
      summarize: ({ input, result }) => {
    const featureCount = result?.entries?.length ?? 0;
    const plasmidCount = Array.isArray(input?.plasmids) ? input.plasmids.length : 0;
    return `Indexed ${featureCount} feature${featureCount === 1 ? "" : "s"} across ${plasmidCount} plasmid${plasmidCount === 1 ? "" : "s"}`;
  }
      } satisfies Pick<RegisterableOperation<FeatureInventoryInput, FeatureInventoryResult>, "execute" | "summarize">;
    case OP_NOTEBOOK_CONNECTIONS_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_NOTEBOOK_CONNECTIONS_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.targetPath !== "string" || !input.targetPath.trim()) {
      throw new Error("targetPath is required");
    }
    if (input.lineageNotes !== undefined && !Array.isArray(input.lineageNotes)) {
      throw new Error("lineageNotes must be an array when provided");
    }
    if (Array.isArray(input.lineageNotes) && input.lineageNotes.length > MAX_NOTEBOOK_CONNECTIONS_NODES) {
      throw new Error(
        `lineageNotes has too many entries (${input.lineageNotes.length}; max ${MAX_NOTEBOOK_CONNECTIONS_NODES}).`,
      );
    }
    return buildNotebookConnections(input);
  },
      summarize: ({ input, result }) => {
    const nodes = result?.summary?.nodeCount ?? 0;
    const edges = result?.summary?.edgeCount ?? 0;
    return `Built unified connections view for ${input.targetPath} (${nodes} nodes, ${edges} edges)`;
  }
      } satisfies Pick<RegisterableOperation<NotebookConnectionsInput, NotebookConnectionsView>, "execute" | "summarize">;
    case OP_CONNECTIONS_CENTER_BUILD:
      return {
      execute: async (input, app) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.targetPath !== "string" || !input.targetPath.trim()) {
      throw new Error("targetPath is required");
    }
    if (!app) throw new Error("connections_center_build requires a vault-aware app context");
    const a = app as App;
    const facts = await getVaultFacts(a);
    // The shared helper assembles all four sub-graphs including
    // constructDeps. Facts come from the Graph Index cache when available.
    // The similarity slice is threaded through so the
    // Similarity lens populates for MCP/HTTP callers, matching the modal.
    const includeSimilarity = input.includeSimilarity !== false;
    const similarity = includeSimilarity
      ? await loadSimilaritySliceForOp(a, input.targetPath)
      : undefined;
    return buildConnectionsViewFromVaultFacts(facts, input.targetPath, input.maxDepth, similarity);
  },
      summarize: ({ input, result }) => {
    const nodes = result?.summary?.nodeCount ?? 0;
    const edges = result?.summary?.edgeCount ?? 0;
    const lenses = result?.summary?.populatedLenses?.length ?? 0;
    return `Built vault-backed connections view for ${input.targetPath} (${nodes} nodes, ${edges} edges, ${lenses} lenses populated)`;
  }
      } satisfies Pick<RegisterableOperation<{ targetPath: string; maxDepth?: number; includeSimilarity?: boolean }, NotebookConnectionsView>, "execute" | "summarize">;
    case OP_GRAPH_NEIGHBORS:
      return {
      execute: async (input, app) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.path !== "string" || !input.path.trim()) throw new Error("path is required");
    if (!app) throw new Error("graph_neighbors requires a vault-aware app context");
    const a = app as App;
    const facts = await getVaultFacts(a); // via index
    // shared helper threads constructDeps through.
    // similarity slice now optionally threads through.
    const includeSimilarity = input.includeSimilarity !== false;
    const similarity = includeSimilarity
      ? await loadSimilaritySliceForOp(a, input.path)
      : undefined;
    const view = buildConnectionsViewFromVaultFacts(facts, input.path, input.depth ?? 2, similarity);
    const idToPath = new Map<string, string>();
    for (const n of view.nodes) idToPath.set(n.id, n.path);
    const citations = view.edges
      .filter((e) => e.evidence)
      .map((e) => ({
        fromPath: idToPath.get(e.fromId) ?? e.fromId,
        toPath: idToPath.get(e.toId) ?? e.toId,
        relation: e.relation,
        sourceFile: e.evidence?.sourceFile,
        frontmatterKey: e.evidence?.frontmatterKey,
      }));
    return {
      target: input.path,
      nodes: view.nodes.map((n) => ({
        id: n.id,
        path: n.path,
        title: n.title,
        role: n.role,
        depth: n.depth,
        sources: [...n.sources],
      })),
      edges: view.edges.map((e) => ({
        fromId: e.fromId,
        toId: e.toId,
        relation: e.relation,
        source: e.source,
        evidence: e.evidence,
      })),
      citations,
    };
  },
      summarize: ({ input, result }) => {
    const nc = result?.nodes?.length ?? 0;
    const ec = result?.edges?.length ?? 0;
    return `Neighbors of ${input.path}: ${nc} nodes, ${ec} edges`;
  }
      } satisfies Pick<RegisterableOperation<{ path: string; depth?: number; includeSimilarity?: boolean }, {
    target: string;
    nodes: Array<{ id: string; path: string; title: string; role: string; depth: number; sources: string[] }>;
    edges: Array<{
      fromId: string;
      toId: string;
      relation: string;
      source: string;
      evidence?: { sourceFile: string; frontmatterKey?: string; timestamp?: string; actor?: string };
    }>;
    citations: Array<{ fromPath: string; toPath: string; relation: string; sourceFile?: string; frontmatterKey?: string }>;
  }>, "execute" | "summarize">;
    case OP_SHORTEST_PATH:
      return {
      execute: async (input, app) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.from !== "string" || !input.from.trim()) throw new Error("from is required");
    if (typeof input.to !== "string" || !input.to.trim()) throw new Error("to is required");
    if (!app) throw new Error("shortest_path requires a vault-aware app context");
    const a = app as App;
    const facts = await getVaultFacts(a); // via index
    // shared helper threads constructDeps through. Wide-radius
    // (depth 50) effectively unbounded for typical vaults (~100 nodes).
    // similarity slice now optionally threads through.
    const includeSimilarity = input.includeSimilarity !== false;
    const similarity = includeSimilarity
      ? await loadSimilaritySliceForOp(a, input.from)
      : undefined;
    const view = buildConnectionsViewFromVaultFacts(facts, input.from, 50, similarity);
    const idByPath = new Map<string, string>();
    const pathById = new Map<string, string>();
    for (const n of view.nodes) {
      idByPath.set(n.path, n.id);
      pathById.set(n.id, n.path);
    }
    const fromId = idByPath.get(input.from);
    const toId = idByPath.get(input.to);
    if (!fromId || !toId) {
      return { from: input.from, to: input.to, path: [], edges: [], found: false };
    }
    // Adjacency map (undirected) + edge lookup
    const adj = new Map<string, Set<string>>();
    const edgeBetween = new Map<string, ConnectionsEdge>();
    for (const e of view.edges) {
      if (!adj.has(e.fromId)) adj.set(e.fromId, new Set());
      if (!adj.has(e.toId)) adj.set(e.toId, new Set());
      adj.get(e.fromId)!.add(e.toId);
      adj.get(e.toId)!.add(e.fromId);
      edgeBetween.set(`${e.fromId}|${e.toId}`, e);
    }
    // BFS
    const parent = new Map<string, string>();
    const queue: string[] = [fromId];
    const visited = new Set<string>([fromId]);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      if (cur === toId) break;
      for (const next of adj.get(cur) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        parent.set(next, cur);
        queue.push(next);
      }
    }
    if (!visited.has(toId)) {
      return { from: input.from, to: input.to, path: [], edges: [], found: false };
    }
    // Reconstruct path
    const chainIds: string[] = [];
    for (let cur: string | undefined = toId; cur != null; cur = parent.get(cur)) chainIds.unshift(cur);
    const chainPaths = chainIds.map((id) => pathById.get(id) ?? id);
    const chainEdges: ConnectionsEdge[] = [];
    for (let i = 0; i < chainIds.length - 1; i++) {
      const a = chainIds[i];
      const b = chainIds[i + 1];
      const e = edgeBetween.get(`${a}|${b}`) ?? edgeBetween.get(`${b}|${a}`);
      if (e) chainEdges.push(e);
    }
    return {
      from: input.from,
      to: input.to,
      path: chainPaths,
      edges: chainEdges,
      found: true,
    };
  },
      summarize: ({ input, result }) => {
    const r = result;
    if (!r?.found) return `No path from ${input.from} to ${input.to}`;
    return `Path from ${input.from} to ${input.to}: ${r.path.length} nodes / ${r.edges.length} edges`;
  }
      } satisfies Pick<RegisterableOperation<{ from: string; to: string; includeSimilarity?: boolean }, {
    from: string;
    to: string;
    path: string[];
    edges: ConnectionsEdge[];
    found: boolean;
  }>, "execute" | "summarize">;
    case OP_CONTEXT_PACK:
      return {
      execute: async (input, app) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.path !== "string" || !input.path.trim()) throw new Error("path is required");
    if (!app) throw new Error("context_pack requires a vault-aware app context");
    const a = app as App;
    const facts = await getVaultFacts(a);
    const similarity = input.includeSimilarity !== false
      ? await loadSimilaritySliceForOp(a, input.path)
      : undefined;
    const view = buildConnectionsViewFromVaultFacts(facts, input.path, input.depth ?? 2, similarity);
    // Recheck sources that enter this pack; unrelated notes use the metadata
    // cache so a warm pack does not reread the entire vault.
    const nearby = new Set([input.path, ...view.nodes.filter(n => n.depth >= 0).map(n => n.path)]);
    const sources = new Map<string, string>();
    const frontmatter = new Map<string, Record<string, unknown> | undefined>();
    const file = a.vault.getAbstractFileByPath(input.path);
    const focalSource = isOperationFile(file) ? await a.vault.cachedRead(file) : "";
    sources.set(input.path, focalSource);
    const focalFm: Record<string, unknown> | undefined = parseSourceFrontmatter(focalSource).frontmatter
      ?? (isOperationFile(file) ? a.metadataCache.getFileCache(file)?.frontmatter : undefined);
    const inventoryStocks = [focalFm?.["inventory-stocks"] ?? focalFm?.inventoryStocks ?? focalFm?.inventory_stocks ?? []]
      .flat().filter((value): value is string => typeof value === "string");
    for (const stock of inventoryStocks) {
      const link = stock.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
      const target = a.vault.getAbstractFileByPath(link) ?? a.vault.getAbstractFileByPath(`${link}.md`)
        ?? a.metadataCache.getFirstLinkpathDest?.(link, input.path);
      if (target) nearby.add(target.path);
    }
    const privatePaths = new Set<string>();
    const references: import("./notebook-export-privacy").NotebookExportPrivateReference[] = [];
    for (const candidate of a.vault.getFiles()) {
      if (candidate.extension !== "md") continue;
      const cache = a.metadataCache.getFileCache(candidate);
      const cached = cache?.frontmatter;
      let fm = cached, source: string | undefined, malformed = false;
      if (nearby.has(candidate.path) || !cache) {
        source = sources.get(candidate.path) ?? await a.vault.cachedRead(candidate);
        sources.set(candidate.path, source);
        const parsed = parseSourceFrontmatter(source);
        fm = parsed.frontmatter ?? cached;
        malformed = parsed.present && !parsed.frontmatter;
      }
      frontmatter.set(candidate.path, fm);
      if (!malformed && !isResearchFrontmatterPrivate(fm) && !(fm !== cached && isResearchFrontmatterPrivate(cached))
        && !hasPrivateCachedInlineTags(a, candidate)
        && !(source && (hasInlinePrivateTagInMarkdown(source) || isResearchFrontmatterPrivate(extractLightweightExportFrontmatter(source))))) {
        continue;
      }
      const content = source ?? `---\n${JSON.stringify(fm ?? {})}\n---\n`;
      privatePaths.add(candidate.path);
      for (const metadata of fm === cached ? [fm] : [fm, cached]) {
        references.push({ path: candidate.path, privateText: content,
          id: readMolBioId(metadata) ?? undefined,
          title: typeof metadata?.title === "string" ? metadata.title : undefined,
          aliases: [candidate.path, ...MOLBIO_ID_FIELDS.map(key => molbioIdValue(metadata?.[key])), metadata?.name, metadata?.alias, metadata?.aliases].flat()
            .filter((value): value is string => typeof value === "string" && !!value.trim()),
        });
      }
    }
    if (privatePaths.has(input.path)) throw new Error("This note is private and cannot be included in a context pack.");
    // Reuse Share's prepared references and matches only while every captured
    // private identity and public whitelist input is unchanged.
    let privacy = contextPackPrivacy.get(a);
    const referenceKey = JSON.stringify([input.path, references]);
    const hasSequences = privacy?.referenceKey === referenceKey ? privacy.hasSequences
      : notebookExportPrivateReferencesHaveSequences(collectNotebookExportPrivateReferences([], [], references));
    const publicNotes = hasSequences ? [...frontmatter].filter(([path]) => !privatePaths.has(path))
      .map(([path, fm]) => ({ path, content: sources.get(path), frontmatter: sources.has(path) ? undefined : fm })) : [];
    const key = hasSequences ? JSON.stringify([referenceKey, publicNotes]) : referenceKey;
    if (privacy?.key !== key) {
      const privateReferences = collectNotebookExportPrivateReferences([], [], references);
      const whitelist = await buildNotebookExportPublicSequenceWhitelistAsync(BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
        publicNotes.map(note => ({ path: note.path, content: note.content ?? `---\n${JSON.stringify(note.frontmatter ?? {})}\n---\n` })),
        privateReferences.map(ref => ref.privateText ?? ""));
      for (const ref of privateReferences) {
        ref.publicIdentityWhitelist = BUILT_IN_PUBLIC_REFERENCE_NAMES;
        ref.publicSequenceWhitelist = whitelist;
      }
      privacy = { key, referenceKey, hasSequences, references: privateReferences, matches: new Map(), cleaned: new Map() };
      contextPackPrivacy.set(a, privacy);
    }
    const containsPrivate = (value: unknown): boolean => {
      if (typeof value === "string" || typeof value === "number") {
        const text = String(value);
        let match = privacy.matches.get(text);
        if (match === undefined) {
          match = findNotebookExportPlainTextOccurrences(text, input.path, privacy.references).length > 0;
          privacy.matches.set(text, match);
        }
        return match;
      }
      if (Array.isArray(value)) return value.some(containsPrivate);
      return !!value && typeof value === "object" && Object.entries(value).some(([key, child]) => containsPrivate(key) || containsPrivate(child));
    };
    const cleanPrivate = (value: unknown): unknown => {
      const json = JSON.stringify(value);
      if (json === undefined) return undefined;
      if (!privacy.cleaned.has(json)) privacy.cleaned.set(json, JSON.stringify(JSON.parse(json, (key, entry: unknown): unknown =>
        containsPrivate(key) || ((typeof entry === "string" || typeof entry === "number") && containsPrivate(entry))
          ? undefined : Array.isArray(entry) ? entry.filter(value => value !== undefined) : entry)));
      const clean = privacy.cleaned.get(json);
      return clean === undefined ? undefined : JSON.parse(clean);
    };
    // Redaction may remove any property. Only expose the container shapes the summary relies on.
    const cleanList = (values: readonly unknown[]): unknown[] => {
      const cleaned = cleanPrivate(values);
      if (!Array.isArray(cleaned)) throw new Error("Invalid context pack list after privacy checks.");
      return cleaned;
    };
    const omittedPaths = new Set(view.nodes.filter(n => privatePaths.has(n.path)).map(n => n.path));
    const privateIds = new Set(view.nodes.filter(n => privatePaths.has(n.path)).map(n => n.id));
    view.nodes = view.nodes.filter(n => !privatePaths.has(n.path));
    view.edges = view.edges.filter(e => !privateIds.has(e.fromId) && !privateIds.has(e.toId) && !containsPrivate(e));
    const fm = frontmatter.get(input.path) ?? null;
    const idToPath = new Map<string, string>();
    for (const n of view.nodes) idToPath.set(n.id, n.path);
    const citations = view.edges
      .filter((e) => e.evidence)
      .map((e) => ({
        fromPath: idToPath.get(e.fromId) ?? e.fromId,
        toPath: idToPath.get(e.toId) ?? e.toId,
        relation: e.relation,
        sourceFile: e.evidence?.sourceFile,
        frontmatterKey: e.evidence?.frontmatterKey,
      }));
    // graphPaths: BFS from target to each depth-1 neighbor.
    // Reuses the same combined graph the view already built (no second
    // collectVaultFacts pass). For each direct neighbor we walk up
    // through parent edges (shortest path inside the combined edge set).
    const adj = new Map<string, Set<string>>();
    const edgeBetween = new Map<string, { relation: string; source: string }>();
    for (const e of view.edges) {
      if (!adj.has(e.fromId)) adj.set(e.fromId, new Set());
      if (!adj.has(e.toId)) adj.set(e.toId, new Set());
      adj.get(e.fromId)!.add(e.toId);
      adj.get(e.toId)!.add(e.fromId);
      edgeBetween.set(`${e.fromId}|${e.toId}`, { relation: e.relation, source: e.source });
      edgeBetween.set(`${e.toId}|${e.fromId}`, { relation: e.relation, source: e.source });
    }
    const targetNode = view.nodes.find((n) => n.path === input.path);
    const graphPaths: Array<{ to: string; path: string[]; relations: string[] }> = [];
    if (targetNode) {
      const targetId = targetNode.id;
      const directNeighbors = view.nodes.filter((n) => n.depth === 1).map((n) => n.id);
      for (const neighborId of directNeighbors.slice(0, 20)) {
        // Simple BFS shortest path
        const parent = new Map<string, string>();
        const queue: string[] = [targetId];
        const visited = new Set<string>([targetId]);
        let head = 0;
        while (head < queue.length) {
          const cur = queue[head++];
          if (cur === neighborId) break;
          for (const next of adj.get(cur) ?? []) {
            if (visited.has(next)) continue;
            visited.add(next);
            parent.set(next, cur);
            queue.push(next);
          }
        }
        if (!visited.has(neighborId)) continue;
        const chainIds: string[] = [];
        for (let cur: string | undefined = neighborId; cur != null; cur = parent.get(cur)) chainIds.unshift(cur);
        const chainPaths = chainIds.map((id) => idToPath.get(id) ?? id);
        const chainRelations: string[] = [];
        for (let i = 0; i < chainIds.length - 1; i++) {
          const rel = edgeBetween.get(`${chainIds[i]}|${chainIds[i + 1]}`);
          if (rel) chainRelations.push(rel.relation);
        }
        graphPaths.push({
          to: chainPaths[chainPaths.length - 1],
          path: chainPaths,
          relations: chainRelations,
        });
      }
    }

    // primer binding positions. If the target is a plasmid
    // with a parseable sequence, scan every linked primer (via the
    // notebook-graph "primer" edges in the view) for binding sites on
    // either strand. Returns full coords, not just yes/no.
    const primerBindingPositions: Array<{
      primer: string;
      sequence: string;
      matches: Array<{ start: number; strand: "+" | "-" }>;
      targetPlasmidPath: string | null;
    }> = [];
    if (fm?.["molbio-kind"] === "plasmid" && isOperationFile(file)) {
      try {
        const body = sources.get(input.path) ?? await a.vault.cachedRead(file);
        let block = "";
        try {
          block = extractPlasmidBlockBody(body);
        } catch {
          // A frontmatter-classified note may briefly lack a parseable block;
          // preserve the operation's existing empty-result behavior.
        }
        const seqMatch = block.match(/sequence:\s*\|\s*\n([\s\S]*?)(?:\n\w[\w-]*:|$)/);
        const plasmidSeq = (seqMatch?.[1] ?? "")
          .split(/\n+/)
          .map((line) => line.trim().toUpperCase().replace(/[^ACGTN]/g, ""))
          .join("");
        if (plasmidSeq.length > 0) {
          // Pull primer paths from view edges whose source includes
          // "primer" or whose target is a primer note.
          const primerPaths = new Set<string>();
          for (const e of view.edges) {
            if (e.relation === "primer" || e.relation === "primer-of") {
              const toPath = idToPath.get(e.toId);
              const fromPath = idToPath.get(e.fromId);
              if (toPath && toPath !== input.path) primerPaths.add(toPath);
              if (fromPath && fromPath !== input.path) primerPaths.add(fromPath);
            }
          }
          for (const primerPath of primerPaths) {
            const primerFile = a.vault.getAbstractFileByPath(primerPath);
            if (!primerFile || !("extension" in primerFile)) continue;
            const pfm = frontmatter.get(primerPath);
            if (!pfm || pfm["molbio-kind"] !== "primer") continue;
            const seqRaw = pfm.sequence;
            if (typeof seqRaw !== "string") continue;
            const primerSeq = seqRaw.trim().toUpperCase().replace(/[^ACGTN]/g, "");
            if (primerSeq.length < 8) continue;
            const haystack = plasmidSeq + plasmidSeq.slice(0, Math.max(0, primerSeq.length - 1));
            const matches: Array<{ start: number; strand: "+" | "-" }> = [];
            // Forward strand
            let idx = haystack.indexOf(primerSeq);
            while (idx !== -1) {
              matches.push({ start: (idx % plasmidSeq.length) + 1, strand: "+" });
              idx = haystack.indexOf(primerSeq, idx + 1);
            }
            // Reverse complement
            const rcMap: Record<string, string> = { A: "T", T: "A", C: "G", G: "C", N: "N" };
            let rc = "";
            for (let i = primerSeq.length - 1; i >= 0; i--) rc += rcMap[primerSeq[i]] ?? "N";
            idx = haystack.indexOf(rc);
            while (idx !== -1) {
              matches.push({ start: (idx % plasmidSeq.length) + 1, strand: "-" });
              idx = haystack.indexOf(rc, idx + 1);
            }
            primerBindingPositions.push({
              primer: primerPath,
              sequence: primerSeq,
              matches,
              targetPlasmidPath: input.path,
            });
          }
        }
      } catch {
        // Best-effort; absence of primer-binding info doesn't kill the pack.
      }
    }

    // inventoryStatus: rich projection per linked stock.
    const inventoryStatus: Array<{
      stockPath: string;
      resolved: boolean;
      kind?: unknown;
      status?: unknown;
      location?: unknown;
      amount?: unknown;
      concentration?: unknown;
    }> = [];
    // Perf: the basename fallback below lists the whole vault. Hoisted and
    // lazy so the enumeration runs at most once (and only when a direct
    // path lookup actually misses) instead of once per unresolved stock ref.
    // The loop body is synchronous, so one snapshot cannot go stale mid-loop.
    let stockVaultListing: TFile[] | null = null;
    for (const stockRef of inventoryStocks) {
      const cleaned = stockRef.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
      // Try resolution by path, basename, or molbio-id
      let stockFile = a.vault.getAbstractFileByPath(cleaned);
      if (!stockFile) stockFile = a.vault.getAbstractFileByPath(`${cleaned}.md`);
      if (!stockFile) {
        // Basename lookup
        if (!stockVaultListing) stockVaultListing = a.vault.getMarkdownFiles();
        const byName = stockVaultListing.find((f) => f.basename === cleaned.replace(/\.md$/i, ""));
        if (byName) stockFile = byName;
      }
      if (stockFile && privatePaths.has(stockFile.path)) { omittedPaths.add(stockFile.path); continue; }
      if (containsPrivate(stockRef)) continue;
      if (!stockFile || !("extension" in stockFile)) {
        inventoryStatus.push({ stockPath: cleaned, resolved: false });
        continue;
      }
      const sfm = frontmatter.get(stockFile.path);
      inventoryStatus.push({
        stockPath: stockFile.path,
        resolved: true,
        kind: sfm?.kind ?? sfm?.["molbio-kind"],
        status: sfm?.status,
        location: sfm?.location,
        amount: sfm?.amount,
        concentration: sfm?.concentration,
      });
    }

    // adjacentConflicts: slice find_conflicts to entries
    // touching the target path. Cheap: find_conflicts already runs
    // vault-wide; we just filter the result.
    const adjacentConflicts: Pick<FindConflictsResult,
      "missingParents" | "brokenInventoryLinks" | "unbindingPrimers" | "featureOutOfBounds"> = {
      missingParents: [],
      brokenInventoryLinks: [],
      unbindingPrimers: [],
      featureOutOfBounds: [],
    };
    try {
      // Use `conflictsIndex` directly instead of dispatching the
      // find_conflicts operation. Cached + file-event invalidated, so the
      // 2nd context_pack call within the same idle window hits the cache.
      // Bypasses the registry round-trip too.
      {
        const c = await conflictsIndex.getOrInit(app as App);
        const target = input.path;
        // Match either by exact path or by basename (some conflict entries
        // store just the basename).
        const targetBasename = target.split("/").pop()!.replace(/\.md$/i, "");
        const touchesTarget = (s: string): boolean =>
          s === target || s === targetBasename || s === `${targetBasename}.md`;
        adjacentConflicts.missingParents = (c.missingParents ?? []).filter(
          (e) => touchesTarget(e.note) || touchesTarget(e.missingParent),
        );
        adjacentConflicts.brokenInventoryLinks = (c.brokenInventoryLinks ?? []).filter(
          (e) => touchesTarget(e.plasmid),
        );
        adjacentConflicts.unbindingPrimers = (c.unbindingPrimers ?? []).filter(
          (e) => touchesTarget(e.primer) || touchesTarget(e.targetPlasmid),
        );
        adjacentConflicts.featureOutOfBounds = (c.featureOutOfBounds ?? []).filter(
          (e) => touchesTarget(e.plasmid),
        );
      }
    } catch {
      // find_conflicts unavailable; leave the slices empty.
    }

    const target = cleanPrivate(input.path);
    const visibleFrontmatter = cleanPrivate([...privatePaths].reduce<unknown>((value, path) =>
      omitNotebookExportPrivateReferenceFromValue(value, input.path, path, notebookExportLinkpathResolver(a.metadataCache)), fm));
    const visibleConflicts = cleanPrivate(adjacentConflicts);
    return {
      target: typeof target === "string" ? target : "",
      frontmatter: isOperationRecord(visibleFrontmatter) ? visibleFrontmatter : null,
      privateNotesOmitted: omittedPaths.size,
      neighbors: {
        nodes: cleanList(view.nodes.map(n => ({ id: n.id, path: n.path, title: n.title, role: n.role, depth: n.depth }))),
        edges: view.edges.map((e) => ({
          fromId: e.fromId,
          toId: e.toId,
          relation: e.relation,
          source: e.source,
        })),
      },
      citations,
      inventoryStocks: cleanList(inventoryStocks),
      graphPaths: cleanList(graphPaths),
      primerBindingPositions: cleanList(primerBindingPositions),
      inventoryStatus: cleanList(inventoryStatus),
      adjacentConflicts: isOperationRecord(visibleConflicts) ? visibleConflicts : {},
    };
  },
      summarize: ({ input, result }) => {
    const r = result;
    const conflictTotal = Object.values(r?.adjacentConflicts ?? {})
      .reduce<number>((total, list) => total + (Array.isArray(list) ? list.length : 0), 0);
    return (
      `Context pack for ${input.path}: ${r?.neighbors?.nodes?.length ?? 0} neighbors, `
      + `${r?.graphPaths?.length ?? 0} paths, ${r?.citations?.length ?? 0} citations, `
      + `${r?.primerBindingPositions?.length ?? 0} primer scans, `
      + `${r?.inventoryStatus?.length ?? 0} stocks, ${conflictTotal} adjacent conflicts, `
      + `${r?.privateNotesOmitted ?? 0} private ${r?.privateNotesOmitted === 1 ? "note" : "notes"} left out`
    );
  }
      } satisfies Pick<RegisterableOperation<{ path: string; depth?: number; includeSimilarity?: boolean }, {
    target: string;
    frontmatter: Record<string, unknown> | null;
    privateNotesOmitted: number;
    neighbors: { nodes: unknown[]; edges: Array<Pick<ConnectionsEdge, "fromId" | "toId" | "relation" | "source">> };
    citations: Array<{ fromPath: string; toPath: string; relation: string; sourceFile?: string; frontmatterKey?: string }>;
    inventoryStocks: unknown[];
    graphPaths: unknown[];
    primerBindingPositions: unknown[];
    inventoryStatus: unknown[];
    adjacentConflicts: Record<string, unknown>;
  }>, "execute" | "summarize">;
    case OP_FIND_CONFLICTS:
      return {
      execute: async (_input, app) => {
    if (!app) throw new Error("find_conflicts requires a vault-aware app context");
    // route through the cached `conflictsIndex` so a
    // 2nd call within the same idle window hits the cache. Falls back to
    // `computeConflicts(app)` automatically inside the index if it isn't
    // initialized (e.g. from a test driver).
    return conflictsIndex.getOrInit(app as App);
  },
      summarize: ({ result }) => {
    const r = result;
    return (
      `find_conflicts: ${r?.missingParents?.length ?? 0} missing parents, `
      + `${r?.brokenInventoryLinks?.length ?? 0} broken inventory, `
      + `${r?.unbindingPrimers?.length ?? 0} non-binding primers, `
      + `${r?.featureOutOfBounds?.length ?? 0} out-of-bounds features`
    );
  }
      } satisfies Pick<RegisterableOperation<Record<string, never>, FindConflictsResult>, "execute" | "summarize">;
    case OP_GRAPH_RAG_LITE:
      return {
      execute: async (input, app) => {
    if (!app) throw new Error("graph_rag_lite requires a vault-aware app context");
    return buildGraphRagLite(app as App, {
      mode: input.mode,
      path: input.path,
      depth: input.depth,
      limit: input.limit,
    });
  },
      summarize: ({ input, result }) => {
    const r = result;
    return `graph_rag_lite[${input.mode}]${input.path ? ` ${input.path}` : ""}: ${r?.summary ?? "(no summary)"}`;
  }
      } satisfies Pick<RegisterableOperation<GraphRagLiteInput, Awaited<ReturnType<typeof buildGraphRagLite>>>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_CATALOG:
      return {
      execute: () => goldenGateCatalog(),
      summarize: ({ result }) => {
    const r = result;
    return `Golden Gate catalog: ${r.enzymes.length} Type IIS enzymes`;
  }
      } satisfies Pick<RegisterableOperation<Record<string, never>, GoldenGateCatalogResult>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_VALIDATE:
      return {
      execute: (input) => {
    const parts = normalizeGoldenGateOperationParts(input.parts, "parts", { required: true });
    return validateGoldenGateParts(parts, {
      enzyme: input.enzyme,
      overhangLength: input.overhangLength,
      circular: input.circular,
    });
  },
      summarize: ({ result }) => {
    const r = result;
    return `Golden Gate validate: ${r.ok ? "ok" : "failed"} (${r.partCount} parts, ${r.issues.length} issue${r.issues.length === 1 ? "" : "s"})`;
  }
      } satisfies Pick<RegisterableOperation<{ parts: GoldenGateAssemblyInput["parts"]; enzyme?: string; overhangLength?: number; circular?: boolean }, GoldenGateValidationResult>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_ASSEMBLE:
      return {
      execute: (input) => {
    const assembly = assembleGoldenGate(normalizeGoldenGateAssemblyOperationInput(input));
    // The engine keeps a hypothetical construct for recovery diagnostics.
    // Public previews must not expose it as a physical assembly product.
    return assembly.ok ? assembly : {
      ...assembly, plasmid: undefined, predictedConstruct: undefined, graph: undefined,
    };
  },
      summarize: ({ result }) => {
    const r = result as ReturnType<typeof assembleGoldenGate>;
    return `Golden Gate assemble: ${r.ok ? `${r.plasmid?.length ?? 0} bp` : r.error ?? "failed"}`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGateAssemblyInput, GoldenGateAssemblyPreview>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_PLAN_OVERVIEW:
      return {
      execute: (input) => {
    const overview = buildGoldenGatePlanOverview({
    ...input,
    parts: normalizeGoldenGatePlanOverviewOperationParts(input.parts),
    });
    if (overview.ok) return overview;
    const { construct: _construct, graph: _graph, navigation: _navigation,
      sequenceLength: _sequenceLength, curation: _curation, compactIds: _compactIds,
      ...diagnostics } = overview;
    return { ...diagnostics, error: overview.readiness.message,
      relationships: { ...overview.relationships, graphEdges: [] } };
  },
      summarize: ({ result }) => {
    const r = result;
    return "construct" in r
      ? `Golden Gate plan overview: ${r.partCount} parts -> ${r.construct.length} bp (ready)`
      : `Golden Gate plan overview: ${r.partCount} parts (${r.error})`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGatePlanOverviewInput, GoldenGatePlanOverviewPreview>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_CREATE_CONSTRUCT:
      return {
  execute: (input, app, context) => createGoldenGateConstruct(input, app, context),
      summarize: ({ result }) => {
    const r = result;
    if ("previewOnly" in r && r.previewOnly) return `Golden Gate construct preview for ${r.targetPath}`;
    const written = r as { action: string; outputPath: string };
    return `Golden Gate construct ${written.action} at ${written.outputPath}`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGateCreateConstructInput, Awaited<ReturnType<typeof createGoldenGateConstruct>>>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_DESIGN:
      return {
      execute: (input) => designGoldenGate({
    ...input,
    parts: normalizeGoldenGateOperationParts(input.parts, "parts", { required: true }),
  }),
      summarize: ({ result }) => {
    const r = result;
    return `Golden Gate design: ${r.parts.length} parts (${r.validation.ok ? "valid" : "needs review"})`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGateDesignInput, ReturnType<typeof designGoldenGate>>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_DOMESTICATE:
      return {
      execute: (input) => {
    const normalized = normalizeGoldenGateDomesticateOperationInput(input);
    const { includeMutatedSequences, ...domesticateInput } = normalized;
    return summarizeGoldenGateDomesticateResult(
      domesticateGoldenGate(domesticateInput),
      includeMutatedSequences,
    );
  },
      summarize: ({ result }) => {
    const r = result;
    const possible = r.totalIndeterminateSites > 0
      ? `; ${r.totalIndeterminateSites} possible site${r.totalIndeterminateSites === 1 ? "" : "s"} require resolved sequence`
      : "";
    return `Golden Gate domesticate: ${r.totalSites} definite internal site${r.totalSites === 1 ? "" : "s"}${possible}`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGateDomesticateOperationInput, ReturnType<typeof summarizeGoldenGateDomesticateResult>>, "execute" | "summarize">;
    case OP_GOLDEN_GATE_SPLITSET:
      return {
      execute: (input) => buildGoldenGateSplitSet(normalizeGoldenGateSplitSetOperationInput(input)),
      summarize: ({ result }) => {
    const r = result;
    return `Golden Gate splitset: ${r.parts.length} parts (${r.mode})`;
  }
      } satisfies Pick<RegisterableOperation<GoldenGateSplitSetInput, ReturnType<typeof buildGoldenGateSplitSet>>, "execute" | "summarize">;
    case OP_INVENTORY_INDEX_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_INVENTORY_INDEX_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.candidates)) throw new Error("candidates must be an array");
    if (input.candidates.length > MAX_INVENTORY_CANDIDATES) {
      throw new Error(
        `candidates has too many entries (${input.candidates.length}; max ${MAX_INVENTORY_CANDIDATES}).`,
      );
    }
    return buildInventoryIndex(input);
  },
      summarize: ({ input, result }) => {
    const candidates = Array.isArray(input?.candidates) ? input.candidates.length : 0;
    const items = result?.items?.length ?? 0;
    const restock = result?.needsRestock?.length ?? 0;
    const expired = result?.expired?.length ?? 0;
    return `Indexed ${items} inventory item${items === 1 ? "" : "s"} from ${candidates} candidate${candidates === 1 ? "" : "s"} (${restock} need restock, ${expired} expired)`;
  }
      } satisfies Pick<RegisterableOperation<InventoryIndexInput, InventoryIndexResult>, "execute" | "summarize">;
    case OP_INVENTORY_ITEM_REGISTER:
      return {
      execute: async (input, app, context) => {
    assertGraphOperationBudget(input, OP_INVENTORY_ITEM_REGISTER);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.id !== "string" || !input.id.trim()) throw new Error("id is required");
    if (typeof input.name !== "string" || !input.name.trim()) throw new Error("name is required");
    const id = (input.id ?? "").trim();
    if (input.path !== undefined && typeof input.path !== "string") {
      throw new Error("path must be a string when provided");
    }
    const requestedPath = (input.path ?? "").trim();
    const sanitizedId = sanitizeVaultSegment(id, "inventory-item", 80);
    const collisionSafeId = sanitizedId === id
      ? sanitizedId
      : `${sanitizeVaultSegment(id, "inventory-item", 66)}-${sha256HexFromBytes(new TextEncoder().encode(id)).slice(0, 12)}`;
    const suggestedPath = requestedPath
      ? normalizeVaultPath(requestedPath)
      : `Inventory/${collisionSafeId}.md`;
    if (!/\.md$/iu.test(suggestedPath)) {
      throw new Error("inventory item path must be a Markdown note ending in .md");
    }
    if (isInventoryReservedNamespacePath(suggestedPath)) {
      throw new Error("inventory item path must not use a reserved Inventory operations, transactions, or recovery namespace");
    }
    assertOperationInventoryLocation(input.location);
    const createdAt = optionalFiniteOperationNumber(input.createdAt, "createdAt") ?? Date.now();
    const item: InventoryItem = {
      path: suggestedPath,
      id,
      name: input.name.trim(),
      kind: input.kind ?? "other",
      status: input.status ?? "in-stock",
      location: input.location ?? {},
      createdAt,
    };
    if (input.concentration) item.concentration = input.concentration;
    if (input.sequence) item.sequence = input.sequence;
    if (input.amount) item.amount = input.amount;
    if (input.expiry) item.expiry = input.expiry;
    if (input.vendor) item.vendor = input.vendor;
    if (input.catalog) item.catalog = input.catalog;
    if (input.lot) item.lot = input.lot;
    if (input.owner) item.owner = input.owner;
    if (input.biosafety) item.biosafety = input.biosafety;
    if (input.storageTemp) item.storageTemp = input.storageTemp;
    if (input.receivedAt) item.receivedAt = input.receivedAt;
    if (input.openedAt) item.openedAt = input.openedAt;
    if (input.freezeThawCount !== undefined) {
      if (!Number.isSafeInteger(input.freezeThawCount) || input.freezeThawCount < 0) {
        throw new OperationRefusalError(422, "INVALID_INPUT", "freezeThawCount must be a non-negative integer.");
      }
      item.freezeThawCount = input.freezeThawCount;
    }
    if (input.initialAmount) item.initialAmount = input.initialAmount;
    if (input.reorderThresholdAmount) item.reorderThresholdAmount = input.reorderThresholdAmount;
    if (input.reorderThresholdPercent !== undefined) {
      if (typeof input.reorderThresholdPercent !== "number" || !Number.isFinite(input.reorderThresholdPercent)) {
        throw new OperationRefusalError(422, "INVALID_INPUT", "reorderThresholdPercent must be a finite number between 0 and 1.");
      }
      item.reorderThresholdPercent = input.reorderThresholdPercent;
    }
    if (input.reorderTargetAmount) item.reorderTargetAmount = input.reorderTargetAmount;
    if (input.notes) item.notes = input.notes;
    if (input.tags && input.tags.length > 0) item.tags = input.tags;
    if (input.plasmidPath) item.plasmidPath = input.plasmidPath;
    if (input.derivativeOf) item.derivativeOf = input.derivativeOf;
    if (input.barcode) item.barcode = input.barcode;
    const customProperties = validateOperationCustomProperties(input.customProperties, false);
    // Validate the exact item that will be serialized, after applying the
    // operation's kind/status defaults. Otherwise an amount such as `0 uL`
    // is validated with an undefined status and can slip through as active
    // `in-stock` inventory.
    const validation = validateInventoryItem(item);
    for (const error of [inventoryAmountUnitError(item.amount), inventoryWellError(item.location)]) {
      if (error) validation.errors.push(error);
    }
    validation.ok = validation.errors.length === 0;
    if (!validation.ok) {
      throw new Error(`inventory item is invalid: ${validation.errors.join("; ")}`);
    }
    const markdown = buildInventoryItemMarkdown(item, customProperties ? { customProperties } : {});
    validation.warnings.push(...await inventoryDraftStockWarnings(app, context, item));
    return { item, markdown, suggestedPath, validation, ...(customProperties ? { customProperties } : {}) };
  },
      summarize: ({ input, result }) => {
    const id = result?.item?.id ?? input?.id ?? "(unknown)";
    const kind = result?.item?.kind ?? input?.kind ?? "other";
    return `Drafted inventory item ${id} (${kind})`;
  }
      } satisfies Pick<RegisterableOperation<{
    id: string;
    name: string;
    kind?: InventoryItemKind;
    status?: InventoryStatus;
    location?: InventoryLocation;
    concentration?: string;
    sequence?: string;
    amount?: string;
    expiry?: string;
    vendor?: string;
    catalog?: string;
    lot?: string;
    owner?: string;
    biosafety?: string;
    storageTemp?: string;
    receivedAt?: string;
    openedAt?: string;
    freezeThawCount?: number;
    initialAmount?: string;
    reorderThresholdAmount?: string;
    reorderThresholdPercent?: number;
    reorderTargetAmount?: string;
    notes?: string;
    tags?: string[];
    plasmidPath?: string;
    derivativeOf?: string;
    barcode?: string;
    customProperties?: Record<string, InventoryCustomPropertyValue>;
    path?: string;
    createdAt?: number;
  }, {
    item: InventoryItem;
    markdown: string;
    suggestedPath: string;
    validation: ReturnType<typeof validateInventoryItem>;
    customProperties?: Record<string, InventoryCustomPropertyValue>;
  }>, "execute" | "summarize">;
    case OP_INVENTORY_ITEM_UPDATE:
      return {
      execute: async (input, app, context) => {
    assertGraphOperationBudget(input, OP_INVENTORY_ITEM_UPDATE);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!input.existing || typeof input.existing !== "object") throw new Error("existing must be an InventoryItem object");
    if (!input.patch || typeof input.patch !== "object" || Array.isArray(input.patch)) {
      throw new OperationRefusalError(422, "INVALID_INPUT", "patch must be a plain object.");
    }
    if (typeof input.source !== "string") {
      throw new Error("source is required for inventory_item_update; use inventory_item_register for a new draft");
    }
    if (!input.expectedRevision) {
      throw new OperationRevisionRequiredError({ path: input.existing.path });
    }
    // Validate all own patch keys before parsing or mutating so prototype keys
    // and unknown properties fail closed with INVALID_PATCH_KEY.
    const patchRecord = input.patch as Record<string, unknown>;
    const allowedLocationKeys = new Set(["freezer", "shelf", "box", "well", "notes"]);
    const cleanPatchObj = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(patchRecord)) {
      if (key === "customProperties") continue;
      if (!ALLOWED_INVENTORY_MUTATION_PATCH_KEYS.has(key)) {
        throw new OperationRefusalError(
          422,
          "INVALID_PATCH_KEY",
          `Inventory item patch field "${key}" is not allowed.`,
        );
      }
      if (key === "location") {
        const locVal = patchRecord[key];
        if (locVal !== null && locVal !== undefined) {
          assertOperationInventoryLocation(locVal, true);
          const cleanLoc = Object.create(null) as Record<string, unknown>;
          for (const locKey of Object.keys(locVal as Record<string, unknown>)) {
            if (!allowedLocationKeys.has(locKey)) {
              throw new OperationRefusalError(
                422,
                "INVALID_PATCH_KEY",
                `Inventory item location patch field "${locKey}" is not allowed.`,
              );
            }
            Object.defineProperty(cleanLoc, locKey, {
              value: (locVal as Record<string, unknown>)[locKey],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          Object.defineProperty(cleanPatchObj, "location", {
            value: cleanLoc,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          continue;
        }
      }
      Object.defineProperty(cleanPatchObj, key, {
        value: patchRecord[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    // Treat the supplied item as an identity anchor only. The source bytes are
    // authoritative for the merge base; this prevents a stale caller object
    // from dropping managed fields (especially nested location values).
    const current = parseInventoryItemMarkdown(input.source, input.existing.path, {
      allowRepairStub: cleanPatchObj.repairStub === null || cleanPatchObj.repairStub === false,
    });
    if (current.id !== input.existing.id) {
      throw new Error(
        `Inventory source ${input.existing.path} owns stable id ${current.id}, not caller id ${input.existing.id}; refusing mutation.`,
      );
    }
    const hasPatchCustom = Object.prototype.hasOwnProperty.call(patchRecord, "customProperties");
    const patchCustom = hasPatchCustom
      ? validateOperationCustomProperties(patchRecord.customProperties, true)
      : undefined;
    const topCustom = validateOperationCustomProperties(input.customProperties, true);
    let mergedCustom: InventoryCustomPropertiesPatch | undefined;
    if (patchCustom || topCustom) {
      mergedCustom = {};
      for (const sourceObj of [patchCustom, topCustom]) {
        if (!sourceObj) continue;
        for (const key of Object.keys(sourceObj)) {
          Object.defineProperty(mergedCustom, key, {
            value: sourceObj[key],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }
    const cleanPatch = cleanPatchObj as Partial<InventoryItem>;
    let preserved: ReturnType<typeof mutateInventoryItemMarkdown>;
    try {
      preserved = mutateInventoryItemMarkdown(input.source, current, cleanPatch, {
        expectedRevision: input.expectedRevision,
        now: optionalFiniteOperationNumber(input.now, "now"),
        ...(mergedCustom ? { customProperties: mergedCustom } : {}),
      });
    } catch (error) {
      if (error instanceof InventoryRevisionConflictError) {
        throw new OperationRevisionConflictError({ path: current.path }, error.expectedRevision, error.actualRevision);
      }
      throw error;
    }
    const validation = validateInventoryItem(preserved.item);
    validation.warnings.push(...await inventoryDraftStockWarnings(app, context, preserved.item, current, input.source));
    return { ...preserved, validation };
  },
      summarize: ({ input, result }) => {
    const id = result?.item?.id ?? input?.existing?.id ?? "(unknown)";
    const fields = input?.patch && typeof input.patch === "object" ? Object.keys(input.patch).length : 0;
    return `Updated inventory item ${id} (${fields} field${fields === 1 ? "" : "s"} patched)`;
  }
      } satisfies Pick<RegisterableOperation<{
    existing: InventoryItem;
    patch: Partial<InventoryItem> & { customProperties?: InventoryCustomPropertiesPatch };
    customProperties?: InventoryCustomPropertiesPatch;
    now?: number;
    source?: string;
    expectedRevision?: VaultRevision;
  }, {
    item: InventoryItem;
    markdown: string;
    validation: ReturnType<typeof validateInventoryItem>;
    beforeRevision?: VaultRevision;
    afterRevision?: VaultRevision;
    changedFields?: string[];
  }>, "execute" | "summarize">;
    case OP_INVENTORY_ITEM_LOOKUP:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_INVENTORY_ITEM_LOOKUP);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.items)) throw new Error("items must be an array");
    if (input.items.length > MAX_INVENTORY_LOOKUP_ITEMS) {
      throw new Error(
        `items has too many entries (${input.items.length}; max ${MAX_INVENTORY_LOOKUP_ITEMS}).`,
      );
    }
    if (!input.query || typeof input.query !== "object") throw new Error("query must be an object");
    const matched = findInventoryItems(input.items, input.query);
    return { items: matched, matchCount: matched.length };
  },
      summarize: ({ result }) => {
    const count = result?.matchCount ?? 0;
    return `Found ${count} matching inventory item${count === 1 ? "" : "s"}`;
  }
      } satisfies Pick<RegisterableOperation<{ items: InventoryItem[]; query: InventoryLookupQuery }, { items: InventoryItem[]; matchCount: number }>, "execute" | "summarize">;
    case OP_INVENTORY_PLASMID_LINKS_BUILD:
      return {
      execute: (input) => {
    assertGraphOperationBudget(input, OP_INVENTORY_PLASMID_LINKS_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.items)) throw new Error("items must be an array");
    if (input.items.length > MAX_INVENTORY_LINK_ITEMS) {
      throw new Error(
        `items has too many entries (${input.items.length}; max ${MAX_INVENTORY_LINK_ITEMS}).`,
      );
    }
    const links = buildPlasmidStockLinks(input.items);
    let stockCount = 0;
    for (const link of links) stockCount += link.stocks.length;
    return { links, linkCount: links.length, stockCount };
  },
      summarize: ({ result }) => {
    const linkCount = result?.linkCount ?? 0;
    const stockCount = result?.stockCount ?? 0;
    return `Linked ${stockCount} stock${stockCount === 1 ? "" : "s"} across ${linkCount} plasmid${linkCount === 1 ? "" : "s"}`;
  }
      } satisfies Pick<RegisterableOperation<{ items: ReadonlyArray<InventoryItem> }, { links: PlasmidStockLink[]; linkCount: number; stockCount: number }>, "execute" | "summarize">;
    case OP_INVENTORY_DRIFT_REPORT_BUILD:
      return {
      execute: (input, app) => {
    assertGraphOperationBudget(input, OP_INVENTORY_DRIFT_REPORT_BUILD);
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.items)) throw new Error("items must be an array");
    if (input.items.length > MAX_INVENTORY_LINK_ITEMS) {
      throw new Error(
        `items has too many entries (${input.items.length}; max ${MAX_INVENTORY_LINK_ITEMS}).`,
      );
    }
    if (!Array.isArray(input.plasmidNotes)) throw new Error("plasmidNotes must be an array");
    if (input.plasmidNotes.length > MAX_INVENTORY_LINK_PLASMID_NOTES) {
      throw new Error(
        `plasmidNotes has too many entries (${input.plasmidNotes.length}; max ${MAX_INVENTORY_LINK_PLASMID_NOTES}).`,
      );
    }
    const report = buildInventoryDriftReport(input.items, input.plasmidNotes, (linkpath, sourcePath) =>
      (app as Partial<App> | undefined)?.metadataCache?.getFirstLinkpathDest?.(linkpath.replace(/\.md$/i, ""), sourcePath)?.path ?? null);
    return {
      ...report,
      brokenCount: report.brokenPlasmidLinks.length,
      orphanCount: report.orphanedPlasmidStocks.length,
      unmatchedCount: report.unmatchedFrontmatterStocks.length,
      missingReverseCount: report.missingReverseLinks?.length ?? 0,
    };
  },
      summarize: ({ result }) => {
    const broken = result?.brokenCount ?? 0;
    const orphan = result?.orphanCount ?? 0;
    const unmatched = result?.unmatchedCount ?? 0;
    return `Drift: ${broken} broken link${broken === 1 ? "" : "s"}, ${orphan} orphan${orphan === 1 ? "" : "s"}, ${unmatched} unmatched frontmatter`;
  }
      } satisfies Pick<RegisterableOperation<{
    items: ReadonlyArray<InventoryItem>;
    plasmidNotes: ReadonlyArray<{ path: string; frontmatter?: Record<string, unknown> | null }>;
  }, InventoryDriftReport & {
    brokenCount: number;
    orphanCount: number;
    unmatchedCount: number;
  }>, "execute" | "summarize">;
    case OP_INVENTORY_BULK_IMPORT:
      return {
      execute: async (input, app, context) => {
        if (!input || typeof input !== "object") throw new Error("input must be an object");
        return await executeInventoryBulkImportOperation(input, app, context);
      },
      summarize: ({ result }) => {
    const r = result;
    const total = r?.total ?? 0;
    const created = r?.created?.length ?? 0;
    const errs = r?.errors?.length ?? 0;
    const dry = r?.dryRun ? " (dry-run)" : "";
    return `Bulk-imported ${created}/${total} inventory item${created === 1 ? "" : "s"}${errs > 0 ? ` (${errs} error${errs === 1 ? "" : "s"})` : ""}${dry}`;
  }
      } satisfies Pick<RegisterableOperation<{
    text: string;
    mapping?: Partial<ImportColumnMapping>;
    customColumns?: CustomImportColumnSpec[];
    savedMappingId?: string;
    dryRun?: boolean;
    overwrite?: boolean;
    folder?: string;
    now?: number;
    csvLoadedAt?: number;
    onConflict?: "skip" | "overwrite" | "merge";
    expectedRevisions?: Record<string, string>;
    expectedRevision?: string;
    approvedInputSha256?: string;
    previewReceipt?: unknown;
    commitMode?: "atomic" | "best-effort";
    clearFieldsByRow?: Record<number, string[]>;
  }, BulkImportReport>, "execute" | "summarize">;
    case OP_INVENTORY_BULK_IMPORT_DRY_RUN:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    return await executeInventoryBulkImportOperation(input, app, context, true);
  },
      summarize: ({ result }) => {
    const r = result;
    const total = r?.total ?? 0;
    const created = r?.created?.length ?? 0;
    const errs = r?.errors?.length ?? 0;
    return `Previewed ${created}/${total} inventory import row${total === 1 ? "" : "s"}${errs > 0 ? ` (${errs} error${errs === 1 ? "" : "s"})` : ""}`;
  }
      } satisfies Pick<RegisterableOperation<{
    text: string;
    mapping?: Partial<ImportColumnMapping>;
    customColumns?: CustomImportColumnSpec[];
    savedMappingId?: string;
    folder?: string;
    now?: number;
  }, BulkImportReport>, "execute" | "summarize">;
    case OP_SCHEMA_REGISTRY_LIST:
      return {
      execute: () => {
    const schemas = listMolBioSchemas();
    return { registryVersion: MOLBIO_SCHEMA_REGISTRY_VERSION, schemas, count: schemas.length };
  }
      } satisfies Pick<RegisterableOperation<Record<string, never>, { registryVersion: string; schemas: ReturnType<typeof listMolBioSchemas>; count: number }>, "execute" | "summarize">;
    case OP_SCHEMA_PROJECTION_BUILD:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_SCHEMA_PROJECTION_BUILD);
    if (!input.frontmatter || typeof input.frontmatter !== "object" || Array.isArray(input.frontmatter)) throw new Error("frontmatter must be an object");
    return buildMolBioSchemaProjection(input);
  }
      } satisfies Pick<RegisterableOperation<{ path?: string; frontmatter: Record<string, unknown>; profile?: MolBioProjectionProfile }, ReturnType<typeof buildMolBioSchemaProjection>>, "execute" | "summarize">;
    case OP_SCHEMA_REPAIR_REPORT:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_SCHEMA_REPAIR_REPORT);
    if (!Array.isArray(input.notes)) throw new Error("notes must be an array");
    if (input.notes.length > MAX_RESEARCH_OPERATION_OBJECTS) throw new Error(`notes has too many entries (${input.notes.length}; max ${MAX_RESEARCH_OPERATION_OBJECTS}).`);
    return buildMolBioSchemaRepairReport(input.notes);
  }
      } satisfies Pick<RegisterableOperation<{ notes: MolBioSchemaNoteFact[] }, ReturnType<typeof buildMolBioSchemaRepairReport>>, "execute" | "summarize">;
    case OP_AUDIT_EVENT_BUILD:
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, OP_AUDIT_EVENT_BUILD);
    // Stamp the per-vault envelope when an Obsidian App is
    // threaded through. Caller-supplied `vault` wins (lets bridge clients
    // re-emit events from another vault for audit consolidation).
    const vault = input.vault ?? resolveAuditVault(app);
    const enriched: MolBioAuditEventInput = vault ? { ...input, vault } : input;
    const event = createMolBioAuditEvent(enriched);
    return { event, jsonl: serializeMolBioAuditEvent(event), provenanceEvent: auditEventToProvenanceEvent(event) };
  }
      } satisfies Pick<RegisterableOperation<MolBioAuditEventInput, { event: ReturnType<typeof createMolBioAuditEvent>; jsonl: string; provenanceEvent: ReturnType<typeof auditEventToProvenanceEvent> }>, "execute" | "summarize">;
    case OP_AUDIT_LEDGER_APPEND_PLAN:
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, OP_AUDIT_LEDGER_APPEND_PLAN);
    if (!input.event || typeof input.event !== "object" || Array.isArray(input.event)) throw new Error("event must be an object");
    // same per-vault stamping as audit_event_build. Caller-
    // supplied `event.vault` always wins (so a re-emit from a different
    // vault keeps its original origin attribution).
    const vault = input.event.vault ?? resolveAuditVault(app);
    const enrichedInput = vault
      ? { ...input, event: { ...input.event, vault } }
      : input;
    return buildMolBioAuditLedgerAppend(enrichedInput);
  }
      } satisfies Pick<RegisterableOperation<{ ledgerText?: string; event: MolBioAuditEventInput; strict?: boolean }, ReturnType<typeof buildMolBioAuditLedgerAppend>>, "execute" | "summarize">;
    case OP_INVENTORY_TRANSACTION_BUILD:
      return {
      execute: async (input, app, context) => {
    assertGraphOperationBudget(input, OP_INVENTORY_TRANSACTION_BUILD);
    const vault = (app as App | undefined)?.vault;
    if (!vault?.getMarkdownFiles || !(vault.read ?? vault.cachedRead)) {
      throw new Error("Inventory transactions need a readable open vault; open the vault and draft again.");
    }
    if (!input.item?.path) throw new Error("item.path is required; read the stock and draft again.");
    const expected = normalizeVaultRevision(input.expectedRevision);
    if (!expected) throw new OperationRevisionRequiredError({ path: input.item.path });
    const file = vault.getAbstractFileByPath(input.item.path);
    if (!isOperationFile(file)) throw new Error(`${input.item.path} no longer exists; read the stock and draft again.`);
    const source = await (vault.read ?? vault.cachedRead).call(vault, file);
    const sourceRevision = computeVaultRevision(source);
    if (sourceRevision !== expected) {
      throw new OperationRevisionConflictError({ path: input.item.path }, expected, sourceRevision);
    }
    const current = parseInventoryItemMarkdown(source, input.item.path);
    if (current.id !== input.item.id) throw new Error(`${input.item.path} changed inventory identity; read the stock and draft again.`);
    const result = buildInventoryTransaction({ ...input, item: current, transaction: { ...input.transaction, actor: input.transaction.actor ?? operationActor(context) } });
    result.warnings.push(...await inventoryDraftStockWarnings(app, context, result.item, current, source));
    const clearFields: string[] = [];
    if (current.tags?.length && !result.item.tags?.length) clearFields.push("tags", "links");
    for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
      if (current.location?.[key] !== undefined && result.item.location?.[key] === undefined) clearFields.push(`location.${key}`);
    }
    const clearFieldsByRow: Record<number, string[]> = {};
    if (clearFields.length) clearFieldsByRow[2] = clearFields;
    return { ...result, sourceRevision, expectedRevisions: { [current.path]: sourceRevision }, clearFieldsByRow, transactionsByRow: { 2: result.transaction } };
  }
      } satisfies Pick<RegisterableOperation<{ item: InventoryItem; transaction: Partial<InventoryTransaction> & { kind: InventoryTransactionKind }; now?: string; expectedRevision: VaultRevision }, ReturnType<typeof buildInventoryTransaction> & { sourceRevision: VaultRevision; expectedRevisions: Record<string, VaultRevision>; clearFieldsByRow: Record<number, string[]>; transactionsByRow: Record<number, InventoryTransaction> }>, "execute" | "summarize">;
    case OP_PROTOCOL_RUN_RECORD_BUILD:
      return {
      execute: (input, app) => {
    assertResearchOperationBudget(input, OP_PROTOCOL_RUN_RECORD_BUILD);
    if (!input.protocol || typeof input.protocol !== "object") throw new Error("protocol must be an object");
    const vault = (app as App | undefined)?.vault;
    const paths = input.run
      ? buildVaultPathResolver((vault?.getFiles?.() ?? vault?.getMarkdownFiles?.() ?? []).map((file) => file.path))
      : undefined;
    return {
      protocolRecord: buildProtocolRecord(input.protocol),
      runRecord: input.run ? buildProtocolRunRecord({ ...input.run, protocol: input.protocol }, {
        resolveReference: (value) => {
          const resolved = paths?.resolve(value);
          return resolved === "unresolved" || resolved === "ambiguous" ? null : resolved;
        },
      }) : undefined,
    };
  }
      } satisfies Pick<RegisterableOperation<{ protocol: ProtocolRecordInput; run?: Omit<ProtocolRunRecordInput, "protocol"> }, { protocolRecord: ReturnType<typeof buildProtocolRecord>; runRecord?: ReturnType<typeof buildProtocolRunRecord> }>, "execute" | "summarize">;
    case OP_NOTEBOOK_CELL_BUILD:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_NOTEBOOK_CELL_BUILD);
    return buildMolBioTypedNotebookCell(input.kind, input.title ?? "", input.payload, {
      language: input.language,
      metadata: input.metadata,
    });
  }
      } satisfies Pick<RegisterableOperation<{ kind: MolBioNotebookCellKind; title?: string; payload: string | Record<string, unknown> | unknown[]; language?: string; metadata?: Record<string, MolBioFrontmatterInputValue> }, ReturnType<typeof buildMolBioTypedNotebookCell>>, "execute" | "summarize">;
    case OP_NOTEBOOK_EXPORT_PROFILE_PLAN:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_NOTEBOOK_EXPORT_PROFILE_PLAN);
    if (!input.plan || typeof input.plan !== "object" || Array.isArray(input.plan)) throw new Error("plan must be an object");
    return buildNotebookExportProfilePlan(input);
  }
      } satisfies Pick<RegisterableOperation<{
    plan: ReturnType<typeof buildNotebookExportPlan>;
    profiles?: NotebookExportProfile[];
    packageFolder?: string;
    generatedAt?: string;
    biocomputeRuns?: BioComputeRunInput[];
  }, ReturnType<typeof buildNotebookExportProfilePlan>>, "execute" | "summarize">;
    case OP_ELN_CONNECTOR_DRY_RUN:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_ELN_CONNECTOR_DRY_RUN);
    return buildElnConnectorDryRun(input);
  }
      } satisfies Pick<RegisterableOperation<{
    provider: ElnConnectorProvider;
    mode?: ElnConnectorMode;
    objects?: ResearchObject[];
    exportProfilePlan?: ReturnType<typeof buildNotebookExportProfilePlan>;
    remoteBaseUrl?: string;
    actor?: string;
    requestedAt?: string;
  }, ReturnType<typeof buildElnConnectorDryRun>>, "execute" | "summarize">;
    case OP_GRAPH_REPAIR_PLAN:
      return {
      execute: (input) => {
    assertResearchOperationBudget(input, OP_GRAPH_REPAIR_PLAN);
    return buildNotebookGraphRepairPlan(input);
  }
      } satisfies Pick<RegisterableOperation<{ notes?: MolBioSchemaNoteFact[]; schemaReport?: ReturnType<typeof buildMolBioSchemaRepairReport>; missingLinks?: MissingGraphLink[]; relationDrifts?: GraphRelationDrift[] }, ReturnType<typeof buildNotebookGraphRepairPlan>>, "execute" | "summarize">;
    case OP_EXCALIDRAW_EMIT_PLASMID:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    const p = input.plasmid;
    if (!p || typeof p !== "object") throw new Error("plasmid is required");
    if (typeof p.name !== "string" || p.name.trim().length === 0) throw new Error("plasmid.name is required");
    if (typeof p.length !== "number" || !Number.isFinite(p.length) || p.length < 0) {
      throw new Error("plasmid.length must be a non-negative finite number");
    }
    const features = Array.isArray(p.features) ? p.features : [];
    if (features.length > MAX_EXCALIDRAW_PLASMID_FEATURES) {
      throw new Error(
        `plasmid.features has too many entries (${features.length}; max ${MAX_EXCALIDRAW_PLASMID_FEATURES}).`,
      );
    }
    const output = pickExcalidrawOutput(input.output, "obsidian");
    const path = (typeof input.outputPath === "string" && input.outputPath.trim().length > 0)
      ? assertVaultOutputPath(input.outputPath, "outputPath")
      : defaultExcalidrawPath(p.name, output, input.folder);
    const scene = plasmidToExcalidraw({
      name: p.name,
      length: p.length,
      topology: p.topology === "linear" ? "linear" : "circular",
      features,
    });
    const result = await writeExcalidrawScene(scene, path, output, app, {
      owner: OP_EXCALIDRAW_EMIT_PLASMID,
      overwrite: input.overwrite === true,
      expectedRevision: operationOutputRevision(context, input),
      requireRevision: operationRequiresOutputRevision(context),
      preview: !operationWriteRequested(input, context),
    });
    await logExcalidrawEmitActivity(
      app,
      "excalidraw-emit-plasmid",
      result,
      `${p.name} (${features.length} feature${features.length === 1 ? "" : "s"})`,
      context,
    );
    return result;
  },
      summarize: ({ result }) => {
    const r = result;
    return `Excalidraw plasmid scene ${r.action} at ${r.written} (${r.sceneSize} element${r.sceneSize === 1 ? "" : "s"})`;
  }
      } satisfies Pick<RegisterableOperation<{
    plasmid: {
      name: string;
      length: number;
      topology?: "circular" | "linear";
      features?: ReadonlyArray<{ name: string; type: string; start: number; end: number; strand?: 1 | -1 | 0 }>;
    };
    output?: ExcalidrawOutputFormat;
    outputPath?: string;
    folder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedOutputRevision?: string;
  }, ExcalidrawEmitResult>, "execute" | "summarize">;
    case OP_EXCALIDRAW_EMIT_GRAPH:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!isOperationArray(input.nodes)) throw new Error("nodes must be an array");
    if (input.nodes.length > MAX_EXCALIDRAW_GRAPH_NODES) {
      throw new Error(`nodes has too many entries (${input.nodes.length}; max ${MAX_EXCALIDRAW_GRAPH_NODES}).`);
    }
    const edges = isOperationArray(input.edges) ? input.edges : [];
    if (edges.length > MAX_EXCALIDRAW_GRAPH_EDGES) {
      throw new Error(`edges has too many entries (${edges.length}; max ${MAX_EXCALIDRAW_GRAPH_EDGES}).`);
    }
    const title = typeof input.title === "string" ? input.title : "";
    const output = pickExcalidrawOutput(input.output, "obsidian");
    const baseName = title.trim() || "graph";
    const path = (typeof input.outputPath === "string" && input.outputPath.trim().length > 0)
      ? assertVaultOutputPath(input.outputPath, "outputPath")
      : defaultExcalidrawPath(baseName, output, input.folder);
    const scene = graphToExcalidraw({
      title,
      nodes: input.nodes.map((n) => ({ id: n.id, label: n.label ?? n.id, kind: n.kind, x: n.x, y: n.y })),
      edges: edges.map((e) => ({ source: e.source, target: e.target, label: e.label, weight: e.weight })),
    });
    const result = await writeExcalidrawScene(scene, path, output, app, {
      owner: OP_EXCALIDRAW_EMIT_GRAPH,
      overwrite: input.overwrite === true,
      expectedRevision: operationOutputRevision(context, input),
      requireRevision: operationRequiresOutputRevision(context),
      preview: !operationWriteRequested(input, context),
    });
    await logExcalidrawEmitActivity(
      app,
      "excalidraw-emit-graph",
      result,
      `${title || "graph"} (${input.nodes.length} node${input.nodes.length === 1 ? "" : "s"}, ${edges.length} edge${edges.length === 1 ? "" : "s"})`,
      context,
    );
    return result;
  },
      summarize: ({ result }) => {
    const r = result;
    return `Excalidraw graph ${r.action} at ${r.written} (${r.sceneSize} element${r.sceneSize === 1 ? "" : "s"})`;
  }
      } satisfies Pick<RegisterableOperation<{
    title?: string;
    nodes: ReadonlyArray<{ id: string; label?: string; kind?: string; x?: number; y?: number }>;
    edges?: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    output?: ExcalidrawOutputFormat;
    outputPath?: string;
    folder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedOutputRevision?: string;
  }, ExcalidrawEmitResult>, "execute" | "summarize">;
    case OP_EXCALIDRAW_EMIT_CONNECTIONS:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (typeof input.centerNoteName !== "string" || input.centerNoteName.trim().length === 0) {
      throw new Error("centerNoteName is required");
    }
    if (!isOperationArray(input.nodes)) throw new Error("nodes must be an array");
    if (input.nodes.length > MAX_EXCALIDRAW_GRAPH_NODES) {
      throw new Error(`nodes has too many entries (${input.nodes.length}; max ${MAX_EXCALIDRAW_GRAPH_NODES}).`);
    }
    const edges = isOperationArray(input.edges) ? input.edges : [];
    if (edges.length > MAX_EXCALIDRAW_GRAPH_EDGES) {
      throw new Error(`edges has too many entries (${edges.length}; max ${MAX_EXCALIDRAW_GRAPH_EDGES}).`);
    }
    const lenses = isOperationArray(input.lenses) ? input.lenses : [];
    const output = pickExcalidrawOutput(input.output, "obsidian");
    const path = (typeof input.outputPath === "string" && input.outputPath.trim().length > 0)
      ? assertVaultOutputPath(input.outputPath, "outputPath")
      : defaultExcalidrawPath(`Connections — ${input.centerNoteName}`, output, input.folder);
    const scene = connectionsToExcalidraw({
      centerNoteName: input.centerNoteName,
      lenses,
      nodes: input.nodes.map((n) => ({ id: n.id, label: n.label ?? n.id, lens: n.lens, isCenter: n.isCenter === true })),
      edges,
    });
    const result = await writeExcalidrawScene(scene, path, output, app, {
      owner: OP_EXCALIDRAW_EMIT_CONNECTIONS,
      overwrite: input.overwrite === true,
      expectedRevision: operationOutputRevision(context, input),
      requireRevision: operationRequiresOutputRevision(context),
      preview: !operationWriteRequested(input, context),
    });
    await logExcalidrawEmitActivity(
      app,
      "excalidraw-emit-connections",
      result,
      `Connections — ${input.centerNoteName} (${input.nodes.length} node${input.nodes.length === 1 ? "" : "s"})`,
      context,
    );
    return result;
  },
      summarize: ({ result }) => {
    const r = result;
    return `Excalidraw connections scene ${r.action} at ${r.written} (${r.sceneSize} element${r.sceneSize === 1 ? "" : "s"})`;
  }
      } satisfies Pick<RegisterableOperation<{
    centerNoteName: string;
    lenses?: ReadonlyArray<"lineage" | "construction" | "notebook" | "similarity" | "provenance">;
    nodes: ReadonlyArray<{ id: string; label?: string; lens: string; isCenter?: boolean }>;
    edges?: ReadonlyArray<{ source: string; target: string; lens: string }>;
    output?: ExcalidrawOutputFormat;
    outputPath?: string;
    folder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedOutputRevision?: string;
  }, ExcalidrawEmitResult>, "execute" | "summarize">;
    case OP_EXCALIDRAW_EMIT_INVENTORY:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!isOperationArray(input.items)) throw new Error("items must be an array");
    if (input.items.length > MAX_EXCALIDRAW_INVENTORY_ITEMS) {
      throw new Error(`items has too many entries (${input.items.length}; max ${MAX_EXCALIDRAW_INVENTORY_ITEMS}).`);
    }
    if (!isOperationArray(input.plasmids)) throw new Error("plasmids must be an array");
    if (input.plasmids.length > MAX_EXCALIDRAW_INVENTORY_ITEMS) {
      throw new Error(`plasmids has too many entries (${input.plasmids.length}; max ${MAX_EXCALIDRAW_INVENTORY_ITEMS}).`);
    }
    const output = pickExcalidrawOutput(input.output, "obsidian");
    const baseName = (typeof input.title === "string" && input.title.trim().length > 0)
      ? input.title.trim()
      : "Inventory — Plasmids";
    const path = (typeof input.outputPath === "string" && input.outputPath.trim().length > 0)
      ? assertVaultOutputPath(input.outputPath, "outputPath")
      : defaultExcalidrawPath(baseName, output, input.folder);
    const scene = inventoryGraphToExcalidraw({
      items: input.items.map((it) => ({
        id: it.id,
        name: it.name ?? it.id,
        kind: it.kind ?? "inventory",
        linkedPlasmids: isOperationArray(it.linkedPlasmids) ? it.linkedPlasmids : [],
      })),
      plasmids: input.plasmids.map((p) => ({ id: p.id, name: p.name ?? p.id })),
    });
    const result = await writeExcalidrawScene(scene, path, output, app, {
      owner: OP_EXCALIDRAW_EMIT_INVENTORY,
      overwrite: input.overwrite === true,
      expectedRevision: operationOutputRevision(context, input),
      requireRevision: operationRequiresOutputRevision(context),
      preview: !operationWriteRequested(input, context),
    });
    await logExcalidrawEmitActivity(
      app,
      "excalidraw-emit-inventory",
      result,
      `${baseName} (${input.items.length} item${input.items.length === 1 ? "" : "s"} ↔ ${input.plasmids.length} plasmid${input.plasmids.length === 1 ? "" : "s"})`,
      context,
    );
    return result;
  },
      summarize: ({ result }) => {
    const r = result;
    return `Excalidraw inventory scene ${r.action} at ${r.written} (${r.sceneSize} element${r.sceneSize === 1 ? "" : "s"})`;
  }
      } satisfies Pick<RegisterableOperation<{
    items: ReadonlyArray<{ id: string; name?: string; kind?: string; linkedPlasmids?: ReadonlyArray<string> }>;
    plasmids: ReadonlyArray<{ id: string; name?: string }>;
    title?: string;
    output?: ExcalidrawOutputFormat;
    outputPath?: string;
    folder?: string;
    write?: boolean;
    overwrite?: boolean;
    expectedOutputRevision?: string;
  }, ExcalidrawEmitResult>, "execute" | "summarize">;
    case OP_SANKEY_OPERATIONS_BUILD:
      return {
      execute: (input) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    if (!Array.isArray(input.events)) throw new Error("events must be an array");
    if (input.events.length > MAX_SANKEY_OPERATION_EVENTS) {
      throw new Error(
        `events has too many entries (${input.events.length}; max ${MAX_SANKEY_OPERATION_EVENTS}).`,
      );
    }
    const options: SankeyOptions = {};
    if (typeof input.fromDate === "string" && input.fromDate.trim().length > 0) {
      const ms = Date.parse(input.fromDate);
      if (Number.isFinite(ms)) options.fromDate = new Date(ms);
    }
    if (typeof input.toDate === "string" && input.toDate.trim().length > 0) {
      const ms = Date.parse(input.toDate);
      if (Number.isFinite(ms)) options.toDate = new Date(ms);
    }
    if (Array.isArray(input.kinds)) {
      options.kinds = input.kinds.filter((k): k is string => typeof k === "string");
    }
    if (typeof input.minWeight === "number" && Number.isFinite(input.minWeight)) {
      options.minWeight = Math.max(0, input.minWeight);
    }
    if (typeof input.rootArtifactId === "string" && input.rootArtifactId.trim().length > 0) {
      options.rootArtifactId = input.rootArtifactId.trim();
    }
    // Coerce events to the expected SankeyEvent shape — the engine itself
    // re-validates per-event; we only narrow types here for TS happiness.
    return buildOperationSankey(input.events as readonly SankeyEvent[], options);
  },
      summarize: ({ result }) => {
    const view = result;
    return `Built Sankey with ${view.nodes.length} node${view.nodes.length === 1 ? "" : "s"} / ${view.links.length} link${view.links.length === 1 ? "" : "s"}`;
  }
      } satisfies Pick<RegisterableOperation<{
    events: ReadonlyArray<{
      timestamp: string;
      operation: string;
      kind?: string;
      inputs: string[];
      outputs: string[];
      notePath?: string;
    }>;
    fromDate?: string;
    toDate?: string;
    kinds?: string[];
    minWeight?: number;
    rootArtifactId?: string;
  }, SankeyView>, "execute" | "summarize">;
    case OP_CANVAS_STRATEGY_EMIT:
      return {
      execute: async (input, app, context) => {
    if (!input || typeof input !== "object") throw new Error("input must be an object");
    const a = app as App;
    if (!a || !a.vault) throw new Error("canvas_strategy_emit requires a vault-aware app context");

    const targetPath = typeof input.targetPlasmidPath === "string" ? input.targetPlasmidPath.trim() : "";
    if (!targetPath) throw new Error("targetPlasmidPath is required");

    // ── Resolve + parse the target plasmid ──────────────────────────────
    const plasmidFile = a.vault.getAbstractFileByPath(targetPath);
    if (!isOperationFile(plasmidFile)) {
      throw new Error(`Target plasmid not found in vault: ${targetPath}`);
    }
    const body = await a.vault.read(plasmidFile);
    let blockBody: string;
    try {
      blockBody = extractPlasmidBlockBody(body);
    } catch {
      throw new Error(`No \`\`\`plasmid block found in ${targetPath}`);
    }
    const parsed = parsePlasmidBlock(blockBody);
    if (!parsed.ok) {
      throw new Error(`Failed to parse plasmid block: ${parsed.errors.map((e) => e.message).join("; ")}`);
    }

    // ── Resolve primer notes (optional) ─────────────────────────────────
    // When the caller doesn't supply `primerPaths`, fall back
    // to the plasmid frontmatter's `primers` (or `oligos`) list. Each
    // entry is resolved as a vault path with the same tolerance as the
    // inventory-stocks resolver: strips [[wikilink]] brackets, splits
    // alias pipes, tolerates `.md` suffix or basename-only lookups.
    // explicit primerPaths beats implicit frontmatter.
    // Distinction: `undefined` (no field supplied) falls back to the
    // frontmatter `primers` / `oligos` list; `[]` (explicit empty) is a
    // hard opt-out — return zero primers. Callers wanting "no primers"
    // must pass an explicit empty array; agents that omit the field get
    // the frontmatter defaults.
    const plasmidFm = a.metadataCache?.getFileCache(plasmidFile)?.frontmatter ?? null;
    const primerRawList = resolvePrimerInputs(
      Array.isArray(input.primerPaths) ? input.primerPaths : undefined,
      plasmidFm,
    );
    const primers: PrimerSpec[] = [];
    // Collect names of primer references that didn't
    // resolve to a vault file. Without a warning surface the canvas would
    // emit successfully with a text-card stub where the user expected a
    // real primer file (for example after a typo'd primer path). We surface
    // each miss as a warning string that flows through the engine's
    // warnings list and out to the preview pane + Notice toast.
    const unresolvedPrimerNames: string[] = [];
    for (const rawPath of primerRawList) {
      const cleaned = cleanPrimerLink(rawPath);
      if (!cleaned) continue;
      // Try direct lookup, then `.md` suffix, then basename match — same
      // tolerance as the inventory-stocks resolver in `context_pack`.
      let file = a.vault.getAbstractFileByPath(cleaned);
      if (!file) file = a.vault.getAbstractFileByPath(`${cleaned}.md`);
      if (!file) {
        const stem = cleaned.replace(/\.md$/i, "");
        const all = a.vault.getMarkdownFiles?.() ?? [];
        const byName = all.find((f) => f.basename === stem);
        if (byName) file = byName;
      }
      if (isOperationFile(file)) {
        const path = file.path ?? cleaned;
        const basename = file.basename ?? path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
        primers.push({ path, name: typeof basename === "string" ? basename : path });
      } else {
        primers.push({ name: cleaned });
        unresolvedPrimerNames.push(cleaned);
      }
    }

    // ── Sanitize enzyme list ────────────────────────────────────────────
    const digestEnzymes = Array.isArray(input.digestEnzymes)
      ? input.digestEnzymes
          .filter((e): e is string => typeof e === "string")
          .map((e) => e.trim())
          .filter(Boolean)
      : [];

    // ── Resolve operation-report notes linked to this plasmid ───────────
    // Reports card chain. Scan the vault for notes whose
    // frontmatter declares `molbio-kind: operation-report` (or whose
    // `type: molbio-operation-report` matches) AND whose `target` /
    // `linked-plasmid` / `plasmid` frontmatter resolves to the target
    // plasmid. Cap collected matches at REPORTS_MAX (5) to keep the
    // canvas readable; the engine drops the overflow with a warning.
    const reports: ReportSpec[] = [];
    {
      const targetBase = parsed.plasmid.name || plasmidFile.basename || "";
      const targetBaseLower = targetBase.toLowerCase();
      const targetPathLower = targetPath.toLowerCase();
      const all = a.vault.getMarkdownFiles?.() ?? [];
      const candidates: { path: string; name: string }[] = [];
      for (const f of all) {
        if (!f || typeof f.path !== "string") continue;
        if (f.path === targetPath) continue; // skip the target itself
        const fm: Record<string, unknown> | undefined = a.metadataCache?.getFileCache(f)?.frontmatter;
        if (!fm) continue;
        // Route the operation-report kind check through
        // the pure helper, so notes with the bare `kind:` field are not
        // dropped from the Reports column. The
        // helper accepts `molbio-kind`, `kind`, and the older
        // `type` field (all case-insensitive + trimmed).
        if (!isOperationReportFrontmatter(fm)) continue;
        const link =
          fm.target
          ?? fm["linked-plasmid"]
          ?? fm["plasmid-path"]
          ?? fm.plasmid;
        if (typeof link !== "string") continue;
        const linkClean = link.trim()
          .replace(/^\[\[/, "").replace(/\]\]$/, "")
          .split("|")[0].trim().replace(/\.md$/i, "")
          .toLowerCase();
        if (!linkClean) continue;
        // Match if cleaned link points at the target path or basename.
        const targetBaseNoExt = targetBaseLower.replace(/\.md$/i, "");
        const targetPathNoExt = targetPathLower.replace(/\.md$/i, "");
        if (
          linkClean === targetPathLower
          || linkClean === targetPathNoExt
          || linkClean === targetBaseLower
          || linkClean === targetBaseNoExt
        ) {
          candidates.push({
            path: f.path,
            name: f.basename ?? f.path.split("/").pop()?.replace(/\.md$/i, "") ?? f.path,
          });
        }
      }
      // Stable order: by path so deterministic for tests + repeated calls.
      candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      for (const c of candidates) reports.push(c);
    }

    // ── Run the pure engine ─────────────────────────────────────────────
    const insertName = typeof input.insertName === "string" ? input.insertName : undefined;
    const assemblyMethod = typeof input.assemblyMethod === "string"
      ? (input.assemblyMethod as AssemblyMethod)
      : undefined;

    const { canvas, warnings: engineWarnings } = buildStrategyCanvas({
      plasmid: { ...parsed.plasmid, path: targetPath },
      insertName,
      primers,
      digestEnzymes,
      assemblyMethod,
      reports,
    });

    // Concatenate primer-resolution warnings with the
    // engine warnings so unresolved primer references surface in the
    // preview pane + result Notice. Primer warnings appear FIRST because
    // the user can act on them (fix the path) immediately, whereas the
    // engine warnings are typically about cap limits or method/enzyme
    // pairing nits.
    const primerWarnings = unresolvedPrimerNames.map(
      (name) => `Primer '${name}' not found in vault`,
    );
    const warnings = [...primerWarnings, ...engineWarnings];

    // ── Default output path: alongside the plasmid note ─────────────────
    const defaultPath = (() => {
      const folder = parentFolder(targetPath);
      const base = safeVaultFileName(parsed.plasmid.name || "strategy");
      return folder
        ? `${folder}/${base}-strategy.canvas`
        : `${base}-strategy.canvas`;
    })();
    const outputPath = (typeof input.outputPath === "string" && input.outputPath.trim().length > 0)
      ? assertVaultOutputPath(input.outputPath, "outputPath")
      : defaultPath;

    // ── Write the canvas (upsert with collision strategy) ───────────────
    // Default to auto-suffix so re-running "strategy canvas" produces
    // <name>-strategy-2.canvas instead of silently no-op'ing when the
    // existing file is present.
    const review = context ? undefined : input.overwriteReview;
    const collision: VaultCollisionStrategy = input.overwrite === true ? "overwrite"
      : !context && input.reviewOutputCollision ? "skip" : "auto-suffix";
    const result = await writeStrategyCanvas(a, outputPath, canvas,
      [targetPath, ...primers.flatMap(primer => primer.path ? [primer.path] : []), ...reports.map(report => report.path)], new Map([[targetPath, body]]), {
        collision,
        review,
        expectedRevision: operationOutputRevision(context, input, true),
        requireRevision: operationRequiresOutputRevision(context),
      });

    // Count nodes from the freshly built JSON. Parsing here is cheap
    // (the engine already serialized in our process) and avoids forking
    // a second source of truth between the engine and the op return.
    let nodeCount = 0;
    try {
      const data = JSON.parse(canvas) as { nodes?: unknown[] };
      nodeCount = Array.isArray(data.nodes) ? data.nodes.length : 0;
    } catch {
      nodeCount = 0;
    }

    // The native modal records this source-note activity itself with the
    // legacy two-argument call. Structured bridge/MCP calls must carry their
    // actor into the same per-note provenance stream without duplicating the
    // direct-UI entry.
    if (context) {
      await logOperationSourceActivity(
        app,
        targetPath,
        "canvas-strategy",
        `${parsed.plasmid.name || targetPath} → ${result.path} (${nodeCount} node${nodeCount === 1 ? "" : "s"}, ${warnings.length} warning${warnings.length === 1 ? "" : "s"})`,
        context,
        {
          operationId: OP_CANVAS_STRATEGY_EMIT,
          parentNoteIds: [targetPath],
          outputNotePath: result.path,
          resultStatus: warnings.length > 0 ? "warning" : "succeeded",
          ...(result.action === "renamed"
            ? { outputCollision: { requested: result.requested, resolved: result.path } }
            : {}),
        },
      );
    }

    return {
      canvasPath: result.path,
      nodeCount,
      warnings,
      action: result.action,
      ...(result.action === "renamed" ? { requestedPath: result.requested } : {}),
    };
  },
      summarize: ({ result }) => {
    const r = result;
    const renameTag = r.action === "renamed" && r.requestedPath
      ? ` (auto-suffixed; requested ${r.requestedPath})`
      : "";
    return `Canvas strategy ${r.action} at ${r.canvasPath}${renameTag} (${r.nodeCount} node${r.nodeCount === 1 ? "" : "s"}${r.warnings.length > 0 ? `, ${r.warnings.length} warning${r.warnings.length === 1 ? "" : "s"}` : ""})`;
  }
      } satisfies Pick<RegisterableOperation<{
    targetPlasmidPath: string;
    insertName?: string;
    primerPaths?: string[];
    digestEnzymes?: string[];
    assemblyMethod?: string;
    outputPath?: string;
    overwrite?: boolean;
    expectedOutputRevision?: string;
    reviewOutputCollision?: boolean;
    overwriteReview?: StrategyCanvasOverwriteReview;
  }, CanvasStrategyEmitResult>, "execute" | "summarize">;
    case OP_INVENTORY_QUERY:
      return {
        execute: async (input, app) => {
          const a = app as App | undefined;
          if (!a?.vault?.getMarkdownFiles) {
            throw new OperationRefusalError(422, "VAULT_UNAVAILABLE", "Inventory query requires a readable open vault.");
          }
          const req = (input && typeof input === "object" ? input : {}) as {
            viewId?: string;
            viewName?: string;
            search?: string;
            kind?: InventoryColumnScopeKey;
            status?: "all" | InventoryStatus;
            location?: string;
            restockOnly?: boolean;
            filters?: InventoryFilterPill[];
            sortKey?: string;
            sortDirection?: "asc" | "desc";
            includeCustomProperties?: boolean | string[];
            includeRevision?: boolean;
            page?: number;
            pageSize?: number;
            format?: "json" | "csv";
            csvMode?: "current-view" | "round-trip";
          };

          const publicSnapshot = await collectPublicInventoryIndexAsync(a);
          const publicIndex = publicSnapshot.index;
          const savedViews = sanitizeSavedInventoryViews(
            readInventorySettingsPlugin(app)?.settings?.savedInventoryViews,
          ).filter((entry) => !savedInventoryViewReferencesPrivate(entry, publicSnapshot.privacyContext));
          let resolvedView: SavedInventoryView | undefined;
          const requestedViewId = typeof req.viewId === "string" ? req.viewId.trim() : "";
          const requestedViewName = typeof req.viewName === "string" ? req.viewName.trim() : "";
          if (requestedViewId) {
            resolvedView = savedViews.find((entry) => entry.id === requestedViewId);
            if (!resolvedView) {
              throw new OperationRefusalError(404, "VIEW_NOT_FOUND", `Saved inventory view "${requestedViewId}" was not found.`);
            }
          }
          if (requestedViewName) {
            const byName = savedViews.find((entry) => entry.name.toLowerCase() === requestedViewName.toLowerCase());
            if (!byName) {
              throw new OperationRefusalError(404, "VIEW_NOT_FOUND", `Saved inventory view "${requestedViewName}" was not found.`);
            }
            if (resolvedView && resolvedView.id !== byName.id) {
              throw new OperationRefusalError(422, "INVALID_INPUT", "viewId and viewName refer to different saved views.");
            }
            resolvedView = byName;
          }

          const explicitFilters = req.filters !== undefined
            ? validateExplicitOperationFilters(req.filters)
            : undefined;
          const explicitSortKey = validateOperationSortKey(req.sortKey);

          const page = req.page !== undefined ? Math.max(1, Math.floor(req.page)) : 1;
          const pageSize = req.pageSize !== undefined
            ? Math.max(1, Math.min(1_000, Math.floor(req.pageSize)))
            : 200;

          const requestedCustomList = Array.isArray(req.includeCustomProperties)
            ? req.includeCustomProperties.filter((key): key is string => typeof key === "string" && isReadableCustomInventoryPropertyKey(key))
            : null;
          const requestedCustomKeySet = requestedCustomList ? new Set(requestedCustomList) : null;
          const searchCustomKeys: string[] = [];
          if (req.includeCustomProperties !== false && resolvedView?.columnConfig?.visibleCustomKeys) {
            for (const key of resolvedView.columnConfig.visibleCustomKeys) {
              if (!requestedCustomKeySet || requestedCustomKeySet.has(key)) searchCustomKeys.push(key);
            }
          }
          if (requestedCustomList) {
            for (const key of requestedCustomList) {
              if (!searchCustomKeys.includes(key)) searchCustomKeys.push(key);
            }
          }

          const getFm = (item: InventoryItem) => getInventoryIndexFrontmatter(publicIndex, item.path);

          const queryInput: InventoryQueryInput = {
            kind: req.kind ?? resolvedView?.kind ?? "all",
            status: req.status ?? resolvedView?.status ?? "all",
            location: req.location ?? resolvedView?.location ?? "",
            restockOnly: req.restockOnly ?? resolvedView?.restockOnly ?? false,
            search: req.search ?? resolvedView?.search ?? "",
            filters: explicitFilters ?? resolvedView?.filters ?? [],
            sortKey: explicitSortKey ?? resolvedView?.sortKey ?? "name",
            sortDirection: req.sortDirection ?? resolvedView?.sortDirection ?? "asc",
            offset: (page - 1) * pageSize,
            limit: pageSize,
            ...(searchCustomKeys.length > 0 ? { searchCustomKeys } : {}),
          };

          const queryResult = executeInventoryQuery(publicIndex, queryInput, { getFrontmatter: getFm });
          const format = req.format === "csv" ? "csv" : "json";

          if (format === "csv") {
            const csvMode = req.csvMode === "round-trip" ? "round-trip" : "current-view";
            let csvColumnConfig = resolvedView?.columnConfig;
            let explicitCustomKeys: string[] | undefined;
            if (req.includeCustomProperties === false) {
              explicitCustomKeys = [];
              if (csvColumnConfig) {
                csvColumnConfig = {
                  ...csvColumnConfig,
                  visibleCustomKeys: [],
                  ...(csvColumnConfig.columnOrder
                    ? { columnOrder: csvColumnConfig.columnOrder.filter((id) => !id.startsWith("prop:")) }
                    : {}),
                  ...(csvColumnConfig.pinnedColumns
                    ? { pinnedColumns: csvColumnConfig.pinnedColumns.filter((id) => !id.startsWith("prop:")) }
                    : {}),
                };
              }
            } else if (requestedCustomList !== null && requestedCustomKeySet !== null) {
              explicitCustomKeys = requestedCustomList;
              if (csvColumnConfig) {
                csvColumnConfig = {
                  ...csvColumnConfig,
                  visibleCustomKeys: (csvColumnConfig.visibleCustomKeys ?? []).filter((key) => requestedCustomKeySet.has(key)),
                  ...(csvColumnConfig.columnOrder
                    ? {
                      columnOrder: csvColumnConfig.columnOrder.filter((id) =>
                        !id.startsWith("prop:") || requestedCustomKeySet.has(id.slice(5)),
                      ),
                    }
                    : {}),
                  ...(csvColumnConfig.pinnedColumns
                    ? {
                      pinnedColumns: csvColumnConfig.pinnedColumns.filter((id) =>
                        !id.startsWith("prop:") || requestedCustomKeySet.has(id.slice(5)),
                      ),
                    }
                    : {}),
                };
              }
            }
            const exported = buildInventoryCsvExport({
              mode: csvMode,
              items: queryResult.rows,
              getFrontmatter: getFm,
              columnConfig: csvColumnConfig,
              includeId: true,
              ...(explicitCustomKeys !== undefined
                ? { explicitCustomKeys, includeDiscoveredCustomKeys: false }
                : { includeDiscoveredCustomKeys: csvMode === "round-trip" }),
            });
            return {
              format: "csv" as const,
              csvMode,
              csv: exported.csv,
              headers: exported.headers,
              columnCount: exported.columnCount,
              totalItems: queryResult.totalItems,
              totalMatched: queryResult.totalMatches,
              returnedCount: queryResult.rows.length,
              page: queryResult.page,
              pageSize: queryResult.pageSize,
              totalPages: queryResult.totalPages,
              hasPrevious: queryResult.hasPrevious,
              hasNext: queryResult.hasNext,
              ...(resolvedView ? { viewId: resolvedView.id, viewName: resolvedView.name } : {}),
            };
          }

          const includeCustom = req.includeCustomProperties !== false;
          const includeRevision = req.includeRevision === true;

          const enrichedItems = queryResult.rows.map((item) => {
            const out: Record<string, unknown> = { ...item };
            if (includeCustom) {
              const extracted = extractCustomInventoryProperties(getFm(item));
              if (requestedCustomKeySet) {
                const filtered: Record<string, unknown> = {};
                for (const key of requestedCustomKeySet) {
                  if (Object.prototype.hasOwnProperty.call(extracted, key)) {
                    Object.defineProperty(filtered, key, {
                      value: extracted[key],
                      enumerable: true,
                      writable: true,
                      configurable: true,
                    });
                  }
                }
                out.customProperties = filtered;
              } else {
                out.customProperties = extracted;
              }
            }
            if (includeRevision) {
              const snapshotSource = publicSnapshot.sourceByPath.get(item.path);
              if (typeof snapshotSource === "string") {
                out.revision = computeVaultRevision(snapshotSource);
              }
            }
            return out;
          });

          return {
            format: "json" as const,
            items: enrichedItems,
            totalItems: queryResult.totalItems,
            totalMatched: queryResult.totalMatches,
            returnedCount: enrichedItems.length,
            page: queryResult.page,
            pageSize: queryResult.pageSize,
            totalPages: queryResult.totalPages,
            hasPrevious: queryResult.hasPrevious,
            hasNext: queryResult.hasNext,
            appliedFilters: queryResult.appliedFilters,
            ...(resolvedView ? { viewId: resolvedView.id, viewName: resolvedView.name } : {}),
          };
        },
        summarize: ({ result }) => {
          const r = result as { returnedCount?: number; totalMatched?: number; format?: string };
          return `Queried inventory (${r?.returnedCount ?? 0}/${r?.totalMatched ?? 0} matched, ${r?.format ?? "json"})`;
        },
      } satisfies Pick<RegisterableOperation<Record<string, unknown>, Record<string, unknown>>, "execute" | "summarize">;
    case OP_INVENTORY_PROPERTIES_DISCOVER:
      return {
        execute: async (input, app) => {
          const a = app as App | undefined;
          if (!a?.vault?.getMarkdownFiles) {
            throw new OperationRefusalError(422, "VAULT_UNAVAILABLE", "Inventory property discovery requires a readable open vault.");
          }
          const req = (input && typeof input === "object" ? input : {}) as {
            kind?: InventoryColumnScopeKey;
            status?: "all" | InventoryStatus;
            location?: string;
            search?: string;
            filters?: InventoryFilterPill[];
            includeBuiltIns?: boolean;
            topValuesLimit?: number;
          };
          const scopeKind: InventoryColumnScopeKey = req.kind ?? "all";
          const includeBuiltIns = req.includeBuiltIns !== false;
          const topValuesLimit = req.topValuesLimit !== undefined
            ? Math.max(1, Math.min(50, Math.floor(req.topValuesLimit)))
            : 10;
          const validatedFilters = req.filters !== undefined
            ? validateExplicitOperationFilters(req.filters)
            : [];

          const { index: publicIndex } = await collectPublicInventoryIndexAsync(a);
          const getFm = (item: InventoryItem) => getInventoryIndexFrontmatter(publicIndex, item.path);

          const hasExtraScope = Boolean(
            (req.status && req.status !== "all")
            || (typeof req.location === "string" && req.location.trim().length > 0)
            || (typeof req.search === "string" && req.search.trim().length > 0)
            || validatedFilters.length > 0,
          );

          const schema = hasExtraScope
            ? (() => {
              const scoped = executeInventoryQuery(publicIndex, {
                kind: scopeKind,
                status: req.status ?? "all",
                location: req.location ?? "",
                search: req.search ?? "",
                filters: validatedFilters,
                page: 1,
                pageSize: 1,
              }, { getFrontmatter: getFm });
              return discoverInventorySchemaAndCoverage(publicIndex, getFm, "all", scoped.matchedIndices);
            })()
            : discoverInventorySchemaAndCoverage(publicIndex, getFm, scopeKind);

          const projectSummary = (summary: InventorySchemaFieldSummary) => ({
            key: summary.key,
            fieldId: summary.fieldId,
            label: summary.label,
            group: summary.group,
            populatedCount: summary.coverage.populated,
            missingCount: summary.coverage.missing,
            totalCount: summary.coverage.total,
            coverageRatio: summary.coverage.ratio,
            percentDisplay: summary.coverage.percentDisplay,
            detectedType: summary.valueType,
            distinctCount: summary.distinctCount,
            sampleValues: summary.distinctValues
              ? summary.distinctValues.slice(0, Math.min(5, topValuesLimit))
              : (summary.samplePreview ? [summary.samplePreview] : []),
            ...(summary.distinctValues ? { topValues: summary.distinctValues.slice(0, topValuesLimit) } : {}),
          });

          return {
            totalItems: schema.totalRows,
            scopeKind,
            builtInProperties: includeBuiltIns ? schema.builtInFields.map(projectSummary) : [],
            customProperties: schema.customFields.map(projectSummary),
          };
        },
        summarize: ({ result }) => {
          const r = result as { totalItems?: number; customProperties?: unknown[] };
          const customCount = Array.isArray(r?.customProperties) ? r.customProperties.length : 0;
          return `Profiled ${r?.totalItems ?? 0} inventory items (${customCount} custom propert${customCount === 1 ? "y" : "ies"})`;
        },
      } satisfies Pick<RegisterableOperation<Record<string, unknown>, Record<string, unknown>>, "execute" | "summarize">;
    case OP_INVENTORY_VIEWS_LIST:
      return {
        execute: async (_input, app) => {
          const plugin = readInventorySettingsPlugin(app);
          const allViews = sanitizeSavedInventoryViews(plugin?.settings?.savedInventoryViews);
          const allImportMappings = sanitizeSavedInventoryImportMappings(plugin?.settings?.savedInventoryImportMappings);
          const settingsRevision = computeInventoryViewsSettingsRevision(allViews, allImportMappings);
          const { visibleView, visibleMapping } = await inventorySettingsPrivacy(app);
          const views = allViews.filter(visibleView);
          const importMappings = allImportMappings.filter(visibleMapping);
          return { views, importMappings, settingsRevision };
        },
        summarize: ({ result }) => {
          const r = result as { views?: unknown[]; importMappings?: unknown[] };
          return `Listed ${r?.views?.length ?? 0} saved inventory views and ${r?.importMappings?.length ?? 0} import mappings`;
        },
      } satisfies Pick<RegisterableOperation<Record<string, unknown>, {
        views: SavedInventoryView[];
        importMappings: SavedInventoryImportMapping[];
        settingsRevision: VaultRevision;
      }>, "execute" | "summarize">;
    case OP_INVENTORY_VIEW_SAVE:
      return {
        execute: async (input, app) => {
          const req = (input && typeof input === "object" ? input : {}) as {
            expectedSettingsRevision?: unknown;
            target?: "view" | "import-mapping";
            view?: Record<string, unknown>;
            renameOnly?: boolean;
            importMapping?: Record<string, unknown>;
          };
          const plugin = readInventorySettingsPlugin(app);
          if (!plugin?.settings) {
            throw new OperationRefusalError(503, "SETTINGS_UNAVAILABLE", "MolBio plugin settings are not available.");
          }
          const currentViews = sanitizeSavedInventoryViews(plugin.settings.savedInventoryViews);
          const currentMappings = sanitizeSavedInventoryImportMappings(plugin.settings.savedInventoryImportMappings);
          const currentRevision = computeInventoryViewsSettingsRevision(currentViews, currentMappings);
          const expectedRevision = assertInventoryViewsSettingsRevision(req.expectedSettingsRevision, currentRevision);

          const target = req.target === "import-mapping" ? "import-mapping" : "view";
          const { visibleView, visibleMapping } = await inventorySettingsPrivacy(app);
          // Each save is judged against the entries this caller can list, so
          // a duplicate-name refusal only ever names a visible entry.
          if (target === "import-mapping") {
            if (!req.importMapping || typeof req.importMapping !== "object" || Array.isArray(req.importMapping)) {
              throw new OperationRefusalError(422, "INVALID_INPUT", "importMapping is required when target is 'import-mapping'.");
            }
            const upserted = upsertSavedInventoryImportMapping(currentMappings.filter(visibleMapping), req.importMapping);
            const merged = mergeVisibleSavedSettingsEntry(
              currentMappings,
              visibleMapping,
              upserted.importMapping,
              MAX_SAVED_IMPORT_MAPPINGS,
              `You can save at most ${MAX_SAVED_IMPORT_MAPPINGS} inventory import mappings.`,
              () => new OperationRefusalError(404, "IMPORT_MAPPING_NOT_FOUND", "Saved import mapping was not found."),
            );
            const nextRevision = await persistInventorySettingsCollection(
              app,
              plugin,
              { savedInventoryImportMappings: merged.entries },
              expectedRevision,
            );
            return {
              target: "import-mapping" as const,
              importMapping: upserted.importMapping,
              importMappings: merged.entries.filter(visibleMapping),
              settingsRevision: nextRevision,
              created: merged.created,
            };
          }

          if (!req.view || typeof req.view !== "object" || Array.isArray(req.view)) {
            throw new OperationRefusalError(422, "INVALID_INPUT", "view is required when target is 'view'.");
          }
          const viewInput = req.view;
          const name = typeof viewInput.name === "string" ? viewInput.name.trim() : "";
          if (!name) {
            throw new OperationRefusalError(422, "INVALID_INPUT", "view.name is required.");
          }

          const notFound = () => new OperationRefusalError(404, "VIEW_NOT_FOUND", "Saved inventory view was not found.");
          const visibleViews = currentViews.filter(visibleView);
          let savedView: SavedInventoryView;
          if (req.renameOnly === true) {
            const viewId = typeof viewInput.id === "string" ? viewInput.id.trim() : "";
            if (!viewId) {
              throw new OperationRefusalError(422, "INVALID_INPUT", "view.id is required when renameOnly is true.");
            }
            // A hidden id answers exactly like an id that does not exist.
            if (!visibleViews.some((entry) => entry.id === viewId)) throw notFound();
            try {
              savedView = renameSavedInventoryView(visibleViews, viewId, name).view;
            } catch (error) {
              throw new OperationRefusalError(422, "INVALID_INPUT", error instanceof Error ? error.message : String(error));
            }
          } else {
            const validatedFilters = viewInput.filters !== undefined
              ? validateExplicitOperationFilters(viewInput.filters)
              : [];
            const validatedSortKey = validateOperationSortKey(viewInput.sortKey) ?? "name";
            const requestedId = typeof viewInput.id === "string" && viewInput.id.trim() ? viewInput.id.trim() : undefined;
            try {
              const upserted = upsertSavedInventoryView(visibleViews, {
                ...(requestedId ? { id: requestedId } : {}),
                name,
                search: typeof viewInput.search === "string" ? viewInput.search : "",
                kind: (typeof viewInput.kind === "string" ? viewInput.kind : "all") as InventoryColumnScopeKey,
                status: (typeof viewInput.status === "string" ? viewInput.status : "all") as "all" | InventoryStatus,
                location: typeof viewInput.location === "string" ? viewInput.location : "",
                ...(viewInput.restockOnly === true ? { restockOnly: true } : {}),
                filters: validatedFilters,
                sortKey: validatedSortKey,
                sortDirection: viewInput.sortDirection === "desc" ? "desc" : "asc",
                ...(viewInput.columnConfig && typeof viewInput.columnConfig === "object"
                  ? { columnConfig: viewInput.columnConfig as InventoryKindColumnConfig }
                  : {}),
              });
              savedView = upserted.view;
            } catch (error) {
              throw new OperationRefusalError(422, "INVALID_INPUT", error instanceof Error ? error.message : String(error));
            }
          }

          const merged = mergeVisibleSavedSettingsEntry(
            currentViews,
            visibleView,
            savedView,
            MAX_SAVED_INVENTORY_VIEWS,
            `You can save at most ${MAX_SAVED_INVENTORY_VIEWS} inventory views.`,
            notFound,
          );
          const nextRevision = await persistInventorySettingsCollection(
            app,
            plugin,
            { savedInventoryViews: merged.entries },
            expectedRevision,
          );
          return {
            target: "view" as const,
            view: savedView,
            views: merged.entries.filter(visibleView),
            settingsRevision: nextRevision,
            created: merged.created,
          };
        },
        summarize: ({ result }) => {
          const r = result as { target?: string; view?: { name?: string }; importMapping?: { name?: string }; created?: boolean };
          const label = r?.target === "import-mapping" ? r?.importMapping?.name : r?.view?.name;
          return `${r?.created ? "Created" : "Updated"} saved inventory ${r?.target === "import-mapping" ? "import mapping" : "view"} "${label ?? ""}"`;
        },
      } satisfies Pick<RegisterableOperation<Record<string, unknown>, Record<string, unknown>>, "execute" | "summarize">;
    case OP_INVENTORY_VIEW_DELETE:
      return {
        execute: async (input, app) => {
          const req = (input && typeof input === "object" ? input : {}) as {
            expectedSettingsRevision?: unknown;
            target?: "view" | "import-mapping";
            id?: string;
            name?: string;
            resetAll?: boolean;
          };
          const plugin = readInventorySettingsPlugin(app);
          if (!plugin?.settings) {
            throw new OperationRefusalError(503, "SETTINGS_UNAVAILABLE", "MolBio plugin settings are not available.");
          }
          const currentViews = sanitizeSavedInventoryViews(plugin.settings.savedInventoryViews);
          const currentMappings = sanitizeSavedInventoryImportMappings(plugin.settings.savedInventoryImportMappings);
          const currentRevision = computeInventoryViewsSettingsRevision(currentViews, currentMappings);
          const expectedRevision = assertInventoryViewsSettingsRevision(req.expectedSettingsRevision, currentRevision);

          const target = req.target === "import-mapping" ? "import-mapping" : "view";
          const { visibleView, visibleMapping } = await inventorySettingsPrivacy(app);
          const views = currentViews.filter(visibleView);
          const mappings = currentMappings.filter(visibleMapping);
          if (req.resetAll === true) {
            if (target === "import-mapping") {
              const nextRevision = await persistInventorySettingsCollection(
                app,
                plugin,
                { savedInventoryImportMappings: currentMappings.filter((entry) => !visibleMapping(entry)) },
                expectedRevision,
              );
              return {
                target: "import-mapping" as const,
                deletedId: null,
                deletedName: null,
                deletedCount: mappings.length,
                remainingCount: 0,
                settingsRevision: nextRevision,
              };
            }
            const nextRevision = await persistInventorySettingsCollection(
              app,
              plugin,
              { savedInventoryViews: currentViews.filter((entry) => !visibleView(entry)) },
              expectedRevision,
            );
            return {
              target: "view" as const,
              deletedId: null,
              deletedName: null,
              deletedCount: views.length,
              remainingCount: 0,
              settingsRevision: nextRevision,
            };
          }

          const id = typeof req.id === "string" ? req.id.trim() : "";
          const name = typeof req.name === "string" ? req.name.trim() : "";
          if (!id && !name) {
            throw new OperationRefusalError(422, "INVALID_INPUT", "Provide id, name, or resetAll: true.");
          }

          if (target === "import-mapping") {
            const found = id
              ? mappings.find((entry) => entry.id === id)
              : mappings.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
            if (!found) {
              throw new OperationRefusalError(404, "IMPORT_MAPPING_NOT_FOUND", "Saved import mapping was not found.");
            }
            const nextMappings = currentMappings.filter((entry) => entry.id !== found.id);
            const nextRevision = await persistInventorySettingsCollection(
              app,
              plugin,
              { savedInventoryImportMappings: nextMappings },
              expectedRevision,
            );
            return {
              target: "import-mapping" as const,
              deletedId: found.id,
              deletedName: found.name,
              remainingCount: mappings.length - 1,
              settingsRevision: nextRevision,
            };
          }

          const found = id
            ? views.find((entry) => entry.id === id)
            : views.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
          if (!found) {
            throw new OperationRefusalError(404, "VIEW_NOT_FOUND", "Saved inventory view was not found.");
          }
          const { views: nextViews } = deleteSavedInventoryView(currentViews, found.id);
          const nextRevision = await persistInventorySettingsCollection(
            app,
            plugin,
            { savedInventoryViews: nextViews },
            expectedRevision,
          );
          return {
            target: "view" as const,
            deletedId: found.id,
            deletedName: found.name,
            remainingCount: views.length - 1,
            settingsRevision: nextRevision,
          };
        },
        summarize: ({ result }) => {
          const r = result as { deletedName?: string | null; remainingCount?: number };
          return r?.deletedName
            ? `Deleted saved inventory entry "${r.deletedName}" (${r.remainingCount ?? 0} remaining)`
            : `Cleared saved inventory entries (${r?.remainingCount ?? 0} remaining)`;
        },
      } satisfies Pick<RegisterableOperation<Record<string, unknown>, Record<string, unknown>>, "execute" | "summarize">;
    default:
      throw new Error(`Unknown built-in operation: ${name}`);
  }
}
