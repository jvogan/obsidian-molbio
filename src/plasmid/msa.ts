/**
 * msa.ts — Multi-Sequence Alignment (MSA) via progressive alignment.
 *
 * Zero Obsidian imports. Pure functions testable in Node.
 *
 * Algorithm: ClustalW-like progressive alignment
 *   1. Pairwise distance matrix via Needleman-Wunsch
 *   2. UPGMA guide tree from distances
 *   3. Progressive alignment following guide tree (leaf→root)
 *      - Profile-to-profile: preserve both clusters through every merge
 *   4. Consensus + conservation statistics
 *
 * Complexity: O(N^2 * L^2) for N sequences of length L.
 * Input guard: N <= 50, each sequence <= 20,000 symbols, bounded pairwise DP cells.
 */

import { reverseComplement } from "./bio";
import { isVaultProgramPath } from "../vault-program-path";
import { AlignmentTraceWorkspace, needlemanWunschYielding, alignMsaProfileYielding, usesExactGlobalAlignmentBand, type AlignmentOptions, type AlignmentResult } from "./align";
import { formatNewick, formatNewickLabel, parseNewick, type TreeNode as NewickTreeNode } from "./phylo-render";
import { buildImportedTreeMetadata } from "./msa-tree";
import { prepareMsaInputs, applyMsaInputAdjustments, msaRowsWithReferenceFirst, type MsaInputAdjustment, type MsaSequenceInput } from "./msa-input-preparation";
import { emitMultiFasta } from "./fasta-export";
import { BLOSUM62 } from "./blosum62";
import { dnaIupacBaseMask } from "./iupac-match";
import { msaCompareResidues, msaColumnHasAmbiguity, msaConservationFraction, msaColumnConservationSymbol, msaIsDefiniteResidue } from "./msa-conservation";
import { consolidateReplacedResult, withAlignedRows } from "./replaced-spans";
import { formatMsaPercent, msaDirectComparison, type MsaDirectComparison } from "./msa-reference-stats";
import type { LocalModuleRunScope } from "../modules/local-modules";
export { msaConservationFraction, msaColumnConservationSymbol } from "./msa-conservation";
export { consolidateReplacedSpans, consolidateReplacedResult } from "./replaced-spans";

// Node built-ins used only by runExternalAligner.
// These are marked external by esbuild (via builtin-modules) and available in
// Electron (Obsidian's runtime). Only imported by name (no "node:" prefix) so
// the builtin-modules esbuild external list matches.
import { existsSync as _nodeExistsSync, realpathSync as _nodeRealpathSync } from "fs";
import { mkdtemp as _nodeMkdtemp, rm as _nodeRm, writeFile as _nodeWriteFile } from "fs/promises";
import { tmpdir as _nodeTmpdir } from "os";
import { delimiter as _nodePathDelimiter, join as _nodeJoin, resolve as _nodeResolve } from "path";

export const MAX_MSA_SEQUENCES = 50;
export const MAX_MSA_SEQUENCE_LENGTH = 20_000;
export const MAX_MSA_TOTAL_CHARS = 100_000;
/** Workbench bounds for external tools and aligned artifacts, not tool maxima.
 * 1M residue/gap characters leaves headroom for headers, Clustal/Stockholm
 * layout and stderr within the local-module runner's 25 MiB output cap.
 * No quadratic built-in DP work is performed by external preflight.
 */
export const MAX_EXTERNAL_MSA_SEQUENCE_LENGTH = 100_000;
export const MAX_EXTERNAL_MSA_TOTAL_CHARS = 1_000_000;
export type MsaBudgetBackend = "builtin" | "external";

export function msaSequenceLimits(backend: MsaBudgetBackend = "builtin"): { maxLength: number; maxTotal: number } {
  return backend === "builtin"
    ? { maxLength: MAX_MSA_SEQUENCE_LENGTH, maxTotal: MAX_MSA_TOTAL_CHARS }
    : { maxLength: MAX_EXTERNAL_MSA_SEQUENCE_LENGTH, maxTotal: MAX_EXTERNAL_MSA_TOTAL_CHARS };
}

export const MAX_MSA_PAIRWISE_CELLS = (MAX_MSA_SEQUENCE_LENGTH + 1) ** 2;
/** Allows three 20 kb inputs (1,200,120,003 cells), while bounding batch work. */
export const MAX_MSA_TOTAL_PAIRWISE_CELLS = 1_250_000_000;
/**
 * Maximum pairwise DP work allowed on the UI thread when the alignment Worker
 * is unavailable. The normal Worker path still accepts the broader 1.25B-cell
 * input budget above; this lower ceiling only protects the emergency fallback.
 */
export const MAX_MSA_MAIN_THREAD_FALLBACK_CELLS = 5_000_000;

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export type MsaConsensusThreshold = "plurality" | 50 | 70 | 90 | 100;

export function savedConsensusThreshold(value: unknown): MsaConsensusThreshold {
  const number = typeof value === "string" ? Number(value) : value;
  return number === 50 || number === 70 || number === 90 || number === 100 ? number : "plurality";
}

export interface MsaInput {
  /** Named sequences to align (at least 2, typically 3+). */
  sequences: (MsaSequenceInput & { region?: { start: number; end: number } })[];
  /** Biological alphabet used for validation and consensus semantics. Auto-detected when omitted. */
  alphabet?: MsaAlphabet;
  /** Name of the input aligned as row 1, which anchors strand and origin; default the first input. */
  reference?: string;
  /** Alignment scoring options (passed to pairwise NW). */
  options?: AlignmentOptions;
  /** Minimum per-column support required to call a consensus residue. Default: "plurality". */
  consensusThreshold?: MsaConsensusThreshold;
  /** Optional progress callback called after each pairwise computation. */
  onProgress?: (done: number, total: number) => void;
  /** Pairwise and profile work, including fractional DP rows in long merges. */
  onAlignmentProgress?: (progress: MsaProgress) => void;
  /**
   * Optional abort signal. When aborted, `progressiveAlign` throws a DOMException
   * named `AbortError` at the next bounded DP slice, including profile merges.
   */
  signal?: AbortSignal;
}

/** Inclusive source coordinates; a wrapped fragment is linear once extracted. */
export function extractMsaRegion(sequence: string, region: { start: number; end: number }, circular = false): string {
  const bases = sequence.replace(/[\s.-]/g, "");
  const { start, end } = region;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 1 || end < 1 || start > bases.length || end > bases.length) {
    throw new Error(`Region must stay within 1..${bases.length.toLocaleString()}.`);
  }
  if (start > end && !circular) {
    throw new Error(`A linear template cannot cross the origin; enter ${end}..${start} for the ascending region.`);
  }
  return start > end ? bases.slice(start - 1) + bases.slice(0, end) : bases.slice(start - 1, end);
}

/** Resolve the UI and agent route's alphabet and built-in scoring together. */
export function resolveMsaConfiguration(
  sequences: MsaInput["sequences"], alphabet?: MsaAlphabet | null, options?: AlignmentOptions,
): { alphabet: MsaAlphabet; options: AlignmentOptions | undefined } {
  if (alphabet != null && alphabet !== "dna" && alphabet !== "protein") {
    throw new Error('Alphabet must be "dna" or "protein".');
  }
  const resolved = alphabet ?? detectMsaAlphabet(sequences);
  assertMsaAlphabet(sequences, resolved);
  return {
    alphabet: resolved,
    options: resolved === "protein"
      ? { scoringMatrix: BLOSUM62, matchScore: 1, mismatchPenalty: 0, ...options }
      : options,
  };
}

export interface MsaProgress {
  phase: "prepare" | "pairs" | "merges";
  /** Completed inputs, pairs or profile merges, including the current work's fraction. */
  done: number;
  total: number;
  /** Monotone overall fraction across preparation, pairs and merges. */
  fraction: number;
}

export type MsaTreeSource = "guide" | "derived" | "imported";
export type MsaAlphabet = "dna" | "protein";
export type MsaTreeDistanceMetric =
  | "pairwise-alignment-identity"
  | "pairwise-overlap-identity"
  | "aligned-column-p-distance"
  | "imported-newick";

export interface MsaTreeMetadata {
  /** `guide` trees drive progressive alignment; `derived` trees summarize pre-aligned output. */
  source: MsaTreeSource;
  /** Tree construction method. */
  method: "UPGMA" | "imported";
  /** Distance model used before clustering. */
  distanceMetric: MsaTreeDistanceMetric;
  /** Newick tree. Mirrors `MsaResult.guideTree` for compatibility. */
  newick: string;
  /** Leaf labels in original alignment/input order. */
  labels: string[];
  leafCount: number;
  /** Non-fatal validation or provenance warnings for this tree artifact. */
  warnings: string[];
}

export interface MsaResult {
  /** Notices retain direct answers separately from the shared grid's statistics. */
  directComparisons?: MsaDirectComparison[];
  /** Applied strand and origin for each DNA input, in input order. */
  inputAdjustments?: MsaInputAdjustment[];
  /** Aligned sequences (with gap '-' characters), in input order. */
  aligned: MsaSequenceInput[];
  /** Biological alphabet used to align and interpret the consensus. */
  alphabet: MsaAlphabet;
  /**
   * Consensus sequence.
   * DNA ties use an IUPAC ambiguity symbol; protein ties use `X`.
   */
  consensus: string;
  /** Per-column conservation (0-1); columns with ambiguity carry no evidence (0). Gaps retain their penalty. */
  conservation: number[];
  /** Fraction fully conserved across every row, excluding columns containing ambiguity. */
  identity: number;
  /** Columns excluded from identity/conservation percentages; absent when zero. */
  ambiguousPositions?: number;
  /** Guide tree (UPGMA) used to determine alignment order, Newick format. */
  guideTree: string;
  /**
   * Explicit tree artifact metadata. Optional for compatibility with older
   * result objects that only carried `guideTree`.
   */
  treeMetadata?: MsaTreeMetadata;
}

export interface MsaPairwiseWorkEstimate {
  totalCells: number;
  largestPairCells: number;
  largestPair: readonly [number, number] | null;
}

const MSA_PROTEIN_ALPHABET = new Set("ACDEFGHIKLMNPQRSTVWYBJOUXZ*");
const DNA_IUPAC_BY_MASK: Readonly<Record<number, string>> = {
  1: "A",
  2: "C",
  3: "M",
  4: "G",
  5: "R",
  6: "S",
  7: "V",
  8: "T",
  9: "W",
  10: "Y",
  11: "H",
  12: "K",
  13: "D",
  14: "B",
  15: "N",
};

function normalizedAlphabetCharacters(sequence: string): string[] {
  const residues = sequence.replace(/[\s.-]/g, "");
  if (/[^\x00-\x7F]/.test(residues)) throw new Error("MSA input contains non-ASCII sequence characters.");
  return [...residues.toUpperCase()];
}

function msaDnaBaseMask(symbol: string): number | null {
  // Treat RNA uracil as the thymine possibility for nucleotide alignment.
  return symbol === "U" ? 0b1000 : dnaIupacBaseMask(symbol);
}

function invalidAlphabetSymbols(
  sequences: readonly { sequence: string }[],
  alphabet: MsaAlphabet,
): string[] {
  const invalid = new Set<string>();
  for (const entry of sequences) {
    for (const symbol of normalizedAlphabetCharacters(entry.sequence)) {
      const valid = alphabet === "dna"
        ? msaDnaBaseMask(symbol) !== null
        : MSA_PROTEIN_ALPHABET.has(symbol);
      if (!valid) invalid.add(symbol);
    }
  }
  return [...invalid].sort();
}

/**
 * Infer the biological alphabet without treating valid DNA IUPAC ambiguity
 * symbols (R/Y/S/W/K/M/B/D/H/V) as amino-acid evidence.
 *
 * A sequence set made entirely from the DNA/RNA IUPAC alphabet is nucleotide.
 * Otherwise it is protein only when every non-gap character belongs to the
 * canonical/extended amino-acid alphabet.
 */
export function detectMsaAlphabet(
  sequences: readonly { sequence: string }[],
): MsaAlphabet {
  const chars = sequences.flatMap((entry) => normalizedAlphabetCharacters(entry.sequence));
  if (chars.length === 0) {
    throw new Error("Cannot detect an MSA alphabet from blank sequences.");
  }
  if (chars.every((symbol) => msaDnaBaseMask(symbol) !== null)) return "dna";
  if (chars.every((symbol) => MSA_PROTEIN_ALPHABET.has(symbol))) return "protein";
  const invalid = [...new Set(
    chars.filter(
      (symbol) => msaDnaBaseMask(symbol) === null && !MSA_PROTEIN_ALPHABET.has(symbol),
    ),
  )].sort();
  throw new Error(
    `MSA input contains unsupported sequence symbol${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}.`,
  );
}

/**
 * Reader-facing nucleotide alphabet label for an alignment.
 *
 * The alignment engine intentionally groups DNA and RNA under its nucleotide
 * (`dna`) scoring mode. Presentation must still distinguish thymine-only DNA,
 * uracil-only RNA, and a genuinely mixed T/U alignment. Alignments containing
 * neither discriminator remain honestly labelled "Nucleic acid".
 */
export function formatMsaAlphabetLabel(
  sequences: readonly { sequence: string }[],
  alphabet: MsaAlphabet,
): "DNA" | "RNA" | "Mixed nucleic acid" | "Nucleic acid" | "Protein" {
  if (alphabet === "protein") return "Protein";
  let hasThymine = false;
  let hasUracil = false;
  for (const entry of sequences) {
    const normalized = entry.sequence.toUpperCase();
    if (normalized.includes("T")) hasThymine = true;
    if (normalized.includes("U")) hasUracil = true;
    if (hasThymine && hasUracil) return "Mixed nucleic acid";
  }
  if (hasThymine) return "DNA";
  if (hasUracil) return "RNA";
  return "Nucleic acid";
}

export function assertMsaAlphabet(
  sequences: readonly { sequence: string }[],
  alphabet: MsaAlphabet,
): void {
  if (alphabet !== "dna" && alphabet !== "protein") {
    throw new Error(`MSA alphabet must be "dna" or "protein"; got ${JSON.stringify(alphabet)}.`);
  }
  const invalid = invalidAlphabetSymbols(sequences, alphabet);
  if (invalid.length === 0) return;
  const unit = alphabet === "dna" ? "DNA/RNA IUPAC" : "protein";
  throw new Error(
    `MSA ${unit} mode does not support symbol${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}.`,
  );
}

export function assertMsaSequenceBudgets(
  sequences: readonly { sequence: string }[],
  backend: MsaBudgetBackend = "builtin",
): number[] {
  const { maxLength, maxTotal } = msaSequenceLimits(backend);
  if (!Array.isArray(sequences)) {
    throw new TypeError("MSA sequences must be an array.");
  }
  if (sequences.length < 2) {
    throw new Error("MSA requires at least 2 sequences.");
  }
  if (sequences.length > MAX_MSA_SEQUENCES) {
    throw new Error(
      `Too many sequences (${sequences.length}). Maximum is ${MAX_MSA_SEQUENCES}.`,
    );
  }
  const lengths = sequences.map((entry, idx) => {
    if (!entry || typeof entry.sequence !== "string") {
      throw new Error(`MSA sequence ${idx + 1} must include a sequence string.`);
    }
    if (entry.sequence.replace(/[\s.-]/g, "").length === 0) {
      throw new Error(
        `MSA sequence ${idx + 1} is blank. Remove it or provide sequence bases before alignment.`,
      );
    }
    if (entry.sequence.length > maxLength) {
      throw new Error(
        `MSA sequence ${idx + 1} exceeds the ${maxLength.toLocaleString()}-symbol limit (${entry.sequence.length.toLocaleString()} symbols).`,
      );
    }
    return entry.sequence.length;
  });
  const totalChars = lengths.reduce((sum, len) => sum + len, 0);
  if (totalChars > maxTotal) {
    throw new Error(
      `Total input size (${totalChars} characters) exceeds the ${maxTotal.toLocaleString()}-character limit.`,
    );
  }
  if (backend === "external") return lengths;
  const work = estimateMsaPairwiseWorkFromLengths(lengths);
  if (work.largestPairCells > MAX_MSA_PAIRWISE_CELLS && work.largestPair) {
    throw new Error(
      `MSA pair ${work.largestPair[0] + 1}/${work.largestPair[1] + 1} is too large (${work.largestPairCells} DP cells). Maximum is ${MAX_MSA_PAIRWISE_CELLS}.`,
    );
  }
  if (work.totalCells > MAX_MSA_TOTAL_PAIRWISE_CELLS) {
    throw new Error(
      `MSA input is too large (${work.totalCells} total pairwise DP cells). Maximum is ${MAX_MSA_TOTAL_PAIRWISE_CELLS}.`,
    );
  }
  return lengths;
}

