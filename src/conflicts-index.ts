/**
 * conflicts-index.ts — Cached `find_conflicts` result with file-event
 * updates. Parallel to `MolBioGraphIndex`, sharing its lifecycle,
 * debounce, and build-race protections through `IndexBase`.
 *
 * The first build scans the whole vault once. After that, each markdown
 * event queues its path, and the debounced rebuild re-reads only the queued
 * paths plus the notes whose conflicts they can change (see
 * `IncrementalConflicts`). An invalidation without a path, or a forced
 * rebuild, drops the incremental state and scans the vault again. On
 * failure the prior cache is retained: better stale than missing.
 *
 * reads go through `MolBioGraphIndex`'s `VaultFactsPerFileCache`
 * when one is wired via `setSharedCacheSource`. Only the graph index's
 * listener evicts from that cache; this index's listeners only queue
 * rebuilds, so an eviction is never counted twice. The cache is looked up
 * at rebuild time, not stored, so after a graph `resetForNewApp` the next
 * rebuild falls through to uncached reads.
 */
import type { App } from "obsidian";
import {
  IncrementalConflicts,
  type ConflictDriftEntry,
  type FindConflictsResult,
} from "./conflicts-compute";
import type { VaultFactsPerFileCache } from "./vault-facts-per-file-cache";
import { IndexBase, type IndexBaseMetrics } from "./index-base";

/**
 * cache-source interface — implemented by `MolBioGraphIndex` so we
 * don't introduce a circular import. `ConflictsIndex` only needs the one
 * method; the full graph-index surface stays decoupled.
 */
export interface PerFileCacheSource {
  getPerFileCache(): VaultFactsPerFileCache | null;
}

export interface ConflictsIndexMetrics extends IndexBaseMetrics {
  /** per-file extract cache hits surfaced from the shared
   * VaultFactsPerFileCache (owned by `MolBioGraphIndex`). Aggregates
   * across BOTH consumers (graph + this conflicts index). */
  perFileCacheHits: number;
  /** per-file extract cache misses. */
  perFileCacheMisses: number;
  /** current number of files held in the shared per-file cache.
   * Zero when the graph index hasn't yet been initialized or has no
   * cache reference. */
  perFileCacheSize: number;
  lastUpdatedPaths: number;
  lastEvaluatedPaths: number;
}

export class ConflictsIndex extends IndexBase<FindConflictsResult> {
  protected readonly debounceMs = 150;
  protected readonly indexName = "ConflictsIndex";

  /** reference to the per-file cache owner (typically
   * `MolBioGraphIndex`). Queried lazily at rebuild time via
   * `cacheSource.getPerFileCache()` so a `resetForNewApp` on the source
   * — which nulls its cache — is handled cleanly by the next rebuild
   * (sees `null`, falls through to the uncached path). */
  private cacheSource: PerFileCacheSource | null = null;

  private incremental: IncrementalConflicts | null = null;
  private pendingPaths = new Set<string>();
  /** Drift is derived on first request, not during the cold build. */
  private driftByResult = new WeakMap<FindConflictsResult, IncrementalConflicts>();

  invalidate(path?: string): void {
    if (path) this.pendingPaths.add(path);
    else this.incremental = null;
    super.invalidate(path);
  }

  protected onRenameFile(path: string, oldPath: string): void {
    this.pendingPaths.add(oldPath);
    this.pendingPaths.add(path);
  }

  protected onForceRebuild(): void { this.incremental = null; }
  protected onUnload(): void { this.incremental = null; this.pendingPaths.clear(); }
  protected onResetForNewApp(): void { this.onUnload(); }

  protected async computeFacts(app: App): Promise<FindConflictsResult> {
    const state = this.incremental ??= new IncrementalConflicts();
    const paths = this.pendingPaths;
    this.pendingPaths = new Set();
    try {
      const result = await state.update(app, paths, this.cacheSource?.getPerFileCache() ?? undefined);
      this.driftByResult.set(result, state);
      this.baseMetrics.deltaApplyCount += paths.size;
      return result;
    } catch (error) {
      if (this.incremental === state) this.incremental = null;
      throw error;
    }
  }

  getFrontmatterDrift(result: FindConflictsResult): ConflictDriftEntry[] {
    return this.driftByResult.get(result)?.getDrift() ?? [];
  }

