/**
 * msa-tree.ts - Pure helpers for MSA-linked tree artifacts.
 *
 * Imported Newick trees are real artifacts, not generated guide trees. These
 * helpers keep parsing, label validation, and metadata construction reusable
 * across modal UI, markdown block rendering, HTTP/agent surfaces, and tests.
 */

import { formatNewick, parseNewick, type TreeNode } from "./phylo-render";
import type { MsaTreeMetadata } from "./msa";

export interface TreeAlignmentValidation {
  ok: boolean;
  treeLabels: string[];
  alignmentLabels: string[];
  missingInAlignment: string[];
  missingInTree: string[];
  duplicateTreeLabels: string[];
  duplicateAlignmentLabels: string[];
  warnings: string[];
}

export interface MsaTreeArtifactEntry {
  path: string;
  kind: string;
  mime: string;
  sha256?: string;
  source?: string;
  role?: string;
  filename?: string;
}

export interface ImportedTreeMetadataOptions {
  filename?: string;
  path?: string;
  sha256?: string;
  mime?: string;
  source?: string;
  role?: string;
  sourceArtifact?: Partial<MsaTreeArtifactEntry>;
}

export type ImportedMsaTreeMetadata = MsaTreeMetadata & {
  originalFilename?: string;
  originalPath?: string;
  sourceArtifact?: MsaTreeArtifactEntry;
};

export interface NewickArtifactFormatOptions {
  precision?: number;
  trailingSemicolon?: boolean;
}

export function collectTreeLeaves(root: TreeNode): string[] {
  const leaves: string[] = [];
  const visit = (node: TreeNode) => {
    if (node.children.length === 0) {
      leaves.push(node.name);
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return leaves;
}

export function duplicateLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return [...duplicates].sort((a, b) => a.localeCompare(b));
}

export function validateTreeAgainstAlignment(
  root: TreeNode,
  alignmentNames: readonly string[],
): TreeAlignmentValidation {
  const treeLabels = collectTreeLeaves(root);
  const alignmentLabels = [...alignmentNames];
  const alignmentSet = new Set(alignmentLabels);
  const treeSet = new Set(treeLabels);
  const duplicateTreeLabels = duplicateLabels(treeLabels);
  const duplicateAlignmentLabels = duplicateLabels(alignmentLabels);

  const missingInAlignment = uniqueSorted(treeLabels.filter((label) => !alignmentSet.has(label)));
  const missingInTree = uniqueSorted(alignmentLabels.filter((label) => !treeSet.has(label)));
  const warnings: string[] = [];

  if (duplicateTreeLabels.length > 0) {
    warnings.push(`Tree contains duplicate leaf labels: ${duplicateTreeLabels.join(", ")}.`);
  }
  if (duplicateAlignmentLabels.length > 0) {
    warnings.push(`Alignment contains duplicate sequence labels: ${duplicateAlignmentLabels.join(", ")}.`);
  }
  if (missingInAlignment.length > 0) {
    warnings.push(`Tree labels not found in alignment: ${missingInAlignment.join(", ")}.`);
  }
  if (missingInTree.length > 0) {
    warnings.push(`Alignment labels not found in tree: ${missingInTree.join(", ")}.`);
  }

  return {
    ok: warnings.length === 0,
    treeLabels,
    alignmentLabels,
    missingInAlignment,
    missingInTree,
    duplicateTreeLabels: duplicateTreeLabels.sort((a, b) => a.localeCompare(b)),
    duplicateAlignmentLabels,
    warnings,
  };
}

export function buildImportedTreeMetadata(
  newick: string,
  alignmentNames: readonly string[] = [],
  options: ImportedTreeMetadataOptions = {},
): ImportedMsaTreeMetadata {
  const root = parseNewick(newick, { preserveOmittedBranchLengths: true });
  const labels = collectTreeLeaves(root);
  const validation = alignmentNames.length > 0
    ? validateTreeAgainstAlignment(root, alignmentNames)
    : {
        warnings: [],
      };
  const sourceArtifact = normalizeSourceArtifact(options);
  return {
    source: "imported",
    method: "imported",
    distanceMetric: "imported-newick",
    newick: formatNewick(root, { fullPrecision: true }),
    labels,
    leafCount: labels.length,
    warnings: [...validation.warnings],
    ...(options.filename ? { originalFilename: options.filename } : {}),
    ...(options.path ? { originalPath: options.path } : {}),
    ...(sourceArtifact ? { sourceArtifact } : {}),
  };
}

export function formatNewickArtifact(
  newick: string,
  options: NewickArtifactFormatOptions = {},
): string {
  return formatNewick(parseNewick(newick, { preserveOmittedBranchLengths: true }), {
    precision: options.precision,
    fullPrecision: options.precision === undefined,
    trailingSemicolon: options.trailingSemicolon,
  });
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export function inferNewickMime(pathOrName: string | undefined): string {
  const value = pathOrName ?? "";
  if (/\.tree$/i.test(value)) return "text/x-newick";
  if (/\.newick$/i.test(value)) return "text/x-newick";
  if (/\.nwk$/i.test(value)) return "text/x-newick";
  return "text/x-newick";
}

function normalizeSourceArtifact(options: ImportedTreeMetadataOptions): MsaTreeArtifactEntry | null {
  const raw = options.sourceArtifact ?? {};
  const path = String(raw.path ?? options.path ?? options.filename ?? "").trim();
  if (!path) return null;
  return {
    path,
    kind: String(raw.kind ?? "newick"),
    mime: String(raw.mime ?? options.mime ?? inferNewickMime(path)),
    ...(raw.sha256 ?? options.sha256 ? { sha256: String(raw.sha256 ?? options.sha256) } : {}),
    ...(raw.source ?? options.source ? { source: String(raw.source ?? options.source) } : {}),
    ...(raw.role ?? options.role ? { role: String(raw.role ?? options.role) } : {}),
    ...(raw.filename ?? options.filename ? { filename: String(raw.filename ?? options.filename) } : {}),
  };
}
