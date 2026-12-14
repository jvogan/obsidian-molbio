import type { App, MarkdownView, WorkspaceLeaf } from "obsidian";
import { SAMPLE_INVENTORY_FILENAME } from "../sample-notebook-notes";

/** Obsidian's Properties block on a Markdown view (1.4+, not in the typings). */
interface PropertiesBlock {
  collapsed: boolean;
  containerEl: HTMLElement;
  headingEl: HTMLElement;
  setCollapse(collapsed: boolean, animate?: boolean): void;
}

type PropertiesView = MarkdownView & { metadataEditor?: PropertiesBlock };

/** Saved results: operation reports (digest, MSA, PCR, Gibson, Golden Gate,
 * ligation) and Sanger alignment reviews. */
export function isMolbioResultNote(fm: Record<string, unknown> | null | undefined): boolean {
  const kind = fm?.["molbio-kind"];
  return !!fm && (fm.type === "molbio-operation-report" || kind === "operation-report" || kind === "alignment"
    || "molbio-msa-reviewed-at" in fm || "molbio-msa-verified-at" in fm);
}

/** A primer library note: `primers` holds records with a sequence, not a list of links. */
export function isPrimerLibraryNote(fm: Record<string, unknown> | null | undefined): boolean {
  const primers = fm?.primers;
  return Array.isArray(primers) && primers.length > 0 && primers.every((p) => typeof p?.sequence === "string");
}

/** Let the project card or the sample inventory table lead its note. */
function opensWithOverview(path: string, fm: Record<string, unknown> | null | undefined): boolean {
  if (fm?.type === "molbio-project" || fm?.["molbio-research-kind"] === "project") return true;
  return fm?.["molbio-research-kind"] === "dataset" && path.endsWith("/" + SAMPLE_INVENTORY_FILENAME)
    && Array.isArray(fm.tags) && fm.tags.includes("molbio") && fm.tags.includes("sample");
}

/** Give the results, project overview, inventory card or primer table the first
 * screen. The fold is never saved. Opening Properties keeps it open in this leaf. */
export function registerReportPropertiesFold(app: App): () => void {
  // Per leaf: the open note and view, whether we fold it, and the notes the scientist unfolded there.
  const leaves = new WeakMap<WorkspaceLeaf, { path: string; view: PropertiesView; fold: boolean; folded: boolean; kept: Set<string> }>();
  const headings = new Map<HTMLElement, () => void>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    if (stopped) return;
    const live = new Set<HTMLElement>();
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as PropertiesView;
      const file = view.file, block = view.metadataEditor;
      // While a leaf loads a note (`working`), Obsidian is about to restore that note's own fold.
      if (!file || typeof block?.setCollapse !== "function" || (leaf as WorkspaceLeaf & { working?: boolean }).working) continue;
      let state = leaves.get(leaf);
      if (state?.path !== file.path || state.view !== view) {
        const cache = app.metadataCache.getFileCache(file);
        // A note saved a moment ago is not indexed yet; "changed" brings it back.
        if (!cache) continue;
        const fm = cache.frontmatter;
        leaves.set(leaf, state = {
          path: file.path, view, folded: false, kept: state?.kept ?? new Set(),
          fold: isMolbioResultNote(fm) || fm?.["molbio-kind"] === "inventory" || isPrimerLibraryNote(fm) || opensWithOverview(file.path, fm),
        });
      }
      if (!state.fold) continue;
      const heading = block.headingEl;
      live.add(heading);
      if (!headings.has(heading)) {
        // Runs after Obsidian's own click handler, so `collapsed` is the new state.
        const choose = () => {
          const current = leaves.get(leaf);
          if (current) current.kept[block.collapsed ? "delete" : "add"](current.path);
        };
        heading.addEventListener("click", choose);
        headings.set(heading, () => heading.removeEventListener("click", choose));
      }
      if (block.collapsed) {
        state.folded = true;
        state.kept.delete(file.path);
        continue;
      }
      if (state.kept.has(file.path)) continue;
      // Unfolded since we folded it: the scientist did that, by key or command.
      if (state.folded) {
        state.kept.add(file.path);
        continue;
      }
      // A note opened at a heading is already scrolled: keep that text where it is.
      const container = block.containerEl;
      const scroller = container.closest<HTMLElement>(".cm-scroller, .markdown-preview-view");
      const top = scroller?.scrollTop ?? 0, height = container.offsetHeight;
      block.setCollapse(true, false);
      state.folded = true;
      if (scroller && top > 0) scroller.scrollTop = Math.max(0, top - height + container.offsetHeight);
    }
    for (const [heading, off] of headings) {
      if (live.has(heading)) continue;
      off();
      headings.delete(heading);
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 0);
  };
  const events = [app.workspace.on("layout-change", schedule), app.workspace.on("file-open", schedule)];
  const changed = app.metadataCache.on("changed", schedule);
  app.workspace.onLayoutReady(schedule);
  return () => {
    stopped = true;
    clearTimeout(timer);
    events.forEach((event) => app.workspace.offref(event));
    app.metadataCache.offref(changed);
    for (const off of headings.values()) off();
    headings.clear();
  };
}
