import { TFile, type App } from "obsidian";
import {
  captureSangerSourceRevision,
  type SangerSourceRevision,
} from "../../plasmid/sanger-source-revision";
import { sangerReviewBlocks } from "./sanger-msa-document";

/** Capture the saved note only when it contains the block being rendered. */
export async function captureSangerHostRevision(
  app: App,
  path: string | undefined,
  blockBody: string,
  identify?: (blocks: ReturnType<typeof sangerReviewBlocks>) => void,
): Promise<(SangerSourceRevision & { reviewBlockId?: string }) | undefined> {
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
    const blocks = sangerReviewBlocks(source);
    identify?.(blocks);
    const normalize = (text: string): string => text.replace(/\r\n?/g, "\n").trim();
    const match = blocks.find(block => normalize(block.body) === normalize(blockBody));
    if (!match) return undefined;
    const revision = captureSangerSourceRevision(path, source, stat);
    // Callers that load the first matching fence without a Markdown section
    // still need its host-specific identity when a note contains copies.
    return !identify && blocks.length > 1 ? { ...revision, reviewBlockId: match.blockId } : revision;
  } catch {
    return undefined;
  }
}
