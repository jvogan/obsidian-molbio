/**
 * molbio-graph-index.ts — Cached typed graph facts with file-event invalidation.
 *
 * Without a cache, every MCP call + every Connections Center open would
 * trigger a full `collectVaultFacts(app)` pass. On a ~60-note test vault that's
 * cheap; on a real research vault (500-2000 notes), the repeated
 * full-vault scans add up. The Graph Index sits between the collectors
 * and the consumers:
 *
 *   - Builds on first access (lazy init) or on explicit `init()`.
 *   - Caches the resulting `ConnectionsVaultFacts` in memory.
 *   - Listens for `vault.on('modify' | 'create' | 'delete' | 'rename')`.
 *     Modify events apply a per-path delta; structural events reconcile
 *     the changed slices and affected references against the note index.
 *   - Concurrent `getOrInit()` calls during a rebuild share one
 *     `buildPromise` rather than racing.
 *   - Stale-cache semantics: callers always get the most recent
 *     successfully-built facts; while a rebuild is in flight, the
 *     previous cache is still served (better than stalling).
 *   - Disposal: `unload()` clears timer + event refs + cache so the
 *     plugin can be re-loaded cleanly during dev.
 *
 * A per-file extract cache is layered underneath. Each rebuild still
 * walks all paths, but only the dirty file (the one whose `invalidate(path)`
 * fired) is re-read + re-parsed; every other path's frontmatter + body
 * comes back from `VaultFactsPerFileCache`. At 5,000 notes this turns a
 * single-file edit from a 5k-file scan into a ~1-file scan.
 *
 * Lifecycle machinery (init/unload/getOrInit/rebuild/invalidate/
 * race-protection) lives in `IndexBase<TResult>`. This file contains
 * only the graph-specific bits: per-file cache lifecycle, rename eviction,
 * and partial-errors propagation.
 *
 * True incremental delta application. The full-rebuild
 * path ALSO populates a `FactsSnapshot` (per-path slices of every
 * file's contribution to the four derived structures). On a single-file
 * modify, instead of `invalidate()` → debounced full rebuild, we route
 * through `applyDelta(path)`: re-extract the one file's slice and update
 * the snapshot maps. Create/delete/rename events use
 * `applySnapshotPathDelta` to reconcile entering, leaving, and re-keyed
 * slices while updating parent counts and only re-projecting linked notes.
 * Flat outputs stay lazy until a consumer requests them.
 * Falls back to `invalidate()` when:
 *
 *   - The snapshot is missing (first event after init/reset).
 *   - A synchronous legacy-provenance sidecar event needs a source read.
 *   - A delta application throws (defensive catch-all; rebuild restores
 *     the authoritative snapshot).
 */

