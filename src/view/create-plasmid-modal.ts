import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import type { GenBankArchive } from "../plasmid/genbank-archive";
/**
 * create-plasmid-modal.ts — Modal for creating a new plasmid note from
 * scratch by typing or pasting a raw DNA sequence.
 *
 * The user provides:
 *   - A plasmid name (used as the note filename, sanitized).
 *   - Topology: circular | linear (radio-style toggle buttons).
 *   - A raw sequence string (whitespace and digits stripped; valid IUPAC
 *     ambiguity bases are preserved).
 *
 * Live validation shows the cleaned bp count, ambiguity replacement summary,
 * and any invalid non-IUPAC characters.
 * On create the note is written to the chosen path and opened in Sequence.
 */

import { App, Setting, TFile, normalizePath } from "obsidian";
import { ensureGeneratedOutputFolder, removeEmptyGeneratedOutputFolders } from "../vault-names";
import type { Plasmid, Topology } from "../plasmid/types";
import {
  buildWorkbenchPlasmidNote,
  type WorkbenchNoteOptions,
  canonicalizeWorkbenchSequence,
} from "../plasmid/workbench-note";
import { parseGenBank } from "../plasmid/genbank";
import { topologyChangeRefusal } from "../plasmid/topology-source";
import { parseFasta } from "../plasmid/fasta";
import { detectPasteFormat, looksLikeGenBank } from "../plasmid/paste-detect";
import { setButtonDisabledReason } from "./ui-utils";
import { logActivity } from "./activity-log";
import { syncPlasmidMetadata } from "./dataview-sync";
import { resolveMolBioCommandId } from "../plugin-id";
import { afterFirstPaint, withBusyButton } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import { anchorModalTop, publishContentInsets } from "./modal-layout-stability";
import { notify } from "../util/notify";
import { findUnusedVaultPath } from "../vault-names";
import { defaultCreatePlasmidFolder } from "./molbio-note-navigation";
import { FuzzySourceModal } from "./fuzzy-source-picker";
import {
  cleanFolderPath,
  describeCreateDestination,
  destinationPathProblem,
  folderChoices,
  folderFromChoiceValue,
  joinNotePath,
  listVaultFolderPaths,
  noteLeaf,
  parentFolder,
  type CreateDestinationOrigin,
} from "./create-destination";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { genBankImportAliases, genBankImportDisclosures, genBankImportFeatureCount, genBankImportName, genBankImportWarningLines, prepareGenBankImport } from "./genbank-import";
import { attemptPostCommitNavigation, openMolecularWorkbenchFile, resolveWorkbenchLeaf } from "./molecular-workbench-navigation";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";

// ────────────────────────────────────────────────────────────────────────────
// Create-plasmid draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the Create Plasmid form persisted to localStorage on
 * every input change. Restored from the "Restore previous plasmid
 * setup?" banner when the user re-opens the modal. Cleared on a
 * successful Create action.
 */
interface CreatePlasmidFormDraftState {
  version: 1;
  mode: CreatePlasmidMode;
  plasmidName: string;
  topology: Topology;
  rawSequence: string;
  rawLength: string;
  targetPath?: string;
  /** Folder picked for this note; absent means the default folder. "" is the vault root. */
  folder?: string;
}

/** The Create in progress: what its awaited steps must still agree with. */
interface CreateRun {
  /** Modal session the Create was submitted in. */
  session: number;
  /** A form field changed before the note was written. */
  edited: boolean;
  /** The note is in the vault; later edits no longer matter. */
  committed: boolean;
}

/** Single per-vault draft slot for the global "create new plasmid" form. */
const CREATE_PLASMID_DRAFT_KEY = "molbio.draft.create-plasmid.default";
/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";
const LENGTH_MAP_NAME_NEEDED = "Name the map to create it";

type CreatePlasmidMode = "sequence" | "length";

export interface CreatePlasmidModalOptions {
  initialMode?: CreatePlasmidMode;
  initialTopology?: Topology;
  /** Runs once the note is written, before the Workbench opens it (Add to entry's "Start with a sequence"). */
  onCreated?: (file: TFile) => void | Promise<void>;
}

export interface CreatePlasmidCreationSummaryInput {
  mode: CreatePlasmidMode;
  topology: Topology;
  targetPath: string;
  sequenceLength: number;
  mapLength: number;
  valid: boolean;
  warnings?: string[];
}

/**
 * One clickable "Next action" surfaced in the Create-Plasmid summary.
 * `label` is the user-visible button text; `commandShortId` is the bare
 * MolBio command id (no plugin prefix) — the renderer resolves the
 * `molbio:` vs legacy `obsidian-molbio:` prefix at click time via
 * `resolveMolBioCommandId`. If `commandShortId` is `null` the button
 * still renders as a hint but click is a soft no-op (used for actions
 * that don't have a real command yet, e.g. "Translate / Protein Note").
 * These are real Create-then-Dispatch buttons once the create target is valid.
 */
export interface CreatePlasmidNextAction {
  label: string;
  commandShortId: string | null;
  description?: string;
}

export interface CreatePlasmidCreationSummary {
  title: string;
  intent: string;
  targetPath: string;
  lengthLabel: string;
  /** What the note will hold, in plain words: "2,686 bp circular plasmid note". */
  createsLabel: string;
  dataState: string;
  nextActions: CreatePlasmidNextAction[];
  recovery: string | null;
  warnings: string[];
}

function formatPreviewBp(length: number): string {
  return `${Math.max(0, Math.floor(length)).toLocaleString("en-US")} bp`;
}

