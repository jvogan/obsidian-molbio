import type { App, MarkdownView, TFile } from "obsidian";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { privateArtifactReferences, privateEmbeddedArtifactReferences } from "../notebook-export-linked-artifacts";
import { notebookExportLinkpathResolver } from "../notebook-export-privacy";
import { standaloneReportPath, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { mutateSourceFrontmatter, parseSourceFrontmatter } from "../util/source-frontmatter";
import { openEditorsDiffer } from "../util/open-note-editor";
import { findUnusedVaultPath } from "../vault-names";
import { vaultPathLockIdentity, vaultPathLockKey } from "../vault-write-lock";
import { entryAttachmentFormat, entryScope, type EntryLinkCandidate } from "./notebook-entry-links";

/** Register device copies as owned evidence in the same write as the entry links.
 * The Share scanner reads these exact paths whenever the entry becomes private. */
export function withUploadedArtifacts(source: string, uploads: readonly EntryLinkCandidate[]): string {
  if (!uploads.length) return source;
  return mutateSourceFrontmatter(source, fm => {
    const key = Object.hasOwn(fm, "artifacts") ? "artifacts" : "molbio-artifacts";
    const existing = fm[key];
    const entries = existing == null ? [] : Array.isArray(existing) ? [...existing] : [existing];
    const paths = new Set(privateArtifactReferences(fm, "").map(ref => ref.path));
    for (const { file } of uploads) if (!paths.has(file.path)) entries.push({ path: file.path, name: file.name });
    fm[key] = entries;
  }, { preserveAppendedListItems: true });
}

/** Replacing an entry must not release either its private status or its
 * earlier evidence to another public note that refers to the same file. */
export function preserveEntryOverwritePrivacy(app: App, path: string, current: string, replacement: string): string {
  const { frontmatter: prior, present } = parseSourceFrontmatter(current);
  if (!prior) {
    if (present) throw new Error("The existing entry's privacy settings cannot be read. Fix its Properties or use a new name.");
    return replacement;
  }
  const wasPrivate = isResearchFrontmatterPrivate(prior);
  const priorEvidence = ["artifacts", "molbio-artifacts"].flatMap(key => [prior[key]].flat().filter(value =>
    value != null && (wasPrivate || (typeof value === "object" && isResearchFrontmatterPrivate(value as Record<string, unknown>)))));
  if (wasPrivate) {
    // Share also treats body embeds and reviewed binary sources as private evidence.
    // Retain their resolved paths as artifact claims when the old body is removed.
    const embeds = privateEmbeddedArtifactReferences(path, current, notebookExportLinkpathResolver(app.metadataCache), app.vault.getFiles());
    for (const ref of embeds) if (ref.path && !priorEvidence.includes(ref.path)) priorEvidence.push(ref.path);
  }
  if (!wasPrivate && !priorEvidence.length) return replacement;
  return mutateSourceFrontmatter(replacement, fm => {
    if (wasPrivate) fm.private = true;
    if (!priorEvidence.length) return;
    const key = Object.hasOwn(fm, "artifacts") ? "artifacts" : "molbio-artifacts";
    const entries = fm[key] == null ? [] : [fm[key]].flat();
    const known = new Set(entries.map(value => JSON.stringify(value)));
    fm[key] = [...entries, ...priorEvidence.filter(value => !known.has(JSON.stringify(value)))];
  }, { preserveAppendedListItems: true });
}

export function reservedEntryUploadWarning(name: string): string | undefined {
  if (name.toLowerCase() === "ro-crate-metadata.json") return `Rename ${name} before attaching it.`;
}

interface StagedCopy {
  path: string;
  upload: File;
  claimPath: string;
  claimText: string;
  claim?: TFile;
  claimMtime?: number;
  file?: TFile;
  mtime?: number;
  contentAttempted?: boolean;
}

// Keep destinations distinct until ownership transfer or rollback finishes.
const uploadReservations = new WeakMap<object, Set<string>>();

/** Rollback is rare and destructive. Check sources as well as the link index:
 * a newly saved link can precede its metadata event. */
async function mayBeReferenced(app: App, copy: StagedCopy, batchClaims: ReadonlyMap<TFile, StagedCopy>): Promise<boolean> {
  const index = app.metadataCache?.resolvedLinks;
  if (!index || !app.vault.getMarkdownFiles || !app.workspace?.getLeavesOfType) return true;
  const filename = copy.path.split("/").at(-1)!.normalize("NFC").toLowerCase();
  const mentions = (text: string): boolean => {
    const decoded = text.replace(/(?:%[\da-f]{2})+/gi, run => { try { return decodeURIComponent(run); } catch { return run; } });
    return [text, decoded, decoded.replace(/\\(.)/g, "$1")].some(value => value.normalize("NFC").toLowerCase().includes(filename));
  };
  const notes = app.vault.getMarkdownFiles().map(file => ({ file, path: file.path, mtime: file.stat.mtime, size: file.stat.size }));
  const generatedClaims = new Set<string>();
  for (const note of notes) {
    const source = await app.vault.read(note.file);
    const staged = batchClaims.get(note.file);
    if (staged && note.path === staged.claimPath && note.mtime === staged.claimMtime
      && source === staged.claimText && !openEditorsDiffer(app, note.path, source)) {
      generatedClaims.add(note.path);
      continue;
    }
    if (mentions(source)) return true;
  }
  if (app.vault.getMarkdownFiles().length !== notes.length || notes.some(note =>
    app.vault.getAbstractFileByPath(note.path) !== note.file || note.file.stat.mtime !== note.mtime || note.file.stat.size !== note.size)) return true;
  return !app.metadataCache.resolvedLinks || Object.entries(app.metadataCache.resolvedLinks).some(
    ([source, links]) => !generatedClaims.has(source) && Object.hasOwn(links, copy.path))
    || app.workspace.getLeavesOfType("markdown").some(leaf => {
      const view = leaf.view as Partial<MarkdownView>;
      if (!view.editor) return false;
      const draft = view.editor.getValue();
      const staged = view.file && batchClaims.get(view.file);
      return !(staged && generatedClaims.has(staged.claimPath) && draft === staged.claimText) && mentions(draft);
    });
}

/** The picker holds only device files. Staging starts after the save decision,
 * with an adjacent private artifact claim visible before each binary write. */
export class EntryUploads {
  private readonly copies: StagedCopy[] = [];
  private readonly reservations: Set<string>;
  savedOwner?: string;

  constructor(private app: App, private uploads: readonly File[], private checkCurrent: () => void) {
    const vault = vaultPathLockIdentity(app.vault);
    const reservations = uploadReservations.get(vault) ?? new Set<string>();
    uploadReservations.set(vault, reservations);
    this.reservations = reservations;
  }

  async stage(entryPath: string): Promise<EntryLinkCandidate[]> {
    const app = this.app;
    const entryKey = vaultPathLockKey(entryPath);
    const candidates: EntryLinkCandidate[] = [];
    for (const upload of this.uploads) {
      this.checkCurrent();
      const format = entryAttachmentFormat(upload.name);
      if (!format) throw new Error(`Unsupported attachment: ${upload.name}`);
      const reserved = reservedEntryUploadWarning(upload.name);
      if (reserved) throw new Error(reserved);
      const bytes = await upload.arrayBuffer();
      if (bytes.byteLength !== upload.size) throw new Error(`Could not read all of ${upload.name}. Choose the file again.`);
      const availablePath = await app.fileManager.getAvailablePathForAttachment(upload.name, entryPath);
      if (availablePath.split("/").some(part => !part || part.startsWith(".") || part.includes("\\")) || !entryScope(app)(availablePath)) {
        throw new Error("Choose an Obsidian attachment folder within the Notebook’s working scope.");
      }
      this.checkCurrent();
      const path = findUnusedVaultPath(app, availablePath, undefined, candidate => this.reservations.has(vaultPathLockKey(candidate)));
      const claimText = `---\nprivate: true\nartifacts:\n  - path: ${JSON.stringify(path)}\n---\nNotebook attachment awaiting its entry.\n`;
      const claimPath = standaloneReportPath(app, path, candidate => vaultPathLockKey(candidate) === entryKey);
      const copy: StagedCopy = { path, upload, claimPath, claimText };
      this.reservations.add(vaultPathLockKey(path));
      this.copies.push(copy);
      const file = await writeWithPrivateOwnership(app, { file: { path: copy.claimPath, content: claimText } }, { path, content: bytes }, {
        onOwnerWritten: claim => {
          copy.claim = claim;
          copy.claimMtime = claim.stat.mtime;
        },
        beforeContent: async () => {
          if (!await this.currentClaim(copy)) throw new Error("The attachment ownership note changed. Save again.");
        },
        onContentWrite: () => {
          this.checkCurrent();
          if (app.vault.getAbstractFileByPath(path)) throw new Error(`${path} already exists. Save again to choose a free filename.`);
          copy.contentAttempted = true;
        },
      });
      copy.file = file;
      copy.mtime = file.stat.mtime;
      candidates.push({ kind: format.kind, name: file.name, file, detail: `${format.label} · ${file.path}` });
    }
    for (const { file, path, mtime, upload } of this.copies) {
      if (!file || file.path !== path || app.vault.getAbstractFileByPath(path) !== file || file.stat.mtime !== mtime || file.stat.size !== upload.size) {
        throw new Error(`${path} changed during upload. Review the files and save again.`);
      }
    }
    this.checkCurrent();
    return candidates;
  }

  private async currentClaim(copy: StagedCopy): Promise<boolean> {
    const { claim, claimPath, claimText } = copy;
    return !!claim && await this.app.vault.read(claim) === claimText && claim.path === claimPath && claim.stat.mtime === copy.claimMtime
      && this.app.vault.getAbstractFileByPath(claimPath) === claim && !openEditorsDiffer(this.app, claimPath, claimText);
  }

  async finish(): Promise<void> {
    const app = this.app;
    const retained = new Set<string>();
    const copies = this.copies.splice(0).reverse();
    const batchClaims = new Map<TFile, StagedCopy>();
    for (const copy of copies) if (copy.claim) batchClaims.set(copy.claim, copy);
    for (const copy of copies) {
      const { file, path, upload, mtime, claim } = copy;
      let transferred = false;
      try {
        if (this.savedOwner) {
          // A template or another editor can change the entry just after the
          // save. Keep its staging claim unless the transfer really landed.
          const owner = app.vault.getAbstractFileByPath(this.savedOwner) as TFile | null;
          const source = owner ? await app.vault.read(owner) : "";
          transferred = !!owner && privateArtifactReferences(parseSourceFrontmatter(source).frontmatter ?? {}, this.savedOwner).some(ref => ref.path === path);
          if (!transferred) continue;
        } else if (file || (copy.contentAttempted && app.vault.getAbstractFileByPath(path))) {
          if (!file || file.path !== path || app.vault.getAbstractFileByPath(path) !== file) continue;
          const current = new Uint8Array(await app.vault.readBinary(file));
          const original = new Uint8Array(await upload.arrayBuffer());
          if (file.stat.mtime !== mtime || current.length !== original.length || !current.every((byte, index) => byte === original[index])
            || await mayBeReferenced(app, copy, batchClaims) || !await this.currentClaim(copy)
            || file.stat.mtime !== mtime || file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
            continue;
          }
          await app.fileManager.trashFile(file);
        }
        if (claim && await this.currentClaim(copy)) await app.fileManager.trashFile(claim);
      } catch {
        // A failed read or trash leaves ownership uncertain. Report what still exists.
      } finally {
        if (!transferred && copy.contentAttempted) {
          if (app.vault.getAbstractFileByPath(path)) retained.add(path);
          if (file && file.path !== path && app.vault.getAbstractFileByPath(file.path) === file) retained.add(file.path);
        }
        if (app.vault.getAbstractFileByPath(copy.claimPath)) retained.add(copy.claimPath);
        if (claim && claim.path !== copy.claimPath && app.vault.getAbstractFileByPath(claim.path) === claim) retained.add(claim.path);
        this.reservations.delete(vaultPathLockKey(path));
      }
    }
    if (retained.size) throw new Error(`${this.savedOwner ? "Entry saved." : "Entry not saved."} Review the remaining files: ${[...retained].join(", ")}.`);
  }
}
