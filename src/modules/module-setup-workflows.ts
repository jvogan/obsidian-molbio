/**
 * module-setup-workflows.ts - The first real use of a module that guided
 * setup just turned on: look up a DOI and save a literature note, or run a
 * report/sharing module on the open plasmid and save its result beside it.
 *
 * Every run goes through runLocalModuleCommand with requireLocalApproval, so
 * it re-attests the exact configuration and executable before spawning.
 */

import type { App } from "obsidian";
import { buildArticleNoteDraft, crossrefWorkToCitation, normalizeDoiInput, type CrossrefWorkResponse } from "../notebook-literature";
import { isResearchFrontmatterPrivate, type ResearchCitation } from "../notebook-research";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { buildOperationReportNote } from "../plasmid/operation-report";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { ensureGeneratedOutputFolder, generatedOutputName } from "../vault-names";
import { generatedFolder } from "../molbio-folders";
import { computeVaultRevision } from "../vault-revision";
import { acquireVaultPathLocks, vaultPathLockKey } from "../vault-write-lock";
import {
  getLocalModuleVaultRoot,
  runLocalModuleCommand,
  type LocalModuleConfig,
  type LocalModuleRunResult,
} from "./local-modules";
import { completeModuleReportOutput, fenceModuleOutput } from "./module-report-output";
import { prepareModuleSourceInput } from "./module-run-results";

export { completeModuleReportOutput, fenceModuleOutput, MAX_COMPLETE_MODULE_REPORT_BYTES } from "./module-report-output";

interface VaultNoteFile {
  path: string;
  basename: string;
  extension: string;
}

export interface OpenPlasmidSource {
  file: VaultNoteFile;
  revision: string;
  plasmid: Plasmid;
}

export type ModuleWorkflowFailure = { ok: false; message: string };

/** The Workbench or active note's plasmid, read now with its source revision. */
export async function readOpenPlasmid(app: App): Promise<OpenPlasmidSource | ModuleWorkflowFailure> {
  // Lazy: the resolver imports the Workbench view, which module setup and
  // the notebook index that opens it should not load up front.
  const { resolveActivePlasmidFile } = await import("../view/active-plasmid-file");
  const file = resolveActivePlasmidFile(app);
  if (!file) {
    return { ok: false, message: "Open a plasmid note first, then click this button again." };
  }
  const source = await app.vault.read(file as never);
  const parsed = parsePlasmidBlock(extractPlasmidBlockBody(source));
  if (!parsed.ok || !parsed.plasmid.sequence) {
    return { ok: false, message: `${file.basename} has no plasmid sequence. Open a plasmid note and try again.` };
  }
  return { file, revision: computeVaultRevision(source), plasmid: parsed.plasmid };
}

/** Same input contract as Run module on a selection, for the whole plasmid. */
export function moduleInputForPlasmid(config: LocalModuleConfig, source: OpenPlasmidSource): string {
  const { plasmid } = source;
  const sequence = plasmid.sequence ?? "";
  return prepareModuleSourceInput(config, plasmid.name, sequence, {
    path: source.file.path,
    revision: source.revision,
    start: 1,
    end: plasmid.length,
    length: plasmid.length,
    selectedLength: sequence.length,
    topology: plasmid.topology,
  }).text;
}

export interface PlasmidModuleRun {
  ok: true;
  source: OpenPlasmidSource;
  result: LocalModuleRunResult;
}

export async function runModuleOnOpenPlasmid(
  app: App,
  config: LocalModuleConfig,
  signal?: AbortSignal,
  readCurrentConfig?: () => LocalModuleConfig | undefined,
): Promise<PlasmidModuleRun | ModuleWorkflowFailure> {
  const source = await readOpenPlasmid(app);
  if ("ok" in source) return source;
  let text: string;
  try { text = moduleInputForPlasmid(config, source); }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  const result = await runLocalModuleCommand(config, { text }, {
    requireLocalApproval: true,
    vaultRoot: getLocalModuleVaultRoot(app.vault.adapter),
    signal,
    readCurrentConfig,
  });
  if (!result.ok) {
    return { ok: false, message: result.errors.join("; ") || `${config.label} did not finish.` };
  }
  if (computeVaultRevision(await app.vault.read(source.file as never)) !== source.revision) {
    return { ok: false, message: `${source.file.basename} changed while ${config.label} ran. Run it again on the current note.` };
  }
  return { ok: true, source, result };
}

