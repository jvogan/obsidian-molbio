/**
 * Local counts for "did the user open this modal
 * from the Visualize hub, or from the standalone palette command?"
 *
 * The goal is the smallest possible signal about which entry point is used.
 * Counts stay in local storage and this module sends nothing. Each count
 * uses the modal's existing command ID and a {hub, palette} pair.
 *
 * Counts persist across plugin reloads via `localStorage`. Volatile
 * fallback when no storage is present (test rigs, headless harnesses).
 *
 * Usage:
 *
 *     import { recordModalOpen } from "../usage-counts";
 *     recordModalOpen("open-construct-deps", "palette", this.app);
 *
 * To inspect counts during development:
 *
 *     window.__molbioUsage = getUsageCounts();
 *
 * Multi-vault isolation: when an `App` reference is passed, the
 * storage key is suffixed with the active vault's appId so two vaults
 * open simultaneously never overwrite each other's counts. Callers
 * without an `app` (legacy + the in-process test rig) keep using the
 * bare key so existing fixtures continue to work.
 *
 * The COUNTS map is seeded lazily on the FIRST `recordModalOpen()` call
 * that supplies an `app`, using the per-vault-namespaced key, rather than at
 * import time: `app://obsidian.md` localStorage is shared across vault
 * windows, so a cold-start read of the BARE `molbio-usage-counts` key would
 * inherit stale bare-key data (including from earlier installs or any caller
 * that forgot to pass `app`). Any lingering bare-key payload is migrated into the namespaced bucket
 * for the active vault, then deleted. Subsequent vaults that open with
 * no migration source therefore start clean instead of inheriting Vault
 * A's counts.
 */

import type { App } from "obsidian";

export type ModalSource = "hub" | "palette";

type UsageCounts = Record<string, { hub: number; palette: number }>;

const STORAGE_KEY = "molbio-usage-counts";

// Live counters. Mutated in place by `recordModalOpen`. Seeded by
// `ensureLoaded(app)` on the first vault-bound call (or by the legacy
// bare-key path used by no-app callers + the in-process test harness).
// A command id is data, not an object property name. A null-prototype map
// keeps persisted or third-party ids such as `__proto__` from mutating
// Object.prototype during hydration or incrementing.
const COUNTS: UsageCounts = Object.create(null) as UsageCounts;

/**
 * Tracks which storage key has already been hydrated into `COUNTS`.
 * `null` = not yet loaded (cold start), string = the key we hydrated
 * from. We re-load when the active app changes (e.g. tests that switch
 * vaults in-process) — production renderers are 1:1 with vaults so this
 * only fires once per process there.
 */
let loadedFromKey: string | null = null;

// Older Obsidian builds may not expose appId. Keep the persisted key stable
// for one legacy App while assigning distinct in-process tokens to two
// same-named App objects. A vault root hash is preferred when available and
// does not leak the machine-local path into localStorage.
const fallbackIds = new WeakMap<object, string>();
// Keep only the name marker, not a strong reference to the App. This module
// singleton must not retain torn-down Apps just to preserve a legacy key.
const seenFallbackNames = new Set<string>();
let fallbackSequence = 0;

/**
 * Resolve the per-vault storage key, falling back to the bare key when
 * no `App` is available (legacy callers, test rigs). When two vaults
 * are open at once, each gets an isolated bucket keyed by its appId.
 *
 * Inlined (instead of importing from `./util/vault-namespace`) so the
 * single-file esbuild compile used by `test-usage-counts.mjs` keeps
 * working — that harness compiles this module with `bundle: false` and
 * cannot resolve sibling-folder imports at the temp output path.
 */
