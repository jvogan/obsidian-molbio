import type { LayoutOptions } from "./types";
import type { Plasmid } from "./types";
import type { LinearLayoutOptions } from "./linear-layout";
import {
  MCS_ENZYMES,
  projectOrfsToLinearRange,
  resolveLinearRange,
} from "./linear-layout";
import { findOrfsAsync } from "./bio";
import { COMMON_ENZYMES, resolveEnzymeSelection, type Enzyme } from "./restrict";
import { getCachedRestrictionSitesAsync } from "./restriction-site-cache";
import type { Orf } from "./bio";
import { sequenceFingerprint } from "./primer-cache-utils";

const PRECOMPUTE_CACHE_MAX = 32;

interface CachedOrfScan {
  sequence: string;
  promise: Promise<Orf[]>;
}

const orfPrecomputeCache = new Map<string, CachedOrfScan>();

// ── WASM-flag resolver ───────────────────────────────────────────────────────
// The cache key MUST include the WASM-engine flags. If a user toggles
// useWasmRestriction / useWasmOrfFinder mid-session, a key that only fingerprints
// (sequence, enzymes, topology) returns stale results from the previous engine.
// Wire this up from main.ts so the resolver reads live settings:
//   setLayoutPrecomputeWasmFlagsResolver(() => ({
//     useWasmRestriction: !!plugin.settings.useWasmRestriction,
//     useWasmOrfFinder: !!plugin.settings.useWasmOrfFinder,
//   }));
// Default (before wire-up) is { false, false } which matches the pre-fix
// behavior (key is stable but won't pollute across sessions because the cache
// is per-process). After wire-up, flipping a flag invalidates only the
// relevant subset of cached entries because the key changes.
export interface WasmFlags {
  useWasmRestriction: boolean;
  useWasmOrfFinder: boolean;
}

let wasmFlagsResolver = (): WasmFlags => ({
  useWasmRestriction: false,
  useWasmOrfFinder: false,
});

export function setLayoutPrecomputeWasmFlagsResolver(
  resolver: () => WasmFlags,
): void {
  wasmFlagsResolver = resolver;
}

function sequenceHash(seq: string): string {
  return sequenceFingerprint(seq);
}

function touchCacheEntry(cache: Map<string, CachedOrfScan>, key: string, value: CachedOrfScan): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > PRECOMPUTE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest == null) break;
    cache.delete(oldest);
  }
}

function cachedOrfScan(
  sequence: string,
  opts: { minLengthAa: number; circular: boolean },
): Promise<Orf[]> {
  // Include the WASM flag in the cache key — toggling useWasmOrfFinder must
  // invalidate the cache so users don't see stale TS results after enabling
  // WASM (or vice versa).
  const flags = wasmFlagsResolver();
  const wasmTag = flags.useWasmOrfFinder ? "w1" : "w0";
  const key = `orf:${sequenceHash(sequence)}:${opts.minLengthAa}:${opts.circular ? 1 : 0}:${wasmTag}`;
  const hit = orfPrecomputeCache.get(key);
  if (hit?.sequence === sequence) {
    touchCacheEntry(orfPrecomputeCache, key, hit);
    return hit.promise;
  }
  let promise: Promise<Orf[]>;
  promise = findOrfsAsync(sequence, opts).catch((err) => {
    // A hash collision may have replaced this entry while the scan was
    // pending. Do not let the older rejected request evict the newer source.
    if (orfPrecomputeCache.get(key)?.promise === promise) orfPrecomputeCache.delete(key);
    throw err;
  });
  touchCacheEntry(orfPrecomputeCache, key, { sequence, promise });
  return promise;
}

function resolveLinearRestrictionEnzymes(
  restriction: LinearLayoutOptions["restriction"],
): Enzyme[] {
  if (restriction === "all") {
    return COMMON_ENZYMES;
  }
  if (restriction === "MCS") {
    return resolveEnzymeSelection(MCS_ENZYMES, []);
  }
  if (Array.isArray(restriction) && restriction.length > 0) {
    return resolveEnzymeSelection(restriction, []);
  }
  return [];
}

export async function precomputeMapLayoutOptions(
  plasmid: Plasmid,
  opts: LayoutOptions,
): Promise<LayoutOptions> {
  if (
    !plasmid.sequence ||
    opts.restrictionMode === "none" ||
    opts.precomputedRestrictionSites
  ) {
    return opts;
  }

  const enzymes = resolveEnzymeSelection(opts.restrictionEnzymes);
  if (enzymes.length === 0) return { ...opts, precomputedRestrictionSites: [] };
  const precomputedRestrictionSites = await getCachedRestrictionSitesAsync(
    plasmid.sequence,
    enzymes,
    plasmid.topology,
  );
  return { ...opts, precomputedRestrictionSites };
}

export async function precomputeLinearLayoutOptions(
  plasmid: Plasmid,
  opts: LinearLayoutOptions,
): Promise<LinearLayoutOptions> {
  if (!plasmid.sequence) return opts;

  // Controls mutate their live options while scans run. Keep the enzyme
  // choice and the resulting sites from the same request together.
  opts = { ...opts, restriction: Array.isArray(opts.restriction) ? [...opts.restriction] : opts.restriction };
  let next = opts;
  const enzymes = resolveLinearRestrictionEnzymes(opts.restriction ?? []);
  if (enzymes.length > 0 && !opts.precomputedRestrictionSites) {
    const precomputedRestrictionSites = await getCachedRestrictionSitesAsync(
      plasmid.sequence,
      enzymes,
      plasmid.topology,
    );
    next = { ...next, precomputedRestrictionSites };
  }

  const wantOrfs = opts.showOrfs || opts.translation === "3forward" || opts.translation === "6frame";
  if (wantOrfs && !opts.precomputedOrfs) {
    const range = resolveLinearRange(plasmid, opts);
    const fullOrfs = await cachedOrfScan(plasmid.sequence, {
      minLengthAa: 10,
      circular: plasmid.topology === "circular",
    });
    const precomputedOrfs = projectOrfsToLinearRange(
      fullOrfs,
      range,
      plasmid.sequence.length,
    );
    next = { ...next, precomputedOrfs };
  }

  return next;
}
