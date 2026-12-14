import { getLocalModuleVaultRoot } from "../modules/local-modules";
import { PrivateTraceDigests, PRIVATE_TRACE_COPY_OMISSION } from "../private-trace-digests";
import { readMolBioId } from "../../addons/gbrain/src/molbio-identity.mjs";
import { rmdir } from "fs/promises";
import { hasUnclosedMarkdownHtmlComment } from "../../addons/gbrain/src/markdown-plain-text.mjs";
import { redactCredentialUrls } from "../../addons/gbrain/src/artifact-url-privacy.mjs";
import { App, TFile, TFolder, type EventRef, type TAbstractFile } from "obsidian";
import { createNotebookExportLinkpathResolver } from "../notebook-export-link-resolution";
import { notify } from "../util/notify";
import { detectPandoc, docxPandocStatus, obsidianPdfPrintHost, printNoteToPdf } from "../notebook-export-pdf";
import { applyNeutralNotebookExportNames, assertNotebookExportPrivacySnapshotUnchanged, assertUniqueResearchObjectIds, bindNotebookExportRootFolderName, buildNotebookExportPlanAsync, notebookExportLinkTarget, notebookExportLinkpath, neutralNotebookExportNotePath, NotebookExportPrivacySnapshotChangedError, shippedPublicDna, type NotebookExportFileFact, type NotebookExportNoteFact, type NotebookExportOperationArtifactFact, type NotebookExportOperationReportFact, type NotebookExportPlan, type NotebookExportPlanWarning, type NotebookExportPrivateArtifactReference } from "../notebook-export-plan";
import { isOperationReportFrontmatter } from "../notebook-canvas-strategy";
import { privateArtifactReferences, recordNotebookExportArtifactOmissions, buildArtifactReferenceIndex, cleanLinkedArtifactKey, embeddedArtifactLinkpaths, privateEmbeddedArtifactReferences, resolveEmbeddedArtifactPath } from "../notebook-export-linked-artifacts";
import { digestGelExportPdf } from "../plasmid/digest-gel-export";
import { assertNotebookExportPackageSelfVerified, buildNotebookExportPackagePlan, getNotebookExportEntryBytes, mapNotebookExportNoteLinks, safePackageFolderName, type NotebookExportPackageEntry, type NotebookExportPackagePlan } from "../notebook-export-package";
import { sha256HexFromBytes } from "../notebook-checksum";
import { ArtifactScanError, prepareNotebookExportArtifactTransfer, scanAuthoritativeArtifactBytes } from "../notebook-artifact-inbox";
import { classifyArtifact, isResearchFrontmatterPrivate, isResearchNoteKind, normalizeResearchSensitivity, researchCitationFromCapturedFrontmatter, type ResearchArtifact, type ResearchObject, type ResearchObjectLink } from "../notebook-research";
import { parseDocument } from "../plasmid/yaml-browser";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { computeSourceRevisionForScope, resultSourceFromNote } from "../result-source-revision";
import { plasmidToGenBank } from "../plasmid/genbank";
import { coercePrimer, serializePrimerLibrary, type LibraryPrimer } from "../plasmid/primer-library";
import { sourceEntryProjectPaths, isProjectFrontmatter } from "./notebook-entry-membership";
import { entryScope } from "./notebook-entry-scope";
import { classifyNotebookKind } from "../notebook-classify";
import { defaultGenBankExportOptions } from "./export-options";
import { atomicProcessVaultText, mutateSourceFrontmatter, parseSourceFrontmatter } from "../util/source-frontmatter";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { createActionButton, setButtonDisabledReason, setInlineStatus, showLoadingOverlay } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { confirmDialog } from "./modal-utils";
import { logActivity } from "./activity-log";
import { isExportablePlasmidFrontmatter, isManagedExportPath, isShareableManagedExportFigure, resolveExportActivityAnchorPath, resolveExportRootPath } from "../notebook-export-root";
import { beginExportRefresh, cancelExportRefresh, exportPrivacyChangeMessage, findExportReferenceLine, isExportRefreshCurrent, isRelevantExportPathChange, type ExportRefreshGeneration } from "../notebook-export-refresh";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";
import {
  GENERIC_EXPORT_REFRESH_FAILURE,
  GENERIC_EXPORT_WRITE_FAILURE,
  NotebookExportDuplicateResearchObjectIdError,
  safeExportDiagnosticPath,
} from "../notebook-export-errors";
import { renderExportRefreshFailureUi } from "./export-package-error-ui";
import { extractLightweightExportFrontmatter, notebookExportLinkInclusion } from "../notebook-export-discovery";
import { fencedCodeRanges } from "../../addons/gbrain/src/genbank-archive-privacy.mjs";
import { portableIdentityKey } from "../portable-path";
import { isAgentLedgerPath } from "../agent-write-ledger";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import {
  BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
  BUILT_IN_PUBLIC_REFERENCE_NAMES,
  releaseSharedNotebookExportId,
  withholdOmittedPrivateSequences,
  privatePrimersLeftOut,
  primerDesignedOnPrivateNote,
  primerHoldsWithheldPrivateDna,
  NotebookExportPrivacyError,
  assertNotebookExportProjectedPayloadsPublic,
  buildNotebookExportPublicSequenceWhitelistAsync,
  notebookExportPrivacyDecisionKey,
  omitNotebookExportPrivateReferenceFromValue,
  notebookExportLinkpathResolver,
  type NotebookExportPrivacyDecision,
  type NotebookExportPublicSequenceSource,
  type NotebookExportReferenceOmission,
  type NotebookExportLinkpathResolver,
  type NotebookExportPrivateReference,
} from "../notebook-export-privacy";
import { parseInventoryItemMarkdown, validateInventoryItem, type InventoryItem } from "../notebook-inventory";
import { PARENT_KEYS, DERIVED_KEYS, PLASMID_LINK_KEYS, PRIMER_KEYS, STOCK_KEYS, OP_INPUT_KEYS, ENTRY_PART_KEYS, OUTPUT_PART_KEYS, CHILD_LEVEL_KEYS } from "../molbio-relation-keys";
import { generatedFolder } from "../molbio-folders";

// One list names every file the package writes; the table scrolls. The cap
// only keeps a vault-sized package from building thousands of rows.
const MANIFEST_PREVIEW_ROWS = 1000;
const TEAM_MEMORY_PRIVACY_REASON = "Answer the privacy review first.";
const PDF_PREVIEW_REASON = "Refresh the package preview before saving a PDF.";
const PDF_REVIEW_REASON = "Answer the privacy review to save a PDF.";
const PDF_ONE_REASON = "Select one note to save as PDF.";
const PDF_HELD_REASON = "A PDF would show what this package withholds or leaves out. Write the package instead.";
const EMBEDDABLE_RESEARCH_FILE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "tif", "tiff", "bmp", "ico", "heic", "heif", "avif",
  "pdf", "ab1", "abi", "gb", "gbk", "genbank", "dna", "xdna",
]);
/** Module-level counter so each modal instance picks a
 *  unique hint id even if multiple are open (or re-opened) within the
 *  same session. A constant hint id could leave a stale
 *  `aria-describedby` pointer to a removed element and a colliding id
 *  on the new hint. */
let exportPackageInstanceSeq = 0;

interface ExportPackagePlanSnapshot {
  plan: NotebookExportPlan;
  noteContents: Record<string, string>;
  inputs: ExportPackageSnapshotInputs;
}

type ExportScopeMode = "active-note" | "library-selection" | "tag";

interface ExportPackageScopeState {
  mode: ExportScopeMode;
  tag: string;
  librarySelectionPaths: string[];
  rootPaths: string[];
  optionalPaths: string[];
  excludedNotePaths?: string[];
  /** An opt-in applies only to this exact active project. */
  projectEntriesFor?: string;
  /** Captured eligible member paths, including members deselected from the package. */
  projectEntryPaths?: string[];
}

interface OptionalExportCandidate {
  path: string;
  title: string;
  category: ExportNoteCategory;
}

interface UntypedExportRecord {
  path: string;
  kind: "protein" | "alignment";
  /** Exact full-note bytes captured by the Share preview. */
  revision: string;
}

interface ExportPackageSnapshotInputs {
    root: string;
    rootPaths: string[];
    rootTitle: string;
    scope: ExportPackageScopeState;
    optionalCandidates: OptionalExportCandidate[];
    availableTags: string[];
    publicSequenceSources: Array<{ path: string; revision: string }>;
    notes: NotebookExportNoteFact[];
    files: NotebookExportFileFact[];
    knownPrivateReferences: NotebookExportPrivateReference[];
    knownPrivateArtifacts: NotebookExportPrivateArtifactReference[];
    resolverResults: Array<{ sourcePath: string; target: string; path?: string }>;
    resolveLinkpath?: NotebookExportLinkpathResolver;
    datePublished: string;
    includePrivate: boolean;
    pandocFriendly: boolean;
    includePlasmids: boolean;
    includeGenBank: boolean;
    includePrimers: boolean;
    includeStocks: boolean;
    /** Refresh generation that produced this exact preview snapshot. */
    generation: number;
    /** Vault generation observed from the first read through plan completion. */
    vaultGeneration: number;
    omitPrivateReferences: NotebookExportReferenceOmission[];
    discoveryWarnings: NotebookExportPlanWarning[];
    embeddedArtifactPaths: Set<string>;
    embeddedArtifactOmissions: Map<string, string>;
    untypedRecords: UntypedExportRecord[];
}

interface ExportPackageSnapshotOptions {
  includePrivate: boolean;
  pandocFriendly: boolean;
  includePlasmids: boolean;
  includeGenBank: boolean;
  includePrimers: boolean;
  includeStocks: boolean;
}

type ExportNoteCategory = "research" | "operation-report" | "plasmid" | "primer" | "primer-library" | "stock" | "protein" | "alignment";

interface PrimerSelectorReference {
  selector: string;
  sourcePath: string;
}

interface ExportNoteCandidate {
  path: string;
  private: boolean;
  operationReport: boolean;
  id?: string;
  title?: string;
  tags: string[];
  category: ExportNoteCategory;
}

interface CachedExportNoteFacts {
  revision: string;
  content: string;
  lightweightFrontmatter?: Record<string, unknown>;
  sourceFrontmatter: Record<string, unknown> | null;
  frontmatter: Record<string, unknown> | null;
  frontmatterPresent: boolean;
  private: boolean;
  candidate?: ExportNoteCandidate;
}

interface ScannedExportNote {
  file: TFile;
  bytes: ArrayBuffer | Uint8Array;
  facts: CachedExportNoteFacts;
}

interface ExportResearchDiscoverySnapshot {
  notes: NotebookExportNoteFact[];
  rootPaths: string[];
  rootTitle: string;
  optionalCandidates: OptionalExportCandidate[];
  availableTags: string[];
  publicSequenceSources: Array<{ path: string; revision: string }>;
  untypedRecords: UntypedExportRecord[];
}

interface ExportCandidateResolver {
  byPath: Map<string, ExportNoteCandidate>;
  byId: Map<string, ExportNoteCandidate[]>;
  byAlias: Map<string, ExportNoteCandidate[]>;
}

type ExportCandidateResolution =
  | { state: "resolved"; candidate: ExportNoteCandidate; via: "path" | "id" | "alias" }
  | { state: "ambiguous-id" | "ambiguous-alias"; candidates: ExportNoteCandidate[] }
  | { state: "missing"; candidates: [] };

export class ExportPackageRootExcludedError extends Error {
  readonly code = "ACTIVE_ROOT_EXCLUDED" as const;
  readonly rootPath: string;

  constructor(rootPath: string) {
    const safeRootPath = safeExportDiagnosticPath(rootPath);
    super(`The selected research note is excluded by the current privacy policy: ${safeRootPath}. Enable Include private notes to export this root.`);
    this.name = "ExportPackageRootExcludedError";
    this.rootPath = safeRootPath;
  }
}

class ExportPackageCancelledError extends Error {
  constructor() {
    super("Export package materialization was cancelled.");
    this.name = "ExportPackageCancelledError";
  }
}

class ExportPackageCleanupError extends Error {
  constructor(readonly original: unknown, readonly retained: string[], readonly uncertain: string[]) {
    super("Some partial export files could not be removed.");
  }
}

class ExportRecordChangedError extends Error {
  constructor(path: string) {
    super(`${safeExportDiagnosticPath(path)} changed since the preview; refresh Share and review it again.`);
    this.name = "ExportRecordChangedError";
  }
}

function throwIfExportPackageCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new ExportPackageCancelledError();
}

export class ExportPackageModal extends MolBioModal {
  private statusEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private writeButton: HTMLButtonElement | null = null;
  private privacyStatusEl: HTMLElement | null = null;
  private teamMemoryButton: HTMLButtonElement | null = null;
  private teamMemoryReasonEl: HTMLElement | null = null;
  private pdfButton: HTMLButtonElement | null = null;
  private pdfReasonEl: HTMLElement | null = null;
  private plan: NotebookExportPlan | null = null;
  /** Exact package payloads shown by the settled preview. */
  private reviewedPackagePlan: NotebookExportPackagePlan | null = null;
  private pandocFriendly = false;
  // Honour the per-note `private` flag during export so
  // confidential research material can't accidentally leak into a shared
  // RO-Crate package. Defaults to off; user can opt back in with the
  // explicit "Include private notes" toggle when they truly want it (e.g.
  // exporting a personal backup).
  private includePrivate = false;
  private includePlasmids = true;
  private includeGenBank = true;
  private includePrimers = true;
  private includeStocks = false;
  private scopeMode: ExportScopeMode = "active-note";
  private scopeTag = "";
  private projectEntriesFor?: string;
  private readonly librarySelectionPaths: string[];
  private readonly optionalPaths = new Set<string>();
  private readonly excludedNotePaths = new Set<string>();
  private readonly acceptedPrivacyDecisions = new Map<string, NotebookExportPrivacyDecision>();
  private privacyProjectionPending = false;
  private privacyProjectionGeneration = 0;
  private scopeSelectEl: HTMLSelectElement | null = null;
  private tagSelectEl: HTMLSelectElement | null = null;
  private optionalSearch = "";
  private optionalOpen = false;
  private noteContents: Record<string, string> = {};
  // Cache the most recent plan inputs so `writePackage`
  // can rebuild the RO-Crate metadata JSON after the leased folder allocator
  // resolves a collision-suffixed folder name. Without this cache the
  // metadata would keep the original title and drift from the folder on disk.
  private lastPlanInputs: ExportPackageSnapshotInputs | null = null;
  /** Monotonic guard so an older scan cannot repaint a newer toggle state. */
  private readonly refreshGeneration: ExportRefreshGeneration = { value: 0 };
  /** Vault changes invalidate scans through the final package commit boundary. */
  private vaultChangeGeneration = 0;
  private activeExportPaths = new Set<string>();
  private activePrivacyReferencePaths = new Set<string>();
  private omittedPrivateReferences: NotebookExportReferenceOmission[] = [];
  private readonly observedPrivacyState = new Map<string, boolean>();
  private lastObservedPrivacyChange: { path: string; isPrivate: boolean } | null = null;
  private readonly vaultEventRefs: EventRef[] = [];
  private metadataChangedEventRef: EventRef | null = null;
  private readonly pendingVaultPrivacyChecks = new Set<Promise<void>>();
  private vaultMutationSequence = 0;
  /** YAML and candidate facts are reused only for the exact same note revision. */
  private readonly exportNoteFacts = new Map<string, CachedExportNoteFacts>();
  /** A package write is single-flight and can be cancelled by refresh/close. */
  private writeInFlight = false;
  private completedPackage: { folder: string; entryPath: string; openFailed: boolean } | null = null;
  private writeAbortController: AbortController | null = null;
  /** Actively abort superseded full-vault preview reads, not only their UI publication. */
  private refreshAbortController: AbortController | null = null;
  private recordTypingSettleAbortController: AbortController | null = null;
  /** Reserved frame footer; never a sticky layer over the final preview rows. */
  private footerEl: HTMLElement | null = null;
  /** Guards async continuations from repainting a modal that has been closed. */
  private modalOpen = false;
  /** Tests replace the Pandoc check; the dialog never waits on it. */
  private pandocProbe: (() => Promise<string | null>) | undefined;
  private recordTypingInFlight = false;
  private readonly instanceId = ++exportPackageInstanceSeq;
  private readonly pluginVersion: string;
  private readonly sourcePath: string | undefined;

  constructor(app: App, pluginVersion?: string, sourcePath?: string, librarySelectionPaths: readonly string[] = []) {
    super(app, { title: "Share project package", size: "md" });
    this.pluginVersion = pluginVersion?.trim() || "unknown";
    this.sourcePath = sourcePath;
    this.librarySelectionPaths = [...new Set(librarySelectionPaths.map(normalizeExportPath).filter(Boolean))];
    if (this.librarySelectionPaths.length > 0) this.scopeMode = "library-selection";
  }

  onOpen(): void {
    super.onOpen();
    this.completedPackage = null;
    this.modalOpen = true;
    this.startVaultChangeTracking();
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    this.contentEl.addClass("molbio-export-package-modal");
    // No explainer line over the scope; the options and the manifest preview show what the package holds.

    const scopeRow = this.contentEl.createDiv({ cls: "molbio-export-package-scope" });
    scopeRow.createEl("label", { text: "Package scope" });
    this.scopeSelectEl = scopeRow.createEl("select", {
      attr: { "aria-label": "Package scope" },
    }) as HTMLSelectElement;
    for (const [value, label] of [
      ["active-note", "Active note"],
      ["library-selection", `Library selection (${this.librarySelectionPaths.length})`],
      ["tag", "Tag"],
    ]) {
      const option = this.scopeSelectEl.createEl("option", { text: label, attr: { value } });
      if (value === "library-selection" && this.librarySelectionPaths.length === 0) option.disabled = true;
    }
    this.scopeSelectEl.value = this.scopeMode;
    this.scopeSelectEl.addEventListener("change", () => {
      this.projectEntriesFor = undefined;
      this.scopeMode = this.scopeSelectEl?.value as ExportScopeMode ?? "active-note";
      this.syncScopeControls();
      void this.refresh();
    });
    this.tagSelectEl = scopeRow.createEl("select", {
      attr: { "aria-label": "Package tag" },
    }) as HTMLSelectElement;
    this.tagSelectEl.addEventListener("change", () => {
      this.scopeTag = this.tagSelectEl?.value ?? "";
      void this.refresh();
    });
    this.syncScopeControls();

    const optionsRow = this.contentEl.createDiv({ cls: "molbio-export-package-options" });
    // Explicit opt-in toggle for private/confidential notes.
    // Default-off so the safe path is "don't leak". Mirrors the pandoc
    // checkbox shape so the row stays visually consistent.
    const privateLabel = optionsRow.createEl("label", { cls: "molbio-export-package-option" });
    const privateCheckbox = privateLabel.createEl("input", {
      attr: { type: "checkbox", "aria-label": "Include private notes" },
    }) as HTMLInputElement;
    privateCheckbox.checked = this.includePrivate;
    privateCheckbox.addEventListener("change", () => {
      this.includePrivate = privateCheckbox.checked;
      void this.refresh();
    });
    privateLabel.createSpan({ text: "Include private notes" });

    const includeKind = (id: string, label: string, checked: boolean, setValue: (value: boolean) => void): void => {
      const kindLabel = optionsRow.createEl("label", { cls: "molbio-export-package-option" });
      const checkbox = kindLabel.createEl("input", {
        attr: { type: "checkbox", "aria-label": `Include ${label.toLocaleLowerCase("en-US")}` },
      }) as HTMLInputElement;
      checkbox.id = `molbio-export-package-${id}-${this.instanceId}`;
      checkbox.checked = checked;
      checkbox.addEventListener("change", () => {
        setValue(checkbox.checked);
        void this.refresh();
      });
      kindLabel.createSpan({ text: label });
    };
    includeKind("plasmids", "Plasmid notes", this.includePlasmids, (value) => { this.includePlasmids = value; });
    includeKind("genbank", "GenBank files", this.includeGenBank, (value) => { this.includeGenBank = value; });
    includeKind("primers", "Primers", this.includePrimers, (value) => { this.includePrimers = value; });
    includeKind("stocks", "Stocks", this.includeStocks, (value) => { this.includeStocks = value; });

    // The DOCX row comes last: its hint sits under it, so the checkboxes above read as peers.
    const pandocLabel = optionsRow.createEl("label", { cls: "molbio-export-package-option" });
    // Hint id is namespaced by the per-instance counter
    // so re-opening the modal can't collide with a stale element still
    // in the DOM (or a sibling modal opened in parallel).
    const pandocHintId = `molbio-export-package-pandoc-hint-${this.instanceId}`;
    const pandocCheckbox = pandocLabel.createEl("input", {
      attr: { type: "checkbox", "aria-label": "DOCX files", "aria-describedby": pandocHintId },
    }) as HTMLInputElement;
    pandocCheckbox.checked = this.pandocFriendly;
    pandocCheckbox.addEventListener("change", () => {
      this.pandocFriendly = pandocCheckbox.checked;
      checkPandoc();
      void this.refresh();
    });
    pandocLabel.createSpan({ text: "DOCX files" });
    const pandocHint = optionsRow.createEl("p", {
      cls: "molbio-modal-hint",
      attr: { id: pandocHintId },
      text: "Writes pandoc.yaml and references.json; the README gives the one command that makes the DOCX.",
    });
    // Say plainly whether that command can run here. The package writes
    // either way; PDF takes the Save as PDF route and needs nothing installed.
    const pandocStatus = pandocHint.createSpan({ cls: "molbio-export-package-pandoc-status" });
    let pandocChecked = false;
    const checkPandoc = (): void => {
      if (!this.pandocFriendly || pandocChecked) return;
      pandocChecked = true;
      void (this.pandocProbe ?? (() => detectPandoc(undefined, getLocalModuleVaultRoot(this.app.vault.adapter))))().then((version) => {
        if (this.modalOpen) pandocStatus.setText(` ${docxPandocStatus(version)}`);
      });
    };
    checkPandoc();

    // The package counts and the team memory hand-off share one row, counts first.
    const summaryRow = this.contentEl.createDiv({ cls: "molbio-export-package-summary-row" });
    this.statusEl = summaryRow.createDiv({
      cls: "molbio-notebook-stats",
      attr: { id: `molbio-export-stats-${this.instanceId}` },
    });
    // Carry the settled review; GBrain must never infer a broader scope.
    const teamMemoryHost = (this.app as App & {
      plugins?: { plugins?: { molbio?: { openTeamMemoryModal?: (scope: import("../team-memory-projection").TeamMemoryShareScope) => Promise<void> } } };
    }).plugins?.plugins?.molbio;
    if (teamMemoryHost?.openTeamMemoryModal) {
      const teamMemoryActions = summaryRow.createDiv({ cls: "molbio-notebook-detail-actions molbio-export-package-gbrain-actions" });
      const previewTeamMemory = this.teamMemoryButton = teamMemoryActions.createEl("button", {
        text: "Preview pages for team memory…",
        attr: { type: "button" },
      });
      this.teamMemoryReasonEl = teamMemoryActions.createDiv({
        cls: "molbio-disabled-reason",
        attr: { id: `molbio-export-gbrain-reason-${this.instanceId}`, "aria-live": "polite" },
      });
      this.teamMemoryReasonEl.hidden = true;
      previewTeamMemory.addEventListener("click", () => void (async () => {
        previewTeamMemory.disabled = true;
        try {
          await this.waitForVaultPrivacyClassifications();
          const plan = this.plan;
          const inputs = this.lastPlanInputs;
          const assertSettled = (): void => {
            if (!this.modalOpen || !plan || !inputs || plan !== this.plan || inputs !== this.lastPlanInputs
              || this.privacyProjectionPending || this.writeInFlight
              || this.refreshGeneration.value !== inputs.generation
              || this.vaultChangeGeneration !== inputs.vaultGeneration
              || this.includePrivate !== inputs.includePrivate || this.pandocFriendly !== inputs.pandocFriendly
              || this.includePlasmids !== inputs.includePlasmids || this.includeGenBank !== inputs.includeGenBank
              || this.includePrimers !== inputs.includePrimers || this.includeStocks !== inputs.includeStocks) {
              throw new Error("Refresh Share and review again.");
            }
            if (this.hasUnansweredPrivacyMatches(plan)) throw new Error(TEAM_MEMORY_PRIVACY_REASON);
          };
          assertSettled();
          const tm = await import("../team-memory-projection");
          const collection = await tm.collectTeamMemoryRecords(tm.teamMemorySourceFromApp(this.app));
          await this.waitForVaultPrivacyClassifications();
          assertSettled();
          const scope = tm.createTeamMemoryShareScope(plan!, inputs!, this.getAcceptedPrivacyDecisions(plan!), collection);
          this.close();
          await teamMemoryHost.openTeamMemoryModal?.(scope);
        } catch (error) {
          setInlineStatus(this.statusEl, error instanceof Error ? error.message : "Refresh Share and review again.", { error: true });
        } finally {
          previewTeamMemory.disabled = false;
          this.syncTeamMemoryButton();
        }
      })());
    }

    this.previewEl = this.contentEl.createDiv({ cls: "molbio-notebook-detail" });

    // The write action is pinned in a footer at the bottom (a top toolbar would
    // scroll away above a tall preview): dismiss anchors
    // the left, the secondary Refresh sits between, and the primary commit
    // (Write) is bottom-right — the usual macOS dialog layout.
    const footer = this.contentEl.createDiv({
      cls: "molbio-modal-footer--sticky molbio-export-package-footer",
    });
    this.footerEl = footer;
    const close = footer.createEl("button", { text: "Close", attr: { type: "button" } });
    close.addEventListener("click", () => this.close());
    const refresh = footer.createEl("button", { text: "Refresh", attr: { type: "button" } });
    refresh.addEventListener("click", () => void this.refresh());
    // The PDF prints the write-up as it renders (plasmid figures, gel,
    // alignment) through Obsidian's own Export to PDF; nothing to install.
    // Print cannot withhold anything, so it waits on a clean privacy plan.
    this.pdfButton = footer.createEl("button", { text: "Save as PDF…", attr: { type: "button" } });
    this.pdfButton.addEventListener("click", () => void this.saveWriteUpPdf());
    this.privacyStatusEl = footer.createSpan({ cls: "molbio-notebook-muted molbio-export-package-privacy-status", attr: { "aria-live": "polite" } });
    this.writeButton = createActionButton(footer, {
      text: "Write package",
      cta: true,
      onClick: () => void this.writePackage(),
    });
    this.writeButton.type = "button";
    this.pdfReasonEl = footer.createDiv({
      cls: "molbio-disabled-reason molbio-modal-footer-disabled-reason",
      attr: { id: `molbio-export-pdf-reason-${this.instanceId}`, "aria-live": "polite" },
    });
    this.pdfReasonEl.hidden = true;
    this.syncPdfButton();
    this.dockFooterToFrame(footer);

    setButtonDisabledReason(this.writeButton, true, "Refresh the package preview before writing a package.", this.statusEl);
    void this.refresh();
  }

