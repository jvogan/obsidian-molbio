/**
 * similarity-index.ts — Cached `computeStructuralSimilarity` result with
 * file-event invalidation. Parallel to `MolBioGraphIndex` and
 * `ConflictsIndex`.
 *
 * The Connections Center's Similarity lens would
 * sit empty for users without the optional Smart Connections plugin.
 * The structural similarity matrix is what fills it — but the O(N^2)
 * pairwise scan is too expensive to re-run on every modal open. This
 * index caches the matrix and invalidates on any markdown file event
 * (modify/create/delete/rename) with a 300ms debounce — longer than
 * the graph index's 150ms because the similarity computation itself is
 * more expensive (we don't want a typo-burst to thrash the CPU).
 *
 * Design notes
 * ────────────
 *   - Mirrors `ConflictsIndex` lifecycle (init / getOrInit / invalidate /
 *     rebuild / unload) via the shared `IndexBase`.
 *   - Same race protections (`buildPromise` sharing, `dirtySinceBuildStart`
 *     follow-up rebuild) live in the base.
 *   - App-mismatch reset handled by the base.
 *   - Failure preserves the prior cache (better stale than missing).
 *   - The matrix depends on `ConnectionsVaultFacts`, which itself comes
 *     from `graphIndex.getOrInit(app)`. We re-fetch facts on every
 *     rebuild rather than caching the dependency separately — keeps
 *     this index's behaviour simple and lets `graphIndex` do the
 *     facts-level caching.
 */
import type { App, EventRef } from "obsidian";
import {
  computeStructuralSimilarity,
  StructuralSimilarityPostings,
  type SimilarityMatrix,
} from "./similarity-compute";
import { graphIndex } from "./molbio-graph-index";
import {
  collectVaultFacts,
  type ConnectionsVaultFacts,
} from "./connections-vault-facts";
import { IndexBase, type IndexBaseMetrics } from "./index-base";

export interface SimilarityIndexMetrics extends IndexBaseMetrics {
  /** Total notes scored on the last successful build. */
  totalNotes: number;
  /** Total above-threshold pairs surfaced on the last successful build. */
  totalPairs: number;
}

export class SimilarityIndex extends IndexBase<SimilarityMatrix> {
  protected readonly debounceMs = 300;
  protected readonly indexName = "SimilarityIndex";

  /** Subclass-specific metrics overlay — base provides the rest. */
  private similarityMetrics = { totalNotes: 0, totalPairs: 0 };
  /** Partial errors propagate from `facts` (not
   * `matrix`) so we stash them on the instance during `computeFacts` and
   * surface them via `extractBuildError`. The base reads this AFTER the
   * compute returns and writes-back as `lastBuildError`. */
  private lastFactsPartialErrors: readonly string[] | null = null;
  private postings: StructuralSimilarityPostings | null = null;
  private pendingPostings: StructuralSimilarityPostings | null = null;
  private readonly changedPaths = new Set<string>();
  /** Paths re-read by the last committed build. They are re-read once more
   *  on the next build, which heals a build that read graph facts before the
   *  graph index caught up. */
  private lastChangedPaths: ReadonlySet<string> = new Set<string>();
  private pendingChangedPaths: ReadonlySet<string> = new Set<string>();
  private forceFullPostings = false;
  private metadataRef: { app: App; ref: EventRef } | null = null;

  protected onInit(app: App): void {
    // A vault modify can land before Obsidian re-parses the note's
    // frontmatter. Postings keep every other note's signature, so re-read
    // this one once its metadata settles.
    const metadata = app.metadataCache;
    if (typeof metadata?.on !== "function") return;
    const ref = metadata.on("changed", (file) => {
      if (file?.path && file.path.toLowerCase().endsWith(".md")) this.invalidate(file.path);
    });
    this.metadataRef = { app, ref };
  }

  override invalidate(path?: string): void {
    if (path) this.changedPaths.add(path);
    else this.forceFullPostings = true;
    super.invalidate(path);
  }

  protected onRenameFile(path: string, oldPath: string): void {
    if (path) this.changedPaths.add(path);
    if (oldPath) this.changedPaths.add(oldPath);
  }

