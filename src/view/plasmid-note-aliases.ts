import type { App } from "obsidian";

/**
 * Frontmatter that lets Obsidian's link suggester find a new plasmid note by
 * its construct name when the file is named differently (a collision suffix,
 * an underscored file name, or a generic name such as "Plasmid").
 *
 * Aliases already on the note at `path` (an overwrite) are kept, and the
 * construct names are added after them. Returns `{}` when no alias is needed.
 */
export function plasmidAliasFrontmatter(
  app: App,
  path: string,
  constructNames: string | string[],
  extraFrontmatter: Record<string, unknown> = {},
): Record<string, unknown> {
  const basename = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const raw: unknown = app.metadataCache?.getCache?.(path)?.frontmatter?.aliases;
  const supplied = extraFrontmatter.aliases;
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === "string" ? [value] : [])
    .filter((alias): alias is string => typeof alias === "string" && alias.trim().length > 0)
    .map((alias) => alias.trim());
  const names = strings(constructNames).filter(name => name !== basename);
  const aliases = [...new Set([...strings(raw), ...strings(supplied), ...names])];
  const { aliases: _unused, ...rest } = extraFrontmatter;
  return aliases.length > 0 ? { ...rest, aliases } : rest;
}
