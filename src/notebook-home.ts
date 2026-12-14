// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { registeredNotebookArtifacts, researchKindForNote } from "./notebook-classify.ts";

/**
 * notebook-home.ts - Pure Notebook Home UI models.
 */

export interface NotebookHomePagination {
  total: number;
  pageSize: number;
  pageIndex: number;
  pageCount: number;
  start: number;
  end: number;
  showingFrom: number;
  showingTo: number;
  hasPrevious: boolean;
  hasNext: boolean;
  summary: string;
}

export type NotebookHomeSavedViewId =
  | "all"
  | "getting-started"
  | "libraries"
  | "recent-constructs"
  | "missing-sequence"
  | "imported-files"
  | "operation-reports"
  | "proteins"
  | "projects"
  | "research-objects"
  | "articles-citations"
  | "artifacts-data"
  | "samples-materials"
  | "eln-sync"
  | "agent-module-outputs"
  | "needs-review"
  | "failed-recoverable"
  | "verification-needed"
  // plasmids whose verifications: list is non-empty (MSA-verified).
  // Sibling to "verification-needed" so users can pivot directly to the set
  // of plasmids that already have a verifying MSA on record.
  | "verified"
  // Plasmids whose `verifications:` lists a review saved without a verdict.
  | "no-verdict";

export type NotebookHomeViewGroup = "getting-started" | "saved" | "work-queue";

export interface NotebookHomeViewDescriptor {
  id: NotebookHomeSavedViewId;
  label: string;
  description: string;
  group: NotebookHomeViewGroup;
}

export interface NotebookHomeSavedView {
  id: NotebookHomeSavedViewId;
  label: string;
  description: string;
}

export interface NotebookHomeDemoDescriptor {
  id: string;
  kind: "plasmid" | "protein" | "operation-report" | "import" | "module-output";
  label: string;
  summary: string;
  source: "public" | "synthetic";
  touchesVault: false;
  nextActions: string[];
}

export interface NotebookHomeRecommendedAction {
  label: string;
  description: string;
  commandId?: string;
  viewId?: NotebookHomeSavedViewId;
}

export interface NotebookHomeEmptyStateModel {
  title: string;
  body: string;
  actions: NotebookHomeRecommendedAction[];
}

export interface NotebookHomeViewCounts {
  total: number;
  all: number;
  "getting-started": number;
  libraries: number;
  "recent-constructs": number;
  "missing-sequence": number;
  "imported-files": number;
  "operation-reports": number;
  proteins: number;
  projects: number;
  "research-objects": number;
  "articles-citations": number;
  "artifacts-data": number;
  "samples-materials": number;
  "eln-sync": number;
  "agent-module-outputs": number;
  "needs-review": number;
  "failed-recoverable": number;
  "verification-needed": number;
  // counts plasmids with at least one MSA in their verifications: list.
  verified: number;
  "no-verdict": number;
}

export const NOTEBOOK_HOME_DEMO_DESCRIPTORS: NotebookHomeDemoDescriptor[] = [
  {
    id: "demo-plasmid",
    kind: "plasmid",
    label: "Public starter plasmid",
    summary: "A synthetic pUC-style construct with features, sequence, and sequence-backed review context.",
    source: "public",
    touchesVault: false,
    nextActions: ["Open Plasmid Library", "Add Feature", "Run Operation"],
  },
  {
    id: "demo-protein",
    kind: "protein",
    label: "Translated protein note",
    summary: "A public-facing protein output with source lineage, translation context, and review cues.",
    source: "public",
    touchesVault: false,
    nextActions: ["Open Source", "Inspect Provenance", "Review"],
  },
  {
    id: "demo-operation-report",
    kind: "operation-report",
    label: "Operation report",
    summary: "A synthetic workflow report with inputs, outputs, and recoverable next steps.",
    source: "synthetic",
    touchesVault: false,
    nextActions: ["Review Report", "Export CSV", "Rerun Workflow"],
  },
  {
    id: "demo-import",
    kind: "import",
    label: "Imported file note",
    summary: "An example import record that shows source provenance without changing any vault note.",
    source: "synthetic",
    touchesVault: false,
    nextActions: ["Open Source", "Import FASTA", "Import GenBank"],
  },
  {
    id: "demo-module-output",
    kind: "module-output",
    label: "Module output note",
    summary: "An example local-module or MCP output that shows how external tool results appear as a notebook row.",
    source: "synthetic",
    touchesVault: false,
    nextActions: ["Customize Adapters", "Inspect Provenance", "Open Review"],
  },
];