/** Save a run's output as a new note beside its plasmid. Returns the new path. */
export async function saveModuleRunBesidePlasmid(app: App, config: LocalModuleConfig, run: PlasmidModuleRun): Promise<string> {
  if (!run.result.ok) throw new Error("Only a successful module result can be saved. Nothing was saved.");
  const output = run.result.outputText;
  completeModuleReportOutput(output);
  const { file, revision, plasmid } = run.source;
  const folder = file.path.split("/").slice(0, -1).join("/");
  const title = `${config.label} · ${plasmid.name}`;
  const lease = await acquireVaultPathLocks(app.vault as object, [vaultPathLockKey(file.path), vaultPathLockKey(folder)]);
  try {
    await ensureGeneratedOutputFolder(app, folder);
    const naming = generatedOutputName(app, title, { folder, fallback: "module-result" });
    // Read after asynchronous preparation. Freshness and privacy must come
    // from the same source bytes immediately before creating the report.
    const source = await app.vault.read(file as never);
    if (computeVaultRevision(source) !== revision) {
      throw new Error(`${file.basename} changed after the run. Run ${config.label} again before saving.`);
    }
    const metadata = parseSourceFrontmatter(source);
    if (metadata.present && !metadata.frontmatter) {
      throw new Error("Cannot read the source frontmatter privacy classification. Repair it and run the module again before saving.");
    }
    const note = buildOperationReportNote({
      operationName: "local-module-run",
      title,
      status: run.result.warnings.length ? "warning" : "succeeded",
      summary: `Completed ${config.label} on ${plasmid.name}.`,
      source: `Module: ${config.label} (${config.id})`,
      by: "user",
      completedAt: run.result.completedAt,
      subject: { name: plasmid.name, type: "plasmid", path: file.path },
      isPrivate: isResearchFrontmatterPrivate(metadata.frontmatter ?? {}),
      warnings: run.result.warnings,
      sections: [
        { title: "Source", body: `Source: [[${file.path}]] · 1..${plasmid.length} · Revision: ${revision}` },
        { title: "Module output", body: fenceModuleOutput(output) },
      ],
    });
    await app.vault.create(naming.filePath, note);
    return naming.filePath;
  } finally {
    lease.release();
  }
}

export interface DoiLookup {
  ok: true;
  doi: string;
  work: CrossrefWorkResponse;
  citation: ResearchCitation;
}

/** Crossref accepts a percent-encoded DOI as one path segment. */
export function doiModuleInput(doi: string): string {
  return encodeURIComponent(doi);
}

export async function lookupDoiWithModule(
  app: App,
  config: LocalModuleConfig,
  doiInput: string,
  signal?: AbortSignal,
  readCurrentConfig?: () => LocalModuleConfig | undefined,
): Promise<DoiLookup | ModuleWorkflowFailure> {
  const doi = normalizeDoiInput(doiInput);
  if (!doi) return { ok: false, message: "Enter a DOI such as 10.1093/molbev/mst010." };
  const result = await runLocalModuleCommand(config, { text: doiModuleInput(doi) }, {
    requireLocalApproval: true,
    vaultRoot: getLocalModuleVaultRoot(app.vault.adapter),
    signal,
    readCurrentConfig,
  });
  if (!result.ok) {
    const detail = [result.errors.join("; "), result.stderr].filter(Boolean).join(" ").trim();
    return {
      ok: false,
      message: /\b404\b/.test(detail)
        ? `Crossref has no record for ${doi}. Check the DOI and try again.`
        : `The lookup did not finish: ${detail || "no details."}`,
    };
  }
  let work: CrossrefWorkResponse;
  try {
    work = JSON.parse(result.outputText) as CrossrefWorkResponse;
  } catch {
    return { ok: false, message: "Crossref sent a reply MolBio could not read. Try again later." };
  }
  const citation = crossrefWorkToCitation(work);
  if (normalizeDoiInput(citation.doi) !== doi) {
    return { ok: false, message: `Crossref answered for a different DOI (${citation.doi ?? "none"}). Nothing was saved.` };
  }
  return { ok: true, doi, work, citation };
}

/** Create the literature note for a looked-up paper. Returns the new path. */
export async function saveLiteratureNote(app: App, lookup: DoiLookup): Promise<string> {
  const draft = buildArticleNoteDraft(lookup.work, {
    source: "Crossref (MolBio DOI lookup)",
    createdAt: new Date().toISOString(),
  });
  const folder = generatedFolder(app, "Research");
  await ensureGeneratedOutputFolder(app, folder);
  // The draft's file name, in this vault's research folder.
  const fileName = draft.suggestedPath.split("/").pop()!.replace(/\.md$/i, "");
  const naming = generatedOutputName(app, fileName, { folder, fallback: "literature-note" });
  await app.vault.create(naming.filePath, draft.markdown);
  return naming.filePath;
}

export function describeCitation(citation: ResearchCitation): string {
  const authors = citation.authors ?? [];
  const lead = authors[0]?.family ?? authors[0]?.name;
  const byline = lead ? `${lead}${authors.length > 1 ? " et al." : ""}` : "";
  return [byline, citation.journal, citation.year ? String(citation.year) : ""].filter(Boolean).join(" · ");
}

/** MSA selector profile IDs include the module namespace, unlike config IDs. */
export function msaBackendIdForModule(config: Pick<LocalModuleConfig, "id">): string {
  return `module:${config.id}`;
}
