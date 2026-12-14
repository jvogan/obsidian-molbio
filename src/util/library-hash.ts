/**
 * library-hash.ts — perf helper.
 *
 * Compact dual 32-bit fingerprint for `customFeatures` arrays used by the
 * auto-annotate worker delta protocol. Lives in `util/` (no imports) so
 * test suites can pull it in without the worker-client bundle chain.
 *
 * Hash identity = fields that can change the scan/apply result returned from
 * the worker: name, sequence, type, color, description, partial-result policy,
 * and variant-search policy. `uuid` is omitted because it is only a settings-
 * row identity and is not applied to plasmids.
 */

export interface HashableLibraryEntry {
  name?: string;
  sequence?: string;
  type?: string;
  color?: string;
  description?: string;
  partial?: boolean;
  variantSearch?: boolean;
}

/**
 * Fingerprint a customFeatures-style array to a short stable string. Returns the
 * empty-string sentinel ("") for empty / null / undefined input — callers
 * treat that as "no hash" and always include the full payload.
 *
 * Canonical JSON keeps array boundaries and entry order unambiguous before
 * the compact fingerprint is computed.
 */
export function hashCustomFeaturesLibrary(features: readonly HashableLibraryEntry[] | null | undefined): string {
  if (!features || features.length === 0) return "";
  const canonical = JSON.stringify(features.map((feature) => [
    String(feature?.name ?? ""),
    String(feature?.sequence ?? ""),
    String(feature?.type ?? ""),
    String(feature?.color ?? ""),
    String(feature?.description ?? ""),
    feature?.partial === true,
    feature?.variantSearch !== false,
  ]));
  let djb2 = 5381;
  let fnv1a = 2166136261;
  for (let index = 0; index < canonical.length; index++) {
    const code = canonical.charCodeAt(index);
    djb2 = ((djb2 << 5) + djb2 + code) | 0;
    fnv1a ^= code;
    fnv1a = Math.imul(fnv1a, 16777619);
  }
  return `${(djb2 >>> 0).toString(36)}-${(fnv1a >>> 0).toString(36)}`;
}