export const NOTEBOOK_HOME_FRONT_DOOR_VIEWS: NotebookHomeViewDescriptor[] = [
  {
    id: "getting-started",
    label: "Getting Started",
    description: "Get started with starter actions for creating or importing a note.",
    group: "getting-started",
  },
  {
    id: "libraries",
    label: "Libraries",
    description: "Construct, feature, annotation, primer, and protein library records.",
    group: "saved",
  },
  {
    id: "recent-constructs",
    label: "Recent Constructs",
    description: "Recently active plasmid and construct notes.",
    group: "saved",
  },
  {
    id: "imported-files",
    label: "Imported Files",
    description: "FASTA, GenBank, SnapGene, accession, trace, and other imported notebook records.",
    group: "saved",
  },
  {
    id: "operation-reports",
    label: "Operation Reports",
    description: "Durable workflow reports and saved operation outputs.",
    group: "saved",
  },
  {
    id: "proteins",
    label: "Proteins",
    description: "Translated protein notes and source-linked protein records.",
    group: "saved",
  },
  {
    id: "projects",
    label: "Projects",
    description: "Project records backed by molbio-research-kind: project.",
    group: "saved",
  },
  {
    id: "research-objects",
    label: "Research Objects",
    description: "ELN-grade projects, experiments, protocols, results, literature, artifacts, and sync records.",
    group: "saved",
  },
  {
    id: "articles-citations",
    label: "Articles & Citations",
    description: "DOIs, citekeys, Zotero/PubMed metadata, PDFs, and notes about literature use.",
    group: "saved",
  },
  {
    id: "artifacts-data",
    label: "Artifacts & Data",
    description: "Registered PDFs, traces, images, datasets, analysis outputs, checksums, and raw-data records.",
    group: "saved",
  },
  {
    id: "samples-materials",
    label: "Samples & Materials",
    description: "Physical samples, materials, inventory links, lots, locations, and lineage records.",
    group: "saved",
  },
  {
    id: "eln-sync",
    label: "ELN Sync",
    description: "RO-Crate, .eln, eLabFTW, openBIS, RSpace, and external sync/export continuity.",
    group: "saved",
  },
  {
    id: "agent-module-outputs",
    label: "Agent/Module Outputs",
    description: "Outputs produced by agents, HTTP/MCP clients, or local adapters and custom tools.",
    group: "saved",
  },
  {
    id: "needs-review",
    label: "Needs Review",
    description: "Open review items that need metadata, lineage, or content attention.",
    group: "work-queue",
  },
  {
    id: "missing-sequence",
    label: "Missing Sequence",
    description: "Plasmids that need bases before sequence-required workflows can run.",
    group: "work-queue",
  },
  {
    id: "failed-recoverable",
    label: "Failed/Recoverable",
    description: "Failed reports and recoverable workflow outputs that need triage.",
    group: "work-queue",
  },
  {
    id: "verification-needed",
    label: "Verification Needed",
    description: "Rows that still need evidence, trace review, or trust confirmation.",
    group: "work-queue",
  },
  // pivot the other direction: see what's already verified. Same
  // "work-queue" group so it sits next to verification-needed; users sweep
  // the queue, then check the verified list to confirm progress.
  {
    id: "verified",
    label: "Verified",
    description: "Plasmids with a verified trace review or a complete MSA review with no differences.",
    group: "work-queue",
  },
  {
    id: "no-verdict",
    label: "Reviewed, no verdict recorded",
    description: "Plasmids with an alignment that has no verdict yet. Open the alignment and choose Save review or Record verdict. Until you do, that alignment does not count as verified.",
    group: "work-queue",
  },
];

