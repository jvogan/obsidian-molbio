import { assertNonInventoryOutputTarget } from "../inventory-stock-constraints";
import { atomicProcessVaultText } from "../util/source-frontmatter";
import { App, Setting, TFile, normalizePath, requestUrl } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { buildArticleNoteDraft, buildCrossrefWorkUrl, normalizeDoiInput, type CrossrefWorkResponse } from "../notebook-literature";
import { setButtonDisabledReason, setInlineStatus } from "./ui-utils";
import { confirmCollision } from "./modal-utils";
import {
  MolBioRequestCancelledError,
  MolBioRequestTimeoutError,
  raceRequestWithAbortAndTimeout,
} from "../util/abortable-request";
import { generatedFolder } from "../molbio-folders";
import { ensureGeneratedOutputFolder } from "../vault-names";

// Crossref is usually <2s but the public endpoint occasionally hangs under
// load; 30s is more than enough for a healthy response and short enough
// that the modal feels responsive when something is wrong.
const CROSSREF_TIMEOUT_MS = 30_000;

export class ArticleImportModal extends MolBioModal {
  private doiInput!: HTMLInputElement;
  private pdfInput!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private importButton: HTMLButtonElement | null = null;
  /**
   * Wave A1 in-flight Cancel button — hidden until a fetch is running, then
   * aborts the AbortController without closing the modal so the user can
   * adjust the DOI/PDF path and retry. Pattern mirrors msa-modal.ts:378-395
   * and orf-finder-modal.ts:109-120.
   */
  private cancelFetchBtn: HTMLButtonElement | null = null;
  // Wave-D abort plumbing — close the modal (or click Cancel) and the in-
  // flight Crossref fetch is aborted instead of completing in the
  // background.
  private abortController = new AbortController();
  /**
   * Logical import generation. requestUrl cannot cancel a native request that
   * has already started, so close/cancel also invalidates every late
   * continuation from that request.
   */
  private importGeneration = 0;
  private importInFlight = false;

  constructor(app: App) {
    super(app, { title: "Import article by DOI", size: "sm" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-article-import-modal");
    this.contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Looks up the DOI at Crossref and creates a note.",
    });

    new Setting(this.contentEl)
      .setName("DOI")
      .setDesc("A DOI or a doi.org link.")
      .addText((text) => {
        text.setPlaceholder("10.1038/example");
        this.doiInput = text.inputEl;
        text.onChange(() => {
          if (!this.importInFlight && this.statusEl?.hasClass("molbio-inline-error")) {
            setInlineStatus(
              this.statusEl,
              normalizeDoiInput(text.inputEl.value)
                ? "Ready."
                : "Enter a DOI to enable import.",
            );
          }
          this.updateButton();
        });
      });

    new Setting(this.contentEl)
      .setName("Local PDF path")
      .setDesc("Optional. A PDF path relative to this vault.")
      .addText((text) => {
        text.setPlaceholder("Papers/example.pdf");
        this.pdfInput = text.inputEl;
    });

    this.statusEl = this.contentEl.createDiv({ cls: "molbio-notebook-stats molbio-article-import-status" });
    // Wave A1 layout-shift guard: the status line collapses to zero height
    // when empty, so flipping between "Enter a DOI…" → "Fetching…" → error
    // text would jump the button row up/down. Reserve enough height for two
    // lines of status copy.
    setInlineStatus(this.statusEl, "Enter a DOI to enable import.");

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn.setButtonText("Close").onClick(() => {
          // Explicit abort makes intent clear even though onClose() also
          // aborts — keeping both means an in-flight request never sneaks
          // through if the close sequence runs synchronously.
          this.cancelActiveImport();
          this.close();
        }),
      )
      .addButton((btn) => {
        this.cancelFetchBtn = btn
          .setButtonText("Cancel")
          .onClick(() => {
            // Wave A1 in-flight Cancel — abort the Crossref fetch without
            // closing the modal. The catch path in importArticle() converts
            // the AbortError into "Import cancelled." status; the finally
            // block hides this button again. We pre-emptively hide to give
            // the user instant visual feedback rather than waiting for the
            // network unwind.
            this.cancelActiveImport();
            if (this.cancelFetchBtn) this.cancelFetchBtn.hide();
            setInlineStatus(this.statusEl, "Import cancelled.");
            this.updateButton();
          })
          .buttonEl;
        this.cancelFetchBtn.setAttribute("aria-label", "Cancel Crossref fetch");
        this.cancelFetchBtn.hide();
      })
      .addButton((btn) => {
        this.importButton = btn
          .setButtonText("Fetch and import")
          .setCta()
          .onClick(() => void this.importArticle())
          .buttonEl;
      });

