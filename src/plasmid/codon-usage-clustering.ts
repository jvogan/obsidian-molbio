/**
 * codon-usage-clustering.ts — Cluster coding sequences by codon-bias similarity.
 *
 * Pure functions. Zero Obsidian, DOM, or filesystem imports — testable in Node.
 *
 * Pipeline:
 *   1. For each input CDS, compute a 64-d codon frequency vector. Each entry
 *      is the proportion of that codon among the sequence's *non-stop* codons.
 *      Stop codons (TAA / TAG / TGA) are dropped from the count. Codons that
 *      contain non-ACGT characters (e.g. ambiguity codes, gap dashes) are
 *      skipped, contributing only to the warning log.
 *   2. A symmetric pairwise distance matrix is computed where
 *      `D[i][j] = 1 - cos(v_i, v_j)`. The cosine similarity is computed on
 *      vectors after adding a per-codon pseudocount (default 0.001) so that
 *      sequences with empty or near-empty distributions never produce a
 *      divide-by-zero.
 *   3. UPGMA (average-linkage) hierarchical clustering builds the dendrogram
 *      from the distance matrix. The `height` of each internal node equals
 *      half the original distance between the merged clusters at the moment
 *      of the merge — the canonical UPGMA convention.
 *
 * Edge cases handled:
 *   - Zero sequences: returns an empty result (root is null-equivalent leaf).
 *   - One sequence: root is the single leaf.
 *   - Sequence length not divisible by 3: a warning is emitted; only the
 *     complete codons (floor(len / 3)) contribute to the frequency vector.
 *   - Empty codon vector after stop/ambiguous filtering: warning emitted, the
 *     pseudocount keeps cosine well-defined (distance becomes 0 vs another
 *     similarly-empty vector and high vs anything biased).
 *
 * Coupling considerations:
 *   - This module is intentionally independent of `codon-optimize.ts`. The
 *     viewer (`codon-cluster-modal.ts`) reuses the local registry's frequency
 *     tables for *host classification*, not the clustering itself. See
 *     `codon-usage-tables.ts` for each table's provenance.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface DendrogramNode {
  /** Unique ID — leaves use sequence id, internals use "n0", "n1", etc. */
  id: string;
  /** Name for leaves (sequence name); empty for internal nodes. */
  name: string;
  /** Children, empty for leaves. */
  children: DendrogramNode[];
  /** Distance/height of this node from the leaves (UPGMA: average linkage). */
  height: number;
  /** Number of leaves under this node. */
  leafCount: number;
}

export interface CodonClusteringResult {
  root: DendrogramNode;
  leafLabels: string[];
  /** [i][j] = distance between leaves[i] and leaves[j]. Symmetric, diag = 0. */
  distanceMatrix: number[][];
  /** id → 64-d codon frequency vector (proportions among complete non-stop codons). */
  codonFrequencies: Record<string, number[]>;
  warnings: string[];
}

