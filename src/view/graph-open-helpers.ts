/**
 * graph-open-helpers.ts
 *
 * Shared "open a graph node's note" helper plus the pure overlay-decision
 * functions used by the six graph/force modals:
 *
 *   - lineage-modal.ts
 *   - codon-cluster-modal.ts
 *   - connections-center-modal.ts
 *   - construct-deps-modal.ts
 *   - notebook-graph-modal.ts
 *   - similarity-graph-modal.ts
 *
 * `openGraphNote` unifies three open patterns:
 *
 *   1. getAbstractFileByPath + leaf.openFile, notify.warn on miss
 *      — never creates the note on click.
 *   2. workspace.openLinkText(path) — preserves Obsidian's create-on-click
 *      semantics for missing targets.
 *   3. workspace.openLinkText(`${title}.md`) — title→path synthesis.
 *
 * A real file opens directly, while a missing or
 * title-only target routes through `openLinkText` so Obsidian surfaces its
 * own create prompt. The caller decides whether to `close()` based on the
 * returned boolean (notebook-graph keeps its hub-embed lifecycle exception).
 *
 * IMPORTANT (testability): obsidian is imported TYPE-ONLY so this module has
 * no runtime dependency on the obsidian shim and can be unit-tested under
 * `node --experimental-strip-types`. The TFile/TFolder discrimination is
 * therefore done by duck-typing rather than `instanceof`.
 */

import type { App, TFile } from "obsidian";

export interface OpenGraphNoteOptions {
  /**
   * Treat `pathOrTitle` as a note TITLE rather than a vault path. `.md` is
   * appended when absent and the value is routed straight through
   * `openLinkText` so a missing note surfaces Obsidian's create prompt. Used
   * by the similarity graph, whose nodes only carry a title.
   */
  asTitle?: boolean;
  /** Open in a new leaf. Defaults to false (reuse the active leaf). */
  newLeaf?: boolean;
  /** Source path for link resolution context. Defaults to "". */
  sourcePath?: string;
}

/**
 * Duck-typed "is this an openable note file?" check.
 *
 * A real obsidian `TFile` carries a `path` and lacks `children`; a `TFolder`
 * carries a `children` array. We reject folders so we never hand one to
 * `leaf.openFile` (which expects a `TFile`). A `null` (missing path) also
 * fails this check and falls through to the `openLinkText` create path.
 */
export function isOpenableFile(f: unknown): f is TFile {
  return (
    !!f
    && typeof f === "object"
    && "path" in (f as Record<string, unknown>)
    && !("children" in (f as Record<string, unknown>))
  );
}

/**
 * Open the note backing a graph node, unifying the six modals' open paths.
 *
 * @returns `true` when an open was dispatched (so the caller may `close()`),
 *          `false` for an empty/whitespace input (no-op — caller stays open).
 *          Errors from the workspace API propagate so the caller's existing
 *          try/catch + `notify.error` continues to own the failure UX.
 */
export async function openGraphNote(
  app: App,
  pathOrTitle: string,
  opts: OpenGraphNoteOptions = {},
): Promise<boolean> {
  const raw = (pathOrTitle ?? "").trim();
  if (!raw) return false;

  const newLeaf = opts.newLeaf ?? false;
  const sourcePath = opts.sourcePath ?? "";

  // Title-only shape (similarity graph): synthesize `${title}.md` and route
  // through openLinkText so missing notes surface Obsidian's create prompt.
  if (opts.asTitle) {
    const link = /\.md$/i.test(raw) ? raw : `${raw}.md`;
    await app.workspace.openLinkText(link, sourcePath, newLeaf);
    return true;
  }

  // Existing-path shape: a real file opens directly (preserves happy-path).
  const resolved = app.vault.getAbstractFileByPath(raw);
  if (isOpenableFile(resolved)) {
    const leaf = app.workspace.getLeaf(newLeaf);
    await leaf.openFile(resolved);
    return true;
  }

  // Synthesized-missing shape: route through openLinkText so Obsidian's
  // create-on-click semantics apply (mirrors patterns 2 & 3 above).
  await app.workspace.openLinkText(raw, sourcePath, newLeaf);
  return true;
}

