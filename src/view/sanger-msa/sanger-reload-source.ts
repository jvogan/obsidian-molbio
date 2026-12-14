import { TFile, type App } from "obsidian";
import { extractWorkbenchMsaBlockSlices } from "../molecular-workbench-msa-block-parser";

/** Read the saved block again without substituting a same-named note or sibling block. */
export async function loadSangerMsaReloadSource(
  app: App,
  hostPath: string,
  previousBlockBody: string,
  sectionInfo?: { lineStart: number; lineEnd: number } | null,
): Promise<string> {
  const file = app.vault.getAbstractFileByPath(hostPath);
  if (!(file instanceof TFile)) {
    throw new Error(`Alignment note "${hostPath}" was moved or deleted. Reopen the note to load its alignment.`);
  }
  const before = { path: file.path, mtime: file.stat.mtime, size: file.stat.size };
  let source: string;
  try {
    source = await app.vault.read(file);
  } catch {
    throw new Error(`Could not read alignment note "${hostPath}". Reopen the note and try again.`);
  }
  if (file.path !== before.path || file.path !== hostPath
    || app.vault.getAbstractFileByPath(hostPath) !== file
    || file.stat.mtime !== before.mtime || file.stat.size !== before.size) {
    throw new Error(`Alignment note "${hostPath}" changed while reloading. Reopen the note and try again.`);
  }
  const blocks = extractWorkbenchMsaBlockSlices(source)
    .filter((block) => block.kind === "molbio-sanger-msa");
  const normalize = (body: string): string => body.replace(/\r\n?/g, "\n").trim();
  const matching = blocks.filter((block) => normalize(block.body) === normalize(previousBlockBody));
  if (matching.length === 1) return matching[0].body;
  if (sectionInfo && Number.isInteger(sectionInfo.lineStart) && Number.isInteger(sectionInfo.lineEnd)
    && sectionInfo.lineStart >= 0 && sectionInfo.lineEnd >= sectionInfo.lineStart) {
    const atSection = blocks.filter((block) => block.lineStart === sectionInfo.lineStart
      && block.lineEnd === sectionInfo.lineEnd);
    if (atSection.length === 1) return atSection[0].body;
  }
  if (blocks.length === 1) return blocks[0].body;
  throw new Error(blocks.length === 0
    ? `Alignment note "${hostPath}" no longer contains a Sanger MSA block. Reopen the note to choose an alignment.`
    : `Alignment note "${hostPath}" contains multiple Sanger MSA blocks. Reopen the note and select the alignment to reload.`);
}