export interface CodonClusteringInput {
  sequences: readonly { id: string; name: string; cds: string }[];
  /** Optional pseudocount to avoid zero divisions in cosine sim (default 0.001). */
  pseudocount?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Codon ordering
// ────────────────────────────────────────────────────────────────────────────

const NUCS: readonly string[] = ["A", "C", "G", "T"] as const;
const STOP_CODONS: ReadonlySet<string> = new Set(["TAA", "TAG", "TGA"]);

/**
 * Canonical 64-codon ordering used for every frequency vector. Iterates
 * lexicographically over A, C, G, T (e.g. AAA, AAC, AAG, AAT, ACA, ...). Stop
 * codons keep their slot in the vector and are simply zeroed out.
 */
export const CODON_ORDER: readonly string[] = (() => {
  const out: string[] = [];
  for (const a of NUCS) for (const b of NUCS) for (const c of NUCS) {
    out.push(`${a}${b}${c}`);
  }
  return out;
})();

const CODON_INDEX: ReadonlyMap<string, number> = (() => {
  const m = new Map<string, number>();
  CODON_ORDER.forEach((codon, idx) => m.set(codon, idx));
  return m;
})();

/** Public so tests / UI can render canonical ordering without re-deriving. */
export function codonIndex(codon: string): number {
  return CODON_INDEX.get(codon.toUpperCase()) ?? -1;
}

// ────────────────────────────────────────────────────────────────────────────
// Frequency vector
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute a 64-d codon frequency vector for a single CDS.
 *
 * Returned vector entries sum to 1.0 if the CDS has at least one valid
 * non-stop codon. Otherwise all entries are 0.
 *
 * Warnings (returned via output) cover:
 *   - Length not divisible by 3
 *   - All codons filtered out (sequence yields zero non-stop codons)
 *   - Codons containing non-ACGT characters
 */
export interface CodonFrequencyOutput {
  vector: number[];
  /** Total non-stop codons counted (denominator). */
  totalCounted: number;
  warnings: string[];
}

export function computeCodonFrequencies(
  id: string,
  cds: string,
): CodonFrequencyOutput {
  if (typeof id !== "string" || typeof cds !== "string") {
    throw new TypeError("Codon-frequency id and CDS must be strings.");
  }
  const seq = cds.toUpperCase().replace(/\s+/g, "");
  const warnings: string[] = [];
  const vector: number[] = new Array(64).fill(0);

  if (seq.length === 0) {
    warnings.push(`Sequence "${id}" is empty.`);
    return { vector, totalCounted: 0, warnings };
  }
  if (seq.length % 3 !== 0) {
    warnings.push(
      `Sequence "${id}" length (${seq.length} bp) is not a multiple of 3; ` +
      `using only the first ${seq.length - (seq.length % 3)} bp.`,
    );
  }

  const usableLen = seq.length - (seq.length % 3);
  let total = 0;
  let ambiguous = 0;

  for (let i = 0; i < usableLen; i += 3) {
    const codon = seq.slice(i, i + 3);
    if (STOP_CODONS.has(codon)) continue;
    const idx = CODON_INDEX.get(codon);
    if (idx === undefined) {
      ambiguous++;
      continue;
    }
    vector[idx]++;
    total++;
  }

  if (total === 0) {
    warnings.push(`Sequence "${id}" yielded no usable non-stop codons.`);
  }
  if (ambiguous > 0) {
    warnings.push(
      `Sequence "${id}" had ${ambiguous} codon${ambiguous === 1 ? "" : "s"} with ambiguous bases; ignored.`,
    );
  }

  if (total > 0) {
    for (let k = 0; k < 64; k++) vector[k] = vector[k] / total;
  }

  return { vector, totalCounted: total, warnings };
}

// ────────────────────────────────────────────────────────────────────────────
// Cosine distance
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cosine distance between two equal-length numeric vectors, with a per-element
 * pseudocount added before the dot product is computed. The pseudocount
 * stabilises near-zero vectors and ensures the metric is well-defined when
 * one or both inputs are degenerate.
 *
 * Returns a value in [0, 2]; in practice, with non-negative input vectors,
 * the value lies in [0, 1].
 */
export function cosineDistance(
  a: readonly number[],
  b: readonly number[],
  pseudocount: number,
): number {
  if (a.length !== b.length) {
    throw new Error(`cosineDistance: vector length mismatch (${a.length} vs ${b.length}).`);
  }
  if (!Number.isFinite(pseudocount) || pseudocount < 0) {
    throw new RangeError("cosineDistance: pseudocount must be a finite non-negative number.");
  }
  if (a.some((value) => !Number.isFinite(value)) || b.some((value) => !Number.isFinite(value))) {
    throw new RangeError("cosineDistance: vectors must contain only finite numbers.");
  }
  const pc = pseudocount;
  // Scale each augmented vector independently before accumulating. Cosine is
  // invariant to positive scaling, and this avoids squaring large-but-finite
  // values into Infinity (which would return NaN after Infinity /
  // Infinity).
  let scaleA = pc;
  let scaleB = pc;
  for (let i = 0; i < a.length; i++) {
    scaleA = Math.max(scaleA, Math.abs(a[i]));
    scaleB = Math.max(scaleB, Math.abs(b[i]));
  }
  if (scaleA === 0 || scaleB === 0) return 1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] / scaleA + pc / scaleA;
    const bi = b[i] / scaleB + pc / scaleB;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  if (na <= 0 || nb <= 0) return 1;
  const sim = dot / Math.sqrt(na * nb);
  // Numerical safety — clamp to [-1, 1] before subtracting from 1.
  const clamped = sim > 1 ? 1 : sim < -1 ? -1 : sim;
  const dist = 1 - clamped;
  // Floating-point noise can produce -1e-17; clamp to 0 to keep UPGMA happy.
  return dist < 0 ? 0 : dist;
}

