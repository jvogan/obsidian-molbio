import type { App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { applyNoteReferenceMigration, previewNoteReferenceMigration,
  type NoteReferenceMigrationPreview } from "../note-reference-migration";

/** The command opens a read-only preview; Apply writes the displayed resulting notes. */
export class NoteReferenceMigrationModal extends MolBioModal {
  private preview: NoteReferenceMigrationPreview | null = null;
  private busy = false;
  constructor(app: App) { super(app, { title: "Update note references to links", size: "lg" }); }
  onOpen(): void { super.onOpen(); void this.refresh(); }
  private async refresh(): Promise<void> {
    const session = this.captureModalSession();
    this.preview = null;
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "Reading note references…" });
    try {
      const preview = await previewNoteReferenceMigration(this.app);
      if (!this.isModalSessionCurrent(session)) return;
      this.preview = preview;
      this.render();
    } catch (error) { if (this.isModalSessionCurrent(session)) this.showError(error); }
  }
  private showError(error: unknown): void {
    this.contentEl.createEl("p", { text: error instanceof Error ? error.message : "Could not update references; refresh and review again.", attr: { role: "alert" } });
  }
  private render(): void {
    this.contentEl.empty();
    if (!this.preview) return;
    this.contentEl.createEl("p", { text: "Review each replacement before applying. Unresolved values need manual repair." });
    const table = this.contentEl.createEl("table", { cls: "molbio-team-memory-table" });
    const head = table.createEl("thead").createEl("tr");
    for (const label of ["Note", "Field", "Old value", "New value"]) head.createEl("th", { text: label, attr: { scope: "col" } });
    const body = table.createEl("tbody");
    for (const note of this.preview.notes) for (const change of note.changes) {
      const row = body.createEl("tr");
      for (const value of [note.path, change.field, change.oldValue, change.newValue]) row.createEl("td", { text: value });
    }
    for (const note of this.preview.notes) {
      const details = this.contentEl.createEl("details");
      details.createEl("summary", { text: `${note.path} · Review complete note and Activity` });
      details.createEl("h4", { text: "Before" });
      details.createEl("pre").createEl("code", { text: note.source });
      details.createEl("h4", { text: "After" });
      details.createEl("pre").createEl("code", { text: note.result });
    }
    if (!this.preview.notes.length) this.contentEl.createEl("p", { text: "No references to update." });
    if (this.preview.issues.length) {
      this.contentEl.createEl("h3", { text: "Repair manually" });
      const list = this.contentEl.createEl("ul");
      for (const issue of this.preview.issues) list.createEl("li", { text: `${issue.path} · ${issue.field}: ${issue.value} (${issue.reason})` });
    }
    const footer = this.contentEl.createDiv({ cls: "modal-button-container" });
    footer.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    const refresh = footer.createEl("button", { text: "Refresh preview" });
    refresh.disabled = this.busy;
    refresh.addEventListener("click", () => void this.refresh());
    const apply = footer.createEl("button", { text: "Apply", cls: "mod-cta" });
    apply.disabled = this.busy || !this.preview.notes.length;
    apply.addEventListener("click", () => void this.apply());
  }
  private async apply(): Promise<void> {
    if (this.busy || !this.preview?.notes.length) return;
    const reviewed = this.preview;
    const session = this.captureModalSession();
    this.busy = true;
    this.render();
    try {
      const count = await applyNoteReferenceMigration(this.app, reviewed.notes);
      if (!this.isModalSessionCurrent(session)) return;
      this.preview = null;
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: `Updated ${count} note ${count === 1 ? "reference" : "references"} and recorded Activity.`, attr: { role: "status" } });
      this.contentEl.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    } catch (error) {
      if (this.isModalSessionCurrent(session)) { this.preview = null; this.contentEl.empty(); this.showError(error);
        this.contentEl.createEl("button", { text: "Refresh preview" }).addEventListener("click", () => void this.refresh()); }
    } finally { this.busy = false; }
  }
}
