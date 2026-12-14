/**
 * notebook-graph-modal-bootstrap.ts - Wire-up helper that gathers Notebook
 * Home note facts from the shared graph index and opens NotebookGraphModal.
 *
 *   - Single entry-point for `main.ts` to bind to a command.
 *   - The default command mounts in live-index mode. The index owns exact
 *     source reads, candidate selection, relationship extraction, and all
 *     four vault-event refreshes.
 *
 * A call site that already has the richer fact set produced by Notebook Home
 * can pass pre-built facts via openNotebookGraphModalWithFacts().
 */
import { App } from "obsidian";
import { notify } from "../util/notify";
import type { NotebookNoteFact } from "../notebook-graph";
import { NotebookGraphModal, type NotebookGraphModalPlugin } from "./notebook-graph-modal";
import { recordModalOpen, type ModalSource } from "../usage-counts";

/**
 * Open the source-backed live graph modal.
 *
 * Opens the modal IMMEDIATELY with a centered loading skeleton, then
 * performs the vault fact scan and graph build asynchronously, so there is
 * no click → blank-screen → modal-pop delay on vaults where the scan + build
 * cost hundreds of ms.
 *
 * `plugin` is optional so test rigs and external callers don't have to fake
 * a plugin shell — the modal degrades gracefully to in-memory layout state
 * (i.e. no persistence) when the reference is absent.
 */
export function openNotebookGraphModal(
  app: App,
  plugin?: NotebookGraphModalPlugin | null,
  options: { source?: ModalSource } = {},
): void {
  // Multi-vault isolation: namespace the counts by appId.
  recordModalOpen("open-notebook-knowledge-graph", options.source ?? "palette", app);
  runOpen(app, plugin ?? null);
}

/**
 * Open the modal with pre-collected facts. Used by NotebookIndexModal,
 * where the full fact set is already in memory.
 */
export function openNotebookGraphModalWithFacts(
  app: App,
  facts: readonly NotebookNoteFact[],
  plugin?: NotebookGraphModalPlugin | null,
  options: { source?: ModalSource } = {},
): void {
  if (!facts.length) {
    notify.warn("No notebook records found to render in the live graph.");
    return;
  }
  // Multi-vault isolation: namespace the counts by appId.
  recordModalOpen("open-notebook-knowledge-graph", options.source ?? "palette", app);
  // Mirror runOpen()'s error handling — if the modal ctor or
  // open() throws (e.g. DOM injection in a wedged renderer) the caller sees
  // a Notice instead of a silent palette failure.
  try {
    new NotebookGraphModal(app, facts, plugin ?? null).open();
  } catch (err) {
    notify.error("Could not open notebook graph", err);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Internals
// ────────────────────────────────────────────────────────────────────────────

function runOpen(
  app: App,
  plugin: NotebookGraphModalPlugin | null,
): void {
  // Skeleton-first open. Seed the modal with an
  // empty fact array + pendingData: true so the constructor + open()
  // don't run the (potentially slow) graph build. The modal renders a
  // centered spinner on first paint; the live index subscription supplies
  // the first coherent graph and every later vault-event commit.
  const modal = new NotebookGraphModal(app, [], plugin, {
    pendingData: true,
    liveVaultRefresh: true,
  });
  try {
    modal.open();
  } catch (err) {
    notify.error("Could not open notebook graph", err);
  }
}