function assertUniqueMsaNames(sequences: readonly { name: string }[]): void {
  const seen = new Set<string>();
  for (let idx = 0; idx < sequences.length; idx++) {
    const rawName = sequences[idx]?.name;
    if (typeof rawName !== "string" || rawName.trim().length === 0) {
      throw new Error(`MSA sequence ${idx + 1} must include a non-empty name.`);
    }
    const name = rawName.trim();
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(rawName)) {
      throw new Error(`MSA sequence name ${idx + 1} contains a control character.`);
    }
    if (seen.has(name)) {
      throw new Error(`MSA sequence names must be unique; duplicate name "${name}".`);
    }
    seen.add(name);
  }
}

function estimateMsaPairwiseWorkFromLengths(
  lengths: readonly number[],
): MsaPairwiseWorkEstimate {
  let totalCells = 0;
  let largestPairCells = 0;
  let largestPair: readonly [number, number] | null = null;
  for (let i = 0; i < lengths.length; i++) {
    for (let j = i + 1; j < lengths.length; j++) {
      const cells = (lengths[i] + 1) * (lengths[j] + 1);
      totalCells += cells;
      if (cells > largestPairCells) {
        largestPairCells = cells;
        largestPair = [i, j];
      }
    }
  }
  return { totalCells, largestPairCells, largestPair };
}

/** Estimate exact pairwise DP work after applying the normal MSA input guards. */
export function estimateMsaPairwiseWork(
  sequences: readonly { sequence: string }[],
): MsaPairwiseWorkEstimate {
  const lengths = assertMsaSequenceBudgets(sequences);
  return estimateMsaPairwiseWorkFromLengths(lengths);
}

/**
 * Refuse a large synchronous fallback while preserving small alignments when a
 * browser Worker cannot start. Returns the estimated cells for diagnostics.
 */
