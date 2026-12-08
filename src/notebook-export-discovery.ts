/**
 * Bounded, permissive frontmatter hints used only to discover export roots.
 * Strict YAML parsing still occurs for every reachable note before export.
 *
 * Identity-bearing keys are deliberately column-zero only. Nested YAML must
 * never masquerade as top-level `type`, `molbio_id`, privacy, or lineage.
 */

/** One package boundary for UI and agent plans. Projects and experiments own
 * their linked parts. Other notes contribute only declared parts or inputs;
 * their prose links (including project backlinks) are not package membership.
 * Privacy scanning deliberately retains the wider graph. */
export function notebookExportLinkInclusion(
  object: { kind: string; exportMetadata?: { objectType?: string } },
  relation: string,
  context: { isRoot?: boolean; targetKind?: string } = {},
): { reason: string; required: boolean } | undefined {
  const key = relation.trim().toLowerCase();
  if (["derived-from", "parent", "parents"].includes(key)) return { reason: "Parent of", required: true };
  if (["input", "inputs", "source", "source-note", "source-notes", "template", "plasmid", "uses-plasmid"].includes(key)) {
    return { reason: "Input to", required: true };
  }
  if (["uses", "uses-primer", "uses-protocol", "protocol", "has-stock", "has-part", "contains", "part", "evidence", "output"].includes(key)) {
    return { reason: "Part of", required: false };
  }
  if (["project", "projects", "part-of", "belongs-to", "backlink", "mentions"].includes(key)) return undefined;
  if (context.targetKind === "project" && object.kind !== "project") return undefined;
  const kind = object.exportMetadata?.objectType;
  if ((!kind || kind === "research") && ["project", "experiment"].includes(object.kind)) {
    return { reason: "Linked from", required: false };
  }
  // A deliberately selected note may share its own linked records (including
  // the existing Add record type flow), but a project backlink is never a part.
  if (context.isRoot && context.targetKind !== "project") return { reason: "Linked from", required: false };
  return undefined;
}

export function extractLightweightExportFrontmatter(content: string): Record<string, unknown> | undefined {
  const match = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*\r?\n|$)/);
  if (!match) return undefined;
  if (/^\s*[\[{]/.test(match[1])) {
    if (match[1].length > 65_536) return undefined;
    try {
      const value = JSON.parse(match[1]);
      return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
    } catch { return undefined; }
  }
  // Although discovery currently reads a narrow allowlist, frontmatter keys
  // are user-controlled and this helper returns the full lightweight map.
  // Define keys explicitly so `constructor`/`prototype` remain plain data
  // without changing the conventional object shape returned to callers.
  const result: Record<string, unknown> = {};
  const setResult = (key: string, value: unknown): void => {
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  const lines = match[1].split(/\r?\n/);
  // A top-level block list owns only directly following indented list items.
  // Nested mapping keys are ignored rather than flattened into discovery.
  for (let index = 0; index < lines.length; index += 1) {
    const field = lines[index].match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*$/);
    if (!field) continue;
    const items: unknown[] = [];
    while (index + 1 < lines.length) {
      const item = lines[index + 1].match(/^[ \t]+-\s+(.*?)\s*$/);
      if (!item) break;
      index += 1;
      items.push(parseLightweightExportFrontmatterValue(item[1]));
    }
    if (items.length > 0) setResult(field[1], items);
  }
  for (const line of lines) {
    const field = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/);
    if (!field) continue;
    const value = field[2].trim();
    if (!value) continue;
    setResult(field[1], parseLightweightExportFrontmatterValue(value));
  }
  return result;
}

function parseLightweightExportFrontmatterValue(value: string): unknown {
  const clean = stripLightweightYamlComment(value).trim();
  if (!clean) return undefined;
  const quoted = clean.match(/^("|')(.*)\1$/);
  if (quoted) return quoted[2];
  if (/^true$/i.test(clean)) return true;
  if (/^false$/i.test(clean)) return false;
  if (/^(?:null|~)$/i.test(clean)) return undefined;
  if (clean.startsWith("[") && clean.endsWith("]") && !clean.startsWith("[[")) {
    return splitLightweightInlineList(clean.slice(1, -1)).map(parseLightweightExportFrontmatterValue);
  }
  return clean;
}

/**
 * Remove a YAML inline comment without treating a quoted `#`, a wikilink
 * heading, or content inside an inline list as a comment. YAML requires the
 * comment marker to be separated from a plain scalar, so `sample#1` remains
 * data while `sample # note` is trimmed.
 */
function stripLightweightYamlComment(value: string): string {
  let quote = "";
  let squareDepth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote === '"' && character === "\\") {
      index += 1;
      continue;
    }
    if (quote === "'" && character === "'" && value[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      if (!quote) quote = character;
      else if (quote === character) quote = "";
      continue;
    }
    if (quote) continue;
    if (character === "[") squareDepth += 1;
    else if (character === "]" && squareDepth > 0) squareDepth -= 1;
    else if (
      character === "#"
      && squareDepth === 0
      && (index === 0 || /\s/u.test(value[index - 1]))
    ) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value;
}

function splitLightweightInlineList(value: string): string[] {
  const items: string[] = [];
  let item = "";
  let quote = "";
  let squareDepth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote === '"' && character === "\\" && index + 1 < value.length) {
      item += character + value[index + 1];
      index += 1;
    } else if (quote === "'" && character === "'" && value[index + 1] === "'") {
      item += "''";
      index += 1;
    } else if ((character === '"' || character === "'") && (!quote || quote === character)) {
      quote = quote ? "" : character;
      item += character;
    } else if (!quote && character === "[") {
      squareDepth += 1;
      item += character;
    } else if (!quote && character === "]" && squareDepth > 0) {
      squareDepth -= 1;
      item += character;
    } else if (character === "," && !quote && squareDepth === 0) {
      if (item.trim()) items.push(item.trim());
      item = "";
    } else {
      item += character;
    }
  }
  if (item.trim()) items.push(item.trim());
  return items;
}
