import { setIcon, setTooltip, WorkspaceWindow, type Workspace, type WorkspaceLeaf } from "obsidian";

interface EmptyTabActions {
  openHome: (leaf: WorkspaceLeaf) => void;
  startSequence: () => void;
}

interface EmptyTabAction {
  button: HTMLElement;
  dispose(): void;
}

export function registerEmptyTabActions(workspace: Workspace, actions: EmptyTabActions): () => void {
  const installed = new Map<WorkspaceLeaf, { container: HTMLElement; observer: MutationObserver; controls: EmptyTabAction[] }>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const remove = (leaf: WorkspaceLeaf): void => {
    const entry = installed.get(leaf);
    if (!entry) return;
    entry.observer.disconnect();
    entry.controls.forEach((control) => control.dispose());
    installed.delete(leaf);
  };

  const sync = (): void => {
    const live = new Set<WorkspaceLeaf>();
    workspace.iterateAllLeaves((leaf) => {
      if (leaf.view.getViewType() !== "empty") return;
      if (leaf.getRoot() !== workspace.rootSplit && !(leaf.getContainer() instanceof WorkspaceWindow)) return;
      // Obsidian doesn't export EmptyView. Use its action list, scoped to the
      // empty view's own container, and leave unfamiliar layouts alone.
      const container = leaf.view.containerEl;
      live.add(leaf);
      let entry = installed.get(leaf);
      if (!entry || entry.container !== container) {
        remove(leaf);
        const observer = new MutationObserver(schedule);
        observer.observe(container, { childList: true, subtree: true, attributeFilter: ["class"] });
        entry = { container, observer, controls: [] };
        installed.set(leaf, entry);
      }
      const list = container.querySelector<HTMLElement>(".empty-state .empty-state-action-list");
      if (!list) {
        entry.controls.splice(0).forEach((control) => control.dispose());
        return;
      }
      if (!entry.controls.length) {
        entry.controls.push(
          addAction(list, "Open MolBio Home", "house", () => actions.openHome(leaf)),
          addAction(list, "Start with a sequence", "file-plus", actions.startSequence),
        );
      }
      // MolBio's entries go above the host's Close so that Close stays last.
      const close = list.querySelector<HTMLElement>(":scope > .empty-state-action.mod-close:not([data-molbio-empty-action])");
      for (let i = entry.controls.length - 1; i >= 0; i--) {
        const { button } = entry.controls[i];
        const anchor = entry.controls[i + 1]?.button ?? close;
        if (button.parentElement !== list || button.nextElementSibling !== anchor) list.insertBefore(button, anchor);
      }
    });
    for (const leaf of installed.keys()) if (!live.has(leaf)) remove(leaf);
  };

  const schedule = (): void => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      sync();
    }, 0);
  };
  // Obsidian emits layout-change after initializing the startup layout.
  const refs = [
    workspace.on("layout-change", schedule), workspace.on("active-leaf-change", schedule),
    workspace.on("window-open", schedule), workspace.on("window-close", schedule),
  ];
  schedule();
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const ref of refs) workspace.offref(ref);
    for (const leaf of installed.keys()) remove(leaf);
  };
}

function addAction(list: HTMLElement, label: string, icon: string, run: () => void): EmptyTabAction {
  // Take the host's own entry style. Obsidian before 1.15 lists plain accent
  // text links; from 1.15 it lists icon pills. A pill among text links reads
  // as a foreign control, so each version gets entries like its own.
  const native = list.querySelector<HTMLElement>(":scope > .empty-state-action:not([data-molbio-empty-action])");
  if (native && !native.classList.contains("text-icon-button")) {
    const link = list.createDiv({
      cls: "empty-state-action tappable",
      text: label,
      attr: { role: "button", tabindex: "0", "data-molbio-empty-action": "" },
    });
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      run();
    };
    link.addEventListener("click", run);
    link.addEventListener("keydown", onKey);
    return {
      button: link,
      dispose() {
        link.removeEventListener("click", run);
        link.removeEventListener("keydown", onKey);
        link.remove();
      },
    };
  }
  const button = list.createEl("button", {
    cls: "empty-state-action tappable text-icon-button mod-pill",
    attr: { type: "button", "aria-label": label, "data-molbio-empty-action": "" },
  });
  setIcon(button.createSpan({ cls: "text-button-icon", attr: { "aria-hidden": "true" } }), icon);
  button.createSpan({ cls: "text-button-label", text: label });
  setTooltip(button, label);
  button.addEventListener("click", run);
  return {
    button,
    dispose() {
      button.removeEventListener("click", run);
      button.remove();
    },
  };
}
