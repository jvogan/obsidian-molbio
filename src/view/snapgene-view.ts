/**
 * Obsidian FileView for SnapGene (.dna) binary files.
 *
 * Registered for the ".dna" extension. Reads the binary file,
 * parses it with the .dna parser, and renders a metadata preview
 * plus a "Create plasmid note" button.
 *
 * The original .dna file is never modified or deleted.
 */

import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import { FileView, type TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { notify } from "../util/notify";
import { parseSnapGeneDna } from "../plasmid/snapgene";
import { plasmidDisplayFeatures } from "../plasmid/display-features";
import { buildWorkbenchPlasmidNote } from "../plasmid/workbench-note";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { planNoteTextWithActivity } from "./activity-log";
import { computeVaultBinaryRevision, type VaultRevision } from "../vault-revision";
import { writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { configuredImportFolder, ensureGeneratedOutputFolder, removeEmptyGeneratedOutputFolders } from "../vault-names";
import { renderCodeblockError } from "../plasmid/render";
import { renderReadOnlyPlasmidMap } from "./plasmid-embed-figure";
import { importFileSizeError } from "./import-file-size";

export const VIEW_TYPE_SNAPGENE = "molbio-snapgene-view";

export class SnapGeneView extends FileView {
  private contentEl_!: HTMLElement;
  private currentFile: TFile | null = null;
  private loadToken = 0;
  private reviewedSource: { path: string; revision: VaultRevision } | null = null;
  /** The source whose note is being created, so a second click on it is ignored. */
  private converting: { file: TFile; loadToken: number } | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_SNAPGENE;
  }

  getDisplayText(): string {
    return this.currentFile?.name ?? this.file?.name ?? "SnapGene .dna";
  }

  getIcon(): string {
    return "dna";
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  override onload(): void {
    super.onload();
    this.contentEl_ = this.contentEl;
    this.contentEl_.addClass("molbio-snapgene-view");
  }

  async onLoadFile(file: TFile): Promise<void> {
    const loadToken = ++this.loadToken;
    this.currentFile = file;
    this.reviewedSource = null;
    const sourcePath = file.path;
    this.showLoading(`Reading ${file.name}…`);

    const sizeError = importFileSizeError(file.name, file.stat.size, "snapgene");
    if (sizeError) {
      this.showError(sizeError);
      return;
    }

    let buffer: ArrayBuffer;
    try {
      buffer = await this.app.vault.readBinary(file);
    } catch (err) {
      if (!this.isCurrentLoad(file, loadToken)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showError(`Failed to read "${file.name}": ${msg}`);
      return;
    }
    if (!this.isCurrentLoad(file, loadToken)) return;

    this.showLoading("Parsing SnapGene file…");
    const result = await parseSnapGeneDna(buffer, {
      defaultName: file.basename,
    });

    if (!this.isCurrentLoad(file, loadToken)) return;
    if (!result.ok) {
      this.showError(`Parse error: ${result.error}`);
      return;
    }

    this.reviewedSource = { path: sourcePath, revision: computeVaultBinaryRevision(buffer) };
    const { plasmid, warnings } = result;
    this.contentEl_.empty();

    // ── Metadata card ────────────────────────────────────────────────────────
    const card = this.contentEl_.createDiv({ cls: "molbio-snapgene-card" });

    card.createEl("h2", {
      cls: "molbio-snapgene-name",
      text: plasmid.name,
    });

    const overview = card.createDiv({ cls: "molbio-sequence-file-overview" });
    const map = overview.createDiv({ cls: "molbio-plasmid-figure-map" });

    const meta = overview.createDiv({ cls: "molbio-snapgene-meta" });

    // A whole-record `source` is record metadata, as in the Workbench.
    const features = plasmidDisplayFeatures(plasmid);
    const rows: Array<[string, string]> = [
      ["Length", `${plasmid.length.toLocaleString()} bp`],
      ["Topology", plasmid.topology],
      ["Features", `${features.length} feature${features.length === 1 ? "" : "s"}`],
      ["Sequence", plasmid.sequence ? `${plasmid.sequence.length.toLocaleString()} bp` : "none"],
    ];

    for (const [label, value] of rows) {
      const row = meta.createDiv({ cls: "molbio-snapgene-meta-row" });
      row.createEl("span", { cls: "molbio-snapgene-meta-label", text: label });
      row.createEl("span", { cls: "molbio-snapgene-meta-value", text: value });
    }

    // ── Warnings ─────────────────────────────────────────────────────────────
    if (warnings.length > 0) {
      const warnBox = card.createDiv({ cls: "molbio-snapgene-warnings" });
      const unsupported = warnings.filter((warning) => /^Unknown record type .*; skipping$/.test(warning));
      if (unsupported.length > 0) {
        warnBox.createEl("p", {
          text: `${unsupported.length} unsupported SnapGene section${unsupported.length === 1 ? " was" : "s were"} skipped.`,
        });
        const details = warnBox.createEl("details");
        details.createEl("summary", { text: "Skipped sections" });
        const diagnostics = details.createEl("ul");
        for (const warning of unsupported) diagnostics.createEl("li", { text: warning });
      }
      const otherWarnings = warnings.filter((warning) => !unsupported.includes(warning));
      if (otherWarnings.length > 0) {
        const ul = warnBox.createEl("ul");
        for (const w of otherWarnings) {
          ul.createEl("li", { text: w });
        }
      }
    }

    // ── Feature list ─────────────────────────────────────────────────────────
    if (features.length > 0) {
      const featSection = card.createDiv({ cls: "molbio-snapgene-features" });
      featSection.createEl("h3", { text: "Features" });
      const table = featSection.createEl("table", { cls: "molbio-snapgene-feat-table" });
      const thead = table.createEl("thead");
      const hr = thead.createEl("tr");
      for (const col of ["Name", "Type", "Range", "Strand"]) {
        hr.createEl("th", { text: col });
      }
      const tbody = table.createEl("tbody");
      for (const feat of features) {
        const tr = tbody.createEl("tr");
        tr.createEl("td", { text: feat.name });
        tr.createEl("td", { text: String(feat.type) });
        tr.createEl("td", {
          text: feat.start > feat.end
            ? `${feat.start}-end / 1-${feat.end}`
            : `${feat.start}-${feat.end}`,
        });
        tr.createEl("td", {
          text: feat.strand === 1 ? "+" : feat.strand === -1 ? "-" : ".",
        });
      }
    }

    // ── Convert button ────────────────────────────────────────────────────────
    const btnRow = meta.createDiv({ cls: "molbio-snapgene-btn-row" });
    const convertBtn = btnRow.createEl("button", {
      cls: "mod-cta molbio-snapgene-convert-btn",
      text: "Create plasmid note",
    });
    convertBtn.addEventListener("click", () => {
      if (convertBtn.disabled) return;
      // Shown as unavailable while the note is being made, as on the GenBank tab.
      convertBtn.disabled = true;
      void this.handleConvert(file, result.plasmid, loadToken, result.warnings).finally(() => {
        convertBtn.disabled = false;
      });
    });
    renderReadOnlyPlasmidMap(map, plasmid);
  }

  async onUnloadFile(file: TFile): Promise<void> {
    if (this.currentFile !== file && this.currentFile !== null) return;
    this.loadToken += 1;
    this.currentFile = null;
    this.reviewedSource = null;
    this.contentEl_.empty();
  }

  // ── Convert handler ────────────────────────────────────────────────────────

  private async handleConvert(
    sourceFile: TFile,
    plasmid: import("../plasmid/types").Plasmid,
    loadToken: number,
    importWarnings: string[] = [],
  ): Promise<void> {
    if (!this.isCurrentLoad(sourceFile, loadToken)) return;
    // One conversion per loaded source: a second click would meet the first's
    // note at the same path and offer to overwrite what was just created.
    if (this.converting?.file === sourceFile && this.converting.loadToken === loadToken) return;
    const run = { file: sourceFile, loadToken };
    this.converting = run;
    const safe = plasmid.name.replace(/[\s/\\:*?"<>|]+/g, "_") || sourceFile.basename;
    // Where imports go when a folder is configured, as for GenBank files;
    // otherwise the note sits beside its source.
    const importFolder = configuredImportFolder(this.app);
    const sourceFolder = sourceFile.parent?.path ?? "";
    const folder = importFolder || (sourceFolder === "/" ? "" : sourceFolder);
    const desiredPath = folder ? `${folder}/${safe}.md` : `${safe}.md`;
    const sourceChanged = new Error("Conversion source changed.");
    // Folders this conversion makes for the import folder. If no note ends up
    // there they go again, and only those: an existing folder is never touched.
    const createdFolders: string[] = [];
    const folderEntries = new Map<string, TAbstractFile | null>();

    let wroteNote = false;
    let identityNotice = "";
    try {
      const review = this.reviewedSource ?? {
        path: sourceFile.path,
        revision: computeVaultBinaryRevision(await this.app.vault.readBinary(sourceFile)),
      };
      const canWrite = async () => {
        if (!this.isCurrentLoad(sourceFile, loadToken)) return false;
        const stillAtPath = () => sourceFile.path === review.path && this.app.vault.getAbstractFileByPath(review.path) === sourceFile;
        const changed = new Error("The SnapGene file changed after preview. Reopen it and review the current file before converting.");
        if (!stillAtPath() || importFileSizeError(sourceFile.name, sourceFile.stat.size, "snapgene")) throw changed;
        const bytes = await this.app.vault.readBinary(sourceFile);
        if (!this.isCurrentLoad(sourceFile, loadToken)) return false;
        if (!stillAtPath() || computeVaultBinaryRevision(bytes) !== review.revision) throw changed;
        return true;
      };
      if (importFolder) {
        if (!await ensureGeneratedOutputFolder(this.app, importFolder, () => this.isCurrentLoad(sourceFile, loadToken), createdFolders)) {
          // The folder helper already cleaned up this interrupted creation.
          createdFolders.length = 0;
          return;
        }
        for (const path of createdFolders) folderEntries.set(path, this.app.vault.getAbstractFileByPath(path));
      }
      const target = await withImportedPlasmidWrite(this.app, plasmid, async () => {
        return await writeVaultTextWithCollisionPromptBuilt(this.app, desiredPath, async (resolvedPath) => {
          if (!this.isCurrentLoad(sourceFile, loadToken)) throw sourceChanged;
          const imported = await prepareImportedPlasmidIdentity(this.app, plasmid, resolvedPath);
          if (!this.isCurrentLoad(sourceFile, loadToken)) throw sourceChanged;
          identityNotice = imported.notice ?? "";
          const body = buildWorkbenchPlasmidNote(imported.plasmid, {
            source: `SnapGene ${sourceFile.name}`,
            mode: "imported",
            sourceNoteName: sourceFile.path,
            importWarnings,
            extraFrontmatter: { ...plasmidAliasFrontmatter(this.app, resolvedPath, plasmid.name), ...imported.extraFrontmatter },
          });
          return planNoteTextWithActivity(body, resolvedPath, {
            action: "import-snapgene",
            detail: `${review.path} → ${resolvedPath}`,
            metadata: { operationId: "import-snapgene", outputNotePath: resolvedPath, resultStatus: "succeeded" },
          });
        }, undefined, { canWrite });
      });
      if (target === null) return;
      wroteNote = true;
      if (!this.isCurrentLoad(sourceFile, loadToken)) return;
      const created = this.app.vault.getAbstractFileByPath(target);
      if (!(created instanceof TFile)) throw new Error(`Created note "${target}" could not be found.`);
      notify.ok(`Created "${target}".${identityNotice ? ` ${identityNotice}` : ""}`);
      await openCreatedPlasmidNote(this.app, created);
    } catch (err) {
      if (err === sourceChanged) return;
      notify.error("Create note", err);
    } finally {
      if (!wroteNote && createdFolders.length) {
        try {
          const owned = createdFolders.filter(path =>
            !folderEntries.has(path) || this.app.vault.getAbstractFileByPath(path) === folderEntries.get(path));
          await removeEmptyGeneratedOutputFolders(this.app, owned);
        } catch {
          // Keep the original failure or cancellation if an empty folder cannot be removed.
        }
      }
      if (this.converting === run) this.converting = null;
    }
  }

  // ── Error display ──────────────────────────────────────────────────────────

  private showError(msg: string): void {
    // Use the shared error renderer so errors in this view match the codeblock
    // error chrome (the same renderCodeblockError used by all processors).
    renderCodeblockError(this.contentEl_, "SnapGene .dna", msg);
  }

  private showLoading(msg: string): void {
    this.contentEl_.empty();
    this.contentEl_.createDiv({
      cls: "molbio-import-placeholder molbio-snapgene-loading",
      text: msg,
      attr: { role: "status", "aria-live": "polite" },
    });
  }

  private isCurrentLoad(file: TFile, loadToken: number): boolean {
    return this.loadToken === loadToken && this.currentFile === file;
  }
}
