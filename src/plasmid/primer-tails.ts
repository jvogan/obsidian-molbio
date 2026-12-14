/**
 * Pure primer preparation helpers. All sequences are written 5'→3'.
 *
 * restrictionSiteTail(site, clamp = "ATAT", extra = ""):
 *   returns the 5' tail alone: clamp + site + extra (clamp must be 4–6 nt).
 * addRestrictionSiteTail(primer, site, clamp = "ATAT", extra = ""):
 *   returns clamp + site + extra + primer (clamp must be 4–6 nt).
 * designPcrEndpointPrimers(template, start, end): PrimerPair
 *   primers whose 5' ends sit exactly on 1-based target start and end, so the
 *   product is the whole target (a feature to clone), not a region around it.
 * designGibsonOverlapPrimers(left, right, options?): GibsonJunctionPrimers
 *   takes adjacent, already oriented linear fragment sequences; returns
 *   leftReverse/rightForward oligos, a 20–30 nt junction-spanning overlap,
 *   and expected leftProduct/rightProduct sequences. The outer PCR primers
 *   are unchanged. Join products by retaining their shared overlap once.
 *   Options: targetTm (default 60 °C), overlapLength (2–200; otherwise ranked at 20–30).
 *   Each fragment's 18–35 nt endpoint arms are ranked jointly for Tm and PCR pair balance.
 *   Throws on invalid DNA or fragments too short to supply annealing arms.
 */
import { reverseComplement } from "./bio";
import { COMMON_ENZYMES } from "./restrict";
import {
  PRIMER_DESIGN_DEFAULTS, PRIMER_STRUCTURE_TM_LIMIT, NO_CLEAN_PRIMER_PAIR_WARNING,
  tmNearestNeighbor, scorePrimer, assessPrimerSpecificity, crossDimerThermodynamics,
  type PrimerPair, type PrimerPairOptions,
} from "./primer";

function primerTailEnzyme(primer: string): string | undefined {
  const prefix = (primer ?? "").slice(0, 14).toUpperCase();
  return COMMON_ENZYMES.find((item) => /^[ACGT]+$/.test(item.recognition) && prefix.includes(item.recognition))?.name;
}

/** Find the smallest annotated feature containing the complete target. */
export function primerTargetForRange(plasmid: { name: string; length: number; features: { name: string; type: string; start: number; end: number }[] }, start: number, end: number): string {
  const n = plasmid.length;
  const distance = (from: number, to: number) => (to - from + n) % n;
  const span = distance(start, end);
  const covering = plasmid.features.filter(f => f.type.toLowerCase() !== "source"
    && distance(f.start, start) + span <= distance(f.start, f.end));
  covering.sort((a, b) => distance(a.start, a.end) - distance(b.start, b.end));
  return covering[0]?.name ?? `${plasmid.name} ${start}..${end}`;
}

export function suggestedPcrPrimerName(template: string, primer: string, direction: "F" | "R"): string {
  const name = template.trim();
  const accession = name.match(/^([A-Z]{1,6}_?\d+)(?:\.\d+)?(?:[\s_]+(.+))?$/);
  const shortName = accession ? (/^\d+\.\.\d+$/.test(accession[2]) ? `${accession[1]} ` : "") + (accession[2] || accession[1]) : name;
  const target = shortName.replace(/[_\s-]*coding[_\s-]*fragment/i, "").replace(/[_\s]+/g, "-").trim() || "Primer";
  return [target, primerTailEnzyme(primer), direction].filter(Boolean).join("-");
}

export function suggestedPcrProductName(template: string, forward: string, reverse: string, index: number): string {
  const target = template
    .replace(/[_\s-]*coding[_\s-]*fragment/i, "")
    .replace(/\s+PCR(?:\s+\d+)?$/i, "")
    .replace(/_/g, " ")
    .trim() || "PCR product";
  const sites = [primerTailEnzyme(forward), primerTailEnzyme(reverse)].filter(Boolean).join("–");
  return `${target} PCR${index > 0 ? ` ${index + 1}` : ""}${sites ? ` (${sites})` : ""}`;
}

function dna(value: string, label: string): string {
  const sequence = value.toUpperCase().replace(/\s+/g, "");
  if (!/^[ACGT]+$/.test(sequence)) throw new Error(`${label} must contain only A, C, G and T.`);
  return sequence;
}

