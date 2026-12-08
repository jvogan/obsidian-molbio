/**
 * create-destination.ts — path helpers for the Create plasmid destination.
 *
 * Pure functions with no Obsidian runtime import, so the folder choices, the
 * path arithmetic and the destination sentence can be tested directly. The
 * modal owns state and vault access; this file only decides what to show.
 */

export type CreateDestinationOrigin = "default" | "folder" | "typed";

/** The folder shape the vault and a test double both provide. */
export interface FolderLike {
  path: string;
  children?: readonly unknown[];
}

export interface FolderListingVault {
  getAllFolders?(includeRoot?: boolean): readonly FolderLike[];
  getRoot?(): FolderLike;
}

export interface FolderChoiceLike {
  value: string;
  label: string;
  note?: string;
}

/** Value of the picker entry for the vault root; an empty value cannot be told from "nothing chosen". */
export const ROOT_FOLDER_CHOICE = "/";
const ROOT_FOLDER_LABEL = "Vault root";

/** The folder part of a vault path; "" is the vault root. */
export function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** The last segment of a path, extension included. */
export function noteLeaf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Join a folder and a file name; an empty folder is the vault root. */
export function joinNotePath(folder: string, fileName: string): string {
  return folder ? `${folder}/${fileName}` : fileName;
}

/** Normalize a folder path from the vault or the picker: no outer slashes, "/" is the root. */
export function cleanFolderPath(folder: string): string {
  return folder.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Every folder a note could be saved in, root first, then by path. Reads
 * `getAllFolders` (Obsidian 1.6.6+, below this plugin's minimum app version)
 * and otherwise walks the root's children, so a minimal vault still lists
 * its folders.
 */
export function listVaultFolderPaths(vault: FolderListingVault): string[] {
  const found = new Set<string>([""]);
  if (typeof vault.getAllFolders === "function") {
    for (const folder of vault.getAllFolders(true)) found.add(cleanFolderPath(folder.path));
  } else {
    const walk = (folder: FolderLike | undefined): void => {
      for (const child of folder?.children ?? []) {
        const entry = child as FolderLike;
        if (!Array.isArray(entry.children)) continue;
        found.add(cleanFolderPath(entry.path));
        walk(entry);
      }
    };
    walk(vault.getRoot?.());
  }
  return [...found].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })));
}

/**
 * Picker entries for the folder list. The folder the note would go to now and
 * the default come first, each marked, so a person can tell where they are
 * and get back to the default in one step.
 */
export function folderChoices(
  folders: readonly string[],
  context: { currentFolder: string; defaultFolder: string },
): FolderChoiceLike[] {
  const current = cleanFolderPath(context.currentFolder);
  const fallback = cleanFolderPath(context.defaultFolder);
  const all = new Set(folders.map(cleanFolderPath));
  // A folder that is the target but not yet in the vault (typed, or restored
  // from a draft) is still shown, so the list always explains where the note goes.
  all.add(current);
  all.add(fallback);
  const toChoice = (folder: string): FolderChoiceLike => {
    const marks = [
      folder === current ? "Saves here now" : "",
      folder === fallback ? "Default folder" : "",
    ].filter(Boolean);
    return {
      value: folder === "" ? ROOT_FOLDER_CHOICE : folder,
      label: folder === "" ? ROOT_FOLDER_LABEL : folder,
      ...(marks.length ? { note: marks.join(" · ") } : {}),
    };
  };
  const pinned = [...new Set([current, fallback])];
  const rest = [...all].filter((folder) => !pinned.includes(folder)).sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })));
  return [...pinned, ...rest].map(toChoice);
}

/** The folder a picker entry stands for; the root entry maps back to "". */
export function folderFromChoiceValue(value: string): string {
  return value === ROOT_FOLDER_CHOICE ? "" : cleanFolderPath(value);
}

/**
 * Why a note cannot be saved at this vault path, or null when it can. Mirrors
 * the shared vault writer's rules (no empty, "." or ".." segments, no drive
 * letter, no control characters) and also keeps notes out of dot folders,
 * which the vault hides, such as the settings folder.
 */
export function destinationPathProblem(path: string): string | null {
  if (/[\u0000-\u001f\u007f]/.test(path)) return "A path cannot contain control characters.";
  if (/^[A-Za-z]:/.test(path)) return "Use a folder inside the vault, without a drive letter.";
  const segments = path.split("/");
  const folders = segments.slice(0, -1);
  const leaf = segments[segments.length - 1] ?? "";
  if (folders.some((segment) => segment === "")) return "A path cannot contain an empty folder name.";
  // The note's own file name needs something before ".md".
  if (!leaf.replace(/\.md$/i, "").trim()) return "Add a file name after the folder.";
  if (segments.some((segment) => /^\.+$/.test(segment))) return "A path cannot contain . or .. segments.";
  if (segments.some((segment) => segment.startsWith("."))) return "A file or folder name cannot start with a dot; the vault hides those.";
  return null;
}

/**
 * One plain sentence for where Create will save: the real path (after any
 * "-2" suffix for a taken name), how the folder was decided, and why the name
 * differs from the one asked for.
 */
export function describeCreateDestination(input: {
  desiredPath: string;
  actualPath: string;
  origin: CreateDestinationOrigin;
  /** From destinationPathProblem: the path cannot be used. */
  problem?: string | null;
}): string {
  if (input.problem) return `Cannot save to ${input.desiredPath}. ${input.problem}`;
  const how = input.origin === "folder" ? "chosen folder" : input.origin === "typed" ? "typed path" : "default folder";
  const place = parentFolder(input.actualPath) ? "" : " in the vault root";
  const base = `Saves to ${input.actualPath}${place} (${how}).`;
  return input.desiredPath === input.actualPath
    ? base
    : `${base} ${noteLeaf(input.desiredPath)} already exists there, so this note gets a new name.`;
}
