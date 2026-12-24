import { type App, setIcon, TFile } from "obsidian";
import {
  SAMPLE_CLONING_FILENAME, SAMPLE_DIGEST_FILENAME, SAMPLE_ENTRY_FILENAME, SAMPLE_EXAMPLE_FILENAMES,
  SAMPLE_INVENTORY_FILENAME, SAMPLE_MSA_FILENAME, SAMPLE_PET28A_FILENAME, SAMPLE_PROJECT_FILENAME,
} from "../sample-notebook-notes";
import { formatError, notify } from "../util/notify";
import { renderModalFooter } from "./modal-footer-actions";
import { MolBioModal } from "./molbio-modal";
import { openMolBioNote } from "./molbio-note-navigation";
import { openMolecularWorkbenchFile, openReceiptFile } from "./molecular-workbench-navigation";
import { requestMsaAlignmentTab } from "./msa-result-overview";
import { findSampleWorkspace, PlasmidView } from "./plasmid-view";

const groups = [
  {
    heading: "Notebook",
    items: [
      { id: "project", name: "Sample project", icon: "folder-open", file: SAMPLE_PROJECT_FILENAME, detail: "Start with the project overview and linked notes." },
      { id: "entry", name: "Notebook entry", icon: "notebook-pen", file: SAMPLE_ENTRY_FILENAME, detail: "See a project entry with a linked report." },
      { id: "inventory", name: "Sample inventory", icon: "boxes", file: SAMPLE_INVENTORY_FILENAME, detail: "View examples without registering stock." },
    ],
  },
  {
    heading: "Maps and results",
    items: [
      { id: "scheme", name: "Cloning scheme", icon: "layout-dashboard", file: SAMPLE_CLONING_FILENAME, detail: "Open the overview in Obsidian Canvas." },
      { id: "msa", name: "Multiple sequence alignment (MSA)", icon: "align-start-horizontal", file: SAMPLE_MSA_FILENAME, detail: "View a saved alignment of three sequences." },
      { id: "map", name: "pUC19 map", icon: "circle-dot", file: null, detail: "Open the circular map." },
      { id: "report", name: "Digest report", icon: "file-chart-column", file: SAMPLE_DIGEST_FILENAME, detail: "See the report linked from the notebook entry." },
      { id: "pet28a", name: "pET28a expression vector", icon: "dna", file: SAMPLE_PET28A_FILENAME, detail: "Open the sequence with its features and cloning sites." },
    ],
  },
] as const;

type Example = typeof groups[number]["items"][number];
type Workspace = NonNullable<Awaited<ReturnType<typeof findSampleWorkspace>>>;
type Action = { kind: "retry" } | { kind: "install"; folder: string } | { kind: "open"; example: Example; file: TFile; path: string; newTab: boolean };

function sampleFile(app: App, workspace: Workspace, name: Example["file"]): TFile | null {
  // A legacy reference may live at the vault root, separate from the numbered examples.
  const path = name === null ? workspace.reference?.path : `${workspace.folder}/${name}`;
  if (!path) return null;
  const file = app.vault.getAbstractFileByPath(path);
  if (name === null && file !== workspace.reference) return null;
  return file instanceof TFile && file.path === path ? file : null;
}

/** The inventory example is a standalone note. Only the guide's install button adds files. */
export async function openSampleInventory(app: App): Promise<void> {
  try {
    const workspace = await findSampleWorkspace(app);
    const file = workspace && sampleFile(app, workspace, SAMPLE_INVENTORY_FILENAME);
    if (file) {
      await openMolBioNote(app, file);
      return;
    }
  } catch (error) {
    notify.error("Open sample inventory", error);
  }
  new SampleGuideModal(app, "inventory").open();
}

export class SampleGuideModal extends MolBioModal {
  private readonly target?: "inventory";