  onClose(): void {
    // Flip the lifecycle guard before aborting so callbacks already queued by
    // a vault read/materialization cannot touch detached status, preview, or
    // loading-overlay nodes while cancellation propagates.
    this.modalOpen = false;
    this.recordTypingSettleAbortController?.abort();
    this.stopVaultChangeTracking();
    cancelExportRefresh(this.refreshGeneration);
    this.refreshAbortController?.abort();
    this.refreshAbortController = null;
    this.writeAbortController?.abort();
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    super.onClose();
  }

  /**
   * Save as PDF prints the note as written: no Withhold, neutral name, link
   * omission or credential redaction applies. It runs only on a settled plan
   * that holds nothing back. Returns the reason it cannot run, or "".
   */
  private syncPdfButton(): string {
    const plan = this.plan;
    const inputs = this.lastPlanInputs;
    let reason = "";
    if (!plan || !inputs || this.refreshGeneration?.value !== inputs.generation || this.vaultChangeGeneration !== inputs.vaultGeneration) {
      reason = PDF_PREVIEW_REASON;
    } else if ((inputs.scope?.rootPaths?.length ?? 0) > 1) {
      reason = PDF_ONE_REASON;
    } else if (this.privacyProjectionPending || this.hasUnansweredPrivacyMatches(plan)) {
      reason = PDF_REVIEW_REASON;
    } else if ((plan.excluded?.researchObjects ?? 0) > 0 || plan.filesLeftOut?.some((file) => file.private)
      // A PNG left out only because Share cannot check pixels still prints.
      || (plan.excluded?.files ?? 0) > (plan.filesLeftOut?.length ?? 0)
      || plan.warnings?.some((warning) => /withheld|private|secret/.test(warning.code))
      // Bases withheld by rule (from a private note) hold it too, whatever the warning's code.
      || plan.plainTextOccurrences.some((occurrence) => occurrence.withheld)
      || (inputs.omitPrivateReferences?.length ?? 0) > 0 || (inputs.scope?.excludedNotePaths?.length ?? 0) > 0
      || [...this.acceptedPrivacyDecisions.values()].some((decision) => decision.decision === "withhold")
      || inputs.notes?.some((note) => note.packageName || (note.content != null && redactCredentialUrls(note.content) !== note.content))) {
      reason = PDF_HELD_REASON;
    }
    setButtonDisabledReason(this.pdfButton, reason !== "", reason, this.pdfReasonEl);
    // A preview that is missing or refreshing already says so in the status
    // line, and the old plan's reason must not outlive it, so the footer line
    // is hidden then. After a vault change nothing else explains the grey button.
    if (this.pdfReasonEl) {
      const text = reason === PDF_PREVIEW_REASON && (!plan || this.refreshGeneration?.value !== inputs?.generation) ? "" : reason;
      this.pdfReasonEl.setText(text);
      this.pdfReasonEl.hidden = !text;
    }
    return reason;
  }

  /** Print the package's root note, the write-up the preview names. */
  private async saveWriteUpPdf(): Promise<void> {
    // The vault may have changed since the preview settled.
    if (this.syncPdfButton()) return;
    const file = this.app.vault.getAbstractFileByPath(this.lastPlanInputs!.root);
    // Close first so Obsidian's Export to PDF dialog is in front.
    this.close();
    const result = await printNoteToPdf(obsidianPdfPrintHost(this.app), file instanceof TFile ? file : null);
    if (!result.ok) notify.warn(result.reason);
  }

  private scopeSnapshot(): ExportPackageScopeState {
    return {
      mode: this.scopeMode ?? "active-note",
      projectEntriesFor: this.projectEntriesFor,
      tag: this.scopeTag ?? "",
      librarySelectionPaths: [...(this.librarySelectionPaths ?? [])],
      rootPaths: [],
      optionalPaths: [...(this.optionalPaths ?? [])],
      excludedNotePaths: [...(this.excludedNotePaths ?? [])],
    };
  }

  private syncScopeControls(): void {
    if (this.scopeSelectEl) this.scopeSelectEl.value = this.scopeMode;
    if (this.tagSelectEl) {
      this.tagSelectEl.style.display = this.scopeMode === "tag" ? "" : "none";
      this.tagSelectEl.value = this.scopeTag;
    }
    if (this.scopeMode !== "active-note") this.optionalPaths.clear();
  }

  private updateTagChoices(tags: readonly string[]): void {
    if (!this.tagSelectEl) return;
    const select = this.tagSelectEl;
    const tag = this.scopeTag;
    select.empty();
    select.createEl("option", { text: "Choose a tag", attr: { value: "" } });
    for (const value of tags) select.createEl("option", { text: `#${value}`, attr: { value } });
    const normalizedTag = normalizeExportTag(tag);
    if (tags.includes(normalizedTag)) {
      this.scopeTag = normalizedTag;
      select.value = normalizedTag;
    }
    else {
      this.scopeTag = "";
      select.value = "";
    }
  }

  private async refresh(): Promise<void> {
    if (!this.modalOpen) return;
    if (this.completedPackage) { this.showCompletedPackage(); return; }
    // Refreshing invalidates an in-flight materialization. The materializer
    // checks this signal before every vault mutation and rolls back any files
    // already created by the cancelled attempt.
    this.writeAbortController?.abort();
    this.refreshAbortController?.abort();
    const refreshAbortController = new AbortController();
    this.refreshAbortController = refreshAbortController;
    const refreshSignal = refreshAbortController.signal;
    const generation = beginExportRefresh(this.refreshGeneration);
    this.syncPdfButton();
    this.previewEl.classList.remove("is-empty");
    this.acceptedPrivacyDecisions.clear();
    this.privacyProjectionGeneration += 1;
    this.privacyProjectionPending = false;
    const isCurrent = (): boolean => this.modalOpen && isExportRefreshCurrent(this.refreshGeneration, generation);
    if (this.scopeMode === "active-note" && !this.sourcePath && !this.app.workspace.getActiveFile()) {
      this.plan = null;
      this.lastPlanInputs = null;
      this.noteContents = {};
      setInlineStatus(this.statusEl, "Open the research note you want to package, then refresh.");
      setButtonDisabledReason(this.writeButton, true, "Open a research note before writing a package.", this.statusEl);
      this.previewEl.empty();
      this.previewEl.createEl("p", { cls: "molbio-notebook-muted", text: "No note is open. Open a project, experiment, or other research note to choose the package root." });
      this.refreshAbortController = null;
      this.syncPdfButton();
      return;
    }
    setInlineStatus(this.statusEl, "Scanning research objects and artifact files…");
    setButtonDisabledReason(this.writeButton, true, "Scanning research objects before writing a package.", this.statusEl);
    let snapshot: ExportPackagePlanSnapshot | null;
    try {
      snapshot = await this.buildPlanSnapshot(
        this.sourcePath,
        undefined,
        generation,
        refreshSignal,
        this.omittedPrivateReferences,
        this.scopeSnapshot(),
        [],
      );
      if (!isCurrent()) return;
      if (!snapshot) {
        this.plan = null;
        this.noteContents = {};
        this.lastPlanInputs = null;
        const emptyMessage = this.scopeMode === "tag" && !this.scopeTag
          ? "Choose a tag to set the package scope."
          : this.scopeMode === "tag"
            ? `No exportable notes use the #${this.scopeTag} tag.`
            : this.scopeMode === "library-selection"
              ? "The Library selection has no exportable notes. Select research notes or plasmids, then refresh."
              : "The open note is not an exportable research note.";
        const disabledReason = this.scopeMode === "tag" && !this.scopeTag
          ? "Choose a tag before writing a package."
          : this.scopeMode === "library-selection"
            ? "Select at least one exportable Library note before writing a package."
            : "Open a project, experiment, or other research note before writing a package.";
        setInlineStatus(this.statusEl, emptyMessage);
        setButtonDisabledReason(this.writeButton, true, disabledReason, this.statusEl);
        this.previewEl.empty();
        this.previewEl.createEl("p", {
          cls: "molbio-notebook-muted",
          text: this.scopeMode === "tag"
            ? "Choose a tag with research notes, plasmids, or operation reports."
            : this.scopeMode === "library-selection"
              ? "Return to Library and select at least one research note or plasmid."
              : "Open the research note you want to package, then refresh. Private notes also need Include private notes enabled.",
        });
        return;
      }
      this.plan = snapshot.plan;
      this.noteContents = snapshot.noteContents;
      this.lastPlanInputs = snapshot.inputs;
      this.updateTagChoices(snapshot.inputs.availableTags);
      // Rendering builds the Pandoc-aware package plan synchronously. Keep it
      // inside the same failure boundary as vault scanning so a malformed
      // note, link, or package identity cannot strand the modal in "Scanning"
      // with a disabled Write button and an unhandled promise rejection.
      // `isCurrent()` above guarantees the UI toggles still match this
      // snapshot, so the render helper can use the captured option state.
      this.renderPlan(snapshot.plan, {
        includePrivate: snapshot.inputs.includePrivate,
        pandocFriendly: snapshot.inputs.pandocFriendly,
        includePlasmids: snapshot.inputs.includePlasmids,
        includeGenBank: snapshot.inputs.includeGenBank,
        includePrimers: snapshot.inputs.includePrimers,
        includeStocks: snapshot.inputs.includeStocks,
      });
      if (!isCurrent()) return;
      this.updateWriteButtonState();
    } catch (error) {
      if (!isCurrent()) return;
      this.showRefreshFailure(error);
    } finally {
      if (this.refreshAbortController === refreshAbortController) this.refreshAbortController = null;
      if (this.modalOpen) this.syncPdfButton();
    }
  }

