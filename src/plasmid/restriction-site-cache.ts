import {
  enzymeSetFingerprint,
  findRestrictionSites,
  findRestrictionSitesAsync,
  restrictionScannerEngineKey,
  type Enzyme,
  type RestrictionScanOptions,
  type RestrictionSite,
} from "./restrict";
import { sequenceFingerprint as sharedSequenceFingerprint } from "./primer-cache-utils";

/**
 * One biological restriction scan is shared by every projection that paints it.
 *
 * Geometry caches are intentionally separate: circular, linear-overview, and
 * base-row renderers all project the same sites differently. This cache stays
 * at the sequence/topology/enzyme grain so switching projections, resizing, or
 * opening the inspector cannot rescan a 100–200 kb construct.
 */
const RESTRICTION_SITE_CACHE_MAX = 24;

interface RestrictionSiteCacheEntry {
  sequence: string;
  sites?: RestrictionSite[];
  promise?: Promise<RestrictionSite[]>;
}

const restrictionSiteCache = new Map<string, RestrictionSiteCacheEntry>();
let restrictionSiteCacheGeneration = 0;

function sequenceFingerprint(sequence: string): string {
  return sharedSequenceFingerprint(sequence);
}

function scanOptionsFingerprint(options?: RestrictionScanOptions): string {
  if (!options) return "";
  const ctx = options.methylationContext ?? "";
  const dam = options.hostMethylation?.dam;
  const dcm = options.hostMethylation?.dcm;
  if (!ctx && dam === undefined && dcm === undefined) return "";
  return `${ctx}:${dam === undefined ? "" : dam ? "1" : "0"}:${dcm === undefined ? "" : dcm ? "1" : "0"}`;
}

export function restrictionSiteCacheKey(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): string {
  const optionsPart = scanOptionsFingerprint(options);
  const base = [
    sequenceFingerprint(sequence),
    topology,
    enzymeSetFingerprint(enzymes),
    restrictionScannerEngineKey(),
  ].join("|");
  return optionsPart ? `${base}|${optionsPart}` : base;
}

function touchRestrictionSiteCacheEntry(
  key: string,
  entry: RestrictionSiteCacheEntry,
): RestrictionSiteCacheEntry {
  restrictionSiteCache.delete(key);
  restrictionSiteCache.set(key, entry);
  while (restrictionSiteCache.size > RESTRICTION_SITE_CACHE_MAX) {
    const oldest = restrictionSiteCache.keys().next().value;
    if (oldest == null) break;
    restrictionSiteCache.delete(oldest);
  }
  return entry;
}

function matchingRestrictionSiteCacheEntry(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): { key: string; entry?: RestrictionSiteCacheEntry } {
  const key = restrictionSiteCacheKey(sequence, enzymes, topology, options);
  const entry = restrictionSiteCache.get(key);
  if (!entry || entry.sequence !== sequence) return { key };
  return { key, entry: touchRestrictionSiteCacheEntry(key, entry) };
}

export function peekCachedRestrictionSites(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): RestrictionSite[] | undefined {
  return matchingRestrictionSiteCacheEntry(sequence, enzymes, topology, options).entry?.sites;
}

/**
 * Synchronous compatibility path for pure renderers and exports.
 *
 * The Workbench primes this cache through `getCachedRestrictionSitesAsync`
 * after the first Sequence frame and before mounting its secondary map.
 * Standalone synchronous callers still get one shared scan rather than one
 * scan per geometry.
 */
export function getCachedRestrictionSites(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): RestrictionSite[] {
  if (enzymes.length === 0 || sequence.length === 0) return [];
  const { key, entry } = matchingRestrictionSiteCacheEntry(sequence, enzymes, topology, options);
  if (entry?.sites) return entry.sites;
  const sites = findRestrictionSites(sequence, enzymes, topology, options);
  touchRestrictionSiteCacheEntry(key, { sequence, sites });
  return sites;
}

export function getCachedRestrictionSitesAsync(
  sequence: string,
  enzymes: readonly Enzyme[],
  topology: "circular" | "linear",
  options?: RestrictionScanOptions,
): Promise<RestrictionSite[]> {
  if (enzymes.length === 0 || sequence.length === 0) return Promise.resolve([]);
  const { key, entry } = matchingRestrictionSiteCacheEntry(sequence, enzymes, topology, options);
  if (entry?.sites) return Promise.resolve(entry.sites);
  if (entry?.promise) return entry.promise;

  const pending: RestrictionSiteCacheEntry = { sequence };
  const generation = restrictionSiteCacheGeneration;
  const promise = findRestrictionSitesAsync(sequence, enzymes, topology, options)
    .then((sites) => {
      // `clearRestrictionSiteCache` is also a publication barrier. An async
      // scan that began before an engine toggle/explicit clear may resolve for
      // its caller, but must never repopulate the new cache generation.
      if (generation !== restrictionSiteCacheGeneration) return sites;
      // A synchronous fallback may have populated this key while WASM was
      // initializing. Both engines are required to be biologically identical;
      // retain the already-published array so every mounted surface keeps the
      // same object identity for this scan generation.
      const current = restrictionSiteCache.get(key);
      const published = current?.sequence === sequence && current.sites
        ? current.sites
        : sites;
      touchRestrictionSiteCacheEntry(key, { sequence, sites: published });
      return published;
    })
    .catch((error) => {
      if (
        generation === restrictionSiteCacheGeneration
        && restrictionSiteCache.get(key) === pending
      ) {
        restrictionSiteCache.delete(key);
      }
      throw error;
    });
  pending.promise = promise;
  touchRestrictionSiteCacheEntry(key, pending);
  return promise;
}

export function clearRestrictionSiteCache(): void {
  restrictionSiteCacheGeneration++;
  restrictionSiteCache.clear();
}

/** Test/diagnostic visibility without exposing mutable cache entries. */
export function restrictionSiteCacheSize(): number {
  return restrictionSiteCache.size;
}