  constructor(app: App, target?: "inventory") {
    super(app, { title: "Explore samples", size: "md" });
    this.target = target;
    this.modalEl.addClass("molbio-sample-guide");
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.createDiv({ text: "Looking for samples…", attr: { role: "status" } });
    void this.refresh();
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  private async refresh(action?: Action): Promise<void> {
    const session = this.captureModalSession();
    const body = this.contentEl;
    body.setAttribute("aria-busy", "true");
    body.querySelectorAll("button").forEach(button => { button.disabled = true; });
    let message = "";
    let workspace: Workspace | null;
    try {
      // Recheck the target after a possible rename, edit, or sync while the guide was open.
      workspace = await findSampleWorkspace(this.app);
      if (!this.isModalSessionCurrent(session)) return;
      if (action?.kind === "open" && workspace) {
        const { example, file, path } = action;
        if (file.path === path && sampleFile(this.app, workspace, example.file) === file) {
          await this.openExample(example, file, action.newTab);
          return;
        }
        message = "The sample files changed. Choose an example from the updated list.";
      } else if (action?.kind === "install" && workspace && !workspace.complete) {
        if (workspace.folder !== action.folder) {
          message = "The sample folder changed. Check the new location before installing.";
        } else {
          this.announce("Installing samples…");
          try {
            if (!await PlasmidView.installSampleFiles(this.app)) message = "Could not install the sample files.";
          } catch (error) {
            message = `Could not finish installing samples. ${formatError(error)}`;
          }
          if (!this.isModalSessionCurrent(session)) return;
          // Even an interrupted install can have added files that are now ready to open.
          workspace = await findSampleWorkspace(this.app);
          if (workspace && !workspace.complete && !message) message = "Some files are still missing. Check the sample folder for conflicts.";
        }
      }
      if (!workspace) message = "Both sample folders are inside export packages. MolBio can’t install samples there.";
    } catch (error) {
      workspace = null;
      message = `Could not check the sample folder. ${formatError(error)}`;
    }
    if (!this.isModalSessionCurrent(session)) return;
    body.empty();
    body.removeAttribute("aria-busy");
    if (message) body.createDiv({ cls: "molbio-sample-guide-warning", text: message, attr: { role: "alert" } });
    if (workspace) {
      this.renderExamples(workspace, action?.kind === "install" && !message);
    } else {
      const retry = body.createEl("button", { cls: "molbio-action-btn", text: "Try again", type: "button" });
      retry.addEventListener("click", () => { void this.refresh({ kind: "retry" }); });
    }
    const preferred = this.target ? `[data-sample="${this.target}"] button` : "button";
    if (action) {
      this.focusWorkflowTransition(body, [preferred, "button"]);
    } else {
      renderModalFooter(body, this, {});
      this.focusInitialControl(body.querySelector<HTMLButtonElement>(preferred) ?? body.querySelector("button"));
    }
  }

  private async openExample(example: Example, file: TFile, newTab: boolean): Promise<void> {
    this.closeNow();
    try {
      if (example.id === "map") await openMolecularWorkbenchFile(this.app, file, "map");
      else if (example.id === "pet28a") await openMolecularWorkbenchFile(this.app, file, "sequence");
      else if (example.id === "msa") await requestMsaAlignmentTab(file);
      else if (example.id === "scheme" && newTab) await this.app.workspace.getLeaf("tab").openFile(file);
      else if (example.id === "scheme") await openReceiptFile(this.app, file, this.contentEl.ownerDocument);
      else await openMolBioNote(this.app, file);
    } catch (error) {
      notify.error(`Open ${example.name}`, error);
    }
  }

  private renderExamples(workspace: Workspace, justInstalled: boolean): void {
    const { folder, complete } = workspace;
    const hasSamples = !!workspace.reference || SAMPLE_EXAMPLE_FILENAMES.some(name =>
      this.app.vault.getAbstractFileByPath(`${folder}/${name}`) instanceof TFile);
    const header = this.contentEl.createDiv({ cls: "molbio-sample-guide-location" });
    const info = header.createDiv();
    const path = info.createDiv({ cls: "molbio-sample-guide-folder" });
    setIcon(path.createSpan({ attr: { "aria-hidden": "true" } }), "folder");
    path.createSpan({ text: folder });
    if (complete && justInstalled) {
      const success = info.createDiv({ cls: "molbio-sample-guide-success" });
      setIcon(success.createSpan({ attr: { "aria-hidden": "true" } }), "circle-check");
      const text = this.target ? "Samples installed. Open Sample inventory below." : "Samples installed. Choose an example to open.";
      success.createSpan({ text });
      this.announce(text);
    } else if (!complete) {
      const hint = this.target ? "Install samples to open the sample inventory."
        : hasSamples ? "Add missing samples to complete this set." : "Install samples to open the examples below.";
      info.createDiv({ cls: "molbio-sample-guide-detail", text: `${hint} Existing files stay unchanged.` });
      const install = header.createEl("button", {
        cls: "molbio-action-btn mod-cta", type: "button",
        text: hasSamples ? "Add missing samples" : "Install samples",
      });
      install.addEventListener("click", () => {
        install.setText("Installing…");
        void this.refresh({ kind: "install", folder });
      });
    }

    for (const group of groups) {
      this.contentEl.createEl("h3", { cls: "molbio-sample-guide-heading", text: group.heading });
      const list = this.contentEl.createEl("ul", { cls: "molbio-sample-guide-list" });
      for (const example of group.items) {
        const file = sampleFile(this.app, workspace, example.file);
        const row = list.createEl("li", { attr: { "data-sample": example.id, "data-sample-ready": String(!!file) } });
        setIcon(row.createSpan({ cls: "molbio-sample-guide-icon", attr: { "aria-hidden": "true" } }), example.icon);
        const label = row.createDiv();
        label.createDiv({ cls: "molbio-sample-guide-name", text: example.name });
        label.createDiv({ cls: "molbio-sample-guide-detail", text: example.detail });
        if (file) {
          const path = file.path;
          const open = row.createEl("button", {
            type: "button", text: "Open", cls: "molbio-action-btn",
            attr: { "aria-label": `Open ${example.name}`, title: path },
          });
          open.addEventListener("click", event => {
            void this.refresh({ kind: "open", example, file, path, newTab: event.metaKey || event.ctrlKey });
          });
        } else if (hasSamples) {
          row.createSpan({ cls: "molbio-sample-guide-detail", text: "Missing" });
        }
      }
    }
  }
}