  private showRefreshFailure(error: unknown): void {
    this.plan = null;
    this.noteContents = {};
    this.lastPlanInputs = null;
    if (error instanceof ArtifactScanError) {
      const path = error.evidence?.path;
      const trace = error.evidence?.secretScan.reason?.startsWith("opaque sequencing-trace binary");
      const message = trace
        ? `This sequencing-trace attachment cannot be shared${path ? `: ${path}` : "."}`
        : `An attachment did not pass the required export checks${path ? `: ${path}` : "."}`;
      setInlineStatus(this.statusEl, message, { error: true });
      setButtonDisabledReason(this.writeButton, true, "Review the unsupported or blocked attachment before exporting.", this.statusEl);
      this.previewEl.empty();
      this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted",
        text: "Remove this attachment from the selected export scope or use a supported evidence format, then refresh. The original file is unchanged.",
      });
      return;
    }
    if (error instanceof NotebookExportPrivacyError) {
      // Name the two notes; the buttons below say what to do.
      const target = error.target ?? "";
      const message = error.code === "private-reference" && target
        ? `${basenameWithoutExtension(error.sourcePath)} links to private ${/\.(?!md$)[A-Za-z0-9]+$/i.test(target) ? "file" : "note"} ${/\.md$/i.test(target) ? basenameWithoutExtension(target) : basenameOf(target)}.`
        : error.message;
      setInlineStatus(this.statusEl, message, { error: true });
      setButtonDisabledReason(this.writeButton, true, "Review the restricted dependency before writing a public package.", this.statusEl);
      this.previewEl.empty();
      const actions = this.previewEl.createDiv({ cls: "molbio-notebook-detail-actions" });
      if (error.code === "private-reference" && error.target) {
        createActionButton(actions, {
          text: "Export without this link",
          onClick: () => {
            const key = `${normalizeExportPath(error.sourcePath).toLocaleLowerCase("en-US")}\0${error.target!.toLocaleLowerCase("en-US")}`;
            if (!this.omittedPrivateReferences.some((omission) => (
              `${normalizeExportPath(omission.sourcePath).toLocaleLowerCase("en-US")}\0${omission.target.toLocaleLowerCase("en-US")}` === key
            ))) {
              this.omittedPrivateReferences.push({ sourcePath: error.sourcePath, target: error.target! });
            }
            void this.refresh().then(() => {
              if (!this.modalOpen || document.activeElement !== document.body) return;
              const target = this.previewEl.querySelector<HTMLElement>("h5[tabindex], input:not(:disabled), button:not(:disabled), summary");
              target?.focus({ preventScroll: true });
            });
          },
        });
      }
      createActionButton(actions, {
        text: "Open the note at this line",
        onClick: () => void this.openPrivacyReferenceLine(error),
      });
      return;
    }
    if (error instanceof ExportPackageRootExcludedError) {
      setInlineStatus(this.statusEl, error.message, { error: true });
      setButtonDisabledReason(this.writeButton, true, "Enable Include private notes to export the selected root.", this.statusEl);
      notify.warn(error.message);
    } else {
      renderExportRefreshFailureUi(this.statusEl, this.previewEl, this.writeButton, error);
      // Keep unrelated failures generic in transient notices too. The modal
      // remains the durable surface for the actionable typed duplicate case.
      if (!(error instanceof NotebookExportDuplicateResearchObjectIdError)) {
        notify.warn(GENERIC_EXPORT_REFRESH_FAILURE);
      }
      return;
    }
    this.previewEl.empty();
    this.previewEl.createEl("p", {
      cls: "molbio-notebook-muted",
      text: `The selected root ${error.rootPath} is private. Enable Include private notes to continue with this root.`,
    });
  }

  private async openPrivacyReferenceLine(error: NotebookExportPrivacyError): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(error.sourcePath);
    if (!(file instanceof TFile)) {
      notify.warn(`Could not open ${error.sourcePath}; the note is no longer available.`);
      return;
    }
    try {
      const source = await this.app.vault.cachedRead(file);
      const line = findExportReferenceLine(source, error.target);
      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
      const editor = (leaf.view as { editor?: {
        setCursor(position: { line: number; ch: number }): void;
        scrollIntoView?(range: { from: { line: number; ch: number }; to: { line: number; ch: number } }, center?: boolean): void;
      } }).editor;
      if (editor) {
        editor.setCursor({ line, ch: 0 });
        editor.scrollIntoView?.({ from: { line, ch: 0 }, to: { line, ch: 0 } }, false);
      }
    } catch (openError) {
      notify.error(`Could not open ${error.sourcePath}`, openError);
    }
  }

  private async buildPlanSnapshot(
    rootPath?: string,
    requestedOptions?: ExportPackageSnapshotOptions,
    requestedGeneration?: number,
    signal?: AbortSignal,
    requestedOmissions?: readonly NotebookExportReferenceOmission[],
    requestedScope?: ExportPackageScopeState,
    requestedPrivacyDecisions: readonly NotebookExportPrivacyDecision[] = [],
    reviewedDatePublished?: string,
  ): Promise<ExportPackagePlanSnapshot | null> {
    if (signal) throwIfExportPackageCancelled(signal);
    // Capture UI options once per scan. A checkbox toggle starts a new
    // generation; this invocation must not combine its root policy with a
    // later option value while asynchronous vault reads are in flight.
    const options: ExportPackageSnapshotOptions = {
      includePrivate: requestedOptions?.includePrivate ?? this.includePrivate,
      pandocFriendly: requestedOptions?.pandocFriendly ?? this.pandocFriendly,
      includePlasmids: requestedOptions?.includePlasmids ?? this.includePlasmids,
      includeGenBank: requestedOptions?.includeGenBank ?? this.includeGenBank,
      includePrimers: requestedOptions?.includePrimers ?? this.includePrimers,
      includeStocks: requestedOptions?.includeStocks ?? this.includeStocks,
    };
    const generation = requestedGeneration ?? this.refreshGeneration.value;
    const vaultGeneration = this.vaultChangeGeneration;
    const omitPrivateReferences = [...(requestedOmissions ?? this.omittedPrivateReferences)];
    const scope = requestedScope ? cloneExportScope(requestedScope) : this.scopeSnapshot();
    const { includePrivate, pandocFriendly } = options;
    // Candidate discovery stays lightweight, but privacy is parsed from valid
    // YAML for every note so quoted and flow-map keys cannot evade the index.
    // Reachable notes still fail with strict diagnostics when their YAML is
    // malformed.
    const discoveryWarnings: NotebookExportPlanWarning[] = [];
    const knownPrivateReferences: NotebookExportPrivateReference[] = [];
    const knownPrivateArtifacts: NotebookExportPrivateArtifactReference[] = [];
    const discovery = await this.collectResearchNoteSnapshotsForOptions(
      rootPath,
      includePrivate,
      discoveryWarnings,
      signal,
      knownPrivateReferences,
      knownPrivateArtifacts,
      options,
      omitPrivateReferences,
      scope,
    );
    if (!discovery || discovery.notes.length === 0) return null;
    // A public note named after a private one gets a neutral package name
    // before its GenBank file is generated from it.
    const notes = applyNeutralNotebookExportNames(discovery.notes, includePrivate ? [] : knownPrivateReferences);
    // Source notes remain in the privacy snapshot, but only package members
    // contribute attachments and generated GenBank files. An unrelated note's
    // broken or unsupported attachment must not block this package.
    const packagePaths = includedSharePaths(notes, discovery.rootPaths, scope, includePrivate);
    const packageNotes = notes.filter(note => packagePaths.has(normalizeExportPath(note.path).toLocaleLowerCase("en-US")));
    this.assertVaultGenerationUnchanged(vaultGeneration);
    const generatedGenBankFiles = generatePlasmidGenBankFacts(
      packageNotes,
      options,
      discoveryWarnings,
      this.app.vault.getFiles().map((file) => normalizeExportPath(file.path)),
      omitPrivateReferences,
      notebookExportLinkpathResolver(this.app.metadataCache),
    );
    const root = discovery.rootPaths[0];
    if (!root) return null;
    const baseResolveLinkpath = createNotebookExportLinkpathResolver(
      this.app.vault.getMarkdownFiles().map((file) => file.path),
      notebookExportLinkpathResolver(this.app.metadataCache),
    );
    const resolverCalls: Array<{ sourcePath: string; target: string; path?: string }> = [];
    let recordResolverCalls = true;
    const resolveLinkpath: NotebookExportLinkpathResolver | undefined = baseResolveLinkpath
      ? (target, sourcePath) => {
          const path = baseResolveLinkpath(target, sourcePath);
          if (recordResolverCalls) resolverCalls.push({ sourcePath, target, path });
          return path;
        }
      : undefined;
    const embeddedArtifactPaths = this.collectEmbeddedArtifactReferences(packageNotes, discoveryWarnings, resolveLinkpath);
    const embeddedArtifactOmissions = new Map<string, string>();
    // Resolve the root before scanning linked bytes. A private selected root
    // must fail closed immediately, rather than reading its artifacts and
    // only later discovering that the export cannot include that root.
    const collectedFiles = await this.collectArtifactFiles(
      packageNotes,
      includePrivate,
      signal,
      knownPrivateArtifacts,
      embeddedArtifactPaths,
      embeddedArtifactOmissions,
      knownPrivateReferences,
    );
    const files = [...collectedFiles, ...generatedGenBankFiles];
    if (signal) throwIfExportPackageCancelled(signal);
    this.assertVaultGenerationUnchanged(vaultGeneration);
    // Hold the exact scan inputs so a later write can preserve the previewed
    // root note while still rebuilding from a fresh vault scan.
    const datePublished = reviewedDatePublished ?? new Date().toISOString();
    // RO-Crate also defaults a missing creation date to the current time.
    // Bind that generated fallback to the same reviewed instant.
    for (const note of notes) {
      if (!note.object.createdAt) note.object = { ...note.object, createdAt: datePublished };
    }
    const inputs = {
      root,
      rootPaths: discovery.rootPaths,
      rootTitle: discovery.rootTitle,
      scope,
      optionalCandidates: discovery.optionalCandidates,
      availableTags: discovery.availableTags,
      publicSequenceSources: discovery.publicSequenceSources,
      notes,
      files,
      knownPrivateReferences,
      knownPrivateArtifacts,
      resolverResults: resolverCalls,
      resolveLinkpath,
      datePublished,
      includePrivate,
      pandocFriendly,
      includePlasmids: options.includePlasmids,
      includeGenBank: options.includeGenBank,
      includePrimers: options.includePrimers,
      includeStocks: options.includeStocks,
      generation,
      vaultGeneration,
      omitPrivateReferences,
      discoveryWarnings: [...discoveryWarnings],
      embeddedArtifactPaths,
      embeddedArtifactOmissions,
      untypedRecords: discovery.untypedRecords,
    };
    const plan = await buildNotebookExportPlanAsync({
      root,
      notes,
      files,
      knownPrivateReferences,
      knownPrivateArtifacts,
      omitPrivateReferences,
      resolveLinkpath,
      additionalRoots: discovery.rootPaths.slice(1),
      excludedNotePaths: scope.excludedNotePaths,
      optionalRootPaths: scope.optionalPaths,
      includeReverseOperationReports: false,
      deferPlainTextPrivacyReview: true,
      privacyDecisions: requestedPrivacyDecisions,
      baseId: "./",
      datePublished,
      // Forward the explicit "include private notes" toggle
      // so the pure plan-builder can drop confidential notes/artifacts.
      includePrivate,
      // Stamp the SoftwareApplication entity with the actual
      // plugin version so the emitted RO-Crate has real provenance.
      pluginVersion: this.pluginVersion,
    }, {
      yieldToMainThread: async () => {
        if (signal) throwIfExportPackageCancelled(signal);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (signal) throwIfExportPackageCancelled(signal);
      },
    });
    // Body fences only explain an exclusion. They never make a note eligible
    // for sharing; only explicitly confirmed frontmatter can do that.
    const outsidePackage = new Set(plan.linkedNotesOutsidePackage ?? []);
    inputs.optionalCandidates = inputs.optionalCandidates.filter(candidate => !packagePaths.has(normalizeExportPath(candidate.path).toLocaleLowerCase("en-US"))
      || scope.optionalPaths.some(path => normalizeExportPath(path).toLocaleLowerCase("en-US") === normalizeExportPath(candidate.path).toLocaleLowerCase("en-US")));
    inputs.untypedRecords = inputs.untypedRecords.filter((record) => outsidePackage.has(record.path));
    // Keep the selected title after privacy projection for every package surface.
    if (scope.mode === "active-note") inputs.rootTitle = plan.root.title;
    this.settleArtifactOmissions(plan, inputs);
    // Use the exact public-copy bytes for Pandoc references as well, so a
    // selected link omission or privacy redaction cannot be reintroduced.
    const noteContents = pandocFriendly
      ? Object.fromEntries(plan.manifestEntries
          .filter((entry) => (entry.kind === "research-object" || entry.kind === "operation-report") && entry.sourcePath)
          .map((entry) => [entry.sourcePath!, entry.content ?? ""]))
      : {};
    recordResolverCalls = false;
    this.assertVaultGenerationUnchanged(vaultGeneration);
    this.activeExportPaths = new Set(plan.manifestEntries
      .filter((entry) => entry.sourcePath)
      .map((entry) => normalizeExportPath(entry.sourcePath!).toLocaleLowerCase("en-US")));
    this.activePrivacyReferencePaths = new Set([
      ...knownPrivateReferences.map((reference) => normalizeExportPath(reference.path)),
      ...knownPrivateArtifacts.map((artifact) => normalizeExportPath(artifact.ownerPath)),
    ].filter(Boolean).map((path) => path.toLocaleLowerCase("en-US")));
    return { plan, noteContents, inputs };
  }

  private startVaultChangeTracking(): void {
    if (this.vaultEventRefs.length > 0 || this.metadataChangedEventRef) return;
    const vault = this.app.vault as typeof this.app.vault & {
      on?: (name: string, callback: (file: TAbstractFile, oldPath?: string) => void) => EventRef;
      offref?: (ref: EventRef) => void;
    };
    const bump = (file: TAbstractFile | null | undefined, oldPath?: string): void => {
      const paths = [file?.path, oldPath].filter((path): path is string => Boolean(path));
      let relevant = false;
      for (const path of paths) {
        if (!isShareableArtifactSource(path)) continue;
        const key = normalizeExportPath(path);
        if (/\.(?:md|markdown|mdown)$/i.test(path)) {
          this.queueVaultMarkdownClassification(file, path, key);
          continue;
        }
        const observedPrivate = this.observedPrivacyState.get(key);
        let privacyChanged = false;
        const cache = file instanceof TFile && file.path === path
          ? (this.app.metadataCache as typeof this.app.metadataCache & {
              getFileCache?: (candidate: TFile) => { frontmatter?: Record<string, unknown> } | null;
            }).getFileCache?.(file)
          : undefined;
        if (cache) {
          const currentPrivate = isResearchFrontmatterPrivate(cache.frontmatter);
          privacyChanged = observedPrivate !== undefined
            ? observedPrivate !== currentPrivate
            : currentPrivate;
          if (privacyChanged) this.lastObservedPrivacyChange = { path: key, isPrivate: currentPrivate };
          this.observedPrivacyState.set(key, currentPrivate);
        }
        if (isRelevantExportPathChange(
          key,
          this.activeExportPaths,
          this.activePrivacyReferencePaths,
          privacyChanged,
        )) relevant = true;
        this.exportNoteFacts.delete(key);
      }
      if (relevant) this.vaultChangeGeneration += 1;
    };
    if (typeof vault.on === "function") {
      this.vaultEventRefs.push(vault.on("create", (file) => bump(file)));
      this.vaultEventRefs.push(vault.on("modify", (file) => bump(file)));
      this.vaultEventRefs.push(vault.on("delete", (file) => bump(file)));
      this.vaultEventRefs.push(vault.on("rename", (file, oldPath) => bump(file, oldPath)));
    }
    const metadataCache = this.app.metadataCache as typeof this.app.metadataCache & {
      on?: (name: string, callback: (file: TFile) => void) => EventRef;
    };
    if (typeof metadataCache.on === "function") {
      this.metadataChangedEventRef = metadataCache.on("changed", (file) => bump(file));
    }
  }

  private queueVaultMarkdownClassification(
    file: TAbstractFile | null | undefined,
    path: string,
    key: string,
  ): void {
    this.vaultMutationSequence += 1;
    const pending = this.classifyVaultMarkdownMutation(file, path, key);
    this.pendingVaultPrivacyChecks.add(pending);
    void pending.then(
      () => this.pendingVaultPrivacyChecks.delete(pending),
      () => this.pendingVaultPrivacyChecks.delete(pending),
    );
  }

  private async classifyVaultMarkdownMutation(
    file: TAbstractFile | null | undefined,
    path: string,
    key: string,
  ): Promise<void> {
    const observedPrivate = this.observedPrivacyState.get(key);
    let currentPrivate = false;
    let privateArtifactFlag = false;
    let membershipMayChange = false;
    let classificationFailed = false;
    const current = this.app.vault.getAbstractFileByPath(path);
    if (current instanceof TFile && file instanceof TFile && file.path === path) {
      try {
        const bytes = await this.app.vault.readBinary(current);
        const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
        const parsed = parseSourceFrontmatter(source);
        const lightweight = extractLightweightExportFrontmatter(source);
        const projectPath = this.lastPlanInputs?.scope.projectEntriesFor;
        if (projectPath && parsed.frontmatter?.project) {
          membershipMayChange = sourceEntryProjectPaths(this.app, entryScope(this.app), current, parsed.frontmatter).includes(projectPath);
        }
        privateArtifactFlag = flaggedPrivateArtifactReferences(parsed.frontmatter ?? lightweight ?? {}, path).length > 0;
        currentPrivate = isResearchFrontmatterPrivate(parsed.frontmatter)
          || isResearchFrontmatterPrivate(lightweight);
        classificationFailed = parsed.present && parsed.frontmatter == null;
      } catch {
        classificationFailed = true;
      }
    }
    const privacyChanged = observedPrivate !== undefined
      ? observedPrivate !== currentPrivate
      : currentPrivate;
    if (privacyChanged) this.lastObservedPrivacyChange = { path: key, isPrivate: currentPrivate };
    if (current instanceof TFile) this.observedPrivacyState.set(key, currentPrivate);
    else this.observedPrivacyState.delete(key);
    this.exportNoteFacts.delete(key);
    if (classificationFailed || privateArtifactFlag || membershipMayChange || isRelevantExportPathChange(
      key,
      this.activeExportPaths,
      this.activePrivacyReferencePaths,
      privacyChanged,
    )) {
      this.vaultChangeGeneration += 1;
    }
  }

  private async waitForVaultPrivacyClassifications(): Promise<void> {
    while (true) {
      const sequence = this.vaultMutationSequence;
      const pending = [...this.pendingVaultPrivacyChecks];
      if (pending.length > 0) await Promise.all(pending);
      if (sequence === this.vaultMutationSequence && this.pendingVaultPrivacyChecks.size === 0) return;
    }
  }

  /** Observe the write before it starts: metadata notifications can outlive
   * vault.process(), even when its queued privacy reads have already drained. */
  private async settleRecordTyping(paths: readonly string[], write: () => Promise<void>): Promise<void> {
    const cache = this.app.metadataCache;
    const vault = this.app.vault;
    // Non-live adapters without metadata events have no later cache work.
    if (typeof cache.on !== "function" || typeof vault.on !== "function") {
      await write();
      await this.waitForVaultPrivacyClassifications();
      return;
    }
    const controller = new AbortController();
    this.recordTypingSettleAbortController = controller;
    const assertOpen = (): void => {
      if (controller.signal.aborted) throw new NotebookExportPrivacySnapshotChangedError();
    };
    const touched = new Set(paths.map(normalizeExportPath));
    const modified = new Map<string, number>();
    const metadataRevisions = new Map<string, string>();
    let sequence = 0;
    let resolved = -1;
    let check = (): void => {};
    const modifyRef = vault.on("modify", (file) => {
      const path = normalizeExportPath(file.path);
      if (!touched.has(path)) return;
      modified.set(path, ++sequence);
      check();
    });
    const changedRef = cache.on("changed", (file, source) => {
      const path = normalizeExportPath(file.path);
      if (!touched.has(path)) return;
      metadataRevisions.set(path, sha256HexFromBytes(new TextEncoder().encode(source)));
      check();
    });
    const resolvedRef = cache.on("resolved", () => {
      resolved = ++sequence;
      check();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectWait: ((reason: Error) => void) | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      vault.offref(modifyRef);
      cache.offref(changedRef);
      cache.offref(resolvedRef);
    };
    const abort = (): void => {
      cleanup();
      rejectWait?.(new NotebookExportPrivacySnapshotChangedError());
    };
    controller.signal.addEventListener("abort", abort, { once: true });
    try {
      await write();
      assertOpen();
      const expected = new Map<string, string>();
      for (const path of touched) {
        const file = vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) throw new NotebookExportPrivacySnapshotChangedError();
        expected.set(path, sha256HexFromBytes(await vault.readBinary(file)));
        assertOpen();
      }
      await new Promise<void>((resolve, reject) => {
        rejectWait = reject;
        // No retries: missing/unfinished cache work refuses the preview.
        timer = setTimeout(() => reject(new NotebookExportPrivacySnapshotChangedError()), 5000);
        check = () => {
          if (quietTimer !== undefined) clearTimeout(quietTimer);
          if ([...expected].every(([path, revision]) => {
            const file = vault.getAbstractFileByPath(path);
            // Obsidian does not index all file types, and Markdown can also
            // remain outside cache coverage. Its bytes are authoritative.
            const uncovered = file instanceof TFile && (!/\.md$/i.test(path) || cache.getFileCache(file) == null);
            return uncovered || (modified.has(path)
              && (metadataRevisions.get(path) === revision || resolved > modified.get(path)!));
          })) {
            // Obsidian can echo its own write through the filesystem watcher
            // after changed/resolved. Settle that burst before starting the
            // scan, still within the deadline and without retrying a scan.
            quietTimer = setTimeout(resolve, 250);
          }
        };
        check();
      });
      // The changed listener above and the normal tracking listener run in the
      // same event dispatch. Drain their classifications before capturing the
      // generation for the one fresh scan; keep its safety checks unchanged.
      assertOpen();
      for (const [path, revision] of expected) {
        const file = vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || sha256HexFromBytes(await vault.readBinary(file)) !== revision) {
          throw new NotebookExportPrivacySnapshotChangedError();
        }
        assertOpen();
      }
      await this.waitForVaultPrivacyClassifications();
      assertOpen();
    } finally {
      cleanup();
      controller.signal.removeEventListener("abort", abort);
      if (this.recordTypingSettleAbortController === controller) this.recordTypingSettleAbortController = null;
    }
  }

  private stopVaultChangeTracking(): void {
    const vault = this.app.vault as typeof this.app.vault & { offref?: (ref: EventRef) => void };
    for (const ref of this.vaultEventRefs.splice(0)) vault.offref?.(ref);
    if (this.metadataChangedEventRef) {
      const metadataCache = this.app.metadataCache as typeof this.app.metadataCache & { offref?: (ref: EventRef) => void };
      metadataCache.offref?.(this.metadataChangedEventRef);
      this.metadataChangedEventRef = null;
    }
  }

  private assertVaultGenerationUnchanged(expected: number): void {
    if (this.vaultChangeGeneration !== expected) {
      throw new NotebookExportPrivacySnapshotChangedError();
    }
  }

  private async collectResearchNoteSnapshotsForOptions(
    requestedRootPath?: string,
    includePrivate = this.includePrivate,
    discoveryWarnings: NotebookExportPlanWarning[] = [],
    signal?: AbortSignal,
    knownPrivateReferences: NotebookExportPrivateReference[] = [],
    knownPrivateArtifacts: NotebookExportPrivateArtifactReference[] = [],
    options: ExportPackageSnapshotOptions = {
      includePrivate,
      pandocFriendly: this.pandocFriendly,
      includePlasmids: this.includePlasmids,
      includeGenBank: this.includeGenBank,
      includePrimers: this.includePrimers,
      includeStocks: this.includeStocks,
    },
    omitPrivateReferences: NotebookExportReferenceOmission[] = this.omittedPrivateReferences,
    scope: ExportPackageScopeState = this.scopeSnapshot(),
  ): Promise<ExportResearchDiscoverySnapshot | null> {
    const files = this.app.vault.getMarkdownFiles()
      .filter((file) => !isManagedExportPath(file.path));
    const vaultFiles = this.app.vault.getFiles().filter((file) => isShareableArtifactSource(file.path));
    const embedResolver = notebookExportLinkpathResolver(this.app.metadataCache);
    const filesByPath = new Map(files.map((file) => [normalizeExportPath(file.path), file]));
    const scannedByPath = new Map<string, ScannedExportNote>();
    const candidates: ExportNoteCandidate[] = [];

    // Read each note once per snapshot. The inexpensive candidate extractor
    // remains independent from the YAML-aware privacy fact used for all notes.
    for (const file of files) {
      if (signal) throwIfExportPackageCancelled(signal);
      // The agent ledger is never a package member, and its text is no
      // evidence: it keeps private bases as length and sha256 only. Keep its
      // path as a private name without reading megabytes of history.
      if (isAgentLedgerPath(file.path, "ledger")) {
        knownPrivateReferences.push({ path: file.path, privateText: "" });
        this.observedPrivacyState.set(normalizeExportPath(file.path), true);
        continue;
      }
      const bytes = await this.app.vault.readBinary(file);
      if (signal) throwIfExportPackageCancelled(signal);
      const facts = this.readExportNoteFacts(file, bytes);
      const content = facts.content;
      const frontmatter = facts.lightweightFrontmatter;
      scannedByPath.set(normalizeExportPath(file.path), { file, bytes, facts });
      if (facts.private) {
        const privateFrontmatter = facts.frontmatter ?? frontmatter ?? {};
        knownPrivateReferences.push({
          path: file.path,
          id: readMolBioId(privateFrontmatter) ?? undefined,
          title: asString(privateFrontmatter.title) ?? asString(privateFrontmatter.name),
          aliases: stringList(privateFrontmatter.aliases),
          privateText: content,
        });
        knownPrivateArtifacts.push(...privateArtifactReferences(privateFrontmatter, file.path));
        knownPrivateArtifacts.push(...privateEmbeddedArtifactReferences(file.path, content, embedResolver, vaultFiles));
      } else {
        knownPrivateArtifacts.push(...flaggedPrivateArtifactReferences(facts.frontmatter ?? frontmatter ?? {}, file.path));
      }
      if (facts.candidate) candidates.push(facts.candidate);
    }
    candidates.sort((left, right) => normalizeExportPath(left.path).localeCompare(normalizeExportPath(right.path)));
    const candidateByPath = new Map(candidates.map((candidate) => [normalizeExportPath(candidate.path).toLocaleLowerCase("en-US"), candidate]));

    const activePath = requestedRootPath ?? this.sourcePath ?? this.app.workspace.getActiveFile()?.path;
    const rootCandidates = candidates.filter((candidate) => candidate.category === "research"
      || candidate.category === "operation-report"
      || candidate.category === "plasmid");
    const rootByPath = new Map(rootCandidates.map((candidate) => [normalizeExportPath(candidate.path).toLocaleLowerCase("en-US"), candidate]));
    let selectedRoots: ExportNoteCandidate[] = [];
    if (scope.mode === "active-note") {
      const resolution = resolveExportRootPath(
        rootCandidates.map((note) => ({ path: note.path, private: note.private === true })),
        activePath,
        includePrivate,
      );
      if (resolution.state === "excluded") throw new ExportPackageRootExcludedError(resolution.path);
      if (resolution.state === "none") return null;
      const candidate = rootByPath.get(normalizeExportPath(resolution.path).toLocaleLowerCase("en-US"));
      if (requestedRootPath && !candidate) {
        throw new Error("The selected entry is no longer available. Refresh the export preview.");
      }
      if (candidate) selectedRoots = [candidate];
    } else if (scope.mode === "library-selection") {
      selectedRoots = scope.librarySelectionPaths.map((path) => {
        const candidate = rootByPath.get(normalizeExportPath(path).toLocaleLowerCase("en-US"));
        if (!candidate) throw new Error(`Selected Library note is no longer available: ${path}. Refresh the Library selection.`);
        return candidate;
      });
    } else if (scope.tag.trim()) {
      const wantedTag = normalizeExportTag(scope.tag);
      selectedRoots = rootCandidates.filter((candidate) => candidate.tags.some((tag) => normalizeExportTag(tag) === wantedTag));
    }
    for (const candidate of selectedRoots) {
      if (!includePrivate && candidate.private) throw new ExportPackageRootExcludedError(candidate.path);
    }
    if (selectedRoots.length === 0) return null;
    const projectPath = selectedRoots[0].path;
    const projectEntryPaths = new Set<string>();
    if (scope.mode === "active-note" && scope.projectEntriesFor === projectPath
      && isProjectFrontmatter(scannedByPath.get(projectPath)?.facts.sourceFrontmatter)) {
      const inScope = entryScope(this.app);
      for (const { file, facts } of scannedByPath.values()) {
        if (!this.isShareProjectMember(file, facts, projectPath, inScope, includePrivate, options.includePrimers)) continue;
        projectEntryPaths.add(file.path);
        if (!facts.candidate) {
          const candidate: ExportNoteCandidate = {
            path: file.path, private: facts.private, category: "research", operationReport: false,
            id: readMolBioId(facts.frontmatter) ?? undefined, title: asString(facts.frontmatter?.title), tags: [],
          };
          candidates.push(candidate);
          candidateByPath.set(normalizeExportPath(file.path).toLocaleLowerCase("en-US"), candidate);
        }
      }
      scope.projectEntryPaths = [...projectEntryPaths].sort();
    }
    const excludedPaths = new Set(scope.excludedNotePaths?.map(path => normalizeExportPath(path).toLocaleLowerCase("en-US")));
    const selectedProjectEntries = [...projectEntryPaths].filter(path => !excludedPaths.has(normalizeExportPath(path).toLocaleLowerCase("en-US")));
    const candidateResolver = buildExportCandidateResolver(candidates);
    const optionalRoots = scope.optionalPaths.flatMap((path) => {
      const candidate = candidateByPath.get(normalizeExportPath(path).toLocaleLowerCase("en-US"));
      return candidate && !selectedRoots.some((root) => normalizeExportPath(root.path) === normalizeExportPath(candidate.path)) ? [candidate] : [];
    });
    scope.optionalPaths = optionalRoots.map((candidate) => candidate.path);
    const rootPaths = [...new Set([...selectedRoots, ...optionalRoots].map((candidate) => candidate.path))];
    if (rootPaths.length === 0) return null;
    scope.rootPaths = selectedRoots.map((candidate) => candidate.path);
    const rootPath = rootPaths[0];
    const resolveCandidateLinkpath = createNotebookExportLinkpathResolver(
      files.map(file => file.path),
      notebookExportLinkpathResolver(this.app.metadataCache),
    );
    const resolveCandidate = (target: string | undefined, sourcePath: string): ExportNoteCandidate | undefined => {
      const linkpath = notebookExportLinkpath(target ?? "");
      if (!linkpath) return undefined;
      const destination = resolveCandidateLinkpath(linkpath, sourcePath);
      if (destination) return candidateByPath.get(normalizeExportPath(destination).toLocaleLowerCase("en-US"));
      const resolved = resolveExportCandidateReference(candidateResolver, linkpath);
      if (resolved.state === "ambiguous-id" || resolved.state === "ambiguous-alias") {
        // As in the plan: a private copy that kept the ID means the shared note.
        const shared = resolved.candidates.filter((candidate) => !candidate.private);
        if (!includePrivate && shared.length === 1) return shared[0];
        throw new NotebookExportDuplicateResearchObjectIdError(
          target ?? "",
          resolved.candidates.map((candidate) => candidate.path),
        );
      }
      return resolved.state === "resolved" ? resolved.candidate : undefined;
    };

    const primerSelectorsByPath = new Map<string, PrimerSelectorReference[]>();
    const queue: Array<{ path: string; relationshipToEntry?: "linked" | "derived-from"; lineageDepth: number }> = rootPaths.map((path) => ({ path, lineageDepth: 0 }));
    const queued = new Set<string>(rootPaths.map((path) => normalizeExportPath(path)));
    const snapshots: NotebookExportNoteFact[] = [];
    const stockNotes: Array<{ snapshot: NotebookExportNoteFact; item: InventoryItem }> = [];
    const primerLibraries: Array<{ snapshot: NotebookExportNoteFact; records: Array<LibraryPrimer & { id: string }> }> = [];
    const primerSelections: Array<(includedPaths: ReadonlySet<string>) => void> = [];
    while (queue.length > 0) {
      const queuedNote = queue.shift()!;
      const path = queuedNote.path;
      const file = filesByPath.get(normalizeExportPath(path));
      if (!file) {
        if (path === rootPath) throw new Error("Previewed research-object note is no longer available. Refresh the package preview before writing.");
        continue;
      }
      const scanned = scannedByPath.get(normalizeExportPath(path));
      if (!scanned) continue;
      const { bytes, facts } = scanned;
      let content = facts.content;
      const frontmatter = facts.frontmatter
        ?? (facts.frontmatterPresent ? parseCapturedFrontmatter(content, file.path) : undefined);
      const candidate = candidateByPath.get(normalizeExportPath(file.path).toLocaleLowerCase("en-US"));
      const primerRelationKeys: readonly string[] = candidate?.category === "primer-library" ? [] : PRIMER_KEYS;
      const object = researchObjectFromFrontmatter(file, frontmatter, projectEntryPaths.has(file.path) && candidate?.category === "research")
        ?? supplementalResearchObjectFromFrontmatter(file, frontmatter, candidate);
      if (!object) {
        if (path === rootPath) throw new Error(`Root research object was not found: ${file.path}`);
        continue;
      }
      const operationReport = operationReportFromFrontmatter(frontmatter);
      if (candidate?.category === "primer-library") {
        if (options.includePrimers) {
          primerSelections.push((includedPaths) => {
            const selectors = (primerSelectorsByPath.get(normalizeExportPath(file.path)) ?? [])
              .filter(item => includedPaths.has(normalizeExportPath(item.sourcePath).toLocaleLowerCase("en-US")));
            if (rootPaths.includes(file.path)) selectors.push({ selector: "", sourcePath: file.path });
            const records = selectedPrimerRecords(
              frontmatter,
              selectors,
              includePrivate,
              file.path,
              knownPrivateReferences,
              omitPrivateReferences,
            );
            if (records.length > 0) object.exportMetadata = {
              objectType: "primer-library",
              relationshipToEntry: queuedNote.relationshipToEntry ?? "linked",
              primerRecords: records,
            };
            const projected = serializePrimerLibraryNote(records);
            const sourceChecksum = facts.revision;
            content = projected;
            // The original note revision remains the write fence; only the
            // package copy is narrowed to records in the selected relationship.
            const publicBytes = new TextEncoder().encode(projected);
            const snapshot: NotebookExportNoteFact = {
              path: file.path,
              object,
              exists: true,
              private: facts.private || isResearchFrontmatterPrivate(frontmatter),
              aliases: stringList(frontmatter?.aliases),
              content,
              bytes: publicBytes,
              publicCopySourceChecksum: sourceChecksum,
              checksum: sourceChecksum,
              revision: `sha256:${sourceChecksum}`,
            };
            snapshots.push(snapshot);
            primerLibraries.push({ snapshot, records });
          });
        }
        continue;
      }
      if (candidate?.category === "stock") {
        // Read through the inventory's validator so the recipient gets the
        // same actionable record, never a location-only or repaired stock.
        let item: InventoryItem | undefined;
        try {
          item = parseInventoryItemMarkdown(content, file.path);
          if (!["createdAt", "created_at", "created"].some((key) => frontmatter?.[key] !== undefined)) item.createdAt = 0;
        } catch { /* Invalid public stock is refused below; private stock stays withheld. */ }
        if (!item || !validateInventoryItem(item).ok) {
          if (facts.private && !includePrivate) continue;
          throw new Error("A selected stock has invalid inventory fields; fix it in Inventory before sharing.");
        }
        object.exportMetadata = {
          objectType: "stock",
          relationshipToEntry: queuedNote.relationshipToEntry ?? "linked",
          location: item.location,
        };
        object.id = item.id;
        object.links = [];
        object.artifacts = [];
        const sourceChecksum = facts.revision;
        const snapshot: NotebookExportNoteFact = {
          path: file.path,
          object,
          exists: true,
          private: facts.private || isResearchFrontmatterPrivate(frontmatter),
          aliases: [],
          publicCopySourceChecksum: sourceChecksum,
          checksum: sourceChecksum,
          revision: `sha256:${sourceChecksum}`,
        };
        snapshots.push(snapshot);
        stockNotes.push({ snapshot, item });
        continue;
      }
      if (candidate?.category === "plasmid") {
        object.exportMetadata = {
          ...(object.exportMetadata ?? {}),
          objectType: "plasmid",
          relationshipToEntry: queuedNote.relationshipToEntry,
        };
      } else if (candidate?.category === "primer") {
        const record = primerRecordFromNote(frontmatter, content, file.path);
        object.exportMetadata = {
          objectType: "primer",
          relationshipToEntry: queuedNote.relationshipToEntry ?? "linked",
          primerRecords: record ? [record] : [],
        };
      } else if (queuedNote.relationshipToEntry) {
        object.exportMetadata = {
          ...(object.exportMetadata ?? {}),
          objectType: candidate?.category ?? object.kind,
          relationshipToEntry: queuedNote.relationshipToEntry,
        };
      }
      const checksum = facts.revision;
      const snapshot: NotebookExportNoteFact = {
        path: file.path,
        object,
        notebookKind: operationReport ? "operation-report" : undefined,
        operationReport,
        exists: true,
        private: facts.private || isResearchFrontmatterPrivate(frontmatter),
        aliases: stringList(frontmatter?.aliases),
        content,
        bytes,
        frontmatter: facts.frontmatter,
        frontmatterPresent: facts.frontmatterPresent,
        frontmatterRevision: `sha256:${facts.revision}`,
        checksum,
        revision: `sha256:${checksum}`,
      };
      if (!includePrivate && snapshot.private && path === rootPath) {
        throw new ExportPackageRootExcludedError(snapshot.path);
      }
      // Keep excluded private snapshots in the reachable closure. The planner
      // will omit them when includePrivate is false, but artifact collection
      // must still see their edges so a shared file cannot become public merely
      // because the private child was filtered out before the privacy index.
      snapshots.push(snapshot);
      const enqueue = (
        target: string | undefined,
        relationshipToEntry: "linked" | "derived-from" = "linked",
        lineageDepth = 0,
      ): void => {
        const resolved = resolveCandidate(target, snapshot.path);
        if (!resolved || !isCandidateEnabled(resolved, options)) return;
        const key = normalizeExportPath(resolved.path);
        if (!queued.has(key)) {
          queued.add(key);
          queue.push({ path: resolved.path, relationshipToEntry, lineageDepth });
        }
      };
      // Keep discovery and privacy evidence wider than package membership:
      // dropping a part must never expand the public-sequence whitelist or
      // forget that a private note owns an attachment.
      const rawLinks = [
        ...(object.links ?? []).map((link) => ({ target: link.target, relation: link.relation })),
        ...(snapshot.path === projectPath ? selectedProjectEntries.map(target => ({ target, relation: "has-part" })) : []),
        ...alignmentInputNoteLinks(facts.content).filter(link => resolveCandidate(link.target, snapshot.path)),
        ...noteLinkTargetsOutsideFences(facts.content).map((target) => ({ target, relation: "linked" })),
        ...frontmatterRelationTargets(frontmatter, [
          "protocol",
          ...PLASMID_LINK_KEYS,
          ...primerRelationKeys,
          ...STOCK_KEYS,
          ...OP_INPUT_KEYS,
          ...ENTRY_PART_KEYS,
          ...OUTPUT_PART_KEYS,
          ...CHILD_LEVEL_KEYS,
          "source-notes", "molbio-source-notes",
        ])
          .map(({ target, relation }) => ({ target, relation })),
      ];
      const filteredLinks: ResearchObjectLink[] = [];
      for (const link of rawLinks) {
        const targetCandidate = resolveCandidate(link.target, snapshot.path);
        if (!targetCandidate && options.includePrimers) {
          const libraries = candidates.filter((candidate) => candidate.category === "primer-library"
            && primerLibraryContainsReference(scannedByPath.get(normalizeExportPath(candidate.path))?.facts, link.target));
          if (libraries.length === 1) {
            const library = libraries[0];
            const libraryKey = normalizeExportPath(library.path);
            const selectors = primerSelectorsByPath.get(libraryKey) ?? [];
            selectors.push({ selector: link.target, sourcePath: snapshot.path });
            primerSelectorsByPath.set(libraryKey, selectors);
            if (!queued.has(libraryKey)) {
              queued.add(libraryKey);
              queue.push({ path: library.path, relationshipToEntry: "linked", lineageDepth: 0 });
            }
            filteredLinks.push({ relation: "uses-primer", target: library.path });
            continue;
          }
        }
        if (targetCandidate?.category === "primer-library") {
          if (options.includePrimers) {
            const selectors = primerSelectorsByPath.get(normalizeExportPath(targetCandidate.path)) ?? [];
            if (notebookExportLinkInclusion(snapshot.object, link.relation, { isRoot: rootPaths.includes(snapshot.path), targetKind: "material" })) {
              selectors.push({ selector: primerSelectorFromLink(link.target), sourcePath: snapshot.path });
            }
            primerSelectorsByPath.set(normalizeExportPath(targetCandidate.path), selectors);
            const libraryKey = normalizeExportPath(targetCandidate.path);
            if (!queued.has(libraryKey)) {
              queued.add(libraryKey);
              queue.push({ path: targetCandidate.path, relationshipToEntry: "linked", lineageDepth: 0 });
            }
            filteredLinks.push({ relation: link.relation, target: targetCandidate.path });
          }
          continue;
        }
        if (targetCandidate && !isCandidateEnabled(targetCandidate, options)) continue;
        if (targetCandidate) {
          const isParent = link.relation.trim().toLocaleLowerCase("en-US") === "derived-from"
            && candidate?.category === "plasmid";
          const relation = isParent ? "derived-from" : "linked";
          const nextDepth = isParent ? queuedNote.lineageDepth + 1 : 0;
          enqueue(targetCandidate.path, relation, nextDepth);
          filteredLinks.push({ relation: link.relation, target: targetCandidate.path });
        } else if (link.target) {
          filteredLinks.push({ relation: link.relation, target: link.target });
        }
      }
      object.links = dedupeResearchLinks(filteredLinks);
    }
    // Collect every selector before narrowing libraries or checking privacy.
    const includedSources = includedSharePaths(snapshots, rootPaths, scope, includePrivate);
    primerSelections.forEach(select => select(includedSources));
    // Template references follow the selected package scope. Do this after
    // traversal so a library encountered before its template keeps the link.
    const selectedNotes = snapshots.filter(note => includedSources.has(normalizeExportPath(note.path).toLocaleLowerCase("en-US")));
    const sharedTemplates = new Map(selectedNotes
      .map((note) => [normalizeExportPath(note.path).toLocaleLowerCase("en-US"), note]));
    for (const { snapshot, item } of stockNotes) {
      if (snapshot.private && !includePrivate) continue;
      if (item.plasmidPath) {
        const candidate = resolveCandidate(item.plasmidPath, snapshot.path);
        const template = candidate?.category === "plasmid"
          && sharedTemplates.get(normalizeExportPath(candidate.path).toLocaleLowerCase("en-US"));
        if (template) {
          item.plasmidPath = template.path;
          snapshot.object.links = [{ relation: "plasmid", target: template.path }];
        } else {
          delete item.plasmidPath;
          discoveryWarnings.push({
            code: "stock-plasmid-withheld",
            message: "A stock plasmid link was withheld because the plasmid is not included in this package.",
          });
        }
      }
      snapshot.content = serializeStockNote(item);
      snapshot.bytes = new TextEncoder().encode(snapshot.content);
    }
    assertUniqueResearchObjectIds(snapshots);
    const reachedPaths = new Set(snapshots.map((note) => normalizeExportPath(note.path).toLocaleLowerCase("en-US")));
    const publicSequenceNotes = [...scannedByPath.values()]
      .filter((scanned) => !scanned.facts.private)
      .filter((scanned) => !reachedPaths.has(normalizeExportPath(scanned.file.path).toLocaleLowerCase("en-US")))
      .map((scanned) => ({ path: scanned.file.path, content: scanned.facts.content }));
    const publicSequenceWhitelist = await buildNotebookExportPublicSequenceWhitelistAsync(
      BUILT_IN_PUBLIC_SEQUENCE_CORPUS,
      publicSequenceNotes,
      knownPrivateReferences.flatMap((reference) => reference.privateText ? [reference.privateText] : []),
      {
        yieldEvery: 4,
        yieldToMainThread: async () => {
          if (signal) throwIfExportPackageCancelled(signal);
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (signal) throwIfExportPackageCancelled(signal);
        },
      },
    );
    // Shared notes left out of this package still carry their IDs.
    const publicIds = new Set([...snapshots.map((note) => !note.private && note.object.id), ...candidates.map((candidate) => !candidate.private && candidate.id)]
      .filter((id): id is string => !!id));
    for (const reference of knownPrivateReferences) {
      reference.publicSequenceWhitelist = publicSequenceWhitelist;
      reference.publicIdentityWhitelist = BUILT_IN_PUBLIC_REFERENCE_NAMES;
      releaseSharedNotebookExportId(reference, publicIds);
    }
    // A note made from a private note withholds its bases even
    // when a note between them is not in this package (Plasmids off).
    withholdOmittedPrivateSequences(knownPrivateReferences, omitPrivateReferences, (path) => [path], resolveCandidateLinkpath,
      [...scannedByPath.values()].map(({ file, facts }) => ({ path: file.path, content: facts.content, object: { id: facts.candidate?.id, title: facts.candidate?.title } })))
      .forEach(({ withheldFrom, sharedTitleFrom, sharedTitleThrough, withheldNames }, index) => Object.assign(knownPrivateReferences[index], { withheldFrom, sharedTitleFrom, sharedTitleThrough, withheldNames }));
    // A primer designed on a private note, or over the bases a
    // note took from one, is that note's sequence. It leaves `records`, so the
    // copy, its body and the RO-Crate lose it. Check both template fields
    // before a template outside the package drops them.
    // A listed row that holds a private note's bases no public
    // note here ships leaves too, templated or not.
    const shipped = shippedPublicDna(selectedNotes, knownPrivateReferences);
    for (const { snapshot, records } of primerLibraries) {
      if (snapshot.private && !includePrivate) continue;
      const left = { "private-note": 0, "private-bases": 0, "shared-title": 0, "private-dna": 0 };
      for (const record of [...records]) {
        const fields = [record.templatePath, record.templateName].filter((value): value is string => !!value?.trim());
        const paths: string[] = [];
        const kind = includePrivate ? undefined : fields.some((reference) => {
          const templatePath = resolveCandidate(reference, snapshot.path)?.path ?? resolveCandidateLinkpath(notebookExportLinkpath(reference), snapshot.path);
          if (templatePath) paths.push(templatePath);
          return templatePath && knownPrivateReferences.some((known) => normalizeExportPath(known.path) === normalizeExportPath(templatePath));
        }) ? "private-note" : primerDesignedOnPrivateNote(record, snapshot.path, knownPrivateReferences, resolveCandidateLinkpath)
          // A title names its note by the path written below: test that path too.
          ?? paths.map((templatePath) => primerDesignedOnPrivateNote({ templatePath, sequence: record.sequence }, snapshot.path, knownPrivateReferences, resolveCandidateLinkpath)).find(Boolean)
          ?? (primerHoldsWithheldPrivateDna(record.sequence, knownPrivateReferences, shipped) ? "private-dna" : undefined);
        if (kind) {
          records.splice(records.indexOf(record), 1);
          left[kind]++;
          continue;
        }
        // A templatePath that settled a title a private note shares: keep the path only.
        if (!includePrivate && primerDesignedOnPrivateNote({ templateName: record.templateName, sequence: record.sequence }, snapshot.path, knownPrivateReferences, resolveCandidateLinkpath)) delete record.templateName;
        const reference = record.templatePath ?? record.templateName;
        if (!reference) continue;
        const candidate = resolveCandidate(reference, snapshot.path);
        const template = candidate && sharedTemplates.get(normalizeExportPath(candidate.path).toLocaleLowerCase("en-US"));
        if (template) {
          record.templatePath = template.path;
        } else {
          delete record.templatePath;
          delete record.templateName;
          discoveryWarnings.push({
            code: "primer-template-withheld",
            message: "A primer template reference was withheld because the template is not included in this package.",
          });
        }
      }
      for (const [kind, count] of Object.entries(left) as Array<[keyof typeof left, number]>) {
        if (count) discoveryWarnings.push({ code: "primer-template-withheld", message: privatePrimersLeftOut(count, kind) });
      }
      snapshot.content = serializePrimerLibraryNote(records);
      snapshot.bytes = new TextEncoder().encode(snapshot.content);
    }
    const optionalCandidates = candidates
      .filter((candidate) => isCandidateEnabled(candidate, options) && (includePrivate || !candidate.private))
      .map((candidate) => ({ path: candidate.path, title: candidate.title || basenameWithoutExtension(candidate.path), category: candidate.category }));
    const rootTitle = scope.mode === "active-note"
      ? selectedRoots[0]?.title || basenameWithoutExtension(selectedRoots[0]?.path ?? rootPath)
      : scope.mode === "library-selection" ? "Library selection" : `Tag ${scope.tag}`;
    const allTags = [...new Set(candidates.flatMap((candidate) => candidate.tags.map(normalizeExportTag)).filter(Boolean))].sort();
    return {
      notes: snapshots,
      rootPaths,
      rootTitle,
      optionalCandidates,
      availableTags: allTags,
      untypedRecords: [...scannedByPath.values()].flatMap(({ file, facts }) => {
        if (facts.candidate || (facts.private && !includePrivate)) return [];
        // Malformed metadata and existing types require manual review, never
        // an automatic replacement of an unrelated record classification.
        if (facts.frontmatterPresent && !facts.frontmatter) return [];
        const fm = facts.frontmatter ?? {};
        if (hasExportRecordType(fm)) return [];
        const kinds = exportRecordBlockKinds(facts.content);
        if (kinds.size === 0) return [];
        // Match the category precedence when a note contains both blocks;
        // the user still reviews this exact choice before it is written.
        const kind = kinds.has("protein") ? "protein" as const : "alignment" as const;
        return [{ path: file.path, kind, revision: facts.revision }];
      }),
      publicSequenceSources: publicSequenceNotes.map((source) => ({
          path: source.path,
          revision: scannedByPath.get(normalizeExportPath(source.path))?.facts.revision ?? "",
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
    };
  }

  private isShareProjectMember(
    file: TFile, facts: Pick<CachedExportNoteFacts, "private" | "sourceFrontmatter">, projectPath: string, inScope: (path: string) => boolean,
    includePrivate: boolean, includePrimers: boolean,
  ): boolean {
    const frontmatter = facts.sourceFrontmatter;
    if ((!includePrivate && facts.private) || !frontmatter?.project) return false;
    if (!includePrimers && classifyNotebookKind({ frontmatter }) === "primer-library") return false;
    // Read the property from the captured file. For non-wikilinks the card also
    // checks Obsidian's exact original property text before using a cached link.
    return sourceEntryProjectPaths(this.app, inScope, file, frontmatter).includes(projectPath);
  }

  private async checkProjectMembershipAtCommit(inputs: ExportPackageSnapshotInputs, signal?: AbortSignal): Promise<void> {
    const reviewed = inputs.scope.projectEntryPaths;
    if (!reviewed) return;
    const inScope = entryScope(this.app);
    const paths: string[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!inScope(file.path) || isAgentLedgerPath(file.path, "ledger")) continue;
      if (signal) throwIfExportPackageCancelled(signal);
      const bytes = await this.app.vault.readBinary(file);
      const cached = this.exportNoteFacts.get(normalizeExportPath(file.path));
      let facts: Pick<CachedExportNoteFacts, "private" | "sourceFrontmatter">;
      if (cached && cached.revision === sha256HexFromBytes(bytes)) facts = cached;
      else {
        // A final read must not update the live change tracker's previous privacy state.
        const source = new TextDecoder().decode(bytes);
        const parsed = parseSourceFrontmatter(source);
        if (parsed.present && !parsed.frontmatter) throw new NotebookExportPrivacySnapshotChangedError();
        facts = { private: isResearchFrontmatterPrivate(parsed.frontmatter), sourceFrontmatter: parsed.frontmatter };
        if (facts.private !== (inputs.knownPrivateReferences.some(reference => reference.path === file.path))) {
          throw new NotebookExportPrivacySnapshotChangedError();
        }
      }
      if (this.isShareProjectMember(file, facts, inputs.root, inScope, inputs.includePrivate, inputs.includePrimers)) paths.push(file.path);
    }
    if (JSON.stringify(paths.sort()) !== JSON.stringify(reviewed)) throw new NotebookExportPrivacySnapshotChangedError();
  }

  private readExportNoteFacts(file: TFile, bytes: ArrayBuffer | Uint8Array): CachedExportNoteFacts {
    const revision = sha256HexFromBytes(bytes);
    const key = normalizeExportPath(file.path);
    const cached = this.exportNoteFacts.get(key);
    if (cached?.revision === revision) {
      this.observedPrivacyState.set(key, cached.private);
      return cached;
    }

    const content = new TextDecoder().decode(new Uint8Array(bytes));
    const lightweight = extractLightweightExportFrontmatter(content);
    const parsed = parseSourceFrontmatter(content);
    const frontmatter = parsed.frontmatter ? readCloningNoteMetadata(content, parsed.frontmatter) : null;
    const lightweightFrontmatter = lightweight ? readCloningNoteMetadata(content, lightweight) : undefined;
    // The YAML-aware privacy reader is authoritative for valid YAML. Keep the
    // lightweight result as a conservative fallback for malformed input so a
    // broken `private: true` note cannot be treated as public during discovery.
    const isPrivate = isResearchFrontmatterPrivate(frontmatter)
      || isResearchFrontmatterPrivate(lightweightFrontmatter);
    const cheapCandidate = lightweightExportNoteCandidate(file.path, content, lightweightFrontmatter);
    const candidate = cheapCandidate
      ? { ...cheapCandidate, private: isPrivate || cheapCandidate.private }
      : undefined;
    const facts: CachedExportNoteFacts = {
      revision,
      content,
      lightweightFrontmatter,
      sourceFrontmatter: parsed.frontmatter,
      frontmatter,
      frontmatterPresent: parsed.present,
      private: isPrivate,
      candidate,
    };
    this.exportNoteFacts.set(key, facts);
    this.observedPrivacyState.set(key, facts.private);
    return facts;
  }

  private async collectArtifactFiles(
    notes: NotebookExportNoteFact[],
    includePrivate = this.includePrivate,
    signal?: AbortSignal,
    knownPrivateArtifacts: readonly NotebookExportPrivateArtifactReference[] = [],
    embeddedArtifactPaths: ReadonlySet<string> = new Set(),
    embeddedArtifactOmissions: Map<string, string> = new Map(),
    knownPrivateReferences: readonly NotebookExportPrivateReference[] = [],
  ): Promise<NotebookExportFileFact[]> {
    const files = this.app.vault.getFiles()
      .filter((file) => isShareableArtifactSource(file.path));
    const references = buildArtifactReferenceIndex(notes, knownPrivateArtifacts);
    const traceReferences = [...knownPrivateReferences];
    for (const file of (this.app.vault.getMarkdownFiles?.() ?? this.app.vault.getFiles()).filter(file => /\.md$/i.test(file.path) && isManagedExportPath(file.path))) {
      const content = new TextDecoder().decode(await this.app.vault.readBinary(file));
      if (isResearchFrontmatterPrivate(parseSourceFrontmatter(content).frontmatter ?? {})) traceReferences.push({ path: file.path, privateText: content });
    }
    const traces = await new PrivateTraceDigests(traceReferences, knownPrivateArtifacts, this.app.vault.getFiles(), notebookExportLinkpathResolver(this.app.metadataCache))
      .build(file => this.app.vault.readBinary(file as TFile));
    const keepDigestChecksums = notes.some(note => note.operationReport?.operationName === "restriction-digest");
    // A private-only or privately owned shared file is retained as a private
    // fact for closure accounting, but it cannot reach a public package. Avoid
    // running the public-export scanner over evidence that will be held back.
    // A path is authoritative. Compatibility aliases are considered only for
    // pathless legacy records, and only when one vault file owns the alias.
    const filesByAlias = new Map<string, Set<string>>();
    for (const file of files) {
      for (const alias of [file.name, file.basename]) {
        const key = cleanLinkedArtifactKey(alias);
        if (!key) continue;
        const paths = filesByAlias.get(key) ?? new Set<string>();
        paths.add(file.path);
        filesByAlias.set(key, paths);
      }
    }
    const facts: NotebookExportFileFact[] = [];
    for (const file of files) {
      if (signal) throwIfExportPackageCancelled(signal);
      const exactPath = normalizeExportPath(file.path);
      const exactReference = references.exactPaths.has(exactPath);
      const aliases = [file.name, file.basename].map(cleanLinkedArtifactKey).filter(Boolean);
      const uniqueAliases = aliases.filter((alias) => filesByAlias.get(alias)?.size === 1);
      const aliasReference = uniqueAliases.some((alias) => references.aliases.has(alias));
      const isLinked = exactReference || aliasReference;
      if (!isLinked) continue;
      if (isAgentLedgerPath(file.path, "ledger")) {
        facts.push({ path: file.path, exists: true, private: true });
        continue;
      }
      let bytes: ArrayBuffer | Uint8Array;
      try {
        bytes = await this.app.vault.readBinary(file);
      } catch (error) {
        if (!embeddedArtifactPaths.has(exactPath)) throw error;
        embeddedArtifactOmissions.set(exactPath, "the vault file could not be read");
        continue;
      }
      if (signal) throwIfExportPackageCancelled(signal);
      const sourceChecksum = sha256HexFromBytes(bytes);
      const isAbif = /^(?:ab1|abi)$/i.test(file.extension);
      const isPrivate = references.privatePaths.has(exactPath)
        || uniqueAliases.some((alias) => references.privateAliases.has(alias));
      const privateTraceCopy = !isPrivate && await traces.matchesCurrent(file.path, bytes);
      if (privateTraceCopy && !includePrivate) embeddedArtifactOmissions.set(exactPath, PRIVATE_TRACE_COPY_OMISSION);
      if (includePrivate || !isPrivate && !privateTraceCopy) {
        try {
          bytes = prepareNotebookExportArtifactTransfer({
            path: file.path, name: file.name, extension: file.extension, bytes,
          }, file.basename).bytes;
        } catch (error) {
          if (!embeddedArtifactPaths.has(exactPath) || !(error instanceof ArtifactScanError) && !isAbif) throw error;
          // Retain only a checksum veto for regenerated gels, never the opaque bytes.
          if (keepDigestChecksums && /^png$/i.test(file.extension)) facts.push({ path: file.path, exists: true, private: isPrivate, checksum: sourceChecksum, transferOmitted: true });
          embeddedArtifactOmissions.set(exactPath, error instanceof ArtifactScanError
            ? error.evidence?.secretScan.reason ?? error.message.replace(/^Cannot (?:register|scan) (?:secret-like )?artifact: ?/i, "")
            : `opaque sequencing-trace binary could not be sanitized: ${error instanceof Error ? error.message.replace(/^Cannot sanitize ABIF artifact: /, "") : String(error)}`);
          continue;
        }
      }
      const checksum = isAbif ? sha256HexFromBytes(bytes) : sourceChecksum;
      facts.push({
        path: file.path,
        exists: true,
        private: isPrivate,
        privateTraceCopy,
        sizeBytes: file.stat.size,
        checksum,
        ...(isAbif ? { sourceChecksum, sizeBytes: bytes.byteLength } : {}),
        revision: `sha256:${checksum}`,
        bytes,
        artifact: {
          name: file.name,
          path: file.path,
          filename: file.name,
          sizeBytes: bytes.byteLength,
          checksum,
          private: isPrivate,
          sensitivity: isPrivate ? "private" : "public",
        },
      });
    }
    return facts;
  }

  private collectEmbeddedArtifactReferences(
    notes: NotebookExportNoteFact[],
    warnings: NotebookExportPlanWarning[],
    resolveLinkpath?: NotebookExportLinkpathResolver,
  ): Set<string> {
    const vaultFiles = this.app.vault.getFiles().filter((file) => isShareableArtifactSource(file.path));
    const filesByPath = new Map(vaultFiles.map((file) => [normalizeExportPath(file.path), file]));
    const references = buildArtifactReferenceIndex(notes);
    const embeddedPaths = new Set<string>(references.exactPaths);
    for (const file of vaultFiles) {
      if ([file.name, file.basename].some(alias => references.aliases.has(cleanLinkedArtifactKey(alias)))) embeddedPaths.add(file.path);
    }
    for (const note of notes) {
      if (typeof note.content !== "string") continue;
      const existingPaths = new Set((note.object.artifacts ?? [])
        .map((artifact) => normalizeExportPath(artifact.path ?? artifact.filename ?? ""))
        .filter(Boolean));
      const artifacts = [...(note.object.artifacts ?? [])];
      for (const linkpath of embeddedArtifactLinkpaths(note.content)) {
        const resolution = resolveEmbeddedArtifactPath(linkpath, note.path, resolveLinkpath, vaultFiles);
        const extension = (resolution.paths[0] ?? linkpath).split(".").at(-1)?.toLowerCase() ?? "";
        if (!EMBEDDABLE_RESEARCH_FILE_EXTENSIONS.has(extension)) continue;
        if (resolution.ambiguous) {
          warnings.push({
            code: "embedded-artifact-omitted",
            message: `Left out: ${linkpath} (more than one vault file has that name).`,
            target: linkpath,
          });
          continue;
        }
        const resolvedPath = resolution.paths[0];
        const file = resolvedPath ? filesByPath.get(normalizeExportPath(resolvedPath)) : undefined;
        if (!file) {
          const earlierExport = resolveEmbeddedArtifactPath(linkpath, note.path, resolveLinkpath, this.app.vault.getFiles())
            .paths.some(isManagedExportPath);
          warnings.push({
            code: "embedded-artifact-omitted",
            message: `Left out: ${linkpath} (${earlierExport
              ? "files in an earlier MolBio export are not shared"
              : "no matching vault file was found"}).`,
            target: linkpath,
          });
          continue;
        }
        const pathKey = normalizeExportPath(file.path);
        embeddedPaths.add(pathKey);
        if (existingPaths.has(pathKey)) continue;
        const classification = classifyArtifact(file.name);
        artifacts.push({
          name: file.name,
          path: file.path,
          filename: file.name,
          kind: classification.kind,
          sizeBytes: file.stat.size,
        });
        existingPaths.add(pathKey);
      }
      if (artifacts.length !== (note.object.artifacts ?? []).length) {
        note.object = { ...note.object, artifacts };
      }
    }
    return embeddedPaths;
  }

  private renderPlan(
    plan: NotebookExportPlan,
    options: ExportPackageSnapshotOptions = {
      includePrivate: this.includePrivate,
      pandocFriendly: this.pandocFriendly,
      includePlasmids: this.includePlasmids,
      includeGenBank: this.includeGenBank,
      includePrimers: this.includePrimers,
      includeStocks: this.includeStocks,
    },
  ): void {
    const acceptedDecisions = this.getAcceptedPrivacyDecisions(plan);
    const exportTitle = this.lastPlanInputs?.rootTitle ?? plan.root.title;
    // Preview the available destination, including any collision suffix, so
    // folder-dependent metadata and manifest bytes are reviewed too.
    const baseFolder = `${generatedFolder(this.app, "Exports")}/${safePackageFolderName(exportTitle)}`;
    let packageFolder = baseFolder;
    for (let index = 2; this.app.vault.getAbstractFileByPath(packageFolder); index++) {
      if (index > 10_000) throw new Error("Could not allocate an export package folder.");
      packageFolder = `${baseFolder}-${index}`;
    }
    const previewPlan = bindNotebookExportRootFolderName(plan, {
      rootFolderName: packageFolderBasename(packageFolder),
    });
    const packagePlan = buildNotebookExportPackagePlan(previewPlan, {
      packageFolder,
      pandocFriendly: options.pandocFriendly,
      includePrivate: options.includePrivate,
      knownPrivateReferences: this.lastPlanInputs?.knownPrivateReferences,
      resolveLinkpath: this.lastPlanInputs?.resolveLinkpath,
      noteContents: options.pandocFriendly ? this.noteContents : undefined,
      privacyDecisions: acceptedDecisions,
    });
    this.reviewedPackagePlan = packagePlan;
    // a zero count says nothing, so the line names only what the package holds (the research objects
    // always, since the scope is at least the active note).
    const countPart = (n: number, word: string) => n > 0 ? `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}` : "";
    setInlineStatus(this.statusEl, [
      `${plan.included.researchObjects.toLocaleString()} research object${plan.included.researchObjects === 1 ? "" : "s"}`,
      countPart(packagePlan.artifactCopies.length, "artifact file"),
      countPart(packagePlan.warnings.length, "warning"),
      options.pandocFriendly ? `DOCX files (${(packagePlan.citationKeys?.length ?? 0).toLocaleString()} citation key${packagePlan.citationKeys?.length === 1 ? "" : "s"})` : "",
    ].filter(Boolean).join(" · "));
    this.previewEl.empty();
    this.previewEl.createEl("h4", { text: exportTitle });
    if (packagePlan.artifactCopies.some((entry) => /\.(?:ab1|abi)$/i.test(entry.packagePath))) {
      this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted",
        text: "AB1 traces are shared as sanitized copies: trace data and base calls only; metadata removed.",
      });
    }
    const folderRow = this.previewEl.createDiv({ cls: "molbio-export-package-folder-row" });
    folderRow.createSpan({ cls: "molbio-export-package-folder-label", text: "Package folder" });
    folderRow.createSpan({
      cls: "molbio-export-package-folder-path",
      text: packagePlan.packageFolder,
      attr: {
        "aria-label": `Package folder ${packagePlan.packageFolder}`,
        "data-full-text": packagePlan.packageFolder,
      },
    });
    for (const note of this.lastPlanInputs?.notes ?? []) {
      if (!note.packageName || !plan.manifestEntries.some((entry) => entry.sourcePath === note.path)) continue;
      this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted molbio-export-package-renamed",
        text: `${note.packageName.original} is shared as “${note.packageName.neutral}” because its name matches text in a private note.`,
      });
    }
    const counts = this.previewEl.createDiv({ cls: "molbio-export-package-counts" });
    packageMetric(counts, "Package files", String(packagePlan.entries.length));
    packageMetric(counts, "Notes", String(packagePlan.noteCopies.length + packagePlan.operationReportCopies.length));
    packageMetric(counts, "Plasmid notes", String(plan.researchObjects.filter((object) => object.exportMetadata?.objectType === "plasmid").length));
    packageMetric(counts, "GenBank files", String(plan.artifacts.filter((artifact) => artifact.kind === "genbank").length));
    packageMetric(counts, "Primers", String(plan.researchObjects.reduce((total, object) => total + (object.exportMetadata?.primerRecords?.length ?? 0), 0)));
    packageMetric(counts, "Stocks", String(plan.researchObjects.filter((object) => object.exportMetadata?.objectType === "stock").length));
    packageMetric(counts, "Note copies", String(packagePlan.noteCopies.length));
    packageMetric(counts, "Artifact copies", String(packagePlan.artifactCopies.length));
    packageMetric(counts, "Excluded files", String(plan.excluded.files));
    packageMetric(counts, "Excluded objects", String(plan.excluded.researchObjects));
    if (options.pandocFriendly) {
      packageMetric(counts, "CSL references", packagePlan.cslReferencesPath ? basenameOf(packagePlan.cslReferencesPath) : "—");
      packageMetric(counts, "DOCX defaults", packagePlan.pandocDefaultsPath ? basenameOf(packagePlan.pandocDefaultsPath) : "—");
    }
    this.renderIncludedNotes(plan);
    const outsidePackage = plan.linkedNotesOutsidePackage ?? [];
    const untypedRecords = this.lastPlanInputs?.untypedRecords ?? [];
    const untypedPaths = new Set(untypedRecords.map((record) => record.path));
    if (outsidePackage.length > 0) {
      const figureIncluded = (path: string): boolean => packagePlan.includedFigureSources
        ?.has(normalizeExportPath(path).toLocaleLowerCase("en-US")) === true
        || packagePlan.artifactCopies.some(entry => entry.sourcePath === path && /\.svg$/i.test(path));
      const figurePaths = outsidePackage.filter(figureIncluded);
      if (figurePaths.length > 0) this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted molbio-export-package-outside",
        text: `Included as a figure: ${figurePaths.map(basenameWithoutExtension).join(", ")}.`,
      });
      // Existing notes the package links to but does not copy: say so plainly
      // instead of reporting them as missing.
      for (const noRecordType of [true, false]) {
        const paths = outsidePackage.filter((path) => !figureIncluded(path) && untypedPaths.has(path) === noRecordType);
        if (paths.length === 0) continue;
        this.previewEl.createEl("p", {
          cls: "molbio-notebook-muted molbio-export-package-outside",
          text: `Not included${noRecordType ? " (no record type)" : ""}: ${paths.map(basenameWithoutExtension).join(", ")}.`,
        });
      }
      if (untypedRecords.length > 0) {
        const addType = this.previewEl.createEl("button", { text: "Add record type…", attr: { type: "button" } });
        addType.addEventListener("click", () => { void this.reviewRecordTypes(addType, untypedRecords); });
      }
    }
    if (packagePlan.warnings.length > 0) {
      this.previewEl.createEl("h5", { text: "Warnings" });
      const list = this.previewEl.createEl("ul", { cls: "molbio-export-package-warnings" });
      const requiredWarnings = packagePlan.warnings.filter((warning) => warning.code === "manifest-name-withheld" || warning.code === "embedded-artifact-omitted" || warning.code === "missing-citation-metadata" || warning.code === "stale-cloning-product" || warning.code === "note-embed-linked");
      const otherWarnings = packagePlan.warnings.filter((warning) => warning.code !== "manifest-name-withheld" && warning.code !== "embedded-artifact-omitted" && warning.code !== "missing-citation-metadata" && warning.code !== "stale-cloning-product" && warning.code !== "note-embed-linked").slice(0, 12);
      for (const warning of [...otherWarnings, ...requiredWarnings]) {
        const advice = warning.code === "embedded-artifact-omitted" && warning.message.includes("Share leaves out PNG images")
          ? " For a digest gel, add its public digest report under Optional additions; the gel is included as a figure when its image still matches the report."
          : "";
        list.createEl("li", { text: warning.message + advice });
      }
    }
    if (plan.plainTextOccurrences.length > 0) {
      const unresolved = plan.plainTextOccurrences.filter((occurrence) => (
        !occurrence.withheld && !this.acceptedPrivacyDecisions.has(notebookExportPrivacyDecisionKey(occurrence))
      )).length;
      this.previewEl.createEl("h5", { text: `Privacy review (${unresolved.toLocaleString()} unresolved)` });
      if (plan.plainTextOccurrences.some((occurrence) => !occurrence.withheld)) this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted",
        text: "Choose Include or Withhold for each match. Unanswered matches block writing.",
      });
      // One choice per private source instead of one per match.
      const bulk = this.previewEl.createDiv({ cls: "molbio-export-package-bulk-actions" });
      for (const path of new Set(plan.plainTextOccurrences.map((occurrence) => occurrence.privateReferencePath))) {
        const rows = plan.plainTextOccurrences.filter((occurrence) => occurrence.privateReferencePath === path && !occurrence.withheld);
        if (!path || rows.length < 2 || rows.every((row) => this.acceptedPrivacyDecisions.get(notebookExportPrivacyDecisionKey(row))?.decision === "withhold")) continue;
        bulk.createEl("button", { text: `Withhold everything from ${rows[0].privateReferenceTitle}` }).onclick = () => {
          for (const row of rows) this.acceptedPrivacyDecisions.set(notebookExportPrivacyDecisionKey(row), { ...row, decision: "withhold" });
          this.updateWriteButtonState();
          void this.refreshPrivacyProjection();
        };
      }
      const matches = this.previewEl.createDiv({ cls: "molbio-export-package-match-list" });
      // Bases from a private note have no Include choice. One
      // card per note and source says so, and how to share them.
      const withheld = new Map<string, NotebookExportPlan["plainTextOccurrences"]>();
      for (const occurrence of plan.plainTextOccurrences) if (occurrence.withheld) {
        const key = `${occurrence.sourcePath}\0${occurrence.privateReferencePath}`;
        withheld.set(key, [...withheld.get(key) ?? [], occurrence]);
      }
      for (const rows of withheld.values()) {
        const card = matches.createDiv({ cls: "molbio-export-package-match" });
        const title = rows[0].privateReferenceTitle ?? "the private note";
        card.createSpan({ cls: "molbio-export-package-match-location", text: `${rows[0].sourcePath}: ${rows.length.toLocaleString()} sequence match${rows.length === 1 ? "" : "es"} withheld` });
        card.createSpan({
          cls: "molbio-notebook-muted molbio-export-package-match-reason",
          text: `These bases come from ${title}, a private note, so they are always withheld. To share these bases, unmark ${title} as private.`,
        });
      }
      for (const [index, occurrence] of plan.plainTextOccurrences.entries()) {
        if (occurrence.withheld) continue;
        const location = occurrence.kind === "file-name"
          ? `${occurrence.sourcePath} (file name)`
          : `${occurrence.sourcePath}:${occurrence.line}${occurrence.fieldPath && occurrence.fieldPath !== "content" ? ` · ${occurrence.fieldPath}` : ""}`;
        const key = notebookExportPrivacyDecisionKey(occurrence);
        const card = matches.createDiv({ cls: "molbio-export-package-match" });
        card.createSpan({ cls: "molbio-export-package-match-location", text: `${location}: ${occurrence.matchedText}` });
        if (occurrence.privateReferencePath || occurrence.matchReason) {
          const reference = occurrence.privateReferenceTitle
            ? `Private reference: ${occurrence.privateReferenceTitle} (${occurrence.privateReferencePath ?? "path unavailable"})`
            : `Private reference: ${occurrence.privateReferencePath ?? "unresolved source"}`;
          card.createSpan({
            cls: "molbio-notebook-muted molbio-export-package-match-reason",
            text: occurrence.matchReason === "matches text copied from this private reference"
              || occurrence.matchReason === "matches a DNA or protein sequence in this private reference"
              ? `${occurrence.matchReason.includes("sequence") ? "Part of this line matches sequence from" : "Copied from"} ${occurrence.privateReferenceTitle
                ? `${occurrence.privateReferenceTitle} (${occurrence.privateReferencePath ?? "path unavailable"})`
                : occurrence.privateReferencePath ?? "an excluded private source"}`
              : `${reference}. ${occurrence.matchReason ?? "The text overlaps an excluded private source."}`,
          });
        }
        const selectedDecision = this.acceptedPrivacyDecisions.get(key)?.decision;
        const choices = card.createDiv({ cls: "molbio-export-package-match-choices" });
        for (const choice of ["include", "withhold"] as const) {
          const choiceLabel = choices.createEl("label");
          const radio = choiceLabel.createEl("input", {
            attr: {
              type: "radio",
              name: `molbio-export-privacy-${this.instanceId}-${index}`,
              value: choice,
              "aria-label": `${choice === "include" ? "Include" : "Withhold"} ${occurrence.matchedText}`,
            },
          }) as HTMLInputElement;
          radio.checked = choice === "include"
            ? selectedDecision === "include-public-sequence" || selectedDecision === "include-mentioned-text"
            : selectedDecision === "withhold";
          choiceLabel.createSpan({ text: choice === "include" ? "Include" : "Withhold" });
          radio.addEventListener("change", () => {
            this.acceptedPrivacyDecisions.set(key, {
              ...occurrence,
              decision: choice === "withhold"
                ? "withhold"
                : occurrence.biologicalSequence ? "include-public-sequence" : "include-mentioned-text",
            });
            this.updateWriteButtonState();
            void this.refreshPrivacyProjection();
          });
        }
      }
    }
    this.renderOptionalAdditions();
    const previewHeader = this.previewEl.createDiv({ cls: "molbio-export-package-preview-header" });
    previewHeader.createEl("h5", { text: "Manifest preview" });
    previewHeader.createSpan({
      cls: "molbio-notebook-muted molbio-export-package-count",
      text: packagePlan.entries.length > MANIFEST_PREVIEW_ROWS
        ? `${MANIFEST_PREVIEW_ROWS.toLocaleString()} of ${packagePlan.entries.length.toLocaleString()} entries`
        : `${packagePlan.entries.length.toLocaleString()} entr${packagePlan.entries.length === 1 ? "y" : "ies"}`,
    });
    const tableWrap = this.previewEl.createDiv({ cls: "molbio-notebook-table-wrap molbio-export-package-table-wrap" });
    const table = tableWrap.createEl("table", {
      cls: "molbio-notebook-table molbio-export-package-preview-table",
      attr: { "aria-label": "Package manifest preview entries" },
    });
    const head = table.createEl("thead").createEl("tr");
    for (const label of ["Kind", "Package Path", "Source / Name", "Checksum"]) {
      head.createEl("th", { text: label });
    }
    const body = table.createEl("tbody");
    const previewEntries = packagePlan.entries.slice(0, MANIFEST_PREVIEW_ROWS);
    for (const entry of previewEntries) {
      const row = body.createEl("tr", { attr: { "data-kind": entry.kind } });
      appendPackageCell(row, "Kind", entry.kind, "molbio-export-package-col-kind", "kind");
      appendPackageCell(row, "Package Path", entry.packagePath, "molbio-export-package-col-path", "path");
      // Preview the manifest's source_path cell, which carries the projected name.
      const manifestSource = entry.emittedSourcePath ?? entry.sourcePath;
      const sourceText = manifestSource
        ? `${entry.name}\n${manifestSource}`
        : entry.name;
      appendPackageCell(row, "Source / Name", sourceText, "molbio-export-package-col-source", "source");
      appendPackageCell(row, "Checksum", shortChecksum(entry.checksum), "molbio-export-package-col-checksum", "checksum", entry.checksum);
    }
    if (packagePlan.entries.length > previewEntries.length) {
      this.previewEl.createDiv({
        cls: "molbio-notebook-muted molbio-export-package-count",
        text: `${(packagePlan.entries.length - previewEntries.length).toLocaleString()} more entries included in the written manifest.`,
      });
    }
    this.renderWrittenContentPreview(packagePlan);
  }

  private async reviewRecordTypes(button: HTMLButtonElement, records: readonly UntypedExportRecord[]): Promise<void> {
    if (this.recordTypingInFlight || this.writeInFlight) return;
    const anchorPath = this.lastPlanInputs?.root;
    if (!anchorPath) return;
    this.recordTypingInFlight = true;
    button.disabled = true;
    try {
      const confirmed = await confirmDialog(this.app, {
        title: "Add record type",
        message: "Add these properties so Share can include the notes?",
        confirmText: "Add record type",
        content: (el) => {
          for (const record of records) {
            el.createEl("p", { text: record.path });
            el.createEl("pre").createEl("code", { text: `molbio-kind: ${record.kind}` });
          }
        },
      });
      if (!confirmed || !this.modalOpen) return;
      await this.settleRecordTyping(
        [...records.map((record) => record.path), anchorPath],
        () => this.addRecordTypes(records, anchorPath),
      );
      if (this.modalOpen) await this.refresh();
    } catch (error) {
      if (this.modalOpen && error instanceof NotebookExportPrivacySnapshotChangedError) this.showRefreshFailure(error);
      else if (this.modalOpen) setInlineStatus(this.statusEl, error instanceof ExportRecordChangedError
        ? error.message
        : "Could not add record types; refresh Share and try again.", { error: true });
    } finally {
      this.recordTypingInFlight = false;
      button.disabled = false;
    }
  }

  private async addRecordTypes(records: readonly UntypedExportRecord[], anchorPath: string): Promise<void> {
    await withVaultPathLocks(this.app.vault, records.map((record) => vaultPathLockKey(record.path)), async () => {
      const anchor = this.app.vault.getAbstractFileByPath(anchorPath);
      if (!(anchor instanceof TFile)) throw new ExportRecordChangedError(anchorPath);
      const readUnchanged = async (record: UntypedExportRecord): Promise<{ file: TFile; mtime: number }> => {
        const file = this.app.vault.getAbstractFileByPath(record.path);
        if (!(file instanceof TFile)) throw new ExportRecordChangedError(record.path);
        const mtime = file.stat.mtime;
        if (sha256HexFromBytes(await this.app.vault.readBinary(file)) !== record.revision || file.path !== record.path || file.stat.mtime !== mtime) {
          throw new ExportRecordChangedError(record.path);
        }
        return { file, mtime };
      };
      // Refuse the batch before writing anything if any reviewed note changed.
      for (const record of records) await readUnchanged(record);
      for (const record of records) {
        const { file, mtime } = await readUnchanged(record);
        await atomicProcessVaultText(this.app, file, (source) => {
          if (file.path !== record.path || file.stat.mtime !== mtime
            || sha256HexFromBytes(new TextEncoder().encode(source)) !== record.revision) {
            throw new ExportRecordChangedError(record.path);
          }
          const parsed = parseSourceFrontmatter(source);
          const frontmatter = parsed.frontmatter ?? {};
          if ((parsed.present && !parsed.frontmatter) || hasExportRecordType(frontmatter)) {
            throw new ExportRecordChangedError(record.path);
          }
          const next = mutateSourceFrontmatter(source, (fm) => { fm["molbio-kind"] = record.kind; });
          // The helper can serialize unusual YAML (such as flow mappings).
          // Refuse that fallback: this review authorizes only one added line.
          if (parsed.present) {
            const addition = /^molbio-kind: (?:protein|alignment)\r?\n/m.exec(next);
            if (!addition || next.slice(0, addition.index) + next.slice(addition.index + addition[0].length) !== source) {
              throw new Error("Cannot add a record type without changing existing frontmatter bytes.");
            }
          }
          return next;
        });
        // Keep the typed note's body intact: provenance belongs to the Share
        // source, with one event identifying each changed linked note.
        const recorded = await logActivity(this.app, anchor, "edit", `Added record type ${record.kind} to ${record.path}`, "user", {
          outputNotePath: record.path,
          inputReferences: [record.path],
          hashes: { source: record.revision },
          resultStatus: "succeeded",
        });
        if (!recorded) throw new Error("Record type Activity could not be saved.");
      }
    });
  }

  private hasUnansweredPrivacyMatches(plan: NotebookExportPlan | null | undefined): boolean {
    return plan?.plainTextOccurrences.some((occurrence) => (
      !occurrence.withheld && !this.acceptedPrivacyDecisions.has(notebookExportPrivacyDecisionKey(occurrence))
    )) ?? false;
  }

  /** GBrain opens only on a settled review, so an open question disables its preview. */
  private syncTeamMemoryButton(): void {
    const blocked = this.hasUnansweredPrivacyMatches(this.plan);
    if (this.teamMemoryReasonEl) {
      this.teamMemoryReasonEl.setText(blocked ? TEAM_MEMORY_PRIVACY_REASON : "");
      this.teamMemoryReasonEl.hidden = !blocked;
    }
    setButtonDisabledReason(this.teamMemoryButton, blocked, blocked ? TEAM_MEMORY_PRIVACY_REASON : "", this.teamMemoryReasonEl);
    if (blocked && this.teamMemoryButton) {
      const descriptionIds = [this.teamMemoryReasonEl?.id, this.statusEl?.id].filter(Boolean);
      if (descriptionIds.length > 0) this.teamMemoryButton.setAttribute("aria-describedby", descriptionIds.join(" "));
    }
  }

  private updateWriteButtonState(): void {
    this.syncTeamMemoryButton();
    this.syncPdfButton();
    if (!this.writeButton) return;
    const unanswered = this.plan?.plainTextOccurrences.filter((occurrence) => (
      !occurrence.withheld && !this.acceptedPrivacyDecisions.has(notebookExportPrivacyDecisionKey(occurrence))
    )) ?? [];
    const needsConfirmation = unanswered.length > 0 || this.privacyProjectionPending;
    const first = unanswered[0];
    const location = first ? `${first.sourcePath}${first.kind === "file-name" ? " (file name)" : `:${first.line}`}` : "";
    this.privacyStatusEl?.setText(this.privacyProjectionPending
      ? "Updating privacy preview…"
      : unanswered.length === 0 ? "Privacy review complete" : `Privacy review: ${unanswered.length.toLocaleString()} unresolved`);
    const reason = this.privacyProjectionPending
      ? "Wait for the privacy preview to update before writing."
      : unanswered.length === 0
        ? ""
      : unanswered.length === 1
        ? `Choose Include or Withhold for the match at ${location}.`
        : `${unanswered.length.toLocaleString()} privacy matches need Include or Withhold. Start with ${location}.`;
    setButtonDisabledReason(
      this.writeButton,
      needsConfirmation,
      reason,
      this.statusEl,
    );
  }

  private getAcceptedPrivacyDecisions(plan: NotebookExportPlan): NotebookExportPrivacyDecision[] {
    return plan.plainTextOccurrences.flatMap((occurrence) => {
      const decision = this.acceptedPrivacyDecisions.get(notebookExportPrivacyDecisionKey(occurrence));
      return decision ? [decision] : [];
    });
  }

  private settleArtifactOmissions(plan: NotebookExportPlan, inputs: ExportPackageSnapshotInputs): void {
    // Discovery facts stay fixed; omissions and their warnings depend on the
    // current answers. Use this same calculation for preview and write.
    const warnings = [...inputs.discoveryWarnings];
    recordNotebookExportArtifactOmissions(
      plan, inputs.embeddedArtifactPaths, inputs.files, inputs.includePrivate, inputs.embeddedArtifactOmissions,
      new Set(inputs.knownPrivateArtifacts.flatMap(artifact => artifact.path ? [artifact.path] : [])), warnings,
    );
    plan.warnings.push(...warnings);
    const reports = plan.manifestEntries.filter(entry => entry.kind === "operation-report" && entry.content?.includes("restriction-digest"));
    if (reports.length) {
      const flagged = [...this.exportNoteFacts].flatMap(([path, facts]) =>
        flaggedPrivateArtifactReferences(facts.frontmatter ?? facts.lightweightFrontmatter ?? {}, path));
      const index = buildArtifactReferenceIndex([], flagged);
      const privatePaths = new Set([...index.privatePaths].map(cleanLinkedArtifactKey));
      for (const report of reports) {
        if (!report.sourcePath) continue;
        let excluded = embeddedArtifactLinkpaths(report.content ?? "").some(path =>
          privatePaths.has(cleanLinkedArtifactKey(path)) || index.privateAliases.has(cleanLinkedArtifactKey(basenameOf(path))));
        const original = inputs.notes.find(note => note.path === report.sourcePath)?.content ?? "";
        const source = resultSourceFromNote(original);
        if (source) {
          try {
            const owner = inputs.notes.find(note => note.path === source.path);
            const block = extractPlasmidBlockBody(owner?.content ?? "");
            const parsed = block ? parsePlasmidBlock(block) : undefined;
            if (!parsed?.ok || !parsed.plasmid.sequence
              || computeSourceRevisionForScope(parsed.plasmid, source.scope) !== source.revision) excluded = true;
          } catch { excluded = true; }
        }
        if (excluded) plan.digestGelOmissions = new Set([...(plan.digestGelOmissions ?? []), report.sourcePath]);
      }
    }
  }

  private async refreshPrivacyProjection(): Promise<void> {
    const inputs = this.lastPlanInputs;
    const currentPlan = this.plan;
    if (!inputs || !currentPlan || inputs.includePrivate) return;
    const generation = ++this.privacyProjectionGeneration;
    const decisions = this.getAcceptedPrivacyDecisions(currentPlan);
    this.privacyProjectionPending = true;
    this.updateWriteButtonState();
    try {
      const plan = await buildNotebookExportPlanAsync({
        root: inputs.root,
        notes: inputs.notes,
        files: inputs.files,
        knownPrivateReferences: inputs.knownPrivateReferences,
        knownPrivateArtifacts: inputs.knownPrivateArtifacts,
        omitPrivateReferences: inputs.omitPrivateReferences,
        resolveLinkpath: inputs.resolveLinkpath,
        additionalRoots: inputs.rootPaths.slice(1),
        excludedNotePaths: inputs.scope.excludedNotePaths,
        optionalRootPaths: inputs.scope.optionalPaths,
        includeReverseOperationReports: false,
        deferPlainTextPrivacyReview: true,
        privacyDecisions: decisions,
        baseId: "./",
        datePublished: inputs.datePublished,
        includePrivate: false,
        pluginVersion: this.pluginVersion,
      }, {
        yieldToMainThread: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        },
      });
      if (!this.modalOpen || generation !== this.privacyProjectionGeneration) return;
      this.settleArtifactOmissions(plan, inputs);
      if (inputs.scope.mode === "active-note") inputs.rootTitle = plan.root.title;
      this.plan = plan;
      this.noteContents = Object.fromEntries(plan.manifestEntries
        .filter((entry) => (entry.kind === "research-object" || entry.kind === "operation-report") && entry.sourcePath)
        .map((entry) => [entry.sourcePath!, entry.content ?? ""]));
      // The re-render replaces every review control; keep a keyboard user's place.
      const focused = this.previewEl.ownerDocument.activeElement;
      const focusedInput = focused?.tagName === "INPUT" && this.previewEl.contains(focused)
        ? focused as HTMLInputElement
        : null;
      const focusKey = focusedInput
        ? { name: focusedInput.name, value: focusedInput.value, label: focusedInput.getAttribute("aria-label") }
        : null;
      this.renderPlan(plan, {
        includePrivate: inputs.includePrivate,
        pandocFriendly: inputs.pandocFriendly,
        includePlasmids: inputs.includePlasmids,
        includeGenBank: inputs.includeGenBank,
        includePrimers: inputs.includePrimers,
        includeStocks: inputs.includeStocks,
      });
      if (focusKey) {
        const same = Array.from(this.previewEl.querySelectorAll("input"))
          .filter((input) => input.name === focusKey.name && input.value === focusKey.value);
        (same.find((input) => input.getAttribute("aria-label") === focusKey.label) ?? same[0])?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (!this.modalOpen || generation !== this.privacyProjectionGeneration) return;
      this.showRefreshFailure(error);
    } finally {
      if (generation === this.privacyProjectionGeneration) {
        this.privacyProjectionPending = false;
        if (this.plan) this.updateWriteButtonState();
      }
    }
  }

  private renderWrittenContentPreview(packagePlan: NotebookExportPackagePlan): void {
    const notes = new Map(this.lastPlanInputs?.notes.map((note) => [note.path, note.content]) ?? []);
    for (const entry of [...packagePlan.noteCopies, ...packagePlan.operationReportCopies]) {
      const source = notes.get(entry.sourcePath ?? "");
      if (!source || !hasUnclosedMarkdownHtmlComment(source)) continue;
      const written = getNotebookExportEntryBytes(entry, packagePlan.pandocFriendly === true);
      if (!written || hasUnclosedMarkdownHtmlComment(new TextDecoder().decode(written))) continue;
      this.previewEl.createEl("p", {
        cls: "molbio-notebook-muted molbio-export-package-comment-notice",
        text: `Text after an unclosed <!-- in ${entry.sourcePath} is left out, as Obsidian hides it.`,
      });
    }
    const textEntries = packagePlan.entries
      .filter((entry) => ["readme", "research-object", "operation-report", "metadata", "manifest", "pandoc-defaults", "pandoc-filter", "csl-references"].includes(entry.kind));
    if (textEntries.length === 0) return;
    const disclosure = this.previewEl.createEl("details", { cls: "molbio-export-package-written-preview" });
    disclosure.createEl("summary", { text: "Written content preview" });
    disclosure.createEl("p", {
      cls: "molbio-notebook-muted",
      text: "These are the UTF-8 text bytes the package writer will save for the listed files.",
    });
    const addEntry = (entry: NotebookExportPackagePlan["entries"][number]): void => {
      const item = disclosure.createEl("details", { cls: "molbio-export-package-written-preview-item" });
      item.createEl("summary", { text: entry.packagePath });
      item.addEventListener("toggle", () => {
        if (!item.open || item.querySelector("pre")) return;
        const bytes = getNotebookExportEntryBytes(entry, packagePlan.pandocFriendly === true);
        if (!bytes) {
          item.createEl("p", { cls: "molbio-notebook-muted", text: "No text bytes are available for this entry." });
          return;
        }
        try {
          // Preserve a UTF-8 BOM too: it is part of the writer's exact bytes.
          const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          item.createEl("pre", { cls: "molbio-export-package-written-preview-bytes" }).setText(content);
        } catch {
          item.createEl("p", { cls: "molbio-notebook-muted", text: "This entry is not UTF-8 text." });
        }
      });
    };
    const initialEntries = textEntries.slice(0, 4);
    initialEntries.forEach(addEntry);
    if (textEntries.length > initialEntries.length) {
      const more = disclosure.createEl("button", {
        text: `Show ${textEntries.length - initialEntries.length} more`,
        attr: { type: "button" },
      });
      more.addEventListener("click", () => {
        textEntries.slice(initialEntries.length).forEach(addEntry);
        more.remove();
      }, { once: true });
    }
  }

  private renderIncludedNotes(plan: NotebookExportPlan): void {
    this.previewEl.createEl("h5", { text: "Notes to share", attr: { tabindex: "-1" } });
    const inputs = this.lastPlanInputs;
    if (inputs?.scope.mode === "active-note" && plan.root.kind === "project") {
      const label = this.previewEl.createEl("label", { cls: "molbio-export-package-option" });
      const checkbox = label.createEl("input", { attr: { type: "checkbox" } });
      checkbox.checked = inputs.scope.projectEntriesFor === inputs.root;
      label.createSpan({ text: "Add this project’s entries" });
      checkbox.addEventListener("change", () => {
        this.projectEntriesFor = checkbox.checked ? inputs.root : undefined;
        void this.refresh();
      });
    }
    const list = this.previewEl.createDiv({ cls: "molbio-export-package-optional-list" });
    for (const inclusion of plan.noteInclusions ?? []) {
      const row = list.createEl("label", { cls: "molbio-export-package-optional-item molbio-export-package-included-note" });
      row.dataset.sourcePath = inclusion.path;
      const key = normalizeExportPath(inclusion.path).toLocaleLowerCase("en-US");
      const required = inclusion.required;
      const checkbox = row.createEl("input", { attr: { type: "checkbox", "aria-label": `Include ${inclusion.path}` } }) as HTMLInputElement;
      checkbox.checked = true;
      checkbox.disabled = required;
      row.createSpan({ text: `${inclusion.path} · ${inclusion.reason}${required ? " (required)" : ""}` });
      checkbox.addEventListener("change", () => {
        if (!checkbox.checked) {
          this.excludedNotePaths.add(key);
          this.optionalPaths.delete(key);
        }
        void this.refresh();
      });
    }
    for (const path of this.lastPlanInputs?.scope.excludedNotePaths ?? []) {
      if (plan.noteInclusions?.some(note => normalizeExportPath(note.path).toLocaleLowerCase("en-US") === path.toLocaleLowerCase("en-US"))) continue;
      const row = list.createEl("label", { cls: "molbio-export-package-optional-item" });
      const checkbox = row.createEl("input", { attr: { type: "checkbox", "aria-label": `Include ${path}` } }) as HTMLInputElement;
      row.createSpan({ text: `${path} · Not included by you` });
      checkbox.addEventListener("change", () => {
        this.excludedNotePaths.delete(path);
        void this.refresh();
      });
    }
  }

  private renderOptionalAdditions(): void {
    const candidates = this.lastPlanInputs?.optionalCandidates ?? [];
    const disclosure = this.previewEl.createEl("details", { cls: "molbio-export-package-optional" });
    disclosure.open = this.optionalOpen;
    disclosure.createEl("summary", { text: `Optional additions (${candidates.length.toLocaleString()})` });
    disclosure.createEl("p", {
      cls: "molbio-notebook-muted",
      text: "The package includes the entry’s parts and their inputs. Search here to add another note.",
    });
    const search = disclosure.createEl("input", {
      attr: { type: "search", placeholder: "Find a note to add", "aria-label": "Find an optional note to add" },
    }) as HTMLInputElement;
    search.value = this.optionalSearch;
    const list = disclosure.createDiv({ cls: "molbio-export-package-optional-list" });
    const update = (): void => {
      this.optionalSearch = search.value;
      list.empty();
      const query = this.optionalSearch.trim().toLocaleLowerCase("en-US");
      const filtered = candidates.filter((candidate) => !query
        || candidate.title.toLocaleLowerCase("en-US").includes(query)
        || candidate.path.toLocaleLowerCase("en-US").includes(query));
      const visible = filtered.slice(0, 30);
      for (const candidate of visible) {
        const label = list.createEl("label", { cls: "molbio-export-package-optional-item" });
        const checkbox = label.createEl("input", { attr: { type: "checkbox", "aria-label": `Add ${candidate.title} to package` } }) as HTMLInputElement;
        const key = normalizeExportPath(candidate.path).toLocaleLowerCase("en-US");
        checkbox.checked = this.optionalPaths.has(key);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) {
            this.optionalPaths.add(key);
            this.excludedNotePaths.delete(key);
          }
          else this.optionalPaths.delete(key);
          void this.refresh();
        });
        label.createSpan({ text: `${candidate.title} · ${candidate.path}` });
      }
      if (filtered.length > visible.length || filtered.length === 0) list.createDiv({
        cls: "molbio-notebook-muted",
        text: filtered.length > visible.length
          ? `Showing ${visible.length} of ${filtered.length}. Search to narrow the list.`
          : "No matching notes.",
      });
    };
    search.addEventListener("input", update);
    disclosure.addEventListener("toggle", () => {
      this.optionalOpen = disclosure.open;
      if (disclosure.open) update();
    });
  }

  private async writePackage(): Promise<void> {
    if (!this.modalOpen || this.writeInFlight) return;
    if (this.completedPackage) { await this.openCompletedPackage(); return; }
    const previewInputs = this.lastPlanInputs;
    const reviewedPackagePlan = this.reviewedPackagePlan;
    if (!this.plan || !previewInputs || !reviewedPackagePlan) {
      setInlineStatus(this.statusEl, "Refresh the package preview before writing a package.", { error: true });
      setButtonDisabledReason(this.writeButton, true, "Refresh the package preview before writing a package.", this.statusEl);
      notify.warn("No export plan is available yet.");
      return;
    }
    const acceptedDecisions = this.getAcceptedPrivacyDecisions(this.plan);
    if (this.plan.plainTextOccurrences.some((occurrence) => (
      !occurrence.withheld && !this.acceptedPrivacyDecisions.has(notebookExportPrivacyDecisionKey(occurrence))
    ))) {
      this.updateWriteButtonState();
      notify.warn("Choose an action for every privacy match before writing this package.");
      return;
    }
    const previewOptions: ExportPackageSnapshotOptions = {
      includePrivate: previewInputs.includePrivate,
      pandocFriendly: previewInputs.pandocFriendly,
      includePlasmids: previewInputs.includePlasmids,
      includeGenBank: previewInputs.includeGenBank,
      includePrimers: previewInputs.includePrimers,
      includeStocks: previewInputs.includeStocks,
    };
    const writeGeneration = this.refreshGeneration.value;
    if (
      writeGeneration !== previewInputs.generation
      || this.includePrivate !== previewOptions.includePrivate
      || this.pandocFriendly !== previewOptions.pandocFriendly
      || this.includePlasmids !== previewOptions.includePlasmids
      || this.includeGenBank !== previewOptions.includeGenBank
      || this.includePrimers !== previewOptions.includePrimers
      || this.includeStocks !== previewOptions.includeStocks
    ) {
      setInlineStatus(this.statusEl, "Export options changed. Refresh the package preview before writing.", { error: true });
      setButtonDisabledReason(this.writeButton, true, "Refresh the package preview after changing export options.", this.statusEl);
      notify.warn("Export preview is stale; refresh before writing.");
      return;
    }
    this.writeInFlight = true;
    const writeAbortController = new AbortController();
    this.writeAbortController = writeAbortController;
    const writeSignal = writeAbortController.signal;
    // Surface per-file progress while writing the package, so the gap
    // between "Write" click and the success Notice doesn't look frozen on
    // large notebooks.
    const writeBtn = this.writeButton;
    const previousDisabled = writeBtn?.disabled ?? false;
    const previousAriaBusy = writeBtn?.getAttribute("aria-busy") ?? null;
    if (writeBtn) {
      writeBtn.disabled = true;
      writeBtn.setAttribute("aria-busy", "true");
    }
    // Keep the previewed root as the diagnostic anchor if the authoritative
    // refresh discovers that it became private between preview and write.
    const previewRoot = { path: previewInputs.root };
    const loader = showLoadingOverlay(this.previewEl, {
      text: "Preparing package…",
    });
    let reservedPackageFolder: string | null = null;
    let refreshedInputs: ExportPackagePlanSnapshot["inputs"] | null = null;
    this.lastObservedPrivacyChange = null;
    try {
      throwIfExportPackageCancelled(writeSignal);
      loader.update("Refreshing package inputs…");
      const snapshot = await (async (): Promise<ExportPackagePlanSnapshot | null> => {
        try {
          const snapshot = await this.buildPlanSnapshot(
            previewInputs.root,
            previewOptions,
            writeGeneration,
            writeSignal,
            previewInputs.omitPrivateReferences,
            previewInputs.scope,
            acceptedDecisions,
            previewInputs.datePublished,
          );
          return snapshot;
        } catch (error) {
          if (error instanceof ExportPackageRootExcludedError) {
            throw new ExportPackageRootExcludedError(previewRoot.path);
          }
          throw error;
        }
      })();
      throwIfExportPackageCancelled(writeSignal);
      if (!snapshot) throw new Error("No MolBio research-object notes found. Refresh the package preview before writing.");
      refreshedInputs = snapshot.inputs;
      if (
        this.refreshGeneration.value !== writeGeneration
        || this.includePrivate !== previewOptions.includePrivate
        || this.pandocFriendly !== previewOptions.pandocFriendly
        || this.includePlasmids !== previewOptions.includePlasmids
        || this.includeGenBank !== previewOptions.includeGenBank
        || this.includePrimers !== previewOptions.includePrimers
        || this.includeStocks !== previewOptions.includeStocks
      ) {
        throw new Error("Export options changed while the package snapshot was being refreshed. Refresh the package preview before writing.");
      }
      assertNotebookExportPrivacySnapshotUnchanged(
        exportPrivacySnapshotKey(previewInputs),
        exportPrivacySnapshotKey(snapshot.inputs),
      );
      const unanswered = snapshot.plan.plainTextOccurrences.filter((occurrence) => (
        !occurrence.withheld && !acceptedDecisions.some((decision) => notebookExportPrivacyDecisionKey(decision) === notebookExportPrivacyDecisionKey(occurrence))
      ));
      if (unanswered.length > 0) {
        const first = unanswered[0];
        throw new Error(`The privacy review changed. Review ${first.sourcePath}:${first.line} and refresh before writing.`);
      }
      this.plan = snapshot.plan;
      this.noteContents = snapshot.noteContents;
      this.lastPlanInputs = snapshot.inputs;

      const packageFolder = await reserveUnusedFolder(
        this.app,
        `${generatedFolder(this.app, "Exports")}/${safePackageFolderName(snapshot.inputs.rootTitle)}`,
        writeSignal,
      );
      reservedPackageFolder = packageFolder;
      // Bind the reserved basename into the already-verified
      // RO-Crate graph. The package-folder suffix affects that metadata only;
      // repeating privacy planning here would scan every report a second time.
      const rootFolderName = packageFolderBasename(packageFolder);
      throwIfExportPackageCancelled(writeSignal);
      const planForWrite = bindNotebookExportRootFolderName(snapshot.plan, {
        rootFolderName,
      });
      throwIfExportPackageCancelled(writeSignal);
      const refreshedPackagePlan = buildNotebookExportPackagePlan(planForWrite, {
        packageFolder,
        pandocFriendly: snapshot.inputs.pandocFriendly,
        includePrivate: snapshot.inputs.includePrivate,
        knownPrivateReferences: snapshot.inputs.knownPrivateReferences,
        resolveLinkpath: snapshot.inputs.resolveLinkpath,
        noteContents: snapshot.inputs.pandocFriendly ? snapshot.noteContents : undefined,
        privacyDecisions: acceptedDecisions,
      });
      // Source/privacy fences do not cover generated payloads. Compare every
      // path and byte, including metadata and the manifest, before writing
      // the exact plan that was reviewed. A destination race needs review.
      if (refreshedPackagePlan.entries.length !== reviewedPackagePlan.entries.length) {
        throw new Error("Package changed since preview; refresh Share and review it again.");
      }
      const reviewedEntries = new Map(reviewedPackagePlan.entries.map((entry) => [entry.packagePath, entry]));
      for (const entry of refreshedPackagePlan.entries) {
        const reviewed = reviewedEntries.get(entry.packagePath);
        const expected = reviewed && getNotebookExportEntryBytes(reviewed, reviewedPackagePlan.pandocFriendly === true);
        const current = getNotebookExportEntryBytes(entry, refreshedPackagePlan.pandocFriendly === true);
        if (!expected || !current || !bytesEqual(expected, current)) {
          throw new Error("Package changed since preview; refresh Share and review it again.");
        }
      }
      const packagePlan = reviewedPackagePlan;
      if (!snapshot.inputs.includePrivate) {
        assertNotebookExportProjectedPayloadsPublic(
          packagePlan.operationReportCopies.map((entry) => ({
            sourcePath: entry.sourcePath ?? entry.packagePath,
            bytes: getNotebookExportEntryBytes(entry, packagePlan.pandocFriendly === true),
          })),
          snapshot.inputs.knownPrivateReferences,
          acceptedDecisions,
        );
      }
      const total = packagePlan.entries.length;
      const metadataFile = await this.materializePackage(packagePlan, (index, entry) => {
        if (this.modalOpen) loader.update(`Writing ${index}/${total} — ${entry.name}`);
      }, writeSignal, async () => {
        throwIfExportPackageCancelled(writeSignal);
        await this.checkProjectMembershipAtCommit(snapshot.inputs, writeSignal);
        await this.waitForVaultPrivacyClassifications();
        // Vault and metadata events cover the full staged interval. Rebuilding
        // the export here repeated 5,000-report planning without adding a
        // stronger guarantee; a changed generation discards the staged files.
        this.assertVaultGenerationUnchanged(snapshot.inputs.vaultGeneration);
      });
      // The complete self-verified package now owns the reservation. Later UI
      // or activity-log failures must never remove a successfully committed
      // export.
      reservedPackageFolder = null;
      const entryFile = this.app.vault.getAbstractFileByPath(packagePlan.entryPath);
      const openedFile = entryFile instanceof TFile ? entryFile : metadataFile;
      const completed: NonNullable<ExportPackageModal["completedPackage"]> = this.completedPackage = {
        folder: packagePlan.packageFolder,
        entryPath: openedFile?.path ?? packagePlan.entryPath,
        openFailed: false,
      };
      notify.ok(`Created project package: ${packagePlan.packageFolder} (${total} file${total === 1 ? "" : "s"})`);
      throwIfExportPackageCancelled(writeSignal);
      if (!this.modalOpen) return;
      loader.hide();
      // Package members are immutable evidence after the exact
      // self-verification above. Activity logging refreshes compact
      // frontmatter fields on its target, so anchor provenance to the source
      // research note rather than ro-crate-metadata.json. The path guard also
      // fails closed if a stale preview ever points into the export folder.
      const activityAnchorPath = resolveExportActivityAnchorPath(
        snapshot.inputs.root,
        packagePlan.packageFolder,
      );
      const activityAnchor = activityAnchorPath
        ? this.app.vault.getAbstractFileByPath(activityAnchorPath)
        : null;
      if (activityAnchor instanceof TFile) {
        try {
          await logActivity(
            this.app,
            activityAnchor,
            "export-rocrate",
            `Project package written to ${packagePlan.packageFolder} (${total} file${total === 1 ? "" : "s"})`,
            "user",
            {
              displayName: this.plan.root.title,
              outputNotePath: packagePlan.packageFolder,
              fullOutputName: `${total} file${total === 1 ? "" : "s"}`,
              resultStatus: "succeeded",
            },
          );
        } catch {
          // logActivity already swallows its own errors; this catch is a
          // belt-and-braces guard against synchronous throws so the
          // success Notice + announce flow never gets short-circuited.
        }
      }
      throwIfExportPackageCancelled(writeSignal);
      if (!this.modalOpen) return;
      if (openedFile) {
        try {
          await revealWorkbenchFile(this.app, openedFile);
        } catch {
          completed.openFailed = true;
          this.showCompletedPackage();
          return;
        }
        throwIfExportPackageCancelled(writeSignal);
        if (!this.modalOpen) return;
      }
      this.announce(`Created project package: ${packagePlan.packageFolder}`);
      this.close();
    } catch (caught) {
      const cleanup = caught instanceof ExportPackageCleanupError ? caught : null;
      const error = cleanup ? cleanup.original : caught;
      const cleanupMessage = cleanup && [
        cleanup.retained.length ? `Partial export files remain: ${cleanup.retained.join(", ")}.` : "",
        cleanup.uncertain.length ? `Could not check these partial export paths: ${cleanup.uncertain.join(", ")}.` : "",
      ].filter(Boolean).join(" ");
      if (reservedPackageFolder) await deleteReservedFolderIfEmpty(this.app, reservedPackageFolder);
      if (this.modalOpen) loader.hide();
      if (!this.modalOpen || writeSignal.aborted || error instanceof ExportPackageCancelledError) {
        if (cleanupMessage) notify.warn(cleanupMessage);
        return;
      }
      if (
        error instanceof NotebookExportPrivacySnapshotChangedError
        || error instanceof ExportPackageRootExcludedError
        || error instanceof NotebookExportPrivacyError
      ) {
        const privacyMessage = this.describePrivacyChange(previewInputs, refreshedInputs, error);
        const message = cleanupMessage
          ? `${privacyMessage.replace(/; nothing was written\./i, ".")} ${cleanupMessage}`
          : privacyMessage;
        this.acceptedPrivacyDecisions.clear();
        this.plan = null;
        this.lastPlanInputs = null;
        setInlineStatus(this.statusEl, message, { error: true });
        setButtonDisabledReason(this.writeButton, true, "Refresh the preview and review the current privacy inputs before writing.", this.statusEl);
        this.previewEl.empty();
        this.previewEl.createEl("p", {
          cls: "molbio-notebook-muted",
          text: cleanupMessage ? "Refresh the preview to re-plan." : "Nothing was written. Refresh the preview to re-plan with the current privacy state.",
        });
        const actions = this.previewEl.createDiv({ cls: "molbio-notebook-detail-actions" });
        createActionButton(actions, { text: "Refresh preview", onClick: () => void this.refresh() });
        notify.warn(message);
        return;
      }
      if (error instanceof NotebookExportPrivacyError || error instanceof ArtifactScanError) {
        if (cleanupMessage) notify.warn(cleanupMessage);
        this.showRefreshFailure(error);
        return;
      }
      if (cleanupMessage) notify.warn(cleanupMessage);
      setInlineStatus(this.statusEl, "Export package write failed. Refresh the preview and try again.", { error: true });
      // Keep the persistent status and transient Notice on the same redacted
      // contract. Vault adapters can include machine-local paths or provider
      // details in their raw exception messages; those are not export UX.
      notify.error("Write export package", new Error(GENERIC_EXPORT_WRITE_FAILURE));
    } finally {
      this.writeInFlight = false;
      if (this.modalOpen && this.completedPackage) this.showCompletedPackage();
      if (this.modalOpen && writeBtn) {
        // A refresh owns the disabled state after it cancels a write. Do not
        // let the older write's finally block re-enable Write while the newer
        // preview is still being scanned.
        if (!writeSignal.aborted) writeBtn.disabled = this.completedPackage ? false : previousDisabled || !this.plan;
        if (previousAriaBusy === null) {
          writeBtn.removeAttribute("aria-busy");
        } else {
          writeBtn.setAttribute("aria-busy", previousAriaBusy);
        }
      }
      if (this.writeAbortController === writeAbortController) this.writeAbortController = null;
    }
  }

  private showCompletedPackage(): void {
    const completed = this.completedPackage;
    if (!completed || !this.modalOpen) return;
    const message = `Saved to ${completed.folder}.${completed.openFailed ? " Could not open the package." : ""}`;
    setInlineStatus(this.statusEl, message, { error: completed.openFailed });
    const createAnother = this.statusEl.createEl("button", { text: "Create another package", attr: { type: "button" } });
    createAnother.disabled = this.writeInFlight;
    createAnother.addEventListener("click", () => {
        this.completedPackage = null;
        if (this.writeButton) this.writeButton.setText("Write package");
        void this.refresh();
      });
    if (this.writeButton) {
      this.writeButton.setText("Open saved package");
      setButtonDisabledReason(this.writeButton, false, "");
    }
  }

  private async openCompletedPackage(): Promise<void> {
    const completed = this.completedPackage;
    if (!completed || this.writeInFlight) return;
    const file = this.app.vault.getAbstractFileByPath(completed.entryPath);
    try {
      if (!(file instanceof TFile)) throw new Error("Saved package entry is unavailable.");
      await revealWorkbenchFile(this.app, file);
      notify.ok(`Opened saved package: ${completed.folder}`);
      this.close();
    } catch {
      completed.openFailed = true;
      this.showCompletedPackage();
    }
  }

  private describePrivacyChange(
    preview: NonNullable<ExportPackagePlanSnapshot["inputs"]>,
    current: ExportPackagePlanSnapshot["inputs"] | null,
    error: unknown,
  ): string {
    if (this.lastObservedPrivacyChange) {
      const change = this.lastObservedPrivacyChange;
      const oldNote = preview.notes.find((note) => normalizeExportPath(note.path) === change.path);
      const label = oldNote?.object.title ?? basenameOf(change.path);
      return exportPrivacyChangeMessage(label, change.isPrivate);
    }
    const previewByPath = new Map(preview.notes.map((note) => [normalizeExportPath(note.path), note]));
    const currentNotes: Array<Pick<NotebookExportNoteFact, "path" | "object" | "private" | "frontmatter">> = current?.notes ?? [...this.exportNoteFacts].map(([path, facts]) => ({
      path,
      object: { kind: "artifact", title: facts.candidate?.title ?? basenameOf(path) } as ResearchObject,
      private: facts.private,
    }));
    for (const note of currentNotes) {
      const previous = previewByPath.get(normalizeExportPath(note.path));
      if (previous && Boolean(previous.private || isResearchFrontmatterPrivate(previous.frontmatter)) !== Boolean(note.private || isResearchFrontmatterPrivate(note.frontmatter))) {
        const becamePrivate = Boolean(note.private || isResearchFrontmatterPrivate(note.frontmatter));
        return exportPrivacyChangeMessage(note.object.title || basenameOf(note.path), becamePrivate);
      }
    }
    if (error instanceof ExportPackageRootExcludedError) {
      const root = preview.notes.find((note) => normalizeExportPath(note.path) === normalizeExportPath(error.rootPath));
      return exportPrivacyChangeMessage(root?.object.title || basenameOf(error.rootPath), true);
    }
    if (error instanceof NotebookExportPrivacyError && error.target) {
      return `A privacy change exposed the link to ${error.target} during export; nothing was written. Refresh the preview to re-plan.`;
    }
    return "Privacy inputs changed during export; nothing was written. Refresh the preview to re-plan.";
  }

  private async materializePackage(
    packagePlan: NotebookExportPackagePlan,
    onProgress?: (index: number, entry: NotebookExportPackageEntry) => void,
    signal?: AbortSignal,
    beforeCommit?: () => Promise<void>,
  ): Promise<TFile | null> {
    if (signal) throwIfExportPackageCancelled(signal);
    // writePackage atomically reserves the root folder under its path lease.
    // Treat it as attempt-owned so a failed materialization removes it once
    // all created child folders have been rolled back.
    const createdFolders: string[] = [packagePlan.packageFolder];
    const lockPaths = [
      packagePlan.packageFolder,
      ...packagePlan.entries.flatMap((entry) => [
        entry.packagePath,
        ...(entry.sourcePath ? [entry.sourcePath] : []),
        ...(entry.generatedFrom ? [entry.generatedFrom.path] : []),
      ]),
      ...packagePlan.entries.flatMap((entry) => folderAncestorsForPath(entry.packagePath)),
    ];
    return withVaultPathLocks(
      this.app.vault as unknown as object,
      [...new Set(lockPaths)].map(vaultPathLockKey),
      async () => {
        try {
          if (signal) throwIfExportPackageCancelled(signal);
          // Fence every reviewed AB1 source before the first package file is
          // created, including metadata that precedes artifacts in the plan.
          for (const entry of packagePlan.artifactCopies) {
            if (!/\.(?:ab1|abi)$/i.test(entry.sourcePath ?? "")) continue;
            const source = this.app.vault.getAbstractFileByPath(entry.sourcePath!);
            if (!(source instanceof TFile) || !entry.sourceChecksum
              || sha256HexFromBytes(await this.app.vault.readBinary(source)) !== entry.sourceChecksum) {
              throw new Error(`Artifact changed while writing export package: ${entry.sourcePath}. Refresh the package preview before writing.`);
            }
            if (signal) throwIfExportPackageCancelled(signal);
          }
          await ensureFolderPath(this.app, packagePlan.packageFolder, createdFolders);
          return await this.materializePackageLocked(packagePlan, createdFolders, onProgress, signal, beforeCommit);
        } catch (error) {
          await deleteCreatedFoldersIfEmpty(this.app, createdFolders);
          throw error;
        }
      },
    );
  }

  private async materializePackageLocked(
    packagePlan: NotebookExportPackagePlan,
    createdFolders: string[],
    onProgress?: (index: number, entry: NotebookExportPackageEntry) => void,
    signal?: AbortSignal,
    beforeCommit?: () => Promise<void>,
  ): Promise<TFile | null> {
    let metadataFile: TFile | null = null;
    // Track every file path we successfully wrote so we can
    // roll the partial package back if a later write fails. Without this
    // a single mid-loop failure (disk full, locked file, permission
    // denied) would leave a half-populated package folder that
    // looks like a real export and pollutes the vault. We append after
    // each `vault.create*` call rather than before so a failed create
    // isn't recorded for cleanup that never happened.
    const writtenPaths: string[] = [];
    const materializedBytes = new Map<string, ArrayBuffer | Uint8Array>();
    const expectedBytes = new Map<string, ArrayBuffer | Uint8Array>();
    try {
      for (let i = 0; i < packagePlan.entries.length; i++) {
        if (signal) throwIfExportPackageCancelled(signal);
        const entry = packagePlan.entries[i];
        onProgress?.(i + 1, entry);
        if (signal) throwIfExportPackageCancelled(signal);
        await ensureParentFolder(this.app, entry.packagePath, createdFolders);
        const payload = getNotebookExportEntryBytes(entry, packagePlan.pandocFriendly === true);
        if (entry.kind === "metadata" || entry.kind === "manifest" || entry.kind === "readme" || entry.kind === "csl-references" || entry.kind === "pandoc-defaults" || entry.kind === "pandoc-filter") {
          if (!payload) throw new Error(`Generated export entry is missing its exact payload: ${entry.name}`);
          if (signal) throwIfExportPackageCancelled(signal);
          const file = await this.app.vault.create(entry.packagePath, entry.content ?? "");
          writtenPaths.push(entry.packagePath);
          if (entry.kind === "metadata") metadataFile = file;
          expectedBytes.set(entry.packagePath, toArrayBuffer(payload));
        } else {
          const copied = await this.copySourceEntry(entry, packagePlan.pandocFriendly === true, signal, packagePlan.entries);
          writtenPaths.push(entry.packagePath);
          expectedBytes.set(entry.packagePath, toArrayBuffer(copied));
        }
        const emitted = this.app.vault.getAbstractFileByPath(entry.packagePath);
        if (!(emitted instanceof TFile)) throw new Error(`Materialized package file is unavailable for verification: ${entry.packagePath}`);
        materializedBytes.set(entry.packagePath, await this.app.vault.readBinary(emitted));
        // A close/refresh can arrive while the final vault.create call is in
        // progress. Check again before leaving the materializer so the local
        // compensation path removes that last created file as well.
        if (signal) throwIfExportPackageCancelled(signal);
      }
      if (signal) throwIfExportPackageCancelled(signal);
      // Verify every exact emitted byte, manifest checksum/path row, and
      // RO-Crate internal artifact reference before reporting success.
      assertNotebookExportPackageSelfVerified(packagePlan, materializedBytes);
      if (beforeCommit) {
        if (signal) throwIfExportPackageCancelled(signal);
        await beforeCommit();
        if (signal) throwIfExportPackageCancelled(signal);
      }
      return metadataFile;
    } catch (err) {
      // Best-effort rollback of partial writes. Reverse
      // order so children come down before their parent folder; any
      // delete that throws (file already gone, etc.) is swallowed so a
      // cleanup hiccup doesn't mask the original write error. Finally,
      // try to drop the package folder itself if it ended up empty
      // because the very first write blew up before any child landed.
      for (const path of [...writtenPaths].reverse()) {
        try {
          const file = this.app.vault.getAbstractFileByPath(path);
          const expected = expectedBytes.get(path);
          if (!(file instanceof TFile) || !expected) continue;
          // A concurrent writer may have edited a package member after our
          // create. Delete only when the exact bytes we intended are still
          // present; never remove a newer user edit during compensation.
          const current = await this.app.vault.readBinary(file);
          if (bytesEqual(current, expected)) await this.app.vault.delete(file, true);
        } catch {
          // best effort
        }
      }
      await deleteCreatedFoldersIfEmpty(this.app, createdFolders);
      const retained: string[] = [];
      const uncertain: string[] = [];
      for (const path of writtenPaths) {
        try {
          if (this.app.vault.getAbstractFileByPath(path)) retained.push(path);
        } catch {
          uncertain.push(path);
        }
      }
      if (retained.length || uncertain.length) throw new ExportPackageCleanupError(err, retained, uncertain);
      throw err;
    }
  }

  private async copySourceEntry(
    entry: NotebookExportPackageEntry,
    pandocFriendly: boolean,
    signal?: AbortSignal,
    entries: readonly NotebookExportPackageEntry[] = this.reviewedPackagePlan?.entries ?? [],
  ): Promise<ArrayBuffer | Uint8Array> {
    if (signal) throwIfExportPackageCancelled(signal);
    if (entry.generatedFrom) {
      if (entry.kind !== "artifact") throw new Error(`Generated package entry is not an artifact: ${entry.name}`);
      const gel = entry.mimeType === "image/svg+xml";
      const owner = this.app.vault.getAbstractFileByPath(entry.generatedFrom.path);
      if (!(owner instanceof TFile)) throw new Error(`Generated artifact source is no longer available: ${entry.generatedFrom.path}`);
      const ownerBytes = await this.app.vault.readBinary(owner);
      const ownerChecksum = sha256HexFromBytes(ownerBytes);
      const expectedOwnerRevision = normalizeRevision(entry.generatedFrom.revision);
      if (!expectedOwnerRevision || expectedOwnerRevision !== `sha256:${ownerChecksum}`) {
        throw new Error(`Generated artifact source changed while writing export package: ${entry.generatedFrom.path}. Refresh the package preview before writing.`);
      }
      const generatedBytes = getNotebookExportEntryBytes(entry, pandocFriendly);
      if (!generatedBytes) throw new Error(`Generated artifact bytes are unavailable: ${entry.name}`);
      const generatedChecksum = sha256HexFromBytes(generatedBytes);
      const expectedChecksum = normalizeSha256Hex(entry.packageChecksum);
      if (!expectedChecksum || generatedChecksum !== expectedChecksum) {
        throw new Error(`Generated artifact checksum is invalid: ${entry.name}`);
      }
      // A gel's PDF is drawn from its SVG alone: the SVG takes the scan and
      // must redraw these exact bytes.
      const drawnFrom = entry.mimeType === "application/pdf" ? entries.find(other => other.generatedFrom?.path === entry.generatedFrom!.path
        && other.mimeType === "image/svg+xml" && other.packagePath.replace(/\.svg$/, ".pdf") === entry.packagePath) : undefined;
      const svg = drawnFrom && getNotebookExportEntryBytes(drawnFrom, pandocFriendly);
      if (entry.mimeType === "application/pdf" && (!svg || digestGelExportPdf(new TextDecoder().decode(svg)) !== new TextDecoder().decode(generatedBytes))) {
        throw new Error(`Generated artifact checksum is invalid: ${entry.name}`);
      }
      scanAuthoritativeArtifactBytes({
        path: entry.sourcePath ?? entry.name,
        name: entry.name,
        extension: gel || svg ? "svg" : "gb",
        mimeType: gel || svg ? "image/svg+xml" : "chemical/x-genbank",
        bytes: svg || generatedBytes,
        revision: `sha256:${svg ? sha256HexFromBytes(svg) : generatedChecksum}`,
      });
      if (signal) throwIfExportPackageCancelled(signal);
      const payload = toArrayBuffer(generatedBytes);
      await this.app.vault.createBinary(entry.packagePath, payload);
      return payload;
    }
    const sourcePath = entry.sourcePath;
    if (!sourcePath) throw new Error(`Package entry is missing a source path: ${entry.name}`);
    const source = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(source instanceof TFile)) throw new Error(`Source file not found: ${sourcePath}`);
    const artifact = entry.kind === "artifact";
    if (artifact && !isShareableArtifactSource(sourcePath)) {
      throw new Error(`Managed export artifact cannot be included in another export: ${sourcePath}`);
    }
    // Notes and artifacts share the same authoritative source fence. The
    // original checksum/revision is checked before either kind writes bytes.
    const noun = artifact ? "Artifact" : "Research note";
    const currentBytes = await this.app.vault.readBinary(source);
    const currentChecksum = sha256HexFromBytes(currentBytes);
    const expectedChecksumValue = entry.sourceChecksum ?? entry.checksum;
    const expectedChecksum = normalizeSha256Hex(expectedChecksumValue);
    if (expectedChecksumValue !== undefined && !expectedChecksum) {
      throw new Error(`${noun} source checksum is not a valid SHA-256: ${sourcePath}`);
    }
    const expectedRevision = normalizeRevision(entry.revision);
    if (entry.revision !== undefined && !expectedRevision) {
      throw new Error(`${noun} source revision is not a valid SHA-256 revision: ${sourcePath}`);
    }
    if (!expectedChecksum && !expectedRevision) {
      throw new Error(`${noun} source checksum or revision is required before export: ${sourcePath}`);
    }
    if (expectedChecksum && currentChecksum !== expectedChecksum) {
      throw new Error(`${noun} changed while writing export package: ${sourcePath}. Refresh the package preview before writing.`);
    }
    if (expectedRevision && expectedRevision !== `sha256:${currentChecksum}`) {
      throw new Error(`${artifact ? "Artifact revision" : noun} changed while writing export package: ${sourcePath}. Refresh the package preview before writing.`);
    }
    let bytes = toArrayBuffer(currentBytes);
    if (artifact) {
      const planned = getNotebookExportEntryBytes(entry, pandocFriendly);
      if (/\.(?:ab1|abi)$/i.test(sourcePath)) {
        const sanitized = prepareNotebookExportArtifactTransfer({ path: sourcePath, name: source.name, extension: source.extension, bytes }, basenameWithoutExtension(entry.packagePath));
        if (!entry.sourceChecksum || !planned || !bytesEqual(planned, sanitized.bytes)) {
          throw new Error(`ABIF transfer copy changed since preview: ${entry.name}. Refresh the package preview before writing.`);
        }
      }
      if (!planned || sha256HexFromBytes(planned) !== entry.packageChecksum) {
        throw new Error(`Artifact transfer copy changed since preview: ${entry.name}. Refresh the package preview before writing.`);
      }
      bytes = toArrayBuffer(planned);
      scanAuthoritativeArtifactBytes({
        path: sourcePath,
        name: source.name,
        extension: source.extension,
        bytes,
        revision: `sha256:${sha256HexFromBytes(bytes)}`,
      });
      if (signal) throwIfExportPackageCancelled(signal);
      await this.app.vault.createBinary(entry.packagePath, bytes);
      return bytes;
    }
    // Default-public redaction and Pandoc both emit the exact planned bytes.
    // Byte comparison also preserves a source BOM on unchanged note copies.
    const plannedBytes = getNotebookExportEntryBytes(entry, pandocFriendly);
    const payload = plannedBytes && !bytesEqual(plannedBytes, bytes) ? toArrayBuffer(plannedBytes) : bytes;
    if (signal) throwIfExportPackageCancelled(signal);
    await this.app.vault.createBinary(entry.packagePath, payload);
    return payload;
  }
}

