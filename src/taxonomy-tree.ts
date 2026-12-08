/**
 * Pure tree builder for NCBI taxonomy lineages.
 *
 * Given a list of {@link TaxonRecord} objects (each carrying a root → leaf
 * lineage and a leaf taxon), assemble a single tree that merges every shared
 * ancestor prefix and surfaces:
 *
 *   - the original input set on `inputTaxa`
 *   - any tax IDs that returned no lineage via `skippedTaxa`
 *   - human-readable warnings on `warnings`
 *
 * The builder is fully pure — no network, no DOM, no Obsidian. It consumes
 * data produced by `taxonomy.ts` and emits a structure ready for a UI layer
 * to render.
 *
 * Two main exports:
 *
 *   - {@link buildTaxonomyTree}: stitches lineages together into one tree.
 *   - {@link compactTaxonomyTree}: collapses long linear chains so the
 *     visible tree focuses on points where the input set actually branches.
 */

import type { TaxonRecord } from "./taxonomy";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TaxonomyTreeNode {
  taxId: number;
  name: string;
  rank: string;
  children: TaxonomyTreeNode[];
  /** Number of input taxa under this node (>=1 if this taxId is in input, plus all descendants). */
  inputTaxaCount: number;
  /** True if this node corresponds to one of the input tax IDs (a leaf in the user's set). */
  isInputTaxon: boolean;
}

export interface TaxonomyTree {
  root: TaxonomyTreeNode;
  /** Tax IDs the user supplied (post-deduplication, in input order). */
  inputTaxa: number[];
  /** Tax IDs that returned no lineage data (warnings). */
  skippedTaxa: number[];
  /** Human-readable diagnostic messages. */
  warnings: string[];
}

export interface CompactTaxonomyTreeOptions {
  /**
   * Always preserve nodes whose taxId is in the input set, even if they form
   * part of a linear chain. Defaults to `true` since the user-provided taxa
   * carry semantic weight in the rendered tree.
   */
  preserveInputTaxa?: boolean;
  /**
   * Always preserve the root node, even if the root has only one child.
   * Defaults to `true` so the tree is always anchored to "cellular organisms"
   * (or whatever NCBI returns at the top of the lineage).
   */
  preserveRoot?: boolean;
  /**
   * Keep nodes whose `rank` is in this set (case-insensitive) regardless of
   * whether they sit on a linear chain. Defaults to a small "major rank" set:
   *   superkingdom, kingdom, phylum, class, order, family, genus, species.
   *
   * Pass an empty array to disable rank-based preservation.
   */
  preserveRanks?: string[];
}

// ---------------------------------------------------------------------------
// Sentinel root
// ---------------------------------------------------------------------------

/**
 * Tax ID used for the synthetic root node when the input lineages don't share
 * a single common ancestor (e.g. user mixes Bacteria + Archaea + Eukaryota
 * with no overlap above kingdom). NCBI never assigns id 0, so it's safe.
 */
const SYNTHETIC_ROOT_TAX_ID = 0;
const SYNTHETIC_ROOT_NAME = "root";
const SYNTHETIC_ROOT_RANK = "no rank";

// ---------------------------------------------------------------------------
// Tree construction
// ---------------------------------------------------------------------------

interface MutableNode {
  taxId: number;
  name: string;
  rank: string;
  children: Map<number, MutableNode>;
  inputTaxaCount: number;
  isInputTaxon: boolean;
}

function makeMutableNode(
  taxId: number,
  name: string,
  rank: string,
): MutableNode {
  return {
    taxId,
    name,
    rank,
    children: new Map(),
    inputTaxaCount: 0,
    isInputTaxon: false,
  };
}

function freezeNode(node: MutableNode): TaxonomyTreeNode {
  return {
    taxId: node.taxId,
    name: node.name,
    rank: node.rank,
    children: Array.from(node.children.values()).map(freezeNode),
    inputTaxaCount: node.inputTaxaCount,
    isInputTaxon: node.isInputTaxon,
  };
}

/**
 * Build a single tree spanning every record's lineage, with the input taxa as
 * leaves. If all records share the same outermost ancestor (e.g. cellular
 * organisms / 131567), that becomes the root. Otherwise a synthetic root with
 * taxId 0 is added so callers always receive a single tree.
 *
 * Records with empty `lineage` are still added: they become direct children
 * of whatever root we end up with (synthetic if multiple disjoint roots
 * exist).
 */