export function restrictionSiteTail(site: string, clamp = "ATAT", extra = ""): string {
  const spacer = dna(clamp, "Clamp");
  if (spacer.length < 4 || spacer.length > 6) throw new Error("Use a 4–6 nt clamp before the restriction site.");
  return spacer + dna(site, "Restriction site") + (extra ? dna(extra, "Extra tail") : "");
}

export function addRestrictionSiteTail(primer: string, site: string, clamp = "ATAT", extra = ""): string {
  const annealing = dna(primer, "Primer");
  return restrictionSiteTail(site, clamp, extra) + annealing;
}

export const GIBSON_PCR_TM_DIFFERENCE = 3;
export const GIBSON_ARM_LENGTH_RANGE: [number, number] = [18, 35];

export type EndpointPrimerOptions = Pick<PrimerPairOptions, "targetTm" | "tmTolerance" | "lengthRange" | "topology" | "forwardTail" | "reverseTail">;

function balancedArms(forwardSource: string, reverseSource: string, options: EndpointPrimerOptions, maxDifference = options.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance) {
  const targetTm = options.targetTm ?? PRIMER_DESIGN_DEFAULTS.targetTm;
  const tolerance = options.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance;
  const [minLength, maxLength] = options.lengthRange ?? [PRIMER_DESIGN_DEFAULTS.minLength, PRIMER_DESIGN_DEFAULTS.maxLength];
  if (!Number.isFinite(targetTm)) throw new Error("Target Tm must be finite.");
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("Tm tolerance must be finite and non-negative.");
  if (!Number.isSafeInteger(minLength) || !Number.isSafeInteger(maxLength)
    || minLength < 10 || maxLength > 60 || minLength > maxLength) throw new Error("Choose ordered primer lengths between 10 and 60 nt.");
  const scoreOptions = { targetTm, targetTmTolerance: tolerance, minLength, maxLength };
  const candidates = (source: string, reverse: boolean) => {
    const arms = [];
    for (let length = minLength; length <= Math.min(maxLength, source.length); length++) {
      const seq = reverse ? reverseComplement(source.slice(-length)) : source.slice(0, length);
      const tail = (reverse ? options.reverseTail : options.forwardTail) ?? "";
      arms.push({ seq, quality: scorePrimer(seq, scoreOptions, tail + seq) });
    }
    return arms;
  };
  let best: { forward: string; reverse: string; score: number; difference: number; withinLimits: boolean } | undefined;
  const forwardCandidates = candidates(forwardSource, false);
  const reverseCandidates = candidates(reverseSource, true);
  for (const f of forwardCandidates) {
    const forward = f.seq;
    const ftm = f.quality.tm;
    for (const r of reverseCandidates) {
      const reverse = r.seq;
      const rtm = r.quality.tm;
      const score = Math.abs(ftm - targetTm) + Math.abs(rtm - targetTm) + 2 * Math.abs(ftm - rtm);
      const difference = Math.abs(ftm - rtm);
      const feasible = difference <= maxDifference;
      const withinLimits = feasible && f.quality.withinLimits === true && r.quality.withinLimits === true
        && crossDimerThermodynamics((options.forwardTail ?? "") + forward, (options.reverseTail ?? "") + reverse).tm <= PRIMER_STRUCTURE_TM_LIMIT;
      const bestFeasible = best && best.difference <= maxDifference;
      // Meet the dialog's threshold first; among infeasible candidates keep
      // the closest achievable pair so its remaining warning is meaningful.
      if (!best || (withinLimits && !best.withinLimits)
        || (withinLimits === best.withinLimits && ((feasible && !bestFeasible)
          || (feasible && bestFeasible && score < best.score)
          || (!feasible && !bestFeasible && (difference < best.difference
            || (difference === best.difference && score < best.score)))))) {
        best = { forward, reverse, score, difference, withinLimits };
      }
    }
  }
  if (!best) throw new Error(`Each fragment needs at least ${minLength} nt for primer annealing.`);
  return { ...best, scoreOptions, pairWithinLimits: best.difference <= maxDifference };
}

