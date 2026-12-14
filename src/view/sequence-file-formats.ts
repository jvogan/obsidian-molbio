import type { Plugin } from "obsidian";

/** Unambiguous sequence filenames that can open directly in the vault.
 * The dedicated import dialogs can also review text files with a known format. */
export const FASTA_FILE_EXTENSIONS = ["fa", "fasta", "fna", "fas", "ffn", "frn"];
export const MSA_FASTA_FILE_EXTENSIONS = [...FASTA_FILE_EXTENSIONS, "faa"];
export const MSA_ALIGNMENT_FILE_EXTENSIONS = [
  "aln", "clustal", "clw", "sto", "stk", "stockholm", ...MSA_FASTA_FILE_EXTENSIONS, "afa",
];
export const MAX_MSA_IMPORT_FILE_BYTES = 1_000_000;
export const FASTA_IMPORT_EXTENSIONS = [...FASTA_FILE_EXTENSIONS, "faa", "txt"];
export const GENBANK_FILE_EXTENSIONS = ["gb", "gbk", "genbank", "gbff"];
export const GENBANK_IMPORT_EXTENSIONS = [...GENBANK_FILE_EXTENSIONS, "txt"];
export const SEQUENCE_TABLE_EXTENSIONS = ["csv", "tsv", "xlsx"];

/** Keep the other opener when a community plugin already owns an extension. */
export function registerAvailableFileExtensions(plugin: Pick<Plugin, "registerExtensions">, extensions: readonly string[], viewType: string): void {
  for (const extension of extensions) {
    try {
      plugin.registerExtensions([extension], viewType);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `Attempting to register an existing file extension "${extension}"`) throw error;
    }
  }
}