function parseCapturedFrontmatter(content: string, path: string): Record<string, unknown> | undefined {
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*\r?\n|$)/);
  if (!match) return undefined;
  const document = parseDocument(match[1], {
    version: "1.2",
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: true,
    logLevel: "silent",
  });
  if (document.errors.length > 0) {
    throw new Error(`Research note ${path} has unreadable YAML frontmatter: ${document.errors.map((error: Error) => error.message).join("; ")}`);
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 50 });
  } catch (error) {
    throw new Error(`Research note ${path} has unreadable YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Research note ${path} has unreadable YAML frontmatter.`);
  }
  return value as Record<string, unknown>;
}

/** Earlier packages and exports never feed a package; a loose saved figure can. */
function isShareableArtifactSource(path: string): boolean {
  return !isManagedExportPath(path) || isShareableManagedExportFigure(path);
}

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesEqual(left: ArrayBuffer | Uint8Array, right: ArrayBuffer | Uint8Array): boolean {
  const leftBytes = left instanceof Uint8Array ? left : new Uint8Array(left);
  const rightBytes = right instanceof Uint8Array ? right : new Uint8Array(right);
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  for (let index = 0; index < leftBytes.byteLength; index++) {
    if (leftBytes[index] !== rightBytes[index]) return false;
  }
  return true;
}

