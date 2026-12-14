import { prepareStandaloneExport, writeWithPrivateOwnership, StandaloneExportCancelled } from "../standalone-export-privacy";
import { findLibraryAnnotationUpdates } from "../plasmid/library-annotation-updates";
import { renderLibraryAnnotationReview, reviewLibraryAnnotationRepair } from "./library-annotation-review";
import { isInventoryReservedNamespacePath } from "../notebook-inventory";
import { duplicateNotebookEntry, isMolBioNotebookNote } from "../notebook-duplicate-id";
/**
 * notebook-index-modal.ts — Unified MolBio notebook/database index.
 *
 * This modal is intentionally read-mostly. It scans the vault for MolBio
 * plasmids, proteins, operation reports, cloning canvases, traces, and recent
 * activity metadata, then gives users one place to search, filter, open, sync,
 * and review provenance.
 */

import { App, Keymap, Menu, TFile, setTooltip, type CachedMetadata } from "obsidian";
import { notify } from "../util/notify";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { applyCloningNoteMetadataUpdates, readCloningNoteMetadata } from "../cloning-note-metadata";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTime } from "../util/local-date.ts";
import { parsePlasmidBlock } from "../plasmid/parse";
import { gcContent } from "../plasmid/bio";
import type { Plasmid } from "../plasmid/types";
import { plasmidFeatureCount } from "../plasmid/display-features";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { hasPlasmidBlock } from "../plasmid/feature-yaml";
import {
  buildPlasmidMetadataSyncPlan,
  formatPlasmidMetadataSyncChanges,
  groupPlasmidMetadataSyncChanges,
  summarizePlasmidMetadataSyncChanges,
  syncPlasmidMetadata,
  type PlasmidMetadataSyncPlan,
} from "./dataview-sync";
import {
  readActivityAsync,
  readLegacyFrontmatterActivity,
  relativeTime,
  actionLabel,
  logActivity,
  type ActivityEntry,
} from "./activity-log";
import { createMolBioId } from "../plasmid/identity";
import {
  analyzeNotebookSubject,
  withDirectReviewStanding,
  buildNotebookReviewActionModel,
  buildNotebookReviewActionPreview,
  buildNotebookReviewWritePlan,
  notebookReviewIssueReasons,
  reviewBadgeLabel,
  reviewMatchesBadge,
  type NotebookReviewActionPreview,
  type NotebookReviewBadge,
  type NotebookReviewReason,
  type NotebookReviewResult,
} from "../notebook-review";
import {
  NOTEBOOK_HOME_FRONT_DOOR_VIEWS,
  notebookRowMatchesSavedView,
  notebookRowHasImportOrigin,
  notebookRowVerification,
  paginateNotebookRows,
  notebookRowWindow,
  type NotebookHomePagination,
  type NotebookHomeSavedViewId,
} from "../notebook-home";
import { NotebookEntryModal, newEntryOptionsForRow } from "./notebook-entry-modal";
import { entryPropertyTargets, entryScope, entryTemplatesFolder, extractNotebookEntryParents as extractParentNotes, isProjectEntryFrontmatter, notebookEntryIdentity, notebookEntryReviewContext, notebookEntryReviewFields } from "./notebook-entry-links";
import { notebookAttachmentNames } from "./notebook-attachment-search";
import { projectEntries, projectEntryCounts, projectEvidenceScope, renderProjectEntries, retainProjectLinks } from "./project-entries-card";
import { savedAlignmentForwardLinks, savedAlignmentPaths } from "./project-work-queue";
import { ModuleManagerModal, type ModuleManagerPlugin } from "./module-manager-modal";
import { SequenceRecoveryModal } from "./sequence-recovery-modal";
import { appendMiddleTruncatedName, appendPrivateNoteBadge, createActionButton, rafDebounce, setButtonDisabledReason } from "./ui-utils";
import { getRegisteredOperations } from "../operation-registry";
import { getMolBioPlugin, resolveMolBioCommandId } from "../plugin-id";
import { applyLayoutPrefs, LAYOUT_PREFS_CHANGED_EVENT, type LayoutPrefs } from "../layout-prefs";
import { buildNotebookEvidenceMatrix, evidenceGapReasons } from "../notebook-evidence-matrix";
import { checkNotebookAlignments, checkNotebookDirectReviews, NotebookEvidenceModal, renderEvidenceSummary, watchEvidenceFiles, type DirectReviewCheck, type NotebookEvidenceNote } from "./notebook-evidence";
import { redrawKeepingFocus } from "./redraw-focus";
import { isResearchFrontmatterPrivate, isResearchNoteKind, type ResearchArtifact, type ResearchObject, type ResearchObjectLink } from "../notebook-research";
import { setMolBioNotePrivacy, readMolBioFrontmatterRecord, readMsaVerificationSnapshot, msaReviewState, msaReviewVerdict, MSA_REVIEW_NO_VERDICT_LABEL, MSA_BUILT_NOT_REVIEWED_LABEL, type SangerReviewEvidenceHashes } from "../vault-metadata";
import { sangerReferenceFingerprints } from "./sanger-msa/sanger-msa-document";
import { MolBioModal } from "./molbio-modal";
import { attachFileRowConventions, NOTEBOOK_HOME_FILE_MENU_SOURCE, openFileFromEvent, showFileMenu } from "./file-row-conventions";
import { openMolBioNote } from "./molbio-note-navigation";
import { openMolecularWorkbenchFile } from "./molecular-workbench-navigation";
import {
  buildNotebookGraphCanvas,
  type NotebookGraphLink,
  type NotebookNoteFact,
  type NotebookGraphState,
} from "../notebook-graph";
import {
  buildPathLookup,
  collectFreshNotebookFacts as collectSharedNotebookFacts,
  type CollectFactsActivityLike,
  type CollectFactsResult,
  type PathLookup,
} from "../notebook-graph-facts";
import { ensureGeneratedOutputFolder, findUnusedVaultPath } from "../vault-names";
import { generatedFolder } from "../molbio-folders";
import { escapeDelimitedField, neutralizeSpreadsheetFormula } from "../plasmid/feature-table-csv";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import {
  classifyNotebookKind,
  countNotebookKinds,
  NOTEBOOK_KIND_ORDER,
  notebookKindFilterOptions,
  noteDisplayName,
  notebookAboutLine,
  researchKindForNote,
  type ClassifiedKind,
} from "../notebook-classify";
import { exportRootsFromPaths, isDefaultScopePath, isLegacyProvenanceSidecarPath } from "../vault-scope";
import { getVaultNoteIndex, withoutRepresentedTraces, type VaultNoteIndex, type VaultNoteIndexEntry } from "../vault-note-index";
import type { VisualizeHubModalPlugin } from "./visualize-hub-modal";
import { normalizeNotebookSearchQuery, normalizeNotebookSearchText, sortByNotebookRank, type NotebookSearchFields } from "./search-rank";
import { homeOpenedRank } from "./home-model";
import {
  computeMolBioLineageDepths,
  effectiveMolBioNodeRole,
  effectiveMolBioNodeState,
  effectiveCanonicalDirectVerification,
  effectivePlasmidReviewBadges,
} from "../notebook-bases-metadata";

const notebookNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
// Keep generated report payloads from dominating the in-memory search index.
// The exact source is kept separately for review, provenance, and writes.
const NOTEBOOK_SEARCH_BODY_LIMIT = 64 * 1024;

const heldReferenceFingerprints = new WeakMap<TFile, { path: string; source: string; fingerprints: Set<string> }>();
/** A note's sequences, as Connections reads them: parsed once per path/text, and only when a linked review asks. */
function referenceFingerprintsOf(file: TFile, source: string): () => ReadonlySet<string> {
  return () => {
    let held = heldReferenceFingerprints.get(file);
    if (!held || held.path !== file.path || held.source !== source) heldReferenceFingerprints.set(file, held = { path: file.path, source, fingerprints: sangerReferenceFingerprints(source, file.path) });
    return held.fingerprints;
  };
}

function notebookReviewChecks() {
  const sourceEvidenceHashes = new Set<string>();
  return { pending: new Set<string>(), failed: new Set<string>(),
    /** Saved direct reviews, checked like the work queue checks them: not Verified until their trace and reference are found unchanged. */
    directPending: new Set<string>(), direct: new Map<string, DirectReviewCheck>(), directNotes: new Map<string, NotebookEvidenceNote>(),
    hashes: Object.assign(new Map<string, ReadonlySet<string>>(), { sourceEvidenceHashes }),
    forward: new Map<string, string[]>() };
}

type NotebookReviewChecks = ReturnType<typeof notebookReviewChecks>;

/** A saved verdict must pass the evidence check before it can count, even if its evidence fields are missing. */
function savedDirectReview(frontmatter: Record<string, unknown> | undefined): boolean {
  const record = readMolBioFrontmatterRecord(frontmatter).verification;
  return !!record && !record.needsReview && record.status !== "unverified";
}

function notebookMsaReviews(
  app: App, file: TFile, frontmatter: Record<string, unknown> | undefined, source: string,
  { hashes: evidenceHashes, pending, failed, forward, direct, directPending }: NotebookReviewChecks,
) {
  const fingerprints = referenceFingerprintsOf(file, source);
  const paths = savedAlignmentPaths(app, file, frontmatter, forward.get(file.path));
  const checkingReviews = [file.path, ...paths].filter(path => pending.has(path));
  const reviewCheckFailed = failed.has(file.path) || paths.some(path => failed.has(path));
  const checked = paths.filter(path => !pending.has(path) && !failed.has(path));
  const states = new Map(checked.map(path => [path, msaReviewState(app, path, file.path, undefined, fingerprints, evidenceHashes)]));
  const verifications = paths.filter(path => states.get(path) === "verified");
  const uncheckedReviews = paths.filter(path => states.get(path) === "unchecked");
  const directState = direct.get(file.path);
  const directReview = !savedDirectReview(frontmatter) ? undefined
    : directPending.has(file.path) ? "checking" as const : directState === "current" ? undefined : directState ?? "earlier" as const;
  return { verifications, uncheckedReviews, checkingReviews, reviewCheckFailed, directReview,
    warningReviews: paths.filter(path => states.get(path) === "warning"),
    outdatedReviews: checked.filter(path => msaReviewVerdict(app, path, file.path, fingerprints, evidenceHashes) === "Verdict out of date"),
    unverdictedReviews: checked.filter(path => {
      const verdict = msaReviewVerdict(app, path, file.path, fingerprints, evidenceHashes);
      return verdict === MSA_REVIEW_NO_VERDICT_LABEL || verdict === MSA_BUILT_NOT_REVIEWED_LABEL;
    }),
  };
}

type NotebookKind = ClassifiedKind;

interface NotebookRow {
  kind: NotebookKind;
  name: string;
  path: string;
  folder: string;
  tags: string[];
  length: number | null;
  topology: string | null;
  featureCount: number | null;
  hasSequence: boolean | null;
  verification: string;
  /**
   * MSA note paths from the plasmid's `verifications:` frontmatter
   * list. Empty array when missing. Powers the "Verified" saved view +
   * the right-rail "Verified by" Connections row.
   */
  verifications: string[];
  /** `verifications:` entries saved before reviews recorded a verdict. */
  unverdictedReviews?: string[];
  outdatedReviews?: string[];
  warningReviews?: string[];
  uncheckedReviews?: string[];
  checkingReviews?: string[];
  reviewCheckFailed?: boolean;
  /** A saved direct review whose trace and reference are being checked ("checking"), are not the ones reviewed ("earlier") or could not be read ("unreadable"): the row is not Verified by it. */
  directReview?: "checking" | "earlier" | "unreadable";
  molbioId: string | null;
  parents: string[];
  operation: string | null;
  operationStatus: string | null;
  nodeRole: string;
  nodeState: string;
  reviewBadges: string[];
  lineageDepth: number | null;
  lastActivity: string | null;
  activityCount: number;
  legacyActivityCount: number;
  activities: ActivityEntry[];
  staleMetadata: boolean;
  review: NotebookReviewResult;
  reviewState: "open" | "reviewed" | "dismissed";
  reviewedAt: string | null;
  researchKind: string | null;
  verificationDetails: string[];
  frontmatter: Record<string, unknown> | undefined;
  content: string;
  searchText: string;
  searchFields: NotebookSearchFields;
  about: string;
  savedViews?: Set<NotebookHomeSavedViewId>;
  sequenceLength: number | null;
  malformedBiologicalRecord: boolean;
  outdatedLibraryAnnotations?: string[];
  file: TFile | null;
  readMtime: number;
  summary: string;
}

type KindFilter = NotebookKind | "all";
type VerificationFilter = "all" | "verified" | "warning" | "unverified";
type SequenceFilter = "all" | "has-sequence" | "missing-sequence" | "not-applicable";
type ReviewFilter = NotebookReviewBadge | "reviewed" | "dismissed" | "all";
export type NotebookBrowseTarget =
  | { tab: "start"; openedPaths: readonly string[] }
  | { tab: "projects" };

type NotebookHomeTab =
  | "start"
  | "inventory"
  | "library"
  | "plasmids"
  | "projects"
  | "proteins"
  | "primers"
  | "research"
  | "imports"
  | "modules"
  | "operations"
  | "reports"
  | "provenance"
  | "review"
  | "recent";

const TABS_WITHOUT_PROJECT_FILTER = new Set<NotebookHomeTab>([
  "projects", "inventory", "library", "plasmids", "proteins", "primers", "operations", "reports",
]);

interface NotebookScanProgress {
  running: boolean;
  current: number;
  total: number;
  matched: number;
  phase: "idle" | "scanning" | "finalizing" | "complete" | "cancelled";
}

/** The row line for a map with no DNA: the "·" between facts is the only separator. */
const MAP_ONLY_LABEL = "Map only, no sequence";
/** Em-dash alias kept in hidden search text so queries using the dashed phrasing still match. */
const MAP_ONLY_SEARCH_ALIAS = "Map only — no sequence";
const NOTEBOOK_PAGE_SIZE = 250;
// The tab id `start` remains in the union (and stays the default
// `activeTab`) so existing scan/filter wiring continues to work; the rendered
// label in the primary strip is "All".
const NOTEBOOK_HOME_TABS: Array<{ id: NotebookHomeTab; label: string; description: string }> = [
  { id: "start", label: "MolBio notes", description: "Scientific notes and outputs. Search includes Inventory records and journals." },
  { id: "inventory", label: "Inventory", description: "Inventory records and operation journals." },
  { id: "library", label: "Library", description: "Open plasmids, vault features, annotation features, and primers." },
  { id: "plasmids", label: "Plasmids", description: "Sequence-backed and length-only construct notes." },
  { id: "projects", label: "Projects", description: "Project records backed by molbio-research-kind: project." },
  { id: "proteins", label: "Proteins", description: "Durable translation outputs." },
  { id: "primers", label: "Primers", description: "Primer library and primer-related notes." },
  { id: "research", label: "Research", description: "ELN-style projects, experiments, literature, artifacts, samples, and sync records." },
  { id: "imports", label: "Imports", description: "Notes with import provenance or a source identified as GenBank, FASTA, SnapGene, AB1, NCBI, Addgene, or DOI." },
  { id: "modules", label: "Customize", description: "Module Manager, local adapters, module reports, and agent-visible outputs." },
  { id: "operations", label: "Run", description: "Available workflow operations plus saved operation context." },
  { id: "reports", label: "Reports", description: "Operation and review reports." },
  { id: "provenance", label: "History", description: "Activity, lineage, external edits, and review continuity." },
  { id: "review", label: "Review", description: "Items that need metadata, source, verification, or recovery action." },
  { id: "recent", label: "Recent", description: "Recently active MolBio notes." },
];

// The tab strip is the one place Notebook Home prints category counts. Review
// sits in the strip (not the overflow menu) so its count needs no second
// stats row. The remaining tabs (Library, Customize, Run, History, Recent) are
// reachable via the overflow menu, which lists their counts too. All ids stay
// in the same union so `setTab(...)` still works for every id.
const NOTEBOOK_HOME_PRIMARY_TABS: NotebookHomeTab[] = [
  "start",
  "inventory",
  "plasmids",
  "proteins",
  "primers",
  "projects",
  "research",
  "reports",
  "imports",
  "review",
];

const NOTEBOOK_HOME_OVERFLOW_TABS: NotebookHomeTab[] = [
  "library",
  "modules",
  "operations",
  "provenance",
  "recent",
];

// Per-tab contextual chips. Each chip is identified by a
// saved-view id whose existing `notebookRowMatchesSavedView` predicate keeps
// providing the filter logic. Chips with count 0 are hidden at render time.
const NOTEBOOK_HOME_CONTEXT_CHIPS: Record<NotebookHomeTab, NotebookHomeSavedViewId[]> = {
  start: [],
  inventory: [],
  library: [],
  plasmids: ["recent-constructs", "missing-sequence", "verified", "no-verdict"],
  projects: [],
  proteins: [],
  primers: [],
  research: ["articles-citations", "artifacts-data", "samples-materials", "eln-sync", "research-objects"],
  imports: ["imported-files"],
  modules: ["agent-module-outputs"],
  operations: [],
  reports: ["operation-reports"],
  provenance: [],
  review: [],
  recent: [],
};

// Health segmented control values map to existing reviewFilter +
// sequenceFilter state.
type NotebookHomeHealthOption = "all" | "needs-review" | "missing-seq" | "failed";
const NOTEBOOK_HOME_HEALTH_OPTIONS: Array<{ id: NotebookHomeHealthOption; label: string; title: string }> = [
  { id: "all", label: "All", title: "Show every row regardless of review or sequence health." },
  { id: "needs-review", label: "Needs review", title: "Rows flagged for review (folds in verification-needed)." },
  { id: "missing-seq", label: "Missing seq", title: "Plasmid rows that still need bases." },
  { id: "failed", label: "Failed", title: "Reports and outputs that need recovery." },
];

const NOTEBOOK_TAB_GUIDANCE: Record<NotebookHomeTab, { title: string; body: string; empty: string }> = {
  inventory: {
    title: "Inventory records and journals",
    body: "Find stock records and the history of inventory changes.",
    empty: "Open Inventory to register stock or import records.",
  },
  start: {
    title: "Start or resume MolBio work",
    body: "Create or import a sequence, make a circular or linear map, open recent outputs, or review notebook health.",
    empty: "Start with a sequence, import FASTA or GenBank, create a length-only map, or make a structured notebook entry.",
  },
  library: {
    title: "Library front door",
    body: "Jump to the plasmid library, find a feature in the vault, or open the feature or primer library.",
    empty: "No library-backed rows match this view. Use the library shortcuts to browse plasmids, features, annotations, or primers.",
  },
  plasmids: {
    title: "Plasmids and construct maps",
    body: "Open a map or sequence view, add features, auto-annotate, run operations, export, or sync metadata from each construct row.",
    empty: "No plasmids match this view. Use Start with a sequence or import FASTA/GenBank to create a map-ready note.",
  },
  projects: {
    title: "Projects",
    body: "Review project records and continue into linked experiments, protocols, materials, samples, datasets, results, and artifacts.",
    empty: "No project records match this view. Create a project record to coordinate experiments, sources, materials, and outputs.",
  },
  proteins: {
    title: "Protein translation notes",
    body: "Review source plasmid, feature/range, frame/strand context, warnings, annotations, and source links from translation outputs.",
    empty: "No protein notes match this view. Select a feature or bases, choose Translate, then Create protein note.",
  },
  primers: {
    title: "Primer notebook records",
    body: "Find primer-library notes and primer-related outputs, then open the source or continue into PCR, SDM, or cloning workflows.",
    empty: "No primer records match this view. Create primers from a sequence selection or run primer design from an active plasmid.",
  },
  research: {
    title: "ELN research objects",
    body: "Coordinate articles, PDFs, raw files, materials, samples, protocols, experiments, datasets, results, and external ELN sync state.",
    empty: "No research-object records match this view. Create an article, artifact, material, sample, protocol, experiment, dataset, result, or ELN sync notebook entry.",
  },
  imports: {
    title: "Imports",
    body: "Review notes created from imported files, accessions, and articles.",
    empty: "No imported notes match this view. Import FASTA, GenBank, accession records, or trace evidence to see them here.",
  },
  modules: {
    title: "Customize modules and adapters",
    body: "Review local adapters, agent-visible module reports, backend provenance, and the next customization or rerun action.",
    empty: "No module-related rows match this view. Open Module Manager from Customize or run a saved module report to see rows here.",
  },
  operations: {
    title: "Run catalog and operation continuity",
    body: "Choose an available operation, then inspect saved source, status, output, provenance, and next workflow context.",
    empty: "No operation outputs match this view. Use the Run catalog, Digest, PCR, Gateway, alignment, compare, or batch operations to create durable reports.",
  },
  reports: {
    title: "Reports for review and export",
    body: "Open operation/review reports, inspect provenance, export metadata, and follow the next actions captured in the report.",
    empty: "No reports match this view. Create a review report or save an operation result as a durable report.",
  },
  provenance: {
    title: "History and continuity",
    body: "Inspect source links, recent activity, external bridge edits, lineage metadata, and recovery context without remembering file names.",
    empty: "No provenance-rich rows match this view yet. Create or import a MolBio note, then continue work to seed activity and lineage.",
  },
  review: {
    title: "Review queue",
    body: "Each row explains what needs attention, why it matters, and whether the fix is safe, guided, report-only, or blocked.",
    empty: "No open review items match this view. Clean rows stay available in the other tabs.",
  },
  recent: {
    title: "Recent MolBio activity",
    body: "Resume recently edited plasmids, proteins, reports, and outputs without remembering filenames or command IDs.",
    empty: "No recent MolBio activity matches this view yet. Create or modify a MolBio note to seed the recent list.",
  },
};

type NotebookSortKey = "kind" | "name" | "status" | "updated";
interface NotebookSort { key: NotebookSortKey; dir: "asc" | "desc" }

/** Table columns; the ones with a `sort` key sort the table when their header is clicked. */
const NOTEBOOK_COLUMNS: ReadonlyArray<{ col: string; label: string; sort?: NotebookSortKey }> = [
  { col: "kind", label: "Type", sort: "kind" },
  { col: "name", label: "Name", sort: "name" },
  { col: "context", label: "Notebook context" },
  { col: "status", label: "Status", sort: "status" },
  { col: "updated", label: "Updated", sort: "updated" },
  { col: "actions", label: "Actions" },
];

/** Newest first, so a note the user just made or edited is on top. */
const DEFAULT_NOTEBOOK_SORT: NotebookSort = { key: "updated", dir: "desc" };

/** Each tab's sort, kept while Obsidian runs so reopening Notebook keeps it. */
const notebookSortByTab = new Map<NotebookHomeTab, NotebookSort>();

/** When a row last changed: the file's modified time, or its latest logged activity if later. */
function notebookRowUpdated(row: NotebookRow): number {
  return Math.max(row.file?.stat?.mtime ?? 0, Date.parse(row.lastActivity ?? "") || 0);
}

/** Status order, most urgent first: failed, needs review, check, draft or ready, verified. */
function notebookStatusRank(row: NotebookRow): number {
  if (row.operationStatus === "failed") return 0;
  if (row.review.status === "needs-review") return 1;
  const verdict = notebookRowVerification(row);
  return verdict === "warning" ? 2 : verdict === "verified" ? 4 : 3;
}

/** Sentence case for a label ("Recent Constructs" → "Recent constructs"); all-caps words such as ELN stay. */
function sentenceCaseLabel(label: string): string {
  return label.split(" ").map((word, index) => (
    index === 0 || /^[A-Z0-9]{2,}$/.test(word) ? word : word.toLowerCase()
  )).join(" ");
}

const KIND_ORDER: NotebookKind[] = [...NOTEBOOK_KIND_ORDER];

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractTags(fm: Record<string, unknown> | undefined, cacheTags: Array<{ tag: string }> | undefined): string[] {
  const out = new Set<string>();
  const fmTags = fm?.tags;
  if (Array.isArray(fmTags)) {
    for (const tag of fmTags) {
      if (typeof tag === "string" && tag.trim()) out.add(tag.replace(/^#/, "").toLowerCase());
    }
  } else if (typeof fmTags === "string") {
    for (const tag of fmTags.split(/[,\s]+/)) {
      if (tag.trim()) out.add(tag.replace(/^#/, "").toLowerCase());
    }
  }
  for (const entry of cacheTags ?? []) {
    const clean = entry.tag.replace(/^#/, "").toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

const RESEARCH_KIND_LABELS: Record<string, string> = {
  article: "Article / Citation",
  artifact: "File / Artifact",
  material: "Material",
  sample: "Sample",
  protocol: "Protocol",
  experiment: "Experiment",
  project: "Project",
  dataset: "Dataset",
  result: "Result",
  "eln-sync": "ELN sync",
};

function researchObjectFromRow(row: NotebookRow): ResearchObject | null {
  const kind = researchKindForFrontmatter(row.frontmatter);
  if (!isResearchNoteKind(kind)) return null;
  const fm = row.frontmatter;
  return {
    kind,
    id: asString(fm?.molbio_id) ?? asString(fm?.["molbio-id"]) ?? row.molbioId ?? undefined,
    title: asString(fm?.title) ?? row.name,
    summary: asString(fm?.summary) ?? row.summary,
    createdAt: asString(fm?.created) ?? undefined,
    updatedAt: asString(fm?.updated) ?? undefined,
    status: asString(fm?.["molbio-status"]) ?? asString(fm?.status) ?? "draft",
    tags: row.tags,
    project: asString(fm?.project) ?? undefined,
    source: asString(fm?.source) ?? undefined,
    doi: asString(fm?.doi) ?? undefined,
    citekey: asString(fm?.citekey) ?? undefined,
    artifacts: researchArtifactsFromFrontmatter(fm?.artifacts ?? fm?.["molbio-artifacts"]),
    links: researchLinksFromFrontmatter(fm?.links),
    modules: stringList(fm?.modules),
    metadata: fm as ResearchObject["metadata"],
  };
}

function researchArtifactsFromFrontmatter(value: unknown): ResearchArtifact[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const name = asString(raw.name) ?? asString(raw.filename) ?? asString(raw.path) ?? asString(raw.artifact);
    if (!name) return [];
    return [{
      id: asString(raw.id) ?? asString(raw.artifact) ?? undefined,
      name,
      path: asString(raw.path) ?? undefined,
      filename: asString(raw.filename) ?? undefined,
      checksum: asString(raw.checksum) ?? asString(raw.sha256) ?? undefined,
      mimeType: asString(raw.mimeType) ?? asString(raw.mediaType) ?? undefined,
    }];
  });
}

function researchLinksFromFrontmatter(value: unknown): ResearchObjectLink[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const relation = asString(raw.relation);
    const target = asString(raw.target);
    if (!relation || !target) return [];
    return [{ relation, target, label: asString(raw.label) ?? undefined }];
  });
}

function researchKindForFrontmatter(fm: Record<string, unknown> | undefined): string | null {
  return researchKindForNote(fm);
}

function researchKindLabel(kind: string): string {
  return RESEARCH_KIND_LABELS[kind] ?? kind.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string") return value.split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function frontmatterListCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") return Object.keys(value).length;
  return asString(value) ? 1 : 0;
}

function explicitStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" && value.trim() ? [value.trim()] : [];
}

function frontmatterSearchText(fm: Record<string, unknown> | undefined): string {
  if (!fm) return "";
  const keys = [
    "molbio-research-kind",
    "molbio-research-schema",
    "molbio-status",
    "project",
    "source",
    "doi",
    "citekey",
    "pmid",
    "pmcid",
    "zotero",
    "zotero_key",
    "provider",
    "remote_url",
    "remote_id",
    "artifacts",
    "molbio-artifacts",
    "artifact_path",
    "file_path",
    "citation",
    "identifiers",
    "links",
    "modules",
    "location",
    "storage",
    "barcode",
    "lot",
    "catalog",
    "inventory",
  ];
  return keys.map((key) => frontmatterValueText(fm[key])).filter(Boolean).join(" ");
}

function frontmatterValueText(value: unknown, depth = 0): string {
  if (value == null || depth > 2) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => frontmatterValueText(item, depth + 1)).filter(Boolean).join(" ");
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).map((item) => frontmatterValueText(item, depth + 1)).filter(Boolean).join(" ");
  return "";
}

function kindLabel(kind: NotebookKind): string {
  const labels: Record<NotebookKind, string> = {
    plasmid: "Plasmid",
    protein: "Protein",
    "primer-library": "Primer Library",
    "operation-report": "Operation Report",
    msa: "MSA",
    "cloning-canvas": "Cloning Canvas",
    provenance: "Provenance",
    trace: "Trace",
    inventory: "Inventory",
    project: "Project",
    experiment: "Experiment",
    protocol: "Protocol",
    article: "Article",
    artifact: "Artifact",
    dataset: "Dataset",
    "eln-sync": "ELN Sync",
    material: "Material",
    result: "Result",
    sample: "Sample",
    other: "Other",
  };
  return labels[kind];
}

function csvEscape(value: unknown): string {
  const text = Array.isArray(value) ? value.join("; ") : String(value ?? "");
  // Preserve numeric cells as numbers in the export. Spreadsheet formula
  // neutralization is for untrusted text only; prefixing a legitimate -1
  // coordinate or count would silently change its type for consumers.
  const safe = typeof value === "string" || Array.isArray(value)
    ? neutralizeSpreadsheetFormula(text)
    : text;
  return escapeDelimitedField(safe, ",");
}

// Per-tab empty-state model giving each tab its own title and primary action.
interface NotebookHomeTabEmptyAction {
  label: string;
  description: string;
  commandId?: string;
  run?: "new-notebook-entry" | "show-all" | "open-module-manager" | "switch-tab-imports" | "switch-tab-operations" | "switch-tab-review";
}

interface NotebookHomeTabEmptyState {
  title: string;
  body: string;
  primary: NotebookHomeTabEmptyAction;
  secondary: NotebookHomeTabEmptyAction[];
}