function gibsonArmWarnings(arms: ReturnType<typeof balancedArms>, options: EndpointPrimerOptions): string[] {
  const threshold = options.tmTolerance ?? GIBSON_PCR_TM_DIFFERENCE;
  const [min, max] = options.lengthRange ?? [PRIMER_DESIGN_DEFAULTS.minLength, PRIMER_DESIGN_DEFAULTS.maxLength];
  return [
    ...scorePrimer(arms.forward, arms.scoreOptions).warnings.map((warning) => `Forward: ${warning}`),
    ...scorePrimer(arms.reverse, arms.scoreOptions).warnings.map((warning) => `Reverse: ${warning}`),
    ...(arms.difference > threshold
      ? [`No ${min}–${max} nt annealing lengths can bring this PCR pair within ${threshold} °C.`] : []),
  ];
}

/** Design primers at the exact boundaries of an oriented target, without trimming it. */
export function designPcrEndpointPrimers(
  template: string,
  start: number,
  end: number,
  options: EndpointPrimerOptions = {},
): PrimerPair & { withinLimits: boolean } {
  const sequence = dna(template, "Template");
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1 || start > sequence.length || end > sequence.length || (start > end && options.topology !== "circular")) {
    throw new Error("Choose ordered target coordinates within the template.");
  }
  const target = start <= end ? sequence.slice(start - 1, end) : sequence.slice(start - 1) + sequence.slice(0, end);
  const arms = balancedArms(target, target, options);
  const forward = {
    seq: arms.forward, start, end: (start + arms.forward.length - 2) % sequence.length + 1, strand: 1 as const,
    quality: scorePrimer(arms.forward, arms.scoreOptions, (options.forwardTail ?? "") + arms.forward), specificity: assessPrimerSpecificity(arms.forward, sequence, { topology: options.topology, intendedSite: { start, strand: 1 } }),
  };
  const reverse = {
    seq: arms.reverse, start: (end - arms.reverse.length + sequence.length) % sequence.length + 1, end, strand: -1 as const,
    quality: scorePrimer(arms.reverse, arms.scoreOptions, (options.reverseTail ?? "") + arms.reverse), specificity: assessPrimerSpecificity(arms.reverse, sequence, { topology: options.topology, intendedSite: { start: (end - arms.reverse.length + sequence.length) % sequence.length + 1, strand: -1 } }),
  };
  // Existing result headers read these flags for compliance. A pair whose
  // arms cannot meet the pair-difference limit must not appear compliant.
  forward.quality.withinLimits = forward.quality.withinLimits && arms.pairWithinLimits;
  reverse.quality.withinLimits = reverse.quality.withinLimits && arms.pairWithinLimits;
  const crossDimer = crossDimerThermodynamics((options.forwardTail ?? "") + forward.seq, (options.reverseTail ?? "") + reverse.seq);
  const crossDimerDG = crossDimer.dg, crossDimerTm = crossDimer.tm;
  forward.quality.withinLimits = forward.quality.withinLimits && crossDimerTm <= PRIMER_STRUCTURE_TM_LIMIT;
  reverse.quality.withinLimits = reverse.quality.withinLimits && crossDimerTm <= PRIMER_STRUCTURE_TM_LIMIT;
  const structureWithinLimits = [forward.quality.hairpinTm!, forward.quality.selfDimerTm!,
    reverse.quality.hairpinTm!, reverse.quality.selfDimerTm!, crossDimerTm].every(tm => tm <= PRIMER_STRUCTURE_TM_LIMIT);
  return {
    forward, reverse, productSize: target.length,
    tmDifference: arms.difference,
    withinLimits: arms.withinLimits,
    overallScore: (forward.quality.score + reverse.quality.score) / 2,
    crossDimerDG,
    crossDimerTm,
    structureWithinLimits,
    specificityScore: Math.min(forward.specificity.score, reverse.specificity.score),
    // Each primer reports its own warnings; the pair reports only what
    // belongs to the pair, as the ranked designer does.
    warnings: [
      ...(!arms.pairWithinLimits
        ? [`Annealing Tms differ by ${arms.difference.toFixed(1)} °C, exceeding the ${options.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance} °C limit.`] : []),
      ...(crossDimerDG < -6 ? [`Strong cross-dimer (ΔG = ${crossDimerDG.toFixed(1)} kcal/mol).`] : []),
      ...(crossDimerTm > PRIMER_STRUCTURE_TM_LIMIT
        ? [`Cross-dimer Tm ${crossDimerTm.toFixed(1)} °C exceeds the ${PRIMER_STRUCTURE_TM_LIMIT} °C limit.`] : []),
      ...(!structureWithinLimits ? [NO_CLEAN_PRIMER_PAIR_WARNING] : []),
    ],
  };
}