function researchObjectFromFrontmatter(file: TFile, fm: Record<string, unknown> | undefined, projectEntry = false): ResearchObject | null {
  const researchKind = researchKindFromFrontmatter(fm);
  const operationReport = isOperationReportFrontmatter(fm);
  // Operation reports intentionally use `molbio-kind`, not
  // `molbio-research-kind`. Keep them in the export graph as a typed result
  // object while retaining `notebookKind: operation-report` on the note fact.
  const entryKind = projectEntry ? classifyNotebookKind({ frontmatter: fm }) : undefined;
  const kind = isResearchNoteKind(researchKind) ? researchKind : isResearchNoteKind(entryKind) ? entryKind : projectEntry ? "artifact" : operationReport ? "result" : isExportablePlasmidFrontmatter(fm) ? "material" : undefined;
  if (!kind) return null;
  const sensitivityValue = firstFrontmatterString(fm, [
    "molbio-sensitivity",
    "sensitivity",
    "research-sensitivity",
    "research_sensitivity",
    "researchSensitivity",
    "molbio_sensitivity",
    "molbioSensitivity",
  ]);
  let sensitivity: ReturnType<typeof normalizeResearchSensitivity>;
  try {
    sensitivity = normalizeResearchSensitivity(sensitivityValue);
  } catch {
    // Unknown sensitivity labels remain private through the shared
    // frontmatter gate; do not turn a legacy label into a scan failure.
    sensitivity = undefined;
  }
  return {
    kind,
    id: readMolBioId(fm) ?? undefined,
    // Legacy research notes often used `name` instead of `title`; preserve
    // that human-authored identity before falling back to the file basename.
    title: asString(fm?.title) ?? asString(fm?.name) ?? file.basename,
    summary: asString(fm?.summary),
    // `created`/`updated` are date-only in newer generated notes, while
    // legacy notebook notes carry the lossless ISO value in `created_at` /
    // `updated_at`. Prefer the full-precision aliases whenever present.
    createdAt: firstFrontmatterString(fm, ["created_at", "createdAt", "created-at", "created"]),
    updatedAt: firstFrontmatterString(fm, ["updated_at", "updatedAt", "updated-at", "updated"]),
    status: asString(fm?.["molbio-status"]) ?? asString(fm?.status) ?? "draft",
    sensitivity,
    private: isResearchFrontmatterPrivate(fm) || sensitivity !== undefined && sensitivity !== "public",
    tags: stringList(fm?.tags),
    project: asString(fm?.project),
    source: asString(fm?.source),
    doi: asString(fm?.doi),
    citekey: asString(fm?.citekey),
    citation: researchCitationFromCapturedFrontmatter(fm),
    artifacts: artifactList(fm?.artifacts),
    links: [...linkList(fm?.links), ...frontmatterParentLinks(fm)],
    modules: stringList(fm?.modules),
  };
}

