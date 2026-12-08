/**
 * Rendered documents for a write-up.
 *
 * PDF goes through Obsidian's own Export to PDF (Electron's print), so the
 * note prints as it renders: the plasmid figure, the gel and the alignment,
 * with nothing to install. DOCX stays on Pandoc, run by the user with the
 * command in the package README; the Share dialog only says whether Pandoc is
 * installed, so the rest of the export never waits on it.
 */
import { execFile as nodeExecFile } from "child_process";
import { isVaultProgramPath } from "./vault-program-path";
import type { App, TFile, WorkspaceLeaf } from "obsidian";

/** Obsidian's built-in Export to PDF command. */
export const OBSIDIAN_EXPORT_PDF_COMMAND = "workspace:export-pdf";

/** The two Obsidian calls a PDF export needs, isolated so tests can stub them. */
export interface PdfPrintHost {
  /** Show the note in a Markdown tab as the active leaf; false when it is not one. */
  openNote(file: TFile): Promise<boolean>;
  /** Run Export to PDF on the active note; false when the command is missing or threw. */
  exportActiveNoteToPdf(): boolean;
}

// A background tab Obsidian has not loaded yet has no view.file; its path is in
// the view state (what openMolBioNote's leafFilePath reads too).
const leafFilePath = (leaf: WorkspaceLeaf): string | undefined =>
  (leaf.view as { file?: TFile | null }).file?.path ?? (leaf.getViewState().state as { file?: string } | undefined)?.file;

export function obsidianPdfPrintHost(app: App): PdfPrintHost {
  return {
    // Export to PDF prints the active Markdown view. As openMolBioNote does,
    // reuse a tab already showing the note; otherwise open a new tab, so the
    // Workbench or the note in front is never replaced. (Importing the
    // navigator would pull Keymap into share tests' own obsidian stubs.)
    openNote: async (file) => {
      const workspace = app.workspace;
      const open = workspace.getLeavesOfType("markdown").find((leaf) => leafFilePath(leaf) === file.path);
      const leaf = open ?? workspace.getLeaf("tab");
      if (!open) await leaf.openFile(file, { active: true });
      await workspace.revealLeaf(leaf);
      workspace.setActiveLeaf(leaf, { focus: true });
      // Obsidian ignores the command's own check, so with no Markdown view in
      // front Export to PDF "runs" and prints nothing.
      return leaf.view.getViewType() === "markdown" && leafFilePath(leaf) === file.path;
    },
    exportActiveNoteToPdf: () => {
      const commands = (app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
      return commands?.executeCommandById?.(OBSIDIAN_EXPORT_PDF_COMMAND) === true;
    },
  };
}

export type PdfPrintResult = { ok: true } | { ok: false; reason: string };

/**
 * Open the write-up and hand it to Obsidian's Export to PDF dialog. Never
 * rejects: each failure is one reason that says what to do.
 */
export async function printNoteToPdf(host: PdfPrintHost, file: TFile | null | undefined): Promise<PdfPrintResult> {
  if (!file) return { ok: false, reason: "The write-up note is no longer in the vault, so nothing printed. Refresh Share to review it again." };
  let opened = false;
  let detail = "";
  try {
    opened = await host.openNote(file);
  } catch (error) {
    detail = ` (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!opened) {
    return { ok: false, reason: `${file.basename} did not open in a note tab${detail}, so nothing printed. Open it, then use File › Export to PDF.` };
  }
  let printed = false;
  try {
    printed = host.exportActiveNoteToPdf();
  } catch { /* reported below */ }
  return printed ? { ok: true }
    : { ok: false, reason: "Obsidian's Export to PDF did not run, so nothing printed. Update Obsidian, or restart it if it is up to date." };
}

export type PandocProbe = (file: string, args: string[], callback: (error: Error | null, stdout: string) => void) => unknown;

// A Dock-launched macOS app gets PATH /usr/bin:/bin:/usr/sbin:/sbin, so look
// where Homebrew and the Pandoc installer put it too (the directories
// localModuleReviewedPath lists).
const PANDOC_COMMANDS = ["pandoc", "/opt/homebrew/bin/pandoc", "/usr/local/bin/pandoc"];

/** Pandoc's version, such as "3.1.2", or null when it is not installed. */
export async function detectPandoc(run: PandocProbe = nodeExecFile as unknown as PandocProbe, vaultRoot?: string): Promise<string | null> {
  for (const command of PANDOC_COMMANDS) {
    if (vaultRoot && isVaultProgramPath(command, vaultRoot)) continue;
    const version = await new Promise<string | null>((resolve) => {
      try {
        run(command, ["--version"], (error, stdout) => {
          resolve(error ? null : /^pandoc(?:\.exe)?\s+(\S+)/i.exec(String(stdout ?? "").trim())?.[1] ?? null);
        });
      } catch {
        resolve(null);
      }
    });
    if (version) return version;
  }
  return null;
}

/** What the DOCX control says once the Pandoc check has run. */
export function docxPandocStatus(version: string | null): string {
  // The README's command needs Pandoc 3.12.1 or newer.
  const [major = 0, minor = 0, patch = 0] = (version ?? "").split(".").map((part) => parseInt(part, 10) || 0);
  if (major * 1e6 + minor * 1e3 + patch >= 3_012_001) return `Pandoc ${version} is installed.`;
  return `Making the DOCX needs Pandoc 3.12.1 or newer, ${version ? `but Pandoc ${version} is installed` : "which is not installed"}; the package still writes.`;
}
