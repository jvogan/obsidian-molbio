/**
 * index-base.ts — Shared abstract base for the three cached indexes
 * (`MolBioGraphIndex`, `ConflictsIndex`, `SimilarityIndex`).
 *
 * The three indexes share one lifecycle: vault listener registration,
 * debounced rebuild scheduling, build-token race cancel, dirty-during-build
 * follow-up, stale-write guard, app-mismatch reset, and disposed-fallback.
 * Keeping it in one place means each subtle race fix applies to all three.
 *
 * `IndexBase<TResult>` holds the shared lifecycle and exposes a small
 * set of abstract hooks for the legitimate divergences:
 *
 *   - `debounceMs`             — 150 (graph, conflicts) vs 300 (similarity).
 *   - `indexName`              — used in warning + error messages.
 *   - `computeFacts(app, t)`   — the actual build (collectVaultFacts /
 *                                computeConflicts / computeStructuralSimilarity).
 *   - `computeOnce(app)`       — disposed-fallback compute. Most subclasses
 *                                share the same body as `computeFacts` minus
 *                                the token-check; the indirection lives in
 *                                the subclass because similarity uses a
 *                                derived `loadFacts` indirection while the
 *                                others compute directly.
 *
 * And these optional hooks (overridden only when needed):
 *
 *   - `onInit(app)` / `onUnload()` / `onResetForNewApp()` — per-app state
 *     mgmt. Graph creates+drops the `VaultFactsPerFileCache` here.
 *   - `onModifyFile(path)` / `onRenameFile(path, oldPath)` — per-event hooks
 *     that fire BEFORE `invalidate()`. Graph uses the rename hook to evict
 *     the old path from its per-file cache.
 *   - `extractBuildError(result)` — surfaces collector-level partial
 *     failures into `lastBuildError`. Graph + similarity have
 *     `partialErrors`; conflicts does not.
 *   - `onBuildSuccess(result)` — subclass-specific metrics fan-out
 *     (similarity records `totalNotes` / `totalPairs`).
 *   - `onCacheCommit(result)` — subclass-derived state that must only become
 *     visible when this result is actually installed in the shared cache.
 *
 * Invariants the base class enforces (do not break in subclasses):
 *   1. Every `resetForNewApp` + `unload` bumps `buildToken`. In-flight
 *      builds snapshot the token and bail (throw the sentinel) if it
 *      advances. The sentinel never leaks past `getOrInit` — it's caught
 *      and recovered with a one-shot `computeOnce(app)`.
 *   2. `dirtySinceBuildStart` is reset at the START of a rebuild. Any
 *      invalidate() during the await flips it; the post-build write-back
 *      checks it, skips caching stale facts, and makes the shared build
 *      promise resolve with an immediate authoritative follow-up build.
 *   3. Disposed indexes still return results via `computeOnce` — never
 *      throw. Plugin teardown mid-MCP-call must not surface as a failure.
 *   4. App-mismatch (`this.app !== app`) on `getOrInit` triggers
 *      `resetForNewApp` so a synthetic-vault test or stale plugin instance
 *      can't leak app1's cache into app2's results.
 */
import type { App, TAbstractFile } from "obsidian";

/**
 * Health-panel state classifier. Derived from internal flags
 * (`disposed`, `app`, `cache`, `buildPromise`, `lastBuildError`,
 * `lastInvalidatedAt`, `lastBuiltAt`) so the panel can label each index
 * with a single lifecycle word.
 *
 *   - `disposed`  — `unload()` was called; the index will only respond
 *                   via `computeOnce(app)`.
 *   - `error`     — last rebuild attempt failed. The prior cache (if
 *                   any) is still served, but the most recent build
 *                   error is surfaced via `lastBuildError`.
 *   - `building`  — a rebuild is in flight (`buildPromise` set).
 *   - `init`      — no app bound yet; never built. Health panel renders
 *                   "—" for `lastBuildMs` etc. in this state.
 *   - `stale`     — has a cache, but `lastInvalidatedAt > lastBuiltAt`
 *                   (a debounced rebuild is scheduled, or — when no
 *                   consumer has called inside the auto-rebuild window —
 *                   deferred until the next consumer call). The cached
 *                   result is still being served; this is informational.
 *   - `ready`     — has a cache; no in-flight build; not stale.
 */