function supplementalResearchObjectFromFrontmatter(
  file: TFile,
  fm: Record<string, unknown> | undefined,
  candidate: ExportNoteCandidate | undefined,
): ResearchObject | null {
  if (!candidate || !["primer-library", "primer", "stock", "protein", "alignment"].includes(candidate.category)) return null;
  return {
    kind: candidate.category === "alignment" ? "dataset" : "material",
    title: candidate.category === "stock"
      ? asString(fm?.title) ?? asString(fm?.name) ?? "Inventory stock"
      : asString(fm?.title) ?? asString(fm?.name) ?? file.basename,
    // Libraries often have no molbio_id. Their equal display names must not
    // collide in RO-Crate when a project uses both sample and user primers.
    // This export-only identity contains no source path and changes no note.
    id: candidate.category === "stock" ? undefined : candidate.id
      ?? (candidate.category === "primer-library"
        ? `export-note-${sha256HexFromBytes(new TextEncoder().encode(normalizeExportPath(file.path)))}`
        : undefined),
    artifacts: [],
    links: [],
  };
}

function operationReportFromFrontmatter(
  fm: Record<string, unknown> | undefined,
): NotebookExportOperationReportFact | undefined {
  if (!isOperationReportFrontmatter(fm)) return undefined;
  const richArtifacts = fm?.["molbio-artifacts"];
  const rawArtifacts = Array.isArray(richArtifacts) && richArtifacts.length > 0
    ? richArtifacts
    : fm?.artifacts;
  const artifacts = operationArtifactList(rawArtifacts);
  return {
    operationName: firstFrontmatterString(fm, ["operation", "operationName", "molbio-operation"]),
    status: firstFrontmatterString(fm, ["operation_status", "operation-status", "molbio-operation-status"]),
    artifacts: artifacts.length > 0 ? artifacts : undefined,
  };
}

