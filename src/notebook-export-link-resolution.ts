import type { NotebookExportLinkpathResolver } from "./notebook-export-privacy";

/** Share's one order for paths, IDs and keys: NFC, then UTF-16 code unit, so
 * every machine and locale, and an NFC or NFD file name, gives the same order. */
export function codeUnitOrder(a: string, b: string): number {
  a = a.normalize("NFC");
  b = b.normalize("NFC");
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolve files before research IDs or display titles. In Obsidian the live
 * metadata cache is authoritative, including destinations outside this export.
 * Pure callers use vault paths: relative paths, full paths, then shortest
 * suffixes ranked by proximity to the source folder. Index suffixes once so
 * traversing a large export does not scan every note for every link.
 */
export function createNotebookExportLinkpathResolver(
  paths: readonly string[],
  liveResolver?: NotebookExportLinkpathResolver,
): NotebookExportLinkpathResolver {
  if (liveResolver) return liveResolver;
  const byPath = new Map<string, string>();
  let bySuffix: Map<string, string[]> | undefined;
  const key = (path: string) => path.replace(/\.md$/i, "").toLocaleLowerCase("en-US");
  for (const path of paths) {
    const normalized = normalizeVaultPath(path);
    byPath.set(key(normalized), path);
  }
  const cached = new Map<string, string | undefined>();
  return (target, sourcePath) => {
    const cacheKey = `${sourcePath}\0${target}`;
    if (cached.has(cacheKey)) return cached.get(cacheKey);
    const sourceFolder = normalizeVaultPath(sourcePath).split("/").slice(0, -1);
    const linkpath = target.replace(/\\/g, "/");
    let result: string | undefined;
    if (/^\.{1,2}\//.test(linkpath)) {
      result = byPath.get(key(normalizeVaultPath([...sourceFolder, linkpath].join("/"))));
    } else {
      const normalized = normalizeVaultPath(linkpath);
      // Explicit vault paths (including a root file with its extension).
      if (linkpath.includes("/") || /\.md$/i.test(linkpath)) result = byPath.get(key(normalized));
      if (!result) {
        // Most large report collections already use full paths. Build the
        // suffix index only if a shortened link actually needs it.
        if (!bySuffix) {
          bySuffix = new Map<string, string[]>();
          for (const path of paths) {
            const parts = normalizeVaultPath(path).split("/");
            for (let index = 0; index < parts.length; index++) {
              const suffix = key(parts.slice(index).join("/"));
              const bucket = bySuffix.get(suffix) ?? [];
              bucket.push(path);
              bySuffix.set(suffix, bucket);
            }
          }
        }
        const candidates = bySuffix.get(key(normalized)) ?? [];
        const distance = (path: string): number => {
          const folder = normalizeVaultPath(path).split("/").slice(0, -1);
          let common = 0;
          while (common < folder.length && common < sourceFolder.length
            && folder[common].toLocaleLowerCase("en-US") === sourceFolder[common].toLocaleLowerCase("en-US")) common++;
          return sourceFolder.length + folder.length - 2 * common;
        };
        result = [...candidates].sort((a, b) => distance(a) - distance(b) || codeUnitOrder(a, b))[0];
      }
    }
    cached.set(cacheKey, result);
    return result;
  };
}

function normalizeVaultPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}
