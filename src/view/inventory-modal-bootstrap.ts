/** Inventory UI entry point; source collection has no modal dependency. */
import {App} from "obsidian";
import {notify} from "../util/notify";
import type { InventoryModalPlugin } from "./inventory-modal";
import {collectInventoryIndexAsync} from "../inventory-index-collector";
export {collectInventoryIndex,collectInventoryIndexAsync,updateInventoryIndexForPath} from "../inventory-index-collector";

// forward optional `initialLinkPlasmid` so the plasmid
// view's "Register stock for this plasmid…" CTA can land directly in the
// register form with the plasmid pre-bound, instead of an empty hero.
// forward optional `enteredFrom` so the modal can
// render a breadcrumb chip ("From Conflicts dashboard") and the user keeps
// the context that they jumped here from a conflict resolution.
export function openInventoryModal(
  app: App,
  plugin?: InventoryModalPlugin | null,
  options?: { initialLinkPlasmid?: string; enteredFrom?: "conflicts" },
): void {
  void runOpen(app, plugin ?? null, options);
}

async function runOpen(
  app: App,
  plugin: InventoryModalPlugin | null,
  options?: { initialLinkPlasmid?: string; enteredFrom?: "conflicts" },
): Promise<void> {
  try {
    const index = await collectInventoryIndexAsync(app);
    const { InventoryModal } = await import("./inventory-modal");
    new InventoryModal(app, index, plugin, options).open();
  } catch (err) {
    notify.error("Could not open inventory", err);
  }
}
