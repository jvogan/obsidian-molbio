/** Desktop sequence file import shared by Home, the Workbench, the plasmid panel and the file picker. */
import { TFile, type App } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { parseGenBank } from "../plasmid/genbank";
import { parseSnapGeneDna } from "../plasmid/snapgene";
import { DEFAULT_FASTA_IMPORT_TOPOLOGY, fastaHeaderTopology, fastaRecordToPlasmid, parseFasta } from "../plasmid/fasta";
import { buildWorkbenchPlasmidNote, formatSequenceImportWarnings } from "../plasmid/workbench-note";
import type { ParserWorkerClient } from "../parser-worker-client";
import { isAgentLedgerPath } from "../agent-write-ledger";
import { configuredImportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, sanitizeVaultSegment } from "../vault-names";
import { prepareImportedPlasmidIdentity, withImportedPlasmidWrite } from "../vault-utils";
import { notify } from "../util/notify";
import { logActivity } from "./activity-log";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { syncPlasmidMetadata } from "./dataview-sync";
import { importFileSizeError } from "./import-file-size";
import { FASTA_FILE_EXTENSIONS, GENBANK_FILE_EXTENSIONS, SEQUENCE_TABLE_EXTENSIONS } from "./sequence-file-formats";
import { reviewPlainTextSequenceTable, reviewSequenceTable, type ReviewedSequenceTable } from "./sequence-table-import";
import { readDiskSequenceText } from "./genbank-file";
import { selectDialog, writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { genBankImportAliases, genBankImportFeatureCount, genBankImportName, prepareGenBankImport } from "./genbank-import";
import {
  fastaFileNoteName, fastaRecordOrigin, findSequenceFileNote, genBankFileNoteName, sequenceFileNoteFrontmatter, sequenceFileSourceLabel, withSequenceFileWrite,
  type SequenceFileOrigin,
} from "./sequence-file-note";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";

import { registerSequenceFileDrop as registerBaseFileDrop } from "./sequence-file-drop-target";
import { isSangerTraceName, type MsaBuilderLaunch } from "./msa-open-menu";
import { getMolBioPlugin } from "../plugin-id";

/**
 * Open the Sanger builder through the plugin, which loads it on first use, with
 * `reference` (a plasmid note) as the starting reference when it has bases.
 */
export async function launchMsaBuilder(app: App, launch: MsaBuilderLaunch, reference?: TFile | null): Promise<boolean> {
  const plugin = getMolBioPlugin<{ launchMsaBuilder?: (launch: MsaBuilderLaunch, reference?: TFile | null) => Promise<boolean> }>(
    (app as unknown as { plugins?: { plugins?: Record<string, { launchMsaBuilder?: (launch: MsaBuilderLaunch, reference?: TFile | null) => Promise<boolean> }> } } ).plugins?.plugins,
  );
  if (!plugin?.launchMsaBuilder) {
    notify.warn("Could not open the Sanger MSA builder. Check that MolBio is enabled.");
    return false;
  }
  return plugin.launchMsaBuilder(launch, reference);
}

/** Folders hold at most this many traces in one drop; a larger folder is cut off with a notice. */
const MAX_FOLDER_TRACES = 96;

/** Entries of the drop being handled. The browser lets a handler read them only during the drop event. */
let droppedEntries: FileSystemEntry[] = [];

/**
 * Accept desktop file drops on `host`. As the shared drop target does, plus a
 * dropped folder's entries are kept for the import, so its traces can be read.
 */
export function registerSequenceFileDrop(
  owner: Parameters<typeof registerBaseFileDrop>[0],
  host: HTMLElement,
  onFiles: (files: FileList) => void,
  acceptsFiles?: () => boolean,
): () => void {
  const keepEntries = (event: DragEvent): void => {
    const items = event.dataTransfer?.items;
    droppedEntries = items ? Array.from(items).map((item) => item.webkitGetAsEntry?.() ?? null).filter((entry): entry is FileSystemEntry => entry !== null) : [];
    // The import reads these in this same event; they are never kept for a later drop.
    setTimeout(() => { droppedEntries = []; }, 0);
  };
  host.addEventListener("drop", keepEntries, true);
  const stop = registerBaseFileDrop(owner, host, onFiles, acceptsFiles);
  return () => {
    host.removeEventListener("drop", keepEntries, true);
    stop();
  };
}

/** The trace files inside a dropped folder, to a bounded depth and count. */
async function traceFilesInFolder(entry: FileSystemEntry, found: File[], depth = 0): Promise<void> {
  // One past the cap is collected, so the caller can tell a folder of exactly 96 from one with more.
  if (found.length > MAX_FOLDER_TRACES) return;
  if (entry.isFile) {
    if (isSangerTraceName(entry.name)) found.push(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)));
    return;
  }
  if (!entry.isDirectory || depth > 4) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) return;
    for (const child of batch) await traceFilesInFolder(child, found, depth + 1);
  }
}

