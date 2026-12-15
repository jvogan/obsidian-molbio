import type { App, TFile } from "obsidian";

/** A failed save left outputs that could contain a scientist's work. */
export class CreatedOutputPartialCommitError extends Error {
  readonly targets: { path: string }[];
  constructor(paths: readonly string[]) {
    const unique = [...new Set(paths)];
    super(`Save cleanup was incomplete. Kept: ${unique.join(", ")}. Inspect these files before saving again.`);
    this.name = "CreatedOutputPartialCommitError";
    this.targets = unique.map((path) => ({ path }));
  }
}

/** Compensate only this create's identity and bytes, while its path lease is held.
 * External editors need not use our leases. The vault has no atomic conditional
 * delete: recheck bytes and metadata at the last possible point, retaining the
 * output whenever either read or the revision evidence is uncertain.
 */
export async function deleteUnchangedCreatedOutput(
  app: App, file: TFile, path: string, expected: string | ArrayBuffer,
  canDelete?: () => boolean,
): Promise<boolean> {
  const sameIdentity = () => file.path === path && app.vault.getAbstractFileByPath(path) === file;
  if (!sameIdentity()) return false;
  const size = file.stat?.size;
  const mtime = file.stat?.mtime;
  if (!Number.isFinite(size) || !Number.isFinite(mtime)) return false;
  const sameRevision = () => sameIdentity() && file.stat?.size === size && file.stat?.mtime === mtime;
  const matchesBytes = async () => {
    if (typeof expected === "string") return await app.vault.read(file) === expected;
    const current = new Uint8Array(await app.vault.readBinary(file));
    const bytes = new Uint8Array(expected);
    return current.length === bytes.length && current.every((byte, index) => byte === bytes[index]);
  };
  try {
    if (!await matchesBytes() || !sameRevision()) return false;
    // A read may return captured bytes after an external edit. Read again and
    // check identity/size/mtime with no further await before invoking delete.
    if (!await matchesBytes() || !sameRevision() || (canDelete && !canDelete())) return false;
    await app.vault.delete(file);
    return true;
  } catch { return false; }
}

/** A cancelled cloning save retains the product, including external edits. */
export class StaleCloningProductError extends Error {
  readonly code = "STALE_PRODUCT" as const;
  readonly sourcePath: string | undefined;
  readonly productPath: string;
  readonly flagged: boolean;
  constructor(sourcePath: string | undefined, productPath: string, flagged: boolean, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`${reason} Product "${productPath}" is stale and must be re-made. ${flagged ? "The product was flagged." : "The product was retained; inspect it before further use."}`);
    this.name = "StaleCloningProductError";
    this.sourcePath = sourcePath;
    this.productPath = productPath;
    this.flagged = flagged;
  }
}

/** Never delete a stale cloning product. Compare the create's exact bytes
 * inside vault.process so an edit queued ahead of this update wins intact. */
export async function flagStaleCloningProduct(
  app: App, file: TFile, path: string, expected: string, cause: unknown, promotePrivacy?: (source: string) => string,
): Promise<never> {
  const source = cause as { path?: unknown; sourcePath?: unknown } | null;
  const sourcePath = typeof source?.path === "string" ? source.path
    : typeof source?.sourcePath === "string" ? source.sourcePath : undefined;
  let flagged = false;
  try {
    await app.vault.process(file, (current) => {
      if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) return current;
      const retained = promotePrivacy ? promotePrivacy(current) : current;
      if (current !== expected) return retained;
      current = retained;
      const changed = sourcePath ?? "Cloning inputs";
      const newline = current.includes("\r\n") ? "\r\n" : "\n";
      const flag = `molbio-stale-product: ${JSON.stringify(changed)}${newline}`;
      const opening = /^(\uFEFF?---[ \t]*\r?\n)/;
      const next = opening.test(current) ? current.replace(opening, (header) => header + flag)
        : `---${newline}${flag}---${newline}${current}`;
      const header = next.match(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)!;
      const label = changed.replace(/[\r\n]/g, " ").replace(/([\\`*_[\]<>|])/g, "\\$1");
      const reason = sourcePath ? `${label} changed during save.` : "Cloning save did not complete.";
      const warning = `> [!warning] Stale cloning product${newline}> ${reason} This product must be re-made before further cloning.${newline}${newline}`;
      flagged = true;
      return next.slice(0, header[0].length) + newline + warning + next.slice(header[0].length);
    });
  } catch { flagged = false; }
  throw new StaleCloningProductError(sourcePath, file.path, flagged, cause);
}
