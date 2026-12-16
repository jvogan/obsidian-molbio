/** Resolve note references against an incrementally maintained set of vault paths. */

/** Vault path on success, or the literal "unresolved" or "ambiguous". */
export type VaultPathResolution = string;

export type VaultPathIdentityLookup = (reference: string) => readonly string[];

export interface VaultPathResolver {
  resolve(reference: string): VaultPathResolution;
  /** Candidate note paths for retaining resolvable or ambiguous nodes in a view. */
  candidates(reference: string): readonly string[];
  /** Add one vault-relative path to the resolver. Existing paths are left in place. */
  addPath(path: string): void;
  /** Remove one vault-relative path from the resolver. */
  removePath(path: string): void;
  /** Re-key a note without rebuilding the resolver. */
  renamePath(oldPath: string, newPath: string): void;
  /** Ambiguous bare basenames, used by view diagnostics. */
  collisions(): { key: string; paths: string[] }[];
}

/** Build a pure incremental resolver over vault-relative paths. Root notes count as candidates. */
export function buildVaultPathResolver(
  paths: readonly string[],
  identityLookup?: VaultPathIdentityLookup,
): VaultPathResolver {
  const pathsByExactKey = new Map<string, Map<string, string>>();
  const basenamePaths = new Map<string, Set<string>>();
  const collisionsByKey = new Map<string, { key: string; paths: string[] }>();
  const exactKeysByPath = new Map<string, string[]>();
  let collisionListCache: { key: string; paths: string[] }[] | null = null;

  const refreshCollision = (key: string): void => {
    const candidates = basenamePaths.get(key);
    if (!candidates || candidates.size <= 1) {
      if (collisionsByKey.delete(key)) collisionListCache = null;
      return;
    }
    collisionsByKey.set(key, {
      key,
      paths: [...candidates].sort((a, b) => a.localeCompare(b)),
    });
    collisionListCache = null;
  };

  const addPath = (rawPath: string): void => {
    const path = normalizeVaultPath(rawPath);
    if (!path || exactKeysByPath.has(path)) return;
    const exactKeys = [path];
    if (/\.md$/i.test(path)) exactKeys.push(path.slice(0, -3));
    for (const key of exactKeys) {
      const candidates = pathsByExactKey.get(key) ?? new Map<string, string>();
      candidates.set(path, path);
      pathsByExactKey.set(key, candidates);
    }
    exactKeysByPath.set(path, exactKeys);

    const basename = basenameKey(path);
    if (!basename) return;
    const candidates = basenamePaths.get(basename) ?? new Set<string>();
    candidates.add(path);
    basenamePaths.set(basename, candidates);
    refreshCollision(basename);
  };

  const removePath = (rawPath: string): void => {
    const path = normalizeVaultPath(rawPath);
    const exactKeys = exactKeysByPath.get(path);
    if (!exactKeys) return;
    exactKeysByPath.delete(path);
    for (const key of exactKeys) {
      const candidates = pathsByExactKey.get(key);
      candidates?.delete(path);
      if (candidates?.size === 0) pathsByExactKey.delete(key);
    }
    const basename = basenameKey(path);
    const candidates = basenamePaths.get(basename);
    candidates?.delete(path);
    if (candidates?.size === 0) basenamePaths.delete(basename);
    refreshCollision(basename);
  };

  for (const path of paths) addPath(path);

  const resolve = (reference: string): VaultPathResolution => {
    const cleaned = cleanVaultPathReference(reference);
    if (!cleaned) return "unresolved";

    const qualified = cleaned.includes("/");
    const explicitMarkdownPath = /\.md$/i.test(cleaned);
    if (qualified || explicitMarkdownPath) {
      const exact = lastExactPath(cleaned);
      if (exact) return exact;
    }

    if (qualified) return "unresolved";
    const candidates = new Set(basenamePaths.get(basenameKey(cleaned)) ?? []);
    if (candidates.size === 1) return candidates.values().next().value ?? "unresolved";
    if (candidates.size > 1) return "ambiguous";
    const identities = identityCandidates(identityLookup, cleaned, pathsByExactKey);
    if (identities.length === 1) return identities[0];
    if (identities.length > 1) return "ambiguous";
    return "unresolved";
  };

  return {
    resolve,
    candidates(reference: string): readonly string[] {
      const resolution = resolve(reference);
      if (resolution === "unresolved") return [];
      if (resolution !== "ambiguous") return [resolution];
      const cleaned = cleanVaultPathReference(reference);
      if (!cleaned) return [];
      if (cleaned.includes("/")) return [];
      const candidates = new Set(basenamePaths.get(basenameKey(cleaned)) ?? []);
      if (candidates.size > 0) return [...candidates].sort((a, b) => a.localeCompare(b));
      return identityCandidates(identityLookup, cleaned, pathsByExactKey);
    },
    addPath,
    removePath,
    renamePath(oldPath: string, newPath: string): void {
      removePath(oldPath);
      addPath(newPath);
    },
    collisions(): { key: string; paths: string[] }[] {
      collisionListCache ??= [...collisionsByKey.values()].sort((a, b) => a.key.localeCompare(b.key));
      return collisionListCache.map(({ key, paths }) => ({ key, paths: [...paths] }));
    },
  };

  function lastExactPath(key: string): string | undefined {
    const candidates = pathsByExactKey.get(key);
    return candidates ? [...candidates.values()].at(-1) : undefined;
  }
}

function identityCandidates(
  lookup: VaultPathIdentityLookup | undefined,
  reference: string,
  pathsByExactKey: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string[] {
  if (!lookup) return [];
  const seen = new Set<string>();
  for (const path of lookup(reference)) {
    const normalized = normalizeVaultPath(path);
    const candidate = pathsByExactKey.get(normalized)?.get(normalized);
    if (candidate) seen.add(candidate);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** Remove Obsidian link syntax while retaining any folder qualification. */
export function cleanVaultPathReference(reference: string): string {
  return (reference ?? "")
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|", 1)[0]
    .split("#", 1)[0]
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/");
}

/** Canonical missing-note key used to preserve an unresolved reference visibly. */
export function unresolvedVaultPath(reference: string): string {
  const cleaned = cleanVaultPathReference(reference);
  if (!cleaned) return "";
  return /\.md$/i.test(cleaned) ? cleaned : `${cleaned}.md`;
}

export function normalizeVaultPath(path: string): string {
  return (path ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/");
}

function basenameKey(path: string): string {
  const basename = path.split("/").filter(Boolean).pop() ?? path;
  return basename.replace(/\.md$/i, "").toLowerCase();
}
