import { readCloningNoteMetadata } from "./cloning-note-metadata";
/**
 * vault-facts-per-file-cache.ts — per-path extract cache.
 *
 * Why this exists
 * ───────────────
 * Without it, every `MolBioGraphIndex` invalidation would trigger a full
 * `collectVaultFacts(app)` pass: every collector walks `app.vault.getFiles()`,
 * and three of the four collectors call `app.vault.cachedRead(file)` for the
 * markdown body (lineage prose `Derived from [[…]]` scan, construct-deps
 * prose enrichment, etc.) plus `app.metadataCache.getFileCache(file)?.frontmatter`
 * projection. On a real research vault (5,000+ notes) the repeated full-vault
 * reads add up — even when only a single file was edited.
 *
 * This cache sits between the four collectors and the Obsidian app:
 *
 *   - Each entry caches one file's contribution: a snapshot of its
 *     frontmatter parsed from a captured source read, plus optionally its
 *     body content.
 *   - `getOrExtract(app, file, { includeContent })` consults the cache
 *     before re-reading + re-parsing. On hit, bumps `hitCount`; on miss,
 *     reads from Obsidian, stores, and bumps `missCount`.
 *   - `evict(path)` drops one entry (called by the index from its
 *     vault-event listeners).
 *   - `clear()` drops all entries (called on unload + app reset).
 *
 * Critical correctness invariant
 * ──────────────────────────────
 * The cache does NOT use mtime. It is invalidated purely by `evict(path)`
 * calls from the index. Therefore EVERY code path that mutates a file must
 * also invalidate the index for that path. In practice this is automatic:
 * the index listens to `vault.on('modify' | 'create' | 'delete' | 'rename')`
 * and calls `invalidate(path)` → `evict(path)` for every markdown file event.
 *
 * If a future code path were to mutate a file via a backdoor that bypasses
 * vault events (filesystem-level write that Obsidian doesn't observe), the
 * cache would serve stale data. Today no such path exists.
 *
 * Backwards compatibility
 * ───────────────────────
 * The cache is OPTIONAL on `collectVaultFacts(app, cache?)`. Callers that
 * omit it (test rigs, one-shot agent invocations) get the original
 * read-every-file behavior.
 */

import { type App, TFile } from "obsidian";
import { parseSourceFrontmatter } from "./util/source-frontmatter";

export interface CachedFileExtract {
  /** Snapshot of the file's frontmatter at extract time. Null if no
   *  frontmatter was present. */
  frontmatter: Record<string, unknown> | null;
  /** Full body content (post-frontmatter raw text, exactly what
   *  `app.vault.cachedRead(file)` returned). Populated only when a
   *  collector requested it via `getOrExtract(path, { includeContent: true })`.
   *  `undefined` means "we have not yet been asked for the body of this
   *  file" — a subsequent `includeContent: true` request will miss and
   *  fetch + store. */
  content: string | undefined;
  /** Pre-computed lineage parents for this file, populated lazily by
   *  `getOrExtractLineageParents`. The lineage walker uses this to
   *  skip body reads when the frontmatter alone resolves parents — see
   *  graph-rag-lite.ts::buildLineage. `undefined` means "not yet computed"
   *  (the lineage walker hasn't visited this file); an empty array means
   *  "the walker checked and the file has no parents." */
  lineageParents?: readonly string[];
}

export interface PerFileCacheGetOptions {
  /** When true, the body of the file is read + stored if not already
   *  cached. When false / omitted, the source is still read once so
   *  correctness-sensitive frontmatter comes from the same bytes, but the
   *  body is not retained; if the entry has frontmatter but no body, that
   *  still counts as a hit. */
  includeContent?: boolean;
}

interface PendingFileExtract {
  epoch: number;
  generation: number;
  promise: Promise<CachedFileExtract>;
}

export interface PerFileCacheMetrics {
  /** Cumulative number of cache hits across the lifetime of this instance. */
  hitCount: number;
  /** Cumulative number of cache misses (cold lookups or invalidation
   *  follow-ups) that triggered a real Obsidian read. */
  missCount: number;
  /** Cumulative number of explicit `evict(path)` calls. */
  evictCount: number;
  /** Current number of cached entries. */
  size: number;
}

export class VaultFactsPerFileCache {
  private readonly entries = new Map<string, CachedFileExtract>();
  /** Share concurrent misses for one source revision, including sidecars
   * reached both from their owner and from the full vault file list. */
  private readonly pendingReads = new Map<string, PendingFileExtract>();
  /** Per-path invalidation tokens prevent an async read started before an
   *  evict from repopulating the cache after the vault event. */
  private readonly pathGenerations = new Map<string, number>();
  /** `clear()` must also invalidate pending reads for paths with generation
   *  zero, so it owns a separate whole-cache epoch. */
  private cacheEpoch = 0;
  private hitCount = 0;
  private missCount = 0;
  private evictCount = 0;