// ────────────────────────────────────────────────────────────────────────────
// UPGMA
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a UPGMA dendrogram from a distance matrix and labelled leaves.
 *
 * Each internal node's `height` is the level at which the merge happens —
 * half the working distance between the two merged clusters at merge time.
 * Average-linkage updates use cluster sizes as weights:
 *
 *     d(merged, k) = (size_i * d(i, k) + size_j * d(j, k)) / (size_i + size_j)
 *
 * If `leaves` has length 0, this throws — callers must handle the empty case.
 * If `leaves` has length 1, the tree is just that single leaf node.
 */
export function buildUpgmaTree(
  leaves: readonly { id: string; name: string }[],
  distanceMatrix: readonly (readonly number[])[],
): DendrogramNode {
  if (leaves.length === 0) {
    throw new Error("buildUpgmaTree: at least one leaf is required.");
  }
  if (distanceMatrix.length !== leaves.length) {
    throw new Error(
      `buildUpgmaTree: matrix size ${distanceMatrix.length} does not match leaf count ${leaves.length}.`,
    );
  }
  const leafIds = new Set<string>();
  for (let idx = 0; idx < leaves.length; idx++) {
    const leaf = leaves[idx];
    if (!leaf || typeof leaf.id !== "string" || !leaf.id.trim()) {
      throw new Error(`buildUpgmaTree: leaf ${idx + 1} must have a non-empty id.`);
    }
    if (leafIds.has(leaf.id)) {
      throw new Error(`buildUpgmaTree: duplicate leaf id "${leaf.id}".`);
    }
    leafIds.add(leaf.id);
  }
  for (let row = 0; row < distanceMatrix.length; row++) {
    if (!Array.isArray(distanceMatrix[row]) || distanceMatrix[row].length !== leaves.length) {
      throw new Error(`buildUpgmaTree: matrix row ${row + 1} must contain ${leaves.length} values.`);
    }
    for (let col = 0; col < leaves.length; col++) {
      const distance = distanceMatrix[row][col];
      if (!Number.isFinite(distance) || distance < 0) {
        throw new Error(`buildUpgmaTree: distance [${row},${col}] must be finite and non-negative.`);
      }
      if (row === col && Math.abs(distance) > 1e-12) {
        throw new Error(`buildUpgmaTree: matrix diagonal [${row},${col}] must be zero.`);
      }
      if (col < row && Math.abs(distance - distanceMatrix[col][row]) > 1e-12) {
        throw new Error(`buildUpgmaTree: distance matrix must be symmetric at [${row},${col}].`);
      }
    }
  }

  // Single-leaf case: return the leaf as-is.
  if (leaves.length === 1) {
    return {
      id: leaves[0].id,
      name: leaves[0].name,
      children: [],
      height: 0,
      leafCount: 1,
    };
  }

  // Mutable working copy of the matrix.
  const n = leaves.length;
  const d: number[][] = distanceMatrix.map((row) => row.slice());
  const sizes: number[] = new Array(n).fill(1);
  const heights: number[] = new Array(n).fill(0);
  const nodes: DendrogramNode[] = leaves.map((leaf) => ({
    id: leaf.id,
    name: leaf.name,
    children: [],
    height: 0,
    leafCount: 1,
  }));
  const active: number[] = Array.from({ length: n }, (_, i) => i);
  let internalCounter = 0;
  const nextInternalId = (): string => {
    let id: string;
    do id = `n${internalCounter++}`; while (leafIds.has(id));
    leafIds.add(id);
    return id;
  };

  while (active.length > 1) {
    // Find the closest active pair.
    let minDist = Infinity;
    let minA = -1;
    let minB = -1;
    for (let ai = 0; ai < active.length; ai++) {
      for (let aj = ai + 1; aj < active.length; aj++) {
        const ci = active[ai];
        const cj = active[aj];
        const dist = d[ci][cj];
        if (dist < minDist) {
          minDist = dist;
          minA = ai;
          minB = aj;
        }
      }
    }
    const ci = active[minA];
    const cj = active[minB];
    const mergeHeight = minDist / 2;

    const merged: DendrogramNode = {
      id: nextInternalId(),
      name: "",
      // Stable child ordering: lower current height first, then lower id.
      // Keeps trees deterministic across runs with equal distances.
      children: pickChildren(nodes[ci], nodes[cj]),
      height: mergeHeight,
      leafCount: nodes[ci].leafCount + nodes[cj].leafCount,
    };

    // Update working distances using average linkage on cluster sizes.
    const sizeI = sizes[ci];
    const sizeJ = sizes[cj];
    const sizeNew = sizeI + sizeJ;
    for (const ck of active) {
      if (ck === ci || ck === cj) continue;
      // Convex interpolation avoids overflowing the intermediate products for
      // large finite distance matrices. It is algebraically identical to the
      // size-weighted average.
      const leftDistance = d[ci][ck];
      const rightDistance = d[cj][ck];
      const newDist = leftDistance
        + (rightDistance - leftDistance) * (sizeJ / sizeNew);
      if (!Number.isFinite(newDist) || newDist < 0) {
        throw new RangeError("buildUpgmaTree: distance update exceeded the finite numeric range.");
      }
      d[ci][ck] = newDist;
      d[ck][ci] = newDist;
    }

    nodes[ci] = merged;
    sizes[ci] = sizeNew;
    heights[ci] = mergeHeight;
    active.splice(minB, 1);
  }

  return nodes[active[0]];
}

