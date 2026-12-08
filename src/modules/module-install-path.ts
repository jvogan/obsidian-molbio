import { randomUUID } from "crypto";
import { link, lstat, realpath, rm, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";

function refuseLink(path: string): never {
  throw new Error(`${path} leads through a link. Remove the link and try again.`);
}

/** Resolve missing tails too, without accepting a dangling link. */
export async function moduleInstallRealPath(path: string, home?: string): Promise<string> {
  const parent = dirname(path);
  if (path === home || parent === path) return realpath(path);
  const expected = join(await moduleInstallRealPath(parent, home), basename(path));
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!info?.isSymbolicLink()) return expected;
  // A link below the home folder is refused wherever it points; an owner check cannot tell who else writes
  // a volume mounted without owners or a synced folder.
  if (home) refuseLink(path);
  return realpath(path).catch(() => refuseLink(path));
}

export async function checkModuleInstallFolder(path: string, expected: string): Promise<void> {
  if (await moduleInstallRealPath(path) !== expected) refuseLink(path);
}

export async function saveModuleInstallFile(path: string, bytes: string | Uint8Array, mode: number) {
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes, { flag: "wx", mode });
    try { await link(partial, path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; return false; }
  } finally { await rm(partial, { force: true }); }
}
