/**
 * phylo-compare.ts - Pure comparison helpers for MSA tree artifacts.
 *
 * The comparison is intentionally conservative: compare rooted clades across
 * the common leaf set, report labels that cannot be compared, and expose a
 * Robinson-Foulds-like topology distance for saved MSA reports.
 */

import { collectTreeLeaves, duplicateLabels } from "./msa-tree";
import type { TreeNode } from "./phylo-render";

export { parseNewick } from "./phylo-render";

export interface PhyloBranchDelta {
  clade: string[];
  leftLength: number | null;
  rightLength: number | null;
  delta: number | null;
}

export interface PhyloCompareResult {
  commonLeaves: string[];
  leftOnlyLeaves: string[];
  rightOnlyLeaves: string[];
  leftDuplicateLeaves: string[];
  rightDuplicateLeaves: string[];
  leftSplits: string[];
  rightSplits: string[];
  sharedSplits: string[];
  leftUniqueSplits: string[];
  rightUniqueSplits: string[];
  topologyDistance: number;
  normalizedTopologyDistance: number;
  branchLengthDeltas: PhyloBranchDelta[];
  warnings: string[];
}

interface SplitInfo {
  key: string;
  leaves: string[];
  branchLength: number | null;
}

interface ProjectedNode {
  leaves: string[];
  branchLength: number | null;
  children: ProjectedNode[];
}

/** Parse Newick inputs with preserveOmittedBranchLengths to retain unknown edges. */
export function comparePhyloTrees(left: TreeNode, right: TreeNode): PhyloCompareResult {
  assertComparableTree(left, "left");
  assertComparableTree(right, "right");
  const leftRawLeaves = collectTreeLeaves(left);
  const rightRawLeaves = collectTreeLeaves(right);
  const leftDuplicateLeaves = duplicateLabels(leftRawLeaves);
  const rightDuplicateLeaves = duplicateLabels(rightRawLeaves);
  const leftLeaves = uniqueSorted(leftRawLeaves);
  const rightLeaves = uniqueSorted(rightRawLeaves);
  const rightSet = new Set(rightLeaves);
  const leftSet = new Set(leftLeaves);
  const commonLeaves = leftLeaves.filter((leaf) => rightSet.has(leaf));
  const commonSet = new Set(commonLeaves);
  const leftOnlyLeaves = leftLeaves.filter((leaf) => !rightSet.has(leaf));
  const rightOnlyLeaves = rightLeaves.filter((leaf) => !leftSet.has(leaf));
  const warnings: string[] = [];

  if (commonLeaves.length < 2) {
    warnings.push("Trees share fewer than 2 leaf labels, so topology cannot be compared.");
  }
  if (leftDuplicateLeaves.length > 0) {
    warnings.push(`Left tree contains duplicate leaf labels: ${leftDuplicateLeaves.join(", ")}.`);
  }
  if (rightDuplicateLeaves.length > 0) {
    warnings.push(`Right tree contains duplicate leaf labels: ${rightDuplicateLeaves.join(", ")}.`);
  }
  if (leftOnlyLeaves.length > 0) {
    warnings.push(`Only in left tree: ${leftOnlyLeaves.join(", ")}.`);
  }
  if (rightOnlyLeaves.length > 0) {
    warnings.push(`Only in right tree: ${rightOnlyLeaves.join(", ")}.`);
  }

  const leftSplits = collectRootedSplits(left, commonSet, commonLeaves.length);
  const rightSplits = collectRootedSplits(right, commonSet, commonLeaves.length);
  const leftMap = splitMap(leftSplits);
  const rightMap = splitMap(rightSplits);
  const leftKeys = uniqueSorted([...leftMap.keys()]);
  const rightKeys = uniqueSorted([...rightMap.keys()]);
  const rightKeySet = new Set(rightKeys);
  const leftKeySet = new Set(leftKeys);
  const sharedSplits = leftKeys.filter((key) => rightKeySet.has(key));
  const leftUniqueSplits = leftKeys.filter((key) => !rightKeySet.has(key));
  const rightUniqueSplits = rightKeys.filter((key) => !leftKeySet.has(key));
  const topologyDistance = leftUniqueSplits.length + rightUniqueSplits.length;
  const denominator = leftKeys.length + rightKeys.length;

  return {
    commonLeaves,
    leftOnlyLeaves,
    rightOnlyLeaves,
    leftDuplicateLeaves,
    rightDuplicateLeaves,
    leftSplits: leftKeys,
    rightSplits: rightKeys,
    sharedSplits,
    leftUniqueSplits,
    rightUniqueSplits,
    topologyDistance,
    normalizedTopologyDistance: denominator > 0 ? topologyDistance / denominator : 0,
    branchLengthDeltas: sharedSplits.map((key) => {
      const leftSplit = leftMap.get(key)!;
      const rightSplit = rightMap.get(key)!;
      return {
        clade: [...leftSplit.leaves],
        leftLength: leftSplit.branchLength,
        rightLength: rightSplit.branchLength,
        delta: leftSplit.branchLength === null || rightSplit.branchLength === null
          ? null : rightSplit.branchLength - leftSplit.branchLength,
      };
    }),
    warnings,
  };
}

