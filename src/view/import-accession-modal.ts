/**
 * import-accession-modal.ts — Modal for fetching a plasmid GenBank record by
 * NCBI accession number or from a direct Addgene GenBank file URL.
 *
 * Workflow:
 *   1. User picks source: "NCBI accession" or "Addgene URL".
 *   2. User types the accession / URL.
 *   3. "Fetch and import" is clicked (or Mod+Enter).
 *   4. We call the appropriate fetch function from src/plasmid/ncbi.ts,
 *      passing Obsidian's `requestUrl` as the transport.
 *   5. The raw GenBank text is parsed by parseGenBank().
 *   6. A new vault note is created as a MolBio workbench note.
 *   7. The note opens in the canonical Workbench Sequence facet and a Notice
 *      is shown.
 *
 * CORS note: Inside Obsidian we must use `requestUrl` (from the obsidian
 * package) rather than the global `fetch` because Obsidian's desktop app runs
 * in Electron with a custom fetch implementation that bypasses CORS. The
 * browser-based `fetch` would be blocked by CORS on the NCBI/Addgene servers.
 */

import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import { assertNonInventoryOutputTarget } from "../inventory-stock-constraints";
import { processEditorSafeText } from "../util/editor-safe-write";
import { computeVaultRevision } from "../vault-revision";
import { App, type KeymapEventHandler, Setting, TFile, requestUrl } from "obsidian";
import { configuredImportFolder, ensureGeneratedOutputFolder } from "../vault-names";
import { notify } from "../util/notify";
import { parseGenBank } from "../plasmid/genbank";
import { plasmidFeatureCount } from "../plasmid/display-features";
import { genBankImportSummary } from "../plasmid/genbank-archive";
import {
  fetchNcbiAccessionGenBank,
  fetchAddgeneGenBankByUrl,
} from "../plasmid/ncbi";
import { planNoteTextWithActivity } from "./activity-log";
import type { ParserWorkerClient } from "../parser-worker-client";
import {
  buildWorkbenchPlasmidNote,
  canonicalizeWorkbenchPlasmidSequence,
  formatSequenceImportWarnings,
} from "../plasmid/workbench-note";
import { setButtonDisabledReason } from "./ui-utils";
import { showDisabledReason } from "./disabled-reason-line";
import { confirmCollision } from "./modal-utils";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { MolBioModal } from "./molbio-modal";
import { resolveMolBioCommandId } from "../plugin-id";
import {
  MolBioRequestCancelledError,
  MolBioRequestTimeoutError,
  raceRequestWithAbortAndTimeout,
} from "../util/abortable-request";
import {
  attemptPostCommitNavigation,
  openMolecularWorkbenchFile,
} from "./molecular-workbench-navigation";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

type SourceType = "ncbi" | "addgene";

export interface ImportAccessionOptions {
  app: App;
  fromEntry?: boolean;
  /** Called after a successful import with the newly created TFile. */
  onImported?: (file: TFile) => void | Promise<void>;
  /** Optional worker client for off-main-thread parsing. */
  parserClient?: ParserWorkerClient;
  /** Prefill the accession from a source such as a BLAST result. */
  initialAccession?: string;
  /** Optional source context from an upstream workflow, such as BLAST results. */
  sourceContext?: ImportAccessionSourceContext;
}

export interface ImportAccessionSourceContext {
  kind: "blast-hit" | "manual";
  queryName?: string;
  sourceAccession?: string;
  sourceTitle?: string;
  /**
   * A BLAST result can supply any subset of these metrics. Save the available
   * values as numeric frontmatter so the imported note identifies its source.
   */
  eValue?: number;
  percentIdentity?: number;
  bitScore?: number;
}

/**
 * A command offered in the post-import summary. Store the bare MolBio command
 * ID and resolve its plugin prefix at click time with `resolveMolBioCommandId`.
 */
export interface ImportAccessionNextAction {
  label: string;
  commandShortId: string;
  description?: string;
}

const IMPORT_ACCESSION_NEXT_ACTIONS: ReadonlyArray<ImportAccessionNextAction> = [
  {
    label: "Feature",
    commandShortId: "add-feature",
    description: "Open the Add Feature modal on the newly imported plasmid.",
  },
  {
    label: "Annotate",
    commandShortId: "auto-annotate",
    description: "Auto-annotate the new plasmid against the feature library.",
  },
  {
    label: "Run",
    commandShortId: "batch-operations",
    description: "Open the batch plasmid operations runner.",
  },
  {
    label: "Export",
    commandShortId: "export-genbank",
    description: "Round-trip the new plasmid back to a GenBank (.gb) file.",
  },
  {
    label: "Home",
    commandShortId: "open-notebook-index",
    description: "Return to the Notebook overview.",
  },
];

