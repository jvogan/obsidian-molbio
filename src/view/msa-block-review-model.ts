import { parseYaml } from "obsidian";
import { buildMsaResultFromAligned, msaDisplayNames, msaExportRows, parseAlignedFasta, savedConsensusThreshold, type MsaResult, type MsaConsensusThreshold, type MsaTreeMetadata } from "../plasmid/msa";
import { collectTreeLeaves, validateTreeAgainstAlignment } from "../plasmid/msa-tree";
import { formatNewick, parseNewick } from "../plasmid/phylo-render";
import { msaSavedDirectComparisons } from "../plasmid/msa-reference-stats";
import type { MsaComparison, MsaRowSource } from "./msa-result-overview";

export interface MsaBlockReviewModel {
  title: string;
  /** `comparedWith: "consensus"` when the alignment was saved with no reference row. */
  result: MsaResult & MsaComparison;
  backend: string;
  treeMethod: string;
  treeSource: string;
  /** Per aligned row: how its residue numbers map back to the source. */
  rowSources?: (MsaRowSource | undefined)[];
  /** Labels from the recorded inputs, before any display-only renames. */
  inputNames?: string[];
  /** Raw YAML provenance retained for tab/workbench jump-back and re-alignment. */
  sourceRevisions?: unknown;
  inputAdjustments?: unknown;
  displayNames?: unknown;
  consensusThreshold?: MsaConsensusThreshold;
}