export interface GibsonJunctionPrimers {
  leftReverse: string;
  rightForward: string;
  leftAnnealing: string;
  rightAnnealing: string;
  leftTm: number;
  rightTm: number;
  overlap: string;
  overlapTm: number;
  leftProduct: string;
  rightProduct: string;
  warnings: string[];
  /** Feasibility warnings belong to a fragment's own PCR pair, not a junction. */
  leftPairWarnings: string[];
  rightPairWarnings: string[];
}

export function designGibsonOverlapPrimers(
  left: string,
  right: string,
  supplied: EndpointPrimerOptions & { overlapLength?: number } = {},
): GibsonJunctionPrimers {
  // Gibson arms sit at fixed fragment ends, so they may need up to 35 nt to
  // reach the target Tm; the 18–27 nt default belongs to free PCR design.
  const options = { ...supplied, lengthRange: supplied.lengthRange ?? GIBSON_ARM_LENGTH_RANGE };
  const l = dna(left, "Left fragment");
  const r = dna(right, "Right fragment");
  const targetTm = options.targetTm ?? PRIMER_DESIGN_DEFAULTS.targetTm;
  const length = options.overlapLength;
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 2 || length > 200)) {
    throw new Error("Gibson overlap length must be 2–200 nt.");
  }
  if (length !== undefined && (l.length < Math.floor(length / 2) || r.length < Math.ceil(length / 2))) {
    throw new Error("Fragments are too short to supply the requested Gibson overlap.");
  }
  // The opposite PCR arm for each oligo comes from the OTHER junction.
  // Rank both endpoints of each template together so repeated calls for
  // adjacent junctions select the same, feasible PCR pair for that template.
  const leftArms = balancedArms(l, l, options, options.tmTolerance ?? GIBSON_PCR_TM_DIFFERENCE);
  const rightArms = balancedArms(r, r, options, options.tmTolerance ?? GIBSON_PCR_TM_DIFFERENCE);
  const arms = { reverse: leftArms.reverse, forward: rightArms.forward };
  let best: { leftPart: string; rightPart: string; overlap: string; tm: number } | undefined;
  for (let n = length ?? 20; n <= (length ?? 30); n++) {
    const leftPart = l.slice(l.length - Math.floor(n / 2));
    const rightPart = r.slice(0, Math.ceil(n / 2));
    const overlap = leftPart + rightPart;
    const tm = tmNearestNeighbor(overlap);
    if (!best || Math.abs(tm - targetTm) < Math.abs(best.tm - targetTm)) best = { leftPart, rightPart, overlap, tm };
  }
  const junction = best!;
  const leftTm = tmNearestNeighbor(arms.reverse);
  const rightTm = tmNearestNeighbor(arms.forward);
  const warnings: string[] = [];
  if (junction.overlap.length < 20) warnings.push("Overlap is shorter than the common 20–40 bp Gibson range.");
  if (Math.abs(junction.tm - targetTm) > 5) warnings.push("Overlap Tm is over 5 °C off target.");
  return {
    leftReverse: reverseComplement(junction.rightPart) + arms.reverse,
    rightForward: junction.leftPart + arms.forward,
    leftAnnealing: arms.reverse, rightAnnealing: arms.forward, leftTm, rightTm,
    overlap: junction.overlap, overlapTm: junction.tm,
    leftProduct: l + junction.rightPart, rightProduct: junction.leftPart + r, warnings,
    leftPairWarnings: gibsonArmWarnings(leftArms, options),
    rightPairWarnings: gibsonArmWarnings(rightArms, options),
  };
}

/** Compare the two annealing arms of one PCR, never across a junction. */
export function gibsonPcrPairWarnings(forwardTm?: number, reverseTm?: number): string[] {
  return typeof forwardTm === "number" && typeof reverseTm === "number"
    && Number.isFinite(forwardTm) && Number.isFinite(reverseTm)
    && Math.abs(forwardTm - reverseTm) > GIBSON_PCR_TM_DIFFERENCE
    ? ["Annealing Tms differ by more than 3 °C within the PCR pair."] : [];
}