import type { App, TFile } from "obsidian";
import type { NotebookGraph, NotebookNoteFact, NotebookGraphPathChange } from "./notebook-graph";
import {
  collectVaultFacts,
  type ConnectionsVaultFacts,
} from "./connections-vault-facts";
import { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";
import { getVaultNoteIndex } from "./vault-note-index";
import { IndexBase, type IndexBaseMetrics } from "./index-base";
import {
  type FactsSnapshot,
  applySnapshotPathDelta,
  applySnapshotDelta,
  assembleFactsFromSnapshot,
  buildFactsSnapshot,
  isFileLike,
  snapshotStats,
  reviewedSourceDependents,
  sourceNoteFromSidecarFm,
} from "./molbio-graph-delta";
// @ts-expect-error TS5097 -- the Node test runner imports the helper's explicit TS path.
import { isLegacyProvenanceSidecarPath } from "./vault-scope.ts";

/**
 * A full graph build must not publish subclass state before IndexBase has
 * validated the build token/app generation. The snapshot travels with the
 * returned facts object and is committed from `onCacheCommit`, which runs
 * only after that guard. Keeping the property non-enumerable avoids changing
 * the public JSON shape of ConnectionsVaultFacts.
 */
const GRAPH_BUILD_SNAPSHOT = Symbol("molbio.graphBuildSnapshot");
type GraphBuildFacts = ConnectionsVaultFacts & {
  [GRAPH_BUILD_SNAPSHOT]?: FactsSnapshot | null;
};

type GraphStructuralEvent = Parameters<typeof applySnapshotPathDelta>[2];

interface PendingStructuralBatch {
  event: GraphStructuralEvent;
  generation: number;
  suppressPaths: Set<string>;
  refreshPaths: Set<string>;
  started: boolean;
}

export type NotebookGraphIndexUpdate =
  | { kind: "reset"; facts: NotebookNoteFact[] }
  | { kind: "graph"; graph: NotebookGraph | null }
  | { kind: "delta"; changes: NotebookGraphPathChange[] };

export interface MolBioGraphIndexMetrics extends IndexBaseMetrics {
  /** per-file extract cache hits. */
  perFileCacheHits: number;
  /** per-file extract cache misses. */
  perFileCacheMisses: number;
  /** current number of files held in the per-file cache. */
  perFileCacheSize: number;
  /** number of per-path slices currently held in the
   * facts-snapshot. 0 means no snapshot yet (first build pending). */
  snapshotPathCount: number;
  /** last `applyDelta` wall-clock duration in ms. 0 when no
   * delta has been applied yet. */
  lastDeltaApplyMs: number;
}

export class MolBioGraphIndex extends IndexBase<ConnectionsVaultFacts> {
  protected readonly debounceMs = 150;
  protected readonly indexName = "MolBioGraphIndex";

  /** per-file extract cache. Created on init, cleared on unload /
   * resetForNewApp, evicted entry-by-entry via `invalidate(path)`. */
  private perFileCache: VaultFactsPerFileCache | null = null;

  /** per-path slice snapshot used by `applyDelta` to update
   * derived structures incrementally. Built alongside the cache on each
   * successful full rebuild; dropped on unload / resetForNewApp /
   * invalidate-with-undefined-path (the "rebuild everything" signal).
   */
  private snapshot: FactsSnapshot | null = null;
  /** Last coherent snapshot retained while an event falls back to rebuild. */
  private notebookSnapshotBeforeRebuild: FactsSnapshot | null = null;

  /** last delta wall-clock in ms (for metrics). */
  private lastDeltaApplyMs = 0;

  /** Mounted graph views consume only coherent cache commits. */
  private readonly subscribers = new Set<(facts: ConnectionsVaultFacts) => void>();
  private readonly notebookSubscribers = new Set<(update: NotebookGraphIndexUpdate) => void>();

  subscribeNotebookDeltas(app: App, listener: (update: NotebookGraphIndexUpdate) => void): (() => void) | null {
    if (this.app !== app) return null;
    this.notebookSubscribers.add(listener);
    this.syncMetadataListener();
    if (this.snapshot) this.notifyNotebookSubscriber(listener, { kind: "reset", facts: this.getNotebookFacts() });
    else if (this.cache) this.notifyNotebookSubscriber(listener, { kind: "graph", graph: this.cache.notebookGraph });
    if (this.staleWhileIdle) void this.getOrInit(app).catch(() => {});
    return () => { this.notebookSubscribers.delete(listener); this.syncMetadataListener(); };
  }

  private getNotebookFacts(): NotebookNoteFact[] {
    if (!this.snapshot) return [];
    return [...this.snapshot.byPath.values()]
      .filter((slice) => !slice.quarantined && slice.notebook)
      .map((slice) => slice.notebook!);
  }

  private notifyNotebookSubscriber(listener: (update: NotebookGraphIndexUpdate) => void, update: NotebookGraphIndexUpdate): void {
    try { listener(update); } catch (error) { console.warn("[molbio] notebook graph subscriber failed:", error); }
  }

  private publishNotebook(update: NotebookGraphIndexUpdate): void {
    for (const listener of this.notebookSubscribers) this.notifyNotebookSubscriber(listener, update);
  }

  subscribe(app: App, listener: (facts: ConnectionsVaultFacts) => void): (() => void) | null {
    if (this.app !== app) return null;
    this.subscribers.add(listener);
    this.syncMetadataListener();
    const current = this.getResult();
    if (current) this.notifySubscriber(listener, current);
    if (this.staleWhileIdle) void this.getOrInit(app).catch(() => {});
    return () => { this.subscribers.delete(listener); this.syncMetadataListener(); };
  }

  private notifySubscriber(
    listener: (facts: ConnectionsVaultFacts) => void,
    facts: ConnectionsVaultFacts,
  ): void {
    try {
      listener(facts);
    } catch (error) {
      console.warn("[molbio] graph subscriber failed:", error);
    }
  }

  private publish(facts: ConnectionsVaultFacts): void {
    for (const listener of this.subscribers) this.notifySubscriber(listener, facts);
  }

  protected autoRebuildActive(): boolean {
    return this.subscribers.size > 0 || this.notebookSubscribers.size > 0 || super.autoRebuildActive();
  }

  protected onInit(app: App): void {
    // per-file cache shares the index's lifecycle. One instance
    // per (index, app) pair; cleared on unload + resetForNewApp.
    this.perFileCache = new VaultFactsPerFileCache();
    // The base index handles Markdown. A reviewed trace affects only the
    // review paths already recorded in the snapshot's dependency index.
    const changed = (file: { path: string }, oldPath?: string): void => {
      if (!this.snapshot || !("extension" in file) || /\.md$/i.test(file.path)) return;
      const reviews = new Set([file.path, oldPath].filter((path): path is string => !!path)
        .flatMap(path => reviewedSourceDependents(this.snapshot!, path)));
      for (const review of reviews) { this.onModifyFile(review); this.invalidate(review); }
    };
    this.eventRefs.push(app.vault.on("modify", changed));
    this.eventRefs.push(app.vault.on("create", changed));
    this.eventRefs.push(app.vault.on("delete", changed));
    this.eventRefs.push(app.vault.on("rename", changed));
    // The metadata listener below exists only while a view is subscribed.
    this.metadataHost = app;
    this.syncMetadataListener();
  }

  private metadataCleanup?: () => void;
  private metadataHost?: App;

  /**
   * Evidence summaries consult Obsidian metadata. A save can reach the vault
   * before that projection; while a graph view is mounted, recheck Sanger
   * notes already in the snapshot when their metadata lands. The listener is
   * attached for the first subscriber and removed with the last one.
   */
  private syncMetadataListener(): void {
    if (this.subscribers.size === 0 && this.notebookSubscribers.size === 0) {
      this.metadataCleanup?.(); this.metadataCleanup = undefined; return;
    }
    const host = this.metadataHost;
    if (this.metadataCleanup || !host) return;
    const ref = host.metadataCache.on?.("changed", (file: TFile) => this.recheckSangerNote(file.path));
    // Metadata refs belong to metadataCache, rather than the vault emitter.
    this.metadataCleanup = () => { if (ref) host.metadataCache.offref?.(ref); };
    // Metadata may have settled with no view listening. Catch up once when
    // the first view attaches, using the same bounded per-review delta.
    for (const path of this.snapshot?.byPath.keys() ?? []) this.recheckSangerNote(path);
  }

  private recheckSangerNote(path: string): void {
    const note = this.snapshot?.byPath.get(path)?.lineage.note;
    if (!note?.frontmatter?.["molbio-msa-review-evidence-hash"] && !note?.content?.includes("molbio-sanger-msa")) return;
    this.onModifyFile(path); this.invalidate(path);
  }

  protected onUnload(): void {
    this.metadataCleanup?.(); this.metadataCleanup = undefined;
    // clear + drop the cache so a fresh index post-unload starts
    // clean.
    if (this.perFileCache) {
      this.perFileCache.clear();
    }
    this.perFileCache = null;
    // snapshot is lifecycle-bound to the cache.
    this.snapshot = null;
    this.notebookSnapshotBeforeRebuild = null;
    this.lastDeltaApplyMs = 0;
    this.resetDeltaLifecycle();
    this.subscribers.clear();
    this.notebookSubscribers.clear();
  }

  protected onResetForNewApp(): void {
    this.metadataCleanup?.(); this.metadataCleanup = undefined;
    if (this.perFileCache) {
      this.perFileCache.clear();
    }
    this.perFileCache = null;
    // snapshot is per-app; reset on app change.
    this.snapshot = null;
    this.notebookSnapshotBeforeRebuild = null;
    this.lastDeltaApplyMs = 0;
    this.resetDeltaLifecycle();
    this.subscribers.clear();
    this.notebookSubscribers.clear();
  }

  /**
   * Drop every queued delta and its suppression bookkeeping when the bound
   * app changes. Existing promise callbacks may still settle, so the
   * generation guard in `runDelta` also prevents those callbacks from
   * reading or mutating the replacement app's snapshot.
   */
  private resetDeltaLifecycle(): void {
    this.deltaGeneration += 1;
    this.pendingDeltaByPath.clear();
    this.structuralTail = Promise.resolve();
    this.structuralPending = 0;
    this.pendingStructuralBatch = null;
    this.dirtyPathVersions.clear();
    this.suppressedPaths.clear();
    this.deltaInFlight = false;
  }

  /**
   * Drop the per-path slice snapshot so
   * the upcoming forceRebuild starts from a clean seed. Force rebuild is a
   * correctness action, so it also clears the per-file cache in case a vault
   * event was missed by Obsidian or an external sync provider.
   */
  protected onForceRebuild(): void {
    this.snapshot = null;
    this.notebookSnapshotBeforeRebuild = null;
    // Swap the cache object instead of only clearing it. An already-running
    // build captures its cache at computeFacts() entry; after an await, that
    // superseded build could otherwise repopulate the just-cleared object
    // with pre-force frontmatter/body extracts. The authoritative follow-up
    // would then consume those stale entries and defeat Force Rebuild's
    // missed-event recovery contract. Old work may finish into the detached
    // cache, while every post-force reader is bound to this fresh instance.
    this.perFileCache = new VaultFactsPerFileCache();
  }

  protected onCacheCommit(facts: ConnectionsVaultFacts): void {
    const previous = this.snapshot ?? this.notebookSnapshotBeforeRebuild;
    this.notebookSnapshotBeforeRebuild = null;
    this.dirtyPathVersions.clear();
    const staged = (facts as GraphBuildFacts)[GRAPH_BUILD_SNAPSHOT];
    // This hook runs after IndexBase's generation/app guard. Only now is it
    // safe to install subclass state; an old-vault build that finishes after
    // reset, or a same-vault result invalidated while building, must not
    // repopulate snapshot or warnings for the new coherent cache.
    this.snapshot = staged ?? null;
    this.publish(facts);
    if (!this.snapshot) {
      this.publishNotebook({ kind: "graph", graph: facts.notebookGraph });
      return;
    }
    if (!previous) {
      this.publishNotebook({ kind: "reset", facts: this.getNotebookFacts() });
      return;
    }
    const changes: NotebookGraphPathChange[] = [];
    const paths = new Set([...previous.byPath.keys(), ...this.snapshot.byPath.keys()]);
    for (const path of paths) {
      const oldSlice = previous.byPath.get(path);
      const newSlice = this.snapshot.byPath.get(path);
      const before = oldSlice && !oldSlice.quarantined ? oldSlice.notebook : null;
      const after = newSlice && !newSlice.quarantined ? newSlice.notebook : null;
      if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ path, previous: before ?? null, next: after ?? null });
    }
    if (changes.length > Math.max(1, Math.ceil(this.snapshot.byPath.size * 0.1))) {
      this.publishNotebook({ kind: "reset", facts: this.getNotebookFacts() });
    } else if (changes.length) {
      this.publishNotebook({ kind: "delta", changes });
    }
  }

  protected onCreateFile(path: string): void {
    this.scheduleStructuralDelta({ kind: "create", path }, [path]);
  }

  protected onDeleteFile(path: string): void {
    this.scheduleStructuralDelta({ kind: "delete", path }, [path]);
  }

  protected onRenameFile(path: string, oldPath: string): void {
    // rename evicts the OLD path so the cache doesn't carry a
    // ghost entry under the stale name. The new path is evicted by the
    // event's suppressed `invalidate(path)` call.
    if (oldPath && oldPath.toLowerCase().endsWith(".md") && this.perFileCache) {
      this.perFileCache.evict(oldPath);
    }
    this.scheduleStructuralDelta({ kind: "rename", path, oldPath }, [oldPath, path]);
  }

  private scheduleStructuralDelta(event: GraphStructuralEvent, suppressPaths: readonly string[]): void {
    const snapshot = this.snapshot;
    const app = this.app;
    if (!snapshot || !app || suppressPaths.some(isLegacyProvenanceSidecarPath)) {
      this.notebookSnapshotBeforeRebuild ??= snapshot;
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      return;
    }

    this.deltaGeneration += 1;
    const batch = this.pendingStructuralBatch;
    if (batch && !batch.started) {
      batch.event = event;
      batch.generation = this.deltaGeneration;
      this.addStructuralBatchPaths(batch, suppressPaths, event);
      return;
    }

    const nextBatch: PendingStructuralBatch = {
      event,
      generation: this.deltaGeneration,
      suppressPaths: new Set(),
      refreshPaths: new Set(),
      started: false,
    };
    this.pendingStructuralBatch = nextBatch;
    this.addStructuralBatchPaths(nextBatch, suppressPaths, event);
    const precedingDeltas = [...this.pendingDeltaByPath.values()];
    this.structuralPending += 1;

    const operation = this.structuralTail.then(async () => {
      await Promise.all(precedingDeltas);
      nextBatch.started = true;
      if (this.pendingStructuralBatch === nextBatch) this.pendingStructuralBatch = null;
      await this.runStructuralDelta(
        nextBatch.event,
        nextBatch.generation,
        app,
        [...nextBatch.refreshPaths],
      );
    });
    const settled = operation.catch((error) => {
      if (nextBatch.generation !== this.deltaGeneration || this.app !== app) return;
      console.warn(`[molbio] ${this.indexName} structural delta failed; falling back to full rebuild:`, error);
      this.notebookSnapshotBeforeRebuild ??= this.snapshot;
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      super.invalidate(nextBatch.event.kind === "rename" ? nextBatch.event.path || nextBatch.event.oldPath : nextBatch.event.path);
    }).finally(() => {
      for (const path of nextBatch.suppressPaths) this.releaseSuppressRef(path);
      this.structuralPending = Math.max(0, this.structuralPending - 1);
      if (this.pendingDeltaByPath.size === 0 && this.structuralPending === 0) {
        this.deltaInFlight = false;
      }
    });
    this.structuralTail = settled.then(() => undefined);
  }

  private addStructuralBatchPaths(
    batch: PendingStructuralBatch,
    suppressPaths: readonly string[],
    event: GraphStructuralEvent,
  ): void {
    // A folder-only event has no child callbacks. Refresh the reviews whose
    // recorded dependencies lie anywhere under either structural prefix.
    for (const path of suppressPaths) {
      for (const review of reviewedSourceDependents(this.snapshot!, path, true)) batch.refreshPaths.add(review);
    }
    for (const path of suppressPaths) {
      if (!path || batch.suppressPaths.has(path)) continue;
      batch.suppressPaths.add(path);
      this.addSuppressRef(path);
    }
    if (event.kind === "create") batch.refreshPaths.add(event.path);
    if (event.kind === "rename") batch.refreshPaths.add(event.path);
  }

  private async runStructuralDelta(
    event: GraphStructuralEvent,
    expectedGeneration: number,
    expectedApp: App,
    refreshPaths: readonly string[],
  ): Promise<void> {
    if (expectedGeneration !== this.deltaGeneration || this.app !== expectedApp || !this.snapshot) return;
    const startedAt = performance.now();
    const myToken = this.buildToken;
    const previousSnapshot = this.snapshot;
    const initialDirtyVersions = new Map(this.dirtyPathVersions);
    const result = await applySnapshotPathDelta(
      expectedApp,
      previousSnapshot,
      event,
      this.perFileCache ?? undefined,
      () => expectedGeneration === this.deltaGeneration && this.app === expectedApp,
      refreshPaths,
    );
    if (this.buildToken !== myToken || expectedGeneration !== this.deltaGeneration || this.app !== expectedApp) return;
    if (this.snapshot !== previousSnapshot) return;

    const refreshedPaths = new Set(result.extractedPaths);
    while (true) {
      const dirty = [...this.dirtyPathVersions].filter(([path, version]) =>
        result.snapshot.byPath.has(path)
        && !(refreshedPaths.has(path) && initialDirtyVersions.get(path) === version));
      if (dirty.length === 0) break;
      const noteIndex = getVaultNoteIndex(expectedApp);
      if (noteIndex) await noteIndex.settle();
      for (const [path, version] of dirty) {
        if (!result.snapshot.byPath.has(path)) continue;
        result.facts = await applySnapshotDelta(
          expectedApp,
          result.snapshot,
          path,
          this.perFileCache ?? undefined,
        );
        refreshedPaths.add(path);
        if (this.dirtyPathVersions.get(path) === version) this.dirtyPathVersions.delete(path);
      }
      if (this.buildToken !== myToken || expectedGeneration !== this.deltaGeneration || this.app !== expectedApp) return;
      if (this.snapshot !== previousSnapshot) return;
    }

    for (const [path, version] of initialDirtyVersions) {
      if ((refreshedPaths.has(path) || !result.snapshot.byPath.has(path))
        && this.dirtyPathVersions.get(path) === version) {
        this.dirtyPathVersions.delete(path);
      }
    }
    if (this.buildPromise !== null) this.dirtySinceBuildStart = true;

    this.snapshot = result.snapshot;
    this.cache = result.facts;
    this.baseMetrics.deltaApplyCount += 1;
    this.lastDeltaApplyMs = performance.now() - startedAt;
    this.baseMetrics.lastBuiltAt = new Date().toISOString();
    this.baseMetrics.lastBuildError = result.facts.partialErrors?.length
      ? result.facts.partialErrors.join("; ")
      : null;
    this.publish(result.facts);

    const changes: NotebookGraphPathChange[] = [];
    const paths = new Set([...previousSnapshot.byPath.keys(), ...result.snapshot.byPath.keys()]);
    for (const path of paths) {
      const beforeSlice = previousSnapshot.byPath.get(path);
      const afterSlice = result.snapshot.byPath.get(path);
      const before = beforeSlice && !beforeSlice.quarantined ? beforeSlice.notebook : null;
      const after = afterSlice && !afterSlice.quarantined ? afterSlice.notebook : null;
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        changes.push({ path, previous: before ?? null, next: after ?? null });
      }
    }
    if (changes.length > Math.max(1, Math.ceil(result.snapshot.byPath.size * 0.1))) {
      this.publishNotebook({ kind: "reset", facts: this.getNotebookFacts() });
    } else if (changes.length) {
      this.publishNotebook({ kind: "delta", changes });
    }
  }

  /**
   * override the modify-event hook to route through
   * `applyDelta` instead of debounced `invalidate`. Falls back to
   * `invalidate` (super's behavior) when delta application is
   * impossible (no snapshot yet, file is brand-new, etc.).
   *
   * Why intercept here instead of the event handler itself: the base
   * class's modify handler always calls `invalidate(path)` after
   * `onModifyFile`. We swallow the would-be-invalidate by handling
   * the delta directly + returning normally; the base then proceeds
   * to call `invalidate(path)` ANYWAY which would normally trigger
   * a debounced full rebuild. To prevent that, `invalidate()` is
   * also overridden below to short-circuit when a delta is in flight.
   *
   * This separation keeps the event handler in `IndexBase` simple
   * (subclass-agnostic) and the delta logic local to the subclass.
   *
   * when the modified path is a sidecar (under
   * `MolBio/Provenance/...`), it's NOT in `snapshot.byPath` (sidecars
   * are filtered out at snapshot-build time — see `buildFactsSnapshot`).
   * Sidecars carry their source note's activity events. The synchronous
   * vault callback cannot safely read the new sidecar frontmatter, so those
   * events use the full-build path; the public async `applyDelta()` method
   * can resolve and delta the source slice from source-backed bytes.
   */
  protected onModifyFile(path: string): void {
    // Only attempt deltas when:
    //   - We have a snapshot from a prior full build
    //   - The path is markdown (handler already filters but be defensive)
    if (!path.toLowerCase().endsWith(".md")) return;
    if (!this.app) return;
    if (!this.autoRebuildActive()) {
      if (this.perFileCache) this.perFileCache.evict(path);
      this.staleWhileIdle = true;
      return;
    }
    this.markPathDirty(path);

    // Sidecar vault handlers are synchronous callbacks,
    // while authoritative sidecar frontmatter requires an async source read.
    // Do not route from the lagging metadata projection here: evict the
    // sidecar, drop the structural snapshot, and let the debounced full build
    // resolve the current source_note from the same captured bytes instead.
    // The public async applyDelta() path below retains the fast route because
    // it can await that source read before choosing the source slice.
    if (isLegacyProvenanceSidecarPath(path)) {
      if (!this.snapshot) return;
      if (this.perFileCache) this.perFileCache.evict(path);
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      return;
    }

    if (this.structuralPending > 0) {
      this.queueModifyAfterStructural(path);
      return;
    }
    if (!this.snapshot) return;

    let deltaPath = path;

    if (!this.snapshot.byPath.has(deltaPath)) {
      // A modify can arrive before its create event or after a missed
      // structural callback. Fall back because no prior slice exists.
      this.notebookSnapshotBeforeRebuild ??= this.snapshot;
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(deltaPath);
    // Duck-typing instead of `instanceof TFile` — see
    // `molbio-graph-delta.ts::isFileLike` for the rationale (test-shim
    // friendliness).
    if (!isFileLike(file)) {
      // File was deleted between event fire and handler; no modified
      // slice can be extracted safely.
      this.notebookSnapshotBeforeRebuild ??= this.snapshot;
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      return;
    }

    // Per-path serialization. Concurrent `onModifyFile`
    // calls for the same path would interleave at the awaits inside
    // `applySnapshotDelta` and corrupt `parentRefs`, so each
    // path has its own promise chain; deltas on the SAME path queue,
    // deltas on DIFFERENT paths still parallelize.
    //
    // We also gate `invalidate`'s suppression on this chain — the
    // override checks `pendingDeltaByPath.has(path)` so the
    // base-class's immediate post-onModifyFile invalidate is a no-op
    // for the path being delta'd.
    this.deltaInFlight = true;
    // For sidecar deltas, the eviction also suppresses the upcoming
    // base-class `invalidate(sidecarPath)`; mark the sidecar path too.
    const suppressPaths = path === deltaPath ? [path] : [path, deltaPath];
    for (const p of suppressPaths) this.addSuppressRef(p);

    const generation = this.deltaGeneration;
    const boundApp = this.app;
    const chain = this.queueDelta(deltaPath, () => this.runDelta(deltaPath, generation, boundApp));
    void chain.catch((err) => {
      if (generation !== this.deltaGeneration || this.app !== boundApp) return;
      console.warn(`[molbio] ${this.indexName} applyDelta(${deltaPath}) failed; falling back to full rebuild:`, err);
      // On any delta failure, drop the snapshot + schedule a full
      // rebuild via the standard invalidate path.
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      super.invalidate(deltaPath);
    }).finally(() => {
      for (const p of suppressPaths) this.releaseSuppressRef(p);
      if (this.pendingDeltaByPath.size === 0) {
        this.deltaInFlight = false;
      }
    });
  }

  private queueModifyAfterStructural(path: string): void {
    const app = this.app;
    if (!app || !this.snapshot) return;
    const generation = this.deltaGeneration;
    const dirtyVersion = this.dirtyPathVersions.get(path);
    const structuralAtEvent = this.structuralTail;
    this.deltaInFlight = true;
    this.addSuppressRef(path);
    const chain = this.queueDelta(path, async () => {
      await structuralAtEvent;
      if (generation !== this.deltaGeneration || this.app !== app || !this.snapshot) return;
      if (dirtyVersion !== undefined && this.dirtyPathVersions.get(path) !== dirtyVersion) return;
      if (!this.snapshot.byPath.has(path)) return;
      await this.runDelta(path, generation, app);
    });
    void chain.catch((error) => {
      if (generation !== this.deltaGeneration || this.app !== app) return;
      console.warn(`[molbio] ${this.indexName} applyDelta(${path}) failed; falling back to full rebuild:`, error);
      this.notebookSnapshotBeforeRebuild ??= this.snapshot;
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      super.invalidate(path);
    }).finally(() => {
      this.releaseSuppressRef(path);
      if (this.pendingDeltaByPath.size === 0 && this.structuralPending === 0) {
        this.deltaInFlight = false;
      }
    });
  }

  /** Coarse in-flight signal so the upcoming `invalidate(path)` call
   * (fired by the base event handler immediately after `onModifyFile`)
   * is a no-op while a delta is processing. True while ANY path's delta is
   * in flight; per-path suppression uses `suppressedPaths` +
   * `pendingDeltaByPath`. */
  private deltaInFlight = false;

  /** Incremented on unload/app reset so queued work cannot cross contexts. */
  private deltaGeneration = 0;

  /** File edits remain pending across structural generations until a delta
   * or a coherent rebuild has re-extracted the same version. */
  private dirtyPathSequence = 0;
  private dirtyPathVersions = new Map<string, number>();

  /** Synchronous structural notifications share one batch until their
   * current event-loop turn reaches the async reconciliation queue. */
  private pendingStructuralBatch: PendingStructuralBatch | null = null;

  /**
   * per-path delta queue. Map of path → tail of the
   * pending promise chain for that path. New deltas chain to the
   * existing tail (or `Promise.resolve()`). Cross-path deltas still
   * run in parallel — only same-path serializes.
   *
   * The map entry is cleared when its task completes (and the cleanup
   * `then` checks identity to avoid stomping a fresh enqueue).
   */
  private pendingDeltaByPath = new Map<string, Promise<unknown>>();

  /** Structural events serialize and fence later modifies until their path
   * set and projections have committed. */
  private structuralTail: Promise<void> = Promise.resolve();
  private structuralPending = 0;

  /**
   * Refcounted suppression. Map of path →
   * number of currently-in-flight deltas suppressing that path. The
   * override's invalidate check is `count > 0`. Concurrent same-path
   * deltas each `addSuppressRef` (bump) on entry and `releaseSuppressRef`
   * (decrement, delete on zero) on completion, so an earlier delta's
   * cleanup cannot remove suppression while a later same-path
   * delta is still in flight.
   *
   * A plain `Set<string>` would not do: the `.delete(p)` in the
   * `.finally` of delta A would remove the suppression entry for delta B
   * still in flight on the same path, leaving vault events for `path` able
   * to schedule a full debounced rebuild and waste work.
   */
  private suppressedPaths = new Map<string, number>();

  /** refcount-aware add. Bumps the per-path count by 1. */
  private addSuppressRef(path: string): void {
    const prev = this.suppressedPaths.get(path) ?? 0;
    this.suppressedPaths.set(path, prev + 1);
  }

  /** refcount-aware release. Decrements; deletes entry at 0
   * so the map doesn't accumulate zombie zero entries. Defensive against
   * double-release (clamps at 0). */
  private releaseSuppressRef(path: string): void {
    const prev = this.suppressedPaths.get(path) ?? 0;
    if (prev <= 1) {
      this.suppressedPaths.delete(path);
    } else {
      this.suppressedPaths.set(path, prev - 1);
    }
  }

  private markPathDirty(path: string): number {
    const version = ++this.dirtyPathSequence;
    this.dirtyPathVersions.set(path, version);
    return version;
  }

  /**
   * enqueue a delta task on the per-path chain. New
   * tasks for the same path queue; tasks for different paths run
   * concurrently. Returns the task's promise (so callers can chain
   * .catch/.finally).
   */
  private queueDelta(path: string, task: () => Promise<void>): Promise<void> {
    const prev = this.pendingDeltaByPath.get(path) ?? Promise.resolve();
    const next = prev.then(task, task);
    // Stash the exact tracked promise (chained from .catch returning
    // undefined) so the cleanup-then's identity check actually matches.
    // Without this the map entry would never clear and the chain would
    // leak Promises forever (same pattern as activity-log.ts).
    const tracked = next.catch(() => undefined);
    this.pendingDeltaByPath.set(path, tracked);
    void tracked.then(() => {
      if (this.pendingDeltaByPath.get(path) === tracked) {
        this.pendingDeltaByPath.delete(path);
      }
    });
    return next;
  }

  /**
   * Run a delta apply against the current snapshot.
   *
   * Important: we evict the per-file cache entry for `path` FIRST so
   * the re-extract inside `applySnapshotDelta` reads fresh content.
   * After the delta succeeds we update `this.cache` directly + bump
   * the metric.
   *
   * Concurrency:
   *   - `buildToken` snapshot catches `resetForNewApp` / `unload`
   *     interleavings (those bump the token).
   *   - `mySnapshotRef` catches the rebuild-vs-delta interleaving:
   *     if a rebuild completes between our snapshot read and our
   *     cache write, `this.snapshot` advances to a fresh
   *     `FactsSnapshot` instance and our reference no longer matches.
   *     In that case the rebuild's result is "ground truth"; we drop
   *     our write so we don't stomp the fresher cache.
   *   - If a rebuild is in flight when we finish (`this.buildPromise
   *     !== null`), we still apply our delta (rebuild started AFTER
   *     us; our write is correct between events), but we also set
   *     `dirtySinceBuildStart` so the rebuild's
   *     post-build follow-up logic runs and re-anchors to ground
   *     truth.
   */
  private async runDelta(
    path: string,
    expectedGeneration: number,
    expectedApp: App | null,
    sidecarPath?: string,
  ): Promise<void> {
    if (
      expectedGeneration !== this.deltaGeneration
      || expectedApp == null
      || this.app !== expectedApp
      || !this.snapshot
    ) {
      return;
    }
    const startedAt = performance.now();
    const myToken = this.buildToken;
    const mySnapshotRef = this.snapshot;
    const notebookChanges: NotebookGraphPathChange[] = [];
    const dirtyVersion = this.dirtyPathVersions.get(path);

    // Evict + apply the delta. The per-file cache eviction is what makes
    // the upcoming `extractPerPathSlice` re-read fresh data from
    // Obsidian (it goes through `cache.getOrExtract` which only hits
    // disk on a miss). Without this evict the slice would re-use the
    // pre-modify content.
    if (this.perFileCache) {
      this.perFileCache.evict(path);
    }

    const facts = await applySnapshotDelta(
      expectedApp,
      mySnapshotRef,
      path,
      this.perFileCache ?? undefined,
      sidecarPath,
      notebookChanges,
    );
    // Race check 1: if a full rebuild bumped the token (e.g. via
    // resetForNewApp) we drop this delta's result silently. The
    // post-reset state's own first call will repopulate.
    if (this.buildToken !== myToken || this.deltaGeneration !== expectedGeneration || this.app !== expectedApp) {
      return;
    }
    // Race check 2: if a rebuild completed during our
    // await, `this.snapshot` is now a FRESH FactsSnapshot from the
    // rebuild — different object identity. Our delta operated on the
    // PRIOR snapshot (`mySnapshotRef`); writing it to `this.cache`
    // would stomp the rebuild's "ground truth" result. Drop.
    if (this.snapshot !== mySnapshotRef) {
      return;
    }
    // If a rebuild is in flight AND its snapshot hasn't been swapped
    // in yet (still the prior `mySnapshotRef`), the rebuild started
    // AFTER us and will commit its result later. Our cache write is
    // valid for now; we additionally flag `dirtySinceBuildStart` so
    // the rebuild's post-await guard schedules a follow-up rebuild
    // that re-anchors ground truth to vault state.
    if (this.buildPromise !== null) {
      this.dirtySinceBuildStart = true;
    }
    this.cache = facts;
    this.baseMetrics.deltaApplyCount += 1;
    this.lastDeltaApplyMs = performance.now() - startedAt;
    // bump `lastBuiltAt` so the health panel's state
    // classifier ("stale" when lastInvalidatedAt > lastBuiltAt) reports
    // "ready" after a successful delta. Without this every delta-served
    // index reads as permanently stale.
    this.baseMetrics.lastBuiltAt = new Date().toISOString();
    // `facts.partialErrors` here is the SNAPSHOT's
    // partialErrors (set at the last full rebuild, not freshly observed
    // during the delta). On a delta that produces no new errors the
    // field is re-stored (sticky). The state-chip classifier reads
    // `lastBuildError !== null && rebuildCount === 0` — by the time a
    // delta runs, rebuildCount > 0, so the chip won't flip to "error"
    // even when the string is re-stored.
    this.baseMetrics.lastBuildError = facts.partialErrors && facts.partialErrors.length > 0
      ? facts.partialErrors.join("; ")
      : null;
    this.publish(facts);
    if (dirtyVersion !== undefined && this.dirtyPathVersions.get(path) === dirtyVersion) {
      this.dirtyPathVersions.delete(path);
    }
    if (notebookChanges.length) this.publishNotebook({ kind: "delta", changes: notebookChanges });
    // Note: we do NOT bump `lastBuildMs` — that tracks full-rebuild
    // duration. Deltas have their own metric (`lastDeltaApplyMs`).
  }

  /** Override to also evict the per-file cache entry for `path` AND
   * short-circuit when a delta is in flight.
   *
   * per-path suppression. The base event handler always
   * calls `invalidate(path)` immediately after `onModifyFile(path)`. If
   * we kicked off a delta for `path`, this invalidate must be a no-op
   * (otherwise the debounced full rebuild would run, wasting work and
   * potentially stomping our delta).
   *
   * when a rebuild is in flight, even a suppressed
   * invalidate must flip `dirtySinceBuildStart` so the rebuild's
   * post-await guard schedules a follow-up that re-anchors to ground
   * truth. Without this propagation, a delta-suppressed invalidate
   * during a rebuild leaves the rebuild "thinking" nothing changed.
   */
  invalidate(path?: string): void {
    // Per-path suppression rather than the coarse `deltaInFlight`. Two paths
    // can race deltas concurrently; only the specific path being delta'd
    // should have its invalidate suppressed. The entry exists in the map iff
    // at least one in-flight delta is suppressing this path.
    if (path && this.suppressedPaths.has(path)) {
      // Still evict the per-file cache + update the invalidated-at
      // timestamp so external observers see the event.
      if (this.perFileCache) {
        this.perFileCache.evict(path);
      }
      this.baseMetrics.lastInvalidatedAt = new Date().toISOString();
      // propagate dirty signal to in-flight rebuild
      // even though we skipped `super.invalidate`.
      if (this.buildPromise !== null) {
        this.dirtySinceBuildStart = true;
      }
      return;
    }

    // Evict the per-file cache entry FOR THIS PATH ONLY before
    // delegating to the base. The next rebuild walks all files (the
    // collectors are not incremental), but skips
    // the expensive frontmatter + body re-read for files whose cache
    // entry is still fresh. Net: single-file edits re-read only the
    // dirty file.
    //
    // When `path` is undefined (a coarse "rebuild everything" signal),
    // we deliberately leave the cache intact and let the rebuild pick
    // up whatever's stale on its own — AND we drop the snapshot so the
    // next rebuild rebuilds it from scratch.
    if (path && this.perFileCache) {
      this.perFileCache.evict(path);
    } else if (!path) {
      // Coarse invalidate → drop snapshot so the next rebuild seeds a
      // fresh one.
      this.snapshot = null;
    }
    super.invalidate(path);
  }

  protected async computeFacts(app: App): Promise<ConnectionsVaultFacts> {
    // Capture the cache belonging to this build's app. resetForNewApp may
    // replace `this.perFileCache` while the old app is still being read; the
    // old build must never switch to the new app's cache half-way through.
    const perFileCache = this.perFileCache;
    // The snapshot builder owns the cold traversal and extracts all graph
    // projections from each source note once. Assembling from that same
    // snapshot keeps the published facts coherent with future deltas.
    try {
      const snapshot = await buildFactsSnapshot(app, perFileCache ?? undefined);
      const coherent = assembleFactsFromSnapshot(snapshot) as GraphBuildFacts;
      Object.defineProperty(coherent, GRAPH_BUILD_SNAPSHOT, {
        value: snapshot,
        enumerable: false,
        configurable: false,
      });
      return coherent;
    } catch (error) {
      // A host-specific projection failure should not make the Connections
      // index unavailable. The one-pass API falls back to its isolated
      // collectors and exposes their per-projection errors.
      console.warn(`[molbio] ${this.indexName}: single-pass snapshot failed; using isolated collectors:`, error);
      const fallback = await collectVaultFacts(app, perFileCache ?? undefined) as GraphBuildFacts;
      Object.defineProperty(fallback, GRAPH_BUILD_SNAPSHOT, {
        value: null,
        enumerable: false,
        configurable: false,
      });
      return fallback;
    }
  }

  protected async computeOnce(app: App): Promise<ConnectionsVaultFacts> {
    // Disposed/fallback path — one-shot collect, no cache writes, no
    // snapshot.
    return collectVaultFacts(app);
  }

  protected extractBuildError(facts: ConnectionsVaultFacts): string | null {
    // Surface partial collector failures up to the
    // metrics struct, so a collector error is not swallowed and
    // lastBuildError is not left null.
    const partial = (facts as { partialErrors?: readonly string[] }).partialErrors;
    if (partial && partial.length > 0) {
      return partial.join("; ");
    }
    return null;
  }

  /**
   * Sync accessor for callers that have already awaited a rebuild and
   * want the current cached facts. Returns null before the first build.
   */
  getFacts(): ConnectionsVaultFacts | null {
    return this.cache;
  }

  /** Read-only metrics snapshot. Overlays the per-file cache counters
   * pulled live from the cache instance. */
  getMetrics(): Readonly<MolBioGraphIndexMetrics> {
    const perFile = this.perFileCache?.getMetrics();
    return {
      ...this.baseMetrics,
      perFileCacheHits: perFile?.hitCount ?? 0,
      perFileCacheMisses: perFile?.missCount ?? 0,
      perFileCacheSize: perFile?.size ?? 0,
      snapshotPathCount: this.snapshot?.byPath.size ?? 0,
      lastDeltaApplyMs: this.lastDeltaApplyMs,
    };
  }

  /**
   * expose snapshot stats for the health panel + debug tools.
   * Returns null when no snapshot exists yet (cold init / disposed).
   */
  getSnapshotStats(): ReturnType<typeof snapshotStats> | null {
    if (!this.snapshot) return null;
    return snapshotStats(this.snapshot);
  }

  /**
   * Explicit API for callers that already know prev/new
   * extract state (e.g. tests that bypass the event handler). Returns
   * a promise that resolves once the delta is applied (or skipped on
   * fallback). External callers should generally NOT call this — the
   * event handler invokes it automatically.
   *
   * The `prevExtract` / `newExtract` parameters are accepted for API
   * compatibility but are NOT actually used: the
   * delta machinery re-extracts both from the per-file cache (which
   * holds prev pre-evict + reads new post-evict). We keep the
   * signature so callers can plumb prev/new in for verification
   * without breaking the surface.
   *
   * Sidecar paths route through their source's slice
   * (sidecars aren't tracked in snapshot.byPath). The async path reads
   * source_note from the sidecar bytes before routing.
   *
   * Enqueues on the per-path delta chain so concurrent
   * `applyDelta(P)` calls run serially.
   *
   * Fallback paths use `this.invalidate(...)` (the
   * override) not `super.invalidate(...)` so the per-file cache is
   * evicted along with the rebuild scheduling.
   */
  async applyDelta(
    path: string,
    _prevExtract?: unknown,
    _newExtract?: unknown,
  ): Promise<void> {
    if (this.disposed) return;
    if (!this.snapshot || !this.app) {
      this.baseMetrics.deltaFallbackCount += 1;
      // No snapshot → must do a full rebuild via the standard path.
      // use override so the per-file cache is evicted.
      this.invalidate(path);
      return;
    }

    // sidecar → source resolution. Unlike the synchronous
    // vault event hook, this public async method can await the sidecar's
    // source-backed frontmatter before choosing the source slice.
    let deltaPath = path;
    let sidecarPath: string | undefined;
    if (isLegacyProvenanceSidecarPath(path)) {
      const sidecar = this.app.vault.getAbstractFileByPath(path);
      if (!isFileLike(sidecar)) {
        this.snapshot = null;
        this.baseMetrics.deltaFallbackCount += 1;
        this.invalidate(path);
        return;
      }
      let sidecarFm: Record<string, unknown> | null;
      if (this.perFileCache) {
        // The metadata projection may still describe the previous sidecar
        // revision. Evict first, then resolve source_note from the new bytes.
        this.perFileCache.evict(path);
        try {
          sidecarFm = (await this.perFileCache.getOrExtract(this.app, sidecar as TFile, {
            includeContent: false,
          })).frontmatter;
        } catch {
          this.snapshot = null;
          this.baseMetrics.deltaFallbackCount += 1;
          this.invalidate(path);
          return;
        }
      } else {
        sidecarFm = (this.app.metadataCache.getFileCache(sidecar as TFile)
          ?.frontmatter ?? null) as Record<string, unknown> | null;
      }
      const sourcePath = sourceNoteFromSidecarFm(sidecarFm, this.app, sidecar.path);
      if (!sourcePath) {
        this.snapshot = null;
        this.baseMetrics.deltaFallbackCount += 1;
        this.invalidate(path);
        return;
      }
      sidecarPath = path;
      deltaPath = sourcePath;
    }

    if (!this.snapshot.byPath.has(deltaPath)) {
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      this.invalidate(deltaPath);
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(deltaPath);
    if (!isFileLike(file)) {
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      this.invalidate(deltaPath);
      return;
    }

    // serialize via the per-path queue.
    this.deltaInFlight = true;
    const suppressPaths = path === deltaPath ? [path] : [path, deltaPath];
    for (const p of suppressPaths) this.addSuppressRef(p);
    const generation = this.deltaGeneration;
    const boundApp = this.app;
    try {
      await this.queueDelta(
        deltaPath,
        () => this.runDelta(deltaPath, generation, boundApp, sidecarPath),
      );
    } catch (err) {
      console.warn(`[molbio] ${this.indexName} applyDelta(${deltaPath}) failed:`, err);
      this.snapshot = null;
      this.baseMetrics.deltaFallbackCount += 1;
      // use `super.invalidate` so the override's suppression
      // check (which would short-circuit because `deltaPath` is STILL in
      // `suppressedPaths` — `.finally` runs AFTER catch) is bypassed.
      // Without this, the debounced rebuild is never scheduled and the
      // index serves stale cache indefinitely. Mirrors the event-driven
      // catch handler in `onModifyFile` above. The per-file cache
      // eviction is already done by `runDelta`.
      super.invalidate(deltaPath);
    } finally {
      for (const p of suppressPaths) this.releaseSuppressRef(p);
      if (this.pendingDeltaByPath.size === 0) {
        this.deltaInFlight = false;
      }
    }
  }

  /**
   * expose the per-file cache so the lineage walker
   * (`graph-rag-lite.ts::buildLineage`) can read pre-computed
   * `lineageParents` without re-reading bodies. Returns `null` when the
   * index hasn't been initialized yet or after `unload()` — callers
   * gracefully degrade to the cache-less code path.
   *
   * also queried by `ConflictsIndex.setSharedCacheSource(...)`
   * for the shared cache flow.
   */
  getPerFileCache(): VaultFactsPerFileCache | null {
    return this.perFileCache;
  }
}

/**
 * Module-level singleton. main.ts constructs + initializes it in
 * onload; MCP tools + the modal bootstrap call `graphIndex.getOrInit(app)`.
 *
 * Singleton (rather than a per-plugin-instance class field) keeps the
 * public API surface tight — call sites don't have to thread the
 * plugin reference through.
 */
export const graphIndex = new MolBioGraphIndex();
