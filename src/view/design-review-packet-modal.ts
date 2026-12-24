import { App } from "obsidian";
import { focusedView } from "../util/focused-view";
import { graphIndex } from "../molbio-graph-index";
import {
  assessReviewNote, buildReviewNote, readReviewNoteManifest, recheckReviewNote,
  ReviewNoteChangedError, reviewNoteReader, type ReviewNotePreview,
} from "../review-note";
import { MolBioModal } from "./molbio-modal";
import { writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { notify } from "../util/notify";

export class DesignReviewPacketModal extends MolBioModal {
  private preview: ReviewNotePreview | null = null;
  private previewEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private selectEl!: HTMLSelectElement;
  private createBtn!: HTMLButtonElement;
  private isCreating = false;
  private refreshGeneration = 0;
  private readonly selectedPath: string | null;
  private readonly reader;

  constructor(app: App, private readonly options: { selectedPath?: string; onCreated?: (path: string) => void | Promise<void> } = {}) {
    super(app, { title: "Design review packet", size: "lg" });
    // The Workbench persists its source path in view state. A markdown leaf
    // need not be active when its Design review action launches the command.
    const state = focusedView(app)?.getState();
    this.selectedPath = options.selectedPath ?? (typeof state?.file === "string" ? state.file : app.workspace.getActiveFile()?.path) ?? null;
    this.reader = reviewNoteReader(app, async () => {
      await graphIndex.getOrInit(app);
      const facts = await graphIndex.forceRebuild();
      if (!facts.notebookGraph || !facts.sourceNotes || facts.partialErrors?.length) throw new Error("The graph is incomplete. Refresh it before building a review.");
      return { ...facts.notebookGraph, sourceContents: new Map(facts.sourceNotes.flatMap((note) =>
        typeof note.content === "string" ? [[note.path, note.content] as const] : [])) };
    });
  }

  onOpen(): void {
    super.onOpen();
    this.modalEl.addClass("molbio-dtb-modal-host");
    this.contentEl.empty();
    this.contentEl.addClass("molbio-dtb-modal");
    this.preview = null;
    const shell = this.contentEl.createDiv({ cls: "molbio-dtb-shell" });
    const form = shell.createDiv({ cls: "molbio-dtb-form" });
    form.createEl("p", { text: "Review the selected construct with its linked primers, materials and results. Sequence identity and IDs are read from the records." });
    const id = "molbio-review-source";
    form.createEl("label", { text: "Construct or saved review", attr: { for: id } });
    this.selectEl = form.createEl("select", { attr: { id, name: id, "aria-label": "Construct or saved review" } });
    if (this.selectedPath) this.selectEl.createEl("option", { text: this.selectedPath, value: this.selectedPath });
    this.selectEl.addEventListener("change", () => void this.refreshPreview());
    this.statusEl = form.createEl("p", { attr: { role: "status", "aria-live": "polite" } });
    this.previewEl = shell.createDiv({ cls: "molbio-dtb-preview", attr: {
      role: "region", "aria-label": "Design review packet preview", "aria-live": "polite", "aria-atomic": "false",
    } });
    const footer = this.contentEl.createDiv({ cls: "molbio-dtb-footer" });
    footer.createEl("button", { text: "Close", attr: { type: "button" } }).addEventListener("click", () => this.close());
    footer.createEl("button", { text: "Refresh preview", attr: { type: "button" } }).addEventListener("click", () => void this.refreshPreview());
    this.createBtn = footer.createEl("button", { text: "Create packet note", cls: "mod-cta", attr: { type: "button" } });
    this.createBtn.disabled = true;
    this.createBtn.addEventListener("click", () => void this.createPacketNote());
    this.scope.register(["Mod"], "Enter", (event) => { event.preventDefault(); void this.createPacketNote(); });
    void this.refreshPreview(true);
  }

  private showPreview(preview: ReviewNotePreview): void {
    this.preview = preview;
    this.previewEl.empty();
    this.previewEl.createEl("h3", { text: `Create: ${preview.path}` });
    // This is the exact Markdown passed to the writer, including all hashes
    // and provenance. textContent prevents record titles becoming live HTML.
    this.previewEl.createEl("pre").createEl("code", { text: preview.content });
    this.createBtn.disabled = false;
  }

  private async refreshPreview(loadChoices = false): Promise<void> {
    if (this.isCreating) return;
    const generation = ++this.refreshGeneration;
    const session = this.captureModalSession();
    const current = () => this.isModalSessionCurrent(session) && generation === this.refreshGeneration;
    this.preview = null;
    this.createBtn.disabled = true;
    this.statusEl.setText("Reading current source records…");
    try {
      if (loadChoices) {
        const graph = await this.reader.graph();
        if (!current()) return;
        for (const node of graph.nodes) {
          if (node.missing || node.referencedOnly || !/construct|plasmid/.test(node.role) || node.path === this.selectedPath) continue;
          this.selectEl.createEl("option", { text: node.path, value: node.path });
        }
      }
      const selected = this.selectEl.value;
      if (!selected) throw new Error("Select a construct in Workbench or Notebook first.");
      const source = await this.reader.read(selected);
      if (!current()) return;
      if (source === null) throw new Error(`Source missing: ${selected}`);
      const saved = readReviewNoteManifest(source);
      if (saved) {
        const checks = await assessReviewNote(this.reader, saved);
        if (!current()) return;
        this.previewEl.empty();
        this.previewEl.createEl("h3", { text: `Saved review: ${selected}` });
        this.previewEl.createEl("p", { text: `Reviewed ${saved.createdAt}. Current checks below; the saved note is unchanged.` });
        for (const check of checks) {
          const row = this.previewEl.createDiv({ cls: "molbio-dtb-gate" });
          const link = row.createEl("button", { text: check.path, attr: { type: "button" } });
          link.addEventListener("click", () => void this.app.workspace.openLinkText(check.path, "", true));
          row.createEl("p", { text: `Record ${check.recordState}${check.resultLabel ? ` · ${check.resultLabel} · ${check.sinceReviewLabel}` : ""}` });
        }
        this.statusEl.setText("Current source checks. Changed, missing and unknown sources require review.");
        return;
      }
      const preview = await buildReviewNote(this.reader, selected);
      if (!current()) return;
      this.showPreview(preview);
      const revisions = preview.manifest.records.length;
      this.statusEl.setText(`${revisions} exact source revision${revisions === 1 ? "" : "s"}. Sources are checked again before writing.`);
    } catch (error) {
      if (!current()) return;
      this.previewEl.empty();
      this.statusEl.setText(error instanceof Error ? error.message : String(error));
    }
  }

  private async createPacketNote(): Promise<void> {
    if (this.isCreating || !this.preview) return;
    const preview = this.preview;
    const session = this.captureModalSession();
    this.isCreating = true;
    this.createBtn.disabled = true;
    this.selectEl.disabled = true;
    try {
      const writtenPath = await writeVaultTextWithCollisionPromptBuilt(this.app, preview.path, async () => {
        if (!this.isModalSessionCurrent(session)) throw new Error("Review preview closed. Reopen it before creating a note.");
        const content = await recheckReviewNote(this.reader, preview);
        if (!this.isModalSessionCurrent(session)) throw new Error("Review preview closed. Reopen it before creating a note.");
        return content;
      });
      if (!writtenPath) return;
      // A failed Notebook refresh must not present an already-created note
      // as a failed write and invite the user to create it again.
      try { await this.options.onCreated?.(writtenPath); }
      catch (error) {
        if (this.isModalSessionCurrent(session)) notify.error("Refresh Notebook after creating review", error);
      }
      if (!this.isModalSessionCurrent(session)) return;
      notify.createdNote("Review", writtenPath);
      this.close();
    } catch (error) {
      if (!this.isModalSessionCurrent(session)) return;
      if (error instanceof ReviewNoteChangedError) {
        this.showPreview(error.preview);
        this.statusEl.setText(error.message);
        this.announce(error.message);
      } else {
        this.preview = null;
        this.statusEl.setText(`${error instanceof Error ? error.message : String(error)} Refresh preview before trying again.`);
      }
    } finally {
      this.isCreating = false;
      if (this.isModalSessionCurrent(session)) {
        this.createBtn.disabled = !this.preview;
        this.selectEl.disabled = false;
      }
    }
  }

}
