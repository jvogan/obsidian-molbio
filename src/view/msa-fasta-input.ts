/**
 * FASTA input for the MSA dialog: pasted text, loaded files and vault files
 * become one row per record, named from the record's header.
 */
import type { App, TFile } from "obsidian";
import { parseFasta } from "../plasmid/fasta";
import { MAX_MSA_IMPORT_FILE_BYTES, MSA_FASTA_FILE_EXTENSIONS } from "./sequence-file-formats";

export interface MsaFastaRow {
  name: string;
  sequence: string;
}

export interface MsaFastaRows {
  rows: MsaFastaRow[];
  /** Records the parser skipped, such as a header with no bases. */
  errors: string[];
}

export function isMsaFastaPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") && MSA_FASTA_FILE_EXTENSIONS.includes(path.slice(dot + 1).toLowerCase());
}

/**
 * Split FASTA text into rows. Returns null when no line starts with `>`, so
 * plain pasted bases stay one row. Gap characters stay in the sequence; the
 * dialog strips them before aligning.
 */
export function parseMsaFastaRows(text: string): MsaFastaRows | null {
  const normalized = text.replace(/^\uFEFF/, "").replace(/^[ \t]+/gm, "");
  if (!/^>/m.test(normalized)) return null;
  const parsed = parseFasta(normalized);
  return {
    rows: parsed.records.map((record) => ({ name: record.name, sequence: record.sequence })),
    errors: parsed.errors.map((error) => error.split("\n", 1)[0]),
  };
}

/**
 * Bases from a pasted row. A GenBank ORIGIN block keeps only its bases: the
 * ORIGIN line, the base number that starts each line and the closing `//` go,
 * as do spaces and gap dashes.
 */
export function msaPastedBases(text: string): string | null {
  const residues = text.replace(/^[ \t]*(?:ORIGIN\b.*|\d+(?=[ \t])|\/\/[ \t]*$)/gm, "").replace(/[\s-]/g, "");
  return /[^\x00-\x7F]/.test(residues) ? null : residues.toUpperCase();
}

export interface MsaVaultFastaFile {
  file: TFile;
  path: string;
  name: string;
  folder: string;
  rows: MsaFastaRow[];
  errors?: string[];
}

/** Read every vault FASTA file under the size cap that holds at least one record. */
export async function loadMsaVaultFastaFiles(app: App): Promise<MsaVaultFastaFile[]> {
  const files = app.vault.getFiles()
    .filter((file) => isMsaFastaPath(file.path) && file.stat.size <= MAX_MSA_IMPORT_FILE_BYTES)
    .sort((a, b) => a.path.localeCompare(b.path));
  const loaded: MsaVaultFastaFile[] = [];
  for (const file of files) {
    const path = file.path;
    const { size, mtime } = file.stat;
    let text: string;
    try {
      text = await app.vault.cachedRead(file);
    } catch {
      continue;
    }
    if (file.path !== path || file.stat.size !== size || file.stat.mtime !== mtime || text.length > MAX_MSA_IMPORT_FILE_BYTES) continue;
    const parsed = parseMsaFastaRows(text);
    if (!parsed || parsed.rows.length === 0) continue;
    loaded.push({ file, path, name: file.name, folder: file.parent?.path ?? "", rows: parsed.rows, errors: parsed.errors });
  }
  return loaded;
}
