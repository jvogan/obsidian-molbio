/**
 * Leave one shared note out of team memory from the Team memory list, and undo that byte for byte.
 *
 * The privacy write is bound to the source revision in the preview. Undo restores the previous bytes only while
 * the note still holds exactly the bytes the privacy writer committed.
 */
import { existsSync, readFileSync } from "fs";
import { posix, resolve } from "path";
import { TFile, type App } from "obsidian";
import { GBRAIN_PROJECTION_MANIFEST } from "../addons/gbrain/src/projection-writer.mjs";
import { isManagedExportPath } from "./notebook-export-root";
import { isTeamInventoryProtectedWrite } from "./team-inventory-access";
import type { GBrainRecordInput, TeamMemoryCollection } from "./team-memory-projection";
import { SafeProcessConflictError } from "./util/frontmatter-safe";
import { atomicProcessVaultText, AtomicVaultTextConflictError, isContainedDesktopPath } from "./util/source-frontmatter";
import { setMolBioNotePrivacy } from "./vault-metadata";
import { computeVaultBinaryRevision, type VaultRevision } from "./vault-revision";
import { assertOpenEditorsCurrent, UnsavedEditorEditsError } from "./view/workbench-sequence-edit-guard";

/** What Undo needs: the note's bytes before the change and the exact text the change wrote. */
export interface TeamMemoryLeftOut {
  readonly path: string;
  readonly name: string;
  readonly file: TFile;
  readonly bytes: Uint8Array;
  readonly before: string;
  readonly written: string;
}

/** A refusal in plain words. `final`: Undo can never succeed for this change, so it is dropped. */
export class TeamMemoryShareRefusal extends Error {
  constructor(message: string, readonly final = false) {
    super(message);
    this.name = "TeamMemoryShareRefusal";
  }
}

const shareSources = new WeakMap<TeamMemoryCollection, Map<string, GBrainRecordInput | null>>();

export function teamMemoryShareSource(collection: TeamMemoryCollection | null, path: string): GBrainRecordInput | null {
  if (!collection) return null;
  let sources = shareSources.get(collection);
  if (!sources) {
    sources = new Map();
    for (const record of collection.records) {
      // The projector normalizes paths. Flag collisions even when one source has the exact displayed spelling.
      const key = record.sourcePath.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
      sources.set(key, sources.has(key) ? null : record);
    }
    shareSources.set(collection, sources);
  }
  return sources.get(path) ?? null;
}

function hasProjectionManifest(root: string | undefined, path: string): boolean {
  if (!root) return false;
  let folder = posix.dirname(path);
  while (true) {
    const manifest = resolve(root, folder, GBRAIN_PROJECTION_MANIFEST);
    if (isContainedDesktopPath(root, manifest) && existsSync(manifest)) return true;
    if (folder === "." || folder === "/" || folder === "//") return false;
    folder = posix.dirname(folder);
  }
}