export function assertMsaMainThreadFallbackSafe(
  sequences: readonly { sequence: string }[],
): number {
  const work = estimateMsaPairwiseWork(sequences);
  if (work.totalCells <= MAX_MSA_MAIN_THREAD_FALLBACK_CELLS) {
    return work.totalCells;
  }
  throw new Error(
    `Built-in alignment needs the background Worker for this input (${work.totalCells.toLocaleString()} pairwise alignment cells; safe main-thread limit ${MAX_MSA_MAIN_THREAD_FALLBACK_CELLS.toLocaleString()}). `
      + "Click Align again to restart the Worker. If it stays unavailable, align fewer or shorter sequences, or choose an installed external aligner.",
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Internal: UPGMA tree node
// ────────────────────────────────────────────────────────────────────────────

interface TreeNode {
  /** Leaf index (into original sequences array), or -1 for internal nodes. */
  leafIndex: number;
  left: TreeNode | null;
  right: TreeNode | null;
  /** Branch length to parent. */
  distance: number | null;
  /** Display label (sequence name for leaves, empty for internal). */
  label: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Newick serialisation
// ────────────────────────────────────────────────────────────────────────────

function formatTreeDistance(distance: number): string {
  if (!Number.isFinite(distance)) {
    throw new Error(`MSA tree branch length must be finite; got ${distance}.`);
  }
  if (distance < 0) {
    throw new Error(`MSA tree branch length must be non-negative; got ${distance}.`);
  }
  const safeDistance = Object.is(distance, -0) ? 0 : distance;
  return safeDistance.toFixed(4);
}

function toNewick(node: TreeNode): string {
  const branch = node.distance === null ? "" : `:${formatTreeDistance(node.distance)}`;
  if (node.left === null || node.right === null) {
    // Leaf
    return `${formatNewickLabel(node.label)}${branch}`;
  }
  return `(${toNewick(node.left)},${toNewick(node.right)})${branch}`;
}

function buildTreeMetadata(
  root: TreeNode,
  labels: string[],
  source: MsaTreeSource,
  distanceMetric: MsaTreeDistanceMetric,
): MsaTreeMetadata {
  const newick = `${toNewick(root)};`;
  return {
    source,
    method: "UPGMA",
    distanceMetric,
    newick,
    labels: [...labels],
    leafCount: labels.length,
    warnings: [],
  };
}

// ────────────────────────────────────────────────────────────────────────────
// UPGMA
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a UPGMA guide tree from a symmetric distance matrix.
 * Returns the root node.
 */
function upgma(names: string[], distMatrix: number[][]): TreeNode {
  const n = names.length;

  // Copy distance matrix into a mutable 2D array
  const d: number[][] = distMatrix.map((row) => [...row]);
  // Average only observed distances between the original leaves of two clusters.
  const observed = d.map((row) => row.map((distance) => Number(Number.isFinite(distance))));
  // Track the current node for each cluster
  const nodes: TreeNode[] = names.map((name, i) => ({
    leafIndex: i,
    left: null,
    right: null,
    distance: 0,
    label: name,
  }));
  // Active cluster indices
  const active: number[] = Array.from({ length: n }, (_, i) => i);

  // Height of each node (distance from that node's level to its children)
  const heights: number[] = new Array(n).fill(0);

  while (active.length > 1) {
    // Find the pair with the smallest distance
    let minDist = Infinity;
    let minI = -1;
    let minJ = -1;
    for (let ai = 0; ai < active.length; ai++) {
      for (let aj = ai + 1; aj < active.length; aj++) {
        const ci = active[ai];
        const cj = active[aj];
        if (d[ci][cj] < minDist) {
          minDist = d[ci][cj];
          minI = ai;
          minJ = aj;
        }
      }
    }

    const measured = minI >= 0;
    if (!measured) {
      // Connect the remaining components for profile alignment in canonical
      // order. There is no measured distance for these branches.
      minI = 0;
      minJ = 1;
    }
    const ci = active[minI];
    const cj = active[minJ];

    // Merge ci and cj into a new node
    const mergeHeight = measured ? minDist / 2 : Math.max(heights[ci], heights[cj]);
    const merged: TreeNode = {
      leafIndex: -1,
      left: nodes[ci],
      right: nodes[cj],
      distance: 0, // will be set by parent merge
      label: "",
    };
    // Set branch lengths (distance from this node down to child)
    nodes[ci].distance = measured ? nonNegativeUpgmaBranch(mergeHeight, heights[ci]) : null;
    nodes[cj].distance = measured ? nonNegativeUpgmaBranch(mergeHeight, heights[cj]) : null;

    // New cluster occupies index ci
    nodes[ci] = merged;
    heights[ci] = mergeHeight;

    // Update distances from new cluster to all other active clusters
    for (const ck of active) {
      if (ck === ci || ck === cj) continue;
      const countI = observed[ci][ck];
      const countJ = observed[cj][ck];
      const count = countI + countJ;
      const sum = (countI ? d[ci][ck] * countI : 0) + (countJ ? d[cj][ck] * countJ : 0);
      const newDist = count ? sum / count : NaN;
      d[ci][ck] = newDist;
      d[ck][ci] = newDist;
      observed[ci][ck] = count;
      observed[ck][ci] = count;
    }

    // Remove cj from active list
    active.splice(minJ, 1);
    // minI is still in active (now represents the merged cluster)
  }

  const root = nodes[active[0]];
  root.distance = 0;
  return root;
}

/**
 * UPGMA merge heights are monotone in exact arithmetic. Floating-point
 * weighted averages can nevertheless put a parent a few ulps below a child,
 * yielding a microscopic negative branch that the Newick safety boundary
 * correctly rejects. Normalize only roundoff-scale inversions; a material
 * inversion remains an internal scientific error instead of being hidden.
 */
function nonNegativeUpgmaBranch(parentHeight: number, childHeight: number): number {
  const branch = parentHeight - childHeight;
  if (branch >= 0) return branch;
  const tolerance = 16 * Number.EPSILON * Math.max(1, Math.abs(parentHeight), Math.abs(childHeight));
  if (branch >= -tolerance) return 0;
  throw new Error(
    `UPGMA produced a non-monotone merge height (${parentHeight} below child ${childHeight}).`,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Guide tree traversal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Perform a post-order traversal of the guide tree and return a merge
 * order as a list of [leftLeaves[], rightLeaves[]] pairs (bottom-up).
 */
function getMergeOrder(node: TreeNode): Array<{ left: number[]; right: number[] }> {
  const result: Array<{ left: number[]; right: number[] }> = [];

  function getLeaves(n: TreeNode): number[] {
    if (n.leafIndex >= 0) return [n.leafIndex];
    return [...getLeaves(n.left!), ...getLeaves(n.right!)];
  }

  function traverse(n: TreeNode): void {
    if (n.leafIndex >= 0) return; // leaf — nothing to merge
    traverse(n.left!);
    traverse(n.right!);
    result.push({ left: getLeaves(n.left!), right: getLeaves(n.right!) });
  }

  traverse(node);
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// Consensus helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a per-column consensus from a set of aligned sequences.
 * Returns the consensus string (most common non-gap char, or '-' if all gaps).
 *
 * Hot path: accumulates per-column chars into an array and joins once at the
 * end to avoid quadratic string concatenation.
 */
const CONSENSUS_ASCII_COUNTS = new Int32Array(26);

function buildConsensus(aligned: string[]): string {
  const numSeqs = aligned.length;
  if (numSeqs === 0) return "";
  const len = aligned[0].length;
  const out: string[] = new Array(len);
  const counts = CONSENSUS_ASCII_COUNTS;

  for (let col = 0; col < len; col++) {
    let hasNonAsciiLetter = false;
    let totalNonGap = 0;
    for (let s = 0; s < numSeqs; s++) {
      const code = aligned[s].charCodeAt(col);
      if (code === 45) continue; // '-'
      const idx = code - 65;
      if (idx >= 0 && idx < 26) {
        counts[idx]++;
        totalNonGap++;
      } else {
        hasNonAsciiLetter = true;
        break;
      }
    }

    if (!hasNonAsciiLetter) {
      if (totalNonGap === 0) {
        out[col] = "-";
      } else {
        let bestIdx = 0;
        let bestCount = 0;
        for (let i = 0; i < 26; i++) {
          const c = counts[i];
          if (c > bestCount) {
            bestCount = c;
            bestIdx = i;
          }
          counts[i] = 0;
        }
        out[col] = String.fromCharCode(65 + bestIdx);
      }
      continue;
    }

    // Reset scratch counts and fall back to general key counting for columns
    // containing non-A..Z symbols (e.g., '*' stop codons or lowercase chars).
    counts.fill(0);
    const mapCounts: Record<string, number> = {};
    for (let s = 0; s < numSeqs; s++) {
      const ch = aligned[s][col];
      if (ch !== "-") {
        mapCounts[ch] = (mapCounts[ch] ?? 0) + 1;
      }
    }
    const keys = Object.keys(mapCounts);
    if (keys.length === 0) {
      out[col] = "-";
    } else {
      // Most common, alphabetically on ties
      keys.sort((a, b) => {
        const diff = (mapCounts[b] ?? 0) - (mapCounts[a] ?? 0);
        return diff !== 0 ? diff : a.localeCompare(b);
      });
      out[col] = keys[0];
    }
  }
  return out.join("");
}

/**
 * Strip gap characters from a string to recover the "ungapped" sequence.
 */
function stripGaps(s: string): string {
  return s.replace(/-/g, "");
}

interface BackboneAnchor { a: number; b: number; length: number }

function isUpperAcgtCode(code: number): boolean {
  return code === 65 || code === 67 || code === 71 || code === 84;
}

/** Collect all unique exact 20-mers (A/C/G/T only) and their 0-based offsets (-1 if repeated). */
function buildUniqueWords20(sequence: string): Map<string, number> {
  const k = 20;
  const words = new Map<string, number>();
  const len = sequence.length;
  if (len < k) return words;
  let validRun = 0;
  for (let i = 0; i < len; i++) {
    if (isUpperAcgtCode(sequence.charCodeAt(i))) {
      validRun++;
      if (validRun >= k) {
        const at = i - k + 1;
        const word = sequence.slice(at, i + 1);
        words.set(word, words.has(word) ? -1 : at);
      }
    } else {
      validRun = 0;
    }
  }
  return words;
}

/** Unique definite 20-mers verify exact seeds. Nearby collinear seeds can
 * support a backbone through small variants; only their exact bases are fixed. */
export function sharedBackboneAnchors(a: string, b: string, depth?: [number[], number[]]): BackboneAnchor[] {
  const minimum = 200;
  if (Math.min(a.length, b.length) < minimum) return [];
  return sharedBackboneAnchorsWithWords(a, b, buildUniqueWords20(a), buildUniqueWords20(b), depth);
}

function sharedBackboneAnchorsWithWords(
  a: string,
  b: string,
  aw: Map<string, number>,
  bw: Map<string, number>,
  depth?: [number[], number[]],
): BackboneAnchor[] {
  const k = 20, minimum = 200;
  if (Math.min(a.length, b.length) < minimum) return [];
  // Shared unique words cover [first, last) of each exact block; the bases
  // outside match by extension only.
  const anchors: (BackboneAnchor & { first: number; last: number })[] = [];
  const ends = new Map<number, number>();
  for (const [word, i] of aw) {
    const j = bw.get(word);
    if (i < 0 || j === undefined || j < 0 || i < (ends.get(j - i) ?? 0)) continue;
    let startA = i, startB = j, endA = i + k, endB = j + k;
    while (startA > 0 && startB > 0) {
      const ca = a.charCodeAt(startA - 1);
      if (ca !== b.charCodeAt(startB - 1) || !isUpperAcgtCode(ca)) break;
      startA--; startB--;
    }
    while (endA < a.length && endB < b.length) {
      const ca = a.charCodeAt(endA);
      if (ca !== b.charCodeAt(endB) || !isUpperAcgtCode(ca)) break;
      endA++; endB++;
    }
    let last = endA - k;
    while (last > i && (aw.get(a.slice(last, last + k)) !== last || bw.get(a.slice(last, last + k)) !== last + j - i)) last--;
    ends.set(j - i, endA);
    anchors.push({ a: startA, b: startB, length: endA - startA, first: i, last: last + k });
  }
  anchors.sort((x, y) => x.a - y.a || x.b - y.b);
  // Chain verified seeds through small variants and short indels, so a
  // substitution cannot erase a block, without linking unrelated seeds.
  // Exact extension can carry two blocks a few bases past their junction:
  // overlapping bases count once.
  const overlap = (before: { a: number; b: number }, endA: number, endB: number) =>
    Math.max(0, endA - before.a, endB - before.b);
  const support: number[] = [], parent: number[] = [], starts: number[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    support[i] = anchor.length; parent[i] = -1; starts[i] = i;
    for (let j = 0; j < i; j++) {
      const before = anchors[j];
      const da = anchor.a - before.a - before.length, db = anchor.b - before.b - before.length;
      const shared = overlap(anchor, before.a + before.length, before.b + before.length);
      if (anchor.a <= before.a || anchor.b <= before.b || shared >= anchor.length || Math.max(da, db) > 32 || Math.abs(da - db) > 12) continue;
      const first = anchors[starts[j]];
      const span = Math.max(anchor.a + anchor.length - first.a, anchor.b + anchor.length - first.b);
      const score = support[j] + anchor.length - shared;
      if (score >= 0.9 * span && score > support[i]) {
        support[i] = score; parent[i] = j; starts[i] = starts[j];
      }
    }
  }
  // Select supported chains as units. Selecting their seeds independently
  // could keep half a real block plus a crossing repeat with a larger score.
  // A chain needs 40 bases, but a lone seed is verified by its own unique
  // word: a 20 bp primer site far from any other shared block stays.
  const extended = new Set(parent.filter(i => i >= 0));
  const candidates = anchors.flatMap((anchor, i) => {
    if ((support[i] < 2 * k && parent[i] >= 0) || extended.has(i)) return [];
    const seeds: typeof anchors = [];
    for (let j = i; j >= 0; j = parent[j]) seeds.push(anchors[j]);
    seeds.reverse();
    return [{ a: seeds[0].a, b: seeds[0].b, endA: anchor.a + anchor.length,
      endB: anchor.b + anchor.length, length: support[i], seeds }];
  }).sort((x, y) => x.a - y.a || x.b - y.b);
  // Blocks chain across a gap of any length, so a containment or a large
  // insertion keeps both of its flanks.
  const scores: number[] = [], previous: number[] = [];
  let best = -1;
  for (let i = 0; i < candidates.length; i++) {
    const anchor = candidates[i];
    scores[i] = anchor.length; previous[i] = -1;
    for (let j = 0; j < i; j++) {
      const before = candidates[j], shared = overlap(anchor, before.endA, before.endB);
      if (before.a < anchor.a && before.b < anchor.b && before.endA < anchor.endA && before.endB < anchor.endB
        && shared < Math.min(before.length, anchor.length) / 2
        && scores[j] + anchor.length - shared > scores[i]) { scores[i] = scores[j] + anchor.length - shared; previous[i] = j; }
    }
    if (best < 0 || scores[i] > scores[best]) best = i;
  }
  const chain: (typeof anchors[number] & { support: number })[][] = [];
  while (best >= 0) { chain.push(candidates[best].seeds.map(seed => ({ ...seed, support: candidates[best].length }))); best = previous[best]; }
  // Overlapping bases go to the block whose unique words cover them, else
  // to the block whose bases more profile rows hold (`depth`: rows with a
  // residue at each position), else to the better-supported block, in
  // either input order or strand.
  const out: typeof chain[number] = [];
  const deep = (x: BackboneAnchor, from: number, length: number) => {
    let total = 0;
    for (let i = from; depth && i < from + length; i++) total += depth[0][x.a + i] + depth[1][x.b + i];
    return total;
  };
  for (const seed of chain.reverse().flat()) {
    const before = out[out.length - 1], next = { ...seed };
    const shared = before ? overlap(next, before.a + before.length, before.b + before.length) : 0;
    const tail = before && before.a + before.length - before.last >= shared, head = next.first - next.a >= shared;
    const depths = shared ? [deep(before, before.length - shared, shared), deep(next, 0, shared)] : [];
    if (shared && before.length > shared && (tail !== head ? tail
      : depths[0] !== depths[1] ? depths[0] < depths[1] : before.support < next.support)) before.length -= shared;
    else { next.a += shared; next.b += shared; next.length -= shared; }
    if (next.length > 0) out.push(next);
  }
  return out.map(({ a, b, length }) => ({ a, b, length }));
}

/** A consensus can split a block that two input rows share, because rows
 * outside the block vote in its columns. Each base pair that unique words
 * verified between a row of each group votes twice, each consensus anchor
 * base three times; the heaviest collinear set is fixed. Containment
 * refinement balances independent pairs without duplicating consensus evidence. */
function carryRowAnchors(consensusAnchors: BackboneAnchor[], rowAnchors: (BackboneAnchor[] | undefined)[][],
  groups: [string[], string[]], consensus: [string, string], lengthB: number, independent = false, balanced = false): BackboneAnchor[] {
  // Consensus position of each row residue.
  const lift = (group: string[], cons: string) => group.map(row => {
    const positions: number[] = [];
    for (let col = 0, at = 0; col < cons.length; col++) {
      if (row[col] !== "-") positions.push(at);
      if (cons[col] !== "-") at++;
    }
    return positions;
  });
  const left = lift(groups[0], consensus[0]), right = lift(groups[1], consensus[1]);
  const votes = new Map<number, number>();
  const vote = (a: number, b: number, weight: number) => votes.set(a * lengthB + b,
    balanced ? Math.max(votes.get(a * lengthB + b) ?? 0, weight)
      : independent ? 1 : (votes.get(a * lengthB + b) ?? 0) + weight);
  const consensusWeight = balanced ? 0.01 / Math.max(1, consensusAnchors.reduce((sum, anchor) => sum + anchor.length, 0)) : 3;
  for (const anchor of consensusAnchors) for (let i = 0; i < anchor.length; i++) vote(anchor.a + i, anchor.b + i, consensusWeight);
  rowAnchors.forEach((row, l) => row.forEach((anchors, r) => {
    // A circular row's cut can hide a block's continuation past its origin:
    // bases within one word of a row end may belong to that other block.
    const [m, n] = [left[l].length - 19, right[r].length - 19];
    const weight = balanced ? 1 / Math.max(1, (anchors ?? []).reduce((sum, anchor) => sum + anchor.length, 0)) : 2;
    for (const anchor of anchors ?? []) for (let i = 0; i < anchor.length; i++) {
      const x = anchor.a + i, y = anchor.b + i;
      if (x >= 19 && y >= 19 && x < m && y < n) vote(left[l][x], right[r][y], weight);
    }
  }));
  // Heaviest chain increasing in both coordinates: points sorted by a, then
  // by descending b, and a Fenwick tree of prefix maxima over b.
  const points = [...votes].map(([key, weight]) => ({ a: Math.floor(key / lengthB), b: key % lengthB, weight }))
    .sort((x, y) => x.a - y.a || y.b - x.b);
  const tree = new Array<number>(lengthB + 1).fill(-1), best: number[] = [], parent: number[] = [];
  let end = -1;
  points.forEach((point, i) => {
    let previous = -1;
    for (let at = point.b; at > 0; at -= at & -at) if (tree[at] >= 0 && (previous < 0 || best[tree[at]] > best[previous])) previous = tree[at];
    best[i] = point.weight + (previous >= 0 ? best[previous] : 0); parent[i] = previous;
    for (let at = point.b + 1; at <= lengthB; at += at & -at) if (tree[at] < 0 || best[i] > best[tree[at]]) tree[at] = i;
    if (end < 0 || best[i] > best[end]) end = i;
  });
  const out: BackboneAnchor[] = [];
  for (let i = end; i >= 0; i = parent[i]) {
    const { a, b } = points[i], last = out[out.length - 1];
    if (last && last.a === a + 1 && last.b === b + 1) { last.a = a; last.b = b; last.length++; }
    else out.push({ a, b, length: 1 });
  }
  return out.reverse();
}

function anchorsAllowDirectSplit(
  a: string,
  b: string,
  anchors: readonly BackboneAnchor[],
  opts: AlignmentOptions | undefined,
): boolean {
  if (anchors.length === 0) return false;
  let prevEndA = 0;
  let prevEndB = 0;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    if (anchor.length <= 0 || anchor.a < prevEndA || anchor.b < prevEndB) return false;
    prevEndA = anchor.a + anchor.length;
    prevEndB = anchor.b + anchor.length;
    if (prevEndA > a.length || prevEndB > b.length) return false;
  }
  // When end gaps are charged, decomposing Gotoh DP across fixed paired anchor
  // blocks solves the exact same recurrence between anchors. When freeEndGaps
  // is enabled, direct decomposition is also exact when both outer spans have
  // at least one empty side (so outer gap costs cannot change the placement).
  if (!opts?.freeEndGaps) return true;
  if (usesExactGlobalAlignmentBand(a.length, b.length, opts)) return false;
  const first = anchors[0];
  return (first.a === 0 || first.b === 0) && (prevEndA === a.length || prevEndB === b.length);
}

/** Preserve verified backbone correspondences that scalar global scoring can
 * trade away for coincidental matches in unrelated vector inserts. Keep the
 * original traceback byte-for-byte when it already respects the anchors. */
async function alignWithSupportedEnds(a: string, b: string, opts?: AlignmentOptions, signal?: AbortSignal,
  onProgress?: (fraction: number) => void, profile = false, workspace?: AlignmentTraceWorkspace, circularPair = false, backboneAnchors?: BackboneAnchor[],
  unanimous?: [boolean[] | undefined, boolean[] | undefined]): Promise<AlignmentResult> {
  const scalarDna = opts?.alphabet === "dna" && !opts.scoringMatrix;
  const anchors = scalarDna ? backboneAnchors ?? (circularPair ? sharedBackboneAnchors(a, b) : []) : [];
  const consolidated = (result: AlignmentResult): AlignmentResult => scalarDna ? consolidateReplacedResult(result, opts, unanimous) : result;

  const alignBetweenAnchors = async (
    baseResult: AlignmentResult,
    progressStart: number,
    progressSpan: number,
  ): Promise<AlignmentResult> => {
    const outA: string[] = [], outB: string[] = [];
    let atA = 0, atB = 0, score = 0;
    for (let index = 0; index <= anchors.length; index++) {
      const anchor = anchors[index];
      const endA = anchor?.a ?? a.length, endB = anchor?.b ?? b.length;
      const left = a.slice(atA, endA), right = b.slice(atB, endB);
      // Only the outer spans have free ends. Interior spans connect two fixed
      // backbone blocks, so their indels must pay the ordinary affine cost.
      const options = { ...opts, freeEndGaps: (index === 0 || index === anchors.length) && opts?.freeEndGaps };
      const progress = (fraction: number) => onProgress?.(progressStart + progressSpan * (index + fraction) / (anchors.length + 1));
      const span = profile
        ? await alignMsaProfileYielding(left, right, false, options, signal, progress, workspace)
        : await needlemanWunschYielding(left, right, options, signal, progress, workspace);
      outA.push(span.alignedA); outB.push(span.alignedB); score += span.score;
      if (anchor) {
        const blockA = a.slice(anchor.a, anchor.a + anchor.length), blockB = b.slice(anchor.b, anchor.b + anchor.length);
        outA.push(blockA); outB.push(blockB);
        for (let i = 0; i < anchor.length; i++) score += blockA[i] === blockB[i] ? (opts?.matchScore ?? 2) : (opts?.mismatchPenalty ?? -1);
        atA = anchor.a + anchor.length; atB = anchor.b + anchor.length;
      }
    }
    onProgress?.(1);
    return consolidated(withAlignedRows(baseResult, outA.join(""), outB.join(""), score));
  };

  if (anchors.length > 0 && anchorsAllowDirectSplit(a, b, anchors, opts)) {
    const baseResult: AlignmentResult = {
      alignedA: "",
      alignedB: "",
      score: 0,
      identity: 0,
      gaps: 0,
      alignmentLength: 0,
      startA: a.length > 0 ? 1 : 0,
      endA: a.length,
      startB: b.length > 0 ? 1 : 0,
      endB: b.length,
    };
    return alignBetweenAnchors(baseResult, 0, 1);
  }

  const candidate = await alignWithSupportedEndsUnanchored(a, b, opts, signal,
    fraction => onProgress?.(fraction * (anchors.length ? 0.8 : 1)), profile, workspace, circularPair);
  if (!anchors.length) return consolidated(candidate);
  const columnMap = (sequence: string): number[] => {
    const columns: number[] = [];
    for (let col = 0; col < sequence.length; col++) if (sequence[col] !== "-") columns.push(col);
    return columns;
  };
  const ac = columnMap(candidate.alignedA), bc = columnMap(candidate.alignedB);
  if (anchors.every(anchor => {
    for (let i = 0; i < anchor.length; i++) if (ac[anchor.a + i] !== bc[anchor.b + i]) return false;
    return true;
  })) { onProgress?.(1); return consolidated(candidate); }
  return alignBetweenAnchors(candidate, 0.8, 0.2);
}

/** Free ends need a supported overlap, rather than an accidental match inside an insert. */
async function alignWithSupportedEndsUnanchored(a: string, b: string, opts?: AlignmentOptions, signal?: AbortSignal,
  onProgress?: (fraction: number) => void, profile = false, workspace?: AlignmentTraceWorkspace, circularPair = false): Promise<AlignmentResult> {
  const run = (options: AlignmentOptions | undefined, progress?: (fraction: number) => void) => profile
    ? alignMsaProfileYielding(a, b, false, options, signal, progress, workspace)
    : needlemanWunschYielding(a, b, options, signal, progress, workspace);
  // The banded kernel already charges ends even when its caller requested
  // free ends. Retrying that same charged problem cannot change the result.
  if (!opts?.freeEndGaps || opts.alphabet !== "dna" || usesExactGlobalAlignmentBand(a.length, b.length, opts)) return run(opts, onProgress);
  const candidate = await run(opts, fraction => onProgress?.(fraction * 0.5));
  const { alignedA, alignedB } = candidate;
  let first = 0, last = alignedA.length - 1;
  while (first <= last && (alignedA[first] === "-" || alignedB[first] === "-")) first++;
  while (last >= first && (alignedA[last] === "-" || alignedB[last] === "-")) last--;
  // Near-clones have whole-sequence support. Free ends can instead discard
  // a short conserved flank and turn a terminal-adjacent indel into edits;
  // the downstream matches then falsely pass the overlap-window check.
  // Require a shared end: overlapping fragments can overhang opposite ends.
  let exact = 0;
  for (let col = first; col <= last; col++) if (alignedA[col] === alignedB[col]
    && msaIsDefiniteResidue(alignedA[col], "dna")) exact++;
  if ((first === 0) !== (last === alignedA.length - 1) && exact >= 0.9 * Math.max(a.length, b.length)) {
    return run({ ...opts, freeEndGaps: false }, fraction => onProgress?.(0.5 + fraction * 0.5));
  }
  const supported = (start: number, end: number): boolean => {
    let matches = 0;
    for (let col = start; col <= end; col++) if (alignedA[col] !== "-" && alignedA[col] === alignedB[col]) matches++;
    return end >= start && matches >= 0.7 * (end - start + 1);
  };
  if ((first === 0 || supported(first, Math.min(first + 29, last)))
    && (last === alignedA.length - 1 || supported(Math.max(first, last - 29), last))) {
    onProgress?.(1);
    return candidate;
  }
  // Different circular vectors can share a long backbone while their supplied
  // origins lie in unrelated inserts. Terminal agreement is then the wrong
  // test: charging their unequal ends can sacrifice the real internal block.
  // A long exact, definite run supports a divergent vector overlap. Near-clones
  // still need the charged retry: an internal insert must not become an end
  // overhang merely because most of their remaining bases match.
  if (circularPair) {
    let run = 0, longest = 0, paired = 0, matches = 0;
    for (let col = first; col <= last; col++) {
      const definite = msaIsDefiniteResidue(alignedA[col], "dna") && msaIsDefiniteResidue(alignedB[col], "dna");
      const same = definite && alignedA[col] === alignedB[col];
      if (definite) { paired++; if (same) matches++; }
      run = same ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    if (longest >= 200 && matches < 0.9 * paired) { onProgress?.(1); return candidate; }
  }
  return run({ ...opts, freeEndGaps: false }, fraction => onProgress?.(0.5 + fraction * 0.5));
}

async function alignContainedFragment(
  longSequence: string, fragment: string, opts?: AlignmentOptions, signal?: AbortSignal,
  onProgress?: (fraction: number) => void, workspace?: AlignmentTraceWorkspace, onRepeat?: () => void,
  circularLong = false,
): Promise<AlignmentResult | null> {
  if (fragment.length >= longSequence.length * 0.6) return null;
  const local = await alignMsaProfileYielding(longSequence, fragment, true, opts, signal, onProgress, workspace);
  if (local.startB !== 1 || local.endB !== fragment.length
    || local.startA === undefined || local.endA === undefined) return null;
  // An identical target span supports the same traceback, even for a
  // fragment with substitutions or gaps. Include overlapping and circular-seam repeats.
  const span = longSequence.slice(local.startA - 1, local.endA);
  const searchTarget = circularLong && span.length > 1
    ? longSequence + longSequence.slice(0, span.length - 1)
    : longSequence;
  const firstHit = span ? searchTarget.indexOf(span) : -1;
  const secondHit = firstHit >= 0 ? searchTarget.indexOf(span, firstHit + 1) : -1;
  if (secondHit >= 0 && secondHit < longSequence.length) onRepeat?.();
  const prefix = longSequence.slice(0, local.startA - 1);
  const suffix = longSequence.slice(local.endA);
  return {
    ...local,
    alignedA: prefix + local.alignedA + suffix,
    alignedB: "-".repeat(prefix.length) + local.alignedB + "-".repeat(suffix.length),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Gap insertion helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Given the aligned template (from NW of ungapped consensus vs new sequence),
 * insert gap columns into every string in the group wherever the template
 * alignment has gap characters. Uses a column map to correctly handle groups
 * that already contain internal gap columns from prior merges.
 *
 * @param templateAligned - Aligned version of the ungapped consensus (from NW).
 * @param group - Current aligned sequences (may have internal gap columns).
 * @param colMap - Maps ungapped consensus position → group column index.
 *   Computed from the consensus: indices of non-gap columns.
 *
 * Hot path: accumulates per-sequence chars into arrays of single chars and
 * joins once at the end, instead of `result[s] += ch` which is quadratic
 * in the merged-group sequence length.
 */
function insertGapsIntoGroup(
  templateAligned: string,
  group: string[],
  colMap: number[],
): string[] {
  const groupLen = group[0]?.length ?? 0;
  const numSeqs = group.length;
  // Per-sequence char buffers. Pre-size to avoid Array#push reallocations:
  // worst-case output length = templateAligned.length + (groupLen - colMap.length).
  const internalGapCount = groupLen - colMap.length;
  const maxOutLen = templateAligned.length + Math.max(0, internalGapCount);
  const buffers: string[][] = new Array(numSeqs);
  for (let s = 0; s < numSeqs; s++) {
    buffers[s] = new Array(maxOutLen);
  }
  // Track the actual write position (some buffer slots may stay unused if
  // the column map exactly matched, but typically every slot is filled).
  let outIdx = 0;
  let ungappedIdx = 0;   // index into colMap
  let lastGroupCol = -1; // last group column emitted

  for (let i = 0; i < templateAligned.length; i++) {
    if (templateAligned[i] === "-") {
      // Gap in template = insertion in query — all group members get a gap
      for (let s = 0; s < numSeqs; s++) {
        buffers[s][outIdx] = "-";
      }
      outIdx++;
    } else {
      const targetGroupCol = colMap[ungappedIdx];
      // Emit any pre-existing gap columns between the last emitted position
      // and this non-gap position (preserves internal gaps from prior merges)
      for (let gc = lastGroupCol + 1; gc < targetGroupCol; gc++) {
        for (let s = 0; s < numSeqs; s++) {
          buffers[s][outIdx] = group[s][gc] ?? "-";
        }
        outIdx++;
      }
      // Emit the non-gap column
      for (let s = 0; s < numSeqs; s++) {
        buffers[s][outIdx] = group[s][targetGroupCol] ?? "-";
      }
      outIdx++;
      lastGroupCol = targetGroupCol;
      ungappedIdx++;
    }
  }

  // Emit any remaining group columns after the last mapped position
  for (let gc = lastGroupCol + 1; gc < groupLen; gc++) {
    for (let s = 0; s < numSeqs; s++) {
      buffers[s][outIdx] = group[s][gc] ?? "-";
    }
    outIdx++;
  }

  // Trim each buffer to outIdx and join once (avoids O(L^2) string concatenation).
  const result: string[] = new Array(numSeqs);
  for (let s = 0; s < numSeqs; s++) {
    result[s] = buffers[s].slice(0, outIdx).join("");
  }
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// Profile-to-profile merging
// ────────────────────────────────────────────────────────────────────────────

/**
 * Merge a group of aligned sequences with one or more new sequences.
 *
 * Align the two ungapped consensuses and project inserted columns onto both
 * groups. Existing within-group base correspondences survive every merge.
 */
async function mergeGroups(
  groupAligned: string[],
  newSequences: string[],
  opts?: AlignmentOptions,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
  workspace?: AlignmentTraceWorkspace,
  circularMembers: [boolean[], boolean[]] = [[], []],
  linearQuery = true,
  rowAnchors: (BackboneAnchor[] | undefined)[][] = [],
  independentAnchors = false,
  balancedAnchors = false,
  onRepeat?: () => void,
): Promise<string[]> {
  // A guide-tree cluster is an alignment, not a bag of ungapped rows. Align
  // its profile once and apply the same inserted columns to every member of
  // both clusters, retaining the correspondences established below this node.
  const left = buildConsensus(groupAligned);
  const right = buildConsensus(newSequences);
  const columnMap = (consensus: string): number[] => {
    const columns: number[] = [];
    for (let col = 0; col < consensus.length; col++) if (consensus[col] !== "-") columns.push(col);
    return columns;
  };
  const a = stripGaps(left), b = stripGaps(right);
  const circularPair = circularMembers.every(side => side.some(Boolean));
  let backboneAnchors: BackboneAnchor[] | undefined;
  const depth = (group: string[], consensus: string): number[] => {
    const rows: number[] = [];
    for (let col = 0; col < consensus.length; col++) if (consensus[col] !== "-") rows.push(group.filter(row => row[col] !== "-").length);
    return rows;
  };
  // Per consensus residue: every row holding a residue there holds the same one.
  const unanimous = (group: string[], consensus: string): boolean[] | undefined => {
    if (group.length < 2) return undefined;
    const out: boolean[] = [];
    for (let col = 0; col < consensus.length; col++) if (consensus[col] !== "-") out.push(group.every(row => row[col] === "-" || row[col] === consensus[col]));
    return out;
  };
  if (circularPair && opts?.alphabet === "dna" && !opts.scoringMatrix
    && circularMembers.every(side => side.every(Boolean))) {
    backboneAnchors = sharedBackboneAnchors(a, b, [depth(groupAligned, left), depth(newSequences, right)]);
  } else if (circularPair && opts?.alphabet === "dna" && !opts.scoringMatrix) {
    // Reads may add profile columns or outvote a circular base. Verify on the
    // circular members alone, then lift their correspondences into the full
    // profile coordinates. Linear-only insertions split fixed spans.
    const evidence = [groupAligned, newSequences].map((group, side) => {
      const circular = buildConsensus(group.filter((_, i) => circularMembers[side][i]));
      const full = side === 0 ? left : right;
      const positions: number[] = [];
      let at = 0;
      for (let col = 0; col < full.length; col++) {
        if (circular[col] !== "-") positions.push(at);
        if (full[col] !== "-") at++;
      }
      return { sequence: stripGaps(circular), positions };
    });
    backboneAnchors = [];
    for (const anchor of sharedBackboneAnchors(evidence[0].sequence, evidence[1].sequence)) {
      for (let offset = 0; offset < anchor.length;) {
        const a = evidence[0].positions[anchor.a + offset], b = evidence[1].positions[anchor.b + offset];
        let length = 1;
        while (offset + length < anchor.length
          && evidence[0].positions[anchor.a + offset + length] === a + length
          && evidence[1].positions[anchor.b + offset + length] === b + length) length++;
        backboneAnchors.push({ a, b, length }); offset += length;
      }
    }
  }
  if (rowAnchors.some(row => row.some(anchors => anchors?.length))) {
    backboneAnchors = carryRowAnchors(backboneAnchors ?? [], rowAnchors, [groupAligned, newSequences], [left, right], b.length, independentAnchors, balancedAnchors);
  }
  const probeWeight = linearQuery && b.length < a.length * 0.6 ? 0.5 : 0;
  const circularBackbone = circularMembers[0].some(Boolean);
  const pw = (linearQuery ? await alignContainedFragment(a, b, opts, signal, fraction => onProgress?.(probeWeight * fraction), workspace, onRepeat, circularBackbone) : null)
    ?? await alignWithSupportedEnds(a, b, opts, signal,
      fraction => onProgress?.(probeWeight + (1 - probeWeight) * fraction), true, workspace, circularPair, backboneAnchors,
      [unanimous(groupAligned, left), unanimous(newSequences, right)]);
  return [
    ...insertGapsIntoGroup(pw.alignedA, groupAligned, columnMap(left)),
    ...insertGapsIntoGroup(pw.alignedB, newSequences, columnMap(right)),
  ];
}

/** A short reference/backbone match can lock a rearranged vector family into
 * the wrong side of another family's shared block. Reinsert related rows as
 * profiles, weakest placement first, so those early cross-family columns can
 * change while each family's own correspondences survive. The final sweep
 * counts coincident evidence once: clones must not multiply a junction vote. */
async function refineCircularProfiles(
  aligned: string[], sequences: MsaSequenceInput[], reference: number,
  anchorsBetween: (i: number, j: number) => BackboneAnchor[] | undefined,
  opts: AlignmentOptions, signal: AbortSignal | undefined, workspace: AlignmentTraceWorkspace,
  onProgress: (fraction: number) => void,
): Promise<string[]> {
  if (sequences.length < 4 || !sequences.every(row => row.circular)
    || opts.alphabet !== "dna" || opts.scoringMatrix) return aligned;
  const n = sequences.length, parent = sequences.map((_, i) => i);
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]));
  const columns = (rows: string[]) => rows.map(row => {
    const out: number[] = [];
    for (let col = 0; col < row.length; col++) if (row[col] !== "-") out.push(col);
    return out;
  });
  const support = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const retained = (rows: string[], initial = false): number => {
    const positions = columns(rows);
    let score = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      let total = 0, same = 0;
      for (const anchor of anchorsBetween(i, j) ?? []) for (let k = 0; k < anchor.length; k++) {
        total++;
        if (positions[i][anchor.a + k] === positions[j][anchor.b + k]) same++;
      }
      score += same;
      if (initial) {
        support[i][j] = support[j][i] = total;
        if (total / (positions[i].length + positions[j].length - total) > 0.5) parent[find(j)] = find(i);
        placements.push({ i, j, total, same });
      }
    }
    return score;
  };
  const placements: { i: number; j: number; total: number; same: number }[] = [];
  const originalScore = retained(aligned, true);
  const families = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const key = find(i);
    families.set(key, [...(families.get(key) ?? []), i]);
  }
  // Simple pairs, contained reads and clone-only inputs keep their original
  // placement. Refinement needs distinct families and a lost long block.
  if (families.size < 3 || ![...families.values()].some(group => group.length > 1)
    || !placements.some(p => p.total - p.same >= 200 && p.same < 0.8 * p.total)) return aligned;
  const groups = [...families.values()].filter(group => !group.includes(reference)).map(indices => {
    const pairs = placements.filter(p => indices.includes(p.i) !== indices.includes(p.j));
    return { indices, missing: Math.max(0, ...pairs.map(p => p.total - p.same)),
      ratio: Math.min(1, ...pairs.filter(p => p.total).map(p => p.same / p.total)),
      referenceSupport: Math.max(...indices.map(i => support[i][reference])) };
  }).sort((a, b) => Number(b.missing >= 200) - Number(a.missing >= 200)
    || (a.missing >= 200 && b.missing >= 200 ? a.ratio - b.ratio : b.referenceSupport - a.referenceSupport)
    || a.indices.length - b.indices.length || a.indices[0] - b.indices[0]);
  const passes = [...groups.map(group => ({ ...group, independent: false })),
    ...groups.filter(group => group.indices.length > 1).reverse().map(group => ({ ...group, independent: true }))];
  let current = aligned;
  for (const [step, query] of passes.entries()) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const sides = [false, true].map(inside => {
      const indices = sequences.map((_, i) => i).filter(i => query.indices.includes(i) === inside);
      const keep: number[] = [];
      for (let col = 0; col < current[0].length; col++) if (indices.some(i => current[i][col] !== "-")) keep.push(col);
      return { indices, aligned: indices.map(i => keep.map(col => current[i][col]).join("")) };
    });
    const [a, b] = sides[0].indices[0] < sides[1].indices[0] ? sides : [sides[1], sides[0]];
    const joined = await mergeGroups(a.aligned, b.aligned, opts, signal,
      fraction => onProgress((step + fraction) / passes.length), workspace,
      [a.indices.map(() => true), b.indices.map(() => true)], false,
      a.indices.map(i => b.indices.map(j => anchorsBetween(i, j))), query.independent);
    const next: string[] = [];
    [...a.indices, ...b.indices].forEach((i, slot) => { next[i] = joined[slot]; });
    current = next;
    onProgress((step + 1) / passes.length);
  }
  return current[0].length <= aligned[0].length && retained(current) >= originalScore ? current : aligned;
}

/** Verify a short circular partner around one large insertion, allowing
 * sparse substitutions. Return its cut in the parent's supplied frame. */
function containedCircularTrio(rows: MsaSequenceInput[]): { parent: string; queries: { name: string; rotation: number }[] } | undefined {
  if (rows.length < 3 || rows.length > 4) return;
  const clean = rows.map(row => ({ ...row, sequence: row.sequence.toUpperCase().replace(/[\s.-]/g, "") }))
    .sort((a, b) => b.sequence.length - a.sequence.length || a.sequence.localeCompare(b.sequence) || a.name.localeCompare(b.name));
  if (clean.some(row => !/^[ACGT]+$/.test(row.sequence))) return;
  for (const parent of clean) {
    const queries: { name: string; rotation: number }[] = [];
    for (const query of clean) {
      const a = parent.sequence, b = query.sequence, extra = a.length - b.length;
      if (!query.circular || b.length < 200 || b.length >= 0.6 * a.length) continue;
      const doubled = a + a;
      for (let start = doubled.indexOf(b.slice(0, 20)); start >= 0 && start < a.length;
        start = doubled.indexOf(b.slice(0, 20), start + 1)) {
        const circle = doubled.slice(start, start + a.length);
        let mismatches = 0;
        for (let i = 0; i < b.length; i++) if (circle[i + extra] !== b[i]) mismatches++;
        let best = mismatches, prefix = 0;
        for (let i = 0; i < b.length; i++) {
          mismatches += Number(circle[i] !== b[i]) - Number(circle[i + extra] !== b[i]);
          if (mismatches < best) { best = mismatches; prefix = i + 1; }
        }
        if (best > Math.max(2, Math.floor(b.length * 0.01))) continue;
        const offset = (a.length - start) % a.length;
        const rotation = (offset <= prefix ? offset : offset >= prefix + extra ? offset - extra : prefix) % b.length;
        queries.push({ name: query.name, rotation }); break;
      }
    }
    if (queries.length && rows.length - queries.length >= 2) return { parent: parent.name, queries };
  }
}

/** Move the entire circular alignment together, retaining every pair's
 * columns, to put the selected reference back on its requested strand/origin. */
function frameCircularAlignment(rows: { name: string; sequence: string }[], adjustments: MsaInputAdjustment[], orientation: MsaInputAdjustment["orientation"]): {
  rows: { name: string; sequence: string }[]; adjustments: MsaInputAdjustment[];
} | undefined {
  const flip = adjustments[0].orientation !== orientation;
  const oriented = rows.map(row => ({ name: row.name, sequence: flip ? reverseComplement(row.sequence) : row.sequence }));
  const next = adjustments.map((adjustment, i) => {
    const length = stripGaps(rows[i].sequence).length;
    return { ...adjustment, orientation: flip
      ? adjustment.orientation === "forward" ? "reverse-complement" as const : "forward" as const : adjustment.orientation,
    rotation: flip ? (length - adjustment.rotation) % length : adjustment.rotation };
  });
  const reference = oriented[0].sequence, length = stripGaps(reference).length;
  const first = (length - next[0].rotation) % length;
  let cut = 0, at = 0;
  while (cut < reference.length && (reference[cut] === "-" || at++ < first)) cut++;
  for (const [i, row] of oriented.entries()) {
    next[i].rotation = (next[i].rotation + stripGaps(row.sequence.slice(0, cut)).length) % stripGaps(row.sequence).length;
    // Cutting before or after all of a linear row's residues only moves its
    // padding; a cut through residues changes their order and is invalid.
    if (!next[i].circular && next[i].rotation !== 0) return undefined;
  }
  return { rows: oriented.map(row => ({ name: row.name, sequence: row.sequence.slice(cut) + row.sequence.slice(0, cut) })), adjustments: next };
}

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

/**
 * Progressive multiple-sequence alignment (ClustalW-like).
 *
 * @throws Error if inputs exceed size limits or fewer than 2 sequences given.
 */
export async function progressiveAlign(input: MsaInput, workspace = new AlignmentTraceWorkspace()): Promise<MsaResult> {
  return progressiveAlignInternal(input, workspace, true);
}

async function progressiveAlignInternal(input: MsaInput, workspace: AlignmentTraceWorkspace, allowContainedRefinement: boolean): Promise<MsaResult> {
  const { signal } = input;
  let sequences: MsaSequenceInput[] = Array.isArray(input.sequences) ? msaRowsWithReferenceFirst(input.sequences, input.reference).map((entry) => entry?.region === undefined ? entry : {
    ...entry,
    // Direct pairs receive this extracted sequence, so do not extract it twice.
    region: undefined,
    sequence: extractMsaRegion(entry.sequence, entry.region, entry.circular === true),
    name: typeof entry.name === "string" && entry.name.trim()
      ? `${entry.name} (${entry.region.start}..${entry.region.end})` : entry.name,
    circular: false,
  }) : input.sequences;
  const referenceInputs = sequences;

  const throwIfAborted = (): void => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
  };

  // ── Input validation ──────────────────────────────────────────────────────
  assertMsaSequenceBudgets(sequences);
  assertUniqueMsaNames(sequences);
  const alphabet = input.alphabet ?? detectMsaAlphabet(sequences);
  // A DNA read past one end of a plasmid or region places by its overlap unless caller overrides freeEndGaps.
  const options = { ...(alphabet === "dna" ? { freeEndGaps: true } : {}), ...input.options, alphabet };
  assertMsaAlphabet(sequences, alphabet);
  throwIfAborted();
  const preparationWeight = 0.02;
  let prepared = prepareMsaInputs(sequences, alphabet, fraction => {
    throwIfAborted();
    input.onAlignmentProgress?.({ phase: "prepare", done: fraction * sequences.length,
      total: sequences.length, fraction: preparationWeight * fraction });
  });
  const referenceOrientation = prepared.adjustments[0]?.orientation ?? "forward";
  // A contained row can otherwise lock its parent's duplicated backbone
  // before an independent vector joins. Use the parent's frame for this
  // bounded refinement, then move all columns together back to the reference.
  const containment = allowContainedRefinement && alphabet === "dna" && !options.scoringMatrix ? containedCircularTrio(prepared.sequences) : undefined;
  // An already rotated parent anchors a contained reference's supplied cut.
  // Keep that established frame rather than trading away its pair blocks.
  const contained = containment && !(containment.queries.some(query => query.name === sequences[0].name)
    && prepared.adjustments.find(row => row.name === containment.parent)!.rotation !== 0) ? containment : undefined;
  if (contained) {
    let canonical = prepareMsaInputs(msaRowsWithReferenceFirst(sequences, contained.parent), alphabet);
    // A global frame flip must not reverse an explicitly chosen strand.
    if (canonical.adjustments.find(row => row.name === sequences[0].name)!.orientation !== referenceOrientation
      && sequences.some(row => row.orientation === "forward" || row.orientation === "reverse-complement")) canonical = prepared;
    prepared = { sequences: sequences.map(row => canonical.sequences.find(candidate => candidate.name === row.name)!),
      adjustments: sequences.map(row => canonical.adjustments.find(candidate => candidate.name === row.name)!) };
    const normalized = containedCircularTrio(prepared.sequences);
    for (const query of normalized?.queries ?? []) {
      const i = prepared.sequences.findIndex(row => row.name === query.name), row = prepared.sequences[i];
      const sequence = row.sequence.toUpperCase().replace(/[\s.-]/g, "");
      prepared.sequences[i] = { ...row, sequence: sequence.slice(query.rotation) + sequence.slice(0, query.rotation) };
      prepared.adjustments[i].rotation = (prepared.adjustments[i].rotation + query.rotation) % sequence.length;
    }
  }
  const inputNames = prepared.sequences.map((s) => s.name);
  // The same set of sequences must give the same alignment in any input order.
  // Canonical indices break guide-tree ties independently of input order.
  // UPGMA still merges the closest pair first; the longest member's group is
  // the placement profile, so a read is placed on its plasmid. Strand and
  // origin were already anchored to the reference. Rows return in input order.
  const canonical = prepared.sequences.map((s) => s.sequence.toUpperCase().replace(/[\s.-]/g, ""));
  const order = canonical.map((_, i) => i).sort((a, b) => canonical[b].length - canonical[a].length
    || (canonical[a] < canonical[b] ? -1 : canonical[a] > canonical[b] ? 1 : 0)
    || (inputNames[a] < inputNames[b] ? -1 : 1));
  sequences = order.map((i) => prepared.sequences[i]);
  const inInputOrder = <T>(rows: T[]): T[] => {
    const out: T[] = new Array(rows.length);
    order.forEach((input, at) => { out[input] = rows[at]; });
    return out;
  };

  const n = sequences.length;
  const names = sequences.map((s) => s.name);
  // Validation deliberately accepts whitespace and the two conventional gap
  // glyphs so pasted/already-formatted sequence rows are usable. They are not
  // biological symbols, however, and must not enter the DP kernel as residues.
  // Canonicalize U to T internally so RNA/DNA equivalents align identically;
  // the original U/T symbols are restored on the returned rows below.
  const sourceSeqs = sequences.map((s) =>
    s.sequence.toUpperCase().replace(/[\s.-]/g, "")
  );
  const seqs = alphabet === "dna"
    ? sourceSeqs.map((sequence) => sequence.replace(/U/g, "T"))
    : sourceSeqs;

  const restoreSourceSymbols = (alignedSequence: string, sourceSequence: string): string => {
    const restored: string[] = new Array(alignedSequence.length);
    let sourceIndex = 0;
    for (let index = 0; index < alignedSequence.length; index++) {
      if (alignedSequence[index] === "-") {
        restored[index] = "-";
      } else {
        restored[index] = sourceSequence[sourceIndex] ?? alignedSequence[index];
        sourceIndex++;
      }
    }
    if (sourceIndex !== sourceSequence.length) {
      throw new Error("MSA internal error: aligned row did not preserve the input residue count.");
    }
    return restored.join("");
  };

  // ── Step 1: Pairwise distance matrix ─────────────────────────────────────
  // dist[i][j] = substitution fraction among definite paired residues
  const distMatrix: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  // Store pairwise alignment results to reuse in step 3.
  // Upper-triangle only: pwResults[i][j] is populated for i < j; the mirror
  // pwResults[j][i] is not stored. For N=50 this halves the retained pairwise
  // result memory (no duplicate row pointers, no swapped alignedA/alignedB
  // copies). Read with `pwGet(i, j)` which swaps if needed.
  type PwEntry = { alignedA: string; alignedB: string };
  const pwResults: Array<Array<PwEntry | null>> =
    Array.from({ length: n }, () => new Array(n).fill(null));

  /**
   * Read a pairwise alignment for the (i, j) pair. Always returns the entry
   * with `alignedA` corresponding to sequence `i` and `alignedB` to `j`,
   * swapping the stored upper-triangle entry's fields when i > j.
   */
  const pwGet = (i: number, j: number): PwEntry | null => {
    if (i === j) return null;
    if (i < j) return pwResults[i][j];
    const stored = pwResults[j][i];
    if (!stored) return null;
    return { alignedA: stored.alignedB, alignedB: stored.alignedA };
  };

  const totalPairs = (n * (n - 1)) / 2;
  const refinementWork = contained ? 1 : n >= 4 && alphabet === "dna" && !options.scoringMatrix
    && sequences.every(row => row.circular) ? 2 * n : 0;
  const alignmentMerges = (n === 2 ? 1 : n - 1) + refinementWork;
  const statisticsWork = input.reference !== undefined && n > 2 ? n - 1 : 0;
  const totalMerges = alignmentMerges + statisticsWork;
  let lastMergeDone = 0;
  const report = (phase: Exclude<MsaProgress["phase"], "prepare">, done: number): void => {
    if (signal?.aborted) return;
    if (phase === "merges") lastMergeDone = done;
    input.onAlignmentProgress?.({ phase, done, total: phase === "pairs" ? totalPairs : totalMerges,
      fraction: preparationWeight + (1 - preparationWeight)
        * (phase === "pairs" ? done : totalPairs + done) / (totalPairs + totalMerges) });
  };
  const markRepeat = (...indices: number[]) => () => {
    for (const i of indices) {
      const adjustment = prepared.adjustments[order[i]];
      if (adjustment) adjustment.placementAmbiguous = true;
    }
  };
  const finish = async (result: MsaResult): Promise<MsaResult> => {
    if (!statisticsWork) return result;
    const reference = referenceInputs[0];
    const directComparisons: MsaDirectComparison[] = [];
    for (let i = 1; i < referenceInputs.length; i++) {
      const pairInputs = [reference, referenceInputs[i]];
      // A third row can change strand/origin preparation. Reuse only the
      // exact independent pair's frame, otherwise keep the two-input path.
      // Containment-only anchors also differ from an independent linear pair.
      const pairPrepared = prepareMsaInputs(pairInputs, alphabet);
      const indices = pairInputs.map(row => names.indexOf(row.name));
      const reusable = !(contained && indices.some(at => !sequences[at].circular))
        && pairPrepared.sequences.every((row, at) =>
          row.sequence.toUpperCase().replace(/[\s.-]/g, "") === sourceSeqs[indices[at]]);
      let pairRows: MsaSequenceInput[];
      if (reusable) {
        const [a, b] = indices;
        let pw = pwGet(a, b)!;
        const progress = (fraction: number) => report("merges", alignmentMerges + i - 1 + fraction);
        if (!sequences[b].circular && seqs[a].length > seqs[b].length) {
          pw = await alignContainedFragment(seqs[a], seqs[b], options, signal, progress, workspace, markRepeat(b), Boolean(sequences[a].circular)) ?? pw;
        } else if (!sequences[a].circular && seqs[b].length > seqs[a].length) {
          const fragment = await alignContainedFragment(seqs[b], seqs[a], options, signal, progress, workspace, markRepeat(a), Boolean(sequences[b].circular));
          if (fragment) pw = { alignedA: fragment.alignedB, alignedB: fragment.alignedA };
        }
        pairRows = [
          { ...pairInputs[0], sequence: restoreSourceSymbols(pw.alignedA, sourceSeqs[a]) },
          { ...pairInputs[1], sequence: restoreSourceSymbols(pw.alignedB, sourceSeqs[b]) },
        ];
      } else {
        const pair = await progressiveAlign({ sequences: pairInputs, alphabet, options: input.options, signal,
          onAlignmentProgress: progress => report("merges", alignmentMerges + i - 1 + progress.fraction),
        }, workspace);
        for (const adjustment of pair.inputAdjustments ?? []) {
          if (adjustment.placementAmbiguous) markRepeat(names.indexOf(adjustment.name))();
        }
        pairRows = pair.aligned;
      }
      throwIfAborted();
      const notice = msaDirectComparison([result.aligned[0], result.aligned[i]], pairRows, alphabet);
      if (notice) directComparisons.push(notice);
    }
    report("merges", totalMerges);
    throwIfAborted();
    return directComparisons.length ? { ...result, directComparisons } : result;
  };
  // Verified pair blocks survive profile merges, including linear containment partners.
  const pairAnchors: BackboneAnchor[][][] = Array.from({ length: n }, () => []);
  const anchorsBetween = (i: number, j: number): BackboneAnchor[] | undefined => i < j ? pairAnchors[i][j]
    : pairAnchors[j][i]?.map(({ a, b, length }) => ({ a: b, b: a, length }));
  // Precompute unique 20-mer maps once per sequence before the O(N^2) pairwise loop.
  const canUseAnchors = alphabet === "dna" && !options.scoringMatrix;
  const cachedWords: Array<Map<string, number> | undefined> = new Array(n);
  const getWords = (idx: number): Map<string, number> => {
    let w = cachedWords[idx];
    if (!w) {
      w = buildUniqueWords20(seqs[idx]);
      cachedWords[idx] = w;
    }
    return w;
  };
  report("pairs", 0);
  let pairsDone = 0;
  let pairsWithoutDistance = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const circularPair = sequences[i].circular === true && sequences[j].circular === true;
      if ((circularPair || contained) && canUseAnchors) {
        pairAnchors[i][j] = Math.min(seqs[i].length, seqs[j].length) >= 200
          ? sharedBackboneAnchorsWithWords(seqs[i], seqs[j], getWords(i), getWords(j))
          : [];
      }
      const r = await alignWithSupportedEnds(seqs[i], seqs[j], options, signal, fraction => report("pairs", pairsDone + fraction), false, workspace,
        circularPair, pairAnchors[i][j]);
      pwResults[i][j] = { alignedA: r.alignedA, alignedB: r.alignedB };
      // Plasmids can share a near-identical backbone while carrying different
      // inserts. Gap columns measure insert length, not backbone substitutions;
      // counting them would make the longer, less similar vector merge first.
      // Ambiguous and unpaired columns provide no divergence evidence.
      const comparedPositions = r.alignmentLength - (r.ambiguousPositions ?? 0);
      let dist = comparedPositions > 0 ? 1 - r.identity : NaN;
      if (alphabet === "dna") {
        let compared = 0, matches = 0;
        for (let col = 0; col < r.alignedA.length; col++) {
          const a = r.alignedA[col], b = r.alignedB[col];
          if (a === "-" || b === "-" || !msaIsDefiniteResidue(a, alphabet) || !msaIsDefiniteResidue(b, alphabet)) continue;
          compared++;
          if (msaCompareResidues(a, b, alphabet) === true) matches++;
        }
        dist = compared > 0 ? 1 - matches / compared : NaN;
      }
      if (!Number.isFinite(dist)) pairsWithoutDistance++;
      distMatrix[i][j] = dist;
      distMatrix[j][i] = dist;
      pairsDone++;
      report("pairs", pairsDone);
      if (input.onProgress) input.onProgress(pairsDone, totalPairs);
      // Yield to event loop between pairwise computations so UI stays responsive.
      if (pairsDone % 5 === 0 || pairsDone === totalPairs) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        throwIfAborted();
      }
    }
  }

  // ── Step 2: UPGMA guide tree ──────────────────────────────────────────────
  const root = upgma(names, distMatrix);
  const treeMetadata = buildTreeMetadata(
    root,
    inputNames,
    "guide",
    alphabet === "dna" ? "pairwise-overlap-identity" : "pairwise-alignment-identity",
  );
  if (pairsWithoutDistance > 0) {
    treeMetadata.warnings.push(`No distance could be estimated for ${pairsWithoutDistance} of ${totalPairs} pairs. Unmeasured pairs were excluded from guide-tree distances.`);
  }
  const guideTree = treeMetadata.newick;

  // ── Special case: 2 sequences — use pairwise directly ─────────────────────
  if (n === 2) {
    // Upper-triangle storage: the (0, 1) pair is stored directly at
    // pwResults[0][1] — no swap needed (and pwGet would yield the same result).
    let pw = pwResults[0][1]!;
    if (!sequences[1].circular && seqs[0].length > seqs[1].length) {
      pw = await alignContainedFragment(seqs[0], seqs[1], options, signal, fraction => report("merges", fraction), workspace, markRepeat(1), Boolean(sequences[0].circular)) ?? pw;
    } else if (!sequences[0].circular && seqs[1].length > seqs[0].length) {
      const fragmentAlignment = await alignContainedFragment(seqs[1], seqs[0], options, signal, fraction => report("merges", fraction), workspace, markRepeat(0), Boolean(sequences[1].circular));
      if (fragmentAlignment) pw = { alignedA: fragmentAlignment.alignedB, alignedB: fragmentAlignment.alignedA };
    }
    const aligned = inInputOrder([
      { name: names[0], sequence: restoreSourceSymbols(pw.alignedA, sourceSeqs[0]) },
      { name: names[1], sequence: restoreSourceSymbols(pw.alignedB, sourceSeqs[1]) },
    ]);
    report("merges", 1);
    return finish(applyMsaInputAdjustments(buildResult(aligned, guideTree, treeMetadata, alphabet, input.consensusThreshold), prepared.adjustments));
  }

  // ── Step 3: Progressive alignment following guide tree ────────────────────
  // mergeOrder is a list of {left: leafIndices[], right: leafIndices[]} merges,
  // bottom-up (post-order traversal).
  const mergeOrder = getMergeOrder(root);

  // groupAligned[i] = current aligned string for original sequence i
  // We build the full MSA iteratively; use a Map from "group key" to aligned array.
  // The "group key" is the sorted leaf indices joined by ":".
  type GroupKey = string;
  const groups = new Map<GroupKey, { indices: number[]; aligned: string[] }>();

  // Initialise each leaf as its own group
  for (let i = 0; i < n; i++) {
    const key = String(i);
    groups.set(key, { indices: [i], aligned: [seqs[i]] });
  }

  function groupKey(indices: number[]): GroupKey {
    return [...indices].sort((a, b) => a - b).join(":");
  }

  for (const [mergeIndex, merge] of mergeOrder.entries()) {
    const leftKey = groupKey(merge.left);
    const rightKey = groupKey(merge.right);

    const leftGroup = groups.get(leftKey)!;
    const rightGroup = groups.get(rightKey)!;

    // Reuse the exact pairwise placement at leaf merges. A contained read
    // still needs its local placement, just as in the two-input path above.
    let merged: string[];
    if (leftGroup.indices.length === 1 && rightGroup.indices.length === 1) {
      const a = leftGroup.indices[0], b = rightGroup.indices[0];
      const cached = pwGet(a, b)!;
      const contained = !sequences[b].circular ? await alignContainedFragment(seqs[a], seqs[b], options, signal,
        fraction => report("merges", mergeIndex + fraction), workspace, markRepeat(b), Boolean(sequences[a].circular)) : null;
      merged = contained ? [contained.alignedA, contained.alignedB] : [cached.alignedA, cached.alignedB];
    } else {
      // Canonical indices put the longest member first, so the group holding
      // that plasmid remains the placement profile even if UPGMA changes sides.
      const flip = Math.min(...rightGroup.indices) < Math.min(...leftGroup.indices);
      const profile = flip ? rightGroup : leftGroup, query = flip ? leftGroup : rightGroup;
      const joined = await mergeGroups(profile.aligned, query.aligned, options, signal,
        fraction => report("merges", mergeIndex + fraction), workspace,
        [profile.indices.map(i => sequences[i].circular === true), query.indices.map(i => sequences[i].circular === true)],
        query.indices.every(i => !sequences[i].circular),
        profile.indices.map(i => query.indices.map(j => anchorsBetween(i, j))), false, Boolean(containment && !contained), markRepeat(...query.indices));
      merged = flip ? [...joined.slice(profile.indices.length), ...joined.slice(0, profile.indices.length)] : joined;
    }
    report("merges", mergeIndex + 1);

    const newIndices = [...leftGroup.indices, ...rightGroup.indices];
    const newKey = groupKey(newIndices);
    groups.set(newKey, { indices: newIndices, aligned: merged });

    // We can clean up old groups to save memory
    groups.delete(leftKey);
    groups.delete(rightKey);
  }

  // The final group should contain all sequences
  const finalGroup = groups.get(groupKey(Array.from({ length: n }, (_, i) => i)))!;

  // finalGroup.aligned is in the order of merge operations, not original order.
  // Rebuild in original input order.
  const alignedByOriginalIndex: string[] = new Array(n).fill("");
  let position = 0;
  // We need to track which original sequence corresponds to which slot in finalGroup.aligned.
  // The mergeOrder operations define the order — let's reconstruct it.
  // Re-do the traversal to collect leaf order as they appear in the final merged array.
  const leafOrder = getLeafOrder(root);
  for (let slot = 0; slot < leafOrder.length; slot++) {
    alignedByOriginalIndex[leafOrder[slot]] = finalGroup.aligned[slot];
  }
  // (suppress unused variable warning for 'position')
  void position;

  let refined = contained ? alignedByOriginalIndex : await refineCircularProfiles(alignedByOriginalIndex, sequences, order.indexOf(0), anchorsBetween,
    options, signal, workspace, fraction => report("merges", n - 1 + refinementWork * fraction));
  if (contained) {
    const queries = contained.queries.map(query => names.indexOf(query.name));
    const profile = names.map((_, i) => i).filter(i => !queries.includes(i));
    const pair = pwGet(profile[0], profile[1])!;
    let current = [pair.alignedA, pair.alignedB];
    const placed = profile.slice(0, 2);
    for (const query of profile.slice(2)) {
      current = await mergeGroups(current, [seqs[query]], options, signal,
        undefined, workspace, [placed.map(i => sequences[i].circular === true), [sequences[query].circular === true]],
        !sequences[query].circular, placed.map(i => [anchorsBetween(i, query)]), false, false, markRepeat(query));
      placed.push(query);
    }
    // Reinsert related contained rows together so their own pair survives.
    const queryPair = queries.length === 2 ? pwGet(queries[0], queries[1]) : null;
    const queryRows = queryPair ? [queryPair.alignedA, queryPair.alignedB] : [seqs[queries[0]]];
    const refinementShare = placed.some(i => !sequences[i].circular) ? 0.5 : 1;
    current = await mergeGroups(current, queryRows, options, signal,
      fraction => report("merges", n - 1 + fraction * refinementShare), workspace,
      [placed.map(i => sequences[i].circular === true), queries.map(() => true)], false,
      placed.map(i => queries.map(j => anchorsBetween(i, j))), false, true);
    placed.push(...queries);
    placed.forEach((i, slot) => { refined[i] = current[slot]; });
  }
  let aligned = inInputOrder(names.map((name, i) => ({
    name,
    sequence: restoreSourceSymbols(refined[i], sourceSeqs[i]),
  })));

  if (contained) {
    const framed = frameCircularAlignment(aligned, prepared.adjustments, referenceOrientation);
    if (!framed) {
      // Retry in the original reference frame; the rejected refinement may
      // have changed both the prepared origins and shared profile columns.
      const mergesDone = lastMergeDone;
      return progressiveAlignInternal({ ...input, onProgress: undefined,
        onAlignmentProgress: input.onAlignmentProgress && (progress =>
          report("merges", mergesDone + (totalMerges - mergesDone) * progress.fraction)),
      }, workspace, false);
    }
    aligned = framed.rows; prepared.adjustments = framed.adjustments;
  }
  report("merges", alignmentMerges);
  return finish(applyMsaInputAdjustments(buildResult(aligned, guideTree, treeMetadata, alphabet, input.consensusThreshold), prepared.adjustments));
}

