/**
 * index-health-snapshot.ts — pure snapshot helper for
 * the Index Health Panel.
 *
 * Why this file exists separately from `index-health-modal.ts`:
 * ────────────────────────────────────────────────────────────
 * The modal renders + polls; the snapshot helper is the data layer. By
 * splitting the two we get a pure function that can be unit-tested
 * without a DOM stub or the Modal class. A test can mock the three index
 * instances + the per-file cache and assert the shape of the produced
 * `HealthSnapshot`.
 *
 * The snapshot is also what the "Export as JSON" button copies to the
 * clipboard. That makes it a contract: any new field added here flows
 * straight to bug-report exports without further wiring.
 *
 * The helper reads counters live — it does NOT mutate any state. The modal
 * polls index metrics every 1s and supplies event-maintained vault totals.
 */
import type {
  IndexBaseMetrics,
  IndexBaseStateSnapshot,
} from "../index-base";
import type {
  MolBioGraphIndex,
  MolBioGraphIndexMetrics,
} from "../molbio-graph-index";
import type {
  ConflictsIndex,
  ConflictsIndexMetrics,
} from "../conflicts-index";
import type {
  SimilarityIndex,
  SimilarityIndexMetrics,
} from "../similarity-index";
import type { VaultFactsPerFileCache } from "../vault-facts-per-file-cache";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/**
 * Per-index slice of the snapshot. Common fields live at the top; the
 * `extras` bag carries subclass-specific metrics so the modal can render
 * the graph-only `deltaApplyCount`/`deltaFallbackCount`/etc. without
 * losing type-safety for the shared fields.
 */
export interface IndexMetricsSnapshot {
  /** Display name (mirrors `IndexBase.indexName`). */
  name: string;
  /** Single-word lifecycle classifier — see `IndexBaseState`. */
  state: IndexBaseStateSnapshot["state"];
  hasCache: boolean;
  buildInFlight: boolean;
  /** Shared metrics every index exposes. */
  base: Readonly<IndexBaseMetrics>;
  /** Subclass-specific fields. The modal pulls these by name when
   * rendering per-index detail rows. Never `undefined`; empty object on
   * indexes with no extras. */
  extras: Readonly<Record<string, number | string | null>>;
}

/** Per-file cache slice. Mirrors `VaultFactsPerFileCache.getMetrics()`
 * plus a derived hit-ratio. */
export interface PerFileCacheSnapshot {
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  /** Hit ratio in [0, 1]. 0 when there have been no lookups. */
  hitRatio: number;
}

/** Vault-level rollup. */
export interface VaultSnapshot {
  totalNotes: number;
  plasmidNotes: number;
  inventoryNotes: number;
  /**
   * Stock notes are a distinct kind from inventory
   * notes in the vault model (molbio-kind: "stock" vs "inventory"). They are
   * surfaced as a separate field so the inventory count stays accurate,
   * while the existing `inventoryNotes` field is kept for
   * back-compat with the JSON-export contract.
   */
  stockNotes: number;
}

type VaultNoteKind = "plasmid" | "inventory" | "stock" | null;

function vaultNoteKind(frontmatter: Record<string, unknown> | null | undefined): VaultNoteKind {
  const kind = String(frontmatter?.["molbio-kind"] ?? frontmatter?.type ?? "").toLowerCase();
  return kind === "plasmid" || kind === "inventory" || kind === "stock" ? kind : null;
}

/** Keeps the modal's vault totals current without walking the vault on each metrics tick. */
export class VaultHealthCounts<File extends { path: string }> {
  private kinds = new Map<string, VaultNoteKind>();
  private counts: VaultSnapshot = { totalNotes: 0, plasmidNotes: 0, inventoryNotes: 0, stockNotes: 0 };
  private readonly frontmatterFor: (file: File) => Record<string, unknown> | null | undefined;

  constructor(frontmatterFor: (file: File) => Record<string, unknown> | null | undefined) {
    this.frontmatterFor = frontmatterFor;
  }