export const NOTEBOOK_HOME_SAVED_VIEWS: NotebookHomeSavedView[] = NOTEBOOK_HOME_FRONT_DOOR_VIEWS.filter((view) => view.group === "saved").map((view) => ({
  id: view.id,
  label: view.label,
  description: view.description,
}));

export const NOTEBOOK_HOME_WORK_QUEUE_VIEWS: NotebookHomeSavedView[] = NOTEBOOK_HOME_FRONT_DOOR_VIEWS.filter((view) => (
  view.group === "work-queue" && view.id !== "verified" && view.id !== "no-verdict"
)).map((view) => ({
  id: view.id,
  label: view.label,
  description: view.description,
}));

export interface NotebookHomeSavedViewRowLike {
  kind?: string | null;
  researchKind?: string | null;
  hasSequence?: boolean | null;
  lastActivity?: string | null;
  activityCount?: number | null;
  operation?: string | null;
  operationStatus?: string | null;
  reviewState?: string | null;
  staleMetadata?: boolean | null;
  tags?: string[] | null;
  parents?: string[] | null;
  searchText?: string | null;
  summary?: string | null;
  frontmatter?: Record<string, unknown> | null;
  verification?: string | null;
  /**
   * MSA notes that have marked this plasmid as verified.
   * Filtered from `verifications:` to reviews with a verified verdict and no differences.
   * Used by the "verified" saved view + the right-rail Verifications row.
   */
  verifications?: string[] | null;
  /** Reviews listed in `verifications:` without a recorded verdict. */
  unverdictedReviews?: string[] | null;
  warningReviews?: string[] | null;
  /** A saved direct review whose trace or reference is not yet known to be the one reviewed: it does not make the row Verified. */
  directReview?: "checking" | "earlier" | "unreadable";
  review?: {
    status?: string | null;
    badges?: string[] | null;
  } | null;
}

function rowText(row: NotebookHomeSavedViewRowLike): string {
  return [
    row.kind,
    row.operation,
    row.operationStatus,
    row.review?.status,
    row.reviewState,
    row.summary,
    row.verification,
    row.searchText,
    ...(row.tags ?? []),
    ...(row.parents ?? []),
    ...(row.review?.badges ?? []),
    // include verifying-MSA paths so the "Verified" saved view
    // can be cross-searched alongside the canonical verification-status.
    ...(row.verifications ?? []),
  ].filter(Boolean).join(" ").toLowerCase();
}

function rowHasBadge(row: NotebookHomeSavedViewRowLike, badge: string): boolean {
  return (row.review?.badges ?? []).includes(badge);
}

/**
 * The one reader of a row's verdict, for the Verified chip, the Verification
 * filter, the row Status and Notebook home: a current verified MSA review
 * (`verifications`, already checked against the reference) or a verified
 * trace record makes it Verified.
 */
export function notebookRowVerification(
  row: Pick<NotebookHomeSavedViewRowLike, "kind" | "frontmatter" | "verification" | "verifications" | "warningReviews" | "directReview">,
): "verified" | "warning" | "unverified" | "no construct verdict" {
  if ((row.verification === "verified" && !row.directReview) || (row.verifications?.length ?? 0) > 0) return "verified";
  if ((row.verification === "warning" && !row.directReview) || (row.warningReviews?.length ?? 0) > 0) return "warning";
  // A raw read or an import companion is an evidence file. Its default
  // unverified field says nothing about any construct that used its bytes.
  if (row.kind === "trace" && (!row.verification || row.verification === "unverified")
    && !row.frontmatter?.["molbio-verification-at"] && !row.directReview) return "no construct verdict";
  return "unverified";
}

