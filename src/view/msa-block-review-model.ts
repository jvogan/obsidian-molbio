import { parseYaml } from "obsidian";
import { buildMsaResultFromAligned, msaDisplayNames, msaExportRows, parseAlignedFasta, savedConsensusThreshold, type MsaResult, type MsaConsensusThreshold } from "../plasmid/msa";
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
  const treeMethod = typeof treeMetadata.method === "string"
    ? treeMetadata.method.trim()
    : newick
      ? "UPGMA"
      : "none";
  const treeSource = typeof treeMetadata.source === "string"
    ? treeMetadata.source.trim()
    : newick
      ? "guide"
      : "none";
  try {
    return {
      ok: true,
      model: {
        title: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : "Multiple sequence alignment",
        result: {
          ...buildMsaResultFromAligned(parsedFasta.aligned, {
            guideTree: newick,
            deriveTree: false,
            consensusThreshold,
            alphabet: rawAlphabet === "dna" || rawAlphabet === "protein" ? rawAlphabet : undefined,
          }),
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
