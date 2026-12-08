import { accessSync, constants, lstatSync, realpathSync } from "fs";
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from "path";

/** Resolve links before checking code or an output target (nearest existing parent if absent) against the sync boundary. */
export function isVaultProgramPath(program: string, vaultRoot: string, output = false): boolean {
  if (output && typeof realpathSync?.native !== "function") return true;
  if (output) program = resolve(vaultRoot, program);
  if (!/[\\/]/.test(program)) {
    const suffixes = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
    const paths = (process.env.PATH ?? "").split(delimiter).flatMap(dir => suffixes.map(suffix => resolve(dir, program + suffix)));
    program = paths.find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } }) ?? program;
  }
  const real = (path: string, nearest = false): string => {
    try { return realpathSync.native(path); } catch (error) {
      if (nearest) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
        return real(dirname(path), true);
      }
      const absolute = resolve(path);
      const parent = dirname(absolute);
      // The vault root may already be canonical (for example, macOS /var).
      // Resolve the ancestors of a missing program through the same aliases.
      return (error as NodeJS.ErrnoException).code === "ENOENT" && parent !== absolute
        ? resolve(real(parent), basename(absolute))
        : absolute;
    }
  };
  try {
    const path = relative(real(vaultRoot), real(program, output));
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  } catch (error) { if (output) return false; throw error; }
}
