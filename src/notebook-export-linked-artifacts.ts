/**
 * notebook-export-linked-artifacts.ts — pure linked-artifact key collection.
 *
 * the RO-Crate export modal pre-filters the vault
 * scan so it only hashes files actually referenced by an exported note. That
 * filter is driven by a set of "linked artifact keys". The original modal
 * implementation built that set from `note.object.artifacts` ONLY, but the
 * pure plan-builder (`buildNotebookExportPlan` → `noteArtifacts()`) resolves
 * the artifact graph from BOTH `note.object.artifacts` AND
 * `note.operationReport.artifacts`. An artifact referenced solely via an
 * operation report therefore never produced a `NotebookExportFileFact`, so the
 * planner dropped it with a `missing-artifact-file` warning — silent data loss
 * in a publish/share export.
 *
 * This module is the single, pure (no Obsidian import) source of truth for
 * that key set. It delegates to `noteArtifacts()` so the keys are collected
 * from the exact same `ResearchArtifact` objects the planner iterates, keeping
 * the modal's pre-scan filter and the planner's resolution in lock-step.
 */

import type { NotebookExportNoteFact, NotebookExportFileFact, NotebookExportPlan, NotebookExportPlanWarning, NotebookExportPrivateArtifactReference } from "./notebook-export-plan";
import { noteArtifacts } from "./notebook-export-plan";
import { visitNotebookExportReviewedSources } from "./notebook-export-privacy";
import { parseDocument } from "./plasmid/yaml-browser";
import { fencedCodeRanges } from "../addons/gbrain/src/genbank-archive-privacy.mjs";