/** Includes projection folders whose dotfile is hidden from Obsidian's file list. */
export function isTeamMemoryExportCopy(collection: TeamMemoryCollection | null, path: string): boolean {
  if (!collection) return true;
  const record = teamMemoryShareSource(collection, path);
  const fm = record?.frontmatter;
  return isManagedExportPath(path) || record?.managedExport === true
    || (typeof fm?.projection_schema === "string" && typeof fm.projection_profile === "string" && typeof fm.source_path === "string")
    || hasProjectionManifest(collection.vaultRoots?.[0], path);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function readBytes(app: App, file: TFile, name: string): Promise<Uint8Array> {
  const vault = app.vault as App["vault"] & { readBinary?: (target: TFile) => Promise<ArrayBuffer> };
  if (typeof vault.readBinary !== "function") throw new TeamMemoryShareRefusal(`MolBio cannot read the exact bytes of "${name}" here, so it left the note as it is.`);
  return new Uint8Array(await vault.readBinary(file));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function teamMemoryPreviewChanged(): TeamMemoryShareRefusal {
  return new TeamMemoryShareRefusal("This note changed since the preview. Refresh preview.");
}

function assertInventoryWritable(app: App, path: string, source: string): void {
  if (isTeamInventoryProtectedWrite(app.vault, path, source, source)) {
    throw new TeamMemoryShareRefusal("Change this note through Team inventory.");
  }
}

function checkBeforeReplacement(
  app: App, path: string, expected: Uint8Array, checkCurrent: () => void, changed: () => Error,
): () => void {
  const adapter = app.vault.adapter as { getBasePath?: () => string };
  const root = adapter?.getBasePath?.();
  if (!root) throw new TeamMemoryShareRefusal("MolBio cannot check that the note matches exactly here.");
  const target = resolve(root, ...path.split("/"));
  // The atomic writer has checked the target and its ancestors when it calls this hook, just before rename.
  return () => {
    checkCurrent();
    if (adapter.getBasePath?.() !== root || !sameBytes(readFileSync(target), expected)) throw changed();
  };
}

/**
 * Mark the note at `path` private, as "Notebook: Mark note private" does. Refuses, changing nothing, when the note is
 * gone, is not UTF-8 text (its bytes could not come back exactly), has unsaved edits in an editor, changes during the
 * write, or the writer itself refuses it. Returns what Undo needs, or null when nothing changed or the writer reported
 * no text.
 */
export async function leaveTeamMemoryNoteOut(app: App, path: string, name: string, expectedRevision: VaultRevision): Promise<TeamMemoryLeftOut | null> {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) throw teamMemoryPreviewChanged();
  const changed = () => new TeamMemoryShareRefusal(`"${name}" changed while MolBio was saving it, so MolBio left it as it is. Try again.`);
  try {
    const bytes = await readBytes(app, file, name);
    let before: string;
    try {
      before = utf8.decode(bytes);
    } catch {
      throw new TeamMemoryShareRefusal(`"${name}" is not saved as UTF-8 text, so MolBio left it as it is.`);
    }
    // Obsidian's vault.read drops a UTF-8 BOM, so the preview saw these bytes without it; the writer below keeps it.
    const revision = computeVaultBinaryRevision(bytes);
    const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    if (revision !== expectedRevision && !(bom && computeVaultBinaryRevision(bytes.subarray(3)) === expectedRevision)) {
      throw teamMemoryPreviewChanged();
    }
    const current = () => {
      if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) throw teamMemoryPreviewChanged();
      assertInventoryWritable(app, path, before);
      assertOpenEditorsCurrent(app, file, before);
    };
    current();
    const beforeCommit = checkBeforeReplacement(app, path, bytes, current, changed);
    const result = await setMolBioNotePrivacy(app, file, true, undefined, undefined, { expectedRevision: revision, assertCurrent: current, beforeCommit });
    if (result.source === undefined || result.source === before) return null;
    return { path, name, file, bytes, before, written: result.source };
  } catch (error) {
    if (error instanceof TeamMemoryShareRefusal) throw error;
    if (error instanceof UnsavedEditorEditsError) throw new TeamMemoryShareRefusal(`"${name}" has unsaved edits. Save them, then try again.`);
    if (error instanceof SafeProcessConflictError || error instanceof AtomicVaultTextConflictError) throw changed();
    throw new TeamMemoryShareRefusal(`Could not mark "${name}" private. ${message(error)}`);
  }
}

/** Put back the bytes the note held before `leaveTeamMemoryNoteOut`, only while it holds exactly what that wrote. */
export async function restoreTeamMemoryNote(app: App, record: TeamMemoryLeftOut): Promise<void> {
  const { file, path, name } = record;
  const changed = () => new TeamMemoryShareRefusal(`"${name}" changed after it was marked private, so Undo left it as it is.`, true);
  const sameFile = () => {
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
      throw new TeamMemoryShareRefusal(`"${name}" moved or was replaced, so Undo left it as it is.`, true);
    }
  };
  const current = () => {
    sameFile();
    assertInventoryWritable(app, path, record.written);
    assertOpenEditorsCurrent(app, file, record.written);
  };
  const writtenBytes = encoder.encode(record.written);
  try {
    sameFile();
    if (!sameBytes(await readBytes(app, file, name), writtenBytes)) throw changed();
    current();
    const beforeCommit = checkBeforeReplacement(app, path, writtenBytes, current, changed);
    // Use the same vault replacement as the privacy write. Editors may normalize BOM and line endings on save.
    await atomicProcessVaultText(app, file, (source) => {
      if (source !== record.written) throw changed();
      return record.before;
    }, { beforeCommit });
  } catch (error) {
    if (error instanceof TeamMemoryShareRefusal) throw error;
    if (error instanceof AtomicVaultTextConflictError) throw changed();
    if (error instanceof UnsavedEditorEditsError) {
      throw new TeamMemoryShareRefusal(`"${name}" has unsaved edits, so Undo left it as it is. Save or undo them, then try again.`);
    }
    throw new TeamMemoryShareRefusal(`Undo could not restore "${name}". ${message(error)}`);
  }
  if (!sameBytes(await readBytes(app, file, name), record.bytes)) {
    throw new TeamMemoryShareRefusal(`Undo wrote "${name}", but it does not read back as it was. Check the note.`, true);
  }
}
