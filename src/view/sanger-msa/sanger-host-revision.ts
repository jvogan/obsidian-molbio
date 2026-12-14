import { TFile, type App } from "obsidian";
import {
  captureSangerSourceRevision,
  type SangerSourceRevision,
} from "../../plasmid/sanger-source-revision";
import { extractWorkbenchMsaBlockSlices } from "../molecular-workbench-msa-block-parser";

/** Capture the saved note only when it contains the block being rendered. */
export async function captureSangerHostRevision(
  app: App,
  path: string | undefined,
  blockBody: string,
): Promise<SangerSourceRevision | undefined> {
  if (!path) return undefined;
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return undefined;
  const stat = { ...file.stat };
  try {
    const source = await app.vault.read(file);
    if (
      file.path !== path
      || app.vault.getAbstractFileByPath(path) !== file
      || file.stat.mtime !== stat.mtime
      || file.stat.size !== stat.size
    ) return undefined;
    const normalize = (text: string): string => text.replace(/\r\n?/g, "\n").trim();
    const matches = extractWorkbenchMsaBlockSlices(source).some((block) =>
      block.kind === "molbio-sanger-msa" && normalize(block.body) === normalize(blockBody));
    return matches ? captureSangerSourceRevision(path, source, stat) : undefined;
  } catch {
    return undefined;
  }
}