function notebookHomeEmptyStateForTab(activeTab: NotebookHomeTab): NotebookHomeTabEmptyState {
  switch (activeTab) {
    case "inventory":
      return {
        title: "No inventory records or journals.",
        body: "Open Inventory to register stock or import records.",
        primary: { label: "Open Inventory", description: "Browse and manage inventory records.", commandId: "open-inventory" },
        secondary: [],
      };
    case "start":
      return {
        title: "No MolBio notebook items.",
        body: "Create a plasmid map, import a sequence, or add a structured entry.",
        primary: { label: "Start with a sequence", description: "Create a circular or linear plasmid note.", commandId: "new-plasmid" },
        secondary: [
          { label: "Import FASTA", description: "Create a sequence-backed map from a FASTA file.", commandId: "import-fasta" },
          { label: "Import GenBank", description: "Bring in sequence plus annotations from GenBank.", commandId: "import-genbank" },
          { label: "New notebook entry", description: "Create a structured MolBio research-notebook record.", run: "new-notebook-entry" },
        ],
      };
    case "plasmids":
      return {
        title: "No plasmids.",
        body: "Plasmid rows come from notes with a sequence block or known length. Create one to see it here.",
        primary: { label: "Start with a sequence", description: "Create a new plasmid note from pasted DNA or a known length.", commandId: "new-plasmid" },
        secondary: [
          { label: "Import GenBank", description: "Bring in sequence plus annotations.", commandId: "import-genbank" },
          { label: "Import FASTA", description: "Bring in a sequence file.", commandId: "import-fasta" },
        ],
      };
    case "proteins":
      return {
        title: "No protein notes.",
        body: "Translate a CDS or selection from a plasmid to create a protein note with source lineage and annotations.",
        primary: { label: "Open plasmid library", description: "Pick a construct and translate a CDS into a protein note.", commandId: "open-library" },
        secondary: [
          { label: "Start with a sequence", description: "Create a plasmid so you can translate it.", commandId: "new-plasmid" },
        ],
      };
    case "primers":
      return {
        title: "No primer notes.",
        body: "Save primers from a sequence selection or design from an active plasmid to see rows here.",
        primary: { label: "Open primer library", description: "Browse saved primers and primer-related notebook records.", commandId: "primer-library" },
        secondary: [
          { label: "Start with a sequence", description: "Create a plasmid so you can design primers against it.", commandId: "new-plasmid" },
        ],
      };
    case "projects":
      return {
        title: "No projects.",
        body: "",
        primary: { label: "New project", description: "Create a project.", commandId: "new-project-record" },
        secondary: [
          { label: "New notebook entry", description: "Create a linked experiment, protocol, material, sample, dataset, or result.", run: "new-notebook-entry" },
        ],
      };
    case "research":
      return {
        title: "No research-object records.",
        body: "Create an article, artifact, material, sample, protocol, experiment, dataset, result, or ELN sync entry to see it here.",
        primary: { label: "New notebook entry", description: "Create any structured research-object record.", run: "new-notebook-entry" },
        secondary: [
          { label: "Import DOI", description: "Fetch article metadata and create a citation note.", commandId: "import-article-doi" },
          { label: "Artifact inbox", description: "Scan vault files and register PDFs, traces, images, and data.", commandId: "open-artifact-inbox" },
        ],
      };
    case "reports":
      return {
        title: "No operation reports.",
        body: "Choose a workflow tool or save an operation result to create a durable report.",
        primary: { label: "Choose operation", description: "Browse workflow tools for the active note.", commandId: "construct-workflow" },
        secondary: [
          { label: "Open run catalog", description: "Browse operations and choose the next workflow.", run: "switch-tab-operations" },
        ],
      };
    case "imports":
      return {
        title: "No imports.",
        body: "Bring in FASTA, GenBank, accessions, or Sanger traces to see them here.",
        primary: { label: "Import FASTA", description: "Create a sequence-backed map from FASTA.", commandId: "import-fasta" },
        secondary: [
          { label: "Import GenBank", description: "Bring in sequence plus annotations.", commandId: "import-genbank" },
          { label: "Import by accession", description: "Fetch a public sequence from NCBI or Addgene.", commandId: "import-accession" },
          { label: "Import trace", description: "Add Sanger trace evidence and verification context.", commandId: "import-ab1" },
        ],
      };
    case "provenance":
      return {
        title: "No activity history.",
        body: "Activity history accrues as you create, import, run, and review MolBio notes. Show all rows to seed lineage and provenance.",
        primary: { label: "Show all", description: "Return to the full notebook index.", run: "show-all" },
        secondary: [],
      };
    case "recent":
      return {
        title: "No recent MolBio activity.",
        body: "Recently edited plasmids, proteins, reports, and outputs land here. Show all rows or create a new one.",
        primary: { label: "Show all", description: "Return to the full notebook index.", run: "show-all" },
        secondary: [
          { label: "Start with a sequence", description: "Create a plasmid so it shows up in recent.", commandId: "new-plasmid" },
        ],
      };
    case "modules":
      return {
        title: "No agent/module output rows.",
        body: "Configure local adapters or run a module-backed operation to see rows here.",
        primary: { label: "Customize modules", description: "Open Module Manager and configure local/agent modules.", run: "open-module-manager" },
        secondary: [
          { label: "Open run catalog", description: "Browse operations that can create module-backed reports.", run: "switch-tab-operations" },
        ],
      };
    case "operations":
      return {
        title: "No saved operations.",
        body: "Pick an operation from the Run catalog to create a durable report.",
        primary: { label: "Show all", description: "Return to the full notebook index.", run: "show-all" },
        secondary: [],
      };
    case "review":
      return {
        title: "No items need review.",
        body: "",
        primary: { label: "Show all", description: "Return to the full notebook index.", run: "show-all" },
        secondary: [],
      };
    case "library":
      return {
        title: "No library-backed rows match this view",
        body: "Use the library shortcuts to browse plasmids, features, annotations, or primers.",
        primary: { label: "Open plasmid library", description: "Browse construct notes.", commandId: "open-library" },
        secondary: [
          { label: "Open primer library", description: "Browse saved primers and primer records.", commandId: "primer-library" },
          { label: "Find feature across vault", description: "Search feature annotations across vault plasmids.", commandId: "find-feature" },
        ],
      };
  }
}

/**
 * Single-instance guard. The Notebook Home modal is opened often (command
 * palette, ribbon, jump-to chips throughout the UI). Rapid double-invocation
 * can stack two modals, each kicking off its own vault scan. The guard
 * refuses to construct a second instance while one is live.
 */
let activeNotebookIndexModal: NotebookIndexModal | null = null;

function notebookIndexModalIsConnected(modal: NotebookIndexModal): boolean {
  if (typeof document === "undefined") return true;
  const container = modal.containerEl as HTMLElement | undefined;
  const host = modal.modalEl as HTMLElement | undefined;
  return Boolean(
    container?.isConnected
      && host?.isConnected
      && document.body.contains(container)
      && document.body.contains(host),
  );
}

function clearStaleNotebookIndexModal(): void {
  if (activeNotebookIndexModal && !notebookIndexModalIsConnected(activeNotebookIndexModal)) {
    activeNotebookIndexModal = null;
  }
}

export function openNotebookIndexModal(app: App): NotebookIndexModal {
  clearStaleNotebookIndexModal();
  if (activeNotebookIndexModal) {
    const host = activeNotebookIndexModal.modalEl as HTMLElement | undefined;
    host?.focus?.({ preventScroll: true });
    return activeNotebookIndexModal;
  }
  const modal = new NotebookIndexModal(app);
  modal.open();
  return modal;
}

export class NotebookIndexModal extends MolBioModal {
  private reviewEvidenceHashes?: SangerReviewEvidenceHashes;
  private stopEvidenceIntro?: () => void;
  private stopEvidenceDetail?: () => void;
  private static vaultIndexes = new WeakMap<App["vault"], {
    rows: Map<string, { fingerprint: string; row: NotebookRow }>;
    settled?: {
      fingerprint: string;
      rows: NotebookRow[];
      excludedExportCount: number;
      reviewTargets?: {
        forward: Map<string, string[]>;
        pending: string[];
        directNotes: Array<[string, NotebookEvidenceNote]>;
        directPending: string[];
      };
    };
  }>();

  private get indexCache() {
    let cache = NotebookIndexModal.vaultIndexes.get(this.app.vault);
    if (!cache) {
      cache = { rows: new Map() };
      NotebookIndexModal.vaultIndexes.set(this.app.vault, cache);
    }
    return cache;
  }

  private rows: NotebookRow[] = [];
  private includeExports = false;
  private noteIndex: VaultNoteIndex | null = null;
  private excludedExportCount = 0;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `onClose()` cannot touch the live
   * instance's state. */
  private suppressed = false;
  private offNoteIndex: (() => void) | null = null;
  private offNoteIndexPathChanges: (() => void) | null = null;
  private offProjectLinks?: () => void;
  private refreshDirtyWhileHidden = false;
  private filteredRows: NotebookRow[] = [];
  private query = "";
  private kindFilter: KindFilter = "all";
  private projectFilter = "";
  private verificationFilter: VerificationFilter = "all";
  private sequenceFilter: SequenceFilter = "all";
  private reviewFilter: ReviewFilter = "all";
  private activeTab: NotebookHomeTab = "start";
  private homeOpenRank?: ReturnType<typeof homeOpenedRank>;
  private activeSavedView: NotebookHomeSavedViewId = "all";
  // Persistent Health selection. Survives tab switches; maps to
  // the existing reviewFilter + sequenceFilter on every change. "custom" means
  // the Review and Sequence filters match no Health preset.
  private healthSelection: NotebookHomeHealthOption | "custom" = "all";
  // Contextual chip selection per active tab. null = no chip
  // active. The chip id is a saved-view id whose predicate is reused.
  private contextChipSelection: NotebookHomeSavedViewId | null = null;
  private staleOnly = false;
  /**
   * Every open/close starts a new scan generation. A boolean cancellation
   * flag is not sufficient here: the same modal instance can be opened again
   * before the previous async scan has settled, at which point the old scan
   * would observe the reset flag and write into the new DOM.
   */
  private scanGeneration = 0;
  private scanAbortController: AbortController | null = null;
  private vaultRefreshTimer: number | null = null;
  private selectedRowPath: string | null = null;
  private projectReviewTarget: TFile | null = null;

  getSelectedNoteFile(): TFile | null {
    if (!this.selectedRowPath) return null;
    const file = this.app.vault.getAbstractFileByPath(this.selectedRowPath);
    return file instanceof TFile && file.extension === "md" ? file : null;
  }
  private pageIndex = 0;
  private pageSize = NOTEBOOK_PAGE_SIZE;
  // Cached signature of inputs that affect renderHeader output.
  // When unchanged across renders, the header re-render is skipped — only
  // renderBodyOnly() runs. null forces a render (first paint, full reset).
  private lastHeaderSignature: string | null = null;
  // Map of rendered row path -> row, rebuilt on every body render.
  // Backs the delegated tableBody click/keydown listeners — dataset.path is
  // resolved through this map so we don't re-attach listeners per row.
  private renderedRowsByPath = new Map<string, NotebookRow>();
  private tableBodyDelegationAttached = false;

  private tabStripEl!: HTMLElement;
  /** Primary tabs moved into the More menu because the strip is too narrow for them. */
  private tabsOverflowedForWidth: NotebookHomeTab[] = [];
  private tabStripObserver: ResizeObserver | null = null;
  /** Sortable header cells, so a sort change can update their arrows and `aria-sort`. */
  private sortHeaderCells: Array<{ key: NotebookSortKey; th: HTMLElement }> = [];
  private readonly layoutChangeListener = (): void => {
    if (this.tabStripEl?.isConnected) this.renderTabs();
  };
  private tabIntroEl!: HTMLElement;
  private contextChipCounters?: Map<NotebookHomeSavedViewId, HTMLElement>;
  private scanStatusEl!: HTMLElement;
  private savedViewStripEl!: HTMLElement;
  private contextChipsEl!: HTMLElement;
  private healthControlEl!: HTMLElement;
  private startPanelEl!: HTMLElement;
  private paginationEl!: HTMLElement;
  /** Filters button, its popover, and the removable chips for active filters. */
  private filterButtonEl: HTMLButtonElement | null = null;
  private filterPanelEl: HTMLElement | null = null;
  private filterChipsEl: HTMLElement | null = null;
  private filterPanelDismiss: (() => void) | null = null;
  /** Muted "12 of 65 match" / "Showing 1–250 of 268" / scan progress text. */
  private resultSummaryEl: HTMLElement | null = null;
  /** Header buttons live beside the modal title, outside contentEl. */
  private headerActionsEl: HTMLElement | null = null;
  private tableBody!: HTMLElement;
  private tableWrap!: HTMLElement;
  private windowSignature = "";
  private windowRowHeight = 54;
  private windowFrame: number | null = null;
  private tableObserver: ResizeObserver | null = null;
  private nameCounts = new Map<string, number>();
  private nameFolderCounts = new Map<string, number>();
  private detailEl!: HTMLElement;
  private titleRowEl!: HTMLElement;
  private kindSelect: HTMLSelectElement | null = null;
  private kindOptionsFingerprint = "";
  private projectSelect: HTMLSelectElement | null = null;
  private projectOptionsFingerprint = "";
  private projectOptionsRows: readonly NotebookRow[] | null = null;
  private verificationSelect: HTMLSelectElement | null = null;
  private sequenceSelect: HTMLSelectElement | null = null;
  private reviewSelect: HTMLSelectElement | null = null;
  private staleCheckbox: HTMLInputElement | null = null;
  private exportsToggle: HTMLInputElement | null = null;
  private exportsCountEl: HTMLSpanElement | null = null;
  private scanProgress: NotebookScanProgress = {
    running: false,
    current: 0,
    total: 0,
    matched: 0,
    phase: "idle",
  };

  constructor(app: App, options: { pageSurface?: boolean } = {}) {
    super(app, { title: "MolBio Notebook" });
    // Persistent ItemViews own their own single-leaf lifecycle and are not
    // modal siblings, so the modal singleton guard must not suppress
    // their controller or short-circuit its cleanup.
    if (options.pageSurface) return;
    clearStaleNotebookIndexModal();
    // Single-instance guard: if a Notebook Home modal is already open, mark
    // this construction as suppressed so open() / onClose() short-circuit.
    if (activeNotebookIndexModal && !activeNotebookIndexModal.suppressed) {
      this.suppressed = true;
      return;
    }
  }

  open(): void {
    if (this.suppressed) return;
    activeNotebookIndexModal = this;
    super.open();
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    this.offNoteIndex?.();
    this.offNoteIndex = null;
    this.offNoteIndexPathChanges?.();
    this.offNoteIndexPathChanges = null;
    this.refreshDirtyWhileHidden = false;
    this.noteIndex = getVaultNoteIndex(this.app);
    if (this.noteIndex) {
      this.includeExports = this.noteIndex.includeExports;
      this.bindNoteIndexSubscription();
    }
    document.addEventListener(LAYOUT_PREFS_CHANGED_EVENT, this.layoutChangeListener);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-notebook-index-modal");
    this.updateLayoutState();
    const scanGeneration = ++this.scanGeneration;
    this.scanAbortController?.abort();
    const scanController = new AbortController();
    this.scanAbortController = scanController;
    const modalSession = this.captureModalSession();
    // contentEl.empty() drops the old DOM (tableBody, header
    // containers) so the cached header signature and the tableBody-listener
    // guard from a previous open() must be reset before buildUi() recreates
    // the elements.
    this.lastHeaderSignature = null;
    this.tableBodyDelegationAttached = false;
    this.renderedRowsByPath.clear();
    this.buildUi();
    void this.startScan(scanGeneration, scanController, modalSession);
  }