/**
 * Return leaf indices in the post-order traversal order used by mergeGroups.
 * This matches the order in which sequences appear in the final merged array.
 */
function getLeafOrder(node: TreeNode): number[] {
  if (node.leafIndex >= 0) return [node.leafIndex];
  return [...getLeafOrder(node.left!), ...getLeafOrder(node.right!)];
}

// ────────────────────────────────────────────────────────────────────────────
// Build MsaResult from aligned sequences
// ────────────────────────────────────────────────────────────────────────────

/**
 * Compute consensus sequence for aligned rows under the requested threshold.
 * "plurality" keeps the top residue(s) (IUPAC tie code for DNA, X for protein).
 * A numeric percentage threshold (50/70/90/100) requires the top symbol count
 * to meet or exceed `threshold%` of all rows, otherwise emits N (DNA) or X (protein).
 */
export function computeMsaConsensus(
  aligned: readonly { sequence: string }[],
  alphabet: MsaAlphabet,
  threshold: MsaConsensusThreshold = "plurality",
): string {
  const seqs = aligned.map((a) => a.sequence.toUpperCase());
  const len = seqs[0]?.length ?? 0;
  const nSeqs = seqs.length;
  if (nSeqs === 0 || len === 0) return "";
  const hasUracil = alphabet === "dna" && seqs.some((sequence) => sequence.includes("U"));
  const hasThymine = alphabet === "dna" && seqs.some((sequence) => sequence.includes("T"));
  const useUracil = hasUracil && !hasThymine;
  const minFraction = typeof threshold === "number" ? threshold / 100 : 0;
  const out: string[] = new Array(len);

  for (let col = 0; col < len; col++) {
    const counts: Record<string, number> = {};
    for (const seq of seqs) {
      const raw = seq[col];
      const ch = alphabet === "dna" && raw === "U" ? "T" : raw;
      if (ch !== "-" && ch !== ".") {
        counts[ch] = (counts[ch] ?? 0) + 1;
      }
    }
    const keys = Object.keys(counts);
    if (keys.length === 0) {
      out[col] = "-";
      continue;
    }
    keys.sort((a, b) => {
      const diff = (counts[b] ?? 0) - (counts[a] ?? 0);
      return diff !== 0 ? diff : a.localeCompare(b);
    });
    const topCount = counts[keys[0]] ?? 0;
    const topSymbols = keys.filter((symbol) => (counts[symbol] ?? 0) === topCount);
    if (minFraction > 0 && topCount / nSeqs < minFraction) {
      out[col] = alphabet === "protein" ? "X" : "N";
      continue;
    }
    if (alphabet === "protein") {
      out[col] = topSymbols.length === 1 ? topSymbols[0] : "X";
    } else {
      let mask = 0;
      for (const symbol of topSymbols) {
        mask |= msaDnaBaseMask(symbol) ?? 0b1111;
      }
      let consensusSymbol = DNA_IUPAC_BY_MASK[mask] ?? "N";
      if (useUracil && consensusSymbol === "T") consensusSymbol = "U";
      out[col] = consensusSymbol;
    }
  }
  return out.join("");
}

