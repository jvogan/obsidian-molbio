import { MarkdownView, type App, type Plugin } from "obsidian";
import { MolecularWorkbenchView, VIEW_TYPE_MOLECULAR_WORKBENCH } from "./molecular-workbench-view";
import { notify } from "../util/notify";

interface NotebookEntryCommandHost extends Pick<Plugin, "app" | "addCommand"> {
  lazyOpen<T>(module: Promise<T>, name: string): Promise<T | null>;
}

export function registerNotebookEntryCommand(host: NotebookEntryCommandHost): void {
  host.addCommand({
    id: "new-notebook-entry",
    name: "New: Notebook entry…",
    callback: async () => {
      const workspace = host.app.workspace;
      const context = workspace.getActiveViewOfType(MolecularWorkbenchView)?.getCurrentFile()
        ?? workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
      const plasmidCandidates = workspace.getLeavesOfType(VIEW_TYPE_MOLECULAR_WORKBENCH)
        .flatMap((leaf) => leaf.view instanceof MolecularWorkbenchView ? [leaf.view.getCurrentFile()] : []);
      const module = await host.lazyOpen(import("./notebook-entry-modal"), "Notebook entry");
      if (module) new module.NotebookEntryModal(host.app, undefined, undefined, { context, plasmidCandidates }).open();
    },
  });
}

export async function openNotebookEntryFromHome(app: App): Promise<void> {
  try {
    const { NotebookEntryModal } = await import("./notebook-entry-modal");
    new NotebookEntryModal(app, undefined, undefined, { context: null }).open();
  } catch (error) {
    notify.error("Open notebook entry", error);
  }
}