/**
 * Two or more traces, or a folder holding any, belong in the Sanger builder as
 * one set, not in one trace dialog after another. Returns the dropped files
 * the sequence import still has to handle.
 */
async function routeTraceDrop(app: App, files: File[], entries: FileSystemEntry[]): Promise<File[]> {
  const folders = entries.filter((entry) => entry.isDirectory);
  const folderNames = new Set(folders.map((entry) => entry.name));
  // A dropped folder also arrives as a file with no readable content.
  const loose = folderNames.size ? files.filter((file) => !folderNames.has(file.name)) : files;
  const traces = loose.filter((file) => isSangerTraceName(file.name));
  const fromFolders: File[] = [];
  for (const folder of folders) {
    try {
      await traceFilesInFolder(folder, fromFolders);
    } catch (error) {
      notify.warn(`Could not read the folder ${folder.name}: ${String((error as Error)?.message ?? error)}`);
    }
  }
  if (fromFolders.length > MAX_FOLDER_TRACES) {
    fromFolders.length = MAX_FOLDER_TRACES;
    notify.warn(`Added only the first ${MAX_FOLDER_TRACES} traces.`);
  }
  const all = [...traces, ...fromFolders];
  if (folders.length > 0 && fromFolders.length === 0) notify.warn(`No Sanger traces (.ab1 or .abi) in ${[...folderNames].join(", ")}.`);
  if (all.length < 2 && fromFolders.length === 0) return loose;
  await launchMsaBuilder(app, { initialFiles: all, initialStep: 1 }, resolveActivePlasmidFile(app));
  return loose.filter((file) => !isSangerTraceName(file.name));
}

/** A fresh native picker also allows selecting the same files again after a canceled review. */
export function pickSequenceFiles(app: App, host: HTMLElement, parserClient?: ParserWorkerClient): void {
  const input = host.ownerDocument.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = [...FASTA_FILE_EXTENSIONS, ...GENBANK_FILE_EXTENSIONS, ...SEQUENCE_TABLE_EXTENSIONS, "dna", "ab1", "abi", "txt"]
    .map(extension => `.${extension}`).join(",");
  input.addEventListener("change", () => {
    if (input.files?.length) void importDroppedSequenceFiles(app, host, input.files, parserClient);
  }, { once: true });
  input.click();
}

async function revealImportedNote(app: App, file: TFile): Promise<void> {
  try {
    await openCreatedPlasmidNote(app, file);
  } catch (error) {
    notify.error(`Saved ${file.path}, but could not open it`, error);
  }
}

/** Trace imports retain the existing review, binary storage and reference selection. */
async function reviewTraceFile(app: App, file: File): Promise<boolean> {
  const { ImportAb1Modal } = await import("./import-ab1-modal");
  return new Promise(resolve => {
    let imported = false;
    new ImportAb1Modal({
      app, initialFile: file,
      onImported: () => { imported = true; },
      onDismissed: () => resolve(imported),
    }).open();
  });
}