export type IndexBaseState =
  | "disposed"
  | "error"
  | "building"
  | "init"
  | "stale"
  | "ready";

/** Health-panel state snapshot. Read-only, derived from the
 * index's internal lifecycle flags. The base provides this once; every
 * subclass inherits it for free. */
export interface IndexBaseStateSnapshot {
  state: IndexBaseState;
  /** True when the index has a non-null cached result. False when
   * `init` or after a disposal-induced reset before any build landed. */
  hasCache: boolean;
  /** True when a rebuild promise is currently in flight. The base
   * class itself is the only entity that flips this. */
  buildInFlight: boolean;
  /** Forwarded from `baseMetrics.lastBuildError` so callers don't have
   * to read metrics + state separately. */
  lastBuildError: string | null;
}

/** Common metrics every subclass exposes. Subclasses may augment with
 * additional fields via their own `getMetrics()` overlay. */
export interface IndexBaseMetrics {
  /** Total successful rebuilds since init. */
  rebuildCount: number;
  /** Total cache hits served without a rebuild. */
  hitCount: number;
  /** callers that shared an in-flight buildPromise. */
  concurrentWaiterCount: number;
  /** Last-build wall-clock duration in ms. */
  lastBuildMs: number;
  /** ISO timestamp of last successful build. */
  lastBuiltAt: string | null;
  /** ISO timestamp of last invalidation event. */
  lastInvalidatedAt: string | null;
  /** message from the last failed rebuild, or null. */
  lastBuildError: string | null;
  /** cumulative count of `resetForNewApp` invocations (each
   * bumps `buildToken`). Race tests assert on this. */
  buildTokenBumps: number;
  /** cumulative count of rebuilds whose result was NOT cached
   * because `dirtySinceBuildStart` was set at write-back. */
  staleSkipCount: number;
  /** cumulative count of successful per-path
   * `applyDelta` invocations. Subclasses that don't implement incremental
   * delta application leave this at 0. */
  deltaApplyCount: number;
  /** cumulative count of delta attempts that fell
   * back to a full rebuild — for example, an unavailable snapshot,
   * unsupported sidecar event, or failed delta. Subclasses that don't
   * implement deltas leave this at 0. */
  deltaFallbackCount: number;
}

/** Sentinel rejection used by the build-token cancel pattern. Subclasses
 * never expose this — `getOrInit` catches it and recovers. */
const STALE_BUILD_SENTINEL = "__molbio_stale_build__";
/** Follow-up builds a dirty build may chain before waiting callers get the
 * latest facts. Bounds the wait while edits keep landing mid-build. */
const MAX_DIRTY_FOLLOW_UPS = 2;

/**
 * Automatic-rebuild window.
 *
 * `init()` subscribes every index to vault modify/create/delete/rename for
 * the whole session, so an unconditional `invalidate()` would arm a debounced
 * full rebuild after every markdown edit anywhere in the vault, even when
 * nothing has ever read the index (no Connections Center, no health panel, no
 * MCP `context_pack` call). For the similarity index that is an O(N²)
 * main-thread pass per edit pause; for conflicts, three passes over every
 * markdown file. A rebuild is only worth paying for while something reads
 * the result, so automatic rebuilds run only for this long after the
 * last consumer call (`getOrInit` / `forceRebuild`). Outside the window an
 * invalidation just marks the cache stale and the next consumer call
 * rebuilds before answering — the same cost that call would have paid on
 * a cold index anyway.
 */
export const AUTO_REBUILD_ACTIVE_WINDOW_MS = 10 * 60 * 1000;

export abstract class IndexBase<TResult> {
  /** Debounce window (ms) between an `invalidate` and the rebuild it
   * schedules. 150ms is the standard; similarity uses 300ms because its
   * compute is more expensive and we don't want typo-bursts to thrash. */
  protected abstract readonly debounceMs: number;
  /** Display name used in console.warn + Error messages. */
  protected abstract readonly indexName: string;

