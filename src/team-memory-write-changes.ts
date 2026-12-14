/**
 * Team memory (GBrain): what Write pages would change in the output folder.
 *
 * Compare the preview with the files MolBio wrote, and report anything that
 * prevents that comparison. The shared writer checks the folder again at write time.
 */
import { createHash } from "crypto";
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, realpathSync, type Dirent } from "fs";
import { basename, join } from "path";
import {
  confinedOutputPath,
  GBRAIN_PROJECTION_JOURNAL,
  GBRAIN_PROJECTION_MANIFEST,
  isProjectionRecoveryArtifactName,
  readProjectionManifest,
} from "../addons/gbrain/src/projection-writer.mjs";
import type { GBrainProjection } from "./team-memory-projection";

/** Footer text with a trailing part that can be clipped. */
export interface TeamMemoryNoteParts {
  head: string;
  cut: string;
}

interface TeamMemoryWriteCounts {
  /** The folder holds no earlier write, so every page is new. */
  first: boolean;
  added: number;
  updated: number;
  unchanged: number;
  /** Previously shared pages that still exist and are outside the current scope. */
  removed: number;
}

export type TeamMemoryPageChange = "New" | "Updated";
export type TeamMemoryWriteChanges =
  | (TeamMemoryWriteCounts & { first: true })
  | (TeamMemoryWriteCounts & { first: false; changedPages: ReadonlyMap<string, TeamMemoryPageChange> })
  | { text: string; error: boolean };
export type TeamMemoryWriteComparison = (projection: GBrainProjection) => TeamMemoryWriteChanges | null;

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** The sha256 the writer records for a page: the hash of the UTF-8 bytes it writes. */
export function teamMemoryPageSha256(markdown: string): string {
  return sha256(markdown);
}

const pageHashes = new WeakMap<GBrainProjection, Map<string, string>>();

function hashesOf(projection: GBrainProjection): Map<string, string> {
  let hashes = pageHashes.get(projection);
  if (!hashes) {
    hashes = new Map(projection.pages.map((page) => [page.relativePath, sha256(page.markdown)]));
    pageHashes.set(projection, hashes);
  }
  return hashes;
}

/** Recheck a path that was resolved when the output folder was validated. */
export function isTeamMemoryOutputDirectory(output: string): boolean {
  try {
    return lstatSync(output).isDirectory() && realpathSync(output) === output;
  } catch {
    return false;
  }
}

/**
 * Walk the output tree without following links. Use the listed names when
 * checking which files the writer owns, even on case-insensitive volumes.
 */
export function teamMemoryWriteChanges(
  output: string,
  state: "new" | "empty" | "projection",
  projection: GBrainProjection,
): TeamMemoryWriteChanges | null {
  return compareTeamMemoryWriteFolder(output, state)(projection);
}

