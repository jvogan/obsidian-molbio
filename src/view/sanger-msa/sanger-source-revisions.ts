import { TFile, type App } from "obsidian";
import type { SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import { computeVaultBinaryRevision, computeVaultRevision } from "../../vault-revision";

export class SangerVerificationSourcesChangedError extends Error {
  constructor(public readonly path: string) {
    super(`${path} changed. Reload the source files and align again before saving verification.`);
    this.name = "SangerVerificationSourcesChangedError";
  }
}

/** Cheap final check usable inside Vault.process, after the async hash check. */
export function assertSangerSourceRevisionStats(
  app: App,
  snapshots: readonly SangerSourceRevision[],
): void {
  for (const snapshot of snapshots) {
    const file = app.vault.getAbstractFileByPath(snapshot.path);
    if (!(file instanceof TFile) || file.path !== snapshot.path
      || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size) {
      throw new SangerVerificationSourcesChangedError(snapshot.path);
    }
  }
}

/**
 * Recheck the exact inputs that produced the review. File metadata is a cheap
 * early rejection; the content hash also catches same-size/same-mtime edits.
 * The target note still needs an expectedRevision inside its atomic write.
 */
export async function assertSangerSourceRevisions(
  app: App,
  snapshots: readonly SangerSourceRevision[],
): Promise<void> {
  for (const snapshot of snapshots) {
    const file = app.vault.getAbstractFileByPath(snapshot.path);
    const unchangedStat = (): boolean => file instanceof TFile
      && file.path === snapshot.path
      && file.stat.mtime === snapshot.mtime
      && file.stat.size === snapshot.size;
    if (!(file instanceof TFile) || !unchangedStat()) {
      throw new SangerVerificationSourcesChangedError(snapshot.path);
    }
    let source: string | ArrayBuffer;
    try {
      source = snapshot.kind === "binary"
        ? await app.vault.readBinary(file)
        : await app.vault.read(file);
    } catch {
      throw new SangerVerificationSourcesChangedError(snapshot.path);
    }
    if (
      !unchangedStat()
      || app.vault.getAbstractFileByPath(snapshot.path) !== file
      || (typeof source === "string" ? computeVaultRevision(source) : computeVaultBinaryRevision(source)) !== snapshot.revision
    ) {
      throw new SangerVerificationSourcesChangedError(snapshot.path);
    }
  }
  assertSangerSourceRevisionStats(app, snapshots);
}