  /** Seed the graph cache from the shared index without another vault read. */
  primeSource(file: TFile, source: string): void {
    const path = file.path;
    if (this.pendingReads.has(path)) return;
    const cached = this.entries.get(path);
    if (cached?.content !== undefined) return;
    this.entries.set(path, {
      ...cached,
      frontmatter: cloningSourceMetadata(source),
      content: source,
    });
  }

  /**
   * Return the cached extract for `file.path`, or extract + cache it on
   * miss. The `opts.includeContent` flag controls whether the body of the
   * file is required: when true, an entry with a missing body counts as a
   * miss (we go read it). When false / omitted, an entry with frontmatter
   * but no body still counts as a hit — handy for collectors that only
   * need frontmatter (notebook graph candidate detection, provenance
   * sidecar projection).
   */
  async getOrExtract(
    app: App,
    file: TFile,
    opts: PerFileCacheGetOptions = {},
  ): Promise<CachedFileExtract> {
    const path = file.path;
    const includeContent = opts.includeContent === true;
    const epoch = this.cacheEpoch;
    const generation = this.pathGenerations.get(path) ?? 0;
    const pending = this.pendingReads.get(path);
    if (pending && pending.epoch === epoch && pending.generation === generation) {
      const result = await pending.promise;
      if (!this.isCurrent(path, epoch, generation)) {
        return this.getOrExtract(app, file, opts);
      }
      const current = this.entries.get(path) ?? result;
      if (!includeContent || current.content !== undefined) {
        this.hitCount += 1;
        return current;
      }
      // A concurrent frontmatter-only request finished first. Upgrade its
      // entry after that request leaves the in-flight map.
      return this.getOrExtract(app, file, opts);
    }

    const promise = this.extractUnshared(app, file, includeContent);
    const pendingEntry = { epoch, generation, promise };
    this.pendingReads.set(path, pendingEntry);
    try {
      return await promise;
    } finally {
      if (this.pendingReads.get(path) === pendingEntry) this.pendingReads.delete(path);
    }
  }

  private async extractUnshared(
    app: App,
    file: TFile,
    includeContent: boolean,
  ): Promise<CachedFileExtract> {
    const path = file.path;
    // A continuously-changing file should fail this extraction rather than
    // hang forever or return a value known to be stale. Normal vault events
    // converge in one retry; the cap is only a hostile/sync-storm guard.
    for (let attempt = 0; attempt < 8; attempt++) {
      const epoch = this.cacheEpoch;
      const generation = this.pathGenerations.get(path) ?? 0;
      const cached = this.entries.get(path);
      if (cached) {
        if (!includeContent || cached.content !== undefined) {
          this.hitCount += 1;
          return cached;
        }
        // Partial hit: frontmatter cached but body wasn't read yet, and
        // this caller wants the body. Fetch + upgrade the entry. Counts
        // as a miss because we still hit the disk.
        let content: string | undefined;
        let sourceRead = false;
        try {
          content = await app.vault.cachedRead(file);
          sourceRead = true;
        } catch {
          content = undefined;
        }
        if (!this.isCurrent(path, epoch, generation) || this.entries.get(path) !== cached) {
          continue;
        }
        // Preserve lineageParents and future memoized fields on upgrade.
        const upgraded: CachedFileExtract = {
          ...cached,
          // A successful source read is authoritative, including when the
          // source has no frontmatter. Never retain metadataCache data after
          // observing the current file bytes.
          frontmatter: sourceRead
            ? cloningSourceMetadata(content ?? "")
            : cached.frontmatter,
          content,
        };
        this.entries.set(path, upgraded);
        this.missCount += 1;
        return upgraded;
      }

      // Cold miss: read one source snapshot and derive correctness-sensitive
      // frontmatter from those exact bytes. The metadata cache is only a
      // fallback when Obsidian cannot provide the source at all; it may lag a
      // vault event and must never override a successful source read.
      let source: string | undefined;
      let sourceRead = false;
      try {
        source = await app.vault.cachedRead(file);
        sourceRead = true;
      } catch {
        source = undefined;
      }
      if (!this.isCurrent(path, epoch, generation)) continue;
      const fm = sourceRead
        ? cloningSourceMetadata(source ?? "")
        : ((app.metadataCache.getFileCache(file)?.frontmatter ?? null) as
            | Record<string, unknown>
            | null);
      const content = includeContent && sourceRead ? source : undefined;
      const entry: CachedFileExtract = { frontmatter: fm, content };
      // A same-generation concurrent reader may have committed first. Prefer
      // that complete entry; otherwise merge our body into its metadata memo.
      const concurrent = this.entries.get(path);
      if (concurrent) {
        if (!includeContent || concurrent.content !== undefined) {
          this.hitCount += 1;
          return concurrent;
        }
        const merged: CachedFileExtract = {
          ...concurrent,
          frontmatter: sourceRead ? fm : concurrent.frontmatter,
          content,
        };
        this.entries.set(path, merged);
        this.missCount += 1;
        return merged;
      }
      this.entries.set(path, entry);
      this.missCount += 1;
      return entry;
    }
    throw new Error(`Vault file ${path} changed repeatedly during graph extraction.`);
  }