/** Only notes with recorded import origin belong in Imports. */
export function notebookRowHasImportOrigin(row: NotebookHomeSavedViewRowLike): boolean {
  const fm = row.frontmatter;
  if (!fm) return false;
  if (fm.imported != null && fm.imported !== false) return true;
  if (typeof fm["molbio-import-format"] === "string" && /^(genbank|fasta|snapgene|ab1|abi|ncbi|addgene|doi)$/i.test(fm["molbio-import-format"])) return true;
  const operation = fm["molbio-operation"];
  if (typeof operation === "string" && /(^|[-_])import($|[-_])/i.test(operation)) return true;
  const source = [fm.import_source, fm.source].filter((value): value is string => typeof value === "string").join(" ");
  return /\b(import|imported|genbank|fasta|snapgene|ab1|ncbi|addgene|doi)\b/i.test(source);
}

export function notebookRowMatchesSavedView(
  row: NotebookHomeSavedViewRowLike,
  savedView: NotebookHomeSavedViewId = "all",
): boolean {
  if (savedView === "all") return true;
  if (savedView === "getting-started") return true;
  const kind = String(row.kind ?? "");
  const text = rowText(row);
  switch (savedView) {
    case "libraries":
      return kind === "plasmid"
        || kind === "primer-library"
        || kind === "protein"
        || /\b(library|feature library|annotation feature|primer library|construct library)\b/.test(text);
    case "recent-constructs":
      return kind === "plasmid" && (!!row.lastActivity || Number(row.activityCount ?? 0) > 0);
    case "missing-sequence":
      return kind === "plasmid" && row.hasSequence === false;
    case "imported-files":
      return notebookRowHasImportOrigin(row);
    case "operation-reports":
      return kind === "operation-report" || /\b(operation|report|digest|pcr|ligation|gibson|gateway|alignment|msa|compare|batch|dataview)\b/.test(text);
    case "proteins":
      return kind === "protein";
    case "projects":
      return kind === "project" || row.researchKind === "project";
    case "research-objects":
      return row.researchKind != null;
    case "articles-citations":
      return /\b(article|citation|citekey|doi|zotero|pubmed|pmid|pmcid|literature|paper|pdf|journal|scholarlyarticle)\b/.test(text);
    case "artifacts-data":
      return ["artifact", "dataset"].includes(row.researchKind ?? researchKindForNote(row.frontmatter) ?? kind)
        || registeredNotebookArtifacts(row.frontmatter).length > 0;
    case "samples-materials":
      return /\b(sample|samples|material|materials|reagent|strain|cell line|plasmid stock|lot|batch|catalog|inventory|freezer|storage|barcode|box|rack|location)\b/.test(text);
    case "eln-sync":
      return /\b(eln-sync|eln sync|elabftw|openbis|rspace|ro-crate|rocrate|\\.eln|external eln|sync direction|remote id|remote url|export package)\b/.test(text);
    case "agent-module-outputs":
      return /\b(agent|module|adapter|local-module|http-bridge|mcp|codex|claude|cursor|msa backend|mafft|muscle|clustal|stockholm|motif|fimo|qc)\b/.test(text);
    case "needs-review":
      return row.review?.status === "needs-review" && row.reviewState !== "reviewed" && row.reviewState !== "dismissed";
    case "failed-recoverable":
      return rowHasBadge(row, "failed-operation") || row.operationStatus === "failed";
    case "verification-needed":
      return kind === "plasmid" ? notebookRowVerification(row) !== "verified" : rowHasBadge(row, "verification-needed");
    // surfaces plasmid rows that have at least one MSA on file in
    // `verifications:`. Matches BOTH the canonical "verified" verification
    // status (single-trace flow) AND the new MSA-link flow (verifications
    // list non-empty) so neither verification path is hidden from this view.
    case "verified":
      return kind === "plasmid" && notebookRowVerification(row) === "verified";
    case "no-verdict":
      return kind === "plasmid" && (row.unverdictedReviews?.length ?? 0) > 0;
    default:
      return true;
  }
}