export function parseMsaBlockReviewModel(source: string): { ok: true; model: MsaBlockReviewModel } | { ok: false; error: string } {
  let yaml: {
    title?: unknown;
    alignedFasta?: unknown;
    newick?: unknown;
    alphabet?: unknown;
    backend?: unknown;
    treeMetadata?: unknown;
    inputAdjustments?: unknown;
    sourceRevisions?: unknown;
    comparedWith?: unknown;
    consensusThreshold?: unknown;
    directComparisons?: unknown;
    displayNames?: unknown;
  };
  try {
    const parsed = parseYaml(source);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "molbio-msa block body must be a YAML mapping." };
    }
    yaml = parsed as typeof yaml;
  } catch (err) {
    return { ok: false, error: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` };
  }

  const alignedFasta = typeof yaml.alignedFasta === "string" ? yaml.alignedFasta.trim() : "";
  if (!alignedFasta) return { ok: false, error: 'molbio-msa block requires an "alignedFasta" field.' };
  const parsedFasta = parseAlignedFasta(alignedFasta);
  if (!parsedFasta.ok) {
    return { ok: false, error: parsedFasta.errors.join("; ") || "Could not parse aligned FASTA." };
  }
  const rawTitle = yaml["title"];
  const consensusThreshold = savedConsensusThreshold(yaml.consensusThreshold);
  const rawAlphabet = typeof yaml.alphabet === "string" ? yaml.alphabet.trim().toLowerCase() : "";
  if (rawAlphabet && rawAlphabet !== "dna" && rawAlphabet !== "protein") {
    return { ok: false, error: `molbio-msa alphabet must be "dna" or "protein"; found "${rawAlphabet}".` };
  }
  const newick = typeof yaml.newick === "string" ? yaml.newick.trim() : "";
  const backend = typeof yaml.backend === "string" ? yaml.backend.trim() : "";
  const treeMetadata = yaml.treeMetadata != null
    && typeof yaml.treeMetadata === "object"
    && !Array.isArray(yaml.treeMetadata)
    ? yaml.treeMetadata as Record<string, unknown>
    : {};
  const parsedTreeMetadata = parseSavedTreeMetadata(
    yaml.treeMetadata,
    newick,
    parsedFasta.aligned.map((row) => row.name),
  );
  try {
    const built = buildMsaResultFromAligned(parsedFasta.aligned, {
      guideTree: newick,
      treeMetadata: parsedTreeMetadata,
      deriveTree: false,
      consensusThreshold,
      alphabet: rawAlphabet === "dna" || rawAlphabet === "protein" ? rawAlphabet : undefined,
    });
    const treeSource = built.treeMetadata?.source
      ?? (typeof treeMetadata.source === "string" && treeMetadata.source.trim()
        ? treeMetadata.source.trim()
        : newick ? "imported" : "none");
    const treeMethod = built.treeMetadata?.method
      ?? (typeof treeMetadata.method === "string" && treeMetadata.method.trim()
        ? treeMetadata.method.trim()
        : newick ? (treeSource === "imported" ? "imported" : "UPGMA") : "none");
    return {
      ok: true,
      model: {
        title: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : "Multiple sequence alignment",
        result: {
          ...built,
          ...(yaml.directComparisons === undefined ? {} : { directComparisons: msaSavedDirectComparisons(yaml.directComparisons, parsedFasta.aligned) }),
          ...(yaml.comparedWith === "consensus" ? { comparedWith: "consensus" as const } : {}),
        },
        backend,
        consensusThreshold,
        treeMethod,
        treeSource,
        inputNames: msaDisplayNames(parsedFasta.aligned, yaml.inputAdjustments),
        rowSources: msaBlockRowSources(parsedFasta.aligned, yaml.inputAdjustments, yaml.sourceRevisions),
        sourceRevisions: yaml.sourceRevisions,
        inputAdjustments: yaml.inputAdjustments,
        displayNames: yaml.displayNames,
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function parseSavedTreeMetadata(
  raw: unknown,
  newick: string,
  alignmentNames: readonly string[],
): MsaTreeMetadata | undefined {
  if (!newick || !raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const source = typeof record.source === "string" ? record.source.trim() : "";
  if (source !== "guide" && source !== "derived" && source !== "imported") return undefined;
  const distanceMetric = typeof record.distanceMetric === "string" ? record.distanceMetric.trim() : "";
  const savedWarnings = Array.isArray(record.warnings)
    ? record.warnings.filter((value): value is string => typeof value === "string")
    : [];
  let labels: string[] = [];
  let normalizedNewick = newick;
  const validationWarnings: string[] = [];
  try {
    const root = parseNewick(newick, { preserveOmittedBranchLengths: true });
    normalizedNewick = formatNewick(root, { fullPrecision: true });
    labels = collectTreeLeaves(root);
    if (alignmentNames.length > 0) {
      validationWarnings.push(...validateTreeAgainstAlignment(root, alignmentNames).warnings);
    }
  } catch {
    // Let buildMsaResultFromAligned report the malformed Newick error consistently.
  }
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const warning of [...savedWarnings, ...validationWarnings]) {
    if (seen.has(warning)) continue;
    seen.add(warning);
    warnings.push(warning);
  }
  const resolvedMethod: MsaTreeMetadata["method"] = source === "imported" ? "imported" : "UPGMA";
  const resolvedDistanceMetric: MsaTreeMetadata["distanceMetric"] = source === "imported"
    ? "imported-newick"
    : distanceMetric === "pairwise-alignment-identity"
      ? "pairwise-alignment-identity"
      : distanceMetric === "pairwise-overlap-identity"
        ? "pairwise-overlap-identity"
        : "aligned-column-p-distance";
  return {
    source,
    method: resolvedMethod,
    distanceMetric: resolvedDistanceMetric,
    newick: normalizedNewick,
    labels,
    leafCount: labels.length,
    warnings,
  };
}

/**
 * Link each saved row (by its export name) to its input adjustment, and a
 * region row (display name ending "(start..end)") to the source revision with
 * that range. Rows without a match keep row-relative numbers.
 */
function msaBlockRowSources(rows: readonly { name: string }[], adjustments: unknown, revisions: unknown): (MsaRowSource | undefined)[] {
  const valid = Array.isArray(adjustments) ? adjustments.filter((a): a is { name: string; orientation: "forward" | "reverse-complement"; rotation: number; circular?: boolean } =>
    typeof a?.name === "string" && (a.orientation === "forward" || a.orientation === "reverse-complement") && Number.isInteger(a.rotation ?? 0)) : [];
  const ranges = (Array.isArray(revisions) ? revisions : []).map((revision) => revision?.range)
    .filter((range): range is { start: number; end: number } => Number.isInteger(range?.start) && Number.isInteger(range?.end));
  // Blocks saved by earlier versions carry the legacy IDs: read the IDs as the scheme every saved row matches.
  const inputs = valid.map((a) => ({ name: a.name, sequence: "", orientation: a.orientation, rotation: a.rotation }));
  const ids = [false, true].map((legacy) => msaExportRows(inputs, legacy).map((row) => row.name));
  const byName = new Map((ids.find((list) => rows.every((row) => list.includes(row.name))) ?? ids[0]).map((name, index) => [name, valid[index]]));
  return rows.map((row) => {
    const adjustment = byName.get(row.name);
    if (!adjustment) return undefined;
    const suffix = adjustment.name.match(/\((\d+)(?:\.\.|[:-])(\d+)\)$/);
    const named = Array.isArray(revisions) ? revisions.find(revision => revision?.rowName === adjustment.name) : undefined;
    const range = named ? ranges.find(r => r === named.range)
      : suffix ? ranges.find((r) => r.start === Number(suffix[1]) && r.end === Number(suffix[2])) : undefined;
    return { ...(range ? { range } : {}), reverse: adjustment.orientation === "reverse-complement", rotation: adjustment.rotation ?? 0,
      ...(adjustment.circular === true ? { circular: true } : {}) };
  });
}
