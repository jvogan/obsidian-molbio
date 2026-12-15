import { TFile, type App } from "obsidian";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import { msaSourceInputRevision, type MsaSourceRevision } from "../plasmid/msa-source-revisions";
import { computeVaultRevision } from "../vault-revision";
import { SAMPLE_MSA_FILENAME, SAMPLE_PBR322_FILENAME, SAMPLE_PET28A_FILENAME, SAMPLE_PROJECT_FILENAME, originRegionRows } from "../sample-notebook-notes";
import type { MsaBlockReviewModel } from "./msa-block-review-model";

/**
 * The bundled example predates source metadata. Recover its known slices only
 * for the original three rows and matching full sample records, never by name
 * or by searching a vault for a similar stretch of sequence.
 */
export async function restoreSampleMsaSources(app: App, report: TFile, model: MsaBlockReviewModel): Promise<void> {
  if (model.sourceRevisions !== undefined || model.inputAdjustments !== undefined || model.displayNames !== undefined
    || model.result.alphabet !== "dna" || !report.path.endsWith("/" + SAMPLE_MSA_FILENAME)) return;
  const folder = report.path.slice(0, -SAMPLE_MSA_FILENAME.length - 1);
  if (!/^(?:MolBio\/Samples|MolBio Samples)(?:\/Updated Samples(?:-[1-9]\d*)?)?$/.test(folder)) return;
  const samples = originRegionRows();
  const aligned = model.result.aligned;
  if (samples.length !== aligned.length || !samples.every(({ name, sequence }, i) =>
    name.split(" ")[0] === aligned[i].name && sequence === aligned[i].sequence)) return;
  const project = app.vault.getAbstractFileByPath(folder + "/" + SAMPLE_PROJECT_FILENAME);
  if (!(project instanceof TFile)) return;
  const guide = await app.vault.cachedRead(project).catch(() => "");
  const references = ["pUC19.md", folder + "/pUC19.md"].filter(path => guide.includes("[[" + path + "|pUC19]]"));
  const paths = [references.length === 1 ? references[0] : null, folder + "/" + SAMPLE_PBR322_FILENAME, folder + "/" + SAMPLE_PET28A_FILENAME];
  const sources: MsaSourceRevision[] = [];
  for (const [i, { plasmid, range }] of samples.entries()) {
    const path = paths[i];
    if (!path) continue;
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) continue;
    try {
      const text = await app.vault.read(file);
      const parsed = parsePlasmidBlock(extractPlasmidBlockBody(text));
      if (!parsed.ok || parsed.plasmid.name !== plasmid.name || parsed.plasmid.sequence !== plasmid.sequence
        || parsed.plasmid.topology !== plasmid.topology) continue;
      sources.push({ path, rowName: aligned[i].name, range, revision: computeVaultRevision(text),
        inputRevision: msaSourceInputRevision(plasmid, range) });
    } catch { /* The other rows can still be reviewed when one source is unavailable. */ }
  }
  model.rowSources = samples.map(({ range, reverse }) => ({ range, reverse }));
  model.sourceRevisions = sources;
}
