/**
 * msa-builder-modal.ts — MSA Builder modal.
 *
 * Gives users a GUI way to assemble a multiple-sequence alignment without
 * writing a molbio-sanger-msa codeblock by hand.
 *
 * Opened via:
 *   • Command palette: molbio:open-msa-builder
 *   • Ribbon icon (DNA align icon)
 *
 * Layout (3 zones, vertical):
 *   1. Header — title + subtitle
 *   2. Drop zone — HTML5 drag-and-drop + click-to-browse + buttons for the
 *      other sources (vault, inventory, ...)
 *   3. Read list — scrollable list of added sequences with type badge,
 *      length, reverse-complement toggle, preview, and remove button
 *
 * Footer:
 *   Left: read count + total bp
 *   Right: Cancel + Continue to reference choice
 */

import { randomUUID } from "crypto";
import { App, ButtonComponent, MarkdownView, Modal, parseYaml, setIcon, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { isMap, isScalar, parseDocument } from "../plasmid/yaml-browser";
import { extractWorkbenchMsaBlockSlices } from "./molecular-workbench-msa-block-parser";
import {
  parseDroppedFile,
  parseTextAsFasta,
  buildMsaCodeblockWithAnchorAsync,
  exceedsBulkDropThreshold,
  exceedsBpCap,
  totalBp,
  FileTooLargeError,
  inventoryPickToMsaRead,
  findOversizedRead,
  exceedsTotalBpSoftCap,
  exceedsTotalBpHardCap,
  effectiveReadHardCap,
  READ_SOFT_CAP,
  PER_READ_BP_HARD_CAP,
  TOTAL_BP_SOFT_CAP_BUILD,
  TOTAL_BP_HARD_CAP,
  type AnchorConfig,
  type ParsedSequence,
} from "../plasmid/msa-builder-parse";
import { MAX_AB1_BYTES, parseAb1, trimByQuality } from "../plasmid/ab1";
import { reverseComplement } from "../plasmid/bio";
import { notify } from "../util/notify";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
import { writeMsaBuiltAgainstAtConstruction } from "../vault-metadata";
import {
  configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, generatedOutputFolder,
  removeEmptyGeneratedOutputFolders, sanitizeFolderPath, sanitizeVaultSegment,
} from "../vault-names";
import { getMolBioPlugin } from "../plugin-id";
import { BUILT_AGAINST_KEYS, CANONICAL_BUILT_AGAINST_KEY } from "../molbio-relation-keys";
import { safeProcessFrontMatter } from "../util/frontmatter-safe";
import { MsaVaultPickerModal } from "./msa-vault-picker-modal";
import {
  parseNoteForSequences,
  parseAb1Buffer,
  templateReferenceFromIndexedSequence,
  type IndexedSequence,
} from "../plasmid/vault-sequence-index";
import { computeSangerReferenceFingerprint, type SangerMSAOptions, type SangerTemplateReference } from "../plasmid/sanger-msa";
import { InventoryModal } from "./inventory-modal";
import { collectInventoryIndex } from "./inventory-modal-bootstrap";
import { confirmDialog } from "./modal-utils";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { resolveTemplateReference } from "./sanger-msa/sanger-msa-document";
import { captureSangerSourceRevision, type SangerSourceRevision } from "../plasmid/sanger-source-revision";
import { computeVaultBinaryRevision } from "../vault-revision";
import { assertSangerSourceRevisions, assertSangerSourceRevisionStats } from "./sanger-msa/sanger-source-revisions";
import { captureStandaloneExportPrivacy, prepareStandaloneExport, writeWithPrivateOwnership, MSA_VAULT_SAVE_PRIVATE_PROMPT,
  StandaloneExportPrivacy, StandaloneExportCancelled } from "../standalone-export-privacy";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/** Additive launch options shared with the viewer, hub and import entry points. */
export interface MsaBuilderLaunch {
  /** Open on Step 2 (reference and destination) once the reads are in. */
  initialStep?: 1 | 2;
  /** Existing alignment note to update in place instead of creating a new note. */
  targetNotePath?: string;
  /** Alignment body reviewed when opening an existing note. */
  expectedBlockBody?: string;
  /** Files dropped or chosen elsewhere, added as reads on open. */
  initialFiles?: File[];
  /** Vault paths (traces, FASTA, GenBank, notes) added as reads on open. */
  initialVaultPaths?: string[];
}

interface ReadRow {
  /** Unique ID for this row (monotonic counter). */
  id: number;
  seq: BuilderSequence;
  /** Whether the row's preview is expanded. */
  previewOpen: boolean;
  /** File name of a read picked from the vault: reads picked from the vault list in this order. */
  fileName?: string;
  /** Parse error message, if this row failed. */
  error?: string;
  /** Mean Phred Q and the length of its Q20 span; unset when the read has no quality data. */
  stats?: { meanQ: number; q20Bp: number };
}

type BuilderSequence = ParsedSequence & {
  /** Original vault record even when the alignment embeds its bases inline. */
  sourceNotePath?: string;
};

function vaultReadSourcePath(seq: BuilderSequence): string | undefined {
  return seq.sourceNotePath ?? /^vault:(.+?)::/.exec(seq.id ?? "")?.[1];
}

const effectiveSequenceOf = (seq: ParsedSequence): string => seq.effectiveSequence ?? seq.sequence;

/**
 * The note chosen when the user pressed Build.  Resolving the active leaf
 * after trace-file writes is unsafe: another note may become active while the
 * write is pending.  Keep both the file and its view so a same-leaf note
 * switch can fall back to a file-scoped write instead of touching the new
 * editor.
 */
type BuildDestination =
  | {
      kind: "editor";
      file: TFile;
      view: MarkdownView;
      editor: MarkdownView["editor"];
    }
  | { kind: "update-note"; file: TFile; expectedBlockBody?: string }
  | { kind: "new-note"; name?: string; folder?: string };

/** Where the finished alignment goes, and any option the chooser's disclosure changed. */
interface BuildTarget {
  name?: string;
  folder?: string;
  updatePath?: string;
  options?: Partial<SangerMSAOptions>;
}

type AttemptArtifact = {
  file: TFile;
  path: string;
  kind: "binary" | "text";
  bytes?: ArrayBuffer;
  text?: string;
  /** Generated fence, separate from scientist-owned edits to a new note. */
  alignmentBlock?: string;
  /** Temporary private ownership retained until the final alignment is durable. */
  ownedTracePath?: string;
  mtime?: number;
  size?: number;
};

type BuildAttempt = {
  session: number;
  destination: BuildDestination;
  artifacts: AttemptArtifact[];
  referenceRevisions?: SangerSourceRevision[];
  privacy?: StandaloneExportPrivacy;
  /** Set after durable publication, or after a source editor owns the block. */
  committed: boolean;
  /** Folders this attempt created, removed again when it never commits. */
  createdFolders?: string[];
  /** The alignment itself is being written; Cancel is no longer offered. */
  committing?: boolean;
};

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

let nextRowId = 0;
const PREVIEW_BP = 20;
const ACCEPTED_EXTS = ".ab1,.abi,.fasta,.fa,.fas,.fna,.seq,.gb,.gbk,.genbank";
const ANCHOR_FILE_EXTS = ".fasta,.fa,.fas,.fna,.gb,.gbk,.genbank";
const MSA_BUILD_DISABLED_REASON = "Add 1 sequence to choose a reference.";
const BUILD_EPOCH_STRIDE = 1_000_000_000;
const DROPPED_FOLDER_FILE_RE = /\.(ab1|abi|fasta|fa|fas|fna|seq|gb|gbk|genbank)$/i;
const DROPPED_FOLDER_FILE_CAP = 500;
const DROPPED_FOLDER_DEPTH_CAP = 8;

/** The slice of the non-standard FileSystemEntry API that a folder drop needs. */
interface DroppedEntry {
  isFile: boolean;
  isDirectory: boolean;
  file?(ok: (file: File) => void, fail: (error: unknown) => void): void;
  createReader?(): { readEntries(ok: (entries: DroppedEntry[]) => void, fail: (error: unknown) => void): void };
}

/**
 * Files under dropped folders (recursive) plus any dropped files. Inside a
 * folder only trace and sequence files are taken, so notes, images and
 * `.DS_Store` never become error rows. `readEntries` returns at most one batch
 * at a time, so each directory is read until it returns an empty batch.
 */
async function filesFromDroppedEntries(entries: DroppedEntry[]): Promise<{ files: File[]; truncated: boolean }> {
  const files: File[] = [];
  let truncated = false;
  const walk = async (entry: DroppedEntry, depth: number): Promise<void> => {
    if (entry.isFile && entry.file) {
      if (files.length >= DROPPED_FOLDER_FILE_CAP) { truncated = true; return; }
      const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail));
      if (depth === 0 || DROPPED_FOLDER_FILE_RE.test(file.name)) files.push(file);
    } else if (entry.isDirectory && entry.createReader && depth < DROPPED_FOLDER_DEPTH_CAP) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise<DroppedEntry[]>((ok, fail) => reader.readEntries(ok, fail));
        if (batch.length === 0) break;
        for (const child of batch) await walk(child, depth + 1);
      }
    }
  };
  for (const entry of entries) await walk(entry, 0);
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { files, truncated };
}

/** Mean Phred Q over all calls, and the length of the read's Q20 span. */
function qualityStats(quality: readonly number[]): { meanQ: number; q20Bp: number } {
  const q20 = trimByQuality(quality as number[], 20, 10);
  return { meanQ: quality.reduce((sum, q) => sum + q, 0) / quality.length, q20Bp: q20.end - q20.start };
}
const SOURCE_EDITOR_SAVE_TIMEOUT_MS = 5_000;
const SOURCE_EDITOR_SESSION_POLL_MS = 50;

