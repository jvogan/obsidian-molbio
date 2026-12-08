import { prepareStandaloneExport, StandaloneExportCancelled, type StandaloneExportPrivacy } from "../standalone-export-privacy";
/**
 * Save an alignment export (.aln or aligned FASTA) as a vault file. The
 * scientist confirms or edits the path first; an existing file asks before
 * it is replaced.
 */
import { type App, TFile } from "obsidian";
import { promptDialog, writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { notify } from "../util/notify";
import { assertMsaSourceRevisions, type MsaSourceRevision } from "../plasmid/msa-source-revisions";

export function promptVaultExportPath(app: App, title: string, defaultPath: string): Promise<string | null> {
  return promptDialog(app, {
    title,
    message: "Save to the vault. You can change the folder or name.",
    initialValue: defaultPath,
    submitText: "Save",
    validate: (value) => {
      if (!(value.split("/").pop() ?? "").trim()) return "Enter a file name after the last /.";
      return /[\\:*?"<>|]/.test(value) ? "Remove \\ : * ? \" < > | from the path." : null;
    },
  });
}

/** Returns the written path, or null when the scientist cancels or the write fails. */
export async function saveMsaExportFile(
  app: App,
  label: string,
  defaultPath: string,
  content: string | ((privacy: StandaloneExportPrivacy) => string),
  sourcePaths: readonly string[] = [],
  isPrivate = false,
  options?: { button: HTMLButtonElement; report?: TFile; sourceRevisions?: MsaSourceRevision[] },
): Promise<string | null> {
  if (options?.button.disabled) return null;
  if (options) options.button.disabled = true;
  try {
    const protectedFiles = sourcePaths.map(path => app.vault.getAbstractFileByPath(path)).filter((file): file is TFile => file instanceof TFile);
    if (options?.report) protectedFiles.push(options.report);
    const privacy = await prepareStandaloneExport(app, sourcePaths, isPrivate);
    const projected = privacy.text(typeof content === "function" ? content(privacy) : content, /fasta/i.test(label) ? ";" : "#");
    defaultPath = privacy.label(defaultPath);
    const path = await promptVaultExportPath(app, `Save ${label}`, defaultPath);
    if (!path) return null;
    await privacy.assertCurrent();
    const written = await writeVaultTextWithCollisionPromptBuilt(app, privacy.label(path), () => projected, { privacy, sourcePaths }, {
      protectedFiles,
      canWrite: options?.sourceRevisions?.length ? async () => {
        await assertMsaSourceRevisions(app.vault, options.sourceRevisions);
        return true;
      } : undefined,
    });
    if (written) notify.ok(`Saved ${label} to ${written}`);
    return written;
  } catch (error) {
    if (!(error instanceof StandaloneExportCancelled)) notify.error(`Save ${label}`, error);
    return null;
  } finally {
    if (options) options.button.disabled = false;
  }
}
