/**
 * Persistent, page-scale library surfaces.
 *
 * These ItemViews intentionally reuse the existing modal controllers through
 * MolBioModal.mountAsPage(). That keeps filtering, table semantics, selection,
 * validation, and writes on one code path while moving the default browsing
 * experience out of a blocking dialog.
 */
import { ItemView, WorkspaceLeaf, type ViewStateResult } from "obsidian";
import type { MolBioModal } from "./molbio-modal";
import type { PlasmidLibraryModal } from "./library-modal";
import type { InventoryModal, InventoryModalPlugin } from "./inventory-modal";
import type { NotebookBrowseTarget, NotebookIndexModal } from "./notebook-index-modal";

export const VIEW_TYPE_PLASMID_LIBRARY = "molbio-plasmid-library-view";
export const VIEW_TYPE_INVENTORY = "molbio-inventory-view";
export const VIEW_TYPE_NOTEBOOK_HOME = "molbio-notebook-home-view";

export type NotebookPageTarget = NotebookBrowseTarget | { tab: "reports" };

abstract class ModalBackedPageView<TController extends MolBioModal> extends ItemView {
  protected controller: TController | null = null;
  private controllerScopeActive = false;
  /** Fences lazy imports/controller mounts that resolve after this leaf closes. */
  private lifecycleGeneration = 0;

  protected abstract createController(): Promise<TController>;

  override async onOpen(): Promise<void> {
    const generation = ++this.lifecycleGeneration;
    this.contentEl.empty();
    this.contentEl.addClasses(["molbio-page-view", `molbio-page-view--${this.getViewType()}`]);
    const host = this.contentEl.createDiv({
      cls: "molbio-page-view-host",
      attr: {
        "data-molbio-page-view": this.getViewType(),
      },
    });
    try {
      const controller = await this.createController();
      if (generation !== this.lifecycleGeneration) return;
      this.controller = controller;
      await controller.mountAsPage(host);
      if (generation !== this.lifecycleGeneration || this.controller !== controller) {
        await controller.unmountFromPage();
        return;
      }
      this.registerEvent(
        this.app.workspace.on("active-leaf-change", (leaf) => {
          this.syncControllerScope(leaf === this.leaf);
        }),
      );
      this.syncControllerScope(this.app.workspace.getActiveViewOfType(ModalBackedPageView) === this);
    } catch (error) {
      if (generation !== this.lifecycleGeneration) return;
      this.syncControllerScope(false);
      const controller = this.controller;
      this.controller = null;
      try {
        await controller?.unmountFromPage();
      } catch {
        // Preserve the original mount failure in the reader-facing error.
      }
      host.empty();
      const failure = host.createDiv({ cls: "molbio-page-view-error" });
      failure.createEl("h2", { text: `Could not open ${this.getDisplayText()}` });
      failure.createEl("p", {
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }

  override async onClose(): Promise<void> {
    this.lifecycleGeneration += 1;
    this.syncControllerScope(false);
    const controller = this.controller;
    this.controller = null;
    await controller?.unmountFromPage();
    this.contentEl.empty();
  }

  /**
   * Modal controllers register their keyboard commands on a Scope. Keep that
   * scope active only while this page owns the active leaf; hidden tabs must
   * never intercept Escape or Mod+Enter.
   */
  private syncControllerScope(shouldBeActive: boolean): void {
    const controller = this.controller;
    const next = shouldBeActive && controller !== null;
    if (next === this.controllerScopeActive) return;
    this.controllerScopeActive = next;
    if (next && controller) {
      this.app.keymap.pushScope(controller.scope);
    } else if (controller) {
      this.app.keymap.popScope(controller.scope);
    }
    this.onPageActiveChange(next);
  }

  protected onPageActiveChange(_active: boolean): void {}
}

export class PlasmidLibraryView extends ModalBackedPageView<PlasmidLibraryModal> {
  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_PLASMID_LIBRARY;
  }

  getDisplayText(): string {
    return "Plasmid library";
  }

  getIcon(): string {
    return "library-big";
  }

  protected async createController(): Promise<PlasmidLibraryModal> {
    const { PlasmidLibraryModal } = await import("./library-modal");
    return new PlasmidLibraryModal(this.app);
  }
}

export class InventoryView extends ModalBackedPageView<InventoryModal> {
  /** A plasmid scope requested before the controller finished mounting. */
  private pendingPlasmidPath: string | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly inventoryPlugin: InventoryModalPlugin | null,
  ) {
    super(leaf);
  }

  /**
   * Show one plasmid's stocks, clearing any restored filters. Works on a new
   * leaf (applied once the controller mounts) and on an open Inventory page.
   */
  showPlasmidStocks(plasmidPath: string): void {
    if (this.controller) {
      this.pendingPlasmidPath = null;
      this.controller.showPlasmidStocks(plasmidPath);
    } else {
      this.pendingPlasmidPath = plasmidPath;
    }
  }

  /** A Use or Update requested before the controller finished mounting. */
  private pendingStock: ["useStock" | "updateStock", string, string | undefined] | null = null;

  /** Open the Use dialog for one stock (the freezer map's and note card's Use). */
  useStock(path: string, expectedId?: string): void { this.stock("useStock", path, expectedId); }

  /** Open the Update form for one stock (the note card's Update). */
  updateStock(path: string, expectedId?: string): void { this.stock("updateStock", path, expectedId); }

  private stock(action: "useStock" | "updateStock", path: string, expectedId?: string): void {
    if (this.controller) void this.controller[action](path, expectedId);
    else this.pendingStock = [action, path, expectedId];
  }

  override async onOpen(): Promise<void> {
    await super.onOpen();
    const pending = this.pendingPlasmidPath;
    this.pendingPlasmidPath = null;
    if (pending) this.controller?.showPlasmidStocks(pending);
    const stock = this.pendingStock;
    this.pendingStock = null;
    if (stock) void this.controller?.[stock[0]](stock[1], stock[2]);
  }

  getViewType(): string {
    return VIEW_TYPE_INVENTORY;
  }

  getDisplayText(): string {
    return "Inventory";
  }

  getIcon(): string {
    return "database";
  }

  protected async createController(): Promise<InventoryModal> {
    const [inventoryModule, inventoryBootstrap] = await Promise.all([
      import("./inventory-modal"),
      import("./inventory-modal-bootstrap"),
    ]);
    const { InventoryModal } = inventoryModule;
    const { collectInventoryIndex } = inventoryBootstrap;
    return new InventoryModal(
      this.app,
      collectInventoryIndex(this.app),
      this.inventoryPlugin,
    );
  }
}

export class NotebookHomeView extends ModalBackedPageView<NotebookIndexModal> {
  private selectedTab: string | null = null;
  private pendingBrowse: NotebookBrowseTarget | null = null;

