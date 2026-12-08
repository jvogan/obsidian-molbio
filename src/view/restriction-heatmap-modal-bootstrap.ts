/**
 * restriction-heatmap-modal-bootstrap.ts — Wire-up helper for the restriction
 * heatmap modal.
 *
 * Scans the vault for sequence-bearing plasmid notes (using the same cached
 * `loadVaultPlasmids` path the library modal uses) and opens
 * `RestrictionHeatmapModal` with that picker list.
 *
 * Public API:
 *   - `openRestrictionHeatmapModal(app, opts?)` — synchronous void-returning
 *     wrapper that kicks off the vault scan and opens the modal once ready.
 *     Mirrors the symmetry of other bootstraps (provenance-timeline,
 *     construct-deps).
 */
import { App } from "obsidian";
import { notify } from "../util/notify";
import { loadVaultPlasmids } from "../vault-utils";
import {
  RestrictionHeatmapModal,
  type HeatmapPlasmidEntry,
  type RestrictionHeatmapModalPlugin,
} from "./restriction-heatmap-modal";
import { recordModalOpen, type ModalSource } from "../usage-counts";

export interface OpenRestrictionHeatmapModalOptions {
  /** Plasmid names to pre-tick. */
  preselectedPlasmids?: readonly string[];
  /** Enzyme names to pre-tick (in addition to the 12 commercial defaults). */
  preselectedEnzymes?: readonly string[];
  /** Close the modal after a cell is clicked? Default: true. */
  closeOnCellOpen?: boolean;
  /**
   * Where the open call originated from. Mirrors the `source` option other
   * bootstraps expose so hub and palette open counts stay comparable.
   */
  source?: ModalSource;
}

export function openRestrictionHeatmapModal(
  app: App,
  opts: OpenRestrictionHeatmapModalOptions = {},
  plugin: RestrictionHeatmapModalPlugin | null = null,
): void {
  // Record the open here (palette default) so it parallels the construct-deps,
  // provenance-timeline and notebook-graph bootstraps. The visualize hub records
  // its own hub-source opens internally via `mountPanel`, so this call only ever
  // flips a palette counter. Pass `app` so the counts persist under the
  // vault-namespaced key instead of the shared bare key.
  recordModalOpen("open-restriction-heatmap", opts.source ?? "palette", app);
  void runOpen(app, opts, plugin);
}

async function runOpen(
  app: App,
  opts: OpenRestrictionHeatmapModalOptions,
  plugin: RestrictionHeatmapModalPlugin | null,
): Promise<void> {
  let available: HeatmapPlasmidEntry[] = [];
  try {
    const plasmids = await loadVaultPlasmids(app);
    available = plasmids
      .filter((vp) => vp.hasSequence && typeof vp.plasmid.sequence === "string" && vp.plasmid.sequence.length > 0)
      .map<HeatmapPlasmidEntry>((vp) => ({
        name: vp.name,
        path: vp.path,
        sequence: vp.plasmid.sequence as string,
        circular: vp.plasmid.topology === "circular",
      }));
  } catch (err) {
    notify.error("Could not scan vault for plasmids", err);
    return;
  }

  new RestrictionHeatmapModal({
    app,
    available,
    preselectedPlasmids: opts.preselectedPlasmids,
    preselectedEnzymes: opts.preselectedEnzymes,
    closeOnCellOpen: opts.closeOnCellOpen,
    plugin,
  }).open();
}
