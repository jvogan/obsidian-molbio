/**
 * One plugin-scoped, event-maintained view of note identity and vault scope.
 * Surfaces query this index instead of building their own path/classification
 * maps. Rich surface-specific rows may still cache their additional details.
 */

import type { App, EventRef, TFile } from "obsidian";
import { noteReferencePath } from "./note-references";
import { homeRecentKindForNote, type HomeEntityKind } from "./view/home-model";
import { classifyNotebookKind, type ClassifiedKind } from "./notebook-classify";
import { extractFirstPlasmidBlock } from "./plasmid/feature-yaml";
import { parsePlasmidBlock } from "./plasmid/parse";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { readCloningNoteMetadata } from "./cloning-note-metadata";
import { buildVaultPathResolver, type VaultPathResolver } from "./vault-path-resolver";
import {
  exportRootsFromPaths,
  isDefaultScopePath,
  isExportedPath,
  isLegacyProvenanceSidecarPath,
} from "./vault-scope";

export interface VaultNoteFile {
  path: string;
  basename?: string;
  extension: string;
  stat?: { mtime?: number; size?: number };
  parent?: { path?: string } | null;
}

export interface VaultNoteIndexEntry {
  path: string;
  file: TFile;
  /** Home's counted/continue kind. Null means Home does not show this note. */
  kind: HomeEntityKind | null;
  notebookKind: ClassifiedKind;
  /** Managed export or RO-Crate package member. */
  isExport: boolean;
  /** Exact for parsed plasmid blocks; frontmatter fallback for old notes. */
  sequencePresent: boolean | null;
  /** Length read from the same parsed map as sequence presence. */
  plasmidLength?: number;
  /** Whether the path contains a validly fenced plasmid block. */
  hasPlasmidBlock: boolean;
  /** Notebook's existing broad inclusion rule, cached with the classification. */
  notebookRelevant: boolean;
  mtime: number;
  size: number;
  frontmatter: Record<string, unknown> | null;
  /** Source snapshot shared with the graph cache and content-aware surfaces. */
  sourceText?: string;
}

export function countIndexedMolBioNotes(entries: readonly VaultNoteIndexEntry[]): { total: number; plasmids: number } {
  let total = 0;
  let plasmids = 0;
  for (const entry of entries) {
    if (!entry.notebookRelevant) continue;
    total++;
    if (entry.notebookKind === "plasmid") plasmids++;
  }
  return { total, plasmids };
}

/** A trace note represents its recorded file, even after the note is renamed. Older notes
 * without a recorded file represent a raw trace with the same stem in their folder. */
export function withoutRepresentedTraces<T extends { path: string }>(
  app: App, entries: readonly T[], traceMetadata: (entry: T) => Record<string, unknown> | null,
): T[] {
  const recordedPaths = new Set<string>();
  const legacyStems = new Set<string>();
  for (const entry of entries) {
    if (!/\.md$/i.test(entry.path)) continue;
    const metadata = traceMetadata(entry);
    if (!metadata) continue;
    const recorded = metadata["molbio-verification-trace"];
    if (typeof recorded === "string" && recorded.trim()) {
      recordedPaths.add(noteReferencePath(recorded, app, entry.path));
    } else {
      legacyStems.add(entry.path.slice(0, -3));
    }
  }
  return entries.filter(entry => !/\.(?:ab1|abi|scf)$/i.test(entry.path)
    || (!recordedPaths.has(entry.path) && !legacyStems.has(entry.path.slice(0, -4))));
}

export interface VaultNoteScope {
  includeExports?: boolean;
  includeUiFixtures?: boolean;
  excludeShareExports?: boolean;
  includeLegacyProvenanceSidecars?: boolean;
  /** Folder paths; each folder includes all descendant notes. */
  folders?: readonly string[];
}

export type VaultNotePathChangeItem =
  | { type: "rename"; oldPath: string; newPath: string; descendants: boolean }
  | { type: "delete"; path: string; descendants: boolean };

export type VaultNotePathChange = VaultNotePathChangeItem
  | { type: "batch"; changes: readonly VaultNotePathChangeItem[] };

export interface VaultNoteIndexHost {
  settings?: { vaultIncludeExports?: boolean; notebookTemplatesFolder?: string };
  registerEvent?(event: EventRef): void;
  setVaultIncludeExports?(include: boolean): Promise<void> | void;
  saveSettings?(): Promise<void>;
}

export interface VaultNoteIndexMetrics {
  vaultListings: number;
  sourceReads: number;
  indexedFiles: number;
  indexedNotes: number;
}

interface AppLike extends App {
  vault: App["vault"] & {
    getFiles(): VaultNoteFile[];
    cachedRead(file: TFile): Promise<string>;
    on(name: string, callback: (...args: any[]) => void): EventRef;
  };
  metadataCache: App["metadataCache"] & {
    on(name: string, callback: (...args: any[]) => void): EventRef;
    getFileCache(file: TFile): { frontmatter?: unknown } | null;
  };
}

const NOTE_EXTENSIONS = new Set(["md", "canvas", "ab1", "abi", "scf"]);
const noteIndexes = new WeakMap<object, { host: VaultNoteIndexHost; index: VaultNoteIndex }>();

/** Construct or return the single note index owned by a plugin/App pair. */
export function getOrCreateVaultNoteIndex(app: App, host: VaultNoteIndexHost): VaultNoteIndex {
  const key = app as unknown as object;
  const current = noteIndexes.get(key);
  if (current?.host === host) return current.index;
  current?.index.dispose();
  const index = new VaultNoteIndex(app as AppLike, host);
  noteIndexes.set(key, { host, index });
  return index;
}

/** Return the already-registered note index, if the plugin has initialized it. */
export function getVaultNoteIndex(app: App): VaultNoteIndex | null {
  return noteIndexes.get(app as unknown as object)?.index ?? null;
}