export function buildCreatePlasmidCreationSummary(
  input: CreatePlasmidCreationSummaryInput,
): CreatePlasmidCreationSummary {
  const sequenceBacked = input.mode === "sequence" && input.sequenceLength > 0;
  const lengthOnly = input.mode === "length";
  const length = sequenceBacked ? input.sequenceLength : input.mapLength;
  const lengthLabel = length > 0 ? formatPreviewBp(length) : "Waiting for input";
  // Linear DNA is not a plasmid: it is a sequence note, as the Workbench status bar says.
  const kind = input.topology === "linear" ? "sequence" : "plasmid";
  const validTitle = sequenceBacked
    ? `Ready to create a ${input.topology} ${kind}`
    : lengthOnly
      ? `Ready to create a ${input.topology} map without a sequence`
      : `Preview the ${input.topology} ${kind}`;
  return {
    title: input.valid ? validTitle : `What will be created`,
    intent: sequenceBacked
      ? `A ${input.topology} ${kind} note with its ${input.topology === "linear" ? "" : "sequence and "}map`
      : lengthOnly
        ? `A ${input.topology} map now; add the sequence later`
        : `Choose a name and ${input.mode === "sequence" ? "paste DNA" : "enter a length"} to preview the note`,
    targetPath: input.targetPath,
    lengthLabel,
    createsLabel: lengthOnly
      ? `${lengthLabel} ${input.topology} map, no sequence yet`
      : `${lengthLabel} ${input.topology} ${kind} note`,
    dataState: sequenceBacked
      ? "Sequence tools work right away."
      : lengthOnly
        ? "The map and features work now; sequence tools need the bases."
        : "Not ready yet.",
    // Each next-action maps to a real MolBio command short id so
    // the summary buttons can dispatch directly after the note is created.
    // Only wired actions are shown here; placeholder actions read as broken
    // CTAs and can intercept generic "Create" clicks.
    nextActions: sequenceBacked
      ? [
          {
            label: "Add feature",
            commandShortId: "add-feature",
            description: `Create the ${kind}, then add a feature to it.`,
          },
          {
            label: "Auto-annotate",
            commandShortId: "auto-annotate",
            description: `Create the ${kind}, then annotate it from the feature library.`,
          },
          {
            label: "Run operation",
            commandShortId: "batch-operations",
            description: `Create the ${kind}, then open batch operations.`,
          },
          {
            label: "Export GenBank",
            commandShortId: "export-genbank",
            description: `Create the ${kind}, then export it as a GenBank (.gb) file.`,
          },
          {
            label: "Open Notebook",
            commandShortId: "open-notebook-index",
            description: `Create the ${kind}, then open the Notebook.`,
          },
        ]
      : [
          {
            label: "Add feature",
            commandShortId: "add-feature",
            description: "Create the map, then add a feature to it.",
          },
          {
            label: "Add sequence",
            commandShortId: "import-sequence-into-note",
            description: "Create the map, then paste or load its bases.",
          },
          {
            label: "Run map operations",
            commandShortId: "batch-operations",
            description: "Create the map, then open batch operations. Operations that need bases are unavailable.",
          },
          {
            label: "Export GenBank",
            commandShortId: "export-genbank",
            description: "Create the map, then export it as a GenBank (.gb) file.",
          },
          {
            label: "Open Notebook",
            commandShortId: "open-notebook-index",
            description: "Create the map, then open the Notebook.",
          },
        ],
    recovery: lengthOnly
      ? "Operations that need bases will offer to add the sequence."
      : null,
    warnings: input.warnings ?? [],
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Sanitize a user-provided name for use as a vault filename.
 * Replaces filesystem-illegal characters and leading/trailing dots or spaces.
 */
function sanitizeName(raw: string): string {
  return raw
    .trim()
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    || "new-plasmid";
}

// ── Modal ─────────────────────────────────────────────────────────────────────

export class CreatePlasmidModal extends MolBioModal {
  // Form state
  private mode: CreatePlasmidMode = "sequence";
  private plasmidName = "";
  private topology: Topology = "circular";
  private rawSequence = "";
  private rawLength = "3000";
  private validatedInput: { mode: CreatePlasmidMode; rawSequence: string; rawLength: string } | null = null;
  private targetPathOverride: string | null = null;
  /** Folder picked for this one note; null follows the default folder. "" is the vault root. */
  private folderOverride: string | null = null;
  /** Why the chosen destination cannot be used (from the typed path), or null. */
  private destinationProblem: string | null = null;

  // Derived / UI state
  private cleanedSeq = "";
  private seqValid = false; // true when non-empty and all ACGTN
  private lengthValid = true;
  private mapLength = 3000;
  private sequenceWarnings: string[] = [];

  private parsedGenBank?: { plasmid: Plasmid; archive?: GenBankArchive; importWarnings: string[] };
  private suggestedGenBankName?: string;
  private parsedSourceLabel: "fasta" | null = null;

  // UI element refs
  private nameInput: HTMLInputElement | null = null;
  private targetPathInput: HTMLInputElement | null = null;
  private folderBtn: HTMLButtonElement | null = null;
  /** The sentence under "Save as" that names the real destination. */
  private destinationEl: HTMLElement | null = null;
  private seqArea: HTMLTextAreaElement | null = null;
  private validationEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private createBtn: HTMLButtonElement | null = null;
  private inlineErrorEl!: HTMLElement;
  private sequenceModeBtn: HTMLButtonElement | null = null;
  private lengthModeBtn: HTMLButtonElement | null = null;
  private sequenceSectionEl: HTMLElement | null = null;
  private lengthSectionEl: HTMLElement | null = null;
  private circularBtn: HTMLButtonElement | null = null;
  private linearBtn: HTMLButtonElement | null = null;
  private footerEl: HTMLElement | null = null;
  private createDispatchInFlight = false;
  /** Set while a Create is saving; a second Create meets it instead of racing it. */
  private createRun: CreateRun | null = null;
  /** Counts form repaints, so a folder choice made against a replaced form is dropped. */
  private formPaints = 0;
  /** Guards Create → command handoffs when the committed note could not be opened. */
  private lastCreateNavigationSucceeded = false;

  // ── TransientFormDraft state ────────────────────────────────────────────
  private readonly draftStorage: FormDraftStorage<CreatePlasmidFormDraftState>;
  private readonly draftWriter: DebouncedDraftWriter<CreatePlasmidFormDraftState>;
  private restoreBannerEl: HTMLElement | null = null;

  private readonly onCreated?: (file: TFile) => void | Promise<void>;

  constructor(app: App, options: CreatePlasmidModalOptions = {}) {
    super(app, {
      title: options.initialMode === "length" ? "Length-only map" : "Start with a sequence",
      size: "md",
    });
    this.mode = options.initialMode ?? "sequence";
    this.topology = options.initialTopology ?? "circular";
    this.onCreated = options.onCreated;
    this.draftStorage = createFormDraft<CreatePlasmidFormDraftState>(this.app, {
      key: CREATE_PLASMID_DRAFT_KEY,
      expectedVersion: 1,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Snapshot the current form values into a draft payload. */
  private getCurrentDraftState(): CreatePlasmidFormDraftState {
    return {
      version: 1,
      mode: this.mode,
      plasmidName: this.plasmidName,
      topology: this.topology,
      rawSequence: this.rawSequence,
      rawLength: this.rawLength,
      targetPath: this.targetPathOverride ?? undefined,
      folder: this.folderOverride ?? undefined,
    };
  }

  /**
   * A field changed. While a Create is saving, the note being written belongs
   * to the form as it was submitted, so the pending write is dropped instead of
   * saving details the person has already replaced; the form keeps their edits
   * and Create can be pressed again. After the note is in the vault an edit
   * changes nothing, and finishing the create is never skipped.
   */
  private noteFormEdited(): void {
    if (this.createRun && !this.createRun.committed) this.createRun.edited = true;
  }

  /** A Create that saw an edit is no longer current, though the dialog is still open. */
  protected override isModalSessionCurrent(session: number): boolean {
    const run = this.createRun;
    if (run && run.session === session && run.edited && !run.committed) return false;
    return super.isModalSessionCurrent(session);
  }

  /** Push the current form snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.draftWriter(this.getCurrentDraftState());
  }

  private clearDraftState(): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter);
  }

  onOpen(): void {
    super.onOpen();
    // A Create left over from a previous open belongs to a session that is gone.
    this.createRun = null;
    this.renderForm();
    // Growth (a warning line, "After create") extends the dialog downward
    // instead of re-centering it under the pointer.
    anchorModalTop(this, { reset: true });
    this.scope.register(["Mod"], "Enter", () => {
      if (this.createBtn?.disabled) return false;
      void withBusyButton(this.createBtn!, "Creating…", async () => {
        await this.handleCreate();
      });
      return false;
    });
  }

  /** Paint the form without re-entering Modal's open lifecycle. */
  private renderForm(): void {
    const { contentEl } = this;
    this.formPaints += 1;
    // A repaint replaces every field, so a Create saving the old form is stale.
    this.noteFormEdited();
    this.footerEl?.remove();
    this.footerEl = null;
    contentEl.empty();
    contentEl.addClass("molbio-create-plasmid-modal");

    contentEl.createEl("p", {
      cls: this.onCreated ? "molbio-modal-hint molbio-create-plasmid-entry-link" : "molbio-modal-hint molbio-sr-only",
      text: this.onCreated ? "The new note will be linked to this entry." : "Save a new note.",
    });

    // TransientFormDraft — render banner BEFORE painting the form so
    // the form opens with DEFAULTS and the user explicitly chooses
    // whether to recover. Restore (inside the banner) applies the draft
    // + clears the slot + re-paints; Discard just clears the slot and
    // removes the banner. This avoids the "apply-then-ask" anti-pattern
    // where the form silently appears with restored values and the
    // banner asks a question the user has effectively already answered.
    const meta = this.draftStorage.loadWithMeta();
    this.maybeRenderRestoreBanner(contentEl, meta);

    const modeGroup = contentEl.createDiv({
      cls: "molbio-create-plasmid-mode",
      attr: {
        role: "group",
        "aria-label": "Creation mode",
      },
    });
    this.sequenceModeBtn = modeGroup.createEl("button", {
      text: "Paste sequence",
      cls: "molbio-create-plasmid-mode-btn",
      attr: { type: "button" },
    });
    this.lengthModeBtn = modeGroup.createEl("button", {
      text: "Length-only map",
      cls: "molbio-create-plasmid-mode-btn",
      attr: { type: "button" },
    });
    this.sequenceModeBtn.addEventListener("click", () => this.setMode("sequence"));
    this.lengthModeBtn.addEventListener("click", () => this.setMode("length"));

    // ── Plasmid name ────────────────────────────────────────────────────────
    new Setting(contentEl).setName("Plasmid name").addText((text) => {
      text.setPlaceholder("e.g. pUC19");
      text.setValue(this.plasmidName);
      text.onChange((v) => {
        this.noteFormEdited();
        this.plasmidName = v;
        this.syncTargetPathInput();
        this.validate();
        this.scheduleDraftSave();
      });
      this.nameInput = text.inputEl;
      this.nameInput.setAttribute("name", "plasmid-name");
      this.nameInput.setAttribute("autocomplete", "off");
      this.nameInput.setAttribute("aria-label", "Plasmid name");
      this.nameInput.addClass("molbio-create-plasmid-name");
    });

    const saveAs = new Setting(contentEl).setName("Save as");
    saveAs.addText((text) => {
      text.setValue(this.targetPathOverride ?? this.desiredTargetPath(this.fileStem()));
      text.onChange((value) => {
        this.noteFormEdited();
        this.targetPathOverride = value.trim() || null;
        this.renderDestination();
        this.validate();
        this.scheduleDraftSave();
      });
      this.targetPathInput = text.inputEl;
      this.targetPathInput.setAttribute("name", "plasmid-target-path");
      this.targetPathInput.setAttribute("aria-label", "Save as folder and file name");
      this.targetPathInput.addClass("molbio-create-plasmid-target-path");
    });
    // The ordinary folder picker, for people who would rather choose than type.
    saveAs.addButton((btn) => {
      btn.setButtonText("Choose folder…").onClick(() => this.openFolderPicker());
      this.folderBtn = btn.buttonEl;
      this.folderBtn.setAttribute("type", "button");
      this.folderBtn.setAttribute("name", "plasmid-target-folder");
      this.folderBtn.setAttribute("aria-haspopup", "dialog");
      this.folderBtn.setAttribute("aria-label", "Choose the folder to save the note in");
    });
    // Where the note will really go, kept beside the field that decides it.
    this.destinationEl = saveAs.descEl ?? null;
    this.destinationEl?.setAttribute("id", "molbio-create-plasmid-destination");
    this.targetPathInput?.setAttribute("aria-describedby", "molbio-create-plasmid-destination");
    this.renderDestination();

    // ── Topology toggle ──────────────────────────────────────────────────────
    const topoSetting = new Setting(contentEl)
      .setName("Topology")
      .setDesc("Choose the topology of your DNA");
    topoSetting.descEl?.classList.add("molbio-sr-only");

    topoSetting.addButton((btn) => {
      btn
        .setButtonText("Circular")
        .onClick(() => this.selectTopology("circular"));
      this.circularBtn = btn.buttonEl;
      this.circularBtn.addClass("molbio-topology-toggle");
    });
    topoSetting.addButton((btn) => {
      btn.setButtonText("Linear").onClick(() => this.selectTopology("linear"));
      this.linearBtn = btn.buttonEl;
      this.linearBtn.addClass("molbio-topology-toggle");
    });
    this.updateTopologyButtons();

    // ── Sequence textarea ────────────────────────────────────────────────────
    this.sequenceSectionEl = contentEl.createDiv({ cls: "molbio-create-plasmid-sequence-section" });
    this.sequenceSectionEl.createDiv({
      cls: "molbio-create-plasmid-seq-label setting-item-name",
      text: "Sequence",
      attr: { id: "molbio-create-plasmid-seq-label" },
    });

    const seqArea = this.sequenceSectionEl.createEl("textarea", {
      cls: "molbio-create-plasmid-textarea",
      attr: {
        placeholder:
          "Paste DNA bases (ATCG…), FASTA (>name…), or a GenBank flat-file (LOCUS…). Format is auto-detected.",
        rows: "8",
        spellcheck: "false",
        autocomplete: "off",
        name: "plasmid-sequence",
        autocorrect: "off",
        autocapitalize: "off",
        "aria-label": "DNA sequence",
        "aria-labelledby": "molbio-create-plasmid-seq-label",
      },
    });
    // Seed from persisted draft so the textarea paints with the recovery text.
    seqArea.value = this.rawSequence;
    this.seqArea = seqArea;

    seqArea.addEventListener("input", () => {
      this.noteFormEdited();
      this.rawSequence = seqArea.value;
      this.validate();
      this.scheduleDraftSave();
    });

    this.lengthSectionEl = contentEl.createDiv({ cls: "molbio-create-plasmid-length-section" });
    this.lengthSectionEl.createDiv({
      cls: "molbio-create-plasmid-seq-label setting-item-name",
      text: "Map length",
      attr: { id: "molbio-create-plasmid-length-label" },
    });
    const lengthRow = this.lengthSectionEl.createDiv({ cls: "molbio-create-plasmid-length-row" });
    const lengthInput = lengthRow.createEl("input", {
      cls: "molbio-create-plasmid-length-input",
      attr: {
        type: "number",
        min: "1",
        step: "1",
        inputmode: "numeric",
        autocomplete: "off",
        name: "molbio-map-length",
        "aria-label": "Map length in base pairs",
        "aria-labelledby": "molbio-create-plasmid-length-label",
      },
    });
    lengthInput.value = this.rawLength;
    lengthRow.createSpan({ cls: "molbio-create-plasmid-length-unit", text: "bp" });
    this.lengthSectionEl.createEl("p", {
      cls: "molbio-create-plasmid-length-help",
      text: "Use this when you know the length but not the bases yet. You can add the sequence later.",
    });
    lengthInput.addEventListener("input", () => {
      this.noteFormEdited();
      this.rawLength = lengthInput.value;
      this.validate();
      this.scheduleDraftSave();
    });

    // ── Live validation display ──────────────────────────────────────────────
    // Single consolidated aria-live region on validationEl. The summary block
    // also updates on every keystroke but is not separately announced — having
    // two adjacent polite regions can cause SRs to double-announce or thrash.
    this.validationEl = contentEl.createDiv({
      cls: "molbio-create-plasmid-validation",
    });
    this.validationEl.setAttribute("aria-live", "polite");

    this.summaryEl = contentEl.createDiv({
      cls: "molbio-create-plasmid-summary",
    });

    // ── Create / cancel buttons ──────────────────────────────────────────────
    const btnSetting = new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        btn.setButtonText("Create").setCta();
        this.createBtn = btn.buttonEl;
        // Disabled by default until a valid non-empty sequence is entered.
        setButtonDisabledReason(
          this.createBtn,
          true,
          "Paste a DNA sequence to enable Create.",
          this.validationEl,
        );
        btn.onClick(() => {
          if (this.createBtn?.disabled) return;
          void withBusyButton(this.createBtn!, "Creating…", async () => {
            await this.handleCreate();
          });
        });
      });
    btnSetting.settingEl.addClass("molbio-create-plasmid-footer");
    this.footerEl = btnSetting.settingEl;
    this.dockFooterToFrame(btnSetting.settingEl);

    // ── Inline error (shown on vault.create failure only) ────────────────────
    this.inlineErrorEl = btnSetting.settingEl.createDiv({
      cls: "molbio-create-plasmid-error",
      attr: { role: "alert" },
    });
    this.inlineErrorEl.hide();

    this.updateModeUI();

    // Auto-focus the name field.
    setTimeout(() => {
      this.nameInput?.focus();
      this.nameInput?.select();
    }, 50);

    // Run initial validation (empty → button disabled, no error shown).
    this.validate();
    // Line the docked footer band up with the form column.
    publishContentInsets(this);
  }

  onClose(): void {
    this.draftWriter.flush();
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft restore-banner
  // ──────────────────────────────────────────────────────────────────────────

  /** Copy persisted draft values into the modal's form fields. */
  private applyDraftToFields(draft: CreatePlasmidFormDraftState): void {
    this.mode = draft.mode;
    this.plasmidName = draft.plasmidName;
    this.topology = draft.topology;
    this.rawSequence = draft.rawSequence;
    this.rawLength = draft.rawLength;
    this.targetPathOverride = draft.targetPath ?? null;
    this.folderOverride = typeof draft.folder === "string" ? cleanFolderPath(draft.folder) : null;
  }

  /** Render the restore banner if the draft carries non-default content. */
  private maybeRenderRestoreBanner(parent: HTMLElement, meta: FormDraftLoadResult<CreatePlasmidFormDraftState> | null): void {
    if (!meta) return;
    const { state: draft, ageMs } = meta;
    const hasContent =
      draft.rawSequence.trim().length > 0
      || (draft.plasmidName.trim().length > 0 && draft.plasmidName !== "new-plasmid")
      || draft.rawLength !== "3000"
      || draft.topology !== "circular"
      || draft.mode !== "sequence"
      || !!draft.targetPath
      || typeof draft.folder === "string";
    if (!hasContent) {
      this.clearDraftState();
      return;
    }

    this.dismissRestoreBanner();
    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous plasmid setup",
      },
    });
    this.restoreBannerEl = banner;
    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Surface draft age so a 30-second-old draft
      // reads differently from a 6-day-old one. formatDraftAge ms→string.
      text: `Restore previous plasmid setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const summary: string[] = [`name: ${draft.plasmidName || "(blank)"}`, draft.topology];
    if (draft.mode === "sequence") {
      const len = draft.rawSequence.replace(/\s+/g, "").length;
      if (len > 0) summary.push(`${len} bp pasted`);
    } else {
      summary.push(`${draft.rawLength} bp map`);
    }
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary.join(", ")}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous plasmid setup actions",
      },
    });
    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply persisted values, clear the slot, and re-paint so the
      // form widgets pick up the restored values. The slot is cleared
      // first so the re-entered onOpen() doesn't re-offer the banner.
      this.applyDraftToFields(draft);
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.contentEl.empty();
      // Repaint in place. Calling onOpen() here would re-run MolBioModal's
      // inert/focus setup and increment workspace depth for the same dialog.
      this.renderForm();
      // Restore is not a commit. Re-save the applied state after repainting
      // (when the banner check is complete) so Restore → immediate Close does
      // not discard the only recovery copy.
      this.draftStorage.save(this.getCurrentDraftState());
    });
    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      // The form is already painted with defaults — just clear the slot
      // and remove the banner. No re-paint needed. The Discard button held
      // focus and is gone: the name field takes it, as it does on open.
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.focusWorkflowTransition(this.contentEl, [".molbio-create-plasmid-name"]);
    });
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  private updateTopologyButtons(): void {
    const circularActive = this.topology === "circular";
    this.circularBtn?.toggleClass("is-active", circularActive);
    this.linearBtn?.toggleClass("is-active", !circularActive);
    this.circularBtn?.setAttribute("aria-pressed", String(circularActive));
    this.linearBtn?.setAttribute("aria-pressed", String(!circularActive));
  }

  private selectTopology(topology: Topology): void {
    const record = this.mode === "sequence" ? this.parsedGenBank?.plasmid : undefined;
    if (record && topology !== record.topology) {
      const reason = topologyChangeRefusal(record, topology);
      if (reason) {
        notify.warn(reason);
        return;
      }
    }
    this.noteFormEdited();
    this.topology = topology;
    this.updateTopologyButtons();
    if (this.mode === "length") this.validate();
    else if (record) this.renderCreationSummary(this.seqValid);
    this.scheduleDraftSave();
  }

  private setMode(mode: CreatePlasmidMode): void {
    if (this.mode === mode) return;
    this.noteFormEdited();
    this.mode = mode;
    this.updateModeUI();
    this.validate();
    this.scheduleDraftSave();
  }

  private updateModeUI(): void {
    const sequenceActive = this.mode === "sequence";
    this.titleEl?.setText(sequenceActive ? "Start with a sequence" : "Length-only map");
    this.sequenceModeBtn?.toggleClass("is-active", sequenceActive);
    this.lengthModeBtn?.toggleClass("is-active", !sequenceActive);
    this.sequenceModeBtn?.setAttribute("aria-pressed", String(sequenceActive));
    this.lengthModeBtn?.setAttribute("aria-pressed", String(!sequenceActive));
    if (this.sequenceSectionEl) this.sequenceSectionEl.hidden = !sequenceActive;
    if (this.lengthSectionEl) this.lengthSectionEl.hidden = sequenceActive;
  }

  // ── Validation ────────────────────────────────────────────────────────────

  private validate(): void {
    this.validatedInput = { mode: this.mode, rawSequence: this.rawSequence, rawLength: this.rawLength };
    this.destinationProblem = destinationPathProblem(this.desiredTargetPath(this.fileStem()));
    this.validationEl.empty();
    this.parsedGenBank = undefined;
    this.parsedSourceLabel = null;

    if (this.mode === "length") {
      this.validateLengthOnly();
      return;
    }

    // Detect the paste format BEFORE running the raw-bases
    // canonicalizer. A GenBank flat-file pasted into this textarea looks like
    // hundreds of "non-IUPAC characters" to the canonicalizer, which silently
    // converts numbers / FEATURES keywords into N and produces a corrupt
    // plasmid (2,203 "bp" for an 815 bp ORIGIN block). Branch instead:
    //   - LOCUS-prefixed text → GenBank parser
    //   - ">"-prefixed text   → FASTA parser
    //   - everything else     → existing raw-bases path
    // GenBank-shaped paste but parse fails → hard-fail with explicit notice,
    // NOT silent FEATURES-to-N conversion.
    const format = detectPasteFormat(this.rawSequence.replace(/^\uFEFF(?=LOCUS\s)/, ""));
    if (format === "genbank") {
      this.validateGenBankPaste(this.rawSequence);
      return;
    }
    if (format === "fasta") {
      this.validateFastaPaste(this.rawSequence);
      return;
    }
    if (format === "raw" && looksLikeGenBank(this.rawSequence)) {
      // FEATURES / DEFINITION / ACCESSION / ORIGIN keywords are present but
      // no LOCUS line — the parser would fail, and falling through to the
      // raw-bases path would silently convert keywords + numbers to N. Hard
      // fail with an explicit message so the user can use the dedicated
      // Import GenBank flow (which surfaces richer diagnostics).
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: "This looks like GenBank, but no LOCUS line was found. Use Import → GenBank, or paste a complete GenBank flat-file (starting with LOCUS).",
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Paste looks like GenBank but is missing a LOCUS header — use Import → GenBank.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }

    const result = canonicalizeWorkbenchSequence(this.rawSequence);
    const cleaned = result.sequence;
    this.cleanedSeq = cleaned;
    this.sequenceWarnings = result.warning ? [result.warning] : [];

    if (result.invalidChars.length > 0) {
      const errSpan = this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: `Invalid non-IUPAC characters found: ${result.invalidChars.join(", ")}`,
      });
      void errSpan; // suppress unused-variable warning
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Remove invalid non-IUPAC characters before creating the plasmid.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }

    if (cleaned.length === 0) {
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-hint",
        text: "Paste DNA to enable Create. Saving generates a sequence view and plasmid map in the note.",
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Paste a DNA sequence to enable Create.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }

    // Valid sequence — show bp count in a neutral info style.
    this.validationEl.createSpan({
      cls: "molbio-create-plasmid-validation-ok",
      text: `${cleaned.length.toLocaleString()} bp ${this.topology} sequence`,
    });
    if (result.warning) {
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-hint",
        text: result.warning,
      });
    }
    this.renderTargetPathHint();
    this.seqValid = true;
    this.renderCreationSummary(true);
    this.enableCreateIfNamed();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Format-specific paste validators
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Parse a paste that was detected as a GenBank flat-file and route it
   * through the GenBank parser instead of the raw-bases canonicalizer.
   *
   * Updates `cleanedSeq` from the ORIGIN block (not the whole textarea),
   * captures the parsed record so `handleCreate` can carry it onto the new
   * note, auto-fills the plasmid name if the user left the "new-plasmid"
   * default, and auto-syncs the topology toggle to LOCUS topology. Hard-
   * fails when the parser rejects the source OR when no ORIGIN block is
   * present (sequence-backed creation requires bases).
   */
  private validateGenBankPaste(raw: string): void {
    const parseResult = parseGenBank(raw);
    if (!parseResult.ok || !parseResult.plasmid) {
      const first = (parseResult.errors[0] ?? "Parser returned no plasmid.")
        .split("\n")[0];
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: `Detected GenBank, but parser failed: ${first}`,
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "GenBank paste did not parse — use Import → GenBank for richer diagnostics.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }
    const { plasmid, warnings, errors, importWarnings } = prepareGenBankImport(parseResult.plasmid, parseResult.warnings);
    if (!plasmid.sequence || plasmid.sequence.length === 0) {
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      for (const warning of genBankImportWarningLines(importWarnings, parseResult.archive)) {
        this.validationEl.createDiv({ cls: "molbio-create-plasmid-validation-hint", text: warning });
      }
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: "Use Import → GenBank to create a note with feature coordinates when the record has no usable bases.",
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "This GenBank record has no usable bases to create from.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }

    if (errors.length > 0) {
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: errors.join(" "),
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Fix the GenBank sequence before creating a note.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }
    this.cleanedSeq = plasmid.sequence;
    this.sequenceWarnings = warnings;
    this.parsedGenBank = { plasmid, archive: parseResult.archive, importWarnings };

    // Sync topology toggle to LOCUS topology — explicit, since the user
    // probably wants the parser's answer rather than the modal's default.
    if (this.topology !== plasmid.topology) {
      this.topology = plasmid.topology;
      this.updateTopologyButtons();
    }
    if (this.plasmidName === "new-plasmid" || this.plasmidName === this.suggestedGenBankName || this.plasmidName.trim() === "") {
      const suggested = genBankImportName(raw, plasmid);
      this.suggestedGenBankName = suggested;
      this.plasmidName = suggested;
      if (this.nameInput) {
        this.nameInput.value = suggested;
      }
      this.syncTargetPathInput();
    }

    const featureCount = genBankImportFeatureCount(plasmid);
    this.validationEl.createSpan({
      cls: "molbio-create-plasmid-validation-ok",
      text: `Detected GenBank: "${plasmid.name}" — ${plasmid.length.toLocaleString()} bp ${plasmid.topology} map (${featureCount} feature${featureCount === 1 ? "" : "s"}).`,
    });
    const disclosures = genBankImportDisclosures(plasmid, raw, importWarnings, parseResult.archive);
    const warningLines = genBankImportWarningLines(importWarnings, parseResult.archive);
    for (const w of [...disclosures, ...warningLines]) {
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-hint",
        text: w,
      });
    }
    this.renderTargetPathHint();
    this.seqValid = true;
    this.renderCreationSummary(true);
    this.enableCreateIfNamed();
  }

  /**
   * Parse a paste that was detected as FASTA and route it through the FASTA
   * parser. Multi-record FASTA is allowed — we import the first record and
   * surface a hint pointing at Import → FASTA for the multi-record picker.
   */
  private validateFastaPaste(raw: string): void {
    const parseResult = parseFasta(raw);
    if (!parseResult.ok || parseResult.records.length === 0) {
      const first = (parseResult.errors[0] ?? "Parser returned no records.")
        .split("\n")[0];
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: `Detected FASTA, but parser failed: ${first}`,
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "FASTA paste did not parse — fix the header / sequence and re-paste.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }
    const rec = parseResult.records[0];
    const canonical = canonicalizeWorkbenchSequence(rec.sequence);
    if (canonical.invalidChars.length > 0) {
      this.cleanedSeq = "";
      this.sequenceWarnings = [];
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: `FASTA record "${rec.name}" contains invalid characters: ${canonical.invalidChars.join(", ")}`,
      });
      this.seqValid = false;
      setButtonDisabledReason(
        this.createBtn,
        true,
        "FASTA sequence contains non-IUPAC characters — fix the source and re-paste.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }
    this.cleanedSeq = canonical.sequence;
    this.sequenceWarnings = canonical.warning ? [canonical.warning] : [];
    this.parsedSourceLabel = "fasta";

    if ((this.plasmidName === "new-plasmid" || this.plasmidName.trim() === "")
      && rec.name) {
      this.plasmidName = rec.name;
      if (this.nameInput) {
        this.nameInput.value = rec.name;
      }
      this.syncTargetPathInput();
    }

    this.validationEl.createSpan({
      cls: "molbio-create-plasmid-validation-ok",
      text: `Detected FASTA: "${rec.name}" — ${canonical.sequence.length.toLocaleString()} bp ${this.topology} map`,
    });
    if (parseResult.records.length > 1) {
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-hint",
        text: `Multi-record FASTA (${parseResult.records.length} records) — this dialog imports only the first record. Use Import → FASTA for the multi-record picker.`,
      });
    }
    if (canonical.warning) {
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-hint",
        text: canonical.warning,
      });
    }
    this.renderTargetPathHint();
    this.seqValid = true;
    this.renderCreationSummary(true);
    this.enableCreateIfNamed();
  }

  private validateLengthOnly(): void {
    const normalized = this.rawLength.replace(/[,\s]/g, "");
    const length = /^\d+$/.test(normalized) ? Number(normalized) : 0;
    this.mapLength = length;
    this.cleanedSeq = "";
    this.seqValid = false;
    this.sequenceWarnings = [];

    if (!Number.isSafeInteger(length) || length < 1) {
      this.lengthValid = false;
      this.validationEl.createSpan({
        cls: "molbio-create-plasmid-validation-error",
        text: "Enter a positive whole-number map length in base pairs.",
      });
      setButtonDisabledReason(
        this.createBtn,
        true,
        "Enter a positive map length to enable Create.",
        this.validationEl,
      );
      this.renderCreationSummary(false);
      return;
    }

    this.lengthValid = true;
    this.validationEl.createSpan({
      cls: "molbio-create-plasmid-validation-ok",
      text: `${length.toLocaleString()} bp ${this.topology} map, no sequence yet`,
    });
    this.validationEl.createDiv({
      cls: "molbio-create-plasmid-validation-hint",
      text: "Digest, PCR, primer design, and other sequence tools will ask for the bases until you add them.",
    });
    this.renderTargetPathHint();
    this.renderCreationSummary(true);
    this.enableCreateIfNamed();
  }

  private enableCreateIfNamed(): void {
    if (!this.plasmidName.trim()) {
      if (this.mode === "length") {
        setButtonDisabledReason(this.createBtn, true, LENGTH_MAP_NAME_NEEDED, this.summaryEl);
        return;
      }
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-hint",
        text: "Enter a plasmid name to create the note.",
      });
      setButtonDisabledReason(this.createBtn, true, "Enter a plasmid name to create the note.", this.validationEl);
      return;
    }
    if (this.destinationProblem) {
      this.validationEl.createDiv({
        cls: "molbio-create-plasmid-validation-error",
        text: this.destinationProblem,
      });
      setButtonDisabledReason(this.createBtn, true, this.destinationProblem, this.validationEl);
      return;
    }
    setButtonDisabledReason(this.createBtn, false, "", this.validationEl);
  }

  private currentTargetPath(): string {
    const name = sanitizeName(this.plasmidName) || "new-plasmid";
    return findUnusedVaultPath(this.app, this.desiredTargetPath(name));
  }

  private renderTargetPathHint(): void {
    const name = sanitizeName(this.plasmidName) || "new-plasmid";
    const desired = this.desiredTargetPath(name);
    const path = this.currentTargetPath();
    if (path === desired) return;
    this.validationEl.createDiv({
      cls: "molbio-create-plasmid-validation-hint",
      text: `${desired} already exists; this will create ${path}.`,
    });
  }

  private desiredTargetPath(name: string): string {
    if (this.targetPathOverride) {
      const path = normalizePath(this.targetPathOverride);
      return path.toLowerCase().endsWith(".md") ? path : `${path}.md`;
    }
    // A folder picked for this note wins over the default; the name still follows the form.
    const folder = this.folderOverride ?? defaultCreatePlasmidFolder(this.app);
    return folder ? `${folder}/${name}.md` : `${name}.md`;
  }

  /** The file name stem Create would use for the plasmid name as it stands. */
  private fileStem(): string {
    return sanitizeName(this.plasmidName) || "new-plasmid";
  }

  /** How the folder was decided, for the destination sentence. */
  private destinationOrigin(): CreateDestinationOrigin {
    return this.targetPathOverride ? "typed" : typeof this.folderOverride === "string" ? "folder" : "default";
  }

  /** Keep "Save as" and the destination sentence in step with the name and the folder. */
  private syncTargetPathInput(): void {
    if (!this.targetPathOverride && this.targetPathInput) {
      this.targetPathInput.value = this.desiredTargetPath(this.fileStem());
    }
    this.renderDestination();
  }

  /** Say where the note will really be saved, including a "-2" suffix for a taken name. */
  private renderDestination(): void {
    if (!this.destinationEl) return;
    const desiredPath = this.desiredTargetPath(this.fileStem());
    this.destinationEl.setText(describeCreateDestination({
      desiredPath,
      actualPath: this.currentTargetPath(),
      origin: this.destinationOrigin(),
      problem: destinationPathProblem(desiredPath),
    }));
  }

  /**
   * Choose the folder for this note from the vault's folders, in the same
   * searchable picker the cloning dialogs use. The choice applies to this
   * note only; the default folder setting is untouched.
   */
  private openFolderPicker(): void {
    // A note is being written to the current destination; it cannot be redirected.
    if (this.createRun) return;
    const session = this.captureModalSession();
    const paints = this.formPaints;
    const choices = folderChoices(listVaultFolderPaths(this.app.vault), {
      currentFolder: parentFolder(this.desiredTargetPath(this.fileStem())),
      defaultFolder: defaultCreatePlasmidFolder(this.app),
    });
    new FuzzySourceModal(this.app, choices, (choice) => {
      // The choice arrives after the picker closes. If this dialog was closed,
      // reopened or repainted in between, it was made for a form that is gone;
      // if a Create started in between, the note is already heading elsewhere.
      if (!this.isModalSessionCurrent(session) || paints !== this.formPaints || this.createRun) return;
      this.chooseFolder(folderFromChoiceValue(choice.value));
    }, "Search folders…").open();
  }

  private chooseFolder(folder: string): void {
    // The list was read when the picker opened; the folder may be gone by now. The default
    // and the folder the note already heads for are offered even when the vault lacks them
    // (a setting not used yet, a restored draft), and choosing them again is not a refusal.
    const offeredAnyway = folder === defaultCreatePlasmidFolder(this.app)
      || folder === parentFolder(this.desiredTargetPath(this.fileStem()));
    if (folder && !offeredAnyway && !this.app.vault.getAbstractFileByPath(folder)) {
      notify.warn(`The folder “${folder}” is no longer in the vault. Choose another.`);
      return;
    }
    this.noteFormEdited();
    if (this.targetPathOverride) {
      // A typed path keeps its file name and moves to the chosen folder.
      this.targetPathOverride = joinNotePath(folder, noteLeaf(this.targetPathOverride) || `${this.fileStem()}.md`);
      if (this.targetPathInput) this.targetPathInput.value = this.targetPathOverride;
    } else {
      // Choosing the default folder goes back to following it.
      this.folderOverride = folder === defaultCreatePlasmidFolder(this.app) ? null : folder;
    }
    this.syncTargetPathInput();
    this.validate();
    this.scheduleDraftSave();
    this.folderBtn?.focus();
  }

  private renderCreationSummary(valid: boolean): void {
    if (!this.summaryEl) return;
    const summary = buildCreatePlasmidCreationSummary({
      mode: this.mode,
      topology: this.topology,
      targetPath: this.currentTargetPath(),
      sequenceLength: this.cleanedSeq.length,
      mapLength: this.mapLength,
      valid,
      warnings: this.sequenceWarnings,
    });
    this.summaryEl.empty();
    this.summaryEl.toggleClass("is-ready", valid);
    this.summaryEl.toggleClass("is-empty", !valid);
    this.summaryEl.toggleClass("is-length-only", this.mode === "length");
    if (!valid) {
      if (this.validationEl.querySelector(".molbio-create-plasmid-validation-error")) return;
      // The empty box holds the preview's space, so the form and the Create
      // button stay put when the preview fills in.
      this.summaryEl.createDiv({
        cls: "molbio-create-plasmid-summary-placeholder",
        text: this.mode === "sequence"
          ? "Paste a sequence to preview the new note."
          : "Enter a length to preview the new note.",
      });
      return;
    }
    this.summaryEl.createDiv({
      cls: "molbio-create-plasmid-summary-title",
      // Unnamed, Create is disabled: the box asks for the name rather than saying "Ready to create".
      text: this.plasmidName.trim() ? summary.title : this.mode === "length" ? LENGTH_MAP_NAME_NEEDED
        : `Name the ${this.topology === "linear" ? "sequence" : "plasmid"} to create it`,
    });
    const grid = this.summaryEl.createDiv({ cls: "molbio-create-plasmid-summary-grid" });
    for (const item of [
      ["Creates", summary.createsLabel],
      ["Saved to", summary.targetPath],
    ] as const) {
      const cell = grid.createDiv({ cls: "molbio-create-plasmid-summary-item" });
      cell.createSpan({ cls: "molbio-create-plasmid-summary-label", text: item[0] });
      cell.createSpan({
        cls: "molbio-create-plasmid-summary-value",
        text: item[1],
        attr: { "aria-description": item[1], "data-full-text": item[1] },
      });
    }
    const isReady = this.mode === "sequence"
      ? this.seqValid && this.cleanedSeq.length > 0
      : this.lengthValid && this.mapLength >= 1;
    // Keep the empty first-run form focused. Downstream handoff buttons appear
    // only after the create target is valid, matching the compact import flows.
    if (isReady) {
      const next = this.summaryEl.createEl("details", { cls: "molbio-create-plasmid-summary-next" });
      next.createEl("summary", { text: "After create" });
      const actionsRow = next.createDiv({ cls: "molbio-create-plasmid-next-actions" });
      for (const action of summary.nextActions) {
        const btn = actionsRow.createEl("button", {
          text: action.label,
          cls: "molbio-pcr-handoff-btn molbio-create-plasmid-next-action-btn",
          attr: {
            type: "button",
            "aria-label": action.description
              ? `${action.label} — ${action.description}`
              : action.label,
          },
        });
        if (action.description) btn.dataset.fullText = action.description;
        btn.addEventListener("click", () => {
          if (this.createDispatchInFlight || btn.disabled) return;
          void withBusyButton(btn, "Creating…", async () => {
            await this.handleCreateAndDispatch(action);
          });
        });
      }
    }
    if (summary.recovery) {
      this.summaryEl.createDiv({
        cls: "molbio-create-plasmid-summary-recovery",
        text: summary.recovery,
      });
    }
    if (summary.warnings.length) {
      const warnings = this.summaryEl.createDiv({ cls: "molbio-create-plasmid-summary-warnings" });
      for (const warning of summary.warnings.slice(0, 3)) warnings.createDiv({ text: warning });
    }
  }

  // ── Create handler ────────────────────────────────────────────────────────

  /**
   * Create the workbench note. Returns the freshly created TFile on
   * success so the "Next actions" buttons can chain a Create-then-Dispatch.
   * Returns null if validation fails or vault.create throws —
   * callers using `void this.handleCreate()` for the plain "Create" button
   * are unaffected by the return type.
   */
  private async handleCreate(): Promise<TFile | null> {
    // One Create at a time. A second click, Mod+Enter or "After create" button
    // would otherwise race the first for the same free path.
    if (this.createRun) return null;
    const session = this.captureModalSession();
    const run: CreateRun = { session, edited: false, committed: false };
    this.createRun = run;
    // Folders this Create makes. Any still empty after an abort or a failure are
    // removed again, and only those: a folder that was already there is never touched.
    const createdFolders: string[] = [];
    try {
      this.lastCreateNavigationSucceeded = false;
      // Input handlers have already parsed and validated the current paste.
      // Reparse only if a caller changed form state without dispatching input.
      const validated = this.validatedInput;
      if (!validated || validated.mode !== this.mode || validated.rawSequence !== this.rawSequence || validated.rawLength !== this.rawLength) {
        this.validate();
      }
      if (!this.plasmidName.trim()) return null;
      if (this.mode === "sequence" && (!this.seqValid || this.cleanedSeq.length === 0)) return null;
      if (this.mode === "length" && (!this.lengthValid || this.mapLength < 1)) return null;
      if (this.destinationProblem) {
        // The "After create" buttons stay visible when Create is disabled; say why they did nothing.
        this.inlineErrorEl.setText(this.destinationProblem);
        this.inlineErrorEl.style.removeProperty("display");
        return null;
      }

      const name = this.plasmidName.trim();
      const path = this.currentTargetPath();
      const sequenceBacked = this.mode === "sequence";
      const importedRecord = sequenceBacked ? this.parsedGenBank : undefined;
      let plasmid: Plasmid = importedRecord ? { ...importedRecord.plasmid, name, topology: this.topology } : {
        name,
        length: sequenceBacked ? this.cleanedSeq.length : this.mapLength,
        topology: this.topology,
        features: [],
        ...(sequenceBacked ? { sequence: this.cleanedSeq } : {}),
      };
      // Attribute the source so downstream tooling can tell apart "user typed
      // bases" vs "user pasted a GenBank" vs "user pasted FASTA".
      const source = sequenceBacked
        ? importedRecord
          ? "MolBio create plasmid (GenBank paste)"
          : this.parsedSourceLabel === "fasta"
            ? "MolBio create plasmid (FASTA paste)"
            : "MolBio create plasmid"
        : "MolBio create length-only map";
      const noteOptions: WorkbenchNoteOptions = {
        source,
        mode: "created",
        sequenceWarnings: sequenceBacked ? this.sequenceWarnings : [],
        archive: importedRecord?.archive,
        importWarnings: importedRecord?.importWarnings,
        // Keep the construct findable even when its file has a different name.
        extraFrontmatter: plasmidAliasFrontmatter(this.app, path, importedRecord ? genBankImportAliases(importedRecord.plasmid, name) : name),
      };

      // Hide any previous inline error.
      this.inlineErrorEl.hide();
      this.inlineErrorEl.setText("");

      let identityNotice = "";
      try {
        await afterFirstPaint();
        if (!this.isModalSessionCurrent(session)) return null;
        const folder = path.includes("/") && !this.app.vault.getAbstractFileByPath?.(path.slice(0, path.lastIndexOf("/")))
          ? path.slice(0, path.lastIndexOf("/"))
          : "";
        // `folder` is empty when the target folder is already there: it is used as it is.
        // The folder sanitizer renames segments such as "_Inbox", so ensuring a chosen
        // folder would create a second, empty one beside it.
        if (folder && !await ensureGeneratedOutputFolder(this.app, folder, () => this.isModalSessionCurrent(session), createdFolders)) return null;
        if (!this.isModalSessionCurrent(session)) {
          await removeEmptyGeneratedOutputFolders(this.app, createdFolders);
          return null;
        }
        const created = await withImportedPlasmidWrite(this.app, plasmid, async () => {
          const imported = await prepareImportedPlasmidIdentity(this.app, plasmid, path);
          identityNotice = imported.notice ?? "";
          if (!this.isModalSessionCurrent(session)) return null;
          plasmid = imported.plasmid;
          const body = buildWorkbenchPlasmidNote(plasmid, {
            ...noteOptions,
            extraFrontmatter: { ...noteOptions.extraFrontmatter, ...imported.extraFrontmatter },
          });
          // A note that took this path while the form was open is never replaced.
          if (this.app.vault.getAbstractFileByPath?.(path)) {
            throw new Error(`${path} was taken while the note was being created, so nothing was overwritten. Press Create again to use the next free name.`);
          }
          const created: TFile = await this.app.vault.create(path, body);
          return created;
        });
        if (!created) {
          if (createdFolders.length) await removeEmptyGeneratedOutputFolders(this.app, createdFolders);
          return null;
        }
        // The note is in the vault: an edit, even one made during the write, no longer stops the create from finishing.
        run.committed = true;
        // Folders made for a path the sanitizer rewrote are left empty by the write; only those go.
        if (createdFolders.length) {
          try {
            await removeEmptyGeneratedOutputFolders(this.app, createdFolders);
          } catch {
            // Non-fatal: an empty folder is harmless, the note is saved.
          }
        }
        await logActivity(
          this.app,
          created,
          "create-plasmid",
          sequenceBacked
            ? `${name} — ${this.cleanedSeq.length.toLocaleString()} bp sequence-backed map`
            : `${name} — ${this.mapLength.toLocaleString()} bp length-only map`,
          "user",
          {
            operationId: sequenceBacked ? "create-plasmid" : "create-length-map",
            outputNotePath: path,
            resultStatus: "succeeded",
          },
        );
        try {
          await syncPlasmidMetadata(this.app, created, plasmid);
        } catch {
          // Non-fatal: note creation should not fail if metadata sync cannot run.
        }
        if (!this.isModalSessionCurrent(session)) return created;
        const suffix = sequenceBacked ? "" : " (length-only map)";
        notify.ok(`Created ${created.basename}.md${suffix}${identityNotice ? `. ${identityNotice}` : ""}`);
        // The vault mutation is committed. Finalize the create flow before the
        // best-effort workspace handoff so a slow or failed leaf activation can
        // never preserve a stale draft and invite a duplicate retry.
        this.clearDraftState();
        this.dismissRestoreBanner();
        this.closeNow();
        const navigation = await attemptPostCommitNavigation(async () => {
          try {
            await this.onCreated?.(created);
          } catch (error) {
            notify.error("Link the new sequence", error);
          }
          await openMolecularWorkbenchFile(this.app, created, "sequence");
          const leaf = resolveWorkbenchLeaf(this.app, created.path);
          if (leaf) this.app.workspace.setActiveLeaf?.(leaf, { focus: true });
          await (leaf?.view as { restoreSequenceEditorFocus?: () => Promise<void> } | undefined)?.restoreSequenceEditorFocus?.();
        });
        this.lastCreateNavigationSucceeded = navigation.ok;
        if (!navigation.ok) {
          // The note is already committed. Keep the success truthful and make
          // recovery explicit instead of falling into the create-failure path.
          console.warn(`MolBio: created ${created.path} but could not open its note`, navigation.error);
          notify.warn(`Created ${created.basename}.md, but the note could not be opened automatically`);
        }
        return created;
      } catch (err) {
        // A failed write leaves no folder behind that this Create made and nothing uses.
        if (createdFolders.length) {
          try {
            await removeEmptyGeneratedOutputFolders(this.app, createdFolders);
          } catch {
            // Best effort: the error below is the one to report.
          }
        }
        if (!this.isModalSessionCurrent(session)) return null;
        const msg = err instanceof Error ? err.message : String(err);
        this.inlineErrorEl.setText(`Failed to create file: ${msg}`);
        this.inlineErrorEl.style.removeProperty("display");
        // The path that was free a moment ago may not be: show the one Create would use now.
        this.renderDestination();
        return null;
      }
    } finally {
      if (this.createRun === run) this.createRun = null;
      // The form changed while the note was being created, so nothing was written.
      // Say so; a closed dialog has nobody to tell.
      if (run.edited && !run.committed && this.isModalSessionCurrent(session)) {
        this.inlineErrorEl.setText("Nothing was saved because the form changed while the note was being created. Check the details and press Create again.");
        this.inlineErrorEl.style.removeProperty("display");
      }
    }
  }

  /**
   * Create the plasmid note, then dispatch a MolBio command on
   * the newly active note. Mirrors the FASTA-import handoff so users can
   * flow directly from Create → Add Feature / Auto-Annotate / Export
   * without re-opening the palette. If create fails or returns null the
   * follow-up is skipped silently. If the command id cannot be resolved
   * we soft-warn via Notice + console.warn rather than fabricating an id.
   */
  private async handleCreateAndDispatch(action: CreatePlasmidNextAction): Promise<void> {
    if (this.createDispatchInFlight) return;
    this.createDispatchInFlight = true;
    try {
      if (action.commandShortId === null) {
        // Placeholder action with no wired command (e.g. Translate / Protein
        // Note). Surface a Notice so the click is acknowledged, then bail
        // without creating the note — clicking a not-yet-wired follow-up
        // shouldn't commit a half-baked plasmid.
        console.warn(`MolBio: "${action.label}" has no wired command id yet.`);
        notify.warn(`Could not run "${action.label}" automatically. Create the plasmid, then run it from the command palette.`);
        return;
      }
      const created = await this.handleCreate();
      if (!created) return;
      if (!this.lastCreateNavigationSucceeded) {
        notify.warn(`Created ${created.basename}.md, but "${action.label}" was not started because the note did not open`);
        return;
      }
      const commandsApi = (this.app as any).commands;
      const registered = commandsApi?.commands ?? {};
      const resolvedId = resolveMolBioCommandId(registered, action.commandShortId);
      const dispatched = !!commandsApi?.executeCommandById?.(resolvedId);
      if (!dispatched) {
        console.warn(`MolBio: command "${action.commandShortId}" did not dispatch.`);
        notify.warn(`Created successfully, but the "${action.label}" command is unavailable.`);
      }
    } finally {
      this.createDispatchInFlight = false;
    }
  }
}
