import type { App, TFile } from "obsidian";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";

/**
 * Parse the canonical first `plasmid` fenced block from a markdown note.
 *
 * All Actions must use the same validated model as the map and sequence
 * surfaces. Metadata-cache hints are intentionally insufficient here: they can
 * tell us that a code block exists, but not that it is a plasmid or that it has
 * a real sequence.
 */
export function parseAllActionsPlasmid(markdown: string): Plasmid | null {
  let block: string | null;
  try {
    block = extractPlasmidBlockBody(markdown);
  } catch {
    block = null;
  }
  if (block === null) return null;
  const parsed = parsePlasmidBlock(block);
  return parsed.ok ? parsed.plasmid : null;
}

/** Read and validate the active note for the All Actions availability model. */
export async function readAllActionsPlasmid(
  app: App,
  file: TFile | null,
): Promise<Plasmid | null> {
  if (!file) return null;
  try {
    return parseAllActionsPlasmid(await app.vault.cachedRead(file));
  } catch {
    return null;
  }
}

/**
 * Keep the command center open unless the underlying action actually ran.
 * `executeWorkbenchAction` already surfaces unavailable and thrown actions;
 * this helper owns only the close policy so false results remain recoverable.
 */
export function closeAllActionsAfterSuccessfulDispatch(
  succeeded: boolean,
  close: () => void,
): void {
  if (succeeded) close();
}