function buildResult(
  aligned: { name: string; sequence: string }[],
  guideTree: string,
  treeMetadata?: MsaTreeMetadata,
  alphabet: MsaAlphabet = detectMsaAlphabet(aligned),
  consensusThreshold: MsaConsensusThreshold = "plurality",
): MsaResult {
  const seqs = aligned.map((a) => a.sequence);
  const len = seqs[0]?.length ?? 0;
  const nSeqs = seqs.length;

  const conservation: number[] = [];
  let fullyConservedCols = 0;
  let ambiguousPositions = 0;
  const consensusStr = computeMsaConsensus(aligned, alphabet, consensusThreshold);

  for (let col = 0; col < len; col++) {
    const ambiguous = msaColumnHasAmbiguity(seqs.map(seq => seq[col]), alphabet);
    if (ambiguous) ambiguousPositions++;
    const counts: Record<string, number> = {};
    for (const seq of seqs) {
      const raw = seq[col];
      const ch = alphabet === "dna" && raw === "U" ? "T" : raw;
      if (ch !== "-") {
        counts[ch] = (counts[ch] ?? 0) + 1;
      }
    }
    const keys = Object.keys(counts);
    if (keys.length === 0) {
      conservation.push(0);
    } else {
      // Clustal-style full-column agreement: gaps contribute no match but
      // remain in the denominator. A lone residue cannot appear conserved.
      const definiteCount = keys.reduce((best, symbol) =>
        msaIsDefiniteResidue(symbol, alphabet) ? Math.max(best, counts[symbol] ?? 0) : best, 0);
      const score = ambiguous ? 0 : msaConservationFraction(definiteCount, nSeqs);
      conservation.push(score);
      if (!ambiguous && definiteCount === nSeqs) {
        fullyConservedCols++;
      }
    }
  }

  const comparedPositions = len - ambiguousPositions;
  const identity = comparedPositions > 0 ? fullyConservedCols / comparedPositions : 0;

  return {
    aligned,
    alphabet,
    consensus: consensusStr,
    conservation,
    identity,
    ...(ambiguousPositions ? { ambiguousPositions } : {}),
    guideTree,
    ...(treeMetadata ? { treeMetadata } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Derived MSA tree artifacts for already-aligned external output
// ────────────────────────────────────────────────────────────────────────────

export interface BuildMsaResultFromAlignedOptions {
  /**
   * Existing Newick tree from an upstream tool. If omitted, a derived UPGMA
   * tree is built from aligned columns by default.
   */
  guideTree?: string;
  /** Existing tree metadata from an upstream tool or caller. */
  treeMetadata?: MsaTreeMetadata;
  /** Set false to return an MsaResult without deriving a tree. Default: true. */
  deriveTree?: boolean;
  /** Biological alphabet for validation and consensus semantics. Auto-detected when omitted. */
  alphabet?: MsaAlphabet;
  /** Minimum per-column support required to call a consensus residue. Default: "plurality". */
  consensusThreshold?: MsaConsensusThreshold;
}

function isAlignmentGap(ch: string): boolean {
  return ch === "-" || ch === ".";
}

function assertAlignedRows(
  aligned: { name: string; sequence: string }[],
  minimumRows = 2,
): { names: string[]; sequences: string[]; length: number } {
  if (!Array.isArray(aligned)) {
    throw new TypeError("Aligned MSA rows must be an array.");
  }
  if (aligned.length < minimumRows) {
    throw new Error(`Aligned MSA requires at least ${minimumRows} sequences; found ${aligned.length}.`);
  }
  if (aligned.length > MAX_MSA_SEQUENCES) {
    throw new Error(
      `Too many aligned sequences (${aligned.length}). Maximum is ${MAX_MSA_SEQUENCES}.`,
    );
  }
  const sequences = aligned.map((entry, idx) => {
    if (!entry || typeof entry.sequence !== "string") {
      throw new Error(`Aligned MSA sequence ${idx + 1} must include a sequence string.`);
    }
    if (/[^\x00-\x7F]/.test(entry.sequence)) {
      throw new Error(`Aligned MSA sequence ${idx + 1} contains non-ASCII characters.`);
    }
    const sequence = entry.sequence.toUpperCase().replace(/\./g, "-");
    if (sequence.length > MAX_EXTERNAL_MSA_SEQUENCE_LENGTH) {
      throw new Error(
        `Aligned MSA sequence ${idx + 1} is too long (${sequence.length} characters). Maximum is ${MAX_EXTERNAL_MSA_SEQUENCE_LENGTH} characters.`,
      );
    }
    return sequence;
  });
  const length = sequences[0]?.length ?? 0;
  const allSameLength = sequences.every((seq) => seq.length === length);
  if (!allSameLength) {
    throw new Error(
      `Aligned MSA sequences must have the same length; got ${sequences.map((seq) => seq.length).join(", ")}.`,
    );
  }
  const totalChars = sequences.reduce((sum, seq) => sum + seq.length, 0);
  if (totalChars > MAX_EXTERNAL_MSA_TOTAL_CHARS) {
    throw new Error(
      `Total aligned size (${totalChars} characters) exceeds the ${MAX_EXTERNAL_MSA_TOTAL_CHARS.toLocaleString()}-character limit.`,
    );
  }
  const names = aligned.map((entry, idx) => {
    if (typeof entry?.name !== "string") {
      throw new Error(`Aligned MSA sequence ${idx + 1} must include a name string.`);
    }
    return entry.name;
  });
  assertUniqueMsaNames(names.map((name) => ({ name })));
  return { names, sequences, length };
}

/**
 * Pairwise p-distance over existing aligned columns. Columns where both
 * sequences are gaps or either residue is ambiguous are ignored;
 * definite residue-gap columns count as mismatches.
 */
export function alignedColumnDistance(
  a: string,
  b: string,
  alphabet?: MsaAlphabet,
  missing = 0,
): number {
  if (a.length !== b.length) {
    throw new Error(`Aligned-column distance requires equal lengths; got ${a.length} and ${b.length}.`);
  }
  if (alphabet !== undefined && alphabet !== "dna" && alphabet !== "protein") {
    throw new Error(`MSA alphabet must be "dna" or "protein"; got ${JSON.stringify(alphabet)}.`);
  }
  let informative = 0;
  let mismatches = 0;
  const resolvedAlphabet = alphabet ?? (/[A-Z]/i.test(a + b) ? detectMsaAlphabet([{ sequence: a }, { sequence: b }]) : "dna");
  for (let col = 0; col < a.length; col++) {
    const rawA = a[col].toUpperCase();
    const rawB = b[col].toUpperCase();
    const ca = alphabet === "dna" && rawA === "U" ? "T" : rawA;
    const cb = alphabet === "dna" && rawB === "U" ? "T" : rawB;
    const comparison = msaCompareResidues(ca, cb, resolvedAlphabet);
    if (comparison === null) continue;
    informative++;
    if (comparison === false) mismatches++;
  }
  // Scalar callers historically use zero for empty comparisons. Tree
  // matrices require a distinct sentinel so UPGMA counts only observations.
  return informative > 0 ? mismatches / informative : missing;
}

export function alignedColumnDistanceMatrix(
  sequences: string[],
  alphabet: MsaAlphabet,
): number[][] {
  const n = sequences.length;
  const distMatrix: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dist = alignedColumnDistance(sequences[i], sequences[j], alphabet, NaN);
      distMatrix[i][j] = dist;
      distMatrix[j][i] = dist;
    }
  }
  return distMatrix;
}

/**
 * Symmetric N×N pairwise identity matrix (0..1, or null when a pair shares no
 * comparable columns). Derived from the same aligned-column comparison rules
 * used by `alignedColumnDistanceMatrix`.
 */
export function computeMsaPairwiseIdentityMatrix(
  aligned: readonly { name: string; sequence: string }[],
  alphabet?: MsaAlphabet,
): { names: string[]; identities: (number | null)[][] } {
  const n = aligned.length;
  const names = aligned.map((row) => row.name);
  if (n === 0) return { names: [], identities: [] };
  const resolvedAlphabet = alphabet ?? (aligned.some((row) => /[A-Z]/i.test(row.sequence)) ? detectMsaAlphabet(aligned) : "dna");
  const identities: (number | null)[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 1 : null)),
  );
  for (let i = 0; i < n; i++) {
    const a = aligned[i].sequence.toUpperCase();
    for (let j = i + 1; j < n; j++) {
      const b = aligned[j].sequence.toUpperCase();
      const len = Math.min(a.length, b.length);
      let informative = 0;
      let matches = 0;
      for (let col = 0; col < len; col++) {
        const ca = resolvedAlphabet === "dna" && a[col] === "U" ? "T" : a[col];
        const cb = resolvedAlphabet === "dna" && b[col] === "U" ? "T" : b[col];
        const cmp = msaCompareResidues(ca, cb, resolvedAlphabet);
        if (cmp === null) continue;
        informative++;
        if (cmp === true) matches++;
      }
      const value = informative > 0 ? matches / informative : null;
      identities[i][j] = value;
      identities[j][i] = value;
    }
  }
  return { names, identities };
}