export function buildNotebookHomeViewCounts(rows: NotebookHomeSavedViewRowLike[]): NotebookHomeViewCounts {
  const counts: NotebookHomeViewCounts = {
    total: rows.length,
    all: rows.length,
    "getting-started": NOTEBOOK_HOME_DEMO_DESCRIPTORS.length,
    libraries: 0,
    "recent-constructs": 0,
    "missing-sequence": 0,
    "imported-files": 0,
    "operation-reports": 0,
    proteins: 0,
    projects: 0,
    "research-objects": 0,
    "articles-citations": 0,
    "artifacts-data": 0,
    "samples-materials": 0,
    "eln-sync": 0,
    "agent-module-outputs": 0,
    "needs-review": 0,
    "failed-recoverable": 0,
    "verification-needed": 0,
    verified: 0,
    "no-verdict": 0,
  };
  for (const row of rows) {
    for (const view of NOTEBOOK_HOME_FRONT_DOOR_VIEWS) {
      if (view.id === "getting-started") continue;
      if (notebookRowMatchesSavedView(row, view.id)) {
        counts[view.id]++;
      }
    }
  }
  return counts;
}

export function notebookHomeRecommendedActions(
  viewId: NotebookHomeSavedViewId,
  counts: NotebookHomeViewCounts,
): NotebookHomeRecommendedAction[] {
  switch (viewId) {
    case "getting-started":
      return [
        { label: "Start with a sequence", description: "Create a new plasmid note or begin a length-only map.", commandId: "new-plasmid" },
        { label: "Import FASTA", description: "Create a sequence-backed workbench note from FASTA.", commandId: "import-fasta" },
        { label: "Import GenBank", description: "Bring in sequence plus annotations from GenBank.", commandId: "import-genbank" },
        { label: "Import Accession", description: "Fetch a public record by NCBI accession or Addgene URL.", commandId: "import-accession" },
        { label: "New Notebook Entry", description: "Capture a structured notebook record.", commandId: "new-notebook-entry" },
      ];
    case "recent-constructs":
      return [
        { label: "Open Plasmid Library", description: "Browse the construct list and open an active map.", commandId: "open-library" },
        { label: "Show All Notes", description: "Clear the front-door filter and review everything again.", viewId: "all" },
        { label: "Start with a sequence", description: "Create a fresh construct if the recent list is empty.", commandId: "new-plasmid" },
      ];
    case "missing-sequence":
      return [
        { label: "Start with a sequence", description: "Create a separate plasmid note from a sequence.", commandId: "new-plasmid" },
        { label: "Import FASTA", description: "Recover sequence data from FASTA.", commandId: "import-fasta" },
        { label: "Import GenBank", description: "Recover sequence data and features from GenBank.", commandId: "import-genbank" },
        { label: "Open Review", description: "Inspect the review queue for the same workbench context.", viewId: "needs-review" },
      ];
    case "imported-files":
      return [
        { label: "Import FASTA", description: "Bring in a new sequence file.", commandId: "import-fasta" },
        { label: "Import GenBank", description: "Bring in a new annotated sequence.", commandId: "import-genbank" },
        { label: "Import Accession", description: "Fetch a public record by accession or Addgene URL.", commandId: "import-accession" },
        { label: "Import AB1", description: "Add Sanger trace evidence as a notebook record.", commandId: "import-ab1" },
        { label: "Open All", description: "Fall back to the full notebook index.", viewId: "all" },
      ];
    case "operation-reports":
      return [
        { label: "Choose Operation", description: "Browse workflow tools for the active note.", commandId: "construct-workflow" },
        { label: "Open Review", description: "Review failed or recoverable outputs in the queue.", viewId: "needs-review" },
        { label: "Show All", description: "Look beyond reports and continue from the whole notebook.", viewId: "all" },
      ];
    case "proteins":
      return [
        // W3H — route through the unified Visualize hub so users land on the
        // Lineage tab with the tab strip + Drop target chip in reach. The
        // standalone `show-lineage` command stays registered for palette use.
        { label: "Open Source", description: "Return to the source plasmid or feature.", commandId: "visualize-tab-lineage" },
        { label: "Open Review", description: "Check for protein notes that still need attention.", viewId: "needs-review" },
        { label: "Show All", description: "Return to the full notebook index.", viewId: "all" },
      ];
    case "research-objects":
      return [
        { label: "New Project Record", description: "Create a structured project record that coordinates experiments, sources, materials, and outputs.", commandId: "new-project-record" },
        { label: "New Notebook Entry", description: "Create any structured project, experiment, protocol, article, artifact, sample, or sync record.", commandId: "new-notebook-entry" },
        { label: "Articles & Citations", description: "Narrow to source literature and DOI/citekey records.", viewId: "articles-citations" },
        { label: "Artifacts & Data", description: "Review registered files, datasets, checksums, and outputs.", viewId: "artifacts-data" },
      ];
    case "articles-citations":
      return [
        { label: "Import DOI", description: "Fetch Crossref metadata and create an article note.", commandId: "import-article-doi" },
        { label: "New Article Note", description: "Create an article/citation note with DOI, citekey, and usage links.", commandId: "new-article-citation-note" },
        { label: "Research Objects", description: "Return to all ELN-style research object records.", viewId: "research-objects" },
      ];
    case "artifacts-data":
      return [
        { label: "Artifact Inbox", description: "Scan vault files and create artifact records for unregistered PDFs, traces, images, and data.", commandId: "open-artifact-inbox" },
        { label: "New Artifact Record", description: "Create an artifact record for a file, output, or raw-data folder.", commandId: "new-artifact-record" },
        { label: "New Dataset Record", description: "Create a dataset record for raw files, processed files, scripts, and repositories.", commandId: "new-dataset-record" },
      ];
    case "samples-materials":
      return [
        { label: "New Sample Record", description: "Create a sample record with lineage, status, and location.", commandId: "new-sample-record" },
        { label: "New Material Record", description: "Create a material record with source, lot, storage, and usage fields.", commandId: "new-material-record" },
        { label: "Research Objects", description: "Return to all ELN-style research object records.", viewId: "research-objects" },
      ];
    case "eln-sync":
      return [
        { label: "Share project package", description: "Copy the linked notes, artifacts, manifest and metadata into one folder a colleague can open.", commandId: "export-ro-crate-package" },
        { label: "New ELN Sync Record", description: "Create an ELN sync/export record with remote IDs, RO-Crate, or .eln state.", commandId: "new-eln-sync-record" },
        { label: "Research Objects", description: "Return to all ELN-style research object records.", viewId: "research-objects" },
      ];
    case "agent-module-outputs":
      return [
        { label: "Customize Adapters", description: "Add or edit local and agent-visible analysis adapters.", commandId: "open-module-manager" },
        { label: "Open Review", description: "Inspect outputs that need follow-up or verification.", viewId: "needs-review" },
        { label: "Open All", description: "Return to the full notebook index.", viewId: "all" },
      ];
    case "needs-review":
      return [
        { label: "Open Review", description: "Stay in the review queue and resolve the next issue.", viewId: "needs-review" },
        { label: "Show All", description: "Leave the queue and scan everything again.", viewId: "all" },
        { label: "Start with a sequence", description: "Create a new construct when review work needs fresh input.", commandId: "new-plasmid" },
      ];
    case "failed-recoverable":
      return [
        { label: "Open Review", description: "Inspect the queue of recoverable failures.", viewId: "needs-review" },
        { label: "Open Reports", description: "Jump to durable operation reports.", viewId: "operation-reports" },
        { label: "Show All", description: "Return to the full notebook index.", viewId: "all" },
      ];
    case "verification-needed":
      return [
        { label: "Open Review", description: "Review rows that still need evidence or trace confirmation.", viewId: "needs-review" },
        { label: "Import AB1", description: "Add trace evidence from Sanger output.", commandId: "import-ab1" },
        { label: "Start with a sequence", description: "Create a new source plasmid if the current item is incomplete.", commandId: "new-plasmid" },
      ];
    // Recommendations for the "verified" case: pivot to the
    // unverified set (so users can keep working through the queue) and to
    // the MSA assembly builder (to spin up the next verification job).
    case "verified":
      return [
        { label: "Open Verification Needed", description: "See plasmids that still need verifying.", viewId: "verification-needed" },
        { label: "Show All", description: "Return to the full notebook index.", viewId: "all" },
      ];
    default:
      return [
        { label: "Open All", description: "Return to the full notebook index.", viewId: "all" },
        { label: "Start with a sequence", description: "Create a new construct to start the notebook.", commandId: "new-plasmid" },
      ];
  }
}

