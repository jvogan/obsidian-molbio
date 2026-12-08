/**
 * smart-connections-bridge.ts — Defensive bridge to the Smart Connections
 * community plugin (https://github.com/brianpetro/obsidian-smart-connections).
 *
 * Wave scope:
 *   - Detect whether Smart Connections is installed AND its embedding index is
 *     ready, so the Connections Center can render a 6th "Semantic" lens that
 *     gracefully disappears when the plugin is missing.
 *   - Read-only API surface — we only ASK Smart Connections for similar notes;
 *     we never mutate its state.
 *
 * Hard constraints honoured:
 *   - Pure Obsidian app dependency. No imports from `smart-connections`,
 *     `obsidian-smart-env`, or any of its packages — the plugin may not be
 *     installed at runtime, and we ship without a hard dep.
 *   - All access is reflective via `app.plugins.plugins["smart-connections"]`
 *     and chained optional access (`?.`). Any property could be missing,
 *     reshape across versions, or throw at call-time; the bridge swallows
 *     everything and returns the safest fallback.
 *
 * API uncertainty
 * ───────────────
 * Smart Connections does NOT publish a documented stable API. The shape used
 * here was reverse-engineered from `src/main.js` + `src/utils/get_random_connection.js`
 * in the upstream repo (verified May 2026 via WebFetch on the brianpetro/obsidian-smart-connections
 * GitHub mirror):
 *
 *   const plugin = app.plugins.plugins["smart-connections"];   // Plugin instance
 *   const env    = plugin.env;                                  // SmartEnv (loaded async)
 *   const source = env.smart_sources.get(file_path);            // SmartSource | undefined
 *   if (source?.should_embed) {
 *     const results = await source.connections.get_results({ limit });
 *     // results: Array<{ item: { path: string, key?: string }, score?: number }>
 *   }
 *
 * Readiness contract: `env` is populated only after the plugin's onload +
 * `SmartEnv.wait_for({ loaded: true })` resolves. We do NOT wait — instead
 * `isReady()` reports whether the env is currently usable, and the modal
 * surfaces a "still indexing" state when not. If the plugin reshapes its
 * internals, every chained read is optional and try/caught so the worst case
 * is "0 results, no exception".
 *
 * Everything in this file is intentionally typed as `unknown` until the
 * narrowest possible point — TypeScript cannot guarantee the upstream shape,
 * so runtime guards do the work.
 */

import type { App, TFile } from "obsidian";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface SmartConnectionsResult {
  /** Vault-relative path to the related note. */
  path: string;
  /** Cosine-similarity-style score, typically 0..1. May be missing on legacy versions. */
  score: number;
  /** Optional basename, derived from `path` when not provided directly by SC. */
  basename?: string;
}

export interface SmartConnectionsBridge {
  /** True when the Smart Connections plugin is enabled in Obsidian. */
  isInstalled(): boolean;
  /**
   * True when the plugin is enabled AND its embedding index has been built
   * for at least the current vault session. Returns `false` when SC is still
   * indexing — callers can show a "indexing…" state and re-poll later.
   */
  isReady(): boolean;
  /**
   * Fetch top-K similar notes for `file`. Returns a stable, score-descending
   * array. Always resolves — never throws to the caller. When the plugin is
   * missing, busy, or returns garbage, this resolves to `[]`.
   */
  getSimilarNotes(
    file: TFile,
    options?: { limit?: number },
  ): Promise<SmartConnectionsResult[]>;
}

