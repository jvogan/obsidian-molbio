import { App } from "obsidian";
import { notify } from "../util/notify";
import { createActionButton, setButtonDisabledReason, setInlineStatus } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";

export interface ProteinNoteDetails {
  proteinName: string;
  annotation?: string;
}

export interface ProteinNoteOptionsModalOptions {
  app: App;
  defaultName: string;
  sourceSummary: string;
  proteinLength: number;
  stopSummary: string;
  onCreate: (details: ProteinNoteDetails) => void | Promise<void>;
}

export class ProteinNoteOptionsModal extends MolBioModal {
  private readonly defaultName: string;
  private readonly sourceSummary: string;
  private readonly proteinLength: number;
  private readonly stopSummary: string;
  private readonly onCreateNote: ProteinNoteOptionsModalOptions["onCreate"];
  private nameInput!: HTMLInputElement;
  private annotationInput!: HTMLTextAreaElement;
  private createBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private isSaving = false;

  constructor(opts: ProteinNoteOptionsModalOptions) {
    super(opts.app, { title: "Create protein note" });
    this.defaultName = opts.defaultName;
    this.sourceSummary = opts.sourceSummary;
    this.proteinLength = opts.proteinLength;
    this.stopSummary = opts.stopSummary;
    this.onCreateNote = opts.onCreate;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-protein-note-modal");

    contentEl.createEl("p", {
      cls: "molbio-protein-note-lede",
      text: "Name the translation and add any review notes before saving it as a linked protein note.",
    });

    const summary = contentEl.createDiv({ cls: "molbio-protein-note-summary" });
    summary.createEl("div", { text: this.sourceSummary });
    summary.createEl("div", { text: `${this.proteinLength} aa · ${this.stopSummary}` });

    const form = contentEl.createDiv({ cls: "molbio-protein-note-form" });
    const nameId = "molbio-protein-note-name-input";
    const nameLabel = form.createEl("label", {
      cls: "molbio-protein-note-field",
      attr: { for: nameId },
    });
    nameLabel.createSpan({ text: "Protein note name" });
    this.nameInput = nameLabel.createEl("input", {
      attr: {
        id: nameId,
        type: "text",
        autocomplete: "off",
        name: "molbio-protein-note-name",
      },
    }) as HTMLInputElement;
    this.nameInput.value = this.defaultName;
    this.nameInput.addEventListener("input", () => this.validate());

    const annotationId = "molbio-protein-note-annotation-input";
    const annotationLabel = form.createEl("label", {
      cls: "molbio-protein-note-field",
      attr: { for: annotationId },
    });
    annotationLabel.createSpan({ text: "Annotation or review note" });
    this.annotationInput = annotationLabel.createEl("textarea", {
      attr: {
        id: annotationId,
        name: "molbio-protein-note-annotation",
        rows: "4",
        placeholder: "Optional: construct purpose, frame concern, mutation note, assay plan…",
      },
    }) as HTMLTextAreaElement;

    this.statusEl = contentEl.createDiv({ cls: "molbio-protein-note-status" });
    this.statusEl.id = "molbio-protein-note-status";
    this.statusEl.setAttribute("role", "status");
    this.statusEl.setAttribute("aria-live", "polite");
    setInlineStatus(this.statusEl, "");
    this.nameInput.setAttribute("aria-describedby", this.statusEl.id);

    // Dedicated inline error panel (role="alert") so async failures
    // surface beside the form rather than only as a transient Notice toast.
    this.errorEl = contentEl.createDiv({ cls: "molbio-protein-note-error" });
    this.errorEl.id = "molbio-protein-note-error";
    this.errorEl.hidden = true;

    const footer = contentEl.createDiv({ cls: "molbio-protein-note-footer" });
    const cancelBtn = footer.createEl("button", {
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    // Route through createActionButton so the
    // primary CTA inherits the shared `molbio-action-btn` tokens.
    this.createBtn = createActionButton(footer, {
      text: "Create protein note",
      cta: true,
      onClick: () => void this.createNote(),
    });
    this.createBtn.type = "button";
    // aria-describedby is managed dynamically by setButtonDisabledReason inside
    // validate()/createNote() so it always points at the live status message.

    this.scope.register(["Mod"], "Enter", () => {
      void this.createNote();
      return false;
    });

    this.validate();
    this.focusInitialControl(this.nameInput, { selectText: true });
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  private validate(): boolean {
    const ok = this.nameInput.value.trim().length > 0;
    if (this.nameInput) this.nameInput.setAttribute("aria-invalid", ok ? "false" : "true");
    if (this.statusEl) {
      setInlineStatus(
        this.statusEl,
        ok ? "MolBio will create a linked protein note in the vault." : "Enter a protein note name.",
      );
    }
    // Route disabled state through setButtonDisabledReason
    // so pointer users see a tooltip and SR users get aria-describedby pointing
    // at the inline status message.
    if (this.createBtn && !this.isSaving) {
      setButtonDisabledReason(
        this.createBtn,
        !ok,
        "Enter a protein note name before creating the note.",
        this.statusEl,
      );
      this.createBtn.setAttribute("aria-disabled", String(!ok));
    }
    return ok;
  }

  private showError(message: string): void {
    if (!this.errorEl) return;
    this.errorEl.hidden = false;
    setInlineStatus(this.errorEl, message, { error: true });
  }

  private clearError(): void {
    if (!this.errorEl) return;
    this.errorEl.hidden = true;
    this.errorEl.empty();
  }

  private async createNote(): Promise<void> {
    if (this.isSaving) return;
    if (!this.validate()) return;
    this.clearError();
    this.isSaving = true;
    const session = this.captureModalSession();
    const contentEl = this.contentEl;
    const createBtn = this.createBtn;
    const statusEl = this.statusEl;
    // aria-busy on the modal contentEl + button so assistive tech
    // announces the async save. Disable the button via setButtonDisabledReason
    // with an explanatory reason so it isn't mistaken for a validation block.
    contentEl.setAttribute("aria-busy", "true");
    createBtn.setAttribute("aria-busy", "true");
    const originalLabel = createBtn.textContent ?? "Create protein note";
    createBtn.setText("Creating…");
    setButtonDisabledReason(
      createBtn,
      true,
      "Creating the protein note now…",
      statusEl,
    );
    setInlineStatus(statusEl, "Creating the protein note…");
    try {
      await this.onCreateNote({
        proteinName: this.nameInput.value.trim(),
        annotation: this.annotationInput.value.trim() || undefined,
      });
      if (this.isModalSessionCurrent(session)) this.close();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.isModalSessionCurrent(session)) this.showError(message);
      notify.error("Create protein note", err);
    } finally {
      this.isSaving = false;
      if (this.isModalSessionCurrent(session)) {
        contentEl.removeAttribute("aria-busy");
        createBtn.removeAttribute("aria-busy");
        createBtn.setText(originalLabel);
        this.validate();
      }
    }
  }
}