  getSelectedNoteFile() {
    return this.controller?.getSelectedNoteFile() ?? null;
  }

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_NOTEBOOK_HOME;
  }

  getDisplayText(): string {
    return "MolBio Notebook";
  }

  getIcon(): string {
    return "notebook-tabs";
  }

  showTab(tab: string): void {
    this.selectedTab = tab;
    this.pendingBrowse = null;
    this.controller?.showTab(tab);
  }

  showTarget(target: NotebookPageTarget): void {
    if (target.tab === "reports") {
      this.showTab(target.tab);
      return;
    }
    this.selectedTab = target.tab;
    this.pendingBrowse = this.controller ? null : target;
    this.controller?.showBrowseTab(target);
  }

  override getState(): Record<string, unknown> {
    return { ...super.getState(), tab: this.controller?.getTab() ?? this.selectedTab };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const tab = state && typeof state === "object" && "tab" in state ? state.tab : null;
    if (typeof tab === "string") this.showTab(tab);
  }

  override async onOpen(): Promise<void> {
    await super.onOpen();
    if (!this.controller) return;
    if (!this.controller.hasBoundNoteIndex()) {
      const refresh = (file: { path: string }, oldPath?: string): void => {
        this.controller?.scheduleVaultRefresh(file.path, oldPath);
      };
      this.registerEvent(this.app.vault.on("modify", refresh));
      this.registerEvent(this.app.vault.on("create", refresh));
      this.registerEvent(this.app.vault.on("delete", refresh));
      this.registerEvent(this.app.vault.on("rename", refresh));
      this.registerEvent(this.app.metadataCache.on("changed", (file) => refresh(file)));
    }
    if (this.pendingBrowse) {
      this.controller.showBrowseTab(this.pendingBrowse);
      this.pendingBrowse = null;
    } else if (this.selectedTab && this.controller.getTab() !== this.selectedTab) {
      this.controller.showTab(this.selectedTab);
    }
  }

  protected override onPageActiveChange(active: boolean): void {
    if (active) this.controller?.flushPendingRefreshIfShown();
  }

  override onResize(): void {
    this.controller?.flushPendingRefreshIfShown();
  }

  protected async createController(): Promise<NotebookIndexModal> {
    const { NotebookIndexModal } = await import("./notebook-index-modal");
    const page = new NotebookIndexModal(this.app, { pageSurface: true });
    page.forwardPagePaletteHotkeys = true;
    return page;
  }
}
