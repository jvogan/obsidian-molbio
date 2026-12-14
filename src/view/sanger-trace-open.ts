/**
 * sanger-trace-open.ts — Open a Sanger trace in its review view.
 *
 * Kept free of the trace view's rendering imports so importers (the AB1
 * import modal) can open a trace without loading the chromatogram stack.
 */

import type { App, TFile } from "obsidian";

export const VIEW_TYPE_SANGER = "molbio-sanger-view";

/** View-state key naming the reference note the trace view aligns to. */
export const SANGER_TRACE_REFERENCE_STATE_KEY = "alignReference";

/**
 * Open `trace` in a new tab and align it to `referencePath` when one is
 * given. The reference travels in the view state, so the first alignment
 * does not wait for the metadata cache to index a just-written trace note.
 */
export async function openSangerTraceReview(
  app: App,
  trace: TFile,
  referencePath?: string,
): Promise<void> {
  const leaf = app.workspace.getLeaf("tab");
  await leaf.setViewState({
    type: VIEW_TYPE_SANGER,
    active: true,
    state: {
      file: trace.path,
      ...(referencePath ? { [SANGER_TRACE_REFERENCE_STATE_KEY]: referencePath } : {}),
    },
  });
  await app.workspace.revealLeaf(leaf);
}