function pickChildren(a: DendrogramNode, b: DendrogramNode): DendrogramNode[] {
  // Smaller height first; tie-break by id alphabetical. Deterministic.
  if (a.height < b.height) return [a, b];
  if (a.height > b.height) return [b, a];
  return a.id < b.id ? [a, b] : [b, a];
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cluster a set of CDS sequences by codon-bias cosine distance using UPGMA.
 *
 * Soft pre-conditions (warnings + sentinel/dedupe behaviour):
 *   - Invalid pseudocount → clamped to the default (0.001) with a warning.
 *   - Duplicate ids → first occurrence kept, subsequent duplicates dropped
 *     with a warning. The dendrogram keys leaves by id, so dedupe is required.
 *   - Empty input → sentinel root whose `leafCount` is 0.
 */
export function clusterByCodonUsage(
  input: CodonClusteringInput,
): CodonClusteringResult {
  if (!input || typeof input !== "object" || !Array.isArray(input.sequences)) {
    throw new TypeError("Codon clustering requires a sequences array.");
  }
  const warnings: string[] = [];

  const requestedPseudocount = input.pseudocount ?? 0.001;
  let pseudocount = requestedPseudocount;
  if (!Number.isFinite(requestedPseudocount) || requestedPseudocount < 0) {
    warnings.push(
      `Invalid pseudocount ${String(requestedPseudocount)}; clamped to default 0.001.`,
    );
    pseudocount = 0.001;
  }

  // Drop duplicates (keep first occurrence) so the dendrogram has unique leaf ids.
  const seenIds = new Set<string>();
  const sequences: { id: string; name: string; cds: string }[] = [];
  for (const seq of input.sequences) {
    if (
      !seq
      || typeof seq !== "object"
      || typeof seq.id !== "string"
      || !seq.id.trim()
      || typeof seq.name !== "string"
      || typeof seq.cds !== "string"
    ) {
      throw new TypeError("Each codon-clustering sequence requires string id, name, and cds fields.");
    }
    if (seenIds.has(seq.id)) {
      warnings.push(`Duplicate sequence id "${seq.id}" — keeping first occurrence.`);
      continue;
    }
    seenIds.add(seq.id);
    sequences.push(seq);
  }

  const frequencyEntries: Array<[string, number[]]> = [];
  const leafLabels: string[] = [];

  // Empty input → sentinel root.
  if (sequences.length === 0) {
    return {
      root: {
        id: "n0",
        name: "",
        children: [],
        height: 0,
        leafCount: 0,
      },
      leafLabels: [],
      distanceMatrix: [],
      codonFrequencies: {},
      warnings: warnings.length > 0 ? warnings : ["No sequences provided."],
    };
  }

  // ── Step 1: per-sequence codon frequency vector ─────────────────────────
  const vectors: number[][] = [];
  for (const seq of sequences) {
    const out = computeCodonFrequencies(seq.id, seq.cds);
    frequencyEntries.push([seq.id, out.vector]);
    vectors.push(out.vector);
    leafLabels.push(seq.id);
    if (out.warnings.length > 0) warnings.push(...out.warnings);
  }

  // ── Step 2: pairwise cosine distance matrix ─────────────────────────────
  const n = sequences.length;
  const distanceMatrix: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dist = cosineDistance(vectors[i], vectors[j], pseudocount);
      distanceMatrix[i][j] = dist;
      distanceMatrix[j][i] = dist;
    }
  }

  // ── Step 3: UPGMA tree ──────────────────────────────────────────────────
  const root = buildUpgmaTree(
    sequences.map((s) => ({ id: s.id, name: s.name })),
    distanceMatrix,
  );

  return {
    root,
    leafLabels,
    distanceMatrix,
    codonFrequencies: Object.fromEntries(frequencyEntries),
    warnings,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Outlier detection helper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Identify "outlier" leaves whose nearest-neighbour distance exceeds the
 * mean by more than `threshold * std-dev` of all leaf-to-nearest-leaf
 * distances. Threshold defaults to 1.5.
 *
 * Returned ids are in original leaf order.
 */
export function findCodonOutliers(
  result: CodonClusteringResult,
  threshold = 1.5,
): string[] {
  if (!result || typeof result !== "object") {
    throw new TypeError("findCodonOutliers: result must be a codon-clustering result.");
  }
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new RangeError("findCodonOutliers: threshold must be a finite non-negative number.");
  }
  const labels = result.leafLabels;
  const matrix = result.distanceMatrix;
  if (!Array.isArray(labels) || !Array.isArray(matrix) || matrix.length !== labels.length) {
    throw new Error("findCodonOutliers: distance matrix size must match the leaf-label count.");
  }
  const seenLabels = new Set<string>();
  for (let row = 0; row < labels.length; row++) {
    const label = labels[row];
    if (typeof label !== "string" || !label.trim()) {
      throw new Error(`findCodonOutliers: leaf label ${row + 1} must be a non-empty string.`);
    }
    if (seenLabels.has(label)) {
      throw new Error(`findCodonOutliers: duplicate leaf label "${label}".`);
    }
    seenLabels.add(label);
    if (!Array.isArray(matrix[row]) || matrix[row].length !== labels.length) {
      throw new Error(`findCodonOutliers: distance-matrix row ${row + 1} has the wrong length.`);
    }
    for (let col = 0; col < labels.length; col++) {
      const distance = matrix[row][col];
      if (!Number.isFinite(distance) || distance < 0 || distance > 1 + 1e-12) {
        throw new RangeError(
          `findCodonOutliers: distance [${row},${col}] must be finite and between 0 and 1.`,
        );
      }
      if (row === col && Math.abs(distance) > 1e-12) {
        throw new Error(`findCodonOutliers: matrix diagonal [${row},${col}] must be zero.`);
      }
      if (col < row && Math.abs(distance - matrix[col][row]) > 1e-12) {
        throw new Error(`findCodonOutliers: distance matrix must be symmetric at [${row},${col}].`);
      }
    }
  }
  if (labels.length < 3) return []; // statistics need at least 3 points
  const minDists: number[] = [];
  for (let i = 0; i < labels.length; i++) {
    let best = Infinity;
    for (let j = 0; j < labels.length; j++) {
      if (i === j) continue;
      if (matrix[i][j] < best) best = matrix[i][j];
    }
    minDists.push(best === Infinity ? 0 : best);
  }
  const mean = minDists.reduce((a, b) => a + b, 0) / minDists.length;
  const variance = minDists.reduce((a, b) => a + (b - mean) ** 2, 0) / minDists.length;
  const std = Math.sqrt(variance);
  if (std === 0) return [];
  const cutoff = mean + threshold * std;
  const outliers: string[] = [];
  for (let i = 0; i < labels.length; i++) {
    if (minDists[i] > cutoff) outliers.push(labels[i]);
  }
  return outliers;
}

// ────────────────────────────────────────────────────────────────────────────
// Tree traversal helpers (used by the renderer; pure)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Return all leaves of a dendrogram in stable left-to-right order.
 */
export function collectDendrogramLeaves(root: DendrogramNode): DendrogramNode[] {
  const out: DendrogramNode[] = [];
  const visit = (node: DendrogramNode) => {
    if (node.children.length === 0) {
      out.push(node);
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}