function operationArtifactList(value: unknown): NotebookExportOperationArtifactFact[] {
  const entries = Array.isArray(value) ? value : value == null ? [] : [value];
  return entries.flatMap((entry) => {
    if (typeof entry === "string") {
      const path = asString(entry);
      return path ? [{ name: basenameOf(path), path }] : [];
    }
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const path = asString(raw.path) ?? asString(raw.href);
    const name = asString(raw.name) ?? asString(raw.label) ?? (path ? basenameOf(path) : undefined);
    if (!name && !path) return [];
    const artifact: NotebookExportOperationArtifactFact = {
      label: asString(raw.label),
      name: name ?? path,
      path,
      href: asString(raw.href),
      kind: asString(raw.kind),
      mime: asString(raw.mime),
      mimeType: asString(raw.mimeType),
      sha256: asString(raw.sha256),
      checksum: asString(raw.checksum),
      source: asString(raw.source),
      role: asString(raw.role),
      description: asString(raw.description),
      sensitivity: normalizeArtifactSensitivity(raw.sensitivity),
      private: raw.private === true,
    };
    return [artifact];
  });
}

function frontmatterParentLinks(fm: Record<string, unknown> | undefined): ResearchObjectLink[] {
  if (!fm) return [];
  const out: ResearchObjectLink[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (typeof value !== "string") return;
    const scalar = value.trim();
    // The lightweight discovery pass intentionally keeps YAML values as
    // strings. Expand a compact `[Root, Other]` parent list here so reverse
    // operation-report adjacency is complete before any strict parse; a
    // wikilink scalar `[[Root]]` must remain a single target.
    if (scalar.startsWith("[") && scalar.endsWith("]") && !scalar.startsWith("[[")) {
      let item = "";
      let quote = "";
      for (const character of scalar.slice(1, -1)) {
        if ((character === "\"" || character === "'") && (!quote || quote === character)) {
          quote = quote ? "" : character;
          item += character;
        } else if (character === "," && !quote) {
          add(item);
          item = "";
        } else {
          item += character;
        }
      }
      add(item);
      return;
    }
    const target = scalar
      .replace(/^(\"|')(.*)\1$/, "$2")
      .replace(/^\[\[/, "")
      .replace(/\]\]$/, "")
      .split("|", 1)[0]
      .trim();
    if (!target || isDateOnlyLinkTarget(target)) return;
    const key = target.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ relation: "derived-from", target });
  };
  for (const key of [
    ...PARENT_KEYS,
    ...DERIVED_KEYS,
    "molbio-source-note",
    "source_note",
    "source-note",
    "source_plasmid",
    "source-plasmid",
    "molbio-source-plasmid",
    "source_plasmid_id",
  ]) add(frontmatterValue(fm, key));
  // `target` is the compact operation-report form. Keep it scoped to that
  // note kind so an unrelated research object cannot widen export closure by
  // declaring a generic frontmatter field with the same name.
  if (isOperationReportFrontmatter(fm)) add(fm.target);
  return out;
}

function firstFrontmatterString(
  fm: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!fm) return undefined;
  for (const key of keys) {
    const value = asString(fm[key]);
    if (value) return value;
  }
  return undefined;
}

function artifactList(value: unknown): ResearchArtifact[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const name = asString(raw.name) ?? asString(raw.filename) ?? asString(raw.path);
    if (!name) return [];
    return [{
      name,
      id: asString(raw.id),
      path: asString(raw.path),
      filename: asString(raw.filename),
      checksum: asString(raw.checksum) ?? asString(raw.sha256),
      mimeType: asString(raw.mimeType),
      sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : undefined,
      sensitivity: normalizeArtifactSensitivity(raw.sensitivity),
      private: raw.private === true,
    }];
  });
}


function linkList(value: unknown): ResearchObjectLink[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const relation = asString(raw.relation);
    const target = asString(raw.target);
    if (!relation || !target || isDateOnlyLinkTarget(target)) return [];
    return [{ relation, target, label: asString(raw.label) }];
  });
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string") return value.split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean);
  return [];
}

