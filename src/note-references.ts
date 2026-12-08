// @ts-expect-error TS5097 -- direct Node tests use the explicit TypeScript path.
import { cleanVaultPathReference } from "./vault-path-resolver.ts";
import { NOTE_REFERENCE_FIELDS } from "../addons/gbrain/src/note-reference-fields.mjs";

/** Write a vault-qualified target without shortening it to a basename. */
export function formatNoteReference(vaultPath: string): string {
  const value = vaultPath.trim();
  if (!value || /^[a-z][a-z\d+.-]*:/i.test(value)) return vaultPath;
  const target = value.startsWith("[[") && value.endsWith("]]") ? value.slice(2, -2) : value;
  return `[[${target}]]`;
}

/** Legacy paths and quoted wikilinks share the same read boundary. */
export { cleanVaultPathReference };

export interface NoteReferenceApp {
  vault: { getAbstractFileByPath(path: string): { path: string } | null | undefined };
  metadataCache?: { getFirstLinkpathDest?(linkpath: string, sourcePath: string): { path: string } | null | undefined };
}
export type NoteReferenceLookup = ((path: string) => { path: string } | null | undefined) | NoteReferenceApp;

/** Path-only consumers need the extension Obsidian omits in Markdown links. */
export function noteReferencePath(
  reference: string,
  lookup?: NoteReferenceLookup,
  sourcePath = "",
): string {
  const path = cleanVaultPathReference(reference);
  // A Markdown title can itself contain a dot. Ask the vault before trying
  // to infer an extension, and preserve non-Markdown file targets exactly.
  const findPath = typeof lookup === "function" ? lookup : lookup?.vault.getAbstractFileByPath?.bind(lookup.vault);
  const linkpath = reference.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split(/[|#]/, 1)[0].trim().replace(/\\/g, "/");
  const linked = linkpath && typeof lookup === "object"
    ? lookup.metadataCache?.getFirstLinkpathDest?.(linkpath, sourcePath) : undefined;
  // Explicit relative references cannot fall back to a different vault folder.
  if (/^\.\.?\//.test(linkpath)) {
    const parts = sourcePath.split("/").slice(0, -1);
    for (const part of linkpath.split("/")) {
      if (part === "..") { if (!parts.length) return ""; parts.pop(); }
      else if (part && part !== ".") parts.push(part);
    }
    const relative = parts.join("/");
    const file = linked && [relative, `${relative}.md`].includes(linked.path) ? linked
      : findPath?.(relative) ?? findPath?.(`${relative}.md`);
    return file?.path ?? (reference.trim().startsWith("[[") && !/\.[^/]+$/.test(relative) ? `${relative}.md` : relative);
  }
  const file = linked || (path ? findPath?.(path) ?? findPath?.(`${path}.md`) : undefined);
  if (file) return file.path;
  return reference.trim().startsWith("[[") && path && !/\.[^/]+$/.test(path) ? `${path}.md` : path;
}

export const NOTE_FIELDS: ReadonlySet<string> = NOTE_REFERENCE_FIELDS;

export interface NoteReferenceFormatOptions {
  resolveReference?: (value: string) => string | null | undefined;
  /** The caller knows these properties contain note references, even before creation. */
  noteFields?: ReadonlySet<string>;
}

/** Format resolved files or properties the caller explicitly marks as note references. */
export function formatFrontmatterNoteReferences<T extends Record<string, unknown>>(
  frontmatter: T, options: NoteReferenceFormatOptions = {},
): T {
  const formatValue = (value: unknown, key: string): unknown => {
    if (Array.isArray(value)) return value.map(item => formatValue(item, key));
    if (typeof value !== "string" || value.trim().startsWith("[[") || /^[a-z][a-z\d+.-]*:/i.test(value.trim())) return value;
    const path = options.resolveReference?.(value);
    if (path) return formatNoteReference(path + (value.trim().match(/[|#].*$/)?.[0] ?? ""));
    return options.noteFields?.has(key) ? formatNoteReference(value) : value;
  };
  return Object.fromEntries(Object.entries(frontmatter).map(([key, value]) => [key,
    key === "links" && Array.isArray(value) ? value.map((link) =>
      link && typeof link === "object" && typeof link.target === "string"
        ? { ...link, target: formatValue(link.target, key) } : link)
      : key === "molbio-verification-report" && value === "self" ? value
      : NOTE_FIELDS.has(key) ? formatValue(value, key) : value,
  ])) as T;
}