  reconcile(files: readonly File[]): void {
    const next = new VaultHealthCounts(this.frontmatterFor);
    for (const file of files) next.update(file);
    this.kinds = next.kinds;
    this.counts = next.counts;
  }

  update(file: File): void {
    if (!file.path.toLowerCase().endsWith(".md")) return;
    const next = vaultNoteKind(this.frontmatterFor(file));
    const previous = this.kinds.get(file.path);
    if (previous === undefined && !this.kinds.has(file.path)) this.counts.totalNotes++;
    else this.adjust(previous ?? null, -1);
    this.kinds.set(file.path, next);
    this.adjust(next, 1);
  }

  remove(path: string): void {
    if (!this.kinds.has(path)) return;
    this.counts.totalNotes--;
    this.adjust(this.kinds.get(path) ?? null, -1);
    this.kinds.delete(path);
  }

  rename(file: File, oldPath: string): void {
    this.remove(oldPath);
    this.update(file);
  }

  snapshot(): VaultSnapshot {
    return { ...this.counts };
  }

  private adjust(kind: VaultNoteKind, delta: number): void {
    if (kind === "plasmid") this.counts.plasmidNotes += delta;
    else if (kind === "inventory") this.counts.inventoryNotes += delta;
    else if (kind === "stock") this.counts.stockNotes += delta;
  }
}

/** Top-level snapshot — the panel's full state at a point in time. */
export interface HealthSnapshot {
  /** Wall-clock at capture time (Unix ms). */
  capturedAt: number;
  /** Mirror of `Plugin.manifest` so bug-report exports include the
   * version that produced them. */
  manifest: { version: string };
  indexes: {
    graph: IndexMetricsSnapshot;
    conflicts: IndexMetricsSnapshot;
    similarity: IndexMetricsSnapshot;
  };
  perFileCache: PerFileCacheSnapshot;
  vault: VaultSnapshot;
}

/** Deps bag — the modal injects these so the helper has no global state. */
export interface HealthSnapshotDeps {
  graphIndex: MolBioGraphIndex;
  conflictsIndex: ConflictsIndex;
  similarityIndex: SimilarityIndex;
  /** Per-file cache (owned by `MolBioGraphIndex`). Null when the graph
   * index hasn't been initialized yet or after `unload()`. */
  perFileCache: VaultFactsPerFileCache | null;
  manifest: { version: string };
  /**
   * Vault-stats collector. The modal supplies a callback that returns
   * the four counts; the helper itself is platform-agnostic (it never
   * touches `app.vault`). Returns `null` when the vault is unreachable
   * so the panel can render "—".
   */
  collectVaultStats: () => VaultSnapshot | null;
}

export interface HealthGuidance {
  title: string;
  detail: string;
  needsAction: boolean;
}