/** True for one of the note-like files the Home, Library, Notebook, or graph uses. */
export function isIndexedVaultNote(file: Pick<VaultNoteFile, "extension">): boolean {
  return NOTE_EXTENSIONS.has(String(file.extension ?? "").toLowerCase());
}

export class VaultNoteIndex {
  private readonly entries = new Map<string, VaultNoteIndexEntry>();
  private readonly molbioIdPaths = new Map<string, Set<string>>();
  private readonly inventoryIdPaths = new Map<string, Set<string>>();
  private readonly identityKeysByPath = new Map<string, { molbio: string[]; inventory: string[] }>();
  private readonly knownFiles = new Map<string, VaultNoteFile>();
  private readonly listeners = new Set<() => void>();
  private readonly pathChangeListeners = new Set<(change: VaultNotePathChange) => void>();
  private readonly pendingPathChanges: VaultNotePathChangeItem[] = [];
  private readonly eventDisposers: Array<() => void> = [];
  private readonly pendingUpdates = new Set<Promise<void>>();
  private readonly pendingByPath = new Map<string, { file: VaultNoteFile; next: UpsertRequest | null; promise: Promise<void> }>();
  private readonly pathGenerations = new Map<string, number>();
  private readonly dirtyFiles = new Map<string, VaultNoteFile>();
  private exportRoots = new Set<string>();
  private unresolved = new Set<string>();
  private readonly resolutionRetries = new Map<string, { file: VaultNoteFile; mtime: number; size: number; metadata: boolean }>();
  private pendingEvents: PendingIndexEvent[] = [];
  private ready: Promise<void> | null = null;
  private isReady = false;
  private retryAfterBuild = false;
  private isDisposed = false;
  private pathChangeNotificationScheduled = false;
  private notificationScheduled = false;
  private notifiedScopeKey: string;
  private listingCount = 0;
  private readCount = 0;

  constructor(private readonly app: AppLike, private readonly host: VaultNoteIndexHost) {
    this.notifiedScopeKey = this.scopeKey;
    const register = (event: EventRef, owner: { offref?: (ref: EventRef) => void }) => {
      this.eventDisposers.push(() => {
        if (owner.offref) owner.offref(event);
        else (event as EventRef & { off?: () => void }).off?.();
      });
      this.host.registerEvent?.(event);
    };
    register(app.vault.on("create", (file) => this.onUpsert(file, true)), app.vault);
    register(app.vault.on("modify", (file) => this.onUpsert(file, true)), app.vault);
    register(app.vault.on("delete", (file) => this.onDelete(file)), app.vault);
    register(app.vault.on("rename", (file, oldPath) => this.onRename(file, oldPath)), app.vault);
    // Neither mtime nor size proves that a metadata event has unchanged
    // source (external editors can preserve both). Read that path again.
    register(app.metadataCache.on("changed", (file) => this.onUpsert(file, true)), app.metadataCache);
    register(app.metadataCache.on("resolved", () => this.retryUnresolved()), app.metadataCache);
  }

