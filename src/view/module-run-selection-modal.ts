import { TFile, type App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { afterFirstPaint } from "./modal-utils";
import { setButtonDisabledReason } from "./ui-utils";
import { notify } from "../util/notify";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import { buildPrimer3BoulderInput } from "../plasmid/primer3";
import { computeVaultRevision } from "../vault-revision";
import { prepareStandaloneExport, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { generatedOutputName, ensureGeneratedOutputFolder } from "../vault-names";
import { acquireVaultPathLocks, vaultPathLockKey } from "../vault-write-lock";
import { getLocalModuleVaultRoot, isLocalModuleLocallyApproved, runLocalModuleCommand, type LocalModuleConfig } from "../modules/local-modules";
import { moduleResultMarkdown, parseModuleTypedResult, renderLocalBlastHits, selectedModuleSequence, type ModuleSourceRange, type ModuleTypedResult } from "../modules/module-run-results";
import { completeModuleReportOutput, fenceModuleOutput } from "../modules/module-setup-workflows";
import { PrimerDesignModal } from "./primer-design-modal";
import type { Plasmid } from "../plasmid/types";

function isModelProposalModule(config: LocalModuleConfig): boolean {
  return config.outputArtifactTypes?.includes("model-sequence-proposal") === true
    || config.reportKind === "model-sequence-proposal";
}

export class ModuleRunSelectionModal extends MolBioModal {
  private sourceRevision = "";
  private sourceRange: ModuleSourceRange | null = null;
  private plasmid: Plasmid | null = null;
  private sequence = "";
  private result: ModuleTypedResult | null = null;
  private output = "";
  private config: LocalModuleConfig | null = null;
  private saved = false;
  private previewEl!: HTMLElement;
  private actionEl!: HTMLElement;

  constructor(
    app: App,
    private readonly sourcePath: string,
    private readonly start: number,
    private readonly end: number,
    private readonly configs: LocalModuleConfig[],
    private readonly expectedRevision: string,
  ) {
    super(app, { title: "Run module on selection", size: "lg" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: `${this.sourcePath} · ${this.start}..${this.end}` });
    const select = this.contentEl.createEl("select", { attr: { "aria-label": "Module" } }) as HTMLSelectElement;
    // Live: an empty picker reads as broken, so it shows only once it has a module to pick.
    select.hidden = true;
    this.previewEl = this.contentEl.createDiv({ cls: "molbio-module-preview" });
    this.actionEl = this.contentEl.createDiv({ cls: "molbio-module-footer" });
    const cancel = this.actionEl.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    const run = this.actionEl.createEl("button", { text: "Run module", cls: "mod-cta", attr: { type: "button" } });
    setButtonDisabledReason(run, true, "Checking approved modules…", this.previewEl);
    this.previewEl.setText("Checking approved modules…");
    let available: LocalModuleConfig[] = [];
    void afterFirstPaint().then(() => {
      // Pass the vault root so approval also rejects commands that live in the vault (h-agentmod12).
      const vaultRoot = getLocalModuleVaultRoot(this.app.vault.adapter);
      const approved = this.configs.filter((config) => isLocalModuleLocallyApproved(config, { vaultRoot }));
      available = approved.filter((config) => !isModelProposalModule(config));
      for (const config of available) select.createEl("option", { value: config.id, text: config.label });
      select.hidden = available.length === 0;
      this.previewEl.setText(available.length === 0 ? "No approved local module is available." : "Select a module to run on these bases.");
      setButtonDisabledReason(run, available.length === 0, "No approved local module is available.", this.previewEl);
      if (approved.some(isModelProposalModule)) {
        this.previewEl.createEl("p", { text: "To run a sequence model, open Agent → Model review in the Molecular Workbench." });
      }
    });
    run.addEventListener("click", () => {
      const config = available.find((item) => item.id === select.value);
      if (run.disabled || !config) return;
      run.disabled = true;
      this.previewEl.setText("Reading the source note…");
      void afterFirstPaint().then(() => this.run(config, run));
    });
  }

  private async run(config: LocalModuleConfig, button: HTMLButtonElement): Promise<void> {
    try {
      const file = this.app.vault.getAbstractFileByPath(this.sourcePath);
      if (!(file instanceof TFile)) throw new Error("The source note is missing.");
      const source = await this.app.vault.read(file);
      const revision = computeVaultRevision(source);
      if (revision !== this.expectedRevision) throw new Error("The note changed; read it again before running the module.");
      const block = extractPlasmidBlockBody(source);
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok || !parsed.plasmid.sequence) throw new Error("The source note needs a valid plasmid sequence.");
      const sequence = selectedModuleSequence(parsed.plasmid, this.start, this.end);
      const range: ModuleSourceRange = {
        path: file.path, revision, start: this.start, end: this.end,
        length: parsed.plasmid.length, selectedLength: sequence.length, topology: parsed.plasmid.topology,
      };
      const identity = `${config.id} ${config.reportKind ?? ""}`.toLowerCase();
      const input = /primer3/.test(identity)
        ? buildPrimer3BoulderInput({ sequenceId: parsed.plasmid.name, template: sequence })
        : /rnafold|rna-fold/.test(identity)
          ? `>${parsed.plasmid.name} ${this.start}..${this.end}\n${sequence.replace(/T/g, "U")}\n`
          : config.inputFormat === "fasta"
            ? `>${parsed.plasmid.name}\n${sequence}\n`
            : config.inputFormat === "json"
              ? JSON.stringify({ sequence, source: range })
              : sequence;
      this.previewEl.setText("Running module…");
      const runResult = await runLocalModuleCommand(config, { text: input }, { requireLocalApproval: true, vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) });
      if (!runResult.ok) throw new Error(runResult.errors.join("; ") || "Module run failed.");
      if (computeVaultRevision(await this.app.vault.read(file)) !== revision) {
        throw new Error("The note changed; read it again before running the module.");
      }
      this.result = parseModuleTypedResult(runResult.outputText, config.id, config.reportKind, range, sequence);
      this.saved = false;
      this.sourceRange = range;
      this.sourceRevision = revision;
      this.plasmid = parsed.plasmid;
      this.sequence = sequence;
      this.config = config;
      this.output = runResult.outputText;
      this.showResult(file);
    } catch (error) {
      this.previewEl.setText(error instanceof Error ? error.message : "Module run failed.");
    } finally {
      button.disabled = false;
    }
  }

  private showResult(file: TFile): void {
    const result = this.result;
    this.previewEl.empty();
    if (result?.kind === "primer3") {
      this.previewEl.createEl("h4", { text: `${result.pairs.length} primer pair${result.pairs.length === 1 ? "" : "s"}` });
      const open = this.previewEl.createEl("button", { text: "Open primer results", attr: { type: "button" } });
      open.addEventListener("click", () => {
        const app = this.app;
        const plasmid = this.plasmid!;
        this.close();
        new PrimerDesignModal({ app, plasmid, file, modulePairs: result.pairs }).open();
      });
    } else if (result?.kind === "rnafold") {
      this.previewEl.createEl("h4", { text: `RNA structure · ${result.mfe} kcal/mol` });
      this.previewEl.createEl("p", { text: `Source range ${this.start}..${this.end}` });
      this.previewEl.createEl("pre", { text: `${result.sequence}\n${result.structure}` });
    } else if (this.output.length > 16_000 || !renderLocalBlastHits(this.previewEl, this.config!.id, this.output)) {
      this.previewEl.createEl("pre", { text: this.output.slice(0, 16_000) });
    }
    this.actionEl.querySelectorAll(".molbio-module-save-result").forEach((node) => node.remove());
    const saveButtons: HTMLButtonElement[] = [];
    for (const location of ["beside", "inside"] as const) {
      const save = this.actionEl.createEl("button", {
        cls: "molbio-module-save-result",
        text: location === "inside" ? "Save in source note" : "Save beside source note",
        attr: { type: "button" },
      });
      saveButtons.push(save);
      save.addEventListener("click", () => {
        if (this.saved || saveButtons.some((btn) => btn.disabled)) return;
        for (const btn of saveButtons) btn.disabled = true;
        save.setAttribute("aria-busy", "true");
        void afterFirstPaint().then(() => this.save(file, location).finally(() => {
          save.removeAttribute("aria-busy");
          for (const btn of saveButtons) btn.disabled = this.saved;
        }));
      });
    }
  }

  private async save(file: TFile, location: "beside" | "inside"): Promise<void> {
    if (!this.config || !this.sourceRange) return;
    const title = `${this.config.label} · ${new Date().toLocaleString()}`;
    try {
      const fullOutput = fenceModuleOutput(completeModuleReportOutput(this.output));
      const body = this.result
        ? `${moduleResultMarkdown(this.result, "")}\n\n### Module output\n\n${fullOutput}`
        : fullOutput;
      if (location === "inside") {
        await this.app.vault.process(file, (source) => {
          if (computeVaultRevision(source) !== this.sourceRevision) throw new Error("The note changed; read it again before saving.");
          return `${source.trimEnd()}\n\n## ${title}\n\nRange: ${this.start}..${this.end} · Source revision: ${this.sourceRevision}\n\n${body}\n`;
        });
        notify.createdNote(title, file.path);
        this.disableSaveActions();
        return;
      }
      const folder = file.path.split("/").slice(0, -1).join("/");
      const lease = await acquireVaultPathLocks(this.app.vault as object, [vaultPathLockKey(file.path), vaultPathLockKey(folder)]);
      try {
        if (computeVaultRevision(await this.app.vault.read(file)) !== this.sourceRevision) throw new Error("The note changed; read it again before saving.");
        const privacy = await prepareStandaloneExport(this.app, [file.path]);
        await ensureGeneratedOutputFolder(this.app, folder);
        const naming = generatedOutputName(this.app, title, { folder, fallback: "module-result" });
        const content = `${privacy.isPrivate ? "---\nprivate: true\n---\n" : ""}# ${title}\n\nSource: [[${file.path}]] · ${this.start}..${this.end} · Revision: ${this.sourceRevision}\n\n${body}\n`;
        await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [file.path] }, { path: naming.filePath, content }, {
          beforeContent: async () => {
            if (computeVaultRevision(await this.app.vault.read(file)) !== this.sourceRevision) throw new Error("The note changed; read it again before saving.");
          },
        });
        notify.createdNote(naming.displayName, naming.filePath);
        this.disableSaveActions();
      } finally {
        lease.release();
      }
    } catch (error) {
      if (error instanceof StandaloneExportCancelled) return;
      this.previewEl.createEl("p", { cls: "molbio-seq-error", text: error instanceof Error ? error.message : "Could not save result." });
    }
  }

  private disableSaveActions(): void {
    this.saved = true;
    this.actionEl.querySelectorAll<HTMLButtonElement>(".molbio-module-save-result").forEach((button) => {
      button.disabled = true;
    });
  }
}