/** Reuse the folder check when comparing the full preview and a filtered write scope. */
export function compareTeamMemoryWriteFolder(
  output: string,
  state: "new" | "empty" | "projection",
): TeamMemoryWriteComparison {
  const first: TeamMemoryWriteComparison = (projection) => projection.pages.length
    ? { first: true, added: projection.pages.length, updated: 0, unchanged: 0, removed: 0 } : null;
  try {
    if (state === "new") return first;
    if (!isTeamMemoryOutputDirectory(output)) throw new Error();
    const tree = new Map<string, Dirent>();
    const directories = [""];
    for (const directory of directories) {
      const path = join(output, directory);
      if (directory && lstatSync(path).isSymbolicLink()) return () => ({ text: folderIssue(directory, "is a link"), error: true });
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const local = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) return () => ({ text: folderIssue(local, "is a link"), error: true });
        if (entry.isDirectory()) directories.push(local);
        tree.set(local, entry);
      }
    }
    const stagedJournal = [...tree.keys()].some((local) => !local.includes("/")
      && local.startsWith(`${GBRAIN_PROJECTION_JOURNAL}.tmp-`) && isProjectionRecoveryArtifactName(local));
    if (tree.has(GBRAIN_PROJECTION_JOURNAL) || stagedJournal) {
      return () => ({ text: "An earlier write did not finish. Write pages tries to finish it first.", error: false });
    }
    const known = new Set(["README.md", GBRAIN_PROJECTION_MANIFEST]);
    let generated = new Set<string>();
    const before = new Map<string, string>();
    if (state === "projection" || tree.has(GBRAIN_PROJECTION_MANIFEST)) {
      try {
        if (!tree.get(GBRAIN_PROJECTION_MANIFEST)?.isFile()) throw new Error();
        const manifest = readProjectionManifest(confinedOutputPath(output, GBRAIN_PROJECTION_MANIFEST));
        generated = new Set(manifest.generatedPaths);
        for (const path of generated) known.add(path);
        for (const entry of manifest.entries ?? []) before.set(entry.relativePath, entry.sha256);
        if (manifest.readmeHash) before.set("README.md", manifest.readmeHash);
      } catch {
        return () => ({ text: TEAM_MEMORY_UNREADABLE_MANIFEST, error: true });
      }
    }
    for (const [local, entry] of tree) {
      if (!entry.isDirectory() && !known.has(local) && !isProjectionRecoveryArtifactName(local)
        && !/^(\.ds_store|thumbs\.db|desktop\.ini)$/i.test(local)) {
        return () => ({ text: folderIssue(local, "was added outside MolBio"), error: true });
      }
    }
    if (state === "empty" && !tree.has(GBRAIN_PROJECTION_MANIFEST)) return first;
    const edited: string[] = [];
    for (const [local, hash] of before) {
      const entry = tree.get(local);
      if (!entry) continue;
      if (!entry.isFile()) return () => ({ text: folderIssue(local, "is no longer a file"), error: true });
      const fd = openSync(join(output, local), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (sha256(readFileSync(fd)) !== hash) edited.push(local);
      } finally {
        closeSync(fd);
      }
    }
    if (edited.length) return () => ({ text: teamMemoryEditedOutsideMessage(edited), error: true });

    return (projection) => {
      const hashes = hashesOf(projection);
      const next = new Set<string>();
      const changedPages = new Map<string, TeamMemoryPageChange>();
      let added = 0, updated = 0, unchanged = 0;
      for (const { relativePath } of projection.pages) {
        next.add(relativePath);
        const previous = before.get(relativePath);
        if (!tree.has(relativePath) || (!generated.has(relativePath) && !before.has(relativePath))) {
          changedPages.set(relativePath, "New");
          added++;
        } else if (previous && previous === hashes.get(relativePath)) {
          unchanged++;
        } else {
          // A path with no recorded sha256 (an older manifest) counts as updated.
          changedPages.set(relativePath, "Updated");
          updated++;
        }
      }
      const removed = [...generated].filter((path) => !next.has(path) && tree.has(path)).length;
      return { first: false, added, updated, unchanged, removed, changedPages };
    };
  } catch {
    return () => ({ text: "Could not check this folder. Refresh the preview or choose another folder.", error: true });
  }
}

const pages = (n: number): string => `${n.toLocaleString()} ${n === 1 ? "page" : "pages"}`;

/**
 * The idle footer line. A narrow footer cuts the breakdown after the count.
 */
export function describeTeamMemoryChanges(changes: TeamMemoryWriteCounts): TeamMemoryNoteParts {
  if (changes.first) return { head: `${changes.added.toLocaleString()} new ${changes.added === 1 ? "page" : "pages"}`, cut: "" };
  const changed = changes.added + changes.updated + changes.removed;
  if (changed === 0) {
    return { head: `${pages(changes.unchanged)} ${changes.unchanged === 1 ? "matches" : "match"} the last write`, cut: "" };
  }
  const parts = [
    changes.added && `${changes.added.toLocaleString()} new`,
    changes.updated && `${changes.updated.toLocaleString()} updated`,
    changes.removed && `${changes.removed.toLocaleString()} removed`,
    changes.unchanged && `${changes.unchanged.toLocaleString()} unchanged`,
  ].filter(Boolean);
  return { head: `Next write changes ${pages(changed)}`, cut: `: ${parts.join(" · ")}` };
}