  /** Release old-host listeners when this module's registry survives host recreation. */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    for (const dispose of this.eventDisposers.splice(0)) dispose();
    this.listeners.clear();
    this.pathChangeListeners.clear();
    this.pendingPathChanges.length = 0;
    this.pendingEvents = [];
    this.entries.clear();
    this.molbioIdPaths.clear();
    this.inventoryIdPaths.clear();
    this.identityKeysByPath.clear();
    this.knownFiles.clear();
    this.dirtyFiles.clear();
    this.unresolved.clear();
    this.resolutionRetries.clear();
    this.pendingByPath.clear();
    this.pathGenerations.clear();
    const appKey = this.app as unknown as object;
    if (noteIndexes.get(appKey)?.index === this) noteIndexes.delete(appKey);
  }

  get includeExports(): boolean {
    return this.host.settings?.vaultIncludeExports === true;
  }

  get scopeKey(): string {
    return JSON.stringify([this.includeExports, this.host.settings?.notebookTemplatesFolder ?? ""]);
  }

  /** Settings can change scope without changing any note or source snapshot. */
  refreshScope(): void {
    const key = this.scopeKey;
    if (this.notifiedScopeKey === key) return;
    this.notifiedScopeKey = key;
    this.notifyIfReady();
  }

  get readyState(): boolean {
    return this.isReady;
  }

  /** True only when the initial build and every queued update have settled. */
  get settledState(): boolean {
    return this.isReady
      && this.pendingEvents.length === 0
      && this.pendingUpdates.size === 0
      && this.dirtyFiles.size === 0;
  }

  /** True when the index is settled apart from an in-flight update for one exact file object. */
  isSettledExcept(ignoredFile?: VaultNoteFile): boolean {
    if (!ignoredFile) return this.settledState;
    if (!this.isReady || this.pendingEvents.length > 0) return false;
    const ignoredPath = ignoredFile.path;
    for (const [path, file] of this.dirtyFiles) {
      if (path !== ignoredPath || file !== ignoredFile) return false;
    }
    for (const [path, state] of this.pendingByPath) {
      if (path !== ignoredPath || state.file !== ignoredFile) return false;
      if (state.next && state.next.file !== ignoredFile) return false;
    }
    return this.pendingUpdates.size === (this.pendingByPath.has(ignoredPath) ? 1 : 0);
  }

  getExportRoots(): ReadonlySet<string> {
    return this.exportRoots;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribePathChanges(listener: (change: VaultNotePathChange) => void): () => void {
    this.pathChangeListeners.add(listener);
    return () => this.pathChangeListeners.delete(listener);
  }

  private notifyPathChange(change: VaultNotePathChange): void {
    if (this.pathChangeListeners.size === 0) return;
    if (change.type === "batch") this.pendingPathChanges.push(...change.changes);
    else this.pendingPathChanges.push(change);
    if (this.pathChangeNotificationScheduled) return;
    this.pathChangeNotificationScheduled = true;
    queueMicrotask(() => {
      this.pathChangeNotificationScheduled = false;
      const changes = this.pendingPathChanges.splice(0);
      if (changes.length === 0 || this.pathChangeListeners.size === 0) return;
      const update: VaultNotePathChange = changes.length === 1
        ? changes[0]
        : { type: "batch", changes };
      for (const listener of this.pathChangeListeners) {
        try {
          listener(update);
        } catch (error) {
          console.warn("[molbio] note index path-change subscriber failed:", error);
        }
      }
    });
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.warn("[molbio] note index subscriber failed:", error);
      }
    }
  }

  private notifyIfReady(): void {
    if (this.isDisposed || !this.isReady || this.notificationScheduled) return;
    this.notificationScheduled = true;
    queueMicrotask(() => {
      this.notificationScheduled = false;
      if (!this.isDisposed && this.isReady) this.notify();
    });
  }

  async ensureReady(): Promise<void> {
    if (!this.ready) {
      const build = this.buildSnapshot();
      this.ready = build;
      try {
        await build;
      } catch (error) {
        if (this.ready === build) this.ready = null;
        this.isReady = false;
        throw error;
      }
    } else {
      await this.ready;
    }
    if (this.isReady && this.dirtyFiles.size > 0) await this.retryDirtyFiles();
  }

  /** Wait for event work already queued on this index to settle. */
  async settle(): Promise<void> {
    await this.ensureReady();
    while (this.pendingUpdates.size > 0) {
      await Promise.all([...this.pendingUpdates].map((pending) => pending.catch(() => undefined)));
    }
    this.refreshScope();
  }

  isInScope(path: string, scope: VaultNoteScope = {}): boolean {
    const sidecar = isLegacyProvenanceSidecarPath(path);
    if (sidecar ? !scope.includeLegacyProvenanceSidecars : !isDefaultScopePath(path, {
      includeExports: scope.includeExports ?? this.includeExports,
      includeUiFixtures: scope.includeUiFixtures,
      excludeShareExports: scope.excludeShareExports,
      exportRoots: this.exportRoots,
      notebookTemplatesFolder: this.host.settings?.notebookTemplatesFolder,
    })) return false;
    const folders = (scope.folders ?? []).map(normalizeFolder).filter(Boolean);
    return folders.length === 0 || folders.some(folder => path === folder || path.startsWith(`${folder}/`));
  }

  /** Query entries at one scope. No vault enumeration or source read occurs. */
  query(scope: VaultNoteScope = {}): VaultNoteIndexEntry[] {
    this.refreshScope();
    const rows: VaultNoteIndexEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!this.isInScope(entry.path, scope)) continue;
      rows.push(entry);
    }
    return rows.sort((a, b) => a.path.localeCompare(b.path));
  }

  allEntries(): VaultNoteIndexEntry[] {
    return [...this.entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Build a path resolver backed by the event-maintained note identity maps. */
  buildPathResolver(paths: readonly string[] = this.query().map((entry) => entry.path)): VaultPathResolver {
    return buildVaultPathResolver(paths, (reference) => this.identityPathCandidates(reference));
  }

  /** Vault paths claiming a MolBio or inventory ID; duplicates remain visible. */
  identityPathCandidates(reference: string): readonly string[] {
    const key = identityKey(reference);
    if (!key) return [];
    const paths = new Set([
      ...(this.molbioIdPaths.get(key) ?? []),
      ...(this.inventoryIdPaths.get(key) ?? []),
    ]);
    return [...paths].sort((a, b) => a.localeCompare(b));
  }

  private setEntry(entry: VaultNoteIndexEntry): void {
    if (this.isDisposed) return;
    this.unindexIdentityPath(entry.path);
    this.entries.set(entry.path, entry);
    const keys = noteIdentityKeys(entry.frontmatter, entry.notebookKind === "inventory");
    const { molbio, inventory } = keys;
    this.identityKeysByPath.set(entry.path, keys);
    for (const key of molbio) addIndexedPath(this.molbioIdPaths, key, entry.path);
    for (const key of inventory) addIndexedPath(this.inventoryIdPaths, key, entry.path);
  }

  private deleteEntry(path: string): void {
    this.entries.delete(path);
    this.unindexIdentityPath(path);
  }

  private unindexIdentityPath(path: string): void {
    const keys = this.identityKeysByPath.get(path);
    if (!keys) return;
    for (const key of keys.molbio) removeIndexedPath(this.molbioIdPaths, key, path);
    for (const key of keys.inventory) removeIndexedPath(this.inventoryIdPaths, key, path);
    this.identityKeysByPath.delete(path);
  }

  /** Changes whenever an event can invalidate a source snapshot at this path. */
  sourceGeneration(path: string): number {
    return this.currentGeneration(path);
  }

  get(path: string): VaultNoteIndexEntry | null {
    return this.entries.get(path) ?? null;
  }

  getMetrics(): Readonly<VaultNoteIndexMetrics> {
    return {
      vaultListings: this.listingCount,
      sourceReads: this.readCount,
      indexedFiles: this.entries.size,
      indexedNotes: this.entries.size,
    };
  }

  async setIncludeExports(include: boolean): Promise<void> {
    if (this.includeExports === include) return;
    if (this.host.setVaultIncludeExports) {
      await this.host.setVaultIncludeExports(include);
    } else {
      if (this.host.settings) this.host.settings.vaultIncludeExports = include;
      await this.host.saveSettings?.();
    }
    this.refreshScope();
  }

  private onUpsert(rawFile: unknown, force: boolean): void {
    if (this.isDisposed) return;
    const file = noteFile(rawFile);
    const path = file?.path ?? pathOf(rawFile);
    if (!path) return;
    if (isExportManifestPath(path)) {
      if (this.isReady) this.updateExportRoot(path, true);
      else this.pendingEvents.push({ kind: "root", path, present: true });
    }
    if (!file) return;
    if (!isIndexedVaultNote(file)) {
      return;
    }
    const generation = this.bumpGeneration(path);
    this.knownFiles.set(path, file);
    if (!this.isReady) {
      this.pendingEvents.push({
        kind: "upsert",
        request: { file, path, force, generation },
      });
      return;
    }
    this.queueUpsert({ file, path, force, generation });
  }

  private onDelete(rawFile: unknown): void {
    if (this.isDisposed) return;
    const path = pathOf(rawFile);
    if (!path) return;
    if (isExportManifestPath(path)) {
      if (this.isReady) this.updateExportRoot(path, false);
      else this.pendingEvents.push({ kind: "root", path, present: false });
    }
    const descendants = !noteFile(rawFile);
    this.notifyPathChange({ type: "delete", path, descendants });
    this.invalidatePathOrPrefix(path, descendants);
    if (!this.isReady) {
      this.pendingEvents.push({ kind: "remove", path, descendants });
      return;
    }
    this.removePath(path, descendants);
  }

  private onRename(rawFile: unknown, rawOldPath: unknown): void {
    if (this.isDisposed) return;
    const file = noteFile(rawFile);
    const oldPath = typeof rawOldPath === "string" ? rawOldPath : "";
    if (!oldPath) return;
    const path = file?.path ?? pathOf(rawFile);
    if (!path) return;
    const isFolder = !file;
    if (file && !isIndexedVaultNote(file) && !NOTE_EXTENSIONS.has(oldPath.split(".").slice(1).pop()?.toLowerCase() ?? "")
      && !isExportManifestPath(oldPath) && !isExportManifestPath(path)
      && !this.entries.has(oldPath) && !this.dirtyFiles.has(oldPath) && !this.unresolved.has(oldPath)) return;
    this.notifyPathChange({ type: "rename", oldPath, newPath: path, descendants: isFolder });
    this.invalidatePathOrPrefix(oldPath, isFolder);
    this.invalidatePathOrPrefix(path, isFolder);
    if (isExportManifestPath(oldPath)) {
      if (this.isReady) this.updateExportRoot(oldPath, false);
      else this.pendingEvents.push({ kind: "root", path: oldPath, present: false });
    }
    if (isExportManifestPath(path)) {
      if (this.isReady) this.updateExportRoot(path, true);
      else this.pendingEvents.push({ kind: "root", path, present: true });
    }
    if (!file) {
      if (!this.isReady) this.pendingEvents.push({ kind: "rename", file: null, oldPath, newPath: path });
      else void this.renameFolder(oldPath, path);
      return;
    }
    this.knownFiles.set(path, file);
    const generation = this.currentGeneration(path);
    if (!this.isReady) {
      this.pendingEvents.push({ kind: "rename", file, oldPath, newPath: path, generation });
      return;
    }
    this.renamePath(file, oldPath, path, generation);
  }

  private async buildSnapshot(): Promise<void> {
    this.listingCount++;
    const files = this.app.vault.getFiles();
    this.exportRoots = exportRootsFromPaths(files.map((file) => file.path));
    this.knownFiles.clear();
    for (const file of files) {
      if (!isIndexedVaultNote(file)) continue;
      this.knownFiles.set(file.path, file);
    }

    // Four concurrent reads limit pressure. Yield a task after every batch so
    // cached reads cannot starve the renderer's next timer.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (this.isDisposed) return;
    for (let start = 0; start < files.length; start += 4) {
      if (this.isDisposed) return;
      const batch = files.slice(start, start + 4).filter(isIndexedVaultNote);
      await Promise.all(batch.map((file) => this.upsert(file, true, file.path, this.currentGeneration(file.path))));
      if (this.isDisposed) return;
      if (batch.length > 0 && start + 4 < files.length) await yieldToEventLoop();
    }
    const deferredFolderMoves = new Set<VaultNoteFile>();
    while (this.pendingEvents.length > 0 || deferredFolderMoves.size > 0 || this.retryAfterBuild) {
      const pending = this.pendingEvents;
      this.pendingEvents = [];
      for (const event of pending) {
        if (event.kind === "upsert") {
          if (event.request.file.path === event.request.path) {
            await this.upsert(
              event.request.file,
              event.request.force,
              event.request.path,
              event.request.generation,
            );
          }
        } else if (event.kind === "remove") {
          this.removePath(event.path, event.descendants);
        } else if (event.kind === "root") {
          this.updateExportRoot(event.path, event.present);
        } else if (event.file) {
          // An obsolete rename drops its own file's entry at the old path. The path's tracking stays: a later
          // rename, a sync or a folder rename may still need it (each checks the file's current path).
          if (event.file.path !== event.newPath || !isIndexedVaultNote(event.file)) {
            if (this.entries.get(event.oldPath)?.file === event.file) this.deleteEntry(event.oldPath);
            if (this.knownFiles.get(event.oldPath) === event.file) this.unresolved.delete(event.oldPath);
          } else {
            const generation = event.generation ?? this.currentGeneration(event.newPath);
            if (this.entries.has(event.oldPath)) this.renamePath(event.file, event.oldPath, event.newPath, generation);
            else if (!this.entries.has(event.newPath)) {
              this.forgetRenamedFile(event.oldPath, event.file);
              await this.upsert(event.file, true, event.newPath, generation);
            }
          }
        } else {
          await this.renameFolder(event.oldPath, event.newPath, deferredFolderMoves);
        }
      }
      if (this.pendingEvents.length > 0) continue;
      for (const file of [...deferredFolderMoves]) {
        deferredFolderMoves.delete(file);
        const path = file.path;
        if (!isIndexedVaultNote(file) || this.currentFile(path) !== file || this.entries.get(path)?.file === file) continue;
        this.knownFiles.set(path, file);
        await this.upsert(file, true, path, this.currentGeneration(path));
        if (file.path !== path) deferredFolderMoves.add(file);
      }
      if (this.retryAfterBuild) {
        this.retryAfterBuild = false;
        this.retryUnresolved(true);
      }
    }
    if (this.isDisposed) return;
    this.isReady = true;
    this.notify();
  }

  private async upsert(
    file: VaultNoteFile,
    force: boolean,
    path = file.path,
    generation = this.currentGeneration(path),
  ): Promise<void> {
    if (!isIndexedVaultNote(file) || file.path !== path) return;
    const old = this.entries.get(path);
    let cache: ReturnType<AppLike["metadataCache"]["getFileCache"]>;
    try {
      cache = this.app.metadataCache.getFileCache(file as TFile);
    } catch (error) {
      if (this.isCurrentRequest(file, path, generation)) this.markDirty(path, file);
      throw error;
    }
    let frontmatter = asRecord(cache?.frontmatter);
    const mtime = file.stat?.mtime ?? 0;
    const size = file.stat?.size ?? 0;
    const metadataFingerprint = JSON.stringify(frontmatter);
    const fingerprint = `${mtime}:${size}:${metadataFingerprint}`;
    if (!force && old && !this.dirtyFiles.has(path)
      && `${old.mtime}:${old.size}:${JSON.stringify(old.frontmatter)}` === fingerprint) return;

    const extension = file.extension.toLowerCase();
    const markdown = extension === "md";
    const textNote = markdown || extension === "canvas";
    let content = "";
    if (textNote) {
      try {
        this.readCount++;
        content = await this.app.vault.cachedRead(file as TFile);
      } catch {
        if (this.isCurrentRequest(file, path, generation)) this.markDirty(path, file);
        return;
      }
    }
    if (!this.isCurrentRequest(file, path, generation)) return;
    if ((file.stat?.mtime ?? 0) !== mtime || (file.stat?.size ?? 0) !== size) {
      // A sync can rewrite the source during this read without another event.
      // Discard the unstable snapshot and queue a fresh read of this path.
      this.markDirty(path, file);
      this.queueUpsert({ file, path, force: true, generation });
      return;
    }
    const current = this.entries.get(path);
    if (current && current.file !== file && current.mtime > mtime) return;
    // Graph facts parse links and lineage from ordinary notes too. Keeping
    // this shared snapshot avoids a second full-vault read; Library and
    // Notebook also consume it for plasmid and rich-row parsing.
    const sourceText = textNote ? content : undefined;
    const isExport = isExportedPath(path, this.exportRoots);
    if (
      current
      && current.file === file
      && current.mtime === mtime
      && current.size === size
      && current.isExport === isExport
      && current.sourceText === sourceText
      && JSON.stringify(current.frontmatter) === metadataFingerprint
    ) {
      this.dirtyFiles.delete(path);
      this.resolutionRetries.delete(path);
      if (cache) this.unresolved.delete(path);
      else this.unresolved.add(path);
      return;
    }
    if (textNote) {
      // A successful source snapshot is authoritative, including a valid note
      // with no frontmatter. MetadataCache may still describe an older source.
      frontmatter = parseSourceFrontmatter(content).frontmatter;
    }
    // Locate once for both presence and parsing. Even an empty body counts
    // as a complete block; feature mutation offsets are not needed here.
    const body = markdown ? extractFirstPlasmidBlock(content) : null;
    const plasmidBlock = body !== null;
    const classifiedKind = classifyNotebookKind({ frontmatter, content, path, hasPlasmid: plasmidBlock });
    const notebookKind = classifiedKind === "other" && isLegacyProvenanceSidecarPath(path) ? "provenance" : classifiedKind;
    const kind = markdown ? homeRecentKindForNote(frontmatter, content) : null;
    const notebookRelevant = notebookKind !== "other" || (
      textNote && looksNotebookRelated(frontmatter, content, file.basename ?? basenameOf(path), plasmidBlock)
    );
    const map = plasmidBlock ? parseIndexedPlasmid(body) : null;
    this.setEntry({
      path,
      file: file as TFile,
      kind,
      notebookKind,
      isExport,
      sequencePresent: plasmidBlock ? (map ? Boolean(map.sequence) : null) : sequencePresence(extension, frontmatter, content),
      ...(map ? { plasmidLength: map.length } : {}),
      hasPlasmidBlock: plasmidBlock,
      notebookRelevant,
      mtime,
      size,
      frontmatter,
      ...(sourceText !== undefined ? { sourceText } : {}),
    });
    this.dirtyFiles.delete(path);
    this.resolutionRetries.delete(path);
    if (cache) this.unresolved.delete(path);
    else this.unresolved.add(path);
    this.notifyIfReady();
  }

  private forgetRenamedFile(path: string, file: VaultNoteFile): void {
    if (this.resolutionRetries.get(path)?.file === file) this.resolutionRetries.delete(path);
    if (this.knownFiles.get(path) === file) {
      this.knownFiles.delete(path);
      this.unresolved.delete(path);
    }
    if (this.dirtyFiles.get(path) === file) this.dirtyFiles.delete(path);
  }

  private renamePath(
    file: VaultNoteFile,
    oldPath: string,
    newPath = file.path,
    generation = this.currentGeneration(newPath),
  ): void {
    const prior = this.entries.get(oldPath);
    const wasDirty = this.dirtyFiles.has(oldPath);
    const hadUnresolved = this.unresolved.has(oldPath);
    const pendingSourceUpdate = this.pendingByPath.has(oldPath) || this.pendingByPath.has(newPath);
    this.deleteEntry(oldPath);
    this.forgetRenamedFile(oldPath, file);
    if (isIndexedVaultNote(file)) {
      const cache = this.app.metadataCache.getFileCache(file as TFile);
      const currentFrontmatter = asRecord(cache?.frontmatter);
      const extension = file.extension.toLowerCase();
      const sourceRequired = extension === "md" || extension === "canvas";
      // A rename can accompany an equal-size edit with a preserved mtime.
      // Only entries without text source can be reused without a read.
      const sourceFingerprintCurrent = !sourceRequired;
      const canReusePrior = prior
        && file.path === newPath
        && this.isCurrentRequest(file, newPath, generation)
        && sourceFingerprintCurrent
        && !wasDirty
        && !pendingSourceUpdate;
      if (canReusePrior) {
        const fm = prior.sourceText !== undefined
          ? parseSourceFrontmatter(prior.sourceText).frontmatter
          : currentFrontmatter ?? prior.frontmatter;
        const notebookKind = classifyNotebookKind({
          frontmatter: fm,
          content: prior.sourceText ?? "",
          path: newPath,
          hasPlasmid: prior.hasPlasmidBlock,
        });
        const kind = extension === "md" ? homeRecentKindForNote(fm, prior.sourceText ?? "") : null;
        this.setEntry({
          ...prior,
          path: newPath,
          file: file as TFile,
          kind,
          notebookKind,
          isExport: isExportedPath(newPath, this.exportRoots),
          mtime: file.stat?.mtime ?? prior.mtime,
          size: file.stat?.size ?? prior.size,
          frontmatter: fm,
        });
        this.notifyIfReady();
      } else {
        this.deleteEntry(newPath);
        this.queueUpsert({ file, path: newPath, force: true, generation });
      }
    } else if (prior || wasDirty || hadUnresolved) this.notifyIfReady();
    this.knownFiles.set(newPath, file);
  }

  private queueUpsert(request: UpsertRequest): void {
    const running = this.pendingByPath.get(request.path);
    if (running) {
      running.next = request;
      return;
    }
    const state: { file: VaultNoteFile; next: UpsertRequest | null; promise: Promise<void> } = {
      file: request.file,
      next: request,
      promise: Promise.resolve(),
    };
    this.pendingByPath.set(request.path, state);
    const pending = Promise.resolve().then(async () => {
      while (state.next) {
        const next = state.next;
        state.next = null;
        state.file = next.file;
        try {
          await this.upsert(next.file, next.force, next.path, next.generation);
        } catch (error) {
          if (this.isCurrentRequest(next.file, next.path, next.generation)) this.markDirty(next.path, next.file);
          console.warn(`[molbio] note index update failed for ${next.path}:`, error);
        }
      }
    });
    state.promise = pending;
    this.pendingUpdates.add(pending);
    void pending.finally(() => {
      this.pendingUpdates.delete(pending);
      if (this.pendingByPath.get(request.path) === state) this.pendingByPath.delete(request.path);
    });
  }

  private removePath(path: string, descendants = false): void {
    for (const candidate of this.allTrackedPaths()) {
      if (!pathMatches(candidate, path, descendants)) continue;
      this.deleteEntry(candidate);
      this.unresolved.delete(candidate);
      this.resolutionRetries.delete(candidate);
      this.dirtyFiles.delete(candidate);
      this.knownFiles.delete(candidate);
    }
    if (descendants) {
      for (const root of [...this.exportRoots]) {
        if (pathMatches(root, path, true)) this.exportRoots.delete(root);
      }
      // Single-file deletes cannot change another entry's scope. Manifest
      // removal already refreshes flags in updateExportRoot (also on replay).
      this.refreshExportFlags();
    }
    this.notifyIfReady();
  }

  private updateExportRoot(path: string, present: boolean): void {
    const slash = path.lastIndexOf("/");
    if (slash < 0) return;
    const root = path.slice(0, slash);
    const existing = [...this.exportRoots].find((candidate) => candidate.toLowerCase() === root.toLowerCase());
    if (present && existing) return;
    if (!present && !existing) return;
    if (present) this.exportRoots.add(root);
    else this.exportRoots.delete(existing!);
    this.refreshExportFlags();
    this.notifyIfReady();
  }

  private refreshExportFlags(): void {
    for (const [path, entry] of this.entries) {
      const next = isExportedPath(path, this.exportRoots);
      if (entry.isExport !== next) this.entries.set(path, { ...entry, isExport: next });
    }
  }

  private async renameFolder(oldPath: string, newPath: string, deferredFolderMoves?: Set<VaultNoteFile>): Promise<void> {
    for (const root of [...this.exportRoots]) {
      if (!pathMatches(root, oldPath, true)) continue;
      this.exportRoots.delete(root);
      this.exportRoots.add(newPath + root.slice(oldPath.length));
    }
    const tracked = [...this.allTrackedPaths()].filter((path) => pathMatches(path, oldPath, true));
    for (const oldFilePath of tracked) {
      const newFilePath = newPath + oldFilePath.slice(oldPath.length);
      const prior = this.entries.get(oldFilePath);
      const file = this.knownFiles.get(oldFilePath) ?? prior?.file;
      this.deleteEntry(oldFilePath);
      this.unresolved.delete(oldFilePath);
      this.resolutionRetries.delete(oldFilePath);
      const wasDirty = this.dirtyFiles.has(oldFilePath);
      this.dirtyFiles.delete(oldFilePath);
      this.knownFiles.delete(oldFilePath);
      if (!file || !isIndexedVaultNote(file) || this.currentFile(file.path) !== file) continue;
      if (file.path !== newFilePath) {
        // During cold replay the file may already be past this intermediate folder.
        deferredFolderMoves?.add(file);
        continue;
      }
      this.knownFiles.set(newFilePath, file);
      if (prior && !["md", "canvas"].includes(file.extension.toLowerCase())) {
        const frontmatter = prior.sourceText !== undefined
          ? parseSourceFrontmatter(prior.sourceText).frontmatter
          : prior.frontmatter;
        const notebookKind = classifyNotebookKind({
          frontmatter,
          content: prior.sourceText ?? "",
          path: newFilePath,
          hasPlasmid: prior.hasPlasmidBlock,
        });
        this.setEntry({
          ...prior,
          path: newFilePath,
          file: file as TFile,
          kind: file.extension.toLowerCase() === "md" ? homeRecentKindForNote(frontmatter, prior.sourceText ?? "") : null,
          notebookKind: notebookKind === "other" && isLegacyProvenanceSidecarPath(newFilePath) ? "provenance" : notebookKind,
          isExport: isExportedPath(newFilePath, this.exportRoots),
          frontmatter,
        });
      } else if (deferredFolderMoves) {
        await this.upsert(file, true, newFilePath, this.currentGeneration(newFilePath));
      } else {
        this.queueUpsert({
          file,
          path: newFilePath,
          force: true,
          generation: this.currentGeneration(newFilePath),
        });
      }
      if (wasDirty) this.dirtyFiles.set(newFilePath, file);
    }
    this.refreshExportFlags();
    this.notifyIfReady();
  }

  private retryUnresolved(duringBuild = false): void {
    // During initial indexing Obsidian can emit many global resolve events.
    // The active build already reads every path; defer one reconciliation
    // until it finishes rather than enqueueing repeated full-vault sweeps.
    if (!this.isReady && !duringBuild) {
      this.retryAfterBuild = true;
      return;
    }
    const paths = new Set([...this.unresolved, ...this.dirtyFiles.keys(), ...this.resolutionRetries.keys()]);
    for (const path of paths) {
      const file = this.currentFile(path) ?? this.dirtyFiles.get(path) ?? this.knownFiles.get(path) ?? this.entries.get(path)?.file;
      if (file?.path !== path) { this.resolutionRetries.delete(path); continue; }
      if (!this.dirtyFiles.has(path)) {
        // A successful source read is already authoritative. A global
        // resolution event needs another read only after metadata arrives.
        // Individual changed events still always reread their own source.
        let metadata = false;
        try { metadata = Boolean(this.app.metadataCache.getFileCache(file as TFile)); } catch { /* Retry when metadata is readable. */ }
        const mtime = file.stat?.mtime ?? 0, size = file.stat?.size ?? 0;
        const prior = this.resolutionRetries.get(path);
        const entry = this.entries.get(path);
        const changed = !entry || entry.file !== file || entry.mtime !== mtime || entry.size !== size;
        if (prior) {
          if (prior.file === file && prior.mtime === mtime && prior.size === size && (prior.metadata || !metadata)) continue;
        } else if (!metadata && !changed) continue;
        this.resolutionRetries.set(path, { file, mtime, size, metadata });
        // Consume this transition before queueing. An older in-flight read is
        // fenced and exactly one successor reads the current bytes.
        this.unresolved.delete(path);
      }
      this.onUpsert(file, true);
    }
  }

  private async retryDirtyFiles(): Promise<void> {
    for (const [path, previous] of [...this.dirtyFiles]) {
      const current = this.currentFile(path);
      const file = current ?? previous;
      if (file.path !== path || !this.isCurrentFile(file, path)) {
        if (!current) this.removePath(path);
        continue;
      }
      this.queueUpsert({
        file,
        path,
        force: false,
        generation: this.currentGeneration(path),
      });
    }
    while (this.pendingUpdates.size > 0) {
      await Promise.all([...this.pendingUpdates].map((pending) => pending.catch(() => undefined)));
    }
  }

  private markDirty(path: string, file: VaultNoteFile): void {
    this.dirtyFiles.set(path, file);
  }

  private currentFile(path: string): VaultNoteFile | null {
    return noteFile((this.app.vault as any).getAbstractFileByPath?.(path));
  }

  private isCurrentFile(file: VaultNoteFile, path: string): boolean {
    if (file.path !== path) return false;
    const current = (this.app.vault as any).getAbstractFileByPath?.(path);
    return !current || current === file;
  }

  private isCurrentRequest(file: VaultNoteFile, path: string, generation: number): boolean {
    return !this.isDisposed
      && file.path === path
      && this.currentGeneration(path) === generation
      && this.isCurrentFile(file, path);
  }

  private currentGeneration(path: string): number {
    return this.pathGenerations.get(path) ?? 0;
  }

  private bumpGeneration(path: string): number {
    const next = this.currentGeneration(path) + 1;
    this.pathGenerations.set(path, next);
    return next;
  }

  private invalidatePathOrPrefix(path: string, descendants: boolean): void {
    if (!descendants) {
      this.bumpGeneration(path);
      return;
    }
    const candidates = this.allTrackedPaths();
    for (const candidate of candidates) {
      if (pathMatches(candidate, path, true)) this.bumpGeneration(candidate);
    }
    this.bumpGeneration(path);
  }

  private allTrackedPaths(): Set<string> {
    return new Set([
      ...this.entries.keys(),
      ...this.knownFiles.keys(),
      ...this.dirtyFiles.keys(),
      ...this.unresolved,
      ...this.resolutionRetries.keys(),
      ...this.pathGenerations.keys(),
    ]);
  }

}

interface UpsertRequest {
  file: VaultNoteFile;
  path: string;
  force: boolean;
  generation: number;
}

type PendingIndexEvent =
  | { kind: "upsert"; request: UpsertRequest }
  | { kind: "remove"; path: string; descendants: boolean }
  | { kind: "rename"; file: VaultNoteFile | null; oldPath: string; newPath: string; generation?: number }
  | { kind: "root"; path: string; present: boolean };

function noteFile(value: unknown): VaultNoteFile | null {
  if (!value || typeof value !== "object") return null;
  const file = value as Partial<VaultNoteFile>;
  return typeof file.path === "string" && typeof file.extension === "string" ? file as VaultNoteFile : null;
}

function pathOf(value: unknown): string | null {
  return value && typeof value === "object" && typeof (value as { path?: unknown }).path === "string"
    ? (value as { path: string }).path
    : null;
}

function isExportManifestPath(path: string): boolean {
  return path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() === "ro-crate-metadata.json";
}

function pathMatches(candidate: string, root: string, descendants: boolean): boolean {
  const candidatePath = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
  const rootPath = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return candidatePath === rootPath || (descendants && candidatePath.startsWith(rootPath + "/"));
}

let buildYieldChannel: MessageChannel | null = null;
let buildYieldWaiters: Array<() => void> = [];

function yieldToEventLoop(): Promise<void> {
  if (typeof MessageChannel === "undefined") return new Promise((resolve) => setTimeout(resolve, 0));
  if (!buildYieldChannel) {
    buildYieldChannel = new MessageChannel();
    buildYieldChannel.port1.onmessage = () => {
      const waiters = buildYieldWaiters;
      buildYieldWaiters = [];
      const ports = buildYieldChannel as unknown as {
        port1: MessagePort & { unref?: () => void };
        port2: MessagePort & { unref?: () => void };
      };
      ports.port1.unref?.();
      ports.port2.unref?.();
      for (const resolve of waiters) resolve();
    };
  }
  return new Promise((resolve) => {
    buildYieldWaiters.push(resolve);
    const ports = buildYieldChannel as unknown as {
      port1: MessagePort & { ref?: () => void };
      port2: MessagePort & { ref?: () => void };
    };
    ports.port1.ref?.();
    ports.port2.ref?.();
    buildYieldChannel!.port2.postMessage(0);
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The IDs a note claims in the shared index: its MolBio ID, plus the
 * inventory ID keys when the note is an inventory record. Keys are trimmed
 * and lower-cased, as `identityPathCandidates` looks them up.
 */
export function noteIdentityKeys(
  frontmatter: Record<string, unknown> | null,
  isInventory: boolean,
): { molbio: string[]; inventory: string[] } {
  return {
    molbio: identityValues(frontmatter, ["molbio_id", "molbio-id"]),
    inventory: isInventory
      ? identityValues(frontmatter, ["id", "inventoryId", "inventory-id", "inventory_id", "uid"])
      : [],
  };
}

function identityValues(
  frontmatter: Record<string, unknown> | null,
  keys: readonly string[],
): string[] {
  if (!frontmatter) return [];
  const values = new Set<string>();
  for (const key of keys) {
    const raw = frontmatter[key];
    const candidates = Array.isArray(raw) ? raw : [raw];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const normalized = identityKey(candidate);
      if (normalized) values.add(normalized);
    }
  }
  return [...values];
}

function identityKey(value: string): string {
  return String(value ?? "").trim().toLocaleLowerCase();
}

function addIndexedPath(index: Map<string, Set<string>>, key: string, path: string): void {
  const paths = index.get(key) ?? new Set<string>();
  paths.add(path);
  index.set(key, paths);
}

function removeIndexedPath(index: Map<string, Set<string>>, key: string, path: string): void {
  const paths = index.get(key);
  if (!paths) return;
  paths.delete(path);
  if (paths.size === 0) index.delete(key);
}

function basenameOf(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop()?.replace(/\.[^.]+$/, "") ?? path;
}

function normalizeFolder(folder: string): string {
  return String(folder ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function looksNotebookRelated(
  frontmatter: Record<string, unknown> | null,
  content: string,
  basename: string,
  plasmidBlock: boolean,
): boolean {
  return Boolean(
    frontmatter?.molbio_id
    || frontmatter?.["molbio-kind"]
    || frontmatter?.["molbio-research-kind"]
    || frontmatter?.["molbio-research-schema"]
    || frontmatter?.doi
    || frontmatter?.citekey
    || frontmatter?.artifacts
    || frontmatter?.citation
    || frontmatter?.identifiers
    || frontmatter?.["molbio-operation"]
    || basename === "Primers"
    || plasmidBlock
    || /MolBio|```sequence|```protein|Derived from \[\[|DOI:|Citekey:|Raw files:|Processed files:|Remote URL:|RO-Crate|eLabFTW|openBIS/i.test(content),
  );
}

function sequencePresence(
  extension: string,
  frontmatter: Record<string, unknown> | null,
  content: string,
): boolean | null {
  if (extension !== "md") return null;
  const metadata = readCloningNoteMetadata(content, frontmatter);
  if (typeof metadata["molbio-has-sequence"] === "boolean") return metadata["molbio-has-sequence"] as boolean;
  if (typeof metadata["has-sequence"] === "boolean") return metadata["has-sequence"] as boolean;
  if (typeof frontmatter?.sequence === "string") return frontmatter.sequence.trim().length > 0;
  return null;
}

function parseIndexedPlasmid(body: string) {
  try {
    const parsed = parsePlasmidBlock(body);
    return parsed.ok ? parsed.plasmid : null;
  } catch {
    // Notebook reports invalid plasmid blocks separately.
    return null;
  }
}

export function indexedNoteLength(entry: VaultNoteIndexEntry): number | null {
  const length = entry.kind === "plasmid" && entry.hasPlasmidBlock ? entry.plasmidLength
    : entry.frontmatter?.["molbio-length"] ?? entry.frontmatter?.length;
  return typeof length === "number" && Number.isFinite(length) ? length : null;
}