/** A short diagnosis and one action for the first check that needs attention. */
export function indexHealthGuidance(snapshot: HealthSnapshot): HealthGuidance {
  const checks = [
    { label: "Note connections", snapshot: snapshot.indexes.graph },
    { label: "Conflicting note properties", snapshot: snapshot.indexes.conflicts },
    { label: "Similar notes", snapshot: snapshot.indexes.similarity },
  ];
  const failed = checks.find(({ snapshot: check }) => check.state === "error" || Boolean(check.base.lastBuildError));
  if (failed) return {
    title: `${failed.label} could not be checked.`,
    detail: "Select Rebuild all to retry. Open Details for the error.",
    needsAction: true,
  };
  const stale = checks.find(({ snapshot: check }) => check.state === "stale");
  if (stale) return {
    title: `${stale.label} may be out of date.`,
    detail: "Select Rebuild all to update the results.",
    needsAction: true,
  };
  if (checks.some(({ snapshot: check }) => check.state === "init" || check.state === "building")) return {
    title: "Checking your notes…",
    detail: "Results will appear when the checks finish.",
    needsAction: false,
  };
  const similarityEmpty = snapshot.vault.totalNotes > 0 && snapshot.indexes.similarity.state === "ready"
    && snapshot.indexes.similarity.extras.totalNotes === 0;
  const lastBuild = checks.map(({ snapshot: check }) => check.base.lastBuiltAt)
    .filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;
  const relative = formatRelativeTime(lastBuild, snapshot.capturedAt);
  return {
    title: `${snapshot.vault.totalNotes.toLocaleString()} notes checked; no problems found.`,
    detail: similarityEmpty
      ? "Similar notes search has no indexed notes."
      : relative ? `Last checked ${relative}.` : "Checks are up to date.",
    needsAction: false,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Public helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Capture a `HealthSnapshot` from the supplied dependencies. Pure
 * function — never mutates any input. Safe to call on a 1s poll.
 *
 * The helper inspects each index's `getMetrics()` (shared shape) and
 * `getStateSnapshot()` (lifecycle classifier), then projects the
 * subclass-specific fields into the `extras` bag. The graph index's
 * extras carry the incremental-delta counters:
 *
 *   - `deltaApplyCount`        — successful per-path delta applications
 *   - `deltaFallbackCount`     — delta attempts that fell back to a
 *                                full rebuild
 *   - `lastDeltaApplyMs`       — last delta wall-clock (ms)
 *   - `snapshotPathCount`      — per-path slices held in the snapshot
 *   - `incrementalRatioPct`    — derived: apply / (apply + fallback) ×
 *                                100, formatted as a percentage string.
 *                                Reads `0%` when both counters are 0.
 *
 * The conflicts index's extras carry the per-file cache hit/miss/size.
 * The similarity index's extras carry `totalNotes` + `totalPairs`.
 */
export function captureHealthSnapshot(
  deps: HealthSnapshotDeps,
): HealthSnapshot {
  const perFileMetrics = deps.perFileCache?.getMetrics();
  const perFileCache: PerFileCacheSnapshot = {
    entries: perFileMetrics?.size ?? 0,
    hits: perFileMetrics?.hitCount ?? 0,
    misses: perFileMetrics?.missCount ?? 0,
    evictions: perFileMetrics?.evictCount ?? 0,
    hitRatio: computeHitRatio(
      perFileMetrics?.hitCount ?? 0,
      perFileMetrics?.missCount ?? 0,
    ),
  };

  return {
    capturedAt: Date.now(),
    manifest: { version: deps.manifest.version },
    indexes: {
      graph: captureGraphSnapshot(deps.graphIndex),
      conflicts: captureConflictsSnapshot(deps.conflictsIndex),
      similarity: captureSimilaritySnapshot(deps.similarityIndex),
    },
    perFileCache,
    vault: deps.collectVaultStats() ?? {
      totalNotes: 0,
      plasmidNotes: 0,
      inventoryNotes: 0,
      stockNotes: 0,
    },
  };
}

/**
 * Compute the hit ratio as a number in [0, 1]. Returns 0 (not NaN) when
 * there have been no lookups — the panel renders that as "—" anyway,
 * but downstream JSON consumers prefer a finite number.
 */
export function computeHitRatio(hits: number, misses: number): number {
  const total = hits + misses;
  if (total <= 0) return 0;
  return hits / total;
}

/**
 * Format an ISO-8601 timestamp from `getMetrics()` as a friendly
 * relative string ("3s ago", "12m ago"). Returns the empty string when
 * the timestamp is null so callers can render "—".
 */
export function formatRelativeTime(
  iso: string | null,
  now: number = Date.now(),
): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const deltaMs = Math.max(0, now - t);
  if (deltaMs < 1000) return "just now";
  if (deltaMs < 60 * 1000) return `${Math.floor(deltaMs / 1000)}s ago`;
  if (deltaMs < 60 * 60 * 1000) return `${Math.floor(deltaMs / 60_000)}m ago`;
  if (deltaMs < 24 * 60 * 60 * 1000) {
    return `${Math.floor(deltaMs / 3_600_000)}h ago`;
  }
  return `${Math.floor(deltaMs / 86_400_000)}d ago`;
}

/**
 * Truncate `lastBuildError` for inline display in the panel. We keep
 * the first 240 chars + ellipsis; the full message stays in the JSON
 * export. 240 fits about two lines at the modal's max-width without
 * forcing the row to wrap unpredictably.
 */
export function truncateError(
  err: string | null,
  maxLen: number = 240,
): string {
  if (!err) return "";
  if (err.length <= maxLen) return err;
  return `${err.slice(0, maxLen - 1)}…`;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-index capture helpers
// ────────────────────────────────────────────────────────────────────────────

function captureGraphSnapshot(graph: MolBioGraphIndex): IndexMetricsSnapshot {
  const m = graph.getMetrics() as MolBioGraphIndexMetrics;
  const stateSnap = graph.getStateSnapshot();
  const apply = m.deltaApplyCount;
  const fallback = m.deltaFallbackCount;
  const total = apply + fallback;
  const incrementalRatioPct = total > 0
    ? `${((apply / total) * 100).toFixed(1)}%`
    : "—";
  return {
    name: "MolBioGraphIndex",
    state: stateSnap.state,
    hasCache: stateSnap.hasCache,
    buildInFlight: stateSnap.buildInFlight,
    base: stripMetrics(m),
    extras: {
      deltaApplyCount: apply,
      deltaFallbackCount: fallback,
      perFileCacheHits: m.perFileCacheHits,
      perFileCacheMisses: m.perFileCacheMisses,
      perFileCacheSize: m.perFileCacheSize,
      snapshotPathCount: m.snapshotPathCount,
      lastDeltaApplyMs: m.lastDeltaApplyMs,
      incrementalRatioPct,
    },
  };
}

function captureConflictsSnapshot(
  conflicts: ConflictsIndex,
): IndexMetricsSnapshot {
  const m = conflicts.getMetrics() as ConflictsIndexMetrics;
  const stateSnap = conflicts.getStateSnapshot();
  return {
    name: "ConflictsIndex",
    state: stateSnap.state,
    hasCache: stateSnap.hasCache,
    buildInFlight: stateSnap.buildInFlight,
    base: stripMetrics(m),
    extras: {
      perFileCacheHits: m.perFileCacheHits,
      perFileCacheMisses: m.perFileCacheMisses,
      perFileCacheSize: m.perFileCacheSize,
    },
  };
}

function captureSimilaritySnapshot(
  similarity: SimilarityIndex,
): IndexMetricsSnapshot {
  const m = similarity.getMetrics() as SimilarityIndexMetrics;
  const stateSnap = similarity.getStateSnapshot();
  return {
    name: "SimilarityIndex",
    state: stateSnap.state,
    hasCache: stateSnap.hasCache,
    buildInFlight: stateSnap.buildInFlight,
    base: stripMetrics(m),
    extras: {
      totalNotes: m.totalNotes,
      totalPairs: m.totalPairs,
    },
  };
}

/** Strip a subclass metrics object down to the base shape. Cheap shallow
 * copy — the snapshot is JSON-serialized for clipboard export. */
function stripMetrics(m: IndexBaseMetrics): Readonly<IndexBaseMetrics> {
  return {
    rebuildCount: m.rebuildCount,
    hitCount: m.hitCount,
    concurrentWaiterCount: m.concurrentWaiterCount,
    lastBuildMs: m.lastBuildMs,
    lastBuiltAt: m.lastBuiltAt,
    lastInvalidatedAt: m.lastInvalidatedAt,
    lastBuildError: m.lastBuildError,
    buildTokenBumps: m.buildTokenBumps,
    staleSkipCount: m.staleSkipCount,
    deltaApplyCount: m.deltaApplyCount,
    deltaFallbackCount: m.deltaFallbackCount,
  };
}
