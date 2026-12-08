/**
 * Tab headers for MolBio views that Obsidian has not loaded yet.
 *
 * Obsidian defers background tabs: until the user clicks one, the tab shows
 * the title and icon saved in workspace.json. A workspace saved while MolBio
 * was unloaded (a plugin update or reload) stores the raw view type
 * ("molbio-home-view") and a ghost icon instead. These helpers restore
 * MolBio's own title and icon on such tabs without loading their views.
 */
import type { Plugin, WorkspaceLeaf } from "obsidian";

export interface MolBioTabHeader {
  /** Title shown when the saved view state names no file. */
  title: string;
  icon: string;
  /** Title a file-backed tab after the file in its saved state. */
  fileTitle?: "basename" | "name";
  /** The saved-state key that holds the file path, when it is not `file`. */
  fileKey?: string;
}

/**
 * One entry per registered MolBio view type. Titles and icons match each
 * view's getDisplayText() and getIcon(); keep them in step.
 */
export const MOLBIO_TAB_HEADERS: Readonly<Record<string, MolBioTabHeader>> = {
  "molbio-home-view": { title: "MolBio Home", icon: "house" },
  "molbio-molecular-workbench": { title: "Molecular workbench", icon: "dna", fileTitle: "basename" },
  "molbio-plasmid-view": { title: "Plasmid map", icon: "circle-dashed" },
  "molbio-plasmid-library-view": { title: "Plasmid library", icon: "library-big" },
  "molbio-inventory-view": { title: "Inventory", icon: "database" },
  "molbio-notebook-home-view": { title: "MolBio Notebook", icon: "notebook-tabs" },
  "molbio-sanger-view": { title: "Sanger trace", icon: "activity", fileTitle: "name" },
  "molbio-snapgene-view": { title: "SnapGene .dna", icon: "dna", fileTitle: "name" },
  "molbio-fasta-file-view": { title: "FASTA", icon: "dna", fileTitle: "name" },
  "molbio-genbank-text-view": { title: "GenBank", icon: "dna", fileTitle: "name" },
  "molbio-msa-alignment-view": { title: "Alignment", icon: "align-start-horizontal", fileTitle: "basename", fileKey: "report" },
};

/** Obsidian's icon for a view whose plugin was not loaded. */
const UNLOADED_VIEW_ICON = "lucide-ghost";

/** The fields Obsidian's deferred view reads to draw its tab header. */
interface DeferredHeaderFields {
  title?: unknown;
  icon?: unknown;
}

function titleFromState(state: unknown, header: MolBioTabHeader): string {
  const key = header.fileKey ?? "file";
  const file = state && typeof state === "object" && key in state ? (state as Record<string, unknown>)[key] : null;
  if (!header.fileTitle || typeof file !== "string" || !file) return header.title;
  const name = file.slice(file.lastIndexOf("/") + 1);
  if (header.fileTitle === "name") return name;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Give deferred MolBio tabs their real title and icon when the saved header
 * is the unloaded-plugin fallback. Leaves the view deferred. Returns how many
 * tabs changed.
 */
export function repairDeferredTabHeaders(
  leaves: Iterable<WorkspaceLeaf>,
  headers: Readonly<Record<string, MolBioTabHeader>> = MOLBIO_TAB_HEADERS,
): number {
  let repaired = 0;
  for (const leaf of leaves) {
    if (!leaf.isDeferred) continue;
    const viewType = leaf.view.getViewType();
    const header = Object.prototype.hasOwnProperty.call(headers, viewType) ? headers[viewType] : undefined;
    if (!header) continue;
    const view = leaf.view as unknown as DeferredHeaderFields;
    const savedTitle = typeof view.title === "string" ? view.title.trim() : "";
    const isFallback = savedTitle === "" || savedTitle === viewType || view.icon === UNLOADED_VIEW_ICON;
    if (!isFallback) continue;
    view.title = titleFromState(leaf.view.getState(), header);
    view.icon = header.icon;
    // Internal: redraws the tab's icon, title, and tooltip from the view.
    (leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
    repaired += 1;
  }
  return repaired;
}

/**
 * Repair deferred MolBio tabs once the layout is ready, and again on layout
 * changes: after a plugin reload Obsidian rebuilds the ghost tabs a moment
 * after onload, and a restored workspace layout can bring more.
 */
export function registerDeferredTabHeaderRepair(plugin: Plugin): void {
  const { workspace } = plugin.app;
  const repair = (): void => {
    const leaves: WorkspaceLeaf[] = [];
    workspace.iterateAllLeaves((leaf) => {
      leaves.push(leaf);
    });
    if (repairDeferredTabHeaders(leaves) > 0) void workspace.requestSaveLayout();
  };
  workspace.onLayoutReady(() => {
    repair();
    plugin.registerEvent(workspace.on("layout-change", repair));
  });
}