export function buildTaxonomyTree(records: TaxonRecord[]): TaxonomyTree {
  const safeRecords = Array.isArray(records) ? records : [];

  // Collapse the input set, preserving order.
  const inputSeen = new Set<number>();
  const inputTaxa: number[] = [];
  for (const r of safeRecords) {
    if (!r) continue;
    if (!Number.isFinite(r.taxId) || r.taxId <= 0) continue;
    if (inputSeen.has(r.taxId)) continue;
    inputSeen.add(r.taxId);
    inputTaxa.push(r.taxId);
  }

  // Find unique top ancestors so we know whether to wrap in a synthetic root.
  const topAncestorIds = new Set<number>();
  for (const r of safeRecords) {
    if (!r) continue;
    if (Array.isArray(r.lineage) && r.lineage.length > 0) {
      const top = r.lineage[0];
      if (top && Number.isFinite(top.taxId) && top.taxId > 0) {
        topAncestorIds.add(top.taxId);
        continue;
      }
    }
    // Empty lineage — treat the leaf taxon itself as a top-level entry
    if (Number.isFinite(r.taxId) && r.taxId > 0) {
      topAncestorIds.add(r.taxId);
    }
  }

  const warnings: string[] = [];
  const skippedTaxa: number[] = [];

  // Decide on the root.
  let root: MutableNode;
  if (topAncestorIds.size === 0) {
    root = makeMutableNode(
      SYNTHETIC_ROOT_TAX_ID,
      SYNTHETIC_ROOT_NAME,
      SYNTHETIC_ROOT_RANK,
    );
  } else if (topAncestorIds.size === 1) {
    // Use the shared top ancestor as the root — pull its name/rank from the
    // first record that has it in its lineage, falling back to the leaf
    // record itself (in case the shared "ancestor" IS the leaf, which only
    // happens with a single-record input that has empty lineage).
    const id = Array.from(topAncestorIds)[0];
    const meta = lookupNodeMetadata(id, safeRecords);
    root = makeMutableNode(id, meta.name, meta.rank);
  } else {
    root = makeMutableNode(
      SYNTHETIC_ROOT_TAX_ID,
      SYNTHETIC_ROOT_NAME,
      SYNTHETIC_ROOT_RANK,
    );
  }

  // Walk every record into the tree.
  for (const r of safeRecords) {
    if (!r) continue;
    if (!Number.isFinite(r.taxId) || r.taxId <= 0) {
      warnings.push("Dropped record with invalid tax ID.");
      continue;
    }

    const lineage = Array.isArray(r.lineage) ? r.lineage : [];

    // Record the leaf as skipped if its lineage is missing AND there is no
    // self-only branch we can attach. We still ADD it to the tree though —
    // skippedTaxa is informational and matches the brief's spec which says
    // "skippedTaxa: tax IDs that returned no lineage (warnings)".
    if (lineage.length === 0) {
      skippedTaxa.push(r.taxId);
      warnings.push(
        `Tax ID ${r.taxId} (${r.scientificName || "unknown"}) returned no lineage; attached at root.`,
      );
    }

    // Decide where to start descending. If the root is the shared ancestor,
    // skip the first lineage entry (since that IS the root). Otherwise
    // descend from the synthetic root through the entire lineage.
    let cursor = root;
    let lineageStart = 0;
    if (
      root.taxId !== SYNTHETIC_ROOT_TAX_ID &&
      lineage.length > 0 &&
      lineage[0].taxId === root.taxId
    ) {
      lineageStart = 1;
    }

    for (let i = lineageStart; i < lineage.length; i++) {
      const entry = lineage[i];
      if (!entry) continue;
      if (!Number.isFinite(entry.taxId) || entry.taxId <= 0) continue;
      let child = cursor.children.get(entry.taxId);
      if (!child) {
        child = makeMutableNode(
          entry.taxId,
          entry.name || "",
          entry.rank || "no rank",
        );
        cursor.children.set(entry.taxId, child);
      } else {
        // Backfill missing metadata if a previous record had less info.
        if (!child.name && entry.name) child.name = entry.name;
        if ((child.rank === "no rank" || !child.rank) && entry.rank) {
          child.rank = entry.rank;
        }
      }
      cursor = child;
    }

    // Attach the leaf taxon itself (unless cursor IS the leaf already, which
    // happens when a leaf's tax ID coincides with one in another record's
    // lineage — e.g. user provides a genus AND a species inside that genus).
    let leaf: MutableNode;
    if (cursor.taxId === r.taxId) {
      leaf = cursor;
    } else {
      const existing = cursor.children.get(r.taxId);
      if (existing) {
        leaf = existing;
      } else {
        leaf = makeMutableNode(
          r.taxId,
          r.scientificName || "",
          r.rank || "no rank",
        );
        cursor.children.set(r.taxId, leaf);
      }
    }
    // Backfill in case we created the node from a lineage stub first.
    if (!leaf.name && r.scientificName) leaf.name = r.scientificName;
    if ((leaf.rank === "no rank" || !leaf.rank) && r.rank) leaf.rank = r.rank;
    leaf.isInputTaxon = true;
  }

  // Roll up inputTaxaCount from the leaves up to the root.
  rollUpInputCounts(root);

  return {
    root: freezeNode(root),
    inputTaxa,
    skippedTaxa,
    warnings,
  };
}

/**
 * Mutate `node.inputTaxaCount` to equal:
 *     (1 if node.isInputTaxon else 0) + sum(child.inputTaxaCount)
 * for every node in the tree.
 */