  protected app: App | null = null;
  protected cache: TResult | null = null;
  protected buildPromise: Promise<TResult> | null = null;
  /** Non-null while a force rebuild is superseding an older build. Readers
   * must await this barrier instead of receiving the superseded promise. */
  private forceRebuildPromise: Promise<TResult> | null = null;
  protected refreshTimer: number | null = null;
  protected eventRefs: Array<unknown> = [];
  protected disposed = false;
  /** flag set when invalidate() fires while a rebuild is
   * in flight. Triggers an immediate follow-up rebuild. */
  protected dirtySinceBuildStart = false;
  /** Wall-clock ms of the last consumer call (`getOrInit` / `forceRebuild`);
   * 0 = never. Drives `autoRebuildActive()`. */
  protected lastConsumedAt = 0;
  /** An invalidation arrived outside the auto-rebuild window, so whatever
   * `cache` holds is stale. The next consumer call rebuilds before it
   * answers instead of serving the cached result. */
  protected staleWhileIdle = false;
  /** monotonic token bumped on `resetForNewApp` / `unload`
   * so in-flight builds can detect mid-flight reset and drop their
   * result rather than corrupt the post-reset cache. */
  protected buildToken = 0;
  protected baseMetrics: IndexBaseMetrics = {
    rebuildCount: 0,
    hitCount: 0,
    concurrentWaiterCount: 0,
    lastBuildMs: 0,
    lastBuiltAt: null,
    lastInvalidatedAt: null,
    lastBuildError: null,
    buildTokenBumps: 0,
    staleSkipCount: 0,
    deltaApplyCount: 0,
    deltaFallbackCount: 0,
  };

  // ── Abstract hooks (must be implemented by subclasses) ────────────

  /** Compute the result for `app`. The base class calls this inside the
   * rebuild IIFE; subclasses do not need to manage the token or the
   * promise — just compute and return. */
  protected abstract computeFacts(app: App): Promise<TResult>;

  /** Disposed/fallback path. Subclasses run an uncached, one-shot
   * compute that returns a usable result without touching index state. */
  protected abstract computeOnce(app: App): Promise<TResult>;

  // ── Optional hooks (override when needed) ──────────────────────────

  /** Subclass-specific init logic (e.g. constructing a per-file cache).
   * Called from `init()` AFTER the app is bound but BEFORE listeners
   * are registered. */
  protected onInit(_app: App): void {
    /* default: no-op */
  }

  /** Subclass-specific cleanup. Called from `unload()` AFTER listeners
   * are detached but BEFORE `cache`/`buildPromise`/`app` are nulled. */
  protected onUnload(): void {
    /* default: no-op */
  }

  /** Subclass-specific reset. Called from `resetForNewApp()` AFTER
   * listeners are detached but BEFORE the cache + app are nulled. */
  protected onResetForNewApp(): void {
    /* default: no-op */
  }

  /** Fires for modify events before `invalidate(path)`. Subclasses can
   * use it for per-file cache eviction and delta application. */
  protected onModifyFile(_path: string): void {
    /* default: no-op */
  }

  /** Fires for create events before `invalidate(path)`. Defaults to the
   * modify hook so existing subclasses keep their event behavior. */
  protected onCreateFile(path: string): void {
    this.onModifyFile(path);
  }

  /** Fires for delete events before `invalidate(path)`. Defaults to the
   * modify hook so existing subclasses keep their event behavior. */
  protected onDeleteFile(path: string): void {
    this.onModifyFile(path);
  }

  /** Folder deletion affects every descendant even though the folder path
   * itself is not markdown. Subclasses may reconcile from this one event. */
  protected onDeleteFolder(path: string): void {
    this.onDeleteFile(path);
  }

  /** Fires for rename events before `invalidate(path)`. Receives both
   * the new path and the prior path so per-file caches can evict the
   * ghost entry. */
  protected onRenameFile(_path: string, _oldPath: string): void {
    /* default: no-op */
  }