/** Omit generated history from reading copies, retaining fenced examples. */
export function omitNotebookExportActivity(source: string): string {
  if (!source.includes("molbio-activity-v1")) return source;
  const ranges = fencedCodeRanges(source);
  return source.replace(/^> \[!info\]- MolBio activity\r?\n(?:>(?![ \t]*\[!)[^\n]*(?:\n|$))*/gm, (callout, offset) =>
    callout.includes("```molbio-activity-v1") && !ranges.some(range => range.start < offset && range.end > offset)
      ? "" : callout);
}

export interface ExportArtifactReferenceIndex {
  exactPaths: Set<string>;
  privatePaths: Set<string>;
  aliases: Set<string>;
  privateAliases: Set<string>;
}

/**
 * Normalize a candidate artifact reference into a comparison key.
 *
 * Mirrors the modal's `cleanLinkKey` and the file-side match in
 * `collectArtifactFiles` (which keys on `file.path`, `file.name`,
 * `file.basename`): trim, normalize backslashes to forward slashes, drop any
 * leading slashes, and lowercase. Returns "" for empty/undefined input so
 * callers can cheaply skip non-keys.
 */
export function cleanLinkedArtifactKey(value: string | undefined): string {
  return value ? value.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() : "";
}

/** Find local Markdown embeds, and the AB1 traces a Sanger block reads, that
 * can be resolved to vault files. */
export function embeddedArtifactLinkpaths(content: string): string[] {
  const source = content.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  const targets = new Set<string>();
  const ranges = fencedCodeRanges(source);
  for (const range of ranges) {
    if (!/^(?:molbio-sanger-msa|sanger)(?:\s|$)/i.test(range.info)) continue;
    const lines = range.unwrapped.trimEnd().split(/\r\n?|\n/);
    const body = lines.slice(1, range.closed ? -1 : undefined).join("\n");
    const add = (value: unknown): void => {
      if (typeof value !== "string") return;
      const target = cleanEmbeddedLinkpath(value);
      if (target) targets.add(target);
    };
    try {
      const document = parseDocument(body, { merge: true, logLevel: "silent" });
      if (document.errors.length) throw new Error("Unreadable Sanger YAML");
      const yaml = document.toJS({ maxAliasCount: 50 });
      if (yaml && typeof yaml === "object") {
        add(yaml.file);
        if (Array.isArray(yaml.reads)) for (const read of yaml.reads) add(read?.file);
      }
    } catch {
      // Preserve the old conservative ownership evidence on malformed YAML.
      for (const line of lines) {
        const read = line.match(/^\s*(?:-\s+)?file:\s*(["']?)([^"'\r\n]+\.(?:ab1|abi))\1\s*$/i);
        if (read) add(read[2]);
      }
    }
  }
  visitNotebookExportReviewedSources(content, "", (path, kind) => {
    if (kind !== "binary") return;
    const target = cleanEmbeddedLinkpath(path);
    if (target) targets.add(target);
  });
  let visibleSource = "", cursor = 0;
  for (const range of ranges) {
    visibleSource += source.slice(cursor, range.start) + "\n";
    cursor = range.end;
  }
  visibleSource += source.slice(cursor);
  for (const match of visibleSource.matchAll(/!\[\[([^\]]+)\]\]/g)) {
    const target = cleanEmbeddedLinkpath(match[1].split("|", 2)[0]);
    if (target) targets.add(target);
  }
  for (const target of markdownImageTargets(visibleSource)) {
    const cleaned = cleanEmbeddedLinkpath(target);
    if (cleaned) targets.add(cleaned);
  }
  return [...targets];
}

/** Keep embeds from every excluded private note in the artifact privacy index. */
export function privateEmbeddedArtifactReferences(
  ownerPath: string,
  content: string,
  resolveLinkpath?: (linkpath: string, sourcePath: string) => string | undefined,
  files: readonly { path: string; name?: string; basename?: string }[] = [],
): Array<{ ownerPath: string; path?: string; filename?: string; name?: string }> {
  const references: Array<{ ownerPath: string; path?: string; filename?: string; name?: string }> = [];
  for (const target of embeddedArtifactLinkpaths(content)) {
    const resolved = resolveEmbeddedArtifactPath(target, ownerPath, resolveLinkpath, files);
    const paths = resolved.paths.length > 0 ? resolved.paths : [target];
    for (const path of paths) {
      const filename = path.split("/").at(-1) ?? path;
      references.push({ ownerPath, path }, { ownerPath, filename, name: filename });
    }
  }
  return references;
}

function cleanEmbeddedLinkpath(value: string): string {
  const encoded = value.trim().replace(/^<|>$/g, "").replace(/\\ /g, " ").split(/[?#]/, 1)[0].trim();
  let target = encoded;
  try {
    target = decodeURIComponent(encoded);
  } catch {
    // Keep the original path; malformed escapes will still be resolved or withheld.
  }
  target = target.replace(/\\(.)/g, "$1");
  return !target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target) ? "" : target;
}

interface EmbeddedArtifactResolution {
  paths: string[];
  ambiguous: boolean;
}

/** Resolve an embed with the same Obsidian resolver and vault aliases as collection. */
export function resolveEmbeddedArtifactPath(
  target: string,
  sourcePath: string,
  resolveLinkpath?: (linkpath: string, sourcePath: string) => string | undefined,
  files: readonly { path: string; name?: string; basename?: string }[] = [],
): EmbeddedArtifactResolution {
  const normalizedTarget = cleanEmbeddedLinkpath(target);
  if (!normalizedTarget) return { paths: [], ambiguous: false };
  const targetKey = normalizeEmbeddedPath(normalizedTarget);
  const exact = files.find((file) => normalizeEmbeddedPath(file.path) === targetKey);
  if (exact) return { paths: [exact.path], ambiguous: false };
  if (!/\.[^/]+$/.test(normalizedTarget) || /\.(?:ab1|abi)$/i.test(normalizedTarget)) {
    const inSanger = files.find((file) => normalizeEmbeddedPath(file.path) === `sanger/${targetKey}`);
    if (inSanger) return { paths: [inSanger.path], ambiguous: false };
  }
  for (const candidate of [normalizedTarget, target]) {
    try {
      const resolved = resolveLinkpath?.(candidate, sourcePath);
      if (resolved) return { paths: [resolved], ambiguous: false };
    } catch {
      // The caller still withholds unresolved embeds; no raw target can authorize a write.
    }
  }
  const basename = normalizedTarget.split("/").at(-1) ?? normalizedTarget;
  const aliasKey = cleanLinkedArtifactKey(basename);
  const matches = files.filter((file) => [file.name, file.basename ?? file.path.split("/").at(-1)?.replace(/\.[^.]+$/, ""), file.path.split("/").at(-1)]
    .some((alias) => cleanLinkedArtifactKey(alias ?? "") === aliasKey));
  if (matches.length === 1) return { paths: [matches[0].path], ambiguous: false };
  return { paths: matches.map((file) => file.path), ambiguous: matches.length > 1 };
}

function normalizeEmbeddedPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/").toLocaleLowerCase("en-US");
}

function markdownImageTargets(source: string): string[] {
  const targets = new Set<string>();
  const definitions = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const definition = line.match(/^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/);
    if (definition) definitions.set(normalizeReferenceLabel(definition[1]), definition[2] ?? definition[3]);
  }
  for (const target of inlineImageDestinations(source)) targets.add(target);
  for (const match of source.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\])?/g)) {
    const label = normalizeReferenceLabel(match[2] || match[1]);
    const target = definitions.get(label);
    if (target) targets.add(target);
  }
  return [...targets];
}

