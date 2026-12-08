export type WorkbenchMsaBlockKind = "molbio-sanger-msa" | "molbio-msa" | "sanger";

export interface WorkbenchMsaBlockSlice {
  kind: WorkbenchMsaBlockKind;
  body: string;
  /** Markdown prefix to preserve when inserting a body line. */
  bodyPrefix?: string;
  lineStart: number;
  lineEnd: number;
}

function normalizeWorkbenchMsaBlockKind(value: string | undefined): WorkbenchMsaBlockKind | null {
  const kind = (value ?? "").trim().toLowerCase();
  if (kind === "molbio-sanger-msa" || kind === "molbio-msa" || kind === "sanger") {
    return kind;
  }
  return null;
}

/**
 * Extract the MSA-family Markdown code blocks that can drive the Workbench.
 *
 * Saved MSA reports deliberately use four-backtick fences, so the scanner
 * must honor the opening fence length instead of assuming every block uses
 * exactly three backticks. Walking complete fenced blocks also prevents a
 * nested-looking triple fence inside a four-backtick block from ending the
 * report early.
 */
export function extractWorkbenchMsaBlockSlices(source: string): WorkbenchMsaBlockSlice[] {
  const lines = source.split(/\r?\n/);
  const blocks: WorkbenchMsaBlockSlice[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const opening = lines[lineIndex].match(/^((?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+))*[ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]+)?[^\r\n]*$/);
    if (!opening) continue;

    const fenceChar = opening[2][0];
    const fenceLength = opening[2].length;
    const quoteCount = (opening[1].match(/>/g) ?? []).length;
    // Lists become continuation indentation, including between quote markers.
    // Markdown tabs advance to the next four-column stop, not one character.
    let expandedPrefix = "";
    for (const char of opening[1]) expandedPrefix += char === "\t" ? " ".repeat(4 - expandedPrefix.length % 4) : char;
    const bodyPrefix = expandedPrefix.replace(/(?:[-+*]|\d+[.)])([ \t]+)/g, marker => " ".repeat(marker.length));
    const afterQuote = bodyPrefix.slice(bodyPrefix.lastIndexOf(">") + 1);
    const indent = (quoteCount ? afterQuote.replace(/^[ \t]?/, "") : afterQuote).length;
    const stripQuotes = (line: string): string | undefined => {
      for (let quote = 0; quote < quoteCount; quote++) {
        const marker = line.match(/^[ \t]*>[ \t]?/);
        if (!marker) return undefined;
        line = line.slice(marker[0].length);
      }
      return line;
    };
    let closingIndex = -1;
    for (let candidate = lineIndex + 1; candidate < lines.length; candidate++) {
      const closing = stripQuotes(lines[candidate])?.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (
        closing
        && closing[1][0] === fenceChar
        && closing[1].length >= fenceLength
      ) {
        closingIndex = candidate;
        break;
      }
    }
    if (closingIndex < 0) break;

    const kind = normalizeWorkbenchMsaBlockKind(opening[3]);
    if (kind) {
      const bodyLines = lines.slice(lineIndex + 1, closingIndex).map(line => stripQuotes(line) ?? line);
      const bodyIndent = bodyLines.reduce((minimum, line) => line.trim() ? Math.min(minimum, line.match(/^[ \t]*/)![0].length) : minimum, indent);
      blocks.push({
        kind,
        body: bodyLines.map(line => line.slice(Math.min(line.match(/^[ \t]*/)![0].length, bodyIndent))).join("\n"),
        bodyPrefix,
        lineStart: lineIndex,
        lineEnd: closingIndex,
      });
    }
    lineIndex = closingIndex;
  }

  return blocks;
}