  /**
   * lineage-walker fast-path.
   *
   * Returns the lineage parents for `file`, computed lazily with the
   * caller-supplied extractors. The lineage walker calls this once per
   * ancestor and uses it to skip the body read when the frontmatter alone
   * resolves parents.
   *
   * The flow:
   *   1. Cache hit with `lineageParents` set → return immediately, zero I/O.
   *   2. Cache hit (or miss) with frontmatter loaded → call
   *      `extractFromFrontmatter` (no body read). If it returns a non-empty
   *      array, cache + return.
   *   3. Frontmatter alone returned empty → call `extractFromBody` which
   *      may read the body. Cache the (possibly still-empty) result.
   *
   * Extractors are passed in (rather than imported) to keep this module
   * free of plasmid/* imports.
   */
  async getOrExtractLineageParents(
    app: App,
    file: TFile,
    extractFromFrontmatter: (
      fm: Record<string, unknown> | null,
      filePath: string,
    ) => readonly string[],
    extractFromBody: (
      fm: Record<string, unknown> | null,
      content: string,
      filePath: string,
    ) => readonly string[],
  ): Promise<readonly string[]> {
    const path = file.path;
    const cached = this.entries.get(path);
    if (cached && cached.lineageParents !== undefined) {
      this.hitCount += 1;
      return cached.lineageParents;
    }

    // We need at minimum the frontmatter to call extractFromFrontmatter.
    // Use `getOrExtract` (no body) so the metrics + caching path is shared.
    const entry = await this.getOrExtract(app, file, { includeContent: false });
    const entryEpoch = this.cacheEpoch;
    const entryGeneration = this.pathGenerations.get(path) ?? 0;
    const fromFm = extractFromFrontmatter(entry.frontmatter, path);
    if (fromFm.length > 0) {
      // Frontmatter resolved parents — no body read needed. Cache + return.
      this.storeLineageParents(path, entry, entryEpoch, entryGeneration, fromFm);
      return fromFm;
    }

    // Frontmatter had no parents — we need the body to check for prose links
    // (e.g. "Derived from [[X]]") and any YAML keys spelled inside a body
    // frontmatter block. Upgrade the cache entry to include the body.
    const upgraded = await this.getOrExtract(app, file, { includeContent: true });
    const upgradedEpoch = this.cacheEpoch;
    const upgradedGeneration = this.pathGenerations.get(path) ?? 0;
    const fromBody = extractFromBody(
      upgraded.frontmatter,
      upgraded.content ?? "",
      path,
    );
    this.storeLineageParents(path, upgraded, upgradedEpoch, upgradedGeneration, fromBody);
    return fromBody;
  }

  /** Stamp the pre-computed lineage parents onto the cache entry for `path`.
   *  Assumes an entry already exists (the caller just went through
   *  `getOrExtract`). */
  private storeLineageParents(
    path: string,
    expectedEntry: CachedFileExtract,
    epoch: number,
    generation: number,
    parents: readonly string[],
  ): void {
    const entry = this.entries.get(path);
    if (!entry || entry !== expectedEntry || !this.isCurrent(path, epoch, generation)) return;
    // Freeze the array so accidental mutation by the walker can't corrupt
    // a cached value. The walker only reads — this is belt-and-braces.
    entry.lineageParents = Object.freeze([...parents]);
  }

  /**
   * Drop one entry by path. Called by the index from its vault-event
   * listeners. No-op when the path was not cached.
   */
  evict(path: string): void {
    this.pathGenerations.set(path, (this.pathGenerations.get(path) ?? 0) + 1);
    this.entries.delete(path);
    this.evictCount += 1;
  }

  /** Drop every entry. Called on `unload()` + `resetForNewApp()`. */
  clear(): void {
    this.cacheEpoch += 1;
    this.entries.clear();
    this.pathGenerations.clear();
  }

  private isCurrent(path: string, epoch: number, generation: number): boolean {
    return this.cacheEpoch === epoch && (this.pathGenerations.get(path) ?? 0) === generation;
  }

  /** Read-only metrics snapshot. */
  getMetrics(): Readonly<PerFileCacheMetrics> {
    return {
      hitCount: this.hitCount,
      missCount: this.missCount,
      evictCount: this.evictCount,
      size: this.entries.size,
    };
  }
}

function cloningSourceMetadata(source: string): Record<string, unknown> | null {
  const parsed = parseSourceFrontmatter(source);
  if (!parsed.frontmatter) return null;
  return readCloningNoteMetadata(source, parsed.frontmatter);
}
