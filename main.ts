import { rmdir, stat } from "fs/promises";
import { importDroppedSequenceFiles, pickSequenceFiles, registerSequenceFileDrop } from "./src/view/sequence-file-drop";
import { renameDirectReviewSource } from "./src/vault-metadata";
import { recentHomePaths } from "./src/view/home-model";
import { BRIDGE_OFF, type BridgeAccess, readBridgeAccess, writeBridgeAccess, readDevicePreference, writeDevicePreference, readExternalAlignerPreferences, writeExternalAlignerPreferences } from "./src/device-preferences";
import { TEAM_INVENTORY_MARKER, installTeamInventoryVaultWriteGuard, markTeamInventoryClosing, pinTeamInventoryVault, startTeamInventory, teamInventoryAccessMode, teamInventoryDevicePinKey } from "./src/team-inventory-access";
/**
 * main.ts — Obsidian plugin entry for MolBio.
 *
 * Five surfaces are registered:
 *   1. `plasmid` markdown code block processor — inline SVG maps.
 *   2. `PlasmidView` right-pane view — a dedicated panel that tracks the
 *      active note and always shows its plasmid.
 *   3. `MolecularWorkbenchView` tab view — the default open path for plasmid
 *      and sequence entities.
 *   4. A ribbon icon and command palette entries for the Workbench default
 *      and the explicit side panel.
 *   5. `HttpBridge` — a localhost HTTP server that exposes structured vault
 *      reads, writes, and bioinformatics operations to external tools and
 *      MCP clients.
 *
 * All errors (parse errors, layout errors, unexpected exceptions) are shown
 * as a formatted error pane inside the relevant container — never swallowed,
 * never thrown up to Obsidian's unhandled-promise handler.
 */

import { applyInlineMapInk } from "./src/view/svg-export-style";
import { applyMolbioTheme, MOLBIO_PALETTE_CHANGE_EVENT } from "./src/molbio-theme";
import { registerPrimerLinkRenames } from "./src/primer-link-rename";
import { trackMarkdownChildren } from "./src/markdown-child-lifetime";
import { registerNotebookArtifactRenames } from "./src/notebook-artifact-renames";
import { registerReportPropertiesFold } from "./src/view/report-properties-fold";
import { refreshNativeGibsonJunctionTables } from "./src/view/native-cloning-save";
import { GENBANK_ARCHIVE_INFO, renderGenBankArchive } from "./src/plasmid/genbank-archive";
import { registerAgentRuns } from "./src/view/agent-runs-view";
import { registerResultParentNotices, startResultSourceTracking } from "./src/view/result-source-check";
import { addMsaFilesMenuItems, addMsaMenuItem } from "./src/view/msa-open-menu";
import type { MsaBuilderLaunch } from "./src/view/msa-builder-modal";
import type { InventoryColumnsByKind, InventoryTableSortKey } from "./src/view/inventory-columns";
import type { InventoryFilterPill } from "./src/inventory-filters";
import type { SavedInventoryView } from "./src/inventory-views";
import type { CustomImportColumnSpec, SavedInventoryImportMapping } from "./src/notebook-inventory-import";
import { registerLivePreview } from "./src/live-preview-extensions";
import { inventoryCardSection } from "./src/inventory-note-view";
import { drawLengthOnlyPlasmidSetupCard, registerPlasmidSetupCard } from "./src/plasmid-note-setup-card";
import { mountInventoryCard } from "./src/view/inventory-note-card";
import { registerProjectEntriesCard } from "./src/project-note-entries";
import { App, FileView, ItemView, MarkdownRenderChild, MarkdownView, Modal, Plugin, PluginSettingTab, Setting, SettingGroup, TAbstractFile, TFile, TFolder, TextComponent, WorkspaceLeaf, DropdownComponent, normalizePath, type Events, type Scope, type ViewStateResult } from "obsidian";
import { applyLayoutPrefs, LAYOUT_PREFS_CHANGED_EVENT, mergeLayoutOrder, NOTEBOOK_TAB_LAYOUT, WORKBENCH_TAB_LAYOUT, type LayoutPrefs } from "./src/layout-prefs";
import { MOLECULAR_WORKBENCH_RAIL_TABS } from "./src/view/molecular-workbench-rail";
import { BUILT_IN_HOME_SECTIONS, extensionHomeSections } from "./src/home-section-registry";
import { addSettingRow, addSettingsDisclosure, folderSettingError, type SettingsDisclosure } from "./src/view/settings-groups";
import { clearObsidianTooltips } from "./src/view/tooltip-utils";
import {
  getOperationSuccessHook,
  registerOperation,
  setInventoryOperationRecoveryGate,
  setOperationSuccessHook,
  type OperationSuccessEvent,
} from "./src/operation-registry";
import { parsePlasmidBlock } from "./src/plasmid/parse";
import { parsePlasmidBlockShared } from "./src/plasmid/parse-memo";
import { hydratePlasmidId } from "./src/plasmid/identity";
import { readMolBioFrontmatter, setMolBioNotePrivacy } from "./src/vault-metadata";
import {
  duplicateNotebookEntry,
  isMolBioNotebookNote,
  registerNotebookDuplicateIdRepair,
} from "./src/notebook-duplicate-id";
import { installDesktopVaultBinaryCas, parseSourceFrontmatter } from "./src/util/source-frontmatter";
import { computeLayout } from "./src/plasmid/layout";
import { precomputeMapLayoutOptions } from "./src/plasmid/layout-precompute";
import { disposeRenderedPlasmid, renderPlasmid, renderError, updateViewBox } from "./src/plasmid/render";
import { renderLinearRestrictionMap } from "./src/plasmid/linear-map-render";
import { COMMON_ENZYMES, findRestrictionSites } from "./src/plasmid/restrict";
import { clearRestrictionSiteCache } from "./src/plasmid/restriction-site-cache";
import type { Feature, Plasmid, Viewport } from "./src/plasmid/types";
import { DEFAULT_VIEWPORT } from "./src/plasmid/types";
import { PlasmidView, VIEW_TYPE_PLASMID } from "./src/view/plasmid-view";
import { openCreatedPlasmidNote, registerPlasmidMarkdownActions } from "./src/view/molbio-note-navigation";
import { embedOf, renderPlasmidEmbedFigure, watchEntryFigureEmbed } from "./src/view/plasmid-embed-figure";
import { MolecularWorkbenchView, VIEW_TYPE_MOLECULAR_WORKBENCH } from "./src/view/molecular-workbench-view";
import { workbenchFeatureId } from "./src/view/molecular-workbench-features";
import { dispatchSelectionHandoff, executeWorkbenchCommand } from "./src/view/workbench-actions";
import type { WorkbenchTab } from "./src/view/molecular-workbench-state";
import {
  resolveActivePlasmidFile,
  resolveActiveWorkbenchSelectionContext,
  resolveActiveWorkbenchSelectionExportContext,
  resolveActiveWorkbenchDigestPreselectedEnzymeSetName,
  resolveActiveWorkbenchLinearMapExport,
  resolveActiveWorkbenchMapPrimerExport,
  resolveActiveWorkbenchDigestPreselectedEnzymes,
  resolveActiveWorkbenchDigestPreselectedRestrictId,
} from "./src/view/active-plasmid-file";
import {
  captureActivePlasmidScope,
  getScopedActivePlasmidContext,
  getScopedActivePlasmidFile,
  withActivePlasmidScope,
} from "./src/view/active-plasmid-scope";
import {
  resolveVisibleWorkbenchLeaf,
  resolveWorkbenchLeaf,
  reserveWorkbenchOpen,
  resolveWorkbenchLeafForOpen,
  returnFocusToWorkbenchLeaf,
  setWorkbenchLeafViewState,
} from "./src/view/molecular-workbench-navigation";
import {
  MolBioHomeView,
  VIEW_TYPE_HOME,
  flushPendingHomeRecentPaths,
  rememberHomeOpen,
  openHomeView,
  updateHomeRecentPath,
} from "./src/view/home-view";
import { getOrCreateVaultNoteIndex, type VaultNoteIndex } from "./src/vault-note-index";
import { registerDeferredTabHeaderRepair } from "./src/view/deferred-tab-headers";
import { registerEmptyTabActions } from "./src/view/empty-tab-actions";
import { PROJECT_NAVIGATOR_VIEW_TYPE, ProjectNavigatorView } from "./src/view/project-navigator";
import {
  InventoryView,
  NotebookHomeView,
  PlasmidLibraryView,
  VIEW_TYPE_INVENTORY,
  VIEW_TYPE_NOTEBOOK_HOME,
  VIEW_TYPE_PLASMID_LIBRARY,
  type NotebookPageTarget,
} from "./src/view/page-scale-views";
import { activatePersistentPageView } from "./src/view/page-view-navigation";
import {
  FeatureUndoStack,
  clearUndoHistories,
  moveUndoHistories,
} from "./src/undo-stack";
import { FeatureModal, type FeatureSaveResult } from "./src/view/add-feature-modal";
import {
  createToggleState,
  runShortcutsToggle,
  type ToggleState as ShortcutsToggleState,
} from "./src/view/shortcuts-toggle";
// Heavy modals and optional block renderers load lazily via dynamic `import()`.
import { renderSequenceBlock, linearUndoStack } from "./src/view/linear-sequence-view";
import { reapplyAlignmentContainers } from "./src/plasmid/alignment-render";
import {
  invalidatePlasmidCache,
  clearPlasmidCache,
  schedulePlasmidIndexRefresh,
  warmPlasmidIndexWhenIdle,
  loadFreshVaultPlasmidByPath,
  repairDuplicateFeatureIdsInVault,
} from "./src/vault-utils";
import { hiddenFromPalette } from "./src/retired-commands";
import { openNotebookEntryFromHome, registerNotebookEntryCommand } from "./src/view/notebook-entry-launchers";
import { isNotebookEntryFile, linkNewSequenceToEntry, openAddToEntry, registerEntryNoteActions, type EntryNoteActionsHost } from "./src/view/entry-note-actions";
import type { NotebookTemplateId } from "./src/notebook-templates";
import { renameWorkbenchPlasmidIdentity } from "./src/plasmid/workbench-note";
import type { BlastResultsModalOptions } from "./src/view/blast-results-modal";
import { recordModalOpen } from "./src/usage-counts";
import { tryRegisterPlasmidLibraryBasesView } from "./src/view/plasmid-library-bases-view";
import {
  buildPlasmidMetadataSyncPlan,
  formatPlasmidMetadataSyncChanges,
  groupPlasmidMetadataSyncChanges,
  syncPlasmidMetadata,
  type PlasmidMetadataSyncPlan,
} from "./src/view/dataview-sync";
import { readCloningNoteMetadata } from "./src/cloning-note-metadata";
import { graphIndex } from "./src/molbio-graph-index";
import { conflictsIndex } from "./src/conflicts-index";
import { similarityIndex } from "./src/similarity-index";
import {
  writeExcalidrawSceneSafely,
  formatDurationCompact,
} from "./src/util/excalidraw-export-safe";
import { collectInventoryIndex, collectInventoryIndexAsync } from "./src/inventory-index-collector";
import {
  disposeInventoryStockIndex,
  ensureDeferredInventoryOwnershipVerified,
  markInventoryOwnershipDeferred,
  refreshInventoryStockIndex,
} from "./src/inventory-stock-constraints";
import { VIEW_TYPE_SANGER } from "./src/view/sanger-trace-open";
import {
  deleteRememberedSangerPaths,
  followRememberedSangerReferenceRevision,
  getRememberedSangerReference,
  readSangerReferenceMemory,
  renameRememberedSangerPaths,
  SANGER_REFERENCE_MEMORY_KEY,
  SangerReferenceChoiceStamps,
  setRememberedSangerReference,
  type RememberedSangerReference,
  type SangerReferenceMemory,
} from "./src/sanger-reference-memory";
import {
  FASTA_FILE_EXTENSIONS,
  GENBANK_FILE_EXTENSIONS,
  registerAvailableFileExtensions,
} from "./src/view/sequence-file-formats";
import { setMsaAlignmentTabHost } from "./src/view/msa-result-overview";
import { hasDirtyReferenceEditor, queueSangerReferenceRename } from "./src/view/sanger-msa/sanger-reference-rename";
import { queueSangerTraceRename } from "./src/view/sanger-msa/sanger-trace-rename";
import { startStartupWelcome } from "./src/view/startup-welcome-gate";
import { reverseComplementPlasmid } from "./src/plasmid/rc-whole";
import { pinStoreFor, TRANSLATION_PINS_KEY } from "./src/plasmid/translation-pins";
import { dropPinsForRewrite, registerPinPathSync } from "./src/view/translation-pin-sync";
import { serializePlasmidBody, extractPlasmidBlockBody, replacePlasmidBlockBody } from "./src/plasmid/feature-yaml";
import { buildReverseComplementCopyNote } from "./src/plasmid/derived-notes";
import {
  MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT,
  MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT,
} from "./src/view/digest-events";
import type { DigestModalOptions } from "./src/view/digest-modal";
import { sanitizeLibraryFeatures, type LibraryFeature } from "./src/plasmid/feature-library";
import {
  inspectCustomRestrictionEnzymes,
  restrictionEnzymeNameResolver,
  type CustomRestrictionEnzymeDefinition,
  type RejectedCustomRestrictionEnzymeDefinition,
} from "./src/plasmid/custom-restriction-enzymes";
import { sanitizeSavedEnzymeSets } from "./src/plasmid/saved-enzyme-sets";
import { LayoutWorkerClient } from "./src/plasmid/layout-worker-client";
import { AutoAnnotateWorkerClient } from "./src/auto-annotate-worker-client";
import { ParserWorkerClient } from "./src/parser-worker-client";
import { AlignmentWorkerClient } from "./src/alignment-worker-client";
import {
  buildMsaBackendProfiles,
  cancelAllLocalModuleRuns,
  getLocalModuleVaultRoot,
  normalizeLocalModuleConfig,
  initializeLocalModuleDeviceApprovals,
  validateLocalModuleConfig,
  type LocalModuleConfig,
} from "./src/modules/local-modules";
import { refreshLegacyModelRecipeContracts } from "./src/modules/module-recipes";
import type { AnchorConfig } from "./src/plasmid/msa-builder-parse";
import type { SangerMSAOptions } from "./src/plasmid/sanger-msa";
import type { NotionSyncSettingsLike } from "./src/notion-sync";
import { findUnusedVaultPath as findUnusedVaultPathByExt, sanitizeVaultSegment } from "./src/vault-names";
import { generatedFolder } from "./src/molbio-folders";
import { notify } from "./src/util/notify";
import { computeVaultRevision } from "./src/vault-revision";
import { awaitInventoryStartupRecovery, recoverInventoryOperations, setInventoryStartupRecovery } from "./src/inventory-operation-journal";
import { msaSelectionMode } from "./src/view/msa-selection-mode";
import type { HttpBridge } from "./src/http-bridge";
import { primerLinkHeading } from "./src/plasmid/primer-library";
import { LEGACY_MOLBIO_PLUGIN_ID, MOLBIO_PLUGIN_ID } from "./src/plugin-id";
// The shipped 3Dmol viewer initializes lazily from its hardened runtime
// embedded in main.js. See viewer-3dmol.ts.
import {
  disposeRestrictionWasm,
  setEmbeddedRestrictionWasm,
} from "./src/plasmid/restriction-wasm";
import { disposeOrfWasm, setEmbeddedOrfWasm } from "./src/plasmid/orf-wasm";
import {
  disposeOffTargetWasm,
  setEmbeddedOffTargetWasm,
} from "./src/plasmid/offtarget-wasm";
import { setRegulatoryPluginId } from "./src/plasmid/regulatory";
import { buildPublicApi, installPublicApi, uninstallPublicApi } from "./src/public-api";
import { registerPlasmidHoverPreview } from "./src/view/plasmid-hover-preview";
import { registerMolbioRowHoverSources, registerNotebookFileMenu } from "./src/view/file-row-conventions";
import {
  cloneSettingsDefaults,
  isStoredModuleDefinition,
  migrateCanvasRendererDefault,
  mergeLegacySettingsData,
  SettingsWriteState,
  settingsRecord,
} from "./src/settings-persistence";
import {
  buildMolBioSettingsBundle,
  retainedLocalSettingsForImport,
  PORTABLE_LOCAL_STORAGE_BASE_KEYS,
  parseMolBioSettingsImportText,
  type MolBioSettingsBundleLocalStorageEntry,
} from "./src/settings-bundle";
import { vaultLocalStorageKey } from "./src/util/vault-namespace";
import { localDateTimeStamp } from "./src/util/local-date";
import { setUseWasmRestrictionResolver } from "./src/plasmid/restrict";
import { setUseWasmOrfFinderResolver } from "./src/plasmid/bio";
import { formatBp } from "./src/plasmid/format-range";
import { setLayoutPrecomputeWasmFlagsResolver } from "./src/plasmid/layout-precompute";
import {
  EnzymeSet as RestrictionEnzymeSet,
  initSync as initRestrictionWasm,
} from "./src/wasm/restriction-engine/restriction_engine.js";
import {
  find_orfs_binary as findOrfsBinaryWasm,
  find_orfs_with_stops as findOrfsWithStopsWasm,
  initSync as initOrfWasm,
} from "./src/wasm/orf-engine/orf_engine.js";
import {
  OffTargetIndex as OffTargetIndexWasm,
  initSync as initOffTargetWasm,
} from "./src/wasm/offtarget-engine/offtarget_engine.js";
// WASM bytes are embedded for standard plugin installs; worker sources load lazily on first worker init.
import restrictionWasmBase64 from "molbio:wasm/restriction-base64";
import orfWasmBase64 from "molbio:wasm/orf-base64";
import offtargetWasmBase64 from "molbio:wasm/offtarget-base64";
import {
  loadSimilarityGraphWorkerSource,
  setSimilarityGraphWorkerSourceLoader,
} from "./src/workers/similarity-graph-worker-source";
import {
  disposeBioComputeWorkerClient,
  setBioComputeWorkerSourceLoader,
} from "./src/bio-compute-worker-client";
import { logActivity, processNoteTextWithActivity } from "./src/view/activity-log";
import { confirmDialog } from "./src/view/modal-utils";
import { updateOutputLengthLineInSource } from "./src/plasmid/sequence-edit-source";
import "./src/operation-builtins";

/** Workspace event the settings tab fires when the feature-density heatmap setting changes. */
const MOLBIO_HEATMAP_CHANGE_EVENT = "molbio:heatmap-setting-change";
const VIEW_TYPE_SNAPGENE = "molbio-snapgene-view";
const VIEW_TYPE_GENBANK = "molbio-genbank-text-view";
const VIEW_TYPE_FASTA = "molbio-fasta-file-view";
const VIEW_TYPE_MSA_ALIGNMENT = "molbio-msa-alignment-view";

/** Read the first complete plasmid block using the shared fence parser. */
function tryExtractPlasmidBlockBody(source: string): string | null {
  try {
    return extractPlasmidBlockBody(source);
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Settings
// ────────────────────────────────────────────────────────────────────────────

interface MolBioSettings {
  layout: { notebookTabs: LayoutPrefs; workbenchTabs: LayoutPrefs; homeSections: LayoutPrefs; rightRailPanels: LayoutPrefs };
  /** Most recently opened Markdown notes, newest first, capped at 50. */
  homeRecentPaths: string[];
  httpBridgeEnabled: boolean;
  httpBridgePort: number;
  agentAccessSettingsOpen: boolean;
  /** Whether the Layout section is open in Settings, remembered like Advanced. */
  layoutSettingsOpen: boolean;
  httpBridgeAllowWrites: boolean;
  httpBridgeAllowLocalModuleRuns: boolean;
  httpBridgeAllowNetwork: boolean;
  chimeraXPort: number;
  /** MSA and alignment display font size in px. Default: 13. */
  msaFontSize: number;
  /** Linear sequence view font size in px. Default: 12. */
  sequenceFontSize: number;
  /** Bases per line in alignment/MSA views. Default: 60. */
  alignmentChunkSize: number;
  /** Whether the external aligner integration is enabled. Default: false. */
  externalAlignerEnabled: boolean;
  /** Path to the external aligner binary. Default: "". */
  externalAlignerBinary: string;
  /** Which external aligner to use. Default: "clustalo". */
  externalAlignerType: "clustalo" | "muscle";
  /** True after the user dismisses (or clicks anything in) the first-run welcome modal. */
  firstRunComplete: boolean;
  /** One-time marker recording settings migration from the legacy `obsidian-molbio` plugin id. */
  legacyPluginDataMigratedAt?: string;
  /** Show a feature-density heatmap ring outside the feature ring. Default: false. */
  showFeatureHeatmap: boolean;
  /** Retained settings key for saved-settings compatibility. */
  workflowDockMode: "next" | "grid";
  /** User-saved enzyme sets for the digest modal. Each set is a named list of enzyme names. */
  savedEnzymeSets: Array<{ name: string; enzymes: string[] }>;
  /** User-defined restriction enzyme definitions for digest and map overlays. */
  customRestrictionEnzymes: CustomRestrictionEnzymeDefinition[];
  /** Invalid legacy definitions retained verbatim until the user can review or replace them. */
  customRestrictionEnzymeReviewQueue: RejectedCustomRestrictionEnzymeDefinition[];
  /** Width in px of the annotation sidebar panel. Default: 280. */
  annotationPanelWidth: number;
  /** User-defined custom feature signatures for auto-annotation. */
  customFeatures: LibraryFeature[];
  /**
   * When true, the async restriction-site scanner uses the Rust/WASM
   * restriction-engine. Default: true. Any
   * WASM error auto-falls back to the TS implementation.
   */
  useWasmRestriction: boolean;
  /**
   * When true, the ORF finder (modal + HTTP bridge) uses the Rust/WASM
   * orf-engine. Default: true. Any WASM
   * error auto-falls back to the TS implementation.
   */
  useWasmOrfFinder: boolean;
  /**
   * When true, computeLinearLayout runs in a Web Worker, freeing the main
   * thread during full rerenders. Default true. Takes effect after plugin
   * reload (worker is constructed once in onload).
   */
  useWorkerLayout: boolean;
  /**
   * When true, base characters and the complement strand are painted onto a
   * <canvas> element per row instead of individual <span> elements.
   * All interactive overlays (features, restriction, ORF, GC, translation,
   * caret) remain DOM elements.
   * Default true. Silently falls back to DOM if canvas 2D is unavailable.
   */
  useCanvasRenderer: boolean;
  /** One-time migration marker indicating whether the default canvas renderer setting has been applied. */
  canvasRendererDefaultMigrated: boolean;
  /**
   * When true, the auto-annotate feature scan runs in a Web Worker, freeing
   * the main thread during the scan. Falls back to synchronous on any error.
   * Default: true.
   */
  useAutoAnnotateWorker: boolean;
  /**
   * When true, GenBank/FASTA parsing runs in a Web Worker, freeing the main
   * thread when opening large files (200 KB+ GenBank, multi-MB FASTA).
   * Falls back to synchronous on any error. Default true.
   */
  useParserWorker: boolean;
  /**
   * @deprecated Kept for one-version migration only. Read on load; never write.
   * Use `molbioTheme` instead.
   */
  useMonotoneTheme?: boolean;
  /**
   * Active color-palette variant for the plugin UI.
   * "default" — standard Obsidian accent + molbio palette
   * "monotone" — 10-step grayscale (high-contrast)
   * "freshtech" — precision deep-dark / warm-off-white + saffron accent
   * Default: "default".
   */
  molbioTheme: "default" | "monotone" | "freshtech";
  /** Optional contrast overlay applied on top of the selected theme. Default: false. */
  highContrastMode: boolean;
  /** Trusted local module configs for MSA, analysis, report, and export workflows. */
  moduleConfigs: LocalModuleConfig[];
  /** Optional local Notion mirror setup. No token is stored here. */
  notionSync?: NotionSyncSettingsLike;
  /** Preferred MSA backend profile id. "builtin" always remains available. */
  preferredMsaBackendId: string;
  /** Cloning defaults other surfaces read defensively; each one only picks a starting value. */
  defaultHostMethylation: HostMethylationId;
  defaultGibsonOverlapBp: number;
  defaultSangerTrimQ: number;
  defaultCodonOrganism: string;
  defaultPolymerasePreset: PolymerasePresetId;
  /**
   * Persistent layout for the live notebook knowledge graph. Captured when
   * the user closes the modal so the next open restores their curated node
   * positions and role-filter state instead of re-running the force
   * simulation from scratch. Sparse: only manually-pinned nodes are stored.
   */
  notebookGraphLayout?: {
    positions: Record<string, { x: number; y: number; fixed: boolean }>;
    filters: { hiddenRoles: string[] };
    version: 1;
    savedAt: number;
  };
  /** Per-vault PPI viewer state. networkCacheKey gates position
   *  restoration so a different identifier/species/score doesn't re-apply
   *  positions to a different node set. */
  ppiViewerState?: {
    identifier: string;
    species: number;
    requiredScore: number;
    positions: Record<string, { x: number; y: number; fixed: boolean }>;
    networkCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault construct-deps viewer state. graphCacheKey gates
   *  position restoration; depth + showOperations always restore as scalars. */
  constructDepsViewerState?: {
    targetPath: string;
    depth: number;
    showOperations: boolean;
    graphCacheKey?: string;
    positions: Record<string, { x: number; y: number; fixed: boolean }>;
    version: 1;
    savedAt: number;
  };
  /** Per-vault Connections Center viewer state. graphCacheKey
   *  gates position restoration so a different target/lens/depth doesn't paste
   *  stale coordinates onto a fresh node set. */
  connectionsViewerState?: {
    targetPath: string;
    activeLens: "all" | "lineage" | "deps" | "notebook" | "similarity" | "provenance" | "semantic";
    maxDepth: number;
    graphCacheKey?: string;
    /**
     * Position record. Keyed by id (version 1) or vault path
     * (version 2). v2 is resilient to id-format changes.
     */
    positions: Record<string, { x: number; y: number; fixed: boolean }>;
    version: 1 | 2;
    savedAt: number;
  };
  /** Per-vault GO DAG viewer state. SVG-only, no positions —
   *  persists the seed IDs + active namespace tab. */
  goDagViewerState?: {
    goIds: string[];
    activeNamespace: "biological_process" | "molecular_function" | "cellular_component";
    layoutCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault NCBI taxonomy tree viewer state. SVG-only, no
   *  positions — persists the textarea taxa list and the compact toggle. */
  taxonomyViewerState?: {
    inputTaxa: string[];
    compact: boolean;
    treeCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault similarity-graph viewer state. Force-directed canvas;
   *  positions are persisted with a graphCacheKey gate so they only re-apply
   *  when the same source/type/k/threshold combination is rebuilt. */
  similarityViewerState?: {
    source: "active-msa" | "plasmid-library" | "paste-fasta";
    type: "dna" | "protein";
    kmer: number;
    threshold: number;
    selectedPlasmids?: string[];
    pastedFasta?: string;
    positions: Record<string, { x: number; y: number; fixed: boolean }>;
    graphCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault codon-cluster viewer state. SVG dendrogram; no
   *  positions — persists the source kind + pseudocount + selection. */
  codonClusterViewerState?: {
    source: "fasta" | "active-note" | "plasmids";
    pseudocount: number;
    selectedPlasmids?: string[];
    pastedFasta?: string;
    dendrogramCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault restriction × plasmid heatmap viewer state. HTML
   *  table; no positions — persists the picked plasmid + enzyme sets. */
  restrictionHeatmapViewerState?: {
    selectedPlasmids: string[];
    selectedEnzymes: string[];
    cacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault provenance-timeline viewer state. SVG timeline;
   *  persists the optional target filter, date-range chip, and active kind
   *  filter set so reopening lands on the same scoped view. */
  provenanceTimelineViewerState?: {
    targetPath?: string;
    dateRangeId: "7" | "30" | "90" | "all";
    activeKinds: string[];
    version: 1;
    savedAt: number;
  };
  /** Per-vault operon-context viewer state. SVG strip; no
   *  positions — persists accession + bp position + window so re-opening
   *  on the same note re-fetches the same neighborhood. */
  operonViewerState?: {
    accession: string;
    position: number;
    windowSize: number;
    contextCacheKey?: string;
    version: 1;
    savedAt: number;
  };
  /** Per-vault Inventory browser viewer state. HTML table; no
   *  positions — persists the search/filter dropdowns + last-viewed item
   *  path so reopening lands on the same scoped view. */
  inventoryViewerState?: {
    search: string;
    kind: "all" | "tube" | "strain" | "oligo" | "plasmid-stock" | "cell-line" | "antibody" | "chemical" | "enzyme" | "kit" | "other";
    status: "all" | "in-stock" | "low" | "depleted" | "archived" | "lost" | "needs-review";
    location: string;
    lastViewedItemPath?: string;
    view: "table" | "register" | "update";
    cacheKey?: string;
    columnsByKind?: InventoryColumnsByKind;
    activeViewId?: string;
    activeViewColumnDraft?: {
      kind: SavedInventoryView["kind"];
      updatedAt: number;
      columnConfig: NonNullable<SavedInventoryView["columnConfig"]> | null;
    };
    filters?: InventoryFilterPill[];
    restockOnly?: boolean;
    sortKey?: InventoryTableSortKey;
    sortDir?: "asc" | "desc";
    version: 1;
    savedAt: number;
  };
  /** Per-vault inventory bulk-import wizard state. Only the
   *  column-mapping override is persisted — paste content is intentionally
   *  not saved (privacy + a fresh slate is usually what the user wants). */
  inventoryBulkImportState?: {
    mapping: Partial<{
      kind: string;
      name: string;
      id: string;
      status: string;
      amount: string;
      unit: string;
      concentration: string;
      freezer: string;
      shelf: string;
      box: string;
      well: string;
      expiry: string;
      notes: string;
      tags: string;
      links: string;
      plasmidPath: string;
      derivativeOf: string;
    }>;
    customColumns?: CustomImportColumnSpec[];
    activePresetId?: string;
    version: 1;
    savedAt: number;
  };
  /** Local saved views for the Inventory browser table. */
  savedInventoryViews?: SavedInventoryView[];
  /** Local reusable column-mapping presets for Inventory bulk import. */
  savedInventoryImportMappings?: SavedInventoryImportMapping[];
  /** Per-vault Sankey viewer state. SVG canvas; no positions —
   *  Sankey layout is deterministic given the same view. Persists the
   *  user-curated date range, kind allowlist, min-flow slider, and
   *  optional root-artifact id so reopening the modal lands on the same
   *  scoped flow. */
  sankeyViewerState?: {
    fromDate?: string;
    toDate?: string;
    kindFilter?: string[];
    minWeight?: number;
    rootArtifactId?: string;
    zoom?: number;
    version: 1;
    savedAt: number;
  };
  /**
   * When true, the BLAST consent step ("BLAST searches NCBI's
   * public databases…") is skipped and the submit-to-NCBI button is
   * effectively pre-confirmed for subsequent invocations. Set via the
   * "Remember this choice — don't ask again" toggle in the BLAST consent
   * modal. Reset from the settings tab ("Privacy" section) or the
   * "Reset BLAST consent" command-palette command. Default: false (always
   * ask). Consent is stored in per-vault device storage rather than
   * `localStorage` (which is shared across vaults under `app://obsidian.md`);
   * the reset command also removes any leftover `molbio.blast.skipPrivacyPrompt`
   * entry from `localStorage`.
   */
  blastSkipPrivacyPrompt: boolean;
  /**
   * When false, the
   * "Customize modules" (blocks) and "Index health panel" (activity) ribbon
   * icons are not registered on plugin load. Keeps the ribbon uncluttered
   * for new users; power users opt-in via Settings → Display. Takes effect
   * after plugin reload (Obsidian has no API to remove a ribbon icon once
   * registered). Default: false.
   */
  showAdvancedRibbonIcons: boolean;
  /**
   * When false, the command palette suppresses
   * power-user / niche commands (debug, vault maintenance, rare
   * visualizations). Default: false. Flag is consulted by the
   * `checkCallback` of advanced commands; takes effect on the next palette
   * open (no plugin reload needed).
   */
  showAdvancedCommands: boolean;
  /**
   * Deprecated settings field scrubbed on load so MSA selections stay
   * session-only and biological sequences/quality arrays are not persisted
   * in settings.json.
   */
  selectionCart?: unknown;
  /**
   * when true, data-visualization codeblocks (MSA, alignment,
   * plasmid map, sanger trace, restriction heatmap, similarity graph) escape
   * Obsidian's `--file-line-width` readable-line-length constraint and fill
   * the available pane width. When false (or the user has explicitly turned
   * off Obsidian's "Readable line length" setting), the default columnar
   * layout applies. Default: true.
   */
  wideDataViz: boolean;
  /**
   * Folder for new notebook entries (Notebook: New entry…). Blank follows
   * Obsidian's "Default location for new notes". Default: "".
   */
  notebookFolder: string;
  /** Blank follows the source note, except bundled samples write to Plasmids. */
  defaultOutputFolder: string;
  defaultImportFolder: string;
  defaultReportFolder: string;
  /** Folder of editable Markdown notebook templates; blank disables loading. */
  notebookTemplatesFolder: string;
  /** Draw the whole-record GenBank source feature in maps, sequences, and feature lists. */
  showSourceFeature: boolean;
  /** Preserve native Markdown navigation when a plasmid note opens in Live Preview. */
  keepPlasmidsInLivePreview: boolean;
  /** Reuse one Workbench tab for every plasmid instead of a tab per plasmid. Default: false. */
  openPlasmidsInOneWorkbenchTab: boolean;
  /** Show the engine, worker and bridge rows in the Workbench status details. Default: false (a fault still shows). */
  showStatusDiagnostics: boolean;
  /** Template id the New entry dialog last created with; blank until the first entry. */
  notebookLastTemplate: string;
  /** Team memory: folder outside the vault that receives the GBrain projection. */
  gbrainOutputFolder: string;
  /** Team memory: absolute addons/gbrain folder of a repository clone, for runnable commands. Never read. */
  gbrainAddonFolder: string;
  /** Team memory: absolute path of the reviewed GBrain connection JSON, for runnable commands. Never read. */
  gbrainConnectionFile: string;
  /** Team memory: projection profile. "knowledge" adds redacted note bodies. */
  gbrainProfile: "coordination" | "knowledge";
  /** Team memory: include managed export copies in the projection. */
  gbrainIncludeExports: boolean;
  gbrainIncludeSequences: boolean;
  /** Team memory: who reads the pages. "markdown" hides the GBrain steps; the pages are the same. */
  teamMemoryDestination: "gbrain" | "markdown";
  /** Shared default scope for Home, Library, Notebook, and graph facts. */
  vaultIncludeExports: boolean;
  /** Team memory: the last projection written from the Team memory modal. */
  gbrainLastProjection?: { at: string; pages: number; profile: "coordination" | "knowledge"; output: string };
}

const DEFAULT_SETTINGS: MolBioSettings = {
  layout: {
    notebookTabs: { order: [], hidden: [] },
    workbenchTabs: { order: [], hidden: [] },
    homeSections: { order: [], hidden: [] },
    rightRailPanels: { order: [], hidden: [] },
  },
  homeRecentPaths: [],
  httpBridgeEnabled: false,
  httpBridgePort: 7474,
  agentAccessSettingsOpen: false,
  layoutSettingsOpen: false,
  httpBridgeAllowWrites: false,
  httpBridgeAllowLocalModuleRuns: false,
  httpBridgeAllowNetwork: false,
  chimeraXPort: 8000,
  msaFontSize: 13,
  sequenceFontSize: 12,
  alignmentChunkSize: 60,
  externalAlignerEnabled: false,
  externalAlignerBinary: "",
  externalAlignerType: "clustalo",
  firstRunComplete: false,
  legacyPluginDataMigratedAt: undefined,
  showFeatureHeatmap: false,
  workflowDockMode: "next",
  savedEnzymeSets: [],
  customRestrictionEnzymes: [],
  customRestrictionEnzymeReviewQueue: [],
  annotationPanelWidth: 280,
  customFeatures: [],
  useWasmRestriction: true,
  useWasmOrfFinder: true,
  useWorkerLayout: true,
  useCanvasRenderer: true,
  canvasRendererDefaultMigrated: true,
  useAutoAnnotateWorker: true,
  useParserWorker: true,
  molbioTheme: "default",
  highContrastMode: false,
  moduleConfigs: [],
  notionSync: undefined,
  preferredMsaBackendId: "builtin",
  defaultHostMethylation: "unknown",
  defaultGibsonOverlapBp: 25,
  defaultSangerTrimQ: 20,
  defaultCodonOrganism: "ecoli-k12",
  defaultPolymerasePreset: "standard",
  notebookGraphLayout: undefined,
  ppiViewerState: undefined,
  constructDepsViewerState: undefined,
  connectionsViewerState: undefined,
  goDagViewerState: undefined,
  taxonomyViewerState: undefined,
  similarityViewerState: undefined,
  codonClusterViewerState: undefined,
  restrictionHeatmapViewerState: undefined,
  provenanceTimelineViewerState: undefined,
  operonViewerState: undefined,
  inventoryViewerState: undefined,
  inventoryBulkImportState: undefined,
  savedInventoryViews: [],
  savedInventoryImportMappings: [],
  sankeyViewerState: undefined,
  blastSkipPrivacyPrompt: false,
  showAdvancedRibbonIcons: false,
  showAdvancedCommands: false,
  selectionCart: undefined,
  wideDataViz: true,
  notebookFolder: "",
  defaultOutputFolder: "",
  defaultImportFolder: "",
  defaultReportFolder: "",
  notebookTemplatesFolder: "",
  showSourceFeature: false,
  keepPlasmidsInLivePreview: false,
  openPlasmidsInOneWorkbenchTab: false,
  showStatusDiagnostics: false,
  notebookLastTemplate: "",
  gbrainOutputFolder: "",
  gbrainAddonFolder: "",
  gbrainConnectionFile: "",
  gbrainProfile: "coordination",
  gbrainIncludeExports: false,
  gbrainIncludeSequences: false,
  teamMemoryDestination: "gbrain",
  vaultIncludeExports: false,
  gbrainLastProjection: undefined,
};

/** Host methylation choices; the ids are the ones Digest and Ligation read, and the wording is HOST_METHYLATION_PRESETS' (plasmid/digest.ts). */
const HOST_METHYLATION_OPTIONS = {
  unknown: "Undeclared (sequence-only)",
  "dam-dcm-methylated": "Standard E. coli (dam+ / dcm+)",
  "dam-unmethylated": "Unmethylated (PCR / dam− dcm−)",
  "dam-methylated": "dam+ only (dcm−)",
  "dcm-methylated": "dcm+ only (dam−)",
} as const;
type HostMethylationId = keyof typeof HOST_METHYLATION_OPTIONS;

/** Polymerase presets, by the ids PCR and Primer design read; the wording is POLYMERASE_PRESETS' (plasmid/primer.ts). */
const POLYMERASE_OPTIONS = {
  standard: "Standard",
  q5: "NEB Q5",
  phusion: "Phusion",
  taq: "Taq",
} as const;
type PolymerasePresetId = keyof typeof POLYMERASE_OPTIONS;

/** Built-in codon usage tables, by the ids the codon optimizer uses. */
const CODON_ORGANISM_OPTIONS: Record<string, string> = {
  "ecoli-k12": "E. coli K-12",
  "s288c-yeast": "S. cerevisiae",
  human: "Human",
  mouse: "Mouse",
  drosophila: "Drosophila",
};

function cloneDefaultSettings(): MolBioSettings {
  return cloneSettingsDefaults(DEFAULT_SETTINGS as unknown as Record<string, unknown>) as unknown as MolBioSettings;
}

/** Clone a plain settings record without sharing nested arrays/objects. */
function cloneSettingsRecord(raw: unknown): Record<string, unknown> {
  const record = { ...settingsRecord(raw) };
  delete record.homeRecentPaths;
  delete record.blastSkipPrivacyPrompt;
  delete record.httpBridgeEnabled;
  delete record.httpBridgeAllowWrites;
  delete record.httpBridgeAllowLocalModuleRuns;
  delete record.httpBridgeAllowNetwork;
  delete record.externalAlignerEnabled;
  delete record.externalAlignerBinary;
  delete record.externalAlignerType;
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function normalizeLoadedSettings(record: Record<string, unknown>): {
  settings: MolBioSettings;
  changed: boolean;
} {
  let changed = false;
  const defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  const settings = cloneDefaultSettings();
  const out = settings as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (Object.prototype.hasOwnProperty.call(defaults, key)) {
      out[key] = value;
    } else {
      changed = true;
    }
  }
  for (const [key, defaultValue] of Object.entries(defaults)) {
    const value = out[key];
    if (Array.isArray(defaultValue) && !Array.isArray(value)) {
      out[key] = cloneSettingsDefaults({ value: defaultValue }).value;
      changed = true;
    } else if (typeof defaultValue === "boolean" && typeof value !== "boolean") {
      out[key] = defaultValue;
      changed = true;
    } else if (typeof defaultValue === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      out[key] = defaultValue;
      changed = true;
    } else if (typeof defaultValue === "string" && typeof value !== "string") {
      out[key] = defaultValue;
      changed = true;
    }
  }
  const port = out.httpBridgePort;
  if (!Number.isInteger(port) || (port as number) < 1024 || (port as number) > 65535) {
    out.httpBridgePort = DEFAULT_SETTINGS.httpBridgePort;
    changed = true;
  }
  const chimeraPort = out.chimeraXPort;
  if (!Number.isInteger(chimeraPort) || (chimeraPort as number) < 1 || (chimeraPort as number) > 65535) {
    out.chimeraXPort = DEFAULT_SETTINGS.chimeraXPort;
    changed = true;
  }
  const clampNumberSetting = (key: keyof MolBioSettings, min: number, max: number): void => {
    const raw = out[key as string];
    const fallback = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key as string] as number;
    const next = typeof raw === "number" && Number.isFinite(raw)
      ? Math.min(max, Math.max(min, Math.round(raw)))
      : fallback;
    if (raw !== next) {
      out[key as string] = next;
      changed = true;
    }
  };
  clampNumberSetting("msaFontSize", 10, 20);
  clampNumberSetting("sequenceFontSize", 10, 20);
  clampNumberSetting("alignmentChunkSize", 40, 120);
  clampNumberSetting("annotationPanelWidth", 180, 480);
  clampNumberSetting("defaultGibsonOverlapBp", 15, 60);
  clampNumberSetting("defaultSangerTrimQ", 10, 35);
  for (const [key, allowed] of [["defaultHostMethylation", HOST_METHYLATION_OPTIONS], ["defaultPolymerasePreset", POLYMERASE_OPTIONS]] as const) {
    if (!Object.hasOwn(allowed, out[key] as string)) {
      out[key] = defaults[key];
      changed = true;
    }
  }
  if (!out.defaultCodonOrganism) {
    out.defaultCodonOrganism = DEFAULT_SETTINGS.defaultCodonOrganism;
    changed = true;
  }
  const layoutRecord = settingsRecord(record.layout);
  const normalizePrefs = (raw: unknown): LayoutPrefs => {
    const entry = settingsRecord(raw);
    if (!Array.isArray(entry.order) || !entry.order.every((id) => typeof id === "string")
      || !Array.isArray(entry.hidden) || !entry.hidden.every((id) => typeof id === "string")) {
      changed = true;
      return { order: [], hidden: [] };
    }
    return { order: [...entry.order], hidden: [...entry.hidden] };
  };
  settings.layout = {
    notebookTabs: normalizePrefs(layoutRecord.notebookTabs),
    workbenchTabs: normalizePrefs(layoutRecord.workbenchTabs),
    homeSections: normalizePrefs(layoutRecord.homeSections),
    rightRailPanels: normalizePrefs(layoutRecord.rightRailPanels),
  };
  if (settings.externalAlignerType !== "clustalo" && settings.externalAlignerType !== "muscle") {
    settings.externalAlignerType = DEFAULT_SETTINGS.externalAlignerType;
    changed = true;
  }
  if (settings.workflowDockMode !== "next" && settings.workflowDockMode !== "grid") {
    settings.workflowDockMode = DEFAULT_SETTINGS.workflowDockMode;
    changed = true;
  }
  if (settings.molbioTheme !== "default" && settings.molbioTheme !== "monotone" && settings.molbioTheme !== "freshtech") {
    settings.molbioTheme = DEFAULT_SETTINGS.molbioTheme;
    changed = true;
  }
  if (settings.gbrainProfile !== "coordination" && settings.gbrainProfile !== "knowledge") {
    settings.gbrainProfile = DEFAULT_SETTINGS.gbrainProfile;
    changed = true;
  }
  if (settings.teamMemoryDestination !== "gbrain" && settings.teamMemoryDestination !== "markdown") {
    settings.teamMemoryDestination = DEFAULT_SETTINGS.teamMemoryDestination;
    changed = true;
  }
  return { settings, changed };
}

const SETTINGS_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);
const SETTINGS_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const SETTINGS_CONTROL_CHARS_TEST_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LOADED_INVENTORY_VIEW_SCOPES: ReadonlySet<string> = new Set([
  "all",
  "tube",
  "strain",
  "oligo",
  "plasmid-stock",
  "cell-line",
  "antibody",
  "chemical",
  "enzyme",
  "kit",
  "other",
]);
const LOADED_INVENTORY_VIEW_STATUSES: ReadonlySet<string> = new Set([
  "all",
  "in-stock",
  "low",
  "depleted",
  "archived",
  "lost",
  "needs-review",
]);
const LOADED_CUSTOM_IMPORT_VALUE_TYPES: ReadonlySet<string> = new Set([
  "text",
  "number",
  "boolean",
  "date",
  "list",
]);

function isPlainSettingsObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripSettingsPrototypeKeys(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripSettingsPrototypeKeys(item, depth + 1));
  if (!isPlainSettingsObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (SETTINGS_PROTOTYPE_KEYS.has(key)) continue;
    const cleaned = stripSettingsPrototypeKeys(value[key], depth + 1);
    if (cleaned !== undefined) {
      Object.defineProperty(out, key, {
        value: cleaned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Pure load-time sanitization for saved inventory views without importing view modules. */
function sanitizeLoadedInventoryViews(raw: unknown): SavedInventoryView[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedInventoryView[] = [];
  const seenIds = new Set<string>();
  const seenNamesLower = new Set<string>();

  for (let i = 0; i < raw.length && out.length < 100; i++) {
    const entry = raw[i];
    if (!isPlainSettingsObject(entry)) continue;
    if (typeof entry.id !== "string") continue;
    const id = entry.id.trim();
    if (!id || id.length > 80 || SETTINGS_PROTOTYPE_KEYS.has(id) || SETTINGS_CONTROL_CHARS_TEST_RE.test(id) || seenIds.has(id)) {
      continue;
    }
    if (typeof entry.name !== "string") continue;
    const name = entry.name.replace(SETTINGS_CONTROL_CHARS_RE, "").trim().slice(0, 80).trim();
    if (!name) continue;
    const nameLower = name.toLowerCase();
    if (seenNamesLower.has(nameLower)) continue;

    const search = typeof entry.search === "string" ? entry.search.trim().slice(0, 200) : "";
    const kind = typeof entry.kind === "string" && LOADED_INVENTORY_VIEW_SCOPES.has(entry.kind)
      ? (entry.kind as SavedInventoryView["kind"])
      : "all";
    const status = typeof entry.status === "string" && LOADED_INVENTORY_VIEW_STATUSES.has(entry.status)
      ? (entry.status as SavedInventoryView["status"])
      : "all";
    const location = typeof entry.location === "string" ? entry.location.trim().slice(0, 200) : "";
    const filters: InventoryFilterPill[] = [];
    if (Array.isArray(entry.filters)) {
      for (const pill of entry.filters) {
        if (filters.length >= 32) break;
        if (!isPlainSettingsObject(pill)) continue;
        if (typeof pill.field !== "string" || !pill.field.trim() || typeof pill.operator !== "string" || !pill.operator.trim()) {
          continue;
        }
        const cleanPill = stripSettingsPrototypeKeys(pill) as unknown as InventoryFilterPill;
        if (cleanPill) filters.push(cleanPill);
      }
    }
    const sortKey = typeof entry.sortKey === "string" && entry.sortKey.trim() && !SETTINGS_PROTOTYPE_KEYS.has(entry.sortKey.trim())
      ? (entry.sortKey.trim() as InventoryTableSortKey)
      : "name";
    const sortDirection: "asc" | "desc" = entry.sortDirection === "desc" ? "desc" : "asc";
    const includeColumnLayout = typeof entry.includeColumnLayout === "boolean" ? entry.includeColumnLayout : undefined;
    const columnConfig = includeColumnLayout === false
      ? undefined
      : (isPlainSettingsObject(entry.columnConfig)
        ? (stripSettingsPrototypeKeys(entry.columnConfig) as SavedInventoryView["columnConfig"])
        : undefined);
    const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) && entry.createdAt >= 0
      ? entry.createdAt
      : 0;
    const rawUpdatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0
      ? entry.updatedAt
      : createdAt;
    const updatedAt = Math.max(createdAt, rawUpdatedAt);

    seenIds.add(id);
    seenNamesLower.add(nameLower);
    const view: SavedInventoryView = {
      id,
      name,
      search,
      kind,
      status,
      location,
      filters,
      sortKey,
      sortDirection,
      createdAt,
      updatedAt,
    };
    if (entry.restockOnly === true) view.restockOnly = true;
    if (includeColumnLayout !== undefined) view.includeColumnLayout = includeColumnLayout;
    if (columnConfig && Object.keys(columnConfig).length > 0) view.columnConfig = columnConfig;
    out.push(view);
  }
  return out;
}

/** Pure load-time sanitization for saved inventory import mapping presets without importing view modules. */
function sanitizeLoadedInventoryImportMappings(raw: unknown): SavedInventoryImportMapping[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedInventoryImportMapping[] = [];
  const seenIds = new Set<string>();
  const seenNamesLower = new Set<string>();

  for (let i = 0; i < raw.length && out.length < 50; i++) {
    const entry = raw[i];
    if (!isPlainSettingsObject(entry) || entry.version !== 1) continue;
    if (typeof entry.id !== "string") continue;
    const id = entry.id.replace(SETTINGS_CONTROL_CHARS_RE, "").trim();
    if (!id || id.length > 80 || SETTINGS_PROTOTYPE_KEYS.has(id) || seenIds.has(id)) continue;
    if (typeof entry.name !== "string") continue;
    const name = entry.name.replace(SETTINGS_CONTROL_CHARS_RE, "").trim().slice(0, 80).trim();
    if (!name) continue;
    const nameLower = name.toLowerCase();
    if (seenNamesLower.has(nameLower)) continue;

    const cleanMapping: Record<string, string> = {};
    if (isPlainSettingsObject(entry.mapping)) {
      for (const key of Object.keys(entry.mapping)) {
        if (SETTINGS_PROTOTYPE_KEYS.has(key)) continue;
        const val = entry.mapping[key];
        if (typeof val !== "string") continue;
        if (val === "" || val.trim()) {
          Object.defineProperty(cleanMapping, key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }

    const cleanCustom: CustomImportColumnSpec[] = [];
    if (Array.isArray(entry.customColumns)) {
      const seenHeaders = new Set<string>();
      const seenKeysLower = new Set<string>();
      for (const item of entry.customColumns) {
        if (cleanCustom.length >= 100) break;
        if (!isPlainSettingsObject(item)) continue;
        const header = typeof item.header === "string" ? item.header : "";
        const propertyKey = typeof item.propertyKey === "string" ? item.propertyKey.trim() : "";
        if (!header.trim() || seenHeaders.has(header)) continue;
        if (!propertyKey || propertyKey.length > 64 || SETTINGS_PROTOTYPE_KEYS.has(propertyKey) || SETTINGS_CONTROL_CHARS_TEST_RE.test(propertyKey)) {
          continue;
        }
        const keyLower = propertyKey.toLowerCase();
        if (seenKeysLower.has(keyLower)) continue;
        const validType = typeof item.type === "string" && LOADED_CUSTOM_IMPORT_VALUE_TYPES.has(item.type)
          ? (item.type as CustomImportColumnSpec["type"])
          : undefined;
        seenHeaders.add(header);
        seenKeysLower.add(keyLower);
        cleanCustom.push({
          header,
          propertyKey,
          ...(validType ? { type: validType } : {}),
        });
      }
    }

    const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) && entry.createdAt >= 0
      ? entry.createdAt
      : 0;
    const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0
      ? entry.updatedAt
      : createdAt;

    seenIds.add(id);
    seenNamesLower.add(nameLower);
    out.push({
      id,
      name,
      mapping: cleanMapping as SavedInventoryImportMapping["mapping"],
      ...(cleanCustom.length > 0 ? { customColumns: cleanCustom } : {}),
      ...(typeof entry.unknownKindsAsOther === "boolean" ? { unknownKindsAsOther: entry.unknownKindsAsOther } : {}),
      version: 1,
      createdAt,
      updatedAt,
    });
  }
  return out;
}

/** Push display‐setting values into CSS custom properties so they cascade. */
function applyDisplaySettings(settings: MolBioSettings): void {
  const root = document.documentElement;
  root.style.setProperty("--molbio-msa-font-size", `${settings.msaFontSize}px`);
  root.style.setProperty("--molbio-seq-font-size", `${settings.sequenceFontSize}px`);
  document.dispatchEvent(new CustomEvent("molbio-sequence-font-size-change"));
  // body class drives the wide-mode escape on data-viz codeblocks
  // (markdown-preview-sizer / cm-embed-block readable-line-length cage).
  document.body.classList.toggle("molbio-wide-data-viz", settings.wideDataViz);
}

/**
 * Compute the "Default: on" or "Default: off" suffix for a boolean setting,
 * read from the canonical DEFAULT_SETTINGS constant. Matches the
 * "Default: N" register the slider descriptions use, so the whole Settings tab
 * speaks about defaults one consistent way. Keeps descriptions in sync with the
 * declared defaults so a future flip updates every toggle without per-string edits.
 */
function defaultStateSuffix(key: keyof MolBioSettings): string {
  const declared = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key as string];
  return declared === true ? "Default: on" : "Default: off";
}

/** Apply an optional contrast overlay without changing the active color theme. */
function applyMolbioHighContrast(enabled: boolean): void {
  document.body.classList.toggle("molbio-high-contrast", enabled);
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin
// ────────────────────────────────────────────────────────────────────────────

// Editor states and the session pin store can outlive a plugin instance.
// Release the settings callbacks that otherwise keep that instance alive.
function clearSettingsResolvers(): void {
  setUseWasmRestrictionResolver(() => false);
  setUseWasmOrfFinderResolver(() => false);
  setLayoutPrecomputeWasmFlagsResolver(() => ({ useWasmRestriction: false, useWasmOrfFinder: false }));
}

export default class MolBioPlugin extends Plugin {
  registerHomeFileDrop(view: MolBioHomeView): void {
    registerSequenceFileDrop(view, view.contentEl, files => {
      void importDroppedSequenceFiles(this.app, view.contentEl, files, this.settings.useParserWorker ? this.parserClient : undefined);
    });
  }

  registerLibraryFileDrop(host: HTMLElement, acceptsFiles: () => boolean): void {
    registerSequenceFileDrop(null, host, files => {
      void importDroppedSequenceFiles(this.app, host, files, this.settings.useParserWorker ? this.parserClient : undefined);
    }, acceptsFiles);
  }

  settings!: MolBioSettings;
  private sangerReferenceMemory?: SangerReferenceMemory;
  readonly sangerReferenceChoiceStamps = new SangerReferenceChoiceStamps();
  vaultNoteIndex!: VaultNoteIndex;
  httpBridge?: HttpBridge;
  private bridgeLoadPromise: Promise<HttpBridge> | null = null;
  /** Shared undo/redo stack for feature edits made through the panel UI. */
  featureUndoStack!: FeatureUndoStack;
  /** Worker client for off-main-thread layout computation (useWorkerLayout flag). */
  layoutClient?: LayoutWorkerClient;
  /** Worker client for off-main-thread auto-annotate scans (useAutoAnnotateWorker flag). */
  autoAnnotateClient?: AutoAnnotateWorkerClient;
  /** Worker client for off-main-thread GenBank/FASTA parsing (useParserWorker flag). */
  parserClient?: ParserWorkerClient;
  /** Worker client for off-main-thread NW/SW/MSA. Lazy-inits on first call. */
  alignmentClient?: AlignmentWorkerClient;
  /** Cached lazy import for the protein structure modal. */
  private structureModalModulePromise: Promise<typeof import("./src/view/structure-modal")> | null = null;
  private readonly teamMemoryModals = new Set<{ close(): void }>();
  private operationFeedWriteChain: Promise<void> = Promise.resolve();
  private msaPickerMayHaveLoaded = false;
  private teamInventoryRuntimeLoaded = false;
  private teamInventoryDashboardSessionLoaded = false;
  private bridgeDisposed = false;
  private bridgeSession = {};
  get bridgeAccessSession(): object { return this.bridgeSession; }
  private inventoryRecoveryCancelled = false;
  private cancelDeferredInventoryOwnershipScan?: () => void;

  /**
   * Idempotent-toggle state for the Cmd+Shift+/ shortcuts
   * modal. Holds the live ShortcutsModal instance (when one is open)
   * plus an in-flight guard so a double-fired chord during the modal's
   * lazy-import phase cannot stack a duplicate. See
   * `src/view/shortcuts-toggle.ts` for the state machine.
   */
  private shortcutsToggleState: ShortcutsToggleState = createToggleState();
  /** One-shot: the tab "Table views" asks "Notebook: Create starter Bases" to open its first new Base in. */
  private starterBasesLeaf: (() => WorkspaceLeaf) | null = null;

  /**
   * When set, the next PlasmidView refresh for this file will pre-select
   * the specified feature index and zoom to it. Used for feature-search →
   * map navigation handoff. Cleared after the selection is applied.
   */
  public pendingFeatureSelection: { filePath: string; featureIndex: number } | null = null;

  /** Public API for external plugins to register custom bio operations. */
  public readonly registerOperation = registerOperation;

  /** Open the MSA dialog, optionally with rows for vault notes, FASTA files or a folder. */
  private async openMsaModal(sourcePaths?: string[], alignmentFile?: TFile): Promise<void> {
    const scope = captureActivePlasmidScope(this.app);
    this.msaPickerMayHaveLoaded = true;
    const mod = await this.lazyOpen(import("./src/view/msa-modal"), "MSA");
    if (!mod) return;
    withActivePlasmidScope(this.app, scope, () => {
      new mod.MsaModal({
        app: this.app,
        chunkSize: this.settings.alignmentChunkSize,
        alignmentClient: this.alignmentClient,
        sourcePaths,
        alignmentFile,
      }).open();
    });
  }

  /**
   * Uniform error handling for the lazy-loaded modals.
   *
   * A failed dynamic import (bundle truncation, hot-reload race, transient
   * filesystem hiccup) would otherwise be an unhandled promise rejection that
   * the user only sees with the dev console open, and the command would appear
   * to "do nothing".
   *
   * Wrap each lazy import in `this.lazyOpen(import(...), "name")` and bail on
   * `null`. The helper surfaces a Notice + console.error so silent dead
   * commands cannot happen.
   */
  /** The desktop vault folder that module approval checks paths against. */
  localModuleVaultRoot(): string | undefined {
    return getLocalModuleVaultRoot(this.app.vault.adapter);
  }

  private lazyOpenInFlight = new Set<string>();

  public async lazyOpen<T>(importPromise: Promise<T>, name: string): Promise<T | null> {
    const inFlight = (this.lazyOpenInFlight ??= new Set<string>());
    if (inFlight.has(name)) {
      void importPromise.catch(() => undefined);
      return null;
    }
    inFlight.add(name);
    try {
      return await importPromise;
    } catch (err) {
      notify.errorAction(`MolBio: load ${name}`, err, "Check console for details.");
      console.error(`[molbio] lazy-import ${name} failed:`, err);
      return null;
    } finally {
      inFlight.delete(name);
    }
  }

  /**
   * Open the notebook-entry dialog on one template. The `New: … record`
   * commands call this from `hiddenFromPalette`, so the dialog also opens from
   * `executeCommandById` (the Notebook's New menu and empty states) while
   * "Show all commands in the command palette" is off.
   */
  private async openNotebookRecord(template: NotebookTemplateId): Promise<void> {
    const m = await this.lazyOpen(import("./src/view/notebook-entry-modal"), "Notebook entry");
    if (!m) return;
    new m.NotebookEntryModal(this.app, template).open();
  }

  public async openBlastSearchModal(
    opts: Omit<BlastResultsModalOptions, "app">,
  ): Promise<void> {
    this.msaPickerMayHaveLoaded = true;
    const mod = await this.lazyOpen(import("./src/view/blast-results-modal"), "BLAST search");
    if (!mod) return;
    new mod.BlastResultsModal({ app: this.app, ...opts }).open();
  }

  public openNotebookHome(): void {
    void this.activateNotebookHomeView().catch((err) => {
      notify.errorAction("MolBio: open Notebook", err, "Check console for details.");
      console.error("[molbio] open Notebook failed:", err);
    });
  }

  async onload(): Promise<void> {
    this.bridgeDisposed = false;
    this.inventoryRecoveryCancelled = false;
    // The guard must see the desktop extension and restore it before its owner removes it.
    const removeBinaryCas = installDesktopVaultBinaryCas(this.app);
    const removeWriteGuard = installTeamInventoryVaultWriteGuard(this.app.vault, message => notify.warn(message),
      // The guard removes a folder it read as empty with the native, non-recursive call.
      fullPath => rmdir(fullPath));
    this.register(() => { removeWriteGuard(); removeBinaryCas(); });
    try { if (globalThis.localStorage?.getItem(teamInventoryDevicePinKey(this.app)) === "1") pinTeamInventoryVault(this.app.vault); } catch { /* The marker and private device policy are also checked. */ }
    // The private device policy remains authoritative after a shared marker or
    // localStorage cache disappears, so startup checks for it. A vault that
    // never used team inventory costs one lstat and creates nothing.
    await startTeamInventory(this.app, {
      open: async () => {
        this.teamInventoryRuntimeLoaded = true;
        return (await import("./src/team-inventory-runtime")).getTeamInventoryRuntime(this.app);
      },
      paused: error => notify.errorAction("Team inventory start", error,
        "Team inventory is paused on this computer and stock changes are blocked until it is reviewed. Open Team inventory."),
      notice: message => notify.warn(message),
    });
    const observeTeamFile = (path: string) => (file: { path: string }) => {
      if(file.path!==path || path!==TEAM_INVENTORY_MARKER && !this.app.vault.getAbstractFileByPath(TEAM_INVENTORY_MARKER))return;
      pinTeamInventoryVault(this.app.vault);try{globalThis.localStorage?.setItem(teamInventoryDevicePinKey(this.app),"1");}catch{/* Current-session guard remains pinned. */}
      this.teamInventoryRuntimeLoaded = true;
      void import("./src/team-inventory-runtime").then(async ({ getTeamInventoryRuntime }) => {
        const runtime = await getTeamInventoryRuntime(this.app);
        await runtime.observeSharedMarker();
        for (const message of runtime.takeNotices()) notify.warn(message);
      }).catch(error=>console.error("[molbio] Shared inventory connection needs review",error));
    };
    this.registerEvent(this.app.vault.on("create",observeTeamFile(TEAM_INVENTORY_MARKER)));
    this.registerEvent(this.app.vault.on("delete",observeTeamFile("_molbio/team-inventory-closed.json")));
    this.register(startResultSourceTracking(this.app, { skipPlasmidCacheInvalidation: true }));
    // ── 0. Load settings and set up HTTP bridge ───────────────────────────
    // Install the replay gate before the public API or any command can accept
    // an inventory write. Layout-ready starts recovery after registration.
    let finishInventoryRecovery!: () => void;
    setInventoryStartupRecovery(new Promise<void>((resolve) => { finishInventoryRecovery = resolve; }));
    setInventoryOperationRecoveryGate(awaitInventoryStartupRecovery);
    this.register(() => {
      this.inventoryRecoveryCancelled = true;
      this.cancelDeferredInventoryOwnershipScan?.();
      this.cancelDeferredInventoryOwnershipScan = undefined;
      finishInventoryRecovery();
      setInventoryStartupRecovery(null);
      setInventoryOperationRecoveryGate(null);
    });
    // 3Dmol is not registered at plugin load; the loader reads
    // the asset from disk on first viewer open.
    // MolBio Graph Index: cache vault facts + invalidate on
    // file events. Lazy-init on first MCP/modal call; this just
    // registers the vault listeners.
    graphIndex.init(this.app);
    // Conflicts Index: parallel cache for `find_conflicts`
    // result so context_pack's adjacentConflicts slice gets sub-5ms
    // 2nd-call latency.
    conflictsIndex.init(this.app);
    // share `MolBioGraphIndex`'s per-file extract
    // cache so the conflicts rebuild after a single-file modify hits
    // the cache for every non-evicted file. Single source of truth —
    // graph owns the cache + the evict-on-modify discipline; conflicts
    // is a read-only consumer. See `conflicts-index.ts` for cache lifecycle
    // details.
    conflictsIndex.setSharedCacheSource(graphIndex);
    // Similarity Index: structural-similarity matrix cache so
    // the Connections Center's Similarity lens populates without
    // requiring the optional Smart Connections plugin. Lazy-built on
    // first modal open; invalidated on any markdown file event.
    similarityIndex.init(this.app);
    const runtimePluginId = this.manifest.id || MOLBIO_PLUGIN_ID;
    setEmbeddedRestrictionWasm({
      initSync: initRestrictionWasm,
      EnzymeSet: RestrictionEnzymeSet,
    }, restrictionWasmBase64, runtimePluginId);
    setEmbeddedOrfWasm({
      initSync: initOrfWasm,
      find_orfs_binary: findOrfsBinaryWasm,
      find_orfs_with_stops: findOrfsWithStopsWasm,
    }, orfWasmBase64, runtimePluginId);
    setEmbeddedOffTargetWasm({
      initSync: initOffTargetWasm,
      OffTargetIndex: OffTargetIndexWasm,
    }, offtargetWasmBase64, runtimePluginId, this.manifest.dir);
    setRegulatoryPluginId(runtimePluginId);
    // Install `window['molbio.api.v0']` so external plugins / agents / browser
    // console scripts can list + read plasmid notes without reaching into
    // private plugin state. Read-only.
    installPublicApi(buildPublicApi(this.app, this.manifest.version));
    // Wire plasmid hover-preview: when the user hovers a wiki-link
    // pointing at a plasmid note, replace the markdown preview with a
    // small rendered plasmid map. Calm by design — no animation.
    registerPlasmidHoverPreview(this);
    registerMolbioRowHoverSources(this);

    await this.loadSettings();
    registerPinPathSync(this.app, (ref) => this.registerEvent(ref));
    await this.registerTeamInventoryCommands();
    this.vaultNoteIndex = getOrCreateVaultNoteIndex(this.app, this);
    this.register(this.vaultNoteIndex.subscribePathChanges((change) => updateHomeRecentPath(this, change)));
    this.registerEvent(this.app.workspace.on("file-open", (file) => { rememberHomeOpen(this, file?.path ?? null); }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      const path = leaf?.getViewState?.().state?.file;
      rememberHomeOpen(this, typeof path === "string" ? path : null);
    }));
    this.registerEvent(this.app.workspace.on("quit", (tasks) => {
      tasks?.add?.(() => flushPendingHomeRecentPaths(this));
      tasks?.add?.(async () => {
        await this.flushPins();
        await this.settingsWriteChain;
      });
    }));
    // bind selection mode controller so it can persist the cart
    // and access app. Unbind happens in onunload.
    msaSelectionMode.bind(this);
    this.registerDomEvent(document, "keydown", (event) => msaSelectionMode.handleKeydown(event), true);
    this.register(clearSettingsResolvers);
    setUseWasmRestrictionResolver(() => this.settings.useWasmRestriction === true);
    setUseWasmOrfFinderResolver(() => this.settings.useWasmOrfFinder === true);
    // Tag the layout-precompute caches with the active WASM flags so a
    // mid-session toggle invalidates stale entries.
    setLayoutPrecomputeWasmFlagsResolver(() => ({
      useWasmRestriction: this.settings.useWasmRestriction === true,
      useWasmOrfFinder: this.settings.useWasmOrfFinder === true,
    }));
    applyDisplaySettings(this.settings);
    applyMolbioTheme(this.settings.molbioTheme);
    applyMolbioHighContrast(this.settings.highContrastMode);
    this.addSettingTab(new MolBioSettingTab(this));
    this.featureUndoStack = new FeatureUndoStack();

    // ── 0a. Layout worker (useWorkerLayout flag) ──────────────────────────
    // The client's init() is idempotent and runs on first compute call, so the
    // worker source string and thread are created only when needed.
    try {
      this.layoutClient = new LayoutWorkerClient({
        loadWorkerSource: () => import("molbio:worker-source/linear-layout").then((m) => m.default),
      });
    } catch (err) {
      console.warn("[molbio] Failed to create LayoutWorkerClient:", err);
      this.layoutClient = undefined;
    }

    // ── 0b. Auto-annotate worker (useAutoAnnotateWorker flag) ─────────────
    try {
      this.autoAnnotateClient = new AutoAnnotateWorkerClient({
        loadWorkerSource: () => import("molbio:worker-source/auto-annotate").then((m) => m.default),
      });
    } catch (err) {
      console.warn("[molbio] Failed to create AutoAnnotateWorkerClient:", err);
      this.autoAnnotateClient = undefined;
    }

    // ── 0c. Parser worker (useParserWorker flag) ───────────────────────────
    try {
      this.parserClient = new ParserWorkerClient({
        loadWorkerSource: () => import("molbio:worker-source/parser").then((m) => m.default),
      });
    } catch (err) {
      console.warn("[molbio] Failed to create ParserWorkerClient:", err);
      this.parserClient = undefined;
    }

    // ── Alignment/MSA worker ───────────────────────────────────────────────
    // Lazy init: the first nw()/sw()/msa() call awaits init internally so
    // we don't pay startup cost on every Obsidian load. Sync fallback keeps
    // behavior identical if worker construction fails.
    try {
      this.alignmentClient = new AlignmentWorkerClient({
        loadWorkerSource: () => import("molbio:worker-source/alignment").then((m) => m.default),
      });
    } catch (err) {
      console.warn("[molbio] Failed to create AlignmentWorkerClient:", err);
      this.alignmentClient = undefined;
    }
    setSimilarityGraphWorkerSourceLoader(
      () => import("molbio:worker-source/similarity-graph").then((m) => m.default),
    );
    setBioComputeWorkerSourceLoader(
      () => import("molbio:worker-source/bio-compute").then((m) => m.default),
    );

    // ── 0d. Operation result → provenance feed ───────────────────────────
    // Successful and failed registered-operation executes append a JSON line to
    // `MolBio/Provenance/operation-feed.ndjson` only after a guarded write has
    // actually resolved. Static `requiresWrites` is merely capability; a
    // preview invocation, a skipped/collision-safe write, and a failure before
    // the first write must leave the vault byte-identical. Direct UI calls
    // that omit invocation fields fall back to the static `requiresWrites` flag.
    // Operations Sankey reads this feed; its NDJSON extension keeps it out of
    // notebook rows, matched-note counts, and the notebook graph.
    setOperationSuccessHook((event) => {
      if (event.requiresWrites !== true) return;
      if (event.writeIntent === "preview") return;
      if (event.didMutate === false) return;
      void this.appendOperationFeedEntry(event);
    });

    if (this.settings.httpBridgeEnabled) {
      if (!this.bridgeDisposed) {
        void this.startHttpBridge().catch((err) => {
          notify.error("Start MolBio HTTP bridge", err);
        }).finally(() => this.refreshBridgeStatus());
      }
    }

    // ── 0b. Plasmid parse cache invalidation ─────────────────────────────
    this.register(registerNotebookDuplicateIdRepair(this.app));
    this.register(registerPrimerLinkRenames(this.app));
    this.register(registerNotebookArtifactRenames(this.app));
    this.register(registerReportPropertiesFold(this.app));
    this.installMsaBuilderColdStart();
    // The open plasmid, when there is one, is the reference traces start against, as for a dropped trace set and the command.
    const buildSangerMsa = (traces: TFile[]): void => void this.launchMsaBuilder({ initialVaultPaths: traces.map((trace) => trace.path) }, resolveActivePlasmidFile(this.app));
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => addMsaMenuItem(this.app, menu, file,
        (paths) => void this.openMsaModal(paths),
        (alignmentFile) => void this.openMsaModal(undefined, alignmentFile),
        (trace) => buildSangerMsa([trace]),
        buildSangerMsa)),
    );
    this.registerEvent(
      this.app.workspace.on("files-menu", (menu, files) => addMsaFilesMenuItems(this.app, menu, files,
        (paths) => void this.openMsaModal(paths),
        buildSangerMsa)),
    );
    this.registerEvent(registerNotebookFileMenu(
      this.app,
      (path) => { void this.openSharePackage(path); },
      (file, isPrivate, expectedPrivate, expectedPath) => { void this.setActiveNotePrivacy(isPrivate, file, expectedPrivate, expectedPath); },
    ));
    // Cache is a module singleton in vault-utils.ts; we just drop entries
    // when files change, move, or disappear so modal reopens stay fast
    // without showing stale data.
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        invalidatePlasmidCache(f.path, this.app);
        schedulePlasmidIndexRefresh(this.app, f.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        invalidatePlasmidCache(f.path, this.app);
        clearUndoHistories(f.path, [this.featureUndoStack, linearUndoStack]);
        if (this.sangerReferenceMemory) {
          this.updateSangerReferenceMemory(deleteRememberedSangerPaths(this.sangerReferenceMemory, f.path));
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        invalidatePlasmidCache(oldPath, this.app);
        invalidatePlasmidCache(f.path, this.app);
        moveUndoHistories(oldPath, f.path, [this.featureUndoStack, linearUndoStack]);
        schedulePlasmidIndexRefresh(this.app, f.path);
        if (this.sangerReferenceMemory) {
          this.updateSangerReferenceMemory(renameRememberedSangerPaths(this.sangerReferenceMemory, oldPath, f.path));
        }
        if (f instanceof TFile && /\.(?:ab1|abi)$/i.test(oldPath)) {
          // A failure here must never stop the other rename handlers below.
          try {
            void queueSangerTraceRename(this.app, f, oldPath).catch((error) => console.warn("MolBio: could not sync renamed Sanger trace", error));
          } catch (error) {
            console.warn("MolBio: could not sync renamed Sanger trace", error);
          }
        }
        if (f instanceof TFile && f.extension === "md") {
          const newPath = f.path;
          const oldName = oldPath.split("/").pop()?.replace(/\.md$/i, "") ?? "";
          const newName = f.basename;
          const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
          void queueSangerReferenceRename(this.app, async () => {
            let before = await this.app.vault.read(f);
            let after = before;
            const isPlasmid = fm?.["molbio-kind"] === "plasmid" || fm?.type === "plasmid"
              || (!fm && /```plasmid\b/.test(before));
            const canFollow = () => f.path === newPath && this.app.vault.getAbstractFileByPath(newPath) === f && !this.app.vault.getAbstractFileByPath(oldPath);
            const rename = (source = before) => {
              const named = !isPlasmid || oldName === newName ? source : renameWorkbenchPlasmidIdentity(source, oldName, newName);
              return canFollow() ? renameDirectReviewSource(named, "text", oldPath, newPath) : named;
            };
            if (canFollow() && !hasDirtyReferenceEditor(this.app, f, before) && ((isPlasmid && oldName !== newName) || rename(before) !== before)) {
              await this.app.vault.process(f, (source) => {
                if (!canFollow() || hasDirtyReferenceEditor(this.app, f, source)) throw new Error("The renamed note changed before its reference could be updated.");
                before = source;
                after = rename(source);
                return after;
              });
              for (const stack of [this.featureUndoStack, linearUndoStack]) {
                stack.rebaseNoteIdentity(f.path, before, after, rename);
              }
              if (before !== after && this.sangerReferenceMemory) {
                this.updateSangerReferenceMemory(followRememberedSangerReferenceRevision(
                  this.sangerReferenceMemory, f.path, computeVaultRevision(before), computeVaultRevision(after),
                ));
              }
            }
            return { reference: f, oldPath, newPath, beforeReference: before, afterReference: after };
          }).catch((error) => console.warn("MolBio: could not sync renamed plasmid identity", error));
        }
      }),
    );
    // Full-vault warm-up waits for layout-ready + an idle period so it never
    // competes with the workspace restore or a restored view's first paint.
    this.register(warmPlasmidIndexWhenIdle(this.app));

    // ── 1. Register the inline code block processor ──────────────────────

    this.register(registerResultParentNotices(this.app, command => this.addCommand(command)));
    this.registerMarkdownPostProcessor(refreshNativeGibsonJunctionTables);
    this.registerMarkdownCodeBlockProcessor(GENBANK_ARCHIVE_INFO, renderGenBankArchive);
    this.registerMarkdownCodeBlockProcessor("molbio-primers", (_source, el, ctx) => {
      void import("./src/view/primer-library-block")
        .then(({ renderPrimerLibraryBlock }) => {
          renderPrimerLibraryBlock(el, ctx, this.app);
        })
        .catch((error) => notify.error("Load primer library", error));
    });
    this.registerMarkdownCodeBlockProcessor("plasmid", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      try {
        // Shared with PlasmidView/MolecularWorkbenchView's open-path parses of
        // the same note (see parse-memo.ts) so opening a note doesn't parse
        // the same YAML block up to three times.
        const result = parsePlasmidBlockShared(source);
        if (!result.ok) {
          const body = result.errors
            .map((e) => (e.line != null ? `line ${e.line}: ${e.message}` : e.message))
            .join("\n");
          renderError(el, "Plasmid block — parse error", body);
          return;
        }

        // Embedded in another note (a write-up), the block is a figure, not
        // the editor. The block may be detached when this runs, so each
        // render path asks again once the element has a size.
        let figureShown = false;
        const showFigure = (): boolean => {
          if (figureShown) return true;
          const embed = embedOf(el, ctx);
          if (!embed) return false;
          figureShown = true;
          const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath.trim());
          renderPlasmidEmbedFigure(el, result.plasmid, file instanceof TFile ? () => void this.activateMolecularWorkbench(file) : undefined);
          child.register(watchEntryFigureEmbed(this.app, el, embed));
          return true;
        };
        if (showFigure()) return;

        const renderAddSequence = () => {
          if (!result.plasmid.sequence) {
            drawLengthOnlyPlasmidSetupCard(this.app, el.createDiv(), ctx, source,
              (file, target) => void this.openSequenceRecoveryModal({ file, target }));
          }
        };

        // Render linear constructs with the Workbench linear-map engine so
        // linear fragments are not drawn as circular rings.
        if (result.plasmid.topology === "linear") {
          el.addClass("molbio-inline-linear-map");
          const header = el.createDiv({ cls: "molbio-inline-linear-map-header" });
          header.createSpan({ text: `${result.plasmid.length.toLocaleString()} bp · linear` });
          const host = el.createDiv({ cls: "molbio-inline-linear-map-host" });
          const enzymes = COMMON_ENZYMES;
          const sites = result.plasmid.sequence
            ? findRestrictionSites(result.plasmid.sequence, enzymes, "linear")
            : [];
          // A real source note can participate in the same file-scoped
          // selection handoff as the Workbench and side panel. Render-only
          // contexts (for example an unbound/static preview) still receive
          // stable feature ids, but no activation callbacks; the renderer
          // therefore adds no misleading button roles or dead tab stops.
          const inlineFilePath = ctx.sourcePath.trim();
          const inlineFile = inlineFilePath
            ? this.app.vault.getAbstractFileByPath(inlineFilePath)
            : null;
          const interactive = inlineFile instanceof TFile;
          let selectedFeatureId: string | null = null;
          let highlightedRestrictId: string | null = null;
          let renderedWidth = 0;
          let resizeRaf = 0;
          const syncLinearSelection = (): void => {
            host.querySelectorAll<SVGElement>(".molbio-linear-rmap-feature[data-feature-id]")
              .forEach((glyph) => {
                const selected = selectedFeatureId !== null
                  && glyph.dataset.featureId === selectedFeatureId;
                glyph.classList.toggle("is-selected", selected);
                if (glyph.getAttribute("role") === "button") {
                  glyph.setAttribute("aria-pressed", String(selected));
                }
              });
            host.querySelectorAll<SVGElement>("[data-restrict-id]")
              .forEach((target) => {
                const selected = highlightedRestrictId !== null
                  && target.dataset.restrictId === highlightedRestrictId;
                target.classList.toggle("is-selected", selected);
                target.classList.toggle("is-highlighted", selected);
                if (target.getAttribute("role") === "button") {
                  target.setAttribute("aria-pressed", String(selected));
                }
              });
            const svg = host.querySelector<SVGSVGElement>("svg");
            if (svg) applyInlineMapInk(svg);
          };
          const renderLinear = (): void => {
            if (showFigure()) { observer?.disconnect(); return; }
            const width = Math.max(360, Math.round(host.clientWidth || el.clientWidth || 900));
            if (Math.abs(width - renderedWidth) < 4 && host.childElementCount > 0) return;
            renderedWidth = width;
            host.empty();
            renderLinearRestrictionMap(host, {
              plasmid: result.plasmid,
              enzymes,
              sites,
              width,
              featureIdForIndex: workbenchFeatureId,
              onFeatureClick: interactive
                ? (feature, featureId) => {
                  const yamlIndex = result.plasmid.features.indexOf(feature);
                  if (yamlIndex < 0) return;
                  const stableFeatureId = featureId ?? workbenchFeatureId(feature, yamlIndex);
                  selectedFeatureId = stableFeatureId;
                  highlightedRestrictId = null;
                  syncLinearSelection();
                  dispatchSelectionHandoff({
                    kind: "feature",
                    source: "map",
                    filePath: inlineFilePath,
                    featureId: stableFeatureId,
                    yamlIndex,
                    feature: {
                      id: feature.id,
                      name: feature.name,
                      start: feature.start,
                      end: feature.end,
                      strand: feature.strand,
                      type: feature.type,
                    },
                  });
                }
                : undefined,
              onTickClick: interactive
                ? (_site, target) => {
                  selectedFeatureId = null;
                  highlightedRestrictId = target.restrictId;
                  syncLinearSelection();
                  dispatchSelectionHandoff({
                    kind: "restriction",
                    source: "map",
                    filePath: inlineFilePath,
                    enzyme: target.enzymeName,
                    restrictId: target.restrictId,
                  });
                }
                : undefined,
            });
            syncLinearSelection();
          };
          const observer = typeof ResizeObserver === "undefined"
            ? null
            : new ResizeObserver(() => {
              if (resizeRaf !== 0) return;
              resizeRaf = window.requestAnimationFrame(() => {
                resizeRaf = 0;
                if (host.isConnected) renderLinear();
              });
            });
          observer?.observe(host);
          child.onunload = () => {
            observer?.disconnect();
            if (resizeRaf !== 0) window.cancelAnimationFrame(resizeRaf);
          };
          child.registerEvent(this.app.workspace.on("css-change", syncLinearSelection));
          child.registerEvent((this.app.workspace as Events).on(MOLBIO_PALETTE_CHANGE_EVENT, syncLinearSelection));
          renderLinear();
          renderAddSequence();
          return;
        }

        // Each inline block has its own independent viewport + heatmap state.
        let viewport: Viewport = { ...DEFAULT_VIEWPORT };
        let currentSvg: SVGSVGElement | null = null;
        const refreshInlineInk = () => {
          if (currentSvg) applyInlineMapInk(currentSvg);
        };
        child.registerEvent(this.app.workspace.on("css-change", refreshInlineInk));
        child.registerEvent((this.app.workspace as Events).on(MOLBIO_PALETTE_CHANGE_EVENT, refreshInlineInk));
        let currentLayout: ReturnType<typeof computeLayout> | null = null;
        let lastRenderedScale = DEFAULT_VIEWPORT.scale;
        let lastDrawingSize = 0;
        let inlineResizeTimer = 0;
        let zoomRebuildTimer: number | null = null;
        let inlineResizeObserver: ResizeObserver | null = null;
        let renderToken = 0;
        let selectedFeatureId: string | null = null;
        let highlightedRestrictId: string | null = null;
        let hoveredFeatureId: string | null = null;
        let hoveredRestrictId: string | null = null;
        let inlineFeatureHoverCard: HTMLElement | null = null;
        let inlineFeatureHoverOwner: Element | null = null;
        const inlineFeatureHoverCardId = `molbio-inline-feature-hover-${Math.random().toString(36).slice(2)}`;
        // Follow the persisted display setting for the feature-density heatmap ring.
        let showHeatmap = this.settings.showFeatureHeatmap === true;

        // When Obsidian unloads this block (note closed / re-rendered), invalidate
        // any in-flight async renders and release document-level pan/zoom listeners.
        child.onunload = () => {
          renderToken = Number.NEGATIVE_INFINITY;
          inlineResizeObserver?.disconnect();
          if (inlineResizeTimer) window.clearTimeout(inlineResizeTimer);
          if (zoomRebuildTimer !== null) {
            window.clearTimeout(zoomRebuildTimer);
            zoomRebuildTimer = null;
          }
          if (mapHostEl) disposeRenderedPlasmid(mapHostEl);
          else disposeRenderedPlasmid(el);
        };

        // Built once on first render and reused; the SVG host container is
        // rebuilt on each full re-render.
        let mapHostEl: HTMLElement | null = null;
        const ensureToolbar = () => {
          if (mapHostEl && el.contains(mapHostEl)) return;
          el.empty();
          mapHostEl = el.createDiv({ cls: "molbio-plasmid-codeblock-map" });
          renderAddSequence();
        };

        const syncInlineMapState = () => {
          const svg = currentSvg;
          if (!svg) return;
          svg.querySelectorAll("[data-feature-id]").forEach((node) => {
            const id = node.getAttribute("data-feature-id");
            const selected = selectedFeatureId !== null && id === selectedFeatureId;
            node.classList.toggle("is-selected", selected);
            node.classList.toggle("is-dimmed", selectedFeatureId !== null && !selected);
            node.classList.toggle("is-hovered", hoveredFeatureId !== null && id === hoveredFeatureId);
          });
          svg.querySelectorAll("[data-restrict-id]").forEach((node) => {
            const id = node.getAttribute("data-restrict-id");
            node.classList.toggle("is-highlighted", highlightedRestrictId !== null && id === highlightedRestrictId);
            node.classList.toggle("is-hovered", hoveredRestrictId !== null && id === hoveredRestrictId);
          });
          applyInlineMapInk(svg);
        };

        const ensureInlineFeatureHoverCard = (): HTMLElement | null => {
          const container = currentSvg?.parentElement as HTMLElement | null;
          if (!container) return null;
          if (inlineFeatureHoverCard?.parentElement === container) {
            return inlineFeatureHoverCard;
          }

          const card = document.createElement("div");
          card.className = "molbio-feature-hover-card";
          card.id = inlineFeatureHoverCardId;
          card.setAttribute("role", "tooltip");
          card.setAttribute("aria-hidden", "true");
          card.hidden = true;

          const nameEl = document.createElement("div");
          nameEl.className = "molbio-hover-card-name";
          const metaEl = document.createElement("div");
          metaEl.className = "molbio-hover-card-meta";
          const typeEl = document.createElement("span");
          typeEl.className = "molbio-hover-card-type";
          const rangeEl = document.createElement("span");
          rangeEl.className = "molbio-hover-card-range";
          const strandEl = document.createElement("span");
          strandEl.className = "molbio-hover-card-strand";
          const bpEl = document.createElement("span");
          bpEl.className = "molbio-hover-card-bp";
          metaEl.appendChild(typeEl);
          metaEl.appendChild(rangeEl);
          metaEl.appendChild(strandEl);
          metaEl.appendChild(bpEl);
          card.appendChild(nameEl);
          card.appendChild(metaEl);
          container.appendChild(card);
          inlineFeatureHoverCard = card;
          return card;
        };

        const positionInlineFeatureHoverCard = (
          card: HTMLElement,
          ev: MouseEvent,
        ) => {
          const container = currentSvg?.parentElement as HTMLElement | null;
          const rect = container?.getBoundingClientRect();
          if (!rect) return;
          const margin = 8;
          const gap = 14;
          const maxWidth = Math.max(120, Math.min(260, rect.width - margin * 2));
          card.style.maxWidth = `${maxWidth}px`;
          const cardWidth = Math.min(card.offsetWidth || maxWidth, maxWidth);
          const cardHeight = Math.min(card.offsetHeight || 64, Math.max(48, rect.height - margin * 2));
          let left = ev.clientX - rect.left + gap;
          if (left + cardWidth > rect.width - margin) {
            left = ev.clientX - rect.left - cardWidth - gap;
          }
          let top = ev.clientY - rect.top + gap;
          if (top + cardHeight > rect.height - margin) {
            top = ev.clientY - rect.top - cardHeight - gap;
          }
          card.style.left = `${Math.round(Math.max(margin, Math.min(left, rect.width - cardWidth - margin)))}px`;
          card.style.top = `${Math.round(Math.max(margin, Math.min(top, rect.height - cardHeight - margin)))}px`;
        };

        const hideInlineFeatureHoverCard = () => {
          if (inlineFeatureHoverCard) {
            inlineFeatureHoverCard.classList.remove("is-visible");
            inlineFeatureHoverCard.setAttribute("aria-hidden", "true");
            inlineFeatureHoverCard.hidden = true;
          }
          inlineFeatureHoverOwner?.removeAttribute("aria-describedby");
          inlineFeatureHoverOwner = null;
        };

        const showInlineFeatureHoverCard = (
          featureId: string,
          ev: MouseEvent,
          owner: Element,
        ) => {
          const feature = currentLayout?.features.find((item) => item.id === featureId);
          const card = ensureInlineFeatureHoverCard();
          if (!feature || !card) return;
          if (inlineFeatureHoverOwner && inlineFeatureHoverOwner !== owner) {
            inlineFeatureHoverOwner.removeAttribute("aria-describedby");
          }
          owner.setAttribute("aria-describedby", inlineFeatureHoverCardId);
          inlineFeatureHoverOwner = owner;

          const src = feature.source;
          const plasmidLen = currentLayout?.plasmid.length ?? 0;
          const bpLen = src.start <= src.end
            ? src.end - src.start + 1
            : plasmidLen - src.start + src.end + 1;
          card.querySelector<HTMLElement>(".molbio-hover-card-name")!.textContent = src.name;
          card.querySelector<HTMLElement>(".molbio-hover-card-type")!.textContent = src.type;
          card.querySelector<HTMLElement>(".molbio-hover-card-range")!.textContent = `${src.start}..${src.end}`;
          card.querySelector<HTMLElement>(".molbio-hover-card-strand")!.textContent =
            src.strand === -1 ? "←" : src.strand === 0 ? "–" : "→";
          card.querySelector<HTMLElement>(".molbio-hover-card-bp")!.textContent = `${bpLen} bp`;
          card.style.setProperty("--molbio-hover-card-accent", feature.colorOverride ?? `var(${feature.colorVar})`);
          positionInlineFeatureHoverCard(card, ev);
          card.hidden = false;
          card.setAttribute("aria-hidden", "false");
          card.classList.add("is-visible");
        };

        const setHoveredFeature = (featureId: string | null) => {
          if (hoveredFeatureId === featureId) return;
          hoveredFeatureId = featureId;
          syncInlineMapState();
        };

        const setHoveredRestrict = (restrictId: string | null) => {
          if (hoveredRestrictId === restrictId) return;
          hoveredRestrictId = restrictId;
          syncInlineMapState();
        };

        const wireInlineMapInteractions = () => {
          const svg = currentSvg;
          if (!svg) return;
          const closestFeatureEl = (target: EventTarget | null): Element | null =>
            target instanceof Element ? target.closest("[data-feature-id]") : null;
          const closestRestrictEl = (target: EventTarget | null): Element | null =>
            target instanceof Element ? target.closest("[data-restrict-id]") : null;

          svg.addEventListener("click", (ev) => {
            const featureEl = closestFeatureEl(ev.target);
            if (featureEl) {
              ev.preventDefault();
              ev.stopPropagation();
              const id = featureEl.getAttribute("data-feature-id");
              if (!id) return;
              selectedFeatureId = selectedFeatureId === id ? null : id;
              syncInlineMapState();
              return;
            }

            const restrictEl = closestRestrictEl(ev.target);
            if (restrictEl) {
              ev.preventDefault();
              ev.stopPropagation();
              const id = restrictEl.getAttribute("data-restrict-id");
              if (!id) return;
              highlightedRestrictId = highlightedRestrictId === id ? null : id;
              syncInlineMapState();
              return;
            }

            if (ev.target === svg) {
              selectedFeatureId = null;
              highlightedRestrictId = null;
              setHoveredFeature(null);
              setHoveredRestrict(null);
              hideInlineFeatureHoverCard();
            }
          });

          svg.addEventListener("mousemove", (ev) => {
            const featureEl = closestFeatureEl(ev.target);
            if (featureEl) {
              const id = featureEl.getAttribute("data-feature-id");
              if (id) {
                if (hoveredFeatureId !== id || !inlineFeatureHoverCard?.classList.contains("is-visible")) {
                  setHoveredFeature(id);
                  showInlineFeatureHoverCard(id, ev, featureEl);
                } else if (inlineFeatureHoverCard) {
                  positionInlineFeatureHoverCard(inlineFeatureHoverCard, ev);
                }
              }
            } else if (inlineFeatureHoverCard?.classList.contains("is-visible")) {
              positionInlineFeatureHoverCard(inlineFeatureHoverCard, ev);
            }

            const restrictEl = closestRestrictEl(ev.target);
            const rid = restrictEl?.getAttribute("data-restrict-id") ?? null;
            setHoveredRestrict(rid);
          });

          svg.addEventListener("mouseout", (ev) => {
            const fromFeature = closestFeatureEl(ev.target);
            const toFeature = closestFeatureEl(ev.relatedTarget);
            if (fromFeature && fromFeature.getAttribute("data-feature-id") !== toFeature?.getAttribute("data-feature-id")) {
              setHoveredFeature(null);
              hideInlineFeatureHoverCard();
            }

            const fromRestrict = closestRestrictEl(ev.target);
            const toRestrict = closestRestrictEl(ev.relatedTarget);
            if (fromRestrict && fromRestrict.getAttribute("data-restrict-id") !== toRestrict?.getAttribute("data-restrict-id")) {
              setHoveredRestrict(null);
            }
          });

          syncInlineMapState();
        };

        const renderWithViewport = async (forceFull = false) => {
          if (renderToken === Number.NEGATIVE_INFINITY) return;
          if (showFigure()) { inlineResizeObserver?.disconnect(); return; }
          const token = ++renderToken;
          const drawingSize = Math.round(mapHostEl?.clientWidth || el.clientWidth || 640);
          try {
            if (forceFull && zoomRebuildTimer !== null) {
              window.clearTimeout(zoomRebuildTimer);
              zoomRebuildTimer = null;
            }
            // ViewBox fast path for pan and live zoom gestures on circular maps:
            // update viewBox synchronously and debounce full label re-layout until
            // the zoom gesture settles while keeping the existing SVG mounted.
            if (
              !forceFull &&
              result.plasmid.topology === "circular" &&
              drawingSize === lastDrawingSize &&
              currentSvg !== null &&
              currentLayout !== null &&
              updateViewBox(currentSvg, currentLayout.extents, viewport)
            ) {
              if (viewport.scale === lastRenderedScale) {
                return;
              }
              if (zoomRebuildTimer !== null) window.clearTimeout(zoomRebuildTimer);
              zoomRebuildTimer = window.setTimeout(() => {
                zoomRebuildTimer = null;
                if (renderToken === Number.NEGATIVE_INFINITY || !el.isConnected) return;
                void renderWithViewport(true);
              }, 140);
              return;
            }

            ensureToolbar();
            const host = mapHostEl ?? el;
            const layoutOpts = await precomputeMapLayoutOptions(result.plasmid, { viewport, drawingSize });
            if (token !== renderToken) return;
            const layout = computeLayout(result.plasmid, layoutOpts);
            currentLayout = layout;
            currentSvg = renderPlasmid(host, layout, {
              viewport,
              onViewportChange: (next) => {
                viewport = next;
                void renderWithViewport();
              },
              selectedFeatureId,
              highlightedRestrictId,
              showHeatmap,
            });
            wireInlineMapInteractions();
            lastRenderedScale = viewport.scale;
            lastDrawingSize = drawingSize;
          } catch (innerErr) {
            const msg = innerErr instanceof Error
              ? `${innerErr.name}: ${innerErr.message}`
              : String(innerErr);
            renderError(el, "Plasmid block — render error", msg);
          }
        };

        if (typeof ResizeObserver !== "undefined") {
          inlineResizeObserver = new ResizeObserver(() => {
            if (renderToken === Number.NEGATIVE_INFINITY) return;
            if (inlineResizeTimer) window.clearTimeout(inlineResizeTimer);
            // Dense records need a full label solve; wait until pane dragging
            // settles instead of repeating that work on every animation frame.
            inlineResizeTimer = window.setTimeout(() => {
              inlineResizeTimer = 0;
              if (el.isConnected && Math.abs((mapHostEl?.clientWidth || el.clientWidth) - lastDrawingSize) >= 4) {
                void renderWithViewport(true);
              }
            }, 120);
          });
          inlineResizeObserver.observe(el);
        }
        child.registerEvent(
          (this.app.workspace as Events).on(MOLBIO_HEATMAP_CHANGE_EVENT, (next: unknown) => {
            if (!el.isConnected) return;
            const nextShow = typeof next === "boolean" ? next : this.settings.showFeatureHeatmap === true;
            if (nextShow === showHeatmap) return;
            showHeatmap = nextShow;
            currentSvg = null;
            currentLayout = null;
            void renderWithViewport(true);
          }),
        );
        void renderWithViewport();
      } catch (err) {
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        renderError(el, "Plasmid block — render error", msg);
      }
    });

    // ── 1b. Register the `sequence` code block processor (linear view) ───
    this.registerMarkdownCodeBlockProcessor("sequence", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      void renderSequenceBlock(source, el, ctx, this.app);
    });

    // ── 1c. Register the `alignment` code block processor ─────────────────
    this.registerMarkdownCodeBlockProcessor("alignment", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      void import("./src/view/alignment-view")
        .then(({ renderAlignmentBlock }) => renderAlignmentBlock(source, el, ctx, this.app))
        .catch((error) => notify.error("Load alignment block", error));
    });

    // ── 1d. Register durable MSA report blocks ────────────────────────────
    this.registerMarkdownCodeBlockProcessor("molbio-msa", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      void import("./src/view/msa-block-view")
        .then(({ renderMsaBlock }) => renderMsaBlock(source, el, ctx))
        .catch((error) => notify.error("Load MSA block", error));
    });

    // ── 1e. Register the `sanger` code block processor ────────────────────
    this.registerMarkdownCodeBlockProcessor("sanger", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      void import("./src/view/sanger-block-view")
        .then(({ renderSangerBlock }) => renderSangerBlock(source, el, ctx, this.app))
        .catch((error) => notify.error("Load Sanger block", error));
    });

    // ── 1f. Register the `molbio-sanger-msa` multi-read MSA codeblock ────────
    this.registerMarkdownCodeBlockProcessor("molbio-sanger-msa", (source, el, ctx) => {
      const child = new MarkdownRenderChild(el);
      ctx.addChild(child);
      void import("./src/view/sanger-msa/index")
        .then(({ renderSangerMsaBlock }) => renderSangerMsaBlock(source, el, ctx, this.app, child))
        .catch((error) => notify.error("Load Sanger MSA block", error));
    });
    const attachChild = trackMarkdownChildren(this);
    registerLivePreview(this, (file) => void this.openSequenceRecoveryModal({ file }));
    this.registerMarkdownPostProcessor((el, ctx) => {
      const info = ctx.getSectionInfo(el);
      if (!info || !inventoryCardSection(info.text, info.lineStart)) return;
      const card = createDiv();
      el.prepend(card);
      const child = new MarkdownRenderChild(card);
      child.register(() => card.remove());
      child.register(mountInventoryCard(this.app, card, ctx.sourcePath, info.text));
      attachChild(ctx, child);
    });
    registerProjectEntriesCard(this);
    // A note marked as a plasmid with no map yet opens with one line
    // and "Add sequence…", which adds the map to that same note.
    registerPlasmidSetupCard(this, (file) => void this.openSequenceRecoveryModal({ file }));

    // ── 1g. Register the Sanger trace FileView for .ab1 / .abi files ──────
    this.registerView(VIEW_TYPE_SANGER, (leaf) => {
      this.msaPickerMayHaveLoaded = true;
      return new LazyFileView(leaf, VIEW_TYPE_SANGER, "Sanger trace", "activity", ["ab1", "abi"], async (targetLeaf) => {
        const { SangerTraceView } = await import("./src/view/sanger-trace-view");
        return new SangerTraceView(targetLeaf);
      });
    });
    registerAvailableFileExtensions(this, ["ab1", "abi"], VIEW_TYPE_SANGER);

    // ── 1g. Register the FileView for SnapGene .dna files ─────────────────
    this.registerView(VIEW_TYPE_SNAPGENE, (leaf) => new LazyFileView(leaf, VIEW_TYPE_SNAPGENE, "SnapGene .dna", "dna", ["dna"], async (targetLeaf) => {
      const { SnapGeneView } = await import("./src/view/snapgene-view");
      return new SnapGeneView(targetLeaf);
    }));
    registerAvailableFileExtensions(this, ["dna"], VIEW_TYPE_SNAPGENE);

    // GenBank and FASTA flat files open as read-only map previews.
    this.registerView(VIEW_TYPE_GENBANK, (leaf) => new LazyFileView(leaf, VIEW_TYPE_GENBANK, "GenBank", "dna", GENBANK_FILE_EXTENSIONS, async (targetLeaf) => {
      const { GenBankTextView } = await import("./src/view/genbank-text-view");
      return new GenBankTextView(targetLeaf);
    }));
    registerAvailableFileExtensions(this, GENBANK_FILE_EXTENSIONS, VIEW_TYPE_GENBANK);
    this.registerView(VIEW_TYPE_FASTA, (leaf) => new LazyFileView(leaf, VIEW_TYPE_FASTA, "FASTA", "dna", FASTA_FILE_EXTENSIONS, async (targetLeaf) => {
      const { GenBankTextView } = await import("./src/view/genbank-text-view");
      return new GenBankTextView(targetLeaf, "FASTA", (file) => void this.openMsaModal(undefined, file));
    }));
    registerAvailableFileExtensions(this, FASTA_FILE_EXTENSIONS, VIEW_TYPE_FASTA);

    // ── 2. Register the side panel view ──────────────────────────────────
    this.registerView(
      VIEW_TYPE_PLASMID,
      (leaf: WorkspaceLeaf) => new PlasmidView(leaf, this.featureUndoStack, this.settings.useParserWorker ? this.parserClient : undefined),
    );

    // ── 2b. Register the plugin-owned Molecular Workbench leaf ────────────
    this.registerView(
      VIEW_TYPE_MOLECULAR_WORKBENCH,
      (leaf: WorkspaceLeaf) => {
        this.msaPickerMayHaveLoaded = true;
        return new MolecularWorkbenchView(leaf, this.featureUndoStack);
      },
    );

    // ── 2c. Register the MolBio Home front-door leaf ──────────────────────
    // A persistent place to LAND: projects, recent constructs, libraries,
    // inventory, notebook, and start actions, as one navigable surface.
    this.registerView(
      VIEW_TYPE_HOME,
      (leaf: WorkspaceLeaf) => new MolBioHomeView(leaf, this),
    );
    this.registerView(PROJECT_NAVIGATOR_VIEW_TYPE, (leaf) => new ProjectNavigatorView(leaf, this));

    // Page-scale browsing surfaces stay mounted in normal workspace tabs so
    // searches, row selection, and scroll position survive tool/note handoffs.
    // Their controllers are shared with legacy picker/modal entry points.
    this.registerView(
      VIEW_TYPE_PLASMID_LIBRARY,
      (leaf: WorkspaceLeaf) => new PlasmidLibraryView(leaf),
    );
    this.registerView(
      VIEW_TYPE_INVENTORY,
      (leaf: WorkspaceLeaf) => new InventoryView(leaf, this),
    );
    this.registerView(
      VIEW_TYPE_NOTEBOOK_HOME,
      (leaf: WorkspaceLeaf) => new NotebookHomeView(leaf),
    );
    // Saved MSA reports open full width in their own tab.
    this.registerView(
      VIEW_TYPE_MSA_ALIGNMENT,
      (leaf: WorkspaceLeaf) => new LazyItemView(leaf, VIEW_TYPE_MSA_ALIGNMENT, "Alignment", "align-start-horizontal", async (targetLeaf) => {
        const { MsaAlignmentView } = await import("./src/view/msa-alignment-view");
        return new MsaAlignmentView(targetLeaf);
      }, "Open alignment tab"),
    );
    setMsaAlignmentTabHost({
      app: this.app,
      open: async (file, blockBody) => {
        const { openMsaAlignmentTab } = await import("./src/view/msa-alignment-view");
        await openMsaAlignmentTab(this.app, file, blockBody);
      },
      openPath: (path, blockBody) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) {
          notify.warn(`Report note not found: ${path}`);
          return;
        }
        void import("./src/view/msa-alignment-view")
          .then(({ openMsaAlignmentTab }) => openMsaAlignmentTab(this.app, file, blockBody))
          .catch((err) => notify.error("Open alignment tab", err));
      },
    });
    this.register(() => setMsaAlignmentTabHost(null));

    // Background tabs saved while MolBio was unloaded show the view type and
    // a ghost icon until clicked; give them MolBio's title and icon instead.
    registerDeferredTabHeaderRepair(this);

    // custom Bases view: Plasmid Library. Safe no-op on
    // Obsidian < 1.10.0 (where registerBasesView is absent).
    tryRegisterPlasmidLibraryBasesView(this);

    this.register(registerPlasmidMarkdownActions(this.app, (file) => {
      void this.activateMolecularWorkbench(file);
    }, () => this.settings.keepPlasmidsInLivePreview));
    // An open notebook entry or project: "Add to entry" in its header and menus.
    const entryActions = this.registerNotebookEntryActions();

    this.registerRibbonActions();

    // ── 4. Command palette entries ───────────────────────────────────────
    // Commands use a sentence-case `Area: action` name so Obsidian's
    // alphabetic palette groups related actions together. Obsidian already
    // prefixes "MolBio: ", so names never repeat the plugin name. Areas, in
    // the order CATEGORY_ORDER (src/view/shortcuts-registry.ts) lists them:
    // Open, New, Import, Export, Library, Sequence, Cloning, Digest, Analyze,
    // Visualize, Notebook, Team inventory, Team memory, Maintenance, Settings, Help.
    //
    // No command declares a default hotkey: Obsidian's plugin guidelines
    // advise against them, and users assign their own in Settings → Hotkeys.
    // Retired duplicates stay registered but hidden from the palette so
    // those user hotkeys keep working; see src/retired-commands.ts.
    this.addCommand({
      id: "open-home",
      name: "Open: Home",
      callback: () => {
        void this.activateHomeView();
      },
    });
    this.addCommand({
      id: "open-project-navigator",
      name: "Open: Project sidebar",
      callback: () => { void this.openProjectNavigator(); },
    });
    this.addCommand({
      id: "explore-samples",
      name: "Open: Explore samples",
      callback: () => { void this.openSamples(); },
    });
    this.addCommand({
      id: "open-plasmid-panel",
      name: "Open: Plasmid panel",
      callback: () => {
        void this.activatePlasmidView();
      },
    });

    this.addCommand({
      id: "open-molecular-workbench",
      name: "Open: Molecular workbench",
      callback: () => {
        void this.activateMolecularWorkbench(this.resolveActivePlasmidFile());
      },
    });

    this.addCommand({
      id: "open-cloning-workbench",
      name: "Cloning: Build a construct",
      callback: () => {
        void this.activateMolecularWorkbenchCloning(this.resolveActivePlasmidFile());
      },
    });

    // This command is the chooser hub (paste / file /
    // accession). The sibling "create-plasmid" command below skips the hub
    // and opens the raw-sequence form directly. Both are named so the palette
    // makes the hub-vs-direct relationship explicit.
    this.addCommand({
      id: "new-plasmid",
      name: "New: Start with a sequence…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/new-plasmid-modal"), "New plasmid");
        if (!m) return;
        new m.NewPlasmidModal(this.app, (choice) => this.openNewPlasmidChoice(choice)).open();
      },
    });

    this.addCommand({
      id: "new-plasmid-imports",
      name: "Import: Sequence…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/new-plasmid-modal"), "New plasmid");
        if (!m) return;
        new m.NewPlasmidModal(this.app, (choice) => this.openNewPlasmidChoice(choice), { initialSection: "imports" }).open();
      },
    });

    this.addCommand({
      id: "open-module-manager",
      name: "Settings: Module manager",
      checkCallback: (checking) => {
        if (checking) return true;
        void (async () => {
          const m = await this.lazyOpen(import("./src/view/module-manager-modal"), "Module manager");
          if (!m) return;
          new m.ModuleManagerModal(this.app, this).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "export-settings-bundle",
      name: "Settings: Export settings bundle",
      callback: () => {
        void this.exportSettingsBundle().catch((err) => notify.error("Export settings bundle", err));
      },
    });

    this.addCommand({
      id: "import-settings-bundle",
      name: "Settings: Import settings bundle…",
      callback: () => {
        new SettingsBundleImportModal(this).open();
      },
    });

    registerAgentRuns(this);

    this.addCommand({
      id: "open-agent-terminal",
      name: "Help: Agent terminal and launch context",
      checkCallback: (checking) => {
        if (checking && !this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        const scope = captureActivePlasmidScope(this.app) ?? (() => {
          const wb = this.app.workspace.getActiveViewOfType(MolecularWorkbenchView);
          if (wb) return { file: wb.getCurrentFile(), workbench: wb };
          const pv = this.app.workspace.getActiveViewOfType(PlasmidView);
          if (pv) return { file: pv.getCurrentFile(), workbench: null, plasmidView: pv };
          return null;
        })();
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/agent-terminal-modal"), "Agent terminal");
          if (!mod) return;
          withActivePlasmidScope(this.app, scope, () => {
            mod.openAgentTerminalModal(this.app, this);
          });
        })();
        return true;
      },
    });

    this.addCommand({
      id: "review-model-sequence-proposal",
      name: "Analyze: Review model sequence proposal…",
      checkCallback: (checking) => {
        if (checking && !this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        const scope = captureActivePlasmidScope(this.app);
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/model-sequence-proposal-modal"), "Model proposal review");
          if (!mod) return;
          withActivePlasmidScope(this.app, scope, () => {
            mod.openModelSequenceProposalModal(this.app);
          });
        })();
        return true;
      },
    });

    this.addCommand({
      id: "design-review-packet",
      name: "Notebook: Design review packet…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/design-review-packet-modal"), "Design review packet");
        if (!m) return;
        new m.DesignReviewPacketModal(this.app).open();
      },
    });

    this.addCommand({
      id: "create-plasmid",
      name: "New: Paste DNA…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
        if (!m) return;
        new m.CreatePlasmidModal(this.app).open();
      },
    });

    this.addCommand({
      id: "create-length-map",
      name: "New: Length-only map…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
        if (!m) return;
        new m.CreatePlasmidModal(this.app, { initialMode: "length" }).open();
      },
    });

    this.addCommand({
      id: "construct-workflow",
      name: "Open: Workflow tools",
      callback: () => {
        void (async () => {
          const file = this.resolveActivePlasmidFile();
          let plasmid = null;
          if (file && file.extension === "md") {
            const source = await this.app.vault.cachedRead(file);
            const match = tryExtractPlasmidBlockBody(source);
            if (match) {
              const parsed = parsePlasmidBlock(match);
              if (parsed.ok) plasmid = parsed.plasmid;
            }
          }
          const m = await this.lazyOpen(import("./src/view/construct-workflow-modal"), "Workflow tools");
          if (!m) return;
          new m.ConstructWorkflowModal({
            app: this.app,
            currentFile: file ?? null,
            currentPlasmid: plasmid,
          }).open();
        })();
      },
    });

    this.addCommand({
      id: "open-library",
      name: "Library: Plasmid library",
      callback: () => {
        void this.activatePlasmidLibraryView();
      },
    });

    // Identity repairs are intentionally a separate, explicit command. A
    // duplicate feature id is surfaced by the index/read model, never
    // silently normalized during an ordinary read. The command captures a
    // content revision before confirmation and passes it to the source-
    // preserving repair helper so a concurrent user/agent edit produces a
    // conflict rather than being overwritten.
    this.addCommand({
      id: "repair-duplicate-feature-ids",
      name: "Maintenance: Repair duplicate feature IDs",
      checkCallback: (checking) => {
        if (!this.settings.showAdvancedCommands) return false;
        const active = this.resolveActivePlasmidFile();
        if (!(active instanceof TFile) || active.extension !== "md") return false;
        if (checking) return true;
        void (async () => {
          const entry = await loadFreshVaultPlasmidByPath(this.app, active.path);
          const conflict = entry?.featureIdentityConflict;
          if (!entry || !conflict) {
            notify.warn("The active note has no duplicate feature IDs to repair.");
            return;
          }
          const source = await this.app.vault.read(active);
          const expectedRevision = computeVaultRevision(source);
          const duplicateCount = conflict.groups.reduce(
            (sum, group) => sum + Math.max(0, group.indices.length - 1),
            0,
          );
          const ok = await confirmDialog(this.app, {
            title: "Repair duplicate feature IDs?",
            message:
              `Create ${duplicateCount} new deterministic feature id${duplicateCount === 1 ? "" : "s"} in ${active.path}? ` +
              "Only the repeated IDs will change; comments, qualifiers, ordering, and the rest of the note stay as they are.",
            confirmText: "Repair IDs",
            destructive: true,
            content: (el) => {
              const ul = el.createEl("ul", { cls: "molbio-confirm-path-list" });
              for (const group of conflict.groups) {
                ul.createEl("li", {
                  text: `${group.id} — feature indices ${group.indices.join(", ")}`,
                });
              }
              el.createEl("p", {
                cls: "molbio-confirm-path-more",
                text: `Expected revision: ${expectedRevision}`,
              });
            },
          });
          if (!ok) return;
          try {
            const result = await repairDuplicateFeatureIdsInVault(this.app, active.path, { expectedRevision });
            if (result.changed) {
              const repairedIds = result.repairs
                .map((repair) => `${repair.previousId} → ${repair.id}`)
                .join(", ");
              await logActivity(
                this.app,
                active,
                "repair-feature-identities",
                `Repaired ${result.repairs.length} duplicate feature id${result.repairs.length === 1 ? "" : "s"}: ${repairedIds}`,
                "user",
                {
                  operationId: "repair-duplicate-feature-ids",
                  resultStatus: "succeeded",
                  resultDetail: `${result.repairs.length} duplicate feature identity repair${result.repairs.length === 1 ? "" : "s"}`,
                },
              );
            }
            notify.ok(
              result.changed
                ? `Repaired ${result.repairs.length} duplicate feature id${result.repairs.length === 1 ? "" : "s"}.`
                : "No duplicate feature IDs remained; nothing changed.",
            );
            invalidatePlasmidCache(active.path, this.app);
            schedulePlasmidIndexRefresh(this.app, active.path);
          } catch (error) {
            notify.error("Repair duplicate feature IDs", error);
          }
        })();
        return true;
      },
    });

    this.addCommand({
      id: "open-notebook-index",
      name: "Library: Notebook",
      callback: () => {
        this.openNotebookHome();
      },
    });

    this.addCommand({
      id: "mark-note-private",
      name: "Notebook: Mark note private",
      callback: () => void this.setActiveNotePrivacy(true),
    });

    this.addCommand({
      id: "mark-note-public",
      name: "Notebook: Mark note public",
      callback: () => void this.setActiveNotePrivacy(false),
    });

    this.addCommand({
      id: "add-to-notebook-entry",
      name: "Notebook: Add to entry…",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!isNotebookEntryFile(this.app, file)) return false;
        if (!checking) void openAddToEntry(this.app, file, entryActions);
        return true;
      },
    });

    this.addCommand({
      id: "duplicate-notebook-entry",
      name: "Notebook: Duplicate entry",
      callback: () => {
        const file = getScopedActivePlasmidFile(this.app)
          ?? this.app.workspace.getActiveViewOfType(MolecularWorkbenchView)?.getCurrentFile()
          ?? this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || !isMolBioNotebookNote(this.app, file)) {
          notify.warn("Open a MolBio note to duplicate it");
          return;
        }
        void duplicateNotebookEntry(this.app, file)
          .then((copy) => notify.createdNote(copy.basename, copy.path))
          .catch((error) => notify.error("Duplicate entry", error));
      },
    });

    // Retired from the palette: Notebook's own tab bar switches tabs. The
    // IDs stay available for existing hotkeys.
    this.addCommand({
      id: "open-notebook-home-projects",
      name: "Library: Notebook projects tab (legacy)",
      checkCallback: hiddenFromPalette(() => {
        void this.activateNotebookHomeView().then(() => {
          const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_NOTEBOOK_HOME)[0]?.view;
          if (view instanceof NotebookHomeView) view.showTab("projects");
        });
      }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "open-notebook-home-reports",
      name: "Library: Notebook reports tab (legacy)",
      checkCallback: hiddenFromPalette(() => {
        void this.activateNotebookHomeView().then(() => {
          const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_NOTEBOOK_HOME)[0]?.view;
          if (view instanceof NotebookHomeView) view.showTab("reports");
        });
      }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "open-notebook-knowledge-graph",
      name: "Visualize: Notebook knowledge graph",
      // lazy load Notebook Graph bootstrap (pulls
      // in the NotebookGraphModal). Wrapped in lazyOpen so import failures
      // surface a Notice instead of a silent dead command.
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/notebook-graph-modal-bootstrap"),
          "Notebook Knowledge Graph",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openNotebookGraphModal(this.app, this, { source: "palette" });
        });
      },
    });

    this.addCommand({
      id: "open-ppi-network",
      name: "Visualize: Protein interaction network",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/ppi-modal"), "Protein interaction network");
        if (!mod) return;
        mod.openPpiModal(this.app, this);
      },
    });

    this.addCommand({
      id: "open-restriction-heatmap",
      name: "Visualize: Restriction heatmap",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/restriction-heatmap-modal-bootstrap"),
          "Restriction heatmap",
        );
        if (!mod) return;
        mod.openRestrictionHeatmapModal(this.app, {}, this);
      },
    });

    this.addCommand({
      id: "open-similarity-graph",
      name: "Visualize: Sequence similarity graph",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/similarity-graph-modal"),
          "Similarity Graph",
        );
        if (!mod) return;
        await loadSimilarityGraphWorkerSource();
        withActivePlasmidScope(this.app, scope, () => {
          mod.openSimilarityGraphModal(this.app, undefined, this);
        });
      },
    });

    this.addCommand({
      id: "open-go-dag",
      name: "Visualize: Gene Ontology relationships",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/go-dag-modal"), "Gene Ontology relationships");
        if (!mod) return;
        mod.openGoDagModal(this.app, {}, this);
      },
    });

    this.addCommand({
      id: "open-taxonomy-tree",
      name: "Visualize: NCBI taxonomy tree",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/taxonomy-modal"), "NCBI taxonomy tree");
        if (!mod) return;
        mod.openTaxonomyModal(this.app, {}, this);
      },
    });

    this.addCommand({
      id: "open-construct-deps",
      name: "Visualize: Construct dependencies",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/construct-deps-modal-bootstrap"),
          "Construct dependencies",
        );
        if (!mod) return;
        mod.openConstructDepsModal(this.app, this, { source: "palette" });
      },
    });

    // Inventory is part of the first-run Quick Start, so the browser stays
    // searchable by default. Bulk/admin inventory remains behind advanced
    // commands below.
    this.addCommand({
      id: "open-inventory",
      name: "Library: Inventory",
      callback: () => {
        void this.activateInventoryView();
      },
    });

    this.addCommand({
      id: "open-freezer-map",
      name: "Visualize: Freezer map…",
      callback: () => {
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/freezer-map-modal"), "Freezer map");
          if (mod) new mod.FreezerMapModal(this.app).open();
        })();
      },
    });

    this.addCommand({
      id: "open-plate-map",
      name: "Visualize: Plate map…",
      callback: () => {
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/plate-map-modal"), "Plate map");
          if (mod) new mod.PlateMapModal(this.app).open();
        })();
      },
    });

    this.addCommand({
      id: "inventory-bulk-import",
      name: "Import: Inventory table (bulk)…",
      checkCallback: (checking) => {
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/inventory-bulk-import-modal"),
            "Inventory Bulk Import",
          );
          if (!mod) return;
          new mod.InventoryBulkImportModal(this.app, this).open();
        })();
        return true;
      },
    });

    // Conflict Dashboard. Surfaces every facet of the
    // `find_conflicts` operation as a tab so vault owners can triage
    // missing parents / broken inventory / non-binding primers /
    // out-of-bounds features in one place.
    this.addCommand({
      id: "open-conflict-dashboard",
      name: "Maintenance: Conflict dashboard",
      // lazy load Conflict Dashboard modal.
      checkCallback: (checking) => {
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/conflict-dashboard-modal"),
            "Conflict Dashboard",
          );
          if (!mod) return;
          mod.openConflictDashboardModal(this.app, this);
        })();
        return true;
      },
    });

    // Graph/Debug Health Panel. Surfaces the
    // cumulative `IndexBase` + per-file-cache metrics in a live-polling
    // modal. Includes force-rebuild, clear-cache, and export-as-JSON
    // (for bug reports).
    //
    // lazy-import; see ribbon site above for rationale.
    this.addCommand({
      id: "open-index-health",
      name: "Maintenance: Index health",
      // lazy load.
      checkCallback: (checking) => {
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/index-health-modal"),
            "Index Health modal",
          );
          if (!mod) return;
          mod.openIndexHealthModal(this.app, this);
        })();
        return true;
      },
    });

    this.addCommand({
      id: "open-provenance-timeline",
      name: "Visualize: Provenance timeline",
      // lazy load Provenance Timeline bootstrap
      // (pulls in the 1,593-line ProvenanceTimelineModal).
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/provenance-timeline-modal-bootstrap"),
          "Provenance Timeline",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openProvenanceTimelineModal(this.app, { source: "palette" }, this);
        });
      },
    });

    // Operation Sankey diagram. Walks the operation feed
    // (NDJSON success-hook log) + activity logs to surface the flow of
    // artifacts through registered operations. Filters cover date / kinds /
    // min-flow / root artifact lineage.
    this.addCommand({
      id: "sankey-operations",
      name: "Visualize: Operations Sankey",
      // lazy load Sankey modal
      // (2,327-line module with d3-sankey machinery).
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/sankey-modal"),
          "Sankey modal",
        );
        if (!mod) return;
        // Multi-vault isolation: namespace the counts by appId.
        recordModalOpen("sankey-operations", "palette", this.app);
        withActivePlasmidScope(this.app, scope, () => {
          new mod.SankeyModal(this.app, this).open();
        });
      },
    });

    this.addCommand({
      id: "open-connections-center",
      name: "Visualize: Connections center",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        void loadSimilarityGraphWorkerSource();
        const mod = await this.lazyOpen(
          import("./src/view/connections-center-modal"),
          "Connections Center",
        );
        if (!mod) return;
        await withActivePlasmidScope(this.app, scope, () =>
          mod.openConnectionsCenterModal(this.app, this, { source: "palette" }),
        );
      },
    });

    // Unified Visualize hub. Lazy-loaded because the
    // bootstrap statically imports ConnectionsCenterModal,
    // ConstructDepsModal, and SankeyModal (each multi-thousand-line). The
    // hub is additive: the existing standalone commands above stay
    // registered for keyboard / palette users who prefer them.
    this.addCommand({
      id: "visualize",
      name: "Visualize: Graphs and lineage",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/visualize-hub-bootstrap"),
          "Graphs and lineage",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openVisualizeHub(this.app, this);
        });
      },
    });

    // Retired from the palette: one command per Visualize hub tab. The hub's
    // tab bar (and the standalone Visualize commands above) replace them; the
    // ids stay registered so user hotkeys still open the hub on that tab.
    const retiredHubTabCommands = [
      ["visualize-tab-connections", "Visualize: Connections tab in hub (legacy)", "connections"],
      ["visualize-tab-lineage", "Visualize: Lineage tab in hub (legacy)", "lineage"],
      ["visualize-tab-flow", "Visualize: Flow tab in hub (legacy)", "flow"],
      ["visualize-tab-knowledge-graph", "Visualize: Knowledge tab in hub (legacy)", "knowledge"],
      ["visualize-tab-provenance", "Visualize: Provenance tab in hub (legacy)", "provenance"],
      ["visualize-tab-operon", "Visualize: Operon tab in hub (legacy)", "operon"],
      ["visualize-tab-strategy-preview", "Visualize: Strategy tab in hub (legacy)", "strategy"],
      ["visualize-tab-specialized", "Visualize: Specialized tab in hub (legacy)", "specialized"],
    ] as const;
    for (const [id, name, initialTab] of retiredHubTabCommands) {
      this.addCommand({
        id,
        name,
        checkCallback: hiddenFromPalette(() => {
          void (async () => {
            const mod = await this.lazyOpen(
              import("./src/view/visualize-hub-bootstrap"),
              "Graphs and lineage",
            );
            if (!mod) return;
            mod.openVisualizeHub(this.app, this, { initialTab });
          })();
        }, () => this.settings.showAdvancedCommands),
      });
    }

    // Generic "Export current note to Excalidraw" command.
    // Detects whether the active note carries a plasmid block (renders the
    // plasmid map) or any other markdown (renders the note as the center of
    // a connections-style scene with a single "Note" lens).
    this.addCommand({
      id: "excalidraw-export-active-note",
      name: "Export: Excalidraw scene from active note",
      callback: () => {
        void (async () => {
          const { isExcalidrawInstalled, openInExcalidraw } = await import("./src/excalidraw-plugin-bridge");
          if (!isExcalidrawInstalled(this.app)) {
            notify.warn("Excalidraw isn't installed. Install it from Community plugins to export a scene.");
            return;
          }
          const file = this.resolveActivePlasmidFile();
          if (!file || file.extension !== "md") {
            notify.warn("Open a markdown note first.");
            return;
          }
          try {
            const { plasmidToExcalidraw, connectionsToExcalidraw, wrapForObsidian } = await import("./src/notebook-excalidraw");
            const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as
              | Record<string, unknown>
              | undefined;
            const kind = typeof fm?.["molbio-kind"] === "string" ? (fm["molbio-kind"]) : "";
            const source = await this.app.vault.cachedRead(file);
            const blockMatch = tryExtractPlasmidBlockBody(source);
            let body: string;
            let suggestedBase = file.basename;
            if (kind === "plasmid" || blockMatch) {
              const parsed = blockMatch ? parsePlasmidBlock(blockMatch) : null;
              if (parsed?.ok) {
                const scene = plasmidToExcalidraw({
                  name: parsed.plasmid.name,
                  length: parsed.plasmid.length,
                  topology: parsed.plasmid.topology,
                  features: parsed.plasmid.features.map((f) => ({
                    name: f.name,
                    type: f.type,
                    start: f.start,
                    end: f.end,
                    strand: f.strand as 1 | -1 | 0 | undefined,
                  })),
                });
                // pass `sourceNoteName` so the emitted
                // scene carries a clickable `Source: [[...]]` wiki-link line
                // that survives even when the Excalidraw plugin is disabled.
                body = wrapForObsidian(scene, { sourceNoteName: file.basename });
                suggestedBase = parsed.plasmid.name || file.basename;
              } else {
                // Frontmatter says plasmid but the block didn't parse — fall
                // through to the connections-style export so the user always
                // gets *some* Excalidraw output rather than a hard error.
                const scene = connectionsToExcalidraw({
                  centerNoteName: file.basename,
                  lenses: ["notebook"],
                  nodes: [{ id: file.path, label: file.basename, lens: "notebook", isCenter: true }],
                  edges: [],
                });
                body = wrapForObsidian(scene, { sourceNoteName: file.basename });
              }
            } else {
              // Non-plasmid: emit a connections-shaped scene with the active
              // note as the center and an empty notebook lens. The user can
              // grow this by hand or re-run from the Connections Center.
              const scene = connectionsToExcalidraw({
                centerNoteName: file.basename,
                lenses: ["notebook"],
                nodes: [{ id: file.path, label: file.basename, lens: "notebook", isCenter: true }],
                edges: [],
              });
              body = wrapForObsidian(scene, { sourceNoteName: file.basename });
            }
            const rawFolder = file.parent ? file.parent.path : "";
            const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
            const safeBase = suggestedBase.replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").trim() || file.basename;
            const desired = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;
            // Always write to a fresh path so a pre-existing scene at
            // `desired` is never overwritten and the user's edits survive.
            // `findUnusedVaultPathByExt` walks `${stem}-2`,
            // `${stem}-3`, ... until it finds a free slot.
            const path = findUnusedVaultPathByExt(this.app, desired);
            const target = await this.app.vault.create(path, body);
            const displayName = path.split("/").pop() ?? path;
            notify.createdNote(displayName, path);
            if (!(target instanceof TFile)) {
              return;
            }
            await openInExcalidraw(this.app, target);
          } catch (err) {
            notify.error("Export to Excalidraw", err);
          }
        })();
      },
    });

    // Palette command for the notebook-graph
    // emitter. Mirrors `excalidraw-export-active-note` (above) — reuses the
    // same collectors as `notebook-graph-modal-bootstrap.ts` to build the
    // fact set, runs `graphToExcalidraw`, writes alongside the active note
    // (or vault root), and opens in Excalidraw when the plugin is installed.
    this.addCommand({
      id: "excalidraw-export-notebook-graph",
      name: "Export: Excalidraw scene from notebook graph",
      callback: () => {
        void (async () => {
          const { isExcalidrawInstalled, openInExcalidraw } = await import("./src/excalidraw-plugin-bridge");
          if (!isExcalidrawInstalled(this.app)) {
            notify.warn("Excalidraw isn't installed. Install it from Community plugins to export a scene.");
            return;
          }
          try {
            const { collectFreshNotebookFacts } = await import("./src/notebook-graph-facts");
            const { buildNotebookGraph } = await import("./src/notebook-graph");
            const { graphToExcalidraw, wrapForObsidian } = await import("./src/notebook-excalidraw");
            // Collect every notebook-candidate path the bootstrap would, so
            // the command and the modal chip emit the same scene.
            const candidatePaths: string[] = [];
            for (const f of this.app.vault.getFiles()) {
              if (f.extension.toLowerCase() !== "md") continue;
              if (f.basename.startsWith("__test_") || f.basename.startsWith("__fixture_")) continue;
              const cache = this.app.metadataCache.getFileCache(f);
              const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
              if (!fm) continue;
              let isCandidate = false;
              if (fm["molbio-id"] || fm.molbio_id) isCandidate = true;
              else if (fm["molbio-research-kind"]) isCandidate = true;
              else if (fm["molbio-node-state"] || fm["molbio-status"]) isCandidate = true;
              else if (fm["molbio-source-note"] || fm["molbio-protein-note"]) isCandidate = true;
              else if (fm["molbio-parent-notes"]) isCandidate = true;
              else if (fm.source_note || fm.source_path) isCandidate = true;
              else if (fm["molbio-operation"]) isCandidate = true;
              else {
                for (const key of Object.keys(fm)) {
                  if (key.startsWith("molbio-")) { isCandidate = true; break; }
                }
              }
              if (isCandidate) candidatePaths.push(f.path);
            }
            const { facts } = await collectFreshNotebookFacts(this.app, { paths: candidatePaths });
            if (facts.length === 0) {
              notify.warn("No notebook records found to export.");
              return;
            }
            const graph = buildNotebookGraph(facts);
            if (graph.nodes.length === 0) {
              notify.warn("Notebook graph is empty — nothing to export.");
              return;
            }
            const activeFile = this.resolveActivePlasmidFile();
            const activeBasename = activeFile && activeFile.extension.toLowerCase() === "md"
              ? activeFile.basename
              : "";
            const title = activeBasename
              ? `Notebook Graph — ${activeBasename}`
              : "Notebook Graph";
            const idByPath = new Map<string, string>();
            for (const n of graph.nodes) idByPath.set(n.path, n.id);
            const exNodes = graph.nodes.map((n) => ({
              id: n.id,
              label: n.title || n.path,
              kind: n.role,
            }));
            const exEdges = graph.relations
              .map((rel) => {
                const source = idByPath.get(rel.fromPath);
                const target = idByPath.get(rel.toPath);
                if (!source || !target) return null;
                return { source, target, label: rel.label };
              })
              .filter((e): e is { source: string; target: string; label: string } => e !== null);
            const scene = graphToExcalidraw({
              title,
              nodes: exNodes,
              edges: exEdges,
              sourceNotePath: activeFile?.path,
            });
            const rawFolder = activeFile?.parent?.path ?? "";
            const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
            const safeBase = (activeBasename
              ? `${activeBasename}-notebook-graph`
              : "Notebook Graph"
            ).replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_").trim();
            const path = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;
            // produce body via a factory so writeExcalidrawSceneSafely
            // can re-stamp `last-export-at` AFTER the user confirms overwrite (so
            // the timestamp reflects the actual write, not the moment we built the
            // scene). The factory also keeps the wrapForObsidian wiring local so
            // the helper doesn't need to know our scene shape.
            const buildBody = (lastExportAt: number): string =>
              wrapForObsidian(scene, {
                lastExportAt,
                ...(activeBasename ? { sourceNoteName: activeBasename } : {}),
              });
            const target = await writeExcalidrawSceneSafely(
              this.app,
              path,
              buildBody,
              (file, lastExportAt) => spawnExcalidrawOverwriteConfirm(this.app, file, lastExportAt),
              (msg) => notify.warn(msg),
            );
            if (!target) {
              // Either the user cancelled the overwrite prompt or the helper
              // surfaced its own Notice on a write failure — either way the
              // command is done.
              return;
            }
            await openInExcalidraw(this.app, target);
          } catch (err) {
            notify.error("Export notebook graph to Excalidraw", err);
          }
        })();
      },
    });

    // Palette command for the inventory↔plasmid
    // emitter. Reuses the bootstrap's `collectInventoryIndex` so the scene
    // matches what the Inventory modal would render.
    this.addCommand({
      id: "excalidraw-export-inventory-graph",
      name: "Export: Excalidraw scene from inventory graph",
      callback: () => {
        void (async () => {
          const { isExcalidrawInstalled, openInExcalidraw } = await import("./src/excalidraw-plugin-bridge");
          if (!isExcalidrawInstalled(this.app)) {
            notify.warn("Excalidraw isn't installed. Install it from Community plugins to export a scene.");
            return;
          }
          try {
            const { inventoryGraphToExcalidraw, wrapForObsidian } = await import("./src/notebook-excalidraw");
            const index = collectInventoryIndex(this.app);
            if (index.items.length === 0) {
              notify.warn("Inventory is empty — nothing to export.");
              return;
            }
            const plasmidPathToId = new Map<string, string>();
            const plasmids: Array<{ id: string; name: string }> = [];
            for (const item of index.items) {
              const p = item.plasmidPath;
              if (!p) continue;
              if (plasmidPathToId.has(p)) continue;
              const id = `plasmid:${p}`;
              plasmidPathToId.set(p, id);
              const base = p.replace(/^.*[\\/]/, "").replace(/\.md$/i, "") || p;
              plasmids.push({ id, name: base });
            }
            const items = index.items.map((item) => {
              const linkedPlasmids: string[] = [];
              if (item.plasmidPath) {
                const pid = plasmidPathToId.get(item.plasmidPath);
                if (pid) linkedPlasmids.push(pid);
              }
              return {
                id: `item:${item.id}`,
                name: item.name || item.id,
                kind: item.kind,
                linkedPlasmids,
              };
            });
            const activeFile = this.resolveActivePlasmidFile();
            // capture the active basename so we can
            // (a) emit a clickable Source: [[…]] line and (b) suffix the
            // filename with the active note name to avoid collisions when two
            // notes export the inventory graph from different folders.
            const activeBasename = activeFile && activeFile.extension.toLowerCase() === "md"
              ? activeFile.basename
              : "";
            const scene = inventoryGraphToExcalidraw({
              items,
              plasmids,
              sourceNotePath: activeFile?.path,
            });
            const rawFolder = activeFile?.parent?.path ?? "";
            const folder = rawFolder === "/" ? "" : rawFolder.replace(/^\/+/, "");
            // avoid filename collisions across folders.
            const safeBase = (activeBasename
              ? `Inventory Graph - ${activeBasename}`
              : "Inventory Graph"
            )
              .replace(/[\\/:*?"<>|#^[\]\t\r\n]+/g, "_")
              .trim();
            const path = folder ? `${folder}/${safeBase}.excalidraw.md` : `${safeBase}.excalidraw.md`;
            // see notebook-graph export above for the
            // rationale on this factory + writeExcalidrawSceneSafely pattern.
            const buildBody = (lastExportAt: number): string =>
              wrapForObsidian(scene, {
                lastExportAt,
                ...(activeBasename ? { sourceNoteName: activeBasename } : {}),
              });
            const target = await writeExcalidrawSceneSafely(
              this.app,
              path,
              buildBody,
              (file, lastExportAt) => spawnExcalidrawOverwriteConfirm(this.app, file, lastExportAt),
              (msg) => notify.warn(msg),
            );
            if (!target) {
              return;
            }
            await openInExcalidraw(this.app, target);
          } catch (err) {
            notify.error("Export inventory graph to Excalidraw", err);
          }
        })();
      },
    });

    this.addCommand({
      id: "open-operon-context",
      name: "Visualize: Operon neighborhood",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/operon-modal"), "Operon neighborhood");
        if (!mod) return;
        mod.openOperonModal(this.app, { source: "palette" }, this);
      },
    });

    registerNotebookEntryCommand(this);

    this.addCommand({
      id: "create-editable-notebook-templates",
      name: "Notebook: Create editable templates…",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/notebook-user-templates"), "Notebook templates");
        if (!mod) return;
        new mod.CreateEditableNotebookTemplatesModal(this.app, this.settings.notebookTemplatesFolder, async (folder) => {
          this.settings.notebookTemplatesFolder = folder;
          await this.saveSettings();
        }).open();
      },
    });

    this.addCommand({
      id: "convert-notebook-entries-to-plain-markdown",
      name: "Notebook: Convert entries to plain Markdown…",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/notebook-plain-migration"), "Notebook conversion");
        if (mod) await mod.openNotebookPlainMigration(this.app);
      },
    });

    this.addCommand({
      id: "tidy-properties",
      name: "Notebook: Tidy generated properties…",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/machine-note-properties-tidy-modal"), "MolBio property tidy");
        if (mod) await mod.openMachineNotePropertyTidy(this.app);
      },
    });

    this.addCommand({
      id: "open-artifact-inbox",
      name: "Library: Artifact inbox",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/artifact-inbox-modal"),
          "Artifact Inbox",
        );
        if (!mod) return;
        new mod.ArtifactInboxModal(this.app).open();
      },
    });

    this.addCommand({
      id: "import-article-doi",
      name: "Import: Article by DOI…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/article-import-modal"),
          "Article Import",
        );
        if (!mod) return;
        new mod.ArticleImportModal(this.app).open();
      },
    });

    this.addCommand({
      id: "export-ro-crate-package",
      name: "Export: Share project package…",
      callback: async () => {
        const scopedFile = getScopedActivePlasmidFile(this.app);
        const notebook = scopedFile ? null : this.app.workspace.getActiveViewOfType(NotebookHomeView);
        const sourceFile = scopedFile ?? (notebook ? notebook.getSelectedNoteFile() : this.resolveActivePlasmidFile());
        if (!sourceFile) {
          notify.warn("Select a Notebook row or open the note you want to package, then run this command again.");
          return;
        }
        await this.openSharePackage(sourceFile.path);
      },
    });

    this.addCommand({
      id: "export-notion-csv",
      name: "Export: For Notion (CSV)…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/notion-csv-export-modal"),
          "Notion CSV export",
        );
        if (!mod) return;
        new mod.NotionCsvExportModal(this.app).open();
      },
    });

    this.addCommand({
      id: "update-note-references-to-links",
      name: "Maintenance: Update note references to links",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/note-reference-migration-modal"), "Note references");
        if (mod) new mod.NoteReferenceMigrationModal(this.app).open();
      },
    });

    this.addCommand({
      id: "team-memory-preview-gbrain-projection",
      // The name says GBrain, so a palette search for it finds the command.
      // It is always in the palette, unlike the other integration commands. Opening only previews; writing needs a click.
      name: "Team memory: Preview and write GBrain pages…",
      callback: () => { void this.openTeamMemoryModal(); },
    });

    this.addCommand({
      id: "new-article-citation-note",
      name: "New: Article note…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("article-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-project-record",
      name: "New: Project record…",
      // A project is where a new user's work starts, so it is in the palette
      // with the setting off, like Notebook: New entry. The other record
      // commands stay behind "Show all commands".
      checkCallback: (checking) => {
        if (checking) return true;
        void this.openNotebookRecord("project-record");
        return true;
      },
    });

    this.addCommand({
      id: "new-protocol-record",
      name: "New: Protocol record…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("protocol-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-artifact-record",
      name: "New: Artifact record…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("artifact-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-material-record",
      name: "New: Material record (legacy)",
      checkCallback: hiddenFromPalette(() => { void this.activateInventoryView(); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-sample-record",
      name: "New: Sample record (legacy)",
      checkCallback: hiddenFromPalette(() => { void this.activateInventoryView(); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-dataset-record",
      name: "New: Dataset record…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("dataset-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-result-record",
      name: "New: Result record…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("result-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "new-eln-sync-record",
      name: "New: ELN sync record…",
      checkCallback: hiddenFromPalette(() => { void this.openNotebookRecord("eln-sync-record"); }, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "primer-library",
      name: "Library: Primer library",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/primer-library-modal"), "Primer library");
        if (!m) return;
        new m.PrimerLibraryModal(this.app).open();
      },
    });

    this.addCommand({
      id: "find-feature",
      name: "Library: Find feature across vault…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/feature-search-modal"),
          "Feature Search",
        );
        if (!mod) return;
        new mod.FeatureSearchModal(this.app).open();
      },
    });

    this.addCommand({
      id: "compare-plasmids",
      name: "Analyze: Compare two plasmids…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const m = await this.lazyOpen(import("./src/view/comparison-modal"), "Compare plasmids");
        if (!m) return;
        withActivePlasmidScope(this.app, scope, () => {
          new m.ComparisonModal(this.app).open();
        });
      },
    });

    this.addCommand({
      id: "compare-plasmid-with-active",
      name: "Analyze: Compare with active plasmid…",
      // checkCallback so the command palette only surfaces this when an
      // active file is open (the modal still handles the "not a plasmid"
      // case via its existing Notice path).
      checkCallback: (checking: boolean) => {
        const active = this.resolveActivePlasmidFile();
        if (!active) return false;
        if (!checking) {
          void (async () => {
            const m = await this.lazyOpen(import("./src/view/comparison-modal"), "Compare plasmids");
            if (!m) return;
            new m.ComparisonModal(this.app, { plasmidAPath: active.path }).open();
          })();
        }
        return true;
      },
    });

    this.addCommand({
      id: "show-shortcuts",
      // Keep the shortcut terms searchable in the command palette.
      name: "Help: Keyboard shortcuts",
      // Idempotent toggle. A second chord press while the
      // overlay is open closes it instead of stacking a duplicate
      // modal on top of the first (which would orphan the original
      // underneath and break the chord until the user
      // manually closed every copy). The pure-logic FSM lives in
      // `src/view/shortcuts-toggle.ts` so it stays unit-testable
      // without booting Obsidian.
      callback: () => runShortcutsToggle(this.shortcutsToggleState, async () => {
        const m = await this.lazyOpen(import("./src/view/shortcuts-modal"), "Shortcuts");
        if (!m) return null;
        return new m.ShortcutsModal(this.app);
      }),
    });

    this.addCommand({
      id: "show-welcome",
      name: "Help: Welcome screen",
      callback: () => {
        void this.openWelcomeModal();
      },
    });

    // Power-user discovery surfaces — three lightweight "what can this plugin
    // do?" modals registered via dynamic import so the bundle doesn't pull
    // them in at startup. Each one degrades to a notify.warn if the dynamic
    // import fails at runtime.
    this.addCommand({
      id: "open-glossary",
      name: "Help: Glossary",
      callback: () => {
        import("./src/view/glossary-modal").then(({ openGlossaryModal }) => {
          openGlossaryModal(this.app);
        }).catch(() => {
          notify.warn("Glossary not available — try reloading the plugin");
        });
      },
    });

    this.addCommand({
      id: "molecular-calculators",
      name: "Analyze: Calculators",
      callback: () => {
        const scoped = getScopedActivePlasmidContext(this.app);
        const scopedPlasmidView = scoped?.plasmidView instanceof PlasmidView ? scoped.plasmidView : null;
        const file = this.resolveActivePlasmidFile();
        const selection = resolveActiveWorkbenchSelectionContext(this.app);
        const view = scopedPlasmidView
          ?? (scoped?.workbench instanceof MolecularWorkbenchView ? null : this.app.workspace.getActiveViewOfType(PlasmidView));
        const plasmid = view?.getCurrentPlasmid();
        const feature = view?.getSelectedFeature();
        void (async () => {
          const lengths: Array<{ label: string; lengthBp: number }> = [];
          let lengthBp = plasmid?.length;
          if (!lengthBp && file) {
            const source = this.getOpenMarkdownSource(file) ?? await this.app.vault.cachedRead(file).catch(() => "");
            const block = tryExtractPlasmidBlockBody(source);
            const parsed = block ? parsePlasmidBlock(block) : null;
            if (parsed?.ok) lengthBp = parsed.plasmid.length;
          }
          if (lengthBp) lengths.push({ label: "Use plasmid length", lengthBp });
          const selectedLength = selection?.range.lengthBp ?? (feature && plasmid
            ? (feature.end >= feature.start ? feature.end - feature.start + 1 : plasmid.length - feature.start + feature.end + 1)
            : null);
          if (selectedLength) lengths.push({ label: "Use selected length", lengthBp: selectedLength });
          const mod = await this.lazyOpen(import("./src/view/molecular-calculators-modal"), "Calculators");
          if (mod) new mod.CalculatorsModal(this.app, lengths).open();
        })().catch(error => notify.error("Calculators", error));
      },
    });

    this.addCommand({
      id: "open-all-actions",
      name: "Help: All actions",
      callback: () => {
        import("./src/view/all-actions-modal").then(({ openAllActionsModal }) => {
          openAllActionsModal(this.app);
        }).catch(() => {
          notify.warn("All actions modal not available");
        });
      },
    });

    this.addCommand({
      id: "set-up-agent-access",
      name: "Settings: Set up agent access",
      callback: () => {
        this.settings.agentAccessSettingsOpen = true;
        void this.saveSettings().catch((error: unknown) => notify.error("Save agent settings", error));
        const settings = (this.app as App & { setting?: { open: () => void; openTabById: (id: string) => void; activeTab?: { revealAgentAccessSettings?: () => void } | null } }).setting;
        settings?.open(); settings?.openTabById(this.manifest.id);
        settings?.activeTab?.revealAgentAccessSettings?.();
      },
    });

    this.addCommand({
      id: "open-operations-list",
      name: "Help: Registered operations (HTTP/MCP)",
      checkCallback: (checking) => {
        if (!this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/operations-list-modal"), "Operations list");
          if (!mod) return;
          mod.openOperationsListModal(this.app, this.operationsListModalHost());
        })();
        return true;
      },
    });

    this.addCommand({
      id: "show-lineage",
      name: "Visualize: Cloning lineage (tree view)",
      checkCallback: (checking: boolean) => {
        if (checking && !this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/lineage-modal"),
            "Lineage",
          );
          if (!mod) return;
          new mod.LineageModal(this.app).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "add-feature",
      name: "Sequence: Add feature…",
      checkCallback: (checking: boolean) => {
        // Only surface the command when the active note has a plasmid block.
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void this.openAddFeatureModalForFile(file);
        return true;
      },
    });

    this.addCommand({
      id: "import-sequence-files",
      name: "Import: Sequence files from disk…",
      callback: () => this.openNewPlasmidChoice("files"),
    });

    // ── 5. GenBank import command ────────────────────────────────────────
    this.addCommand({
      id: "import-genbank",
      name: "Import: GenBank…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/import-genbank-modal"),
          "Import GenBank",
        );
        if (!mod) return;
        new mod.ImportGenBankModal({
          app: this.app,
          onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          parserClient: this.settings.useParserWorker ? this.parserClient : undefined,
        }).open();
      },
    });

    // ── 5b. FASTA import command ────────────────────────────────────────
    this.addCommand({
      id: "import-fasta",
      name: "Import: FASTA…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/import-fasta-modal"),
          "Import FASTA",
        );
        if (!mod) return;
        new mod.ImportFastaModal({
          app: this.app,
          onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          parserClient: this.settings.useParserWorker ? this.parserClient : undefined,
        }).open();
      },
    });

    // ── 5b1. Sequence recovery into current note ────────────────────────
    this.addCommand({
      id: "import-sequence-into-note",
      name: "Sequence: Add sequence…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void this.openSequenceRecoveryModal({ file });
        return true;
      },
    });

    // ── 5b2. AB1 (Sanger trace) import command ────────────────────────────
    this.addCommand({
      id: "import-ab1",
      name: "Import: Sanger trace (AB1)…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/import-ab1-modal"),
          "Import Sanger trace",
        );
        if (!mod) return;
        new mod.ImportAb1Modal({ app: this.app }).open();
      },
    });

    // ── 5b3. MSA Builder ──────────────────────────────────────
    this.addCommand({
      id: "open-msa-builder",
      name: "Analyze: Build Sanger MSA…",
      callback: () => {
        // The open plasmid, when there is one, is the reference the traces start against.
        void this.launchMsaBuilder({}, resolveActivePlasmidFile(this.app));
      },
    });

    // MSA Selection Mode toggle
    this.addCommand({
      id: "msa-selection-mode-toggle",
      name: "Analyze: Toggle Sanger read tray",
      callback: () => {
        void msaSelectionMode.toggleMode()?.catch((error) => notify.error("Toggle Sanger read tray", error));
      },
    });

    // ── 5c. Sync all plasmid metadata ────────────────────────
    const collectPlasmidMetadataSyncCandidates = async () => {
      const noteIndex = getOrCreateVaultNoteIndex(this.app, this);
      await noteIndex.settle();
      const files = noteIndex.query({ excludeShareExports: true })
        .filter((entry) => entry.file.extension.toLowerCase() === "md" && entry.hasPlasmidBlock)
        .map((entry) => entry.file);
      const candidates: Array<{
        file: TFile;
        plasmid: Plasmid;
        revision: ReturnType<typeof computeVaultRevision>;
        plan: PlasmidMetadataSyncPlan;
      }> = [];
      let failed = 0;
      for (const file of files) {
        try {
          const source = await this.app.vault.read(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) continue;
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) continue;
          const sourceMetadata = parseSourceFrontmatter(source);
          if (sourceMetadata.present && sourceMetadata.frontmatter === null) continue;
          const plan = buildPlasmidMetadataSyncPlan(parsed.plasmid, sourceMetadata.frontmatter, {
            includeComputed: true,
            internalMetadata: readCloningNoteMetadata(source, sourceMetadata.frontmatter),
          });
          if (Object.keys(plan.patch).length === 0) continue;
          candidates.push({
            file,
            plasmid: parsed.plasmid,
            revision: computeVaultRevision(source),
            plan,
          });
        } catch (err) {
          failed++;
          console.error(`[molbio] sync-plasmid-metadata failed for ${file.path}:`, err);
        }
      }
      return { candidates, failed };
    };
    const syncPlasmidMetadataWithPreview = async (
      pending?: Awaited<ReturnType<typeof collectPlasmidMetadataSyncCandidates>>,
    ): Promise<void> => {
      const { candidates, failed: scanFailures } = pending ?? await collectPlasmidMetadataSyncCandidates();
      let failed = scanFailures;
      if (candidates.length === 0) {
        notify.ok(failed > 0
          ? `No missing metadata values to sync; ${failed} plasmid note${failed === 1 ? "" : "s"} could not be processed.`
          : "No missing plasmid metadata values to sync.");
        return;
      }
      const changes = candidates.flatMap(({ file, plan }) =>
        formatPlasmidMetadataSyncChanges(file.path, plan));
      const groups = groupPlasmidMetadataSyncChanges(changes);
      const fillCount = groups.filter((group) => group.action === "Adds").reduce((sum, group) => sum + group.noteCount, 0);
      const updateCount = groups.filter((group) => group.action === "Updates").reduce((sum, group) => sum + group.noteCount, 0);
      const keepCount = groups.filter((group) => group.action === "Keeps").reduce((sum, group) => sum + group.noteCount, 0);
      const accepted = await confirmDialog(this.app, {
        title: "Sync plasmid metadata?",
        message: `Fill ${fillCount.toLocaleString()} missing value${fillCount === 1 ? "" : "s"} and refresh ${updateCount.toLocaleString()} MolBio-generated value${updateCount === 1 ? "" : "s"} across ${candidates.length.toLocaleString()} eligible plasmid note${candidates.length === 1 ? "" : "s"} with unsynced values. User-authored values are preserved.`
          + (keepCount > 0 ? ` Keep ${keepCount.toLocaleString()} existing value${keepCount === 1 ? "" : "s"} listed below.` : ""),
        confirmText: "Sync values",
        cancelText: "Cancel",
        content: (el) => {
          el.createEl("pre", { cls: "molbio-confirm-value-list" }).setText(changes.join("\n"));
        },
      });
      if (!accepted) return;
      let synced = 0;
      for (const candidate of candidates) {
        try {
          await syncPlasmidMetadata(this.app, candidate.file, candidate.plasmid, {
            includeComputed: true,
            expectedSourceRevision: candidate.revision,
            plan: candidate.plan,
          });
          synced++;
        } catch (err) {
          failed++;
          console.error(`[molbio] sync-plasmid-metadata failed for ${candidate.file.path}:`, err);
        }
      }
      const noun = `plasmid note${synced === 1 ? "" : "s"}`;
      if (failed > 0) {
        notify.warn(
          `Synced metadata for ${synced} ${noun}; ${failed} could not be processed. See console for details.`,
        );
      } else {
        notify.ok(`Synced metadata for ${synced} ${noun}.`);
      }
    };
    this.addCommand({
      id: "sync-plasmid-metadata",
      name: "Maintenance: Sync plasmid metadata",
      checkCallback: (checking) => {
        if (checking) return true;
        void syncPlasmidMetadataWithPreview();
        return true;
      },
    });

    this.addCommand({
      id: "open-table-views",
      name: "Notebook: Open table views",
      checkCallback: (checking) => {
        if (checking) return true;
        void this.openTableViews();
        return true;
      },
    });

    this.addCommand({
      id: "create-starter-bases",
      name: "Notebook: Create starter Bases",
      checkCallback: (checking) => {
        if (checking) return true;
        // "Table views" asks for its own tab; this run takes it once, so a later run opens where it always did.
        const openIn = this.starterBasesLeaf;
        this.starterBasesLeaf = null;
        void (async () => {
          const {
            buildStarterBaseFiles,
            describeStarterBaseChange,
            isGeneratedStarterBase,
            updateStarterBase,
          } = await import("./src/notebook-bases");
          const bases = buildStarterBaseFiles(undefined, this.settings.notebookTemplatesFolder, { uncheckedEvidenceLabel: true });
          const existing = await Promise.all(bases.map(async (base) => {
            const file = this.app.vault.getAbstractFileByPath(base.path);
            if (!(file instanceof TFile)) return { base, file: null, content: null };
            return { base, file, content: await this.app.vault.read(file) };
          }));
          const updates = existing.filter((entry) =>
            entry.file && entry.content !== null && entry.content !== entry.base.content
            && isGeneratedStarterBase(entry.base, entry.content),
          );
          // Same name as a starter, but edited: never overwritten, only named.
          const customized = existing.filter((entry) =>
            entry.file && entry.content !== null && entry.content !== entry.base.content
            && !isGeneratedStarterBase(entry.base, entry.content),
          );
          const shouldUpdate = updates.length > 0 && await confirmDialog(this.app, {
            title: "Update starter Bases views?",
            message: `Update ${updates.length} existing starter view${updates.length === 1 ? "" : "s"}? A .bak copy of each view is saved first.`,
            confirmText: "Update",
            cancelText: "Skip",
            content: (el) => {
              const list = el.createEl("ul", { cls: "molbio-confirm-path-list molbio-starter-bases-list" });
              for (const { base, content } of updates) {
                list.createEl("li", { text: `${base.path} — ${describeStarterBaseChange(base, content!)}` });
              }
              if (customized.length === 0) return;
              el.createEl("p", { text: "Customized, not updated:" });
              const kept = el.createEl("ul", { cls: "molbio-confirm-path-list molbio-starter-bases-list" });
              for (const { base } of customized) kept.createEl("li", { text: base.path });
            },
          });
          let created = 0;
          let skipped = 0;
          let updated = 0;
          let firstCreated: TFile | null = null;
          for (const { base, file, content } of existing) {
            if (file) {
              if (shouldUpdate && content !== null && updates.some((entry) => entry.base.path === base.path)) {
                const result = await updateStarterBase(this.app.vault, file, base, content);
                if (result === "updated") updated++;
                else skipped++;
              } else skipped++;
              continue;
            }
            if (this.app.vault.getAbstractFileByPath(base.path)) {
              skipped++;
              continue;
            }
            await ensureParentFolder(this.app, base.path);
            const createdFile = await this.app.vault.create(base.path, base.content);
            if (!firstCreated && createdFile instanceof TFile) firstCreated = createdFile;
            created++;
          }
          const library = existing.find(({ base }) => base.path.endsWith("/Plasmid Library.base"))?.file;
          const toOpen = firstCreated ?? library;
          if (toOpen) await (openIn ? openIn() : this.app.workspace.getLeaf(false)).openFile(toOpen);
          const customizedNames = customized.map(({ base }) => base.path.slice(base.path.lastIndexOf("/") + 1, -".base".length));
          notify.ok(
            `MolBio Bases: created ${created}, updated ${updated}, skipped ${skipped}.`
            + (customizedNames.length > 0 ? ` Customized, not updated: ${customizedNames.join(", ")}.` : ""),
          );
          const pendingSync = await collectPlasmidMetadataSyncCandidates();
          if (pendingSync.candidates.length === 0) return;
          const syncNow = await confirmDialog(this.app, {
            title: "Save queryable plasmid properties?",
            message: "Saves GC% and unique cutters to plasmid notes so Bases can show them. Existing values stay.",
            confirmText: "Review changes",
            cancelText: "Later",
          });
          if (syncNow) await syncPlasmidMetadataWithPreview(pendingSync);
        })();
        return true;
      },
    });

    const moveActivityIntoNotes = () => {
      void (async () => {
        const activity = await import("./src/view/activity-log");
        const preview = await activity.previewActivityIntoNotes(this.app);
        const eventsToCopy = preview.reduce((sum, item) => sum + item.eventsToCopy, 0);
        const sidecars = [...new Map(preview.flatMap((item) => item.sidecarFile ? [[item.sidecarFile.path, item.sidecarFile] as const] : [])).values()];
        if (preview.length === 0 && sidecars.length === 0) {
          notify.ok("No activity needs to move into notes.");
          return;
        }
        const frontmatterCount = preview.reduce((sum, item) => sum + item.frontmatterCount, 0);
        const sidecarCount = preview.reduce((sum, item) => sum + item.sidecarCount, 0);
        const visible = preview.slice(0, 8);
        const hiddenCount = preview.length - visible.length;
        const shouldCopy = await confirmDialog(this.app, {
          title: "Move activity into notes?",
          message: eventsToCopy > 0
            ? `Copy and verify ${eventsToCopy} event${eventsToCopy === 1 ? "" : "s"} into ${preview.length} owning note${preview.length === 1 ? "" : "s"}. Sources include ${frontmatterCount} frontmatter event${frontmatterCount === 1 ? "" : "s"} and ${sidecarCount} sidecar event${sidecarCount === 1 ? "" : "s"}. Existing history stays in place until verification succeeds.`
            : `No events need copying across ${preview.length} owning note${preview.length === 1 ? "" : "s"}. The preview found ${frontmatterCount} frontmatter event${frontmatterCount === 1 ? "" : "s"} and ${sidecarCount} sidecar event${sidecarCount === 1 ? "" : "s"} already represented in note appendices.`,
          confirmText: eventsToCopy > 0 ? "Copy activity into notes" : "Verify activity in notes",
          content: (el) => {
            const ul = el.createEl("ul", { cls: "molbio-confirm-path-list" });
            for (const item of visible) {
              ul.createEl("li", {
                text: `${item.path} (${item.eventsToCopy} to copy; ${item.appendixCount} already in note)`,
              });
            }
            if (hiddenCount > 0) {
              el.createEl("p", {
                cls: "molbio-confirm-path-more",
                text: `…and ${hiddenCount} more note${hiddenCount === 1 ? "" : "s"}`,
              });
            }
          },
        });
        if (!shouldCopy) return;
        const result = await activity.migrateActivityIntoNotes(this.app, preview.map((item) => item.file));
        if (result.failures.length > 0) {
          notify.warn(`Copied ${result.verified} event${result.verified === 1 ? "" : "s"}; ${result.failures.length} note${result.failures.length === 1 ? " needs" : "s need"} another verification pass.`);
        } else {
          notify.ok(`Copied and verified ${result.verified} activity event${result.verified === 1 ? "" : "s"} in ${result.migrated} note${result.migrated === 1 ? "" : "s"}.`);
        }
        if (result.verifiedSidecars.length === 0) return;
        const moveSidecars = await confirmDialog(this.app, {
          title: "Move copied sidecars to trash?",
          message: `Move ${result.verifiedSidecars.length} verified activity sidecar${result.verifiedSidecars.length === 1 ? "" : "s"} to trash? Obsidian uses the vault trash if the system trash is unavailable.`,
          confirmText: "Move sidecars to trash",
          destructive: true,
          content: (el) => {
            const ul = el.createEl("ul", { cls: "molbio-confirm-path-list" });
            for (const sidecar of result.verifiedSidecars.slice(0, 8)) ul.createEl("li", { text: sidecar.path });
            if (result.verifiedSidecars.length > 8) {
              const remainingSidecars = result.verifiedSidecars.length - 8;
              el.createEl("p", {
                cls: "molbio-confirm-path-more",
                text: `…and ${remainingSidecars} more sidecar${remainingSidecars === 1 ? "" : "s"}`,
              });
            }
          },
        });
        if (!moveSidecars) return;
        const moved = await activity.trashLegacyActivitySidecars(this.app, result.verifiedSidecars);
        const skipped = result.verifiedSidecars.length - moved;
        if (skipped) {
          notify.warn(`Moved ${moved} to trash. Skipped ${skipped} because files changed or were unavailable.`);
        } else {
          notify.ok(`Moved ${moved} sidecar${moved === 1 ? "" : "s"} to trash.`);
        }
      })();
    };

    // Hidden command alias kept registered so user-assigned hotkeys continue working.
    this.addCommand({
      id: "extract-activity-provenance",
      name: "Maintenance: Move activity into notes (legacy)",
      checkCallback: hiddenFromPalette(moveActivityIntoNotes, () => this.settings.showAdvancedCommands),
    });

    this.addCommand({
      id: "move-activity-into-notes",
      name: "Maintenance: Move activity into notes",
      checkCallback: (checking) => {
        if (!this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        moveActivityIntoNotes();
        return true;
      },
    });

    // Reconcile graph frontmatter (canonicalize legacy/synonym
    // relation keys onto the canonical write key, additive by default).
    this.addCommand({
      id: "reconcile-graph-frontmatter",
      name: "Maintenance: Reconcile graph frontmatter",
      checkCallback: (checking) => {
        if (!this.settings.showAdvancedCommands) return false;
        if (checking) return true;
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/reconcile-frontmatter-modal"),
            "Reconcile graph frontmatter",
          );
          if (!mod) return;
          new mod.ReconcileFrontmatterModal(this.app).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "create-plasmid-from-sample",
      name: "New: Sample plasmid…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/sample-plasmid-picker-modal"),
          "Sample plasmid",
        );
        if (!mod) return;
        new mod.SamplePlasmidPickerModal(this.app).open();
      },
    });

    this.addCommand({
      id: "install-sample-workspace",
      name: "New: Install pUC19 + sample notes",
      callback: () => this.installSampleWorkspace(),
    });

    // ── 6. Find ORFs command ─────────────────────────────────────────────
    this.addCommand({
      id: "find-orfs",
      name: "Analyze: Find open reading frames (ORFs)",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          // Open the modal even when no sequence is present so users see the
          // sequence-required empty state.
          const mod = await this.lazyOpen(
            import("./src/view/orf-finder-modal"),
            "ORF Finder",
          );
          if (!mod) return;
          new mod.OrfFinderModal({
            app: this.app,
            plasmid: parsed.plasmid,
            file,
          }).open();
        })();
        return true;
      },
    });

    // ── 7. Export GenBank command ────────────────────────────────────────
    this.addCommand({
      id: "export-genbank",
      name: "Export: Plasmid as GenBank",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/export-genbank-modal"),
            "Export GenBank",
          );
          if (!mod) return;
          new mod.ExportGenBankModal({
            app: this.app,
            file,
            plasmid: parsed.plasmid,
          }).open();
        })();
        return true;
      },
    });

    // ── 7b. Export FASTA command ──────────────────────────────────────────
    // The digest "Copy fragments as FASTA" and MSA aligned-FASTA paths copy to
    // the clipboard; this command writes
    // `>{plasmid.name}\n{sequence}\n` into the vault next to the active
    // note via `findUnusedVaultPathByExt` so a collaborator can drop the
    // file straight back into "Import FASTA" or into a BLAST tool.
    this.addCommand({
      id: "export-fasta",
      name: "Export: Plasmid as FASTA",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          const plasmid = parsed.plasmid;
          if (!plasmid.sequence) {
            notify.sequenceRequired("FASTA export");
            return;
          }
          try {
            const folder = file.parent && file.parent.path !== "/" ? file.parent.path : "";
            const safeStem = sanitizeVaultSegment(plasmid.name, "plasmid");
            const desired = folder ? `${folder}/${safeStem}.fa` : `${safeStem}.fa`;
            let finalPath = findUnusedVaultPathByExt(this.app, desired);
            // Preserve display name and topology with an explicit extension;
            // the first word remains a conventional FASTA identifier.
            const identifier = plasmid.name.trim().split(/\s+/)[0].replace(/[^\w.-]/g, "_") || "molbio";
            const lines: string[] = [`>${identifier} [topology=${plasmid.topology}] [molbio-display-name] ${plasmid.name.replace(/[\r\n]/g, " ")}`];
            for (let i = 0; i < plasmid.sequence.length; i += 60) {
              lines.push(plasmid.sequence.slice(i, i + 60));
            }
            const fasta = lines.join("\n") + "\n";
            const { prepareStandaloneExport, writeWithPrivateOwnership } = await import("./src/standalone-export-privacy");
            const { createExportContinuityReport, notifyExportReport } = await import("./src/view/export-continuity");
            const privacy = await prepareStandaloneExport(this.app, [file.path]);
            const path = await (await import("./src/view/msa-export-file")).promptVaultExportPath(
              this.app, "Save plasmid FASTA", privacy.label(finalPath),
            );
            if (!path) return;
            await privacy.assertCurrent();
            finalPath = findUnusedVaultPathByExt(this.app, privacy.label(path.split("/").filter(Boolean).join("/")));
            await ensureParentFolder(this.app, finalPath);
            await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [file.path] }, { path: finalPath, content: privacy.text(fasta, ";") });
            let reportPath: string | null = null;
            try {
              reportPath = await createExportContinuityReport({
                app: this.app,
                sourceFile: file,
                plasmid,
                operationName: "export-fasta",
                exportLabel: "FASTA",
                artifactPath: finalPath,
                artifactKind: "fasta",
                outputs: [{ label: "Sequence length", value: plasmid.sequence.length, unit: "bp" }],
              });
            } catch (reportErr) {
              notify.error(`FASTA exported to ${finalPath}, but the Notebook report could not be created`, reportErr);
            }
            notifyExportReport(this.app, finalPath, reportPath, true);
            await logActivity(
              this.app,
              file,
              "export-fasta",
              `${plasmid.name} → ${finalPath}`,
              "user",
              {
                operationId: "export-fasta",
                outputNotePath: reportPath ?? finalPath,
                reportPath: reportPath ?? undefined,
                artifactPaths: [finalPath],
                displayName: `${plasmid.name} FASTA export`,
                resultDetail: `${plasmid.sequence.length.toLocaleString()} bp sequence exported from ${file.path}`,
                resultStatus: "succeeded",
              },
            );
          } catch (err) {
            notify.error("FASTA export", err);
          }
        })();
        return true;
      },
    });

    // ── 7c. Export selection command ──────────────────────────────
    // Export a selected feature in PlasmidView or a selected range in
    // MolecularWorkbenchView as FASTA or GenBank.
    this.addCommand({
      id: "export-selection",
      name: "Export: Selection as FASTA/GenBank…",
      checkCallback: (checking: boolean) => {
        const scoped = getScopedActivePlasmidContext(this.app);
        const scopedWorkbench = scoped?.workbench instanceof MolecularWorkbenchView ? scoped.workbench : null;
        const scopedPlasmidView = scoped?.plasmidView instanceof PlasmidView ? scoped.plasmidView : null;
        const workbenchSelection = resolveActiveWorkbenchSelectionExportContext(this.app);
        const plasmidView = scopedPlasmidView ?? (
          scopedWorkbench || workbenchSelection || scoped?.file !== undefined
            ? null
            : this.app.workspace.getActiveViewOfType(PlasmidView)
        );
        const plasmid = workbenchSelection?.plasmid ?? plasmidView?.getCurrentPlasmid();
        const feature = plasmidView?.getSelectedFeature();
        if (!plasmid?.sequence || (!workbenchSelection && !feature)) return false;
        if (checking) return true;
        const selection = workbenchSelection?.selection ?? { absStart: feature!.start, absEnd: feature!.end };
        if (!Number.isFinite(selection.absStart) || !Number.isFinite(selection.absEnd)) {
          notify.warn("Export selection needs a feature with finite start and end coordinates.");
          return false;
        }
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/export-selection-modal"),
            "Export Selection",
          );
          if (!mod) return;
          new mod.ExportSelectionModal({
            app: this.app,
            plasmid,
            selection,
            sourcePath: workbenchSelection?.sourcePath ?? plasmidView?.getCurrentFilePath() ?? undefined,
          }).open();
        })();
        return true;
      },
    });

    // ── 8. Simulate digest command ───────────────────────────────────────
    this.addCommand({
      id: "simulate-digest",
      name: "Digest: Restriction digest…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) {
          const openSource = this.getOpenMarkdownSource(file);
          if (openSource == null) return true;
          try {
            extractPlasmidBlockBody(openSource);
            return true;
          } catch {
            return false;
          }
        }
        void this.openDigestModalForFile(file);
        return true;
      },
    });

    // ── 8b. Auto-annotate command ─────────────────────────────────────────
    this.addCommand({
      id: "auto-annotate",
      name: "Sequence: Auto-annotate…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          if (!parsed.plasmid.sequence) {
            notify.sequenceRequired("Auto-annotate");
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/auto-annotate-modal"),
            "Auto-Annotate",
          );
          if (!mod) return;
          new mod.AutoAnnotateModal({ app: this.app, file, plasmid: parsed.plasmid }).open();
        })();
        return true;
      },
    });

    // ── 8c. Feature library command ──────────────────────────────────────
    this.addCommand({
      id: "open-feature-library",
      name: "Library: Custom annotations",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/feature-library-modal"), "Feature library");
        if (!m) return;
        const livePlugin = (this.app as any)?.plugins?.plugins?.molbio ?? this;
        new m.FeatureLibraryModal(this.app, livePlugin).open();
      },
    });

    // ── 9. Design primers command ────────────────────────────────────────
    this.addCommand({
      id: "design-primers",
      name: "Cloning: Design primers…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        const selectionContext = resolveActiveWorkbenchSelectionContext(this.app);
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          // Open the modal even when no sequence is present so its recovery
          // state can add bases to this note (or explicitly import a separate
          // plasmid) and then return the user to Primer Design.
          const mod = await this.lazyOpen(
            import("./src/view/primer-design-modal"),
            "Primer Design",
          );
          if (!mod) return;
          new mod.PrimerDesignModal({
            app: this.app,
            plasmid: parsed.plasmid,
            file,
            selection: selectionContext?.filePath === file.path ? selectionContext : undefined,
          }).open();
        })();
        return true;
      },
    });

    // ── 9b. CRISPR guide and PAM/PFS finder ───────────────────────────────
    this.addCommand({
      id: "find-crispr-guides",
      name: "Analyze: Find CRISPR guides…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        // A selected feature or range is where the scan starts.
        const selection = resolveActiveWorkbenchSelectionContext(this.app);
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          if (!parsed.plasmid.sequence) {
            notify.sequenceRequired("CRISPR guide finding");
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/crispr-guide-modal"),
            "CRISPR Guide",
          );
          if (!mod) return;
          const target = selection?.feature
            ? { featureName: selection.feature.name }
            : selection && selection.range.kind !== "cursor"
              ? { start: selection.range.startBp, end: selection.range.endBp }
              : undefined;
          new mod.CrisprGuideModal({
            app: this.app,
            plasmid: parsed.plasmid,
            file,
            ...(target ? { target } : {}),
          }).open();
        })();
        return true;
      },
    });

    // ── 10. Create cloning strategy canvas ───────────────────
    // Retired from the palette: "Cloning: Strategy canvas from plasmid"
    // replaces the legacy canvas form. The id stays for user hotkeys and for
    // the Visualize hub's Specialized gallery card.
    this.addCommand({
      id: "create-cloning-canvas",
      name: "Cloning: Canvas form (legacy)",
      checkCallback: hiddenFromPalette(() => {
        void (async () => {
          const mod = await this.lazyOpen(
            import("./src/view/cloning-canvas-modal"),
            "Cloning Canvas",
          );
          if (!mod) return;
          new mod.CloningCanvasModal(this.app).open();
        })();
      }, () => this.settings.showAdvancedCommands),
    });

    // ── 10.b. Emit strategy canvas ────────────────────────
    // Two-step flow: pick a plasmid → fill in the cloning plan → emit a
    // JSON Canvas (.canvas) representing backbone + insert + primers →
    // digest/PCR → assembly → QC + final plasmid. Dispatches to the
    // `canvas_strategy_emit` operation so the engine stays a single
    // source of truth shared with HTTP and MCP callers.
    this.addCommand({
      id: "emit-strategy-canvas",
      name: "Cloning: Strategy canvas from plasmid",
      // lazy load Strategy Canvas modal
      // (1,195-line module + 580-line preview).
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/strategy-canvas-modal"),
          "Strategy Canvas",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openStrategyCanvasFlow(this.app);
        });
      },
    });

    // ── 11.5. Cloning scheme graph (interactive architecture diagram) ────
    // Companion view to Strategy Canvas. Same engine input,
    // but rendered as an interactive in-modal graph in the architecture-
    // diagram style: columns by workflow stage, bezier edges with
    // numbered yellow circle markers, active spine highlighted, click
    // nodes for a detail panel. Lazy-loaded.
    this.addCommand({
      id: "show-cloning-graph",
      name: "Visualize: Cloning graph",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/cloning-graph-modal"),
          "Cloning Graph",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openCloningGraphModal(this.app, { source: "palette" });
        });
      },
    });

    // ── 12. Align two plasmid sequences ───────────────────────
    this.addCommand({
      id: "align-sequences",
      name: "Analyze: Pairwise alignment…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const m = await this.lazyOpen(import("./src/view/alignment-modal"), "Pairwise alignment");
        if (!m) return;
        withActivePlasmidScope(this.app, scope, () => {
          new m.AlignmentModal({ app: this.app, alignmentClient: this.alignmentClient }).open();
        });
      },
    });

    // ── 11. Export map as PNG ───────────────────────────────────────────────
    this.addCommand({
      id: "export-map-png",
      name: "Export: Plasmid as PNG",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        const linear = resolveActiveWorkbenchLinearMapExport(this.app, file);
        const primers = resolveActiveWorkbenchMapPrimerExport(this.app, file);
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/export-map-modal"),
            "Export Map",
          );
          if (!mod) return;
          // Export what is visible: a Workbench showing the linear map of
          // this note exports the linear map with its enzymes.
          new mod.ExportMapModal({
            app: this.app,
            file,
            plasmid: parsed.plasmid,
            ...primers,
            ...(linear ? { linear } : {}),
          }).open();
        })();
        return true;
      },
    });

    // ── Export map as SVG vector ─────────────────────────────────────────
    this.addCommand({
      id: "export-map-svg",
      name: "Export: Plasmid as SVG",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        const linear = resolveActiveWorkbenchLinearMapExport(this.app, file);
        const primers = resolveActiveWorkbenchMapPrimerExport(this.app, file);
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          try {
            const { collectExportWarnings, defaultMapExportOptions, resolveVaultRelativeExportPath } = await import("./src/view/export-options");
            const { exportMapAsSvg } = await import("./src/view/export-map");
            const { createExportContinuityReport, notifyExportReport } = await import("./src/view/export-continuity");
            // Export what is visible: a Workbench showing this note's linear
            // map saves the linear map with its enzymes.
            const stem = linear ? `${parsed.plasmid.name}-linear-map` : `${parsed.plasmid.name}-map`;
            const options = defaultMapExportOptions(linear ? `${parsed.plasmid.name}-linear` : parsed.plasmid.name, "svg", {
              folder: file.parent?.path ?? "",
            });
            const resolvePath = (fileName = options.fileName, folder = options.folder) => resolveVaultRelativeExportPath({
              fileName,
              folder,
              fallbackStem: stem,
              extension: "svg",
              existingPaths: this.app.vault.getFiles().map((vaultFile) => vaultFile.path),
              caseSensitive: false,
            });
            let resolvedPath = resolvePath();
            const warningInput = {
              kind: "map-svg" as const,
              plasmid: parsed.plasmid,
              map: options,
            };
            const blocking = collectExportWarnings(warningInput).find((warning) => warning.severity === "error");
            if (blocking) {
              notify.warn(`Fix export issue before saving: ${blocking.message}`);
              return;
            }
            const chosenPath = await (await import("./src/view/msa-export-file")).promptVaultExportPath(
              this.app, "Save map SVG", resolvedPath.path,
            );
            if (!chosenPath) return;
            // The note may have changed, or become public, while the dialog was open.
            if (source !== await this.app.vault.cachedRead(file)) {
              notify.warn("Source changed; reopen the export to review it again.");
              return;
            }
            resolvedPath = resolvePath(chosenPath, "");
            const warnings = collectExportWarnings({ ...warningInput, path: resolvedPath });
            const path = await exportMapAsSvg(this.app, file, parsed.plasmid, {
              ...options,
              ...primers,
              destinationPath: resolvedPath.path,
              ...(linear ? { linear } : {}),
            });
            let reportPath: string | null = null;
            try {
              reportPath = await createExportContinuityReport({
                app: this.app,
                sourceFile: file,
                plasmid: parsed.plasmid,
                operationName: "export-map-svg",
                exportLabel: "SVG map",
                artifactPath: path,
                artifactKind: "svg",
                warnings: warnings.map((warning) => warning.message),
              });
            } catch (reportErr) {
              notify.warn(
                `SVG exported to ${path}, but the Notebook report could not be created: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
              );
            }
            if (reportPath) notifyExportReport(this.app, path, reportPath);
            await logActivity(
              this.app,
              file,
              "export-map-svg",
              `${parsed.plasmid.name} → ${path}`,
              "user",
              reportPath
                ? {
                    operationId: "export-map-svg",
                    outputNotePath: reportPath,
                    resultStatus: "succeeded",
                  }
                : {
                    operationId: "export-map-svg",
                    resultStatus: "succeeded",
                  },
            );
          } catch (err) {
            notify.error("SVG export", err);
          }
        })();
        return true;
      },
    });

    // ── Export feature table as CSV ──────────────────────────────────────
    this.addCommand({
      id: "export-feature-table-csv",
      name: "Export: Feature table as CSV",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          try {
            const { collectExportWarnings, defaultFeatureTableExportOptions, resolveVaultRelativeExportPath } = await import("./src/view/export-options");
            const { exportFeatureTableAsCsv } = await import("./src/view/export-map");
            const { createExportContinuityReport } = await import("./src/view/export-continuity");
            const options = defaultFeatureTableExportOptions("molbio", {
              folder: file.parent?.path ?? "",
            });
            const extension = options.delimiter === "\t" ? "tsv" : "csv";
            const resolvePath = (fileName = options.fileName, folder = options.folder) => resolveVaultRelativeExportPath({
              fileName,
              folder,
              fallbackStem: `${parsed.plasmid.name}-features`,
              extension,
              existingPaths: this.app.vault.getFiles().map((vaultFile) => vaultFile.path),
              caseSensitive: false,
            });
            let resolvedPath = resolvePath();
            const warningInput = {
              kind: "feature-table" as const,
              plasmid: parsed.plasmid,
              featureTable: options,
            };
            const blocking = collectExportWarnings(warningInput).find((warning) => warning.severity === "error");
            if (blocking) {
              notify.warn(`Fix export issue before saving: ${blocking.message}`);
              return;
            }
            const chosenPath = await (await import("./src/view/msa-export-file")).promptVaultExportPath(
              this.app, "Save feature table CSV", resolvedPath.path,
            );
            if (!chosenPath) return;
            if (source !== await this.app.vault.cachedRead(file)) {
              notify.warn("Source changed; reopen the export to review it again.");
              return;
            }
            resolvedPath = resolvePath(chosenPath, "");
            const warnings = collectExportWarnings({ ...warningInput, path: resolvedPath });
            const path = await exportFeatureTableAsCsv(this.app, file, parsed.plasmid, {
              ...options,
              destinationPath: resolvedPath.path,
            });
            let reportPath: string | null = null;
            try {
              reportPath = await createExportContinuityReport({
                app: this.app,
                sourceFile: file,
                plasmid: parsed.plasmid,
                operationName: "export-feature-table-csv",
                exportLabel: "Feature table CSV",
                artifactPath: path,
                artifactKind: "csv",
                warnings: warnings.map((warning) => warning.message),
                outputs: [
                  { label: "Feature count", value: parsed.plasmid.features.length },
                ],
              });
            } catch (reportErr) {
              notify.warn(
                `Feature table exported to ${path}, but the Notebook report could not be created: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
              );
            }
            await logActivity(
              this.app,
              file,
              "export-feature-table-csv",
              `${parsed.plasmid.name} → ${path}`,
              "user",
              reportPath
                ? {
                    operationId: "export-feature-table-csv",
                    outputNotePath: reportPath,
                    resultStatus: "succeeded",
                  }
                : {
                    operationId: "export-feature-table-csv",
                    resultStatus: "succeeded",
                  },
            );
          } catch (err) {
            notify.error("CSV export", err);
          }
        })();
        return true;
      },
    });

    // ── 12. Batch plasmid operations ─────────────────────────
    this.addCommand({
      id: "batch-operations",
      name: "Cloning: Batch plasmid operations…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const m = await this.lazyOpen(import("./src/view/batch-ops-modal"), "Batch operations");
        if (!m) return;
        withActivePlasmidScope(this.app, scope, () => {
          new m.BatchOpsModal(this.app).open();
        });
      },
    });

    // ── 14. Ligate digest fragments (in-silico cloning) ─────────────────────
    this.addCommand({
      id: "ligate-fragments",
      name: "Cloning: Ligate digest fragments…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/ligation-modal"),
          "Ligation",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          new mod.LigationModal(this.app).open();
        });
      },
    });

    // ── 15. Gibson assembly (legacy form with GG toggle) ────────────────────
    //
    // The modal carries an internal Golden Gate mode toggle for backwards
    // compatibility. The dedicated Golden Gate modal (see 15b below) is the
    // canonical Golden Gate path, so this entry is named for Gibson and the
    // GG toggle is deprioritised in palette search. The toggle remains in the
    // modal itself for users who land on it via saved Cloning Canvas references.
    this.addCommand({
      id: "gibson-assembly",
      name: "Cloning: Gibson assembly…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const m = await this.lazyOpen(import("./src/view/gibson-assembly-modal"), "Gibson assembly");
        if (!m) return;
        withActivePlasmidScope(this.app, scope, () => {
          new m.GibsonAssemblyModal(this.app).open();
        });
      },
    });

    // ── 15b. Dedicated Golden Gate / Golden Braid assembly modal ─
    //
    // The Gibson modal includes a `goldengate` mode toggle (kept for
    // backwards compatibility), but Type IIS one-pot cloning has a
    // fundamentally different mental model from Gibson — enzyme picker,
    // 4-bp sticky overhangs, MoClo/Golden Braid fusion sites — so we
    // ship a separate modal with a UI tuned for that workflow.
    //
    // Lazy-imported so the Golden Gate code only loads
    // when the user actually opens the modal. Saves a few KB of cold
    // startup for users that only do Gibson.
    this.addCommand({
      id: "golden-gate-assembly",
      name: "Cloning: Golden Gate…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/golden-gate-modal"),
          "Golden Gate modal",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          mod.openGoldenGateModal(this.app);
        });
      },
    });

    // ── 16. Simulate PCR ─────────────────────────────────────────────────────
    this.addCommand({
      id: "simulate-pcr",
      name: "Cloning: PCR…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/pcr-modal"),
          "PCR",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          new mod.PcrModal(this.app).open();
        });
      },
    });

    // ── 17. Optimize codons ──────────────────────────────────────────────────
    this.addCommand({
      id: "optimize-codons",
      name: "Analyze: Codon optimization…",
      callback: async () => {
        // The open plasmid and its selected feature are where the dialog starts.
        const file = this.resolveActivePlasmidFile();
        const selection = file ? resolveActiveWorkbenchSelectionContext(this.app) : null;
        const m = await this.lazyOpen(import("./src/view/codon-optimize-modal"), "Codon optimize");
        if (!m) return;
        new m.CodonOptimizeModal(this.app, { file, featureName: selection?.feature?.name ?? null }).open();
      },
    });

    // ── 17b. Codon usage clustering ───────────────────────────────
    this.addCommand({
      id: "open-codon-cluster",
      name: "Analyze: Codon usage clusters",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/codon-cluster-modal"),
          "Codon usage clusters",
        );
        if (!mod) return;
        mod.openCodonClusterModal(this.app, {}, this);
      },
    });

    // ── 18. Multi-sequence alignment (MSA) ───────────────────────────────────
    this.addCommand({
      id: "multi-sequence-alignment",
      name: "MSA: Align sequences…",
      callback: () => void this.openMsaModal(),
    });

    this.addCommand({
      id: "open-vault-alignment",
      name: "Analyze: Open vault alignment…",
      callback: async () => {
        const mod = await this.lazyOpen(import("./src/view/sequence-vault-file-picker"), "Open vault alignment");
        if (!mod) return;
        new mod.VaultSequenceFilePicker(this.app, "alignment", (file) => void this.openMsaModal(undefined, file)).open();
      },
    });

    this.addCommand({
      id: "compare-msa-trees",
      name: "Analyze: Compare MSA trees…",
      callback: async () => {
        const mod = await this.lazyOpen(
          import("./src/view/msa-tree-compare-modal"),
          "MSA Tree Compare",
        );
        if (!mod) return;
        new mod.MsaTreeCompareModal(this.app).open();
      },
    });

    // ── 13. Lookup protein structure ──────────────────────────
    this.addCommand({
      id: "lookup-protein-structure",
      name: "Visualize: Protein structure",
      checkCallback: (checking: boolean) => {
        const panelContext = this.getSelectedPanelProteinContext();
        const file = this.resolveActivePlasmidFile();
        const panelFallbackContext = this.getPanelProteinFallbackContext(file?.path ?? null);
        if (checking) {
          const available = panelContext != null || panelFallbackContext != null || !!(file && file.extension === "md");
          if (available) this.preloadStructureModalModule();
          return available;
        }
        if (panelContext) {
          void this.openStructureModal(panelContext.feature, panelContext.plasmid, panelContext.sourceFile);
          return true;
        }
        if (panelFallbackContext) {
          void this.openStructureModal(panelFallbackContext.feature, panelFallbackContext.plasmid, panelFallbackContext.sourceFile);
          return true;
        }
        if (!file || file.extension !== "md") return false;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          const targetFeature = parsed.plasmid.features.find(
            (f) => f.type === "CDS" || f.type === "gene",
          );
          if (!targetFeature) {
            notify.warn(
              "No CDS or gene features found. Select a CDS feature on the map, or right-click one to look up its structure.",
            );
            return;
          }
          await this.openStructureModal(targetFeature, parsed.plasmid, file);
        })();
        return true;
      },
    });

    // ── 19. Undo / redo feature edits from the panel ─────────────────────
    // These commands only fire when the active leaf owns feature-edit undo
    // state. Keep them unbound by default per Obsidian's plugin guidelines; the
    // focused panel/workbench still handles Cmd/Ctrl+Z.
    this.addCommand({
      id: "undo-feature-edit",
      name: "Sequence: Undo edit",
      checkCallback: (checking: boolean) => {
        const view = this.getActiveFeatureUndoView();
        // Available whenever a sequence view is active, so a bound hotkey answers an empty history.
        if (!view) return false;
        if (checking) return true;
        if (view.canUndo()) {
          void view.handleUndo();
          return true;
        }
        const filePath = view.getCurrentFilePath();
        notify.warn(filePath && linearUndoStack.canUndo(filePath)
          ? "Click inside the sequence block first, then Cmd/Ctrl+Z."
          : "Nothing to undo");
        return true;
      },
    });

    this.addCommand({
      id: "redo-feature-edit",
      name: "Sequence: Redo edit",
      checkCallback: (checking: boolean) => {
        const view = this.getActiveFeatureUndoView();
        if (!view) return false;
        if (checking) return true;
        if (view.canRedo()) void view.handleRedo();
        else notify.warn("Nothing to redo");
        return true;
      },
    });

    this.addCommand({
      id: "reverse-complement-whole",
      name: "Sequence: Reverse-complement whole plasmid",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void this.runReverseComplementWhole(file);
        return true;
      },
    });

    this.addCommand({
      id: "reverse-complement-copy",
      name: "Sequence: Create whole-plasmid reverse-complement note",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void this.createReverseComplementCopy(file);
        return true;
      },
    });

    this.addCommand({
      id: "design-sdm",
      name: "Cloning: Site-directed mutagenesis primers…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        const selectionContext = resolveActiveWorkbenchSelectionExportContext(this.app);
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          if (!parsed.plasmid.sequence) {
            notify.sequenceRequired("SDM");
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/sdm-modal"),
            "SDM",
          );
          if (!mod) return;
          new mod.SdmModal({
            app: this.app, plasmid: parsed.plasmid, file,
            selection: selectionContext?.sourcePath === file.path ? selectionContext.selection : undefined,
          }).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "linear-restriction-map",
      name: "Visualize: Linear restriction map",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          if (!parsed.plasmid.sequence) {
            notify.sequenceRequired("Linear restriction map");
            return;
          }
          const mod = await this.lazyOpen(
            import("./src/view/linear-restriction-map-modal"),
            "Linear Restriction Map",
          );
          if (!mod) return;
          new mod.LinearRestrictionMapModal({ app: this.app, plasmid: parsed.plasmid, sourcePath: file.path }).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "import-accession",
      name: "Import: From NCBI or Addgene…",
      callback: async () => {
        const m = await this.lazyOpen(import("./src/view/import-accession-modal"), "Import from NCBI or Addgene");
        if (!m) return;
        new m.ImportAccessionModal({
          app: this.app,
          onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          parserClient: this.settings.useParserWorker ? this.parserClient : undefined,
        }).open();
      },
    });

    this.addCommand({
      id: "find-replace",
      name: "Sequence: Find and replace (IUPAC)…",
      checkCallback: (checking: boolean) => {
        const file = this.resolveActivePlasmidFile();
        if (!file) return false;
        if (checking) return true;
        void (async () => {
          const source = await this.app.vault.cachedRead(file);
          const match = tryExtractPlasmidBlockBody(source);
          if (!match) {
            notify.noPlasmidBlock();
            return;
          }
          const parsed = parsePlasmidBlock(match);
          if (!parsed.ok) {
            notify.invalidPlasmidBlock(parsed.errors[0]?.message);
            return;
          }
          // Open the modal even when no sequence is present so users see the
          // empty-state "Open plasmid view" / "Import GenBank" CTAs already
          // rendered in find-replace-modal.ts.
          // Form inputs are disabled inside the modal when no sequence.
          const mod = await this.lazyOpen(
            import("./src/view/find-replace-modal"),
            "Find & Replace",
          );
          if (!mod) return;
          const priorRoot = document.querySelector<HTMLElement>(".molbio-seq-root");
          const sequenceScrollTop = priorRoot?.closest<HTMLElement>(".molbio-seq-container")?.scrollTop ?? null;
          new mod.FindReplaceModal({
            app: this.app,
            plasmid: parsed.plasmid,
            file,
            undoStack: this.featureUndoStack,
            onRevealMatch: async (startBp, endBp, avoidRect) => {
              const leaves = this.app.workspace.getLeavesOfType("molbio-molecular-workbench");
              const active = this.app.workspace.getActiveViewOfType(MolecularWorkbenchView);
              let leaf = active?.getState().file === file.path
                ? active.leaf
                : leaves.find((candidate) =>
                  (candidate.view as MolecularWorkbenchView).getState().file === file.path);
              if (!leaf) {
                await this.activateMolecularWorkbenchSequence(file);
                leaf = this.app.workspace.getLeavesOfType("molbio-molecular-workbench")
                  .find((candidate) => (candidate.view as MolecularWorkbenchView).getState().file === file.path);
              }
              if (!leaf) return;
              await this.app.workspace.revealLeaf(leaf);
              (leaf.view as MolecularWorkbenchView).revealSequenceRange(file.path, startBp, endBp, avoidRect);
            },
            onReplaced: async () => {
              const activeView = this.getActiveFeatureUndoView();
              if (
                activeView instanceof MolecularWorkbenchView
                && activeView.getCurrentFilePath() === file.path
              ) {
                await activeView.restoreSequenceEditorFocus({
                  refresh: true,
                  scrollTop: sequenceScrollTop,
                  clearSelection: true,
                });
                return;
              }
              await new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              });
              const root = document.querySelector<HTMLElement>(".molbio-seq-root");
              const owner = root?.closest<HTMLElement>(".molbio-seq-container");
              if (owner && Number.isFinite(sequenceScrollTop)) owner.scrollTop = sequenceScrollTop as number;
              owner?.dispatchEvent(new CustomEvent("molbio-clear-selection"));
              root?.focus({ preventScroll: true });
            },
          }).open();
        })();
        return true;
      },
    });

    this.addCommand({
      id: "gateway",
      name: "Cloning: Gateway BP/LR cloning…",
      callback: async () => {
        const scope = captureActivePlasmidScope(this.app);
        const mod = await this.lazyOpen(
          import("./src/view/gateway-modal"),
          "Gateway",
        );
        if (!mod) return;
        withActivePlasmidScope(this.app, scope, () => {
          new mod.GatewayModal({ app: this.app, plugin: this }).open();
        });
      },
    });

    // One-step BLAST entry from the command palette.
    // The user selects ≥16 nt in any markdown editor and runs this command;
    // the BLAST Results modal opens preloaded with the selection so they
    // don't have to copy/paste into a separate UI. `editorCheckCallback`
    // hides the command from the palette when no qualifying selection is
    // present, keeping the palette short during peripheral edits.
    this.addCommand({
      id: "blast-selection",
      name: "Analyze: BLAST selection (NCBI blastn)",
      editorCheckCallback: (checking, editor, view) => {
        const selection = editor?.getSelection?.();
        if (!selection || selection.length < 16) return false; // need ≥16 nt
        if (checking) return true;
        const fileName = (view as MarkdownView | null)?.file?.basename ?? "selection";
        void this.openBlastSearchModal({
          sequence: selection,
          queryName: `${fileName}_selection`,
        });
        return true;
      },
    });

    // This command also works without an editor selection. Only Paste reads the clipboard.
    this.addCommand({
      id: "blast-paste",
      name: "Analyze: BLAST pasted sequence…",
      callback: () => {
        void this.openBlastSearchModal({
          sequence: "",
          queryName: "pasted sequence",
          seedFromClipboard: true,
        }).catch(() => notify.warn("Could not open BLAST."));
      },
    });

    // Resume a previously-queued BLAST job
    // by RID. When the user cancels out of a long-running BLAST modal (or
    // hits the soft-warn banner's "Cancel and save RID" button), they see
    // their RID in the modal's recovery panel. This palette command lets them
    // come back later (within NCBI's ~24-36h RID lifetime) and resume polling
    // without re-submitting — no new NCBI queue position, no new request body,
    // just `pollBlastStatus(rid)` against the saved id.
    this.addCommand({
      id: "blast-resume-rid",
      name: "Analyze: Resume a BLAST search…",
      callback: () => {
        void import("./src/view/blast-results-modal").then(
          ({ BlastResumeRidPrompt }) => {
            new BlastResumeRidPrompt({
              app: this.app,
              onResume: (rid) => {
                void this.openBlastSearchModal({
                  sequence: "",
                  queryName: `RID ${rid}`,
                  initialRid: rid,
                });
              },
            }).open();
          },
        ).catch(() => notify.warn("Could not open BLAST resume."));
      },
    });

    // Belt-and-suspenders reset path for the BLAST "don't ask
    // again" preference. Users who toggled the checkbox in the BLAST modal
    // can re-enable the NCBI privacy prompt without opening Settings.
    this.addCommand({
      id: "reset-blast-consent",
      name: "Settings: Reset BLAST consent",
      callback: () => {
        const wasSkipping = this.settings.blastSkipPrivacyPrompt === true;
        this.settings.blastSkipPrivacyPrompt = false;
        if (!writeDevicePreference(this.app, "blast-skip-privacy", "0")) {
          this.settings.blastSkipPrivacyPrompt = wasSkipping;
          notify.warn("Could not save the privacy prompt preference on this device.");
          return;
        }
        // Clear any unscoped localStorage preference if present.
        try {
          if (typeof window !== "undefined") {
            window.localStorage?.removeItem("molbio.blast.skipPrivacyPrompt");
          }
        } catch {
          // Unavailable storage leaves the prompt enabled on reload.
        }
        notify.ok(
          wasSkipping
            ? "BLAST consent reset. You'll be asked before the next NCBI search."
            : "BLAST consent is already set to ask each time.",
        );
      },
    });

    // ── 8. First-run welcome ─────────────────────────────────────────────
    // Wait for two consecutive modal-free checks before opening. Obsidian may
    // still be presenting its vault-trust decision while community plugins
    // finish loading; putting an actionable MolBio modal above that host-owned
    // prompt would let users mutate the vault before resolving trust. Wait for
    // the main window to have focus too, so Welcome opens where Home will.
    if (!this.settings.firstRunComplete) {
      this.register(startStartupWelcome({
        main: window,
        active: () => activeWindow,
        done: () => this.settings.firstRunComplete,
        open: (canOpen) => this.openWelcomeModal(() => {
          this.settings.firstRunComplete = true;
          void this.saveSettings().catch((error: unknown) => notify.error("Save welcome preference", error));
        }, canOpen),
      }));
    }
    this.app.workspace.onLayoutReady(() => {
      if (this.inventoryRecoveryCancelled) return;
      void this.recoverIncompleteInventoryOperations().finally(finishInventoryRecovery);
    });
  }

  private registerRibbonActions(): void {
    // ── 3. Ribbon icons ─────────────────────────────────────────────────
    // Ribbon icons sit beside Obsidian's own and other plugins' icons, and
    // Obsidian does not add the plugin name to ribbon tooltips (unlike command
    // names). Each tooltip therefore starts with "MolBio: " so users can tell
    // which icons are ours.
    // MolBio Home is the front door: a persistent dashboard to land
    // on (projects, recent constructs, libraries, inventory, notebook, start).
    // Ungated + first so every user has an obvious place to begin.
    this.addRibbonIcon("house", "MolBio: open Home", () => {
      void this.activateHomeView();
    });
    this.addRibbonIcon("microscope", "MolBio: open workbench", () => {
      void this.activateMolecularWorkbench();
    });
    // First-run gating: "Browse plasmid library" and "Notebook
    // Home" both render empty placeholders for vaults with no plasmid /
    // no notebook entries. Gate behind `showAdvancedRibbonIcons` so the
    // default ribbon ships with Home, Workbench, start, help, MSA, and All actions — a
    // compact beginner surface without empty advanced destinations.
    if (this.settings.showAdvancedRibbonIcons) {
      this.addRibbonIcon("library-big", "MolBio: open plasmid library", () => {
        void this.activatePlasmidLibraryView();
      });
      this.addRibbonIcon("notebook-tabs", "MolBio: open Notebook", () => {
        this.openNotebookHome();
      });
    }
    // The "Customize modules"
    // and "Index health panel" icons are power-user surfaces. Gate them
    // behind the `showAdvancedRibbonIcons` setting so the default ribbon
    // stays uncluttered for new users.
    if (this.settings.showAdvancedRibbonIcons) {
      this.addRibbonIcon("blocks", "MolBio: customize modules", async () => {
        const m = await this.lazyOpen(import("./src/view/module-manager-modal"), "Customize modules");
        if (!m) return;
        new m.ModuleManagerModal(this.app, this).open();
      });
    }
    const startSequence = async (): Promise<void> => {
      const m = await this.lazyOpen(import("./src/view/new-plasmid-modal"), "New plasmid");
      if (!m) return;
      new m.NewPlasmidModal(this.app, (choice) => this.openNewPlasmidChoice(choice)).open();
    };
    this.addRibbonIcon("file-plus", "MolBio: Start with a sequence", startSequence);
    this.register(registerEmptyTabActions(this.app.workspace, {
      openHome: (leaf) => { void openHomeView(this.app.workspace, leaf); },
      startSequence: () => { void startSequence(); },
    }));
    this.addRibbonIcon("circle-help", "MolBio: Help", async () => {
      const m = await this.lazyOpen(import("./src/view/shortcuts-modal"), "Help");
      if (!m) return;
      new m.ShortcutsModal(this.app).open();
    });
    // MSA is a default entry point; the Sanger builder keeps its command.
    this.addRibbonIcon("align-start-horizontal", "MolBio: multiple-sequence alignment (MSA)", () => void this.openMsaModal());
    // Ungated discovery surface: "what can this plugin do?".
    // AllActions is the grid catalog of every MolBio action, designed for
    // first-time users who haven't memorized the command palette yet, so
    // it is NOT behind `showAdvancedRibbonIcons`. Lazy-load to keep the
    // cold-start path light (modal pulls in the action descriptors table).
    this.addRibbonIcon("layout-grid", "MolBio: all actions", () => {
      import("./src/view/all-actions-modal").then(({ openAllActionsModal }) => {
        openAllActionsModal(this.app, this.resolveActivePlasmidFile());
      }).catch(() => {
        notify.warn("All actions modal not available");
      });
    });
    // surface the Index Health Panel from the
    // ribbon. Slow-vault users will look at Settings or the ribbon first,
    // not the command palette. The `activity` lucide glyph telegraphs
    // "live monitoring" which matches the panel's 1Hz-polling contract.
    //
    // lazy-load. The modal pulls in the
    // snapshot helper + three index classes; deferring until the user
    // clicks the ribbon icon keeps cold-start lighter.
    if (this.settings.showAdvancedRibbonIcons) {
      this.addRibbonIcon("activity", "MolBio: open index health panel", async () => {
        const mod = await this.lazyOpen(
          import("./src/view/index-health-modal"),
          "Index Health modal",
        );
        if (!mod) return;
        mod.openIndexHealthModal(this.app, this);
      });
    }
  }

  private registerNotebookEntryActions(): EntryNoteActionsHost {
    const entryActions: EntryNoteActionsHost = {
      newSequence: (entry) => void this.openNewSequenceForEntry(entry),
      newPrimer: (onSaved) => new Promise<void>((dismissed) => {
        void this.lazyOpen(import("./src/view/primer-library-modal"), "Primer library").then((m) => {
          if (!m) {
            dismissed();
            return;
          }
          new m.PrimerLibraryModal(this.app, {
            onAdded: (file, primer) => onSaved({
              kind: "primer", file, name: primer.name, detail: file.path, heading: primerLinkHeading(primer.name),
            }),
            onDismissed: dismissed,
          }).open();
        });
      }),
      newStock: async (onSaved, isCurrent) => {
        const m = await this.lazyOpen(import("./src/view/inventory-modal"), "Inventory");
        if (!m) return;
        const index = await collectInventoryIndexAsync(this.app);
        if (!isCurrent()) return;
        await new Promise<void>((dismissed) => {
          new m.InventoryModal(this.app, index, this, {
            onRegistered: (file, item) => onSaved({ kind: "material", file, name: item.name, detail: file.path }),
            onDismissed: dismissed,
          }).open();
        });
      },
    };
    this.register(registerEntryNoteActions(this.app, entryActions));
    return entryActions;
  }

  /** "Start with a sequence" from Add to entry: the new note and the entry link to each other. */
  private async openNewSequenceForEntry(entry: TFile): Promise<void> {
    const m = await this.lazyOpen(import("./src/view/new-plasmid-modal"), "New plasmid");
    if (!m) return;
    new m.NewPlasmidModal(
      this.app,
      (choice) => this.openNewPlasmidChoice(choice, (file, kind) => linkNewSequenceToEntry(this.app, entry, file, kind)),
      { fromEntry: true },
    ).open();
  }

  /** Route a choice from the NewPlasmidModal hub to the appropriate modal. */
  private openNewPlasmidChoice(choice: string, onCreated?: (file: TFile, kind?: "sequence" | "trace") => Promise<void>): void {
    const importOptions = ({ onImported }: { onImported: (file: TFile) => Promise<void> }) => ({
      app: this.app,
      fromEntry: !!onCreated,
      parserClient: this.settings.useParserWorker ? this.parserClient : undefined,
      onImported: onCreated ? async (file: TFile) => {
        await onCreated(file).catch((error) => notify.error("Link the new sequence", error));
        await onImported(file);
      } : onImported,
    });
    if (choice === "files") {
      const host = this.app.workspace.getMostRecentLeaf()?.view.containerEl ?? document.body;
      pickSequenceFiles(this.app, host, this.settings.useParserWorker ? this.parserClient : undefined);
      return;
    }
    if (choice === "ab1" && onCreated) {
      // From an entry, the imported trace is linked in the entry as Sanger trace evidence.
      void this.lazyOpen(import("./src/view/import-ab1-modal"), "Import Sanger trace").then((m) => {
        if (!m) return;
        new m.ImportAb1Modal({
          app: this.app,
          fromEntry: true,
          onImported: (file) => { void onCreated(file, "trace").catch((error) => notify.error("Link the trace", error)); },
        }).open();
      });
      return;
    }
    void (async () => {
      switch (choice) {
        case "create-circular":
        case "create": {
          const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
          if (!m) return;
          new m.CreatePlasmidModal(this.app, { initialMode: "sequence", initialTopology: "circular", onCreated }).open();
          break;
        }
        case "create-linear": {
          const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
          if (!m) return;
          new m.CreatePlasmidModal(this.app, { initialMode: "sequence", initialTopology: "linear", onCreated }).open();
          break;
        }
        case "length-circular":
        case "length": {
          const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
          if (!m) return;
          new m.CreatePlasmidModal(this.app, { initialMode: "length", initialTopology: "circular", onCreated }).open();
          break;
        }
        case "length-linear": {
          const m = await this.lazyOpen(import("./src/view/create-plasmid-modal"), "Create plasmid");
          if (!m) return;
          new m.CreatePlasmidModal(this.app, { initialMode: "length", initialTopology: "linear", onCreated }).open();
          break;
        }
        case "genbank": {
          const m = await this.lazyOpen(import("./src/view/import-genbank-modal"), "Import GenBank");
          if (!m) return;
          new m.ImportGenBankModal(importOptions({
            onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          })).open();
          break;
        }
        case "fasta": {
          const m = await this.lazyOpen(import("./src/view/import-fasta-modal"), "Import FASTA");
          if (!m) return;
          new m.ImportFastaModal(importOptions({
            onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          })).open();
          break;
        }
        case "ab1": {
          const m = await this.lazyOpen(import("./src/view/import-ab1-modal"), "Import Sanger trace");
          if (!m) return;
          new m.ImportAb1Modal({ app: this.app }).open();
          break;
        }
        case "accession": {
          const m = await this.lazyOpen(import("./src/view/import-accession-modal"), "Import from NCBI or Addgene");
          if (!m) return;
          new m.ImportAccessionModal(importOptions({
            onImported: (file) => this.activateMolecularWorkbenchSequence(file),
          })).open();
          break;
        }
        case "samples": {
          const m = await this.lazyOpen(import("./src/view/sample-plasmid-picker-modal"), "Sample plasmid");
          if (!m) return;
          new m.SamplePlasmidPickerModal(this.app).open();
          break;
        }
        case "library": {
          this.openNotebookHome();
          break;
        }
      }
    })();
  }

  /**
   * Open the table views (the starter Bases) from Home or the Notebook: the
   * Plasmid Library table if it exists, else the first starter Base that does.
   * When none exist it offers to create them. Creating runs "Notebook: Create
   * starter Bases", so which Bases are made, and the prompts that follow, are
   * unchanged. Both routes open the table in a new tab, so Home or the
   * Notebook stays where it is.
   */
  async openTableViews(): Promise<void> {
    // The tables are Bases files; without the core plugin they would open as plain text.
    const internal = (this.app as unknown as { internalPlugins?: { plugins?: Record<string, { enabled?: boolean }> } }).internalPlugins;
    if (internal?.plugins?.bases?.enabled === false) {
      notify.warn("Table views need the Bases core plugin. Turn it on in Settings, then Core plugins.");
      return;
    }
    const { buildStarterBaseFiles } = await import("./src/notebook-bases");
    const bases = buildStarterBaseFiles(undefined, this.settings.notebookTemplatesFolder);
    const existing = bases
      .map((base) => this.app.vault.getAbstractFileByPath(base.path))
      .filter((file): file is TFile => file instanceof TFile);
    const table = existing.find((file) => file.path.endsWith("/Plasmid Library.base")) ?? existing[0];
    if (table) {
      await this.app.workspace.getLeaf("tab").openFile(table);
      return;
    }
    const create = await confirmDialog(this.app, {
      title: "Table views",
      message: "Table views list your plasmids, inventory, reports and review queues as sortable tables. Create the starter set?",
      confirmText: "Create table views",
      cancelText: "Not now",
    });
    if (!create) return;
    // The creator opens its first new Base in the tab asked for here, made only when there is a Base to show.
    this.starterBasesLeaf = () => this.app.workspace.getLeaf("tab");
    if (!executeWorkbenchCommand(this.app, "create-starter-bases", "Could not create the table views.")) {
      this.starterBasesLeaf = null;
    }
  }

  /** Direct install command. Explore samples offers the same installer with a choice of destinations. */
  async installSampleWorkspace(): Promise<void> {
    // Do not migrate or rename existing user folders during sample install.
    // Legacy report cleanup is intentionally left as a manual maintenance task
    // so onboarding can never move unrelated vault content named similarly.
    //
    // Open exactly one view: the Molecular Workbench on pUC19. The install
    // writes files only, so no markdown tab opens for pUC19 and the
    // right-sidebar plasmid panel is not revealed (it would repeat the same
    // map plus an "Open Molecular Workbench" button for the open Workbench).
    // Workbench activation preserves the user's global sidebar layout.
    let sample: TFile | null;
    try {
      sample = await PlasmidView.installSampleFiles(this.app);
    } catch (err) {
      notify.error("Sample install", err);
      return;
    }
    if (sample) {
      await this.activateMolecularWorkbench(sample);
      // The install lands on pUC19, so that is the plasmid the person opened.
      // Home's history only learns of an open while Home is showing, and
      // Obsidian's own recent list holds every file the install created.
      rememberHomeOpen(this, sample.path);
    }
  }

  /**
   * Open the welcome modal with callbacks wired to the real entry points.
   * Reused by first-run trigger and the `Help / Show welcome screen` command.
   * The optional `onComplete` callback runs when the modal closes — used by
   * the first-run trigger to persist `firstRunComplete` only after intentional
   * dismissal or action.
   *
   * Count the scoped vault notes before choosing Welcome's actions.
   */
  /** Open Add sequence for a plasmid note with no bases; `onApplied` runs once they are saved (workflow dialogs reopen themselves on it). */
  openAddSequence(file: TFile, onApplied?: () => void): void {
    void this.openSequenceRecoveryModal({ file, onApplied });
  }

  private async openSequenceRecoveryModal(
    options: Omit<import("./src/view/sequence-recovery-modal").SequenceRecoveryModalOptions, "app">,
  ): Promise<void> {
    const m = await this.lazyOpen(import("./src/view/sequence-recovery-modal"), "Add sequence");
    if (!m) return;
    new m.SequenceRecoveryModal({ app: this.app, ...options }).open();
  }

  /** Open the AB1 import with `file` as the trace's reference (Home and Welcome's Sanger trace). */
  importSangerTrace(file: TFile): void {
    void this.lazyOpen(import("./src/view/import-ab1-modal"), "Import Sanger trace").then((m) => {
      if (!m) return;
      new m.ImportAb1Modal({ app: this.app, sourcePlasmid: file }).open();
    });
  }

  /** Open the Sanger builder for several traces, checked against `file` (Workbench's Align multiple Sanger traces). */
  alignSangerTraces(file: TFile): void {
    void this.launchMsaBuilder({}, file);
  }

  /**
   * Open the Sanger builder. `reference`, a plasmid note, gives it that plasmid's
   * bases as its starting reference; an explicit `anchor` wins over it, and `items`
   * preloads reads. The dialog loads on first use and registers its opener
   * globally; the opener takes the launch options as its fifth argument.
   */
  async launchMsaBuilder(launch: MsaBuilderLaunch, reference?: TFile | null, items: unknown[] = [], anchor?: AnchorConfig, options?: Partial<SangerMSAOptions>): Promise<boolean> {
    this.msaPickerMayHaveLoaded = true;
    if (!await this.lazyOpen(import("./src/view/msa-builder-modal"), "Sanger MSA builder")) return false;
    const open = (globalThis as { __molbioOpenMsaBuilder?: (app: App, items: unknown[], anchor: AnchorConfig | undefined, options: Partial<SangerMSAOptions>, launch: MsaBuilderLaunch) => void }).__molbioOpenMsaBuilder;
    // Loading the dialog replaces the cold-start opener below; finding it still here means the load did not register.
    if (!open || open === this.msaBuilderColdStart) {
      notify.warn("Could not open the Sanger MSA builder.");
      return false;
    }
    if (reference && !anchor) {
      try {
        const index = await import("./src/plasmid/vault-sequence-index");
        const entry = index.parseNoteForSequences(await this.app.vault.cachedRead(reference), reference.path)
          .find((item) => item.source === "plasmid-codeblock" && item.sequence.trim());
        if (entry) {
          anchor = {
            type: "external",
            externalSeq: entry.sequence,
            externalName: entry.name,
            externalNotePath: reference.path,
            templateReference: index.templateReferenceFromIndexedSequence(entry),
          };
        }
      } catch {
        // The builder still opens; its second step can choose a reference.
      }
    }
    open(this.app, items, anchor, options ?? {}, launch);
    return true;
  }

  /** Opens the Sanger builder from a global opener call made before the dialog has ever loaded. */
  private msaBuilderColdStart: ((app: App, items?: unknown[], anchor?: AnchorConfig, options?: Partial<SangerMSAOptions>, launch?: MsaBuilderLaunch) => void) | null = null;

  /**
   * Until the builder loads, `__molbioOpenMsaBuilder` is this opener, so every surface that
   * calls the global (Sanger MSA tab, MSA dialog, Workbench, trace view) starts the builder
   * from a cold session instead of finding nothing. The builder replaces it on load.
   */
  private installMsaBuilderColdStart(): void {
    const registry = globalThis as { __molbioOpenMsaBuilder?: unknown };
    if (typeof registry.__molbioOpenMsaBuilder === "function") return;
    const coldStart = (_app: App, items?: unknown[], anchor?: AnchorConfig, options?: Partial<SangerMSAOptions>, launch?: MsaBuilderLaunch): void => {
      void this.launchMsaBuilder(launch ?? {}, null, items ?? [], anchor, options);
    };
    this.msaBuilderColdStart = coldStart;
    registry.__molbioOpenMsaBuilder = coldStart;
    this.register(() => { if (registry.__molbioOpenMsaBuilder === coldStart) delete registry.__molbioOpenMsaBuilder; });
  }

  /** Open Welcome; false when `canOpen`, asked just before it opens, said no. */
  private async openWelcomeModal(onComplete?: () => void, canOpen?: () => boolean): Promise<boolean> {
    const welcomeMod = await this.lazyOpen(import("./src/view/workspace-welcome"), "Welcome");
    if (!welcomeMod) return true;
    return welcomeMod.openWorkspaceWelcome(this, {
      app: this.app,
      firstRunComplete: this.settings.firstRunComplete,
      onOpenHome: () => { void this.openHomeWithProjects(); },
      onExploreSamples: () => { void this.openSamples(); },
      httpBridgePort: this.settings.httpBridgeEnabled ? this.settings.httpBridgePort : undefined,
      onCreateNew: () => {
        void (async () => {
          const m = await this.lazyOpen(import("./src/view/new-plasmid-modal"), "New plasmid");
          if (!m) return;
          new m.NewPlasmidModal(this.app, (choice) => this.openNewPlasmidChoice(choice)).open();
        })();
      },
      onOpenNotebookHome: () => {
        this.openNotebookHome();
      },
      onOpenLibrary: () => {
        void this.activatePlasmidLibraryView();
      },
      onKeyboardShortcuts: () => {
        void (async () => {
          const m = await this.lazyOpen(import("./src/view/shortcuts-modal"), "Shortcuts");
          if (!m) return;
          new m.ShortcutsModal(this.app).open();
        })();
      },
      onShowAllActions: () => {
        // Lazy dynamic import mirrors the "open-all-actions" palette command
        // so the grid's transitive deps don't bloat the welcome
        // path. Failure surfaces a notify.warn so the chip never silently
        // no-ops if the chunk fails to load.
        import("./src/view/all-actions-modal").then(({ openAllActionsModal }) => {
          openAllActionsModal(this.app);
        }).catch(() => {
          notify.warn("All actions modal not available");
        });
      },
      onAgentIntegration: () => {
        void (async () => {
          const mod = await this.lazyOpen(import("./src/view/operations-list-modal"), "Operations list");
          if (!mod) return;
          mod.openOperationsListModal(this.app, this.operationsListModalHost());
        })();
      },
      onComplete,
      canOpen,
    });
  }

  /**
   * Reverse-complement the whole plasmid block in `file`: flips the sequence,
   * remaps every feature's start/end, flips every feature's strand. Captures
   * an undo snapshot first so the user can Cmd+Z it.
   */
  private async runReverseComplementWhole(file: TFile): Promise<void> {
    try {
      const priorRoot = document.querySelector<HTMLElement>(".molbio-seq-root");
      const sequenceScrollTop = priorRoot?.closest<HTMLElement>(".molbio-seq-container")?.scrollTop ?? null;
      const accepted = await confirmDialog(this.app, {
        title: "Reverse-complement whole plasmid?",
        message: "This changes the sequence and every feature coordinate for the whole plasmid, even when a range is selected.",
        confirmText: "Reverse-complement whole plasmid",
        destructive: true,
      });
      if (!accepted) return;

      const committed = await processNoteTextWithActivity(this.app, file, (source) => {
        const match = tryExtractPlasmidBlockBody(source);
        if (!match) {
          notify.noPlasmidBlock();
          return null;
        }
        const parsed = parsePlasmidBlock(match);
        if (!parsed.ok) {
          notify.invalidPlasmidBlock(parsed.errors[0]?.message);
          return null;
        }
        if (!parsed.plasmid.sequence) {
          notify.sequenceRequired("Reverse-complement");
          return null;
        }
        const beforeBody = extractPlasmidBlockBody(source);
        const hydrated = hydratePlasmidId(
          parsed.plasmid,
          readMolBioFrontmatter(this.app, file).molbioId,
        );
        const rc = reverseComplementPlasmid(hydrated);
        const afterBody = serializePlasmidBody(rc);
        const nextSource = updateOutputLengthLineInSource(
          replacePlasmidBlockBody(source, afterBody),
          rc.length,
        );
        return {
          source: nextSource,
          value: {
            beforeBody,
            afterBody: extractPlasmidBlockBody(nextSource),
            successMessage: `Reverse-complemented ${parsed.plasmid.name} (${formatBp(parsed.plasmid.length)} bp)`,
          },
        };
      }, (value) => ({
        action: "reverse-complement",
        detail: value.successMessage,
        by: "user",
      }));
      if (committed) {
        // Pins sit on the old strand's coordinates, so a whole reverse complement removes them.
        const pinDelta = dropPinsForRewrite(this.app, file.path);
        this.featureUndoStack.push(file.path, {
          description: "Reverse-complement whole plasmid",
          snapshot: committed.value.beforeBody,
          expectedSnapshot: committed.value.afterBody,
          ...(pinDelta ? { pinDelta } : {}),
          timestamp: new Date().toISOString(),
        });
        notify.ok(committed.value.successMessage);
        const view = this.getActiveFeatureUndoView();
        if (view instanceof MolecularWorkbenchView && view.getCurrentFilePath() === file.path) {
          await view.restoreSequenceEditorFocus({
            refresh: true,
            scrollTop: sequenceScrollTop,
            clearSelection: true,
          });
        } else {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const root = document.querySelector<HTMLElement>(".molbio-seq-root");
          const owner = root?.closest<HTMLElement>(".molbio-seq-container");
          if (owner && Number.isFinite(sequenceScrollTop)) owner.scrollTop = sequenceScrollTop as number;
          owner?.dispatchEvent(new CustomEvent("molbio-clear-selection"));
          root?.focus({ preventScroll: true });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notify.error("Reverse-complement", msg);
    }
  }

  private async createReverseComplementCopy(file: TFile): Promise<void> {
    try {
      const source = await this.app.vault.cachedRead(file);
      const match = tryExtractPlasmidBlockBody(source);
      if (!match) {
        notify.noPlasmidBlock();
        return;
      }
      const parsed = parsePlasmidBlock(match);
      if (!parsed.ok) {
        notify.invalidPlasmidBlock(parsed.errors[0]?.message);
        return;
      }
      if (!parsed.plasmid.sequence) {
        notify.sequenceRequired("Reverse-complement copy");
        return;
      }
      const result = buildReverseComplementCopyNote(parsed.plasmid, {
        sourceNoteName: file.basename,
      });
      const path = findUnusedVaultPath(this.app, `${sanitizeVaultName(result.plasmid.name)}.md`);
      const created = await this.app.vault.create(path, result.note);
      notify.ok(`Created ${created.basename}.md`);
      await openCreatedPlasmidNote(this.app, created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notify.error("Reverse-complement copy", msg);
    }
  }

  /**
   * Returns the singleton HttpBridge instance, loading and constructing it on first call.
   * The caller is responsible for calling `.start()` separately — this method
   * does NOT start the bridge.
   */
  async ensureBridge(): Promise<HttpBridge> {
    if (this.httpBridge) return this.httpBridge;
    if (!this.bridgeLoadPromise) {
      this.bridgeLoadPromise = import("./src/http-bridge")
        .then(({ HttpBridge }) => {
          if (!this.httpBridge) {
            // An unload before loadSettings still closes any bridge constructed afterward.
            const s = this.settings ?? cloneDefaultSettings();
            this.httpBridge = new HttpBridge(this.app, this.manifest.version, {
              allowWrites: s.httpBridgeAllowWrites,
              allowLocalModuleRuns: s.httpBridgeAllowLocalModuleRuns,
              allowNetwork: s.httpBridgeAllowNetwork,
              chimeraXPort: s.chimeraXPort,
              externalAlignerEnabled: s.externalAlignerEnabled,
              externalAlignerBinary: s.externalAlignerBinary,
              externalAlignerType: s.externalAlignerType,
              moduleConfigs: s.moduleConfigs,
              onModuleDraftSubmitted: (draftId, label) => this.showModuleDraftReviewNotice(draftId, label),
            });
            if (this.bridgeDisposed) void this.httpBridge.dispose();
          }
          return this.httpBridge;
        })
        .finally(() => {
          this.bridgeLoadPromise = null;
        });
    }
    return this.bridgeLoadPromise;
  }

  async startHttpBridge(): Promise<void> {
    const session = this.bridgeSession;
    const bridge = await this.ensureBridge();
    if (this.bridgeDisposed || !this.settings.httpBridgeEnabled || session !== this.bridgeSession) return;
    await bridge.start(this.settings.httpBridgePort);
    if (session === this.bridgeSession && !this.bridgeDisposed && !bridge.isRunning()) {
      throw new Error(bridge.lastStartError || "Bridge startup failed");
    }
  }

  /** Disabling the listener also forgets all optional grants. A future start
   * from either Settings or the operations list always begins read-only. */
  async disableBridgeAccess(): Promise<void> {
    this.bridgeSession = {};
    Object.assign(this.settings, BRIDGE_OFF);
    this.httpBridge?.setAllowWrites(false);
    this.httpBridge?.setAllowLocalModuleRuns(false);
    this.httpBridge?.setAllowNetwork(false);
    const stopped = this.httpBridge?.stop();
    const cleared = writeBridgeAccess(this.app, BRIDGE_OFF);
    await stopped;
    if (!cleared) throw new Error("Access is off for this session. Could not clear the saved grant. Retry before restarting Obsidian.");
  }

  async setBridgeAccess(key: keyof BridgeAccess, value: boolean): Promise<void> {
    if (key === "httpBridgeEnabled") {
      if (!value) return this.disableBridgeAccess();
      if (this.bridgeDisposed) return;
      if (!this.settings.httpBridgeEnabled) {
        const grant = { ...BRIDGE_OFF, httpBridgeEnabled: true };
        if (!writeBridgeAccess(this.app, grant)) throw new Error("Cannot save device permissions. The bridge remains off this session. Check access before restarting Obsidian.");
        Object.assign(this.settings, grant);
      }
      const session = this.bridgeSession;
      try {
        await this.startHttpBridge();
      } catch (error) {
        if (session === this.bridgeSession) await this.disableBridgeAccess();
        throw error;
      }
      return;
    }
    if (value && (!this.settings.httpBridgeEnabled || this.bridgeDisposed)) {
      throw new Error("Enable the HTTP bridge first.");
    }
    const apply = () => {
      this.settings[key] = value;
      if (key === "httpBridgeAllowWrites") this.httpBridge?.setAllowWrites(value);
      if (key === "httpBridgeAllowLocalModuleRuns") this.httpBridge?.setAllowLocalModuleRuns(value);
      if (key === "httpBridgeAllowNetwork") this.httpBridge?.setAllowNetwork(value);
    };
    if (!value) apply();
    if (!writeBridgeAccess(this.app, { ...this.settings, [key]: value })) {
      if (value) throw new Error("Cannot save device permissions. Access was not granted this session. Check access before restarting Obsidian.");
      await this.disableBridgeAccess();
      throw new Error("Could not save individual permissions. The bridge was turned off.");
    }
    if (value) apply();
  }

  refreshBridgeStatus(): void {
    if (this.bridgeDisposed) return;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_MOLECULAR_WORKBENCH)) {
      if (leaf.view instanceof MolecularWorkbenchView) leaf.view.refreshStatusDetails();
    }
  }

  operationsListModalHost(): import("./src/view/operations-list-modal").OperationsListModalPlugin {
    return createOperationsListModalHost(this);
  }

  private showModuleDraftReviewNotice(draftId: string, label: string): void {
    const noticeContent = document.createDocumentFragment();
    const message = document.createElement("span");
    message.textContent = `Module draft “${label}” is ready for review. `;
    const review = document.createElement("button");
    review.className = "mod-cta";
    review.type = "button";
    review.textContent = "Review";
    noticeContent.append(message, review);
    const notice = notify.actionable(noticeContent, 12_000);
    review.addEventListener("click", () => {
      notice.hide();
      void this.lazyOpen(import("./src/view/module-manager-modal"), "Module manager").then((m) => {
        if (!m) return;
        new m.ModuleManagerModal(this.app, this, { draftId }).open();
      });
    }, { once: true });
  }

  /** Open Share for one note. The command and the file menu both use it. */
  private async openSharePackage(path: string): Promise<void> {
    // Pass the plugin version through so the emitted
    // RO-Crate's `#software-molbio` SoftwareApplication entity has a
    // real version instead of "unknown".
    const mod = await this.lazyOpen(import("./src/view/export-package-modal"), "Export Package");
    if (!mod) return;
    new mod.ExportPackageModal(this.app, this.manifest.version, path).open();
  }

  /**
   * Resolve the plasmid-bearing markdown file the user is currently working
   * with, for commands that operate on "the current plasmid note".
   *
   * Gating these commands on `app.workspace.getActiveFile()` being a `.md`
   * file would silently break inside the Molecular Workbench leaf: the
   * workbench is a fileless `ItemView`, so `getActiveFile()` returns null
   * when it is focused — which is exactly where the workbench's own
   * Cloning / Features surfaces dispatch these commands. The result would be
   * dead cards (e.g. Restriction digest, SDM) that no-op with no notice.
   *
   * This resolver returns the active Workbench file first, then the active
   * markdown file, then a visible Workbench fallback. That ordering avoids
   * Obsidian's stale active-markdown pointer when a fileless Workbench leaf is
   * focused.
   */
  private resolveActivePlasmidFile(): TFile | null {
    // Delegates to the shared resolver (src/view/active-plasmid-file.ts) so the
    // plugin and the Gibson / PCR / Gateway modals share one source of truth.
    return resolveActivePlasmidFile(this.app);
  }

  private async setActiveNotePrivacy(isPrivate: boolean, targetFile?: TFile, expectedPrivate?: boolean, expectedPath?: string): Promise<void> {
    const file = targetFile
      ?? getScopedActivePlasmidFile(this.app)
      ?? this.app.workspace.getActiveFile()
      ?? this.resolveActivePlasmidFile();
    if (!(file instanceof TFile)) {
      notify.warn("Open a note before changing its privacy.");
      return;
    }
    try {
      const result = await setMolBioNotePrivacy(this.app, file, isPrivate, expectedPrivate, expectedPath);
      if (isPrivate) {
        notify.ok(`Marked "${file.basename}" private.`);
      } else if (result.isPrivate) {
        notify.warn(`Set the private flag to public, but another privacy property still keeps "${file.basename}" private.`);
      } else {
        notify.ok(`Marked "${file.basename}" public.`);
      }
    } catch (error) {
      notify.error("Change note privacy", error);
    }
  }

  private getOpenMarkdownSource(file: TFile): string | null {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file?.path === file.path) {
      return activeView.editor?.getValue() ?? null;
    }
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === file.path) {
        return view.editor?.getValue() ?? null;
      }
    }
    return null;
  }

  private async readMarkdownSourceForCommand(file: TFile): Promise<string> {
    const openSource = this.getOpenMarkdownSource(file);
    if (openSource != null) return openSource;
    return this.app.vault.read(file);
  }

  private async openAddFeatureModalForFile(file: TFile): Promise<void> {
    try {
      const selection = resolveActiveWorkbenchSelectionContext(this.app);
      const range = selection?.filePath === file.path ? selection.range : undefined;
      const source = await this.readMarkdownSourceForCommand(file);
      let block: string;
      try {
        block = extractPlasmidBlockBody(source);
      } catch {
        notify.noPlasmidBlock();
        return;
      }
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok) {
        notify.invalidPlasmidBlock(parsed.errors[0]?.message);
        return;
      }
      new FeatureModal({
        app: this.app,
        file,
        plasmidLength: parsed.plasmid.length,
        topology: parsed.plasmid.topology,
        defaultStart: range?.startBp,
        defaultEnd: range?.endBp,
        onSaved: (result) => {
          void this.handleCommandFeatureSaved(file, result);
        },
      }).open();
    } catch (err) {
      notify.errorAction("MolBio: open add feature", err, "Check console for details.");
      console.error("[molbio] open add feature failed:", err);
    }
  }

  private async openDigestModalForFile(file: TFile): Promise<void> {
    try {
      const scope = captureActivePlasmidScope(this.app);
      const source = await this.readMarkdownSourceForCommand(file);
      let block: string;
      try {
        block = extractPlasmidBlockBody(source);
      } catch {
        notify.noPlasmidBlock();
        return;
      }
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok) {
        notify.invalidPlasmidBlock(parsed.errors[0]?.message);
        return;
      }
      // Open the modal even when no sequence is present so users see the
      // sequence-required empty state.
      const mod = await this.lazyOpen(import("./src/view/digest-modal"), "Restriction digest");
      if (!mod) return;
      withActivePlasmidScope(this.app, scope, () => {
        new mod.DigestModal({
          app: this.app,
          plasmid: parsed.plasmid,
          file,
          preselectedEnzymes: resolveActiveWorkbenchDigestPreselectedEnzymes(this.app, file),
          preselectedRestrictId: resolveActiveWorkbenchDigestPreselectedRestrictId(this.app, file),
          preselectedEnzymeSetName: resolveActiveWorkbenchDigestPreselectedEnzymeSetName(this.app, file),
          ...this.digestOverlayCallbacksForFile(file),
        }).open();
      });
    } catch (err) {
      notify.errorAction("MolBio: open restriction digest", err, "Check console for details.");
      console.error("[molbio] open restriction digest failed:", err);
    }
  }

  private getActiveFeatureUndoView(): PlasmidView | MolecularWorkbenchView | null {
    const { workspace } = this.app;
    return workspace.getActiveViewOfType(PlasmidView) ?? workspace.getActiveViewOfType(MolecularWorkbenchView);
  }

  private async handleCommandFeatureSaved(
    file: TFile,
    result: FeatureSaveResult,
  ): Promise<void> {
    if (result.undoSnapshot !== result.undoExpectedSnapshot) {
      this.featureUndoStack.push(file.path, {
        description: commandFeatureUndoDescription(result),
        snapshot: result.undoSnapshot,
        expectedSnapshot: result.undoExpectedSnapshot,
        timestamp: new Date().toISOString(),
      });
    }

    await logActivity(
      this.app,
      file,
      result.mode === "add" ? "add-feature" : "edit-feature",
      commandFeatureActivityDetail(result),
      "user",
    );

    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    mdView?.previewMode?.rerender(true);
    const workbench = this.app.workspace.getActiveViewOfType(MolecularWorkbenchView);
    if (workbench?.getCurrentFilePath() === file.path) {
      await workbench.refreshFromFile(file);
    }
  }

  /** Use the same undo stack and activity details for features added from an alignment. */
  recordMsaFeatureSave(file: TFile, result: FeatureSaveResult): Promise<void> {
    return this.handleCommandFeatureSaved(file, result);
  }

  private digestOverlayCallbacksForFile(file: TFile): Pick<DigestModalOptions, "onSelectedEnzymesChange" | "onSavedEnzymeSetsChange"> {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PLASMID)) {
      const view = leaf.view;
      if (view instanceof PlasmidView && view.getCurrentFilePath() === file.path) {
        return view.digestOverlayCallbacks();
      }
    }
    return {};
  }

  private getSelectedPanelProteinContext(): { feature: Feature; plasmid: Plasmid; sourceFile: TFile | null } | null {
    const panelLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_PLASMID);
    for (const leaf of panelLeaves) {
      const view = leaf.view;
      if (!(view instanceof PlasmidView)) continue;
      const feature = view.getSelectedFeature();
      const plasmid = view.getCurrentPlasmid();
      if (feature && plasmid && (feature.type === "CDS" || feature.type === "gene")) {
        const path = view.getCurrentFilePath();
        const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
        return {
          feature,
          plasmid,
          sourceFile: file instanceof TFile ? file : null,
        };
      }
    }
    return null;
  }

  private getPanelProteinFallbackContext(activePath: string | null): { feature: Feature; plasmid: Plasmid; sourceFile: TFile | null } | null {
    const panelLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_PLASMID);
    const candidates: PlasmidView[] = [];
    for (const leaf of panelLeaves) {
      const view = leaf.view;
      if (!(view instanceof PlasmidView)) continue;
      if (!activePath || view.getCurrentFilePath() === activePath) candidates.unshift(view);
      else candidates.push(view);
    }
    for (const view of candidates) {
      const plasmid = view.getCurrentPlasmid();
      const feature = plasmid?.features.find((f) => f.type === "CDS" || f.type === "gene");
      if (feature && plasmid) {
        const path = view.getCurrentFilePath();
        const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
        return {
          feature,
          plasmid,
          sourceFile: file instanceof TFile ? file : null,
        };
      }
    }
    return null;
  }

  private loadStructureModalModule(): Promise<typeof import("./src/view/structure-modal")> {
    if (!this.structureModalModulePromise) {
      this.structureModalModulePromise = import("./src/view/structure-modal").catch((err) => {
        this.structureModalModulePromise = null;
        throw err;
      });
    }
    return this.structureModalModulePromise;
  }

  private preloadStructureModalModule(): void {
    void this.loadStructureModalModule().catch((err) => {
      console.warn("[molbio] structure modal preload failed:", err);
    });
  }

  private async openStructureModal(feature: Feature, plasmid: Plasmid, sourceFile?: TFile | null): Promise<void> {
    // lazy load Structure modal (3Dmol viewer wrapper).
    const mod = await this.lazyOpen(
      this.loadStructureModalModule(),
      "Structure modal",
    );
    if (!mod) return;
    new mod.StructureModal({
      app: this.app,
      feature,
      plasmid,
      sourceFile: sourceFile ?? this.resolveActivePlasmidFile(),
      chimeraXPort: this.settings.chimeraXPort,
    }).open();
  }

  /** Shared by the advanced command and the notebook sharing surface. */
  private teamInventoryModal: import("./src/view/team-inventory-modal").TeamInventoryModal | null = null;
  /** The runtime this plugin already opened; the palette reads its state from memory, never from disk. */
  private teamInventoryRuntimeRef: import("./src/team-inventory-runtime").TeamInventoryRuntime | null = null;

  /**
   * Team inventory palette commands. Each one is listed only where it applies (`checkCallback` over the access
   * mode and the runtime opened at start), so a vault that never used team inventory lists only "Open".
   * Command IDs remain stable so user-assigned hotkeys continue working.
   */
  private async registerTeamInventoryCommands(): Promise<void> {
    const { teamInventoryCommandApplies } = await import("./src/team-inventory-dashboard");
    const loadRuntime = () => {
      this.teamInventoryRuntimeLoaded = true;
      return import("./src/team-inventory-runtime").then(({ getTeamInventoryRuntime }) => getTeamInventoryRuntime(this.app));
    };
    // Start already opened the runtime of a team vault; keep a reference so the palette never waits on it.
    if (teamInventoryAccessMode(this.app.vault) !== "single") {
      void loadRuntime().then(runtime => { this.teamInventoryRuntimeRef = runtime; }).catch(() => { /* Start already told the user. */ });
    }
    const applies = (id: string): boolean => {
      const mode = teamInventoryAccessMode(this.app.vault);
      const runtime = mode === "single" ? null : this.teamInventoryRuntimeRef;
      if (!runtime && (mode === "authority" || mode === "follower")) {
        // A marker that arrived by sync opened the runtime after start; it is cached, so this reads nothing.
        void loadRuntime().then(opened => { this.teamInventoryRuntimeRef = opened; }).catch(() => {});
      }
      return teamInventoryCommandApplies(id, { mode, status: runtime ? runtime.status() : null });
    };
    const command = (id: string, name: string, run: () => Promise<void> | void) => this.addCommand({
      id,
      name,
      checkCallback: (checking: boolean) => {
        if (!applies(id)) return false;
        if (!checking) void run();
        return true;
      },
    });

    command("team-inventory-dashboard", "Team inventory: Open", () => this.openTeamInventoryModal());
    command("team-inventory-enable-authority", "Team inventory: Set up this computer as the team hub…",
      () => this.openTeamInventoryModal({ focus: "enable-name" }));
    command("team-inventory-resume-setup", "Team inventory: Resume interrupted setup", async () => {
      try {
        await (await loadRuntime()).resumeSetup();
        notify.ok("Team inventory setup finished.");
      } catch (error) {
        notify.error("Team inventory setup", error);
      }
    });
    const credentials = [
      { id: "operator", name: "Team inventory: Copy new operator credential path", role: "operator", host: false },
      { id: "admin", name: "Team inventory: Copy new admin credential path", role: "admin", host: false },
      { id: "notion-host", name: "Team inventory: Copy new trusted Notion host credential path", role: "operator", host: true },
      { id: "follower", name: "Team inventory: Copy new member request credential path", role: "requester", host: false },
      { id: "follower-host", name: "Team inventory: Copy new trusted member host credential path", role: "requester", host: true },
    ] as const;
    for (const credential of credentials) {
      command(`team-inventory-${credential.id}-credential`, credential.name, async () => {
        try {
          const runtime = await loadRuntime();
          const result = credential.role === "requester"
            ? await runtime.createLocalFollowerCredential(credential.host)
            : await runtime.createLocalAgentCredential(credential.role, credential.host);
          await navigator.clipboard.writeText(result.path);
          notify.ok("Private credential path copied. Set MOLBIO_TEAM_TOKEN_FILE to this path in the agent's MCP configuration. The credential stays on this computer.");
        } catch (error) {
          notify.error("Team inventory credential", error);
        }
      });
    }
    command("team-inventory-reconnect", "Team inventory: Reconnect the team hub", async () => {
      try {
        const result = await (await loadRuntime()).reconnectAuthority();
        // "Nothing to recover: this computer is connected." reaches the person as the runtime says it.
        notify.ok(result?.recovered === false && result.message ? result.message : "The team hub is reconnected. Check the Review tab before applying more requests.");
      } catch (error) {
        notify.error("Reconnect the team hub", error);
      }
    });
  }

  private async teamInventorySession() {
    this.teamInventoryRuntimeLoaded = true;
    this.teamInventoryDashboardSessionLoaded = true;
    const [{ getTeamInventoryRuntime }, { getTeamInventoryDashboardSession }] = await Promise.all([
      import("./src/team-inventory-runtime"), import("./src/team-inventory-dashboard-session"),
    ]);
    const runtime = await getTeamInventoryRuntime(this.app);
    this.teamInventoryRuntimeRef = runtime;
    const dashboard = await getTeamInventoryDashboardSession(this.app, runtime,
      error => notify.errorAction("Save team inventory draft", error, "Keep the current request ID and review its outcome before retrying."));
    return { runtime, dashboard };
  }

  /** Keep generated registration identities distinct from durable queued registrations. */
  async teamInventoryRegistrationIds():Promise<string[]> {
    const {runtime,dashboard}=await this.teamInventorySession();
    if(runtime.status().mode!=="authority")throw new Error("Registration IDs are assigned on the team hub.");
    const commands=[...dashboard.snapshot().drafts.map(draft=>draft.command),...(await runtime.list(runtime.localContext())).map(record=>record.request.command)];
    return [...new Set(commands.flatMap(command=>command.kind==="register"?[command.item.id]:[]))];
  }

  /** Existing stock forms stage an immutable private draft; the dashboard reviews its effect. */
  async stageTeamInventoryFormRequest(input: {
    requestId: string;
    command: Extract<import("./src/team-inventory").TeamInventoryCommand, { kind: "register" | "edit" }>;
  }): Promise<{ requestId: string; status: "pending" | "accepted" | "conflict" | "failed" | "declined"; declinedReason?: string }> {
    const { runtime, dashboard } = await this.teamInventorySession();
    if (runtime.status().mode !== "authority") throw new Error("A stock's details change on the team hub. From this computer you can send a use or restock request: open Team inventory, Requests.");
    const requestId = dashboard.createDraft(input.command, input.requestId);
    const record = await dashboard.submitDraft(requestId);
    return { requestId: record.request.requestId, status: record.status, ...(record.declined ? { declinedReason: record.declined.reason } : {}) };
  }

  /**
   * Opens the dashboard. `stock` opens it on that stock with the Use or Restock form showing and the amount
   * focused; `focus` names a control to focus (the palette's setup command focuses the team name).
   */
  async openTeamInventoryModal(target: { stock?: { path: string; kind: "use" | "restock" }; focus?: string } = {}): Promise<void> {
    const open = this.teamInventoryModal;
    // A dialog caught half-closed is still on the page but has stopped redrawing, so a new one opens instead.
    if (open?.modalEl.isConnected && open["showing"]) {
      // openOnStock puts the cursor in the amount; focusing the dialog after it would take the cursor away again.
      if (target.stock) open.openOnStock(target.stock);
      else open.modalEl.focus();
      return;
    }
    try {
      const [{ TeamInventoryModal }, { runtime, dashboard }] = await Promise.all([
        import("./src/view/team-inventory-modal"), this.teamInventorySession(),
      ]);
      const context = runtime.localContext();
      const modal = new TeamInventoryModal(this.app, {
        controller: dashboard,
        initialStock: target.stock,
        initialFocus: target.focus,
        host: {
          notion: (action, input) => runtime.notionAction(context, action, input),
          setNotionQueue: url => runtime.setNotionQueue(context, url),
          issueCredential: async request => {
            const result = runtime.status().mode === "follower"
              ? await runtime.createLocalFollowerCredential(request.notionHost)
              : await runtime.managePrincipal(context, "issue", request);
            if (!("path" in result)) throw new Error("Credential issuance did not return a private file path.");
            return result;
          },
          revokeCredential: id => runtime.status().mode === "follower" ? runtime.revokeLocalFollowerCredential(id) : runtime.managePrincipal(context, "revoke", { id }),
          memory: (action, input) => runtime.memoryAction(context, action, input),
          openTeamMemory: () => { void this.openTeamMemoryModal(); },
          memoryOutputFolder: () => this.settings.gbrainOutputFolder ?? "",
          copyText: text => navigator.clipboard.writeText(text),
          closeTeam: async name => {
            const result = await runtime.closeTeam(name);
            await this.afterTeamInventoryEnded(`Team inventory is off for ${name}. Stock notes on this computer change directly again.`);
            return result;
          },
          leaveTeam: async name => {
            const result = await runtime.leaveTeam(name);
            await this.afterTeamInventoryEnded("This computer left team inventory. Stock notes on this computer change directly again.");
            return result;
          },
          joinReplacedTeam: async name => {
            const result = await runtime.joinReplacedTeam(name);
            await this.afterTeamInventoryEnded(`This computer joined ${result.team}. Your stock notes are unchanged.`);
            return result;
          },
          endLostTeam: async name => {
            const result = await runtime.endLostTeam(name);
            await this.afterTeamInventoryEnded(`This computer ended ${name} and left team inventory. Stock notes on this computer change directly again.`);
            return result;
          },
          vault: (action, input = {}) => {
            const device = { deviceId: String(input.deviceId ?? "") }, fingerprint = String(input.fingerprint ?? "");
            // One branch per action; an action this host does not know is refused, never treated as remove.
            switch (action) {
              case "join": return runtime.requestToJoin(String(input.name ?? ""));
              case "again": return runtime.askToJoinAgain(String(input.name ?? ""));
              case "cancel": return runtime.cancelJoinRequest();
              case "send": return runtime.submitVaultRequest(input as unknown as Parameters<typeof runtime.submitVaultRequest>[0]);
              case "mine": return runtime.myVaultRequests(true);
              case "waiting": return runtime.listJoinRequests(context);
              case "approved": return runtime.listApprovedDevices(context);
              case "approve": return runtime.approveDevice(context, { ...device, fingerprint });
              case "refuse": return runtime.refuseDevice(context, { ...device, fingerprint });
              case "remove": return runtime.removeDevice(context, device);
              default: throw new Error("Unknown shared-folder action.");
            }
          },
        },
        onDispose: () => { if (this.teamInventoryModal === modal) this.teamInventoryModal = null; },
      });
      this.teamInventoryModal = modal;
      modal.open();
    } catch (error) {
      notify.error("Open team inventory", error);
    }
  }

  /**
   * After the team hub turned team inventory off, or this computer left: the runtime is stopped and gone, so drop
   * it and its dashboard session, reopen the dashboard on its first-time screen, and redraw open Inventory windows.
   */
  private async afterTeamInventoryEnded(message: string): Promise<void> {
    this.teamInventoryRuntimeRef = null;
    this.teamInventoryModal?.close();
    this.teamInventoryModal = null;
    try {
      const { closeTeamInventoryDashboardSession } = await import("./src/team-inventory-dashboard-session");
      await closeTeamInventoryDashboardSession(this.app);
    } catch (error) {
      console.error("[molbio] Team inventory draft storage needs review", error);
    }
    notify.ok(message);
    this.app.workspace.trigger("molbio:team-inventory-changed");
    await this.openTeamInventoryModal();
  }

  async openTeamMemoryModal(shareScope?: import("./src/team-memory-projection").TeamMemoryShareScope): Promise<void> {
    const mod = await this.lazyOpen(import("./src/view/team-memory-modal"), "Team memory");
    if (!mod) return;
    const modal = new mod.TeamMemoryModal(this.app, this, () => this.teamMemoryModals.delete(modal), shareScope);
    this.teamMemoryModals.add(modal);
    modal.open();
  }

  onunload(): void {
    // Pin changes still waiting on the debounce belong in the final write queue.
    void this.flushPins();
    this.settingsClosed = true;
    this.featureLibraryListeners.clear();
    this.bridgeDisposed = true;
    this.inventoryRecoveryCancelled = true;
    this.cancelDeferredInventoryOwnershipScan?.();
    this.cancelDeferredInventoryOwnershipScan = undefined;
    const teamInventoryClosed = markTeamInventoryClosing(this.app.vault);
    let draining: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
    // A disposal that throws must not strand the team lease: the next load waits for
    // its release, and only the tail closes the runtime that holds it.
    try {
      // Obsidian can reload the plugin as soon as this method returns. Start
      // cancellation now and keep the team lease until accepted work drains.
      draining = Promise.allSettled([
        cancelAllLocalModuleRuns(),
        this.httpBridge?.dispose(),
        this.bridgeLoadPromise?.then(bridge => bridge.dispose(), () => undefined),
      ]);
      this.teamInventoryModal?.close();this.teamInventoryModal=null;
      for (const modal of this.teamMemoryModals) modal.close();
      this.teamMemoryModals.clear();
      // Unbind selection mode controller (clears cart overlay, body class).
      msaSelectionMode.unbind();
      // Only import and tear down the lazy MSA sequence index if an MSA flow could have loaded it.
      const shouldTearDownMsaPicker = this.msaPickerMayHaveLoaded
        || Boolean((globalThis as Record<string, unknown>).__molbioOpenMsaBuilder)
        || this.app.workspace.getLeavesOfType("molbio-msa-alignment-view").length > 0;
      if (shouldTearDownMsaPicker) {
        void import("./src/view/msa-vault-picker-modal")
          .then(picker => picker.destroyMsaVaultSequenceIndex(this.app))
          .catch(error => console.error("[molbio] Could not close the sequence index", error));
      }
      // Remove the public API surface so a plugin reload doesn't leave a
      // stale `window['molbio.api.v0']` reference pointing at a torn-down App.
      uninstallPublicApi();
      // Drop index listeners so a plugin reload doesn't leave a previous instance active.
      graphIndex.unload();
      conflictsIndex.unload();
      similarityIndex.unload();
      // Terminate the layout worker if it was started.
      this.layoutClient?.terminate();
      // Terminate the auto-annotate worker if it was started.
      this.autoAnnotateClient?.terminate();
      // Terminate the parser worker if it was started.
      this.parserClient?.terminate();
      // Terminate the alignment/MSA worker if it was started.
      this.alignmentClient?.terminate();
      setSimilarityGraphWorkerSourceLoader(null);
      disposeBioComputeWorkerClient();
      setBioComputeWorkerSourceLoader(null);
      // Free cached wasm-bindgen handles and clear lazy runtime state so plugin
      // reloads do not retain compiled indexes or poisoned init promises.
      disposeRestrictionWasm();
      disposeOrfWasm();
      disposeOffTargetWasm();
      this.vaultNoteIndex?.dispose();
      disposeInventoryStockIndex(this.app.vault);
      clearPlasmidCache(this.app);
      applyMolbioTheme("default");
      applyMolbioHighContrast(false);
      void flushPendingHomeRecentPaths(this).catch(error => console.error("[molbio] Could not save Home history", error));
    } finally {
      void this.finishUnload(draining, teamInventoryClosed).catch(error => console.error("[molbio] Could not finish unloading", error));
    }
  }

  private async finishUnload(draining: Promise<PromiseSettledResult<unknown>[]>, teamInventoryClosed: () => void): Promise<void> {
    const feedHook = getOperationSuccessHook();
    try {
      for (const result of await draining) {
        if (result.status === "rejected") console.error("[molbio] Could not stop module runs or bridge", result.reason);
      }
      if (this.teamInventoryDashboardSessionLoaded) {
        try {const {closeTeamInventoryDashboardSession}=await import("./src/team-inventory-dashboard-session");await closeTeamInventoryDashboardSession(this.app);}catch(error){console.error("[molbio] Team inventory draft storage needs review",error);}
      }
      if (this.teamInventoryRuntimeLoaded || this.teamInventoryRuntimeRef !== null || this.httpBridge !== undefined || teamInventoryAccessMode(this.app.vault) !== "single") {
        try {const {closeTeamInventoryRuntime}=await import("./src/team-inventory-runtime");await closeTeamInventoryRuntime(this.app);}catch(error){console.error("[molbio] Team authority close needs review",error);}
      }
    } finally { teamInventoryClosed(); }
    try {
      // A reload may have registered its own feed while the old bridge drained.
      if (getOperationSuccessHook() === feedHook) setOperationSuccessHook(null);
      await this.operationFeedWriteChain;
    } finally {
      // An accepted request or the team close can rebuild these while it drains,
      // with vault listeners and timers that nothing else removes.
      this.vaultNoteIndex?.dispose();
      disposeInventoryStockIndex(this.app.vault);
      clearPlasmidCache(this.app);
    }
  }

  private hasStartupInventoryOwnershipEvidence(): boolean {
    if (this.app.vault.getAbstractFileByPath("_molbio/inventory-ownership.json")) return true;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (file.path === "Inventory" || file.path.startsWith("Inventory/")) return true;
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (frontmatter?.["molbio-kind"] === "inventory") return true;
    }
    return false;
  }

  private hasPendingBoxMoveJournals(): boolean {
    const folder = this.app.vault.getAbstractFileByPath("_molbio/inventory-operations");
    if (!folder) return false;
    const visit = (entry: TAbstractFile): boolean => {
      if (entry instanceof TFile) return entry.path.endsWith(".box-move");
      if (entry instanceof TFolder) return entry.children.some(visit);
      return false;
    };
    if (folder instanceof TFolder || folder instanceof TFile) return visit(folder);
    return this.app.vault.getFiles().some((file) =>
      file.path.startsWith("_molbio/inventory-operations/") && file.path.endsWith(".box-move"));
  }

  private async recoverIncompleteInventoryOperations(): Promise<void> {
    if (teamInventoryAccessMode(this.app.vault) !== "single") {
      // Team recovery needs the private coordinator's complete evidence check;
      // legacy startup replay must never write independently on a follower.
      return;
    }
    if (this.hasStartupInventoryOwnershipEvidence()) {
      try {
        await refreshInventoryStockIndex(this.app.vault, undefined, undefined, true, true);
      } catch (error) {
        notify.error("Inventory ownership recovery", error);
      }
    } else {
      markInventoryOwnershipDeferred(this.app.vault);
      this.scheduleDeferredInventoryOwnershipVerification();
    }
    try {
      const report = await recoverInventoryOperations({
        vault: {
          supportsFolderListings: true,
          getMarkdownFiles: () => this.app.vault.getMarkdownFiles(),
          getFiles: () => this.app.vault.getFiles(),
          getAbstractFileByPath: (path) => this.app.vault.getAbstractFileByPath(path),
          cachedRead: async (file) => {
            if (!(file instanceof TFile)) throw new Error("Inventory recovery target is not a file.");
            return this.app.vault.cachedRead(file);
          },
          modify: async (file, content) => {
            if (!(file instanceof TFile)) throw new Error("Inventory recovery journal is not a file.");
            return this.app.vault.modify(file, content);
          },
          createFolder: (path) => this.app.vault.createFolder(path),
          rename: (file, newPath) => {
            if (!(file instanceof TFile)) throw new Error("Inventory recovery rename target is not a file.");
            return this.app.vault.rename(file, newPath);
          },
          process: async (file, processor) => {
            if (!(file instanceof TFile)) throw new Error("Inventory recovery target is not a file.");
            return this.app.vault.process(file, (source) => {
              const output = processor(source);
              if (typeof output !== "string") throw new Error("Inventory recovery processor must be synchronous.");
              return output;
            });
          },
        },
      });
      if (report.needsReview > 0 || report.errors.length > 0) {
        const count = report.needsReview + report.errors.length;
        notify.warn(
          `${count} incomplete inventory operation${count === 1 ? " needs" : "s need"} review. Open Inventory → Health for details.`,
        );
      }
    } catch (error) {
      console.warn("[molbio] inventory operation recovery failed:", error);
      notify.errorAction("Inventory recovery", error, "Open Inventory → Health for details.");
    }
    if (this.hasPendingBoxMoveJournals()) {
      try {
        const { reportPendingBoxMoves } = await import("./src/view/freezer-box-recovery-modal");
        await reportPendingBoxMoves(this.app);
      } catch (error) {
        notify.errorAction("Box move recovery", error, "Open Freezer map → Move recovery.");
      }
    }
  }

  private scheduleDeferredInventoryOwnershipVerification(): void {
    this.cancelDeferredInventoryOwnershipScan?.();
    const run = (): void => {
      this.cancelDeferredInventoryOwnershipScan = undefined;
      if (this.inventoryRecoveryCancelled) return;
      void ensureDeferredInventoryOwnershipVerified(this.app.vault).catch((error) => {
        notify.error("Inventory ownership recovery", error);
      });
    };
    const idleScope = globalThis as typeof globalThis & {
      requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof idleScope.requestIdleCallback === "function") {
      const id = idleScope.requestIdleCallback(run, { timeout: 2500 });
      this.cancelDeferredInventoryOwnershipScan = () => idleScope.cancelIdleCallback?.(id);
    } else {
      const id = window.setTimeout(run, 1500);
      this.cancelDeferredInventoryOwnershipScan = () => window.clearTimeout(id);
    }
  }

  /**
   * Append a single OperationSuccessEvent to the vault-local NDJSON feed
   * file at `MolBio/Provenance/operation-feed.ndjson`. The feed is a plain
   * append-only log — users can delete or back it up freely. Errors are
   * swallowed so a misconfigured vault never breaks an operation.
   */
  private async appendOperationFeedEntry(event: OperationSuccessEvent): Promise<void> {
    const next = this.operationFeedWriteChain.then(async () => {
      const folder = "MolBio/Provenance";
      const path = `${folder}/operation-feed.ndjson`;
      const adapter = this.app.vault.adapter;
      // Ensure the parent folder exists. createFolder rejects when present;
      // exists() check keeps the call site quiet on hot reload.
      const folderExists = await adapter.exists(folder).catch(() => false);
      if (!folderExists) {
        try {
          await this.app.vault.createFolder(folder);
        } catch {
          // Folder may have been created concurrently; ignore.
        }
      }
      const line = JSON.stringify(event) + "\n";
      // An unreadable file is not evidence that it is safe to create a new log.
      const fileExists = await adapter.exists(path);
      if (fileExists && typeof adapter.append === "function") {
        await adapter.append(path, line);
      } else if (fileExists) {
        const prior = await adapter.read(path);
        await adapter.write(path, prior + line);
      } else {
        await adapter.write(path, line);
      }
    }).catch((err) => {
      console.warn("[molbio] Failed to append operation feed entry:", err);
    });
    this.operationFeedWriteChain = next.catch(() => undefined);
    return next;
  }

  private async loadLegacyPluginData(): Promise<Record<string, unknown> | null> {
    const runtimePluginId = this.manifest.id || MOLBIO_PLUGIN_ID;
    if (runtimePluginId === LEGACY_MOLBIO_PLUGIN_ID) return null;
    const adapter = this.app.vault.adapter;
    const legacyPath = `${this.app.vault.configDir}/plugins/${LEGACY_MOLBIO_PLUGIN_ID}/data.json`;
    try {
      const exists = await adapter.exists(legacyPath);
      if (!exists) return null;
      return settingsRecord(JSON.parse(await adapter.read(legacyPath)));
    } catch (err) {
      console.warn("MolBio: legacy plugin settings migration skipped", err);
      return null;
    }
  }

  async loadSettings(): Promise<void> {
    // The shared pin store outlives a plugin reload. Every write includes
    // pins, so wait for all accepted writes before reading the replacement.
    const store = this.settingsStore = pinStoreFor(this.app);
    await store.pendingSave;
    await this.applySettingsRecord(await this.loadData());
  }

  private async applySettingsRecord(saved: unknown): Promise<void> {
    this.sangerReferenceMemory ??= readSangerReferenceMemory(saved);
    const savedObj = saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : null;
    const legacyMerge = savedObj && typeof savedObj.legacyPluginDataMigratedAt === "string"
      ? { record: savedObj, migrated: false }
      : mergeLegacySettingsData(saved, await this.loadLegacyPluginData());
    // Only the private data write below combines this with the live settings.
    const savedRecord = { ...legacyMerge.record };
    delete savedRecord[SANGER_REFERENCE_MEMORY_KEY];
    this.loadPins(savedRecord);
    let settingsNeedsSave = legacyMerge.migrated;
    // Keep future settings out of the active settings object, exports and
    // import allowlist, but carry them through local writes unchanged.
    const extra = Object.keys(savedRecord).filter(key => !Object.hasOwn(DEFAULT_SETTINGS, key) && key !== "useMonotoneTheme");
    this.extraSettings = Object.fromEntries(extra.map(key => [key, savedRecord[key]]));
    for (const key of extra) delete savedRecord[key];
    const normalizedLoaded = normalizeLoadedSettings(savedRecord);
    this.settings = normalizedLoaded.settings;
    Object.assign(this.settings, readExternalAlignerPreferences(this.app));
    Object.assign(this.settings, readBridgeAccess(this.app));
    if (savedRecord.httpBridgeEnabled === true && !this.settings.httpBridgeEnabled) {
      notify.warn("HTTP bridge access is now device-specific. To reconnect agents, enable it in MolBio settings.");
    }
    const deviceOnlyKeys = [
      ...Object.keys(BRIDGE_OFF), "homeRecentPaths", "blastSkipPrivacyPrompt",
      "externalAlignerEnabled", "externalAlignerBinary", "externalAlignerType",
    ];
    if (deviceOnlyKeys.some(key => Object.hasOwn(savedRecord, key))) settingsNeedsSave = true;
    try {
      const paths: unknown = this.app.loadLocalStorage("molbio:home-recent");
      if (paths == null) {
        this.settings.homeRecentPaths = recentHomePaths(this.settings.homeRecentPaths);
        if (this.settings.homeRecentPaths.length) this.saveHomeRecentPaths();
      } else {
        this.settings.homeRecentPaths = Array.isArray(paths) ? recentHomePaths(paths) : [];
      }
    } catch { this.settings.homeRecentPaths = []; }
    this.settings.blastSkipPrivacyPrompt = readDevicePreference(this.app, "blast-skip-privacy") === "1";
    settingsNeedsSave = settingsNeedsSave || normalizedLoaded.changed;
    settingsNeedsSave = migrateCanvasRendererDefault(savedRecord, this.settings) || settingsNeedsSave;
    // Migrate deprecated useMonotoneTheme boolean to molbioTheme variant string.
    if ((savedRecord as any)?.useMonotoneTheme === true && this.settings.molbioTheme === "default") {
      this.settings.molbioTheme = "monotone";
      settingsNeedsSave = true;
    }
    settingsNeedsSave = this.normalizeSettingsCollections(this.settings, savedRecord) || settingsNeedsSave;
    settingsNeedsSave = initializeLocalModuleDeviceApprovals(this.app, this.settings.moduleConfigs) || settingsNeedsSave;
    // Only pre-module settings need migration. An empty or damaged list
    // must not recreate a program the user may have removed.
    if (!Object.hasOwn(savedRecord, "moduleConfigs") && this.settings.externalAlignerBinary.trim()) {
      const legacyId = this.settings.externalAlignerType === "muscle" ? "muscle" : "clustal-omega";
      const migratedDraft: Partial<LocalModuleConfig> = {
        id: legacyId,
        label: this.settings.externalAlignerType === "muscle" ? "MUSCLE" : "Clustal Omega",
        description: "Created from the external aligner settings.",
        kind: "msa",
        enabled: this.settings.externalAlignerEnabled,
        commandPath: this.settings.externalAlignerBinary,
        args: this.settings.externalAlignerType === "muscle"
          ? ["-align", "{{input}}", "-output", "/dev/stdout"]
          : ["-i", "{{input}}", "--outfmt=clu"],
        inputFormat: "fasta",
        outputFormat: this.settings.externalAlignerType === "muscle" ? "aligned-fasta" : "clustal",
        timeoutMs: 60_000,
        agentEnabled: false,
        createdBy: "legacy-external-aligner",
        updatedAt: new Date().toISOString(),
      };
      // validate the migrated draft before declaring it
      // enabled. The legacy externalAlignerBinary path may point at a
      // binary that no longer exists (user uninstalled clustalo, or
      // migrated their settings.json across machines). validation flips
      // `enabled: true` → `enabled: false` if the path is missing, so the
      // user sees the disabled state in Module Manager and can fix it,
      // instead of getting a generic ENOENT toast the first time they
      // open MSA Builder and click Align.
      const validation = validateLocalModuleConfig(migratedDraft, {
        vaultRoot: this.localModuleVaultRoot(),
      });
      const normalized = validation.normalized ?? normalizeLocalModuleConfig(migratedDraft);
      if (migratedDraft.enabled && !validation.ok) {
        normalized.enabled = false;
        // Persist a synthetic health-check so Module Manager's status badge
        // and tooltip immediately explain WHY the migration was disabled
        // (without users having to click Probe). The tooltip text comes
        // straight from validation.errors so they know which fix to make.
        normalized.lastHealthCheck = {
          ok: false,
          status: validation.securityStatus,
          checkedAt: new Date().toISOString(),
          message: `External aligner disabled on import: ${validation.errors.join("; ")}`,
        };
      }
      this.settings.moduleConfigs = [normalized];
      settingsNeedsSave = true;
    }
    if (!this.settings.preferredMsaBackendId) {
      this.settings.preferredMsaBackendId = "builtin";
      settingsNeedsSave = true;
    }
    // Persist newly assigned identifiers and normalized legacy definitions
    // once. A later load of the same settings needs no migration write.
    for (const key of ["customFeatures", "customRestrictionEnzymes", "savedEnzymeSets", "moduleConfigs", "savedInventoryViews", "savedInventoryImportMappings"] as const) {
      if (settingsNeedsSave) break;
      const raw = savedRecord[key];
      if (Array.isArray(raw) && JSON.stringify(raw) !== JSON.stringify(this.settings[key])) settingsNeedsSave = true;
    }
    // Never use the unvalidated disk record as the basis for later edits,
    // even if persisting this migration fails.
    const initial = cloneSettingsRecord(this.settings);
    this.savedLibrary = initial.customFeatures;
    this.settingsWrites = new SettingsWriteState(initial);
    if (settingsNeedsSave) {
      try {
        await this.saveSettings();
      } catch (err) {
        console.warn("MolBio: settings migration save failed", err);
      }
    }
  }

  /** Validate imported libraries before any part of a replacement is written or made live. */
  private normalizeSettingsCollections(settings: MolBioSettings, savedRecord: Record<string, unknown>): boolean {
    let settingsNeedsSave = false;
    settings.customFeatures = sanitizeLibraryFeatures(savedRecord.customFeatures ?? settings.customFeatures);
    const rawCustomRestrictionEnzymes = Array.isArray(savedRecord.customRestrictionEnzymes)
      ? savedRecord.customRestrictionEnzymes
      : settings.customRestrictionEnzymes;
    const inspectedCustomRestrictionEnzymes = inspectCustomRestrictionEnzymes(
      rawCustomRestrictionEnzymes,
    );
    settings.customRestrictionEnzymes = inspectedCustomRestrictionEnzymes.definitions;
    const activeCustomEnzymeNames = new Set(
      inspectedCustomRestrictionEnzymes.definitions.map((entry) => entry.name.toLowerCase()),
    );
    const priorCustomEnzymeReviewQueue = Array.isArray(savedRecord.customRestrictionEnzymeReviewQueue)
      ? savedRecord.customRestrictionEnzymeReviewQueue
      : [];
    const retainedCustomEnzymeReviewQueue: RejectedCustomRestrictionEnzymeDefinition[] = [];
    const retainedCustomEnzymeFingerprints = new Set<string>();
    for (const candidate of [...priorCustomEnzymeReviewQueue, ...inspectedCustomRestrictionEnzymes.rejected]) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const record = candidate as Record<string, unknown>;
      const definition = Object.prototype.hasOwnProperty.call(record, "definition")
        ? record.definition
        : candidate;
      const definitionName = definition && typeof definition === "object" && !Array.isArray(definition)
        && typeof (definition as Record<string, unknown>).name === "string"
        ? ((definition as Record<string, unknown>).name as string).trim().toLowerCase()
        : "";
      if (definitionName && activeCustomEnzymeNames.has(definitionName)) continue;
      const message = typeof record.message === "string" && record.message.trim()
        ? record.message.trim()
        : "Definition is invalid and cannot be used for digestion.";
      const fingerprint = JSON.stringify({ definition, message });
      if (retainedCustomEnzymeFingerprints.has(fingerprint)) continue;
      retainedCustomEnzymeFingerprints.add(fingerprint);
      retainedCustomEnzymeReviewQueue.push({ definition, message });
    }
    settings.customRestrictionEnzymeReviewQueue = retainedCustomEnzymeReviewQueue;
    if (JSON.stringify(priorCustomEnzymeReviewQueue) !== JSON.stringify(retainedCustomEnzymeReviewQueue)) {
      settingsNeedsSave = true;
    }
    if (inspectedCustomRestrictionEnzymes.rejected.length > 0) {
      const rejectedCount = inspectedCustomRestrictionEnzymes.rejected.length;
      console.warn(
        `MolBio: retained ${rejectedCount} invalid custom restriction enzyme definition${rejectedCount === 1 ? "" : "s"} for review; they are disabled until corrected.`,
      );
    }
    const rawSavedEnzymeSets = Array.isArray(savedRecord.savedEnzymeSets)
      ? savedRecord.savedEnzymeSets
      : settings.savedEnzymeSets;
    settings.savedEnzymeSets = sanitizeSavedEnzymeSets(
      rawSavedEnzymeSets,
      restrictionEnzymeNameResolver(settings.customRestrictionEnzymes),
    );
    const savedModules: unknown[] = settings.moduleConfigs;
    settings.moduleConfigs = [];
    for (const entry of savedModules) {
      if (!isStoredModuleDefinition(entry)) continue;
      try {
        const config = normalizeLocalModuleConfig(entry);
        if (!config.id) {
          // A display name may have no characters usable in an ASCII id.
          // Keep it as an editable draft with a distinct, unapproved id.
          config.id = `recovered-${crypto.randomUUID()}`;
          if (typeof entry.id === "string" && !String(entry.label ?? "").trim()) config.label = entry.id.trim();
          config.enabled = false;
          config.agentEnabled = false;
          delete config.approval;
          delete config.lastHealthCheck;
          delete config.lastRun;
        }
        if (typeof config.lastHealthCheck?.message !== "string") delete config.lastHealthCheck;
        if (typeof config.lastRun?.message !== "string") delete config.lastRun;
        settings.moduleConfigs.push(config);
      } catch {
        // A malformed nested record must not prevent loading its neighbors.
      }
    }
    const skippedModules = savedModules.length - settings.moduleConfigs.length;
    if (skippedModules) {
      console.warn(`MolBio: skipped ${skippedModules} invalid local module definition(s).`);
      settingsNeedsSave = true;
    }
    const refreshedModelContracts = refreshLegacyModelRecipeContracts(settings.moduleConfigs);
    if (refreshedModelContracts.refreshedIds.length > 0) {
      settings.moduleConfigs = refreshedModelContracts.configs;
      settingsNeedsSave = true;
      const refreshedCount = refreshedModelContracts.refreshedIds.length;
      console.debug(
        `MolBio: refreshed ${refreshedCount} built-in model adapter contract${refreshedCount === 1 ? "" : "s"}; Probe, Test, and approve them again before use.`,
      );
    }
    const rawSavedInventoryViews = Object.hasOwn(savedRecord, "savedInventoryViews")
      ? savedRecord.savedInventoryViews
      : settings.savedInventoryViews;
    const sanitizedViews = sanitizeLoadedInventoryViews(rawSavedInventoryViews);
    if (Array.isArray(rawSavedInventoryViews) && JSON.stringify(rawSavedInventoryViews) !== JSON.stringify(sanitizedViews)) {
      settingsNeedsSave = true;
    }
    settings.savedInventoryViews = sanitizedViews;
    const rawSavedInventoryImportMappings = Object.hasOwn(savedRecord, "savedInventoryImportMappings")
      ? savedRecord.savedInventoryImportMappings
      : settings.savedInventoryImportMappings;
    const sanitizedMappings = sanitizeLoadedInventoryImportMappings(rawSavedInventoryImportMappings);
    if (Array.isArray(rawSavedInventoryImportMappings) && JSON.stringify(rawSavedInventoryImportMappings) !== JSON.stringify(sanitizedMappings)) {
      settingsNeedsSave = true;
    }
    settings.savedInventoryImportMappings = sanitizedMappings;
    return settingsNeedsSave;
  }

  private settingsWriteChain: Promise<unknown> = Promise.resolve();
  private settingsWrites?: SettingsWriteState;
  private settingsStore?: ReturnType<typeof pinStoreFor>;
  private settingsClosed = false;
  private extraSettings: Record<string, unknown> = {};
  private savedLibrary: unknown;
  private readonly featureLibraryListeners = new Set<() => void>();

  subscribeFeatureLibrary(listener: () => void): () => void {
    this.featureLibraryListeners.add(listener);
    return () => this.featureLibraryListeners.delete(listener);
  }

  /** Validate against the latest library in queue order. A rejection publishes nothing. */
  updateFeatureLibrary(mutate: (features: LibraryFeature[]) => LibraryFeature[]): Promise<void> {
    return this.writeSettingsData(() => this.settings, undefined, current => ({
      ...current,
      customFeatures: mutate(current.customFeatures),
    }));
  }

  /** Publish replacement lists only after persistence. Never overwrite an intervening edit. */
  updateSettingsCollections(changes: Partial<Pick<MolBioSettings, "moduleConfigs" | "savedEnzymeSets" | "customRestrictionEnzymes" | "savedInventoryViews" | "savedInventoryImportMappings">>): Promise<void> {
    const patch = cloneSettingsRecord(changes);
    // Coupled settings collections share a composite revision, so check each pair together.
    const keys = new Set(Object.keys(patch) as (keyof typeof changes)[]);
    if (keys.has("customRestrictionEnzymes") || keys.has("savedEnzymeSets")) {
      keys.add("customRestrictionEnzymes");
      keys.add("savedEnzymeSets");
    }
    if (keys.has("savedInventoryViews") || keys.has("savedInventoryImportMappings")) {
      keys.add("savedInventoryViews");
      keys.add("savedInventoryImportMappings");
    }
    const expected = new Map([...keys].map(key => [key, JSON.stringify(this.settings[key] ?? [])]));
    return this.writeSettingsData(() => this.settings, undefined, current => {
      for (const [key, value] of expected) {
        if (JSON.stringify(current[key] ?? []) !== value) {
          throw Object.assign(new Error("These settings changed in another window. Reopen the editor and try again."), {
            code: "REVISION_CONFLICT",
          });
        }
      }
      return { ...current, ...patch };
    });
  }

  private pinSaveTimer = 0;
  /** The pinned translations as private plugin data; unset until the saved pins are read. */
  private pinsForSave: (() => Record<string, unknown>) | null = null;
  /** Saves a pin change that is still waiting out its delay. */
  private flushPins: () => Promise<unknown> = () => Promise.resolve();

  /**
   * Take the pinned translations out of the loaded plugin data (they are not settings) and hand them to the pin
   * store; later changes are saved a moment after they settle.
   * The store outlives a plugin reload, so saved data is read once per session: it may be older than the live pins.
   */
  private loadPins(record: Record<string, unknown>): void {
    const store = pinStoreFor(this.app);
    const saved = record[TRANSLATION_PINS_KEY];
    delete record[TRANSLATION_PINS_KEY];
    this.pinsForSave = () => ({ [TRANSLATION_PINS_KEY]: store.toJSON() });
    if (store.onChange) return;
    if (!store.loaded) store.load(saved);
    store.onChange = () => {
      window.clearTimeout(this.pinSaveTimer);
      this.pinSaveTimer = window.setTimeout(() => { this.pinSaveTimer = 0; void this.saveSettingsData().catch(() => undefined); }, 1000);
    };
    this.flushPins = () => {
      if (!this.pinSaveTimer) return Promise.resolve();
      window.clearTimeout(this.pinSaveTimer);
      this.pinSaveTimer = 0;
      return store.pendingSave = this.saveSettingsData().catch(() => undefined);
    };
    this.register(() => {
      store.onChange = null;
      void this.flushPins();
    });
  }

  getRememberedSangerReference(tracePath: string, markUsed = false): RememberedSangerReference | undefined {
    const choice = getRememberedSangerReference(this.sangerReferenceMemory, tracePath);
    if (choice && markUsed) this.setRememberedSangerReference(tracePath, choice);
    return choice;
  }

  setRememberedSangerReference(tracePath: string, choice?: RememberedSangerReference): void {
    this.updateSangerReferenceMemory(setRememberedSangerReference(this.sangerReferenceMemory ?? {}, tracePath, choice));
  }

  private updateSangerReferenceMemory(memory: SangerReferenceMemory): void {
    if (memory === this.sangerReferenceMemory) return;
    this.sangerReferenceMemory = memory;
    void this.writeSettingsData(() => this.settings).catch(() => undefined);
  }

  saveHomeRecentPaths(): void {
    try { this.app.saveLocalStorage("molbio:home-recent", this.settings.homeRecentPaths); }
    catch { /* Keep recents in memory if device storage is unavailable. */ }
  }

  async saveSettingsData(): Promise<void> {
    return this.writeSettingsData(() => this.settings);
  }

  async saveSettings(): Promise<void> {
    return this.writeSettingsData(() => this.settings, () => {
      applyDisplaySettings(this.settings);
      this.vaultNoteIndex?.refreshScope();
    });
  }

  async setVaultIncludeExports(include: boolean): Promise<void> {
    if (this.settings.vaultIncludeExports === include) return;
    this.settings.vaultIncludeExports = include;
    graphIndex.invalidate();
    await this.saveSettings();
  }

  // Keep uncommitted edits out of listener startup and unrelated snapshots.
  saveBridgePort(port: number): Promise<void> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return Promise.reject(new Error("Enter a port from 1024 to 65535."));
    }
    return this.writeSettingsData(() => this.settings, undefined, current => ({ ...current, httpBridgePort: port }));
  }

  async resetSettings(): Promise<void> {
    const local = this.settings;
    const deviceKeys = ["homeRecentPaths", "externalAlignerEnabled", "externalAlignerBinary", "externalAlignerType"] as const;
    const before = new Map(deviceKeys.map(key => [key, JSON.stringify(local[key])]));
    const defaults = cloneDefaultSettings();
    await this.writeSettingsRecord(current => {
      const fresh = { ...defaults };
      fresh.customFeatures = current.customFeatures;
      fresh.savedEnzymeSets = current.savedEnzymeSets;
      fresh.customRestrictionEnzymes = current.customRestrictionEnzymes;
      fresh.customRestrictionEnzymeReviewQueue = current.customRestrictionEnzymeReviewQueue;
      fresh.moduleConfigs = current.moduleConfigs;
      fresh.savedInventoryViews = current.savedInventoryViews;
      fresh.savedInventoryImportMappings = current.savedInventoryImportMappings;
      fresh.notionSync = current.notionSync;
      fresh.firstRunComplete = current.firstRunComplete;
      fresh.legacyPluginDataMigratedAt = current.legacyPluginDataMigratedAt;
      return fresh;
    }, () => {
      for (const key of deviceKeys) {
        if (JSON.stringify(local[key]) === before.get(key)) Object.assign(local, { [key]: defaults[key] });
      }
      this.saveHomeRecentPaths();
      if (!writeExternalAlignerPreferences(this.app, local)) {
        Object.assign(local, readExternalAlignerPreferences(this.app));
        if (!this.settingsClosed) notify.warn("Could not reset the external program preferences on this device.");
      }
    });
    if (!this.settingsClosed) this.vaultNoteIndex?.refreshScope();
  }

  /** Reserve the position of a reset or import immediately, even if stopping the bridge takes time. */
  private async writeSettingsRecord(update: (current: MolBioSettings) => MolBioSettings, persistDevice: () => void): Promise<void> {
    if (this.settingsClosed) throw new Error("MolBio has been unloaded. Reopen Settings to save.");
    const revoked = this.disableBridgeAccess().finally(() => {
      if (!this.settingsClosed) this.refreshBridgeStatus();
    });
    const saved = this.writeSettingsData(() => this.settings, undefined, async current => {
      await revoked;
      return update(current);
    }, persistDevice);
    // Observe a failed revocation immediately, even when a prior write is still pending.
    await Promise.all([revoked, saved]);
  }

  private writeSettingsData(
    read: () => unknown,
    afterWrite?: () => void,
    update?: (current: MolBioSettings) => MolBioSettings | Promise<MolBioSettings>,
    persistDevice?: () => void,
  ): Promise<void> {
    if (this.settingsClosed) return Promise.reject(new Error("MolBio has been unloaded. Reopen the dialog to save."));
    const snapshot = cloneSettingsRecord(read());
    const state = this.settingsWrites ??= new SettingsWriteState(snapshot);
    const begin = state.capture(snapshot);
    const next = this.settingsWriteChain.then(async () => {
      // Apply ordinary edits first. Draft changes (including imports, port
      // edits and library mutations) are visible only once saveData succeeds.
      const draft = begin();
      const value = update ? cloneSettingsRecord(await update({ ...cloneDefaultSettings(), ...draft })) : draft;
      const data = () => ({
        ...this.extraSettings,
        ...value,
        [SANGER_REFERENCE_MEMORY_KEY]: this.sangerReferenceMemory ?? {},
        ...this.pinsForSave?.(),
      });
      await this.saveData(data());
      state.commit(value, this.settings as unknown as Record<string, unknown>);
      // A replacement instance waits on this queue before loading device preferences.
      persistDevice?.();
      const previous = this.savedLibrary;
      this.savedLibrary = value.customFeatures;
      if (this.featureLibraryListeners.size && JSON.stringify(previous) !== JSON.stringify(this.savedLibrary)) {
        for (const listener of this.featureLibraryListeners) {
          try { listener(); }
          catch (error) { console.warn("MolBio: could not refresh the annotation library", error); }
        }
      }
      if (!this.settingsClosed) afterWrite?.();
    });
    this.settingsWriteChain = next.catch(() => undefined);
    if (this.settingsStore) this.settingsStore.pendingSave = this.settingsWriteChain;
    return next;
  }

  async exportSettingsBundle(): Promise<string> {
    const now = new Date();
    const stamp = localDateTimeStamp(now);
    const desiredPath = `MolBio/Settings/molbio-settings-bundle-${stamp}.json`;
    const path = findUnusedVaultPathByExt(this.app, desiredPath);
    const bundle = buildMolBioSettingsBundle(this.settings, {
      exportedAt: now.toISOString(),
      pluginVersion: this.manifest.version,
      localStorageEntries: this.collectPortableSettingsLocalStorage(),
    });
    await ensureParentFolder(this.app, path);
    await this.app.vault.adapter.write(path, JSON.stringify(bundle, null, 2) + "\n");
    notify.ok(`MolBio settings bundle exported to ${path}.`);
    return path;
  }

  async importSettingsBundleText(text: string): Promise<{ source: string; warnings: string[] }> {
    const parsed = parseMolBioSettingsImportText(text, {
      allowedKeys: Object.keys(cloneDefaultSettings()),
      normalize: normalizeLoadedSettings,
    });
    const warnings = [...parsed.warnings];
    const migrationMarker = this.settings.legacyPluginDataMigratedAt ?? new Date().toISOString();
    await this.writeSettingsRecord(current => {
      const record = {
        ...parsed.settings,
        ...retainedLocalSettingsForImport(current, parsed.settings),
        legacyPluginDataMigratedAt: migrationMarker,
      };
      const { settings } = normalizeLoadedSettings(record);
      migrateCanvasRendererDefault(record, settings);
      this.normalizeSettingsCollections(settings, record);
      return settings;
    }, () => {
      if (!this.restorePortableSettingsLocalStorage(parsed.localStorageEntries)) {
        warnings.push("Could not import local browser preferences.");
      }
    });
    if (this.settingsClosed) return { source: parsed.source, warnings };
    this.vaultNoteIndex?.refreshScope();
    applyDisplaySettings(this.settings);
    applyMolbioHighContrast(this.settings.highContrastMode);
    applyMolbioTheme(this.settings.molbioTheme, this.app.workspace);
    this.httpBridge?.setModuleConfigs(this.settings.moduleConfigs);
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT, {
      detail: {
        enzymes: this.settings.customRestrictionEnzymes.map((entry) => entry.name),
        imported: true,
      },
    }));
    document.dispatchEvent(new CustomEvent(MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT, {
      detail: {
        sets: this.settings.savedEnzymeSets,
        reason: "save-set",
      },
    }));
    return {
      source: parsed.source,
      warnings,
    };
  }

  private collectPortableSettingsLocalStorage(): MolBioSettingsBundleLocalStorageEntry[] {
    try {
      const storage = window.localStorage;
      const entries: MolBioSettingsBundleLocalStorageEntry[] = [];
      for (const baseKey of PORTABLE_LOCAL_STORAGE_BASE_KEYS) {
        const value = storage.getItem(vaultLocalStorageKey(this.app, baseKey));
        if (typeof value === "string" && value !== "") {
          entries.push({ baseKey, value });
        }
      }
      return entries;
    } catch {
      return [];
    }
  }

  private restorePortableSettingsLocalStorage(entries: readonly MolBioSettingsBundleLocalStorageEntry[]): boolean {
    if (entries.length === 0) return true;
    try {
      const storage = window.localStorage;
      for (const entry of entries) {
        storage.setItem(vaultLocalStorageKey(this.app, entry.baseKey), entry.value);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Open the plasmid panel in the right sidebar, or reveal it if already open.
   * Both the command and the Workbench Panes menu route here so the panel goes
   * through the same Workbench handoff without altering the Workbench's tab.
   */
  private async activatePlasmidView(): Promise<void> {
    const { workspace } = this.app;
    const activeMarkdownFile = this.resolveActivePlasmidFile();
    const markdownFocused = Boolean(workspace.getActiveViewOfType?.(MarkdownView));
    const sidebarFocused = Boolean(workspace.getActiveViewOfType?.(PlasmidView));
    const applyOwnership = (view: PlasmidView): void => {
      if (markdownFocused) view.setMarkdownOwnerActive(true);
      else if (!sidebarFocused) view.setMarkdownOwnerActive(false);
    };

    const existing = workspace.getLeavesOfType(VIEW_TYPE_PLASMID);
    if (existing.length > 0) {
      await existing[0].loadIfDeferred();
      await workspace.revealLeaf(existing[0]);
      const view = existing[0].view;
      if (view instanceof PlasmidView) {
        applyOwnership(view);
        await view.refreshFromActiveLeaf(activeMarkdownFile);
      }
      return;
    }

    const leaf = workspace.getRightLeaf(false);
    if (leaf == null) return;
    await leaf.loadIfDeferred();
    await leaf.setViewState({
      type: VIEW_TYPE_PLASMID,
      active: true,
    });
    await workspace.revealLeaf(leaf);
    const view = leaf.view;
    if (view instanceof PlasmidView) {
      applyOwnership(view);
      await view.refreshFromActiveLeaf(activeMarkdownFile);
    }
  }

  /**
   * Toggle the right-sidebar plasmid companion panel from the Workbench Panes
   * menu, opening through the same handoff as the command and returning focus
   * to the Workbench when closing.
   */
  public async togglePlasmidSidebarPanel(sourceLeaf?: WorkspaceLeaf): Promise<boolean> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_PLASMID);
    if (existing.length > 0) {
      const wbLeaf = sourceLeaf
        ?? resolveVisibleWorkbenchLeaf(this.app, this.resolveActivePlasmidFile()?.path ?? null);
      for (const leaf of existing) leaf.detach();
      returnFocusToWorkbenchLeaf(this.app, wbLeaf);
      return false;
    }
    await this.activatePlasmidView();
    return true;
  }

  /**
   * Open the full Molecular Workbench in a normal workspace tab. Capture the
   * current markdown file before the custom view becomes active so the
   * workbench can load the plasmid note that launched it.
   */
  async activateMolecularWorkbench(file?: TFile | null): Promise<void> {
    await this.activateMolecularWorkbenchAtTab(file);
  }

  async activateMolecularWorkbenchSequence(file?: TFile | null): Promise<void> {
    await this.activateMolecularWorkbenchAtTab(file, "sequence");
  }

  async activateMolecularWorkbenchCloning(file?: TFile | null): Promise<void> {
    await this.activateMolecularWorkbenchAtTab(file, "cloning");
  }

  openNotebookEntry(): void {
    void openNotebookEntryFromHome(this.app);
  }

  /**
   * Open the Workbench at a specific task section. A plasmid already shown in
   * a Workbench tab gets that tab focused; any other plasmid opens its own tab,
   * unless "Open plasmids in one Workbench tab" asks to reuse the recent one.
   */
  private async activateMolecularWorkbenchAtTab(
    file?: TFile | null,
    activeTab?: WorkbenchTab,
  ): Promise<void> {
    const { workspace } = this.app;
    const requestedMarkdownFile =
      file && file.extension === "md" ? file : null;

    // Same reservation and ordering as openMolecularWorkbenchFile: overlapping
    // commands run one after another, so in one-tab mode the last one wins.
    await reserveWorkbenchOpen(this.app, requestedMarkdownFile?.path ?? null, false, async ({ underwayLeaf }) => {
      const activeMarkdownFile = this.resolveActivePlasmidFile();
      const recentLeaf = resolveWorkbenchLeaf(this.app);
      const recentView = recentLeaf?.view instanceof MolecularWorkbenchView
        ? recentLeaf.view
        : null;
      const targetFile = requestedMarkdownFile ?? activeMarkdownFile ?? recentView?.getCurrentFile() ?? null;
      const targetPath = targetFile?.path ?? null;
      const existingLeaf = underwayLeaf ?? resolveWorkbenchLeafForOpen(this.app, targetPath);
      // Fill the main area's empty "New tab" (a new vault opens with one), as
      // Obsidian does when opening a file, instead of adding a tab beside it.
      const mostRecentLeaf = workspace.getMostRecentLeaf();
      const emptyLeaf = mostRecentLeaf?.view?.getViewType() === "empty" ? mostRecentLeaf : null;
      const leaf = existingLeaf ?? emptyLeaf ?? workspace.getLeaf("tab");

      // A restored background tab may still be a DeferredView. Finish its
      // serialized-state restore before activation: setActiveLeaf can start
      // another load whose old file state races the explicit navigation below.
      await leaf.loadIfDeferred();

      // Focus the leaf before setViewState paints the Workbench DOM so
      // CodeMirror's blur selection read runs against an empty leaf instead
      // of forcing a synchronous layout on the newly rendered view.
      workspace.setActiveLeaf(leaf, { focus: true });

      await setWorkbenchLeafViewState(leaf, {
        file: targetPath,
        ...(activeTab ? { activeTab } : {}),
      });
      await workspace.revealLeaf(leaf);
      // setViewState drives MolecularWorkbenchView.setState(), which owns the
      // single file refresh and requested facet activation. Keep the user's
      // global Obsidian navigation rails untouched.
      return leaf;
    });
  }

  /** Open or reveal the persistent plasmid library without rebuilding it. */
  async activatePlasmidLibraryView(): Promise<void> {
    await activatePersistentPageView(
      this.app.workspace,
      VIEW_TYPE_PLASMID_LIBRARY,
    );
  }

  async openSamples(): Promise<void> {
    const guide = await this.lazyOpen(import("./src/view/sample-guide"), "Explore samples");
    if (guide) new guide.SampleGuideModal(this.app).open();
  }

  async openSampleInventory(): Promise<void> {
    const guide = await this.lazyOpen(import("./src/view/sample-guide"), "Open sample inventory");
    await guide?.openSampleInventory(this.app);
  }

  projectNavigatorLeaf(): WorkspaceLeaf | undefined {
    const workspace = this.app.workspace;
    const leaves = workspace.getLeavesOfType(PROJECT_NAVIGATOR_VIEW_TYPE);
    const shown = leaves.filter(leaf => leaf.view.containerEl.isShown());
    return shown.find(leaf => [workspace.leftSplit, workspace.rightSplit]
      .some(dock => leaf.getRoot() === dock && !dock.collapsed)) ?? shown[0] ?? leaves[0];
  }

  private navigatorOpening?: Promise<void>;

  /** Open the user's existing pane wherever they docked it, or add a left tab. */
  openProjectNavigator(): Promise<void> {
    return this.navigatorOpening ??= Promise.resolve().then(async () => {
      const workspace = this.app.workspace;
      let leaf = this.projectNavigatorLeaf();
      if (!leaf) {
        const tab = workspace.getLeftLeaf(false);
        if (!tab) {
          notify.warn("The sidebar is unavailable. Open Projects in Notebook.");
          return;
        }
        await tab.setViewState({ type: PROJECT_NAVIGATOR_VIEW_TYPE });
        leaf = tab;
      }
      await workspace.revealLeaf(leaf);
    }).catch(error => { notify.error("Open project sidebar", error); })
      .finally(() => { this.navigatorOpening = undefined; });
  }

  private async openHomeWithProjects(): Promise<void> {
    const workspace = this.app.workspace;
    const current = workspace.getMostRecentLeaf();
    try {
      await openHomeView(workspace, current?.getViewState().type === "empty" ? current : undefined);
      await this.openProjectNavigator();
    } catch (error) {
      notify.error("Open MolBio Home", error);
    }
  }

  /** Open or reveal the persistent inventory browser without rebuilding it. */
  async activateInventoryView(): Promise<void> {
    await activatePersistentPageView(
      this.app.workspace,
      VIEW_TYPE_INVENTORY,
    );
  }

  /** Open or reveal the persistent Notebook Home without rebuilding it. */
  async activateNotebookHomeView(target?: NotebookPageTarget): Promise<void> {
    await activatePersistentPageView(
      this.app.workspace,
      VIEW_TYPE_NOTEBOOK_HOME,
    );
    if (target) {
      const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_NOTEBOOK_HOME)[0]?.view;
      if (view instanceof NotebookHomeView) view.showTarget(target);
    }
  }

  watchProjectVerification(project: TFile, status: HTMLElement): () => void {
    let dispose: (() => void) | undefined;
    let closed = false;
    void import("./src/view/project-entries-card").then(({ mountProjectVerificationStanding }) => {
      if (!closed) dispose = mountProjectVerificationStanding(this.app, project, status);
    }).catch(error => console.warn("MolBio: could not check project sequence reviews", error));
    return () => { closed = true; dispose?.(); };
  }

  /**
   * Open (or reveal) the MolBio Home front door in a normal workspace tab.
   * Reuses an existing Home leaf when present so the ribbon/command toggle to
   * it rather than spawning duplicates.
   */
  async activateHomeView(): Promise<void> {
    await openHomeView(this.app.workspace);
  }
}

function sanitizeVaultName(raw: string): string {
  return raw
    .trim()
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    || "molbio-output";
}

function findUnusedVaultPath(app: MolBioPlugin["app"], base: string): string {
  const stem = base.endsWith(".md") ? base.slice(0, -3) : base;
  const candidate = `${stem}.md`;
  if (!app.vault.getAbstractFileByPath(candidate)) return candidate;
  for (let i = 2; i < 10_000; i++) {
    const next = `${stem}-${i}.md`;
    if (!app.vault.getAbstractFileByPath(next)) return next;
  }
  return `${stem}-${Date.now()}.md`;
}

async function ensureParentFolder(app: MolBioPlugin["app"], filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parts = filePath.slice(0, slash).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (app.vault.getAbstractFileByPath(current)) continue;
    await app.vault.createFolder(current);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Settings tab
// ────────────────────────────────────────────────────────────────────────────

/**
 * Plugin settings tab registered with Obsidian's Settings modal.
 *
 * A newcomer sees where notebook entries go, display, libraries, and privacy.
 * Layout and Advanced stay collapsed until opened, and developer settings need
 * their own toggle inside Advanced. Every row sits in an Obsidian SettingGroup
 * so the tab reads like Obsidian's own settings.
 *
 * When the HTTP bridge port changes, the bridge is restarted automatically so
 * the new setting takes effect immediately without requiring an Obsidian reload.
 */
class MolBioSettingTab extends PluginSettingTab {
  private readonly plugin: MolBioPlugin;
  private bridgeStatusUpdate?: () => void;
  private bridgePortApply?: () => Promise<void>;
  private pendingPort?: { port: number };
  private portInput?: HTMLInputElement;
  private portTask?: Promise<void>;
  private accessIntent?: object;
  private displaySliderSaveTimer: number | null = null;
  private displaySliderSaveQueued = false;
  private displaySliderListeners: AbortController | null = null;
  // Section state outlives display() so a re-render (the bridge toggle, a
  // reset) keeps open sections open.
  private layoutOpen = false;
  private advancedOpen = false;
  private showDeveloperSettings = false;
  private layoutSection: SettingsDisclosure | null = null;
  private advancedSection: SettingsDisclosure | null = null;
  private connectAgentRow: Setting | null = null;

  constructor(plugin: MolBioPlugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
    this.advancedOpen = plugin.settings.agentAccessSettingsOpen ?? false;
    this.layoutOpen = plugin.settings.layoutSettingsOpen ?? false;
  }

  /**
   * Save a folder setting as it is typed, but only a path that stays inside the
   * vault. A bad path shows its reason in the row and is not saved.
   */
  private bindFolderInput(
    setting: Setting,
    text: TextComponent,
    placeholder: string,
    key: "notebookFolder" | "defaultOutputFolder" | "defaultImportFolder" | "defaultReportFolder" | "notebookTemplatesFolder",
  ): void {
    const desc = setting.descEl.textContent ?? "";
    setting.descEl.setAttribute("aria-live", "polite");
    text.inputEl.setAttribute("aria-describedby", (setting.descEl.id ||= `molbio-folder-desc-${key}`));
    text.setPlaceholder(placeholder).setValue(this.plugin.settings[key]).onChange(async (value) => {
      const error = folderSettingError(value);
      text.inputEl.toggleClass("mod-error", Boolean(error));
      setting.settingEl.toggleClass("molbio-setting-has-error", Boolean(error));
      if (error) text.inputEl.setAttribute("aria-invalid", "true");
      else text.inputEl.removeAttribute("aria-invalid");
      setting.setDesc(error ?? desc);
      if (error) return;
      const path = value.trim();
      this.plugin.settings[key] = path ? normalizePath(path) : "";
      await this.savePreference();
    });
  }

  private async savePreference(): Promise<void> {
    try { await this.plugin.saveSettings(); }
    catch (error) { notify.error("Save MolBio settings", error); }
  }

  private persistDisplaySliderSettings(): void {
    void this.savePreference();
  }

  private scheduleDisplaySliderSettingsSave(): void {
    this.displaySliderSaveQueued = true;
    if (this.displaySliderSaveTimer !== null) {
      window.clearTimeout(this.displaySliderSaveTimer);
    }
    this.displaySliderSaveTimer = window.setTimeout(() => {
      this.displaySliderSaveTimer = null;
      if (!this.displaySliderSaveQueued) return;
      this.displaySliderSaveQueued = false;
      this.persistDisplaySliderSettings();
    }, 250);
  }

  private flushDisplaySliderSettingsSave(force = false): void {
    if (this.displaySliderSaveTimer !== null) {
      window.clearTimeout(this.displaySliderSaveTimer);
      this.displaySliderSaveTimer = null;
    }
    if (!force && !this.displaySliderSaveQueued) return;
    this.displaySliderSaveQueued = false;
    this.persistDisplaySliderSettings();
  }

  override hide(): void {
    clearObsidianTooltips();
    // Persist the applied value before Settings removes the controls.
    this.flushDisplaySliderSettingsSave();
    this.displaySliderListeners?.abort();
    this.displaySliderListeners = null;
    void this.bridgePortApply?.();
    super.hide();
  }

  /** Open Layout and scroll to it. MolBio Home's "Customize Home" calls this. */
  revealLayoutSettings(): void {
    this.layoutOpen = true;
    this.plugin.settings.layoutSettingsOpen = true;
    void this.savePreference();
    if (!this.layoutSection) return;
    this.layoutSection.setOpen(true);
    this.layoutSection.groupEl.scrollIntoView({ block: "start" });
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => this.layoutSection?.groupEl.scrollIntoView({ block: "start" }));
    }
  }

  /** Settings: Set up agent access lands on "Connect an agent", with the bridge switches above it in view. */
  revealAgentAccessSettings(): void {
    this.advancedOpen = true;
    this.plugin.settings.agentAccessSettingsOpen = true;
    void this.savePreference();
    this.advancedSection?.setOpen(true);
    const scrollTarget = () => {
      const row = this.connectAgentRow?.settingEl;
      if (row?.isConnected) row.scrollIntoView({ block: "center" });
      else this.advancedSection?.groupEl.scrollIntoView({ block: "start" });
    };
    scrollTarget();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(scrollTarget);
    }
  }

  /** Open a dialog that edits settings, and redraw this tab when it closes so counts and choices are current. */
  private openThenRedraw(dialog: { open(): void; onClose(): void }): void {
    const close = dialog.onClose.bind(dialog);
    dialog.onClose = () => {
      close();
      const top = this.containerEl.scrollTop;
      this.display();
      this.containerEl.scrollTop = top;
    };
    dialog.open();
  }

  display(): void {
    clearObsidianTooltips();
    this.advancedOpen = this.plugin.settings.agentAccessSettingsOpen ?? this.advancedOpen;
    this.layoutOpen = this.plugin.settings.layoutSettingsOpen ?? this.layoutOpen;
    // Flush pending values and detach listeners before rebuilding the controls.
    this.flushDisplaySliderSettingsSave();
    this.displaySliderListeners?.abort();
    this.displaySliderListeners = new AbortController();
    // A port typed and not yet applied survives the redraw, as a slider value does.
    void this.bridgePortApply?.();
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("molbio-settings-tab");

    // ── Folders ──────────────────────────────────────────────────────────
    // Every row here is a folder: the notebook's two, then where imports,
    // products and reports go.
    const folders = new SettingGroup(containerEl).setHeading("Folders");

    const notebookFolderRow = addSettingRow(folders)
      .setName("Notebook folder")
      .setDesc("Where new notebook entries go. Blank uses Obsidian's default location.");
    notebookFolderRow.addText((text) => this.bindFolderInput(notebookFolderRow, text, "Obsidian default", "notebookFolder"));

    const notebookTemplatesFolderRow = addSettingRow(folders)
      .setName("Notebook templates folder")
      .setDesc("Markdown templates for new entries. Leave blank to use built-in templates only.");
    notebookTemplatesFolderRow.addText((text) => this.bindFolderInput(notebookTemplatesFolderRow, text, "Built-in templates only", "notebookTemplatesFolder"));

    const defaultImportFolderRow = addSettingRow(folders)
      .setName("Default import folder")
      .setDesc("Blank uses the source folder, active note's folder, or vault root.");
    defaultImportFolderRow.addText((text) => this.bindFolderInput(defaultImportFolderRow, text, "Source folder", "defaultImportFolder"));

    const defaultOutputFolderRow = addSettingRow(folders)
      .setName("Default output folder")
      .setDesc("Blank uses the source folder; products from sample notes go to Plasmids.");
    defaultOutputFolderRow.addText((text) => this.bindFolderInput(defaultOutputFolderRow, text, "Source folder", "defaultOutputFolder"));

    const defaultReportFolderRow = addSettingRow(folders)
      .setName("Default report folder")
      .setDesc("Where MolBio reports go.");
    defaultReportFolderRow.addText((text) => this.bindFolderInput(defaultReportFolderRow, text, generatedFolder(this.app, "Reports"), "defaultReportFolder"));

    // ── Display ──────────────────────────────────────────────────────────
    const displayGroup = new SettingGroup(containerEl).setHeading("Display");

    addSettingRow(displayGroup)
      .setName("Theme variant")
      .setDesc("Choose a palette. Monotone and Fresh Tech work in light and dark.")
      .addDropdown((drop) => {
        drop
          .addOption("default", "Default (colorful)")
          .addOption("monotone", "Monotone (grayscale)")
          .addOption("freshtech", "Fresh Tech")
          .setValue(this.plugin.settings.molbioTheme)
          .onChange(async (value: string) => {
            this.plugin.settings.molbioTheme = value as "default" | "monotone" | "freshtech";
            await this.savePreference();
            applyMolbioTheme(value, this.plugin.app.workspace);
          });
      });

    addSettingRow(displayGroup)
      .setName("High contrast overlay")
      .setDesc(`Stronger borders, focus, and selections. ${defaultStateSuffix("highContrastMode")}.`)
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.highContrastMode).onChange(async (value) => {
          this.plugin.settings.highContrastMode = value;
          await this.savePreference();
          applyMolbioHighContrast(value);
        });
      });

    // Each slider keeps a persistent value readout. Obsidian's dynamic
    // tooltip can outlive the Settings pane, so the readout replaces it, and
    // aria-valuetext gives assistive technology the same text with its unit.
    const addDisplaySlider = (
      name: string,
      desc: string,
      cfg: { min: number; max: number; step: number; value: number; unit: string; prefix?: string },
      apply: (value: number) => void,
      group: SettingGroup = displayGroup,
    ): void => {
      const setting = addSettingRow(group).setName(name).setDesc(desc);
      const text = (value: number): string => `${cfg.prefix ?? ""}${value}${cfg.unit}`;
      let readout: HTMLElement;
      setting.addSlider((slider) => {
        slider
          .setLimits(cfg.min, cfg.max, cfg.step)
          .setValue(cfg.value)
          // Update the view on each input event, but debounce storage writes.
          .setInstant(true)
          .onChange((value) => {
            readout.setText(text(value));
            slider.sliderEl.setAttribute("aria-valuetext", text(value));
            apply(value);
            this.scheduleDisplaySliderSettingsSave();
          });
        slider.sliderEl.setAttribute("aria-label", name);
        slider.sliderEl.setAttribute("aria-valuetext", text(cfg.value));
        slider.sliderEl.addEventListener(
          "change",
          () => this.flushDisplaySliderSettingsSave(true),
          { signal: this.displaySliderListeners!.signal },
        );
      });
      readout = setting.controlEl.createSpan({
        cls: "molbio-setting-slider-value",
        text: text(cfg.value),
      });
    };

    addDisplaySlider(
      "Sequence view font size",
      "Linear sequence text size. Default: 12 px.",
      { min: 10, max: 20, step: 1, value: this.plugin.settings.sequenceFontSize, unit: " px" },
      (value) => {
        this.plugin.settings.sequenceFontSize = value;
        applyDisplaySettings(this.plugin.settings);
      },
    );

    addDisplaySlider(
      "MSA / alignment font size",
      "Alignment text size. Default: 13 px.",
      { min: 10, max: 20, step: 1, value: this.plugin.settings.msaFontSize, unit: " px" },
      (value) => {
        this.plugin.settings.msaFontSize = value;
        applyDisplaySettings(this.plugin.settings);
      },
    );

    addDisplaySlider(
      "Alignment chunk size",
      "Bases per wrapped row in pairwise alignments and embedded MSA blocks. Default: 60.",
      { min: 40, max: 120, step: 5, value: this.plugin.settings.alignmentChunkSize, unit: " per row" },
      (value) => {
        this.plugin.settings.alignmentChunkSize = value;
        reapplyAlignmentContainers(value);
      },
    );

    addDisplaySlider(
      "Annotation panel width",
      "Panel to the right of the sequence. Default: 280 px.",
      { min: 180, max: 480, step: 4, value: this.plugin.settings.annotationPanelWidth, unit: " px" },
      (value) => {
        this.plugin.settings.annotationPanelWidth = value;
        // Update currently-open annotation panels live; skip collapsed panels (width === "0").
        document.querySelectorAll<HTMLElement>(".molbio-seq-annotations-panel").forEach((panel) => {
          if (parseInt(panel.style.width ?? "0", 10) > 0) {
            panel.style.width = `${value}px`;
          }
        });
      },
    );

    addSettingRow(displayGroup)
      .setName("Wide-mode data visualizations")
      .setDesc(`Let data views use the full pane. ${defaultStateSuffix("wideDataViz")}.`)
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.wideDataViz)
          .onChange(async (value) => {
            this.plugin.settings.wideDataViz = value;
            await this.savePreference();
            applyDisplaySettings(this.plugin.settings);
          });
      });

    // workflowDockMode has no Settings UI row; the key is retained for saved-settings compatibility.

    addSettingRow(displayGroup)
      .setName("Show feature density heatmap")
      .setDesc(`Show the density ring on plasmid maps. ${defaultStateSuffix("showFeatureHeatmap")}.`)
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showFeatureHeatmap).onChange(async (value) => {
          this.plugin.settings.showFeatureHeatmap = value;
          await this.savePreference();
          // live-apply to all open plasmid views and inline codeblocks immediately.
          for (const leaf of this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_PLASMID)) {
            if (leaf.view instanceof PlasmidView) leaf.view.refreshHeatmap(value);
          }
          (this.plugin.app.workspace as Events).trigger(MOLBIO_HEATMAP_CHANGE_EVENT, value);
        });
      });

    addSettingRow(displayGroup)
      .setName("Show whole-record source feature")
      .setDesc("Draw GenBank source on maps, sequences, and feature lists. Exports keep it.")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showSourceFeature).onChange(async (value) => {
          this.plugin.settings.showSourceFeature = value;
          await this.savePreference();
        });
      });

    addSettingRow(displayGroup)
      .setName("Keep plasmid notes in Live Preview")
      .setDesc("Follow heading links and search results in the Markdown editor.")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.keepPlasmidsInLivePreview).onChange(async (value) => {
          this.plugin.settings.keepPlasmidsInLivePreview = value;
          await this.savePreference();
        });
      });

    addSettingRow(displayGroup)
      .setName("Open plasmids in one Workbench tab")
      .setDesc(`Each plasmid replaces the one shown. ${defaultStateSuffix("openPlasmidsInOneWorkbenchTab")}.`)
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.openPlasmidsInOneWorkbenchTab).onChange(async (value) => {
          this.plugin.settings.openPlasmidsInOneWorkbenchTab = value;
          await this.savePreference();
        });
      });

    addSettingRow(displayGroup)
      .setName("Show diagnostics in status details")
      .setDesc("Engine, worker and bridge state, for troubleshooting.")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showStatusDiagnostics).onChange(async (value) => {
          this.plugin.settings.showStatusDiagnostics = value;
          await this.savePreference();
          for (const leaf of this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_MOLECULAR_WORKBENCH)) {
            if (leaf.view instanceof MolecularWorkbenchView) leaf.view.refreshStatusDetails();
          }
        });
      });

    // ── Cloning & Alignment ──────────────────────────────────────────────
    // Starting values only: every dialog still lets the person pick another.
    const cloningGroup = new SettingGroup(containerEl).setHeading("Cloning and alignment");
    const addChoice = (
      name: string,
      desc: string,
      options: Record<string, string>,
      key: "defaultHostMethylation" | "defaultPolymerasePreset" | "defaultCodonOrganism",
    ): void => {
      addSettingRow(cloningGroup).setName(name).setDesc(desc).addDropdown((drop) => {
        const current = this.plugin.settings[key];
        for (const [id, label] of Object.entries(options)) drop.addOption(id, label);
        if (!(current in options)) drop.addOption(current, current);
        drop.setValue(current).onChange(async (value) => {
          (this.plugin.settings as unknown as Record<string, string>)[key] = value;
          await this.savePreference();
        });
        drop.selectEl.setAttribute("aria-label", name);
      });
    };
    addChoice("Host methylation", "Starting choice for new digests and ligations.", HOST_METHYLATION_OPTIONS, "defaultHostMethylation");
    addChoice("Polymerase", "Starting preset for PCR and primer design.", POLYMERASE_OPTIONS, "defaultPolymerasePreset");
    addChoice("Codon optimization host", "Organism a new codon optimization starts with.", CODON_ORGANISM_OPTIONS, "defaultCodonOrganism");
    addDisplaySlider(
      "Gibson overlap",
      "Overlap between neighboring fragments in new assemblies. Default: 25 bp.",
      { min: 15, max: 60, step: 1, value: this.plugin.settings.defaultGibsonOverlapBp, unit: " bp" },
      (value) => { this.plugin.settings.defaultGibsonOverlapBp = value; },
      cloningGroup,
    );
    addDisplaySlider(
      "Sanger quality trim",
      "Trims bases below this quality from trace ends. Default: Q20.",
      { min: 10, max: 35, step: 1, value: this.plugin.settings.defaultSangerTrimQ, unit: "", prefix: "Q" },
      (value) => { this.plugin.settings.defaultSangerTrimQ = value; },
      cloningGroup,
    );
    const msaProfiles = buildMsaBackendProfiles(this.plugin.settings.moduleConfigs, { vaultRoot: this.plugin.localModuleVaultRoot() }).filter((profile) => profile.enabled);
    const preferredMsa = this.plugin.settings.preferredMsaBackendId;
    addSettingRow(cloningGroup)
      .setName("MSA aligner")
      .setDesc("Used for new alignments. Built-in always works.")
      .addDropdown((drop) => {
        for (const profile of msaProfiles) drop.addOption(profile.id, profile.label);
        drop.setValue(msaProfiles.find((profile) => profile.id === preferredMsa || profile.moduleId === preferredMsa)?.id ?? "builtin").onChange(async (value) => {
          this.plugin.settings.preferredMsaBackendId = value;
          await this.savePreference();
        });
        drop.selectEl.setAttribute("aria-label", "MSA aligner");
      })
      .addButton((btn) => btn.setButtonText("Open module manager…").onClick(async () => {
        const m = await this.plugin.lazyOpen(import("./src/view/module-manager-modal"), "Module manager");
        // Modules added or removed there change this dropdown's choices.
        if (m) this.openThenRedraw(new m.ModuleManagerModal(this.plugin.app, this.plugin));
      }));

    // ── Libraries ────────────────────────────────────────────────────────
    // User-curated vault data. Module Manager lives under Advanced.
    const libraries = new SettingGroup(containerEl).setHeading("Libraries");

    addSettingRow(libraries)
      .setName("Feature library")
      .setDesc("Built-in and custom auto-annotation signatures: name, color, sequence pattern.")
      .addButton((btn) => {
        btn.setButtonText("Manage feature library…").onClick(async () => {
          const m = await this.plugin.lazyOpen(import("./src/view/feature-library-modal"), "Feature library");
          if (!m) return;
          new m.FeatureLibraryModal(this.plugin.app, this.plugin, { mode: "both" }).open();
        });
      });

    // The enzyme library opens on its own, so it works with no plasmid open.
    addSettingRow(libraries)
      .setName("Enzyme sets")
      .setDesc(
        `${this.plugin.settings.savedEnzymeSets.length} saved ${this.plugin.settings.savedEnzymeSets.length === 1 ? "set" : "sets"}. Manage them in the enzyme library.`,
      )
      .addButton((btn) => {
        btn.setButtonText("Manage enzymes and sets…").onClick(async () => {
          const m = await this.plugin.lazyOpen(import("./src/view/digest-modal"), "Enzyme library");
          // Sets saved or deleted there change the count in this row.
          if (m) this.openThenRedraw(new m.EnzymeLibraryModal(this.plugin.app, this.plugin));
        });
      });

    const customEnzymeReviewCount = this.plugin.settings.customRestrictionEnzymeReviewQueue.length;
    if (customEnzymeReviewCount > 0) {
      addSettingRow(libraries)
        .setName("Custom enzymes need review")
        .setDesc(
          customEnzymeReviewCount === 1
            ? "1 custom enzyme is off: its cut sites are incomplete or invalid. Re-create it in Digest. Exports keep the old definition until then."
            : `${customEnzymeReviewCount} custom enzymes are off: their cut sites are incomplete or invalid. Re-create them in Digest. Exports keep the old definitions until then.`,
        )
        .addButton((btn) => {
          btn.setButtonText("Open digest…").onClick(() => {
            const ran = (this.plugin.app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } })
              .commands?.executeCommandById?.("molbio:simulate-digest");
            if (!ran) notify.warn("Open a plasmid note and run Digest to repair custom enzyme definitions.");
          });
        });
    }

    // ── Privacy ──────────────────────────────────────────────────────────
    // Surface the BLAST "don't ask again" preference so users who
    // checked the box in the modal can re-enable the prompt without hunting
    // for a localStorage key. This is the only network-sending action in
    // the plugin that requires consent, so a single toggle is sufficient.
    const privacy = new SettingGroup(containerEl).setHeading("Privacy");

    addSettingRow(privacy)
      .setName("Always ask before sending sequence to NCBI BLAST")
      .setDesc(
        "Show the BLAST consent prompt every time.",
      )
      .addToggle((toggle) => {
        // Inverse polarity: the stored flag is `blastSkipPrivacyPrompt`, but
        // users expect the toggle to read positively ("Always ask"). When the
        // toggle is ON, we are NOT skipping the prompt.
        toggle
          .setValue(!this.plugin.settings.blastSkipPrivacyPrompt)
          .onChange((alwaysAsk) => {
            if (!writeDevicePreference(this.app, "blast-skip-privacy", alwaysAsk ? "0" : "1")) {
              toggle.setValue(!this.plugin.settings.blastSkipPrivacyPrompt);
              notify.warn("Could not save the privacy prompt preference on this device.");
              return;
            }
            this.plugin.settings.blastSkipPrivacyPrompt = !alwaysAsk;
          });
      });

    // Full disclosure of the other features that touch
    // third-party servers. The BLAST toggle above only governs the BLAST
    // consent prompt — these other actions never prompt because they're
    // explicit user clicks (NCBI fetch, Addgene paste, structure lookup),
    // but users deserve to know they're network-touching.
    addSettingRow(privacy)
      .setName("Other network actions")
      .setDesc("NCBI fetch, Addgene import, and structure lookup connect only when clicked. Full list in the README.");

    // Team memory's one entry in Settings. The dialog holds its options; nothing here leaves the computer.
    addSettingRow(privacy)
      .setName("Team memory")
      .setDesc("Write redacted pages to a folder outside this vault.")
      .addButton((button) => button.setButtonText("Open…").onClick(() => { void this.plugin.openTeamMemoryModal(); }));

    // ── Layout ───────────────────────────────────────────────────────────
    this.layoutSection = addSettingsDisclosure(containerEl, {
      heading: "Layout",
      name: "Customize layout",
      desc: "Show, hide, and order sections, tabs, panels, ribbon icons, and commands.",
      open: this.layoutOpen,
      onToggle: (open) => { this.layoutOpen = open; this.plugin.settings.layoutSettingsOpen = open; void this.savePreference(); },
      render: (layoutEl) => this.renderLayoutSettings(layoutEl),
    });

    // ── Advanced ─────────────────────────────────────────────────────────
    this.advancedSection = addSettingsDisclosure(containerEl, {
      heading: "Advanced",
      name: "Advanced settings",
      desc: "HTTP bridge, external tools, performance, backup, and reset.",
      open: this.advancedOpen,
      onToggle: (open) => { this.advancedOpen = open; this.plugin.settings.agentAccessSettingsOpen = open; void this.savePreference(); },
      render: (advancedEl) => this.renderAdvancedSettings(advancedEl),
    });

    // ── About ────────────────────────────────────────────────────────────
    // Progressive disclosure: last, so people who scroll for a
    // setting see settings first; version and docs are reference info.
    const about = new SettingGroup(containerEl).setHeading("About");

    addSettingRow(about)
      .setName("Version")
      .setDesc(this.plugin.manifest.version);

    addSettingRow(about)
      .setName("Documentation")
      .addButton((btn) => {
        btn
          .setButtonText("Open repo")
          .onClick(() => {
            window.open("https://github.com/jvogan/obsidian-molbio", "_blank");
          });
      });

    // A button that opens the GitHub Releases page in the system browser so
    // users can read recent changes. Falls back gracefully if window.open is
    // blocked because the URL is stable.
    addSettingRow(about)
      .setName("What's new")
      .setDesc("See recent changes in the GitHub release notes.")
      .addButton((btn) =>
        btn.setButtonText("View release notes").onClick(() => {
          window.open("https://github.com/jvogan/obsidian-molbio/releases", "_blank");
        }),
      );
  }

  /** Section and tab order and visibility, plus the ribbon and command palette. */
  private renderLayoutSettings(layoutEl: HTMLElement): void {
    const addLayoutGroup = (
      title: string,
      key: keyof MolBioSettings["layout"],
      tabs: readonly { id: string; label: string }[],
    ): void => {
      const group = layoutEl.createDiv({ cls: "molbio-settings-layout-list" });
      const defaults = tabs.map((tab) => tab.id);
      const labels = new Map(tabs.map((tab) => [tab.id, tab.label]));
      const persist = (): void => {
        void this.plugin.saveSettings().then(() => {
          document.dispatchEvent(new Event(LAYOUT_PREFS_CHANGED_EVENT));
        }).catch((error: unknown) => notify.error("Save layout settings", error));
      };
      // A change rebuilds the list, so focus returns to the control the
      // person used (or its row's other arrow once that one is disabled).
      const render = (focusKeys: readonly string[] = []): void => {
        const savedScrollTop = this.containerEl.scrollTop;
        group.empty();
        const prefs = this.plugin.settings.layout[key];
        const ordered = applyLayoutPrefs(defaults, { order: prefs.order, hidden: [] });
        const visible = new Set(ordered.filter((id) => !prefs.hidden.includes(id)));
        const visibleCount = visible.size;
        const isDefault = visibleCount === ordered.length && ordered.every((id, index) => id === defaults[index]);
        const list = new SettingGroup(group)
          .setHeading(title)
          .addClass("mod-list")
          .addExtraButton((button) => {
            button.setIcon("rotate-ccw").setTooltip(`Restore default ${title}`)
              .setDisabled(isDefault)
              .onClick(() => {
                const listed = new Set(defaults);
                this.plugin.settings.layout[key] = {
                  order: prefs.order.some((id) => !listed.has(id)) ? mergeLayoutOrder(prefs.order, defaults) : [],
                  hidden: prefs.hidden.filter((id) => !listed.has(id)),
                };
                render(defaults.length > 0 ? [`${defaults[0]}:show`] : []);
                persist();
              });
            if (isDefault) button.extraSettingsEl.setAttribute("aria-disabled", "true");
            button.extraSettingsEl.tabIndex = isDefault ? -1 : 0;
          });
        ordered.forEach((id, index) => {
          const label = labels.get(id) ?? id;
          const setting = addSettingRow(list).setName(label);
          setting.addToggle((toggle) => {
            toggle.setValue(visible.has(id))
              .setDisabled(visibleCount === 1 && visible.has(id))
              .onChange((shown) => {
                prefs.hidden = shown ? prefs.hidden.filter((entry) => entry !== id) : [...prefs.hidden, id];
                render([`${id}:show`]);
                persist();
              });
            toggle.toggleEl.setAttribute("aria-label", `Show ${label}`);
            toggle.toggleEl.dataset.molbioLayoutControl = `${id}:show`;
          });
          for (const [delta, icon, tooltip, direction] of [[-1, "arrow-up", "Move up", "up"], [1, "arrow-down", "Move down", "down"]] as const) {
            const disabled = index + delta < 0 || index + delta >= ordered.length;
            setting.addExtraButton((button) => {
              button.setIcon(icon).setTooltip(tooltip)
                .setDisabled(disabled)
                .onClick(() => {
                  const next = [...ordered];
                  [next[index], next[index + delta]] = [next[index + delta], next[index]];
                  prefs.order = mergeLayoutOrder(prefs.order, next);
                  render([`${id}:${direction}`, `${id}:${direction === "up" ? "down" : "up"}`]);
                  persist();
                });
              button.extraSettingsEl.setAttribute("aria-label", `Move ${label} ${direction}`);
              // Obsidian drops a disabled button from the tab order; say so to
              // assistive tech too.
              if (disabled) button.extraSettingsEl.setAttribute("aria-disabled", "true");
              button.extraSettingsEl.tabIndex = disabled ? -1 : 0;
              button.extraSettingsEl.dataset.molbioLayoutControl = `${id}:${direction}`;
            });
          }
        });
        const controls = Array.from(group.querySelectorAll<HTMLElement>("[data-molbio-layout-control]"));
        const focusKey = focusKeys.find((candidate) =>
          controls.some((control) => control.dataset.molbioLayoutControl === candidate && !control.hasClass("is-disabled")));
        controls.find((control) => control.dataset.molbioLayoutControl === focusKey)?.focus({ preventScroll: true });
        this.containerEl.scrollTop = savedScrollTop;
      };
      render();
    };
    addLayoutGroup("Home sections", "homeSections", [
      ...BUILT_IN_HOME_SECTIONS.map(({ id, title }) => ({ id, label: title })),
      ...extensionHomeSections().map(({ id, title }) => ({ id, label: title })),
    ]);
    addLayoutGroup("Notebook tabs", "notebookTabs", NOTEBOOK_TAB_LAYOUT);
    addLayoutGroup("Workbench tabs", "workbenchTabs", WORKBENCH_TAB_LAYOUT);
    addLayoutGroup("Workbench side panels", "rightRailPanels", MOLECULAR_WORKBENCH_RAIL_TABS);

    // ── Ribbon and command palette ────────────────────────────────────────
    // these reveal additional power-user surfaces (extra ribbon icons +
    // ~22 gated palette commands), so they stay out of the basic Display
    // group a first-run user scans.
    const ribbon = new SettingGroup(layoutEl).setHeading("Ribbon and command palette");

    addSettingRow(ribbon)
      .setName("Show advanced ribbon icons")
      .setDesc(
        `Adds Library, Notebook, Module Manager, and Index Health icons. Reload to apply. ${defaultStateSuffix("showAdvancedRibbonIcons")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showAdvancedRibbonIcons).onChange(async (value) => {
          this.plugin.settings.showAdvancedRibbonIcons = value;
          await this.savePreference();
          notify.warn("Reload Obsidian to update ribbon icons.");
        });
      });

    addSettingRow(ribbon)
      .setName("Show all commands in the command palette")
      .setDesc(
        `Adds record creators, admin views, and graph tools. ${defaultStateSuffix("showAdvancedCommands")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showAdvancedCommands).onChange(async (value) => {
          this.plugin.settings.showAdvancedCommands = value;
          await this.savePreference();
        });
      });
  }

  /** Integrations, performance, backup and reset, and developer settings. */
  private renderAdvancedSettings(advancedEl: HTMLElement): void {
    // ── HTTP bridge ──────────────────────────────────────────────────────
    const bridge = new SettingGroup(advancedEl).setHeading("HTTP bridge");
    this.bridgeStatusUpdate = undefined;

    // Choose a vault-specific port before starting the bridge.
    const httpPortDescription = "Default: 7474.";
    const httpPortSetting = addSettingRow(bridge)
      .setName("HTTP bridge port")
      .setDesc(httpPortDescription);
    httpPortSetting.descEl.id = "molbio-http-bridge-port-description";
    httpPortSetting.descEl.setAttribute("aria-live", "polite");
    httpPortSetting.addText((text) => {
      // Applies the typed port on change (leaving the field, Enter), on hide() and before a redraw;
      // it is stored only while the field holds a typed port, so a reset or import is not undone.
      const displayedPort = () => this.pendingPort?.port ?? this.plugin.settings.httpBridgePort;
      this.portInput = text.inputEl;
      const commit = async () => {
        this.bridgePortApply = undefined;
        const port = Number(text.inputEl.value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === displayedPort()) return;

        const edit = { port };
        this.pendingPort = edit;
        try {
          await this.plugin.saveBridgePort(port);
        } catch (error) {
          if (this.pendingPort !== edit) return;
          notify.error("Save HTTP bridge port", error);
          // A redraw can replace the field during a write. Leave newer typing alone.
          if (this.portInput && !this.bridgePortApply) this.portInput.value = String(this.plugin.settings.httpBridgePort);
        }
        if (this.pendingPort !== edit) return;
        this.pendingPort = undefined;
        // If the last edit failed, an earlier edit may still have committed.
        const saved = this.plugin.settings.httpBridgePort;
        const current = () => !this.pendingPort && this.plugin.settings.httpBridgeEnabled && this.plugin.settings.httpBridgePort === saved;
        if (!current()) return;
        const bridge = await this.plugin.ensureBridge();
        if (!current() || (bridge.isRunning() && bridge.lastListeningPort === saved)) return;
        const oldPort = bridge.lastListeningPort;
        await bridge.stop();
        if (!current()) return;
        await bridge.start(saved);
        if (current() && bridge.isRunning() && oldPort !== undefined && oldPort !== saved) {
          notify.ok(`MolBio HTTP bridge moved from port ${oldPort} to ${saved}.`);
        }
      };
      const apply = () => {
        const task = commit().catch((error: unknown) => { notify.error("Update HTTP bridge", error); })
          .finally(() => {
            if (this.portTask === task) this.portTask = undefined;
            this.plugin.refreshBridgeStatus();
            this.bridgeStatusUpdate?.();
          });
        this.portTask = task;
        return task;
      };
      text
        .setPlaceholder("7474")
        .setValue(String(displayedPort()))
        .onChange((raw) => {
          this.bridgePortApply = apply;
          const inputEl = text.inputEl;
          inputEl.removeClass("mod-error");
          inputEl.removeAttribute("aria-invalid");
          httpPortSetting.settingEl.removeClass("molbio-setting-has-error");
          httpPortSetting.setDesc(httpPortDescription);
          const n = Number(raw);
          // Reject out-of-range values with explicit user feedback so silent
          // rejection doesn't leave the user wondering why their port "stuck".
          if (!Number.isInteger(n) || n < 1024 || n > 65535) {
            inputEl.addClass("mod-error");
            inputEl.setAttribute("aria-invalid", "true");
            httpPortSetting.settingEl.addClass("molbio-setting-has-error");
            httpPortSetting.setDesc("Enter a port from 1024 to 65535.");
            return;
          }
        });
      text.inputEl.addEventListener("change", () => { void apply(); });
      // Configure as a numeric input with explicit range so the browser shows
      // the spinner + native validation tooltip on out-of-range values.
      text.inputEl.type = "number";
      text.inputEl.min = "1024";
      text.inputEl.max = "65535";
      text.inputEl.step = "1";
      text.inputEl.name = "molbio-http-bridge-port";
      text.inputEl.autocomplete = "off";
      text.inputEl.inputMode = "numeric";
      text.inputEl.setAttribute("aria-describedby", httpPortSetting.descEl.id);
    });

    let addAuthButton: (() => void) | undefined;
    const refreshAccess: Array<() => void> = [];
    const accessToggle = (key: keyof BridgeAccess) => (toggle: import("obsidian").ToggleComponent) => {
      const refresh = () => {
        toggle.setValue(this.plugin.settings[key]);
        toggle.setDisabled(key !== "httpBridgeEnabled" && !this.plugin.settings.httpBridgeEnabled);
      };
      refreshAccess.push(refresh);
      refresh();
      toggle.onChange(async (value) => {
        try {
          if (key === "httpBridgeEnabled") {
            const intent = {};
            this.accessIntent = intent;
            if (value && (this.bridgePortApply || this.portTask)) {
              const session = this.plugin.bridgeAccessSession;
              const requested = Number(this.portInput?.value);
              await (this.bridgePortApply?.() ?? this.portTask);
              if (intent !== this.accessIntent || session !== this.plugin.bridgeAccessSession
                || requested !== this.plugin.settings.httpBridgePort || this.pendingPort) return;
            }
          }
          const pending = this.plugin.setBridgeAccess(key, value);
          for (const update of refreshAccess) update();
          await pending;
          if (key === "httpBridgeEnabled") {
            await this.bridgePortApply?.();
            if (this.plugin.settings.httpBridgeEnabled) addAuthButton?.();
          }
        } catch (error) {
          notify.error("Update HTTP bridge access", error);
        } finally {
          for (const update of refreshAccess) update();
          this.bridgeStatusUpdate?.();
          this.plugin.refreshBridgeStatus();
        }
      });
    };
    addSettingRow(bridge)
      .setName("Enable HTTP bridge")
      .setDesc("Let authenticated local agents read this vault on this device. Turning it off clears the permissions below.")
      .addToggle(accessToggle("httpBridgeEnabled"));

    // The status row exists from the start and shows only while the bridge is
    // on, so switching it on or off updates the row without redrawing the tab.
    // It names the actual state and URL so people (and agents) can verify the
    // bridge is listening without opening the developer console.
    const bridgeUrl = () => `http://127.0.0.1:${(this.plugin.httpBridge?.isRunning?.() && this.plugin.httpBridge.lastListeningPort)
      || (this.plugin.settings.httpBridgePort ?? 7474)}`;
    const authTokenPath = () => this.plugin.httpBridge?.getAuthTokenFilePath?.() ?? null;
    const copyText = async (getText: () => string | null, ok: string, failed: string) => {
      try {
        const text = getText();
        if (!text) throw new Error(failed);
        await navigator.clipboard.writeText(text);
        notify.ok(ok);
      } catch {
        notify.warn(failed);
      }
    };
    const bridgeStatusSetting = addSettingRow(bridge)
      .setName("Bridge status")
      .addButton((btn) =>
        btn.setButtonText("Copy URL").onClick(() => copyText(bridgeUrl, "Bridge URL copied.", "Could not copy URL to clipboard.")),
      );
    bridgeStatusSetting.settingEl.addClass("molbio-bridge-status-setting");
    // The credential path is known once the bridge has started, so the button
    // is added only when it exists: now, or when the bridge is switched on.
    let authButtonAdded = false;
    addAuthButton = () => {
      if (authButtonAdded || !authTokenPath()) return;
      authButtonAdded = true;
      bridgeStatusSetting.addButton((btn) =>
        btn.setButtonText("Copy auth path").onClick(() => copyText(authTokenPath, "Bridge authentication path copied.", "Could not copy the authentication path.")),
      );
    };
    addAuthButton();
    this.bridgeStatusUpdate = () => {
      const enabled = this.plugin.settings.httpBridgeEnabled;
      const active = this.plugin.httpBridge?.isRunning?.();
      bridgeStatusSetting.settingEl.style.display = enabled || active ? "" : "none";
      if (!enabled) {
        if (active) bridgeStatusSetting.setDesc(`Still listening on ${bridgeUrl()}. Check that the bridge stops before leaving Settings.`);
        return;
      }
      const bridgeError = this.plugin.httpBridge?.lastStartError ?? null;
      bridgeStatusSetting.setDesc(this.plugin.httpBridge?.isRunning?.()
        ? `Listening on ${bridgeUrl()}. Authentication file: ${authTokenPath() ?? "not ready"}.`
        : bridgeError
          // each line names what to do here, not the developer console.
          ? `Not running: ${bridgeError}. Change the port, or turn the bridge off.`
          : "Not running. Change the port, or turn the bridge off and on again.");
    };
    this.bridgeStatusUpdate();

    addSettingRow(bridge)
      .setName("Allow write access via HTTP bridge")
      .setDesc(`Let agents change notes and run your approved external aligner. Connected services may also receive requests. ${defaultStateSuffix("httpBridgeAllowWrites")}.`)
      .addToggle(accessToggle("httpBridgeAllowWrites"));

    addSettingRow(bridge)
      .setName("Allow local module runs via HTTP bridge")
      .setDesc(`Let agents run approved programs with your file and network access, even when bridge writes and fetches are off. ${defaultStateSuffix("httpBridgeAllowLocalModuleRuns")}.`)
      .addToggle(accessToggle("httpBridgeAllowLocalModuleRuns"));

    addSettingRow(bridge)
      .setName("Allow outbound network fetches via HTTP bridge")
      .setDesc(`Let local agents fetch UniProt, AlphaFold, and RCSB data. ${defaultStateSuffix("httpBridgeAllowNetwork")}.`)
      .addToggle(accessToggle("httpBridgeAllowNetwork"));

    // The Operations List modal is reachable from Settings as well as the
    // (advanced-only) palette command. It sits in the HTTP bridge section
    // because that's where the user is most likely to want to know what
    // operations are actually exposed.
    // The row is named for what a new user comes here to do; Set up agent access lands on this row.
    this.connectAgentRow = addSettingRow(bridge)
      .setName("Connect an agent")
      .setDesc(
        "Browse agent operations and copy their setup.",
      )
      .addButton((btn) =>
        btn.setButtonText("Open operations list…").onClick(() => {
          void (async () => {
            const mod = await this.plugin.lazyOpen(import("./src/view/operations-list-modal"), "Operations list");
            if (!mod) return;
            this.openThenRedraw(new mod.OperationsListModal(this.plugin.app, this.plugin.operationsListModalHost()));
          })();
        }),
      );

    // ── External tools ───────────────────────────────────────────────────
    // Trusted local modules (MSA backends, report generators,
    // analysis pipelines) run arbitrary local binaries and need deliberate
    // configuration, so they sit with the other external-process settings.
    const tools = new SettingGroup(advancedEl).setHeading("External tools");

    // no "0 trusted modules"; with none, the line says only what the manager adds.
    const moduleCount = this.plugin.settings.moduleConfigs.length;
    addSettingRow(tools)
      .setName("MolBio modules")
      .setDesc(
        `${moduleCount === 0 ? "" : moduleCount === 1 ? "1 trusted module. " : `${moduleCount} trusted modules. `}Add MSA, report, and analysis commands.`,
      )
      .addButton((btn) => {
        btn.setButtonText("Open module manager…").onClick(async () => {
          const m = await this.plugin.lazyOpen(import("./src/view/module-manager-modal"), "Module manager");
          if (m) this.openThenRedraw(new m.ModuleManagerModal(this.plugin.app, this.plugin));
        });
      });

    // The ChimeraX REST port is not gated behind `httpBridgeEnabled`: it is
    // consumed directly by `src/view/structure-modal.ts` (its `probeChimeraX` + `openInChimeraX`
    // calls), not the HTTP bridge. The bridge's `setChimeraXPort()` is just
    // a passive notifier used by the optional chain below.
    const chimeraXPortDescription = "Default: 8000.";
    const chimeraXPortSetting = addSettingRow(tools)
      .setName("ChimeraX REST server port")
      .setDesc(chimeraXPortDescription);
    chimeraXPortSetting.descEl.id = "molbio-chimerax-port-description";
    chimeraXPortSetting.descEl.setAttribute("aria-live", "polite");
    chimeraXPortSetting.addText((text) => {
      text
        .setPlaceholder("8000")
        .setValue(String(this.plugin.settings.chimeraXPort))
        .onChange(async (raw) => {
          const inputEl = text.inputEl;
          inputEl.removeClass("mod-error");
          inputEl.removeAttribute("aria-invalid");
          chimeraXPortSetting.settingEl.removeClass("molbio-setting-has-error");
          chimeraXPortSetting.setDesc(chimeraXPortDescription);
          const n = Number(raw);
          if (!Number.isInteger(n) || n < 1024 || n > 65535) {
            inputEl.addClass("mod-error");
            inputEl.setAttribute("aria-invalid", "true");
            chimeraXPortSetting.settingEl.addClass("molbio-setting-has-error");
            chimeraXPortSetting.setDesc("Enter a port from 1024 to 65535.");
            return;
          }
          if (n === this.plugin.settings.chimeraXPort) return;
          this.plugin.settings.chimeraXPort = n;
          await this.savePreference();
          this.plugin.httpBridge?.setChimeraXPort(n);
        });
      text.inputEl.type = "number";
      text.inputEl.min = "1024";
      text.inputEl.max = "65535";
      text.inputEl.step = "1";
      text.inputEl.name = "molbio-chimerax-port";
      text.inputEl.autocomplete = "off";
      text.inputEl.inputMode = "numeric";
      text.inputEl.setAttribute("aria-describedby", chimeraXPortSetting.descEl.id);
    });

    // Deprecated: Module Manager runs Clustal Omega, MUSCLE and others per run.
    // A person who never set this up sees one notice row; the toggle and its
    // path and type fields appear only if it is already on, or on request, and
    // switching it on or off shows or hides them without redrawing the tab.
    const saveAligner = (): boolean => {
      if (writeExternalAlignerPreferences(this.app, this.plugin.settings)) return true;
      Object.assign(this.plugin.settings, readExternalAlignerPreferences(this.app));
      notify.warn("Could not save the external program preferences on this device.");
      return false;
    };
    const renderLegacyAligner = (): HTMLElement => {
      const detailRows: Setting[] = [];
      let syncEnabled: () => void;
      const enabledRow = addSettingRow(tools)
        .setName("Legacy external aligner")
        .setDesc(`Runs Clustal Omega or MUSCLE from a binary path for the bridge. Module Manager is the preferred route. ${defaultStateSuffix("externalAlignerEnabled")}.`)
        .addToggle((toggle) => {
          syncEnabled = () => {
            const value = this.plugin.settings.externalAlignerEnabled;
            toggle.setValue(value);
            for (const row of detailRows) row.settingEl.toggle(value);
          };
          toggle.setValue(this.plugin.settings.externalAlignerEnabled).onChange((value) => {
            this.plugin.settings.externalAlignerEnabled = value;
            saveAligner();
            syncEnabled();
          });
        });
      detailRows.push(addSettingRow(tools)
        .setName("External aligner binary path")
        .setDesc("Absolute path, for example /usr/local/bin/clustalo.")
        .addText((text) => {
          // Warn if the path does not exist, but only after typing stops.
          const owner = text.inputEl.ownerDocument.defaultView ?? window;
          let validateTimer: number | null = null;
          text
            .setPlaceholder("/usr/local/bin/clustalo")
            .setValue(this.plugin.settings.externalAlignerBinary)
            .onChange((value) => {
              this.plugin.settings.externalAlignerBinary = value;
              if (!saveAligner()) {
                text.setValue(this.plugin.settings.externalAlignerBinary);
                syncEnabled();
                return;
              }
              if (validateTimer !== null) owner.clearTimeout(validateTimer);
              if (!value.trim()) return;
              validateTimer = owner.setTimeout(() => {
                validateTimer = null;
                void stat(value).catch(() => {
                  if (this.plugin.settings.externalAlignerBinary === value) notify.warn(`Aligner binary not found: ${value}`);
                });
              }, 800);
            });
        }));
      detailRows.push(addSettingRow(tools)
        .setName("External aligner type")
        .setDesc("Which aligner the binary path runs.")
        .addDropdown((dropdown: DropdownComponent) => {
          dropdown
            .addOption("clustalo", "Clustal Omega (clustalo)")
            .addOption("muscle", "MUSCLE")
            .setValue(this.plugin.settings.externalAlignerType)
            .onChange((value) => {
              this.plugin.settings.externalAlignerType = value as "clustalo" | "muscle";
              if (!saveAligner()) {
                dropdown.setValue(this.plugin.settings.externalAlignerType);
                syncEnabled();
              }
            });
        }));
      for (const row of detailRows) row.settingEl.toggle(this.plugin.settings.externalAlignerEnabled);
      return enabledRow.settingEl;
    };
    if (this.plugin.settings.externalAlignerEnabled) {
      renderLegacyAligner();
    } else {
      const notice = addSettingRow(tools)
        .setName("Legacy external aligner")
        .setDesc("Add Clustal Omega or MUSCLE as a MolBio module in Module Manager instead.");
      notice.addButton((btn) => btn.setButtonText("Set up anyway").onClick(() => {
        notice.settingEl.remove();
        const firstRowEl = renderLegacyAligner();
        firstRowEl.querySelector<HTMLElement>(".checkbox-container, input, button")?.focus({ preventScroll: true });
      }));
    }

    // ── Performance ──────────────────────────────────────────────────────
    const performanceGroup = new SettingGroup(advancedEl).setHeading("Performance");

    addSettingRow(performanceGroup)
      .setName("Use WASM restriction engine")
      .setDesc(
        `Faster restriction scans. ${defaultStateSuffix("useWasmRestriction")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useWasmRestriction).onChange(async (value) => {
          this.plugin.settings.useWasmRestriction = value;
          clearRestrictionSiteCache();
          await this.savePreference();
        });
      });

    addSettingRow(performanceGroup)
      .setName("Use WASM ORF finder")
      .setDesc(
        `Faster ORF detection. ${defaultStateSuffix("useWasmOrfFinder")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useWasmOrfFinder).onChange(async (value) => {
          this.plugin.settings.useWasmOrfFinder = value;
          await this.savePreference();
        });
      });

    // Apply timing stays inline with each toggle so routine settings changes
    // do not generate transient notices.
    addSettingRow(performanceGroup)
      .setName("Use worker for map layout")
      .setDesc(
        `Lays out linear maps in the background. Reopen plasmid views to apply. ${defaultStateSuffix("useWorkerLayout")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useWorkerLayout).onChange(async (value) => {
          this.plugin.settings.useWorkerLayout = value;
          await this.savePreference();
        });
      });

    addSettingRow(performanceGroup)
      .setName("Use worker for auto-annotation")
      .setDesc(
        `Annotates in the background from the next scan. ${defaultStateSuffix("useAutoAnnotateWorker")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useAutoAnnotateWorker).onChange(async (value) => {
          this.plugin.settings.useAutoAnnotateWorker = value;
          await this.savePreference();
        });
      });

    addSettingRow(performanceGroup)
      .setName("Use worker for file parsing")
      .setDesc(
        `Reads GenBank and FASTA in the background. Reload to apply. ${defaultStateSuffix("useParserWorker")}.`,
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useParserWorker).onChange(async (value) => {
          this.plugin.settings.useParserWorker = value;
          await this.savePreference();
        });
      });

    // ── Backup and reset ─────────────────────────────────────────────────
    const backup = new SettingGroup(advancedEl).setHeading("Backup and reset");

    addSettingRow(backup)
      .setName("Settings bundle")
      .setDesc("Review custom libraries before sharing an export. Import turns bridge access off.")
      .addButton((btn) => {
        btn.setButtonText("Export bundle").onClick(() => {
          void this.plugin.exportSettingsBundle().catch((err) => notify.error("Export MolBio settings bundle", err));
        });
      })
      .addButton((btn) => {
        btn.setButtonText("Import bundle…").onClick(() => {
          new SettingsBundleImportModal(this.plugin, () => {
            const top = this.containerEl.scrollTop;
            this.display();
            this.containerEl.scrollTop = top;
          }).open();
        });
      });

    // Single global reset for users who tweaked dev/perf flags or font sizes
    // and want to return to the shipped defaults without hunting through the
    // tab. BLAST consent is intentionally preserved (privacy: a reset shouldn't
    // re-prompt for network sends the user already declined).
    addSettingRow(backup)
      .setName("Reset MolBio settings")
      .setDesc(
        "Restores defaults and clears saved layout positions. Keeps custom libraries and consent choices.",
      )
      .addButton((btn) => {
        btn
          .setButtonText("Reset to defaults…")
          .setWarning()
          .onClick(() => {
            new ResetSettingsConfirmModal(this.plugin, () => {
              const top = this.containerEl.scrollTop;
              this.display();
              this.containerEl.scrollTop = top;
            }).open();
          });
      });

    // ── Developer ────────────────────────────────────────────────────────
    // Hidden until "Show developer settings" is on. The toggle is view state
    // for this session, not a saved setting.
    const developer = new SettingGroup(advancedEl).setHeading("Developer");
    const developerRows: Setting[] = [];

    addSettingRow(developer)
      .setName("Show developer settings")
      .setDesc("Experimental renderers and notes for plugin developers.")
      .addToggle((toggle) => {
        toggle.setValue(this.showDeveloperSettings).onChange((value) => {
          this.showDeveloperSettings = value;
          for (const row of developerRows) row.settingEl.toggle(value);
        });
      });

    developerRows.push(addSettingRow(developer)
      .setName("Canvas renderer")
      .setDesc(
        "Draws long sequences faster. Reopen the view to apply.",
      )
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.useCanvasRenderer).onChange(async (value) => {
          this.plugin.settings.useCanvasRenderer = value;
          await this.savePreference();
        });
      }));

    developerRows.push(addSettingRow(developer)
      .setName("Plugin operations")
      .setDesc("Other plugins can add operations through the plugin API."));

    for (const row of developerRows) row.settingEl.toggle(this.showDeveloperSettings);
  }
}

class SettingsBundleImportModal extends Modal {
  private textAreaEl: HTMLTextAreaElement | null = null;
  private statusEl: HTMLElement | null = null;

  constructor(
    private readonly plugin: MolBioPlugin,
    private readonly onImport?: () => void,
  ) {
    super(plugin.app);
    this.containerEl.addClass("molbio-dialog-layer");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText("Import MolBio settings bundle"); // a titled dialog gets its close button on Obsidian 1.15
    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Paste a MolBio settings bundle or raw molbio data.json. Import turns the bridge off. Imported programs require review.",
    });

    const activeFile = this.plugin.app.workspace.getActiveFile();
    const loadRow = contentEl.createDiv({ cls: "modal-button-container" });
    const loadActiveBtn = loadRow.createEl("button", { text: "Load active file" });
    const loadActiveFile = async () => {
      if (!activeFile) {
        notify.warn("No active file to load.");
        return;
      }
      try {
        const text = await this.plugin.app.vault.read(activeFile);
        if (this.textAreaEl) this.textAreaEl.value = text;
        this.setStatus(`Loaded ${activeFile.path}.`);
      } catch (err) {
        notify.error("Load active settings file", err);
      }
    };
    loadActiveBtn.addEventListener("click", () => { void loadActiveFile(); });

    this.textAreaEl = contentEl.createEl("textarea", {
      cls: "molbio-import-textarea",
      attr: {
        "aria-label": "MolBio settings bundle JSON",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    this.textAreaEl.placeholder = "{\n  \"kind\": \"molbio.settings-bundle\",\n  \"schemaVersion\": 1,\n  \"settings\": { \"…\": \"…\" }\n}";

    this.statusEl = contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "This replaces current MolBio settings after validation.",
    });

    const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
    const cancelBtn = buttonRow.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());
    const importBtn = buttonRow.createEl("button", {
      text: "Import settings",
      cls: "mod-cta",
    });
    const importBundle = async () => {
      if (importBtn.disabled) return;
      const text = this.textAreaEl?.value.trim() ?? "";
      if (!text) {
        notify.warn("Paste a settings bundle first.");
        return;
      }
      importBtn.disabled = cancelBtn.disabled = true;
      try {
        const result = await this.plugin.importSettingsBundleText(text);
        const warningCount = result.warnings.length;
        const warningSuffix = warningCount > 0
          ? ` ${warningCount} import warning${warningCount === 1 ? "" : "s"} applied.`
          : "";
        notify.ok(`MolBio settings imported from ${result.source}.${warningSuffix}`);
        this.close();
        this.onImport?.();
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : String(err));
        notify.error("Import MolBio settings bundle", err);
      } finally {
        importBtn.disabled = cancelBtn.disabled = false;
      }
    };
    importBtn.addEventListener("click", () => { void importBundle(); });

    this.textAreaEl.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private setStatus(text: string): void {
    if (this.statusEl) this.statusEl.setText(text);
  }
}

/**
 * Confirm modal for "Reset MolBio settings". Lists exactly what will be reset
 * and what will be preserved so the user can make an informed choice. On
 * confirm, refreshes the tab after the new settings have been saved.
 */
class ResetSettingsConfirmModal extends Modal {
  private readonly plugin: MolBioPlugin;
  private readonly onReset: () => void;

  constructor(plugin: MolBioPlugin, onReset: () => void) {
    super(plugin.app);
    this.containerEl.addClass("molbio-dialog-layer");
    this.plugin = plugin;
    this.onReset = onReset;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Reset MolBio settings?" });

    contentEl.createEl("p", {
      text: "Resets display, performance, access, theme, and saved panel layouts.",
    });
    contentEl.createEl("p", {
      text: "Preserves BLAST consent, custom features, enzyme sets, modules, and first-run state.",
    });

    const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
    const cancelBtn = buttonRow.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());
    const confirmBtn = buttonRow.createEl("button", {
      text: "Reset to defaults",
      cls: "mod-warning",
    });
    const reset = async () => {
      await this.plugin.resetSettings();
      applyDisplaySettings(this.plugin.settings);
      applyMolbioHighContrast(this.plugin.settings.highContrastMode);
      applyMolbioTheme(this.plugin.settings.molbioTheme, this.plugin.app.workspace);
      notify.ok("MolBio settings reset to defaults.");
      this.close();
      this.onReset();
    };
    confirmBtn.addEventListener("click", () => {
      if (confirmBtn.disabled) return;
      confirmBtn.disabled = cancelBtn.disabled = true;
      void reset().catch((error: unknown) => {
        notify.error("Reset MolBio settings", error);
      }).finally(() => {
        confirmBtn.disabled = cancelBtn.disabled = false;
      });
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Excalidraw export overwrite safety (modal layer)
// ────────────────────────────────────────────────────────────────────────────
//
// The pure helper (`writeExcalidrawSceneSafely`) lives in
// src/util/excalidraw-export-safe.ts so the overwrite-safety logic is testable
// without bundling main.ts. This file owns the user-facing modal +
// the wiring from helper into `notify.warn` / the modal `open()` promise.
//
// See the helper's docstring for details.

/**
 * Confirmation modal shown when the user runs an Excalidraw export against
 * a file they have edited since the last export. Resolves the constructor's
 * `resolve` callback with `true` (Overwrite), `false` (Cancel), or `false`
 * (modal closed without an explicit choice — treated as cancel because the
 * safer default is to preserve user work).
 */
class ExcalidrawOverwriteConfirmModal extends Modal {
  private readonly file: TFile;
  private readonly lastExportAt: number;
  private readonly resolveChoice: (overwrite: boolean) => void;
  private decided = false;

  constructor(app: App, file: TFile, lastExportAt: number, resolve: (overwrite: boolean) => void) {
    super(app);
    this.containerEl.addClass("molbio-dialog-layer");
    this.file = file;
    this.lastExportAt = lastExportAt;
    this.resolveChoice = resolve;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Overwrite edited Excalidraw scene?" });

    const sinceMs = this.file.stat.mtime - this.lastExportAt;
    const sinceText = formatExcalidrawEditAge(sinceMs);
    contentEl.createEl("p", {
      text:
        `${this.file.path} was edited ${sinceText} after its last export. `
        + "Overwriting will replace your edits with the regenerated scene.",
    });
    contentEl.createEl("p", {
      text:
        "If you want to keep your edits, choose Cancel and save them under a different filename "
          + "(e.g., copy the file in the File Explorer) before re-running the export.",
    });

    const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
    const cancelBtn = buttonRow.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.decided = true;
      this.resolveChoice(false);
      this.close();
    });
    const overwriteBtn = buttonRow.createEl("button", {
      text: "Overwrite",
      cls: "mod-warning",
    });
    overwriteBtn.addEventListener("click", () => {
      this.decided = true;
      this.resolveChoice(true);
      this.close();
    });
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.decided) {
      // Modal dismissed by Esc / clicking outside / X — treat as cancel so
      // the user never accidentally loses work by closing the dialog.
      this.resolveChoice(false);
    }
  }
}

/**
 * Wrap the modal-spawn pattern into a single function so the helper in
 * src/util/excalidraw-export-safe.ts stays free of Obsidian's Modal
 * imports (and thus testable without the full Obsidian shim).
 */
function spawnExcalidrawOverwriteConfirm(
  app: App,
  file: TFile,
  lastExportAt: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    new ExcalidrawOverwriteConfirmModal(app, file, lastExportAt, resolve).open();
  });
}

function commandFeatureUndoDescription(result: FeatureSaveResult): string {
  if (result.mode === "add") return `Add feature '${result.name}'`;
  return `Edit feature '${result.previous?.name ?? result.name}'`;
}

function commandFeatureActivityDetail(result: FeatureSaveResult): string {
  const strandSym = commandFeatureStrandGlyph(result.strand);
  const coords = `${result.start}..${result.end}`;
  if (result.mode === "add") {
    return `${result.name} at ${coords} (${strandSym}, ${result.type})`;
  }

  const prev = result.previous;
  const diffs: string[] = [];
  if (prev) {
    if (prev.name !== result.name) diffs.push(`"${prev.name}" → "${result.name}"`);
    if (prev.start !== result.start || prev.end !== result.end) {
      diffs.push(`${prev.start}..${prev.end} → ${coords}`);
    }
    const prevStrandGlyph = prev.strand === -1 ? "−" : prev.strand === 1 ? "+" : "·";
    if (prevStrandGlyph !== strandSym) {
      diffs.push(`strand ${prevStrandGlyph} → ${strandSym}`);
    }
    if (prev.type !== result.type) {
      diffs.push(`type ${prev.type} → ${result.type}`);
    }
  }
  return diffs.length > 0 ? diffs.join(", ") : `${result.name} at ${coords}`;
}

function commandFeatureStrandGlyph(strand: FeatureSaveResult["strand"]): string {
  if (strand === "-") return "−";
  if (strand === "+") return "+";
  return "·";
}

/**
 * Helper alias re-exported for tests. Live plugin code calls the
 * function below `formatDurationCompact` via the helper module.
 */
function formatExcalidrawEditAge(ms: number): string {
  return formatDurationCompact(ms);
}

interface LazyViewShellFields {
  titleEl?: HTMLElement;
  headerEl?: HTMLElement;
  actionsEl?: HTMLElement;
  scope?: Scope | null;
}

function attachLazyViewShell(host: ItemView, delegate: ItemView): void {
  const shell = host as unknown as LazyViewShellFields;
  const target = delegate as unknown as LazyViewShellFields;
  // The delegate built its own empty shell in the same leaf; drop it so the host shell keeps the full height.
  if (delegate.containerEl !== host.containerEl) delegate.containerEl.detach();
  delegate.containerEl = host.containerEl;
  delegate.contentEl = host.contentEl;
  if (shell.titleEl) target.titleEl = shell.titleEl;
  if (shell.headerEl) target.headerEl = shell.headerEl;
  if (shell.actionsEl) target.actionsEl = shell.actionsEl;
  if (shell.scope) target.scope = shell.scope;
}

function syncLazyViewScope(host: ItemView, delegate: ItemView): void {
  const shell = host as unknown as LazyViewShellFields;
  const target = delegate as unknown as LazyViewShellFields;
  if (!shell.scope && target.scope) {
    shell.scope = target.scope;
  }
}

/** Deferred FileView shell so specialized file viewers load only when opened. */
class LazyFileView extends FileView {
  private delegate: FileView | null = null;
  private delegatePromise: Promise<FileView | null> | null = null;
  private delegateOpened = false;
  private closed = false;
  private readonly extensions: readonly string[];

  constructor(
    leaf: WorkspaceLeaf,
    private readonly viewType: string,
    private readonly defaultDisplayText: string,
    private readonly iconName: string,
    extensions: readonly string[],
    private readonly loadDelegate: (leaf: WorkspaceLeaf) => Promise<FileView>,
  ) {
    super(leaf);
    this.extensions = extensions.map((ext) => ext.replace(/^\./, "").toLowerCase());
  }

  getViewType(): string {
    return this.viewType;
  }

  getDisplayText(): string {
    return this.delegate?.getDisplayText() ?? this.file?.name ?? this.defaultDisplayText;
  }

  getIcon(): string {
    return this.iconName;
  }

  override canAcceptExtension(ext: string): boolean {
    return this.extensions.includes(ext.replace(/^\./, "").toLowerCase());
  }

  private async ensureDelegate(): Promise<FileView | null> {
    if (this.closed) return null;
    if (this.delegate) return this.delegate;
    if (!this.delegatePromise) {
      this.delegatePromise = this.loadDelegate(this.leaf)
        .then((view) => {
          // Hand over first: a view closed while this one loaded must not leave its empty shell in the leaf.
          attachLazyViewShell(this, view);
          if (this.closed) return null;
          view.file = this.file;
          this.delegate = view;
          this.addChild(view);
          view.load();
          syncLazyViewScope(this, view);
          (this.leaf as { updateHeader?: () => void }).updateHeader?.();
          return view;
        })
        .catch((error) => {
          this.delegatePromise = null;
          notify.error(`Load ${this.defaultDisplayText}`, error);
          return null;
        });
    }
    return this.delegatePromise;
  }

  override getState(): Record<string, unknown> {
    return this.delegate ? this.delegate.getState() : super.getState();
  }

  override async onOpen(): Promise<void> {
    await super.onOpen();
    const view = await this.ensureDelegate() as (FileView & { onOpen?: () => Promise<void> }) | null;
    if (!view || this.closed || this.delegateOpened) return;
    this.delegateOpened = true;
    if (view.onOpen) await view.onOpen();
  }

  override onResize(): void {
    this.delegate?.onResize();
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const view = await this.ensureDelegate();
    if (!view || this.closed) return;
    await view.setState(state, result);
    this.file = view.file;
    (this.leaf as { updateHeader?: () => void }).updateHeader?.();
  }

  override async onLoadFile(file: TFile): Promise<void> {
    this.file = file;
    const view = await this.ensureDelegate();
    // The file may have unloaded, or another taken its place, while the real view loaded.
    if (!view || this.closed || this.file !== file) return;
    view.file = file;
    await view.onLoadFile(file);
    (this.leaf as { updateHeader?: () => void }).updateHeader?.();
  }

  override async onUnloadFile(file: TFile): Promise<void> {
    if (this.delegate) {
      await this.delegate.onUnloadFile(file);
      this.delegate.file = null;
    }
    if (this.file === file) this.file = null;
  }

  override async onRename(file: TFile): Promise<void> {
    await super.onRename(file);
    if (this.delegate) {
      this.delegate.file = file;
      await this.delegate.onRename(file);
    }
  }

  override async onClose(): Promise<void> {
    this.closed = true;
    const view = this.delegate as (FileView & { onClose?: () => Promise<void> }) | null;
    if (view?.onClose) {
      await view.onClose();
    }
    await super.onClose();
  }
}

/** Deferred ItemView shell so optional report tabs load only when opened. */
class LazyItemView extends ItemView {
  private delegate: ItemView | null = null;
  private delegatePromise: Promise<ItemView | null> | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();
  private stateGeneration = 0;
  private delegateOpened = false;
  private closed = false;
  private pendingState: { state: unknown; result: ViewStateResult } | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly viewType: string,
    private readonly defaultDisplayText: string,
    private readonly iconName: string,
    private readonly loadDelegate: (leaf: WorkspaceLeaf) => Promise<ItemView>,
    private readonly loadErrorAction?: string,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return this.viewType;
  }

  getDisplayText(): string {
    return this.delegate?.getDisplayText() ?? this.defaultDisplayText;
  }

  getIcon(): string {
    return this.iconName;
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.catch(() => undefined);
    return next;
  }

  private async ensureDelegate(): Promise<ItemView | null> {
    if (this.closed) return null;
    if (this.delegate) return this.delegate;
    if (!this.delegatePromise) {
      this.delegatePromise = this.loadDelegate(this.leaf)
        .then((view) => {
          attachLazyViewShell(this, view);
          if (this.closed) return null;
          this.delegate = view;
          this.addChild(view);
          view.load();
          syncLazyViewScope(this, view);
          (this.leaf as { updateHeader?: () => void }).updateHeader?.();
          return view;
        })
        .catch((error) => {
          this.delegatePromise = null;
          notify.error(this.loadErrorAction ?? `Load ${this.defaultDisplayText}`, error);
          return null;
        });
    }
    return this.delegatePromise;
  }

  override getState(): Record<string, unknown> {
    if (this.delegate) return this.delegate.getState();
    if (this.pendingState?.state && typeof this.pendingState.state === "object") {
      return { ...(this.pendingState.state as Record<string, unknown>) };
    }
    return super.getState();
  }

  override onResize(): void {
    this.delegate?.onResize();
  }

  override setState(state: unknown, result: ViewStateResult): Promise<void> {
    this.pendingState = { state, result };
    const generation = ++this.stateGeneration;
    return this.enqueueLifecycle(async () => {
      if (this.closed || generation !== this.stateGeneration) return;
      const view = await this.ensureDelegate();
      if (!view || this.closed || generation !== this.stateGeneration) return;
      await view.setState(state, result);
      (this.leaf as { updateHeader?: () => void }).updateHeader?.();
    });
  }

  override onOpen(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      if (this.closed || this.delegateOpened) return;
      const view = await this.ensureDelegate() as (ItemView & { onOpen?: () => Promise<void> }) | null;
      if (!view || this.closed || this.delegateOpened) return;
      this.delegateOpened = true;
      if (view.onOpen) await view.onOpen();
    });
  }

  override async onClose(): Promise<void> {
    this.closed = true;
    const view = this.delegate as (ItemView & { onClose?: () => Promise<void> }) | null;
    if (view?.onClose) {
      await view.onClose();
    }
    await super.onClose();
  }
}

function createOperationsListModalHost(
  plugin: MolBioPlugin,
): import("./src/view/operations-list-modal").OperationsListModalPlugin {
  return {
    get settings() { return plugin.settings; },
    get manifest() { return plugin.manifest; },
    get httpBridge() { return plugin.httpBridge; },
    startHttpBridge: async () => {
      await plugin.setBridgeAccess("httpBridgeEnabled", true).finally(() => plugin.refreshBridgeStatus());
      if (!plugin.settings.httpBridgeEnabled || !plugin.httpBridge?.isRunning()) throw new Error("Bridge start cancelled.");
    },
  };
}
