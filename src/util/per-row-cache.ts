/**
 * per-row-cache.ts — perf helper.
 *
 * Generic WeakMap<TKey, TValue> with a tiny `getOrCompute` accessor used by
 * the canvas-row-renderer's complement cache. Lives in `util/` so test
 * suites can verify the cache contract (WeakMap shape + identity-stable
 * returns) without importing the renderer bundle chain.
 *
 * Why WeakMap: row objects (LinearRow instances produced by
 * computeLinearLayout) have stable identity across renders of the same
 * layout but are dropped wholesale when the layout is recomputed. A plain
 * Map would hold onto stale rows past their natural lifetime.
 */

export class PerRowCache<TKey extends object, TValue> {
  private readonly map = new WeakMap<TKey, TValue>();

  /** Return the cached value for `key`, or compute + store one if missing. */
  getOrCompute(key: TKey, compute: () => TValue): TValue {
    let cached = this.map.get(key);
    if (cached === undefined) {
      cached = compute();
      this.map.set(key, cached);
    }
    return cached;
  }

  /**
   * Test-only inspection. Production code uses `getOrCompute`; this is
   * here so regression tests can assert WeakMap-shape and cache hits
   * without touching the private field.
   */
  _peek(): WeakMap<TKey, TValue> {
    return this.map;
  }
}