export async function importDroppedSequenceFiles(
  app: App,
  host: HTMLElement,
  droppedFiles: ArrayLike<File>,
  parserClient?: ParserWorkerClient,
): Promise<void> {
  // Chromium protects the drag data store once the drop handler yields, so the
  // files and any folder entries are taken before the first await.
  const entries = droppedEntries;
  droppedEntries = [];
  // Traces that belong in the Sanger builder go there; the rest are imported here.
  const files = await routeTraceDrop(app, Array.from(droppedFiles), entries);
  if (files.length === 0) return;
  const total = files.length;
  let imported = 0;
  let reopened = 0;
  let reused = 0;
  let reuseAll = false;
  const reuseAllLabel = "Reuse all unchanged matches";
  const recordFolders = new Set<string>();
  const chooseMatch = async (message: string, batch: boolean, changed = false): Promise<string | null> => {
    if (reuseAll && !changed) return reuseAllLabel;
    const choices = ["Open existing note", "New copy"];
    if (batch && !changed) choices.push(reuseAllLabel);
    const choice = await selectDialog(app, { title: "Already imported", message, choices, intake: true });
    if (choice === reuseAllLabel) reuseAll = true;
    return choice;
  };
  let traces = 0;
  let importedNoteNotice = "";
  let skipped = 0;

  // A chosen import destination applies to the drop too. With no preference,
  // preserve the drop target’s usual location beside the open note.
  const configured = configuredImportFolder(app);
  const activeFolder = folderPrefix(configured || resolveActivePlasmidFile(app)?.parent?.path);

  // A single persistent live region (role="status") reports multi-file import
  // progress. It is mounted above the panel, its text is updated in place per
  // file, and it is removed before the single completion notice is posted, so
  // per-file toasts neither stack over skip/error messages nor flood screen
  // readers with repeated announcements. Single-file drops show no band (the
  // final "Imported X" notice is enough).
  let progressEl: HTMLDivElement | null = null;
  if (total > 1) {
    progressEl = host.ownerDocument.createElement("div");
    progressEl.addClass("molbio-inline-status");
    progressEl.setAttribute("role", "status");
    progressEl.setAttribute("aria-live", "polite");
    progressEl.setText(`Importing 1 of ${total}: ${files[0].name}`);
    host.insertBefore(progressEl, host.firstChild);
  }

  const importFile = async (file: File): Promise<void> => {
    const extension = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase() ?? "";
    if (extension === "ab1" || extension === "abi") {
      if (await reviewTraceFile(app, file)) traces++;
      else skipped++;
      return;
    }

    // .dna files are binary: dispatch to the .dna parser before the text-format
    // branch so they never hit file.text().
    if (extension === "dna") {
      const sizeError = importFileSizeError(file.name, file.size, "snapgene");
      if (sizeError) {
        notify.warn(sizeError);
        skipped++;
        return;
      }
      let buffer: ArrayBuffer;
      try {
        buffer = await file.arrayBuffer();
      } catch {
        notify.warn(`Could not read ${file.name}. The file may be corrupted.`);
        skipped++;
        return;
      }
      const dnaResult = await parseSnapGeneDna(buffer, {
        defaultName: file.name.replace(/\.dna$/i, ""),
      });
      if (!dnaResult.ok) {
        notify.warn(`${file.name}: SnapGene parse failed — ${dnaResult.error}`);
        skipped++;
        return;
      }
      let { plasmid: dnaPlasmid } = dnaResult;
      await withImportedPlasmidWrite(app, dnaPlasmid, async () => {
        const dnaSafe = dnaPlasmid.name.replace(/[\\/:*?"<>|]/g, "_") || "Imported plasmid";
        const dnaDesired = `${activeFolder}${dnaSafe}.md`;
        const dnaPath = findUnusedVaultPath(app, dnaDesired);
        try {
          if (configured) await ensureGeneratedOutputFolder(app, configured);
          const importedDna = await prepareImportedPlasmidIdentity(app, dnaPlasmid, dnaPath);
          dnaPlasmid = importedDna.plasmid;
          const dnaBody = dedupeWorkbenchSummary(buildWorkbenchPlasmidNote(dnaPlasmid, {
            mode: "imported",
            source: file.name,
            importWarnings: dnaResult.warnings,
            extraFrontmatter: { ...plasmidAliasFrontmatter(app, dnaPath, dnaPlasmid.name), ...importedDna.extraFrontmatter },
          }));
          const created = await app.vault.create(dnaPath, dnaBody);
          if (dnaPath !== dnaDesired) {
            notify.ok(`${file.name}: filename in use — saved as "${dnaPath}".`);
          }
          if (created instanceof TFile) {
            await logActivity(
              app,
              created,
              "import-snapgene",
              `${dnaPlasmid.name} from ${file.name} (${dnaPlasmid.length.toLocaleString()} bp)`,
              "user",
              {
                operationId: "import-snapgene",
                outputNotePath: dnaPath,
                resultStatus: "succeeded",
              },
            );
            try {
              await syncPlasmidMetadata(app, created, dnaPlasmid);
            } catch (err) {
              console.warn("MolBio: failed to sync drag/drop .dna metadata", err);
            }
          }
          if (importedDna.notice) notify.ok(importedDna.notice);
          await revealImportedNote(app, created);
          imported++;
          importedNoteNotice = `Imported "${dnaPlasmid.name}" → ${dnaPath}.`;
        } catch (err) {
          notify.error(`Failed to create note for ${file.name}`, err);
          skipped++;
        }
      });
      return;
    }

    let reviewedTable: ReviewedSequenceTable | null = null;
    if (SEQUENCE_TABLE_EXTENSIONS.includes(extension)) {
      try { reviewedTable = await reviewSequenceTable(app, file); }
      catch (error) { notify.error(`Review ${file.name}`, error); skipped++; return; }
      if (!reviewedTable) { skipped++; return; }
    }
    let isGenBank = GENBANK_FILE_EXTENSIONS.includes(extension);
    const isFasta = FASTA_FILE_EXTENSIONS.includes(extension) || !!reviewedTable;
    const detectText = extension === "txt";

    if (!isGenBank && !isFasta && !detectText) {
      notify.warn(extension === "faa"
        ? `${file.name}: this is a protein FASTA file. A plasmid note requires nucleotide FASTA.`
        : `${file.name}: choose a nucleotide FASTA, GenBank, CSV, TSV, XLSX, SnapGene (.dna), or Sanger trace (.ab1, .abi) file.`);
      skipped++;
      return;
    }

    const sizeError = reviewedTable ? null : importFileSizeError(file.name, file.size, isGenBank ? "genbank" : "fasta");
    if (sizeError) {
      notify.warn(sizeError);
      skipped++;
      return;
    }

    let text = "";
    try {
      if (!reviewedTable) text = await readDiskSequenceText(file);
    } catch {
      notify.warn(`Could not read ${file.name}. The file may be corrupted or in an unsupported format.`);
      skipped++;
      return;
    }

    if (detectText) {
      // Only an explicit header can distinguish a sequence from arbitrary plain text.
      const firstToken = /^[^\S\r\n]*([^;\s]\S*)/m.exec(text)?.[1];
      if (!firstToken?.startsWith(">") && firstToken !== "LOCUS") {
        try {
          const table = await reviewPlainTextSequenceTable(app, file, text);
          if (table === undefined) {
            notify.warn(`${file.name}: expected a FASTA header (>), a GenBank LOCUS line, or a tab-delimited Name and Sequence table.`);
          }
          if (!table) { skipped++; return; }
          reviewedTable = table;
        } catch (error) {
          notify.error(`Review ${file.name}`, error);
          skipped++;
          return;
        }
      }
      isGenBank = firstToken === "LOCUS";
    }

    if (isGenBank) {
      const outcome = await importDroppedGenBank(app, file, text, activeFolder, message => chooseMatch(message, total > 1), parserClient);
      if (outcome.kind !== "skipped") {
        if (outcome.kind === "reused") reused++;
        else if (outcome.kind === "opened") reopened++;
        else imported++;
        importedNoteNotice = outcome.notice;
      } else {
        skipped++;
      }
    } else {
      // FASTA
      const result = reviewedTable ? { ok: true, records: reviewedTable.rows.map(row => row.record), errors: [], warnings: [] } : parserClient
        ? await parserClient.parse("fasta", text)
        : parseFasta(text);
      if (!result.ok || result.records.length === 0) {
        notify.warn(`${file.name}: parse failed — ${result.errors.join("; ")}`);
        skipped++;
        return;
      }
      if (result.errors.length) {
        skipped += result.errors.length;
        const first = result.errors[0].split("\n")[0];
        notify.warn(`${file.name}: ${result.errors.length} FASTA record${result.errors.length === 1 ? "" : "s"} skipped. ${first}`);
      }
      for (const [recordIndex, record] of result.records.entries()) {
        // Honor the explicit header tag used by the import dialog and bridge.
        // Ask about long untagged sequences, which may be plasmids.
        let topology = reviewedTable?.rows[recordIndex].topology ?? fastaHeaderTopology(record.header);
        if (topology === undefined && record.sequence.length > 2000) {
          const chosen = await selectDialog(app, {
            title: "Sequence topology",
            message: `"${record.name}" is ${record.sequence.length.toLocaleString()} bp. FASTA has no topology field — is this sequence linear or circular?`,
            choices: ["Linear", "Circular"],
            intake: true,
          });
          if (chosen === null) {
            skipped++;
            continue;
          }
          topology = chosen === "Circular" ? "circular" : "linear";
        }
        let plasmid: Plasmid;
        try {
          plasmid = fastaRecordToPlasmid(record, topology ?? DEFAULT_FASTA_IMPORT_TOPOLOGY);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notify.warn(`${file.name}: skipped FASTA record "${record.name || "(unnamed)"}" — ${message}`);
          skipped++;
          continue;
        }
        const origin = fastaRecordOrigin({ filename: file.name }, recordIndex, result.records);
        if (reviewedTable) {
          origin.tableSheet = reviewedTable.sheet;
          origin.tableRow = reviewedTable.rows[recordIndex].rowNumber;
          origin.sharesBases = false; // The table's physical row is part of its identity.
        }
        await withSequenceFileWrite(app, origin, async () => {
          const tie = { several: false, unreadable: false };
          const existing = await findSequenceFileNote(app, origin, plasmid, undefined, false, tie);
          if (tie.unreadable) {
            notify.warn(`Could not check all existing notes for ${file.name}. Try the import again.`);
            skipped++;
            return;
          }
          if (existing) {
            const topologyChanged = topology !== undefined && existing.topology !== plasmid.topology;
            const changed = existing.originChanged || topologyChanged;
            const choice = await chooseMatch(
              `This record matches ${existing.file.path}${existing.originChanged ? "; its current sequence differs from the imported record" : ""}${topologyChanged ? "; its topology differs from the imported record" : ""}.`,
              total > 1 || result.records.length > 1, changed,
            );
            if (choice === null) { skipped++; return; }
            if (choice !== "New copy") {
              const recheck = { several: false, unreadable: false };
              const current = await findSequenceFileNote(app, origin, plasmid, undefined, false, recheck);
              if (recheck.unreadable || current?.file !== existing.file || current.originChanged !== existing.originChanged || current.topology !== existing.topology) {
                notify.warn("The matching notes changed. Try the import again."); skipped++; return;
              }
              if (result.records.length > 1) recordFolders.add(existing.file.path.split("/").slice(0, -1).join("/") || "vault root");
              if (choice === reuseAllLabel) { reused++; return; }
              await openCreatedPlasmidNote(app, existing.file);
              reopened++;
              importedNoteNotice = `Opened "${existing.file.basename}".`;
              return;
            }
          }
          const safeName = reviewedTable ? sanitizeVaultSegment(record.name, "imported-sequence") : fastaFileNoteName(record.name, file.name);
          const desiredPath = `${activeFolder}${safeName}.md`;
          const notePath = findUnusedVaultPath(app, desiredPath);
          const body = dedupeWorkbenchSummary(buildWorkbenchPlasmidNote(plasmid, {
            mode: "imported",
            source: sequenceFileSourceLabel(origin),
            extraFrontmatter: { ...plasmidAliasFrontmatter(app, notePath, record.name), ...sequenceFileNoteFrontmatter(origin, false) },
          }));
          try {
            if (configured) await ensureGeneratedOutputFolder(app, configured);
            const created = await app.vault.create(notePath, body);
            if (notePath !== desiredPath) {
              notify.ok(`${record.name}: filename in use — saved as "${notePath}".`);
            }
            if (created instanceof TFile) {
              await logActivity(
                app,
                created,
                "import-fasta",
                `${plasmid.name} from ${file.name} (${plasmid.length.toLocaleString()} bp)`,
                "user",
                {
                  operationId: "import-fasta",
                  outputNotePath: notePath,
                  resultStatus: "succeeded",
                },
              );
              try {
                await syncPlasmidMetadata(app, created, plasmid);
              } catch (err) {
                console.warn("MolBio: failed to sync drag/drop FASTA metadata", err);
              }
            }
            if (result.records.length === 1) {
              await revealImportedNote(app, created);
            }
            imported++;
            if (result.records.length > 1) recordFolders.add(activeFolder.replace(/\/$/, "") || "vault root");
            importedNoteNotice = `Imported "${plasmid.name}" → ${notePath}.`;
          } catch (err) {
            notify.error(`Failed to create note for ${record.name}`, err);
            skipped++;
          }
        }).catch(error => {
          notify.error(`Could not import ${record.name} from ${file.name}`, error);
          skipped++;
        });
      }
    }
  };

  for (const [index, file] of files.entries()) {
    progressEl?.setText(`Importing ${index + 1} of ${total}: ${file.name}`);
    try {
      await importFile(file);
    } catch (error) {
      notify.error(`Could not import ${file.name}`, error);
      skipped++;
    }
  }

  // Remove the inline progress band before posting the completion notice: the
  // band exists only during the loop.
  if (progressEl) {
    progressEl.remove();
  }

  if (total > 1 || reused > 0 || imported + reopened + skipped + traces > 1) {
    const destinations = recordFolders.size ? ` Notes in ${[...recordFolders].join(", ")}.` : "";
    notify.ok(`Import complete: ${imported} created, ${traces ? `${traces} trace${traces === 1 ? "" : "s"} imported, ` : ""}${reopened ? `${reopened} opened, ` : ""}${reused ? `${reused} reused, ` : ""}${skipped} skipped.${destinations}`);
  } else if (imported + reopened === 1) {
    notify.ok(importedNoteNotice);
  }
}

/**
 * Strip the trailing duplicate "N bp sequence" fragment from a workbench-note
 * body produced by `buildWorkbenchPlasmidNote`.
 *
 * The summary line ships as
 *   "<prefix> on <date>. 2,686 bp, circular, 8 features, 2,686 bp sequence."
 * The trailing "2,686 bp sequence" repeats the length already stated by the
 * first chip ("2,686 bp"), so it is dropped and the sentence ends on the
 * feature count.
 *
 * The "no sequence." variant is left alone: it is informative ("this plasmid
 * ships without DNA letters") rather than a redundant length repeat. The regex
 * is anchored on the digit-only length pattern so the linear-vs-circular note's
 * free-form bp count never matches.
 *
 * Pure string post-processing keeps this scoped to file drops; the summary
 * string itself is built in `workbench-note.ts`.
 */
export function dedupeWorkbenchSummary(body: string): string {
  return body.replace(/, [\d,]+ bp sequence\./, ".");
}

/** "Notes/" for a folder path and "" for the vault root, which Obsidian reports as "/". */
function folderPrefix(path: string | undefined): string {
  const folder = (path ?? "").replace(/^\/+|\/+$/g, "");
  return folder ? `${folder}/` : "";
}

/**
 * The Import GenBank dialog's rule for a taken name: "<name> 2", "<name> 3". The note keeps its own name.
 * As for every drop, the agent ledger's path counts as taken before the ledger exists.
 */
function freeGenBankNotePath(app: App, folder: string, safe: string): string {
  const pathOf = (name: string) => `${folder}${name}.md`;
  const taken = (path: string) => isAgentLedgerPath(path, "ledger") || !!app.vault.getAbstractFileByPath(path);
  if (!taken(pathOf(safe))) return pathOf(safe);
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const ending = ` ${suffix}`;
    const candidate = `${safe.slice(0, 64 - ending.length).trimEnd()}${ending}`;
    if (!taken(pathOf(candidate))) return pathOf(candidate);
  }
  // Inside the agent ledger's own folder every name is reserved: save nothing rather than claim a ledger path.
  throw new Error(`No free note name for "${safe}" in ${folder || "the vault root"}.`);
}

/**
 * Save a GenBank file dropped from the desktop as the Import GenBank command
 * saves a file picked from the desktop: the same note name, file name,
 * properties, body, Activity record and metadata sync.
 * A matching existing note can be opened, or the person can request a new copy.
 * A name that is taken receives a numeric suffix.
 */
async function importDroppedGenBank(
  app: App,
  file: File,
  text: string,
  folder: string,
  chooseMatch: (message: string) => Promise<string | null>,
  parserClient?: ParserWorkerClient,
): Promise<{ kind: "created" | "opened" | "reused"; notice: string } | { kind: "skipped" }> {
  const result = parserClient
    ? await parserClient.parse("genbank", text)
    : parseGenBank(text);
  if (!result.ok || !result.plasmid) {
    notify.warn(`${file.name}: parse failed — ${result.errors.join("; ")}`);
    return { kind: "skipped" };
  }
  if (result.warnings.some(warning => warning.includes("multiple GenBank records"))) {
    const choice = await selectDialog(app, {
      title: "Multiple GenBank records",
      message: `${file.name} contains several records. Only the first can be imported from this file.`,
      choices: ["Import first record", "Skip file"], intake: true,
    });
    if (choice !== "Import first record") return { kind: "skipped" };
  }
  const prepared = prepareGenBankImport(result.plasmid, result.warnings);
  if (prepared.errors.length > 0) {
    notify.warn(`${file.name}: ${prepared.errors.join(" ")}`);
    return { kind: "skipped" };
  }
  const parsed = prepared.plasmid;
  const importName = genBankImportName(text, parsed);
  const noteName = genBankFileNoteName(text, result.plasmid, file.name);
  const origin: SequenceFileOrigin = { filename: file.name };
  let committed = parsed;
  let identityNotice = "";
  try {
    const resultOfWrite = await withSequenceFileWrite(app, origin, async () => {
      const tie = { several: false, unreadable: false };
      const existing = await findSequenceFileNote(app, origin, parsed, result.archive, true, tie);
      if (tie.unreadable) throw new Error("Could not check all existing notes. Try the import again.");
      if (existing) {
        const choice = await chooseMatch(`This file matches ${existing.file.path}.`);
        if (choice === null) return null;
        if (choice !== "New copy") {
          const recheck = { several: false, unreadable: false };
          const current = await findSequenceFileNote(app, origin, parsed, result.archive, true, recheck);
          if (recheck.unreadable || current?.file !== existing.file) throw new Error("The matching notes changed. Try the import again.");
          return { opened: existing.file, reuse: choice !== "Open existing note" };
        }
      }
      const target = await withImportedPlasmidWrite(app, parsed, async () => {
        if (folder) await ensureGeneratedOutputFolder(app, folder.replace(/\/$/, ""));
        return await writeVaultTextWithCollisionPromptBuilt(app, freeGenBankNotePath(app, folder, noteName), async (resolvedPath) => {
          const imported = await prepareImportedPlasmidIdentity(app, parsed, resolvedPath);
          identityNotice = imported.notice;
          committed = { ...imported.plasmid, name: importName };
          return buildWorkbenchPlasmidNote(committed, {
            source: sequenceFileSourceLabel(origin),
            mode: "imported",
            sequenceWarnings: prepared.warnings,
            importWarnings: prepared.importWarnings,
            archive: result.archive,
            extraFrontmatter: {
              ...plasmidAliasFrontmatter(app, resolvedPath, genBankImportAliases(parsed, importName)), ...imported.extraFrontmatter,
              ...sequenceFileNoteFrontmatter(origin, false),
            },
          });
        }, undefined, { createOnly: true });
      });
      return target ? { target } : null;
    });
    if (!resultOfWrite) return { kind: "skipped" };
    if (resultOfWrite.opened) {
      if (resultOfWrite.reuse) return { kind: "reused", notice: `Reused ${resultOfWrite.opened.path}.` };
      await openCreatedPlasmidNote(app, resultOfWrite.opened);
      return { kind: "opened", notice: `Opened "${resultOfWrite.opened.basename}".` };
    }
    const target = resultOfWrite.target!;
    const created = app.vault.getAbstractFileByPath(target);
    if (!(created instanceof TFile)) throw new Error(`Imported note is not available at ${target}.`);
    if (target !== `${folder}${noteName}.md`) {
      notify.ok(`${file.name}: filename in use — saved as "${target}".`);
    }
    if (identityNotice) notify.ok(identityNotice);
    const warningSummary = formatSequenceImportWarnings(prepared.warnings);
    if (warningSummary) notify.warn(warningSummary);
    const featureCount = genBankImportFeatureCount(parsed);
    await logActivity(
      app,
      created,
      "import-genbank",
      `${created.basename} — ${parsed.length.toLocaleString()} bp, ${featureCount} feature${featureCount === 1 ? "" : "s"}${parsed.sequence ? "" : " (no sequence)"}`,
      "user",
      {
        operationId: "import-genbank",
        outputNotePath: target,
        resultStatus: "succeeded",
      },
    );
    try {
      await syncPlasmidMetadata(app, created, committed);
    } catch (err) {
      console.warn("MolBio: failed to sync drag/drop GenBank metadata", err);
    }
    await revealImportedNote(app, created);
    return { kind: "created", notice: `Imported "${importName}" → ${target}.` };
  } catch (err) {
    notify.error(`Failed to create note for ${file.name}`, err);
    return { kind: "skipped" };
  }
}