export function notebookHomeEmptyState(
  viewId: NotebookHomeSavedViewId,
  counts: NotebookHomeViewCounts,
): NotebookHomeEmptyStateModel {
  const count = counts[viewId] ?? 0;
  if (viewId === "getting-started") {
    return {
      title: "Welcome to Notebook",
      body: `Use the starter actions to create or import a note, then follow your work from the saved and work-queue views.`,
      actions: notebookHomeRecommendedActions(viewId, counts),
    };
  }

  const label = viewId === "all"
    ? "all notes"
    : NOTEBOOK_HOME_FRONT_DOOR_VIEWS.find((view) => view.id === viewId)?.label ?? "view";
  return {
    title: count === 0
      ? (viewId === "all" ? "No MolBio notebook items yet" : `No ${label} rows yet`)
      : `No ${label} rows match these filters`,
    body: count === 0
      ? (viewId === "all"
        ? "This notebook index is empty right now. Use the recommended actions to import a sequence or create a structured note."
        : "This tab is empty right now. Use the recommended actions to get started, switch tabs, or return to the full notebook index.")
      : `Clear the active filters or switch to a related tab to see more rows.`,
    actions: notebookHomeRecommendedActions(viewId, counts),
  };
}

export function paginateNotebookRows(
  total: number,
  requestedPageIndex: number,
  requestedPageSize: number,
): NotebookHomePagination {
  const safeTotal = Math.max(0, Math.floor(total));
  const pageSize = Math.max(1, Math.floor(requestedPageSize));
  const pageCount = Math.max(1, Math.ceil(safeTotal / pageSize));
  const pageIndex = Math.min(Math.max(0, Math.floor(requestedPageIndex)), pageCount - 1);
  const start = safeTotal === 0 ? 0 : pageIndex * pageSize;
  const end = safeTotal === 0 ? 0 : Math.min(safeTotal, start + pageSize);
  const showingFrom = safeTotal === 0 ? 0 : start + 1;
  const showingTo = end;
  return {
    total: safeTotal,
    pageSize,
    pageIndex,
    pageCount,
    start,
    end,
    showingFrom,
    showingTo,
    hasPrevious: safeTotal > 0 && pageIndex > 0,
    hasNext: safeTotal > 0 && pageIndex < pageCount - 1,
    summary: safeTotal === 0
      ? "Showing 0 rows"
      : `Showing ${showingFrom.toLocaleString()}-${showingTo.toLocaleString()} of ${safeTotal.toLocaleString()}`,
  };
}

/** Window a page without materializing offscreen row elements. */
export function notebookRowWindow(total: number, scrollTop: number, viewportHeight: number, rowHeight = 54): {
  start: number; end: number; before: number; after: number;
} {
  const height = Math.max(1, rowHeight);
  const visible = Math.ceil(Math.max(1, viewportHeight) / height);
  const start = Math.max(0, Math.min(Math.max(0, total - visible), Math.floor(Math.max(0, scrollTop) / height)) - 4);
  const end = Math.min(total, start + visible + 8);
  return { start, end, before: start * height, after: (total - end) * height };
}