  protected async computeOnce(app: App): Promise<FindConflictsResult> {
    const state = new IncrementalConflicts();
    const result = await state.update(app, new Set(), this.cacheSource?.getPerFileCache() ?? undefined);
    this.driftByResult.set(result, state);
    return result;
  }

  // NOTE: deliberately no `onUnload` reset of `cacheSource` — the
  // source's own lifecycle (its `getPerFileCache()` returning null after
  // its unload) is the source of truth. Keeping the reference is
  // harmless and avoids forcing owners to re-wire after every unload.

  /**
   * wire the per-file cache source — typically called from
   * `main.ts` immediately after `init(app)`. Stored as an interface
   * (`PerFileCacheSource`) rather than the concrete `MolBioGraphIndex`
   * to avoid a circular import and keep the public surface narrow.
   *
   * Idempotent: re-calling with the same source is a no-op; re-calling
   * with a different source replaces it (e.g. test rigs rebinding the
   * source between scenarios). Pass `null` to detach.
   *
   * Lazy resolution: the cache itself is queried via
   * `source.getPerFileCache()` at rebuild time, so a source whose
   * cache is not yet built (or has been cleared by `resetForNewApp`)
   * just falls through to the uncached compute path.
   *
   * ───────── ORDERING INVARIANT ─────────
   *
   * The cache-share pattern relies on a specific ordering between
   * `MolBioGraphIndex` and `ConflictsIndex` to remain coherent. The
   * `main.ts.onload` wiring honors this ordering:
   *
   *   1. `MolBioGraphIndex.init(app)` must run FIRST — it constructs
   *      the `VaultFactsPerFileCache` and registers its vault event
   *      listeners. Until this happens, `source.getPerFileCache()`
   *      returns null and conflicts falls through to the uncached path.
   *
   *   2. `ConflictsIndex.init(app)` runs after the graph init — it
   *      registers its own vault listeners (independent debounced
   *      rebuild trigger). The conflicts listeners DO NOT call
   *      `cache.evict(path)` — that is exclusively the graph index's
   *      responsibility (see header comment for the double-eviction
   *      discussion).
   *
   *   3. `setSharedCacheSource(graphIndex)` runs LAST — wires this
   *      index to the graph's per-file cache. Safe to call at any
   *      point after step 1; the lazy resolution at rebuild time
   *      means we can rebind even mid-flight.
   *
   *   4. Vault `rename` events: only the graph's listener evicts the
   *      stale path from `perFileCache` (single eviction authority).
   *      Conflicts' debounced rebuild fires 150ms after the event;
   *      by then the graph's invalidate has completed and the cache
   *      is coherent (the renamed file's stale entry has been dropped).
   *
   * If a future consumer wires `setSharedCacheSource` to a graph-like
   * source that is bound to a DIFFERENT `app` than this index (e.g. a
   * synthetic-vault test that constructs two graph indexes on two apps),
   * ensure the source's `getOrInit(app)` has been called first —
   * otherwise this index will pull stale per-file extracts from the
   * source's prior-app cache. Production wiring in `main.ts` binds both
   * indexes to the same app via the same `this.app`, so this hazard
   * only surfaces in unusual test or multi-vault scenarios.
   */
  setSharedCacheSource(source: PerFileCacheSource | null): void {
    this.cacheSource = source;
  }

  getMetrics(): Readonly<ConflictsIndexMetrics> {
    // overlay the live per-file cache counters. Reading them at
    // query time (rather than caching the struct) avoids drift when the
    // graph index resets or rebuilds between calls.
    const perFile = this.cacheSource?.getPerFileCache()?.getMetrics();
    return {
      ...this.baseMetrics,
      perFileCacheHits: perFile?.hitCount ?? 0,
      perFileCacheMisses: perFile?.missCount ?? 0,
      perFileCacheSize: perFile?.size ?? 0,
      lastUpdatedPaths: this.incremental?.lastUpdatedPaths ?? 0,
      lastEvaluatedPaths: this.incremental?.lastEvaluatedPaths ?? 0,
    };
  }
}

/**
 * Module-level singleton — matches the `MolBioGraphIndex` pattern. Plugin
 * onload calls `conflictsIndex.init(app)`; consumers call
 * `conflictsIndex.getOrInit(app)`.
 */
export const conflictsIndex = new ConflictsIndex();
