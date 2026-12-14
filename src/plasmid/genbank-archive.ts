import { readGenBankArchiveEvidence } from "../../addons/gbrain/src/genbank-archive-privacy.mjs";

/** Historical import bytes, deliberately separate from Plasmid and Feature. */
export interface GenBankArchive {
  version: 1;
  originalText: string;
  unrenderedCount: number;
}

export const GENBANK_ARCHIVE_INFO = "molbio-genbank-original";
export const isMultipartImportWarning = (warning: string): boolean =>
  /^Skipped feature .*unsupported disjoint or multipart location:/.test(warning);

export function genBankArchiveSummary(count: number): string {
  return `Original GenBank import · ${count} multipart annotation${count === 1 ? "" : "s"} retained`;
}

/** Import summaries distinguish active read-only records from archive-only locations. */
export function genBankImportSummary(archiveCount: number, retainedCount: number): string {
  const omitted = Math.max(0, archiveCount - retainedCount);
  return `${retainedCount} multipart annotation${retainedCount === 1 ? "" : "s"} retained read-only` +
    (omitted ? ` · ${omitted} kept only in the original import` : "");
}

export function genBankExportDisclosure(archive: GenBankArchive, original: boolean, activeCount = 0): string {
  const omitted = Math.max(0, archive.unrenderedCount - activeCount);
  return original
    ? "Original import excludes later edits."
    : omitted ? `${omitted} multipart annotation${omitted === 1 ? " is" : "s are"} omitted from the current export.` : "";
}

/**
 * CommonMark fence longer than every backtick run, including inline runs.
 * A length header distinguishes original trailing newlines from our separator.
 * The raw payload preserves every UTF-16 code unit (BOM and CR/LF included).
 * Append after other note serialization so newline normalization cannot touch it.
 */
export function appendGenBankArchive(note: string, archive?: GenBankArchive): string {
  if (!archive) return note;
  let longest = 2;
  for (const run of archive.originalText.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  const header = JSON.stringify({ version: 1, unrenderedCount: archive.unrenderedCount, originalLength: archive.originalText.length });
  return `${note}\n${fence}${GENBANK_ARCHIVE_INFO}\n${header}\n${archive.originalText}\n${fence}\n`;
}

/** Read only real top-level fences; ignore archive-looking text in other blocks. */
export function readGenBankArchive(note: string): GenBankArchive | undefined {
  const lines = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let fence: { marker: string; length: number } | undefined;
  for (const match of note.matchAll(lines)) {
    const line = match[1];
    if (fence) {
      if (new RegExp(`^ {0,3}${fence.marker}{${fence.length},}[ \\t]*$`).test(line)) fence = undefined;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (!opening) continue;
    fence = { marker: opening[1][0], length: opening[1].length };
    if (opening[2].trim() !== GENBANK_ARCHIVE_INFO) continue;
    const headerStart = match.index! + match[0].length;
    const headerEnd = note.indexOf("\n", headerStart);
    if (headerEnd < 0) return undefined;
    try {
      const header = JSON.parse(note.slice(headerStart, headerEnd));
      if (header.version !== 1 || !Number.isSafeInteger(header.unrenderedCount) || header.unrenderedCount < 1
        || !Number.isSafeInteger(header.originalLength) || header.originalLength < 0) return undefined;
      const start = headerEnd + 1;
      const end = start + header.originalLength;
      const closing = note.slice(end).match(/^\r?\n(`{3,}|~{3,})[ \t]*(?:\r?\n|$)/);
      if (!closing || closing[1][0] !== fence.marker || closing[1].length < fence.length) return undefined;
      return { version: 1, unrenderedCount: header.unrenderedCount, originalText: note.slice(start, end) };
    } catch { return undefined; }
  }
  return undefined;
}

/** Privacy evidence uses bounded fences even if newline conversion invalidated the byte count.
 * This recovery is deliberately separate from strict Original import export. */
export function readGenBankArchives(note: string): GenBankArchive[] {
  return readGenBankArchiveEvidence(note).archives as GenBankArchive[];
}

/** Obsidian uses this processor in reading view and Live Preview. */
export function renderGenBankArchive(source: string, el: HTMLElement): void {
  let count: number | undefined;
  try {
    const header = JSON.parse(source.split(/\r?\n/, 1)[0]);
    if (header.version === 1 && Number.isSafeInteger(header.unrenderedCount) && header.unrenderedCount > 0) count = header.unrenderedCount;
  } catch { /* Keep malformed archives compact too. */ }
  el.replaceChildren();
  el.textContent = count === undefined ? "Original GenBank import · archive needs review" : genBankArchiveSummary(count);
}