/** Serialize the same percentages shown in the matrix, with empty cells for unavailable comparisons. */
export function formatMsaIdentityMatrixCsv(
  names: readonly string[],
  identities: readonly (readonly (number | null)[])[],
): string {
  const csvCell = (raw: string): string => (/[",\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw);
  const lines: string[] = [];
  lines.push(["Sequence", ...names].map(csvCell).join(","));
  for (let i = 0; i < names.length; i++) {
    const row = [
      csvCell(names[i]),
      ...names.map((_, j) => {
        const value = identities[i]?.[j];
        return value === null || value === undefined ? "" : formatMsaPercent(value).slice(0, -1);
      }),
    ];
    lines.push(row.join(","));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Build a UPGMA tree from an existing MSA without re-aligning sequences.
 */
export function deriveMsaTreeFromAligned(
  aligned: { name: string; sequence: string }[],
  alphabet?: MsaAlphabet,
): MsaTreeMetadata {
  const { names, sequences } = assertAlignedRows(aligned);
  if (alphabet !== undefined) assertMsaAlphabet(aligned, alphabet);
  // Infer once across the alignment. A short protein fragment may contain
  // only letters that would be mistaken for ambiguous nucleotide calls.
  const resolvedAlphabet = alphabet ?? (sequences.some(sequence => /[^\s-]/.test(sequence))
    ? detectMsaAlphabet(aligned) : "dna");
  const matrix = alignedColumnDistanceMatrix(sequences, resolvedAlphabet);
  const tree = buildTreeMetadata(upgma(names, matrix), names, "derived", "aligned-column-p-distance");
  const missing = matrix.reduce((sum, row, i) => sum + row.slice(i + 1).filter(value => !Number.isFinite(value)).length, 0);
  if (missing) {
    tree.warnings.push(`No distance could be estimated for ${missing} of ${names.length * (names.length - 1) / 2} pairs. Unmeasured pairs were excluded from derived tree distances.`);
  }
  return tree;
}

/**
 * Build a complete MsaResult from already-aligned rows, including consensus,
 * conservation, identity, and a derived tree artifact unless disabled.
 */
export function buildMsaResultFromAligned(
  aligned: { name: string; sequence: string }[],
  opts: BuildMsaResultFromAlignedOptions = {},
): MsaResult {
  const { names, sequences } = assertAlignedRows(aligned);
  const normalized = names.map((name, idx) => ({
    name,
    sequence: sequences[idx],
  }));
  const alphabet = opts.alphabet ?? detectMsaAlphabet(normalized);
  assertMsaAlphabet(normalized, alphabet);

  let treeMetadata = opts.treeMetadata;
  let guideTree = opts.guideTree ?? treeMetadata?.newick ?? "";
  const newickOptions = { preserveOmittedBranchLengths: true };
  const exactTree = { fullPrecision: true };

  if (opts.guideTree && treeMetadata?.newick) {
    const optionTree = formatNewick(parseNewick(opts.guideTree, newickOptions), exactTree);
    const metadataTree = formatNewick(parseNewick(treeMetadata.newick, newickOptions), exactTree);
    if (optionTree !== metadataTree) {
      throw new Error("MSA guideTree and treeMetadata.newick describe different trees.");
    }
    guideTree = optionTree;
  }

  if (guideTree && !treeMetadata) {
    try {
      treeMetadata = buildImportedTreeMetadata(guideTree, names);
      guideTree = treeMetadata.newick;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid MSA guide tree: ${detail}`);
    }
  }

  if (!treeMetadata && !guideTree && opts.deriveTree !== false) {
    treeMetadata = deriveMsaTreeFromAligned(normalized, alphabet);
    guideTree = treeMetadata.newick;
  }

  if (treeMetadata) {
    try {
      guideTree = formatNewick(parseNewick(treeMetadata.newick, newickOptions), exactTree);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid MSA tree metadata: ${detail}`);
    }
  }

  return buildResult(normalized, guideTree, treeMetadata, alphabet, opts.consensusThreshold);
}

// ────────────────────────────────────────────────────────────────────────────
// ClustalW .aln format parser and formatter
// ────────────────────────────────────────────────────────────────────────────

export interface ClustalAlnParseResult {
  ok: boolean;
  aligned: { name: string; sequence: string }[];
  errors: string[];
  warnings: string[];
}

/** Missing chunks can cancel out across blocks, leaving equal final lengths but unrelated columns. */
function interleavedMsaRows(format: "Clustal" | "Stockholm", errors: string[]) {
  const rows = new Map<string, string>();
  const blockNames = new Set<string>();
  let start = 0;
  let width = 0;
  let continued = false;
  let blockError: string | undefined;
  return {
    nextBlock() {
      start += width;
      width = 0;
      blockNames.clear();
    },
    append(name: string, chunk: string, line: number) {
      if (blockNames.has(name)) {
        errors.push(`Duplicate ${format} sequence name "${name}" in block at line ${line}`);
        return;
      }
      const previous = rows.get(name) ?? "";
      if (previous) continued = true;
      if (previous.length !== start) {
        blockError ??= `${format} sequence "${name}" at line ${line} is missing columns from an earlier block.`;
      }
      if (!blockNames.size) width = chunk.length;
      else if (chunk.length !== width) {
        blockError ??= `${format} block has different lengths at line ${line}: expected ${width} columns for "${name}", found ${chunk.length}`;
      }
      blockNames.add(name);
      rows.set(name, previous + chunk);
    },
    aligned() {
      // Stockholm annotations may separate complete, unwrapped rows with blank lines.
      if (blockError && (continued || format === "Clustal")) errors.push(blockError);
      return Array.from(rows, ([name, sequence]) => ({ name, sequence }));
    },
  };
}

/**
 * Parse a ClustalW .aln format file.
 * Format: header line ("CLUSTAL W..." or "CLUSTAL O..."), blank line, then
 * repeating blocks of: name+whitespace+chunk per sequence, conservation line,
 * blank line. Trailing position numbers are stripped. Names concatenated across blocks.
 */
export function parseClustalAln(source: string): ClustalAlnParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof source !== "string") {
    return { ok: false, aligned: [], errors: ["Clustal input must be a string"], warnings };
  }
  if (!source.trim()) {
    return { ok: false, aligned: [], errors: ["Empty input"], warnings };
  }

  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");

  // Find and skip header line (first non-blank line must start with CLUSTAL)
  let lineIdx = 0;
  while (lineIdx < lines.length && !lines[lineIdx].trim()) lineIdx++;

  if (lineIdx >= lines.length) {
    return { ok: false, aligned: [], errors: ["Empty input after trimming"], warnings };
  }

  const headerLine = lines[lineIdx].trim();
  const isKalign = /^KALIGN\s*\(/i.test(headerLine);
  if (!headerLine.toUpperCase().startsWith("CLUSTAL") && !isKalign) {
    warnings.push(`First non-blank line does not start with "CLUSTAL": "${headerLine}"`);
  }
  lineIdx++; // skip header

  const rows = interleavedMsaRows("Clustal", errors);

  // Sequence line detection: at least 2 tokens where the second token is an
  // alignment chunk. `*` is a valid protein stop symbol and is also accepted
  // by the shared protein alphabet and aligned-FASTA/Stockholm parsers.
  const isSeqLine = (line: string): boolean => {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 2) return false;
    // Second token must be purely alignment characters
    return /^[A-Za-z*\-.]+$/.test(tokens[1]);
  };

  // Conservation line detection: shorter content, only *, :, ., space
  const isConservationLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    return /^[*:. ]+$/.test(trimmed);
  };

  for (; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const trimmed = line.trim();
    if (!trimmed) { rows.nextBlock(); continue; }
    if (isConservationLine(line)) continue; // skip conservation lines
    // Kalign's Clustal output keeps the entire FASTA definition before the
    // aligned chunk. Match the final chunk and retain the FASTA identifier.
    const kalignRow = isKalign ? trimmed.match(/^(\S.*?)\s{2,}([A-Za-z*.-]+)(?:\s+\d+)?$/) : null;
    if (isKalign ? !!kalignRow : isSeqLine(line)) {
      const tokens = kalignRow ? [kalignRow[1].split(/\s+/, 1)[0], kalignRow[2]] : trimmed.split(/\s+/);
      if (tokens.length > 3 || (tokens.length === 3 && !/^\d+$/.test(tokens[2]))) {
        errors.push(`Malformed Clustal sequence row at line ${lineIdx + 1}`);
        continue;
      }
      rows.append(tokens[0], tokens[1].toUpperCase(), lineIdx + 1);
    } else {
      // Ignoring a malformed chunk in a later block can leave all rows the
      // same (truncated) length and falsely report a successful alignment.
      errors.push(`Unsupported Clustal row at line ${lineIdx + 1}`);
    }
  }

  const aligned = rows.aligned();
  if (aligned.length === 0) {
    return { ok: false, aligned, errors: ["No sequence lines found"], warnings };
  }
  if (aligned.length < 2) {
    return { ok: false, aligned, errors: [`Clustal alignment requires at least 2 sequences; found ${aligned.length}`], warnings };
  }

  if (errors.length > 0) {
    return { ok: false, aligned, errors, warnings };
  }

  // Validate all sequences are same length
  const lengths = aligned.map((a) => a.sequence.length);
  if (lengths.some((length) => length > MAX_EXTERNAL_MSA_SEQUENCE_LENGTH)) {
    errors.push(
      `Clustal alignment row exceeds the ${MAX_EXTERNAL_MSA_SEQUENCE_LENGTH}-character limit: ${lengths.join(", ")}`,
    );
    return { ok: false, aligned, errors, warnings };
  }
  const allSame = lengths.every((l) => l === lengths[0]);
  if (!allSame) {
    errors.push(
      `Sequences have different lengths after concatenation: ${lengths.join(", ")}`,
    );
    return { ok: false, aligned, errors, warnings };
  }

  try { assertAlignedRows(aligned); }
  catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { ok: false, aligned, errors, warnings };
  }
  return { ok: true, aligned, errors, warnings };
}

