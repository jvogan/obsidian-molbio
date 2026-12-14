/** Absolute path of a file chosen in Obsidian's file picker (Electron). */
export function localFilePath(file: File): string {
  try {
    const electron = (globalThis as { require?: (id: string) => unknown }).require?.("electron") as
      | { webUtils?: { getPathForFile?: (picked: File) => string } }
      | undefined;
    const path = electron?.webUtils?.getPathForFile?.(file);
    if (path) return path;
  } catch {
    // Older Electron exposes File.path instead.
  }
  return (file as File & { path?: string }).path ?? "";
}