function assertComparableTree(root: TreeNode, label: string): void {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const candidate = stack.pop();
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new TypeError(`${label} tree contains a malformed node.`);
    }
    if (seen.has(candidate)) {
      throw new Error(`${label} tree contains a cycle or shared node reference.`);
    }
    seen.add(candidate);
    const node = candidate as Partial<TreeNode>;
    if (typeof node.name !== "string" || !Array.isArray(node.children)) {
      throw new TypeError(`${label} tree contains a malformed node.`);
    }
    if (typeof node.branchLength !== "number" || !Number.isFinite(node.branchLength) || node.branchLength < 0) {
      throw new RangeError(`${label} tree branch lengths must be finite non-negative numbers.`);
    }
    for (const child of node.children) stack.push(child);
  }
}

function collectRootedSplits(root: TreeNode, commonSet: ReadonlySet<string>, commonCount: number): SplitInfo[] {
  const splits: SplitInfo[] = [];

  // Restrict the tree to shared leaves before collecting clades. Removing a
  // non-shared taxon can leave a degree-one internal path; suppressing that
  // path in the induced tree requires summing its edge lengths. Recording the
  // original nodes directly loses those lengths and reports false branch
  // deltas between otherwise identical restricted trees.
  function project(node: TreeNode): ProjectedNode | null {
    if (node.children.length === 0) {
      return commonSet.has(node.name)
        ? { leaves: [node.name], branchLength: node.branchLengthOmitted ? null : node.branchLength, children: [] }
        : null;
    }
    const children = node.children
      .map(project)
      .filter((child): child is ProjectedNode => child != null);
    if (children.length === 0) return null;
    if (children.length === 1) {
      const child = children[0];
      return {
        ...child,
        branchLength: child.branchLength === null || node.branchLengthOmitted
          ? null : child.branchLength + node.branchLength,
      };
    }
    return {
      leaves: uniqueSorted(children.flatMap((child) => child.leaves)),
      branchLength: node.branchLengthOmitted ? null : node.branchLength,
      children,
    };
  }

  function visit(node: ProjectedNode): void {
    if (node.leaves.length > 1 && node.leaves.length < commonCount) {
      splits.push({
        key: splitKey(node.leaves),
        leaves: node.leaves,
        branchLength: node.branchLength,
      });
    }
    for (const child of node.children) visit(child);
  }

  const projected = project(root);
  if (projected) visit(projected);
  return dedupeSplits(splits);
}

function splitMap(splits: readonly SplitInfo[]): Map<string, SplitInfo> {
  return new Map(splits.map((split) => [split.key, split]));
}

function dedupeSplits(splits: readonly SplitInfo[]): SplitInfo[] {
  const out = new Map<string, SplitInfo>();
  for (const split of splits) {
    if (!out.has(split.key)) out.set(split.key, split);
  }
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function splitKey(leaves: readonly string[]): string {
  return uniqueSorted(leaves).join("\u001f");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}