/**
 * Serialize aligned sequences to ClustalW .aln format.
 * Uses 60-char blocks. Conservation line: * (all identical), : (>0.6), . (>0.3), space.
 */
export function formatClustalAln(
  aligned: { name: string; sequence: string }[],
  conservation?: number[],
  alphabet?: MsaAlphabet,
): string {
  if (aligned.length === 0) return "";
  // A privacy projection can leave one public row; its Clustal record is still valid.
  const validated = assertAlignedRows(aligned, 1);
  const resolvedAlphabet = alphabet ??
    (validated.sequences.every((sequence) => !/[A-Z]/.test(sequence)) ? "dna" : detectMsaAlphabet(aligned));
  for (const name of validated.names) {
    if (/\s/.test(name) || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
      throw new Error(`Clustal sequence name "${name}" must be a single non-whitespace identifier.`);
    }
  }

  const BLOCK = 60;
  const alignLen = validated.length;
  const maxNameLen = Math.max(...validated.names.map((name) => name.length));
  const namePad = maxNameLen + 4; // name + 4 spaces

  const conservationSymbols = Array.from({ length: alignLen }, (_, col) =>
    msaColumnConservationSymbol(validated.sequences.map((sequence) => sequence[col]), conservation?.[col], resolvedAlphabet),
  );

  // Direct-pair notices stay in the report; exchange files keep the bare header.
  let out = "CLUSTAL W (1.83) multiple sequence alignment\n\n";

  for (let start = 0; start < alignLen; start += BLOCK) {
    const end = Math.min(start + BLOCK, alignLen);
    for (let index = 0; index < validated.names.length; index++) {
      const chunk = validated.sequences[index].slice(start, end);
      const paddedName = validated.names[index].padEnd(namePad, " ");
      out += `${paddedName}${chunk}\n`;
    }
    // Conservation line
    const conservLine = conservationSymbols.slice(start, end).join("");
    out += `${" ".repeat(namePad)}${conservLine}\n`;
    out += "\n";
  }

  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Aligned FASTA parser and formatter
// ────────────────────────────────────────────────────────────────────────────

export interface AlignedFastaParseResult {
  ok: boolean;
  aligned: { name: string; sequence: string }[];
  errors: string[];
  warnings: string[];
}

/**
 * Parse aligned FASTA: standard FASTA where sequences contain '-' gaps.
 * Validates all sequences are the same length. Requires >= 2 sequences.
 */
export function parseAlignedFasta(source: string): AlignedFastaParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof source !== "string") {
    return { ok: false, aligned: [], errors: ["Aligned FASTA input must be a string"], warnings };
  }
  if (!source.trim()) {
    return { ok: false, aligned: [], errors: ["Empty input"], warnings };
  }

  const aligned: { name: string; sequence: string }[] = [];
  let currentName: string | null = null;
  let currentSeq = "";

  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Semicolon comments are legal FASTA definition comments and do not
    // contribute aligned residues.
    if (trimmed.startsWith(";")) continue;
    if (trimmed.startsWith(">")) {
      if (currentName !== null) {
        aligned.push({ name: currentName, sequence: currentSeq });
      }
      // FASTA identifiers end at the first whitespace on a definition line;
      // descriptions are not part of the sequence identifier used by MSA
      // formats and downstream tools.
      const header = trimmed.slice(1).trim();
      currentName = header.split(/\s+/, 1)[0] ?? "";
      currentSeq = "";
    } else {
      if (currentName === null) {
        errors.push(`Aligned FASTA contains sequence data before its first header at line ${lineIndex + 1}`);
      } else {
        currentSeq += trimmed;
      }
    }
  }
  if (currentName !== null) {
    aligned.push({ name: currentName, sequence: currentSeq });
  }

  if (errors.length > 0) {
    return { ok: false, aligned, errors, warnings };
  }

  if (aligned.length < 2) {
    errors.push(`Aligned FASTA requires at least 2 sequences; found ${aligned.length}`);
    return { ok: false, aligned, errors, warnings };
  }

  const seenNames = new Set<string>();
  for (let idx = 0; idx < aligned.length; idx++) {
    const entry = aligned[idx];
    if (!entry.name) {
      errors.push(`Aligned FASTA record ${idx + 1} has an empty name`);
    } else if (seenNames.has(entry.name)) {
      errors.push(`Aligned FASTA contains duplicate sequence name "${entry.name}"`);
    }
    seenNames.add(entry.name);
    if (!entry.sequence || !/^[A-Za-z*.-]+$/.test(entry.sequence)) {
      errors.push(`Aligned FASTA sequence "${entry.name || idx + 1}" contains unsupported alignment characters`);
    } else {
      entry.sequence = entry.sequence.toUpperCase();
    }
  }
  if (errors.length > 0) return { ok: false, aligned, errors, warnings };

  // Validate same length
  const lengths = aligned.map((a) => a.sequence.length);
  if (lengths.some((length) => length > MAX_EXTERNAL_MSA_SEQUENCE_LENGTH)) {
    errors.push(
      `Aligned FASTA row exceeds the ${MAX_EXTERNAL_MSA_SEQUENCE_LENGTH}-character limit: ${lengths.join(", ")}`,
    );
    return { ok: false, aligned, errors, warnings };
  }
  const allSame = lengths.every((l) => l === lengths[0]);
  if (!allSame) {
    errors.push(
      `Sequences have different lengths: ${lengths.join(", ")}. All sequences must be the same length in aligned FASTA.`,
    );
    return { ok: false, aligned, errors, warnings };
  }

  try { assertAlignedRows(aligned); }
  catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { ok: false, aligned, errors, warnings };
  }
  return { ok: true, aligned, errors, warnings };
}

/**
 * Format aligned sequences as FASTA with 60-char line wrapping.
 *
 * MSA-aligned FASTA intentionally uses a narrower wrap than the NCBI-standard
 * 70 (used by `emitFasta` default): gap-padded alignments are easier to read
 * when columns fit comfortably in a terminal block. Downstream MSA tools may
 * also expect 60. If you change this, update the comparable wrap in any
 * consumer that re-aligns or column-folds this output.
 */
export function formatAlignedFasta(
  aligned: { name: string; sequence: string }[],
): string {
  if (aligned.length === 0) return "";
  // A privacy projection may retain a single public FASTA record.
  const validated = assertAlignedRows(aligned, 1);
  for (const name of validated.names) {
    if (/\s/.test(name) || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
      throw new Error(`Aligned FASTA sequence name "${name}" must be a single non-whitespace identifier.`);
    }
  }
  return emitMultiFasta(
    validated.names.map((name, index) => ({ name, sequence: validated.sequences[index] })),
    { wrap: 60 },
  );
}

/** Keep display labels intact in the alignment while giving export formats stable IDs.
 * An ID is one word: whitespace and control characters become "_", and
 * punctuation such as "pET-28a(+)" stays. Newick quotes what it must.
 * `legacy` gives the IDs saved by earlier versions, which kept only letters, digits, "_", "." and "-". */
export function msaExportRows<T extends MsaSequenceInput>(rows: readonly T[], legacy = false): { name: string; sequence: string }[] {
  const used = new Set<string>();
  return rows.map((row, index) => {
    const sourceName = row.name + (row.orientation === "reverse-complement" ? "_reverse_complement" : "")
      + (row.rotation ? `_origin_${row.rotation + 1}` : "");
    const base = sourceName.trim().replace(/\s+/g, "_").replace(legacy ? /[^\p{L}\p{N}_.-]/gu : /[^\p{L}\p{M}\p{N}\p{P}\p{S}]/gu, "_") || `Sequence_${index + 1}`;
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = `${base}_${suffix++}`;
    used.add(name);
    return { name, sequence: row.sequence };
  });
}

/** An aligner may reorder rows and insert gaps. Every input ID and residue must survive. */
export function verifyExternalMsaRows(
  inputs: readonly { name: string; sequence: string }[],
  aligned: readonly { name: string; sequence: string }[],
): { name: string; sequence: string }[] {
  const ids = new Set(inputs.map((row) => row.name));
  const output = new Map<string, typeof aligned[number]>();
  for (const row of aligned) {
    if (!ids.has(row.name)) throw new Error(`External aligner returned unexpected row "${row.name}".`);
    if (output.has(row.name)) throw new Error(`External aligner duplicated row "${row.name}".`);
    output.set(row.name, row);
  }
  const residues = (sequence: string): string => sequence.replace(/[\s.-]/g, "").toUpperCase();
  return inputs.map((input) => {
    const row = output.get(input.name);
    if (!row) throw new Error(`External aligner output is missing row "${input.name}".`);
    if (residues(row.sequence) !== residues(input.sequence)) {
      throw new Error(`External aligner changed residues in row "${input.name}".`);
    }
    return row;
  });
}

/**
 * The name the dialog showed for each saved row. The saved FASTA holds export
 * IDs; the block's input adjustments keep the names they were made from.
 */
export function msaDisplayNames(aligned: readonly { name: string }[], adjustments: unknown, displayNames?: unknown): string[] {
  const named = (Array.isArray(adjustments) ? adjustments : []).filter((a): a is MsaInputAdjustment => typeof a?.name === "string");
  // Blocks saved by earlier versions carry the legacy IDs: read the IDs as the scheme every saved row matches.
  const inputs = named.map((a) => ({ ...a, sequence: "" }));
  const ids = [false, true].map((legacy) => msaExportRows(inputs, legacy).map((row) => row.name));
  const names = new Map((ids.find((list) => aligned.every((row) => list.includes(row.name))) ?? ids[0]).map((id, index) => [id, named[index].name]));
  if (displayNames && typeof displayNames === "object" && !Array.isArray(displayNames)) {
    for (const [id, name] of Object.entries(displayNames)) {
      if (typeof name === "string" && name.trim()) names.set(id, name);
    }
  }
  return aligned.map((row) => names.get(row.name) ?? row.name);
}

/** All saved witnesses count for privacy, including ambiguous legacy IDs.
 * A later display-name edit cannot revoke the original input's evidence. */
