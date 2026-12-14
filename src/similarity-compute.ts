/**
 * similarity-compute.ts — Pure structural similarity computer.
 *
 * Computes a weighted Jaccard score between MolBio notes based on the
 * cached typed-graph facts (frontmatter + edges). The output is a
 * top-K nearest-neighbor list per note that the Connections Center
 * "Similarity" lens can populate WITHOUT depending on the external
 * Smart Connections plugin.
 *
 * Why structural?
 * ───────────────
 * The Smart Connections plugin (semantic embeddings) is an OPTIONAL
 * external dependency — many users don't have it installed. Without a structural
 * signal the Similarity lens would go totally empty in that common case. The structural
 * signal fills the gap with something purely-internal (uses only the
 * facts we already compute for the typed graph) so the lens is never
 * blank.
 *
 * Signal definition
 * ─────────────────
 * For two notes A and B with frontmatter + edges, similarity is a
 * weighted Jaccard:
 *
 *   1. shared parents (`molbio-parent-notes` etc.)  →  weight 0.5
 *   2. shared inventory stocks (`inventory-stocks`) →  weight 0.3
 *   3. shared linked plasmids / primers
 *      (`target` / `linked-plasmid` / `plasmid`)    →  weight 0.2
 *   4. shared molbio-kind (only when at least one
 *      key from 1-3 also matched)                   →  weight 0.1
 *
 * Final score: sum(matched_weights) / (sum(A's weights) + sum(B's
 * weights) - sum(matched_weights)). Range [0, 1]. Symmetric.
 *
 * Top-K (default 20) most-similar OTHER notes are kept per source, and
 * pairs with score < 0.05 are dropped.
 *
 * Purity
 * ──────
 * Zero I/O side effects, zero event registration. The cache layer
 * (`similarity-index.ts`) handles lifecycle; this module is just a
 * deterministic function of the input facts.
 */

import type { App, TFile } from "obsidian";
import type { ConnectionsVaultFacts } from "./connections-vault-facts";
import {
  PARENT_KEYS,
  STOCK_KEYS,
  PLASMID_LINK_KEYS,
  PRIMER_KEYS,
  KIND_KEYS,
} from "./molbio-relation-keys";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/**
 * Source of a similarity signal. "structural" means the
 * weighted Jaccard scorer in this module (shared parents / stocks /
 * linked plasmids / kind). "semantic" is reserved for an
 * embeddings-based scorer (semantic results currently come from the
 * external Smart Connections plugin rendered on a separate lens).
 * Threading the source through the matrix lets the Connections Center
 * chip differentiate the two with a tooltip suffix, so users know
 * whether they're looking at structural or semantic similarity.
 */
export type SimilaritySource = "structural" | "semantic";

export interface SimilarityNeighbor {
  /** Vault-relative path of the neighbor note. */
  path: string;
  /** Jaccard score in [0, 1]. */
  score: number;
  /** Names of frontmatter keys that contributed to the match (e.g. "molbio-parent-notes"). */
  sharedKeys: string[];
  /** Where this similarity came from (structural or semantic). */
  source: SimilaritySource;
}

export interface SimilarityMatrix {
  /** Map keyed by source path → top-K neighbors (sorted by score desc, then path). */
  neighbors: Map<string, SimilarityNeighbor[]>;
  /** Total notes scored. */
  totalNotes: number;
  /** Total non-zero (above-threshold) pairs surfaced across the matrix. */
  totalPairs: number;
}

