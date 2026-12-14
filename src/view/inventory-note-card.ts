import type { App, TFile } from "obsidian";
import { type InventoryItem, parseInventoryAmount, parseInventoryItemMarkdown } from "../notebook-inventory";
import { inventoryCardFacts, timeZoneLabel } from "../inventory-note-view";
import { activatePersistentPageView } from "./page-view-navigation";
import { isNotebookEntryFrontmatter } from "../notebook-templates";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { getMolBioPlugin } from "../plugin-id";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";

type StockAction = "useStock" | "updateStock";

function isStockUsageEntry(fm: Record<string, unknown> | undefined): boolean {
  return !!fm && !fm["molbio-template-label"] && !isRepairStubFrontmatter(fm) && isNotebookEntryFrontmatter(fm);
}

/** Use and Update run in the Inventory page, the same flows as its table rows. */
async function openInInventory(app: App, item: InventoryItem, action: StockAction): Promise<void> {
  const leaf = await activatePersistentPageView(app.workspace, "molbio-inventory-view");
  (leaf as { view?: Partial<Record<StockAction, (path: string, id: string) => void>> }).view?.[action]?.(item.path, item.id);
}

/** The note of the stock this one was made from: `derivativeOf` names its id (or a note path), or null when none matches. */
function parentStockNote(app: App, item: InventoryItem): TFile | null {
  const ref = (item.derivativeOf ?? "").replace(/^\[\[|(\|.*)?\]\]$/g, "").trim();
  if (!ref) return null;
  return app.vault.getMarkdownFiles().find((file) => {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    return fm?.["molbio-kind"] === "inventory" && fm.id === ref;
  }) ?? app.metadataCache.getFirstLinkpathDest(ref, item.path);
}

function drawCard(app: App, el: HTMLElement, item: InventoryItem) {
  el.empty();
  el.className = "molbio-inventory-history-row molbio-inventory-note-card";
  const head = el.createDiv({ cls: "molbio-inventory-history-row-head" });
  const name = head.createEl("strong", { text: item.name || item.id });
  const state = head.createSpan({ cls: "molbio-inventory-note-card-state" });
  const label = item.status.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
  // The status reads as the Inventory list's does (amber for Low, green for In stock); its word carries the status too.
  state.createSpan({ cls: `molbio-inventory-status-pill molbio-inventory-status-pill--${item.status}`, text: label });
  state.appendText(" "); // reads "In stock Tube", not "In stockTube"; a flex item gap draws the space
  state.createSpan({ cls: "molbio-inventory-history-meta", text: item.kind.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) });
  const { main, quiet } = inventoryCardFacts(item, timeZoneLabel(new Date(item.createdAt)));
  const fact = (row: HTMLElement, label: string, title?: string) => {
    const span = row.createSpan(title ? { attr: { title } } : {});
    span.createSpan({ cls: "molbio-inventory-history-meta", text: `${label} ` });
    return span;
  };
  const link = (container: HTMLElement, path: string, text: string, exactPath = false) => {
    const anchor = container.createEl("a", { cls: "internal-link", text, attr: { href: path, "data-href": path } });
    anchor.addEventListener("click", (ev) => {
      ev.preventDefault();
      const newLeaf = ev.ctrlKey || ev.metaKey;
      if (exactPath) {
        ev.stopPropagation();
        const file = app.vault.getFileByPath(path);
        if (file) void app.workspace.getLeaf(newLeaf).openFile(file);
      } else {
        void app.workspace.openLinkText(path, item.path, newLeaf);
      }
    });
    return anchor;
  };
  if (main.length) {
    const row = el.createDiv({ cls: "molbio-inventory-history-detail" });
    for (const [label, value] of main) fact(row, label).appendText(value);
  }
  // Provenance reads quieter than the facts above it. A fact that was not entered is left out.
  const plasmid = item.plasmidPath;
  const parent = parentStockNote(app, item);
  if (quiet.length || plasmid || item.derivativeOf) {
    const row = el.createDiv({ cls: "molbio-inventory-history-detail molbio-inventory-note-card-quiet" });
    for (const [label, value, title] of quiet) fact(row, label, title).appendText(value);
    if (plasmid) link(fact(row, "Plasmid"), plasmid, plasmid.replace(/^.*\/|\.md$/gi, ""));
    if (parent) link(fact(row, "From"), parent.path, parent.basename);
    else if (item.derivativeOf) fact(row, "From").appendText(item.derivativeOf);
  }
  // The card's quiet type size keeps the entry links level with their label and the row as tall with links as without.
  const usedIn = el.createDiv({ cls: "molbio-inventory-history-detail molbio-inventory-note-card-quiet molbio-print-screen" });
  let previous: string[] | undefined;
  const refreshEntries = (deletedPath?: string) => {
    const backlinks = Object.entries(app.metadataCache.resolvedLinks)
      .filter(([path, targets]) => targets[item.path] && path !== item.path && path !== deletedPath && /\.md$/i.test(path))
      .map(([path]) => ({ path }));
    type NotebookHost = { settings?: { notebookTemplatesFolder?: string } };
    const registry = (app as App & { plugins?: { plugins?: Record<string, NotebookHost> } }).plugins?.plugins;
    const scope = {
      notebookTemplatesFolder: getMolBioPlugin(registry)?.settings?.notebookTemplatesFolder,
      exportRoots: vaultExportRoots(app, backlinks),
      excludeShareExports: true,
    };
    const paths = backlinks.map(file => file.path).filter(path =>
      isDefaultScopePath(path, scope) && isStockUsageEntry(app.metadataCache.getCache(path)?.frontmatter)).sort();
    if (previous?.length === paths.length && paths.every((path, i) => path === previous?.[i])) return;
    previous = paths;
    const focused = usedIn.ownerDocument.activeElement;
    const focusedPath = usedIn.contains(focused) ? focused?.getAttribute("data-href") : null;
    usedIn.empty();
    usedIn.createSpan({ cls: "molbio-inventory-history-meta", text: "Used in" });
    if (!paths.length) {
      usedIn.createSpan({ cls: "molbio-inventory-history-meta", text: "Link this stock from a notebook entry to see it here." });
      if (focusedPath) actions.querySelector("button")?.focus({ preventScroll: true });
      return;
    }
    const focusPath = focusedPath && (paths.find(path => path >= focusedPath) ?? paths[paths.length - 1]);
    const labels = paths.map(path => path.replace(/^.*\/|\.md$/gi, ""));
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const label of labels) {
      if (names.has(label)) duplicates.add(label);
      names.add(label);
    }
    paths.forEach((path, i) => {
      const anchor = link(usedIn, path, duplicates.has(labels[i]) ? path.slice(0, -3) : labels[i], true);
      if (path === focusPath) anchor.focus({ preventScroll: true });
    });
  };
  const actions = el.createDiv({ cls: "molbio-inventory-history-detail" });
  const usable = !["lost", "archived", "depleted"].includes(item.status) && (parseInventoryAmount(item.amount ?? "")?.value ?? 0) > 0;
  const buttons: Array<[string, StockAction]> = usable ? [["Use…", "useStock"], ["Update", "updateStock"]] : [["Update", "updateStock"]];
  for (const [text, action] of buttons) {
    const button = actions.createEl("button", { text, cls: action === "useStock" ? "mod-cta" : "", attr: { type: "button" } });
    button.addEventListener("click", () => void openInInventory(app, item, action));
  }
  refreshEntries();
  return { name, refreshEntries };
}