export interface SmartConnectionsBridgeOptions {
  /** Default cap when caller doesn't pass one. Mirrors SC's own default of 20. */
  defaultLimit?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Public factory
// ────────────────────────────────────────────────────────────────────────────

const SMART_CONNECTIONS_PLUGIN_ID = "smart-connections";

/**
 * Build a defensive bridge to the Smart Connections plugin. The returned object
 * is cheap to keep around — it caches the plugin lookup but re-validates env
 * readiness on every `isReady()` / `getSimilarNotes()` call, so a plugin that
 * loads after the bridge is constructed will start working as soon as it's
 * ready.
 */
export function makeSmartConnectionsBridge(
  app: App,
  options: SmartConnectionsBridgeOptions = {},
): SmartConnectionsBridge {
  const defaultLimit = clampLimit(options.defaultLimit ?? 20);

  // Cache the plugin handle. The Obsidian API guarantees `app.plugins.plugins`
  // is stable across the session — entries appear when enabled, disappear when
  // disabled. Re-reading on each call keeps us honest about the current state.
  const lookupPlugin = (): UnknownRecord | null => {
    try {
      const plugins = (app as unknown as AppWithPlugins).plugins?.plugins;
      if (!plugins || typeof plugins !== "object") return null;
      const plugin = (plugins as UnknownRecord)[SMART_CONNECTIONS_PLUGIN_ID];
      return isUnknownRecord(plugin) ? plugin : null;
    } catch {
      return null;
    }
  };

  const isInstalled = (): boolean => lookupPlugin() !== null;

  const isReady = (): boolean => {
    const plugin = lookupPlugin();
    if (!plugin) return false;
    try {
      const env = (plugin as UnknownRecord).env;
      if (!isUnknownRecord(env)) return false;
      const sources = env.smart_sources;
      // SmartCollection-shaped object exposes `.get(key)` once it's loaded.
      if (!sources || typeof (sources as UnknownRecord).get !== "function") {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const getSimilarNotes = async (
    file: TFile,
    callOptions?: { limit?: number },
  ): Promise<SmartConnectionsResult[]> => {
    const plugin = lookupPlugin();
    if (!plugin || !file?.path) return [];
    const limit = clampLimit(callOptions?.limit ?? defaultLimit);

    try {
      const env = (plugin as UnknownRecord).env;
      if (!isUnknownRecord(env)) return [];
      const sources = env.smart_sources as UnknownRecord | undefined;
      if (!sources || typeof sources.get !== "function") return [];

      // SmartSources keys notes by vault-relative path. SC's own random-pick
      // util uses exactly this shape — see the reverse-engineering note in
      // the file header.
      const source = (sources.get as (key: string) => unknown)(file.path);
      if (!isUnknownRecord(source)) return [];

      // `should_embed` is the canonical "this note has an embedding" flag.
      // Older SC versions may omit it; treat undefined as truthy so we still
      // try to fetch results rather than hard-failing.
      if (source.should_embed === false) return [];

      const connections = source.connections as UnknownRecord | undefined;
      if (!connections || typeof connections.get_results !== "function") {
        return [];
      }

      const raw = await (connections.get_results as (
        params: { limit: number },
      ) => Promise<unknown>)({ limit });
      return normalizeResults(raw, limit);
    } catch (err) {
      // Per the bridge contract, NEVER throw to the caller. A console warn is
      // sufficient — the modal will silently fall back to an empty list, and
      // the user can see the issue if they pop devtools.
      console.warn(
        "[molbio] smart-connections bridge: get_results failed",
        err,
      );
      return [];
    }
  };

  return { isInstalled, isReady, getSimilarNotes };
}

// ────────────────────────────────────────────────────────────────────────────
// Private helpers
// ────────────────────────────────────────────────────────────────────────────

type UnknownRecord = Record<string, unknown>;

interface AppWithPlugins {
  plugins?: {
    plugins?: Record<string, unknown>;
    enabledPlugins?: { has?: (id: string) => boolean };
  };
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object";
}

function clampLimit(value: number): number {
  if (!Number.isFinite(value)) return 20;
  if (value < 1) return 1;
  if (value > 100) return 100;
  return Math.floor(value);
}

/**
 * Normalize whatever shape SC returns into our flat `SmartConnectionsResult[]`.
 * Defensive against:
 *   - non-array returns (older builds returned objects in some edge cases)
 *   - missing `item` property
 *   - missing/invalid `score`
 *   - missing `path` (we drop these — without a path we can't navigate)
 *   - duplicate paths (we keep the highest score)
 */
function normalizeResults(
  raw: unknown,
  limit: number,
): SmartConnectionsResult[] {
  if (!Array.isArray(raw)) return [];
  const byPath = new Map<string, SmartConnectionsResult>();
  for (const entry of raw) {
    if (!isUnknownRecord(entry)) continue;
    const item = entry.item;
    let path: string | undefined;
    if (isUnknownRecord(item) && typeof item.path === "string") {
      path = item.path.trim();
    } else if (typeof entry.path === "string") {
      // Fallback: some SC code paths flatten `item.path` to the top level.
      path = entry.path.trim();
    }
    if (!path) continue;
    const scoreRaw = typeof entry.score === "number" ? entry.score : NaN;
    const score = Number.isFinite(scoreRaw) ? scoreRaw : 0;
    const basename = basenameFromPath(path);
    const existing = byPath.get(path);
    if (existing && existing.score >= score) continue;
    byPath.set(path, { path, score, basename });
  }
  // Score-descending, deterministic tiebreak by path so two equal-score
  // entries always render in the same order.
  const out = [...byPath.values()].sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.path.localeCompare(b.path);
  });
  return out.slice(0, limit);
}

function basenameFromPath(path: string): string {
  if (!path) return "";
  const segments = path.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? path;
  return last.replace(/\.[^.]+$/, "") || last;
}
