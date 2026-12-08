/**
 * "Align with… (MSA)" in the file, folder and multi-selection menus: opens the MSA dialog with
 * a row for a plasmid or sequence note, one row per record of a FASTA file, or
 * every such note and FASTA file in a folder. Trace files (.ab1, .abi), a folder
 * that holds some, and a selection of them get "Build Sanger MSA…", which the
 * caller wires to the Sanger builder.
 */
import { TFile, TFolder, type App, type Menu, type TAbstractFile } from "obsidian";
import { getVaultNoteIndex } from "../vault-note-index";
import { isMsaFastaPath } from "./msa-fasta-input";
import { MSA_ALIGNMENT_FILE_EXTENSIONS } from "./sequence-file-formats";

/**
 * What the Sanger builder opens with; every field is optional. `targetNotePath`
 * is an existing alignment note to update in place, never a plasmid note.
 */
export interface MsaBuilderLaunch {
  initialStep?: 1 | 2;
  targetNotePath?: string;
  initialFiles?: File[];
  initialVaultPaths?: string[];
}

/** True for a Sanger trace file. */
export function isSangerTraceName(name: string): boolean {
  return /\.(?:ab1|abi)$/i.test(name);
}

/** True for a plasmid, sequence or protein note, a vault FASTA file, or a folder other than the vault root. */
export function isMsaMenuTarget(app: App, file: TAbstractFile): boolean {
  if (file instanceof TFolder) return !file.isRoot();
  if (!(file instanceof TFile)) return false;
  if (isMsaFastaPath(file.path)) return true;
  if (file.extension !== "md") return false;
  const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
  if (frontmatter?.["molbio-kind"] === "plasmid" || frontmatter?.["molbio-kind"] === "protein" || frontmatter?.type === "plasmid") return true;
  // Notes with a plasmid or sequence block, whatever their properties say.
  const entry = getVaultNoteIndex(app)?.get(file.path);
  return entry?.hasPlasmidBlock === true || /^```sequence\b/m.test(entry?.sourceText ?? "");
}

/** The trace files directly inside a folder, in the folder's own order. */
function tracesInFolder(folder: TFolder): TFile[] {
  return folder.children.filter((child): child is TFile => child instanceof TFile && isSangerTraceName(child.name));
}

function addBuildSangerMsaItem(menu: Menu, onClick: () => void): void {
  menu.addItem((item) => item.setTitle("Build Sanger MSA…").setIcon("audio-waveform").onClick(onClick));
}

export function addMsaMenuItem(
  app: App,
  menu: Menu,
  file: TAbstractFile,
  open: (sourcePaths: string[]) => void,
  openAlignment?: (file: TFile) => void,
  openTrace?: (file: TFile) => void,
  openTraces?: (files: TFile[]) => void,
): void {
  if (openAlignment && file instanceof TFile && MSA_ALIGNMENT_FILE_EXTENSIONS.includes(file.extension.toLowerCase())) {
    menu.addItem((item) => item
      .setTitle("Open alignment")
      .setIcon("align-start-horizontal")
      .onClick(() => openAlignment(file)));
  }
  if (openTrace && file instanceof TFile && isSangerTraceName(file.name)) {
    addBuildSangerMsaItem(menu, () => openTrace(file));
  }
  if (openTraces && file instanceof TFolder) {
    const traces = tracesInFolder(file);
    if (traces.length > 0) addBuildSangerMsaItem(menu, () => openTraces(traces));
  }
  if (isMsaMenuTarget(app, file)) {
    menu.addItem((item) => item
      .setTitle("Align with… (MSA)")
      .setIcon("list-tree")
      .onClick(() => open([file.path])));
  }
}

/** The multi-selection menu: traces start the Sanger builder, notes, FASTA files and folders open the MSA dialog together. */
export function addMsaFilesMenuItems(
  app: App,
  menu: Menu,
  files: TAbstractFile[],
  open: (sourcePaths: string[]) => void,
  openTraces?: (files: TFile[]) => void,
): void {
  const traces = files.filter((file): file is TFile => file instanceof TFile && isSangerTraceName(file.name));
  if (openTraces && traces.length > 0) addBuildSangerMsaItem(menu, () => openTraces(traces));
  const targets = files.filter((file) => isMsaMenuTarget(app, file));
  if (targets.length > 0) {
    menu.addItem((item) => item
      .setTitle("Align with… (MSA)")
      .setIcon("list-tree")
      .onClick(() => open(targets.map((file) => file.path))));
  }
}