  /** Folder renames affect every descendant even though neither folder path
   * is markdown. */
  protected onRenameFolder(path: string, oldPath: string): void {
    this.onRenameFile(path, oldPath);
  }

  /** Surface partial-failure information from the result into
   * `lastBuildError`. Used by graph + similarity for the
   * `partialErrors` propagation; conflicts returns null (no partial
   * surface). */
  protected extractBuildError(_result: TResult): string | null {
    return null;
  }

  /** Subclass-specific post-build fan-out (e.g. similarity recording
   * totalNotes / totalPairs into its extended metrics struct). Fires
   * AFTER the build succeeds but BEFORE the cache is written. */
  protected onBuildSuccess(_result: TResult): void {
    /* default: no-op */
  }

  /** Fires only after a coherent result is installed in `cache`. Use this
   * for subclass snapshots or indexes; `onBuildSuccess` may also run for a
   * result skipped because an invalidation arrived during its build. */
  protected onCacheCommit(_result: TResult): void {
    /* default: no-op */
  }

  /** Clock behind the auto-rebuild window. Overridable so tests can move
   * the window without sleeping through it. */
  protected now(): number {
    return Date.now();
  }

  /** True while a consumer has called within `AUTO_REBUILD_ACTIVE_WINDOW_MS`.
   * Only then do vault events arm background rebuilds. */
  protected autoRebuildActive(): boolean {
    return this.lastConsumedAt > 0
      && this.now() - this.lastConsumedAt <= AUTO_REBUILD_ACTIVE_WINDOW_MS;
  }

  // ── Public API (shared across all 3 subclasses) ───────────────────

  /** Register vault listeners + capture the app handle. Idempotent —
   * a second `init` call is a no-op (warns). */
  init(app: App): void {
    if (this.app) {
      console.warn(`[molbio] ${this.indexName} already initialized; ignoring second init().`);
      return;
    }
    if (this.disposed) {
      throw new Error(`Cannot init a disposed ${this.indexName}; construct a new one.`);
    }
    this.app = app;
    this.onInit(app);
    const modifyHandler = (file: TAbstractFile): void => {
      const path = file?.path;
      if (!path || !isMarkdownPath(path)) return;
      this.onModifyFile(path);
      this.invalidate(path);
    };
    const createHandler = (file: TAbstractFile): void => {
      const path = file?.path;
      if (!path || !isMarkdownPath(path)) return;
      this.onCreateFile(path);
      this.invalidate(path);
    };
    const deleteHandler = (file: TAbstractFile): void => {
      const path = file?.path;
      if (!path) return;
      if (isMarkdownPath(path)) this.onDeleteFile(path);
      else if (isFolderLike(file)) this.onDeleteFolder(path);
      else return;
      this.invalidate(path);
    };
    const renameHandler = (file: TAbstractFile, oldPath: string): void => {
      const path = file?.path ?? "";
      const priorPath = oldPath ?? "";
      // A markdown note can be renamed to a non-markdown extension. The
      // index still has to evict the old markdown path in that case or it
      // will retain a ghost record until the next full rebuild.
      if (!isMarkdownPath(path) && !isMarkdownPath(priorPath)) {
        if (!isFolderLike(file)) return;
        this.onRenameFolder(path, priorPath);
      } else {
        this.onRenameFile(path, priorPath);
      }
      this.invalidate(path || priorPath);
    };
    this.eventRefs.push(app.vault.on("modify", modifyHandler));
    this.eventRefs.push(app.vault.on("create", createHandler));
    this.eventRefs.push(app.vault.on("delete", deleteHandler));
    this.eventRefs.push(app.vault.on("rename", renameHandler));
  }

  /** Drop all listeners + cache. Index becomes single-use post-call —
   * construct a fresh one for re-init. Safe on never-initialized index. */
  unload(): void {
    this.disposed = true;
    // bump token so any in-flight rebuild whose await is
    // still pending discards its result rather than writing into a
    // cache that's about to be nulled.
    this.buildToken += 1;
    this.detachListeners();
    this.onUnload();
    this.cache = null;
    this.buildPromise = null;
    this.forceRebuildPromise = null;
    this.lastConsumedAt = 0;
    this.staleWhileIdle = false;
    this.app = null;
  }