function rollUpInputCounts(node: MutableNode): number {
  let count = node.isInputTaxon ? 1 : 0;
  for (const child of node.children.values()) {
    count += rollUpInputCounts(child);
  }
  node.inputTaxaCount = count;
  return count;
}

/**
 * Look up the name/rank of a tax ID in any record's lineage or leaf so the
 * shared root can be labelled correctly.
 */
function lookupNodeMetadata(
  taxId: number,
  records: TaxonRecord[],
): { name: string; rank: string } {
  for (const r of records) {
    if (!r) continue;
    if (r.taxId === taxId) {
      return {
        name: r.scientificName || "",
        rank: r.rank || "no rank",
      };
    }
    const lineage = Array.isArray(r.lineage) ? r.lineage : [];
    for (const entry of lineage) {
      if (entry && entry.taxId === taxId) {
        return {
          name: entry.name || "",
          rank: entry.rank || "no rank",
        };
      }
    }
  }
  return { name: "", rank: "no rank" };
}

// ---------------------------------------------------------------------------
// Tree compaction
// ---------------------------------------------------------------------------

const DEFAULT_PRESERVED_RANKS = new Set<string>([
  "superkingdom",
  "kingdom",
  "phylum",
  "class",
  "order",
  "family",
  "genus",
  "species",
]);

/**
 * Collapse linear chains in the tree, returning a new (frozen) tree where
 * each chain of single-child nodes is replaced by its terminal node.
 * Branching nodes, input taxa (when {@link CompactTaxonomyTreeOptions.preserveInputTaxa}
 * is true, default), the root (when preserveRoot is true, default), and
 * nodes whose rank is in {@link CompactTaxonomyTreeOptions.preserveRanks}
 * are always preserved.
 *
 * inputTaxaCount is recomputed on the compacted tree so it remains correct
 * even after nodes drop out.
 */
export function compactTaxonomyTree(
  tree: TaxonomyTree,
  opts: CompactTaxonomyTreeOptions = {},
): TaxonomyTree {
  const preserveInputTaxa = opts.preserveInputTaxa ?? true;
  const preserveRoot = opts.preserveRoot ?? true;
  const preservedRanks =
    opts.preserveRanks === undefined
      ? DEFAULT_PRESERVED_RANKS
      : new Set(opts.preserveRanks.map((r) => r.toLowerCase()));

  const newRoot = compactNode(
    cloneFrozenAsMutable(tree.root),
    /* isRoot */ true,
    {
      preserveInputTaxa,
      preserveRoot,
      preservedRanks,
    },
  );
  rollUpInputCounts(newRoot);

  return {
    root: freezeNode(newRoot),
    inputTaxa: tree.inputTaxa.slice(),
    skippedTaxa: tree.skippedTaxa.slice(),
    warnings: tree.warnings.slice(),
  };
}

interface CompactionContext {
  preserveInputTaxa: boolean;
  preserveRoot: boolean;
  preservedRanks: Set<string>;
}

function shouldPreserve(
  node: MutableNode,
  isRoot: boolean,
  ctx: CompactionContext,
): boolean {
  if (isRoot && ctx.preserveRoot) return true;
  if (ctx.preserveInputTaxa && node.isInputTaxon) return true;
  if (ctx.preservedRanks.has((node.rank || "").toLowerCase())) return true;
  return false;
}

/**
 * Walk the mutable tree, collapsing single-child nodes that aren't preserved.
 * Returns the (possibly replaced) node — for example, the input root may be
 * collapsed into its grandchild if it's not preserved and has only one child.
 *
 * Implementation: recurse on children first (so deeper chains collapse before
 * we look at the current node), then if this node has exactly one child and
 * shouldn't be preserved, return the child in place of self. The child has
 * already been compacted, so this short-circuits chains in O(n).
 */
function compactNode(
  node: MutableNode,
  isRoot: boolean,
  ctx: CompactionContext,
): MutableNode {
  const newChildren: MutableNode[] = [];
  for (const child of node.children.values()) {
    newChildren.push(compactNode(child, /* isRoot */ false, ctx));
  }
  node.children = new Map();
  for (const c of newChildren) node.children.set(c.taxId, c);

  if (shouldPreserve(node, isRoot, ctx)) return node;
  if (node.children.size === 1) {
    const onlyChild = Array.from(node.children.values())[0];
    return onlyChild;
  }
  return node;
}

/**
 * Re-create a mutable copy of a frozen tree node so we can mutate the
 * children map during compaction.
 */
function cloneFrozenAsMutable(node: TaxonomyTreeNode): MutableNode {
  const m = makeMutableNode(node.taxId, node.name, node.rank);
  m.isInputTaxon = node.isInputTaxon;
  m.inputTaxaCount = node.inputTaxaCount;
  for (const child of node.children) {
    m.children.set(child.taxId, cloneFrozenAsMutable(child));
  }
  return m;
}