let activeImportAccessionModal: ImportAccessionModal | null = null;

// ────────────────────────────────────────────────────────────────────────────
// Transport — wraps Obsidian requestUrl into the httpGet interface
// ────────────────────────────────────────────────────────────────────────────

export async function obsidianHttpGet(url: string): Promise<string> {
  try {
    const res = await requestUrl({ url, method: "GET" });
    return res.text;
  } catch {
    throw new Error("Could not reach the sequence provider; check your network connection and try again, or import a downloaded GenBank file.");
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class ImportAccessionModal extends MolBioModal {
  private readonly onImported?: (file: TFile) => void | Promise<void>;
  private readonly fromEntry: boolean;
  private readonly parserClient?: ParserWorkerClient;

  private source: SourceType = "ncbi";
  private inputValue = "";
  private fetching = false;
  private submitShortcut?: KeymapEventHandler;
  private importComplete = false;
  private readonly initialAccession: string;
  private readonly sourceContext?: ImportAccessionSourceContext;
  // Closing or cancelling the modal invalidates any pending response.
  private abortController = new AbortController();
  /**
   * Logical request generation. Obsidian requestUrl cannot cancel an
   * already-started native request, so cancellation also invalidates every
   * continuation that might arrive after the modal was closed or superseded.
   */
  private fetchGeneration = 0;

  // UI refs
  private inputEl: HTMLInputElement | null = null;
  private fetchBtn: HTMLButtonElement | null = null;
  /** Cancel the pending request while keeping the accession available for a retry. */
  private cancelFetchBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private errorEl: HTMLElement | null = null;
  /**
   * Show actions for the last imported note. Editing the accession clears
   * the summary so the buttons cannot target a different note by mistake.
   */
  private summaryEl: HTMLElement | null = null;
  /**
   * The TFile created by the most recent successful import. The next-action
   * buttons re-establish canonical Workbench ownership before dispatching so
   * the follow-up always operates on the just-imported plasmid.
   */
  private lastImportedFile: TFile | null = null;

  constructor(opts: ImportAccessionOptions) {
    super(opts.app, { title: "Import from NCBI or Addgene" });
    activeImportAccessionModal?.close();
    activeImportAccessionModal = this;
    this.onImported = opts.onImported;
    this.fromEntry = opts.fromEntry === true;
    this.parserClient = opts.parserClient;
    this.initialAccession = (opts.initialAccession ?? "").trim();
    this.sourceContext = opts.sourceContext;
    if (this.initialAccession) {
      this.inputValue = this.initialAccession;
    }
  }

  onOpen(): void {
    super.onOpen();
    activeImportAccessionModal = this;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-import-accession-modal");
    if (this.fromEntry) contentEl.createEl("p", { cls: "molbio-modal-hint", text: "The new note will be linked to this entry." });

    // ── Hint ─────────────────────────────────────────────────────────────
    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-import-accession-hint",
      text: "Needs a network connection.",
    });

    // ── Source toggle ────────────────────────────────────────────────────
    const providerRow = contentEl.createDiv({ cls: "molbio-import-accession-provider-row" });
    providerRow.createSpan({ cls: "molbio-import-accession-field-label", text: "Source" });
    const toggleRow = providerRow.createDiv({
      cls: "molbio-import-accession-toggle-row",
      attr: { role: "group", "aria-label": "Import source" },
    });
    this.buildToggle(toggleRow);

    // ── Input ────────────────────────────────────────────────────────────
    const inputId = "molbio-import-accession-input";
    const errorId = "molbio-import-accession-error";
    const inputRow = contentEl.createDiv({ cls: "molbio-import-accession-field-row" });
    inputRow.createEl("label", {
      cls: "molbio-import-accession-field-label",
      text: "Record",
      attr: { for: inputId },
    });
    this.inputEl = inputRow.createEl("input", {
      cls: "molbio-import-accession-input",
      attr: {
        id: inputId,
        name: "accession-record",
        type: "text",
        placeholder: this.inputPlaceholder(),
        "aria-label": "Accession or Addgene URL",
        "aria-describedby": errorId,
        "aria-errormessage": errorId,
        "aria-invalid": "false",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    const workflow = contentEl.createDiv({ cls: "molbio-import-accession-workflow" });
    for (const [label, value] of [
      ["Format", "GenBank"],
      ["Parse", "features + sequence"],
      ["Destination", "vault note"],
    ] as const) {
      const item = workflow.createDiv({ cls: "molbio-import-accession-workflow-item" });
      item.createSpan({ cls: "molbio-import-accession-workflow-label", text: label });
      item.createSpan({ cls: "molbio-import-accession-workflow-value", text: value });
    }
    // Show the supplied accession as soon as the input appears.
    if (this.inputValue) {
      this.inputEl.value = this.inputValue;
    }
    this.inputEl.addEventListener("input", () => {
      this.inputValue = this.inputEl?.value ?? "";
      this.importComplete = false;
      this.clearError();
      // The summary panel (if present) was for the previous fetch — clearing
      // it on edit prevents the user from clicking a "Next action" that
      // would dispatch a command against a stale note path.
      this.clearSummary();
      this.updateFetchBtn();
    });
    // ── Status line ───────────────────────────────────────────────────────
    this.statusEl = contentEl.createDiv({ cls: "molbio-import-accession-status" });
    this.statusEl.hide();
    // Keep the buttons in place while the status changes during import.
    this.statusEl.addClass("molbio-import-accession-status");
    if (this.sourceContext?.kind === "blast-hit") {
      this.showStatus(
        `Prefilled from BLAST hit ${this.sourceContext.sourceAccession ?? this.initialAccession}` +
          (this.sourceContext.queryName ? ` for query ${this.sourceContext.queryName}.` : "."),
      );
    }

    // ── Error line ────────────────────────────────────────────────────────
    this.errorEl = contentEl.createDiv({
      cls: "molbio-import-accession-error",
      attr: {
        id: errorId,
        role: "alert",
        "aria-atomic": "true",
      },
    });
    this.errorEl.hide();

    // ── Post-import summary + next-action buttons ────────────────────────
    // Reveal the summary only after a successful import.
    this.summaryEl = contentEl.createDiv({
      cls: "molbio-import-summary",
      attr: { "aria-live": "polite" },
    });
    this.summaryEl.hide();

    // ── Buttons ───────────────────────────────────────────────────────────
    const session = this.captureModalSession();
    const startFetch = () => {
      if (!this.isModalSessionCurrent(session)) return;
      this.handleFetch().catch((error: unknown) => {
        if (this.isModalSessionCurrent(session)) notify.error("Import record", error);
      });
    };
    const fetchActions = new Setting(contentEl)
      .setClass("molbio-import-accession-actions")
      .addButton((btn) => btn.setButtonText("Close").onClick(() => this.close()))
      .addButton((btn) => {
        this.cancelFetchBtn = btn
          .setButtonText("Cancel")
          .onClick(() => {
            // Keep the modal open for retries. handleFetch restores the Fetch button.
            this.cancelActiveFetch();
            if (this.cancelFetchBtn) this.cancelFetchBtn.hide();
            this.showStatus("Fetch cancelled.");
            this.updateFetchBtn();
          })
          .buttonEl;
        this.cancelFetchBtn.setAttribute("aria-label", "Cancel fetch");
        this.cancelFetchBtn.hide();
      })
      .addButton((btn) => {
        this.fetchBtn = btn
          .setButtonText("Import")
          .setCta()
          .onClick(startFetch).buttonEl;
        // A prefilled accession is ready to fetch without an input event.
        const hasInitial = this.inputValue.trim().length > 0;
        setButtonDisabledReason(
          this.fetchBtn,
          !hasInitial,
          hasInitial ? "" : "Enter an accession or Addgene URL before fetching.",
          this.statusEl,
        );
      });
    if (this.fetchBtn && fetchActions.infoEl) showDisabledReason(this.fetchBtn, fetchActions.infoEl);

    // Cmd/Ctrl+Enter shortcut.
    if (this.submitShortcut) this.scope.unregister(this.submitShortcut);
    this.submitShortcut = this.scope.register(["Mod"], "Enter", () => {
      startFetch();
      return false;
    });

    // Focus the input. If we pre-filled from a handoff, also select the
    // contents so the user can immediately overtype to correct typos
    // without having to ctrl-A first.
    this.focusInitialControl(this.inputEl, {
      selectText: Boolean(this.initialAccession),
    });
  }

  open(): void {
    super.open();
    // Obsidian focuses its first control after onOpen, here the source switch:
    // typing or pasting went nowhere. Finish on the record field.
    this.inputEl?.focus({ preventScroll: true });
    // A prefilled accession is selected, so typing replaces it.
    if (this.initialAccession) this.inputEl?.select();
  }

  close(): void {
    // Escape and outside clicks also need to cancel before the exit animation.
    if (this.fetching && !this.isEmbeddedPageSurface) this.cancelActiveFetch();
    super.close();
  }

  onClose(): void {
    if (this.submitShortcut) this.scope.unregister(this.submitShortcut);
    this.submitShortcut = undefined;
    // Abort any in-flight fetch so its eventual resolution can't update
    // the (now-empty) status/error fields or Notice onto a stale modal.
    this.cancelActiveFetch();
    if (activeImportAccessionModal === this) {
      activeImportAccessionModal = null;
    }
    this.fetchBtn = null;
    this.cancelFetchBtn = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ── Source toggle ─────────────────────────────────────────────────────────

  private buildToggle(container: HTMLElement): void {
    const makeBtn = (label: string, value: SourceType) => {
      const btn = container.createEl("button", {
        cls: "molbio-import-accession-toggle-btn",
        text: label,
        attr: {
          type: "button",
          "aria-pressed": String(this.source === value),
        },
      });
      if (this.source === value) btn.addClass("is-active");
      btn.addEventListener("click", () => {
        // Source changes while a native request is still in flight would
        // otherwise let the old accession be labelled with the new source.
        // Require an explicit Cancel before changing the logical request.
        if (this.fetching) return;
        this.source = value;
        container.querySelectorAll(".molbio-import-accession-toggle-btn").forEach((b) => {
          b.removeClass("is-active");
          b.setAttribute(
            "aria-pressed",
            String(b === btn),
          );
        });
        btn.addClass("is-active");
        this.inputValue = "";
        this.importComplete = false;
        if (this.inputEl) {
          this.inputEl.value = "";
          this.inputEl.setAttribute("placeholder", this.inputPlaceholder());
          this.inputEl.focus();
        }
        this.clearError();
        this.clearStatus();
        this.clearSummary();
        this.updateFetchBtn();
      });
    };

    makeBtn("NCBI", "ncbi");
    makeBtn("Addgene", "addgene");
  }

  private inputPlaceholder(): string {
    return this.source === "ncbi"
      ? "e.g. M77789.2 or KF826563.1"
      : "https://www.addgene.org/…/<id>.gb";
  }

  // ── UI helpers ────────────────────────────────────────────────────────────

  private updateFetchBtn(): void {
    if (!this.fetchBtn) return;
    if (this.importComplete) {
      setButtonDisabledReason(
        this.fetchBtn,
        true,
        "Imported. Edit the accession or close to fetch another record.",
        this.statusEl,
      );
    } else if (this.inputValue.trim() && !this.fetching) {
      setButtonDisabledReason(this.fetchBtn, false, "", this.statusEl);
    } else {
      setButtonDisabledReason(
        this.fetchBtn,
        true,
        this.fetching
          ? "Wait for the current fetch to finish."
          : "Enter an accession or Addgene URL before fetching.",
        this.statusEl,
      );
    }
  }

  private showStatus(msg: string): void {
    if (!this.statusEl) return;
    this.statusEl.setText(msg);
    this.statusEl.style.removeProperty("display");
  }

  private clearStatus(): void {
    if (!this.statusEl) return;
    this.statusEl.hide();
    this.statusEl.setText("");
  }

  private showError(msg: string): void {
    this.inputEl?.setAttribute("aria-invalid", "true");
    if (this.errorEl) {
      // Reveal the alert before mutating its text so assistive technology
      // observes the live-region update instead of discovering pre-filled
      // content only after a display:none transition.
      this.errorEl.style.removeProperty("display");
      this.errorEl.setText(msg);
    }

    // A failed submission can resolve after the button has lost focus (for
    // example, an async NCBI validation rejection). Return focus to the
    // field that needs correction so keyboard and screen-reader users do not
    // land on BODY with no actionable context.
    if (this.inputEl?.isConnected) {
      this.inputEl.focus({ preventScroll: true });
    }
  }

  private clearError(): void {
    this.inputEl?.setAttribute("aria-invalid", "false");
    if (this.errorEl) {
      this.errorEl.hide();
      this.errorEl.setText("");
    }
  }

  /**
   * Show the imported file and its available actions using the same summary
   * layout as the FASTA and GenBank importers.
   */
  private renderPostImportSummary(
    created: TFile,
    plasmidName: string,
    plasmidLength: number,
    topology: string,
    featureCount: number,
    unrenderedCount = 0,
    multipartCount = 0,
    hasSourceMetadata = false,
  ): void {
    if (!this.summaryEl) return;
    this.summaryEl.empty();
    this.summaryEl.style.removeProperty("display");
    this.summaryEl.toggleClass("is-ready", true);
    this.summaryEl.createDiv({
      cls: "molbio-import-summary-title",
      text: `Imported ${plasmidName}`,
    });

    if (unrenderedCount) this.summaryEl.createEl("p", { text: genBankImportSummary(unrenderedCount, multipartCount) });
    if (hasSourceMetadata) this.summaryEl.createEl("p", { text: "Whole-record source retained as metadata." });
    const grid = this.summaryEl.createDiv({ cls: "molbio-import-summary-grid" });
    const featureLabel = `${featureCount} feature${featureCount === 1 ? "" : "s"}`;
    for (const item of [
      ["Plasmid", plasmidName],
      ["Topology", topology],
      ["Length", `${plasmidLength.toLocaleString()} bp`],
      ["Features", featureLabel],
      ["Path", created.path],
    ] as const) {
      const cell = grid.createDiv({ cls: "molbio-import-summary-item" });
      cell.createSpan({ cls: "molbio-import-summary-label", text: item[0] });
      cell.createSpan({
        cls: "molbio-import-summary-value",
        text: item[1],
        attr: { "data-full-text": item[1] },
      });
    }

    const next = this.summaryEl.createDiv({ cls: "molbio-import-summary-next" });
    next.createSpan({ cls: "molbio-import-summary-label", text: "Next" });
    const actionsRow = next.createDiv({ cls: "molbio-import-summary-actions" });
    for (const action of IMPORT_ACCESSION_NEXT_ACTIONS) {
      const btn = actionsRow.createEl("button", {
        text: action.label,
        cls: "molbio-pcr-handoff-btn molbio-import-next-action-btn",
        attr: {
          type: "button",
          "aria-label": action.description
            ? `${action.label} — ${action.description}`
            : action.label,
          ...(action.description ? { "aria-description": action.description, "data-full-text": action.description } : {}),
        },
      });
      btn.addEventListener("click", () => {
        this.handleDispatchOnLastImport(action).catch((error: unknown) => notify.error(action.label, error));
      });
    }
  }

  /** Hide and reset the post-import summary panel. */
  private clearSummary(): void {
    if (!this.summaryEl) return;
    this.summaryEl.hide();
    this.summaryEl.empty();
    this.lastImportedFile = null;
  }

  /**
   * Reopen the imported note's Sequence view before dispatching a command.
   * Keep the modal open if navigation fails so the user can retry.
   */
  private async handleDispatchOnLastImport(action: ImportAccessionNextAction): Promise<void> {
    const created = this.lastImportedFile;
    if (!created) return;
    const session = this.captureModalSession();
    const stillCurrent = () => this.isModalSessionCurrent(session) && this.lastImportedFile === created;
    if (!await this.navigateToImportedFile(created)) {
      if (!stillCurrent()) return;
      notify.warn(`Imported ${created.basename}.md, but "${action.label}" was not started because Molecular Workbench did not open`);
      return;
    }
    if (!stillCurrent()) return;
    this.closeNow();
    const commandsApi = (this.app as any).commands;
    const registered = commandsApi?.commands ?? {};
    const resolvedId = resolveMolBioCommandId(registered, action.commandShortId);
    const dispatched = !!commandsApi?.executeCommandById?.(resolvedId);
    if (!dispatched) {
      notify.warn(`Imported successfully, but the "${action.label}" command is unavailable.`);
    }
  }

  // ── Fetch + import ────────────────────────────────────────────────────────

  private async handleFetch(): Promise<void> {
    const id = this.inputValue.trim();
    if (!id || this.fetching || this.importComplete) return;

    // Refresh the abort controller for each new fetch — the modal may be
    // re-used across multiple Try Again attempts.
    if (this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }
    const signal = this.abortController.signal;
    const generation = ++this.fetchGeneration;

    this.fetching = true;
    if (this.inputEl) this.inputEl.disabled = true;
    this.setSourceToggleDisabled(true);
    setButtonDisabledReason(
      this.fetchBtn,
      true,
      "Wait for the current fetch to finish.",
      this.statusEl,
    );
    this.clearError();
    // Cancel is available only while a request is pending.
    if (this.cancelFetchBtn) this.cancelFetchBtn.style.removeProperty("display");

    const label = this.source === "ncbi" ? "NCBI" : "Addgene";
    this.showStatus(`Fetching from ${label}…`);

    try {
      let rawGenBank: string;
      let defaultFilename: string;

      // Allow a minute for a slow response. requestUrl accepts no AbortSignal,
      // so cancelling stops the import even if the native request continues.
      const TIMEOUT_MS = 60_000;

      if (this.source === "ncbi") {
        rawGenBank = await raceRequestWithAbortAndTimeout(
          fetchNcbiAccessionGenBank(id, { httpGet: obsidianHttpGet }),
          signal,
          TIMEOUT_MS,
          "Request timed out after 60s. Try again in a minute.",
          () => this.abortController.abort(),
        );
        defaultFilename = id.replace(/[/\\:*?"<>|]+/g, "_");
      } else {
        rawGenBank = await raceRequestWithAbortAndTimeout(
          fetchAddgeneGenBankByUrl(id, { httpGet: obsidianHttpGet }),
          signal,
          TIMEOUT_MS,
          "Request timed out after 60s. Try again in a minute.",
          () => this.abortController.abort(),
        );
        // Derive a filename from the URL's last path component.
        const urlPart = id.split("/").pop() ?? "addgene";
        defaultFilename = urlPart
          .replace(/\.gb[k]?$/i, "")
          .replace(/[/\\:*?"<>|]+/g, "_") || "addgene";
      }

      if (!this.isFetchCurrent(generation, signal)) return;
      this.showStatus("Parsing GenBank record…");

      const parseResult = this.parserClient
        ? await this.parserClient.parse("genbank", rawGenBank)
        : parseGenBank(rawGenBank);
      if (!this.isFetchCurrent(generation, signal)) return;
      if (!parseResult.ok || !parseResult.plasmid) {
        throw new Error(
          `GenBank parse failed: ${parseResult.errors.join("; ")}`,
        );
      }

      const canonicalized = canonicalizeWorkbenchPlasmidSequence(
        parseResult.plasmid,
        "GenBank sequence",
      );
      if (canonicalized.errors.length > 0) {
        throw new Error(`GenBank sequence import failed: ${canonicalized.errors.join(" ")}`);
      }

      let plasmid = canonicalized.plasmid;
      await withImportedPlasmidWrite(this.app, plasmid, async () => {
        if (!this.isFetchCurrent(generation, signal)) return;
        const safeName = plasmid.name.replace(/[\s/\\:*?"<>|]+/g, "_") || defaultFilename;
        const folder = configuredImportFolder(this.app);
        let target = `${folder ? `${folder}/` : ""}${safeName}.md`;
        await ensureGeneratedOutputFolder(this.app, folder);

        // Let the user resolve an existing note at the destination.
        const existing = this.app.vault.getAbstractFileByPath(target);
        const overwriteRevision = existing instanceof TFile
          ? computeVaultRevision(await this.app.vault.read(existing))
          : null;
        let collisionAction: "overwrite" | "rename" | "cancel" | null = null;
        if (existing) {
          if (!this.isFetchCurrent(generation, signal)) return;
          const result = await confirmCollision(this.app, target);
          if (!this.isFetchCurrent(generation, signal)) return;
          collisionAction = result.action;
          if (result.action === "cancel") {
            this.clearStatus();
            return;
          }
          if (result.action === "rename" && result.newPath) target = result.newPath;
        }

        const sourceLabel = this.importSourceLabel(id);

        const imported = await prepareImportedPlasmidIdentity(this.app, plasmid, target);
        plasmid = imported.plasmid;
        const baseBody = buildWorkbenchPlasmidNote(plasmid, {
          source: sourceLabel,
          mode: "imported",
          sequenceWarnings: canonicalized.warnings,
          importWarnings: parseResult.warnings,
          archive: parseResult.archive,
          // Keeps the record name findable in [[ link suggestions, and keeps the
          // aliases of a note this import overwrites.
          extraFrontmatter: { ...plasmidAliasFrontmatter(this.app, target, plasmid.name), ...imported.extraFrontmatter },
        });
        // Keep BLAST provenance local to this importer and out of the shared note builder.
        const featureCount = plasmidFeatureCount(plasmid);
        const seqText = plasmid.sequence
          ? ` with ${plasmid.sequence.length.toLocaleString()} bp sequence`
          : " (no sequence)";

        const body = planNoteTextWithActivity(this.injectBlastProvenanceFrontmatter(baseBody), target, {
          action: "import-accession",
          detail: `${plasmid.name} from ${sourceLabel}${this.importSourceDetailSuffix()} — ${plasmid.length.toLocaleString()} bp, ${featureCount} feature${featureCount === 1 ? "" : "s"}${seqText}`,
          metadata: { operationId: "import-accession", outputNotePath: target, resultStatus: "succeeded" },
        });
        // This is the last cancellable boundary. Once a vault write starts it
        // must be allowed to finish so a late close cannot create a half-import.
        if (!this.isFetchCurrent(generation, signal)) return;
        const created = existing && collisionAction === "overwrite"
          ? await (async () => {
              const latest = this.app.vault.getAbstractFileByPath(target);
              if (!(latest instanceof TFile) || latest !== existing || !overwriteRevision) {
                throw new Error(`Cannot overwrite "${target}" because it was removed, moved, or replaced.`);
              }
              await processEditorSafeText(this.app, latest, target, (source) => {
                if (computeVaultRevision(source) !== overwriteRevision) {
                  throw new Error(`Cannot overwrite "${target}" because it changed during import. Review the latest note and try again.`);
                }
                assertNonInventoryOutputTarget(this.app.vault, target, source);
                return body;
              });
              return latest;
            })()
          : await this.app.vault.create(target, body);

        // The import may have committed while the modal was closed. Preserve
        // the file/provenance write, but never touch stale modal UI or navigate
        // an unrelated newly-opened modal from this continuation.
        if (!this.isFetchCurrent(generation, signal)) return;

        notify.ok(`Imported "${plasmid.name}" -> ${target}${imported.notice ? `. ${imported.notice}` : ""}`);
        const warningSummary = formatSequenceImportWarnings(canonicalized.warnings);
        if (warningSummary) {
          notify.warn(warningSummary);
        }

        // Bind the next actions to this note before displaying the summary.
        // Dispatch re-establishes this exact file in Workbench first, so later
        // navigation elsewhere cannot retarget the command.
        this.lastImportedFile = created;
        this.importComplete = true;
        this.clearStatus();
        this.clearError();
        this.renderPostImportSummary(created, plasmid.name, plasmid.length, plasmid.topology, featureCount, parseResult.archive?.unrenderedCount, plasmid.multipart?.features.length, featureCount < plasmid.features.length);
        // Disable further fetch attempts so the user doesn't accidentally
        // overwrite the just-imported note by re-running the same accession.
        setButtonDisabledReason(
          this.fetchBtn,
          true,
          "Imported successfully. Edit the accession or close this modal to fetch a different record.",
          this.statusEl,
        );
        await this.navigateToImportedFile(created);
      });
    } catch (err) {
      // A timeout deliberately aborts the controller to quarantine the late
      // native response. Surface that timeout while the same modal generation
      // is still active; treating the now-aborted signal as a stale modal
      // would leave the user with no actionable retry message.
      const timedOut = err instanceof MolBioRequestTimeoutError;
      if (timedOut
        ? !this.isFetchGenerationCurrent(generation)
        : !this.isFetchCurrent(generation, signal)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.clearStatus();
      // User cancellation is a status update, separate from request failures.
      if (err instanceof MolBioRequestCancelledError) {
        this.showStatus("Fetch cancelled.");
      } else {
        this.showError(msg);
      }
    } finally {
      if (generation === this.fetchGeneration) {
        this.fetching = false;
        if (this.inputEl) this.inputEl.disabled = false;
        this.setSourceToggleDisabled(false);
        this.updateFetchBtn();
        if (this.cancelFetchBtn && this.contentEl.isConnected) {
          this.cancelFetchBtn.hide();
        }
      }
    }
  }

  /** Invalidate a request and make a retry immediately possible. */
  private cancelActiveFetch(): void {
    this.fetchGeneration += 1;
    this.abortController.abort();
    this.fetching = false;
    if (this.inputEl) this.inputEl.disabled = false;
    this.setSourceToggleDisabled(false);
  }

  private isFetchCurrent(generation: number, signal: AbortSignal): boolean {
    return this.isFetchGenerationCurrent(generation)
      && signal === this.abortController.signal
      && !signal.aborted;
  }

  private isFetchGenerationCurrent(generation: number): boolean {
    return generation === this.fetchGeneration
      && activeImportAccessionModal === this
      && this.contentEl.isConnected;
  }

  private setSourceToggleDisabled(disabled: boolean): void {
    this.contentEl
      .querySelectorAll<HTMLButtonElement>(".molbio-import-accession-toggle-btn")
      .forEach((button) => {
        button.disabled = disabled;
        button.setAttribute("aria-disabled", String(disabled));
      });
  }

  private importSourceLabel(id: string): string {
    const base = this.source === "ncbi" ? `NCBI accession ${id}` : `Addgene URL ${id}`;
    if (this.sourceContext?.kind !== "blast-hit") return base;
    const query = this.sourceContext.queryName?.trim();
    const accession = this.sourceContext.sourceAccession?.trim() || id;
    return query
      ? `${base} via BLAST hit ${accession} from query ${query}`
      : `${base} via BLAST hit ${accession}`;
  }

  private async navigateToImportedFile(created: TFile): Promise<boolean> {
    const navigation = await attemptPostCommitNavigation(() =>
      this.onImported
        ? this.onImported(created)
        : openMolecularWorkbenchFile(this.app, created, "sequence"),
    );
    if (!navigation.ok) {
      console.warn(`MolBio: imported ${created.path} but could not open Molecular Workbench`, navigation.error);
      notify.warn(`Imported ${created.basename}.md, but Molecular Workbench could not be opened automatically`);
    }
    return navigation.ok;
  }

  private importSourceDetailSuffix(): string {
    if (this.sourceContext?.kind !== "blast-hit") return "";
    const title = this.sourceContext.sourceTitle?.trim();
    return title ? ` (${title})` : "";
  }

  /**
   * Add `molbio-blast-*` frontmatter for imports from BLAST results.
   * Manual imports retain the original note body.
   *
   * Numeric values are emitted as bare YAML numbers (not quoted strings) so
   * Dataview / Bases queries can filter/sort on them numerically. E-value is
   * passed through `toExponential(3)` to keep the YAML readable (raw IEEE
   * floats like `9.99999968e-21` look like noise); bit score is rounded to
   * an integer because NCBI XML2 reports it as an integer already; %
   * identity is kept at 2 decimal places to match the % column rendering.
   *
   * String values (queryName) flow through JSON.stringify for safe YAML
   * quoting — same `yamlQuote` convention used throughout the codebase.
   */
  private injectBlastProvenanceFrontmatter(body: string): string {
    const ctx = this.sourceContext;
    if (ctx?.kind !== "blast-hit") return body;

    // Frontmatter is the first `---`-delimited block at the head of the
    // note. If it's missing for any reason we leave the body alone — the
    // workbench-note builder always emits one, so this guard is purely
    // defensive against future refactors.
    if (!body.startsWith("---\n")) return body;
    const closeIdx = body.indexOf("\n---", 4);
    if (closeIdx === -1) return body;

    const lines: string[] = ["molbio-source: blast-hit"];
    const query = ctx.queryName?.trim();
    if (query) lines.push(`molbio-blast-query: ${JSON.stringify(query)}`);
    if (typeof ctx.eValue === "number" && Number.isFinite(ctx.eValue)) {
      // Scientific notation for tiny values is the natural BLAST format and
      // also avoids long fixed-point strings (`0.00000000000000000099`).
      lines.push(`molbio-blast-evalue: ${formatBlastEvalueForYaml(ctx.eValue)}`);
    }
    if (typeof ctx.percentIdentity === "number" && Number.isFinite(ctx.percentIdentity)) {
      lines.push(`molbio-blast-identity-pct: ${ctx.percentIdentity.toFixed(2)}`);
    }
    if (typeof ctx.bitScore === "number" && Number.isFinite(ctx.bitScore)) {
      lines.push(`molbio-blast-bitscore: ${Math.round(ctx.bitScore)}`);
    }
    if (ctx.sourceAccession) {
      lines.push(`molbio-blast-subject-accession: ${JSON.stringify(ctx.sourceAccession)}`);
    }

    if (lines.length === 0) return body;

    // Insert just before the closing `---` of the frontmatter block.
    const before = body.slice(0, closeIdx);
    const after = body.slice(closeIdx);
    return `${before}\n${lines.join("\n")}${after}`;
  }
}

/**
 * Format a BLAST E-value as a YAML scalar. Zero stays `0`; very small or
 * very large values become scientific notation (`1.234e-30`); otherwise we
 * print a short fixed-point number. Keeps the frontmatter readable while
 * preserving enough precision to round-trip through Dataview math.
 */
function formatBlastEvalueForYaml(e: number): string {
  if (e === 0) return "0";
  if (!Number.isFinite(e)) return JSON.stringify(String(e));
  const abs = Math.abs(e);
  if (abs < 1e-3 || abs >= 1e6) return e.toExponential(3);
  return e.toFixed(6);
}