  /** Main consumer API. Returns the cached result if present and not
   * being-rebuilt; otherwise kicks a build and awaits it. Concurrent
   * callers share one in-flight build. */
  async getOrInit(app: App): Promise<TResult> {
    if (this.disposed) {
      return this.computeOnce(app);
    }
    // app-mismatch → reset so app1's cache doesn't
    // leak into app2's results.
    if (this.app && this.app !== app) {
      this.resetForNewApp();
    }
    if (!this.app) {
      // Lazy init: caller didn't call init() explicitly, that's OK.
      // guard against unload() racing in between.
      try {
        this.init(app);
      } catch {
        return this.computeOnce(app);
      }
    }
    // re-check disposed in case unload() fired during
    // lazy init.
    if (this.disposed) {
      return this.computeOnce(app);
    }
    // A consumer is reading: keep the index warm for the next window of
    // vault events (see `AUTO_REBUILD_ACTIVE_WINDOW_MS`).
    this.lastConsumedAt = this.now();
    if (this.forceRebuildPromise) {
      this.baseMetrics.concurrentWaiterCount += 1;
      return await this.forceRebuildPromise;
    }
    if (this.cache && !this.buildPromise && !this.staleWhileIdle) {
      this.baseMetrics.hitCount += 1;
      return this.cache;
    }
    // Catch the `__molbio_stale_build__` sentinel
    // from the rebuild IIFE so it doesn't propagate to MCP/HTTP callers
    // as a real failure. Recover with a one-shot compute against the
    // current (post-reset) app.
    try {
      if (this.buildPromise) {
        this.baseMetrics.concurrentWaiterCount += 1;
        return await this.buildPromise;
      }
      return await this.rebuild();
    } catch (err) {
      if (err instanceof Error && err.message === STALE_BUILD_SENTINEL) {
        return this.computeOnce(app);
      }
      throw err;
    }
  }

  /** Sync accessor — returns the cached result or null. */
  getResult(): TResult | null {
    return this.cache;
  }

  /** Read-only metrics snapshot. Subclasses override to overlay
   * additional fields (e.g. perFileCacheHits, totalNotes). */
  getMetrics(): Readonly<IndexBaseMetrics> {
    return { ...this.baseMetrics };
  }

  /**
   * Health-panel state snapshot. Classifies the index's
   * lifecycle into a single word (`disposed`/`error`/`building`/
   * `init`/`stale`/`ready`) by reading the internal flags. The
   * health-panel modal uses this to render a coloured state chip per
   * index without having to reach into protected fields.
   *
   * `stale` is derived from a string-compare of two ISO timestamps; the
   * format guarantees lexicographic === chronological ordering so the
   * compare is correct without parsing.
   */
  getStateSnapshot(): Readonly<IndexBaseStateSnapshot> {
    const hasCache = this.cache !== null;
    const buildInFlight = this.buildPromise !== null;
    let state: IndexBaseState;
    if (this.disposed) {
      state = "disposed";
    } else if (this.baseMetrics.lastBuildError !== null && this.baseMetrics.rebuildCount === 0) {
      // Errored on the first build attempt — no usable cache exists.
      state = "error";
    } else if (buildInFlight) {
      state = "building";
    } else if (!this.app || (this.baseMetrics.rebuildCount === 0 && !hasCache)) {
      state = "init";
    } else if (
      hasCache
      && (
        this.staleWhileIdle
        || (
          this.baseMetrics.lastInvalidatedAt !== null
          && this.baseMetrics.lastBuiltAt !== null
          && this.baseMetrics.lastInvalidatedAt > this.baseMetrics.lastBuiltAt
        )
      )
    ) {
      state = "stale";
    } else {
      state = "ready";
    }
    return {
      state,
      hasCache,
      buildInFlight,
      lastBuildError: this.baseMetrics.lastBuildError,
    };
  }