// ────────────────────────────────────────────────────────────────────────────
// Pure overlay-decision helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Connections-center in-canvas "empty lens" overlay decision.
 *
 * Shown when the active lens has zero nodes, mirroring the list-panel's
 * "No nodes in the active lens." placeholder but over the canvas. Driven
 * SOLELY by the lens node count — never by the list search query — so it can
 * never double-render with the "No nodes match <query>" search placeholder
 * (see {@link computeConnectionsEmptyMessaging}).
 *
 * The semantic lens is excluded: its data renders via the dedicated semantic
 * overlay, and `activeLensNodes()` intentionally returns [] there, so without
 * this guard the canvas overlay would wrongly cover live semantic results.
 */
export function shouldShowConnectionsCanvasEmptyOverlay(args: {
  lensNodeCount: number;
  isSemanticLens: boolean;
}): boolean {
  if (args.isSemanticLens) return false;
  return args.lensNodeCount === 0;
}

export interface ConnectionsEmptyMessaging {
  /** In-canvas "No nodes in this lens" overlay. */
  canvasOverlay: boolean;
  /** List-panel "No nodes in the active lens." placeholder (existing). */
  listLensEmpty: boolean;
  /** List-panel "No nodes match <query>" search placeholder (existing). */
  listSearchEmpty: boolean;
}

/**
 * Coherence model for connections-center's three empty-messaging surfaces.
 *
 * The canvas overlay and the search placeholder are mutually exclusive. When
 * the lens is empty the canvas
 * overlay + list "lens empty" placeholder show and there is no search `<li>`
 * to flip. When the lens HAS nodes but the live query filters everything out,
 * only the search placeholder shows — the canvas keeps painting its nodes, so
 * `canvasOverlay` stays false.
 */
export function computeConnectionsEmptyMessaging(args: {
  lensNodeCount: number;
  isSemanticLens: boolean;
  searchQuery: string;
  searchVisibleCount: number;
}): ConnectionsEmptyMessaging {
  const lensEmpty = !args.isSemanticLens && args.lensNodeCount === 0;
  const hasQuery = args.searchQuery.trim().length > 0;
  // The search `<li>` only exists when the lens rendered items (refreshListItems
  // early-returns with the "lens empty" placeholder before building it), so a
  // search-empty state is impossible while the lens itself is empty.
  const listSearchEmpty = !lensEmpty && hasQuery && args.searchVisibleCount === 0;
  return {
    canvasOverlay: shouldShowConnectionsCanvasEmptyOverlay(args),
    listLensEmpty: lensEmpty,
    listSearchEmpty,
  };
}

/**
 * Notebook-graph "all roles hidden" overlay decision.
 *
 * The overlay shows when every role chip is hidden (no filtered nodes) BUT the
 * underlying graph actually has nodes — i.e. the canvas is blank because of a
 * filter, not because the graph is empty. Mirrors the inline condition in
 * `NotebookGraphModal.recomputeFilteredNodes()`.
 */
export function shouldShowFilteredEmptyOverlay(args: {
  filteredNodeCount: number;
  totalNodeCount: number;
}): boolean {
  return args.filteredNodeCount === 0 && args.totalNodeCount > 0;
}

/**
 * Construct-deps "No dependencies found" hint decision.
 *
 * The DAG built successfully but resolved to a single node — the active
 * construct has no parents, operation reports, or primers to walk. Distinct
 * from `renderEmptyState()` (which fires when there is no target note at all).
 */
export function shouldShowConstructDepsLoneNodeHint(nodeCount: number): boolean {
  return nodeCount === 1;
}

/**
 * Mount/clear helper for an absolutely-positioned overlay element. Pure DOM
 * toggle (no obsidian dependency) so the present-when-empty / cleared-when-
 * populated behaviour is unit-testable with a minimal `{ style }` stub.
 */
export function setOverlayVisible(
  el: { style: { display: string } } | null | undefined,
  show: boolean,
): void {
  if (!el) return;
  el.style.display = show ? "" : "none";
}