function inlineImageDestinations(source: string): string[] {
  const targets: string[] = [];
  const opener = /!\[[^\]]*\]\(/g;
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let cursor = opener.lastIndex;
    while (/\s/.test(source[cursor] ?? "")) cursor += 1;
    let destination = "";
    if (source[cursor] === "<") {
      cursor += 1;
      while (cursor < source.length && source[cursor] !== ">") {
        if (source[cursor] === "\\" && cursor + 1 < source.length) cursor += 1;
        destination += source[cursor++];
      }
      if (source[cursor] !== ">") continue;
    } else {
      let depth = 0;
      while (cursor < source.length) {
        const character = source[cursor];
        if (character === "\\" && cursor + 1 < source.length) {
          destination += source[cursor + 1];
          cursor += 2;
          continue;
        }
        if (character === "(") {
          depth += 1;
          destination += character;
          cursor += 1;
          continue;
        }
        if (character === ")") {
          if (depth === 0) break;
          depth -= 1;
          destination += character;
          cursor += 1;
          continue;
        }
        if (/\s/.test(character) && depth === 0) break;
        destination += character;
        cursor += 1;
      }
    }
    if (destination) targets.push(destination);
  }
  return targets;
}

function normalizeReferenceLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

/**
 * Collect the set of linked-artifact keys for a batch of notes, merging both
 * object artifacts and operation-report artifacts (via `noteArtifacts`).
 *
 * For each resolved artifact we contribute its `path`, `filename`, and `name`
 * as candidate keys — the same three fields the planner's `resolveArtifact`
 * and the modal's file-side scan use to match a `ResearchArtifact` to a vault
 * file. Keys are normalized via {@link cleanLinkedArtifactKey} and de-duped.
 */
export function linkedArtifactKeys(notes: NotebookExportNoteFact[]): Set<string> {
  const keys = new Set<string>();
  for (const note of notes) {
    for (const artifact of noteArtifacts(note)) {
      for (const value of [artifact.path, artifact.filename, artifact.name]) {
        const key = cleanLinkedArtifactKey(value);
        if (key) keys.add(key);
      }
    }
  }
  return keys;
}

/**
 * Build the modal's artifact-reference and privacy index from the complete
 * reachable-note closure. A caller may later omit private notes from the
 * package, but their references must remain visible here so a shared file is
 * conservatively treated as private rather than exported through its public
 * sibling.
 */
export function buildArtifactReferenceIndex(
  notes: readonly NotebookExportNoteFact[],
  knownPrivateArtifacts: readonly { ownerPath: string; path?: string; filename?: string; name?: string; id?: string }[] = [],
): ExportArtifactReferenceIndex {
  const index: ExportArtifactReferenceIndex = {
    exactPaths: new Set<string>(),
    privatePaths: new Set<string>(),
    aliases: new Set<string>(),
    privateAliases: new Set<string>(),
  };
  for (const note of notes) {
    const sensitivity = note.object.sensitivity;
    const edgePrivate = note.private === true
      || note.object.private === true
      || (typeof sensitivity === "string" && sensitivity.trim().toLowerCase() !== "public");
    for (const artifact of noteArtifacts(note)) {
      const explicitPrivate = artifact.private === true
        || artifact.sensitivity !== undefined && artifact.sensitivity !== "public";
      const isPrivate = edgePrivate || explicitPrivate;
      if (artifact.path) {
        const path = normalizeLinkedArtifactPath(artifact.path);
        if (path) {
          index.exactPaths.add(path);
          if (isPrivate) index.privatePaths.add(path);
        }
        continue;
      }
      for (const alias of [artifact.filename, artifact.name, artifact.id]) {
        const key = cleanLinkedArtifactKey(alias ?? "");
        if (!key) continue;
        index.aliases.add(key);
        if (isPrivate) index.privateAliases.add(key);
      }
    }
  }
  for (const artifact of knownPrivateArtifacts) {
    const path = normalizeLinkedArtifactPath(artifact.path ?? "");
    if (path) index.privatePaths.add(path);
    for (const alias of [artifact.filename, artifact.name, artifact.id]) {
      const key = cleanLinkedArtifactKey(alias);
      if (key) index.privateAliases.add(key);
    }
  }
  return index;
}

export function normalizeLinkedArtifactPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