    this.scope.register(["Mod"], "Enter", () => {
      void this.importArticle();
      return false;
    });
    this.updateButton();
    this.focusInitialControl(this.doiInput);
  }

  onClose(): void {
    // Abort any in-flight Crossref fetch so its eventual resolution can't
    // touch the (now-empty) status field or Notice onto a stale modal.
    this.cancelActiveImport();
    this.contentEl.empty();
    super.onClose();
  }

  private updateButton(): void {
    if (!this.importButton || !this.doiInput) return;
    const doi = normalizeDoiInput(this.doiInput.value);
    const disabled = doi.length === 0 || this.importInFlight;
    if (this.importInFlight) {
      setInlineStatus(this.statusEl, `Fetching Crossref metadata for ${doi}…`);
    } else if (disabled) {
      setInlineStatus(this.statusEl, "Enter a DOI to enable import.");
    } else if (this.statusEl.textContent === "Enter a DOI to enable import.") {
      setInlineStatus(this.statusEl, "Ready.");
    }
    setButtonDisabledReason(
      this.importButton,
      disabled,
      this.importInFlight
        ? "Import is already fetching Crossref metadata."
        : "Enter a DOI before fetching Crossref metadata.",
      this.statusEl,
    );
  }

  private async importArticle(): Promise<void> {
    if (this.importInFlight) return;
    const doi = normalizeDoiInput(this.doiInput.value);
    if (!doi) {
      setInlineStatus(this.statusEl, "Enter a DOI before fetching Crossref metadata.", { error: true });
      return;
    }

    // Refresh the abort controller for each new attempt — the modal stays
    // open after a failed fetch and the user may retry.
    if (this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }
    const signal = this.abortController.signal;
    const generation = ++this.importGeneration;
    const pdfPath = this.pdfInput.value.trim();
    // A vault path is cleaned. A path from the disk root, a drive or a link is kept as typed:
    // normalizePath would strip its leading slash or the second slash of "https://".
    const outsideVault = /^(?:[\\/]|[a-z][a-z0-9+.-]*:)/i.test(pdfPath);
    const pdfArtifactPath = pdfPath ? (outsideVault ? pdfPath : normalizePath(pdfPath)) : undefined;

    this.importInFlight = true;
    this.doiInput.disabled = true;
    this.pdfInput.disabled = true;
    setInlineStatus(this.statusEl, `Fetching Crossref metadata for ${doi}…`);
    if (this.importButton) {
      setButtonDisabledReason(this.importButton, true, "Import is already fetching Crossref metadata.", this.statusEl);
    }
    // Wave A1: reveal the in-flight Cancel so the user can abort a slow
    // Crossref response without closing the modal. Hidden again in the
    // finally branch below.
    if (this.cancelFetchBtn) this.cancelFetchBtn.style.display = "";
    try {
      const url = buildCrossrefWorkUrl(doi);

      // requestUrl() cannot cancel a native request already in flight. The
      // shared guard releases this workflow on cancel/close or deadline,
      // observes the late native result safely, and leaves the timeout
      // distinguishable from user cancellation.
      const response = await raceRequestWithAbortAndTimeout(
        requestUrl({
          url,
          method: "GET",
          headers: {
            Accept: "application/json",
          },
          // Crossref expects HTTP status to flow through even on 4xx/5xx so
          // we can render the dedicated 404/5xx messages below.
          throw: false,
        }),
        signal,
        CROSSREF_TIMEOUT_MS,
        "Crossref request timed out after 30s. Try again in a minute.",
        () => this.abortController.abort(),
      );

      if (!this.isImportCurrent(generation, signal)) return;

      // Dedicated user-facing messages for the common Crossref failure
      // modes (V-09): typo'd DOI vs. service outage.
      if (response.status === 404) {
        throw new Error("DOI not found in Crossref. Verify the identifier.");
      }
      if (response.status >= 500 && response.status < 600) {
        throw new Error("Crossref is unavailable right now. Please retry in a minute.");
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Crossref returned HTTP ${response.status}`);
      }

      const payload = parseCrossrefResponse(response.text);
      const built = buildArticleNoteDraft(payload, {
        pdfArtifactPath,
        createdAt: new Date().toISOString(),
        folder: generatedFolder(this.app, "Research"),
      });
      if (!this.isImportCurrent(generation, signal)) return;

      // Wave-D collision arbitration on the desired path. Previously this
      // modal silently auto-suffixed via findUnusedPath; that's a fine
      // default but it hides the conflict from the user, who may want to
      // overwrite a stale draft rather than accumulate "-2.md" notes.
      let path = built.suggestedPath;
      const existing = this.app.vault.getAbstractFileByPath(path);
      let collisionAction: "overwrite" | "rename" | "cancel" | null = null;
      if (existing) {
        const result = await confirmCollision(this.app, path);
        if (!this.isImportCurrent(generation, signal)) return;
        collisionAction = result.action;
        if (result.action === "cancel") {
          setInlineStatus(this.statusEl, "Import cancelled.");
          return;
        }
        if (result.action === "rename" && result.newPath) path = result.newPath;
      }

      // Commit boundary: after this guard, finish the folder + note write as
      // one local operation even if the modal closes while it is in flight.
      // That avoids leaving a newly-created folder with no corresponding
      // note merely because the native request settled late.
      if (!this.isImportCurrent(generation, signal)) return;
      await ensureGeneratedOutputFolder(this.app, generatedFolder(this.app, "Research"));
      const file = existing && collisionAction === "overwrite"
        ? await (async () => {
            await atomicProcessVaultText(this.app, existing as TFile, (source) => {
              assertNonInventoryOutputTarget(this.app.vault, path, source);
              return built.markdown;
            });
            return existing as TFile;
          })()
        : await this.app.vault.create(path, built.markdown);
      if (!this.isImportGenerationCurrent(generation)) return;
      await this.app.workspace.getLeaf(false).openFile(file);
      if (!this.isImportGenerationCurrent(generation)) return;
      notify.ok(`Created article note: ${path}`);
      this.close();
    } catch (err) {
      // Timeout aborts the controller to quarantine its late native response,
      // so it needs a generation-only check in order to remain actionable.
      const timedOut = err instanceof MolBioRequestTimeoutError;
      if (timedOut
        ? !this.isImportGenerationCurrent(generation)
        : !this.isImportCurrent(generation, signal)) return;
      const message = err instanceof Error ? err.message : String(err);
      // Wave A1: distinguish user-initiated cancellation from real failures.
      // The Cancel handler aborts the controller; the awaited race rejects
      // with "Request cancelled." — show a neutral status, not a red error.
      if (err instanceof MolBioRequestCancelledError) {
        setInlineStatus(this.statusEl, "Import cancelled.");
      } else {
        setInlineStatus(this.statusEl, `Import failed: ${message}`, { error: true });
      }
    } finally {
      if (generation !== this.importGeneration) return;
      this.importInFlight = false;
      this.doiInput.disabled = false;
      this.pdfInput.disabled = false;
      this.updateButton();
      // Wave A1: hide the in-flight Cancel button on every exit path
      // (success, validation early-return, error, or user-abort). Guarded
      // on isConnected so a torn-down DOM doesn't throw.
      if (this.cancelFetchBtn && this.contentEl.isConnected) {
        this.cancelFetchBtn.hide();
      }
    }
  }

  /** Invalidate the current request and make a retry immediately possible. */
  private cancelActiveImport(): void {
    this.importGeneration += 1;
    this.abortController.abort();
    this.importInFlight = false;
    if (this.doiInput) this.doiInput.disabled = false;
    if (this.pdfInput) this.pdfInput.disabled = false;
  }

  private isImportCurrent(generation: number, signal: AbortSignal): boolean {
    return this.isImportGenerationCurrent(generation)
      && signal === this.abortController.signal
      && !signal.aborted;
  }

  private isImportGenerationCurrent(generation: number): boolean {
    return generation === this.importGeneration && this.contentEl.isConnected;
  }
}

function parseCrossrefResponse(text: string): CrossrefWorkResponse {
  const parsed = JSON.parse(text) as CrossrefWorkResponse;
  if (!parsed || typeof parsed !== "object" || !parsed.message) {
    throw new Error("Crossref response did not include a work message");
  }
  return parsed;
}

// findUnusedPath helper removed (Z-5 consolidation): this modal now relies on
// `confirmCollision` for path-conflict UX; the previous auto-suffix helper had
// become dead code. Use ../vault-names#findUnusedVaultPath if silent suffixing
// is ever needed again.