  onClose(): void {
    if (this.suppressed) return;
    this.projectReviewTarget = null;
    this.offProjectLinks?.();
    this.offProjectLinks = undefined;
    this.stopEvidenceIntro?.();
    this.stopEvidenceIntro = undefined;
    this.stopEvidenceDetail?.();
    this.stopEvidenceDetail = undefined;
    this.offNoteIndex?.();
    this.offNoteIndex = null;
    this.offNoteIndexPathChanges?.();
    this.offNoteIndexPathChanges = null;
    this.refreshDirtyWhileHidden = false;
    document.removeEventListener(LAYOUT_PREFS_CHANGED_EVENT, this.layoutChangeListener);
    // Invalidate Home actions before detaching the page/modal DOM. Any vault
    // scan, preview write, export, or navigation continuation that settles
    // after this point must become a no-op for this controller instance.
    this.invalidateModalSession();
    super.onClose();
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeNotebookIndexModal === this) {
      activeNotebookIndexModal = null;
    }
    ++this.scanGeneration;
    if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
    this.vaultRefreshTimer = null;
    this.scanAbortController?.abort();
    this.scanAbortController = null;
    this.closeFilterPanel(false);
    this.tabStripObserver?.disconnect();
    this.tabStripObserver = null;
    this.tableObserver?.disconnect();
    this.tableObserver = null;
    if (this.windowFrame !== null) cancelAnimationFrame(this.windowFrame);
    this.windowFrame = null;
    this.headerActionsEl?.remove();
    this.headerActionsEl = null;
    this.scanProgress = {
      running: false,
      current: this.scanProgress.current,
      total: this.scanProgress.total,
      matched: this.scanProgress.matched,
      phase: "cancelled",
    };
    this.contentEl.empty();
  }

  private isCurrentScan(generation: number, controller: AbortController, session?: number): boolean {
    return this.scanGeneration === generation
      && this.scanAbortController === controller
      && !controller.signal.aborted
      && (session === undefined || this.isModalSessionCurrent(session));
  }

  public hasBoundNoteIndex(): boolean {
    return this.noteIndex !== null && this.offNoteIndex !== null;
  }

  public flushPendingRefreshIfShown(): void {
    if (!this.refreshDirtyWhileHidden || !this.isViewShown()) return;
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    this.refreshDirtyWhileHidden = false;
    this.scheduleDebouncedRefresh(0);
  }

  private isViewShown(): boolean {
    if (!this.contentEl?.isConnected) return false;
    const el = this.contentEl as HTMLElement & { isShown?: () => boolean };
    return typeof el.isShown === "function" ? el.isShown() : true;
  }

  private scheduleDebouncedRefresh(delayMs = 200): void {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session) || !this.contentEl.isConnected) return;
    if (!this.isViewShown()) {
      this.refreshDirtyWhileHidden = true;
      return;
    }
    this.refreshDirtyWhileHidden = false;
    const generation = ++this.scanGeneration;
    this.scanAbortController?.abort();
    const controller = new AbortController();
    this.scanAbortController = controller;
    if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
    this.vaultRefreshTimer = window.setTimeout(() => {
      this.vaultRefreshTimer = null;
      void this.refreshFromVault(generation, controller, session);
    }, delayMs);
  }

  /** Batch external edits without resetting the mounted page's interaction state. */
  public scheduleVaultRefresh(path: string, oldPath?: string): void {
    this.invalidateRow(path);
    if (oldPath) {
      this.invalidateRow(oldPath);
      if (this.selectedRowPath === oldPath) this.selectedRowPath = path;
      if (this.projectFilter === oldPath) this.projectFilter = path;
    }
    // A provenance sidecar affects its source row as well as its own row.
    if (isLegacyProvenanceSidecarPath(path)) this.indexCache.rows.clear();
    this.scheduleDebouncedRefresh(200);
  }

  private refreshAfterIndexChange(): void {
    if (!this.noteIndex) return;
    const includeExports = this.noteIndex.includeExports;
    const scopeChanged = this.includeExports !== includeExports;
    this.includeExports = includeExports;
    this.updateFilterControls();
    if (scopeChanged) {
      this.indexCache.settled = undefined;
      this.renderFilterChips();
    }
    this.scheduleDebouncedRefresh(200);
  }

  private bindNoteIndexSubscription(): void {
    const index = this.noteIndex ?? getVaultNoteIndex(this.app);
    if (!index) return;
    this.noteIndex = index;
    if (this.offNoteIndex) return;
    this.includeExports = index.includeExports;
    this.offNoteIndex = index.subscribe(() => this.refreshAfterIndexChange());
    this.offNoteIndexPathChanges = index.subscribePathChanges((change) => {
      if (change.type === "delete") {
        if (change.descendants) {
          for (const cachedPath of [...this.indexCache.rows.keys()]) {
            if (cachedPath === change.path || cachedPath.startsWith(`${change.path}/`)) {
              this.invalidateRow(cachedPath);
            }
          }
          this.indexCache.settled = undefined;
        } else {
          this.invalidateRow(change.path);
        }
      } else if (change.type === "rename") {
        if (change.descendants) {
          this.indexCache.rows.clear();
          this.indexCache.settled = undefined;
        } else {
          this.invalidateRow(change.oldPath);
          this.invalidateRow(change.newPath);
          if (this.selectedRowPath === change.oldPath) this.selectedRowPath = change.newPath;
          if (this.projectFilter === change.oldPath) this.projectFilter = change.newPath;
        }
      }
    });
  }

  private async refreshFromVault(generation: number, controller: AbortController, session: number): Promise<void> {
    try {
      const checks = notebookReviewChecks();
      const rows = await this.collectRows(undefined, { generation, controller, session, sourceFirst: true, checks });
      if (!this.isCurrentScan(generation, controller, session) || !this.contentEl.isConnected) return;
      // Capture immediately before the synchronous commit. Later user focus
      // choices during the scan are authoritative; no deferred focus ticket.
      const restoreFocus = this.captureNotebookFocus();
      this.rows = rows;
      this.scanProgress = { running: false, current: rows.length, total: rows.length, matched: rows.length, phase: "complete" };
      this.applyFilters();
      // A vault change can move a row out of a chip ("Verified") without changing the row count.
      this.renderContextChips();
      this.renderTable();
      const selected = rows.find((row) => row.path === this.selectedRowPath);
      // Clicking a row selects it without opening the detail panel; only
      // refresh the panel when it is already showing.
      if (selected) {
        if (!this.detailEl.hasClass("is-empty")) this.renderDetail(selected);
      } else {
        this.stopEvidenceDetail?.();
        this.stopEvidenceDetail = undefined;
        this.selectedRowPath = null;
        this.detailEl.empty();
        this.detailEl.addClass("is-empty");
      }
      this.revealProjectEntryReview();
      this.renderScanStatus();
      restoreFocus();
      await this.finishReviewChecks(rows, checks, controller.signal, session);
    } catch (error) {
      if (this.isCurrentScan(generation, controller, session)) this.renderScanStatus(error instanceof Error ? error.message : String(error));
    } finally {
      if (this.scanAbortController === controller) this.scanAbortController = null;
    }
  }

  private async startScan(
    generation: number,
    controller: AbortController,
    session = this.captureModalSession(),
  ): Promise<void> {
    if (!this.isCurrentScan(generation, controller, session)) return;
    const total = this.noteIndex
        ? await this.noteIndex.ensureReady().then(() => this.noteIndex!.query({
          includeExports: true,
          excludeShareExports: true,
          includeUiFixtures: Boolean((globalThis as any).__molbioIncludeUiFixtures),
        }).length)
      : this.app.vault.getFiles().length;
    if (!this.isCurrentScan(generation, controller, session)) return;
    this.scanProgress = {
      running: true,
      current: 0,
      total,
      matched: 0,
      phase: "scanning",
    };
    this.renderScanStatus();
    try {
      const checks = notebookReviewChecks();
      const rows = await this.collectRows((current, total, matched) => {
        if (!this.isCurrentScan(generation, controller, session)) return;
        this.scanProgress = {
          running: true,
          current,
          total,
          matched,
          phase: current >= total ? "finalizing" : "scanning",
        };
        this.renderScanStatus();
      }, { generation, controller, session, checks });
      if (!this.isCurrentScan(generation, controller, session)) return;
      this.rows = rows;
      this.scanProgress = {
        running: false,
        current: this.scanProgress.total,
        total: this.scanProgress.total,
        matched: rows.length,
        phase: "complete",
      };
      this.applyFilters(true);
      this.renderTable();
      this.revealProjectEntryReview();
      this.renderScanStatus();
      await this.finishReviewChecks(rows, checks, controller.signal, session);
    } catch (err) {
      if (!this.isCurrentScan(generation, controller, session)) return;
      this.scanProgress = {
        running: false,
        current: this.scanProgress.current,
        total: this.scanProgress.total,
        matched: this.scanProgress.matched,
        phase: "cancelled",
      };
      const message = err instanceof Error ? err.message : String(err);
      this.renderScanStatus(message);
      notify.error("Notebook scan", err);
    } finally {
      if (this.scanAbortController === controller) this.scanAbortController = null;
    }
  }

  private captureNotebookFocus(): () => void {
    const doc = this.contentEl.ownerDocument;
    const focused = doc?.activeElement as HTMLElement | null;
    if (!focused || !this.contentEl.contains(focused)) return () => {};
    const path = focused.closest<HTMLElement>("tr[data-path]")?.dataset.path;
    return () => {
      if (focused.isConnected || doc.activeElement !== doc.body) return;
      const replacement = Array.from(this.contentEl.querySelectorAll<HTMLElement>(focused.tagName)).find(el =>
        el.closest<HTMLElement>("tr[data-path]")?.dataset.path === path &&
        el.className === focused.className && el.getAttribute("aria-label") === focused.getAttribute("aria-label") && el.textContent === focused.textContent);
      const rowFallback = path && Array.from(this.tableBody.querySelectorAll<HTMLElement>("tr[data-path]")).find(row => row.dataset.path === path);
      (replacement ?? (rowFallback || this.contentEl.querySelector<HTMLElement>(".molbio-notebook-search")))?.focus({ preventScroll: true });
    };
  }

  private applyReviewStanding(row: NotebookRow): void {
    if (row.kind === "plasmid" && (row.verifications.length || savedDirectReview(row.frontmatter))) {
      const verdict = notebookRowVerification(row);
      row.review = withDirectReviewStanding(row.review, row.directReview, verdict);
      row.reviewBadges = row.reviewBadges.filter(badge => badge !== "verification-needed");
      if (verdict !== "verified") row.reviewBadges.push("verification-needed");
    }
    this.indexRowSearch(row);
  }

  private async finishReviewChecks(rows: NotebookRow[], checks: NotebookReviewChecks, signal: AbortSignal, session: number): Promise<void> {
    if (!checks.pending.size && !checks.directPending.size) return;
    const affected = new Map<string, NotebookRow[]>();
    for (const row of rows) for (const path of [...row.checkingReviews ?? [], ...row.directReview === "checking" ? [row.path] : []]) {
      const linked = affected.get(path) ?? [];
      if (!linked.includes(row)) linked.push(row);
      affected.set(path, linked);
    }
    // One redraw per batch of results: each redraw rebuilds the chips, so a check per construct would rebuild them once per construct.
    const settled = (paths: readonly string[]) => {
      if (signal.aborted || this.rows !== rows || !this.isModalSessionCurrent(session) || !this.contentEl.isConnected) return;
      const linked = new Set(paths.flatMap(path => affected.get(path) ?? []));
      if (!linked.size) return;
      const restoreFocus = this.captureNotebookFocus();
      for (const row of linked) {
        if (!row.file) continue;
        Object.assign(row, notebookMsaReviews(this.app, row.file, row.frontmatter, row.content, checks));
        this.applyReviewStanding(row);
        row.savedViews = new Set(NOTEBOOK_HOME_FRONT_DOOR_VIEWS
          .filter(view => notebookRowMatchesSavedView(row, view.id)).map(view => view.id));
      }
      this.applyFilters();
      this.renderContextChips();
      this.renderHeader();
      this.renderBodyOnly(false, true);
      // An open details pane shows the verdict it was drawn with, so it follows the check.
      const open = [...linked].find(row => row.path === this.selectedRowPath);
      if (open && !this.detailEl.hasClass("is-empty")) this.renderDetail(open);
      restoreFocus();
    };
    const ready = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (ready.size) settled([...ready]);
      ready.clear();
    };
    const publish = (path: string) => {
      if (signal.aborted) return;
      ready.add(path);
      timer ??= setTimeout(flush, 16);
    };
    try {
      await Promise.all([this.readReviewChecks(checks, signal, publish), this.readDirectChecks(checks, signal, publish)]);
    } finally { flush(); }
  }

  private readDirectChecks(checks: NotebookReviewChecks, signal?: AbortSignal, onResult?: (path: string) => void): Promise<void> {
    const notes = [...checks.directPending].flatMap(path => checks.directNotes.get(path) ?? []);
    return checkNotebookDirectReviews(this.app, notes, (path, state) => {
      checks.directPending.delete(path);
      checks.direct.set(path, state);
      onResult?.(path);
    }, signal);
  }

  private readReviewChecks(checks: NotebookReviewChecks, signal?: AbortSignal, onResult?: (path: string) => void): Promise<void> {
    return checkNotebookAlignments(this.app, checks.pending, (path, evidence) => {
      checks.pending.delete(path);
      if (evidence) {
        for (const [review, hashes] of evidence) checks.hashes.set(review, hashes);
        for (const hash of evidence.sourceEvidenceHashes ?? []) checks.hashes.sourceEvidenceHashes.add(hash);
      } else checks.failed.add(path);
      onResult?.(path);
    }, signal);
  }

  private async collectRows(
    onProgress?: (current: number, total: number, matched: number, partialRows?: NotebookRow[]) => void,
    scanContext?: { generation: number; controller: AbortController; session: number; sourceFirst?: boolean; checks?: NotebookReviewChecks },
  ): Promise<NotebookRow[]> {
    const isCurrent = (): boolean => scanContext == null
      || this.isCurrentScan(scanContext.generation, scanContext.controller, scanContext.session);
    const rows: NotebookRow[] = [];
    let indexEntries: VaultNoteIndexEntry[] | null = null;
    let exportRoots: ReadonlySet<string>;
    let files: TFile[];
    if (this.noteIndex) {
      await this.noteIndex.ensureReady();
      this.includeExports = this.noteIndex.includeExports;
      const includeUiFixtures = Boolean((globalThis as any).__molbioIncludeUiFixtures);
      indexEntries = this.noteIndex.query({ includeExports: true, includeUiFixtures, excludeShareExports: true });
      files = indexEntries.map((entry) => entry.file);
      exportRoots = this.noteIndex.getExportRoots();
    } else {
      files = this.app.vault.getFiles() as TFile[];
      exportRoots = exportRootsFromPaths(files.map((file) => file.path));
    }
    const includeUiFixtures = Boolean((globalThis as any).__molbioIncludeUiFixtures);
    const notebookTemplatesFolder = entryTemplatesFolder(this.app);
    const scopeOptions = { excludeShareExports: true, exportRoots, notebookTemplatesFolder };
    const recheckAttachmentInScope = (file: TFile, link: string): boolean => {
      if (!isDefaultScopePath(file.path, scopeOptions)) return false;
      const target = this.app.metadataCache.getFirstLinkpathDest?.(link, file.path);
      return !!target && isDefaultScopePath(target.path, scopeOptions)
        && !isResearchFrontmatterPrivate(this.app.metadataCache.getFileCache(target)?.frontmatter);
    };
    const entryByPath = new Map(indexEntries?.map((entry) => [entry.path, entry]));
    this.excludedExportCount = 0;
    const attachmentNames = new Map<string, string[]>();
    const fingerprints = new Map(files.map((file) => {
      const entry = entryByPath.get(file.path);
      const cache = this.app.metadataCache.getFileCache(file);
      const names = notebookAttachmentNames(cache, entry?.sourceText, link => recheckAttachmentInScope(file, link));
      if (names) attachmentNames.set(file.path, names);
      return [file.path, this.fingerprintForFile(file, entry, cache, names)] as const;
    }));
    const sortedExportRoots = [...exportRoots].sort();
    const snapshotFingerprint = JSON.stringify([
      this.includeExports,
      includeUiFixtures,
      sortedExportRoots,
      notebookTemplatesFolder,
      [...fingerprints],
    ]);
    const settled = this.indexCache.settled;
    const checks = scanContext?.checks ?? notebookReviewChecks();
    if (settled?.fingerprint === snapshotFingerprint && settled.reviewTargets) {
      this.excludedExportCount = settled.excludedExportCount;
      this.exportsCountEl?.setText(`Include exports (${this.excludedExportCount})`);
      if (settled.reviewTargets.pending.length === 0 && settled.reviewTargets.directPending.length === 0) {
        this.reviewEvidenceHashes = checks.hashes;
        return settled.rows;
      }
      checks.forward = new Map(settled.reviewTargets.forward);
      for (const path of settled.reviewTargets.pending) checks.pending.add(path);
      for (const [path, directNote] of settled.reviewTargets.directNotes) {
        checks.directPending.add(path);
        checks.directNotes.set(path, directNote);
      }
      if (!scanContext?.checks && checks.pending.size) await this.readReviewChecks(checks, scanContext?.controller.signal);
      if (!scanContext?.checks && checks.directPending.size) await this.readDirectChecks(checks, scanContext?.controller.signal);
      if (!isCurrent()) return [];
      this.reviewEvidenceHashes = checks.hashes;
      let changed = false;
      const same = (a: readonly string[], b: readonly string[] | undefined): boolean =>
        a.length === (b?.length ?? 0) && a.every((path, index) => path === b?.[index]);
      const rows = settled.rows.map((row) => {
        if (!row.file) return row;
        const reviews = notebookMsaReviews(this.app, row.file, row.frontmatter, row.content, checks);
        if (same(reviews.verifications, row.verifications) && same(reviews.unverdictedReviews, row.unverdictedReviews)
          && same(reviews.outdatedReviews, row.outdatedReviews) && same(reviews.uncheckedReviews, row.uncheckedReviews)
          && same(reviews.warningReviews, row.warningReviews) && same(reviews.checkingReviews, row.checkingReviews)
          && reviews.reviewCheckFailed === row.reviewCheckFailed && reviews.directReview === row.directReview) return row;
        changed = true;
        const next = { ...row, ...reviews };
        // Saved-view membership follows the linked reviews' current verdicts.
        this.applyReviewStanding(next);
        next.savedViews = new Set(NOTEBOOK_HOME_FRONT_DOOR_VIEWS
          .filter((view) => notebookRowMatchesSavedView(next, view.id)).map((view) => view.id));
        return next;
      });
      if (changed) settled.rows = rows;
      return settled.rows;
    }
    const reviewFiles = files.filter(file => file.extension.toLowerCase() === "md" && isDefaultScopePath(file.path,
      { includeExports: this.includeExports, includeUiFixtures, excludeShareExports: true, exportRoots, notebookTemplatesFolder }));
    checks.forward = savedAlignmentForwardLinks(this.app, reviewFiles);
    for (const file of reviewFiles) {
      const frontmatter = entryByPath.get(file.path)?.frontmatter ?? undefined;
      for (const path of savedAlignmentPaths(this.app, file, frontmatter, checks.forward.get(file.path))) checks.pending.add(path);
      if (readMsaVerificationSnapshot(this.app, file)?.evidenceHash) checks.pending.add(file.path);
      const direct = frontmatter ?? this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (savedDirectReview(direct)) {
        checks.directPending.add(file.path);
        checks.directNotes.set(file.path, { path: file.path, frontmatter: direct });
      }
    }
    const reviewTargets = {
      forward: new Map(checks.forward),
      pending: [...checks.pending],
      directNotes: [...checks.directNotes.entries()],
      directPending: [...checks.directPending],
    };
    if (!scanContext?.checks && checks.pending.size) await this.readReviewChecks(checks, scanContext?.controller.signal);
    if (!scanContext?.checks && checks.directPending.size) await this.readDirectChecks(checks, scanContext?.controller.signal);
    if (!isCurrent()) return [];
    this.reviewEvidenceHashes = checks.hashes;
    for (const path of this.indexCache.rows.keys()) {
      if (!fingerprints.has(path)) this.indexCache.rows.delete(path);
    }
    for (let i = 0; i < files.length; i++) {
      if (!isCurrent()) break;
      const file = files[i];
      const ext = file.extension.toLowerCase();
      if (!["md", "canvas", "ab1", "abi", "scf"].includes(ext)) continue;
      const indexedEntry = entryByPath.get(file.path);
      if (indexedEntry?.isExport) this.excludedExportCount++;
      else if (!indexedEntry && isDefaultScopePath(file.path, { includeExports: true, includeUiFixtures, excludeShareExports: true, exportRoots, notebookTemplatesFolder })
        && !isDefaultScopePath(file.path, { includeUiFixtures, excludeShareExports: true, exportRoots, notebookTemplatesFolder })) this.excludedExportCount++;
      if (indexedEntry
        ? (!this.includeExports && indexedEntry.isExport)
        : !isDefaultScopePath(file.path, { includeExports: this.includeExports, includeUiFixtures, excludeShareExports: true, exportRoots, notebookTemplatesFolder })) {
        continue;
      }

      const readMtime = file.stat.mtime;
      const fingerprint = fingerprints.get(file.path)!;
      const cached = this.indexCache.rows.get(file.path);
      if (cached?.fingerprint === fingerprint) {
        rows.push({ ...cached.row, file,
          ...notebookMsaReviews(this.app, file, cached.row.frontmatter, cached.row.content, checks),
        });
        if (i > 0 && i % 100 === 0) {
          onProgress?.(i + 1, files.length, rows.length);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        continue;
      }

      const cache = this.app.metadataCache.getFileCache(file);
      let fm = (indexedEntry?.frontmatter ?? cache?.frontmatter) as Record<string, unknown> | undefined;
      let content = "";
      if (ext === "md" || ext === "canvas") {
        if (indexedEntry?.notebookRelevant === false) continue;
        if (indexedEntry?.sourceText !== undefined) {
          content = indexedEntry.sourceText;
          if (scanContext?.sourceFirst && ext === "md") fm = parseSourceFrontmatter(content).frontmatter ?? fm;
        } else {
          try {
            content = await (scanContext?.sourceFirst ? this.app.vault.read(file) : this.app.vault.cachedRead(file));
            if (scanContext?.sourceFirst && ext === "md") fm = parseSourceFrontmatter(content).frontmatter ?? undefined;
          } catch {
            content = "";
          }
        }
      }
      if (!isCurrent()) break;

      const internalFm = readCloningNoteMetadata(content, fm ?? null);
      const parsed = ext === "md" ? this.parsePlasmid(content) : null;
      const kind = indexedEntry?.notebookKind ?? this.inferKind(file, fm, content, parsed != null);
      if (indexedEntry?.notebookRelevant === false
        || (kind === "other" && !this.looksMolBioRelated(fm, content, file))) continue;

      const activity = file instanceof TFile && ext === "md"
        ? await readActivityAsync(this.app, file, { sourceFrontmatter: fm ?? null, sourceText: content })
        : [];
      if (!isCurrent()) break;
      const legacyActivity = file instanceof TFile && !isLegacyProvenanceSidecarPath(file.path)
        ? readLegacyFrontmatterActivity(this.app, file)
        : [];
      const tags = extractTags(fm, cache?.tags);
      const { parents, operation, operationStatus, reviewState } = notebookEntryReviewFields(fm, extractParentNotes(fm, content, this.app, file.path));
      const hasLastActivity = Object.prototype.hasOwnProperty.call(internalFm, "molbio-last-activity");
      const lastActivity = hasLastActivity
        ? asString(internalFm["molbio-last-activity"])
        : activity[0]?.time ?? null;
      const length = parsed?.length ?? asNumber(internalFm["molbio-length"]) ?? asNumber(fm?.length);
      const sequenceLength = parsed?.sequence?.length ?? null;
      const topology = parsed?.topology ?? asString(internalFm["molbio-topology"]) ?? asString(fm?.topology);
      const gc = parsed?.sequence ? gcContent(parsed.sequence) : asNumber(internalFm["molbio-gc"])
        ?? asNumber(fm?.["gc-percent"]);
      const featureCount = (parsed ? plasmidFeatureCount(parsed) : null) ?? asNumber(internalFm["molbio-feature-count"])
        ?? asNumber(internalFm["molbio-features"]) ?? asNumber(fm?.["feature-count"]);
      const hasSequence = indexedEntry?.sequencePresent
        ?? (parsed ? !!parsed.sequence : typeof internalFm["molbio-has-sequence"] === "boolean"
          ? Boolean(internalFm["molbio-has-sequence"])
          : typeof fm?.["has-sequence"] === "boolean" ? Boolean(fm["has-sequence"]) : null);
      // The Verified lane promises current direct evidence (or a separately
      // rechecked MSA below). A generic legacy label is descriptive metadata,
      // not a Sanger evidence record.
      const verification = effectiveCanonicalDirectVerification(fm);
      const verificationDetails = this.verificationDetails(fm);
      // A relationship alone cannot populate the Verified view. Recheck each
      // review's verdict, including when a source edit left an old reverse link.
      const reviews = notebookMsaReviews(this.app, file, fm, content, checks);
      const nodeRole = effectiveMolBioNodeRole(internalFm, kind);
      const nodeState = effectiveMolBioNodeState(internalFm, {
        hasSequence: hasSequence ?? undefined,
        verificationStatus: verification,
      });
      const reviewBadges = kind === "plasmid"
        ? effectivePlasmidReviewBadges(internalFm, {
          hasSequence: hasSequence === true,
          verificationStatus: verification,
          featureCount: featureCount ?? 0,
        })
        : explicitStringList(internalFm["molbio-review-badges"]);
      const rawActivityCount = Object.prototype.hasOwnProperty.call(internalFm, "molbio-activity-count")
        ? internalFm["molbio-activity-count"]
        : fm?.["activity-count"] ?? fm?.activity_count;
      const activityCount = typeof rawActivityCount === "number" && Number.isFinite(rawActivityCount)
        ? rawActivityCount
        : activity.length;
      // Inventory's authoritative identity key is `id`, with legacy aliases
      // accepted by the inventory engine. Treat it as the notebook identity
      // too; adding a second random molbio_id would create two competing IDs.
      const molbioId = notebookEntryIdentity(kind, fm, internalFm);
      const reviewedAt = asString(fm?.["molbio-reviewed-at"]);
      const researchKind = researchKindForFrontmatter(fm);
      const staleMetadata = kind === "plasmid" && (
        internalFm["molbio-last-sync"] == null
        || (internalFm["molbio-gc"] == null && fm?.["gc-percent"] == null)
        || (internalFm["molbio-features"] == null && internalFm["molbio-feature-count"] == null && fm?.["feature-count"] == null)
        || (internalFm["molbio-has-sequence"] == null && fm?.["has-sequence"] == null)
      );
      const display = noteDisplayName({
        path: file.path,
        frontmatter: fm,
        constructName: kind === "plasmid" ? parsed?.name : null,
        preferBasename: kind === "plasmid",
      });
      const summary = this.summaryFor(kind, length, topology, gc, featureCount, hasSequence, parents, operation, internalFm);
      const rowSummary = display.secondary ? `${display.secondary} · ${summary}` : summary;

      const outdatedLibraryAnnotations = parsed ? findLibraryAnnotationUpdates(parsed).map((update) => update.message) : [];
      const row: NotebookRow = {
        kind,
        name: display.title,
        path: file.path,
        folder: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "/",
        tags,
        length,
        topology,
        featureCount,
        hasSequence,
        verification,
        ...reviews,
        molbioId,
        parents,
        operation,
        operationStatus,
        nodeRole,
        nodeState,
        reviewBadges,
        lineageDepth: asNumber(internalFm["molbio-lineage-depth"]) ?? asNumber(fm?.["lineage-depth"]),
        lastActivity,
        activityCount,
        legacyActivityCount: legacyActivity.length,
        activities: activity,
        staleMetadata,
        outdatedLibraryAnnotations,
        review: analyzeNotebookSubject({
          kind,
          name: display.title,
          path: file.path,
          frontmatter: internalFm,
          content,
          outdatedLibraryAnnotations,
          molbioId,
          length,
          sequenceLength,
          hasSequence,
          malformedBiologicalRecord: kind === "plasmid" && /```plasmid\b/i.test(content) && parsed === null,
          staleMetadata,
          parents,
          operation,
          operationStatus,
          verification,
          activity,
        }),
        reviewState,
        reviewedAt,
        researchKind,
        verificationDetails,
        frontmatter: fm,
        content,
        searchText: "",
        searchFields: {
          name: display.title,
          aliases: [fm?.aliases ?? fm?.alias].flat().filter((value): value is string => typeof value === "string"),
          attachments: indexedEntry?.sourceText === undefined
            ? notebookAttachmentNames(cache, content, link => recheckAttachmentInScope(file, link))
            : attachmentNames.get(file.path),
          headings: [],
          projectFolder: researchKind === "project" ? file.path.split("/").slice(-2, -1)[0] : undefined,
        },
        about: "",
        sequenceLength,
        malformedBiologicalRecord: kind === "plasmid" && /```plasmid\b/i.test(content) && parsed === null,
        file,
        readMtime,
        summary: rowSummary,
      };
      row.about = this.aboutFor(row);
      rows.push(row);
      this.indexCache.rows.set(file.path, {
        fingerprint,
        row: { ...row, file: null },
      });

      if (i > 0 && i % 25 === 0) {
        onProgress?.(i + 1, files.length, rows.length);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    this.exportsCountEl?.setText(`Include exports (${this.excludedExportCount})`);
    if (!isCurrent()) return rows;
    const visible = withoutRepresentedTraces(this.app, rows, row => {
      const indexed = entryByPath.get(row.path);
      if (indexed) return indexed.notebookKind === "trace" ? indexed.frontmatter ?? {} : null;
      if (!row.content) return null;
      const fm = parseSourceFrontmatter(row.content).frontmatter;
      return classifyNotebookKind({ frontmatter: fm, content: row.content, path: row.path }) === "trace" ? fm ?? {} : null;
    });
    const prepared = this.prepareRows(visible);
    this.indexCache.settled = { fingerprint: snapshotFingerprint, rows: prepared, excludedExportCount: this.excludedExportCount, reviewTargets };
    return prepared;
  }

  private fingerprintForFile(file: TFile, entry: VaultNoteIndexEntry | undefined, cache: CachedMetadata | null, attachments?: string[]): string {
    const mtime = entry?.mtime ?? file.stat.mtime;
    const size = entry?.size ?? file.stat.size;
    const frontmatter = entry?.frontmatter ?? cache?.frontmatter ?? null;
    return `${file.path}:${mtime}:${size}:${JSON.stringify([frontmatter, attachments])}`;
  }

  private prepareRows(rows: NotebookRow[]): NotebookRow[] {
    const context = notebookEntryReviewContext(rows);
    const referencedTracePaths = new Set(rows.flatMap((row) => row.file
      ? readMsaVerificationSnapshot(this.app, row.file)?.reviewedSources?.map((source) => source.path) ?? []
      : []));
    const pathLookup = buildPathLookup(this.app, context.knownNotePaths);
    const lineageDepths = computeMolBioLineageDepths(rows.map((row) => ({
      path: row.path,
      parentPaths: row.parents
        .map((parent) => pathLookup.resolveLink(parent, row.path)?.file.path ?? parent),
    })));
    for (const row of rows) {
      if (row.lineageDepth == null) row.lineageDepth = lineageDepths.get(row.path) ?? null;
      row.review = analyzeNotebookSubject({
        kind: row.kind,
        name: row.name,
        path: row.path,
        frontmatter: readCloningNoteMetadata(row.content, row.frontmatter),
        content: row.content,
        outdatedLibraryAnnotations: row.outdatedLibraryAnnotations,
        molbioId: row.molbioId,
        length: row.length,
        sequenceLength: row.sequenceLength,
        hasSequence: row.hasSequence,
        malformedBiologicalRecord: row.malformedBiologicalRecord,
        staleMetadata: row.staleMetadata,
        parents: row.parents,
        operation: row.operation,
        operationStatus: row.operationStatus,
        verification: row.verification,
        activity: row.activities,
      }, {
        ...context,
        referencedTracePaths,
      });
      this.applyReviewStanding(row);
      row.savedViews = new Set(NOTEBOOK_HOME_FRONT_DOOR_VIEWS
        .filter((view) => notebookRowMatchesSavedView(row, view.id)).map((view) => view.id));
    }
    return rows.sort((a, b) => {
      if (a.review.status !== b.review.status) return a.review.status === "needs-review" ? -1 : 1;
      return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name);
    });
  }

  private verificationDetails(fm: Record<string, unknown> | undefined): string[] {
    const proteinConsequenceRaw = asString(fm?.["molbio-verification-protein-consequence"]);
    const proteinConsequence = proteinConsequenceRaw === "evaluated"
      || proteinConsequenceRaw === "indeterminate"
      || proteinConsequenceRaw === "not-evaluated"
      ? proteinConsequenceRaw
      : null;
    const details = [
      asString(fm?.["molbio-verification-at"]) ? `at ${asString(fm?.["molbio-verification-at"])}` : null,
      asString(fm?.["molbio-verification-trace"]) ? `trace ${asString(fm?.["molbio-verification-trace"])}` : null,
      asString(fm?.["molbio-verification-sample"]) ? `sample ${asString(fm?.["molbio-verification-sample"])}` : null,
      asString(fm?.["molbio-verification-reference"]) ? `reference ${asString(fm?.["molbio-verification-reference"])}` : null,
      asNumber(fm?.["molbio-verification-identity"]) != null ? `${asNumber(fm?.["molbio-verification-identity"])}% identity` : null,
      asNumber(fm?.["molbio-verification-length"]) != null ? `${asNumber(fm?.["molbio-verification-length"])} bp aligned` : null,
      asNumber(fm?.["molbio-verification-mismatches"]) != null ? `${asNumber(fm?.["molbio-verification-mismatches"])} mismatches` : null,
      asNumber(fm?.["molbio-verification-insertions"]) != null ? `${asNumber(fm?.["molbio-verification-insertions"])} insertions` : null,
      asNumber(fm?.["molbio-verification-deletions"]) != null ? `${asNumber(fm?.["molbio-verification-deletions"])} deletions` : null,
      proteinConsequence
        ? `protein consequence ${proteinConsequence.replace(/-/g, " ")}`
        : null,
      typeof fm?.["molbio-verification-frameshift"] === "boolean"
        ? `unvalidated frameshift flag ${fm["molbio-verification-frameshift"] ? "yes" : "no"}`
        : null,
      asString(fm?.["molbio-verification-report"]) ? `report ${asString(fm?.["molbio-verification-report"])}` : null,
      asString(fm?.["molbio-verification-summary"]),
    ].filter((value): value is string => value != null && value.trim().length > 0);
    return details;
  }

  private indexRowSearch(row: NotebookRow): void {
    const truncated = row.content.length > NOTEBOOK_SEARCH_BODY_LIMIT;
    let bodyEnd = truncated ? NOTEBOOK_SEARCH_BODY_LIMIT : row.content.length;
    const lastCodeUnit = row.content.charCodeAt(bodyEnd - 1);
    if (truncated && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) bodyEnd--;
    const source = row.content.slice(0, bodyEnd);
    const body = normalizeNotebookSearchText(source);
    const prefix = normalizeNotebookSearchText([row.kind, row.name, row.searchFields.aliases.join(" ")].join(" "));
    const metadata = normalizeNotebookSearchText([
      row.path,
      row.folder,
      row.tags.join(" "),
      row.parents.join(" "),
      row.operation ?? "",
      row.summary,
      row.hasSequence === false ? MAP_ONLY_SEARCH_ALIAS : "",
      row.verification,
      row.researchKind ?? "",
      row.verificationDetails.join(" "),
      row.reviewState,
      row.review.status,
      row.searchFields.attachments?.join("\n"),
      frontmatterSearchText(row.frontmatter),
      row.review.badges.map(reviewBadgeLabel).join(" "),
      row.review.reasons.map((item) => `${item.label} ${item.detail} ${item.action} ${item.remediation?.actionLabel ?? ""}`).join(" "),
      row.activities.map((entry) => [
        entry.action ?? "",
        entry.detail ?? "",
        entry.by ?? "",
        entry.metadata?.actorClient ?? "",
        entry.metadata?.operationId ?? "",
        entry.metadata?.outputNotePath ?? "",
        entry.metadata?.reportPath ?? "",
        entry.metadata?.provenancePath ?? "",
        entry.metadata?.fullOutputName ?? "",
        entry.metadata?.displayName ?? "",
        entry.metadata?.outputFileStem ?? "",
        entry.metadata?.resultStatus ?? "",
      ].join(" ")).join(" "),
    ].join(" "));
    // A separator keeps a truncated line from forming a phrase with the path.
    row.searchText = `${prefix} ${body}${truncated ? "\n" : " "}${metadata}`;
    const start = prefix.length + 1;
    row.searchFields = {
      ...row.searchFields,
      headings: Array.from(source.matchAll(/^#{1,6}\s+(.+)$/gm), (match) => match[1]),
      body: { text: row.searchText, start, end: start + body.length },
    };
  }

  private parsePlasmid(content: string) {
    const block = extractFirstPlasmidBlock(content);
    if (!block) return null;
    const parsed = parsePlasmidBlock(block);
    return parsed.ok ? parsed.plasmid : null;
  }

  private inferKind(file: TFile, fm: Record<string, unknown> | undefined, content: string, hasPlasmid: boolean): NotebookKind {
    const kind = classifyNotebookKind({ frontmatter: fm, content, path: file.path, hasPlasmid });
    return kind === "other" && isLegacyProvenanceSidecarPath(file.path) ? "provenance" : kind;
  }

  private looksMolBioRelated(fm: Record<string, unknown> | undefined, content: string, file: TFile): boolean {
    return Boolean(
      fm?.molbio_id
      || fm?.["molbio-kind"]
      || fm?.["molbio-research-kind"]
      || fm?.["molbio-research-schema"]
      || fm?.doi
      || fm?.citekey
      || fm?.artifacts
      || fm?.citation
      || fm?.identifiers
      || fm?.["molbio-operation"]
      || file.basename === "Primers"
      || hasPlasmidBlock(content)
      || /MolBio|```sequence|```protein|Derived from \[\[|DOI:|Citekey:|Raw files:|Processed files:|Remote URL:|RO-Crate|eLabFTW|openBIS/i.test(content),
    );
  }

  private aboutFor(row: NotebookRow): string {
    const about = notebookAboutLine(row);
    // Keep sequence availability visible even when a project/source link or
    // a description replaces the numerical summary in the context column.
    const label = MAP_ONLY_LABEL;
    return row.kind === "plasmid" && row.hasSequence === false && !about.startsWith(label)
      ? `${label} · ${about}`
      : about;
  }

  private summaryFor(
    kind: NotebookKind,
    length: number | null,
    topology: string | null,
    gc: number | null,
    features: number | null,
    hasSequence: boolean | null,
    parents: string[],
    operation: string | null,
    fm?: Record<string, unknown>,
  ): string {
    if (kind === "plasmid") {
      const parts = [
        hasSequence === false ? MAP_ONLY_LABEL : null,
        length != null ? `${length.toLocaleString()} bp` : null,
        topology,
        gc != null ? `GC ${gc.toFixed(1)}%` : null,
        features != null ? `${features} feature${features === 1 ? "" : "s"}` : null,
        hasSequence === true ? "sequence-backed" : null,
      ].filter(Boolean);
      return parts.join(" · ") || "Plasmid note";
    }
    if (kind === "protein") return parents.length ? `Protein derived from ${parents.join(", ")}` : "Protein translation note";
    if (kind === "operation-report") return operation ? `Report from ${operation}` : "Operation report";
    if (kind === "msa") return "Sequence alignment";
    if (kind === "provenance") {
      const source = asString(fm?.source_note) ?? "source note";
      const count = asNumber(fm?.activity_count);
      return `${count != null ? `${count.toLocaleString()} activit${count === 1 ? "y" : "ies"} for ` : "Activity history for "}${source}`;
    }
    if (kind === "primer-library") return "Vault-backed primer database";
    if (kind === "cloning-canvas") return "Cloning strategy canvas";
    if (kind === "trace") return "Sanger trace or verification file";
    if (kind === "inventory") return "Inventory record";
    const researchKind = researchKindForFrontmatter(fm);
    if (researchKind) {
      const parts = [
        researchKindLabel(researchKind),
        asString(fm?.doi) ? `DOI ${asString(fm?.doi)}` : null,
        asString(fm?.citekey) ? `@${asString(fm?.citekey)}` : null,
        asString(fm?.project) ? `project ${asString(fm?.project)}` : null,
        asString(fm?.["molbio-status"]) ?? asString(fm?.status),
      ].filter(Boolean);
      return parts.join(" · ") || `${researchKindLabel(researchKind)} record`;
    }
    return "MolBio-related note";
  }

  private buildUi(): void {
    const { contentEl } = this;
    this.renderHeaderActions();

    this.scanStatusEl = contentEl.createDiv({
      cls: "molbio-notebook-scan-status",
      attr: { "aria-live": "polite" },
    });
    this.renderScanStatus();

    this.tabStripEl = contentEl.createDiv({
      cls: "molbio-notebook-tabs",
      attr: { role: "tablist", "aria-label": "Notebook sections" },
    });
    this.renderTabs();
    // A narrow pane moves the last tabs into More instead of scrolling the strip.
    this.tabStripObserver?.disconnect();
    this.tabStripObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.renderTabs());
    this.tabStripObserver?.observe(this.tabStripEl);

    // One fixed-height lane row: the tab's sub-filters, then its description
    // on one clipped line. Every tab renders it at the same height, so
    // switching tabs never moves the toolbar or the table.
    const laneRow = contentEl.createDiv({ cls: "molbio-notebook-lane-row" });
    this.contextChipsEl = laneRow.createDiv({
      cls: "molbio-notebook-context-chips",
      attr: { role: "group", "aria-label": "Refine results in this tab" },
    });
    this.tabIntroEl = laneRow.createDiv({ cls: "molbio-notebook-tab-intro" });

    // One toolbar row: search, the Filters popover, removable chips for the
    // active filters, a muted result summary, and More actions. Chips and the
    // summary change width only, so the table never moves when a filter does.
    const controls = contentEl.createDiv({ cls: "molbio-notebook-controls" });
    this.buildSearchControl(controls);
    this.buildFilterControl(controls);

    this.filterChipsEl = controls.createDiv({
      cls: "molbio-notebook-filter-chips is-empty",
      attr: { role: "group", "aria-label": "Active filters" },
    });
    this.resultSummaryEl = controls.createSpan({
      cls: "molbio-notebook-result-summary",
      attr: { "aria-live": "polite" },
    });

    const moreBtn = controls.createEl("button", {
      text: "More actions",
      cls: "molbio-notebook-more-actions",
      attr: { type: "button", "aria-haspopup": "menu" },
    });
    moreBtn.addEventListener("click", () => this.showMoreActionsMenu(moreBtn));

    // Keep the collapsed saved-views container mounted for DOM selector compatibility; CSS hides it.
    this.savedViewStripEl = contentEl.createDiv({
      cls: "molbio-notebook-saved-views molbio-notebook-saved-views--collapsed",
      attr: { role: "group", "aria-label": "Saved Notebook filters" },
    });

    this.startPanelEl = contentEl.createDiv({ cls: "molbio-notebook-start-panel" });

    const body = contentEl.createDiv({ cls: "molbio-notebook-body" });
    const tableWrap = body.createDiv({ cls: "molbio-notebook-table-wrap" });
    this.tableWrap = tableWrap;
    const renderWindow = (): void => {
      if (this.windowFrame !== null) return;
      this.windowFrame = requestAnimationFrame(() => {
        this.windowFrame = null;
        if (this.contentEl.isConnected) this.renderBodyOnly(true);
      });
    };
    tableWrap.addEventListener("scroll", renderWindow, { passive: true });
    this.tableObserver?.disconnect();
    this.tableObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(renderWindow);
    this.tableObserver?.observe(tableWrap);
    const table = tableWrap.createEl("table", { cls: "molbio-notebook-table" });
    const colgroup = table.createEl("colgroup");
    for (const { col } of NOTEBOOK_COLUMNS) {
      colgroup.createEl("col", { cls: `molbio-notebook-col-${col}` });
    }
    const thead = table.createEl("thead");
    const header = thead.createEl("tr");
    this.sortHeaderCells = [];
    for (const { col, label, sort } of NOTEBOOK_COLUMNS) {
      const th = header.createEl("th", { cls: `molbio-notebook-th-${col}`, attr: { scope: "col" } });
      if (!sort) {
        th.setText(label);
        continue;
      }
      // The whole cell sorts; the button is its keyboard target. The arrow
      // has a reserved slot, so the label never moves when it appears.
      th.addClass("is-sortable");
      const button = th.createEl("button", { cls: "molbio-notebook-sort-button", attr: { type: "button" } });
      button.createSpan({ cls: "molbio-notebook-sort-label", text: label });
      button.createSpan({ cls: "molbio-notebook-sort-arrow", attr: { "aria-hidden": "true" } });
      th.addEventListener("click", () => this.toggleSort(sort));
      this.sortHeaderCells.push({ key: sort, th });
    }
    this.syncSortHeaders();
    this.tableBody = table.createEl("tbody");
    this.attachTableBodyDelegation();
    this.detailEl = body.createDiv({ cls: "molbio-notebook-detail is-empty" });

    // Previous/Next only render past 250 rows; below the table they never
    // push it down when a filter crosses the page boundary.
    this.paginationEl = contentEl.createDiv({
      cls: "molbio-notebook-pagination is-empty",
      attr: { "aria-label": "Notebook pagination" },
    });

    // New notebook entry and More actions live in the header and toolbar.
    // The footer keeps Close for the dialog; the page view hides it.
    const footer = contentEl.createDiv({ cls: "molbio-notebook-footer" });
    const closeBtn = footer.createEl("button", { text: "Close", cls: "molbio-notebook-footer-close", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());

    this.applyFilters(true);
    this.renderTable();
  }

  /**
   * Put the screen's one primary button next to the title. The modal title
   * sits outside contentEl (in `.modal-header` on current Obsidian), so the
   * previous copy is removed on every rebuild.
   */
  private renderHeaderActions(): void {
    this.headerActionsEl?.remove();
    this.headerActionsEl = null;
    const titleEl = this.titleEl as HTMLElement | undefined;
    if (!titleEl?.parentElement || typeof titleEl.insertAdjacentElement !== "function") return;
    const actions = titleEl.ownerDocument.createElement("div");
    actions.className = "molbio-notebook-header-actions";
    titleEl.insertAdjacentElement("afterend", actions);
    this.headerActionsEl = actions;

    const newMenuBtn = actions.createEl("button", {
      text: "New…",
      cls: "molbio-notebook-new-menu mod-cta",
      attr: { type: "button", "aria-haspopup": "menu" },
    });
    newMenuBtn.addEventListener("click", () => this.showNewMenu(newMenuBtn));
    const homeLink = actions.createEl("button", {
      text: "Open Home",
      attr: { type: "button" },
    });
    homeLink.addEventListener("click", () => this.runCommandAction("open-home"));
    // The same notes as sortable tables (the starter Bases), or an offer to create them.
    const tableViews = actions.createEl("button", {
      text: "Table views",
      cls: "molbio-notebook-header-link",
      attr: { type: "button" },
    });
    tableViews.addEventListener("click", () => this.runCommandAction("open-table-views"));
  }

  private showMenuBelow(menu: Menu, anchor: HTMLElement): void {
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, anchor.ownerDocument);
  }

  private runCommandAction(command: string): void {
    this.close();
    this.executeCommand(command);
  }

  /** Create and import commands menu in the Notebook header. */
  private showNewMenu(anchor: HTMLElement): void {
    const menu = new Menu();
    const addCommand = (title: string, icon: string, command: string): void => {
      menu.addItem((item) => item.setTitle(title).setIcon(icon).onClick(() => this.runCommandAction(command)));
    };
    menu.addItem((item) => item.setTitle("Notebook entry…").setIcon("notebook-pen")
      .onClick(() => { this.close(); new NotebookEntryModal(this.app).open(); }));
    addCommand("Start with a sequence", "dna", "new-plasmid");
    addCommand("Project record…", "folder-kanban", "new-project-record");
    menu.addSeparator();
    addCommand("Import FASTA…", "file-input", "import-fasta");
    addCommand("Import GenBank…", "file-input", "import-genbank");
    addCommand("Import from NCBI or Addgene…", "download", "import-accession");
    addCommand("Import Sanger trace…", "activity", "import-ab1");
    addCommand("Import article from DOI…", "book-open", "import-article-doi");
    this.showMenuBelow(menu, anchor);
  }

  private showMoreActionsMenu(anchor: HTMLElement): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("Sync visible metadata")
        .setIcon("refresh-ccw")
        .onClick(() => void this.syncVisibleMetadata()),
    );
    menu.addItem((item) =>
      item
        .setTitle("Create relationship canvas")
        .setIcon("layout-grid")
        .onClick(() => void this.createRelationshipCanvas()),
    );
    menu.addItem((item) =>
      item
        .setTitle("Export metadata CSV")
        .setIcon("file-down")
        .onClick(() => void this.exportCsv()),
    );
    menu.addItem((item) =>
      item
        .setTitle("Share project package")
        .setIcon("package")
        .onClick(() => this.runCommandAction("export-ro-crate-package")),
    );
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("Run an operation").setIcon("play").onClick(() => this.setTab("operations")));
    menu.addItem((item) => item.setTitle("Open module manager").setIcon("blocks").onClick(() => this.openModuleManager()));
    this.showMenuBelow(menu, anchor);
  }

  private buildSearchControl(controls: HTMLElement): void {
    const search = controls.createEl("input", {
      cls: "molbio-notebook-search",
      attr: {
        type: "search",
        name: "molbio-notebook-search",
        autocomplete: "off",
        placeholder: "Search notes and attachment names…",
        "aria-label": "Search Notebook",
      },
    }) as HTMLInputElement;
    const applySearch = rafDebounce(() => {
      if (!search.isConnected) return;
      this.query = normalizeNotebookSearchQuery(search.value);
      clearSearch.hidden = !search.value;
      this.syncSortHeaders();
      this.applyFilters(true, this.updateContextChipCounts());
      this.renderBodyOnly();
    });
    const clearSearch = controls.createEl("button", {
      text: "×", cls: "molbio-notebook-search-clear",
      attr: { type: "button", "aria-label": "Clear search" },
    });
    search.value = this.query;
    clearSearch.hidden = !search.value;
    const clear = (): void => { search.value = ""; applySearch(); search.focus(); };
    clearSearch.addEventListener("click", clear);
    search.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && search.value) {
        event.preventDefault();
        event.stopPropagation();
        clear();
      }
    });
    search.addEventListener("input", applySearch);
  }

  /**
   * Filters button plus a popover that holds every narrowing control. The
   * popover is absolutely positioned, so opening it never reflows the table.
   */
  private buildFilterControl(parent: HTMLElement): void {
    this.bindNoteIndexSubscription();
    const anchor = parent.createDiv({ cls: "molbio-notebook-filter-anchor" });
    const panelId = `molbio-notebook-filters-${Math.random().toString(36).slice(2, 8)}`;
    const button = anchor.createEl("button", {
      cls: "molbio-notebook-filter-button",
      attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false", "aria-controls": panelId },
    });
    button.createSpan({ text: "Filters" });
    button.createSpan({ cls: "molbio-notebook-filter-count" });
    this.filterButtonEl = button;
    button.addEventListener("click", () => {
      if (this.filterPanelEl?.hidden === false) this.closeFilterPanel(true);
      else this.openFilterPanel();
    });

    const panel = anchor.createDiv({
      cls: "molbio-notebook-filter-panel",
      attr: { id: panelId, role: "dialog", "aria-label": "Notebook filters" },
    });
    panel.hidden = true;
    this.filterPanelEl = panel;
    panel.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      this.closeFilterPanel(true);
    });

    // kind/verification/sequence/review/staleOnly filters narrow
    // this.filteredRows but do NOT affect tab counts, chip counts, tab intro
    // text, or start-panel stats. Those reflect the lane or search scope.
    // Body-only re-render is sufficient.
    const grid = panel.createDiv({ cls: "molbio-notebook-filter-grid" });
    const kind = this.selectControl<KindFilter>(grid, "Type", ["all"], (value) => {
      this.kindFilter = value;
      this.applyFilters(true);
      this.renderBodyOnly();
    });
    kind.value = "all";
    this.kindSelect = kind;
    this.kindOptionsFingerprint = "";
    this.updateKindFilterOptions();

    const verification = this.selectControl<VerificationFilter>(grid, "Verification", ["all", "verified", "warning", "unverified"], (value) => {
      this.verificationFilter = value;
      this.applyFilters(true);
      this.renderBodyOnly();
    });
    verification.value = "all";
    this.verificationSelect = verification;

    const sequence = this.selectControl<SequenceFilter>(grid, "Sequence", ["all", "has-sequence", "missing-sequence", "not-applicable"], (value) => {
      this.sequenceFilter = value;
      this.syncHealthSelection();
      this.applyFilters(true);
      this.renderBodyOnly();
    });
    sequence.value = "all";
    this.sequenceSelect = sequence;

    const review = this.selectControl<ReviewFilter>(
      grid,
      "Review",
      ["all", "needs-review", "missing-sequence", "stale-metadata", "missing-source", "missing-citation", "missing-artifact", "missing-inventory", "eln-sync-needed", "orphaned-output", "verification-needed", "failed-operation", "external-change", "reviewed", "dismissed", "clean"],
      (value) => {
        this.reviewFilter = value;
        this.syncHealthSelection();
        this.applyFilters(true);
        this.renderBodyOnly();
      },
    );
    review.value = "all";
    this.reviewSelect = review;

    this.projectSelect = this.selectControl<string>(grid, "Project", [], (value) => {
      this.projectFilter = value;
      if (value && !this.appliesProjectFilter()) {
        this.setTab("start");
      } else {
        this.applyFilters(true);
        this.renderBodyOnly();
      }
    });
    this.projectOptionsFingerprint = "";
    this.projectOptionsRows = null;
    this.updateProjectFilterOptions();

    // Health segmented control: presets over the Review and
    // Sequence filters above.
    this.healthControlEl = panel.createDiv({
      cls: "molbio-notebook-health",
      attr: { role: "group", "aria-label": "Notebook health filter" },
    });
    this.renderHealthControl();

    const toggles = panel.createDiv({ cls: "molbio-notebook-filter-toggles" });
    const staleLabel = toggles.createEl("label", { cls: "molbio-notebook-checkbox" });
    const stale = staleLabel.createEl("input", {
      attr: { type: "checkbox", name: "molbio-notebook-stale" },
    }) as HTMLInputElement;
    this.staleCheckbox = stale;
    staleLabel.createSpan({ text: "Needs metadata sync" });
    stale.addEventListener("change", () => {
      this.staleOnly = stale.checked;
      this.applyFilters(true);
      // staleOnly only affects this.filteredRows, not chip / tab /
      // start-panel state.
      this.renderBodyOnly();
    });

    const exportsLabel = toggles.createEl("label", {
      cls: "molbio-notebook-checkbox",
      attr: { title: "Default scope excludes managed export copies and test notes." },
    });
    const exportsToggle = exportsLabel.createEl("input", {
      attr: { type: "checkbox", name: "molbio-notebook-exports" },
    }) as HTMLInputElement;
    exportsToggle.checked = this.includeExports;
    this.exportsToggle = exportsToggle;
    this.exportsCountEl = exportsLabel.createSpan({ text: `Include exports (${this.excludedExportCount})` });
    exportsToggle.addEventListener("change", () => this.setIncludeExports(exportsToggle.checked));

    const footer = panel.createDiv({ cls: "molbio-notebook-filter-panel-footer" });
    const clear = footer.createEl("button", { text: "Clear filters", attr: { type: "button" } });
    clear.addEventListener("click", () => this.clearFilters());
    const done = footer.createEl("button", { text: "Done", attr: { type: "button" } });
    done.addEventListener("click", () => this.closeFilterPanel(true));
  }

  private openFilterPanel(): void {
    const panel = this.filterPanelEl;
    const button = this.filterButtonEl;
    if (!panel || !button || !panel.hidden) return;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    button.addClass("is-open");
    const doc = panel.ownerDocument;
    const onPointerDown = (ev: Event): void => {
      const target = ev.target as Node | null;
      if (target && (panel.contains(target) || button.contains(target))) return;
      this.closeFilterPanel(false);
    };
    doc.addEventListener("pointerdown", onPointerDown, true);
    this.filterPanelDismiss = () => doc.removeEventListener("pointerdown", onPointerDown, true);
    panel.querySelector<HTMLElement>("select")?.focus({ preventScroll: true });
  }

  private closeFilterPanel(restoreFocus: boolean): void {
    this.filterPanelDismiss?.();
    this.filterPanelDismiss = null;
    const panel = this.filterPanelEl;
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    this.filterButtonEl?.setAttribute("aria-expanded", "false");
    this.filterButtonEl?.removeClass("is-open");
    if (restoreFocus) this.filterButtonEl?.focus({ preventScroll: true });
  }

  /** Label for a filter value, shared by the selects and the chips. */
  private filterOptionLabel(value: string): string {
    if (value === "all") return "All";
    if (value === "stale-metadata") return "Metadata sync";
    // Sentence case, with ELN kept as an acronym: "eln-sync-needed" → "ELN sync needed".
    const words = value.split("-").map((word) => (word === "eln" ? "ELN" : word));
    words[0] = words[0][0].toUpperCase() + words[0].slice(1);
    return words.join(" ");
  }

  /** Health is a preset over Review + Sequence; "custom" checks no preset. */
  private syncHealthSelection(): void {
    const review = this.reviewFilter;
    const sequence = this.sequenceFilter;
    this.healthSelection =
      review === "all" && sequence === "all" ? "all"
        : review === "needs-review" && sequence === "all" ? "needs-review"
          : review === "all" && sequence === "missing-sequence" ? "missing-seq"
            : review === "failed-operation" && sequence === "all" ? "failed"
              : "custom";
    this.renderHealthControl();
  }

  private activeFilterChips(): Array<{ label: string; clear: () => void }> {
    const chips: Array<{ label: string; clear: () => void }> = [];
    if (this.kindFilter !== "all") {
      chips.push({ label: `Type: ${kindLabel(this.kindFilter)}`, clear: () => { this.kindFilter = "all"; } });
    }
    if (this.appliesProjectFilter() && this.projectFilter) {
      const name = this.projectSelect?.selectedOptions[0]?.textContent ?? this.projectFilter;
      chips.push({ label: `Project: ${name}`, clear: () => { this.projectFilter = ""; } });
    }
    if (this.verificationFilter !== "all") {
      chips.push({ label: `Verification: ${this.filterOptionLabel(this.verificationFilter)}`, clear: () => { this.verificationFilter = "all"; } });
    }
    // "Has sequence" and "Needs review" name their own filter, so they read
    // as the Health control does; other values keep the filter's name.
    const midSentence = (label: string): string => (/^[A-Z]{2,}\b/.test(label) ? label : label[0].toLowerCase() + label.slice(1));
    if (this.sequenceFilter !== "all") {
      const value = this.filterOptionLabel(this.sequenceFilter);
      chips.push({ label: this.sequenceFilter === "not-applicable" ? `Sequence: ${midSentence(value)}` : value, clear: () => { this.sequenceFilter = "all"; } });
    }
    if (this.reviewFilter !== "all") {
      const value = this.filterOptionLabel(this.reviewFilter);
      chips.push({ label: this.reviewFilter === "needs-review" ? value : `Review: ${midSentence(value)}`, clear: () => { this.reviewFilter = "all"; } });
    }
    if (this.staleOnly) chips.push({ label: "Needs metadata sync", clear: () => { this.staleOnly = false; } });
    if (this.includeExports) chips.push({ label: "Including exports", clear: () => this.setIncludeExports(false) });
    return chips;
  }

  private renderFilterChips(): void {
    const host = this.filterChipsEl;
    if (!host) return;
    host.empty();
    const chips = this.activeFilterChips();
    host.toggleClass("is-empty", chips.length === 0);
    const count = this.filterButtonEl?.querySelector(".molbio-notebook-filter-count");
    if (count) count.textContent = chips.length > 0 ? chips.length.toLocaleString() : "";
    this.filterButtonEl?.toggleClass("has-filters", chips.length > 0);
    if (chips.length === 0) return;
    for (const chip of chips) {
      const btn = host.createEl("button", { cls: "molbio-notebook-filter-chip", attr: { type: "button" } });
      btn.createSpan({ cls: "molbio-sr-only", text: "Remove filter " });
      btn.createSpan({ text: chip.label });
      btn.createSpan({ cls: "molbio-notebook-filter-chip-remove", text: "×", attr: { "aria-hidden": "true" } });
      btn.addEventListener("click", () => {
        chip.clear();
        this.afterFilterChipChange();
      });
    }
    const clear = host.createEl("button", { text: "Clear filters", cls: "molbio-notebook-filter-clear", attr: { type: "button" } });
    clear.addEventListener("click", () => this.clearFilters());
  }

  private afterFilterChipChange(): void {
    const doc = this.contentEl.ownerDocument;
    this.syncHealthSelection();
    this.updateFilterControls();
    this.applyFilters(true);
    this.renderTable();
    // The clicked chip is gone; keep keyboard focus in the toolbar.
    if (!doc.activeElement || doc.activeElement === doc.body) {
      (this.filterChipsEl?.querySelector<HTMLElement>("button") ?? this.filterButtonEl)?.focus({ preventScroll: true });
    }
  }

  private clearFilters(): void {
    this.resetRowFilters();
    this.setIncludeExports(false);
    this.afterFilterChipChange();
  }

  private resetRowFilters(): void {
    this.kindFilter = "all";
    this.projectFilter = "";
    this.verificationFilter = "all";
    this.sequenceFilter = "all";
    this.reviewFilter = "all";
    this.staleOnly = false;
  }

  /** Include exports widens the scan scope, so it rescans instead of filtering rows. */
  private setIncludeExports(include: boolean): void {
    if (this.exportsToggle) this.exportsToggle.checked = include;
    if (this.includeExports === include) return;
    this.includeExports = include;
    if (this.noteIndex) {
      void this.noteIndex.setIncludeExports(include).catch((error) => notify.error("Save export scope", error));
    }
    const generation = ++this.scanGeneration;
    this.scanAbortController?.abort();
    const controller = new AbortController();
    this.scanAbortController = controller;
    void this.refreshFromVault(generation, controller, this.captureModalSession()).then(() => {
      this.exportsCountEl?.setText(`Include exports (${this.excludedExportCount})`);
    });
    this.renderFilterChips();
  }

  private renderScanStatus(error?: string): void {
    if (!this.scanStatusEl) return;
    this.scanStatusEl.empty();
    this.scanStatusEl.removeClass("is-running", "is-complete", "is-cancelled", "is-micro");
    // Reset the muted micro-line slot in the title row each render so the
    // "58 indexed" hint only renders for the complete phase.
    this.clearScanMicroLine();
    this.renderResultSummary();
    if (error) {
      const headline = this.scanStatusEl.createEl("strong");
      const detail = this.scanStatusEl.createSpan();
      this.scanStatusEl.addClass("is-cancelled");
      headline.setText("Notebook scan failed");
      detail.setText(error);
      return;
    }
    // Idle and running phases report through the toolbar's result summary
    // ("Scanning 120 of 900 files…"). This row stays collapsed so the table
    // does not jump up when the scan finishes.
    if (this.scanProgress.phase === "idle") {
      this.scanStatusEl.addClass("is-micro");
      return;
    }
    if (this.scanProgress.running) {
      this.scanStatusEl.addClass("is-running", "is-micro");
      return;
    }
    if (this.scanProgress.phase === "cancelled") {
      const headline = this.scanStatusEl.createEl("strong");
      const detail = this.scanStatusEl.createSpan();
      this.scanStatusEl.addClass("is-cancelled");
      headline.setText("Notebook scan cancelled");
      detail.setText("The modal closed before the current scan finished.");
      return;
    }
    // Completed scan status is hidden; the All tab already carries the count.
    this.scanStatusEl.addClass("is-complete", "is-micro");
  }

  private clearScanMicroLine(): void {
    if (!this.titleRowEl) return;
    const existing = this.titleRowEl.querySelector(".molbio-notebook-scan-micro");
    if (existing instanceof HTMLElement) existing.remove();
  }

  private renderTabs(): void {
    this.tabStripEl.empty();
    const tabsById = new Map(NOTEBOOK_HOME_TABS.map((tab) => [tab.id, tab]));
    const prefs = getMolBioPlugin<{ settings?: { layout?: { notebookTabs?: LayoutPrefs } } }>(
      (this.app as any).plugins?.plugins,
    )?.settings?.layout?.notebookTabs;
    const visible = applyLayoutPrefs(
      [...NOTEBOOK_HOME_PRIMARY_TABS, ...NOTEBOOK_HOME_OVERFLOW_TABS], prefs,
    );
    const primary = visible.slice(0, NOTEBOOK_HOME_PRIMARY_TABS.length);
    const overflow = visible.slice(NOTEBOOK_HOME_PRIMARY_TABS.length);
    const primaryButtons: Array<{ id: NotebookHomeTab; btn: HTMLButtonElement }> = [];
    for (const tabId of primary) {
      const tab = tabsById.get(tabId);
      if (!tab || ((tabId === "proteins" || tabId === "inventory") && this.tabCount(tabId) === 0 && this.activeTab !== tabId)) continue;
      primaryButtons.push({ id: tabId, btn: this.renderTabButton(this.tabStripEl, tab) });
    }
    // Overflow tabs collapse into a single ⋯ menu; activating one promotes it
    // to the visible strip so the user can see they're on it.
    const overflowActive = overflow.includes(this.activeTab);
    if (overflowActive || !visible.includes(this.activeTab)) {
      const activeTabDescriptor = tabsById.get(this.activeTab);
      if (activeTabDescriptor) this.renderTabButton(this.tabStripEl, activeTabDescriptor);
    }
    const overflowBtn = this.tabStripEl.createEl("button", {
      cls: "molbio-notebook-tab molbio-notebook-tabs-overflow-menu",
      attr: {
        type: "button",
        "aria-haspopup": "menu",
        "aria-label": "More notebook tabs",
      },
    });
    overflowBtn.toggleClass("is-active", overflowActive);
    overflowBtn.createSpan({ cls: "molbio-notebook-tab-label", text: "More" });
    overflowBtn.createSpan({ cls: "molbio-notebook-tab-count molbio-notebook-tab-overflow-glyph", text: "⋯" });
    overflowBtn.addEventListener("click", (ev) => this.showTabOverflowMenu(ev as MouseEvent));
    overflowBtn.hidden = overflow.length === 0;
    // When the strip is too narrow, move the last tabs (never the active one)
    // into More rather than showing a scrollbar under the tabs.
    this.tabsOverflowedForWidth = [];
    const strip = this.tabStripEl;
    const fits = (): boolean => strip.scrollWidth <= strip.clientWidth + 1;
    if (strip.clientWidth > 0 && !fits()) {
      overflowBtn.hidden = false;
      for (let i = primaryButtons.length - 1; i >= 0 && !fits(); i--) {
        if (primaryButtons[i].id === this.activeTab) continue;
        primaryButtons[i].btn.remove();
        this.tabsOverflowedForWidth.unshift(primaryButtons[i].id);
      }
    }
  }

  private renderTabButton(parent: HTMLElement, tab: { id: NotebookHomeTab; label: string; description: string }): HTMLButtonElement {
    const count = this.tabCount(tab.id);
    const btn = parent.createEl("button", {
      cls: "molbio-notebook-tab",
      attr: {
        type: "button",
        role: "tab",
        "aria-selected": String(this.activeTab === tab.id),
        "aria-label": `${tab.label}: ${tab.description}`,
        title: `${tab.description} ${this.scopeNote()}`,
      },
    });
    btn.toggleClass("is-active", this.activeTab === tab.id);
    btn.createSpan({ cls: "molbio-notebook-tab-label", text: tab.label });
    const pending = this.tabCountsPending();
    btn.createSpan({
      cls: `molbio-notebook-tab-count${pending ? " is-pending" : ""}`,
      text: pending ? "…" : count.toLocaleString(),
    });
    btn.addEventListener("click", () => this.setTab(tab.id));
    return btn;
  }

  /**
   * Until the first scan finishes there are no rows, so every tab would
   * read 0 ("Plasmids 0") as if the vault were empty. Show a neutral
   * placeholder instead; a rescan keeps the counts it already has.
   */
  private tabCountsPending(): boolean {
    return this.rows.length === 0 && (this.scanProgress.running || this.scanProgress.phase === "idle");
  }

  private showTabOverflowMenu(ev: MouseEvent): void {
    const menu = new Menu();
    const tabsById = new Map(NOTEBOOK_HOME_TABS.map((tab) => [tab.id, tab]));
    const prefs = getMolBioPlugin<{ settings?: { layout?: { notebookTabs?: LayoutPrefs } } }>(
      (this.app as any).plugins?.plugins,
    )?.settings?.layout?.notebookTabs;
    const visible = applyLayoutPrefs([...NOTEBOOK_HOME_PRIMARY_TABS, ...NOTEBOOK_HOME_OVERFLOW_TABS], prefs);
    // Tabs moved out for width come first, in strip order.
    for (const tabId of [...(this.tabsOverflowedForWidth ?? []), ...visible.slice(NOTEBOOK_HOME_PRIMARY_TABS.length)]) {
      const tab = tabsById.get(tabId);
      if (!tab) continue;
      const count = this.tabCount(tab.id);
      menu.addItem((item) =>
        item
          .setTitle(this.tabCountsPending() ? tab.label : `${tab.label} (${count.toLocaleString()})`)
          .onClick(() => this.setTab(tab.id)),
      );
    }
    menu.showAtMouseEvent(ev);
  }

  private renderSavedViews(): void {
    // Keep the hidden saved-views container empty; active filtering controls render
    // via renderContextChips() and renderHealthControl().
    this.savedViewStripEl.empty();
    this.renderContextChips();
    this.renderHealthControl();
  }

  /** Every redraw of the chips (a check that settles, a vault refresh, a chip pressed) keeps keyboard focus on the chip the person was on. */
  private renderContextChips(): void {
    redrawKeepingFocus(this.contextChipsEl, () => this.drawContextChips(), { neighbour: true, fallback: () => this.filterButtonEl });
  }

  private drawContextChips(): void {
    this.contextChipCounters = new Map();
    if (!this.contextChipsEl) return;
    this.contextChipsEl.empty();
    const chipIds = NOTEBOOK_HOME_CONTEXT_CHIPS[this.activeTab];
    if (!chipIds || chipIds.length === 0) {
      this.contextChipsEl.toggleClass("is-empty", true);
      return;
    }
    // A chip shows when the lane has rows for it, whatever the search says,
    // so typing never adds or removes this row and shifts the table. The
    // count still follows the search.
    const laneRows = this.rows.filter((row) => this.matchesHomeTab(row));
    const chipsToRender: Array<{ id: NotebookHomeSavedViewId; label: string; description: string; count: number }> = [];
    for (const chipId of chipIds) {
      const view = NOTEBOOK_HOME_FRONT_DOOR_VIEWS.find((entry) => entry.id === chipId);
      if (!view) continue;
      const chipRows = laneRows.filter((row) => this.rowMatchesSavedView(row, chipId));
      // A selected chip stays, at 0, so its count agrees with the empty list it filters.
      if (chipRows.length === 0 && this.contextChipSelection !== chipId) continue;
      const count = this.query ? chipRows.filter((row) => row.searchText.includes(this.query)).length : chipRows.length;
      chipsToRender.push({ id: chipId, label: sentenceCaseLabel(view.label), description: view.description, count });
    }
    if (chipsToRender.length === 0) {
      this.contextChipsEl.toggleClass("is-empty", true);
      return;
    }
    this.contextChipsEl.toggleClass("is-empty", false);

    // "All" chip clears the chip selection — only shown when at least one
    // chip is actually selectable.
    const allChip = this.contextChipsEl.createEl("button", {
      cls: "molbio-notebook-saved-view molbio-notebook-context-chip",
      attr: {
        type: "button",
        "aria-pressed": String(this.contextChipSelection === null),
        "aria-label": "All rows in this tab",
      },
    });
    allChip.toggleClass("is-active", this.contextChipSelection === null);
    allChip.createSpan({ text: "All" });
    allChip.addEventListener("click", () => {
      this.contextChipSelection = null;
      this.activeSavedView = "all";
      this.applyFilters(true);
      this.renderTable();
    });

    for (const chip of chipsToRender) {
      const btn = this.contextChipsEl.createEl("button", {
        cls: "molbio-notebook-saved-view molbio-notebook-context-chip",
        attr: {
          type: "button",
          "aria-pressed": String(this.contextChipSelection === chip.id),
          "aria-label": `${chip.label}: ${chip.description}`,
        },
      });
      btn.toggleClass("is-active", this.contextChipSelection === chip.id);
      btn.createSpan({ text: chip.label });
      const count = btn.createSpan({ cls: "molbio-notebook-saved-view-count", text: chip.count.toLocaleString() });
      this.contextChipCounters.set(chip.id, count);
      btn.addEventListener("click", () => {
        const toggleOff = this.contextChipSelection === chip.id;
        this.contextChipSelection = toggleOff ? null : chip.id;
        // Reuse the existing saved-view machinery so filter logic stays a
        // single source of truth. When the chip toggles off, fall back to
        // "all" so applyFilters() does not constrain results.
        this.activeSavedView = toggleOff ? "all" : chip.id;
        this.applyFilters(true);
        this.renderTable();
      });
    }
  }

  /** Search counts use the lane before other filters. Reuse their text matches for the table. */
  private updateContextChipCounts(): Set<NotebookRow> | undefined {
    if (!this.contextChipCounters?.size) return;
    const counters = Array.from(this.contextChipCounters, ([id, element]) => ({ id, element, count: 0 }));
    const matchingRows = this.query ? new Set<NotebookRow>() : undefined;
    for (const row of this.rows) {
      if (!this.matchesHomeTab(row) || (this.query && !row.searchText.includes(this.query))) continue;
      matchingRows?.add(row);
      for (const counter of counters) if (this.rowMatchesSavedView(row, counter.id)) counter.count++;
    }
    for (const { count, element } of counters) {
      const text = count.toLocaleString();
      if (element.textContent !== text) element.textContent = text;
    }
    return matchingRows;
  }

  private renderHealthControl(): void {
    if (!this.healthControlEl) return;
    this.healthControlEl.empty();
    const label = this.healthControlEl.createSpan({
      cls: "molbio-notebook-health-label",
      text: "Health",
    });
    label.setAttribute("aria-hidden", "true");
    const group = this.healthControlEl.createDiv({
      cls: "molbio-notebook-health-options",
      attr: { role: "radiogroup", "aria-label": "Filter by notebook health" },
    });
    for (const option of NOTEBOOK_HOME_HEALTH_OPTIONS) {
      const btn = group.createEl("button", {
        cls: "molbio-notebook-health-option",
        attr: {
          type: "button",
          role: "radio",
          "aria-checked": String(this.healthSelection === option.id),
          "aria-label": `${option.label}: ${option.title}`,
        },
      });
      btn.toggleClass("is-active", this.healthSelection === option.id);
      btn.createSpan({ text: option.label });
      btn.addEventListener("click", () => this.setHealthSelection(option.id));
    }
  }

  private setHealthSelection(option: NotebookHomeHealthOption): void {
    this.healthSelection = option;
    // Health maps onto the existing reviewFilter + sequenceFilter state.
    // "All" clears both; "Needs review" folds verification-needed predicate
    // overlap into the needs-review filter; "Failed" routes to the existing
    // failed-operation review filter; "Missing seq" drives sequenceFilter.
    switch (option) {
      case "all":
        this.reviewFilter = "all";
        this.sequenceFilter = "all";
        break;
      case "needs-review":
        this.reviewFilter = "needs-review";
        this.sequenceFilter = "all";
        break;
      case "missing-seq":
        this.reviewFilter = "all";
        this.sequenceFilter = "missing-sequence";
        break;
      case "failed":
        this.reviewFilter = "failed-operation";
        this.sequenceFilter = "all";
        break;
    }
    const focusInHealth = this.healthControlEl?.contains(this.contentEl.ownerDocument.activeElement) ?? false;
    this.updateFilterControls();
    this.applyFilters(true);
    this.renderTable();
    // The header re-render replaces the radio buttons; keep keyboard focus on
    // the option the user just chose.
    if (focusInHealth) this.healthControlEl?.querySelector<HTMLElement>(".molbio-notebook-health-option.is-active")?.focus({ preventScroll: true });
  }

  private activateFrontDoorView(viewId: NotebookHomeSavedViewId): void {
    this.activeSavedView = viewId;
    switch (viewId) {
      case "getting-started":
        this.setTab("start");
        break;
      case "libraries":
        this.setTab("library");
        break;
      case "recent-constructs":
      case "missing-sequence":
        this.setTab("plasmids");
        break;
      case "imported-files":
        this.setTab("imports");
        break;
      case "operation-reports":
      case "failed-recoverable":
        this.setTab("reports");
        break;
      case "proteins":
        this.setTab("proteins");
        break;
      case "projects":
        this.setTab("projects");
        break;
      case "research-objects":
      case "articles-citations":
      case "artifacts-data":
      case "samples-materials":
      case "eln-sync":
        this.setTab("research");
        break;
      case "agent-module-outputs":
        this.setTab("modules");
        break;
      case "needs-review":
      case "verification-needed":
        this.setTab("review");
        break;
      default:
        this.setTab("start");
        break;
    }
  }

  /** Open a Notebook Home category from its persistent page view. */
  showTab(tab: string): void {
    const target = NOTEBOOK_HOME_TABS.find((item) => item.id === tab);
    if (target) this.setTab(target.id);
  }

  showBrowseTab(target: NotebookBrowseTarget): void {
    this.query = "";
    const search = this.contentEl.querySelector<HTMLInputElement>(".molbio-notebook-search");
    if (search) search.value = "";
    const clearSearch = this.contentEl.querySelector<HTMLButtonElement>(".molbio-notebook-search-clear");
    if (clearSearch) clearSearch.hidden = true;
    this.resetRowFilters();
    this.healthSelection = "all";
    this.setTab(target.tab, target.tab === "start" ? target.openedPaths : undefined);
  }

  getTab(): NotebookHomeTab {
    return this.activeTab;
  }

  private currentSort(): NotebookSort {
    return notebookSortByTab.get(this.activeTab) ?? DEFAULT_NOTEBOOK_SORT;
  }

  private browseOpenRank(): typeof this.homeOpenRank {
    return notebookSortByTab.has(this.activeTab) ? undefined : this.homeOpenRank;
  }

  /** Clicking the sorted column flips its direction; another column starts newest or A–Z first. */
  private toggleSort(key: NotebookSortKey): void {
    const current = this.currentSort();
    const dir = current.key === key
      ? (current.dir === "asc" ? "desc" : "asc")
      : (key === "updated" ? "desc" : "asc");
    notebookSortByTab.set(this.activeTab, { key, dir });
    this.applyFilters(true);
    this.renderBodyOnly();
    this.syncSortHeaders();
  }

  private syncSortHeaders(): void {
    const { key, dir } = this.currentSort();
    const hasOpenRank = this.browseOpenRank() !== undefined;
    const direction = hasOpenRank ? "other" : dir === "asc" ? "ascending" : "descending";
    for (const cell of this.sortHeaderCells ?? []) {
      const active = !this.query && cell.key === key;
      cell.th.setAttribute("aria-sort", active ? direction : "none");
      cell.th.toggleClass("is-sorted-asc", active && !hasOpenRank && dir === "asc");
      cell.th.toggleClass("is-sorted-desc", active && !hasOpenRank && dir === "desc");
    }
  }

  /** Sort in place by the tab's column; ties keep the scan order (needs review, kind, name). */
  private sortRows(rows: NotebookRow[]): void {
    const { key, dir } = this.currentSort();
    const openRank = this.browseOpenRank();
    const sign = dir === "asc" ? 1 : -1;
    const value = new Map<NotebookRow, number>();
    if (key === "updated") for (const row of rows) value.set(row, notebookRowUpdated(row));
    else if (key === "status") for (const row of rows) value.set(row, notebookStatusRank(row));
    else if (key === "kind") for (const row of rows) value.set(row, KIND_ORDER.indexOf(row.kind));
    rows.sort((a, b) => (openRank ? openRank(a.path) - openRank(b.path) : 0) || sign * (key === "name"
      ? notebookNameCollator.compare(a.name, b.name)
      : (value.get(a) ?? 0) - (value.get(b) ?? 0)));
  }

  private setTab(tab: NotebookHomeTab, openedPaths?: readonly string[]): void {
    this.activeTab = tab;
    this.homeOpenRank = openedPaths?.length ? homeOpenedRank(openedPaths) : undefined;
    this.updateLayoutState();
    this.pageIndex = 0;
    // The contextual chip set is per-tab; clear the chip
    // selection (and the matching saved-view backing) when the lane changes
    // so a chip that lived under the previous tab cannot keep filtering
    // results on the new one.
    this.contextChipSelection = null;
    this.activeSavedView = "all";
    // Opening the Review tab narrows to needs-review unless the user has
    // already chosen a different Health option than the ones it would
    // override.
    if (tab === "review") {
      this.healthSelection = "needs-review";
      this.reviewFilter = "needs-review";
      this.sequenceFilter = "all";
    } else if (this.healthSelection === "needs-review" && this.reviewFilter === "needs-review") {
      // Leaving the review lane while Health is on Needs review keeps the
      // segmented control (it survives across tabs). No reset.
    }
    this.updateFilterControls();
    this.applyFilters(true);
    this.renderTable();
    this.syncSortHeaders();
  }

  private updateFilterControls(): void {
    if (this.kindSelect) this.kindSelect.value = this.kindFilter;
    if (this.projectSelect) this.projectSelect.value = this.appliesProjectFilter() ? this.projectFilter : "";
    if (this.verificationSelect) this.verificationSelect.value = this.verificationFilter;
    if (this.sequenceSelect) this.sequenceSelect.value = this.sequenceFilter;
    if (this.reviewSelect) this.reviewSelect.value = this.reviewFilter;
    if (this.staleCheckbox) this.staleCheckbox.checked = this.staleOnly;
    if (this.exportsToggle) this.exportsToggle.checked = this.includeExports;
  }

  private tabCount(tab: NotebookHomeTab): number {
    return this.rows.filter((row) => this.matchesHomeTab(row, tab)).length;
  }

  private rowMatchesSavedView(row: NotebookRow, view: NotebookHomeSavedViewId): boolean {
    if (view === "all" || view === "getting-started") return true;
    return row.savedViews?.has(view) ?? notebookRowMatchesSavedView(row, view);
  }

  private matchesHomeTab(row: NotebookRow, tab: NotebookHomeTab = this.activeTab): boolean {
    switch (tab) {
      case "start":
        return !this.isInventoryRow(row);
      case "inventory":
        return this.isInventoryRow(row);
      case "library":
        return this.rowMatchesSavedView(row, "libraries");
      case "plasmids":
        return row.kind === "plasmid";
      case "projects":
        return row.kind === "project";
      case "proteins":
        return row.kind === "protein";
      case "primers":
        return row.kind === "primer-library";
      case "research":
        return this.rowMatchesSavedView(row, "research-objects");
      case "imports":
        return notebookRowHasImportOrigin(row);
      case "modules":
        return this.rowMatchesSavedView(row, "agent-module-outputs");
      case "operations":
        return row.kind === "operation-report" || row.kind === "cloning-canvas";
      case "reports":
        return row.kind === "operation-report";
      case "provenance":
        return row.kind === "provenance" || this.hasProvenanceContext(row);
      case "review":
        return this.rowMatchesSavedView(row, "needs-review");
      case "recent":
        return row.activityCount > 0 || row.lastActivity != null;
    }
  }

  private isInventoryRow(row: NotebookRow): boolean {
    return row.kind === "inventory" || isInventoryReservedNamespacePath(row.path);
  }

  private hasProvenanceContext(row: NotebookRow): boolean {
    return row.activities.length > 0
      || row.parents.length > 0
      || row.operation != null
      || row.review.reasons.some((reason) => reason.code === "external-change");
  }

  private selectControl<T extends string>(
    parent: HTMLElement,
    labelText: string,
    values: T[],
    onChange: (value: T) => void,
  ): HTMLSelectElement {
    const label = parent.createEl("label", { cls: "molbio-notebook-select-wrap" });
    label.createSpan({ text: labelText });
    const select = label.createEl("select", {
      attr: { name: `molbio-notebook-${labelText.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` },
    }) as HTMLSelectElement;
    for (const value of values) {
      select.createEl("option", { value, text: this.filterOptionLabel(value) });
    }
    select.addEventListener("change", () => onChange(select.value as T));
    return select;
  }

  private updateKindFilterOptions(): void {
    const select = this.kindSelect;
    if (!select) return;
    const options = notebookKindFilterOptions(countNotebookKinds(this.rows));
    const fingerprint = options.map(({ kind, count }) => `${kind}:${count}`).join("|");
    if (fingerprint === this.kindOptionsFingerprint) return;
    if (this.kindFilter !== "all" && !options.some((option) => option.kind === this.kindFilter)) {
      this.kindFilter = "all";
    }
    select.empty();
    select.createEl("option", { value: "all", text: "All" });
    for (const { kind, count } of options) {
      select.createEl("option", { value: kind, text: `${kindLabel(kind)} (${count})` });
    }
    select.value = this.kindFilter;
    this.kindOptionsFingerprint = fingerprint;
  }

  private updateProjectFilterOptions(): void {
    const select = this.projectSelect;
    if (!select || this.projectOptionsRows === this.rows) return;
    this.projectOptionsRows = this.rows;
    const inScope = entryScope(this.app);
    const projects = this.rows.filter((row) => row.kind === "project" && inScope(row.path) && !row.frontmatter?.["molbio-template-label"])
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    const counts = new Map<string, number>();
    for (const { name } of projects) counts.set(name, (counts.get(name) ?? 0) + 1);
    const options = projects.map(({ path, name }) => [path, (counts.get(name) ?? 0) > 1 ? path.slice(0, -3) : name]);
    const fingerprint = JSON.stringify(options);
    if (fingerprint !== this.projectOptionsFingerprint) {
      this.projectOptionsFingerprint = fingerprint;
      select.empty();
      select.createEl("option", { value: "", text: "All" });
      for (const [value, text] of options) select.createEl("option", { value, text });
    }
    if (this.projectFilter && !projects.some(({ path }) => path === this.projectFilter)) this.projectFilter = "";
    select.value = this.appliesProjectFilter() ? this.projectFilter : "";
  }

  private appliesProjectFilter(): boolean {
    return !TABS_WITHOUT_PROJECT_FILTER.has(this.activeTab);
  }

  private applyFilters(resetPage = false, searchMatches?: ReadonlySet<NotebookRow>): void {
    if (resetPage) this.pageIndex = 0;
    this.updateKindFilterOptions();
    this.updateProjectFilterOptions();
    this.renderFilterChips();
    const projectPaths = this.appliesProjectFilter() && this.projectFilter
      ? new Set(projectEntries(this.app, this.projectFilter).map(({ file }) => file.path))
      : null;
    // The default list is scientific work. A search or explicit kind filter
    // still finds stock and journals without requiring a tab switch.
    const searchAllSections = this.activeTab === "start"
      && (!!this.query || this.kindFilter === "inventory" || this.kindFilter === "provenance");
    this.filteredRows = this.rows.filter((row) => {
      if (!searchAllSections && !this.matchesHomeTab(row)) return false;
      if (!this.rowMatchesSavedView(row, this.activeSavedView)) return false;
      if (this.kindFilter !== "all" && row.kind !== this.kindFilter) return false;
      if (projectPaths && !projectPaths.has(row.path)) return false;
      if (this.verificationFilter !== "all" && notebookRowVerification(row) !== this.verificationFilter) return false;
      if (this.sequenceFilter === "has-sequence" && row.hasSequence !== true) return false;
      if (this.sequenceFilter === "missing-sequence" && row.hasSequence !== false) return false;
      if (this.sequenceFilter === "not-applicable" && row.hasSequence !== null) return false;
      if (this.reviewFilter === "reviewed" && row.reviewState !== "reviewed") return false;
      if (this.reviewFilter === "dismissed" && row.reviewState !== "dismissed") return false;
      if (this.reviewFilter !== "reviewed" && this.reviewFilter !== "dismissed" && !reviewMatchesBadge(row.review, this.reviewFilter)) return false;
      if (this.reviewFilter === "needs-review" && row.reviewState !== "open") return false;
      if (this.staleOnly && !row.staleMetadata) return false;
      if (!this.query) return true;
      return searchMatches?.has(row) ?? row.searchText.includes(this.query);
    });
    this.sortRows(this.filteredRows);
    // A search lists the closest name matches first ("pUC19" before
    // "pUC19-GFP"); the column sort orders rows within each match rank.
    if (this.query) sortByNotebookRank(this.filteredRows, this.query, (row) => row.searchFields);
    this.nameCounts.clear();
    this.nameFolderCounts.clear();
    for (const row of this.filteredRows) {
      const key = row.name.toLowerCase();
      this.nameCounts.set(key, (this.nameCounts.get(key) ?? 0) + 1);
      const folderKey = `${key}\u0000${row.folder}`;
      this.nameFolderCounts.set(folderKey, (this.nameFolderCounts.get(folderKey) ?? 0) + 1);
    }
    this.pageIndex = paginateNotebookRows(this.filteredRows.length, this.pageIndex, this.pageSize).pageIndex;
  }

  // The tbody owns one delegated keydown and one pointerover
  // listener. Click, right-click, drag, and Cmd-hover come from
  // attachFileRowConventions on each row so they match Obsidian's file
  // explorer. Idempotent — guarded so callers can invoke from buildUi()
  // without risking duplicate listeners.
  private attachTableBodyDelegation(): void {
    if (this.tableBodyDelegationAttached) return;
    this.tableBodyDelegationAttached = true;
    // pointerover fires before mouseover, so the label is in place before
    // Obsidian's tooltip handler reads it.
    this.tableBody.addEventListener("pointerover", (ev) => this.syncTruncationLabel(ev.target));
    this.tableBody.addEventListener("keydown", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const tr = target.closest("tr.molbio-notebook-row") as HTMLElement | null;
      if (!tr) return;
      // Only the focusable row itself owns these shortcuts. Nested buttons keep
      // their native Enter/Space activation; preventing default on a bubbled
      // button keydown would suppress its click and open the wrong detail.
      if (target !== tr) return;
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        this.moveRowFocus(tr, ev.key);
        return;
      }
      if (ev.key !== "Enter" && ev.key !== " ") return;
      const path = tr.dataset.path;
      if (!path) return;
      const row = this.renderedRowsByPath.get(path);
      if (!row) return;
      ev.preventDefault();
      // Enter opens like a click (Mod+Enter opens a new tab); Space shows details.
      if (ev.key === " ") {
        this.renderDetail(row);
        return;
      }
      const file = this.resolveRowFile(row);
      this.selectedRowPath = row.path;
      this.updateSelectedRowSelection();
      if (row.kind === "plasmid") void this.openRow(row, Boolean(Keymap.isModEvent(ev)));
      else if (file && Keymap.isModEvent(ev)) void openFileFromEvent(this.app, file, ev);
      else void this.openRow(row);
    });
  }

  private moveRowFocus(current: HTMLElement, key: string): void {
    const rows = this.currentPageRows();
    const index = rows.findIndex((row) => row.path === current.dataset.path);
    if (index < 0 || !rows.length) return;
    const nextIndex = key === "Home" ? 0 : key === "End" ? rows.length - 1
      : Math.max(0, Math.min(rows.length - 1, index + (key === "ArrowDown" ? 1 : -1)));
    const path = rows[nextIndex].path;
    let next = Array.from(this.tableBody.querySelectorAll<HTMLElement>("tr[data-path]")).find((row) => row.dataset.path === path);
    if (!next && this.tableWrap) {
      this.tableWrap.scrollTop = nextIndex * this.windowRowHeight;
      this.renderBodyOnly(true);
      next = Array.from(this.tableBody.querySelectorAll<HTMLElement>("tr[data-path]")).find((row) => row.dataset.path === path);
    }
    if (!next || next === current) return;
    next.focus();
    // Keep an open detail panel on the focused row, like a list with a preview.
    const row = next.dataset.path ? this.renderedRowsByPath.get(next.dataset.path) : undefined;
    if (row && this.detailEl && !this.detailEl.hasClass("is-empty")) this.renderDetail(row);
  }

  /**
   * Obsidian shows an element's aria-label as a hover tooltip. Name and
   * context lines carry one only while their text is clipped, so hovering a
   * fully visible cell does not repeat the same words in a popup.
   */
  private syncTruncationLabel(target: EventTarget | null): void {
    const el = (target as Element | null)?.closest?.<HTMLElement>(".molbio-notebook-name, .molbio-notebook-name-summary, .molbio-notebook-context-cell > div");
    if (!el) return;
    const text = el.dataset.fullText || el.textContent || "";
    const clipped = el.classList.contains("has-more")
      || el.scrollWidth > el.clientWidth + 1
      || el.scrollHeight > el.clientHeight + 1;
    if (clipped && text) {
      el.setAttribute("aria-label", text);
      if (el.dataset.clippedTooltip !== text) {
        setTooltip(el, text);
        el.dataset.clippedTooltip = text;
      }
    } else {
      el.removeAttribute("aria-label");
      if (el.dataset.clippedTooltip) {
        setTooltip(el, "");
        delete el.dataset.clippedTooltip;
      }
    }
  }

  /** Re-resolve by path so a renamed or deleted note never opens a stale TFile. */
  private resolveRowFile(row: NotebookRow): TFile | null {
    const current = this.app.vault?.getAbstractFileByPath?.(row.path);
    if (current instanceof TFile) return current;
    return current === undefined ? row.file : null;
  }

  /**
   * Plain click opens through the page-aware path (sibling tab from the page,
   * active leaf from the dialog). Modifier clicks return true so the shared
   * helper opens a new tab, split, or window the way the file explorer does.
   */
  private activateRow(row: NotebookRow, evt: MouseEvent): boolean {
    this.selectedRowPath = row.path;
    this.updateSelectedRowSelection();
    if (this.detailEl && !this.detailEl.hasClass("is-empty")) this.renderDetail(row);
    if (row.kind === "plasmid") {
      void this.openRow(row, Boolean(Keymap.isModEvent(evt)));
      return false;
    }
    if (Keymap.isModEvent(evt)) return true;
    void this.openRow(row);
    return false;
  }

  /** The row's ⋯ button: Obsidian's file menu with MolBio actions first. */
  private showRowMenu(row: NotebookRow, anchor: HTMLElement): void {
    const extendMenu = (menu: Menu): void => this.addRowMenuItems(menu, row);
    const file = this.resolveRowFile(row);
    const MouseEventCtor = anchor.ownerDocument.defaultView?.MouseEvent;
    if (file && MouseEventCtor) {
      // Anchor the menu under the button, including keyboard activation,
      // whose click event carries no pointer position.
      const rect = anchor.getBoundingClientRect();
      const positioned = new MouseEventCtor("contextmenu", { clientX: rect.left, clientY: rect.bottom + 4 });
      showFileMenu(this.app, file, positioned, { source: NOTEBOOK_HOME_FILE_MENU_SOURCE, extendMenu });
      return;
    }
    const menu = new Menu();
    extendMenu(menu);
    this.showMenuBelow(menu, anchor);
  }

  /** MolBio row actions, shared by right-click and the ⋯ button. */
  private addRowMenuItems(menu: Menu, row: NotebookRow): void {
    const add = (title: string, icon: string, run: () => void): void => {
      menu.addItem((item) => item.setTitle(title).setIcon(icon).onClick(run));
    };
    const file = this.resolveRowFile(row);
    if (file) {
      const isNotebookNote = isMolBioNotebookNote(this.app, file);
      const isPrivate = isResearchFrontmatterPrivate(row.frontmatter);
      add(isPrivate ? "Mark note public" : "Mark note private", isPrivate ? "unlock" : "lock", () => {
        void this.setRowPrivacy(row, !isPrivate);
      });
      if (row.kind === "plasmid") {
        add("Open in molecular workbench", "dna", () => {
          void openMolecularWorkbenchFile(this.app, file, "sequence")
            .then(() => this.close())
            .catch((error) => notify.error(`Open ${row.name} in the molecular workbench`, error));
        });
      }
      if (row.researchKind || row.kind === "plasmid" || isNotebookNote) {
        add("Share project package", "package", () => void this.openResearchPackage(row));
      }
      if (isNotebookNote && row.kind !== "project" && row.researchKind !== "project") {
        add("Duplicate entry", "copy", () => {
          void duplicateNotebookEntry(this.app, file)
            .then((copy) => notify.createdNote(copy.basename, copy.path))
            .catch((error) => notify.error("Duplicate entry", error));
        });
      }
      add("Open in new tab", "file-plus", () => void (row.kind === "plasmid"
        ? openMolecularWorkbenchFile(this.app, file, "sequence", undefined, true)
        : openMolBioNote(this.app, file, undefined, { paneType: "tab" })));
      add("Open to the right", "separator-vertical", () => void openMolBioNote(this.app, file, undefined, { paneType: "split" }));
      menu.addSeparator();
    }
    add("Show details", "panel-right", () => this.renderDetail(row));
    if (row.kind === "plasmid") {
      add("Open map", "circle-dot", () => void this.openMap(row));
      add("Open sequence", "text", () => void this.openSequence(row));
      add("Add feature", "plus", () => void this.openRowCommand(row, "add-feature"));
      add("Run an operation", "play", () => void this.openRowCommand(row, "construct-workflow"));
    }
    if (row.parents.length) add("Open source note", "arrow-up-left", () => void this.openSource(row));
    const primaryAction = buildNotebookReviewActionModel(row.review).primaryAction;
    if (primaryAction) {
      add(primaryAction.actionLabel, "wrench", () => void this.runReviewAction(row, primaryAction));
    }
    if (row.review.status === "needs-review") add("Create review report", "file-text", () => void this.createReviewReport(row));
    if (row.kind === "plasmid") add("Save queryable properties", "refresh-ccw", () => void this.syncRow(row));
    // retain the exact row path instead of falling back to the
    // active note through the advanced-only command.
    if (row.parents.length || row.kind === "plasmid") add("Open lineage", "git-fork", () => void this.openLineage(row));
    add("Create component canvas", "layout-grid", () => {
      this.selectedRowPath = row.path;
      void this.createRelationshipCanvas("selected-component");
    });
    if (this.rowMatchesSavedView(row, "agent-module-outputs")) {
      add("Customize module", "blocks", () => this.openModuleManager());
    }
    menu.addSeparator();
  }

  private async openResearchPackage(row: NotebookRow): Promise<void> {
    const file = this.resolveRowFile(row);
    if (!file) {
      notify.warn(`Could not export ${row.name}; the note is no longer available.`);
      return;
    }
    try {
      const registry = (this.app as unknown as {
        plugins?: { plugins?: Record<string, { manifest?: { version?: string } }> };
      }).plugins?.plugins;
      const plugin = getMolBioPlugin<{ manifest?: { version?: string } }>(registry);
      const mod = await import("./export-package-modal");
      new mod.ExportPackageModal(this.app, plugin?.manifest?.version, file.path).open();
    } catch (error) {
      notify.error(`Could not open the research package export for ${row.name}`, error);
    }
  }

  // Signature of every input that renderHeader() reads. When the
  // signature is unchanged across calls the header re-render is skipped — for
  // a search-input keystroke this avoids rebuilding tabs, saved views, tab
  // intro, and start panel (which together can be a few hundred DOM nodes).
  // We DO include scanProgress.phase + this.rows.length because tab counts,
  // evidence summaries, and the start-panel hero stats are computed from
  // this.rows directly.
  private computeHeaderSignature(): string {
    return [
      this.activeTab,
      this.query,
      this.activeSavedView,
      this.contextChipSelection ?? "",
      this.healthSelection,
      this.rows.length,
      this.scanProgress.phase,
      this.scanProgress.running ? "1" : "0",
    ].join("|");
  }

  private renderHeader(force = false): void {
    const signature = this.computeHeaderSignature();
    if (!force && this.lastHeaderSignature === signature) return;
    this.lastHeaderSignature = signature;
    this.renderTabs();
    this.syncSortHeaders();
    this.renderSavedViews();
    this.renderTabIntro();
    this.renderStartPanel();
  }

  // Back-compat wrapper. Callers that want the full re-render (tab change,
  // saved-view change, filter changes that may affect chip counts, scan
  // progress) keep calling renderTable() and pay nothing extra — renderHeader
  // bails on its own if the signature matches.
  private renderTable(): void {
    this.renderHeader();
    this.renderBodyOnly();
  }

  /**
   * The only count outside the tab strip: scan progress, the page range past
   * 250 rows, or how many of the tab's rows the filters leave. Empty when the
   * tab count already says it all.
   */
  private renderResultSummary(): void {
    const el = this.resultSummaryEl;
    if (!el) return;
    const clear = this.contentEl.querySelector<HTMLButtonElement>(".molbio-notebook-search-clear");
    const search = this.contentEl.querySelector<HTMLInputElement>(".molbio-notebook-search");
    if (clear) clear.hidden = !search?.value;
    let text = "";
    if (this.scanProgress?.running) {
      text = `Scanning ${this.scanProgress.current.toLocaleString()} of ${this.scanProgress.total.toLocaleString()} files…`;
    } else {
      const page = this.currentPagination();
      const tabTotal = this.activeTab === "start" && (this.query || this.kindFilter === "inventory" || this.kindFilter === "provenance")
        ? this.rows.length : this.tabCount(this.activeTab);
      if (page.pageCount > 1) text = page.summary;
      else if (this.filteredRows.length !== tabTotal) text = `${this.filteredRows.length.toLocaleString()} ${this.filteredRows.length === 1 ? "match" : "matches"} of ${tabTotal.toLocaleString()}`;
    }
    if (this.query && !this.scanProgress?.running) text = `Best match${this.activeTab === "start" ? " · All sections" : ""}${text ? ` · ${text}` : ""}`;
    el.setText(text);
    el.toggleClass("is-empty", text === "");
  }

  private renderBodyOnly(scrolling = false, preserveScroll = false): void {
    const page = this.currentPagination();
    const pageRows = this.currentPageRows(page);
    if (!scrolling && !preserveScroll && this.tableWrap) this.tableWrap.scrollTop = 0;
    const rowHeight = Number.parseFloat(this.tableBody.ownerDocument.defaultView?.getComputedStyle(this.tableBody).getPropertyValue("--molbio-notebook-row-height") ?? "") || 54;
    this.windowRowHeight = rowHeight;
    const window = notebookRowWindow(pageRows.length, this.tableWrap?.scrollTop ?? 0, this.tableWrap?.clientHeight || 600, rowHeight);
    const signature = `${page.pageIndex}:${window.start}:${window.end}:${rowHeight}`;
    if (scrolling && signature === this.windowSignature) return;
    this.windowSignature = signature;
    const focused = this.tableBody.ownerDocument.activeElement;
    const focusedRow = preserveScroll ? focused?.closest<HTMLTableRowElement>("tr[data-path]")
      : this.tableBody.querySelector<HTMLTableRowElement>("tr:focus");
    const focusedPath = focusedRow && this.tableBody.contains(focusedRow) ? focusedRow.dataset.path : undefined;
    this.tableBody.empty();
    this.renderedRowsByPath.clear();
    const renderedRows = pageRows.slice(window.start, window.end);
    if (!scrolling) {
      this.renderResultSummary();
      this.renderPagination(page);
    }
    const spacer = (height: number): void => {
      if (!height) return;
      const tr = this.tableBody.createEl("tr", { cls: "molbio-notebook-spacer", attr: { "aria-hidden": "true" } });
      // One cell per column keeps hidden columns from splitting the name width.
      for (const { col } of NOTEBOOK_COLUMNS) {
        const td = tr.createEl("td", { cls: `molbio-notebook-${col}-cell` });
        td.style.height = `${height}px`;
      }
    };

    if (this.filteredRows.length === 0) {
      const row = this.tableBody.createEl("tr");
      const cell = row.createEl("td", { attr: { colspan: String(NOTEBOOK_COLUMNS.length) } });
      if (this.scanProgress.running && this.rows.length === 0) {
        const loading = cell.createDiv({ cls: "molbio-notebook-scan-empty" });
        loading.createEl("h4", { text: "Scanning Notebook…" });
        loading.createEl("p", {
          text: `${this.scanProgress.current.toLocaleString()} / ${this.scanProgress.total.toLocaleString()} files checked. Use New… to create or import notes while rows load.`,
        });
        return;
      }
      if (this.scanProgress.running) {
        const loading = cell.createDiv({ cls: "molbio-notebook-scan-empty" });
        loading.createEl("h4", { text: "No matching rows." });
        loading.createEl("p", {
          text: "Notebook is still scanning. Keep this filter, switch tabs, or wait for more rows to stream in.",
        });
        return;
      }
      const hasFilters = Boolean(this.query || this.kindFilter !== "all"
        || (this.appliesProjectFilter() && this.projectFilter)
        || this.verificationFilter !== "all" || this.sequenceFilter !== "all"
        || (this.reviewFilter !== "all" && !(this.activeTab === "review" && this.reviewFilter === "needs-review"))
        || this.staleOnly || this.activeSavedView !== "all" || this.contextChipSelection);
      if (hasFilters || this.rows.some((item) => this.matchesHomeTab(item))) {
        const empty = cell.createDiv({ cls: "molbio-modal-empty-state" });
        empty.createEl("h4", { text: "No matching notes in this view." });
        empty.createEl("p", { text: "Adjust the search or filters, or show MolBio notes." });
        const showAll = empty.createEl("button", { text: "Show MolBio notes", attr: { type: "button" } });
        showAll.addEventListener("click", () => {
          this.query = "";
          const search = this.contentEl.querySelector<HTMLInputElement>(".molbio-notebook-search");
          if (search) search.value = "";
          this.kindFilter = "all";
          this.projectFilter = "";
          this.verificationFilter = "all";
          this.staleOnly = false;
          this.healthSelection = "all";
          this.reviewFilter = "all";
          this.sequenceFilter = "all";
          this.setTab("start");
          search?.focus();
        });
        return;
      }
      // Per-tab empty state. The saved-view-keyed empty model still lives in
      // notebook-home.ts; here we render the tab-keyed model so users see a
      // purposeful title and primary action for whichever lane they are on.
      const empty = cell.createDiv({ cls: "molbio-modal-empty-state" });
      const emptyModel = notebookHomeEmptyStateForTab(this.activeTab);
      empty.createEl("h4", { text: emptyModel.title });
      if (emptyModel.body) empty.createEl("p", { text: emptyModel.body });
      const actions = empty.createDiv({ cls: "molbio-modal-empty-state-actions" });
      const runEmptyAction = (action: NotebookHomeTabEmptyAction) => {
        if (action.run === "new-notebook-entry") {
          new NotebookEntryModal(this.app).open();
          return;
        }
        if (action.run === "show-all") {
          this.contextChipSelection = null;
          this.activeSavedView = "all";
          this.setHealthSelection("all");
          this.setTab("start");
          return;
        }
        if (action.run === "open-module-manager") {
          this.openModuleManager();
          return;
        }
        if (action.run === "switch-tab-imports") {
          this.setTab("imports");
          return;
        }
        if (action.run === "switch-tab-operations") {
          this.setTab("operations");
          return;
        }
        if (action.run === "switch-tab-review") {
          this.setTab("review");
          return;
        }
        if (action.commandId) {
          if (action.commandId === "new-notebook-entry") {
            new NotebookEntryModal(this.app).open();
            return;
          }
          this.close();
          this.executeCommand(action.commandId);
        }
      };
      // Not mod-cta: New notebook entry in the header is the screen's one
      // primary button.
      const primaryBtn = actions.createEl("button", { text: emptyModel.primary.label, cls: "molbio-notebook-empty-primary", attr: { type: "button" } });
      primaryBtn.setAttribute("aria-label", emptyModel.primary.description);
      primaryBtn.addEventListener("click", () => runEmptyAction(emptyModel.primary));
      for (const action of emptyModel.secondary.slice(0, 3)) {
        const btn = actions.createEl("button", { text: action.label, attr: { type: "button" } });
        btn.setAttribute("aria-label", action.description);
        btn.addEventListener("click", () => runEmptyAction(action));
      }
      return;
    }

    // Show the folder under a name only when another listed row shares that
    // name; the full path when the folder matches too (pUC19.md vs pUC19.canvas).
    const nameCounts = this.nameCounts;
    const nameFolderCounts = this.nameFolderCounts;
    const projectPaths = renderedRows.filter((row) => row.kind === "project").map((row) => row.path);
    if (projectPaths.length) this.offProjectLinks ??= retainProjectLinks(this.app, () => {
      if (!this.tableBody.isConnected) return;
      this.windowSignature = "";
      this.renderBodyOnly(true);
    });
    const projectCounts = projectEntryCounts(this.app, projectPaths);
    const now = Date.now();
    spacer(window.before);
    for (const row of renderedRows) {
      // Register the row in the delegation lookup map. The
      // tableBody keydown listener (attachTableBodyDelegation) resolves
      // dataset.path -> row via this map.
      this.renderedRowsByPath.set(row.path, row);
      const tr = this.tableBody.createEl("tr");
      tr.addClass("molbio-notebook-row");
      tr.dataset.path = row.path;
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("aria-selected", String(this.selectedRowPath === row.path));
      if (row.file) {
        attachFileRowConventions(this.app, tr, () => this.resolveRowFile(row), {
          source: NOTEBOOK_HOME_FILE_MENU_SOURCE,
          hoverParent: this,
          extendMenu: (menu) => this.addRowMenuItems(menu, row),
          onActivate: (evt) => this.activateRow(row, evt),
        });
      }

      tr.createEl("td", { text: kindLabel(row.kind), cls: `molbio-notebook-kind molbio-notebook-kind--${row.kind}` });

      const nameCell = tr.createEl("td", { cls: "molbio-notebook-name-cell" });
      const nameLine = nameCell.createDiv({ cls: "molbio-notebook-name-line" });
      const name = nameLine.createDiv({ cls: "molbio-notebook-name" });
      appendMiddleTruncatedName(name, row.name);
      if (isResearchFrontmatterPrivate(row.frontmatter)) appendPrivateNoteBadge(nameLine);
      const nameKey = row.name.toLowerCase();
      if ((nameCounts.get(nameKey) ?? 0) > 1) {
        const sameFolder = (nameFolderCounts.get(`${nameKey}\u0000${row.folder}`) ?? 0) > 1;
        nameCell.createDiv({
          text: sameFolder ? row.path : row.folder === "/" ? "Vault root" : row.folder,
          cls: "molbio-notebook-name-folder",
        });
      }
      const statusModel = this.rowStatusModel(row);
      const compactStatus = statusModel.tone !== "clean" && statusModel.label !== "Ready" ? statusModel.label : null;
      // Narrow panes hide Context and Status. Include non-clean status first
      // so an ellipsis cannot hide it; keep one accessible copy of that status.
      const entryCount = projectCounts.get(row.path);
      const about = entryCount === undefined ? (row.about === row.name ? "" : row.about)
        : `${entryCount} ${entryCount === 1 ? "entry" : "entries"}`;
      const compactSummary = [compactStatus, about === "—" ? null : about, (nameCounts.get(nameKey) ?? 0) > 1 ? row.folder : null].filter(Boolean).join(" · ");
      if (compactSummary) nameCell.createDiv({ text: compactSummary, cls: "molbio-notebook-name-summary", attr: { "aria-hidden": "true" } });
      if (compactStatus) nameCell.createSpan({ text: compactStatus, cls: "molbio-sr-only molbio-notebook-compact-status" });

      // Context lines are single-line with an ellipsis. syncTruncationLabel()
      // adds a tooltip on hover only when a line is clipped.
      const context = tr.createEl("td", { cls: "molbio-notebook-context-cell" });
      if (about) context.createDiv({ text: about, cls: "molbio-notebook-summary" });

      const status = tr.createEl("td", { cls: "molbio-notebook-status-cell" });
      const statusStack = status.createDiv({ cls: "molbio-notebook-status-stack" });
      statusStack.createDiv({
        text: statusModel.label,
        cls: `molbio-notebook-status-line molbio-notebook-status-line--${statusModel.tone}`,
        attr: { "aria-label": statusModel.title },
      });
      if (statusModel.detail) {
        statusStack.createDiv({
          text: statusModel.detail,
          cls: "molbio-notebook-status-subline",
          attr: { "aria-label": `${statusModel.label}: ${statusModel.detail}`, title: `${statusModel.label}: ${statusModel.detail}` },
        });
      }

      const updated = notebookRowUpdated(row);
      tr.createEl("td", {
        cls: "molbio-notebook-updated-cell",
        text: updated > 0 ? relativeTime(new Date(updated).toISOString(), now) : "—",
        attr: updated > 0 ? { title: new Date(updated).toLocaleString() } : {},
      });

      const actionsCell = tr.createEl("td", { cls: "molbio-notebook-actions-cell" });
      const actions = actionsCell.createDiv({ cls: "molbio-notebook-actions" });
      const actionModel = buildNotebookReviewActionModel(row.review);
      const primaryAction = actionModel.primaryAction;
      if (primaryAction && row.review.status === "needs-review" && primaryAction.reasonCode !== "stale-metadata") {
        this.rowPrimaryActionButton(actions, this.shortRowActionLabel(primaryAction.actionLabel), primaryAction.title, () => void this.runReviewAction(row, primaryAction));
      } else if (row.kind === "plasmid") {
        this.rowPrimaryActionButton(actions, "Map", `Open ${row.name} and show the plasmid panel`, () => void this.openMap(row));
      } else if (row.kind === "operation-report" || row.kind === "cloning-canvas") {
        this.rowPrimaryActionButton(actions, "Review", "Review operation status, outputs, provenance, and next action", () => this.renderDetail(row));
      } else {
        this.rowPrimaryActionButton(actions, "Open", `Open ${row.path}`, () => void this.openRow(row));
      }
      // The ⋯ button opens the same menu as right-click: MolBio actions plus
      // Obsidian's file-menu items (and any other plugin's). It stops the
      // click so the row does not also open the note.
      const more = actions.createEl("button", {
        text: "⋯",
        cls: "molbio-notebook-action-more",
        attr: { type: "button", "aria-label": "More actions", "aria-haspopup": "menu" },
      });
      more.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.showRowMenu(row, more);
      });
    }
    spacer(window.after);
    if (focusedPath) {
      const replacement = Array.from(this.tableBody.querySelectorAll<HTMLElement>("tr[data-path]"))
        .find(row => row.dataset.path === focusedPath);
      const label = focused?.getAttribute("aria-label");
      const control = label && Array.from(replacement?.querySelectorAll("button") ?? [])
        .find(button => button.getAttribute("aria-label") === label);
      (control || replacement)?.focus({ preventScroll: true });
    }
  }

  private currentPagination(): NotebookHomePagination {
    return paginateNotebookRows(this.filteredRows.length, this.pageIndex, this.pageSize);
  }

  private currentPageRows(page = this.currentPagination()): NotebookRow[] {
    return this.filteredRows.slice(page.start, page.end);
  }

  private renderPagination(page: NotebookHomePagination): void {
    if (!this.paginationEl) return;
    this.paginationEl.empty();
    // A single page needs no pager; the toolbar summary covers the counts.
    this.paginationEl.toggleClass("is-empty", page.total <= page.pageSize);
    if (page.total <= page.pageSize) return;
    const label = this.paginationEl.createSpan({
      cls: "molbio-notebook-pagination-label",
      text: page.summary,
    });
    label.setAttribute("aria-live", "polite");

    const controls = this.paginationEl.createDiv({ cls: "molbio-notebook-pagination-controls" });
    const previous = controls.createEl("button", {
      text: "Previous",
      attr: {
        type: "button",
        "aria-label": page.hasPrevious ? "Show previous Notebook page" : "Already on the first page",
      },
    });
    previous.disabled = !page.hasPrevious;
    previous.addEventListener("click", () => {
      this.pageIndex = Math.max(0, this.pageIndex - 1);
      // Pagination only re-slices the existing filteredRows.
      this.renderBodyOnly();
    });
    controls.createSpan({
      cls: "molbio-notebook-pagination-page",
      text: `Page ${(page.pageIndex + 1).toLocaleString()} of ${page.pageCount.toLocaleString()}`,
    });
    const next = controls.createEl("button", {
      text: "Next",
      attr: {
        type: "button",
        "aria-label": page.hasNext ? "Show next Notebook page" : "Already on the last page",
      },
    });
    next.disabled = !page.hasNext;
    next.addEventListener("click", () => {
      this.pageIndex = Math.min(page.pageCount - 1, this.pageIndex + 1);
      // Pagination only re-slices the existing filteredRows.
      this.renderBodyOnly();
    });
  }

  private renderTabIntro(): void {
    if (!this.tabIntroEl) return;
    this.stopEvidenceIntro?.();
    this.stopEvidenceIntro = undefined;
    const guidance = NOTEBOOK_TAB_GUIDANCE[this.activeTab];
    this.tabIntroEl.empty();
    if (this.activeTab === "start") {
      this.tabIntroEl.toggleClass("is-empty", true);
      this.tabIntroEl.removeAttribute("title");
      return;
    }
    // Other tabs fill the lane row's one clipped line.
    this.tabIntroEl.toggleClass("is-empty", false);
    this.tabIntroEl.removeAttribute("title");
    this.tabIntroEl.createEl("strong", { text: guidance.title });
    if (this.activeTab === "research" || this.activeTab === "projects") this.renderResearchEvidenceSummary(this.tabIntroEl);
    this.tabIntroEl.createEl("span", { text: guidance.body });
    const laneStats = this.laneStats(this.activeTab);
    if (laneStats) {
      this.tabIntroEl.createEl("span", {
        cls: "molbio-notebook-lane-stats",
        text: laneStats.map(([label, count]) => `${label} ${count.toLocaleString()}`).join(" · "),
        attr: { title: this.scopeNote() },
      });
    }
    this.updateTabIntroTooltip(this.tabIntroEl);
  }

  private updateTabIntroTooltip(el: HTMLElement): void {
    setTooltip(el, Array.from(el.children).map(child => child.textContent).join(" · "));
  }

  private renderResearchEvidenceSummary(parent: HTMLElement): void {
    const projects = this.activeTab === "projects"
      ? new Set(this.rows.filter(row => this.rowMatchesSavedView(row, "projects")).map(row => row.path))
      : null;
    const notes = this.rows.filter(row => {
      if (!projects) return researchKindForFrontmatter(row.frontmatter) != null;
      if (projects.has(row.path)) return true;
      if (!row.file || !row.frontmatter?.project || !isProjectEntryFrontmatter(row.frontmatter)) return false;
      const cache = this.app.metadataCache.getFileCache(row.file);
      return entryPropertyTargets(this.app, row.file, cache, "project").some(file => projects.has(file.path));
    });
    if (!notes.length) return;
    const summary = parent.createSpan();
    const objects = new Map(notes.flatMap(row => {
      const object = researchObjectFromRow(row);
      return object ? [[row.path, object] as const] : [];
    }));
    const { totals } = buildNotebookEvidenceMatrix([...objects.values()]);
    const details = objects.size ? parent.createSpan() : undefined;
    const coverage = `${totals.withCitation.toLocaleString()} cited · ${totals.withInventory.toLocaleString()} inventoried`;
    details?.setText(coverage);
    const refresh = () => renderEvidenceSummary(summary, this.app, notes, groups => {
      if (summary.parentElement !== parent) return;
      const gaps = groups?.filter(({ note, items }) => {
        const object = objects.get(note.path);
        return object && evidenceGapReasons(object, items.some(item => !!item.file)).length > 0;
      }).length;
      details?.setText(gaps === undefined ? coverage : `${coverage} · ${gaps.toLocaleString()} records with gaps`);
      this.updateTabIntroTooltip(parent);
    });
    this.stopEvidenceIntro = watchEvidenceFiles(this.app, () => notes, refresh);
    refresh();
  }

  /** The span a Verified row's reviews cover, when none covers the whole reference or a trace record verifies it. */
  private verifiedSpan(row: NotebookRow): string | null {
    if ((row.verification === "verified" && !row.directReview) || !row.verifications.length) return null;
    const verdicts = row.verifications.map((path) => msaReviewVerdict(this.app, path, row.path,
      row.file ? referenceFingerprintsOf(row.file, row.content) : undefined, this.reviewEvidenceHashes));
    return verdicts.includes("Verified") ? null : verdicts.find((verdict) => verdict?.startsWith("Verified over")) ?? null;
  }

  private rowStatusModel(row: NotebookRow): { label: string; detail: string | null; tone: "clean" | "draft" | "review" | "warning"; title: string } {
    const reviewIssues = notebookReviewIssueReasons(row.review.reasons);
    const reviewIssueCount = reviewIssues.length;
    const firstReason = reviewIssues[0]?.label ?? null;
    const lastActivity = row.lastActivity ? `${relativeTime(row.lastActivity)} activity` : null;
    const title = [
      row.review.summary,
      row.review.badges.map(reviewBadgeLabel).join(" · "),
      row.verificationDetails.length ? `Verification: ${row.verificationDetails.join(" · ")}` : null,
      row.staleMetadata ? "Metadata sync available" : null,
      row.reviewState !== "open" ? `Review state: ${row.reviewState}` : null,
      lastActivity,
    ].filter(Boolean).join(" · ");

    if (row.operationStatus === "failed") {
      return { label: "Failed", detail: firstReason ?? lastActivity, tone: "warning", title };
    }
    if (notebookRowVerification(row) !== "verified") {
      if (row.checkingReviews?.length || row.directReview === "checking") return { label: "Checking", detail: lastActivity, tone: "review", title };
      // A current warning shows first, then a check that could not be made, then the historical verdicts: a review that reads earlier hides neither.
      if (row.warningReviews?.length) {
        const verdict = msaReviewVerdict(this.app, row.warningReviews[0], row.path,
          row.file ? referenceFingerprintsOf(row.file, row.content) : undefined, this.reviewEvidenceHashes) ?? "Warning";
        const [label, detail] = verdict.split(/ over (.*)/s);
        return { label, detail: detail ? `over ${detail}` : lastActivity, tone: "warning", title };
      }
      if (row.reviewCheckFailed || row.directReview === "unreadable") return { label: "Could not check", detail: lastActivity, tone: "warning", title };
      if (row.outdatedReviews?.length) return { label: "Verdict out of date", detail: lastActivity, tone: "warning", title };
      if (row.uncheckedReviews?.length) return { label: "Verified earlier", detail: lastActivity, tone: "review", title };
      if (row.directReview === "earlier") return { label: "Reviewed earlier", detail: lastActivity, tone: "review", title };
    }
    if (row.review.status === "needs-review") {
      return {
        label: `Review · ${reviewIssueCount.toLocaleString()}`,
        detail: firstReason ?? (row.staleMetadata ? "Sync available" : lastActivity),
        tone: "review",
        title,
      };
    }
    const verdict = notebookRowVerification(row);
    if (verdict === "verified") {
      // A verdict over part of the reference says which part ("over 96–161 (66 of 815 bp)").
      return { label: "Verified", detail: this.verifiedSpan(row)?.replace(/^Verified /, "") ?? lastActivity, tone: "clean", title };
    }
    if (verdict === "warning") {
      return { label: "Check", detail: row.verificationDetails[0] ?? lastActivity, tone: "warning", title };
    }
    const noteStatus = asString(row.frontmatter?.["molbio-status"]) ?? asString(row.frontmatter?.status);
    return { label: noteStatus?.toLowerCase() === "draft" || row.kind === "plasmid" ? "Draft" : "Ready", detail: lastActivity, tone: "draft", title };
  }

  private renderStartPanel(): void {
    this.startPanelEl.empty();
    this.updateLayoutState();
    // All has no start panel: New… in the header holds the create and import
    // commands, and the tab strip carries the
    // counts, so the table starts right under the toolbar.
    this.startPanelEl.hidden = this.activeTab !== "library"
      && this.activeTab !== "projects"
      && this.activeTab !== "modules"
      && this.activeTab !== "operations"
      && this.activeTab !== "imports";
    if (this.activeTab === "library") {
      this.renderLibraryFrontDoor(this.startPanelEl);
      return;
    }
    if (this.activeTab === "projects") {
      this.renderProjectFrontDoor(this.startPanelEl);
      return;
    }
    if (this.activeTab === "modules") {
      this.renderCustomizeFrontDoor(this.startPanelEl);
      return;
    }
    if (this.activeTab === "operations") {
      this.renderOperationCatalog(this.startPanelEl);
      return;
    }
    if (this.activeTab === "imports") {
      this.renderImportFrontDoor(this.startPanelEl);
    }
  }

  /** Scope wording for count tooltips (tabs and lane stats). */
  private scopeNote(): string {
    return this.includeExports
      ? `Includes ${this.excludedExportCount} export files. Test notes stay excluded.`
      : `Excludes ${this.excludedExportCount} export files and test notes unless included.`;
  }

  /**
   * Lane-specific counts that no tab carries. They print as one muted line in
   * the tab intro instead of a second row of stat tiles.
   */
  private laneStats(tab: NotebookHomeTab): Array<[string, number]> | null {
    if (tab === "library") {
      return [
        ["Plasmids", this.rows.filter((row) => row.kind === "plasmid").length],
        ["Primers", this.rows.filter((row) => row.kind === "primer-library").length],
        ["Feature mentions", this.rows.filter((row) => /feature/i.test(row.searchText)).length],
      ];
    }
    if (tab === "projects") {
      const projectRows = this.rows.filter((row) => this.rowMatchesSavedView(row, "projects"));
      return [
        ["Need review", projectRows.filter((row) => this.rowMatchesSavedView(row, "needs-review")).length],
        ["With activity", projectRows.filter((row) => row.activityCount > 0 || row.lastActivity != null).length],
      ];
    }
    if (tab === "modules") {
      const moduleRows = this.rows.filter((row) => this.rowMatchesSavedView(row, "agent-module-outputs"));
      return [
        ["Need review", moduleRows.filter((row) => this.rowMatchesSavedView(row, "needs-review")).length],
        ["Reports", moduleRows.filter((row) => row.kind === "operation-report").length],
        ["With activity", moduleRows.filter((row) => row.activityCount > 0 || row.lastActivity != null).length],
      ];
    }
    return null;
  }

  private updateLayoutState(): void {
    this.contentEl.toggleClass("is-start-lane", this.activeTab === "start");
    this.contentEl.toggleClass(
      "is-front-door-lane",
      this.activeTab === "start" || this.activeTab === "library" || this.activeTab === "projects" || this.activeTab === "modules" || this.activeTab === "operations" || this.activeTab === "imports",
    );
  }

  private renderImportFrontDoor(parent: HTMLElement): void {
    const actions = parent.createDiv({ cls: "molbio-notebook-home-actions" });
    for (const card of [
      { label: "FASTA", desc: "Sequence map", command: "import-fasta" },
      { label: "GenBank", desc: "Features", command: "import-genbank" },
      { label: "Accession", desc: "NCBI/Addgene", command: "import-accession" },
      { label: "Trace", desc: "Sanger", command: "import-ab1" },
      { label: "Artifact Inbox", desc: "Files", command: "open-artifact-inbox" },
      { label: "Review imports", desc: "Rows below", run: () => this.activateFrontDoorView("imported-files") },
    ]) this.renderHomeActionCard(actions, card);
  }

  private renderLibraryFrontDoor(parent: HTMLElement): void {
    const actions = parent.createDiv({ cls: "molbio-notebook-home-actions molbio-notebook-home-actions--primary" });
    for (const card of [
      { label: "Plasmids", desc: "Construct maps", command: "open-library" },
      { label: "Find feature", desc: "Vault search", command: "find-feature" },
      { label: "Custom signatures", desc: "Auto-annotation", command: "open-feature-library" },
      { label: "Primers", desc: "Saved primers", command: "primer-library" },
    ]) this.renderHomeActionCard(actions, card);
  }

  private renderProjectFrontDoor(parent: HTMLElement): void {
    const actions = parent.createDiv({ cls: "molbio-notebook-home-actions molbio-notebook-home-actions--primary" });
    for (const card of [
      { label: "New project", desc: "Project record", command: "new-project-record" },
      { label: "Research objects", desc: "Rows below", run: () => this.activateFrontDoorView("research-objects") },
      { label: "Artifacts", desc: "Data files", run: () => this.activateFrontDoorView("artifacts-data") },
    ]) this.renderHomeActionCard(actions, card);
  }

  private renderCustomizeFrontDoor(parent: HTMLElement): void {
    const actions = parent.createDiv({ cls: "molbio-notebook-home-actions molbio-notebook-home-actions--primary" });
    for (const card of [
      { label: "Module manager", desc: "Adapters", run: () => this.openModuleManager() },
      { label: "Run", desc: "Catalog", run: () => this.setTab("operations") },
      { label: "Outputs", desc: "Module rows", run: () => this.activateFrontDoorView("agent-module-outputs") },
      { label: "Review", desc: "Needs attention", run: () => this.setTab("review") },
    ]) this.renderHomeActionCard(actions, card);
  }

  private renderHomeActionCard(parent: HTMLElement, card: { label: string; desc: string; command?: string; run?: () => void }): void {
    const btn = parent.createEl("button", {
      cls: "molbio-notebook-home-card",
      attr: { type: "button", "aria-label": `${card.label}: ${card.desc}` },
    });
    const label = btn.createEl("strong", { text: card.label });
    const desc = btn.createEl("span", { text: card.desc });
    btn.addEventListener("click", () => {
      if (card.command) {
        this.close();
        this.executeCommand(card.command);
      } else card.run?.();
    });
  }

  private renderOperationCatalog(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-notebook-operation-catalog" });
    const header = section.createDiv({ cls: "molbio-notebook-operation-catalog-header" });
    header.createEl("h4", { text: "Run" });
    header.createEl("p", {
      cls: "molbio-notebook-muted",
      text: "Available operations.",
    });
    const operations = getRegisteredOperations().slice().sort((a, b) => a.name.localeCompare(b.name));
    const grid = section.createDiv({ cls: "molbio-notebook-operation-grid" });
    if (operations.length === 0) {
      grid.createEl("p", { cls: "molbio-notebook-muted", text: "No registered operations are available yet." });
      return;
    }
    const operationCommands: Readonly<Record<string, string>> = {
      "artifact_register": "new-artifact-record",
      "bases_create_or_update": "create-starter-bases",
      "build-artifact-inbox": "open-artifact-inbox",
      "build-ro-crate-metadata": "export-ro-crate-package",
      "canvas_strategy_emit": "emit-strategy-canvas",
      "codon_cluster_build": "open-codon-cluster",
      "connections_center_build": "open-connections-center",
      "construct_deps_graph": "open-construct-deps",
      "crispr-guide-scan": "find-crispr-guides",
      "crossref-work-to-article-note": "import-article-doi",
      "excalidraw_emit_connections": "excalidraw-export-notebook-graph",
      "excalidraw_emit_graph": "excalidraw-export-notebook-graph",
      "excalidraw_emit_inventory": "excalidraw-export-inventory-graph",
      "excalidraw_emit_plasmid": "excalidraw-export-active-note",
      "export_package_materialize": "export-ro-crate-package",
      "feature_inventory_build": "find-feature",
      "find_conflicts": "open-conflict-dashboard",
      "go_dag_slice": "open-go-dag",
      "golden_gate_assemble": "golden-gate-assembly",
      "golden_gate_catalog": "golden-gate-assembly",
      "golden_gate_create_construct": "golden-gate-assembly",
      "golden_gate_design": "golden-gate-assembly",
      "golden_gate_domesticate": "golden-gate-assembly",
      "golden_gate_plan_overview": "golden-gate-assembly",
      "golden_gate_splitset": "golden-gate-assembly",
      "golden_gate_validate": "golden-gate-assembly",
      "inventory_bulk_import": "inventory-bulk-import",
      "inventory_bulk_import_dry_run": "inventory-bulk-import",
      "inventory_drift_report_build": "open-inventory",
      "inventory_index_build": "open-inventory",
      "inventory_item_lookup": "open-inventory",
      "inventory_item_register": "open-inventory",
      "inventory_item_update": "open-inventory",
      "inventory_plasmid_links_build": "open-inventory",
      "inventory_transaction_build": "open-inventory",
      "lineage_canvas": "show-lineage",
      "notebook_connections_build": "open-connections-center",
      "notebook_relationship_canvas": "open-notebook-knowledge-graph",
      "operation_report_create": "open-notebook-home-reports",
      "ppi_network": "open-ppi-network",
      "provenance_timeline_build": "open-provenance-timeline",
      "quick-align": "align-sequences",
      "restriction-scan": "simulate-digest",
      "restriction_heatmap_build": "open-restriction-heatmap",
      "reverse-complement": "reverse-complement-whole",
      "sankey_operations_build": "sankey-operations",
      "similarity_graph": "open-similarity-graph",
      "taxonomy_tree": "open-taxonomy-tree",
    };
    const disabledReason = "Open a note first to run this operation.";
    const hasActivePlasmid = !!this.app.workspace.getActiveFile();
    for (const op of operations.slice(0, 8)) {
      const card = grid.createDiv({ cls: "molbio-notebook-operation-card" });
      const displayName = this.operationDisplayName(op.name);
      const title = card.createEl("strong", { text: displayName });
      title.setAttribute("aria-label", op.name);
      const desc = card.createEl("span", { text: op.description });
      desc.setAttribute("aria-label", op.description);
      const chips = card.createDiv({ cls: "molbio-notebook-operation-chips" });
      chips.createSpan({ text: op.requiresWrites ? "Write" : "Read", cls: `molbio-notebook-operation-chip${op.requiresWrites ? " is-write" : ""}` });
      chips.createSpan({ text: hasActivePlasmid ? "Ready" : "Needs note", cls: `molbio-notebook-operation-chip${hasActivePlasmid ? " is-ready" : ""}` });
      const actions = card.createDiv({ cls: "molbio-notebook-operation-actions" });
      const copy = actions.createEl("button", { text: "Copy", attr: { type: "button", "aria-label": `Copy operation name ${op.name}` } });
      copy.addEventListener("click", async () => {
        const session = this.captureModalSession();
        if (!this.isModalSessionCurrent(session)) return;
        if (!navigator.clipboard?.writeText) {
          if (this.isModalSessionCurrent(session)) notify.copyFailed("no-api");
          return;
        }
        copy.disabled = true;
        try {
          await navigator.clipboard.writeText(op.name);
          if (this.isModalSessionCurrent(session)) notify.copied(`operation name: ${op.name}`);
        } catch {
          if (this.isModalSessionCurrent(session)) notify.copyFailed("manual");
        } finally {
          if (this.isModalSessionCurrent(session)) copy.disabled = false;
        }
      });
      const mappedCommand = operationCommands[op.name];
      const commandId = mappedCommand ?? "construct-workflow";
      const run = actions.createEl("button", {
        text: mappedCommand ? "Open" : "Choose",
        attr: {
          type: "button",
        },
      });
      if (!hasActivePlasmid) setTooltip(run, disabledReason);
      run.setAttribute(
        "aria-label",
        mappedCommand ? `Open: ${displayName}` : "Choose: Browse workflow tools for the active note",
      );
      setButtonDisabledReason(run, !hasActivePlasmid, disabledReason);
      run.addEventListener("click", () => {
        this.close();
        this.executeCommand(commandId);
      });
    }
  }

  private operationDisplayName(name: string): string {
    return name
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1))
      .join(" ");
  }

  private openModuleManager(): void {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins;
    const plugin = getMolBioPlugin(registry) as ModuleManagerPlugin | undefined;
    if (!plugin?.settings || !plugin.saveSettings) {
      notify.warn("MolBio plugin settings are unavailable; reload the plugin and try again.");
      return;
    }
    new ModuleManagerModal(this.app, plugin).open();
  }

  private actionButton(parent: HTMLElement, text: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = parent.createEl("button", { text, attr: { type: "button", "aria-label": title } });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onClick();
    });
    return btn;
  }

  /** A row's primary action. The label has its own span so a long one ends
   *  in an ellipsis instead of running into the ⋯ button beside it. */
  private rowPrimaryActionButton(parent: HTMLElement, text: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = this.actionButton(parent, "", title, onClick);
    btn.addClass("molbio-notebook-action-primary");
    btn.createSpan({ cls: "molbio-notebook-action-label", text });
    return btn;
  }

  private shortRowActionLabel(label: string): string {
    const labels: Record<string, string> = {
      "Sync metadata": "Sync",
      "Save queryable properties": "Save properties",
      "Assign id": "Assign ID",
      "Choose duplicate to re-id": "Resolve",
      "Add sequence": "Add seq",
      "Choose length or sequence fix": "Fix length",
      "Run Dataview sync": "Sync",
      "Add source metadata": "Source",
      "Repair source link": "Repair",
      "Add citation": "Citation",
      "Add artifact": "Artifact",
      "Add inventory": "Inventory",
      "Add sync target": "Sync target",
      "Link parent note": "Link parent",
      "Repair parent link": "Repair",
      "Import verification trace": "Import trace",
      "Review and rerun": "Rerun",
      "Inspect provenance": "History",
      "Add operation slug": "Set operation",
      "Add operation status": "Status",
      "Add protein block": "Protein",
      "Link trace to source": "Link trace",
      "Repair trace reference": "Repair",
    };
    return labels[label] ?? label;
  }

  /** The project queue enters Notebook at the entry's existing review controls. */
  showProjectEntryReview(file: TFile): void {
    this.projectReviewTarget = file;
    this.revealProjectEntryReview();
  }

  private revealProjectEntryReview(): void {
    const file = this.projectReviewTarget;
    if (!file) return;
    const row = this.rows.find((candidate) => candidate.file === file);
    if (!row && this.scanProgress.phase !== "complete") return;
    this.projectReviewTarget = null;
    if (!row) {
      notify.warn(`Could not open ${file.basename} for review.`);
      return;
    }
    this.renderDetail(row);
    this.detailEl.querySelector<HTMLButtonElement>(".molbio-notebook-detail-close")?.focus({ preventScroll: true });
  }

  /** Redrawing the pane for the row it already shows (a check settled, a vault refresh) keeps keyboard focus on the control the person was on; a pane for another row starts fresh. */
  private renderDetail(row: NotebookRow): void {
    const open = this.selectedRowPath === row.path ? this.detailEl : null;
    redrawKeepingFocus(open, () => this.drawDetail(row), { fallback: () => this.detailEl.querySelector<HTMLElement>(".molbio-notebook-detail-close") });
  }

  private drawDetail(row: NotebookRow): void {
    this.stopEvidenceDetail?.();
    this.selectedRowPath = row.path;
    this.updateSelectedRowSelection();
    this.detailEl.empty();
    this.detailEl.removeClass("is-empty");
    const detailHeader = this.detailEl.createDiv({ cls: "molbio-notebook-detail-header" });
    detailHeader.createEl("h4", { text: row.name });
    const closeDetail = detailHeader.createEl("button", {
      text: "Close",
      cls: "molbio-notebook-detail-close",
      attr: { type: "button" },
    });
    closeDetail.addEventListener("click", () => this.closeDetail());
    this.detailEl.createEl("p", { text: row.summary, cls: "molbio-notebook-detail-summary" });
    const members = row.kind === "project" ? projectEntries(this.app, row.path) : [];
    if (row.kind === "project") {
      const section = this.detailEl.createDiv({ cls: "molbio-project-entries" });
      renderProjectEntries(section, members, (file) => void this.openVaultPath(file.path));
    }
    const reviewBox = this.detailEl.createDiv({
      cls: `molbio-notebook-review-box molbio-notebook-review-box--${row.review.status}`,
    });
    // A clean review's summary would repeat the heading ("No review issues").
    if (row.review.status === "needs-review") {
      reviewBox.createEl("h5", { text: "Needs review" });
      reviewBox.createEl("p", { text: row.review.summary });
    } else reviewBox.createEl("h5", { text: "No review issues" });
    if (row.review.reasons.length > 0) {
      const list = reviewBox.createDiv({ cls: "molbio-notebook-review-list" });
      for (const item of row.review.reasons) {
        this.renderReviewReason(list, row, item);
      }
    }
    if (row.review.suggestedActions.length > 0) {
      const actions = reviewBox.createDiv({ cls: "molbio-notebook-review-suggestions" });
      actions.createSpan({ text: "Suggested: " });
      actions.createSpan({ text: row.review.suggestedActions.join(" ") });
    }

    const dl = this.detailEl.createEl("dl", { cls: "molbio-notebook-detail-list" });
    this.detailItem(dl, "Type", kindLabel(row.kind));
    this.detailItem(dl, "Path", row.path);
    this.detailItem(dl, "Folder", row.folder);
    this.detailItem(dl, "MolBio ID", row.molbioId ?? "Missing");
    this.detailItem(dl, "Tags", row.tags.length ? row.tags.map((tag) => `#${tag}`).join(" ") : "None");
    this.detailItem(dl, "Parents", row.parents.length ? row.parents.join(", ") : "None");
    this.detailItem(dl, "Operation", row.operation ?? "None");
    this.detailItem(dl, "Operation Status", row.operationStatus ?? "None");
    this.detailItem(dl, "Role", row.nodeRole || "None");
    // The stored state says "verified" for a saved direct review; while that review is being checked, or is not the one the trace and reference now show, the row says what the Status column says.
    const verificationState = ["verified", "evidence-unchecked"].includes(row.nodeState.toLowerCase());
    const verdict = notebookRowVerification(row);
    const reviewedState = verificationState && (row.directReview || verdict === "verified" || verdict === "warning")
      ? verdict === "verified" ? "Verified" : verdict === "warning" ? "Warning"
        : row.directReview && { checking: "Checking", earlier: "Reviewed earlier", unreadable: "Could not check" }[row.directReview] : undefined;
    this.detailItem(dl, "State", reviewedState ?? (row.nodeState || "None"));
    this.detailItem(dl, "Review Badges", row.reviewBadges.length ? row.reviewBadges.join(", ") : "None");
    this.detailItem(dl, "Lineage Depth", row.lineageDepth == null ? "Unknown or cyclic" : String(row.lineageDepth));
    dl.createEl("dt", { text: "Evidence" });
    const evidence = dl.createEl("dd");
    const evidenceNotes = [
      row,
      ...members.map(({ file }) => ({ path: file.path, frontmatter: this.app.metadataCache.getFileCache(file)?.frontmatter })),
    ];
    const evidenceSummary = evidence.createSpan();
    // The same scope as the project's own overview: a file counts once, and files an entry's text links to are included.
    const projectFile = row.kind === "project" ? row.file : undefined;
    const evidenceScope = projectFile ? projectEvidenceScope(this.app, projectFile, members) : undefined;
    const refreshEvidence = () => renderEvidenceSummary(evidenceSummary, this.app, evidenceNotes, undefined, evidenceScope);
    this.stopEvidenceDetail = watchEvidenceFiles(this.app, () => evidenceNotes, refreshEvidence, evidenceScope);
    refreshEvidence();
    if (row.file) {
      const file = row.file;
      this.actionButton(evidence, "Evidence details", "Evidence details", () =>
        new NotebookEvidenceModal(this.app, [file, ...members.map(entry => entry.file)],
          () => this.closeNow(), projectFile ? projectEvidenceScope(this.app, projectFile, members) : undefined).open());
    }
    this.detailItem(dl, "Verification", this.verifiedSpan(row) ?? (verdict === "no construct verdict" ? "No construct verdict" : verdict));
    if (row.verificationDetails.length) this.detailItem(dl, row.directReview ? "Saved verification details" : "Verify Detail", row.verificationDetails.join(" · "));
    this.detailItem(dl, "Review State", row.reviewState === "open" ? "Open" : `${row.reviewState}${row.reviewedAt ? ` · ${row.reviewedAt}` : ""}`);
    this.detailItem(dl, "Activity", row.activityCount ? `${row.activityCount} ${row.activityCount === 1 ? "entry" : "entries"}${row.lastActivity ? ` · latest ${relativeTime(row.lastActivity)}` : ""}` : "No activity recorded");
    this.detailItem(dl, "Metadata", row.staleMetadata ? "Needs Dataview sync" : "Current enough for index");
    if (row.kind === "protein") {
      this.detailItem(dl, "Source Feature", asString(row.frontmatter?.source_feature_name) ?? asString(row.frontmatter?.source_feature) ?? "Not recorded");
      this.detailItem(dl, "Source Range", asString(row.frontmatter?.source_range) ?? "Not recorded");
      this.detailItem(dl, "Source Strand", row.frontmatter?.source_strand != null ? String(row.frontmatter.source_strand) : "Not recorded");
      this.detailItem(dl, "UniProt", asString(row.frontmatter?.uniprot) ?? "None");
    }
    const researchKind = researchKindForFrontmatter(row.frontmatter);
    if (researchKind) {
      this.detailItem(dl, "Research Kind", researchKindLabel(researchKind));
      this.detailItem(dl, "Project", asString(row.frontmatter?.project) ?? "Not recorded");
      this.detailItem(dl, "DOI", asString(row.frontmatter?.doi) ?? "None");
      this.detailItem(dl, "Citekey", asString(row.frontmatter?.citekey) ?? "None");
      const links = frontmatterListCount(row.frontmatter?.links);
      if (row.kind !== "project" || links > 0) this.detailItem(dl, "Links", String(links));
      this.detailItem(dl, "Modules", String(frontmatterListCount(row.frontmatter?.modules)));
    }
    if (row.kind === "operation-report") {
      this.detailItem(dl, "Output Status", row.operationStatus ?? row.review.status);
      this.detailItem(dl, "Output Discovery", "This report is indexed here for source, provenance, export, and next workflow review.");
      const exportPath = asString(row.frontmatter?.["molbio-export-path"]);
      if (exportPath) this.detailItem(dl, "Artifact", exportPath);
      const exportLabel = asString(row.frontmatter?.["molbio-export-label"]);
      if (exportLabel) this.detailItem(dl, "Artifact Label", exportLabel);
    }
    if (row.kind === "provenance") {
      this.detailItem(dl, "Source Note", asString(row.frontmatter?.source_note) ?? "Not recorded");
      this.detailItem(dl, "Activity Count", String(asNumber(row.frontmatter?.activity_count) ?? row.activityCount));
      const lastActivityRaw = asString(row.frontmatter?.["last-activity"])
        ?? asString(row.frontmatter?.last_activity)
        ?? row.lastActivity;
      const lastActivityDate = lastActivityRaw ? new Date(lastActivityRaw) : null;
      const lastActivityLabel = lastActivityDate && Number.isFinite(lastActivityDate.getTime())
        ? localDateTime(lastActivityDate)
        : lastActivityRaw ?? "Not recorded";
      this.detailItem(dl, "Last Activity", lastActivityLabel);
      this.detailItem(dl, "Output Discovery", "The note keeps a readable activity history in its collapsed MolBio activity section.");
    }
    if (row.kind === "trace" || row.verificationDetails.length > 0 || asString(row.frontmatter?.["molbio-verification-report"])) {
      this.detailItem(dl, "Trace File", asString(row.frontmatter?.["molbio-verification-trace"]) ?? row.path);
      this.detailItem(dl, "Trace Sample", asString(row.frontmatter?.["molbio-verification-sample"]) ?? "Not recorded");
      this.detailItem(dl, "Reference", asString(row.frontmatter?.["molbio-verification-reference"]) ?? asString(row.frontmatter?.source_plasmid) ?? "Not recorded");
      this.detailItem(dl, "Verification Report", asString(row.frontmatter?.["molbio-verification-report"]) ?? "Not linked");
    }

    this.renderContinuityPanel(row);

    this.renderActivityDetail(row);

    const actions = this.detailEl.createDiv({ cls: "molbio-notebook-detail-actions" });
    this.actionButton(actions, "Open Note", `Open ${row.path}`, () => void this.openRow(row));
    if (this.resolveRowFile(row)) {
      const isPrivate = isResearchFrontmatterPrivate(row.frontmatter);
      this.actionButton(
        actions,
        isPrivate ? "Mark note public" : "Mark note private",
        isPrivate ? "Clear the canonical private flag on this note" : "Keep this note out of public research exports",
        () => void this.setRowPrivacy(row, !isPrivate),
      );
    }
    if (row.kind === "plasmid") {
      this.actionButton(actions, "Open Map", `Open ${row.name} and show the plasmid panel`, () => void this.openMap(row));
      this.actionButton(actions, "Open Sequence", `Open ${row.name} sequence view or recovery path`, () => void this.openSequence(row));
      this.actionButton(actions, "Add Feature", `Open ${row.name} and add a feature`, () => void this.openRowCommand(row, "add-feature"));
      this.actionButton(actions, "Choose Operation", `Open ${row.name} and browse workflow tools`, () => void this.openRowCommand(row, "construct-workflow"));
    }
    if (row.kind === "trace" || row.verificationDetails.length > 0) {
      this.actionButton(actions, "Verification Details", "Inspect trace, reference, identity, discrepancies, and linked report metadata", () => this.renderDetail(row));
    }
    if (row.kind === "operation-report") {
      const exportPath = asString(row.frontmatter?.["molbio-export-path"]);
      if (exportPath) this.actionButton(actions, "Open Artifact", `Open exported artifact ${exportPath}`, () => void this.openVaultPath(exportPath));
    }
    if (row.kind === "trace") {
      const tracePath = asString(row.frontmatter?.["molbio-verification-trace"]);
      if (tracePath && tracePath !== row.path) {
        this.actionButton(actions, "Open Trace", `Open raw trace file ${tracePath}`, () => void this.openVaultPath(tracePath));
      }
    }
    if (row.parents.length) this.actionButton(actions, "Open Source", `Open source note ${row.parents[0]}`, () => void this.openSource(row));
    if (this.rowMatchesSavedView(row, "agent-module-outputs")) {
      this.actionButton(actions, "Customize", "Open Module Manager and adapter configuration", () => this.openModuleManager());
    }
    if (row.kind === "plasmid") this.actionButton(actions, "Save queryable properties", "Save searchable plasmid properties", () => void this.syncRow(row));
    const actionModel = buildNotebookReviewActionModel(row.review);
    const primaryAction = actionModel.primaryAction;
    if (primaryAction) this.actionButton(actions, primaryAction.actionLabel, primaryAction.title, () => void this.runReviewAction(row, primaryAction));
    this.actionButton(actions, "Mark reviewed", "Mark this note as reviewed without changing biological content", () => void this.setReviewState(row, "reviewed"));
    this.actionButton(actions, "Dismiss review", "Dismiss current review reasons without changing biological content", () => void this.setReviewState(row, "dismissed"));
    if (row.reviewState !== "open") this.actionButton(actions, "Reopen review", "Return this note to the review queue", () => void this.setReviewState(row, "needs-review"));
    this.actionButton(actions, "Review Report", "Create a durable notebook review report", () => void this.createReviewReport(row));
    this.actionButton(actions, "Relationship Canvas", "Create an Obsidian Canvas from the current Notebook rows", () => void this.createRelationshipCanvas());
    this.actionButton(actions, "Component Canvas", "Create a focused relationship canvas around this row", () => void this.createRelationshipCanvas("selected-component"));
    this.actionButton(actions, "New Notebook Entry", "Create a structured MolBio notebook entry", () => this.openNewEntryFromRow(row));
    // use the same exact-row handoff as the table action.
    this.actionButton(actions, "Open Lineage", "Open cloning lineage", () => void this.openLineage(row));
  }

  /** New entry from a row; a project row prefills the entry's Project. */
  private openNewEntryFromRow(row: NotebookRow): void {
    new NotebookEntryModal(this.app, undefined, undefined, newEntryOptionsForRow(this.app, row)).open();
  }

  /** Hide the detail panel; the table takes the full width again. */
  private closeDetail(): void {
    this.stopEvidenceDetail?.();
    this.stopEvidenceDetail = undefined;
    const path = this.selectedRowPath;
    this.detailEl.empty();
    this.detailEl.addClass("is-empty");
    const row = Array.from(this.tableBody.querySelectorAll<HTMLElement>("tr.molbio-notebook-row"))
      .find((tr) => tr.dataset.path === path);
    row?.focus({ preventScroll: true });
  }

  private updateSelectedRowSelection(): void {
    if (!this.tableBody) return;
    for (const tr of Array.from(this.tableBody.querySelectorAll("tr.molbio-notebook-row"))) {
      tr.setAttribute("aria-selected", String((tr as HTMLElement).dataset.path === this.selectedRowPath));
    }
  }

  private renderContinuityPanel(row: NotebookRow): void {
    const panel = this.detailEl.createDiv({ cls: "molbio-notebook-continuity" });
    panel.createEl("h5", { text: "Continue from here" });
    const summary = this.continuitySummary(row);
    panel.createEl("p", { text: summary });
    const actions = panel.createDiv({ cls: "molbio-notebook-detail-actions" });
    if (row.kind === "plasmid") {
      this.actionButton(actions, "Open Map", `Open ${row.name} map`, () => void this.openMap(row));
      this.actionButton(actions, "Add Feature", `Add a biological feature to ${row.name}`, () => void this.openRowCommand(row, "add-feature"));
      this.actionButton(actions, "Choose Operation", `Browse construct and analysis tools for ${row.name}`, () => void this.openRowCommand(row, "construct-workflow"));
      this.actionButton(actions, "Export", `Open ${row.name} for export commands`, () => void this.openRow(row));
    } else if (row.kind === "protein") {
      if (row.parents.length) this.actionButton(actions, "Open Source", `Open source note ${row.parents[0]}`, () => void this.openSource(row));
      this.actionButton(actions, "Inspect Provenance", "Review recent activity and source metadata", () => this.renderDetail(row));
    } else if (row.kind === "operation-report" || row.kind === "cloning-canvas" || row.kind === "provenance") {
      if (row.parents.length) this.actionButton(actions, "Open Source", `Open source note ${row.parents[0]}`, () => void this.openSource(row));
      this.actionButton(actions, "Export CSV", "Export current Notebook metadata CSV", () => void this.exportCsv());
      this.actionButton(actions, "Review Report", "Create a durable notebook review report", () => void this.createReviewReport(row));
      if (this.rowMatchesSavedView(row, "agent-module-outputs")) {
        this.actionButton(actions, "Customize", "Open Module Manager and adapter details", () => this.openModuleManager());
      }
    } else if (row.kind === "trace") {
      this.actionButton(actions, "Import AB1", "Import another Sanger trace or related evidence", () => {
        this.close();
        this.executeCommand("import-ab1");
      });
    } else {
      this.actionButton(actions, "Open Note", `Open ${row.path}`, () => void this.openRow(row));
      this.actionButton(actions, "New Notebook Entry", "Create a structured MolBio notebook entry", () => this.openNewEntryFromRow(row));
    }
  }

  private continuitySummary(row: NotebookRow): string {
    if (row.kind === "plasmid") {
      if (row.hasSequence === false) {
        return "This is a length-only or sequence-missing construct. Add/import sequence before sequence-required operations; feature layout, map review, and metadata still work.";
      }
      return "Open the map or sequence view, add/inspect features, use construct or analysis operations, export, or create derived outputs.";
    }
    if (row.kind === "protein") {
      return "Use the source link to return to the plasmid/feature, review translation warnings and annotation, or keep this protein note as durable notebook evidence.";
    }
    if (row.kind === "operation-report" || row.kind === "cloning-canvas") {
      return "Review inputs, outputs, provenance, warnings, and the next workflow captured by this operation output.";
    }
    if (row.kind === "provenance") return "Open the source note and review the actors, timestamps, and operation history in its MolBio activity section.";
    if (row.kind === "trace") return "Open the reference/source note or create a verification report when trace metadata is available.";
    return "Open the note, inspect provenance, or create a structured notebook entry to keep the work organized.";
  }

  private renderReviewReason(parent: HTMLElement, row: NotebookRow, reason: NotebookReviewReason): void {
    if (reason.code === "outdated-library-annotation") {
      const plasmid = this.parsePlasmid(row.content);
      const file = this.resolveRowFile(row);
      const session = this.captureModalSession();
      if (plasmid && file) renderLibraryAnnotationReview(parent, {
        app: this.app, file, plasmid,
        onApplied: () => this.refreshRows(row.path, row, session),
      });
      return;
    }
    const preview = buildNotebookReviewActionPreview(reason);
    const card = parent.createDiv({ cls: `molbio-notebook-review-reason is-${reason.severity}` });
    const header = card.createDiv({ cls: "molbio-notebook-review-reason-header" });
    header.createSpan({ cls: "molbio-notebook-review-reason-label", text: reason.label });
    header.createSpan({ cls: "molbio-notebook-review-mode", text: preview.mode });
    card.createDiv({ cls: "molbio-notebook-review-reason-detail", text: reason.detail });
    const why = card.createDiv({ cls: "molbio-notebook-review-fix" });
    why.createEl("strong", { text: "Fix: " });
    why.createSpan({ text: preview.title });
    const steps = card.createEl("ol", { cls: "molbio-notebook-review-steps" });
    for (const step of preview.steps.slice(0, 3)) steps.createEl("li", { text: step });
    if (preview.blockedReason) card.createDiv({ cls: "molbio-notebook-review-blocked", text: preview.blockedReason });
    const actions = card.createDiv({ cls: "molbio-notebook-review-reason-actions" });
    this.actionButton(actions, preview.actionLabel, preview.title, () => void this.runReviewAction(row, preview));
    this.actionButton(actions, "Report", "Create a durable review report for this issue", () => void this.createReviewReport(row));
  }

  private async runReviewAction(row: NotebookRow, preview: NotebookReviewActionPreview): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (
      row.kind === "inventory"
      && (preview.reasonCode === "missing-molbio-id" || preview.reasonCode === "duplicate-molbio-id")
    ) {
      notify.warn("Inventory identity repairs are quarantined. Open Inventory Health to review and repair them safely.");
      this.close();
      this.executeCommand("open-inventory", session);
      return;
    }
    if (preview.reasonCode === "outdated-library-annotation") {
      const plasmid = this.parsePlasmid(row.content);
      const file = this.resolveRowFile(row);
      const update = plasmid && findLibraryAnnotationUpdates(plasmid)[0];
      if (plasmid && file && update) {
        try {
          const applied = await reviewLibraryAnnotationRepair(this.app, file, plasmid.features[update.yamlIndex], update.yamlIndex);
          if (applied) await this.refreshRows(row.path, row, session);
        } catch (error) { notify.error("Re-annotate", error); }
      }
      return;
    }
    if (preview.reasonCode === "review-requested") {
      await this.openRow(row);
      return;
    }
    if (preview.mode === "direct") {
      if (preview.target === "frontmatter") {
        if (row.kind === "plasmid") {
          await this.syncRow(row, preview.reasonCode);
        } else {
          await this.syncCompatibleMetadata(row, preview);
        }
        return;
      }
      await this.createReviewReport(row);
      return;
    }

    if (preview.mode === "inspect") {
      if (!this.isModalSessionCurrent(session)) return;
      this.renderDetail(row);
      notify.ok(`Review provenance for ${row.name}.`);
      return;
    }

    if (preview.mode === "blocked") {
      if (!this.isModalSessionCurrent(session)) return;
      notify.warn(preview.blockedReason ?? "This review action needs a user decision before writing.");
      this.renderDetail(row);
      return;
    }

    if (preview.target === "sequence") {
      if (row.file) {
        await openMolBioNote(this.app, row.file);
        if (!this.isModalSessionCurrent(session)) return;
        new SequenceRecoveryModal({ app: this.app, file: row.file }).open();
      }
      return;
    }
    if (preview.target === "verification") {
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok("Open Sanger trace import/review to connect verification evidence.");
      this.close();
      this.executeCommand("import-ab1", session);
      return;
    }
    if (preview.target === "lineage") {
      if (row.parents.length) await this.openSource(row);
      else {
        if (!this.isModalSessionCurrent(session)) return;
        notify.warn("Create a review report or choose a source note before writing lineage metadata.");
        await this.createReviewReport(row);
      }
      return;
    }
    if (preview.target === "operation-report") {
      await this.openRow(row);
      return;
    }
    if (preview.target === "content-block") {
      await this.openRow(row);
      return;
    }
    await this.createReviewReport(row);
  }

  private async syncCompatibleMetadata(row: NotebookRow, preview: NotebookReviewActionPreview): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    const expectedMtime = row.readMtime;
    try {
      await safeProcessFrontMatter(
        this.app,
        row.file,
        (fm) => {
          if (!asString(fm["molbio-kind"])) fm["molbio-kind"] = row.kind;
        },
        { expectedMtime, expectedRevision: computeVaultRevision(row.content) },
      );
      if (!this.isModalSessionCurrent(session)) return;
      this.invalidateRow(row.path);
      await this.refreshRows(row.path, row, session);
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok(`Saved queryable properties for ${row.name}.`);
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      if (err instanceof SafeProcessConflictError) {
        // Refresh the row before a retry so a foreign write is never overwritten.
        this.showConflictReloadNotice(`${row.name} changed externally — refresh Notebook and retry.`, async () => {
          if (!this.isModalSessionCurrent(session)) return;
          this.invalidateRow(row.path);
          await this.refreshRows(row.path, row, session);
          if (!this.isModalSessionCurrent(session)) return;
          // Re-read the current note and retry the deterministic edit.
          const refreshed = this.findRowByPath(row.path);
          if (refreshed && this.isModalSessionCurrent(session)) await this.syncCompatibleMetadata(refreshed, preview);
        }, session);
        // Force a row re-collection so the preview reflects the new on-disk state.
        this.invalidateRow(row.path);
        await this.refreshRows(row.path, row, session);
        return;
      }
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Review action", err);
    }
  }

  private async setRowPrivacy(row: NotebookRow, isPrivate: boolean): Promise<void> {
    const file = this.resolveRowFile(row);
    if (!file) {
      notify.warn(`Could not find ${row.path}.`);
      return;
    }
    const session = this.captureModalSession();
    try {
      const result = await setMolBioNotePrivacy(this.app, file, isPrivate);
      row.frontmatter = result.frontmatter;
      if (this.isModalSessionCurrent(session)) {
        this.renderBodyOnly();
        if (this.selectedRowPath === row.path && !this.detailEl.hasClass("is-empty")) this.renderDetail(row);
      }
      if (isPrivate) {
        notify.ok(`Marked "${row.name}" private.`);
      } else if (result.isPrivate) {
        notify.warn(`Set the private flag to public, but another privacy property still keeps "${row.name}" private.`);
      } else {
        notify.ok(`Marked "${row.name}" public.`);
      }
    } catch (error) {
      notify.error("Change note privacy", error);
    }
  }

  private async setReviewState(row: NotebookRow, state: "reviewed" | "dismissed" | "needs-review"): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    // snapshot mtime BEFORE the confirm dialog so a
    // foreign rewrite (Obsidian Sync, iCloud, external editor) during
    // the user's read of the preview is detected before we project the
    // review-state mutation against stale bytes.
    const expectedMtime = row.file.stat.mtime;
    // preview-staleness rebuilder. On Apply click, we re-derive
    // the rows against the freshest available row snapshot. The visible-
    // diff change for setReviewState is the dismissed-reasons list, which
    // mirrors row.review.reasons — when a foreign write rewrites the
    // review reasons we want the user to see them BEFORE committing.
    const buildRowsForReviewState = (sourceRow: NotebookRow): string[] => [
      `Note: ${sourceRow.path}`,
      `Set molbio-review-status: ${state}`,
      ...(state !== "needs-review" && Array.isArray(readCloningNoteMetadata(sourceRow.content, sourceRow.frontmatter)["molbio-review-badges"])
        ? ["Remove needs-review from molbio-review-badges"] : []),
      ...(state === "needs-review" ? ["Clear the previous review date and reviewer"] : ["Set molbio-reviewed-at to now", "Set molbio-reviewed-by: user"]),
      state === "dismissed"
        ? `Snapshot dismissed reasons: ${sourceRow.review.reasons.map((reason) => reason.code).join(", ") || "none"}`
        : "Clear dismissed reason snapshot",
      "Append a notebook-review activity entry",
    ];
    const rebuildSetReviewStatePreview = (): { rows: string[]; summary?: string } | null => {
      const freshRow = this.findRowByPath(row.path);
      if (!freshRow) return null;
      return { rows: buildRowsForReviewState(freshRow) };
    };
    const ok = await this.confirmWritePreview({
      title: state === "needs-review" ? `Reopen review for ${row.name}` : state === "reviewed" ? `Mark ${row.name} reviewed` : `Dismiss review for ${row.name}`,
      summary: "Notebook will write review-state frontmatter and a provenance activity entry. Sequence, features, reports, and prose stay unchanged.",
      rows: buildRowsForReviewState(row),
      applyLabel: state === "needs-review" ? "Reopen review" : state === "reviewed" ? "Mark reviewed" : "Dismiss review",
      rebuildPreview: rebuildSetReviewStatePreview,
    });
    if (!ok) return;
    if (!this.isModalSessionCurrent(session)) return;
    try {
      const now = new Date().toISOString();
      await safeProcessFrontMatter(
        this.app,
        row.file,
        (fm) => {
          fm["molbio-review-status"] = state;
          if (state !== "needs-review" && Array.isArray(fm["molbio-review-badges"])) {
            fm["molbio-review-badges"] = fm["molbio-review-badges"].filter((badge: unknown) => badge !== "needs-review");
          }
          if (state === "needs-review") {
            delete fm["molbio-reviewed-at"];
            delete fm["molbio-reviewed-by"];
          } else {
            fm["molbio-reviewed-at"] = now;
            fm["molbio-reviewed-by"] = "user";
          }
          if (state === "dismissed") {
            fm["molbio-review-dismissed-reasons"] = row.review.reasons.map((reason) => reason.code);
          } else {
            delete fm["molbio-review-dismissed-reasons"];
          }
        },
        { expectedMtime, expectedRevision: computeVaultRevision(row.content) },
      );
      if (state !== "needs-review") await this.app.vault.process(row.file, (source) => {
        const parsed = parseSourceFrontmatter(source);
        const metadata = readCloningNoteMetadata(source, parsed.frontmatter);
        const badges = metadata["molbio-review-badges"];
        if (!Array.isArray(badges)) return source;
        const nextBadges = badges.filter((badge) => badge !== "needs-review");
        if (nextBadges.length === badges.length) return source;
        return applyCloningNoteMetadataUpdates(source, {
          "molbio-review-badges": nextBadges,
          "review-badges": nextBadges,
        });
      });
      await logActivity(
        this.app,
        row.file,
        "review",
        `${state === "needs-review" ? "Reopened review" : state === "reviewed" ? "Marked reviewed" : "Dismissed review"} in MolBio Notebook`,
        "user",
        { operationId: "notebook-review", actorClient: "review-center", resultStatus: "succeeded" },
      );
      if (!this.isModalSessionCurrent(session)) return;
      this.invalidateRow(row.path);
      await this.refreshRows(row.path, row, session);
      if (!this.isModalSessionCurrent(session)) return;
      this.showAfterSaveSummary({
        title: state === "needs-review" ? `${row.name} review reopened` : `${row.name} marked ${state}`,
        rows: [
          `Updated ${row.path}`,
          `Review status is now ${state}.`,
          "A notebook-review activity entry was logged.",
        ],
      });
      notify.ok(state === "needs-review" ? `Review reopened for ${row.name}.` : `${row.name} marked ${state}.`);
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      if (err instanceof SafeProcessConflictError) {
        // actionable Reload-preview notice (same shape as
        // syncCompatibleMetadata) so the user can re-fetch + reopen in
        // one click instead of having to find their way back through
        // the review-state buttons.
        this.showConflictReloadNotice(`${row.name} changed externally — refresh Notebook and retry.`, async () => {
          if (!this.isModalSessionCurrent(session)) return;
          this.invalidateRow(row.path);
          await this.refreshRows(row.path, row, session);
          if (!this.isModalSessionCurrent(session)) return;
          const refreshed = this.findRowByPath(row.path);
          if (refreshed && this.isModalSessionCurrent(session)) await this.setReviewState(refreshed, state);
        }, session);
        this.invalidateRow(row.path);
        await this.refreshRows(row.path, row, session);
        return;
      }
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Update review state", err);
    }
  }

  private async refreshRows(
    activePath: string,
    fallbackRow: NotebookRow,
    session = this.captureModalSession(),
  ): Promise<void> {
    if (!this.isModalSessionCurrent(session)) return;
    this.invalidateRow(activePath);
    this.rows = await this.collectRows();
    if (!this.isModalSessionCurrent(session)) return;
    this.applyFilters();
    this.renderTable();
    if (!this.isModalSessionCurrent(session)) return;
    this.renderDetail(this.rows.find((candidate) => candidate.path === activePath) ?? fallbackRow);
  }

  private invalidateRow(path: string): void {
    this.indexCache.rows.delete(path);
    this.indexCache.settled = undefined;
  }

  /**
   * look up the freshest in-memory row by path, preferring
   * `this.rows` (post-`refreshRows`). Used by the preview-staleness
   * rebuilders so the dialog re-derives its preview against the latest
   * cached row snapshot.
   *
   * Returns `null` when the row has disappeared from the index (e.g. the
   * file was deleted between preview-open and Apply); callers treat that
   * as "preview no longer valid" and refuse the submit.
   */
  private findRowByPath(path: string): NotebookRow | null {
    return this.rows.find((candidate) => candidate.path === path) ?? null;
  }

  /**
   * Surface a `SafeProcessConflictError` with an actionable
   * "Reload preview" button rather than the bare `notify.warn` text. The
   * caller passes an async reload routine that re-fetches state + reopens
   * the appropriate confirm dialog. Clicking the button dismisses the
   * notice and invokes the routine; ignoring it lets the notice time out
   * with the existing message text intact.
   */
  private showConflictReloadNotice(
    message: string,
    reload: () => Promise<void>,
    session = this.captureModalSession(),
  ): void {
    if (!this.isModalSessionCurrent(session)) return;
    const frag = document.createDocumentFragment();
    const line = frag.createDiv({ cls: "molbio-notice-line" });
    line.setText(message);
    const actions = frag.createDiv({ cls: "molbio-notice-actions" });
    const btn = actions.createEl("button", {
      cls: "mod-cta molbio-notice-action-btn",
      text: "Reload preview",
    });
    const notice = notify.actionable(frag, 8000);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      try {
        notice.hide();
      } catch {
        // hide() is best-effort; the Notice will timeout regardless.
      }
      if (!this.isModalSessionCurrent(session)) return;
      void reload().catch((err) => {
        if (this.isModalSessionCurrent(session)) notify.error("Reload preview", err);
      });
    });
  }

  private renderActivityDetail(row: NotebookRow): void {
    const section = this.detailEl.createDiv({ cls: "molbio-notebook-activity-detail" });
    section.createEl("h5", { text: "Recent activity and provenance" });
    if (row.activities.length === 0) {
      section.createEl("p", {
        cls: "molbio-notebook-muted",
        text: "No activity entries are stored for this note yet.",
      });
      return;
    }
    const list = section.createEl("ul");
    for (const entry of row.activities.slice(0, 6)) {
      const li = list.createEl("li");
      const title = `${actionLabel(entry.action)}${entry.detail ? `: ${entry.detail}` : ""}`;
      li.createDiv({ cls: "molbio-notebook-activity-title", text: title });
      const meta = [
        entry.time ? relativeTime(entry.time) : null,
        entry.by ? `by ${entry.by}` : null,
        entry.metadata?.actorClient ? `client ${entry.metadata.actorClient}` : null,
        entry.metadata?.operationId ? `operation ${entry.metadata.operationId}` : null,
        entry.metadata?.outputNotePath ? `output ${entry.metadata.outputNotePath}` : null,
        entry.metadata?.resultStatus ? `status ${entry.metadata.resultStatus}` : null,
      ].filter(Boolean).join(" · ");
      if (meta) li.createDiv({ cls: "molbio-notebook-muted", text: meta });
    }
  }

  private detailItem(parent: HTMLElement, term: string, value: string): void {
    parent.createEl("dt", { text: term });
    parent.createEl("dd", { text: value });
  }

  private async openRow(row: NotebookRow, newTab = false): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    // active: the page view's sibling tab must come to the front, or a row
    // click reads as doing nothing.
    if (row.kind === "plasmid") await openMolecularWorkbenchFile(this.app, row.file, "sequence", undefined, newTab);
    else await openMolBioNote(this.app, row.file);
    if (!this.isModalSessionCurrent(session)) return;
    this.close();
  }

  private async openMap(row: NotebookRow): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    await openMolBioNote(this.app, row.file);
    if (!this.isModalSessionCurrent(session)) return;
    this.executeCommand("open-plasmid-panel", session);
    this.close();
  }

  private async openSequence(row: NotebookRow): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    await openMolBioNote(this.app, row.file);
    if (!this.isModalSessionCurrent(session)) return;
    if (row.hasSequence === false) {
      const file = row.file;
      this.close();
      new SequenceRecoveryModal({ app: this.app, file }).open();
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    notify.ok("Opened the note. Use its sequence block for the linear sequence/map view.");
    this.close();
  }

  private async openRowCommand(row: NotebookRow, commandId: string): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    if (!row.file) return;
    await openMolBioNote(this.app, row.file);
    if (!this.isModalSessionCurrent(session)) return;
    this.close();
    // The command is an intentional handoff initiated before the parent was
    // dismissed; keep it synchronous and do not let a later await reopen UI.
    this.executeCommand(commandId, session);
  }

  private async openSource(row: NotebookRow): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    const source = row.parents[0];
    if (!source) return;
    const sourceFile = this.app.metadataCache.getFirstLinkpathDest(source, row.path);
    if (!(sourceFile instanceof TFile)) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.warn(`Source note not found: ${source}`);
      return;
    }
    await openMolBioNote(this.app, sourceFile);
    if (!this.isModalSessionCurrent(session)) return;
    this.close();
  }

  private async openVaultPath(path: string): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.warn(`Notebook could not find ${path}.`);
      return;
    }
    await openMolBioNote(this.app, file);
    if (!this.isModalSessionCurrent(session)) return;
    this.close();
  }

  /**
   * Open Lineage for the row the user activated, independent of the active
   * workspace note and the advanced-command visibility setting.
   *
   * Re-resolve the full vault path at activation time so a stale index row
   * cannot silently fall back to the active note or a duplicate basename.
   * The second check covers a deletion/rename while the hub module loads.
   */
  private async openLineage(row: NotebookRow): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    const resolveTarget = (): TFile | null => {
      const target = this.app.vault.getAbstractFileByPath(row.path);
      return target instanceof TFile ? target : null;
    };
    if (!resolveTarget()) {
      notify.warn(`Could not open lineage for ${row.path} because the note is no longer available. Refresh Notebook and choose an available row.`);
      return;
    }

    try {
      const { openVisualizeHub } = await import("./visualize-hub-bootstrap");
      if (!this.isModalSessionCurrent(session)) return;
      if (!resolveTarget()) {
        notify.warn(`Could not open lineage for ${row.path} because the note is no longer available. Refresh Notebook and choose an available row.`);
        return;
      }
      const registry = (this.app as unknown as {
        plugins?: { plugins?: Record<string, VisualizeHubModalPlugin> };
      }).plugins?.plugins;
      const plugin = getMolBioPlugin<VisualizeHubModalPlugin>(registry);
      openVisualizeHub(this.app, plugin, { targetPath: row.path, initialTab: "lineage" });
    } catch (err) {
      if (this.isModalSessionCurrent(session)) notify.error("Open lineage", err);
    }
  }

  private executeCommand(shortId: string, session = this.captureModalSession()): void {
    const commandsApi = (this.app as unknown as {
      commands?: {
        commands?: Record<string, unknown>;
        executeCommandById?: (id: string) => boolean;
      };
    }).commands;
    const registered = commandsApi?.commands ?? {};
    const id = resolveMolBioCommandId(registered, shortId);
    const ok = commandsApi?.executeCommandById?.(id);
    if (!ok && this.isModalSessionCurrent(session)) {
      notify.warn(`Could not open MolBio command: ${shortId}`);
    }
  }

  private async syncRow(row: NotebookRow, reasonCode = "stale-metadata"): Promise<boolean> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return false;
    if (!row.file) return false;
    try {
      const source = await this.app.vault.read(row.file);
      if (!this.isModalSessionCurrent(session)) return false;
      const parsed = this.parsePlasmid(source);
      if (!parsed) {
        notify.warn(`${row.name} does not contain a valid plasmid block.`);
        return false;
      }
      const sourceMetadata = parseSourceFrontmatter(source);
      if (sourceMetadata.present && sourceMetadata.frontmatter === null) {
        notify.warn(`${row.name} has malformed frontmatter and cannot be synced.`);
        return false;
      }
      const plan = buildPlasmidMetadataSyncPlan(parsed, sourceMetadata.frontmatter, {
        includeComputed: true,
        internalMetadata: readCloningNoteMetadata(source, sourceMetadata.frontmatter),
      });
      const changes = formatPlasmidMetadataSyncChanges(row.path, plan);
      if (Object.keys(plan.patch).length === 0) {
        notify.ok(`${row.name} has no queryable properties to sync.`);
        return true;
      }
      const ok = await this.confirmWritePreview({
        title: "Save queryable plasmid properties",
        summary: summarizePlasmidMetadataSyncChanges(changes),
        rows: changes,
        applyLabel: "Save values",
        rowsMode: "property-groups",
      });
      if (!ok || !this.isModalSessionCurrent(session)) return false;
      return await this.applyPlasmidMetadataSync(
        row,
        parsed,
        computeVaultRevision(source),
        reasonCode,
        true,
        session,
        plan,
      );
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return false;
      notify.error("Metadata sync", err);
      return false;
    }
  }

  private async syncVisibleMetadata(): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    const candidates: Array<{
      row: NotebookRow;
      parsed: Plasmid;
      revision: VaultRevision;
      plan: PlasmidMetadataSyncPlan;
    }> = [];
    const page = this.currentPagination();
    const visibleRows = this.currentPageRows(page);
    for (const row of visibleRows) {
      if (!this.isModalSessionCurrent(session)) return;
      if (row.kind !== "plasmid" || !row.file) continue;
      const source = await this.app.vault.read(row.file);
      if (!this.isModalSessionCurrent(session)) return;
      const parsed = this.parsePlasmid(source);
      if (!parsed) continue;
      const sourceMetadata = parseSourceFrontmatter(source);
      if (sourceMetadata.present && sourceMetadata.frontmatter === null) continue;
      const plan = buildPlasmidMetadataSyncPlan(parsed, sourceMetadata.frontmatter, {
        includeComputed: true,
        internalMetadata: readCloningNoteMetadata(source, sourceMetadata.frontmatter),
      });
      if (Object.keys(plan.patch).length > 0) {
        candidates.push({ row, parsed, revision: computeVaultRevision(source), plan });
      }
    }
    if (candidates.length === 0) {
      notify.ok("No visible plasmid rows have missing queryable properties.");
      return;
    }
    const changes = candidates.flatMap(({ row, plan }) => formatPlasmidMetadataSyncChanges(row.path, plan));
    const ok = await this.confirmWritePreview({
      title: "Sync visible plasmid metadata",
      summary: summarizePlasmidMetadataSyncChanges(changes),
      rows: changes,
      applyLabel: "Sync visible",
      rowsMode: "property-groups",
    });
    if (!ok) return;
    if (!this.isModalSessionCurrent(session)) return;
    let synced = 0;
    for (const { row, parsed, revision, plan } of candidates) {
      if (!this.isModalSessionCurrent(session)) return;
      if (await this.applyPlasmidMetadataSync(row, parsed, revision, "bulk-visible-sync", false, session, plan)) synced++;
      this.invalidateRow(row.path);
    }
    this.rows = await this.collectRows();
    if (!this.isModalSessionCurrent(session)) return;
    this.applyFilters();
    this.renderTable();
    if (!this.isModalSessionCurrent(session)) return;
    this.showAfterSaveSummary({
      title: "Visible metadata sync complete",
      rows: [
        `Synced ${synced.toLocaleString()} plasmid row${synced === 1 ? "" : "s"}.`,
        "Updated rows were invalidated from the Notebook cache.",
        "Each successful row logged notebook-review provenance.",
      ],
    });
    if (!this.isModalSessionCurrent(session)) return;
    notify.ok(`Synced ${synced} visible plasmid row${synced === 1 ? "" : "s"}.`);
  }

  private async applyPlasmidMetadataSync(
    row: NotebookRow,
    parsed: Plasmid,
    expectedSourceRevision: VaultRevision,
    reasonCode: string,
    refresh: boolean,
    session = this.captureModalSession(),
    plan?: PlasmidMetadataSyncPlan,
  ): Promise<boolean> {
    if (!this.isModalSessionCurrent(session)) return false;
    if (!row.file) return false;
    try {
      await syncPlasmidMetadata(this.app, row.file, parsed, {
        includeComputed: true,
        expectedSourceRevision,
        plan,
      });
      if (!this.isModalSessionCurrent(session)) return false;
      this.invalidateRow(row.path);
      if (refresh) {
        const activePath = row.path;
        if (!this.isModalSessionCurrent(session)) return false;
        notify.ok(`Saved queryable properties for ${row.name}.`);
        await this.refreshRows(activePath, row, session);
      }
      return true;
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return false;
      notify.error(`Metadata sync for ${row.name}`, err);
      return false;
    }
  }

  private async confirmWritePreview(options: {
    title: string;
    summary: string;
    rows: string[];
    applyLabel: string;
    rowsMode?: "lines" | "property-groups";
    /**
     * optional callback invoked on the Apply click *before* the
     * promise resolves true. Should return the preview rows that the dialog
     * *would* show right now if reopened against current vault state. If the
     * returned rows differ from what the user was looking at, the dialog
     * refuses the submit, re-renders the new rows in place, and requires a
     * second consent click ("Confirm updated changes") so the user never
     * authorises a diff they didn't actually see.
     *
     * Call sites that read mtime / sequence / frontmatter at preview-build
     * time MUST pass a rebuilder. Sites whose preview text is derived from
     * static input (e.g. "Create report for X") can omit it.
     *
     * The callback may also return `null` if the underlying row disappeared
     * (e.g. the file was deleted between preview open and Apply click). The
     * modal treats that as "preview no longer valid" and refuses the submit
     * with a notice.
     */
    rebuildPreview?: () => { rows: string[]; summary?: string } | null;
  }): Promise<boolean> {
    return new Promise((resolve) => {
      new NotebookWritePreviewModal(this.app, options, resolve).open();
    });
  }

  private showAfterSaveSummary(options: { title: string; rows: string[] }): void {
    new NotebookAfterSaveModal(this.app, options).open();
  }

  private async exportCsv(): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    try {
      const headers = ["kind", "name", "path", "folder", "tags", "length", "topology", "features", "hasSequence", "verification", "verificationDetails", "review", "reviewState", "reviewReasons", "parents", "operation", "operationStatus", "lastActivity", "activityCount", "staleMetadata"];
      // Save the rows the user saw. A review may settle and replace a filtered
      // row while privacy checks or a confirmation dialog are pending.
      const snapshot = this.filteredRows.map(row => {
        const raw = row as unknown as Record<string, unknown>;
        const cells = headers.map(key => {
          if (key === "review") return row.review.status;
          if (key === "reviewReasons") return row.review.reasons.map(item => item.label).join("; ");
          if (key === "verification") return notebookRowVerification(row);
          if (key === "verificationDetails") {
            const details = row.verificationDetails.join("; ");
            return row.directReview && details ? `Saved verification details: ${details}` : details;
          }
          return key === "features" ? row.featureCount : raw[key];
        });
        return { path: row.path, evidence: JSON.stringify(headers.map(key => raw[key])), line: cells.map(csvEscape).join(",") };
      });
      const sources = snapshot.map(row => row.path);
      const privacy = await prepareStandaloneExport(this.app, sources);
      if (!this.isModalSessionCurrent(session)) return;
      const rows = privacy.records(snapshot, row => row.evidence + "\n" + row.line);
      const body = privacy.text([headers.join(","), ...rows.map(row => row.line)].join("\n") + "\n");
      const folder = generatedFolder(this.app, "Exports");
      await ensureGeneratedOutputFolder(this.app, folder);
      const path = findUnusedVaultPath(this.app, `${folder}/Notebook Index.csv`);
      await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path, content: body });
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok(`Exported ${path}.`);
    } catch (error) {
      if (this.isModalSessionCurrent(session) && !(error instanceof StandaloneExportCancelled)) notify.error("Export Notebook CSV", error);
    }
  }

  private async createRelationshipCanvas(scope: "all" | "selected-component" = "all"): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    const selectedRow = this.selectedRowPath
      ? this.rows.find((row) => row.path === this.selectedRowPath) ?? this.filteredRows.find((row) => row.path === this.selectedRowPath)
      : null;
    if (scope === "selected-component" && !selectedRow) {
      notify.warn("Select a Notebook row before creating a component Canvas.");
      return;
    }
    const sourceRows = scope === "selected-component"
      ? this.rows
      : this.filteredRows;
    if (sourceRows.length === 0) {
      notify.warn(
        scope === "selected-component"
          ? "No Notebook rows are available for Canvas export yet."
          : "No visible Notebook rows match the current filters. Clear or adjust filters before creating a relationship Canvas.",
      );
      return;
    }
    try {
      const sources = scope === "selected-component" && selectedRow ? [selectedRow.path] : sourceRows.map(row => row.path);
      const privacy = await prepareStandaloneExport(this.app, sources);
      const checkedRows = privacy.records(sourceRows, row => JSON.stringify({ path: row.path, name: row.name, parents: row.parents }));
      const collected = await this.notebookGraphFacts(checkedRows);
      collected.facts = privacy.records(collected.facts, fact => JSON.stringify(fact));
      const result = buildNotebookGraphCanvas({
        // A filtered export is a snapshot of the rows the user can see. The
        // shared collector deliberately keeps resolvable hidden parents so
        // graph surfaces can explain relationships; do not let that broader
        // resolution inventory leak into a scoped Canvas artifact. Truly
        // unresolved links remain so the Canvas can retain its warning.
        notes: scope === "selected-component"
          ? collected.facts
          : this.visibleRelationshipCanvasFacts(collected.facts, checkedRows),
        includeGroupHeaders: true,
        selectedPath: selectedRow?.path,
        scope: scope === "selected-component" ? "connected-component" : "all",
      });
      const folder = generatedFolder(this.app, "Exports");
      await ensureGeneratedOutputFolder(this.app, folder);
      const name = scope === "selected-component" && selectedRow ? selectedRow.name : "Notebook";
      const filename = privacy.label(`${name} Relationships.canvas`);
      const path = findUnusedVaultPath(this.app, `${folder}/${filename}`);
      const content = JSON.stringify({ ...result.canvas, ...(privacy.notices.size ? { leftOut: [...privacy.notices] } : {}) }, null, 2);
      const file = await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: sources }, { path, content });
      if (!this.isModalSessionCurrent(session)) return;
      notify.ok(
        `Created ${path}: ${result.summary.fileNodeCount} file ${result.summary.fileNodeCount === 1 ? "node" : "nodes"}, ${result.summary.edgeCount} ${result.summary.edgeCount === 1 ? "edge" : "edges"}` +
          (result.summary.selectedComponentSize != null ? `, ${result.summary.selectedComponentSize} related ${result.summary.selectedComponentSize === 1 ? "row" : "rows"}` : "") +
          (result.summary.warningCount ? `, ${result.summary.warningCount} warning${result.summary.warningCount === 1 ? "" : "s"}` : ""),
      );
      if (collected.basenameCollisions.length > 0) {
        const collisions = collected.basenameCollisions;
        const names = collisions.slice(0, 3).map((collision) => `"${collision.key}"`).join(", ");
        notify.warn(
          `${collisions.length} duplicate note name${collisions.length === 1 ? "" : "s"}: ${names}` +
            (collisions.length > 3 ? ", …" : "") +
            ". Use full vault paths in parent links.",
        );
      }
      await openMolBioNote(this.app, file);
      if (!this.isModalSessionCurrent(session)) return;
      this.close();
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      notify.error("Relationship Canvas export", err);
    }
  }

  /**
   * Restrict an all-visible relationship Canvas to the exact rows selected by
   * Notebook Home filters. The graph collector resolves links against every
   * known row to avoid basename ambiguity, which is correct for discovery but
   * would otherwise synthesize file nodes for records hidden by this export's
   * filter. Keep genuinely unresolved links: the Canvas builder turns those
   * into its existing missing-link diagnostic instead of silently discarding
   * useful recovery information.
   */
  private visibleRelationshipCanvasFacts(
    facts: readonly NotebookNoteFact[],
    visibleRows: readonly NotebookRow[],
  ): NotebookNoteFact[] {
    const visiblePaths = new Set(visibleRows.map((row) => row.path));
    const knownPaths = new Set(this.rows.map((row) => row.path));
    const withinVisibleScope = (
      links: readonly (string | NotebookGraphLink)[] | undefined,
    ): readonly (string | NotebookGraphLink)[] | undefined => links?.filter((link) => {
      const path = typeof link === "string" ? link.trim() : link.path;
      return visiblePaths.has(path)
        || (!knownPaths.has(path) && !this.app.vault.getAbstractFileByPath(path));
    });

    return facts
      .filter((fact) => visiblePaths.has(fact.path))
      .map((fact) => ({
        ...fact,
        parents: withinVisibleScope(fact.parents),
        artifacts: withinVisibleScope(fact.artifacts),
        evidence: withinVisibleScope(fact.evidence),
        references: withinVisibleScope(fact.references),
        sources: withinVisibleScope(fact.sources),
        sourceLinks: withinVisibleScope(fact.sourceLinks),
        reports: withinVisibleScope(fact.reports),
        traces: withinVisibleScope(fact.traces),
        proteins: withinVisibleScope(fact.proteins),
        stocks: withinVisibleScope(fact.stocks),
        primers: withinVisibleScope(fact.primers),
        entryParts: withinVisibleScope(fact.entryParts),
        outputParts: withinVisibleScope(fact.outputParts),
        childLevels: withinVisibleScope(fact.childLevels),
        verifications: withinVisibleScope(fact.verifications),
        builtAgainst: withinVisibleScope(fact.builtAgainst),
      }));
  }

  /**
   * Build NotebookNoteFacts for the requested rows by delegating to the shared
   * collector in `src/notebook-graph-facts.ts`. Notebook Home passes its rich
   * row kind and derived fields (state, tags, plasmid parents, activity links)
   * so the collector can apply one role policy for both graph surfaces. The
   * bootstrap collector and this one produce identical output for the same
   * vault state.
   */
  private notebookGraphFacts(rows: readonly NotebookRow[]): Promise<CollectFactsResult> {
    const filteredPaths = rows.map((row) => row.path);
    const allRowPaths = this.rows.map((row) => row.path);
    const titleByPath = new Map(this.rows.map((row) => [row.path, row.name]));
    const stateByPath = new Map<string, string>();
    const tagsByPath = new Map<string, readonly string[]>();
    const kindByPath = new Map<string, string>();
    const activitiesByPath = new Map<string, ReadonlyArray<CollectFactsActivityLike>>();
    const parentLinksByPath = new Map<string, readonly NotebookGraphLink[]>();

    // Keep exact vault paths and reject ambiguous basenames, including when
    // a filter hides one of the possible parents. Parent overrides and the
    // shared collector must resolve against the same complete row inventory.
    const pathLookup = buildPathLookup(this.app, allRowPaths);
    for (const row of rows) {
      titleByPath.set(row.path, row.name);
      stateByPath.set(row.path, this.notebookGraphState(row));
      tagsByPath.set(row.path, row.tags);
      kindByPath.set(row.path, row.kind);
      activitiesByPath.set(row.path, row.activities.map((entry) => ({
        kind: entry.action,
        metadata: entry.metadata as Record<string, unknown> | undefined,
      })));
      if (row.kind === "plasmid") {
        const links = row.parents
          .map((parent) => this.graphLink(parent, pathLookup, titleByPath))
          .filter((link): link is NotebookGraphLink => link !== null);
        parentLinksByPath.set(row.path, this.uniqueGraphLinks(links));
      }
    }

    return collectSharedNotebookFacts(this.app, {
      paths: filteredPaths,
      lookupPaths: allRowPaths,
      pathLookup,
      titleByPath,
      stateByPath,
      tagsByPath,
      kindByPath,
      activitiesByPath,
      parentLinksByPath,
    });
  }

  private graphLink(
    raw: string,
    lookup: PathLookup,
    titles: ReadonlyMap<string, string>,
  ): NotebookGraphLink | null {
    const clean = raw.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
    if (!clean) return null;
    const resolved = lookup.resolveLink(clean);
    if (resolved) {
      return {
        path: resolved.file.path,
        title: titles.get(resolved.file.path) ?? resolved.file.basename,
      };
    }
    return { path: clean, title: clean.split("/").pop()?.replace(/\.[^.]+$/, "") };
  }

  private uniqueGraphLinks(links: readonly (NotebookGraphLink | null)[]): NotebookGraphLink[] {
    const seen = new Set<string>();
    const out: NotebookGraphLink[] = [];
    for (const link of links) {
      if (!link) continue;
      const key = `${link.path}\u0000${link.kind ?? ""}\u0000${link.label ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(link);
    }
    return out;
  }

  private notebookGraphState(row: NotebookRow): NotebookGraphState {
    return row.nodeState;
  }

  private async createReviewReport(row: NotebookRow): Promise<void> {
    const session = this.captureModalSession();
    if (!this.isModalSessionCurrent(session)) return;
    // Share the exact-source preview with Workbench. No cached row facts are
    // serialized: the row contributes only its exact vault path.
    const { DesignReviewPacketModal } = await import("./design-review-packet-modal");
    if (!this.isModalSessionCurrent(session)) return;
    new DesignReviewPacketModal(this.app, {
      selectedPath: row.path,
      onCreated: async (path) => {
        this.indexCache.rows.delete(path);
        this.indexCache.settled = undefined;
        if (!this.isModalSessionCurrent(session)) return;
        this.rows = await this.collectRows();
        if (!this.isModalSessionCurrent(session)) return;
        this.applyFilters();
        this.renderTable();
        this.showAfterSaveSummary({
          title: "Review report created",
          rows: [`Created ${path}`, `Linked source ${row.path}`, "Exact source revisions are stored in the review note."],
        });
      },
    }).open();
  }

  // Path collisions are resolved by ../vault-names#findUnusedVaultPath;
  // callsites invoke `findUnusedVaultPath(this.app, base)` directly.
}

class NotebookWritePreviewModal extends MolBioModal {
  private resolved = false;
  /**
   * once the rebuild has flagged the preview as stale and the
   * user has seen the refreshed rows, the next Apply click submits without
   * another rebuild round-trip. Otherwise a long-pause race could spin
   * indefinitely re-prompting the user with newly-refreshed previews.
   *
   * The intent of the rebuild is to gate the FIRST consent (you saw what
   * you're about to authorise). After the user acknowledges the change and
   * clicks again, we trust their consent on the second-shown rows even if
   * yet another foreign write lands in between — the `safeProcessFrontMatter`
   * wrapper will catch that and the SafeProcessConflictError → "Reload"
   * recovery path takes over.
   */
  private stalePreviewAcknowledged = false;
  /** Currently-displayed rows (mutated when we swap in a rebuilt preview). */
  private currentRows: string[];
  /** Currently-displayed summary (mutated alongside `currentRows`). */
  private currentSummary: string;

  /** Live DOM refs so the rebuild path can swap rows + footer in place. */
  private summaryEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private footerEl: HTMLElement | null = null;
  private staleBannerEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly options: {
      title: string;
      summary: string;
      rows: string[];
      applyLabel: string;
      rowsMode?: "lines" | "property-groups";
      rebuildPreview?: () => { rows: string[]; summary?: string } | null;
    },
    private readonly resolveResult: (value: boolean) => void,
  ) {
    super(app, { title: options.title });
    this.currentRows = [...options.rows];
    this.currentSummary = options.summary;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-notebook-write-preview");
    this.summaryEl = contentEl.createEl("p", {
      text: this.currentSummary,
      cls: "molbio-notebook-write-preview-summary",
    });
    if (this.options.rowsMode === "lines") {
      this.listEl = contentEl.createDiv({
        cls: "molbio-notebook-write-preview-lines",
        text: this.currentRows.join("\n"),
      });
    } else if (this.options.rowsMode === "property-groups") {
      this.listEl = contentEl.createDiv({ cls: "molbio-notebook-write-preview-property-groups" });
      this.renderPropertyGroups();
    } else {
      this.listEl = contentEl.createEl("ul", { cls: "molbio-notebook-write-preview-list" });
      for (const row of this.currentRows) this.listEl.createEl("li", { text: row });
    }
    this.footerEl = contentEl.createDiv({ cls: "molbio-modal-footer molbio-notebook-write-preview-footer" });
    this.renderFooter(this.options.applyLabel);
  }

  onClose(): void {
    super.onClose();
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.resolveResult(false);
    }
  }

  /**
   * Render (or re-render) the footer with the current apply label. Wipes
   * any prior buttons so the rebuild path can swap in a "Confirm updated
   * changes" CTA without leaving the stale button mounted.
   */
  private renderFooter(applyLabel: string): void {
    if (!this.footerEl) return;
    this.footerEl.empty();
    const cancel = this.footerEl.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancel.addEventListener("click", () => this.finish(false));
    createActionButton(this.footerEl, {
      text: applyLabel,
      cta: true,
      onClick: () => this.handleApplyClick(),
    });
  }

  /**
   * Apply-click handler. When the caller registered a
   * `rebuildPreview` callback (the mtime-aware sites), re-fetch the
   * preview against current vault state BEFORE resolving. If the rows
   * have drifted, refuse the submit, swap the rows in place, and require
   * a second consent click.
   */
  private handleApplyClick(): void {
    if (this.resolved) return;
    const rebuild = this.options.rebuildPreview;
    if (!rebuild || this.stalePreviewAcknowledged) {
      this.finish(true);
      return;
    }
    let fresh: { rows: string[]; summary?: string } | null = null;
    try {
      fresh = rebuild();
    } catch (err) {
      // Rebuild itself threw — refuse the submit and surface a notice so
      // the user has signal that their click did NOT write anything.
      notify.error("Refresh preview", err);
      return;
    }
    if (fresh == null) {
      // The underlying row disappeared (file deleted, vault rescan dropped
      // it, etc.). Refuse the submit and close the dialog so the user can
      // re-open Notebook Home against the new state.
      notify.warn("This note is no longer available — preview refused.");
      this.finish(false);
      return;
    }
    if (this.rowsEqual(this.currentRows, fresh.rows)) {
      // Stable state — submit normally.
      this.finish(true);
      return;
    }
    // Drift detected: replace rows in place, surface a banner, and require
    // a second consent click before we'll resolve true.
    this.currentRows = [...fresh.rows];
    if (fresh.summary) this.currentSummary = fresh.summary;
    this.stalePreviewAcknowledged = true;
    this.renderRefreshedPreview();
  }

  /**
   * Swap the rows list + summary in place + show a "Note changed" banner +
   * re-render the footer with a "Confirm updated changes" CTA. This is the
   * UI surface for "you almost authorised an old diff — here is the new
   * one; click again to confirm."
   */
  private renderRefreshedPreview(): void {
    if (this.summaryEl) this.summaryEl.setText(this.currentSummary);
    if (this.listEl) {
      if (this.options.rowsMode === "lines") {
        this.listEl.setText(this.currentRows.join("\n"));
      } else if (this.options.rowsMode === "property-groups") {
        this.renderPropertyGroups();
      } else {
        this.listEl.empty();
        for (const row of this.currentRows) this.listEl.createEl("li", { text: row });
      }
    }
    // Drop any prior stale banner so a third re-render wouldn't stack them.
    if (this.staleBannerEl) {
      this.staleBannerEl.detach();
      this.staleBannerEl = null;
    }
    // Insert the stale banner ABOVE the list so the user sees it before
    // the new rows. We anchor it before the list (or after summary).
    if (this.listEl && this.listEl.parentElement) {
      this.staleBannerEl = this.listEl.parentElement.createDiv({
        cls: "molbio-notebook-write-preview-stale-banner",
        text: "Note changed while you were reading — preview refreshed. Click 'Confirm updated changes' to authorise the new diff, or Cancel to abort.",
      });
      this.staleBannerEl.setAttr("role", "alert");
      this.staleBannerEl.setAttr("aria-live", "assertive");
      // Move the banner before the list so it reads first in DOM order.
      this.listEl.parentElement.insertBefore(this.staleBannerEl, this.listEl);
    }
    this.renderFooter("Confirm updated changes");
  }

  private renderPropertyGroups(): void {
    if (!this.listEl) return;
    this.listEl.empty();
    for (const group of groupPlasmidMetadataSyncChanges(this.currentRows)) {
      const details = this.listEl.createEl("details", { cls: "molbio-notebook-write-preview-property-group" });
      const target = group.noteCount === 1 ? "1 note" : `${group.noteCount.toLocaleString()} notes`;
      details.createEl("summary", { text: `${group.action} ${group.property} · ${target}` });
      let rendered = false;
      details.addEventListener("toggle", () => {
        if (!details.open || rendered) return;
        rendered = true;
        const list = details.createEl("ul");
        for (const row of group.rows) {
          const separator = row.lastIndexOf(" — ");
          const path = separator >= 0 ? row.slice(0, separator) : "Note";
          const change = separator >= 0 ? row.slice(separator + 3) : row;
          const colon = change.indexOf(":");
          const value = colon >= 0 ? change.slice(colon + 1).trim() : change;
          list.createEl("li", { text: `${path} — ${value}` });
        }
      });
    }
  }

  private rowsEqual(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  private finish(value: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.resolveResult(value);
    this.close();
  }
}

class NotebookAfterSaveModal extends MolBioModal {
  private footerEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly options: { title: string; rows: string[] },
  ) {
    super(app, { title: options.title });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-notebook-write-preview");
    contentEl.addClass("molbio-notebook-after-save");
    contentEl.createEl("p", {
      text: "Notebook finished the write and refreshed the relevant review state.",
      cls: "molbio-notebook-write-preview-summary",
    });
    const list = contentEl.createEl("ul", { cls: "molbio-notebook-write-preview-list" });
    for (const row of this.options.rows) list.createEl("li", { text: row });
    this.footerEl = contentEl.createDiv({ cls: "molbio-modal-footer molbio-notebook-write-preview-footer" });
    const closeBtn = this.footerEl.createEl("button", {
      text: "Close",
      cls: "molbio-modal-footer-close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.close());
    this.dockFooterToFrame(this.footerEl);
  }

  onClose(): void {
    super.onClose();
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
  }
}