  /** Mark the cache stale and schedule a debounced rebuild. Multiple
   * invalidations within `debounceMs` coalesce into one rebuild. Outside
   * the auto-rebuild window (no consumer call recently) nothing is
   * scheduled; the next consumer call rebuilds on demand. */
  invalidate(_path?: string): void {
    if (this.disposed || !this.app) return;
    this.baseMetrics.lastInvalidatedAt = new Date().toISOString();
    // if a rebuild is in flight, mark dirty so the
    // post-build guard schedules a follow-up rebuild.
    if (this.buildPromise) {
      this.dirtySinceBuildStart = true;
    }
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (!this.autoRebuildActive()) {
      // Nobody is reading this index right now: don't spend main-thread
      // time keeping it warm on every edit. Remember that the cache is
      // stale so the next consumer call rebuilds first.
      this.staleWhileIdle = true;
      return;
    }
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.rebuild().catch((err) => {
        console.warn(`[molbio] ${this.indexName} rebuild failed:`, err);
      });
    }, this.debounceMs);
  }

  /**
   * Force a synchronous full rebuild.
   *
   * Why: `invalidate() + getOrInit()` is NOT equivalent to "rebuild
   * now". `invalidate(undefined)` schedules a debounced rebuild after
   * `debounceMs` (150-300ms). `getOrInit()` then returns the warm
   * cache because the cache hasn't been cleared yet. The user-visible
   * symptom: the Force Rebuild button in the Health Panel reports
   * "Rebuilt" before the rebuild actually runs.
   *
   * `forceRebuild()`:
   *   1. Cancels any pending debounce timer.
   *   2. Clears the cache so subclasses' override semantics (e.g.
   *      MolBioGraphIndex's snapshot drop on coarse invalidate) apply.
   *   3. Calls `rebuild()` which AWAITS the actual build.
   *
   * Returns the freshly-built result. Subclasses that need additional
   * teardown (e.g. snapshot drop, per-file cache clear) should override
   * `onForceRebuild()` rather than this method.
   */
  async forceRebuild(): Promise<TResult> {
    if (this.disposed) {
      // `unload()` always sets `this.app = null` alongside
      // `disposed = true`; there's no code path where `disposed` is true
      // and `app` is non-null. Drop the dead branch — always throw.
      throw new Error(`${this.indexName}.forceRebuild called after unload`);
    }
    if (!this.app) {
      throw new Error(`${this.indexName}.forceRebuild called before init`);
    }
    this.lastConsumedAt = this.now();
    const requestedApp = this.app;
    const requestedToken = this.buildToken;
    if (this.forceRebuildPromise) return this.forceRebuildPromise;
    const operation = this.performForceRebuild(requestedApp, requestedToken);
    this.forceRebuildPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.forceRebuildPromise === operation) this.forceRebuildPromise = null;
    }
  }

  private async performForceRebuild(requestedApp: App, requestedToken: number): Promise<TResult> {
    // Cancel the debounce so a stale timer doesn't fire a redundant
    // rebuild right after we return.
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    // Subclass-specific teardown — drop snapshots, clear per-file
    // caches, etc. Runs synchronously before the rebuild starts.
    this.onForceRebuild();
    // Drop the cache so `getOrInit` (called by parallel readers
    // while we await) doesn't serve stale data during the rebuild.
    this.cache = null;
    this.baseMetrics.lastInvalidatedAt = new Date().toISOString();
    // an in-flight build may have captured pre-force state.
    // Mark it dirty and wait for its shared promise, which resolves only
    // after the authoritative follow-up build completes.
    const inFlight = this.buildPromise;
    if (inFlight !== null) {
      this.dirtySinceBuildStart = true;
      try {
        const fresh = await inFlight;
        this.assertForceRebuildContext(requestedApp, requestedToken);
        return this.waitForCoherentBuild(requestedApp, requestedToken, fresh);
      } catch {
        // A failed in-flight attempt must not prevent a forced rebuild.
        this.assertForceRebuildContext(requestedApp, requestedToken);
      }
      return this.waitForCoherentBuild(requestedApp, requestedToken);
    }
    return this.waitForCoherentBuild(requestedApp, requestedToken);
  }

  /** Force requests return only after a result reaches the shared cache.
   * Ordinary rebuild callers retain the bounded follow-up behavior, while a
   * force request keeps following background work past that cap. */
  private async waitForCoherentBuild(
    requestedApp: App,
    requestedToken: number,
    candidate?: TResult,
  ): Promise<TResult> {
    let result = candidate;
    while (true) {
      this.assertForceRebuildContext(requestedApp, requestedToken);
      if (result !== undefined && this.cache === result && !this.buildPromise && !this.dirtySinceBuildStart) {
        return result;
      }

      const inFlight = this.buildPromise;
      if (inFlight) {
        try {
          result = await inFlight;
        } catch (error) {
          this.assertForceRebuildContext(requestedApp, requestedToken);
          if (!this.buildPromise) throw error;
        }
        continue;
      }

      // The follow-up-at-cap path is queued in a microtask. Yield one task so
      // it can install its buildPromise before starting another build.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      this.assertForceRebuildContext(requestedApp, requestedToken);
      if (this.buildPromise) continue;
      result = await this.rebuild();
    }
  }

  private assertForceRebuildContext(requestedApp: App, requestedToken: number): void {
    if (this.app !== requestedApp || this.buildToken !== requestedToken) {
      throw new Error(`${this.indexName}.forceRebuild context changed while rebuilding`);
    }
  }

  /**
   * Subclass-specific force-rebuild teardown hook.
   * Called from `forceRebuild()` BEFORE the rebuild starts. Use to
   * drop derived structures (snapshots, slice maps) that must NOT
   * survive a forced rebuild. Default: no-op.
   */
  protected onForceRebuild(): void {
    /* default: no-op */
  }

  /** Force an immediate rebuild, bypassing the debounce. */
  async rebuild(): Promise<TResult> {
    return this.rebuildWithFollowUps(0);
  }

  private async rebuildWithFollowUps(followUps: number): Promise<TResult> {
    if (!this.app) {
      throw new Error(`${this.indexName}.rebuild called before init`);
    }
    if (this.buildPromise) {
      return this.buildPromise;
    }
    const app = this.app;
    // snapshot token at build start. If it advances
    // during the await, the IIFE bails on write-back.
    const myToken = this.buildToken;
    // reset dirty at START. Any invalidate() during the
    // build will re-flag and trigger a follow-up.
    this.dirtySinceBuildStart = false;
    this.staleWhileIdle = false;
    this.buildPromise = (async () => {
      const start = performance.now();
      try {
        const result = await this.computeFacts(app);
        // ─────────── NO-AWAIT-AFTER-TOKEN-CHECK INVARIANT ───────────
        //
        // The stale-build check below is correct ONLY when no `await`
        // appears between this check and the cache write-back (line
        // labeled "STALE-SKIP GUARD") or the follow-up scheduling
        // (in the `finally`). All the steps in between today are
        // synchronous:
        //   - `baseMetrics` writes (sync field assignment)
        //   - `extractBuildError(result)` (sync hook — graph +
        //     similarity inspect `.partialErrors`; conflicts returns
        //     null)
        //   - `onBuildSuccess(result)` (sync hook — similarity records
        //     totalNotes/totalPairs)
        //   - `dirtySinceBuildStart` check (sync flag read)
        //   - `this.cache = result` (sync write)
        //
        // If a future maintainer adds an `await` in `extractBuildError`
        // or `onBuildSuccess` (e.g. to compute metrics from a worker),
        // OR adds new async work between this check and the cache
        // write, the race re-opens: between the await resolving and
        // the write, `resetForNewApp()` could bump `buildToken` again,
        // and we'd write a now-stale result. The fix would be a second
        // token check immediately before each new write site.
        //
        // Race coverage: a test exercises
        // the cache-share + reset interaction; if the invariant is
        // violated, the scenario "conflicts rebuild in-flight while
        // graph reset bumps shared cache" would corrupt this index's
        // cache. Keep the invariant; do not add awaits in this region.
        //
        // stale-build check. If the token advanced, the
        // result corresponds to a prior app — bail without touching state.
        if (myToken !== this.buildToken) {
          throw new Error(STALE_BUILD_SENTINEL);
        }
        this.baseMetrics.rebuildCount += 1;
        this.baseMetrics.lastBuildMs = performance.now() - start;
        this.baseMetrics.lastBuiltAt = new Date().toISOString();
        this.baseMetrics.lastBuildError = this.extractBuildError(result);
        this.onBuildSuccess(result);
        // STALE-SKIP GUARD —
        // stale-cache window fix. If invalidate fired during
        // the build, don't cache the now-stale result. `finally` runs an
        // immediate follow-up and resolves this shared promise with that
        // authoritative result.
        if (this.dirtySinceBuildStart) {
          this.baseMetrics.staleSkipCount += 1;
        } else {
          this.cache = result;
          // This hook is deliberately after the dirty-result guard. Derived
          // state must never publish a result that was not cached.
          this.onCacheCommit(result);
        }
        return result;
      } catch (err) {
        // stale-build is expected on mid-build reset;
        // don't pollute `lastBuildError`.
        if (err instanceof Error && err.message === STALE_BUILD_SENTINEL) {
          throw err;
        }
        // record failure but keep the prior cache.
        this.baseMetrics.lastBuildError =
          err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        // only clear buildPromise if our token is still
        // current. Defensive in case a new rebuild started concurrently.
        if (myToken === this.buildToken) {
          this.buildPromise = null;
        }
        // immediately rebuild when an edit landed during this
        // build. Returning that result from `finally` makes every caller
        // waiting on this buildPromise receive the authoritative facts,
        // rather than the stale result whose cache write was skipped.
        // Skip for stale builds — the post-reset state has its own timer.
        if (myToken === this.buildToken && this.dirtySinceBuildStart && !this.disposed) {
          this.dirtySinceBuildStart = false;
          if (this.refreshTimer !== null) {
            window.clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
          }
          this.baseMetrics.lastInvalidatedAt = new Date().toISOString();
          // Keep warm-cache readers from slipping through the synchronous
          // gap between clearing this buildPromise and installing its
          // follow-up. `rebuild()` clears the marker when it starts.
          this.staleWhileIdle = true;
          if (followUps < MAX_DIRTY_FOLLOW_UPS) {
            return await this.rebuildWithFollowUps(followUps + 1);
          }
          // Edits keep landing mid-build: release the waiting callers with
          // the latest (uncached) facts. The next consumer call rebuilds, or
          // a background follow-up does while the index is being read.
          if (this.autoRebuildActive()) {
            void Promise.resolve().then(() => {
              if (this.disposed || !this.app) return;
              void this.rebuild().catch((err) => {
                console.warn(`[molbio] ${this.indexName} follow-up rebuild failed:`, err);
              });
            });
          }
        }
      }
    })();
    return this.buildPromise;
  }

  // ── Internals shared between unload + resetForNewApp ──────────────

  /** Internal: drop listeners + cache without setting
   * `disposed`, so a subsequent `getOrInit(newApp)` can lazy-init. */
  protected resetForNewApp(): void {
    // stale-mark in-flight build.
    this.buildToken += 1;
    // expose for race tests.
    this.baseMetrics.buildTokenBumps += 1;
    this.detachListeners();
    this.onResetForNewApp();
    this.cache = null;
    this.buildPromise = null;
    this.forceRebuildPromise = null;
    this.dirtySinceBuildStart = false;
    this.lastConsumedAt = 0;
    this.staleWhileIdle = false;
    this.app = null;
  }

  /** Tear down the timer + listener refs without mutating cache / app /
   * disposed. Shared between `unload` and `resetForNewApp`. */
  private detachListeners(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.app) {
      for (const ref of this.eventRefs) {
        try {
          this.app.vault.offref(ref as any);
        } catch {
          /* offref unavailable — listener already detached */
        }
      }
    }
    this.eventRefs = [];
  }
}

function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

function isFolderLike(file: TAbstractFile | null | undefined): boolean {
  return !!file && typeof file === "object" && !("extension" in file);
}
