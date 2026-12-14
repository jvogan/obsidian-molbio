/**
 * The folders MolBio writes on its own. A new vault keeps them under one
 * MolBio folder: MolBio/Samples, MolBio/Reports, MolBio/Exports and
 * MolBio/Research. Earlier versions wrote them at the top of the vault, as
 * "MolBio Samples" and so on. Both generations stay recognized, and nothing
 * is moved. Every writer and every recognizer of these folders goes through
 * this module.
 */

/** A host whose vault can look up a path, such as Obsidian's App. */
export type VaultHost = { vault?: { getAbstractFileByPath?: (path: string) => unknown } } | null | undefined;

/** The kinds of output that get a folder of their own. */
export type GeneratedFolderKind = "Samples" | "Reports" | "Exports" | "Research";

/** The top-level folder of a kind, such as "MolBio Exports". */
export const legacyGeneratedFolder = (kind: GeneratedFolderKind): string => `MolBio ${kind}`;

/** The folder of a kind under the MolBio folder, such as "MolBio/Exports". */
export const molbioFolder = (kind: GeneratedFolderKind): string => `MolBio/${kind}`;

/**
 * Both generations' folders of a kind, the one new output goes into first.
 * That is the one rule for every writer: the top-level folder of that kind
 * when the vault has it, even if MolBio/<kind> exists too, and MolBio/<kind>
 * otherwise. A vault that has the older folder keeps one place for new
 * output of that kind. Code that looks for earlier output, such as the
 * sample installer, searches both in this order.
 */
export function generatedFolders(host: VaultHost, kind: GeneratedFolderKind): [string, string] {
  const legacy = legacyGeneratedFolder(kind), nested = molbioFolder(kind);
  return host?.vault?.getAbstractFileByPath?.(legacy) ? [legacy, nested] : [nested, legacy];
}

/** The folder new output of a kind goes into, by the rule above. */
export const generatedFolder = (host: VaultHost, kind: GeneratedFolderKind): string => generatedFolders(host, kind)[0];

/**
 * True for a path in either generation's folder of a kind, ignoring case:
 * "MolBio Reports/…" or "MolBio/Reports/…" at the vault root, or, with
 * `nested`, below any folder.
 */
export function isGeneratedFolderPath(path: string, kind: GeneratedFolderKind, nested?: boolean): boolean {
  return new RegExp(`${nested ? "(?:^|/)" : "^"}molbio[ /]${kind}(?:/|$)`, "i").test(path);
}