  protected onForceRebuild(): void {
    this.forceFullPostings = true;
  }

  protected onUnload(): void {
    this.clearPostings();
  }

  protected onResetForNewApp(): void {
    this.clearPostings();
  }

  private clearPostings(): void {
    const metadataRef = this.metadataRef;
    this.metadataRef = null;
    if (metadataRef) metadataRef.app.metadataCache?.offref?.(metadataRef.ref);
    this.postings = null;
    this.pendingPostings = null;
    this.changedPaths.clear();
    this.lastChangedPaths = new Set<string>();
    this.pendingChangedPaths = new Set<string>();
    this.forceFullPostings = false;
  }

  protected async computeFacts(app: App): Promise<SimilarityMatrix> {
    const facts = await this.loadFacts(app);
    const partial = (facts as { partialErrors?: readonly string[] }).partialErrors;
    this.lastFactsPartialErrors = partial && partial.length > 0 ? partial : null;
    const incremental = this.postings !== null && !this.forceFullPostings;
    const changed = new Set(incremental ? [...this.lastChangedPaths, ...this.changedPaths] : []);
    const postings = incremental
      ? this.postings!.copyAndUpdate(facts, changed, app)
      : StructuralSimilarityPostings.fromFacts(facts, app);
    this.pendingPostings = postings;
    this.pendingChangedPaths = new Set(this.changedPaths);
    return postings.matrix();
  }

  protected async computeOnce(app: App): Promise<SimilarityMatrix> {
    // One-shot path when disposed or init(app) failed. Doesn't update
    // the partial-errors field — the base path won't read it here
    // because no cache write happens.
    const facts = await this.loadFacts(app);
    return computeStructuralSimilarity(facts, app);
  }

  protected extractBuildError(_matrix: SimilarityMatrix): string | null {
    // Mirror MolBioGraphIndex's `partialErrors`
    // propagation so a partial-failure facts payload doesn't masquerade
    // as a clean successful build. We stashed the facts-level errors
    // in `lastFactsPartialErrors` during `computeFacts`; surface them
    // here and clear the field.
    const partial = this.lastFactsPartialErrors;
    this.lastFactsPartialErrors = null;
    if (partial && partial.length > 0) {
      return partial.join("; ");
    }
    return null;
  }

  protected onBuildSuccess(matrix: SimilarityMatrix): void {
    this.similarityMetrics.totalNotes = matrix.totalNotes;
    this.similarityMetrics.totalPairs = matrix.totalPairs;
  }

  protected onCacheCommit(_matrix: SimilarityMatrix): void {
    this.postings = this.pendingPostings;
    this.pendingPostings = null;
    this.lastChangedPaths = this.pendingChangedPaths;
    this.pendingChangedPaths = new Set<string>();
    this.changedPaths.clear();
    this.forceFullPostings = false;
  }

  getMetrics(): Readonly<SimilarityIndexMetrics> {
    return {
      ...this.baseMetrics,
      totalNotes: this.similarityMetrics.totalNotes,
      totalPairs: this.similarityMetrics.totalPairs,
    };
  }

  /**
   * Pull facts from the graph index when possible (cheap cache hit);
   * fall back to a fresh `collectVaultFacts` when the graph index is
   * unavailable.
   *
   * `graphIndex` has `resetForNewApp`
   * (see `MolBioGraphIndex.getOrInit` app-mismatch check), so no
   * staleness workaround is needed here. We just delegate to
   * `graphIndex.getOrInit(app)` and trust its guard, falling through to
   * the one-shot path only if the call throws.
   */
  private async loadFacts(app: App): Promise<ConnectionsVaultFacts> {
    try {
      return await graphIndex.getOrInit(app);
    } catch {
      return collectVaultFacts(app);
    }
  }
}

/**
 * Module-level singleton — matches the `MolBioGraphIndex` /
 * `ConflictsIndex` pattern. Plugin onload calls
 * `similarityIndex.init(app)`; consumers (modal bootstrap, MCP tools)
 * call `similarityIndex.getOrInit(app)`.
 */
export const similarityIndex = new SimilarityIndex();
