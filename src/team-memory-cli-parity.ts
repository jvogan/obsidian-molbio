import { lstat, readFile, readdir, realpath } from "fs/promises";
import { join, resolve } from "path";
import { buildGBrainProjectionAsync, withGBrainPublicSequenceWhitelist } from "../addons/gbrain/src/projection.mjs";
// @ts-expect-error TS5097 -- test-runtime-compatible explicit TypeScript path.
import { isAlias, isMap, isScalar, parseAllDocuments, visit } from "./plasmid/yaml-browser.ts";
import type { GBrainProjection, GBrainRecordInput } from "./team-memory-projection";

/** Read a CLI-compatible metadata mapping, or return null when the CLI's reading is uncertain. */
export function parseTeamMemoryCliFrontmatter(source: string): Record<string, unknown> | null {
  // The parsers differ on tabs, bare CR, non-printable input, and byte order marks.
  if (/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\ufeff\ufffe\uffff]|\r(?!\n)/u.test(source)) return null;
  try {
    // The CLI's js-yaml 5 schema treats implicit dates as strings and << as an ordinary key.
    const documents = parseAllDocuments(source, {
      version: "1.2", schema: "core", merge: false,
      strict: true, uniqueKeys: true, resolveKnownTags: false, prettyErrors: false, keepSourceTokens: true,
    });
    if (documents.length === 0) return source.trim() ? null : {};
    const [document] = documents;
    if (documents.length !== 1 || document.errors.length || document.warnings.length || !isMap(document.contents)) return null;
    if (document.directives?.docStart || document.directives?.docEnd) return null;

    let refused = false;
    visit(document, {
      Pair(_key, pair, path) {
        // js-yaml checks duplicates after coercing keys to strings. yaml checks before coercion.
        const token = pair.srcToken;
        if (isScalar(pair.key) && typeof pair.key.value === "string" && token
            && !token.start.some((part) => part.type === "explicit-key-ind")) {
          const parent = path.at(-1);
          if (isMap(parent) && parent.flow) return;
          const colon = token.sep?.find((part) => part.type === "map-value-ind");
          if (colon && /^ *:(?:[ \r\n]|$)/.test(source.slice(pair.key.range?.[1], colon.offset + 2))) return;
        }
        refused = true;
        return visit.BREAK;
      },
      Node(_key, node, path) {
        // Count all AST ancestors to stay well below js-yaml 5.5's maxDepth of 100.
        if (path.length < 64 && !isAlias(node) && !node.anchor && !node.tag) {
          if (isScalar(node)) {
            const token = node.srcToken;
            if (token?.type === "block-scalar") {
              // Simple block strings have shared folding rules. Explicit indent and padded blank lines differ.
              const header = token.props[0];
              if (header?.type === "block-scalar-header" && !/[1-9]/.test(header.source)
                  && source.endsWith("\n") && !/(?:^|\n) +\r?\n/.test(token.source)) return;
            } else if (!token || !("source" in token) || !token.source.includes("\n")) {
              // The installed CLI leaves overflowing numeric literals as strings.
              const overflow = (node.value === Infinity || node.value === -Infinity) && !/^[-+]?\.inf$/i.test(node.source ?? "");
              if (!overflow) return;
            }
          } else if (!node.flow || !source.slice(node.range?.[0], node.range?.[1]).includes("\n")) return;
        }
        refused = true;
        return visit.BREAK;
      },
    });
    return refused ? null : document.toJS({ maxAliasCount: 0 });
  } catch {
    return null;
  }
}

/** Compare the reviewed pages with what the CLI can read from disk. */
export async function teamMemoryCliPagesMatch(vault: string, reviewed: GBrainProjection, signal: AbortSignal): Promise<boolean> {
  const requested = resolve(vault);
  if (!(await lstat(requested)).isDirectory()) return false;
  const root = await realpath(requested);
  try {
    await lstat(join(root, "_molbio", "team-inventory.json"));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const directories = [{ path: "", managedExport: false }];
  const records: GBrainRecordInput[] = [];
  const vaultPaths: string[] = [];
  // Follow the project command's disk walk. Obsidian's visible notes and metadata may differ.
  while (directories.length) {
    signal.throwIfAborted();
    const { path, managedExport } = directories.pop()!;
    const entries = await readdir(join(root, path), { withFileTypes: true });
    const exportFolder = managedExport || path.split("/")[0].toLowerCase() === "molbio exports"
      || entries.some((entry) => entry.isFile() && entry.name.toLowerCase() === "ro-crate-metadata.json");
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const sourcePath = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) directories.push({ path: sourcePath, managedExport: exportFolder });
      if (!entry.isFile()) continue;
      vaultPaths.push(sourcePath);
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      const sourceText = await readFile(join(root, sourcePath), { encoding: "utf8", signal });
      let body = sourceText;
      let frontmatter: Record<string, unknown> = {};
      const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(sourceText);
      if (opening) {
        const rest = sourceText.slice(opening[0].length);
        const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
        if (!closing) return false;
        const parsed = parseTeamMemoryCliFrontmatter(rest.slice(0, closing.index));
        if (parsed === null) return false;
        frontmatter = parsed;
        body = rest.slice(closing.index + closing[0].length);
      }
      records.push({ sourcePath, frontmatter, body, sourceText, managedExport: exportFolder });
    }
  }
  // Supply literal frontmatter and no Obsidian bindings. The shared resolver then makes the CLI's choices.
  const projected = await buildGBrainProjectionAsync(withGBrainPublicSequenceWhitelist(records), {
    profile: reviewed.profile, visibility: "team", vaultPaths, vaultRoots: [requested, root],
  }, { signal });
  if (projected.pages.length !== reviewed.pages.length) return false;
  const pages = new Map(projected.pages.map((page: GBrainProjection["pages"][number]) => [page.relativePath, page.markdown]));
  return pages.size === reviewed.pages.length && reviewed.pages.every((page) => pages.get(page.relativePath) === page.markdown);
}