export function msaNameEvidence(name: string, adjustments: unknown, displayNames?: unknown): string {
  const inputs = (Array.isArray(adjustments) ? adjustments : [])
    .filter((value): value is MsaInputAdjustment => typeof value?.name === "string")
    .map(value => ({ ...value, sequence: "" }));
  const witnesses = new Set([name]);
  for (const legacy of [false, true]) msaExportRows(inputs, legacy).forEach((row, index) => {
    if (row.name === name) witnesses.add(inputs[index].name);
  });
  if (displayNames && typeof displayNames === "object" && !Array.isArray(displayNames)) {
    const display = (displayNames as Record<string, unknown>)[name];
    if (typeof display === "string") witnesses.add(display);
  }
  return [...witnesses].join("\n");
}

export function msaSerializedArtifacts(
  result: Pick<MsaResult, "aligned" | "guideTree" | "directComparisons"> & { comparedWith?: "consensus" },
  privacy?: { records<T>(rows: readonly T[], evidence: (row: T) => string): T[]; label?(text: string): string },
  displayNames?: readonly string[],
  originalTreeName?: (name: string) => string,
): {
  rows: { name: string; sequence: string }[];
  newick: string;
  directComparisons?: MsaDirectComparison[];
} {
  // Match the scientist's original labels before whitespace, strand and origin
  // adjustments turn them into format-specific identifiers.
  const sourceRows = result.aligned.map((row, index) => ({ ...row, displayName: displayNames?.[index] ?? row.name }));
  const aligned = privacy ? privacy.records(sourceRows, row => `${row.displayName === row.name ? "" : row.displayName + "\n"}${originalTreeName?.(row.name) ?? ""}\n${row.name}\n${row.sequence.replace(/-/g, "")}`) : result.aligned;
  const rows = msaExportRows(aligned);
  const ids = new Map(aligned.map((row, index) => [row.name, rows[index].name]));
  const notices = result.comparedWith === "consensus" ? [] : (result.directComparisons ?? []).flatMap(row => {
    const name = ids.get(row.name), reference = ids.get(row.reference);
    return name && reference ? [{ ...row, name, reference, notice: privacy?.label?.(row.notice) ?? row.notice }] : [];
  });
  const directComparisons = notices.length ? { directComparisons: notices } : {};
  if (!result.guideTree) return { rows, newick: "", ...directComparisons };
  const projectTree = (node: NewickTreeNode): NewickTreeNode | null => {
    if (node.children.length === 0) {
      // A saved tree can outlive a deleted or renamed alignment row. Screen
      // every leaf using the saved original label, even if no row was omitted.
      const originalName = originalTreeName?.(node.name)
        ?? sourceRows.find(row => row.name === node.name)?.displayName ?? node.name;
      if (privacy && !privacy.records([node], leaf => `${originalName}\n${leaf.name}`).length) return null;
      const id = ids.get(node.name);
      // A current row may be private by its bases; an absent row is screened
      // by its own label above, independently of other omitted rows.
      if (!id && sourceRows.some(row => row.name === node.name)) return null;
      node.name = id ?? node.name;
    } else {
      // Withhold a private internal label while preserving its public branches.
      if (node.name && privacy && !privacy.records([node], branch => `${originalTreeName?.(branch.name) ?? ""}\n${branch.name}`).length) node.name = "";
      node.children = node.children.map(projectTree).filter((child): child is NewickTreeNode => child !== null);
      if (!node.children.length) return null;
    }
    return node;
  };
  const tree = projectTree(parseNewick(result.guideTree, { preserveOmittedBranchLengths: true }));
  return { rows, newick: tree ? formatNewick(tree, { fullPrecision: true }) : "", ...directComparisons };
}

/**
 * Parse Stockholm 1.0 alignment output.
 * Supports the common simple form with sequence rows plus optional #=GC/#=GS
 * annotations. Annotation rows are ignored; sequence chunks are concatenated
 * by name across blocks.
 */
export function parseStockholm(source: string): AlignedFastaParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (typeof source !== "string") {
    return { ok: false, aligned: [], errors: ["Stockholm input must be a string"], warnings };
  }
  if (!source.trim()) {
    return { ok: false, aligned: [], errors: ["Empty input"], warnings };
  }

  const rows = interleavedMsaRows("Stockholm", errors);
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const header = lines.find((line) => line.trim());
  if (header && !header.trim().startsWith("# STOCKHOLM")) {
    warnings.push("First non-blank line is not a STOCKHOLM header.");
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();
    if (!trimmed) { rows.nextBlock(); continue; }
    // Preserve the existing trailing-prose tolerance but never drop a second
    // alignment record silently.
    if (trimmed === "//") {
      const nextHeader = lines.findIndex((rest, index) => index > lineIndex && /^#\s*STOCKHOLM\b/i.test(rest.trim()));
      if (nextHeader >= 0) errors.push(`Multiple Stockholm records are not supported (second header at line ${nextHeader + 1})`);
      break;
    }
    if (trimmed.startsWith("#")) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length !== 2) {
      errors.push(`Malformed Stockholm sequence row at line ${lineIndex + 1}`);
      continue;
    }
    const [name, chunk] = tokens;
    if (!/^[A-Za-z.\-*]+$/.test(chunk)) {
      errors.push(`Stockholm sequence "${name}" contains unsupported alignment characters at line ${lineIndex + 1}`);
      continue;
    }
    rows.append(name, chunk.toUpperCase().replace(/\./g, "-"), lineIndex + 1);
  }

  const aligned = rows.aligned();
  if (errors.length > 0) {
    return { ok: false, aligned, errors, warnings };
  }
  if (aligned.length < 2) {
    errors.push(`Stockholm alignment requires at least 2 sequences; found ${aligned.length}`);
    return { ok: false, aligned, errors, warnings };
  }
  if (aligned.some((entry) => entry.sequence.length > MAX_EXTERNAL_MSA_SEQUENCE_LENGTH)) {
    errors.push(`Stockholm alignment row exceeds the ${MAX_EXTERNAL_MSA_SEQUENCE_LENGTH}-character limit.`);
    return { ok: false, aligned, errors, warnings };
  }
  const lengths = aligned.map((a) => a.sequence.length);
  if (!lengths.every((length) => length === lengths[0])) {
    errors.push(`Sequences have different lengths after Stockholm parsing: ${lengths.join(", ")}`);
    return { ok: false, aligned, errors, warnings };
  }
  try { assertAlignedRows(aligned); }
  catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { ok: false, aligned, errors, warnings };
  }
  return { ok: true, aligned, errors, warnings };
}

/**
 * Serialize aligned sequences to Stockholm 1.0 (.sto) format.
 * Uses 60-char interleaved blocks with a `#=GC seq_cons` conservation line.
 */
export function formatStockholm(
  aligned: { name: string; sequence: string }[],
  conservation?: number[],
  alphabet?: MsaAlphabet,
): string {
  if (aligned.length === 0) return "";
  const validated = assertAlignedRows(aligned, 1);
  const resolvedAlphabet = alphabet ??
    (validated.sequences.every((sequence) => !/[A-Z]/.test(sequence)) ? "dna" : detectMsaAlphabet(aligned));
  for (const name of validated.names) {
    if (/\s/.test(name) || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
      throw new Error(`Stockholm sequence name "${name}" must be a single non-whitespace identifier.`);
    }
  }
  const BLOCK = 60;
  const alignLen = validated.length;
  const consLabel = "#=GC seq_cons";
  const maxLabel = Math.max(consLabel.length, ...validated.names.map((name) => name.length));
  const pad = maxLabel + 2;
  const conservationSymbols = Array.from({ length: alignLen }, (_, col) =>
    msaColumnConservationSymbol(validated.sequences.map((sequence) => sequence[col]), conservation?.[col], resolvedAlphabet)
      .replace(/ /g, "."),
  );
  const lines: string[] = ["# STOCKHOLM 1.0", ""];
  for (let start = 0; start < alignLen; start += BLOCK) {
    const end = Math.min(start + BLOCK, alignLen);
    for (let index = 0; index < validated.names.length; index++) {
      lines.push(`${validated.names[index].padEnd(pad, " ")}${validated.sequences[index].slice(start, end)}`);
    }
    lines.push(`${consLabel.padEnd(pad, " ")}${conservationSymbols.slice(start, end).join("")}`);
    lines.push("");
  }
  lines.push("//", "");
  return lines.join("\n");
}

/**
 * Serialize aligned sequences to relaxed interleaved PHYLIP (.phy) format.
 */
export function formatPhylip(aligned: { name: string; sequence: string }[]): string {
  if (aligned.length === 0) return "";
  const validated = assertAlignedRows(aligned, 1);
  for (const name of validated.names) {
    if (/\s/.test(name) || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
      throw new Error(`PHYLIP sequence name "${name}" must be a single non-whitespace identifier.`);
    }
  }
  const BLOCK = 60;
  const alignLen = validated.length;
  const namePad = Math.max(10, ...validated.names.map((name) => name.length)) + 2;
  const lines: string[] = [` ${validated.names.length} ${alignLen}`];
  for (let start = 0; start < alignLen; start += BLOCK) {
    const end = Math.min(start + BLOCK, alignLen);
    for (let index = 0; index < validated.names.length; index++) {
      const chunk = validated.sequences[index].slice(start, end);
      const prefix = start === 0 ? validated.names[index].padEnd(namePad, " ") : " ".repeat(namePad);
      lines.push(`${prefix}${chunk}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Serialize aligned sequences (and optional guide tree) to NEXUS (.nex) format.
 */
export function formatNexus(
  aligned: { name: string; sequence: string }[],
  alphabet?: MsaAlphabet,
  guideTree?: string,
): string {
  if (aligned.length === 0) return "";
  const validated = assertAlignedRows(aligned, 1);
  const resolvedAlphabet = alphabet ??
    (validated.sequences.every((sequence) => !/[A-Z]/.test(sequence)) ? "dna" : detectMsaAlphabet(aligned));
  const label = formatMsaAlphabetLabel(aligned, resolvedAlphabet);
  const datatype = resolvedAlphabet === "protein" ? "PROTEIN" : label === "RNA" ? "RNA" : "DNA";
  const quoteTaxon = (name: string): string =>
    /[\s()[\]{}/\\,;:=*'"`+<>-]/.test(name) ? `'${name.replace(/'/g, "''")}'` : name;
  const quoted = validated.names.map(quoteTaxon);
  const pad = Math.max(...quoted.map((name) => name.length)) + 2;
  const lines: string[] = [
    "#NEXUS",
    "",
    "BEGIN DATA;",
    `  DIMENSIONS NTAX=${validated.names.length} NCHAR=${validated.length};`,
    `  FORMAT DATATYPE=${datatype} GAP=- MISSING=?;`,
    "  MATRIX",
    ...validated.names.map((_, index) => `    ${quoted[index].padEnd(pad, " ")}${validated.sequences[index]}`),
    "  ;",
    "END;",
  ];
  const trimmedTree = guideTree?.trim();
  if (trimmedTree) {
    const withSemi = trimmedTree.endsWith(";") ? trimmedTree : `${trimmedTree};`;
    lines.push("", "BEGIN TREES;", `  TREE guide = ${withSemi}`, "END;");
  }
  lines.push("");
  return lines.join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// External aligner interface
// ────────────────────────────────────────────────────────────────────────────

export interface ExternalAlignerOptions {
  binaryPath: string;
  vaultRoot?: string;
  type: "clustalo" | "muscle";
  alphabet?: MsaAlphabet;
  extraArgs?: string[];
  /** Cancels the external child when the owning UI/HTTP request ends. */
  signal?: AbortSignal;
  scope?: LocalModuleRunScope;
}

export interface ExternalAlignerResult {
  ok: boolean;
  aligned: { name: string; sequence: string }[];
  alphabet?: MsaAlphabet;
  /** Derived Newick tree from aligned output, when parsing succeeds. */
  guideTree?: string;
  /** Tree metadata explaining whether the tree was derived or supplied. */
  treeMetadata?: MsaTreeMetadata;
  stderr: string;
  errors: string[];
  code?: string;
}

/**
 * Run a configured alignment binary in a private temporary directory with
 * the same process containment and output limits as local module adapters.
 */
export async function runExternalAligner(
  sequences: { name: string; sequence: string }[],
  opts: ExternalAlignerOptions,
): Promise<ExternalAlignerResult> {
  if (!opts.binaryPath) {
    throw new Error("External aligner binaryPath is required");
  }
  if (/[;&|`$(){}[\]!#~\u0000-\u001f\u007f]/.test(opts.binaryPath)) {
    throw new Error("External aligner path contains illegal shell metacharacters or control characters.");
  }

  assertMsaSequenceBudgets(sequences, "external");
  assertUniqueMsaNames(sequences);
  const { alphabet } = resolveMsaConfiguration(sequences, opts.alphabet);
  const failure = (code: string, message: string): ExternalAlignerResult => ({ ok: false, aligned: [], stderr: "", errors: [message], code });
  const { localModuleReviewedPath, runContainedLocalTool } = await import("../modules/local-modules");
  const suffixes = process.platform === "win32" && !/\.exe$/i.test(opts.binaryPath) ? ["", ".exe"] : [""];
  const configuredPath = /[\\/]/.test(opts.binaryPath) ? _nodeResolve(opts.binaryPath)
    : localModuleReviewedPath().split(_nodePathDelimiter).flatMap(directory => suffixes.map(suffix => _nodeJoin(directory, opts.binaryPath + suffix))).find(_nodeExistsSync);
  if (!configuredPath) return failure("ALIGNER_NOT_FOUND", "The external aligner executable could not be found.");

  let binaryPath: string;
  try { binaryPath = _nodeRealpathSync.native(configuredPath); }
  catch { return failure("ALIGNER_NOT_FOUND", "The external aligner executable could not be found."); }
  if (opts.vaultRoot && isVaultProgramPath(binaryPath, opts.vaultRoot)) {
    throw new Error("Command path resolves inside the active vault and cannot be used by a local module.");
  }

  const tmpDir = await _nodeMkdtemp(_nodeJoin(_nodeTmpdir(), "molbio-ext-align-"));
  const inputPath = _nodeJoin(tmpDir, "input.fa");
  const outputPath = opts.type === "muscle" ? _nodeJoin(tmpDir, "alignment.fa") : undefined;

  try {
    const exported = msaExportRows(sequences, true).map(row => ({ ...row, sequence: row.sequence.replace(/[\s.-]/g, "") }));
    await _nodeWriteFile(inputPath, emitMultiFasta(exported), { encoding: "utf8", mode: 0o600 });
    const args = outputPath
      ? ["-align", inputPath, "-output", outputPath, alphabet === "protein" ? "-amino" : "-nt"]
      : ["-i", inputPath, "--outfmt=clu", `--seqtype=${alphabet === "protein" ? "Protein" : formatMsaAlphabetLabel(exported, alphabet) === "RNA" ? "RNA" : "DNA"}`];

    let output: string;
    try {
      output = await runContainedLocalTool(binaryPath, [...args, ...(opts.extraArgs ?? [])], {
        directory: tmpDir, timeoutMs: 30_000, signal: opts.signal, scope: opts.scope, outputPath,
      });
    } catch (error) {
      switch ((error as NodeJS.ErrnoException).code) {
        case "LOCAL_MODULE_CANCELLED": return failure("ALIGNER_CANCELLED", "External alignment was cancelled.");
        case "LOCAL_MODULE_TIMEOUT": return failure("ALIGNER_TIMEOUT", "External alignment timed out after 30 seconds.");
        case "LOCAL_MODULE_OUTPUT_LIMIT": return failure("ALIGNER_OUTPUT_LIMIT", "External aligner output exceeded the size limit.");
        case "MODULE_CHILD_PROCESS_DENIED": return failure("ALIGNER_CONTAINMENT", "MolBio's process restrictions blocked the external aligner.");
        default: return failure("ALIGNER_ERROR", "External aligner failed to produce an alignment.");
      }
    }

    const parseResult = opts.type === "clustalo" ? parseClustalAln(output) : parseAlignedFasta(output);
    if (!parseResult.ok) {
      return failure("ALIGNER_INVALID_OUTPUT", "External aligner returned an invalid alignment.");
    }

    let aligned: { name: string; sequence: string }[];
    try {
      aligned = verifyExternalMsaRows(exported, parseResult.aligned)
        .map((row, index) => ({ ...row, name: sequences[index].name }));
    } catch {
      return failure("ALIGNER_INVALID_OUTPUT", "External aligner output did not preserve the input rows and residues.");
    }
    const msaResult = buildMsaResultFromAligned(aligned, { alphabet });

    return {
      ok: true,
      aligned: msaResult.aligned,
      alphabet: msaResult.alphabet,
      guideTree: msaResult.guideTree,
      treeMetadata: msaResult.treeMetadata,
      stderr: "",
      errors: [],
    };
  } finally {
    await _nodeRm(tmpDir, { recursive: true, force: true });
  }
}