/** "A", "A and B", "A, B, and C", or "A, B, C, and 2 more". Each name is cut at 40 characters. */
export function teamMemoryNameList(names: readonly string[], shown = 3): string {
  const short = names.slice(0, shown).map((name) => name.length > 40 ? `${name.slice(0, 39)}…` : name);
  const more = names.length - short.length;
  if (more > 0) return `${short.join(", ")}, and ${more.toLocaleString()} more`;
  if (short.length <= 2) return short.join(" and ");
  return `${short.slice(0, -1).join(", ")}, and ${short[short.length - 1]}`;
}

/**
 * Names for pages the writer removes: the source note's title, else its file
 * name, else the page path. `titles` maps a vault path to its row title.
 */
export function teamMemoryRemovalWarning(
  output: string,
  relativePaths: readonly string[],
  titles: ReadonlyMap<string, string>,
): { paths: string[]; note: TeamMemoryNoteParts } | null {
  const paths = [...new Set(relativePaths)].filter((path) =>
    lstatSync(confinedOutputPath(output, path), { throwIfNoEntry: false }) !== undefined);
  if (paths.length === 0) return null;
  const sources = new Map<string, string>();
  try {
    const manifest = readProjectionManifest(confinedOutputPath(output, GBRAIN_PROJECTION_MANIFEST));
    for (const entry of manifest.entries ?? []) {
      if (typeof entry?.sourcePath === "string") sources.set(entry.relativePath, entry.sourcePath);
    }
  } catch { /* Paths stand in for titles. */ }
  const names = paths.map((path) => {
    const source = sources.get(path);
    if (!source) return path;
    return titles.get(source)?.trim() || basename(source).replace(/\.md$/i, "").trim() || path;
  });
  const one = names.length === 1;
  return { paths, note: {
    head: `Writing removes ${pages(names.length)} shared before. To keep ${one ? "it" : "them"}, choose another folder.`,
    cut: ` ${one ? "Page" : "Pages"}: ${teamMemoryNameList(names)}`,
  } };
}

/** Pages edited outside MolBio: the writer refuses to overwrite them. */
export function teamMemoryEditedOutsideMessage(paths: readonly string[]): string {
  if (paths.length === 1) return folderIssue(paths[0], "was edited outside MolBio");
  return `${pages(paths.length)} were edited outside MolBio. To write, move them out of the folder or choose another folder. `
    + `Pages: ${teamMemoryNameList(paths)}`;
}

const TEAM_MEMORY_UNREADABLE_MANIFEST = `This folder's ${GBRAIN_PROJECTION_MANIFEST} cannot be read. To write, restore it or choose an empty folder.`;

function folderIssue(path: string, reason: string): string {
  return `${path} ${reason}. To write, move it out of the folder or choose another folder.`;
}

/** Use the same wording for folder problems found at write time. */
export function teamMemoryPlainWriteError(message: string): string | null {
  const page = message.match(/^Tracked projection page was edited outside publishing: (.+?)\. Preserve and review/);
  if (page) return teamMemoryEditedOutsideMessage([page[1]]);
  if (/^Projection README was edited outside publishing/.test(message)) return teamMemoryEditedOutsideMessage(["README.md"]);
  const link = message.match(/^(?:Projection output contains a symlink|Generated path contains a symlink): (.+)$/);
  if (link) return folderIssue(link[1], "is a link");
  const untracked = message.match(/^Untracked projection (?:page|file): (.+?)(?:\. Regenerate |; preserved,)/);
  if (untracked) return folderIssue(untracked[1], "was added outside MolBio");
  return null;
}
