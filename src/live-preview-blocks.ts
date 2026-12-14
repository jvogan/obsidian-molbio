/**
 * Where the editor's parse must reach to render the MSA report block that opens
 * before `to` and closes after it, or 0 when no such block crosses `to`.
 *
 * Live Preview parses only about 2,000 characters past the viewport, and it
 * shows a fenced block as source until the parse reaches the closing fence. A
 * saved MSA report's block holds the aligned FASTA and runs far past the first
 * screen, so without this the note reopens as YAML.
 */
export function blockEndPastView(text: string, to: number): number {
  const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/gm;
  let open: RegExpExecArray | null = null;
  for (let line; (line = fence.exec(text));) {
    if (!open) {
      if (line.index >= to) return 0;
      open = line;
    } else if (line[1][0] === open[1][0] && line[1].length >= open[1].length && !line[2].trim()) {
      const end = line.index + line[0].length;
      if (end > to) return open[2].trim() === "molbio-msa" ? end : 0;
      open = null;
    }
  }
  return 0;
}
