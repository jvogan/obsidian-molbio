/**
 * retired-commands.ts — commands kept for compatibility but hidden from the
 * command palette.
 *
 * A retired command keeps its id registered, so a hotkey a user assigned to
 * it and internal `executeCommandById` dispatches still run it. Obsidian
 * builds the palette from `checkCallback(true)` and runs hotkeys and
 * `executeCommandById` through `checkCallback(false)`, so returning false only
 * while checking hides the command without breaking either path. Settings →
 * Hotkeys lists every registered command, so users can still see and remove
 * a binding on a retired command.
 *
 * Each entry names the palette command that replaces it. Keep this table and
 * main.ts in step.
 */

export interface RetiredCommand {
  /** Command id without the `molbio:` prefix. */
  id: string;
  /** Id (without prefix) of the palette command that replaces it. */
  replacementId: string;
}

export const RETIRED_COMMANDS: readonly RetiredCommand[] = [
  { id: "visualize-tab-connections", replacementId: "open-connections-center" },
  { id: "visualize-tab-lineage", replacementId: "visualize" },
  { id: "visualize-tab-flow", replacementId: "sankey-operations" },
  { id: "visualize-tab-knowledge-graph", replacementId: "open-notebook-knowledge-graph" },
  { id: "visualize-tab-provenance", replacementId: "open-provenance-timeline" },
  { id: "visualize-tab-operon", replacementId: "open-operon-context" },
  { id: "visualize-tab-strategy-preview", replacementId: "visualize" },
  { id: "visualize-tab-specialized", replacementId: "visualize" },
  { id: "create-cloning-canvas", replacementId: "emit-strategy-canvas" },
  { id: "open-notebook-home-projects", replacementId: "open-notebook-index" },
  { id: "open-notebook-home-reports", replacementId: "open-notebook-index" },
  { id: "extract-activity-provenance", replacementId: "move-activity-into-notes" },
  { id: "new-sample-record", replacementId: "open-inventory" },
  { id: "new-material-record", replacementId: "open-inventory" },
];

const RETIRED_IDS = new Set(RETIRED_COMMANDS.map((command) => command.id));

/** True when `id` (with or without the `molbio:` prefix) is retired. */
export function isRetiredCommandId(id: string): boolean {
  return RETIRED_IDS.has(id.replace(/^molbio:/, ""));
}

/**
 * `checkCallback` for a retired command: hidden from the palette, still run
 * by a hotkey or `executeCommandById`.
 */
export function hiddenFromPalette(
  run: () => void,
  showAdvancedCommands: () => boolean = () => false,
): (checking: boolean) => boolean {
  return (checking) => {
    if (checking) return showAdvancedCommands();
    run();
    return true;
  };
}