/** The proposed note name: the construct and date, else a timestamp. */
function defaultAlignmentName(constructName?: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const construct = constructName?.trim().replace(/\s+/g, " ").replace(/[\\/:*?"<>|]/g, "-");
  return construct ? `${construct} Sanger ${date}` : `MSA-${date}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/** Step 2's choices, kept while the user steps back to Step 1 so coming forward finds them as left. */
interface ChooserMemory {
  selectedType: "none" | "read" | "synthesize" | "external" | "vault";
  selectedReadId: string;
  vaultPickedSeq: string | null;
  vaultPickedName: string | null;
  vaultPickedNotePath: string | null;
  vaultPickedReference: SangerTemplateReference | null;
  vaultChoiceVersion: number;
  extName: string;
  extSeq: string;
  automaticReferenceName: string | null;
  destinationValue: "new" | "insert" | "update";
  destName: string;
  destFolder: string;
  nameEdited: boolean;
  folderEdited: boolean;
  optionOverrides: Partial<SangerMSAOptions>;
  optionsOpen: boolean;
}

export class MSABuilderModal extends MolBioModal {
  private rows: ReadRow[] = [];

  // UI refs
  private dropZoneEl!: HTMLElement;
  private sourceRowEl!: HTMLElement;
  private readSectionEl!: HTMLElement;
  private fileInputEl!: HTMLInputElement;
  private readListEl!: HTMLElement;
  private emptyStateEl!: HTMLElement;
  private footerCountEl!: HTMLElement;
  private buildBtn!: ButtonComponent;
  private footerEl!: HTMLElement;
  private stepTitleEl!: HTMLElement;
  /** Row elements by row id, so a late quality readout repaints only its row. */
  private readonly rowEls = new Map<number, HTMLElement>();
  private chooserEl: HTMLElement | null = null;
  /** The chooser's Build action, so Mod+Enter can run it. */
  private chooserPrimary: (() => void) | null = null;
  /** Shows what the running build is doing; set while a chooser is open. */
  private onBuildStatus: ((text: string) => void) | null = null;
  private activeAttempt: BuildAttempt | null = null;
  /** Cancelling a build ends only that build: sessions it captured stop matching. */
  private buildEpoch = 0;
  private chooserBuildInFlight = false;
  /** Sentinel guarding against a same-tick double-fire of the drop handler
   *  (which could turn 5 files into 10 entries). */
  private dropInFlight = false;
  private pendingFileBatches = 0;
  private fileBatchTail?: Promise<void>;
  /** Only imported sequence files compete with the open plasmid default. */
  private readonly droppedTemplateIds = new Set<string>();

  /** Deferred-population queue. The constructor stashes the
   *  ⚓ Re-anchor preload here; onOpen drains it AFTER buildReadList has
   *  installed `this.readListEl`. This avoids timing failures where
   *  chips never land in the read list even though `this.rows` was
   *  populated synchronously at construction time. Drain is single-shot — re-opens of
   *  the same modal instance don't double-populate. */
  private pendingInitialItems: (ParsedSequence & { error?: string })[] | undefined;

  /**
   * A Re-anchor launch may already know the chosen template.  Keep the
   * configuration as data until Step 2 is shown: Step 1 remains available for
   * reviewing reads, while the chooser can restore the user's original
   * anchor type and durable vault locator without resolving by display name.
   */
  private readonly initialAnchor: AnchorConfig | undefined;

  /**
   * Existing viewer policy supplied by Re-anchor. The pure writer owns the
   * serialized schema; the modal only transports it and removes settings that
   * depend on the old template when the user changes that template.
   */
  private readonly initialOptions: Partial<SangerMSAOptions> | undefined;
  private readonly activePlasmid: TFile | null;
  private readonly activeTrace: TFile | null;
  private readonly launch: MsaBuilderLaunch;

  /** Track every child modal opened from this
   *  builder (vault picker, inventory picker) so we can cascade-close
   *  them when the parent is dismissed. Without tracking, dismissing the
   *  builder while a child picker is open leaves the child stranded as a
   *  visual orphan — the modal-container is detached from the parent but
   *  the picker remains in the DOM, with no way to dismiss it short of
   *  refresh. Children that close naturally (user clicked Cancel inside
   *  the picker) stay in the list — calling close() on an already-closed
   *  Obsidian Modal is a safe no-op (the framework's containerEl detach
   *  short-circuits when parentNode is null). */
  private childModals: Modal[] = [];
  private chooserMemory: ChooserMemory | null = null;
  private pastePanelEl: HTMLElement | null = null;
  /** Vault reads skipped because the list already held them; reported once per add. */
  private skippedDuplicateReads: string[] = [];

  constructor(
    app: App,
    initialItems?: (ParsedSequence & { error?: string })[],
    initialAnchor?: AnchorConfig,
    initialOptions?: Partial<SangerMSAOptions>,
    launch?: MsaBuilderLaunch,
  ) {
    super(app, {
      title: "Build Sanger MSA",
      size: "canvas",
    });
    this.modalEl.addClass("molbio-msa-builder-modal");
    this.initialAnchor = initialAnchor;
    this.initialOptions = initialOptions;
    this.launch = launch ?? {};
    this.activePlasmid = resolveActivePlasmidFile(app);
    const activeFile = app.workspace.getActiveFile?.();
    this.activeTrace = activeFile instanceof TFile && /\.(ab1|abi)$/i.test(activeFile.path)
      ? activeFile : null;
    // Defer population until onOpen runs (so DOM refs exist
    // when render fires). See pendingInitialItems doc-comment.
    if (initialItems && initialItems.length > 0) {
      this.pendingInitialItems = initialItems;
    }
  }

  protected captureModalSession(): number {
    return super.captureModalSession() + this.buildEpoch * BUILD_EPOCH_STRIDE;
  }

  protected isModalSessionCurrent(session: number): boolean {
    const epoch = Math.floor(session / BUILD_EPOCH_STRIDE);
    return epoch === this.buildEpoch && super.isModalSessionCurrent(session - epoch * BUILD_EPOCH_STRIDE);
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-msa-builder-content");
    this.chooserEl = null;
    this.chooserPrimary = null;
    this.onBuildStatus = null;
    this.chooserMemory = null;
    this.pendingFileBatches = 0;
    this.fileBatchTail = undefined;
    // A prior chooser's deferred build is fenced by its modal session. Its
    // UI completion intentionally does not run after close, so reset the
    // visible-session latch here before a reusable modal is opened again.
    this.chooserBuildInFlight = false;

    this.stepTitleEl = contentEl.createEl("h3", {
      cls: "molbio-msa-chooser-title molbio-msa-builder-step-title",
      text: "Step 1 of 2: Add sequences",
    });
    this.buildDropZone(contentEl);
    this.buildReadList(contentEl);
    this.buildFooter(contentEl);
    // One handler for both steps: Step 2 runs its Build action, Step 1 continues.
    this.scope?.register?.(["Mod"], "Enter", () => {
      if (this.chooserEl) this.chooserPrimary?.();
      else if (!this.buildBtn.buttonEl.disabled) void this.handleBuild();
      return false;
    });
    const { initialFiles, initialVaultPaths } = this.launch;
    if (!this.pendingInitialItems?.length && this.activeTrace && this.rows.length === 0
      && !initialFiles?.length && !initialVaultPaths?.length) {
      void this.addActiveTrace();
    }

    // Drain the deferred ⚓ Re-anchor preload now that
    // `this.readListEl` exists. Adding rows here (not in the constructor)
    // avoids chips failing to render while the footer counter shows N reads,
    // by ensuring addRow → refresh sit on the same task tick as buildReadList.
    if (this.pendingInitialItems) {
      for (const seq of this.pendingInitialItems) {
        if (seq.error) {
          this.addErrorRow(seq.name, seq.error);
        } else {
          this.addRow(seq);
        }
      }
      this.pendingInitialItems = undefined;
    }

    this.startLaunch();

    // When re-opened with pre-populated rows (e.g. via Re-anchor),
    // paint the list, sync count, and enable Build. Fresh-open is a no-op
    // because rows is empty and refresh() leaves the empty-state visible.
    if (this.rows.length > 0) {
      this.refresh();
      // Belt-and-braces defensive re-render. If the modal's
      // host environment runs a lifecycle hook AFTER our onOpen returns
      // that wipes synchronously-painted children, schedule an idempotent
      // re-render on the next animation frame and as a microtask. refresh()
      // is idempotent (renderReadList calls .empty() before iterating), so
      // overlapping passes are safe. The guard `readListEl.children.length
      // === 0 && readListEl.isConnected` ensures we only re-render if the
      // sync pass was wiped — never on top of a user-modified list.
      const reschedule = (): void => {
        const list = this.readListEl as (HTMLElement & { isConnected?: boolean }) | undefined;
        if (
          this.rows.length > 0 &&
          list &&
          list.isConnected &&
          list.children.length === 0
        ) {
          this.refresh();
        }
      };
      if (typeof window !== "undefined") {
        if (typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(reschedule);
        }
        if (typeof window.setTimeout === "function") {
          window.setTimeout(reschedule, 0);
        }
      }
    }
  }

  onClose(): void {
    this.buildSynthesisAbort?.abort();
    this.buildSynthesisAbort = null;
    // Cascade-close any tracked child modals so
    // they don't orphan when the parent MSA Builder is dismissed. Iterate
    // a copy because each close() may detach the container synchronously,
    // and we want to be tolerant of children that already closed naturally
    // (the second close() call short-circuits safely in Obsidian's Modal).
    const children = this.childModals.slice();
    this.childModals = [];
    for (const child of children) {
      try {
        child.close();
      } catch {
        /* already closed or transient — swallow so super.onClose still runs */
      }
    }
    super.onClose();
  }

  /**
   * Register a child modal so the parent can
   * cascade-close it on dismiss. Push-only; we don't unregister on the
   * child's own close because (a) Obsidian's Modal.close() is idempotent
   * via containerEl.parentNode detach + isClosing gate, and (b) over-eager
   * removal hooks would couple parent and child lifecycles in a way that
   * complicates reasoning about them without changing the visible behavior.
   */
  private trackChildModal(child: Modal): void {
    this.childModals.push(child);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Section builders
  // ──────────────────────────────────────────────────────────────────────────

  private buildDropZone(parent: HTMLElement): void {
    const dropZone = parent.createDiv({ cls: "molbio-msa-builder-drop-zone" });
    this.dropZoneEl = dropZone;
    dropZone.setAttribute("role", "button");
    dropZone.setAttribute("tabindex", "0");
    dropZone.setAttribute("aria-label", "Add sequence files or a folder: AB1, ABI, FASTA, GenBank, or SEQ");

    // Hidden file input for click-to-browse
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.accept = ACCEPTED_EXTS;
    fileInput.className = "molbio-msa-builder-file-input";
    fileInput.hide();
    fileInput.addEventListener("change", () => {
      if (fileInput.files) {
        void this.handleFileList(Array.from(fileInput.files));
        fileInput.value = "";
      }
    });
    dropZone.appendChild(fileInput);
    this.fileInputEl = fileInput;

    // Drop zone inner content
    const inner = dropZone.createDiv({ cls: "molbio-msa-builder-drop-inner" });

    const iconEl = inner.createDiv({ cls: "molbio-msa-builder-drop-icon" });
    setIcon(iconEl, "dna");

    inner.createEl("p", {
      cls: "molbio-msa-builder-drop-label",
      text: "Drop sequence files or a folder",
    });
    inner.createEl("p", {
      cls: "molbio-msa-builder-drop-hint",
      text: ".ab1, .abi, FASTA, GenBank, .seq",
    });

    // Click-to-browse (clicking the drop zone opens the file picker)
    dropZone.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".molbio-msa-builder-source-btn")) return;
      fileInput.click();
    });
    dropZone.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      fileInput.click();
    });

    // Drag-and-drop events
    dropZone.addEventListener("dragenter", (e) => {
      e.preventDefault();
      dropZone.addClass("is-hovering");
    });
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropZone.addClass("is-hovering");
    });
    dropZone.addEventListener("dragleave", (e) => {
      if (!dropZone.contains(e.relatedTarget as Node)) {
        dropZone.removeClass("is-hovering");
      }
    });
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      // Dropping near the modal's edge could double-fire (5 files → 10 entries)
      // when a parent listener also caught the event. Stop bubbling so only this
      // dropZone handles the drop, and guard against any pathological re-entrance
      // with a same-tick sentinel.
      e.stopPropagation();
      if (this.dropInFlight) return;
      this.dropInFlight = true;
      // Clear on the next macrotask so a legitimate second drop (different
      // user action) still works.
      setTimeout(() => { this.dropInFlight = false; }, 0);

      dropZone.removeClass("is-hovering");
      // The data transfer empties once this handler returns, so snapshot the
      // folder entries and the plain files now.
      const entries = Array.from(e.dataTransfer?.items ?? [])
        .filter((item) => item.kind === "file" && typeof item.webkitGetAsEntry === "function")
        .map((item) => item.webkitGetAsEntry() as DroppedEntry | null)
        .filter((entry): entry is DroppedEntry => entry !== null);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (entries.some((entry) => entry.isDirectory)) {
        const session = this.captureModalSession();
        void filesFromDroppedEntries(entries).then(({ files: found, truncated }) => {
          if (!this.isModalSessionCurrent(session)) return;
          if (truncated) notify.warn(`The folder holds more than ${DROPPED_FOLDER_FILE_CAP} sequence files. Added the first ${DROPPED_FOLDER_FILE_CAP}.`);
          if (found.length === 0) notify.warn("The dropped folder has no trace or sequence files.");
          else void this.handleFileList(found);
        }).catch((error) => {
          if (this.isModalSessionCurrent(session)) notify.error("Read dropped folder", error);
        });
      } else if (files.length > 0) {
        void this.handleFileList(files);
      }
    });

    // ── Source buttons ────────────────────────────────────────────────────
    const sourceBtns = parent.createDiv({ cls: "molbio-msa-builder-source-row" });
    this.sourceRowEl = sourceBtns;

    // Search vault (live). One door for traces, sequence files and
    // notes; the picker opens over the builder, which keeps every read in it.
    const vaultBtn = sourceBtns.createEl("button", {
      cls: "molbio-msa-builder-source-btn is-enabled",
      attr: {
        type: "button",
        "aria-label": "Search the vault for traces and sequences",
        "aria-description": "Search the vault for traces and sequences",
        "data-full-text": "Search the vault for traces and sequences",
      },
    });
    const vaultIcon = vaultBtn.createSpan({ cls: "molbio-msa-builder-source-btn-icon" });
    setIcon(vaultIcon, "search");
    vaultBtn.createSpan({ text: "Search vault" });
    vaultBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const parentSession = this.captureModalSession();
      // Register child so dismissing the builder
      // cascade-closes the picker instead of stranding it as an orphan.
      // Reads are mostly traces: open on the .ab1 chip, and say what the commit button adds.
      const child = new MsaVaultPickerModal(this.app, (seqs) => {
        if (!this.isModalSessionCurrent(parentSession)) return;
        this.addSequencesFromVault(seqs);
      }, { defaultFilter: "ab1", acceptLabel: "Add reads" });
      this.trackChildModal(child);
      child.open();
    });

    // Pick from inventory (live)
    const inventoryBtn = sourceBtns.createEl("button", {
      cls: "molbio-msa-builder-source-btn molbio-msa-builder-source-btn--inventory",
      attr: {
        type: "button",
        "aria-label": "Browse inventory for MSA sequences",
        "aria-description": "Pick sequences from the Inventory browser",
        "data-full-text": "Pick sequences from the Inventory browser",
      },
    });
    const invBtnIcon = inventoryBtn.createSpan({ cls: "molbio-msa-builder-source-btn-icon" });
    setIcon(invBtnIcon, "database");
    inventoryBtn.createSpan({ text: "Browse inventory" });
    inventoryBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openInventoryPicker();
    });

    // Sequencing portals hand back FASTA or bare bases to copy, not a file to drop.
    const pasteBtn = sourceBtns.createEl("button", {
      cls: "molbio-msa-builder-source-btn molbio-msa-builder-source-btn--paste",
      attr: { type: "button", "aria-expanded": "false", "aria-label": "Paste a FASTA or bare-base sequence as a read" },
    });
    const pasteIcon = pasteBtn.createSpan({ cls: "molbio-msa-builder-source-btn-icon" });
    setIcon(pasteIcon, "clipboard-paste");
    pasteBtn.createSpan({ text: "Paste sequence…" });
    const panel = parent.createDiv({ cls: "molbio-msa-builder-paste-panel" });
    panel.hidden = true;
    panel.dataset.open = "false";
    this.pastePanelEl = panel;
    const pasteBox = panel.createEl("textarea", {
      cls: "molbio-msa-builder-paste-text",
      // No stylesheet rule yet, so the box sizes itself: full width, monospace, like the other sequence boxes.
      attr: { rows: "6", spellcheck: "false", placeholder: ">read-name (optional)\nACGTACGT…", "aria-label": "Pasted sequence, FASTA or bare bases", style: "width: 100%; box-sizing: border-box; font-family: var(--font-monospace);" },
    }) as HTMLTextAreaElement;
    const pasteActions = panel.createDiv({ cls: "molbio-msa-builder-paste-actions" });
    const addPasted = pasteActions.createEl("button", { text: "Add pasted sequence", cls: "mod-cta", attr: { type: "button" } });
    addPasted.addEventListener("click", () => {
      if (this.addPastedReads(pasteBox.value)) {
        pasteBox.value = "";
        this.setPasteOpen(pasteBtn, false);
      } else pasteBox.focus();
    });
    pasteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setPasteOpen(pasteBtn, panel.dataset.open !== "true");
      if (panel.dataset.open === "true") pasteBox.focus();
    });
  }

  private setPasteOpen(button: HTMLElement, open: boolean): void {
    if (!this.pastePanelEl) return;
    this.pastePanelEl.dataset.open = String(open);
    this.pastePanelEl.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  }

  /** Add the FASTA records, or the bare bases, pasted into the box. False when nothing usable was there. */
  private addPastedReads(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) { notify.warn("Paste a FASTA record or bare bases first."); return false; }
    try {
      const named = trimmed.startsWith(">");
      const reads = parseTextAsFasta("Pasted sequence", named ? trimmed : `>pasted\n${trimmed}`);
      for (const read of reads) {
        // Bare bases carry no name; a FASTA header's first word is the read's own.
        this.addRow({ ...read, name: named ? read.name : `Pasted read ${this.rows.length + 1}`, type: "FASTA", sourceLabel: "Pasted sequence" });
      }
      this.refresh();
      return true;
    } catch (error) {
      notify.warn(`Could not read the pasted sequence: ${error instanceof Error ? error.message.replace(/^parse failed:\s*/, "") : String(error)}`);
      return false;
    }
  }

  /** Open the InventoryModal in msa-pick mode; transforms picks → read rows. */
  private openInventoryPicker(): void {
    const parentSession = this.captureModalSession();
    const index = collectInventoryIndex(this.app);
    // Register child so dismissing the builder
    // cascade-closes the inventory picker instead of stranding it as an orphan.
    const child = new InventoryModal(this.app, index, null, {
      pickerMode: "msa-pick",
      onPicked: (results) => {
        if (!this.isModalSessionCurrent(parentSession)) return;
        for (const result of results) {
          this.addRow(inventoryPickToMsaRead(result));
        }
        this.refresh();
      },
    });
    this.trackChildModal(child);
    child.open();
  }

  private buildReadList(parent: HTMLElement): void {
    const section = parent.createDiv({ cls: "molbio-msa-builder-read-section" });
    this.readSectionEl = section;

    const listWrapper = section.createDiv({ cls: "molbio-msa-builder-read-list-wrapper" });

    // Empty state
    const emptyState = listWrapper.createDiv({ cls: "molbio-msa-builder-empty-state" });

    // Empty state icon — built via DOM so no innerHTML is needed
    const emptyIconEl = emptyState.createDiv({ cls: "molbio-msa-builder-empty-icon" });
    setIcon(emptyIconEl, "rows-3");

    emptyState.createEl("p", {
      cls: "molbio-msa-builder-empty-label",
      text: "No sequences.",
    });
    this.emptyStateEl = emptyState;

    // Read list
    const list = listWrapper.createDiv({ cls: "molbio-msa-builder-read-list" });
    list.setAttribute("role", "list");
    this.readListEl = list;

    // Initial render (empty state visible, list hidden)
    this.syncListVisibility();
  }

  private buildFooter(parent: HTMLElement): void {
    const footer = parent.createDiv({ cls: "molbio-msa-builder-footer" });
    this.footerEl = footer;

    this.footerCountEl = footer.createDiv({
      cls: "molbio-msa-builder-footer-count",
      attr: { id: "molbio-msa-builder-footer-count" },
    });
    this.updateFooterCount();

    const actions = footer.createDiv({ cls: "molbio-msa-builder-footer-actions" });

    new ButtonComponent(actions)
      .setButtonText("Cancel")
      .onClick(() => this.close());

    const buildBtn = new ButtonComponent(actions)
      .setButtonText("Continue: choose reference")
      .setCta()
      .setDisabled(true)
      .onClick(() => void this.handleBuild());
    this.buildBtn = buildBtn;
    buildBtn.buttonEl.addClass("molbio-msa-builder-build-btn");
    this.updateBuildButton();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // File handling
  // ──────────────────────────────────────────────────────────────────────────

  private async handleFileList(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const session = this.captureModalSession();
    this.pendingFileBatches++;
    this.updateBuildButton();
    this.dropZoneEl.setAttribute("aria-busy", "true");
    this.footerCountEl.setAttribute("role", "status");
    const previous = this.fileBatchTail;
    let finish!: () => void;
    this.fileBatchTail = new Promise<void>((resolve) => { finish = resolve; });
    try {
      if (previous) await previous;
      if (!this.isModalSessionCurrent(session)) return;
      if (exceedsBulkDropThreshold(files.length)) {
        const proceed = await this.confirmBulkDrop(files.length);
        if (!proceed || !this.isModalSessionCurrent(session)) return;
      }
      for (const [index, file] of files.entries()) {
        if (!this.isModalSessionCurrent(session)) return;
        this.footerCountEl.setText(`Importing ${index + 1} of ${files.length}: ${file.name}`);
        // Let the status paint before AB1 parsing occupies the main thread.
        await new Promise<void>((resolve) => setTimeout(resolve, 16));
        if (!this.isModalSessionCurrent(session)) return;
        await this.parseAndAddFile(file, session);
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.dropZoneEl.addClass("is-dropped");
      setTimeout(() => {
        if (this.isModalSessionCurrent(session)) this.dropZoneEl.removeClass("is-dropped");
      }, 600);
    } finally {
      finish();
      if (this.isModalSessionCurrent(session) && --this.pendingFileBatches === 0) {
        this.dropZoneEl.removeAttribute("aria-busy");
        this.refresh();
      }
    }
  }

  /**
   * Entry points hand over files or vault paths. Add them in order, then, for
   * a Step 2 launch (Re-anchor), continue once every read has landed so the
   * reference choice opens with the full read set.
   */
  private startLaunch(): void {
    const { initialFiles, initialVaultPaths, initialStep } = this.launch;
    if (!initialFiles?.length && !initialVaultPaths?.length && initialStep !== 2) return;
    const session = this.captureModalSession();
    void (async () => {
      if (initialFiles?.length) await this.handleFileList(initialFiles);
      if (initialVaultPaths?.length) await this.addVaultPaths(initialVaultPaths, session);
      if (initialStep === 2 && this.isModalSessionCurrent(session) && this.validRows().length > 0) {
        await this.handleBuild();
      }
    })().catch((error) => {
      if (this.isModalSessionCurrent(session)) notify.error("Add reads", error);
    });
  }

  /** Add traces, sequence files and sequence notes by vault path. */
  private async addVaultPaths(paths: string[], session = this.captureModalSession()): Promise<void> {
    const entries: IndexedSequence[] = [];
    for (const path of new Set(paths)) {
      if (!this.isModalSessionCurrent(session)) return;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        this.addErrorRow(path.split("/").pop() || path, "Not found in the vault.");
        continue;
      }
      try {
        if (/^(ab1|abi)$/i.test(file.extension)) {
          if (file.stat.size > MAX_AB1_BYTES) throw new Error("Trace is too large to import (32 MB limit).");
          const found = parseAb1Buffer(await this.app.vault.readBinary(file), file.path);
          if (found.length === 0) throw new Error("This is not a readable Sanger trace.");
          entries.push(...found);
        } else if (file.extension === "md") {
          const found = parseNoteForSequences(await this.app.vault.cachedRead(file), file.path);
          if (found.length > 0) {
            entries.push(...found);
          } else {
            // A Sanger trace note holds no bases; it names its trace in its metadata.
            const named = this.app.metadataCache?.getFileCache?.(file)?.frontmatter?.["molbio-verification-trace"];
            const trace = typeof named === "string" ? this.app.vault.getAbstractFileByPath(named) : null;
            if (!(trace instanceof TFile) || !/^(ab1|abi)$/i.test(trace.extension)) throw new Error("This note holds no sequence or trace.");
            if (trace.stat.size > MAX_AB1_BYTES) throw new Error("Trace is too large to import (32 MB limit).");
            const read = parseAb1Buffer(await this.app.vault.readBinary(trace), trace.path);
            if (read.length === 0) throw new Error("This is not a readable Sanger trace.");
            entries.push(...read);
          }
        } else {
          const parsed = await parseDroppedFile(new File([await this.app.vault.readBinary(file)], file.name));
          for (const [index, seq] of parsed.entries()) {
            this.addRow({ ...seq, id: `vault:${file.path}::file::${index}`, sourceNotePath: file.path });
          }
        }
      } catch (err) {
        this.addErrorRow(file.name, err instanceof Error ? err.message : String(err));
      }
    }
    if (!this.isModalSessionCurrent(session)) return;
    if (entries.length > 0) this.addSequencesFromVault(entries);
    else this.refresh();
  }

  /** A vault trace carries no quality values in its index row; read them once, in the background. */
  private async loadTraceStats(row: ReadRow): Promise<void> {
    const file = row.seq.vaultFilePath ? this.app.vault.getAbstractFileByPath(row.seq.vaultFilePath) : null;
    if (!(file instanceof TFile) || file.stat.size > MAX_AB1_BYTES) return;
    const session = this.captureModalSession();
    try {
      const parsed = parseAb1(await this.app.vault.readBinary(file));
      if (!parsed.ok || parsed.baseCalls.length === 0 || !this.isModalSessionCurrent(session) || !this.rows.includes(row)) return;
      row.stats = qualityStats(parsed.baseCalls.map((call) => call.quality));
      const el = this.rowEls.get(row.id);
      if (el?.isConnected) this.renderRow(row, el);
    } catch {
      // The readout is advisory; the read itself is already in the list.
    }
  }

  private async addActiveTrace(): Promise<void> {
    const file = this.activeTrace;
    if (!file || file.stat.size > MAX_AB1_BYTES) return;
    const session = this.captureModalSession();
    try {
      const entries = parseAb1Buffer(await this.app.vault.readBinary(file), file.path);
      if (this.isModalSessionCurrent(session) && entries.length > 0
        && !this.rows.some((row) => row.seq.vaultFilePath === file.path)) {
        this.addSequencesFromVault(entries, true);
      }
    } catch {
      // The open trace may have been removed while the modal was opening.
    }
  }

  private async parseAndAddFile(file: File, session: number): Promise<void> {
    try {
      const seqs = await parseDroppedFile(file);
      if (!this.isModalSessionCurrent(session)) return;
      for (const seq of seqs) {
        const added = this.addRow(seq);
        if (added?.id && (seq.type === "FASTA" || seq.type === "GenBank")) {
          this.droppedTemplateIds.add(added.id);
        }
      }
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.addErrorRow(file.name, msg);
    }
  }

  private addRow(seq: BuilderSequence): BuilderSequence | undefined {
    if (seq.sequence.length > PER_READ_BP_HARD_CAP) {
      this.addErrorRow(
        seq.name,
        `Sequence too long: ${(seq.sequence.length / 1000).toFixed(0)} kbp — max ${PER_READ_BP_HARD_CAP / 1000} kbp per read`,
      );
      return;
    }
    // A vault trace or record already in the list is skipped, not added again under a "-2" identity.
    const duplicate = this.rows.find((row) => !row.error && MSABuilderModal.sameVaultRead(row.seq, seq));
    if (duplicate) {
      this.noteSkippedDuplicate(seq.name);
      return;
    }
    const stable = this.withStableReadIdentity(seq);
    this.rows.push({
      id: nextRowId++,
      seq: stable,
      previewOpen: false,
      stats: stable.quality.length > 0 ? qualityStats(stable.quality) : undefined,
    });
    return stable;
  }

  /** Two rows are the same vault read when they name the same trace file, or the same record in the same note. */
  private static sameVaultRead(existing: ParsedSequence, added: ParsedSequence): boolean {
    if (added.vaultFilePath) return existing.vaultFilePath === added.vaultFilePath;
    return Boolean(added.id?.startsWith("vault:")) && existing.id === added.id;
  }

  /** Report skipped duplicates once per add, however many a pick held. */
  private noteSkippedDuplicate(name: string): void {
    this.skippedDuplicateReads.push(name);
    if (this.skippedDuplicateReads.length > 1) return;
    queueMicrotask(() => {
      const names = this.skippedDuplicateReads.splice(0);
      if (names.length === 0) return;
      notify.warn(names.length === 1
        ? `${names[0]} is already in the list.`
        : `${names.length} reads are already in the list: ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}.`);
    });
  }

  /**
   * A visible filename is never an identity: two folders can both contain
   * `read.ab1`, and a FASTA block can contain repeated labels.  Preserve a
   * supplied persisted ID, otherwise create a builder-local stable ID.  The
   * serializer owns the durable layout representation; this only guarantees
   * that every row handed to it is distinct.
   */
  private withStableReadIdentity(seq: BuilderSequence): BuilderSequence {
    const candidate = seq.id?.trim();
    const used = new Set(this.rows.map((row) => row.seq.id).filter((id): id is string => Boolean(id)));
    const base = candidate && !used.has(candidate)
      ? candidate
      : `msa-read-${nextRowId + 1}`;
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      id = `${base}-${suffix++}`;
    }
    return {
      ...seq,
      id,
      sourceNotePath: vaultReadSourcePath(seq),
      manualStrand: seq.manualStrand ?? null,
    };
  }

  /**
   * Add sequences from the vault picker.
   * Converts IndexedSequence → ParsedSequence and appends each to the read list.
   */
  addSequencesFromVault(seqs: IndexedSequence[], asFirstRead = false): void {
    const start = this.rows.length;
    for (const s of seqs) {
      const type: ParsedSequence["type"] =
        s.source === "ab1" ? "AB1"
          : s.source === "genbank-codeblock" ? "GenBank" : "FASTA";
      const indexed = s as IndexedSequence & { blockId?: string; recordIndex?: number };
      const parsed: BuilderSequence = {
        // Keep the exact vault source and record identity through the builder.
        // The display label can repeat; this locator cannot.
        id: `vault:${s.notePath}::${indexed.blockId ?? s.sourceLineNo}::${indexed.recordIndex ?? 0}`,
        sourceNotePath: s.notePath,
        name: s.name,
        sequence: s.sequence,
        quality: [],
        type,
        sourceLabel: `${s.notePath} (vault)`,
        manualStrand: null,
        // A loose vault AB1 already has durable trace bytes at this path.
        // Keep the reference rather than flattening called bases into an
        // inline FASTA row; the writer emits `file:` and the viewer reloads
        // the chromatogram channels from the original binary.
        vaultFilePath: s.source === "ab1" ? s.notePath : undefined,
        sourceRevision: s.sourceRevision,
      };
      if (this.addRow(parsed)) {
        this.rows[this.rows.length - 1]!.fileName = s.notePath.split("/").pop() || s.notePath;
        if (parsed.vaultFilePath) void this.loadTraceStats(this.rows[this.rows.length - 1]!);
      }
    }
    if (asFirstRead) this.rows.unshift(...this.rows.splice(start));
    else this.sortVaultReadsByFileName();
    this.refresh();
  }

  /**
   * Reads picked from the vault list by file name (001, 002, ...) across every add, so a read
   * added later takes its place among the earlier ones. Other rows keep their places.
   */
  private sortVaultReadsByFileName(): void {
    const slots = this.rows.flatMap((row, index) => (row.fileName ? [index] : []));
    const sorted = slots
      .map((index) => this.rows[index]!)
      .sort((a, b) => a.fileName!.localeCompare(b.fileName!, undefined, { numeric: true }));
    slots.forEach((index, k) => { this.rows[index] = sorted[k]!; });
  }

  private addErrorRow(filename: string, message: string): void {
    this.rows.push({
      id: nextRowId++,
      seq: {
        id: `msa-read-${nextRowId}`,
        name: filename,
        sequence: "",
        quality: [],
        type: "FASTA",
        sourceLabel: filename,
        manualStrand: null,
      },
      previewOpen: false,
      error: message,
    });
  }

  private removeRow(id: number): void {
    this.rows = this.rows.filter((r) => r.id !== id);
    this.refresh();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Render helpers
  // ──────────────────────────────────────────────────────────────────────────

  private refresh(): void {
    this.renderReadList();
    this.updateFooterCount();
    this.updateBuildButton();
  }

  private syncListVisibility(): void {
    const hasRows = this.rows.length > 0;
    this.emptyStateEl.toggleClass("is-hidden", hasRows);
    this.readListEl.toggleClass("is-hidden", !hasRows);
    // The modal opens at the "canvas" size tier (1200×~700), sized
    // for a populated read list / eventual alignment view. At the empty
    // drop-zone-only stage that leaves ~2/3 of the frame blank. Toggle a
    // modifier class so styles.css can shrink the frame to content while
    // empty and restore the canvas tier once a read lands.
    this.modalEl.toggleClass("molbio-msa-builder-modal--populated", hasRows);
  }

  private renderReadList(): void {
    this.readListEl.empty();
    this.rowEls.clear();
    this.syncListVisibility();

    for (const row of this.rows) {
      const rowEl = this.readListEl.createDiv({
        cls: [
          "molbio-msa-builder-row",
          row.error ? "is-error" : "",
        ].filter(Boolean).join(" "),
        attr: { role: "listitem" },
      });
      this.rowEls.set(row.id, rowEl);
      this.renderRow(row, rowEl);
    }
  }

  private renderRow(row: ReadRow, el: HTMLElement): void {
    el.empty();

    // ── Left: icon + name + meta ─────────────────────────────────────────
    const left = el.createDiv({ cls: "molbio-msa-builder-row-left" });

    const iconEl = left.createDiv({ cls: "molbio-msa-builder-row-icon" });
    setIcon(iconEl, row.error ? "alert-circle" : this.iconForType(row.seq.type));

    const info = left.createDiv({ cls: "molbio-msa-builder-row-info" });
    info.createEl("span", {
      cls: "molbio-msa-builder-row-name",
      text: row.seq.name,
    });

    if (row.error) {
      info.createEl("span", {
        cls: "molbio-msa-builder-row-error",
        text: row.error,
      });
    } else {
      const meta = info.createEl("span", { cls: "molbio-msa-builder-row-meta" });
      const effectiveLength = effectiveSequenceOf(row.seq).length;
      const sourceLength = row.seq.sequence.length;
      meta.createSpan({
        text: effectiveLength === sourceLength
          ? `${sourceLength.toLocaleString()} bp`
          : `${effectiveLength.toLocaleString()} bp after trim · ${sourceLength.toLocaleString()} bp source`,
      });
      if (row.stats) {
        const low = row.stats.meanQ < 20;
        meta.createSpan({ cls: "molbio-msa-builder-row-meta-sep", text: " · " });
        meta.createSpan({
          cls: low ? "molbio-msa-builder-row-q is-low" : "molbio-msa-builder-row-q",
          text: `Mean Q ${row.stats.meanQ.toFixed(1)}${low ? " (low)" : ""}`,
        });
        meta.createSpan({ cls: "molbio-msa-builder-row-meta-sep", text: " · " });
        meta.createSpan({ text: `Q20 span ${row.stats.q20Bp.toLocaleString()} bp` });
      }
      meta.createSpan({ cls: "molbio-msa-builder-row-meta-sep", text: " · " });
      meta.createSpan({
        cls: "molbio-msa-builder-row-strand",
        text: `Strand ${row.seq.manualStrand === -1 ? "− (RC)" : "+"}`,
      });
    }

    // ── Center: type badge + controls ────────────────────────────────────
    const center = el.createDiv({ cls: "molbio-msa-builder-row-center" });

    if (!row.error) {
      center.createEl("span", {
        cls: `molbio-msa-builder-type-badge is-${row.seq.type.toLowerCase().replace("genbank", "gb")}`,
        text: row.seq.type,
      });

      // RC toggle
      const rcActive = row.seq.manualStrand === -1;
      const rcBtn = center.createEl("button", {
        cls: "molbio-msa-builder-rc-btn",
        attr: {
          type: "button",
          "aria-label": "RC (reverse complement)",
          "aria-description": rcActive ? "Reverse complement active — click to revert" : "Reverse complement",
          "data-full-text": rcActive ? "Reverse complement active — click to revert" : "Reverse complement",
          "aria-pressed": String(rcActive),
        },
        text: "RC",
      });
      rcBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        // Keep called bases and any AB1 binary immutable. The persisted
        // strand orientation lets the writer/viewer orient the row without
        // drifting its trace coordinates or overwriting trace bytes.
        row.seq = { ...row.seq, manualStrand: rcActive ? null : -1 };
        this.renderRow(row, el);
        this.updateFooterCount();
      });

      // Preview toggle
      const prevBtn = center.createEl("button", {
        cls: "molbio-msa-builder-preview-btn",
        attr: {
          type: "button",
          "aria-label": row.previewOpen ? "Hide sequence preview" : "Show sequence preview",
          "aria-description": row.previewOpen ? "Hide preview" : "Show sequence preview",
          "data-full-text": row.previewOpen ? "Hide preview" : "Show sequence preview",
          "aria-expanded": String(row.previewOpen),
        },
      });
      const prevIcon = prevBtn.createSpan();
      setIcon(prevIcon, row.previewOpen ? "chevron-up" : "chevron-down");
      prevBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        row.previewOpen = !row.previewOpen;
        this.renderRow(row, el);
      });
    }

    // ── Right: remove button ──────────────────────────────────────────────
    const right = el.createDiv({ cls: "molbio-msa-builder-row-right" });
    const removeBtn = right.createEl("button", {
      cls: "molbio-msa-builder-remove-btn",
      attr: {
        type: "button",
        "aria-label": `Remove ${row.seq.name}`,
        "aria-description": "Remove",
        "data-full-text": "Remove",
      },
    });
    setIcon(removeBtn, "x");
    removeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.removeRow(row.id);
    });

    // ── Preview panel ─────────────────────────────────────────────────────
    const effectiveSequence = effectiveSequenceOf(row.seq);
    if (row.previewOpen && !row.error && effectiveSequence) {
      const preview = el.createDiv({ cls: "molbio-msa-builder-row-preview" });
      const seq = row.seq.manualStrand === -1
        ? reverseComplement(effectiveSequence)
        : effectiveSequence;
      const first = seq.slice(0, PREVIEW_BP);
      const last  = seq.slice(-PREVIEW_BP);
      const hasMiddle = seq.length > PREVIEW_BP * 2;

      preview.createEl("span", { cls: "molbio-msa-builder-preview-label", text: "5′ " });
      preview.createEl("code", { cls: "molbio-msa-builder-preview-seq", text: first });
      if (hasMiddle) {
        preview.createEl("span", { cls: "molbio-msa-builder-preview-ellipsis", text: " … " });
        preview.createEl("code", { cls: "molbio-msa-builder-preview-seq", text: last });
      }
      preview.createEl("span", { cls: "molbio-msa-builder-preview-label", text: " 3′" });
    }
  }

  private iconForType(type: string): string {
    switch (type) {
      case "AB1":       return "activity";
      case "FASTA":     return "file-text";
      case "GenBank":   return "file-code";
      case "SEQ":       return "file";
      case "inventory": return "database";
      default:          return "file";
    }
  }

  private updateFooterCount(): void {
    const valid = this.validRows();
    const count = valid.length;
    const bp = valid.reduce((sum, row) => sum + effectiveSequenceOf(row.seq).length, 0);
    if (count === 0) {
      this.footerCountEl.classList.add("is-empty");
      this.footerCountEl.setText("Add 1 sequence to continue.");
    } else {
      this.footerCountEl.classList.remove("is-empty");
      this.footerCountEl.setText(
        `${count} sequence${count !== 1 ? "s" : ""} · ${bp.toLocaleString()} bp total`,
      );
    }
  }

  private updateBuildButton(): void {
    const disabled = this.pendingFileBatches > 0 || this.validRows().length === 0;
    this.buildBtn.setDisabled(disabled);
    if (disabled) {
      this.buildBtn.buttonEl.setAttribute("aria-disabled", "true");
      this.buildBtn.buttonEl.setAttribute("aria-describedby", this.footerCountEl.id);
      this.buildBtn.buttonEl.setAttribute("data-disabled-reason", MSA_BUILD_DISABLED_REASON);
      if (this.pendingFileBatches > 0) this.buildBtn.buttonEl.setAttribute("data-disabled-reason", "Reading sequence files…");
    } else {
      this.buildBtn.buttonEl.removeAttribute("aria-disabled");
      this.buildBtn.buttonEl.removeAttribute("aria-describedby");
      this.buildBtn.buttonEl.removeAttribute("data-disabled-reason");
    }
  }

  private validRows(): ReadRow[] {
    return this.rows.filter((r) => !r.error && r.seq.sequence.length > 0);
  }

  /**
   * Preserve the intake/list DOM between workflow steps while removing it
   * from layout and the accessibility tree. Hiding instead of rebuilding is
   * important here: row-level RC/preview state and every installed listener
   * survive a round-trip through the reference chooser.
   */
  private setFirstStepVisible(visible: boolean): void {
    for (const el of [this.stepTitleEl, this.dropZoneEl, this.sourceRowEl, this.readSectionEl, this.pastePanelEl]) {
      if (!el) continue;
      el.hidden = el === this.pastePanelEl ? !visible || this.pastePanelEl?.dataset.open !== "true" : !visible;
      if (visible) {
        el.removeAttribute("aria-hidden");
      } else {
        el.setAttribute("aria-hidden", "true");
      }
    }
    this.footerEl.hidden = !visible;
    this.footerEl.toggleClass("is-hidden", !visible);
  }

  /** Scroll the next workflow control into view after its hidden step settles. */
  private revealWorkflowControl(control: HTMLElement | null): void {
    if (!control || typeof window === "undefined") return;
    window.setTimeout(() => {
      if (
        !control.isConnected
        || control.closest(".is-hidden, [hidden], [aria-hidden='true']")
      ) return;
      if (typeof control.scrollIntoView === "function") {
        control.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }, 0);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Build action — shows anchor chooser panel
  // ──────────────────────────────────────────────────────────────────────────

  private async handleBuild(): Promise<void> {
    if (this.pendingFileBatches > 0) return;
    const valid = this.validRows();
    if (valid.length === 0) return;
    const seqs = valid.map((r) => r.seq);

    // ── Capacity guards ────────────────────────────────────────────────────
    const hardCap = effectiveReadHardCap();

    if (valid.length > hardCap) {
      notify.warn(`MSA cap is ${hardCap} read${hardCap !== 1 ? "s" : ""}. Remove some to continue.`);
      return;
    }

    if (exceedsTotalBpHardCap(seqs)) {
      const mbp = (totalBp(seqs) / 1_000_000).toFixed(1);
      notify.warn(`Total alignment is ${mbp} Mbp — exceeds the 5 Mbp limit. Remove some reads.`);
      return;
    }

    if (valid.length > READ_SOFT_CAP) {
      notify.warn(
        `Many reads (${valid.length}) — render may be slow. ` +
        `Use Show/Hide filter after build to focus.`,
      );
    }

    if (exceedsTotalBpSoftCap(seqs)) {
      const mbp = (totalBp(seqs) / 1_000_000).toFixed(1);
      notify.warn(
        `Total bp = ${mbp} Mbp — build will be slow. Consider trimming reads.`,
      );
    }

    // ── Show anchor chooser panel ─────────────────────────────────────────
    this.showAnchorChooser(seqs);
  }

  /**
   * Manual offsets and custom translation lanes use template coordinates.
   * A Re-anchor that keeps the same source may retain them; a different source
   * must start placement from the aligner while preserving the row identity,
   * explicit strand, and display preferences.
   */
  private anchorMatchesInitial(anchor: AnchorConfig): boolean {
    const initial = this.initialAnchor;
    // Non-Re-anchor callers can preload a layout intentionally. They did not
    // provide an old template to compare, so preserve that layout.
    if (!initial) return true;
    if (initial.type !== anchor.type) return false;

    switch (initial.type) {
      case "none":
      case "synthesize":
        return true;
      case "read":
        if (initial.readId || anchor.readId) {
          return Boolean(initial.readId) && initial.readId === anchor.readId;
        }
        return initial.readName === anchor.readName;
      case "external": {
        const left = initial.templateReference;
        const right = anchor.templateReference;
        if (left || right) {
          if (!left || !right) return false;
          const sameReference = left.path === right.path
            && left.source === right.source
            && left.blockId === right.blockId
            && left.recordIndex === right.recordIndex;
          if (!sameReference) return false;
          // Build resolves the locator again before comparing DNA snapshots.
          // Without both snapshots, keeping old coordinates is unsafe.
          return Boolean(initial.externalSeq) && initial.externalSeq === anchor.externalSeq
            && (!initial.referenceFingerprint || initial.referenceFingerprint === anchor.referenceFingerprint);
        }
        // A pasted reference has no durable locator. Raw equality is
        // deliberately conservative: changing whitespace merely drops an
        // offset, whereas treating edited DNA as the same template corrupts
        // placement coordinates.
        return initial.externalSeq === anchor.externalSeq;
      }
    }
  }

  private rowsForAnchor(seqs: BuilderSequence[], anchor: AnchorConfig): BuilderSequence[] {
    if (this.anchorMatchesInitial(anchor)) return seqs;
    return seqs.map((seq) => {
      if (!seq.layout || !("manualOffset" in seq.layout)) return seq;
      const { manualOffset: _oldOffset, ...displayLayout } = seq.layout;
      return {
        ...seq,
        layout: Object.keys(displayLayout).length > 0 ? displayLayout : undefined,
      };
    });
  }

  private optionsForAnchor(anchor: AnchorConfig): Partial<SangerMSAOptions> | undefined {
    if (!this.initialOptions) return undefined;
    if (this.anchorMatchesInitial(anchor)) return this.initialOptions;
    // Translation lanes are expressed against the prior template. Preserve
    // independent view/options policy, but never place an old lane on new DNA.
    return { ...this.initialOptions, customTranslations: [] };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Anchor chooser panel (inline, below read list)
  // ──────────────────────────────────────────────────────────────────────────

  private showAnchorChooser(seqs: BuilderSequence[]): void {
    // Remove existing chooser if any
    this.chooserEl?.remove();

    // Step 2 owns the canvas: collapse Step 1 without destroying its state.
    this.setFirstStepVisible(false);

    const chooserId = `molbio-msa-chooser-${Date.now().toString(36)}`;
    const chooser = this.contentEl.createEl("section", {
      cls: "molbio-msa-chooser",
      attr: {
        "aria-labelledby": `${chooserId}-title`,
        "data-workflow-step": "2",
      },
    });
    this.chooserEl = chooser;

    chooser.createEl("h3", {
      cls:  "molbio-msa-chooser-title",
      text: "Step 2 of 2: Choose alignment reference",
      attr: { id: `${chooserId}-title` },
    });

    const chooserCount = chooser.createEl("p", {
      cls: "molbio-modal-hint molbio-msa-chooser-count",
      attr: { role: "status", "aria-live": "polite" },
    });
    const radioGroup = chooser.createDiv({ cls: "molbio-msa-chooser-radio-group" });
    // "vault" joins the other anchor options.
    // Maps to AnchorConfig.type = "external" at build time. The picker keeps
    // the exact path/block/record locator alongside the display name, so the
    // document resolver can reload current annotated source material.
    type AnchorRadioValue = "none" | "read" | "synthesize" | "external" | "vault";
    const initialAnchor = this.initialAnchor;
    let selectedType: AnchorRadioValue = "none";
    let selectedReadId = seqs.find((seq) => effectiveSequenceOf(seq).length > 0)?.id ?? seqs[0]?.id ?? "";
    if (initialAnchor?.type === "read") {
      // Current builders serialize IDs. Retain a narrow legacy fallback for
      // old callers that only supplied a name, but never guess among duplicate
      // labels.
      const byId = initialAnchor.readId
        ? seqs.find((seq) => seq.id === initialAnchor.readId)
        : undefined;
      const sameNamed = initialAnchor.readName
        ? seqs.filter((seq) => seq.name === initialAnchor.readName)
        : [];
      const restored = byId ?? (sameNamed.length === 1 ? sameNamed[0] : undefined);
      if (restored?.id) {
        selectedType = "read";
        selectedReadId = restored.id;
      }
    } else if (initialAnchor?.type === "synthesize") {
      selectedType = "synthesize";
    } else if (initialAnchor?.type === "external") {
      selectedType = initialAnchor.templateReference ? "vault" : "external";
    }
    // Provider FASTA exports can still be reads. Compare names after all drops
    // finish so a trace imported later excludes its matching sequence export.
    const sequenceFileStem = (name: string): string => name.replace(/.*[/\\]/, "")
      .replace(/\.(fasta|fa|fas|fna|gb|gbk|genbank)$/i, "");
    const traceSuffix = /\.(ab1|abi|scf|seq)$/i;
    const readStem = (name: string): string => sequenceFileStem(name).replace(traceSuffix, "").toLowerCase();
    const traceStems = new Set(seqs.filter(seq => seq.type === "AB1")
      .flatMap(seq => [readStem(seq.name), readStem(seq.sourceLabel)]));
    const droppedTemplates = seqs.filter(seq => this.droppedTemplateIds?.has(seq.id!)
      && ![seq.name, seq.sourceLabel].some(name => traceSuffix.test(sequenceFileStem(name)) || traceStems.has(readStem(name))));
    // Preserve explicit Re-anchor choices. A dropped template needs another
    // usable read; a lone sequence keeps the active-plasmid fallback.
    const droppedTemplate = droppedTemplates.length === 1 && effectiveSequenceOf(droppedTemplates[0]).length > 0
      && seqs.some(seq => seq !== droppedTemplates[0] && effectiveSequenceOf(seq).length > 0)
      ? droppedTemplates[0] : undefined;
    if (!initialAnchor) {
      if (droppedTemplate) {
        selectedType = "read";
        selectedReadId = droppedTemplate.id!;
      } else if (this.activePlasmid) selectedType = "vault";
    }
    // Back from Step 2 keeps the choices made there. A read that has since left the list is not kept.
    const memory = this.chooserMemory;
    if (memory) {
      selectedType = memory.selectedType;
      if (seqs.some((seq) => seq.id === memory.selectedReadId)) selectedReadId = memory.selectedReadId;
    }
    // State for the "Pick from vault" option.
    // Populated by the vault picker callback; consumed by the Build click
    // handler. Stored on the closure so the picker can be re-opened to swap
    // the selection without touching the unrelated external/paste textarea.
    let vaultPickedSeq: string | null =
      initialAnchor?.type === "external" ? initialAnchor.externalSeq ?? null : null;
    let vaultPickedName: string | null =
      initialAnchor?.type === "external" ? initialAnchor.externalName ?? null : null;
    // Capture the picked note's vault path so handleBuildWithAnchor
    // can forward-fill `built_against:` onto a newly created MSA note.
    let vaultPickedNotePath: string | null =
      initialAnchor?.type === "external" ? initialAnchor.externalNotePath ?? null : null;
    // The picker locator is the durable identity. `vaultPickedSeq` only keeps
    // the immediate preview/build path usable until the document resolver
    // reloads the exact current vault block on reopen.
    let vaultPickedReference: SangerTemplateReference | null =
      initialAnchor?.type === "external" ? initialAnchor.templateReference ?? null : null;
    let vaultChoiceVersion = 0;
    if (memory) {
      vaultPickedSeq = memory.vaultPickedSeq;
      vaultPickedName = memory.vaultPickedName;
      vaultPickedNotePath = memory.vaultPickedNotePath;
      vaultPickedReference = memory.vaultPickedReference;
      vaultChoiceVersion = memory.vaultChoiceVersion;
    }
    // The open plasmid is the starting template until a choice is made, or restored from memory.
    const loadActivePlasmid = !initialAnchor && !!this.activePlasmid
      && (!memory || (memory.vaultChoiceVersion === 0 && !memory.vaultPickedSeq));
    let anchorDropInFlight = false;
    let anchorDropError: string | null = null;
    let refreshChooserBuildEnabled: () => void = () => {};
    let syncDestination: () => void = () => {};
    let buildProgress = "";
    // ── Radio option helper ────────────────────────────────────────────────
    const makeRadio = (
      value: AnchorRadioValue,
      label: string,
      subtext: string,
    ): HTMLElement => {
      const item = radioGroup.createDiv({ cls: "molbio-msa-chooser-option" });
      const labelEl = item.createEl("label", { cls: "molbio-msa-chooser-option-label" });
      const radio = labelEl.createEl("input", {
        attr: { type: "radio", name: "msa-anchor", value },
      }) as HTMLInputElement;
      if (value === selectedType) radio.checked = true;
      labelEl.createEl("span", {
        cls:  "molbio-msa-chooser-option-text",
        text: label,
      });
      if (subtext) item.createEl("p", { cls: "molbio-msa-chooser-option-subtext", text: subtext });

      // Keep the native radio's focus, arrow-key and Space behavior while
      // extending its hit target to the card's subtext and empty space.
      // Nested fields and the label retain their own native interactions.
      item.addEventListener("click", (event) => {
        if (radio.disabled || !(event.target instanceof Element)) return;
        if (event.target.closest("label, input, select, textarea, button, a")) return;
        radio.focus();
        radio.click();
      });
      radio.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || radio.disabled) return;
        event.preventDefault();
        radio.click();
      });

      radio.addEventListener("change", () => {
        if (radio.checked) {
          const session = this.captureModalSession();
          selectedType = value;
          updateDynamicContent();
          refreshChooserBuildEnabled();
          // Expanding Paste/Vault can make the newly revealed controls fall
          // below the chooser's local scrollport in a short window. Keep the
          // expanded fields in view without moving the modal. Targeting the
          // radio row is insufficient when its header is already visible but
          // its newly expanded child extends below the scrollport.
          window.setTimeout(() => {
            if (!this.isModalSessionCurrent(session)) return;
            const expandedArea = value === "external"
              ? item.querySelector<HTMLElement>(".molbio-msa-chooser-external")
              : value === "vault"
                ? item.querySelector<HTMLElement>(".molbio-msa-chooser-vault-area")
                : null;
            (expandedArea ?? item).scrollIntoView({ block: "nearest", behavior: "auto" });
          }, 0);
        }
      });

      return item;
    };

    // ── Option 1: Pick template from vault ──────────────────────────────────
    // Opens MsaVaultPickerModal for an existing vault reference without
    // re-pasting. The chosen entry maps to AnchorConfig.type = "external"
    // while retaining its exact source locator.
    const vaultOption = makeRadio(
      "vault",
      "Vault plasmid or sequence",
      "Align reads against a construct in your vault.",
    );
    const vaultArea = vaultOption.createDiv({ cls: "molbio-msa-chooser-vault-area" });
    const vaultPickerBtn = vaultArea.createEl("button", {
      cls: "molbio-msa-chooser-vault-pick-btn",
      text: "Browse",
      attr: { type: "button" },
    });
    const vaultPickedLabel = vaultArea.createEl("div", {
      cls: "molbio-msa-chooser-vault-picked-label",
      text: loadActivePlasmid ? "Loading active plasmid…" : "None selected",
    });
    if (vaultPickedReference) {
      const label = vaultPickedName || vaultPickedReference.path;
      const length = vaultPickedSeq?.trim().length;
      vaultPickedLabel.setText(
        length ? `${label} · ${length.toLocaleString()} bp` : label,
      );
    }
    if (loadActivePlasmid && this.activePlasmid) {
      const active = this.activePlasmid;
      const session = this.captureModalSession();
      void this.app.vault.cachedRead(active).then((source) => {
        if (!this.isModalSessionCurrent(session) || this.chooserEl !== chooser || vaultChoiceVersion !== 0) return;
        const entry = parseNoteForSequences(source, active.path)
          .find((item) => item.source === "plasmid-codeblock" && item.sequence.trim());
        if (!entry) throw new Error("Active plasmid has no sequence.");
        vaultPickedSeq = entry.sequence;
        vaultPickedName = entry.name;
        vaultPickedReference = templateReferenceFromIndexedSequence(entry);
        vaultPickedNotePath = active.path;
        vaultPickedLabel.setText(`${entry.name} · ${entry.length.toLocaleString()} bp`);
        refreshChooserBuildEnabled();
      }).catch(() => {
        if (!this.isModalSessionCurrent(session) || this.chooserEl !== chooser || vaultChoiceVersion !== 0) return;
        vaultPickedLabel.setText("Choose a vault template");
        if (selectedType === "vault") {
          selectedType = "none";
          radioGroup.querySelector<HTMLInputElement>('input[value="none"]')!.checked = true;
          updateDynamicContent();
        }
        refreshChooserBuildEnabled();
      });
    }
    vaultPickerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const parentSession = this.captureModalSession();
      // Register as a child modal so dismissing the
      // builder cascade-closes this anchor-scoped picker too. Same pattern as
      // openInventoryPicker() and the [Search vault] source button above.
      const child = new MsaVaultPickerModal(
        this.app,
        (picks) => {
          if (!this.isModalSessionCurrent(parentSession)) return;
          if (picks.length === 0) return;
          // Anchor is a single sequence; if the user multi-selects, take the
          // first and surface that the rest were dropped via the label.
          const first = picks[0];
          vaultChoiceVersion++;
          vaultPickedSeq  = first.sequence;
          vaultPickedName = first.name || first.noteTitle;
          vaultPickedReference = templateReferenceFromIndexedSequence(first);
          // Remember the picked source note path so it can be
          // written as `built_against:` when the new MSA note is created.
          vaultPickedNotePath = first.notePath || null;
          vaultPickedLabel.setText(
            `${vaultPickedName} · ${first.length.toLocaleString()} bp`,
          );
          refreshChooserBuildEnabled();
        },
        // A plasmid block retains circular topology and annotations through
        // its locator. The other source chips remain available for reads and
        // plain sequence templates.
        { defaultFilter: "plasmid-codeblock", singleSelect: true },
      );
      this.trackChildModal(child);
      child.open();
    });

    // ── Option 2: External paste ───────────────────────────────────────────
    const externalOption = makeRadio(
      "external",
      "Paste or drop reference",
      "Use an external DNA, FASTA, or GenBank sequence.",
    );
    const externalArea = externalOption.createDiv({ cls: "molbio-msa-chooser-external" });
    externalArea.hide();

    externalArea.createEl("label", {
      cls:  "molbio-msa-chooser-ext-label",
      attr: { for: `${chooserId}-template-name` },
      text: "Template name (optional)",
    });
    const extNameInput = externalArea.createEl("input", {
      cls:  "molbio-msa-chooser-ext-name",
      attr: { id: `${chooserId}-template-name`, type: "text", placeholder: "e.g. my-vector-FASTA" },
    }) as HTMLInputElement;
    let automaticReferenceName: string | null = null;
    // The default note name follows a named reference until the note's own name is edited.
    extNameInput.addEventListener("input", () => { automaticReferenceName = null; refreshChooserBuildEnabled(); });

    externalArea.createEl("label", {
      cls:  "molbio-msa-chooser-ext-label",
      attr: { for: `${chooserId}-template-sequence` },
      text: "Sequence (FASTA or raw DNA)",
    });
    const extTextarea = externalArea.createEl("textarea", {
      cls:  "molbio-msa-chooser-ext-textarea",
      attr: { id: `${chooserId}-template-sequence`, placeholder: ">header (optional)\nATCGATCG…", rows: "6", spellcheck: "false" },
    }) as HTMLTextAreaElement;
    if (initialAnchor?.type === "external" && !initialAnchor.templateReference) {
      // A pasted external anchor is still an external anchor on Re-anchor;
      // restore its source text only to that branch, never to the vault picker.
      extNameInput.value = initialAnchor.externalName ?? "";
      extTextarea.value = initialAnchor.externalSeq ?? "";
    }
    if (memory) {
      extNameInput.value = memory.extName;
      extTextarea.value = memory.extSeq;
      automaticReferenceName = memory.automaticReferenceName;
    }
    extTextarea.addEventListener("input", () => {
      anchorDropError = null;
    });
    extTextarea.addEventListener("input", () => refreshChooserBuildEnabled());

    // The hidden native picker and the drop target commit through one reader.
    const dropLabel = externalArea.createDiv({ cls: "molbio-msa-chooser-ext-drop" });
    dropLabel.createEl("span", { text: "Drop a FASTA or GenBank file, or " });
    const anchorPicker = dropLabel.createEl("input", { attr: { type: "file", accept: ANCHOR_FILE_EXTS, hidden: "" } });
    const anchorPick = dropLabel.createEl("button", { text: "Choose reference file", attr: { type: "button" } });
    anchorPick.addEventListener("click", () => anchorPicker.click());
    const readAnchorFile = (file: File): void => {
      if (this.chooserBuildInFlight || anchorDropInFlight) return;
      const session = this.captureModalSession();
      const isCurrent = () => this.isModalSessionCurrent(session) && this.chooserEl === chooser;
      anchorDropInFlight = true;
      anchorDropError = null;
      refreshChooserBuildEnabled();
      void parseDroppedFile(file)
        .then((references) => {
          if (!isCurrent()) return;
          if (references.length !== 1) {
            throw new Error(
              `Reference file contains ${references.length} sequences. Use a single-record FASTA or GenBank file.`,
            );
          }
          const reference = references[0];
          if (!reference?.sequence.trim()) {
            throw new Error("Reference file does not contain a usable sequence.");
          }
          extTextarea.value = reference.sequence;
          if (!extNameInput.value.trim() || extNameInput.value === automaticReferenceName) {
            automaticReferenceName = reference.name
              || file.name.replace(/\.(fasta|fa|fas|fna|gb|gbk|genbank)$/i, "");
            extNameInput.value = automaticReferenceName;
          }
        })
        .catch((error) => {
          if (!isCurrent()) return;
          anchorDropError = error instanceof Error ? error.message : String(error);
          notify.warn(`Could not use ${file.name}: ${anchorDropError}`);
        })
        .finally(() => {
          if (!isCurrent()) return;
          anchorDropInFlight = false;
          refreshChooserBuildEnabled();
        });
    };
    anchorPicker.addEventListener("change", () => {
      const file = anchorPicker.files?.[0];
      anchorPicker.value = "";
      if (file) readAnchorFile(file);
    });
    dropLabel.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      dropLabel.addClass("is-hovering");
    });
    dropLabel.addEventListener("dragleave", () => dropLabel.removeClass("is-hovering"));
    dropLabel.addEventListener("drop", (event) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      dropLabel.removeClass("is-hovering");
      const files = event.dataTransfer.files;
      if (files.length > 1) {
        notify.warn("Choose one reference file at a time.");
      } else if (files[0]) {
        readAnchorFile(files[0]);
      }
    });

    // ── Option 3: De novo consensus ───────────────────────────────────────────────
    makeRadio(
      "synthesize",
      "De novo consensus from reads",
      "Build a template from the reads' consensus.",
    );

    // ── Option 4: Pick read ────────────────────────────────────────────────
    const readOption = makeRadio(
      "read",
      "One of the input reads",
      "Use one input read as the template.",
    );
    // A read cannot be both the template and a read to align against it: "1 template, 0 reads" is no alignment.
    const readRadio = readOption.querySelector<HTMLInputElement>('input[type="radio"]')!;
    const needsSecondRead = seqs.length < 2;
    if (needsSecondRead) {
      const subtext = readOption.querySelector(".molbio-msa-chooser-option-subtext");
      subtext?.setText("Needs at least two reads: add another in Step 1.");
    }
    const readDropdown = readOption.createEl("select", {
      cls: "molbio-msa-chooser-read-dropdown",
      attr: { "aria-label": "Anchor read" },
    }) as HTMLSelectElement;
    for (const seq of seqs) {
      const opt = document.createElement("option");
      opt.value = seq.id!;
      const effectiveLength = effectiveSequenceOf(seq).length;
      // Re-anchor passes reads already cut to their windows, so equal lengths do not prove "no trim".
      opt.textContent = `${seq.name} (${effectiveLength.toLocaleString()} bp${effectiveLength === seq.sequence.length ? "" : " after trim"})`;
      opt.disabled = effectiveLength === 0;
      readDropdown.appendChild(opt);
    }
    readDropdown.value = selectedReadId;
    readDropdown.addEventListener("change", () => {
      selectedReadId = readDropdown.value;
      refreshChooserBuildEnabled();
    });

    // ── Option 5: Reads only ──────────────────────────────────────────────
    makeRadio(
      "none",
      "Reads only (live consensus)",
      "No reference: align the reads to each other.",
    );

    function updateDynamicContent(): void {
      readDropdown.style.display = selectedType === "read" ? "" : "none";
      externalArea.style.display = selectedType === "external" ? "" : "none";
      vaultArea.style.display    = selectedType === "vault"    ? "" : "none";
    }
    updateDynamicContent();

    const normalizedExternalSequence = (): string => extTextarea.value
      .split("\n")
      .filter((line) => !line.startsWith(">") && !line.startsWith(";"))
      .join("")
      .replace(/\s/g, "");
    const chooserBuildBlockedReason = (): string | null => {
      if (this.chooserBuildInFlight) return buildProgress || "Building alignment…";
      if (anchorDropInFlight) return "Reading reference file…";
      // The locator preserves source identity at reopen, and the picked bases
      // prove this selection was usable when the user chose Build. Do not
      // defer a missing-sequence error into a newly written alignment note.
      if (selectedType === "vault" && (!vaultPickedSeq?.trim() || !vaultPickedReference)) {
        return "Choose a vault template to continue.";
      }
      if (selectedType === "external" && anchorDropError) {
        return anchorDropError;
      }
      if (selectedType === "external" && !normalizedExternalSequence()) {
        return "Paste a template sequence or choose a reference file to continue.";
      }
      if (selectedType === "read" && needsSecondRead) {
        return "Add a second read, or choose another reference: one read cannot be both the template and the read to align.";
      }
      if (selectedType === "read") {
        const selected = seqs.find((seq) => seq.id === selectedReadId);
        if (!selected || effectiveSequenceOf(selected).length === 0) {
          return "Choose a read that retains bases after trim.";
        }
      }
      if (selectedType === "synthesize" && !seqs.some((seq) => effectiveSequenceOf(seq).length > 0)) {
        return "Reset or reduce at least one trim before building a consensus reference.";
      }
      if (destinationChoice() === "new" && /^\/|(^|\/)\.\.(\/|$)/.test(destFolderInput.value.trim())) {
        return "Choose a folder inside the vault.";
      }
      return null;
    };

    // ── Destination ───────────────────────────────────────────────────────
    // A new note is the default. Updating replaces one alignment in place
    // (Re-anchor, + Add read); inserting writes into the note being edited.
    const destGroup = chooser.createEl("fieldset", { cls: "molbio-msa-chooser-destination" });
    destGroup.createEl("legend", { cls: "molbio-msa-chooser-destination-legend", text: "Destination" });
    const updateEntry = this.launch.targetNotePath ? this.app.vault.getAbstractFileByPath(this.launch.targetNotePath) : null;
    const updateFile = updateEntry instanceof TFile && updateEntry.extension === "md" ? updateEntry : null;
    const editorTarget = this.captureBuildDestination();
    const insertFile = editorTarget.kind === "editor" && editorTarget.file.extension === "md"
      && editorTarget.file !== updateFile ? editorTarget.file : null;
    type DestinationValue = "new" | "insert" | "update";
    let destinationValue: DestinationValue = updateFile ? "update" : "new";
    if (memory && (memory.destinationValue === "new" || (memory.destinationValue === "insert" && insertFile) || (memory.destinationValue === "update" && updateFile))) {
      destinationValue = memory.destinationValue;
    }
    const destinationChoice = (): DestinationValue => destinationValue;
    const destOption = (value: DestinationValue, label: string): HTMLElement => {
      const row = destGroup.createDiv({ cls: "molbio-msa-chooser-destination-option" });
      const radio = row.createEl("label").createEl("input", {
        attr: { type: "radio", name: "msa-destination", value },
      }) as HTMLInputElement;
      radio.checked = value === destinationValue;
      radio.parentElement!.createSpan({ text: label });
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        destinationValue = value;
        syncDestination();
        refreshChooserBuildEnabled();
      });
      return row;
    };
    const newRow = destOption("new", "New note");
    const newFields = newRow.createDiv({ cls: "molbio-msa-chooser-destination-fields" });
    newFields.createEl("label", { attr: { for: `${chooserId}-note-name` }, text: "Name" });
    const destNameInput = newFields.createEl("input", {
      cls: "molbio-msa-chooser-dest-name",
      attr: { id: `${chooserId}-note-name`, type: "text", autocomplete: "off" },
    }) as HTMLInputElement;
    newFields.createEl("label", { attr: { for: `${chooserId}-note-folder` }, text: "Folder" });
    const destFolderInput = newFields.createEl("input", {
      cls: "molbio-msa-chooser-dest-folder",
      attr: { id: `${chooserId}-note-folder`, type: "text", autocomplete: "off", placeholder: "Vault root" },
    }) as HTMLInputElement;
    let nameEdited = memory?.nameEdited ?? false;
    let folderEdited = memory?.folderEdited ?? false;
    if (nameEdited && memory) destNameInput.value = memory.destName;
    if (folderEdited && memory) destFolderInput.value = memory.destFolder;
    destNameInput.addEventListener("input", () => { nameEdited = true; refreshChooserBuildEnabled(); });
    destFolderInput.addEventListener("input", () => { folderEdited = true; refreshChooserBuildEnabled(); });
    if (insertFile) destOption("insert", `Insert into ${insertFile.basename}`);
    if (updateFile) destOption("update", `Update ${updateFile.basename}`);
    // The name follows the chosen construct and the folder follows its note, until edited.
    syncDestination = (): void => {
      // The note is named for its construct: the vault pick, or the name given to a pasted reference.
      const construct = selectedType === "vault" && vaultPickedReference ? vaultPickedName ?? undefined
        : selectedType === "external" ? extNameInput.value.trim() || undefined : undefined;
      if (!nameEdited) destNameInput.value = defaultAlignmentName(construct);
      if (!folderEdited) {
        const nextToConstruct = selectedType === "vault" && vaultPickedNotePath ? generatedOutputFolder(this.app, vaultPickedNotePath) : "";
        destFolderInput.value = nextToConstruct || configuredReportFolder(this.app);
      }
      newFields.hidden = destinationValue !== "new";
    };
    syncDestination();

    // ── Alignment & trim options ──────────────────────────────────────────
    const optionsEl = chooser.createEl("details", { cls: "molbio-msa-chooser-options" });
    optionsEl.createEl("summary", { text: "Alignment & trim options" });
    const trimQ = this.defaultTrimQ();
    const optionOverrides: Partial<SangerMSAOptions> = {};
    if (trimQ !== 20 && this.initialOptions?.qualityThreshold === undefined) optionOverrides.qualityThreshold = trimQ;
    if (memory) Object.assign(optionOverrides, memory.optionOverrides);
    optionsEl.open = memory?.optionsOpen === true;
    optionsEl.addEventListener("toggle", () => refreshChooserBuildEnabled());
    const optionCheckbox = (label: string, key: "autoTrim" | "showTraces"): void => {
      const initial = this.initialOptions?.[key] ?? true;
      const box = optionsEl.createEl("label", { cls: "molbio-msa-chooser-option-check" })
        .createEl("input", { attr: { type: "checkbox" } }) as HTMLInputElement;
      box.checked = optionOverrides[key] ?? initial;
      box.parentElement!.createSpan({ text: label });
      box.addEventListener("change", () => {
        if (box.checked === initial) delete optionOverrides[key];
        else optionOverrides[key] = box.checked;
        refreshChooserBuildEnabled();
      });
    };
    optionCheckbox(`Auto-trim low-quality ends (Q≥${trimQ})`, "autoTrim");
    optionCheckbox("Show chromatograms by default", "showTraces");

    // ── Chooser footer ────────────────────────────────────────────────────
    const chooserFooter = chooser.createDiv({ cls: "molbio-msa-chooser-footer" });
    const chooserBuildStatus = chooserFooter.createDiv({
      cls: "molbio-msa-chooser-build-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    chooserBuildStatus.id = `${chooserId}-build-status`;

    const chooserBackBtn = new ButtonComponent(chooserFooter)
      .setButtonText("Back")
      .onClick(() => {
        if (this.chooserBuildInFlight) return;
        chooser.remove();
        this.chooserEl = null;
        this.chooserPrimary = null;
        this.onBuildStatus = null;
        this.setFirstStepVisible(true);
        this.updateFooterCount();
        this.announce("Step 1 of 2: add and review sequences.");
        this.focusWorkflowTransition(this.footerEl, [
          ".molbio-msa-builder-build-btn:not(:disabled)",
        ]);
        this.revealWorkflowControl(this.buildBtn.buttonEl);
      });

    const chooserCancelBtn = new ButtonComponent(chooserFooter)
      .setButtonText("Cancel build")
      .onClick(() => {
        if (!this.chooserBuildInFlight || this.activeAttempt?.committing || this.activeAttempt?.committed) return;
        // Sessions captured by the running build stop matching, so it unwinds the
        // way a closed builder does: traces and notes it wrote are removed.
        this.buildEpoch++;
        this.buildSynthesisAbort?.abort();
        this.chooserBuildInFlight = false;
        buildProgress = "";
        chooser.removeAttribute("aria-busy");
        chooserBuildBtn.setButtonText("Build alignment");
        refreshChooserBuildEnabled();
        this.announce("Build cancelled.");
      });
    chooserCancelBtn.buttonEl.hidden = true;

    const startBuild = (): void => {
      if (this.chooserBuildInFlight) return;
      const blockedReason = chooserBuildBlockedReason();
      if (blockedReason) {
        notify.warn(blockedReason);
        if (selectedType === "external") extTextarea.focus();
        else if (selectedType === "vault") vaultPickerBtn.focus();
        return;
      }
      const anchor: AnchorConfig = (() => {
        switch (selectedType) {
          case "none":
            return { type: "none" };
          case "read":
            return { type: "read", readId: selectedReadId };
          case "synthesize":
            return { type: "synthesize" };
          case "external":
            return {
              type: "external",
              externalSeq:  extTextarea.value,
              externalName: extNameInput.value.trim() || undefined,
            };
          case "vault":
            // Map to AnchorType "external" so the
            // existing codeblock writer / template-resolver pipeline picks
            // it up unchanged. The locator, not the display name, selects
            // the source at reopen. We've already guarded null above.
            // Also propagate `externalNotePath` so the construction
            // path can forward-fill `built_against:` onto the new MSA note.
            return {
              type: "external",
              externalSeq:  vaultPickedSeq ?? undefined,
              externalName: vaultPickedName ?? undefined,
              externalNotePath: vaultPickedNotePath ?? undefined,
              templateReference: vaultPickedReference ?? undefined,
            };
        }
      })();
      const target: BuildTarget = { options: Object.keys(optionOverrides).length > 0 ? { ...optionOverrides } : undefined };
      if (destinationValue === "new") {
        target.name = destNameInput.value;
        target.folder = destFolderInput.value;
      } else if (destinationValue === "update" && updateFile) {
        target.updatePath = updateFile.path;
      }
      this.chooserBuildInFlight = true;
      buildProgress = "";
      chooser.setAttribute("aria-busy", "true");
      chooserBuildBtn.setButtonText("Building…");
      this.onBuildStatus = (text) => { buildProgress = text; refreshChooserBuildEnabled(); };
      refreshChooserBuildEnabled();
      // Close/reopen creates a distinct modal session. Bind this click to
      // its current session so a deferred trace write cannot update this
      // detached chooser or surface an error in a later instance.
      const session = this.captureModalSession();
      void this.handleBuildWithAnchor(seqs, anchor, session, destinationValue === "new", target)
        .catch((err) => {
          if (this.isModalSessionCurrent(session)) notify.error("Build alignment", err);
        })
        .finally(() => {
          if (!this.isModalSessionCurrent(session)) return;
          this.chooserBuildInFlight = false;
          buildProgress = "";
          chooser.removeAttribute("aria-busy");
          chooserBuildBtn.setButtonText("Build alignment");
          refreshChooserBuildEnabled();
        });
    };
    this.chooserPrimary = startBuild;
    const chooserBuildBtn = new ButtonComponent(chooserFooter)
      .setButtonText("Build alignment")
      .setCta()
      .onClick(startBuild);

    refreshChooserBuildEnabled = (): void => {
      syncDestination();
      this.chooserMemory = {
        selectedType, selectedReadId, vaultPickedSeq, vaultPickedName, vaultPickedNotePath, vaultPickedReference,
        vaultChoiceVersion, extName: extNameInput.value, extSeq: extTextarea.value, automaticReferenceName,
        destinationValue, destName: destNameInput.value, destFolder: destFolderInput.value, nameEdited, folderEdited,
        optionOverrides: { ...optionOverrides }, optionsOpen: optionsEl.open,
      };
      const hasTemplate = selectedType === "read"
        ? seqs.some(seq => seq.id === selectedReadId && effectiveSequenceOf(seq).length > 0)
        : selectedType === "vault" ? Boolean(vaultPickedSeq?.trim() && vaultPickedReference)
          : selectedType === "external" ? Boolean(normalizedExternalSequence())
            : selectedType === "synthesize" && seqs.some(seq => effectiveSequenceOf(seq).length > 0);
      const readCount = seqs.length - (selectedType === "read" && hasTemplate ? 1 : 0);
      chooserCount.setText(`${hasTemplate ? "1 template, " : ""}${readCount} read${readCount === 1 ? "" : "s"}`);
      const reason = chooserBuildBlockedReason();
      const busy = this.chooserBuildInFlight || anchorDropInFlight;
      chooserBackBtn.setDisabled(this.chooserBuildInFlight);
      for (const control of Array.from(radioGroup.querySelectorAll<
        HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement
      >("input, select, textarea, button"))) {
        control.disabled = busy;
      }
      readRadio.disabled = busy || needsSecondRead;
      for (const control of Array.from(chooser.querySelectorAll<HTMLInputElement>(".molbio-msa-chooser-destination input, .molbio-msa-chooser-options input"))) {
        control.disabled = busy;
      }
      chooserCancelBtn.buttonEl.hidden = !this.chooserBuildInFlight;
      chooserCancelBtn.setDisabled(Boolean(this.activeAttempt?.committing || this.activeAttempt?.committed));
      for (const option of Array.from(readDropdown.options)) {
        const seq = seqs.find((candidate) => candidate.id === option.value);
        option.disabled = busy || !seq || effectiveSequenceOf(seq).length === 0;
      }
      dropLabel.toggleClass("is-disabled", busy);
      dropLabel.setAttribute("aria-disabled", String(busy));
      chooserBuildBtn.setDisabled(Boolean(reason));
      chooserBuildStatus.toggleAttribute("hidden", !reason);
      chooserBuildStatus.setText(reason ?? "");
      if (reason) {
        chooserBuildBtn.buttonEl.setAttribute("aria-describedby", chooserBuildStatus.id);
        chooserBuildBtn.buttonEl.setAttribute("data-disabled-reason", reason);
      } else {
        chooserBuildBtn.buttonEl.removeAttribute("aria-describedby");
        chooserBuildBtn.buttonEl.removeAttribute("data-disabled-reason");
      }
    };
    refreshChooserBuildEnabled();

    const selectedControl = radioGroup.querySelector<HTMLInputElement>(
      'input[type="radio"]:checked',
    );
    this.focusWorkflowTransition(chooser, ['input[type="radio"]:checked']);
    this.revealWorkflowControl(selectedControl);
  }

  /** The cutoff Settings offers for Sanger quality trims; Q20 unless it names another. */
  private defaultTrimQ(): number {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> } }).plugins?.plugins;
    const value = getMolBioPlugin(registry)?.settings?.defaultSangerTrimQ;
    return typeof value === "number" && Number.isFinite(value) && value >= 10 && value <= 35 ? Math.round(value) : 20;
  }

  /** The one Sanger alignment in a note; updating in place is refused for none or several. */
  private static soleAlignmentFence(source: string, destination: Extract<BuildDestination, { kind: "update-note" }>): { fence: ReturnType<typeof extractWorkbenchMsaBlockSlices>[number]; lines: string[]; text: string } {
    const fences = extractWorkbenchMsaBlockSlices(source).filter((fence) => fence.kind === "molbio-sanger-msa");
    if (destination.expectedBlockBody !== undefined && (fences.length !== 1
      || fences[0].body.trim() !== destination.expectedBlockBody.replace(/\r\n/g, "\n").trim())) {
      throw new Error(`The alignment in ${destination.file.path} changed after the builder opened. Reopen Reference & reads or save as a new note so concurrent edits are not lost.`);
    }
    if (fences.length !== 1) {
      throw new Error(fences.length === 0
        ? "This note has no Sanger alignment to update."
        : `This note holds ${fences.length} Sanger alignments. Update works on a note with one; choose New note instead.`);
    }
    if (fences[0].bodyPrefix?.trim()) throw new Error("This alignment is inside a list or quote and cannot be updated in place.");
    const lines = source.split("\n");
    return { fence: fences[0], lines, text: lines.slice(fences[0].lineStart, fences[0].lineEnd + 1).join("\n") };
  }

  /** Drop the alignment an update replaced, with one blank line of its separation. */
  private static retireAlignmentFence(source: string, retired: string): string {
    const at = source.indexOf(retired);
    if (at < 0 || at !== source.lastIndexOf(retired)) {
      throw new Error("The existing alignment changed while it was being updated, so the new one was not applied.");
    }
    return source.slice(0, at) + source.slice(at + retired.length).replace(/^\n{1,2}/, "");
  }

  /** Capture the destination synchronously, before any trace-file await. */
  private captureBuildDestination(): BuildDestination {
    const activeLeaf = this.app.workspace.getMostRecentLeaf();
    const view = activeLeaf?.view instanceof MarkdownView ? activeLeaf.view : null;
    if (view?.file) {
      return {
        kind: "editor",
        file: view.file,
        view,
        editor: view.editor,
      };
    }
    return { kind: "new-note" };
  }

  private trackAttemptArtifact(
    attempt: BuildAttempt,
    file: TFile,
    artifact: Omit<AttemptArtifact, "file" | "mtime" | "size">,
  ): void {
    attempt.artifacts.push({
      ...artifact,
      file,
      mtime: file.stat?.mtime,
      size: file.stat?.size,
    });
  }

  private static sameBytes(left: ArrayBuffer, right: ArrayBuffer): boolean {
    if (left.byteLength !== right.byteLength) return false;
    const a = new Uint8Array(left);
    const b = new Uint8Array(right);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private static isAttemptFence(body: string, alignmentBlock: string): boolean {
    const attemptBody = extractWorkbenchMsaBlockSlices(alignmentBlock)[0]?.body;
    if (!attemptBody) return false;
    const value = (text: string): any => {
      try { return parseYaml(text); } catch { return undefined; }
    };
    const expectedId = value(attemptBody)?.buildAttemptId;
    if (typeof expectedId === "string") {
      const actualId = value(body)?.buildAttemptId;
      return typeof actualId === "string"
        && actualId.replace(/^(pending|complete):/, "") === expectedId.replace(/^(pending|complete):/, "");
    }
    // Legacy/unpublished fences can be matched by read sources. Published
    // attempts always carry an ID, including through YAML/JSON round trips.
    const sources = (text: string): string | undefined => {
      try {
        const raw = parseYaml(text);
        if (!Array.isArray(raw?.reads)) return undefined;
        return JSON.stringify(raw.reads.map((read: any) => typeof read === "string" ? read
          : [read.kind ?? "", read.path ?? read.file ?? "", read.sequence ?? ""]).sort());
      } catch { return undefined; }
    };
    const expected = sources(attemptBody);
    return expected !== undefined && sources(body) === expected;
  }

  /** Change only the build-owned identity scalar, preserving all other YAML/Markdown bytes. */
  private static setAttemptFenceStatus(source: string, fence: ReturnType<typeof extractWorkbenchMsaBlockSlices>[number], complete: boolean): string {
    const document = parseDocument(fence.body);
    const node: unknown = isMap(document.contents) ? document.contents.get("buildAttemptId", true) : undefined;
    if (!isScalar(node) || typeof node.value !== "string" || !node.range
      || !/^(pending|complete):/.test(node.value)) return source;
    const value = node.value.replace(/^(pending|complete):/, complete ? "complete:" : "pending:");
    if (value === node.value) return source;
    const lines = source.split("\n"), bodyLines = fence.body.split("\n");
    const offset = (at: number): number => {
      const preceding = fence.body.slice(0, at).split("\n");
      const line = fence.lineStart + preceding.length;
      const prefixLength = lines[line].replace(/\r$/, "").length - bodyLines[preceding.length - 1].length;
      return lines.slice(0, line).reduce((sum, line) => sum + line.length + 1, 0) + prefixLength + preceding.at(-1)!.length;
    };
    const start = offset(node.range[0]), end = offset(node.range[1]);
    return source.slice(0, start) + JSON.stringify(value) + source.slice(end);
  }

  /** Complete the retained insertion, never a copy redirected to other reads. */
  private static completeAlignmentFence(source: string, alignmentBlock: string, insertedSource = alignmentBlock): string {
    const expected = extractWorkbenchMsaBlockSlices(alignmentBlock)[0];
    const reads = (body: string): string => JSON.stringify(parseYaml(body)?.reads?.map((read: any) =>
      typeof read === "string" ? read : [read.id ?? "", read.kind ?? "", read.file ?? read.path ?? "", read.sequence ?? "", read.sourceRevision ?? ""]));
    const candidates = extractWorkbenchMsaBlockSlices(source).filter(fence => fence.kind === "molbio-sanger-msa"
      && MSABuilderModal.isAttemptFence(fence.body, alignmentBlock)
      && reads(fence.body) === reads(expected.body));
    const expectedReads = parseYaml(expected.body).reads;
    const sources = (reads: any[]): string => JSON.stringify(reads.map(read => typeof read === "string" ? read
      : [read.kind ?? "", read.file ?? read.path ?? "", read.sequence ?? ""]).sort());
    const sourceKey = sources(expectedReads);
    const ids = new Set(expectedReads.map((read: any) => read?.id).filter(Boolean));
    const matching = (text: string): { attempts: number; reads: number; names: string[] } => {
      let attempts = 0, reads = 0;
      const names: string[] = [];
      for (const fence of extractWorkbenchMsaBlockSlices(text)) {
        if (fence.kind !== "molbio-sanger-msa") continue;
        try {
          const raw = parseYaml(fence.body);
          const attempt = MSABuilderModal.isAttemptFence(fence.body, alignmentBlock);
          if (attempt) attempts++;
          const same = typeof raw?.buildAttemptId === "string" && raw.buildAttemptId.startsWith("pending:")
            && Array.isArray(raw.reads) && (sources(raw.reads) === sourceKey || raw.reads.some((read: any) => ids.has(read?.id)));
          if (same) reads++;
          if (attempt || same) for (const read of raw.reads ?? []) names.push(typeof read === "string" ? read
            : read.name ?? read.file ?? read.path ?? read.id ?? "unnamed read");
        } catch { /* Ignore unrelated malformed fences. */ }
      }
      return { attempts, reads, names };
    };
    const found = matching(source);
    if (candidates.length > 1 || found.attempts > 1 || found.reads > matching(insertedSource).reads) {
      throw new Error(`The original alignment build could not be identified for reads ${[...new Set(found.names)].join(", ")}; remove the copies and rebuild it from the current source files.`);
    }
    const fence = candidates[0];
    if (!fence) {
      throw new Error("The original alignment build could not be identified; rebuild it from the current source files.");
    }
    const lines = source.split("\n");
    for (let line = fence.lineStart + 1; line < fence.lineEnd; line++) {
      if (/^[ \t>]*# buildRejected: true\r?$/.test(lines[line])) {
        lines.splice(line, 1);
        break;
      }
    }
    const unmarked = lines.join("\n");
    const retained = extractWorkbenchMsaBlockSlices(unmarked).find(candidate => candidate.lineStart === fence.lineStart)!;
    const completed = MSABuilderModal.setAttemptFenceStatus(unmarked, retained, true);
    if (completed === unmarked && !parseYaml(retained.body)?.buildAttemptId?.startsWith("complete:")) {
      throw new Error("The alignment build could not be finalized; rebuild it from the current source files.");
    }
    return completed;
  }

  /** Reject only this attempt's descendants; unchanged reviewed fences belong to the scientist. */
  private static markRejectedAlignmentFences(source: string, original = "", alignmentBlock?: string): string {
    const existing = new Set(extractWorkbenchMsaBlockSlices(original).map(fence => fence.body.trim()));
    const lines = source.split("\n");
    const starts = [0];
    for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
    for (const fence of extractWorkbenchMsaBlockSlices(source).reverse()) {
      if (fence.kind !== "molbio-sanger-msa" || existing.has(fence.body.trim())
        || (alignmentBlock && !MSABuilderModal.isAttemptFence(fence.body, alignmentBlock))) continue;
      source = MSABuilderModal.setAttemptFenceStatus(source, fence, false);
      if (/^ *# buildRejected: true\r?$/m.test(fence.body)) continue;
      const at = starts[fence.lineStart + 1];
      const ending = lines[fence.lineStart].endsWith("\r") ? "\r\n" : "\n";
      source = source.slice(0, at) + `${fence.bodyPrefix ?? ""}# buildRejected: true${ending}` + source.slice(at);
    }
    return source;
  }

  /**
   * Remove unchanged files this attempt created; repair only its generated
   * alignment fence in an edited note. A generated name never establishes
   * ownership of scientist edits or a replacement file at the same path.
   */
  private async cleanupUncommittedAttempt(attempt: BuildAttempt): Promise<void> {
    if (attempt.committed) return;
    for (const artifact of [...attempt.artifacts].reverse()) {
      const current = this.app.vault.getAbstractFileByPath(artifact.path);
      if (!(current instanceof TFile) || current !== artifact.file) continue;
      // A retained/edited trace must keep its private owner after failed cleanup.
      if (artifact.ownedTracePath && this.app.vault.getAbstractFileByPath(artifact.ownedTracePath)) continue;
      if (artifact.alignmentBlock) {
        try {
          const block = artifact.alignmentBlock;
          // A changed new note belongs to the scientist. Repair only the
          // generated fence under the file lock, preserving all other text.
          if (await this.app.vault.read(current) !== artifact.text
            || current.stat?.mtime !== artifact.mtime || current.stat?.size !== artifact.size) {
            await this.app.vault.process(current, (source) => {
              if (this.app.vault.getAbstractFileByPath(artifact.path) !== current) return source;
              const start = source.indexOf(block);
              if (start >= 0 && start === source.lastIndexOf(block)) {
                source = source.slice(0, start) + source.slice(start + block.length);
              }
              // Remaining fences may be edited copies of the generated one.
              // Keep their text, but make loading refuse them.
              return MSABuilderModal.markRejectedAlignmentFences(source, "", block);
            });
            continue;
          }
        } catch {
          // Never replace a note with a stale read after a failed repair.
          continue;
        }
      }
      if (
        (artifact.mtime !== undefined && current.stat?.mtime !== artifact.mtime)
        || (artifact.size !== undefined && current.stat?.size !== artifact.size)
      ) {
        continue;
      }
      try {
        let unchanged: boolean;
        if (artifact.kind === "binary") {
          // Keep the narrowed bytes in a local across the await. TypeScript
          // deliberately does not retain an optional-property narrowing over
          // an async boundary.
          const bytes = artifact.bytes;
          unchanged = bytes !== undefined
            && MSABuilderModal.sameBytes(await this.app.vault.readBinary(current), bytes);
        } else {
          unchanged = await this.app.vault.read(current) === artifact.text;
        }
        // Roll back only an unchanged artifact created by this build attempt.
        if (unchanged && this.app.vault.getAbstractFileByPath(artifact.path) === current
          && current.stat?.mtime === artifact.mtime && current.stat?.size === artifact.size) {
          await this.app.vault.delete(current);
        }
      } catch {
        // A failed verification/deletion must leave the file in place. Never
        // widen a cleanup race into data loss.
      }
    }
    // Folders this attempt made are removed only while still empty.
    if (attempt.createdFolders?.length) await removeEmptyGeneratedOutputFolders(this.app, attempt.createdFolders).catch(() => undefined);
  }

  private buildSynthesisAbort: AbortController | null = null;

  private async handleBuildWithAnchor(
    seqs: BuilderSequence[],
    anchor: AnchorConfig,
    session = this.captureModalSession(),
    newNote = false,
    target: BuildTarget = {},
  ): Promise<void> {
    // Both the intended output and the modal lifetime are bound before
    // the first await.  Do not resolve `getMostRecentLeaf()` after trace writes.
    this.buildSynthesisAbort?.abort();
    const synthesisAbort = new AbortController();
    this.buildSynthesisAbort = synthesisAbort;
    let destination: BuildDestination;
    if (target.updatePath) {
      const file = this.app.vault.getAbstractFileByPath(target.updatePath);
      if (!(file instanceof TFile)) throw new Error(`${target.updatePath} is no longer in the vault.`);
      destination = { kind: "update-note", file, expectedBlockBody: this.launch.expectedBlockBody };
    } else {
      destination = newNote ? { kind: "new-note", name: target.name, folder: target.folder } : this.captureBuildDestination();
    }
    const attempt: BuildAttempt = {
      session,
      destination,
      artifacts: [],
      committed: false,
    };
    this.activeAttempt = attempt;
    const status = (text: string): void => { if (this.isModalSessionCurrent(session)) this.onBuildStatus?.(text); };

    try {
      // Fail before any trace is written when the note cannot be updated in place.
      if (destination.kind === "update-note") {
        MSABuilderModal.soleAlignmentFence(await this.app.vault.cachedRead(destination.file), destination);
        if (!this.isModalSessionCurrent(session)) return;
      }
      status("Checking the reference…");
      // The picker may have been open while the selected note was edited.
      // Compare against current DNA, and recheck its exact revision after the
      // asynchronous trace writes/codeblock generation before publishing.
      const reference = anchor.templateReference
        ? await resolveTemplateReference(anchor.templateReference, this.app) : null;
      if (reference && !reference.ok) throw new Error(reference.error);
      if (!this.isModalSessionCurrent(session)) return;
      if (reference?.ok) {
        anchor = { ...anchor, externalSeq: reference.template.sequence,
          referenceFingerprint: computeSangerReferenceFingerprint(reference.template) };
        attempt.referenceRevisions = reference.template.sourceRevision ? [reference.template.sourceRevision] : [];
      }
      seqs = this.rowsForAnchor(seqs, anchor);
      {
        const sourcePaths = [...new Set([
          destination.kind === "new-note" ? undefined : destination.file.path,
          anchor.externalNotePath,
          ...seqs.flatMap(seq => [vaultReadSourcePath(seq), seq.vaultFilePath, seq.sourceRevision?.path]),
        ]
          // Missing traces retain the selected-trace error from persistAb1Buffers below.
          .filter((path): path is string => !!path && (/\.md$/i.test(path) || !!this.app.vault.getAbstractFileByPath(path))))];
        const captured = await captureStandaloneExportPrivacy(this.app, sourcePaths);
        const sharesPrivateBases = !captured.isPrivate && [anchor.type === "external" ? anchor.externalSeq ?? "" : "", ...seqs.map(seq => seq.sequence)]
          .some(sequence => captured.matches(sequence.replace(/[-.]/g, "")));
        attempt.privacy = await prepareStandaloneExport(this.app, sourcePaths, captured.isPrivate,
          sharesPrivateBases ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured,
          sharesPrivateBases ? { ...MSA_VAULT_SAVE_PRIVATE_PROMPT,
            body: "This alignment shares bases with a private note, so the saved report would be left out. Save it as private?" } : MSA_VAULT_SAVE_PRIVATE_PROMPT);
        if (!this.isModalSessionCurrent(session)) return;
        await attempt.privacy.assertCurrent();
      }
      // Persist .ab1 binaries into the vault BEFORE writing the
      // codeblock so the resulting block references the file by path (kind: ab1).
      // Without this, .ab1 inputs are flattened to inline `sequence:` reads and
      // the viewer's chromatogram strip can never load — every row shows the
      // "No chromatogram data" placeholder. The path-based emission lets the
      // viewer reparse the binary at render time and recover all trace channels.
      status("Saving traces…");
      const persistedSeqs = await this.persistAb1Buffers(seqs, attempt);
      if (!this.isModalSessionCurrent(session)) {
        await this.cleanupUncommittedAttempt(attempt);
        return;
      }

      status("Aligning reads…");
      const chosenOptions = this.optionsForAnchor(anchor);
      const codeblock = await buildMsaCodeblockWithAnchorAsync(
        persistedSeqs,
        anchor,
        target.options ? { ...chosenOptions, ...target.options } : chosenOptions,
        synthesisAbort.signal,
      );
      const fullBlock = `\`\`\`molbio-sanger-msa\n${codeblock}\`\`\`\n`;
      await assertSangerSourceRevisions(this.app, attempt.referenceRevisions ?? []);
      // Past this point the note changes in steps no cancel can safely unwind.
      attempt.committing = true;
      status("Writing the alignment…");
      const committed = await this.commitBuildAttempt(attempt, fullBlock, persistedSeqs.length, anchor);
      if (!committed) await this.cleanupUncommittedAttempt(attempt);
    } catch (error) {
      await this.cleanupUncommittedAttempt(attempt);
      // Closing or cancelling is a normal terminal outcome. Suppress a late
      // error toast rather than resurfacing an abandoned build.
      if (!this.isModalSessionCurrent(session) || synthesisAbort.signal.aborted || error instanceof StandaloneExportCancelled) return;
      throw error;
    } finally {
      if (this.activeAttempt === attempt) this.activeAttempt = null;
    }
  }

  private async commitBuildAttempt(
    attempt: BuildAttempt,
    fullBlock: string,
    readCount: number,
    anchor: AnchorConfig,
  ): Promise<boolean> {
    const { session, destination } = attempt;
    fullBlock = fullBlock.replace("\n", `\n# buildRejected: true\nbuildAttemptId: pending:${randomUUID()}\n`);
    if (!this.isModalSessionCurrent(session)) return false;

    await assertSangerSourceRevisions(this.app, attempt.referenceRevisions ?? []);
    if (!this.isModalSessionCurrent(session)) return false;
    if (destination.kind === "editor" || destination.kind === "update-note") {
      const view = destination.kind === "editor" ? destination.view : undefined;
      const editor = destination.kind === "editor" ? destination.editor : undefined;
      /** The alignment an update replaces; removed only once the new one is complete. */
      let retiredFence: string | undefined;
      const capturedDestinationPath = destination.file.path;
      let insertion: { start: number; added: string; removed: string; original: string } | undefined;
      let insertedInEditor = false;
      let insertedSource = "";
      // Capture the exact replacement, including any selected text it displaced.
      const recordInsertion = (before: string, after: string): void => {
        let start = 0;
        while (start < before.length && start < after.length && before[start] === after[start]) start++;
        let suffix = 0;
        while (suffix < before.length - start && suffix < after.length - start
          && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
        insertion = { start, added: after.slice(start, after.length - suffix), removed: before.slice(start, before.length - suffix), original: before };
        insertedSource = insertedInEditor ? before.slice(0, start) + fullBlock + before.slice(before.length - suffix) : after;
      };
      const insertionStart = (source: string): number => {
        if (!insertion?.added) return -1;
        if (source.slice(insertion.start, insertion.start + insertion.added.length) === insertion.added) return insertion.start;
        const start = source.indexOf(insertion.added);
        // A unique new insertion can still be located after an unrelated edit
        // before it. Ambiguous or edited ranges belong to the other writer.
        return !insertion.original.includes(insertion.added) && start === source.lastIndexOf(insertion.added) ? start : -1;
      };
      // Remove only our unchanged range, retaining unrelated later edits.
      const rollback = (source: string): string => {
        const start = insertionStart(source);
        if (start < 0) return MSABuilderModal.markRejectedAlignmentFences(source, insertion!.original, fullBlock);
        const restored = source.slice(0, start) + insertion!.removed + source.slice(start + insertion!.added.length);
        return MSABuilderModal.markRejectedAlignmentFences(restored, insertion!.original, fullBlock);
      };
      try {
        if (view && view.file === destination.file && view.getMode() === "source") {
          await attempt.privacy?.assertCurrent();
          if (!this.isModalSessionCurrent(session)) return false;
          // The editor may save before completion, or a save may land then
          // throw. Establish a durable owner before changing its buffer.
          if (attempt.privacy?.isPrivate) {
            await writeWithPrivateOwnership(this.app, { privacy: attempt.privacy },
              { path: capturedDestinationPath, content: "" }, {
                overwrite: { file: destination.file, transform: source => source },
              });
            if (!this.isModalSessionCurrent(session)) return false;
          }
        }
        // The owner write can yield to leaf reuse. Resolve the editor again
        // against the captured file before its first synchronous mutation.
        if (view && editor && view.file === destination.file && view.getMode() === "source") {
          const before = view.getViewData();
          const selection = typeof editor.posToOffset === "function" && typeof editor.getCursor === "function"
            ? [editor.posToOffset(editor.getCursor("from")), editor.posToOffset(editor.getCursor("to"))] : undefined;
          editor.replaceSelection(fullBlock);
          insertedInEditor = true;
          recordInsertion(before, view.getViewData());
          // Synchronous editor hooks may add copies; completion and rollback
          // own only the intended replacement, not those extra edits.
          const intended = selection ? before.slice(0, selection[0]) + fullBlock + before.slice(selection[1]) : insertedSource;
          recordInsertion(before, intended);
          insertedSource = intended;
          await assertSangerSourceRevisions(this.app, (attempt.referenceRevisions ?? [])
            .filter(snapshot => snapshot.path !== capturedDestinationPath));
          // `replaceSelection` preserves the source editor's undo history, but
          // frontmatter writes must not race its debounced/in-flight disk save.
          // Snapshot the exact post-insertion text and wait until the captured
          // file contains it before adding a reference link. `save()` captures
          // the view's current file and text synchronously; later leaf reuse is
          // fenced so it cannot redirect the reference-link write to B.
          const expectedSource = view.getViewData();
          const sourceSaved = await this.flushCapturedSourceEditor(
            destination as Extract<BuildDestination, { kind: "editor" }>,
            expectedSource,
            session,
          );
          if (!sourceSaved) {
            await assertSangerSourceRevisions(this.app, (attempt.referenceRevisions ?? [])
              .filter(snapshot => snapshot.path !== capturedDestinationPath));
            // The editor owns an already-visible result at this point. Do not
            // clean up its trace files or write frontmatter into an unconfirmed
            // source. Closing is a normal terminal outcome. A still-open modal
            // closes instead of leaving Build available to insert a duplicate.
            attempt.committed = true;
            if (!this.isModalSessionCurrent(session)) return true;
            notify.warn(
              `The alignment is in ${capturedDestinationPath}'s editor, but its save could not be confirmed. `
              + "Save any edits, then rebuild the alignment from the current source files; this provisional build cannot be used.",
            );
            this.close();
            return true;
          }
        } else {
          // Reading mode exposes a hidden editor whose changes are not the
          // authoritative note source. A reused leaf also points at a different
          // editor. In both cases append through the captured file's vault lock
          // so the block is durable before a subsequent frontmatter write.
          let wrote = false;
          await writeWithPrivateOwnership(this.app, { privacy: attempt.privacy },
            { path: capturedDestinationPath, content: fullBlock }, {
              overwrite: { file: destination.file, transform: (source) => {
                if (!this.isModalSessionCurrent(session)) return source;
                assertSangerSourceRevisionStats(this.app, attempt.referenceRevisions ?? []);
                wrote = true;
                let published: string;
                if (destination.kind === "update-note") {
                  // The new alignment goes in beside the old one; the old one
                  // leaves only when the new one is complete.
                  const sole = MSABuilderModal.soleAlignmentFence(source, destination);
                  retiredFence = sole.text;
                  published = `${sole.lines.slice(0, sole.fence.lineEnd + 1).join("\n")}\n\n${fullBlock.trimEnd()}\n${sole.lines.slice(sole.fence.lineEnd + 1).join("\n")}`;
                } else {
                  const separator = source.length === 0 ? "" : source.endsWith("\n") ? "\n" : "\n\n";
                  published = `${source}${separator}${fullBlock}`;
                }
                recordInsertion(source, published);
                return attempt.privacy?.isPrivate ? mutateSourceFrontmatter(published, fm => { fm.private = true; }) : published;
              } },
            });
          if (!wrote) return false;
        }

        // Inserting into the reference note itself changes its note revision.
        await assertSangerSourceRevisions(this.app, (attempt.referenceRevisions ?? [])
          .filter(snapshot => snapshot.path !== capturedDestinationPath));
        // Completion/rollback only repair the already-owned fence. They must
        // not re-review a snapshot invalidated by this attempt's editor save.
        await writeWithPrivateOwnership(this.app, {}, { path: capturedDestinationPath, content: "" }, {
          overwrite: { file: destination.file, transform: source => {
            assertSangerSourceRevisionStats(this.app, (attempt.referenceRevisions ?? [])
              .filter(snapshot => snapshot.path !== capturedDestinationPath));
            let completed = MSABuilderModal.completeAlignmentFence(source, fullBlock, insertedSource);
            if (retiredFence !== undefined) completed = MSABuilderModal.retireAlignmentFence(completed, retiredFence);
            return attempt.privacy?.isPrivate ? mutateSourceFrontmatter(completed, fm => { fm.private = true; }) : completed;
          } },
        });
        if (view && editor && view.file === destination.file
          && extractWorkbenchMsaBlockSlices(view.getViewData()).some(fence => MSABuilderModal.isAttemptFence(fence.body, fullBlock))) {
          const current = view.getViewData();
          let completed = MSABuilderModal.completeAlignmentFence(current, fullBlock, insertedSource);
          if (attempt.privacy?.isPrivate) completed = mutateSourceFrontmatter(completed, fm => { fm.private = true; });
          if (completed !== current) {
            // Remove just the marker; do not replace scientist text or undo history.
            let start = 0, suffix = 0;
            while (start < current.length && start < completed.length && current[start] === completed[start]) start++;
            while (suffix < current.length - start && suffix < completed.length - start
              && current[current.length - 1 - suffix] === completed[completed.length - 1 - suffix]) suffix++;
            editor.replaceRange(completed.slice(start, completed.length - suffix),
              editor.offsetToPos(start), editor.offsetToPos(current.length - suffix));
          }
        }
      } catch (error) {
        if (!insertion) throw error;
        if (this.app.vault.getAbstractFileByPath(capturedDestinationPath) !== destination.file) {
          attempt.committed = true;
          throw error;
        }
        let repairedEditor = false;
        // An editor save may already be in flight. Repair its buffer first,
        // then the captured file under its lock, without restoring the note.
        if (view && editor && view.file === destination.file) {
          const current = view.getViewData();
          const restored = rollback(current);
          if ((insertionStart(current) < 0 && current !== insertion.original) || restored.includes("buildRejected: true")) attempt.committed = true;
          if (restored !== current) {
            try {
              // Apply only the changed span, preserving the editor's undo
              // history and edits above, inside and below the retained fence.
              let start = 0, suffix = 0;
              while (start < current.length && start < restored.length && current[start] === restored[start]) start++;
              while (suffix < current.length - start && suffix < restored.length - start
                && current[current.length - 1 - suffix] === restored[restored.length - 1 - suffix]) suffix++;
              editor.replaceRange(restored.slice(start, restored.length - suffix),
                editor.offsetToPos(start),
                editor.offsetToPos(current.length - suffix));
              // Reading mode's hidden editor is not the note authority.
              // Repair its buffer too, but leave the disk repair to process().
              if (insertedInEditor) {
                await view.save();
                repairedEditor = true;
              }
            } catch { attempt.committed = true; }
          } else if (current !== insertion.original) attempt.committed = true;
        }
        try {
          await writeWithPrivateOwnership(this.app, {}, { path: capturedDestinationPath, content: "" }, {
            overwrite: { file: destination.file, transform: (source) => {
              // The buffer save may already have removed the original. Never
              // mistake its remaining copy for a second original to remove.
              const restored = repairedEditor
                ? MSABuilderModal.markRejectedAlignmentFences(source, insertion!.original, fullBlock)
                : rollback(source);
              if ((insertionStart(source) < 0 && source !== insertion!.original) || restored.includes("buildRejected: true")) attempt.committed = true;
              return restored;
            } },
          });
        } catch { attempt.committed = true; }
        throw error;
      }
      attempt.committed = true;
      if (destination.kind === "update-note") {
        // The updated alignment may rest on another reference, or none: its forward link follows.
        await this.retargetBuiltAgainst(destination.file, anchor.externalNotePath);
      } else if (anchor.externalNotePath && this.isModalSessionCurrent(session)) {
        await this.tryForwardFillBuiltAgainst(destination.file, anchor.externalNotePath, session);
      }
      if (!this.isModalSessionCurrent(session)) return true;
      notify.ok(`MSA ${destination.kind === "update-note" ? "updated" : "built"}: ${anchor.type === "none" ? "" : "1 template, "}${readCount - (anchor.type === "read" ? 1 : 0)} read${readCount - (anchor.type === "read" ? 1 : 0) !== 1 ? "s" : ""}`);
      this.close();
      return true;
    }

    return this.buildToNewNote(fullBlock, readCount, anchor, attempt);
  }

  /**
   * Flush a source-mode editor using public Obsidian APIs and prove that its
   * captured file now has the exact post-insertion source. `MarkdownView.save`
   * can return early when an earlier save is still in flight; the modify
   * subscription covers that save's `saveAgain` pass without ever resolving a
   * new active leaf or writing metadata before the alignment block is durable.
   */
  private async flushCapturedSourceEditor(
    destination: Extract<BuildDestination, { kind: "editor" }>,
    expectedSource: string,
    session: number,
  ): Promise<boolean> {
    const destinationPath = destination.file.path;
    const destinationStillCurrent = (): boolean =>
      destination.file.path === destinationPath
      && destination.view.file?.path === destinationPath;
    if (!this.isModalSessionCurrent(session) || !destinationStillCurrent()) {
      return false;
    }

    let settled = false;
    let checking = false;
    let checkQueued = false;
    let resolveCompletion!: (saved: boolean) => void;
    const completion = new Promise<boolean>((resolve) => {
      resolveCompletion = resolve;
    });
    const finish = (saved: boolean): void => {
      if (settled) return;
      settled = true;
      resolveCompletion(saved);
    };

    const checkPersistedSource = async (): Promise<void> => {
      if (settled) return;
      if (checking) {
        checkQueued = true;
        return;
      }
      checking = true;
      try {
        do {
          checkQueued = false;
          if (!this.isModalSessionCurrent(session) || !destinationStillCurrent()) {
            finish(false);
            return;
          }
          const source = await this.app.vault.read(destination.file);
          if (!this.isModalSessionCurrent(session) || !destinationStillCurrent()) {
            finish(false);
            return;
          }
          if (source === expectedSource) {
            finish(true);
            return;
          }
        } while (checkQueued && !settled);
      } catch {
        // A transient read failure must not turn an uncertain write into a
        // metadata mutation. A later modify event or the bounded timeout
        // decides the result.
      } finally {
        checking = false;
        if (checkQueued && !settled) {
          checkQueued = false;
          void checkPersistedSource();
        }
      }
    };

    const modifyRef = this.app.vault.on("modify", (changed) => {
      if (changed.path === destinationPath) void checkPersistedSource();
    });
    const timeout = window.setTimeout(
      () => finish(false),
      SOURCE_EDITOR_SAVE_TIMEOUT_MS,
    );
    const sessionPoll = window.setInterval(() => {
      if (!this.isModalSessionCurrent(session) || !destinationStillCurrent()) finish(false);
    }, SOURCE_EDITOR_SESSION_POLL_MS);

    try {
      // Call, rather than await, `save()` first: its public implementation
      // captures the view's file and data before its first await. If another
      // save is in flight it may resolve early; the observed-source contract
      // above waits for the eventual save-again modify instead.
      void destination.view.save().then(
        () => { void checkPersistedSource(); },
        () => finish(false),
      );
      void checkPersistedSource();
      return await completion;
    } finally {
      window.clearTimeout(timeout);
      window.clearInterval(sessionPoll);
      this.app.vault.offref(modifyRef);
    }
  }

  /** Point an updated alignment's `built_against` at its new reference, or drop a link that no longer holds. */
  private async retargetBuiltAgainst(file: TFile, plasmidPath: string | undefined): Promise<void> {
    try {
      await safeProcessFrontMatter(this.app, file, (fm) => {
        for (const key of BUILT_AGAINST_KEYS) delete fm[key];
        if (plasmidPath?.trim()) fm[CANONICAL_BUILT_AGAINST_KEY] = plasmidPath.trim();
      });
    } catch (e) {
      notify.warn(
        `The alignment was updated, but its reference link could not be changed (${e instanceof Error ? e.message : String(e)}). `
        + "Use Save review to retry.",
      );
    }
  }

  /**
   * Best-effort forward-fill of `built_against:` onto an MSA host
   * note. Used by both the active-note insertion path and the new-note
   * construction path. Failures are swallowed with a notify.warn — the
   * link can still be reattached later via Save review.
   */
  private async tryForwardFillBuiltAgainst(file: TFile, plasmidPath: string, session?: number): Promise<void> {
    if (session !== undefined && !this.isModalSessionCurrent(session)) return;
    try {
      await writeMsaBuiltAgainstAtConstruction(this.app, file, plasmidPath);
    } catch (e) {
      if (session !== undefined && !this.isModalSessionCurrent(session)) return;
      const msg = e instanceof Error ? e.message : String(e);
      notify.warn(
        `The alignment was saved, but its reference link could not be added (${msg}). `
        + "Use Save review to retry.",
      );
    }
  }

  /**
   * For any sequence with an attached raw .ab1 buffer, save the
   * buffer into the vault under `Sanger/MSA/` and return a new ParsedSequence
   * with `vaultFilePath` set. Sequences without a buffer (FASTA, inline, etc.)
   * are returned unchanged.
   *
   * Failures to persist are logged but non-fatal — the sequence falls back to
   * inline emission (with no trace), so the MSA still builds.
   */
  private async persistAb1Buffers(seqs: ParsedSequence[], attempt: BuildAttempt): Promise<ParsedSequence[]> {
    // The same folder Import Sanger trace uses, so one trace is one file.
    const FOLDER = "Sanger";
    let folderEnsured = false;

    const ensureFolder = async (): Promise<boolean> => {
      if (!this.isModalSessionCurrent(attempt.session)) return false;
      if (folderEnsured) return true;
      try {
        if (!this.app.vault.getAbstractFileByPath(FOLDER)) {
          // Walk parents to ensure each level exists (Obsidian's createFolder
          // does not recursively mkdir on every version).
          const parts = FOLDER.split("/");
          let acc = "";
          for (const part of parts) {
            acc = acc ? `${acc}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(acc)) {
              await this.app.vault.createFolder(acc);
            }
          }
        }
        folderEnsured = true;
        return true;
      } catch (e) {
        // Folder may have been created concurrently — treat as success if it
        // now resolves; otherwise surface a single warning per build and
        // continue with inline fallback.
        if (this.app.vault.getAbstractFileByPath(FOLDER)) {
          folderEnsured = true;
          return true;
        }
        if (this.isModalSessionCurrent(attempt.session)) {
          const msg = e instanceof Error ? e.message : String(e);
          notify.warn(`MSA: could not create ${FOLDER}/ folder (${msg}). Chromatograms will not be saved.`);
        }
        return false;
      }
    };

    const safeStem = (name: string): string => {
      const stem = name.replace(/.*[/\\]/, "").replace(/\.(ab1|abi)$/i, "");
      const cleaned = stem.replace(/[\s/\\:*?"<>|]+/g, "_").replace(/^_+|_+$/g, "");
      return cleaned || "trace";
    };

    const out: ParsedSequence[] = [];
    const recordTrace = async (seq: ParsedSequence, path: string): Promise<ParsedSequence> => {
      const file = this.app.vault.getAbstractFileByPath(path);
      const expected = seq.sourceRevision?.revision ?? (seq.rawBuffer ? computeVaultBinaryRevision(seq.rawBuffer) : undefined);
      if (!(file instanceof TFile) || !expected || (seq.sourceRevision && seq.sourceRevision.path !== path)) {
        throw new Error(`${path} moved or has no selected trace revision; select the read again before building.`);
      }
      const stat = { ...file.stat };
      const bytes = await this.app.vault.readBinary(file);
      const snapshot = captureSangerSourceRevision(path, bytes, stat);
      if (snapshot.revision !== expected) throw new Error(`${path} changed; select the read again before building.`);
      await assertSangerSourceRevisions(this.app, [snapshot]);
      (attempt.referenceRevisions ??= []).push(snapshot);
      return { ...seq, vaultFilePath: path, sourceRevision: snapshot };
    };
    for (let seq of seqs) {
      if (!this.isModalSessionCurrent(attempt.session)) break;
      // Byte reuse does not merge sample occurrences: retain each filename's
      // well when the embedded ABI sample label omits it, and honor renames.
      const originalStem = seq.sourceLabel.replace(/ \(vault\)$/, "").replace(/.*[/\\]/, "").replace(/\.(ab1|abi)$/i, "");
      const well = originalStem.match(/^(.*)_([A-P]\d{2})$/i);
      if (seq.type === "AB1" && well && seq.name === well[1]) seq = { ...seq, name: `${seq.name} (${well[2]})` };
      if (seq.type === "AB1" && seq.vaultFilePath) {
        out.push(await recordTrace(seq, seq.vaultFilePath));
        continue;
      }
      if (!seq.rawBuffer || seq.type !== "AB1") {
        out.push(seq);
        continue;
      }
      // Trace files are immutable: reuse byte-identical evidence anywhere in
      // the vault, including legacy copies whose names lost the well ID.
      const bytes = new Uint8Array(seq.rawBuffer);
      let identicalPath: string | undefined;
      for (const candidate of this.app.vault.getFiles?.() ?? []) {
        if (!/\.(ab1|abi)$/i.test(candidate.path) || candidate.stat.size !== bytes.byteLength) continue;
        try {
          const existing = new Uint8Array(await this.app.vault.readBinary(candidate));
          if (existing.length === bytes.length && existing.every((value, i) => value === bytes[i])) {
            identicalPath = candidate.path;
            break;
          }
        } catch { /* An unreadable file cannot prove identical evidence. */ }
        if (!this.isModalSessionCurrent(attempt.session)) break;
      }
      if (!this.isModalSessionCurrent(attempt.session)) break;
      if (identicalPath) {
        out.push(await recordTrace(seq, identicalPath));
        continue;
      }
      if (!(await ensureFolder())) {
        if (!this.isModalSessionCurrent(attempt.session)) break;
        out.push(seq);  // Fallback to inline — at least the MSA still builds.
        continue;
      }
      const targetPath = await findUnusedVaultPath(this.app, `${FOLDER}/${safeStem(/\.(ab1|abi)$/i.test(seq.sourceLabel) ? seq.sourceLabel : seq.name)}.ab1`);
      if (!this.isModalSessionCurrent(attempt.session)) break;
      let savedPath: string | undefined;
      let payloadStarted = false;
      try {
        const file = await writeWithPrivateOwnership(this.app, { privacy: attempt.privacy },
          { path: targetPath, content: seq.rawBuffer }, {
            onOwnerWritten: (owner, text) => this.trackAttemptArtifact(attempt, owner, {
              path: owner.path, kind: "text", text, ownedTracePath: targetPath,
            }),
            onContentWrite: () => {
              if (!this.isModalSessionCurrent(attempt.session)) throw new StandaloneExportCancelled();
              payloadStarted = true;
            },
          });
        if (file instanceof TFile) {
          this.trackAttemptArtifact(attempt, file, {
            path: targetPath,
            kind: "binary",
            bytes: seq.rawBuffer.slice(0),
          });
        }
        savedPath = targetPath;
      } catch (e) {
        // Ownership and privacy-check failures must never become an inline fallback.
        if (!payloadStarted) throw e;
        if (this.isModalSessionCurrent(attempt.session)) {
          const msg = e instanceof Error ? e.message : String(e);
          notify.warn(`MSA: could not save ${seq.name}.ab1 (${msg}). Row will render without trace.`);
        }
        out.push(seq);
      }
      if (savedPath) out.push(await recordTrace(seq, savedPath));
    }
    return out;
  }

  private async buildToNewNote(
    content: string,
    readCount: number,
    /**
     * Optional anchor plasmid vault path. When present, the
     * newly created MSA note gets `built_against: <path>` written to its
     * frontmatter immediately so the forward link exists from the moment
     * the note appears on disk.
     */
    anchor: AnchorConfig,
    attempt: BuildAttempt,
  ): Promise<boolean> {
    const { session } = attempt;
    if (!this.isModalSessionCurrent(session)) return false;
    const target = attempt.destination.kind === "new-note" ? attempt.destination : undefined;
    const proposed = defaultAlignmentName(anchor.type === "external" && anchor.templateReference ? anchor.externalName : undefined);
    const stem = target?.name?.trim() ? sanitizeVaultSegment(target.name, proposed) : proposed;
    const folder = target?.folder?.trim() ? sanitizeFolderPath(target.folder.trim()) : "";
    if (folder) {
      attempt.createdFolders ??= [];
      if (!(await ensureGeneratedOutputFolder(this.app, folder, () => this.isModalSessionCurrent(session), attempt.createdFolders))) return false;
    }
    const basePath = await findUnusedVaultPath(this.app, `${folder ? `${folder}/` : ""}${stem}.md`);
    if (!this.isModalSessionCurrent(session)) return false;

    await assertSangerSourceRevisions(this.app, attempt.referenceRevisions ?? []);
    if (!this.isModalSessionCurrent(session)) return false;
    const builtAgainst = anchor.externalNotePath ? `built_against: ${JSON.stringify(anchor.externalNotePath.trim())}\n` : "";
    await attempt.privacy?.assertCurrent();
    if (!this.isModalSessionCurrent(session)) return false;
    const noteContent = `---\nmolbio-kind: alignment\n${attempt.privacy?.isPrivate ? "private: true\n" : ""}${builtAgainst}cssclasses:\n  - molbio-msa-report\n---\n\n${content}`;
    const file = await writeWithPrivateOwnership(this.app, { privacy: attempt.privacy,
      file: { path: basePath, content: noteContent } }, { path: basePath, content: noteContent }, {
      onContentWrite: () => {
        if (!this.isModalSessionCurrent(session)) throw new StandaloneExportCancelled();
        assertSangerSourceRevisionStats(this.app, attempt.referenceRevisions ?? []);
      },
    });
    if (!(file instanceof TFile)) {
      throw new Error("MSA destination was not created as a Markdown file.");
    }
    this.trackAttemptArtifact(attempt, file, {
      path: basePath,
      kind: "text",
      text: noteContent,
      alignmentBlock: content,
    });
    if (!this.isModalSessionCurrent(session)) return false;

    // A scientist can edit the note while this final source hash is pending;
    // rollback therefore owns the generated fence rather than the whole note.
    await assertSangerSourceRevisions(this.app, attempt.referenceRevisions ?? []);
    if (!this.isModalSessionCurrent(session)) return false;

    await this.app.vault.process(file, source => {
      assertSangerSourceRevisionStats(this.app, attempt.referenceRevisions ?? []);
      return MSABuilderModal.completeAlignmentFence(source, content, noteContent);
    });

    // From this point the note is a completed user-visible result. Do not
    // clean up its traces if opening the leaf later fails.
    attempt.committed = true;
    // The completed private alignment now owns these same trace paths. Remove
    // only unchanged temporary owners, preserving any scientist edits.
    for (const artifact of attempt.artifacts.filter(artifact => artifact.ownedTracePath)) {
      // A write may land and then throw, leaving an inline row without a file
      // reference. Its trace still needs the temporary owner.
      if (!content.split("\n").some(line => line.trim() === `- file: ${JSON.stringify(artifact.ownedTracePath)}`)) continue;
      const current = this.app.vault.getAbstractFileByPath(artifact.path);
      if (current === artifact.file && await this.app.vault.read(artifact.file) === artifact.text) {
        await this.app.vault.delete(artifact.file);
      }
    }
    await revealWorkbenchFile(this.app, file);
    if (!this.isModalSessionCurrent(session)) return true;
    notify.ok(`MSA built: ${anchor.type === "none" ? "" : "1 template, "}${readCount - (anchor.type === "read" ? 1 : 0)} read${readCount - (anchor.type === "read" ? 1 : 0) !== 1 ? "s" : ""}`);
    this.close();
    return true;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Confirmation dialogs
  // ──────────────────────────────────────────────────────────────────────────

  private confirmBulkDrop(count: number): Promise<boolean> {
    return confirmDialog(this.app, {
      title: "Add a large sequence batch?",
      message: `You're adding ${count} sequences. Rendering the alignment may be slow.`,
      confirmText: "Add sequences anyway",
      cancelText: "Cancel",
      destructive: true,
    });
  }

}

// ────────────────────────────────────────────────────────────────────────────
// Factory function (used by command + ribbon)
// ────────────────────────────────────────────────────────────────────────────

export function openMsaBuilderModal(
  app: App,
  initialItems?: (ParsedSequence & { error?: string })[],
  initialAnchor?: AnchorConfig,
  initialOptions?: Partial<SangerMSAOptions>,
  launch?: MsaBuilderLaunch,
): void {
  new MSABuilderModal(app, initialItems, initialAnchor, initialOptions, launch).open();
}

// Register the opener in the global registry so sanger-msa/index.ts can
// invoke it via __molbioOpenMsaBuilder without a static import (avoids
// pulling modal deps into minimal test bundles).
(function registerOpener() {
  (globalThis as Record<string, unknown>).__molbioOpenMsaBuilder = openMsaBuilderModal;
})();
