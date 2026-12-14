import type { App } from "obsidian";

/**
 * Stable per-vault identifier. Obsidian exposes app.appId since 1.4 (a hash
 * of the vault path). Older builds may expose the adapter's base path; hash
 * that rather than leaking a local path into storage. As a final fallback,
 * retain an object-identity token so two same-named App objects cannot share
 * runtime state. The first legacy instance keeps the historical
 * `name:<vault>` spelling for persisted-key compatibility.
 */
const fallbackIds = new WeakMap<object, string>();
// Keep only the name marker, not a strong reference to the App. A module
// singleton must not retain every torn-down App merely to preserve the first
// legacy namespace spelling.
const seenFallbackNames = new Set<string>();
let fallbackSequence = 0;

export function vaultId(app: App): string {
  const appObject = app as unknown as object;
  const explicit = (app as unknown as { appId?: unknown }).appId;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const adapter = (app.vault as unknown as {
    adapter?: { basePath?: string; getBasePath?: () => string };
  }).adapter;
  const basePath = typeof adapter?.basePath === "string"
    ? adapter.basePath
    : typeof adapter?.getBasePath === "function"
      ? adapter.getBasePath()
      : "";
  if (basePath.trim()) return `root:${stableHash(basePath.replace(/\\/g, "/"))}`;
  const existing = fallbackIds.get(appObject);
  if (existing) return existing;
  const name = app.vault.getName();
  const id = seenFallbackNames.has(name)
    ? `name:${name}::instance-${++fallbackSequence}`
    : `name:${name}`;
  seenFallbackNames.add(name);
  fallbackIds.set(appObject, id);
  return id;
}

/**
 * Build a per-vault localStorage key from a stable base key. Two vaults
 * with the same Obsidian appId will share state (intentional, e.g. same
 * vault opened in 2 windows) — different ids get isolated buckets.
 */
export function vaultLocalStorageKey(app: App, baseKey: string): string {
  return `${baseKey}::${vaultId(app)}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
