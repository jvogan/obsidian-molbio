/** Frontmatter markers accepted by Notebook menus and mutations. */
export function isMolBioNotebookFrontmatter(fm: Record<string, unknown> | null | undefined): boolean {
  if (!fm) return false;
  return Object.hasOwn(fm, "molbio_id")
    || Object.hasOwn(fm, "molbio-id")
    || Object.hasOwn(fm, "molbio-kind")
    || Object.hasOwn(fm, "molbio-research-kind")
    || (typeof fm.type === "string" && /^molbio-/i.test(fm.type));
}
