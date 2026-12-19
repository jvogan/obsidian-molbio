import type { App, TFile } from "obsidian";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import { openEditorsDiffer } from "../util/open-note-editor";

const BACTERIAL_TRANSL_TABLE_NOTE = '[GenBank qualifier: ["transl_table","11"]]';

/** Compare the construct and its annotations independently of installed IDs and optional UniProt/bacterial-code annotations. */
export function sampleContents(plasmid: Plasmid): string {
  const annotations = plasmid.features.map(({ id: _id, uniprot: _uniprot, notes, ...feature }) => {
    const normalized = notes && notes !== BACTERIAL_TRANSL_TABLE_NOTE ? { ...feature, notes } : feature;
    return JSON.stringify(Object.fromEntries(Object.entries(normalized).sort()));
  }).sort();
  return JSON.stringify([plasmid.name, plasmid.sequence, plasmid.length, plasmid.topology, annotations, plasmid.multipart]);
}

export async function readCurrentSampleNote(app: App, file: TFile): Promise<string | null> {
  const path = file.path;
  try {
    const source = await app.vault.read(file);
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file || openEditorsDiffer(app, path, source)) return null;
    return source;
  } catch {
    return null;
  }
}

export async function matchesSample(app: App, file: TFile, expected: string): Promise<boolean> {
  const source = await readCurrentSampleNote(app, file);
  if (source == null) return false;
  try {
    const parsed = parsePlasmidBlock(extractPlasmidBlockBody(source));
    return parsed.ok && sampleContents(parsed.plasmid) === expected;
  } catch {
    return false;
  }
}