function resolveStorageKey(app?: App): string {
  if (!app) return STORAGE_KEY;
  const appObject = app as unknown as object;
  const explicit = (app as unknown as { appId?: unknown }).appId;
  let id = typeof explicit === "string" && explicit.trim() ? explicit.trim() : "";
  if (!id) {
    const adapter = (app.vault as unknown as {
      adapter?: { basePath?: string; getBasePath?: () => string };
    }).adapter;
    const basePath = typeof adapter?.basePath === "string"
      ? adapter.basePath
      : typeof adapter?.getBasePath === "function"
        ? adapter.getBasePath()
        : "";
    if (basePath.trim()) {
      id = `root:${stableHash(basePath.replace(/\\/g, "/"))}`;
    } else {
      id = fallbackIds.get(appObject) ?? "";
      if (!id) {
        const name = app.vault.getName();
        id = seenFallbackNames.has(name)
          ? `name:${name}::instance-${++fallbackSequence}`
          : `name:${name}`;
        seenFallbackNames.add(name);
        fallbackIds.set(appObject, id);
      }
    }
  }
  return `${STORAGE_KEY}::${id}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function recordModalOpen(commandId: string, source: ModalSource, app?: App): void {
  if (!commandId) return;
  ensureLoaded(app);
  if (!COUNTS[commandId]) COUNTS[commandId] = { hub: 0, palette: 0 };
  COUNTS[commandId][source] += 1;
  persistToStorage(app);
}

export function getUsageCounts(app?: App): Readonly<UsageCounts> {
  // An app-aware getter hydrates the requested vault bucket. A legacy
  // no-app getter reads the already-active bucket when one exists; it must
  // not switch a live vault back to the shared bare key and erase the view
  // just because a debug caller omitted the optional argument.
  if (app || loadedFromKey === null) ensureLoaded(app);
  return COUNTS;
}

/**
 * Reset counters in-memory AND clear persisted state. Test-only — keep
 * out of production code paths. Exposed so the test harness can reason
 * about the recorded counts without state leaking between cases.
 */
export function resetUsageCounts(app?: App): void {
  // Capture the active bucket before clearing the marker.  A legacy no-app
  // reset may be invoked after an app-aware caller has selected a vault; in
  // that case removing the bare key would leave the active vault's persisted
  // counts intact and make them reappear on the next getter/load.
  const keyToClear = app ? resolveStorageKey(app) : loadedFromKey ?? STORAGE_KEY;
  for (const key of Object.keys(COUNTS)) delete COUNTS[key];
  loadedFromKey = null;
  try {
    const storage = resolveStorage();
    storage?.removeItem(keyToClear);
  } catch {
    // ignore; reset is best-effort
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Persistence (in-process localStorage, no settings.json coupling)
// ────────────────────────────────────────────────────────────────────────────

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function resolveStorage(): StorageLike | null {
  // Tests inject `globalThis.__molbioUsageStorage` so the in-memory shim
  // can stand in for localStorage. Production reads window.localStorage.
  const injected = (globalThis as { __molbioUsageStorage?: StorageLike }).__molbioUsageStorage;
  if (injected) return injected;
  try {
    return typeof window !== "undefined" && window.localStorage
      ? (window.localStorage as StorageLike)
      : null;
  } catch {
    return null;
  }
}

/**
 * Seed `COUNTS` from storage exactly
 * once per active vault. When called with an `app`, we hydrate from the
 * per-vault namespaced key — and on first run consume the legacy
 * bare-key payload (if any) so that:
 *
 *   1. Vault A inherits its previously-recorded counts only on Vault
 *      A's own bucket — never Vault B's.
 *   2. Any stranded bare-key data from an earlier install is migrated
 *      into the first-loading vault's bucket and then deleted, so the
 *      next vault to open won't inherit it.
 *
 * When called with no `app`, we hydrate from the bare key (legacy
 * back-compat path used by the in-process test harness via
 * `recordModalOpen(id, source)` with no third arg).
 */
function ensureLoaded(app: App | undefined): void {
  const key = app ? resolveStorageKey(app) : loadedFromKey ?? STORAGE_KEY;
  if (loadedFromKey === key) return;
  // Clear any prior in-memory state (e.g. hydrated from a
  // different vault's key — happens in test rigs that exercise two
  // FakeApp instances in one process).
  for (const k of Object.keys(COUNTS)) delete COUNTS[k];
  const storage = resolveStorage();
  if (!storage) {
    loadedFromKey = key;
    return;
  }
  // Vault-bound load: drain the legacy bare key into the active vault's
  // bucket on first migration, then delete it so no future vault
  // inherits stale data. We only do this when `app` is supplied — the
  // no-app legacy path keeps reading + writing the bare key for
  // backwards compat with the existing test harness.
  if (app && key !== STORAGE_KEY) {
    try {
      const legacyRaw = storage.getItem(STORAGE_KEY);
      const namespacedRaw = storage.getItem(key);
      if (legacyRaw && !namespacedRaw) {
        // First active vault to load inherits the legacy bare
        // bucket exactly once. Subsequent vaults find no bare key
        // (deleted below) and start clean.
        storage.setItem(key, legacyRaw);
      }
      if (legacyRaw) {
        try { storage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      }
    } catch {
      // Migration failure is non-fatal; the in-memory counters still
      // work for this session.
    }
  }
  hydrateInto(COUNTS, storage, key);
  loadedFromKey = key;
}

function hydrateInto(target: UsageCounts, storage: StorageLike, key: string): void {
  try {
    const raw = storage.getItem(key);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    for (const [k, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as { hub?: unknown; palette?: unknown };
      const hub = typeof v.hub === "number" && Number.isFinite(v.hub) && v.hub >= 0 ? v.hub : 0;
      const palette =
        typeof v.palette === "number" && Number.isFinite(v.palette) && v.palette >= 0 ? v.palette : 0;
      if (hub === 0 && palette === 0) continue;
      target[k] = { hub, palette };
    }
  } catch {
    // Storage corrupt / inaccessible — treat as empty and let new opens
    // overwrite. We deliberately do not clear the key here so a temporary
    // QuotaExceeded does not silently destroy the analytics window.
  }
}

function persistToStorage(app?: App): void {
  try {
    const storage = resolveStorage();
    const key = app ? resolveStorageKey(app) : loadedFromKey ?? STORAGE_KEY;
    storage?.setItem(key, JSON.stringify(COUNTS));
  } catch {
    // Storage unavailable / quota exceeded — in-memory counts still work
    // for the current session. Swallow so callers see no side effects.
  }
}