export interface ComputeSimilarityOptions {
  /** Top-K neighbors per source. Default 20. */
  topK?: number;
  /** Minimum score threshold (exclusive). Default 0.05. */
  threshold?: number;
  /** Maximum vault size (notes); above this we return an empty matrix with a warning. Default 2000. */
  maxNotes?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const DEFAULT_TOP_K = 20;
const DEFAULT_THRESHOLD = 0.05;
const DEFAULT_MAX_NOTES = 2000;

const WEIGHT_PARENTS = 0.5;
const WEIGHT_INVENTORY = 0.3;
const WEIGHT_LINKED = 0.2;
const WEIGHT_KIND = 0.1;

/** Frontmatter keys recognized as the "linked plasmid / primer target" signal. */
const LINKED_KEYS: readonly string[] = [
  ...PLASMID_LINK_KEYS,
  ...PRIMER_KEYS,
  "target",
];

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute the full structural similarity matrix for the given facts.
 *
 * - Restricts to notes whose `molbio-kind` is set (untagged notes have
 *   no signal to align on).
 * - Scores only notes sharing a structural key; gated on `maxNotes` (default 2000).
 * - Symmetric: score(A,B) === score(B,A).
 * - Pure function — no I/O, no side effects.
 *
 * When `app` is provided the function prefers `app.metadataCache` for
 * frontmatter (most-up-to-date snapshot). Otherwise it falls back to
 * `facts.lineageNotes[*].frontmatter`. Either way is safe; the app
 * route is a freshness win when the index is rebuilt right after a
 * frontmatter-only edit that Obsidian propagated to the metadata cache
 * before the vault.on('modify') listener fired.
 */
export function computeStructuralSimilarity(
  facts: ConnectionsVaultFacts,
  app?: App,
  options?: ComputeSimilarityOptions,
): SimilarityMatrix {
  const topK = clampInt(options?.topK ?? DEFAULT_TOP_K, 1, 200);
  const threshold = clampFloat(options?.threshold ?? DEFAULT_THRESHOLD, 0, 1);
  const maxNotes = clampInt(options?.maxNotes ?? DEFAULT_MAX_NOTES, 0, 1_000_000);

  // Build the per-note signature: kind + parents + inventory + linked sets.
  const signatures = collectSignatures(facts, app);

  if (signatures.length === 0) {
    return { neighbors: new Map(), totalNotes: 0, totalPairs: 0 };
  }
  if (signatures.length > maxNotes) {
    console.warn(
      `[molbio] computeStructuralSimilarity: vault has ${signatures.length} tagged notes which exceeds maxNotes (${maxNotes}); returning empty matrix to avoid O(N^2) blowup.`,
    );
    return { neighbors: new Map(), totalNotes: signatures.length, totalPairs: 0 };
  }

  return computeFromSignatures(signatures, topK, threshold, false);
}

/** Reference scorer retained to check that the optimized scorer matches exactly. */
export function computeStructuralSimilarityFullScan(
  facts: ConnectionsVaultFacts,
  app?: App,
  options?: ComputeSimilarityOptions,
): SimilarityMatrix {
  const signatures = collectSignatures(facts, app);
  const maxNotes = clampInt(options?.maxNotes ?? DEFAULT_MAX_NOTES, 0, 1_000_000);
  if (signatures.length > maxNotes) return { neighbors: new Map(), totalNotes: signatures.length, totalPairs: 0 };
  return computeFromSignatures(
    signatures,
    clampInt(options?.topK ?? DEFAULT_TOP_K, 1, 200),
    clampFloat(options?.threshold ?? DEFAULT_THRESHOLD, 0, 1),
    true,
  );
}

function computeFromSignatures(
  signatures: readonly NoteSignature[], topK: number, threshold: number, fullScan: boolean,
): SimilarityMatrix {
  const neighborsBuilder = new Map<string, SimilarityNeighbor[]>();
  for (const sig of signatures) {
    neighborsBuilder.set(sig.path, []);
  }

  let totalPairs = 0;

  const postings = fullScan ? null : buildPostings(signatures);
  for (let i = 0; i < signatures.length; i++) {
    const a = signatures[i];
    const aTotal = a.weightTotal;
    if (aTotal === 0) continue;
    const candidates = postings ? candidateIndexes(a, postings, i) : null;
    for (const j of candidates ?? fullScanIndexes(i + 1, signatures.length)) {
      const b = signatures[j];
      const bTotal = b.weightTotal;
      if (bTotal === 0) continue;

      const match = scorePair(a, b);
      if (match.weight === 0) continue;
      const denom = aTotal + bTotal - match.weight;
      if (denom <= 0) continue;
      const score = match.weight / denom;
      if (score <= threshold) continue;

      // Bounded score in [0, 1] by construction (matchWeight <= min(aTotal,bTotal)).
      const safeScore = Math.max(0, Math.min(1, score));
      // Every neighbor produced by this scorer is
      // structural by definition. The "semantic" branch exists in the
      // type but no code path emits it from here (semantic results are
      // surfaced by the Smart Connections bridge on a separate lens).
      const neighborA: SimilarityNeighbor = {
        path: b.path,
        score: safeScore,
        sharedKeys: match.keys.slice(),
        source: "structural",
      };
      const neighborB: SimilarityNeighbor = {
        path: a.path,
        score: safeScore,
        sharedKeys: match.keys.slice(),
        source: "structural",
      };
      neighborsBuilder.get(a.path)!.push(neighborA);
      neighborsBuilder.get(b.path)!.push(neighborB);
      totalPairs += 1;
    }
  }

  // Sort + cap each list deterministically: descending score, then
  // ascending path for stable ordering at score ties.
  const out = new Map<string, SimilarityNeighbor[]>();
  for (const [path, list] of neighborsBuilder.entries()) {
    if (list.length === 0) {
      // Skip empty lists from the result map to keep the cache compact.
      continue;
    }
    list.sort((x, y) => {
      if (y.score !== x.score) return y.score - x.score;
      return x.path < y.path ? -1 : x.path > y.path ? 1 : 0;
    });
    out.set(path, list.slice(0, topK));
  }

  return {
    neighbors: out,
    totalNotes: signatures.length,
    totalPairs,
  };
}

type Postings = Map<string, Set<number>>;

function buildPostings(signatures: readonly NoteSignature[]): Postings {
  const postings: Postings = new Map();
  signatures.forEach((sig, index) => {
    for (const key of signatureKeys(sig)) {
      let bucket = postings.get(key);
      if (!bucket) postings.set(key, bucket = new Set());
      bucket.add(index);
    }
  });
  return postings;
}

function* signatureKeys(sig: NoteSignature): Generator<string> {
  for (const key of sig.parents) yield `p:${key}`;
  for (const key of sig.inventory) yield `s:${key}`;
  for (const key of sig.linked) yield `l:${key}`;
}

function candidateIndexes(sig: NoteSignature, postings: Postings, after: number): number[] {
  const candidates = new Set<number>();
  for (const key of signatureKeys(sig)) {
    for (const index of postings.get(key) ?? []) {
      if (index > after) candidates.add(index);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

function* fullScanIndexes(start: number, end: number): Generator<number> {
  for (let i = start; i < end; i++) yield i;
}

/**
 * Incremental structural scorer: postings for parent, stock, and linked keys,
 * plus every scored pair, so a changed note re-scores only the notes that
 * share one of its keys. `copyAndUpdate` returns a new store and never
 * mutates this one, so an abandoned build cannot alter the committed cache.
 * Inner sets and maps are shared with the source store until written
 * (copy on write), which keeps a one-note update proportional to that
 * note's neighbourhood rather than to the vault.
 */
export class StructuralSimilarityPostings {
  private signatures = new Map<string, NoteSignature>();
  private postings = new Map<string, Set<string>>();
  private pairs = new Map<string, Map<string, SimilarityNeighbor>>();
  private overLimit = false;
  /** Inner collections this store created or cloned, so it may mutate them. */
  private readonly owned = new WeakSet<object>();
  /** Sorted, capped neighbour lists for the default options, per source. A
   *  source is dropped from here whenever one of its pairs changes. */
  private defaultLists = new Map<string, { list: SimilarityNeighbor[]; above: number }>();

  static fromFacts(facts: ConnectionsVaultFacts, app?: App): StructuralSimilarityPostings {
    const store = new StructuralSimilarityPostings();
    for (const sig of collectSignatures(facts, app)) store.addSignature(sig);
    if (store.signatures.size > DEFAULT_MAX_NOTES) {
      store.overLimit = true;
      return store;
    }
    for (const sig of store.signatures.values()) {
      for (const path of store.candidates(sig)) {
        if (path <= sig.path) continue;
        store.scoreAndAdd(sig, store.signatures.get(path)!);
      }
    }
    return store;
  }

  copyAndUpdate(facts: ConnectionsVaultFacts, changedPaths: ReadonlySet<string>, app?: App): StructuralSimilarityPostings {
    if (this.overLimit) return StructuralSimilarityPostings.fromFacts(facts, app);
    const next = new StructuralSimilarityPostings();
    next.signatures = new Map(this.signatures);
    next.postings = new Map(this.postings);
    next.pairs = new Map(this.pairs);
    next.defaultLists = new Map(this.defaultLists);
    for (const path of changedPaths) next.removeSignature(path);
    const changedFacts = { ...facts, lineageNotes: facts.lineageNotes.filter((note) => changedPaths.has(note.path)) };
    for (const sig of collectSignatures(changedFacts, app)) next.addSignature(sig);
    // Keep note order identical to a fresh scan, so the matrix lists sources
    // in the same order.
    const ordered = new Map<string, NoteSignature>();
    for (const note of facts.lineageNotes) {
      const sig = next.signatures.get(note.path);
      if (sig) ordered.set(note.path, sig);
    }
    for (const [path, sig] of next.signatures) if (!ordered.has(path)) ordered.set(path, sig);
    next.signatures = ordered;
    if (next.signatures.size > DEFAULT_MAX_NOTES) {
      next.pairs.clear();
      next.defaultLists.clear();
      next.overLimit = true;
      return next;
    }
    for (const path of changedPaths) {
      const sig = next.signatures.get(path);
      if (!sig) continue;
      for (const candidate of next.candidates(sig)) {
        if (candidate === path) continue;
        // A pair between two changed notes is visited twice, but stored once.
        if (next.pairs.get(path)?.has(candidate)) continue;
        next.scoreAndAdd(sig, next.signatures.get(candidate)!);
      }
    }
    return next;
  }

  matrix(options?: ComputeSimilarityOptions): SimilarityMatrix {
    const maxNotes = clampInt(options?.maxNotes ?? DEFAULT_MAX_NOTES, 0, 1_000_000);
    if (this.signatures.size > maxNotes) {
      return { neighbors: new Map(), totalNotes: this.signatures.size, totalPairs: 0 };
    }
    const topK = clampInt(options?.topK ?? DEFAULT_TOP_K, 1, 200);
    const threshold = clampFloat(options?.threshold ?? DEFAULT_THRESHOLD, 0, 1);
    if (this.overLimit) {
      // Pairs are omitted above the default vault cap. A caller that raises
      // maxNotes still gets the requested result without retaining the pairs.
      return computeFromSignatures([...this.signatures.values()], topK, threshold, false);
    }
    const cacheable = topK === DEFAULT_TOP_K && threshold === DEFAULT_THRESHOLD;
    const neighbors = new Map<string, SimilarityNeighbor[]>();
    let totalPairs = 0;
    for (const path of this.signatures.keys()) {
      let entry = cacheable ? this.defaultLists.get(path) : undefined;
      if (!entry) {
        const pairs = this.pairs.get(path);
        const list = pairs ? [...pairs.values()].filter((neighbor) => neighbor.score > threshold) : [];
        const above = list.length;
        list.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        entry = { list: list.slice(0, topK), above };
        if (cacheable) this.defaultLists.set(path, entry);
      }
      totalPairs += entry.above;
      if (entry.above > 0) neighbors.set(path, entry.list);
    }
    return { neighbors, totalNotes: this.signatures.size, totalPairs: totalPairs / 2 };
  }

  private addSignature(sig: NoteSignature): void {
    this.signatures.set(sig.path, sig);
    for (const key of signatureKeys(sig)) this.writablePosting(key).add(sig.path);
  }

  private removeSignature(path: string): void {
    const sig = this.signatures.get(path);
    if (!sig) return;
    for (const key of signatureKeys(sig)) {
      if (!this.postings.has(key)) continue;
      const bucket = this.writablePosting(key);
      bucket.delete(path);
      if (bucket.size === 0) this.postings.delete(key);
    }
    for (const other of this.pairs.get(path)?.keys() ?? []) {
      if (!this.pairs.has(other)) continue;
      this.writablePairs(other).delete(path);
      this.defaultLists.delete(other);
    }
    this.pairs.delete(path);
    this.defaultLists.delete(path);
    this.signatures.delete(path);
  }

  private writablePosting(key: string): Set<string> {
    let bucket = this.postings.get(key);
    if (!bucket || !this.owned.has(bucket)) {
      bucket = new Set(bucket);
      this.owned.add(bucket);
      this.postings.set(key, bucket);
    }
    return bucket;
  }

  private writablePairs(path: string): Map<string, SimilarityNeighbor> {
    let pairs = this.pairs.get(path);
    if (!pairs || !this.owned.has(pairs)) {
      pairs = new Map(pairs);
      this.owned.add(pairs);
      this.pairs.set(path, pairs);
    }
    return pairs;
  }

  private candidates(sig: NoteSignature): Set<string> {
    const paths = new Set<string>();
    for (const key of signatureKeys(sig)) {
      for (const path of this.postings.get(key) ?? []) paths.add(path);
    }
    return paths;
  }

  private scoreAndAdd(a: NoteSignature, b: NoteSignature): void {
    const match = scorePair(a, b);
    if (match.weight === 0) return;
    const score = Math.max(0, Math.min(1, match.weight / (a.weightTotal + b.weightTotal - match.weight)));
    const add = (source: string, target: string): void => {
      this.writablePairs(source).set(target, { path: target, score, sharedKeys: match.keys.slice(), source: "structural" });
      this.defaultLists.delete(source);
    };
    add(a.path, b.path);
    add(b.path, a.path);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Internals
// ────────────────────────────────────────────────────────────────────────────

interface NoteSignature {
  path: string;
  kind: string;
  parents: Set<string>;
  inventory: Set<string>;
  linked: Set<string>;
  /** Sum of weights this note contributes to ANY Jaccard denominator. */
  weightTotal: number;
}

/**
 * Walk `facts.lineageNotes` (the canonical "every md file with usable
 * frontmatter" projection) and build a normalized signature per note.
 *
 * Only notes with `molbio-kind` set are considered — untagged notes
 * have no signal to align on. (Empty-kind notes would dominate the
 * matrix with spurious "same kind = junk" matches.)
 */
function collectSignatures(
  facts: ConnectionsVaultFacts,
  app?: App,
): NoteSignature[] {
  const out: NoteSignature[] = [];
  for (const note of facts.lineageNotes) {
    const fm = readFrontmatter(note, app);
    if (!fm) continue;
    const kind = readFirstString(fm, KIND_KEYS);
    if (!kind) continue; // Restrict to molbio-tagged notes.

    const parents = readStringSet(fm, PARENT_KEYS);
    const inventory = readStringSet(fm, STOCK_KEYS);
    const linked = readStringSet(fm, LINKED_KEYS);

    let weightTotal = 0;
    if (parents.size > 0) weightTotal += WEIGHT_PARENTS;
    if (inventory.size > 0) weightTotal += WEIGHT_INVENTORY;
    if (linked.size > 0) weightTotal += WEIGHT_LINKED;
    // Kind weight is GATED: it only contributes when at least one of
    // the structural keys also matched (handled in scorePair). To keep
    // the denominator Jaccard-correct we add the kind weight to the
    // total ONLY if there's at least one other signal.
    if (weightTotal > 0) weightTotal += WEIGHT_KIND;

    out.push({
      path: note.path,
      kind,
      parents,
      inventory,
      linked,
      weightTotal,
    });
  }
  return out;
}

interface ScoredPair {
  weight: number;
  keys: string[];
}

/**
 * Compute the weighted match score for a single (A, B) pair plus the
 * list of frontmatter keys that contributed. Weights are added
 * indivisibly — if ANY parent is shared we add 0.5, not 0.5 * count —
 * which keeps the resulting Jaccard within [0, 1].
 */
function scorePair(a: NoteSignature, b: NoteSignature): ScoredPair {
  let weight = 0;
  const keys: string[] = [];

  if (intersects(a.parents, b.parents)) {
    weight += WEIGHT_PARENTS;
    keys.push("molbio-parent-notes");
  }
  if (intersects(a.inventory, b.inventory)) {
    weight += WEIGHT_INVENTORY;
    keys.push("inventory-stocks");
  }
  if (intersects(a.linked, b.linked)) {
    weight += WEIGHT_LINKED;
    keys.push("linked-plasmid");
  }
  // Kind only contributes when at least one of the above already
  // matched. Pure "same kind" alone is not a useful signal — every
  // plasmid would "match" every other plasmid.
  if (weight > 0 && a.kind && b.kind && a.kind === b.kind) {
    weight += WEIGHT_KIND;
    keys.push("molbio-kind");
  }
  return { weight, keys };
}

// ────────────────────────────────────────────────────────────────────────────
// Frontmatter readers
// ────────────────────────────────────────────────────────────────────────────

interface FrontmatterCarrier {
  path: string;
  frontmatter?: Record<string, unknown>;
}

function readFrontmatter(
  note: FrontmatterCarrier,
  app: App | undefined,
): Record<string, unknown> | null {
  if (app) {
    try {
      const file = app.vault.getAbstractFileByPath(note.path);
      if (file && (file as TFile).extension !== undefined) {
        const cache = app.metadataCache.getFileCache(file as TFile);
        const fm = cache?.frontmatter as Record<string, unknown> | undefined | null;
        if (fm) return fm;
      }
    } catch {
      /* fall through to the carrier's snapshot */
    }
  }
  if (note.frontmatter && typeof note.frontmatter === "object") {
    return note.frontmatter;
  }
  return null;
}

function readFirstString(
  fm: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const value = fm[key];
    const str = firstStringOf(value);
    if (str) return str;
  }
  return "";
}

function readStringSet(
  fm: Record<string, unknown>,
  keys: readonly string[],
): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    const value = fm[key];
    appendStringsFrom(value, out);
  }
  return out;
}

function firstStringOf(value: unknown): string {
  if (typeof value === "string") {
    const cleaned = cleanLink(value);
    return cleaned;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = firstStringOf(entry);
      if (candidate) return candidate;
    }
  }
  return "";
}

function appendStringsFrom(value: unknown, into: Set<string>): void {
  if (value == null) return;
  if (typeof value === "string") {
    const cleaned = cleanLink(value);
    if (cleaned) into.add(cleaned);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) appendStringsFrom(entry, into);
    return;
  }
  // Plain objects are ignored — the typed-graph collectors already
  // unwrap them in the lineageNotes path.
}

function cleanLink(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .trim();
  // Normalize the .md suffix away so "Plasmids/X.md" and "Plasmids/X"
  // collide. Required for the parents key in particular — Obsidian's
  // wikilink rewriter produces both forms depending on user setting.
  const noMd = stripped.replace(/\.md$/i, "").toLowerCase();
  // Canonicalize to basename so writers using different
  // wikilink forms still collide. Otherwise `[[Plasmids/Foo]]` would clean to
  // `"plasmids/foo"` and `[[Foo]]` to `"foo"`, and the
  // sibling-by-parent matching that drives Similarity would miss the pair.
  // Tradeoff: two distinct files with the same basename in different
  // folders would also collide, but the MolBio vault uses unique
  // molbio-ids as basenames so the practical risk is minimal.
  const idx = noMd.lastIndexOf("/");
  return idx >= 0 ? noMd.slice(idx + 1) : noMd;
}

function intersects<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  // Iterate the smaller set for the same cost shape regardless of
  // which side is bigger.
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) {
    if (big.has(v)) return true;
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Tiny numeric helpers
// ────────────────────────────────────────────────────────────────────────────

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function clampFloat(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}
