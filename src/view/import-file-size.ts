import { DEFAULT_FASTA_PARSE_LIMITS } from "../plasmid/fasta";
import { DEFAULT_GENBANK_PARSE_LIMITS } from "../plasmid/genbank";
import { DEFAULT_SNAPGENE_PARSE_LIMITS } from "../plasmid/snapgene";

export type ImportFileFormat = "fasta" | "genbank" | "snapgene";

/**
 * File.size/stat.size is a byte count while the text parsers cap characters.
 * Using the parser limit as a byte ceiling is intentionally conservative: it
 * rejects before FileReader/vault.read allocates a text buffer, while the
 * parser remains the final authority after decoding.
 */
export const IMPORT_FILE_SIZE_LIMITS: Readonly<Record<ImportFileFormat, number>> = Object.freeze({
  fasta: DEFAULT_FASTA_PARSE_LIMITS.maxInputChars,
  genbank: DEFAULT_GENBANK_PARSE_LIMITS.maxInputChars,
  snapgene: DEFAULT_SNAPGENE_PARSE_LIMITS.maxInputBytes,
});

export function importFileSizeError(
  fileName: string,
  sizeBytes: number,
  format: ImportFileFormat,
): string | null {
  const limitBytes = IMPORT_FILE_SIZE_LIMITS[format];
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    return `${fileName} has invalid size.`;
  }
  if (sizeBytes <= limitBytes) return null;
  return `${fileName} is too large (${sizeBytes.toLocaleString()} bytes; limit ${limitBytes.toLocaleString()} bytes).`;
}
