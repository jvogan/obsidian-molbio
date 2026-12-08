import type { Plasmid } from "./types";
import { PRIMER_DESIGN_DEFAULTS, analyzePrimerPairFeasibility, designPrimerPairs, type PrimerPair } from "./primer";
import { designPcrEndpointPrimers } from "./primer-tails";
import { extractRange } from "./bio";
import { insertFeatureLine, serializeFeatureLine } from "./feature-yaml";

/** Pair-mode contract used by the primer dialog, including its edge adjustment. */
export function previewAgentPrimerDesign(plasmid: Plasmid, input: Record<string, unknown>) {
  if (!plasmid.sequence) throw new Error("The plasmid has no sequence.");
  const templateLength = plasmid.sequence.length;
  const range = input.range as { start?: number; end?: number } | undefined;
  const feature = input.featureId === undefined ? undefined
    : plasmid.features.find((item) => item.id === input.featureId);
  if (input.featureId !== undefined && (!feature || range)) throw new Error("Choose an existing feature ID or a range.");
  const start = feature?.start ?? range?.start;
  const end = feature?.end ?? range?.end;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start! < 1 || end! < 1 || start! > templateLength || end! > templateLength
    || (plasmid.topology !== "circular" && end! < start!)
    || ((end! - start! + templateLength) % templateLength + 1) < 5) {
    throw new Error("Choose a region of at least 5 bp within the template.");
  }
  const options = (input.options ?? {}) as Record<string, unknown>;
  if (typeof options !== "object" || Array.isArray(options)) throw new Error("options must be an object.");
  const allowed = new Set(["targetTm", "tmTolerance", "minProductSize", "maxProductSize", "lengthRange", "primersAtRegionEnds"]);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown primer option: ${key}.`);
  const number = (key: string, fallback: number) => {
    const value = options[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} must be finite.`);
    return value;
  };
  const targetTm = number("targetTm", PRIMER_DESIGN_DEFAULTS.targetTm);
  const tmTolerance = number("tmTolerance", PRIMER_DESIGN_DEFAULTS.tmTolerance);
  const minProductSize = number("minProductSize", 100);
  const maxProductSize = number("maxProductSize", 3000);
  const lengthRange = options.lengthRange ?? [PRIMER_DESIGN_DEFAULTS.minLength, PRIMER_DESIGN_DEFAULTS.maxLength];
  if (!Array.isArray(lengthRange) || lengthRange.length !== 2 || !lengthRange.every(Number.isSafeInteger)
    || lengthRange[0] < 10 || lengthRange[1] > 60 || lengthRange[0] > lengthRange[1]
    || tmTolerance < 0.5 || tmTolerance > 10 || targetTm < 40 || targetTm > 80
    || !Number.isSafeInteger(minProductSize) || !Number.isSafeInteger(maxProductSize)
    || minProductSize < 1 || maxProductSize < minProductSize) throw new Error("Invalid primer design options.");
  if (options.primersAtRegionEnds !== undefined && typeof options.primersAtRegionEnds !== "boolean") {
    throw new Error("primersAtRegionEnds must be a boolean.");
  }
  const endpointMode = options.primersAtRegionEnds === true
    || (plasmid.topology === "linear" && (start === 1 || end === templateLength));
  const warnings: string[] = [];
  let effectiveStart = start!;
  let effectiveEnd = end!;
  let pairs: PrimerPair[];
  if (endpointMode) {
    if ((end! - start! + templateLength) % templateLength + 1 < lengthRange[0]) throw new Error(`Choose a region of at least ${lengthRange[0]} bp for primers at its ends.`);
    pairs = [designPcrEndpointPrimers(plasmid.sequence, start!, end!, {
      targetTm, tmTolerance, lengthRange: lengthRange as [number, number], topology: plasmid.topology,
    })];
  } else {
    const feasibility = plasmid.topology === "circular" ? null : analyzePrimerPairFeasibility(start!, end!, templateLength, lengthRange[0]);
    if (feasibility && !feasibility.feasible) throw new Error(feasibility.errorMessage ?? "The template cannot fit the requested primers.");
    effectiveStart = feasibility?.clampedStart ?? start!;
    effectiveEnd = feasibility?.clampedEnd ?? end!;
    if (feasibility?.notice) warnings.push(feasibility.notice);
    pairs = designPrimerPairs(plasmid.sequence, effectiveStart, effectiveEnd, {
      targetTm, tmTolerance, minProductSize, maxProductSize, topology: plasmid.topology,
      lengthRange: lengthRange as [number, number], flankingWindow: 40, maxCandidates: 10,
    });
  }
  return { pairs, warnings, range: { start: effectiveStart, end: effectiveEnd }, endpointMode };
}

/** Both map features are validated and inserted in one source transaction. */
export function saveAgentPrimerPair(source: string, plasmid: Plasmid, pair: PrimerPair): string {
  let next = source;
  for (const [direction, candidate, strand] of [
    ["fwd", pair?.forward, "+"], ["rev", pair?.reverse, "-"],
  ] as const) {
    if (!candidate || !Number.isSafeInteger(candidate.start) || !Number.isSafeInteger(candidate.end)
      || candidate.start < 1 || candidate.end < 1 || candidate.start > (plasmid.sequence?.length ?? 0) || candidate.end > (plasmid.sequence?.length ?? 0)
      || (candidate.start > candidate.end && plasmid.topology !== "circular")) {
      throw new Error("The primer pair has invalid binding coordinates.");
    }
    if (candidate.seq !== extractRange(plasmid, candidate.start, candidate.end, strand === "+" ? 1 : -1)) {
      throw new Error("The primer sequence does not match its template binding region.");
    }
    next = insertFeatureLine(next, serializeFeatureLine({
      name: `${plasmid.name.replace(/\s+/g, "_")}_${direction}_${candidate.start}`,
      start: candidate.start, end: candidate.end, strand, type: "primer_bind",
    }));
  }
  return next;
}