/**
 * Draw the item card for the inventory note at `path` (whose text is
 * `source`) into `el`, and redraw it when the note changes.
 * Returns a function that stops listening. Viewing never writes the note.
 */
export function mountInventoryCard(app: App, el: HTMLElement, path: string, source: string): () => void {
  let card: ReturnType<typeof drawCard> | undefined;
  let syncRaf = 0;
  let disposed = false;
  const view = el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const syncName = () => {
    if (disposed) return;
    const name = card?.name;
    if (!name) return;
    const title = el.closest(".markdown-preview-sizer, .cm-sizer")?.querySelector<HTMLElement>(":scope > .inline-title");
    const nextHidden = !!title && title.textContent?.trim() === name.textContent
      && (title.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })
        ?? (title.getClientRects().length > 0 && title.ownerDocument.defaultView?.getComputedStyle(title).visibility === "visible"));
    if (name.hidden !== nextHidden) name.hidden = nextHidden;
  };
  const scheduleSyncName = () => {
    if (disposed || syncRaf) return;
    const schedule = view?.requestAnimationFrame ?? (typeof requestAnimationFrame === "function" ? requestAnimationFrame : null);
    if (!schedule) {
      syncName();
      return;
    }
    syncRaf = schedule(() => {
      syncRaf = 0;
      syncName();
    });
  };
  const draw = (text: string) => {
    try {
      card = drawCard(app, el, parseInventoryItemMarkdown(text, path));
      syncName();
    } catch {
      // A note the parser refuses keeps its own text; the card stays out of the way.
    }
  };
  const ref = app.metadataCache.on("changed", (file, data) => {
    if (file.path === path) draw(data);
  });
  const linksRef = app.metadataCache.on("resolved", () => card?.refreshEntries());
  const deletedRef = app.metadataCache.on("deleted", file => card?.refreshEntries(file.path));
  draw(source);
  // Live Preview creates the widget before inserting it beneath the note title.
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleSyncName);
  observer?.observe(el);
  return () => {
    disposed = true;
    const cancel = view?.cancelAnimationFrame ?? (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null);
    if (syncRaf && cancel) cancel(syncRaf);
    syncRaf = 0;
    observer?.disconnect();
    app.metadataCache.offref(ref);
    app.metadataCache.offref(linksRef);
    app.metadataCache.offref(deletedRef);
  };
}