/** One omission record and explanation per referenced file, for Share and agents. */
export function recordNotebookExportArtifactOmissions(
  plan: NotebookExportPlan,
  paths: Iterable<string>,
  files: readonly NotebookExportFileFact[],
  includePrivate: boolean,
  reasons: ReadonlyMap<string, string> = new Map(),
  privatePaths: ReadonlySet<string> = new Set(),
  warnings: NotebookExportPlanWarning[] = plan.warnings,
): Array<{ path: string; reason: string }> {
  const included = new Set(plan.manifestEntries.filter(entry => entry.kind === "artifact")
    .map(entry => normalizeEmbeddedPath(entry.sourcePath ?? entry.manifestPath)));
  const filesLeftOut = [...(plan.filesLeftOut ?? [])];
  for (const path of paths) {
    if (included.has(normalizeEmbeddedPath(path)) || filesLeftOut.some(file => file.path === path)) continue;
    const file = files.find(file => normalizeEmbeddedPath(file.path) === normalizeEmbeddedPath(path));
    // A file generated from a note the package leaves out never existed.
    const generatedFrom = file?.artifact?.generatedFrom?.path;
    if (generatedFrom && !plan.manifestEntries.some(entry => entry.sourcePath === generatedFrom)) continue;
    // "GenBank skipped for <note>: … withheld" gives the reason, in both routes.
    const genbankWithheld = plan.warnings.some(warning => warning.code === "genbank-omitted-private-content"
      && normalizeEmbeddedPath(warning.target ?? "") === normalizeEmbeddedPath(path));
    const reason = plainOmissionReason(genbankWithheld ? "part of the file was withheld in privacy review" : reasons.get(path) ?? (!includePrivate && (file?.private || privatePaths.has(path))
      ? "the file is privately owned or marked private" : "the file was not eligible for the public package"));
    filesLeftOut.push({ path, reason, private: file?.private || privatePaths.has(path) });
    // That warning already names this file.
    if (genbankWithheld) continue;
    warnings.push({ code: "embedded-artifact-omitted", target: path, message: `Left out: ${path} (${reason}).` });
  }
  settleFilesLeftOut(plan, filesLeftOut);
  return filesLeftOut;
}

/** Name each left-out file once: the planner's missing-file, unresolved-link
 * and plain-path notes about the same file only repeat it. */
export function settleFilesLeftOut(plan: NotebookExportPlan, filesLeftOut: ReadonlyArray<{ path: string; reason: string; private?: boolean }>): void {
  if (filesLeftOut.length === 0) return;
  const paths = new Set(filesLeftOut.map((file) => file.path.toLocaleLowerCase("en-US")));
  const names = new Set(filesLeftOut.map((file) => file.path.split("/").at(-1)!.toLocaleLowerCase("en-US")));
  plan.warnings = plan.warnings.filter((warning) => {
    if (!["missing-artifact-file", "missing-linked-object", "plain-note-path"].includes(warning.code)) return true;
    const target = normalizeEmbeddedPath((warning.target ?? "").replace(/^(?:\.\.\/)+/, "")).toLocaleLowerCase("en-US");
    return !paths.has(target) && !names.has(target);
  });
  plan.filesLeftOut = [...filesLeftOut];
}

/** Say why a file stayed behind in words a recipient can act on. */
function plainOmissionReason(reason: string): string {
  const image = /^opaque (\S+) image\b/.exec(reason)?.[1];
  if (image) return `Share leaves out ${image} images because it cannot check them for private data`;
  if (/^opaque (?:encrypted )?PDF\b/.test(reason)) return "Share leaves out PDF files because it cannot check them for private data";
  if (/^opaque SnapGene binary\b/.test(reason)) return "Share leaves out .dna files because it cannot check them for private data";
  return reason.replace(/\.$/, "");
}

export function privateArtifactReferences(
  frontmatter: Record<string, unknown>,
  ownerPath: string,
): NotebookExportPrivateArtifactReference[] {
  const references: NotebookExportPrivateArtifactReference[] = [];
  for (const value of [frontmatter.artifacts, frontmatter["molbio-artifacts"]]) {
    const entries = Array.isArray(value) ? value : value == null ? [] : [value];
    for (const entry of entries) {
      if (typeof entry === "string") {
        const path = artifactReferenceString(entry);
        if (path) references.push({ ownerPath, path, filename: path.split("/").at(-1)!, name: path.split("/").at(-1)! });
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const raw = entry as Record<string, unknown>;
      const reference: NotebookExportPrivateArtifactReference = {
        ownerPath,
        path: artifactReferenceString(raw.path) ?? artifactReferenceString(raw.href),
        filename: artifactReferenceString(raw.filename),
        name: artifactReferenceString(raw.name) ?? artifactReferenceString(raw.label),
        id: artifactReferenceString(raw.id),
      };
      if (reference.path || reference.filename || reference.name || reference.id) references.push(reference);
    }
  }
  return references;
}

function artifactReferenceString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
