/**
 * primer-cache-utils.ts — pure helpers for the primer scan cache.
 *
 * No Obsidian imports — safe to import from test scripts directly.
 */

/**
 * Dual 32-bit string fingerprint for in-memory cache keys.
 *
 * A lone 32-bit hash is too small for biological sequences: distinct
 * sequences can collide after only a modest birthday search, and several
 * worker/precompute caches use the key as proof that a payload is unchanged.
 * Combining independent djb2 and FNV-1a accumulators keeps the key compact
 * while making accidental or practical collisions far less likely. This is
 * still a cache fingerprint, not a cryptographic integrity check.
 */
export function djb2Hash(s: string): string {
  let djb2 = 5381;
  let fnv1a = 2166136261;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    djb2 = ((djb2 << 5) + djb2 + code) | 0;
    fnv1a ^= code;
    fnv1a = Math.imul(fnv1a, 16777619);
  }
  return `${(djb2 >>> 0).toString(16)}-${(fnv1a >>> 0).toString(16)}`;
}

/** Length-tagged fingerprint for sequence-keyed caches. */
export function sequenceFingerprint(sequence: string): string {
  return `${sequence.length}:${djb2Hash(sequence)}`;
}

/** Cache key for the primer scan result. `libraryRevision` must include content identity. */
export function makePrimerCacheKey(seqHash: string, libraryRevision: string | number, filePath: string): string {
  return `${filePath}:${seqHash}:${libraryRevision}`;
}

/** Cache key for the parsed primer-library document. */
export function makePrimerLibraryParseCacheKey(contentHash: string, libraryMtime: number, filePath: string): string {
  return `${filePath}:${contentHash}:${libraryMtime}`;
}
