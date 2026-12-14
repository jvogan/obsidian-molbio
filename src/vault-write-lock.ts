/**
 * Shared in-process vault path locks.
 *
 * Obsidian's vault APIs do not make a check-then-create sequence atomic.  The
 * queue is keyed by the vault object (not a process-global path string), so
 * two bridge/operation callers that share a vault can coordinate without
 * accidentally serializing unrelated vaults.  File and folder keys share the
 * same namespace; callers should use `vaultPathLockKey` for both.
 */

export interface VaultPathLockLease {
  release(): void;
}

/** Non-enumerable identity bridge used by guarded operation proxies. */
export const VAULT_PATH_LOCK_TARGET = Symbol.for("obsidian-molbio.vault-path-lock-target");

const vaultLockQueues = new WeakMap<object, Map<string, Promise<void>>>();

export function vaultPathLockIdentity(vault: object): object {
  const target = (vault as Record<PropertyKey, unknown>)[VAULT_PATH_LOCK_TARGET];
  return target && typeof target === "object" ? target : vault;
}

export function vaultPathLockKey(path: string): string {
  // Obsidian vaults commonly sit on case-insensitive filesystems, and macOS
  // may expose canonically equivalent Unicode spellings for the same node.
  // Serialize those portable aliases under one key even when a test or Linux
  // host would otherwise treat the strings as distinct. Distinct files on a
  // case-sensitive vault are only conservatively serialized, never merged.
  const portablePath = path
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .normalize("NFC")
    .toLowerCase();
  return `node:${portablePath}`;
}

export async function acquireVaultPathLocks(
  vault: object,
  rawKeys: readonly string[],
): Promise<VaultPathLockLease> {
  const keys = [...new Set(rawKeys.filter((key) => key.length > 0))].sort();
  if (keys.length === 0) return { release() {} };

  const identity = vaultPathLockIdentity(vault);
  let queue = vaultLockQueues.get(identity);
  if (!queue) {
    queue = new Map<string, Promise<void>>();
    vaultLockQueues.set(identity, queue);
  }

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const entries: { key: string; tail: Promise<void>; wait: Promise<void> }[] = [];
  for (const key of keys) {
    const wait = queue.get(key) ?? Promise.resolve();
    const tail = wait.then(() => gate);
    queue.set(key, tail);
    entries.push({ key, tail, wait });
  }

  await Promise.all(entries.map((entry) => entry.wait));
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      for (const entry of entries) {
        if (queue?.get(entry.key) === entry.tail) queue.delete(entry.key);
      }
      if (queue && queue.size === 0 && vaultLockQueues.get(identity) === queue) {
        vaultLockQueues.delete(identity);
      }
      releaseGate();
    },
  };
}

export async function withVaultPathLocks<T>(
  vault: object,
  keys: readonly string[],
  operation: () => Promise<T>,
): Promise<T> {
  const lease = await acquireVaultPathLocks(vault, keys);
  try {
    return await operation();
  } finally {
    lease.release();
  }
}