function normalizeExportTag(value: string): string {
  return value.trim().replace(/^#+/, "").toLocaleLowerCase("en-US");
}

function cloneExportScope(scope: ExportPackageScopeState): ExportPackageScopeState {
  return {
    mode: scope.mode,
    projectEntriesFor: scope.projectEntriesFor,
    tag: scope.tag,
    librarySelectionPaths: [...scope.librarySelectionPaths],
    rootPaths: [...scope.rootPaths],
    optionalPaths: [...scope.optionalPaths],
    excludedNotePaths: [...(scope.excludedNotePaths ?? [])],
  };
}


function normalizeArtifactSensitivity(value: unknown): ReturnType<typeof normalizeResearchSensitivity> {
  if (typeof value !== "string") return undefined;
  try {
    return normalizeResearchSensitivity(value);
  } catch {
    // Unknown labels fail closed at the note-level privacy gate; malformed
    // artifact labels are retained as private by the edge index below.
    return "private";
  }
}

function packageMetric(parent: HTMLElement, label: string, value: string): void {
  // a tile reading 0 ("0 Primers", "0 Excluded files") says nothing; the package holds what the others show.
  if (value === "0") return;
  const item = parent.createDiv({ cls: "molbio-export-package-metric" });
  item.createDiv({
    cls: "molbio-export-package-metric-value",
    text: value,
    attr: { "aria-description": value, "data-full-text": value },
  });
  item.createDiv({ cls: "molbio-export-package-metric-label", text: label });
}

function appendPackageCell(
  row: HTMLElement,
  label: string,
  value: string,
  cls: string,
  variant: "kind" | "path" | "source" | "checksum",
  fullValue = value,
): void {
  const cell = row.createEl("td", {
    cls,
    attr: {
      "data-label": label,
      "data-full-text": fullValue || value,
      "aria-label": `${label}: ${fullValue || value}`,
    },
  });
  if (variant === "kind") {
    cell.createSpan({ cls: "molbio-export-package-kind", text: value });
    return;
  }
  if (variant === "source") {
    const [name, sourcePath] = value.split("\n", 2);
    cell.createSpan({ cls: "molbio-export-package-name", text: name || "—" });
    if (sourcePath) {
      cell.createSpan({ cls: "molbio-export-package-source-path", text: sourcePath });
    }
    return;
  }
  cell.createSpan({
    cls: variant === "checksum"
      ? "molbio-export-package-checksum"
      : "molbio-export-package-path",
    text: value || "—",
  });
}

function shortChecksum(value: string | undefined): string {
  if (!value) return "—";
  const clean = value.trim();
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-6)}`;
}

function normalizeSha256Hex(value: string | undefined): string | null {
  const clean = value?.trim().toLowerCase().replace(/^sha-?256[:=]\s*/, "") ?? "";
  return /^[a-f0-9]{64}$/.test(clean) ? clean : null;
}

function normalizeRevision(value: string | undefined): string | null {
  const clean = value?.trim().toLowerCase().replace(/^"|"$/g, "") ?? "";
  return /^sha256:[a-f0-9]{64}$/.test(clean) ? clean : null;
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

async function ensureFolderPath(app: App, folder: string, createdFolders?: string[]): Promise<void> {
  const parts = folder.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    await ensureFolder(app, current, createdFolders);
  }
}

function folderAncestorsForPath(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  const ancestors: string[] = [];
  let current = "";
  for (let index = 0; index < parts.length - 1; index++) {
    current = current ? `${current}/${parts[index]}` : parts[index];
    ancestors.push(current);
  }
  return ancestors;
}

async function ensureParentFolder(app: App, filePath: string, createdFolders?: string[]): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  await ensureFolderPath(app, filePath.slice(0, slash), createdFolders);
}

async function ensureFolder(app: App, folder: string, createdFolders?: string[]): Promise<void> {
  const existing = app.vault.getAbstractFileByPath(folder);
  if (!existing) {
    await app.vault.createFolder(folder);
    createdFolders?.push(folder);
    return;
  }
  if (!(existing instanceof TFolder)) throw new Error(`${folder} exists but is not a folder`);
}

async function deleteCreatedFoldersIfEmpty(app: App, folders: string[]): Promise<void> {
  const unique = [...new Set(folders)].sort((a, b) => b.length - a.length);
  for (const path of unique) {
    try {
      const folder = app.vault.getAbstractFileByPath(path);
      if (folder instanceof TFolder) {
        await deleteEmptyExportFolder(app, folder);
      }
    } catch {
      // best effort rollback; never mask the original package write error
    }
  }
}

async function deleteEmptyExportFolder(app: App, folder: TFolder): Promise<void> {
  const adapter = app.vault.adapter as typeof app.vault.adapter & {
    getBasePath?: () => string;
    getFullPath?: (path: string) => string;
  };
  // Desktop rmdir(false) uses fs.rm(recursive:false), which rejects even an
  // empty directory. Native rmdir remains atomic and refuses concurrent files.
  if (typeof adapter?.getBasePath === "function" && typeof adapter.getFullPath === "function") await rmdir(adapter.getFullPath(folder.path));
  else if (folder.children.length === 0) await app.vault.delete(folder, false);
}

async function reserveUnusedFolder(app: App, folder: string, signal?: AbortSignal): Promise<string> {
  const exportFolder = folder.slice(0, folder.lastIndexOf("/"));
  for (let index = 1; index < 10_000; index += 1) {
    if (signal) throwIfExportPackageCancelled(signal);
    const suffix = index === 1 ? "" : `-${index}`;
    const candidate = `${folder}${suffix}`;
    const reserved = await withVaultPathLocks(
      app.vault as unknown as object,
      [vaultPathLockKey(exportFolder), vaultPathLockKey(candidate)],
      async () => {
        if (signal) throwIfExportPackageCancelled(signal);
        if (app.vault.getAbstractFileByPath(candidate)) return false;
        await ensureFolderPath(app, exportFolder);
        // Folder creation is the allocation commit. A concurrent cooperative
        // exporter cannot select the same candidate after this lease releases.
        await app.vault.createFolder(candidate);
        return true;
      },
    );
    if (reserved) return candidate;
  }
  throw new Error("Could not allocate a collision-safe export package folder.");
}

async function deleteReservedFolderIfEmpty(app: App, folder: string): Promise<void> {
  await withVaultPathLocks(
    app.vault as unknown as object,
    [vaultPathLockKey(folder)],
    async () => {
      const reserved = app.vault.getAbstractFileByPath(folder);
      if (reserved instanceof TFolder && reserved.children.length === 0) {
        await deleteEmptyExportFolder(app, reserved);
      }
    },
  );
}

// The resolved folder is the full vault-relative path
// (e.g. `MolBio/Exports/MyExport-2`); the RO-Crate metadata wants the
// basename only (`MyExport-2`) for the root `@id` / `name` because the
// folder itself is the dataset's anchor.
function packageFolderBasename(folder: string): string {
  const slash = folder.lastIndexOf("/");
  return slash >= 0 ? folder.slice(slash + 1) : folder;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeExportPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

function exportPrivacySnapshotKey(inputs: ExportPackagePlanSnapshot["inputs"]): string {
  const privateReferences = inputs.knownPrivateReferences.map((reference) => ({
    path: normalizeExportPath(reference.path),
    id: reference.id ?? "",
    title: reference.title ?? "",
    aliases: [...(reference.aliases ?? [])].sort(),
    privateText: reference.privateText
      ? sha256HexFromBytes(new TextEncoder().encode(reference.privateText))
      : "",
  })).sort((left, right) => left.path.localeCompare(right.path));
  const privateArtifacts = inputs.knownPrivateArtifacts.map((artifact) => ({
    ownerPath: normalizeExportPath(artifact.ownerPath),
    path: normalizeExportPath(artifact.path ?? ""),
    filename: artifact.filename ?? "",
    name: artifact.name ?? "",
    id: artifact.id ?? "",
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const resolverResults = inputs.resolverResults.map((result) => ({
    sourcePath: normalizeExportPath(result.sourcePath),
    target: result.target,
    path: result.path ? normalizeExportPath(result.path) : "",
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return JSON.stringify({
    root: normalizeExportPath(inputs.root),
    rootPaths: inputs.rootPaths.map(normalizeExportPath),
    rootTitle: inputs.rootTitle,
    scope: {
      mode: inputs.scope.mode,
      tag: normalizeExportTag(inputs.scope.tag),
      projectEntriesFor: inputs.scope.projectEntriesFor,
      projectEntryPaths: inputs.scope.projectEntryPaths,
      librarySelectionPaths: inputs.scope.librarySelectionPaths.map(normalizeExportPath).sort(),
      optionalPaths: inputs.scope.optionalPaths.map(normalizeExportPath).sort(),
      excludedNotePaths: (inputs.scope.excludedNotePaths ?? []).map(normalizeExportPath).sort(),
    },
    includePrivate: inputs.includePrivate,
    pandocFriendly: inputs.pandocFriendly,
    includePlasmids: inputs.includePlasmids,
    includeGenBank: inputs.includeGenBank,
    includePrimers: inputs.includePrimers,
    includeStocks: inputs.includeStocks,
    notes: inputs.notes.map((note) => ({
      path: normalizeExportPath(note.path),
      revision: note.revision ?? note.checksum ?? "",
      private: note.private === true || note.object.private === true,
      id: note.object.id ?? "",
      title: note.object.title,
      aliases: [...(note.aliases ?? [])].sort(),
    })).sort((left, right) => left.path.localeCompare(right.path)),
    files: inputs.files.map((file) => ({
      path: normalizeExportPath(file.path),
      revision: file.revision ?? file.checksum ?? "",
      sourceChecksum: file.sourceChecksum ?? "",
      private: file.private === true,
    })).sort((left, right) => left.path.localeCompare(right.path)),
    privateReferences,
    privateArtifacts,
    publicSequenceSources: inputs.publicSequenceSources
      .map((source) => ({ path: normalizeExportPath(source.path), revision: source.revision }))
      .sort((left, right) => left.path.localeCompare(right.path)),
    resolverResults,
    omitPrivateReferences: inputs.omitPrivateReferences.map((omission) => ({
      sourcePath: normalizeExportPath(omission.sourcePath),
      target: omission.target,
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  });
}

function basenameWithoutExtension(path: string): string {
  const name = normalizeExportPath(path).split("/").pop() ?? path;
  return name.replace(/\.[^.]+$/, "");
}

function exportCandidatePathKey(value: string | undefined): string {
  return exportNoteIdentityKey(value).replace(/\.md$/i, "");
}

function addExportCandidateBucket(
  index: Map<string, ExportNoteCandidate[]>,
  value: string | undefined,
  candidate: ExportNoteCandidate,
  keyOf: (value: string | undefined) => string = exportNoteIdentityKey,
): void {
  const key = keyOf(value);
  if (!key) return;
  const bucket = index.get(key) ?? [];
  if (!bucket.includes(candidate)) bucket.push(candidate);
  index.set(key, bucket);
}

function buildExportCandidateResolver(candidates: readonly ExportNoteCandidate[]): ExportCandidateResolver {
  const resolver: ExportCandidateResolver = {
    byPath: new Map<string, ExportNoteCandidate>(),
    byId: new Map<string, ExportNoteCandidate[]>(),
    byAlias: new Map<string, ExportNoteCandidate[]>(),
  };
  for (const candidate of candidates) {
    resolver.byPath.set(exportCandidatePathKey(candidate.path), candidate);
    addExportCandidateBucket(resolver.byId, candidate.id, candidate, exportResearchIdKey);
    addExportCandidateBucket(resolver.byAlias, basenameWithoutExtension(candidate.path), candidate);
    addExportCandidateBucket(resolver.byAlias, candidate.title, candidate);
  }
  return resolver;
}

function resolveExportCandidateReference(
  resolver: ExportCandidateResolver,
  target: string | undefined,
): ExportCandidateResolution {
  const path = resolver.byPath.get(exportCandidatePathKey(target));
  if (path) return { state: "resolved", candidate: path, via: "path" };
  const key = exportNoteIdentityKey(target);
  if (!key) return { state: "missing", candidates: [] };
  const ids = resolver.byId.get(exportResearchIdKey(target)) ?? [];
  if (ids.length === 1) return { state: "resolved", candidate: ids[0], via: "id" };
  if (ids.length > 1) return { state: "ambiguous-id", candidates: ids };
  const aliases = resolver.byAlias.get(key) ?? [];
  if (aliases.length === 1) return { state: "resolved", candidate: aliases[0], via: "alias" };
  if (aliases.length > 1) return { state: "ambiguous-alias", candidates: aliases };
  return { state: "missing", candidates: [] };
}

function lightweightExportNoteCandidate(path: string, content: string, frontmatter = extractLightweightExportFrontmatter(content) ?? {}): ExportNoteCandidate | undefined {
  const researchKind = researchKindFromFrontmatter(frontmatter);
  const operationReport = isOperationReportFrontmatter(frontmatter);
  const category = exportNoteCategory(frontmatter, content, researchKind, operationReport);
  if (!category) return undefined;
  return {
    path,
    private: isResearchFrontmatterPrivate(frontmatter),
    operationReport,
    category,
    id: readMolBioId(frontmatter) ?? undefined,
    title: asString(frontmatter.title) ?? asString(frontmatter.name),
    tags: stringList(frontmatter.tags),
  };
}

/** Resolve both the canonical research-kind field and the original
 * `type: molbio-*` notebook vocabulary. Keep this adapter local to export
 * discovery so old notes are not silently omitted from an RO-Crate. */
function researchKindFromFrontmatter(fm: Record<string, unknown> | undefined): string | undefined {
  const explicit = asString(fm?.["molbio-research-kind"])?.toLowerCase();
  if (explicit && isResearchNoteKind(explicit)) return explicit;
  // An invalid/stale canonical field must not shadow a valid legacy type.
  // Discovery is deliberately tolerant; strict parsing still happens only
  // after the candidate becomes reachable from the selected root.
  const type = asString(fm?.type)?.toLowerCase() ?? "";
  const match = type.match(/^molbio-(article|artifact|material|sample|protocol|experiment|project|dataset|result|eln-sync|research-object)$/);
  if (match && match[1] !== "research-object") return match[1];
  // Projects reached from the Notebook can carry its plain type or molbio-kind.
  return (type || fm?.["molbio-kind"]) && isProjectFrontmatter(fm) ? "project" : undefined;
}

function exportNoteCategory(
  fm: Record<string, unknown>,
  content: string,
  researchKind: string | undefined,
  operationReport: boolean,
): ExportNoteCategory | undefined {
  if (operationReport) return "operation-report";
  if (researchKind) return "research";
  if (isExportablePlasmidFrontmatter(fm)) return "plasmid";
  const explicitKinds = [fm["molbio-kind"], fm.kind, fm.type]
    .map((value) => asString(value)?.toLocaleLowerCase("en-US").replace(/^molbio-/, ""))
    .filter(Boolean);
  // Sharing a whole note requires an explicit record type; body examples
  // (including active code fences) never opt ordinary prose into a bundle.
  if (explicitKinds.includes("protein")) return "protein";
  if (explicitKinds.includes("alignment")) return "alignment";
  const explicitKind = explicitKinds[0];
  if (explicitKind === "inventory") return "stock";
  if (explicitKind === "primer" || explicitKind === "oligo") return "primer";
  // Only a primer library is rewritten down to its records. A note the
  // notebook reads as another kind (a plasmid, say) keeps its own primers.
  if (!(Array.isArray(fm.primers) || /^#\s*Primer library\b|^primers:\s*$/im.test(content))) return undefined;
  const kind = classifyNotebookKind({ frontmatter: { ...fm, primers: undefined }, content });
  if (kind === "primer-library" || kind === "other") return "primer-library";
  return undefined;
}

function hasExportRecordType(frontmatter: Record<string, unknown>): boolean {
  return ["molbio-kind", "kind", "type", "molbio-research-kind"].some((key) => Object.prototype.hasOwnProperty.call(frontmatter, key));
}

/** Detection only, adapted from the former exportRecordBlockKinds. A complete
 * top-level fence may explain an omission but must never authorize export. */
function exportRecordBlockKinds(content: string): Set<"protein" | "alignment"> {
  const kinds = new Set<"protein" | "alignment">();
  let fence: { marker: string; length: number; kind: string } | undefined;
  let comment: "html" | "obsidian" | undefined;
  const source = content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  for (const line of source.split(/\r?\n/)) {
    // Comments inside a fence are literal code. Outside fences, leave the
    // whole comment line out rather than manufacturing an active fence
    // from the text following a closing comment marker.
    if (!fence) {
      let commentLine = comment !== undefined;
      let cursor = 0;
      while (cursor < line.length) {
        let marker: string;
        let offset: number;
        if (comment) {
          marker = comment === "html" ? "-->" : "%%";
          offset = line.indexOf(marker, cursor);
        } else {
          const html = line.indexOf("<!--", cursor);
          const obsidian = line.indexOf("%%", cursor);
          marker = html >= 0 && (obsidian < 0 || html < obsidian) ? "<!--" : "%%";
          offset = marker === "<!--" ? html : obsidian;
        }
        if (offset < 0) break;
        commentLine = true;
        comment = comment ? undefined : marker === "<!--" ? "html" : "obsidian";
        cursor = offset + marker.length;
      }
      if (commentLine) continue;
    }
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1][0];
    const info = match[2].trim();
    if (fence) {
      if (marker === fence.marker && match[1].length >= fence.length && !info) {
        if (fence.kind === "protein" || fence.kind === "alignment") kinds.add(fence.kind);
        fence = undefined;
      }
    } else if (marker !== "`" || !info.includes("`")) {
      fence = { marker, length: match[1].length, kind: info.toLowerCase() };
    }
  }
  return kinds;
}

function isCandidateEnabled(candidate: ExportNoteCandidate, options: ExportPackageSnapshotOptions): boolean {
  if (candidate.category === "plasmid") return options.includePlasmids;
  if (candidate.category === "primer" || candidate.category === "primer-library") return options.includePrimers;
  if (candidate.category === "stock") return options.includeStocks;
  return true;
}

function frontmatterRelationTargets(
  fm: Record<string, unknown> | undefined,
  keys: readonly string[],
): Array<{ target: string; relation: string }> {
  if (!fm) return [];
  const out: Array<{ target: string; relation: string }> = [];
  const add = (value: unknown, relation: string): void => {
    if (Array.isArray(value)) {
      for (const item of value) add(item, relation);
      return;
    }
    if (typeof value === "string") {
      const target = normalizeFrontmatterRelationTarget(value);
      if (target) out.push({ target, relation });
      return;
    }
    if (!value || typeof value !== "object") return;
    const raw = value as Record<string, unknown>;
    const target = asString(raw.target) ?? asString(raw.path) ?? asString(raw.id);
    if (target) out.push({ target: normalizeFrontmatterRelationTarget(target), relation });
  };
  for (const key of keys) {
    const relation = (PARENT_KEYS as readonly string[]).includes(key)
      ? "derived-from"
      : (PRIMER_KEYS as readonly string[]).includes(key)
        ? "uses-primer"
        : (STOCK_KEYS as readonly string[]).includes(key)
          ? "has-stock"
          : (PLASMID_LINK_KEYS as readonly string[]).includes(key) ? "plasmid"
            : (OP_INPUT_KEYS as readonly string[]).includes(key) || /source-notes$/.test(key) ? "input"
              : ([...ENTRY_PART_KEYS, ...OUTPUT_PART_KEYS, ...CHILD_LEVEL_KEYS] as readonly string[]).includes(key) ? "has-part"
                : key === "protocol" ? "uses-protocol" : "linked";
    add(frontmatterValue(fm, key), relation);
  }
  return out.filter((entry) => entry.target.length > 0);
}

function frontmatterValue(fm: Record<string, unknown>, key: string): unknown {
  const wanted = key.toLocaleLowerCase("en-US").replace(/[\s_-]+/g, "");
  const actual = Object.keys(fm).find((candidate) => candidate.toLocaleLowerCase("en-US").replace(/[\s_-]+/g, "") === wanted);
  return actual ? fm[actual] : undefined;
}

function normalizeFrontmatterRelationTarget(value: string): string {
  const target = value.trim().replace(/^(?:\[\[|['"])/, "").replace(/(?:\]\]|['"])$/, "").split("|", 1)[0].trim();
  return isDateOnlyLinkTarget(target) ? "" : target;
}

function isDateOnlyLinkTarget(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:[Tt][0-9:.+-]+Z?)?$/.test(value.trim());
}

function alignmentInputNoteLinks(content: string): ResearchObjectLink[] {
  const links: ResearchObjectLink[] = [];
  for (const range of fencedCodeRanges(content)) {
    if (!/^(?:molbio-sanger-msa|sanger|alignment)(?:\s|$)/i.test(range.info)) continue;
    const lines = range.unwrapped.trimEnd().split(/\r\n?|\n/);
    try {
      const document = parseDocument(lines.slice(1, range.closed ? -1 : undefined).join("\n"), { merge: true, logLevel: "silent" });
      if (document.errors.length) continue;
      const yaml = document.toJS({ maxAliasCount: 50 });
      if (!yaml || typeof yaml !== "object") continue;
      for (const value of [yaml.templateReference?.path, yaml.template, yaml.seqA, yaml.seqB, ...(Array.isArray(yaml.reads) ? yaml.reads.map((read: { file?: unknown }) => read?.file) : [])]) {
        if (typeof value === "string" && value.trim() && !/^[ACGTRYSWKMBDHVNU\s-]+$/i.test(value)) links.push({ relation: "input", target: value });
      }
    } catch { /* Invalid blocks retain their source bytes and existing privacy checks. */ }
  }
  return links;
}

function noteLinkTargetsOutsideFences(content: string): string[] {
  const source = content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  const targets = new Set<string>();
  mapNotebookExportNoteLinks(source, (rawTarget) => {
    let target = notebookExportLinkTarget(rawTarget);
    try { target = decodeURIComponent(target); } catch { /* Keep literal invalid escapes. */ }
    if (target && !isDateOnlyLinkTarget(target) && !/^[a-z][a-z\d+.-]*:/i.test(target)) targets.add(target);
    return undefined;
  });
  return [...targets];
}

function includedSharePaths(
  notes: readonly NotebookExportNoteFact[], rootPaths: readonly string[], scope: ExportPackageScopeState, includePrivate: boolean,
): Set<string> {
  const key = (path: string) => normalizeExportPath(path).toLocaleLowerCase("en-US");
  const byPath = new Map(notes.map(note => [key(note.path), note]));
  const queue = rootPaths.map(key);
  const roots = new Set(queue);
  const excluded = new Set(scope.excludedNotePaths?.map(key));
  const included = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const path = queue[cursor];
    if (included.has(path)) continue;
    const note = byPath.get(path);
    if (!note || (!includePrivate && note.private)) continue;
    included.add(path);
    for (const link of note.object.links ?? []) {
      const target = key(link.target);
      const inclusion = notebookExportLinkInclusion(note.object, link.relation, { isRoot: roots.has(path), targetKind: byPath.get(target)?.object.kind });
      if (inclusion && (inclusion.required || !excluded.has(target))) queue.push(target);
    }
  }
  return included;
}

function primerSelectorFromLink(target: string): string {
  const source = notebookExportLinkTarget(target);
  const fragment = source.indexOf("#") >= 0 ? source.slice(source.indexOf("#") + 1) : "";
  if (!fragment) return "";
  try {
    return decodeURIComponent(fragment).trim();
  } catch {
    return fragment.trim();
  }
}

/** Keep each normalized record bound to the same YAML row that supplied its policy and ID. */
function sharePrimerRows(fm: Record<string, unknown> | null | undefined) {
  if (!Array.isArray(fm?.primers)) return [];
  return fm.primers.flatMap((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const row = raw as Record<string, unknown>;
    // Unresolved YAML merge metadata cannot establish a row's sharing policy.
    if (Object.hasOwn(row, "<<")) return [];
    const primer = coercePrimer(row);
    return primer ? [{ primer, raw: row }] : [];
  });
}

function selectedPrimerRecords(
  fm: Record<string, unknown> | undefined,
  selectors: readonly PrimerSelectorReference[],
  includePrivate: boolean,
  sourcePath: string,
  knownPrivateReferences: NotebookExportPrivateReference[],
  omitPrivateReferences: NotebookExportReferenceOmission[],
): Array<LibraryPrimer & { id: string }> {
  const wanted = selectors.map((item) => ({
    ...item,
    key: primerSelectorKey(item.selector),
  })).filter((item) => item.key);
  // A whole-note link shares the whole library; anchors narrow only without one.
  const wholeNote = selectors.some((item) => !primerSelectorKey(item.selector));
  const output: Array<LibraryPrimer & { id: string }> = [];
  const matchedSelectors = new Set<string>();
  for (const { primer, raw } of sharePrimerRows(fm)) {
    const privateRecord = raw.private === true || isResearchFrontmatterPrivate(raw);
    const explicitSelections = wanted.filter((item) => item.key === primerSelectorKey(primer.name)
      || item.key === primerSelectorKey(asString(raw.id) ?? ""));
    if (!wholeNote) {
      for (const key of new Set(explicitSelections.map(selection => selection.key))) {
        if (matchedSelectors.has(key)) throw new Error(`More than one primer record matches a selection in ${sourcePath}. Use a unique record ID before sharing.`);
        matchedSelectors.add(key);
      }
    }
    const selected = wholeNote || explicitSelections.length > 0;
    if (privateRecord) {
      const identity = asString(raw.id) ?? primer.name;
      const privateText = Object.values(raw).filter((value): value is string => typeof value === "string").join("\n");
      if (!knownPrivateReferences.some((reference) => reference.path === `Private primer records/${safePackageFolderName(identity)}.md` && reference.privateText === privateText)) {
        knownPrivateReferences.push({
          path: `Private primer records/${safePackageFolderName(identity)}.md`,
          id: identity,
          title: primer.name,
          aliases: [primer.name],
          privateText,
        });
      }
      if (!includePrivate && selected && explicitSelections.length > 0) {
        for (const selection of explicitSelections) {
          const key = `${normalizeExportPath(selection.sourcePath).toLocaleLowerCase("en-US")}\0${normalizeExportPath(sourcePath).toLocaleLowerCase("en-US")}`;
          if (!omitPrivateReferences.some((item) => `${normalizeExportPath(item.sourcePath).toLocaleLowerCase("en-US")}\0${normalizeExportPath(item.target).toLocaleLowerCase("en-US")}` === key)) {
            omitPrivateReferences.push({ sourcePath: selection.sourcePath, target: sourcePath });
          }
        }
      }
      if (!includePrivate) continue;
    }
    if (!selected) continue;
    output.push({
      id: asString(raw.id) ?? primer.name,
      name: primer.name,
      sequence: primer.sequence,
      tm: primer.tm,
      gc: primer.gc,
      purpose: primer.purpose,
      createdAt: primer.createdAt,
      note: primer.note,
      templatePath: primer.templatePath,
      templateName: primer.templateName,
      bindingStart: primer.bindingStart,
      bindingEnd: primer.bindingEnd,
      strand: primer.strand,
    });
  }
  return output;
}

function primerSelectorKey(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase("en-US").replace(/[\s_\-]+/g, "").trim();
}

function serializePrimerLibraryNote(records: readonly LibraryPrimer[]): string {
  const table = serializePrimerLibrary({ primers: [...records] });
  if (records.length === 0) return table;
  const details = records.map((record) => [
    `## ${record.name.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#+.!|]/g, "\\$&")}`,
    "",
    `Sequence: \`${record.sequence}\``,
    `Purpose: ${record.purpose}`,
  ].join("\n"));
  return `${table}\n${details.join("\n\n")}\n`;
}

function primerLibraryContainsReference(facts: CachedExportNoteFacts | undefined, target: string): boolean {
  if (!facts) return false;
  const selector = target.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|", 1)[0].trim();
  const key = primerSelectorKey(selector);
  return sharePrimerRows(facts.frontmatter).some(({ primer, raw }) => {
    return key === primerSelectorKey(primer.name)
      || Boolean(asString(raw.id) && key === primerSelectorKey(asString(raw.id)!));
  });
}

function primerRecordFromNote(
  fm: Record<string, unknown> | undefined,
  content: string,
  path: string,
): { id: string; name: string; sequence: string; tm?: number; gc?: number; purpose?: string } | null {
  const name = asString(fm?.name) ?? asString(fm?.title);
  const sequence = asString(fm?.sequence)?.replace(/\s+/g, "").toUpperCase();
  if (!name || !sequence || !/^[ACGTNRYKMSWBDHV]+$/i.test(sequence)) return null;
  const id = readMolBioId(fm) ?? basenameWithoutExtension(path);
  const tm = typeof fm?.tm === "number" && Number.isFinite(fm.tm) ? fm.tm : undefined;
  const gc = typeof fm?.gc === "number" && Number.isFinite(fm.gc) ? fm.gc : undefined;
  const purpose = asString(fm?.purpose) ?? undefined;
  void content;
  return { id, name, sequence, tm, gc, purpose };
}

/** Share validated operational fields, keeping the existing owner/comment boundary. */
function serializeStockNote(item: InventoryItem): string {
  const fields: Record<string, unknown> = {
    "molbio-kind": "inventory", id: item.id, name: item.name,
    kind: item.kind, status: item.status, location: item.location,
  };
  for (const key of [
    "amount", "concentration", "expiry", "vendor", "catalog", "lot", "barcode",
    "receivedAt", "openedAt", "biosafety", "storageTemp", "freezeThawCount",
    "initialAmount", "reorderThresholdAmount", "reorderThresholdPercent", "reorderTargetAmount",
  ] as const) {
    if (item[key] !== undefined) fields[key] = item[key];
  }
  // Missing timestamps must not acquire the scanner's fallback date.
  if (item.createdAt) fields.createdAt = item.createdAt;
  if (item.updatedAt !== undefined) fields.updatedAt = item.updatedAt;
  if (item.plasmidPath) fields["plasmid-path"] = `[[${item.plasmidPath}]]`;
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n")}\n---\n`;
}

function dedupeResearchLinks(links: readonly ResearchObjectLink[]): ResearchObjectLink[] {
  const seen = new Set<string>();
  const declared = new Set(links.filter(link => link.relation !== "linked")
    .map(link => normalizeExportPath(link.target).toLocaleLowerCase("en-US")));
  return links.filter((link) => {
    if (link.relation === "linked" && declared.has(normalizeExportPath(link.target).toLocaleLowerCase("en-US"))) return false;
    const key = `${link.relation.trim().toLocaleLowerCase("en-US")}\0${normalizeExportPath(link.target).toLocaleLowerCase("en-US")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function generatePlasmidGenBankFacts(
  notes: readonly NotebookExportNoteFact[],
  options: ExportPackageSnapshotOptions,
  warnings: NotebookExportPlanWarning[],
  existingPaths: readonly string[],
  omitPrivateReferences: readonly NotebookExportReferenceOmission[] = [],
  resolveLinkpath?: NotebookExportLinkpathResolver,
): NotebookExportFileFact[] {
  if (!options.includePlasmids) return [];
  const files: NotebookExportFileFact[] = [];
  const usedPaths = new Set(existingPaths.map((path) => path.toLocaleLowerCase("en-US")));
  for (const note of notes) {
    if (note.object.exportMetadata?.objectType !== "plasmid") continue;
    if (note.private && !options.includePrivate) continue;
    if (parseSourceFrontmatter(note.content ?? "").frontmatter?.["molbio-stale-product"]) {
      note.genBankStatus = "stale cloning product";
      warnings.push({ code: "stale-cloning-product", target: note.path,
        message: `Share stale construct ${note.path}? GenBank is withheld; re-make the product from current parents before sharing it for use.` });
      continue;
    }
    if (!options.includeGenBank) continue;
    try {
      const body = extractPlasmidBlockBody(note.content ?? "");
      const parsed = parsePlasmidBlock(body);
      if (!parsed.ok) throw new Error(parsed.errors.map((error) => error.message).join("; "));
      const plasmid = parsed.plasmid;
      if (!plasmid.sequence?.trim()) {
        note.genBankStatus = "no sequence stored";
        warnings.push({
          code: "genbank-omitted-no-sequence",
          message: `GenBank skipped for ${note.path}: no sequence stored. The note is included.`,
          target: note.path,
        });
        continue;
      }
      for (const omission of omitPrivateReferences) {
        if (normalizeExportPath(omission.sourcePath) !== normalizeExportPath(note.path)) continue;
        for (const feature of plasmid.features) {
          if (!feature.notes) continue;
          const projected = omitNotebookExportPrivateReferenceFromValue(
            feature.notes,
            note.path,
            omission.target,
            resolveLinkpath,
          );
          feature.notes = typeof projected === "string" ? projected || undefined : undefined;
        }
      }
      const defaults = defaultGenBankExportOptions(plasmid.name);
      const content = plasmidToGenBank(plasmid, {
        accession: "",
        comment: "",
        definition: plasmid.name,
        locusName: plasmid.name,
        includeFragmentEvidence: false,
        includeFeatures: defaults.includeFeatures,
        includeSequence: defaults.includeSequence,
        lineWidth: defaults.lineWidth,
      });
      const bytes = new TextEncoder().encode(content);
      const checksum = sha256HexFromBytes(bytes);
      const sourceRevision = note.revision ?? (note.checksum ? `sha256:${note.checksum}` : "");
      if (!sourceRevision.startsWith("sha256:")) throw new Error("the plasmid source revision is unavailable");
      const relativeSource = neutralNotebookExportNotePath(note.path, note).replace(/\\/g, "/").replace(/\.md$/i, "");
      const basePath = `GenBank/${relativeSource}.gb`;
      let path = basePath;
      for (let suffix = 2; usedPaths.has(path.toLocaleLowerCase("en-US")); suffix += 1) {
        path = `${basePath.slice(0, -3)}-${suffix}.gb`;
      }
      usedPaths.add(path.toLocaleLowerCase("en-US"));
      const artifact: ResearchArtifact = {
        name: `${plasmid.name}.gb`,
        path,
        filename: `${plasmid.name}.gb`,
        kind: "genbank",
        mimeType: "chemical/x-genbank",
        checksum,
        sizeBytes: bytes.byteLength,
        relationshipToEntry: "derived-from",
        generatedFrom: { path: note.path, revision: sourceRevision },
        private: note.private === true,
      };
      note.object.artifacts = [...(note.object.artifacts ?? []), artifact];
      files.push({
        path,
        artifact,
        exists: true,
        private: note.private === true,
        checksum,
        sizeBytes: bytes.byteLength,
        mimeType: artifact.mimeType,
        content,
        contentComplete: true,
        bytes,
        revision: `sha256:${checksum}`,
      });
    } catch (error) {
      warnings.push({
        code: "missing-artifact-path",
        message: `GenBank export was not generated for ${note.path}: ${error instanceof Error ? error.message : String(error)}.`,
        target: note.path,
      });
    }
  }
  return files;
}

function exportNoteIdentityKey(value: string | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|", 1)[0]
    .split(/[\#^]/, 1)[0]
    .replace(/\.md$/i, "")
    .replace(/\\/g, "/")
    .normalize("NFC")
    .toLowerCase();
}

function exportResearchIdKey(value: string | undefined): string {
  return typeof value === "string" && value.trim() ? portableIdentityKey(value) : "";
}

/** Private file declarations apply even when their owner note is public. */
function flaggedPrivateArtifactReferences(frontmatter: Record<string, unknown>, path: string): NotebookExportPrivateArtifactReference[] {
  return privateArtifactReferences(Object.fromEntries(["artifacts", "molbio-artifacts"].map(key => [key,
    (Array.isArray(frontmatter[key]) ? frontmatter[key] : frontmatter[key] == null ? [] : [frontmatter[key]])
      .filter(entry => entry && typeof entry === "object" && isResearchFrontmatterPrivate(entry as Record<string, unknown>)),
  ])), path);
}
